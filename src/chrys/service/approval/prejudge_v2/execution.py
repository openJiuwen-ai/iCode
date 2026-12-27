# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Bind a certified call to one isolated launch of its configured shell."""

from __future__ import annotations

import asyncio
import os
import stat
import sys
import threading
from collections import deque
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from types import MappingProxyType
from typing import TYPE_CHECKING, Any

from chrys.foundation.models.execution_validity import ALWAYS_VALID, ExecutionValidity
from chrys.foundation.platform.runtime_paths import build_shell_subprocess_env
from chrys.foundation.util.abandonable import run_abandonable

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

    from chrys.foundation.platform import ShellInfo

_BASH_DIALECTS = frozenset({"bash", "git_bash"})
_INVALIDATED = "The structured approval no longer binds this shell launch."
_LAUNCH_CHECK_SLOTS = threading.BoundedSemaphore(4)
_RECHECK_WAIT_SECONDS = 0.25
_RECHECK_RETRY_SECONDS = 0.005
type _Identity = tuple[int, int]
type _Locations = tuple[tuple[str, _PathState], ...]
type _LaunchSnapshot = tuple[_Locations, _Locations, _Locations]


@dataclass(frozen=True, slots=True)
class _PathState:
    identities: tuple[_Identity, ...]
    mode: int = 0
    missing_suffix: tuple[str, ...] = ()


class ApprovalInvalidatedError(PermissionError):
    """The approved shell call no longer matches the intended launch."""


class LaunchCheckBusyError(ApprovalInvalidatedError):
    """No filesystem check could start because all slots were occupied."""


def _identity(info: os.stat_result) -> _Identity:
    if not info.st_ino:
        raise OSError("Filesystem identity unavailable")
    return info.st_dev, info.st_ino


def _path_chain(path: Path, workspace: set[_Identity], *, allow_missing: bool) -> _PathState:
    """Check each visited entry, including each hop in a link's target."""
    if not path.is_absolute():
        raise ValueError("Relative launch path")
    current = Path(path.anchor)
    remaining = deque(path.parts[1:])
    identities: list[_Identity] = []
    links = 0
    while True:
        if sys.platform == "win32" and ".." in remaining:
            raise ValueError("Ambiguous Windows parent path")
        try:
            info = current.lstat()
        except FileNotFoundError:
            if not allow_missing or current == current.parent:
                raise
            # The original spelling must also be absent under the OS's resolution rules.
            try:
                path.stat()
            except FileNotFoundError:
                return _PathState(tuple(identities), missing_suffix=(current.name, *remaining))
            raise ValueError("Launch path resolution changed") from None
        identity = _identity(info)
        if identity in workspace:
            raise ValueError("Workspace-controlled launch path")
        identities.append(identity)
        is_link = stat.S_ISLNK(info.st_mode)
        if sys.platform == "win32" and info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            is_link = is_link or info.st_reparse_tag == stat.IO_REPARSE_TAG_MOUNT_POINT
            if not is_link:
                raise ValueError("Unsupported launch path reparse point")
        if is_link:
            links += 1
            if links > 40:
                raise ValueError("Too many launch path links")
            target = current.readlink()
            if target.anchor and not target.is_absolute():
                raise ValueError("Ambiguous launch path link target")
            current = Path(target.anchor) if target.is_absolute() else current.parent
            remaining.extendleft(reversed(target.parts[1:] if target.is_absolute() else target.parts))
        elif remaining:
            if not stat.S_ISDIR(info.st_mode):
                raise ValueError("Invalid launch path ancestor")
            part = remaining.popleft()
            current = current.parent if part == ".." else current / part
        else:
            if _identity(path.stat()) != identity:
                raise ValueError("Launch path resolution changed")
            return _PathState(tuple(identities), stat.S_IFMT(info.st_mode))


def _trusted_locations(
    locations: tuple[str, ...], roots: tuple[str, ...], *, allow_missing: bool = False
) -> _Locations | None:
    """Record trusted path identities or defer when they cannot be certified."""
    try:
        workspace = {_identity(Path(root).stat()) for root in roots}
        return tuple(
            (location, _path_chain(Path(location), workspace, allow_missing=allow_missing)) for location in locations
        )
    except OSError, ValueError, RuntimeError:
        return None


def _trusted_lookup(search_path: _Locations, executables: tuple[str, ...], roots: tuple[str, ...]) -> _Locations | None:
    directories = tuple(Path(location) for location, state in search_path if stat.S_ISDIR(state.mode))
    try:
        candidates = []
        for word in dict.fromkeys(executables):
            if "/" in word or "\\" in word:
                continue
            names = (word, word + ".exe") if os.name == "nt" else (word,)
            for directory in directories:
                for name in names:
                    candidate = directory / name
                    try:
                        candidate.lstat()
                    except FileNotFoundError:
                        continue
                    candidates.append(str(candidate))
        return _trusted_locations(tuple(candidates), roots)
    except OSError, ValueError:
        return None


def _launch_snapshot(
    locations: tuple[str, ...], env: Mapping[str, str], executables: tuple[str, ...], roots: tuple[str, ...]
) -> _LaunchSnapshot | None:
    required = _trusted_locations(locations, roots)
    if required is None or any(not stat.S_ISREG(state.mode) for _, state in required):
        return None
    search_path = _trusted_locations(tuple(env.get("PATH", "").split(os.pathsep)), roots, allow_missing=True)
    if search_path is None or any(
        not (state.missing_suffix or stat.S_ISDIR(state.mode) or stat.S_ISREG(state.mode)) for _, state in search_path
    ):
        return None
    lookup = _trusted_lookup(search_path, executables, roots)
    return None if lookup is None else (required, search_path, lookup)


async def _run_launch_check[**P, T](name: str, check: Callable[P, T], *args: P.args, **kwargs: P.kwargs) -> T:
    """Bound outstanding filesystem reads across preparation and revalidation."""
    if not _LAUNCH_CHECK_SLOTS.acquire(blocking=False):
        raise LaunchCheckBusyError("Shell launch checks are at capacity. Retry the command.")
    started = False

    def work() -> T:
        nonlocal started
        started = True
        try:
            return check(*args, **kwargs)
        finally:
            # Cancelling the waiter leaves a blocked read running. Only the
            # worker can return its slot once the read has finished.
            _LAUNCH_CHECK_SLOTS.release()

    try:
        return await run_abandonable(name, work)
    except Exception:
        # Thread creation can fail before work() takes ownership.
        if not started:
            _LAUNCH_CHECK_SLOTS.release()
        raise


def _prepare_launch(
    locations: tuple[str, ...], executables: tuple[str, ...], roots: tuple[str, ...]
) -> tuple[dict[str, str], _LaunchSnapshot] | None:
    env = build_shell_subprocess_env()
    snapshot = _launch_snapshot(locations, env, executables, roots)
    if snapshot is None:
        return None
    for key in tuple(env):
        if key in {"BASH_ENV", "ENV"} or key.startswith("BASH_FUNC_"):
            del env[key]
    return env, snapshot


@dataclass(slots=True)
class ApprovedShell:
    dialect: str
    source: str
    owner: asyncio.Task[Any]
    environment: Mapping[str, str] = field(default_factory=dict)
    locations: tuple[str, ...] = ()
    roots: tuple[str, ...] = ()
    executables: tuple[str, ...] = ()
    shell_path: str = ""
    shell_args: tuple[str, ...] = ()
    snapshot: _LaunchSnapshot | None = None
    active: bool = True
    claimed: bool = False
    issued: bool = False
    validity: ExecutionValidity = ALWAYS_VALID

    def _matches(self, shell: ShellInfo, source: str) -> bool:
        return (
            self.active
            and asyncio.current_task() is self.owner
            and (self.dialect, self.source) == (shell.name, source)
            and (self.shell_path, self.shell_args) == (shell.path, tuple(shell.args))
        )

    def claim(self, shell: ShellInfo, source: str) -> bool:
        if self.claimed or not self._matches(shell, source):
            return False
        self.claimed = True
        return True

    def _require_claim(self, shell: ShellInfo, source: str) -> None:
        self.validity.require_valid()
        if not self.claimed or self.issued or not self._matches(shell, source):
            raise ApprovalInvalidatedError(_INVALIDATED)

    async def require_launch(self, shell: ShellInfo, source: str) -> None:
        # Only retry admission. A read that starts must still produce a fresh,
        # matching snapshot. Never queue a thread just to wait for a slot.
        loop = asyncio.get_running_loop()
        deadline = loop.time() + _RECHECK_WAIT_SECONDS
        while True:
            self._require_claim(shell, source)
            try:
                snapshot = await _run_launch_check(
                    "icode-prejudge-recheck",
                    _launch_snapshot,
                    self.locations,
                    self.environment,
                    self.executables,
                    self.roots,
                )
                break
            except LaunchCheckBusyError:
                remaining = deadline - loop.time()
                if remaining <= 0:
                    raise
                # Even the last interval can free a slot. Retry once on wake-up
                # after checking the claim, with no further sleep at the deadline.
                await asyncio.sleep(min(_RECHECK_RETRY_SECONDS, remaining))
        self._require_claim(shell, source)
        if snapshot is None or snapshot != self.snapshot:
            raise ApprovalInvalidatedError(_INVALIDATED)
        self.issued = True


async def prepare_shell(
    shell: ShellInfo,
    source: str,
    executables: tuple[str, ...],
    roots: tuple[str, ...],
    *,
    validity: ExecutionValidity = ALWAYS_VALID,
    raise_on_busy: bool = False,
) -> ApprovedShell | None:
    """Compute launch eligibility. The middleware requests a distinct busy diagnostic."""
    owner = asyncio.current_task()
    if owner is None or not supports_isolated_launch(shell):
        return None
    validity.require_valid()
    shell_path, shell_args = shell.path, tuple(shell.args)
    locations = (
        shell_path,
        *(word for word in executables if "/" in word or "\\" in word),
    )
    try:
        prepared = await _run_launch_check("icode-prejudge-prepare", _prepare_launch, locations, executables, roots)
    except LaunchCheckBusyError:
        if raise_on_busy:
            raise
        return None
    validity.require_valid()
    if prepared is None:
        return None
    env, snapshot = prepared
    return ApprovedShell(
        shell.name,
        source,
        owner,
        MappingProxyType(env),
        locations,
        roots,
        executables,
        shell_path=shell_path,
        shell_args=shell_args,
        snapshot=snapshot,
        validity=validity,
    )


def supports_isolated_launch(shell: ShellInfo) -> bool:
    return shell.name in _BASH_DIALECTS and shell.args == ["-c"]


isolated_shell_call: ContextVar[ApprovedShell | None] = ContextVar("prejudge_isolated_shell_call", default=None)

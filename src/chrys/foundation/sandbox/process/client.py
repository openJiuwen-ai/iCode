# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Sandbox runtime inside the main process: broker connection, helpers, scopes.

One :class:`Runtime` exists per confined iCode process. It owns

- the control socket to the broker (started before the process confined itself),
- the *service* file helper, whose read set is the union of every workspace this
  process currently serves — iCode's own code falls back to it when the kernel
  refuses a direct read (see :mod:`chrys.foundation.sandbox.process.patches`),
- one *scope* helper per scope key (a session), whose read set is that
  session's workspace plus its grants — model-directed reads go through it,
- slots for commands: a broker-side reservation a stub process redeems.

A helper is never modified: a changed read set retires the old helper and
starts a new one. Narrowing retires first (no request is served with the old
set once the change returns); widening starts the new one first.
"""

from __future__ import annotations

import contextlib
import contextvars
import errno as errno_mod
import hashlib
import hmac
import json
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
from collections import deque
from collections.abc import Callable, Generator, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from chrys.foundation.guard import SANDBOX_EVENTS_FILE as SESSION_EVENTS_FILE
from chrys.foundation.guard import GuardStatus as Status
from chrys.foundation.guard import workspace_roots
from chrys.foundation.platform.files import publish_file_no_replace
from chrys.foundation.sandbox.process import launch, policy
from chrys.foundation.sandbox.process.file_helper import FileHelper, HelperGone
from chrys.foundation.sandbox.process.grants import Grant, GrantAccess, GrantKind, GrantStore
from chrys.foundation.sandbox.process.runtime import confine
from chrys.foundation.util.session_ids import session_short_id

RUNTIME_DIR = Path(__file__).resolve().parent / "runtime"
_O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)
_WRITE_FLAGS = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND
_AUDIT_PATH_FIELDS = frozenset({"path", "paths", "write_paths", "revoked", "main_allow", "private_roots"})

# The runtime's own bookkeeping must never go through the read hooks it serves.
_raw_os_open = os.open

current_scope: contextvars.ContextVar[policy.Scope | None] = contextvars.ContextVar("sandbox_scope", default=None)
"""The scope whose read set applies to model-directed work in this context."""

_current_grant_owner: contextvars.ContextVar[str] = contextvars.ContextVar("sandbox_grant_owner", default="")
"""Active tool-call owner id used to isolate per-activation temporary grants."""

user_reading: contextvars.ContextVar[bool] = contextvars.ContextVar("sandbox_user_reading", default=False)
"""Set while iCode reads a file the *person* chose (an attached image): such a
read goes through a one-shot helper for exactly that file, floor still applied."""

skill_resource_path: contextvars.ContextVar[str | None] = contextvars.ContextVar("sandbox_skill_resource", default=None)

_workdir_config_path: contextvars.ContextVar[Path | None] = contextvars.ContextVar(
    "sandbox_workdir_config_path", default=None
)


@dataclass
class _WorkspaceReader:
    read: Callable[[str, int | None], int | None]
    snapshot_session: str | None


workspace_reader: contextvars.ContextVar[_WorkspaceReader | None] = contextvars.ContextVar(
    "sandbox_workspace_reader", default=None
)


class SandboxDenied(PermissionError):
    """A read the sandbox refused, with what the user can do about it."""

    def __init__(self, path: str, *, protected: bool = False, reason: str = "", writing: bool = False) -> None:
        self.path = path
        self.protected = protected
        if protected:
            message = f"sandbox: {path} is in a protected location and cannot be granted"
        else:
            what = "write" if writing else "read"
            message = reason or f"sandbox: {what} of {path} denied (outside the workspace and grants)"
        super().__init__(errno_mod.EACCES, message, path)


@dataclass
class Denial:
    at: float
    path: str
    scope: str
    tool: str
    outcome: str
    access: str = "read"


_tool_denials: contextvars.ContextVar[tuple[str, str, deque[Denial]] | None] = contextvars.ContextVar(
    "sandbox_tool_denials", default=None
)


@contextlib.contextmanager
def collect_tool_denials(scope_key: str, call_id: str) -> Generator[deque[Denial]]:
    """Collect this invocation's denials, including hooks run by asyncio.to_thread."""
    denials: deque[Denial] = deque(maxlen=200)
    token = _tool_denials.set((scope_key, call_id, denials))
    try:
        yield denials
    finally:
        _tool_denials.reset(token)


def _running_binary() -> str:
    """The interpreter binary this process runs, which ``sys.executable`` may only launch (macOS framework builds)."""
    import psutil

    try:
        return psutil.Process().exe()
    except psutil.Error:
        return sys.executable


class Runtime:
    """The sandbox as seen from the confined main process."""

    def __init__(self, *, config_dir: Path, settings: SandboxSettings, sessions_dir: Path | None = None) -> None:
        self.config_dir = Path(confine.real(str(config_dir)))
        self.settings = settings
        self.sessions_dir = Path(
            confine.real(str(sessions_dir if sessions_dir is not None else self.config_dir / "sessions"))
        )
        self.status = Status(requested=True)
        # Approval runs on the event loop. Its owner retries a busy writer asynchronously.
        self.grants = GrantStore(self.config_dir / "sandbox", lock_timeout=0)
        self._broker_cwd: os.stat_result | None = None
        self._control: socket.socket | None = None
        self._control_lock = threading.Lock()
        self._state_lock = threading.RLock()
        self._service_roots: dict[str, tuple[str, ...]] = {}
        self._refused_roots: dict[str, frozenset[str]] = {}
        self._service_helper: FileHelper | None = None
        self._scopes: dict[str, policy.Scope] = {}
        self._scope_helpers: dict[str, FileHelper] = {}
        self._holders: dict[str, int] = {}
        self.readable_tops: list[str] = []
        self._version = 0
        self.denials: deque[Denial] = deque(maxlen=200)
        self._session_lines: dict[str, deque[bytes]] = {}
        self._redact_key: bytes | None = None
        self.main_allow: list[str] = []
        self.private_roots = policy.private_roots()
        self.audit_path = self.config_dir / "sandbox" / "audit.jsonl"
        self._broker_pid = 0
        self.main_confined = False
        self._started = time.time()
        self._git_write_paths: dict[str, list[str]] = {}
        self._child_write_sets: dict[tuple[tuple[str, ...], tuple[str, ...]], list[str]] = {}
        self._write_protected: dict[str, bool] = {}

    # ---------------------------------------------------------------- startup

    def start_broker(self) -> None:
        policy.freeze_home()
        with contextlib.suppress(OSError):
            self._broker_cwd = os.stat(".")
        config = {
            "python": sys.executable,
            "python_binary": _running_binary(),
            "floor": policy.floor(self.settings.floor_extra),
            "private_roots": self.private_roots,
            "write_floor": policy.write_floor(self.config_dir, (str(self.sessions_dir),)),
            "write_never_under": policy.install_paths(),
            # A workflow worker's own bytecode cache, given only to the worker it serves.
            "write_exceptions": [str(self.config_dir / "workflows" / ".pycache")],
        }
        mine, theirs = socket.socketpair()
        try:
            proc = subprocess.Popen(
                [
                    sys.executable,
                    "-I",
                    "-S",
                    str(RUNTIME_DIR / "broker.py"),
                    str(theirs.fileno()),
                    json.dumps(config),
                ],
                pass_fds=[theirs.fileno()],
                # Detached commands can keep the broker alive beyond iCode's
                # exit. Their own streams travel with the command slot.
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                close_fds=True,
                start_new_session=True,
            )
            try:
                threading.Thread(target=proc.wait, daemon=True).start()
            except BaseException:
                proc.kill()
                proc.wait()
                raise
        except BaseException:
            mine.close()
            raise
        finally:
            theirs.close()
        self._control = mine
        self._broker_pid = proc.pid
        reply = self._call({"op": "ping"})
        if not reply.get("ok"):
            raise confine.ConfineError("sandbox broker did not answer")

    def confine_main(self) -> None:
        policy.ensure_user_cache_dirs()
        scratch = [
            path
            for path in policy.temp_write_paths()
            if self.is_private(path) and not self.is_write_protected(path, holding_install=True)
        ]
        self.main_allow = policy.main_allow(
            self.config_dir, [*self.settings.main_allow, str(self.sessions_dir), *scratch]
        )
        profile = confine.Profile(
            mode="except",
            allow=self.main_allow,
            # A protected path the person added outside the private roots is denied too.
            deny_roots=[
                *self.private_roots,
                *(p for p in policy.floor(self.settings.floor_extra) if not policy.is_private(p)),
            ],
            refer=[*self.service_paths(), str(self.sessions_dir)],
            no_move=policy.floor(self.settings.floor_extra),
            no_move_literal=policy.floor_ancestors(self.settings.floor_extra),
        )
        if confine.PLATFORM == "linux":
            self.readable_tops = [p for p in confine.linux_allow_except(self.private_roots) if os.path.isdir(p)]
        confine.apply(profile)
        self.main_confined = True  # for good: from here a failure can't fall back to running unconfined
        from chrys.foundation import guard as core_guard

        core_guard.note_confined()
        confine.self_check(policy.home())

    # ---------------------------------------------------------------- broker

    def _call(self, message: dict[str, Any], fds: list[int] | None = None) -> dict[str, Any]:
        reply, got = self._call_fds(message, fds)
        for fd in got:
            os.close(fd)
        return reply

    def _call_fds(self, message: dict[str, Any], fds: list[int] | None = None) -> tuple[dict[str, Any], list[int]]:
        with self._control_lock:
            if self._control is None:
                raise confine.ConfineError("sandbox broker is not running")
            try:
                confine.send(self._control, message, fds or [])
                reply, got = confine.recv(self._control, confirm_fds=True)
                if reply is not None:
                    return reply, got
                failure = None
            except OSError as exc:
                failure = exc
            self._close_control_locked()
        # Helper creation can hold _state_lock while making a broker call.
        # Release _control_lock before updating diagnostics in the reverse direction.
        self._broker_lost(str(failure) if failure is not None else "broker exited")
        if failure is not None:
            raise confine.ConfineError(f"sandbox broker connection failed: {failure}") from failure
        raise confine.ConfineError("sandbox broker exited")

    def _close_control_locked(self) -> None:
        control, self._control = self._control, None
        if control is not None:
            with contextlib.suppress(OSError):
                control.close()

    def close_control(self) -> None:
        with self._control_lock:
            self._close_control_locked()

    def _broker_lost(self, why: str) -> None:
        with self._state_lock:
            if self.status.state == "active":
                self.status.state = "degraded"
            self.status.reasons.append(f"broker lost: {why}")
        self.audit("broker_lost", reason=why)

    def broker_pid(self) -> int:
        return self._broker_pid

    def floor_from_broker(self) -> list[str]:
        return list(self._call({"op": "ping"}).get("floor", []))

    def _spawn_helper(self, paths: list[str], *, writes: list[str]) -> FileHelper:
        profile = confine.Profile(mode="only", allow=paths, write=writes)
        reply, fds = self._call_fds({"op": "helper", "profile": json.loads(profile.to_json())})
        if not reply.get("ok") or not fds:
            for fd in fds:
                os.close(fd)
            if reply.get("refused"):
                raise SandboxDenied(paths[0] if paths else "", protected=True, reason=reply.get("error", ""))
            raise confine.ConfineError(reply.get("error", "broker refused to start a file helper"))
        self._version += 1
        self.audit("helper_started", paths=paths, write_paths=writes, version=self._version)
        return FileHelper(socket.socket(fileno=fds[0]), frozenset(paths), self._version, frozenset(writes))

    # -------------------------------------------------------------- service

    def is_private(self, path: str) -> bool:
        return any(confine.is_within(path, root) for root in self.private_roots)

    def _partition_roots(self, roots: list[str] | tuple[str, ...]) -> tuple[list[str], list[str]]:
        accepted, refused = [], []
        for root in roots:
            resolved = confine.real(root)
            if policy.contains_private_root(resolved, self.private_roots) or policy.is_protected(
                resolved, self.settings.floor_extra
            ):
                refused.append(resolved)
                continue
            # Commands need their workspace for writes even when it is readable directly.
            accepted.append(resolved)
        return accepted, refused

    @contextlib.contextmanager
    def workspace_reads(self, roots: tuple[str, ...], *, snapshot_session: str | None = None) -> Generator[None]:
        """Read a candidate workspace or take a synchronous mutation snapshot.

        Keep the helper local to this reader. A failed build must never register
        the candidate as a service root or change the paths of child processes.
        """
        accepted, _ = self._partition_roots(roots)
        pending = [p for p in accepted if self.is_private(p) and not self.service_covers(p) and os.path.isdir(p)]
        if not pending and not snapshot_session:
            yield
            return
        helper: FileHelper | None = None

        def read(path: str, flags: int | None) -> int | None:
            if current_scope.get() is not None or (flags is not None and flags & _WRITE_FLAGS):
                return None
            grant_root = None
            if not any(confine.is_within(path, root) for root in pending):
                # Check for revocation even when this scan already has a helper.
                grant_root = self._snapshot_root(reader.snapshot_session, path)
                if grant_root is None:
                    return None

            def pick() -> FileHelper:
                nonlocal helper
                if helper is not None and not helper.closed and (not grant_root or grant_root in helper.paths):
                    return helper
                paths = [*pending, grant_root] if grant_root else pending
                if helper is not None:
                    helper.retire()
                helper = self._spawn_helper(paths, writes=[])
                return helper

            if flags is None:
                return self._with_retry(pick, {"op": "list", "path": path})
            return self._with_retry(pick, {"op": "open", "path": path, "flags": flags})

        reader = _WorkspaceReader(read, snapshot_session)
        token = workspace_reader.set(reader)
        try:
            yield
        finally:
            workspace_reader.reset(token)
            pending.clear()
            reader.snapshot_session = None
            if helper is not None:
                helper.retire()

    def _snapshot_root(self, session_id: str | None, path: str) -> str | None:
        """Match configured or reusable write access, excluding another call's temporary grants."""
        if not session_id:
            return None
        roots = [
            grant.path
            for grant in self.grants.entries(session_id)
            if grant.kind in ("turn", "session") and grant.access == "write"
        ]
        for root in (*roots, *self._write_extras()):
            if not confine.is_within(path, root):
                continue
            if self._grant_check()(root) and not self.is_write_protected(root, holding_install=True):
                return root
        return None

    def register_roots(self, owner: str, roots: list[str] | tuple[str, ...]) -> list[str]:
        """Serve *roots* to iCode's own code; returns the roots refused as protected."""
        accepted, refused = self._partition_roots(roots)
        self._install_roots(owner, tuple(sorted(accepted)), frozenset(refused))
        return refused

    def _install_roots(
        self, owner: str, roots: tuple[str, ...], refused: frozenset[str], *, replace_owners: tuple[str, ...] = ()
    ) -> None:
        """Publish prepared roots together. Rebuild the service helper lazily if its roots changed."""
        with self._state_lock:
            previous = self._served_roots() if self._service_helper is not None else None
            retired = set(self._service_roots.get(owner, ()))
            self._service_roots[owner] = roots
            newly_refused = refused - self._refused_roots.get(owner, frozenset())
            self._refused_roots[owner] = refused
            for old in replace_owners:
                retired.update(self._service_roots.pop(old, ()))
                self._refused_roots.pop(old, None)
            if self._service_helper is not None and previous != self._served_roots():
                self._service_helper.retire()
                self._service_helper = None
            if retired:
                self._forget_git_roots(tuple(retired))
        for path in sorted(newly_refused):
            # A log failure cannot roll back a completed handoff.
            with contextlib.suppress(OSError, UnicodeError):
                self.audit("root_refused", path=path, owner=owner)

    def status_snapshot(self) -> Status:
        """Combine lasting process diagnostics with only the workspaces still in use."""
        with self._state_lock:
            refused = sorted({p for paths in self._refused_roots.values() for p in paths})
            snapshot = replace(self.status, reasons=list(self.status.reasons))
        if refused and snapshot.state == "active":
            snapshot.state = "degraded"
        snapshot.reasons.extend(
            f"workspace {path} contains protected directories; it is not served" for path in refused
        )
        return snapshot

    def unregister_roots(self, owner: str) -> None:
        with self._state_lock:
            self._refused_roots.pop(owner, None)
            previous = self._service_roots.pop(owner, None)
            if previous is not None:
                self._refresh_service()
                self._forget_git_roots(previous)

    def _forget_git_roots(self, roots: tuple[str, ...]) -> None:
        """Drop retired roots only; live siblings retain the Git binding they approved."""
        active = self._active_roots()
        for root in roots:
            if root not in active:
                self._git_write_paths.pop(root, None)

    def _active_roots(self) -> set[str]:
        return {root for paths in self._service_roots.values() for root in paths} | {
            root for scope in self._scopes.values() for root in scope.roots
        }

    def _served_roots(self) -> list[str]:
        with self._state_lock:
            return sorted({p for roots in self._service_roots.values() for p in roots if self.is_private(p)})

    def service_paths(self) -> list[str]:
        """What iCode's own code may read through the service helper: served roots and their ancestors' configs."""
        roots = self._served_roots()
        return sorted({*roots, *policy.ancestor_configs(roots, self.settings.floor_extra)})

    def _refresh_service(self, paths: list[str] | None = None) -> None:
        old = self._service_helper
        if old is not None and old.paths != frozenset(self.service_paths() if paths is None else paths):
            old.retire()
            self._service_helper = None  # started lazily on first use

    def _service(self) -> FileHelper:
        with self._state_lock:
            helper = self._service_helper
            if helper is None or helper.closed:
                paths = self.service_paths()
                if not paths:
                    raise SandboxDenied("", reason="sandbox: no workspace is being served")
                # Ancestor configs are read inputs, even if a link names a file
                # outside the served workspace.
                helper = self._spawn_helper(paths, writes=self._writable_only(self._served_roots()))
                self._service_helper = helper
            return helper

    def service_covers(self, path: str, *, given: str | None = None) -> bool:
        # Most lookups are inside a workspace. Only an ancestor config can
        # require a fresh scan and a wider or narrower helper between loads.
        if any(confine.is_within(path, root) for root in self._served_roots()):
            return True
        if os.path.basename(path) not in policy.ANCESTOR_CONFIG_NAMES and (
            given is None or os.path.basename(given) not in policy.ANCESTOR_CONFIG_NAMES
        ):
            return False
        with self._state_lock:
            paths = self.service_paths()
            self._refresh_service(paths)
            return path in paths

    # --------------------------------------------------------------- scopes

    def hold_scope(self, key: str) -> None:
        """Count one more owner (an approval middleware) of scope *key*."""
        with self._state_lock:
            self._holders[key] = self._holders.get(key, 0) + 1

    def release_scope(self, key: str) -> None:
        """Drop one owner of *key*; the last one stops its helper and serving its roots.

        Live siblings retain their grants. Once no owner remains, temporary
        grants must not leak into a later owner with the same session key.
        Session/workdir grants keep their separately defined lifetime.
        """
        with self._state_lock:
            remaining = self._holders.get(key, 0) - 1
            if remaining > 0:
                self._holders[key] = remaining
                return
            self._holders.pop(key, None)
            self._retire_bound_scope(key)
            ended = self.grants.end_turn(key)
            self.grants.unload_session(key)
            # Keep root removal in the ownership lock so a new owner's roots
            # cannot be removed by the previous owner's delayed close.
            self.unregister_roots(f"workspace:{key}")
            self.unregister_roots(f"scope:{key}")
            if ended:
                self.audit("turn_end", scope=key, revoked=[grant.path for grant in ended])
            self.audit("scope_released", scope=key)
            # Write final events before dropping an unsaved session's pending buffer.
            # Keep this in the ownership lock so a new owner cannot lose its events.
            self._session_lines.pop(key, None)

    def _retire_bound_scope(self, key: str) -> None:
        """Forget a tool binding under the ownership lock without ending the turn."""
        scope = self._scopes.pop(key, None)
        helper = self._scope_helpers.pop(key, None)
        if helper is not None:
            helper.retire()
        if scope is not None:
            self._forget_git_roots(scope.roots)

    def prepare_workspace_activation(self, key: str, roots: list[str]) -> Callable[[], None]:
        """Resolve a candidate without changing any live workspace or starting a helper."""
        original = tuple(roots)
        accepted, refused = self._partition_roots(original)
        prepared = tuple(sorted(accepted))
        rejected = frozenset(refused)

        def activate() -> None:
            with self._state_lock:
                self._install_roots(f"workspace:{key}", prepared, rejected, replace_owners=(f"scope:{key}", "launch"))
                previous = self._scopes.get(key)
                if previous is not None and previous.roots != original:
                    self._retire_bound_scope(key)

        return activate

    def bind_scope(self, scope: policy.Scope) -> None:
        with self._state_lock:
            previous = self._scopes.get(scope.key)
            self._scopes[scope.key] = scope
            # Standalone callers have no engine commit. For a live engine, a
            # late tool or rollback must not replace the installed workspace.
            if f"workspace:{scope.key}" not in self._service_roots:
                self.register_roots(f"scope:{scope.key}", scope.roots)
            if previous is not None:
                self._forget_git_roots(previous.roots)
            self._refresh_scope(scope.key)

    def _grant_check(self, protected: Callable[[str], bool] | None = None) -> Callable[[str], bool]:
        """Share path observations only within one decision, never across calls."""
        overlaps_floor = protected or policy.floor_check(self.settings.floor_extra)

        def allowed(path: str) -> bool:
            return not (
                confine.is_hard_linked(path)
                or overlaps_floor(path)
                or policy.contains_private_root(path, self.private_roots)
            )

        return allowed

    def access_set(self, scope: policy.Scope) -> policy.AccessSet:
        return self._access_set(scope, self._grant_check())

    def _access_set(self, scope: policy.Scope, allowed: Callable[[str], bool]) -> policy.AccessSet:
        reads, writes = self.grants.paths_by_access(scope.key, scope.workdir_root)
        return policy.AccessSet(
            roots=[path for path in map(confine.real, scope.roots) if allowed(path)],
            grants=[g for g in reads if allowed(g)],
            write_grants=[g for g in writes if allowed(g)],
        )

    def is_write_protected(self, path: str, *, holding_install: bool = False) -> bool:
        """Internal session storage has the same write protection as the config directory."""
        return confine.same_or_nested(path, str(self.sessions_dir)) or policy.is_write_protected(
            path, self.config_dir, self.settings.floor_extra, holding_install=holding_install
        )

    def _writable_only(self, paths: list[str]) -> list[str]:
        """*paths* less what can't be made writable (a workspace may hold or be such a folder)."""
        kept = []
        with self._state_lock:
            for path in paths:
                if path not in self._write_protected:
                    if len(self._write_protected) >= 256:
                        self._write_protected.pop(next(iter(self._write_protected)))
                    self._write_protected[path] = self.is_write_protected(path)
                if not self._write_protected[path]:
                    kept.append(path)
        return kept

    def _git_dirs(self, roots: list[str]) -> list[str]:
        """Bind each live workspace's Git folders once; a later ``.git`` change grants nothing."""
        found: list[str] = []
        with self._state_lock:
            active = self._active_roots()
            for root in roots:
                cached = self._git_write_paths.get(root)
                if cached is None:
                    cached = policy.git_write_paths(root, self._read_once, opened=self.settings.shell_allow)
                    if root in active:
                        self._git_write_paths[root] = cached
                found += cached
        return found

    def _read_once(self, path: str) -> str:
        """A small file's text through a helper for it alone; empty when it can't be read."""
        try:
            fd = self._open_once(confine.real(path), os.O_RDONLY)
        except OSError, confine.ConfineError, SandboxDenied, HelperGone:
            return ""
        with os.fdopen(fd, encoding="utf-8", errors="replace") as stream:
            return stream.read(65536)

    def write_set(self, scope: policy.Scope) -> list[str]:
        """What a command in *scope* may change, and so what a file tool may too."""
        return self._scope_writes(self.access_set(scope))

    def _scope_writes(self, access: policy.AccessSet) -> list[str]:
        roots = (*access.writable(), *self._git_dirs(access.roots))
        return self._child_writes(roots, self._write_extras())

    def _write_extras(self, launch: tuple[str, ...] = ()) -> tuple[str, ...]:
        # A service can restart through the same symlink after an upgrade.
        # Key the cache by the physical directories for this launch.
        return tuple(confine.real(p) for p in (*self.settings.shell_write, *launch))

    def _child_writes(self, roots: tuple[str, ...], extra: tuple[str, ...]) -> list[str]:
        # Checking a path against the write floor stats dozens of others; commands run often.
        cached = self._child_write_sets.get((roots, extra))
        if cached is None:
            cached = [
                path
                for path in policy.child_write(self.config_dir, roots, extra, self.settings.floor_extra)
                if not confine.same_or_nested(path, str(self.sessions_dir))
            ]
            if len(self._child_write_sets) > 64:
                self._child_write_sets.clear()
            self._child_write_sets[(roots, extra)] = cached
        return cached

    def _served_access(
        self, cwd: str | None, roots: list[str] | None, *, agent_directories: tuple[str, ...]
    ) -> policy.AccessSet:
        """Select only admitted roots containing the cwd or requested as agent working directories."""
        if not cwd:
            return policy.AccessSet()
        if roots is None:
            with self._state_lock:
                roots = sorted({p for paths in self._service_roots.values() for p in paths})
        directory = confine.real(cwd)
        return policy.AccessSet(roots=[r for r in roots if r in agent_directories or confine.is_within(directory, r)])

    def _helper_paths(self, access: policy.AccessSet) -> tuple[frozenset[str], frozenset[str]]:
        # Reads and writes must describe the same snapshot of the grants.
        # One unusable command output must not prevent the helper from
        # opening unrelated workspace files. Check after the write-set cache.
        writes = frozenset(p for p in self._scope_writes(access) if not confine.is_hard_linked(p))
        paths = frozenset(p for p in access.paths() if self.is_private(p))
        return paths | writes, writes

    def _refresh_scope(self, key: str) -> None:
        with self._state_lock:
            scope = self._scopes.get(key)
            old = self._scope_helpers.get(key)
            if old is None:
                # Pin Git metadata at binding time even before the first file open.
                if scope is not None:
                    self._git_dirs(self.access_set(scope).roots)
                return
            if scope is not None and (old.paths, old.writes) == self._helper_paths(self.access_set(scope)):
                return
            old.retire()
            self._scope_helpers.pop(key, None)

    def _scope_helper(
        self, scope: policy.Scope, *, protected: Callable[[str], bool] | None = None
    ) -> FileHelper | None:
        with self._state_lock:
            access = self._access_set(scope, self._grant_check(protected))
            needed_paths, needed_writes = self._helper_paths(access)
            helper = self._scope_helpers.get(scope.key)
            if helper is not None and not helper.closed:
                if helper.paths == needed_paths and helper.writes == needed_writes:
                    return helper
                helper.retire()
                self._scope_helpers.pop(scope.key, None)
            helper = self._spawn_helper(sorted(needed_paths), writes=sorted(needed_writes))
            self._scope_helpers[scope.key] = helper
            return helper

    def scope_covers(self, scope: policy.Scope, path: str) -> bool:
        return self.access_set(scope).covers(path)

    # --------------------------------------------------------------- grants

    def grant_mentions(self, scope: policy.Scope, paths: list[str], tool_name: str) -> None:
        """Commit a validated turn's selections together, without yielding between them."""
        if not paths:
            return
        allowed = self._grant_check()
        covered = set(self._access_set(scope, allowed).paths())
        covered.add(str(self.sessions_dir))
        changed = False
        try:
            for path in paths:
                # Check ancestors, not every previous mention in a large batch.
                if path in covered or any(str(parent) in covered for parent in Path(path).parents):
                    self.claim_turn_grants(scope.key, path, access="read", workspace_roots=scope.roots)
                    continue
                if not self.is_private(path) or confine.real(path) != path or not allowed(path):
                    continue
                grant = self._add_grant(scope, "turn", path, "mention", "read")
                changed = True
                covered.add(grant.path)
                self.record_denial(grant.path, scope.key, tool_name, "granted")
        finally:
            if changed:
                self._refresh_scope(scope.key)

    def grant(
        self, scope: policy.Scope, kind: GrantKind, path: str, *, source: str = "user", access: GrantAccess = "read"
    ) -> Grant:
        resolved = confine.real(path)
        allowed = self._grant_check()
        refused = not allowed(resolved)
        if access == "write":
            # Across sessions a write grant would outlive what it was given for.
            refused = refused or kind == "workdir" or self.is_write_protected(resolved, holding_install=True)
        if refused:
            self.audit("grant_refused", scope=scope.key, path=resolved, kind=kind, access=access)
            raise SandboxDenied(resolved, protected=True)
        grant = self._add_grant(scope, kind, resolved, source, access)
        if kind != "once":
            self._refresh_scope(scope.key)
        return grant

    def _add_grant(self, scope: policy.Scope, kind: GrantKind, path: str, source: str, access: GrantAccess) -> Grant:
        grant = self.grants.add(
            scope.key, kind, path, scope.workdir_root, source, access, owner=_current_grant_owner.get()
        )
        self.audit("grant", scope=scope.key, path=grant.path, kind=kind, id=grant.id, access=access)
        return grant

    def revoke(self, grant_id: str) -> Grant | None:
        grant = self.grants.revoke(grant_id)
        if grant is not None:
            self.audit("revoke", scope=grant.scope_key, path=grant.path, kind=grant.kind, id=grant.id)
            self._refresh_scope(grant.scope_key)
        return grant

    def register_owner(self, scope_key: str, owner: str) -> None:
        """Register an active temporary-grant owner for *scope_key*."""
        self.grants.register_owner(scope_key, owner)

    def deregister_owner(self, scope_key: str, owner: str) -> None:
        """Deregister a closed owner without revoking grants still held for live siblings."""
        self.grants.deregister_owner(scope_key, owner)

    def claim_turn_grants(
        self,
        scope_key: str,
        path: str,
        *,
        access: GrantAccess = "read",
        workspace_roots: Sequence[str] = (),
    ) -> None:
        """Bind the active owner to any ``turn`` grant in *scope_key* covering *path* outside *workspace_roots*."""
        owner = _current_grant_owner.get()
        if not owner or not self.grants.has_turn_grants(scope_key):
            return
        resolved = confine.real(path)
        if workspace_roots and any(confine.is_within(resolved, confine.real(root)) for root in workspace_roots):
            return
        self.grants.claim_turn_grants(scope_key, resolved, owner=owner, access=access)

    def end_turn(self, scope_key: str, *, owner: str | None = None) -> None:
        ended = self.grants.end_turn(scope_key, owner=owner)
        if ended:
            self.audit("turn_end", scope=scope_key, revoked=[g.path for g in ended])
            self._refresh_scope(scope_key)

    # ------------------------------------------------------------------ IO

    def _with_retry(self, pick, message: dict[str, Any]) -> int:
        for _attempt in range(3):
            helper = pick()
            if helper is None:
                raise PermissionError(
                    errno_mod.EACCES, "sandbox: nothing is readable in this scope", message.get("path")
                )
            try:
                return helper.request(message)
            except HelperGone:
                continue
        raise confine.ConfineError("file helper keeps failing")

    def open_service(self, path: str, flags: int, mode: int = 0o666) -> int:
        return self._with_retry(self._service, {"op": "open", "path": path, "flags": flags, "mode": mode})

    def opendir_service(self, path: str) -> int:
        return self._with_retry(self._service, {"op": "list", "path": path})

    def _checked_reader(self, scope: policy.Scope, path: str, tool: str) -> Callable[[], FileHelper | None]:
        """Check the target before consuming a one-use grant. Reuse the check only for the first helper."""
        protected = policy.floor_check(self.settings.floor_extra)
        if protected(path):
            self.record_denial(path, scope.key, tool, "protected")
            raise SandboxDenied(path, protected=True)

        first_attempt = True

        def pick() -> FileHelper | None:
            nonlocal first_attempt
            check = protected if first_attempt else None
            first_attempt = False
            return self._scope_helper(scope, protected=check)

        return pick

    def open_scoped(self, scope: policy.Scope, path: str, flags: int, mode: int = 0o666, *, tool: str = "") -> int:
        """Open *path* for model-directed work in *scope* (kernel-checked)."""
        resolved = confine.real(path)
        if flags & _O_DIRECTORY and self._on_way_to_config(resolved):
            # iCode's own secure path walk retries from a shallower folder; not a refusal of anything.
            raise SandboxDenied(resolved)
        pick = self._checked_reader(scope, resolved, tool)
        once = None if flags & _WRITE_FLAGS else self.grants.take_once(scope.key, resolved)
        if once is not None:
            fd = self._open_once(resolved, flags)
            self.audit("once_used", scope=scope.key, path=resolved)
            return fd
        try:
            fd = self._with_retry(pick, {"op": "open", "path": resolved, "flags": flags, "mode": mode})
        except PermissionError as exc:
            self.record_denial(resolved, scope.key, tool, "denied", access="write" if flags & _WRITE_FLAGS else "read")
            raise SandboxDenied(resolved, writing=bool(flags & _WRITE_FLAGS)) from exc
        self.claim_turn_grants(
            scope.key, resolved, access="write" if flags & _WRITE_FLAGS else "read", workspace_roots=scope.roots
        )
        return fd

    def change_scoped(self, scope: policy.Scope, message: dict[str, Any]) -> None:
        """Make a file tool's change through the scope's helper, so the kernel decides where it lands."""
        try:
            self._with_retry(lambda: self._scope_helper(scope), message)
        except PermissionError as exc:
            self.record_denial(str(message["path"]), scope.key, "", "denied", access="write")
            raise SandboxDenied(str(message["path"]), writing=True) from exc
        op = str(message.get("op", ""))
        raw_path = str(message["path"])
        # Symlink creation writes an entry in the link's parent directory; resolving the newly
        # created symlink itself would follow its target instead of the granted parent folder.
        claim_path = (os.path.dirname(raw_path) or raw_path) if op == "symlink" else raw_path
        self.claim_turn_grants(scope.key, claim_path, access="write", workspace_roots=scope.roots)
        raw_dest = message.get("dest")
        if isinstance(raw_dest, str) and raw_dest:
            dest_claim = (os.path.dirname(raw_dest) or raw_dest) if os.path.islink(raw_dest) else raw_dest
            self.claim_turn_grants(scope.key, dest_claim, access="write", workspace_roots=scope.roots)

    def _on_way_to_config(self, path: str) -> bool:
        return path == str(self.config_dir) or confine.is_within(str(self.config_dir), path)

    def opendir_scoped(self, scope: policy.Scope, path: str, *, tool: str = "") -> int:
        resolved = confine.real(path)
        if self._on_way_to_config(resolved):
            raise SandboxDenied(resolved)
        pick = self._checked_reader(scope, resolved, tool)
        try:
            fd = self._with_retry(pick, {"op": "list", "path": resolved})
        except PermissionError as exc:
            self.record_denial(resolved, scope.key, tool, "denied")
            raise SandboxDenied(resolved) from exc
        self.claim_turn_grants(scope.key, resolved, access="read", workspace_roots=scope.roots)
        return fd

    def _open_once(self, path: str, flags: int) -> int:
        # A helper that dies before it is ready is replaced, as for a scope's helper (``_with_retry``).
        for _attempt in range(3):
            helper = self._spawn_helper([path], writes=[])
            try:
                return helper.request({"op": "open", "path": path, "flags": flags & ~_WRITE_FLAGS})
            except HelperGone:
                continue
            finally:
                helper.retire()
        raise confine.ConfineError("file helper keeps failing")

    def open_user(self, path: str, *, flags: int = os.O_RDONLY) -> int:
        """Read a selected file using a one-shot helper, subject to the floor."""
        resolved = confine.real(path)
        if policy.is_protected(resolved, self.settings.floor_extra):
            raise SandboxDenied(resolved, protected=True)
        self.audit("user_open", path=resolved)
        return self._open_once(resolved, flags)

    # -------------------------------------------------------------- commands

    def child_profile(self, scope: policy.Scope | None, cwd: str | None = None) -> confine.Profile:
        # Explicit launches (e.g. an MCP connection being prepared) carry their
        # own roots. Tools keep their scope. Workflow and interactive ACP
        # launches select working directories from their respective workspaces.
        paths = launch.launch_paths.get()
        if scope is not None and not paths.workspace_roots:
            access = self.access_set(scope)
            roots = access.paths()
        else:
            candidate = paths.workspace_roots or workspace_roots()
            admitted = self._partition_roots(candidate)[0] if candidate else None
            access = self._served_access(cwd, admitted, agent_directories=paths.agent_directories)
            roots = admitted if admitted is not None else self.service_paths()
        extra = [p for p in paths.reads if not policy.is_protected(p, self.settings.floor_extra)]
        # Git calibration runs outside the tool scope. Read just its repository
        # without treating the session's grant as another writable workspace.
        reader = workspace_reader.get()
        if scope is None and cwd and reader is not None and reader.snapshot_session:
            directory = confine.real(cwd)
            if not any(confine.is_within(directory, root) for root in roots) and self._snapshot_root(
                reader.snapshot_session, directory
            ):
                extra.append(directory)
        writable_extra = self._write_extras(paths.writes)
        git_dirs = self._git_dirs(access.roots)
        roots = [
            *roots,
            *git_dirs,
            *(p for p in [*extra, *writable_extra] if not policy.contains_private_root(p, self.private_roots)),
        ]
        writes = self._child_writes((*access.writable(), *git_dirs), writable_extra)
        # Existence of ancestor configs, skills, hooks and workflow directories
        # can change between two commands with the exact same workspace.
        # Only scratch directories already accepted for writes need reopening.
        # Reuse that verdict instead of repeating the checks on every spawn.
        scratch = set(policy.temp_write_paths()).intersection(writes)
        allow = policy.child_allow(
            self.config_dir, roots, (*self.settings.shell_allow, *scratch), self.settings.floor_extra
        )
        return confine.Profile(
            mode="except", allow=allow, deny_roots=self.private_roots, restrict_writes=True, write_allow=writes
        )

    def shares_broker_cwd(self) -> bool:
        """A command may inherit the broker's cwd only when it is still ours."""
        return self._broker_cwd is not None and os.path.samestat(self._broker_cwd, os.stat("."))

    def reserve_slot(
        self, scope: policy.Scope | None, *, unconfined: bool = False, cwd: str | None = None
    ) -> tuple[socket.socket, int]:
        """Reserve a broker slot for one command; returns the stub's end of its socket.

        *unconfined* asks for one of the broker's fixed unconfined programs; the
        broker checks the program itself when the stub names it.
        """
        mine, theirs = socket.socketpair()
        try:
            if unconfined:
                message: dict[str, Any] = {"op": "slot", "unconfined": True}
            else:
                message = {"op": "slot", "profile": json.loads(self.child_profile(scope, cwd).to_json())}
            reply = self._call(message, [mine.fileno()])
            if not reply.get("ok"):
                raise confine.ConfineError(reply.get("error", "broker refused the command"))
            return theirs, int(reply.get("slot", 0))
        except BaseException:
            theirs.close()
            raise
        finally:
            mine.close()

    def slot_pid(self, slot_id: int) -> int:
        """The pid of the command a slot started (its session id too), 0 if not started yet."""
        try:
            return int(self._call({"op": "slot_pid", "slot": slot_id}).get("pid", 0))
        except confine.ConfineError:
            return 0

    # ------------------------------------------------------------- reporting

    def record_denial(self, path: str, scope: str, tool: str, outcome: str, access: str = "read") -> None:
        denial = Denial(time.time(), path, scope, tool, outcome, access)
        self.denials.append(denial)
        call_id = ""
        capture = _tool_denials.get()
        if capture is not None:
            scope_key, captured_call_id, pending = capture
            if scope_key == scope:
                pending.append(denial)
                call_id = captured_call_id
        self.audit(
            "deny",
            path=path,
            scope=scope,
            tool=tool,
            outcome=outcome,
            access=access,
            **({"tool_call_id": call_id} if call_id else {}),
        )

    def logged_path(self, path: str) -> str:
        """*path* as logs may hold it: a keyed digest under ``sandbox.files.audit.redact_paths``.

        Keyed, because an unkeyed digest of a path can be confirmed by guessing it.
        The same path keeps the same digest, so a log can still be followed.
        """
        if not self.settings.audit_redact_paths:
            return path
        digest = hmac.new(self._audit_key(), os.fsencode(path), hashlib.sha256).hexdigest()
        return f"hmac:{digest[:16]}"

    def _audit_key(self) -> bytes:
        with self._state_lock:
            if self._redact_key is None:
                target = self.audit_path.with_name("audit.key")
                target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                try:
                    key = self._read_audit_key(target)
                except FileNotFoundError:
                    fd, name = tempfile.mkstemp(prefix=".audit-key-", dir=target.parent)
                    temporary = Path(name)
                    try:
                        with os.fdopen(fd, "wb") as stream:
                            stream.write(secrets.token_bytes(32))
                            stream.flush()
                            os.fsync(stream.fileno())
                        # Complete before publication, and never replace another process's key.
                        with contextlib.suppress(FileExistsError):
                            publish_file_no_replace(temporary, target)
                        key = self._read_audit_key(target)
                    finally:
                        temporary.unlink(missing_ok=True)
                self._redact_key = key
            return self._redact_key

    @staticmethod
    def _read_audit_key(target: Path) -> bytes:
        fd = _raw_os_open(target, os.O_RDONLY)
        try:
            key = os.read(fd, 33)
        finally:
            os.close(fd)
        if len(key) != 32:
            raise OSError(errno_mod.EINVAL, "sandbox audit key must contain exactly 32 bytes", str(target))
        return key

    def _logged_field(self, name: str, value: Any) -> Any:
        if name not in _AUDIT_PATH_FIELDS or not self.settings.audit_redact_paths:
            return value
        if isinstance(value, str):
            return self.logged_path(value)
        if isinstance(value, (list, tuple)):
            return [self.logged_path(item) if isinstance(item, str) else item for item in value]
        return value

    def audit(self, event: str, **fields: Any) -> None:
        """Append an event to the process-wide log, and to its session's own log when it names one.

        Both files are owner-only and hold paths, as the session transcripts do.
        """
        logged = {name: self._logged_field(name, value) for name, value in fields.items()}
        record = {"t": round(time.time(), 3), "pid": os.getpid(), "version": self._version, "event": event, **logged}
        line = (json.dumps(record, ensure_ascii=False) + "\n").encode("utf-8", "backslashreplace")
        self._append_line(self.audit_path, line)
        scope = fields.get("scope")
        if isinstance(scope, str) and scope:
            self._log_to_session(scope, line)

    @staticmethod
    def _append_line(target: Path, line: bytes) -> None:
        with contextlib.suppress(OSError):
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            fd = _raw_os_open(target, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            try:
                os.write(fd, line)
            finally:
                os.close(fd)

    def _log_to_session(self, scope: str, line: bytes) -> None:
        """Write to the session's own log; a session not yet saved has no folder, so its lines wait."""
        with self._state_lock:
            target = self._session_log(scope)
            if target is None and scope not in self._holders and scope not in self._scopes:
                return  # Late events still reach the process log, but cannot resurrect a closed buffer.
            pending = self._session_lines.setdefault(scope, deque(maxlen=200))
            pending.append(line)
            if target is None:
                return
            lines = b"".join(pending)
            self._session_lines.pop(scope, None)
        self._append_line(target, lines)

    def _session_log(self, scope: str) -> Path | None:
        """``<sessions>/<short id>/sandbox_events.jsonl`` when that session folder exists."""
        if not scope.replace("-", "").replace("_", "").isalnum():
            return None
        folder = self.sessions_dir / session_short_id(scope)
        return folder / SESSION_EVENTS_FILE if folder.is_dir() else None


@dataclass
class SandboxSettings:
    """The sandbox's own settings, read before the settings system loads."""

    enabled: bool = False
    on_unavailable: str = "refuse"  # refuse | warn
    main_allow: list[str] = field(default_factory=list)
    shell_allow: list[str] = field(default_factory=list)
    shell_write: list[str] = field(default_factory=list)
    floor_extra: list[str] = field(default_factory=list)
    source: str = "default"
    audit_redact_paths: bool = False
    workdir_off_ignored: bool = False
    """A working directory's settings asked to switch the sandbox off; refused, and said so at startup."""


_runtime: Runtime | None = None
_status = Status()


def runtime() -> Runtime | None:
    """The live runtime, or ``None`` when this process is not sandboxed."""
    return _runtime


def status() -> Status:
    return _runtime.status_snapshot() if _runtime is not None else _status


def status_line() -> str | None:
    return status().line()


def status_report() -> dict[str, Any]:
    return status().report()


def _set_runtime(value: Runtime | None, fallback: Status | None = None) -> None:
    global _runtime, _status
    _runtime = value
    if fallback is not None:
        _status = fallback


def walk_start(directory: str) -> str | None:
    """Deepest directory containing *directory* that this process may open, if any.

    For code that walks a path one component at a time from ``/``: inside the
    sandbox the private roots themselves can't be opened, so such a walk has
    to start below them.
    """
    rt = _runtime
    if rt is None:
        return None
    target = confine.real(directory)
    readable = [*rt.main_allow, *rt.service_paths(), *_readable_tops(rt)]
    candidates = (prefix for p in readable if (prefix := confine.matching_root(target, p)) and os.path.isdir(prefix))
    return max(candidates, key=len, default=None)


def _readable_tops(rt: Runtime) -> list[str]:
    """Linux: the readable children of ``/`` (Landlock can't let ``/`` itself be read without all below it).

    Computed before confinement (``/`` can't be listed afterwards).
    """
    return rt.readable_tops


@contextlib.contextmanager
def user_reads() -> Generator[None]:
    """Reads in this block are of files the person picked themselves (attachments)."""
    token = user_reading.set(True)
    try:
        yield
    finally:
        user_reading.reset(token)


@contextlib.contextmanager
def workdir_config_reads(path: Path) -> Generator[None]:
    """Read the settings of a prospective workdir without binding it to the running session."""
    # The settings reader checks the file relative to an opened parent directory.
    # Keep both names unresolved so a link out of the project cannot qualify.
    token = _workdir_config_path.set(path)
    try:
        yield
    finally:
        _workdir_config_path.reset(token)


def is_workdir_config_path(path: str) -> bool:
    """Match only the prospective settings file and its parent directory."""
    config = _workdir_config_path.get()
    if config is None:
        return False
    # macOS F_GETPATH can return the on-disk spelling of the opened parent
    # when the settings reader subsequently opens the file relative to its fd.
    parent, name = os.path.split(path)
    expected = str(config.parent)
    return path == expected or (name == config.name and confine.same_directory(parent, expected))


@contextlib.contextmanager
def scoped(scope: policy.Scope | None, *, owner: str = "") -> Generator[None]:
    """Run model-directed work under *scope* (binds it to the runtime first)."""
    rt = _runtime
    owner_token = _current_grant_owner.set(owner) if owner else None
    try:
        if rt is None or scope is None:
            yield
            return
        rt.bind_scope(scope)
        token = current_scope.set(scope)
        try:
            yield
        finally:
            current_scope.reset(token)
    finally:
        if owner_token is not None:
            _current_grant_owner.reset(owner_token)

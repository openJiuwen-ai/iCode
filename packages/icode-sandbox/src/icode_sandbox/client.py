# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Sandbox runtime inside the main process: broker connection, helpers, scopes.

One :class:`Runtime` exists per confined iCode process. It owns

- the control socket to the broker (started before the process confined itself),
- the *service* file helper, whose read set is the union of every workspace this
  process currently serves — iCode's own code falls back to it when the kernel
  refuses a direct read (see :mod:`icode_sandbox.patches`),
- one *scope* helper per scope key (a session), whose read set is that
  session's workspace plus its grants — model-directed reads go through it,
- slots for commands: a broker-side reservation a stub process redeems.

A helper is never modified: a changed read set retires the old helper and
starts a new one. Narrowing retires first (no request is served with the old
set once the change returns); widening starts the new one first.
"""

from __future__ import annotations

import asyncio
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
from collections.abc import Awaitable, Callable, Generator, Mapping
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from chrys.foundation.guard import SANDBOX_EVENTS_FILE as SESSION_EVENTS_FILE
from chrys.foundation.guard import GuardStatus as Status
from chrys.foundation.platform.files import publish_file_no_replace
from chrys.foundation.util.session_ids import session_short_id
from icode_sandbox import policy
from icode_sandbox.grants import Grant, GrantAccess, GrantKind, GrantStore
from icode_sandbox.runtime import confine

RUNTIME_DIR = Path(__file__).resolve().parent / "runtime"
_O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)
_WRITE_FLAGS = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND
_FD_LESS_OPS = frozenset({"mkdir", "unlink", "rmdir", "rename", "symlink"})
_AUDIT_PATH_FIELDS = frozenset({"path", "paths", "write_paths", "revoked", "main_allow", "private_roots"})

# The runtime's own bookkeeping must never go through the read hooks it serves.
_raw_os_open = os.open

current_scope: contextvars.ContextVar[policy.Scope | None] = contextvars.ContextVar("sandbox_scope", default=None)
"""The scope whose read set applies to model-directed work in this context."""

wants_controlling_tty: contextvars.ContextVar[bool] = contextvars.ContextVar("sandbox_ctty", default=False)
"""Set while iCode starts a program on a terminal it should control (the TUI's own terminal)."""

launch_error_socket: contextvars.ContextVar[socket.socket | None] = contextvars.ContextVar(
    "sandbox_launch_error_socket", default=None
)
launch_workspace: contextvars.ContextVar[tuple[str, ...]] = contextvars.ContextVar(
    "sandbox_launch_workspace", default=()
)
launch_writes: contextvars.ContextVar[tuple[str, ...]] = contextvars.ContextVar("sandbox_launch_writes", default=())
"""Paths the program started in this context, and no other, may also change."""
launch_reads: contextvars.ContextVar[tuple[str, ...]] = contextvars.ContextVar("sandbox_launch_reads", default=())
"""Extra paths a program *the person configured* (an ACP agent, an MCP server)
may read when iCode starts it: its own files. Never set for model-chosen commands."""

user_reading: contextvars.ContextVar[bool] = contextvars.ContextVar("sandbox_user_reading", default=False)
"""Set while iCode reads a file the *person* chose (an attached image): such a
read goes through a one-shot helper for exactly that file, floor still applied."""

workdir_config_paths: contextvars.ContextVar[tuple[str, ...]] = contextvars.ContextVar(
    "sandbox_workdir_config_paths", default=()
)


workspace_reader: contextvars.ContextVar[Callable[[str, int | None], int | None] | None] = contextvars.ContextVar(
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


class HelperGone(ConnectionError):
    """The helper was retired or died; the caller should retry with the current one."""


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


class _Helper:
    """One confined file helper and the read set it was started with."""

    def __init__(
        self, sock: socket.socket, paths: frozenset[str], version: int, writes: frozenset[str] = frozenset()
    ) -> None:
        self.sock = sock
        self.paths = paths
        self.writes = writes
        self.version = version
        self.lock = threading.Lock()
        self.ready = False
        self.closed = False
        self.pid = 0

    def _await_ready(self) -> None:
        if self.ready:
            return
        message, _fds = confine.recv(self.sock)
        if not message or not message.get("ready"):
            self.closed = True
            raise HelperGone((message or {}).get("error", "file helper failed to start"))
        self.ready = True
        self.pid = int(message.get("pid", 0))

    def request(self, message: dict[str, Any]) -> int:
        with self.lock:
            if self.closed:
                raise HelperGone("retired")
            try:
                self._await_ready()
                confine.send(self.sock, message)
                reply, fds = confine.recv(self.sock)
            except (OSError, ConnectionError) as exc:
                self.closed = True
                raise HelperGone(str(exc)) from exc
            if reply is None:
                self.closed = True
                raise HelperGone("file helper exited")
            if reply.get("ok") and not fds and message.get("op") in _FD_LESS_OPS:
                return -1
            if not reply.get("ok") or not fds:
                for fd in fds:
                    os.close(fd)
                code = int(reply.get("errno") or errno_mod.EACCES)
                raise OSError(code, reply.get("error") or os.strerror(code), message.get("path"))
            for extra in fds[1:]:
                os.close(extra)
            return fds[0]

    def retire(self) -> None:
        with self.lock:
            if not self.closed:
                self.closed = True
                with contextlib.suppress(OSError):
                    self.sock.close()


class Runtime:
    """The sandbox as seen from the confined main process."""

    def __init__(self, *, config_dir: Path, settings: SandboxSettings, sessions_dir: Path | None = None) -> None:
        self.config_dir = Path(confine.real(str(config_dir)))
        self.settings = settings
        self.sessions_dir = Path(
            confine.real(str(sessions_dir if sessions_dir is not None else self.config_dir / "sessions"))
        )
        self.status = Status(requested=True)
        self.grants = GrantStore(self.config_dir / "sandbox")
        self._broker_cwd: os.stat_result | None = None
        self._control: socket.socket | None = None
        self._control_lock = threading.Lock()
        self._state_lock = threading.RLock()
        self._service_roots: dict[str, tuple[str, ...]] = {}
        self._refused_roots: dict[str, frozenset[str]] = {}
        self._service_helper: _Helper | None = None
        self._scopes: dict[str, policy.Scope] = {}
        self._scope_helpers: dict[str, _Helper] = {}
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
        mine, theirs = socket.socketpair()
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
                stdin=subprocess.DEVNULL,
                close_fds=True,
                start_new_session=True,
            )
            try:
                threading.Thread(target=proc.wait, daemon=True).start()
            except BaseException:
                proc.kill()
                proc.wait()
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
        policy.temp_write_paths()
        self.main_allow = policy.main_allow(self.config_dir, [*self.settings.main_allow, str(self.sessions_dir)])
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
                reply, got = confine.recv(self._control)
            except (OSError, ConnectionError) as exc:
                self._broker_lost(str(exc))
                raise confine.ConfineError(f"sandbox broker connection failed: {exc}") from exc
            if reply is None:
                self._broker_lost("broker exited")
                raise confine.ConfineError("sandbox broker exited")
            return reply, got

    def _broker_lost(self, why: str) -> None:
        self._control = None
        if self.status.state == "active":
            self.status.state = "degraded"
        self.status.reasons.append(f"broker lost: {why}")
        self.audit("broker_lost", reason=why)

    def broker_pid(self) -> int:
        return self._broker_pid

    def floor_from_broker(self) -> list[str]:
        return list(self._call({"op": "ping"}).get("floor", []))

    def _spawn_helper(self, paths: list[str], *, writes: list[str]) -> _Helper:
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
        return _Helper(socket.socket(fileno=fds[0]), frozenset(paths), self._version, frozenset(writes))

    # -------------------------------------------------------------- service

    def _needs_read_helper(self, path: str) -> bool:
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
    def workspace_reads(self, roots: tuple[str, ...]) -> Generator[None]:
        """Read a candidate workspace during a synchronous load, before its first tool call.

        Keep the helper local to this reader. A failed build must never register
        the candidate as a service root or change the paths of child processes.
        """
        accepted, _ = self._partition_roots(roots)
        pending = [
            p for p in accepted if self._needs_read_helper(p) and not self.service_covers(p) and os.path.isdir(p)
        ]
        if not pending:
            yield
            return
        helper: _Helper | None = None

        def pick() -> _Helper:
            nonlocal helper
            if helper is None or helper.closed:
                helper = self._spawn_helper(pending, writes=[])
            return helper

        def read(path: str, flags: int | None) -> int | None:
            if current_scope.get() is not None or not any(confine.is_within(path, root) for root in pending):
                return None
            if flags is None:
                return self._with_retry(pick, {"op": "list", "path": path})
            if flags & _WRITE_FLAGS:
                return None
            return self._with_retry(pick, {"op": "open", "path": path, "flags": flags})

        token = workspace_reader.set(read)
        try:
            yield
        finally:
            workspace_reader.reset(token)
            pending.clear()
            if helper is not None:
                helper.retire()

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
            return sorted({p for roots in self._service_roots.values() for p in roots if self._needs_read_helper(p)})

    def service_paths(self) -> list[str]:
        """What iCode's own code may read through the service helper: served roots and their ancestors' configs."""
        roots = self._served_roots()
        return sorted({*roots, *policy.ancestor_configs(roots, self.settings.floor_extra)})

    def _refresh_service(self, paths: list[str] | None = None) -> None:
        old = self._service_helper
        if old is not None and old.paths != frozenset(self.service_paths() if paths is None else paths):
            old.retire()
            self._service_helper = None  # started lazily on first use

    def _service(self) -> _Helper:
        with self._state_lock:
            helper = self._service_helper
            if helper is None or helper.closed:
                paths = self.service_paths()
                if not paths:
                    raise SandboxDenied("", reason="sandbox: no workspace is being served")
                helper = self._spawn_helper(paths, writes=self._writable_only(paths))
                self._service_helper = helper
            return helper

    def service_covers(self, path: str) -> bool:
        # Most lookups are inside a workspace. Only an ancestor config can
        # require a fresh scan and a wider or narrower helper between loads.
        if any(confine.is_within(path, root) for root in self._served_roots()):
            return True
        if os.path.basename(path) not in policy.ANCESTOR_CONFIG_NAMES:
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

    def _grant_check(self) -> Callable[[str], bool]:
        """Share path observations only within one decision, never across calls."""
        checks = confine.PathRelations()
        protected = policy.floor(self.settings.floor_extra)

        def allowed(path: str) -> bool:
            return not (
                confine.is_hard_linked(path)
                or any(checks.same_or_nested(path, entry) for entry in protected)
                or policy.contains_private_root(path, self.private_roots)
            )

        return allowed

    def access_set(self, scope: policy.Scope) -> policy.AccessSet:
        allowed = self._grant_check()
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

    def _served_access(self, cwd: str | None, roots: list[str] | None = None) -> policy.AccessSet:
        """A command iCode starts outside any tool call may change the workspace it runs in, no other."""
        if not cwd:
            return policy.AccessSet()
        if roots is None:
            with self._state_lock:
                roots = sorted({p for paths in self._service_roots.values() for p in paths})
        directory = confine.real(cwd)
        return policy.AccessSet(roots=[r for r in roots if confine.is_within(directory, r)])

    def _helper_paths(self, scope: policy.Scope) -> tuple[frozenset[str], frozenset[str]]:
        # Reads and writes must describe the same snapshot of the grants.
        access = self.access_set(scope)
        # One unusable command output must not prevent the helper from
        # opening unrelated workspace files. Check after the write-set cache.
        writes = frozenset(p for p in self._scope_writes(access) if not confine.is_hard_linked(p))
        paths = frozenset(p for p in access.paths() if self._needs_read_helper(p))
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
            if scope is not None and (old.paths, old.writes) == self._helper_paths(scope):
                return
            old.retire()
            self._scope_helpers.pop(key, None)

    def _scope_helper(self, scope: policy.Scope) -> _Helper | None:
        with self._state_lock:
            needed_paths, needed_writes = self._helper_paths(scope)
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
        covered = set(self.access_set(scope).paths())
        covered.add(str(self.sessions_dir))
        allowed = self._grant_check()
        changed = False
        try:
            for path in paths:
                # Check ancestors, not every previous mention in a large batch.
                if path in covered or any(str(parent) in covered for parent in Path(path).parents):
                    continue
                if not self._needs_read_helper(path) or confine.real(path) != path or not allowed(path):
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
        grant = self.grants.add(scope.key, kind, path, scope.workdir_root, source, access)
        self.audit("grant", scope=scope.key, path=grant.path, kind=kind, id=grant.id, access=access)
        return grant

    def revoke(self, grant_id: str) -> Grant | None:
        grant = self.grants.revoke(grant_id)
        if grant is not None:
            self.audit("revoke", scope=grant.scope_key, path=grant.path, kind=grant.kind, id=grant.id)
            self._refresh_scope(grant.scope_key)
        return grant

    def end_turn(self, scope_key: str) -> None:
        ended = self.grants.end_turn(scope_key)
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

    def open_scoped(self, scope: policy.Scope, path: str, flags: int, mode: int = 0o666, *, tool: str = "") -> int:
        """Open *path* for model-directed work in *scope* (kernel-checked)."""
        resolved = confine.real(path)
        if flags & _O_DIRECTORY and self._on_way_to_config(resolved):
            # iCode's own secure path walk retries from a shallower folder; not a refusal of anything.
            raise SandboxDenied(resolved)
        if policy.is_protected(resolved, self.settings.floor_extra):
            self.record_denial(resolved, scope.key, tool, "protected")
            raise SandboxDenied(resolved, protected=True)
        once = None if flags & _WRITE_FLAGS else self.grants.take_once(scope.key, resolved)
        if once is not None:
            fd = self._open_once(resolved, flags)
            self.audit("once_used", scope=scope.key, path=resolved)
            return fd
        try:
            return self._with_retry(
                lambda: self._scope_helper(scope), {"op": "open", "path": resolved, "flags": flags, "mode": mode}
            )
        except PermissionError as exc:
            self.record_denial(resolved, scope.key, tool, "denied", access="write" if flags & _WRITE_FLAGS else "read")
            raise SandboxDenied(resolved, writing=bool(flags & _WRITE_FLAGS)) from exc

    def change_scoped(self, scope: policy.Scope, message: dict[str, Any]) -> None:
        """Make a file tool's change through the scope's helper, so the kernel decides where it lands."""
        try:
            self._with_retry(lambda: self._scope_helper(scope), message)
        except PermissionError as exc:
            self.record_denial(str(message["path"]), scope.key, "", "denied", access="write")
            raise SandboxDenied(str(message["path"]), writing=True) from exc

    def _on_way_to_config(self, path: str) -> bool:
        return path == str(self.config_dir) or confine.is_within(str(self.config_dir), path)

    def opendir_scoped(self, scope: policy.Scope, path: str, *, tool: str = "") -> int:
        resolved = confine.real(path)
        if self._on_way_to_config(resolved):
            raise SandboxDenied(resolved)
        if policy.is_protected(resolved, self.settings.floor_extra):
            self.record_denial(resolved, scope.key, tool, "protected")
            raise SandboxDenied(resolved, protected=True)
        try:
            return self._with_retry(lambda: self._scope_helper(scope), {"op": "list", "path": resolved})
        except PermissionError as exc:
            self.record_denial(resolved, scope.key, tool, "denied")
            raise SandboxDenied(resolved) from exc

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
        if candidate := launch_workspace.get():
            # An MCP connection can be built before its workspace commits.
            # Read the candidate folders, write only within the one hosting cwd.
            roots, _ = self._partition_roots(candidate)
            access = self._served_access(cwd, roots)
        elif scope is None:
            access = self._served_access(cwd)
            roots = self.service_paths()
        else:
            access = self.access_set(scope)
            roots = access.paths()
        extra = [p for p in launch_reads.get() if not policy.is_protected(p, self.settings.floor_extra)]
        writable_extra = self._write_extras(launch_writes.get())
        git_dirs = self._git_dirs(access.roots)
        roots = [
            *roots,
            *git_dirs,
            *(p for p in [*extra, *writable_extra] if not policy.contains_private_root(p, self.private_roots)),
        ]
        writes = self._child_writes((*access.writable(), *git_dirs), writable_extra)
        # Existence of ancestor configs, skills, hooks and workflow directories
        # can change between two commands with the exact same workspace.
        allow = policy.child_allow(self.config_dir, roots, self.settings.shell_allow, self.settings.floor_extra)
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
        finally:
            mine.close()
        if not reply.get("ok"):
            theirs.close()
            raise confine.ConfineError(reply.get("error", "broker refused the command"))
        return theirs, int(reply.get("slot", 0))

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
        line = (json.dumps(record, ensure_ascii=False) + "\n").encode()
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
    candidates = [p for p in readable if confine.is_within(target, p) and os.path.isdir(p)]
    return max(candidates, key=len) if candidates else None


def _readable_tops(rt: Runtime) -> list[str]:
    """Linux: the readable children of ``/`` (Landlock can't let ``/`` itself be read without all below it).

    Computed before confinement (``/`` can't be listed afterwards).
    """
    return rt.readable_tops


def find_program(command: str, cwd: str, env: Mapping[str, str] | None) -> str | None:
    """Resolve bare commands using the child's PATH, including relative and empty entries."""
    import shutil

    search = os.pathsep.join(p if os.path.isabs(p) else os.path.join(cwd, p) for p in os.get_exec_path(env))
    return shutil.which(command, path=search)


def configured_program_paths(
    command: str,
    args: tuple[str, ...] | list[str] = (),
    cwd: str | None = None,
    *,
    env: Mapping[str, str] | None = None,
) -> list[str]:
    """The program's own folder, the files its arguments name and its chosen working directory."""

    found: list[str] = []

    def add_path(path: str, *, program: bool = False) -> None:
        # "." may still exist after the launch directory has been unlinked.
        # Ignore unnamed paths without losing the other absolute arguments.
        try:
            target = confine.real(path)
        except FileNotFoundError:
            return
        found.append(os.path.dirname(target) if program or not os.path.isdir(target) else target)

    if cwd and os.path.isdir(cwd):
        add_path(cwd)
    # Resolve relative names only when needed. An absolute command works
    # even when the launch directory no longer has a name.
    base = cwd if cwd is not None else "."
    if os.sep in command:
        resolved = command if os.path.isabs(command) else os.path.join(base, command)
    else:
        resolved = find_program(command, base, env)
    if resolved:
        add_path(resolved, program=True)
    for arg in args:
        candidate = arg if os.path.isabs(arg) or cwd is None else os.path.join(cwd, arg)
        if os.path.exists(candidate):
            add_path(candidate)
    return found


@contextlib.contextmanager
def controlling_terminal() -> Generator[None]:
    """The program started in this block takes its stdin terminal as controlling terminal.

    Outside the sandbox the caller's ``preexec_fn`` does that in the child;
    under it the child iCode holds is a stub, so the real program — a session
    leader in the broker — must take the terminal instead, and the stub must not.
    """
    token = wants_controlling_tty.set(True)
    try:
        yield
    finally:
        wants_controlling_tty.reset(token)


@contextlib.contextmanager
def _exec_status() -> Generator[Callable[[], Awaitable[None]]]:
    """Wait asynchronously for the real exec, independently of the program's exit status."""
    reader, writer = socket.socketpair()
    with reader, writer:
        reader.setblocking(False)

        async def check() -> None:
            writer.close()
            # One byte carries the native Linux/macOS errno. EOF leaves the
            # protocol handshake responsible for any later failure.
            data = await asyncio.get_running_loop().sock_recv(reader, 1)
            if data:
                raise OSError(data[0], os.strerror(data[0]))

        with launch_error_socket.set(writer):
            yield check


@contextlib.contextmanager
def launching_configured(
    paths: list[str],
    *,
    writes: list[str] | tuple[str, ...] = (),
    workspace_roots: tuple[str, ...] = (),
    verify_exec: bool = False,
) -> Generator[Callable[[], Awaitable[None]] | None]:
    """Commands started in this block may also read *paths* and change *writes* (the floors still apply)."""
    with launch_workspace.set(workspace_roots), launch_reads.set(tuple(paths)), launch_writes.set(tuple(writes)):
        if verify_exec and runtime() is not None:
            with _exec_status() as check:
                yield check
        else:
            yield None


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
    token = workdir_config_paths.set((str(path), str(path.parent)))
    try:
        yield
    finally:
        workdir_config_paths.reset(token)


@contextlib.contextmanager
def scoped(scope: policy.Scope | None) -> Generator[None]:
    """Run model-directed work under *scope* (binds it to the runtime first)."""
    rt = _runtime
    if rt is None or scope is None:
        yield
        return
    rt.bind_scope(scope)
    token = current_scope.set(scope)
    try:
        yield
    finally:
        current_scope.reset(token)

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Process guard lifecycle and the public interface used by iCode.

Startup selects the built-in implementation before any worker thread starts.
Disabled processes keep a no-op guard without importing the implementation.
"""

from __future__ import annotations

import contextlib
import contextvars
import os
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Protocol

from chrys.foundation.branding import APP_DISPLAY_NAME
from chrys.foundation.sandbox import startup
from chrys.foundation.sandbox.selection import SandboxBackend, SandboxSelection

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Generator, Mapping
    from types import ModuleType

    from chrys.foundation.sandbox.process.client import Runtime

ENV_ENABLED = startup.ENV_ENABLED
ENV_ON_UNAVAILABLE = startup.ENV_ON_UNAVAILABLE
Decision = startup.Decision
SANDBOX_EVENTS_FILE = "sandbox_events.jsonl"
EXIT_UNAVAILABLE = 78
FORK_SELECTION_OPTION = "--__sandbox-selection="


_workspace = contextvars.ContextVar[tuple[str, ...]]("admitted_workspace", default=())


@contextlib.contextmanager
def host_storage() -> Generator[None]:
    """Scope synchronous iCode storage I/O only, never callbacks or child launches."""
    with current().host_storage():
        yield


def workspace_roots() -> tuple[str, ...]:
    """Roots of this task's admitted workspace, independent of the host chat."""
    return _workspace.get()


@contextlib.contextmanager
def workspace_context(roots: tuple[str, ...]) -> Generator[None]:
    """Bind only immutable roots. File helpers belong to the synchronous reader."""
    with _workspace.set(roots):
        yield


def matches_workspace(cwd: str) -> bool:
    """Check a saved working directory against this sandbox's primary root."""
    roots = workspace_roots()
    try:
        return os.path.samefile(cwd, roots[0] if roots else os.getcwd())
    except OSError, ValueError:
        return False


@dataclass(frozen=True)
class WorkspaceObserver:
    """Carry the tool's workspace and session identity, never an open helper or a grant."""

    session_id: str | None = None
    roots: tuple[str, ...] = field(default_factory=workspace_roots)

    def __call__[**P, T](self, observe: Callable[P, T]) -> Callable[P, T]:
        if not (self.roots or self.session_id) or not current().active:
            return observe

        def run(*args: P.args, **kwargs: P.kwargs) -> T:
            with workspace_context(self.roots), current().workspace_reads(self.roots, snapshot_session=self.session_id):
                return observe(*args, **kwargs)

        return run


@dataclass
class GuardStatus:
    state: str = "inactive"  # active | degraded | inactive
    requested: bool = False
    mechanism: str = ""
    reasons: list[str] = field(default_factory=list)
    inherited: bool = False
    capabilities: dict[str, bool] = field(default_factory=dict)
    """What the guard's backend on this platform can do, as it declares it."""

    def label(self) -> str:
        if self.state == "inactive" and self.requested:
            return "requested-not-active"
        return self.state

    def line(self) -> str | None:
        if not self.requested:
            return None
        mechanism = f" ({self.mechanism})" if self.mechanism else ""
        reasons = f": {'; '.join(self.reasons)}" if self.reasons else ""
        return f"Sandbox: {self.label()}{mechanism}{reasons}"

    def report(self) -> dict[str, Any]:
        """ACP and JSON represent a failed request with separate state and requested fields."""
        return {
            "state": self.state,
            "requested": self.requested,
            "mechanism": self.mechanism,
            "reasons": list(self.reasons),
        }


class Guard(Protocol):
    """What iCode's core asks of a loaded guard."""

    @property
    def active(self) -> bool:
        """Whether this process runs under the guard (it confined itself at start)."""
        ...

    def status(self) -> GuardStatus: ...

    def active_runtime(self) -> Runtime | None: ...

    def session_scope(
        self, session_id: str | None, roots: list[str], cwd: str | None
    ) -> contextlib.AbstractContextManager[None]: ...

    def approval_preview_context(self) -> contextvars.Context: ...

    def host_storage(self) -> contextlib.AbstractContextManager[None]: ...

    def skill_resource_read(self, path: Path | None) -> contextlib.AbstractContextManager[None]: ...

    def user_reads(self) -> contextlib.AbstractContextManager[None]: ...

    def workspace_reads(
        self, roots: tuple[str, ...], *, snapshot_session: str | None = None
    ) -> contextlib.AbstractContextManager[None]: ...

    def workdir_config_reads(self, path: Path) -> contextlib.AbstractContextManager[None]: ...

    def launching_configured(
        self,
        command: str | None = None,
        args: tuple[str, ...] | list[str] = (),
        cwd: str | None = None,
        *,
        env: Mapping[str, str] | None = None,
        reads: list[str] | tuple[str, ...] = (),
        writes: list[str] | tuple[str, ...] = (),
        workspace_roots: tuple[str, ...] = (),
        agent_directories: tuple[str, ...] = (),
        verify_exec: bool = False,
    ) -> contextlib.AbstractContextManager[Callable[[], Awaitable[None]] | None]:
        """When verifying exec, await the returned check after spawn and before leaving the block."""
        ...

    def controlling_terminal(self) -> contextlib.AbstractContextManager[None]: ...

    def walk_start(self, directory: str) -> str | None: ...


class _NoGuard:
    """No guard: every hook does nothing."""

    def __init__(self, status: GuardStatus | None = None) -> None:
        self._status = status or GuardStatus()

    @property
    def active(self) -> bool:
        return False

    def status(self) -> GuardStatus:
        return self._status

    def active_runtime(self) -> Runtime | None:
        return None

    def session_scope(
        self, session_id: str | None, roots: list[str], cwd: str | None
    ) -> contextlib.AbstractContextManager[None]:
        return contextlib.nullcontext()

    def approval_preview_context(self) -> contextvars.Context:
        return contextvars.Context()

    def host_storage(self) -> contextlib.AbstractContextManager[None]:
        return contextlib.nullcontext()

    def skill_resource_read(self, path: Path | None) -> contextlib.AbstractContextManager[None]:
        return contextlib.nullcontext()

    def user_reads(self) -> contextlib.AbstractContextManager[None]:
        return contextlib.nullcontext()

    def workspace_reads(
        self, roots: tuple[str, ...], *, snapshot_session: str | None = None
    ) -> contextlib.AbstractContextManager[None]:
        return contextlib.nullcontext()

    def workdir_config_reads(self, path: Path) -> contextlib.AbstractContextManager[None]:
        return contextlib.nullcontext()

    def launching_configured(
        self,
        command: str | None = None,
        args: tuple[str, ...] | list[str] = (),
        cwd: str | None = None,
        *,
        env: Mapping[str, str] | None = None,
        reads: list[str] | tuple[str, ...] = (),
        writes: list[str] | tuple[str, ...] = (),
        workspace_roots: tuple[str, ...] = (),
        agent_directories: tuple[str, ...] = (),
        verify_exec: bool = False,
    ) -> contextlib.AbstractContextManager[Callable[[], Awaitable[None]] | None]:
        return contextlib.nullcontext()

    def controlling_terminal(self) -> contextlib.AbstractContextManager[None]:
        return contextlib.nullcontext()

    def walk_start(self, directory: str) -> str | None:
        return None


_current: Guard = _NoGuard()
_launch_decision: Decision | None = None
_fork_selection: SandboxSelection | None = None


def current() -> Guard:
    """The guard of this process (a do-nothing one when none was asked for)."""
    return _current


def check_entry_write(path: str) -> None:
    """Check and audit a proposed entry change without performing it."""
    if current().active_runtime() is not None:
        from chrys.foundation.sandbox.process.patches import check_entry_write as check

        check(path)


def status() -> GuardStatus:
    return _current.status()


def status_line() -> str | None:
    """One line on the guard for headless output, or ``None`` when it was not asked for."""
    return status().line()


def status_report() -> dict[str, Any]:
    """The guard's status as data (ACP initialize metadata, JSON output)."""
    return status().report()


def set_current(guard: Guard, *, decision: Decision | None = None) -> None:
    """Install *guard* for this process (the loader and tests only)."""
    global _current, _launch_decision
    _current = guard
    _launch_decision = decision


def startup_fork_selection() -> SandboxSelection | None:
    """Inherited backend and enable state carried from a parent TUI window, if any."""
    return _fork_selection


def clear_fork_selection() -> None:
    """Release the inherited fork snapshot once settings have been explicitly reloaded."""
    global _fork_selection
    _fork_selection = None


def fork_flags(selection: SandboxSelection | None = None) -> list[str]:
    """Carry the parent's choice and effective failure policy across desktop launches.

    A workdir-only request may warn; promoting it to an explicit request in the
    child must not silently turn that warning into a startup refusal. Preserve
    the running backend and enable state even when a terminal host does not
    inherit our environment or settings on disk have since changed. *selection*,
    when supplied by the originating window, reflects its effective live state
    without letting unrelated previews mutate process-wide guard state.
    """
    decision = _launch_decision
    live = selection if selection is not None and not selection.problem else None
    if decision is None:
        if live is not None and live.backend == SandboxBackend.JIUWENBOX and live.enabled:
            return [f"{FORK_SELECTION_OPTION}{SandboxBackend.JIUWENBOX}:on", *startup.startup_flags(False)]
        return startup.startup_flags(True) if status().requested else []
    backend = decision.backend
    selected_enabled = decision.selected_enabled
    if live is not None and live.backend == backend and backend == SandboxBackend.JIUWENBOX:
        selected_enabled = live.enabled
    state = "on" if selected_enabled else "off"
    policy = ("warn" if decision.source == "workdir" else decision.on_unavailable) if decision.enabled else None
    flags = startup.startup_flags(decision.enabled, policy)
    # A real process CLI override survives reloads in every generation.
    # Synthesized startup flags for a settings-only selection do not.
    if decision.file_flag is not None:
        flags.append(startup.FORK_FILE_OVERRIDE)
    return [f"{FORK_SELECTION_OPTION}{backend}:{state}", *flags]


def restore_fork_selection(argv: list[str]) -> list[str]:
    """Restore the small selector payload of an internal TUI child before bootstrap.

    Terminal servers may replace the environment. The payload carries the
    backend, enable bit and origin of the accompanying file switch.
    Recorded as a startup snapshot rather than environment variables, so
    same-backend settings reloads keep working in the forked window.
    The CLI calls this only for its private TUI-subprocess entrypoint.
    """
    global _fork_selection
    rest: list[str] = []
    parsed: SandboxSelection | None = None
    args = iter(argv)
    for arg in args:
        if arg == "--":
            rest.extend([arg, *args])
            break
        if not arg.startswith(FORK_SELECTION_OPTION):
            rest.append(arg)
            continue
        backend, _, state = arg.removeprefix(FORK_SELECTION_OPTION).partition(":")
        if backend not in SandboxBackend or state not in {"on", "off"}:
            sys.stderr.write(f"{APP_DISPLAY_NAME}: invalid sandbox selection for the new window.\n")
            raise SystemExit(2)
        parsed = SandboxSelection(backend, state == "on")
    _fork_selection = parsed
    return rest


def decide(
    argv: list[str],
    config_dir: Path,
    env: Mapping[str, str] | None = None,
    *,
    resolve_launch_roots: Callable[[list[str]], list[str]] | None = None,
) -> tuple[list[str], Decision]:
    return startup.decide(
        argv, config_dir, env, fork_selection=_fork_selection, resolve_launch_roots=resolve_launch_roots
    )


def _load_process_guard() -> ModuleType:
    """Load only the implementation shipped alongside this facade."""
    from chrys.foundation.sandbox.process import guard as backend

    expected = Path(__file__).resolve().parent / "sandbox" / "process" / "guard.py"
    if Path(backend.__file__).resolve() != expected:
        raise LookupError("the process guard is outside the installed iCode package")
    return backend


ENV_INHERITED = "CHRYS_FILE_SANDBOX_INHERITED"
"""Set by the guard on the programs it starts confined (a workflow worker, an ``icode`` run in a command)."""


_process_confined = False


def note_confined() -> None:
    """Called by a guard once it has confined this process: that is for good, whichever guard is current later."""
    global _process_confined
    _process_confined = True


def confined() -> bool:
    """Whether this process runs under a guard: its own, or one it was started inside."""
    return _process_confined or _current.active or os.environ.get(ENV_INHERITED) == "1"


def startup_session_workdir() -> Path | None:
    """Reuse the dispatcher's session lookup, including an unresolved selector."""
    if _launch_decision is None:
        # Direct TUI entry without the CLI dispatcher retains its launch directory.
        return Path.cwd()
    roots = _launch_decision.launch_roots
    return Path(roots[0]) if roots else None


def startup_file_flag() -> bool | None:
    """The immutable CLI file switch; absent for a launch without that option."""
    return _launch_decision.file_flag if _launch_decision is not None else None


def runtime_selection(configured: SandboxSelection) -> SandboxSelection:
    """Keep startup-only selection and explicit file-guard flags effective on reload."""
    decision = _launch_decision
    if configured.problem or decision is None:
        return configured
    if decision.backend == "process":
        if configured.enabled and configured.backend == SandboxBackend.JIUWENBOX:
            return SandboxSelection("process", decision.enabled, "Changing sandbox.backend requires restarting iCode.")
        return SandboxSelection("process", decision.enabled)
    if configured.backend == "process" and decision.source in {"env", "cli"} and not decision.enabled:
        return SandboxSelection("process", False)
    return configured


def process_selection_problem() -> str:
    """A settings reload cannot install process protection after startup.

    An explicit legacy warn policy keeps its visibly degraded behavior; a
    missing startup call or a newly enabled setting is not that permission.
    """
    st = status()
    if current().active or (st.inherited and st.state == "active"):
        return ""
    decision = _launch_decision
    if (
        decision is not None
        and decision.enabled
        and st.requested
        and (decision.on_unavailable == "warn" or decision.source == "workdir")
    ):
        return ""
    return "The process sandbox is not active. Restart iCode to apply sandbox.backend/enabled."


def unavailable(decision: Decision, reason: str, *, as_json: bool | None = None) -> GuardStatus:
    """A guard was asked for and can't be had: refuse to start, or warn and run without it.

    A working directory's own settings can ask for it but never stop iCode
    starting: from a repository, the request only warns.
    """
    use_json = decision.json_stderr if as_json is None else as_json
    st = GuardStatus(state="inactive", requested=True, reasons=[*decision.configuration_warnings, reason])
    set_current(_NoGuard(st), decision=decision)
    if decision.on_unavailable == "refuse" and decision.source != "workdir":
        plain = (
            f"{APP_DISPLAY_NAME}: the sandbox was requested but cannot be enabled: {reason}\n"
            f"  Start with --no-sandbox, or set {ENV_ON_UNAVAILABLE}=warn to start without it.\n"
        )
        startup.emit_startup_error(
            plain,
            as_json=use_json,
            code="sandbox_unavailable",
            message=f"the sandbox was requested but cannot be enabled: {reason}",
        )
        raise SystemExit(EXIT_UNAVAILABLE)
    startup.emit_startup_warning(
        f"{APP_DISPLAY_NAME}: WARNING: sandbox requested but NOT active: {reason}\n",
        as_json=use_json,
        code="sandbox_unavailable",
        message=f"sandbox requested but NOT active: {reason}",
    )
    return st


def install_at_startup(
    argv: list[str],
    *,
    config_dir: Path | None = None,
    resolve_launch_roots: Callable[[list[str]], list[str]] | None = None,
) -> tuple[list[str], GuardStatus]:
    """Decide and, when asked for, load and start the guard; return the remaining argv.

    Called first thing in the command dispatcher, before any thread exists.
    """
    as_json = startup.wants_json_stderr(argv)
    if _current.active:
        # A second entry into ``main`` in the same process: the decision was made once.
        rest, _decision = decide(argv, config_dir or _config_dir())
        return rest, _current.status()
    if config_dir is None:
        config_dir = _config_dir()
    try:
        rest, decision = decide(argv, config_dir, resolve_launch_roots=resolve_launch_roots)
    except ValueError as exc:
        startup.emit_startup_error(
            f"{APP_DISPLAY_NAME}: {exc}\n",
            as_json=as_json,
            code="sandbox_config_error",
            message=str(exc),
        )
        raise SystemExit(EXIT_UNAVAILABLE) from None
    for warning in decision.configuration_warnings:
        startup.emit_startup_warning(
            f"{APP_DISPLAY_NAME}: WARNING: {warning}\n",
            as_json=as_json,
            code="sandbox_config_warning",
            message=warning,
        )
    if decision.settings_problem:
        startup.emit_startup_warning(
            f"{APP_DISPLAY_NAME}: the file-access sandbox settings could not be read: {decision.settings_problem}\n"
            "  They are not used for this start; fix the file, or start with --sandbox.\n",
            as_json=as_json,
            code="sandbox_settings_unreadable",
            message=f"the file-access sandbox settings could not be read: {decision.settings_problem}",
        )
    if not decision.enabled:
        reasons = [f"settings not read: {decision.settings_problem}"] if decision.settings_problem else []
        set_current(_NoGuard(GuardStatus(reasons=[*decision.configuration_warnings, *reasons])), decision=decision)
        return rest, _current.status()
    try:
        backend = _load_process_guard()
    except Exception as exc:
        return rest, unavailable(decision, str(exc), as_json=as_json)
    try:
        guard = backend.install(rest, decision, config_dir)
    except SystemExit:
        raise
    except Exception as exc:
        return rest, unavailable(decision, f"{type(exc).__name__}: {exc}", as_json=as_json)
    set_current(guard, decision=decision)
    return rest, guard.status()


def _config_dir() -> Path:
    from chrys.foundation.platform import get_platform

    return get_platform().config_dir

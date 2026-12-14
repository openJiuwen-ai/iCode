# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The one place iCode's core meets a process-level guard (the file-access sandbox).

A guard confines what iCode and every program it starts can read and change.
It is bundled with iCode and loaded only when
the person asked for it, at startup and before any thread exists; the rest of
iCode talks to it only through this module. With no guard asked for, every
function here does nothing, so iCode behaves as it does without one.

Rules this module enforces, not the guard:

- **Asked for or not** is decided here, once, from ``--sandbox``/``--no-sandbox``,
  then ``CHRYS_FILE_SANDBOX``, then ``sandbox.files.enabled`` in the working directory's
  settings (only when the person enabled those, and they can only turn it on), then in the user's ``settings.yaml``.
- **Where it comes from**: the ``chrys.runtime_guards`` entry point of the
  ``icode-tui`` distribution only; another distribution offering the same
  entry is ignored.
- **Asked for but unavailable** (not installed, failing to load, failing its
  own check): iCode refuses to start, or with ``on_unavailable: warn`` starts
  without it and shows that it is not active. It never runs a program outside
  a guard that is on.
"""

from __future__ import annotations

import contextlib
import os
import sys
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Protocol

from chrys.foundation.branding import APP_DISPLAY_NAME
from chrys.foundation.sandbox.selection import (
    BACKEND_CHOICES,
    SandboxBackend,
    SandboxSelection,
    sandbox_paths,
    select_backend,
)

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from chrys.foundation.models.execution_validity import ExecutionValidity

ENTRY_POINT_GROUP = "chrys.runtime_guards"
DISTRIBUTION = "icode-tui"
SANDBOX_EVENTS_FILE = "sandbox_events.jsonl"
ENV_ENABLED = "CHRYS_FILE_SANDBOX"
ENV_ON_UNAVAILABLE = "CHRYS_FILE_SANDBOX_ON_UNAVAILABLE"
EXIT_UNAVAILABLE = 78
FORK_SELECTION_OPTION = "--__sandbox-selection="
_FORK_FILE_OVERRIDE = "--__sandbox-file-override"


@dataclass
class Decision:
    """Whether a guard was asked for, and what to do when it can't be had."""

    enabled: bool = False
    backend: str = "process"
    selected_enabled: bool = False
    """Common selection; ``enabled`` above refers only to the process guard."""
    source: str = "default"  # default | settings | workdir | env | cli
    file_flag: bool | None = None
    """Explicit legacy CLI switch, retained for the settings loader's CLI layer."""
    on_unavailable: str = "refuse"  # refuse | warn
    workdir_off_ignored: bool = False
    """The working directory's settings asked to turn it off, which they cannot."""
    launch_roots: tuple[str, ...] | None = None
    """Startup directories resolved by the frontend; None uses the basic cwd parser."""
    configuration_warnings: list[str] = field(default_factory=list)
    """Safe diagnostics for invalid trusted values; never include their raw contents."""
    settings_problem: str = ""
    """Why the user's settings file could not be read; its sandbox settings were not used."""
    json_stderr: bool = False
    """Whether startup diagnostics should be emitted as JSON lines on stderr (``run --json``)."""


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


class ToolCallHost(Protocol):
    """What a tool call's approval middleware offers the guard."""

    @property
    def session_id(self) -> str | None: ...

    @property
    def workspace_roots(self) -> list[str]: ...

    @property
    def workspace_cwd(self) -> str | None: ...

    @property
    def execution_validity(self) -> ExecutionValidity:
        """Capture at call entry; recheck after awaits and before granting access."""
        ...

    @property
    def can_request(self) -> bool:
        """False for sub-agents: they share their parent's grants but can't ask for more."""
        ...

    def tool_kind(self, context: Any) -> str: ...

    def tool_call_id(self, context: Any) -> str: ...

    def may_ask(self) -> bool:
        """Whether the person can be asked now (manual approval)."""
        ...

    def user_messages(self) -> list[str]: ...

    async def ask(self, context: Any, *, path: str, tool_name: str, kind: str, intent: str, offer: Any) -> Any:
        """Ask about *path* within this execution; None if no human decision exists.

        Apply an approved grant synchronously after checking execution_validity.
        Access approval is separate from ordinary tool approval and execution.
        """
        ...

    def refuse(self, context: Any, message: str) -> None:
        """End the call with *message* as its result, recorded as refused by the guard."""
        ...

    async def publish(self, event: Any) -> None: ...


class ToolCalls(Protocol):
    """A guard's part in one agent's tool calls."""

    async def run(self, context: Any, proceed: Callable[[], Awaitable[None]]) -> None:
        """Run the call within the guard's scope, asking or refusing first as needed; *proceed* runs it."""
        ...

    def prepare_workspace_activation(self) -> Callable[[], None]:
        """Resolve the candidate roots and return a callback for a successful installation."""
        ...

    def end_turn(self) -> None:
        """End the logical turn's temporary grants; retain session grants."""
        ...

    def close(self) -> None:
        """Release this owner; the last owner discards temporary scope grants. Safe to repeat."""
        ...


class Guard(Protocol):
    """What iCode's core asks of a loaded guard."""

    @property
    def active(self) -> bool:
        """Whether this process runs under the guard (it confined itself at start)."""
        ...

    def status(self) -> GuardStatus: ...

    def tool_calls(self, host: ToolCallHost) -> ToolCalls: ...

    def session_scope(
        self, session_id: str | None, roots: list[str], cwd: str | None
    ) -> contextlib.AbstractContextManager[None]: ...

    def user_reads(self) -> contextlib.AbstractContextManager[None]: ...

    def workspace_reads(self, roots: tuple[str, ...]) -> contextlib.AbstractContextManager[None]: ...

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
        verify_exec: bool = False,
    ) -> contextlib.AbstractContextManager[Callable[[], Awaitable[None]] | None]:
        """When verifying exec, await the returned check after spawn and before leaving the block."""
        ...

    def controlling_terminal(self) -> contextlib.AbstractContextManager[None]: ...

    def walk_start(self, directory: str) -> str | None: ...

    def cli(self, argv: list[str]) -> int: ...

    def indicator(self) -> Any:
        """The footer widget showing the state, or ``None``."""
        ...


class _NoGuard:
    """No guard: every hook does nothing."""

    def __init__(self, status: GuardStatus | None = None) -> None:
        self._status = status or GuardStatus()

    @property
    def active(self) -> bool:
        return False

    def status(self) -> GuardStatus:
        return self._status

    def tool_calls(self, host: ToolCallHost) -> ToolCalls:
        return _NoToolCalls()

    def session_scope(
        self, session_id: str | None, roots: list[str], cwd: str | None
    ) -> contextlib.AbstractContextManager[None]:
        return contextlib.nullcontext()

    def user_reads(self) -> contextlib.AbstractContextManager[None]:
        return contextlib.nullcontext()

    def workspace_reads(self, roots: tuple[str, ...]) -> contextlib.AbstractContextManager[None]:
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
        verify_exec: bool = False,
    ) -> contextlib.AbstractContextManager[Callable[[], Awaitable[None]] | None]:
        return contextlib.nullcontext()

    def controlling_terminal(self) -> contextlib.AbstractContextManager[None]:
        return contextlib.nullcontext()

    def walk_start(self, directory: str) -> str | None:
        return None

    def cli(self, argv: list[str]) -> int:
        sys.stderr.write(
            f"{APP_DISPLAY_NAME}: the file-access sandbox is not installed (the {DISTRIBUTION} package).\n"
        )
        return 2

    def indicator(self) -> Any:
        return None


class _NoToolCalls:
    async def run(self, context: Any, proceed: Callable[[], Awaitable[None]]) -> None:
        await proceed()

    def prepare_workspace_activation(self) -> Callable[[], None]:
        return lambda: None

    def end_turn(self) -> None:
        return None

    def close(self) -> None:
        return None


_current: Guard = _NoGuard()
_launch_decision: Decision | None = None
_fork_selection: SandboxSelection | None = None
_startup_json_stderr = False


def current() -> Guard:
    """The guard of this process (a do-nothing one when none was asked for)."""
    return _current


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


# ---------------------------------------------------------------- deciding


def as_bool(value: Any) -> bool | None:
    from chrys.foundation.config.coercion import bool_coercer

    coerced = bool_coercer()(value)
    return coerced.value if isinstance(coerced.value, bool) else None


def settings_doc(path: Path, *, owned: bool = False, problems: list[str] | None = None) -> dict[str, Any]:
    """``sandbox.*`` and ``workdir.config_enabled`` from a settings document (nested or dotted keys).

    *owned* is the user's own document: read by its real path, so a config
    folder or settings file kept elsewhere through a link (dotfiles) still counts.
    A working directory's document is read as untrusted: never through a link.
    Trust keys saved under their previous names count as the loader reads them.

    A missing document is empty. One that exists but can't be read or parsed is
    empty too, and for the user's own document the reason goes to *problems*:
    a broken file must not turn the sandbox off without a word.
    """
    try:
        from chrys.foundation.config.user_settings import settings_edit
        from chrys.foundation.config.yaml_store import read_yaml_doc_readonly

        doc = read_yaml_doc_readonly(Path(os.path.realpath(path)) if owned else path, strict=owned) or {}
        settings_edit(doc)
    except Exception as exc:
        if owned and problems is not None:
            problems.append(str(exc) or type(exc).__name__)
        return {}
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.config.spec import specs_by_field
    from chrys.foundation.config.user_settings import flatten_user_doc

    known = frozenset(entry.key for entry in specs_by_field(Settings).values())
    flat, _unknown = flatten_user_doc(doc, known)
    return {k: v for k, v in flat.items() if k.startswith("sandbox.") or k == "workdir.config_enabled"}


def launch_dirs(argv: list[str]) -> list[str]:
    """The working directory a command starts in (``-C``/``--workdir`` or cwd); none if cwd is gone.

    A deleted current directory is the command's to report, as it does
    without a guard: nothing here may fail first.
    """
    try:
        for index, arg in enumerate(argv):
            if arg in ("-C", "--workdir") and index + 1 < len(argv):
                return [os.path.abspath(os.path.expanduser(argv[index + 1]))]
            if arg.startswith("--workdir="):
                return [os.path.abspath(os.path.expanduser(arg.split("=", 1)[1]))]
        return [os.getcwd()]
    except OSError:
        return []


def parse_flags(argv: list[str]) -> tuple[list[str], bool | None, str | None]:
    """Take startup sandbox options, leaving literal arguments after ``--`` alone."""
    rest: list[str] = []
    wanted: bool | None = None
    policy: str | None = None
    args = iter(argv)
    for arg in args:
        if arg == "--":
            rest.extend([arg, *args])
            break
        if arg in ("--sandbox", "--no-sandbox"):
            wanted = arg == "--sandbox"
        elif arg == "--sandbox-on-unavailable" or arg.startswith("--sandbox-on-unavailable="):
            value = next(args, "") if arg == "--sandbox-on-unavailable" else arg.split("=", 1)[1]
            if value not in {"refuse", "warn"}:
                emit_startup_error(
                    f"{APP_DISPLAY_NAME}: --sandbox-on-unavailable must be refuse or warn\n",
                    as_json=_wants_json_stderr(argv),
                    code="sandbox_config_error",
                    message="--sandbox-on-unavailable must be refuse or warn",
                )
                raise SystemExit(2)
            policy = value
        else:
            rest.append(arg)
    return rest, wanted, policy


def strip_flags(argv: list[str]) -> tuple[list[str], bool | None]:
    """The command arguments and the last sandbox switch, ignoring literal arguments after ``--``."""
    rest, wanted, _policy = parse_flags(argv)
    return rest, wanted


def startup_flags(enabled: bool | None, on_unavailable: str | None = None) -> list[str]:
    """Explicit startup choices for a newly launched iCode process."""
    flags = [] if enabled is None else ["--sandbox" if enabled else "--no-sandbox"]
    if on_unavailable is not None:
        flags.append(f"--sandbox-on-unavailable={on_unavailable}")
    return flags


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
            return [f"{FORK_SELECTION_OPTION}{SandboxBackend.JIUWENBOX}:on", *startup_flags(False)]
        return startup_flags(True) if status().requested else []
    backend = decision.backend
    selected_enabled = decision.selected_enabled
    if live is not None and live.backend == backend and backend == SandboxBackend.JIUWENBOX:
        selected_enabled = live.enabled
    state = "on" if selected_enabled else "off"
    policy = ("warn" if decision.source == "workdir" else decision.on_unavailable) if decision.enabled else None
    flags = startup_flags(decision.enabled, policy)
    # A real process CLI override survives reloads in every generation.
    # Synthesized startup flags for a settings-only selection do not.
    if decision.file_flag is not None:
        flags.append(_FORK_FILE_OVERRIDE)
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
    """Strip ``--sandbox``/``--no-sandbox`` from *argv* and decide whether a guard is asked for."""
    from chrys.foundation.config.coercion import CoerceStatus, bool_coercer, choice_coercer

    environ: Mapping[str, str] = os.environ if env is None else env
    problems: list[str] = []
    doc = settings_doc(config_dir / "settings.yaml", owned=True, problems=problems)
    decision = Decision(settings_problem="; ".join(problems), json_stderr=_wants_json_stderr(argv))
    for suffix in ("main.allow_paths", "commands.allow_paths", "commands.write_paths", "floor.extra"):
        key = f"sandbox.files.{suffix}"
        if (raw := doc.get(key)) is not None:
            discarded: list[object] = []
            sandbox_paths(raw, discarded=discarded)
            if discarded:
                decision.configuration_warnings.append(f"invalid entries in {key}; expected text paths")
    user_enabled = bool_coercer()(doc.get("sandbox.files.enabled"))
    if user_enabled.usable:
        decision.enabled, decision.source = user_enabled.value, "settings"
    elif user_enabled.status is CoerceStatus.INVALID:
        decision.configuration_warnings.append("invalid sandbox.files.enabled; expected a boolean")

    def roots() -> tuple[str, ...]:
        if decision.launch_roots is None:
            decision.launch_roots = tuple((resolve_launch_roots or launch_dirs)(argv))
        return decision.launch_roots

    workdir_dirs = roots() if as_bool(doc.get("workdir.config_enabled")) is True else ()
    workdir_enabled = None
    if workdir_dirs:
        from chrys.foundation.platform.runtime_paths import is_same_entry

        candidate = Path(workdir_dirs[0]) / ".chrys" / "settings.yaml"
        if not is_same_entry(candidate, config_dir / "settings.yaml"):
            workdir_enabled = as_bool(settings_doc(candidate).get("sandbox.files.enabled"))
        if workdir_enabled is False:
            decision.workdir_off_ignored = True
    policy_coercer = choice_coercer(choices=("refuse", "warn"))
    on_unavailable = policy_coercer(doc.get("sandbox.files.on_unavailable"))
    if on_unavailable.usable:
        decision.on_unavailable = on_unavailable.value
    elif on_unavailable.status is CoerceStatus.INVALID:
        decision.configuration_warnings.append("invalid sandbox.files.on_unavailable; expected refuse or warn")
    env_value = bool_coercer()(environ.get(ENV_ENABLED))
    if env_value.usable:
        decision.enabled, decision.source = env_value.value, "env"
    elif env_value.status is CoerceStatus.INVALID:
        decision.configuration_warnings.append(
            f"invalid {ENV_ENABLED}; expected a boolean; keeping lower-priority policy"
        )
    env_unavailable = policy_coercer(environ.get(ENV_ON_UNAVAILABLE))
    if env_unavailable.usable:
        decision.on_unavailable = env_unavailable.value
    elif env_unavailable.status is CoerceStatus.INVALID:
        decision.configuration_warnings.append(
            f"invalid {ENV_ON_UNAVAILABLE}; expected refuse or warn; keeping lower-priority policy"
        )
    rest, flag, policy = parse_flags(argv)
    if policy is not None:
        decision.on_unavailable = policy
    if flag is not None:
        decision.enabled, decision.source = flag, "cli"
    if _fork_selection is not None:
        # A forked window's explicit startup snapshot takes precedence over
        # on-disk settings (which may hold a pending switch or invalid edit)
        # without writing CHRYS_SANDBOX_* into os.environ.
        options = rest[: rest.index("--")] if "--" in rest else rest
        if _FORK_FILE_OVERRIDE in options:
            rest.remove(_FORK_FILE_OVERRIDE)
            decision.file_flag = flag
        decision.backend = _fork_selection.backend
        decision.selected_enabled = _fork_selection.enabled
        decision.enabled = _fork_selection.enabled and _fork_selection.backend == SandboxBackend.PROCESS
        if decision.source not in {"env", "cli"}:
            decision.source = "cli"
        if decision.enabled:
            roots()
        return rest, decision
    decision.file_flag = flag
    backend_coercer = choice_coercer(choices=BACKEND_CHOICES)
    backend_env = backend_coercer(environ.get("CHRYS_SANDBOX_BACKEND"))
    backend_value = backend_env
    if backend_value.status is CoerceStatus.MISSING:
        backend_value = backend_coercer(doc.get("sandbox.backend"))
    if backend_value.status is CoerceStatus.INVALID:
        raise ValueError("sandbox.backend must select a supported backend.")
    backend = backend_value.value if backend_value.usable else ""
    common_env = bool_coercer()(environ.get("CHRYS_SANDBOX_ENABLED"))
    enabled_value = common_env
    if enabled_value.status is CoerceStatus.MISSING:
        enabled_value = bool_coercer()(doc.get("sandbox.enabled"))
    if enabled_value.status is CoerceStatus.INVALID:
        raise ValueError("sandbox.enabled is invalid; no sandbox selection can be made.")
    enabled = enabled_value.value if enabled_value.usable else False
    if (
        workdir_enabled is True
        and not backend
        and not enabled_value.usable
        and not decision.enabled
        and decision.source not in {"env", "cli"}
    ):
        decision.enabled, decision.source = True, "workdir"
    selection = select_backend(
        backend=backend,
        enabled=enabled,
        files_enabled=decision.enabled,
        legacy_process_flag=decision.enabled if flag is not None or env_value.usable else None,
    )
    if selection.problem:
        raise ValueError(selection.problem)
    decision.backend = selection.backend
    decision.selected_enabled = selection.enabled
    decision.enabled = selection.enabled and selection.backend == "process"
    if decision.source not in {"env", "cli"} and (backend or enabled_value.usable):
        decision.source = "env" if common_env.usable or backend_env.usable else "settings"
    if decision.enabled:
        roots()
    return rest, decision


# ---------------------------------------------------------------- loading


class _Plugin(Protocol):
    """The guard distribution's entry point: a module with these two names."""

    GUARD: Guard

    def install(self, argv: list[str], decision: Decision, config_dir: Path) -> Guard: ...


ENTRY_POINT_TARGET = "icode_sandbox.guard"


def _load_plugin() -> _Plugin:
    """The ``icode-tui`` distribution's entry point; raises ``LookupError`` when it isn't there.

    A distribution names itself, so the name alone proves little: there must be
    exactly one, its entry must point where ours does, and the module that loads
    must be one of that distribution's own files.
    """
    import importlib.metadata

    offered = importlib.metadata.entry_points(group=ENTRY_POINT_GROUP)
    ours = [ep for ep in offered if ep.dist is not None and ep.dist.name.lower() == DISTRIBUTION]
    others = sorted(
        {
            ep.dist.name if ep.dist is not None else "?"
            for ep in offered
            if ep.dist is None or ep.dist.name.lower() != DISTRIBUTION
        }
    )
    if others:
        emit_startup_warning(
            f"{APP_DISPLAY_NAME}: ignoring guards offered by other packages: {', '.join(others)}\n",
            as_json=_startup_json_stderr,
            code="sandbox_foreign_guards_ignored",
            message=f"ignoring guards offered by other packages: {', '.join(others)}",
        )
    if not ours:
        raise LookupError(f"the {DISTRIBUTION} package is not installed")
    if len(ours) > 1:
        raise LookupError(f"{len(ours)} installed packages call themselves {DISTRIBUTION}")
    (entry,) = ours
    if entry.value != ENTRY_POINT_TARGET:
        raise LookupError(f"the {DISTRIBUTION} entry point names {entry.value!r}")
    plugin = entry.load()
    if not _belongs_to(plugin, entry.dist):
        raise LookupError(f"{ENTRY_POINT_TARGET} did not load from the {DISTRIBUTION} package's own files")
    return plugin


def _belongs_to(module: Any, dist: Any) -> bool:
    """Whether *module*'s file is one of *dist*'s files (or under its source folder, for an editable install)."""
    module_file = os.path.realpath(getattr(module, "__file__", "") or "")
    if not module_file:
        return False
    for file in dist.files or ():
        if os.path.realpath(str(dist.locate_file(file))) == module_file:
            return True
    import json
    import urllib.parse
    import urllib.request

    try:
        direct = json.loads(dist.read_text("direct_url.json") or "{}")
    except ValueError:
        return False
    if not (direct.get("dir_info") or {}).get("editable"):
        return False
    url = urllib.parse.urlparse(direct.get("url", ""))
    if url.scheme != "file":
        return False
    source = os.path.realpath(urllib.request.url2pathname(url.path))
    return module_file.startswith(source + os.sep)


def cli(argv: list[str]) -> int:
    """``icode sandbox …``: the guard's own commands, whether or not this process runs under it."""
    if _current.active:
        return _current.cli(argv)
    try:
        plugin = _load_plugin()
    except Exception as exc:
        sys.stderr.write(f"{APP_DISPLAY_NAME}: the file-access sandbox is not available: {exc}\n")
        return 2
    return plugin.GUARD.cli(argv)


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


def installed() -> bool:
    """Whether a guard distribution is installed (its entry point is offered); nothing is loaded.

    Only offer the command-line switch when its runtime can be loaded.
    """
    import importlib.metadata

    return any(
        ep.dist is not None and ep.dist.name.lower() == DISTRIBUTION
        for ep in importlib.metadata.entry_points(group=ENTRY_POINT_GROUP)
    )


def _wants_json_stderr(argv: list[str]) -> bool:
    """Whether this headless command expects startup diagnostics as JSON lines."""
    before_sep = argv[: argv.index("--")] if "--" in argv else argv
    positionals: list[str] = []
    skip_next = False
    for arg in before_sep:
        if skip_next:
            skip_next = False
            continue
        if arg == "--sandbox-on-unavailable":
            skip_next = True
            continue
        if arg in {"--sandbox", "--no-sandbox"} or arg.startswith("--sandbox-on-unavailable="):
            continue
        if not arg.startswith("-"):
            positionals.append(arg)
            break
    return bool(positionals) and positionals[0] in {"run", "workflow", "workflows"} and "--json" in before_sep


def emit_startup_error(text: str, *, as_json: bool, code: str = "sandbox_unavailable", message: str = "") -> None:
    """Write a startup sandbox error to stderr as plain text or one JSON line."""
    if as_json:
        import json

        sys.stderr.write(json.dumps({"error": message or text.strip(), "code": code}, ensure_ascii=False) + "\n")
    else:
        sys.stderr.write(text)
    sys.stderr.flush()


def emit_startup_warning(text: str, *, as_json: bool, code: str = "sandbox_warning", message: str = "") -> None:
    """Write a startup sandbox warning to stderr as plain text or one JSON line."""
    if as_json:
        import json

        sys.stderr.write(json.dumps({"warning": message or text.strip(), "code": code}, ensure_ascii=False) + "\n")
    else:
        sys.stderr.write(text)
    sys.stderr.flush()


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
        emit_startup_error(
            plain,
            as_json=use_json,
            code="sandbox_unavailable",
            message=f"the sandbox was requested but cannot be enabled: {reason}",
        )
        raise SystemExit(EXIT_UNAVAILABLE)
    emit_startup_warning(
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
    as_json = _wants_json_stderr(argv)
    if _current.active:
        # A second entry into ``main`` in the same process: the decision was made once.
        rest, _decision = decide(argv, config_dir or _config_dir())
        return rest, _current.status()
    if config_dir is None:
        config_dir = _config_dir()
    try:
        rest, decision = decide(argv, config_dir, resolve_launch_roots=resolve_launch_roots)
    except ValueError as exc:
        emit_startup_error(
            f"{APP_DISPLAY_NAME}: {exc}\n",
            as_json=as_json,
            code="sandbox_config_error",
            message=str(exc),
        )
        raise SystemExit(EXIT_UNAVAILABLE) from None
    for warning in decision.configuration_warnings:
        emit_startup_warning(
            f"{APP_DISPLAY_NAME}: WARNING: {warning}\n",
            as_json=as_json,
            code="sandbox_config_warning",
            message=warning,
        )
    if decision.settings_problem and installed():
        emit_startup_warning(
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
    global _startup_json_stderr
    prev_json_stderr = _startup_json_stderr
    _startup_json_stderr = as_json
    try:
        plugin = _load_plugin()
    except Exception as exc:  # not installed, or broken: never start without the guard silently
        return rest, unavailable(decision, f"{exc}", as_json=as_json)
    finally:
        _startup_json_stderr = prev_json_stderr
    try:
        guard = plugin.install(rest, decision, config_dir)
    except SystemExit:
        raise
    except Exception as exc:
        return rest, unavailable(decision, f"{type(exc).__name__}: {exc}", as_json=as_json)
    set_current(guard, decision=decision)
    return rest, guard.status()


def _config_dir() -> Path:
    from chrys.foundation.platform import get_platform

    return get_platform().config_dir

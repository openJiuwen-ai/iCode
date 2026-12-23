# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shell execution tools — instance-based tools that hold SessionEnvironment.

Uses Chrys kernel instance tool support: @tool on class methods binds to the
instance via the descriptor protocol, giving each tool access to self._runtime
for working directory, platform info, etc.

On Unix, commands run with stdout/stderr attached to a PTY and
``TERM=dumb`` so programs see terminal output streams but suppress most ANSI
formatting.  Stdin is ``/dev/null`` and the PTY is not installed as a
controlling terminal, so interactive terminal reads fail instead of triggering
job-control stops.  On Windows, commands run with stdout/stderr pipes (no PTY
available).

Each output stream is captured within a byte limit that keeps its head and
tail (``foundation/platform/output_capture.py``), and the result is truncated
to ``max_output_tokens`` with a 1:2 head:tail ratio.  Every backend first assembles
the same canonical result shape; when a session directory is available, the
cleaned result is spilled there before the bounded view is returned.
"""

from __future__ import annotations

import asyncio
import contextvars
import functools
import logging
import os
import struct
import sys
import time
from collections import deque
from contextlib import AsyncExitStack, suppress
from contextvars import ContextVar
from typing import TYPE_CHECKING, Annotated, Any, Literal, Protocol, cast

from chrys.foundation import guard
from chrys.foundation.models.workspace import control_chars_as_spaces
from chrys.foundation.platform.output_capture import BoundedCapture
from chrys.foundation.platform.paths import resolve_workspace_path
from chrys.foundation.platform.process import (
    ManagedStdioProcess,
    MissingWorkingDirectoryError,
    SubprocessStoppedError,
    decode_subprocess_output,
    raise_if_missing_cwd,
    session_processes,
    signal_process_session,
    spawn_managed_stdio_process,
    wait_for_subprocess,
)
from chrys.foundation.platform.pty_output import PtyOutputProtocol
from chrys.foundation.platform.runtime_paths import build_shell_subprocess_env
from chrys.foundation.platform.win_console import preserve_console_mode
from chrys.foundation.sandbox.selection import SandboxBackend
from chrys.foundation.text.model_json import model_path
from chrys.foundation.text.tool_output import (
    process_carriage_returns as _process_carriage_returns,
)
from chrys.foundation.text.tool_output import (
    strip_ansi as _strip_ansi,
)
from chrys.foundation.tool_result_metadata import (
    PARTIAL_OUTPUT_LABEL,
    SHELL_BACKGROUND_TASK_METADATA_KEY,
    SHELL_EXIT_CODE_METADATA_KEY,
    SHELL_TIMED_OUT_METADATA_KEY,
    SHELL_TIMEOUT_SECONDS_METADATA_KEY,
    TOOL_ERRORED_METADATA_KEY,
    result_text_exit_code,
    result_text_without_exit_code,
)
from chrys.foundation.util.abandonable import run_abandonable
from chrys.foundation.util.once_close import OnceClose
from chrys.kernel.tools import FunctionTool, SyncToolCancelledAfterCompletion
from chrys.service.approval.prejudge_v2.execution import ApprovalInvalidatedError, isolated_shell_call
from chrys.service.mutations.trace import discard_trace_file, prefix_trace_file, shell_trace_argv
from chrys.service.sandbox.env import APPROVAL_SAFE_ENV_DROP, APPROVAL_SAFE_ENV_DROP_PREFIXES, scrub_env
from chrys.service.tools.approval_targets import (
    CHANGED_AFTER_APPROVAL,
    ApprovedTargets,
    approved_cwd,
    physical_dir,
)
from chrys.service.tools.background import MAX_RUNNING_TASKS, current_scope, stop_command
from chrys.service.tools.builtins.shell_filter import classify_shell_for_approval
from chrys.service.tools.kinds import KIND_SHELL, set_tool_kind, tool
from chrys.service.tools.result_metadata import (
    mark_process_effects_completed,
    process_effects_completed,
    record_tool_success,
    tool_error,
)
from chrys.service.tools.spill import bound_process_output
from chrys.service.tools.workspace_paths import missing_base_cwd_error, working_dir_missing_error

if sys.platform != "win32":
    import fcntl
    import pty
    import select
    import signal
    import termios

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Sequence
    from pathlib import Path

    from chrys.foundation.config.settings import Settings
    from chrys.foundation.models.session_env import SessionEnvironment
    from chrys.foundation.platform import ShellInfo
    from chrys.foundation.platform.output_capture import CapturedOutput
    from chrys.foundation.sandbox.selection import SandboxSelection
    from chrys.service.tools.background import BackgroundTask, BackgroundTasks
    from chrys.service.tools.builtins.shell_filter import ShellCommandFilter

logger = logging.getLogger(__name__)

_DEFAULT_MAX_TOKENS = 8000

SHELL_REASON_DESCRIPTION = (
    "Brief user-facing explanation of why this command needs to run (1-2 sentences). "
    "Write it in the same language as the user's latest prompt whenever possible. "
    "This reason is shown to the user and recorded in audit logs, so state the command's intent plainly "
    "without private reasoning or hidden context."
)

# ---------------------------------------------------------------------------
# Shell execution context
# ---------------------------------------------------------------------------

shell_progress_callback: ContextVar[Callable[[list[str]], Awaitable[None]] | None] = ContextVar(
    "shell_progress_callback", default=None
)
"""Contextvar for streaming shell output lines to the TUI.

Set by ``ToolEventMiddleware`` before shell tool execution.  The callback
receives batches of cleaned output lines (ANSI-stripped, \\r handled).
"""

shell_result_metadata: ContextVar[dict[str, object] | None] = ContextVar("shell_result_metadata", default=None)
"""Mutable metadata buffer set by ``ToolEventMiddleware`` for shell calls."""

shell_background_request: ContextVar[asyncio.Event | None] = ContextVar("shell_background_request", default=None)
"""Set by ``ToolEventMiddleware`` for the main agent's shell calls: once set, the command moves to the background."""

approval_safe_shell_call: ContextVar[bool | None] = ContextVar("approval_safe_shell_call", default=None)
"""Whether the approval layer authorized the approval-safe execution plan.

``None`` means execution was called directly without approval middleware (tests
and internal callers keep the classifier fallback). ``True`` is set only around
the built-in approval-safe auto-approval path; ``False`` marks every other
approval outcome: policy fast paths, explicit approval, reuse and bypass.
"""


def _record_shell_exit_code(returncode: int) -> None:
    metadata = shell_result_metadata.get(None)
    if metadata is not None:
        metadata[SHELL_EXIT_CODE_METADATA_KEY] = returncode


def _record_shell_timeout(timeout: int) -> None:
    metadata = shell_result_metadata.get(None)
    if metadata is not None:
        metadata[SHELL_TIMED_OUT_METADATA_KEY] = True
        metadata[SHELL_TIMEOUT_SECONDS_METADATA_KEY] = timeout


def _record_shell_error() -> None:
    metadata = shell_result_metadata.get(None)
    if metadata is not None:
        metadata[TOOL_ERRORED_METADATA_KEY] = True


def _record_background_task(task: BackgroundTask) -> None:
    metadata = shell_result_metadata.get(None)
    if metadata is not None:
        metadata[SHELL_BACKGROUND_TASK_METADATA_KEY] = {
            "id": task.id,
            "pid": task.pid,
            "trigger": task.trigger,
            "log": str(task.log_path),
        }
    # Moving to the background is no failure, unlike the timeout that kills a command.
    record_tool_success()


def _workdir_not_found(resolved: str, workdir: str) -> str:
    # The kind and details key name the working directory, as ``working_dir_changed``
    # does, not the argument: they stay what clients and saved sessions already read.
    return tool_error(
        "working_dir_not_found",
        f"workdir not found — {model_path(resolved)}",
        details={"working_dir": workdir, "resolved_path": resolved},
    )


_PROGRESS_THROTTLE_INTERVAL = 0.2
"""Minimum seconds between progress emissions to avoid flooding the TUI."""

_PROGRESS_LINE_LIMIT = 64 * 1024
"""Most of an unfinished output line held for progress; its start is dropped past this."""

_PROGRESS_PENDING_LIMIT = 256 * 1024
"""Most characters of progress lines held between emissions; the oldest lines go first."""


class _ProgressLines:
    """Output lines waiting for the next progress emission, within a size limit.

    Dropping lines here only thins the live progress display; the command's
    result comes from its output capture.
    """

    def __init__(self) -> None:
        self._lines: deque[str] = deque()
        self._size = 0

    def __bool__(self) -> bool:
        return bool(self._lines)

    def add(self, line: str) -> None:
        # Each line counts its newline too, so blank lines fill the limit.
        self._lines.append(line)
        self._size += len(line) + 1
        while self._size > _PROGRESS_PENDING_LIMIT and len(self._lines) > 1:
            self._size -= len(self._lines.popleft()) + 1

    def take(self) -> list[str]:
        lines = list(self._lines)
        self._lines.clear()
        self._size = 0
        return lines


_PTY_DRAIN_GRACE = 2.0
"""Seconds to let the PTY reader catch up before the last slave fd is closed."""


async def _await_pty_master_drained(master_fd: int, *, grace: float = _PTY_DRAIN_GRACE) -> None:
    """Yield until the PTY reader has taken everything the tty still holds.

    macOS drops whatever is still buffered in a tty the moment its last slave fd
    closes, so releasing the parent's copy the instant the child exits discards
    the output of any command whose reader callback has not been scheduled yet —
    a busy event loop turns ``echo hello`` into a bare ``[exit_code: 0]``.  The
    child has already exited by the time this runs, so nothing new can arrive:
    once the master stops reporting readable, the reader holds everything that
    was written.  ``grace`` bounds the wait so a reader paused by flow control
    cannot stall the command.
    """
    # Unlike select(), poll() accepts descriptors above FD_SETSIZE (1024).
    poller = select.poll()
    poller.register(master_fd, select.POLLIN)
    deadline = time.monotonic() + grace
    while True:
        try:
            events = poller.poll(0)
            if not events or any(event & select.POLLNVAL for _, event in events):
                return
        except OSError:
            return
        if time.monotonic() >= deadline:
            return
        await asyncio.sleep(0)


def _signal_command(proc: asyncio.subprocess.Process, signum: int) -> None:
    """Send *signum* to every process of a POSIX command, never to Chrys's own process group.

    The command was spawned with ``setsid``, so it leads its own session and
    process group: the session reaches descendants that moved to a group of
    their own, the group and then the shell itself are what is left when the
    session's members cannot be listed — only while the shell lives, as its
    pid may name another process once it was reaped.
    """
    if signal_process_session(proc.pid, signum) or proc.returncode is not None:
        return
    posix_os = cast(Any, os)
    with suppress(ProcessLookupError, PermissionError, OSError):
        child_pgid = posix_os.getpgid(proc.pid)
        if child_pgid == proc.pid and child_pgid != posix_os.getpgrp():
            posix_os.killpg(child_pgid, signum)
            return
    with suppress(ProcessLookupError, OSError):
        os.kill(proc.pid, signum)


def _clean_output(text: str) -> str:
    return _process_carriage_returns(_strip_ansi(text))


_PIPEFAIL_SHELLS = frozenset({"bash", "zsh", "git_bash"})
"""Shells launched with ``-o pipefail`` so pipelines propagate upstream failures.

Without pipefail a pipeline's status is its last stage's, so
``make 2>&1 | tail -20`` reports success even when the build failed.
Deliberately conservative: a basename cannot prove capability (a ``ksh``
may be ksh88 without pipefail, ``sh`` may be an old dash), and a wrong
guess makes the shell reject its argv — every command would fail.  Shells
not listed here keep their native pipeline semantics unchanged.
"""


def _pipefail_args(shell: ShellInfo) -> tuple[str, ...]:
    """Return extra launch args enabling pipefail for shells known to support it."""
    return ("-o", "pipefail") if shell.name in _PIPEFAIL_SHELLS else ()


def _bare_shell_argv(shell: ShellInfo, command: str, *, startup_args: tuple[str, ...] = ()) -> tuple[str, ...]:
    """Shell argv with confinement-safe startup flags and no tracer prefix."""
    # Keep default tool commands independent of protected personal startup
    # files/history, without removing environment variables the command needs.
    # Explicit startup modes and interactive terminals retain their own policy.
    startup = startup_args
    if not startup and guard.confined() and shell.args == ["-c"]:
        if shell.name in {"bash", "git_bash"}:
            startup = ("--norc",)
        elif shell.name == "fish":
            startup = ("--no-config", "--private")
    return (shell.path, *startup, *_pipefail_args(shell), *shell.args, command)


def _shell_argv_variants(
    shell: ShellInfo, command: str, *, startup_args: tuple[str, ...] = ()
) -> list[tuple[str, ...]]:
    """Launch argvs to try in order: traced first (when armed), then bare.

    The mutation pipeline hands an fsatrace wrapper prefix over via
    contextvar; wrapping happens at
    argv level — no shell-quoting hazards.  Spawn failure of the traced
    variant must degrade to the bare one: tracing may never change
    user-visible shell behavior.
    """
    base = _bare_shell_argv(shell, command, startup_args=startup_args)
    prefix = shell_trace_argv.get()
    if prefix:
        return [(*prefix, *base), base]
    return [base]


_POWERSHELL_UTF8_PREAMBLE = "\n".join(
    (
        "$__chrysUtf8 = [System.Text.UTF8Encoding]::new($false)",
        "try {",
        "  [Console]::InputEncoding = $__chrysUtf8",
        "  [Console]::OutputEncoding = $__chrysUtf8",
        "} catch { }",
        "$OutputEncoding = $__chrysUtf8",
    )
)


def _prepare_pipe_command(command: str, shell: ShellInfo) -> str:
    """Adjust commands for pipe-based shells before execution."""
    if shell.name not in ("pwsh", "powershell"):
        return command
    return f"{_POWERSHELL_UTF8_PREAMBLE}\n{command}"


def _approval_safe_env() -> dict[str, str]:
    """The environment for an approval-safe command, without startup/config hooks."""
    env = scrub_env(build_shell_subprocess_env())
    # A pager would block on the PTY and, worse, its command is configurable.
    # build_shell_subprocess_env already sets cat; pin it again after cleanup.
    env["PAGER"] = "cat"
    env["GIT_PAGER"] = "cat"
    # Pip's read-only queries must stay local even when the environment or a
    # config file enables an index-backed mode.
    env["PIP_DISABLE_PIP_VERSION_CHECK"] = "1"
    env["PIP_NO_INDEX"] = "1"
    # Keep Git's global/system config for read-only semantics (core.excludesFile,
    # safe.directory), including the user's GIT_CONFIG_GLOBAL/SYSTEM/NOSYSTEM,
    # but pin every key that can execute another program. The inherited
    # GIT_CONFIG_PARAMETERS channel is removed above so it cannot override these
    # pins. The environment config below wins over every file scope, including a
    # repository's own .git/config.
    env["GIT_CONFIG_COUNT"] = "7"
    env["GIT_CONFIG_KEY_0"] = "core.fsmonitor"
    env["GIT_CONFIG_VALUE_0"] = "false"
    env["GIT_CONFIG_KEY_1"] = "core.pager"
    env["GIT_CONFIG_VALUE_1"] = "cat"
    env["GIT_CONFIG_KEY_2"] = "core.hooksPath"
    env["GIT_CONFIG_VALUE_2"] = os.devnull
    env["GIT_CONFIG_KEY_3"] = "log.showSignature"
    env["GIT_CONFIG_VALUE_3"] = "false"
    env["GIT_CONFIG_KEY_4"] = "gpg.program"
    env["GIT_CONFIG_VALUE_4"] = os.devnull
    env["GIT_CONFIG_KEY_5"] = "gpg.ssh.program"
    env["GIT_CONFIG_VALUE_5"] = os.devnull
    env["GIT_CONFIG_KEY_6"] = "gpg.x509.program"
    env["GIT_CONFIG_VALUE_6"] = os.devnull
    return env


_APPROVAL_SAFE_SANDBOX_ENV_KEYS = frozenset(
    {
        "GIT_CONFIG_COUNT",
        "GIT_PAGER",
        "PAGER",
        "PIP_DISABLE_PIP_VERSION_CHECK",
        "PIP_NO_INDEX",
    }
)
_APPROVAL_SAFE_SANDBOX_ENV_PREFIXES = ("GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_")
"""The sanitized variables also sent to the sandbox.

The sandbox keeps its own ``PATH`` and base environment (host paths may not be
mounted there), but the Git config pins and pager/package-index pins must be
the same as on the host, or a repository-configured helper could run during an
auto-approved command.
"""


def _approval_safe_sandbox_env() -> dict[str, str]:
    """The approval-safe environment overrides for a sandbox exec."""
    return {
        name: value
        for name, value in _approval_safe_env().items()
        if name in _APPROVAL_SAFE_SANDBOX_ENV_KEYS or name.startswith(_APPROVAL_SAFE_SANDBOX_ENV_PREFIXES)
    }


def _permission_error_is_working_dir(exc: PermissionError, cwd: str) -> bool:
    """Return whether *exc* came from entering *cwd*, not from starting a program."""
    filename = exc.filename
    if not isinstance(filename, (str, bytes)):
        return False
    try:
        return os.path.samefile(filename, cwd)
    except OSError:
        return os.path.abspath(os.fspath(filename)) == os.path.abspath(cwd)


def _direct_argv_variants(argv: Sequence[str]) -> list[tuple[str, ...]]:
    """Launch argvs for a validated argv, keeping the optional fsatrace wrapper."""
    base = tuple(argv)
    prefix = shell_trace_argv.get()
    if prefix:
        return [(*prefix, *base), base]
    return [base]


def _shell_launch(
    shell: ShellInfo,
    command: str,
    *,
    pipe: bool = False,
    direct_argv: Sequence[str] | None = None,
    sanitized: bool = False,
) -> tuple[list[tuple[str, ...]], dict[str, str]]:
    """Build the argv variants and environment for every host shell launch.

    A structured pre-judge approval binds the command to its own isolated shell
    launch, so that path wins. Otherwise a validated direct argv runs without a
    shell only when the configured shell keeps its standard ``-c`` startup;
    custom shell arguments retain their configured launch. An approval-safe
    command gets the sanitized environment.
    """
    approved = isolated_shell_call.get()
    if approved is not None:
        approved.require_launch(shell, command)
        return _shell_argv_variants(shell, command, startup_args=("--noprofile", "--norc")), approved.environment
    env = _approval_safe_env() if sanitized else build_shell_subprocess_env()
    if direct_argv is not None and shell.args == ["-c"]:
        return _direct_argv_variants(direct_argv), env
    payload = _prepare_pipe_command(command, shell) if pipe else command
    return _shell_argv_variants(shell, payload), env


_READ_CHUNK_BYTES = 64 * 1024

_STDOUT = 0
"""The stream progress lines come from: the merged output of a PTY, or stdout."""


def _trace_file(argv: Sequence[str]) -> str | None:
    """The file fsatrace writes when *argv* is the traced launch."""
    prefix = shell_trace_argv.get()
    return prefix_trace_file(prefix) if prefix and tuple(argv[: len(prefix)]) == prefix else None


class _Process(Protocol):
    """The shell process of a command: asyncio's on a PTY, a managed one on pipes."""

    @property
    def pid(self) -> int: ...

    @property
    def returncode(self) -> int | None: ...

    async def wait(self) -> int: ...


_EXIT_GRACE = 2.0
"""Seconds the processes a shell started get to end after it before they count as outliving it.

Only a bound: the command ends as soon as none is left and its output was read.
"""

_QUICK_POLL = 0.1
_SLOW_POLL = 2.0
"""How often a command whose shell exited, or that may have gone quiet, is looked at."""

_STOP_WATCH = 5.0
"""Seconds after a signal during which a command is looked at as often as within the grace."""

IDLE_SECONDS = 60
"""How long a command printed nothing and used next to no CPU before it moves to the background."""

_IDLE_CPU_SECONDS = 0.5
"""CPU time that counts as next to none over that minute: under 1% of one core."""

ForegroundEnd = Literal["ended", "idle", "shell_exited", "user"]


class _Command:
    """A running shell command: its processes, the tasks reading its output, and what they kept.

    The readers never wait on anyone. Until :meth:`hand_off` they keep the head
    and tail of each stream and queue the first one's lines for live progress;
    after it every chunk goes to the sink handed over. So a command can outlive
    the tool call that started it without ever blocking on a full pipe or PTY.

    The command ends once its shell exited and no process of its session (its
    Job on Windows) is left, not when its output closes: a process the shell put
    in the background may have let go of the output, and one that left the
    session may hold it on.
    """

    def __init__(
        self,
        proc: _Process,
        streams: Sequence[asyncio.StreamReader],
        cleanup: AsyncExitStack,
        *,
        live: Callable[[], dict[int, float]],
        stop: Callable[[bool], None],
        after_exit: Callable[[], Awaitable[None]] | None = None,
        trace_file: str | None = None,
    ) -> None:
        """*live* lists the processes of the command still alive with the CPU seconds each used, blocking;
        *stop* asks them all to stop, or kills them when passed True.
        """
        self.proc = proc
        self._live = live
        self._stop = stop
        self._captures = tuple(BoundedCapture() for _ in streams)
        self._progress = _ProgressLines() if shell_progress_callback.get(None) is not None else None
        self._line = bytearray()
        self._sink: Callable[[int, bytes], None] | None = None
        self._last_output = time.monotonic()
        self._quick_until = 0.0
        self._look = asyncio.Event()
        self._cleanup = cleanup
        self._trace_file = trace_file
        self._close_once = OnceClose(self._close)
        loop = asyncio.get_running_loop()
        self.outlived: asyncio.Future[tuple[int, ...]] = loop.create_future()
        """The processes still running a grace after the shell exited, or () once none was."""
        # Fresh contexts: the readers may outlive the tool call and must not carry its state.
        self._readers = [
            loop.create_task(self._read(index, stream), context=contextvars.Context())
            for index, stream in enumerate(streams)
        ]
        self.finished = loop.create_task(
            self._run_out(after_exit, process_effects_completed.get()), context=contextvars.Context()
        )
        """Done once the shell exited, no process of the command is left and its output was read."""
        # Closing cancels it, which ends it with an error nobody reads.
        self.finished.add_done_callback(lambda finished: finished.cancelled() or finished.exception())

    @property
    def pid(self) -> int:
        return self.proc.pid

    @property
    def returncode(self) -> int:
        return self.proc.returncode if self.proc.returncode is not None else -1

    def captured(self) -> tuple[CapturedOutput, ...]:
        """What each stream kept so far."""
        return tuple(capture.snapshot() for capture in self._captures)

    def hand_off(self, sink: Callable[[int, bytes], None]) -> tuple[CapturedOutput, ...]:
        """Send all further output to *sink*, returning what was kept until now."""
        self._sink = sink
        self._progress = None
        if self._trace_file is not None:
            # fsatrace writes its trace when the command ends, after the tool call stopped looking.
            self._cleanup.callback(discard_trace_file, self._trace_file)
        # The command may run on for hours: let go of what the tool call kept.
        kept, self._captures = self.captured(), ()
        return kept

    async def follow(
        self, show: Callable[[list[str]], Awaitable[None]] | None, *, idle: bool, now: asyncio.Event | None = None
    ) -> ForegroundEnd:
        """Wait for the command to end, passing its output lines to *show* as they arrive.

        Returns "shell_exited" instead once processes outlived the shell by the
        grace, with *idle*, "idle" once the command printed nothing and used
        next to no CPU for IDLE_SECONDS, and "user" once *now* is set.
        """
        interval = _PROGRESS_THROTTLE_INTERVAL if show is not None else None
        quiet = asyncio.create_task(self._quiet()) if idle else None
        asked = asyncio.create_task(now.wait()) if now is not None else None
        waits: set[asyncio.Future[Any]] = {self.finished, self.outlived}
        waits.update(task for task in (quiet, asked) if task is not None)
        try:
            while True:
                done, _ = await asyncio.wait(waits, timeout=interval, return_when=asyncio.FIRST_COMPLETED)
                if show is not None and self._progress:
                    await show(self._progress.take())
                if self.finished in done:
                    self.finished.result()
                    return "ended"
                if self.outlived in done:
                    if self.outlived.result():
                        return "shell_exited"
                    waits.discard(self.outlived)
                if quiet in done:
                    return "idle"
                if asked in done:
                    return "user"
        finally:
            for task in (quiet, asked):
                if task is not None:
                    task.cancel()

    async def shell_exited(self) -> tuple[int, ...]:
        """Wait for the shell to exit, then return the processes that outlived it by the grace, if any."""
        await asyncio.wait({self.outlived, self.finished}, return_when=asyncio.FIRST_COMPLETED)
        return self.outlived.result() if self.outlived.done() else ()

    async def wait(self) -> int:
        """Wait for the command to end and return its shell's exit code."""
        await asyncio.wait({self.finished})
        if not self.finished.cancelled() and self.finished.exception() is not None:
            logger.debug("Reading a background command's output failed", exc_info=self.finished.exception())
        return self.returncode

    async def terminate(self, *, force: bool) -> None:
        """Ask every process of the command to stop, or kill them all when *force* is set."""
        self._stop(force)
        self._quick_until = time.monotonic() + _STOP_WATCH
        self._look.set()

    async def close(self) -> None:
        """Stop reading the output and release the process, killing what of the command still runs.

        Cancel-safe: the close runs to its end even when its caller is cancelled.
        """
        await self._close_once()

    async def still_running(self) -> tuple[int, ...]:
        """The processes of the command that still run."""
        return tuple(sorted(await self._sample()))

    async def _close(self) -> None:
        try:
            ended = self.finished.done() and not self.finished.cancelled() and self.finished.exception() is None
            if not ended:
                await self.terminate(force=True)
            parts = [*self._readers, self.finished]
            for part in parts:
                part.cancel()
            await asyncio.wait(parts)
        finally:
            await self._cleanup.aclose()

    async def _run_out(
        self, after_exit: Callable[[], Awaitable[None]] | None, completion: asyncio.Event | None
    ) -> None:
        await self.proc.wait()
        await self._settle()
        if completion is not None:
            completion.set()
        if after_exit is not None:
            await after_exit()
        # A process that left the session or Job may hold the output open: stop reading for it.
        done, reading = await asyncio.wait(self._readers, timeout=_EXIT_GRACE)
        for reader in reading:
            reader.cancel()
        for reader in done:
            reader.result()

    async def _settle(self) -> None:
        """Return once no process of the command is left, telling meanwhile which outlived the shell."""
        grace_ends = time.monotonic() + _EXIT_GRACE
        while live := await self._sample():
            now = time.monotonic()
            if now >= grace_ends and not self.outlived.done():
                self.outlived.set_result(tuple(sorted(live)))
            self._look.clear()
            with suppress(TimeoutError):
                quick = now < max(grace_ends, self._quick_until)
                await asyncio.wait_for(self._look.wait(), _QUICK_POLL if quick else _SLOW_POLL)
        if not self.outlived.done():
            self.outlived.set_result(())

    async def _quiet(self) -> None:
        """Return once the command printed nothing and its processes used next to no CPU for IDLE_SECONDS.

        A process that started meanwhile is no quiet either: a build running one
        short compiler after another may never be seen using CPU. Nor is a
        command with no process left: it is ending, its exit maybe not reaped
        yet nor the rest of its output read (a while, on a loaded machine).
        """
        since, before = time.monotonic(), {}
        while True:
            await asyncio.sleep(_SLOW_POLL)
            live = await self._sample()
            now = time.monotonic()
            used = sum(cpu - before[pid] for pid, cpu in live.items() if pid in before)
            if not live or self._last_output > since or live.keys() - before.keys() or used >= _IDLE_CPU_SECONDS:
                since, before = now, live
            elif now - since >= IDLE_SECONDS:
                return

    async def _sample(self) -> dict[int, float]:
        try:
            return await asyncio.to_thread(self._live)
        except Exception:
            # As before liveness was looked at: the command ends with its shell.
            logger.debug("Could not list the processes of a shell command", exc_info=True)
            return {}

    async def _read(self, stream: int, reader: asyncio.StreamReader) -> None:
        while chunk := await reader.read(_READ_CHUNK_BYTES):
            self._feed(stream, chunk)
        if stream == _STDOUT and self._progress is not None and self._line.strip():
            last = _strip_ansi(decode_subprocess_output(bytes(self._line).rstrip(b"\r\n")))
            if last:
                self._progress.add(last)

    def _feed(self, stream: int, chunk: bytes) -> None:
        self._last_output = time.monotonic()
        if self._sink is not None:
            self._sink(stream, chunk)
            return
        self._captures[stream].feed(chunk)
        if stream != _STDOUT or self._progress is None:
            return
        self._line += chunk
        if b"\n" in chunk:
            *lines, rest = self._line.split(b"\n")
            # Completed blank lines stay: the tool card shows the streamed lines once the command ends.
            for line in lines:
                self._progress.add(_strip_ansi(decode_subprocess_output(bytes(line).rstrip(b"\r"))))
            self._line = rest
        if len(self._line) > _PROGRESS_LINE_LIMIT:
            del self._line[:-_PROGRESS_LINE_LIMIT]


async def _spawn_pty(
    command: str,
    shell: ShellInfo,
    cwd: str,
    *,
    direct_argv: Sequence[str] | None = None,
    sanitized: bool = False,
) -> _Command:
    """Start *command* with its output on a PTY (Unix only).

    *direct_argv*, when given, is a validated command to exec without a shell.
    A *sanitized* environment is used for commands the approval layer
    classified as safe, whether the decision was automatic or user-approved.
    """
    master, slave = pty.openpty()
    try:
        # Set terminal size to 80x24
        size = struct.pack("HHHH", 24, 80, 0, 0)
        fcntl.ioctl(slave, termios.TIOCSWINSZ, size)

        # Non-blocking master
        posix_os = cast(Any, os)
        flags = fcntl.fcntl(master, fcntl.F_GETFL)
        fcntl.fcntl(master, fcntl.F_SETFL, flags | posix_os.O_NONBLOCK)

        def _setup_pty() -> None:
            posix_os.setsid()

        # fsatrace (when armed) execs between the PTY and the shell:
        # stdio fds are inherited, ``setsid`` applies to fsatrace, and
        # the shell inherits its process group — draining and
        # group-kill behave exactly as untraced.
        argv_variants, env = _shell_launch(shell, command, pipe=False, direct_argv=direct_argv, sanitized=sanitized)
        proc: asyncio.subprocess.Process | None = None
        chosen_argv: tuple[str, ...] | None = None
        for index, launch_argv in enumerate(argv_variants):
            try:
                proc = await asyncio.create_subprocess_exec(
                    *launch_argv,
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=slave,
                    stderr=slave,
                    cwd=cwd,
                    env=env,
                    preexec_fn=_setup_pty,
                )
                chosen_argv = launch_argv
                break
            except OSError as exc:
                raise_if_missing_cwd(cwd, exc)
                if index == len(argv_variants) - 1:
                    raise
                logger.debug("Traced shell spawn failed; degrading to untraced", exc_info=True)
        if proc is None or chosen_argv is None:
            raise RuntimeError("No shell process was created by the configured spawn variants.")
    except BaseException:
        # Clean up both fds if subprocess creation fails
        os.close(slave)
        os.close(master)
        raise

    # Keep the parent's ``slave`` fd open until the drain has finished.  On
    # macOS, if every slave fd closes (child exit + the parent closing its
    # copy) before the async reader has drained the master, the PTY can
    # reach EOF and the child's final output is silently dropped.  Holding
    # the slave open here keeps the master from reaching EOF until we close
    # it ourselves — after every process of the command has exited, not only
    # the shell, and its output is read.
    slave_open = True

    def release_slave() -> None:
        nonlocal slave_open
        if slave_open:
            slave_open = False
            with suppress(OSError):
                os.close(slave)

    async def drained() -> None:
        # Once the command's processes exited, release the parent's slave fd so
        # the PTY master reaches EOF *after* their buffered output has been
        # flushed.  Waiting for the reader to catch up first is what makes
        # that flush real: see _await_pty_master_drained.
        await _await_pty_master_drained(master)
        release_slave()

    cleanup = AsyncExitStack()
    cleanup.callback(release_slave)
    master_file = os.fdopen(master, "rb", 0)
    cleanup.callback(master_file.close)
    reader = asyncio.StreamReader()
    shell_proc = proc

    def stop(force: bool) -> None:
        _signal_command(shell_proc, signal.SIGKILL if force else signal.SIGTERM)

    run = _Command(
        proc,
        (reader,),
        cleanup,
        # Spawned with setsid: the session carries the shell's pid.
        live=functools.partial(session_processes, proc.pid),
        stop=stop,
        after_exit=drained,
        trace_file=_trace_file(chosen_argv),
    )
    try:
        # Async reader on PTY master (same pattern as TUI shell)
        transport, _ = await asyncio.get_running_loop().connect_read_pipe(
            lambda: PtyOutputProtocol(reader), master_file
        )
    except BaseException:
        await run.close()
        raise
    cleanup.callback(transport.close)
    return run


async def _spawn_pipe(
    command: str,
    shell: ShellInfo,
    cwd: str,
    *,
    direct_argv: Sequence[str] | None = None,
    sanitized: bool = False,
) -> _Command:
    """Start *command* with its output on pipes (the Windows backend).

    In a Job of its own on Windows, joined as it is created, and in a session
    of its own elsewhere: every process the command starts can be listed and
    stopped with it. *direct_argv* and *sanitized* have the same meaning as in
    :func:`_spawn_pty`.
    """
    argv_variants, env = _shell_launch(shell, command, pipe=True, direct_argv=direct_argv, sanitized=sanitized)
    proc: ManagedStdioProcess | None = None
    chosen_argv: tuple[str, ...] | None = None
    for index, launch_argv in enumerate(argv_variants):
        try:
            proc = await spawn_managed_stdio_process(*launch_argv, cwd=cwd, env=env, limit=_READ_CHUNK_BYTES)
            chosen_argv = launch_argv
            break
        except MissingWorkingDirectoryError:
            raise
        except OSError:
            if index == len(argv_variants) - 1:
                raise
            logger.debug("Traced shell spawn failed; degrading to untraced", exc_info=True)
    if proc is None or chosen_argv is None:
        raise RuntimeError("No shell process was created by the configured spawn variants.")
    # Its input is a pipe that ends at once, never the console of the outer
    # chrys: a grandchild TUI (e.g. ``uv run icode`` inside PowerShell) could
    # otherwise call ``SetConsoleMode`` on it and wipe the outer TUI's
    # mouse/keyboard flags.
    proc.close_stdin()
    cleanup = AsyncExitStack()
    cleanup.callback(proc.close_transports)
    managed = proc

    def stop(force: bool) -> None:
        # A console process tree has no polite stop here: both kill it.
        managed.kill_tree()

    return _Command(
        proc,
        (proc.stdout, proc.stderr),
        cleanup,
        live=proc.live_processes,
        stop=stop,
        trace_file=_trace_file(chosen_argv),
    )


def _captured_text(text: str) -> CapturedOutput:
    """The pipe path's capture of *text*, as UTF-8 bytes kept by ``BoundedCapture``."""
    capture = BoundedCapture()
    capture.feed(text.encode("utf-8"))
    return capture.snapshot()


def _output_parts(captures: Sequence[CapturedOutput], *, partial: bool = False) -> list[str]:
    """What a command printed (*partial*: before it timed out or moved to the background), its stderr apart."""
    output_label, stderr_label = (f"{PARTIAL_OUTPUT_LABEL}\n", "[partial stderr]\n") if partial else ("", "[stderr]\n")
    parts: list[str] = []
    if body := captures[0].text(_clean_output):
        parts.append(f"{output_label}{body}")
    if len(captures) > 1 and (stderr := captures[1].text(_clean_output)):
        parts.append(f"{stderr_label}{stderr}")
    return parts


def _with_stop_notes(result: str, stopped: Sequence[BackgroundTask]) -> str:
    """Say which background tasks stopped, before the exit code that must end *result*."""
    if not stopped:
        return result
    notes = [
        f"[Stopped background task {task.id}{task.stop_note}]"
        if task.ended.is_set()
        else f"[Background task {task.id} is still stopping]"
        for task in stopped
    ]
    exit_code = result_text_exit_code(result)
    if exit_code is None:
        return "\n".join((result, *notes))
    body = result_text_without_exit_code(result)
    return "\n".join((*([body] if body else []), *notes, f"[exit_code: {exit_code}]"))


SHELL_TOOL_NAMES = frozenset(
    {"bash", "zsh", "fish", "sh", "dash", "ksh", "tcsh", "csh", "pwsh", "powershell", "cmd", "git_bash"}
)
"""All possible names for shell command tools.

Shell command tools are named after their shell (e.g. ``zsh``, ``pwsh``, ``powershell``)
by ``ShellTools.tools()``.  This set covers all shells that
``platform.py`` can detect.  Used by TUI renderers for tool-specific display.
"""


class ShellTools:
    """Instance-based shell tools backed by SessionEnvironment.

    Each @tool-decorated method is a FunctionTool that binds to the instance,
    so it can access self._runtime for cwd and platform info.

    Usage::

        runtime = SessionEnvironment.capture()
        shell = ShellTools(runtime)
        tools = shell.tools()  # → [shell.<detected shell name>]
    """

    def __init__(
        self,
        runtime: SessionEnvironment,
        command_filter: ShellCommandFilter | None = None,
        shell: ShellInfo | None = None,
        session_dir: Path | None = None,
        background_tasks: BackgroundTasks | None = None,
        *,
        session_wide_background: bool = False,
        settings: Settings | None = None,
    ) -> None:
        """*session_wide_background*: the agent's background commands run until the session ends, not until it finishes.

        *settings*: sandbox configuration injected at tool assembly. None leaves the host shell path.
        """
        self._runtime = runtime
        self._filter = command_filter
        self._shell = shell or runtime.platform.shell
        self._session_dir = session_dir
        self._tasks = background_tasks
        self._session_wide_background = session_wide_background
        self._settings = settings

    @property
    def shell(self) -> ShellInfo:
        """Return the shell configuration used by this tool instance."""
        return self._shell

    def _sandbox_selection(self) -> SandboxSelection | None:
        if self._settings is None:
            return None
        return guard.runtime_selection(self._settings.sandbox_selection())

    @property
    def uses_host_shell(self) -> bool:
        """Whether the effective execution path is eligible for host Shell pre-judgment."""
        selection = self._sandbox_selection()
        return not guard.confined() and (selection is None or not (selection.enabled or selection.problem))

    def approval_targets(self, arguments: dict[str, object]) -> ApprovedTargets:
        """The directory a command will run in; an unresolvable one is left to ``execute``."""
        workdir = arguments.get("workdir")
        if workdir is not None and not isinstance(workdir, str):
            return ApprovedTargets()
        try:
            return ApprovedTargets(cwd=physical_dir(self._command_cwd(workdir)))
        except OSError, ValueError:
            return ApprovedTargets()

    def _command_cwd(self, workdir: str | None) -> str:
        return resolve_workspace_path(workdir, base_cwd=self._runtime.cwd) if workdir else self._runtime.cwd

    async def _bound_result(
        self, canonical: str, budget: int, captures: Sequence[CapturedOutput] = (), *, lead: str = ""
    ) -> str:
        return await bound_process_output(self._session_dir, "shell", canonical, budget, captures, lead=lead)

    def tools(self) -> list:
        """Return all tool instances bound to this object.

        Dynamically sets descriptions to include detected shell info so the
        LLM knows which shell/version it is writing commands for.
        """
        shell = self._shell
        shell_label = f"{shell.name} {shell.version}".strip() if shell.version else shell.name
        if shell.name in ("pwsh", "powershell"):
            output_guidance = (
                "Limit output with Select-Object -First/-Last, Select-String, or Get-Content -Tail; "
                "use the read_file tool instead of Get-Content (if present) for file contents. "
            )
        elif shell.name in _PIPEFAIL_SHELLS:
            output_guidance = (
                "Limit output with tail -n N or grep. Pipelines use pipefail. "
                "Avoid head and grep -q/-m: early exit can cause upstream SIGPIPE (141); "
                "rerun without that stage to see the real status. "
            )
        else:
            output_guidance = "For large output, pipe through head, tail, or grep. "

        if self._tasks is not None:
            timeout_guidance = (
                "Timeout defaults to 30s. Give builds/tests enough time to finish; use 5-15s for servers/watchers. "
                "At timeout a running command moves to the background, not killed, unless "
                f"{MAX_RUNNING_TASKS} background commands already run. It also backgrounds after "
                f"{IDLE_SECONDS}s with no output/CPU, or when its shell exits leaving children. "
                "The result includes pid, log path, and a stop command; &/nohup are unnecessary. "
                "Wait with sleep, which wakes with the log tail when a command finishes. "
                "Completion appears as `[icode] process exited with code N`. "
                "Stop with the exact shell command provided (allowed even for read-only agents): "
                "it creates a stop file and stops the process tree. Killing only the pid may leave children. "
                "Wait until a later response before reusing its ports/files. "
                + (
                    "Background commands survive turns, appear in reminders, and stop when the session ends. "
                    if self._session_wide_background
                    else "Background commands stop when you finish; do not report them as still running. "
                )
            )
            handle_note = ""
        else:
            timeout_guidance = "Timeout defaults to 30s; increase it for builds/tests or other long commands. "
            handle_note = "No asynchronous task handle is provided. "

        execute = self.execute
        execute.name = shell.name
        set_tool_kind(execute, KIND_SHELL)
        description = (
            f"Execute a command in {shell_label} ({shell.path}). "
            f"{timeout_guidance}"
            "Calls in one response run together; you resume after the whole batch. "
            "Put dependent calls or shared-state changes in later responses. "
            f"{handle_note}"
            "Output is truncated to max_output_tokens (default 8000), keeping beginning/end. "
            "When possible, kept output is saved in the session directory; very large output loses its middle. "
            f"{output_guidance}"
            "Set reason to a brief intent in the user's language. "
            "Use timeout, workdir, and max_output_tokens to control runtime, cwd, and output size. "
            "Use dedicated file/search tools for reading, writing, editing, and locating code. "
            "Use non-interactive commands; no TUI programs or prompts requiring input. "
        )
        if shell.name == "powershell":
            description += (
                "Windows PowerShell 5.x: use PowerShell syntax, not bash/cmd. "
                "Use ';' between commands; '&&'/'||' are unsupported. For native success use "
                "if ($LASTEXITCODE -eq 0) { next-command }. Env: $env:VAR; home: $env:USERPROFILE; temp: $env:TEMP. "
                "Use -eq/-ne/-gt/-lt, -and/-or/-not, $null, and backtick continuation. "
                "Prefer full cmdlet names over aliases. For Get-Content in Windows PowerShell 5.x, "
                "set -Encoding UTF8 to avoid ANSI code page decoding. "
                "Double quotes interpolate; single quotes are literal. Native exit: $LASTEXITCODE; cmdlet success: $?. "
            )
        elif shell.name == "pwsh":
            platform_info = self._runtime.platform
            if platform_info.is_windows:
                platform_note = "Windows: home $HOME, temp $env:TEMP, PATH separator ';'. "
            elif platform_info.is_macos:
                platform_note = "macOS: home $HOME, temp $env:TMPDIR or /tmp, PATH separator ':'. "
            else:
                platform_note = "Linux: home $HOME, temp /tmp, PATH separator ':'. "
            description += (
                "PowerShell 7+: use PowerShell syntax, not bash. "
                f"{platform_note}"
                "Env: $env:VAR. Use -eq/-ne/-gt/-lt and -and/-or/-not; '&&'/'||' chain pipelines. "
                "Use ';' between independent statements, $null for null output, backtick continuation. "
                "Prefer full cmdlet names over aliases. Double quotes interpolate; single quotes are literal. "
                "Native exit: $LASTEXITCODE; cmdlet success: $?. "
            )
        execute.description = description

        tools = [execute]
        if self._runtime.working_dirs or self._runtime.missing_working_dirs:
            list_dirs = self.list_workspace_dirs
            set_tool_kind(list_dirs, KIND_SHELL)
            tools.append(list_dirs)
        return tools

    @tool(kind=KIND_SHELL)
    async def execute(
        self,
        command: Annotated[str, "The command to execute in the platform's default shell."],
        reason: Annotated[str, SHELL_REASON_DESCRIPTION],
        timeout: Annotated[int, "Timeout in seconds. Default: 30."] = 30,
        workdir: Annotated[
            str | None,
            "Working directory for the command. Relative paths are resolved against the session workspace. "
            "Default: session workspace directory.",
        ] = None,
        max_output_tokens: Annotated[
            int,
            "Token budget for command output. Large outputs are truncated to fit.",
        ] = _DEFAULT_MAX_TOKENS,
    ) -> str:
        """Execute a shell command on the current platform."""
        budget = max(100, max_output_tokens)
        tasks = self._tasks
        approved_shell = isolated_shell_call.get()
        if approved_shell is not None and not approved_shell.claim(self._shell, command):
            _record_shell_error()
            return tool_error(
                "approval_invalidated", "Shell command or launch configuration changed after structured approval."
            )
        # Validate command against filter policy (if configured); the command
        # this shell is given to stop a background task always passes.
        if self._filter is not None and not (tasks is not None and tasks.is_stop_command(command, self._shell.name)):
            result = self._filter.validate(command, shell_name=self._shell.name)
            if not result.allowed:
                _record_shell_error()
                return tool_error(
                    "command_blocked",
                    f"command blocked — {result.reason}",
                    details={"command": command, "reason": result.reason},
                )

        if workdir:
            missing_base = missing_base_cwd_error(workdir, self._runtime.cwd)
            if missing_base is not None:
                _record_shell_error()
                return missing_base
            cwd = self._command_cwd(workdir)
            if not os.path.isdir(cwd):
                _record_shell_error()
                return _workdir_not_found(cwd, workdir)
        else:
            cwd = self._runtime.cwd
        pinned_cwd = approved_cwd()
        if pinned_cwd is not None:
            if await asyncio.to_thread(physical_dir, cwd) != pinned_cwd:
                _record_shell_error()
                return tool_error(
                    "working_dir_changed",
                    CHANGED_AFTER_APPROVAL.format(target="Working directory"),
                    details={"working_dir": cwd},
                )
            # Start in the checked directory itself: a link in the path given
            # could still be retargeted between this check and the spawn.
            cwd = pinned_cwd

        decision = classify_shell_for_approval(command, shell_name=self._shell.name)
        argv = None
        sanitized = False
        if (
            approved_shell is None
            and approval_safe_shell_call.get() is not False
            and decision.safe
            and decision.command is not None
        ):
            sanitized = True
            if decision.command.execution == "exec" and self._shell.args == ["-c"]:
                argv = decision.command.argv
        if tasks is None:
            return await self._run(command, reason, cwd, timeout, budget, workdir, argv=argv, sanitized=sanitized)
        # A stop file may come from another tool: stop its task before a new
        # command can reach for the same port or files.
        stopped = await tasks.stop_requested()
        result = await self._run(command, reason, cwd, timeout, budget, workdir, argv=argv, sanitized=sanitized)
        stopped += [task for task in await tasks.stop_requested() if task not in stopped]
        return _with_stop_notes(result, stopped)

    async def _run(
        self,
        command: str,
        reason: str,
        cwd: str,
        timeout: int,
        budget: int,
        workdir: str | None,
        *,
        argv: Sequence[str] | None = None,
        sanitized: bool = False,
    ) -> str:
        if isolated_shell_call.get() is not None and not self.uses_host_shell:
            _record_shell_error()
            return tool_error("approval_invalidated", "Shell execution path changed after structured approval.")
        if (selection := self._sandbox_selection()) is not None:
            problem = selection.problem
            if selection.enabled and selection.backend == SandboxBackend.PROCESS:
                problem = problem or guard.process_selection_problem()
            if problem:
                _record_shell_error()
                return tool_error("sandbox_unavailable", problem)
            if selection.enabled and selection.backend == SandboxBackend.JIUWENBOX:
                return await self._run_sandboxed(
                    command, self._shell, cwd, timeout, budget, argv=argv, sanitized=sanitized
                )
        shell = self._shell
        if self._settings is not None:
            # A session that turned the sandbox off stops the bundled server it used.
            from chrys.service.sandbox.runtime_hold import retire_bundled_server

            await retire_bundled_server()
        try:
            if sys.platform == "win32":
                # Windows: snapshot outer TUI's console mode so a child TUI
                # (e.g. the agent running ``uv run icode``) cannot leave the
                # outer chrys without mouse/keyboard input after it exits.
                # See ``preserve_console_mode`` for the full rationale.
                with preserve_console_mode():
                    stdout, returncode, stderr = await self._execute_pipe(
                        command, shell, cwd, timeout, reason, argv=argv, sanitized=sanitized
                    )
                captures: tuple[CapturedOutput, ...] = (stdout, stderr)
            else:
                merged, returncode = await self._execute_pty(
                    command, shell, cwd, timeout, reason, argv=argv, sanitized=sanitized
                )
                captures = (merged,)
            _record_shell_exit_code(returncode)
            parts = [*_output_parts(captures), f"[exit_code: {returncode}]"]
            return await self._bound_result("\n".join(parts), budget, captures)
        except _LeftBehind as exc:
            _record_shell_exit_code(exc.run.returncode)
            stopped = "Processes it started still ran after its shell exited, so they were stopped"
            if self._tasks is not None and self._tasks.full:
                stopped += ": the session already runs as many background commands as it can; stop one first"
            return await self._output_then(
                exc.run.captured(), budget, f"[{stopped}]", f"[exit_code: {exc.run.returncode}]"
            )
        except _Backgrounded as exc:
            return await self._backgrounded_result(exc.task, exc.captures, timeout, budget)
        except _Timeout as exc:
            _record_shell_timeout(timeout)
            message = f"Error: command timed out after {timeout} seconds."
            if self._tasks is not None and self._tasks.full:
                message += (
                    " The session already runs as many background commands as it can, so it was stopped"
                    " instead of moving to the background; stop one first."
                )
            partial = "\n".join(_output_parts(exc.captures, partial=True))
            if not partial:
                return message
            return await self._bound_result(partial, budget, exc.captures, lead=f"{message}\n")
        except SubprocessStoppedError:
            _record_shell_error()
            return tool_error("process_stopped", "command entered stopped state and was terminated.")
        except ApprovalInvalidatedError as exc:
            _record_shell_error()
            return tool_error("approval_invalidated", str(exc))
        except MissingWorkingDirectoryError as exc:
            _record_shell_error()
            if workdir:
                return _workdir_not_found(exc.path, workdir)
            return working_dir_missing_error(exc.path)
        except PermissionError as exc:
            _record_shell_error()
            if _permission_error_is_working_dir(exc, cwd):
                return tool_error(
                    "working_dir_permission_denied",
                    f"cannot enter working directory — {cwd}",
                    details={"working_dir": cwd},
                )
            if argv:
                # Direct exec reports an unexecutable file at spawn time. The
                # shell path would print ``permission denied`` and exit 126.
                executable = argv[0]
                _record_shell_exit_code(126)
                return tool_error(
                    "command_not_executable",
                    f"command not executable — {executable}\n[exit_code: 126]",
                    details={"command": command, "executable": executable},
                )
            return tool_error(
                "shell_not_executable",
                f"shell not executable at {shell.path}",
                details={"shell_path": shell.path},
            )
        except FileNotFoundError:
            _record_shell_error()
            if argv:
                # Direct exec reports a missing executable at spawn time. The
                # shell path would instead print ``command not found`` and exit
                # 127; keep the same semantics instead of blaming the shell.
                executable = argv[0]
                _record_shell_exit_code(127)
                return tool_error(
                    "command_not_found",
                    f"command not found — {executable}\n[exit_code: 127]",
                    details={"command": command, "executable": executable},
                )
            return tool_error("shell_not_found", f"shell not found at {shell.path}", details={"shell_path": shell.path})
        except Exception as e:
            _record_shell_error()
            return tool_error(
                "command_execution_failed", f"failed to execute command — {e}", details={"command": command}
            )

    async def _run_sandboxed(
        self,
        command: str,
        shell: ShellInfo,
        cwd: str,
        timeout: int,
        budget: int,
        *,
        argv: Sequence[str] | None = None,
        sanitized: bool = False,
    ) -> str:
        """Run *command* in the sandbox and return it in the pipe path's result shape.

        Compromises versus the host shell: there is no PTY, no streamed output, and
        no Ctrl+T move to the background. *timeout* is the remote exec timeout; when
        it fires, the remote exec ends and the command does not become an iCode
        background task.

        A validated direct-exec *argv* is sent as-is, exactly as the host path
        would exec it, so the sandbox cannot reparse shell syntax. Otherwise the
        argv is the pipe path's bare shell argv (a Linux shell argv, not a Windows
        PowerShell launch): shell path, pipefail args, shell args, and the command,
        with no fsatrace prefix. When *sanitized* is set, the approval-safe Git and
        pager pins travel with the exec, and the sandbox child drops the same
        shell-startup, loader, and Git parameter variables as the host path.
        Non-Linux does not execute the command.
        """
        # Imported here so a disabled shell never loads the sandbox package.
        from chrys.service.sandbox.backend import SandboxError, run_shell

        settings = self._settings
        if settings is None:
            raise RuntimeError("sandbox shell path requires settings")
        if argv is not None:
            launch_argv = tuple(argv)
        else:
            prepared = _prepare_pipe_command(command, shell)
            # The host may try an fsatrace prefix and fall back to the bare argv.
            # That prefix is not in the sandbox image, so sending it fails the
            # command and adds an error line to stderr.
            launch_argv = _bare_shell_argv(shell, prepared)
        # The writable mount is the session workspace. ``cwd`` stays the command's
        # exec directory, including when that directory is outside the workspace.
        workspace_dirs = tuple(
            working_dir.path
            for working_dir in self._runtime.working_dirs
            if not working_dir.is_primary and working_dir.path != self._runtime.cwd
        )
        try:
            completed = await run_shell(
                settings,
                argv=launch_argv,
                cwd=cwd,
                timeout_seconds=timeout,
                linux=sys.platform == "linux",
                workspace_root=self._runtime.cwd,
                workspace_dirs=workspace_dirs,
                env=_approval_safe_sandbox_env() if sanitized else None,
                env_remove=tuple(sorted(APPROVAL_SAFE_ENV_DROP)) if sanitized else (),
                env_remove_prefixes=APPROVAL_SAFE_ENV_DROP_PREFIXES if sanitized else (),
            )
        except SandboxError as exc:
            _record_shell_error()
            message = str(exc)
            if "supported only on Linux" in message:
                return tool_error("sandbox_unsupported", message)
            return tool_error("sandbox_unavailable", message)
        except UnicodeEncodeError:
            _record_shell_error()
            return tool_error(
                "sandbox_unavailable",
                "Sandbox path could not be encoded for the sandbox request.",
            )
        captures = (_captured_text(completed.stdout), _captured_text(completed.stderr))
        if completed.timed_out:
            _record_shell_timeout(timeout)
            message = f"Error: command timed out after {timeout} seconds."
            if self._tasks is not None and self._tasks.full:
                message += (
                    " The session already runs as many background commands as it can, so it was stopped"
                    " instead of moving to the background; stop one first."
                )
            partial = "\n".join(_output_parts(captures, partial=True))
            if not partial:
                return message
            return await self._bound_result(partial, budget, captures, lead=f"{message}\n")
        mark_process_effects_completed()
        _record_shell_exit_code(completed.exit_code)
        parts = [*_output_parts(captures), f"[exit_code: {completed.exit_code}]"]
        return await self._bound_result("\n".join(parts), budget, captures)

    async def _output_then(
        self, captures: tuple[CapturedOutput, ...], budget: int, *lines: str, partial: bool = False
    ) -> str:
        """The bounded output of *captures*, then *lines*, which the bound never cuts."""
        parts = _output_parts(captures, partial=partial)
        try:
            bounded = [await self._bound_result("\n".join(parts), budget, captures)] if parts else []
        except SyncToolCancelledAfterCompletion as exc:
            # Cancelled while the output was spilled: the result kept for the call still carries *lines*.
            exc.completed_result = "\n".join([exc.completed_result, *lines])
            raise
        return "\n".join([*bounded, *lines])

    async def _backgrounded_result(
        self, task: BackgroundTask, captures: tuple[CapturedOutput, ...], timeout: int, budget: int
    ) -> str:
        _record_background_task(task)
        follow_up = (
            f'Its output goes to {task.log_path}, which ends with a line starting with "[icode] process" '
            f"once {'the command finishes' if task.shell_exit_code is None else 'those processes end'}.\n"
            f"To stop it, run: {stop_command(self._shell.name, task.stop_path)}"
        )
        if task.shell_exit_code is not None:
            # The shell finished in the foreground: its output is all there is, and its exit code counts.
            _record_shell_exit_code(task.shell_exit_code)
            notice = (
                f"[The shell exited with code {task.shell_exit_code}, but processes it started still run "
                "in the background]\n"
                f"Task {task.id} ({task.processes}) keeps running. "
                "The exit code is the shell's: the command's own result when it ran in the foreground (such as "
                "a build that left a server behind), but not the result of work it put in the background "
                "(such as with & or nohup); for that, wait for it to end or read the log.\n"
                f"{follow_up}"
            )
            return await self._output_then(captures, budget, notice, f"[exit_code: {task.shell_exit_code}]")
        why = {
            "timeout": f"timeout of {timeout}s reached",
            "idle": f"no output and next to no CPU use for {IDLE_SECONDS}s",
            "user": "the user moved it there",
        }[task.trigger]
        notice = (
            f"[Still running in the background: {why}]\n"
            f"Task {task.id} (pid {task.pid}) keeps running; do not run the command again.\n"
            f"{follow_up}"
        )
        return await self._output_then(captures, budget, notice, partial=True)

    # ------------------------------------------------------------------
    # Execution backends
    # ------------------------------------------------------------------

    async def _execute_pty(
        self,
        command: str,
        shell: ShellInfo,
        cwd: str,
        timeout: int | float,
        reason: str = "",
        *,
        argv: Sequence[str] | None = None,
        sanitized: bool = False,
    ) -> tuple[CapturedOutput, int]:
        """Run *command* in a PTY (Unix only). Returns ``(output, returncode)``."""
        run = await _spawn_pty(command, shell, cwd, direct_argv=argv, sanitized=sanitized)
        returncode = await self._follow(run, command, reason, cwd, timeout)
        (output,) = run.captured()
        return output, returncode

    async def _execute_pipe(
        self,
        command: str,
        shell: ShellInfo,
        cwd: str,
        timeout: int | float,
        reason: str = "",
        *,
        argv: Sequence[str] | None = None,
        sanitized: bool = False,
    ) -> tuple[CapturedOutput, int, CapturedOutput]:
        """Run *command* with pipes (Windows fallback). Returns ``(stdout, returncode, stderr)``."""
        run = await _spawn_pipe(command, shell, cwd, direct_argv=argv, sanitized=sanitized)
        returncode = await self._follow(run, command, reason, cwd, timeout)
        stdout, stderr = run.captured()
        return stdout, returncode, stderr

    async def _follow(self, run: _Command, command: str, reason: str, cwd: str, timeout: int | float) -> int:
        """Wait up to *timeout* for *run* to end and return its exit code.

        The command moves to the background when the session takes it: past the
        timeout, once it went quiet (with a timeout longer than that), once
        processes outlived its shell, or when the user asks. Otherwise a timeout kills it, and so does
        leaving any other way — an error, or the call being cancelled; so are the
        processes that outlived a shell the session cannot take.
        """
        tasks = self._tasks
        handed_off = False
        try:
            # Spawned with setsid off Windows: the session and group both carry the shell's pid.
            owner = None if sys.platform == "win32" else run.pid
            deadline = time.monotonic() + timeout
            idle = tasks is not None and timeout > IDLE_SECONDS
            now = shell_background_request.get(None) if tasks is not None else None
            while True:
                try:
                    end: ForegroundEnd | Literal["timeout"] = await wait_for_subprocess(
                        run.follow(shell_progress_callback.get(None), idle=idle, now=now),
                        timeout=max(0.0, deadline - time.monotonic()),
                        process_group_id=owner,
                        process_session_id=owner,
                    )
                except TimeoutError:
                    end = "timeout"
                if end == "ended":
                    return run.returncode
                captures = run.captured()
                task = (
                    tasks.adopt(
                        run,
                        command=command,
                        reason=reason,
                        cwd=cwd,
                        trigger=end,
                        scope=current_scope.get(),
                        outlived=run.outlived.result() if end == "shell_exited" else (),
                    )
                    if tasks is not None
                    else None
                )
                if task is not None:
                    handed_off = True
                    raise _Backgrounded(task, captures)
                if end == "idle":
                    # The session takes no more: wait on.
                    idle = False
                elif end == "user":
                    if now is not None:
                        now.clear()
                elif end == "shell_exited":
                    raise _LeftBehind(run)
                else:
                    raise _Timeout(captures)
        finally:
            if not handed_off:
                await run.close()

    # ------------------------------------------------------------------
    # Other tools
    # ------------------------------------------------------------------

    @tool
    async def list_workspace_dirs(self) -> str:
        """List all working directories in the current workspace.

        Returns directory paths with their labels and primary status.
        Useful for understanding the project structure across multiple repositories.
        """
        cwd = model_path(self._runtime.cwd)
        if not (self._runtime.working_dirs or self._runtime.missing_working_dirs):
            return f"No workspace active. Current directory: {cwd}"
        lines = [f"Workspace directories (cwd: {cwd}):"]
        dirs = self._runtime.working_dirs
        available = await run_abandonable(
            "icode-workspace-folders",
            lambda: tuple(wd.exists for wd in dirs),
        )
        for wd, present in zip(dirs, available, strict=True):
            marker = " (primary)" if wd.is_primary else ""
            label = f" [{control_chars_as_spaces(wd.label)}]" if wd.label else ""
            exists = " ok" if present else " MISSING"
            lines.append(f"  {model_path(wd.path)}{label}{marker}{exists}")
        lines.extend(
            f"  {model_path(path)} UNAVAILABLE (skipped when this session opened; reopen the session to use it)"
            for path in self._runtime.missing_working_dirs
        )
        return "\n".join(lines)


SHELL_NAME_MISMATCH = "__mismatched__"
"""A shell tool whose display name and bound shell disagree; never auto-approve it."""


def shell_name_for_tool(tool: object, *, fallback: str = "") -> str:
    """Return the bound shell's dialect only while the tool name still matches.

    Approval and execution must classify with the same shell. ``ShellTools.tools``
    names each tool after its shell, but a wrapper or extension could rename it;
    that mismatch is a fail-closed condition, not a hint to trust the display name.
    Non-tool test doubles may pass *fallback*.
    """
    if not isinstance(tool, FunctionTool):
        return fallback
    bound = tool.bound_instance
    if not isinstance(bound, ShellTools):
        return SHELL_NAME_MISMATCH
    shell_name = bound.shell.name
    return shell_name if tool.name == shell_name else SHELL_NAME_MISMATCH


class _Timeout(Exception):
    """Internal sentinel — keeps timeout handling out of the backends."""

    def __init__(self, captures: tuple[CapturedOutput, ...]) -> None:
        super().__init__()
        self.captures = captures


class _LeftBehind(Exception):
    """Internal sentinel: the shell of *run* exited, and the processes it left were stopped."""

    def __init__(self, run: _Command) -> None:
        super().__init__()
        self.run = run


class _Backgrounded(Exception):
    """Internal sentinel: the command moved to *task*, after printing *captures* in the foreground."""

    def __init__(self, task: BackgroundTask, captures: tuple[CapturedOutput, ...]) -> None:
        super().__init__()
        self.task = task
        self.captures = captures

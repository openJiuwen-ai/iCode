# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""MCP adapter error types."""

from __future__ import annotations

import asyncio
import contextlib
import socket
from collections.abc import Collection, Mapping
from itertools import islice

from chrys.foundation.errors import (
    ErrorKind,
    classify_error,
    clean_error_message,
    iter_explicit_graph,
    redact_single_line_log_text,
    safe_exception_text,
)
from chrys.service.mcp._stdio_transport import (
    COMMAND_DRIVE_RELATIVE,
    MAX_BANNER_LINE_CHARS,
    MAX_STDIO_STDERR_BYTES_CAPTURED,
    WORKING_DIRECTORY_PROBLEMS,
    StdioCommandPathError,
    StdioWorkingDirectoryError,
    _clean_stdio_stderr,
    _display_path,
    _stderr_preview,
)

_DIAGNOSTIC_MAX_CHARS = 300
_FAILED_TO_CONNECT = "failed to connect"
_DIAGNOSTICS = {
    ErrorKind.NO_ROUTE: "no route to the server",
    ErrorKind.HOST_UNREACHABLE: "the server's host is unreachable",
    ErrorKind.DNS_FAILED: "the server's host name could not be resolved",
    ErrorKind.CONNECTION_REFUSED: "the connection was refused",
    ErrorKind.CONNECT_TIMEOUT: "connecting timed out",
    ErrorKind.READ_TIMEOUT: "the server did not answer in time",
    ErrorKind.WRITE_TIMEOUT: "sending to the server timed out",
    ErrorKind.CONNECTION_LOST: "the connection was lost",
    ErrorKind.PROXY_REJECTED: "the proxy could not reach the server",
    ErrorKind.PROXY_AUTH_FAILED: "the proxy rejected the credentials",
    ErrorKind.TLS_FAILED: "the secure connection failed",
    ErrorKind.INVALID_ENDPOINT: "the server address is invalid",
    ErrorKind.AUTH_FAILED: "the server rejected the credentials",
    ErrorKind.RATE_LIMITED: "the server is limiting requests",
    ErrorKind.SERVER_ERROR: "the server reported an error",
}


def mcp_error_kind(chain: Collection[BaseException]) -> str | None:
    """Prioritize actionable MCP problems before normalizing a timeout."""
    if any(isinstance(err, MCPToolConfigurationError) for err in chain):
        return "configuration"
    if any(isinstance(err, StdioWorkingDirectoryError) for err in chain):
        return "working_directory"
    # The SDK may translate an anyio timeout into McpError(ErrorData(code=408)).
    timeouts = [
        err
        for err in chain
        if isinstance(err, TimeoutError) or getattr(getattr(err, "error", None), "code", None) == 408
    ]
    # asyncio.timeout raises TimeoutError from its own CancelledError. Only a
    # separate cancellation (for example, a sibling in a group) takes priority.
    causes = {id(err.__cause__) for err in timeouts if err.__cause__ is not None}
    if any(isinstance(err, asyncio.CancelledError) and id(err) not in causes for err in chain):
        return "cancelled"
    return "timeout" if timeouts else None


def connection_error_kind(exc: BaseException) -> str:
    """Include transport failures in the connection test's diagnostic."""
    chain = list(iter_explicit_graph(exc))
    if isinstance(exc, MCPConnectionError) and exc.cause is not None and exc.__cause__ is None:
        # The adapter can also hand back a wrapped cause without raising it.
        chain.extend(iter_explicit_graph(exc.cause))
    if kind := mcp_error_kind(chain):
        return kind

    with contextlib.suppress(ModuleNotFoundError):
        import httpx

        if any(isinstance(err, httpx.TimeoutException) for err in chain):
            return "timeout"
        if any(isinstance(err, httpx.ConnectError) for err in chain):
            return "connect_failed"
        if any(isinstance(err, httpx.RequestError) for err in chain):
            return "request_failed"

    if any(isinstance(err, (socket.gaierror, ConnectionRefusedError, ConnectionError)) for err in chain):
        return "connect_failed"

    return "unknown"


def mcp_failure_diagnostic(error: BaseException) -> str:
    """One line saying why a connection failed, fit for a user-facing report.

    A fixed phrase for the kind of failure, never the failure's own text: what a
    server, a library or a URL says can repeat a credential, and no list of known
    values covers one a command supplied. The log records a redacted summary.
    """
    if isinstance(error, MCPToolConfigurationError) and error.cause is not None:
        # Chrys's own words, naming the tools to fix.
        return clean_error_message(error.cause).partition("\n")[0][:_DIAGNOSTIC_MAX_CHARS]
    cause = error.cause if isinstance(error, MCPConnectionError) else error
    if cause is None:
        return _FAILED_TO_CONNECT
    directory_error = next(
        (node for node in iter_explicit_graph(cause) if isinstance(node, StdioWorkingDirectoryError)), None
    )
    if directory_error is not None:
        text = WORKING_DIRECTORY_PROBLEMS.get(directory_error.reason, _FAILED_TO_CONNECT)
    elif any(isinstance(node, StdioCommandPathError) for node in iter_explicit_graph(cause)):
        text = COMMAND_DRIVE_RELATIVE
    elif (
        isinstance(error, MCPConnectionError)
        and error.transport == "stdio"
        and any(isinstance(node, FileNotFoundError | PermissionError) for node in iter_explicit_graph(cause))
    ):
        text = "the server command could not be started"
    else:
        text = _DIAGNOSTICS.get(classify_error(cause).kind, _FAILED_TO_CONNECT)
    if isinstance(error, MCPConnectionError) and error.process_exit_code is not None:
        text = f"{text} (exit code {error.process_exit_code})"
    return text


class MCPConnectionError(RuntimeError):
    """Raised when an MCP server fails to connect, initialize, or list tools.

    ``banner_lines`` carries any non-JSON output the stdio child wrote to
    its stdout before initialization (captured by ``tolerant_stdio_client``).
    Surfaced in the error string so the user can see at a glance that a
    server is emitting a banner instead of speaking JSON-RPC.

    Stdio process failures may also carry a bounded ``stderr_tail``,
    ``process_exit_code``, ``resolved_executable`` and ``effective_cwd``.
    Stderr is captured separately from stdout so server diagnostics can never
    corrupt the JSON-RPC protocol stream; the message previews only the last
    :data:`MAX_STDIO_STDERR_PREVIEW_LINES` lines of it.
    """

    def __init__(
        self,
        server_name: str,
        transport: str,
        cause: BaseException | None = None,
        banner_lines: list[str] | None = None,
        *,
        failure_summary: str = "failed to connect",
        stderr_tail: str = "",
        stderr_dropped_bytes: int = 0,
        process_exit_code: int | None = None,
        resolved_executable: str = "",
        effective_cwd: str = "",
    ) -> None:
        self.server_name = server_name
        self.transport = transport
        self.cause = cause
        self.failure_summary = failure_summary
        # Truncate each line so a single very long banner row (e.g. a
        # serialized stack trace) can't blow up the error message.
        self.banner_lines: list[str] = (
            [
                (line[:MAX_BANNER_LINE_CHARS] + "…") if len(line) > MAX_BANNER_LINE_CHARS else line
                for line in banner_lines
            ]
            if banner_lines
            else []
        )
        self.stderr_tail = _clean_stdio_stderr(stderr_tail)[-MAX_STDIO_STDERR_BYTES_CAPTURED:]
        self.stderr_dropped_bytes = max(0, stderr_dropped_bytes)
        self.process_exit_code = process_exit_code
        self.resolved_executable = resolved_executable
        self.effective_cwd = effective_cwd
        detail = f": {clean_error_message(cause)}" if cause is not None else ""
        message = f"MCP server {server_name!r} ({transport}) {failure_summary}{detail}"
        context_lines = []
        if self.resolved_executable:
            context_lines.append(f"Executable: {_display_path(self.resolved_executable)}")
        if self.effective_cwd:
            context_lines.append(f"Working directory: {_display_path(self.effective_cwd)}")
        if context_lines:
            message = f"{message}\n\n" + "\n".join(context_lines)
        if self.process_exit_code == 0:
            message = f"{message}\n\nServer process exited normally (code 0) before completing the MCP handshake."
        elif self.process_exit_code is not None:
            message = f"{message}\n\nServer process exit code: {self.process_exit_code}."
        if self.stderr_tail:
            preview = _stderr_preview(self.stderr_tail, dropped_bytes=self.stderr_dropped_bytes)
            message = f"{message}\n\n{preview}"
        if self.banner_lines:
            preview = "\n  ".join(self.banner_lines)
            message = f"{message}\n\nServer emitted non-JSON output before initialization:\n  {preview}"
        super().__init__(message)

    @property
    def log_summary_cause(self) -> BaseException | None:
        return self.cause

    def log_summary_text(self) -> str:
        """Safe MCP diagnostic text without raw subprocess output."""
        parts = [f"MCP server {self.server_name!r} ({self.transport}) {self.failure_summary}"]
        if self.cause is not None:
            chain = list(islice(iter_explicit_graph(self.cause), 8))
            directory_error = next((node for node in chain if isinstance(node, StdioWorkingDirectoryError)), None)
            if directory_error is not None:
                parts[0] += f": {redact_single_line_log_text(clean_error_message(directory_error))}"
            else:
                diagnostics = [
                    text
                    for node in chain
                    if not isinstance(node, MCPConnectionError) and (text := safe_exception_text(node, max_chars=300))
                ]
                if diagnostics:
                    parts[0] += f": {diagnostics[0]}"
                    parts.extend(diagnostics[1:])
        if self.effective_cwd:
            parts.append(f"Working directory: {_display_path(self.effective_cwd)}")
        if self.process_exit_code is not None:
            parts.append(f"exit_code={self.process_exit_code}")
        if self.stderr_tail:
            parts.append(f"stderr_chars={len(self.stderr_tail)}")
        if self.banner_lines:
            parts.append(f"banner_lines={len(self.banner_lines)}")
        return "\n| ".join(parts)


class MCPToolConfigurationError(MCPConnectionError):
    """Base class for deterministic MCP tool-namespace configuration errors."""


class MCPToolNameCollisionError(MCPToolConfigurationError):
    """Raised when a permitted MCP tool namespace is not globally unique."""

    def __init__(
        self,
        server_name: str,
        transport: str,
        *,
        conflicting_names: Collection[str],
        conflict_with: str,
        guidance: str,
    ) -> None:
        self.conflicting_names = tuple(sorted(set(conflicting_names)))
        self.conflict_with = conflict_with
        names = ", ".join(self.conflicting_names)
        cause = ValueError(f"permitted tool name collision with {conflict_with}: {names}. {guidance}")
        super().__init__(
            server_name,
            transport,
            cause,
            failure_summary="has invalid tool configuration",
        )


class MCPToolNameAmbiguityError(MCPToolConfigurationError):
    """Raised when an ``allowed_tools``/``always_load`` name selects more than one tool."""

    def __init__(
        self,
        server_name: str,
        transport: str,
        *,
        matches_by_name: Mapping[str, Collection[tuple[str, str | None]]],
    ) -> None:
        """*matches_by_name* maps each ambiguous entry to ``(original name, name selecting only that tool)``
        pairs, one per tool it matches; the second item is None when no name selects that tool alone.
        """
        self.matches_by_name = {name: tuple(sorted(matches)) for name, matches in sorted(matches_by_name.items())}
        details = "; ".join(
            f"'{name}' matches " + ", ".join(_describe_ambiguous_match(original, sole) for original, sole in matches)
            for name, matches in self.matches_by_name.items()
        )
        message = f"a configured tool name selects more than one tool: {details}."
        if any(sole is None for matches in self.matches_by_name.values() for _original, sole in matches):
            message += " Configure a different Tool Name Prefix to tell apart a tool that no name selects alone."
        cause = ValueError(message)
        super().__init__(
            server_name,
            transport,
            cause,
            failure_summary="has invalid tool configuration",
        )


def _describe_ambiguous_match(original: str, sole: str | None) -> str:
    if sole is None:
        return f"the server's '{original}' (no name selects only it)"
    return f"the server's '{original}' (write '{sole}' to select only it)"


class MCPToolNameValidationError(MCPToolConfigurationError):
    """Raised when an exposed MCP tool name is not accepted by model providers."""

    def __init__(
        self,
        server_name: str,
        transport: str,
        *,
        violations: Collection[str],
    ) -> None:
        self.violations = tuple(sorted(set(violations)))
        cause = ValueError("provider-incompatible MCP tool name: " + "; ".join(self.violations))
        super().__init__(
            server_name,
            transport,
            cause,
            failure_summary="has invalid tool configuration",
        )

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ACP server adapter for Chrys."""

from __future__ import annotations

import asyncio
import contextlib
import functools
import json
import logging
import re
import time
import uuid
import weakref
from collections.abc import AsyncGenerator, Awaitable, Callable, Coroutine, Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from datetime import datetime
from math import isfinite
from pathlib import Path
from typing import TYPE_CHECKING, Any

from acp import PROTOCOL_VERSION, RequestError
from acp import schema as acp_schema
from acp.core import DEFAULT_STDIO_BUFFER_LIMIT_BYTES
from acp.helpers import text_block, tool_content
from acp.interfaces import Client

from chrys import __version__
from chrys.app.acp.bridge import (
    AcpEventBridge,
    acp_tool_kind,
    plan_update_for_todos,
    session_title_info_update,
    tool_call_title,
    with_chrys_metadata,
)
from chrys.app.acp.content import AcpContentError, ContentBlock, convert_prompt_blocks
from chrys.app.acp.errors import failure_fields, internal_error, invalid_params, turn_failed
from chrys.app.acp.history import compressed_context_payload, replay_session_history, session_history_payload
from chrys.app.acp.hook_confirmations import (
    AcpSessionHookConfirmations,
    child_permission_identity,
    settle_permission_card,
)
from chrys.app.acp.json_values import JsonValue, to_json_object
from chrys.app.acp.session_manager import AcpSessionError, AcpSessionManager, ManagedSession, jsonable_dataclass
from chrys.app.workspace_commands import (
    COMMAND_UNAVAILABLE_RUNNING,
    WORKSPACE,
    WORKSPACE_ACTIONS,
    WORKSPACE_DESCRIPTION,
    WORKSPACE_HINT,
    parse_workspace_command,
)
from chrys.foundation.branding import APP_DISPLAY_NAME
from chrys.foundation.config.settings import DEFAULT_APPROVAL_TIMEOUT_SECONDS
from chrys.foundation.errors.display import with_display_hint
from chrys.foundation.events.types import (
    AgentLoadFailed,
    AgentLoadFinished,
    AgentLoadProgress,
    AgentLoadStarted,
    AgentRuntimeDetails,
    AgentRuntimeUpdated,
    ApprovalCancelled,
    ApprovalModeUpdated,
    ApprovalRequest,
    ApprovalResponse,
    ApprovalReviewed,
    AskUserResponse,
    AskUserTimedOut,
    CompactionFinished,
    CompactionStarted,
    ContextCompressed,
    Error,
    Event,
    InvocationAborted,
    InvocationAnswerWithdrawn,
    InvocationCascadeAborted,
    InvocationCompactionCommitted,
    InvocationCompactionFinished,
    InvocationCompactionStarted,
    InvocationContextPressure,
    InvocationContextUpdate,
    InvocationDelegationsDrained,
    InvocationEvent,
    InvocationPaused,
    InvocationProgress,
    InvocationResumed,
    InvocationRetryAttempt,
    InvocationSettled,
    InvocationStarted,
    InvocationToolCallResult,
    InvocationToolCallStart,
    ProfileSwitched,
    QuestionToUser,
    RollbackResult,
    SandboxAccessDenied,
    SessionReady,
    SessionRestored,
    SessionSaved,
    SessionTitleUpdated,
    ToolCompacted,
    TurnStarted,
    UnansweredInputDropped,
    UsageUpdate,
    UserInjectResult,
    Warning,
    WorkflowLoopIteration,
    WorkflowNodeAnswer,
    WorkflowNodeAskUser,
    WorkflowNodeStateChanged,
    WorkflowRunAccepted,
    WorkflowRunNotice,
    WorkspaceUpdated,
)
from chrys.foundation.guard import status_report as sandbox_status_report
from chrys.foundation.i18n import DisplayPath, MessageRef
from chrys.foundation.i18n.formatting import format_message, sanitize_legacy_scalar
from chrys.foundation.models.approval_reuse import ReuseChoice
from chrys.foundation.models.ask_user import AskUserQuestion, validate_request_input_response
from chrys.foundation.platform.files import surrogate_safe_text
from chrys.foundation.util.once_close import finish_close
from chrys.orchestration.session_host import WorkflowRunRejectedError, WorkflowRunTimeoutError
from chrys.sdk import (
    ApprovalMode,
    Cancelled,
    EndTurn,
    Errored,
    EventSubscription,
    Refused,
    RetryUnavailable,
    SessionDiff,
    TurnObserver,
    TurnOutcome,
    list_workflows,
    workflow_result_payload,
)
from chrys.service.mutations.diff import net_operation, visible_summary
from chrys.service.mutations.diff_entries import DiffFileEntry
from chrys.service.mutations.projection import (
    MutationPathClassifier,
    ProjectedEndpoints,
    project_mutation_endpoints,
)
from chrys.service.mutations.types import FileMutationTextSnapshot, MutationLog
from chrys.service.workspaces.commands import WorkspaceCommand, WorkspaceCommandReply

if TYPE_CHECKING:
    from chrys.app.plugin_management import Preview
    from chrys.service.mutations.types import FileSnapshot
    from chrys.service.trajectory.state import TurnRecord

_ALLOW_OPTION_ID = "allow"
_REJECT_OPTION_ID = "reject"
_ALLOW_SESSION_OPTION_ID = "allow_session"
"""Only on a sandbox grant request: keep the folder available for the rest of the session."""
_SANDBOX_GRANT_KINDS = frozenset({"sandbox.read", "sandbox.write"})

# Approval modes surfaced as standard ACP session modes (id, name, description).
_APPROVAL_MODES: tuple[tuple[str, str, str], ...] = (
    (ApprovalMode.MANUAL.value, "Manual", "Every tool call that requires approval shows a prompt."),
    (ApprovalMode.AUTO.value, "Auto", "An LLM judge evaluates calls; only flagged ones prompt."),
    (ApprovalMode.BYPASS.value, "Bypass", "All tool calls are auto-approved."),
)

# What this server dispatches and pushes beyond the ACP spec, declared in
# ``initialize`` so a client can branch on the running build instead of on
# error codes. ``tests/app/acp/test_server_capabilities.py`` pins both lists
# to the code itself: a method the dispatcher answers without being declared,
# or a declaration nothing implements, fails there.
ACP_EXTENSION_METHODS: tuple[str, ...] = (
    "session/delete",
    "chrys/session_runtime",
    "chrys/plugins",
    "session/inject",
    "session/mutations",
    "session/diff",
    "session/rollback",
    "session/preview_rollback",
    "session/commit_rollback",
    "sub_agent/retry",
    "sub_agent/abort",
    "session/skip_sleep",
    "session/switch_agent",
    "settings/reload",
    "settings/options",
    "session/set_config_option",
    "session/set_workspace",
    "session/history",
    "workflows/list",
    "workflows/run",
    "workflows/cancel",
    "session/turns",
    "session/retry",
    "profiles/agents/list",
    "profiles/agents/read",
    "profiles/agents/write",
    "profiles/agents/delete",
    "profiles/agents/reset",
    "profiles/models/list",
    "profiles/models/read",
    "profiles/models/write",
    "profiles/models/delete",
    "providers/models/list",
    "mcp/test",
    "mcp/list",
    "skills/list",
)

ACP_EXTENSION_NOTIFICATIONS: tuple[str, ...] = (
    "chrys/approval_reviewed",
    "chrys/sandbox_denied",
    "chrys/agent_load_started",
    "chrys/agent_load_progress",
    "chrys/agent_load_finished",
    "chrys/agent_load_failed",
    "chrys/runtime_update",
    "chrys/rollback_result",
    "chrys/session_restored",
    "chrys/profile_switched",
    "chrys/workspace_updated",
    "chrys/workflow_event",
    "chrys/input_withdrawn",
    "chrys/turn_started",
    "chrys/user_messages_dropped",
    "chrys/retry_attempt",
    "chrys/messages_retracted",
    "chrys/user_inject_result",
    "chrys/usage_update",
    "chrys/warning",
    "chrys/error",
    "chrys/compaction_started",
    "chrys/compaction_finished",
    "chrys/tool_compacted",
    "chrys/context_compressed",
    "chrys/context_pressure",
    "chrys/context_update",
    "chrys/sub_agent_invocation_start",
    "chrys/sub_agent_tool_call_start",
    "chrys/sub_agent_tool_call_result",
    "chrys/sub_agent_progress",
    "chrys/sub_agent_retry_attempt",
    "chrys/sub_agent_compaction_started",
    "chrys/sub_agent_compaction_finished",
    "chrys/sub_agent_compaction_committed",
    "chrys/sub_agent_paused",
    "chrys/sub_agent_resumed",
    "chrys/sub_agent_settled",
    "chrys/sub_agent_aborted",
    "chrys/sub_agent_cascade_aborted",
)

# The version of the Chrys extension surface itself. It changes when the
# meaning of a declared method or notification changes incompatibly, not when
# one is added — a client gates on presence per name.
# 2: a failed subagent pauses only for a client that declares
#    ``subAgentPause`` in its handshake (see _declares_sub_agent_pause).
ACP_EXTENSION_API_VERSION = 2

# Upper bound for restoring a main-agent tool card to ``in_progress`` after
# permission is allowed, matching the 5-second bound on terminal card updates
# so a slow client never stalls ``ApprovalResponse`` delivery.
_RESUME_TOOL_CARD_TIMEOUT_SECONDS = 5.0


# Subagent tool-result metadata keys whose values carry whole file contents.
_FILE_SNAPSHOT_KEY = "file_snapshot"
_SHELL_FILE_SNAPSHOTS_KEY = "shell_file_snapshots"
_SHELL_FILE_SNAPSHOTS_OMITTED_KEY = "shell_file_snapshots_omitted"
# A broad command (a checkout, a formatter run) can change thousands of files,
# while a client bounds what one notification may hold: iCode's own ACP client
# ends the transport past 4,096 entries in one list. The byte bound keeps the
# summaries small whatever the paths hold: an undecodable byte is seven bytes
# once escaped.
_MAX_SHELL_SNAPSHOT_SUMMARIES = 100
_MAX_SHELL_SNAPSHOT_SUMMARY_BYTES = 256 * 1024


def _sub_agent_result_metadata(metadata: Mapping[str, Any]) -> dict[str, JsonValue]:
    """Project a subagent tool result's metadata for the ACP wire.

    File contents stay in-process: both sides of every edited file would ride
    every result to every client. The operation, hashes and skip reasons still
    say what changed, and ``session/diff`` serves the text. Shell-changed files are a
    list, not an object keyed by path: the sent path is display text, and two
    paths can read the same.
    """
    projected = {
        key: value for key, value in metadata.items() if key not in {_FILE_SNAPSHOT_KEY, _SHELL_FILE_SNAPSHOTS_KEY}
    }
    shell_snapshots = metadata.get(_SHELL_FILE_SNAPSHOTS_KEY)
    if isinstance(shell_snapshots, Mapping) and shell_snapshots:
        entries = [
            (path, snapshot)
            for path, snapshot in shell_snapshots.items()
            if isinstance(path, str) and isinstance(snapshot, FileMutationTextSnapshot)
        ]
        summaries: list[JsonValue] = []
        # The list as the SDK writes it, every non-ASCII character escaped:
        # each entry adds its JSON and one byte (the opening bracket or its
        # comma), and the closing bracket is the one byte counted up front.
        size = 1
        for path, snapshot in entries[:_MAX_SHELL_SNAPSHOT_SUMMARIES]:
            summary = _shell_snapshot_summary(path, snapshot)
            size += len(json.dumps(summary, separators=(",", ":"))) + 1
            if size > _MAX_SHELL_SNAPSHOT_SUMMARY_BYTES:
                break
            summaries.append(summary)
        projected[_SHELL_FILE_SNAPSHOTS_KEY] = summaries
        if len(entries) > len(summaries):
            projected[_SHELL_FILE_SNAPSHOTS_OMITTED_KEY] = len(entries) - len(summaries)
    return to_json_object(projected)


def _shell_snapshot_summary(path: str, snapshot: FileMutationTextSnapshot) -> dict[str, JsonValue]:
    return to_json_object(
        {
            "path": path,
            "operation": snapshot.operation,
            "bytes_changed": snapshot.bytes_changed,
            "source": snapshot.source,
            "before_hash": snapshot.before_hash,
            "after_hash": snapshot.after_hash,
            "before_skip": snapshot.before_skip,
            "after_skip": snapshot.after_skip,
            "before_missing": snapshot.before_missing,
            "after_missing": snapshot.after_missing,
            "provenance": snapshot.provenance,
            "contested": snapshot.contested,
            "last_changed_at": snapshot.last_changed_at,
        }
    )


def _workflow_progress(
    session_id: str, event: WorkflowRunAccepted | WorkflowNodeStateChanged | WorkflowLoopIteration | WorkflowRunNotice
) -> dict[str, Any]:
    """Route the workflow under the ACP session without sending its source or node prose."""
    payload: dict[str, Any] = {"sessionId": session_id, "workflowSessionId": event.session_id, "runId": event.run_id}
    if isinstance(event, WorkflowRunAccepted):
        return {**payload, "kind": "accepted"}
    payload.update(seq=event.seq, activationId=event.activation_id, attempt=event.attempt)
    if isinstance(event, WorkflowNodeStateChanged):
        payload.update(kind="node", nodeId=event.node_id, state=event.state, iteration=event.iteration)
        if event.invocation_id:
            payload["invocationId"] = event.invocation_id
    elif isinstance(event, WorkflowLoopIteration):
        payload.update(kind="loop", loopId=event.loop_id, iteration=event.iteration, verdict=event.verdict)
    else:
        payload.update(kind="notice", nodeId=event.node_id, code=event.code, message=event.message)
    return payload


def _request_input_question_payload(question: AskUserQuestion) -> dict[str, object]:
    return {
        "question": question.question,
        "header": question.header,
        "options": [{"label": option.label, "description": option.description} for option in question.options],
        "multiSelect": question.multi_select,
    }


@dataclass
class _TurnExecution:
    """What one ``_run_turn`` call produced, before it becomes a response.

    ``turn_id`` is the first ``TurnStarted`` the stream carried — the identity
    of the turn this request ran, or ``None`` when the run was refused before
    any turn opened.
    """

    outcome: TurnOutcome | None
    usage_payload: dict[str, int] | None
    turn_usage: dict[str, int] | None
    turn_id: str | None
    turn_number: int | None

    def response_meta(self) -> dict[str, Any]:
        """The ``chrys`` object an ACP response carries about this turn."""
        meta: dict[str, Any] = {}
        if self.turn_id is not None:
            meta["turnId"] = self.turn_id
        if self.turn_number is not None:
            meta["turnNumber"] = self.turn_number
        if self.usage_payload is not None:
            meta["sessionUsage"] = self.usage_payload
        return meta


def _turn_failed(turn: _TurnExecution, error: Error) -> RequestError:
    """The error a prompt or retry answers when its turn failed, with the turn's own figures."""
    # An explicit null distinguishes a host rejection from an opaque RPC failure.
    return turn_failed(
        error,
        {"usage": turn.turn_usage, "sessionUsage": turn.usage_payload, "turnId": turn.turn_id, **turn.response_meta()},
    )


def _refusal_meta(turn: _TurnExecution, error: Error) -> dict[str, Any]:
    """The ``chrys`` object of a ``refusal`` response: the turn's metadata, then why the input was refused."""
    return {**turn.response_meta(), "code": error.code, "message": error.message}


class _CancelledBeforeTurn(Exception):
    """The prompt was cancelled while it was prepared, so no turn starts."""


logger = logging.getLogger(__name__)


class ChrysAcpServer:
    """ACP request handlers backed by ``ChrysSessionHost``."""

    def __init__(
        self,
        manager: AcpSessionManager,
        *,
        initial_vision: bool,
        permission_timeout_seconds: float = DEFAULT_APPROVAL_TIMEOUT_SECONDS,
        startup_warnings: tuple[Warning, ...] = (),
        on_session_opened: Callable[[], None] | None = None,
    ) -> None:
        if not isfinite(permission_timeout_seconds) or permission_timeout_seconds < 0:
            raise ValueError("permission_timeout_seconds must be finite and non-negative.")
        self._manager = manager
        manager.release_waits = self._release_session_waits
        manager.clear_cancellation_state = self._clear_cancellation_state
        self._on_session_opened = on_session_opened
        self._startup_warnings = startup_warnings
        self._initial_vision = initial_vision
        self._permission_timeout_seconds = permission_timeout_seconds
        self._client: Client | None = None
        self._input_unsupported = False
        self._plugin_previews: dict[str, dict[str, Preview]] = {}
        self._pending_input_cancels: dict[tuple[str, str], asyncio.Future[None]] = {}
        self._pending_permission_cancels: dict[tuple[str, str], asyncio.Future[None]] = {}
        self._pending_permission_tasks: dict[tuple[str, str], asyncio.Task[acp_schema.RequestPermissionResponse]] = {}
        self._session_pending_approvals: dict[str, dict[str, ApprovalRequest]] = {}
        self._mode_result = False
        self._legacy_chrys_permission_client = False
        self._input_cancel_tombstones: set[tuple[str, str]] = set()
        self._permission_cancel_tombstones: set[tuple[str, str]] = set()
        # One ``Warning`` object can reach the client from two senders at once:
        # a reload's collected batch and the prompt stream it overlaps.
        # Identity, not text: distinct failures may read identically. Entries
        # vanish with the event itself, so a live warning is never forgotten.
        self._sent_warnings: dict[int, weakref.ref[Warning]] = {}

    def _session_opened(self, session: ManagedSession) -> None:
        """Schedule cleanup once, only after a response and an active session exist."""
        if self._manager.get(session.session_id) is not session:
            raise AcpSessionError(f"ACP session is not active: {session.session_id}")
        callback, self._on_session_opened = self._on_session_opened, None
        if callback is not None:
            try:
                callback()
            except Exception:
                logger.warning("Could not schedule idle mutation cleanup", exc_info=True)

    def on_connect(self, conn: Client) -> None:
        """Capture the ACP client connection used for server-to-client requests."""
        self._plugin_previews.clear()
        self._client = conn
        self._input_unsupported = False

    async def initialize(
        self,
        protocol_version: int,
        client_capabilities: acp_schema.ClientCapabilities | None = None,
        client_info: acp_schema.Implementation | None = None,
        **kwargs: Any,
    ) -> acp_schema.InitializeResponse:
        """Return Chrys ACP capabilities."""
        _ = kwargs
        chrys_meta = (client_capabilities.field_meta or {}).get("chrys") if client_capabilities is not None else None
        self._mode_result = isinstance(chrys_meta, dict) and chrys_meta.get("modeResult") is True
        self._legacy_chrys_permission_client = (
            client_info is not None
            and client_info.name == "chrys"
            and (not isinstance(chrys_meta, dict) or chrys_meta.get("humanOnlyPermission") is not True)
        )
        # Only a client that answers a paused subagent's sub_agent/retry or
        # sub_agent/abort may be left waiting on one; any other would wait forever.
        self._manager.pause_failed_sub_agents = _declares_sub_agent_pause(client_capabilities)
        if self._client is not None:
            startup_warnings, self._startup_warnings = self._startup_warnings, ()
            for warning in startup_warnings:
                with contextlib.suppress(Exception):
                    await self._send_warning(None, warning)
        return acp_schema.InitializeResponse(
            protocolVersion=min(protocol_version, PROTOCOL_VERSION),
            agentInfo=acp_schema.Implementation(name=APP_DISPLAY_NAME, version=__version__),
            agentCapabilities=acp_schema.AgentCapabilities(
                # Keep this explicit until the ACP SDK replaces its invalid
                # bare-dict auth default; the TUI normalizes omitted remote
                # values in panels/acp.py::_handshake_payload.
                auth=None,
                loadSession=True,
                promptCapabilities=acp_schema.PromptCapabilities(
                    embeddedContext=True,
                    image=self._initial_vision,
                    audio=False,
                ),
                mcpCapabilities=acp_schema.McpCapabilities(http=True, sse=False),
                sessionCapabilities=acp_schema.SessionCapabilities(
                    close=acp_schema.SessionCloseCapabilities(),
                    list=acp_schema.SessionListCapabilities(),
                    additionalDirectories=acp_schema.SessionAdditionalDirectoriesCapabilities(),
                ),
                field_meta=with_chrys_metadata(
                    None,
                    {
                        "apiVersion": ACP_EXTENSION_API_VERSION,
                        "diffMetadata": True,
                        **({"modeResult": True} if self._mode_result else {}),
                        "methods": list(ACP_EXTENSION_METHODS),
                        "notifications": list(ACP_EXTENSION_NOTIFICATIONS),
                        # File-access sandbox of this server process; refusals reach
                        # the client as the refused calls' results and as
                        # ``chrys/sandbox_denied``.
                        "sandbox": sandbox_status_report(),
                        "plugins": {"version": 1, "method": "chrys/plugins", "test": True},
                    },
                ),
            ),
        )

    async def _watch_session_titles(self, session: ManagedSession) -> None:
        """Forward ``SessionTitleUpdated`` as ``session_info_update`` for a session's lifetime.

        Title generation is a post-turn side call, so its event lands after
        the prompt's event stream has already closed — only a long-lived
        observation can deliver it live. The session closes it after the title updater.
        """
        session_id = session.session_id

        async def _on_title_updated(event: SessionTitleUpdated) -> None:
            if event.session_id != session_id or self._client is None:
                return
            with contextlib.suppress(Exception):
                await self._client.session_update(
                    session_id=session_id,
                    update=session_title_info_update(event),
                )

        await session.events.observe(EventSubscription(SessionTitleUpdated, _on_title_updated))

    async def _watch_approval_mode(self, session: ManagedSession) -> None:
        """One delivery path, whether or not a prompt stream is also open."""

        async def deliver(event: ApprovalModeUpdated) -> None:
            if self._client is None or session.closing:
                return
            # A newer change can already be live while its notification is
            # still waiting on another listener. Each warning stays with its event.
            mode = session.host.approval_mode.value
            await self._client.session_update(
                session_id=session.session_id,
                update=acp_schema.CurrentModeUpdate(sessionUpdate="current_mode_update", currentModeId=mode),
            )
            if event.prejudge_warning is not None:
                await self._send_warning(session.session_id, event.prejudge_warning)

        async def on_mode(event: ApprovalModeUpdated) -> None:
            if event.session_id != session.session_id or session.closing:
                return
            # Preserve inline backpressure, but let close interrupt a stalled
            # transport before it waits for this command's mutation lock.
            # Enqueue the update before a concurrent close can preempt delivery.
            delivery = asyncio.create_task(deliver(event), eager_start=True)
            session.mode_deliveries.add(delivery)
            try:
                await delivery
            except asyncio.CancelledError:
                owner = asyncio.current_task()
                if not session.closing or (owner is not None and owner.cancelling()):
                    raise
            finally:
                session.mode_deliveries.discard(delivery)

        await session.events.observe(EventSubscription(ApprovalModeUpdated, on_mode))

    async def _watch_nested_wait_cancellations(self, session: ManagedSession) -> None:
        """Subscribe out of band so serialized prompt delivery cannot hide cancellation."""
        session_id = session.session_id

        async def _on_approval_cancelled(event: ApprovalCancelled) -> None:
            if not session.owns_event(event.session_id):
                return
            if (active_pending := self._session_pending_approvals.get(session_id)) is not None:
                active_pending.pop(event.request_id, None)
            self._deliver_or_record_cancellation(
                self._pending_permission_cancels,
                self._permission_cancel_tombstones,
                (session_id, event.request_id),
            )

        async def _on_ask_user_cleared(event: AskUserTimedOut) -> None:
            if not session.owns_event(event.session_id):
                return
            self._deliver_or_record_cancellation(
                self._pending_input_cancels,
                self._input_cancel_tombstones,
                (session_id, event.request_id),
            )

        await session.events.observe(
            EventSubscription(ApprovalCancelled, _on_approval_cancelled),
            EventSubscription(AskUserTimedOut, _on_ask_user_cleared),
        )
        # Hook confirmations travel the same way: out of band, for every entry alike. The session owns
        # them before they subscribe, so every way it closes (a failed setup's included) closes them.
        confirmations = AcpSessionHookConfirmations(
            session_id, session.new_observer(), self._client_or_error, owns_event=session.owns_event
        )
        session.hook_confirmations = confirmations
        await confirmations.subscribe()

    async def new_session(
        self,
        cwd: str | None = None,
        additional_directories: list[str] | None = None,
        mcp_servers: list[acp_schema.HttpMcpServer | acp_schema.SseMcpServer | acp_schema.McpServerStdio] | None = None,
        **kwargs: Any,
    ) -> acp_schema.NewSessionResponse:
        """Create a new Chrys session."""
        _ = kwargs
        # Session creation runs outside any prompt turn, so the settings
        # warnings its load produced — a denied working directory key, say — have no
        # forwarder; collect and send them once the session exists.
        warnings: list[Warning] = []
        try:
            session = await self._manager.new_session(
                cwd=cwd,
                additional_directories=additional_directories,
                mcp_servers=mcp_servers,
                warnings=warnings,
            )
        except Exception as exc:
            raise _request_error(exc) from exc
        # The session is in the active map from here on, but its id has not
        # reached the caller yet: any failure below — the sends losing the
        # client, or this task being cancelled — would strand a session
        # nobody can ever address, so the just-created session is closed
        # before the failure propagates.
        try:
            await self._watch_session_titles(session)
            await self._watch_approval_mode(session)
            await self._watch_nested_wait_cancellations(session)
            for warning in warnings:
                await self._send_warning(session.session_id, warning)
            await self._send_runtime_update(session.session_id)
            await self._send_plan_update(session.session_id)
            await self._send_workspace_commands(session.session_id)
            response = acp_schema.NewSessionResponse(
                sessionId=session.session_id,
                modes=self._session_mode_state(session.session_id),
                models=self._session_model_state(session.session_id),
            )
            self._session_opened(session)
            return response
        except BaseException:
            with contextlib.suppress(Exception):
                await self._manager.close(session.session_id)
            raise

    async def load_session(
        self,
        session_id: str,
        cwd: str | None = None,
        additional_directories: list[str] | None = None,
        mcp_servers: list[acp_schema.HttpMcpServer | acp_schema.SseMcpServer | acp_schema.McpServerStdio] | None = None,
        **kwargs: Any,
    ) -> acp_schema.LoadSessionResponse:
        """Load a saved Chrys session."""
        _ = kwargs
        # Same gap as ``new_session``: the load happens outside any prompt
        # turn, so its settings warnings are only delivered if collected here.
        warnings: list[Warning] = []
        try:
            result = await self._manager.load_session(
                cwd=cwd,
                session_id=session_id,
                additional_directories=additional_directories,
                mcp_servers=mcp_servers,
                warnings=warnings,
            )
        except Exception as exc:
            if self._client is not None:
                for warning in warnings:
                    with contextlib.suppress(Exception):
                        await self._send_warning(warning.session_id or session_id, warning)
            raise _request_error(exc) from exc
        session = result.session

        def check_active() -> None:
            if self._manager.get(session.session_id) is not session:
                raise AcpSessionError(f"ACP session is not active: {session.session_id}")

        async def finish_load() -> acp_schema.LoadSessionResponse:
            check_active()
            if not result.reused_existing:
                await self._watch_session_titles(session)
                check_active()
                await self._watch_approval_mode(session)
                check_active()
                await self._watch_nested_wait_cancellations(session)
            replay_meta: dict[str, Any] = {}
            if self._client is not None:
                for warning in warnings:
                    check_active()
                    await self._send_warning(session.session_id, warning)
                check_active()
                previous_answers = session.answer_message_ids
                await self._send_session_restored(session.session_id)
                check_active()
                answer_message_ids = await replay_session_history(
                    self._client,
                    self._manager.state_store,
                    session.session_id,
                    prefer_recovery=result.recovered_from_sidecar,
                    transcript=result.transcript,
                    replay_meta=replay_meta,
                    tool_kind_resolver=session.host.engine.tool_kind_for_name,
                    check_active=check_active,
                )
                check_active()
                if session.answer_message_ids is previous_answers:
                    session.answer_message_ids = answer_message_ids
                await self._send_runtime_update(session.session_id)
                check_active()
                await self._send_plan_update(session.session_id)
                check_active()
                await self._send_workspace_commands(session.session_id)
            check_active()
            response = acp_schema.LoadSessionResponse(
                field_meta=with_chrys_metadata(None, replay_meta) if replay_meta else None,
                modes=self._session_mode_state(session.session_id),
                models=self._session_model_state(session.session_id),
            )
            self._session_opened(session)
            return response

        try:
            # Enter before the first await on the published cold host: its
            # accepted checkpoint must still be current when replay starts.
            async with session.replaying_history():
                return await finish_load()
        except BaseException as exc:
            if not result.reused_existing:
                with contextlib.suppress(Exception):
                    await self._manager.close(session.session_id, expected=session)
            if isinstance(exc, Exception):
                raise _request_error(exc) from exc
            raise

    async def list_sessions(
        self,
        additional_directories: list[str] | None = None,
        cursor: str | None = None,
        cwd: str | None = None,
        **kwargs: Any,
    ) -> acp_schema.ListSessionsResponse:
        """List saved sessions for this workspace cwd."""
        _ = kwargs
        try:
            sessions, next_cursor = await self._manager.list_sessions(
                cwd=cwd, cursor=cursor, additional_directories=additional_directories
            )
        except Exception as exc:
            raise _request_error(exc) from exc
        return acp_schema.ListSessionsResponse(sessions=sessions, nextCursor=next_cursor)

    async def prompt(
        self,
        prompt: list[ContentBlock],
        session_id: str,
        message_id: str | None = None,
        **kwargs: Any,
    ) -> acp_schema.PromptResponse:
        """Run one ACP prompt turn."""
        _ = kwargs
        if self._client is None:
            raise internal_error({"details": "ACP client connection is not ready."})
        user_message_id = _validated_message_id(message_id)
        if len(prompt) == 1 and isinstance(prompt[0], acp_schema.TextContentBlock):
            command = parse_workspace_command(prompt[0].text)
            if command is not None:
                return await self._run_workspace_command(session_id, command)

        async def start(session: ManagedSession, observe: TurnObserver) -> TurnOutcome:
            cancels = session.cancels_requested
            convert = functools.partial(
                convert_prompt_blocks,
                prompt,
                vision_enabled=session.host.vision_enabled,
                max_image_bytes=session.host.image_send_limit_bytes,
            )
            if any(isinstance(block, acp_schema.ImageContentBlock) for block in prompt):
                # Compressing a large image takes a while: off the event loop.
                converted = await asyncio.to_thread(convert)
                # A close or delete may have begun meanwhile.
                if self._manager.get(session_id) is not session:
                    raise AcpSessionError(f"ACP session is not active: {session_id}")
            else:
                converted = convert()
            if session.cancels_requested != cancels:
                # The host drops a cancel sent before it takes a turn, as one sent
                # while the images were prepared: the prompt starts none. It takes
                # the turn without awaiting first, so a later cancel reaches it.
                raise _CancelledBeforeTurn
            message = replace(converted.message, client_message_id=user_message_id)
            return await session.host.turns.prompt(message, on_event=observe)

        turn = await self._run_turn(session_id, start)
        if isinstance(turn.outcome, EndTurn):
            return acp_schema.PromptResponse(
                stopReason="end_turn",
                userMessageId=user_message_id,
                usage=acp_schema.Usage.model_validate(turn.turn_usage),
                field_meta=with_chrys_metadata(None, turn.response_meta()),
            )
        if isinstance(turn.outcome, Refused):
            return acp_schema.PromptResponse(
                stopReason="refusal",
                userMessageId=user_message_id,
                usage=acp_schema.Usage.model_validate(turn.turn_usage),
                field_meta=with_chrys_metadata(None, _refusal_meta(turn, turn.outcome.error)),
            )
        if isinstance(turn.outcome, Cancelled):
            return acp_schema.PromptResponse(
                stopReason="cancelled",
                userMessageId=user_message_id,
                usage=acp_schema.Usage.model_validate(turn.turn_usage),
                field_meta=with_chrys_metadata(None, turn.response_meta()),
            )
        if isinstance(turn.outcome, Errored):
            raise _turn_failed(turn, turn.outcome.error)
        raise internal_error(
            {
                "details": f"{APP_DISPLAY_NAME} turn ended without an outcome.",
                "usage": turn.turn_usage,
                "sessionUsage": turn.usage_payload,
                **turn.response_meta(),
            }
        )

    async def _run_workspace_command(
        self, session_id: str, command: WorkspaceCommand | WorkspaceCommandReply
    ) -> acp_schema.PromptResponse:
        try:
            session = self._manager.get(session_id)
            if session.host.engine.execution_busy() or not session.reserve_turn():
                reply = WorkspaceCommandReply((COMMAND_UNAVAILABLE_RUNNING.bind(name=WORKSPACE),), error=True)
                return await self._send_workspace_reply(session_id, reply)
            # A Stop sent while the command waits for the session's locks drops it, as for a prompt.
            cancels = session.cancels_requested
            try:
                async with self._manager.workspace_command_session(session):
                    if session.cancels_requested != cancels:
                        return acp_schema.PromptResponse(stopReason="cancelled")
                    if isinstance(command, WorkspaceCommandReply):
                        return await self._send_workspace_reply(session_id, command)
                    warnings: list[Warning] = []
                    try:
                        result = await self._manager.run_workspace_command_locked(
                            session, command, warnings=warnings, cancels=cancels
                        )
                    finally:
                        for warning in warnings:
                            with contextlib.suppress(Exception):
                                await self._send_warning(session_id, warning)
                    if result is None:
                        return acp_schema.PromptResponse(stopReason="cancelled")
                    reply, updated = result
                    if updated is not None:
                        await self._handle_chrys_extension_event(session_id, updated)
                        await self._send_runtime_update(session)
                    return await self._send_workspace_reply(session_id, reply)
            finally:
                session.release_turn()
        except Exception as exc:
            raise _request_error(exc) from exc

    async def _send_workspace_reply(self, session_id: str, reply: WorkspaceCommandReply) -> acp_schema.PromptResponse:
        rendered = [_workspace_markdown(message) for message in reply.messages]
        paragraphs = rendered[reply.list_count :]
        if reply.diagnostic is not None:
            diagnostic = reply.diagnostic
            message = (
                format_message(diagnostic.display_message)
                if diagnostic.display_message is not None
                else diagnostic.message
            )
            hint = format_message(diagnostic.display_hint) if diagnostic.display_hint is not None else None
            paragraphs.append(with_display_hint(message, hint))
        if reply.list_count:
            paragraphs.insert(0, "\n".join(f"- {row}" for row in rendered[: reply.list_count]))
        text = "\n\n".join(paragraphs)
        await self._client_or_error().session_update(
            session_id=session_id,
            update=acp_schema.AgentMessageChunk(
                sessionUpdate="agent_message_chunk",
                content=acp_schema.TextContentBlock(type="text", text=text),
                messageId=str(uuid.uuid4()),
            ),
        )
        return acp_schema.PromptResponse(stopReason="end_turn")

    async def retry(
        self,
        session_id: str,
        text: str | None = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        """Retry the last failed or interrupted turn of a session.

        A turn that is still running cannot be retried: the client cancels it
        first, then retries. The payload names the turn that was resumed — the
        same ``turnId`` the original prompt reported — and a retry opens no new
        user message, so it carries no ``userMessageId``.
        """
        _ = kwargs
        if self._client is None:
            raise internal_error({"details": "ACP client connection is not ready."})

        # A turn in flight owns the eligibility: refuse a retry that arrives
        # while one is running instead of queueing it behind the turn, where it
        # would start a paid pass minutes later, after the client gave up.
        try:
            session = self._manager.get(session_id)
        except Exception as exc:
            raise _request_error(exc) from exc
        if session.turns_reserved:
            raise invalid_params({"details": f"Session {session_id} is running a turn; cancel it before retrying."})

        def start(session: ManagedSession, observe: TurnObserver) -> Awaitable[TurnOutcome]:
            return session.host.turns.retry(text, on_event=observe)

        turn = await self._run_turn(session_id, start)
        if turn.outcome is None:
            # Same rule as a prompt: a run that produced no outcome did not
            # complete, so it is not reported as a turn that ended normally.
            raise internal_error(
                {
                    "details": f"{APP_DISPLAY_NAME} retry ended without an outcome.",
                    "usage": turn.turn_usage,
                    "sessionUsage": turn.usage_payload,
                    **turn.response_meta(),
                }
            )
        if isinstance(turn.outcome, Errored):
            raise _turn_failed(turn, turn.outcome.error)
        if isinstance(turn.outcome, Refused):
            return {
                "stopReason": "refusal",
                "usage": turn.turn_usage,
                "_meta": with_chrys_metadata(None, _refusal_meta(turn, turn.outcome.error)),
            }
        payload: dict[str, Any] = {
            "stopReason": "cancelled" if isinstance(turn.outcome, Cancelled) else "end_turn",
            "usage": turn.turn_usage,
            "_meta": with_chrys_metadata(None, turn.response_meta()),
        }
        return payload

    @contextlib.asynccontextmanager
    async def _execution_slot(
        self, session_id: str, pending: dict[str, ApprovalRequest], waits: set[asyncio.Task[None]]
    ) -> AsyncGenerator[tuple[ManagedSession, bool]]:
        """Reserve before waiting. Close interrupts any questions before joining this lock."""
        session = self._manager.get(session_id)
        if not session.reserve_turn():
            raise AcpSessionError(f"Session {session_id} is running a turn.")
        cancels = session.cancels_requested
        try:
            async with session.prompt_lock:
                if self._manager.get(session_id) is not session:
                    raise AcpSessionError(f"ACP session is not active: {session_id}")
                self._session_pending_approvals[session_id] = pending
                try:
                    yield session, session.cancels_requested != cancels
                finally:
                    try:
                        if waits:
                            self._cancel_interaction_waits(session_id)
                            await finish_close(asyncio.gather(*waits, return_exceptions=True))
                    finally:
                        self._session_pending_approvals.pop(session_id, None)
                        self._drop_session_tombstones(session_id)
        finally:
            session.release_turn()

    async def _run_turn(
        self,
        session_id: str,
        start: Callable[[ManagedSession, TurnObserver], Awaitable[TurnOutcome]],
    ) -> _TurnExecution:
        """Execute one turn for *session_id* and report what it produced.

        The reservation, the lock, the usage accounting, the event consumers
        and the error mapping live here so a caller that only differs in the
        turn it starts — a fresh prompt today, a retry — shares them. Nothing
        about the request's shape reaches the engine: *start* is called under
        the lock, once the session is known to still be the active one, and it
        returns the operation that delivers updates and settles this request.

        The reservation comes first and is never waited for: a caller that
        finds a turn in flight fails the request instead of queueing behind it.
        The lock alone cannot say that — it reads False in the window between a
        release and the next waiter's acquisition, and that waiter's turn then
        runs *after* this caller's, the other way round.
        """
        bridge = AcpEventBridge()
        pending_approvals: dict[str, ApprovalRequest] = {}
        waits: set[asyncio.Task[None]] = set()
        outcome: TurnOutcome | None = None
        usage_payload: dict[str, int] | None = None
        baseline_usage: dict[str, int] | None = None
        execution_started = False
        turn_id: str | None = None
        turn_number: int | None = None

        async def observe(event: Event) -> None:
            nonlocal turn_id, turn_number
            if isinstance(event, TurnStarted) and turn_id is None:
                turn_id, turn_number = event.turn_id, event.turn_number
                if not event.is_retry:
                    # A new turn: a bare retry never drops an earlier turn's answer.
                    session.answer_message_ids = {}
            await self._handle_event(session_id, event, bridge, pending_approvals, waits)
            if isinstance(event, InvocationAnswerWithdrawn) and event.origin.kind == "turn":
                await self._retract_answer(session_id, session, bridge, turn_id, event.segment_ids)

        try:
            async with self._execution_slot(session_id, pending_approvals, waits) as (session, cancelled):
                try:
                    # Cumulative usage before the turn: the response reports the
                    # turn's own spend, and only this snapshot says where it began.
                    baseline_usage = self._cumulative_usage(session_id)
                    execution_started = True
                    try:
                        if cancelled:
                            raise _CancelledBeforeTurn
                        outcome = await start(session, observe)
                    except RetryUnavailable as exc:
                        execution_started = False
                        raise invalid_params(
                            {"details": f"Session {session_id} has no turn that can be retried.", "turnId": None}
                        ) from exc
                    except _CancelledBeforeTurn:
                        outcome = Cancelled(reason="Cancelled before the turn started.")
                    else:
                        if isinstance(outcome, Refused):
                            await self._show_refusal(session_id, outcome.error)
                finally:
                    if turn_id is not None:
                        # What a later bare retry may withdraw: the answer segments this turn sent.
                        for segment, message_id in bridge.answer_message_ids.items():
                            session.answer_message_ids[segment] = (
                                *session.answer_message_ids.get(segment, ()),
                                message_id,
                            )
                    # This snapshot stays under prompt_lock: a queued turn must
                    # not mutate cumulative session usage before this response
                    # (or error) captures the completed turn's total.
                    if execution_started:
                        usage_payload = _prompt_usage_payload(
                            session.host.engine.usage_publisher.make_usage_event(session_id=session_id)
                        )
        except AcpContentError as exc:
            raise invalid_params({"details": str(exc)}) from exc
        except Exception as exc:
            raise _request_error(
                exc,
                usage=_turn_usage(baseline_usage, usage_payload),
                session_usage=usage_payload,
                turn_id=turn_id,
                turn_number=turn_number,
            ) from exc
        return _TurnExecution(
            outcome=outcome,
            usage_payload=usage_payload,
            turn_usage=_turn_usage(baseline_usage, usage_payload),
            turn_id=turn_id,
            turn_number=turn_number,
        )

    async def _show_refusal(self, session_id: str, error: Error) -> None:
        """Tell the client why its input was refused, before the request answers ``refusal``.

        A stop reason alone says nothing a client shows, so the reason goes out as one
        message of its own. It is the ACP frontend's notice, never model output: no
        ``InvocationContent*`` event carries it, so the session's history never holds it,
        ``session/load`` never replays it and no retry withdraws it. Sent while the request
        still holds the session, so nothing a later prompt sends comes first.
        """
        chunk = acp_schema.AgentMessageChunk(
            sessionUpdate="agent_message_chunk",
            content=acp_schema.TextContentBlock(type="text", text=f"Input rejected: {error.message}"),
            messageId=str(uuid.uuid4()),
        )
        chunk.field_meta = with_chrys_metadata(
            chunk.field_meta, {"code": error.code, "refusedInput": error.refused_input}
        )
        await self._client_or_error().session_update(session_id=session_id, update=chunk)

    def _cumulative_usage(self, session_id: str) -> dict[str, int]:
        return _prompt_usage_payload(
            self._manager.get(session_id).host.engine.usage_publisher.make_usage_event(session_id=session_id)
        )

    async def cancel(self, session_id: str, **kwargs: Any) -> None:
        """Cancel the active prompt for a session."""
        _ = kwargs
        try:
            await self._manager.cancel(session_id)
        except AcpSessionError:
            pass
        finally:
            # Interrupt the engine first. A rejected approval is not turn
            # terminating, so releasing the bridge wait before interruption
            # could feed one extra doomed model call.
            self._cancel_pending_waits(session_id)

    async def close_session(self, session_id: str, **kwargs: Any) -> acp_schema.CloseSessionResponse:
        """Close an active ACP session."""
        _ = kwargs
        try:
            await self._manager.close(session_id)
        except Exception as exc:
            raise _request_error(exc) from exc
        return acp_schema.CloseSessionResponse()

    async def set_session_mode(self, mode_id: str, session_id: str, **kwargs: Any) -> acp_schema.SetSessionModeResponse:
        """Set the session approval mode (standard ACP session mode)."""
        _ = kwargs
        if mode_id not in ApprovalMode:
            raise invalid_params({"details": "mode_id must be manual, auto, or bypass."})
        try:
            receipt = await self._manager.set_approval_mode(session_id, mode_id)
        except Exception as exc:
            raise _request_error(exc) from exc
        if not self._mode_result:
            return acp_schema.SetSessionModeResponse()
        return acp_schema.SetSessionModeResponse(
            field_meta=with_chrys_metadata(
                None,
                {
                    "modeResult": {
                        "mode": receipt.mode,
                        "revision": receipt.revision,
                        "warningCodes": list(receipt.warning_codes),
                    }
                },
            )
        )

    async def set_session_model(
        self, model_id: str, session_id: str, **kwargs: Any
    ) -> acp_schema.SetSessionModelResponse:
        """Switch the session model (standard ACP), preserving the saved default."""
        _ = kwargs
        try:
            await self._manager.set_model_profile(session_id, model_id)
        except Exception as exc:
            raise _request_error(exc) from exc
        await self._send_runtime_update(session_id)
        return acp_schema.SetSessionModelResponse()

    async def delete_session(
        self,
        session_id: str,
        cwd: str | None = None,
        additional_directories: list[str] | None = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        """Delete a saved Chrys session scoped to the requested workspace."""
        _ = kwargs
        self._reject_additional_directories(additional_directories)
        try:
            await self._manager.delete_session(cwd=cwd, session_id=session_id)
        except Exception as exc:
            raise _request_error(exc) from exc
        return {}

    async def ext_method(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        """Handle Chrys ACP extension requests from clients.

        One boundary for every extension: a failure no branch turned into a
        ``RequestError`` (an unknown session, say) answers with its own text,
        as the standard methods do, not with the SDK's bare "Internal error".
        """
        try:
            return await self._dispatch_ext_method(method, params)
        except RequestError:
            raise
        except Exception as exc:
            raise _request_error(exc) from exc

    async def _manage_plugins(self, params: dict[str, Any]) -> dict[str, Any]:
        from chrys.app.plugin_management import Preview, preview_command
        from chrys.foundation.platform import get_platform

        session_id = _string_param(params, "sessionId")
        session = self._manager.get(session_id)
        cwd = Path(session.cwd)
        config_dir = get_platform().config_dir
        action = _string_param(params, "action")
        pending = self._plugin_previews.setdefault(session_id, {})
        if action == "preview":
            argv = _string_list_param(params, "argv") or []
            result = await asyncio.to_thread(preview_command, config_dir, cwd, argv)
            if (
                self._plugin_previews.get(session_id) is not pending
                or self._manager.get(session_id) is not session
                or Path(session.cwd) != cwd
            ):
                raise invalid_params({"details": "Plugin session changed or cancelled."})
            if not isinstance(result, Preview):
                return {"result": result}
            # One outstanding confirmation per session. Read-only requests leave it intact.
            pending.clear()
            pending[result.handle] = result
            return {
                "handle": result.handle,
                "purpose": result.purpose,
                "digest": result.digest,
                "preview": result.payload,
            }
        handle = _string_param(params, "handle")
        entry = pending.get(handle)
        if entry is None or cwd != entry.cwd:
            raise invalid_params({"details": "Preview is no longer valid for this session. Preview again."})
        if action == "cancel":
            del pending[handle]
            return {}
        if action != entry.purpose or _string_param(params, "digest") != entry.digest:
            raise invalid_params({"details": "Plugin confirmation purpose or digest mismatch."})
        # Claim before yielding so two clients cannot start the same test.
        del pending[handle]
        return await entry.confirm(config_dir)

    async def _run_workflow(self, params: dict[str, Any]) -> dict[str, Any]:
        session_id = _string_param(params, "sessionId")
        workflow_id = _string_param(params, "workflowId")
        text = params.get("input", "")
        timeout = params.get("timeout", 0)
        if not workflow_id or not isinstance(text, str):
            raise invalid_params({"details": "Expected a workflowId and text input."})
        if isinstance(timeout, bool) or not isinstance(timeout, int | float) or not isfinite(timeout) or timeout < 0:
            raise invalid_params({"details": "Expected a non-negative workflow timeout in seconds."})
        if "trust" in params or "confirmBindings" in params:
            raise invalid_params({"details": "Confirm workflow definitions on the host before running."})

        pending: dict[str, ApprovalRequest] = {}
        waits: set[asyncio.Task[None]] = set()
        bridge = AcpEventBridge()

        async def observe(event: Event) -> None:
            if isinstance(event, ApprovalRequest | ApprovalReviewed | QuestionToUser | WorkflowNodeAskUser):
                await self._handle_event(session_id, event, bridge, pending, waits)
            elif isinstance(event, Warning):
                await self._send_warning(session_id, event)
            elif isinstance(
                event, WorkflowRunAccepted | WorkflowNodeStateChanged | WorkflowLoopIteration | WorkflowRunNotice
            ):
                if isinstance(event, WorkflowRunAccepted):
                    bridge.workflow_run_id = event.run_id
                await self._client_or_error().ext_notification(
                    "chrys/workflow_event", _workflow_progress(session_id, event)
                )

        async with self._execution_slot(session_id, pending, waits) as (session, cancelled):
            if cancelled:
                raise AcpSessionError("Workflow cancelled before admission.")
            host = session.host
            started = time.monotonic()
            try:
                result = await host.run_workflow_until_final(
                    host.workflow_target(workflow_id, new_session=True),
                    input_text=text,
                    timeout=timeout,
                    on_event=observe,
                    standalone=True,
                )
            except WorkflowRunRejectedError as exc:
                raise invalid_params({"code": exc.event.error, "details": exc.event.message}) from exc
            except WorkflowRunTimeoutError as exc:
                raise invalid_params({"code": "deadline_exceeded", "details": str(exc)}) from exc
            diagnostics = await host.workflow_diagnostics(result)
            return workflow_result_payload(result, diagnostics, duration=time.monotonic() - started)

    async def _dispatch_ext_method(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if method == "session/delete":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            cwd = _optional_string_param(params, "cwd")
            additional_directories = _string_list_param(params, "additionalDirectories")
            await self.delete_session(
                session_id=session_id,
                cwd=cwd,
                additional_directories=additional_directories,
            )
            return {}
        if method == "chrys/plugins":
            from chrys.service.plugins.errors import PluginError

            try:
                return await self._manage_plugins(params)
            except PluginError as exc:
                raise invalid_params(
                    {"details": str(exc), "code": exc.code, "diagnostics": [d.to_dict() for d in exc.diagnostics]}
                ) from exc
        if method == "chrys/session_runtime":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            return self._runtime_payload(session_id)
        if method == "session/inject":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            text = _string_param(params, "text")
            if not text:
                raise invalid_params({"details": "text is required."})
            try:
                await self._manager.inject(session_id, text)
            except Exception as exc:
                raise _request_error(exc) from exc
            return {}
        if method == "session/mutations":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            session = self._manager.get(session_id)
            await SessionDiff(None, session.host.engine).refresh()
            if self._manager.get(session_id) is not session:
                raise AcpSessionError("The session changed while loading mutations.")
            return self._mutations_payload(session_id)
        if method == "session/diff":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            path = _optional_string_param(params, "path")
            turn = _optional_int_param(params, "turn")
            include_content = _bool_param(params, "includeContent", default=True)
            session = self._manager.get(session_id)
            engine = session.host.engine
            if engine.mutation_tracker is None:
                return {"sessionId": session_id, "entries": []}
            try:
                entries = await SessionDiff(None, engine).entries(
                    path=path, turn=turn, max_bytes=DEFAULT_STDIO_BUFFER_LIMIT_BYTES, include_content=include_content
                )
            except ValueError as exc:
                raise _request_error(exc) from exc
            if self._manager.get(session_id) is not session:
                raise AcpSessionError("The session changed while loading the diff.")
            return {
                "sessionId": session_id,
                "turn": turn,
                "entries": [
                    _diff_entry_payload(row, single_file=path is not None, include_content=include_content)
                    for row in entries
                ],
            }
        if method == "session/rollback" or method == "session/preview_rollback" or method == "session/commit_rollback":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            target_turn = _int_param(params, "targetTurn")
            if method == "session/preview_rollback":
                try:
                    view = await self._manager.preview_rollback(session_id, target_turn)
                except Exception as exc:
                    raise _request_error(exc) from exc
                return {
                    "sessionId": view.session_id,
                    "previewId": view.preview_id,
                    "targetTurn": view.target_turn,
                    "paths": list(view.paths),
                    "recoveryOnly": list(view.recovery_only),
                    "exclusions": [{"path": path, "reason": reason} for path, reason in view.exclusions],
                    "warnings": list(view.warnings),
                    "blockedByMissingBackup": view.blocked,
                }
            revert_changes = _bool_param(params, "revertChanges", default=False)
            selected_paths = _string_list_param(params, "selectedPaths")
            if method == "session/commit_rollback":
                preview_id = _string_param(params, "previewId")
                if not preview_id:
                    raise invalid_params({"details": "previewId is required."})
                try:
                    receipt, sync_error = await self._manager.commit_rollback(
                        session_id,
                        preview_id,
                        target_turn=target_turn,
                        revert_changes=revert_changes,
                        selected_paths=selected_paths,
                        synchronize=functools.partial(self._replay_rollback, require_transcript=True),
                    )
                except Exception as exc:
                    raise _request_error(exc) from exc
                rollback = receipt.rollback
                reached = rollback is not None and rollback.reached_target
                return {
                    "sessionId": session_id,
                    "committed": receipt.committed,
                    "reachedTarget": reached,
                    "runtimeSessionId": receipt.runtime_session_id,
                    "saveSucceeded": rollback.save_succeeded if rollback else None,
                    "untouchedPaths": list(rollback.untouched_paths) if rollback else [],
                    "recoveryPath": rollback.recovery_path if rollback else "",
                    "swapRecoveryPath": rollback.swap_recovery_path if rollback else "",
                    "synchronized": receipt.committed and reached and sync_error is None,
                    "errorCode": receipt.error.code if receipt.error else None,
                    "result": _rollback_result_payload(rollback) if rollback else None,
                }
            try:
                result = await self._manager.rollback(
                    session_id,
                    target_turn=target_turn,
                    revert_changes=revert_changes,
                    selected_paths=selected_paths,
                    synchronize=self._synchronize_rollback,
                )
            except Exception as exc:
                raise _request_error(exc) from exc
            return _rollback_result_payload(result)
        if method == "sub_agent/retry" or method == "sub_agent/abort":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            invocation_id = _string_param(params, "invocationId") or _string_param(params, "invocation_id")
            if not invocation_id:
                raise invalid_params({"details": "invocationId is required."})
            pause_id = _string_param(params, "pauseEventId") or _string_param(params, "pause_event_id")
            act = self._manager.retry_sub_agent if method == "sub_agent/retry" else self._manager.abort_sub_agent
            try:
                await act(session_id, invocation_id, pause_id)
            except Exception as exc:
                raise _request_error(exc) from exc
            return {}
        if method == "session/skip_sleep":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            call_id = _string_param(params, "callId") or _string_param(params, "call_id")
            if not call_id:
                raise invalid_params({"details": "callId is required."})
            try:
                await self._manager.skip_sleep(session_id, call_id)
            except Exception as exc:
                raise _request_error(exc) from exc
            return {}
        if method == "session/switch_agent":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            profile_name = _string_param(params, "agentProfile") or _string_param(params, "profileName")
            if not profile_name:
                raise invalid_params({"details": "agentProfile is required."})
            try:
                result = await self._manager.switch_agent(session_id, profile_name)
            except Exception as exc:
                raise _request_error(exc) from exc
            return _profile_switched_payload(result, session_id=session_id)
        if method == "settings/reload":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            scope = params.get("scope")
            if scope is not None and scope != "full":
                raise invalid_params({"details": "scope must be 'full' when given."})
            # A reload happens outside any prompt turn, and ``_handle_event`` only
            # runs inside one — so the warnings saying which of the client's
            # values were dropped had nowhere to go and were simply lost.
            warnings: list[Warning] = []
            reply: dict[str, Any] = {}
            try:
                if scope == "full":
                    reply = await self._manager.reload_settings_full(session_id, warnings=warnings)
                else:
                    await self._manager.reload_settings(session_id, warnings=warnings)
            except Exception as exc:
                raise _request_error(exc) from exc
            for warning in warnings:
                await self._send_warning(session_id, warning)
            await self._send_runtime_update(session_id)
            return reply
        if method == "settings/options":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            try:
                # Reads the settings document under its file lock, so it waits
                # on whatever holds it — inline, that wait is the whole ACP
                # loop's, and every other session stalls behind a read.
                return await asyncio.to_thread(self._manager.get_config_options, session_id or None)
            except Exception as exc:
                raise _request_error(exc) from exc
        if method == "session/set_config_option":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            key = _string_param(params, "key")
            # Same gap as ``settings/reload``, and worse: this route writes the
            # value to disk before reloading it, so a clamped or rejected input
            # is persisted while the client is told only that it succeeded.
            warnings = []
            try:
                result = await self._manager.apply_config_option(
                    session_id, key, params.get("value", ""), warnings=warnings
                )
            except Exception as exc:
                raise _request_error(exc) from exc
            for warning in warnings:
                await self._send_warning(session_id, warning)
            await self._send_runtime_update(session_id)
            return {"sessionId": session_id, **result}
        if method == "session/set_workspace":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            primary_cwd = _string_param(params, "primaryCwd") or _string_param(params, "primary_cwd")
            if not primary_cwd:
                raise invalid_params({"details": "primaryCwd is required."})
            # Sent even when the change fails: an unreadable workspace list is told once per session.
            warnings = []

            try:
                result = await self._manager.set_workspace(
                    session_id, primary_cwd, warnings=warnings, synchronize=self._synchronize_workspace
                )
            except Exception as exc:
                raise _request_error(exc) from exc
            finally:
                for warning in warnings:
                    with contextlib.suppress(Exception):
                        await self._send_warning(session_id, warning)
            return {
                "sessionId": result.session_id or session_id,
                "primaryCwd": result.primary_cwd,
                "workingDirs": result.working_dirs,
                "referenceFiles": result.reference_files,
            }
        if method == "session/history":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            cwd = _optional_string_param(params, "cwd")
            try:
                canonical_id, transcript = await self._manager.session_history(cwd=cwd, session_id=session_id)
            except Exception as exc:
                raise _request_error(exc) from exc
            if transcript is None:
                return {"sessionId": canonical_id, "turns": [], "messages": [], "compressedBlocks": []}
            return session_history_payload(canonical_id, transcript)
        if method == "workflows/run":
            return await self._run_workflow(params)
        if method == "workflows/cancel":
            session = self._manager.get(_string_param(params, "sessionId"))
            run_id = _string_param(params, "runId")
            if not run_id:
                raise invalid_params({"details": "A workflow runId is required."})
            cancelled = await session.host.cancel_workflow(run_id)
            if cancelled:
                self._cancel_interaction_waits(session.session_id)
            return {"cancelled": cancelled}
        if method == "workflows/list":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            session = self._manager.get(session_id)
            catalog = session.host.workflow_catalog
            rows, skipped = await asyncio.to_thread(list_workflows, catalog)
            if self._manager.get(session_id) is not session or session.host.workflow_catalog is not catalog:
                raise AcpSessionError("The session workspace changed during workflow discovery.")
            return {
                "workflows": [asdict(row) for row in rows],
                "skipped": [
                    {
                        "path": item.path,
                        "reason": item.reason,
                        "sourceKind": item.source_kind,
                        "workflowId": item.workflow_id,
                    }
                    for item in skipped
                ],
            }
        if method == "session/turns":
            return await self._session_turns_payload(params)
        if method == "session/retry":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            text = _optional_string_param(params, "text")
            return await self.retry(session_id, text=text)
        if method == "profiles/agents/list":
            return {"agents": self._manager.list_agent_profiles()}
        if method == "profiles/agents/read":
            name = _string_param(params, "name")
            return {"profile": self._manager.read_agent_profile(name)}
        if method == "profiles/agents/write":
            profile = _dict_param(params, "profile")
            try:
                return self._manager.write_agent_profile(profile)
            except Exception as exc:
                raise _request_error(exc) from exc
        if method == "profiles/agents/delete":
            name = _string_param(params, "name")
            try:
                return self._manager.delete_agent_profile(name)
            except Exception as exc:
                raise _request_error(exc) from exc
        if method == "profiles/agents/reset":
            name = _string_param(params, "name")
            try:
                return self._manager.reset_agent_profile(name)
            except Exception as exc:
                raise _request_error(exc) from exc
        if method == "profiles/models/list":
            return {"models": self._manager.list_model_profiles()}
        if method == "profiles/models/read":
            profile_id = _string_param(params, "id") or _string_param(params, "profileId")
            return {"profile": self._manager.read_model_profile(profile_id)}
        if method == "profiles/models/write":
            profile = _dict_param(params, "profile")
            try:
                return self._manager.write_model_profile(profile)
            except Exception as exc:
                raise _request_error(exc) from exc
        if method == "profiles/models/delete":
            profile_id = _string_param(params, "id") or _string_param(params, "profileId")
            try:
                return self._manager.delete_model_profile(profile_id)
            except Exception as exc:
                raise _request_error(exc) from exc
        if method == "providers/models/list":
            from chrys.app.acp.model_discovery import list_provider_models

            return await list_provider_models(
                _dict_param(params, "connection"),
                _optional_string_param(params, "profileId"),
                self._manager.get_model_profile,
            )
        if method == "mcp/test":
            config = _dict_param(params, "server")
            try:
                return await self._manager.test_mcp_server(config)
            except Exception as exc:
                raise _request_error(exc) from exc
        if method == "mcp/list":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            runtime = self._runtime_payload(session_id)
            details = runtime.get("runtimeDetails", {})
            return {
                "sessionId": session_id,
                "mcpTools": details.get("mcp_tools", {}),
                "mcpFailures": details.get("mcp_failures", {}),
            }
        if method == "skills/list":
            session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
            runtime = self._runtime_payload(session_id)
            details = runtime.get("runtimeDetails", {})
            return {
                "sessionId": session_id,
                "skillSources": details.get("skill_sources", {}),
                "skillDetails": details.get("skill_details", []),
            }
        raise RequestError.method_not_found(method)

    async def _handle_event(
        self,
        session_id: str,
        event: Event,
        bridge: AcpEventBridge,
        pending_approvals: dict[str, ApprovalRequest],
        waits: set[asyncio.Task[None]] | None = None,
    ) -> None:
        if isinstance(event, ApprovalRequest):
            if event.judging:
                if (session_id, event.request_id) not in self._permission_cancel_tombstones:
                    pending_approvals[event.request_id] = event
            else:
                await _ask_during_turn(waits, self._request_permission(session_id, event, bridge=bridge))
            return
        if isinstance(event, SandboxAccessDenied):
            await self._client_or_error().ext_notification(
                "chrys/sandbox_denied",
                {
                    "sessionId": session_id,
                    "path": event.path,
                    "tool": event.tool,
                    "outcome": event.outcome,
                    "access": event.access,
                    **({"toolCallId": event.tool_call_id} if event.tool_call_id else {}),
                },
            )
            return
        if isinstance(event, ApprovalReviewed):
            cancel_key = (session_id, event.request_id)
            if cancel_key in self._permission_cancel_tombstones:
                pending_approvals.pop(event.request_id, None)
                return
            request = pending_approvals.pop(event.request_id, None)
            await self._client_or_error().ext_notification(
                "chrys/approval_reviewed",
                {
                    "sessionId": session_id,
                    "requestId": event.request_id,
                    "approved": event.approved,
                    "reason": event.reason,
                    **({"toolCallId": _permission_id(request)} if request is not None else {}),
                    **(
                        {"runId": request.origin.invocation_id}
                        if request and request.origin and request.origin.kind == "sub_agent"
                        else {}
                    ),
                    **({"triggered": list(event.triggered)} if event.triggered else {}),
                    **({"failureReason": event.failure_reason} if event.failure_reason else {}),
                },
            )
            if request is not None and not event.approved and cancel_key not in self._permission_cancel_tombstones:
                await _ask_during_turn(
                    waits, self._request_permission(session_id, request, reason=event.reason, bridge=bridge)
                )
            return
        if isinstance(event, QuestionToUser | WorkflowNodeAskUser):
            await _ask_during_turn(
                waits, self._request_input(session_id, event, workflow_run_id=bridge.workflow_run_id)
            )
            return
        # The turn context is established before the notification announces it:
        # the notification is itself a labeled update in this session's stream,
        # and every update after it must carry the same pairing.
        if isinstance(event, TurnStarted):
            bridge.begin_turn(event.turn_id, event.turn_number)
        if await self._handle_turn_event(session_id, event, bridge):
            return
        if not bridge.accepts(event):
            return
        if isinstance(event, InvocationDelegationsDrained):
            for result in event.settlements:
                if result.origin.parent == event.origin and bridge.accepts(result):
                    await self._handle_chrys_extension_event(session_id, result)
        if await self._handle_chrys_extension_event(session_id, event):
            return
        for update in bridge.updates_for_event(event):
            await self._client_or_error().session_update(session_id=session_id, update=update)

    async def _retract_answer(
        self,
        session_id: str,
        session: ManagedSession,
        bridge: AcpEventBridge,
        turn_id: str | None,
        segment_ids: tuple[str, ...],
    ) -> None:
        """Withdraw the messages of the answer a retry or steer dropped from history.

        A retry drops what an earlier prompt sent (the session keeps those
        ids), a steer what this prompt sent (still the bridge's). ACP has no
        retraction primitive, so this is the Chrys extension notification a
        client acts on.
        """
        message_ids = dict.fromkeys(
            [message_id for segment in segment_ids for message_id in session.answer_message_ids.pop(segment, ())]
            + bridge.take_answer_message_ids(segment_ids)
        )
        if not message_ids:
            return
        await self._client_or_error().ext_notification(
            "chrys/messages_retracted",
            {"sessionId": session_id, "turnId": turn_id, "messageIds": list(message_ids)},
        )

    async def _handle_turn_event(self, session_id: str, event: Event, bridge: AcpEventBridge) -> bool:
        """Turn-scoped facts a client joins its own state by.

        These are claims about the main turn (an identity, a retry), so they
        come from the backend's explicit events only — nothing here is
        inferred from what was seen streaming. They never replace the
        standard update the event may also project.
        """
        if isinstance(event, TurnStarted):
            await self._client_or_error().ext_notification(
                "chrys/turn_started",
                {
                    "sessionId": _event_session_id(event, session_id),
                    "turnId": event.turn_id,
                    "turnNumber": event.turn_number,
                    "isRetry": event.is_retry,
                    "userMessageId": event.user_message_id,
                    "openingItemId": event.opening_item_id,
                },
            )
            return False
        if isinstance(event, UnansweredInputDropped):
            if event.removed_item_ids or event.retired_turn_id is not None:
                # History dropped these user messages: the notes a kept turn
                # never answered, or a retired turn's, whose number the next
                # turn reuses.
                await self._client_or_error().ext_notification(
                    "chrys/user_messages_dropped",
                    {
                        "sessionId": _event_session_id(event, session_id),
                        "itemIds": list(event.removed_item_ids),
                        "retiredTurnId": event.retired_turn_id,
                    },
                )
            return True
        if isinstance(event, InvocationRetryAttempt) and event.origin.kind == "turn":
            await self._client_or_error().ext_notification(
                "chrys/retry_attempt",
                {
                    "sessionId": _event_session_id(event, session_id),
                    "turnId": bridge.turn_id,
                    "attempt": event.attempt,
                    "maxAttempts": event.max_attempts,
                    "delaySeconds": event.delay_seconds,
                    "scope": event.scope,
                    "message": event.message,
                    **failure_fields(event.facts, event.display_message, event.display_hint, with_retryable=False),
                },
            )
        return False

    async def _handle_chrys_extension_event(self, session_id: str, event: Event) -> bool:
        if isinstance(event, InvocationEvent) and event.origin.root.kind in {"workflow_node", "side_question"}:
            return False
        client = self._client_or_error()
        event_session_id = _event_session_id(event, session_id)
        if isinstance(event, AgentLoadStarted):
            await client.ext_notification(
                "chrys/agent_load_started",
                {
                    "sessionId": event_session_id,
                    "operation": event.operation,
                    "fromProfile": event.from_profile,
                    "toProfile": event.to_profile,
                    "fromDisplayName": event.from_display_name,
                    "toDisplayName": event.to_display_name,
                },
            )
            return True
        if isinstance(event, AgentLoadProgress):
            await client.ext_notification(
                "chrys/agent_load_progress",
                {
                    "sessionId": event_session_id,
                    "phase": event.phase,
                    "message": event.message,
                    "serverName": event.server_name,
                    "current": event.current,
                    "total": event.total,
                    "failed": event.failed,
                    **(
                        {
                            "stage": event.stage,
                            "stageSubject": event.stage_subject,
                            "stageStatus": event.stage_status,
                        }
                        if event.stage
                        else {}
                    ),
                },
            )
            return True
        if isinstance(event, AgentLoadFinished):
            await client.ext_notification(
                "chrys/agent_load_finished",
                {
                    "sessionId": event_session_id,
                    "operation": event.operation,
                    "agentProfile": event.agent_profile,
                    "displayName": event.display_name,
                },
            )
            return True
        if isinstance(event, AgentLoadFailed):
            await client.ext_notification(
                "chrys/agent_load_failed",
                {
                    "sessionId": event_session_id,
                    "operation": event.operation,
                    "agentProfile": event.agent_profile,
                    "displayName": event.display_name,
                    "message": event.message,
                },
            )
            return True
        if isinstance(event, SessionReady):
            await client.ext_notification(
                "chrys/runtime_update",
                {
                    "sessionId": event_session_id,
                    "runtime": {
                        "sessionId": event_session_id,
                        "agentProfile": event.agent_profile,
                        "displayName": event.display_name,
                        "modelProfileId": event.model_profile_id,
                        "maxContextTokens": event.max_context_tokens,
                        "toolNames": event.tool_names,
                        "toolKinds": event.tool_kinds,
                        "skillNames": event.skill_names,
                        "subAgentToolNames": event.sub_agent_tool_names,
                        "memoryFiles": event.memory_files,
                        "runtimeDetails": _runtime_details_payload(event.runtime_details),
                    },
                },
            )
            return True
        if isinstance(event, AgentRuntimeUpdated):
            await client.ext_notification(
                "chrys/runtime_update",
                {
                    "sessionId": session_id,
                    "runtime": _runtime_update_payload(event),
                },
            )
            return True
        if isinstance(event, ProfileSwitched):
            await client.ext_notification(
                "chrys/profile_switched", _profile_switched_payload(event, session_id=session_id)
            )
            return True
        if isinstance(event, WorkspaceUpdated):
            await client.ext_notification(
                "chrys/workspace_updated",
                {
                    "sessionId": event_session_id,
                    "primaryCwd": event.primary_cwd,
                    "workingDirs": event.working_dirs,
                    "referenceFiles": event.reference_files,
                },
            )
            return True
        if isinstance(event, UsageUpdate):
            await client.ext_notification(
                "chrys/usage_update",
                {
                    "sessionId": event_session_id,
                    "agentProfile": event.agent_profile,
                    "usageSourceId": event.usage_source_id,
                    "inputTokens": event.input_tokens,
                    "outputTokens": event.output_tokens,
                    "totalTokens": event.total_tokens,
                    "pct": event.pct,
                    "maxContextTokens": event.max_context_tokens,
                    "totalSessionTokens": event.total_session_tokens,
                    "totalSessionInputTokens": event.total_session_input_tokens,
                    "totalSessionOutputTokens": event.total_session_output_tokens,
                    "cacheHitTokens": event.cache_hit_tokens,
                    "totalSessionCacheHitTokens": event.total_session_cache_hit_tokens,
                    "localTokens": event.local_tokens,
                    "calibrationRatio": event.calibration_ratio,
                    "systemOverheadTokens": event.system_overhead_tokens,
                },
            )
            return False
        if isinstance(event, SessionRestored):
            await client.ext_notification(
                "chrys/session_restored",
                {
                    "sessionId": event_session_id,
                    "agentProfile": event.agent_profile,
                    "displayName": event.display_name,
                    "messageCount": event.message_count,
                    "cwdWarning": event.cwd_warning,
                    "primaryCwd": event.primary_cwd,
                },
            )
            return True
        if isinstance(event, Error):
            await client.ext_notification(
                "chrys/error",
                {
                    "sessionId": event_session_id,
                    "code": event.code,
                    "message": event.message,
                    "recoverable": event.recoverable,
                    **failure_fields(event.facts, event.display_message, event.display_hint),
                },
            )
            return True
        if isinstance(event, Warning):
            await self._send_warning(event_session_id, event)
            return True
        if isinstance(event, ContextCompressed):
            await client.ext_notification(
                "chrys/context_compressed",
                {
                    "sessionId": event_session_id,
                    **compressed_context_payload(
                        event.compressed_context_id, event.summary, event.freed_messages, event.turn_range, event.source
                    ),
                },
            )
            return True
        if isinstance(event, InvocationContextUpdate):
            await client.ext_notification(
                "chrys/context_update",
                {
                    "sessionId": event_session_id,
                    "invocationId": event.origin.invocation_id,
                    "extensionId": event.extension_id,
                    "key": event.key,
                    "version": event.version,
                    "action": event.action,
                    "display": event.display,
                },
            )
            return True
        if isinstance(event, InvocationContextPressure):
            await client.ext_notification(
                "chrys/context_pressure",
                {
                    "sessionId": event_session_id,
                    "reason": event.reason,
                    "attempts": event.attempts,
                    "sideCallTokens": event.side_call_tokens,
                    "sideCallTokenBudget": event.side_call_token_budget,
                    "source": event.source,
                    "invocationId": event.origin.invocation_id if event.origin.kind == "sub_agent" else "",
                },
            )
            return True
        if isinstance(event, ToolCompacted):
            await client.ext_notification(
                "chrys/tool_compacted",
                {
                    "sessionId": event_session_id,
                    "compactedGroups": event.compacted_groups,
                    "phase": event.phase,
                    "turnNumbers": event.turn_numbers,
                    "compactedToolNames": event.compacted_tool_names,
                    "tokensBefore": event.tokens_before,
                    "tokensAfter": event.tokens_after,
                    "lastWordsGenerated": event.last_words_generated,
                },
            )
            return True
        if isinstance(event, CompactionStarted):
            await client.ext_notification(
                "chrys/compaction_started",
                {
                    "sessionId": event_session_id,
                    "compactionId": event.compaction_id,
                    "phase": event.phase,
                },
            )
            return True
        if isinstance(event, CompactionFinished):
            await client.ext_notification(
                "chrys/compaction_finished",
                {
                    "sessionId": event_session_id,
                    "compactionId": event.compaction_id,
                    "outcome": event.outcome,
                    "durationMs": event.duration_ms,
                    "lastWords": event.last_words,
                    "formatViolation": event.format_violation,
                    "failureReason": event.failure_reason,
                },
            )
            return True
        if isinstance(event, UserInjectResult):
            await client.ext_notification(
                "chrys/user_inject_result",
                {
                    "sessionId": event_session_id,
                    "text": event.text,
                    "consumed": event.consumed,
                    "createdAt": event.created_at.isoformat()
                    if isinstance(event.created_at, datetime)
                    else event.created_at,
                    "injectionId": event.injection_id,
                    "itemId": event.item_id,
                },
            )
            return True
        if isinstance(event, InvocationEvent) and event.origin.kind != "sub_agent":
            return False
        # Subagent events are dual-path (like UsageUpdate): the Chrys extension
        # notification carries the rich nested detail, and returning False lets
        # AcpEventBridge also project standard `session/update` tool-call progress
        # onto the parent tool call — so standard-only clients aren't regressed.
        if isinstance(event, InvocationSettled):
            identity = {
                "sessionId": event_session_id,
                "agentName": event.agent_name,
                "invocationId": event.origin.invocation_id,
            }
            await client.ext_notification(
                "chrys/sub_agent_settled",
                {
                    **identity,
                    "parentCallId": event.parent_call_id,
                    "toolName": event.tool_name,
                    "status": event.status,
                    "cancelSource": event.cancel_source,
                    "durationMs": event.duration_ms,
                    "totalUsageTokens": event.total_usage_tokens,
                },
            )
            if event.status != "completed":
                if event.cancel_source == "parent":
                    await client.ext_notification("chrys/sub_agent_cascade_aborted", identity)
                else:
                    await client.ext_notification(
                        "chrys/sub_agent_aborted",
                        {**identity, "lastError": event.card_text, **failure_fields(None, None, None)},
                    )
            return False
        if isinstance(event, InvocationStarted):
            await client.ext_notification(
                "chrys/sub_agent_invocation_start",
                {
                    "sessionId": event_session_id,
                    "agentName": event.agent_name,
                    "invocationId": event.origin.invocation_id,
                    "toolName": event.tool_name,
                    "parentCallId": event.parent_call_id,
                },
            )
            return False
        if isinstance(event, InvocationToolCallStart):
            await client.ext_notification(
                "chrys/sub_agent_tool_call_start",
                {
                    "sessionId": event_session_id,
                    "agentName": event.agent_name,
                    "invocationId": event.origin.invocation_id,
                    "toolName": event.tool_name,
                    "args": to_json_object(event.args),
                    "callId": event.call_id,
                },
            )
            return False
        if isinstance(event, InvocationToolCallResult):
            await client.ext_notification(
                "chrys/sub_agent_tool_call_result",
                {
                    "sessionId": event_session_id,
                    "agentName": event.agent_name,
                    "invocationId": event.origin.invocation_id,
                    "toolName": event.tool_name,
                    "callId": event.call_id,
                    "result": event.result,
                    "durationMs": event.duration_ms,
                    "metadata": _sub_agent_result_metadata(event.metadata),
                },
            )
            return False
        if isinstance(event, InvocationProgress):
            await client.ext_notification(
                "chrys/sub_agent_progress",
                {
                    "sessionId": event_session_id,
                    "agentName": event.agent_name,
                    "invocationId": event.origin.invocation_id,
                    "toolCallCount": event.tool_call_count,
                    **({"stopping": True} if event.stopping else {}),
                    "totalTokens": event.total_tokens,
                    "totalUsageTokens": event.total_usage_tokens,
                    "usageUnreportedAttempts": event.usage_unreported_attempts,
                },
            )
            return False
        if isinstance(event, InvocationRetryAttempt):
            await client.ext_notification(
                "chrys/sub_agent_retry_attempt",
                {
                    "sessionId": event_session_id,
                    "agentName": event.agent_name,
                    "invocationId": event.origin.invocation_id,
                    "message": event.message,
                    "attempt": event.attempt,
                    "maxAttempts": event.max_attempts,
                    "delaySeconds": event.delay_seconds,
                    **failure_fields(event.facts, event.display_message, event.display_hint, with_retryable=False),
                },
            )
            return False
        if isinstance(event, InvocationCompactionStarted):
            await client.ext_notification(
                "chrys/sub_agent_compaction_started",
                {
                    "sessionId": event_session_id,
                    "agentName": event.agent_name,
                    "invocationId": event.origin.invocation_id,
                    "compactionId": event.compaction_id,
                    "phase": event.phase,
                },
            )
            return False
        if isinstance(event, InvocationCompactionFinished):
            await client.ext_notification(
                "chrys/sub_agent_compaction_finished",
                {
                    "sessionId": event_session_id,
                    "agentName": event.agent_name,
                    "invocationId": event.origin.invocation_id,
                    "compactionId": event.compaction_id,
                    "outcome": event.outcome,
                    "durationMs": event.duration_ms,
                    "formatViolation": event.format_violation,
                    "failureReason": event.failure_reason,
                },
            )
            return False
        if isinstance(event, InvocationCompactionCommitted):
            # Post-commit confirmation trailing finished(ok) — a finished-ok
            # round without this notification was abandoned (spill failure).
            await client.ext_notification(
                "chrys/sub_agent_compaction_committed",
                {
                    "sessionId": event_session_id,
                    "agentName": event.agent_name,
                    "invocationId": event.origin.invocation_id,
                    "compactionId": event.compaction_id,
                    "phase": event.phase,
                },
            )
            return False
        if isinstance(event, InvocationPaused):
            await client.ext_notification(
                "chrys/sub_agent_paused",
                {
                    "sessionId": event_session_id,
                    "agentName": event.agent_name,
                    "invocationId": event.origin.invocation_id,
                    "toolName": event.tool_name,
                    "reason": event.reason,
                    "lastError": event.last_error,
                    "retryAttempts": event.retry_attempts,
                    **({"pauseEventId": event.event_id} if event.parent_call_id else {}),
                    **failure_fields(event.last_error_facts, event.last_error_display, event.last_error_hint),
                },
            )
            return False
        if isinstance(event, InvocationResumed):
            await client.ext_notification(
                "chrys/sub_agent_resumed",
                {
                    "sessionId": event_session_id,
                    "agentName": event.agent_name,
                    "invocationId": event.origin.invocation_id,
                },
            )
            return False
        if isinstance(event, InvocationAborted):
            await client.ext_notification(
                "chrys/sub_agent_aborted",
                {
                    "sessionId": event_session_id,
                    "agentName": event.agent_name,
                    "invocationId": event.origin.invocation_id,
                    "lastError": event.last_error,
                    **failure_fields(event.last_error_facts, event.last_error_display, event.last_error_hint),
                },
            )
            return False
        if isinstance(event, InvocationCascadeAborted):
            await client.ext_notification(
                "chrys/sub_agent_cascade_aborted",
                {
                    "sessionId": event_session_id,
                    "agentName": event.agent_name,
                    "invocationId": event.origin.invocation_id,
                },
            )
            return False
        if isinstance(event, SessionSaved):
            return False
        return False

    def _session_mode_state(self, session_id: str) -> acp_schema.SessionModeState:
        current = self._manager.get(session_id).host.engine.approval_mode.value
        return acp_schema.SessionModeState(
            availableModes=[
                acp_schema.SessionMode(id=mode_id, name=name, description=desc)
                for mode_id, name, desc in _APPROVAL_MODES
            ],
            currentModeId=current,
        )

    def _session_model_state(self, session_id: str) -> acp_schema.SessionModelState:
        current = self._manager.get(session_id).host.engine.runtime_details.model.profile_id
        return acp_schema.SessionModelState(
            availableModels=[
                acp_schema.ModelInfo(
                    modelId=str(profile["id"]),
                    name=str(profile.get("name") or profile["id"]),
                    description=_model_info_description(profile),
                )
                for profile in self._manager.list_model_profiles(selectable_only=True)
            ],
            currentModelId=current,
        )

    async def _send_session_restored(self, session_id: str) -> None:
        payload = {"sessionId": session_id}
        await self._client_or_error().ext_notification("chrys/session_restored", payload)

    async def _synchronize_workspace(self, session: ManagedSession, updated: WorkspaceUpdated) -> None:
        try:
            await self._handle_chrys_extension_event(session.session_id, updated)
            await self._send_runtime_update(session)
        except ConnectionError:
            return

    async def _synchronize_rollback(self, session: ManagedSession, result: RollbackResult) -> None:
        # The legacy method treats a disconnect after commit as a completed request.
        with contextlib.suppress(ConnectionError):
            await self._replay_rollback(session, result)

    async def _replay_rollback(
        self, session: ManagedSession, result: RollbackResult, *, require_transcript: bool = False
    ) -> None:
        session.answer_message_ids = {}
        await self._client_or_error().ext_notification("chrys/rollback_result", _rollback_result_payload(result))
        if result.target_turn > 0:
            session.answer_message_ids = await replay_session_history(
                self._client_or_error(),
                self._manager.state_store,
                session.session_id,
                require_transcript=require_transcript,
                tool_kind_resolver=self._manager.tool_kind_resolver(session),
            )
            await self._send_runtime_update(session)
        await self._send_plan_update(session)

    async def _release_session_waits(self, session: ManagedSession) -> None:
        try:
            await session.host.cancel_current_turn()
        finally:
            self._cancel_pending_waits(session.session_id)
            await session.close_hook_confirmations()

    async def _send_plan_update(self, session_id: str | ManagedSession) -> None:
        # Seed/refresh the client's plan at session-establishment points
        # (new_session, load_session, rollback) where no TodoListUpdated
        # event fires.  Sent unconditionally: empty entries clear a stale
        # plan left over from a previous session in the same client pane.
        session = session_id if isinstance(session_id, ManagedSession) else self._manager.get(session_id)
        session_id = session.session_id
        tracker = session.host.engine.todo_tracker
        items = tracker.snapshot() if tracker is not None else ()
        await self._client_or_error().session_update(
            session_id=session_id,
            update=plan_update_for_todos(items),
        )

    async def _send_workspace_commands(self, session_id: str) -> None:
        await self._client_or_error().session_update(
            session_id=session_id,
            update=acp_schema.AvailableCommandsUpdate(
                sessionUpdate="available_commands_update",
                availableCommands=[
                    acp_schema.AvailableCommand(
                        name=WORKSPACE,
                        description=format_message(WORKSPACE_DESCRIPTION.bind()),
                        input=acp_schema.AvailableCommandInput(
                            acp_schema.UnstructuredCommandInput(
                                hint=format_message(WORKSPACE_HINT.bind(actions=" | ".join(WORKSPACE_ACTIONS)))
                            )
                        ),
                    ),
                ],
            ),
        )

    async def _send_warning(self, session_id: str | None, warning: Warning) -> None:
        """Send one ``chrys/warning``, whether it came from a turn or an RPC.

        A warning already sent from the other path is not sent again: the copy
        would be identical and names nothing the first does not.
        """
        sent = self._sent_warnings
        previous = sent.get(id(warning))
        if previous is not None and previous() is warning:
            return
        # Entries leave with their events: the callback below removes each one,
        # so there is nothing to sweep here — and sweeping would race the very
        # callback a collection triggers mid-iteration.
        key = id(warning)

        def _forget(_ref: weakref.ref[Warning], key: int = key) -> None:
            sent.pop(key, None)

        sent[key] = weakref.ref(warning, _forget)
        payload = {"code": warning.code, "message": warning.message}
        if session_id is not None:
            payload["sessionId"] = session_id
        if warning.reason:
            payload["reason"] = warning.reason
        await self._client_or_error().ext_notification("chrys/warning", payload)

    async def _send_runtime_update(self, session_id: str | ManagedSession) -> None:
        # Same envelope as the event-bridged senders (SessionReady /
        # AgentRuntimeUpdated): `chrys/runtime_update` is always
        # {sessionId, runtime: {...}} so a client handler reads one shape.
        session = session_id if isinstance(session_id, ManagedSession) else self._manager.get(session_id)
        await self._client_or_error().ext_notification(
            "chrys/runtime_update",
            {"sessionId": session.session_id, "runtime": self._runtime_payload(session)},
        )

    def _runtime_payload(self, session_id: str | ManagedSession) -> dict[str, Any]:
        session = session_id if isinstance(session_id, ManagedSession) else self._manager.get(session_id)
        session_id = session.session_id
        engine = session.host.engine
        details = engine.runtime_details
        model = details.model
        profile = engine.agent_profile
        usage = engine.usage_publisher.make_usage_event(session_id=session_id)
        return {
            "sessionId": session_id,
            "agentProfile": session.profile_name,
            "displayName": (profile.display_name or profile.name) if profile else "",
            "modelProfileId": model.profile_id,
            "maxContextTokens": model.max_context_tokens,
            "inputTokens": usage.input_tokens,
            "outputTokens": usage.output_tokens,
            "totalTokens": usage.total_tokens,
            "pct": usage.pct,
            "totalSessionTokens": usage.total_session_tokens,
            "totalSessionInputTokens": usage.total_session_input_tokens,
            "totalSessionOutputTokens": usage.total_session_output_tokens,
            "cacheHitTokens": usage.cache_hit_tokens,
            "totalSessionCacheHitTokens": usage.total_session_cache_hit_tokens,
            "localTokens": usage.local_tokens,
            "calibrationRatio": usage.calibration_ratio,
            "systemOverheadTokens": usage.system_overhead_tokens,
            "runtimeDetails": _runtime_details_payload(details),
        }

    async def _session_turns_payload(self, params: dict[str, Any]) -> dict[str, Any]:
        """Project a session's trajectory log into per-turn model-request data.

        The registry is read on the event loop (an active session's engine owns
        it) while the log is scanned off-thread: a multi-megabyte file must not
        stall every other request on this loop.
        """
        from chrys.service.analytics.turn_trace import (
            TraceSessionLevel,
            TurnTrace,
            scan_turn_trace,
            trace_payload_with_registry,
        )
        from chrys.service.trajectory.session import trajectory_events_path

        session_id = _string_param(params, "sessionId") or _string_param(params, "session_id")
        cwd = _optional_string_param(params, "cwd")
        turn_id = _optional_string_param(params, "turnId")
        try:
            canonical_id, session_dir, records = await self._manager.session_turn_context(
                cwd=cwd, session_id=session_id
            )
        except Exception as exc:
            raise _request_error(exc) from exc
        events = trajectory_events_path(session_dir)
        if events.is_file():
            trace = await asyncio.to_thread(scan_turn_trace, events)
        else:
            # Recording was never activated for this session: the registry is
            # all there is, and every turn in it reports no local trace.
            trace = TurnTrace(
                session_id=canonical_id,
                coverage="partial",
                gap_count=0,
                turns=[],
                superseded_turns=[],
                unassigned_passes=[],
                session_level=TraceSessionLevel(),
            )
        payload = trace_payload_with_registry(trace, records, turn_id=turn_id)
        if payload is None:
            raise invalid_params({"details": f"No turn {turn_id!r} in session {canonical_id}."})
        payload["sessionId"] = canonical_id
        return payload

    def _mutations_payload(self, session_id: str) -> dict[str, Any]:
        session = self._manager.get(session_id)
        engine = session.host.engine
        tracker = engine.mutation_tracker
        if tracker is None:
            return {
                "sessionId": session_id,
                "currentTurn": engine.current_turn_number,
                "availableRollbackTurns": [],
                "turns": [],
                "files": [],
            }
        file_summary = tracker.get_session_file_summary()
        records = engine.turn_records()
        classifier = MutationPathClassifier()
        turns_payload: list[dict[str, Any]] = []
        for turn in tracker.get_all_turns():
            mutations: list[dict[str, Any]] = []
            for mutation in turn.mutations:
                projected = project_mutation_endpoints(
                    mutation.path,
                    mutation.operation,
                    mutation.old_path,
                    before_hash=mutation.before_hash,
                    before_skip=mutation.before_skip,
                    classifier=classifier,
                )
                if projected is None:
                    continue
                # Exact stored key: resolving the path here would call realpath
                # on the event loop and could follow a redirected source dir.
                source_snapshot = (
                    tracker.log.snapshots.get(MutationLog.snapshot_key(projected.path, turn.period_index))
                    if projected.source_delete
                    else None
                )
                mutations.append(_mutation_payload(mutation, projected, source_snapshot))
            turns_payload.append(
                {
                    # The chat turn's mutation period is numbered, not indexed by
                    # turn identity, so the id is resolved through the registry.
                    # An ambiguous or unmatched ordinal reports null rather than
                    # guessing: the tracker keeps same-numbered periods, and its
                    # last one is not necessarily this period's owner.
                    "turnNumber": turn.turn_id,
                    "turnId": _turn_id_for_ordinal(records, turn.turn_id),
                    "mutationCount": len(mutations),
                    "mutations": mutations,
                }
            )
        return {
            "sessionId": session_id,
            "currentTurn": engine.current_turn_number,
            "availableRollbackTurns": engine.available_rollback_turns(),
            "turns": turns_payload,
            "files": [
                {
                    "path": path,
                    "beforeHash": diff.before,
                    "afterHash": diff.after,
                    "operation": net_operation(diff).value,
                    # Folded provenance badges: a peer session also wrote
                    # this path / the net change includes window-diff
                    # inference.  Foreign-only paths are excluded from
                    # this net-level list entirely (raw turn payloads
                    # keep them).
                    "contested": diff.contested,
                    "inferred": diff.inferred,
                }
                for path, diff in visible_summary(list(file_summary.items()), classifier)
            ],
        }

    async def _request_input(
        self, session_id: str, event: QuestionToUser | WorkflowNodeAskUser, *, workflow_run_id: str | None = None
    ) -> None:
        client = self._client_or_error()
        session = self._manager.get(session_id)
        events = session.events
        loop = asyncio.get_running_loop()
        cancel_future: asyncio.Future[None] = loop.create_future()
        cancel_key = (session_id, event.request_id)
        self._install_pending_cancel(
            self._pending_input_cancels,
            self._input_cancel_tombstones,
            cancel_key,
            cancel_future,
        )

        async def _request(params: dict[str, Any]) -> object | None:
            if cancel_future.done() or self._input_unsupported:
                return None
            request_task = asyncio.create_task(client.ext_method("chrys/request_input", params))
            try:
                done, _pending = await asyncio.wait(
                    {request_task, cancel_future},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if cancel_future in done:
                    # Cancelling a local RPC task cannot dismiss a remote question.
                    if request_task.done():
                        return None
                    if workflow_run_id:
                        await client.ext_notification(
                            "chrys/workflow_event",
                            {
                                "kind": "input_withdrawn",
                                "sessionId": session_id,
                                "workflowSessionId": event.session_id,
                                "runId": workflow_run_id,
                                "requestId": event.request_id,
                            },
                        )
                    else:
                        await client.ext_notification(
                            "chrys/input_withdrawn", {"sessionId": session_id, "requestId": event.request_id}
                        )
                    return None
                try:
                    return request_task.result()
                except RequestError as exc:
                    # Older clients implement the callback without advertising it.
                    if exc.code == -32601 and self._client is client:
                        self._input_unsupported = True
                    return None
                except asyncio.CancelledError:
                    # Only the client callback died; the prompt itself keeps
                    # running and reads this as "no answer". Cancellation of
                    # this coroutine propagates out of the wait above so an
                    # owner tearing the prompt down never sees a synthetic
                    # response.
                    return None
            except Exception:
                return None
            finally:
                if request_task.done():
                    _observe_task_exception(request_task)
                else:
                    request_task.cancel()
                    request_task.add_done_callback(_observe_task_exception)

        try:
            response = await _request(
                {
                    "sessionId": session_id,
                    "requestId": event.request_id,
                    "questions": [_request_input_question_payload(item) for item in event.questions],
                    "callerName": event.node_id if isinstance(event, WorkflowNodeAskUser) else event.caller_name,
                }
            )
        finally:
            self._pending_input_cancels.pop(cancel_key, None)
        outcome = validate_request_input_response(response, questions=event.questions)
        answers = outcome if not cancel_future.done() and isinstance(outcome, tuple) else None
        if isinstance(event, WorkflowNodeAskUser):
            await events.respond(
                WorkflowNodeAnswer(
                    session_id=event.session_id,
                    run_id=event.run_id,
                    node_id=event.node_id,
                    activation_id=event.activation_id,
                    request_id=event.request_id,
                    answers=answers or (),
                    cancelled=answers is None,
                )
            )
            return
        response_event = AskUserResponse(request_id=event.request_id, answers=answers, cancelled=answers is None)
        response_event.session_id = event.session_id or session_id
        await events.respond(response_event)

    async def _request_permission(
        self,
        session_id: str,
        event: ApprovalRequest,
        *,
        reason: str = "",
        bridge: AcpEventBridge | None = None,
    ) -> None:
        client = self._client_or_error()
        remember: ReuseChoice = ""
        session = self._manager.get(session_id)
        events = session.events
        if event.human_only and self._legacy_chrys_permission_client:
            await events.respond(
                ApprovalResponse(
                    request_id=event.request_id,
                    approved=False,
                    outcome="error",
                    reason="This ACP client must be updated to handle requests that require human approval.",
                    session_id=event.session_id or session_id,
                )
            )
            return
        display_args = event.args
        folder = ""
        if event.presentation_kind in _SANDBOX_GRANT_KINDS and event.reuse_offer and event.reuse_offer.targets:
            folder = surrogate_safe_text(event.reuse_offer.targets[0])
            display_args = {**display_args, "grant_folder": folder}
        if event.file_referent is not None:
            display_args = {**display_args, "symlink_referent": event.file_referent}
        confirmations = session.hook_confirmations
        prefix, owner = child_permission_identity(event, confirmations.aliases if confirmations else None)
        kind = acp_tool_kind(event.tool_kind, event.tool_name)
        content = None
        if owner and kind == "edit":
            # Some clients show only the body for edit permissions, even with a title.
            path = event.args.get("path")
            target = f" {path}" if isinstance(path, str) else ""
            content = [tool_content(text_block(f"{prefix}{event.tool_name}{target}"))]
        tool_call = acp_schema.ToolCallUpdate(
            toolCallId=_permission_id(event),
            title=prefix
            + tool_call_title(event.tool_name, event.tool_kind, event.args, intent_summary=event.intent_summary),
            kind=kind,
            status="pending",
            content=content,
            rawInput=to_json_object(display_args),
            rawOutput=reason or None,
            field_meta=with_chrys_metadata(
                None,
                {
                    "toolName": event.tool_name,
                    "toolKind": event.tool_kind or event.presentation_kind,
                    **owner,
                    **({"originalCallId": event.call_id} if owner and event.call_id else {}),
                    **({"approvalRequestId": event.request_id} if event.request_id else {}),
                    **({"humanOnly": True} if event.human_only else {}),
                },
            ),
        )
        loop = asyncio.get_running_loop()
        cancel_future: asyncio.Future[None] = loop.create_future()
        cancel_key = (session_id, event.request_id)
        already_cancelled = self._install_pending_cancel(
            self._pending_permission_cancels,
            self._permission_cancel_tombstones,
            cancel_key,
            cancel_future,
        )
        if already_cancelled:
            # The wait died before we could ask: sending the request anyway
            # would render a stale dialog on the client (nothing revokes it).
            await events.respond(
                ApprovalResponse(
                    request_id=event.request_id,
                    approved=False,
                    outcome="cancelled",
                    reason="ACP permission request was cancelled.",
                    session_id=event.session_id or session_id,
                )
            )
            return
        request_task = asyncio.create_task(
            client.request_permission(
                session_id=session_id,
                tool_call=tool_call,
                options=[
                    acp_schema.PermissionOption(
                        optionId=_ALLOW_OPTION_ID,
                        name="Allow once",
                        kind="allow_once",
                    ),
                    *(
                        [
                            acp_schema.PermissionOption(
                                optionId=_ALLOW_SESSION_OPTION_ID,
                                name=f"Allow this folder for the session ({sanitize_legacy_scalar(folder)})",
                                kind="allow_always",
                            )
                        ]
                        if folder
                        else []
                    ),
                    acp_schema.PermissionOption(
                        optionId=_REJECT_OPTION_ID,
                        name="Reject once",
                        kind="reject_once",
                    ),
                ],
            )
        )
        self._pending_permission_tasks[cancel_key] = request_task
        approved = False
        try:
            try:
                done, _pending = await asyncio.wait(
                    {request_task, cancel_future},
                    # asyncio.wait uses None for an unlimited, still-cancellable wait.
                    timeout=self._permission_timeout_seconds or None,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if cancel_future in done:
                    outcome = "cancelled"
                    reason_text = "ACP permission request was cancelled."
                elif request_task not in done:
                    outcome = "timeout"
                    reason_text = "ACP permission request timed out."
                else:
                    try:
                        choice = request_task.result().outcome
                    except asyncio.CancelledError:
                        outcome = "cancelled"
                        reason_text = "ACP permission request failed or was cancelled."
                    else:
                        if isinstance(choice, acp_schema.DeniedOutcome):
                            outcome = "cancelled"
                            reason_text = "ACP permission request was cancelled."
                        elif (
                            folder
                            and isinstance(choice, acp_schema.AllowedOutcome)
                            and choice.option_id == _ALLOW_SESSION_OPTION_ID
                        ):
                            outcome = "user"
                            approved = True
                            remember = "EXACT_SESSION"
                            reason_text = ""
                        elif isinstance(choice, acp_schema.AllowedOutcome) and choice.option_id in {
                            _ALLOW_OPTION_ID,
                            _REJECT_OPTION_ID,
                        }:
                            outcome = "user"
                            approved = choice.option_id == _ALLOW_OPTION_ID
                            reason_text = "" if approved else "Rejected by ACP client."
                        else:
                            outcome = "error"
                            reason_text = "ACP client returned an unknown permission option."
            except asyncio.CancelledError:
                raise
            except Exception:
                outcome = "error"
                reason_text = "ACP permission request failed or was cancelled."
            finally:
                if self._pending_permission_tasks.get(cancel_key) is request_task:
                    self._pending_permission_tasks.pop(cancel_key, None)
                if request_task.done():
                    _observe_task_exception(request_task)
                else:
                    request_task.cancel()
                    request_task.add_done_callback(_observe_task_exception)

            if (
                approved
                and not owner
                and bridge is not None
                and (resume_update := bridge.resume_tool_call_update(event.call_id)) is not None
            ):
                if cancel_future.done():
                    approved = False
                    outcome = "cancelled"
                    reason_text = "ACP permission request was cancelled."
                    remember = ""
                else:
                    resume_task = asyncio.create_task(
                        client.session_update(session_id=session_id, update=resume_update)
                    )
                    try:
                        resume_done, _resume_pending = await asyncio.wait(
                            {resume_task, cancel_future},
                            timeout=_RESUME_TOOL_CARD_TIMEOUT_SECONDS,
                            return_when=asyncio.FIRST_COMPLETED,
                        )
                        if cancel_future in resume_done:
                            approved = False
                            outcome = "cancelled"
                            reason_text = "ACP permission request was cancelled."
                            remember = ""
                        elif resume_task in resume_done:
                            try:
                                resume_task.result()
                            except asyncio.CancelledError:
                                logger.debug(
                                    "Cancelled while restoring tool card %s to in_progress",
                                    event.call_id,
                                    exc_info=True,
                                )
                            except Exception:
                                logger.debug(
                                    "Failed to restore tool card %s to in_progress",
                                    event.call_id,
                                    exc_info=True,
                                )
                        else:
                            logger.debug(
                                "Timed out restoring tool card %s to in_progress",
                                event.call_id,
                            )
                    finally:
                        if resume_task.done():
                            _observe_task_exception(resume_task)
                        else:
                            resume_task.cancel()
                            resume_task.add_done_callback(_observe_task_exception)
        finally:
            if self._pending_permission_cancels.get(cancel_key) is cancel_future:
                self._pending_permission_cancels.pop(cancel_key, None)
        try:
            await events.respond(
                ApprovalResponse(
                    request_id=event.request_id,
                    approved=approved,
                    outcome=outcome,
                    reason=reason_text,
                    session_id=event.session_id or session_id,
                    remember_choice=remember,
                )
            )
        finally:
            if owner:
                await settle_permission_card(
                    client, session_id, tool_call.tool_call_id, "completed" if approved else "failed"
                )

    def _client_or_error(self) -> Client:
        if self._client is None:
            raise internal_error({"details": "ACP client connection is not ready."})
        return self._client

    def _cancel_pending_waits(self, session_id: str) -> None:
        self._plugin_previews.pop(session_id, None)
        self._cancel_interaction_waits(session_id)

    def _cancel_interaction_waits(self, session_id: str) -> None:
        self._resolve_pending_cancels(self._pending_input_cancels, session_id)
        self._resolve_pending_cancels(self._pending_permission_cancels, session_id)

    @staticmethod
    def _deliver_or_record_cancellation(
        pending_cancels: dict[tuple[str, str], asyncio.Future[None]],
        tombstones: set[tuple[str, str]],
        key: tuple[str, str],
    ) -> None:
        future = pending_cancels.get(key)
        if future is None:
            tombstones.add(key)
        elif not future.done():
            future.set_result(None)

    @staticmethod
    def _install_pending_cancel(
        pending_cancels: dict[tuple[str, str], asyncio.Future[None]],
        tombstones: set[tuple[str, str]],
        key: tuple[str, str],
        future: asyncio.Future[None],
    ) -> bool:
        """Install a waiter and consume an early cancellation without an await gap.

        Returns True when an early-cancellation tombstone was consumed: the
        wait is already dead, so the caller must not send the client a
        request nobody is waiting on.
        """
        if key in tombstones:
            tombstones.remove(key)
            future.set_result(None)
            return True
        pending_cancels[key] = future
        return False

    def _clear_cancellation_state(self, session_id: str) -> None:
        self._session_pending_approvals.pop(session_id, None)
        self._cancel_pending_waits(session_id)
        self._drop_session_tombstones(session_id)

    def _drop_session_tombstones(self, session_id: str) -> None:
        self._input_cancel_tombstones = {key for key in self._input_cancel_tombstones if key[0] != session_id}
        self._permission_cancel_tombstones = {key for key in self._permission_cancel_tombstones if key[0] != session_id}

    @staticmethod
    def _resolve_pending_cancels(
        pending_cancels: dict[tuple[str, str], asyncio.Future[None]],
        session_id: str,
    ) -> None:
        for (pending_session_id, _request_id), future in list(pending_cancels.items()):
            if pending_session_id == session_id and not future.done():
                future.set_result(None)

    @staticmethod
    def _reject_additional_directories(additional_directories: list[str] | None) -> None:
        if additional_directories:
            raise invalid_params(
                {"details": f"additionalDirectories are not supported by {APP_DISPLAY_NAME} ACP phase 1."}
            )


def _workspace_markdown(message: MessageRef) -> str:
    if message.definition.multiline:
        heading, _, commands = format_message(message).partition("\n")
        return f"{heading}\n\n```text\n{commands}\n```"
    args: dict[str, Any] = {}
    for key, value in message.args:
        if isinstance(value, DisplayPath):
            text = sanitize_legacy_scalar(surrogate_safe_text(value.value))
            ticks = "`" * (1 + max((len(run) for run in re.findall(r"`+", text)), default=0))
            args[key] = (
                f"{ticks} {text} {ticks}" if text.startswith("`") or text.endswith("`") else f"{ticks}{text}{ticks}"
            )
        elif isinstance(value, str):
            escaped = re.sub(r"[\\`*_<>\[\]#&!~|]", r"\\\g<0>", value)
            args[key] = re.sub(r"^(\d*)([.+)-])(?=\s)", r"\1\\\2", escaped)
        else:
            args[key] = value
    template = re.sub(r"[<>]", r"\\\g<0>", message.definition.fallback)
    return format_message(message.definition.bind(**args), template)


def _request_error(
    exc: Exception,
    *,
    usage: dict[str, int] | None = None,
    session_usage: dict[str, int] | None = None,
    turn_id: str | None = None,
    turn_number: int | None = None,
) -> RequestError:
    """Map an exception to a RequestError, carrying the turn's own figures.

    ``usage`` is this turn's spend and ``session_usage`` the session total;
    both are omitted when the turn never started, so a caller can tell "no
    turn ran" from "a turn ran and spent nothing". The message is the
    exception's own text, as ``data["details"]`` holds it.
    """
    extra: dict[str, object] = {}
    if usage is not None:
        extra["usage"] = usage
    if session_usage is not None:
        extra["sessionUsage"] = session_usage
    if turn_id is not None:
        extra["turnId"] = turn_id
    if turn_number is not None:
        extra["turnNumber"] = turn_number
    if isinstance(exc, RequestError):
        if not extra:
            return exc
        data = dict(exc.data) if isinstance(exc.data, dict) else {}
        data.update(extra)
        return RequestError(exc.code, str(exc), data)
    if isinstance(exc, AcpSessionError):
        payload: dict[str, object] = {"details": str(exc), **extra}
        # A long diagnostic keeps its whole text in ``details``; the shorter
        # wording is what survives the one-line message unchanged.
        if exc.short_message:
            payload["message"] = exc.short_message
        return invalid_params(payload)
    details = str(exc)
    details = f"{type(exc).__name__}: {details}" if details else type(exc).__name__
    return internal_error({"details": details, **extra})


def _validated_message_id(message_id: str | None) -> str:
    """The id of the user message this prompt opens, as ACP will report it back.

    ACP requires a UUID here and lets the client omit it; either way the turn
    owns an id, because the turn registry records it and replay reports it as
    the turn's ``userMessageId``. A value that cannot be replayed identically
    is refused rather than stored.
    """
    if message_id is None:
        return str(uuid.uuid4())
    try:
        uuid.UUID(message_id)
    except ValueError as exc:
        raise invalid_params({"details": "messageId must be a UUID."}) from exc
    # Clients correlate messages by the supplied string, including its case.
    return message_id


def _turn_usage(baseline: dict[str, int] | None, cumulative: dict[str, int] | None) -> dict[str, int] | None:
    """This turn's spend: the session total minus the snapshot taken at admission.

    Every quantity is clamped at zero. The counter is a session total, and a
    concurrent mutation of the session's history can move it backwards; a
    negative delta would then read as a refund, which no turn can produce.
    The turn's own value is only meaningful once both snapshots exist — a
    request refused before the turn started has no spend to report.
    """
    if baseline is None or cumulative is None:
        return None
    return {key: max(0, value - baseline.get(key, 0)) for key, value in cumulative.items()}


def _prompt_usage_payload(event: UsageUpdate) -> dict[str, int]:
    """Return strict cumulative ACP spend aliases from one locked engine snapshot."""
    payload = {
        "inputTokens": max(0, event.total_session_input_tokens),
        "outputTokens": max(0, event.total_session_output_tokens),
        "totalTokens": max(0, event.total_session_tokens),
    }
    if event.total_session_cache_hit_tokens is not None:
        payload["cachedReadTokens"] = max(0, event.total_session_cache_hit_tokens)
    return payload


async def _ask_during_turn(waits: set[asyncio.Task[None]] | None, request: Coroutine[Any, Any, None]) -> None:
    """Register cancellation synchronously. Only waiting for the human leaves the serial stream."""
    if waits is None:
        await request
        return
    task = asyncio.create_task(request, eager_start=True)
    waits.add(task)
    task.add_done_callback(waits.discard)
    task.add_done_callback(_observe_task_exception)


def _permission_id(event: ApprovalRequest) -> str:
    if event.origin and event.origin.kind == "sub_agent":
        return f"subagent-permission-{event.request_id}"
    if event.origin and event.origin.kind == "workflow_node":
        return f"workflow-permission-{event.request_id}"
    return event.call_id or event.request_id


def _observe_task_exception(task: asyncio.Task[Any]) -> None:
    if task.cancelled():
        return
    with contextlib.suppress(Exception):
        task.exception()


def _runtime_details_payload(details: AgentRuntimeDetails) -> dict[str, Any]:
    """Preserve the native skill wire shape across snapshots and notifications."""
    payload = jsonable_dataclass(details)
    for skill in payload.get("skill_details", []):
        if not skill.get("qualified_route"):
            skill.pop("qualified_route", None)
    return payload


def _runtime_update_payload(event: AgentRuntimeUpdated) -> dict[str, Any]:
    return {
        "modelProfileId": event.model_profile_id,
        "maxContextTokens": event.max_context_tokens,
        "toolNames": event.tool_names,
        "skillNames": event.skill_names,
        "memoryFiles": event.memory_files,
        "runtimeDetails": _runtime_details_payload(event.runtime_details),
    }


def _rollback_result_payload(event: RollbackResult) -> dict[str, Any]:
    return {
        "sessionId": event.session_id,
        "targetTurn": event.target_turn,
        "rolledBackUserText": event.rolled_back_user_text,
        "filesReverted": event.files_reverted,
        # Identities of the turns the rollback discarded, in the order they
        # ran. A client that labelled its transcript by turn joins on these;
        # the ids are never reused, so the discarded turns stay identifiable.
        "supersededTurnIds": list(event.superseded_turn_ids),
        "restoreResults": [
            {
                "path": result.path,
                "outcome": result.outcome.value,
                "reason": result.reason,
                "changed": result.changed,
                "ok": result.ok,
            }
            for result in event.restore_results
        ],
        # Files the rollback plan dropped, with a RollbackExclusionReason
        # value ("unrestorable" / "move_poisoned" / ...) — never silent.
        "exclusions": [{"path": path, "reason": reason} for path, reason in event.exclusions],
        # Include recovery notices as well as plan advisories.
        "warnings": list(event.warnings),
    }


def _profile_switched_payload(event: ProfileSwitched, *, session_id: str) -> dict[str, Any]:
    return {
        "sessionId": session_id,
        "fromProfile": event.from_profile,
        "toProfile": event.to_profile,
        "fromDisplayName": event.from_display_name,
        "toDisplayName": event.to_display_name,
        "messageCount": event.message_count,
        "modelProfileId": event.model_profile_id,
        "maxContextTokens": event.max_context_tokens,
        "toolNames": event.tool_names,
        "skillNames": event.skill_names,
        "subAgentToolNames": event.sub_agent_tool_names,
        "memoryFiles": event.memory_files,
        "runtimeDetails": _runtime_details_payload(event.runtime_details),
    }


def _turn_id_for_ordinal(records: Sequence[TurnRecord], turn_number: int) -> str | None:
    """The turn identity registered for *turn_number*, or ``None``.

    ``None`` means "this session cannot say which turn ran under that
    number" — several records share the ordinal (the runtime and the saved
    counter drifted apart), or none does. Callers report the ordinal and the
    mutation data regardless; only the identity is withheld.
    """
    matches = [record for record in records if record.turn_number == turn_number]
    return matches[0].turn_id if len(matches) == 1 else None


def _mutation_payload(
    mutation: Any, projected: ProjectedEndpoints, source_snapshot: FileSnapshot | None = None
) -> dict[str, Any]:
    if projected.source_delete:
        # A move into reserved memory shows its ordinary source deletion; use
        # that turn's source snapshot and never the hidden target's hashes.
        before_hash = source_snapshot.content_hash if source_snapshot is not None else None
        before_skip = source_snapshot.skip_reason if source_snapshot is not None else None
        after_hash = None
        after_skip = None
    else:
        before_hash = mutation.before_hash
        before_skip = mutation.before_skip
        after_hash = mutation.after_hash
        after_skip = mutation.after_skip
    return {
        "path": projected.path,
        "operation": projected.operation.value,
        "source": mutation.source.value,
        "toolCallId": mutation.tool_call_id,
        "timestamp": mutation.timestamp,
        "oldPath": projected.old_path,
        "beforeHash": before_hash,
        "afterHash": after_hash,
        # Why a side's content backup was withheld ("too_large" /
        # "binary"), or None when the hash is real / the file was absent.
        "beforeSkip": before_skip.value if before_skip else None,
        "afterSkip": after_skip.value if after_skip else None,
        # Attribution confidence ("proven" / "assumed" / "foreign") and
        # peer-conflict flag.  Raw turn payloads stay unfiltered —
        # foreign rows remain present so clients can filter or badge
        # themselves (net-level lists exclude them instead).
        "provenance": mutation.provenance.value if mutation.provenance else None,
        "contested": mutation.contested,
    }


def _diff_entry_payload(entry: DiffFileEntry, *, single_file: bool, include_content: bool = True) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "path": entry.path,
        "operation": entry.operation.value,
        "beforeHash": entry.before_hash,
        "afterHash": entry.after_hash,
        "bytesChanged": entry.bytes_changed,
        "contested": entry.contested,
        "inferred": entry.inferred,
    }
    if single_file or not include_content:
        payload["relPath"] = entry.rel_path
    if include_content:
        payload.update(beforeText=entry.before_text, afterText=entry.after_text, isBinary=entry.is_binary)
        if single_file:
            payload["encoding"] = entry.encoding
    if entry.content_omitted:
        payload["contentUnavailable"] = True
    return payload


def _declares_sub_agent_pause(capabilities: acp_schema.ClientCapabilities | None) -> bool:
    """Whether the client's handshake says it answers paused subagents: ``_meta.chrys.subAgentPause: true``."""
    meta = capabilities.field_meta if capabilities is not None else None
    chrys = meta.get("chrys") if isinstance(meta, dict) else None
    return isinstance(chrys, dict) and chrys.get("subAgentPause") is True


def _event_session_id(event: Event, fallback: str) -> str:
    value = event.session_id
    return value if isinstance(value, str) and value else fallback


def _model_info_description(profile: dict[str, Any]) -> str | None:
    parts = [str(profile[key]) for key in ("provider", "modelId") if profile.get(key)]
    return " · ".join(parts) or None


def _string_param(params: dict[str, Any], key: str) -> str:
    value = params.get(key, "")
    return value if isinstance(value, str) else ""


def _optional_string_param(params: dict[str, Any], key: str) -> str | None:
    value = params.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise invalid_params({"details": f"{key} must be a string."})
    return value


def _int_param(params: dict[str, Any], key: str) -> int:
    value = params.get(key)
    if type(value) is not int:
        raise invalid_params({"details": f"{key} must be an integer."})
    return value


def _optional_int_param(params: dict[str, Any], key: str) -> int | None:
    value = params.get(key)
    if value is None:
        return None
    if type(value) is not int:
        raise invalid_params({"details": f"{key} must be an integer."})
    return value


def _bool_param(params: dict[str, Any], key: str, *, default: bool) -> bool:
    value = params.get(key, default)
    if not isinstance(value, bool):
        raise invalid_params({"details": f"{key} must be a boolean."})
    return value


def _dict_param(params: dict[str, Any], key: str) -> dict[str, Any]:
    value = params.get(key)
    if isinstance(value, dict):
        return value
    raise invalid_params({"details": f"{key} must be an object."})


def _string_list_param(params: dict[str, Any], key: str) -> list[str] | None:
    value = params.get(key)
    if value is None:
        return None
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise invalid_params({"details": f"{key} must be a list of strings."})
    return value

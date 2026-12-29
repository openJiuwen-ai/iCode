# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ACP server projections of asynchronous child runs and their independent permission waits."""

from __future__ import annotations

import asyncio
import json
from typing import Any
from unittest.mock import AsyncMock

import pytest
from acp import schema as acp_schema
from acp.helpers import text_block

from chrys.app.acp.bridge import AcpEventBridge
from chrys.app.acp.history import replay_session_history, session_history_payload
from chrys.app.acp.hook_confirmations import confirmation_tool_call
from chrys.app.acp.server import ChrysAcpServer
from chrys.foundation.errors.display import DISPLAY_WITH_HINT
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    ApprovalCancelled,
    ApprovalRequest,
    ApprovalReviewed,
    AskUserTimedOut,
    HookConfirmationRequest,
    InvocationAborted,
    InvocationDelegationsDrained,
    InvocationPaused,
    InvocationProgress,
    InvocationSettled,
    InvocationStarted,
    InvocationSteered,
    InvocationToolCallResult,
    InvocationToolCallStart,
    QuestionToUser,
)
from chrys.foundation.models.ask_user import AskUserQuestion
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.platform.files import atomic_write_owner_only_text
from chrys.foundation.tool_kinds import KIND_FILESYSTEM_WRITE
from chrys.kernel import Content, Message
from chrys.orchestration.session_host import EndTurn
from chrys.service.context.providers.history import CompressedBlock
from chrys.service.session.message_metadata import TOOL_RESULT_METADATA_KEY
from chrys.service.session.sub_agent_logs import make_sub_agent_log_file_name, sessions_dir
from chrys.service.state.folds import FoldItem
from chrys.service.state.store import JsonFileStateStore, SessionTranscript
from tests.app.acp._server_fakes import _FakeClient, _FakeHost, _FakeManager
from tests.support.async_tasks import running_task
from tests.support.waiting import wait_for

_PARENT = InvocationOrigin("turn", "s1", "p1", None)
_A = InvocationOrigin("sub_agent", "s1", "111111aaaaaa", _PARENT)
_B = InvocationOrigin("sub_agent", "s1", "111111bbbbbb", _PARENT)
_C = InvocationOrigin("sub_agent", "s1", "111111cccccc", _PARENT)


def _start(origin: InvocationOrigin, call: str) -> InvocationStarted:
    return InvocationStarted(
        origin=origin, session_id="s1", parent_call_id=call, tool_name="check", agent_name="Checker", asynchronous=True
    )


def _receipt(origin: InvocationOrigin) -> dict[str, object]:
    return {"sub_agent_async": True, "sub_agent_invocation_id": origin.invocation_id, "sub_agent_alias": "check"}


def test_standard_pause_note_uses_safe_hint_and_falls_back_to_pause_reason() -> None:
    bridge = AcpEventBridge()
    bridge.updates_for_event(_start(_A, "a"))
    event = InvocationPaused(
        origin=_A,
        parent_call_id="a",
        agent_name="Checker",
        reason="framework_exc",
        last_error="Subagent execution failed.",
        last_error_display=DISPLAY_WITH_HINT.bind(message="Quota exhausted.", hint="Check your balance."),
    )
    [note] = bridge.updates_for_event(event)
    assert note.raw_output == "Sub-agent Checker paused: Quota exhausted. Check your balance."
    [stalled] = bridge.updates_for_event(
        InvocationPaused(
            origin=_A,
            parent_call_id="a",
            agent_name="Checker",
            reason="stream_stall",
            last_error="Subagent execution failed.",
        )
    )
    assert "stream stall" in stalled.raw_output.lower()


async def test_same_profile_settles_by_run_id_only_and_drain_patches_omit_content() -> None:
    host = _FakeHost(event_bus=EventBus())
    client = _FakeClient()
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)
    server.on_connect(client)
    bridge = AcpEventBridge()
    for origin, call in ((_A, "a"), (_B, "b"), (_C, "c")):
        await server._handle_event(
            "s1",
            InvocationToolCallStart(origin=_PARENT, call_id=call, tool_name="sub_agent", tool_kind="sub_agent"),
            bridge,
            {},
        )
        await server._handle_event("s1", _start(origin, call), bridge, {})
    first = InvocationSettled(
        origin=_B, parent_call_id="b", tool_name="check", status="completed", card_text="approved"
    )
    second = InvocationSettled(
        origin=_A, parent_call_id="a", tool_name="check", status="cancelled", cancel_source="parent"
    )
    drained = InvocationDelegationsDrained(origin=_PARENT, settlements=(first, second), unsent_ids=(_B.invocation_id,))
    for event in (
        InvocationToolCallResult(origin=_PARENT, call_id="a", result="receipt-a", metadata=_receipt(_A)),
        InvocationAborted(origin=_A, last_error="premature error"),
        first,
        InvocationPaused(origin=_B, parent_call_id="b", last_error="late failure"),
        InvocationToolCallResult(origin=_PARENT, call_id="b", result="receipt-b", metadata=_receipt(_B)),
        InvocationProgress(origin=_A, parent_call_id="a", stopping=True),
        InvocationPaused(origin=_A, parent_call_id="a", last_error="after stopping"),
        drained,
        InvocationSteered(origin=_PARENT),
        second,
    ):
        await server._handle_event("s1", event, bridge, {})
    updates = [n.update for n in client.updates]
    terminals = [u for u in updates if u.status in {"completed", "failed"}]
    assert [(u.tool_call_id, u.status, u.field_meta["chrys"]["status"]) for u in terminals] == [
        ("b", "completed", "completed"),
        ("a", "failed", "cancelled"),
        ("c", "failed", "unknown"),
    ]
    assert terminals[0].raw_output == "approved"
    assert terminals[1].field_meta["chrys"]["cancelSource"] == "parent"
    (patch,) = [u for u in updates if u.status is None]
    assert patch.tool_call_id == "b"
    assert patch.field_meta["chrys"] == {"runId": _B.invocation_id, "reportUnsent": True}
    assert "content" not in patch.model_fields_set
    assert "receipt-" not in str(updates)
    methods = [name for name, _ in client.ext_notifications]
    assert methods.count("chrys/sub_agent_settled") == 2
    assert methods.count("chrys/sub_agent_cascade_aborted") == 1
    assert "chrys/sub_agent_aborted" not in methods
    assert "chrys/sub_agent_paused" not in methods


@pytest.mark.parametrize("judging", [False, True])
async def test_parallel_child_decisions_never_block_sibling_or_resume_parent(judging: bool) -> None:
    release = asyncio.Event()

    async def allow(_session: str, _card: Any) -> acp_schema.RequestPermissionResponse:
        await release.wait()
        return acp_schema.RequestPermissionResponse(
            outcome=acp_schema.AllowedOutcome(outcome="selected", optionId="allow")
        )

    async def blocked_input(*_args: Any) -> None:
        await asyncio.Future()

    bus = EventBus()
    host = _FakeHost(event_bus=bus, outcome=EndTurn())
    manager = _FakeManager(host)
    client = _FakeClient(permission_responder=allow, input_responder=blocked_input)
    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(client)
    await server._watch_nested_wait_cancellations(manager._session)
    starts = [_start(_A, "a"), _start(_B, "b"), _start(_C, "c")]
    for start in starts:
        await bus.publish(start)
    paused = InvocationPaused(origin=_C, parent_call_id="c")
    host.events = [
        InvocationToolCallStart(origin=_PARENT, call_id="collision", tool_name="bash"),
        *starts,
        ApprovalRequest(origin=_A, session_id="s1", request_id="a", tool_name="bash", judging=judging),
        *([ApprovalReviewed(origin=_A, session_id="s1", request_id="a", approved=False)] if judging else []),
        ApprovalRequest(
            origin=_B,
            session_id="s1",
            request_id="b",
            tool_name="edit_file",
            tool_kind=KIND_FILESYSTEM_WRITE,
            args={"path": "second.py"},
            intent_summary="Fix tests",
            call_id="collision",
        ),
        QuestionToUser(session_id="s1", request_id="q", questions=(AskUserQuestion("Proceed?"),)),
        paused,
        InvocationSettled(origin=_C, parent_call_id="c", status="completed", card_text="finished"),
    ]

    def statuses() -> list[tuple[str, str]]:
        return [
            (n.update.tool_call_id, n.update.status)
            for n in client.updates
            if isinstance(n.update, acp_schema.ToolCallProgress)
        ]

    async with running_task(server.prompt([text_block("go")], session_id="s1")) as turn:
        await wait_for(
            lambda: len(client.permission_requests) == 2 and client.input_requests and ("c", "completed") in statuses()
        )
        assert not turn.done()
        one, two = [r.tool_call for r in client.permission_requests]
        assert one.tool_call_id == "subagent-permission-a"
        assert two.tool_call_id == "subagent-permission-b"
        assert one.field_meta["chrys"]["runId"] == _A.invocation_id
        assert two.field_meta["chrys"]["runId"] == _B.invocation_id
        assert one.title != two.title and "check" in one.title
        assert two.kind == "edit" and two.raw_input == {"path": "second.py"}
        assert two.content is not None
        (block,) = two.content
        assert "check" in block.content.text and _B.invocation_id in block.content.text
        assert "second.py" in block.content.text
        if judging:
            (review,) = [args for name, args in client.ext_notifications if name == "chrys/approval_reviewed"]
            assert review["toolCallId"] == one.tool_call_id and review["runId"] == _A.invocation_id
        (pause,) = [args for name, args in client.ext_notifications if name == "chrys/sub_agent_paused"]
        assert pause["pauseEventId"] == paused.event_id
        await server.ext_method(
            "sub_agent/retry",
            {"sessionId": "s1", "invocationId": _C.invocation_id, "pauseEventId": pause["pauseEventId"]},
        )
        assert manager.sub_agent_pause_ids == [paused.event_id]
        await bus.publish(ApprovalCancelled(session_id="s1", request_id="a"))
        await wait_for(lambda: (one.tool_call_id, "failed") in statuses())
        assert not turn.done()
        await bus.publish(AskUserTimedOut(session_id="s1", request_id="q"))
        await wait_for(
            lambda: ("chrys/input_withdrawn", {"sessionId": "s1", "requestId": "q"}) in client.ext_notifications
        )
        release.set()
        await asyncio.wait_for(turn, 5)
    assert statuses().count((one.tool_call_id, "failed")) == statuses().count((two.tool_call_id, "completed")) == 1
    assert not any(call == "collision" for call, _ in statuses())
    assert not server._pending_permission_tasks and not server._pending_input_cancels
    await manager._session.close_hook_confirmations()


async def test_workflow_child_permissions_identify_both_node_and_delegation() -> None:
    server = ChrysAcpServer(_FakeManager(_FakeHost(event_bus=EventBus())), initial_vision=False)
    client = _FakeClient()
    server.on_connect(client)
    for node_id in ("left", "right"):
        node = InvocationOrigin("workflow_node", "workflow", node_id, None)
        child = InvocationOrigin("sub_agent", "workflow", f"child-{node_id}", node)
        tool = ApprovalRequest(
            session_id="workflow", origin=child, request_id=node_id, tool_name="read", caller_name="Checker"
        )
        hook = HookConfirmationRequest(
            session_id="workflow",
            origin=child,
            request_id=node_id,
            operation_id="op",
            revision=1,
            run_id="hook-run",
            hook_id="policy",
            subject="tool",
            caller_name="Checker",
        )
        await server._request_permission("s1", tool)
        for card in (client.permission_requests[-1].tool_call, confirmation_tool_call(hook)):
            owner = card.field_meta["chrys"]
            assert (owner["workflowSessionId"], owner["invocationId"]) == ("workflow", node_id)
            assert (owner["runId"], owner["profile"]) == (child.invocation_id, "Checker")


async def test_hook_identity_uses_child_not_hook_run() -> None:
    bus = EventBus()
    manager = _FakeManager(_FakeHost(event_bus=bus))
    server = ChrysAcpServer(manager, initial_vision=False)
    client = _FakeClient()
    server.on_connect(client)
    await server._watch_nested_wait_cancellations(manager._session)
    await bus.publish(_start(_A, "a"))
    await bus.publish(
        HookConfirmationRequest(
            session_id="s1",
            request_id="h",
            operation_id="op",
            revision=1,
            run_id="hook-run",
            hook_id="policy",
            subject="tool",
            origin=_A,
        )
    )
    await wait_for(lambda: client.updates)
    (request,) = client.permission_requests
    assert request.tool_call.field_meta["chrys"] == {"profile": "check", "runId": _A.invocation_id}
    assert "check" in request.tool_call.title and "111111" in request.tool_call.title
    await manager._session.close_hook_confirmations()


@pytest.mark.parametrize("audit", [False, True])
async def test_folded_receipt_replays_from_audit_or_report_status_only(tmp_path, audit: bool) -> None:
    store = JsonFileStateStore(tmp_path / "sessions")
    call = Content.from_function_call(
        "one", "sub_agent", arguments={"action": "start", "profile": "check", "prompt": "task"}
    )
    result = Content.from_function_result("one", result="receipt")
    result.additional_properties[TOOL_RESULT_METADATA_KEY] = _receipt(_A)
    report = Message(
        "user",
        [
            "Subagent reports.\n"
            + json.dumps(
                [{"profile": "check", "run_id": _A.invocation_id, "status": "failed", "text": "clipped result"}]
            )
        ],
    )
    report.additional_properties[HistoryMarkerKind.SUB_AGENT_NOTICE_KEY] = "report"
    reminder = Message("user", ["internal reminder"])
    reminder.additional_properties[HistoryMarkerKind.SUB_AGENT_NOTICE_KEY] = "reminder"
    folded = [Message("user", ["Subagent reports."]), Message("assistant", [call]), Message("tool", [result]), reminder]
    fold = FoldItem("fold", "summary", 1, CompressedBlock("fold", folded), {"messages": [m.to_dict() for m in folded]})
    transcript = SessionTranscript(messages=[report.to_dict()], turns=[], folds=[fold])
    store.load_session_transcript = AsyncMock(return_value=transcript)
    if audit:
        path = sessions_dir(store.session_dir("s1")) / make_sub_agent_log_file_name("check", _A.invocation_id)
        # A plain write can give the Administrators group ownership on Windows.
        atomic_write_owner_only_text(
            path,
            json.dumps(
                {
                    "meta": {
                        "record_type": "sub_agent_session",
                        "sub_agent_async": True,
                        "tool_name": "check",
                        "invocation_id": _A.invocation_id,
                        "runner": "kernel",
                        "status": "completed",
                        "card_text": "approved",
                        "report_unsent": True,
                    },
                    "state": {},
                }
            ),
        )
    client = _FakeClient()
    await replay_session_history(client, store, "s1")
    human, start, finish = [n.update for n in client.updates]
    assert human.content.text == "Subagent reports."
    assert start.tool_call_id == finish.tool_call_id
    assert finish.status == ("completed" if audit else "failed")
    assert finish.raw_output == ("approved" if audit else "Details unavailable.")
    assert finish.field_meta["chrys"].get("reportUnsent", False) is audit
    history = session_history_payload("s1", transcript)
    assert not history["messages"] and len(history["compressedBlocks"][0]["messages"]) == 3
    assert "clipped result" not in str(history) and "internal reminder" not in str(history)


@pytest.mark.parametrize("ending", ["timeout", "stream_closed"])
async def test_only_shown_child_permissions_get_terminal_updates(ending: str) -> None:
    async def never_answer(*_args: Any) -> None:
        await asyncio.Future()

    bus = EventBus()
    host = _FakeHost(event_bus=bus, outcome=EndTurn())
    manager = _FakeManager(host)
    client = _FakeClient(permission_responder=never_answer)
    server = ChrysAcpServer(
        manager, initial_vision=False, permission_timeout_seconds=0.01 if ending == "timeout" else 0
    )
    server.on_connect(client)
    await server._watch_nested_wait_cancellations(manager._session)
    request = ApprovalRequest(session_id="s1", origin=_A, request_id="live", tool_name="read")
    await bus.publish(ApprovalCancelled(session_id="s1", request_id="early"))
    host.events = [
        ApprovalRequest(session_id="s1", origin=_B, request_id="early", tool_name="read"),
        ApprovalRequest(session_id="s1", origin=_B, request_id="auto", tool_name="read", judging=True),
        ApprovalReviewed(session_id="s1", origin=_B, request_id="auto", approved=True),
        request,
    ]
    if ending == "stream_closed":

        async def cut_short(_message: Any):
            for event in host.events:
                yield event
            await wait_for(lambda: client.permission_requests)
            host.last_turn_outcome = host.outcome

        host.iter_turn_events = cut_short
    await asyncio.wait_for(server.prompt([text_block("go")], session_id="s1"), 5)
    (permission,) = client.permission_requests
    (terminal,) = client.updates
    assert terminal.update.tool_call_id == permission.tool_call.tool_call_id == "subagent-permission-live"
    assert terminal.update.status == "failed"
    (review,) = [args for name, args in client.ext_notifications if name == "chrys/approval_reviewed"]
    assert review["toolCallId"] == "subagent-permission-auto"
    assert not server._pending_permission_cancels and not server._session_pending_approvals
    await manager._session.close_hook_confirmations()

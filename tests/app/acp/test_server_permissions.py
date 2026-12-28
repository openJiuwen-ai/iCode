# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for ACP permission bridging, pending-wait cancellation, and session teardown release ordering."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, create_autospec

import pytest
from acp import RequestError
from acp import schema as acp_schema
from acp.helpers import text_block

from chrys.app.acp.bridge import AcpEventBridge
from chrys.app.acp.content import ContentBlock, ConvertedPrompt
from chrys.app.acp.server import ChrysAcpServer
from chrys.app.acp.session_manager import AcpSessionManager, ManagedSession
from chrys.foundation.config.settings_store import load_settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    ApprovalCancelled,
    ApprovalRequest,
    ApprovalResponse,
    ApprovalReviewed,
    AskUserResponse,
    AskUserTimedOut,
    InvocationToolCallResult,
    InvocationToolCallStart,
    QuestionToUser,
    WorkflowNodeAskUser,
)
from chrys.foundation.models.ask_user import AskUserQuestion
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.orchestration.invoker.acp_protocol import AcpPermissionBroker
from chrys.orchestration.session_host import Cancelled, EndTurn
from chrys.service.approval.policy import ApprovalMode
from chrys.service.approval.turn_context import TurnContextHolder
from tests.app.acp._server_fakes import _FakeClient, _FakeHost, _FakeManager, _FakeSession
from tests.support.async_tasks import running_task, wait_for_completion, wait_for_started
from tests.support.waiting import DEFAULT_WAIT_TIMEOUT

# ACP carries the client's ``messageId`` as a UUID: the server rejects anything
# else with ``invalid_params`` before it starts a turn.
_CLIENT_MESSAGE_ID = "3f2504e0-4f89-11d3-9a0c-0305e82c3301"


@dataclass
class _BlockedPermission:
    """A prompt turn parked on an approval request the client never answers."""

    host: _FakeHost
    manager: _FakeManager
    server: ChrysAcpServer
    client: _FakeClient
    prompt_task: asyncio.Task[Any]
    responses: list[ApprovalResponse]


@asynccontextmanager
async def blocked_permission_prompt(
    *,
    text: str = "run",
    message_id: str | None = None,
    on_response: Callable[[ApprovalResponse], None] | None = None,
) -> AsyncIterator[_BlockedPermission]:
    """Start a turn whose permission request wedges in the client, and yield once it is pending.

    ``on_response`` runs inside the ``ApprovalResponse`` subscriber before the
    event is recorded, so delivery-ordering invariants can be asserted there.
    """
    started = asyncio.Event()

    async def _block_permission(_session_id: str, _tool_call: Any) -> acp_schema.RequestPermissionResponse:
        started.set()
        await asyncio.Future()
        raise AssertionError("unreachable after cancellation")

    host = _FakeHost(
        event_bus=EventBus(),
        events=[ApprovalRequest(request_id="r1", tool_name="bash", args={}, session_id="s1")],
        outcome=Cancelled(),
    )
    manager = _FakeManager(host)
    client = _FakeClient(permission_responder=_block_permission)
    server = ChrysAcpServer(manager, initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(client)
    responses: list[ApprovalResponse] = []

    async def _collect(event: ApprovalResponse) -> None:
        if on_response is not None:
            on_response(event)
        responses.append(event)

    await host.event_bus.subscribe(ApprovalResponse, _collect)
    async with running_task(server.prompt([text_block(text)], session_id="s1", message_id=message_id)) as prompt_task:
        await wait_for_started(started, prompt_task, description="client request started")
        yield _BlockedPermission(host, manager, server, client, prompt_task, responses)


@pytest.mark.anyio
async def test_session_tmp_cleanup_permission_identifies_deletion() -> None:
    host = _FakeHost(event_bus=EventBus())
    client = _FakeClient()
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(client)
    event = ApprovalRequest(
        request_id="r1",
        tool_name="delete_session_tmp",
        tool_kind="filesystem.write",
        args={"path": "/session/tmp/example.py"},
        session_id="s1",
    )
    await server._handle_event("s1", event, AcpEventBridge(), {})
    card = client.permission_requests[0].tool_call
    assert card.kind == "delete"
    assert card.title == "Delete /session/tmp/example.py"


@pytest.mark.anyio
async def test_manual_approval_request_bridges_to_acp_permission() -> None:
    host = _FakeHost(event_bus=EventBus())
    client = _FakeClient()
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(client)
    responses: list[ApprovalResponse] = []

    async def _collect(event: ApprovalResponse) -> None:
        responses.append(event)

    await host.event_bus.subscribe(ApprovalResponse, _collect)

    await server._handle_event(
        "s1",
        ApprovalRequest(
            request_id="r1",
            tool_name="bash",
            tool_kind="shell",
            args={"command": "rm file"},
            intent_summary="Run shell command",
            session_id="s1",
        ),
        AcpEventBridge(),
        {},
    )

    assert len(client.permission_requests) == 1
    tool_call = client.permission_requests[0].tool_call
    assert tool_call.tool_call_id == "r1"
    assert tool_call.title == "Run shell command"
    assert tool_call.kind == "execute"
    assert tool_call.field_meta == {"chrys": {"toolName": "bash", "toolKind": "shell", "approvalRequestId": "r1"}}
    assert len(responses) == 1
    assert responses[0].request_id == "r1"
    assert responses[0].approved is True
    assert responses[0].reason == ""
    assert responses[0].session_id == "s1"


@pytest.mark.parametrize(
    ("parent_mode", "interactive", "client_name", "advertises_support", "expected"),
    [
        (ApprovalMode.AUTO, True, "chrys", True, True),
        (ApprovalMode.BYPASS, True, "chrys", True, True),
        (ApprovalMode.BYPASS, False, "chrys", True, False),
        (ApprovalMode.AUTO, True, "chrys", False, False),
        (ApprovalMode.AUTO, True, "other-editor", False, True),
    ],
)
async def test_human_only_permission_survives_the_acp_bridge(
    parent_mode, interactive, client_name, advertises_support, expected
):
    child = _FakeHost(event_bus=EventBus())
    parent_bus = EventBus()
    judge = AsyncMock()
    parent = AcpPermissionBroker(
        event_bus=parent_bus,
        session_id="parent",
        caller_name="child",
        mode_getter=lambda: parent_mode,
        turn_context=TurnContextHolder(),
        workspace_roots=[],
        workspace_cwd="",
        approval_judge=judge,
        ask_user_timeout_seconds=None,
        allow_user_interaction=interactive,
    )
    options = (
        acp_schema.PermissionOption(optionId="allow", name="Allow", kind="allow_once"),
        acp_schema.PermissionOption(optionId="reject", name="Reject", kind="reject_once"),
    )

    async def forward(_session_id, tool_call):
        decision = await parent.on_permission_request(tool_call, options)
        if decision.action == "cancelled":
            return acp_schema.RequestPermissionResponse(outcome=acp_schema.DeniedOutcome(outcome="cancelled"))
        assert decision.option_id is not None
        return acp_schema.RequestPermissionResponse(
            outcome=acp_schema.AllowedOutcome(outcome="selected", option_id=decision.option_id)
        )

    server = ChrysAcpServer(_FakeManager(child), initial_vision=False)  # type: ignore[arg-type]
    client = _FakeClient(permission_responder=forward)
    server.on_connect(client)
    await server.initialize(
        1,
        client_info=acp_schema.Implementation(name=client_name, version="0"),
        client_capabilities=acp_schema.ClientCapabilities(
            field_meta={"chrys": {"humanOnlyPermission": True}} if advertises_support else None,
        ),
    )
    shown: list[ApprovalRequest] = []
    responses: list[ApprovalResponse] = []

    async def confirm(event: ApprovalRequest) -> None:
        shown.append(event)
        await parent_bus.publish(ApprovalResponse(request_id=event.request_id, approved=True))

    async def collect(event: ApprovalResponse) -> None:
        responses.append(event)

    await parent_bus.subscribe(ApprovalRequest, confirm)
    await child.event_bus.subscribe(ApprovalResponse, collect)
    try:
        await server._handle_event(
            "s1",
            ApprovalRequest(request_id="r1", tool_name="review_note", human_only=True, session_id="s1"),
            AcpEventBridge(),
            {},
        )
        assert [event.approved for event in responses] == [expected]
        assert responses[0].outcome == ("user" if expected else "cancelled" if not interactive else "error")
        assert len(shown) == int(expected)
        if client_name == "chrys" and not advertises_support:
            assert not client.permission_requests
        else:
            (request,) = client.permission_requests
            assert request.tool_call.field_meta["chrys"]["humanOnly"] is True
        if expected:
            assert shown[0].human_only is True
            assert shown[0].judging is False
        judge.evaluate.assert_not_awaited()
    finally:
        await parent.close()


@pytest.mark.anyio
async def test_permission_title_falls_back_to_shell_command() -> None:
    """Without an intent summary the title is the command itself, not
    "Execute zsh" — the shell tool's name is the bare shell binary."""
    host = _FakeHost(event_bus=EventBus())
    client = _FakeClient()
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(client)

    await server._handle_event(
        "s1",
        ApprovalRequest(
            request_id="r1",
            tool_name="zsh",
            tool_kind="shell",
            args={"command": "cloc --vcs=git ."},
            session_id="s1",
        ),
        AcpEventBridge(),
        {},
    )

    assert len(client.permission_requests) == 1
    assert client.permission_requests[0].tool_call.title == "cloc --vcs=git ."


@pytest.mark.anyio
async def test_auto_approval_judging_request_waits_for_flagged_review() -> None:
    host = _FakeHost(event_bus=EventBus())
    client = _FakeClient(option_id="reject")
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(client)
    pending: dict[str, ApprovalRequest] = {}
    responses: list[ApprovalResponse] = []

    async def _collect(event: ApprovalResponse) -> None:
        responses.append(event)

    await host.event_bus.subscribe(ApprovalResponse, _collect)
    request = ApprovalRequest(
        request_id="r1",
        tool_name="write_file",
        args={"path": "a.py"},
        intent_summary="Write file",
        session_id="s1",
        judging=True,
    )

    await server._handle_event("s1", request, AcpEventBridge(), pending)
    assert client.permission_requests == []
    assert pending == {"r1": request}

    await server._handle_event(
        "s1",
        ApprovalReviewed(request_id="r1", approved=False, reason="Risky", session_id="s1"),
        AcpEventBridge(),
        pending,
    )

    assert len(client.permission_requests) == 1
    assert len(responses) == 1
    assert responses[0].request_id == "r1"
    assert responses[0].approved is False
    assert responses[0].reason == "Rejected by ACP client."
    assert responses[0].outcome == "user"
    assert responses[0].session_id == "s1"


@pytest.mark.anyio
async def test_cancel_resolves_pending_request_input() -> None:
    started = asyncio.Event()

    async def _block_input(_method: str, _params: dict[str, Any]) -> dict[str, Any]:
        started.set()
        await asyncio.Future()
        return {"answers": [{"values": ["too late"], "note": ""}], "cancelled": False}

    host = _FakeHost(
        event_bus=EventBus(),
        events=[QuestionToUser(request_id="q1", questions=(AskUserQuestion("Continue?"),), session_id="s1")],
        outcome=Cancelled(),
    )
    manager = _FakeManager(host)
    client = _FakeClient(input_responder=_block_input)
    server = ChrysAcpServer(manager, initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(client)
    responses: list[AskUserResponse] = []

    async def _collect(event: AskUserResponse) -> None:
        responses.append(event)

    await host.event_bus.subscribe(AskUserResponse, _collect)
    async with running_task(
        server.prompt([text_block("ask")], session_id="s1", message_id=_CLIENT_MESSAGE_ID)
    ) as prompt_task:
        await wait_for_started(started, prompt_task, description="client request started")

        await server.cancel("s1")
        response = await wait_for_completion(prompt_task)

        assert response.stop_reason == "cancelled"
        assert manager.cancelled_sessions == ["s1"]
        assert client.input_requests[0][0] == "chrys/request_input"
        assert len(responses) == 1
        assert responses[0].request_id == "q1"
        assert responses[0].cancelled is True


@pytest.mark.anyio
async def test_cancel_interrupts_before_rejecting_pending_permission_and_allows_following_turn() -> None:
    def _engine_interrupted_first(_event: ApprovalResponse) -> None:
        assert pending.manager.cancelled_sessions == ["s1"], "engine interruption must precede bridge rejection"

    async with blocked_permission_prompt(
        message_id=_CLIENT_MESSAGE_ID, on_response=_engine_interrupted_first
    ) as pending:
        await pending.server.cancel("s1")
        response = await wait_for_completion(pending.prompt_task)

        assert response.stop_reason == "cancelled"
        assert len(pending.responses) == 1
        assert pending.responses[0].approved is False
        assert pending.responses[0].reason == "ACP permission request was cancelled."
        assert pending.responses[0].outcome == "cancelled"
        assert pending.server._pending_permission_cancels == {}
        assert pending.server._pending_permission_tasks == {}

        pending.host.events = []
        pending.host.outcome = EndTurn()
        following = await wait_for_completion(
            pending.server.prompt([text_block("next")], session_id="s1", message_id=_CLIENT_MESSAGE_ID)
        )
        assert following.stop_reason == "end_turn"


@pytest.mark.anyio
async def test_late_permission_allow_after_cancel_is_ignored() -> None:
    started = asyncio.Event()
    cancellation_seen = asyncio.Event()
    release_late_reply = asyncio.Event()
    permission_task: asyncio.Task[Any] | None = None

    async def _late_allow(_session_id: str, _tool_call: Any) -> acp_schema.RequestPermissionResponse:
        nonlocal permission_task
        permission_task = asyncio.current_task()
        started.set()
        try:
            await asyncio.Future()
        except asyncio.CancelledError:
            cancellation_seen.set()
            await release_late_reply.wait()
        return acp_schema.RequestPermissionResponse(
            outcome=acp_schema.AllowedOutcome(outcome="selected", optionId="allow")
        )

    host = _FakeHost(
        event_bus=EventBus(),
        events=[ApprovalRequest(request_id="r1", tool_name="bash", args={}, session_id="s1")],
        outcome=Cancelled(),
    )
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(_FakeClient(permission_responder=_late_allow))
    responses: list[ApprovalResponse] = []

    async def _collect(event: ApprovalResponse) -> None:
        responses.append(event)

    await host.event_bus.subscribe(ApprovalResponse, _collect)
    try:
        async with running_task(server.prompt([text_block("run")], session_id="s1")) as prompt_task:
            await wait_for_started(started, prompt_task, description="client request started")
            assert permission_task is not None

            await server.cancel("s1")
            await wait_for_completion(prompt_task)
            await wait_for_started(cancellation_seen, permission_task, description="client observed cancellation")
            release_late_reply.set()
            await wait_for_completion(permission_task)

            assert len(responses) == 1
            assert responses[0].approved is False
    finally:
        release_late_reply.set()
        if permission_task is not None:
            if not permission_task.done():
                permission_task.cancel()
            await asyncio.gather(permission_task, return_exceptions=True)


@pytest.mark.anyio
async def test_wedged_permission_client_times_out_with_configured_seconds() -> None:
    async def _never_reply(_session_id: str, _tool_call: Any) -> acp_schema.RequestPermissionResponse:
        await asyncio.Future()
        raise AssertionError("unreachable after timeout")

    host = _FakeHost(
        event_bus=EventBus(),
        events=[ApprovalRequest(request_id="r1", tool_name="bash", args={}, session_id="s1")],
        outcome=EndTurn(),
    )
    server = ChrysAcpServer(  # type: ignore[arg-type]
        _FakeManager(host),
        initial_vision=False,
        permission_timeout_seconds=load_settings(
            env={"CHRYS_APPROVAL_TIMEOUT_SECONDS": "1"}
        ).settings.approval_timeout_seconds,
    )
    server.on_connect(_FakeClient(permission_responder=_never_reply))
    responses: list[ApprovalResponse] = []

    async def _collect(event: ApprovalResponse) -> None:
        responses.append(event)

    await host.event_bus.subscribe(ApprovalResponse, _collect)

    response = await wait_for_completion(server.prompt([text_block("run")], session_id="s1"))

    assert response.stop_reason == "end_turn"
    assert len(responses) == 1
    assert responses[0].approved is False
    assert responses[0].reason == "ACP permission request timed out."
    assert responses[0].outcome == "timeout"
    assert server._pending_permission_cancels == {}
    assert server._pending_permission_tasks == {}


@pytest.mark.anyio
async def test_wedged_permission_in_one_session_does_not_block_another_session_prompt() -> None:
    permission_started = asyncio.Event()

    async def _block_permission(_session_id: str, _tool_call: Any) -> acp_schema.RequestPermissionResponse:
        permission_started.set()
        await asyncio.Future()
        raise AssertionError("unreachable after cancellation")

    first_host = _FakeHost(
        event_bus=EventBus(),
        events=[ApprovalRequest(request_id="r1", tool_name="bash", args={}, session_id="s1")],
        outcome=Cancelled(),
    )
    second_host = _FakeHost(event_bus=EventBus(), events=[], outcome=EndTurn())
    sessions = {
        "s1": _FakeSession(host=first_host, session_id="s1"),
        "s2": _FakeSession(host=second_host, session_id="s2"),
    }

    class _MultiSessionManager:
        def __init__(self) -> None:
            self.cancelled: list[str] = []

        def get(self, session_id: str) -> _FakeSession:
            return sessions[session_id]

        async def cancel(self, session_id: str) -> None:
            self.cancelled.append(session_id)

    manager = _MultiSessionManager()
    server = ChrysAcpServer(manager, initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(_FakeClient(permission_responder=_block_permission))
    async with running_task(server.prompt([text_block("block")], session_id="s1")) as first_prompt:
        await wait_for_started(permission_started, first_prompt, description="permission request started")

        second_response = await wait_for_completion(server.prompt([text_block("independent")], session_id="s2"))

        assert second_response.stop_reason == "end_turn"
        assert not first_prompt.done(), "the independent session must finish while permission is still pending"
        await server.cancel("s1")
        first_response = await wait_for_completion(first_prompt)
        assert first_response.stop_reason == "cancelled"
        assert manager.cancelled == ["s1"]


@pytest.mark.anyio
async def test_permission_cancel_tracking_is_scoped_by_session_and_request_id() -> None:
    server = ChrysAcpServer(  # type: ignore[arg-type]
        _FakeManager(_FakeHost(event_bus=EventBus())),
        initial_vision=False,
    )
    loop = asyncio.get_running_loop()
    first = loop.create_future()
    second = loop.create_future()
    server._pending_permission_cancels[("s1", "same-request")] = first
    server._pending_permission_cancels[("s2", "same-request")] = second

    server._cancel_pending_waits("s1")

    assert first.done()
    assert not second.done()
    second.cancel()


@pytest.mark.parametrize("kind", ["permission", "ask_user"])
@pytest.mark.anyio
async def test_out_of_band_cancellation_tombstone_prevents_lost_early_cancel(kind: str) -> None:
    """An out-of-band cancellation that arrives before its wait is installed
    must land as a tombstone the later request consumes, for either wait kind."""
    permission = kind == "permission"
    request_id = "early" if permission else "early-input"
    host = _FakeHost(event_bus=EventBus())
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    client = _FakeClient()
    server.on_connect(client)
    responses: list[Any] = []

    async def _collect(event: Any) -> None:
        responses.append(event)

    def tombstones() -> set[tuple[str, str]]:
        return server._permission_cancel_tombstones if permission else server._input_cancel_tombstones

    await host.event_bus.subscribe(ApprovalResponse if permission else AskUserResponse, _collect)
    await server._watch_nested_wait_cancellations(_FakeSession(host=host))  # type: ignore[arg-type]
    if permission:
        await host.event_bus.publish(ApprovalCancelled(request_id=request_id, session_id="s1"))
    else:
        await host.event_bus.publish(AskUserTimedOut(request_id=request_id, session_id="s1"))
    assert ("s1", request_id) in tombstones()

    if permission:
        wait = server._request_permission(
            "s1",
            ApprovalRequest(
                request_id=request_id,
                tool_name="zsh",
                tool_kind="shell",
                args={"cmd": "echo"},
                session_id="s1",
            ),
        )
    else:
        wait = server._request_input(
            "s1",
            QuestionToUser(
                request_id=request_id,
                questions=(AskUserQuestion("Continue?"),),
                session_id="s1",
            ),
        )
    await wait_for_completion(wait)

    assert ("s1", request_id) not in tombstones()
    assert (server._pending_permission_cancels if permission else server._pending_input_cancels) == {}
    assert len(responses) == 1
    if permission:
        assert responses[0].approved is False
        assert responses[0].reason == "ACP permission request was cancelled."
        assert responses[0].outcome == "cancelled"
    else:
        assert responses[0].cancelled is True
    # The wait was already dead — the client must never see a request for it
    # (a sent request would linger as a stale dialog; nothing revokes it).
    assert (client.permission_requests if permission else client.input_requests) == []


@pytest.mark.anyio
async def test_prompt_turn_end_sweeps_tombstone_of_judge_aborted_approval() -> None:
    host = _FakeHost(event_bus=EventBus(), outcome=Cancelled())
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    client = _FakeClient()
    server.on_connect(client)
    await server._watch_nested_wait_cancellations(_FakeSession(host=host))  # type: ignore[arg-type]

    async def _judged_then_cancelled(_message: Any):
        # A judging approval installs no cancel waiter (it waits in
        # pending_approvals for ApprovalReviewed). Cancellation aborts the
        # judge, so the out-of-band ApprovalCancelled has nothing to resolve
        # and lands as a tombstone no later request will ever consume.
        yield ApprovalRequest(
            request_id="judged",
            tool_name="zsh",
            tool_kind="shell",
            args={"cmd": "echo"},
            judging=True,
            session_id="s1",
        )
        await host.event_bus.publish(ApprovalCancelled(request_id="judged", session_id="s1"))
        assert ("s1", "judged") in server._permission_cancel_tombstones
        host.last_turn_outcome = host.outcome

    host.iter_turn_events = _judged_then_cancelled  # type: ignore[method-assign]

    response = await wait_for_completion(server.prompt([text_block("run")], session_id="s1"))

    assert response.stop_reason == "cancelled"
    assert client.permission_requests == []
    assert server._permission_cancel_tombstones == set()
    assert server._input_cancel_tombstones == set()


@pytest.mark.anyio
async def test_session_teardown_clears_nested_wait_cancellation_tombstones() -> None:
    host = _FakeHost(event_bus=EventBus())
    manager = _FakeManager(host)
    server = ChrysAcpServer(manager, initial_vision=False)  # type: ignore[arg-type]
    server._permission_cancel_tombstones.update({("s1", "p"), ("s2", "keep")})
    server._input_cancel_tombstones.update({("s1", "q"), ("s2", "keep")})

    await server.close_session("s1")

    assert server._permission_cancel_tombstones == {("s2", "keep")}
    assert server._input_cancel_tombstones == {("s2", "keep")}


@pytest.mark.parametrize("lifecycle", ["close", "delete"])
@pytest.mark.anyio
async def test_session_teardown_cancelled_during_wait_release_still_clears_cancellation_state(
    lifecycle: str,
) -> None:
    host = _FakeHost(event_bus=EventBus())
    manager = _FakeManager(host)

    async def _cancel_and_die(session_id: str) -> None:
        _ = session_id
        raise asyncio.CancelledError

    manager.cancel = _cancel_and_die  # type: ignore[method-assign]
    server = ChrysAcpServer(manager, initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(_FakeClient())
    server._permission_cancel_tombstones.add(("s1", "p"))
    server._input_cancel_tombstones.add(("s1", "q"))

    with pytest.raises(asyncio.CancelledError):
        if lifecycle == "close":
            await server.close_session("s1")
        else:
            await server.delete_session("s1")

    assert server._permission_cancel_tombstones == set()
    assert server._input_cancel_tombstones == set()
    assert manager.closed_sessions == (["s1"] if lifecycle == "close" else [])
    assert manager.deleted_sessions == ([(None, "s1")] if lifecycle == "delete" else [])


@pytest.mark.anyio
async def test_close_releases_pending_ask_user_before_waiting_for_prompt_lock() -> None:
    started = asyncio.Event()

    async def _block_input(_method: str, _params: dict[str, Any]) -> dict[str, Any]:
        started.set()
        await asyncio.Future()
        return {"answers": [{"values": ["too late"], "note": ""}], "cancelled": False}

    host = _FakeHost(
        event_bus=EventBus(),
        events=[QuestionToUser(request_id="q1", questions=(AskUserQuestion("Continue?"),), session_id="s1")],
        outcome=Cancelled(),
    )
    manager = _FakeManager(host)
    server = ChrysAcpServer(manager, initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(_FakeClient(input_responder=_block_input))
    async with running_task(server.prompt([text_block("ask")], session_id="s1")) as prompt_task:
        await wait_for_started(started, prompt_task, description="client request started")

        await wait_for_completion(server.close_session("s1"))
        response = await wait_for_completion(prompt_task)

        assert response.stop_reason == "cancelled"
        assert manager.lifecycle_calls == ["begin_close:s1", "cancel:s1", "close:s1"]
        assert server._pending_input_cancels == {}


@pytest.mark.anyio
async def test_close_releases_pending_permission_before_waiting_for_prompt_lock() -> None:
    async with blocked_permission_prompt() as pending:
        await wait_for_completion(pending.server.close_session("s1"))
        response = await wait_for_completion(pending.prompt_task)

        assert response.stop_reason == "cancelled"
        assert pending.manager.lifecycle_calls == ["begin_close:s1", "cancel:s1", "close:s1"]
        assert len(pending.responses) == 1
        assert pending.responses[0].approved is False
        assert pending.server._pending_permission_cancels == {}
        assert pending.server._pending_permission_tasks == {}


@pytest.mark.anyio
async def test_delete_releases_pending_permission_before_waiting_for_prompt_lock() -> None:
    async with blocked_permission_prompt() as pending:
        await wait_for_completion(pending.server.delete_session("s1", cwd="/tmp/project"))
        response = await wait_for_completion(pending.prompt_task)

        assert response.stop_reason == "cancelled"
        assert pending.manager.lifecycle_calls == ["begin_delete:s1", "cancel:s1", "delete:s1"]
        assert pending.manager.deleted_sessions == [("/tmp/project", "s1")]
        assert len(pending.responses) == 1
        assert pending.responses[0].approved is False
        assert pending.server._pending_permission_cancels == {}
        assert pending.server._pending_permission_tasks == {}


@pytest.mark.anyio
@pytest.mark.parametrize("stall_before_permission", [False, True])
async def test_delete_by_short_id_releases_waits_under_the_canonical_session_id(
    monkeypatch: pytest.MonkeyPatch, stall_before_permission: bool
) -> None:
    if stall_before_permission:
        from chrys.app.acp import server as server_module

        convert = server_module.convert_prompt_blocks
        loop = asyncio.get_running_loop()
        real_time = loop.time

        def stalled_conversion(
            blocks: list[ContentBlock], *, vision_enabled: bool, max_image_bytes: int
        ) -> ConvertedPrompt:
            # Simulate a descheduled CI worker before the permission task is
            # queued. Both the old 1s timer and the shared wait are overdue;
            # observing readiness must still win once the client is waiting.
            monkeypatch.setattr(loop, "time", lambda: real_time() + 2 * DEFAULT_WAIT_TIMEOUT)
            return convert(blocks, vision_enabled=vision_enabled, max_image_bytes=max_image_bytes)

        monkeypatch.setattr(server_module, "convert_prompt_blocks", stalled_conversion)

    async with blocked_permission_prompt() as pending:
        await wait_for_completion(pending.server.delete_session("short1", cwd="/tmp/project"))
        response = await wait_for_completion(pending.prompt_task)

        assert response.stop_reason == "cancelled"
        assert pending.manager.lifecycle_calls == ["begin_delete:short1", "cancel:s1", "delete:s1"]
        assert pending.manager.deleted_sessions == [("/tmp/project", "s1")]
        assert pending.server._pending_permission_cancels == {}
        assert pending.server._pending_permission_tasks == {}


@pytest.mark.anyio
async def test_delete_rejected_for_workspace_scope_does_not_interrupt_the_active_turn() -> None:
    async with blocked_permission_prompt() as pending:
        with pytest.raises(RequestError):
            await pending.server.delete_session("s1", cwd="/somewhere/else")

        assert pending.manager.lifecycle_calls == ["begin_delete:s1"]
        assert pending.manager.cancelled_sessions == []
        assert pending.manager.deleted_sessions == []
        assert pending.manager._session.closing is False
        assert list(pending.server._pending_permission_cancels) == [("s1", "r1")]

        await pending.server.cancel("s1")
        response = await wait_for_completion(pending.prompt_task)
        assert response.stop_reason == "cancelled"


@pytest.mark.anyio
async def test_delete_rejects_a_second_prompt_instead_of_admitting_it_into_a_new_turn() -> None:
    async with (
        blocked_permission_prompt(text="one") as pending,
        running_task(pending.server.prompt([text_block("two")], session_id="s1")) as second_prompt,
    ):
        with pytest.raises(RequestError) as second_exc:
            await wait_for_completion(second_prompt)
        assert second_exc.value.code == -32602
        assert not pending.prompt_task.done()

        # Deleting then releases the first prompt's permission wait and drains it,
        # with no second turn left to be admitted behind the teardown.
        await wait_for_completion(pending.server.delete_session("s1", cwd="/tmp/project"))

        first_response = await wait_for_completion(pending.prompt_task)
        assert first_response.stop_reason == "cancelled"
        assert pending.manager.lifecycle_calls == ["begin_delete:s1", "cancel:s1", "delete:s1"]
        assert pending.manager.deleted_sessions == [("/tmp/project", "s1")]
        assert pending.server._pending_permission_cancels == {}
        assert pending.server._pending_permission_tasks == {}


@pytest.mark.anyio
async def test_cancelled_permission_request_rejects_tool_call() -> None:
    host = _FakeHost(event_bus=EventBus())
    client = _FakeClient(permission_outcome=acp_schema.DeniedOutcome(outcome="cancelled"))
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(client)
    responses: list[ApprovalResponse] = []

    async def _collect(event: ApprovalResponse) -> None:
        responses.append(event)

    await host.event_bus.subscribe(ApprovalResponse, _collect)

    await server._handle_event(
        "s1",
        ApprovalRequest(
            request_id="r1", tool_name="bash", args={}, intent_summary="Run shell command", session_id="s1"
        ),
        AcpEventBridge(),
        {},
    )

    assert len(responses) == 1
    assert responses[0].approved is False
    assert responses[0].reason == "ACP permission request was cancelled."
    assert responses[0].outcome == "cancelled"


@pytest.mark.anyio
async def test_failed_permission_request_rejects_tool_call() -> None:
    host = _FakeHost(event_bus=EventBus())
    client = _FakeClient(permission_exc=RuntimeError("client gone"))
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(client)
    responses: list[ApprovalResponse] = []

    async def _collect(event: ApprovalResponse) -> None:
        responses.append(event)

    await host.event_bus.subscribe(ApprovalResponse, _collect)

    await server._handle_event(
        "s1",
        ApprovalRequest(
            request_id="r1", tool_name="bash", args={}, intent_summary="Run shell command", session_id="s1"
        ),
        AcpEventBridge(),
        {},
    )

    assert len(responses) == 1
    assert responses[0].approved is False
    assert responses[0].reason == "ACP permission request failed or was cancelled."
    assert responses[0].outcome == "error"


@pytest.mark.anyio
@pytest.mark.parametrize("explicit_zero", [False, True])
async def test_unlimited_permission_wait_accepts_a_later_response(monkeypatch, explicit_zero: bool) -> None:
    from types import ModuleType

    from chrys.app.acp import server as server_module

    entered = asyncio.Event()
    release = asyncio.Event()
    timeouts: list[float | None] = []
    real_wait = asyncio.wait

    async def observed_wait(tasks, *, timeout, return_when):
        timeouts.append(timeout)
        entered.set()
        return await real_wait(tasks, timeout=timeout, return_when=return_when)

    shadow = ModuleType("asyncio")
    shadow.__dict__.update(vars(asyncio))
    shadow.wait = observed_wait
    monkeypatch.setattr(server_module, "asyncio", shadow)

    async def reply_later(_session_id: str, _tool_call: Any) -> acp_schema.RequestPermissionResponse:
        await release.wait()
        return acp_schema.RequestPermissionResponse(
            outcome=acp_schema.AllowedOutcome(outcome="selected", optionId="allow")
        )

    host = _FakeHost(
        event_bus=EventBus(),
        events=[ApprovalRequest(request_id="unlimited", tool_name="bash", args={}, session_id="s1")],
        outcome=EndTurn(),
    )
    options = {"permission_timeout_seconds": 0} if explicit_zero else {}
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False, **options)  # type: ignore[arg-type]
    server.on_connect(_FakeClient(permission_responder=reply_later))
    responses: list[ApprovalResponse] = []

    async def collect(event: ApprovalResponse) -> None:
        responses.append(event)

    await host.event_bus.subscribe(ApprovalResponse, collect)
    async with running_task(server.prompt([text_block("run")], session_id="s1")) as task:
        try:
            await wait_for_started(entered, task, description="permission wait installed")
            assert timeouts == [None]
            assert not responses
            assert not task.done()
            release.set()
            await wait_for_completion(task)
            assert len(responses) == 1
            assert responses[0].approved is True
            assert not server._pending_permission_tasks
            assert not server._pending_permission_cancels
        finally:
            release.set()


@pytest.mark.parametrize("seconds", [-1, float("inf"), float("nan")])
def test_permission_timeout_rejects_invalid_deadlines(seconds: float) -> None:
    host = _FakeHost(event_bus=EventBus(), events=[], outcome=EndTurn())
    with pytest.raises(ValueError, match="finite and non-negative"):
        ChrysAcpServer(_FakeManager(host), initial_vision=False, permission_timeout_seconds=seconds)  # type: ignore[arg-type]


@pytest.mark.parametrize("option_id", ["allow", "reject"])
@pytest.mark.parametrize("judging", [False, True])
@pytest.mark.anyio
async def test_permission_and_tool_updates_share_call_id_without_reusing_approval_id(
    option_id: str, judging: bool
) -> None:
    """A permission callback must identify the same call as start and result updates."""
    bus = EventBus()
    host = _FakeHost(event_bus=bus)
    client = _FakeClient(option_id=option_id)
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(client)
    origin = InvocationOrigin("turn", "s1", "turn-test", None)
    responses: list[ApprovalResponse] = []

    async def collect(event: ApprovalResponse) -> None:
        responses.append(event)

    await bus.subscribe(ApprovalResponse, collect)
    bridge = AcpEventBridge()
    pending: dict[str, ApprovalRequest] = {}
    await server._handle_event(
        "s1",
        InvocationToolCallStart(
            origin=origin,
            call_id="tool-123",
            tool_name="zsh",
            tool_kind="shell",
            args={"command": "icode --version"},
            session_id="s1",
        ),
        bridge,
        pending,
    )
    await server._handle_event(
        "s1",
        ApprovalRequest(
            request_id="approval-456",
            call_id="tool-123",
            tool_name="zsh",
            tool_kind="shell",
            args={"command": "icode --version"},
            session_id="s1",
            judging=judging,
        ),
        bridge,
        pending,
    )
    if judging:
        assert client.permission_requests == []
        await server._handle_event(
            "s1",
            ApprovalReviewed(request_id="approval-456", approved=False, reason="Review", session_id="s1"),
            bridge,
            pending,
        )
    await server._handle_event(
        "s1",
        InvocationToolCallResult(
            origin=origin,
            call_id="tool-123",
            tool_name="zsh",
            result="0.29.2\n[exit_code:0]" if option_id == "allow" else "Error: rejected",
            session_id="s1",
        ),
        bridge,
        pending,
    )
    assert len(client.permission_requests) == 1
    assert client.permission_requests[0].tool_call.tool_call_id == "tool-123"
    expected_statuses = (
        ["in_progress", "in_progress", "completed"] if option_id == "allow" else ["in_progress", "failed"]
    )
    assert [notification.update.tool_call_id for notification in client.updates] == ["tool-123"] * len(
        expected_statuses
    )
    assert [notification.update.status for notification in client.updates] == expected_statuses
    assert client.updates[-1].update.status == ("completed" if option_id == "allow" else "failed")
    assert len(responses) == 1
    assert responses[0].request_id == "approval-456"
    assert responses[0].approved is (option_id == "allow")


@pytest.mark.anyio
@pytest.mark.parametrize("option_id", ["allow", "reject", "unrecognized"])
async def test_permission_requires_a_recognized_choice_to_record_a_persons_decision(option_id: str) -> None:
    host = _FakeHost(event_bus=EventBus())
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(_FakeClient(option_id=option_id))
    responses: list[ApprovalResponse] = []

    async def collect(event: ApprovalResponse) -> None:
        responses.append(event)

    await host.event_bus.subscribe(ApprovalResponse, collect)
    await server._request_permission(
        "s1", ApprovalRequest(request_id="req", tool_name="edit_file", args={"path": "guide.md"}, session_id="s1")
    )
    (response,) = responses
    assert response.approved is (option_id == "allow")
    assert response.outcome == ("error" if option_id == "unrecognized" else "user")


@pytest.mark.anyio
@pytest.mark.parametrize("kind", ["sandbox.read", "sandbox.write", "shell"])
@pytest.mark.parametrize("has_offer", [True, False])
@pytest.mark.parametrize("answer", ["allow", "allow_session", "reject"])
async def test_folder_permission_requires_a_reuse_offer(kind: str, has_offer: bool, answer: str) -> None:
    from chrys.foundation.models.approval_reuse import ApprovalReuseOffer

    async def respond(_session_id: str, _tool_call: Any) -> acp_schema.RequestPermissionResponse:
        return acp_schema.RequestPermissionResponse(
            outcome=acp_schema.AllowedOutcome(outcome="selected", optionId=answer)
        )

    host = _FakeHost(event_bus=EventBus())
    client = _FakeClient(permission_responder=respond)
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(client)
    responses: list[ApprovalResponse] = []

    async def collect(event: ApprovalResponse) -> None:
        responses.append(event)

    await host.event_bus.subscribe(ApprovalResponse, collect)
    offer = ApprovalReuseOffer(kind="read_folder", targets=("/folder",)) if has_offer else None
    await server._request_permission(
        "s1",
        ApprovalRequest(
            request_id="folder",
            tool_name="read_file",
            presentation_kind=kind,
            args={},
            session_id="s1",
            reuse_offer=offer,
        ),
    )
    can_remember = has_offer and kind in {"sandbox.read", "sandbox.write"}
    options = [option.option_id for option in client.permission_requests[0].options]
    assert options == (["allow", "allow_session", "reject"] if can_remember else ["allow", "reject"])
    request = client.permission_requests[0]
    if can_remember:
        assert request.tool_call.raw_input["grant_folder"] == "/folder"
        assert "/folder" in request.options[1].name
    else:
        assert "grant_folder" not in request.tool_call.raw_input
    assert len(responses) == 1
    assert responses[0].approved is (answer == "allow" or (answer == "allow_session" and can_remember))
    assert responses[0].remember_choice == ("EXACT_SESSION" if answer == "allow_session" and can_remember else "")
    assert responses[0].outcome == ("error" if answer == "allow_session" and not can_remember else "user")


@pytest.mark.anyio
async def test_approval_reviewed_links_tool_call_and_permission_request() -> None:
    host = _FakeHost(event_bus=EventBus())
    client = _FakeClient(option_id="reject")
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(client)
    bridge = AcpEventBridge()
    pending: dict[str, ApprovalRequest] = {}

    request = ApprovalRequest(
        request_id="req-judge-1",
        call_id="call-write-1",
        tool_name="write_file",
        tool_kind="filesystem.write",
        args={"path": "a.py"},
        session_id="s1",
        judging=True,
    )
    await server._handle_event("s1", request, bridge, pending)
    await server._handle_event(
        "s1",
        ApprovalReviewed(
            request_id="req-judge-1",
            approved=False,
            reason="Writes outside project",
            triggered=("external_write",),
            failure_reason="judge_flagged",
            session_id="s1",
        ),
        bridge,
        pending,
    )

    assert client.ext_notifications == [
        (
            "chrys/approval_reviewed",
            {
                "sessionId": "s1",
                "requestId": "req-judge-1",
                "approved": False,
                "reason": "Writes outside project",
                "toolCallId": "call-write-1",
                "triggered": ["external_write"],
                "failureReason": "judge_flagged",
            },
        )
    ]
    assert len(client.permission_requests) == 1
    tool_call = client.permission_requests[0].tool_call
    assert tool_call.tool_call_id == "call-write-1"
    assert tool_call.field_meta == {
        "chrys": {
            "toolName": "write_file",
            "toolKind": "filesystem.write",
            "approvalRequestId": "req-judge-1",
        }
    }


@pytest.mark.anyio
async def test_auto_approved_review_carries_tool_call_id_without_prompting() -> None:
    host = _FakeHost(event_bus=EventBus())
    client = _FakeClient()
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(client)
    bridge = AcpEventBridge()
    pending: dict[str, ApprovalRequest] = {}

    await server._handle_event(
        "s1",
        ApprovalRequest(
            request_id="req-auto-1",
            call_id="call-read-1",
            tool_name="read_file",
            args={"path": "README.md"},
            session_id="s1",
            judging=True,
        ),
        bridge,
        pending,
    )
    await server._handle_event(
        "s1",
        ApprovalReviewed(request_id="req-auto-1", approved=True, reason="Safe read", session_id="s1"),
        bridge,
        pending,
    )

    assert client.permission_requests == []
    assert client.ext_notifications == [
        (
            "chrys/approval_reviewed",
            {
                "sessionId": "s1",
                "requestId": "req-auto-1",
                "approved": True,
                "reason": "Safe read",
                "toolCallId": "call-read-1",
            },
        )
    ]


@pytest.mark.anyio
async def test_allowed_permission_restores_open_main_tool_card_to_in_progress_before_response() -> None:
    host = _FakeHost(event_bus=EventBus())
    client = _FakeClient(option_id="allow")
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(client)
    bridge = AcpEventBridge()
    bridge.begin_turn("turn-1", 1)
    pending: dict[str, ApprovalRequest] = {}
    updates_seen_at_response: list[int] = []

    async def _collect(_event: ApprovalResponse) -> None:
        updates_seen_at_response.append(len(client.updates))

    await host.event_bus.subscribe(ApprovalResponse, _collect)

    # Open the main-agent tool card first.
    await server._handle_event(
        "s1",
        InvocationToolCallStart(
            origin=InvocationOrigin("turn", "s1", "inv-1", None),
            call_id="call-bash-1",
            tool_name="bash",
            tool_kind="shell",
            args={"command": "sleep 5"},
            session_id="s1",
        ),
        bridge,
        pending,
    )
    assert len(client.updates) == 1

    await server._handle_event(
        "s1",
        ApprovalRequest(
            request_id="req-bash-1",
            call_id="call-bash-1",
            tool_name="bash",
            tool_kind="shell",
            args={"command": "sleep 5"},
            session_id="s1",
        ),
        bridge,
        pending,
    )

    assert len(client.updates) == 2
    assert updates_seen_at_response == [2]
    resumed = client.updates[1].update
    assert isinstance(resumed, acp_schema.ToolCallProgress)
    assert resumed.tool_call_id == "call-bash-1"
    assert resumed.status == "in_progress"
    assert resumed.field_meta == {"chrys": {"turnId": "turn-1", "turnNumber": 1}}


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("option_id", "open_main_card"),
    [
        ("reject", True),
        ("allow", False),
    ],
)
async def test_permission_does_not_restore_in_progress_on_reject_or_non_main_card(
    option_id: str,
    open_main_card: bool,
) -> None:
    host = _FakeHost(event_bus=EventBus())
    client = _FakeClient(option_id=option_id)
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(client)
    bridge = AcpEventBridge()
    pending: dict[str, ApprovalRequest] = {}

    if open_main_card:
        await server._handle_event(
            "s1",
            InvocationToolCallStart(
                origin=InvocationOrigin("turn", "s1", "inv-1", None),
                call_id="call-1",
                tool_name="bash",
                tool_kind="shell",
                args={"command": "rm -rf /tmp/x"},
                session_id="s1",
            ),
            bridge,
            pending,
        )

    before_count = len(client.updates)
    await server._handle_event(
        "s1",
        ApprovalRequest(
            request_id="req-1",
            call_id="call-1",
            tool_name="bash",
            tool_kind="shell",
            args={"command": "rm -rf /tmp/x"},
            session_id="s1",
        ),
        bridge,
        pending,
    )

    assert len(client.updates) == before_count


@pytest.mark.anyio
async def test_allowed_permission_resume_update_timeout_does_not_block_response(monkeypatch) -> None:
    import chrys.app.acp.server as acp_server_module

    monkeypatch.setattr(acp_server_module, "_RESUME_TOOL_CARD_TIMEOUT_SECONDS", 0.02)

    host = _FakeHost(event_bus=EventBus())
    client = _FakeClient(option_id="allow")
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(client)
    bridge = AcpEventBridge()
    pending: dict[str, ApprovalRequest] = {}
    responses: list[ApprovalResponse] = []

    async def _collect(event: ApprovalResponse) -> None:
        responses.append(event)

    await host.event_bus.subscribe(ApprovalResponse, _collect)
    await server._handle_event(
        "s1",
        InvocationToolCallStart(
            origin=InvocationOrigin("turn", "s1", "inv-1", None),
            call_id="call-slow-1",
            tool_name="bash",
            tool_kind="shell",
            args={"command": "echo hi"},
            session_id="s1",
        ),
        bridge,
        pending,
    )

    async def _stalled_update(*_args: Any, **_kwargs: Any) -> None:
        await asyncio.Future()

    monkeypatch.setattr(client, "session_update", _stalled_update)
    await server._handle_event(
        "s1",
        ApprovalRequest(
            request_id="req-slow-1",
            call_id="call-slow-1",
            tool_name="bash",
            tool_kind="shell",
            args={"command": "echo hi"},
            session_id="s1",
        ),
        bridge,
        pending,
    )

    assert len(responses) == 1
    assert responses[0].approved is True


@pytest.mark.anyio
@pytest.mark.parametrize("trigger", ["cancel", "close_session", "approval_cancelled"])
async def test_cancel_during_resume_tool_card_update_exits_turn_immediately(
    monkeypatch: pytest.MonkeyPatch, trigger: str
) -> None:
    """Cancelling while restoring a tool card to in_progress stops waiting immediately and finalizes as cancelled."""
    from chrys.foundation.models.approval_reuse import ApprovalReuseOffer

    resume_entered = asyncio.Event()
    release_resume = asyncio.Event()

    host = _FakeHost(
        event_bus=EventBus(),
        events=[
            InvocationToolCallStart(
                origin=InvocationOrigin("turn", "s1", "inv-1", None),
                call_id="call-resume-cancel",
                tool_name="read_file",
                tool_kind="filesystem.read",
                args={"path": "/folder/a.txt"},
                session_id="s1",
            ),
            ApprovalRequest(
                request_id="req-resume-cancel",
                call_id="call-resume-cancel",
                tool_name="read_file",
                presentation_kind="sandbox.read",
                args={"path": "/folder/a.txt"},
                session_id="s1",
                reuse_offer=ApprovalReuseOffer(kind="read_folder", targets=("/folder",)),
            ),
        ],
        outcome=Cancelled(),
    )
    manager = _FakeManager(host)
    client = _FakeClient(option_id="allow_session")
    real_session_update = client.session_update

    async def _blocking_resume_update(session_id: str, update: Any, **kwargs: Any) -> None:
        if isinstance(update, acp_schema.ToolCallProgress) and update.status == "in_progress":
            resume_entered.set()
            await release_resume.wait()
        await real_session_update(session_id=session_id, update=update, **kwargs)

    monkeypatch.setattr(client, "session_update", _blocking_resume_update)

    server = ChrysAcpServer(manager, initial_vision=False)  # type: ignore[arg-type]
    server.on_connect(client)
    await server._watch_nested_wait_cancellations(manager._session)  # type: ignore[arg-type]
    responses: list[ApprovalResponse] = []

    async def _collect(event: ApprovalResponse) -> None:
        responses.append(event)

    await host.event_bus.subscribe(ApprovalResponse, _collect)

    async with running_task(server.prompt([text_block("turn 1")], session_id="s1")) as prompt_task:
        await wait_for_started(resume_entered, prompt_task, description="resume tool card update started")

        # Keep the 5s timeout intact and never release the blocked update event; cancellation must wake immediately.
        if trigger == "cancel":
            await asyncio.wait_for(server.cancel("s1"), timeout=1.0)
        elif trigger == "close_session":
            await asyncio.wait_for(server.close_session("s1"), timeout=1.0)
        else:
            await host.event_bus.publish(ApprovalCancelled(request_id="req-resume-cancel", session_id="s1"))

        response = await asyncio.wait_for(prompt_task, timeout=1.0)

    assert response.stop_reason == "cancelled"
    assert len(responses) == 1
    assert responses[0].approved is False
    assert responses[0].outcome == "cancelled"
    assert responses[0].remember_choice == ""
    assert server._pending_permission_cancels == {}
    assert server._pending_permission_tasks == {}
    if trigger == "close_session":
        assert manager.lifecycle_calls == ["begin_close:s1", "cancel:s1", "close:s1"]

    # Even if the blocked update event later unblocks, no late allow response may be published.
    release_resume.set()
    await asyncio.sleep(0)
    assert len(responses) == 1

    # When the session remains open, a subsequent turn on the same session must succeed immediately.
    if trigger != "close_session":
        host.events = []
        host.outcome = EndTurn()
        next_response = await asyncio.wait_for(server.prompt([text_block("turn 2")], session_id="s1"), timeout=1.0)
        assert next_response.stop_reason == "end_turn"


@pytest.mark.anyio
async def test_workflow_stop_discards_a_question_queued_behind_progress(tmp_path: Path) -> None:
    from tests.orchestration.workflows._hosting import confirm, make_host, make_workdir, write_workflow
    from tests.support.event_capture import capture_event_sequence
    from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for
    from tests.support.workflow_workers import python_workflow

    release = asyncio.Event()

    class SlowClient(_FakeClient):
        async def ext_notification(self, method: str, params: dict[str, Any]) -> None:
            await super().ext_notification(method, params)
            if params.get("state") == "running":
                await release.wait()

    project = make_workdir(tmp_path)
    source = python_workflow("async def ask(value, ctx):\n    return await ctx.ask('Colour?')\n", "ask")
    write_workflow(project, "question", source)
    host = make_host(tmp_path, project=project, allow_user_interaction=True)
    session = ManagedSession("chat", str(project), host)
    manager = create_autospec(AcpSessionManager, instance=True)
    manager.get.return_value = session
    server = ChrysAcpServer(manager, initial_vision=False)
    client = SlowClient()
    server.on_connect(client)
    try:
        await confirm(host, "question")
        await server._watch_nested_wait_cancellations(session)
        params = {"sessionId": "chat", "workflowId": "question"}
        async with (
            capture_event_sequence(host.event_bus, WorkflowNodeAskUser, AskUserTimedOut) as events,
            running_task(server.ext_method("workflows/run", params)) as task,
        ):
            await wait_for(
                lambda: bool(events) or task.done(), timeout=ENGINE_TURN_TIMEOUT, description="workflow question queued"
            )
            assert not task.done()
            stop = {"sessionId": "chat", "runId": host.engine.workflows.active_run_id}
            assert await server.ext_method("workflows/cancel", stop) == {"cancelled": True}
            release.set()
            assert (await task)["outcome"] == "cancelled"
            assert not client.input_requests
            question, withdrawn = events
            assert isinstance(question, WorkflowNodeAskUser) and isinstance(withdrawn, AskUserTimedOut)
            assert question.request_id == withdrawn.request_id
    finally:
        release.set()
        await session.shutdown()

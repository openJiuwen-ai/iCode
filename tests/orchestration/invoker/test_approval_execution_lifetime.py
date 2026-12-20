# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Platform A invoker, caller-shell, ACP transport, workflow, and frontend convergence tests."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from acp.schema import PermissionOption, ToolCallUpdate

from chrys.app.acp.bridge import AcpEventBridge
from chrys.app.acp.server import ChrysAcpServer
from chrys.app.tui.screens.main.dialog_controllers import ApprovalQueueController
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    ApprovalCancelled,
    ApprovalRequest,
    ApprovalResponse,
    ApprovalReviewed,
    AskUserResponse,
    QuestionToUser,
)
from chrys.foundation.models.ask_user import AskUserAnswer
from chrys.foundation.models.execution_validity import ExecutionValidityLatch
from chrys.foundation.models.invocations import InvocationOrigin, PassHandle
from chrys.foundation.trajectory.event_types import EventType
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.kernel import AgentResponse, AgentSession, Message
from chrys.orchestration.invoker.acp_protocol import AcpPermissionBroker, AcpTransportBinding
from chrys.orchestration.invoker.attempts import AttemptTaskHandle
from chrys.orchestration.invoker.contracts import (
    AbortCause,
    Aborted,
    FailureDisposition,
    Ok,
    RunIntent,
    RunRequest,
)
from chrys.orchestration.invoker.kernel import KernelConversation
from chrys.orchestration.invoker.resources import Conversation, OperationLifetime, PassResources
from chrys.orchestration.sub_agents.acp_policy import AcpSubAgentPolicy
from chrys.orchestration.sub_agents.shell import SubAgentToolShell
from chrys.service.acp_client.spec import AcpAgentSpec
from chrys.service.approval.policy import ApprovalMode
from chrys.service.approval.turn_context import TurnContextHolder
from chrys.service.trajectory.approvals import ApprovalDecision
from tests.app.tui.screens.test_dialog_controllers import _ApprovalPort
from tests.service.trajectory._fakes import FakeSink, make_context
from tests.support.waiting import wait_for


class _RecordingObserver:
    def __init__(self) -> None:
        self.bindings: list[Any] = []
        self.started = asyncio.Event()

    async def begin(self, request: RunRequest, resources: PassResources) -> None:
        self.bindings.append(resources.execution_binding)
        self.started.set()

    async def succeeded(self, response: AgentResponse[Any], /) -> None:
        pass

    async def failed(self, error: Exception, /) -> None:
        pass

    async def finished(self) -> None:
        pass

    async def interrupt(self) -> None:
        pass

    def cancelled(self) -> None:
        pass

    def abort_cause(self) -> AbortCause | None:
        return None


async def test_kernel_steer_invalidates_parent_and_child_before_cascade_await_and_keeps_steer_cause() -> None:
    owner = Conversation()
    observer = _RecordingObserver()
    attempt_handle = AttemptTaskHandle()
    attempt_entered = asyncio.Event()
    release_attempt = asyncio.Event()
    child_latches: list[ExecutionValidityLatch] = []

    class _Attempts:
        async def run(
            self,
            messages: list[Message],
            run_kwargs: dict[str, Any],
            *,
            stream: bool,
            service_side: bool,
        ) -> AgentResponse[Any]:
            del messages, run_kwargs, stream, service_side
            from chrys.foundation.models.execution_validity import current_execution_validity

            parent_v = current_execution_validity.get()
            assert parent_v is not None and parent_v.is_valid
            child_latches.append(ExecutionValidityLatch(parent_v))
            attempt_entered.set()
            await release_attempt.wait()
            return AgentResponse(messages=[Message("assistant", ["ok"])])

    backend = KernelConversation(
        owner=owner,
        session=AgentSession(),
        attempts=_Attempts(),  # type: ignore[arg-type]
        attempt_handle=attempt_handle,
        observer=observer,
        run_kwargs=dict,
        stream=lambda: False,
        service_side=lambda: False,
        recorder=None,
        hosted_observed=None,
        start_hooks=(),
        failure_disposition=FailureDisposition.CALLER_DECISION,
    )
    origin = InvocationOrigin("turn", "sess-1", "inv-1", None)
    run_task = asyncio.create_task(backend.run(RunRequest([Message("user", ["hi"])], RunIntent.FRESH, origin)))
    await wait_for(attempt_entered.is_set)

    handle = backend.active_handle
    assert handle is not None
    cascade_entered = asyncio.Event()
    release_cascade = asyncio.Event()
    child_valid_inside_cascade: list[bool] = []
    parent_valid_inside_cascade: list[bool] = []

    async def _blocked_cascade() -> None:
        # Must already be invalid BEFORE cascade awaits anything!
        parent_valid_inside_cascade.append(observer.bindings[0].validity.is_valid)
        child_valid_inside_cascade.append(child_latches[0].is_valid)
        cascade_entered.set()
        await release_cascade.wait()

    steer_task = asyncio.create_task(backend.steer(handle, before_abort=_blocked_cascade))
    await wait_for(cascade_entered.is_set)

    assert parent_valid_inside_cascade == [False]
    assert child_valid_inside_cascade == [False]
    # A concurrent Stop (USER_CANCEL) must not overwrite the latched STEER cause.
    await backend.abort(handle, AbortCause.USER_CANCEL)
    release_cascade.set()
    release_attempt.set()
    await steer_task
    outcome = await run_task

    assert isinstance(outcome, Aborted)
    assert outcome.cause is AbortCause.STEER


async def test_kernel_pass_drains_accepted_commit_tasks_and_rebinds_fresh_latch_on_next_pass() -> None:
    owner = Conversation()
    observer = _RecordingObserver()
    attempt_handle = AttemptTaskHandle()
    commit_started = asyncio.Event()
    release_attempt = asyncio.Event()
    release_commit = asyncio.Event()
    commit_finished = False
    commit_task: asyncio.Task[None] | None = None

    async def _remember_io() -> None:
        nonlocal commit_finished
        commit_started.set()
        await release_commit.wait()
        commit_finished = True

    pass_index = 0

    class _Attempts:
        async def run(
            self,
            messages: list[Message],
            run_kwargs: dict[str, Any],
            *,
            stream: bool,
            service_side: bool,
        ) -> AgentResponse[Any]:
            del messages, run_kwargs, stream, service_side
            nonlocal pass_index, commit_task
            pass_index += 1
            binding = observer.bindings[-1]
            assert binding.validity.is_valid
            if pass_index == 1:
                commit_task = binding.track_commit_task(asyncio.create_task(_remember_io()))
                await commit_started.wait()
                await release_attempt.wait()
            return AgentResponse(messages=[Message("assistant", [f"pass-{pass_index}"])])

    backend = KernelConversation(
        owner=owner,
        session=AgentSession(),
        attempts=_Attempts(),  # type: ignore[arg-type]
        attempt_handle=attempt_handle,
        observer=observer,
        run_kwargs=dict,
        stream=lambda: False,
        service_side=lambda: False,
        recorder=None,
        hosted_observed=None,
        start_hooks=(),
        failure_disposition=FailureDisposition.CALLER_DECISION,
    )
    origin = InvocationOrigin("turn", "sess-1", "inv-drain", None)

    run1: asyncio.Task[Any] | None = None
    try:
        # Pass 1: writer start alone does not mean the pass entered drain.
        run1 = asyncio.create_task(backend.run(RunRequest([Message("user", ["p1"])], RunIntent.FRESH, origin)))
        await wait_for(commit_started.is_set)
        assert not run1.done()
        assert observer.bindings[0].validity.is_valid

        # Allow the attempt to return and wait for the real pass_ended invalidation
        # barrier that immediately precedes commit_tasks.drain().
        release_attempt.set()
        await wait_for(lambda: not observer.bindings[0].validity.is_valid)
        assert not run1.done()
        assert not commit_finished
        assert observer.bindings[0].commit_tasks.has_pending

        # External cancel must not finish run1 early or penetrate into the accepted commit task.
        run1.cancel()
        await asyncio.sleep(0)
        assert not run1.done()
        assert not commit_finished
        assert commit_task is not None and not commit_task.cancelled()

        release_commit.set()
        with pytest.raises(asyncio.CancelledError):
            await run1
        assert commit_finished
        assert not observer.bindings[0].commit_tasks.has_pending

        # Pass 2 on the same invocation must get a brand-new valid latch unaffected by pass 1's invalidation.
        outcome2 = await backend.run(RunRequest([Message("user", ["p2"])], RunIntent.FRESH, origin))
        assert isinstance(outcome2, Ok)
        assert len(observer.bindings) == 2
        assert observer.bindings[0].validity is not observer.bindings[1].validity
        assert not observer.bindings[0].validity.is_valid
        assert not observer.bindings[1].validity.is_valid  # closed at end of pass 2
    finally:
        release_attempt.set()
        release_commit.set()
        if run1 is not None and not run1.done():
            run1.cancel()
            await asyncio.gather(run1, return_exceptions=True)
        await owner.aclose()


async def test_acp_bound_transport_isolates_stale_callbacks_and_commits_allow_synchronously() -> None:
    bus = EventBus()
    turn_context = TurnContextHolder()
    turn_context.replace(["run safe check"])
    broker = AcpPermissionBroker(
        event_bus=bus,
        session_id="sess-acp",
        caller_name="worker",
        mode_getter=lambda: ApprovalMode.MANUAL,
        turn_context=turn_context,
        workspace_roots=["/tmp"],
        workspace_cwd="/tmp",
        approval_judge=None,
        ask_user_timeout_seconds=None,
    )

    options = (
        PermissionOption(optionId="allow", name="Allow", kind="allow_once"),
        PermissionOption(optionId="deny", name="Deny", kind="reject_once"),
    )
    tool_call = ToolCallUpdate(toolCallId="tc-1", title="run_cmd", kind="execute", rawInput={"command": "echo ok"})

    # Transport 1 opens and then closes (invalidating binding 1).
    latch1 = ExecutionValidityLatch(pass_handle=PassHandle("inv-acp", "inv-acp:1"))
    sink1 = FakeSink()
    bound1 = broker.bind_transport(
        AcpTransportBinding(
            validity=latch1.validity,
            pass_handle=latch1.pass_handle,
            trajectory_context=make_context(sink1),
            trajectory_boundary_operation_id=new_analytics_id(),
        )
    )
    latch1.invalidate("transport_closed")

    # Transport 2 opens with a fresh valid binding on the SAME broker.
    latch2 = ExecutionValidityLatch(pass_handle=PassHandle("inv-acp", "inv-acp:2"))
    sink2 = FakeSink()
    bound2 = broker.bind_transport(
        AcpTransportBinding(
            validity=latch2.validity,
            pass_handle=latch2.pass_handle,
            trajectory_context=make_context(sink2),
            trajectory_boundary_operation_id=new_analytics_id(),
        )
    )
    broker.bind_validity(latch2.validity)

    # Late callback on old transport 1 MUST stay cancelled and cannot borrow transport 2's valid binding!
    stale_perm = await bound1.on_permission_request(tool_call, options)
    assert stale_perm.action == "cancelled"

    stale_ask = await bound1.on_ext_method(
        "chrys/request_input",
        {
            "sessionId": "sess-acp",
            "requestId": "ask-1",
            "questions": [{"question": "Continue?", "header": "Q", "options": [{"label": "Yes"}, {"label": "No"}]}],
        },
    )
    assert stale_ask == {"cancelled": True}

    # Valid transport 2 approves and records approval.resolved synchronously via emit_soon (no await after allow).
    async def _approve(event: ApprovalRequest) -> None:
        await bus.publish(ApprovalResponse(request_id=event.request_id, approved=True, session_id="sess-acp"))

    await bus.subscribe(ApprovalRequest, _approve)
    decision2 = await bound2.on_permission_request(tool_call, options)
    assert decision2.action == "allow"
    assert decision2.option_id == "allow"
    resolved = sink2.only(EventType.APPROVAL_RESOLVED).payload
    assert resolved["decision"] == ApprovalDecision.APPROVED
    assert resolved["reason_code"] == "approved"

    # Valid transport 2 input request cancelled if validity expires while waiting.
    q_seen = asyncio.Event()
    q_req: list[str] = []

    async def _on_q(event: QuestionToUser) -> None:
        q_req.append(event.request_id)
        q_seen.set()

    await bus.subscribe(QuestionToUser, _on_q)
    ask_task = asyncio.create_task(
        bound2.on_ext_method(
            "chrys/request_input",
            {
                "sessionId": "sess-acp",
                "requestId": "ask-2",
                "questions": [{"question": "Proceed?", "header": "Q", "options": [{"label": "Yes"}, {"label": "No"}]}],
            },
        )
    )
    await wait_for(q_seen.is_set)
    latch2.invalidate("pass_ended")
    await bus.publish(
        AskUserResponse(request_id=q_req[0], answers=(AskUserAnswer(values=("Yes",)),), session_id="sess-acp")
    )
    assert await ask_task == {"cancelled": True}
    await broker.close()


async def test_tui_controller_bounded_cancel_marker_blocks_late_reviewed_on_all_exits() -> None:
    port = _ApprovalPort()
    port.defer_while_judging = True
    controller = ApprovalQueueController(port)

    req_deferred = ApprovalRequest(
        request_id="req-deferred",
        tool_name="shell",
        args={"command": "echo 1"},
        judging=True,
        session_id="sess-tui",
    )
    await controller.on_request(req_deferred)
    assert "req-deferred" in controller.deferred

    # Cancel while deferred, then deliver a late flagged ApprovalReviewed: must NOT reopen dialog!
    await controller.on_cancelled(ApprovalCancelled(request_id="req-deferred", session_id="sess-tui"))
    assert "req-deferred" not in controller.deferred
    await controller.on_reviewed(
        ApprovalReviewed(request_id="req-deferred", approved=False, reason="flagged late", session_id="sess-tui")
    )
    assert not controller.dialog_open
    assert len(controller.queue) == 0
    assert port.dialogs == []

    # Cancel BEFORE on_request finishes (early cancel tombstone): on_request must drop it silently.
    await controller.on_cancelled(ApprovalCancelled(request_id="req-early", session_id="sess-tui"))
    await controller.on_request(
        ApprovalRequest(request_id="req-early", tool_name="shell", args={}, judging=False, session_id="sess-tui")
    )
    assert not controller.dialog_open
    assert port.dialogs == []


async def test_tui_controller_cancel_before_and_during_preview_suppresses_no_preview_and_dialog() -> None:
    """Cancellation before or while build_approval_body awaits never publishes stale no_preview or opens a dialog."""
    port = _ApprovalPort()
    port.no_preview = "old_string_not_found"
    controller = ApprovalQueueController(port)

    # Case 1: Cancel before on_request arrives — drops before building body or publishing no_preview.
    await controller.on_cancelled(ApprovalCancelled(request_id="req-np-early", session_id="sess-tui"))
    await controller.on_request(
        ApprovalRequest(
            request_id="req-np-early",
            tool_name="edit_file",
            args={"path": "notes.txt"},
            judging=False,
            may_fail_unasked=True,
            session_id="sess-tui",
        )
    )
    assert port.unpreviewed == []
    assert port.dialogs == []

    # Case 2: Cancel arrives WHILE build_approval_body is awaited under request_lock.
    preview_entered = asyncio.Event()
    release_preview = asyncio.Event()
    original_build = port.build_approval_body

    async def _blocking_build(event: ApprovalRequest) -> object | None:
        preview_entered.set()
        await release_preview.wait()
        return await original_build(event)

    port.build_approval_body = _blocking_build  # type: ignore[method-assign]
    req_mid = ApprovalRequest(
        request_id="req-np-mid",
        tool_name="edit_file",
        args={"path": "notes.txt"},
        judging=True,
        may_fail_unasked=True,
        session_id="sess-tui",
    )
    req_task = asyncio.create_task(controller.on_request(req_mid))
    cancel_task: asyncio.Task[None] | None = None
    try:
        await wait_for(lambda: preview_entered.is_set() or req_task.done())
        if req_task.done():
            await req_task
        assert preview_entered.is_set()
        cancel_task = asyncio.create_task(
            controller.on_cancelled(ApprovalCancelled(request_id="req-np-mid", session_id="sess-tui"))
        )
        # Let on_cancelled record its terminal marker and reach request_lock while preview is still pending.
        await asyncio.sleep(0)
        release_preview.set()
        await asyncio.gather(req_task, cancel_task)
    finally:
        release_preview.set()
        for pending in (req_task, cancel_task):
            if pending is not None and not pending.done():
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)

    assert port.unpreviewed == []
    assert port.dialogs == []
    assert port.responses == []
    assert not controller.dialog_open
    # Late flagged verdict must not resurrect the cancelled request.
    await controller.on_reviewed(
        ApprovalReviewed(request_id="req-np-mid", approved=False, reason="late flag", session_id="sess-tui")
    )
    assert port.dialogs == []
    assert len(controller.queue) == 0


async def test_acp_server_cancellation_tombstone_suppresses_pending_and_late_reviewed() -> None:
    server = ChrysAcpServer(manager=MagicMock(), initial_vision=False)
    client = MagicMock()
    client.ext_notification = AsyncMock()
    client.request_permission = AsyncMock()
    server.on_connect(client)

    session_id = "sess-acp-srv"
    bridge = AcpEventBridge()
    pending_approvals: dict[str, ApprovalRequest] = {}
    server._session_pending_approvals[session_id] = pending_approvals

    req = ApprovalRequest(
        request_id="req-judge-1",
        tool_name="shell",
        args={"command": "echo 1"},
        judging=True,
        session_id=session_id,
    )
    await server._handle_event(session_id, req, bridge, pending_approvals)
    assert "req-judge-1" in pending_approvals

    # Out-of-band ApprovalCancelled removes from pending_approvals and plants a tombstone.
    pending_approvals.pop("req-judge-1", None)
    server._deliver_or_record_cancellation(
        server._pending_permission_cancels,
        server._permission_cancel_tombstones,
        (session_id, "req-judge-1"),
    )

    # Late ApprovalReviewed for the cancelled request must neither emit notification nor open permission.
    await server._handle_event(
        session_id,
        ApprovalReviewed(request_id="req-judge-1", approved=False, reason="late flag", session_id=session_id),
        bridge,
        pending_approvals,
    )
    client.ext_notification.assert_not_awaited()
    client.request_permission.assert_not_awaited()

    # Late judging ApprovalRequest matching tombstone is also ignored.
    await server._handle_event(session_id, req, bridge, pending_approvals)
    assert "req-judge-1" not in pending_approvals


async def test_workflow_runner_cancel_invalidates_run_latch_before_scheduler_lock_and_node_timeout_stays_scoped() -> (
    None
):
    from chrys.orchestration.workflows.agent_node import WorkflowAgentShell
    from chrys.orchestration.workflows.runner import WorkflowRunner

    # Verify WorkflowRunner.cancel() invalidates the run latch synchronously even while _lock is held.
    runner = object.__new__(WorkflowRunner)
    runner._terminal = None
    runner._cause = None
    runner._reason = ""
    runner._cancel_task = None
    runner._tasks = set()
    runner._lock = asyncio.Lock()
    runner._scheduler = MagicMock()
    runner._run_validity_latch = ExecutionValidityLatch()
    scheduled_called = asyncio.Event()

    async def _feed(_fn: Any) -> None:
        async with runner._lock:
            scheduled_called.set()

    runner._feed = _feed  # type: ignore[method-assign]
    runner._forget = lambda _task: None  # type: ignore[method-assign]

    child_node_latch = ExecutionValidityLatch(runner._run_validity_latch.validity)
    async with runner._lock:
        cancel_task = runner.cancel(reason="user_cancel")
        # Latch MUST already be invalid synchronously before _feed can acquire _lock!
        assert not runner._run_validity_latch.is_valid
        assert not child_node_latch.is_valid
        assert not scheduled_called.is_set()
    assert cancel_task is not None
    await cancel_task
    assert scheduled_called.is_set()

    # Verify WorkflowAgentShell.abort(CALLER_TIMEOUT) invalidates only active pass (preserving activation latch),
    # while abort(USER_CANCEL) invalidates the activation latch synchronously before sub-agent cascade awaits.
    run_latch = ExecutionValidityLatch()
    shell = object.__new__(WorkflowAgentShell)
    shell._activation_latch = ExecutionValidityLatch(run_latch.validity)
    shell._abort_cause = None
    invalidated_reasons: list[str] = []
    backend_mock = MagicMock()
    backend_mock.invalidate_active = invalidated_reasons.append
    backend_mock.active_handle = None
    cascade_entered = asyncio.Event()
    release_cascade = asyncio.Event()
    activation_valid_during_cascade: list[bool] = []

    sub_agents = MagicMock()

    async def _cascade() -> None:
        activation_valid_during_cascade.append(shell._activation_latch.is_valid)
        cascade_entered.set()
        await release_cascade.wait()

    sub_agents.cascade_abort_all = _cascade
    from chrys.orchestration.workflows.agent_node_build import KernelNodeParts

    parts = object.__new__(KernelNodeParts)
    object.__setattr__(parts, "backend", backend_mock)
    object.__setattr__(parts, "sub_agent_tools", sub_agents)
    shell._parts = parts

    # Single-node timeout: invalidates active pass, keeps activation latch valid for attempt 2.
    timeout_task = asyncio.create_task(shell.abort(AbortCause.CALLER_TIMEOUT))
    await wait_for(cascade_entered.is_set)
    assert invalidated_reasons == [AbortCause.CALLER_TIMEOUT.value]
    assert activation_valid_during_cascade == [True]
    release_cascade.set()
    await timeout_task
    assert shell._activation_latch.is_valid

    # Terminal USER_CANCEL: invalidates activation latch synchronously BEFORE cascade awaits.
    cascade_entered.clear()
    release_cascade.clear()
    activation_valid_during_cascade.clear()
    cancel_shell_task = asyncio.create_task(shell.abort(AbortCause.USER_CANCEL))
    await wait_for(cascade_entered.is_set)
    assert activation_valid_during_cascade == [False]
    assert not shell._activation_latch.is_valid
    release_cascade.set()
    await cancel_shell_task


async def test_acp_cancelled_permission_drops_judge_swallowing_cancel_and_preserves_audit() -> None:
    """ACP permission cancellation bars late judge ApprovalReviewed while preserving owner-only audit."""
    from chrys.service.acp_client.client import PermissionDecision
    from chrys.service.approval.judge import JudgeVerdict

    bus = EventBus()
    turn_context = TurnContextHolder()
    turn_context.replace(["run check"])
    judge_entered = asyncio.Event()
    reviewed: list[ApprovalReviewed] = []
    cancelled: list[ApprovalCancelled] = []

    class _ReturningOnCancelJudge:
        async def evaluate(
            self,
            user_message: str,
            tool_name: str,
            tool_kind: str,
            args: dict[str, Any],
            workspace_roots: list[str],
            request_id: str = "",
            log_dir: Any = None,
            user_messages: list[str] | None = None,
        ) -> JudgeVerdict:
            del user_message, tool_name, tool_kind, args, workspace_roots, request_id, log_dir, user_messages
            judge_entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                return JudgeVerdict(approved=True, reason="late allow", audit={"route": "acp", "late": True})
            raise AssertionError("judge must be cancelled before returning")

    async def _on_reviewed(event: ApprovalReviewed) -> None:
        reviewed.append(event)

    async def _on_cancelled(event: ApprovalCancelled) -> None:
        cancelled.append(event)

    await bus.subscribe(ApprovalReviewed, _on_reviewed)
    await bus.subscribe(ApprovalCancelled, _on_cancelled)

    broker = AcpPermissionBroker(
        event_bus=bus,
        session_id="sess-acp-cancel",
        caller_name="worker",
        mode_getter=lambda: ApprovalMode.AUTO,
        turn_context=turn_context,
        workspace_roots=["/tmp"],
        workspace_cwd="/tmp",
        approval_judge=_ReturningOnCancelJudge(),  # type: ignore[arg-type]
        ask_user_timeout_seconds=None,
    )
    latch = ExecutionValidityLatch(pass_handle=PassHandle("inv-acp", "inv-acp:1"))
    sink = FakeSink()
    bound = broker.bind_transport(
        AcpTransportBinding(
            validity=latch.validity,
            pass_handle=latch.pass_handle,
            trajectory_context=make_context(sink),
            trajectory_boundary_operation_id=new_analytics_id(),
        )
    )
    options = (
        PermissionOption(optionId="allow", name="Allow", kind="allow_once"),
        PermissionOption(optionId="deny", name="Deny", kind="reject_once"),
    )
    tool_call = ToolCallUpdate(toolCallId="tc-cancel", title="run_cmd", kind="execute", rawInput={"command": "ls"})
    perm_task = asyncio.create_task(bound.on_permission_request(tool_call, options))
    await wait_for(judge_entered.is_set)
    perm_task.cancel()
    decision = await perm_task
    await broker.close()

    assert decision == PermissionDecision.cancelled()
    assert reviewed == []
    assert len(cancelled) == 1
    resolved = sink.only(EventType.APPROVAL_RESOLVED).payload
    assert resolved["decision"] == ApprovalDecision.INTERRUPTED
    assert resolved["formal_judge"]["route"] == "acp"


@pytest.mark.parametrize("sandbox_access", [False, True])
async def test_engine_steer_rejects_late_remember_while_cascade_is_blocked(
    tmp_path: Any,
    monkeypatch: pytest.MonkeyPatch,
    agent_engine: Any,
    sandbox_access: bool,
) -> None:
    """Real AgentEngine STEER rejects late human allow+remember arriving while sub-agent cascade is blocked."""
    from unittest.mock import create_autospec

    from chrys.foundation.config.settings import Settings
    from chrys.foundation.events.types import UserMessage
    from chrys.foundation.models.workspace import Workspace
    from chrys.orchestration.engine.build import builder
    from chrys.orchestration.sub_agents import tools as child_tools_module
    from chrys.service.approval.grant_store import ApprovalGrantStore
    from chrys.service.approval.reuse import ApprovalReuseService, FileCandidate, FileKey, ReuseContext, workdir_path
    from chrys.service.llm.mock import MockResponse
    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.agents.schema import (
        AgentProfile,
        ApprovalConfig,
        CompactionConfig,
        ModelConfig,
        SkillsConfig,
        SubAgentRef,
        SubAgentsConfig,
        ToolsConfig,
    )
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.schema import ModelProfile
    from chrys.service.state.store import JsonFileStateStore
    from tests.support.scripted_clients import ErrorMockChatClient
    from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, await_run_task_chain, with_wait_deadline

    @with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
    async def _run() -> None:
        target = tmp_path / "late-write.txt"
        client = ErrorMockChatClient(
            [
                MockResponse(tool_calls=[("write_file", "pending-write", {"path": str(target), "content": "late"})]),
                MockResponse(text="continued"),
                MockResponse(text="continued after stale tool"),
            ]
        )
        monkeypatch.setattr(builder, "create_client", create_autospec(builder.create_client, return_value=client))
        monkeypatch.setattr(
            child_tools_module, "create_client", create_autospec(child_tools_module.create_client, return_value=client)
        )
        models = ModelProfileRegistry()
        models.register(ModelProfile(id="model", name="model", provider="mock", model_id="model", vision=False))
        profiles = AgentProfileRegistry()
        profile = AgentProfile(
            name="Writer",
            instructions="Write the requested file.",
            model=ModelConfig(profile_id="model"),
            tools=ToolsConfig(builtins=["filesystem.write"]),
            skills=SkillsConfig(auto_load_user_agents_skills=False, auto_load_cwd_agents_skills=False),
            approval=ApprovalConfig(default="require"),
            compaction=CompactionConfig(enabled=False),
            sub_agents=SubAgentsConfig(agents=[SubAgentRef(profile="Worker", tool_name="Worker")]),
        )
        profiles.register(profile)
        profiles.register(
            AgentProfile(name="Worker", model=ModelConfig(profile_id="model"), tools=ToolsConfig(builtins=[]))
        )
        bus = EventBus()
        engine = agent_engine(
            bus,
            settings=Settings(
                model_profile_override="model", mutation_coordination=False, workspace_change_notice=False
            ),
            model_registry=models,
            agent_registry=profiles,
            state_store=JsonFileStateStore(tmp_path / "sessions"),
        )
        await engine.start(profile, workspace=Workspace.from_cwd(str(tmp_path)))
        loaded = engine.current.require_loaded()
        sandbox_calls = None
        if sandbox_access:
            from tests.service.agent_middleware.test_sandbox_approval_lifetime import _GrantClient

            sandbox_calls = _GrantClient(loaded.bindings.approval)
            monkeypatch.setattr(loaded.bindings.approval, "_guard_calls", sandbox_calls)
        children = loaded.sub_agent_tools
        reuse = loaded.bindings.approval._reuse
        assert children is not None and reuse is not None
        original_cascade = children.cascade_abort_all
        request_ready = asyncio.Event()
        cascade_entered = asyncio.Event()
        release_cascade = asyncio.Event()
        cancelled = asyncio.Event()
        requests: list[ApprovalRequest] = []

        async def record_request(event: ApprovalRequest) -> None:
            requests.append(event)
            request_ready.set()

        async def record_cancel(event: ApprovalCancelled) -> None:
            if requests and event.request_id == requests[0].request_id:
                cancelled.set()

        async def hold_cascade() -> None:
            cascade_entered.set()
            await release_cascade.wait()
            await original_cascade()

        monkeypatch.setattr(children, "cascade_abort_all", hold_cascade)
        await bus.subscribe(ApprovalRequest, record_request)
        await bus.subscribe(ApprovalCancelled, record_cancel)
        steer_task: asyncio.Task[None] | None = None
        try:
            await bus.publish(UserMessage(text="Write the file."))
            await wait_for(request_ready.is_set)
            run_task = engine.turns.turn_state.lease.run_task
            assert run_task is not None and not run_task.done()
            steer_task = asyncio.create_task(bus.publish(UserMessage(text="Stop writing; only explain.", steer=True)))
            await wait_for(cascade_entered.is_set)
            assert not steer_task.done()
            await bus.publish(
                ApprovalResponse(request_id=requests[0].request_id, approved=True, remember_choice="EXACT_SESSION")
            )
            await wait_for(lambda: target.exists() or cancelled.is_set() or run_task.done())
            if run_task.done():
                await run_task

            restored = ApprovalReuseService(
                ApprovalGrantStore(reuse.service.store.path), ApprovalGrantStore(reuse.service.session_store.path)
            )
            candidate = FileCandidate(
                ReuseContext(reuse.session_id, workdir_path(reuse.runtime.cwd), reuse.workspace_id),
                frozenset({FileKey(path=str(target.resolve()))}),
            )
            assert await asyncio.to_thread(restored.match, candidate) == ()
            assert not target.exists()
            if sandbox_calls is not None:
                assert sandbox_calls.grants == []
                assert sandbox_calls.evidence_seen
        finally:
            release_cascade.set()
            if steer_task is not None:
                await asyncio.gather(steer_task, return_exceptions=True)
            await await_run_task_chain(engine, turn_state=engine.turns.turn_state)
            await bus.unsubscribe(ApprovalRequest, record_request)
            await bus.unsubscribe(ApprovalCancelled, record_cancel)

    await _run()


async def test_acp_request_input_invalidation_during_wait_finished_returns_cancelled() -> None:
    """Invalidation arriving while on_ext_method awaits WaitTrace.finished() still returns cancelled."""
    wait_finished_entered = asyncio.Event()
    release_wait_finished = asyncio.Event()

    class _PausingWaitSink(FakeSink):
        async def emit(self, draft: Any, *, payload_factory: Any = None) -> Any:
            if draft.event_type == EventType.WAIT_FINISHED:
                wait_finished_entered.set()
                await release_wait_finished.wait()
            return await super().emit(draft, payload_factory=payload_factory)

    bus = EventBus()
    turn_context = TurnContextHolder()
    turn_context.replace(["ask user"])
    broker = AcpPermissionBroker(
        event_bus=bus,
        session_id="sess-acp-ask-window",
        caller_name="worker",
        mode_getter=lambda: ApprovalMode.MANUAL,
        turn_context=turn_context,
        workspace_roots=["/tmp"],
        workspace_cwd="/tmp",
        approval_judge=None,
        ask_user_timeout_seconds=None,
    )

    async def _answer(event: QuestionToUser) -> None:
        await bus.publish(
            AskUserResponse(
                request_id=event.request_id,
                answers=(AskUserAnswer(values=("Allow deletion",)),),
                session_id="sess-acp-ask-window",
            )
        )

    await bus.subscribe(QuestionToUser, _answer)
    latch = ExecutionValidityLatch(pass_handle=PassHandle("inv-acp-w", "inv-acp-w:1"))
    sink = _PausingWaitSink()
    bound = broker.bind_transport(
        AcpTransportBinding(
            validity=latch.validity,
            pass_handle=latch.pass_handle,
            trajectory_context=make_context(sink),
            trajectory_boundary_operation_id=new_analytics_id(),
        )
    )
    ask_task = asyncio.create_task(
        bound.on_ext_method(
            "chrys/request_input",
            {
                "sessionId": "acp-s",
                "requestId": "ask-window-1",
                "questions": [{"question": "Delete?", "header": "Confirm", "options": [{"label": "Allow deletion"}]}],
            },
        )
    )
    await wait_for(wait_finished_entered.is_set)
    # Synchronously invalidate while awaiting WaitTrace.finished() ack!
    latch.invalidate("steer")
    release_wait_finished.set()
    reply = await ask_task
    await broker.close()
    await bus.unsubscribe(QuestionToUser, _answer)

    assert reply == {"cancelled": True}


async def test_kernel_owner_close_during_commit_drain_returns_aborted_and_external_cancel_propagates() -> None:
    """Owner close during commit_tasks.drain() converges to Aborted(OWNER_CLOSE); external cancel still propagates."""
    # Subcase 1: USER_CANCEL ends attempt, pass enters drain(), owner.aclose() arrives mid-drain.
    owner1 = Conversation()
    observer1 = _RecordingObserver()
    attempt_handle1 = AttemptTaskHandle()
    commit_started1 = asyncio.Event()
    release_commit1 = asyncio.Event()
    commit_finished1 = False

    async def _commit_work1() -> None:
        nonlocal commit_finished1
        commit_started1.set()
        await release_commit1.wait()
        commit_finished1 = True

    class _AbortThenDrainAttempts:
        async def run(
            self,
            messages: list[Message],
            run_kwargs: dict[str, Any],
            *,
            stream: bool,
            service_side: bool,
        ) -> AgentResponse[Any]:
            del messages, run_kwargs, stream, service_side
            binding = observer1.bindings[-1]
            binding.track_commit_task(asyncio.create_task(_commit_work1()))
            await wait_for(commit_started1.is_set)
            # Yield so backend.abort(USER_CANCEL) can cancel attempt via AttemptTaskHandle.
            await asyncio.Event().wait()
            return AgentResponse(messages=[])

    backend1 = KernelConversation(
        owner=owner1,
        session=AgentSession(),
        attempts=_AbortThenDrainAttempts(),  # type: ignore[arg-type]
        attempt_handle=attempt_handle1,
        observer=observer1,
        run_kwargs=dict,
        stream=lambda: False,
        service_side=lambda: False,
        recorder=None,
        hosted_observed=None,
        start_hooks=(),
        failure_disposition=FailureDisposition.CALLER_DECISION,
    )
    origin1 = InvocationOrigin("turn", "sess-1", "inv-owner-drain", None)
    run_task1 = asyncio.create_task(backend1.run(RunRequest([Message("user", ["hi"])], RunIntent.FRESH, origin1)))
    await wait_for(commit_started1.is_set)
    handle1 = backend1.active_handle
    assert handle1 is not None
    # Trigger USER_CANCEL (cancels L0 attempt -> pass enters commit_tasks.drain()).
    await backend1.abort(handle1, AbortCause.USER_CANCEL)
    await wait_for(lambda: not observer1.bindings[0].validity.is_valid)
    assert not run_task1.done()

    # Now owner.aclose() arrives while pass is blocked in commit_tasks.drain()!
    close_task = asyncio.create_task(owner1.aclose())
    await asyncio.sleep(0)
    assert not close_task.done()
    assert not run_task1.done()
    assert not commit_finished1

    release_commit1.set()
    outcome1 = await run_task1
    await close_task
    assert commit_finished1
    assert isinstance(outcome1, Aborted)
    assert outcome1.cause is AbortCause.OWNER_CLOSE

    # Subcase 2: genuine external cancel during commit_tasks.drain() still propagates CancelledError after drain.
    owner2 = Conversation()
    observer2 = _RecordingObserver()
    commit_started2 = asyncio.Event()
    release_commit2 = asyncio.Event()
    commit_finished2 = False

    async def _commit_work2() -> None:
        nonlocal commit_finished2
        commit_started2.set()
        await release_commit2.wait()
        commit_finished2 = True

    class _OkThenDrainAttempts:
        async def run(
            self,
            messages: list[Message],
            run_kwargs: dict[str, Any],
            *,
            stream: bool,
            service_side: bool,
        ) -> AgentResponse[Any]:
            del messages, run_kwargs, stream, service_side
            observer2.bindings[-1].track_commit_task(asyncio.create_task(_commit_work2()))
            await wait_for(commit_started2.is_set)
            return AgentResponse(messages=[Message("assistant", ["ok"])])

    backend2 = KernelConversation(
        owner=owner2,
        session=AgentSession(),
        attempts=_OkThenDrainAttempts(),  # type: ignore[arg-type]
        attempt_handle=AttemptTaskHandle(),
        observer=observer2,
        run_kwargs=dict,
        stream=lambda: False,
        service_side=lambda: False,
        recorder=None,
        hosted_observed=None,
        start_hooks=(),
        failure_disposition=FailureDisposition.CALLER_DECISION,
    )
    origin2 = InvocationOrigin("turn", "sess-1", "inv-ext-drain", None)
    run_task2 = asyncio.create_task(backend2.run(RunRequest([Message("user", ["hi"])], RunIntent.FRESH, origin2)))
    await wait_for(lambda: commit_started2.is_set() and not observer2.bindings[0].validity.is_valid)
    run_task2.cancel()
    await asyncio.sleep(0)
    assert not run_task2.done()
    release_commit2.set()
    with pytest.raises(asyncio.CancelledError):
        await run_task2
    assert commit_finished2


async def test_kernel_sub_agent_parent_invalidation_before_cascade_publishes_single_cascade_event_and_nested_chain(
    tmp_path: Path,
) -> None:
    """Ancestor invalidation before cascade_abort() emits one InvocationCascadeAborted; valid cancel stays ABORTED."""
    from chrys.foundation.events.types import InvocationCascadeAborted
    from chrys.foundation.tool_kinds import KIND_SHELL, set_tool_kind
    from chrys.kernel import Agent, FunctionTool, LoopRecorder
    from chrys.orchestration.invoker.contracts import SubAgentStatus
    from chrys.orchestration.invoker.resources import OperationLifetime
    from chrys.orchestration.sub_agents.kernel_policy import KernelSubAgentPolicy
    from chrys.orchestration.sub_agents.shell import SubAgentToolShell
    from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
    from chrys.service.agent_middleware.control.hook_commit import HookCommitMiddleware
    from chrys.service.approval.policy import ApprovalPolicy
    from chrys.service.llm.mock import MockChatClient, MockResponse
    from chrys.service.profiles.agents.schema import ApprovalConfig

    async def _run_case(*, invalidate_ancestor: bool) -> tuple[SubAgentStatus, list[InvocationCascadeAborted]]:
        bus = EventBus()
        cascade_events: list[InvocationCascadeAborted] = []
        approval_seen = asyncio.Event()
        approval_req_id = ""

        async def _on_cascade(ev: InvocationCascadeAborted) -> None:
            cascade_events.append(ev)

        async def _on_approval(ev: ApprovalRequest) -> None:
            nonlocal approval_req_id
            approval_req_id = ev.request_id
            approval_seen.set()

        await bus.subscribe(InvocationCascadeAborted, _on_cascade)
        await bus.subscribe(ApprovalRequest, _on_approval)

        # Two-level ancestor chain (e.g. workflow/turn -> parent sub-agent -> grandchild shell).
        grandparent_latch = ExecutionValidityLatch()
        parent_latch = ExecutionValidityLatch(grandparent_latch.validity)
        origin = InvocationOrigin(
            "sub_agent",
            "sess-cascade",
            "sub-grandchild",
            InvocationOrigin("workflow_node", "sess-cascade", "wf-node-1", None),
        )
        shell_tool = FunctionTool(name="shell", func=lambda command="": f"ran:{command}")
        set_tool_kind(shell_tool, KIND_SHELL)
        client = MockChatClient(
            responses=[
                MockResponse(tool_calls=[("shell", "c1", {"command": "rm -rf /tmp/x"})]),
                MockResponse(text="done"),
            ]
        )
        agent = Agent(client=client, tools=[shell_tool], name="Worker")
        sub_session = agent.create_session()
        approval_mw = ApprovalMiddleware(
            ApprovalPolicy(ApprovalConfig(default="require")), bus, session_id="sess-cascade"
        )
        hook_commit = HookCommitMiddleware()
        conv = Conversation()
        op = OperationLifetime()
        shell = SubAgentToolShell(
            origin=origin,
            tool_name="worker",
            agent_name="Worker",
            event_bus=bus,
            operation=op,
            human_failure_decisions=True,
            parent_validity=parent_latch.validity,
        )
        policy = KernelSubAgentPolicy(
            shell=shell,
            conversation=conv,
            agent=agent,
            session=sub_session,
            run_kwargs={"session": sub_session, "middleware": [approval_mw, hook_commit]},
            loop_recorder=LoopRecorder(),
            prompt="do work",
            approval_middleware=approval_mw,
            hook_commit_middleware=hook_commit,
            persist_dir=tmp_path,
        )
        shell.attach_policy(policy)

        run_task = asyncio.create_task(shell.run())
        try:
            await wait_for(approval_seen.is_set)
            if invalidate_ancestor:
                # Ancestor invalidates synchronously while cascade_abort() is still held/pending.
                grandparent_latch.invalidate("user_cancel")
                # Late approval wakes child -> child unwinds via validity BEFORE cascade_abort runs.
                await bus.publish(
                    ApprovalResponse(request_id=approval_req_id, approved=True, session_id="sess-cascade")
                )
            else:
                # External task.cancel() while ancestor chain is STILL valid.
                run_task.cancel()

            with pytest.raises(asyncio.CancelledError):
                await run_task

            if invalidate_ancestor:
                # Subsequent cascade_abort() must be idempotent (never duplicate InvocationCascadeAborted).
                await shell.cascade_abort()
        finally:
            if not run_task.done():
                run_task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await run_task
            await approval_mw.close()
            await conv.aclose()

        return shell.status, cascade_events

    status_cascade, events_cascade = await _run_case(invalidate_ancestor=True)
    assert status_cascade is SubAgentStatus.CASCADE_ABORTED
    assert len(events_cascade) == 1
    assert events_cascade[0].origin.invocation_id == "sub-grandchild"

    status_ext, events_ext = await _run_case(invalidate_ancestor=False)
    assert status_ext is SubAgentStatus.ABORTED
    assert events_ext == []


async def test_acp_sub_agent_parent_invalidation_before_cascade_publishes_single_cascade_event_and_valid_cancel_control(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """ACP sub-agent unwinding on ancestor invalidation before cascade_abort emits one InvocationCascadeAborted."""
    from chrys.foundation.events.types import InvocationCascadeAborted
    from chrys.orchestration.invoker.contracts import SubAgentStatus
    from chrys.service.acp_client import AcpPromptOutcome
    from tests.orchestration.sub_agents._acp_fakes import StreamingAcpClient, install_client

    async def _run_case(*, invalidate_parent: bool) -> tuple[SubAgentStatus, list[InvocationCascadeAborted]]:
        bus = EventBus()
        cascade_events: list[InvocationCascadeAborted] = []
        prompt_entered = asyncio.Event()
        release_prompt = asyncio.Event()

        async def _on_cascade(ev: InvocationCascadeAborted) -> None:
            cascade_events.append(ev)

        await bus.subscribe(InvocationCascadeAborted, _on_cascade)

        class _HoldingAcpClient(StreamingAcpClient):
            async def prompt(self, _prompt: str) -> AcpPromptOutcome:
                prompt_entered.set()
                await release_prompt.wait()
                return AcpPromptOutcome(stop_reason="cancelled", usage=None)

        install_client(monkeypatch, _HoldingAcpClient)
        parent_latch = ExecutionValidityLatch()
        origin = InvocationOrigin("sub_agent", "sess-acp-c", "sub-acp-1", None)
        shell, _policy, broker = _make_acp_lifetime_shell(bus, tmp_path, origin, parent_latch)

        run_task = asyncio.create_task(shell.run())
        try:
            await wait_for(prompt_entered.is_set)
            if invalidate_parent:
                # Parent invalidates while cascade_abort() is still held; prompt returns stop_reason='cancelled'.
                parent_latch.invalidate("user_cancel")
                release_prompt.set()
            else:
                run_task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await run_task
            if invalidate_parent:
                await shell.cascade_abort()
        finally:
            release_prompt.set()
            if not run_task.done():
                run_task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await run_task
            await broker.close()

        return shell.status, cascade_events

    status_cascade, events_cascade = await _run_case(invalidate_parent=True)
    assert status_cascade is SubAgentStatus.CASCADE_ABORTED
    assert len(events_cascade) == 1
    assert events_cascade[0].origin.invocation_id == "sub-acp-1"

    status_ext, events_ext = await _run_case(invalidate_parent=False)
    assert status_ext is not SubAgentStatus.CASCADE_ABORTED
    assert events_ext == []


def _make_acp_lifetime_shell(
    bus: EventBus,
    case_dir: Path,
    origin: InvocationOrigin,
    parent_latch: ExecutionValidityLatch,
    *,
    backoff_schedule: tuple[int, ...] = (60, 60),
    pause_callback: Callable[[], Awaitable[None]] | None = None,
    pending_record_finalizer: Callable[[Path | None], None] | None = None,
) -> tuple[SubAgentToolShell, AcpSubAgentPolicy, AcpPermissionBroker]:
    turn_context = TurnContextHolder()
    turn_context.replace(["parent"])
    broker = AcpPermissionBroker(
        event_bus=bus,
        session_id=origin.session_id,
        caller_name="AcpWorker",
        mode_getter=lambda: ApprovalMode.MANUAL,
        turn_context=turn_context,
        workspace_roots=[str(case_dir)],
        workspace_cwd=str(case_dir),
        approval_judge=None,
        ask_user_timeout_seconds=None,
        validity=parent_latch.validity,
    )
    shell = SubAgentToolShell(
        origin=origin,
        tool_name="acp_worker",
        agent_name="AcpWorker",
        event_bus=bus,
        operation=OperationLifetime(),
        human_failure_decisions=True,
        parent_validity=parent_latch.validity,
    )
    spec = AcpAgentSpec(command="stub-acp", cwd=str(case_dir), stderr_log_path=case_dir / "acp.stderr.log")
    policy = AcpSubAgentPolicy(
        shell=shell,
        prompt="do acp work",
        spec_factory=lambda _attempt: spec,
        broker=broker,
        persist_dir=case_dir,
        max_connect_retries=2,
        backoff_schedule=backoff_schedule,
        pause_callback=pause_callback,
        pending_record_finalizer=pending_record_finalizer,
    )
    shell.attach_policy(policy)
    return shell, policy, broker


@pytest.mark.parametrize("error_kind", ["transport", "idle_timeout", "stateful_connect"])
async def test_acp_sub_agent_parent_invalidation_error_paths_cascade_and_valid_parent_pauses(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    error_kind: str,
) -> None:
    """Parent invalidation before cascade converts ACP transport/idle/stateful-connect errors to CASCADE; valid parent still pauses."""
    from chrys.foundation.events.types import (
        InvocationCascadeAborted,
        InvocationPaused,
        InvocationToolCallResult,
    )
    from chrys.orchestration.invoker.contracts import SubAgentStatus
    from chrys.service.acp_client import AcpPromptOutcome
    from chrys.service.acp_client.errors import AcpConnectError, AcpIdleTimeoutError, AcpTransportError
    from chrys.service.acp_client.spec import AcpPromptUsage
    from tests.orchestration.sub_agents._acp_fakes import StreamingAcpClient, install_client, running_tool_call

    async def _run_case(*, invalidate_parent: bool) -> None:
        case_dir = tmp_path / f"{error_kind}-{'invalid' if invalidate_parent else 'valid'}"
        case_dir.mkdir()
        bus = EventBus()
        cascade_events: list[InvocationCascadeAborted] = []
        pause_events: list[InvocationPaused] = []
        tool_results: list[InvocationToolCallResult] = []
        entered = asyncio.Event()
        release = asyncio.Event()

        async def _on_cascade(ev: InvocationCascadeAborted) -> None:
            cascade_events.append(ev)

        async def _on_pause(ev: InvocationPaused) -> None:
            pause_events.append(ev)

        async def _on_tool_result(ev: InvocationToolCallResult) -> None:
            tool_results.append(ev)

        await bus.subscribe(InvocationCascadeAborted, _on_cascade)
        await bus.subscribe(InvocationPaused, _on_pause)
        await bus.subscribe(InvocationToolCallResult, _on_tool_result)

        class _ErroringAcpClient(StreamingAcpClient):
            async def open_session(self) -> Any:
                handshake = await super().open_session()
                if error_kind == "stateful_connect":
                    await self._sink.put(1, running_tool_call("tc-open", "OpenTool"))
                    entered.set()
                    await release.wait()
                    raise AcpConnectError("dropped after session/new")
                return handshake

            async def prompt(self, _prompt: str) -> AcpPromptOutcome:
                await self._sink.put(1, running_tool_call("tc-prompt", "PromptTool"))
                entered.set()
                await release.wait()
                if error_kind == "transport":
                    raise AcpTransportError(
                        "wire closed",
                        usage=AcpPromptUsage(input_tokens=10, output_tokens=5, total_tokens=15),
                    )
                if error_kind == "idle_timeout":
                    raise AcpIdleTimeoutError("idle timeout", usage=None)
                return AcpPromptOutcome(stop_reason="end_turn", usage=None)

        install_client(monkeypatch, _ErroringAcpClient)
        parent_latch = ExecutionValidityLatch()
        origin = InvocationOrigin("sub_agent", "sess-acp-err", f"sub-acp-{error_kind}", None)
        shell, policy, broker = _make_acp_lifetime_shell(bus, case_dir, origin, parent_latch)

        run_task = asyncio.create_task(shell.run())
        try:
            await wait_for(entered.is_set)
            if invalidate_parent:
                parent_latch.invalidate("session_closing")
                release.set()
                await wait_for(lambda: run_task.done() or shell.status is SubAgentStatus.PAUSED)
                assert run_task.done(), f"expected cascade unwind without pausing, status={shell.status}"
                with pytest.raises(asyncio.CancelledError):
                    await run_task

                assert isinstance(shell.outcome, Aborted)
                assert shell.outcome.cause is AbortCause.CASCADE
                assert shell.status is SubAgentStatus.CASCADE_ABORTED
                assert pause_events == []
                assert list(case_dir.glob("*.json")) == []
                assert len(cascade_events) == 1
                # Observed audit facts (flushed tool call and prompt usage) stay recorded.
                assert any(ev.result == "(interrupted)" for ev in tool_results)
                if error_kind == "transport":
                    assert policy.backend.total_usage_tokens == 15

                # Later real cascade must be idempotent and never emit a second cascade event.
                await shell.cascade_abort()
                assert len(cascade_events) == 1
            else:
                release.set()
                await wait_for(lambda: shell.status is SubAgentStatus.PAUSED and len(pause_events) == 1)
                assert cascade_events == []
                assert (case_dir / f"{origin.invocation_id}.json").exists()
                assert not run_task.done()

                await shell.cascade_abort()
                with pytest.raises(asyncio.CancelledError):
                    await run_task
                assert shell.status is SubAgentStatus.CASCADE_ABORTED
                assert len(cascade_events) == 1
        finally:
            release.set()
            if not run_task.done():
                run_task.cancel()
                await asyncio.gather(run_task, return_exceptions=True)
            await broker.close()
            await bus.unsubscribe(InvocationCascadeAborted, _on_cascade)
            await bus.unsubscribe(InvocationPaused, _on_pause)
            await bus.unsubscribe(InvocationToolCallResult, _on_tool_result)

    await _run_case(invalidate_parent=True)
    await _run_case(invalidate_parent=False)


async def test_acp_sub_agent_parent_invalidation_skips_connect_backoff_terminal_and_force_close_pause(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Stateless connect retry/backoff, terminal ACP errors, and force-close races all honor parent invalidation."""
    from acp.schema import AgentMessageChunk, TextContentBlock

    from chrys.foundation.events.types import (
        InvocationCascadeAborted,
        InvocationPaused,
        InvocationRetryAttempt,
        InvocationToolCallResult,
    )
    from chrys.orchestration.invoker.contracts import SubAgentStatus
    from chrys.service.acp_client import AcpPromptOutcome
    from chrys.service.acp_client.errors import AcpConnectError, AcpRefusalError, AcpTransportError
    from tests.orchestration.sub_agents._acp_fakes import (
        StreamingAcpClient,
        install_client,
        running_tool_call,
        session_notification,
    )

    # Case 1: Stateless AcpConnectError after parent invalidation skips retry event and 60s backoff.
    bus1 = EventBus()
    retries1: list[InvocationRetryAttempt] = []
    cascades1: list[InvocationCascadeAborted] = []
    pauses1: list[InvocationPaused] = []

    async def _cap_retry1(ev: InvocationRetryAttempt) -> None:
        retries1.append(ev)

    async def _cap_cascade1(ev: InvocationCascadeAborted) -> None:
        cascades1.append(ev)

    async def _cap_pause1(ev: InvocationPaused) -> None:
        pauses1.append(ev)

    await bus1.subscribe(InvocationRetryAttempt, _cap_retry1)
    await bus1.subscribe(InvocationCascadeAborted, _cap_cascade1)
    await bus1.subscribe(InvocationPaused, _cap_pause1)
    connect_entered = asyncio.Event()
    release_connect = asyncio.Event()

    class _ConnectFailClient(StreamingAcpClient):
        async def connect(self) -> None:
            connect_entered.set()
            await release_connect.wait()
            raise AcpConnectError("connection refused")

    install_client(monkeypatch, _ConnectFailClient)
    dir1 = tmp_path / "connect-invalid"
    dir1.mkdir()
    parent1 = ExecutionValidityLatch()
    shell1, _policy1, broker1 = _make_acp_lifetime_shell(
        bus1,
        dir1,
        InvocationOrigin("sub_agent", "sess-acp-cls", "sub-conn-invalid", None),
        parent1,
        backoff_schedule=(60, 60),
    )
    task1 = asyncio.create_task(shell1.run())
    try:
        await wait_for(connect_entered.is_set)
        parent1.invalidate("session_closing")
        release_connect.set()
        await wait_for(lambda: task1.done() or bool(retries1))
        assert task1.done() and retries1 == [], f"expected cascade unwind without connect retry, retries={retries1}"
        with pytest.raises(asyncio.CancelledError):
            await task1
        assert isinstance(shell1.outcome, Aborted)
        assert shell1.outcome.cause is AbortCause.CASCADE
        assert shell1.status is SubAgentStatus.CASCADE_ABORTED
        assert retries1 == []
        assert pauses1 == []
        assert list(dir1.glob("*.json")) == []
        assert len(cascades1) == 1
        await shell1.cascade_abort()
        assert len(cascades1) == 1
    finally:
        release_connect.set()
        if not task1.done():
            task1.cancel()
            await asyncio.gather(task1, return_exceptions=True)
        await broker1.close()

    # Case 1 control: valid parent still retries stateless AcpConnectError and succeeds on attempt 2.
    bus1_ok = EventBus()
    retries1_ok: list[InvocationRetryAttempt] = []

    async def _cap_retry1_ok(ev: InvocationRetryAttempt) -> None:
        retries1_ok.append(ev)

    await bus1_ok.subscribe(InvocationRetryAttempt, _cap_retry1_ok)
    connect_calls = 0

    class _ConnectRecoverClient(StreamingAcpClient):
        async def connect(self) -> None:
            nonlocal connect_calls
            connect_calls += 1
            if connect_calls == 1:
                raise AcpConnectError("transient connect drop")

        async def prompt(self, _prompt: str) -> AcpPromptOutcome:
            await self._sink.put(
                1,
                session_notification(
                    AgentMessageChunk(
                        sessionUpdate="agent_message_chunk",
                        content=TextContentBlock(type="text", text="recovered"),
                    )
                ),
            )
            return AcpPromptOutcome(stop_reason="end_turn", usage=None)

    install_client(monkeypatch, _ConnectRecoverClient)
    dir1_ok = tmp_path / "connect-valid"
    dir1_ok.mkdir()
    parent1_ok = ExecutionValidityLatch()
    shell1_ok, _policy1_ok, broker1_ok = _make_acp_lifetime_shell(
        bus1_ok,
        dir1_ok,
        InvocationOrigin("sub_agent", "sess-acp-cls", "sub-conn-valid", None),
        parent1_ok,
        backoff_schedule=(0, 0),
    )
    try:
        text = await shell1_ok.run()
        assert text == "recovered"
        assert shell1_ok.status is SubAgentStatus.COMPLETED
        assert len(retries1_ok) == 1
        assert connect_calls == 2
    finally:
        await broker1_ok.close()

    # Case 2: Terminal AcpRefusalError after parent invalidation cascades instead of returning COMPLETED.
    bus2 = EventBus()
    cascades2: list[InvocationCascadeAborted] = []
    tool_results2: list[InvocationToolCallResult] = []

    async def _cap_cascade2(ev: InvocationCascadeAborted) -> None:
        cascades2.append(ev)

    async def _cap_tool2(ev: InvocationToolCallResult) -> None:
        tool_results2.append(ev)

    await bus2.subscribe(InvocationCascadeAborted, _cap_cascade2)
    await bus2.subscribe(InvocationToolCallResult, _cap_tool2)
    refusal_entered = asyncio.Event()
    release_refusal = asyncio.Event()

    class _RefusingClient(StreamingAcpClient):
        async def prompt(self, _prompt: str) -> AcpPromptOutcome:
            await self._sink.put(1, running_tool_call("tc-refusal", "RefusalTool"))
            refusal_entered.set()
            await release_refusal.wait()
            raise AcpRefusalError("refused")

    install_client(monkeypatch, _RefusingClient)
    dir2 = tmp_path / "refusal-invalid"
    dir2.mkdir()
    parent2 = ExecutionValidityLatch()
    shell2, _policy2, broker2 = _make_acp_lifetime_shell(
        bus2, dir2, InvocationOrigin("sub_agent", "sess-acp-cls", "sub-refusal-invalid", None), parent2
    )
    task2 = asyncio.create_task(shell2.run())
    try:
        await wait_for(refusal_entered.is_set)
        parent2.invalidate("user_cancel")
        release_refusal.set()
        with pytest.raises(asyncio.CancelledError):
            await task2
        assert isinstance(shell2.outcome, Aborted)
        assert shell2.outcome.cause is AbortCause.CASCADE
        assert shell2.status is SubAgentStatus.CASCADE_ABORTED
        assert len(cascades2) == 1
        assert any(ev.result == "(interrupted)" for ev in tool_results2)
    finally:
        release_refusal.set()
        if not task2.done():
            task2.cancel()
            await asyncio.gather(task2, return_exceptions=True)
        await broker2.close()

    # Case 3: Parent invalidation landing during force_close() after AcpTransportError still converges to CASCADE.
    bus3 = EventBus()
    cascades3: list[InvocationCascadeAborted] = []
    pauses3: list[InvocationPaused] = []

    async def _cap_cascade3(ev: InvocationCascadeAborted) -> None:
        cascades3.append(ev)

    async def _cap_pause3(ev: InvocationPaused) -> None:
        pauses3.append(ev)

    await bus3.subscribe(InvocationCascadeAborted, _cap_cascade3)
    await bus3.subscribe(InvocationPaused, _cap_pause3)
    parent3 = ExecutionValidityLatch()

    class _InvalidateInForceCloseClient(StreamingAcpClient):
        async def prompt(self, _prompt: str) -> AcpPromptOutcome:
            raise AcpTransportError("wire closed", usage=None)

        async def force_close(self) -> None:
            parent3.invalidate("session_closing")
            await super().force_close()

    install_client(monkeypatch, _InvalidateInForceCloseClient)
    dir3 = tmp_path / "force-close-invalid"
    dir3.mkdir()
    shell3, _policy3, broker3 = _make_acp_lifetime_shell(
        bus3, dir3, InvocationOrigin("sub_agent", "sess-acp-cls", "sub-fc-invalid", None), parent3
    )
    task3 = asyncio.create_task(shell3.run())
    try:
        await wait_for(lambda: task3.done() or shell3.status is SubAgentStatus.PAUSED)
        assert task3.done(), f"expected cascade unwind after force_close invalidation, status={shell3.status}"
        with pytest.raises(asyncio.CancelledError):
            await task3
        assert isinstance(shell3.outcome, Aborted)
        assert shell3.outcome.cause is AbortCause.CASCADE
        assert shell3.status is SubAgentStatus.CASCADE_ABORTED
        assert pauses3 == []
        assert list(dir3.glob("*.json")) == []
        assert len(cascades3) == 1
    finally:
        if not task3.done():
            task3.cancel()
            await asyncio.gather(task3, return_exceptions=True)
        await broker3.close()


@pytest.mark.parametrize("window", ["prepare_pause", "record_pause", "valid"])
async def test_sub_agent_shell_pause_boundaries_honor_parent_invalidation_across_prepare_and_record_awaits(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    window: str,
) -> None:
    """Common shell pause boundaries refuse to pause or announce InvocationPaused when parent invalidates mid-await."""
    from chrys.foundation.events.types import InvocationCascadeAborted, InvocationPaused
    from chrys.orchestration.invoker.contracts import SubAgentStatus
    from chrys.service.acp_client import AcpPromptOutcome
    from chrys.service.acp_client.errors import AcpTransportError
    from tests.orchestration.sub_agents._acp_fakes import StreamingAcpClient, install_client

    case_dir = tmp_path / f"pause-window-{window}"
    case_dir.mkdir()
    bus = EventBus()
    cascade_events: list[InvocationCascadeAborted] = []
    pause_events: list[InvocationPaused] = []
    cleanup_paths: list[Path | None] = []
    prepare_entered = asyncio.Event()
    release_prepare = asyncio.Event()
    record_entered = asyncio.Event()
    release_record = asyncio.Event()
    record_called = False

    async def _on_cascade(ev: InvocationCascadeAborted) -> None:
        cascade_events.append(ev)

    async def _on_pause(ev: InvocationPaused) -> None:
        pause_events.append(ev)

    await bus.subscribe(InvocationCascadeAborted, _on_cascade)
    await bus.subscribe(InvocationPaused, _on_pause)

    class _FailPromptClient(StreamingAcpClient):
        async def prompt(self, _prompt: str) -> AcpPromptOutcome:
            raise AcpTransportError("wire closed", usage=None)

    install_client(monkeypatch, _FailPromptClient)
    parent_latch = ExecutionValidityLatch()
    origin = InvocationOrigin("sub_agent", "sess-pause-win", f"sub-win-{window}", None)

    async def _pause_callback() -> None:
        nonlocal record_called
        record_called = True
        record_entered.set()
        if window == "record_pause":
            await release_record.wait()

    shell, policy, broker = _make_acp_lifetime_shell(
        bus,
        case_dir,
        origin,
        parent_latch,
        pause_callback=_pause_callback,
        pending_record_finalizer=cleanup_paths.append,
    )

    async def _gated_prepare_pause() -> None:
        prepare_entered.set()
        if window == "prepare_pause":
            await release_prepare.wait()

    monkeypatch.setattr(policy, "prepare_pause", _gated_prepare_pause)

    run_task = asyncio.create_task(shell.run())
    try:
        if window == "prepare_pause":
            await wait_for(prepare_entered.is_set)
            parent_latch.invalidate("session_closing")
            release_prepare.set()
            await wait_for(lambda: run_task.done() or shell.status is SubAgentStatus.PAUSED)
            assert run_task.done(), f"expected cascade unwind after prepare_pause invalidation, status={shell.status}"
            with pytest.raises(asyncio.CancelledError):
                await run_task
            assert not record_called
            assert list(case_dir.glob("*.json")) == []
            assert pause_events == []
            assert shell.status is SubAgentStatus.CASCADE_ABORTED
            assert len(cascade_events) == 1
            await shell.cascade_abort()
            assert len(cascade_events) == 1
        elif window == "record_pause":
            await wait_for(record_entered.is_set)
            parent_latch.invalidate("session_closing")
            release_record.set()
            await wait_for(lambda: run_task.done() or bool(pause_events))
            assert run_task.done() and pause_events == [], (
                f"expected cascade unwind after record_pause invalidation, pauses={pause_events}"
            )
            with pytest.raises(asyncio.CancelledError):
                await run_task
            assert pause_events == []
            assert shell.status is SubAgentStatus.CASCADE_ABORTED
            assert len(cascade_events) == 1
            assert cleanup_paths == [case_dir / f"{origin.invocation_id}.json"]
            await shell.cascade_abort()
            assert len(cascade_events) == 1
        else:
            await wait_for(lambda: shell.status is SubAgentStatus.PAUSED and len(pause_events) == 1)
            assert cascade_events == []
            assert (case_dir / f"{origin.invocation_id}.json").exists()
            await shell.cascade_abort()
            with pytest.raises(asyncio.CancelledError):
                await run_task
            assert shell.status is SubAgentStatus.CASCADE_ABORTED
            assert len(cascade_events) == 1
    finally:
        release_prepare.set()
        release_record.set()
        if not run_task.done():
            run_task.cancel()
            await asyncio.gather(run_task, return_exceptions=True)
        await broker.close()


async def test_workflow_ancestor_invalidation_converges_to_cascade_while_caller_timeout_stays_scoped(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """ACP conversation and WorkflowAgentShell converge ancestor invalidation to CASCADE while keeping CALLER_TIMEOUT."""
    from chrys.orchestration.invoker.acp import AcpConversation
    from chrys.orchestration.workflows.agent_node import WorkflowAgentShell
    from chrys.service.acp_client import AcpPromptOutcome
    from chrys.service.acp_client.errors import AcpTransportError
    from chrys.service.acp_client.spec import AcpAgentSpec
    from tests.orchestration.sub_agents._acp_fakes import StreamingAcpClient, install_client

    # Part 1: WorkflowAgentShell.abort_cause() distinguishes run-latch invalidation from CALLER_TIMEOUT.
    run_latch = ExecutionValidityLatch()
    wf_shell = object.__new__(WorkflowAgentShell)
    wf_shell._activation_latch = ExecutionValidityLatch(run_latch.validity)
    wf_shell._abort_cause = None
    assert wf_shell.abort_cause() is None
    wf_shell._abort_cause = AbortCause.CALLER_TIMEOUT
    assert wf_shell.abort_cause() is AbortCause.CALLER_TIMEOUT
    assert wf_shell._activation_latch.is_valid
    wf_shell._abort_cause = None
    run_latch.invalidate("user_cancel")
    assert wf_shell.abort_cause() is AbortCause.CASCADE

    # Part 2: Direct AcpConversation with parent_validity (workflow node boundary):
    # ancestor invalidation + AcpTransportError -> Aborted(CASCADE); explicit CALLER_TIMEOUT -> Aborted(CALLER_TIMEOUT).
    async def _run_acp(*, mode: str) -> Any:
        bus = EventBus()
        entered = asyncio.Event()
        release = asyncio.Event()

        class _Client(StreamingAcpClient):
            async def prompt(self, _prompt: str) -> AcpPromptOutcome:
                entered.set()
                await release.wait()
                raise AcpTransportError("wire closed", usage=None)

        install_client(monkeypatch, _Client)
        parent_latch = ExecutionValidityLatch()
        origin = InvocationOrigin("workflow_node", "sess-wf", f"wf-acp-{mode}", None, attempt=1)
        turn_context = TurnContextHolder()
        turn_context.replace(["workflow"])
        broker = AcpPermissionBroker(
            event_bus=bus,
            session_id="sess-wf",
            caller_name="WfAcp",
            mode_getter=lambda: ApprovalMode.BYPASS,
            turn_context=turn_context,
            workspace_roots=[str(tmp_path)],
            workspace_cwd=str(tmp_path),
            approval_judge=None,
            ask_user_timeout_seconds=None,
            validity=parent_latch.validity,
        )
        spec = AcpAgentSpec(command="stub", cwd=str(tmp_path), stderr_log_path=tmp_path / f"{mode}.stderr.log")
        conv = AcpConversation(
            tool_name="wf_acp",
            agent_name="WfAcp",
            prompt="run node",
            origin=origin,
            spec_factory=lambda _attempt: spec,
            broker=broker,
            event_bus=bus,
            terminal_projection=lambda _result: None,
            pass_started=lambda: None,
            session_id="sess-wf",
            parent_validity=parent_latch.validity,
        )
        run_task = asyncio.create_task(conv.run(RunRequest([Message("user", ["run node"])], RunIntent.FRESH, origin)))
        try:
            await wait_for(entered.is_set)
            if mode == "ancestor_invalid":
                parent_latch.invalidate("user_cancel")
            else:
                conv.invalidate_active(AbortCause.CALLER_TIMEOUT.value)
                conv.latch_abort(AbortCause.CALLER_TIMEOUT)
            release.set()
            return await run_task
        finally:
            release.set()
            if not run_task.done():
                run_task.cancel()
                await asyncio.gather(run_task, return_exceptions=True)
            await conv.aclose()

    outcome_cascade = await _run_acp(mode="ancestor_invalid")
    assert isinstance(outcome_cascade, Aborted)
    assert outcome_cascade.cause is AbortCause.CASCADE

    outcome_timeout = await _run_acp(mode="caller_timeout")
    assert isinstance(outcome_timeout, Aborted)
    assert outcome_timeout.cause is AbortCause.CALLER_TIMEOUT

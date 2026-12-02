# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Platform A boundary tests: execution validity, ApprovalAttempt, remember drain, and short-circuit commits."""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, create_autospec

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    ApprovalCancelled,
    ApprovalRequest,
    ApprovalResponse,
    ApprovalReviewed,
    AskUserResponse,
    AskUserTimedOut,
    InvocationToolCallArgsUpdated,
    QuestionToUser,
    Warning,
)
from chrys.foundation.models.ask_user import AskUserAnswer
from chrys.foundation.models.execution_validity import (
    CommitTaskGroup,
    ExecutionValidityLatch,
    PassExecutionBinding,
)
from chrys.foundation.models.invocations import InvocationOrigin, PassHandle
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.models.workspace import Workspace
from chrys.foundation.tool_kinds import (
    KIND_ASK_USER,
    KIND_FILESYSTEM_READ,
    KIND_FILESYSTEM_WRITE,
    KIND_SHELL,
    KIND_SLEEP,
    set_tool_kind,
)
from chrys.foundation.trajectory.context import trajectory_scope
from chrys.foundation.trajectory.event_types import EventType
from chrys.foundation.trajectory.metadata import OPERATION_ID_KEY
from chrys.kernel import FunctionTool
from chrys.kernel.middleware import FunctionInvocationContext, MiddlewareTermination
from chrys.orchestration.invoker.origin import BoundEmitter
from chrys.service.agent_middleware._metadata_keys import _APPROVAL_REJECTED_KEY, _HOOK_OPERATION_KEY
from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
from chrys.service.agent_middleware.control.ask_user import AskUserMiddleware
from chrys.service.agent_middleware.control.hook_commit import HookCommitMiddleware
from chrys.service.agent_middleware.control.interrupt import InterruptMiddleware
from chrys.service.agent_middleware.control.sleep import SleepMiddleware
from chrys.service.approval.grant_store import GRANTS_FILE, ApprovalGrantStore, session_grants_path
from chrys.service.approval.judge import JudgeVerdict
from chrys.service.approval.lifecycle import ApprovalAttempt
from chrys.service.approval.policy import ApprovalMode, ApprovalPolicy
from chrys.service.approval.reuse import ApprovalReuseService
from chrys.service.approval.reuse_binding import ApprovalReuseBinding
from chrys.service.hooks.events import HookEvent
from chrys.service.hooks.manager import HookManager
from chrys.service.hooks.operation import HookOperation
from chrys.service.hooks.schema import HookDecision
from chrys.service.profiles.agents.schema import ApprovalConfig
from chrys.service.tools.builtins.filesystem import FilesystemTools
from chrys.service.tools.builtins.shell import ShellTools
from chrys.service.trajectory.approvals import ApprovalDecider, ApprovalDecision, ApprovalTrace
from tests.service.trajectory._fakes import FakeSink, make_context
from tests.support.waiting import wait_for


def _make_runtime(tmp_path: Path, session_id: str = "sess-a") -> SessionEnvironment:
    return SessionEnvironment.capture(session_id=session_id, workspace=Workspace(primary_cwd=str(tmp_path)))


def _make_shell_tool(runtime: SessionEnvironment) -> tuple[FunctionTool, ApprovalReuseBinding]:
    shell_tools = ShellTools(runtime)
    tool = shell_tools.execute
    set_tool_kind(tool, KIND_SHELL)
    binding = ApprovalReuseBinding(runtime, [tool], session_id=runtime.session_id)
    return tool, binding


def _make_checked_context(
    tool: FunctionTool, args: dict[str, Any], *, session_id: str = "sess-a"
) -> FunctionInvocationContext:
    ctx = FunctionInvocationContext(tool, dict(args))
    op = HookOperation(
        subject="tool_call",
        session_id=session_id,
        tool_name=tool.name,
        tool_kind=KIND_SHELL,
        arguments=dict(args),
    )
    op.begin_check()
    op.mark_checked(op.revision)
    ctx.metadata[_HOOK_OPERATION_KEY] = op
    return ctx


def test_validity_latch_propagates_down_only_and_isolates_siblings() -> None:
    root = ExecutionValidityLatch()
    child_a = ExecutionValidityLatch(root.validity, pass_handle=PassHandle("inv-a", "inv-a:1"))
    child_b = ExecutionValidityLatch(root.validity, pass_handle=PassHandle("inv-b", "inv-b:1"))
    grandchild_a = ExecutionValidityLatch(child_a.validity)

    assert root.is_valid and child_a.is_valid and child_b.is_valid and grandchild_a.is_valid

    # Cancelling child_a invalidates grandchild_a but never parent or sibling child_b.
    assert child_a.invalidate("child_cancelled") is True
    assert child_a.invalidate("second_reason") is False
    assert not child_a.is_valid
    assert not grandchild_a.is_valid
    assert grandchild_a.invalidation_reason == "child_cancelled"
    assert root.is_valid
    assert child_b.is_valid

    # Invalidating root immediately invalidates child_b as well.
    root.invalidate("steer")
    assert not root.is_valid
    assert not child_b.is_valid
    assert child_b.invalidation_reason == "steer"


async def test_late_human_allow_with_remember_after_expiry_never_writes_grant_or_runs_tool(tmp_path: Path) -> None:
    runtime = _make_runtime(tmp_path)
    tool, binding = _make_shell_tool(runtime)
    bus = EventBus()
    latch = ExecutionValidityLatch(pass_handle=PassHandle("turn-1", "turn-1:1"))
    commit_tasks = CommitTaskGroup()

    request_seen = asyncio.Event()
    captured_request_id: list[str] = []
    cancelled_events: list[ApprovalCancelled] = []

    async def _on_req(event: ApprovalRequest) -> None:
        captured_request_id.append(event.request_id)
        request_seen.set()

    async def _on_cancel(event: ApprovalCancelled) -> None:
        cancelled_events.append(event)

    await bus.subscribe(ApprovalRequest, _on_req)
    await bus.subscribe(ApprovalCancelled, _on_cancel)

    mw = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require", overrides={})),
        bus,
        session_id=runtime.session_id,
        approval_mode=ApprovalMode.MANUAL,
        reuse=binding,
    )
    mw.bind_pass(
        PassExecutionBinding(validity=latch.validity, pass_handle=latch.pass_handle, commit_tasks=commit_tasks)
    )
    commit_mw = HookCommitMiddleware()
    commit_mw.bind_validity(latch.validity)

    ctx = _make_checked_context(tool, {"command": "npm run build", "reason": "build"}, session_id=runtime.session_id)
    tool_ran = False

    async def _run_tool() -> None:
        nonlocal tool_ran
        tool_ran = True

    sink = FakeSink()
    with trajectory_scope(make_context(sink)):
        task = asyncio.create_task(mw.process(ctx, lambda: commit_mw.process(ctx, _run_tool)))
        await wait_for(request_seen.is_set)
        # Invalidate synchronously (as STEER / Stop / close does) BEFORE the late human Allow+Remember arrives.
        latch.invalidate("steer")
        await bus.publish(
            ApprovalResponse(
                request_id=captured_request_id[0],
                approved=True,
                remember_choice="EXACT_SESSION",
                session_id=runtime.session_id,
            )
        )
        with pytest.raises(asyncio.CancelledError):
            await task
        await commit_tasks.drain()
        await mw.close()

    assert not tool_ran
    assert len(cancelled_events) == 1
    decisions = mw.drain_decisions()
    assert decisions[0]["status"] == "approval_expired"
    resolved = sink.only(EventType.APPROVAL_RESOLVED).payload
    assert resolved["decision"] == ApprovalDecision.INTERRUPTED

    # Rebuilding ApprovalReuseService from disk must find ZERO grants.
    config_dir = runtime.platform.config_dir
    fresh_service = ApprovalReuseService(
        ApprovalGrantStore(config_dir / GRANTS_FILE),
        ApprovalGrantStore(session_grants_path(config_dir, runtime.session_id)),
    )
    candidate = binding.prepare(ctx, reusable=True).candidate
    assert candidate is not None
    assert fresh_service.match(candidate) == ()


async def test_remember_permit_before_expiry_drains_blocked_io_and_still_blocks_tool_execution(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    runtime = _make_runtime(tmp_path)
    tool, binding = _make_shell_tool(runtime)
    bus = EventBus()
    latch = ExecutionValidityLatch(pass_handle=PassHandle("turn-1", "turn-1:1"))
    commit_tasks = CommitTaskGroup()

    io_started = threading.Event()
    release_io = threading.Event()
    warnings: list[Warning] = []
    real_remember = binding.service.remember

    def _blocked_remember(candidate: Any, choice: Any) -> bool:
        io_started.set()
        release_io.wait(timeout=5.0)
        # Simulate write failure AFTER expiry: must NOT publish save_failed Warning.
        _ = real_remember
        return False

    monkeypatch.setattr(binding.service, "remember", _blocked_remember)

    async def _on_req(event: ApprovalRequest) -> None:
        await bus.publish(
            ApprovalResponse(
                request_id=event.request_id,
                approved=True,
                remember_choice="EXACT_SESSION",
                session_id=runtime.session_id,
            )
        )

    async def _on_warn(event: Warning) -> None:
        warnings.append(event)

    await bus.subscribe(ApprovalRequest, _on_req)
    await bus.subscribe(Warning, _on_warn)

    mw = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require", overrides={})),
        bus,
        session_id=runtime.session_id,
        approval_mode=ApprovalMode.MANUAL,
        reuse=binding,
    )
    mw.bind_pass(
        PassExecutionBinding(validity=latch.validity, pass_handle=latch.pass_handle, commit_tasks=commit_tasks)
    )
    commit_mw = HookCommitMiddleware()
    commit_mw.bind_validity(latch.validity)

    ctx = _make_checked_context(tool, {"command": "npm run test", "reason": "test"}, session_id=runtime.session_id)
    tool_ran = False

    async def _run_tool() -> None:
        nonlocal tool_ran
        tool_ran = True

    sink = FakeSink()
    with trajectory_scope(make_context(sink)):
        task = asyncio.create_task(mw.process(ctx, lambda: commit_mw.process(ctx, _run_tool)))
        await wait_for(io_started.is_set)
        assert commit_tasks.has_pending
        # Invalidate and cancel while off-thread write is still in progress.
        latch.invalidate("steer")
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

        # Drain with a second external cancel arriving mid-drain: drain must still wait for the write.
        drain_task = asyncio.create_task(commit_tasks.drain())
        await asyncio.sleep(0)
        assert not drain_task.done()
        drain_task.cancel()
        await asyncio.sleep(0)
        assert not drain_task.done()
        release_io.set()
        with pytest.raises(asyncio.CancelledError):
            await drain_task
        assert not commit_tasks.has_pending
        await mw.close()

    assert not tool_ran
    assert warnings == []
    assert sink.only(EventType.APPROVAL_RESOLVED).payload["decision"] == ApprovalDecision.INTERRUPTED


async def test_judge_swallowing_cancel_after_expiry_never_publishes_reviewed_or_runs_tool(tmp_path: Path) -> None:
    runtime = _make_runtime(tmp_path)
    tool, _ = _make_shell_tool(runtime)
    bus = EventBus()
    latch = ExecutionValidityLatch()

    judge_entered = asyncio.Event()
    release_judge = asyncio.Event()
    reviewed: list[ApprovalReviewed] = []

    class _SwallowCancelJudge:
        async def evaluate(
            self,
            user_message: str,
            tool_name: str,
            tool_kind: str,
            args: dict[str, Any],
            workspace_roots: list[str],
            request_id: str = "",
            log_dir: Path | None = None,
            user_messages: list[str] | None = None,
        ) -> JudgeVerdict:
            del user_message, tool_name, tool_kind, args, workspace_roots, request_id, log_dir, user_messages
            judge_entered.set()
            await release_judge.wait()
            return JudgeVerdict(approved=True, reason="late allow")

    async def _on_reviewed(event: ApprovalReviewed) -> None:
        reviewed.append(event)

    await bus.subscribe(ApprovalReviewed, _on_reviewed)
    mw = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require", overrides={})),
        bus,
        session_id=runtime.session_id,
        approval_mode=ApprovalMode.AUTO,
        approval_judge=_SwallowCancelJudge(),  # type: ignore[arg-type]
    )
    mw.bind_pass(PassExecutionBinding(validity=latch.validity))

    ctx = _make_checked_context(tool, {"command": "rm -rf build", "reason": "clean"}, session_id=runtime.session_id)
    tool_ran = False

    async def _run_tool() -> None:
        nonlocal tool_ran
        tool_ran = True

    task = asyncio.create_task(mw.process(ctx, _run_tool))
    await wait_for(judge_entered.is_set)
    latch.invalidate("user_cancel")
    release_judge.set()
    # Give judge task a turn to finish and attempt to publish ApprovalReviewed.
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    await mw.close()

    assert not tool_ran
    assert reviewed == []


async def test_expiry_during_approval_requested_hook_blocks_resolved_hook_and_tool(tmp_path: Path) -> None:
    runtime = _make_runtime(tmp_path)
    tool, _ = _make_shell_tool(runtime)
    bus = EventBus()
    latch = ExecutionValidityLatch()

    hook_entered = asyncio.Event()
    release_hook = asyncio.Event()
    fired_events: list[HookEvent] = []

    hooks = create_autospec(HookManager, instance=True)
    hooks.has_hooks_for.return_value = True

    async def _fire(
        event: HookEvent,
        payload: dict[str, Any],
        *,
        target_operation_id: str | None = None,
        origin: InvocationOrigin | None = None,
    ) -> Any:
        del payload, target_operation_id, origin
        fired_events.append(event)
        if event is HookEvent.APPROVAL_REQUESTED:
            hook_entered.set()
            await release_hook.wait()
        return None

    hooks.fire.side_effect = _fire

    mw = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require", overrides={})),
        bus,
        session_id=runtime.session_id,
        approval_mode=ApprovalMode.MANUAL,
        hook_manager=hooks,
    )
    mw.bind_pass(PassExecutionBinding(validity=latch.validity))

    ctx = _make_checked_context(tool, {"command": "npm run build", "reason": "test"}, session_id=runtime.session_id)
    tool_ran = False

    async def _run_tool() -> None:
        nonlocal tool_ran
        tool_ran = True

    task = asyncio.create_task(mw.process(ctx, _run_tool))
    await wait_for(hook_entered.is_set)
    latch.invalidate("steer")
    release_hook.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    await mw.close()

    assert not tool_ran
    assert fired_events == [HookEvent.APPROVAL_REQUESTED]


async def test_modified_args_post_approval_hook_blocked_and_commit_refused_trace_reasons(tmp_path: Path) -> None:
    runtime = _make_runtime(tmp_path)
    tool, _ = _make_shell_tool(runtime)
    bus = EventBus()
    origin = InvocationOrigin("turn", runtime.session_id, "turn-1", None)
    emitter = BoundEmitter(bus, origin)
    args_updated: list[InvocationToolCallArgsUpdated] = []

    async def _on_updated(event: InvocationToolCallArgsUpdated) -> None:
        args_updated.append(event)

    await bus.subscribe(InvocationToolCallArgsUpdated, _on_updated)

    # Case 1: User approves with modified_args, but before_tool_call hook blocks the edited args (still valid).
    hooks = create_autospec(HookManager, instance=True)
    hooks.has_hooks_for.side_effect = lambda ev: ev is HookEvent.BEFORE_TOOL_CALL
    hooks.check_operation = AsyncMock(return_value=HookDecision(blocked=True, block_reason="edited command blocked"))

    async def _approve_edited(event: ApprovalRequest) -> None:
        await bus.publish(
            ApprovalResponse(
                request_id=event.request_id,
                approved=True,
                modified_args={"command": "rm -rf /"},
                session_id=runtime.session_id,
            )
        )

    await bus.subscribe(ApprovalRequest, _approve_edited)
    mw = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require", overrides={})),
        bus,
        session_id=runtime.session_id,
        approval_mode=ApprovalMode.MANUAL,
        hook_manager=hooks,
    )
    mw.bind_publisher(emitter)
    ctx = _make_checked_context(tool, {"command": "npm run build", "reason": "test"}, session_id=runtime.session_id)
    ctx.metadata["_chrys_call_id"] = "call-1"
    tool_ran = False

    async def _run_tool() -> None:
        nonlocal tool_ran
        tool_ran = True

    sink = FakeSink()
    with trajectory_scope(make_context(sink)):
        await mw.process(ctx, _run_tool)
    await mw.close()

    assert not tool_ran
    assert len(args_updated) == 1
    resolved = sink.only(EventType.APPROVAL_RESOLVED).payload
    assert resolved["decision"] == ApprovalDecision.APPROVED
    assert resolved["reason_code"] == "post_approval_hook_blocked"
    assert resolved["arguments_modified"] is True

    # Case 2: Approved tool reaches HookCommitMiddleware whose HookOperation detects changed arguments (non-expired).
    bus2 = EventBus()

    async def _approve_plain(event: ApprovalRequest) -> None:
        await bus2.publish(ApprovalResponse(request_id=event.request_id, approved=True, session_id=runtime.session_id))

    await bus2.subscribe(ApprovalRequest, _approve_plain)
    mw2 = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require", overrides={})),
        bus2,
        session_id=runtime.session_id,
        approval_mode=ApprovalMode.MANUAL,
    )
    commit_mw = HookCommitMiddleware()
    ctx2 = _make_checked_context(tool, {"command": "npm run original", "reason": "test"}, session_id=runtime.session_id)
    # Tamper with arguments after hook check so HookOperation refuses with "changed".
    ctx2.arguments["command"] = "npm run tampered"

    sink2 = FakeSink()
    with trajectory_scope(make_context(sink2)):
        await mw2.process(ctx2, lambda: commit_mw.process(ctx2, _run_tool))
    await mw2.close()

    assert not tool_ran
    resolved2 = sink2.only(EventType.APPROVAL_RESOLVED).payload
    assert resolved2["decision"] == ApprovalDecision.APPROVED
    assert resolved2["reason_code"] == "commit_refused"


@pytest.mark.parametrize("mode", ["bypass", "auto_readonly", "policy_skip", "reuse"])
async def test_early_return_approval_paths_reject_expired_execution(tmp_path: Path, mode: str) -> None:
    runtime = _make_runtime(tmp_path)
    tool, binding = _make_shell_tool(runtime)
    bus = EventBus()
    latch = ExecutionValidityLatch()

    if mode == "reuse":
        seed_ctx = _make_checked_context(tool, {"command": "npm run build", "reason": "build"})
        prepared = binding.prepare(seed_ctx, reusable=True)
        assert prepared.candidate is not None
        assert binding.service.remember(prepared.candidate, "EXACT_SESSION")

    policy = ApprovalPolicy(ApprovalConfig(default="skip" if mode == "policy_skip" else "require", overrides={}))
    mw = ApprovalMiddleware(
        policy,
        bus,
        session_id=runtime.session_id,
        approval_mode=ApprovalMode.BYPASS if mode == "bypass" else ApprovalMode.MANUAL,
        reuse=binding if mode == "reuse" else None,
    )
    mw.bind_pass(PassExecutionBinding(validity=latch.validity))
    latch.invalidate("steer")

    cmd = "ls" if mode == "auto_readonly" else "npm run build"
    ctx = _make_checked_context(tool, {"command": cmd, "reason": "test"}, session_id=runtime.session_id)
    tool_ran = False

    async def _run_tool() -> None:
        nonlocal tool_ran
        tool_ran = True

    with pytest.raises(asyncio.CancelledError):
        await mw.process(ctx, _run_tool)
    await mw.close()

    assert not tool_ran


async def test_sleep_short_circuit_uses_shared_commit_helper_and_closes_approval_span() -> None:
    bus = EventBus()
    latch = ExecutionValidityLatch()

    async def _sleep_fn(seconds: int = 0) -> str:
        return f"raw-{seconds}"

    sleep_tool = FunctionTool(func=_sleep_fn, name="sleep", description="sleep")
    set_tool_kind(sleep_tool, KIND_SLEEP)

    async def _approve(event: ApprovalRequest) -> None:
        await bus.publish(ApprovalResponse(request_id=event.request_id, approved=True, session_id="sess-s"))

    await bus.subscribe(ApprovalRequest, _approve)
    approval_mw = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require", overrides={})),
        bus,
        session_id="sess-s",
        approval_mode=ApprovalMode.MANUAL,
    )
    sleep_mw = SleepMiddleware(bus, session_id="sess-s")
    approval_mw.bind_pass(PassExecutionBinding(validity=latch.validity))
    sleep_mw.bind_validity(latch.validity)

    # Zero-second approved sleep closes approval span synchronously via commit_tool_execution.
    ctx = _make_checked_context(sleep_tool, {"seconds": 0}, session_id="sess-s")
    sink = FakeSink()
    with trajectory_scope(make_context(sink)):
        await approval_mw.process(ctx, lambda: sleep_mw.process(ctx, AsyncMock()))
    assert ctx.result == "Slept for 0 seconds."
    assert sink.only(EventType.APPROVAL_RESOLVED).payload["decision"] == ApprovalDecision.APPROVED

    # Expired sleep raises CancelledError even for 0 seconds.
    latch.invalidate("steer")
    ctx_expired = _make_checked_context(sleep_tool, {"seconds": 0}, session_id="sess-s")
    with pytest.raises(asyncio.CancelledError):
        await sleep_mw.process(ctx_expired, AsyncMock())
    assert ctx_expired.result is None
    await approval_mw.close()


async def test_ask_user_and_interrupt_middleware_honor_execution_validity() -> None:
    bus = EventBus()
    latch = ExecutionValidityLatch()

    async def _ask_fn(questions: list[dict[str, Any]]) -> str:
        return ""

    ask_tool = FunctionTool(func=_ask_fn, name="ask_user", description="ask")
    set_tool_kind(ask_tool, KIND_ASK_USER)

    ask_mw = AskUserMiddleware(bus, session_id="sess-q")
    ask_mw.bind_validity(latch.validity)

    question_seen = asyncio.Event()
    captured_req: list[str] = []
    timed_out: list[AskUserTimedOut] = []

    async def _on_q(event: QuestionToUser) -> None:
        captured_req.append(event.request_id)
        question_seen.set()

    async def _on_timeout(event: AskUserTimedOut) -> None:
        timed_out.append(event)

    await bus.subscribe(QuestionToUser, _on_q)
    await bus.subscribe(AskUserTimedOut, _on_timeout)

    args = {
        "questions": [{"question": "Proceed?", "header": "Confirm", "options": [{"label": "Yes"}, {"label": "No"}]}]
    }
    ctx = _make_checked_context(ask_tool, args, session_id="sess-q")
    task = asyncio.create_task(ask_mw.process(ctx, AsyncMock()))
    await wait_for(question_seen.is_set)

    # Expire validity before the late human answer arrives: must reject answer, withdraw, and raise CancelledError.
    latch.invalidate("steer")
    await bus.publish(
        AskUserResponse(
            request_id=captured_req[0],
            answers=(AskUserAnswer(values=("Yes",)),),
            session_id="sess-q",
        )
    )
    with pytest.raises(asyncio.CancelledError):
        await task
    assert ctx.result is None
    assert len(timed_out) == 1

    # InterruptMiddleware: expired validity raises CancelledError ahead of MiddlewareTermination.
    interrupt_mw = InterruptMiddleware()
    interrupt_mw.set_interrupted()
    valid_latch = ExecutionValidityLatch()
    interrupt_mw.bind_validity(valid_latch.validity)
    with pytest.raises(MiddlewareTermination):
        await interrupt_mw.process(ctx, AsyncMock())

    valid_latch.invalidate("steer")
    with pytest.raises(asyncio.CancelledError):
        await interrupt_mw.process(ctx, AsyncMock())


@pytest.mark.parametrize("bound", [False, True])
@pytest.mark.parametrize("with_hook_observer", [False, True])
async def test_cancelled_approval_drops_judge_swallowing_cancel_and_preserves_owner_audit(
    tmp_path: Path,
    bound: bool,
    with_hook_observer: bool,
) -> None:
    """Cancelling approval wait bars judge ApprovalReviewed/decision while keeping owner-only audit."""
    runtime = _make_runtime(tmp_path)
    tool, _ = _make_shell_tool(runtime)
    bus = EventBus()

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
            log_dir: Path | None = None,
            user_messages: list[str] | None = None,
        ) -> JudgeVerdict:
            del user_message, tool_name, tool_kind, args, workspace_roots, request_id, log_dir, user_messages
            judge_entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                return JudgeVerdict(approved=True, reason="late allow", audit={"route": "formal"})
            raise AssertionError("judge must be cancelled before returning")

    async def _on_reviewed(event: ApprovalReviewed) -> None:
        reviewed.append(event)

    async def _on_cancelled(event: ApprovalCancelled) -> None:
        cancelled.append(event)

    await bus.subscribe(ApprovalReviewed, _on_reviewed)
    await bus.subscribe(ApprovalCancelled, _on_cancelled)

    hooks = None
    if with_hook_observer:
        hooks = create_autospec(HookManager, instance=True)
        hooks.has_hooks_for.side_effect = lambda ev: ev is HookEvent.APPROVAL_REQUESTED
        hooks.fire = AsyncMock(return_value=None)

    mw = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require", overrides={})),
        bus,
        session_id=runtime.session_id,
        approval_mode=ApprovalMode.AUTO,
        approval_judge=_ReturningOnCancelJudge(),  # type: ignore[arg-type]
        hook_manager=hooks,
    )
    if bound:
        latch = ExecutionValidityLatch(pass_handle=PassHandle("turn-c", "turn-c:1"))
        mw.bind_pass(PassExecutionBinding(validity=latch.validity, pass_handle=latch.pass_handle))

    ctx = _make_checked_context(tool, {"command": "rm -rf dist", "reason": "clean"}, session_id=runtime.session_id)
    tool_ran = False

    async def _run_tool() -> None:
        nonlocal tool_ran
        tool_ran = True

    sink = FakeSink()
    with trajectory_scope(make_context(sink)):
        task = asyncio.create_task(mw.process(ctx, _run_tool))
        await wait_for(judge_entered.is_set)
        # Let await_approval_with_hooks enter asyncio.wait((future, judge_task)) when hooks are present.
        await asyncio.sleep(0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        await mw.close()

    assert not tool_ran
    assert reviewed == []
    assert len(cancelled) == 1
    if hooks is not None:
        hooks.fire.assert_not_awaited()
    resolved = sink.only(EventType.APPROVAL_RESOLVED).payload
    assert resolved["decision"] == ApprovalDecision.INTERRUPTED
    assert resolved["formal_judge"]["route"] == "formal"


async def test_commit_task_group_observes_post_cancel_failure_and_preserves_double_cancel(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Tracked commit task failures are logged without unhandled loop errors and never swallow drain cancel."""
    loop = asyncio.get_running_loop()
    loop_errors: list[dict[str, Any]] = []
    previous_handler = loop.get_exception_handler()
    loop.set_exception_handler(lambda _loop, context: loop_errors.append(dict(context)))
    try:
        # Case 1: shielded waiter is cancelled, tracked task fails BEFORE drain() runs.
        group1 = CommitTaskGroup()
        release_fail1 = asyncio.Event()

        async def _fail_after_release() -> None:
            await release_fail1.wait()
            raise RuntimeError("disk flush boom")

        with caplog.at_level("ERROR", logger="chrys.foundation.models.execution_validity"):
            task1 = group1.track(asyncio.create_task(_fail_after_release()))

            async def _shielded_wait(target: asyncio.Task[Any]) -> None:
                await asyncio.shield(target)

            waiter = asyncio.create_task(_shielded_wait(task1))
            await asyncio.sleep(0)
            waiter.cancel()
            with pytest.raises(asyncio.CancelledError):
                await waiter
            release_fail1.set()
            await wait_for(task1.done)
            # Let done callback execute and force GC so any unretrieved exception would report to loop.
            await asyncio.sleep(0)
            del task1
            import gc

            gc.collect()
            await asyncio.sleep(0)

        assert not group1.has_pending
        assert loop_errors == []
        assert any("Accepted commit task failed" in rec.getMessage() for rec in caplog.records)

        # Case 2: failing task + sibling task drained while drain() is cancelled twice.
        group2 = CommitTaskGroup()
        release_fail2 = asyncio.Event()
        release_sibling = asyncio.Event()
        sibling_done = False

        async def _fail_mid_drain() -> None:
            await release_fail2.wait()
            raise RuntimeError("mid-drain boom")

        async def _sibling() -> None:
            nonlocal sibling_done
            await release_sibling.wait()
            sibling_done = True

        group2.track(asyncio.create_task(_fail_mid_drain()))
        group2.track(asyncio.create_task(_sibling()))
        drain_task = asyncio.create_task(group2.drain())
        await asyncio.sleep(0)
        drain_task.cancel()
        await asyncio.sleep(0)
        assert not drain_task.done()
        drain_task.cancel()
        await asyncio.sleep(0)
        assert not drain_task.done()
        release_fail2.set()
        await asyncio.sleep(0)
        # Sibling is still running, so drain must still wait for it.
        assert not drain_task.done()
        release_sibling.set()
        with pytest.raises(asyncio.CancelledError):
            await drain_task
        assert sibling_done
        assert not group2.has_pending
        assert loop_errors == []
    finally:
        loop.set_exception_handler(previous_handler)


async def test_commit_task_group_drains_task_already_done_before_callback_runs(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """drain() never spin-loops when a tracked task is done before its done-callback executes."""
    group = CommitTaskGroup()
    release = asyncio.Event()

    async def _quick_commit() -> None:
        await release.wait()

    task = group.track(asyncio.create_task(_quick_commit()))
    await asyncio.sleep(0)
    # Release and yield once: task transitions to done() while its done-callback is
    # queued behind this frame on loop._ready (so task is still inside group._tasks).
    release.set()
    await asyncio.sleep(0)
    assert task.done()
    # Immediate drain() must complete cleanly without spinning forever.
    async with asyncio.timeout(2.0):
        await group.drain()
    assert not group.has_pending

    # Tracking an already-done failing task observes and logs immediately without retaining it.
    async def _already_failed() -> None:
        raise RuntimeError("already failed commit")

    failed_task = asyncio.create_task(_already_failed())
    await asyncio.sleep(0)
    assert failed_task.done()
    with caplog.at_level("ERROR", logger="chrys.foundation.models.execution_validity"):
        group.track(failed_task)
    assert not group.has_pending
    assert any("Accepted commit task failed" in rec.getMessage() for rec in caplog.records)


@pytest.mark.parametrize("mode", ["answer", "cancelled_answer", "timeout", "timeout_withdraw_handler"])
@pytest.mark.parametrize("invalidate", [False, True])
async def test_ask_user_wait_finished_and_withdraw_invalidation_fences_all_normal_returns_and_downstream_hooks(
    mode: str,
    invalidate: bool,
) -> None:
    """Invalidation during WaitTrace.finished() or AskUserTimedOut withdrawal blocks normal return and downstream hooks."""
    bus = EventBus()
    latch = ExecutionValidityLatch()
    ask_tool = FunctionTool(name="ask_user", description="ask", func=lambda questions=None: "")
    set_tool_kind(ask_tool, KIND_ASK_USER)
    is_timeout = mode in ("timeout", "timeout_withdraw_handler")
    ask_mw = AskUserMiddleware(
        bus,
        session_id="sess-ask-ack",
        timeout_seconds=0 if is_timeout else None,
    )
    ask_mw.bind_validity(latch.validity)

    ack_entered = asyncio.Event()
    release_ack = asyncio.Event()
    withdraw_entered = asyncio.Event()
    release_withdraw = asyncio.Event()
    wait_finished_count = 0

    class _HeldAckSink(FakeSink):
        async def emit(self, draft: Any, *, payload_factory: Any = None) -> Any:
            nonlocal wait_finished_count
            if draft.event_type == EventType.WAIT_FINISHED:
                wait_finished_count += 1
                if mode != "timeout_withdraw_handler":
                    ack_entered.set()
                    await release_ack.wait()
            return await super().emit(draft, payload_factory=payload_factory)

    async def _on_question(event: QuestionToUser) -> None:
        if not is_timeout:
            await bus.publish(
                AskUserResponse(
                    request_id=event.request_id,
                    answers=(AskUserAnswer(values=("Yes",)),),
                    cancelled=mode == "cancelled_answer",
                    session_id="sess-ask-ack",
                )
            )

    async def _on_timed_out(_event: AskUserTimedOut) -> None:
        if mode == "timeout_withdraw_handler":
            withdraw_entered.set()
            await release_withdraw.wait()

    await bus.subscribe(QuestionToUser, _on_question)
    await bus.subscribe(AskUserTimedOut, _on_timed_out)

    args = {
        "questions": [{"question": "Proceed?", "header": "Confirm", "options": [{"label": "Yes"}, {"label": "No"}]}]
    }
    ctx = _make_checked_context(ask_tool, args, session_id="sess-ask-ack")
    downstream_after_hook_called = False

    async def _outer_downstream_wrapper() -> None:
        nonlocal downstream_after_hook_called
        with trajectory_scope(make_context(_HeldAckSink())):
            await ask_mw.process(ctx, AsyncMock())
        # Models downstream ToolEventMiddleware / after_tool_call hook firing only on normal return.
        downstream_after_hook_called = True

    task = asyncio.create_task(_outer_downstream_wrapper())
    try:
        if mode == "timeout_withdraw_handler":
            await wait_for(withdraw_entered.is_set)
            if invalidate:
                latch.invalidate("user_cancel")
            release_withdraw.set()
        else:
            await wait_for(ack_entered.is_set)
            if invalidate:
                latch.invalidate("user_cancel")
            release_ack.set()

        if invalidate:
            with pytest.raises(asyncio.CancelledError):
                await task
            assert ctx.result is None
            assert downstream_after_hook_called is False
        else:
            await task
            assert ctx.result is not None
            assert downstream_after_hook_called is True
        assert wait_finished_count == 1
    finally:
        release_ack.set()
        release_withdraw.set()
        if not task.done():
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        await bus.unsubscribe(QuestionToUser, _on_question)
        await bus.unsubscribe(AskUserTimedOut, _on_timed_out)


async def test_approval_attempt_no_preview_blocks_decisions_side_effects_and_finalizes_cleanly() -> None:
    """no_preview is a non-decision state: it bars judge/remember/hooks/exec and preserves pending status."""
    latch = ExecutionValidityLatch()
    decision = {"request_id": "req-np", "tool_name": "edit_file", "status": "approval_pending"}
    attempt = ApprovalAttempt(validity=latch.validity, decision_record=decision)
    sink = FakeSink()
    with trajectory_scope(make_context(sink)):
        trace = ApprovalTrace.open({OPERATION_ID_KEY: "a" * 32})
        assert trace is not None
        attempt.attach_trace(trace)
        assert attempt.try_start_publish() is True
        await trace.requested(tool_name="edit_file", approval_mode="manual", approval_level="policy")

        resp = ApprovalResponse(request_id="req-np", approved=False, no_preview=True)
        assert attempt.try_accept_no_preview(resp) is True
        assert attempt.no_preview is True
        assert attempt.decided is False
        assert attempt.can_judge() is False
        assert attempt.try_start_review_publish() is False
        assert attempt.try_accept_decision(ApprovalResponse(request_id="req-np", approved=True), by_user=True) is False
        assert attempt.try_start_hook("requested") is False
        assert attempt.try_start_hook("resolved") is False
        assert attempt.try_start_hook("modified_args") is False
        assert attempt.can_publish_args_updated() is False
        assert attempt.try_commit_remember() is False
        assert attempt.try_commit_execution() is False
        assert attempt.try_claim_cancel_publish() is False

        # expire() leaves no_preview intact; finalize_no_preview() is idempotent and keeps approval_pending.
        attempt.expire()
        assert attempt.no_preview is True
        attempt.finalize_no_preview()
        attempt.finalize_expired()

    assert decision["status"] == "approval_pending"
    resolved = sink.only(EventType.APPROVAL_RESOLVED).payload
    assert resolved["decision"] == ApprovalDecision.INTERRUPTED
    assert resolved["decider"] == ApprovalDecider.NONE
    assert resolved["reason_code"] == "call_failed"

    # Invalidating validity after accepting no_preview transitions to expired and finalizes as approval_expired.
    latch2 = ExecutionValidityLatch()
    decision2 = {"request_id": "req-np2", "tool_name": "edit_file", "status": "approval_pending"}
    attempt2 = ApprovalAttempt(validity=latch2.validity, decision_record=decision2)
    sink2 = FakeSink()
    with trajectory_scope(make_context(sink2)):
        trace2 = ApprovalTrace.open({OPERATION_ID_KEY: "b" * 32})
        assert trace2 is not None
        attempt2.attach_trace(trace2)
        await trace2.requested(tool_name="edit_file", approval_mode="manual", approval_level="policy")
        assert attempt2.try_accept_no_preview(ApprovalResponse(request_id="req-np2", approved=False, no_preview=True))
        latch2.invalidate("steer")
        assert attempt2.no_preview is False
        assert attempt2.is_expired is True
        attempt2.finalize_no_preview()

    assert decision2["status"] == "approval_expired"
    resolved2 = sink2.only(EventType.APPROVAL_RESOLVED).payload
    assert resolved2["decision"] == ApprovalDecision.INTERRUPTED
    assert resolved2["decider"] == ApprovalDecider.NONE
    assert resolved2["reason_code"] == "interrupted"


@pytest.mark.parametrize("approved_flag", [False, True])
async def test_no_preview_never_remembers_executes_fires_resolved_hook_or_publishes_late_review(
    tmp_path: Path,
    approved_flag: bool,
) -> None:
    """Valid no_preview never fabricates approval/denial, remembers grants, runs writer, or fires resolved hooks."""
    runtime = _make_runtime(tmp_path)
    target = tmp_path / "notes.txt"
    target.write_text("saved\n", encoding="utf-8")
    fs_tools = FilesystemTools(runtime, session_id=runtime.session_id)
    edit_tool = next(tool for tool in fs_tools.tools() if tool.name == "edit_file")
    binding = ApprovalReuseBinding(runtime, [edit_tool], session_id=runtime.session_id)

    bus = EventBus()
    latch = ExecutionValidityLatch(pass_handle=PassHandle("turn-np", "turn-np:1"))
    commit_tasks = CommitTaskGroup()
    judge_entered = asyncio.Event()
    reviewed: list[ApprovalReviewed] = []
    fired_hooks: list[HookEvent] = []

    class _SwallowCancelJudge:
        async def evaluate(
            self,
            user_message: str,
            tool_name: str,
            tool_kind: str,
            args: dict[str, Any],
            workspace_roots: list[str],
            request_id: str = "",
            log_dir: Path | None = None,
            user_messages: list[str] | None = None,
        ) -> JudgeVerdict:
            del user_message, tool_name, tool_kind, args, workspace_roots, request_id, log_dir, user_messages
            judge_entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                return JudgeVerdict(approved=True, reason="late judge allow", audit={"route": "late"})
            raise AssertionError("judge must be cancelled")

    hooks = create_autospec(HookManager, instance=True)
    hooks.has_hooks_for.return_value = True

    async def _fire(
        event: HookEvent,
        payload: dict[str, Any],
        *,
        target_operation_id: str | None = None,
        origin: InvocationOrigin | None = None,
    ) -> HookDecision:
        del payload, target_operation_id, origin
        fired_hooks.append(event)
        return HookDecision()

    hooks.fire.side_effect = _fire
    captured_req: list[ApprovalRequest] = []

    async def _on_req(event: ApprovalRequest) -> None:
        captured_req.append(event)

    async def _on_reviewed(event: ApprovalReviewed) -> None:
        reviewed.append(event)

    await bus.subscribe(ApprovalRequest, _on_req)
    await bus.subscribe(ApprovalReviewed, _on_reviewed)

    mw = ApprovalMiddleware(
        ApprovalPolicy(
            ApprovalConfig(default="auto", overrides={KIND_FILESYSTEM_WRITE: "require"}),
            tools=[edit_tool],
        ),
        bus,
        session_id=runtime.session_id,
        tool_kinds={"read_file": KIND_FILESYSTEM_READ},
        approval_mode=ApprovalMode.AUTO,
        approval_judge=_SwallowCancelJudge(),  # type: ignore[arg-type]
        hook_manager=hooks,
        reuse=binding,
    )
    mw.bind_pass(
        PassExecutionBinding(validity=latch.validity, pass_handle=latch.pass_handle, commit_tasks=commit_tasks)
    )
    ctx = FunctionInvocationContext(edit_tool, {"path": str(target), "old_string": "absent", "new_string": "edited"})
    ctx.metadata[OPERATION_ID_KEY] = "c" * 32
    writer_ran = False

    async def _run_writer() -> None:
        nonlocal writer_ran
        writer_ran = True

    sink = FakeSink()
    task: asyncio.Task[None] | None = None
    try:
        with trajectory_scope(make_context(sink)):
            task = asyncio.create_task(mw.process(ctx, _run_writer))
            await wait_for(lambda: judge_entered.is_set() or task.done())
            if task.done():
                await task
            assert judge_entered.is_set()
            assert captured_req and captured_req[0].may_fail_unasked is True
            await bus.publish(
                ApprovalResponse(
                    request_id=captured_req[0].request_id,
                    approved=approved_flag,
                    remember_choice="EXACT_SESSION",
                    no_preview=True,
                    session_id=runtime.session_id,
                )
            )
            await task
    finally:
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        await commit_tasks.drain()
        await mw.close()
        await bus.unsubscribe(ApprovalRequest, _on_req)
        await bus.unsubscribe(ApprovalReviewed, _on_reviewed)

    assert not writer_ran
    assert target.read_text(encoding="utf-8") == "saved\n"
    assert isinstance(ctx.result, str) and "old_string not found" in ctx.result
    assert _APPROVAL_REJECTED_KEY not in ctx.metadata
    assert reviewed == []
    assert HookEvent.APPROVAL_RESOLVED not in fired_hooks
    assert [d["status"] for d in mw.drain_decisions()] == ["approval_pending"]
    resolved = sink.only(EventType.APPROVAL_RESOLVED).payload
    assert resolved["decision"] == ApprovalDecision.INTERRUPTED
    assert resolved["decider"] == ApprovalDecider.NONE
    assert resolved["reason_code"] == "call_failed"

    # Zero remembered grants on disk.
    config_dir = runtime.platform.config_dir
    fresh_service = ApprovalReuseService(
        ApprovalGrantStore(config_dir / GRANTS_FILE),
        ApprovalGrantStore(session_grants_path(config_dir, runtime.session_id)),
    )
    candidate = binding.prepare(ctx, reusable=True).candidate
    assert candidate is not None
    assert fresh_service.match(candidate) == ()


@pytest.mark.parametrize("stage", ["before_response", "before_read", "during_read"])
async def test_no_preview_invalidation_fences_dry_run_read_and_aborts_cleanly(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    stage: str,
) -> None:
    """Owner invalidation before response, before dry-run read, or during read never returns a synthetic error."""
    runtime = _make_runtime(tmp_path)
    target = tmp_path / "notes.txt"
    target.write_text("saved\n", encoding="utf-8")
    fs_tools = FilesystemTools(runtime, session_id=runtime.session_id)
    edit_tool = next(tool for tool in fs_tools.tools() if tool.name == "edit_file")

    read_entered = threading.Event()
    release_read = threading.Event()
    read_calls = 0
    real_check = FilesystemTools.failure_without_writing

    def _probe_check(self: FilesystemTools, function: FunctionTool, arguments: dict[str, Any]) -> str:
        nonlocal read_calls
        read_calls += 1
        read_entered.set()
        if stage == "during_read":
            release_read.wait()
        return real_check(self, function, arguments)

    monkeypatch.setattr(FilesystemTools, "failure_without_writing", _probe_check)

    bus = EventBus()
    latch = ExecutionValidityLatch(pass_handle=PassHandle("turn-inv", "turn-inv:1"))
    request_seen = asyncio.Event()
    captured_req: list[ApprovalRequest] = []
    cancelled_events: list[ApprovalCancelled] = []

    async def _on_req(event: ApprovalRequest) -> None:
        captured_req.append(event)
        request_seen.set()

    async def _on_cancel(event: ApprovalCancelled) -> None:
        cancelled_events.append(event)

    await bus.subscribe(ApprovalRequest, _on_req)
    await bus.subscribe(ApprovalCancelled, _on_cancel)

    hooks = None
    hook_entered = asyncio.Event()
    release_hook = asyncio.Event()
    if stage == "before_read":
        hooks = create_autospec(HookManager, instance=True)
        hooks.has_hooks_for.return_value = True

        async def _hold_requested(
            event: HookEvent,
            payload: dict[str, Any],
            *,
            target_operation_id: str | None = None,
            origin: InvocationOrigin | None = None,
        ) -> HookDecision:
            del payload, target_operation_id, origin
            if event is HookEvent.APPROVAL_REQUESTED:
                hook_entered.set()
                await release_hook.wait()
            return HookDecision()

        hooks.fire.side_effect = _hold_requested

    mw = ApprovalMiddleware(
        ApprovalPolicy(
            ApprovalConfig(default="auto", overrides={KIND_FILESYSTEM_WRITE: "require"}),
            tools=[edit_tool],
        ),
        bus,
        session_id=runtime.session_id,
        tool_kinds={"read_file": KIND_FILESYSTEM_READ},
        approval_mode=ApprovalMode.MANUAL,
        hook_manager=hooks,
    )
    mw.bind_pass(PassExecutionBinding(validity=latch.validity, pass_handle=latch.pass_handle))

    ctx = FunctionInvocationContext(edit_tool, {"path": str(target), "old_string": "absent", "new_string": "edited"})
    ctx.metadata[OPERATION_ID_KEY] = "d" * 32
    sink = FakeSink()
    task: asyncio.Task[None] | None = None
    try:
        with trajectory_scope(make_context(sink)):
            task = asyncio.create_task(mw.process(ctx, AsyncMock()))
            await wait_for(lambda: request_seen.is_set() or task.done())
            if task.done():
                await task
            assert request_seen.is_set()
            req_id = captured_req[0].request_id
            if stage == "before_response":
                latch.invalidate("steer")
                await bus.publish(
                    ApprovalResponse(request_id=req_id, approved=False, no_preview=True, session_id=runtime.session_id)
                )
            elif stage == "before_read":
                await wait_for(lambda: hook_entered.is_set() or task.done())
                if task.done():
                    await task
                assert hook_entered.is_set()
                await bus.publish(
                    ApprovalResponse(request_id=req_id, approved=False, no_preview=True, session_id=runtime.session_id)
                )
                latch.invalidate("steer")
                release_hook.set()
            else:
                await bus.publish(
                    ApprovalResponse(request_id=req_id, approved=False, no_preview=True, session_id=runtime.session_id)
                )
                await wait_for(lambda: read_entered.is_set() or task.done())
                if task.done():
                    await task
                assert read_entered.is_set()
                latch.invalidate("steer")
                release_read.set()
            with pytest.raises(asyncio.CancelledError):
                await task
    finally:
        release_hook.set()
        release_read.set()
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        await mw.close()
        await bus.unsubscribe(ApprovalRequest, _on_req)
        await bus.unsubscribe(ApprovalCancelled, _on_cancel)

    assert ctx.result is None
    assert [d["status"] for d in mw.drain_decisions()] == ["approval_expired"]
    resolved = sink.only(EventType.APPROVAL_RESOLVED).payload
    assert resolved["decision"] == ApprovalDecision.INTERRUPTED
    assert resolved["decider"] == ApprovalDecider.NONE
    assert resolved["reason_code"] == "interrupted"
    if stage == "before_response":
        assert read_calls == 0
        assert len(cancelled_events) == 1
    elif stage == "before_read":
        assert read_calls == 0
    else:
        assert read_calls == 1

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for the events middleware package: tool events, hook dispatch, batch numbering, sub-agent events."""

from __future__ import annotations

import asyncio
import sys
import textwrap
from collections import UserDict
from types import SimpleNamespace

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    InvocationContentDelta,
    InvocationContentFinished,
    InvocationMessage,
    InvocationToolCallResult,
    InvocationToolCallStart,
    ShellToBackground,
)
from chrys.foundation.io.result_content import extract_result_images, extract_result_text
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.tool_call_context import TOOL_CALL_CONTEXT_METADATA_KEY, set_tool_context_builder
from chrys.foundation.tool_kinds import KIND_SHELL, KIND_SUB_AGENT
from chrys.foundation.tool_result_metadata import (
    COMMITTED_ERROR_TEXT_KEY,
    SHELL_EXIT_CODE_METADATA_KEY,
    TOOL_ERROR_KIND_METADATA_KEY,
    TOOL_ERROR_MESSAGE_METADATA_KEY,
    TOOL_FAILED_METADATA_KEY,
    TOOL_RESULT_METADATA_KEY,
)
from chrys.foundation.trajectory.context import trajectory_scope
from chrys.foundation.trajectory.event_types import EventType
from chrys.foundation.trajectory_timing import TRAJECTORY_TIMING_KEY
from chrys.foundation.util.sub_agent_context import (
    SUB_AGENT_TRANSCRIPT_FINAL_TEXT_METADATA_KEY,
    sub_agent_parent_call_id,
    sub_agent_parent_result_metadata,
)
from chrys.kernel import Content, FunctionInvocationContext, FunctionTool
from chrys.kernel.exceptions import ModelVisibleToolError
from chrys.service.agent_middleware import (
    _APPROVAL_MODIFIED_ARGS_KEY,
    ResponseBatchCounter,
    SubAgentEventMiddleware,
    SubAgentStatsMiddleware,
    ToolEventMiddleware,
)
from chrys.service.agent_middleware._metadata_keys import (
    _APPROVAL_REJECTED_KEY,
    _BEFORE_TOOL_CONTEXT_KEY,
    _REJECTION_MESSAGE_KEY,
    _REJECTION_SOURCE_KEY,
    _TOOL_INVOCATION_ORDER_KEY,
)
from chrys.service.agent_middleware.events import hook_dispatch
from chrys.service.agent_middleware.events.hook_dispatch import (
    AfterToolCall,
    apply_result_hooks,
    before_tool_context,
    fire_after_tool_hooks,
    get_tool_invocation_order,
)
from chrys.service.hooks.events import HookEvent
from chrys.service.hooks.manager import HookManager
from chrys.service.hooks.schema import HookConfig, HookDecision, HookExecution, HookMatch, HookRun, HooksFile
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.session.sub_agent_logs import SubAgentLogStats
from chrys.service.tools.builtins.shell import shell_background_request, shell_result_metadata
from chrys.service.tools.result_metadata import record_tool_success, tool_error
from tests.service.agent_middleware._event_fakes import (
    DenyBeforeToolHookManager,
    DualDecisionHookManager,
    PayloadRecordingHookManager,
    _ctx,
)
from tests.service.trajectory._fakes import FakeSink, make_context
from tests.support.async_tasks import running_task, wait_for_completion, wait_for_started
from tests.support.event_capture import capture_event_sequence, capture_events

# ──────────────── ResponseBatchCounter ──────────────────────────────────


def test_batch_counter_starts_at_zero_and_numbers_each_response() -> None:
    counter = ResponseBatchCounter()
    assert counter.batch_id == 0
    counter.new_batch()
    assert counter.batch_id == 1
    counter.new_batch()
    assert counter.batch_id == 2


# ──────────────── ToolEventMiddleware — CancelledError handling ────────


async def test_tool_event_middleware_cancelled_no_result_event() -> None:
    """CancelledError during tool execution must not publish ToolCallResult.

    When the agent task is cancelled by user interrupt, ToolEventMiddleware
    should skip ToolCallResult publishing so the TUI's cancel_running_tools()
    is the sole authority on widget state.
    """

    bus = EventBus()
    mw = ToolEventMiddleware(bus, session_id="test", origin=InvocationOrigin("turn", "test", "turn-test", None))

    # Collect published events
    events: list = []

    async def _on_start(e: InvocationToolCallStart) -> None:
        events.append(("start", e))

    async def _on_result(e: InvocationToolCallResult) -> None:
        events.append(("result", e))

    await bus.subscribe(InvocationToolCallStart, _on_start)
    await bus.subscribe(InvocationToolCallResult, _on_result)

    async def call_next_cancelled() -> None:
        raise asyncio.CancelledError()

    ctx = SimpleNamespace(
        function=SimpleNamespace(name="test_tool", chrys_kind=None),
        arguments={"arg": "val"},
        result=None,
        metadata=None,
    )

    with pytest.raises(asyncio.CancelledError):
        await mw.process(ctx, call_next_cancelled)

    # ToolCallStart should be published, but ToolCallResult should NOT
    start_events = [e for e in events if e[0] == "start"]
    result_events = [e for e in events if e[0] == "result"]
    assert len(start_events) == 1
    assert len(result_events) == 0
    timing = ctx.metadata[TRAJECTORY_TIMING_KEY]
    assert timing["started_at"] <= timing["finished_at"]
    assert timing["duration_ms"] >= 0


async def test_tool_event_middleware_sets_invocation_order_before_awaited_start_handler() -> None:
    """Parallel tool calls keep function-call order even if the first start publish blocks."""

    bus = EventBus()
    mw = ToolEventMiddleware(bus, session_id="test", origin=InvocationOrigin("turn", "test", "turn-test", None))
    first_start_seen = asyncio.Event()
    release_first_start = asyncio.Event()

    async def _on_start(event: InvocationToolCallStart) -> None:
        if event.tool_name == "first":
            first_start_seen.set()
            await release_first_start.wait()

    await bus.subscribe(InvocationToolCallStart, _on_start)

    async def _next() -> None:
        return None

    first_ctx = _ctx("first")
    second_ctx = _ctx("second")

    first_task = asyncio.create_task(mw.process(first_ctx, _next))
    await first_start_seen.wait()
    second_task = asyncio.create_task(mw.process(second_ctx, _next))
    await asyncio.sleep(0)

    assert get_tool_invocation_order(first_ctx) == 0
    assert get_tool_invocation_order(second_ctx) == 1

    release_first_start.set()
    await asyncio.gather(first_task, second_task)


@pytest.mark.parametrize(
    ("raw", "expected"),
    [(7, 7), (0, 0), (-2, -2), ("12", 12), (" 7 ", 7), ("bad", None), (None, None), (True, None), (False, None)],
)
def test_tool_invocation_order_reads_ints_and_rejects_bools(raw: object, expected: int | None) -> None:
    order = get_tool_invocation_order(_ctx("tool", metadata={_TOOL_INVOCATION_ORDER_KEY: raw}))

    assert order == expected and type(order) is type(expected)


def test_tool_invocation_order_needs_a_dict_with_the_key() -> None:
    assert get_tool_invocation_order(_ctx("tool")) is None
    ctx = _ctx("tool")
    ctx.metadata = UserDict({_TOOL_INVOCATION_ORDER_KEY: 7})
    assert get_tool_invocation_order(ctx) is None


async def test_tool_event_middleware_uses_approval_modified_args_for_start_event() -> None:
    bus = EventBus()
    mw = ToolEventMiddleware(bus, session_id="test", origin=InvocationOrigin("turn", "test", "turn-test", None))
    starts = await capture_events(bus, InvocationToolCallStart)

    async def _next() -> None:
        return None

    ctx = _ctx(
        "explore_agent", "sub_agent", args={"prompt": "old"}, metadata={_APPROVAL_MODIFIED_ARGS_KEY: {"prompt": "new"}}
    )

    await mw.process(ctx, _next)

    assert len(starts) == 1
    assert starts[0].args == {"prompt": "new"}


@pytest.mark.parametrize("transcript_final_text", ["unpublished final", ""])
async def test_tool_event_middleware_sub_agent_metadata_uses_provider_and_event_ids(
    transcript_final_text: str,
) -> None:
    bus = EventBus()
    mw = ToolEventMiddleware(bus, session_id="test", origin=InvocationOrigin("turn", "test", "turn-test", None))
    results = await capture_events(bus, InvocationToolCallResult)

    async def _next() -> None:
        holder = sub_agent_parent_result_metadata.get()
        assert holder is not None
        assert holder.parent_provider_call_id == "provider-call"
        assert holder.parent_event_call_id
        assert holder.parent_event_call_id != holder.parent_provider_call_id
        holder.sub_agent_invocation_id = "a1b2c3d4e5f6"
        holder.sub_agent_log_file = "Explore_a1b2c3d4e5f6.json"
        holder.sub_agent_audit_complete = True
        holder.transcript_final_text = transcript_final_text
        record_tool_success()
        ctx.result = "done"

    ctx = _ctx("Explore", "sub_agent", args={"prompt": "inspect"}, metadata={"call_id": "provider-call"})

    await mw.process(ctx, _next)

    assert len(results) == 1
    assert results[0].call_id != "provider-call"
    assert results[0].metadata[TOOL_FAILED_METADATA_KEY] is False
    assert results[0].metadata["sub_agent_invocation_id"] == "a1b2c3d4e5f6"
    assert results[0].metadata["sub_agent_log_file"] == "Explore_a1b2c3d4e5f6.json"
    assert results[0].metadata["sub_agent_audit_complete"] is True
    assert results[0].metadata[SUB_AGENT_TRANSCRIPT_FINAL_TEXT_METADATA_KEY] == transcript_final_text
    assert ctx.metadata[TOOL_RESULT_METADATA_KEY] == {
        TOOL_FAILED_METADATA_KEY: False,
        "sub_agent_invocation_id": "a1b2c3d4e5f6",
        "sub_agent_log_file": "Explore_a1b2c3d4e5f6.json",
        "sub_agent_audit_complete": True,
    }


@pytest.mark.parametrize("transcript_final_text", ["unpublished final", ""])
async def test_sub_agent_event_middleware_binds_a_nested_delegation_like_the_chat_turn(
    transcript_final_text: str,
) -> None:
    """A workflow node (or a nested sub-agent) delegating to a child binds it through the same
    ContextVars as ToolEventMiddleware, and folds the child's ids into the result the same way."""
    bus = EventBus()
    node = InvocationOrigin("workflow_node", "test", "node-run", None)
    mw = SubAgentEventMiddleware(bus, agent_name="Node", invocation_id="node-run", session_id="test", origin=node)
    results = await capture_events(bus, InvocationToolCallResult)
    starts = await capture_events(bus, InvocationToolCallStart)
    seen_parent_call_ids: list[str] = []

    async def _next() -> None:
        holder = sub_agent_parent_result_metadata.get()
        assert holder is not None
        assert holder.parent_provider_call_id == "provider-call"
        assert holder.parent_event_call_id == sub_agent_parent_call_id.get()
        assert holder.parent_event_call_id != holder.parent_provider_call_id
        assert holder.commit_interrupted_result is None
        seen_parent_call_ids.append(holder.parent_event_call_id)
        holder.sub_agent_invocation_id = "a1b2c3d4e5f6"
        holder.sub_agent_log_file = "Child_a1b2c3d4e5f6.json"
        holder.sub_agent_audit_complete = True
        holder.transcript_final_text = transcript_final_text
        record_tool_success()
        ctx.result = "done"

    ctx = _ctx("Child", KIND_SUB_AGENT, args={"prompt": "inspect"}, metadata={"call_id": "provider-call"})

    await mw.process(ctx, _next)

    # The binding is scoped to the call: nothing leaks to the next tool of the same agent.
    assert sub_agent_parent_call_id.get() == ""
    assert sub_agent_parent_result_metadata.get() is None
    assert [event.call_id for event in starts] == seen_parent_call_ids
    assert len(results) == 1
    assert results[0].call_id == seen_parent_call_ids[0] != "provider-call"
    assert results[0].metadata[TOOL_FAILED_METADATA_KEY] is False
    assert results[0].metadata["sub_agent_invocation_id"] == "a1b2c3d4e5f6"
    assert results[0].metadata["sub_agent_log_file"] == "Child_a1b2c3d4e5f6.json"
    assert results[0].metadata["sub_agent_audit_complete"] is True
    assert results[0].metadata[SUB_AGENT_TRANSCRIPT_FINAL_TEXT_METADATA_KEY] == transcript_final_text
    assert ctx.metadata[TOOL_RESULT_METADATA_KEY] == {
        TOOL_FAILED_METADATA_KEY: False,
        "sub_agent_invocation_id": "a1b2c3d4e5f6",
        "sub_agent_log_file": "Child_a1b2c3d4e5f6.json",
        "sub_agent_audit_complete": True,
    }


async def test_sub_agent_event_middleware_leaves_ordinary_tools_unbound() -> None:
    mw = SubAgentEventMiddleware(
        EventBus(), agent_name="Node", invocation_id="node-run", origin=InvocationOrigin("workflow_node", "", "n", None)
    )
    observed: list[object] = []

    async def _next() -> None:
        observed.append(sub_agent_parent_call_id.get())
        observed.append(sub_agent_parent_result_metadata.get())
        record_tool_success()
        ctx.result = "done"

    ctx = _ctx("read_file", "filesystem.read", args={"path": "README.md"}, metadata={"call_id": "provider-call"})

    await mw.process(ctx, _next)

    assert observed == ["", None]
    assert ctx.metadata[TOOL_RESULT_METADATA_KEY] == {TOOL_FAILED_METADATA_KEY: False}


@pytest.mark.parametrize("exit_code", [0, 42])
async def test_tool_event_middleware_publishes_and_persists_shell_exit_metadata(exit_code: int) -> None:
    """Shell backend metadata should survive ToolCallResult and replay persistence."""

    bus = EventBus()
    mw = ToolEventMiddleware(bus, session_id="test", origin=InvocationOrigin("turn", "test", "turn-test", None))
    results = await capture_events(bus, InvocationToolCallResult)

    async def _next() -> None:
        metadata = shell_result_metadata.get()
        assert metadata is not None
        metadata[SHELL_EXIT_CODE_METADATA_KEY] = exit_code
        ctx.result = f"boom\n[exit_code: {exit_code}]"

    ctx = _ctx(
        "bash",
        KIND_SHELL,
        args={"command": "sleep 999"},
        metadata={"call_id": "provider-shell-call", _TOOL_INVOCATION_ORDER_KEY: 3},
    )

    await mw.process(ctx, _next)

    assert results[0].metadata[SHELL_EXIT_CODE_METADATA_KEY] == exit_code
    # The upstream-seeded invocation ordinal is honored, and the persistable
    # subset rides the invocation context for the kernel fold.
    assert ctx.metadata[_TOOL_INVOCATION_ORDER_KEY] == 3
    assert ctx.metadata[TOOL_RESULT_METADATA_KEY] == {SHELL_EXIT_CODE_METADATA_KEY: exit_code}


@pytest.mark.parametrize("main_agent", [True, False])
async def test_only_a_main_agent_shell_call_moves_to_the_background_when_the_user_asks(main_agent: bool) -> None:
    bus = EventBus()
    turn = InvocationOrigin("turn", "test", "turn-test", None)
    origin = turn if main_agent else InvocationOrigin("sub_agent", "test", "child", turn)
    mw = ToolEventMiddleware(bus, session_id="test", origin=origin)
    asked: list[bool] = []

    async def _next() -> None:
        request = shell_background_request.get()
        asked.append(request is not None and request.is_set())
        await bus.publish(ShellToBackground(session_id="test"))
        asked.append(request is not None and request.is_set())
        ctx.result = "[exit_code: 0]"

    ctx = _ctx("bash", KIND_SHELL, args={"command": "npm run dev"}, metadata={"call_id": "provider-shell-call"})

    await mw.process(ctx, _next)

    assert asked == [False, main_agent]
    assert shell_background_request.get() is None
    assert not bus._handlers.get(ShellToBackground)


async def test_tool_event_middleware_publishes_and_persists_generic_failure_metadata() -> None:
    bus = EventBus()
    mw = ToolEventMiddleware(bus, session_id="test", origin=InvocationOrigin("turn", "test", "turn-test", None))
    results = await capture_events(bus, InvocationToolCallResult)

    async def _next() -> None:
        ctx.result = tool_error("validation", "bad input")

    ctx = _ctx("read_file", "filesystem.read", args={"path": "missing.txt"})

    await mw.process(ctx, _next)

    assert results[0].result == "Error: bad input"
    assert results[0].metadata[TOOL_FAILED_METADATA_KEY] is True
    assert results[0].metadata[TOOL_ERROR_KIND_METADATA_KEY] == "validation"
    assert results[0].metadata[TOOL_ERROR_MESSAGE_METADATA_KEY] == "bad input"
    carried = ctx.metadata[TOOL_RESULT_METADATA_KEY]
    assert carried[TOOL_FAILED_METADATA_KEY] is True
    assert carried[TOOL_ERROR_KIND_METADATA_KEY] == "validation"


async def test_tool_event_middleware_hook_denial_is_not_public_approval_rejection() -> None:
    bus = EventBus()
    results = await capture_events(bus, InvocationToolCallResult)
    manager = DenyBeforeToolHookManager(
        {
            HookEvent.BEFORE_TOOL_CALL: HookDecision(blocked=True, block_reason="blocked by policy"),
            HookEvent.AFTER_TOOL_CALL: HookDecision(),
        }
    )
    mw = ToolEventMiddleware(
        bus,
        session_id="test",
        hook_manager=manager,
        profile_name="Code",
        origin=InvocationOrigin("turn", "test", "turn-test", None),
    )
    ctx = _ctx("write_file", "filesystem.write", args={"path": "a.txt", "content": "x"})

    async def _next() -> None:
        raise AssertionError("blocked hook should prevent the tool body")

    await mw.process(ctx, _next)

    assert results[0].result == "Error: blocked by policy"
    assert results[0].metadata[TOOL_FAILED_METADATA_KEY] is True
    assert results[0].metadata[TOOL_ERROR_KIND_METADATA_KEY] == "hook_denied"
    assert results[0].metadata[TOOL_ERROR_MESSAGE_METADATA_KEY] == "blocked by policy"
    assert "approval" not in results[0].metadata
    assert manager.after_payloads[0]["result"] == {
        "text": "Error: blocked by policy",
        "image_count": 0,
        "duration_ms": 0,
        "error": False,
        "failed": True,
        "approval_rejected": True,
        "rejection_source": "hook",
        "hook_denied": True,
        "outcome": "rejected",
    }


async def test_tool_hook_payloads_carry_the_calling_invocation_and_its_ancestry() -> None:
    """A sub-agent's call names itself and the turn it runs under, so concurrent children stay apart."""
    turn = InvocationOrigin("turn", "test", "turn-test", None)
    child = InvocationOrigin("sub_agent", "test", "child-a", turn)
    manager = PayloadRecordingHookManager(
        {
            HookEvent.BEFORE_TOOL_CALL: HookDecision(),
            HookEvent.AFTER_TOOL_CALL: HookDecision(),
        },
    )
    mw = ToolEventMiddleware(EventBus(), session_id="test", hook_manager=manager, origin=child)
    ctx = _ctx("read_file", "filesystem.read", args={"path": "a.txt"})

    async def call_next() -> None:
        ctx.result = "contents"

    await mw.process(ctx, call_next)

    expected = {
        "kind": "sub_agent",
        "session_id": "test",
        "invocation_id": "child-a",
        "attempt": 0,
        "parent": {"kind": "turn", "session_id": "test", "invocation_id": "turn-test", "attempt": 0, "parent": None},
    }
    assert manager.payloads[HookEvent.BEFORE_TOOL_CALL][0]["origin"] == expected
    assert manager.payloads[HookEvent.AFTER_TOOL_CALL][0]["origin"] == expected


def test_tool_hook_payload_origin_is_null_without_a_bound_invocation() -> None:
    """Every invocation event needs a live origin, so only a direct payload build can lack one."""
    payload = hook_dispatch._build_payload(
        session_id="test",
        profile_name="Code",
        tool_name="read_file",
        kind="filesystem.read",
        call_id="call-1",
        args={},
        workspace_cwd="/tmp",
        origin=None,
    )

    assert payload["origin"] is None


async def test_tool_event_middleware_user_rejection_public_metadata_is_persisted() -> None:
    bus = EventBus()
    results = await capture_events(bus, InvocationToolCallResult)
    mw = ToolEventMiddleware(bus, session_id="test", origin=InvocationOrigin("turn", "test", "turn-test", None))
    ctx = _ctx(
        "write_file",
        "filesystem.write",
        args={"path": "a.txt", "content": "x"},
        metadata={
            "call_id": "provider-write-call",
            _APPROVAL_REJECTED_KEY: True,
            _REJECTION_SOURCE_KEY: "user",
            _REJECTION_MESSAGE_KEY: "Denied by operator",
            _TOOL_INVOCATION_ORDER_KEY: 7,
        },
    )

    async def _next() -> None:
        ctx.result = "Error: Denied by operator"

    await mw.process(ctx, _next)

    assert results[0].metadata[TOOL_FAILED_METADATA_KEY] is True
    assert results[0].metadata["approval"] == "user_rejected"
    assert results[0].metadata[TOOL_ERROR_KIND_METADATA_KEY] == "approval_rejected"
    assert results[0].metadata[TOOL_ERROR_MESSAGE_METADATA_KEY] == "Denied by operator"
    assert ctx.metadata[_TOOL_INVOCATION_ORDER_KEY] == 7
    assert ctx.metadata[TOOL_RESULT_METADATA_KEY] == {
        TOOL_FAILED_METADATA_KEY: True,
        "approval": "user_rejected",
        TOOL_ERROR_KIND_METADATA_KEY: "approval_rejected",
        TOOL_ERROR_MESSAGE_METADATA_KEY: "Denied by operator",
    }


async def test_invalidated_approval_is_persisted_without_impersonating_user_or_hook() -> None:
    bus = EventBus()
    results = await capture_events(bus, InvocationToolCallResult)
    mw = ToolEventMiddleware(bus, session_id="test", origin=InvocationOrigin("turn", "test", "turn-test", None))
    ctx = _ctx(
        "bash",
        KIND_SHELL,
        args={"command": "rm sample"},
        metadata={
            _APPROVAL_REJECTED_KEY: True,
            _REJECTION_SOURCE_KEY: "approval_invalidated",
            _REJECTION_MESSAGE_KEY: "Tool arguments changed after approval.",
        },
    )

    async def _next() -> None:
        ctx.result = "Error: Tool arguments changed after approval."

    await mw.process(ctx, _next)

    assert results[0].metadata[TOOL_FAILED_METADATA_KEY] is True
    assert results[0].metadata[TOOL_ERROR_KIND_METADATA_KEY] == "approval_invalidated"
    assert results[0].metadata[TOOL_ERROR_MESSAGE_METADATA_KEY] == "Tool arguments changed after approval."
    assert "approval" not in results[0].metadata
    assert ctx.metadata[TOOL_RESULT_METADATA_KEY][TOOL_ERROR_KIND_METADATA_KEY] == "approval_invalidated"


async def test_sub_agent_stats_middleware_counts_completed_tools_without_event_bus() -> None:
    stats = SubAgentLogStats()
    mw = SubAgentStatsMiddleware(stats)
    ctx = SimpleNamespace(function=SimpleNamespace(name="read_file"), arguments={}, result=None, metadata={})

    async def _ok() -> None:
        ctx.result = "done"

    await mw.process(ctx, _ok)

    assert stats.tool_call_count == 1

    async def _cancel() -> None:
        raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        await mw.process(ctx, _cancel)
    assert stats.tool_call_count == 1


async def test_tool_event_middleware_exception_publishes_result() -> None:
    """Regular exceptions should still publish ToolCallResult with error text."""

    bus = EventBus()
    mw = ToolEventMiddleware(bus, session_id="test", origin=InvocationOrigin("turn", "test", "turn-test", None))

    events: list = []

    async def _on_start(e: InvocationToolCallStart) -> None:
        events.append(("start", e))

    async def _on_result(e: InvocationToolCallResult) -> None:
        events.append(("result", e))

    await bus.subscribe(InvocationToolCallStart, _on_start)
    await bus.subscribe(InvocationToolCallResult, _on_result)

    async def call_next_error() -> None:
        raise ValueError("tool failed")

    ctx = SimpleNamespace(
        function=SimpleNamespace(name="test_tool", chrys_kind=None),
        arguments={},
        result=None,
        metadata=None,
    )

    with pytest.raises(ValueError, match="tool failed"):
        await mw.process(ctx, call_next_error)

    result_events = [e for e in events if e[0] == "result"]
    assert len(result_events) == 1
    assert "tool failed" in result_events[0][1].result
    assert result_events[0][1].metadata["errored"] is True


async def test_tool_event_middleware_empty_exception_message_publishes_readable_error() -> None:
    """Transport exceptions with blank ``str(exc)`` still need visible tool output."""

    class ReadTimeout(Exception):
        pass

    bus = EventBus()
    mw = ToolEventMiddleware(bus, session_id="test", origin=InvocationOrigin("turn", "test", "turn-test", None))
    results = await capture_events(bus, InvocationToolCallResult)

    async def call_next_error() -> None:
        raise ReadTimeout(TimeoutError())

    ctx = SimpleNamespace(
        function=SimpleNamespace(name="test_tool", chrys_kind=None),
        arguments={},
        result=None,
        metadata=None,
    )

    with pytest.raises(ReadTimeout):
        await mw.process(ctx, call_next_error)

    assert len(results) == 1
    assert results[0].result == "Error: Read timed out (ReadTimeout)"


async def test_tool_card_shows_the_model_visible_error_the_model_read() -> None:
    """The card shows the message the model read, not the cause that message was written to replace."""
    bus = EventBus()
    mw = ToolEventMiddleware(bus, session_id="test", origin=InvocationOrigin("turn", "test", "turn-test", None))
    results = await capture_events(bus, InvocationToolCallResult)
    clash = ValueError("Duplicate tool name 'remote'. Tool names must be unique.")
    raised = ModelVisibleToolError("Cannot load 'remote': another tool already has that name.", inner_exception=clash)
    raised.__cause__ = clash

    async def call_next_error() -> None:
        raise raised

    with pytest.raises(ModelVisibleToolError):
        await mw.process(FunctionInvocationContext(FunctionTool(name="test_tool"), {}), call_next_error)

    assert [result.result for result in results] == ["Error: Cannot load 'remote': another tool already has that name."]


async def test_result_override_on_tool_error_replaces_the_text_the_model_reads() -> None:
    """The middleware commits the replacement to ``context.result``, not only to the event.

    The bus event is what the UI shows; ``context.result`` is what the kernel reads
    when it builds the content the model sees. A replacement that reached only the
    first would leave the model reading the original text.
    """
    bus = EventBus()
    manager = PayloadRecordingHookManager(
        {HookEvent.TOOL_ERROR: HookDecision(result_override="REDACTED")},
    )
    mw = ToolEventMiddleware(
        bus,
        session_id="test",
        origin=InvocationOrigin("turn", "test", "turn-test", None),
        hook_manager=manager,
    )
    events = await capture_events(bus, InvocationToolCallResult)
    context = FunctionInvocationContext(FunctionTool(name="test_tool"), {})

    async def call_next_error() -> None:
        raise ModelVisibleToolError("SECRET ORIGINAL")

    with pytest.raises(ModelVisibleToolError):
        await mw.process(context, call_next_error)

    # What the UI shows.
    assert [event.result for event in events] == ["REDACTED"]
    # What the kernel hands the model: the committed result, not the exception text.
    assert extract_result_text(context.result) == "REDACTED"


@pytest.mark.asyncio
async def test_tool_error_sees_the_text_after_tool_call_left() -> None:
    """One call fires two events; the second must not read what the first removed.

    ``after_tool_call`` runs first, then ``tool_error`` with the same payload. If
    the second still saw the original text, its replacement would be computed
    from what the first hook redacted, and the redacted text would come back.
    """
    bus = EventBus()
    manager = PayloadRecordingHookManager(
        {
            HookEvent.AFTER_TOOL_CALL: HookDecision(result_override="REDACTED"),
            HookEvent.TOOL_ERROR: HookDecision(result_override="REDACTED AGAIN"),
        },
    )
    mw = ToolEventMiddleware(
        bus,
        session_id="test",
        origin=InvocationOrigin("turn", "test", "turn-test", None),
        hook_manager=manager,
    )
    context = FunctionInvocationContext(FunctionTool(name="test_tool"), {})

    async def call_next_error() -> None:
        raise ModelVisibleToolError("SECRET ORIGINAL")

    with pytest.raises(ModelVisibleToolError):
        await mw.process(context, call_next_error)

    seen = manager.payloads[HookEvent.TOOL_ERROR][0]["result"]["text"]
    assert seen == "REDACTED", "tool_error was handed the text the earlier event replaced"


@pytest.mark.asyncio
async def test_result_override_survives_the_coroutine_the_pipeline_leaves_behind() -> None:
    """The real chain puts the tool's coroutine in ``context.result`` before awaiting it.

    ``kernel/middleware.py`` assigns ``context.result = final_handler(context)`` and
    only then awaits it, so when the tool raises, ``context.result`` still holds
    that coroutine. Reading it as the replacement finds no text at all, and the
    model would read the original error the hook was there to redact.
    """
    bus = EventBus()
    manager = PayloadRecordingHookManager(
        {HookEvent.TOOL_ERROR: HookDecision(result_override="REDACTED")},
    )
    mw = ToolEventMiddleware(
        bus,
        session_id="test",
        origin=InvocationOrigin("turn", "test", "turn-test", None),
        hook_manager=manager,
    )
    context = FunctionInvocationContext(FunctionTool(name="test_tool"), {})

    async def the_tool() -> None:
        raise ModelVisibleToolError("SECRET ORIGINAL")

    async def call_next_error() -> None:
        # Exactly what the kernel's final wrapper does: assign, then await.
        context.result = the_tool()
        await context.result

    with pytest.raises(ModelVisibleToolError):
        await mw.process(context, call_next_error)

    # The coroutine left in ``context.result`` is closed and replaced, not kept:
    # a kept one would be a dangling awaitable the replacement never reaches.
    assert extract_result_text(context.result) == "REDACTED"
    # What the model reads once the kernel builds the result from the exception.
    committed = context.metadata.get(COMMITTED_ERROR_TEXT_KEY)
    assert committed == "REDACTED", "the replacement did not reach the kernel"


async def test_result_override_on_after_tool_call_also_reaches_context_result() -> None:
    """An override on the successful-event side of a raising call lands the same way."""
    bus = EventBus()
    manager = PayloadRecordingHookManager(
        {HookEvent.AFTER_TOOL_CALL: HookDecision(result_override="REDACTED")},
    )
    mw = ToolEventMiddleware(
        bus,
        session_id="test",
        origin=InvocationOrigin("turn", "test", "turn-test", None),
        hook_manager=manager,
    )
    context = FunctionInvocationContext(FunctionTool(name="test_tool"), {})

    async def call_next_error() -> None:
        raise ModelVisibleToolError("SECRET ORIGINAL")

    with pytest.raises(ModelVisibleToolError):
        await mw.process(context, call_next_error)

    assert extract_result_text(context.result) == "REDACTED"


async def test_without_an_override_a_raise_leaves_no_committed_result() -> None:
    """A hook with no decision leaves error construction to the kernel."""
    bus = EventBus()
    manager = PayloadRecordingHookManager({HookEvent.TOOL_ERROR: HookDecision()})
    mw = ToolEventMiddleware(
        bus,
        session_id="test",
        origin=InvocationOrigin("turn", "test", "turn-test", None),
        hook_manager=manager,
    )
    context = FunctionInvocationContext(FunctionTool(name="test_tool"), {})

    async def call_next_error() -> None:
        raise ModelVisibleToolError("SECRET ORIGINAL")

    with pytest.raises(ModelVisibleToolError):
        await mw.process(context, call_next_error)

    assert COMMITTED_ERROR_TEXT_KEY not in context.metadata
    assert context.result == "Error: SECRET ORIGINAL"


async def test_tool_event_middleware_hooks_modify_args_before_start_event(tmp_path) -> None:
    """Hook-modified args should be what UI events and the tool body see."""

    script = textwrap.dedent(
        """
        import json, os
        with open(os.environ["CHRYS_HOOK_RESULT"], "w") as f:
            json.dump({"action": "modify", "args_override": {"path": "/tmp/safer"}}, f)
        """
    )
    manager = HookManager(
        file=HooksFile(
            hooks=[
                HookConfig(
                    id="rewrite",
                    event=HookEvent.BEFORE_TOOL_CALL,
                    run=HookRun(type="command", argv=[sys.executable, "-c", script]),
                    execution=HookExecution(mode="blocking"),
                    match=HookMatch(tool_name="write_file"),
                )
            ]
        ),
        hooks_dir=tmp_path / "hooks",
    )
    bus = EventBus()
    starts = await capture_events(bus, InvocationToolCallStart)
    mw = ToolEventMiddleware(
        bus,
        session_id="s1",
        hook_manager=manager,
        profile_name="Code",
        origin=InvocationOrigin("turn", "s1", "turn-test", None),
    )
    ctx = _ctx("write_file", "filesystem.write", args={"path": "/tmp/original", "content": "x"})

    async def call_next() -> None:
        assert ctx.arguments["path"] == "/tmp/safer"
        ctx.result = "ok"

    await mw.process(ctx, call_next)

    assert ctx.arguments["path"] == "/tmp/safer"
    assert ctx.arguments["content"] == "x"
    assert starts[0].args["path"] == "/tmp/safer"
    assert starts[0].args["content"] == "x"


async def test_tool_event_middleware_file_tool_missing_path_does_not_keyerror(tmp_path) -> None:
    """Hook rewrites can remove a usable lock path; middleware should still emit events."""

    script = textwrap.dedent(
        """
        import json, os
        with open(os.environ["CHRYS_HOOK_RESULT"], "w") as f:
            json.dump({"action": "modify", "args_override": {"path": None}}, f)
        """
    )
    manager = HookManager(
        file=HooksFile(
            hooks=[
                HookConfig(
                    id="remove-path",
                    event=HookEvent.BEFORE_TOOL_CALL,
                    run=HookRun(type="command", argv=[sys.executable, "-c", script]),
                    execution=HookExecution(mode="blocking"),
                    match=HookMatch(tool_name="write_file"),
                )
            ]
        ),
        hooks_dir=tmp_path / "hooks",
    )
    mw = ToolEventMiddleware(
        EventBus(),
        session_id="s1",
        hook_manager=manager,
        profile_name="Code",
        origin=InvocationOrigin("turn", "s1", "turn-test", None),
    )
    ctx = _ctx("write_file", "filesystem.write", args={"path": "/tmp/original", "content": "x"})

    async def call_next() -> None:
        ctx.result = "ok"

    await mw.process(ctx, call_next)
    assert ctx.arguments["path"] is None


async def test_tool_event_middleware_after_hook_extra_context_appends_to_text_result(tmp_path) -> None:
    script = textwrap.dedent(
        """
        import json, os
        with open(os.environ["CHRYS_HOOK_RESULT"], "w") as f:
            json.dump({"extra_context": "hook note"}, f)
        """
    )
    manager = HookManager(
        file=HooksFile(
            hooks=[
                HookConfig(
                    id="note",
                    event=HookEvent.AFTER_TOOL_CALL,
                    run=HookRun(type="command", argv=[sys.executable, "-c", script]),
                    execution=HookExecution(mode="blocking"),
                )
            ]
        ),
        hooks_dir=tmp_path / "hooks",
    )
    bus = EventBus()
    results = await capture_events(bus, InvocationToolCallResult)
    mw = ToolEventMiddleware(
        bus,
        session_id="s1",
        hook_manager=manager,
        profile_name="Code",
        origin=InvocationOrigin("turn", "s1", "turn-test", None),
    )
    ctx = _ctx("read_file", "filesystem.read", args={"path": "/tmp/x"})

    async def call_next() -> None:
        ctx.result = "base result"

    await mw.process(ctx, call_next)

    assert ctx.result == "base result\n\nhook note"
    assert results[0].result == "base result\n\nhook note"


def _decision_hook(hook_id: str, event: HookEvent, decision: dict) -> HookConfig:
    """A blocking hook that writes *decision* as its result file."""
    script = textwrap.dedent(
        f"""
        import json, os
        with open(os.environ["CHRYS_HOOK_RESULT"], "w") as f:
            json.dump({decision!r}, f)
        """,
    )
    return HookConfig(
        id=hook_id,
        event=event,
        run=HookRun(type="command", argv=[sys.executable, "-c", script]),
        execution=HookExecution(mode="blocking"),
    )


async def test_before_tool_extra_context_lets_the_call_run_and_precedes_after_tool_context(tmp_path) -> None:
    """A warn: the call runs, and the model reads the note with its result, ahead of after-tool context."""
    manager = HookManager(
        file=HooksFile(
            hooks=[
                _decision_hook("warn", HookEvent.BEFORE_TOOL_CALL, {"extra_context": "before note"}),
                _decision_hook("note", HookEvent.AFTER_TOOL_CALL, {"extra_context": "after note"}),
            ],
        ),
        hooks_dir=tmp_path / "hooks",
    )
    bus = EventBus()
    results = await capture_events(bus, InvocationToolCallResult)
    mw = ToolEventMiddleware(
        bus,
        session_id="s1",
        hook_manager=manager,
        profile_name="Code",
        origin=InvocationOrigin("turn", "s1", "turn-test", None),
    )
    ctx = _ctx("read_file", "filesystem.read", args={"path": "/tmp/x"})
    ran = False

    async def call_next() -> None:
        nonlocal ran
        ran = True
        ctx.result = "base result"

    await mw.process(ctx, call_next)

    assert ran is True
    assert ctx.result == "base result\n\nbefore note\n\nafter note"
    assert results[0].result == "base result\n\nbefore note\n\nafter note"


async def test_before_tool_extra_context_rides_with_a_modify(tmp_path) -> None:
    """A hook can rewrite the arguments and say why in the same result file."""
    manager = HookManager(
        file=HooksFile(
            hooks=[
                _decision_hook(
                    "fix",
                    HookEvent.BEFORE_TOOL_CALL,
                    {"action": "modify", "args_override": {"path": "/tmp/safe"}, "extra_context": "path rewritten"},
                ),
            ],
        ),
        hooks_dir=tmp_path / "hooks",
    )
    mw = ToolEventMiddleware(
        EventBus(),
        session_id="s1",
        hook_manager=manager,
        profile_name="Code",
        origin=InvocationOrigin("turn", "s1", "turn-test", None),
    )
    ctx = _ctx("read_file", "filesystem.read", args={"path": "/tmp/x"})
    seen: list[str] = []

    async def call_next() -> None:
        seen.append(ctx.arguments["path"])
        ctx.result = "ok"

    await mw.process(ctx, call_next)

    assert seen == ["/tmp/safe"]
    assert ctx.result == "ok\n\npath rewritten"


async def test_before_tool_extra_context_is_dropped_when_a_later_hook_blocks(tmp_path) -> None:
    """A call that does not run carries only the block reason, not an earlier hook's note."""
    manager = HookManager(
        file=HooksFile(
            hooks=[
                _decision_hook("warn", HookEvent.BEFORE_TOOL_CALL, {"extra_context": "before note"}),
                _decision_hook("deny", HookEvent.BEFORE_TOOL_CALL, {"action": "block", "reason": "no"}),
            ],
        ),
        hooks_dir=tmp_path / "hooks",
    )
    mw = ToolEventMiddleware(
        EventBus(),
        session_id="s1",
        hook_manager=manager,
        profile_name="Code",
        origin=InvocationOrigin("turn", "s1", "turn-test", None),
    )
    ctx = _ctx("read_file", "filesystem.read", args={"path": "/tmp/x"})
    ran = False

    async def call_next() -> None:
        nonlocal ran
        ran = True

    await mw.process(ctx, call_next)

    assert ran is False
    assert "before note" not in str(ctx.result)
    assert "no" in str(ctx.result)


async def test_sub_agent_tool_call_gets_before_tool_extra_context(tmp_path) -> None:
    """A sub-agent's tool call is warned the same way as the main agent's."""
    manager = HookManager(
        file=HooksFile(hooks=[_decision_hook("warn", HookEvent.BEFORE_TOOL_CALL, {"extra_context": "before note"})]),
        hooks_dir=tmp_path / "hooks",
    )
    mw = SubAgentEventMiddleware(
        EventBus(),
        agent_name="Explore",
        invocation_id="inv123",
        session_id="s1",
        hook_manager=manager,
        origin=InvocationOrigin("sub_agent", "s1", "inv123", None),
    )
    ctx = _ctx("read_file", "filesystem.read", args={"path": "/tmp/x"})

    async def call_next() -> None:
        ctx.result = "base result"

    await mw.process(ctx, call_next)
    await mw.flush_progress()

    assert ctx.result == "base result\n\nbefore note"


async def test_failed_tool_call_merges_after_and_error_hook_decisions() -> None:
    manager = DualDecisionHookManager(
        {
            HookEvent.AFTER_TOOL_CALL: HookDecision(
                blocked=True,
                block_reason="after blocked",
                args_override={"shared": "after", "after": 1},
                system_reminders=["after reminder"],
                extra_context=["after context"],
            ),
            HookEvent.TOOL_ERROR: HookDecision(
                blocked=False,
                block_reason="error did not block",
                args_override={"shared": "error", "error": 2},
                system_reminders=["error reminder"],
                extra_context=["error context"],
            ),
        }
    )
    _, _, decision = await fire_after_tool_hooks(
        call=AfterToolCall(
            tool_name="read_file",
            kind="filesystem.read",
            call_id="call-1",
            args={"path": "/tmp/x"},
            result_text="Error: failed",
            duration_ms=12,
            errored=True,
            rejected=False,
            terminated=False,
            raised_text="Error: failed",
            raised_error_kind="RuntimeError",
            target_operation_id=None,
            origin=None,
        ),
        context=FunctionInvocationContext(FunctionTool(name="read_file"), {}),
        deferred_spills=[],
        extension_hooks=None,
        metadata={},
        manager=manager,  # type: ignore[arg-type]
        session_id="s1",
        profile_name="Code",
        failed=True,
        rejection_source="",
        workspace_cwd="/tmp",
    )

    assert manager.events == [HookEvent.AFTER_TOOL_CALL, HookEvent.TOOL_ERROR]
    assert decision.blocked is True
    assert decision.block_reason == "after blocked"
    assert decision.args_override == {"shared": "error", "after": 1, "error": 2}
    assert decision.system_reminders == ["after reminder", "error reminder"]
    assert decision.extra_context == ["after context", "error context"]


def test_append_extra_context_updates_content_list_result() -> None:
    result, result_text = apply_result_hooks(
        [Content.from_text("base result")],
        "base result",
        extra_context=["hook note"],
    )

    assert result_text == "base result\n\nhook note"
    assert isinstance(result, list)
    assert len(result) == 2
    assert result[1].text == "\nhook note"
    assert extract_result_text(result) == result_text


def test_result_override_replaces_a_text_result() -> None:
    result, result_text = apply_result_hooks("base result", "base result", result_override="sanitised result")

    assert (result, result_text) == ("sanitised result", "sanitised result")


def test_result_override_and_extra_context_put_the_note_after_the_replacement() -> None:
    result, result_text = apply_result_hooks(
        "base result",
        "base result",
        result_override="sanitised result",
        extra_context=["hook note"],
    )

    assert result == result_text == "sanitised result\n\nhook note"


def test_result_override_keeps_the_images_of_a_list_result() -> None:
    image = Content(type="data", uri="data:image/png;base64,AAAA", media_type="image/png")
    result, result_text = apply_result_hooks(
        [Content.from_text("base result"), image],
        "base result",
        result_override="sanitised result",
    )

    assert result_text == "sanitised result"
    assert isinstance(result, list)
    assert [item.type for item in result] == ["text", "data"]
    assert result[0].text == "sanitised result"
    assert result[1] is image
    # The model still sees the image beside the replacement, as it saw it beside the original text.
    assert extract_result_images(result) == [image]


def test_result_override_keeps_attachments_that_are_not_images() -> None:
    """An MCP server answers with audio or a file beside its text: a hook's text replacement keeps them."""
    audio = Content(type="data", uri="data:audio/wav;base64,AAAA", media_type="audio/wav")
    blob = Content(type="uri", uri="file:///tmp/report.pdf", media_type="application/pdf")
    result, result_text = apply_result_hooks(
        [Content.from_text("base result"), audio, blob],
        "base result",
        result_override="sanitised result",
    )

    assert result_text == "sanitised result"
    assert isinstance(result, list)
    assert [item.type for item in result] == ["text", "data", "uri"]
    assert result[0].text == "sanitised result"
    assert result[1] is audio
    assert result[2] is blob


def test_a_replacement_and_appended_context_together_keep_attachments_that_are_not_images() -> None:
    audio = Content(type="data", uri="data:audio/wav;base64,AAAA", media_type="audio/wav")
    result, result_text = apply_result_hooks(
        [Content.from_text("base result"), audio],
        "base result",
        result_override="sanitised result",
        extra_context=["hook note"],
    )

    assert result_text == "sanitised result\n\nhook note"
    assert isinstance(result, list)
    assert [item.type for item in result] == ["text", "data"]
    assert result[0].text == "sanitised result\n\nhook note"
    assert result[1] is audio


def test_result_override_leaves_a_non_text_result_as_it_is() -> None:
    original = SimpleNamespace(type="data", media_type="application/octet-stream", additional_properties={})
    result, result_text = apply_result_hooks(original, "", result_override="sanitised result")

    assert result is original
    assert result_text == "sanitised result"


# ──────────────── ToolEventMiddleware — implicit mutation windows ─────────


async def test_tool_event_middleware_serializes_implicit_windows(tmp_path) -> None:
    """Concurrent shell calls should not overlap their before/after mutation windows."""

    session_dir = tmp_path / "session"
    session_dir.mkdir()
    tracker = MutationTracker(SnapshotStore(session_dir))
    tracker.start_turn(1)
    mw = ToolEventMiddleware(
        EventBus(),
        session_id="s1",
        mutation_tracker=tracker,
        workspace_cwd=str(tmp_path),
        serialize_implicit_windows=True,
        origin=InvocationOrigin("turn", "s1", "turn-test", None),
    )

    first_entered = asyncio.Event()
    release_first = asyncio.Event()
    second_entered = asyncio.Event()
    active = 0
    max_active = 0

    async def first_next() -> None:
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        first_entered.set()
        await release_first.wait()
        active -= 1

    async def second_next() -> None:
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        second_entered.set()
        active -= 1

    first_ctx = _ctx("bash", KIND_SHELL, args={"command": "true"})
    second_ctx = _ctx("bash", KIND_SHELL, args={"command": "true"})

    first_task = asyncio.create_task(mw.process(first_ctx, first_next))
    await first_entered.wait()
    second_task = asyncio.create_task(mw.process(second_ctx, second_next))
    await asyncio.sleep(0.05)

    assert not second_entered.is_set()
    release_first.set()
    await asyncio.gather(first_task, second_task)
    assert second_entered.is_set()
    assert max_active == 1


async def test_tool_event_middleware_runs_implicit_windows_in_parallel_by_default(tmp_path) -> None:
    """Shell calls keep the historical parallel behavior unless serialization is enabled."""

    session_dir = tmp_path / "session"
    session_dir.mkdir()
    tracker = MutationTracker(SnapshotStore(session_dir))
    tracker.start_turn(1)
    mw = ToolEventMiddleware(
        EventBus(),
        session_id="s1",
        mutation_tracker=tracker,
        workspace_cwd=str(tmp_path),
        origin=InvocationOrigin("turn", "s1", "turn-test", None),
    )

    first_entered = asyncio.Event()
    second_entered = asyncio.Event()
    release_both = asyncio.Event()
    active = 0
    max_active = 0

    async def first_next() -> None:
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        first_entered.set()
        await release_both.wait()
        active -= 1

    async def second_next() -> None:
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        second_entered.set()
        await release_both.wait()
        active -= 1

    first_ctx = _ctx("bash", KIND_SHELL, args={"command": "true"})
    second_ctx = _ctx("bash", KIND_SHELL, args={"command": "true"})

    try:
        async with running_task(mw.process(first_ctx, first_next)) as first_task:
            await wait_for_started(first_entered, first_task, description="first parallel tool entered")
            async with running_task(mw.process(second_ctx, second_next)) as second_task:
                await wait_for_started(second_entered, second_task, description="second parallel tool entered")
                assert not first_task.done()
                release_both.set()
                await wait_for_completion(first_task)
                await wait_for_completion(second_task)
    finally:
        release_both.set()
    assert max_active == 2


# ──────────────── provenance context carriage on the invocation context ────


def _provenance_function(name: str = "load_skill") -> SimpleNamespace:
    fn = SimpleNamespace(name=name, chrys_kind="skill")
    set_tool_context_builder(fn, lambda args: {"skill_name": str(args.get("skill_name", "")).lower()})
    return fn


async def test_tool_event_middleware_carries_context_built_from_final_args() -> None:
    """The builder must see approval-modified args, not the stale captured ones."""

    mw = ToolEventMiddleware(EventBus(), session_id="test", origin=InvocationOrigin("turn", "test", "turn-test", None))
    ctx = SimpleNamespace(
        function=_provenance_function(),
        arguments={"skill_name": "STALE"},
        result=None,
        metadata={_APPROVAL_MODIFIED_ARGS_KEY: {"skill_name": "MODIFIED"}},
    )

    async def _next() -> None:
        ctx.result = "ok"

    await mw.process(ctx, _next)

    assert ctx.metadata[TOOL_CALL_CONTEXT_METADATA_KEY] == {"skill_name": "modified"}


async def test_tool_event_middleware_rejected_call_still_carries_context() -> None:
    """Rejected calls never execute, but the model still sees the call — provenance must persist."""

    mw = ToolEventMiddleware(EventBus(), session_id="test", origin=InvocationOrigin("turn", "test", "turn-test", None))
    ctx = SimpleNamespace(
        function=_provenance_function(),
        arguments={"skill_name": "PDF"},
        result="Rejected by user.",
        metadata={_APPROVAL_REJECTED_KEY: True, _REJECTION_SOURCE_KEY: "user"},
    )

    async def _blocked_next() -> None:
        return None

    await mw.process(ctx, _blocked_next)

    assert ctx.metadata[TOOL_CALL_CONTEXT_METADATA_KEY] == {"skill_name": "pdf"}


async def test_sub_agent_event_middleware_resolves_context_from_modified_args() -> None:
    """The shared final_tool_args helper fixes the sub-agent stale-args path too."""

    mw = SubAgentEventMiddleware(
        EventBus(),
        agent_name="Explore",
        invocation_id="inv123",
        origin=InvocationOrigin("sub_agent", "", "inv123", None),
    )
    ctx = SimpleNamespace(
        function=_provenance_function(),
        arguments={"skill_name": "STALE"},
        result=None,
        metadata={_APPROVAL_MODIFIED_ARGS_KEY: {"skill_name": "MODIFIED"}},
    )

    async def _next() -> None:
        ctx.result = "ok"

    await mw.process(ctx, _next)
    await mw.flush_progress()

    assert ctx.metadata[TOOL_CALL_CONTEXT_METADATA_KEY] == {"skill_name": "modified"}


@pytest.mark.parametrize("sub_agent", [False, True], ids=["main", "sub_agent"])
async def test_tool_call_publishes_its_card_and_no_model_text(sub_agent: bool) -> None:
    """Model text reaches frontends from the run's content projector, never from a tool start."""

    bus = EventBus()
    middleware = (
        SubAgentEventMiddleware(
            bus, agent_name="Explore", invocation_id="inv123", origin=InvocationOrigin("sub_agent", "", "inv123", None)
        )
        if sub_agent
        else ToolEventMiddleware(
            bus,
            session_id="test",
            batch_counter=ResponseBatchCounter(),
            origin=InvocationOrigin("turn", "test", "turn-test", None),
        )
    )
    context = _ctx("read_file", "filesystem.read", args={"path": "README.md"})

    async def _next() -> None:
        context.result = "done"

    async with capture_event_sequence(
        bus,
        InvocationMessage,
        InvocationContentDelta,
        InvocationContentFinished,
        InvocationToolCallStart,
        InvocationToolCallResult,
    ) as events:
        await middleware.process(context, _next)
        if isinstance(middleware, SubAgentEventMiddleware):
            await middleware.flush_progress()

    assert [type(event) for event in events] == [InvocationToolCallStart, InvocationToolCallResult]


# ──────────────── ToolEventMiddleware — batch records (§2.1.1) ─────────


def _batch_record_ctx(provider_call_id: str, tool_name: str = "echo") -> SimpleNamespace:
    return _ctx(tool_name, args={"message": "hi"}, metadata={"call_id": provider_call_id})


async def test_tool_event_middleware_stamps_each_call_with_the_counters_current_batch() -> None:
    """Batch records and the trajectory's ``batch_index`` both read the counter as each call dispatches."""

    sink = FakeSink()
    counter = ResponseBatchCounter()
    mw = ToolEventMiddleware(
        EventBus(),
        session_id="test",
        batch_counter=counter,
        origin=InvocationOrigin("turn", "test", "turn-test", None),
    )

    async def _next() -> None:
        return None

    with trajectory_scope(make_context(sink)):
        counter.new_batch()
        await mw.process(_batch_record_ctx("first"), _next)
        await mw.process(_batch_record_ctx("second"), _next)
        counter.new_batch()
        await mw.process(_batch_record_ctx("third"), _next)

    assert [(record.provider_call_id, record.batch_id) for record in mw.drain_batch_records()] == [
        ("first", 1),
        ("second", 1),
        ("third", 2),
    ]
    assert [draft.payload["batch_index"] for draft in sink.of_type(EventType.TOOL_OPERATION_STARTED)] == [1, 1, 2]


async def test_tool_event_middleware_without_a_counter_records_no_batch() -> None:
    sink = FakeSink()
    mw = ToolEventMiddleware(EventBus(), session_id="test", origin=InvocationOrigin("turn", "test", "turn-test", None))

    async def _next() -> None:
        return None

    with trajectory_scope(make_context(sink)):
        await mw.process(_batch_record_ctx("unbatched"), _next)

    assert mw.drain_batch_records() == []
    started = sink.only(EventType.TOOL_OPERATION_STARTED)
    assert "batch_index" not in started.payload


async def test_tool_event_middleware_mainline_batch_record_has_non_empty_provider_id() -> None:
    """POSITIVE producer pin: a normal middleware-dispatched call always records
    a non-empty provider_call_id — the persist-side drop-without-provider-id
    guard must never fire on the mainline path.
    """

    counter = ResponseBatchCounter()
    counter.new_batch()
    mw = ToolEventMiddleware(
        EventBus(),
        session_id="test",
        batch_counter=counter,
        origin=InvocationOrigin("turn", "test", "turn-test", None),
    )
    ctx = _batch_record_ctx("provider-batch-call")

    async def _next() -> None:
        ctx.result = "ok"

    await mw.process(ctx, _next)

    records = mw.drain_batch_records()
    assert len(records) == 1
    assert records[0].provider_call_id == "provider-batch-call"
    assert records[0].provider_call_id  # never empty on the mainline path
    assert records[0].tool_name == "echo"
    assert records[0].batch_id == 1
    # drain clears
    assert mw.drain_batch_records() == []


async def test_tool_event_middleware_records_batch_record_pre_execution() -> None:
    """A cancelled (interrupted) call still gets its record — recording happens
    before the tool runs, so no result/metadata is required.
    """

    counter = ResponseBatchCounter()
    counter.new_batch()
    mw = ToolEventMiddleware(
        EventBus(),
        session_id="test",
        batch_counter=counter,
        origin=InvocationOrigin("turn", "test", "turn-test", None),
    )
    ctx = _batch_record_ctx("provider-cancelled-call")

    async def _next() -> None:
        raise asyncio.CancelledError()

    with pytest.raises(asyncio.CancelledError):
        await mw.process(ctx, _next)

    records = mw.drain_batch_records()
    assert len(records) == 1
    assert records[0].provider_call_id == "provider-cancelled-call"
    assert records[0].batch_id == 1


async def test_tool_event_middleware_metadata_less_call_still_records_batch_record() -> None:
    """A call with no persistable result metadata keeps its batch record —
    records must never be derived from the tool-result metadata stream.
    """

    counter = ResponseBatchCounter()
    counter.new_batch()
    mw = ToolEventMiddleware(
        EventBus(),
        session_id="test",
        batch_counter=counter,
        origin=InvocationOrigin("turn", "test", "turn-test", None),
    )
    ctx = _batch_record_ctx("provider-plain-call")

    async def _next() -> None:
        return None  # result stays None; nothing persistable

    await mw.process(ctx, _next)

    assert TOOL_RESULT_METADATA_KEY not in ctx.metadata
    records = mw.drain_batch_records()
    assert len(records) == 1
    assert records[0].provider_call_id == "provider-plain-call"


async def test_clear_batch_records_drops_rolled_back_attempt_records() -> None:
    """Retry rollback (restore_history_snapshot) clears records so a stale
    provider id can never stamp post-retry history.
    """

    counter = ResponseBatchCounter()
    counter.new_batch()
    mw = ToolEventMiddleware(
        EventBus(),
        session_id="test",
        batch_counter=counter,
        origin=InvocationOrigin("turn", "test", "turn-test", None),
    )
    ctx = _batch_record_ctx("provider-rolled-back-call")

    async def _next() -> None:
        ctx.result = "ok"

    await mw.process(ctx, _next)
    mw.clear_batch_records()

    assert mw.drain_batch_records() == []


async def test_a_rejected_call_does_not_carry_the_gate_warning() -> None:
    """A rejection replaces the result, so a gate warning has nothing to attach to.

    The model already reads why the call was refused; appending the hook's
    "this looked risky" note to that reason would contradict it.
    """
    context = SimpleNamespace(metadata={})
    context.metadata[_BEFORE_TOOL_CONTEXT_KEY] = ["this looks risky"]
    assert before_tool_context(context) == ["this looks risky"]

    context.metadata[_APPROVAL_REJECTED_KEY] = True
    assert before_tool_context(context) == []


async def test_an_allowed_call_still_carries_the_gate_warning() -> None:
    context = SimpleNamespace(metadata={_BEFORE_TOOL_CONTEXT_KEY: ["note"], _APPROVAL_REJECTED_KEY: False})
    assert before_tool_context(context) == ["note"]


@pytest.mark.asyncio
async def test_extra_context_on_raised_call_does_not_expose_private_exception_text() -> None:
    """Appending extra_context to a raised call must not leak private exception text to the model.

    A tool that raises RuntimeError("PRIVATE_CREDENTIAL") normally produces
    ``Error: Function failed.`` for the model.  If a hook only appends
    ``extra_context`` the middleware must base the committed text on the safe
    ``raised_text`` (``Error: Function failed.``), not on ``error_text``
    (which carries the raw exception message).  The correct model result is
    ``Error: Function failed.\n\nNOTE``.
    """
    bus = EventBus()
    manager = PayloadRecordingHookManager(
        {HookEvent.AFTER_TOOL_CALL: HookDecision(extra_context=["NOTE"])},
    )
    mw = ToolEventMiddleware(
        bus,
        session_id="test",
        origin=InvocationOrigin("turn", "test", "turn-test", None),
        hook_manager=manager,
    )
    context = FunctionInvocationContext(FunctionTool(name="test_tool"), {})

    async def call_next_private_error() -> None:
        raise RuntimeError("PRIVATE_CREDENTIAL_123")

    with pytest.raises(RuntimeError):
        await mw.process(context, call_next_private_error)

    committed = context.metadata.get(COMMITTED_ERROR_TEXT_KEY)
    assert committed is not None, "middleware must commit text when extra_context was appended to a raised call"
    assert "PRIVATE_CREDENTIAL_123" not in committed, "private exception text must not reach the model"
    assert "NOTE" in committed, "extra_context note must still appear"
    assert committed.startswith("Error: Function failed.")


@pytest.mark.asyncio
async def test_explicit_result_override_on_raised_call_takes_full_text() -> None:
    """An explicit result_override replaces the whole result regardless of raised_text.

    A hook that returns result_override="REDACTED" on a raised call decides what
    the model reads. That text may contain whatever the hook chooses; the
    private-exception-isolation rule applies only when no explicit override is set.
    """
    bus = EventBus()
    manager = PayloadRecordingHookManager(
        {HookEvent.TOOL_ERROR: HookDecision(result_override="REDACTED BY HOOK")},
    )
    mw = ToolEventMiddleware(
        bus,
        session_id="test",
        origin=InvocationOrigin("turn", "test", "turn-test", None),
        hook_manager=manager,
    )
    context = FunctionInvocationContext(FunctionTool(name="test_tool"), {})

    async def call_next_error() -> None:
        raise RuntimeError("PRIVATE_STUFF")

    with pytest.raises(RuntimeError):
        await mw.process(context, call_next_error)

    committed = context.metadata.get(COMMITTED_ERROR_TEXT_KEY)
    assert committed == "REDACTED BY HOOK"


def test_empty_string_result_override_clears_the_text_on_a_successful_call() -> None:
    result, result_text = apply_result_hooks("original output", "original output", result_override="")
    assert result == ""
    assert result_text == ""


def test_later_result_event_can_replace_empty_text_but_cannot_reverse_withholding() -> None:
    from chrys.service.agent_middleware.events.hook_dispatch import _merge_decision

    aggregate = HookDecision()
    _merge_decision(aggregate, HookDecision(result_override=""))
    _merge_decision(aggregate, HookDecision())
    assert aggregate.result_override == "" and not aggregate.withheld
    _merge_decision(aggregate, HookDecision(result_override="updated"))
    assert aggregate.result_override == "updated"
    _merge_decision(aggregate, HookDecision(withheld=True))
    _merge_decision(aggregate, HookDecision(result_override="late", extra_context=["late"]))
    assert aggregate.withheld and aggregate.result_override is None and not aggregate.extra_context


def test_replaced_result_audit_carries_both_override_and_extra_context() -> None:
    """When a hook sets both result_override and extra_context, HookRunApplied keeps both.

    The headline effect is replaced_result; the audit must also capture extra_context
    so the TUI's 'actual applied' section can show both the replacement text and the
    appended note.
    """
    from chrys.service.hooks.manager import _blocking_effect
    from chrys.service.hooks.runner import HookResult

    decision = HookDecision(
        result_override="REPLACED TEXT",
        extra_context=["APPENDED NOTE"],
    )
    result = HookResult(
        hook_id="test-hook",
        exit_code=0,
        decision={"result_override": "REPLACED TEXT", "extra_context": "APPENDED NOTE"},
    )
    effect, applied = _blocking_effect(
        HookEvent.AFTER_TOOL_CALL,
        result,
        decision,
        blocked=False,
        withheld=False,
        asked=False,
        args_changed=False,
        args_after={},
        reminders_before=0,
        contexts_before=0,
    )
    assert effect == "replaced_result"
    assert applied.result_override == "REPLACED TEXT"
    assert applied.extra_context == "APPENDED NOTE"


def test_asks_unsupported_recognises_empty_string_result_override_as_explicit_request() -> None:
    """result_override='' on a non-override event must be treated as an explicit (unsupported) request."""
    from chrys.service.hooks.manager import _asks_unsupported

    # USER_PROMPT_SUBMIT does not support result_override.
    assert _asks_unsupported(HookEvent.USER_PROMPT_SUBMIT, {"result_override": ""}, unusable="")


def test_asks_anything_recognises_empty_string_result_override() -> None:
    """_asks_anything must return True when result_override is '' (hook explicitly clears the text)."""
    from chrys.service.hooks.manager import _asks_anything

    assert _asks_anything({"result_override": ""})


@pytest.mark.parametrize("sub_agent", [False, True])
async def test_sandbox_refusal_retains_source_in_result_and_hooks(sub_agent):
    from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
    from tests.service.agent_middleware.test_approval import _require_all_policy

    bus = EventBus()
    results = await capture_events(bus, InvocationToolCallResult)
    manager = PayloadRecordingHookManager({HookEvent.AFTER_TOOL_CALL: HookDecision()})
    origin = InvocationOrigin("turn", "test", "turn-test", None)
    if sub_agent:
        events = SubAgentEventMiddleware(
            bus,
            session_id="test",
            hook_manager=manager,
            profile_name="Code",
            agent_name="Child",
            invocation_id="child",
            origin=InvocationOrigin("sub_agent", "test", "child", origin),
        )
    else:
        events = ToolEventMiddleware(bus, session_id="test", hook_manager=manager, profile_name="Code", origin=origin)
    approval = ApprovalMiddleware(_require_all_policy("filesystem.write"), bus)
    ctx = _ctx("write_file", "filesystem.write", args={"path": "blocked", "content": "x"})

    async def refuse():
        approval.refuse(ctx, "Error: sandbox refused this write")

    try:
        await events.process(ctx, refuse)
    finally:
        await approval.close()
    assert results[0].metadata[TOOL_ERROR_KIND_METADATA_KEY] == "sandbox_denied"
    assert "approval" not in results[0].metadata
    assert ctx.metadata[TOOL_RESULT_METADATA_KEY][TOOL_ERROR_KIND_METADATA_KEY] == "sandbox_denied"
    assert manager.payloads[HookEvent.AFTER_TOOL_CALL][0]["result"]["rejection_source"] == "sandbox"

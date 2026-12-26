# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Accepted events and versioned extension state through the live engine."""

from __future__ import annotations

import asyncio
import json
import sys

import pytest

from chrys.foundation.events.types import (
    ApprovalRequest,
    ApprovalResponse,
    InvocationContentFinished,
    SessionFork,
    SessionForked,
    SessionRestore,
    UnansweredInputDropped,
    UserInject,
    UserMessage,
    UserRetry,
    UserRollback,
)
from chrys.service.llm.mock import MockResponse
from tests.support.event_capture import capture_events
from tests.support.extensions import install_file_extension
from tests.support.pipeline_helpers import error_on_nth, wait_for_event, wait_for_idle
from tests.support.waiting import ENGINE_TURN_TIMEOUT

_SOURCE = """import asyncio
from chrys.extensions import Extension, ToolContext
extension = Extension()
events = []
lifecycle = []
started = asyncio.Event()
release = asyncio.Event()

class Counter:
    def __init__(self, data):
        self.value = int(data or b"0")

    def snapshot(self):
        return str(self.value).encode()

    async def aclose(self):
        lifecycle.append(("close", self.value))

@extension.runtime
async def create(ctx):
    lifecycle.append(("open", ctx.snapshot))
    return Counter(ctx.snapshot)

@extension.on_user_input
async def input_seen(event):
    event.context.runtime.value += 1
    events.append(event)

@extension.after_model
@extension.on_tool_result
@extension.on_history_change
async def log(event):
    events.append(event)

@extension.tool
async def acme_echo(ctx: ToolContext, value: str) -> str:
    return f"{value}/{ctx.runtime.value}"

@extension.tool(requires_approval=False)
async def acme_wait(ctx: ToolContext) -> str:
    started.set()
    await release.wait()
    return "released"
"""


def _module():
    return sys.modules["_chrys_extension_observe"]


def _install_guard(monkeypatch):
    install_file_extension(
        monkeypatch,
        "guard",
        """
from chrys.extensions import Extension
extension = Extension()
fail = False

class Guard:
    async def aclose(self): pass

@extension.runtime
async def open_guard(ctx):
    if fail:
        raise RuntimeError("guard unavailable")
    return Guard()

@extension.before_tool
async def check(call):
    pass
""",
    )


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("reopen", [False, True])
async def test_observed_proposal_dispatch_and_result(make_pipeline_ctx, monkeypatch, stream, reopen):
    install_file_extension(
        monkeypatch,
        "observe",
        _SOURCE
        + """
requests = []

@extension.before_model
async def observe_request(request):
    requests.append(request)
""",
    )
    ctx = await make_pipeline_ctx(
        [
            MockResponse(tool_calls=[("acme_echo", "c1", {"value": "first"})]),
            MockResponse(tool_calls=[("acme_echo", "c2", {"value": "second"})]),
            MockResponse(text="done", chunk_size=1, reasoning_text="visible"),
            MockResponse(text="next"),
        ],
        extensions=["observe"],
        stream=stream,
    )
    await ctx.bus.publish(UserMessage(text="echo"))
    (first,) = await wait_for_event(ctx.events, ApprovalRequest, timeout=ENGINE_TURN_TIMEOUT)
    await ctx.bus.publish(
        ApprovalResponse(request_id=first.request_id, approved=True, modified_args={"value": "edited"})
    )
    _, second = await wait_for_event(ctx.events, ApprovalRequest, min_count=2, timeout=ENGINE_TURN_TIMEOUT)
    await ctx.bus.publish(
        ApprovalResponse(request_id=second.request_id, approved=False, modified_args={"value": "discarded"})
    )
    await wait_for_idle(ctx)
    events = _module().events
    assert len({e.event_id for e in events}) == len({e.history_version for e in events}) == 6
    opener, model, result, next_model, denied, final = events
    assert opener.text == "echo" and opener.source == "user" and not opener.injected
    assert model.calls == (result.call,)
    assert json.loads(result.call.arguments) == {"value": "first"}
    assert json.loads(result.executed_arguments) == {"value": "edited"}
    assert (result.text, result.status) == ("edited/1", "success")
    assert next_model.calls == (denied.call,)
    assert denied.status == "rejected" and denied.executed_arguments is None
    assert final.text == "done" and final.reasoning == ("visible",)
    assert _module().requests[1].messages[-2].calls == model.calls
    if reopen:
        from chrys.foundation.events.types import SessionNew

        await ctx.bus.publish(SessionNew(), raise_handler_errors=True)
        await ctx.engine.on_session_restore(SessionRestore(session_id=ctx.session_id, require_leave_confirmation=False))
    await ctx.send_message("next")
    edited, unchanged = [call for msg in _module().requests[-1].messages for call in msg.calls]
    assert edited.execution_id == result.call.execution_id
    assert edited.arguments is None
    assert json.loads(edited.replay_arguments) == {"value": "edited"}
    assert unchanged == denied.call


async def test_interrupt_is_observed_after_dispatch(make_pipeline_ctx, monkeypatch):
    install_file_extension(monkeypatch, "observe", _SOURCE)
    ctx = await make_pipeline_ctx([MockResponse(tool_calls=[("acme_wait", "w", {})])], extensions=["observe"])
    await ctx.bus.publish(UserMessage(text="wait"))
    await asyncio.wait_for(_module().started.wait(), ENGINE_TURN_TIMEOUT)
    await ctx.send_interrupt()
    await wait_for_idle(ctx)
    _, reply, result = _module().events
    assert reply.calls == (result.call,)
    assert result.status == "interrupted" and result.executed_arguments == "{}"


async def test_cancelled_extension_job_cannot_interrupt_session_save(make_pipeline_ctx, monkeypatch):
    source = _SOURCE.replace(
        "return str(self.value).encode()",
        "return self.job.result() if hasattr(self, 'job') else str(self.value).encode()",
    ).replace(
        "await release.wait()", "ctx.runtime.job = asyncio.create_task(release.wait())\n    await ctx.runtime.job"
    )
    install_file_extension(monkeypatch, "observe", source)
    ctx = await make_pipeline_ctx(
        [MockResponse(text="one"), MockResponse(tool_calls=[("acme_wait", "w", {})]), MockResponse(text="three")],
        extensions=["observe"],
    )
    await ctx.send_message("first")
    await ctx.bus.publish(UserMessage(text="second"))
    await asyncio.wait_for(_module().started.wait(), ENGINE_TURN_TIMEOUT)
    await ctx.send_interrupt()
    await wait_for_idle(ctx)
    runtime = _module().events[0].context.runtime
    try:
        assert runtime.job.cancelled()
        state = await ctx.store.load_session(ctx.session_id)
        assert any(m.text == "second" for m in state["messages"])
        assert not state["extension_checkpoint"]["instances"]
        await ctx.send_message("third")
        state = await ctx.store.load_session(ctx.session_id)
        assert any(m.text == "three" for m in state["messages"])
    finally:
        del runtime.job


async def test_injected_input_precedes_next_accepted_reply(make_pipeline_ctx, monkeypatch):
    install_file_extension(monkeypatch, "observe", _SOURCE)
    ctx = await make_pipeline_ctx(
        [MockResponse(tool_calls=[("acme_wait", "w", {})]), MockResponse(text="done")], extensions=["observe"]
    )
    await ctx.bus.publish(UserMessage(text="wait"))
    await asyncio.wait_for(_module().started.wait(), ENGINE_TURN_TIMEOUT)
    await ctx.bus.publish(UserInject(text="also"))
    _module().release.set()
    await wait_for_idle(ctx)
    inputs = [e for e in _module().events if hasattr(e, "injected")]
    assert [(e.text, e.injected) for e in inputs] == [("wait", False), ("also", True)]
    assert _module().events[-1].text == "done"


async def test_stop_during_input_delivery_drains_the_consumed_batch(make_pipeline_ctx, monkeypatch):
    install_file_extension(
        monkeypatch,
        "observe",
        _SOURCE
        + """
entered = asyncio.Event()
resume = asyncio.Event()

@extension.on_user_input
async def pause(event):
    if event.text == "first":
        entered.set()
        await resume.wait()
""",
    )
    ctx = await make_pipeline_ctx(
        [MockResponse(tool_calls=[("acme_wait", "w", {})]), MockResponse(text="done")], extensions=["observe"]
    )
    await ctx.bus.publish(UserMessage(text="wait"))
    await asyncio.wait_for(_module().started.wait(), ENGINE_TURN_TIMEOUT)
    await ctx.bus.publish(UserInject(text="first"))
    await ctx.bus.publish(UserInject(text="second"))
    _module().release.set()
    await asyncio.wait_for(_module().entered.wait(), ENGINE_TURN_TIMEOUT)
    await ctx.send_interrupt()
    _module().resume.set()
    await wait_for_idle(ctx)
    assert [e.text for e in _module().events if getattr(e, "injected", False)] == ["first", "second"]
    assert len(ctx.mock_client.call_history) == 1


async def test_fork_captures_live_state_and_rollback_restores_its_own_version(make_pipeline_ctx, monkeypatch):
    install_file_extension(monkeypatch, "observe", _SOURCE)
    ctx = await make_pipeline_ctx([MockResponse(text=f"answer {n}") for n in range(5)], extensions=["observe"])
    await ctx.send_message("one")
    events = _module().events
    events[0].context.runtime.value = 7
    forks = await capture_events(ctx.bus, SessionForked)
    await ctx.bus.publish(SessionFork(session_id=ctx.session_id), raise_handler_errors=True)
    (fork,) = forks
    await ctx.send_message("two")
    assert events[-1].context.runtime.value == 8
    await ctx.bus.publish(UserRollback(target_turn=1, revert_changes=False), raise_handler_errors=True)
    await ctx.send_message("replaced")
    assert ("open", b"7") in _module().lifecycle
    assert events[-1].context.runtime.value == 8
    await ctx.engine.on_session_restore(
        SessionRestore(session_id=fork.new_session_id, require_leave_confirmation=False)
    )
    assert ctx.engine.session.session_id == fork.new_session_id
    await ctx.send_message("forked")
    assert _module().lifecycle[-1] == ("open", b"7")
    assert events[-1].context.runtime.value == 8
    assert [e.reason for e in events if hasattr(e, "reason")] == ["restore", "restore"]


async def test_rebuild_transfers_state_only_after_the_old_instance_closes(make_pipeline_ctx, monkeypatch):
    install_file_extension(monkeypatch, "observe", _SOURCE)
    ctx = await make_pipeline_ctx([MockResponse(text="one"), MockResponse(text="two")], extensions=["observe"])
    await ctx.send_message("one")
    await ctx.engine.loader.reload(ctx.engine.session.agent_profile)
    assert _module().lifecycle == [("open", None), ("close", 1)]
    await ctx.send_message("two")
    assert _module().lifecycle[-1] == ("open", b"1")
    assert _module().events[-1].context.runtime.value == 2


async def test_stateless_observers_isolate_failures_and_timeout(make_pipeline_ctx, monkeypatch):
    install_file_extension(
        monkeypatch,
        "observe",
        """import asyncio
from chrys.extensions import Extension
extension = Extension()
events = []

@extension.after_model(timeout=0.01)
async def stall(event):
    await asyncio.Future()

@extension.after_model
async def broken(event):
    raise RuntimeError("unavailable")

@extension.on_user_input
@extension.before_model
@extension.after_model
async def lost_job(event):
    future = asyncio.Future()
    future.cancel()
    await future

@extension.after_model
async def good(event):
    events.append((event.text, event.context.runtime))
""",
    )
    ctx = await make_pipeline_ctx([MockResponse(text="ok")], extensions=["observe"])
    await ctx.send_message("one")
    assert _module().events == [("ok", None)]


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("fail_activation", [False, True])
async def test_retry_after_stop_inside_model_observer(make_pipeline_ctx, monkeypatch, stream, fail_activation):
    install_file_extension(
        monkeypatch,
        "observe",
        _SOURCE
        + """
@extension.after_model
async def pause(event):
    if event.text == "first":
        started.set()
        await release.wait()
""",
    )
    extensions = ["observe"]
    if fail_activation:
        _install_guard(monkeypatch)
        extensions.append("guard")
    ctx = await make_pipeline_ctx(
        [MockResponse(text="first"), MockResponse(text="second")], extensions=extensions, stream=stream
    )
    await ctx.bus.publish(UserMessage(text="go"))
    await asyncio.wait_for(_module().started.wait(), ENGINE_TURN_TIMEOUT)
    await ctx.send_interrupt()
    _module().release.set()
    await wait_for_idle(ctx)
    if fail_activation:
        await ctx.engine.loader.reload(ctx.engine.session.agent_profile)
        guard = sys.modules["_chrys_extension_guard"]
        guard.fail = True
        await ctx.send_retry()
        await ctx.send_retry()
        guard.fail = False
    await ctx.send_retry()
    _, first, change, second = _module().events
    assert change.reason == ("restore" if fail_activation else "withdraw")
    assert change.invalidated_ids == (first.event_id,)
    assert second.text == "second"


async def test_filtered_duplicate_proposal_never_gets_an_interrupted_result(make_pipeline_ctx, monkeypatch):
    install_file_extension(
        monkeypatch,
        "observe",
        _SOURCE
        + """
from chrys.extensions import ContextUpdate
proposals = []

@extension.before_model
async def track(event):
    if any(message.results for message in event.messages):
        proposals.extend(call for message in event.messages for call in message.calls)
        return ContextUpdate("status", "finished once")
""",
    )
    ctx = await make_pipeline_ctx(
        [MockResponse(tool_calls=[("acme_wait", "a", {}), ("acme_wait", "a", {})]), MockResponse(text="done")],
        extensions=["observe"],
        stream=False,
    )
    _module().release.set()
    await ctx.send_message("go")
    _, reply, result, final = _module().events
    assert reply.calls[0] == result.call and result.status == "success"
    assert reply.calls[1].discarded
    assert tuple(_module().proposals) == reply.calls
    assert "finished once" in ctx.mock_client.call_history[1][0][-1].text
    assert final.text == "done"


def _pause_after_proposal(monkeypatch):
    install_file_extension(
        monkeypatch,
        "observe",
        _SOURCE
        + """
@extension.after_model
async def pause(event):
    if event.calls:
        started.set()
        await release.wait()
""",
    )


@pytest.mark.parametrize("stream", [False, True])
async def test_stop_before_dispatch_settles_all_proposals_once(make_pipeline_ctx, monkeypatch, stream):
    _pause_after_proposal(monkeypatch)
    install_file_extension(
        monkeypatch,
        "audit",
        """
from chrys.extensions import Extension
extension = Extension()
events = []

@extension.after_model
@extension.on_tool_result
async def record(event):
    events.append(event.event_id)
""",
    )
    ctx = await make_pipeline_ctx(
        [MockResponse(tool_calls=[("acme_wait", "a", {}), ("acme_wait", "b", {})]), MockResponse(text="second")],
        extensions=["observe", "audit"],
        stream=stream,
    )
    await ctx.bus.publish(UserMessage(text="go"))
    await asyncio.wait_for(_module().started.wait(), ENGINE_TURN_TIMEOUT)
    await ctx.send_interrupt()
    _module().release.set()
    await wait_for_idle(ctx)
    _, reply, first, second = _module().events
    assert reply.calls == (first.call, second.call)
    assert all(result.status == "interrupted" and result.executed_arguments is None for result in (first, second))
    audit = sys.modules["_chrys_extension_audit"].events
    assert audit == [reply.event_id, first.event_id, second.event_id]
    await ctx.send_retry()
    assert len(_module().events) == 5
    assert _module().events[-1].text == "second"
    assert audit == [reply.event_id, first.event_id, second.event_id, _module().events[-1].event_id]


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("during", ["trajectory", "trajectory_reload", "presentation", "observer"])
async def test_stop_during_reply_delivers_completed_hosted_result_once(make_pipeline_ctx, monkeypatch, stream, during):
    from chrys.kernel import Content
    from tests.support.scripted_clients import HostedMockResponse

    if during == "observer":
        _pause_after_proposal(monkeypatch)
    else:
        install_file_extension(monkeypatch, "observe", _SOURCE)
    hosted = [
        Content.from_code_interpreter_tool_call(inputs=[Content.from_text("2+2")]),
        Content.from_code_interpreter_tool_result(outputs=[Content.from_text("4")], provider_status="completed"),
    ]
    ctx = await make_pipeline_ctx(
        [HostedMockResponse(hosted=hosted, text="done"), MockResponse(text="second")],
        extensions=["observe"],
        stream=stream,
    )

    async def pause():
        _module().started.set()
        await _module().release.wait()

    if during == "presentation":

        async def on_finished(event):
            if event.channel == "answer" and event.status == "completed":
                await pause()

        await ctx.bus.subscribe(InvocationContentFinished, on_finished)
    elif during.startswith("trajectory"):
        from chrys.foundation.trajectory.event_types import EventType
        from chrys.service.trajectory.session import SessionTrajectory

        emit = SessionTrajectory.emit

        async def on_emit(self, draft, **kwargs):
            if draft.event_type == EventType.MODEL_CYCLE_FINISHED:
                await pause()
            return await emit(self, draft, **kwargs)

        monkeypatch.setattr(SessionTrajectory, "emit", on_emit)
    await ctx.bus.publish(UserMessage(text="calculate"))
    await asyncio.wait_for(_module().started.wait(), ENGINE_TURN_TIMEOUT)
    await ctx.send_interrupt()
    _module().release.set()
    await wait_for_idle(ctx)
    _, reply, result = _module().events[:3]
    assert reply.calls == (result.call,)
    assert result.call.hosted and result.status == "success" and result.text == "4"
    if during == "trajectory_reload":
        await ctx.engine.loader.reload(ctx.engine.session.agent_profile)
    await ctx.send_retry()
    assert _module().events[-1].text == "second"
    assert [event for event in _module().events if hasattr(event, "call")] == [result]
    invalidated = [key for event in _module().events for key in getattr(event, "invalidated_ids", ())]
    assert invalidated == [reply.event_id]


@pytest.mark.parametrize("stream", [False, True])
async def test_tail_preserves_all_proposals_in_provider_order(make_pipeline_ctx, monkeypatch, stream):
    from chrys.kernel import Content
    from chrys.kernel.loop import _LoopRun
    from tests.support.scripted_clients import HostedMockResponse

    monkeypatch.setattr(_LoopRun, "_tool_limit_fallback_text", lambda self, action: "limit")
    install_file_extension(monkeypatch, "observe", _SOURCE)
    tail = [
        Content.from_function_call(
            "b", "acme_echo", arguments={"value": "first"}, additional_properties={"output_index": 0}
        ),
        Content.from_function_call(
            "b", "acme_echo", arguments={"value": "second"}, additional_properties={"output_index": 1}
        ),
        Content.from_code_interpreter_tool_call(inputs=[Content.from_text("2+2")]),
        Content.from_code_interpreter_tool_result(outputs=[Content.from_text("4")], provider_status="completed"),
    ]
    ctx = await make_pipeline_ctx(
        [MockResponse(tool_calls=[("acme_wait", "a", {})]), HostedMockResponse(hosted=tail, text="done")],
        extensions=["observe"],
        stream=stream,
    )
    _module().release.set()
    await ctx.send_message("go")
    _, _, _, reply, result = _module().events
    first, second, hosted = reply.calls
    assert first.discarded and second.discarded
    assert first.execution_id == second.execution_id
    assert [json.loads(call.arguments)["value"] for call in (first, second)] == ["first", "second"]
    assert hosted == result.call and hosted.hosted and result.text == "4"


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("reload_before_cleanup", [False, True])
async def test_fresh_input_withdraws_unanswered_requirement_before_save(
    make_pipeline_ctx, monkeypatch, stream, reload_before_cleanup
):
    from pathlib import Path

    from tests.support import brief_extension

    install_file_extension(monkeypatch, "observe", Path(brief_extension.__file__).read_text())
    ctx = await make_pipeline_ctx(
        [
            MockResponse(text="first"),
            MockResponse(tool_calls=[("update_compass_brief", "b", {})]),
            MockResponse(text="updated"),
            MockResponse(text="done"),
            MockResponse(tool_calls=[("update_compass_brief", "c", {})]),
            MockResponse(text="restored"),
            MockResponse(text="done"),
        ],
        extensions=["observe"],
        stream=stream,
    )
    drops = await capture_events(ctx.bus, UnansweredInputDropped)
    await ctx.send_message("keep")
    error_on_nth(ctx, 1)
    await ctx.send_message("discard")
    if reload_before_cleanup:
        await ctx.engine.loader.reload(ctx.engine.session.agent_profile)
    await ctx.send_message("replace")
    (drop,) = drops
    (removed,) = drop.removed_item_ids
    state = await ctx.store.load_session(ctx.session_id)
    assert removed not in state["extension_checkpoint"]["inputs"]
    await ctx.engine.loader.reload(ctx.engine.session.agent_profile)
    await ctx.send_message("continue")
    for index, expected in ((2, ["keep", "replace"]), (5, ["keep", "replace", "continue"])):
        request = ctx.mock_client.call_history[index][0][0].text
        records = json.loads(request.splitlines()[-1])["records"]
        assert removed not in records
        assert [row[1] for row in records.values() if row[0] == "requirement"] == expected


async def test_retry_preserves_observed_input(make_pipeline_ctx, monkeypatch):
    install_file_extension(monkeypatch, "observe", _SOURCE)
    ctx = await make_pipeline_ctx([MockResponse(text="done")], extensions=["observe"])
    error_on_nth(ctx, 1)
    await ctx.send_message("keep")
    await ctx.send_retry()
    opener, reply = _module().events
    assert opener.text == "keep" and reply.text == "done"


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("reopen", ["reload", "restore"])
async def test_retry_restores_state_without_replaying_observed_input(make_pipeline_ctx, monkeypatch, stream, reopen):
    from chrys.foundation.events.types import SessionNew

    install_file_extension(monkeypatch, "observe", _SOURCE)
    ctx = await make_pipeline_ctx(
        [MockResponse(text="first"), MockResponse(text="retried")], extensions=["observe"], stream=stream
    )
    await ctx.send_message("keep")
    error_on_nth(ctx, 1)
    await ctx.send_message("retry this")
    opener, _, failed_input = _module().events
    if reopen == "restore":
        await ctx.bus.publish(SessionNew(), raise_handler_errors=True)
        await ctx.engine.on_session_restore(SessionRestore(session_id=ctx.session_id, require_leave_confirmation=False))
    else:
        await ctx.engine.loader.reload(ctx.engine.session.agent_profile)

    await ctx.send_retry()
    assert _module().lifecycle[-1] == ("open", b"2")
    change, reply = _module().events[3:]
    assert change.reason == "restore" and not change.reset and not change.invalidated_ids
    assert reply.text == "retried" and reply.context.runtime.value == 2
    state = await ctx.store.load_session(ctx.session_id)
    assert state["extension_checkpoint"]["inputs"] == [opener.event_id, failed_input.event_id]


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize(
    ("attempt", "pending_hook"),
    [("fresh", False), ("retry", False), ("guided", False), ("retry", True), ("guided", True)],
)
async def test_failed_activation_keeps_snapshot_and_observed_input_ids(
    make_pipeline_ctx, monkeypatch, stream, attempt, pending_hook
):
    from chrys.service import extension_state

    install_file_extension(
        monkeypatch,
        "observe",
        _SOURCE
        + """
notices = []
@extension.before_model
async def observe(request):
    notices.extend(request.visible_context.hook_notices)
""",
    )
    _install_guard(monkeypatch)
    ctx = await make_pipeline_ctx(
        [MockResponse(text="first"), MockResponse(text="retried")], extensions=["observe", "guard"], stream=stream
    )
    await ctx.send_message("keep")
    if pending_hook:
        ctx.engine.current.loaded.reminder_middleware.queue_hook_reminders(["pending"], for_next_turn=True)
    if attempt != "fresh":
        error_on_nth(ctx, 1)
        await ctx.send_message("original")
    notices = tuple(_module().notices)
    assert len(notices) == int(pending_hook)
    before = await ctx.store.load_session(ctx.session_id)
    await ctx.engine.loader.reload(ctx.engine.session.agent_profile)
    guard = sys.modules["_chrys_extension_guard"]
    guard.fail = True
    if attempt == "fresh":
        await ctx.send_message("new")
    else:
        await ctx.bus.publish(UserRetry(text="new" if attempt == "guided" else ""))
        await wait_for_idle(ctx)
    failed = await ctx.store.load_session(ctx.session_id)
    assert "guard" in failed["messages"][-2].text
    saved = extension_state.restore(failed)
    assert saved["instances"] == before["extension_checkpoint"]["instances"]
    assert saved["inputs"] == before["extension_checkpoint"]["inputs"]
    assert saved["removed_notices"] == [notice.notice_id for notice in notices]

    guard.fail = False
    await ctx.engine.loader.reload(ctx.engine.session.agent_profile)
    await ctx.send_retry()
    [change] = [e for e in _module().events if hasattr(e, "removed_hook_notices")]
    assert change.reason == "restore" and not change.reset
    assert change.removed_hook_notices == notices
    expected = ["keep"] if attempt == "fresh" else ["keep", "original"]
    assert _module().lifecycle[-1] == ("open", str(len(expected)).encode())
    if attempt != "retry":
        expected.append("new")
    assert [e.text for e in _module().events if hasattr(e, "injected")] == expected
    assert _module().events[-1].text == "retried"
    assert _module().events[-1].context.runtime.value == len(expected)


@pytest.mark.parametrize("existing", [False, True])
@pytest.mark.parametrize("fail_again", [False, True])
async def test_guided_retry_observes_retained_inputs_once_in_order(
    make_pipeline_ctx, monkeypatch, existing, fail_again
):
    install_file_extension(monkeypatch, "observe", _SOURCE)
    _install_guard(monkeypatch)
    responses = [MockResponse(text="done")]
    if existing:
        responses.insert(0, MockResponse(text="first"))
    ctx = await make_pipeline_ctx(responses, extensions=["observe", "guard"])
    if existing:
        await ctx.send_message("keep")
        await ctx.engine.loader.reload(ctx.engine.session.agent_profile)
    guard = sys.modules["_chrys_extension_guard"]
    guard.fail = True
    await ctx.send_message("new")
    guard.fail = fail_again
    await ctx.bus.publish(UserRetry(text="also"))
    await wait_for_idle(ctx)
    if fail_again:
        guard.fail = False
        await ctx.send_retry()
    inputs = [e for e in _module().events if hasattr(e, "injected")]
    expected = [("keep", False)] if existing else []
    assert [(e.text, e.injected) for e in inputs] == [*expected, ("new", False), ("also", True)]
    if not existing:
        assert _module().events[0].reset and _module().lifecycle[-1] == ("open", None)
    assert _module().events[-1].text == "done"
    state = await ctx.store.load_session(ctx.session_id)
    assert state["extension_checkpoint"]["inputs"] == [e.event_id for e in inputs]


@pytest.mark.parametrize("restore", [False, True])
@pytest.mark.parametrize("stop_guidance", [False, True])
async def test_stop_before_input_delivery_preserves_guided_retry(
    make_pipeline_ctx, monkeypatch, restore, stop_guidance
):
    from chrys.foundation.events.types import SessionNew, TurnStarted

    install_file_extension(monkeypatch, "observe", _SOURCE)
    ctx = await make_pipeline_ctx([MockResponse(text="first"), MockResponse(text="done")], extensions=["observe"])
    await ctx.send_message("keep")
    if stop_guidance:
        error_on_nth(ctx, 1)
        await ctx.send_message("original")
    started, release = asyncio.Event(), asyncio.Event()

    async def pause(event):
        started.set()
        await release.wait()

    await ctx.bus.subscribe(TurnStarted, pause)
    await ctx.bus.publish(UserRetry(text="new") if stop_guidance else UserMessage(text="new"))
    await asyncio.wait_for(started.wait(), ENGINE_TURN_TIMEOUT)
    await ctx.send_interrupt()
    release.set()
    await wait_for_idle(ctx)

    state = await ctx.store.load_session(ctx.session_id)
    (pending,) = state["extension_checkpoint"]["pending_inputs"]
    if restore:
        await ctx.bus.publish(SessionNew(), raise_handler_errors=True)
        await ctx.engine.on_session_restore(SessionRestore(session_id=ctx.session_id, require_leave_confirmation=False))
    await ctx.bus.publish(UserRetry(text="also"))
    await wait_for_idle(ctx)
    inputs = [e for e in _module().events if hasattr(e, "injected")]
    expected = [("keep", False), ("original", False)] if stop_guidance else [("keep", False)]
    assert [(e.text, e.injected) for e in inputs] == [*expected, ("new", stop_guidance), ("also", True)]
    assert inputs[-2].event_id == pending
    assert _module().events[-1].text == "done"
    saved = await ctx.store.load_session(ctx.session_id)
    assert not saved["extension_checkpoint"]["pending_inputs"]


async def test_failed_activation_preserves_only_observed_withdrawals(make_pipeline_ctx, monkeypatch):
    install_file_extension(monkeypatch, "observe", _SOURCE)
    _install_guard(monkeypatch)
    ctx = await make_pipeline_ctx(
        [MockResponse(text="first"), MockResponse(text="done")], extensions=["observe", "guard"]
    )
    await ctx.send_message("keep")
    error_on_nth(ctx, 1)
    await ctx.send_message("observed")
    await ctx.engine.loader.reload(ctx.engine.session.agent_profile)
    guard = sys.modules["_chrys_extension_guard"]
    guard.fail = True
    await ctx.send_message("never observed")
    guard.fail = False
    await ctx.send_message("replacement")
    _, _, observed, change, replacement, final = _module().events
    assert change.reason == "restore" and change.invalidated_ids == (observed.event_id,)
    assert replacement.text == "replacement" and final.text == "done"


@pytest.mark.parametrize("retry", [False, True])
async def test_lower_image_limit_does_not_reset_restored_extension(make_pipeline_ctx, monkeypatch, tmp_path, retry):
    from chrys.foundation.text.images import data_uri_payload_info
    from tests.support.images import noisy_image_bytes

    install_file_extension(monkeypatch, "observe", _SOURCE)
    ctx = await make_pipeline_ctx(
        [MockResponse(text="first"), MockResponse(text="done")], extensions=["observe"], vision=True
    )
    image = tmp_path / "photo.png"
    image.write_bytes(noisy_image_bytes())
    if retry:
        await ctx.send_message("keep")
        error_on_nth(ctx, 1)
    await ctx.send_message(f"Describe @{image}")
    await ctx.engine.loader.reload(ctx.engine.session.agent_profile)
    ctx.engine.settings_handle.override(image_send_limit_kb=64)
    if retry:
        await ctx.send_retry()
    else:
        await ctx.send_message("continue")

    assert _module().lifecycle[-1] == ("open", b"2" if retry else b"1")
    assert _module().events[-1].context.runtime.value == 2
    (sent,) = [c for m in ctx.mock_client.call_history[-1][0] for c in m.contents if c.type == "data"]
    size, _ = data_uri_payload_info(sent.uri)
    assert size is not None and 0 < size <= 64 * 1024


async def test_cleanup_keeps_restored_extension_state_after_completed_tool_work(make_pipeline_ctx, monkeypatch):
    install_file_extension(monkeypatch, "observe", _SOURCE)
    ctx = await make_pipeline_ctx(
        [MockResponse(tool_calls=[("echo", "work", {"message": "first"})]), MockResponse(text="done")],
        extensions=["observe"],
    )
    drops = await capture_events(ctx.bus, UnansweredInputDropped)
    error_on_nth(ctx, 2)
    await ctx.send_message("keep")
    assert _module().events[-1].status == "success"
    await ctx.engine.loader.reload(ctx.engine.session.agent_profile)
    await ctx.send_message("fresh")
    (drop,) = drops
    assert not drop.removed_item_ids and not drop.retired_previous_turn
    assert _module().lifecycle[-1] == ("open", b"1")
    assert _module().events[-1].context.runtime.value == 2


async def test_fresh_input_withdraws_only_failed_retry_note_after_tool_work(make_pipeline_ctx, monkeypatch):
    install_file_extension(monkeypatch, "observe", _SOURCE)
    ctx = await make_pipeline_ctx(
        [MockResponse(tool_calls=[("echo", "work", {"message": "first"})]), MockResponse(text="done")],
        extensions=["observe"],
    )
    restore = error_on_nth(ctx, 2)
    await ctx.send_message("keep")
    restore()
    error_on_nth(ctx, 1)
    await ctx.bus.publish(UserRetry(text="obsolete"))
    await wait_for_idle(ctx)
    await ctx.send_message("fresh")
    opener, reply, result, note, change, fresh, final = _module().events
    assert opener.text == "keep" and result.status == "success"
    assert reply.calls == (result.call,)
    assert note.text == "obsolete"
    assert change.reason == "withdraw" and change.invalidated_ids == (note.event_id,)
    assert fresh.text == "fresh" and final.text == "done"


async def test_only_withdraw_matching_answer_segments_after_restore(make_pipeline_ctx, monkeypatch):
    install_file_extension(monkeypatch, "observe", _SOURCE)
    ctx = await make_pipeline_ctx([MockResponse(text="answer")], extensions=["observe"])
    await ctx.send_message("one")
    _, reply = _module().events
    state = await ctx.store.load_session(ctx.session_id)
    segments = tuple(state["extension_checkpoint"]["answers"])
    assert segments
    await ctx.engine.loader.reload(ctx.engine.session.agent_profile)
    loaded = ctx.engine.current.require_loaded()
    scope = loaded.conversation.extension_scope
    origin = loaded.bindings.inputs.origin
    from chrys.foundation.models.invocations import current_invocation_origin

    with current_invocation_origin.set(origin):
        await scope.activate(origin, loaded.bindings.backend.history_state)
    await scope.withdraw(origin, ("unaccepted-partial",))
    assert _module().events[-1].reason == "restore"
    await scope.withdraw(origin, segments)
    assert _module().events[-1].invalidated_ids == (reply.event_id,)


async def test_hosted_results_keep_occurrence_identity_and_visible_payloads(make_pipeline_ctx, monkeypatch):
    from chrys.kernel import Content
    from tests.support.scripted_clients import HostedMockResponse

    install_file_extension(monkeypatch, "observe", _SOURCE)
    hosted = []
    for label in ("first", "second"):
        hosted.extend(
            [
                Content.from_code_interpreter_tool_call(inputs=[Content.from_text(label)]),
                Content.from_code_interpreter_tool_result(
                    outputs=[Content.from_text(label + " value")], provider_status="completed"
                ),
            ]
        )
    ctx = await make_pipeline_ctx([HostedMockResponse(hosted=hosted, text="answer")], extensions=["observe"])
    await ctx.send_message("calculate")
    _, reply, first, second = _module().events
    assert reply.calls == (first.call, second.call)
    assert first.call.hosted and first.call.execution_id != second.call.execution_id
    assert first.executed_arguments is second.executed_arguments is None
    assert "first" in first.call.arguments and "second" in second.call.arguments
    assert "first value" in first.text and "second value" in second.text


async def test_parallel_results_expose_only_the_final_bounded_or_withheld_text(make_pipeline_ctx, monkeypatch):
    install_file_extension(
        monkeypatch,
        "observe",
        """from chrys.extensions import Extension
extension = Extension()
events = []

@extension.tool(requires_approval=False, max_result_tokens=120)
async def acme_long() -> str:
    return "word " * 2000

@extension.tool(requires_approval=False)
async def acme_secret() -> str:
    return "private contents"

@extension.tool(requires_approval=False)
async def acme_empty() -> str:
    return ""

@extension.tool(requires_approval=False)
async def acme_hide() -> str:
    return "hidden"

@extension.after_tool
async def filter_result(call, result):
    if call.name == "acme_hide":
        return ""
    if call.name == "acme_secret":
        raise RuntimeError("redaction failed")

@extension.on_tool_result
async def record(event):
    events.append(event)
""",
    )
    ctx = await make_pipeline_ctx(
        [
            MockResponse(
                tool_calls=[
                    ("acme_long", "long", {}),
                    ("acme_secret", "hidden", {}),
                    ("acme_empty", "empty", {}),
                    ("acme_hide", "hide", {}),
                ]
            ),
            MockResponse(text="done"),
        ],
        extensions=["observe"],
    )
    await ctx.send_message("run")
    by_call = {event.call.call_id: event for event in _module().events}
    assert set(by_call) == {"long", "hidden", "empty", "hide"}
    assert by_call["empty"].text == ""
    note = "[Result withheld. The action may have run. Check its state before retrying.]"
    assert by_call["hide"].text == by_call["hidden"].text == note
    assert not by_call["empty"].withheld and by_call["hide"].withheld
    assert by_call["long"].truncated and not by_call["long"].withheld
    assert by_call["hidden"].withheld and not by_call["hidden"].truncated
    assert "private contents" not in by_call["hidden"].text
    sent = {
        c.call_id: c.result
        for m in ctx.mock_client.call_history[-1][0]
        for c in m.contents
        if c.type == "function_result"
    }
    assert sent == {call: event.text for call, event in by_call.items()}


async def test_stop_during_result_observer_drains_committed_and_interrupted_results(make_pipeline_ctx, monkeypatch):
    install_file_extension(
        monkeypatch,
        "observe",
        """import asyncio
from chrys.extensions import Extension
extension = Extension()
entered = asyncio.Event()
waiting = asyncio.Event()
cancelled = asyncio.Event()
events = []

@extension.tool(requires_approval=False)
async def acme_done() -> str:
    await waiting.wait()
    return "committed"

@extension.tool(requires_approval=False)
async def acme_wait() -> str:
    waiting.set()
    try:
        await asyncio.Future()
    finally:
        cancelled.set()

@extension.on_tool_result
async def record(event):
    if event.call.name == "acme_done":
        entered.set()
        await cancelled.wait()
    events.append((event.call.name, event.status))
""",
    )
    ctx = await make_pipeline_ctx(
        [MockResponse(tool_calls=[("acme_done", "a", {}), ("acme_wait", "b", {})])], extensions=["observe"]
    )
    await ctx.bus.publish(UserMessage(text="parallel"))
    await asyncio.wait_for(_module().entered.wait(), ENGINE_TURN_TIMEOUT)
    await ctx.send_interrupt()
    await wait_for_idle(ctx)
    assert _module().events == [("acme_done", "success"), ("acme_wait", "interrupted")]

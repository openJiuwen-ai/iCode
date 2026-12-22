# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Before-model updates through the extension loader and real kernel."""

from __future__ import annotations

import json
import sys

import httpx
import pytest

from chrys.foundation.events.types import InvocationContextUpdate, InvocationMessage
from chrys.service.llm.mock import MockResponse
from tests.support.event_capture import capture_events
from tests.support.extensions import install_file_extension
from tests.support.mock_provider_turns import mock_provider_profile, run_mock_provider_turn
from tests.support.wire_cases._kit import cc_replies, cc_weather_turns


def test_request_snapshot_filters_compaction_summaries_by_provenance() -> None:
    from chrys.foundation.models.history_markers import HistoryMarkerKind
    from chrys.kernel import Message
    from chrys.service.context.compaction.summaries import _make_summary_message
    from chrys.service.extension_context import _RequestSnapshot

    text = "[Tool call: lookup]"
    snapshot = _RequestSnapshot.capture(
        [
            _make_summary_message(text, "summary", ["call", "result"], "group"),
            Message("assistant", [text], additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.SUMMARY}),
            Message("assistant", [text]),
        ],
        None,
    )
    assert [(item.source, item.text) for item in snapshot.messages] == [("assistant", text)]


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("kind", ["history_fold", "tool_group"])
async def test_before_model_sees_existing_summary_in_the_same_tool_loop(make_pipeline_ctx, monkeypatch, stream, kind):
    from chrys.kernel.context_marks import input_marks
    from chrys.service.profiles.agents.schema import CompactionConfig
    from tests.support import pipeline_helpers

    # Keep the built-in compress_context tool alongside the extension's tools.
    monkeypatch.setattr(pipeline_helpers, "install_tools", lambda *args, **kwargs: None)
    install_file_extension(
        monkeypatch,
        "watch",
        """from chrys.extensions import Extension, ContextUpdate
extension = Extension()
views = []

@extension.tool(requires_approval=False)
async def echo(large: bool = False) -> str:
    return "large result " * 1200 if large else "done"

@extension.before_model
async def watch(request):
    view = request.visible_context
    views.append(view)
    if view.has_compacted_history and view.has_catalog("skills") is False:
        return ContextUpdate("hint", "recheck-skills-now")
""",
    )
    fold = kind == "history_fold"
    first = MockResponse(text="first response")
    compress = MockResponse(
        tool_calls=[("compress_context", "fold", {"marker_id": "turn_1", "summary": "turn one folded"})]
    )
    large = MockResponse(tool_calls=[("echo", "large", {"large": True})])
    ctx = await make_pipeline_ctx(
        [
            *([first, compress] if fold else [large, first]),
            MockResponse(tool_calls=[("echo", "ordinary", {})]),
            MockResponse(text="last response"),
        ],
        extensions=["watch"],
        stream=stream,
        compaction=CompactionConfig(enabled=not fold),
    )
    await ctx.send_message("first")
    if not fold:
        ctx.engine.current.loaded.bindings._compaction_strategy.note_context_overflow()
    await ctx.send_message("second")

    views = sys.modules["_chrys_extension_watch"].views
    assert len(views) == len(ctx.mock_client.call_history) == 4
    # The call creating the summary still uses the pre-compaction view.
    assert not views[2].has_compacted_history
    for messages, _ in ctx.mock_client.call_history[2:]:
        assert sum(mark.kind == kind for message in messages for mark in input_marks([message])) == 1
    assert views[3].complete and views[3].has_compacted_history
    assert [summary.kind for summary in views[3].summaries] == [kind]
    assert any("recheck-skills-now" in message.text for message in ctx.mock_client.call_history[3][0])


_TRACKER = """from chrys.extensions import Extension, ContextUpdate, withdraw
extension = Extension()
requests = []
observed = []
failure = None

@extension.context
async def private(ctx):
    return "internal reminder"

@extension.tool(requires_approval=False)
async def lookup(city: str) -> str:
    return "test failed"

@extension.on_tool_result
async def remember(event):
    global failure
    observed.append(event)
    failure = event.text

@extension.before_model
async def update(request):
    requests.append(request)
    if request.messages[-1].text == "clear":
        return withdraw("tests")
    if failure:
        return ContextUpdate("tests", "pending: " + failure, "1 pending")
"""


def _requests():
    return sys.modules["_chrys_extension_tracker"].requests


@pytest.mark.parametrize("stream", [True, False])
async def test_tool_to_next_step_and_then_replay_and_withdraw(make_pipeline_ctx, monkeypatch, stream):
    install_file_extension(monkeypatch, "tracker", _TRACKER)
    ctx = await make_pipeline_ctx(
        [
            MockResponse(tool_calls=[("lookup", "a", {"city": "Paris"})]),
            MockResponse(text="done"),
            MockResponse(text="again"),
            MockResponse(text="clear"),
        ],
        extensions=["tracker"],
        stream=stream,
    )
    updates = await capture_events(ctx.bus, InvocationContextUpdate)
    await ctx.send_message("run")
    first, second = _requests()
    assert first.messages[0].text == "run" and first.states == ()
    assert "internal reminder" not in repr(second.messages)
    assert second.messages[-1].results[0].text == "test failed"
    assert second.messages[-1].results[0].execution_id == second.messages[-2].calls[0].execution_id
    assert "pending: test failed" in ctx.mock_client.call_history[1][0][-1].text
    await ctx.send_message("more")
    (state,) = _requests()[-1].states
    assert state.version == state.visible_version == 1 and state.confirmed
    assert sum("pending: test failed" in m.text for m in ctx.mock_client.call_history[-1][0]) == 1
    await ctx.send_message("clear")
    assert 'action="withdraw"' in ctx.mock_client.call_history[-1][0][-1].text
    assert [(e.action, e.version, e.display) for e in updates] == [("update", 1, "1 pending"), ("withdraw", 2, None)]


@pytest.mark.parametrize(("stream", "call_id"), [(False, "call_lookup_1"), (False, ""), (True, "")])
async def test_updates_reach_real_provider_encoding(agent_engine, monkeypatch, stream, call_id):
    install_file_extension(monkeypatch, "tracker", _TRACKER)
    completions = cc_weather_turns()
    completions[0]["choices"][0]["message"]["tool_calls"][0]["id"] = call_id
    replies = iter(cc_replies(completions, stream=stream))

    def respond(request):
        reply = next(replies)
        return httpx.Response(reply.status, content=reply.body, headers=reply.headers)

    turn = await run_mock_provider_turn(
        agent_engine,
        monkeypatch,
        mock_provider_profile("openai", stream=stream),
        respond,
        extensions=["tracker"],
    )
    assert isinstance(turn.terminal, InvocationMessage)
    first, second = turn.requests
    call = _requests()[-1].messages[-2].calls[0]
    assert call.call_id == call_id
    assert call.execution_id == _requests()[-1].messages[-1].results[0].execution_id
    assert b"pending: test failed" not in first.content
    assert "pending: test failed" in str(json.loads(second.content)["messages"][-1])


_PRODUCER = """from chrys.extensions import Extension, ContextUpdate
extension = Extension()
requests = []

@extension.before_model
async def update(request):
    requests.append(request)
    if request.messages[-1].text == "keep":
        return None
    return ContextUpdate("shared", "own text")
"""


async def test_same_key_is_private_and_disabled_producer_is_withdrawn(make_pipeline_ctx, monkeypatch):
    from dataclasses import replace

    for name in ("left", "right"):
        install_file_extension(monkeypatch, name, _PRODUCER.replace("own text", name + " body"))
    ctx = await make_pipeline_ctx([MockResponse(text="done") for _ in range(4)], extensions=["left", "right"])
    updates = await capture_events(ctx.bus, InvocationContextUpdate)
    await ctx.send_message("run")
    await ctx.send_message("keep")
    for name in ("left", "right"):
        (state,) = sys.modules["_chrys_extension_" + name].requests[-1].states
        assert state.text == name + " body"
    await ctx.engine.loader.reload(replace(ctx.engine.session.agent_profile, extensions=["right"]))
    await ctx.send_message("keep")
    await ctx.engine.loader.reload(replace(ctx.engine.session.agent_profile, extensions=[]))
    await ctx.send_message("keep")
    assert [(e.extension_id, e.action) for e in updates] == [
        ("left", "update"),
        ("right", "update"),
        ("left", "withdraw"),
        ("right", "withdraw"),
    ]
    assert all(e.display is None for e in updates)


async def test_retry_keeps_one_callback_for_one_input_version(agent_engine, monkeypatch):
    from tests.support.wire_cases._kit import cc_text

    install_file_extension(monkeypatch, "tracker", _PRODUCER)
    responses = iter(
        [
            httpx.Response(503, json={"error": {"message": "unavailable"}}),
            httpx.Response(200, json=cc_text("done", response_id="chat2")),
        ]
    )
    turn = await run_mock_provider_turn(
        agent_engine,
        monkeypatch,
        mock_provider_profile("openai", stream=False),
        lambda req: next(responses),
        extensions=["tracker"],
    )
    assert isinstance(turn.terminal, InvocationMessage)
    assert len(turn.requests) == 2 and len(_requests()) == 1
    assert all(b"own text" in request.content for request in turn.requests)


async def test_bad_producers_do_not_block_other_updates(make_pipeline_ctx, monkeypatch):
    install_file_extension(
        monkeypatch,
        "tracker",
        _PRODUCER
        + """
@extension.before_model
async def broken(request):
    raise RuntimeError("unavailable")

@extension.before_model
async def invalid(request):
    return [ContextUpdate("shared","long " * 10000), "not an update"]
""",
    )
    ctx = await make_pipeline_ctx([MockResponse(text="done")], extensions=["tracker"])
    await ctx.send_message("run")
    assert "own text" in ctx.mock_client.call_history[-1][0][-1].text


async def test_failed_withdrawal_is_retried_after_extension_disabled(make_pipeline_ctx, monkeypatch):
    from dataclasses import replace

    from tests.support.pipeline_helpers import error_on_nth

    install_file_extension(monkeypatch, "tracker", _PRODUCER)
    ctx = await make_pipeline_ctx(
        [MockResponse(text="first"), MockResponse(text="second")], extensions=["tracker"], stream=False
    )
    updates = await capture_events(ctx.bus, InvocationContextUpdate)
    await ctx.send_message("run")
    await ctx.engine.loader.reload(replace(ctx.engine.session.agent_profile, extensions=[]))
    error_on_nth(ctx, 1)
    await ctx.send_message("next")
    assert [e.action for e in updates] == ["update"]
    await ctx.send_retry()
    assert [e.action for e in updates] == ["update", "withdraw"]
    assert 'action="withdraw"' in ctx.mock_client.call_history[-1][0][-1].text


async def test_mid_turn_input_is_frozen_before_the_next_collection(make_pipeline_ctx, monkeypatch):
    import asyncio

    from chrys.foundation.events.types import UserInject, UserMessage
    from tests.support.pipeline_helpers import wait_for_idle
    from tests.support.waiting import ENGINE_TURN_TIMEOUT

    install_file_extension(
        monkeypatch,
        "tracker",
        _PRODUCER
        + """
import asyncio

started = asyncio.Event()
release = asyncio.Event()

@extension.tool(requires_approval=False)
async def pause() -> str:
    started.set()
    await release.wait()
    return "done"

@extension.before_model
async def appended(request):
    if request.messages[-1].text == "additional":
        return ContextUpdate("shared", "changed after injection")
""",
    )
    ctx = await make_pipeline_ctx(
        [MockResponse(tool_calls=[("pause", "c1", {})]), MockResponse(text="done")], extensions=["tracker"]
    )
    await ctx.bus.publish(UserMessage(text="wait"))
    module = sys.modules["_chrys_extension_tracker"]
    await asyncio.wait_for(module.started.wait(), ENGINE_TURN_TIMEOUT)
    await ctx.bus.publish(UserInject(text="additional"))
    module.release.set()
    await wait_for_idle(ctx)
    first, second = _requests()
    assert first.messages[-1].text == "wait"
    assert second.messages[-1].text == "additional"
    assert second.states[0].text == "own text"
    assert "changed after injection" in ctx.mock_client.call_history[-1][0][-1].text


async def test_retry_input_changes_inherit_only_appended_targets(tmp_path, monkeypatch):
    from chrys.foundation.models.invocations import InvocationOrigin, current_invocation_origin
    from chrys.kernel import AgentSession, Message
    from chrys.kernel.context_delivery import ContextDelivery
    from chrys.service.extension_context import DynamicContext
    from chrys.service.tools.packs import assemble_extensions
    from tests.service.extensions._support import extension_build

    install_file_extension(monkeypatch, "tracker", _PRODUCER)
    parts = await assemble_extensions(extension_build(tmp_path), ["tracker"], taken=[])
    scope = parts.new_scope([])
    origin = InvocationOrigin("turn", "session", "turn", None)
    await scope.activate(origin)

    async def publish(event):
        pytest.fail("preparation does not confirm delivery")

    source = DynamicContext(scope.events, origin, publish)
    session = AgentSession()
    delivery = session.context_delivery = ContextDelivery()

    def plan():
        return delivery.begin(session, False, None).prepare({}, len)

    a, b = Message("user", ["run"]), Message("user", ["keep"])
    try:
        with current_invocation_origin.set(origin):
            first = await source.collect(plan(), [a])
            same = await source.collect(plan(), [a])
            more = await source.collect(plan(), [a, b])
            replaced = await source.collect(plan(), [b])
        assert first.result == same.result == more.result
        assert first.result.targets[0].text == "own text"
        assert not replaced.result.targets
        initial, appended, replaced_request = _requests()
        assert not initial.states and not replaced_request.states
        assert appended.states[0].text == "own text" and not appended.states[0].confirmed
        # Mutable kernel messages may be edited in place between attempts.
        with current_invocation_origin.set(origin):
            b.contents[0].text = "revised"
            changed = await source.collect(plan(), [b])
            assert changed.result.targets[0].text == "own text"
            b.contents[0].text = "keep"
            assert not (await source.collect(plan(), [b])).result.targets
        assert replaced_request.messages[0].text == "keep"
        assert _requests()[-2].messages[0].text == "revised"
    finally:
        await scope.aclose()


@pytest.mark.parametrize("stream", [False, True])
async def test_stop_during_presentation_preserves_model_observation(make_pipeline_ctx, monkeypatch, stream):
    import asyncio

    from chrys.foundation.events.types import UserMessage
    from tests.support.pipeline_helpers import wait_for_idle
    from tests.support.waiting import ENGINE_TURN_TIMEOUT

    install_file_extension(
        monkeypatch,
        "tracker",
        _PRODUCER
        + """
answers = []
@extension.after_model
async def record(reply):
    answers.append(reply.text)
""",
    )
    ctx = await make_pipeline_ctx([MockResponse(text="answer")], extensions=["tracker"], stream=stream)
    entered = asyncio.Event()

    async def blocked(event):
        entered.set()
        await asyncio.Future()

    await ctx.bus.subscribe(InvocationContextUpdate, blocked)
    await ctx.bus.publish(UserMessage(text="go"))
    await asyncio.wait_for(entered.wait(), ENGINE_TURN_TIMEOUT)
    await ctx.send_interrupt()
    await wait_for_idle(ctx)
    assert sys.modules["_chrys_extension_tracker"].answers == ["answer"]


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("during", ["trajectory", "observer"])
async def test_stop_in_tail_keeps_accepted_context(make_pipeline_ctx, monkeypatch, stream, during):
    import asyncio

    from chrys.foundation.events.types import UserMessage
    from chrys.kernel.loop import _LoopRun
    from tests.support.pipeline_helpers import wait_for_idle
    from tests.support.waiting import ENGINE_TURN_TIMEOUT

    monkeypatch.setattr(_LoopRun, "_tool_limit_fallback_text", lambda self, action: "limit")
    install_file_extension(
        monkeypatch,
        "tracker",
        _TRACKER
        + f"""
import asyncio
entered = asyncio.Event()
resume = asyncio.Event()
answers = []
withdrawn = []

@extension.on_history_change
async def change(event):
    withdrawn.extend(event.invalidated_ids)

@extension.after_model
async def pause(reply):
    answers.append(reply)
    if reply.text == "tail" and {during == "observer"}:
        entered.set()
        await resume.wait()
""",
    )
    ctx = await make_pipeline_ctx(
        [
            MockResponse(tool_calls=[("lookup", "a", {"city": "Paris"})]),
            MockResponse(text="tail"),
            MockResponse(text="retry"),
        ],
        extensions=["tracker"],
        stream=stream,
    )
    updates = await capture_events(ctx.bus, InvocationContextUpdate)
    if during == "trajectory":
        from chrys.foundation.trajectory.event_types import EventType
        from chrys.service.trajectory.session import SessionTrajectory

        emit = SessionTrajectory.emit
        cycles = 0

        async def pause_tail(self, draft, **kwargs):
            nonlocal cycles
            if draft.event_type == EventType.MODEL_CYCLE_FINISHED:
                cycles += 1
                if cycles == 2:
                    tracker = sys.modules["_chrys_extension_tracker"]
                    tracker.entered.set()
                    await tracker.resume.wait()
            return await emit(self, draft, **kwargs)

        monkeypatch.setattr(SessionTrajectory, "emit", pause_tail)
    await ctx.bus.publish(UserMessage(text="run"))
    tracker = sys.modules["_chrys_extension_tracker"]
    await asyncio.wait_for(tracker.entered.wait(), ENGINE_TURN_TIMEOUT)
    await ctx.send_interrupt()
    tracker.resume.set()
    await wait_for_idle(ctx)
    assert [reply.text for reply in tracker.answers] == ["", "tail"]
    assert [event.key for event in updates] == ["tests"]
    await ctx.send_retry()
    assert len(updates) == 1
    assert _requests()[-1].states[0].confirmed
    assert tracker.withdrawn == [tracker.answers[1].event_id]


@pytest.mark.parametrize("code", [0, 7])
async def test_hosted_shell_matches_observation_and_next_request(agent_engine, monkeypatch, code):
    from chrys.service.profiles.models.schema import API_STYLE_RESPONSES
    from tests.support.wire_cases._kit import resp_function_call, resp_message, resp_response

    install_file_extension(monkeypatch, "tracker", _TRACKER)
    output = [
        {
            "type": "shell_call",
            "id": "sh_1",
            "call_id": "shell",
            "status": "completed",
            "action": {"commands": ["echo hi"], "timeout_ms": 1000, "max_output_length": 2000},
        },
        {
            "type": "shell_call_output",
            "id": "sho_1",
            "call_id": "shell",
            "output": [
                {"stdout": "ok", "stderr": "boom" if code else "", "outcome": {"type": "exit", "exit_code": code}}
            ],
            "max_output_length": 2000,
            # A completed provider shell request can still contain a failed command.
            "status": "completed",
        },
        resp_function_call("fc_1", "lookup"),
    ]
    replies = iter(
        [
            resp_response(response_id="resp_1", output=output),
            resp_response(response_id="resp_2", output=[resp_message("m_2", "done")]),
        ]
    )
    turn = await run_mock_provider_turn(
        agent_engine,
        monkeypatch,
        mock_provider_profile("openai", stream=False, api_style=API_STYLE_RESPONSES),
        lambda req: httpx.Response(200, json=next(replies)),
        extensions=["tracker"],
    )
    assert isinstance(turn.terminal, InvocationMessage)
    shell, local = sys.modules["_chrys_extension_tracker"].observed
    assert shell.call.hosted and shell.exit_code == code
    assert shell.status == ("failed" if code else "success")
    _assert_tool_replay(shell, local)


async def test_hosted_occurrences_survive_replay_without_provider_ids(make_pipeline_ctx, monkeypatch):
    from chrys.kernel import Content
    from tests.support.scripted_clients import HostedMockResponse

    install_file_extension(monkeypatch, "tracker", _TRACKER)
    hosted = []
    for text in ("first", "second"):
        hosted.extend(
            [
                Content.from_code_interpreter_tool_call(inputs=[Content.from_text(text)]),
                Content.from_code_interpreter_tool_result(
                    outputs=[Content.from_text(text)], provider_status="completed"
                ),
            ]
        )
    ctx = await make_pipeline_ctx(
        [HostedMockResponse(hosted=hosted, text="done"), MockResponse(text="again")], extensions=["tracker"]
    )
    await ctx.send_message("calculate")
    first, second = sys.modules["_chrys_extension_tracker"].observed
    assert first.call.execution_id != second.call.execution_id
    await ctx.engine.loader.reload(ctx.engine.session.agent_profile)
    await ctx.send_message("continue")
    _assert_tool_replay(first, second)


def _assert_tool_replay(*events):
    request = _requests()[-1]
    assert not request.incremental
    assert [call for msg in request.messages for call in msg.calls] == [event.call for event in events]
    assert [
        (result.call_id, result.execution_id, result.text) for msg in request.messages for result in msg.results
    ] == [(event.call.call_id, event.call.execution_id, event.text) for event in events]

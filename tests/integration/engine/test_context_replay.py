# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Provenance and prefix parity through the real observer, session and compaction paths."""

from __future__ import annotations

import asyncio
import sys

import pytest

from chrys.foundation.events.types import (
    InvocationContextUpdate,
    SessionNew,
    SessionRestore,
    TurnStarted,
    UserInject,
    UserInterrupt,
    UserMessage,
    UserRetry,
)
from chrys.foundation.tool_kinds import set_tool_kind
from chrys.kernel import tool
from chrys.kernel.context_delivery import ContextMessages
from chrys.service.agent_middleware.reminders.hook_notices import recorded_hook_notices
from chrys.service.context.compaction.last_words import LastWordsGenerator
from chrys.service.llm.context_projection import finalize_context
from chrys.service.llm.mock import MockResponse
from chrys.service.llm.openai_responses.client import DEEPSEEK_RESPONSES, OPENAI_RESPONSES
from chrys.service.profiles.agents.schema import CompactionConfig
from chrys.service.profiles.models.schema import ModelProfile
from tests.service.context.compaction._last_words_helpers import long_structured_note
from tests.support.event_capture import capture_events
from tests.support.extensions import install_file_extension
from tests.support.pipeline_helpers import error_on_nth, install_tools, wait_for_idle
from tests.support.waiting import ENGINE_TURN_TIMEOUT


def _install_identity_probe(monkeypatch):
    install_file_extension(
        monkeypatch,
        "identity_probe",
        """from chrys.extensions import Extension
extension=Extension()
sources=[]
@extension.before_model
async def record(request):
    sources.extend(m.source for m in request.messages if m.text=="keep timezone")
""",
    )


@pytest.mark.parametrize("restore", [False, True])
async def test_interrupted_retry_keeps_guidance_source(make_pipeline_ctx, monkeypatch, restore):
    _install_identity_probe(monkeypatch)
    ctx = await make_pipeline_ctx([MockResponse(text="ok"), MockResponse(text="done")], extensions=["identity_probe"])
    await ctx.send_message("warm up")
    error_on_nth(ctx, 1)
    await ctx.send_message("original task")

    async def interrupt_guidance(event):
        if event.opening_item_id:
            await ctx.bus.publish(UserInterrupt(), raise_handler_errors=True)

    await ctx.bus.subscribe(TurnStarted, interrupt_guidance)
    await ctx.bus.publish(UserRetry(text="keep timezone"), raise_handler_errors=True)
    await wait_for_idle(ctx)
    assert not sys.modules["_chrys_extension_identity_probe"].sources
    if restore:
        await ctx.bus.publish(SessionNew(), raise_handler_errors=True)
        await ctx.engine.on_session_restore(SessionRestore(session_id=ctx.session_id, require_leave_confirmation=False))
    await ctx.bus.publish(UserRetry(), raise_handler_errors=True)
    await wait_for_idle(ctx)
    assert sys.modules["_chrys_extension_identity_probe"].sources == ["human_user"]


async def _stop_before_encoding(ctx, monkeypatch):
    started = asyncio.Event()

    async def pause(*args, **kwargs):
        started.set()
        await asyncio.Event().wait()

    with monkeypatch.context() as mp:
        mp.setattr(ctx.mock_client, "_prepare_messages_for_model_call", pause)
        await ctx.bus.publish(UserMessage(text="abandon"), raise_handler_errors=True)
        await asyncio.wait_for(started.wait(), ENGINE_TURN_TIMEOUT)
        await ctx.send_interrupt()
        await wait_for_idle(ctx)


@pytest.mark.parametrize("restore", [False, True])
@pytest.mark.parametrize("stop", [False, True])
async def test_unanswered_input_withdraws_hook_seen_before_encoding(make_pipeline_ctx, monkeypatch, restore, stop):
    install_file_extension(
        monkeypatch,
        "notice_probe",
        """from chrys.extensions import Extension
extension = Extension()
shown, removed = [], []
@extension.before_model
async def observe(request):
    shown.extend(n.notice_id for n in request.visible_context.hook_notices)
@extension.on_history_change
async def change(event):
    removed.extend(n.notice_id for n in event.removed_hook_notices)
""",
    )
    ctx = await make_pipeline_ctx([MockResponse(text="ok"), MockResponse(text="done")], extensions=["notice_probe"])
    await ctx.send_message("baseline")
    ctx.engine.current.loaded.reminder_middleware.queue_hook_reminders(["cancelled requirement"], for_next_turn=True)
    if stop:
        await _stop_before_encoding(ctx, monkeypatch)
    else:
        error_on_nth(ctx, 1)
        await ctx.send_message("abandon")
    probe = sys.modules["_chrys_extension_notice_probe"]
    [notice] = probe.shown
    assert not probe.removed
    stored = await ctx.store.load_session(ctx.session_id)
    assert not recorded_hook_notices(stored["messages"])
    if restore:
        await ctx.bus.publish(SessionNew(), raise_handler_errors=True)
        await ctx.engine.on_session_restore(SessionRestore(session_id=ctx.session_id, require_leave_confirmation=False))
    await ctx.send_message("replacement")
    assert sys.modules["_chrys_extension_notice_probe"].removed == [notice]


@pytest.mark.parametrize("restore", [False, True])
@pytest.mark.parametrize("guidance", ["", "use UTC"])
async def test_retry_reconciles_observed_hook_before_restored_plugin_runs(
    make_pipeline_ctx, monkeypatch, restore, guidance
):
    install_file_extension(
        monkeypatch,
        "tracked_hook",
        """from chrys.extensions import ContextUpdate, Extension, withdraw
extension = Extension()
seen, removed = [], []
class Tracker:
    def __init__(self, snapshot):
        self.notices = set(snapshot.decode().split()) if snapshot else set()
    def snapshot(self):
        return " ".join(self.notices).encode()
    async def aclose(self):
        pass
@extension.runtime
async def open_tracker(ctx):
    return Tracker(ctx.snapshot)
@extension.before_model
async def observe(request):
    ids = tuple(n.notice_id for n in request.visible_context.hook_notices)
    seen.append(ids)
    active = request.context.runtime.notices
    active.update(ids)
    return ContextUpdate("hint", "notice still active") if active else withdraw("hint")
@extension.on_history_change
async def change(event):
    if event.reset:
        event.context.runtime.notices.clear()
    for notice in event.removed_hook_notices:
        event.context.runtime.notices.remove(notice.notice_id)
        removed.append(notice.notice_id)
""",
    )
    ctx = await make_pipeline_ctx([MockResponse(text="ok"), MockResponse(text="done")], extensions=["tracked_hook"])
    ctx.engine.current.loaded.reminder_middleware.queue_hook_reminders(["pending hook"], for_next_turn=True)
    await _stop_before_encoding(ctx, monkeypatch)
    probe = sys.modules["_chrys_extension_tracked_hook"]
    [(notice,)] = probe.seen
    if restore:
        await ctx.bus.publish(SessionNew(), raise_handler_errors=True)
        await ctx.engine.on_session_restore(SessionRestore(session_id=ctx.session_id, require_leave_confirmation=False))
    await ctx.bus.publish(UserRetry(text=guidance), raise_handler_errors=True)
    await wait_for_idle(ctx)
    await ctx.send_message("unrelated")
    assert probe.removed == ([notice] if restore else [])
    assert probe.seen[1:] == ([(), ()] if restore else [(notice,), (notice,)])
    assert len(ctx.mock_client.call_history) == 2
    for messages, _ in ctx.mock_client.call_history:
        text = " ".join(m.text or "" for m in messages)
        assert ("pending hook" in text) == (not restore)
        assert ("notice still active" in text) == (not restore)


async def test_consumed_input_keeps_source_after_persistence_and_restore(make_pipeline_ctx, monkeypatch):
    _install_identity_probe(monkeypatch)
    started, release = asyncio.Event(), asyncio.Event()

    @tool(name="pause_local", description="Pause local step")
    async def pause_local() -> str:
        started.set()
        await release.wait()
        return "local-ok"

    ctx = await make_pipeline_ctx(
        [
            MockResponse(tool_calls=[("pause_local", "p1", {})]),
            MockResponse(text="steered"),
            MockResponse(text="second"),
            MockResponse(text="restored"),
        ],
        tools=[pause_local],
        extensions=["identity_probe"],
    )
    await ctx.bus.publish(UserMessage(text="check config"))
    try:
        await asyncio.wait_for(started.wait(), ENGINE_TURN_TIMEOUT)
        await ctx.bus.publish(UserInject(text="keep timezone"))
    finally:
        release.set()
    await wait_for_idle(ctx)
    await ctx.send_message("example")
    module = sys.modules["_chrys_extension_identity_probe"]
    assert module.sources == ["human_user", "human_user"]
    module.sources.clear()
    await ctx.bus.publish(SessionNew(), raise_handler_errors=True)
    await ctx.engine.on_session_restore(SessionRestore(session_id=ctx.session_id, require_leave_confirmation=False))
    install_tools(monkeypatch, [pause_local])
    await ctx.send_message("continue")
    assert sys.modules["_chrys_extension_identity_probe"].sources == ["human_user"]


def _encode(messages, options):
    import copy

    from chrys.service.llm.anthropic_messages.client import _context_item as ar
    from chrys.service.llm.anthropic_messages.request import build_request as anthropic
    from chrys.service.llm.chat_completions.client import OPENAI
    from chrys.service.llm.chat_completions.client import _context_item as cr
    from chrys.service.llm.chat_completions.request import build_request as chat
    from chrys.service.llm.openai_responses.client import _context_item as rr
    from chrys.service.llm.openai_responses.request import build_request as responses

    if isinstance(messages, ContextMessages):
        messages = copy.copy(messages)
        messages.observer = lambda *args: None
    r = responses(messages, options, variant=OPENAI_RESPONSES, model="model")
    ds = responses(messages, options, variant=DEEPSEEK_RESPONSES, model="model")
    c = chat(messages, options, variant=OPENAI, model="model")
    a = anthropic(
        messages, options, {}, model="model", base_url="https://api.anthropic.com", default_headers={}
    ).request
    result = {}
    for name, builder, body, field in [
        ("responses", rr, r, "input"),
        ("deepseek_responses", rr, ds, "input"),
        ("cc", cr, c, "messages"),
        ("anthropic", ar, a, "messages"),
    ]:
        if isinstance(messages, ContextMessages):
            finalize_context(body, messages, lambda r: None, builder, field=field)
        result[name] = body[field]
    return result


@pytest.mark.parametrize("mode", ["inject", "retry", "restore"])
async def test_mid_turn_guidance_preserves_the_accepted_tool_prefix(make_pipeline_ctx, mode):
    @tool(name="collect_data", description="Collect one result")
    async def collect_data(step: int) -> str:
        if step == 2 and mode == "inject":
            await ctx.bus.publish(UserInject(text="keep timezone"), raise_handler_errors=True)
        return f"result {step}"

    ctx = await make_pipeline_ctx(
        [
            MockResponse(tool_calls=[("collect_data", "c1", {"step": 1})]),
            MockResponse(tool_calls=[("collect_data", "c2", {"step": 2})]),
            MockResponse(text="done"),
        ],
        tools=[collect_data],
    )
    if mode != "inject":
        error_on_nth(ctx, 3)
    await ctx.send_message("start")
    accepted = _encode(*ctx.mock_client.call_history[1])
    if mode == "restore":
        await ctx.bus.publish(SessionNew(), raise_handler_errors=True)
        await ctx.engine.on_session_restore(SessionRestore(session_id=ctx.session_id, require_leave_confirmation=False))
    if mode != "inject":
        await ctx.bus.publish(UserRetry(text="keep timezone"), raise_handler_errors=True)
        await wait_for_idle(ctx)
    continued = _encode(*ctx.mock_client.call_history[-1])
    for codec, prefix in accepted.items():
        assert "result 1" in str(prefix)
        assert "keep timezone" in str(continued[codec][-1])
        assert continued[codec][: len(prefix)] == prefix, codec


@pytest.mark.parametrize("stream", [True, False])
async def test_last_words_reuses_prior_context_slots_without_second_delivery(
    make_pipeline_ctx, monkeypatch, tmp_path, stream
):
    install_file_extension(
        monkeypatch,
        "fixed_probe",
        """from chrys.extensions import Extension, ContextUpdate
extension=Extension()
@extension.before_model
async def basic(request):
    if any(m.results for m in request.messages):
        return ContextUpdate("constant","[Stable note] Test without tracking.")
""",
    )

    @tool(name="lookup", description="reference material")
    def lookup() -> str:
        return "Guide to review a parser."

    @tool(name="read_local", description="read source files")
    def read_local(part: int) -> str:
        return f"file={part}\n" + "code " * 2300

    set_tool_kind(lookup, "skill")
    set_tool_kind(read_local, "filesystem.read")
    calls = [MockResponse(tool_calls=[("lookup", "start", {})])]
    calls.extend(MockResponse(tool_calls=[("read_local", f"c{i}", {"part": i})]) for i in range(6))
    calls.append(MockResponse(text="finished"))
    ctx = await make_pipeline_ctx(
        calls,
        tools=[lookup, read_local],
        extensions=["fixed_probe"],
        stream=stream,
        compaction=CompactionConfig(enabled=True),
        max_context_tokens=48000,
    )
    hook = "[LAST_WORDS] keep this hook"
    ctx.engine.current.loaded.reminder_middleware.queue_hook_reminders([hook], for_next_turn=True)
    strategy = ctx.engine.current.loaded.bindings._compaction_strategy

    gen = LastWordsGenerator(
        profile=ModelProfile(id="mock", name="mock", model_id="mock", max_context_tokens=48000, max_output_tokens=1200),
        template="",
        max_output_tokens=1200,
        log_dir=tmp_path,
    )
    strategy.set_last_words_generator(gen)
    cli = ctx.mock_client
    original = cli._inner_get_response

    requests = []
    updates = await capture_events(ctx.bus, InvocationContextUpdate)

    def capture(*, messages, stream, options, **kwargs):
        side = bool(kwargs.get("_chrys_request_role"))
        if side:
            cli._responses.insert(cli._call_index, MockResponse(text=long_structured_note()))
        requests.append((side, _encode(messages, options)))
        return original(messages=messages, stream=stream, options=options, **kwargs)

    cli._inner_get_response = capture
    try:
        await ctx.send_message("summarize the parser")
    finally:
        cli._inner_get_response = original
        await gen.aclose()
    index = next(i for i, (side, _) in enumerate(requests) if side)
    assert index > 0
    assert len(updates) == 1
    for codec, main in requests[index - 1][1].items():
        extended = requests[index][1][codec]
        assert "[Stable note]" in str(main[:-2])
        assert extended[: len(main)] == main
        assert "<current_task_request>" in str(extended[-1])
        for offset in (1, 2):
            assert str(requests[index + offset][1][codec]).count(hook) == 1, codec

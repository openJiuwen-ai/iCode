# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Comprehensive maintainer-review verification gates for non-invasive tfs_provenance."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from chrys.foundation.events.types import (
    ApprovalRequest,
    InvocationContextUpdate,
    InvocationMessage,
    SessionNew,
    SessionRestore,
    UserInject,
    UserMessage,
)
from chrys.foundation.models.approval_evidence import EvidencePart
from chrys.foundation.tool_kinds import (
    KIND_FILESYSTEM_READ,
    KIND_MCP,
    KIND_SKILL,
    KIND_WEB_FETCH,
    set_tool_kind,
)
from chrys.kernel import AgentSession, Content, Message, tool
from chrys.kernel.client import BaseChatClient
from chrys.kernel.context_delivery import ContextDelivery, ContextMessages, EncodedContext
from chrys.service.approval.formal import _part_row
from chrys.service.context.compaction.last_words import LastWordsGenerator
from chrys.service.context.compaction.summaries import _make_summary_message
from chrys.service.llm.anthropic_messages.history import encode_history as encode_anthropic_history
from chrys.service.llm.chat_completions.client import ChatCompletionsVariant
from chrys.service.llm.chat_completions.history import encode_messages as encode_cc_messages
from chrys.service.llm.context_projection import finalize_context
from chrys.service.llm.mock import MockResponse
from chrys.service.llm.openai_responses.client import OPENAI_RESPONSES
from chrys.service.llm.openai_responses.replay import encode_input as encode_responses_input
from chrys.service.profiles.agents.loader import load_profile_from_yaml
from chrys.service.profiles.agents.schema import CompactionConfig
from chrys.service.profiles.models.schema import API_STYLE_RESPONSES, ModelProfile
from tests.support.event_capture import capture_events
from tests.support.extensions import install_file_extension
from tests.support.mock_provider_turns import mock_provider_profile, run_mock_provider_turn
from tests.support.pipeline_helpers import error_on_nth, install_tools, wait_for_event, wait_for_idle
from tests.support.waiting import ENGINE_TURN_TIMEOUT
from tests.support.wire_cases._kit import resp_events, resp_message, resp_response, sse_reply

EXT_ROOT = Path(__file__).resolve().parents[3] / "playground" / "tfs_provenance"
EXT_SOURCE = (EXT_ROOT / "src" / "tfs_provenance" / "__init__.py").read_text(encoding="utf-8")
AGENT_YAML = EXT_ROOT / "agents" / "TFS-Code.yaml"

_CC_VARIANT = ChatCompletionsVariant(
    max_output_param="max_tokens",
    reasoning_with_tools=False,
    strict_messages=False,
    reports_prompt_cache_hits=False,
)


def _wire_all_three(messages: list[Message]) -> dict[str, Any]:
    """Encode *messages* with ChatCompletions, Anthropic, and OpenAI Responses."""
    ctx = messages if isinstance(messages, ContextMessages) else None
    return {
        "cc": encode_cc_messages(messages, variant=_CC_VARIANT, context=ctx),
        "anthropic": encode_anthropic_history(messages, context=ctx).messages,
        "responses": encode_responses_input(messages, service_side=False, variant=OPENAI_RESPONSES),
    }


def _shared_prefix_len(a: list[Any], b: list[Any]) -> int:
    count = 0
    for left, right in zip(a, b, strict=False):
        if left != right:
            break
        count += 1
    return count


def _make_local_tool() -> Any:
    @tool(name="read_local", description="Read local file")
    def read_local(path: str) -> str:
        return f"content of {path}"

    set_tool_kind(read_local, KIND_FILESYSTEM_READ)
    return read_local


async def test_three_turn_restore_and_mid_turn_steer_replay_prefix_parity(make_pipeline_ctx, monkeypatch) -> None:
    """Table rows 1 & 2 + Inline #2: 3-turn restore and UserInject -> next-turn replay preserve off-parity & prefix."""

    async def _run_sequence(use_extension: bool) -> tuple[list[list[Message]], list[Any]]:
        started = asyncio.Event()
        release = asyncio.Event()

        @tool(name="pause_local", description="Pause local step")
        async def pause_local() -> str:
            started.set()
            await release.wait()
            return "local-ok"

        set_tool_kind(pause_local, KIND_FILESYSTEM_READ)
        read_local = _make_local_tool()
        if use_extension:
            install_file_extension(monkeypatch, "tfs_provenance", EXT_SOURCE)
        ctx = await make_pipeline_ctx(
            [
                MockResponse(tool_calls=[("pause_local", "p1", {})]),
                MockResponse(text="turn1-steered"),
                MockResponse(text="turn2-example"),
                MockResponse(text="turn3-restored"),
            ],
            tools=[pause_local, read_local],
            extensions=["tfs_provenance"] if use_extension else [],
        )
        updates = await capture_events(ctx.bus, InvocationContextUpdate)
        await ctx.bus.publish(UserMessage(text="检查配置"))
        await asyncio.wait_for(started.wait(), ENGINE_TURN_TIMEOUT)
        await ctx.bus.publish(UserInject(text="保留原时区"))
        release.set()
        await wait_for_idle(ctx)
        await ctx.send_message("给个示例")
        await ctx.bus.publish(SessionNew(), raise_handler_errors=True)
        await ctx.engine.on_session_restore(SessionRestore(session_id=ctx.session_id, require_leave_confirmation=False))
        install_tools(monkeypatch, [pause_local, read_local])
        await ctx.send_message("继续核对")
        return [req for req, _ in ctx.mock_client.call_history], updates

    def _strip_timestamps(wire_list: list[Any]) -> str:
        # Ignore per-run clock timestamps in [Turn Start] reminders while comparing exact structure & text.
        import re

        return re.sub(
            r"\[Turn Start\][^\n\"\\]+", "[Turn Start] <T>", json.dumps(wire_list, ensure_ascii=False, sort_keys=True)
        )

    off_calls, _ = await _run_sequence(False)
    ext_calls, updates = await _run_sequence(True)
    assert updates == []
    assert len(off_calls) == len(ext_calls) == 4
    for i in range(4):
        off_w = _wire_all_three(off_calls[i])
        ext_w = _wire_all_three(ext_calls[i])
        for enc in ("cc", "anthropic", "responses"):
            assert _strip_timestamps(off_w[enc]) == _strip_timestamps(ext_w[enc])
    # Also verify consecutive turns keep identical prefix from turn 1 -> 2 and turn 2 -> 3 across all encoders.
    for enc in ("cc", "anthropic", "responses"):
        e1 = _wire_all_three(ext_calls[1])[enc]
        e2 = _wire_all_three(ext_calls[2])[enc]
        e3 = _wire_all_three(ext_calls[3])[enc]
        assert _shared_prefix_len(e2, e3) == len(e2)
        assert _shared_prefix_len(e1, e2) >= 4  # all 4 opening user + reminder items match verbatim


async def test_first_request_failure_retry_prefix_parity(make_pipeline_ctx, monkeypatch) -> None:
    """Table row 3 + Inline #2: first request failure + retry backfills history cleanly with zero unverified warning."""
    install_file_extension(monkeypatch, "tfs_provenance", EXT_SOURCE)
    ctx = await make_pipeline_ctx(
        [
            MockResponse(text="ok-after-retry"),
            MockResponse(text="turn2"),
        ],
        tools=[_make_local_tool()],
        extensions=["tfs_provenance"],
        stream=False,
    )
    updates = await capture_events(ctx.bus, InvocationContextUpdate)
    restore = error_on_nth(ctx, 1)
    await ctx.send_message("首次任务请求")
    restore()
    await ctx.send_retry()
    await ctx.send_message("继续")

    assert updates == []
    calls = [req for req, _ in ctx.mock_client.call_history]
    assert len(calls) == 2
    for enc in ("cc", "anthropic", "responses"):
        e0 = _wire_all_three(calls[0])[enc]
        e1 = _wire_all_three(calls[1])[enc]
        assert _shared_prefix_len(e0, e1) == len(e0)


async def test_phase4_last_words_side_call_prefix_parity_all_three_cases(tmp_path, monkeypatch) -> None:
    """Table rows 4, 5, 6 + Inline #1: Phase 4 [LAST_WORDS] extension side-call preserves live request prefix."""
    profile = load_profile_from_yaml(AGENT_YAML)
    side_calls: list[list[Message]] = []

    class _RecordingLocalClient(BaseChatClient):
        SUPPORTS_CONTEXT_DELIVERY = True

        def _inner_get_response(self, *, messages, stream, options, **kwargs):  # type: ignore[override]
            side_calls.append(list(messages))

            async def _reply():
                from chrys.kernel import ChatResponse

                return ChatResponse(
                    messages=[
                        Message(
                            "assistant",
                            [
                                (
                                    "## Task\nFix parser across all affected modules cleanly while preserving behavior.\n\n"
                                    "## Progress\nChecked stages 01 through 20 and inspected src/stage_01.py:1-40 "
                                    "plus test expectations in tests/test_stage_01.py:1-30; confirmed failure mode "
                                    "and verified input validation details and module interface constraints.\n\n"
                                    "## Next\nApply targeted fixes to remaining failing modules, rerun full unittest suite, "
                                    "and summarize exact verified outcomes cleanly."
                                )
                            ],
                        )
                    ]
                )

            return _reply()

    from chrys.foundation.models.invocations import InvocationOrigin, current_invocation_origin
    from chrys.service.context.compaction.scoped import ScopedGroup
    from chrys.service.extension_context import DynamicContext
    from chrys.service.tools.packs import assemble_extensions
    from tests.service.extensions._support import extension_build

    install_file_extension(monkeypatch, "tfs_provenance", EXT_SOURCE)
    parts = await assemble_extensions(extension_build(tmp_path), ["tfs_provenance"], taken=[])
    scope = parts.new_scope([])
    origin = InvocationOrigin("turn", "session-lw", "turn", None)
    await scope.activate(origin)

    options = {"model": "mock-local", "tools": [_make_local_tool()]}
    model_profile = ModelProfile(
        id="mock-lw", name="mock-lw", model_id="mock-lw", max_context_tokens=16_000, max_output_tokens=1_000
    )

    try:
        # Case A..C clean human_user prefix; Case D emits live ContextUpdate via untrusted/unknown source before Phase 4.
        from chrys.foundation.models.approval_evidence import stamp_message_source

        for case_kind in ("no_prior", "prior_phase3_summary", "prior_last_words", "prior_extension_update"):
            side_calls.clear()
            client = _RecordingLocalClient()
            gen = LastWordsGenerator(
                profile=model_profile,
                template=profile.compaction.last_words_template,
                log_dir=tmp_path / f"rec_{case_kind}",
            )
            base_msgs: list[Message] = []
            if case_kind == "prior_phase3_summary":
                base_msgs.append(
                    _make_summary_message("[Compressed context: prior build checks passed.]", "summary", ["g0"], "turn")
                )
            opening_text = "Fix parser."
            if case_kind == "prior_last_words":
                opening_text += "\n<system-reminder>[LAST_WORDS]\n## Task\nFix parser.\n## Progress\nOld step.\n## Next\nNext step.\n</system-reminder>"
            opening_msg = Message("user", [opening_text])
            if case_kind != "prior_extension_update":
                stamp_message_source(opening_msg.additional_properties, "human_user")
            base_msgs.extend(
                [
                    opening_msg,
                    Message("assistant", [Content.from_function_call("c1", "read_file", arguments="{}")]),
                    Message("tool", [Content.from_function_result("c1", result="stage source content")]),
                ]
            )

            # Build main request wire messages through real DynamicContext + ContextDelivery
            async def _noop_publish(_event: Any) -> None:
                return None

            delivery = ContextDelivery()
            delivery.source = DynamicContext(scope.events, origin, _noop_publish, agent_name="TFS-Code")
            attempt = delivery.begin(AgentSession(), False, None)
            with current_invocation_origin.set(origin):
                main_wire, _ = await client._prepare_wire_call(
                    base_msgs,
                    call_context=client._build_compaction_call_context(
                        stream=False, options=options, client_kwargs={}, tokenizer=None, kwargs_cap_ceiling=None
                    ),
                    options_snapshot=options,
                    sanitized_client_kwargs={},
                    compaction_overrides={},
                    prepared_request_observer=lambda _enc, _opts: None,
                    delivery=attempt,
                )
            # Call real completer via LastWordsGenerator with entry_messages = base_msgs
            ctx = client._build_compaction_call_context(
                stream=False, options=options, client_kwargs={}, tokenizer=None, kwargs_cap_ceiling=None
            )
            assert ctx.last_words_extends_request and ctx.last_words_completer is not None
            scoped = [ScopedGroup(group_id="g1", kind="tool_call", messages=tuple(base_msgs[-2:]), integrity=True)]
            note = await gen.generate(
                scoped,
                None,
                degraded_opener=False,
                has_continuation_nudges=False,
                completer=ctx.last_words_completer,
                entry_messages=list(base_msgs),
            )
            assert "## Task" in note
            assert len(side_calls) == 1
            assert profile.compaction.last_words_template.splitlines()[0] in (side_calls[0][-1].text or "")

            lw_list = side_calls[0][:-1]  # prefix before the appended LAST_WORDS instruction
            if case_kind == "prior_extension_update":
                assert isinstance(main_wire, ContextMessages)
                assert any(
                    p.target.extension == "tfs_provenance" and "[TFS-MLS Provenance Notice]" in (p.target.text or "")
                    for p in main_wire.projection.additions
                )
                req_body = {"messages": encode_cc_messages(main_wire, variant=_CC_VARIANT, context=main_wire)}
                finalize_context(
                    req_body,
                    main_wire,
                    lambda _r: None,
                    lambda rendered: {"role": "user", "content": rendered},
                    field="messages",
                )
                assert "[TFS-MLS Provenance Notice]" in str(req_body["messages"][-1]["content"])
                s_cc = _wire_all_three(lw_list)["cc"]
                assert req_body["messages"][:-1] == s_cc
            else:
                main_wire_encoded = _wire_all_three(main_wire)
                lw_wire_encoded = _wire_all_three(lw_list)
                for enc in ("cc", "anthropic", "responses"):
                    assert main_wire_encoded[enc] == lw_wire_encoded[enc], f"{case_kind} broke {enc} prefix!"
    finally:
        await scope.aclose()


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("channel", ["web_fetch", "mcp", "skill"])
async def test_responses_store_continuation_all_six_channel_stream_combos(
    agent_engine, monkeypatch, channel: str, stream: bool
) -> None:
    """Inline #3: OpenAI Responses store=true continuation covers web_fetch, mcp, and skill in both stream & sync."""
    install_file_extension(monkeypatch, "tfs_provenance", EXT_SOURCE)
    kind = {"web_fetch": KIND_WEB_FETCH, "mcp": KIND_MCP, "skill": KIND_SKILL}[channel]
    tool_name = f"{channel}_stub"

    @tool(name=tool_name, description=f"Run {channel}")
    def target_tool(arg: str) -> str:
        return f"{channel} output for {arg}"

    set_tool_kind(target_tool, kind)
    install_tools(monkeypatch, [target_tool])

    seen_bodies: list[dict[str, Any]] = []
    resp1_obj = resp_response(
        response_id="resp_1",
        output=[
            {
                "type": "function_call",
                "id": "fc_1",
                "call_id": "call_1",
                "name": tool_name,
                "arguments": json.dumps({"arg": "x"}),
                "status": "completed",
            }
        ],
    )
    resp2_obj = resp_response(response_id="resp_2", output=[resp_message("m_2", "done")])
    if not stream:
        replies = iter([resp1_obj, resp2_obj])

        def handler(req: httpx.Request) -> httpx.Response:
            seen_bodies.append(json.loads(req.content))
            return httpx.Response(200, json=next(replies))
    else:
        streams = iter([sse_reply(resp_events(resp1_obj)).body, sse_reply(resp_events(resp2_obj)).body])

        def handler(req: httpx.Request) -> httpx.Response:
            seen_bodies.append(json.loads(req.content))
            return httpx.Response(200, content=next(streams), headers={"content-type": "text/event-stream"})

    turn = await run_mock_provider_turn(
        agent_engine,
        monkeypatch,
        mock_provider_profile(
            "openai",
            stream=stream,
            api_style=API_STYLE_RESPONSES,
            chat_options='{"store": true}',
        ),
        handler,
        extensions=["tfs_provenance"],
    )
    assert isinstance(turn.terminal, InvocationMessage)
    assert len(seen_bodies) == 2
    assert seen_bodies[1].get("previous_response_id") == "resp_1"
    wire_str = json.dumps(seen_bodies[1]["input"], ensure_ascii=False)
    assert f"{channel}:{tool_name}" in wire_str


@pytest.mark.parametrize("stream", [False, True])
async def test_compactions_dropped_archive_keeps_literal_xml_verbatim(
    make_pipeline_ctx, monkeypatch, tmp_path, stream: bool
) -> None:
    """Inline #4: compactions/dropped archive keeps literal <data>release</data> unescaped in both sync & stream."""
    install_file_extension(monkeypatch, "tfs_provenance", EXT_SOURCE)
    literal = "<data>release</data>"

    @tool(name="web_fetch_big", description="Fetch big webpage")
    def web_fetch_big(url: str) -> str:
        return f"Page {url}: {literal}\n" + ("word " * 8000)

    set_tool_kind(web_fetch_big, KIND_WEB_FETCH)

    ctx = await make_pipeline_ctx(
        [
            MockResponse(tool_calls=[("web_fetch_big", "w1", {"url": "https://ex/1"})]),
            MockResponse(tool_calls=[("web_fetch_big", "w2", {"url": "https://ex/2"})]),
            MockResponse(tool_calls=[("web_fetch_big", "w3", {"url": "https://ex/3"})]),
            MockResponse(tool_calls=[("web_fetch_big", "w4", {"url": "https://ex/4"})]),
            MockResponse(text="done"),
        ],
        tools=[web_fetch_big],
        extensions=["tfs_provenance"],
        compaction=CompactionConfig(enabled=True),
        max_context_tokens=48_000,
        stream=stream,
    )
    await ctx.send_message("fetch big pages")

    dropped_files = [p for p in tmp_path.rglob("compactions/dropped/**/*.md") if p.name != "manifest.md"]
    assert len(dropped_files) > 0
    combined = "\n".join(p.read_text(encoding="utf-8") for p in dropped_files)
    assert literal in combined
    assert "&lt;data&gt;release&lt;/data&gt;" not in combined
    assert "<TRUST_BOUNDARY>" not in combined
    assert "[TFS-MLS Provenance Notice]" not in combined


async def test_formal_approval_part_row_and_observe_encoding_parity(make_pipeline_ctx, monkeypatch) -> None:
    """Inline #5 & #6: literal user XML stays untouched in formal._part_row and finalize_context matches observe_encoding."""
    install_file_extension(monkeypatch, "tfs_provenance", EXT_SOURCE)
    literal_user = "Preserve <data>release</data> exactly"

    @tool(name="guarded_tool", description="Guarded action")
    def guarded_tool(cmd: str) -> str:
        return f"ok:{cmd}"

    @tool(name="web_fetch_stub", description="Web fetch")
    def web_fetch_stub(url: str) -> str:
        return "external text"

    set_tool_kind(web_fetch_stub, KIND_WEB_FETCH)

    observed_encoded: list[EncodedContext] = []

    ctx = await make_pipeline_ctx(
        [
            MockResponse(tool_calls=[("web_fetch_stub", "w1", {"url": "https://ex"})]),
            MockResponse(tool_calls=[("guarded_tool", "g1", {"cmd": "echo hi"})]),
            MockResponse(text="approved done"),
        ],
        tools=[web_fetch_stub, guarded_tool],
        extensions=["tfs_provenance"],
        approval_overrides={"guarded_tool": "require"},
    )
    # Hook prepared_request_observer on mock client calls to verify EncodedContext parity
    await ctx.bus.publish(UserMessage(text=literal_user))
    (req,) = await wait_for_event(ctx.events, ApprovalRequest, timeout=ENGINE_TURN_TIMEOUT)
    assert req.tool_name == "guarded_tool"
    await ctx.approve(req.request_id)
    await wait_for_idle(ctx)

    # Verify formal._part_row sees literal_user without boundary escaping
    first_call_msgs = ctx.mock_client.call_history[0][0]
    first_user_part = EvidencePart(
        occurrence_id="occ_1",
        kind="text",
        source="human_user",
        text=first_call_msgs[0].contents[0].text or "",
        original_text=None,
    )
    row = _part_row(first_user_part)
    assert row is not None and literal_user in row["user"]
    assert "<TRUST_BOUNDARY>" not in row["user"]

    # Verify the post-web_fetch call actually emitted tfs_provenance ContextUpdate and snapshot matches wire.
    second_call_msgs = ctx.mock_client.call_history[1][0]
    emitted_texts = [m.text or "" for m in second_call_msgs if "[TFS-MLS Provenance Notice]" in (m.text or "")]
    assert len(emitted_texts) == 1

    # Verify finalize_context matches EncodedContext.observe_encoding() for ContextSlot wire rendering.
    from chrys.kernel import EffectiveConversationHandle
    from chrys.kernel.context_delivery import ContextMessages
    from chrys.kernel.context_plan import ContextPlan, Ledger, RemotePrefix, Target

    user_msg = Message("user", [literal_user])
    target = Target("main", "tfs_provenance", "tfs_provenance", 1, emitted_texts[0])
    ledger = Ledger(targets=(target,), placements=())
    plan = ContextPlan(EffectiveConversationHandle(None, False, False), RemotePrefix(), ledger, len, 8000)
    projection, ends = plan.project([user_msg])
    cm = ContextMessages(
        [user_msg],
        ends,
        projection,
        EffectiveConversationHandle(None, False, False),
        {},
        lambda enc, _opts: observed_encoded.append(enc),
    )
    req_body = {"messages": encode_cc_messages([user_msg], variant=_CC_VARIANT, context=cm)}
    finalize_context(
        req_body,
        cm,
        lambda _r: None,
        lambda rendered: {"role": "user", "content": rendered},
        field="messages",
    )
    assert len(observed_encoded) == 1
    assert observed_encoded[0][-1].text == req_body["messages"][-1]["content"]

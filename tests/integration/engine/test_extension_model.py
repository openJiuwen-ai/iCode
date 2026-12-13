# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Auxiliary inference on the active transport through the public extension SDK."""

from __future__ import annotations

import json
import sys

import httpx
import pytest

from chrys.extensions import ModelError, ModelMessage
from chrys.foundation.events.types import InvocationMessage
from chrys.service.llm.mock import MockResponse
from tests.support.extensions import install_file_extension
from tests.support.mock_provider_turns import mock_provider_profile, run_mock_provider_turn
from tests.support.wire_cases._kit import anth_text, cc_text, resp_message, resp_replies, resp_response

_SOURCE = """from chrys.extensions import Extension, ModelError, ModelMessage, ToolContext
extension = Extension()
answers = []
models = []
results = []

@extension.tool(requires_approval=False)
async def summarize(ctx:ToolContext) -> str:
    models.append(ctx.model)
    try:
        result = await ctx.model.complete([ModelMessage("user","digest")],max_output_tokens=128)
    except ModelError:
        return "unavailable"
    results.append(result)
    return "recorded"

@extension.after_model
async def track(reply):
    answers.append(reply.text)
"""
_USAGE = {"input_token_count": 10, "output_token_count": 3, "total_token_count": 13}


def _module():
    return sys.modules["_chrys_extension_digest"]


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("rejected", [False, True])
async def test_only_main_replies_are_observed_but_all_spend_is_counted(
    make_pipeline_ctx, monkeypatch, stream, rejected
):
    install_file_extension(monkeypatch, "digest", _SOURCE)
    ctx = await make_pipeline_ctx(
        [
            MockResponse(tool_calls=[("summarize", "c1", {})], usage_details=_USAGE),
            MockResponse(
                text="internal answer", tool_calls=[("summarize", "c2", {})] if rejected else [], usage_details=_USAGE
            ),
            MockResponse(text="final", usage_details=_USAGE),
        ],
        extensions=["digest"],
        stream=stream,
    )
    await ctx.send_message("run")
    module = _module()
    assert module.answers == ["", "final"]
    (model,) = module.models
    assert model.info.model_id == "mock"
    assert len(module.results) == int(not rejected)
    if not rejected:
        assert module.results[0].text == "internal answer" and module.results[0].usage.total_tokens == 13
    with pytest.raises(ModelError):
        await model.complete([ModelMessage("user", "stale")])
    assert ctx.mock_client.call_count == 3
    state = await ctx.store.load_session(ctx.session_id)
    assert state["extension_usage"] == {"digest:turn.tool": {"input": 10, "output": 3, "total": 13, "calls": 1}}
    assert state["total_session_tokens"] == 39
    assert "internal answer" not in str(state["messages"])


_PREPARE = """from chrys.extensions import Extension,ModelMessage
extension=Extension()
answers=[]
@extension.before_model
async def prepare(request):
    result=await request.context.model.complete([ModelMessage("user","own request")],max_output_tokens=256)
    answers.append((request.context.model.info.model_id,result.text))
"""


_ENCRYPTED = "reasoning.encrypted_content"
_LOGPROBS = "message.output_text.logprobs"


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize(
    ("options", "main_include", "side_include"),
    [
        ({"include": []}, None, None),
        ({"extra_body": {"include": []}}, [], None),
        ({}, [_ENCRYPTED], [_ENCRYPTED]),
        ({"include": [_LOGPROBS]}, [_LOGPROBS, _ENCRYPTED], [_ENCRYPTED]),
        ({"extra_body": {"include": [_LOGPROBS]}}, [_LOGPROBS], [_ENCRYPTED]),
    ],
)
async def test_responses_auxiliary_request_honors_only_include_opt_out(
    agent_engine, monkeypatch, stream, options, main_include, side_include
):
    install_file_extension(monkeypatch, "digest", _PREPARE)
    completions = [
        resp_response(response_id=f"resp_{text}", output=[resp_message(f"msg_{text}", text)])
        for text in ("side", "main")
    ]
    replies = iter(resp_replies(completions, stream=stream))

    def respond(request):
        reply = next(replies)
        return httpx.Response(reply.status, content=reply.body, headers=reply.headers)

    turn = await run_mock_provider_turn(
        agent_engine,
        monkeypatch,
        mock_provider_profile("openai", stream=stream, api_style="responses", chat_options=json.dumps(options)),
        respond,
        extensions=["digest"],
    )
    assert isinstance(turn.terminal, InvocationMessage)
    assert _module().answers == [("test-model", "side")]
    side, main = (json.loads(request.content) for request in turn.requests)
    assert main.get("include") == main_include
    assert side.get("include") == side_include
    if side_include is None:
        assert "include" not in side
    assert side["store"] is False and "tools" not in side


@pytest.mark.parametrize("provider", ["openai", "anthropic"])
async def test_transport_omits_history_tools_and_profile_overrides(agent_engine, monkeypatch, provider):
    install_file_extension(monkeypatch, "digest", _PREPARE)
    replies = iter(["side", "main"])

    def respond(request):
        text = next(replies)
        return httpx.Response(
            200, json=cc_text(text, response_id="c1") if provider == "openai" else anth_text(text, message_id="msg_1")
        )

    turn = await run_mock_provider_turn(
        agent_engine,
        monkeypatch,
        mock_provider_profile(
            provider,
            stream=False,
            chat_options=json.dumps(
                {
                    "model": "override-model",
                    "instructions": "main instruction",
                    "max_tokens": 128,
                    "extra_body": {"store": True, "thinking": {"type": "enabled", "budget_tokens": 2048}},
                    **({"web_search_options": {}} if provider == "openai" else {"mcp_servers": []}),
                }
            ),
        ),
        respond,
        extensions=["digest"],
    )
    assert isinstance(turn.terminal, InvocationMessage)
    assert _module().answers == [("override-model", "side")]
    side, main = turn.requests
    payload = json.loads(side.content)
    assert "own request" in str(payload["messages"]) and "main instruction" not in str(payload)
    assert not {"web_search_options", "mcp_servers", "thinking"}.intersection(payload)
    assert side.headers["Chrys-Request-Role"] == "extension"
    assert payload["model"] == json.loads(main.content)["model"] == "override-model"
    assert "tools" not in payload and not payload.get("store")
    assert payload.get("max_tokens", payload.get("max_completion_tokens")) == 128
    assert b"own request" not in main.content and b"hello" in main.content


async def test_brief_uses_only_sdk_across_maintenance_and_session_restore(make_pipeline_ctx, monkeypatch):
    from pathlib import Path

    from chrys.foundation.events.types import SessionNew, SessionRestore
    from tests.support import brief_extension

    source = Path(brief_extension.__file__)
    install_file_extension(monkeypatch, "digest", source.read_text())

    def call(name, key, **args):
        return MockResponse(tool_calls=[(name, key, args)])

    ctx = await make_pipeline_ctx(
        [
            call("update_compass_requirements", "r", goal="pass tests"),
            call("echo", "e", message="success"),
            call("update_compass_brief", "b"),
            MockResponse(text="suite passed"),
            call("inspect_compass_brief", "i"),
            call("review_compass_brief", "v"),
            MockResponse(text="check coverage"),
            MockResponse(text="final"),
            MockResponse(text="restored"),
        ],
        extensions=["digest"],
    )
    await ctx.send_message("run tests")
    history = ctx.mock_client.call_history
    assert len(history) == 8
    records = json.loads(history[3][0][0].text.splitlines()[-1])["records"]
    assert ["evidence", "echo", "success", "echo: success"] in records.values()
    assert "suite passed" in history[4][0][-1].text
    assert "check coverage" in history[7][0][-1].text
    state = await ctx.store.load_session(ctx.session_id)
    assert "extension_checkpoint" in state
    await ctx.bus.publish(SessionNew(), raise_handler_errors=True)
    await ctx.engine.on_session_restore(SessionRestore(session_id=ctx.session_id, require_leave_confirmation=False))
    await ctx.send_message("continue")
    assert len(history) == 9
    current = [m for m in history[-1][0] if m.additional_properties.get("_chrys_message_source") == "extension_context"]
    assert "check coverage" in current[-1].text
    assert len(current) == 3


@pytest.mark.parametrize("stream", [False, True])
async def test_context_and_hooks_without_runtime_get_separate_model_leases(make_pipeline_ctx, monkeypatch, stream):
    from chrys.foundation.trajectory.envelope import ActorRole
    from chrys.service.analytics.usage_report import scan_usage

    install_file_extension(
        monkeypatch,
        "digest",
        """
from chrys.extensions import Extension, ModelMessage
extension=Extension()
calls=[]

async def run(ctx, source):
    answer=await ctx.model.complete([ModelMessage("user",source)])
    calls.append((source,answer.text))

@extension.context
async def opening(ctx):
    await run(ctx, "context")

@extension.before_tool
async def before(call):
    await run(call.context, "before_tool")

@extension.after_tool
async def after(call,result):
    await run(call.context, "after_tool")
""",
    )
    ctx = await make_pipeline_ctx(
        [
            MockResponse(text="one", usage_details=_USAGE),
            MockResponse(tool_calls=[("echo", "c", {"message": "hello"})]),
            MockResponse(text="two", usage_details=_USAGE),
            MockResponse(text="three", usage_details=_USAGE),
            MockResponse(text="done"),
        ],
        extensions=["digest"],
        stream=stream,
    )
    await ctx.send_message("run")
    assert _module().calls == [("context", "one"), ("before_tool", "two"), ("after_tool", "three")]
    state = await ctx.store.load_session(ctx.session_id)
    assert state["extension_usage"] == {
        f"digest:turn.{name}": {"input": 10, "output": 3, "total": 13, "calls": 1} for name, _ in _module().calls
    }
    session_dir = ctx.engine.session_dir
    assert session_dir is not None
    await ctx.cleanup()
    report = scan_usage(session_dir.parent, session_cwds={}, profile_names={}, fingerprint_key=None)
    assert [call.source for call in report.calls].count(ActorRole.MAIN) == 2
    assert not any(call.source == ActorRole.COMPLETER for call in report.calls)
    assert [(c.new_input, c.output) for c in report.calls if c.source == ActorRole.EXTENSION] == [(10, 3)] * 3

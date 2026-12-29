# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""DeepSeek Responses dialect reasoning, statelessness, and wire-boundary tests."""

from __future__ import annotations

import json
import logging
from collections.abc import Iterable
from types import SimpleNamespace

import pytest
from openai import NOT_GIVEN, omit
from pydantic import BaseModel, Field, RootModel

from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.trajectory.usage import normalized_usage
from chrys.kernel import ChatResponse, Content, Message, ResponseStream
from chrys.kernel.compaction import APPENDED_INSTRUCTION_KEY
from chrys.kernel.exceptions import ChatClientInvalidRequestException
from chrys.service.llm.openai_responses import DeepSeekResponsesApiClient
from chrys.service.llm.openai_responses.client import DEEPSEEK_RESPONSES, OPENAI_RESPONSES
from chrys.service.llm.openai_responses.decode import decode_response, decode_usage
from chrys.service.llm.openai_responses.replay import encode_input
from chrys.service.llm.openai_responses.request import build_request
from chrys.service.llm.openai_responses.stream import StreamState
from tests.service.llm._responses_wire import Script, blocking, responses_client
from tests.support.wire_cases._kit import resp_message


class _FakeAsyncOpenAI:
    base_url = "https://api.deepseek.test"


_MODEL = "deepseek-test"


def _client() -> DeepSeekResponsesApiClient:
    return DeepSeekResponsesApiClient(model=_MODEL, sdk_client=_FakeAsyncOpenAI())


def _decode(response: object, options: dict[str, object]) -> ChatResponse:
    return decode_response(response, options, variant=DEEPSEEK_RESPONSES)


def _stream() -> StreamState:
    return StreamState({}, model=_MODEL, variant=DEEPSEEK_RESPONSES)


def _reasoning(
    *,
    text: str = "private",
    reasoning_id: str | None = "rs_1",
    payload: str | None = None,
    reasoning_text: bool = False,
    marker: object | None = None,
) -> Content:
    properties: dict[str, object] = {}
    if reasoning_text:
        properties["reasoning_text"] = True
    if marker is not None:
        properties["openai_reasoning_format"] = marker
    return Content.from_text_reasoning(
        id=reasoning_id,
        text=text,
        protected_data=payload,
        additional_properties=properties,
    )


def _call() -> Content:
    return Content.from_function_call(
        "call_1",
        "lookup",
        arguments="{}",
        additional_properties={"fc_id": "fc_1"},
    )


def _replay(reasoning: Content) -> list[dict[str, object]]:
    return encode_input(
        [Message("assistant", [reasoning, Content.from_text("visible"), _call()])],
        service_side=False,
        variant=DEEPSEEK_RESPONSES,
    )


def _item_types(items: list[dict[str, object]]) -> list[str]:
    return [str(item["type"]) for item in items]


@pytest.mark.parametrize("source_provider", ["openai", "anthropic"])
@pytest.mark.parametrize("family", ["search", "generic"])
def test_deepseek_cross_provider_hosted_history_degrades_to_assistant_context(
    source_provider: str,
    family: str,
    caplog: pytest.LogCaptureFixture,
) -> None:
    if family == "search":
        call = Content.from_search_tool_call(
            "foreign-1",
            tool_name="web_search",
            arguments={"query": "Chrys"},
            status="running",
            hosted_provider=source_provider,
            provider_phase="start",
        )
        result = Content.from_search_tool_result(
            "foreign-1",
            tool_name="web_search",
            result="found",
            status="completed",
            hosted_provider=source_provider,
            provider_phase="terminal",
        )
    else:
        call = Content.from_hosted_tool_call(
            "foreign-1",
            tool_name="remote_task",
            arguments={"task": "inspect"},
            status="running",
            hosted_provider=source_provider,
            provider_phase="start",
        )
        result = Content.from_hosted_tool_result(
            "foreign-1",
            tool_name="remote_task",
            result="found",
            status="completed",
            hosted_provider=source_provider,
            provider_phase="terminal",
        )

    with caplog.at_level("DEBUG", logger="chrys.service.agent_middleware.events.hosted_tools"):
        replayed = encode_input(
            [Message("assistant", [call]), Message("assistant", [result])],
            service_side=False,
            variant=DEEPSEEK_RESPONSES,
        )

    assert _item_types(replayed) == ["message"]
    assert replayed[0]["role"] == "assistant"
    summary = replayed[0]["content"][0]["text"]
    assert "[Provider-hosted tool context]" in summary
    assert "Status: completed" in summary
    assert 'Result: "found"' in summary
    assert "Degrading provider-hosted history to assistant context" in caplog.text


@pytest.mark.parametrize("marker", ["reasoning_content", "reasoning"])
def test_known_foreign_reasoning_marker_validly_drops_only_the_occurrence(
    marker: str,
    caplog: pytest.LogCaptureFixture,
) -> None:
    foreign = _reasoning(payload='{"foreign":true}', marker=marker)

    with caplog.at_level(logging.WARNING, logger="chrys.service.llm.openai_responses"):
        prepared = _replay(foreign)

    assert _item_types(prepared) == ["message", "function_call"]
    assert prepared[-1]["id"] == "fc_1"
    assert "Degraded stateless reasoning replay" not in caplog.text


def test_composite_reasoning_replays_only_its_plaintext() -> None:
    prepared = _replay(_reasoning(payload="encrypted", reasoning_text=True))

    assert _item_types(prepared) == ["reasoning", "message", "function_call"]
    assert "encrypted_content" not in prepared[0]
    assert prepared[0]["content"] == [{"type": "reasoning_text", "text": "private"}]
    assert prepared[-1]["id"] == "fc_1"


def test_encrypted_only_reasoning_is_validly_dropped() -> None:
    prepared = _replay(_reasoning(text="", payload="encrypted"))

    assert all(item["type"] != "reasoning" for item in prepared)
    assert prepared[-1]["id"] == "fc_1"


def test_plaintext_only_reasoning_replays() -> None:
    prepared = _replay(_reasoning(reasoning_text=True))

    assert any(item["type"] == "reasoning" for item in prepared)
    assert prepared[-1]["id"] == "fc_1"


def test_summary_only_reasoning_is_validly_dropped() -> None:
    prepared = _replay(_reasoning())

    assert all(item["type"] != "reasoning" for item in prepared)
    assert prepared[-1]["id"] == "fc_1"


def test_idless_foreign_protected_payload_degrades(caplog: pytest.LogCaptureFixture) -> None:
    anthropic_shaped = _reasoning(reasoning_id=None, payload="anthropic-signature")

    with caplog.at_level(logging.WARNING, logger="chrys.service.llm.openai_responses"):
        prepared = _replay(anthropic_shaped)

    assert _item_types(prepared) == ["message", "function_call"]
    assert "id" not in prepared[-1]
    assert "Degraded stateless reasoning replay" in caplog.text


def test_unrecognized_reasoning_marker_degrades() -> None:
    prepared = _replay(_reasoning(payload="payload", marker="future_reasoning_field"))

    assert _item_types(prepared) == ["message", "function_call"]
    assert "id" not in prepared[-1]


def test_payload_free_reasoning_marker_is_validly_dropped() -> None:
    prepared = _replay(_reasoning(text=""))

    assert _item_types(prepared) == ["message", "function_call"]
    assert prepared[-1]["id"] == "fc_1"


def test_base_client_keeps_synthetic_id_bearing_foreign_marker_behavior() -> None:
    reasoning = _reasoning(payload="encrypted", marker="reasoning_content")

    prepared = encode_input(
        [Message("assistant", [reasoning, _call()])],
        service_side=False,
        variant=OPENAI_RESPONSES,
    )

    assert _item_types(prepared) == ["reasoning", "function_call"]
    assert prepared[0]["encrypted_content"] == "encrypted"


def test_legacy_encrypted_content_location_obeys_plaintext_composite_policy() -> None:
    reasoning = _reasoning(reasoning_text=True)
    reasoning.additional_properties["encrypted_content"] = "legacy-encrypted"

    replayed = _replay(reasoning)

    assert _item_types(replayed) == ["reasoning", "message", "function_call"]
    assert replayed[0]["content"] == [{"type": "reasoning_text", "text": "private"}]
    assert "encrypted_content" not in replayed[0]
    assert replayed[-1]["id"] == "fc_1"


@pytest.mark.parametrize(
    "options",
    [
        {},
        {"store": True},
        {"store": False},
        {"extra_body": {"store": True}},
        {"extra_body": {"store": False}},
        {"extra_body": {"store": None}},
        {"store": True, "extra_body": {"store": False}},
        {"store": False, "extra_body": {"store": True}},
    ],
)
def test_raw_client_normalizes_every_store_spelling_to_stateless_wire(options: dict[str, object]) -> None:
    prepared = build_request([Message("user", ["hi"])], options, model=_MODEL, variant=DEEPSEEK_RESPONSES)

    if options:
        assert prepared["store"] is False
    else:
        assert "store" not in prepared
    assert "store" not in prepared.get("extra_body", {})


def test_raw_client_strips_top_level_and_nested_conversation_handles() -> None:
    prepared = build_request(
        [Message("user", ["hi"])],
        {
            "conversation_id": "conv",
            "previous_response_id": "resp",
            "conversation": {"id": "thread"},
            "extra_body": {
                "conversation_id": "nested-conv",
                "previous_response_id": "nested-resp",
                "conversation": {"id": "nested-thread"},
            },
        },
        model=_MODEL,
        variant=DEEPSEEK_RESPONSES,
    )

    assert not {
        "conversation_id",
        "previous_response_id",
        "conversation",
    }.intersection(prepared)
    assert prepared["extra_body"] == {}


def test_raw_client_suppresses_automatic_include_but_preserves_caller_include() -> None:
    automatic = build_request([Message("user", ["hi"])], {}, model=_MODEL, variant=DEEPSEEK_RESPONSES)
    explicit = build_request(
        [Message("user", ["hi"])],
        {"include": ["file_search_call.results"]},
        model=_MODEL,
        variant=DEEPSEEK_RESPONSES,
    )

    assert "include" not in automatic
    assert explicit["include"] == ["file_search_call.results"]


@pytest.mark.parametrize("key", ["continuation_token", "background"])
@pytest.mark.parametrize("nested", [False, True])
@pytest.mark.parametrize("stream", [False, True], ids=["blocking", "streaming"])
def test_stateful_execution_options_are_rejected_at_the_raw_boundary(key: str, nested: bool, stream: bool) -> None:
    value: object = {"response_id": "resp_1"} if key == "continuation_token" else True
    options = {"extra_body": {key: value}} if nested else {key: value}

    with pytest.raises(ChatClientInvalidRequestException, match=key):
        _client()._inner_get_response(messages=[Message("user", ["hi"])], options=options, stream=stream)


def _response(*, status: str, output: list[object] | None = None) -> SimpleNamespace:
    return SimpleNamespace(
        id="resp_1",
        created_at=0,
        model="deepseek-test",
        metadata={},
        output=output or [],
        usage=None,
        conversation=SimpleNamespace(id="conv_1"),
        status=status,
        incomplete_details=None,
    )


def test_blocking_parse_never_learns_conversation_or_continuation_handles() -> None:
    parsed = _decode(_response(status="in_progress"), {"store": True})

    assert parsed.conversation_id is None
    assert parsed.continuation_token is None


@pytest.mark.parametrize("event_type", ["response.created", "response.in_progress"])
def test_streaming_parse_never_learns_conversation_or_continuation_handles(event_type: str) -> None:
    update = StreamState({"store": True}, model=_MODEL, variant=DEEPSEEK_RESPONSES).update_for(
        SimpleNamespace(type=event_type, response=_response(status="in_progress"))
    )

    assert update.conversation_id is None
    assert update.continuation_token is None


def test_deepseek_cached_usage_is_extracted_for_responses() -> None:
    usage = SimpleNamespace(
        input_tokens=10,
        output_tokens=5,
        total_tokens=15,
        input_tokens_details=None,
        output_tokens_details=None,
        prompt_cache_hit_tokens=7,
        model_extra={},
    )

    details = decode_usage(usage, variant=DEEPSEEK_RESPONSES)

    assert details["deepseek.prompt_cache_hit_tokens"] == 7
    # Under the generic name too: the session totals and the trajectory read that one.
    assert normalized_usage(details)["cache_read"] == 7


def test_a_cached_count_the_provider_reported_itself_wins_over_deepseeks() -> None:
    usage = SimpleNamespace(
        input_tokens=10,
        output_tokens=5,
        total_tokens=15,
        input_tokens_details=SimpleNamespace(cached_tokens=3),
        output_tokens_details=None,
        prompt_cache_hit_tokens=7,
        model_extra={},
    )

    details = decode_usage(usage, variant=DEEPSEEK_RESPONSES)

    assert details["deepseek.prompt_cache_hit_tokens"] == 7
    assert normalized_usage(details)["cache_read"] == 3


def test_blocking_parse_persist_replay_keeps_plaintext_reasoning() -> None:
    output = [
        SimpleNamespace(
            type="reasoning",
            id="rs_1",
            content=[SimpleNamespace(text="private")],
            summary=[],
            encrypted_content=None,
        ),
        SimpleNamespace(type="message", content=[SimpleNamespace(type="output_text", text="working", annotations=[])]),
        SimpleNamespace(
            type="function_call",
            id="fc_1",
            call_id="call_1",
            name="lookup",
            arguments="{}",
            status="completed",
        ),
    ]
    parsed = _decode(_response(status="completed", output=output), {})
    restored = ChatResponse.from_dict(parsed.to_dict())

    replayed = encode_input(
        restored.messages,
        service_side=False,
        variant=DEEPSEEK_RESPONSES,
    )

    assert _item_types(replayed) == ["reasoning", "message", "function_call"]
    assert replayed[-1]["id"] == "fc_1"


def test_blocking_composite_parse_persist_replay_keeps_only_plaintext() -> None:
    output = [
        SimpleNamespace(
            type="reasoning",
            id="rs_1",
            content=[SimpleNamespace(text="private")],
            summary=[],
            encrypted_content="encrypted",
        )
    ]
    parsed = _decode(_response(status="completed", output=output), {})
    restored = ChatResponse.from_dict(parsed.to_dict())

    replayed = encode_input(
        restored.messages,
        service_side=False,
        variant=DEEPSEEK_RESPONSES,
    )

    assert _item_types(replayed) == ["reasoning"]
    assert "encrypted_content" not in replayed[0]
    assert replayed[0]["content"] == [{"type": "reasoning_text", "text": "private"}]


def test_streaming_snapshot_delta_done_persist_replay_keeps_plaintext_reasoning() -> None:
    state = _stream()
    snapshot = SimpleNamespace(
        type="reasoning",
        id="rs_1",
        content=[],
        summary=[],
        encrypted_content=None,
    )
    updates = [
        state.update_for(SimpleNamespace(type="response.output_item.added", item=snapshot, output_index=0)),
        state.update_for(SimpleNamespace(type="response.reasoning_text.delta", item_id="rs_1", delta="private")),
        state.update_for(SimpleNamespace(type="response.reasoning_text.done", item_id="rs_1", text="private")),
    ]
    restored = ChatResponse.from_dict(ChatResponse.from_updates(updates).to_dict())

    replayed = encode_input(
        restored.messages,
        service_side=False,
        variant=DEEPSEEK_RESPONSES,
    )

    assert _item_types(replayed) == ["reasoning"]
    assert replayed[0]["content"] == [{"type": "reasoning_text", "text": "private"}]


def test_streaming_snapshot_terminal_composite_keeps_only_plaintext() -> None:
    snapshot = SimpleNamespace(
        type="reasoning",
        id="rs_1",
        content=[SimpleNamespace(text="private")],
        summary=[],
        encrypted_content="snapshot-encrypted",
    )
    terminal = SimpleNamespace(
        type="reasoning",
        id="rs_1",
        content=None,
        summary=[],
        encrypted_content="terminal-encrypted",
    )
    updates = [
        _stream().update_for(SimpleNamespace(type="response.output_item.added", item=snapshot, output_index=0)),
        _stream().update_for(SimpleNamespace(type="response.output_item.done", item=terminal, output_index=0)),
    ]
    restored = ChatResponse.from_dict(ChatResponse.from_updates(updates).to_dict())

    replayed = encode_input(
        restored.messages,
        service_side=False,
        variant=DEEPSEEK_RESPONSES,
    )

    assert _item_types(replayed) == ["reasoning"]
    assert "encrypted_content" not in replayed[0]
    assert replayed[0]["content"] == [{"type": "reasoning_text", "text": "private"}]


def _web_search_item(*, status: str = "completed") -> SimpleNamespace:
    return SimpleNamespace(
        type="web_search_call",
        id="ws_1",
        status=status,
        action=SimpleNamespace(type="search", query="Chrys"),
    )


def _deepseek_streamed_search(item: SimpleNamespace) -> ChatResponse:
    state = _stream()
    updates = []
    events = [
        SimpleNamespace(
            type="response.output_item.added",
            output_index=0,
            item=SimpleNamespace(type="web_search_call", id="ws_1", status="in_progress", action=None),
        ),
        SimpleNamespace(type="response.web_search_call.searching", output_index=0),
        SimpleNamespace(type="response.web_search_call.completed", output_index=0),
        SimpleNamespace(type="response.output_item.done", output_index=0, item=item),
    ]
    for event in events:
        updates.append(state.update_for(event))
    return ChatResponse.from_updates(updates)


def test_deepseek_blocking_web_search_uses_dialect_provider_id() -> None:
    parsed = _decode(
        _response(status="completed", output=[_web_search_item()]),
        {},
    )

    call, result = parsed.messages[0].contents
    assert (call.type, result.type) == ("search_tool_call", "search_tool_result")
    assert call.hosted_provider == result.hosted_provider == "deepseek-openai"
    assert call.retry_safety == result.retry_safety == "read_only"


@pytest.mark.parametrize("status", ["completed", "failed"])
def test_deepseek_streaming_added_searching_completed_done_and_failure(status: str) -> None:
    item = _web_search_item(status=status)
    blocking = _decode(_response(status="completed", output=[item]), {})
    streaming = _deepseek_streamed_search(item)

    assert [content.to_dict() for content in streaming.messages[0].contents] == [
        content.to_dict() for content in blocking.messages[0].contents
    ]
    assert streaming.messages[0].contents[1].provider_status == status
    assert streaming.messages[0].contents[1].additional_properties.get("is_error", False) is (status == "failed")


def test_deepseek_intermediate_text_search_and_final_text_preserve_order() -> None:
    state = _stream()
    item = _web_search_item()
    events = [
        SimpleNamespace(
            type="response.output_text.delta",
            delta="Checking sources.",
            item_id="msg_1",
            output_index=0,
            content_index=0,
        ),
        SimpleNamespace(
            type="response.output_item.added",
            output_index=1,
            item=SimpleNamespace(type="web_search_call", id="ws_1", status="in_progress", action=None),
        ),
        SimpleNamespace(type="response.web_search_call.searching", output_index=1),
        SimpleNamespace(type="response.output_item.done", output_index=1, item=item),
        SimpleNamespace(
            type="response.output_text.delta",
            delta="Final answer.",
            item_id="msg_2",
            output_index=2,
            content_index=0,
        ),
    ]
    updates = [state.update_for(event) for event in events]

    response = ChatResponse.from_updates(updates)

    assert [content.type for content in response.messages[0].contents] == [
        "text",
        "search_tool_call",
        "search_tool_result",
        "text",
    ]
    assert response.messages[0].contents[0].text == "Checking sources."
    assert response.messages[0].contents[-1].text == "Final answer."


def test_deepseek_forced_stateless_search_history_round_trip() -> None:
    parsed = _decode(
        _response(status="completed", output=[_web_search_item()]),
        {},
    )
    restored = ChatResponse.from_dict(parsed.to_dict())

    replayed = encode_input(
        restored.messages,
        service_side=False,
        variant=DEEPSEEK_RESPONSES,
    )

    assert replayed == [
        {
            "type": "web_search_call",
            "id": "ws_1",
            "status": "completed",
            "action": {"type": "search", "query": "Chrys"},
        }
    ]


_PADDED_REASONING = {"type": "reasoning", "content": [{"type": "reasoning_text", "text": " "}]}


def _call_with_id(call_id: str) -> Content:
    return Content.from_function_call(
        call_id,
        "lookup",
        arguments="{}",
        additional_properties={"fc_id": f"fc_{call_id}"},
    )


def _result_with_id(call_id: str, output: str = "ok") -> Content:
    return Content.from_function_result(call_id, result=output)


class _NativeTool(BaseModel):
    type: str = "deepseek_read_url"


class _AliasedTool(BaseModel):
    kind: str = Field(alias="type")


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize(
    ("options", "expected_tools", "first_role"),
    [
        (
            {"tools": [{"type": "deepseek_web_search"}], "extra_body": {"tools": NOT_GIVEN}},
            [{"type": "deepseek_web_search"}],
            "user",
        ),
        (
            {"tools": [{"type": "function", "name": "lookup"}], "extra_body": {"tools": NOT_GIVEN}},
            [{"type": "function", "name": "lookup"}],
            "assistant",
        ),
        ({"tools": [{"type": "deepseek_web_search"}], "extra_body": {"tools": omit}}, None, "assistant"),
        ({"tools": [{"type": RootModel("deepseek_read_url")}]}, [{"type": "deepseek_read_url"}], "user"),
        ({"tools": [_NativeTool(type="deepseek_web_search")]}, [{"type": "deepseek_web_search"}], "user"),
        (
            {"extra_body": {"tools": [_AliasedTool(type="deepseek_read_url")]}},
            [{"type": "deepseek_read_url"}],
            "user",
        ),
        (
            {"extra_body": {"tools": RootModel([{"type": "deepseek_web_search"}])}},
            [{"type": "deepseek_web_search"}],
            "user",
        ),
        # The SDK omits unset model fields, even if they have a default.
        ({"tools": [_NativeTool()]}, [{}], "assistant"),
        ({"tools": [{"type": "deepseek_web_search"}], "extra_body": {"tools": []}}, [], "assistant"),
        ({"extra_body": {"tools": [{"type": "deepseek_read_url"}]}}, [{"type": "deepseek_read_url"}], "user"),
        (
            {
                "tools": [{"type": "deepseek_web_search"}],
                "extra_body": {"tools": [{"type": "function", "name": "lookup"}]},
            },
            [{"type": "function", "name": "lookup"}],
            "assistant",
        ),
    ],
)
async def test_deepseek_opener_uses_tools_on_the_wire(
    stream: bool, options: dict[str, object], expected_tools: list[dict[str, str]] | None, first_role: str
) -> None:
    message = resp_message("msg_1", "ok")
    reply = Script().started().text(0, "msg_1", "ok").finished(message).reply() if stream else blocking(message)
    history = [Message("assistant", ["Summary"]), Message("user", ["Continue"]), Message("assistant", ["Partial"])]
    options = {**options, "tool_choice": "none", "allow_multiple_tool_calls": False}
    async with responses_client(reply, client_type=DeepSeekResponsesApiClient) as (client, wire):
        result = client.get_response(history, stream=stream, options=options)
        if isinstance(result, ResponseStream):
            await result.get_final_response()
        else:
            await result
        body = json.loads(wire.requests[0].content)
    if expected_tools is None:
        assert "tools" not in body
    else:
        assert body["tools"] == expected_tools
    assert body["input"][0]["role"] == first_role
    assert (_PADDED_REASONING in body["input"]) == bool(expected_tools)
    if expected_tools:
        assert body["tool_choice"] == "none"
        assert body["parallel_tool_calls"] is False
    else:
        assert "tool_choice" not in body
        assert "parallel_tool_calls" not in body


@pytest.mark.parametrize("override", [False, True])
async def test_deepseek_preserves_single_pass_tool_schema(override: bool) -> None:
    class Parameters(BaseModel):
        type: str
        required: Iterable[str]

    class Tool(BaseModel):
        type: str
        name: str
        parameters: Parameters

    # Pydantic wraps Iterable fields in single-use iterators, even for list inputs.
    tool = Tool(type="function", name="lookup", parameters=Parameters(type="object", required=["city"]))
    options = {"tools": [tool, {"type": "deepseek_web_search"}]}
    async with responses_client(blocking(resp_message("msg_1", "ok")), client_type=DeepSeekResponsesApiClient) as (
        client,
        wire,
    ):
        await client.get_response(
            [Message("assistant", ["Summary"]), Message("user", ["Continue"])],
            options={"extra_body": options} if override else options,
            stream=False,
        )
        body = json.loads(wire.requests[0].content)
    assert body["tools"][0]["parameters"]["required"] == ["city"]
    assert body["input"][0]["role"] == "user"
    assert options["tools"][0] is tool


@pytest.mark.parametrize("web_tool", ["deepseek_web_search", "deepseek_read_url"])
def test_deepseek_web_tools_accept_compacted_history(web_tool: str) -> None:
    markers = {HistoryMarkerKind.KEY: HistoryMarkerKind.SUMMARY}
    history = [
        Message("assistant", ["First summary"], additional_properties=markers),
        Message("assistant", ["Second summary"], additional_properties=markers),
        Message("user", ["Continue"]),
        Message("assistant", [_call_with_id("call_1")]),
        Message("tool", [_result_with_id("call_1")]),
    ]
    options = {"tools": [{"type": web_tool}, {"type": "function", "name": "lookup"}]}
    original = encode_input(history, service_side=False, variant=DEEPSEEK_RESPONSES, request_has_tools=True)
    request = build_request(history, options, model=_MODEL, variant=DEEPSEEK_RESPONSES)

    assert request["input"][0] == {"type": "message", "role": "user", "content": "Prior conversation context."}
    assert request["input"][1:] == original
    assert request["tools"] == options["tools"]
    assert history[0].role == "assistant"
    assert build_request(history, options, model=_MODEL, variant=DEEPSEEK_RESPONSES) == request


@pytest.mark.parametrize("role", ["system", "developer"])
def test_deepseek_web_tools_preserve_initial_instructions_and_existing_user(role: str) -> None:
    instruction = Message(role, ["Instructions"])
    summary = Message(
        "assistant", ["Earlier context"], additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.SUMMARY}
    )
    user = Message("user", ["Continue"])
    options = {"tools": [{"type": "deepseek_web_search"}, {"type": "deepseek_read_url"}]}
    items = build_request([instruction, summary, user], options, model=_MODEL, variant=DEEPSEEK_RESPONSES)["input"]
    assert [item["role"] for item in items] == [role, "user", "assistant", "user"]

    history = [instruction, Message("user", ["Start"]), summary, user]
    assert build_request(history, options, model=_MODEL, variant=DEEPSEEK_RESPONSES)["input"] == encode_input(
        history, service_side=False, variant=DEEPSEEK_RESPONSES, request_has_tools=True
    )


@pytest.mark.parametrize("with_reasoning", [True, False])
def test_deepseek_web_tools_keep_first_call_and_reasoning_together(with_reasoning: bool) -> None:
    step = [_reasoning(reasoning_text=True)] if with_reasoning else []
    step.append(_call_with_id("first"))
    history = [
        Message("assistant", step),
        Message("tool", [_result_with_id("first")]),
        Message("user", ["Continue"]),
    ]
    options = {"tools": [{"type": "deepseek_web_search"}, {"type": "function", "name": "lookup"}]}
    items = build_request(history, options, model=_MODEL, variant=DEEPSEEK_RESPONSES)["input"]
    assert items[0]["role"] == "user"
    assert _item_types(items[1:]) == [
        *(["reasoning"] if with_reasoning else []),
        "function_call",
        "function_call_output",
        "message",
    ]


@pytest.mark.parametrize("with_summary", [True, False])
@pytest.mark.parametrize("with_reasoning", [True, False])
def test_deepseek_web_tools_replay_tool_result_without_a_user_opener(with_summary: bool, with_reasoning: bool) -> None:
    history = []
    if with_summary:
        history.append(
            Message(
                "assistant",
                ["Earlier context"],
                additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.SUMMARY},
            )
        )
    step = [_reasoning(reasoning_text=True, text="count")] if with_reasoning else []
    step.append(_call_with_id("first"))
    history.extend([Message("assistant", step), Message("tool", [_result_with_id("first")])])
    options = {"tools": [{"type": "deepseek_read_url"}, {"type": "function", "name": "lookup"}]}
    items = build_request(history, options, model=_MODEL, variant=DEEPSEEK_RESPONSES)["input"]

    assert items[0]["role"] == "user"
    assert _item_types(items[-2:]) == ["function_call", "function_call_output"]
    if with_reasoning:
        assert items[-3]["content"] == [{"type": "reasoning_text", "text": "count"}]
    else:
        assert items[1] == _PADDED_REASONING


@pytest.mark.parametrize(
    "marker",
    [
        HistoryMarkerKind.INJECTED_KEY,
        HistoryMarkerKind.CONTINUATION_KEY,
        HistoryMarkerKind.SUB_AGENT_NOTICE_KEY,
        APPENDED_INSTRUCTION_KEY,
    ],
)
def test_deepseek_web_tools_keep_synthetic_opener_until_a_new_turn(marker: str) -> None:
    # The partial answer starts another assistant step after the tool output.
    # Only the mid-turn input can separate it from the following call.
    history = [
        Message("assistant", [_call_with_id("first")]),
        Message("tool", [_result_with_id("first")]),
        Message("assistant", ["Partial answer"]),
    ]
    options = {"tools": [{"type": "deepseek_web_search"}, {"type": "function", "name": "lookup"}]}
    prefix = build_request(history, options, model=_MODEL, variant=DEEPSEEK_RESPONSES)["input"]
    history.append(Message("user", ["More"], additional_properties={marker: True}))
    history.append(Message("assistant", ["Another partial answer"]))
    history.append(Message("user", ["More again"], additional_properties={marker: True}))
    history.extend([Message("assistant", [_call_with_id("second")]), Message("tool", [_result_with_id("second")])])
    extended = build_request(history, options, model=_MODEL, variant=DEEPSEEK_RESPONSES)["input"]
    assert extended[: len(prefix)] == prefix
    assert extended[len(prefix)]["role"] == "user"
    assert extended[len(prefix) + 1] == _PADDED_REASONING
    assert extended[len(prefix) + 3]["role"] == "user"
    assert extended[len(prefix) + 4] == _PADDED_REASONING
    history.append(Message("user", ["New turn"]))
    next_turn = build_request(history, options, model=_MODEL, variant=DEEPSEEK_RESPONSES)["input"]
    assert _PADDED_REASONING not in next_turn


def test_other_tools_and_dialects_preserve_leading_summary() -> None:
    summary = Message(
        "assistant", ["Earlier context"], additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.SUMMARY}
    )
    history = [summary, Message("user", ["Continue"])]
    for variant, tools in (
        (DEEPSEEK_RESPONSES, []),
        (DEEPSEEK_RESPONSES, [{"type": "function", "name": "deepseek_web_search"}]),
        (OPENAI_RESPONSES, [{"type": "deepseek_web_search"}]),
    ):
        items = build_request(history, {"tools": tools}, model=_MODEL, variant=variant)["input"]
        assert [item["role"] for item in items] == ["assistant", "user"]


def test_deepseek_pads_missing_reasoning_on_trailing_tool_call() -> None:
    history = [
        Message("user", [Content.from_text("ask me")]),
        Message("assistant", [_call_with_id("call_1")]),
        Message("tool", [_result_with_id("call_1", "Error: Tool execution was interrupted.")]),
    ]

    replayed = encode_input(history, service_side=False, variant=DEEPSEEK_RESPONSES)

    assert _item_types(replayed) == ["message", "reasoning", "function_call", "function_call_output"]
    assert replayed[1] == _PADDED_REASONING


def test_deepseek_pads_before_assistant_text_and_tool_call() -> None:
    history = [
        Message("user", [Content.from_text("go")]),
        Message("assistant", [Content.from_text("calling tool"), _call_with_id("call_1")]),
        Message("tool", [_result_with_id("call_1")]),
    ]

    replayed = encode_input(history, service_side=False, variant=DEEPSEEK_RESPONSES)

    assert _item_types(replayed) == ["message", "reasoning", "message", "function_call", "function_call_output"]
    assert replayed[1] == _PADDED_REASONING
    assert replayed[2]["role"] == "assistant"


def test_deepseek_pads_only_missing_step_in_multi_step_trailing_turn() -> None:
    history = [
        Message("user", [Content.from_text("go")]),
        Message("assistant", [_reasoning(text="real thinking", reasoning_text=True), _call_with_id("call_1")]),
        Message("tool", [_result_with_id("call_1")]),
        Message("assistant", [_call_with_id("call_2")]),
        Message("tool", [_result_with_id("call_2")]),
    ]

    replayed = encode_input(history, service_side=False, variant=DEEPSEEK_RESPONSES)

    assert _item_types(replayed) == [
        "message",
        "reasoning",
        "function_call",
        "function_call_output",
        "reasoning",
        "function_call",
        "function_call_output",
    ]
    assert replayed[1]["content"] == [{"type": "reasoning_text", "text": "real thinking"}]
    assert replayed[4] == _PADDED_REASONING


def test_deepseek_pads_once_for_parallel_tool_calls() -> None:
    history = [
        Message("user", [Content.from_text("go")]),
        Message("assistant", [_call_with_id("call_1"), _call_with_id("call_2")]),
        Message("tool", [_result_with_id("call_1"), _result_with_id("call_2")]),
    ]

    replayed = encode_input(history, service_side=False, variant=DEEPSEEK_RESPONSES)

    assert _item_types(replayed) == [
        "message",
        "reasoning",
        "function_call",
        "function_call",
        "function_call_output",
        "function_call_output",
    ]
    assert replayed[1] == _PADDED_REASONING


def test_deepseek_pads_after_dropping_foreign_chat_completions_reasoning_in_trailing_turn() -> None:
    foreign = _reasoning(text="kimi thought", marker="reasoning_content")
    history = [
        Message("user", [Content.from_text("go")]),
        Message("assistant", [foreign, _call_with_id("call_1")]),
        Message("tool", [_result_with_id("call_1")]),
    ]

    replayed = encode_input(history, service_side=False, variant=DEEPSEEK_RESPONSES)

    assert _item_types(replayed) == ["message", "reasoning", "function_call", "function_call_output"]
    assert replayed[1] == _PADDED_REASONING


@pytest.mark.parametrize("marker", [HistoryMarkerKind.INJECTED_KEY, HistoryMarkerKind.CONTINUATION_KEY])
def test_mid_turn_input_keeps_prior_padding_and_starts_a_new_assistant_step(marker: str) -> None:
    history = [
        Message("user", ["start"]),
        Message("assistant", [_call_with_id("first")]),
        Message("tool", [_result_with_id("first")]),
        Message("assistant", [_reasoning(reasoning_text=True), Content.from_text("partial")]),
    ]
    prefix = encode_input(history, service_side=False, variant=DEEPSEEK_RESPONSES)
    assert prefix[1] == _PADDED_REASONING
    history.extend(
        [
            Message("user", ["more"], additional_properties={marker: True}),
            Message("assistant", [_call_with_id("second")]),
            Message("tool", [_result_with_id("second")]),
        ]
    )
    resumed = encode_input(history, service_side=False, variant=DEEPSEEK_RESPONSES)
    assert resumed[: len(prefix)] == prefix
    assert resumed[len(prefix)]["role"] == "user"
    assert resumed[len(prefix) + 1] == _PADDED_REASONING
    assert resumed.count(_PADDED_REASONING) == 2
    prompt = Message("user", ["summarize"], additional_properties={APPENDED_INSTRUCTION_KEY: True})
    extended = encode_input([*history, prompt], service_side=False, variant=DEEPSEEK_RESPONSES)
    assert extended[:-1] == resumed
    next_turn = encode_input([*history, Message("user", ["new task"])], service_side=False, variant=DEEPSEEK_RESPONSES)
    assert _PADDED_REASONING not in next_turn


def test_mid_turn_input_keeps_tool_inference_local_when_no_tools_are_advertised() -> None:
    history = [Message("user", ["start"]), Message("assistant", ["partial"])]
    prefix = encode_input(history, service_side=False, variant=DEEPSEEK_RESPONSES)
    assert _PADDED_REASONING not in prefix
    history.extend(
        [
            Message("user", ["more"], additional_properties={HistoryMarkerKind.INJECTED_KEY: True}),
            Message("assistant", [_call_with_id("call")]),
            Message("tool", [_result_with_id("call")]),
            Message("user", ["again"], additional_properties={HistoryMarkerKind.INJECTED_KEY: True}),
            Message("assistant", ["partial again"]),
        ]
    )
    replayed = encode_input(history, service_side=False, variant=DEEPSEEK_RESPONSES)
    assert replayed[: len(prefix)] == prefix
    assert replayed[len(prefix) + 1] == _PADDED_REASONING
    assert replayed.count(_PADDED_REASONING) == 1


def test_deepseek_uses_first_visible_injection_when_opener_was_folded() -> None:
    history = [
        Message("assistant", [_call_with_id("earlier")]),
        Message("tool", [_result_with_id("earlier")]),
        Message("user", ["more"], additional_properties={HistoryMarkerKind.INJECTED_KEY: True}),
        Message("assistant", [_call_with_id("later")]),
        Message("tool", [_result_with_id("later")]),
        Message("user", ["again"], additional_properties={HistoryMarkerKind.INJECTED_KEY: True}),
    ]
    replayed = encode_input(history, service_side=False, variant=DEEPSEEK_RESPONSES)
    assert replayed[3] == _PADDED_REASONING
    assert replayed.count(_PADDED_REASONING) == 1


def test_deepseek_does_not_pad_earlier_completed_turns() -> None:
    history = [
        Message("user", [Content.from_text("turn 1")]),
        Message("assistant", [_call_with_id("call_1")]),
        Message("tool", [_result_with_id("call_1")]),
        Message("assistant", [Content.from_text("done")]),
        Message("user", [Content.from_text("turn 2")]),
        Message("assistant", [_call_with_id("call_2")]),
        Message("tool", [_result_with_id("call_2")]),
    ]

    replayed = encode_input(history, service_side=False, variant=DEEPSEEK_RESPONSES, request_has_tools=True)

    assert _item_types(replayed) == [
        "message",
        "function_call",
        "function_call_output",
        "message",
        "message",
        "reasoning",
        "function_call",
        "function_call_output",
    ]
    assert replayed[5] == _PADDED_REASONING


def test_deepseek_does_not_pad_without_user_message() -> None:
    no_user = [
        Message("assistant", [_call_with_id("call_1")]),
        Message("tool", [_result_with_id("call_1")]),
    ]

    assert _item_types(
        encode_input(no_user, service_side=False, variant=DEEPSEEK_RESPONSES, request_has_tools=True)
    ) == ["function_call", "function_call_output"]


def test_deepseek_does_not_pad_under_service_side() -> None:
    # Assistant text survives service_side encoding (unlike function_call), so
    # this directly exercises the `not service_side` guard.
    history = [
        Message("user", [Content.from_text("go")]),
        Message("assistant", [Content.from_text("partial reply")]),
    ]

    assert _item_types(
        encode_input(history, service_side=True, variant=DEEPSEEK_RESPONSES, request_has_tools=True)
    ) == ["message", "message"]


def test_deepseek_pads_trailing_assistant_text_only_when_tools_present() -> None:
    history = [
        Message("user", [Content.from_text("go")]),
        Message("assistant", [Content.from_text("partial reply")]),
    ]
    tool_spec = {"type": "function", "name": "ping", "parameters": {"type": "object", "properties": {}}}

    with_tools = build_request(history, {"tools": [tool_spec]}, model=_MODEL, variant=DEEPSEEK_RESPONSES)
    without_tools = build_request(history, {}, model=_MODEL, variant=DEEPSEEK_RESPONSES)

    assert _item_types(with_tools["input"]) == ["message", "reasoning", "message"]
    assert with_tools["input"][1] == _PADDED_REASONING
    assert _item_types(without_tools["input"]) == ["message", "message"]


def test_openai_responses_does_not_pad_trailing_reasoning() -> None:
    history = [
        Message("user", [Content.from_text("go")]),
        Message("assistant", [_call_with_id("call_1")]),
        Message("tool", [_result_with_id("call_1")]),
    ]

    replayed = encode_input(history, service_side=False, variant=OPENAI_RESPONSES, request_has_tools=True)

    assert _item_types(replayed) == ["message", "function_call", "function_call_output"]

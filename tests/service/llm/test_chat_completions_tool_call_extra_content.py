# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Chat Completions tool calls retain their extra_content through decoding and replay."""

from __future__ import annotations

import json
import logging
from pathlib import Path
from types import MappingProxyType, SimpleNamespace
from typing import Any

import pytest
from openai.types.chat.chat_completion import ChatCompletion
from openai.types.chat.chat_completion_chunk import ChatCompletionChunk

from chrys.foundation.reasoning_origin import (
    REASONING_ORIGIN_KEY,
    TOOL_CALL_EXTRA_CONTENT_PROVIDER_KEY,
    ReasoningOrigin,
)
from chrys.foundation.trajectory.metadata import OPERATION_ID_KEY
from chrys.foundation.trajectory_timing import TRAJECTORY_TIMING_KEY, build_instant_trajectory_timing
from chrys.kernel import Content, Message, ResponseStream
from chrys.kernel._tool_execution import _result_additional_properties
from chrys.kernel.compaction import _serialize_content, _serialize_message
from chrys.service.llm.chat_completions.client import DEEPSEEK, OPENAI, ChatCompletionsVariant
from chrys.service.llm.chat_completions.decode import decode_completion
from chrys.service.llm.chat_completions.history import canonicalize_tool_call_messages, encode_content, encode_message
from chrys.service.llm.chat_completions.reasoning import (
    TOOL_CALL_EXTRA_CONTENT_KEY,
    extract_tool_call_extra_content,
    merge_tool_call_extra_content,
    tool_call_extra_content_props,
)
from chrys.service.llm.chat_completions.stream import StreamState
from chrys.service.llm.clients import create_client
from chrys.service.profiles.models.options import effective_chat_options
from chrys.service.state.store import JsonFileStateStore
from tests.support.scripted_wire import ScriptedWire, pin_wire_inputs, route_clients_to
from tests.support.wire_cases import CASES, Case, Reply
from tests.support.wire_cases._kit import (
    CC_USAGE_1,
    CREATED,
    LOOKUP_ARGUMENTS,
    cc_chunks,
    cc_completion,
    cc_lookup_call,
    json_reply,
    sse_reply,
)

_MODES = pytest.mark.parametrize("stream", [False, True], ids=["nonstream", "stream"])
_SESSION = "tool-call-extra-content"
_GATEWAY = "https://gateway.example/v1"
_ORIGIN = ReasoningOrigin("chat_completions", "https://gateway.example:443")
_OTHER = ReasoningOrigin("chat_completions", "https://other.example:443")
_SIGNATURE = "opaque-paris-signature"


def _extra() -> dict[str, Any]:
    return {"google": {"thought_signature": _SIGNATURE}, "trace": [{"flags": [True, None, 1.5]}]}


def _signed_call() -> dict[str, Any]:
    return {**cc_lookup_call(), "extra_content": _extra()}


def _second_call() -> dict[str, Any]:
    return {"id": "call_lookup_2", "type": "function", "function": {"name": "lookup", "arguments": '{"city": "Rome"}'}}


def _completion(*calls: dict[str, Any], finish_reason: str = "tool_calls") -> dict[str, Any]:
    return cc_completion(
        response_id="chatcmpl-1",
        message={"role": "assistant", "content": None, "tool_calls": list(calls)},
        finish_reason=finish_reason,
        usage=CC_USAGE_1,
    )


async def _exchange(
    monkeypatch: pytest.MonkeyPatch, case: Case, base_url: str, messages: list[Message], *replies: Reply
) -> tuple[list[Message], dict[str, Any]]:
    """Run the production tool loop and return its messages and last request body."""
    wire = ScriptedWire(replies)
    route_clients_to(wire.transport, monkeypatch)
    profile = case.profile()
    profile.base_url = base_url
    stack = await create_client(profile, session_id=_SESSION)
    try:
        options = {**(effective_chat_options(profile) or {}), **case.options()}
        result = stack.get_response(messages, stream=case.stream, options=options)
        response = await result.get_final_response() if isinstance(result, ResponseStream) else await result
    finally:
        await stack.aclose()
    assert len(wire.requests) == len(replies)
    return response.messages, json.loads(wire.requests[-1].content)


def _tool_calls(body: dict[str, Any]) -> list[dict[str, Any]]:
    (assistant,) = [message for message in body["messages"] if "tool_calls" in message]
    assert assistant["role"] == "assistant"
    return assistant["tool_calls"]


async def _tool_turn(
    monkeypatch: pytest.MonkeyPatch, case: Case, *other_calls: dict[str, Any]
) -> tuple[list[Message], dict[str, Any]]:
    """Only the first call (its head fragment when streamed) carries a signature."""
    pin_wire_inputs(monkeypatch)
    completion = _completion(_signed_call(), *other_calls)
    if case.stream:
        role, head, *rest = cc_chunks(completion)
        head[1]["choices"][0]["delta"]["tool_calls"][0]["extra_content"] = _extra()
        reply = sse_reply([role, head, *rest])
    else:
        reply = json_reply(completion)

    question = case.messages()
    answer, followup = await _exchange(monkeypatch, case, _GATEWAY, question, reply, case.replies[1])
    return [*question, *answer], followup


@_MODES
async def test_tool_call_extra_content_survives_the_tool_round_trip(
    stream: bool, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    case = CASES["openai_cc_stream" if stream else "openai_cc_send"]
    messages, followup = await _tool_turn(monkeypatch, case, _second_call())
    first, second = [item for message in messages for item in message.contents if item.type == "function_call"]
    assert (first.parse_arguments(), second.parse_arguments()) == ({"city": "Paris"}, {"city": "Rome"})
    assert first.additional_properties["openai_tool_call_extra_content"] == _extra()
    assert first.additional_properties[REASONING_ORIGIN_KEY] == _ORIGIN.stamp_value()
    assert first.additional_properties[TOOL_CALL_EXTRA_CONTENT_PROVIDER_KEY] == "openai"
    assert TOOL_CALL_EXTRA_CONTENT_KEY not in second.additional_properties
    assert REASONING_ORIGIN_KEY not in second.additional_properties
    assert TOOL_CALL_EXTRA_CONTENT_PROVIDER_KEY not in second.additional_properties
    assert _tool_calls(followup) == [_signed_call(), _second_call()]
    assert [(m["tool_call_id"], m["content"]) for m in followup["messages"] if m["role"] == "tool"] == [
        ("call_lookup_1", "Sunny in Paris, 21 degrees."),
        ("call_lookup_2", "Sunny in Rome, 21 degrees."),
    ]

    await JsonFileStateStore(tmp_path).save_session(_SESSION, {"messages": messages})
    resumed = await JsonFileStateStore(tmp_path).load_session(_SESSION)
    assert resumed is not None
    history = [*resumed["messages"], Message("user", ["And tomorrow?"])]
    _, other = await _exchange(monkeypatch, case, "https://other.example/v1", history, case.replies[1])
    _, same = await _exchange(monkeypatch, case, "HTTPS://Gateway.Example:443/api/v1/", history, case.replies[1])
    assert _tool_calls(other) == [cc_lookup_call(), _second_call()]
    assert _SIGNATURE not in json.dumps(other)
    assert _tool_calls(same) == [_signed_call(), _second_call()]


@_MODES
@pytest.mark.parametrize("target", ["anthropic", "openai_responses"])
async def test_protocol_switch_on_same_host_keeps_the_call_without_its_metadata(
    stream: bool, target: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    mode = "stream" if stream else "send"
    source, destination = CASES[f"openai_cc_{mode}"], CASES[f"{target}_{mode}"]
    messages, followup = await _tool_turn(monkeypatch, source)
    assert _tool_calls(followup) == [_signed_call()]
    history = [*messages, Message("user", ["And tomorrow?"])]
    _, body = await _exchange(monkeypatch, destination, _GATEWAY, history, destination.replies[1])
    if target == "anthropic":
        blocks = [block for message in body["messages"] for block in message["content"]]
        assert [b for b in blocks if b["type"] == "tool_use"] == [
            {"type": "tool_use", "id": "call_lookup_1", "name": "lookup", "input": {"city": "Paris"}}
        ]
        assert [b["tool_use_id"] for b in blocks if b["type"] == "tool_result"] == ["call_lookup_1"]
    else:
        assert [item for item in body["input"] if item["type"] == "function_call"] == [
            {
                "type": "function_call",
                "id": "fc_call_lookup_1",
                "call_id": "call_lookup_1",
                "name": "lookup",
                "arguments": LOOKUP_ARGUMENTS,
            }
        ]
        assert [item["call_id"] for item in body["input"] if item["type"] == "function_call_output"] == [
            "call_lookup_1"
        ]
    encoded = json.dumps(body)
    assert "extra_content" not in encoded
    assert _SIGNATURE not in encoded
    assert REASONING_ORIGIN_KEY not in encoded


def test_encode_content_restores_extra_content_on_the_tool_call() -> None:
    content = Content.from_function_call(
        call_id="call_lookup_1",
        name="lookup",
        arguments=LOOKUP_ARGUMENTS,
        additional_properties={"openai_tool_call_extra_content": _extra()},
    )
    assert encode_content(content) == _signed_call()
    _ORIGIN.stamp(content.additional_properties)
    assert encode_content(content) == cc_lookup_call()
    assert encode_content(content, origin=ReasoningOrigin("openai_responses", _ORIGIN.origin)) == cc_lookup_call()
    assert encode_content(content, origin=_ORIGIN) == _signed_call()


@pytest.mark.parametrize(
    ("variant", "fields"),
    [(OPENAI, {}), (DEEPSEEK, {"content": ""}), (OPENAI, {"content": "", "reasoning_content": "Check both."})],
    ids=["standard", "strict", "reasoning"],
)
def test_decode_completion_and_encode_message_preserve_tool_call_extra_content(
    variant: ChatCompletionsVariant, fields: dict[str, str]
) -> None:
    second = {**_second_call(), "extra_content": {"vendor": {"other": 42}}}
    completion = _completion(_signed_call(), second)
    if "reasoning_content" in fields:
        completion["choices"][0]["message"]["reasoning_content"] = fields["reasoning_content"]
    response = decode_completion(ChatCompletion.model_validate(completion), {}, variant=variant, origin=_ORIGIN)
    (message,) = response.messages
    restored = Message.from_dict(json.loads(json.dumps(message.to_dict(), allow_nan=False)))
    assert encode_message(restored, variant=variant, origin=_ORIGIN) == [
        {"role": "assistant", **fields, "tool_calls": [_signed_call(), second]}
    ]
    assert encode_message(restored, variant=variant, origin=_OTHER) == [
        {"role": "assistant", **fields, "tool_calls": [cc_lookup_call(), _second_call()]}
    ]


def test_argument_repair_preserves_extra_content_when_merging_assistant_fragments() -> None:
    broken = {**_signed_call(), "function": {"name": "lookup", "arguments": "{"}}
    fragments = [{"role": "assistant", "content": "Checking."}, {"role": "assistant", "tool_calls": [broken]}]
    repaired = {**_signed_call(), "function": {"name": "lookup", "arguments": "{}"}}
    assert canonicalize_tool_call_messages(fragments) == [
        {"role": "assistant", "content": "Checking.", "tool_calls": [repaired]}
    ]
    assert broken["function"]["arguments"] == "{"


def _chunk(fragment: dict[str, Any], finish_reason: str | None = None) -> ChatCompletionChunk:
    return ChatCompletionChunk.model_validate(
        {
            "id": "chatcmpl-1",
            "object": "chat.completion.chunk",
            "created": CREATED,
            "model": "golden-model",
            "choices": [{"index": 0, "delta": {"tool_calls": [fragment]}, "finish_reason": finish_reason}],
        }
    )


def _decode_calls(*calls: dict[str, Any], stream: bool, finish_reason: str = "tool_calls") -> list[Content]:
    if not stream:
        completion = ChatCompletion.model_validate(_completion(*calls, finish_reason=finish_reason))
        (message,) = decode_completion(completion, {}, variant=OPENAI, origin=_ORIGIN).messages
        return message.contents
    state = StreamState(OPENAI, origin=_ORIGIN)
    contents: list[Content] = []
    for index, fragment in enumerate(calls):
        reason = finish_reason if index == len(calls) - 1 else None
        for update in state.updates_for(_chunk({"index": index, **fragment}, reason)):
            contents.extend(update.contents)
    assert state.finish() is None
    return contents


@pytest.mark.parametrize(
    "extra",
    [{"google": {"thought_signature": "x" * 4_096}}, {"type": ["object"], "arguments": {}}],
    ids=["large-signature", "unhashable-type"],
)
def test_compaction_excludes_tool_call_replay_metadata_before_image_redaction(extra: dict[str, Any]) -> None:
    (call,) = _decode_calls({**cc_lookup_call(), "extra_content": extra}, stream=False)
    ordinary = Content.from_function_call(call_id="call_lookup_1", name="lookup", arguments=LOOKUP_ARGUMENTS)
    expected = _serialize_content(ordinary)

    assert _serialize_content(call) == expected
    assert json.loads(_serialize_message(Message("assistant", [call])))["contents"] == [expected]
    assert call.additional_properties == {
        REASONING_ORIGIN_KEY: _ORIGIN.stamp_value(),
        TOOL_CALL_EXTRA_CONTENT_KEY: extra,
        TOOL_CALL_EXTRA_CONTENT_PROVIDER_KEY: "openai",
    }


def test_tool_result_inherits_operation_id_without_tool_call_replay_metadata() -> None:
    (call,) = _decode_calls(_signed_call(), stream=False)
    call.additional_properties[OPERATION_ID_KEY] = "op-1"
    timing = build_instant_trajectory_timing("2026-01-01T00:00:00Z")
    call.additional_properties[TRAJECTORY_TIMING_KEY] = timing

    result = _result_additional_properties(call)

    assert result[OPERATION_ID_KEY] == "op-1"
    assert result[TRAJECTORY_TIMING_KEY] == timing
    assert REASONING_ORIGIN_KEY not in result
    assert TOOL_CALL_EXTRA_CONTENT_KEY not in result
    assert TOOL_CALL_EXTRA_CONTENT_PROVIDER_KEY not in result
    assert call.additional_properties == {
        OPERATION_ID_KEY: "op-1",
        TRAJECTORY_TIMING_KEY: timing,
        REASONING_ORIGIN_KEY: _ORIGIN.stamp_value(),
        TOOL_CALL_EXTRA_CONTENT_KEY: _extra(),
        TOOL_CALL_EXTRA_CONTENT_PROVIDER_KEY: "openai",
    }


def test_stream_reused_index_keeps_each_signature_with_its_call_id() -> None:
    first, second = _decode_calls(
        {"index": 0, **_signed_call()},
        {"index": 0, **_second_call()},
        {"index": 0, "id": "call_lookup_1", "extra_content": {"google": {"late": 1}}},
        stream=True,
    )
    expected = _signed_call()
    expected["extra_content"]["google"]["late"] = 1
    assert encode_content(first, origin=_ORIGIN, provider="openai") == expected
    assert second.additional_properties == {}
    assert encode_content(second, origin=_ORIGIN, provider="openai") == _second_call()


def test_stream_merges_late_and_repeated_metadata_without_losing_arguments() -> None:
    initial = {"google": {"thought_signature": "old", "details": {"a": 1}}, "trace": [1], "keep": False}
    later = {"google": {"thought_signature": _SIGNATURE, "details": {"b": 2}}, "trace": [2]}
    (call,) = _decode_calls(
        {
            "index": 0,
            "id": "call_lookup_1",
            "type": "function",
            "function": {"name": "lookup", "arguments": '{"city":'},
        },
        {"index": 0, "extra_content": initial},
        {"index": 0, "extra_content": later, "function": {"arguments": ' "Par'}},
        {"index": 0, "extra_content": later},
        {"index": 0, "extra_content": {"bad": float("inf")}},
        {"index": 0, "function": {"arguments": 'is"}'}},
        stream=True,
    )
    expected = {"google": {"thought_signature": _SIGNATURE, "details": {"a": 1, "b": 2}}, "trace": [2], "keep": False}
    assert encode_content(call, origin=_ORIGIN, provider="openai") == {**cc_lookup_call(), "extra_content": expected}
    assert encode_content(call, origin=_OTHER, provider="openai") == cc_lookup_call()


@_MODES
def test_length_drops_only_the_nameless_call_including_its_signature(stream: bool) -> None:
    incomplete = {**_signed_call(), "function": {"name": "", "arguments": "{"}}
    (kept,) = _decode_calls(_second_call(), incomplete, stream=stream, finish_reason="length")
    assert kept.additional_properties == {}
    assert encode_content(kept, origin=_ORIGIN) == _second_call()


@_MODES
def test_sdk_history_and_each_wire_copy_are_independent(stream: bool) -> None:
    if stream:
        state = StreamState(OPENAI, origin=_ORIGIN)
        chunk = _chunk({"index": 0, **_signed_call()})
        sdk_calls = chunk.choices[0].delta.tool_calls
        assert not any(update.contents for update in state.updates_for(chunk))
        released = state.finish()
        assert released is not None
        (call,) = released.contents
    else:
        completion = ChatCompletion.model_validate(_completion(_signed_call()))
        sdk_calls = completion.choices[0].message.tool_calls
        (call,) = decode_completion(completion, {}, variant=OPENAI, origin=_ORIGIN).messages[0].contents
    assert sdk_calls
    sdk_props = sdk_calls[0].model_extra
    assert sdk_props is not None
    sdk = sdk_props["extra_content"]
    stored = call.additional_properties[TOOL_CALL_EXTRA_CONTENT_KEY]
    wire = encode_content(call, origin=_ORIGIN, provider="openai")["extra_content"]
    other_wire = encode_content(call, origin=_ORIGIN, provider="openai")["extra_content"]
    sdk["trace"][0]["flags"].append("sdk")
    assert stored == wire == other_wire == _extra()
    wire["trace"][0]["flags"].append("wire")
    assert stored == other_wire == _extra()
    stored["trace"][0]["flags"].append("stored")
    assert sdk["trace"][0]["flags"] == [True, None, 1.5, "sdk"]
    assert wire["trace"][0]["flags"] == [True, None, 1.5, "wire"]
    assert other_wire == _extra()
    assert encode_content(call, origin=_ORIGIN, provider="openai")["extra_content"] == stored


@_MODES
@pytest.mark.parametrize(
    "extra",
    [
        None,
        {},
        "str",
        ["list"],
        {"k": float("nan")},
        {"k": [float("inf")]},
        {"k": {"n": float("-inf")}},
        {"google": {"thought_signature": _SIGNATURE}, "k": [{1: "not a string key"}]},
        {"k": object()},
    ],
    ids=["null", "empty", "string", "list", "nan", "inf", "negative-inf", "non-string-key", "object"],
)
def test_invalid_metadata_is_ignored_on_capture_and_replay(stream: bool, extra: Any) -> None:
    (call,) = _decode_calls({**cc_lookup_call(), "extra_content": extra}, stream=stream)
    assert call.additional_properties == {}
    assert tool_call_extra_content_props(extra, origin=_ORIGIN) is None
    assert encode_content(call, origin=_ORIGIN) == cc_lookup_call()
    call.additional_properties[TOOL_CALL_EXTRA_CONTENT_KEY] = extra
    _ORIGIN.stamp(call.additional_properties)
    assert encode_content(call, origin=_ORIGIN) == cc_lookup_call()


@_MODES
def test_ordinary_call_has_unchanged_persisted_shape(stream: bool) -> None:
    (call,) = _decode_calls(cc_lookup_call(), stream=stream)
    ordinary = Content.from_function_call(call_id="call_lookup_1", name="lookup", arguments=LOOKUP_ARGUMENTS)
    assert call.additional_properties == {}
    assert call.to_dict() == ordinary.to_dict()
    assert encode_content(call, origin=_ORIGIN) == cc_lookup_call()


def test_model_extra_fallback_clones_mappings_and_normalizes_tuples() -> None:
    flags = [True, None, 1.5]
    metadata = MappingProxyType({"trace": (MappingProxyType({"flags": flags}),), "n": 0})
    fallback = MappingProxyType({"extra_content": metadata})
    extracted = extract_tool_call_extra_content(SimpleNamespace(model_extra=fallback))
    assert extracted == {"trace": [{"flags": flags}], "n": 0}
    props = tool_call_extra_content_props(extracted)
    assert props is not None
    flags.clear()
    assert extracted["trace"][0]["flags"] == [True, None, 1.5]
    extracted["trace"].clear()
    assert props == {TOOL_CALL_EXTRA_CONTENT_KEY: {"trace": [{"flags": [True, None, 1.5]}], "n": 0}}
    assert extract_tool_call_extra_content(SimpleNamespace(extra_content=_extra(), model_extra=fallback)) == _extra()
    assert extract_tool_call_extra_content(SimpleNamespace(model_extra=["bad"])) is None


def test_invalid_payload_logs_only_a_debug_diagnostic(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG, logger="chrys.service.llm.chat_completions.reasoning")
    cyclic = _extra()
    cyclic["self"] = cyclic
    assert extract_tool_call_extra_content(SimpleNamespace(extra_content=cyclic)) is None
    (record,) = caplog.records
    assert record.levelno == logging.DEBUG
    assert "extra_content" in record.getMessage()
    assert _SIGNATURE not in caplog.text


def test_merge_clones_both_inputs_even_when_one_fragment_is_missing() -> None:
    before = {"nested": {"left": [1], "replace": {"old": True}}, "changed": 1}
    after = {"nested": {"right": [2], "replace": None}, "changed": {"new": True}}
    merged = merge_tool_call_extra_content(before, after)
    assert merged == {"nested": {"left": [1], "right": [2], "replace": None}, "changed": {"new": True}}
    merged["nested"]["left"].append(3)
    merged["nested"]["right"].append(4)
    assert before == {"nested": {"left": [1], "replace": {"old": True}}, "changed": 1}
    assert after == {"nested": {"right": [2], "replace": None}, "changed": {"new": True}}
    for copy in (merge_tool_call_extra_content(before, None), merge_tool_call_extra_content(None, before)):
        assert copy == before
        assert copy["nested"]["left"] is not before["nested"]["left"]
    assert merge_tool_call_extra_content(None, None) is None


@_MODES
@pytest.mark.parametrize(
    ("target_case", "target_url"),
    [("deepseek_cc", "https://gateway.example/v1"), ("glm_cc", "https://gateway.example/glm/v1")],
    ids=["deepseek-same-url", "glm-same-origin"],
)
async def test_cross_provider_switch_on_same_gateway_strips_only_extra_content(
    stream: bool, target_case: str, target_url: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    mode = "stream" if stream else "send"
    source = CASES[f"openai_cc_{mode}"]
    destination = CASES[f"{target_case}_{mode}"]
    messages, followup = await _tool_turn(monkeypatch, source)
    assert _tool_calls(followup) == [_signed_call()]

    store = JsonFileStateStore(tmp_path)
    await store.save_session(_SESSION, {"messages": messages})
    resumed = await store.load_session(_SESSION)
    assert resumed is not None
    history = [*resumed["messages"], Message("user", ["And tomorrow?"])]

    _, switched = await _exchange(monkeypatch, destination, target_url, history, destination.replies[1])
    assert _tool_calls(switched) == [cc_lookup_call()]
    assert [(m["tool_call_id"], m["content"]) for m in switched["messages"] if m["role"] == "tool"] == [
        ("call_lookup_1", "Sunny in Paris, 21 degrees.")
    ]
    assert "extra_content" not in json.dumps(switched)
    assert _SIGNATURE not in json.dumps(switched)

    _, same_respelled = await _exchange(
        monkeypatch, source, "HTTPS://Gateway.Example:443/v1", history, source.replies[1]
    )
    assert _tool_calls(same_respelled) == [_signed_call()]
    _, other_origin = await _exchange(monkeypatch, source, "https://other.example/v1", history, source.replies[1])
    assert _tool_calls(other_origin) == [cc_lookup_call()]


@pytest.mark.parametrize("malformed", ["", None, 123], ids=["empty", "none", "int"])
def test_malformed_stored_provider_fails_closed(malformed: Any) -> None:
    content = Content.from_function_call(
        call_id="call_lookup_1",
        name="lookup",
        arguments=LOOKUP_ARGUMENTS,
        additional_properties={
            TOOL_CALL_EXTRA_CONTENT_KEY: _extra(),
            REASONING_ORIGIN_KEY: _ORIGIN.stamp_value(),
            TOOL_CALL_EXTRA_CONTENT_PROVIDER_KEY: malformed,
        },
    )
    assert encode_content(content, origin=_ORIGIN, provider="openai") == cc_lookup_call()
    assert encode_content(content, origin=_ORIGIN) == cc_lookup_call()


def test_encode_content_provider_scoping_and_legacy_unstamped_entry() -> None:
    legacy = Content.from_function_call(
        call_id="call_lookup_1",
        name="lookup",
        arguments=LOOKUP_ARGUMENTS,
        additional_properties={TOOL_CALL_EXTRA_CONTENT_KEY: _extra()},
    )
    assert encode_content(legacy) == _signed_call()
    assert encode_content(legacy, origin=_ORIGIN, provider="deepseek-openai") == _signed_call()

    stamped = Content.from_function_call(
        call_id="call_lookup_1",
        name="lookup",
        arguments=LOOKUP_ARGUMENTS,
        additional_properties=tool_call_extra_content_props(_extra(), origin=_ORIGIN, provider="openai"),
    )
    assert encode_content(stamped) == cc_lookup_call()
    assert encode_content(stamped, origin=_ORIGIN) == cc_lookup_call()
    assert encode_content(stamped, origin=_ORIGIN, provider="deepseek-openai") == cc_lookup_call()
    assert encode_content(stamped, origin=_ORIGIN, provider="openai") == _signed_call()


@pytest.mark.parametrize("placeholder", [None, ""], ids=["none", "empty"])
def test_merge_preserves_google_thought_signature_against_placeholder_fragments(placeholder: Any) -> None:
    initial = {"google": {"thought_signature": "sig-valid", "other": "v1"}, "vendor": {"flag": "on"}}
    incoming = {"google": {"thought_signature": placeholder, "other": placeholder}, "vendor": {"flag": placeholder}}
    merged = merge_tool_call_extra_content(initial, incoming)
    assert merged == {
        "google": {"thought_signature": "sig-valid", "other": placeholder},
        "vendor": {"flag": placeholder},
    }

    replaced = merge_tool_call_extra_content(initial, {"google": {"thought_signature": "sig-newer"}})
    assert replaced == {"google": {"thought_signature": "sig-newer", "other": "v1"}, "vendor": {"flag": "on"}}

    filled = merge_tool_call_extra_content(
        {"google": {"thought_signature": placeholder}},
        {"google": {"thought_signature": "sig-valid"}},
    )
    assert filled == {"google": {"thought_signature": "sig-valid"}}


@pytest.mark.parametrize("placeholder", [None, ""], ids=["none", "empty"])
async def test_stream_keeps_google_thought_signature_across_placeholder_argument_fragment(
    placeholder: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = CASES["openai_cc_stream"]
    initial = {"google": {"thought_signature": "sig-valid", "other": "v1"}, "vendor": {"flag": "on"}}
    trailing = {"google": {"thought_signature": placeholder, "other": placeholder}, "vendor": {"flag": placeholder}}
    expected_extra = {
        "google": {"thought_signature": "sig-valid", "other": placeholder},
        "vendor": {"flag": placeholder},
    }
    completion = _completion(cc_lookup_call())
    role, head, *rest = cc_chunks(completion)
    head[1]["choices"][0]["delta"]["tool_calls"][0]["extra_content"] = initial
    rest[0][1]["choices"][0]["delta"]["tool_calls"][0]["extra_content"] = trailing
    reply = sse_reply([role, head, *rest])

    _, followup = await _exchange(monkeypatch, case, _GATEWAY, case.messages(), reply, case.replies[1])
    assert _tool_calls(followup) == [{**cc_lookup_call(), "extra_content": expected_extra}]

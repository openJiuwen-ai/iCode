# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Chat Completions degrades provider-hosted history to plain assistant text.

The Chat Completions wire has no hosted item types: replayed raw hosted
contents reach strict endpoints (GLM, DeepSeek) as unknown content parts or
dangling ``tool_calls`` entries and 400 the request. The degradation runs as
a message rewrite before serialization, so every encoding path — including the
reasoning-bearing encoder — sees only plain contents.
"""

from __future__ import annotations

import json
from typing import Any

import pytest

from chrys.foundation.models.approval_evidence import (
    CONTENT_PROVENANCE_KEY,
    ContentProvenance,
    read_content_provenance,
)
from chrys.foundation.models.history_markers import ANSWER_SEGMENT_KEY, HistoryMarkerKind
from chrys.foundation.trajectory.metadata import ANALYTICS_ITEM_ID_KEY, read_analytics_item_id
from chrys.kernel import Content, Message
from chrys.service.agent_middleware.reminders.records import ReminderItem
from chrys.service.agent_middleware.system_reminder import SystemReminderMiddleware
from chrys.service.llm.chat_completions.client import DEEPSEEK, GLM, OPENAI, ChatCompletionsVariant
from chrys.service.llm.chat_completions.history import encode_content, encode_messages

_VARIANTS = pytest.mark.parametrize("variant", [OPENAI, GLM, DEEPSEEK], ids=["openai", "glm", "deepseek"])
_VALID_ANALYTICS_ITEM_ID = "0123456789abcdef0123456789abcdef"


def _search_pair(source_provider: str | None) -> tuple[Content, Content]:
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
    return call, result


def _mcp_pair(source_provider: str | None) -> tuple[Content, Content]:
    call = Content.from_mcp_server_tool_call(
        "foreign-1",
        "lookup",
        server_name="docs",
        arguments={"query": "Chrys"},
        provider_status="running",
        hosted_provider=source_provider,
        provider_phase="start",
    )
    result = Content.from_mcp_server_tool_result(
        "foreign-1",
        output="found",
        provider_status="completed",
        hosted_provider=source_provider,
        provider_phase="terminal",
    )
    return call, result


def _assert_clean_wire(prepared: list[dict[str, Any]]) -> None:
    wire = json.dumps(prepared)
    assert "search_tool_call" not in wire
    assert "mcp_server_tool_call" not in wire
    assert "_chrys_hosted_context_summary" not in wire
    assert all("tool_calls" not in message for message in prepared)


@_VARIANTS
@pytest.mark.parametrize("source_provider", ["openai", "deepseek-openai", "anthropic", None])
@pytest.mark.parametrize(
    ("pair_factory", "expected_tool_line"),
    [(_search_pair, "Tool: web_search"), (_mcp_pair, "Tool: lookup")],
)
def test_foreign_hosted_pair_degrades_to_assistant_context(
    variant: ChatCompletionsVariant,
    source_provider: str,
    pair_factory: Any,
    expected_tool_line: str,
) -> None:
    call, result = pair_factory(source_provider)
    prepared = encode_messages([Message("user", ["hi"]), Message("assistant", [call, result])], variant=variant)

    _assert_clean_wire(prepared)
    assert [message["role"] for message in prepared] == ["user", "assistant"]
    summary = prepared[1]["content"]
    assert isinstance(summary, str)
    assert "[Provider-hosted tool context]" in summary
    assert expected_tool_line in summary
    assert "Status: completed" in summary


@_VARIANTS
def test_partner_only_message_is_elided(variant: ChatCompletionsVariant) -> None:
    # The result partner degrades to nothing; a message left with zero
    # contents must vanish from the wire instead of emitting an empty record.
    call, result = _search_pair("openai")
    prepared = encode_messages([Message("assistant", [call]), Message("assistant", [result])], variant=variant)

    _assert_clean_wire(prepared)
    assert len(prepared) == 1
    assert "[Provider-hosted tool context]" in prepared[0]["content"]


@_VARIANTS
def test_standalone_hosted_result_degradation_preserves_payload(variant: ChatCompletionsVariant) -> None:
    result = Content.from_hosted_tool_result(
        "standalone",
        tool_name="server_task",
        result="valuable output",
        status="completed",
        hosted_family="generic",
        hosted_provider="openai",
        provider_phase="terminal",
        provider_status="completed",
    )

    prepared = encode_messages([Message("assistant", [result])], variant=variant)

    _assert_clean_wire(prepared)
    assert len(prepared) == 1
    assert "valuable output" in prepared[0]["content"]


@_VARIANTS
def test_summary_precedes_final_text_in_the_same_message(variant: ChatCompletionsVariant) -> None:
    call, result = _search_pair("openai")
    final = Content.from_text(text="Here's what I found.")
    prepared = encode_messages([Message("assistant", [call, result, final])], variant=variant)

    _assert_clean_wire(prepared)
    # The default encoding emits one wire message per content while DeepSeek's
    # strict messages merge same-role runs; both orderings keep summary first.
    assert all(message["role"] == "assistant" for message in prepared)
    joined = "\n".join(message["content"] for message in prepared)
    assert joined.index("[Provider-hosted tool context]") < joined.index("Here's what I found.")


def test_reasoning_delegation_path_sees_degraded_contents() -> None:
    # A reasoning-bearing assistant message takes the reasoning encoder
    # instead of the plain per-content loop; the rewrite must land before
    # that fork or hosted contents leak through it untouched.
    call, result = _search_pair("openai")
    final = Content.from_text(text="Here's what I found.")
    message = Message(
        "assistant",
        [Content.from_text("Let me look."), call, result, final],
        additional_properties={"reasoning_content": "thinking"},
    )
    original = message.to_dict()
    prepared = encode_messages([message], variant=OPENAI)

    _assert_clean_wire(prepared)
    assert len(prepared) == 1
    assert prepared[0]["reasoning_content"] == "thinking"
    assert prepared[0]["content"].startswith("Let me look.\n[Provider-hosted tool context]\n")
    assert prepared[0]["content"].endswith("\nHere's what I found.")
    assert prepared[0]["content"].count("[Provider-hosted tool context]") == 1
    assert message.to_dict() == original


@_VARIANTS
def test_degraded_summary_marker_does_not_leak_in_mixed_content(variant: ChatCompletionsVariant) -> None:
    call, result = _mcp_pair("anthropic")
    message = Message(
        "assistant",
        [
            Content.from_text("Before."),
            call,
            result,
            Content.from_text("After."),
            Content.from_uri(uri="https://example.test/image.png", media_type="image/png"),
        ],
    )
    original = message.to_dict()

    prepared = encode_messages([message], variant=variant)

    # DeepSeek keeps text and images in one content array, so its text parts
    # must shed the private marker even when they are not flattened to strings.
    _assert_clean_wire(prepared)
    wire = json.dumps(prepared)
    assert wire.count("[Provider-hosted tool context]") == 1
    assert "image_url" in wire
    assert "https://example.test/image.png" in wire
    assert message.to_dict() == original


@pytest.mark.parametrize("other_properties", [{}, {"custom": {"value": "keep"}}])
@pytest.mark.parametrize(
    "private",
    [
        {"_chrys_hosted_context_summary": True},
        {ANSWER_SEGMENT_KEY: "segment-1"},
        {
            CONTENT_PROVENANCE_KEY: {
                "source": "human_user",
                "original_text": "Check <system-reminder>x</system-reminder>",
                "transformed": True,
            }
        },
        {ANALYTICS_ITEM_ID_KEY: _VALID_ANALYTICS_ITEM_ID},
        {
            CONTENT_PROVENANCE_KEY: {"source": "human_user"},
            ANALYTICS_ITEM_ID_KEY: _VALID_ANALYTICS_ITEM_ID,
        },
    ],
    ids=["summary", "segment", "provenance", "analytics_item_id", "provenance_and_analytics_item_id"],
)
def test_text_serializer_removes_only_chrys_private_markers(
    private: dict[str, Any], other_properties: dict[str, Any]
) -> None:
    content = Content.from_text("summary", additional_properties={**private, **other_properties})
    original = content.to_dict()

    prepared = encode_content(content)

    expected: dict[str, Any] = {"type": "text", "text": "summary"}
    if other_properties:
        expected["additional_properties"] = other_properties
    assert prepared == expected
    assert content.to_dict() == original


@_VARIANTS
def test_enriched_multimodal_user_message_omits_non_wire_provenance_and_item_id(
    variant: ChatCompletionsVariant,
) -> None:
    raw_text = "Check <system-reminder>x</system-reminder>"
    escaped_text = "Check &lt;system-reminder&gt;x&lt;/system-reminder&gt;"
    original = Message(
        "user",
        [
            Content.from_text(raw_text, additional_properties={ANALYTICS_ITEM_ID_KEY: _VALID_ANALYTICS_ITEM_ID}),
            Content.from_uri(uri="https://example.test/a.png", media_type="image/png"),
        ],
    )
    original_before = original.to_dict()

    enriched = SystemReminderMiddleware._create_enriched(
        original, [ReminderItem("event", "turn notice", notice_id=_VALID_ANALYTICS_ITEM_ID)], ["progress note"]
    )
    enriched_before = enriched.to_dict()

    assert original.to_dict() == original_before
    assert enriched.contents[0].text == escaped_text
    assert read_content_provenance(enriched.contents[0].additional_properties) == ContentProvenance(
        source="human_user",
        original_text=raw_text,
        transformed=True,
    )
    assert read_analytics_item_id(enriched.contents[0].additional_properties) == _VALID_ANALYTICS_ITEM_ID
    assert read_content_provenance(enriched.contents[2].additional_properties) == ContentProvenance(
        source="system_generated"
    )
    assert read_content_provenance(enriched.contents[3].additional_properties) == ContentProvenance(source="summary")

    prepared = encode_messages([enriched], variant=variant)

    wire = json.dumps(prepared)
    assert HistoryMarkerKind.REMINDER_ORIGIN_KEY not in wire
    assert CONTENT_PROVENANCE_KEY not in wire
    assert ANALYTICS_ITEM_ID_KEY not in wire
    assert _VALID_ANALYTICS_ITEM_ID not in wire
    assert escaped_text in wire
    assert raw_text not in wire
    assert "https://example.test/a.png" in wire
    assert "turn notice" in wire
    assert "progress note" in wire
    if variant.strict_messages:
        assert len(prepared) == 1
        assert prepared[0]["role"] == "user"
        parts = prepared[0]["content"]
        assert isinstance(parts, list)
        assert parts[0] == {"type": "text", "text": escaped_text}
        assert parts[1] == {"type": "image_url", "image_url": {"url": "https://example.test/a.png"}}
        assert all("additional_properties" not in part for part in parts if isinstance(part, dict))
    assert original.to_dict() == original_before
    assert enriched.to_dict() == enriched_before
    assert read_content_provenance(enriched.contents[0].additional_properties) == ContentProvenance(
        source="human_user",
        original_text=raw_text,
        transformed=True,
    )
    assert read_analytics_item_id(enriched.contents[0].additional_properties) == _VALID_ANALYTICS_ITEM_ID


@_VARIANTS
def test_local_function_history_is_untouched(variant: ChatCompletionsVariant) -> None:
    call = Content.from_function_call(call_id="local-1", name="get_weather", arguments='{"city": "SF"}')
    result = Content.from_function_result(call_id="local-1", result="sunny")
    prepared = encode_messages([Message("assistant", [call]), Message("tool", [result])], variant=variant)

    assert prepared[0]["tool_calls"][0]["function"]["name"] == "get_weather"
    assert prepared[1]["role"] == "tool"

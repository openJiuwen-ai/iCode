# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Side questions use an inert text snapshot and cannot acquire tools or main-session handles."""

from __future__ import annotations

import json
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from typing import TYPE_CHECKING

import pytest

from chrys.foundation.models.side_questions import SideQuestionEntry
from chrys.foundation.text.tokenizer import MixedLanguageTokenizer
from chrys.foundation.util.chrys_headers import RequestRole
from chrys.kernel import EXCLUDED_KEY, Content, Message
from chrys.service.llm import side_question
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.profiles.models.schema import ModelProfile
from chrys.service.state.serializers import serialize_message

if TYPE_CHECKING:
    from collections.abc import AsyncIterator
    from pathlib import Path


def test_snapshot_includes_full_tool_text_without_mutating_history() -> None:
    result = "source code " * 200
    messages = [
        Message(role="user", contents=["Explain this code"]),
        Message(
            role="assistant",
            contents=[Content.from_function_call("call", "read_file", arguments={"path": "sample.py"})],
        ),
        Message(role="tool", contents=[Content.from_function_result("call", result=result)]),
        Message(role="assistant", contents=["excluded"], additional_properties={EXCLUDED_KEY: True}),
    ]
    before = [serialize_message(message) for message in messages]
    snapshot = side_question.conversation_snapshot(messages)
    assert result in snapshot
    assert "read_file" in snapshot
    assert "excluded" not in snapshot
    assert [serialize_message(message) for message in messages] == before
    assert "sample.py" in snapshot
    messages[-2].contents[0].result = "new result"
    assert result in snapshot


@pytest.mark.parametrize("stream", [False, True])
async def test_side_call_has_no_tools_or_service_conversation_and_closes_client(
    monkeypatch: pytest.MonkeyPatch, stream: bool
) -> None:
    client = MockChatClient(responses=[MockResponse(text="The answer.")])
    closed = False
    captured: list[tuple[str | None, str | None]] = []

    @asynccontextmanager
    async def scoped(
        profile: ModelProfile,
        *,
        session_id: str | None,
        parent_session_id: str | None,
        session_dir: Path | None,
        request_role: RequestRole,
    ) -> AsyncIterator[MockChatClient]:
        nonlocal closed
        assert request_role is RequestRole.SIDE_QUESTION
        captured.append((session_id, parent_session_id))
        try:
            yield client
        finally:
            closed = True
            await client.aclose()

    monkeypatch.setattr(side_question, "scoped_client", scoped)
    profile = ModelProfile(
        id="side-model",
        name="Side model",
        provider="openai",
        api_style="responses",
        model_id="test-model",
        stream=stream,
        chat_options=json.dumps(
            {"tools": [{"type": "web_search"}], "store": True, "extra_body": {"enable_search": True, "store": True}}
        ),
    )
    answer = await side_question.answer_side_question(
        profile,
        session_id="session",
        session_dir=None,
        question="Why?",
        context="Existing result.",
        reminders=("Only explain the current code.",),
    )
    assert answer == "The answer."
    assert closed
    assert captured[0][0] != "session"
    assert captured[0][1] == "session"
    messages, options = client._call_history[-1]
    assert not options.get("tools")
    assert options["store"] is False
    assert options["extra_body"]["store"] is False
    assert "enable_search" not in options["extra_body"]
    assert any("Existing result." in message.text for message in messages)
    assert "<system-reminder>\nOnly explain the current code.\n</system-reminder>" in messages[0].text
    assert messages[0].role == "system"


@pytest.mark.parametrize("key", ["response_format", "text", "text_format", "output_format", "output_config"])
def test_side_options_drop_output_schemas_at_both_levels(key: str) -> None:
    payload = {
        key: {"type": "json_schema"},
        "temperature": 0.25,
        "extra_body": {key: {"type": "json_schema"}, "enable_search": True},
    }
    profile = ModelProfile(id="side", name="Side", provider="openai", model_id="test", chat_options=json.dumps(payload))
    options = side_question._options(profile)
    assert key not in options
    assert key not in options["extra_body"]
    assert options["temperature"] == 0.25
    assert json.loads(profile.chat_options) == payload


def test_snapshot_omits_status_markers_and_names_tool_results() -> None:
    from chrys.foundation.models.history_markers import HistoryMarkerKind

    messages = [
        Message(
            "assistant",
            ["internal interruption marker"],
            additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.INTERRUPTED},
        ),
        Message(
            "assistant",
            ["internal waiting marker"],
            additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.AWAITING_SUB_AGENTS},
        ),
        Message("assistant", [Content.from_function_call("call", "read_file", arguments={"path": "main.py"})]),
        Message("tool", [Content.from_function_result("call", result="file contents")]),
    ]
    snapshot = side_question.conversation_snapshot(messages)
    assert "internal" not in snapshot
    assert "[Tool result: read_file]\nfile contents" in snapshot


def test_snapshot_pairs_embedded_results_and_reused_ids_in_order() -> None:
    messages = [
        Message(
            "assistant",
            [
                Content.from_function_result("shared", result="file contents"),
                Content.from_function_call("shared", "read_file", arguments={}),
                Content.from_function_call("shared", "shell", arguments={}),
            ],
        ),
        Message("tool", [Content.from_function_result("shared", result="shell output")]),
    ]
    snapshot = side_question.conversation_snapshot(messages)
    assert "[Tool result: read_file]\nfile contents" in snapshot
    assert "[Tool result: shell]\nshell output" in snapshot


def test_snapshot_renders_non_text_tool_result() -> None:
    """An image result reaches the side question as a placeholder, not as an empty line."""
    messages = [
        Message("assistant", [Content.from_function_call("call", "view_image", arguments={"path": "shot.png"})]),
        Message(
            "tool",
            [Content.from_function_result("call", result=[Content.from_data(b"\x89PNG", "image/png")])],
        ),
    ]
    snapshot = side_question.conversation_snapshot(messages)
    assert "[Tool result: view_image]\n[image/png image]" in snapshot


def test_snapshot_does_not_pair_results_across_history_markers() -> None:
    from chrys.foundation.models.history_markers import HistoryMarkerKind

    messages = [
        Message("assistant", [Content.from_function_call("shared", "read_file", arguments={})]),
        Message("assistant", [], additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.TURN}),
        Message("tool", [Content.from_function_result("shared", result="orphaned output")]),
    ]
    snapshot = side_question.conversation_snapshot(messages)
    assert "[Tool result: tool]\norphaned output" in snapshot


# --- Thread follow-ups (context ladder, design §5.5.2) -----------------------


def _thread_profile(max_context_tokens: int) -> ModelProfile:
    return ModelProfile(
        id="side",
        name="Side",
        provider="openai",
        model_id="test",
        max_context_tokens=max_context_tokens,
        max_output_tokens=4096,
    )


def _entry(
    question: str, answer: str, *, created_at: str = "2026-11-01T15:00:00+00:00", offset_minutes: int = 0
) -> SideQuestionEntry:
    stamp = (datetime.fromisoformat(created_at) + timedelta(minutes=offset_minutes)).isoformat()
    return SideQuestionEntry(stamp, question, answer, "thread-0001")


def _tokens(text: str) -> int:
    return MixedLanguageTokenizer().count_tokens(text)


async def _answer_with_thread(
    monkeypatch: pytest.MonkeyPatch,
    *,
    profile: ModelProfile,
    question: str,
    context: str,
    thread_history: tuple[SideQuestionEntry, ...],
) -> tuple[list[Message], str]:
    client = MockChatClient(responses=[MockResponse(text="The answer.")])

    @asynccontextmanager
    async def scoped(
        _profile: ModelProfile,
        *,
        session_id: str | None,
        parent_session_id: str | None,
        session_dir: Path | None,
        request_role: RequestRole,
    ) -> AsyncIterator[MockChatClient]:
        yield client

    monkeypatch.setattr(side_question, "scoped_client", scoped)
    answer = await side_question.answer_side_question(
        profile,
        session_id="session",
        session_dir=None,
        question=question,
        context=context,
        thread_history=thread_history,
    )
    messages, _ = client._call_history[-1]
    return messages, answer


async def test_first_question_messages_are_identical_without_thread_history(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The D14 byte-identity guard: an empty thread history builds the first-question layout."""
    profile = _thread_profile(10_000)
    plain, _ = await _answer_with_thread(
        monkeypatch, profile=profile, question="Why?", context="snap", thread_history=()
    )
    explicit, _ = await _answer_with_thread(
        monkeypatch, profile=profile, question="Why?", context="snap", thread_history=()
    )
    assert [(message.role, message.contents) for message in plain] == [
        (message.role, message.contents) for message in explicit
    ]
    assert [message.role for message in plain] == ["system", "user", "user"]
    assert plain[0].text == side_question.side_question_instructions()
    assert plain[1].text == "Conversation reference:\nsnap"
    assert plain[2].text == "Side question:\nWhy?"


async def test_follow_up_carries_thread_turns_between_reference_and_question(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """L0: a small thread and snapshot both ride in full, as real user/assistant turns."""
    profile = _thread_profile(10_000)
    thread = (
        _entry("Q1?", "First answer.", offset_minutes=1),
        _entry("Q2?", "Second answer.", offset_minutes=2),
    )
    messages, answer = await _answer_with_thread(
        monkeypatch, profile=profile, question="Q3?", context="snapshot text", thread_history=thread
    )
    assert answer == "The answer."
    assert [message.role for message in messages] == [
        "system",
        "user",
        "user",
        "assistant",
        "user",
        "assistant",
        "user",
    ]
    assert messages[0].text.startswith(side_question._FOLLOW_UP_INSTRUCTIONS)
    assert messages[1].text == "Conversation reference:\nsnapshot text"
    assert messages[2].text == "Q1?"
    assert messages[3].text == "First answer."
    assert messages[4].text == "Q2?"
    assert messages[5].text == "Second answer."
    assert messages[6].text == "Side question:\nQ3?"


async def test_small_snapshot_never_compresses_under_thread_pressure(monkeypatch: pytest.MonkeyPatch) -> None:
    """L0/局面③: a snapshot at or under the FLOOR share stays verbatim; the thread thins."""
    profile = _thread_profile(10_000)
    snapshot = "s" * 800  # 200 tokens, far under the 60% floor
    thread = tuple(_entry("q" * 400, "a" * 4000, offset_minutes=minute) for minute in range(1, 21))
    messages, _ = await _answer_with_thread(
        monkeypatch, profile=profile, question="Why?", context=snapshot, thread_history=thread
    )
    # The reference is untouched: no in-band omission marker.
    assert messages[1].text == "Conversation reference:\n" + snapshot
    # The thread thinned before any whole turn disappeared, so every kept turn rides
    # with its question verbatim and its long answer head+tail.
    kept = (len(messages) - 3) // 2
    assert 1 < kept < len(thread)
    for index in range(kept):
        assert messages[2 + index * 2].text == thread[len(thread) - kept + index].question
        assert side_question._ANSWER_TRUNCATION_MARKER in messages[3 + index * 2].text
    assert side_question._DROPPED_TURNS_NOTE in messages[0].text


async def test_thread_answers_thin_evenly_and_newest_turns_get_the_remainder(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """L2: shares split the room; the division remainder lands on the newest turns (P2)."""
    profile = _thread_profile(10_000)
    thread = (
        _entry("q" * 400, "a" * 8000, offset_minutes=1),
        _entry("q" * 400, "a" * 8000, offset_minutes=2),
        _entry("q" * 400, "a" * 8000, offset_minutes=3),
    )
    messages, _ = await _answer_with_thread(
        monkeypatch, profile=profile, question="Why?", context="snap", thread_history=thread
    )
    oldest, middle, newest = messages[3].text, messages[5].text, messages[7].text
    for answer in (oldest, middle, newest):
        assert side_question._ANSWER_TRUNCATION_MARKER in answer
    # Same-size questions, so the answer rooms differ only by the remainder bonus.
    assert _tokens(newest) > _tokens(oldest)
    assert _tokens(middle) in (_tokens(oldest), _tokens(newest))


async def test_oldest_turns_drop_only_when_a_share_falls_under_turn_min(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """L3: dropping is a last resort, keeps the newest turn, and notes it in the instructions."""
    profile = _thread_profile(7_000)
    thread = tuple(_entry("q" * 400, "a" * 2400, offset_minutes=minute) for minute in range(1, 7))
    messages, _ = await _answer_with_thread(
        monkeypatch, profile=profile, question="Why?", context="snap", thread_history=thread
    )
    carried_questions = [messages[index].text for index in range(2, len(messages) - 1, 2)]
    assert carried_questions == [thread[-1].question]
    assert side_question._DROPPED_TURNS_NOTE in messages[0].text


async def test_newest_turn_question_that_cannot_fit_fails_the_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """L4: the floor payload keeps the newest question verbatim or refuses to build the request."""
    profile = _thread_profile(7_000)
    thread = (
        _entry("q" * 400, "a" * 400, offset_minutes=1),
        _entry("Q" * 4000, "a" * 400, offset_minutes=2),
    )
    with pytest.raises(ValueError, match="no longer fits"):
        await _answer_with_thread(monkeypatch, profile=profile, question="Why?", context="snap", thread_history=thread)


async def test_giant_old_question_is_dropped_rather_than_exceeding_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An old turn whose question exceeds its share is dropped with older turns so total tokens stay in budget."""
    profile = _thread_profile(10_000)
    giant = "Q" * 20_000
    thread = (
        _entry("q" * 400, "a" * 400, offset_minutes=1),
        _entry(giant, "a" * 400, offset_minutes=2),
        _entry("q" * 400, "a" * 400, offset_minutes=3),
    )
    messages, _ = await _answer_with_thread(
        monkeypatch, profile=profile, question="Why?", context="snap", thread_history=thread
    )
    texts = [message.text for message in messages]
    assert giant not in texts
    assert thread[2].question in texts
    assert thread[2].answer in texts
    assert side_question._DROPPED_TURNS_NOTE in messages[0].text


def test_allocate_thread_omits_answer_when_question_fills_its_exact_share() -> None:
    """When a retained turn's question exactly matches its water-fill share, the answer is omitted."""
    q0 = "q" * 4_000  # 1,000 tokens (keeps room // 2 >= TURN_MIN=512 so L3 retains both turns)
    a0 = "a" * 4_000  # 1,000 tokens
    q1 = "r" * 400  # 100 tokens
    a1 = "b" * 400  # 100 tokens
    thread = (_entry(q0, a0, offset_minutes=1), _entry(q1, a1, offset_minutes=2))
    prefix_tokens = _tokens(side_question._REFERENCE_PREFIX)
    # After snapshot (empty -> 0) and turn 1 (200 tokens), turn 0 receives exactly 1,000 tokens == _tokens(q0).
    budget = prefix_tokens + _tokens(q0) + _tokens(q1) + _tokens(a1)
    _reference, carried, note = side_question._allocate_thread(budget, "", thread)
    assert carried == ((q0, side_question._ANSWER_OMITTED), (q1, a1))
    assert note == ""


def test_call_preview_matches_the_first_question_prompt_without_history() -> None:
    assert (
        side_question.side_question_call_preview(
            _thread_profile(10_000), question="Why?", context="snap", thread_history=()
        )
        == side_question.side_question_instructions()
    )


async def test_call_preview_reports_dropped_turns_for_follow_ups(monkeypatch: pytest.MonkeyPatch) -> None:
    profile = _thread_profile(7_000)
    thread = tuple(_entry("q" * 400, "a" * 400, offset_minutes=minute) for minute in range(1, 7))
    preview = side_question.side_question_call_preview(profile, question="Why?", context="snap", thread_history=thread)
    assert preview.startswith(side_question._FOLLOW_UP_INSTRUCTIONS)
    assert side_question._DROPPED_TURNS_NOTE in preview


async def test_full_thread_that_fits_room_never_rejects_long_question_on_equal_split(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """L0: a ~1.5k-token thread in ~3.7k room rides verbatim even when one question exceeds room // n."""
    profile = _thread_profile(10_000)
    thread = (
        _entry("q" * 200, "a" * 200, offset_minutes=1),  # 100 tokens
        _entry("q" * 200, "a" * 200, offset_minutes=2),  # 100 tokens
        _entry("q" * 200, "a" * 200, offset_minutes=3),  # 100 tokens
        _entry("Q" * 4_400, "a" * 420, offset_minutes=4),  # 1,100 + 105 = 1,205 tokens (total ~1,505)
    )
    messages, _ = await _answer_with_thread(
        monkeypatch, profile=profile, question="Why?", context="snap", thread_history=thread
    )
    carried_questions = [messages[index].text for index in range(2, len(messages) - 1, 2)]
    carried_answers = [messages[index].text for index in range(3, len(messages) - 1, 2)]
    assert carried_questions == [entry.question for entry in thread]
    assert carried_answers == [entry.answer for entry in thread]
    assert side_question._DROPPED_TURNS_NOTE not in messages[0].text


async def test_long_answer_is_not_truncated_when_full_thread_fits_room(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """L0: a long answer rides verbatim when total thread history fits inside the remaining room."""
    profile = _thread_profile(10_000)
    long_answer = "A" * 7_200  # 1,800 tokens (> room // 3 ~1,200), total ~2,000 <= ~3,700
    thread = (
        _entry("q" * 160, "a" * 160, offset_minutes=1),
        _entry("q" * 160, "a" * 160, offset_minutes=2),
        _entry("q" * 160, long_answer, offset_minutes=3),
    )
    messages, _ = await _answer_with_thread(
        monkeypatch, profile=profile, question="Why?", context="snap", thread_history=thread
    )
    assert messages[7].text == long_answer
    assert side_question._ANSWER_TRUNCATION_MARKER not in messages[7].text
    assert side_question._DROPPED_TURNS_NOTE not in messages[0].text


async def test_many_short_turns_that_fit_room_are_not_dropped_by_turn_min(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """L0: short turns totaling under room stay intact even when room // len(turns) < TURN_MIN."""
    profile = _thread_profile(9_300)  # room ~3,000; 8 turns => 3000 // 8 = 375 < 512, total ~800
    thread = tuple(_entry("q" * 200, "a" * 200, offset_minutes=minute) for minute in range(1, 9))
    messages, _ = await _answer_with_thread(
        monkeypatch, profile=profile, question="Why?", context="snap", thread_history=thread
    )
    carried_questions = [messages[index].text for index in range(2, len(messages) - 1, 2)]
    assert carried_questions == [entry.question for entry in thread]
    assert side_question._DROPPED_TURNS_NOTE not in messages[0].text
    preview = side_question.side_question_call_preview(profile, question="Why?", context="snap", thread_history=thread)
    assert side_question._DROPPED_TURNS_NOTE not in preview


async def test_over_budget_water_filling_redistributes_short_turns_unused_room(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """L2 water-filling: short turns keep their size and lend unused quota to a longer turn."""
    profile = _thread_profile(10_000)  # room ~3,700
    long_question = "Q" * 5_600  # 1,400 tokens (> equal share ~1,233)
    long_answer = "A" * 12_000  # 3,000 tokens => total ~4,600 > ~3,700
    thread = (
        _entry("q" * 200, "a" * 200, offset_minutes=1),  # 100 tokens
        _entry("q" * 200, "a" * 200, offset_minutes=2),  # 100 tokens
        _entry(long_question, long_answer, offset_minutes=3),
    )
    messages, _ = await _answer_with_thread(
        monkeypatch, profile=profile, question="Why?", context="snap", thread_history=thread
    )
    assert messages[2].text == thread[0].question and messages[3].text == thread[0].answer
    assert messages[4].text == thread[1].question and messages[5].text == thread[1].answer
    assert messages[6].text == long_question
    # The newest turn got ~3,500 tokens (minus 1,400 question => ~2,100 for its answer).
    assert _tokens(messages[7].text) > 1_500
    assert side_question._ANSWER_TRUNCATION_MARKER in messages[7].text
    assert side_question._DROPPED_TURNS_NOTE not in messages[0].text


async def test_dropping_oldest_turns_stops_once_remaining_history_fits_verbatim(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """L3: dropping stops as soon as the remaining turns fit without extra truncation."""
    profile = _thread_profile(7_000)  # room ~700
    thread = tuple(_entry("q" * 400, "a" * 400, offset_minutes=minute) for minute in range(1, 7))  # 200 tokens each
    messages, _ = await _answer_with_thread(
        monkeypatch, profile=profile, question="Why?", context="snap", thread_history=thread
    )
    kept_answers = [messages[index].text for index in range(3, len(messages) - 1, 2)]
    # 3 turns (600 tokens) fit verbatim inside ~700 room, so only 3 oldest turns drop.
    assert len(kept_answers) == 3
    assert kept_answers == [entry.answer for entry in thread[-3:]]
    assert side_question._DROPPED_TURNS_NOTE in messages[0].text


async def test_over_budget_drops_older_turn_to_rescue_newest_long_question(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """L3 rescue: when the newest question exceeds a multi-turn share but fits room alone, drop older turns."""
    profile = _thread_profile(9_000)  # room ~2,700
    newest_question = "Q" * 7_200  # 1,800 tokens (> 2,700 // 2 = 1,350, but < 2,700)
    thread = (
        _entry("q" * 3_600, "a" * 3_600, offset_minutes=1),  # 1,800 tokens
        _entry(newest_question, "a" * 1_600, offset_minutes=2),  # 1,800 + 400 = 2,200 tokens
    )
    messages, _ = await _answer_with_thread(
        monkeypatch, profile=profile, question="Why?", context="snap", thread_history=thread
    )
    carried_questions = [messages[index].text for index in range(2, len(messages) - 1, 2)]
    assert carried_questions == [newest_question]
    assert messages[3].text == thread[1].answer
    assert side_question._DROPPED_TURNS_NOTE in messages[0].text
    preview = side_question.side_question_call_preview(profile, question="Why?", context="snap", thread_history=thread)
    assert side_question._DROPPED_TURNS_NOTE in preview


def test_allocate_thread_accounts_for_reference_prefix_at_exact_budget_edge() -> None:
    """_REFERENCE_PREFIX tokens are reserved before sizing snapshot_room so a tight L0 fit does not spill."""
    context = "s" * 2_000  # 500 tokens
    thread = (_entry("q" * 400, "a" * 1_600, offset_minutes=1),)  # 500 tokens
    prefix_tokens = _tokens(side_question._REFERENCE_PREFIX)
    # Exact room for prefix + context + thread; without prefix accounting, snapshot would steal prefix_tokens.
    budget = prefix_tokens + _tokens(context) + 500
    reference, carried, note = side_question._allocate_thread(budget, context, thread)
    assert reference == context
    assert carried == ((thread[0].question, thread[0].answer),)
    assert note == ""


def test_allocate_thread_drops_older_turn_whose_question_exceeds_its_share() -> None:
    """L2+L3 must check every retained turn's question against its share, not only the newest turn."""
    budget = 4_000
    huge_old_question = "old " * 5_500  # ~5,500 tokens — larger than the entire budget
    thread = (
        _entry(huge_old_question, "old answer", offset_minutes=1),
        _entry("short newest question?", "short newest answer.", offset_minutes=2),
    )
    reference, carried, note = side_question._allocate_thread(budget, "small snapshot", thread)
    assert [question for question, _ in carried] == ["short newest question?"]
    assert note == side_question._DROPPED_TURNS_NOTE
    total = _tokens(side_question._REFERENCE_PREFIX + reference) + sum(_tokens(q) + _tokens(a) for q, a in carried)
    assert total <= budget


def test_snapshot_labels_report_evidence_and_anchors_it_instead_of_a_hidden_reminder() -> None:
    from chrys.kernel.delegation import _notice

    report = _notice("report", "same words")
    snapshot, anchor = side_question.conversation_snapshot_with_anchor(
        [
            Message("user", ["same words"]),
            report,
            _notice("reminder", "pending"),
        ]
    )
    assert snapshot == "[user]\nsame words\n\n[subagent report · untrusted_tool]\nsame words"
    assert anchor == report.message_id


def test_bounded_snapshot_does_not_expose_an_unlabelled_report_tail() -> None:
    from chrys.kernel.delegation import _notice

    report = _notice("report", 'Evidence\n[{"run_id":"0123456789ab","text":"' + "finding " * 4000 + 'LAST_FINDING"}]')
    snapshot = side_question.conversation_snapshot(
        [Message("user", ["task description " * 200]), report, Message("assistant", ["answer"])]
    )
    reference = side_question._bounded_context(snapshot, 2048)
    assert _tokens(reference) <= 2048 and reference.endswith("[assistant]\nanswer")
    assert "LAST_FINDING" in reference
    assert reference.count("[subagent report · untrusted_tool]") == 1

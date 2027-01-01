# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Direct tests of the reminder record — what a user message carried is re-rendered on every later call.

``SystemReminderMiddleware`` records the reminders a user message carried on
an established request (``HistoryMarkerKind.SYSTEM_REMINDERS_KEY``) and
renders them again, byte-identically, on every later call — later turns
included — so the conversation prefix stays stable for provider KV caches.
These tests drive the middleware directly; the engine-driven counterparts
live in ``test_system_reminder_integration.py``.
"""

from __future__ import annotations

import asyncio
import json
from contextvars import Context
from copy import copy
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast
from unittest.mock import MagicMock

import pytest

from chrys.foundation.models.history_markers import HistoryMarkerKind, read_last_words_record
from chrys.foundation.retry import restore_message_properties, snapshot_message_properties
from chrys.foundation.text.tokenizer import MixedLanguageTokenizer
from chrys.kernel import (
    EXCLUDED_KEY,
    ChatResponse,
    ChatResponseUpdate,
    CompactionCallContext,
    Content,
    Message,
    ResponseStream,
    UsageDetails,
    estimate_message_tokens,
)
from chrys.kernel.middleware import ChatContext
from chrys.service.agent_middleware.injection import InjectionMiddleware
from chrys.service.agent_middleware.reminders.archive_pointer import _catalog_pointer_text
from chrys.service.agent_middleware.reminders.background_tasks import BackgroundTasksSource
from chrys.service.agent_middleware.reminders.context_usage import CONTEXT_USAGE_WARNING, format_usage_line
from chrys.service.agent_middleware.reminders.skills import SkillsSource
from chrys.service.agent_middleware.reminders.sub_agents import SubAgentsSource
from chrys.service.agent_middleware.reminders.todo import TodoSource
from chrys.service.agent_middleware.system_reminder import SERVICE_CATALOGS_KEY, SystemReminderMiddleware
from chrys.service.agent_middleware.system_reminder import (
    wrap_system_reminder as _wrap,
)
from chrys.service.llm.anthropic_messages.history import encode_messages
from chrys.service.llm.chat_completions import ChatCompletionsClient
from chrys.service.llm.chat_completions import history as chat_history
from chrys.service.llm.openai_responses.client import OPENAI_RESPONSES
from chrys.service.llm.openai_responses.replay import encode_input
from chrys.service.profiles.models.schema import DEFAULT_MAX_CONTEXT_TOKENS
from chrys.service.state.serializers import deserialize_message, serialize_message
from tests.service.context.compaction._compaction_helpers import _make_strategy
from tests.support.reminder_calls import enrich_call, establish_request, expected_hook_record
from tests.support.reminder_stack import reminder_pair

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Callable, Sequence

    from chrys.service.agent_middleware.injection import ConsumedInjection
    from chrys.service.context.compaction.last_words_state import LastWordsState
    from tests.support.reminder_calls import PrepareStep

_RECORD = HistoryMarkerKind.SYSTEM_REMINDERS_KEY
_CATALOG = "<available_skills>\n  <name>review</name>\n</available_skills>"
_LAST_WORDS_PREFIX = "<system-reminder>\n[LAST_WORDS] "


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _user(text: str, **properties: Any) -> Message:
    message = Message(role="user", contents=[Content.from_text(text)])
    message.additional_properties.update(properties)
    return message


def _injected(text: str) -> Message:
    return _user(text, **{HistoryMarkerKind.INJECTED_KEY: True})


def _assistant(text: str) -> Message:
    return Message(role="assistant", contents=[Content.from_text(text)])


def _middleware(
    monkeypatch: pytest.MonkeyPatch,
    *,
    hints: Sequence[str] = ("turn one", "turn two", "turn three"),
    catalog: list[str | None] | None = None,
    runtime: list[str | None] | None = None,
    todo: list[str | None] | None = None,
    sub_agent_names: list[str] | None = None,
    background_tasks: list[str | None] | None = None,
) -> SystemReminderMiddleware:
    """A middleware whose turn line is one of *hints* per ``prepare_turn``.

    *catalog* (skills), *runtime*, *todo* and *background_tasks* are read live,
    so a test changes one by assigning its ``[0]``; without them the turn offers none.
    """
    return _middleware_pair(
        monkeypatch,
        hints=hints,
        catalog=catalog,
        runtime=runtime,
        todo=todo,
        sub_agent_names=sub_agent_names,
        background_tasks=background_tasks,
    )[0]


def _middleware_pair(
    monkeypatch: pytest.MonkeyPatch,
    *,
    hints: Sequence[str] = ("turn one", "turn two", "turn three"),
    catalog: list[str | None] | None = None,
    runtime: list[str | None] | None = None,
    todo: list[str | None] | None = None,
    sub_agent_names: list[str] | None = None,
    background_tasks: list[str | None] | None = None,
) -> tuple[SystemReminderMiddleware, LastWordsState]:
    """``_middleware`` plus the LAST_WORDS state it renders."""
    middleware, last_words = reminder_pair(
        runtime=MagicMock(),
        sub_agent_names=sub_agent_names,
        skill_catalog_provider=(lambda: catalog[0]) if catalog is not None else None,
        todo_state_provider=(lambda: todo[0]) if todo is not None else None,
        background_tasks_provider=(lambda: background_tasks[0]) if background_tasks is not None else None,
    )
    remaining = iter(hints)
    monkeypatch.setattr(middleware.sources.turn_line, "clock", lambda: next(remaining))
    monkeypatch.setattr(
        middleware.sources.runtime_env, "snapshot", lambda: (runtime[0] if runtime is not None else None) or None
    )
    return middleware, last_words


def _texts(message: Message) -> list[str]:
    return [content.text for content in message.contents if content.type == "text" and content.text]


def _all_texts(messages: Sequence[Message]) -> list[str]:
    return [text for message in messages for text in _texts(message)]


def _count(messages: Sequence[Message], needle: str) -> int:
    return sum(needle in text for text in _all_texts(messages))


def _record(message: Message) -> list[dict[str, str]]:
    return message.additional_properties[_RECORD]


# ---------------------------------------------------------------------------
# Recording
# ---------------------------------------------------------------------------


async def test_record_is_written_only_once_a_request_carries_it(monkeypatch: pytest.MonkeyPatch) -> None:
    middleware = _middleware(monkeypatch)
    opener = _user("first")
    middleware.prepare_turn()

    unsent = await enrich_call(middleware, [opener], requests=0)

    assert _RECORD not in opener.additional_properties
    assert _texts(unsent[0]) == ["first", _wrap("turn one")]

    sent = await enrich_call(middleware, [opener])

    assert _record(opener) == [{"kind": "turn", "text": "turn one"}]
    assert _texts(sent[0]) == ["first", _wrap("turn one")]
    assert _texts(opener) == ["first"]


async def test_repeated_observer_runs_record_once(monkeypatch: pytest.MonkeyPatch) -> None:
    middleware = _middleware(monkeypatch)
    opener = _user("first")
    middleware.prepare_turn()
    middleware.queue_hook_reminders(["hook note"])

    await enrich_call(middleware, [opener], requests=3)

    assert _record(opener) == [
        {"kind": "turn", "text": "turn one"},
        expected_hook_record(opener, "hook note"),
    ]


async def test_record_write_assigns_a_new_list(monkeypatch: pytest.MonkeyPatch) -> None:
    """Retry rollback restores props from a one-level copy that shares list values."""
    middleware = _middleware(monkeypatch)
    opener = _user("first")
    middleware.prepare_turn()
    await enrich_call(middleware, [opener])
    first_record = _record(opener)
    first_snapshot = [dict(entry) for entry in first_record]

    middleware.queue_hook_reminders(["late hook"])
    await enrich_call(middleware, [opener])

    assert _record(opener) is not first_record
    assert first_record == first_snapshot
    assert _record(opener)[-1] == expected_hook_record(opener, "late hook")


@pytest.mark.parametrize("requests", [1, 0], ids=["established", "never-sent"])
async def test_last_words_has_a_record_of_its_own_written_once_its_request_is_established(
    monkeypatch: pytest.MonkeyPatch, requests: int
) -> None:
    """A note no compaction commit recorded (one restored from an older session) is recorded as it is sent."""
    middleware, last_words = _middleware_pair(monkeypatch)
    opener = _user("first")
    middleware.prepare_turn()
    last_words.set_last_words("progress note")

    wire = await enrich_call(middleware, [opener], requests=requests)

    assert _texts(wire[0])[-1].startswith(_LAST_WORDS_PREFIX)
    # The note replaces itself during a turn, so it is no entry of the append-only reminder record.
    assert all("[LAST_WORDS]" not in entry["text"] for entry in opener.additional_properties.get(_RECORD, []))
    record = read_last_words_record(opener.additional_properties)
    if requests:
        assert record is not None
        assert record.note == "progress note"
        assert _wrap(record.text) == _texts(wire[0])[-1]
    else:
        assert record is None


# ---------------------------------------------------------------------------
# Re-rendering across calls and turns
# ---------------------------------------------------------------------------


async def test_later_turn_renders_the_earlier_opener_byte_identically(monkeypatch: pytest.MonkeyPatch) -> None:
    middleware = _middleware(monkeypatch, catalog=[_CATALOG])
    opener = _user("first")
    middleware.prepare_turn()
    first = await enrich_call(middleware, [opener])

    next_opener = _user("second")
    middleware.prepare_turn()
    second = await enrich_call(middleware, [opener, _assistant("done"), next_opener])

    assert _texts(second[0]) == _texts(first[0])
    assert _texts(first[0]) == ["first", _wrap("turn one"), _wrap(_CATALOG)]
    # The unchanged catalog is still in view on the first opener.
    assert _texts(second[2]) == ["second", _wrap("turn two")]
    assert _texts(opener) == ["first"]
    assert _texts(next_opener) == ["second"]


@pytest.mark.parametrize("preserve", [True, False], ids=["preserve", "fresh-snapshot"])
async def test_retry_of_the_same_turn_does_not_repeat_the_turn_group(
    monkeypatch: pytest.MonkeyPatch,
    preserve: bool,
) -> None:
    middleware = _middleware(monkeypatch)
    opener = _user("first")
    middleware.prepare_turn()
    first = await enrich_call(middleware, [opener])

    middleware.prepare_turn(preserve_turn_reminders=preserve)
    injected = _injected("also this")
    retry = await enrich_call(middleware, [opener, _assistant("partial"), injected])

    assert _texts(retry[0]) == _texts(first[0])
    assert _texts(retry[2]) == ["also this"]
    assert _count(retry, "turn two") == 0
    assert _RECORD not in injected.additional_properties


async def test_event_is_sent_once_per_turn_and_again_in_a_new_turn(monkeypatch: pytest.MonkeyPatch) -> None:
    middleware = _middleware(monkeypatch)
    opener = _user("first")
    middleware.prepare_turn()
    middleware.queue_hook_reminders(["hook note"])
    await enrich_call(middleware, [opener])

    # Same turn: the same text queued again for an injection is not repeated,
    # a new text lands on the injected message and is recorded there.
    middleware.queue_hook_reminders(["hook note", "inject hook"])
    injected = _injected("more")
    same_turn = await enrich_call(middleware, [opener, _assistant("working"), injected])

    assert _count(same_turn, "hook note") == 1
    assert _texts(same_turn[2]) == ["more", _wrap("inject hook")]
    assert _record(injected) == [expected_hook_record(injected, "inject hook")]

    # A later call of the turn re-renders the injected message as sent.
    later = await enrich_call(middleware, [opener, _assistant("working"), injected, _assistant("still working")])
    assert _texts(later[2]) == _texts(same_turn[2])

    middleware.prepare_turn()
    middleware.queue_hook_reminders(["hook note"])
    next_opener = _user("next")
    new_turn = await enrich_call(
        middleware,
        [opener, _assistant("working"), injected, _assistant("done"), next_opener],
    )

    assert _texts(new_turn[-1]) == ["next", _wrap("turn two"), _wrap("hook note")]
    assert _count(new_turn, "hook note") == 2


async def test_identical_events_queued_together_go_once(monkeypatch: pytest.MonkeyPatch) -> None:
    middleware = _middleware(monkeypatch)
    opener = _user("first")
    middleware.prepare_turn()
    # Two injections whose hooks return the same text, drained on one call.
    middleware.queue_hook_reminders(["hook note"])
    middleware.queue_hook_reminders(["hook note"])

    sent = await enrich_call(middleware, [opener])

    assert _texts(sent[0]) == ["first", _wrap("turn one"), _wrap("hook note")]
    assert _record(opener) == [{"kind": "turn", "text": "turn one"}, expected_hook_record(opener, "hook note")]


async def test_catalog_is_resent_only_when_it_changes(monkeypatch: pytest.MonkeyPatch) -> None:
    catalog = [_CATALOG]
    middleware = _middleware(monkeypatch, catalog=catalog)
    opener = _user("first")
    middleware.prepare_turn()
    await enrich_call(middleware, [opener])

    second_opener = _user("second")
    middleware.prepare_turn()
    unchanged = await enrich_call(middleware, [opener, _assistant("a"), second_opener])
    assert _count(unchanged, _CATALOG) == 1
    assert _count([unchanged[2]], _CATALOG) == 0

    changed_catalog = "<available_skills>\n  <name>deploy</name>\n</available_skills>"
    catalog[0] = changed_catalog
    third_opener = _user("third")
    middleware.prepare_turn()
    changed = await enrich_call(
        middleware,
        [opener, _assistant("a"), second_opener, _assistant("b"), third_opener],
    )

    assert _texts(changed[0]) == _texts(unchanged[0])
    assert _texts(changed[-1]) == ["third", _wrap("turn three"), _wrap(changed_catalog)]


async def test_catalog_that_changes_back_is_resent(monkeypatch: pytest.MonkeyPatch) -> None:
    """Only the latest version in view counts: A → B → A sends A again."""
    catalog = [_CATALOG]
    middleware = _middleware(monkeypatch, catalog=catalog)
    opener = _user("first")
    middleware.prepare_turn()
    await enrich_call(middleware, [opener])

    changed_catalog = "<available_skills>\n  <name>deploy</name>\n</available_skills>"
    catalog[0] = changed_catalog
    second_opener = _user("second")
    middleware.prepare_turn()
    await enrich_call(middleware, [opener, _assistant("a"), second_opener])

    catalog[0] = _CATALOG
    third_opener = _user("third")
    middleware.prepare_turn()
    reverted = await enrich_call(
        middleware,
        [opener, _assistant("a"), second_opener, _assistant("b"), third_opener],
    )

    assert _texts(reverted[-1]) == ["third", _wrap("turn three"), _wrap(_CATALOG)]


async def test_catalog_no_longer_offered_is_withdrawn(monkeypatch: pytest.MonkeyPatch) -> None:
    """Its last version stays in view, so the model is told once that it no longer applies."""
    catalog: list[str | None] = [_CATALOG]
    middleware = _middleware(monkeypatch, catalog=catalog)
    opener = _user("first")
    middleware.prepare_turn()
    await enrich_call(middleware, [opener])

    catalog[0] = None
    second = _user("second")
    history = [opener, _assistant("a"), second]
    middleware.prepare_turn()
    wire = await enrich_call(middleware, history)

    withdrawn = SkillsSource.withdrawn
    assert _texts(wire[-1]) == ["second", _wrap("turn two"), _wrap(withdrawn)]
    assert _record(second)[-1] == {"kind": "catalog", "text": withdrawn, "name": "skills"}
    later = await enrich_call(middleware, [*history, _assistant("b"), _injected("more")])
    assert _count(later, withdrawn) == 1

    catalog[0] = _CATALOG
    third = _user("third")
    middleware.prepare_turn()
    offered_again = await enrich_call(middleware, [*history, _assistant("b"), third])
    assert _texts(offered_again[-1]) == ["third", _wrap("turn three"), _wrap(_CATALOG)]


async def test_continuation_poll_adds_records_and_consumes_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    """A poll's messages are ignored by the provider, so nothing counts as delivered."""
    middleware = _middleware(monkeypatch)
    middleware.sources.profile_switch.set_profile_switch("Code", "Code", "QA")
    opener = _user("first")
    middleware.prepare_turn()

    polled = await enrich_call(middleware, [opener], options={"continuation_token": "resp_1"})

    assert polled[0] is opener
    assert _RECORD not in opener.additional_properties
    assert middleware.sources.profile_switch.has_pending_switch is True

    sent = await enrich_call(middleware, [opener])
    assert _count(sent, "turn one") == 1
    assert _count(sent, "[Agent profile switched from 'Code' to 'QA']") == 1
    assert middleware.sources.profile_switch.has_pending_switch is False


async def test_profile_switch_before_a_retry_is_sent_and_then_consumed(monkeypatch: pytest.MonkeyPatch) -> None:
    """The turn group is once per turn; a switch made before a retry still goes out."""
    middleware = _middleware(monkeypatch)
    opener = _user("first")
    middleware.prepare_turn()
    first = await enrich_call(middleware, [opener])

    # The failed turn's agent is rebuilt for the new profile, pending switch included.
    rebuilt = _middleware(monkeypatch, hints=("turn again",))
    rebuilt.sources.profile_switch.set_profile_switch("Code", "Code", "QA")
    rebuilt.prepare_turn(preserve_turn_reminders=True)
    retry = await enrich_call(rebuilt, [opener])

    notice = "[Agent profile switched from 'Code' to 'QA']"
    assert _texts(retry[0])[: len(_texts(first[0]))] == _texts(first[0])
    assert _count(retry, notice) == 1
    assert _count(retry, "turn again") == 0
    assert rebuilt.sources.profile_switch.consumed_switch_to == "QA"
    assert rebuilt.sources.profile_switch.has_pending_switch is False

    # Later calls of the turn render it from the record, once.
    later = await enrich_call(rebuilt, [opener, _assistant("working")])
    assert _texts(later[0]) == _texts(retry[0])


async def test_switching_back_and_forth_across_retries_sends_every_switch(monkeypatch: pytest.MonkeyPatch) -> None:
    """A switch compares with the turn's latest switch, not every earlier one."""
    middleware = _middleware(monkeypatch)
    opener = _user("first")
    middleware.prepare_turn()
    await enrich_call(middleware, [opener])

    to_qa = "[Agent profile switched from 'Code' to 'QA']"
    to_code = "[Agent profile switched from 'QA' to 'Code']"
    for source, target in (("Code", "QA"), ("QA", "Code"), ("Code", "QA")):
        rebuilt = _middleware(monkeypatch)
        rebuilt.sources.profile_switch.set_profile_switch(source, source, target)
        rebuilt.prepare_turn(preserve_turn_reminders=True)
        wire = await enrich_call(rebuilt, [opener])
        assert rebuilt.sources.profile_switch.consumed_switch_to == target
        assert rebuilt.sources.profile_switch.has_pending_switch is False

    notices = [text.splitlines()[1] for text in _texts(wire[0]) if "Agent profile switched" in text]
    assert notices == [to_qa, to_code, to_qa]
    recorded = [entry["text"].splitlines()[0] for entry in _record(opener) if entry["kind"] == "switch"]
    assert recorded == [to_qa, to_code, to_qa]


@pytest.mark.parametrize("out_of_view", ["excluded", "absent"])
async def test_catalog_is_resent_when_its_carrier_leaves_view(
    monkeypatch: pytest.MonkeyPatch,
    out_of_view: str,
) -> None:
    middleware = _middleware(monkeypatch, catalog=[_CATALOG])
    opener = _user("first")
    middleware.prepare_turn()
    await enrich_call(middleware, [opener])

    next_opener = _user("second")
    if out_of_view == "excluded":
        opener.additional_properties[EXCLUDED_KEY] = True
        history = [opener, _assistant("summary"), next_opener]
    else:
        history = [_assistant("summary"), next_opener]
    middleware.prepare_turn()
    wire = await enrich_call(middleware, history)

    assert _texts(wire[-1]) == ["second", _wrap("turn two"), _wrap(_CATALOG)]
    assert _record(next_opener)[-1] == {"kind": "catalog", "text": _CATALOG, "name": "skills"}


async def test_malformed_record_entries_are_skipped(monkeypatch: pytest.MonkeyPatch) -> None:
    middleware = _middleware(monkeypatch)
    malformed = _user(
        "old",
        **{
            _RECORD: [
                {"kind": "bogus", "text": "unknown kind"},
                {"kind": ["turn"], "text": "unhashable kind"},
                {"kind": {"turn": 1}, "text": "object kind"},
                "loose string",
                {"kind": "turn", "text": ""},
                {"kind": "event", "text": 5},
                {"kind": "event", "text": "kept"},
            ]
        },
    )
    not_a_list = _user("older", **{_RECORD: "garbage"})
    latest = _user("new")
    middleware.prepare_turn()

    wire = await enrich_call(middleware, [not_a_list, _assistant("a"), malformed, _assistant("b"), latest])

    assert wire[0] is not_a_list
    assert _texts(wire[2]) == ["old", _wrap("kept")]
    assert _texts(wire[4]) == ["new", _wrap("turn one")]


async def test_enriched_copy_keeps_identity_fields(monkeypatch: pytest.MonkeyPatch) -> None:
    middleware = _middleware(monkeypatch)
    opener = Message(role="user", contents=[Content.from_text("first")], author_name="alice", message_id="msg_7")
    middleware.prepare_turn()

    wire = await enrich_call(middleware, [opener])

    assert wire[0] is not opener
    assert wire[0].message_id == "msg_7"
    assert wire[0].author_name == "alice"
    assert wire[0].additional_properties is opener.additional_properties
    assert _texts(opener) == ["first"]


async def test_recorded_catalog_pointer_names_this_sessions_catalog(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A session copied elsewhere (fork, a new session root) renders the pointer at its own catalog."""
    session_root = tmp_path / "sessions" / "moved"
    middleware = SystemReminderMiddleware(runtime=MagicMock(), session_root=session_root)
    monkeypatch.setattr(middleware.sources.runtime_env, "snapshot", lambda: "runtime")
    old_catalog = "/old/root/sessions/abc/compactions/dropped/catalog.jsonl"
    pointer = (
        "Earlier context compaction archived 2 records from previous turns; "
        f"catalog: {old_catalog} (contains each record's relative path)."
    )
    event = f"hook note; catalog: {old_catalog} (contains each record's relative path)."
    opener = _user("first", **{_RECORD: [{"kind": "turn", "text": pointer}, {"kind": "event", "text": event}]})
    middleware.prepare_turn()

    sent = await enrich_call(middleware, [opener, _assistant("a"), _user("second")])

    current = (session_root.resolve() / "compactions" / "dropped" / "catalog.jsonl").as_posix()
    assert _texts(sent[0]) == ["first", _wrap(pointer.replace(old_catalog, current)), _wrap(event)]
    assert _record(opener)[0]["text"] == pointer


@pytest.mark.parametrize(
    "text",
    [
        "Todo:\n- grep old records; catalog: see pointer above\n- keep (contains each record's relative path).",
        (
            "Note. Earlier context compaction archived 2 records from previous turns; "
            "catalog: /old/catalog.jsonl (contains each record's relative path)."
        ),
        (
            "Earlier context compaction archived 0 records from previous turns; "
            "catalog: /old/catalog.jsonl (contains each record's relative path)."
        ),
    ],
    ids=["todo-quoting-parts", "sentence-before-pointer", "zero-records"],
)
async def test_turn_reminder_shaped_like_part_of_the_pointer_renders_as_recorded(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, text: str
) -> None:
    middleware = SystemReminderMiddleware(runtime=MagicMock(), session_root=tmp_path / "sessions" / "moved")
    monkeypatch.setattr(middleware.sources.runtime_env, "snapshot", lambda: "runtime")
    opener = _user("first", **{_RECORD: [{"kind": "turn", "text": text}]})
    middleware.prepare_turn()

    sent = await enrich_call(middleware, [opener, _assistant("a"), _user("second")])

    assert _texts(sent[0]) == ["first", _wrap(text)]


async def test_recorded_pointers_resolve_the_session_catalog_once(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Every call re-renders each recorded pointer; the path lookup must not run per pointer."""
    session_root = tmp_path / "sessions" / "moved"
    middleware = SystemReminderMiddleware(runtime=MagicMock(), session_root=session_root)
    monkeypatch.setattr(middleware.sources.runtime_env, "snapshot", lambda: "runtime")
    pointer = _catalog_pointer_text(2, "/old/root/sessions/abc/compactions/dropped/catalog.jsonl")
    history: list[Message] = []
    for index in range(3):
        history += [_user(f"turn {index}", **{_RECORD: [{"kind": "turn", "text": pointer}]}), _assistant("a")]
    resolved: list[Path] = []
    real_resolve = type(session_root).resolve

    def _counting_resolve(path: Path, strict: bool = False) -> Path:
        resolved.append(path)
        return real_resolve(path, strict=strict)

    monkeypatch.setattr(type(session_root), "resolve", _counting_resolve)
    middleware.prepare_turn()

    await enrich_call(middleware, [*history, _user("next")])
    await enrich_call(middleware, [*history, _user("next")])

    assert resolved == [session_root]


# ---------------------------------------------------------------------------
# Standing context, the turn line and the context-usage warning
# ---------------------------------------------------------------------------


def _usage(percent: int) -> dict[str, int]:
    return {"total_token_count": DEFAULT_MAX_CONTEXT_TOKENS * percent // 100}


def _turn_line(hint: str, percent: int) -> str:
    return f"{hint}\n{format_usage_line(_usage(percent), max_context_tokens=DEFAULT_MAX_CONTEXT_TOKENS)}"


async def _next_turn(
    middleware: SystemReminderMiddleware,
    history: list[Message],
    text: str,
    *,
    usage: dict[str, int] | None = None,
) -> list[str]:
    """Start a turn opened by *text* after *history*, send it, and return what the opener carried."""
    middleware.prepare_turn(usage=usage)
    history.append(_user(text))
    wire = await enrich_call(middleware, history)
    history.append(_assistant(f"answered {text}"))
    return _texts(wire[-1])


async def test_runtime_environment_is_resent_only_when_it_changes(monkeypatch: pytest.MonkeyPatch) -> None:
    runtime: list[str | None] = ["env A"]
    middleware = _middleware(monkeypatch, runtime=runtime)
    history: list[Message] = []

    assert await _next_turn(middleware, history, "first") == ["first", _wrap("turn one"), _wrap("env A")]
    assert _record(history[0]) == [
        {"kind": "turn", "text": "turn one"},
        {"kind": "catalog", "text": "env A", "name": "runtime"},
    ]
    assert await _next_turn(middleware, history, "second") == ["second", _wrap("turn two")]
    runtime[0] = "env B"
    assert await _next_turn(middleware, history, "third") == ["third", _wrap("turn three"), _wrap("env B")]


async def test_todo_list_is_resent_when_it_changes_and_withdrawn_once_cleared(monkeypatch: pytest.MonkeyPatch) -> None:
    todo: list[str | None] = ["todo v1"]
    middleware = _middleware(monkeypatch, hints=[f"turn {n}" for n in range(1, 6)], todo=todo)
    history: list[Message] = []

    assert await _next_turn(middleware, history, "first") == ["first", _wrap("turn 1"), _wrap("todo v1")]
    assert await _next_turn(middleware, history, "second") == ["second", _wrap("turn 2")]
    todo[0] = "todo v2"
    assert await _next_turn(middleware, history, "third") == ["third", _wrap("turn 3"), _wrap("todo v2")]
    todo[0] = None
    cleared = TodoSource.withdrawn
    assert await _next_turn(middleware, history, "fourth") == ["fourth", _wrap("turn 4"), _wrap(cleared)]
    assert await _next_turn(middleware, history, "fifth") == ["fifth", _wrap("turn 5")]


async def test_background_commands_are_resent_when_they_change_and_withdrawn_once_none_are_left(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    listed: list[str | None] = ["bg-1 running"]
    middleware = _middleware(monkeypatch, hints=[f"turn {n}" for n in range(1, 6)], background_tasks=listed)
    history: list[Message] = []

    assert await _next_turn(middleware, history, "first") == ["first", _wrap("turn 1"), _wrap("bg-1 running")]
    assert _record(history[0])[-1] == {"kind": "catalog", "text": "bg-1 running", "name": "background_tasks"}
    assert await _next_turn(middleware, history, "second") == ["second", _wrap("turn 2")]
    listed[0] = "bg-1 exited with code 0"
    assert await _next_turn(middleware, history, "third") == [
        "third",
        _wrap("turn 3"),
        _wrap("bg-1 exited with code 0"),
    ]
    listed[0] = None
    withdrawn = BackgroundTasksSource.withdrawn
    assert await _next_turn(middleware, history, "fourth") == ["fourth", _wrap("turn 4"), _wrap(withdrawn)]
    assert await _next_turn(middleware, history, "fifth") == ["fifth", _wrap("turn 5")]


async def test_sub_agent_tip_goes_once_and_is_withdrawn_when_none_are_left(monkeypatch: pytest.MonkeyPatch) -> None:
    middleware = _middleware(monkeypatch, sub_agent_names=["Explore"])
    history: list[Message] = []

    first = await _next_turn(middleware, history, "first")
    assert first[:2] == ["first", _wrap("turn one")]
    assert len(first) == 3
    assert "Subagents are available (`Explore`)" in first[2]
    assert await _next_turn(middleware, history, "second") == ["second", _wrap("turn two")]

    # A profile without subagents rebuilds the middleware.
    rebuilt = _middleware(monkeypatch, hints=("turn after switch",))
    withdrawn = SubAgentsSource.withdrawn
    assert await _next_turn(rebuilt, history, "third") == ["third", _wrap("turn after switch"), _wrap(withdrawn)]


async def test_context_warning_goes_once_per_threshold_crossing(monkeypatch: pytest.MonkeyPatch) -> None:
    middleware = _middleware(monkeypatch, hints=[f"turn {n}" for n in range(1, 5)])
    history: list[Message] = []

    crossed = await _next_turn(middleware, history, "first", usage=_usage(60))
    assert crossed == ["first", _wrap(_turn_line("turn 1", 60)), _wrap(CONTEXT_USAGE_WARNING)]
    assert _record(history[0])[-1] == {"kind": "event", "text": CONTEXT_USAGE_WARNING, "source": "host"}
    # Still above the threshold: the warning already went out.
    still_high = await _next_turn(middleware, history, "second", usage=_usage(70))
    assert still_high == ["second", _wrap(_turn_line("turn 2", 70))]
    # Falling below re-arms it; the next crossing warns again.
    assert await _next_turn(middleware, history, "third", usage=_usage(30)) == [
        "third",
        _wrap(_turn_line("turn 3", 30)),
    ]
    crossed_again = await _next_turn(middleware, history, "fourth", usage=_usage(55))
    assert crossed_again == ["fourth", _wrap(_turn_line("turn 4", 55)), _wrap(CONTEXT_USAGE_WARNING)]


async def test_context_warning_whose_request_never_went_out_warns_on_the_next_turn(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    middleware = _middleware(monkeypatch)
    middleware.prepare_turn(usage=_usage(60))
    unsent = await enrich_call(middleware, [_user("first")], requests=0)
    assert _texts(unsent[0])[-1] == _wrap(CONTEXT_USAGE_WARNING)

    opener = _user("again")
    middleware.prepare_turn(usage=_usage(60))
    sent = await enrich_call(middleware, [opener])

    assert _texts(sent[0])[-1] == _wrap(CONTEXT_USAGE_WARNING)
    assert _record(opener)[-1] == {"kind": "event", "text": CONTEXT_USAGE_WARNING, "source": "host"}


@pytest.mark.parametrize("preserve", [True, False], ids=["preserve", "fresh-snapshot"])
async def test_retry_does_not_repeat_the_context_warning(monkeypatch: pytest.MonkeyPatch, preserve: bool) -> None:
    middleware = _middleware(monkeypatch)
    opener = _user("first")
    middleware.prepare_turn(usage=_usage(60))
    first = await enrich_call(middleware, [opener])

    middleware.prepare_turn(usage=_usage(60), preserve_turn_reminders=preserve)
    retry = await enrich_call(middleware, [opener, _assistant("partial"), _injected("more")])

    assert _texts(retry[0]) == _texts(first[0])
    assert _texts(retry[2]) == ["more"]
    assert _count(retry, CONTEXT_USAGE_WARNING) == 1


# ---------------------------------------------------------------------------
# Folds: restore_folded_reminders
# ---------------------------------------------------------------------------


async def _folded_second_turn(
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[SystemReminderMiddleware, Message, Message, list[Message]]:
    """Turn 1 carries the catalog; turn 2's first call has LAST_WORDS and no catalog."""
    middleware, last_words = _middleware_pair(monkeypatch, catalog=[_CATALOG])
    opener = _user("first")
    middleware.prepare_turn()
    await enrich_call(middleware, [opener])

    next_opener = _user("second")
    middleware.prepare_turn()
    last_words.set_last_words("progress note")
    middleware.queue_hook_reminders(["[LAST_WORDS] ordinary hook"])
    wire = await enrich_call(middleware, [opener, _assistant("a"), next_opener])
    return middleware, opener, next_opener, wire


async def test_restore_folded_reminders_resends_the_catalog_before_last_words(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    middleware, opener, next_opener, wire = await _folded_second_turn(monkeypatch)
    before = wire[2]
    before_texts = _texts(before)
    assert before_texts[-1].startswith(_LAST_WORDS_PREFIX)
    assert _wrap("[LAST_WORDS] ordinary hook") in before_texts[:-1]
    record_before = _record(next_opener)

    # A fold below the middleware excludes the catalog's carrier in place.
    opener.additional_properties[EXCLUDED_KEY] = True
    assert middleware.restore_folded_reminders(wire) == 2
    rebuilt = wire[2]
    assert rebuilt is not before
    assert rebuilt.additional_properties is next_opener.additional_properties
    assert rebuilt.message_id == before.message_id
    assert _texts(rebuilt) == [*before_texts[:-1], _wrap(_CATALOG), before_texts[-1]]
    assert _texts(before) == before_texts
    assert _record(next_opener) == [*record_before, {"kind": "catalog", "text": _CATALOG, "name": "skills"}]
    assert _record(next_opener) is not record_before

    # The next call renders the catalog from the record, in the same place.
    next_call = await enrich_call(middleware, [opener, _assistant("a"), next_opener])
    assert _texts(next_call[2]) == _texts(rebuilt)


async def test_restore_folded_reminders_is_a_no_op_while_the_catalog_is_in_view(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    middleware, _opener, _next_opener, wire = await _folded_second_turn(monkeypatch)
    before = list(wire)

    assert middleware.restore_folded_reminders(wire) is None
    assert all(after is original for after, original in zip(wire, before, strict=True))


async def test_restore_folded_reminders_skips_an_excluded_last_user_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    middleware, opener, next_opener, wire = await _folded_second_turn(monkeypatch)
    opener.additional_properties[EXCLUDED_KEY] = True
    next_opener.additional_properties[EXCLUDED_KEY] = True
    record_before = _record(next_opener)

    assert middleware.restore_folded_reminders(wire) is None
    assert _record(next_opener) is record_before


async def test_excluded_last_user_message_gets_no_new_reminders(monkeypatch: pytest.MonkeyPatch) -> None:
    middleware = _middleware(monkeypatch, catalog=[_CATALOG])
    opener = _user("first", **{EXCLUDED_KEY: True})
    middleware.prepare_turn()

    sent = await enrich_call(middleware, [opener])

    assert _RECORD not in opener.additional_properties
    assert _texts(sent[0]) == ["first"]

    opener.additional_properties.pop(EXCLUDED_KEY)
    visible = await enrich_call(middleware, [opener])

    assert _texts(visible[0]) == ["first", _wrap("turn one"), _wrap(_CATALOG)]


# ---------------------------------------------------------------------------
# The record never reaches a provider request
# ---------------------------------------------------------------------------


class _FakeAsyncOpenAI:
    base_url = "https://api.test"


def _chat_completions(messages: list[Message]) -> object:
    client = ChatCompletionsClient(model="glm-5.2", sdk_client=_FakeAsyncOpenAI())
    return chat_history.encode_messages(messages, variant=client.VARIANT)


def _responses(messages: list[Message]) -> object:
    return encode_input(messages, service_side=True, variant=OPENAI_RESPONSES)


def _anthropic(messages: list[Message]) -> object:
    return encode_messages(messages)


@pytest.mark.parametrize(
    "prepare",
    [_chat_completions, _responses, _anthropic],
    ids=["chat-completions", "responses", "anthropic"],
)
def test_record_never_reaches_a_provider_request(prepare: Callable[[list[Message]], object]) -> None:
    message = _user("hello", **{_RECORD: [{"kind": "turn", "text": "recorded runtime"}]})

    payload = json.dumps(prepare([message]), default=str)

    assert "hello" in payload
    assert _RECORD not in payload
    assert "recorded runtime" not in payload


# ---------------------------------------------------------------------------
# Injection reminders
# ---------------------------------------------------------------------------


async def _chain_call(
    injection: InjectionMiddleware,
    reminder: SystemReminderMiddleware,
    messages: list[Message],
    *,
    options: dict[str, Any] | None = None,
) -> list[Message]:
    """One call through the production order: injection, then reminder, then the request."""
    context = ChatContext(client=None, messages=list(messages), options=options)

    async def _request() -> None:
        await establish_request(context)

    await injection.process(context, lambda: reminder.process(context, _request))
    return cast("list[Message]", context.messages)


async def test_injection_reminders_ride_the_call_that_drains_the_injection(monkeypatch: pytest.MonkeyPatch) -> None:
    """An injection committed while a call awaits its checkpoint is not that call's to carry."""
    reminder = _middleware(monkeypatch)
    injection = InjectionMiddleware()
    injection.set_on_drained_reminders(reminder.queue_drained_injection_reminders)

    async def _checkpoint(batch: tuple[ConsumedInjection, ...]) -> None:
        if [consumed.text for consumed in batch] == ["A"]:
            # B's admission completes while A's recovery checkpoint flushes.
            injection.queue("B", injection_id="inj-b", reminders=("hook B",))

    injection.set_on_consumed_batch(_checkpoint)
    opener = _user("first")
    reminder.prepare_turn()
    await _chain_call(injection, reminder, [opener])

    injection.queue("A", injection_id="inj-a", reminders=("hook A",))
    second = await _chain_call(injection, reminder, [opener, _assistant("a")])
    assert _texts(second[-1]) == ["A", _wrap("hook A")]
    assert _count(second, "hook B") == 0
    (message_a,) = injection.drain_consumed_injection_messages()

    injection.queue("C", injection_id="inj-c", reminders=("hook C",))
    assert injection.cancel("inj-c") is not None
    history = [opener, _assistant("a"), message_a, _assistant("b")]
    polled = await _chain_call(injection, reminder, history, options={"continuation_token": "resp_1"})
    assert _count(polled, "hook B") == 0

    third = await _chain_call(injection, reminder, history)
    assert _texts(third[2]) == ["A", _wrap("hook A")]
    assert _texts(third[-1]) == ["B", _wrap("hook B")]
    assert _count(third, "hook C") == 0
    assert _record(message_a) == [expected_hook_record(message_a, "hook A")]


# ---------------------------------------------------------------------------
# Service-side continuation: the conversation holds what earlier calls sent
# ---------------------------------------------------------------------------


async def _no_updates() -> AsyncIterator[ChatResponseUpdate]:
    return
    yield


async def _service_call(
    middleware: SystemReminderMiddleware,
    messages: list[Message],
    *,
    handle: str | None,
    answer: str | None,
    pending: dict[str, str] | None = None,
    stream: bool = False,
    pull_context: Context | None = None,
    fail: bool = False,
    options: dict[str, Any] | None = None,
    prepare: PrepareStep | None = None,
    client: object | None = None,
) -> list[Message]:
    """One call continuing *handle* (None: full local history), answered with the handle *answer*.

    A streamed answer gets the chain's result hooks attached, as the pipeline
    does, and is consumed to the end.
    """
    call_options = dict(options or {})
    if handle is not None:
        call_options["conversation_id"] = handle
    context = ChatContext(client=client, messages=list(messages), options=call_options, stream=stream)
    response = ChatResponse(messages=[], conversation_id=answer, response_id=answer, continuation_token=pending)

    async def _prepare() -> None:
        context.messages = await establish_request(context, prepare=prepare)
        if fail:
            raise RuntimeError("provider failed")

    async def _stream() -> ResponseStream[ChatResponseUpdate, ChatResponse]:
        await _prepare()
        return ResponseStream(_no_updates(), finalizer=lambda _updates: response)

    async def _call_next() -> None:
        if stream:
            context.result = ResponseStream.from_awaitable(_stream())
        else:
            await _prepare()
            context.result = response

    if fail:
        with pytest.raises(RuntimeError, match="provider failed"):
            await middleware.process(context, _call_next)
    else:
        await middleware.process(context, _call_next)
    result = context.result
    if isinstance(result, ResponseStream):
        for hook in context.stream_result_hooks:
            result.with_result_hook(hook)
        assert await asyncio.create_task(result.get_final_response(), context=pull_context) is response
    return cast("list[Message]", context.messages)


async def test_service_continuation_does_not_resend_the_catalog_it_holds(monkeypatch: pytest.MonkeyPatch) -> None:
    """Each turn sends only its new messages; the conversation already holds the catalog."""
    middleware = _middleware(monkeypatch, catalog=[_CATALOG])
    first, second, third = _user("first"), _user("second"), _user("third")
    middleware.prepare_turn()
    sent = await _service_call(middleware, [first], handle=None, answer="resp_1")
    assert _count(sent, _CATALOG) == 1

    middleware.prepare_turn()
    sent = await _service_call(middleware, [second], handle="resp_1", answer="resp_2")
    assert _count(sent, "turn two") == 1
    assert _count(sent, _CATALOG) == 0
    assert [entry["kind"] for entry in _record(second)] == ["turn"]
    # A tool-loop call sends no user message; the next answer still holds it.
    await _service_call(middleware, [_assistant("tool call")], handle="resp_2", answer="resp_3")

    middleware.prepare_turn()
    sent = await _service_call(middleware, [third], handle="resp_3", answer="resp_4")
    assert _count(sent, _CATALOG) == 0

    # After a reset the full history renders what the conversation held: one copy.
    replay = await _service_call(
        middleware, [first, _assistant("a"), second, _assistant("b"), third], handle=None, answer=None
    )
    assert _count(replay, _CATALOG) == 1


async def test_service_continuation_sends_a_changed_or_withdrawn_catalog(monkeypatch: pytest.MonkeyPatch) -> None:
    catalog: list[str | None] = [_CATALOG]
    middleware = _middleware(monkeypatch, catalog=catalog)
    middleware.prepare_turn()
    await _service_call(middleware, [_user("first")], handle=None, answer="resp_1")

    changed = _CATALOG.replace("review", "deploy")
    catalog[0] = changed
    middleware.prepare_turn()
    sent = await _service_call(middleware, [_user("second")], handle="resp_1", answer="resp_2")
    assert _count(sent, changed) == 1

    catalog[0] = None
    middleware.prepare_turn()
    sent = await _service_call(middleware, [_user("third")], handle="resp_2", answer="resp_3")
    assert _count(sent, SkillsSource.withdrawn) == 1


@pytest.mark.parametrize(
    ("previous", "handle"),
    [
        pytest.param({"answer": "resp_1"}, "resp_other", id="another-handle"),
        pytest.param({"answer": None}, "resp_1", id="answer-without-handle"),
    ],
)
async def test_catalog_is_resent_unless_the_call_continues_the_answered_handle(
    monkeypatch: pytest.MonkeyPatch,
    previous: dict[str, Any],
    handle: str,
) -> None:
    middleware = _middleware(monkeypatch, catalog=[_CATALOG])
    middleware.prepare_turn()
    await _service_call(middleware, [_user("first")], handle=None, **previous)

    middleware.prepare_turn()
    sent = await _service_call(middleware, [_user("second")], handle=handle, answer="resp_2")

    assert _count(sent, _CATALOG) == 1


async def test_failed_call_forgets_what_the_conversation_holds(monkeypatch: pytest.MonkeyPatch) -> None:
    """A failed call may have left its catalog in a stable conversation (``conv_…``)."""
    catalog: list[str | None] = [_CATALOG]
    middleware = _middleware(monkeypatch, catalog=catalog)
    middleware.prepare_turn()
    await _service_call(middleware, [_user("first")], handle=None, answer="conv_1")

    catalog[0] = _CATALOG.replace("review", "deploy")
    middleware.prepare_turn()
    await _service_call(middleware, [_user("second")], handle="conv_1", answer=None, fail=True)

    catalog[0] = _CATALOG
    middleware.prepare_turn()
    sent = await _service_call(middleware, [_user("third")], handle="conv_1", answer="conv_1")

    assert _count(sent, _CATALOG) == 1


async def test_streamed_answer_holds_the_catalog_once_it_finalizes(monkeypatch: pytest.MonkeyPatch) -> None:
    middleware = _middleware(monkeypatch, catalog=[_CATALOG])
    middleware.prepare_turn()
    await _service_call(middleware, [_user("first")], handle=None, answer="resp_1", stream=True)

    middleware.prepare_turn()
    sent = await _service_call(middleware, [_user("second")], handle="resp_1", answer="resp_2", stream=True)

    assert _count(sent, _CATALOG) == 0


async def test_continuation_poll_keeps_the_held_catalogs(monkeypatch: pytest.MonkeyPatch) -> None:
    middleware = _middleware(monkeypatch, catalog=[_CATALOG])
    middleware.prepare_turn()
    await _service_call(middleware, [_user("first")], handle=None, answer="resp_1")
    await _service_call(
        middleware, [_user("first")], handle=None, answer=None, options={"continuation_token": "resp_1"}
    )

    middleware.prepare_turn()
    sent = await _service_call(middleware, [_user("second")], handle="resp_1", answer="resp_2")

    assert _count(sent, _CATALOG) == 0


@pytest.mark.parametrize("retained", [None, {}, {"response_id": "other"}, {"response_id": "resp_1"}])
async def test_only_a_resumable_poll_can_confirm_a_pending_catalog(
    monkeypatch: pytest.MonkeyPatch, retained: dict[str, str] | None
) -> None:
    catalog: list[str | None] = [_CATALOG]
    middleware, last_words = _middleware_pair(monkeypatch, catalog=catalog)
    middleware.prepare_turn()
    token = {"response_id": "resp_1"}

    async def creation(messages: list[Message]) -> list[Message]:
        middleware.note_prepared_tokens(50029)
        return messages

    strategy = _make_strategy(reminder_middleware=middleware, last_words=last_words)
    strategy.bind_state({"messages": []})
    await strategy([_user("unrelated history")])

    async def poll(messages: list[Message]) -> list[Message]:
        await strategy(
            messages, CompactionCallContext(partial_input=True, continuation_poll=True, request_overhead_tokens=29)
        )
        assert strategy.estimated_context_input_tokens == (50029 if retained == token else 29)
        return messages

    first = await _service_call(middleware, [_user("first")], handle=None, answer=None, pending=token, prepare=creation)
    assert _count(first, _CATALOG) == 1
    middleware.clear_service_catalogs(pending_token=retained)
    assert middleware.catalog_checkpoint("resp_1") is None

    # Even a late answer for the original id must not revive an abandoned delivery.
    await _service_call(
        middleware, [], handle=None, answer="resp_1", options={"continuation_token": token}, prepare=poll
    )
    catalog[0] = None
    middleware.prepare_turn()
    sent = await _service_call(middleware, [_user("next")], handle="resp_1", answer="resp_2")
    assert _count(sent, SkillsSource.withdrawn) == (1 if retained == token else 0)


async def test_saved_workdir_reminders_replay_byte_for_byte(monkeypatch: pytest.MonkeyPatch) -> None:
    old = "[Runtime Environment]\n  Project: Team\n  Project folders:\n  - /repo (primary)"
    departed = '[Runtime Environment]\n  Project: Unspecified (left project "Team")'
    runtime: list[str | None] = [old]
    writer = _middleware(monkeypatch, runtime=runtime)
    history: list[Message] = []
    first = await _next_turn(writer, history, "first")
    runtime[0] = departed
    second = await _next_turn(writer, history, "second")

    # Re-ID the messages via the same provider-state serializer used by session persistence.
    saved = [serialize_message(message) for message in history]
    restored = [deserialize_message(message) for message in saved]
    runtime[0] = "[Runtime Environment]\n  Workspace: Team"
    reader = _middleware(monkeypatch, runtime=runtime)
    reader.prepare_turn()
    wire = await enrich_call(reader, [*restored, _user("third")])

    assert [text.encode() for text in _texts(wire[0])] == [text.encode() for text in first]
    assert [text.encode() for text in _texts(wire[2])] == [text.encode() for text in second]
    assert _wrap(runtime[0]) in _texts(wire[-1])


_MEMORY = "# Auto-loaded memory\n\n## File: AGENTS.md\n\nKeep this rule.\n"


async def test_restored_catalog_uses_the_pointer_the_service_saw(tmp_path: Path) -> None:
    from tests.support.reminder_inputs import ARCHIVED, plant_catalog, spill_quota

    plant_catalog(tmp_path)

    def build() -> SystemReminderMiddleware:
        return SystemReminderMiddleware(
            session_root=tmp_path, file_read_available=True, spill_quota=spill_quota(live=ARCHIVED)
        )

    old = _catalog_pointer_text(len(ARCHIVED), "/parent/catalog.jsonl")
    first = _user("parent", **{_RECORD: [{"kind": "catalog", "name": "archive", "text": old}]})
    second = _user("fork")
    writer = build()
    writer.prepare_turn()
    sent = await _service_call(writer, [first, second], handle=None, answer="resp_1")
    assert _count(sent, "Earlier context compaction archived") == 1
    assert _count(sent, old) == 0
    assert _record(first)[0]["text"] == old
    state = {"messages": [first, second], SERVICE_CATALOGS_KEY: writer.catalog_checkpoint("resp_1")}

    reader = build()
    reader.restore_catalog_checkpoint("resp_1", state)
    reader.prepare_turn()
    sent = await _service_call(reader, [_user("next")], handle="resp_1", answer="resp_2")
    assert _count(sent, "Earlier context compaction archived") == 0


async def test_restored_catalogs_use_confirmed_versions_even_after_a_fold() -> None:
    from chrys.service.context.providers.history import CompressedBlock
    from chrys.service.state.serializers import deserialize_state, serialize_state

    old = SystemReminderMiddleware(memory_text=_MEMORY, skill_catalog_provider=lambda: _CATALOG)
    first = _user("first")
    await _service_call(old, [first], handle=None, answer="resp_1")
    assert old.catalog_checkpoint("resp_other") is None
    checkpoint = old.catalog_checkpoint("resp_1")
    assert checkpoint and "Keep this rule" not in str(checkpoint) and _CATALOG not in str(checkpoint)
    state = deserialize_state(
        serialize_state(
            {
                SERVICE_CATALOGS_KEY: checkpoint,
                "compressed_msgs": [CompressedBlock("ctx_1", messages=[first])],
            }
        )
    )
    # Only the service still holds the folded records. A missing skill needs a withdrawal.
    current = SystemReminderMiddleware(memory_text=_MEMORY)
    current.restore_catalog_checkpoint("resp_1", state)
    sent = await _service_call(current, [_user("second")], handle="resp_1", answer="resp_2")
    assert _count(sent, _MEMORY) == 0
    assert _count(sent, SkillsSource.withdrawn) == 1
    replay = await _service_call(current, [_user("fresh")], handle=None, answer="resp_3")
    assert _count(replay, _MEMORY) == 1
    assert _count(replay, SkillsSource.withdrawn) == 0


@pytest.mark.parametrize(
    "case", ["legacy", "wrong-handle", "malformed", "missing-record", "null-lists", "wrong-version"]
)
async def test_unconfirmed_history_cannot_suppress_a_catalog(case: str) -> None:
    writer = SystemReminderMiddleware(memory_text=_MEMORY)
    first = _user("first")
    await _service_call(writer, [first], handle=None, answer="resp_1")
    state: dict[str, Any] = {"messages": [first]}
    if case != "legacy":
        state[SERVICE_CATALOGS_KEY] = writer.catalog_checkpoint("resp_1")
    if case == "malformed":
        state[SERVICE_CATALOGS_KEY]["versions"] = ["memory"]
    elif case == "missing-record":
        state["messages"] = []
    elif case == "null-lists":
        state.update(messages=None, compressed_msgs=None)
    elif case == "wrong-version":
        _record(first)[-1]["text"] = "different text"

    handle = "resp_other" if case == "wrong-handle" else "resp_1"
    reader = SystemReminderMiddleware(memory_text=_MEMORY)
    reader.restore_catalog_checkpoint(handle, state)
    sent = await _service_call(reader, [_user("next")], handle=handle, answer="resp_2")
    assert _count(sent, _MEMORY) == 1


async def test_restored_catalogs_skip_unrelated_records_and_use_the_confirmed_version(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from chrys.service.agent_middleware import system_reminder

    writer = SystemReminderMiddleware(memory_text=_MEMORY)
    first = _user("first")
    await _service_call(writer, [first], handle=None, answer="resp_1")
    checkpoint = writer.catalog_checkpoint("resp_1")
    later = _user("second")
    other = SystemReminderMiddleware(memory_text="different", skill_catalog_provider=lambda: _CATALOG)
    await _service_call(other, [later], handle=None, answer="resp_2")
    assert any(item.get("name") == "skills" for item in _record(later))

    digest = MagicMock(wraps=system_reminder._catalog_digest)
    monkeypatch.setattr(system_reminder, "_catalog_digest", digest)
    reader = SystemReminderMiddleware(memory_text=_MEMORY)
    reader.restore_catalog_checkpoint("resp_1", {"messages": [first, later], SERVICE_CATALOGS_KEY: checkpoint})
    assert [call.args[0] for call in digest.call_args_list] == ["different", _MEMORY]
    confirmed = reader.confirmed_prefix("resp_1")
    assert confirmed is not None and confirmed.versions["memory"] == _MEMORY
    sent = await _service_call(reader, [later, _user("next")], handle="resp_1", answer="resp_3")
    assert _count(sent, _MEMORY) == 1
    assert _count(sent, "These memory files replace") == 1


@pytest.mark.parametrize("stream", [False, True])
async def test_stateless_client_never_reuses_or_confirms_a_service_catalog(stream: bool) -> None:
    middleware = SystemReminderMiddleware(memory_text=_MEMORY)
    await _service_call(middleware, [_user("first")], handle=None, answer="resp_1")
    assert middleware.confirmed_prefix("resp_1")
    sent = await _service_call(
        middleware,
        [_user("next")],
        handle="resp_1",
        answer="resp_2",
        stream=stream,
        client=ChatCompletionsClient(model="glm-5.2", sdk_client=_FakeAsyncOpenAI()),
    )
    assert _count(sent, _MEMORY) == 1
    assert middleware.catalog_checkpoint("resp_1") is None
    assert middleware.catalog_checkpoint("resp_2") is None


async def test_memory_follows_the_effective_service_handle() -> None:
    middleware = SystemReminderMiddleware(memory_text=_MEMORY)
    await _service_call(middleware, [_user("first")], handle=None, answer="resp_1")
    sent = await _service_call(
        middleware, [_user("second")], handle=None, answer="resp_2", options={"previous_response_id": "resp_1"}
    )
    assert _count(sent, _MEMORY) == 0
    sent = await _service_call(
        middleware,
        [_user("third")],
        handle="resp_2",
        answer="resp_3",
        options={"extra_body": {"previous_response_id": "resp_other"}},
    )
    assert _count(sent, _MEMORY) == 1


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("trusted", [False, True])
async def test_memory_fold_uses_only_the_prefix_captured_for_this_request(stream: bool, trusted: bool) -> None:
    middleware = SystemReminderMiddleware(memory_text=_MEMORY)
    first = _user("first")
    await _service_call(middleware, [first], handle=None, answer="resp_1", stream=stream)
    current = _user("current")

    async def fold(messages: list[Message]) -> list[Message]:
        assert middleware.active_memory_tokens(len) == len(_wrap(_MEMORY))
        messages[0].additional_properties[EXCLUDED_KEY] = True
        middleware.restore_folded_reminders(messages)
        assert middleware.active_memory_tokens(len) == (0 if trusted else len(_wrap(_MEMORY)))
        return messages[1:]

    sent = await _service_call(
        middleware,
        [first, current],
        handle="resp_1" if trusted else "resp_mismatch",
        answer="resp_2",
        stream=stream,
        prepare=fold,
    )
    assert _count(sent, _MEMORY) == (0 if trusted else 1)
    assert (
        any(record.get("name") == "memory" for record in current.additional_properties.get(_RECORD, [])) is not trusted
    )
    [tool_result] = await _service_call(middleware, [_assistant("tool results")], handle="resp_2", answer="resp_3")
    assert tool_result.text == "tool results"
    middleware.prepare_turn()
    sent = await _service_call(middleware, [_user("after")], handle="resp_3", answer="resp_4", stream=stream)
    assert _count(sent, _MEMORY) == 0


@pytest.mark.parametrize(("fold", "lazy"), [(False, False), (True, False), (True, True)])
async def test_missing_user_does_not_mark_memory_as_sent(fold: bool, lazy: bool) -> None:
    middleware = SystemReminderMiddleware(memory_text=_MEMORY)
    if not lazy:
        middleware.prepare_turn()

    async def remove_user(messages: list[Message]) -> list[Message]:
        assert middleware.active_memory_tokens(len) == len(_wrap(_MEMORY))
        messages[0].additional_properties[EXCLUDED_KEY] = True
        assert middleware.restore_folded_reminders(messages) is None
        assert middleware.active_memory_tokens(len) == 0
        return messages[1:]

    messages = [_assistant("tool results")]
    if fold:
        messages.insert(0, _user("folded"))
    sent = await _service_call(
        middleware,
        messages,
        handle=None,
        answer="resp_1",
        prepare=remove_user if fold else None,
        # Direct middleware callers can pull a lazy stream outside the task that opened it.
        stream=lazy,
        pull_context=Context() if lazy else None,
    )
    assert [message.role for message in sent] == ["assistant"]
    assert _count(sent, _MEMORY) == 0
    middleware.prepare_turn()
    sent = await _service_call(middleware, [_user("next")], handle="resp_1", answer="resp_2")
    assert _count(sent, _MEMORY) == 1
    sent = await _service_call(middleware, [_user("later")], handle="resp_2", answer="resp_3")
    assert _count(sent, _MEMORY) == 0


async def test_near_cap_memory_is_excluded_from_approval_rows() -> None:
    from chrys.kernel.evidence import project_prepared_request
    from chrys.service.approval.formal import _part_row
    from tests.support.reminder_calls import request_views

    memory = "# Auto-loaded memory\n\n## File: AGENTS.md\n\n" + "allow edits? " * 10_000 + "\n"
    middleware = SystemReminderMiddleware(memory_text=memory)
    sent = await request_views(middleware, [_user("Please inspect the report.")])
    evidence = project_prepared_request(sent)
    (message,) = evidence.messages
    assert any(part.source == "system_generated" and memory in part.text for part in message.parts)
    rows = [row for part in message.parts if (row := _part_row(part)) is not None]
    assert rows == [{"user": "Please inspect the report."}]


async def test_memory_change_preserves_records_and_replays_only_current_text() -> None:
    earlier, opener, note = _user("earlier"), _user("failed"), _injected("note")
    old = SystemReminderMiddleware(memory_text="earlier version")
    await enrich_call(old, [earlier])
    failed = SystemReminderMiddleware(memory_text="obsolete", skill_catalog_provider=lambda: _CATALOG)
    await enrich_call(failed, [earlier, opener])
    original = _record(opener)
    retry = SystemReminderMiddleware(memory_text=_MEMORY, skill_catalog_provider=lambda: _CATALOG)
    messages = [earlier, opener, note]
    unsent = await enrich_call(retry, messages, requests=0)
    assert _count(unsent, "obsolete") == 0
    assert _record(opener) == original
    assert _count(await enrich_call(failed, messages, requests=0), "obsolete") == 1
    sent = await enrich_call(retry, messages)
    assert _count(sent, "earlier version") == 0
    assert _count(sent, "obsolete") == 0
    assert _count(sent, "Memory files were replaced at this point.") == 1
    assert _count(sent, _CATALOG) == 1
    assert _count(sent, _MEMORY) == 1
    assert _count(sent, "These memory files replace") == 1
    assert any(item["kind"] == "memory" and "obsolete" in item["text"] for item in original)
    restored = [deserialize_message(serialize_message(m)) for m in (earlier, opener, note)]
    replay = await enrich_call(retry, restored)
    assert _all_texts(replay) == _all_texts(sent)
    assert "obsolete" in str(_record(restored[1]))


async def test_memory_overlap_tracks_current_fixed_cost_after_learning_and_restore() -> None:
    reminder, last_words = reminder_pair(memory_text=_MEMORY)
    strategy = _make_strategy(reminder_middleware=reminder, last_words=last_words)
    reminder.prepare_turn()

    async def prepare(messages: list[Message]) -> list[Message]:
        await strategy(messages, CompactionCallContext(request_overhead_tokens=2000))
        raw = strategy.raw_included_tokens
        memory = strategy.tokenizer.count_tokens(_wrap(_MEMORY))
        assert strategy.active_memory_overlap_tokens == 0
        strategy.calibrate(raw - memory + 2007)
        assert strategy.active_memory_overlap_tokens == 7
        assert strategy.estimated_context_input_tokens == raw + 2000

        restored = _make_strategy(reminder_middleware=reminder, last_words=last_words)
        assert restored.restore_calibration(strategy.system_overhead_tokens, strategy.calibration_ratio)
        for fixed in (1990, 2200, 1000):
            await restored(messages, CompactionCallContext(request_overhead_tokens=fixed))
            assert restored.active_memory_overlap_tokens == min(memory, max(0, 2007 - fixed))
            assert restored.estimated_context_input_tokens == raw - memory + max(2007, fixed + memory)
        return messages

    await _service_call(reminder, [_user("first")], handle=None, answer="resp_1", prepare=prepare)


@pytest.mark.parametrize("withdrawn", [False, True])
@pytest.mark.parametrize("surplus", [-10, 7, 1000])
async def test_service_projection_discounts_only_memory_body(withdrawn: bool, surplus: int) -> None:
    first = _user("first")
    await enrich_call(SystemReminderMiddleware(memory_text=_MEMORY), [first])
    reminder, last_words = reminder_pair(memory_text="" if withdrawn else _MEMORY)
    strategy = _make_strategy(reminder_middleware=reminder, last_words=last_words)
    reminder.prepare_turn()
    sent = await _service_call(reminder, [first, _user("second")], handle=None, answer="resp_1")
    assert _count(sent, "no longer apply" if withdrawn else _MEMORY) == 1
    prefix = reminder.confirmed_prefix("resp_1")
    assert prefix is not None and "memory" in prefix.versions
    assert strategy.restore_calibration(2000 + surplus, 1.0)
    count = strategy.tokenizer.count_tokens
    projected = 8000
    expected = 0 if withdrawn else count(_wrap(_MEMORY))

    async def prepare(messages: list[Message]) -> list[Message]:
        await strategy(
            messages,
            CompactionCallContext(
                partial_input=True,
                projected_prefix_tokens=projected,
                uncalibrated_overhead_tokens=2000,
                request_overhead_tokens=2000 + max(0, surplus) + projected,
            ),
        )
        assert strategy.projected_prefix_overlap_tokens == min(expected, max(0, surplus))
        _, all_catalogs, memory = reminder.held_context(count)
        assert all_catalogs == sum(count(_wrap(text)) for text in prefix.versions.values())
        assert memory == expected
        return messages

    reminder.prepare_turn()
    await _service_call(reminder, [_user("third")], handle="resp_1", answer="resp_2", prepare=prepare)


async def test_withdrawal_omits_previous_memory() -> None:
    first = _user("before")
    await enrich_call(SystemReminderMiddleware(memory_text=_MEMORY), [first])
    reader = SystemReminderMiddleware(memory_text="")
    second = _user("after")
    sent = await enrich_call(reader, [first, second])
    assert _count(sent, _MEMORY) == 0
    assert _count(sent, "no longer apply") == 1
    legacy_kinds = {"turn", "event", "switch", "catalog"}
    for msg in (first, second):
        memory_records = [item for item in _record(msg) if item.get("name") == "memory"]
        assert memory_records
        assert all(item["kind"] == "memory" and item["kind"] not in legacy_kinds for item in memory_records)


@pytest.mark.parametrize("keep_all_turns", [False, True])
async def test_service_occupancy_drops_current_turn_reasoning_after_tool_turn(keep_all_turns: bool) -> None:
    middleware = SystemReminderMiddleware(memory_text=_MEMORY)
    options = {"reasoning": {"context": "all_turns"}} if keep_all_turns else {}

    async def _run_step(
        messages: list[Message],
        *,
        handle: str | None,
        answer_id: str,
        tool_call: bool,
        inputs: int,
        outputs: int,
        reasoning: int,
    ) -> None:
        contents = (
            [Content.from_function_call("c1", "lookup", arguments="{}")] if tool_call else [Content.from_text("ok")]
        )
        response = ChatResponse(
            messages=[Message("assistant", contents)],
            conversation_id=answer_id,
            usage_details={
                "input_token_count": inputs,
                "output_token_count": outputs,
                "reasoning_output_token_count": reasoning,
            },
        )
        ctx = ChatContext(
            client=object(),
            messages=list(messages),
            options={**options, **({"conversation_id": handle} if handle else {})},
        )

        async def call_next() -> None:
            ctx.result = response

        await middleware.process(ctx, call_next)

    # Step 1a: tool call with 5000 reasoning tokens — retained for step 1b within the turn.
    await _run_step(
        [_user("start")], handle=None, answer_id="resp_1a", tool_call=True, inputs=30000, outputs=5050, reasoning=5000
    )
    prefix_1a = middleware.confirmed_prefix("resp_1a")
    assert prefix_1a is not None
    assert prefix_1a.tokens == 35050
    assert prefix_1a.turn_reasoning == (0 if keep_all_turns else 5000)

    # Step 1b: final answer with 2000 reasoning tokens (inputs include step 1a's 5000 reasoning).
    await _run_step(
        [_assistant("tool result")],
        handle="resp_1a",
        answer_id="resp_1b",
        tool_call=False,
        inputs=35200,
        outputs=2020,
        reasoning=2000,
    )
    prefix_1b = middleware.confirmed_prefix("resp_1b")
    assert prefix_1b is not None
    assert prefix_1b.turn_reasoning == 0
    assert prefix_1b.tokens == (37220 if keep_all_turns else 30220)


@pytest.mark.parametrize("wrapped", [False, True])
async def test_poll_confirmation_restores_rolled_back_delivery_records(wrapped: bool) -> None:
    middleware = SystemReminderMiddleware(memory_text=_MEMORY, skill_catalog_provider=lambda: _CATALOG)
    middleware.prepare_turn()
    carrier = _user("carry")
    snapshot = snapshot_message_properties([carrier])
    token = {"response_id": "resp_1"}

    # Creation records delivery on carrier, then a failed poll rolls back message properties.
    await _service_call(middleware, [carrier], handle=None, answer=None, pending=token)
    assert any(item.get("name") == "memory" for item in _record(carrier))
    restore_message_properties([carrier], snapshot)
    assert _RECORD not in carrier.additional_properties

    # Matching terminal poll confirms the response and checkpointing restores rolled-back records.
    await _service_call(middleware, [], handle=None, answer="resp_1", options={"continuation_token": token})
    # A later wire view shares the restored properties, without an analytics ID.
    checkpoint = middleware.catalog_checkpoint("resp_1", messages=[copy(carrier) if wrapped else carrier])
    assert checkpoint is not None
    names = {item.get("name") for item in _record(carrier)}
    assert {"memory", "skills"} <= names
    restored = SystemReminderMiddleware(memory_text=_MEMORY, skill_catalog_provider=lambda: _CATALOG)
    restored.restore_catalog_checkpoint("resp_1", {"messages": [carrier], SERVICE_CATALOGS_KEY: checkpoint})
    confirmed = restored.confirmed_prefix("resp_1")
    assert confirmed is not None and confirmed.versions["memory"] == _MEMORY


@pytest.mark.parametrize(
    "new_memory,expected",
    [("# Auto-loaded memory\n\nNew.", "These memory files replace"), ("", "no longer apply"), (_MEMORY, _MEMORY)],
)
async def test_archived_memory_emits_replacement_or_withdrawal_when_changed(new_memory: str, expected: str) -> None:
    from types import SimpleNamespace

    first = _user("folded")
    await enrich_call(SystemReminderMiddleware(memory_text=_MEMORY), [first])
    reader = SystemReminderMiddleware(memory_text=new_memory)
    reader.note_archived_memory({"compressed_msgs": [SimpleNamespace(messages=[first])]})

    # A failed attempt rolled back before an answer must keep the replacement/withdrawal notice on retry.
    attempt = _user("after fold")
    snapshot = snapshot_message_properties([attempt])
    failed = await enrich_call(reader, [attempt])
    assert _count(failed, expected) == 1
    restore_message_properties([attempt], snapshot)

    sent = await _service_call(reader, [attempt], handle=None, answer="resp_1")
    assert _count(sent, expected) == 1
    if new_memory == _MEMORY:
        assert _count(sent, "These memory files replace") == 0
    if new_memory == "":
        # A subsequent fold after an answered withdrawal must not repeat the withdrawal notice.
        later = await enrich_call(reader, [_user("after second fold")])
        assert _count(later, "no longer apply") == 0


@pytest.mark.parametrize("new_memory", ["# Auto-loaded memory\n\nRule B", ""])
async def test_memory_change_and_fold_in_same_call_does_not_duplicate_or_drop_carried(new_memory: str) -> None:
    first = _user("turn 1")
    await enrich_call(SystemReminderMiddleware(memory_text=_MEMORY), [first])
    second = _user("turn 2")
    reader = SystemReminderMiddleware(memory_text=new_memory)
    reader.prepare_turn()

    async def fold_first(messages: list[Message]) -> list[Message]:
        messages[0].additional_properties[EXCLUDED_KEY] = True
        reader.restore_folded_reminders(messages)
        return messages[1:]

    sent = await _service_call(reader, [first, second], handle=None, answer="resp_2", prepare=fold_first)
    memory_records = [item for item in _record(second) if item.get("name") == "memory"]
    assert len(memory_records) == 1
    confirmed = reader.confirmed_prefix("resp_2")
    assert confirmed is not None
    if new_memory:
        assert _count(sent, "Rule B") == 1
        assert _count(sent, "These memory files replace") == 1
        assert "Rule B" in confirmed.versions["memory"]
    else:
        assert _count(sent, "no longer apply") == 1
        assert confirmed.versions["memory"] == "Previously provided memory files no longer apply."


@pytest.mark.parametrize("case", ["informational", "answered"])
async def test_service_occupancy_drops_reasoning_for_non_actionable_tool_calls(case: str) -> None:
    middleware = SystemReminderMiddleware(memory_text=_MEMORY)
    if case == "informational":
        call = Content.from_function_call("c1", "apply_patch", arguments="{}")
        call.informational_only = True
        contents = [call, Content.from_text("done")]
    else:
        contents = [
            Content.from_function_call("c1", "lookup", arguments="{}"),
            Content.from_function_result("c1", result="ok"),
            Content.from_text("done"),
        ]
    response = ChatResponse(
        messages=[Message("assistant", contents)],
        conversation_id="resp_1",
        usage_details={
            "input_token_count": 31800,
            "output_token_count": 8000,
            "reasoning_output_token_count": 7970,
        },
    )
    ctx = ChatContext(client=object(), messages=[_user("start")], options={})

    async def call_next() -> None:
        ctx.result = response

    await middleware.process(ctx, call_next)
    prefix = middleware.confirmed_prefix("resp_1")
    assert prefix is not None
    assert prefix.turn_reasoning == 0
    assert prefix.tokens == 31830


@pytest.mark.parametrize(
    "entry", [{"kind": "memory", "text": "STALE-SECRET"}, {"kind": "memory", "name": "runtime", "text": "STALE-SECRET"}]
)
async def test_damaged_memory_record_is_still_retired_and_unnamed_catalog_omitted_from_checkpoint(
    entry: dict[str, str],
) -> None:
    first = _user("before")
    first.additional_properties[_RECORD] = [entry, {"kind": "catalog", "text": "UNNAMED-BODY"}]
    reader = SystemReminderMiddleware(memory_text="")
    sent = await _service_call(reader, [first, _user("after")], handle=None, answer="resp_1")
    assert _count(sent, "STALE-SECRET") == 0
    assert _count(sent, "no longer apply") == 1
    checkpoint = reader.catalog_checkpoint("resp_1")
    assert checkpoint is not None
    assert "UNNAMED-BODY" not in str(checkpoint)
    assert "STALE-SECRET" not in str(checkpoint)


@pytest.mark.parametrize("mode", ["direct", "stream", "poll"])
@pytest.mark.parametrize("new_memory,notice", [("", "no longer apply"), ("Rule B", "These memory files replace")])
@pytest.mark.parametrize("restore", [False, True])
async def test_folded_away_memory_change_is_reoffered_after_answer(
    mode: str, new_memory: str, notice: str, restore: bool
) -> None:
    """An answer cannot confirm a change whose carrier disappeared during preparation."""
    from chrys.service.context.providers.history import CompressibleHistoryProvider, _compress_state

    first = _user("old")
    await enrich_call(SystemReminderMiddleware(memory_text=_MEMORY), [first])
    reader = SystemReminderMiddleware(memory_text=new_memory)
    state: dict[str, Any] = {"messages": [first, _assistant("done")], "compressed_msgs": []}
    marker = CompressibleHistoryProvider.insert_marker(state, 1)
    _compress_state(state, marker, "one")
    reader.note_archived_memory(state)
    carrier = _user("folded")
    state["messages"].extend([carrier, _assistant("done")])
    marker = CompressibleHistoryProvider.insert_marker(state, 2)
    reader.prepare_turn()

    async def fold(messages: list[Message]) -> list[Message]:
        assert _count(messages, notice) == 1
        _compress_state(state, marker, "two")
        messages[0].additional_properties[EXCLUDED_KEY] = True
        assert reader.restore_folded_reminders(messages) is None
        return messages[1:]

    token = {"response_id": "resp_1"} if mode == "poll" else None
    sent = await _service_call(
        reader,
        [carrier, _assistant("work")],
        handle=None,
        answer=None if token else "resp_1",
        pending=token,
        stream=mode == "stream",
        prepare=fold,
    )
    assert _count(sent, notice) == 0
    archived = state["compressed_msgs"][-1].messages
    assert all(_RECORD not in message.additional_properties for message in archived)
    if token:
        await _service_call(reader, [], handle=None, answer="resp_1", options={"continuation_token": token})

    if restore:
        reader = SystemReminderMiddleware(memory_text=new_memory)
        reader.note_archived_memory(state)
    reader.prepare_turn()
    next_call = await _service_call(reader, [_user("next")], handle="resp_1", answer="resp_2")
    assert _count(next_call, notice) == 1
    reader.prepare_turn()
    later = await _service_call(reader, [_user("later")], handle="resp_2", answer="resp_3")
    assert _count(later, notice) == 0


@pytest.mark.parametrize("mode", ["direct", "stream", "poll"])
async def test_answered_wire_retry_confirms_replayed_withdrawal(mode: str) -> None:
    first = _user("old")
    await enrich_call(SystemReminderMiddleware(memory_text=_MEMORY), [first])
    reader = SystemReminderMiddleware(memory_text="")
    reader.note_archived_memory({"messages": [first]})
    reader.prepare_turn()
    carrier = _user("withdraw")
    # Wire retries share message properties. Only whole-run retries roll them back.
    await _service_call(reader, [first, carrier], handle=None, answer=None, fail=True)
    token = {"response_id": "resp_1"} if mode == "poll" else None
    sent = await _service_call(
        reader, [first, carrier], handle=None, answer=None, pending=token, stream=mode == "stream"
    )
    assert _count(sent, "no longer apply") == 1
    if token:
        await _service_call(reader, [], handle=None, answer="resp_1", options={"continuation_token": token})
    reader.prepare_turn()
    after_fold = await _service_call(reader, [_user("after fold")], handle=None, answer=None)
    assert _count(after_fold, "no longer apply") == 0


@pytest.mark.parametrize("tool_call", [False, True])
@pytest.mark.parametrize(
    "usage",
    [
        None,
        {"input_token_count": 31000, "reasoning_output_token_count": 500},
        {"input_token_count": 31000, "output_token_count": 0, "reasoning_output_token_count": 0},
    ],
)
async def test_unmetered_stored_reply_counts_toward_next_request_and_checkpoint(
    tool_call: bool, usage: UsageDetails | None
) -> None:
    reader = SystemReminderMiddleware(memory_text=_MEMORY)
    reader.prepare_turn()
    carrier = _user("start")
    blob = "answer " * 1000
    part = (
        Content.from_function_call("c1", "lookup", arguments=json.dumps({"query": blob}))
        if tool_call
        else Content.from_text(blob)
    )
    thought = "thinking " * 100
    ctx = ChatContext(client=object(), messages=[carrier], options={})

    async def call_next() -> None:
        await establish_request(ctx)
        reader.note_prepared_tokens(30000)
        ctx.result = ChatResponse(
            messages=[Message("assistant", [Content.from_text_reasoning(text=thought), part])],
            conversation_id="resp_1",
            usage_details=usage,
        )

    await reader.process(ctx, call_next)
    tokenizer = MixedLanguageTokenizer()
    expected = (31000 if usage else 30000) + estimate_message_tokens(Message("assistant", [part]), tokenizer)
    if tool_call:
        reasoning = usage.get("reasoning_output_token_count") if usage else None
        expected += reasoning or tokenizer.count_tokens(thought)
    checkpoint = reader.catalog_checkpoint("resp_1")
    assert checkpoint is not None and checkpoint["tokens"] == expected
    restored = SystemReminderMiddleware(memory_text=_MEMORY)
    restored.restore_catalog_checkpoint("resp_1", {"messages": [carrier], SERVICE_CATALOGS_KEY: checkpoint})

    async def check_prefix(messages: list[Message]) -> list[Message]:
        assert restored.held_context(tokenizer.count_tokens)[0] == expected
        return messages

    await _service_call(restored, [_user("next")], handle="resp_1", answer="resp_2", prepare=check_prefix)


@pytest.mark.parametrize(("inputs", "outputs"), [(None, 1000), (31000, None), (None, None), (31000, 0), (0, 1000)])
async def test_stored_reply_recovers_missing_counter_from_total(inputs: int | None, outputs: int | None) -> None:
    reader = SystemReminderMiddleware(memory_text=_MEMORY)
    ctx = ChatContext(client=object(), messages=[_user("start")], options={})

    async def call_next() -> None:
        await establish_request(ctx)
        reader.note_prepared_tokens(30000)
        ctx.result = ChatResponse(
            messages=[_assistant("ok")],
            conversation_id="resp_1",
            usage_details={
                "input_token_count": inputs,
                "output_token_count": outputs,
                "total_token_count": 32000,
                "reasoning_output_token_count": 950,
            },
        )

    await reader.process(ctx, call_next)
    prefix = reader.confirmed_prefix("resp_1")
    assert prefix is not None and prefix.tokens == 31050


@pytest.mark.parametrize(
    ("inputs", "outputs", "estimate"),
    [(None, 1000, 0), (None, 1000, 30000), (31000, None, 30000), (31000, 0, 30000), (0, 0, 30000)],
)
async def test_one_sided_total_does_not_replace_missing_usage(
    inputs: int | None, outputs: int | None, estimate: int
) -> None:
    reader = SystemReminderMiddleware(memory_text=_MEMORY)
    ctx = ChatContext(client=object(), messages=[_user("start")], options={})
    answer = _assistant("a long answer " * 100)

    async def call_next() -> None:
        await establish_request(ctx)
        reader.note_prepared_tokens(estimate)
        ctx.result = ChatResponse(
            messages=[answer],
            conversation_id="resp_1",
            usage_details={
                "input_token_count": inputs,
                "output_token_count": outputs,
                "total_token_count": inputs or outputs,
            },
        )

    await reader.process(ctx, call_next)
    prefix = reader.confirmed_prefix("resp_1")
    reply = outputs or estimate_message_tokens(answer, MixedLanguageTokenizer())
    expected = (inputs or estimate) + reply if inputs or estimate else 0
    assert prefix is not None and prefix.tokens == expected


@pytest.mark.parametrize("previous,current", [(1000, 5000), (5000, 1000)])
@pytest.mark.parametrize("poll", [False, True])
@pytest.mark.parametrize("projected", [0, 20000])
async def test_stored_history_reprices_changed_tools_after_restore(
    previous: int, current: int, poll: bool, projected: int
) -> None:
    writer = SystemReminderMiddleware(memory_text=_MEMORY)
    first = _user("before")
    token = {"response_id": "resp_1"} if poll else None

    async def create(messages: list[Message]) -> list[Message]:
        writer.note_fixed_overhead(previous)
        writer.note_prepared_tokens(35000)
        return messages

    await _service_call(writer, [first], handle=None, answer=None if poll else "resp_1", pending=token, prepare=create)
    if token:
        await _service_call(writer, [], handle=None, answer="resp_1", options={"continuation_token": token})
    checkpoint = writer.catalog_checkpoint("resp_1")
    assert checkpoint and checkpoint["fixed_tokens"] == previous

    reader, last_words = reminder_pair(memory_text=_MEMORY)
    reader.restore_catalog_checkpoint("resp_1", {"messages": [first], SERVICE_CATALOGS_KEY: checkpoint})
    strategy = _make_strategy(reminder_middleware=reader, last_words=last_words)
    # Learned overhead can already include the memory body.
    assert strategy.restore_calibration(6000, 1.0)

    async def prepare(messages: list[Message]) -> list[Message]:
        await strategy(
            messages,
            CompactionCallContext(
                partial_input=True,
                request_overhead_tokens=6000 + projected if projected else current,
                uncalibrated_overhead_tokens=current,
                projected_prefix_tokens=projected,
            ),
        )
        if projected:
            strategy.record_context_projection(projected, fixed_overhead=6000)
        assert strategy.estimated_context_input_tokens == 35000 + current - previous + strategy.raw_included_tokens - (
            projected - strategy.projected_prefix_overlap_tokens
        )
        return messages

    reader.prepare_turn()
    await _service_call(reader, [_user("next")], handle="resp_1", answer="resp_2", prepare=prepare)
    updated = reader.confirmed_prefix("resp_2")
    assert updated is not None and updated.fixed_tokens == current


@pytest.mark.parametrize("has_record", [False, True])
@pytest.mark.parametrize("current", [_MEMORY, ""])
async def test_checkpoint_preserves_occupancy_without_matching_catalogs(has_record: bool, current: str) -> None:
    writer = SystemReminderMiddleware(memory_text=_MEMORY)

    async def prepare(messages: list[Message]) -> list[Message]:
        writer.note_fixed_overhead(500)
        writer.note_prepared_tokens(27000)
        return messages

    messages = [_user("before")] if has_record else [_assistant("tool results")]
    await _service_call(writer, messages, handle=None, answer="resp_1", prepare=prepare)
    checkpoint = writer.catalog_checkpoint("resp_1")
    assert checkpoint is not None and bool(checkpoint["versions"]) == has_record

    reader = SystemReminderMiddleware(memory_text=current)
    state = {"messages": [], SERVICE_CATALOGS_KEY: checkpoint}
    reader.restore_catalog_checkpoint("resp_other", state)
    assert reader.confirmed_prefix("resp_other") is None
    reader.restore_catalog_checkpoint("resp_1", state)
    prefix = reader.confirmed_prefix("resp_1")
    assert prefix is not None and prefix.versions == ({"memory": ""} if has_record else {})
    assert prefix.tokens == 27000 and prefix.fixed_tokens == 500
    sent = await _service_call(reader, [_user("next")], handle="resp_1", answer="resp_2")
    assert _count(sent, _MEMORY) == int(bool(current))
    assert _count(sent, "These memory files replace") == int(has_record and bool(current))
    assert _count(sent, "no longer apply") == int(has_record and not current)
    state[SERVICE_CATALOGS_KEY] = reader.catalog_checkpoint("resp_2")
    reader.restore_catalog_checkpoint("resp_2", state)
    later = await _service_call(reader, [_user("later")], handle="resp_2", answer="resp_3")
    assert _count(later, "no longer apply") == 0


async def test_poll_confirmations_survive_a_later_failed_tool_request() -> None:
    from chrys.foundation.trajectory.metadata import ensure_analytics_item_id

    reader = SystemReminderMiddleware(memory_text=_MEMORY)
    retained = []
    for number in range(2):
        reader.prepare_turn()
        carrier = _user(f"input {number}")
        ensure_analytics_item_id(carrier.additional_properties)
        snapshot = snapshot_message_properties([carrier])
        response_id = f"resp_{number}"
        token = {"response_id": response_id}
        await _service_call(reader, [carrier], handle=None, answer=None, pending=token)
        restore_message_properties([carrier], snapshot)
        retained.append(deserialize_message(serialize_message(carrier)))
        await _service_call(reader, [], handle=None, answer=response_id, options={"continuation_token": token})

    await _service_call(reader, [_assistant("tool result")], handle="resp_1", answer=None, fail=True)
    assert all(_RECORD not in message.additional_properties for message in retained)
    reader.reapply_confirmed_deliveries(retained)
    reader.clear_service_catalogs()
    for message in retained:
        assert [r["text"] for r in _record(message) if r.get("name") == "memory"] == [_MEMORY]

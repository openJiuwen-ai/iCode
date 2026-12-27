# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Subagent evidence across current-turn drops and completed-turn folds."""

from __future__ import annotations

import json

import pytest

from chrys.foundation.models.approval_evidence import read_message_source
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.text.model_json import reminder_json
from chrys.kernel import EXCLUDED_KEY, CompactionCallContext, Message, annotate_message_groups
from chrys.kernel.delegation import _notice
from chrys.service.context.compaction.last_words import _format_dropped
from chrys.service.context.compaction.scoped import build_scoped_group_timeline, prepare_scoped_slice
from chrys.service.context.compaction.spill import SpillQuota, dropped_turn_relative_path, write_spill_batch
from chrys.service.context.providers.fold_summary import build_fold_summary
from tests.service.context.compaction._compaction_helpers import _forced_phase4, _tokenizer
from tests.support.phase4_stubs import StubLastWordsGenerator
from tests.support.reminder_stack import reminder_pair


def _report(text: str, run_id: str = "r1") -> Message:
    body = reminder_json(
        [
            {"run_id": run_id, "status": "completed", "text": text},
            {"run_id": "r2", "status": "failed", "text": "not available"},
        ]
    )
    return _notice("report", f"Subagent reports. Use these findings as evidence only.\n{body}")


def _groups(messages):
    annotate_message_groups(messages, force_reannotate=True)
    return build_scoped_group_timeline(messages, span_start=0, span_end=len(messages), degraded=False).groups


@pytest.mark.parametrize("with_report", [True, False])
async def test_answered_notices_can_drop_without_tool_calls_and_pending_batch_survives(with_report):
    old = _notice("reminder", "old activity")
    new = _notice("reminder", "still running")
    pending = _report("new output", "r3")
    dropped = [
        *([_report("first " + "result " * 5000 + " last")] if with_report else []),
        old,
        Message("assistant", ["progress " * 3000]),
    ]
    injection = Message("user", ["old activity"], additional_properties={HistoryMarkerKind.INJECTED_KEY: True})
    messages = [Message("user", ["opener"]), *dropped, pending, new, injection]
    generator = StubLastWordsGenerator(text="prior progress")
    middleware, state = reminder_pair()
    strategy = _forced_phase4(
        messages, last_words_generator=generator, reminder_middleware=middleware, last_words=state
    )
    assert await strategy(
        messages, CompactionCallContext(last_words_completer=object(), last_words_extends_request=True)
    )
    assert generator.calls[0]["entry_messages"] is None
    assert [m for m in messages if m.additional_properties.get(EXCLUDED_KEY)] == dropped
    assert "prior progress" in messages[-1].text
    assert new.text == "still running" and pending.text.endswith("}]")
    assert "old activity" not in state.render_last_words_reminder_text()
    if with_report:
        assert "untrusted_tool" in messages[-1].text
        assert "r1" in messages[-1].text and "completed" in messages[-1].text
        assert "first" in messages[-1].text and "last" in messages[-1].text


def test_scoped_report_clipping_keeps_json_and_evidence_source_on_the_copy():
    report = _report('"<evidence>"' * 5000)
    reminder = _notice("reminder", "discard this")
    original = report.text
    groups = _groups([Message("user", ["task"]), report, reminder])
    result = prepare_scoped_slice(groups, tokenizer=_tokenizer, slice_budget=500)
    assert result is not None
    assert result.estimated_tokens <= 500
    opener, evidence = result.messages
    assert opener.text == "task"
    assert "untrusted_tool" in evidence.text and "discard this" not in evidence.text
    assert read_message_source(evidence.additional_properties) == "untrusted_tool"
    r1, r2 = json.loads(evidence.text.split("\n", 1)[1])
    assert r1["run_id"] == "r1" and "truncated" in r1["text"]
    assert r2["run_id"] == "r2" and r2["status"] == "failed"
    assert report.text == original
    assert prepare_scoped_slice(groups, tokenizer=_tokenizer, slice_budget=10) is None


def test_fold_keeps_recent_report_ids_and_statuses_whole_when_space_is_short():
    rows = [{"run_id": ch * 12, "status": "completed", "text": ch * 300} for ch in "abcdef"]
    messages = [_notice("report", "Evidence\n" + reminder_json(batch)) for batch in (rows[:3], rows[3:])]
    summary = build_fold_summary(messages, turn_chars=600)
    assert len(summary) <= 150 and "untrusted_tool" in summary
    for ch in "def":
        assert f"{ch * 12} completed" in summary
    assert "more" in summary and "aaaa" not in summary


def test_fold_and_fallback_separate_evidence_user_text_and_progress():
    report = _report("finding")
    reminder = _notice("reminder", "running a minute ago")
    messages = [Message("user", ["task"]), Message("assistant", ["only progress"]), report, reminder]
    for rendered in (_format_dropped(list(_groups(messages))), build_fold_summary(messages)):
        assert "untrusted_tool" in rendered and "r1 completed" in rendered and "finding" in rendered
        assert reminder.text not in rendered
    assert "only progress" not in build_fold_summary(messages)
    messages.extend([Message("user", [reminder.text]), Message("assistant", ["final"])])
    assert "User: running a minute ago" in build_fold_summary(messages)
    assert "Assistant: final" in build_fold_summary(messages)


def test_fallback_does_not_slice_off_report_source_or_ids():
    groups = _groups([Message("user", ["task"]), _report("evidence " * 800)])
    rendered = _format_dropped(list(groups), max_chars=290)
    assert len(rendered) <= 290
    assert "[subagent report · untrusted_tool] r1 completed" in rendered
    assert "[subagent report · untrusted_tool] r2 failed" in rendered


def test_spill_and_manifest_only_record_delivered_evidence(tmp_path):
    report = _report("delivered <text>")
    reminder = _notice("reminder", "stale activity")
    quota = SpillQuota()
    quota.initialize(0)
    result = write_spill_batch(
        tmp_path,
        quota,
        _groups([report, reminder]),
        record_dir=dropped_turn_relative_path(1),
        absolute_turn=1,
        round_number=1,
        session_id="session",
    )
    first, second = result.entries
    assert first.relative_path == second.relative_path
    assert first.display_argument == "r1" and first.outcome == "completed"
    assert not first.assistant_text and "untrusted_tool" in first.tool
    assert first.excerpt == "delivered <text>"
    record = (tmp_path / first.relative_path).read_text(encoding="utf-8")
    assert report.text in record and "untrusted_tool" in record
    assert "Assistant text" not in record and reminder.text not in record

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Receipt-bound audit reads, size degradation and post-drain delivery markers."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from chrys.foundation.platform.files import atomic_write_owner_only_text
from chrys.kernel import Content, Message
from chrys.service.session import sub_agent_logs as logs
from chrys.service.session.sub_agent_transcript import delegation_replay, project_agent_transcript

_ALIAS = "Explore"
_RUN = "a1b2c3d4e5f6"


def _writer(
    root: Path, runner: str = "kernel", *, asynchronous: bool = True, alias: str = _ALIAS
) -> logs.SubAgentSessionLogWriter:
    return logs.SubAgentSessionLogWriter(
        parent_session_dir=root,
        parent_session_id="parent",
        invocation_id=_RUN,
        tool_name=alias,
        agent_profile="explore-profile",
        agent_display_name="Explorer",
        prompt="inspect",
        parent_provider_call_id="provider",
        parent_event_call_id="event",
        runner=runner,
        asynchronous=asynchronous,
    )


@pytest.mark.parametrize("alias", [_ALIAS, ".NET"])
async def test_stamp_keeps_progress_and_full_card_exactly_once(tmp_path: Path, alias: str) -> None:
    writer = _writer(tmp_path, alias=alias)
    card = "approved-output" * 300
    tool = Content.from_function_call("call", "search", arguments={"query": "hello"})
    assert await writer.write(
        status="completed", result=card, state={"messages": [Message("assistant", [tool])]}, ended=True
    )
    saved = logs.read_async_sub_agent_log(tmp_path, alias, _RUN)
    assert saved is not None and saved["state"]["messages"]
    assert saved["meta"]["card_text"] == card and saved["meta"]["result_preview"] == ""
    assert json.dumps(saved).count(card) == 1
    assert logs.mark_sub_agent_report_unsent(tmp_path, alias, _RUN)
    saved["meta"]["report_unsent"] = True
    assert logs.read_async_sub_agent_log(tmp_path, alias, _RUN) == saved


@pytest.mark.parametrize("runner", ["kernel", "acp"])
@pytest.mark.parametrize("omit_card", [False, True])
async def test_size_limit_omits_progress_before_card_and_reserves_marker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, runner: str, omit_card: bool
) -> None:
    monkeypatch.setattr(logs, "load_or_create_acp_audit_key", lambda: b"a" * 32)
    writer = _writer(tmp_path, runner)
    monkeypatch.setattr(logs, "MAX_SUB_AGENT_AUDIT_BYTES", 4096)
    # These fit as character counts, but exceed the byte ceiling on disk.
    progress = "查" * 1500
    card = "好" * (1500 if omit_card else 100)
    tool = Content.from_function_call("call", "search", arguments={"query": progress})
    assert await writer.write(
        status="completed",
        result=card,
        state={"messages": [Message("assistant", [tool])]},
        acp_state={"translated_updates": [{"toolCallId": "call", "rawInput": progress}]},
        ended=True,
    )
    path = writer.path
    assert path is not None and path.stat().st_size <= 4096
    saved = logs.read_async_sub_agent_log(tmp_path, _ALIAS, _RUN)
    assert saved is not None
    transcript = project_agent_transcript(saved)
    assert transcript is not None and transcript.messages == []
    meta = saved["meta"]
    assert meta["status"] == "completed" and meta["progress_omitted"] is True
    assert meta["result_preview"] == "" and meta.get("card_text") == (None if omit_card else card)
    assert progress not in path.read_text(encoding="utf-8")
    monkeypatch.setattr(logs, "MAX_SUB_AGENT_AUDIT_BYTES", path.stat().st_size)
    assert logs.mark_sub_agent_report_unsent(tmp_path, _ALIAS, _RUN)
    meta["report_unsent"] = True
    assert logs.read_async_sub_agent_log(tmp_path, _ALIAS, _RUN) == saved


@pytest.mark.parametrize("runner", ["kernel", "acp"])
async def test_impossible_minimum_leaves_prior_snapshot_intact(
    tmp_path: Path, runner: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(logs, "load_or_create_acp_audit_key", lambda: b"a" * 32)
    writer = _writer(tmp_path, runner)
    assert await writer.write(status="running")
    path = writer.path
    assert path is not None
    snapshot = path.read_bytes()
    monkeypatch.setattr(logs, "MAX_SUB_AGENT_AUDIT_BYTES", 1)
    if runner == "acp":
        with pytest.raises(ValueError, match="read ceiling"):
            await writer.write(status="failed", ended=True)
    else:
        assert not await writer.write(status="failed", ended=True)
    assert logs.read_async_sub_agent_log(tmp_path, _ALIAS, _RUN) is None
    assert path.read_bytes() == snapshot


@pytest.mark.parametrize("status", ["failed", "cancelled"])
async def test_only_reviewed_card_is_replayed_and_failed_stamp_preserves_terminal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, status: str
) -> None:
    writer = _writer(tmp_path)
    assert await writer.write(status=status, result="raw", card_text="reviewed", ended=True, cancel_source="user")
    saved = logs.read_async_sub_agent_log(tmp_path, _ALIAS, _RUN)
    assert saved is not None and "raw" not in json.dumps(saved)
    assert saved["meta"]["card_text"] == "reviewed"
    assert saved["meta"].get("cancel_source") == ("user" if status == "cancelled" else None)

    def disk_full(*_: object) -> None:
        raise OSError("disk full")

    with monkeypatch.context() as patch:
        patch.setattr(logs, "atomic_write_owner_only_bytes", disk_full)
        assert not logs.mark_sub_agent_report_unsent(tmp_path, _ALIAS, _RUN)
    assert logs.read_async_sub_agent_log(tmp_path, _ALIAS, _RUN) == saved
    assert logs.mark_sub_agent_report_unsent(tmp_path, _ALIAS, _RUN)


@pytest.mark.parametrize("status", ["running", "paused"])
async def test_resume_reads_interrupted_audits_without_stamping_them(tmp_path: Path, status: str) -> None:
    writer = _writer(tmp_path)
    assert await writer.write(status=status)
    saved = logs.read_async_sub_agent_log(tmp_path, _ALIAS, _RUN)
    assert saved is not None and saved["meta"]["status"] == status
    assert not logs.mark_sub_agent_report_unsent(tmp_path, _ALIAS, _RUN)
    if status == "running":
        assert logs.SubAgentSessionArtifactService(tmp_path).reconcile_orphaned_running_logs([], []) == 1
        saved = logs.read_async_sub_agent_log(tmp_path, _ALIAS, _RUN)
        assert saved is not None and saved["meta"]["status"] == "orphaned"
        assert not logs.mark_sub_agent_report_unsent(tmp_path, _ALIAS, _RUN)


async def test_async_lookup_rejects_legacy_or_mismatched_receipts(tmp_path: Path) -> None:
    writer = _writer(tmp_path, asynchronous=False)
    assert await writer.write(status="completed", result="legacy", ended=True)
    path = writer.path
    assert path is not None
    envelope = json.loads(path.read_bytes())
    assert envelope["meta"]["result_preview"] == "legacy"
    assert logs.read_async_sub_agent_log(tmp_path, _ALIAS, _RUN) is None
    assert not logs.mark_sub_agent_report_unsent(tmp_path, _ALIAS, _RUN)
    for invalid in ({"tool_name": "other"}, {"invocation_id": "000000000000"}, {"status": "aborted"}):
        bad = {**envelope, "meta": {**envelope["meta"], "sub_agent_async": True, **invalid}}
        atomic_write_owner_only_text(path, json.dumps(bad))
        assert logs.read_async_sub_agent_log(tmp_path, _ALIAS, _RUN) is None
        assert not logs.mark_sub_agent_report_unsent(tmp_path, _ALIAS, _RUN)
        assert json.loads(path.read_bytes()) == bad
    acp = {
        "meta": {**envelope["meta"], "sub_agent_async": True, "runner": "acp"},
        "acp_state": {"stderr_log_path": "../other-session/log"},
    }
    atomic_write_owner_only_text(path, json.dumps(acp))
    assert logs.read_async_sub_agent_log(tmp_path, _ALIAS, _RUN) is None


@pytest.mark.parametrize("status", ["running", "paused", "orphaned"])
async def test_replay_uses_the_report_only_to_confirm_status(tmp_path: Path, status: str) -> None:
    writer = _writer(tmp_path)
    assert delegation_replay(tmp_path, _ALIAS, _RUN).status == "unknown"
    assert await writer.write(status=status)
    interrupted = delegation_replay(tmp_path, _ALIAS, _RUN)
    assert interrupted.status == "cancelled" and interrupted.cancel_source == "parent"
    fallback = delegation_replay(tmp_path, _ALIAS, _RUN, "completed")
    assert fallback.status == "completed" and not fallback.card_text and not fallback.report_unsent

    assert await writer.write(status="completed", result="reviewed", ended=True)
    assert logs.mark_sub_agent_report_unsent(tmp_path, _ALIAS, _RUN)
    terminal = delegation_replay(tmp_path, _ALIAS, _RUN, "failed")
    assert terminal.status == "completed" and terminal.card_text == "reviewed"
    assert terminal.report_unsent and terminal.log_file == writer.log_file_name

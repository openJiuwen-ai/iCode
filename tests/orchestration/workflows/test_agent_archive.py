# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Archive atomicity, bounded reads and shared compressed-history occurrence identity."""

from __future__ import annotations

import asyncio
import copy
import json
import logging
from collections.abc import Mapping
from pathlib import Path
from threading import Event
from typing import Any
from unittest.mock import create_autospec

import pytest

import chrys.orchestration.workflows.agent_archive as archive_module
from chrys.foundation.trajectory.metadata import ensure_analytics_item_id
from chrys.kernel import Message
from chrys.orchestration.workflows.agent_archive import AgentNodeArchive
from chrys.service.context.providers.history import CompressedBlock
from chrys.service.session.sub_agent_logs import SubAgentLogStats
from chrys.service.workflows import transcript as transcript_module
from chrys.service.workflows.store import (
    NODE_RECORD_SESSION,
    NODE_RECORD_USAGE,
    RunSpec,
    WorkflowRunStore,
    WorkflowStorageFailed,
    node_value_path,
)
from chrys.service.workflows.transcript import NodeUsage, read_node_transcript, read_node_usage
from tests.service.workflows.test_store import header
from tests.support.waiting import wait_for


async def test_compressed_archive_deduplicates_identity_not_equal_content(tmp_path: Path) -> None:
    store = WorkflowRunStore.open(
        spec=RunSpec(manifest={}, environment={}, resolved_nodes=()),
        input_text="go",
        run_dir=tmp_path / "run",
        header=header(),
        source=b"",
    )
    archive = AgentNodeArchive(store, activation_id="a@iter#1", invocation_id="inv", profile_name="QA")
    original = Message("assistant", ["Repeated output"], message_id="msg_1")
    repeated = Message("assistant", ["Repeated output"], message_id="msg_1")
    for message in (original, repeated):
        ensure_analytics_item_id(message.additional_properties)
    state = {
        "messages": [original, repeated],
        "compressed_msgs": [
            CompressedBlock(compressed_context_id="block", messages=[copy.deepcopy(original)], summary_text="summary")
        ],
    }
    try:
        await archive.write(
            attempt=1, status="completed", error="", state=state, acp_state=None, stats=SubAgentLogStats()
        )
    finally:
        await store.close()
    loaded = read_node_transcript(store.run_dir, "a@iter#1", 1)
    assert loaded is not None
    assert len(loaded.replay.messages) == 2
    assert [message["contents"][0]["text"] for message in loaded.replay.messages] == ["Repeated output"] * 2


async def test_cancellation_drains_atomic_write_before_releasing_archive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = WorkflowRunStore.open(
        spec=RunSpec(manifest={}, environment={}, resolved_nodes=()),
        input_text="go",
        run_dir=tmp_path / "run",
        header=header(),
        source=b"",
    )
    archive = AgentNodeArchive(store, activation_id="a@iter#1", invocation_id="inv", profile_name="QA")
    started, release = Event(), Event()
    write = store.write_node_value

    def delayed(activation_id: str, attempt: int, kind: str, payload: Mapping[str, Any]) -> Path:
        started.set()
        assert release.wait(timeout=10)
        return write(activation_id, attempt, kind, payload)

    monkeypatch.setattr(store, "write_node_value", create_autospec(write, side_effect=delayed))
    task = asyncio.create_task(
        archive.write(
            attempt=1,
            status="cancelled",
            error="",
            state={"messages": [Message("user", ["input"])]},
            acp_state=None,
            stats=SubAgentLogStats(),
        )
    )
    try:
        await wait_for(lambda: started.is_set() or task.done())
        if task.done():
            await task
        assert started.is_set()
        task.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        loaded = read_node_transcript(store.run_dir, "a@iter#1", 1)
        assert loaded is not None and loaded.status == "cancelled"
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        await store.close()


@pytest.mark.parametrize("invalid", ["identity", "oversized", "json"])
async def test_invalid_archive_fails_closed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, invalid: str) -> None:
    store = WorkflowRunStore.open(
        spec=RunSpec(manifest={}, environment={}, resolved_nodes=()),
        input_text="go",
        run_dir=tmp_path / "run",
        header=header(),
        source=b"",
    )
    archive = AgentNodeArchive(store, activation_id="a@iter#1", invocation_id="inv", profile_name="QA")
    try:
        await archive.write(attempt=1, status="completed", error="", state={}, acp_state=None, stats=SubAgentLogStats())
    finally:
        await store.close()
    path = node_value_path(store.run_dir, "a@iter#1", 1, NODE_RECORD_SESSION)
    if invalid == "oversized":
        monkeypatch.setattr(transcript_module, "MAX_SUB_AGENT_AUDIT_BYTES", 32)
    elif invalid == "json":
        path.write_bytes(b"{")
    else:
        path.write_text(path.read_text().replace('"attempt": 1', '"attempt": 2'))
    with pytest.raises(ValueError):
        read_node_transcript(store.run_dir, "a@iter#1", 1)


async def test_running_checkpoint_failure_can_be_repaired_by_terminal_snapshot(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = WorkflowRunStore.open(
        spec=RunSpec(manifest={}, environment={}, resolved_nodes=()),
        input_text="go",
        run_dir=tmp_path / "run",
        header=header(),
        source=b"",
    )
    archive = AgentNodeArchive(store, activation_id="a@iter#1", invocation_id="inv", profile_name="QA")
    write = store.write_node_value
    fail_checkpoint = True

    def faulty_write(activation_id: str, attempt: int, kind: str, payload: Mapping[str, Any]) -> Path:
        if fail_checkpoint:
            raise WorkflowStorageFailed("temporary archive failure")
        return write(activation_id, attempt, kind, payload)

    monkeypatch.setattr(store, "write_node_value", create_autospec(write, side_effect=faulty_write))
    try:
        await archive.write(attempt=1, status="running", error="", state={}, acp_state=None, stats=SubAgentLogStats())
        fail_checkpoint = False
        await archive.write(attempt=1, status="completed", error="", state={}, acp_state=None, stats=SubAgentLogStats())
        loaded = read_node_transcript(store.run_dir, "a@iter#1", 1)
        assert loaded is not None and loaded.status == "completed"
    finally:
        await store.close()


@pytest.mark.parametrize("status", ["completed", "failed", "cancelled"])
async def test_terminal_serialization_failure_is_a_storage_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, status: str
) -> None:
    store = WorkflowRunStore.open(
        spec=RunSpec(manifest={}, environment={}, resolved_nodes=()),
        input_text="go",
        run_dir=tmp_path / "run",
        header=header(),
        source=b"",
    )
    archive = AgentNodeArchive(store, activation_id="a@iter#1", invocation_id="inv", profile_name="QA")
    failure = TypeError("cannot serialize transcript")
    monkeypatch.setattr(
        archive_module,
        "serialize_state",
        create_autospec(archive_module.serialize_state, side_effect=failure),
    )
    try:
        with pytest.raises(WorkflowStorageFailed, match=r"a@iter#1 attempt 1.*cannot serialize transcript") as caught:
            await archive.write(attempt=1, status=status, error="", state={}, acp_state=None, stats=SubAgentLogStats())
        assert caught.value.__cause__ is failure
    finally:
        await store.close()


async def test_checkpoint_coalesces_updates_and_terminal_close_drains_writer() -> None:
    from chrys.orchestration.workflows.agent_archive import CoalescedCheckpoint

    entered, release = asyncio.Event(), asyncio.Event()
    snapshots = []
    value = 0

    async def write():
        snapshots.append(value)
        entered.set()
        await release.wait()

    checkpoint = CoalescedCheckpoint(write, interval=0.01)
    close = None
    try:
        for index in range(100):
            value = index
            checkpoint.changed()
        await wait_for(entered.is_set)
        assert snapshots == [99]
        value = 100
        checkpoint.changed()
        close = asyncio.create_task(checkpoint.close())
        await wait_for(checkpoint._closed.is_set)
        assert not close.done()
    finally:
        release.set()
        await checkpoint.close()
        if close is not None:
            await close
    # Closing discarded the timer but drained the old writer. The caller's
    # terminal snapshot now takes precedence, including the last dirty update.
    snapshots.append(value)
    checkpoint.changed()
    assert snapshots == [99, 100]


async def test_add_usage_tokens_updates_usage_summary_without_reading_oversized_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P2: add_usage_tokens() updates NODE_RECORD_USAGE only and stays independent of session size."""
    store = WorkflowRunStore.open(
        spec=RunSpec(manifest={}, environment={}, resolved_nodes=()),
        input_text="go",
        run_dir=tmp_path / "run",
        header=header(),
        source=b"",
    )
    archive = AgentNodeArchive(store, activation_id="a@iter#1", invocation_id="inv", profile_name="QA")
    stats = SubAgentLogStats(tool_call_count=2, total_tokens=120, total_usage_tokens=120, usage_unreported_attempts=0)
    try:
        await archive.write(
            attempt=1,
            status="completed",
            error="",
            state={"messages": [Message("user", ["input" * 50]), Message("assistant", ["reply" * 50])]},
            acp_state=None,
            stats=stats,
        )
        session_path = node_value_path(store.run_dir, "a@iter#1", 1, NODE_RECORD_SESSION)
        original_session_bytes = session_path.read_bytes()
        assert len(original_session_bytes) > 64

        monkeypatch.setattr(transcript_module, "MAX_SUB_AGENT_AUDIT_BYTES", 32)
        with pytest.raises(ValueError):
            read_node_transcript(store.run_dir, "a@iter#1", 1)

        updated = await archive.add_usage_tokens(1, 18)
    finally:
        await store.close()

    assert updated == NodeUsage(tool_calls=2, usage_tokens=138, unreported_attempts=0)
    assert session_path.read_bytes() == original_session_bytes
    assert read_node_usage(store.run_dir, "a@iter#1", 1) == NodeUsage(
        tool_calls=2, usage_tokens=138, unreported_attempts=0
    )

    monkeypatch.undo()
    loaded = read_node_transcript(store.run_dir, "a@iter#1", 1)
    assert loaded is not None
    assert loaded.usage == NodeUsage(tool_calls=2, usage_tokens=138, unreported_attempts=0)
    assert loaded.context_tokens == 120


async def test_read_node_transcript_falls_back_to_session_meta_when_usage_summary_missing(tmp_path: Path) -> None:
    """Legacy archives without NODE_RECORD_USAGE fall back to NODE_RECORD_SESSION metadata."""
    store = WorkflowRunStore.open(
        spec=RunSpec(manifest={}, environment={}, resolved_nodes=()),
        input_text="go",
        run_dir=tmp_path / "run",
        header=header(),
        source=b"",
    )
    archive = AgentNodeArchive(store, activation_id="a@iter#1", invocation_id="inv", profile_name="QA")
    stats = SubAgentLogStats(tool_call_count=3, total_tokens=90, total_usage_tokens=150, usage_unreported_attempts=1)
    try:
        await archive.write(
            attempt=1, status="completed", error="", state={"messages": []}, acp_state=None, stats=stats
        )
    finally:
        await store.close()

    usage_path = node_value_path(store.run_dir, "a@iter#1", 1, NODE_RECORD_USAGE)
    usage_path.unlink()
    assert read_node_usage(store.run_dir, "a@iter#1", 1) is None

    loaded = read_node_transcript(store.run_dir, "a@iter#1", 1)
    assert loaded is not None
    assert loaded.usage == NodeUsage(tool_calls=3, usage_tokens=150, unreported_attempts=1)
    assert loaded.context_tokens == 90


@pytest.mark.parametrize("corrupt_kind", ["corrupt", "oversized"])
async def test_read_node_transcript_falls_back_to_session_meta_when_usage_summary_unreadable(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, corrupt_kind: str
) -> None:
    """Corrupted or oversized NODE_RECORD_USAGE degrades replay to session.meta while keeping strict APIs fail-closed."""
    store = WorkflowRunStore.open(
        spec=RunSpec(manifest={}, environment={}, resolved_nodes=()),
        input_text="go",
        run_dir=tmp_path / "run",
        header=header(),
        source=b"",
    )
    archive = AgentNodeArchive(store, activation_id="a@iter#1", invocation_id="inv", profile_name="QA")
    stats = SubAgentLogStats(tool_call_count=3, total_tokens=90, total_usage_tokens=150, usage_unreported_attempts=1)
    try:
        await archive.write(
            attempt=1,
            status="completed",
            error="",
            state={"messages": [Message("user", ["hello"]), Message("assistant", ["world"])]},
            acp_state=None,
            stats=stats,
        )
        usage_path = node_value_path(store.run_dir, "a@iter#1", 1, NODE_RECORD_USAGE)
        if corrupt_kind == "corrupt":
            usage_path.write_bytes(b"{")
        else:
            usage_path.write_text('{"schema_version":1,"pad":"' + "x" * 5000 + '"}', encoding="utf-8")

        with caplog.at_level(logging.WARNING, logger="chrys.service.workflows.transcript"):
            loaded = read_node_transcript(store.run_dir, "a@iter#1", 1)

        assert loaded is not None
        assert [m["contents"][0]["text"] for m in loaded.replay.messages] == ["hello", "world"]
        assert loaded.usage == NodeUsage(tool_calls=3, usage_tokens=150, unreported_attempts=1)
        assert loaded.context_tokens == 90
        assert any("a@iter#1" in record.message and "falling back" in record.message for record in caplog.records)

        # Direct usage reads and billing writes must remain strictly fail-closed.
        with pytest.raises(ValueError):
            read_node_usage(store.run_dir, "a@iter#1", 1)
        with pytest.raises(WorkflowStorageFailed):
            await archive.add_usage_tokens(1, 10)
    finally:
        await store.close()


@pytest.mark.parametrize(
    "bad_payload",
    [
        {},
        {"tool_call_count": -1, "total_usage_tokens": 150, "usage_unreported_attempts": 1},
        {"tool_call_count": True, "total_usage_tokens": 150, "usage_unreported_attempts": 1},
        {"tool_call_count": 3, "total_usage_tokens": "150", "usage_unreported_attempts": 1},
        {"tool_call_count": 3, "total_usage_tokens": 150},
    ],
)
async def test_read_node_transcript_falls_back_when_usage_summary_has_invalid_fields(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, bad_payload: dict[str, Any]
) -> None:
    """Valid JSON missing fields, with wrong types, or with negatives is rejected strictly and falls back on replay."""
    store = WorkflowRunStore.open(
        spec=RunSpec(manifest={}, environment={}, resolved_nodes=()),
        input_text="go",
        run_dir=tmp_path / "run",
        header=header(),
        source=b"",
    )
    archive = AgentNodeArchive(store, activation_id="a@iter#1", invocation_id="inv", profile_name="QA")
    stats = SubAgentLogStats(tool_call_count=3, total_tokens=90, total_usage_tokens=150, usage_unreported_attempts=1)
    try:
        await archive.write(
            attempt=1,
            status="completed",
            error="",
            state={"messages": [Message("user", ["hi"]), Message("assistant", ["ok"])]},
            acp_state=None,
            stats=stats,
        )
        usage_path = node_value_path(store.run_dir, "a@iter#1", 1, NODE_RECORD_USAGE)
        usage_path.write_text(json.dumps(bad_payload), encoding="utf-8")

        with caplog.at_level(logging.WARNING, logger="chrys.service.workflows.transcript"):
            loaded = read_node_transcript(store.run_dir, "a@iter#1", 1)

        assert loaded is not None
        assert loaded.usage == NodeUsage(tool_calls=3, usage_tokens=150, unreported_attempts=1)
        assert loaded.context_tokens == 90
        assert any("a@iter#1" in record.message and "falling back" in record.message for record in caplog.records)

        with pytest.raises(ValueError, match="usage record has invalid"):
            read_node_usage(store.run_dir, "a@iter#1", 1)
        with pytest.raises(WorkflowStorageFailed):
            await archive.add_usage_tokens(1, 10)
    finally:
        await store.close()


@pytest.mark.parametrize(
    "stale_payload",
    [
        {"tool_call_count": 3, "total_usage_tokens": 90, "usage_unreported_attempts": 1},
        {"tool_call_count": 2, "total_usage_tokens": 150, "usage_unreported_attempts": 1},
        {"tool_call_count": 3, "total_usage_tokens": 150, "usage_unreported_attempts": 0},
    ],
)
async def test_read_node_transcript_falls_back_when_usage_summary_lags_session_meta(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, stale_payload: dict[str, int]
) -> None:
    """When NODE_RECORD_USAGE lags behind a newer session snapshot for the same attempt, replay falls back to meta."""
    store = WorkflowRunStore.open(
        spec=RunSpec(manifest={}, environment={}, resolved_nodes=()),
        input_text="go",
        run_dir=tmp_path / "run",
        header=header(),
        source=b"",
    )
    archive = AgentNodeArchive(store, activation_id="a@iter#1", invocation_id="inv", profile_name="QA")
    stats = SubAgentLogStats(tool_call_count=3, total_tokens=90, total_usage_tokens=150, usage_unreported_attempts=1)
    try:
        await archive.write(
            attempt=1,
            status="completed",
            error="",
            state={"messages": [Message("user", ["hi"]), Message("assistant", ["ok"])]},
            acp_state=None,
            stats=stats,
        )
        usage_path = node_value_path(store.run_dir, "a@iter#1", 1, NODE_RECORD_USAGE)
        usage_path.write_text(json.dumps(stale_payload), encoding="utf-8")

        # Graph summary reader still reads only the small usage file directly.
        assert read_node_usage(store.run_dir, "a@iter#1", 1) == NodeUsage(
            tool_calls=stale_payload["tool_call_count"],
            usage_tokens=stale_payload["total_usage_tokens"],
            unreported_attempts=stale_payload["usage_unreported_attempts"],
        )

        with caplog.at_level(logging.WARNING, logger="chrys.service.workflows.transcript"):
            loaded = read_node_transcript(store.run_dir, "a@iter#1", 1)

        assert loaded is not None
        assert loaded.usage == NodeUsage(tool_calls=3, usage_tokens=150, unreported_attempts=1)
        assert loaded.context_tokens == 90
        assert any("lags session metadata" in record.message for record in caplog.records)
    finally:
        await store.close()


async def test_read_node_transcript_prefers_higher_usage_summary_after_rollback_accounting(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """Post-attempt rollback usage updates make NODE_RECORD_USAGE higher than session.meta and must be adopted."""
    store = WorkflowRunStore.open(
        spec=RunSpec(manifest={}, environment={}, resolved_nodes=()),
        input_text="go",
        run_dir=tmp_path / "run",
        header=header(),
        source=b"",
    )
    archive = AgentNodeArchive(store, activation_id="a@iter#1", invocation_id="inv", profile_name="QA")
    stats = SubAgentLogStats(tool_call_count=2, total_tokens=95, total_usage_tokens=120, usage_unreported_attempts=0)
    try:
        await archive.write(
            attempt=1,
            status="completed",
            error="",
            state={"messages": [Message("user", ["hi"]), Message("assistant", ["ok"])]},
            acp_state=None,
            stats=stats,
        )
        updated = await archive.add_usage_tokens(1, 18)
        assert updated == NodeUsage(tool_calls=2, usage_tokens=138, unreported_attempts=0)

        with caplog.at_level(logging.WARNING, logger="chrys.service.workflows.transcript"):
            loaded = read_node_transcript(store.run_dir, "a@iter#1", 1)

        assert loaded is not None
        assert loaded.usage == NodeUsage(tool_calls=2, usage_tokens=138, unreported_attempts=0)
        assert loaded.context_tokens == 95
        assert caplog.records == []
    finally:
        await store.close()

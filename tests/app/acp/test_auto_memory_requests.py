# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Route-A ACP filtering for reserved auto-memory paths in mutations, diff and rollback."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from unittest.mock import create_autospec

import pytest

import chrys.orchestration.engine.build.builder as builder_module
from chrys.app.acp.server import ChrysAcpServer
from chrys.app.acp.session_manager import AcpSessionManager, ManagedSession
from chrys.foundation.auto_memory_paths import ReservedPathScan, auto_memory_global_dir, auto_memory_index_path
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import LoadedSettings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import ApprovalRequest, ApprovalResponse, UserInterrupt, UserMessage
from chrys.foundation.models.workspace import Workspace
from chrys.service.approval.policy import ApprovalMode
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.mutations.types import (
    FileHashDiff,
    FileMutation,
    FileSnapshot,
    MutationLog,
    MutationOp,
    MutationSource,
    RestoreOutcome,
    SnapshotSkipReason,
    TurnMutations,
)
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import (
    AgentProfile,
    ApprovalConfig,
    CompactionConfig,
    ModelConfig,
    SkillsConfig,
    ToolsConfig,
)
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import ModelProfile
from chrys.service.state.store import JsonFileStateStore
from chrys.service.trajectory.state import TurnRecord
from tests.app.acp._server_fakes import (
    _FakeClient,
    _FakeEngine,
    _FakeHost,
    _FakeManager,
    _FakeMutationTracker,
)
from tests.support.secure_files import plant_owner_only_bytes
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, await_run_task_chain, with_wait_deadline


class _RecordingBlobStore:
    def __init__(self, blobs: dict[str, bytes]) -> None:
        self.blobs = blobs
        self.reads: list[str] = []

    def blob_size(self, blob_hash: str) -> int:
        return len(self.blobs.get(blob_hash, b""))

    def read_blob(self, blob_hash: str) -> bytes | None:
        self.reads.append(blob_hash)
        return self.blobs.get(blob_hash)


@dataclass
class _SnapshotMutationTracker(_FakeMutationTracker):
    log: MutationLog = field(default_factory=MutationLog)


@pytest.mark.anyio
@pytest.mark.parametrize("old_root", [False, True])
async def test_acp_mutations_and_diff_filter_reserved_history_before_reading_blobs(old_root: bool) -> None:
    memory = str(auto_memory_index_path(auto_memory_global_dir()))
    config = auto_memory_global_dir().parent.parent
    assert memory == str(config / "memory" / "global" / "MEMORY.md")
    ordinary = str(config / "auto-memory" / "global" / "MEMORY.md") if old_root else "/workspace/code.py"
    moved = "/workspace/moved.py"
    store = _RecordingBlobStore(
        {
            "memory-before": b"memory before\n",
            "memory-after": b"memory after\n",
            "ordinary-before": b"ordinary before\n",
            "ordinary-after": b"ordinary after\n",
            "moved-after": b"moved after\n",
        }
    )
    memory_row = FileMutation(
        path=memory,
        operation=MutationOp.MODIFY,
        source=MutationSource.WRITE_FILE,
        tool_call_id="m1",
        timestamp=1.0,
        before_hash="memory-before",
        after_hash="memory-after",
    )
    ordinary_row = FileMutation(
        path=ordinary,
        operation=MutationOp.MODIFY,
        source=MutationSource.WRITE_FILE,
        tool_call_id="o1",
        timestamp=2.0,
        before_hash="ordinary-before",
        after_hash="ordinary-after",
    )
    moved_row = FileMutation(
        path=moved,
        operation=MutationOp.MOVE,
        source=MutationSource.SHELL,
        tool_call_id="mv1",
        timestamp=3.0,
        old_path=memory,
        after_hash="moved-after",
    )
    tracker = _FakeMutationTracker(
        store=store,
        turns=[TurnMutations(turn_id=1, mutations=[memory_row, ordinary_row, moved_row])],
        session_summary={
            memory: FileHashDiff(before="memory-before", after="memory-after"),
            ordinary: FileHashDiff(before="ordinary-before", after="ordinary-after"),
            moved: FileHashDiff(before=None, after="moved-after"),
        },
        turn_summaries={
            1: {
                memory: FileHashDiff(before="memory-before", after="memory-after"),
                ordinary: FileHashDiff(before="ordinary-before", after="ordinary-after"),
                moved: FileHashDiff(before=None, after="moved-after"),
            }
        },
    )
    engine = _FakeEngine(
        mutation_tracker=tracker,
        current_turn_number=1,
        rollback_turns=[0, 1],
        turn_records_value=[TurnRecord(turn_number=1, turn_id="turn-1")],
    )
    server = ChrysAcpServer(_FakeManager(_FakeHost(event_bus=EventBus(), engine=engine)), initial_vision=False)  # type: ignore[arg-type]

    mutations = await server.ext_method("session/mutations", {"sessionId": "s1"})
    assert mutations["turns"][0]["mutationCount"] == 2
    assert [mutation["path"] for mutation in mutations["turns"][0]["mutations"]] == [ordinary, moved]
    assert mutations["turns"][0]["mutations"][1]["oldPath"] is None
    assert mutations["turns"][0]["mutations"][1]["operation"] == "create"
    assert {item["path"] for item in mutations["files"]} == {ordinary, moved}

    diff = await server.ext_method("session/diff", {"sessionId": "s1"})
    turn_diff = await server.ext_method("session/diff", {"sessionId": "s1", "turn": 1})
    memory_diff = await server.ext_method("session/diff", {"sessionId": "s1", "path": memory})
    assert {entry["path"] for entry in diff["entries"]} == {ordinary, moved}
    assert {entry["path"] for entry in turn_diff["entries"]} == {ordinary, moved}
    assert memory_diff["entries"] == []
    assert "memory-before" not in store.reads
    assert "memory-after" not in store.reads


@pytest.mark.anyio
async def test_acp_mutations_projects_legacy_single_row_moves(monkeypatch: pytest.MonkeyPatch) -> None:
    import chrys.service.mutations.projection as projection_module

    memory = str(auto_memory_index_path(auto_memory_global_dir()))
    hidden_other = f"{memory}.other"
    source = "/workspace/source.py"
    created = "/workspace/created.py"
    modified = "/workspace/modified.py"
    moved_from = "/workspace/a.py"
    moved_to = "/workspace/b.py"
    rows = [
        # A write whose endpoints are both reserved has no visible row.
        FileMutation(
            path=memory,
            operation=MutationOp.MODIFY,
            source=MutationSource.WRITE_FILE,
            tool_call_id="m1",
            timestamp=1.0,
            before_hash="memory-before",
            after_hash="memory-after",
        ),
        # An ordinary source moved into memory shows the source DELETE.
        FileMutation(
            path=memory,
            operation=MutationOp.MOVE,
            source=MutationSource.SHELL,
            tool_call_id="mv-in",
            timestamp=2.0,
            old_path=source,
            before_hash="memory-before",
            after_hash="memory-after",
        ),
        # A move between two reserved paths stays hidden.
        FileMutation(
            path=memory,
            operation=MutationOp.MOVE,
            source=MutationSource.SHELL,
            tool_call_id="mv-hidden",
            timestamp=3.0,
            old_path=hidden_other,
            before_hash="memory-before",
            after_hash="memory-after",
        ),
        # Moving out of memory onto a new target is a CREATE.
        FileMutation(
            path=created,
            operation=MutationOp.MOVE,
            source=MutationSource.SHELL,
            tool_call_id="mv-out-new",
            timestamp=4.0,
            old_path=memory,
            before_hash=None,
            after_hash="created-after",
        ),
        # A target whose backup was withheld still existed before: MODIFY.
        FileMutation(
            path=modified,
            operation=MutationOp.MOVE,
            source=MutationSource.SHELL,
            tool_call_id="mv-out-old",
            timestamp=5.0,
            old_path=memory,
            before_hash=None,
            before_skip=SnapshotSkipReason.TOO_LARGE,
            after_hash="modified-after",
        ),
        # An ordinary move keeps its MOVE endpoints.
        FileMutation(
            path=moved_to,
            operation=MutationOp.MOVE,
            source=MutationSource.SHELL,
            tool_call_id="mv-plain",
            timestamp=6.0,
            old_path=moved_from,
            before_hash="moved-before",
            after_hash="moved-after",
        ),
    ]
    tracker = _SnapshotMutationTracker(
        store=_RecordingBlobStore({}),
        turns=[TurnMutations(turn_id=1, mutations=rows)],
        # The session summary's source hash belongs to another turn and must
        # not stand in for this turn's source snapshot.
        session_summary={source: FileHashDiff(before="session-wrong-before", after=None)},
        log=MutationLog(
            snapshots={
                MutationLog.snapshot_key(source, 1): FileSnapshot(source, 1, existed=True, content_hash="source-before")
            }
        ),
    )
    engine = _FakeEngine(mutation_tracker=tracker, current_turn_number=1)
    server = ChrysAcpServer(_FakeManager(_FakeHost(event_bus=EventBus(), engine=engine)), initial_vision=False)  # type: ignore[arg-type]
    calls: list[str | None] = []
    original = projection_module.is_reserved_mutation_path

    def spy(path: str | None, *, scan: ReservedPathScan | None = None) -> bool:
        calls.append(path)
        return original(path, scan=scan)

    monkeypatch.setattr(projection_module, "is_reserved_mutation_path", spy)

    mutations = await server.ext_method("session/mutations", {"sessionId": "s1"})
    payloads = mutations["turns"][0]["mutations"]
    assert mutations["turns"][0]["mutationCount"] == len(payloads) == 4
    by_path = {payload["path"]: payload for payload in payloads}
    assert set(by_path) == {source, created, modified, moved_to}
    assert by_path[source]["operation"] == "delete"
    assert by_path[source]["oldPath"] is None
    assert by_path[source]["beforeHash"] == "source-before"
    assert by_path[source]["afterHash"] is None
    assert by_path[created]["operation"] == "create"
    assert by_path[created]["oldPath"] is None
    assert by_path[modified]["operation"] == "modify"
    assert by_path[modified]["oldPath"] is None
    assert by_path[modified]["beforeSkip"] == SnapshotSkipReason.TOO_LARGE.value
    assert by_path[moved_to]["operation"] == "move"
    assert by_path[moved_to]["oldPath"] == moved_from
    # The hidden target's hashes must never leak into the projected source deletion.
    assert by_path[source]["beforeHash"] == "source-before"
    assert "session-wrong-before" not in repr(mutations["turns"])
    assert "memory-before" not in repr(mutations)
    assert "memory-after" not in repr(mutations)
    # Rows and the summary file list share one classification per distinct path.
    assert len(calls) == len(set(calls)) == 7


@pytest.mark.anyio
async def test_acp_source_delete_uses_the_mutating_turns_source_snapshot() -> None:
    memory = str(auto_memory_index_path(auto_memory_global_dir()))
    source = "/workspace/source.py"
    changed = "/workspace/changed.py"
    rows_by_turn = {
        1: [
            FileMutation(
                path=source,
                operation=MutationOp.MODIFY,
                source=MutationSource.WRITE_FILE,
                tool_call_id="t1",
                timestamp=1.0,
                before_hash="source-t1-before",
                after_hash="source-t1-after",
            )
        ],
        2: [
            FileMutation(
                path=changed,
                operation=MutationOp.MODIFY,
                source=MutationSource.WRITE_FILE,
                tool_call_id="t2",
                timestamp=2.0,
                before_hash="changed-t2-before",
                after_hash="changed-t2-after",
            ),
            FileMutation(
                path=memory,
                operation=MutationOp.MOVE,
                source=MutationSource.SHELL,
                tool_call_id="mv-in",
                timestamp=3.0,
                old_path=source,
                before_hash="memory-before",
                after_hash="memory-after",
            ),
        ],
    }
    tracker = _SnapshotMutationTracker(
        store=_RecordingBlobStore({}),
        turns=[TurnMutations(turn_id=turn_id, mutations=rows) for turn_id, rows in rows_by_turn.items()],
        session_summary={
            source: FileHashDiff(before="session-earliest-before", after=None),
            changed: FileHashDiff(before="changed-t2-before", after="changed-t2-after"),
        },
        log=MutationLog(
            snapshots={
                MutationLog.snapshot_key(source, 1): FileSnapshot(
                    source, 1, existed=True, content_hash="source-t1-before"
                ),
                MutationLog.snapshot_key(source, 2): FileSnapshot(
                    source, 2, existed=True, content_hash="source-t2-before"
                ),
            }
        ),
    )
    engine = _FakeEngine(mutation_tracker=tracker, current_turn_number=2)
    server = ChrysAcpServer(_FakeManager(_FakeHost(event_bus=EventBus(), engine=engine)), initial_vision=False)  # type: ignore[arg-type]

    mutations = await server.ext_method("session/mutations", {"sessionId": "s1"})
    turn1, turn2 = mutations["turns"]
    assert turn1["mutations"][0]["path"] == source
    assert turn1["mutations"][0]["operation"] == "modify"
    assert turn2["mutations"][0]["path"] == changed
    source_delete = turn2["mutations"][1]
    assert source_delete["path"] == source
    assert source_delete["operation"] == "delete"
    assert source_delete["beforeHash"] == "source-t2-before"
    assert source_delete["afterHash"] is None
    assert "session-earliest-before" not in repr(mutations["turns"])
    assert "memory-before" not in repr(mutations)
    assert "memory-after" not in repr(mutations)
    assert tracker.log.snapshots[MutationLog.snapshot_key(source, 1)].content_hash == "source-t1-before"


class _EngineHost:
    def __init__(self, engine: Any) -> None:
        self.engine = engine
        self.event_bus = engine.event_bus

    @property
    def session_id(self) -> str:
        return self.engine.session_id

    async def cancel_current_turn(self) -> None:
        await self.event_bus.publish(UserInterrupt(session_id=self.session_id))

    async def shutdown(self) -> None:
        await self.engine.shutdown()


async def _real_rollback_server(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    agent_engine: Any,
) -> tuple[ChrysAcpServer, _FakeClient, AcpSessionManager, Any, Path, Path, Path, Path]:
    freeze_process_env()
    workspace = tmp_path / "work"
    workspace.mkdir()
    memory = auto_memory_index_path(auto_memory_global_dir())
    memory.parent.mkdir(parents=True)
    a = workspace / "A.md"
    c = workspace / "C.md"
    plant_owner_only_bytes(memory, b"M0\n")
    plant_owner_only_bytes(a, b"A0\n")
    plant_owner_only_bytes(c, b"C0\n")
    client = MockChatClient(
        responses=[
            MockResponse(
                tool_calls=[
                    ("write_file", "a1", {"path": str(a), "content": "A1\n", "overwrite": True}),
                    ("write_file", "m1", {"path": str(memory), "content": "M1\n", "overwrite": True}),
                ]
            ),
            MockResponse(text="mixed"),
            MockResponse(tool_calls=[("write_file", "c1", {"path": str(c), "content": "C1\n", "overwrite": True})]),
            MockResponse(text="c"),
        ]
    )
    settings = Settings(
        model_profile="mock-profile",
        workspace_change_notice=False,
        mutation_coordination=False,
        memory_enabled=False,
    )
    profile = AgentProfile(
        name="AutoMemoryRollback",
        instructions="Use tools.",
        model=ModelConfig(profile_id="mock-profile"),
        tools=ToolsConfig(builtins=["filesystem.read", "filesystem.write"]),
        skills=SkillsConfig(auto_load_user_agents_skills=False, auto_load_cwd_agents_skills=False),
        approval=ApprovalConfig(default="skip", overrides={"filesystem.write": "skip"}),
        compaction=CompactionConfig(enabled=False),
    )
    models = ModelProfileRegistry()
    models.register(ModelProfile(id="mock-profile", name="mock", provider="mock", model_id="mock", stream=False))
    registry = AgentProfileRegistry()
    registry.register(profile)
    monkeypatch.setattr(
        builder_module, "create_client", create_autospec(builder_module.create_client, return_value=client)
    )
    store = JsonFileStateStore(tmp_path / "sessions")
    engine = agent_engine(
        EventBus(),
        settings=settings,
        model_registry=models,
        agent_registry=registry,
        state_store=store,
    )
    await engine.start(profile, workspace=Workspace.from_cwd(str(workspace)))

    async def approve(event: ApprovalRequest) -> None:
        await engine.event_bus.publish(ApprovalResponse(request_id=event.request_id, approved=True))

    await engine.event_bus.subscribe(ApprovalRequest, approve)
    try:
        for text in ("write A and memory", "write C"):
            await engine.event_bus.publish(UserMessage(text=text), raise_handler_errors=True)
            await await_run_task_chain(engine, turn_state=engine.turns.turn_state, expect_installed=True)
    finally:
        await engine.event_bus.unsubscribe(ApprovalRequest, approve)
    assert [record.turn_number for record in engine.turn_records()] == [1, 2]
    manager = AcpSessionManager(
        loaded_settings=LoadedSettings(settings=settings, provenance={}),
        profile_name=profile.name,
        approval_mode=ApprovalMode.BYPASS,
        process_cwd=str(workspace),
        state_store=store,
        agent_registry=registry,
        model_registry=models,
    )
    session = ManagedSession(
        session_id=engine.session_id,
        initial_cwd=str(workspace),
        host=_EngineHost(engine),  # type: ignore[arg-type]
    )
    manager._sessions[session.session_id] = session
    acp_client = _FakeClient()
    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(acp_client)
    return server, acp_client, manager, engine, workspace, memory, a, c


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("selected_paths", "expected_a", "expected_c", "expected_restored"),
    [
        (None, b"A0\n", b"C0\n", {"A.md", "C.md"}),
        (["A.md", "MEMORY.md"], b"A0\n", b"C1\n", {"A.md"}),
        (["MEMORY.md"], b"A1\n", b"C1\n", set()),
    ],
    ids=["all", "mixed-reserved", "only-memory"],
)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_acp_rollback_real_engine_keeps_memory_and_restores_ordinary_selection(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    agent_engine: Any,
    selected_paths: list[str] | None,
    expected_a: bytes,
    expected_c: bytes,
    expected_restored: set[str],
) -> None:
    server, client, manager, engine, _workspace, memory, a, c = await _real_rollback_server(
        tmp_path, monkeypatch, agent_engine
    )
    session_id = engine.session_id
    before_turns = [record.turn_id for record in engine.turn_records()]
    workspace_paths = {"A.md": a, "C.md": c, "MEMORY.md": memory}
    resolved_selection = [str(workspace_paths[name]) for name in selected_paths] if selected_paths is not None else None
    try:
        mutations = await server.ext_method("session/mutations", {"sessionId": session_id})
        assert [turn["mutationCount"] for turn in mutations["turns"]] == [1, 1]
        assert {item["path"] for item in mutations["files"]} == {str(a), str(c)}
        diff = await server.ext_method("session/diff", {"sessionId": session_id})
        assert {entry["path"] for entry in diff["entries"]} == {str(a), str(c)}

        result = await server.ext_method(
            "session/rollback",
            {
                "sessionId": session_id,
                "targetTurn": 0,
                "revertChanges": True,
                "selectedPaths": resolved_selection,
            },
        )
        assert result["targetTurn"] == 0
        assert result["filesReverted"] == len(expected_restored)
        assert {item["path"] for item in result["restoreResults"]} == {
            str(workspace_paths[name]) for name in expected_restored
        }
        assert all(item["outcome"] == RestoreOutcome.APPLIED.value for item in result["restoreResults"])
        assert result["supersededTurnIds"] == before_turns
        assert engine.turn_records() == []
        assert await manager.state_store.load_session(session_id) is None
        assert a.read_bytes() == expected_a
        assert c.read_bytes() == expected_c
        assert memory.read_bytes() == b"M1\n"
        notifications = [payload for method, payload in client.ext_notifications if method == "chrys/rollback_result"]
        assert notifications and notifications[-1]["filesReverted"] == len(expected_restored)
    finally:
        await manager.close(session_id)

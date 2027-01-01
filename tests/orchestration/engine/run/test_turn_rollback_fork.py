# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A rollback inside a fork retires the turns it inherited by identity.

A fork keeps the conversation but clears the registry's log sequences: the
fork's log is a new one, numbered from one. Retrying an inherited turn fills its
sequence again, so the range a later rollback supersedes opens at that retry —
and the turn the snapshot names as its own is the one the fork re-ran.
"""

from __future__ import annotations

import asyncio
import json
import threading
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING, Any
from unittest.mock import create_autospec

import pytest

import chrys.orchestration.engine.build.builder as builder_module
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    RollbackResult,
    SessionFork,
    SessionForked,
    SessionNew,
    SessionRestore,
    SessionRestored,
    TurnStarted,
    UserMessage,
    UserRetry,
    UserRollback,
)
from chrys.foundation.models.workspace import Workspace
from chrys.foundation.platform import get_platform
from chrys.foundation.trajectory.event_types import EventType
from chrys.foundation.trajectory.reader import read_trajectory
from chrys.kernel import ChatResponseUpdate
from chrys.orchestration.engine.state.machine import EngineState
from chrys.service.approval.policy import ApprovalMode
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.mutations import trace
from chrys.service.mutations.snapshot_files import rollback_snapshot_paths, snapshot_target_turn
from chrys.service.profiles.agents.schema import ToolsConfig
from chrys.service.state.store import JsonFileStateStore
from chrys.service.trajectory.session import trajectory_events_path
from chrys.service.trajectory.state import turn_records
from tests.orchestration.engine.run._engine_run_helpers import _PROFILE, _make_registry
from tests.support.event_capture import collect_events
from tests.support.pipeline_helpers import make_mock_settings_and_registry
from tests.support.symlinks import symlink_or_skip
from tests.support.waiting import ENGINE_TURN_TIMEOUT, await_run_task_chain, wait_for

if TYPE_CHECKING:
    from collections.abc import AsyncIterable

_SOURCE_ID = "f0a1b2c3-d4e5-4f60-8a91-b2c3d4e5f602"


class ProviderRefusal(RuntimeError):
    """A provider failure the classifier cannot call transient, so no retry runs."""


class _FailSecondClient(MockChatClient):
    """Answer the first wire call, refuse the second, then answer every later one.

    Refusing before the scripted response is consumed leaves the answers for the
    passes that are expected to succeed, including the retry after the fork.
    """

    def __init__(self, responses: list[MockResponse], *, fail_at: int = 2) -> None:
        super().__init__(responses=responses)
        self.calls = 0
        self.fail_at = fail_at

    async def _stream_updates(
        self,
        resp: MockResponse,
        model_id: str,
        finish_reason: str,
    ) -> AsyncIterable[ChatResponseUpdate]:
        self.calls += 1
        if self.calls == self.fail_at:
            raise ProviderRefusal("provider refused the call")
        async for update in super()._stream_updates(resp, model_id, finish_reason):
            yield update


def _rollback_payload(engine) -> dict[str, Any]:
    """The payload of the last rollback the engine wrote into its own log.

    The range a rollback supersedes is a property of the log, not of the event
    it publishes: only the recorded payload says where the range opens.
    """
    rollback = [
        event
        for event in read_trajectory(trajectory_events_path(engine.session_dir)).events
        if event.event_type == EventType.SESSION_ROLLBACK
    ][-1]
    return rollback.payload


def _make_engine(
    agent_engine,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    store,
    client: MockChatClient,
    bus: EventBus,
    *,
    real_create_client=None,
):
    settings, model_registry = make_mock_settings_and_registry(stream=True)
    settings = replace(settings, workspace_change_notice=False, max_transient_retries=0)
    # Spec the genuine factory captured before the first patch: a second patch
    # in the same test would spec the mock the first one installed.
    spec = real_create_client if real_create_client is not None else builder_module.create_client
    monkeypatch.setattr(builder_module, "create_client", create_autospec(spec, return_value=client))
    return agent_engine(
        bus,
        settings=settings,
        agent_registry=_make_registry(),
        model_registry=model_registry,
        state_store=store,
        initial_workspace=Workspace.from_cwd(str(tmp_path)),
    )


async def _fork(engine, session_id: str) -> str:
    forked: list[SessionForked] = []
    await engine.event_bus.subscribe(SessionForked, lambda event: collect_events(forked, event))
    await engine._on_session_fork(SessionFork(session_id=session_id))
    assert len(forked) == 1
    return forked[0].new_session_id


async def _ask(engine, text: str) -> None:
    await engine.event_bus.publish(UserMessage(text=text))
    await await_run_task_chain(engine, turn_state=engine.turns.turn_state)


async def _source_runs_a_and_fails_b(
    agent_engine, tmp_path, monkeypatch, store, source_bus: EventBus
) -> tuple[Any, list]:
    """A completes and B fails; the fork of that session is returned with its turns."""
    source = _make_engine(agent_engine, tmp_path, monkeypatch, store, _FailSecondClient([]), source_bus)
    source.session.session_id = _SOURCE_ID
    await source.start(_PROFILE)
    await _ask(source, "A")
    await _ask(source, "B")
    source_turns = source.turn_records()
    assert [record.started_sequence is not None for record in source_turns] == [True, True]
    fork_id = await _fork(source, _SOURCE_ID)
    await source.shutdown()

    forked_state = await store.load_session(fork_id)
    assert forked_state is not None
    inherited = turn_records(forked_state)
    assert [record.turn_id for record in inherited] == [record.turn_id for record in source_turns]
    # The conversation carried over; the sequences did not — they name slots in
    # a log the parent owns, and the fork's own log is numbered from one.
    assert [record.started_sequence for record in inherited] == [None, None]
    assert {record.origin_session_id for record in inherited} == {_SOURCE_ID}
    return fork_id, forked_state


async def _open_fork(
    agent_engine,
    tmp_path,
    monkeypatch,
    store,
    client: MockChatClient,
    *,
    real_create_client,
    fork_id: str,
) -> Any:
    """Start an engine over the fork's own files and bring the fork back through ``SessionRestore``.

    Opening the copy is a reopen, not a build: the runtime restores the fork's
    saved state — including the failed state the inherited turn left it in,
    which is what admits the retry — and the registry it reads back is the one
    restored from disk, not one assigned here.
    """
    engine = _make_engine(
        agent_engine, tmp_path, monkeypatch, store, client, EventBus(), real_create_client=real_create_client
    )
    engine.session.session_id = fork_id
    await engine.start(_PROFILE)
    restored: list[SessionRestored] = []
    await engine.event_bus.subscribe(SessionRestored, lambda event: collect_events(restored, event))
    await engine.event_bus.publish(SessionRestore(session_id=fork_id), raise_handler_errors=True)
    await wait_for(
        lambda: any(event.session_id == fork_id for event in restored),
        timeout=ENGINE_TURN_TIMEOUT,
        description="the fork restored",
    )
    assert engine.state is EngineState.FAILED, "the fork inherits the failed turn it has to retry"
    return engine


def _inherited_snapshot(store, fork_id: str, target_turn: int) -> Path:
    """The snapshot a rollback to *target_turn* restores: the source's own, carried through the fork.

    The engine copies ``session.json`` to ``turn_N.json`` when turn N starts, so
    the fork inherits those copies with their payloads intact and only the
    envelope's session id rewritten. The registry inside therefore holds the
    inherited turns by the ids the fork still knows them by — the property under
    test — while naming *target_turn* by the same turn count a rollback asks for.
    """
    matches = [
        path
        for path in rollback_snapshot_paths(store.session_dir(fork_id))
        if snapshot_target_turn(path) == target_turn
    ]
    assert len(matches) == 1, f"expected exactly one snapshot for turn {target_turn}, found {matches}"
    return matches[0]


class TestRollbackInsideAFork:
    @pytest.mark.asyncio
    async def test_only_the_retried_turn_is_retired_and_the_range_starts_at_its_pass(
        self, tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        store = JsonFileStateStore(tmp_path)
        real_create_client = builder_module.create_client
        fork_id, forked_state = await _source_runs_a_and_fails_b(agent_engine, tmp_path, monkeypatch, store, EventBus())

        results: list[RollbackResult] = []
        engine = await _open_fork(
            agent_engine,
            tmp_path,
            monkeypatch,
            store,
            _FailSecondClient([]),
            real_create_client=real_create_client,
            fork_id=fork_id,
        )
        await engine.event_bus.subscribe(RollbackResult, lambda event: collect_events(results, event))
        inherited = engine.turn_records()
        assert [record.turn_id for record in inherited] == [record.turn_id for record in turn_records(forked_state)]

        # The retry resumes the inherited turn B and lands it in this log, so
        # the only sequence either turn has here is the retry pass's own.
        turns: list[TurnStarted] = []
        await engine.event_bus.subscribe(TurnStarted, lambda event: collect_events(turns, event))
        await engine.event_bus.publish(UserRetry())
        await wait_for(
            lambda: engine.turn_records()[-1].started_sequence is not None,
            timeout=ENGINE_TURN_TIMEOUT,
            description="the retry landing the inherited turn",
        )
        await await_run_task_chain(engine, turn_state=engine.turns.turn_state)

        # Which turn the retry resumed, not merely that it ran: the fork reads
        # the registry back from its own files, and the last entry there is B.
        assert [event.turn_id for event in turns if event.is_retry] == [inherited[1].turn_id]

        after_retry = engine.turn_records()
        assert [record.turn_id for record in after_retry] == [record.turn_id for record in inherited]
        resumed = after_retry[1]
        assert resumed.started_sequence is not None
        # The inherited first turn was never re-run here, so it names no slot in
        # this log — and neither does the retry inherit the parent's.
        assert after_retry[0].started_sequence is None
        assert results == []

        _inherited_snapshot(store, fork_id, 1)

        await engine._on_user_rollback(UserRollback(target_turn=1, revert_changes=False))

        assert len(results) == 1
        assert results[0].superseded_turn_ids == [resumed.turn_id]
        payload = _rollback_payload(engine)
        assert payload["superseded_from_sequence"] == resumed.started_sequence
        assert payload["target_turn_id"] == inherited[0].turn_id

    @pytest.mark.asyncio
    async def test_a_turn_asked_after_the_retry_is_also_retired(
        self, tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """The inherited turn the fork did not re-run is not in the range."""
        store = JsonFileStateStore(tmp_path)
        real_create_client = builder_module.create_client
        fork_id, _ = await _source_runs_a_and_fails_b(agent_engine, tmp_path, monkeypatch, store, EventBus())

        results: list[RollbackResult] = []
        engine = await _open_fork(
            agent_engine,
            tmp_path,
            monkeypatch,
            store,
            _FailSecondClient([]),
            real_create_client=real_create_client,
            fork_id=fork_id,
        )
        await engine.event_bus.subscribe(RollbackResult, lambda event: collect_events(results, event))
        inherited = engine.turn_records()

        turns: list[TurnStarted] = []
        await engine.event_bus.subscribe(TurnStarted, lambda event: collect_events(turns, event))
        await engine.event_bus.publish(UserRetry())
        await wait_for(
            lambda: engine.turn_records()[-1].started_sequence is not None,
            timeout=ENGINE_TURN_TIMEOUT,
            description="the retry landing the inherited turn",
        )
        await await_run_task_chain(engine, turn_state=engine.turns.turn_state)
        assert [event.turn_id for event in turns if event.is_retry] == [inherited[1].turn_id]
        resumed = engine.turn_records()[1]

        # A question of its own, on the ordinal the retry left behind: the
        # runtime continues from the counter the restore restored.
        await _ask(engine, "C")
        after_c = engine.turn_records()
        assert len(after_c) == 3
        added = after_c[2]
        assert added.started_sequence is not None

        _inherited_snapshot(store, fork_id, 1)

        await engine._on_user_rollback(UserRollback(target_turn=1, revert_changes=False))

        assert len(results) == 1
        assert results[0].superseded_turn_ids == [resumed.turn_id, added.turn_id]
        payload = _rollback_payload(engine)
        # The range opens at the earliest superseded turn that ran here — the
        # retry — and runs to the rollback's own line.
        assert payload["superseded_from_sequence"] == resumed.started_sequence
        assert payload["target_turn_id"] == inherited[0].turn_id

    @pytest.mark.asyncio
    async def test_a_rollback_to_welcome_retires_the_inherited_turns_too(
        self, tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """A reset drops the whole registry, inherited turns included."""
        store = JsonFileStateStore(tmp_path)
        real_create_client = builder_module.create_client
        fork_id, _ = await _source_runs_a_and_fails_b(agent_engine, tmp_path, monkeypatch, store, EventBus())

        results: list[RollbackResult] = []
        engine = await _open_fork(
            agent_engine,
            tmp_path,
            monkeypatch,
            store,
            _FailSecondClient([]),
            real_create_client=real_create_client,
            fork_id=fork_id,
        )
        await engine.event_bus.subscribe(RollbackResult, lambda event: collect_events(results, event))
        inherited = engine.turn_records()
        assert len(inherited) == 2, "the fork restored both inherited turns"

        await engine._on_user_rollback(UserRollback(target_turn=0, revert_changes=False))

        assert len(results) == 1
        assert results[0].superseded_turn_ids == [record.turn_id for record in inherited]
        # Nobody re-ran them here, so the log holds nothing to supersede.
        assert "superseded_from_sequence" not in _rollback_payload(engine)
        assert engine.turn_records() == []


async def _start_writes(root: Path, agent_engine, monkeypatch, client, *, coordination=True, shell=True):
    builtins = ["filesystem.write", "shell"] if shell else ["filesystem.write"]
    settings, models = make_mock_settings_and_registry(stream=True)
    profile = replace(_PROFILE, tools=ToolsConfig(builtins=builtins))
    registry = _make_registry()
    registry.register(profile)
    store = JsonFileStateStore(root / "sessions")
    monkeypatch.setattr(
        builder_module, "create_client", create_autospec(builder_module.create_client, return_value=client)
    )

    async def start():
        engine = agent_engine(
            EventBus(),
            settings=replace(settings, workspace_change_notice=False, mutation_coordination=coordination),
            agent_registry=registry,
            model_registry=models,
            state_store=store,
            initial_approval_mode=ApprovalMode.BYPASS,
            initial_workspace=Workspace.from_cwd(str(root)),
        )
        await engine.start(profile)
        return engine

    parent = await start()
    await _ask(parent, "baseline")
    await _ask(parent, "first change")
    return store, parent, start


async def _written_parent(
    agent_engine,
    monkeypatch: pytest.MonkeyPatch,
    path: Path,
    other: Path,
    *,
    coordination: bool = True,
    twice: bool = False,
    existing: bool = True,
    command: str | None = None,
    child_write: bool = False,
    parent_shell: bool = False,
):
    if existing:
        path.write_bytes(b"original")
    root = path.parent

    def write(target: Path, content: str) -> MockResponse:
        return MockResponse(
            tool_calls=[("write_file", content, {"path": str(target), "content": content, "overwrite": True})]
        )

    client = MockChatClient(
        [
            MockResponse(text="baseline"),
            MockResponse(
                tool_calls=[
                    (get_platform().shell.name, "init", {"command": f"echo parent > {path.name}", "reason": "create"})
                ]
            )
            if parent_shell
            else write(path, "parent"),
            MockResponse(text="done"),
            *([write(other, "child"), MockResponse(text="done")] if child_write else []),
            MockResponse(tool_calls=[(get_platform().shell.name, "shell", {"command": command, "reason": "revise"})])
            if command
            else write(other, "child"),
            MockResponse(text="done"),
            write(path, "changed" if twice else "parent"),
            MockResponse(text="done"),
            write(path, "parent"),
            MockResponse(text="done"),
        ]
    )
    store, parent, start = await _start_writes(
        root, agent_engine, monkeypatch, client, coordination=coordination, shell=bool(command or parent_shell)
    )
    if parent_shell:
        assert path.read_bytes()
    else:
        assert path.read_bytes() == b"parent"
    assert parent.session_id is not None
    assert (parent.mutation_coordinator is not None) == coordination
    if twice:
        await _ask(parent, "write again before forking")
        assert other.read_bytes() == b"child"
    return store, parent, start


async def _fork_after_write(agent_engine, monkeypatch, path, other, *, legacy=False, **options):
    store, parent, start = await _written_parent(agent_engine, monkeypatch, path, other, **options)
    child_id = await _fork(parent, parent.session_id)
    if legacy:
        # A pre-upgrade fork saved the turn origin but no per-edit provenance.
        saved = store.session_dir(child_id) / "session.json"
        envelope = json.loads(saved.read_text(encoding="utf-8"))
        for turn in envelope["state"]["chrys_mutations"]["turns"]:
            for row in turn["mutations"]:
                row.pop("inherited", None)
                row.pop("published_claim", None)
        saved.write_text(json.dumps(envelope), encoding="utf-8")
    child = await start()
    await child.on_session_restore(SessionRestore(session_id=child_id))
    assert child.session_id == child_id
    return store, parent, child


@pytest.mark.parametrize("change", ["none", "save", "delete"])
@pytest.mark.parametrize("scenario", ["disabled", "legacy_disabled", "legacy_expired"])
async def test_fork_checks_inherited_files_without_parent_claim(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch, change: str, scenario: str
) -> None:
    path = tmp_path.resolve() / "note.txt"
    coordinated = scenario == "legacy_expired"
    monkeypatch.setenv("CHRYS_MUTATION_COORDINATION", "1" if coordinated else "0")
    _, parent, child = await _fork_after_write(
        agent_engine, monkeypatch, path, path, coordination=coordinated, legacy=scenario != "disabled"
    )
    await parent.shutdown()
    assert (child.mutation_coordinator is not None) == coordinated
    if coordinated:
        # Simulate the registry after the inactive parent's claims expired.
        claims = list((tmp_path / "sessions" / "attribution").glob("*/*.json"))
        assert claims
        for claim in claims:
            claim.unlink()
    if change == "save":
        path.write_bytes(b"editor")
    elif change == "delete":
        path.unlink()

    preview = await child.rollback.preview(1)
    if change == "none":
        assert preview.paths == (str(path),)
    else:
        assert preview.paths == () and preview.exclusions == ((str(path), "unverified_content"),)
    undo = UserRollback(target_turn=1, revert_changes=True)
    await child._on_user_rollback(undo)
    assert undo.result.committed and undo.result.rollback.exclusions == list(preview.exclusions)
    expected = {"none": b"original", "save": b"editor", "delete": None}
    assert (path.read_bytes() if path.exists() else None) == expected[change]


@pytest.mark.parametrize("case", ["fork_before", "fork_after", "save", "delete", "conversation"])
async def test_rollback_of_cancelled_edits_preserves_earlier_undo(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    path = tmp_path.resolve() / "note.txt"
    _, engine, _ = await _written_parent(agent_engine, monkeypatch, path, path)
    await _ask(engine, "change")
    assert path.read_bytes() == b"child"
    await _ask(engine, "change back")
    assert path.read_bytes() == b"parent"
    if case == "fork_before":
        fork = await _fork(engine, engine.session_id)
        await engine.on_session_restore(SessionRestore(session_id=fork))
        assert engine.session_id == fork

    preview = await engine.rollback.preview(2)
    assert not preview.paths and not preview.exclusions
    if case == "save":
        path.write_bytes(b"editor")
    elif case == "delete":
        path.unlink()
    first = UserRollback(
        target_turn=2,
        revert_changes=case != "conversation",
        selected_paths=[] if case == "fork_before" else None,
        preview_id=preview.preview_id if case == "fork_before" else None,
    )
    await engine._on_user_rollback(first)
    assert first.result.committed and first.result.rollback.files_reverted == 0
    expected = {"save": b"editor", "delete": None}.get(case, b"parent")
    assert (path.read_bytes() if path.exists() else None) == expected
    if case == "fork_after":
        fork = await _fork(engine, engine.session_id)
        await engine.on_session_restore(SessionRestore(session_id=fork))
        assert engine.session_id == fork

    second = UserRollback(target_turn=1, revert_changes=True)
    await engine._on_user_rollback(second)
    assert second.result.committed
    if case in {"fork_before", "fork_after"}:
        assert path.read_bytes() == b"original"
    else:
        assert (path.read_bytes() if path.exists() else None) == expected


async def _start_rollback_sequence(root: Path, agent_engine, monkeypatch: pytest.MonkeyPatch, turns):
    responses = [MockResponse(text="baseline")]
    for index, tools in enumerate(turns):
        calls = [(name, f"{key}-{index}", args) for name, key, args in tools]
        responses.extend([MockResponse(tool_calls=calls), MockResponse(text="done")])
    _, engine, _ = await _start_writes(root, agent_engine, monkeypatch, MockChatClient(responses))
    return engine


@pytest.mark.parametrize("case", ["file", "shell", "fork", "unchecked", "failed", "editor"])
async def test_picker_settles_matched_destination_only_after_restoring_move_source(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    from chrys.service.mutations.types import RestoreOutcome, RestoreResult

    root = tmp_path.resolve()
    source, target = root / "a", root / "b"
    source.write_bytes(b"source")
    target.write_bytes(b"original")
    shell = get_platform().shell.name
    move = {"cmd": "move /Y", "pwsh": "Move-Item -Force", "powershell": "Move-Item -Force"}.get(shell, "mv")
    write = ("write_file", "write", {"path": str(target), "content": "first", "overwrite": True})
    rename = (shell, "move", {"command": f"{move} a b", "reason": "move"})
    last = write
    if case == "shell":
        command = {
            "cmd": "<nul set /p =first>b",
            "pwsh": "Set-Content b first -NoNewline -Encoding Ascii",
            "powershell": "Set-Content b first -NoNewline -Encoding Ascii",
        }.get(shell, "printf first > b")
        last = (shell, "reset", {"command": command, "reason": "restore destination"})
    engine = await _start_rollback_sequence(root, agent_engine, monkeypatch, [[write], [rename], [last]])
    await _ask(engine, "move")
    assert not source.exists() and target.read_bytes() == b"source"
    await _ask(engine, "reset")
    assert target.read_bytes() == b"first"
    if case == "fork":
        fork = await _fork(engine, engine.session_id)
        await engine.on_session_restore(SessionRestore(session_id=fork))
        assert engine.session_id == fork

    preview = await engine.rollback.preview(2)
    assert set(preview.paths) == {str(source)}
    if case in {"failed", "editor"}:
        store = engine.mutation_tracker.store
        restore = store.restore

        def apply(snapshot, **kwargs):
            if case == "failed":
                return RestoreResult(snapshot.path, RestoreOutcome.FAILED, "busy")
            result = restore(snapshot, **kwargs)
            target.write_bytes(b"editor")
            return result

        monkeypatch.setattr(store, "restore", create_autospec(restore, side_effect=apply))
    selection = [] if case == "unchecked" else None
    undo = UserRollback(target_turn=2, revert_changes=True, selected_paths=selection, preview_id=preview.preview_id)
    await engine._on_user_rollback(undo)
    assert undo.result.committed
    assert (source.read_bytes() if source.exists() else None) == (
        None if case in {"unchecked", "failed"} else b"source"
    )
    assert target.read_bytes() == (b"editor" if case == "editor" else b"first")

    preview = await engine.rollback.preview(1)
    can_restore = case in {"file", "shell", "fork"}
    assert (str(target) in preview.paths) is can_restore
    undo = UserRollback(target_turn=1, revert_changes=True, preview_id=preview.preview_id)
    await engine._on_user_rollback(undo)
    assert undo.result.committed
    assert target.read_bytes() == (b"original" if can_restore else b"editor" if case == "editor" else b"first")


@pytest.mark.parametrize(
    "case", ["mixed", "deleted", "fork", "editor", "unchecked", "rename", "rename_fork", "rename_edit"]
)
async def test_picker_preserves_earlier_undo_after_shell_round_trip(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    root = tmp_path.resolve()
    path, side = root / "note.txt", root / "side.md"
    path.write_bytes(b"original")
    shell = get_platform().shell.name
    remove = {"cmd": "del", "pwsh": "Remove-Item", "powershell": "Remove-Item"}.get(shell, "rm")
    delete = (shell, "delete", {"command": f"{remove} note.txt", "reason": "delete"})
    write = ("write_file", "write", {"path": str(path), "content": "first", "overwrite": True})
    other = ("write_file", "other", {"path": str(side), "content": "side"})
    first, second = (delete, write) if case == "deleted" else (write, delete)
    last = ("write_file", "third", {"path": str(path), "content": "third"}) if case == "unchecked" else first
    temporary = root / "temp.txt"
    if case.startswith("rename"):
        move = {"cmd": "move", "pwsh": "Move-Item", "powershell": "Move-Item"}.get(shell, "mv")
        second = (shell, "move", {"command": f"{move} note.txt temp.txt", "reason": "move"})
        last = (shell, "back", {"command": f"{move} temp.txt note.txt", "reason": "move back"})
    engine = await _start_rollback_sequence(root, agent_engine, monkeypatch, [[first], [second, other], [last]])
    expected = None if case == "deleted" else b"first"
    assert (path.read_bytes() if path.exists() else None) == expected
    await _ask(engine, "change both")
    assert (path.read_bytes() if path.exists() else None) == (b"first" if case == "deleted" else None)
    if case.startswith("rename"):
        assert temporary.read_bytes() == b"first"
    await _ask(engine, "finish")
    assert not temporary.exists()
    if case in {"fork", "rename_fork"}:
        fork = await _fork(engine, engine.session_id)
        await engine.on_session_restore(SessionRestore(session_id=fork))
        assert engine.session_id == fork

    preview = await engine.rollback.preview(2)
    assert set(preview.paths) == ({str(side), str(path)} if case == "unchecked" else {str(side)})
    if case in {"editor", "rename_edit"}:
        store = engine.mutation_tracker.store
        restore = store.restore

        def save_during_restore(snapshot, **kwargs):
            result = restore(snapshot, **kwargs)
            if result.path == str(side):
                (temporary if case == "rename_edit" else path).write_bytes(b"editor")
            return result

        monkeypatch.setattr(store, "restore", create_autospec(restore, side_effect=save_during_restore))
        if case == "editor":
            expected = b"editor"
    elif case == "unchecked":
        expected = b"third"
    undo = UserRollback(target_turn=2, revert_changes=True, selected_paths=[str(side)], preview_id=preview.preview_id)
    await engine._on_user_rollback(undo)
    assert undo.result.committed and undo.result.rollback.files_reverted == 1 and not side.exists()
    assert (path.read_bytes() if path.exists() else None) == expected

    preview = await engine.rollback.preview(1)
    undo = UserRollback(target_turn=1, revert_changes=True, preview_id=preview.preview_id)
    await engine._on_user_rollback(undo)
    assert undo.result.committed
    if case == "rename_edit":
        # A late save at either end prevents settling the move.
        assert temporary.read_bytes() == b"editor"
    elif case not in {"editor", "unchecked"}:
        expected = b"original"
    assert (path.read_bytes() if path.exists() else None) == expected


@pytest.mark.parametrize("case", ["direct", "mixed", "separate", "snapshot", "nested", "deleted"])
async def test_fork_rolls_back_inherited_file_writes(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    """A closed parent's claims must not poison the fork's copy of the same ledger."""
    path = tmp_path.resolve() / "note.txt"
    other = path.with_name("other.txt") if case == "separate" else path
    store, source, engine = await _fork_after_write(agent_engine, monkeypatch, path, other)
    parent = source.session_id
    await source.shutdown()
    if case == "deleted":
        await store.delete_session(parent)
    if case in {"direct", "deleted"}:
        undo = UserRollback(relative_turns=1, revert_changes=True)
        await engine._on_user_rollback(undo)
        assert undo.result.committed and not undo.result.rollback.recovery_path
    else:
        await _ask(engine, "write in child")
        assert other.read_bytes() == b"child"
        if case == "nested":
            grandchild = await _fork(engine, engine.session_id)
            await engine.on_session_restore(SessionRestore(session_id=grandchild))
            assert engine.session_id == grandchild
        if case == "snapshot":
            await engine._on_user_rollback(UserRollback(relative_turns=1, revert_changes=True))
            assert path.read_bytes() == b"parent"
        preview = await engine.rollback.preview(1)
        assert preview.exclusions == ()
        assert set(preview.paths) == {str(path), str(other)}
        await engine._on_user_rollback(UserRollback(target_turn=1, revert_changes=True, preview_id=preview.preview_id))
    assert engine.session.turn_number == 1
    assert path.read_bytes() == b"original"
    if case == "separate":
        assert not other.exists()
    if case != "deleted":
        original = await store.load_session(parent)
        assert original is not None and len(turn_records(original)) == 2


@pytest.mark.parametrize("writer", ["parent", "parent_same_bytes", "another_session"])
async def test_fork_rechecks_later_writes_after_preview(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch, writer: str
) -> None:
    path = tmp_path.resolve() / "note.txt"
    _, parent, child = await _fork_after_write(agent_engine, monkeypatch, path, path)
    view = await child.rollback.preview(1)
    assert view.paths == (str(path),)
    if writer == "another_session":
        previous_id = parent.session_id
        await parent.event_bus.publish(SessionNew(), raise_handler_errors=True)
        assert parent.session_id != previous_id
    await _ask(parent, "change after preview")
    assert path.read_bytes() == b"child"
    if writer == "parent_same_bytes":
        await _ask(parent, "put back the previewed bytes")
    expected = b"parent" if writer == "parent_same_bytes" else b"child"
    assert path.read_bytes() == expected

    stale = UserRollback(target_turn=1, revert_changes=True, preview_id=view.preview_id)
    await child._on_user_rollback(stale)
    assert not stale.result.committed and stale.result.error.code == "rollback_preview_changed"
    assert child.session.turn_number == 2
    refreshed = await child.rollback.preview(1)
    assert refreshed.paths == ()
    assert refreshed.exclusions == ((str(path), "peer_modified_since"),)

    direct = UserRollback(relative_turns=1, revert_changes=True)
    await child._on_user_rollback(direct)
    assert direct.result.committed and direct.result.rollback.exclusions == list(refreshed.exclusions)
    assert path.read_bytes() == expected


@pytest.mark.parametrize("case", ["overwrite", "created", "append", "delete", "mixed", "step"])
async def test_fork_preserves_later_shell_changes_without_trace(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    monkeypatch.setattr(trace, "_probe_done", True)
    monkeypatch.setattr(trace, "_probe_result", None)
    path = tmp_path.resolve() / "note.txt"
    command = "echo revised >> note.txt" if case == "append" else "echo revised > note.txt"
    if case == "delete":
        command = {"cmd": "del", "pwsh": "Remove-Item", "powershell": "Remove-Item"}.get(
            get_platform().shell.name, "rm"
        ) + " note.txt"
    child_write = case in {"mixed", "step"}
    _, parent, child = await _fork_after_write(
        agent_engine, monkeypatch, path, path, existing=case != "created", command=command, child_write=child_write
    )
    if child_write:
        await _ask(child, "edit the same file in the fork")
        assert path.read_bytes() == b"child"
    child_id = child.session_id
    await child.shutdown()
    await _ask(parent, "revise with the shell")
    expected = path.read_bytes() if path.exists() else None
    if case == "delete":
        assert expected is None
    else:
        assert expected not in (None, b"parent", b"child")
    await parent.on_session_restore(SessionRestore(session_id=child_id))
    assert parent.session_id == child_id
    for target in (2, 1) if case == "step" else (1,):
        preview = await parent.rollback.preview(target)
        direct = UserRollback(target_turn=target, revert_changes=True)
        await parent._on_user_rollback(direct)
        assert direct.result.committed and parent.session.turn_number == target
        assert (path.read_bytes() if path.exists() else None) == expected
        # The first skipped restore also protects the earlier checkpoint.
        reason = "move_poisoned" if case == "step" and target == 1 else "unverified_content"
        assert preview.paths == () and preview.exclusions == ((str(path), reason),)
        assert direct.result.rollback.exclusions == list(preview.exclusions)


@pytest.mark.parametrize(
    "names",
    [("README.md", "readme.md"), ("Café.md", "Cafe\u0301.md"), ("Straße.md", "Strasse.md")],
    ids=["case", "unicode", "expanded"],
)
@pytest.mark.parametrize("change", ["none", "save", "delete"])
async def test_fork_matches_inherited_edits_across_rollback_windows(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch, names: tuple[str, str], change: str
) -> None:
    """The inherited spelling is outside the first rollback, even when it names the same file."""
    path, other = (tmp_path.resolve() / name for name in names)
    _, parent, child = await _fork_after_write(agent_engine, monkeypatch, path, other)
    await parent.shutdown()
    shared = other.exists() and other.samefile(path)
    await _ask(child, "edit the file in the fork")
    assert other.read_bytes() == b"child"
    if change == "save":
        path.write_bytes(b"editor")
    elif change == "delete":
        path.unlink()

    if shared and change == "delete":
        # Neither spelling may resurrect the file when both turns are selected.
        assert not (await child.rollback.preview(1)).paths
    preview = await child.rollback.preview(2)
    if shared and change != "none":
        assert preview.exclusions == ((str(other), "unverified_content"),)
    else:
        assert preview.paths == (str(other),)
    first = UserRollback(relative_turns=1, revert_changes=True)
    await child._on_user_rollback(first)
    assert first.result.committed and first.result.rollback.exclusions == list(preview.exclusions)
    if not shared:
        assert not other.exists()
    external = b"editor" if change == "save" else None
    assert (path.read_bytes() if path.exists() else None) == (b"parent" if change == "none" else external)

    if change != "delete":
        nested = await _fork(child, child.session_id)
        await child.on_session_restore(SessionRestore(session_id=nested))
        assert child.session_id == nested
    second = UserRollback(relative_turns=1, revert_changes=True)
    await child._on_user_rollback(second)
    assert second.result.committed and child.session.turn_number == 1
    assert (path.read_bytes() if path.exists() else None) == (b"original" if change == "none" else external)


@pytest.mark.parametrize("edited", [False, True])
async def test_fork_checks_inherited_shell_edits_without_a_published_claim(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch, git_repo_factory, edited: bool
) -> None:
    monkeypatch.setattr(trace, "_probe_done", True)
    monkeypatch.setattr(trace, "_probe_result", None)
    root = await asyncio.to_thread(git_repo_factory, tmp_path.resolve() / "repo")
    path = root / "note.txt"
    _, parent, child = await _fork_after_write(agent_engine, monkeypatch, path, path, existing=False, parent_shell=True)
    await parent.shutdown()
    shell_content = path.read_bytes()
    await _ask(child, "edit the same file with write_file")
    assert path.read_bytes() == b"child"
    if edited:
        path.write_bytes(b"editor")
    undo = UserRollback(relative_turns=1, revert_changes=True)
    await child._on_user_rollback(undo)
    assert undo.result.committed
    assert path.read_bytes() == (b"editor" if edited else shell_content)


async def test_fork_protects_a_replaced_symlink_even_when_its_target_text_matches(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path.resolve() / "note"
    (path.parent / "parent").write_bytes(b"target")
    symlink_or_skip(path, Path("parent"))
    _, parent, child = await _fork_after_write(agent_engine, monkeypatch, path, path, existing=False)
    await parent.shutdown()
    assert not path.is_symlink()
    path.write_bytes(b"editor")
    undo = UserRollback(relative_turns=1, revert_changes=True)
    await child._on_user_rollback(undo)
    assert undo.result.committed and not path.is_symlink() and path.read_bytes() == b"editor"


async def test_fork_rechecks_inherited_file_immediately_before_restore(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path.resolve() / "note.txt"
    _, parent, child = await _fork_after_write(agent_engine, monkeypatch, path, path)
    await parent.shutdown()
    tracker = child.session.mutation_tracker
    rollback = tracker.rollback_turns

    def edit_then_restore(*args, **kwargs):
        path.write_bytes(b"late edit")
        return rollback(*args, **kwargs)

    monkeypatch.setattr(tracker, "rollback_turns", create_autospec(rollback, side_effect=edit_then_restore))
    undo = UserRollback(relative_turns=1, revert_changes=True)
    await child._on_user_rollback(undo)
    assert undo.result.committed and undo.result.rollback.files_reverted == 0
    assert path.read_bytes() == b"late edit"
    assert not undo.result.rollback.restore_results[0].ok


@pytest.mark.parametrize("existing", [True, False], ids=["restore", "delete"])
async def test_reopened_fork_preserves_the_parents_later_rollback(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch, existing: bool
) -> None:
    path = tmp_path.resolve() / "note.txt"
    _, parent, child = await _fork_after_write(agent_engine, monkeypatch, path, path, twice=True, existing=existing)
    child_id = child.session_id
    await child.shutdown()

    undo = UserRollback(relative_turns=2, revert_changes=True)
    await parent._on_user_rollback(undo)
    assert undo.result.committed and undo.result.rollback.files_reverted == 1
    assert (path.read_bytes() if path.exists() else None) == (b"original" if existing else None)

    await parent.on_session_restore(SessionRestore(session_id=child_id))
    assert parent.session_id == child_id
    preview = await parent.rollback.preview(2)
    assert preview.paths == () and preview.exclusions == ((str(path), "peer_modified_since"),)
    direct = UserRollback(relative_turns=1, revert_changes=True)
    await parent._on_user_rollback(direct)
    assert direct.result.committed and direct.result.rollback.exclusions == list(preview.exclusions)
    assert (path.read_bytes() if path.exists() else None) == (b"original" if existing else None)


async def test_restoring_a_symlink_in_a_fork_does_not_claim_its_target(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path.resolve() / "target.txt"
    link = target.with_name("link.txt")
    symlink_or_skip(link, target)
    _, parent, child = await _fork_after_write(agent_engine, monkeypatch, target, link, twice=True)
    assert not link.is_symlink() and link.read_bytes() == b"child"

    undo = UserRollback(relative_turns=1, revert_changes=True)
    await child._on_user_rollback(undo)
    assert undo.result.committed and link.is_symlink() and target.read_bytes() == b"parent"
    preview = await parent.rollback.preview(1)
    assert preview.paths == (str(target),)
    assert preview.exclusions == ((str(link), "peer_modified_since"),)

    direct = UserRollback(target_turn=1, revert_changes=True)
    await parent._on_user_rollback(direct)
    assert direct.result.committed and direct.result.rollback.files_reverted == 1
    assert link.is_symlink() and link.read_bytes() == target.read_bytes() == b"original"


async def test_parent_only_excludes_the_file_actually_restored_in_a_fork(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path.resolve() / "note.txt"
    other = path.with_name("other.txt")
    _, parent, child = await _fork_after_write(agent_engine, monkeypatch, path, other, twice=True)
    preview = await parent.rollback.preview(1)
    assert set(preview.paths) == {str(path), str(other)}
    undo = UserRollback(relative_turns=2, revert_changes=True, selected_paths=[str(path)])
    await child._on_user_rollback(undo)
    assert undo.result.committed and path.read_bytes() == b"original" and other.read_bytes() == b"child"

    stale = UserRollback(target_turn=1, revert_changes=True, preview_id=preview.preview_id)
    await parent._on_user_rollback(stale)
    assert not stale.result.committed and stale.result.error.code == "rollback_preview_changed"
    refreshed = await parent.rollback.preview(1)
    assert refreshed.paths == (str(other),) and refreshed.exclusions == ((str(path), "peer_modified_since"),)
    retry = UserRollback(target_turn=1, revert_changes=True, preview_id=refreshed.preview_id)
    await parent._on_user_rollback(retry)
    assert retry.result.committed and path.read_bytes() == b"original" and not other.exists()


@pytest.mark.parametrize("case", ["step", "nested", "rewrite", "conversation_only"])
async def test_fork_separates_reverted_parent_writes_from_new_ones(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    path = tmp_path.resolve() / "note.txt"
    _, parent, child = await _fork_after_write(agent_engine, monkeypatch, path, path, twice=True)
    if case != "rewrite":
        await parent.shutdown()
    first = UserRollback(relative_turns=1, revert_changes=case != "conversation_only")
    await child._on_user_rollback(first)
    assert first.result.committed and child.session.turn_number == 2
    if case == "conversation_only":
        assert path.read_bytes() == b"child"
        preview = await child.rollback.preview(1)
        assert preview.paths == () and preview.exclusions[0][0] == str(path)
        return
    assert path.read_bytes() == b"parent"
    if case == "nested":
        grandchild = await _fork(child, child.session_id)
        await child.on_session_restore(SessionRestore(session_id=grandchild))
        assert child.session_id == grandchild
    preview = await child.rollback.preview(1)
    assert preview.exclusions == () and preview.paths == (str(path),)
    if case == "rewrite":
        await _ask(parent, "change the content")
        assert path.read_bytes() == b"changed"
        await _ask(parent, "put back the restored content")
        assert path.read_bytes() == b"parent"
    second = UserRollback(target_turn=1, revert_changes=True, preview_id=preview.preview_id)
    await child._on_user_rollback(second)
    if case == "rewrite":
        assert not second.result.committed and second.result.error.code == "rollback_preview_changed"
        assert (await child.rollback.preview(1)).exclusions == ((str(path), "peer_modified_since"),)
        assert path.read_bytes() == b"parent"
    else:
        assert second.result.committed and child.session.turn_number == 1
        assert path.read_bytes() == b"original"


@pytest.mark.parametrize(
    ("first", "second", "existing", "directory"),
    [
        ("note.txt", "note.txt", False, False),
        ("note.txt", "note.txt", True, False),
        ("Straße.md", "Strasse.md", False, False),
        ("oﬃce", "office", False, True),
    ],
)
@pytest.mark.parametrize("preview", [False, True], ids=["direct", "preview"])
async def test_rollback_preserves_peer_write_after_final_peer_check(
    tmp_path, agent_engine, monkeypatch, first, second, existing, directory, preview
):
    from chrys.service.mutations.types import ROLLBACK_EDITED_LATER

    a, b = tmp_path.resolve() / first, tmp_path.resolve() / second
    if directory:
        a.mkdir()
        a, b = a / "note.txt", b / "note.txt"
    _, parent, start = await _written_parent(agent_engine, monkeypatch, a, b, existing=existing)
    if not b.exists() or not a.samefile(b):
        pytest.skip("requires equivalent directory entries")
    child = await start()
    undo = UserRollback(target_turn=1, revert_changes=True)
    if preview:
        undo.preview_id = (await parent.rollback.preview(1)).preview_id
    tracker = parent.session.mutation_tracker
    rollback = tracker.rollback_turns
    started, resume = threading.Event(), threading.Event()

    def pause_before_restore(*args, **kwargs):
        started.set()
        assert resume.wait(ENGINE_TURN_TIMEOUT)
        return rollback(*args, **kwargs)

    monkeypatch.setattr(tracker, "rollback_turns", create_autospec(rollback, side_effect=pause_before_restore))
    pending = asyncio.create_task(parent._on_user_rollback(undo))
    try:
        assert await asyncio.to_thread(started.wait, ENGINE_TURN_TIMEOUT)
        await _ask(child, "edit other spelling")
        assert a.read_bytes() == b"child"
    finally:
        resume.set()
        await pending
    assert undo.result.committed and undo.result.rollback.files_reverted == 0
    (row,) = undo.result.rollback.restore_results
    assert not row.ok and row.path == str(a) and row.reason == ROLLBACK_EDITED_LATER.fallback
    assert b.read_bytes() == b"child"


@pytest.mark.parametrize(("first", "second"), [("Straße.md", "Strasse.md"), ("oﬃce.md", "office.md")])
@pytest.mark.parametrize("directory", [False, True])
async def test_rollback_respects_peer_deletion_under_equivalent_spelling(
    tmp_path, agent_engine, monkeypatch, first, second, directory
):
    a, b = tmp_path.resolve() / first, tmp_path.resolve() / second
    if directory:
        a.mkdir()
        a, b = a / "note.txt", b / "note.txt"
    _, parent, start = await _written_parent(agent_engine, monkeypatch, a, b, existing=False)
    if not b.exists() or not a.samefile(b):
        pytest.skip("requires equivalent directory entries")
    child = await start()
    undo = UserRollback(target_turn=1, revert_changes=True)
    # The parent genuinely writes last, so its rollback can legally delete the file.
    await _ask(child, "edit other spelling")
    assert a.read_bytes() == b"child"
    await _ask(parent, "edit")
    assert a.read_bytes() == b"parent"
    await parent._on_user_rollback(undo)
    assert undo.result.committed and undo.result.rollback.files_reverted == 1 and not b.exists()
    preview = await child.rollback.preview(0)
    assert preview.exclusions == ((str(b), "peer_modified_since"),)
    peer = UserRollback(target_turn=0, revert_changes=True, preview_id=preview.preview_id)
    await child._on_user_rollback(peer)
    assert peer.result.committed and peer.result.rollback.files_reverted == 0
    assert not b.exists()


@pytest.mark.parametrize("resave", [False, True])
@pytest.mark.parametrize("preview", [False, True], ids=["direct", "preview"])
async def test_earlier_rollback_respects_deleted_alias_in_discarded_turn(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch, resave: bool, preview: bool
) -> None:
    root = tmp_path.resolve()
    first, second = root / "Straße.md", root / "Strasse.md"
    _, parent, _ = await _written_parent(agent_engine, monkeypatch, first, second, twice=True)
    equivalent = first.samefile(second)
    second.unlink()
    discard = UserRollback(target_turn=2, revert_changes=False)
    await parent._on_user_rollback(discard)
    assert discard.result.committed and not second.exists()
    if resave:
        second.write_bytes(b"editor")

    undo = UserRollback(target_turn=1, revert_changes=True)
    if preview:
        undo.preview_id = (await parent.rollback.preview(1)).preview_id
    await parent._on_user_rollback(undo)
    assert undo.result.committed
    assert (second.read_bytes() if second.exists() else None) == (b"editor" if resave else None)
    if equivalent:
        assert undo.result.rollback.files_reverted == 0
        assert undo.result.rollback.exclusions == [(str(first), "move_poisoned")]
    else:
        assert undo.result.rollback.files_reverted == 1
        assert first.read_bytes() == b"original"

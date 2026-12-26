# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Black-box acceptance of turn alignment after failed turns and of snapshot lifecycle rules."""

from __future__ import annotations

import asyncio
import json
import shlex
import threading
from pathlib import Path

import pytest

from chrys.foundation.auto_memory_paths import (
    auto_memory_global_dir,
    auto_memory_index_path,
    is_reserved_auto_memory_path,
)
from chrys.foundation.events.types import (
    ApprovalRequest,
    ApprovalResponse,
    RollbackResult,
    SessionClear,
    SessionRestore,
    UserInterrupt,
    UserMessage,
    UserRetry,
    UserRollback,
    Warning,
)
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.models.workspace import Workspace
from chrys.foundation.platform import ShellInfo, get_platform
from chrys.foundation.tool_kinds import KIND_SHELL, set_tool_kind
from chrys.foundation.trajectory.event_types import EventType
from chrys.foundation.trajectory.reader import read_trajectory
from chrys.kernel import FunctionTool
from chrys.service.llm.mock import MockResponse
from chrys.service.mutations.types import MutationOp, MutationSource, RestoreOutcome, RollbackPlan, RollbackSelection
from chrys.service.state.store import JsonFileStateStore
from chrys.service.tools.builtins.shell import ShellTools
from chrys.service.trajectory.session import trajectory_events_path
from tests.support.event_capture import capture_events
from tests.support.rollback_spec import SpecClient, answer, ask, drain, start_engine
from tests.support.tool_packs import install_tools
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for

# Full collections during a turn must not spend its wait budget walking
# earlier tests' retained heaps. This test's own allocations remain collectible.
pytestmark = pytest.mark.usefixtures("frozen_earlier_heap")


def texts(engine, role):
    return [message.text for message in engine.history_messages if message.role == role and message.text]


def assert_aligned(engine, expected):
    markers = [
        m
        for m in engine.history_messages
        if m.additional_properties.get(HistoryMarkerKind.KEY) == HistoryMarkerKind.TURN
    ]
    assert len(markers) == expected
    assert engine.current_turn_number == engine.session.turn_number == expected
    assert [r.turn_number for r in engine.turn_records()] == list(range(1, expected + 1))
    assert [t.turn_id for t in engine.mutation_tracker.get_all_turns()] == list(range(1, expected + 1))


@pytest.mark.parametrize(
    "mode", ["answer", "empty", "thought", "retry-empty-failure", "retry-all-empty", "failure", "file"]
)
@pytest.mark.parametrize("reopen", [False, True], ids=["live", "restored"])
@pytest.mark.parametrize("selector", ["relative", "absolute"])
async def test_fresh_turn_and_rollback_follow_one_numbering(
    tmp_path,
    monkeypatch,
    agent_engine,
    mode,
    reopen,
    selector,
):
    """A's fate must agree across history, registry, snapshots and file rollback."""
    store = JsonFileStateStore(tmp_path / "state")
    target = tmp_path / "work.txt"
    target.write_text("original", encoding="utf-8")
    holder = {}

    async def edit_work(value: str) -> str:
        tracker = holder["engine"].mutation_tracker
        mutation = tracker.record(str(target), MutationOp.MODIFY, MutationSource.EDIT_FILE, "spec-edit")
        assert mutation is not None
        target.write_text(value, encoding="utf-8")
        tracker.record_after(mutation)
        return "edited"

    install_tools(
        monkeypatch, [FunctionTool(func=edit_work, name="edit_work", description="Edit the test workspace file")]
    )
    responses = [answer("base answer")]
    if mode == "file":
        responses += [MockResponse(tool_calls=[("edit_work", "edit-A", {"value": "A"})]), answer("PARK:empty")]
    elif mode == "failure":
        responses += [answer("FAIL")]
    else:
        responses += [
            answer(
                "PARK:"
                + ("answer" if mode == "retry-empty-failure" else "empty" if mode == "retry-all-empty" else mode)
            )
        ]
    if mode in {"retry-empty-failure", "retry-all-empty"}:
        responses += [answer("FAIL")]
    responses += [MockResponse(tool_calls=[("edit_work", "edit-B", {"value": "B"})]), answer("answer B")]
    client = SpecClient(responses)
    engine = await start_engine(agent_engine, monkeypatch, tmp_path, store, client)
    holder["engine"] = engine
    await ask(engine, "base prompt")
    await engine.event_bus.publish(UserMessage(text="prompt A"), raise_handler_errors=True)
    if mode != "failure":
        await wait_for(client.parked.is_set)
        await engine.event_bus.publish(UserInterrupt(), raise_handler_errors=True)
    await drain(engine)
    if mode in {"retry-empty-failure", "retry-all-empty"}:
        await engine.event_bus.publish(UserRetry(text="unanswered continuation"), raise_handler_errors=True)
        await drain(engine)
    old_record = engine.turn_records()[-1]
    snapshot = engine.session_dir / "snapshots" / "turn_2.json"
    if reopen:
        session_id = engine.session_id
        await engine.shutdown()
        engine = await start_engine(agent_engine, monkeypatch, tmp_path, store, client)
        holder["engine"] = engine
        await engine.event_bus.publish((SessionRestore(session_id=session_id)), raise_handler_errors=True)
    await ask(engine, "prompt B")
    # A note drops the answer A showed before its call goes out, as a Continue does: when that call
    # fails, A holds no work, like a turn that showed nothing.
    kept_a = mode in {"answer", "file"}
    expected = 3 if kept_a else 2
    assert_aligned(engine, expected)
    saved = await store.load_session(engine.session_id)
    assert saved["turn_counter"] == expected
    users = texts(engine, "user")
    assert ("prompt A" in users) is kept_a
    assert "unanswered continuation" not in users
    assert target.read_text(encoding="utf-8") == "B"
    if not kept_a:
        assert old_record.turn_id not in [r.turn_id for r in engine.turn_records()]
        events = read_trajectory(trajectory_events_path(engine.session_dir)).events
        assert old_record.started_sequence is not None
        assert any(
            e.event_type == EventType.SESSION_ROLLBACK
            and e.payload.get("superseded_from_sequence") == old_record.started_sequence
            for e in events
        ), "the discarded empty turn must be superseded in trajectory"
        # The cleanup is saved first, so the new turn's
        # snapshot is rewritten from disk and holds the state before the retired turn.
        rebuilt = json.loads(snapshot.read_bytes())
        rebuilt_messages = json.dumps(rebuilt.get("state", rebuilt).get("messages", []), ensure_ascii=False)
        assert "prompt A" not in rebuilt_messages
        assert "unanswered continuation" not in rebuilt_messages
    results = await capture_events(engine.event_bus, RollbackResult)
    request = (
        UserRollback(relative_turns=1, revert_changes=True)
        if selector == "relative"
        else UserRollback(target_turn=expected - 1, revert_changes=True)
    )
    await engine.event_bus.publish(request, raise_handler_errors=True)
    assert len(results) == 1
    assert results[0].rolled_back_user_text == "prompt B"
    assert_aligned(engine, expected - 1)
    assert "prompt B" not in texts(engine, "user")
    assert ("prompt A" in texts(engine, "user")) is kept_a
    assert target.read_text(encoding="utf-8") == ("A" if mode == "file" else "original")
    if kept_a:
        await engine.event_bus.publish((UserRollback(target_turn=1, revert_changes=True)), raise_handler_errors=True)
        assert results[-1].rolled_back_user_text == "prompt A"
        assert_aligned(engine, 1)
        assert target.read_text(encoding="utf-8") == "original"


async def test_restore_unclosed_tail_seals_before_setting_number(tmp_path, monkeypatch, agent_engine):
    """Emulate SIGKILL by removing final status and turn markers on disk."""
    store = JsonFileStateStore(tmp_path / "state")
    engine = await start_engine(agent_engine, monkeypatch, tmp_path, store, SpecClient([answer("one"), answer("two")]))
    await ask(engine, "first")
    await ask(engine, "killed prompt")
    sid, directory = engine.session_id, engine.session_dir
    await engine.shutdown()
    state = await store.load_session(sid)
    state["messages"] = [
        m
        for m in state["messages"]
        if not (
            m.additional_properties.get(HistoryMarkerKind.KEY) == HistoryMarkerKind.TURN
            and m.additional_properties.get("_turn") == 2
        )
    ]
    state["turn_counter"] = 1
    await store.save_session(sid, state, agent_profile="Spec", primary_cwd=str(tmp_path))
    restored = await start_engine(agent_engine, monkeypatch, tmp_path, store, SpecClient([answer("three")]))
    await restored.event_bus.publish((SessionRestore(session_id=sid)), raise_handler_errors=True)
    assert_aligned(restored, 2)
    kinds = [m.additional_properties.get(HistoryMarkerKind.KEY) for m in restored.history_messages]
    assert HistoryMarkerKind.INTERRUPTED in kinds
    await ask(restored, "after crash")
    assert_aligned(restored, 3)
    assert directory.exists()


async def test_stale_revision_cannot_retract_a_new_turn(tmp_path, monkeypatch, agent_engine):
    """A request captured before another turn must be refused, without any rollback."""
    store = JsonFileStateStore(tmp_path / "state")
    engine = await start_engine(agent_engine, monkeypatch, tmp_path, store, SpecClient([answer("one"), answer("two")]))
    await ask(engine, "first")
    revision = engine.conversation_revision
    await ask(engine, "second")
    results = await capture_events(engine.event_bus, RollbackResult)
    warnings = await capture_events(engine.event_bus, Warning)
    await engine.event_bus.publish(
        (transition_command := UserRollback(target_turn=0, expected_conversation_revision=revision)),
        raise_handler_errors=True,
    )
    assert not results
    assert transition_command.result is not None
    assert warnings == []
    assert [transition_command.result.error] if isinstance(transition_command.result.error, Warning) else []
    assert_aligned(engine, 2)
    assert "second" in texts(engine, "user")


@pytest.mark.parametrize("operation", ["welcome", "clear", "delete"])
async def test_session_cleanup_removes_snapshots(tmp_path, monkeypatch, agent_engine, operation):
    """Every whole-session deletion route removes the rollback snapshots."""
    store = JsonFileStateStore(tmp_path / "state")
    engine = await start_engine(agent_engine, monkeypatch, tmp_path, store, SpecClient([answer("one"), answer("two")]))
    await ask(engine, "first")
    await ask(engine, "second")
    sid, directory = engine.session_id, engine.session_dir
    assert list((directory / "snapshots").rglob("*"))
    if operation == "welcome":
        await engine.event_bus.publish((UserRollback(target_turn=0)), raise_handler_errors=True)
    elif operation == "clear":
        await engine.event_bus.publish((SessionClear(session_id=sid)), raise_handler_errors=True)
    else:
        await engine.shutdown()
        await store.delete_session(sid)
    assert not list((directory / "snapshots").rglob("*"))
    assert not (directory / "session.json").exists()


async def test_rollback_to_early_turn_restores_history(tmp_path, monkeypatch, agent_engine):
    """The first retained target still works after 30+ turns and newer snapshots are removed."""
    store = JsonFileStateStore(tmp_path / "state")
    # A retention window larger than the run keeps turn 1 targetable (the default is 20).
    engine = await start_engine(
        agent_engine, monkeypatch, tmp_path, store, SpecClient([answer(f"reply {n}") for n in range(33)]), keep=50
    )
    await ask(engine, "question 1")
    for n in range(2, 34):
        await ask(engine, f"question {n}")
    assert 1 in engine.available_rollback_turns()
    results = await capture_events(engine.event_bus, RollbackResult)
    await engine.event_bus.publish((UserRollback(target_turn=1)), raise_handler_errors=True)
    assert len(results) == 1
    assert results[0].rolled_back_user_text == "question 2"
    assert_aligned(engine, 1)
    assert texts(engine, "user") == ["question 1"]
    remaining = list((engine.session_dir / "snapshots").glob("turn_*.json"))
    assert not any(int(p.stem.removeprefix("turn_")) > 2 for p in remaining)


async def test_empty_turn_missing_original_snapshot_is_recreated(tmp_path, monkeypatch, agent_engine):
    """The turn replacing an empty one writes its own snapshot."""
    store = JsonFileStateStore(tmp_path / "state")
    engine = await start_engine(
        agent_engine, monkeypatch, tmp_path, store, SpecClient([answer("base"), answer("FAIL"), answer("new answer")])
    )
    await ask(engine, "baseline")
    await ask(engine, "empty failure")
    (engine.session_dir / "snapshots" / "turn_2.json").unlink()
    await ask(engine, "replacement")
    assert_aligned(engine, 2)
    assert 1 in engine.available_rollback_turns()
    results = await capture_events(engine.event_bus, RollbackResult)
    await engine.event_bus.publish((UserRollback(target_turn=1)), raise_handler_errors=True)
    assert len(results) == 1
    assert results[0].rolled_back_user_text == "replacement"
    assert "replacement" not in texts(engine, "user")


@pytest.mark.parametrize(
    "mode",
    [
        "full",
        "source",
        "destination",
        "edited-move",
        "edited-source-only",
        "edited-output",
        "intervening",
        "copy-delete",
        "copy-external",
        "redirect",
        "conversation",
        "empty",
        "failed",
        "deep",
        "alias",
        "noop",
        "release-error",
        "export-error",
    ],
)
async def test_move_across_checkpoints(tmp_path, monkeypatch, agent_engine, mode):
    """An older rollback must not erase the only copy left by a partial rollback."""
    from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking

    store = JsonFileStateStore(tmp_path / "state")
    work = tmp_path / "work"
    sub = work / "sub"
    src = sub / ("src/nested/a" if mode == "deep" else "a")
    src.parent.mkdir(parents=True)
    src.write_bytes(b"unique")
    dest = sub / "b"
    if mode == "alias" and not (sub / "A").exists():
        pytest.skip("requires a case-insensitive volume")

    async def change(value: str) -> str:
        tracker = engine.mutation_tracker
        if value == "move" and mode.startswith("copy-"):
            capture = await prepare_mutation_tracking(
                tracker, "bash", {"command": "cd sub && cp a b"}, value, True, str(work)
            )
            dest.write_bytes(src.read_bytes())
            await finalize_mutation_tracking(tracker, capture, value)
            if mode == "copy-delete":
                capture = await prepare_mutation_tracking(
                    tracker, "bash", {"command": "cd sub && rm a"}, "delete", True, str(work)
                )
                src.unlink()
                await finalize_mutation_tracking(tracker, capture, "delete")
            else:
                src.unlink()
            return "done"
        if value == "move":
            cmd = "cd sub && mv src tmp && mv tmp/nested/a b" if mode == "deep" else "cd sub && mv a b"
            if mode == "redirect":
                cmd = "cd sub && cat a >b && rm a"
            if mode == "edited-output":
                cmd = "cd sub && printf unique >b"
            capture = await prepare_mutation_tracking(tracker, "bash", {"command": cmd}, value, True, str(work))
            if mode == "deep":
                (sub / "src").rename(sub / "tmp")
                (sub / "tmp/nested/a").replace(dest)
            elif mode == "edited-output":
                dest.write_bytes(b"unique")
            elif mode == "redirect":
                dest.write_bytes(src.read_bytes())
                src.unlink()
            else:
                src.replace(dest)
        else:
            target = sub / "A" if mode == "alias" and value == "2" else dest
            capture = await prepare_mutation_tracking(
                tracker, "write_file", {"path": str(target)}, value, False, str(work)
            )
            target.write_bytes(value.encode())
        await finalize_mutation_tracking(tracker, capture, value)
        return "done"

    install_tools(monkeypatch, [FunctionTool(func=change, name="change", description="Change a workspace file")])
    responses = []
    for value in ("1", "2", "move"):
        responses.extend([MockResponse(tool_calls=[("change", value, {"value": value})]), answer("done")])
    client = SpecClient(responses)
    engine = await start_engine(agent_engine, monkeypatch, work, store, client)
    for value in ("1", "2", "move"):
        if mode == "intervening" and value == "move":
            dest.write_bytes(b"user draft")
        await ask(engine, value)
        expected = b"2" if value == "move" else b"1"
        if mode != "alias":
            expected = b"unique" if value == "move" else value.encode()
        assert dest.read_bytes() == expected
    if mode.startswith("edited-"):
        dest.write_bytes(b"user draft")
    if mode == "failed":
        src.mkdir()
    if mode == "noop":
        src.write_bytes(b"unique")

    sid = engine.session_id
    if mode == "export-error":

        def fail_export(target_turn, snapshots):
            raise ValueError("cannot export")

        monkeypatch.setattr(engine.mutation_tracker, "protect_checkpoint", fail_export)
        event = UserRollback(target_turn=2, revert_changes=False)
        await engine.event_bus.publish(event, raise_handler_errors=True)
        assert event.result.error.code == "rollback_swap_failed"
        assert (await store.load_session(sid))["turn_counter"] == 3
        assert dest.read_bytes() == b"unique"
        return

    if mode == "release-error":
        import chrys.orchestration.engine.rollback as rollback

        write = rollback.write_checkpoint

        def fail_release(path, payload):
            if path.name == "session.json" and "from_before_unbacked_move" not in payload:
                raise OSError("cannot release")
            return write(path, payload)

        monkeypatch.setattr(rollback, "write_checkpoint", fail_release)

    selection = {"destination": [str(dest)], "source": [str(src)], "release-error": [str(src)], "empty": []}.get(mode)
    if mode == "edited-source-only":
        selection = [str(src)]
    if mode.startswith("copy-"):
        selection = [str(dest)]
    restored = mode in ("full", "source", "noop", "alias")
    for target in (1, 0) if mode == "alias" else (2, 1, 0):
        event = UserRollback(
            target_turn=target,
            revert_changes=target != 2 or mode not in ("conversation", "redirect"),
            selected_paths=selection if target == 2 else None,
        )
        await engine.event_bus.publish(event, raise_handler_errors=True)
        assert event.result is not None and event.result.error is None
        if mode == "release-error" and target == 2:
            from chrys.service.mutations.types import RollbackFileWarning

            assert RollbackFileWarning.RESTORE_UNKNOWN.reported_in(event.result.rollback.warnings)
            assert src.read_bytes() == b"unique"
        if restored:
            assert src.read_bytes() == b"unique"
            if target:
                assert dest.read_bytes() == (b"unique" if mode == "source" and target == 2 else str(target).encode())
            else:
                assert not dest.exists()
        elif mode.startswith("edited-") or mode == "intervening":
            assert src.read_bytes() == b"unique"
            assert dest.read_bytes() == b"user draft"
        else:
            assert dest.read_bytes() == b"unique"
        if target:
            assert_aligned(engine, target)
            assert (str(dest) in engine.mutation_tracker.get_rollback_plan_for_turns({target}).paths) == restored
            for name in ("session.json", "session.json.bak"):
                ledger = json.loads((engine.session_dir / name).read_bytes())["state"]["chrys_mutations"]
                entries = [s for s in ledger["snapshots"].values() if s["path"] == str(dest)]
                assert len(entries) == target
                assert all(s.get("from_before_unbacked_move", False) != restored for s in entries)
            await engine.shutdown()
            engine = await start_engine(agent_engine, monkeypatch, work, store, client)
            await engine.event_bus.publish(SessionRestore(session_id=sid), raise_handler_errors=True)
            assert_aligned(engine, target)


@pytest.mark.parametrize("target", [0, 1])
@pytest.mark.parametrize(
    "mode",
    [
        "export",
        "error",
        "conversation",
        "plan",
        "scan",
        "missing",
        "plain_plan",
        "plain_scan",
        "prepare",
        "reclassify",
        "augment",
    ],
)
async def test_displaced_backup_before_history_commit(
    tmp_path, monkeypatch, agent_engine, target, mode, engine_services
):
    from pathlib import Path

    from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking

    work = tmp_path / "work"
    work.mkdir()
    src, dest = work / "src", work / "dst"
    ordinary = mode.startswith("plain_") or mode in ("prepare", "reclassify", "augment")
    payload = b"source" if ordinary else bytes(64)
    src.write_bytes(payload)
    dest.write_bytes(b"prior")
    note = work / "note"
    note.write_bytes(b"before")

    async def change() -> str:
        tracker = engine.mutation_tracker
        command = "mv src dst && echo edited > note" if mode == "missing" else "mv src dst"
        capture = await prepare_mutation_tracking(tracker, "bash", {"command": command}, "move", True, str(work))
        src.replace(dest)
        if mode == "missing":
            note.write_bytes(b"edited\n")
        await finalize_mutation_tracking(tracker, capture, "move")
        return "done"

    install_tools(monkeypatch, [FunctionTool(func=change, name="change", description="Change a workspace file")])
    client = SpecClient([answer("base"), MockResponse(tool_calls=[("change", "move", {})]), answer("done")])
    store = JsonFileStateStore(tmp_path / "state")
    engine = await start_engine(agent_engine, monkeypatch, work, store, client)
    await ask(engine, "base")
    await ask(engine, "overwrite")
    sid = engine.session_id
    if mode == "error":

        def fail(group, contents):
            raise OSError("cannot write recovery files")

        monkeypatch.setattr(engine.mutation_tracker.store, "preserve_swap", fail)
    elif mode == "missing":
        tracker = engine.mutation_tracker
        plan = tracker.get_rollback_plan_for_turns({2})
        assert [s.path for s in plan.recovery_snapshots] == [str(dest)]
        (tracker.store.mutations_dir / tracker.get_snapshot(str(note), 2).content_hash).unlink()
        assert tracker.get_rollback_plan_for_turns({2}).blocked_by_missing_backup
    elif mode in ("plan", "scan") or ordinary:
        from unittest.mock import create_autospec

        tracker = engine.mutation_tracker
        if mode in ("reclassify", "augment"):
            coordinator = engine.session.mutation_coordinator
            if mode == "reclassify":
                monkeypatch.setattr(
                    coordinator,
                    "reclassify",
                    create_autospec(coordinator.reclassify, side_effect=OSError("peer check failed")),
                )
            else:
                monkeypatch.setattr(
                    coordinator,
                    "augment_rollback_plan",
                    create_autospec(coordinator.augment_rollback_plan, side_effect=OSError("augmentation failed")),
                )
        elif mode == "prepare":
            monkeypatch.setattr(
                tracker,
                "prepare_rollback",
                create_autospec(tracker.prepare_rollback, side_effect=OSError("read failed")),
            )
        elif mode.endswith("plan"):
            monkeypatch.setattr(
                tracker,
                "get_rollback_plan_for_turns",
                create_autospec(tracker.get_rollback_plan_for_turns, side_effect=OSError("plan failed")),
            )
        else:
            monkeypatch.setattr(
                tracker,
                "get_all_turns",
                create_autospec(tracker.get_all_turns, side_effect=OSError("scan failed")),
            )
    event = UserRollback(
        target_turn=target, revert_changes=mode != "conversation", selected_paths=None if ordinary else []
    )
    await engine.event_bus.publish(event, raise_handler_errors=True)
    assert dest.read_bytes() == payload
    if mode in ("error", "plan", "scan", "missing") or ordinary:
        assert not event.result.committed
        assert event.result.error.code == ("rollback_backup_removed" if mode == "missing" else "rollback_files_failed")
        assert (await store.load_session(sid))["turn_counter"] == 2
        assert engine.mutation_tracker.get_snapshot(str(dest), 2).content_hash
        return
    assert event.result.error is None
    result = event.result.rollback
    assert result.reached_target
    if mode == "conversation":
        assert not result.recovery_path
        return
    assert result.recovery_path and any(result.recovery_path in message for message in result.warnings)
    if target:
        notice = engine_services(engine).workspace_change_tracker.take_pending_notice()
        assert notice and "dst" in notice
    folder = Path(result.recovery_path)
    index = json.loads((folder / "index.json").read_bytes())
    assert {item["path"]: (folder / key).read_bytes() for key, item in index.items()} == {str(dest): b"prior"}


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_chat_mixed_recovery_excludes_already_restored_guarded_backups(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine
) -> None:
    import subprocess

    from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking

    work = tmp_path / "work"
    work.mkdir()
    (work / "src").write_bytes(b"unique")
    (work / "a.txt").write_bytes(b"prior-a")
    (work / "b.txt").write_bytes(b"prior-b")
    (work / "switch").write_text("mv src a.txt\n", encoding="utf-8")

    async def run_mixed() -> str:
        for idx, cmd in enumerate(("sh switch > a.txt", "printf changed > b.txt"), 1):
            ctx = await prepare_mutation_tracking(
                engine.mutation_tracker, "bash", {"command": cmd}, f"m{idx}", True, str(work)
            )
            await asyncio.to_thread(
                subprocess.run, ["/bin/bash", "-c", cmd], cwd=work, check=True, stdin=subprocess.DEVNULL
            )
            await finalize_mutation_tracking(engine.mutation_tracker, ctx, f"m{idx}")
        return "done"

    install_tools(monkeypatch, [FunctionTool(func=run_mixed, name="run_mixed", description="run mixed shell")])
    client = SpecClient([answer("base"), MockResponse(tool_calls=[("run_mixed", "m1", {})]), answer("done")])
    store = JsonFileStateStore(tmp_path / "state")
    engine = await start_engine(agent_engine, monkeypatch, work, store, client)
    await ask(engine, "base")
    await ask(engine, "mixed")

    event = UserRollback(target_turn=1, revert_changes=True)
    await engine.event_bus.publish(event, raise_handler_errors=True)
    assert event.result.error is None
    result = event.result.rollback
    assert result.reached_target
    assert (work / "b.txt").read_bytes() == b"prior-b"
    assert (work / "a.txt").read_bytes() == b"unique"
    assert result.recovery_path
    assert any(result.recovery_path in message and "index.json" in message for message in result.warnings)
    folder = Path(result.recovery_path)
    index = json.loads((folder / "index.json").read_bytes())
    assert {item["path"]: (folder / key).read_bytes() for key, item in index.items()} == {
        str(work / "a.txt"): b"prior-a",
        str(work / "b.txt"): b"changed",
    }
    assert {entry["path"] for entry in index.values() if entry.get("shell_output")} == {str(work / "b.txt")}


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("failure", ["changed", "clear", "stop", "checkpoint", "partial_cleanup"])
@pytest.mark.parametrize("mixed", [False, True])
async def test_chat_swap_failure_separates_originals_and_outputs_and_localizes_notices(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine, mixed: bool, failure: str
) -> None:
    import subprocess

    from chrys.app.tui.i18n import LocaleController, render_str
    from chrys.foundation.config.settings import Settings
    from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking
    from chrys.service.mutations.types import rollback_file_result_messages

    work = tmp_path / "work"
    work.mkdir()
    (work / "b.txt").write_bytes(b"prior-b")
    if mixed:
        (work / "src").write_bytes(b"unique")
        (work / "a.txt").write_bytes(b"prior-a")
        (work / "switch").write_text("mv src a.txt\n", encoding="utf-8")

    async def run_cmd() -> str:
        cmds = ("sh switch > a.txt", "printf changed > b.txt") if mixed else ("printf changed > b.txt",)
        for idx, cmd in enumerate(cmds, 1):
            ctx = await prepare_mutation_tracking(
                engine.mutation_tracker, "bash", {"command": cmd}, f"m{idx}", True, str(work)
            )
            await asyncio.to_thread(
                subprocess.run, ["/bin/bash", "-c", cmd], cwd=work, check=True, stdin=subprocess.DEVNULL
            )
            await finalize_mutation_tracking(engine.mutation_tracker, ctx, f"m{idx}")
        return "done"

    install_tools(monkeypatch, [FunctionTool(func=run_cmd, name="run_cmd", description="run shell")])
    client = SpecClient([answer("base"), MockResponse(tool_calls=[("run_cmd", "m1", {})]), answer("done")])
    store = JsonFileStateStore(tmp_path / "state")
    engine = await start_engine(agent_engine, monkeypatch, work, store, client)
    await ask(engine, "base")
    await ask(engine, "edit")
    if failure in ("checkpoint", "partial_cleanup"):
        if failure == "partial_cleanup":
            from chrys.service.mutations.store import SwapCleanup

            clear = engine.mutation_tracker.store.clear_swap

            def retain_original(directory: Path, count: int) -> SwapCleanup:
                if (directory / "0").read_bytes() == b"prior-b":
                    return SwapCleanup.COPIES_REMAIN
                return clear(directory, count)

            monkeypatch.setattr(engine.mutation_tracker.store, "clear_swap", retain_original)

        def fail_write(path: Path, payload: str) -> None:
            raise OSError("cannot publish checkpoint")

        monkeypatch.setattr("chrys.orchestration.engine.rollback.write_checkpoint", fail_write)
    elif failure == "stop":

        async def fail_stop(target: int) -> None:
            raise OSError("cannot stop background commands")

        monkeypatch.setattr(engine.session.background_tasks, "stop_turns_after", fail_stop)
    elif failure == "clear":
        from chrys.service.mutations.store import SwapCleanup

        monkeypatch.setattr(
            engine.mutation_tracker.store, "clear_swap", lambda directory, count: SwapCleanup.COPIES_REMAIN
        )
    else:
        (work / "b.txt").write_bytes(b"user-later-edit")

    event = UserRollback(target_turn=1, revert_changes=True)
    await engine.event_bus.publish(event, raise_handler_errors=True)
    result = event.result.rollback
    if failure in ("checkpoint", "partial_cleanup"):
        assert not event.result.committed and event.result.error.code == "rollback_swap_failed"
        assert (work / "b.txt").read_bytes() == b"changed"
        retained = list((get_platform().config_dir / "rollback-recovery").iterdir())
        if failure == "partial_cleanup":
            assert retained == [Path(result.recovery_path)]
            assert not result.swap_recovery_path
            assert [s for s in result.warnings if "index.json" in s] == [
                f"Rollback recovery files remain in {retained[0]}, so check index.json against the original paths."
            ]
            return
        assert retained == []
        assert not result.recovery_path and not result.swap_recovery_path
        assert all("index.json" not in message for message in result.warnings)
        return
    if failure == "stop":
        assert event.result.error is not None
        assert (work / "b.txt").read_bytes() == b"changed"
        assert result.recovery_path and result.swap_recovery_path
        assert {Path(result.recovery_path), Path(result.swap_recovery_path)} == set(
            (get_platform().config_dir / "rollback-recovery").iterdir()
        )
    else:
        assert event.result.error is None
        assert result.reached_target
        assert (work / "b.txt").read_bytes() == (b"prior-b" if failure == "clear" else b"user-later-edit")
    recovery_root = get_platform().config_dir / "rollback-recovery"
    dirs = [d for d in recovery_root.iterdir() if d.is_dir()]
    assert len(dirs) == 2
    versions = {
        (entry["path"], entry.get("shell_output", False)): (folder / number).read_bytes()
        for folder in dirs
        for number, entry in json.loads((folder / "index.json").read_bytes()).items()
    }
    assert versions[str(work / "b.txt"), False] == b"prior-b"
    assert versions[str(work / "b.txt"), True] == b"changed"
    zh = LocaleController(Settings(locale="zh-Hans")).localizer
    rendered = [render_str(zh, ref) for ref in rollback_file_result_messages(result, str(work))]
    assert all("Rollback recovery files remain in" not in line for line in rendered)
    assert sum("恢复文件保留在" in line for line in rendered) == 2


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("mode", ["created", "edited", "retry"])
async def test_shell_rollback_preserves_user_version_across_wait(tmp_path, monkeypatch, agent_engine, mode):
    root = tmp_path / "cwd"
    work = root / "work"
    work.mkdir(parents=True)
    target = work / "f"
    if mode != "created":
        target.write_bytes(b"old")
    env = SessionEnvironment.capture(workspace=Workspace.from_cwd(str(root)))
    tool = ShellTools(env, shell=ShellInfo("sh", "/bin/sh", ["-c"])).tools()[0]
    set_tool_kind(tool, KIND_SHELL)
    install_tools(monkeypatch, [tool])

    def command(script, call_id):
        args = {"command": "cd work && " + script, "reason": "Update the file"}
        return MockResponse(tool_calls=[(tool.name, call_id, args)])

    first = "printf agent > f" if mode == "retry" else "printf agent >> f"
    responses = [answer("base"), command(first, "first")]
    if mode == "retry":
        responses.extend([answer("PARK:empty"), command("mv f dest", "second")])
    client = SpecClient([*responses, answer("complete")])
    engine = await start_engine(agent_engine, monkeypatch, root, JsonFileStateStore(tmp_path / "state"), client)
    bus = engine.event_bus
    approvals = []

    async def approve(event: ApprovalRequest) -> None:
        approvals.append(event.tool_name)
        if mode != "retry":
            target.write_bytes(b"USER_UNIQUE")
        await bus.publish(ApprovalResponse(request_id=event.request_id, approved=True))

    await bus.subscribe(ApprovalRequest, approve)
    try:
        await ask(engine, "base")
        await bus.publish(UserMessage(text="run"), raise_handler_errors=True)
        if mode == "retry":
            await wait_for(
                lambda: client.parked.is_set() or not engine.is_turn_lifecycle_active, timeout=ENGINE_TURN_TIMEOUT
            )
            if not client.parked.is_set():
                await drain(engine)
                pytest.fail("Run ended before the retry point")
            await bus.publish(UserInterrupt(), raise_handler_errors=True)
            await drain(engine)
            assert target.read_bytes() == b"agent"
            target.write_bytes(b"USER_UNIQUE")
            await bus.publish(UserRetry(), raise_handler_errors=True)
        await drain(engine)
    finally:
        await bus.unsubscribe(ApprovalRequest, approve)
    dest = work / "dest"
    assert approvals == [tool.name] * (2 if mode == "retry" else 1)
    if mode == "retry":
        assert dest.read_bytes() == b"USER_UNIQUE" and not target.exists()
    else:
        assert target.read_bytes() == b"USER_UNIQUEagent"
    event = UserRollback(target_turn=1, revert_changes=True, selected_paths=[str(target), str(dest)])
    await bus.publish(event, raise_handler_errors=True)
    assert event.result.rollback.reached_target
    if mode == "retry":
        assert target.read_bytes() == b"old"
        copies = [p.read_bytes() for p in (get_platform().config_dir / "rollback-recovery").glob("*/[0-9]*")]
        assert b"USER_UNIQUE" in copies or dest.read_bytes() == b"USER_UNIQUE"
    else:
        assert target.read_bytes() == b"USER_UNIQUE"


@pytest.mark.parametrize("source", ["sub", "Sub"])
async def test_rollback_recreated_directory_survives_checkpoint_reload(tmp_path, monkeypatch, agent_engine, source):
    from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking

    store = JsonFileStateStore(tmp_path / "state")
    work = tmp_path / "work"
    sub = work / "sub"
    sub.mkdir(parents=True)
    if source != "sub" and (not (work / source).exists() or not sub.samefile(work / source)):
        pytest.skip("requires a case-insensitive directory")
    path = sub / "a"
    path.write_bytes(b"private")

    async def change(value: str) -> str:
        tracker = engine.mutation_tracker
        command = f"mv {source} moved" if value == "move" else f"printf {value} > sub/a"
        capture = await prepare_mutation_tracking(tracker, "bash", {"command": command}, value, True, str(work))
        if value == "move":
            (work / source).rename(work / "moved")
        else:
            path.write_bytes(value.encode())
        await finalize_mutation_tracking(tracker, capture, value)
        return "done"

    install_tools(monkeypatch, [FunctionTool(func=change, name="change", description="Change a workspace file")])
    responses = []
    for value in ("first", "second", "move"):
        responses.extend([MockResponse(tool_calls=[("change", value, {"value": value})]), answer("done")])
    engine = await start_engine(agent_engine, monkeypatch, work, store, SpecClient(responses))
    for value in ("first", "second", "move"):
        await ask(engine, value)
    assert not path.exists()
    for target, expected in [(2, b"second"), (1, b"first"), (0, b"private")]:
        event = UserRollback(target_turn=target, revert_changes=True)
        await engine.event_bus.publish(event, raise_handler_errors=True)
        assert event.result is not None and event.result.error is None
        assert path.read_bytes() == expected


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("command", ["mv a b", "cp a b", "hidden", "mv a tmp && mv b a && mv tmp b"])
@pytest.mark.parametrize("stage", ["clean", "during", "after", "busy"])
async def test_rollback_keeps_last_copy_until_release(tmp_path, monkeypatch, agent_engine, command, stage):
    work = tmp_path / "root"
    work.mkdir()
    a, b = work / "a", work / "b"
    a.write_bytes(b"UNIQUE")
    b.write_bytes(b"prior")
    env = SessionEnvironment.capture(workspace=Workspace.from_cwd(str(work)))
    tool = ShellTools(env, shell=ShellInfo("sh", "/bin/sh", ["-c"])).tools()[0]
    set_tool_kind(tool, KIND_SHELL)
    install_tools(monkeypatch, [tool])
    commands = ["mv a b", "cp b a"] if command == "hidden" else [command]
    client = SpecClient(
        [
            answer("base"),
            *(
                MockResponse(tool_calls=[(tool.name, str(i), {"command": step, "reason": "Update files"})])
                for i, step in enumerate(commands)
            ),
            answer("done"),
        ]
    )
    engine = await start_engine(agent_engine, monkeypatch, work, JsonFileStateStore(tmp_path / "state"), client)
    bus = engine.event_bus

    async def approve(e):
        await bus.publish(ApprovalResponse(request_id=e.request_id, approved=True))

    await bus.subscribe(ApprovalRequest, approve)
    try:
        await ask(engine, "base")
        await ask(engine, "do")
    finally:
        await bus.unsubscribe(ApprovalRequest, approve)
    assert b.read_bytes() == b"UNIQUE"
    store = engine.mutation_tracker.store
    original = store.restore
    seen = []
    if stage == "busy":
        preserve = store.preserve_swap

        def leave_unrelated_file(group, contents):
            directory = preserve(group, contents)
            (directory / "busy").write_bytes(b"unrelated")
            return directory

        monkeypatch.setattr(store, "preserve_swap", leave_unrelated_file)

    def interleave(snapshot, *, content=None, before_write=None):
        if snapshot.path == str(b) and stage == "during":
            assert a.read_bytes() == b"UNIQUE"
            a.write_bytes(b"USER")
            seen.append(True)
        result = original(snapshot, content=content, before_write=before_write)
        if snapshot.path == str(b) and stage == "after":
            assert a.read_bytes() == b"UNIQUE"
            a.write_bytes(b"USER")
            seen.append(True)
        return result

    monkeypatch.setattr(store, "restore", interleave)
    event = UserRollback(target_turn=1, revert_changes=True, selected_paths=[str(b)] if command == "hidden" else None)
    await bus.publish(event, raise_handler_errors=True)
    assert event.result.error is None
    result = event.result.rollback
    folders = [Path(p) for p in (result.recovery_path, result.swap_recovery_path) if p]
    if stage == "busy":
        from chrys.service.mutations.types import recovery_notices

        (remaining,) = (get_platform().config_dir / "rollback-recovery").iterdir()
        assert list(remaining.iterdir()) == [remaining / "busy"]
        assert (remaining / "busy").read_bytes() == b"unrelated"
        assert not folders
        assert all(w not in result.warnings for w in recovery_notices([], str(remaining)))
    files = [a.read_bytes(), b.read_bytes()]
    for folder in folders:
        files.extend((folder / key).read_bytes() for key in json.loads((folder / "index.json").read_bytes()))
    if stage in ("clean", "busy"):
        assert files == [b"UNIQUE", b"prior"] and not folders
    else:
        assert seen and a.read_bytes() == b"USER"
        assert b"UNIQUE" in files, (files, folders)
        assert result.warnings
        if stage == "after":
            assert folders and b.read_bytes() == b"prior"


def _rollback_index_paths(index: dict[str, dict[str, object]]) -> set[str]:
    paths: set[str] = set()
    for entry in index.values():
        path = entry.get("path")
        if isinstance(path, str):
            paths.add(path)
        extra = entry.get("additional_snapshots")
        if isinstance(extra, list):
            paths.update(item["path"] for item in extra if isinstance(item, dict) and isinstance(item.get("path"), str))
    return paths


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("field", ["copy_source", "read_inputs"])
@pytest.mark.parametrize("source_state", ["unchanged", "changed_before", "changed_after_write"])
async def test_chat_rollback_memory_read_source_exports_only_ordinary_target(
    tmp_path, monkeypatch, agent_engine, field, source_state
):
    work = tmp_path / "root"
    work.mkdir()
    memory = auto_memory_index_path(auto_memory_global_dir())
    memory.parent.mkdir(parents=True)
    shared = b"memory unique bytes\n"
    memory.write_bytes(shared)
    b, c = work / "b", work / "c"
    b.write_bytes(b"prior b\n")
    c.write_bytes(b"prior c\n")
    env = SessionEnvironment.capture(workspace=Workspace.from_cwd(str(work)))
    tool = ShellTools(env, shell=ShellInfo("sh", "/bin/sh", ["-c"])).tools()[0]
    set_tool_kind(tool, KIND_SHELL)
    install_tools(monkeypatch, [tool])
    copy_command = f"cp {shlex.quote(str(memory))} b"
    client = SpecClient(
        [
            answer("base"),
            MockResponse(
                tool_calls=[
                    (tool.name, "copy", {"command": copy_command, "reason": "Copy memory"}),
                    (tool.name, "c", {"command": "printf 'c after\\n' > c", "reason": "Update c"}),
                ]
            ),
            answer("done"),
        ]
    )
    engine = await start_engine(agent_engine, monkeypatch, work, JsonFileStateStore(tmp_path / "state"), client)
    bus = engine.event_bus

    async def approve(event):
        await bus.publish(ApprovalResponse(request_id=event.request_id, approved=True))

    await bus.subscribe(ApprovalRequest, approve)
    try:
        await ask(engine, "base")
        await ask(engine, "do")
    finally:
        await bus.unsubscribe(ApprovalRequest, approve)
    assert b.read_bytes() == shared
    assert c.read_bytes() == b"c after\n"
    assert memory.read_bytes() == shared
    if field == "read_inputs":
        # A restored historical row may carry equal read_inputs instead of copy_source.
        row = next(
            mutation
            for period in engine.mutation_tracker.log.periods
            for mutation in period.mutations
            if mutation.path == str(b)
        )
        assert row.copy_source is not None and row.after_hash is not None
        row.copy_source = None
        row.read_inputs = {str(memory): row.after_hash}
    plan = engine.mutation_tracker.get_rollback_plan()
    assert any(is_reserved_auto_memory_path(source) for inputs in plan.live_copies.values() for source in inputs)

    store = engine.mutation_tracker.store
    preserve_groups: list[set[str]] = []
    preserve_indices: list[dict[str, dict[str, object]]] = []
    restore_paths: list[str] = []
    original_preserve = store.preserve_swap

    def spy_preserve(group, contents):
        directory = original_preserve(group, contents)
        preserve_groups.append({snapshot.path for snapshot in group})
        preserve_indices.append(json.loads((directory / "index.json").read_text(encoding="utf-8")))
        return directory

    original_restore = store.restore

    def spy_restore(snapshot, *, content=None, before_write=None):
        restore_paths.append(snapshot.path)
        result = original_restore(snapshot, content=content, before_write=before_write)
        if source_state == "changed_after_write" and snapshot.path == str(b):
            memory.write_bytes(b"memory changed after write\n")
        return result

    monkeypatch.setattr(store, "preserve_swap", spy_preserve)
    monkeypatch.setattr(store, "restore", spy_restore)
    if source_state == "changed_before":
        memory.write_bytes(b"memory changed before\n")

    event = UserRollback(
        target_turn=1,
        revert_changes=True,
        selected_paths=[str(memory), str(b), str(c)],
    )
    await bus.publish(event, raise_handler_errors=True)
    assert event.result.error is None
    result = event.result.rollback

    expected_b = shared if source_state == "changed_before" else b"prior b\n"
    assert b.read_bytes() == expected_b
    assert c.read_bytes() == b"prior c\n"
    expected_memory = {
        "unchanged": shared,
        "changed_before": b"memory changed before\n",
        "changed_after_write": b"memory changed after write\n",
    }[source_state]
    assert memory.read_bytes() == expected_memory
    assert all(not is_reserved_auto_memory_path(path) for path in restore_paths)
    assert str(memory) not in {row.path for row in result.restore_results}
    outcomes = {row.path: row.outcome for row in result.restore_results}
    assert outcomes[str(c)] == RestoreOutcome.APPLIED
    if source_state == "changed_before":
        assert outcomes[str(b)] == RestoreOutcome.FAILED
    else:
        assert outcomes[str(b)] == RestoreOutcome.APPLIED

    assert preserve_groups
    assert all(str(b) in group and group <= {str(b), str(c)} for group in preserve_groups)
    assert all(not is_reserved_auto_memory_path(path) for group in preserve_groups for path in group)
    for index in preserve_indices:
        paths = _rollback_index_paths(index)
        assert str(b) in paths and paths <= {str(b), str(c)}
        assert all(not is_reserved_auto_memory_path(path) for path in paths)

    remaining: set[tuple[str, bytes]] = set()
    recovery_root = get_platform().config_dir / "rollback-recovery"
    if recovery_root.exists():
        for index_file in recovery_root.glob("*/index.json"):
            index = json.loads(index_file.read_text(encoding="utf-8"))
            paths = _rollback_index_paths(index)
            assert all(not is_reserved_auto_memory_path(path) for path in paths)
            for name, entry in index.items():
                remaining.add((str(entry["path"]), (index_file.parent / name).read_bytes()))
    assert (str(b), shared) in remaining


async def test_engine_rollback_runs_plan_selection_in_worker_thread(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine
) -> None:
    work = tmp_path / "work"
    work.mkdir()
    target = work / "work.txt"
    target.write_text("original\n", encoding="utf-8")
    holder = {}

    async def edit(value: str) -> str:
        tracker = holder["engine"].mutation_tracker
        mutation = tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "edit")
        assert mutation is not None
        target.write_text(value, encoding="utf-8")
        tracker.record_after(mutation)
        return "edited"

    install_tools(monkeypatch, [FunctionTool(func=edit, name="edit", description="Edit the workspace file")])
    client = SpecClient(
        [answer("base"), MockResponse(tool_calls=[("edit", "edit-1", {"value": "changed\n"})]), answer("done")]
    )
    store = JsonFileStateStore(tmp_path / "state")
    engine = await start_engine(agent_engine, monkeypatch, work, store, client)
    holder["engine"] = engine
    await ask(engine, "base")
    await ask(engine, "edit")
    assert target.read_text(encoding="utf-8") == "changed\n"

    loop_thread = threading.get_ident()
    calls: dict[str, set[int]] = {}
    original_for_confirmation = RollbackPlan.for_confirmation
    original_select = RollbackPlan.select
    original_output_protection = RollbackSelection.output_protection
    original_paths = RollbackPlan.paths

    def spy_for_confirmation(self, only_paths, recovery_only, *, before_peer_check):
        calls.setdefault("for_confirmation", set()).add(threading.get_ident())
        return original_for_confirmation(self, only_paths, recovery_only, before_peer_check=before_peer_check)

    def spy_select(self, only_paths):
        calls.setdefault("select", set()).add(threading.get_ident())
        return original_select(self, only_paths)

    def spy_output_protection(self):
        calls.setdefault("output_protection", set()).add(threading.get_ident())
        return original_output_protection(self)

    def spy_paths(self):
        calls.setdefault("paths", set()).add(threading.get_ident())
        return original_paths.fget(self)

    monkeypatch.setattr(RollbackPlan, "for_confirmation", spy_for_confirmation)
    monkeypatch.setattr(RollbackPlan, "select", spy_select)
    monkeypatch.setattr(RollbackSelection, "output_protection", spy_output_protection)
    monkeypatch.setattr(RollbackPlan, "paths", property(spy_paths))

    event = UserRollback(target_turn=1, revert_changes=True)
    await engine.event_bus.publish(event, raise_handler_errors=True)
    assert event.result is not None and event.result.error is None
    assert target.read_text(encoding="utf-8") == "original\n"
    assert {"for_confirmation", "select", "output_protection", "paths"} <= calls.keys()
    for name, threads in calls.items():
        assert loop_thread not in threads, f"{name} ran on the event loop"

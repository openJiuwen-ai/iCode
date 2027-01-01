# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Welcome-reset and workspace file-revert notices raised by ``_on_user_rollback``."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any
from unittest.mock import create_autospec

import pytest

import chrys.orchestration.engine.engine as engine_module
from chrys.foundation.config.settings import Settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import Error, RollbackResult, UserRollback, Warning
from chrys.foundation.models.workspace import Workspace
from chrys.foundation.util.lock import FileLock
from chrys.orchestration.engine.assembly import assemble_agent_engine
from chrys.orchestration.engine.state.machine import Trigger
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import MutationOp, MutationSource
from chrys.service.state.store import JsonFileStateStore
from tests.orchestration.engine._rollback_helpers import (
    _collect_events,
    _FakeMutationTracker,
    _make_engine,
    _state_after_turns,
    _write_session_json,
    fake_reset,
    fake_restore_factory,
    seed_turns,
)
from tests.support.components import plan_workspace
from tests.support.event_capture import assert_display_message, collect_events

# ===========================================================================
# _on_user_rollback — welcome reset and workspace file revert notices
# ===========================================================================


class TestRollbackFileRevert:
    async def test_welcome_rollback_result_carries_first_discarded_user_prompt(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, engine_services
    ) -> None:
        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine_services(engine).history.bind(_state_after_turns(2))

        results: list[RollbackResult] = []
        await _collect_events(engine.event_bus, RollbackResult, results)

        lifecycle: list[str] = []

        async def _fake_reset(
            session_id: str,
            *,
            write_lock_held: bool = False,
            restart_settings: object = None,
            after_delete: Any = None,
            before_restart: Any = None,
            failure_hint: Any = None,
        ) -> bool:
            _ = write_lock_held, failure_hint
            assert after_delete is not None
            assert before_restart is not None
            await after_delete()
            lifecycle.append(f"reset:{session_id}")
            engine_services(engine).history.bind({"messages": [], "compressed_msgs": [], "turn_counter": 0})
            engine.session.turn_number = 0
            return True

        async def _fake_trajectory_rollback(*, superseded_turns: list[Any], target_turns: list[Any]) -> None:
            # The reset replaced the state with an empty one, and the bound
            # state carried no registry to begin with, so the session is Unspecified.
            assert superseded_turns == []
            assert target_turns == []
            lifecycle.append("trajectory.rollback")

        engine.lifecycle.reset_session_to_welcome = _fake_reset  # type: ignore[assignment]
        monkeypatch.setattr(engine_services(engine).trajectory_recorder, "rollback", _fake_trajectory_rollback)

        await engine._on_user_rollback(UserRollback(target_turn=0, revert_changes=False))

        assert lifecycle == ["reset:rb_test", "trajectory.rollback"]
        assert len(results) == 1
        assert results[0].rolled_back_user_text == "user 1"
        assert engine.session_generation == 1

    async def test_welcome_conversation_rollback_queues_retained_files_once(
        self, tmp_path: Path, *, engine_services
    ) -> None:
        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(tmp_path))))
        engine_services(engine).history.bind(_state_after_turns(1))
        target = tmp_path / "retained.txt"
        target.write_text("before", encoding="utf-8")
        tracker = MutationTracker(SnapshotStore(tmp_path / "mutation_store"))
        tracker.start_turn(1)
        mutation = tracker.record(str(target), MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
        assert mutation is not None
        target.write_text("after", encoding="utf-8")
        tracker.record_after(mutation)
        engine.session.mutation_tracker = tracker

        engine.lifecycle.reset_session_to_welcome = fake_reset(engine, engine_services=engine_services)  # type: ignore[assignment]

        await engine._on_user_rollback(UserRollback(target_turn=0, revert_changes=False))

        notice = engine_services(engine).workspace_change_tracker.take_pending_notice()
        assert notice is not None
        assert notice.startswith("Files retained from the discarded conversation:")
        assert 'modified: "retained.txt"' in notice
        assert engine_services(engine).workspace_change_tracker.take_pending_notice() is None

    async def test_welcome_file_rollback_queues_no_retained_notice(self, tmp_path: Path, *, engine_services) -> None:
        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine_services(engine).history.bind(_state_after_turns(1))

        engine.lifecycle.reset_session_to_welcome = fake_reset(engine, engine_services=engine_services)  # type: ignore[assignment]

        await engine._on_user_rollback(UserRollback(target_turn=0, revert_changes=True))

        assert engine_services(engine).workspace_change_tracker.take_pending_notice() is None

    @staticmethod
    def _record_modify(tracker: MutationTracker, path: Path) -> None:
        mutation = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
        assert mutation is not None
        path.write_text(f"after-{path.stem}", encoding="utf-8")
        tracker.record_after(mutation)

    @pytest.mark.parametrize("partial", [True, False])
    async def test_batch_rollback_keeps_save_during_another_restore(
        self, tmp_path: Path, engine_services, monkeypatch: pytest.MonkeyPatch, partial: bool
    ) -> None:
        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(tmp_path))))
        engine_services(engine).history.bind(_state_after_turns(1))
        tracker = MutationTracker(SnapshotStore(tmp_path / "mutation_store"))
        tracker.start_turn(1)
        paths = [tmp_path / f"{name}.txt" for name in ("a", "b", "c")]
        for path in paths:
            path.write_bytes(b"before")
            self._record_modify(tracker, path)
        engine.session.mutation_tracker = tracker
        engine.lifecycle.reset_session_to_welcome = fake_reset(engine, engine_services=engine_services)  # type: ignore[assignment]

        selected = paths[:2] if partial else paths
        restore = tracker.store.restore
        edited = []

        def save_after_first_restore(snapshot, **kwargs):
            result = restore(snapshot, **kwargs)
            if result.changed and not edited:
                other = next(path for path in selected if str(path) != result.path)
                saved = tmp_path / "editor.tmp"
                saved.write_bytes(b"editor")
                saved.replace(other)
                edited.append(other)
            return result

        monkeypatch.setattr(tracker.store, "restore", create_autospec(restore, side_effect=save_after_first_restore))
        event = UserRollback(
            target_turn=0, revert_changes=True, selected_paths=list(map(str, selected)) if partial else None
        )
        await engine._on_user_rollback(event)
        assert event.result.committed and event.result.rollback.files_reverted == len(selected) - 1
        (changed,) = edited
        assert [row.path for row in event.result.rollback.restore_results if not row.ok] == [str(changed)]
        assert changed.read_bytes() == b"editor"
        assert all(path.read_bytes() == b"before" for path in selected if path != changed)
        if partial:
            assert paths[2].read_bytes() == b"after-c"

    async def test_welcome_partial_file_rollback_reports_unselected_paths(
        self, tmp_path: Path, *, engine_services
    ) -> None:
        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(tmp_path))))
        engine_services(engine).history.bind(_state_after_turns(1))
        selected = tmp_path / "selected.txt"
        selected.write_text("before-selected", encoding="utf-8")
        skipped = tmp_path / "skipped.txt"
        skipped.write_text("before-skipped", encoding="utf-8")
        tracker = MutationTracker(SnapshotStore(tmp_path / "mutation_store"))
        tracker.start_turn(1)
        self._record_modify(tracker, selected)
        self._record_modify(tracker, skipped)
        engine.session.mutation_tracker = tracker
        engine.lifecycle.reset_session_to_welcome = fake_reset(engine, engine_services=engine_services)  # type: ignore[assignment]

        selected_norm = os.path.normpath(os.path.abspath(str(selected)))
        await engine._on_user_rollback(UserRollback(target_turn=0, revert_changes=True, selected_paths=[selected_norm]))

        assert selected.read_text(encoding="utf-8") == "before-selected"
        assert skipped.read_text(encoding="utf-8") == "after-skipped"
        notice = engine_services(engine).workspace_change_tracker.take_pending_notice()
        assert notice is not None
        assert notice.startswith("Files not reverted by the rollback")
        assert '"skipped.txt"' in notice
        assert "selected.txt" not in notice
        assert engine_services(engine).workspace_change_tracker.take_pending_notice() is None

    @pytest.mark.parametrize("select_other", [False, True])
    @pytest.mark.parametrize("export_fails", [False, True])
    async def test_welcome_keeps_backup_for_unselected_stale_shell_output(
        self,
        tmp_path: Path,
        select_other: bool,
        export_fails: bool,
        monkeypatch: pytest.MonkeyPatch,
        *,
        engine_services,
    ) -> None:
        from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking

        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(tmp_path))))
        engine_services(engine).history.bind(_state_after_turns(1))
        engine.lifecycle.reset_session_to_welcome = fake_reset(engine, engine_services=engine_services)  # type: ignore[assignment]
        tracker = MutationTracker(SnapshotStore(tmp_path / "mutation_store"))
        tracker.start_turn(1)
        engine.session.mutation_tracker = tracker
        target = tmp_path / "target"
        target.write_bytes(b"original")
        ctx = await prepare_mutation_tracking(
            tracker, "bash", {"command": "printf mine > target"}, "call", True, str(tmp_path)
        )
        target.write_bytes(b"mine")
        await finalize_mutation_tracking(tracker, ctx, "call")
        target.write_bytes(b"later edit")
        paths = []
        other = tmp_path / "other"
        if select_other:
            other.write_bytes(b"other original")
            self._record_modify(tracker, other)
            paths.append(str(other))

        # The preview offered the old version for recovery only. Even if
        # the output matches again, the picker never authorized writing it.
        if select_other:
            target.write_bytes(b"mine")
        if export_fails:

            def fail_export(*args: object) -> None:
                raise OSError("Recovery directory full")

            monkeypatch.setattr(tracker.store, "preserve_swap", fail_export)

        event = UserRollback(target_turn=0, revert_changes=True, selected_paths=paths, recovery_only=(str(target),))
        await engine._on_user_rollback(event)
        if export_fails:
            assert not event.result.committed and event.result.error.code == "rollback_files_failed"
            assert tracker.get_turn_mutations(1) is not None
            assert target.read_bytes() == (b"mine" if select_other else b"later edit")
            if select_other:
                assert other.read_bytes() == b"after-other"
            return
        assert event.result.committed and event.result.error is None
        result = event.result.rollback
        assert target.read_bytes() == (b"mine" if select_other else b"later edit")
        if select_other:
            assert other.read_bytes() == b"other original"
        assert result.recovery_path
        assert any(p.read_bytes() == b"original" for p in Path(result.recovery_path).glob("[0-9]*"))

    async def test_welcome_failed_restore_reports_retained_paths(self, tmp_path: Path, *, engine_services) -> None:
        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(tmp_path))))
        engine_services(engine).history.bind(_state_after_turns(1))
        target = tmp_path / "blocked.txt"
        target.write_text("before", encoding="utf-8")
        tracker = MutationTracker(SnapshotStore(tmp_path / "mutation_store"))
        tracker.start_turn(1)
        self._record_modify(tracker, target)
        engine.session.mutation_tracker = tracker
        engine.lifecycle.reset_session_to_welcome = fake_reset(engine, engine_services=engine_services)  # type: ignore[assignment]
        # A directory at the target path makes the snapshot restore fail.
        target.unlink()
        target.mkdir()

        event = UserRollback(target_turn=0, revert_changes=True)
        await engine._on_user_rollback(event)

        notice = engine_services(engine).workspace_change_tracker.take_pending_notice()
        assert notice is not None
        assert notice.startswith("Files not reverted by the rollback")
        assert '"blocked.txt"' in notice
        assert target.is_dir()
        assert event.result.rollback.recovery_path
        folder = Path(event.result.rollback.recovery_path)
        assert [p.read_bytes() for p in folder.glob("[0-9]*")] == [b"before"]

    async def test_welcome_full_file_rollback_queues_no_partial_notice(
        self, tmp_path: Path, *, engine_services
    ) -> None:
        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(tmp_path))))
        engine_services(engine).history.bind(_state_after_turns(1))
        first = tmp_path / "first.txt"
        first.write_text("before-first", encoding="utf-8")
        second = tmp_path / "second.txt"
        second.write_text("before-second", encoding="utf-8")
        tracker = MutationTracker(SnapshotStore(tmp_path / "mutation_store"))
        tracker.start_turn(1)
        self._record_modify(tracker, first)
        self._record_modify(tracker, second)
        engine.session.mutation_tracker = tracker
        engine.lifecycle.reset_session_to_welcome = fake_reset(engine, engine_services=engine_services)  # type: ignore[assignment]

        event = UserRollback(target_turn=0, revert_changes=True)
        await engine._on_user_rollback(event)

        assert not event.result.rollback.recovery_path
        assert first.read_text(encoding="utf-8") == "before-first"
        assert second.read_text(encoding="utf-8") == "before-second"
        assert engine_services(engine).workspace_change_tracker.take_pending_notice() is None

    @pytest.mark.parametrize("chat_only_first", [False, True])
    async def test_back_to_back_partial_rollbacks_merge_retained_files(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, chat_only_first: bool, *, engine_services
    ) -> None:
        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(tmp_path))))
        store = await seed_turns(engine, 3, engine_services=engine_services)
        monkeypatch.setattr(
            engine.writer,
            "save_current_session",
            create_autospec(engine.writer.save_current_session, return_value=True),
        )
        tracker = MutationTracker(SnapshotStore(tmp_path / "mutation_store"))
        engine.session.mutation_tracker = tracker
        changes = engine_services(engine).workspace_change_tracker
        for turn in (2, 3):
            tracker.start_turn(turn)
            if turn == 3:
                tracker.mark_detection_truncated()
            for role in ("kept", "restored"):
                path = tmp_path / f"{role}{turn}.txt"
                path.write_text("before", encoding="utf-8")
                self._record_modify(tracker, path)
        restore = fake_restore_factory(engine, store, engine_services=engine_services)

        async def restore_snapshot(*args, **kwargs):
            changes.reset_for_restart()
            if chat_only_first and tracker.get_turn_mutations(3):
                # A real restore replaces the ledger with the target checkpoint.
                tracker.remove_turn(3)
            await restore(*args, **kwargs)

        engine.lifecycle.on_session_restore = restore_snapshot
        for turn in (3, 2):
            chat_only = turn == 3 and chat_only_first
            event = UserRollback(
                target_turn=turn - 1,
                revert_changes=not chat_only,
                selected_paths=None if chat_only else [str(tmp_path / f"restored{turn}.txt")],
            )
            await engine._on_user_rollback(event)
            assert event.result.error is None and event.result.rollback.reached_target
        notice = changes.take_pending_notice()
        assert notice and notice.count("kept3.txt") == notice.count("kept2.txt") == 1
        assert notice.count("could not be determined completely") == 1
        assert "restored2.txt" not in notice
        assert ("restored3.txt" in notice) is chat_only_first
        assert changes.take_pending_notice() is None

    @pytest.mark.parametrize("chat_only_first", [False, True])
    @pytest.mark.parametrize("final_content", ["due", "paid"])
    async def test_repeated_partial_rollback_rechecks_retained_file_against_earlier_target(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
        final_content: str,
        chat_only_first: bool,
        *,
        engine_services,
    ) -> None:
        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(tmp_path))))
        store = await seed_turns(engine, 3, engine_services=engine_services)
        monkeypatch.setattr(
            engine.writer,
            "save_current_session",
            create_autospec(engine.writer.save_current_session, return_value=True),
        )
        tracker = MutationTracker(SnapshotStore(tmp_path / "mutation_store"))
        engine.session.mutation_tracker = tracker
        changes = engine_services(engine).workspace_change_tracker
        receipt = tmp_path / "receipt.txt"
        receipt.write_text("due", encoding="utf-8")
        for turn, content in ((2, "mailed"), (3, final_content)):
            tracker.start_turn(turn)
            mutation = tracker.record(str(receipt), MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
            assert mutation is not None
            receipt.write_text(content, encoding="utf-8")
            tracker.record_after(mutation, settled=True)
            other = tmp_path / f"other{turn}.txt"
            other.write_text("before", encoding="utf-8")
            self._record_modify(tracker, other)
            if turn == 2:
                checkpoint = tracker.serialize()
        restore = fake_restore_factory(engine, store, engine_services=engine_services)

        async def restore_snapshot(*args, **kwargs):
            changes.reset_for_restart()
            await restore(*args, **kwargs)

        engine.lifecycle.on_session_restore = restore_snapshot
        for turn in (3, 2):
            chat_only = turn == 3 and chat_only_first
            event = UserRollback(
                target_turn=turn - 1,
                revert_changes=not chat_only,
                selected_paths=None if chat_only else [str(tmp_path / f"other{turn}.txt")],
            )
            await engine._on_user_rollback(event)
            assert event.result.error is None and event.result.rollback.reached_target
            assert receipt.read_text(encoding="utf-8") == final_content
            if turn == 3:
                if chat_only:
                    tracker.protect_checkpoint(2, checkpoint["snapshots"])
                    engine.session.mutation_tracker = MutationTracker.deserialize(checkpoint, tracker.store)
                # A restart must preserve the undelivered target, not just its rendered path.
                changes.restore(changes.serialize(), engine.session.workspace)
                assert changes.pending_rollback(str(tmp_path)).targets[str(receipt)] == SnapshotStore.content_hash(
                    b"mailed"
                )
        # The second rollback cannot write the previously retained file.
        # It may, however, already be byte-identical to the earlier target.
        assert (str(receipt), "move_poisoned") in event.result.rollback.exclusions
        notice = changes.take_pending_notice()
        assert (notice or "").count("receipt.txt") == int(final_content == "paid")
        assert (notice or "").count("other3.txt") == int(chat_only_first)
        if final_content == "due" and not chat_only_first:
            assert notice is None

    @pytest.mark.parametrize(("edit_receipt", "known_target"), [(False, True), (True, True), (True, False)])
    @pytest.mark.parametrize("revert", [False, True])
    async def test_undoing_the_turn_that_received_a_reminder_restores_it(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
        edit_receipt: bool,
        known_target: bool,
        revert: bool,
        *,
        engine_services,
    ) -> None:
        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(tmp_path))))
        store = await seed_turns(engine, 2, engine_services=engine_services)
        monkeypatch.setattr(
            engine.writer,
            "save_current_session",
            create_autospec(engine.writer.save_current_session, return_value=True),
        )
        changes = engine_services(engine).workspace_change_tracker
        receipt = tmp_path / "receipt.txt"
        receipt.write_bytes(b"paid")
        # The checkpoint remembers "due", or lacks a verified target (e.g. an
        # excluded file). A previous rollback kept "paid" in either case.
        changes.queue_safety_notice(
            "receipt.txt",
            cwd=str(tmp_path),
            retained_paths=[str(receipt)],
            retained_targets={str(receipt): SnapshotStore.content_hash(b"due")} if known_target else None,
        )
        checkpoint = changes.serialize()
        assert changes.take_pending_notice() == "receipt.txt"
        tracker = MutationTracker(SnapshotStore(tmp_path / "mutation_store"))
        engine.session.mutation_tracker = tracker
        tracker.start_turn(2)
        post = tmp_path / "post.txt"
        post.write_bytes(b"old")
        self._record_modify(tracker, receipt if edit_receipt else post)
        restore = fake_restore_factory(engine, store, engine_services=engine_services)

        async def restore_snapshot(*args, **kwargs):
            changes.restore(checkpoint, engine.session.workspace)
            await restore(*args, **kwargs)

        engine.lifecycle.on_session_restore = restore_snapshot
        event = UserRollback(target_turn=1, revert_changes=revert)
        await engine._on_user_rollback(event)
        assert event.result.error is None and event.result.rollback.reached_target
        if revert:
            assert receipt.read_bytes() == b"paid"
        notice = changes.take_pending_notice()
        assert notice and notice.count("receipt.txt") == 1
        assert ("post.txt" in notice) == (not revert and not edit_receipt)
        assert changes.take_pending_notice() is None

    @pytest.mark.parametrize(
        ("earlier", "later"),
        [
            ("none", "read"),
            ("none", "edit"),
            ("none", "restore"),
            ("edit", "restore"),
            ("edit", "edit"),
            ("failed", "edit"),
            ("failed", "restore"),
        ],
    )
    async def test_rollback_past_a_delivered_notice_rechecks_the_original_file(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, earlier: str, later: str, *, engine_services
    ) -> None:
        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(tmp_path))))
        store = await seed_turns(engine, 3, engine_services=engine_services)
        monkeypatch.setattr(
            engine.writer,
            "save_current_session",
            create_autospec(engine.writer.save_current_session, return_value=True),
        )
        tracker = MutationTracker(SnapshotStore(tmp_path / "mutation_store"))
        engine.session.mutation_tracker = tracker
        changes = engine_services(engine).workspace_change_tracker
        receipt = tmp_path / "receipt.txt"
        receipt.write_bytes(b"due")
        tracker.start_turn(2)
        post = tmp_path / "post.txt"
        post.write_bytes(b"old")
        self._record_modify(tracker, post)
        if earlier == "edit":
            self._record_modify(tracker, receipt)
        elif earlier == "failed":
            attempt = tracker.record(str(receipt), MutationOp.MODIFY, MutationSource.EDIT_FILE, "missing")
            assert attempt is not None
            tracker.settle_unexecuted(attempt)
        original = SnapshotStore.content_hash(receipt.read_bytes())
        # Retaining the third edit protects older snapshots from overwriting it.
        saved = tracker.serialize()
        tracker.start_turn(3)
        paid = tracker.record(str(receipt), MutationOp.MODIFY, MutationSource.EDIT_FILE, "paid")
        assert paid is not None
        receipt.write_bytes(b"paid")
        tracker.record_after(paid, settled=True)
        tracker.protect_checkpoint(2, saved["snapshots"])
        tracker = MutationTracker.deserialize(saved, tracker.store)
        engine.session.mutation_tracker = tracker
        changes.queue_safety_notice(
            "receipt.txt", cwd=str(tmp_path), retained_paths=[str(receipt)], retained_targets={str(receipt): original}
        )
        # Only the checkpoint *before* the replacement third turn contains
        # the notice. The live session already delivered it.
        path = store.session_dir("rb_test") / "snapshots" / "turn_3.json"
        checkpoint = json.loads(path.read_text(encoding="utf-8"))
        checkpoint["state"]["chrys_workspace_baseline"] = changes.serialize()
        path.write_text(json.dumps(checkpoint), encoding="utf-8")
        assert changes.take_pending_notice() == "receipt.txt"
        changes.restore(changes.serialize(), engine.session.workspace)
        tracker.start_turn(3)
        if later == "edit":
            self._record_modify(tracker, receipt)
        elif later == "restore":
            receipt.write_bytes(b"due")

        engine.lifecycle.on_session_restore = fake_restore_factory(engine, store, engine_services=engine_services)
        event = UserRollback(target_turn=1, revert_changes=True)
        await engine._on_user_rollback(event)
        assert event.result.error is None and event.result.rollback.reached_target
        assert not path.exists()
        assert post.read_bytes() == b"old"
        notice = changes.take_pending_notice() or ""
        assert notice.count("receipt.txt") == int(receipt.read_bytes() != b"due")
        assert "post.txt" not in notice
        assert changes.take_pending_notice() is None

    async def test_nonzero_partial_file_rollback_reports_unselected_paths(
        self, tmp_path: Path, *, engine_services
    ) -> None:
        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(tmp_path))))
        store = await seed_turns(engine, 2, engine_services=engine_services)

        selected = tmp_path / "selected.txt"
        selected.write_text("before-selected", encoding="utf-8")
        skipped = tmp_path / "skipped.txt"
        skipped.write_text("before-skipped", encoding="utf-8")
        tracker = MutationTracker(SnapshotStore(tmp_path / "mutation_store"))
        tracker.start_turn(2)
        self._record_modify(tracker, selected)
        self._record_modify(tracker, skipped)
        engine.session.mutation_tracker = tracker

        engine.lifecycle.on_session_restore = fake_restore_factory(engine, store, engine_services=engine_services)  # type: ignore[assignment]

        selected_norm = os.path.normpath(os.path.abspath(str(selected)))
        await engine._on_user_rollback(UserRollback(target_turn=1, revert_changes=True, selected_paths=[selected_norm]))

        assert selected.read_text(encoding="utf-8") == "before-selected"
        assert skipped.read_text(encoding="utf-8") == "after-skipped"
        assert engine_services(engine).workspace_change_tracker.baseline is None
        notice = engine_services(engine).workspace_change_tracker.take_pending_notice()
        assert notice is not None
        assert notice.startswith("Files not reverted by the rollback")
        assert '"skipped.txt"' in notice
        assert "selected.txt" not in notice

    async def test_welcome_revert_with_truncated_detection_warns_incomplete(
        self, tmp_path: Path, *, engine_services
    ) -> None:
        """A rolled-back turn with truncated detection and zero recorded rows still warns."""
        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(tmp_path))))
        engine_services(engine).history.bind(_state_after_turns(1))
        tracker = MutationTracker(SnapshotStore(tmp_path / "mutation_store"))
        tracker.start_turn(1)
        tracker.mark_detection_truncated()
        engine.session.mutation_tracker = tracker
        engine.lifecycle.reset_session_to_welcome = fake_reset(engine, engine_services=engine_services)  # type: ignore[assignment]

        await engine._on_user_rollback(UserRollback(target_turn=0, revert_changes=True))

        notice = engine_services(engine).workspace_change_tracker.take_pending_notice()
        assert notice is not None
        assert notice.startswith("Files not reverted by the rollback")
        assert "could not be determined completely" in notice
        assert engine_services(engine).workspace_change_tracker.take_pending_notice() is None

    async def test_nonzero_revert_with_truncated_detection_warns_incomplete(
        self, tmp_path: Path, *, engine_services
    ) -> None:
        """The incomplete-detection caveat fires even when every known candidate restored."""
        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(tmp_path))))
        store = await seed_turns(engine, 2, engine_services=engine_services)

        target = tmp_path / "restored.txt"
        target.write_text("before", encoding="utf-8")
        tracker = MutationTracker(SnapshotStore(tmp_path / "mutation_store"))
        tracker.start_turn(2)
        self._record_modify(tracker, target)
        tracker.mark_detection_truncated()
        engine.session.mutation_tracker = tracker

        engine.lifecycle.on_session_restore = fake_restore_factory(engine, store, engine_services=engine_services)  # type: ignore[assignment]

        await engine._on_user_rollback(UserRollback(target_turn=1, revert_changes=True))

        assert target.read_text(encoding="utf-8") == "before"
        notice = engine_services(engine).workspace_change_tracker.take_pending_notice()
        assert notice is not None
        assert "could not be determined completely" in notice
        assert "restored.txt" not in notice

    async def test_nonzero_revert_ignores_truncation_on_retained_turns(
        self, tmp_path: Path, *, engine_services
    ) -> None:
        """Truncated detection on a turn the rollback keeps does not trigger the caveat."""
        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(tmp_path))))
        store = await seed_turns(engine, 2, engine_services=engine_services)

        target = tmp_path / "restored.txt"
        target.write_text("before", encoding="utf-8")
        tracker = MutationTracker(SnapshotStore(tmp_path / "mutation_store"))
        tracker.start_turn(1)
        tracker.mark_detection_truncated()
        tracker.start_turn(2)
        self._record_modify(tracker, target)
        engine.session.mutation_tracker = tracker

        engine.lifecycle.on_session_restore = fake_restore_factory(engine, store, engine_services=engine_services)  # type: ignore[assignment]

        await engine._on_user_rollback(UserRollback(target_turn=1, revert_changes=True))

        assert target.read_text(encoding="utf-8") == "before"
        assert engine_services(engine).workspace_change_tracker.take_pending_notice() is None

    async def test_welcome_rollback_reports_error_when_reset_fails(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, engine_services
    ) -> None:
        engine = _make_engine(tmp_path, engine_services=engine_services)
        engine_services(engine).history.bind(_state_after_turns(2))
        tracker = _FakeMutationTracker([1, 3])
        engine.session.mutation_tracker = tracker  # type: ignore[assignment]

        results: list[RollbackResult] = []
        errors: list[Error] = []
        await _collect_events(engine.event_bus, RollbackResult, results)
        await _collect_events(engine.event_bus, Error, errors)

        async def _fake_reset(
            _session_id: str,
            *,
            write_lock_held: bool = False,
            restart_settings: object = None,
            after_delete: Any = None,
            before_restart: Any = None,
            failure_hint: Any = None,
        ) -> bool:
            _ = write_lock_held, after_delete, before_restart, failure_hint
            return False

        # Record the call itself, not what it was told: a welcome rollback passes
        # an empty target list, so inspecting that would pass whether the audit
        # ran or not.
        trajectory_rollback_calls: list[tuple[int, int]] = []

        async def _fake_trajectory_rollback(*, superseded_turns: list[Any], target_turns: list[Any]) -> None:
            trajectory_rollback_calls.append((len(superseded_turns), len(target_turns)))

        engine.lifecycle.reset_session_to_welcome = _fake_reset  # type: ignore[assignment]
        monkeypatch.setattr(engine_services(engine).trajectory_recorder, "rollback", _fake_trajectory_rollback)

        await engine._on_user_rollback(
            transition_command := UserRollback(target_turn=0, revert_changes=True, selected_paths=["src/a.py"])
        )

        assert results == []
        assert tracker.rollback_calls == []
        assert transition_command.result is not None
        assert errors == []
        assert [
            error.code
            for error in (
                [transition_command.result.error] if isinstance(transition_command.result.error, Error) else []
            )
        ] == ["rollback_reset_failed"]
        assert transition_command.result is not None
        assert errors == []
        assert ([transition_command.result.error] if isinstance(transition_command.result.error, Error) else [])[
            0
        ].message == ("Rollback to welcome could not reset the session because the session state is busy.")
        # The failed reset never commits, so the branch was never superseded.
        assert trajectory_rollback_calls == []
        assert transition_command.result is not None
        assert errors == []
        assert_display_message(
            ([transition_command.result.error] if isinstance(transition_command.result.error, Error) else [])[0],
            "rollback.reset_failed",
        )


# ===========================================================================
# _on_user_rollback — welcome reset gating and explicit turn-id reverts
# ===========================================================================


async def test_rollback_welcome_reverts_selected_paths_and_reports_changed_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, engine_services
) -> None:
    events: list[RollbackResult] = []
    bus = EventBus()
    await bus.subscribe(RollbackResult, lambda event: collect_events(events, event))
    engine = assemble_agent_engine(bus, settings=Settings(), state_store=JsonFileStateStore(tmp_path))
    engine.session.session_id = "rb_test"
    engine_services(engine).fsm.try_transition(Trigger.START)
    tracker = _FakeMutationTracker([1, 3])
    engine.session.mutation_tracker = tracker  # type: ignore[assignment]
    reset_calls: list[str] = []

    async def fake_reset(
        session_id: str,
        *,
        write_lock_held: bool = False,
        restart_settings: object = None,
        after_delete: Any = None,
        before_restart: Any = None,
        failure_hint: Any = None,
    ) -> bool:
        _ = write_lock_held, before_restart, failure_hint
        reset_calls.append(session_id)
        if after_delete is not None:
            await after_delete()
        return True

    monkeypatch.setattr(engine.lifecycle, "reset_session_to_welcome", fake_reset)

    await engine._on_user_rollback(
        UserRollback(target_turn=0, revert_changes=True, selected_paths=["src/a.py", "src/b.py"])
    )

    assert tracker.rollback_calls == [({1, 3}, {"src/a.py", "src/b.py"})]
    assert reset_calls == ["rb_test"]
    assert len(events) == 1
    assert events[0].target_turn == 0
    assert events[0].files_reverted == 1


async def test_rollback_welcome_lock_failure_does_not_revert_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, engine_services
) -> None:
    events: list[RollbackResult] = []
    errors: list[Error] = []
    bus = EventBus()
    await bus.subscribe(RollbackResult, lambda event: collect_events(events, event))
    await bus.subscribe(Error, lambda event: collect_events(errors, event))
    engine = assemble_agent_engine(bus, settings=Settings(), state_store=JsonFileStateStore(tmp_path))
    engine.session.session_id = "rb_test"
    engine_services(engine).fsm.try_transition(Trigger.START)
    tracker = _FakeMutationTracker([1, 3])
    engine.session.mutation_tracker = tracker  # type: ignore[assignment]
    lock_path = engine.session.session_write_lock_path("rb_test")
    assert lock_path is not None
    monkeypatch.setattr(engine_module, "SESSION_WRITE_LOCK_TIMEOUT_SECONDS", 0.0)

    with FileLock(lock_path):
        await engine._on_user_rollback(
            transition_command := UserRollback(target_turn=0, revert_changes=True, selected_paths=["src/a.py"])
        )

    assert tracker.rollback_calls == []
    assert events == []
    assert errors == []
    assert transition_command.result.error.code == "rollback_reset_failed"
    assert transition_command.result.error.message == (
        "Rollback to welcome could not reset the session because the session state is busy."
    )
    assert_display_message(transition_command.result.error, "rollback.reset_failed")
    assert engine.session_generation == 0
    assert engine.turns.turn_state.lease.prompt_admission_closed is False


async def test_rollback_welcome_unmaterialized_session_dir_still_reverts_files(
    tmp_path: Path, *, engine_services
) -> None:
    events: list[RollbackResult] = []
    bus = EventBus()
    await bus.subscribe(RollbackResult, lambda event: collect_events(events, event))
    store = JsonFileStateStore(tmp_path)
    engine = assemble_agent_engine(bus, settings=Settings(), state_store=store)
    engine.session.session_id = "rb_test"
    engine_services(engine).fsm.try_transition(Trigger.START)
    tracker = _FakeMutationTracker([1, 3])
    engine.session.mutation_tracker = tracker  # type: ignore[assignment]

    session_dir = store.session_dir("rb_test")
    assert not session_dir.exists()

    await engine._on_user_rollback(UserRollback(target_turn=0, revert_changes=True, selected_paths=["src/a.py"]))

    assert tracker.rollback_calls == [({1, 3}, {"src/a.py"})]
    assert len(events) == 1
    assert events[0].files_reverted == 1
    assert not session_dir.exists()


async def test_rollback_reverts_explicit_turn_ids_above_target(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, engine_services
) -> None:
    bus = EventBus()
    engine = assemble_agent_engine(bus, settings=Settings(), state_store=JsonFileStateStore(tmp_path))
    engine.session.session_id = "rb_test"
    engine_services(engine).fsm.try_transition(Trigger.START)
    tracker = _FakeMutationTracker([1, 3, 2])
    engine.session.mutation_tracker = tracker  # type: ignore[assignment]

    session_dir = tmp_path / "rb_test"
    snap_dir = session_dir / "snapshots"
    snap_dir.mkdir(parents=True)
    (session_dir / "session.json").write_text("{}", encoding="utf-8")
    _write_session_json(snap_dir / "turn_3.json")

    restore_calls: list[tuple[str, bool]] = []

    async def fake_restore(event, *, for_rollback: bool = False) -> None:
        restore_calls.append((event.session_id, event.apply_saved_model))

    monkeypatch.setattr(engine.lifecycle, "on_session_restore", fake_restore)

    await engine._on_user_rollback(UserRollback(target_turn=2, revert_changes=True))

    assert tracker.rollback_calls == [({3}, None)]
    assert restore_calls == [("rb_test", False)]


@pytest.mark.parametrize("target_turn", [0, 1])
@pytest.mark.parametrize("backup_failure", ["missing", "read_eio", "truncated"])
@pytest.mark.parametrize("move", [False, True])
@pytest.mark.parametrize("selection", ["conversation", "empty", "all"])
async def test_missing_backups_refuse_before_commit_and_keep_later_turn_recoverable(
    tmp_path: Path,
    target_turn: int,
    monkeypatch: pytest.MonkeyPatch,
    backup_failure: str,
    move: bool,
    selection: str,
    *,
    engine_services,
) -> None:
    engine = _make_engine(tmp_path, engine_services=engine_services)
    store = await seed_turns(engine, 3, engine_services=engine_services)
    engine.lifecycle.on_session_restore = fake_restore_factory(engine, store, engine_services=engine_services)
    # The fake only rebinds history, so no live backend exists for the
    # post-restore save of the retained-file notice.
    save = create_autospec(engine.writer.save_current_session, return_value=True)
    monkeypatch.setattr(engine.writer, "save_current_session", save)
    snapshots = SnapshotStore(tmp_path / "mutation_store")
    tracker = MutationTracker(snapshots)
    a = tmp_path / "a.txt"
    b = tmp_path / "b.txt"
    a.write_text("A0", encoding="utf-8")
    b.write_text("B0", encoding="utf-8")
    tracker.start_turn(2)
    destination = tmp_path / "moved.txt" if move else a
    first = tracker.record(
        str(destination),
        MutationOp.MOVE if move else MutationOp.MODIFY,
        MutationSource.EDIT_FILE,
        "first",
        old_path=str(a) if move else None,
    )
    assert first is not None
    if not move:
        assert first.before_hash is not None
    if move:
        a.rename(destination)
    destination.write_text("A1", encoding="utf-8")
    tracker.record_after(first)
    # Damage the older backup while preserving the original ledger.
    if backup_failure == "missing":
        for blob in snapshots.mutations_dir.iterdir():
            blob.unlink()
    elif backup_failure == "truncated":
        blob = snapshots.mutations_dir / snapshots.content_hash(b"A0")
        assert blob.read_bytes() == b"A0"
        blob.write_bytes(b"A")
    else:
        from tests.support.mutation_blobs import fail_blob_reads

        fail_blob_reads(monkeypatch, set(snapshots.mutations_dir.iterdir()))
    tracker.start_turn(3)
    newer = tracker.record(str(b), MutationOp.MODIFY, MutationSource.EDIT_FILE, "newer")
    assert newer is not None and newer.before_hash is not None
    b.write_text("B1", encoding="utf-8")
    tracker.record_after(newer)
    engine.session.mutation_tracker = tracker
    session_file = store.session_dir("rb_test") / "session.json"
    original = session_file.read_bytes()
    ledger_before = tracker.serialize()
    history = list(engine_services(engine).history.state["messages"])
    warnings: list[Warning] = []
    results: list[RollbackResult] = []
    await _collect_events(engine.event_bus, Warning, warnings)
    await _collect_events(engine.event_bus, RollbackResult, results)

    transition_command = UserRollback(
        target_turn=target_turn,
        revert_changes=selection != "conversation",
        selected_paths=[] if selection == "empty" else None,
    )
    await engine._on_user_rollback(transition_command)

    assert transition_command.result is not None
    if selection == "conversation":
        # The discarded ledger is gone. Persist the reminder even on a nonzero restart.
        save.assert_awaited_once()
        notice = engine_services(engine).workspace_change_tracker.take_pending_notice()
        assert notice and "b.txt" in notice and destination.name in notice
        assert transition_command.result.error is None
        assert engine.session.turn_number == target_turn
        assert destination.read_text(encoding="utf-8") == "A1"
        assert b.read_text(encoding="utf-8") == "B1"
        return

    assert results == []
    assert tracker.serialize() == ledger_before
    assert destination.read_text(encoding="utf-8") == "A1"
    if move:
        assert not a.exists()
    assert warnings == []
    assert transition_command.result is not None
    assert isinstance(transition_command.result.error, Warning)
    assert transition_command.result.error.code == "rollback_backup_removed"
    assert b.read_text(encoding="utf-8") == "B1"
    assert (snapshots.mutations_dir / newer.before_hash).is_file()
    assert session_file.read_bytes() == original
    assert engine_services(engine).history.state["messages"] == history
    assert engine.session.turn_number == 3
    assert {t.turn_id for t in tracker.get_all_turns()} == {2, 3}
    assert (store.session_dir("rb_test") / "snapshots" / "turn_2.json").is_file()

    await engine._on_user_rollback(UserRollback(target_turn=2, revert_changes=True))

    assert b.read_text(encoding="utf-8") == "B0"
    assert len(results) == 1


@pytest.fixture
async def replaced_workspace(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine):
    from chrys.foundation.config.process_env import freeze_process_env
    from chrys.foundation.config.settings_store import load_settings
    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.foundation.models.session_surface import SessionSurface
    from tests.support.rollback_spec import PROFILE, SpecClient, answer, ask
    from tests.support.workspace_engine import mock_workspace_runtime

    root = tmp_path / "project"
    root.mkdir()
    user = user_settings_path()
    user.parent.mkdir(parents=True, exist_ok=True)
    freeze_process_env()
    with monkeypatch.context() as startup:
        _, agents, models = mock_workspace_runtime(startup, SpecClient([answer("ok")]))
        engine = agent_engine(
            EventBus(),
            loaded_settings=load_settings(workdir=root),
            agent_registry=agents,
            model_registry=models,
            state_store=JsonFileStateStore(tmp_path / "sessions"),
            surface=SessionSurface.TUI,
        )
        await engine.start(PROFILE, workspace=Workspace.from_cwd(str(root)))
        await ask(engine, "one")

    root.rename(tmp_path / "previous")
    root.mkdir()
    engine.session.mutation_tracker.start_turn(1)
    return engine, root, user


@pytest.mark.parametrize("layer", ["project", "user"])
@pytest.mark.parametrize("fail_write", [False, True])
async def test_welcome_reset_uses_restored_settings(
    replaced_workspace, monkeypatch: pytest.MonkeyPatch, layer: str, fail_write: bool
) -> None:
    from tests.support.event_capture import capture_event_sequence
    from tests.support.symlinks import symlink_or_skip

    engine, root, user = replaced_workspace
    if layer == "project":
        user.write_bytes(b"workdir: {config_enabled: true}\n")
        path = root / ".chrys" / "settings.yaml"
        path.parent.mkdir()
        old, new = b"llm.retry.max_transient: 1\n", b"llm.retry.max_transient: 3\n"
    else:
        path = root / "preferences.yaml"
        symlink_or_skip(user, path)
        old, new = b"workdir: {hooks_enabled: true}\nunknown_key: true\n", b"workdir: {hooks_enabled: false}\n"
    path.write_bytes(old)
    tracker = engine.session.mutation_tracker
    change = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
    assert change is not None
    path.write_bytes(new)
    tracker.record_after(change)
    if fail_write:
        write = Path.write_bytes

        def fail_settings_write(target, content):
            if target == path:
                raise PermissionError("read-only settings")
            return write(target, content)

        monkeypatch.setattr(Path, "write_bytes", fail_settings_write)

    event = UserRollback(target_turn=0, revert_changes=True, selected_paths=[str(path)])
    async with capture_event_sequence(engine.event_bus, Warning) as warnings:
        await engine.event_bus.publish(event, raise_handler_errors=True)
    assert event.result.committed and event.result.error is None
    (restored,) = event.result.rollback.restore_results
    assert restored.ok is not fail_write
    assert path.read_bytes() == (new if fail_write else old)
    if layer == "project":
        assert engine.settings.max_transient_retries == (3 if fail_write else 1)
    else:
        assert engine.settings.workdir_hooks_enabled is not fail_write
        assert [w.code for w in warnings if w.code == "setting_unknown_keys"] == (
            [] if fail_write else ["setting_unknown_keys"]
        )


@pytest.mark.parametrize("change", ["parent_link", "file_link", "oversize", "hardlink", "delete", "replace_user_link"])
async def test_welcome_reset_loads_actual_project_settings(replaced_workspace, change: str) -> None:
    from chrys.foundation.config.settings_store import load_settings
    from chrys.foundation.config.yaml_store import UNTRUSTED_DOC_MAX_BYTES
    from tests.support.symlinks import symlink_or_skip

    engine, root, user = replaced_workspace
    user.write_bytes(b"workdir: {config_enabled: true}\n")
    path = root / ".chrys" / "settings.yaml"
    other = root / "shared"
    other.mkdir()
    source = other / "settings.yaml"
    source.write_bytes(b"llm.retry.max_transient: 1\n")
    if change == "parent_link":
        symlink_or_skip(path.parent, other, target_is_directory=True)
        target = source
    else:
        path.parent.mkdir()
        target = path
        if change == "file_link":
            symlink_or_skip(path, source)
        elif change == "oversize":
            path.write_bytes(source.read_bytes() + b"#" * UNTRUSTED_DOC_MAX_BYTES)
        elif change == "hardlink":
            path.hardlink_to(source)
            target = source
        elif change == "replace_user_link":
            path.write_bytes(source.read_bytes())

    tracker = engine.session.mutation_tracker
    op = MutationOp.CREATE if change == "delete" else MutationOp.MODIFY
    mutation = tracker.record(str(target), op, MutationSource.EDIT_FILE, "edit")
    assert mutation is not None
    if change == "replace_user_link":
        target.unlink()
        symlink_or_skip(target, user)
    else:
        if change == "file_link":
            target.unlink()
        target.write_bytes(b"llm.retry.max_transient: 3\n")
    tracker.record_after(mutation)

    event = UserRollback(target_turn=0, revert_changes=True, selected_paths=[str(target)])
    await engine.event_bus.publish(event, raise_handler_errors=True)
    assert event.result.committed and event.result.error is None
    (restored,) = event.result.rollback.restore_results
    assert restored.ok
    expected = load_settings(workdir=root).settings.max_transient_retries
    assert engine.settings.max_transient_retries == expected
    if change == "hardlink":
        # Only the separately selected source is restored. Reload settings
        # through the untouched project name, which keeps the edited bytes.
        assert source.read_bytes() == b"llm.retry.max_transient: 1\n"
        assert path.read_bytes() == b"llm.retry.max_transient: 3\n"
        assert not source.samefile(path)
        assert expected == 3
    else:
        assert expected == (1 if change == "replace_user_link" else None)


async def test_welcome_reset_refreshes_user_settings_recovery(replaced_workspace) -> None:
    from chrys.foundation.config.process_settings import install_process_settings
    from chrys.foundation.config.settings_store import load_settings
    from tests.support.symlinks import symlink_or_skip

    engine, root, user = replaced_workspace
    path = root / "preferences.yaml"
    path.write_bytes(b"workdir: {hooks_enabled: false}\n")
    symlink_or_skip(user, path)
    tracker = engine.session.mutation_tracker
    change = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
    assert change is not None
    path.write_bytes(b"workdir: {hooks_enabled: true}\n")
    tracker.record_after(change)
    loaded = load_settings()
    assert loaded.settings.workdir_hooks_enabled
    install_process_settings(loaded)

    event = UserRollback(target_turn=0, revert_changes=True, selected_paths=[str(path)])
    await engine.event_bus.publish(event, raise_handler_errors=True)
    assert event.result.committed and event.result.error is None
    assert not engine.settings.workdir_hooks_enabled
    path.write_bytes(b"broken: [")
    recovered = load_settings()
    assert recovered.document_error is not None
    assert not recovered.settings.workdir_hooks_enabled


@pytest.mark.parametrize("restore", [True, False])
async def test_welcome_reset_reports_only_restored_dormant_sources(replaced_workspace, restore: bool) -> None:
    from tests.support.event_capture import capture_event_sequence

    engine, root, user = replaced_workspace
    user.write_bytes(b"workdir: {hooks_enabled: false, skills_enabled: false}\n")
    tracker = engine.session.mutation_tracker
    paths = [root / ".chrys/hooks/hooks.yaml", root / ".agents/skills/review/SKILL.md"]
    for path in paths:
        path.parent.mkdir(parents=True)
        if restore:
            path.write_bytes(b"test")
        change = tracker.record(
            str(path), MutationOp.DELETE if restore else MutationOp.CREATE, MutationSource.EDIT_FILE, "edit"
        )
        assert change is not None
        if restore:
            path.unlink()
        else:
            path.write_bytes(b"test")
        tracker.record_after(change)

    event = UserRollback(target_turn=0, revert_changes=True, selected_paths=[str(path) for path in paths])
    async with capture_event_sequence(engine.event_bus, Warning) as warnings:
        await engine.event_bus.publish(event, raise_handler_errors=True)
    assert event.result.committed and event.result.error is None
    assert all(path.exists() is restore for path in paths)
    assert [w.code for w in warnings if w.code.endswith("_dormant")] == (
        ["workdir_hooks_dormant", "workdir_skills_dormant"] if restore else []
    )


@pytest.mark.parametrize("restore", ["retarget", "recreate_target", "remove", "same_directory", "case_alias"])
async def test_welcome_rollback_keeps_primary_directory(replaced_workspace, restore: str) -> None:
    from chrys.foundation.events.types import WorkspaceChange
    from chrys.foundation.i18n import Localizer
    from tests.support.symlinks import symlink_or_skip

    engine, root, user = replaced_workspace
    user.write_bytes(b"workdir: {config_enabled: true}\n")
    a, b, link = root / "a", root / "b", root / "work"
    for path, retries in ((a, 1), (b, 3)):
        (path / ".chrys").mkdir(parents=True)
        (path / ".chrys/settings.yaml").write_text(f"llm.retry.max_transient: {retries}\n", encoding="utf-8")
    if restore == "case_alias":
        from chrys.service.plugins.scope import probe_directory_entity

        alias = root / "B"
        if not alias.exists() or probe_directory_entity(alias) == probe_directory_entity(b):
            pytest.skip("requires distinct resolved spellings of the same directory")
        assert alias.samefile(b)
        symlink_or_skip(link, alias, target_is_directory=True)
    elif restore != "remove":
        symlink_or_skip(link, Path("b") if restore == "same_directory" else a, target_is_directory=True)
    tracker = engine.session.mutation_tracker
    op = MutationOp.CREATE if restore == "remove" else MutationOp.MODIFY
    change = tracker.record(str(link), op, MutationSource.EDIT_FILE, "edit")
    assert change is not None
    link.unlink(missing_ok=True)
    symlink_or_skip(link, b, target_is_directory=True)
    original_target = os.readlink(link)
    tracker.record_after(change)
    selected = [str(link)]
    if restore == "recreate_target":
        settings = a / ".chrys/settings.yaml"
        deletion = tracker.record(str(settings), MutationOp.DELETE, MutationSource.EDIT_FILE, "delete")
        assert deletion is not None
        settings.unlink()
        tracker.record_after(deletion)
        settings.parent.rmdir()
        a.rmdir()
        selected.append(str(settings))

    chdir = WorkspaceChange(primary_cwd=str(link))
    await engine.event_bus.publish(chdir, raise_handler_errors=True)
    assert chdir.result.error is None
    assert engine.workspace.primary_cwd == str(link)
    assert engine.settings.max_transient_retries == 3
    saved = engine.session.session_dir / "session.json"
    before = saved.read_bytes()
    runtime = engine.current.loaded

    event = UserRollback(target_turn=0, revert_changes=True, selected_paths=selected)
    await engine.event_bus.publish(event, raise_handler_errors=True)
    if restore != "same_directory":
        assert not event.result.committed and event.result.error
        assert event.result.error.display_message is not None
        display = Localizer("zh-Hans").render(event.result.error.display_message)
        assert str(link) in display and "取消勾选相关链接" in display
        assert os.readlink(link) == original_target
        assert saved.read_bytes() == before
        assert engine.current.loaded is runtime
        assert link.samefile(b)
        event = UserRollback(target_turn=0, revert_changes=True, selected_paths=[])
        await engine.event_bus.publish(event, raise_handler_errors=True)
    assert event.result.committed and not event.result.error
    assert engine.session.turn_number == 0
    assert link.samefile(b)
    assert engine.settings.max_transient_retries == 3

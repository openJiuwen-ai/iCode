# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""User edits observed when a shell command reads the output of a file tool."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import (
    MutationOp,
    MutationSource,
)

if TYPE_CHECKING:
    from pathlib import Path


class TestShellInputTracking:
    @pytest.mark.parametrize("command", ["cp a b", "head -c 2 a >b"])
    @pytest.mark.parametrize("mode", ["unchanged", "edited", "checkpoint"])
    async def test_shell_input_after_file_tool_write(self, tmp_path: Path, command: str, mode: str) -> None:
        from pathlib import Path

        from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking

        root = tmp_path / "work"
        root.mkdir()
        source, output = root / "a", root / "b"
        source.write_bytes(b"original")
        output.write_bytes(b"previous")
        tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
        tracker.start_turn(1)
        edit = tracker.record(str(source), MutationOp.MODIFY, MutationSource.WRITE_FILE, "write")
        assert edit is not None
        source.write_bytes(b"agent")
        tracker.record_after(edit, settled=True)
        checkpoint = tracker.serialize()
        if mode != "unchanged":
            source.write_bytes(b"user draft")

        for turn, step in enumerate((command, "rm b"), 2):
            tracker.start_turn(turn)
            ctx = await prepare_mutation_tracking(tracker, "bash", {"command": step}, step, True, str(root))
            if turn == 2:
                data = source.read_bytes()
                output.write_bytes(data if command.startswith("cp") else data[:2])
            else:
                output.unlink()
            await finalize_mutation_tracking(tracker, ctx, step)
            tracker.cleanup_unused_snapshots()
            tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)

        recovery: list[str] = []
        if mode == "checkpoint":
            guards = tracker.protect_checkpoint(1, checkpoint["snapshots"])
            results = tracker.rollback_turns({2, 3}, recovery_paths=recovery)
            for key in guards.released_keys(results):
                checkpoint["snapshots"][key].pop("from_before_unbacked_move")
            tracker = MutationTracker.deserialize(checkpoint, tracker.store)
            tracker.rollback_turns({1}, recovery_paths=recovery)
        else:
            tracker.rollback_turns({1, 2, 3}, recovery_paths=recovery)

        assert output.read_bytes() == b"previous"
        assert source.read_bytes() == (b"original" if mode == "unchanged" else b"user draft")
        if mode != "unchanged":
            assert any(p.read_bytes() == b"original" for folder in recovery for p in Path(folder).glob("[0-9]*"))

    @pytest.mark.parametrize("case", ["alias", "distinct", "copy-link", "follow-link"])
    async def test_shell_input_identity_after_file_tool_write(self, tmp_path: Path, case: str) -> None:
        from pathlib import Path

        from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking
        from tests.support.symlinks import symlink_or_skip

        root = tmp_path / "work"
        root.mkdir()
        source = root / {"alias": "Σ", "distinct": "straße"}.get(case, "a")
        source.write_bytes(b"original")
        tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
        tracker.start_turn(1)
        edit = tracker.record(str(source), MutationOp.MODIFY, MutationSource.WRITE_FILE, "write")
        assert edit is not None
        source.write_bytes(b"agent")
        tracker.record_after(edit, settled=True)
        operand = source
        if case == "alias":
            operand = root / "ς"
            if not operand.exists() or not operand.samefile(source):
                pytest.skip("requires a case-insensitive directory")
            source.write_bytes(b"user")
        elif case == "distinct":
            operand = root / "strasse"
            if operand.exists():
                pytest.skip("requires two distinct entries with equal Unicode case folds")
            operand.write_bytes(b"user")
        elif case == "copy-link":
            source.unlink()
            symlink_or_skip(source, Path("agent"))
        else:
            source.write_bytes(b"user")
            operand = root / "via"
            symlink_or_skip(operand, source)

        tracker.start_turn(2)
        command = f"cp -P {operand.name} b" if case == "copy-link" else f"cp {operand.name} b"
        ctx = await prepare_mutation_tracking(tracker, "bash", {"command": command}, "copy", True, str(root))
        output = root / "b"
        if case == "copy-link":
            symlink_or_skip(output, Path("agent"))
        else:
            output.write_bytes(operand.read_bytes())
        await finalize_mutation_tracking(tracker, ctx, "copy")
        tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
        tracker.rollback_turns({1, 2}, only_paths={str(source)})
        if case == "copy-link":
            assert source.readlink() == output.readlink() == Path("agent")
        else:
            assert source.read_bytes() == (b"original" if case == "distinct" else b"user")
            assert output.read_bytes() == b"user"

    @pytest.mark.parametrize(
        "step",
        [
            "head -c 1 a >b && head -c 1 c >d && rm b d",
            "cat a | head >b && head -c 1 c | cat >d && rm b d",
            "cat a* | head >b && cat <c | head >d && rm b d",
            "cp a b && cp c d && rm b d",
            "cp a* b && cp -p c* d && rm b d",
            "cat <a >b && head -c 1 0< c >d && rm b d",
            "cat a* >b && head -c 1 c* >d && rm b d",
            "ln -sf a via && cat via >b && head -c 1 c >d && rm b d via",
            "ln -s a via && cp via b && ln -s c via2 && cp -L via2 d && rm via via2 b d",
            "ln -s a tmp && ln -s tmp via && cat via >b && cp c d && rm tmp via b d",
            "ln -s . via && cp via/a b && cat via/c >d && rm via b d",
            "ln -s . via && cp -P via/a b && cp -P via/c d && rm via b d",
            "ln -s . tmp && ln -s tmp via && cat via/a >b && cp via/c d && rm tmp via b d",
            "ln -s a via && cp -P via b && cp c d && rm via b d",
        ],
    )
    async def test_shell_inputs_survive_transient_outputs(self, tmp_path: Path, step: str) -> None:
        from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking

        root = tmp_path / "work"
        root.mkdir()
        tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
        tracker.start_turn(1)
        for name in ("a", "c"):
            path = root / name
            edit = tracker.record(str(path), MutationOp.CREATE, MutationSource.WRITE_FILE, name)
            assert edit is not None
            path.write_bytes(b"agent")
            tracker.record_after(edit, settled=True)
            path.write_bytes(b"user draft")
        tracker.start_turn(2)
        ctx = await prepare_mutation_tracking(tracker, "bash", {"command": step}, "read", True, str(root))
        # Both temporary outputs have already disappeared at tool return.
        await finalize_mutation_tracking(tracker, ctx, "read")
        tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
        tracker.rollback_turns({1, 2})
        assert (root / "c").read_bytes() == b"user draft"
        # cp -P copied the link text and never read the user's draft.
        if "cp -P via b" in step:
            assert not (root / "a").exists()
        else:
            assert (root / "a").read_bytes() == b"user draft"

    @pytest.mark.parametrize(
        ("step", "reads_children"),
        [
            ("cp */sub/a out", True),
            ("ln -s dir/sub via && cp via/* out", True),
            ("ln -s dir via && cp v*/sub/a out", True),
            ("ln -s dir via && cat v*/sub/a >out", True),
            ("ln -s dir .via && cat v*/sub/a >out", False),
            ("cat via/sub/* >out", True),
            ("ln -s dir via && cp -R via/* out", True),
            ("ln -s dir via && cp -RL v* out", True),
            ("ln -s dir via && cp -R v* out", False),
            ("ln -s dir/sub tmp && ln -s tmp via && cat via/* >out", True),
            ("ln -s dir/sub/a via && cp -L via out && rm out && cp -P via out", True),
            ("ln -s dir/sub via && cat via/* >out", True),
            ("ln -s dir/sub via && cp -P via/a* out", True),
            ("ln -s dir/sub/a via && cp v* out", True),
            ("ln -s dir/sub/a via && cp -P v* out", False),
            ("ln -s dir/sub/a via && cat v* >out", True),
            ("ln -s dir/sub via && cp via/b* out", False),
            ("cp -PL alias out", True),
            ("cp -LP alias out", False),
            ("cp -d alias out", False),
            ("cp -RLd links out", False),
            ("cp -dL alias out", True),
            ("cp -P alias out", False),
            ("cp d*/sub/a* out", True),
            ("cat */sub/a >out", True),
            ("cat via*/sub/a >out", True),
            ("cat '*/sub/a' >out", False),
            ("cat d*/sub/a* | head >out", True),
            ("cp -RL alias out", True),
            ("cp -RH ali* out", True),
            ("cp -R alias out", False),
            ("cp -RL links out", True),
            ("cp -RH links out", False),
            ("cp -RL tree out", True),
            ("cp -R tree out", False),
            ("cp -r dir out", True),
            ("cp -R dir/. out", True),
            ("cp -a di* out", True),
            ("cp -r d*/sub out", True),
            ("cp -r d*/s* out", True),
            ("cp -r */sub out", True),
            ("cp -r via*/sub out", True),
            ("cp -RL via* out", True),
            ("cp -R via*/. out", True),
            ("cp -R via* out", False),
            ("cp -P dir out", False),
            ("ln -s dir via && cp -R via/. out", True),
            ("ln -s dir via && cp -RL via out", True),
            ("ln -s dir via && cp -R via out", False),
            ("cp -R -L via out", True),
            ("cp -RH via out", True),
            ("cp -R via out", False),
            ("cp -P via out", False),
            ("cp -RLP via out", False),
        ],
    )
    async def test_transient_directory_copy_observes_only_tracked_children(
        self, tmp_path: Path, step: str, reads_children: bool, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking
        from chrys.service.mutations.store import FileProbe

        root = tmp_path / "work"
        tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
        tracker.start_turn(1)
        inside = root / "dir/sub/a"
        other = root / ".other/sub/a"
        for path in (inside, other):
            path.parent.mkdir(parents=True)
            edit = tracker.record(str(path), MutationOp.CREATE, MutationSource.WRITE_FILE, "write")
            assert edit is not None
            path.write_bytes(b"agent")
            tracker.record_after(edit, settled=True)
            path.write_bytes(b"draft")
        if "via" in step and not step.startswith("ln"):
            from tests.support.symlinks import symlink_or_skip

            symlink_or_skip(root / "via", root / "dir", target_is_directory=True)
        if any(word in step for word in ("ali", "links", "tree")):
            from tests.support.symlinks import symlink_or_skip

            (root / "links").mkdir()
            (root / "tree").mkdir()
            symlink_or_skip(root / "alias", inside)
            symlink_or_skip(root / "links/a", inside)
            symlink_or_skip(root / "tree/via", inside.parent, target_is_directory=True)
        private = root / "dir/sub/private"
        private.write_bytes(b"unrelated")
        visited: set[str] = set()
        probe = tracker.store.probe

        def record(path: str) -> FileProbe:
            visited.add(path)
            return probe(path)

        monkeypatch.setattr(tracker.store, "probe", record)
        tracker.start_turn(2)
        command = step if step == "cp -P alias out" else step + " && rm -rf out"
        ctx = await prepare_mutation_tracking(tracker, "bash", {"command": command}, "copy", True, str(root))
        await finalize_mutation_tracking(tracker, ctx, "copy")
        assert str(private) not in visited and str(other) not in visited
        tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
        tracker.rollback_turns({1, 2})
        if reads_children:
            assert inside.read_bytes() == b"draft"
        else:
            assert str(inside) not in visited
            assert not inside.exists()
        assert not other.exists()

    def test_input_hints_respect_quoted_globs_and_redirects(self, tmp_path: Path) -> None:
        from chrys.service.mutations.detector import ShellEvidence, ShellMutationDetector

        evidence = ShellEvidence()
        ShellMutationDetector.inspect_command(
            "cat 'a*' '<b' c* <d >out && cat <<EOF >other", str(tmp_path), shell="bash", evidence=evidence
        )
        assert evidence.filter_globs == {str(tmp_path / "c*")}
        # Quoted tokens are literal file operands, not globs or redirects.
        assert evidence.input_paths == {str(tmp_path / name) for name in ("a*", "<b", "d")}
        assert not evidence.removal_globs

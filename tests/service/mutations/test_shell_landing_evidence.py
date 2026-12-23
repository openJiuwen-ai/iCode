# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Verify rollback decisions against the contents left at shell destinations."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
from collections.abc import Callable
from pathlib import Path

import pytest

from chrys.foundation.models.mutation_scope import WorkflowRunScope
from chrys.foundation.platform import get_platform
from chrys.service.mutations import pipeline
from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking
from chrys.service.mutations.scanner import WorkspaceScanner
from chrys.service.mutations.store import SnapshotPolicy, SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import MutationOp, MutationSource, RollbackExclusionReason
from tests.service.mutations.shell_capture import run_and_reopen as _run_and_reopen
from tests.service.mutations.shell_capture import run_git as _git
from tests.support.symlinks import symlink_or_skip


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory link")
@pytest.mark.parametrize(
    "command", ["echo changed > current/item", "mv current/item copy", "mv current/item tmp && mv tmp copy"]
)
@pytest.mark.parametrize("stale", [False, True])
async def test_rollback_never_follows_replaced_parent(tmp_path: Path, command: str, stale: bool) -> None:
    root = tmp_path / "work"
    current = root / "current"
    current.mkdir(parents=True)
    (root / "release").mkdir()
    target = root / "release/item"
    target.write_bytes(b"unrelated")
    (current / "item").write_bytes(b"original")
    tracker = await _run_and_reopen(root, command + " && echo created > current/new && touch note")
    preview = tracker.get_rollback_plan()
    current.rename(root / "previous")
    symlink_or_skip(current, Path("release"), target_is_directory=True)
    (root / "release/new").write_bytes(b"untouched")
    plan = preview if stale else tracker.get_rollback_plan()
    if not stale:
        assert dict(plan.exclusions)[str(current / "item")] is RollbackExclusionReason.UNRESTORABLE
    recovery = []
    results = tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
    if not stale and not command.startswith("mv"):
        assert any((Path(folder) / "0").read_bytes() == b"original" for folder in recovery)
    if stale:
        assert any(r.path == str(current / "item") and not r.ok for r in results)
    assert target.read_bytes() == b"unrelated"
    assert (root / "release/new").read_bytes() == b"untouched"
    assert not (root / "note").exists()
    if command.startswith("mv"):
        assert (root / "copy").read_bytes() == b"original"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX permissions")
async def test_read_only_swap_member_prevents_partial_restore(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    a, b = root / "a", root / "b"
    a.write_bytes(b"A")
    b.write_bytes(b"B")
    tracker = await _run_and_reopen(root, "mv a tmp && mv b a && mv tmp b && touch note")
    b.chmod(0o444)
    try:
        if os.access(b, os.W_OK):
            pytest.skip("read-only mode is not enforced")
        tracker.rollback_turns({1})
        assert (a.read_bytes(), b.read_bytes()) == (b"B", b"A")
        assert not (root / "note").exists()
    finally:
        b.chmod(0o644)


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(
    "steps",
    ["mv file stage/sub", "mv stage/sub dest && mv file dest", "cp file stage/sub", "printf x > stage/sub/file"],
)
async def test_relocated_container_preserves_displaced_child(tmp_path: Path, steps: str) -> None:
    root = tmp_path / "env"
    old = root / "src/sub/file"
    old.parent.mkdir(parents=True)
    old.write_bytes(b"displaced")
    incoming = root / "file"
    incoming.write_bytes(b"incoming")
    tracker = await _run_and_reopen(root, f"mv src stage && {steps}")
    tracker.rollback_turns({1})
    assert old.read_bytes() == b"displaced"
    assert incoming.read_bytes() == b"incoming"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory link")
@pytest.mark.parametrize("suffix", ["", " && touch saved", " && chmod 644 saved"])
@pytest.mark.parametrize("dirty", [False, True])
async def test_git_move_over_earlier_edit_preserves_only_copy(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], suffix: str, dirty: bool
) -> None:
    root = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    source = root / "current/config"
    source.parent.mkdir()
    (root / "release").mkdir()
    source.write_bytes(b"committed")
    (root / "saved").write_bytes(b"old")
    (root / "switch").write_bytes(b"mv current/config saved && mv current previous && ln -s release current\n")
    await asyncio.to_thread(_git, root, "add", ".")
    await asyncio.to_thread(_git, root, "commit", "-m", "baseline")
    if dirty:
        source.write_bytes(b"draft")
    tracker = await _run_and_reopen(root, ("echo temporary > saved", "sh switch" + suffix))
    tracker.rollback_turns({1})
    assert (root / "saved").read_bytes() == (b"draft" if dirty else b"committed")
    assert not (root / "release/config").exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX script and redirection")
@pytest.mark.parametrize("transfer", ["mv src out", "cp src out && rm src"])
@pytest.mark.parametrize(
    "command", ["sh switch > out", "touch out && sh switch", "(sh switch) > out", 'echo "$(sh switch)" >> out']
)
@pytest.mark.parametrize("existing", [False, True])
async def test_unobserved_transfer_into_output_survives_rollback(
    tmp_path: Path, transfer: str, command: str, existing: bool
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "src").write_bytes(b"unique")
    (root / "switch").write_bytes(transfer.encode())
    out = root / "out"
    if existing:
        out.write_bytes(b"prior")
    tracker = await _run_and_reopen(root, command + " && echo independent > note")
    assert tracker.get_turn_mutations(1).detection_truncated
    plan = tracker.get_rollback_plan()
    assert dict(plan.exclusions)[str(out)] is RollbackExclusionReason.UNVERIFIED_CONTENT
    assert dict(plan.exclusions)[str(root / "note")] is RollbackExclusionReason.UNVERIFIED_CONTENT
    recovery = []
    tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
    assert out.read_bytes().startswith(b"unique")
    assert (root / "note").read_bytes() == b"independent\n"
    if existing:
        (directory,) = recovery
        assert (Path(directory) / "0").read_bytes() == b"prior"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX redirection")
@pytest.mark.parametrize(
    "command",
    [
        "printf ordinary > out",
        "(echo ordinary && printf extra) > out",
        "cat <<'END' >out\nprint('hello')\nEND",
        "echo new > out && wc -c out",
        "echo new > out && [ -f out ]",
        "echo new > out && cmp out out",
        "echo new > out && file out",
        "sh -c 'printf ordinary' > out",
        "sh -c 'printf ordinary > out'",
        "sh -c 'printf ordinary >> out'",
        "sh -c 'printf ordinary > out' && mv out renamed",
        "echo changed > out && rm out",
    ],
)
async def test_independent_output_is_still_reversible(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    out = root / "out"
    out.write_bytes(b"old")
    tracker = await _run_and_reopen(root, command)
    fail_closed = command in {"(echo ordinary && printf extra) > out", "echo new > out && [ -f out ]"}
    if fail_closed:
        generated = out.read_bytes()
        assert generated != b"old"
        turn = tracker.get_turn_mutations(1)
        assert turn is not None and turn.detection_truncated
        plan = tracker.get_rollback_plan()
        assert dict(plan.exclusions)[str(out)] is RollbackExclusionReason.UNVERIFIED_CONTENT
        recovery = []
        tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
        assert out.read_bytes() == generated
        assert any(p.read_bytes() == b"old" for folder in recovery for p in Path(folder).glob("[0-9]*"))
    else:
        tracker.rollback_turns({1})
        assert out.read_bytes() == b"old"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory swap")
@pytest.mark.parametrize("kind", ["directory", "file", "dangling"])
@pytest.mark.parametrize("data", [b"replacement", b"../original"])
async def test_swapped_directory_restores_child_link(tmp_path: Path, kind: str, data: bytes) -> None:
    root = tmp_path / "work"
    link = root / "current/config"
    link.parent.mkdir(parents=True)
    target = root / "original"
    if kind == "directory":
        target.mkdir()
    elif kind == "file":
        target.write_bytes(b"untouched")
    symlink_or_skip(link, Path("../original"), target_is_directory=kind == "directory")
    replacement = root / "incoming/config"
    replacement.parent.mkdir()
    # Equal bytes still require replacing the regular file with a link.
    replacement.write_bytes(data)
    tracker = await _run_and_reopen(root, "mv current previous && mv incoming current")
    assert str(link) in tracker.get_session_file_summary()
    tracker.rollback_turns({1})
    assert os.readlink(link) == "../original"
    assert replacement.read_bytes() == data
    assert not (root / "previous/config").is_symlink()
    if kind == "file":
        assert target.read_bytes() == b"untouched"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX redirection")
@pytest.mark.parametrize("workflow", [False, True])
async def test_script_output_protects_history_after_reload(tmp_path: Path, workflow: bool) -> None:
    root = tmp_path / "work"
    root.mkdir()
    out = root / "out"
    out.write_bytes(b"prior")
    source = root / "source"
    source.write_bytes(b"unique")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    for turn, command in enumerate(("echo temporary > out", "sh switch > out && echo independent > note"), 1):
        if workflow:
            tracker.start_workflow_run(str(turn))
        else:
            tracker.start_turn(turn)
        ctx = await prepare_mutation_tracking(tracker, "shell", {"command": command}, str(turn), True, str(root))
        if turn == 1:
            out.write_bytes(b"temporary\n")
        else:
            source.replace(out)
            (root / "note").write_bytes(b"independent\n")
        await finalize_mutation_tracking(tracker, ctx, str(turn))
        if turn == 1:
            first = (
                tracker.get_rollback_plan_for_periods({WorkflowRunScope("1")})
                if workflow
                else tracker.get_rollback_plan()
            )
            assert first.paths == {str(out)}
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    if workflow:
        plan = tracker.get_rollback_plan_for_periods({WorkflowRunScope("1"), WorkflowRunScope("2")})
        tracker.restore_files(plan)
    else:
        tracker.rollback_turns({1, 2})
    assert out.read_bytes() == b"unique"
    assert (root / "note").read_bytes() == b"independent\n"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX script and redirection")
@pytest.mark.parametrize(("data", "skipped"), [(b"unique", False), (b"binary\x00content", False), (bytes(64), True)])
async def test_in_place_script_output_from_outside_git_is_recoverable(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], data: bytes, skipped: bool
) -> None:
    assert (SnapshotPolicy().classify_data(data) is not None) is skipped
    root = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    source = tmp_path / "outside"
    source.write_bytes(data)
    out = root / "out"
    out.write_bytes(b"old")
    (root / "switch").write_bytes(b"cp ../outside out && rm ../outside")
    await asyncio.to_thread(_git, root, "add", ".")
    await asyncio.to_thread(_git, root, "commit", "-m", "baseline")
    tracker = await _run_and_reopen(root, "sh switch > out")
    assert not source.exists() and out.read_bytes() == data
    recovery = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    (directory,) = recovery
    saved = (Path(directory) / "0").read_bytes()
    assert (saved, out.read_bytes()) == (b"old", data)


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(("files", "size"), [(2, 100), (10, 8), (3, 12)])
@pytest.mark.parametrize("changed_first", [False, True])
async def test_changed_cwd_never_displaces_direct_backups(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, files: int, size: int, changed_first: bool
) -> None:
    root = tmp_path / "work"
    (root / "base").mkdir(parents=True)
    (root / "other/src").mkdir(parents=True)
    (root / "base/a").write_bytes(b"aaaa")
    (root / "base/b").write_bytes(b"bbbb")
    (root / "other/src/c").write_bytes(b"cccc")
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", files)
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_BYTES", size)
    command = (
        "(cd other && mv src dst) && mv base saved" if changed_first else "mv base saved && cd other && mv src dst"
    )
    tracker = await _run_and_reopen(root, command)
    complete = files == 3
    assert tracker.get_turn_mutations(1).detection_truncated is not complete
    tracker.rollback_turns({1})
    assert (root / "base/a").read_bytes() == b"aaaa"
    assert (root / "base/b").read_bytes() == b"bbbb"
    assert not list((root / "saved").iterdir())
    assert (root / "other" / ("src" if complete else "dst") / "c").read_bytes() == b"cccc"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX scripts")
@pytest.mark.parametrize("operation", ["mv hidden out", "cp hidden out && rm hidden", "cp hidden out", "explicit"])
@pytest.mark.parametrize("existing", [False, True])
async def test_implicit_landing_requires_evidence_of_final_writer(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], operation: str, existing: bool
) -> None:
    root = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    (root / ".gitignore").write_bytes(b"hidden\n")
    (root / "hidden").write_bytes(b"unique")
    (root / "switch").write_bytes(operation.encode())
    out = root / "out"
    if existing:
        out.write_bytes(b"old")
    await asyncio.to_thread(_git, root, "add", ".")
    await asyncio.to_thread(_git, root, "commit", "-m", "baseline")
    steps = ("echo intermediate > out",) if existing else ()
    writer = "cp hidden out" if operation == "explicit" else "sh switch"
    tracker = await _run_and_reopen(root, (*steps, f"{writer} && echo independent > note"))
    tracker.rollback_turns({1})
    if operation == "explicit":
        assert not (root / "note").exists()
        assert (root / "hidden").read_bytes() == b"unique"
        assert (out.read_bytes() if out.exists() else None) == (b"old" if existing else None)
    else:
        assert (root / "note").exists()
        assert out.read_bytes() == b"unique"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX scripts")
@pytest.mark.parametrize("directory", [False, True])
async def test_ignored_transfer_outside_individual_file_inventory(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], monkeypatch: pytest.MonkeyPatch, directory: bool
) -> None:
    from chrys.service.mutations import git_calibrator

    root = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    (root / ".gitignore").write_bytes(b"hidden/\n*.log\n")
    if directory:
        (root / "hidden/deep").mkdir(parents=True)
        source = "hidden/deep/item"
    else:
        (root / "a.log").write_bytes(b"unrelated")
        source = "z.log"
    (root / source).write_bytes(b"unique")
    (root / "switch").write_bytes(f"mv {source} out".encode())
    await asyncio.to_thread(_git, root, "add", ".")
    await asyncio.to_thread(_git, root, "commit", "-m", "baseline")
    monkeypatch.setattr(git_calibrator, "MAX_DIRTY_FILES", 1)
    tracker = await _run_and_reopen(root, "sh switch")
    assert tracker.get_turn_mutations(1).detection_truncated
    tracker.rollback_turns({1})
    assert (root / "out").read_bytes() == b"unique"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(
    "command", ["mv src/[[:digit:]].txt dst/", 'file=src/1.txt && mv "$file" dst/', "mv src/1.txt dst/"]
)
async def test_unresolved_source_cannot_authorize_a_directory_cleanup(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    (root / "src").mkdir(parents=True)
    (root / "dst").mkdir()
    (root / "src/1.txt").write_bytes(b"unique")
    tracker = await _run_and_reopen(tmp_path, "cd work && " + command)
    tracker.rollback_turns({1})
    expected = "src" if command == "mv src/1.txt dst/" else "dst"
    assert (root / expected / "1.txt").read_bytes() == b"unique"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("first", ["cp tmpl out", "mv tmpl out", "rm out"])
async def test_last_writer_controls_recovery(tmp_path: Path, first: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "tmpl").write_bytes(b"template")
    (root / "out").write_bytes(b"old")
    (root / "src").write_bytes(b"unique")
    (root / "switch").write_bytes(b"mv src out")
    tracker = await _run_and_reopen(tmp_path, f"cd work && {first} && sh switch")
    recovery = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    assert (root / "out").read_bytes() == b"unique"
    assert (Path(recovery[0]) / "0").read_bytes() == b"old"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("mode", ["visible", "partial", "late", "source_failed"])
async def test_move_through_hidden_intermediate(tmp_path: Path, mode: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    src, out = root / "src", root / "out"
    src.write_bytes(b"unique")
    out.write_bytes(b"old")
    tracker = await _run_and_reopen(root, ("mv src temp", "mv temp out"))
    plan = tracker.get_rollback_plan_for_turns({1})
    if mode == "late":
        out.write_bytes(b"user")
    if mode == "source_failed":
        src.mkdir()
    selected = {str(out)} if mode == "partial" else {str(src), str(out)}
    recovery = []
    tracker.rollback_turns({1}, only_paths=selected, plan=plan, recovery_paths=recovery)
    if mode in {"visible", "late"}:
        assert src.read_bytes() == b"unique"
    if mode == "visible":
        assert out.read_bytes() == b"old" and not recovery
    else:
        assert out.read_bytes() == (b"user" if mode == "late" else b"unique")
        folder = Path(recovery[0])
        index = json.loads((folder / "index.json").read_bytes())
        assert {item["path"]: (folder / key).read_bytes() for key, item in index.items()}[str(out)] == b"old"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(("files", "size"), [(1, 100), (10, 5)])
async def test_extra_sources_use_spare_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, files: int, size: int
) -> None:
    root = tmp_path / "work"
    for name in ("small", "big", "dest"):
        (root / name).mkdir(parents=True)
    for name in ("small/data", "big/data", "file"):
        (root / name).write_bytes(b"data")
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", files)
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_BYTES", size)
    tracker = await _run_and_reopen(root, "rm -r small && mv big file dest/")
    tracker.rollback_turns({1})
    assert (root / "small/data").read_bytes() == b"data"
    assert (root / "file").read_bytes() == b"data"
    assert (root / "dest/big/data").read_bytes() == b"data"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(
    "command",
    [
        "sh switch || echo failed >out",
        "echo start >out && sh switch || echo failed >out",
        "sh switch && echo done >>out",
    ],
)
async def test_incomplete_output_does_not_explain_an_earlier_transfer(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "src").write_bytes(b"unique")
    (root / "out").write_bytes(b"prior")
    (root / "switch").write_bytes(b"mv src out")
    tracker = await _run_and_reopen(root, command)
    recovery = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    assert (root / "out").read_bytes().startswith(b"unique")
    assert (Path(recovery[0]) / "0").read_bytes() == b"prior"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_unstage_cannot_release_an_opaque_landing(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path]
) -> None:
    root = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    (root / ".gitignore").write_bytes(b"hidden\n")
    (root / "hidden").write_bytes(b"unique")
    (root / "out").write_bytes(b"prior")
    (root / "switch").write_bytes(b"mv hidden out")
    await asyncio.to_thread(_git, root, "add", ".")
    await asyncio.to_thread(_git, root, "commit", "-m", "before")
    tracker = await _run_and_reopen(root, ("sh switch && git add out", "git restore --staged out"))
    recovery = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    assert (root / "out").read_bytes() == b"unique"
    assert (Path(recovery[0]) / "0").read_bytes() == b"prior"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("change", ["link", "same", "binary", "oversized"])
async def test_validate_actual_endpoint_before_releasing_landing(tmp_path: Path, change: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    src, out = root / "src", root / "out"
    src.write_bytes(b"unique")
    out.write_bytes(b"prior")
    if change in {"binary", "oversized"}:
        (root / "data").write_bytes(bytes(64) if change == "binary" else b"x" * 128)
        tracker = await _run_and_reopen(root, "cat data >out", policy=SnapshotPolicy(max_file_bytes=96))
    else:
        tracker = await _run_and_reopen(root, ("mv src out", "cp out src") if change == "same" else "mv src out")
    plan = tracker.get_rollback_plan()
    if change == "link":
        symlink_or_skip(src, Path("unique"))
    elif change != "same":
        out.write_bytes(b"user")
    recovery = []
    tracker.rollback_turns(
        {1}, only_paths={str(out)} if change == "same" else plan.paths, plan=plan, recovery_paths=recovery
    )
    if change == "same":
        assert src.read_bytes() == b"unique" and out.read_bytes() == b"prior"
        assert not recovery
    else:
        assert out.read_bytes() == (b"unique" if change == "link" else b"user")
        if change == "link":
            assert src.is_symlink()
        directory = Path(recovery[0])
        index = json.loads((directory / "index.json").read_bytes())
        assert {item["path"]: (directory / k).read_bytes() for k, item in index.items()}[str(out)] == b"prior"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell expansion")
@pytest.mark.parametrize("operation", ['mv "$file" dst', 'cp "$file" dst && rm "$file"'])
@pytest.mark.parametrize("layout", ["absent", "existing", "directory", "new-directory"])
async def test_unresolved_source_preserves_both_versions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, operation: str, layout: str
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    monkeypatch.setenv("file", "src")
    (root / "src").write_bytes(b"unique")
    target = root / "dst"
    if layout == "directory":
        target.mkdir()
    if layout == "new-directory":
        operation = "mkdir dst && " + operation
    if layout.endswith("directory"):
        target /= "src"
    if layout == "existing":
        target.write_bytes(b"prior")
        operation = "echo intermediate > dst && " + operation
    tracker = await _run_and_reopen(root, operation + " && echo independent > note")
    assert tracker.get_turn_mutations(1).detection_truncated
    plan = tracker.get_rollback_plan()
    assert dict(plan.exclusions)[str(target)] is RollbackExclusionReason.UNVERIFIED_CONTENT
    assert dict(plan.exclusions)[str(root / "note")] is RollbackExclusionReason.UNVERIFIED_CONTENT
    recovery = []
    tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
    assert target.read_bytes() == b"unique"
    assert (root / "note").read_bytes() == b"independent\n"
    if layout == "existing":
        (folder,) = map(Path, recovery)
        index = json.loads((folder / "index.json").read_bytes())
        assert {item["path"]: (folder / key).read_bytes() for key, item in index.items()} == {str(target): b"prior"}


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell expansion")
@pytest.mark.parametrize("middle", [False, True])
async def test_unresolved_writer_survives_a_second_transfer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, middle: bool
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    monkeypatch.setenv("file", "src")
    (root / "src").write_bytes(b"unique")
    if middle:
        (root / "tmp").write_bytes(b"prior")
    tracker = await _run_and_reopen(root, 'cp "$file" tmp && rm "$file" && mv tmp final')
    tracker.rollback_turns({1})
    assert (root / "final").read_bytes() == b"unique"
    if middle:
        assert (root / "tmp").read_bytes() == b"prior"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell expansion")
@pytest.mark.parametrize("operand", ['"$file"', '"$dir"/*.txt'])
@pytest.mark.parametrize("copy", [False, True])
async def test_expanded_source_needs_actual_landing_evidence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, operand: str, copy: bool
) -> None:
    root = tmp_path / "work"
    (root / "sub").mkdir(parents=True)
    monkeypatch.setenv("file", "sub/a.txt")
    monkeypatch.setenv("dir", "sub")
    (root / "sub/a.txt").write_bytes(b"unique")
    (root / "$file").write_bytes(b"decoy!")
    (root / "dst").write_bytes(b"prior")
    command = f"cp {operand} dst && rm {operand}" if copy else f"mv {operand} dst"
    tracker = await _run_and_reopen(root, command)
    tracker.rollback_turns({1})
    assert (root / "dst").read_bytes() == b"unique"
    assert (root / "$file").read_bytes() == b"decoy!"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX compound command")
@pytest.mark.parametrize("create", ["touch temp", "echo generated > temp", "echo generated > first && mv first temp"])
async def test_explicit_temporary_file_can_replace_a_file(tmp_path: Path, create: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "dst").write_bytes(b"prior")
    tracker = await _run_and_reopen(root, create + " && mv temp dst")
    tracker.rollback_turns({1})
    assert (root / "dst").read_bytes() == b"prior"
    assert not (root / "temp").exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory link")
async def test_copy_contents_can_release_the_container_link(tmp_path: Path) -> None:
    root = tmp_path / "work"
    (root / "input").mkdir(parents=True)
    (root / "real").mkdir()
    (root / "input/x").write_bytes(b"unique")
    tracker = await _run_and_reopen(root, "ln -s real new && cp -R input/. new/ && rm -r input/*")
    assert (root / "new").readlink() == Path("real")
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated
    plan = tracker.get_rollback_plan()
    assert dict(plan.exclusions)[str(root / "new")] is RollbackExclusionReason.UNVERIFIED_CONTENT
    tracker.rollback_turns({1}, plan=plan)
    assert (root / "new").is_symlink()
    assert (root / "new").readlink() == Path("real")
    assert (root / "real/x").read_bytes() == b"unique"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(
    "suffix", ["; { exit 0; }; echo done > dst", " && (true) >> dst", " && (echo log) >> dst", "; cd ..; echo hi > dst"]
)
async def test_possible_output_does_not_release_an_opaque_writer(tmp_path: Path, suffix: str) -> None:
    root = tmp_path / "work"
    sub = root / "sub"
    sub.mkdir(parents=True)
    (sub / "src").write_bytes(b"unique")
    (sub / "switch").write_bytes(b"mv src dst")
    (sub / "dst").write_bytes(b"prior")
    tracker = await _run_and_reopen(root, "cd sub && sh switch" + suffix)
    recovery = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    assert (sub / "dst").read_bytes().startswith(b"unique")
    assert (Path(recovery[0]) / "0").read_bytes() == b"prior"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("operation", ["mv src dst", "cp src dst && rm src", "mv sr? dst"])
@pytest.mark.parametrize("boundary", ["same", "retry", "reload", "new_turn"])
async def test_actual_moved_version_survives_rollback(tmp_path: Path, operation: str, boundary: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    src, dst = root / "src", root / "dst"
    src.write_bytes(b"old")
    dst.write_bytes(b"prior")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(tracker, "bash", {"command": "printf temp > src"}, "first", True, str(root))
    src.write_bytes(b"temp")
    await finalize_mutation_tracking(tracker, ctx, "first")
    src.write_bytes(b"unique")
    if boundary == "new_turn":
        tracker.start_turn(2)
    elif boundary == "retry":
        tracker.reset_file_cache()
    elif boundary == "reload":
        tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    ctx = await prepare_mutation_tracking(tracker, "bash", {"command": operation}, "last", True, str(root))
    if operation.startswith("cp"):
        dst.write_bytes(src.read_bytes())
        src.unlink()
    else:
        src.replace(dst)
    await finalize_mutation_tracking(tracker, ctx, "last")
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    recovery = []
    tracker.rollback_turns({1, 2}, recovery_paths=recovery)
    contents = [
        src.read_bytes(),
        dst.read_bytes(),
        *(p.read_bytes() for folder in recovery for p in Path(folder).glob("[0-9]*")),
    ]
    assert {b"old", b"prior", b"unique"} <= set(contents)


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(
    "command", ["echo x > out && ln -f src out && rm src", "sh -c 'ln -f src out && rm src' > out"]
)
async def test_hardlink_then_unlink_preserves_unbacked_source(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "src").write_bytes(bytes(64))
    tracker = await _run_and_reopen(root, command)
    tracker.rollback_turns({1})
    assert (root / "out").read_bytes() == bytes(64)


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_inline_script_removal_cannot_release_git_output(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path]
) -> None:
    root = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    (root / ".gitignore").write_bytes(b"secret\n")
    (root / "secret").write_bytes(b"unique")
    (root / "out").write_bytes(b"prior")
    await asyncio.to_thread(_git, root, "add", ".")
    await asyncio.to_thread(_git, root, "commit", "-m", "initial")
    tracker = await _run_and_reopen(root, "sh -c 'cat secret > out && rm secret'")
    recovery = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    assert (root / "out").read_bytes() == b"unique"
    assert (Path(recovery[0]) / "0").read_bytes() == b"prior"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(
    "command",
    [
        'file=src && mv "$file" dst/ && touch dst/src',
        'file=src && echo temp >dst/src && mv "$file" dst/',
        "sh switch && echo done # >dst/src",
        "sh switch && exit 0 && echo done >dst/src",
        "cat tree/sub/file >dst/src && rm -r tree",
    ],
)
async def test_scan_hint_does_not_prove_final_output(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    (root / "dst").mkdir(parents=True)
    (root / "tree/sub").mkdir(parents=True)
    (root / "tree/sub/file").write_bytes(b"nested")
    (root / "src").write_bytes(b"unique")
    (root / "switch").write_bytes(b"mv src dst/src")
    out = root / "dst/src"
    out.write_bytes(b"old")
    tracker = await _run_and_reopen(tmp_path, "cd work && " + command)
    expected = b"nested" if "tree" in command else b"unique"
    assert out.read_bytes() == expected
    tracker.rollback_turns({1})
    assert out.read_bytes() == expected


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("commands", [("cp src out", "rm src"), ("cat src >out && rm src",)])
async def test_discard_partial_selection_keeps_omitted_version(tmp_path: Path, commands: tuple[str, ...]) -> None:
    root = tmp_path / "work"
    root.mkdir()
    src, out = root / "src", root / "out"
    src.write_bytes(b"unique")
    out.write_bytes(b"prior")
    tracker = await _run_and_reopen(root, commands)
    recovery = []
    tracker.rollback_turns({1}, only_paths={str(out)}, recovery_paths=recovery)
    assert not src.exists()
    # Neither form may silently restore the omitted source.
    assert out.read_bytes() == b"unique"
    assert any(p.read_bytes() == b"prior" for folder in recovery for p in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory move")
async def test_nested_displaced_link_preserves_text(tmp_path: Path) -> None:
    root = tmp_path / "work"
    link = root / "input/sub/file"
    link.parent.mkdir(parents=True)
    symlink_or_skip(link, Path("../something"))
    (root / "file").write_bytes(b"incoming")
    tracker = await _run_and_reopen(root, "mv input stage && mv file stage/sub")
    tracker.rollback_turns({1})
    assert os.readlink(link) == "../something"
    assert (root / "file").read_bytes() == b"incoming"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX redirection")
@pytest.mark.parametrize(
    "transfer",
    ["mv big dst > log", "mv big dst 2>/dev/null", "mv big dst < /dev/null", "command mv big dst", "(mv big dst)"],
)
async def test_redirected_move_cannot_displace_directory_backup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, transfer: str
) -> None:
    root = tmp_path / "work"
    for name in ("small", "big"):
        (root / name).mkdir(parents=True)
        (root / name / "file").write_bytes(name.encode())
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 1)
    tracker = await _run_and_reopen(root, f"{transfer} && rm -r small")
    assert tracker.get_turn_mutations(1).detection_truncated
    tracker.rollback_turns({1})
    assert (root / "small/file").read_bytes() == b"small"
    assert (root / "dst/file").read_bytes() == b"big"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_committed_endpoint_with_unchanged_head(tmp_path: Path, git_repo_factory: Callable[[Path], Path]) -> None:
    root = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    path = root / "file"
    path.write_bytes(b"base")
    await asyncio.to_thread(_git, root, "add", "file")
    await asyncio.to_thread(_git, root, "commit", "-m", "base")
    path.write_bytes(b"draft")
    tracker = await _run_and_reopen(root, "git restore --source=HEAD -- file")
    tracker.rollback_turns({1})
    assert path.read_bytes() == b"draft"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(
    "steps",
    [
        ("cat input/*.txt > merged && rm input/*.txt",),
        ("cat input/*.txt > merged", "rm input/*.txt"),
        ("cat input/*.txt | tee merged", "rm input/*.txt"),
        ("cat input/*.txt | tee merged && rm input/*.txt",),
        ("cp -R input/. output/", "rm -r input/*"),
        ("cp -R input/. output/",),
    ],
)
async def test_source_must_still_be_available_at_rollback(tmp_path: Path, steps: tuple[str, ...]) -> None:
    root = tmp_path / "work"
    (root / "input").mkdir(parents=True)
    (root / "real").mkdir()
    symlink_or_skip(root / "output", Path("real"), target_is_directory=True)
    source = root / "input/a.txt"
    source.write_bytes(b"only")
    tracker = await _run_and_reopen(tmp_path, tuple("cd work && " + cmd for cmd in steps))
    plan = tracker.get_rollback_plan()
    if source.exists():
        source.unlink()
    tracker.rollback_turns({1}, plan=plan)
    landing = root / ("merged" if "cat" in steps[0] else "real/a.txt")
    assert landing.read_bytes() == b"only"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("step", ["mv file stage/src/sub", "cp file stage/src/sub", "rm stage/src/sub/file"])
async def test_displaced_version_in_new_container(tmp_path: Path, step: str) -> None:
    root = tmp_path / "env"
    old = root / "src/sub/file"
    old.parent.mkdir(parents=True)
    old.write_bytes(b"displaced")
    (root / "file").write_bytes(b"incoming")
    tracker = await _run_and_reopen(root, "mkdir stage && mv src stage && " + step)
    tracker.rollback_turns({1})
    assert old.read_bytes() == b"displaced"
    assert (root / "file").read_bytes() == b"incoming"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_reused_intermediate_preserves_displaced_source(tmp_path: Path) -> None:
    root = tmp_path / "work"
    base = root / "src/sub"
    base.mkdir(parents=True)
    (base / "one").write_bytes(b"first")
    (base / "two").write_bytes(b"second")
    tracker = await _run_and_reopen(root, "mv src stage && mv stage/sub/one out && mv stage/sub/two out")
    tracker.rollback_turns({1})
    assert (base / "one").read_bytes() == b"first"
    assert b"second" in [path.read_bytes() for path in (base / "two", root / "out") if path.exists()]


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("write", ["printf 'hello world' >note", "cat src >note"])
async def test_unrelated_removal_does_not_protect_output(tmp_path: Path, write: str) -> None:
    root = tmp_path / "work"
    (root / "other").mkdir(parents=True)
    (root / "src").write_bytes(b"unique")
    (root / "note").write_bytes(b"old")
    tracker = await _run_and_reopen(root, (write, "rm -rf other src-old && rm -f missing* src.bak"))
    tracker.rollback_turns({1})
    assert (root / "note").read_bytes() == b"old"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX symlink copy")
async def test_hidden_link_is_verification_only(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    a, b = root / "a", root / "b"
    symlink_or_skip(a, Path("unique"))
    b.write_bytes(b"prior")
    tracker = await _run_and_reopen(root, ("mv a b", "cp -P b a"))
    plan = tracker.get_rollback_plan()
    a.unlink()
    tracker.rollback_turns({1}, only_paths={str(b)}, plan=plan)
    assert not os.path.lexists(a)
    assert os.readlink(b) == "unique"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("observe", ["chmod 755 dst/sub", "touch dst/sub/file"])
async def test_unresolved_directory_protects_observed_descendants(tmp_path: Path, observe: str) -> None:
    root = tmp_path / "work"
    (root / "src/sub").mkdir(parents=True)
    (root / "src/sub/file").write_bytes(b"unique")
    tracker = await _run_and_reopen(tmp_path, 'cd work && d=src && mv "$d" dst && ' + observe)
    tracker.rollback_turns({1})
    assert (root / "dst/sub/file").read_bytes() == b"unique"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("workflow", [False, True])
@pytest.mark.parametrize("metadata", ["touch b", "chmod 600 b"])
@pytest.mark.parametrize("split", [False, True])
async def test_metadata_cannot_claim_unobserved_content(
    tmp_path: Path, metadata: str, split: bool, workflow: bool
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "a").write_bytes(b"unique")
    (root / "b").write_bytes(b"old")
    (root / "switch").write_bytes(b"mv a b")
    steps = ("printf tmp > b", "sh switch", metadata) if split else (f'mv "$PWD/a" "$PWD/b" && {metadata}',)
    tracker = await _run_and_reopen(root, steps, workflow=workflow)
    recovery = []
    if workflow:
        tracker.restore_files(tracker.get_rollback_plan_for_periods({WorkflowRunScope("run")}), recovery_paths=recovery)
    else:
        tracker.rollback_turns({1}, recovery_paths=recovery)
    assert (root / "b").read_bytes() == b"unique"
    assert (Path(recovery[0]) / "0").read_bytes() == b"old"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("budget", [1, 2])
async def test_new_container_child_link_shares_spare_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, budget: int
) -> None:
    root = tmp_path / "work"
    source = root / "current"
    source.mkdir(parents=True)
    name = "x" * 245
    (source / "file").write_bytes(b"data")
    (root / "target").write_bytes(b"original")
    symlink_or_skip(source / name, Path("../target"))
    (source / "nested").mkdir()
    (source / "nested/file").write_bytes(b"deep")
    scanner = WorkspaceScanner(str(root))
    links = {}
    assert scanner.scan_paths([str(source)], links=links) == scanner.scan_paths([str(source)])
    assert set(links) == {str(source / name)}
    assert set(scanner.scan_paths([str(source)])) == {str(source / "file")}
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", budget)
    tracker = await _run_and_reopen(root, "mkdir stage && mv current stage")
    tracker.rollback_turns({1})
    assert (source / "file").read_bytes() == b"data"
    landing = root / "stage/current" / name
    assert os.readlink(source / name if budget == 2 else landing) == "../target"
    assert landing.is_symlink() == (budget == 1)
    assert (root / "target").read_bytes() == b"original"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("remove", [False, True])
async def test_dereferenced_copy_checks_physical_source(tmp_path: Path, remove: bool) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "a").write_bytes(b"unique")
    (root / "b").write_bytes(b"old")
    symlink_or_skip(root / "link", Path("a"))
    tracker = await _run_and_reopen(root, "cp link b")
    plan = tracker.get_rollback_plan()
    if remove:
        (root / "a").unlink()
    tracker.rollback_turns({1}, plan=plan)
    assert (root / "b").read_bytes() == (b"unique" if remove else b"old")


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX git hook")
@pytest.mark.parametrize(
    ("name", "command"), [("pre-commit", "git commit --allow-empty -qm change"), ("post-index-change", "git add other")]
)
async def test_git_cannot_claim_hook_output(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], name: str, command: str
) -> None:
    root = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    (root / "src").write_bytes(b"unique")
    (root / ".gitignore").write_bytes(b"src\n")
    saved = root / "saved"
    saved.write_bytes(b"old")
    await asyncio.to_thread(_git, root, "add", ".")
    await asyncio.to_thread(_git, root, "commit", "-m", "base")
    (root / "other").write_bytes(b"untracked")
    hook = root / ".git/hooks" / name
    hook.parent.mkdir(exist_ok=True)
    hook.write_bytes(b"#!/bin/sh\nif test -f src; then mv src saved; fi\n")
    hook.chmod(0o700)
    tracker = await _run_and_reopen(root, command)
    recovery = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    assert saved.read_bytes() == b"unique"
    assert (Path(recovery[0]) / "0").read_bytes() == b"old"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(
    "steps",
    [
        ("cat dir/sub/* >tmp && mv tmp out && rm dir/sub/*",),
        ("cat dir/sub/* >tmp && rm dir/sub/* && mv tmp out",),
        ("cat dir/sub/* >tmp && cp tmp out && rm tmp dir/sub/*",),
        ("cat dir/sub/* >tmp && mv tmp out", "rm dir/sub/*"),
        ("mv dir stage && cat stage/sub/src >out && rm -rf stage",),
        ("mv dir stage && cat stage/sub/src | tee out && rm -rf stage",),
        ("ln -s dir via && cat via/sub/src >out && rm -rf dir",),
    ],
)
async def test_redirect_preserves_input_across_path_changes(tmp_path: Path, steps: tuple[str, ...]) -> None:
    root = tmp_path / "work"
    source = root / "dir/sub/src"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"unique")
    out = root / "out"
    out.write_bytes(b"old")
    tracker = await _run_and_reopen(tmp_path, tuple("cd work && " + cmd for cmd in steps))
    recovery = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    versions = {p.read_bytes() for p in (source, out) if p.is_file()}
    versions.update(p.read_bytes() for folder in recovery for p in Path(folder).glob("[0-9]*"))
    assert {b"unique", b"old"} <= versions
    assert out.read_bytes() == b"unique" or source.read_bytes() == b"unique"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("steps", ["cp -R incoming/. stage/sub/", "rm -r stage/sub", "rm stage/sub/*"])
async def test_displaced_inventory_members(tmp_path: Path, steps: str) -> None:
    root = tmp_path / "work"
    original = root / "src/sub/file"
    original.parent.mkdir(parents=True)
    original.write_bytes(b"displaced")
    (root / "incoming").mkdir()
    (root / "incoming/file").write_bytes(b"incoming")
    tracker = await _run_and_reopen(root, "mv src stage && " + steps)
    tracker.rollback_turns({1})
    assert original.read_bytes() == b"displaced"
    assert (root / "incoming/file").read_bytes() == b"incoming"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_redirect_can_recover_a_backed_directory_input(tmp_path: Path) -> None:
    root = tmp_path / "work"
    source = root / "dir/src"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"unique")
    out = root / "out"
    out.write_bytes(b"old")
    tracker = await _run_and_reopen(root, "cat dir/src >out && rm -r dir")
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated
    plan = tracker.get_rollback_plan()
    assert dict(plan.exclusions)[str(out)] is RollbackExclusionReason.UNVERIFIED_CONTENT
    recovery = []
    tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
    assert out.read_bytes() == b"unique"
    assert any(p.read_bytes() == b"old" for folder in recovery for p in Path(folder).glob("[0-9]*"))
    assert source.read_bytes() == b"unique"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_later_file_tool_keeps_last_verified_endpoint(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "src").write_bytes(b"unique")
    out = root / "out"
    out.write_bytes(b"old")
    tracker = await _run_and_reopen(root, "mv src out")
    ctx = await prepare_mutation_tracking(tracker, "write_file", {"path": str(out)}, "edit", False, str(root))
    out.write_bytes(b"agent")
    await finalize_mutation_tracking(tracker, ctx, "edit")
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    plan = tracker.get_rollback_plan()
    out.write_bytes(b"user")
    tracker.rollback_turns({1}, plan=plan)
    assert out.read_bytes() == b"user"
    assert (root / "src").read_bytes() == b"unique"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("later", ["rm a", "printf v2 >a"])
async def test_copy_requires_the_exact_source_version(tmp_path: Path, later: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "b").write_bytes(b"old")
    (root / "switch").write_bytes(b"printf external >a")
    tracker = await _run_and_reopen(root, ("printf v1 >a", "sh switch", "cp a b", later))
    tracker.rollback_turns({1})
    assert (root / "b").read_bytes() == b"external"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("fail", [False, True])
async def test_hidden_source_does_not_swallow_recovery_result(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fail: bool
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "a").write_bytes(b"unique")
    (root / "b").write_bytes(b"prior")
    tracker = await _run_and_reopen(root, ("mv a b", "cp b a"))
    plan = tracker.get_rollback_plan()
    (root / "a").unlink()
    if fail:

        def unavailable(group, contents):
            raise OSError("disk full")

        monkeypatch.setattr(tracker.store, "preserve_swap", unavailable)
    (result,) = tracker.rollback_turns({1}, only_paths={str(root / "b")}, plan=plan)
    assert result.path == str(root / "b")
    assert not result.ok and (root / "b").read_bytes() == b"unique"
    if fail:
        assert result.recovery_error == "disk full" and tracker.get_turn_mutations(1)
    else:
        assert result.recovery_path and Path(result.recovery_path).is_dir()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("last", ["printf final >out", "rm out"])
async def test_unobserved_version_displaced_by_a_later_call(tmp_path: Path, last: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "src").write_bytes(b"unique")
    (root / "out").write_bytes(b"old")
    (root / "switch").write_bytes(b"mv src out")
    tracker = await _run_and_reopen(root, ("printf tmp >out", "sh switch", last))
    recovery = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    versions = {p.read_bytes() for folder in recovery for p in Path(folder).glob("[0-9]*")}
    versions.add((root / "out").read_bytes())
    assert {b"old", b"unique"} <= versions


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(
    "steps",
    [
        ("(cat input/sub/file) >temp && mv temp next && mv next out", "rm input/sub/*"),
        ("printf unique >temp", "rm temp && cp input/sub/file temp && rm input/sub/*", "cp temp out", "rm temp*"),
        ("cat input/sub/file >temp && cat temp >out && rm temp", "rm input/sub/*"),
        ("tee temp <input/sub/file && (cat temp) >out && rm temp", "rm input/sub/*"),
        ("cat input/sub/file >temp", "cp temp out && rm temp", "rm input/sub/*"),
        ("cat 3<input/sub/file <&3 >out", "rm input/sub/*"),
        ("cat input/sub/file >temp", "mv temp next && mv next out", "rm input/sub/*"),
        ("tee out <input/sub/file", "rm input/sub/*"),
        ("sh -c 'cat input/sub/file' >out", "rm input/sub/*"),
        ("printf unique >temp", "rm temp", "cp input/sub/file temp && rm input/sub/*", "cp temp out", "rm temp*"),
        ("cp input/sub/file temp", "cat temp >out && rm temp", "rm input/sub/*"),
        ("cp input/sub/file out", "touch out", "rm input/sub/*"),
        ("cp input/sub/file out", "chmod 600 out", "rm input/sub/*"),
        ("cp input/sub/file temp", "cp temp out", "rm input/sub/* temp"),
        ("sh switch >temp", "cp temp out", "rm temp*"),
        ('v=input/sub/file && mv "$v" temp', "cp temp out", "rm temp*"),
        ("cat input/sub/file >out", "mv input archive", "rm -r archive"),
        ("cat input/sub/* | tee out", "mv input archive", "rm -r archive"),
        ("cat input/sub/* >out", "find input -type f -delete"),
    ],
)
async def test_output_origin_survives_tool_boundaries(tmp_path: Path, steps: tuple[str, ...]) -> None:
    root = tmp_path / "work"
    src = root / "input/sub/file"
    src.parent.mkdir(parents=True)
    src.write_bytes(b"unique")
    (root / "switch").write_bytes(b"mv input/sub/file temp")
    out = root / "out"
    out.write_bytes(b"old")
    tracker = await _run_and_reopen(tmp_path, tuple("cd work && " + cmd for cmd in steps))
    plan = tracker.get_rollback_plan()
    recovery = []
    tracker.rollback_turns({1}, plan=plan, only_paths=plan.paths, recovery_paths=recovery)
    assert out.read_bytes() == b"unique" or src.read_bytes() == b"unique"
    assert out.read_bytes() == b"old" or any(
        p.read_bytes() == b"old" for folder in recovery for p in Path(folder).glob("[0-9]*")
    )


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX hardlink")
async def test_inline_link_and_outer_removal_share_provenance(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path]
) -> None:
    root = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    (root / ".gitignore").write_bytes(b"input\n")
    src = root / "input/sub/file"
    src.parent.mkdir(parents=True)
    src.write_bytes(b"unique")
    tracker = await _run_and_reopen(root, "sh -c 'ln -f input/sub/file out' && rm -rf input")
    tracker.rollback_turns({1})
    assert (root / "out").read_bytes() == b"unique"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_redirect_of_unhashable_input_keeps_both_versions(tmp_path: Path) -> None:
    src = tmp_path / "work/input/sub/file"
    src.parent.mkdir(parents=True)
    src.write_bytes(b"unique\x00binary")
    out = tmp_path / "work/out"
    out.write_bytes(b"old")
    tracker = await _run_and_reopen(tmp_path, "cd work && cat input/sub/file >out && rm input/sub/*")
    recovery = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    assert out.read_bytes() == b"unique\x00binary"
    assert any(p.read_bytes() == b"old" for folder in recovery for p in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX redirects")
@pytest.mark.parametrize("command", ["cat *.txt >out", "wc -c a.txt >out", "tr A-Z a-z <a.txt >out"])
@pytest.mark.parametrize("stale", [True, False])
async def test_derived_output_requires_live_inputs(tmp_path: Path, command: str, stale: bool) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "a.txt").write_bytes(b"UNIQUE")
    (root / "b.txt").write_bytes(b"SECOND")
    out = root / "out"
    out.write_bytes(b"old")
    tracker = await _run_and_reopen(root, command)
    plan = tracker.get_rollback_plan()
    generated = out.read_bytes()
    assert generated != b"old"
    if stale:
        (root / "a.txt").write_bytes(b"other")
    fail_closed = command in {"cat *.txt >out", "tr A-Z a-z <a.txt >out"}
    if fail_closed:
        turn = tracker.get_turn_mutations(1)
        assert turn is not None and turn.detection_truncated
        assert dict(plan.exclusions)[str(out)] is RollbackExclusionReason.UNVERIFIED_CONTENT
        recovery = []
        tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
        assert out.read_bytes() == generated
        assert any(p.read_bytes() == b"old" for folder in recovery for p in Path(folder).glob("[0-9]*"))
    else:
        tracker.rollback_turns({1}, plan=plan)
        assert out.read_bytes() == (generated if stale else b"old")


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX redirects")
async def test_legacy_input_scope_cannot_prove_output_is_disposable(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    out = root / "out"
    out.write_bytes(b"prior")
    tracker = await _run_and_reopen(root, "printf unique >out")
    data = tracker.serialize()
    (row,) = data["turns"][0]["mutations"]
    row.pop("output_revision")
    row["input_root"] = str(root)
    restored = MutationTracker.deserialize(data, tracker.store)
    recovery = []
    restored.rollback_turns({1}, recovery_paths=recovery)
    assert out.read_bytes() == b"unique"
    assert (Path(recovery[0]) / "0").read_bytes() == b"prior"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(
    "steps",
    [
        ("cat input/sub/file >out && cat second >>out",),
        ("cp input/sub/file out", "cat second >>out"),
        ("cp input/sub/file temp", "printf tail >>temp", "cp temp out && rm temp"),
        ("(cat input/sub/file && cat second) >out",),
        ("cat input/sub/file >temp && cat temp second >out && rm temp",),
    ],
)
async def test_all_contributing_inputs_survive(tmp_path: Path, steps: tuple[str, ...]) -> None:
    root = tmp_path / "work"
    src = root / "input/sub/file"
    src.parent.mkdir(parents=True)
    src.write_bytes(b"unique")
    (root / "second").write_bytes(b"tail")
    out = root / "out"
    out.write_bytes(b"old")
    tracker = await _run_and_reopen(tmp_path, tuple("cd work && " + cmd for cmd in (*steps, "rm input/sub/*")))
    recovery = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    assert out.read_bytes() == b"uniquetail"
    assert any(p.read_bytes() == b"old" for folder in recovery for p in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("replace_input", [False, True])
async def test_shared_inputs_are_rechecked_before_each_write(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, replace_input: bool
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    source = root / "source"
    source.write_bytes(b"original")
    tracker = await _run_and_reopen(root, ("cp source x", "cp source y"))
    plan = tracker.get_rollback_plan()
    outputs = {str(root / name) for name in ("x", "y")}
    expected = {str(source): tracker.store.content_hash(b"original")}
    assert plan.live_copies == dict.fromkeys(outputs, expected)
    restore = tracker.store.restore
    writes = []

    def restore_and_edit(snapshot, *, content: bytes | None = None, before_write: Callable[[], None] | None = None):
        result = restore(snapshot, content=content, before_write=before_write)
        writes.append(snapshot.path)
        if replace_input and len(writes) == 1:
            source.write_bytes(b"later version")
        return result

    monkeypatch.setattr(tracker.store, "restore", restore_and_edit)
    results = tracker.rollback_turns({1}, plan=plan)
    assert {r.path for r in results} == outputs
    assert {r.path for r in results if r.ok} == set(writes)
    if replace_input:
        assert len(writes) == 1
        assert not Path(writes[0]).exists()
        (remaining,) = outputs.difference(writes)
        assert Path(remaining).read_bytes() == b"original"
        assert source.read_bytes() == b"later version"
    else:
        assert set(writes) == outputs
        assert all(not Path(path).exists() for path in outputs)


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_unproven_pipeline_keeps_all_tee_outputs(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "a").write_bytes(b"first")
    (root / "b").write_bytes(b"second")
    tracker = await _run_and_reopen(root, "cat a b | tee x y z")
    rows = tracker.serialize()["turns"][0]["mutations"]
    assert sum("read_inputs" in row for row in rows) == 0
    assert sum("input_ref" in row for row in rows) == 0
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated
    plan = tracker.get_rollback_plan()
    assert plan.paths == set()
    assert all(dict(plan.exclusions)[str(root / name)] is RollbackExclusionReason.UNVERIFIED_CONTENT for name in "xyz")
    tracker.rollback_turns({1}, plan=plan)
    assert all((root / name).read_bytes() == b"firstsecond" for name in "xyz")
    assert (root / "a").read_bytes() == b"first"
    assert (root / "b").read_bytes() == b"second"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_edited_copy_with_live_template(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "template").write_bytes(b"original")
    tracker = await _run_and_reopen(root, "cp template new && echo line >>new")
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated
    plan = tracker.get_rollback_plan()
    assert dict(plan.exclusions)[str(root / "new")] is RollbackExclusionReason.UNVERIFIED_CONTENT
    tracker.rollback_turns({1}, plan=plan)
    assert (root / "template").read_bytes() == b"original"
    assert (root / "new").read_bytes() == b"originalline\n"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("transition", ["touch temp", "chmod 600 temp", "cp temp next", "mv temp next"])
async def test_generated_lineage_follows_verified_transition(tmp_path: Path, transition: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    out = root / "out"
    out.write_bytes(b"prior")
    source = transition.split()[-1]
    tracker = await _run_and_reopen(root, ("printf new >temp", transition, f"cp {source} out", "rm -f temp next"))
    tracker.rollback_turns({1})
    assert out.read_bytes() == b"prior"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory alias")
async def test_alias_cannot_replace_prior_input_set(tmp_path: Path) -> None:
    root = tmp_path / "work"
    src = root / "input/sub/file"
    src.parent.mkdir(parents=True)
    src.write_bytes(b"unique")
    (root / "second").write_bytes(b"tail")
    symlink_or_skip(root / "via", Path("."), target_is_directory=True)
    out = root / "out"
    out.write_bytes(b"old")
    tracker = await _run_and_reopen(
        tmp_path, ("cd work && cat input/sub/file >out && cat second >>via/out", "cd work && rm input/sub/*")
    )
    tracker.rollback_turns({1})
    assert out.read_bytes() == b"uniquetail"


@pytest.mark.skipif(get_platform().is_windows, reason="Bash expansion")
async def test_unresolved_transfer_may_move_an_ignored_input(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path]
) -> None:
    root = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    (root / ".gitignore").write_bytes(b"/hidden\n")
    (root / "hidden").write_bytes(b"unique")
    (root / "file").write_bytes(b"other")
    (root / "dest").mkdir()
    cmd = "mv file {hidden,dest}"
    tracker = await _run_and_reopen(root, cmd, "bash", "-c", cmd, shell="bash")
    tracker.rollback_turns({1})
    assert (root / "dest/hidden").read_bytes() == b"unique"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell variables")
@pytest.mark.parametrize("output", ['> "$f"', '| tee "$f"'])
async def test_dynamic_output_does_not_authorize_git_rollback(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], output: str
) -> None:
    root = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    (root / ".gitignore").write_bytes(b"input\n")
    src = root / "input/sub/file"
    src.parent.mkdir(parents=True)
    src.write_bytes(b"unique")
    (root / "out").write_bytes(b"prior")
    tracker = await _run_and_reopen(root, f"f=out && cat input/sub/file {output} && rm -rf input")
    tracker.rollback_turns({1})
    assert (root / "out").read_bytes() == b"unique"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_reloaded_move_inherits_prior_turn_inputs(tmp_path: Path) -> None:
    root = tmp_path / "work"
    src = root / "input/sub/file"
    src.parent.mkdir(parents=True)
    src.write_bytes(b"unique")
    out = root / "out"
    out.write_bytes(b"old")
    tracker = await _run_and_reopen(tmp_path, "cd work && cat input/sub/file >temp")
    tracker.start_turn(2)
    cmd = "cd work && mv temp out && rm input/sub/*"
    ctx = await prepare_mutation_tracking(tracker, "bash", {"command": cmd}, "transfer", True, str(tmp_path))
    (root / "temp").replace(out)
    src.unlink()
    await finalize_mutation_tracking(tracker, ctx, "transfer")
    restored = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    recovery = []
    restored.rollback_turns({1, 2}, recovery_paths=recovery)
    assert out.read_bytes() == b"unique"
    assert any(p.read_bytes() == b"old" for folder in recovery for p in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(
    "followup",
    ["cat stage > out && rm stage", "sed -n p stage > out && rm stage"],
)
async def test_script_created_intermediate_input_is_protected(tmp_path: Path, followup: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "src").write_bytes(b"unique")
    (root / "out").write_bytes(b"prior")
    (root / "switch").write_text("mv src stage\n", encoding="utf-8")
    tracker = await _run_and_reopen(tmp_path, f"cd work && sh switch && {followup}")
    recovery: list[str] = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    assert (root / "out").read_bytes() == b"unique"
    assert any(p.read_bytes() == b"prior" for folder in recovery for p in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell symlinks")
@pytest.mark.parametrize(
    "tail",
    ["printf normal > via/item", "cd via && printf normal > item"],
)
async def test_mid_command_symlink_retarget_does_not_authorize_old_dir(tmp_path: Path, tail: str) -> None:
    root = tmp_path / "work"
    (root / "one").mkdir(parents=True)
    (root / "two").mkdir(parents=True)
    (root / "via").symlink_to("one", target_is_directory=True)
    (root / "src").write_bytes(b"unique")
    (root / "one/item").write_bytes(b"prior")
    (root / "switch").write_text("mv src one/item; rm via; ln -s two via\n", encoding="utf-8")
    tracker = await _run_and_reopen(tmp_path, f"cd work && sh switch && {tail}")
    recovery: list[str] = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    assert (root / "one/item").read_bytes() == b"unique"
    assert any(p.read_bytes() == b"prior" for folder in recovery for p in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell symlinks")
@pytest.mark.parametrize(
    "command",
    [
        "cd work && cat via/../file > out && rm input/sub/*file",
        "cd work && cd -P via/.. && cat file > ../../out && rm *file",
    ],
)
async def test_symlink_dotdot_resolves_physical_input(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    (root / "input/sub/deep").mkdir(parents=True)
    (root / "via").symlink_to("input/sub/deep", target_is_directory=True)
    (root / "input/sub/file").write_bytes(b"unique")
    (root / "file").write_bytes(b"other")
    (root / "out").write_bytes(b"prior")
    tracker = await _run_and_reopen(tmp_path, command)
    recovery: list[str] = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    assert (root / "out").read_bytes() == b"unique"
    assert any(p.read_bytes() == b"prior" for folder in recovery for p in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(
    ("command", "preexisting_a"),
    [
        ("printf hi > temp && cp temp out", False),
        ("printf hi > a && cat a > out", False),
        ("printf hi > a && cp a out", True),
    ],
)
async def test_generated_temp_copy_preserves_automatic_rollback(
    tmp_path: Path, command: str, preexisting_a: bool
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "out").write_bytes(b"prior")
    if preexisting_a:
        (root / "a").write_bytes(b"old-a")
    tracker = await _run_and_reopen(root, command)
    tracker.rollback_turns({1})
    assert (root / "out").read_bytes() == b"prior"
    if preexisting_a:
        assert (root / "a").read_bytes() == b"old-a"
    else:
        assert not (root / "temp").exists() and not (root / "a").exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_retained_landings_keeps_protection_when_destination_excluded_by_copy(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "a").write_bytes(b"aaa")
    (root / "secret").write_bytes(b"SECRET")
    dst = root / "dst"
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    tracker.pre_snapshot([str(dst)])
    dst.write_bytes(b"t1")
    tracker.record(str(dst), MutationOp.CREATE, MutationSource.WRITE_FILE, "w1")
    tracker.start_turn(2)
    ctx = await prepare_mutation_tracking(
        tracker, "bash", {"command": "mv a dst && cp secret dst"}, "c2", True, str(root)
    )
    await asyncio.to_thread(
        subprocess.run, ["/bin/bash", "-c", "mv a dst && cp secret dst"], cwd=root, check=True, stdin=subprocess.DEVNULL
    )
    await finalize_mutation_tracking(tracker, ctx, "c2")
    (root / "secret").unlink()
    reloaded = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    reloaded.rollback_turns({2})
    assert (root / "a").read_bytes() == b"aaa"
    assert dst.read_bytes() == b"SECRET"
    reloaded.rollback_turns({1})
    assert dst.exists() and dst.read_bytes() == b"SECRET"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_displaced_existing_file_exported_when_move_source_unobserved(tmp_path: Path) -> None:
    root = tmp_path / "work"
    (root / "src/nested").mkdir(parents=True)
    (root / "out").mkdir()
    (root / "src/nested/z").write_bytes(b"unique")
    (root / "out/z").write_bytes(b"prior")
    tracker = await _run_and_reopen(root, "mv src stage && mv stage/nested/z out/z")
    recovery: list[str] = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    assert (root / "out/z").read_bytes() == b"unique"
    assert any(p.read_bytes() == b"prior" for folder in recovery for p in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(
    ("setup", "commands"),
    [
        ("mkdir -p dir dest && printf unique > dir/a && printf b > dir/b", ["ln dir/a dir/b dest/ && rm -rf dir"]),
        ("mkdir -p dir && printf unique > dir/secret", ["ln dir/secret && rm -rf dir"]),
        ("mkdir -p dest && printf unique > src", ["ln src dest/", "rm src"]),
    ],
)
async def test_hardlink_variants_preserve_unique_copy(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], setup: str, commands: list[str]
) -> None:
    root = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    (root / ".gitignore").write_bytes(b"dir/\nsrc\n")
    await asyncio.to_thread(subprocess.run, ["/bin/bash", "-c", setup], cwd=root, check=True, stdin=subprocess.DEVNULL)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    for idx, cmd in enumerate(commands):
        ctx = await prepare_mutation_tracking(tracker, "bash", {"command": cmd}, f"c{idx}", True, str(root))
        await asyncio.to_thread(
            subprocess.run, ["/bin/bash", "-c", cmd], cwd=root, check=True, stdin=subprocess.DEVNULL
        )
        await finalize_mutation_tracking(tracker, ctx, f"c{idx}")
    reloaded = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    reloaded.rollback_turns({1})
    all_bytes = [p.read_bytes() for p in root.rglob("*") if p.is_file() and ".git" not in p.parts]
    assert b"unique" in all_bytes


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_readwrite_redirect_does_not_clear_opaque_protection(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "src").write_bytes(b"unique")
    (root / "switch").write_text("mv src out\n", encoding="utf-8")
    tracker = await _run_and_reopen(root, "sh switch && true <> out")
    tracker.rollback_turns({1})
    assert (root / "out").read_bytes() == b"unique"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX hard links")
async def test_post_turn_hardlink_is_not_overwritten_on_rollback(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "a").write_bytes(b"prior")
    (root / "other").hardlink_to(root / "a")
    tracker = await _run_and_reopen(root, "printf agent > a")
    (root / "keep").hardlink_to(root / "a")
    tracker.rollback_turns({1})
    assert (root / "a").read_bytes() == b"prior"
    assert (root / "keep").read_bytes() == b"agent"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(
    "command",
    [
        'grep -r "KEY=" bigdir > out.txt && rm -r bigdir',
        # With no operand, recursive grep scans cwd, including its own redirected output.
        'grep -r --exclude=out.txt "KEY=" > out.txt && rm -r bigdir',
        "sh -c 'ln -s bigdir/secret.txt via' && cat via > out.txt && rm -r bigdir",
    ],
)
async def test_directory_reader_and_inline_symlink_preserve_extracted_copy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, command: str
) -> None:
    root = tmp_path / "work"
    bigdir = root / "bigdir"
    bigdir.mkdir(parents=True)
    (bigdir / "secret.txt").write_bytes(b"KEY=unique\n")
    (bigdir / "extra.txt").write_bytes(b"extra\n")
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 1)
    tracker = await _run_and_reopen(root, command)
    assert not bigdir.exists()
    tracker.rollback_turns({1})
    assert (root / "out.txt").exists() and b"KEY=unique" in (root / "out.txt").read_bytes()


async def test_missing_recovery_snapshot_blob_blocks_rollback_plan(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    target = root / "a.txt"
    target.write_bytes(b"prior")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    tracker.pre_snapshot([str(target)])
    target.write_bytes(b"edited")
    tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "w1")
    tracker.protect_unbacked_moves(lambda path: path == str(target))
    # Simulate idle cleanup deleting blobs while keeping the ledger.
    for blob in store.mutations_dir.rglob("*"):
        if blob.is_file():
            blob.unlink()
    plan = tracker.get_rollback_plan_for_turns({1})
    assert plan.blocked_by_missing_backup
    assert plan.recovery_snapshots == ()
    assert tracker.prepare_rollback(plan, set()) is None


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_variable_expanded_echo_after_opaque_does_not_bypass_protection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "work"
    bigdir = root / "bigdir"
    bigdir.mkdir(parents=True)
    (bigdir / "secret.env").write_bytes(b"SECRET_VALUE")
    (bigdir / "extra.txt").write_bytes(b"extra")
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 1)
    cmd = 'DATA=$(cat bigdir/secret.env) && rm -rf bigdir && printf "%s" "$DATA" > out.txt'
    tracker = await _run_and_reopen(root, cmd)
    tracker.rollback_turns({1})
    assert (root / "out.txt").exists() and (root / "out.txt").read_bytes() == b"SECRET_VALUE"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("split", [False, True])
@pytest.mark.parametrize("mode", ["full", "new", "partial", "blocked", "edited", "reused", "race", "workflow"])
@pytest.mark.parametrize("existing", [True, False])
async def test_copy_of_moved_version_waits_for_both_restores(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, split: bool, mode: str, existing: bool
) -> None:
    root = tmp_path / "work"
    (root / "B").mkdir(parents=True)
    source, intermediate, target = root / "B/0", root / "x", root / "y"
    source.write_bytes(b"unique")
    if existing:
        intermediate.write_bytes(b"middle")
    if mode != "new":
        target.write_bytes(b"prior")
    steps = ("mv B/0 x", "cp x y")
    workflow = mode == "workflow"
    tracker = await _run_and_reopen(root, steps if split else " && ".join(steps), workflow=workflow)
    plan = tracker.get_rollback_plan_for_periods({WorkflowRunScope("run")}) if workflow else tracker.get_rollback_plan()
    assert plan.paths == {str(source), str(intermediate), str(target)}
    assert set(plan.move_sources[str(target)]) == {str(source), str(intermediate)}
    if mode == "blocked":
        source.mkdir()
    elif mode == "edited":
        target.write_bytes(b"user")
    elif mode == "reused":
        intermediate.write_bytes(b"user")
    elif mode == "race":
        restore = tracker.store.restore

        def edit_after_restore(
            snapshot, *, content: bytes | None = None, before_write: Callable[[], None] | None = None
        ):
            result = restore(snapshot, content=content, before_write=before_write)
            if snapshot.path == str(intermediate):
                source.write_bytes(b"user")
            return result

        monkeypatch.setattr(tracker.store, "restore", edit_after_restore)
    recovery = []
    if workflow:
        tracker.restore_files(plan, recovery_paths=recovery)
    else:
        selection = {str(target)} if mode == "partial" else None
        tracker.rollback_turns({1}, only_paths=selection, plan=plan, recovery_paths=recovery)
    if mode in ("full", "new", "workflow"):
        assert source.read_bytes() == b"unique"
        if existing:
            assert intermediate.read_bytes() == b"middle"
        else:
            assert not intermediate.exists()
        if mode == "new":
            assert not target.exists()
        else:
            assert target.read_bytes() == b"prior"
    else:
        assert target.read_bytes() == (b"user" if mode == "edited" else b"unique")
        assert any(p.read_bytes() == b"prior" for folder in recovery for p in Path(folder).glob("[0-9]*"))
        if mode == "reused":
            assert intermediate.read_bytes() == b"user"
        if mode == "race":
            assert source.read_bytes() == b"user"


@pytest.mark.parametrize("source", ["src/.", "src/./"])
def test_git_bash_directory_contents_with_forward_slashes(tmp_path: Path, source: str) -> None:
    from chrys.service.mutations.detector import ShellMutationDetector

    targets, transfers, _ = ShellMutationDetector.inspect_command(
        f"cp -R {source} out/", str(tmp_path), shell="git_bash"
    )
    assert [path for path, _ in targets] == [str(tmp_path / "out")]
    assert len(transfers) == 1 and transfers[0].contents


@pytest.mark.parametrize("verb", ["Copy-Item", "Move-Item"])
@pytest.mark.parametrize("shell", ["powershell", "pwsh"])
async def test_pipeline_destination_is_observed_without_guessing_source(tmp_path: Path, shell: str, verb: str) -> None:
    from chrys.service.mutations.detector import ShellMutationDetector

    root = tmp_path / "work"
    root.mkdir()
    source, target = root / "a", root / "b"
    source.write_bytes(b"input")
    target.write_bytes(b"prior")
    command = f"Get-Item a | {verb} -Destination b -Force"
    targets, transfers, _ = ShellMutationDetector.inspect_command(command, str(root), shell=shell)
    assert [path for path, _ in targets] == [str(target)]
    assert not transfers
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(tracker, shell, {"command": command}, "1", True, str(root))
    if verb == "Copy-Item":
        target.write_bytes(source.read_bytes())
    else:
        source.replace(target)
    await finalize_mutation_tracking(tracker, ctx, "1")
    tracker.cleanup_unused_snapshots()
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    plan = tracker.get_rollback_plan()
    assert dict(plan.exclusions)[str(target)] is RollbackExclusionReason.UNVERIFIED_CONTENT
    assert "detection_incomplete" in {w.code for w in plan.warnings}
    recovery = []
    tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
    assert target.read_bytes() == b"input"
    assert any(p.read_bytes() == b"prior" for folder in recovery for p in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("command", ["printf new > a", "printf extra >> a", "cp c a", "cat c > a", "sort c > a"])
@pytest.mark.parametrize("selection", ["full", "one", "stale"])
async def test_hardlink_names_share_only_verified_writes(tmp_path: Path, command: str, selection: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    a, b, c = (root / name for name in "abc")
    a.write_bytes(b"old")
    b.hardlink_to(a)
    c.write_bytes(b"z\na\n")
    tracker = await _run_and_reopen(root, command)
    plan = tracker.get_rollback_plan()
    assert plan.paths == {str(a), str(b)}
    assert not plan.warnings
    current = a.read_bytes()
    assert current != b"old" and b.read_bytes() == current
    if selection == "stale":
        c.write_bytes(b"later")
    results = tracker.rollback_turns({1}, plan=plan, only_paths={str(b)} if selection == "one" else None)
    if selection == "stale" and " c " in command:
        assert all(not r.ok for r in results)
        assert a.samefile(b) and b.read_bytes() == current
    else:
        assert all(r.ok for r in results)
        assert b.read_bytes() == b"old"
        assert a.read_bytes() == (current if selection == "one" else b"old")
        assert a.samefile(b) is (selection != "one")


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("split", [False, True])
@pytest.mark.parametrize("mode", ["existing", "new", "partial", "edited", "missing"])
async def test_verified_copy_chain_rechecks_live_origin(tmp_path: Path, split: bool, mode: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    a, b, c, d = (root / name for name in "abcd")
    a.write_bytes(b"A")
    b.write_bytes(b"B")
    if mode != "new":
        c.write_bytes(b"C")
    steps = ("cp a b", "cp b c", "cp c d")
    tracker = await _run_and_reopen(root, steps if split else " && ".join(steps))
    plan = tracker.get_rollback_plan()
    assert plan.paths == {str(b), str(c), str(d)}
    if mode == "edited":
        a.write_bytes(b"later")
    if mode == "missing":
        a.unlink()
    results = tracker.rollback_turns({1}, plan=plan, only_paths={str(d)} if mode == "partial" else None)
    if mode in {"edited", "missing"}:
        assert results and all(not result.ok for result in results)
        assert b.read_bytes() == c.read_bytes() == d.read_bytes() == b"A"
    else:
        assert results and all(result.ok for result in results)
        assert not d.exists()
        assert a.read_bytes() == b"A"
        assert b.read_bytes() == (b"A" if mode == "partial" else b"B")
        if mode == "new":
            assert not c.exists()
        else:
            assert c.read_bytes() == (b"A" if mode == "partial" else b"C")


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("existing", [True, False])
@pytest.mark.parametrize("edit", ["none", "target", "source"])
async def test_copy_checks_both_versions_at_write(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, existing: bool, edit: str
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    source, target = root / "input", root / "note"
    source.write_bytes(b"agent")
    if existing:
        target.write_bytes(b"original")
    tracker = await _run_and_reopen(root, "cp input note")
    plan = tracker.get_rollback_plan()
    assert str(target) in plan.live_copies
    probe = tracker.store.probe
    seen = set()

    def interleave(path: str):
        current = probe(path)
        if path == str(source) and edit == "target":
            target.write_bytes(b"USER")
        if path == str(target) and edit == "source" and str(source) in seen:
            source.write_bytes(b"USER")
        seen.add(path)
        return current

    monkeypatch.setattr(tracker.store, "probe", interleave)
    recovery = []
    (result,) = tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
    assert str(source) in seen and str(target) in seen
    if edit == "none":
        assert result.ok
        if existing:
            assert target.read_bytes() == b"original"
        else:
            assert not target.exists()
    else:
        assert not result.ok
        assert source.read_bytes() == (b"USER" if edit == "source" else b"agent")
        assert target.read_bytes() == (b"USER" if edit == "target" else b"agent")
        if existing:
            assert any(f.read_bytes() == b"original" for folder in recovery for f in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("edited", [False, True])
async def test_copy_through_renamed_directory_keeps_original_dependency(tmp_path: Path, edited: bool) -> None:
    root = tmp_path / "work"
    (root / "before").mkdir(parents=True)
    source, out = root / "source", root / "out"
    source.write_bytes(b"unique")
    out.write_bytes(b"old")
    tracker = await _run_and_reopen(root, ("cp source before/f", "mv before after", "cp after/f out", "rm after/f"))
    if edited:
        source.write_bytes(b"later")
    tracker.rollback_turns({1})
    assert out.read_bytes() == (b"unique" if edited else b"old")
    assert source.read_bytes() == (b"later" if edited else b"unique")


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("linked", [False, True])
async def test_rollback_distinguishes_session_tmp_by_directory_identity(tmp_path: Path, linked: bool) -> None:
    work = tmp_path / "work"
    work.mkdir()
    root = tmp_path / "session" / "tmp"
    if linked:
        archive = tmp_path / "archive"
        archive.mkdir()
        symlink_or_skip(root.parent, archive, target_is_directory=True)
    root.mkdir(parents=True)
    alternate = root.with_name("TMP")
    alternate.mkdir(exist_ok=True)
    scratch = alternate / "test.txt"
    scratch.write_text("before")
    ordinary = root / "ordinary.txt"
    ordinary.write_text("before")
    tracker = await _run_and_reopen(work, f'echo after > "{scratch}" && echo after > "{ordinary}" && touch project.txt')
    tracker.rollback_turns({1})
    assert not (work / "project.txt").exists()
    assert ordinary.read_text().strip() == "after"
    assert scratch.read_text().strip() == ("after" if root.samefile(alternate) else "before")


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX cp and mv")
@pytest.mark.parametrize("command", ["cp", "mv"])
@pytest.mark.parametrize("existing", [False, True])
async def test_project_delivery_from_session_tmp_preserves_last_copy(
    tmp_path: Path, command: str, existing: bool
) -> None:
    work = tmp_path / "work"
    work.mkdir()
    source = tmp_path / "session" / "tmp" / "main" / "result.txt"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"deliverable")
    target = work / "out.txt"
    if existing:
        target.write_bytes(b"prior")

    tracker = await _run_and_reopen(work, f'{command} "{source}" out.txt')
    plan = tracker.get_rollback_plan()
    assert str(source) not in plan.paths
    recovery = []
    tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
    if command == "cp":
        assert str(target) in plan.paths
        assert source.read_bytes() == b"deliverable"
        if existing:
            assert target.read_bytes() == b"prior"
        else:
            assert not target.exists()
    else:
        # The skipped scratch source has no backup. Undo must preserve its only remaining copy.
        assert not source.exists()
        assert target.read_bytes() == b"deliverable"
        if existing:
            (directory,) = recovery
            assert (Path(directory) / "0").read_bytes() == b"prior"

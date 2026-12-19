# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shell backups must preserve the last copy without unbounded child reads."""

from __future__ import annotations

import asyncio
import errno
import json
import os
import subprocess
from collections.abc import Callable
from pathlib import Path
from unittest.mock import create_autospec

import pytest

from chrys.foundation.models.mutation_scope import WorkflowRunScope
from chrys.foundation.platform import get_platform
from chrys.service.mutations import pipeline
from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking
from chrys.service.mutations.scanner import WorkspaceScanner
from chrys.service.mutations.store import SnapshotPolicy, SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import FileSnapshot, RestoreResult, RollbackExclusionReason, SnapshotSkipReason
from tests.service.mutations.shell_capture import run_and_reopen as _run_and_reopen
from tests.service.mutations.shell_capture import run_git as _git
from tests.support.symlinks import symlink_or_skip


@pytest.mark.parametrize("payload", [b"oversized text\n" * 30, b"\x89PNG\r\n\x1a\n"], ids=["oversized", "binary"])
async def test_unreadable_moved_source_keeps_destination_out_of_rollback(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], monkeypatch: pytest.MonkeyPatch, payload: bytes
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    source = repo / "source.dat"
    destination = repo / "destination.dat"
    source.write_bytes(payload)
    await asyncio.to_thread(_git, repo, "add", ".")
    await asyncio.to_thread(_git, repo, "commit", "-m", "source")
    store = SnapshotStore(tmp_path / "session", policy=SnapshotPolicy(max_file_bytes=64))
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(
        tracker, "shell", {"command": "opaque-launcher", "workdir": str(repo)}, "move", True, str(repo)
    )
    source.rename(destination)
    await asyncio.to_thread(_git, repo, "add", "-A")
    await asyncio.to_thread(_git, repo, "commit", "-m", "move source")
    original = os.lstat

    def lstat(path, *, dir_fd=None):
        if os.path.normcase(os.fsdecode(path)) == os.path.normcase(str(source)):
            raise PermissionError(errno.EACCES, "injected source access failure", str(source))
        return original(path, dir_fd=dir_fd)

    with monkeypatch.context() as patch:
        patch.setattr(os, "lstat", create_autospec(original, side_effect=lstat))
        await finalize_mutation_tracking(tracker, context, "move")
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    summary = tracker.get_turn_file_summary(1)
    assert summary[str(source)].after_skip is SnapshotSkipReason.UNREADABLE
    assert dict(tracker.get_rollback_plan().exclusions) == {
        str(source): RollbackExclusionReason.UNRESTORABLE,
        str(destination): RollbackExclusionReason.MOVE_POISONED,
    }
    tracker.rollback_turns({1})
    assert destination.read_bytes() == payload


@pytest.mark.skipif(get_platform().is_windows, reason="symlinks require privileges on Windows")
@pytest.mark.parametrize("action", ["unlink", "edit_child", "remove_both", "retarget"])
async def test_directory_alias_children_keep_physical_identity_across_shell(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], action: str
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    real = repo / "real"
    real.mkdir()
    child = real / "file.txt"
    child.write_bytes(b"original child")
    alias = repo / "alias"
    alias.symlink_to("real", target_is_directory=True)
    await asyncio.to_thread(_git, repo, "add", ".")
    await asyncio.to_thread(_git, repo, "commit", "-m", "directory alias")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    command = {
        "edit_child": "printf 'modified through alias' > alias/file.txt",
        "remove_both": "rm alias/file.txt alias",
    }.get(action, "rm alias")
    context = await prepare_mutation_tracking(
        tracker, "shell", {"command": command, "workdir": str(repo)}, "shell", True, str(repo)
    )
    if action == "unlink":
        alias.unlink()
    elif action == "remove_both":
        (alias / "file.txt").unlink()
        alias.unlink()
    elif action == "retarget":
        alias.unlink()
        alias.symlink_to("missing-directory", target_is_directory=True)
    else:
        (alias / "file.txt").write_bytes(b"modified through alias")
    await finalize_mutation_tracking(tracker, context, "shell")
    expected = {str(child)} if action == "edit_child" else {str(alias)}
    if action == "remove_both":
        expected.add(str(child))
    assert set(tracker.get_turn_file_summary(1)) == expected
    if action == "retarget":
        turn = tracker.get_turn_mutations(1)
        assert turn is not None and turn.detection_truncated
        plan = tracker.get_rollback_plan()
        assert dict(plan.exclusions)[str(alias)] is RollbackExclusionReason.UNVERIFIED_CONTENT
        recovery = []
        tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
        assert alias.is_symlink()
        assert os.readlink(alias) == "missing-directory"
        assert any(p.read_bytes() == b"real" for folder in recovery for p in Path(folder).glob("[0-9]*"))
    else:
        tracker.rollback_turns({1})
        assert alias.is_symlink()
        assert os.readlink(alias) == "real"
    assert child.read_bytes() == b"original child"


@pytest.mark.parametrize("tool_name", ["write_file", "edit_file"])
async def test_invalid_nul_path_does_not_abort_mutation_preparation(tmp_path: Path, tool_name: str) -> None:
    invalid = str(tmp_path / "invalid\0.txt")
    store = SnapshotStore(tmp_path / "session")
    assert not store.save(invalid, 1).existed
    assert store.save_blob(invalid).skip_reason is None
    assert WorkspaceScanner(str(tmp_path)).scan_paths([invalid]) == {}
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(tracker, tool_name, {"path": invalid}, "invalid", True, str(tmp_path))
    assert context.file_mutation is not None
    await finalize_mutation_tracking(tracker, context, "invalid")


@pytest.mark.parametrize("budget", ["files", "bytes", "exact"])
async def test_child_backup_budget_keeps_explicit_files_and_drops_unbacked_observations(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, budget: str
) -> None:
    repo = tmp_path / "workspace"
    directory = repo / "data"
    directory.mkdir(parents=True)
    children = [directory / "a.txt", directory / "b.txt"]
    for child in children:
        child.write_bytes(b"original")
    explicit = repo / "explicit.txt"
    explicit.write_bytes(b"explicit before")
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 1 if budget == "files" else 2)
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_BYTES", 15 if budget == "bytes" else 16)
    original = Path.read_bytes
    child_reads: list[Path] = []

    def read(path: Path) -> bytes:
        if path in children:
            child_reads.append(path)
        return original(path)

    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    with monkeypatch.context() as patch:
        patch.setattr(Path, "read_bytes", create_autospec(original, side_effect=read))
        context = await prepare_mutation_tracking(
            tracker,
            "shell",
            {"command": "chmod +x data explicit.txt", "workdir": str(repo)},
            "shell",
            True,
            str(repo),
        )
    assert bool(child_reads) is (budget == "exact")
    children[0].write_bytes(b"modified child")
    children[1].unlink()
    created = directory / "new.txt"
    created.write_bytes(b"new child")
    explicit.write_bytes(b"modified explicit")
    await finalize_mutation_tracking(tracker, context, "shell")
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated
    expected_paths = {str(explicit)}
    if budget == "exact":
        expected_paths.update(str(path) for path in [*children, created])
    assert set(tracker.get_turn_file_summary(1)) == expected_paths
    plan = tracker.get_rollback_plan()
    assert dict(plan.exclusions)[str(explicit)] is RollbackExclusionReason.UNVERIFIED_CONTENT
    if budget == "exact":
        assert plan.paths == {str(children[1])}
        assert dict(plan.exclusions)[str(children[0])] is RollbackExclusionReason.UNVERIFIED_CONTENT
        assert dict(plan.exclusions)[str(created)] is RollbackExclusionReason.UNVERIFIED_CONTENT
    else:
        assert plan.paths == set()
    recovery = []
    tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
    assert explicit.read_bytes() == b"modified explicit"
    assert any(p.read_bytes() == b"explicit before" for folder in recovery for p in Path(folder).glob("[0-9]*"))
    assert children[0].read_bytes() == b"modified child"
    if budget == "exact":
        assert any(p.read_bytes() == b"original" for folder in recovery for p in Path(folder).glob("[0-9]*"))
    assert children[1].exists() is (budget == "exact")
    assert created.exists()


@pytest.mark.skipif(get_platform().is_windows, reason="Uses /bin/sh to execute Git Bash syntax")
async def test_git_bash_uses_shell_escapes_on_windows(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from dataclasses import replace

    from chrys.service.mutations import detector

    platform = replace(get_platform(), os_name="windows")
    monkeypatch.setattr(detector, "get_platform", lambda: platform)
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    root = tmp_path / "work"
    await asyncio.to_thread(root.mkdir)
    await asyncio.to_thread((home / "sub").mkdir, parents=True)
    original = home / "sub/old name"
    await asyncio.to_thread(original.write_bytes, b"original")
    tracker = await _run_and_reopen(
        root, r"cd ~/sub && mv old\ name new\ name && printf value > out\ file", shell="git_bash"
    )
    assert await asyncio.to_thread((home / "sub/new name").read_bytes) == b"original"
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated
    out_file = home / "sub/out file"
    plan = tracker.get_rollback_plan()
    assert dict(plan.exclusions)[str(out_file)] is RollbackExclusionReason.UNVERIFIED_CONTENT
    await asyncio.to_thread(tracker.rollback_turns, {1}, plan=plan)
    assert await asyncio.to_thread(original.read_bytes) == b"original"
    assert not await asyncio.to_thread((home / "sub/new name").exists)
    assert await asyncio.to_thread(out_file.read_bytes) == b"value"


@pytest.mark.parametrize("destination", ["to/link", "to/"])
async def test_git_move_changes_the_link_not_its_new_children(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], destination: str
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    link = repo / "from/link"
    child = repo / "to/real/x"

    def prepare() -> None:
        (repo / "from/real").mkdir(parents=True)
        child.parent.mkdir(parents=True)
        child.write_bytes(b"unrelated")
        (repo / ".gitignore").write_bytes(b"/to/real/\n")
        symlink_or_skip(link, Path("real"), target_is_directory=True)
        _git(repo, "config", "core.symlinks", "true")
        _git(repo, "add", "from/link", ".gitignore")
        _git(repo, "commit", "-m", "track relative link")

    await asyncio.to_thread(prepare)
    argv = ("git", "mv", "from/link", destination)
    tracker = await _run_and_reopen(repo, " ".join(argv), *argv)
    assert await asyncio.to_thread((repo / "to/link/x").read_bytes) == b"unrelated"
    plan = tracker.get_rollback_plan_for_turns({1})
    assert plan.paths == {str(link), str(repo / "to/link")}
    results = await asyncio.to_thread(tracker.rollback_turns, {1}, plan=plan)
    assert all(row.ok for row in results)
    assert await asyncio.to_thread(os.readlink, link) == "real"
    assert not await asyncio.to_thread((repo / "to/link").is_symlink)
    assert await asyncio.to_thread(child.read_bytes) == b"unrelated"


async def test_move_into_existing_folder_does_not_protect_its_sibling(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 1)
    root = tmp_path / "work"
    sibling = root / "out/file"
    source = root / "src"
    await asyncio.to_thread(sibling.parent.mkdir, parents=True)
    await asyncio.to_thread(source.mkdir)
    await asyncio.to_thread((source / "file").write_bytes, b"unique")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    write = await prepare_mutation_tracking(tracker, "write_file", {"path": str(sibling)}, "write", False, str(root))
    await asyncio.to_thread(sibling.write_bytes, b"first turn")
    await finalize_mutation_tracking(tracker, write, "write")
    tracker.start_turn(2)
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": "mv src out"}, "move", True, str(root))
    await asyncio.to_thread(source.rename, sibling.parent / "src")
    await finalize_mutation_tracking(tracker, ctx, "move")
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), store)
    await asyncio.to_thread(tracker.rollback_turns, {1, 2})
    assert not await asyncio.to_thread(sibling.exists)
    assert await asyncio.to_thread((root / "out/src/file").read_bytes) == b"unique"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell control operators")
@pytest.mark.parametrize(
    ("command", "survivor"),
    [
        ("mv src mid && mv mid/nested final && mv b tmp && false && mv b final", "final/x"),
        ("mv src mid && mv mid/nested final && false && cp -R b final", "final/x"),
        ("mv src mid && mv mid/nested final && mv b tmp && false && mv b/x final/x", "final/x"),
        ("mv src mid && mv mid/nested/x final && mv -n b/x final && mv b tmp", "final"),
        ("mv b final && mv src mid && false && cp -R mid/nested final", "mid/nested/x"),
        ("mv b final && mv src mid && false && mv mid/nested/x final/x", "mid/nested/x"),
    ],
)
async def test_unused_transfer_cannot_change_which_copy_survives(tmp_path: Path, command: str, survivor: str) -> None:
    root = tmp_path / "work"

    def prepare() -> None:
        (root / "src/nested").mkdir(parents=True)
        (root / "src/nested/x").write_bytes(b"unbacked")
        (root / "b").mkdir()
        (root / "b/x").write_bytes(b"backed")

    await asyncio.to_thread(prepare)
    tracker = await _run_and_reopen(root, f"{command}; touch new")
    assert await asyncio.to_thread((root / survivor).read_bytes) == b"unbacked"
    results = await asyncio.to_thread(tracker.rollback_turns, {1})
    assert all(row.ok for row in results)

    def files() -> dict[str, bytes]:
        return {p.relative_to(root).as_posix(): p.read_bytes() for p in root.rglob("*") if p.is_file()}

    assert await asyncio.to_thread(files) == {survivor: b"unbacked", "b/x": b"backed"}


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell and directory links")
@pytest.mark.parametrize("route", ["rename", "alias", "intermediate"])
async def test_truncated_glob_keeps_the_original_landing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, route: str
) -> None:
    root = tmp_path / "work"
    monkeypatch.setattr(pipeline, "_MAX_TRANSFER_NAMES", 1)

    def prepare() -> None:
        (root / "src/nested").mkdir(parents=True)
        (root / "src/nested/x.txt").write_bytes(b"only copy")
        (root / ("src/extra" if route == "rename" else "src/nested/extra")).touch()
        if route == "alias":
            (root / "final").mkdir()
            (root / "other").mkdir()
            symlink_or_skip(root / "alias", Path("final"), target_is_directory=True)
        if route == "intermediate":
            (root / "stage").mkdir()

    await asyncio.to_thread(prepare)
    command = {
        "rename": "mv src/n* final",
        "alias": "mv src/nested/*.txt alias/ && unlink alias && ln -s other alias",
        "intermediate": "mv src/nested/*.txt stage/ && mkdir final && mv stage/x.txt final/",
    }[route]
    tracker = await _run_and_reopen(root, f"{command} && touch new")
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread((root / "final/x.txt").read_bytes) == b"only copy"
    assert not await asyncio.to_thread((root / "new").exists)


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell and directory links")
@pytest.mark.parametrize("move", ["mv", "git mv"])
async def test_replaced_parent_cannot_redirect_a_rollback(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], move: str
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")

    def prepare() -> None:
        for name in ("source", "other"):
            (repo / name).mkdir()
            (repo / name / "f").write_bytes(name.encode())
        _git(repo, "add", "source", "other")
        _git(repo, "commit", "-m", "distinct files")

    await asyncio.to_thread(prepare)
    tracker = await _run_and_reopen(repo, f"{move} source moved && ln -s other source")
    plan = tracker.get_rollback_plan_for_turns({1})
    assert str(repo / "other/f") not in plan.paths
    await asyncio.to_thread(tracker.rollback_turns, {1}, plan=plan)
    assert await asyncio.to_thread((repo / "other/f").read_bytes) == b"other"
    assert await asyncio.to_thread((repo / "moved/f").read_bytes) == b"source"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell control operators")
@pytest.mark.parametrize(
    ("prefix", "changed"),
    [
        ("false && cd sub;", "f"),
        ("true || cd sub;", "f"),
        ("cd sub | cat;", "f"),
        ("printf x | cd sub;", "f"),
        ("true && cd sub;", "sub/f"),
        ("false || cd sub;", "sub/f"),
        ("cd sub &&", "sub/f"),
        ("(cd sub && printf inner > f);", "f"),
        ("(cd sub && printf inner > f) > log;", "f"),
        ('(cd sub && printf "foo) > bar" > f) > log;', "f"),
        ("(cd sub && printf inner > f) 2> log;", "f"),
        ("(cd sub && printf inner >|inner) 1> log;", "f"),
        ("cd sub & wait;", "f"),
    ],
)
async def test_redirect_rolls_back_in_the_directory_used_by_the_shell(
    tmp_path: Path, prefix: str, changed: str
) -> None:
    root = tmp_path / "project"
    await asyncio.to_thread((root / "sub").mkdir, parents=True)
    for file in ("f", "sub/f"):
        await asyncio.to_thread((root / file).write_bytes, file.encode())
    tracker = await _run_and_reopen(root, f"{prefix} printf new > f")
    assert await asyncio.to_thread((root / changed).read_bytes) == b"new"
    if prefix == "cd sub &&":
        expected = {str(root / changed)}
        assert tracker.get_rollback_plan_for_turns({1}).paths == expected
        await asyncio.to_thread(tracker.rollback_turns, {1})
        assert not await asyncio.to_thread((root / "sub/inner").exists)
        for file in ("f", "sub/f"):
            assert await asyncio.to_thread((root / file).read_bytes) == file.encode()
        return
    before = {
        name: (
            await asyncio.to_thread((root / name).read_bytes) if await asyncio.to_thread((root / name).exists) else None
        )
        for name in ("f", "sub/f", "sub/inner", "log")
    }
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated
    plan = tracker.get_rollback_plan_for_turns({1})
    expected_paths = {str(root / "log")} if "> log" in prefix else set()
    assert plan.paths == expected_paths
    expected_exclusions = {str(root / changed)}
    if ">|inner" in prefix:
        expected_exclusions.add(str(root / "sub/inner"))
    elif prefix.startswith("("):
        expected_exclusions.add(str(root / "sub/f"))
    assert {
        path for path, reason in plan.exclusions if reason is RollbackExclusionReason.UNVERIFIED_CONTENT
    } == expected_exclusions
    recovery = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, plan=plan, recovery_paths=recovery)
    assert await asyncio.to_thread((root / "f").read_bytes) == before["f"]
    assert await asyncio.to_thread((root / "sub/f").read_bytes) == before["sub/f"]
    if before["sub/inner"] is None:
        assert not await asyncio.to_thread((root / "sub/inner").exists)
    else:
        assert await asyncio.to_thread((root / "sub/inner").read_bytes) == before["sub/inner"]
    assert not await asyncio.to_thread((root / "log").exists)
    recovered = {p.read_bytes() for folder in recovery for p in Path(folder).glob("[0-9]*")}
    for file in ("f", "sub/f"):
        if before[file] != file.encode():
            assert file.encode() in recovered


@pytest.mark.skipif(get_platform().is_windows, reason="Bash output redirection")
async def test_unbacked_move_does_not_protect_redirected_output(tmp_path: Path) -> None:
    root = tmp_path / "work"
    await asyncio.to_thread(root.mkdir)
    payload = b"\x89PNG\r\n\x1a\n"
    await asyncio.to_thread((root / "a").write_bytes, payload)
    await asyncio.to_thread((root / "b").write_bytes, b"old destination")
    await asyncio.to_thread((root / "out").write_bytes, b"old output")
    command = "mv a b >& out"
    tracker = await _run_and_reopen(root, command, "/bin/bash", "-c", command, shell="bash")
    assert await asyncio.to_thread((root / "out").read_bytes) == b""
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated
    plan = tracker.get_rollback_plan()
    assert dict(plan.exclusions)[str(root / "out")] is RollbackExclusionReason.UNVERIFIED_CONTENT
    assert dict(plan.exclusions)[str(root / "b")] is RollbackExclusionReason.MOVE_POISONED
    recovery = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, plan=plan, recovery_paths=recovery)
    assert await asyncio.to_thread((root / "out").read_bytes) == b""
    assert await asyncio.to_thread((root / "b").read_bytes) == payload
    recovered = {p.read_bytes() for folder in recovery for p in Path(folder).glob("[0-9]*")}
    assert b"old output" in recovered
    assert b"old destination" in recovered


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell glob expansion")
@pytest.mark.parametrize(
    "transfer",
    [
        "mv src tmp && mv tmp/nested/*.txt final/",
        "false && mkdir mid; mv src tmp && mv tmp/nested mid && mv mid/*.txt final/",
        "rmdir mid && mv src tmp && mv tmp/nested mid && mv mid/*.txt final/",
        "mkdir mid && mv src tmp && mv tmp/* mid && mv mid/nested/*.txt final/",
        "mv src tmp && mv tmp/*/*.txt final/",
        "mv src alias/ && mv alias/src/nested/*.txt final/",
        "mv src tmp && mv tmp/nested/x.txt alias/ && mv alias/*.txt final/",
        "false && mkdir tmp; mv src tmp && mv tmp/nested/*.txt final/",
        "mkdir tmp && false && rmdir tmp; mv src tmp && mv tmp/src/nested/*.txt final/",
        "mv src tmp && cd tmp && mv nested/*.txt ../final/ && cd ..",
        "mv src tmp && mkdir stage && mv tmp/nested/*.txt stage/ && mv stage/*.txt final/",
        "mv src tmp && mv tmp/nested/*.txt final/renamed",
        "mv final landing && mv src tmp && mv tmp/nested/*.txt landing",
        "cp -R src tmp && rm -r src && mv tmp/nested/*.txt final/",
        "mkdir tmp && mv src/nested tmp/ && mv tmp/nested/*.txt final/",
    ],
)
async def test_later_transfer_uses_files_introduced_by_an_earlier_transfer(tmp_path: Path, transfer: str) -> None:
    root, other = tmp_path / "project", tmp_path / "other"
    source = other / "src/nested/x.txt"
    final = other / "final"
    await asyncio.to_thread(root.mkdir)
    await asyncio.to_thread(source.parent.mkdir, parents=True)
    await asyncio.to_thread(source.write_bytes, b"only copy")
    await asyncio.to_thread(final.mkdir)
    if transfer.startswith("rmdir mid"):
        await asyncio.to_thread((other / "mid").mkdir)
    if "alias/" in transfer:
        await asyncio.to_thread((other / "real").mkdir)
        await asyncio.to_thread(symlink_or_skip, other / "alias", Path("real"), target_is_directory=True)
    if transfer.startswith("mv final "):
        final = other / "landing"
    tracker = await _run_and_reopen(root, f"cd ../other && {transfer} && touch {final.name}/generated.txt")
    target = final / ("renamed" if transfer.endswith("renamed") else "x.txt")
    assert await asyncio.to_thread(target.read_bytes) == b"only copy"
    results = await asyncio.to_thread(tracker.rollback_turns, {1})
    assert all(row.ok for row in results)
    assert not await asyncio.to_thread((final / "generated.txt").exists)
    copies = await asyncio.to_thread(lambda: [file.read_bytes() for file in (source, target) if file.exists()])
    assert copies == [b"only copy"]


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell control operators")
@pytest.mark.parametrize(
    ("command", "landing"),
    [
        ("mv src tmp && mv tmp/nested final", "final"),
        ("false && mkdir final; mv src tmp && mv tmp/nested final", "final"),
        ("mv stage old && mv src tmp && mv tmp/nested stage", "stage"),
        ("mv src tmp && mv tmp/nested final && mv final src", "src"),
        ("false && mkdir final; cp -R src/nested final && rm -r src", "final"),
        ("mv src tmp && mv tmp/nested stage && touch stage/x", "stage/nested"),
        ("mv src stage && mkdir src", "stage/src/nested"),
    ],
)
async def test_chained_transfer_checks_the_landing_after_directory_reuse(
    tmp_path: Path, command: str, landing: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, other = tmp_path / "project", tmp_path / "other"
    source = other / "src/nested"

    def prepare() -> None:
        root.mkdir()
        (source / "nested").mkdir(parents=True)
        (source / "x").write_bytes(b"only copy")
        (source / "nested/child").write_bytes(b"child")
        (other / "stage").mkdir()

    await asyncio.to_thread(prepare)
    if command.endswith("mkdir src"):
        # A volume without inode numbers reports the same zero for every entry.
        def no_inode(path: str) -> tuple[int, int] | None:
            return (1, 0) if os.path.lexists(path) else None

        monkeypatch.setattr(pipeline, "_entry_id", no_inode)
    tracker = await _run_and_reopen(root, f"cd ../other && {command}")
    target = other / landing
    assert await asyncio.to_thread((target / "x").read_bytes) == b"only copy"
    results = await asyncio.to_thread(tracker.rollback_turns, {1})
    assert all(row.ok for row in results)

    def copies(name: str) -> list[bytes]:
        return [p.read_bytes() for p in (source / name, target / name) if p.exists()]

    assert await asyncio.to_thread(copies, "x") == [b"only copy"]
    assert await asyncio.to_thread(copies, "nested/child") == [b"child"]
    if landing == "stage/nested":
        assert not await asyncio.to_thread((other / "stage/x").exists)


@pytest.mark.parametrize("case", ["blocked", "destination_only", "source_only", "already_restored", "success"])
async def test_reopened_git_move_waits_for_original(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], case: str
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    original, moved, other = (repo / name for name in ("a", "b", "other"))
    original.write_bytes(b"baseline")
    _git(repo, "add", "a")
    _git(repo, "commit", "-m", "baseline")
    original.write_bytes(b"user draft")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(
        tracker, "git_bash", {"command": "git mv a b && printf 'user draft' > other"}, "mv", True, str(repo)
    )
    _git(repo, "mv", "a", "b")
    other.write_bytes(b"user draft")
    await finalize_mutation_tracking(tracker, ctx, "mv")
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    if case == "blocked":
        original.mkdir()
        (original / "keep").write_bytes(b"unrelated")
    elif case == "already_restored":
        original.write_bytes(b"user draft")
    only = {"destination_only": {str(moved), str(other)}, "source_only": {str(original), str(other)}}.get(case)
    plan = tracker.get_rollback_plan_for_turns({1})
    results = tracker.rollback_turns({1}, plan=plan, only_paths=only)
    assert [r.path for r in results] == [path for path, _ in plan.selected_entries(only)]
    assert not other.exists()
    if case == "blocked":
        assert (original / "keep").read_bytes() == b"unrelated"
    elif case == "destination_only":
        assert not original.exists()
    else:
        assert original.read_bytes() == b"user draft"
    if case in {"blocked", "destination_only", "source_only"}:
        assert moved.read_bytes() == b"user draft"
    else:
        assert not moved.exists()
    expected_failed = {"blocked": {str(original), str(moved)}, "destination_only": {str(moved)}}
    assert {r.path for r in results if not r.ok} == expected_failed.get(case, set())


@pytest.mark.parametrize("mode", ["same_turn", "combined", "successive", "workflow"])
async def test_chained_moves_follow_selected_rollback_window(tmp_path: Path, mode: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    a, b, c = (root / name for name in "abc")
    a.write_bytes(b"only copy")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    if mode == "workflow":
        tracker.start_workflow_run("move")
    else:
        tracker.start_turn(1)
    for source, dest in ((a, b), (b, c)):
        if source == b and mode in {"combined", "successive"}:
            tracker.start_turn(2)
        command = f"mv {source.name} {dest.name}"
        ctx = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "mv", True, str(root))
        source.rename(dest)
        await finalize_mutation_tracking(tracker, ctx, "mv")
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    a.mkdir()
    if mode == "successive":
        assert all(r.ok for r in tracker.rollback_turns({2}))
        assert b.read_bytes() == b"only copy" and not c.exists()
        tracker = MutationTracker.deserialize(tracker.serialize(), store)
    if mode == "workflow":
        plan = tracker.get_rollback_plan_for_periods({WorkflowRunScope("move")})
        results = tracker.restore_files(plan)
    else:
        results = tracker.rollback(2 if mode == "combined" else 1)
    survivor = b if mode == "successive" else c
    assert survivor.read_bytes() == b"only copy"
    assert {r.path for r in results if not r.ok} == {str(a), str(survivor)}


async def test_move_with_redirected_parent_does_not_unlink_the_restored_file(tmp_path: Path) -> None:
    root = tmp_path / "work"
    source, moved = root / "old" / "item", root / "new" / "item"
    source.parent.mkdir(parents=True)
    moved.parent.mkdir()
    source.write_bytes(b"only copy")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(
        tracker, "shell", {"command": "mv old/item new/item"}, "move", True, str(root)
    )
    source.rename(moved)
    await finalize_mutation_tracking(tracker, ctx, "move")
    preview = tracker.get_rollback_plan()
    source.parent.rmdir()
    symlink_or_skip(source.parent, moved.parent, target_is_directory=True)
    assert dict(tracker.get_rollback_plan().exclusions)[str(moved)] is RollbackExclusionReason.MOVE_POISONED
    results = tracker.rollback_turns({1}, plan=preview)
    assert moved.read_bytes() == b"only copy"
    assert any(r.path == str(moved) and not r.ok for r in results)


@pytest.mark.skipif(get_platform().is_windows, reason="Bash filename expansion")
@pytest.mark.parametrize("limit", [0, 32768])
async def test_dotglob_keeps_hidden_source(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, limit: int) -> None:
    monkeypatch.setattr(pipeline, "_MAX_TRANSFER_NAMES", limit)
    root = tmp_path / "work"
    source = root / "src/.env"
    target = root / "out/.env"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"only copy")
    target.parent.mkdir()
    command = "GLOBIGNORE=ignore; mv src/* out/ && touch separate"
    tracker = await _run_and_reopen(root, command, "/bin/bash", "-c", command)
    tracker.rollback_turns({1})
    assert [f.read_bytes() for f in (source, target) if f.exists()] == [b"only copy"]
    assert not (root / "separate").exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX compound command")
@pytest.mark.parametrize("operand", ["via/file.txt", "via/*.txt", "v*/file.txt"])
@pytest.mark.parametrize("cleanup", ["", " && unlink via"])
async def test_new_alias_cannot_authorize_deleting_a_moved_file(tmp_path: Path, operand: str, cleanup: str) -> None:
    root = tmp_path / "project/work"
    (root / "src").mkdir(parents=True)
    (root / "src/file.txt").write_bytes(b"only copy")
    (root / "dst").mkdir()
    command = f"cd work && ln -s src via && mv {operand} dst/{cleanup} && touch dst/separate"
    tracker = await _run_and_reopen(root.parent, command)
    assert tracker.current_turn is not None and tracker.current_turn.detection_truncated
    tracker.rollback_turns({1})
    assert (root / "dst/file.txt").read_bytes() == b"only copy"
    assert not (root / "dst/separate").exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory links")
@pytest.mark.parametrize(
    "command",
    [
        "ln -s . alias && ln -s src alias/via && mv via/file.txt dst/",
        "mkdir links && cd links && ln -s ../src && mv src/file.txt ../dst/",
        "mkdir links && ln -s ../src links && mv links/src/file.txt dst/",
    ],
)
async def test_link_created_through_another_path(tmp_path: Path, command: str) -> None:
    root = tmp_path / "project/work"
    (root / "src").mkdir(parents=True)
    (root / "src/file.txt").write_bytes(b"only copy")
    (root / "dst").mkdir()
    tracker = await _run_and_reopen(root.parent, f"cd work && {command}")
    tracker.rollback_turns({1})
    assert (root / "dst/file.txt").read_bytes() == b"only copy"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory links")
@pytest.mark.parametrize("operand", ["file.txt", "*.txt"])
async def test_replaced_source_directory_cannot_prove_absence(tmp_path: Path, operand: str) -> None:
    root = tmp_path / "work"
    for name in ("via", "src", "dst"):
        (root / name).mkdir(parents=True)
    (root / "src/file.txt").write_bytes(b"only copy")
    command = f"rmdir via && ln -s src via && mv via/{operand} dst/ && unlink via"
    tracker = await _run_and_reopen(root, command)
    tracker.rollback_turns({1})
    assert (root / "dst/file.txt").read_bytes() == b"only copy"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX compound command")
@pytest.mark.parametrize("setup", ["", "mkdir other && ln -s ../dst other/tmp && "])
async def test_moving_a_new_temporary_file_is_still_reversible(tmp_path: Path, setup: str) -> None:
    root = tmp_path / "work"
    (root / "dst").mkdir(parents=True)
    tracker = await _run_and_reopen(root, f"{setup}mkdir tmp && touch tmp/file.txt && mv tmp/file.txt dst/")
    assert (root / "dst/file.txt").exists()
    tracker.rollback_turns({1})
    assert not (root / "dst/file.txt").exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory copy")
@pytest.mark.parametrize("remove", [True, False])
@pytest.mark.parametrize("alias", ["source", "destination", "neither"])
async def test_copy_directory_contents_uses_observed_directory(tmp_path: Path, remove: bool, alias: str) -> None:
    root = tmp_path / "project/work"
    (root / "input").mkdir(parents=True)
    (root / "input/x").write_bytes(b"original")
    (root / "real").mkdir()
    source, destination = "input", "real"
    if alias == "destination":
        symlink_or_skip(root / "output", Path("real"), target_is_directory=True)
        destination = "output"
    elif alias == "source":
        symlink_or_skip(root / "via", Path("input"), target_is_directory=True)
        source = "via"
    command = f"cd work && cp -R {source}/. {destination}/"
    if remove:
        command += " && rm -r input/*"
    tracker = await _run_and_reopen(root.parent, command + " && touch real/separate")
    assert (root / "real/x").read_bytes() == b"original"
    tracker.rollback_turns({1})
    assert (root / "input/x").read_bytes() == b"original"
    assert not (root / "real/x").exists()
    assert not (root / "real/separate").exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory copy")
@pytest.mark.parametrize("files, size, fits", [(2, 64, False), (10, 8, False), (3, 11, True)])
async def test_copy_then_remove_uses_only_spare_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, files: int, size: int, fits: bool
) -> None:
    root = tmp_path / "work"
    for name in ("src", "out"):
        (root / name).mkdir(parents=True)
    (root / "src/x").write_bytes(b"new")
    (root / "out/y").write_bytes(b"keep")
    (root / "out/z").write_bytes(b"safe")
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", files)
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_BYTES", size)
    tracker = await _run_and_reopen(root, "cp -R src/./ out/ && rm -r src/* && rm out/[yz]")
    assert not (root / "out/y").exists()
    tracker.rollback_turns({1})
    assert (root / "out/y").read_bytes() == b"keep"
    assert (root / "out/z").read_bytes() == b"safe"
    assert (root / ("src/x" if fits else "out/x")).read_bytes() == b"new"
    assert not (root / ("out/x" if fits else "src/x")).exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory copy")
async def test_copy_then_remove_over_candidate_limit(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = tmp_path / "work"
    (root / "src").mkdir(parents=True)
    (root / "out").mkdir()
    for name in ("c", "b", "a"):
        (root / "src" / name).write_bytes(name.encode())
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 2)
    tracker = await _run_and_reopen(root, "cp -R src/. out/ && rm src/*")
    assert tracker.current_turn is not None and tracker.current_turn.detection_truncated
    tracker.rollback_turns({1})
    assert {p.name: p.read_bytes() for p in (root / "src").iterdir()} == {"a": b"a", "b": b"b"}
    assert {p.name: p.read_bytes() for p in (root / "out").iterdir()} == {"c": b"c"}


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory copy")
@pytest.mark.parametrize("other", ["link", "large", "binary", "one_slot"])
async def test_copy_then_remove_uses_spare_capacity_for_small_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, other: str
) -> None:
    root = tmp_path / "work"
    (root / "src").mkdir(parents=True)
    (root / "out").mkdir()
    (root / "out/keep").write_bytes(b"prior")
    (root / "src/x").write_bytes(b"small")
    extra = root / "src/a"
    if other == "link":
        symlink_or_skip(extra, Path("x"))
    else:
        extra.write_bytes(bytes(40) if other == "binary" else b"large text")
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 3 if other == "large" else 2)
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_BYTES", 10 if other == "large" else 100)
    tracker = await _run_and_reopen(root, "cp -R src/. out/ && rm src/* && rm out/[k]eep")
    tracker.rollback_turns({1})
    assert (root / "out/keep").read_bytes() == b"prior"
    assert (root / "src/x").read_bytes() == b"small"
    assert not (root / "out/x").exists()
    if other == "link":
        assert (root / "out/a").readlink() == Path("x")
    else:
        assert (root / "out/a").read_bytes() == (bytes(40) if other == "binary" else b"large text")


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory copy")
async def test_copy_then_remove_restores_overwritten_destination(tmp_path: Path) -> None:
    root = tmp_path / "work"
    for name in ("src", "out"):
        (root / name).mkdir(parents=True)
    (root / "src/x").write_bytes(b"source")
    (root / "out/x").write_bytes(b"prior")
    symlink_or_skip(root / "alias", Path("out"), target_is_directory=True)
    tracker = await _run_and_reopen(root, "cp -R src/. alias/ && rm -r src/* && unlink alias")
    assert (root / "out/x").read_bytes() == b"source"
    tracker.rollback_turns({1})
    assert (root / "src/x").read_bytes() == b"source"
    assert (root / "out/x").read_bytes() == b"prior"
    assert (root / "alias").is_symlink()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory copy")
async def test_copy_source_replaced_by_directory_does_not_expand_rollback(tmp_path: Path) -> None:
    root = tmp_path / "work"
    (root / "src").mkdir(parents=True)
    (root / "src/x").write_bytes(b"source")
    (root / "out").mkdir()
    (root / "only").write_bytes(b"unrelated")
    tracker = await _run_and_reopen(root, "cp -R src/. out/ && rm src/* && mkdir src/x && sh -c 'mv only src/x/only'")
    tracker.rollback_turns({1})
    assert (root / "src/x/only").read_bytes() == b"unrelated"
    assert (root / "out/x").read_bytes() == b"source"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory copy")
async def test_copy_then_remove_keeps_unbacked_binary(tmp_path: Path) -> None:
    root = tmp_path / "work"
    (root / "src").mkdir(parents=True)
    (root / "out").mkdir()
    (root / "src/x").write_bytes(b"original")
    binary = b"\x89PNG\r\n\x1a\n" + bytes(512)
    (root / "src/image").write_bytes(binary)
    tracker = await _run_and_reopen(root, "cp -R src/. out/ && rm src/*")
    assert tracker.current_turn is not None and tracker.current_turn.detection_truncated
    tracker.rollback_turns({1})
    assert (root / "src/x").read_bytes() == b"original"
    assert not (root / "out/x").exists()
    assert (root / "out/image").read_bytes() == binary


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory copy")
@pytest.mark.parametrize("first", ["touch src/x", "chmod 644 src/x", "printf edited > src/x"])
async def test_copy_then_remove_reuses_same_turn_backup(tmp_path: Path, first: str) -> None:
    root = tmp_path / "work"
    (root / "src").mkdir(parents=True)
    (root / "out").mkdir()
    (root / "src/x").write_bytes(b"original")
    (root / "src/x").chmod(0o644)
    tracker = await _run_and_reopen(root, (first, "cp -R src/. out/ && rm src/*"))
    assert tracker.current_turn is not None and not tracker.current_turn.detection_truncated
    tracker.rollback_turns({1})
    assert (root / "src/x").read_bytes() == b"original"
    assert not (root / "out/x").exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory links")
@pytest.mark.parametrize("existing_link", [True, False])
@pytest.mark.parametrize("existing_dest", [True, False])
@pytest.mark.parametrize("operand", ["via", "via/", "via/./"])
async def test_copy_through_directory_link_preserves_only_copy(
    tmp_path: Path, existing_link: bool, existing_dest: bool, operand: str
) -> None:
    root = tmp_path / "project/work"
    (root / "src").mkdir(parents=True)
    (root / "src/x").write_bytes(b"unique")
    if existing_dest:
        (root / "out").mkdir()
    if existing_link:
        symlink_or_skip(root / "via", Path("src"), target_is_directory=True)
    setup = "" if existing_link else "ln -s src via && "
    tracker = await _run_and_reopen(root.parent, f"cd work && {setup}cp -RL {operand} out && rm -r via/*")
    landed = list((root / "out").rglob("x"))
    assert len(landed) == 1 and not (root / "src/x").exists()
    tracker.rollback_turns({1})
    assert [p.read_bytes() for p in [root / "src/x", *landed] if p.exists()] == [b"unique"]


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory copy")
async def test_copy_then_remove_rejects_stale_same_turn_backup(tmp_path: Path) -> None:
    root = tmp_path / "work"
    (root / "src").mkdir(parents=True)
    (root / "out").mkdir()
    (root / "src/x").write_bytes(b"original")
    tracker = await _run_and_reopen(
        root, ("chmod 644 src/x", """sh -c 'printf %s "$1" > src/x' sh external""", "cp -R src/. out/ && rm src/*")
    )
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and all(row.tool_call_id != "1" for row in turn.mutations)
    tracker.rollback_turns({1})
    assert (root / "out/x").read_bytes() == b"external"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX expansion")
@pytest.mark.parametrize(
    "suffix, selected", [("true", False), ("rm -f 'src/*'", False), (r"rm -f src/\*", False), ('rm "src"/*', True)]
)
async def test_only_active_removal_glob_backs_up_visible_copy_sources(
    tmp_path: Path, suffix: str, selected: bool
) -> None:
    (tmp_path / "src").mkdir()
    (tmp_path / "out").mkdir()
    source = tmp_path / "src/x"
    hidden = tmp_path / "src/.private"
    source.write_bytes(b"source")
    hidden.write_bytes(b"private")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    command = f"cp -R src/. out/ && {suffix}"
    ctx = await prepare_mutation_tracking(tracker, "bash", {"command": command}, "copy", True, str(tmp_path))
    try:
        assert ctx.shell_capture is not None
        assert (str(source) in ctx.shell_capture.before) is selected
        assert str(hidden) not in ctx.shell_capture.before
    finally:
        await finalize_mutation_tracking(tracker, ctx, "copy")


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX expansion")
@pytest.mark.parametrize("operand", ["[ab].txt", "'[ab].txt'", r"\[ab\].txt", '"[ab]".txt', "'[ab]'*.txt"])
@pytest.mark.parametrize("matched", [True, False])
async def test_glob_and_literal_file(tmp_path: Path, operand: str, matched: bool) -> None:
    root = tmp_path / "project/work"
    (root / "src").mkdir(parents=True)
    (root / "dst").mkdir()
    names = ("a.txt", "[ab].txt") if matched else ("[ab].txt",)
    for name in names:
        (root / "src" / name).write_bytes(name.encode())
    tracker = await _run_and_reopen(root.parent, f"cd work && mv src/{operand} dst/")
    moved = "a.txt" if matched and operand == "[ab].txt" else "[ab].txt"
    assert (root / "dst" / moved).read_bytes() == moved.encode()
    tracker.rollback_turns({1})
    for name in names:
        assert (root / "src" / name).read_bytes() == name.encode()
    assert not list((root / "dst").iterdir())


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX compound command")
@pytest.mark.parametrize(
    "command",
    [
        "mv a b && cp -p b a",
        "mv a b && ln b a",
        "mv a b && ln b a && echo edit > a",
        ("echo edit > b", "mv a b && ln b a"),
    ],
)
async def test_recreated_source_only_releases_independent_destination(
    tmp_path: Path, command: str | tuple[str, ...]
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    a, b = root / "a", root / "b"
    a.write_bytes(b"original")
    b.write_bytes(b"prior")
    tracker = await _run_and_reopen(root, command)
    if command == "mv a b && ln b a && echo edit > a":
        turn = tracker.get_turn_mutations(1)
        assert turn is not None and turn.detection_truncated
        plan = tracker.get_rollback_plan()
        assert dict(plan.exclusions)[str(b)] is RollbackExclusionReason.MOVE_POISONED
        recovery = []
        tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
        assert a.read_bytes() == b"original"
        assert b.read_bytes() == b"edit\n"
        assert not a.samefile(b)
        assert any(p.read_bytes() == b"prior" for folder in recovery for p in Path(folder).glob("[0-9]*"))
    else:
        tracker.rollback_turns({1})
        assert a.read_bytes() == b"original"
        assert b.read_bytes() == b"prior"
        assert not a.samefile(b)


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX compound command")
@pytest.mark.parametrize("command", ["mv a b && echo edit >> b", "mv a b", "command mv a b"])
async def test_failed_source_restore_prevents_overwriting_landing(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    a, b = root / "a", root / "b"
    a.write_bytes(b"original")
    b.write_bytes(b"prior")
    tracker = await _run_and_reopen(root, command)
    a.mkdir()
    if command == "mv a b && echo edit >> b":
        turn = tracker.get_turn_mutations(1)
        assert turn is not None and turn.detection_truncated
        plan = tracker.get_rollback_plan()
        assert dict(plan.exclusions)[str(b)] is RollbackExclusionReason.MOVE_POISONED
        recovery = []
        results = tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
        assert b.read_bytes() == b"originaledit\n"
        assert {row.path for row in results if not row.ok} == {str(a)}
        assert any(p.read_bytes() == b"original" for folder in recovery for p in Path(folder).glob("[0-9]*"))
    else:
        results = tracker.rollback_turns({1})
        assert b.read_bytes().startswith(b"original")
        assert {row.path for row in results if not row.ok} == {str(a), str(b)}


@pytest.mark.parametrize("mode", ["complete", "partial", "directory", "copy-error", "cleanup-error", "write-error"])
async def test_swap_before_dependent_delete(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str) -> None:
    from chrys.service.mutations import store

    root = tmp_path / "work"
    a, b, temp, out, other = (root / name for name in ("a", "b", "tmp", "out", "other"))
    await asyncio.to_thread(root.mkdir)
    await asyncio.to_thread(a.write_bytes, b"A")
    await asyncio.to_thread(b.write_bytes, b"B")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)

    def apply(cmd: str) -> None:
        if cmd.startswith("touch"):
            out.touch()
            other.touch()
        elif cmd.startswith("mv a tmp"):
            a.rename(temp)
            b.rename(a)
            temp.rename(b)
        else:
            a.replace(out)
            if mode == "directory":
                a.mkdir()

    for cmd in (
        "touch out other",
        "mv a tmp && mv b a && mv tmp b",
        "mv a out" + (" && mkdir a" if mode == "directory" else ""),
    ):
        ctx = await prepare_mutation_tracking(tracker, "bash", {"command": cmd}, cmd, True, str(root))
        await asyncio.to_thread(apply, cmd)
        await finalize_mutation_tracking(tracker, ctx, cmd)
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    plan = tracker.get_rollback_plan_for_turns({1})
    assert plan.move_sources == {str(a): (str(b),), str(b): (str(a),), str(out): (str(a), str(b))}
    if mode == "write-error":
        write = Path.write_bytes

        def fail_second(path: Path, data: bytes) -> int:
            if path == b:
                raise OSError("write error")
            return write(path, data)

        monkeypatch.setattr(Path, "write_bytes", fail_second)
    if mode in ("copy-error", "cleanup-error"):

        def fail_save(path: Path, payload: bytes, *, create_parents: bool = True) -> None:
            if mode == "cleanup-error":
                (path.parent / "busy").touch()
            raise OSError("disk full")

        monkeypatch.setattr(store, "atomic_write_owner_only_bytes", fail_save)
    selected = plan.paths - {str(b)} if mode == "partial" else plan.paths
    results = await asyncio.to_thread(tracker.rollback_turns, {1}, selected)
    assert {r.path for r in results} == selected
    assert not await asyncio.to_thread(other.exists)
    if mode == "complete":
        assert all(r.ok for r in results)
        assert await asyncio.to_thread(a.read_bytes) == b"A"
        assert await asyncio.to_thread(b.read_bytes) == b"B"
        assert not await asyncio.to_thread(out.exists)
    else:
        assert not any(r.ok for r in results if r.path in (str(b), str(out)))
        assert await asyncio.to_thread(out.read_bytes) == b"B"
        assert await asyncio.to_thread(b.read_bytes) == b"A"
    recovery = get_platform().config_dir / "rollback-recovery"
    if mode in {"directory", "partial"}:
        (folder,) = [Path(r.recovery_path) for r in results if r.recovery_path]
        index = json.loads((folder / "index.json").read_bytes())
        assert {item["path"]: (folder / key).read_bytes() for key, item in index.items()} == {
            str(a): b"A",
            **({str(b): b"B"} if mode == "directory" else {}),
        }
    elif mode == "write-error":
        (folder,) = [Path(r.recovery_path) for r in results if r.recovery_path]
        assert folder.parent == recovery
        index = json.loads(await asyncio.to_thread((folder / "index.json").read_bytes))
        saved = {item["path"]: await asyncio.to_thread((folder / key).read_bytes) for key, item in index.items()}
        assert saved == {str(a): b"A", str(b): b"B"}
    elif mode == "cleanup-error":
        assert tracker.get_turn_mutations(1) is not None
        (leftover,) = await asyncio.to_thread(lambda: list(recovery.iterdir()))
        assert await asyncio.to_thread((leftover / "busy").exists)
        assert not await asyncio.to_thread(a.exists)
        assert any(str(leftover) in r.recovery_error for r in results)
    else:
        assert not await asyncio.to_thread(lambda: list(recovery.glob("*")))


async def test_multiple_sources_have_stable_rollback_order(tmp_path: Path) -> None:
    from dataclasses import asdict

    from chrys.foundation.models.mutation_scope import WorkflowRunScope

    root = tmp_path / "work"
    await asyncio.to_thread(root.mkdir)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_workflow_run("run")
    target = root / "out"
    for name in ("b", "a"):
        src = root / name
        await asyncio.to_thread(src.write_bytes, name.encode())
        cmd = f"mv {name} out"
        ctx = await prepare_mutation_tracking(tracker, "bash", {"command": cmd}, cmd, True, str(root))
        await asyncio.to_thread(src.replace, target)
        await finalize_mutation_tracking(tracker, ctx, cmd)
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    plan = tracker.get_rollback_plan_for_periods({WorkflowRunScope("run")})
    preview = json.loads(json.dumps(asdict(plan), sort_keys=True, default=str))
    assert preview["move_sources"] == {str(target): [str(root / "a"), str(root / "b")]}
    await asyncio.to_thread(tracker.restore_files, plan)
    for name in ("a", "b"):
        assert await asyncio.to_thread((root / name).read_bytes) == name.encode()
    assert not await asyncio.to_thread(target.exists)


@pytest.mark.parametrize("tool", ["shell", "write_file"])
@pytest.mark.parametrize("overwrite", [False, True])
async def test_same_turn_edit_restores_unbacked_landing(tmp_path: Path, tool: str, overwrite: bool) -> None:
    root = tmp_path / "project"
    src = root / "src/nested/file"
    dst = root / "final"
    await asyncio.to_thread(src.parent.mkdir, parents=True)
    await asyncio.to_thread(src.write_bytes, b"only copy")
    if overwrite:
        await asyncio.to_thread(dst.write_bytes, b"prior")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    move = {"command": "mv src tmp && mv tmp/nested/file final"}
    ctx = await prepare_mutation_tracking(tracker, "shell", move, "move", True, str(root))
    await asyncio.to_thread((root / "src").rename, root / "tmp")
    await asyncio.to_thread((root / "tmp/nested/file").replace, dst)
    await finalize_mutation_tracking(tracker, ctx, "move")
    args = {"command": "printf edited > final"} if tool == "shell" else {"path": str(dst)}
    ctx = await prepare_mutation_tracking(tracker, tool, args, "edit", tool == "shell", str(root))
    await asyncio.to_thread(dst.write_bytes, b"edited")
    await finalize_mutation_tracking(tracker, ctx, "edit")
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread(dst.read_bytes) == b"only copy"
    if overwrite:
        (folder,) = (get_platform().config_dir / "rollback-recovery").iterdir()
        assert (folder / "0").read_bytes() == b"prior"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX subshell syntax")
@pytest.mark.parametrize(
    "command",
    [
        "(cd a && (cd b && mv x y)) && printf new > f",
        "(cd a; (cd b; mv x y) > inner) > outer; printf new > f",
        "cd absent && (cd a; true) || printf new > f",
        "true || (cd a; false) && printf new > f",
    ],
)
async def test_nested_scope_restores_outer_directory(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    src = root / "a/b/x"
    await asyncio.to_thread(src.parent.mkdir, parents=True)
    await asyncio.to_thread(src.write_bytes, b"inner")
    await asyncio.to_thread((root / "f").write_bytes, b"outer")
    tracker = await _run_and_reopen(root, command)
    assert await asyncio.to_thread((root / "f").read_bytes) == b"new"
    if "mv" in command:
        assert not await asyncio.to_thread(src.exists)
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated
    plan = tracker.get_rollback_plan_for_turns({1})
    assert dict(plan.exclusions)[str(root / "f")] is RollbackExclusionReason.UNVERIFIED_CONTENT
    recovery = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, plan=plan, recovery_paths=recovery)
    assert await asyncio.to_thread(src.read_bytes) == b"inner"
    assert await asyncio.to_thread((root / "f").read_bytes) == b"new"
    assert any(p.read_bytes() == b"outer" for folder in recovery for p in Path(folder).glob("[0-9]*"))
    for name in ("a/b/y", "a/inner", "outer"):
        assert not await asyncio.to_thread((root / name).exists)


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX glob expansion")
@pytest.mark.parametrize("command", ["mv l*/*.txt out/", "mv real/*.txt alias/", "mv real/* out/"])
async def test_glob_through_directory_link(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    src = root / "real/x.txt"
    await asyncio.to_thread(src.parent.mkdir, parents=True)
    await asyncio.to_thread(src.write_bytes, b"original")
    await asyncio.to_thread((root / "out").mkdir)
    await asyncio.to_thread(symlink_or_skip, root / "link", Path("real"), target_is_directory=True)
    await asyncio.to_thread(symlink_or_skip, root / "alias", Path("out"), target_is_directory=True)
    await asyncio.to_thread(symlink_or_skip, root / "real/ref", Path("x.txt"))
    tracker = await _run_and_reopen(root, command)
    assert await asyncio.to_thread((root / "out/x.txt").read_bytes) == b"original"
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread(src.read_bytes) == b"original"
    assert await asyncio.to_thread((root / "real/ref").readlink) == Path("x.txt")
    assert not await asyncio.to_thread(lambda: list((root / "out").iterdir()))


@pytest.mark.parametrize("commands", [("a tmp", "b a", "tmp b"), ("b c", "a b")])
async def test_move_dependencies_across_calls(tmp_path: Path, commands: tuple[str, ...]) -> None:
    root = tmp_path / "work"
    root.mkdir()
    for name in "ab":
        (root / name).write_bytes(name.encode())
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    for pair in commands:
        source, target = pair.split()
        ctx = await prepare_mutation_tracking(tracker, "shell", {"command": f"mv {pair}"}, pair, True, str(root))
        (root / source).rename(root / target)
        await finalize_mutation_tracking(tracker, ctx, pair)
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    assert all(r.ok for r in tracker.rollback_turns({1}))
    assert {item.name: item.read_bytes() for item in root.iterdir()} == {"a": b"a", "b": b"b"}


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell expansion")
@pytest.mark.parametrize("operand", ["[id]", "'[id]'"])
async def test_glob_with_literal_directory_of_the_same_name(tmp_path: Path, operand: str) -> None:
    root = tmp_path / "work"
    for name in ("[id]", "d", "archive"):
        (root / name).mkdir(parents=True)
        if name != "archive":
            (root / name / "f.txt").write_bytes(name.encode())
    tracker = await _run_and_reopen(root, f"mv {operand}/*.txt archive/")
    tracker.rollback_turns({1})
    for name in ("[id]", "d"):
        assert (root / name / "f.txt").read_bytes() == name.encode()
    assert not (root / "archive/f.txt").exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell expansion")
async def test_glob_does_not_block_unrelated_hidden_creation(tmp_path: Path) -> None:
    root = tmp_path / "work"
    (root / "src").mkdir(parents=True)
    (root / "dst").mkdir()
    for name in ("f", ".env"):
        (root / "src" / name).write_bytes(name.encode())
    tracker = await _run_and_reopen(root, "mv src/* dst && touch dst/.env")
    tracker.rollback_turns({1})
    assert not list((root / "dst").iterdir())
    for name in ("f", ".env"):
        assert (root / "src" / name).read_bytes() == name.encode()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell hard links")
async def test_preexisting_hard_link_is_not_split(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    a, b = root / "a", root / "b"
    a.write_bytes(b"original")
    b.hardlink_to(a)
    tracker = await _run_and_reopen(root, "printf edit > b")
    tracker.rollback_turns({1})
    assert a.samefile(b) and a.read_bytes() == b"original"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell hard links")
@pytest.mark.parametrize("command", ["printf edit > out", "printf edit >> out", "cp dest out"])
@pytest.mark.parametrize("workflow", [False, True])
@pytest.mark.parametrize("cross_directory", [False, True])
async def test_incomplete_hardlink_group_reports_partial_restore(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, command: str, workflow: bool, cross_directory: bool
) -> None:
    root = tmp_path / "work"
    (root / "sub").mkdir(parents=True)
    target = root / "out"
    target.write_bytes(b"old")
    (root / "dest").write_bytes(b"other")
    peer = (root / "sub" if cross_directory else root) / "link"
    peer.hardlink_to(target)
    if not cross_directory:
        # Model the bounded sibling walk returning no complete inventory.
        from chrys.service.mutations import store

        monkeypatch.setattr(store, "shared_names", create_autospec(store.shared_names, return_value=None))
    tracker = await _run_and_reopen(root, command, workflow=workflow)
    written = peer.read_bytes()
    assert written != b"old"
    plan = tracker.get_rollback_plan_for_periods({WorkflowRunScope("run")}) if workflow else tracker.get_rollback_plan()
    assert "detection_incomplete" in {warning.code for warning in plan.warnings}
    recovery = []
    if workflow:
        tracker.restore_files(plan, recovery_paths=recovery)
    else:
        tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
    assert target.read_bytes() == b"old"
    assert peer.read_bytes() == written
    assert any(p.read_bytes() == b"old" for folder in recovery for p in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell hard links")
@pytest.mark.parametrize("command", ["mv a b && ln b a", "mv a tmp && mv b a && mv tmp b"])
async def test_moved_hard_links_do_not_overwrite_other_names(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    for name in ("a", "b"):
        (root / name).write_bytes(name.encode())
        (root / f"{name}2").hardlink_to(root / name)
    tracker = await _run_and_reopen(root, command)
    tracker.rollback_turns({1})
    for name in ("a", "b"):
        assert (root / name).read_bytes() == (root / f"{name}2").read_bytes() == name.encode()


@pytest.mark.skipif(get_platform().is_windows, reason="requires POSIX Git stat identities")
@pytest.mark.parametrize("command", ["echo edit > b", "echo edit > 'b\nname'", "ln -f a b", "ln -f a b && git add b"])
async def test_git_only_edit_preserves_existing_links_but_not_new_links(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], command: str
) -> None:
    existing = command.startswith("echo")
    root = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    a, b = root / "a", root / ("b\nname" if "\n" in command else "b")
    b.write_bytes(b"B")
    if existing:
        a.hardlink_to(b)
    else:
        a.write_bytes(b"A")
    await asyncio.to_thread(_git, root, "add", b.name)
    await asyncio.to_thread(_git, root, "commit", "-m", "original")
    tracker = await _run_and_reopen(root, f'sh -c "{command}"')
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated
    plan = tracker.get_rollback_plan()
    recovery = []
    tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
    assert b.read_bytes() == (b"edit\n" if existing else b"A")
    assert a.read_bytes() == (b"edit\n" if existing else b"A")
    assert a.samefile(b)
    assert any(p.read_bytes() == b"B" for folder in recovery for p in Path(folder).glob("[0-9]*"))
    if existing:
        assert dict(plan.exclusions)[str(a)] is RollbackExclusionReason.UNVERIFIED_CONTENT
        assert dict(plan.exclusions)[str(b)] is RollbackExclusionReason.UNVERIFIED_CONTENT
        assert plan.paths == set()
    else:
        assert dict(plan.exclusions)[str(b)] is RollbackExclusionReason.UNVERIFIED_CONTENT
        assert plan.paths == {str(a)}


def test_failed_hardlink_restore_cleans_temporary_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.service.mutations import store

    work = tmp_path / "work"
    work.mkdir()
    target = work / "target"
    target.write_bytes(b"before")
    snapshots = SnapshotStore(tmp_path / "session")
    snapshot = snapshots.save(str(target), 1)
    target.write_bytes(b"shared")
    (work / "other").hardlink_to(target)
    replace = create_autospec(store.replace_with_retry, side_effect=OSError("replace failed"))
    monkeypatch.setattr(store, "replace_with_retry", replace)
    assert not snapshots.restore(snapshot).ok
    replace.assert_called_once()
    assert {p.name: p.read_bytes() for p in work.iterdir()} == {"target": b"shared", "other": b"shared"}


async def test_git_snapshot_cannot_write_through_a_later_link(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path]
) -> None:
    root = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    a, b = root / "a", root / "b"
    a.write_bytes(b"A")
    b.write_bytes(b"B")
    await asyncio.to_thread(_git, root, "add", "a", "b")
    await asyncio.to_thread(_git, root, "commit", "-m", "originals")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    for turn, cmd in enumerate(("""sh -c "echo intermediate > b" """, "mv a b && ln b a"), 1):
        tracker.start_turn(turn)
        ctx = await prepare_mutation_tracking(tracker, "bash", {"command": cmd}, str(turn), True, str(root))
        if turn == 1:
            b.write_bytes(b"intermediate")
        else:
            a.replace(b)
            a.hardlink_to(b)
        await finalize_mutation_tracking(tracker, ctx, str(turn))
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    turns = tracker.get_all_turns()
    assert turns and turns[0].detection_truncated
    recovery = []
    results = tracker.rollback_turns({1, 2}, recovery_paths=recovery)
    assert all(r.ok for r in results)
    assert a.read_bytes() == b"A" and b.read_bytes() == b"intermediate"
    assert any(p.read_bytes() == b"B" for folder in recovery for p in Path(folder).glob("[0-9]*"))


async def test_unchanged_write_does_not_release_an_unbacked_move(tmp_path: Path) -> None:
    root = tmp_path / "work"
    src, dst = root / "src/nested/f", root / "b"
    src.parent.mkdir(parents=True)
    src.write_bytes(b"only")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    for turn in (1, 2, 3):
        tracker.start_turn(turn)
        if turn == 2:
            args = {"command": "mv src tmp && mv tmp/nested/f b"}
            ctx = await prepare_mutation_tracking(tracker, "bash", args, "move", True, str(root))
            (root / "src").rename(root / "tmp")
            (root / "tmp/nested/f").replace(dst)
            await finalize_mutation_tracking(tracker, ctx, "move")
        else:
            ctx = await prepare_mutation_tracking(tracker, "write_file", {"path": str(dst)}, "write", False, str(root))
            dst.write_bytes(b"old" if turn == 1 else b"only")
            await finalize_mutation_tracking(tracker, ctx, "write")
    dst.write_bytes(b"external")
    assert str(dst) not in tracker.get_rollback_plan_for_turns({1, 2, 3}).paths
    tracker.rollback_turns({1, 2, 3})
    assert dst.read_bytes() == b"external"


@pytest.mark.parametrize("spelling", ["case", "unicode"])
async def test_prior_landing_alias_survives_an_unbacked_glob(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, spelling: str
) -> None:
    import unicodedata

    root = tmp_path / "work"
    src, dest = root / "a/b/incoming", root / "Dist"
    src.mkdir(parents=True)
    dest.mkdir()
    old = "Café.txt"
    name = unicodedata.normalize("NFD", old) if spelling == "unicode" else old
    (src / name).write_bytes(b"only")
    (src / "other").touch()
    path = (root / "dist" if spelling == "case" else dest) / old
    if not path.parent.exists() or not (src / old).exists():
        pytest.skip("requires equivalent path spellings on this volume")
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 1)
    if spelling == "case":
        monkeypatch.setattr(pipeline, "_MAX_TRANSFER_NAMES", 1)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(tracker, "write_file", {"path": str(path)}, "w", False, str(root))
    path.write_bytes(b"first")
    await finalize_mutation_tracking(tracker, ctx, "w")
    tracker.start_turn(2)
    args = {"command": "mv a/b/incoming/* Dist"}
    ctx = await prepare_mutation_tracking(tracker, "bash", args, "mv", True, str(root))
    for item in src.iterdir():
        item.replace(dest / item.name)
    await finalize_mutation_tracking(tracker, ctx, "mv")
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    tracker.rollback_turns({1, 2})
    assert path.read_bytes() == b"only"


@pytest.mark.parametrize("shell", ["cmd", "pwsh"])
def test_windows_quoted_trailing_separator_before_operator(tmp_path: Path, shell: str) -> None:
    from chrys.service.mutations.detector import ShellMutationDetector

    targets, _, _ = ShellMutationDetector.inspect_command(
        r'(cd "sub)\" && echo value > "new file")', str(tmp_path), shell=shell
    )
    assert [path for path, _ in targets] == [os.path.normpath(os.path.join(str(tmp_path), "sub)\\", "new file"))]


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell transfers")
@pytest.mark.parametrize("command", ["cp -R src/. out/ && rm src/*", "mv src/z out/", "cp src/z out/ && rm src/z"])
async def test_displaced_backup_survives_turn_cleanup_and_discard(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    (root / "src").mkdir(parents=True)
    (root / "out").mkdir()
    target = root / "out/z"
    target.write_bytes(b"prior")
    binary = bytes(64)
    (root / "src/z").write_bytes(binary)
    tracker = await _run_and_reopen(root, command)
    recovery_paths = []
    tracker.rollback(recovery_paths=recovery_paths)
    assert target.read_bytes() == binary
    assert tracker.get_snapshot(str(target), 1) is None
    (folder,) = (get_platform().config_dir / "rollback-recovery").iterdir()
    assert recovery_paths == [str(folder)]
    index = json.loads((folder / "index.json").read_bytes())
    assert {item["path"]: (folder / key).read_bytes() for key, item in index.items()} == {str(target): b"prior"}


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory copy")
@pytest.mark.parametrize("kind", ["link", "oversize"])
async def test_filter_ineligible_before_candidate_limit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    root = tmp_path / "work"
    (root / "src").mkdir(parents=True)
    (root / "out").mkdir()
    (root / "out/z").write_bytes(b"prior")
    (root / "src/z").write_bytes(b"source")
    for name in ("a", "b"):
        extra = root / "src" / name
        if kind == "link":
            symlink_or_skip(extra, Path("z"))
        else:
            extra.write_bytes(b"x" * 101)
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 2)
    tracker = await _run_and_reopen(root, "cp -R src/. out/ && rm src/*", policy=SnapshotPolicy(max_file_bytes=100))
    tracker.rollback_turns({1})
    assert (root / "out/z").read_bytes() == b"prior"
    assert (root / "src/z").read_bytes() == b"source"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX glob expansion")
@pytest.mark.parametrize("limit", ["count", "bytes", "link", "directory"])
async def test_glob_never_displaces_directory_backups(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, limit: str
) -> None:
    root = tmp_path / "work"
    (root / "src").mkdir(parents=True)
    (root / "out").mkdir()
    sibling = root / "out/keep"
    sibling.write_bytes(b"old")
    source = root / "src/z"
    if limit == "link":
        symlink_or_skip(source, Path("missing"))
    elif limit == "directory":
        source.mkdir()
        (source / "data").write_bytes(b"source")
    else:
        source.write_bytes(b"source")
    if limit == "bytes":
        monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_BYTES", 8)
    else:
        monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 1)
    tracker = await _run_and_reopen(root, "mv src/* out/ && rm out/[k]eep")
    assert not sibling.exists()
    tracker.rollback_turns({1})
    assert sibling.read_bytes() == b"old"
    landed = root / "out/z"
    if limit == "link":
        assert landed.readlink() == Path("missing")
    else:
        assert (landed / "data" if limit == "directory" else landed).read_bytes() == b"source"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory link")
@pytest.mark.parametrize("operation", ["mv src/x alias/", "cp -R src/. alias/ && rm src/*"])
@pytest.mark.parametrize("setup", ["new", "unlink", "retarget"])
async def test_new_destination_link_protects_prior_creation(tmp_path: Path, operation: str, setup: str) -> None:
    root = tmp_path / "work"
    for name in ("src", "real", "old"):
        (root / name).mkdir(parents=True)
    (root / "src/x").write_bytes(bytes(64))
    if setup == "retarget":
        symlink_or_skip(root / "alias", Path("old"), target_is_directory=True)
    tracker = await _run_and_reopen(root, "echo prior > real/x")
    tracker.start_turn(2)
    command = f"ln -sfn real alias && {operation}"
    if setup == "unlink":
        command += " && unlink alias"
    ctx = await prepare_mutation_tracking(tracker, "bash", {"command": command}, "move", True, str(root))
    await asyncio.to_thread(
        subprocess.run, ["/bin/sh", "-c", command], cwd=root, stdin=subprocess.DEVNULL, capture_output=True, check=True
    )
    await finalize_mutation_tracking(tracker, ctx, "move")
    tracker.cleanup_unused_snapshots()
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    assert not (root / "src/x").exists()
    tracker.rollback_turns({1, 2})
    assert (root / "real/x").read_bytes() == bytes(64)


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory link")
@pytest.mark.parametrize("rename_tree", [True, False])
async def test_new_container_requires_evidence_of_a_child_move(tmp_path: Path, rename_tree: bool) -> None:
    root = tmp_path / "work"
    source = root / "src/file"
    source.parent.mkdir(parents=True)
    if rename_tree:
        source.mkdir()
        (source / "other").write_bytes(b"original")
        cmd = "mv via/file dst"
    else:
        source.write_bytes(b"original")
        cmd = "mkdir dst && mv via/file dst/ && echo new > dst/other"
    tracker = await _run_and_reopen(root, f"ln -s src via && {cmd}")
    tracker.rollback_turns({1})
    assert {p.name: p.read_bytes() for p in (root / "dst").iterdir()} == {
        ("other" if rename_tree else "file"): b"original"
    }


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX glob expansion")
async def test_literal_redirect_is_independent_of_glob_budget(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = tmp_path / "work"
    (root / "src").mkdir(parents=True)
    (root / "dst").mkdir()
    (root / "src/a").write_bytes(b"source")
    literal = root / "src/[ab]"
    literal.write_bytes(b"original")
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 1)
    tracker = await _run_and_reopen(root, "echo new > 'src/[ab]' && mv src/[ab] dst/")
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated
    plan = tracker.get_rollback_plan()
    assert dict(plan.exclusions)[str(literal)] is RollbackExclusionReason.UNVERIFIED_CONTENT
    recovery = []
    tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
    assert literal.read_bytes() == b"new\n"
    assert (root / "dst/a").read_bytes() == b"source"
    assert any(p.read_bytes() == b"original" for folder in recovery for p in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory link")
@pytest.mark.parametrize("operation", ["mv via/* dst/", "mv via/*.txt dst/", "cp -R via/. dst/"])
async def test_alias_transfer_does_not_claim_unrelated_siblings(tmp_path: Path, operation: str) -> None:
    root = tmp_path / "work"
    (root / "src").mkdir(parents=True)
    (root / "dst").mkdir()
    (root / "src/x.txt").write_bytes(b"original")
    sibling = root / "dst/keep.txt"
    sibling.write_bytes(b"old")
    tracker = await _run_and_reopen(
        root, f"ln -s src via && {operation} && echo changed > dst/keep.txt && touch dst/new.txt"
    )
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated
    plan = tracker.get_rollback_plan()
    assert dict(plan.exclusions)[str(sibling)] is RollbackExclusionReason.UNVERIFIED_CONTENT
    assert plan.paths == {str(root / "dst/new.txt")}
    recovery = []
    tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
    assert sibling.read_bytes() == b"changed\n"
    assert not (root / "dst/new.txt").exists()
    origin = "src" if operation.startswith("cp") else "dst"
    assert (root / origin / "x.txt").read_bytes() == b"original"
    assert (root / "dst/x.txt").read_bytes() == b"original"
    assert any(p.read_bytes() == b"old" for folder in recovery for p in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX recursive copy")
@pytest.mark.parametrize("budget", [1, 3])
async def test_nested_copy_uses_only_remaining_capacity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, budget: int
) -> None:
    root = tmp_path / "work"
    for directory in ("src", "dst"):
        (root / directory / "sub").mkdir(parents=True)
    source = root / "src/sub/z"
    landing = root / "dst/sub/z"
    sibling = root / "dst/keep"
    source.write_bytes(b"original")
    landing.write_bytes(b"overwritten")
    sibling.write_bytes(b"independent")
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", budget)
    tracker = await _run_and_reopen(root, "cp -R src/. dst/ && rm -r src/* && rm dst/[k]eep")
    assert tracker.get_turn_mutations(1).detection_truncated is (budget == 1)
    tracker.rollback_turns({1})
    assert sibling.read_bytes() == b"independent"
    if budget == 3:
        assert source.read_bytes() == b"original"
        assert landing.read_bytes() == b"overwritten"
    else:
        assert landing.read_bytes() == b"original"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_replaced_hardlink_same_count_is_not_a_restore_target(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    target, old, added = root / "f", root / "original", root / "added"
    target.write_bytes(b"old")
    old.hardlink_to(target)
    tracker = await _run_and_reopen(root, "printf agent > f")
    plan = tracker.get_rollback_plan()
    old.unlink()
    added.hardlink_to(target)
    tracker.rollback_turns({1}, only_paths={str(target)}, plan=plan)
    assert target.read_bytes() == b"old"
    assert added.read_bytes() == b"agent"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_shallow_directory_move_reports_uncovered_descendant(tmp_path: Path) -> None:
    root = tmp_path / "work"
    (root / "B/sub").mkdir(parents=True)
    (root / "B/sub/file").write_bytes(b"unique")
    tracker = await _run_and_reopen(root, "mv B C")
    plan = tracker.get_rollback_plan()
    assert "detection_incomplete" in {warning.code for warning in plan.warnings}
    tracker.rollback_turns({1}, plan=plan)
    assert (root / "C/sub/file").read_bytes() == b"unique"


@pytest.mark.parametrize("source", ["shell", "implicit"])
def test_legacy_creation_lacks_authority_to_delete(tmp_path: Path, source: str) -> None:
    store = SnapshotStore(tmp_path / "session")
    path = str(tmp_path / "existing")
    Path(path).write_bytes(b"unique")
    digest = store.save_blob(path).content_hash
    # Pre-origin ledger layout for both a moved child and an ignored Git file.
    row = {
        "path": path,
        "operation": "create",
        "source": source,
        "tool_call_id": "1",
        "timestamp": 1.0,
        "provenance": "assumed",
        "after_hash": digest,
    }
    data = {
        "turns": [{"turn_id": 1, "mutations": [row], "detection_truncated": source == "shell"}],
        "snapshots": {
            f"{path}::1": {"path": path, "period_index": 1, "existed": False, "content_hash": None, "size": 0}
        },
    }
    tracker = MutationTracker.deserialize(data, store)
    plan = tracker.get_rollback_plan()
    assert plan.paths == set()
    assert dict(plan.exclusions)[path] is RollbackExclusionReason.UNVERIFIED_CONTENT
    tracker.rollback_turns({1}, plan=plan)
    assert Path(path).read_bytes() == b"unique"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX move")
async def test_restored_source_changed_before_landing_cleanup(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = tmp_path / "work"
    root.mkdir()
    source, landing = root / "source", root / "landing"
    source.write_bytes(b"only copy")
    tracker = await _run_and_reopen(root, "mv source landing")
    restore = tracker.store.restore

    def save_after_restore(
        snapshot: FileSnapshot, *, content: bytes | None = None, before_write: Callable[[], None] | None = None
    ) -> RestoreResult:
        result = restore(snapshot, content=content, before_write=before_write)
        if result.ok and snapshot.path == str(source):
            source.write_bytes(b"later edit")
        return result

    monkeypatch.setattr(tracker.store, "restore", save_after_restore)
    results = tracker.rollback_turns({1})
    assert {row.path for row in results if not row.ok} == {str(landing)}
    assert source.read_bytes() == b"later edit"
    assert landing.read_bytes() == b"only copy"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX redirections")
@pytest.mark.parametrize("use_git", [False, True])
async def test_unbacked_large_file_does_not_block_verified_sibling(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], use_git: bool
) -> None:
    root = tmp_path / "work"
    if use_git:
        await asyncio.to_thread(git_repo_factory, root)
    else:
        root.mkdir()
    big, note = root / "big", root / "note"
    big.write_bytes(b"x" * 128)
    note.write_bytes(b"before")
    if use_git:
        await asyncio.to_thread(_git, root, "add", "big", "note")
        await asyncio.to_thread(_git, root, "commit", "-qm", "initial files")
    tracker = await _run_and_reopen(
        root, "echo small > big && echo edited > note", policy=SnapshotPolicy(max_file_bytes=64)
    )
    assert note.read_bytes() == b"edited\n"
    tracker.rollback_turns({1})
    assert big.read_bytes() == b"small\n"
    assert note.read_bytes() == b"before"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell hard links")
@pytest.mark.parametrize("selection", ["excluded", "partial", "both", "split", "split_partial"])
async def test_link_write_respects_selected_names(tmp_path: Path, selection: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    a, b = root / "a", root / "b"
    a.write_bytes(b"ORIGINAL")
    b.hardlink_to(a)
    steps = ("printf edited > a", "printf new > b")
    command = (
        steps
        if selection.startswith("split")
        else " && ".join(steps)
        if selection in ("both", "excluded")
        else steps[1]
    )
    tracker = await _run_and_reopen(root, command)
    plan = tracker.get_rollback_plan()
    if selection in ("both", "excluded"):
        assert dict(plan.exclusions)[str(a)] is RollbackExclusionReason.UNVERIFIED_CONTENT
    else:
        assert plan.paths == {str(a), str(b)}
    selected = None if selection in ("both", "split") else {str(b)}
    results = tracker.rollback_turns({1}, only_paths=selected, plan=plan)
    assert results and all(result.ok for result in results)
    assert b.read_bytes() == b"ORIGINAL"
    assert a.read_bytes() == (b"ORIGINAL" if selection == "split" else b"new")
    assert a.samefile(b) is (selection == "split")


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("unstage", [False, True])
@pytest.mark.parametrize(
    "command", ["git restore a", "git checkout -- a", "git -c color.ui=false restore a", "git -C . restore a"]
)
async def test_restore_from_staged_version_after_reopen(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], unstage: bool, command: str
) -> None:
    root = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    a = root / "a"
    a.write_bytes(b"ORIGINAL")
    await asyncio.to_thread(_git, root, "add", "a")
    await asyncio.to_thread(_git, root, "commit", "-m", "initial")
    a.write_bytes(b"STAGED")
    await asyncio.to_thread(_git, root, "add", "a")
    a.write_bytes(b"DIRTY")
    tracker = await _run_and_reopen(root, (command, "git restore --staged a") if unstage else command)
    assert a.read_bytes() == b"STAGED"
    saved = []
    tracker.rollback_turns({1}, recovery_paths=saved)
    assert a.read_bytes() == b"DIRTY"
    (directory,) = map(Path, saved)
    assert (directory / "0").read_bytes() == b"STAGED"
    assert json.loads((directory / "index.json").read_bytes())["0"]["shell_output"] is True


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("workflow", [False, True])
async def test_directory_limit_names_both_roots_after_reload(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, workflow: bool
) -> None:
    root = tmp_path / "work"
    (root / "B").mkdir(parents=True)
    for name in ("one", "two"):
        (root / "B" / name).write_bytes(name.encode())
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 1)
    tracker = await _run_and_reopen(root, "mv B C", workflow=workflow)
    plan = tracker.get_rollback_plan_for_periods({WorkflowRunScope("run")}) if workflow else tracker.get_rollback_plan()
    assert not plan.paths
    assert {Path(p).name: reason.value for p, reason in plan.exclusions} == {"B": "backup_limit", "C": "backup_limit"}
    assert [(root / "C" / name).read_bytes() for name in ("one", "two")] == [b"one", b"two"]


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell hard links")
@pytest.mark.parametrize("turns", [{2}, {1, 2}], ids=["last", "all"])
async def test_selected_git_hardlink_after_two_turns(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], turns: set[int]
) -> None:
    root = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    a, b = root / "a", root / "b"
    a.write_bytes(b"ORIGINAL")
    b.hardlink_to(a)
    await asyncio.to_thread(_git, root, "add", "a", "b")
    await asyncio.to_thread(_git, root, "commit", "-m", "initial")
    tracker = await _run_and_reopen(root, "printf edited > a")
    tracker.start_turn(2)
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": "printf new > b"}, "second", True, str(root))
    await asyncio.to_thread(
        subprocess.run, ["/bin/sh", "-c", "printf new > b"], cwd=root, stdin=subprocess.DEVNULL, check=True
    )
    await finalize_mutation_tracking(tracker, ctx, "second")
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    plan = tracker.get_rollback_plan_for_turns(turns)
    assert plan.paths == {str(a), str(b)}
    results = tracker.rollback_turns(turns, plan=plan, only_paths={str(b)})
    assert len(results) == 1 and results[0].ok
    assert a.read_bytes() == b"new"
    assert b.read_bytes() == (b"edited" if turns == {2} else b"ORIGINAL")
    assert not a.samefile(b)


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("workflow", [False, True])
@pytest.mark.parametrize("command", ["printf after > f", "mv f g && printf after > f", "rm f", "mv f g"])
@pytest.mark.parametrize("partial", [False, True])
async def test_only_restore_absence_recorded_at_command_end(
    tmp_path: Path, workflow: bool, command: str, partial: bool
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    f = root / "f"
    f.write_bytes(b"before")
    tracker = await _run_and_reopen(root, command, workflow=workflow)
    plan = tracker.get_rollback_plan_for_periods({WorkflowRunScope("run")}) if workflow else tracker.get_rollback_plan()
    later = f.exists()
    if later:
        f.unlink()
    paths = {str(f)} if partial else None
    saved = []
    results = (
        tracker.restore_files(plan, only_paths=paths, recovery_paths=saved)
        if workflow
        else tracker.rollback_turns({1}, only_paths=paths, plan=plan, recovery_paths=saved)
    )
    by_path = {r.path: r for r in results}
    assert by_path[str(f)].ok is not later
    if later:
        assert not f.exists()
        copies = {x.read_bytes() for path in saved for x in Path(path).glob("[0-9]*")}
        assert b"after" in copies
        if not workflow:
            assert b"before" in copies
    else:
        assert f.read_bytes() == b"before"
    if command.startswith("mv"):
        assert (root / "g").exists() is (partial or later)


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(
    "command", ["rm -r src", "rm src/*.txt", "rm src/?.txt", "cd src && rm *.txt", "(cd src && rm a* && rm b*)"]
)
async def test_shell_removal_restores_shallow_files_and_link_entries(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    src = root / "src"
    src.mkdir(parents=True)
    (src / "a.txt").write_bytes(b"original")
    (root / "outside").write_bytes(b"outside")
    link = src / "b.txt"
    symlink_or_skip(link, Path("../outside"))
    tracker = await _run_and_reopen(root, command)
    assert not link.is_symlink() and not (src / "a.txt").exists()
    plan = tracker.get_rollback_plan()
    assert plan.paths == {str(src / "a.txt"), str(link)}
    assert not plan.warnings
    tracker.rollback_turns({1}, plan=plan)
    assert (src / "a.txt").read_bytes() == b"original"
    assert link.readlink() == Path("../outside")
    assert (root / "outside").read_bytes() == b"outside"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_glob_removal_preserves_earlier_copy_and_exports_filter_input(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "a.txt").write_bytes(b"only")
    (root / "b.txt").write_bytes(b"long source")
    tracker = await _run_and_reopen(root, ("cp a.txt copy", "head -c 1 b.txt > first", "rm *.txt"))
    recovery = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    assert (root / "copy").read_bytes() == b"only"
    assert (root / "first").read_bytes() == b"l"
    assert any(p.read_bytes() == b"long source" for folder in recovery for p in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("budget", ["files", "bytes"])
async def test_glob_removal_respects_direct_backup_priority(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, budget: str
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    for name in ("keep", "a.txt", "b.txt", ".hidden.txt"):
        (root / name).write_bytes(b"data")
    monkeypatch.setattr(
        pipeline,
        "_MAX_SHELL_CHILD_SNAPSHOT_FILES" if budget == "files" else "_MAX_SHELL_CHILD_SNAPSHOT_BYTES",
        1 if budget == "files" else 4,
    )
    tracker = await _run_and_reopen(root, "rm keep *.txt")
    plan = tracker.get_rollback_plan()
    assert plan.paths == {str(root / "keep"), str(root / "a.txt")}
    assert "detection_incomplete" in {warning.code for warning in plan.warnings}
    tracker.rollback_turns({1}, plan=plan)
    assert (root / "keep").read_bytes() == b"data"
    assert (root / "a.txt").read_bytes() == b"data"
    assert (root / ".hidden.txt").read_bytes() == b"data"

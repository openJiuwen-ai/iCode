# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shell content probes detect stat-invisible edits and report unreadable evidence."""

from __future__ import annotations

import asyncio
import errno
import json
import os
import shutil
from collections.abc import Callable
from pathlib import Path
from unittest.mock import create_autospec

import pytest

from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking
from chrys.service.mutations.scanner import WorkspaceScanner
from chrys.service.mutations.store import FileProbe, SnapshotPolicy, SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import MutationOp, RollbackExclusionReason, SnapshotSkipReason
from tests.support.symlinks import symlink_or_skip

_FIXED_MTIME_NS = 1_700_000_000_000_000_000


@pytest.fixture
def workspace(tmp_path: Path) -> Path:
    root = tmp_path.resolve() / "workspace"
    (root / "real").mkdir(parents=True)
    (root / "real" / "file.txt").write_bytes(b"original")
    return root


def _rewrite_at_mtime(path: Path, content: bytes, mtime_ns: int = _FIXED_MTIME_NS) -> None:
    path.write_bytes(content)
    os.utime(path, ns=(mtime_ns, mtime_ns))


@pytest.mark.parametrize("aliased", [False, True])
@pytest.mark.parametrize("resume", [False, True])
@pytest.mark.parametrize("changed", [False, True])
async def test_shell_content_probe_preserves_latest_content_and_earliest_backup(
    tmp_path: Path, workspace: Path, aliased: bool, resume: bool, changed: bool
) -> None:
    target = workspace / "real" / "file.txt"
    route = target
    if aliased:
        alias = workspace / "alias"
        await asyncio.to_thread(symlink_or_skip, alias, target.parent, target_is_directory=True)
        route = alias / target.name
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(tracker, "edit_file", {"path": str(route)}, "edit", False, str(workspace))
    await asyncio.to_thread(_rewrite_at_mtime, route, b"edit 0")
    await finalize_mutation_tracking(tracker, context, "edit")
    if resume:
        tracker = MutationTracker.deserialize(tracker.serialize(), store)

    scanner = WorkspaceScanner(str(workspace))
    before_scan = await asyncio.to_thread(scanner.scan_paths, [str(target)])
    context = await prepare_mutation_tracking(
        tracker,
        "shell",
        {"command": f"printf 'edit {int(changed)}' > {route.relative_to(workspace).as_posix()}"},
        "shell",
        True,
        str(workspace),
    )
    content = b"edit 1" if changed else b"edit 0"
    await asyncio.to_thread(_rewrite_at_mtime, route, content, before_scan[str(target)].mtime_ns)
    after_scan = await asyncio.to_thread(scanner.scan_paths, [str(target)])
    # The stat channel must have no evidence, regardless of filesystem precision.
    assert after_scan == before_scan
    result = await finalize_mutation_tracking(tracker, context, "shell")

    turn = tracker.get_turn_mutations(1)
    assert turn is not None and not turn.detection_truncated
    assert [row.tool_call_id for row in turn.mutations] == (["edit", "shell"] if changed else ["edit"])
    if changed:
        assert result.shell_snapshots is not None
        snapshot = result.shell_snapshots[str(target)]
        assert snapshot.before_text == "edit 0"
        assert snapshot.after_text == "edit 1"
        assert snapshot.operation == MutationOp.MODIFY.value
    else:
        assert result.shell_snapshots is None
    summary = tracker.get_turn_file_summary(1)
    assert set(summary) == {str(target)}
    assert summary[str(target)].before == store.content_hash(b"original")
    assert summary[str(target)].after == store.content_hash(content)
    assert len(tracker.log.snapshots) == 1
    restored = await asyncio.to_thread(tracker.rollback_turns, {1})
    assert restored and all(row.ok for row in restored)
    assert await asyncio.to_thread(target.read_bytes) == b"original"
    if aliased:
        assert route.parent.is_symlink()


@pytest.mark.parametrize(
    ("command", "content"),
    [('true || touch peer; cd "$PWD"', b"original"), ("touch peer", b""), ("printf original > peer", b"original")],
)
async def test_file_appearing_after_the_shell_scan_is_not_owned_by_the_command(
    tmp_path: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch, command: str, content: bytes
) -> None:
    target = workspace / "peer"
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "s", True, str(workspace))
    scan_paths = WorkspaceScanner.scan_paths

    def scan_then_create(scanner, paths, **kwargs):
        result = scan_paths(scanner, paths, **kwargs)
        assert str(target) in paths and str(target) not in result
        target.write_bytes(content)
        return result

    # Place the external creation exactly between the stat scan and the final probe.
    with monkeypatch.context() as patch:
        patch.setattr(WorkspaceScanner, "scan_paths", scan_then_create)
        await finalize_mutation_tracking(tracker, ctx, "s")
    plan = tracker.get_rollback_plan_for_turns({1})
    assert dict(plan.exclusions)[str(target)] is RollbackExclusionReason.UNVERIFIED_CONTENT

    edit = await prepare_mutation_tracking(tracker, "edit_file", {"path": str(target)}, "e", False)
    await asyncio.to_thread(target.write_bytes, b"edited")
    await finalize_mutation_tracking(tracker, edit, "e")
    tracker.cleanup_unused_snapshots()
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread(target.read_bytes) == content


@pytest.mark.parametrize("phase", ["before", "after"])
async def test_unreadable_shell_content_probe_marks_detection_incomplete(
    tmp_path: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch, phase: str
) -> None:
    target = workspace / "real" / "file.txt"
    await asyncio.to_thread(_rewrite_at_mtime, target, b"edit 0")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    # An existing healthy backup must not hide a later probe failure.
    await asyncio.to_thread(tracker.pre_snapshot, [str(target)])
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and not turn.detection_truncated
    unreadable = create_autospec(store.probe, return_value=FileProbe(True, skip_reason=SnapshotSkipReason.UNREADABLE))
    scanner = WorkspaceScanner(str(workspace))
    before_scan = await asyncio.to_thread(scanner.scan_paths, [str(target)])
    with monkeypatch.context() as patch:
        if phase == "before":
            patch.setattr(store, "probe", unreadable)
        context = await prepare_mutation_tracking(
            tracker, "shell", {"command": "touch real/file.txt"}, "shell", True, str(workspace)
        )
    assert not turn.detection_truncated
    await asyncio.to_thread(_rewrite_at_mtime, target, b"edit 1", before_scan[str(target)].mtime_ns)
    assert await asyncio.to_thread(scanner.scan_paths, [str(target)]) == before_scan
    with monkeypatch.context() as patch:
        if phase == "after":
            patch.setattr(store, "probe", unreadable)
        result = await finalize_mutation_tracking(tracker, context, "shell")

    unreadable.assert_called_once_with(str(target))
    assert turn.detection_truncated
    assert turn.mutations == []
    assert result.shell_snapshots is None
    assert tracker.get_turn_file_summary(1) == {}
    restored = MutationTracker.deserialize(tracker.serialize(), store).get_turn_mutations(1)
    assert restored is not None and restored.detection_truncated
    assert await asyncio.to_thread(target.read_bytes) == b"edit 1"


@pytest.mark.parametrize(
    ("before", "after", "policy"),
    [
        (b"edit 0", b"edit 1", SnapshotPolicy(max_file_bytes=4)),
        (b"\x89PNG\r\n\x1a\n0", b"\x89PNG\r\n\x1a\n1", SnapshotPolicy()),
        (b"text data", b"\x89PNG\r\n\x1a\n1", SnapshotPolicy()),
    ],
    ids=["oversized", "binary-before", "binary-after"],
)
async def test_policy_skipped_shell_content_is_not_an_incomplete_detection(
    tmp_path: Path, workspace: Path, before: bytes, after: bytes, policy: SnapshotPolicy
) -> None:
    target = workspace / "real" / "file.txt"
    await asyncio.to_thread(_rewrite_at_mtime, target, before)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session", policy=policy))
    tracker.start_turn(1)
    scanner = WorkspaceScanner(str(workspace))
    before_scan = await asyncio.to_thread(scanner.scan_paths, [str(target)])
    context = await prepare_mutation_tracking(
        tracker, "shell", {"command": "touch real/file.txt"}, "shell", True, str(workspace)
    )
    await asyncio.to_thread(_rewrite_at_mtime, target, after, before_scan[str(target)].mtime_ns)
    assert await asyncio.to_thread(scanner.scan_paths, [str(target)]) == before_scan
    result = await finalize_mutation_tracking(tracker, context, "shell")

    turn = tracker.get_turn_mutations(1)
    assert turn is not None and not turn.detection_truncated
    assert turn.mutations == []
    assert result.shell_snapshots is None
    assert tracker.get_turn_file_summary(1) == {}


@pytest.mark.parametrize(
    ("rollback_style", "copy_delete"),
    [
        ("single", True),
        ("combined", False),
        ("aliased", False),
        ("successive", True),
        ("replaced-destination", False),
    ],
)
async def test_rollback_keeps_the_only_copy_of_an_over_budget_moved_folder(
    tmp_path: Path, workspace: Path, rollback_style: str, copy_delete: bool
) -> None:
    earlier_path = rollback_style != "single"
    if rollback_style == "aliased":
        alias = tmp_path / "alias"
        await asyncio.to_thread(symlink_or_skip, alias, workspace, target_is_directory=True)
        workspace = alias
    source = workspace / "large"
    destination = workspace / "moved"
    independent = workspace / "new.txt"
    original = {f"{index}.txt": f"user content {index}" for index in range(600)}

    def create_source() -> None:
        source.mkdir()
        for name, contents in original.items():
            (source / name).write_text(contents, encoding="utf-8")

    def run_shell_effects() -> None:
        if copy_delete:
            shutil.copytree(source, destination, copy_function=shutil.copy2)
            shutil.rmtree(source)
        else:
            source.rename(destination)
        independent.write_text("generated by the same command", encoding="utf-8")

    await asyncio.to_thread(create_source)
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    if earlier_path:
        previous = destination / "0.txt"
        context = await prepare_mutation_tracking(
            tracker, "write_file", {"path": str(previous)}, "create", False, str(workspace)
        )

        def write_previous() -> None:
            destination.mkdir()
            previous.write_text("previous unrelated file", encoding="utf-8")

        await asyncio.to_thread(write_previous)
        await finalize_mutation_tracking(tracker, context, "create")
        context = await prepare_mutation_tracking(
            tracker, "git_bash", {"command": "rm -r moved"}, "remove", True, str(workspace)
        )

        def remove_previous() -> None:
            previous.unlink()
            destination.rmdir()

        await asyncio.to_thread(remove_previous)
        await finalize_mutation_tracking(tracker, context, "remove")
        tracker.start_turn(2)
    move_turn = 2 if earlier_path else 1
    move_command = "cp -a large moved && rm -rf large" if copy_delete else "mv large moved"
    context = await prepare_mutation_tracking(
        tracker,
        "git_bash",
        {"command": f"{move_command} && printf 'generated by the same command' > new.txt"},
        "move",
        True,
        str(workspace),
    )
    await asyncio.to_thread(run_shell_effects)
    await finalize_mutation_tracking(tracker, context, "move")
    turn = tracker.get_turn_mutations(move_turn)
    assert turn is not None and turn.detection_truncated

    later_turn = move_turn + 1
    tracker.start_turn(later_turn)
    later_edit = destination / "1.txt"
    context = await prepare_mutation_tracking(
        tracker, "write_file", {"path": str(later_edit)}, "edit", False, str(workspace)
    )
    await asyncio.to_thread(later_edit.write_text, "edit after move", encoding="utf-8")
    await finalize_mutation_tracking(tracker, context, "edit")

    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), store)
    turn_ids = {1, move_turn, later_turn}
    if earlier_path:
        plan = await asyncio.to_thread(tracker.get_rollback_plan_for_turns, turn_ids)
        assert (
            str(await asyncio.to_thread(previous.resolve)),
            RollbackExclusionReason.MOVE_POISONED,
        ) in plan.exclusions
    if rollback_style in ("successive", "replaced-destination"):
        await asyncio.to_thread(tracker.rollback_turns, {move_turn, later_turn})
        if rollback_style == "replaced-destination":
            replacement = workspace / "replacement"
            await asyncio.to_thread(shutil.copytree, destination, replacement)
            await asyncio.to_thread(shutil.rmtree, destination)
            await asyncio.to_thread(replacement.rename, destination)
        tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), store)
        turn_ids = {1}
    await asyncio.to_thread(tracker.rollback_turns, turn_ids)
    payload = await asyncio.to_thread(
        lambda: {path.name: path.read_text(encoding="utf-8") for path in destination.iterdir()}
    )
    assert payload == original
    assert not independent.exists()


@pytest.mark.parametrize("target", ["existing", "rename", "parent", "both"])
async def test_shell_glob_move_restores_files_from_an_ignored_directory(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], target: str
) -> None:
    workspace = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    source = workspace / "ignored"
    if target in {"parent", "both"}:
        source /= "group"
    destination = workspace / "destination"
    original = {"first.txt": "first user file"}
    if target not in {"rename", "parent"}:
        original["second.txt"] = "second user file"
    command = {
        "existing": "mv ignored/*.txt destination/",
        "rename": "mv ignored/*.txt destination",
        "parent": "mkdir destination && mv ignored/*/first.txt destination/",
        "both": "mkdir destination && mv ignored/*/*.txt destination/",
    }[target]

    def prepare() -> None:
        (workspace / ".gitignore").write_text("ignored/\n", encoding="utf-8")
        source.mkdir(parents=True)
        if target == "existing":
            destination.mkdir()
            (destination / "keep.txt").write_text("untouched", encoding="utf-8")
        for name, content in original.items():
            (source / name).write_text(content, encoding="utf-8")

    def move_files() -> None:
        if target in {"parent", "both"}:
            destination.mkdir()
        for file in source.glob("*.txt"):
            file.rename(destination if target == "rename" else destination / file.name)

    await asyncio.to_thread(prepare)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "move", True, str(workspace))
    await asyncio.to_thread(move_files)
    await finalize_mutation_tracking(tracker, context, "move")
    await asyncio.to_thread(tracker.rollback_turns, {1})

    assert (
        await asyncio.to_thread(lambda: {file.name: file.read_text(encoding="utf-8") for file in source.iterdir()})
        == original
    )
    if target == "rename":
        assert not await asyncio.to_thread(destination.exists)
    else:
        remaining = await asyncio.to_thread(lambda: sorted(file.name for file in destination.iterdir()))
        assert remaining == (["keep.txt"] if target == "existing" else [])


@pytest.mark.parametrize("pattern", ["large/*.doesnotmatch", "typo/*.txt", "large/earlier*.txt"])
async def test_unmatched_shell_glob_does_not_block_undo_of_an_earlier_file(
    tmp_path: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch, pattern: str
) -> None:
    from chrys.service.mutations import pipeline

    if pattern == "large/earlier*.txt":
        monkeypatch.setattr(pipeline, "_MAX_TRANSFER_NAMES", 2)
    source = workspace / "large"
    destination = workspace / "destination"
    previous = destination / "earlier.txt"

    def prepare() -> None:
        source.mkdir()
        destination.mkdir()
        for index in range(600):
            (source / f"{index}.txt").write_bytes(b"existing file")

    await asyncio.to_thread(prepare)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    write = await prepare_mutation_tracking(
        tracker, "write_file", {"path": str(previous)}, "write", False, str(workspace)
    )
    await asyncio.to_thread(previous.write_bytes, b"created by the earlier tool call")
    await finalize_mutation_tracking(tracker, write, "write")
    tracker.start_turn(2)
    move = await prepare_mutation_tracking(
        tracker, "shell", {"command": f"mv {pattern} destination/"}, "move", True, str(workspace)
    )
    await finalize_mutation_tracking(tracker, move, "move", tool_errored=True)

    await asyncio.to_thread(tracker.rollback_turns, {1, 2})
    assert not await asyncio.to_thread(previous.exists)
    assert await asyncio.to_thread(lambda: len(list(source.iterdir()))) == 600


@pytest.mark.parametrize("limit", [0, 32768])
async def test_windows_move_glob_keeps_dot_files(
    tmp_path: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch, limit: int
) -> None:
    from dataclasses import replace

    from chrys.service.mutations import pipeline

    windows = replace(pipeline.get_platform(), os_name="windows")
    monkeypatch.setattr(pipeline, "get_platform", lambda: windows)
    monkeypatch.setattr(pipeline, "_MAX_TRANSFER_NAMES", limit)
    source, dest = workspace / "src/.env", workspace / "dst/.env"
    await asyncio.to_thread(source.parent.mkdir)
    await asyncio.to_thread(dest.parent.mkdir)
    await asyncio.to_thread(source.write_bytes, b"only copy")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(
        tracker, "shell", {"command": "Move-Item src/* dst"}, "move", True, str(workspace)
    )
    await asyncio.to_thread(source.rename, dest)
    await finalize_mutation_tracking(tracker, ctx, "move")
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread((source if limit else dest).read_bytes) == b"only copy"
    assert not await asyncio.to_thread((dest if limit else source).exists)


@pytest.mark.parametrize("folder", ["dist", "."])
@pytest.mark.parametrize("inventory_limit", [1, 32768])
async def test_unbacked_glob_protects_only_moved_entries(
    tmp_path: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch, folder: str, inventory_limit: int
) -> None:
    from chrys.service.mutations import pipeline

    if inventory_limit > 1:
        monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 1)
    monkeypatch.setattr(pipeline, "_MAX_TRANSFER_NAMES", inventory_limit)
    if folder == "dist":
        alias = tmp_path / "alias"
        await asyncio.to_thread(symlink_or_skip, alias, workspace, target_is_directory=True)
        workspace = alias
    source = workspace / "incoming"
    destination = workspace / folder
    keep = destination / "keep.txt"
    replaced = destination / "old.txt"
    payload = {"old.txt": b"unique user copy", "new.txt": b"second user copy"}

    def prepare() -> None:
        source.mkdir()
        destination.mkdir(exist_ok=True)
        keep.write_bytes(b"original")
        for name, data in payload.items():
            (source / name).write_bytes(data)

    await asyncio.to_thread(prepare)
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    for path in (keep, replaced):
        write = await prepare_mutation_tracking(
            tracker, "write_file", {"path": str(path)}, path.name, False, str(workspace)
        )
        await asyncio.to_thread(path.write_bytes, b"agent edit")
        await finalize_mutation_tracking(tracker, write, path.name)

    tracker.start_turn(2)
    move = await prepare_mutation_tracking(
        tracker, "shell", {"command": f"mv incoming/* {folder}"}, "move", True, str(workspace)
    )
    for name in payload:
        await asyncio.to_thread((source / name).replace, destination / name)
    await finalize_mutation_tracking(tracker, move, "move")
    await asyncio.to_thread(tracker.rollback_turns, {2})
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), store)
    plan = await asyncio.to_thread(tracker.get_rollback_plan_for_turns, {1})
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread(keep.read_bytes) == b"original"
    assert plan.exclusions == [(str(await asyncio.to_thread(replaced.resolve)), RollbackExclusionReason.MOVE_POISONED)]
    for name, data in payload.items():
        assert await asyncio.to_thread((destination / name).read_bytes) == data


@pytest.mark.parametrize(
    "args", ["-t out -- first -second", "-vtout -- first -second", "--target-directory=out -- first -second"]
)
async def test_target_directory_move_restores_every_source(tmp_path: Path, workspace: Path, args: str) -> None:
    out = workspace / "out"
    await asyncio.to_thread(out.mkdir)
    for name in ("first", "-second"):
        await asyncio.to_thread((workspace / name).write_bytes, name.encode())
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    move = await prepare_mutation_tracking(tracker, "shell", {"command": f"mv {args}"}, "move", True, str(workspace))
    for name in ("first", "-second"):
        await asyncio.to_thread((workspace / name).rename, out / name)
    await finalize_mutation_tracking(tracker, move, "move")
    await asyncio.to_thread(tracker.rollback_turns, {1})
    for name in ("first", "-second"):
        assert await asyncio.to_thread((workspace / name).read_bytes) == name.encode()
    assert not await asyncio.to_thread(lambda: list(out.iterdir()))


@pytest.mark.parametrize(
    "command", ["mv a tmp && mv b a && mv tmp b", "mv a tmp && mv tmp c", "mv a c && printf other > a"]
)
async def test_shell_undo_uses_the_original_source_across_a_single_command(
    tmp_path: Path, workspace: Path, command: str
) -> None:
    a, b, tmp, c = (workspace / name for name in ("a", "b", "tmp", "c"))
    await asyncio.to_thread(a.write_bytes, b"original a")
    await asyncio.to_thread(b.write_bytes, b"original b")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(tracker, "git_bash", {"command": command}, "move", True, str(workspace))

    def move() -> None:
        if "printf" in command:
            a.rename(c)
            a.write_bytes(b"other")
        else:
            a.rename(tmp)
            if "mv b" in command:
                b.rename(a)
                tmp.rename(b)
            else:
                tmp.rename(c)

    await asyncio.to_thread(move)
    await finalize_mutation_tracking(tracker, context, "move")
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), store)
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread(lambda: {p.name: p.read_bytes() for p in (a, b, tmp, c) if p.exists()}) == {
        "a": b"original a",
        "b": b"original b",
    }


@pytest.mark.parametrize(
    ("command", "landing"),
    [
        ("mkdir tmp && mv src tmp/ && mv tmp/src final", "final/group"),
        ("mkdir -- -x && mv src ./-x && mv ./-x/src final", "final/group"),
        ("New-Item -ItemType Directory tmp && Move-Item src tmp && Move-Item tmp/src final", "final/group"),
        ("mv -v src final > moved.log", "final/group"),
        ("cd src && mv group ../final", "final"),
        ("mkdir tmp && mv src tmp && mv tmp/src final", "final/group"),
        ("mkdir tmp && mv src tmp/ && mv tmp final", "final/src/group"),
        ("mv src tmp && mv tmp/group final", "final"),
        ("mkdir tmp && cp -R src tmp/ && rm -r src && mv tmp/src final", "final/group"),
        ("mv -vt final src", "final/src/group"),
        ("rmdir final && mv src final", "final/group"),
        ("rmdir final && cp -R src final && rm -r src", "final/group"),
        ("cp -RvS .bak -t final src && rm -r src", "final/src/group"),
    ],
)
async def test_unbacked_transfer_keeps_the_actual_landing_after_reopen(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], command: str, landing: str
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    source, stage, final = (repo / name for name in ("src", "tmp", "final"))
    generated = final / "generated.txt"
    if "mkdir --" in command:
        stage = repo / "-x"

    def prepare() -> None:
        (repo / ".gitignore").write_bytes(b"/src/\n")
        (source / "group").mkdir(parents=True)
        (source / "group" / "user.txt").write_bytes(b"only copy")
        if "-t" in command or "-vt" in command or command.startswith("rmdir"):
            final.mkdir()

    def execute() -> None:
        if command.startswith("cd "):
            (source / "group").rename(final)
            generated.write_bytes(b"unrelated")
            return
        if command.startswith("rmdir"):
            final.rmdir()
            if "cp " in command:
                shutil.copytree(source, final)
                shutil.rmtree(source)
            else:
                source.rename(final)
            generated.write_bytes(b"unrelated")
            return
        if final.exists():
            target = final / source.name
        elif command.startswith(("mkdir", "New-Item")):
            stage.mkdir()
            target = stage / source.name
        else:
            target = stage
        if "cp " in command:
            shutil.copytree(source, target)
            shutil.rmtree(source)
        else:
            source.rename(target)
        if target.parent != final:
            if "tmp/group" in command:
                target /= "group"
            elif "mv tmp final" in command:
                target = stage
            target.rename(final)
        generated.write_bytes(b"unrelated")

    await asyncio.to_thread(prepare)
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    generated_from = "../final/generated.txt" if command.startswith("cd ") else "final/generated.txt"
    if command.startswith("New-Item "):
        shell = "pwsh"
        writer = f"Set-Content -NoNewline -Path {generated_from} -Value unrelated"
    else:
        shell = "git_bash"
        writer = f"printf unrelated > {generated_from}"
    context = await prepare_mutation_tracking(
        tracker, shell, {"command": f"{command} && {writer}"}, "move", True, str(repo)
    )
    await asyncio.to_thread(execute)
    await finalize_mutation_tracking(tracker, context, "move")
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), store)
    await asyncio.to_thread(tracker.rollback_turns, {1})
    copies = await asyncio.to_thread(
        lambda: [p.read_bytes() for p in {source / "group" / "user.txt", repo / landing / "user.txt"} if p.exists()]
    )
    assert copies == [b"only copy"]
    if command.startswith("New-Item "):
        # Unmodeled PowerShell cmdlets fail closed for the entire chain.
        assert await asyncio.to_thread(generated.exists)
    else:
        assert not await asyncio.to_thread(generated.exists)


@pytest.mark.parametrize("flags", ["-S .bak", "-vS .bak", "-Stmp", "--suffix .bak", "--suffix=.bak"])
def test_copy_suffix_is_not_a_source(tmp_path: Path, flags: str) -> None:
    from chrys.service.mutations.detector import ShellMutationDetector

    _, transfers, _ = ShellMutationDetector.inspect_command(f"cp {flags} a b && rm a", str(tmp_path))
    assert [(item.source, item.destination) for item in transfers] == [(str(tmp_path / "a"), str(tmp_path / "b"))]


async def test_over_budget_glob_keeps_files_inside_moved_directories(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.service.mutations import pipeline

    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 1)
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    source, destination = repo / "src", repo / "out"

    def prepare() -> None:
        (repo / ".gitignore").write_bytes(b"/src/\n")
        destination.mkdir()
        for name in ("a", "b"):
            (source / name).mkdir(parents=True)
            (source / name / "user.txt").write_bytes(name.encode())

    await asyncio.to_thread(prepare)
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(tracker, "shell", {"command": "mv src/* out/"}, "move", True, str(repo))
    for name in ("a", "b"):
        await asyncio.to_thread((source / name).rename, destination / name)
    await finalize_mutation_tracking(tracker, context, "move")
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    await asyncio.to_thread(tracker.rollback_turns, {1})
    for name in ("a", "b"):
        assert await asyncio.to_thread((destination / name / "user.txt").read_bytes) == name.encode()


@pytest.mark.parametrize(
    "command",
    [
        "mv src/*.txt out/ && ./generate",
        "cp src/*/*.txt out/",
        "cp src/*.txt out/",
        "cp src/**/*.txt out/ && echo ok",
        "cp src/*.txt out/ && rm src/*.txt && ./generate",
    ],
)
async def test_over_budget_glob_distinguishes_copy_from_recreated_source(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], monkeypatch: pytest.MonkeyPatch, command: str
) -> None:
    from chrys.service.mutations import pipeline

    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 1)
    if command.startswith("cp src/*.txt out/"):
        monkeypatch.setattr(pipeline, "_MAX_TRANSFER_NAMES", 1)
        monkeypatch.setattr(pipeline, "fold_case", str.lower)
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    src = repo / "src"
    if "*/*" in command:
        src /= "nested"
    out = repo / "out"

    def prepare() -> None:
        (repo / ".gitignore").write_bytes(b"/src/\n")
        src.mkdir(parents=True)
        out.mkdir()
        for name in ("A.txt", "B.txt"):
            (src / name).write_bytes(name.encode())

    def execute() -> None:
        for path in src.glob("*.txt"):
            if command.startswith("cp"):
                shutil.copyfile(path, out / path.name)
                if "rm src" in command:
                    path.unlink()
            else:
                path.rename(out / path.name)
        if "./generate" in command:
            (src / "A.txt").touch()

    await asyncio.to_thread(prepare)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "transfer", True, str(repo))
    await asyncio.to_thread(execute)
    await finalize_mutation_tracking(tracker, context, "transfer")
    await asyncio.to_thread(tracker.rollback_turns, {1})
    for name in ("A.txt", "B.txt"):
        if "./generate" not in command:
            assert not await asyncio.to_thread((out / name).exists)
            assert await asyncio.to_thread((src / name).read_bytes) == name.encode()
        else:
            assert await asyncio.to_thread((out / name).read_bytes) == name.encode()


@pytest.mark.parametrize("budget", [1, 32768])
async def test_glob_never_borrows_an_unrelated_same_name_backup(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], monkeypatch: pytest.MonkeyPatch, budget: int
) -> None:
    from chrys.service.mutations import pipeline

    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 1)
    monkeypatch.setattr(pipeline, "_MAX_TRANSFER_NAMES", budget)
    scan_paths = WorkspaceScanner.scan_paths

    def scan_concrete(
        scanner: WorkspaceScanner, paths: list[str], *, shallow_depth: int = 1, links: dict[str, int] | None = None
    ):
        # Windows rejects a wildcard as an invalid filename instead of reporting absence.
        if any("*" in path for path in paths):
            raise OSError(errno.EINVAL, "invalid filename")
        return scan_paths(scanner, paths, shallow_depth=shallow_depth, links=links)

    monkeypatch.setattr(WorkspaceScanner, "scan_paths", scan_concrete)
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    source, out = repo / "src" / "group", repo / "out"
    other = source.parent / "a.txt"

    def prepare() -> None:
        (repo / ".gitignore").write_bytes(b"/src/\n")
        source.mkdir(parents=True)
        out.mkdir()
        other.write_bytes(b"unrelated")
        (source / "a.txt").write_bytes(b"only copy")
        (source / "b.txt").write_bytes(b"second")

    await asyncio.to_thread(prepare)
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    command = "mv src/*/*.txt out/ && rm src/a.txt"
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "move", True, str(repo))
    for name in ("a.txt", "b.txt"):
        await asyncio.to_thread((source / name).rename, out / name)
    await asyncio.to_thread(other.unlink)
    await finalize_mutation_tracking(tracker, ctx, "move")
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread(other.read_bytes) == b"unrelated"
    assert await asyncio.to_thread((out / "a.txt").read_bytes) == b"only copy"
    assert await asyncio.to_thread((out / "b.txt").read_bytes) == b"second"


@pytest.mark.parametrize("command", ["(true) >& peer; true", "chmod 500 .; (true) > peer; chmod 700 ."])
async def test_failed_group_redirect_cannot_claim_empty_file(tmp_path: Path, workspace: Path, command: str) -> None:
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(tracker, "git_bash", {"command": command}, "group", True, str(workspace))
    # Simulate a failed redirect masked by the last command, independent of shell dialect and user privileges.
    peer = workspace / "peer"
    await asyncio.to_thread(peer.touch)
    await finalize_mutation_tracking(tracker, ctx, "group")
    plan = tracker.get_rollback_plan()
    assert dict(plan.exclusions)[str(peer)] is RollbackExclusionReason.UNVERIFIED_CONTENT
    await asyncio.to_thread(tracker.rollback_turns, {1}, plan=plan)
    assert await asyncio.to_thread(peer.read_bytes) == b""


@pytest.mark.parametrize("shell", ["git_bash", "pwsh", "cmd"])
async def test_file_move_does_not_own_children_of_a_replacement_directory(
    tmp_path: Path, workspace: Path, shell: str
) -> None:
    original, dest = workspace / "f", workspace / "d"
    await asyncio.to_thread(original.write_bytes, b"user")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    command = "mv f d && rm d && mkdir d && touch d/n"
    ctx = await prepare_mutation_tracking(tracker, shell, {"command": command}, "move", True, str(workspace))
    await asyncio.to_thread(original.rename, dest)
    await asyncio.to_thread(dest.unlink)
    await asyncio.to_thread(dest.mkdir)
    await asyncio.to_thread((dest / "n").touch)
    await finalize_mutation_tracking(tracker, ctx, "move")
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread(original.read_bytes) == b"user"
    # Only the POSIX command establishes that touch created the child.
    # The preceding file move alone cannot authorize removing it.
    assert await asyncio.to_thread((dest / "n").exists) is (shell != "git_bash")


@pytest.mark.parametrize("missing", ["missing", "final/missing"])
@pytest.mark.parametrize("chain", [False, True])
async def test_failed_second_move_cannot_hide_a_completed_move(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], missing: str, chain: bool
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    src, dest = repo / "src", repo / "final"
    await asyncio.to_thread((repo / ".gitignore").write_bytes, b"/src/\n")
    await asyncio.to_thread((src / "sub").mkdir, parents=True)
    await asyncio.to_thread((src / "sub/user").write_bytes, b"only copy")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    move = "mv src tmp && mv tmp final" if chain else "mv src final"
    command = f"{move} && mv {missing} final"
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "move", True, str(repo))
    if chain:
        src = await asyncio.to_thread(src.rename, repo / "tmp")
    await asyncio.to_thread(src.rename, dest)
    with pytest.raises(FileNotFoundError):
        await asyncio.to_thread((repo / missing).rename, dest / "missing")
    await finalize_mutation_tracking(tracker, ctx, "move", tool_errored=True)
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread((dest / "sub/user").read_bytes) == b"only copy"


def test_shell_redirect_preserves_path_spelling_and_directory_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.service.mutations.detector import ShellMutationDetector

    (tmp_path / "sub").mkdir()
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    command = r"cd sub && cd - && echo ok > here && cd && echo ok > there && Write-Output ok > C:\temp\out.txt"
    paths = ShellMutationDetector.detect_targets(command, str(tmp_path))
    assert [path for path, _ in paths] == [str(tmp_path / "here"), str(home / "there"), str(home / r"C:\temp\out.txt")]


def test_backslashes_in_windows_transfer_and_posix_redirect(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from dataclasses import replace

    from chrys.service.mutations import detector

    platform = detector.get_platform()
    monkeypatch.setattr(detector, "get_platform", lambda: replace(platform, os_name="windows"))
    folder = tmp_path / r"one\two"
    folder.mkdir(parents=True)
    paths, moves, _ = detector.ShellMutationDetector.inspect_command(
        r"cd one\two && mv src\*.txt out && echo ok > log\out.txt", str(tmp_path)
    )
    assert moves[0].source == str(folder / r"src\*.txt")
    assert paths[-1][0] == str(folder / r"log\out.txt")
    monkeypatch.setattr(detector, "get_platform", lambda: replace(platform, os_name="linux"))
    paths = detector.ShellMutationDetector.detect_targets(r"echo ok > a\$b.txt", str(tmp_path))
    assert paths[0][0] == str(tmp_path / "a$b.txt")

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Preserve displaced files behind shell aliases and stat-identical directory transfers."""

from __future__ import annotations

import asyncio
import os
from pathlib import Path

import pytest

from chrys.foundation.platform import get_platform
from chrys.service.mutations import pipeline
from chrys.service.mutations.store import FileProbe, SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from tests.service.mutations.shell_capture import run_and_reopen
from tests.support.symlinks import symlink_or_skip

pytestmark = pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell and links")


@pytest.mark.parametrize("insert_link", [True, False])
async def test_intervening_entry_kind_change_preserves_identical_bytes(tmp_path: Path, insert_link: bool) -> None:
    root = tmp_path.resolve() / "work"
    root.mkdir()
    target = root / "f"
    target.write_bytes(b"orig")
    tracker = MutationTracker(SnapshotStore(root.parent / "session"))
    tracker.start_turn(1)
    source = root / "src"
    if not insert_link:
        symlink_or_skip(source, Path("one"))
    command = "printf one > f" if insert_link else "mv src f"
    ctx = await pipeline.prepare_mutation_tracking(tracker, "shell", {"command": command}, "first", True, str(root))
    if insert_link:
        target.write_bytes(b"one")
    else:
        source.replace(target)
    await pipeline.finalize_mutation_tracking(tracker, ctx, "first")
    target.unlink()
    if insert_link:
        symlink_or_skip(target, Path("one"))
    else:
        target.write_bytes(b"one")
    ctx = await pipeline.prepare_mutation_tracking(tracker, "shell", {"command": "rm f"}, "last", True, str(root))
    target.unlink()
    await pipeline.finalize_mutation_tracking(tracker, ctx, "last")
    tracker.cleanup_unused_snapshots()
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    assert any(
        s.path == str(target) and s.is_symlink == insert_link and s.content_hash == tracker.store.content_hash(b"one")
        for s in tracker.get_rollback_plan().recovery_snapshots
    )


@pytest.mark.parametrize("command", ["mv src/* dst/", "cp -p src/* dst/ && rm src/f"])
async def test_glob_overwrite_preserving_size_and_mtime_restores_both_files(tmp_path: Path, command: str) -> None:
    root = tmp_path.resolve() / "work"
    source, dest = root / "src/f", root / "dst/f"

    def prepare() -> None:
        for path, data in [(source, b"new"), (dest, b"old")]:
            path.parent.mkdir(parents=True)
            path.write_bytes(data)
            os.utime(path, (1_700_000_000, 1_700_000_000))

    await asyncio.to_thread(prepare)
    tracker = await run_and_reopen(root, command)
    assert await asyncio.to_thread(dest.read_bytes) == b"new"
    results = await asyncio.to_thread(tracker.rollback_turns, {1})
    assert {row.path for row in results if row.ok} == {str(source), str(dest)}
    assert await asyncio.to_thread(source.read_bytes) == b"new"
    assert await asyncio.to_thread(dest.read_bytes) == b"old"


@pytest.mark.parametrize(
    "prefix", ["", "ln source alias && ", "ln -s source alias && ", "ln source tmp && mv tmp alias && "]
)
@pytest.mark.parametrize("suffix", ["", " && rm alias"])
async def test_indirect_shell_write_exports_original_without_restoring_referent(
    tmp_path: Path, prefix: str, suffix: str
) -> None:
    root = tmp_path.resolve() / "work"
    await asyncio.to_thread(root.mkdir)
    source = root / "source"
    await asyncio.to_thread(source.write_bytes, b"only")
    if not prefix:
        await asyncio.to_thread(symlink_or_skip, root / "alias", Path("source"))
    tracker = await run_and_reopen(root, f"{prefix}printf changed > alias{suffix}")
    plan = tracker.get_rollback_plan()
    assert str(source) not in plan.paths
    assert plan.warnings
    assert any(s.path == str(source) for s in plan.recovery_snapshots)
    exports: list[str] = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, recovery_paths=exports)
    assert await asyncio.to_thread(source.read_bytes) == b"changed"
    assert any(p.read_bytes() == b"only" for folder in exports for p in Path(folder).glob("[0-9]*"))


@pytest.mark.parametrize(
    ("existing", "command", "target"),
    [
        (True, "mv temp alias && printf changed > alias", "source"),
        (True, "mv temp dir/alias && printf changed > dir/alias", "dir/source"),
        (False, "ln -s source temp && mv temp dir/alias && printf changed > dir/alias", "dir/source"),
        (False, "ln -s ../source dir/alias && printf changed | tee dir/alias", "source"),
        (False, "ln -s source temp && ln -s temp alias && printf changed > alias", "source"),
        (True, "ln -s temp alias && printf changed > alias", "source"),
        (False, "ln source dir/y && printf new >> dir/y && printf new >> dir/y && cp source dir/c", "source"),
    ],
)
async def test_link_origin_uses_final_parent_and_follows_intermediates(
    tmp_path: Path, existing: bool, command: str, target: str
) -> None:
    root = tmp_path.resolve() / "work"
    await asyncio.to_thread((root / "dir").mkdir, parents=True)
    await asyncio.to_thread((root / "source").write_bytes, b"aaa")
    await asyncio.to_thread((root / "dir/source").write_bytes, b"bbb")
    await asyncio.to_thread((root / "dir/c").write_bytes, b"ccc")
    if existing:
        await asyncio.to_thread(symlink_or_skip, root / "temp", Path("source"))
    tracker = await run_and_reopen(root, command)
    plan = tracker.get_rollback_plan()
    assert str(root / target) not in plan.paths
    assert {s.path for s in plan.recovery_snapshots} == {str(root / target)}


@pytest.mark.parametrize("routes", [1, 2])
async def test_existing_dangling_link_and_new_intermediates_respect_route_limit(
    tmp_path: Path, routes: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path.resolve() / "work"
    await asyncio.to_thread(root.mkdir)
    source = root / "source"
    await asyncio.to_thread(source.write_bytes, b"only")
    await asyncio.to_thread(symlink_or_skip, root / "alias", Path("temp"))
    monkeypatch.setattr(pipeline, "_MAX_EXPANDED_ROUTES", routes)
    tracker = await run_and_reopen(root, "ln -s source m && ln -s m temp && printf changed > alias")
    plan = tracker.get_rollback_plan()
    assert plan.warnings
    assert str(source) not in plan.paths
    assert bool(plan.recovery_snapshots) == (routes == 2)


@pytest.mark.parametrize("case", ["outside", "bytes", "files", "unchanged"])
async def test_link_probe_is_optional_and_stays_inside_workspace(
    tmp_path: Path, case: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path.resolve() / "work"
    await asyncio.to_thread(root.mkdir)
    source = (root.parent if case == "outside" else root) / "source"
    await asyncio.to_thread(source.write_bytes, b"only")
    await asyncio.to_thread(symlink_or_skip, root / "alias", source)
    if case == "bytes":
        monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_BYTES", 2)
    if case == "files":
        monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 0)
    command = "printf only > alias" if case == "unchanged" else "printf changed > alias"
    tracker = await run_and_reopen(root, command)
    assert not tracker.get_rollback_plan().recovery_snapshots
    assert not tracker.store.blob_exists(tracker.store.content_hash(b"only"))
    assert bool(tracker.get_rollback_plan().warnings) == (case != "unchanged")


@pytest.mark.parametrize(
    ("prefix", "move", "alias"),
    [
        ("", "mv before after", "after/f"),
        ("ln -s ../source before/f && ", "mv before after", "after/f"),
        ("ln source before/f && ", "mv before after", "after/f"),
        ("", "mv before temp && mv temp after", "after/f"),
        ("", "mv before parent/", "parent/before/f"),
    ],
)
async def test_link_write_through_moved_directory_exports_original(
    tmp_path: Path, prefix: str, move: str, alias: str
) -> None:
    root = tmp_path.resolve() / "work"
    await asyncio.to_thread((root / "before").mkdir, parents=True)
    await asyncio.to_thread((root / "parent").mkdir)
    source = root / "parent/source" if alias.startswith("parent/") else root / "source"
    await asyncio.to_thread(source.write_bytes, b"only")
    if not prefix:
        await asyncio.to_thread(symlink_or_skip, root / "before/f", Path("../source"))
    tracker = await run_and_reopen(root, f"{prefix}{move} && printf changed > {alias} && rm {alias}")
    plan = tracker.get_rollback_plan()
    assert str(source) not in plan.paths
    exports: list[str] = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, recovery_paths=exports)
    assert await asyncio.to_thread(source.read_bytes) == b"changed"
    assert any(p.read_bytes() == b"only" for folder in exports for p in Path(folder).glob("[0-9]*"))


@pytest.mark.parametrize(
    "command",
    [
        "ln -s dir alias && printf changed >alias/file && rm alias",
        "ln -s dir alias && (cd alias && printf changed >file) && rm alias",
        "ln -s dir temp && mv temp alias && printf changed >alias/file && rm alias",
        "ln -s ../dir sub/alias && printf changed | tee sub/alias/file && rm sub/alias",
        "ln -s dir temp && ln -s temp alias && printf changed >alias/file",
        "rm alias && ln -s dir alias && printf changed >alias/file && rm alias",
        "ln -s dir/file alias && sh -c 'printf changed >alias' && rm alias",
        "ln -s dir alias && sh -c 'cd alias && printf changed >file' && rm alias",
    ],
)
async def test_transient_directory_link_exports_only_displaced_file(tmp_path: Path, command: str) -> None:
    root = tmp_path.resolve() / "work"
    await asyncio.to_thread((root / "dir").mkdir, parents=True)
    await asyncio.to_thread((root / "sub").mkdir)
    if command.startswith("rm alias"):
        await asyncio.to_thread(symlink_or_skip, root / "alias", Path("sub"))
    source = root / "dir/file"
    await asyncio.to_thread(source.write_bytes, b"only")
    await asyncio.to_thread((root / "dir/other").write_bytes, b"unrelated")
    tracker = await run_and_reopen(root, command)
    plan = tracker.get_rollback_plan()
    assert str(source) not in plan.paths
    assert {snapshot.path for snapshot in plan.recovery_snapshots} == {str(source)}
    assert not tracker.store.blob_exists(tracker.store.content_hash(b"unrelated"))
    exports: list[str] = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, recovery_paths=exports)
    assert await asyncio.to_thread(source.read_bytes) == b"changed"
    assert any(p.read_bytes() == b"only" for folder in exports for p in Path(folder).glob("[0-9]*"))


@pytest.mark.parametrize(
    "operation",
    [
        "rm via/file",
        "mv via/file saved",
        "mv sub/file via/file",
        "mv sub/file via",
        "cp sub/file via",
        "mv sub/* via",
        "cp sub/* via",
    ],
)
async def test_transient_directory_link_preserves_entry_changes(tmp_path: Path, operation: str) -> None:
    root = tmp_path.resolve() / "work"
    await asyncio.to_thread((root / "dir").mkdir, parents=True)
    await asyncio.to_thread((root / "sub").mkdir)
    source = root / "dir/file"
    await asyncio.to_thread(source.write_bytes, b"only")
    await asyncio.to_thread((root / "sub/file").write_bytes, b"replacement")
    tracker = await run_and_reopen(root, f"ln -s dir via && {operation} && rm via")
    plan = tracker.get_rollback_plan()
    assert str(source) not in plan.paths
    exports: list[str] = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, recovery_paths=exports)
    assert any(p.read_bytes() == b"only" for folder in exports for p in Path(folder).glob("[0-9]*"))
    if operation.startswith(("rm", "mv via")):
        assert not source.exists()
    else:
        assert await asyncio.to_thread(source.read_bytes) == b"replacement"


async def test_unlink_through_temporary_directory_link_saves_entry_only(tmp_path: Path) -> None:
    root = tmp_path.resolve() / "work"
    await asyncio.to_thread((root / "dir").mkdir, parents=True)
    await asyncio.to_thread((root / "other").write_bytes, b"untouched")
    link = root / "dir/file"
    await asyncio.to_thread(symlink_or_skip, link, Path("../other"))
    tracker = await run_and_reopen(root, "ln -s dir via && rm via/file && rm via")
    plan = tracker.get_rollback_plan()
    assert str(link) not in plan.paths
    assert [(snap.path, snap.is_symlink) for snap in plan.recovery_snapshots] == [(str(link), True)]
    assert not tracker.store.blob_exists(tracker.store.content_hash(b"untouched"))
    exports: list[str] = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, recovery_paths=exports)
    assert any(p.read_bytes() == b"../other" for folder in exports for p in Path(folder).glob("[0-9]*"))
    assert not link.is_symlink()


@pytest.mark.parametrize(
    "operation", ["cp sub/.env", "mv sub/.env", "cp sub/.e*", "mv sub/.e*", "cp -R sub/.", "cp sub/*"]
)
@pytest.mark.parametrize("link", ["ln -s dir via", "ln -s dir tmp && mv tmp via"])
async def test_transient_link_dotfile_requires_an_explicit_match(tmp_path: Path, operation: str, link: str) -> None:
    root = tmp_path.resolve() / "work"
    (root / "dir").mkdir(parents=True)
    (root / "sub").mkdir()
    original = root / "dir/.env"
    original.write_bytes(b"draft")
    (root / "sub/.env").write_bytes(b"replacement")
    (root / "sub/visible").write_bytes(b"visible")
    tracker = await run_and_reopen(root, f"{link} && {operation} via && rm via")
    if operation == "cp sub/*":
        assert original.read_bytes() == b"draft"
        assert not tracker.store.blob_exists(tracker.store.content_hash(b"draft"))
        return
    assert original.read_bytes() == b"replacement"
    exports: list[str] = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, recovery_paths=exports)
    assert any(p.read_bytes() == b"draft" for folder in exports for p in Path(folder).glob("[0-9]*"))


@pytest.mark.parametrize("command", ["rm via/file && printf new >via/file", "printf new >via/file && rm via/file"])
async def test_temporary_link_tracks_both_unlink_and_redirect(tmp_path: Path, command: str) -> None:
    root = tmp_path.resolve() / "work"
    (root / "dir").mkdir(parents=True)
    (root / "target").write_bytes(b"draft")
    symlink_or_skip(root / "dir/file", Path("../target"))
    tracker = await run_and_reopen(root, f"ln -s dir via && {command} && rm via")
    exports: list[str] = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, recovery_paths=exports)
    recovered = {p.read_bytes() for folder in exports for p in Path(folder).glob("[0-9]*")}
    assert b"../target" in recovered
    assert b"draft" in recovered or (root / "target").read_bytes() == b"draft"


@pytest.mark.parametrize("move", ["mv sub/Dir top", "mv sub/Dir tmp && mv tmp top"])
async def test_directory_moved_out_of_link_keeps_source_route(tmp_path: Path, move: str) -> None:
    root = tmp_path.resolve() / "work"
    (root / "real/Dir").mkdir(parents=True)
    (root / "real/Dir/file").write_bytes(b"original")
    tracker = await run_and_reopen(root, f"ln -s real sub && {move} && printf new >top/file")
    exports: list[str] = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, recovery_paths=exports)
    assert any(p.read_bytes() == b"original" for folder in exports for p in Path(folder).glob("[0-9]*"))


@pytest.mark.parametrize(
    ("command", "target"),
    [
        ("ln -sf source alias", "alias"),
        ("ln -f source alias", "alias"),
        ("ln -sf ../source dir", "dir/source"),
        ("ln -sf ../source dir/alias", "dir/alias"),
        ("ln -s dir via && ln -sf ../source via/alias && rm via", "dir/alias"),
        ("ln -sf source existing", "existing"),
    ],
)
async def test_link_replacement_keeps_original_entry_only(tmp_path: Path, command: str, target: str) -> None:
    root = tmp_path.resolve() / "work"
    (root / "dir").mkdir(parents=True)
    (root / "source").write_bytes(b"new")
    original = root / target
    if target == "existing":
        symlink_or_skip(original, Path("old"))
        (root / "old").write_bytes(b"untouched")
    else:
        original.write_bytes(b"draft")
    tracker = await run_and_reopen(root, command)
    plan = tracker.get_rollback_plan()
    assert str(original) not in plan.paths
    assert [(s.path, s.is_symlink) for s in plan.recovery_snapshots] == [(str(original), target == "existing")]
    exports: list[str] = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, recovery_paths=exports)
    expected = b"old" if target == "existing" else b"draft"
    assert any(p.read_bytes() == expected for folder in exports for p in Path(folder).glob("[0-9]*"))
    assert not tracker.store.blob_exists(tracker.store.content_hash(b"untouched"))


@pytest.mark.parametrize(
    ("copy", "writer"),
    [
        ("cp -P temp alias", "alias"),
        ("cp -P temp alias && ln -s alias other", "other"),
        ("cp -a temp alias", "alias"),
        ("cp -R temp dir/alias", "dir/alias"),
        ("cp -P temp dir/", "dir/temp"),
        ("ln -s source tmp && cp -P tmp alias", "alias"),
        ("cp -R before dir/after", "dir/after/temp"),
    ],
)
async def test_write_through_copied_link_uses_its_new_parent(tmp_path: Path, copy: str, writer: str) -> None:
    root = tmp_path.resolve() / "work"
    (root / "dir").mkdir(parents=True)
    (root / "before").mkdir()
    for directory in (root, root / "dir", root / "before"):
        (directory / "source").write_bytes(b"untouched")
    if writer == "dir/after/temp":
        symlink_or_skip(root / "before/temp", Path("../source"))
    else:
        symlink_or_skip(root / "temp", Path("source"))
    source = root / ("dir/source" if writer.startswith("dir/") else "source")
    source.write_bytes(b"draft")
    tracker = await run_and_reopen(root, f"{copy} && printf new >{writer} && rm {writer}")
    plan = tracker.get_rollback_plan()
    assert str(source) not in plan.paths
    assert any(s.path == str(source) for s in plan.recovery_snapshots)
    exports: list[str] = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, recovery_paths=exports)
    assert source.read_bytes() == b"new"
    assert any(p.read_bytes() == b"draft" for folder in exports for p in Path(folder).glob("[0-9]*"))


@pytest.mark.parametrize(
    ("command", "changed"),
    [
        ("cp -P src/* dst && printf new >dst/link && rm dst/link", True),
        ("cp -a src/l* dst/ && printf new >dst/link", True),
        ("cp -P src/* via && printf new >via/link && rm via/link", True),
        ("cp -P src/link via && printf new >dst/link && rm dst/link", True),
        ("cp -P src/l* dst/renamed && printf new >dst/renamed", True),
        ("cp -P src/* dst && rm dst/link", False),
        ("cp -P src/* dst && printf new >dst/.hidden", False),
    ],
)
async def test_glob_link_copy_only_follows_written_alias(
    tmp_path: Path, command: str, changed: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path.resolve() / "work"
    (root / "src").mkdir(parents=True)
    (root / "dst").mkdir()
    symlink_or_skip(root / "via", Path("dst"), target_is_directory=True)
    for link, target in (("link", "draft"), ("other", "private"), (".hidden", "private")):
        symlink_or_skip(root / "src" / link, Path("..") / target)
    draft = root / "draft"
    draft.write_bytes(b"old")
    (root / "private").write_bytes(b"untouched")
    reads: set[str] = set()
    original = SnapshotStore.probe

    def probe(store: SnapshotStore, path: str) -> FileProbe:
        reads.add(path)
        return original(store, path)

    monkeypatch.setattr(SnapshotStore, "probe", probe)
    tracker = await run_and_reopen(root, command)
    assert str(root / "private") not in reads
    assert (str(draft) in reads) == changed
    assert draft.read_bytes() == (b"new" if changed else b"old")
    if changed:
        exports: list[str] = []
        await asyncio.to_thread(tracker.rollback_turns, {1}, recovery_paths=exports)
        assert draft.read_bytes() == b"new"
        assert any(p.read_bytes() == b"old" for folder in exports for p in Path(folder).glob("[0-9]*"))


@pytest.mark.parametrize(
    ("command", "observed"),
    [
        ("cp -P temp alias && rm alias", "alias"),
        ("cp -P temp alias && printf x >other", "alias"),
        ("ln -snf source via", "via"),
        ("ln -s old folder && cp -P temp folder/alias && rm folder/alias folder", "folder"),
    ],
)
async def test_link_only_operation_does_not_read_referent(
    tmp_path: Path, command: str, observed: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path.resolve() / "work"
    (root / "old").mkdir(parents=True)
    symlink_or_skip(root / "via", Path("old"), target_is_directory=True)
    symlink_or_skip(root / "temp", Path("source"))
    (root / "old/source").write_bytes(b"private")
    (root / "source").write_bytes(b"private")
    reads: set[str] = set()
    original = SnapshotStore.probe

    def probe(store: SnapshotStore, path: str) -> FileProbe:
        reads.add(path)
        return original(store, path)

    monkeypatch.setattr(SnapshotStore, "probe", probe)
    await run_and_reopen(root, command)
    assert str(root / observed) in reads
    assert reads.isdisjoint({str(root / "source"), str(root / "old/source")})


@pytest.mark.parametrize("create", ["cp -P temp", "ln -sf source"])
@pytest.mark.parametrize("alias", ["other", "via"])
@pytest.mark.parametrize("writer", ["dir", "alias"])
async def test_alias_parent_change_preserves_indirect_write(
    tmp_path: Path, create: str, alias: str, writer: str
) -> None:
    root = tmp_path.resolve() / "work"
    (root / "dir").mkdir(parents=True)
    (root / "before").mkdir()
    (root / "before/source").write_bytes(b"unrelated")
    source = root / "dir/source"
    source.write_bytes(b"draft")
    symlink_or_skip(root / "temp", Path("source"))
    if alias == "via":
        symlink_or_skip(root / "via", Path("before"), target_is_directory=True)
    output = "dir" if writer == "dir" else alias
    tracker = await run_and_reopen(
        root,
        f"ln -snf dir {alias} && {create} {alias}/alias && printf new >{output}/alias && rm {alias}/alias {alias}",
    )
    plan = tracker.get_rollback_plan()
    assert str(source) not in plan.paths
    assert any(s.path == str(source) for s in plan.recovery_snapshots)
    exports: list[str] = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, recovery_paths=exports)
    assert source.read_bytes() == b"new"
    assert any(p.read_bytes() == b"draft" for folder in exports for p in Path(folder).glob("[0-9]*"))

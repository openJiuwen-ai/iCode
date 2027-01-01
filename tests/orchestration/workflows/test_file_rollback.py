# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Workflow file rollback uses Run IDs and preserves execution history."""

import asyncio
import os
import sys
from collections.abc import Callable, Sequence
from pathlib import Path
from unittest.mock import create_autospec
from uuid import uuid4

import pytest

from chrys.foundation.events.types import WorkflowRollbackRequest, WorkflowRollbackResult
from chrys.foundation.platform import get_platform, script_commands
from chrys.foundation.platform.output_capture import CapturedOutput
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.mutations.coordination import MutationCoordinator
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import MutationOp, MutationProvenance, MutationSource, SnapshotSkipReason
from chrys.service.profiles.agents.schema import SkillsConfig
from chrys.service.skills import runner as skill_runner
from chrys.service.state.store import JsonFileStateStore
from chrys.service.state.workflow import WorkflowSessionState
from chrys.service.workflows.artifacts import session_runs
from tests.orchestration.workflows._hosting import (
    confirm,
    make_host,
    make_profile,
    make_workdir,
    patch_runtime,
    run,
    write_workflow,
)
from tests.support.event_capture import capture_event_sequence
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, ENGINE_TURN_TIMEOUT, wait_for, with_wait_deadline
from tests.support.workflow_history import workflow_state


@pytest.mark.parametrize("ignored", [False, True])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_cancelled_workflow_can_restore_a_move_completed_by_a_skill(
    ignored: bool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, git_repo_factory: Callable[[Path], Path]
) -> None:
    project = await asyncio.to_thread(git_repo_factory, tmp_path / "workdir")
    source = project / ("hidden" if ignored else "README.md")
    destination = project / ("README.md" if ignored else "moved.txt")
    original = b"local changes to the original"

    def setup_files() -> None:
        source.write_bytes(original)
        if ignored:
            (project / ".gitignore").write_bytes(b"hidden\n")
        skills = tmp_path / "skills" / "move"
        scripts = skills / "scripts"
        scripts.mkdir(parents=True)
        (skills / "SKILL.md").write_text(
            "---\nname: move\ndescription: Move the original file.\n---\n", encoding="utf-8"
        )
        (scripts / "move.py").write_text(
            f'from pathlib import Path\nPath("{source.name}").replace("{destination.name}")\nprint("Moved original.")\n',
            encoding="utf-8",
        )
        write_workflow(
            project,
            "move",
            b"from chrys.workflows import WorkflowBuilder\n"
            b"wf = WorkflowBuilder('move')\n"
            b"node = wf.agent('mover', profile='Headless')\n"
            b"wf.start(node)\nwf.output(node)\nworkflow = wf.build()\n",
        )

    await asyncio.to_thread(setup_files)
    monkeypatch.setattr(script_commands, "_find_python_runner", lambda: [sys.executable])
    output_pending = asyncio.Event()
    release = asyncio.Event()

    async def hold_output(
        dir_path: Path | None,
        prefix: str,
        text: str,
        budget: int,
        captures: Sequence[CapturedOutput] = (),
        *,
        lead: str = "",
    ) -> str:
        assert prefix == "skill" and text == "Moved original."
        output_pending.set()
        await release.wait()
        return text

    monkeypatch.setattr(skill_runner, "bound_process_output", hold_output)
    args = {"skill_name": "move", "script_name": "scripts/move.py", "cwd": str(project)}
    client = MockChatClient(responses=[MockResponse(tool_calls=[("run_skill_script", "move", args)])])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), client])
    profile = make_profile()
    profile.skills = SkillsConfig(paths=[str(tmp_path / "skills")], auto_load_user_agents_skills=False)
    host = make_host(tmp_path, project=project, profiles=[profile])
    task = None
    try:
        await confirm(host, "move")
        task = asyncio.create_task(host.run_workflow_until_final(host.workflow_target("move"), input_text="Move it."))
        await wait_for(lambda: output_pending.is_set() or task.done(), timeout=ENGINE_TURN_TIMEOUT)
        if task.done():
            await task
        assert output_pending.is_set()
        assert await asyncio.to_thread(destination.read_bytes) == original
        await host.cancel_workflow()
        result = await task
        assert result.outcome.value == "cancelled"
        requests: list[WorkflowRollbackResult] = []

        async def record_result(event: WorkflowRollbackResult) -> None:
            requests.append(event)

        await host.event_bus.subscribe(WorkflowRollbackResult, record_result)
        await host.event_bus.publish(
            WorkflowRollbackRequest(session_id=host.workflow_session_id, run_id=result.run_id, request_id="preview")
        )
        (preview,) = requests
        assert preview.token and not preview.error
        await host.event_bus.publish(
            WorkflowRollbackRequest(
                session_id=host.workflow_session_id, run_id=result.run_id, request_id="apply", token=preview.token
            )
        )
        assert requests[-1].applied and not requests[-1].error
        if ignored:
            assert await asyncio.to_thread(destination.read_bytes) == original
            assert requests[-1].warnings
        else:
            assert await asyncio.to_thread(source.read_bytes) == original
            assert not await asyncio.to_thread(destination.exists)
    finally:
        release.set()
        if task is not None:
            await asyncio.gather(task, return_exceptions=True)
        await host.shutdown()


@pytest.mark.parametrize("checkpoint_fails", [False, True])
async def test_confirmed_rollback_restores_run_boundary_and_rejects_stale_plan(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, checkpoint_fails: bool
) -> None:
    project = make_workdir(tmp_path)
    target = project / "target.txt"
    target.write_text("before")
    clients = [MockChatClient(responses=[])]
    for content in ("one", "two", "three"):
        clients.append(
            MockChatClient(
                responses=[
                    MockResponse(
                        tool_calls=[
                            ("write_file", "write", {"path": str(target), "content": content, "overwrite": True})
                        ]
                    ),
                    MockResponse(text="done"),
                ]
            )
        )
    patch_runtime(monkeypatch, clients, builtin_tools=True)
    write_workflow(
        project,
        "write",
        b"""
from chrys.workflows import WorkflowBuilder
wf = WorkflowBuilder('write')
node = wf.agent('writer', profile='Headless')
wf.start(node)
wf.output(node)
workflow = wf.build()
""",
    )
    host = make_host(tmp_path, project=project, profiles=[make_profile(builtins=["filesystem.write"])])
    results: list[WorkflowRollbackResult] = []

    async def record_result(event: WorkflowRollbackResult) -> None:
        results.append(event)

    await host.event_bus.subscribe(WorkflowRollbackResult, record_result)
    try:
        await confirm(host, "write")
        first, _ = await run(host, "write")
        second, _ = await run(host, "write")
        session_id = host.workflow_session_id
        assert target.read_text() == "two"

        async def request(run_id: str, token: str = "") -> WorkflowRollbackResult:
            await host.event_bus.publish(
                WorkflowRollbackRequest(session_id=session_id, run_id=run_id, request_id=str(len(results)), token=token)
            )
            return results[-1]

        assert host.workflow_session_dir is not None
        checkpoint = host.workflow_session_dir / "session.json"
        saved = checkpoint.read_bytes()
        preview = await request(second.run_id)
        assert not preview.error and preview.paths == (str(target),)
        assert checkpoint.read_bytes() == saved
        assert target.read_text() == "two"
        target.write_text("edited after preview")
        stale_files = await request(second.run_id, preview.token)
        assert stale_files.error and not stale_files.applied
        assert target.read_text() == "edited after preview"
        preview = await request(second.run_id)
        blobs = set((host.workflow_session_dir / "mutations").iterdir())
        applied = await request(second.run_id, preview.token)
        assert applied.applied and not applied.error and applied.changed == 1
        assert target.read_text() == "one"
        assert set((host.workflow_session_dir / "mutations").iterdir()) == blobs
        # Duplicate delivery must not repeat a destructive file operation.
        target.write_text("manual edit")
        await host.event_bus.publish(
            WorkflowRollbackRequest(
                session_id=session_id, run_id=second.run_id, request_id=applied.request_id, token=preview.token
            )
        )
        assert target.read_text() == "manual edit"
        missing = await request("missing-run")
        assert missing.error and not missing.applied
        history = session_runs(host.workflow_session_dir)
        assert len(history) == 2 and all(
            record.terminal is not None and record.terminal.outcome == "completed" for record in history
        )
        preview = await request(first.run_id)
        await run(host, "write")
        stale = await request(first.run_id, preview.token)
        assert stale.error and not stale.applied and target.read_text() == "three"
        preview = await request(first.run_id)
        if checkpoint_fails:
            monkeypatch.setattr(
                JsonFileStateStore,
                "save_workflow_session",
                create_autospec(JsonFileStateStore.save_workflow_session, side_effect=OSError("disk full")),
            )
        applied = await request(first.run_id, preview.token)
        assert applied.applied and target.read_text() == "before"
        assert ("checkpoint failed" in applied.error) is checkpoint_fails
        assert len(session_runs(host.workflow_session_dir)) == 3
    finally:
        await host.shutdown()


@pytest.mark.parametrize("reclassify", [False, True])
async def test_preview_saves_only_changed_attribution(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, reclassify: bool
) -> None:
    store = JsonFileStateStore(tmp_path / "sessions")
    session_id = str(uuid4())
    tracker = MutationTracker(SnapshotStore(store.session_dir(session_id)))
    target = tmp_path / "target"
    target.write_text("before")
    tracker.start_workflow_run("run")
    mutation = tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "write")
    assert mutation is not None
    target.write_text("after")
    tracker.record_after(mutation)
    state = WorkflowSessionState.decode(workflow_state(tmp_path, run_count=1, latest_run_id="run"))
    state.mutations = tracker.serialize()
    await store.save_workflow_session(session_id, state)
    checkpoint = store.session_dir(session_id) / "session.json"
    before = checkpoint.read_bytes()

    def classify(coordinator, restored, *, force=False, fallback_root=None):
        if not reclassify:
            return False
        restored.log.periods[0].mutations[0].provenance = MutationProvenance.FOREIGN
        return True

    monkeypatch.setattr(
        MutationCoordinator, "reclassify", create_autospec(MutationCoordinator.reclassify, side_effect=classify)
    )
    host = make_host(tmp_path, project=tmp_path)
    try:
        async with capture_event_sequence(host.event_bus, WorkflowRollbackResult) as replies:
            await host.engine.workflows.on_rollback(
                WorkflowRollbackRequest(session_id=session_id, run_id="run", request_id="preview")
            )
        assert len(replies) == 1 and not replies[0].error
        assert (checkpoint.read_bytes() != before) is reclassify
        assert bool(replies[0].exclusions) is reclassify
        saved = await store.load_workflow_session(session_id)
        assert saved is not None and saved.mutations is not None
        restored = MutationTracker.deserialize(saved.mutations, tracker.store)
        assert (restored.log.periods[0].mutations[0].provenance is MutationProvenance.FOREIGN) is reclassify
    finally:
        await host.shutdown()


async def test_workflow_rollback_skips_replaced_directory_and_restores_unrelated_file(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path / "sessions")
    session_id = str(uuid4())
    tracker = MutationTracker(SnapshotStore(store.session_dir(session_id)))
    tracker.start_workflow_run("run")
    parent = tmp_path / "folder"
    parent.mkdir()
    nested, sibling = parent / "nested", tmp_path / "sibling"
    for path in (nested, sibling):
        row = tracker.record(str(path), MutationOp.CREATE, MutationSource.WRITE_FILE, path.name)
        assert row is not None
        path.write_bytes(b"generated")
        tracker.record_after(row, settled=True)
    state = WorkflowSessionState.decode(workflow_state(tmp_path, run_count=1, latest_run_id="run"))
    state.mutations = tracker.serialize()
    await store.save_workflow_session(session_id, state)
    parent.rename(tmp_path / "moved")
    parent.write_bytes(b"editor")
    host = make_host(tmp_path, project=tmp_path)
    try:
        async with capture_event_sequence(host.event_bus, WorkflowRollbackResult) as replies:
            await host.engine.workflows.on_rollback(
                WorkflowRollbackRequest(session_id=session_id, run_id="run", request_id="preview")
            )
            view = replies[-1]
            assert not view.error and view.paths == (str(sibling),)
            assert str(nested) in dict(view.exclusions)
            await host.engine.workflows.on_rollback(
                WorkflowRollbackRequest(session_id=session_id, run_id="run", request_id="confirm", token=view.token)
            )
            assert replies[-1].applied and replies[-1].changed == 1
        assert parent.read_bytes() == b"editor" and not sibling.exists()
        assert (tmp_path / "moved" / "nested").read_bytes() == b"generated"
    finally:
        await host.shutdown()


@pytest.mark.parametrize("existing", [True, False])
@pytest.mark.parametrize(
    ("source", "edit"),
    [
        ("file", "different"),
        ("file", "replace"),
        ("linked", "different"),
        ("linked", "in_place"),
        ("linked", "none"),
        ("shell", "different"),
        ("shell", "replace"),
        ("shell", "none"),
        pytest.param("shell", "chmod", marks=pytest.mark.skipif(get_platform().is_windows, reason="POSIX permissions")),
    ],
)
async def test_confirmed_workflow_preserves_save_during_batch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, existing: bool, source: str, edit: str
) -> None:
    from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking

    store = JsonFileStateStore(tmp_path / "sessions")
    session_id = str(uuid4())
    tracker = MutationTracker(SnapshotStore(store.session_dir(session_id)))
    tracker.start_workflow_run("run")
    # Leave just one remaining link for an in-place edit, which affects every name of its inode.
    paths = [tmp_path / f"{name}.sh" for name in ("ab" if edit == "in_place" else "abc")]
    for path in paths:
        if existing:
            path.write_bytes(b"before")
        if source == "shell":
            command = f"printf generated > {path.name}"
            ctx = await prepare_mutation_tracking(tracker, "bash", {"command": command}, path.name, True, str(tmp_path))
            path.write_bytes(b"generated")
            await finalize_mutation_tracking(tracker, ctx, path.name)
            continue
        op = MutationOp.MODIFY if existing else MutationOp.CREATE
        row = tracker.record(str(path), op, MutationSource.WRITE_FILE, path.name)
        assert row is not None
        path.write_bytes(b"generated")
        tracker.record_after(row, settled=True)
    if source == "linked":
        # Deduplication before preview. Restoring one name changes the
        # remaining links' metadata even without an intervening edit.
        for path in paths[1:]:
            path.unlink()
            path.hardlink_to(paths[0])
    state = WorkflowSessionState.decode(workflow_state(tmp_path, run_count=1, latest_run_id="run"))
    state.mutations = tracker.serialize()
    await store.save_workflow_session(session_id, state)

    edited: list[Path] = []
    restore = SnapshotStore.restore

    def save_after_first_restore(*args, **kwargs):
        result = restore(*args, **kwargs)
        if result.changed and not edited and edit != "none":
            target = next(path for path in paths if str(path) != result.path)
            if edit == "chmod":
                target.chmod(0o755)
            elif edit == "in_place":
                before = target.stat()
                target.write_bytes(b"generated")
                # Force a distinct mtime even on coarse clocks.
                os.utime(target, ns=(before.st_atime_ns, before.st_mtime_ns + 2_000_000_000))
            else:
                save = tmp_path / "editor.tmp"
                save.write_bytes(b"editor" if edit == "different" else b"generated")
                save.replace(target)
            edited.append(target)
        return result

    monkeypatch.setattr(SnapshotStore, "restore", create_autospec(restore, side_effect=save_after_first_restore))
    host = make_host(tmp_path, project=tmp_path)
    try:
        async with capture_event_sequence(host.event_bus, WorkflowRollbackResult) as replies:
            await host.engine.workflows.on_rollback(
                WorkflowRollbackRequest(session_id=session_id, run_id="run", request_id="preview")
            )
            view = replies[-1]
            assert set(view.paths) == set(map(str, paths)) and not view.error
            await host.engine.workflows.on_rollback(
                WorkflowRollbackRequest(session_id=session_id, run_id="run", request_id="confirm", token=view.token)
            )
            result = replies[-1]
        assert result.applied and result.changed == len(paths) - len(edited)
        if edit == "none":
            assert not result.error
        else:
            (target,) = edited
            assert str(target) in result.error
            assert target.read_bytes() == (b"editor" if edit == "different" else b"generated")
            if edit == "chmod":
                assert target.stat().st_mode & 0o100
        for path in paths:
            if path not in edited:
                assert (path.read_bytes() if path.exists() else None) == (b"before" if existing else None)
    finally:
        await host.shutdown()


async def test_rollback_probe_uses_effective_snapshot_policy(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from dataclasses import replace

    from chrys.foundation import platform
    from chrys.foundation.config.process_env import freeze_process_env
    from chrys.foundation.config.settings_store import load_settings

    config = tmp_path / "config"
    config.mkdir()
    (config / "settings.yaml").write_text("mutations:\n  snapshot:\n    max_file_mb: 1\n")
    fake = replace(platform.get_platform(), config_dir=config)
    monkeypatch.setattr(platform, "get_platform", lambda: fake)
    project = make_workdir(tmp_path)
    chat = tmp_path / "chat"
    chat.mkdir()
    freeze_process_env()
    store = JsonFileStateStore(tmp_path / "sessions")
    session_id = str(uuid4())
    tracker = MutationTracker(SnapshotStore(store.session_dir(session_id)))
    target = project / "target"
    target.write_text("before")
    tracker.start_workflow_run("run")
    mutation = tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "write")
    assert mutation is not None
    target.write_bytes(b"x" * (2 * 1024 * 1024))
    tracker.record_after(mutation)
    state = WorkflowSessionState.decode(workflow_state(project, run_count=1, latest_run_id="run"))
    state.mutations = tracker.serialize()
    await store.save_workflow_session(session_id, state)
    observed = []
    probe = SnapshotStore.probe

    def capture(snapshots: SnapshotStore, path: str):
        result = probe(snapshots, path)
        observed.append((snapshots.policy.max_file_bytes, result.skip_reason))
        return result

    monkeypatch.setattr(SnapshotStore, "probe", create_autospec(probe, side_effect=capture))
    host = make_host(tmp_path, project=chat, loaded_settings=load_settings(workdir=chat))
    try:
        async with capture_event_sequence(host.event_bus, WorkflowRollbackResult) as replies:
            await host.engine.workflows.on_rollback(
                WorkflowRollbackRequest(session_id=session_id, run_id="run", request_id="preview")
            )
            assert len(replies) == 1 and not replies[0].error
            await host.engine.workflows.on_rollback(
                WorkflowRollbackRequest(
                    session_id=session_id, run_id="run", request_id="commit", token=replies[0].token
                )
            )
        assert len(replies) == 2 and replies[1].applied and not replies[1].error
        assert observed == [(1024 * 1024, SnapshotSkipReason.TOO_LARGE)]
        assert target.read_text() == "before"
    finally:
        await host.shutdown()


@pytest.mark.parametrize("token", ["", "previous-preview"])
@pytest.mark.parametrize("backup_failure", ["missing", "read_eio"])
@pytest.mark.parametrize("move", [False, True])
async def test_missing_backups_refuse_preview_and_commit(
    tmp_path: Path, token: str, monkeypatch: pytest.MonkeyPatch, backup_failure: str, move: bool
) -> None:
    store = JsonFileStateStore(tmp_path / "sessions")
    session_id = str(uuid4())
    tracker = MutationTracker(SnapshotStore(store.session_dir(session_id)))
    target = tmp_path / "target"
    target.write_text("before", encoding="utf-8")
    tracker.start_workflow_run("run")
    destination = tmp_path / "moved" if move else target
    mutation = tracker.record(
        str(destination),
        MutationOp.MOVE if move else MutationOp.MODIFY,
        MutationSource.WRITE_FILE,
        "write",
        old_path=str(target) if move else None,
    )
    assert mutation is not None
    if move:
        target.rename(destination)
    destination.write_text("after", encoding="utf-8")
    tracker.record_after(mutation)
    state = WorkflowSessionState.decode(workflow_state(tmp_path, run_count=1, latest_run_id="run"))
    state.mutations = tracker.serialize()
    await store.save_workflow_session(session_id, state)
    if backup_failure == "missing":
        for blob in tracker.store.mutations_dir.iterdir():
            blob.unlink()
    else:
        from tests.support.mutation_blobs import fail_blob_reads

        fail_blob_reads(monkeypatch, set(tracker.store.mutations_dir.iterdir()))
    checkpoint = store.session_dir(session_id) / "session.json"
    before = checkpoint.read_bytes()
    host = make_host(tmp_path, project=tmp_path)
    try:
        async with capture_event_sequence(host.event_bus, WorkflowRollbackResult) as replies:
            await host.engine.workflows.on_rollback(
                WorkflowRollbackRequest(session_id=session_id, run_id="run", request_id="blocked", token=token)
            )
        assert len(replies) == 1
        assert not replies[0].token and not replies[0].applied
        assert "missing or unreadable backups" in replies[0].error
        assert checkpoint.read_bytes() == before
        assert destination.read_text(encoding="utf-8") == "after"
        if move:
            assert not target.exists()
    finally:
        await host.shutdown()


@pytest.mark.parametrize("cancel_on_save", [False, True])
async def test_workflow_exports_displaced_backup_only_after_confirmation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, cancel_on_save: bool
) -> None:
    from chrys.foundation.platform import get_platform
    from chrys.orchestration.workflows.session import WorkflowSessionOwner
    from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking

    store = JsonFileStateStore(tmp_path / "sessions")
    session_id = str(uuid4())
    tracker = MutationTracker(SnapshotStore(store.session_dir(session_id)))
    source = tmp_path / "source"
    target = tmp_path / "target"
    source.write_bytes(bytes(64))
    target.write_bytes(b"previous")
    tracker.start_workflow_run("run")
    ctx = await prepare_mutation_tracking(tracker, "bash", {"command": "mv source target"}, "move", True, str(tmp_path))
    source.replace(target)
    await finalize_mutation_tracking(tracker, ctx, "move")
    state = WorkflowSessionState.decode(workflow_state(tmp_path, run_count=1, latest_run_id="run"))
    state.mutations = tracker.serialize()
    await store.save_workflow_session(session_id, state)
    host = make_host(tmp_path, project=tmp_path)
    recovery = get_platform().config_dir / "rollback-recovery"
    try:
        async with capture_event_sequence(host.event_bus, WorkflowRollbackResult) as replies:
            await host.engine.workflows.on_rollback(
                WorkflowRollbackRequest(session_id=session_id, run_id="run", request_id="preview")
            )
            assert replies[0].token and not recovery.exists()
            assert replies[0].warnings
            request = WorkflowRollbackRequest(
                session_id=session_id, run_id="run", request_id="apply", token=replies[0].token
            )
            if cancel_on_save:
                save = WorkflowSessionOwner.save_mutations

                async def interrupt(owner: WorkflowSessionOwner, mutations: dict) -> None:
                    task.cancel()
                    await save(owner, mutations)

                with monkeypatch.context() as patch:
                    patch.setattr(WorkflowSessionOwner, "save_mutations", interrupt)
                    task = asyncio.create_task(host.engine.workflows.on_rollback(request))
                    with pytest.raises(asyncio.CancelledError):
                        await task
                assert len(replies) == 1
                (original,) = recovery.iterdir()
                assert (original / "0").read_bytes() == b"previous"
            await host.engine.workflows.on_rollback(request)
        applied = replies[1]
        assert applied.applied and not applied.error
        assert set(replies[0].warnings) <= set(applied.warnings)
        (directory,) = recovery.iterdir()
        assert sum(str(directory) in message for message in applied.warnings) == 1
        assert (directory / "0").read_bytes() == b"previous"
        assert target.read_bytes() == bytes(64)
    finally:
        await host.shutdown()


async def test_sequential_shell_restores_use_the_last_accepted_endpoint(tmp_path: Path) -> None:
    from chrys.foundation.models.mutation_scope import WorkflowRunScope
    from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking

    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    path = tmp_path / "note"
    path.write_bytes(b"zero")
    for value in ("one", "two"):
        tracker.start_workflow_run(value)
        ctx = await prepare_mutation_tracking(
            tracker, "bash", {"command": f"printf {value} > note"}, value, True, str(tmp_path)
        )
        path.write_bytes(value.encode())
        await finalize_mutation_tracking(tracker, ctx, value)
    for runs, expected in [(("two",), b"one"), (("one", "two"), b"zero")]:
        tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
        plan = tracker.get_rollback_plan_for_periods({WorkflowRunScope(run) for run in runs})
        assert all(r.ok for r in tracker.restore_files(plan))
        assert path.read_bytes() == expected
    path.write_bytes(b"user")
    assert not tracker.restore_files(plan)[0].ok
    assert path.read_bytes() == b"user"


@pytest.mark.parametrize("modified", ["", "source", "target"])
async def test_workflow_copy_input_is_checked_before_any_restore(tmp_path: Path, modified: str) -> None:
    from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking

    store = JsonFileStateStore(tmp_path / "sessions")
    session_id = str(uuid4())
    tracker = MutationTracker(SnapshotStore(store.session_dir(session_id)))
    source, target, extra = (tmp_path / name for name in ("source", "target", "extra"))
    source.write_bytes(b"v1")
    target.write_bytes(b"prior")
    extra.write_bytes(b"old")
    tracker.start_workflow_run("run")
    for call, command, path, data in (
        ("copy", "cp source target", target, source.read_bytes()),
        ("other", "printf new > extra", extra, b"new"),
    ):
        ctx = await prepare_mutation_tracking(tracker, "bash", {"command": command}, call, True, str(tmp_path))
        path.write_bytes(data)
        await finalize_mutation_tracking(tracker, ctx, call)
    state = WorkflowSessionState.decode(workflow_state(tmp_path, run_count=1, latest_run_id="run"))
    state.mutations = tracker.serialize()
    await store.save_workflow_session(session_id, state)
    host = make_host(tmp_path, project=tmp_path)
    try:
        async with capture_event_sequence(host.event_bus, WorkflowRollbackResult) as replies:

            async def request(name: str, token: str = "") -> WorkflowRollbackResult:
                await host.engine.workflows.on_rollback(
                    WorkflowRollbackRequest(session_id=session_id, run_id="run", request_id=name, token=token)
                )
                return replies[-1]

            preview = await request("preview")
            assert set(preview.paths) == {str(target), str(extra)}
            if modified:
                (tmp_path / modified).write_bytes(b"v2")
                rejected = await request("stale", preview.token)
                assert not rejected.applied and rejected.error
                assert target.read_bytes() == (b"v2" if modified == "target" else b"v1")
                assert extra.read_bytes() == b"new"
                preview = await request("refresh")
                assert preview.paths == (str(extra),)
                reason = "unverified_content" if modified == "target" else "move_poisoned"
                assert (str(target), reason) in preview.exclusions
                # An excluded output and its already-invalid input do
                # not participate in the independent restore.
                if modified == "source":
                    source.write_bytes(b"v3")
                target.write_bytes(b"edited")
            result = await request("apply", preview.token)
            assert result.applied and not result.error
            assert extra.read_bytes() == b"old"
            assert target.read_bytes() == (b"edited" if modified else b"prior")
    finally:
        await host.shutdown()


async def test_workflow_rollback_replies_stay_with_the_requesting_session(tmp_path: Path) -> None:
    from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking

    store = JsonFileStateStore(tmp_path / "sessions")
    sessions = (str(uuid4()), str(uuid4()))
    for session_id in sessions:
        tracker = MutationTracker(SnapshotStore(store.session_dir(session_id)))
        target = tmp_path / session_id
        target.write_bytes(b"old")
        tracker.start_workflow_run("run")
        ctx = await prepare_mutation_tracking(
            tracker, "bash", {"command": f"printf new > {target.name}"}, "write", True, str(tmp_path)
        )
        target.write_bytes(b"new")
        await finalize_mutation_tracking(tracker, ctx, "write")
        state = WorkflowSessionState.decode(workflow_state(tmp_path, run_count=1, latest_run_id="run"))
        state.mutations = tracker.serialize()
        await store.save_workflow_session(session_id, state)

    host = make_host(tmp_path, project=tmp_path)
    try:
        async with capture_event_sequence(host.event_bus, WorkflowRollbackResult) as replies:
            notices = []
            for session_id in sessions:
                await host.engine.workflows.on_rollback(
                    WorkflowRollbackRequest(session_id=session_id, run_id="run", request_id="preview")
                )
                preview = replies[-1]
                assert preview.session_id == session_id
                assert preview.token and preview.paths == (str(tmp_path / session_id),)
                request = WorkflowRollbackRequest(
                    session_id=session_id, run_id="run", request_id="apply", token=preview.token
                )
                await host.engine.workflows.on_rollback(request)
                applied = replies[-1]
                assert applied.session_id == session_id
                assert applied.applied and not applied.error
                assert applied.warnings
                notices.append(applied.warnings)
                target = tmp_path / session_id
                assert target.read_bytes() == b"old"
                target.write_bytes(b"manual edit")
                await host.engine.workflows.on_rollback(request)
                assert replies[-1] == applied and target.read_bytes() == b"manual edit"
                await host.engine.workflows.on_rollback(
                    WorkflowRollbackRequest(session_id=session_id, run_id="missing", request_id="preview")
                )
                assert replies[-1].run_id == "missing" and replies[-1].error
            assert notices[0] != notices[1]
    finally:
        await host.shutdown()


async def test_workflow_confirmation_binds_session_even_with_identical_plans(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path / "sessions")
    first, second = str(uuid4()), str(uuid4())
    tracker = MutationTracker(SnapshotStore(store.session_dir(first)))
    tracker.start_workflow_run("run")
    state = WorkflowSessionState.decode(workflow_state(tmp_path, run_count=1, latest_run_id="run"))
    state.mutations = tracker.serialize()
    await store.save_workflow_session(first, state)
    await store.save_workflow_session(second, state)
    host = make_host(tmp_path, project=tmp_path)
    try:
        async with capture_event_sequence(host.event_bus, WorkflowRollbackResult) as replies:
            await host.engine.workflows.on_rollback(
                WorkflowRollbackRequest(session_id=first, run_id="run", request_id="preview")
            )
            assert replies[0].token and not replies[0].error
            await host.engine.workflows.on_rollback(
                WorkflowRollbackRequest(session_id=second, run_id="run", request_id="apply", token=replies[0].token)
            )
            assert not replies[1].applied and "plan changed" in replies[1].error
    finally:
        await host.shutdown()

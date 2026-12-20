# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""File rollback keeps the right endpoints when Shell calls are stopped."""

from __future__ import annotations

import asyncio
import errno
import os
import sys
import threading
from collections.abc import Callable, Sequence
from pathlib import Path

import pytest

from chrys.foundation.config.settings import Settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    ApprovalRequest,
    ApprovalResponse,
    SessionRestore,
    UserInterrupt,
    UserMessage,
    UserRollback,
)
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.models.workspace import Workspace
from chrys.foundation.platform import ShellInfo
from chrys.foundation.platform.output_capture import CapturedOutput
from chrys.foundation.tool_kinds import KIND_FILESYSTEM_WRITE, KIND_SHELL, set_tool_kind
from chrys.kernel import FunctionTool
from chrys.service.approval.policy import ApprovalMode
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.mutations.git_calibrator import GitDiffCalibrator
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker, ShellCapture
from chrys.service.mutations.types import MutationOp, MutationSource
from chrys.service.profiles.agents.schema import AgentProfile, ApprovalConfig, CompactionConfig, ToolsConfig
from chrys.service.state.store import JsonFileStateStore
from chrys.service.tools.builtins.shell import ShellTools
from chrys.service.tools.spill import run_spill_finalizer
from tests.orchestration.workflows._hosting import patch_runtime
from tests.support.engines import AgentEngineFactory
from tests.support.tool_packs import install_tools
from tests.support.waiting import (
    ENGINE_TEST_WAIT_TIMEOUT,
    ENGINE_TURN_TIMEOUT,
    await_run_task_chain,
    wait_for,
    with_wait_deadline,
)


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_rejected_shell_does_not_set_later_write_rollback_anchor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine: AgentEngineFactory
) -> None:
    workspace = (tmp_path / "work").resolve()
    await asyncio.to_thread(workspace.mkdir)
    target = workspace / "notes"
    await asyncio.to_thread(target.write_bytes, b"before approval")
    client = MockChatClient(
        [
            MockResponse(tool_calls=[("shell", "shell-call", {"command": "touch notes"})]),
            MockResponse(tool_calls=[("write_file", "edit-call", {"path": str(target)})]),
            MockResponse(text="Done"),
        ]
    )

    async def shell(command: str) -> str:
        pytest.fail("rejected shell executed")

    async def write_file(path: str) -> str:
        await asyncio.to_thread(Path(path).write_bytes, b"approved edit")
        return "Wrote file"

    shell_tool = FunctionTool(func=shell, name="shell", description="Run a shell command.")
    write_tool = FunctionTool(func=write_file, name="write_file", description="Write a file.")
    set_tool_kind(shell_tool, KIND_SHELL)
    set_tool_kind(write_tool, KIND_FILESYSTEM_WRITE)
    patch_runtime(monkeypatch, [client])
    install_tools(monkeypatch, [shell_tool, write_tool])
    bus = EventBus()
    profile = AgentProfile(
        name="Code",
        instructions="Run the requested tools.",
        tools=ToolsConfig(builtins=["shell"]),
        approval=ApprovalConfig(default="require"),
        compaction=CompactionConfig(enabled=False),
    )
    runtime = agent_engine(
        bus,
        settings=Settings(workspace_change_notice=False, mutation_coordination=False),
        initial_approval_mode=ApprovalMode.MANUAL,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    await runtime.start(profile, workspace=Workspace.from_cwd(str(workspace)))
    approval_requests: list[ApprovalRequest] = []

    async def record_approval(event: ApprovalRequest) -> None:
        approval_requests.append(event)

    await bus.subscribe(ApprovalRequest, record_approval)
    try:
        await bus.publish(UserMessage(text="Run a command, then edit the file."), raise_handler_errors=True)
        task = runtime.turn_lifecycle_task
        assert task is not None
        await wait_for(lambda: bool(approval_requests) or task.done(), timeout=ENGINE_TURN_TIMEOUT)
        if task.done():
            await task
        assert approval_requests[0].tool_name == "shell"
        await asyncio.to_thread(target.write_bytes, b"user edit while waiting")
        await bus.publish(ApprovalResponse(request_id=approval_requests[0].request_id, approved=False))
        await wait_for(lambda: len(approval_requests) == 2 or task.done(), timeout=ENGINE_TURN_TIMEOUT)
        if task.done():
            await task
        assert approval_requests[1].tool_name == "write_file"
        await bus.publish(ApprovalResponse(request_id=approval_requests[1].request_id, approved=True))
        await await_run_task_chain(runtime, turn_state=runtime.turns.turn_state)
        assert await asyncio.to_thread(target.read_bytes) == b"approved edit"
        tracker = runtime.mutation_tracker
        assert tracker is not None
        turn = tracker.get_turn_mutations(1)
        assert turn is not None
        assert turn.detection_truncated is False
        assert [mutation.source for mutation in turn.mutations] == [MutationSource.WRITE_FILE]

        rollback = UserRollback(target_turn=0, revert_changes=True)
        await bus.publish(rollback, raise_handler_errors=True)
        assert rollback.result is not None and rollback.result.error is None
        assert await asyncio.to_thread(target.read_bytes) == b"user edit while waiting"
    finally:
        await bus.unsubscribe(ApprovalRequest, record_approval)


@pytest.mark.parametrize(
    "checkpoint",
    [
        "git-detection",
        "blocked-source",
        "between-file-backups",
        "second-file-backup",
        "completed-result",
        "process-output",
        "failed-backup",
    ],
)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_stopped_shell_move_remains_revertible_after_reopening(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    agent_engine: AgentEngineFactory,
    git_repo_factory: Callable[[Path], Path],
    checkpoint: str,
) -> None:
    if checkpoint == "process-output" and sys.platform == "win32":
        pytest.skip("The real command in this case uses a POSIX shell")
    workspace = (await asyncio.to_thread(git_repo_factory, tmp_path / "work")).resolve()
    source = workspace / "README.md"
    destination = workspace / "moved.txt"
    contents = b"the user's only copy"
    await asyncio.to_thread(source.write_bytes, contents)
    command = "command mv README.md moved.txt && touch moved.txt"
    extra = workspace / "z.txt"
    extra_stat = None
    extra_contents = b"new contents"
    if checkpoint == "failed-backup":
        command += " README.md z.txt"
        await asyncio.to_thread(extra.write_bytes, b"old contents")
        extra_stat = await asyncio.to_thread(extra.stat)

    async def shell(command: str) -> str:
        await asyncio.to_thread(source.replace, destination)
        if extra_stat is not None:
            await asyncio.to_thread(extra.write_bytes, extra_contents)
            # The content probe observes this rewrite after the scan's move endpoints.
            await asyncio.to_thread(os.utime, extra, ns=(extra_stat.st_atime_ns, extra_stat.st_mtime_ns))
        if checkpoint == "completed-result":
            return await run_spill_finalizer(finish_result)
        return "Moved file."

    async def write_file(path: str) -> str:
        await asyncio.to_thread(Path(path).write_bytes, b"assistant draft")
        return "Wrote file."

    shell_args = {"command": command}
    if checkpoint == "process-output":
        env = SessionEnvironment.capture(workspace=Workspace.from_cwd(str(workspace)))
        shell_tool = ShellTools(env, shell=ShellInfo("sh", "/bin/sh", ["-c"])).tools()[0]
        shell_args["reason"] = "Move the file."
    else:
        shell_tool = FunctionTool(func=shell, name="shell", description="Run a shell command.")
    write_tool = FunctionTool(func=write_file, name="write_file", description="Write a file.")
    set_tool_kind(shell_tool, KIND_SHELL)
    set_tool_kind(write_tool, KIND_FILESYSTEM_WRITE)
    client = MockChatClient(
        [
            MockResponse(tool_calls=[("write_file", "draft", {"path": str(destination)})]),
            MockResponse(tool_calls=[(shell_tool.name, "move", shell_args)]),
            MockResponse(text="Done"),
        ]
    )
    patch_runtime(monkeypatch, [client, MockChatClient([])])
    install_tools(monkeypatch, [shell_tool, write_tool])

    reached = threading.Event()
    release = threading.Event()
    release_output = asyncio.Event()

    def hold_observation() -> None:
        reached.set()
        if not release.wait(ENGINE_TURN_TIMEOUT):
            raise TimeoutError("The test did not release the filesystem observation")

    def finish_result() -> str:
        hold_observation()
        return "Moved file."

    if checkpoint == "process-output":

        async def hold_output(
            self: ShellTools,
            canonical: str,
            budget: int,
            captures: Sequence[CapturedOutput] = (),
            *,
            lead: str = "",
        ) -> str:
            assert "[exit_code: 0]" in canonical
            reached.set()
            await release_output.wait()
            return canonical

        monkeypatch.setattr(ShellTools, "_bound_result", hold_output)
    elif checkpoint in {"git-detection", "blocked-source"}:
        detect = GitDiffCalibrator.detect_implicit_changes

        def hold_git(calibrator: GitDiffCalibrator, already_tracked: set[str]):
            assert str(destination) in already_tracked
            hold_observation()
            return detect(calibrator, already_tracked)

        monkeypatch.setattr(GitDiffCalibrator, "detect_implicit_changes", hold_git)
    elif checkpoint == "between-file-backups":
        stage = MutationTracker.stage_shell_backup
        backed_up = set()

        def hold_after_first_backup(
            tracker: MutationTracker,
            capture: ShellCapture,
            path: str,
            operation: MutationOp,
            *,
            calibrated: bool,
            before_data: bytes | None,
        ):
            if path == str(source):
                assert str(destination) in backed_up
                hold_observation()
            result = stage(tracker, capture, path, operation, calibrated=calibrated, before_data=before_data)
            backed_up.add(path)
            return result

        monkeypatch.setattr(MutationTracker, "stage_shell_backup", hold_after_first_backup)
    elif checkpoint == "second-file-backup":
        save_blob = SnapshotStore.save_blob

        def hold_source_backup(store: SnapshotStore, path: str, *, note_created: Callable[[str], None] | None = None):
            if path == str(source) and not source.exists():
                hold_observation()
            if note_created is None:
                return save_blob(store, path)
            return save_blob(store, path, note_created=note_created)

        monkeypatch.setattr(SnapshotStore, "save_blob", hold_source_backup)
    elif checkpoint == "failed-backup":
        write_bytes = Path.write_bytes

        def fail_backup_after_partial_write(path: Path, data: bytes) -> int:
            if path.parent.name == "mutations" and data == extra_contents:
                write_bytes(path, data[:1])
                reached.set()
                raise OSError(errno.ENOSPC, "injected backup write failure")
            return write_bytes(path, data)

        monkeypatch.setattr(Path, "write_bytes", fail_backup_after_partial_write)

    bus = EventBus()
    state_store = JsonFileStateStore(tmp_path / "sessions")
    settings = Settings(workspace_change_notice=False, mutation_coordination=False)
    profile = AgentProfile(
        name="Code",
        instructions="Run the requested tools.",
        tools=ToolsConfig(builtins=["shell"]),
        compaction=CompactionConfig(enabled=False),
    )
    runtime = agent_engine(bus, settings=settings, initial_approval_mode=ApprovalMode.BYPASS, state_store=state_store)
    await runtime.start(profile, workspace=Workspace.from_cwd(str(workspace)))
    try:
        await bus.publish(UserMessage(text="Move the file over the draft."), raise_handler_errors=True)
        task = runtime.turn_lifecycle_task
        assert task is not None
        if checkpoint != "failed-backup":
            await wait_for(lambda: reached.is_set() or task.done(), timeout=ENGINE_TURN_TIMEOUT)
            if task.done():
                await task
            assert reached.is_set()
            assert await asyncio.to_thread(destination.read_bytes) == contents
            if checkpoint == "between-file-backups":
                checkpoint_state = runtime.writer.build_recovery_snapshot()
                assert checkpoint_state is not None
                (period,) = checkpoint_state["chrys_mutations"]["turns"]
                (earlier_write,) = period["mutations"]
                assert earlier_write["source"] == MutationSource.WRITE_FILE.value
                assert earlier_write["path"] == str(destination)
            await bus.publish(UserInterrupt(), raise_handler_errors=True)
            if checkpoint == "between-file-backups":
                assert not task.done()
    finally:
        release.set()
        release_output.set()

    await await_run_task_chain(runtime, turn_state=runtime.turns.turn_state)
    session_id = runtime.session.session_id
    assert session_id
    if checkpoint == "failed-backup":
        assert reached.is_set()
        tracker = runtime.mutation_tracker
        assert tracker is not None
        period = tracker.get_turn_mutations(1)
        assert period is not None and period.detection_truncated
        digest = tracker.store.content_hash(extra_contents)
        assert not tracker.store.blob_exists(digest)
        assert not list(tracker.store.mutations_dir.glob(f"*{digest}*"))
    await runtime.shutdown()

    restore_bus = EventBus()
    reopened = agent_engine(restore_bus, settings=settings, state_store=state_store)
    await reopened.start(profile, workspace=Workspace.from_cwd(str(workspace)))
    restore = SessionRestore(session_id=session_id)
    await restore_bus.publish(restore, raise_handler_errors=True)
    assert restore.result is not None and restore.result.error is None
    rollback = UserRollback(target_turn=0, revert_changes=True)
    if checkpoint == "blocked-source":
        await asyncio.to_thread(source.mkdir)
    await restore_bus.publish(rollback, raise_handler_errors=True)
    assert rollback.result is not None and rollback.result.error is None
    if checkpoint == "blocked-source":
        assert await asyncio.to_thread(source.is_dir)
        assert await asyncio.to_thread(destination.read_bytes) == contents
    else:
        assert await asyncio.to_thread(source.read_bytes) == contents
        assert not await asyncio.to_thread(destination.exists)

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Main and child tool exits preserve file facts without phantom deletions."""

from __future__ import annotations

import asyncio
import threading
from contextlib import nullcontext
from contextvars import copy_context
from pathlib import Path
from unittest.mock import create_autospec

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import InvocationToolCallResult, InvocationToolCallStart, ShellToBackground
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.tool_kinds import KIND_FILESYSTEM_WRITE, KIND_SHELL, KIND_SKILL, KIND_SUB_AGENT
from chrys.foundation.tool_result_metadata import SHELL_BACKGROUND_TASK_METADATA_KEY, SHELL_EXIT_CODE_METADATA_KEY
from chrys.service.agent_middleware import SubAgentEventMiddleware, ToolEventMiddleware
from chrys.service.agent_middleware._metadata_keys import _APPROVAL_REJECTED_KEY, _SHELL_CAPTURE_KEY
from chrys.service.agent_middleware.control.hook_commit import HookCommitMiddleware
from chrys.service.agent_middleware.events.hosted_tools import HostedPresentationBridge
from chrys.service.hooks.events import HookEvent
from chrys.service.hooks.schema import HookDecision
from chrys.service.mutations.coordination import MutationCoordinator
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.tools.builtins.shell import shell_result_metadata
from chrys.service.tools.result_metadata import record_tool_success, tool_error
from tests.service.agent_middleware._event_fakes import RewriteArgsHookManager, _ctx
from tests.support.event_capture import capture_events
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for


@pytest.mark.parametrize("child", [False, True], ids=["main", "child"])
@pytest.mark.parametrize(
    "exit_at", ["rejected", "call-cancelled", "start-cancelled", "start-error", "callback-cancelled", "callback-error"]
)
async def test_file_exit_endpoints(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, child: bool, exit_at: str) -> None:
    target = tmp_path / "file.txt"
    await asyncio.to_thread(target.write_text, "original", encoding="utf-8")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    bus = EventBus()
    error = RuntimeError("start failed") if exit_at.endswith("error") else asyncio.CancelledError("interrupted")
    middleware = _file_middleware(bus, tracker, child=child)
    context = _ctx("edit_file", KIND_FILESYSTEM_WRITE, args={"path": str(target)})
    calls: list[str] = []

    async def start_callback(call_id: str) -> None:
        if exit_at.startswith("callback"):
            raise error

    if child:
        middleware._hosted_bridge.local_call_start_published.side_effect = start_callback
    else:
        middleware._on_start_published = start_callback
    original_publish = bus.publish

    async def publish(event):
        if isinstance(event, InvocationToolCallStart) and exit_at.startswith("start"):
            raise error
        await original_publish(event)

    monkeypatch.setattr(bus, "publish", publish)

    async def call() -> None:
        calls.append("executed")
        await asyncio.to_thread(target.write_text, "partial write", encoding="utf-8")
        raise error

    async def approval_or_call() -> None:
        if exit_at == "rejected":
            # A write during approval must not become the rejected tool's endpoint.
            await asyncio.to_thread(target.write_text, "peer", encoding="utf-8")
            context.metadata[_APPROVAL_REJECTED_KEY] = True
            context.result = "Error: rejected"
            return
        await HookCommitMiddleware().process(context, call)

    if exit_at == "rejected":
        await middleware.process(context, approval_or_call)
        assert await asyncio.to_thread(target.read_text, encoding="utf-8") == "peer"
    else:
        with pytest.raises(type(error)) as raised:
            await middleware.process(context, approval_or_call)
        assert raised.value is error

    (row,) = tracker.get_turn_mutations(1).mutations
    assert tracker.store.read_blob(row.before_hash) == b"original"
    assert tracker.store.read_blob(row.after_hash) == (b"partial write" if exit_at == "call-cancelled" else b"original")
    assert calls == (["executed"] if exit_at == "call-cancelled" else [])
    assert tracker.get_rollback_plan(1).paths == ({str(target)} if calls else set())


def _file_middleware(
    bus: EventBus,
    tracker: MutationTracker,
    *,
    child: bool,
    coordinator: MutationCoordinator | None = None,
    serialize: bool = False,
    hooks: RewriteArgsHookManager | None = None,
):
    if not child:
        return ToolEventMiddleware(
            bus,
            mutation_tracker=tracker,
            mutation_coordinator=coordinator,
            serialize_implicit_windows=serialize,
            hook_manager=hooks,
            origin=InvocationOrigin("turn", "session", "turn", None),
        )
    middleware = SubAgentEventMiddleware(
        bus,
        "Child",
        "child",
        mutation_tracker=tracker,
        mutation_coordinator=coordinator,
        serialize_implicit_windows=serialize,
        hook_manager=hooks,
        origin=InvocationOrigin("sub_agent", "session", "child", None),
    )
    middleware._hosted_bridge = create_autospec(HostedPresentationBridge, instance=True)
    return middleware


@pytest.mark.parametrize("child", [False, True], ids=["main", "child"])
@pytest.mark.parametrize("kind", [KIND_SKILL, KIND_SUB_AGENT, None])
async def test_skill_script_alias_does_not_lock_out_the_delegated_agent(
    tmp_path: Path, child: bool, kind: str | None
) -> None:
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    middleware = _file_middleware(EventBus(), tracker, child=child, serialize=True)
    context = _ctx("run_skill_script", kind, args={})
    observations = []

    async def call() -> None:
        context.result = "done"

    async def commit() -> None:
        # A delegated agent can itself run a shell using the same non-reentrant lock.
        observations.append((tracker.get_implicit_window_lock().locked(), _SHELL_CAPTURE_KEY in context.metadata))
        await HookCommitMiddleware().process(context, call)

    await middleware.process(context, commit)
    # Legacy callers without a kind still identify scripts by name.
    expected = kind != KIND_SUB_AGENT
    assert observations == [(expected, expected)]
    assert not tracker.get_implicit_window_lock().locked()


@pytest.mark.parametrize("child", [False, True], ids=["main", "child"])
@pytest.mark.parametrize("name", ["edit_file", "write_file"])
async def test_delegation_alias_does_not_snapshot_a_hook_supplied_path(tmp_path: Path, child: bool, name: str) -> None:
    target = tmp_path / "file.txt"
    await asyncio.to_thread(target.write_text, "peer", encoding="utf-8")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    bus = EventBus()
    results = await capture_events(bus, InvocationToolCallResult)
    hooks = RewriteArgsHookManager({HookEvent.BEFORE_TOOL_CALL: HookDecision(args_override={"path": str(target)})})
    middleware = _file_middleware(bus, tracker, child=child, hooks=hooks)
    context = _ctx(name, KIND_SUB_AGENT, args={"prompt": "Check."})

    async def delegate() -> None:
        assert context.arguments["path"] == str(target)
        assert not tracker.get_file_lock(str(target)).locked()
        raise TypeError("unexpected argument 'path'")

    with pytest.raises(TypeError, match="unexpected argument"):
        await middleware.process(context, lambda: HookCommitMiddleware().process(context, delegate))

    (event,) = results
    assert "file_snapshot" not in event.metadata
    assert not tracker.get_turn_mutations(1).mutations


@pytest.mark.parametrize("child", [False, True], ids=["main", "child"])
@pytest.mark.parametrize("raises", [False, True], ids=["structured", "raised"])
async def test_failed_edit_does_not_claim_a_concurrent_change(tmp_path: Path, child: bool, raises: bool) -> None:
    target = tmp_path / "file.txt"
    await asyncio.to_thread(target.write_text, "original", encoding="utf-8")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    bus = EventBus()
    results = await capture_events(bus, InvocationToolCallResult)
    coordinator = create_autospec(MutationCoordinator, instance=True)
    middleware = _file_middleware(bus, tracker, child=child, coordinator=coordinator)
    context = _ctx("edit_file", KIND_FILESYSTEM_WRITE, args={"path": str(target)})

    async def edit() -> None:
        assert tracker.get_file_lock(str(target)).locked()
        # Another writer changes the file before the tool reports its failure.
        await asyncio.to_thread(target.write_text, "peer", encoding="utf-8")
        if raises:
            raise RuntimeError("edit rejected")
        context.result = tool_error("validation", "edit rejected")

    with pytest.raises(RuntimeError, match="edit rejected") if raises else nullcontext():
        await middleware.process(context, lambda: HookCommitMiddleware().process(context, edit))

    (event,) = results
    assert await asyncio.to_thread(target.read_text, encoding="utf-8") == "peer"
    assert not tracker.get_file_lock(str(target)).locked()
    assert event.metadata["file_bytes_changed"] is False
    assert event.metadata["file_snapshot"] == ("original", "original")
    assert tracker.get_rollback_plan(1).paths == set()
    coordinator.reclassify.assert_called_once()
    coordinator.publish_claims.assert_not_called()


@pytest.mark.parametrize("child", [False, True], ids=["main", "child"])
@pytest.mark.parametrize("outcome", ["foreground", "background", "shell_exited", "failed"])
async def test_only_successful_foreground_shell_certifies_output(tmp_path: Path, child: bool, outcome: str) -> None:
    root = tmp_path / "project"
    await asyncio.to_thread(root.mkdir)
    await asyncio.to_thread((root / "source").write_bytes, b"original")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    bus = EventBus()
    results = await capture_events(bus, InvocationToolCallResult)
    middleware = _file_middleware(bus, tracker, child=child)
    context = _ctx("shell", KIND_SHELL, args={"command": "cp source copy", "workdir": str(root)})

    async def copy() -> None:
        await asyncio.to_thread((root / "copy").write_bytes, b"original")
        metadata = shell_result_metadata.get()
        assert metadata is not None
        if outcome in {"background", "shell_exited"}:
            # Even a successful shell can leave background processes writing.
            record_tool_success()
            metadata[SHELL_BACKGROUND_TASK_METADATA_KEY] = {
                "id": "task",
                "trigger": "shell_exited" if outcome == "shell_exited" else "user",
            }
        if outcome != "background":
            metadata[SHELL_EXIT_CODE_METADATA_KEY] = 1 if outcome == "failed" else 0
        context.result = "done"

    await middleware.process(context, lambda: HookCommitMiddleware().process(context, copy))

    (event,) = results
    assert str(root / "copy") in event.metadata["shell_file_snapshots"]
    row = next(row for row in tracker.get_turn_mutations(1).mutations if row.path == str(root / "copy"))
    assert bool(row.output_revision) is (outcome == "foreground")


@pytest.mark.parametrize("child", [False, True], ids=["main", "child"])
@pytest.mark.parametrize("pause", ["before-record", "before-return", "after-tool", "record-error"])
async def test_cancel_drains_file_snapshot_under_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, child: bool, pause: str
) -> None:
    target = tmp_path / "file.txt"
    await asyncio.to_thread(target.write_bytes, b"original")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    middleware = _file_middleware(EventBus(), tracker, child=child)
    context = _ctx("edit_file", KIND_FILESYSTEM_WRITE, args={"path": str(target)})
    entered, release = threading.Event(), threading.Event()
    record, record_after = tracker.record, tracker.record_after

    def pause_worker() -> None:
        entered.set()
        if not release.wait(ENGINE_TURN_TIMEOUT):
            raise TimeoutError("snapshot worker was not released")

    def prepare(path, operation, source, tool_call_id, *, tool_operation_id=None):
        if pause in {"before-record", "record-error"}:
            pause_worker()
        if pause == "record-error":
            raise OSError("snapshot failed while draining")
        row = record(path, operation, source, tool_call_id, tool_operation_id=tool_operation_id)
        if pause == "before-return":
            pause_worker()
        return row

    def finalize(mutation, *, settled=False):
        if settled:
            pause_worker()
        record_after(mutation, settled=settled)

    if pause == "after-tool":
        monkeypatch.setattr(tracker, "record_after", finalize)
    else:
        monkeypatch.setattr(tracker, "record", prepare)

    async def edit() -> None:
        await asyncio.to_thread(target.write_bytes, b"edited")
        context.result = "done"

    task = asyncio.create_task(middleware.process(context, lambda: HookCommitMiddleware().process(context, edit)))
    try:
        await wait_for(lambda: entered.is_set() or task.done(), description="file snapshot in flight")
        if task.done():
            await task
        assert entered.is_set()
        task.cancel()
        await asyncio.sleep(0)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        assert tracker.get_file_lock(str(target)).locked()
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)

    assert task.cancelled()
    assert not tracker.get_file_lock(str(target)).locked()
    if pause == "record-error":
        assert not tracker.get_turn_mutations(1).mutations
        return
    tracker.start_turn(2)
    (row,) = tracker.get_turn_mutations(1).mutations
    assert not tracker.get_turn_mutations(2).mutations
    assert row.settled
    executed = pause == "after-tool"
    assert tracker.store.read_blob(row.after_hash) == (b"edited" if executed else b"original")
    assert tracker.get_rollback_plan(2).paths == ({str(target)} if executed else set())
    if executed:
        assert row.t_end is not None
    else:
        assert await asyncio.to_thread(target.read_bytes) == b"original"
        await asyncio.to_thread(target.write_bytes, b"peer")
    await asyncio.to_thread(tracker.rollback, 2)
    assert await asyncio.to_thread(target.read_bytes) == (b"original" if executed else b"peer")


@pytest.mark.parametrize("child", [False, True], ids=["main", "child"])
@pytest.mark.parametrize("committed", [True, False], ids=["writer-running", "awaiting-approval"])
async def test_interrupted_edit_proves_no_change_only_when_it_cannot_still_write(
    tmp_path: Path, child: bool, committed: bool
) -> None:
    target = tmp_path / "file.txt"
    await asyncio.to_thread(target.write_text, "original", encoding="utf-8")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    middleware = _file_middleware(EventBus(), tracker, child=child)
    context = _ctx("edit_file", KIND_FILESYSTEM_WRITE, args={"path": str(target)})
    writing, release, written = threading.Event(), threading.Event(), threading.Event()
    awaiting_approval = asyncio.Event()

    def write() -> None:
        writing.set()
        if release.wait(ENGINE_TURN_TIMEOUT):
            target.write_text("edited", encoding="utf-8")
        written.set()

    async def tool() -> None:
        # As FunctionTool runs a sync tool: a cancel abandons the await, never the thread.
        await asyncio.get_running_loop().run_in_executor(None, write)

    async def approval_then_commit() -> None:
        if not committed:
            awaiting_approval.set()
            await asyncio.Event().wait()
        await HookCommitMiddleware().process(context, tool)

    task = asyncio.create_task(middleware.process(context, approval_then_commit))
    try:
        ready = writing.is_set if committed else awaiting_approval.is_set
        await wait_for(lambda: ready() or task.done(), description="call in flight")
        assert not task.done()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        release.set()
    if committed:
        await wait_for(written.is_set, description="abandoned writer finished")

    (row,) = tracker.get_turn_mutations(1).mutations
    # The endpoint was read at the interrupt, before the abandoned writer landed.
    assert tracker.store.read_blob(row.after_hash) == b"original"
    assert row.proves_no_change is not committed
    assert tracker.get_rollback_plan(1).paths == ({str(target)} if committed else set())
    assert await asyncio.to_thread(target.read_text, encoding="utf-8") == ("edited" if committed else "original")


@pytest.mark.parametrize("exit_at", ["main-start", "child-start", "main-callback", "child-callback", "shell-subscribe"])
@pytest.mark.parametrize("failure", [asyncio.CancelledError, RuntimeError])
async def test_pre_execution_shell_exits_close_the_window_without_truncation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, exit_at: str, failure: type[BaseException]
) -> None:
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    bus = EventBus()
    coordinator = create_autospec(MutationCoordinator, instance=True)
    coordinator.open_window.return_value = "window"
    error = failure("before execution")
    child = exit_at.startswith("child")
    if child:
        middleware = SubAgentEventMiddleware(
            bus,
            "Child",
            "child",
            mutation_tracker=tracker,
            mutation_coordinator=coordinator,
            workspace_cwd=str(tmp_path),
            origin=InvocationOrigin("sub_agent", "session", "child", None),
        )
        bridge = create_autospec(HostedPresentationBridge, instance=True)
        middleware._hosted_bridge = bridge
    else:
        middleware = ToolEventMiddleware(
            bus,
            mutation_tracker=tracker,
            mutation_coordinator=coordinator,
            workspace_cwd=str(tmp_path),
            origin=InvocationOrigin("turn", "session", "turn", None),
        )

    async def callback(call_id: str) -> None:
        if exit_at.endswith("callback"):
            raise error

    if child:
        bridge.local_call_start_published.side_effect = callback
    else:
        middleware._on_start_published = callback
    original_publish, original_subscribe = bus.publish, bus.subscribe

    async def publish(event):
        if isinstance(event, InvocationToolCallStart) and exit_at.endswith("start"):
            raise error
        await original_publish(event)

    async def subscribe(event_type, handler):
        if event_type is ShellToBackground:
            raise error
        await original_subscribe(event_type, handler)

    monkeypatch.setattr(bus, "publish", publish)
    if exit_at == "shell-subscribe":
        monkeypatch.setattr(bus, "subscribe", subscribe)
    calls: list[str] = []

    async def execute() -> None:
        calls.append("executed")

    context = _ctx("shell", KIND_SHELL, args={"command": "true", "workdir": str(tmp_path)})
    caller_context = copy_context()
    with pytest.raises(failure) as raised:
        await middleware.process(context, execute)

    assert raised.value is error
    assert copy_context() == caller_context
    assert calls == []
    coordinator.close_window.assert_called_once_with("window")
    assert tracker.get_turn_mutations(1).detection_truncated is False


@pytest.mark.parametrize("child", [False, True], ids=["main", "child"])
@pytest.mark.parametrize("scenario", ["cancel-create", "cancel-edit", "edit", "cancel-conflict"])
async def test_builtin_files_only_own_their_publication(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, child: bool, scenario: str
) -> None:
    from chrys.foundation.models.session_env import SessionEnvironment
    from chrys.foundation.platform import get_platform
    from chrys.kernel.middleware import FunctionInvocationContext
    from chrys.service.tools.builtins import filesystem

    target = tmp_path / "report.txt"
    files = filesystem.FilesystemTools(SessionEnvironment(cwd=str(tmp_path), platform=get_platform(), session_id="s"))
    if scenario == "cancel-create":
        tool = files.write_file
        args = {"path": str(target), "content": "ours"}
    else:
        await asyncio.to_thread(target.write_bytes, b"original")
        tool = files.edit_file
        args = {"path": str(target), "old_string": "original", "new_string": "ours"}

    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    middleware = _file_middleware(EventBus(), tracker, child=child)
    context = FunctionInvocationContext(function=tool, arguments=args)
    loop = asyncio.get_running_loop()
    waiting, release = asyncio.Event(), threading.Event()
    queued = []
    original_executor = loop.run_in_executor
    pending = loop.create_future()
    publish = filesystem.replace_with_retry

    def block_publication(*args, **kwargs):
        loop.call_soon_threadsafe(waiting.set)
        if not release.wait(ENGINE_TURN_TIMEOUT):
            raise TimeoutError("publication not released")
        publish(*args, **kwargs)

    def enqueue(executor, function, *args):
        queued.append((function, args))
        waiting.set()
        return pending

    async def invoke() -> None:
        if scenario == "cancel-conflict":
            monkeypatch.setattr(filesystem, "replace_with_retry", block_publication)
        else:
            monkeypatch.setattr(loop, "run_in_executor", enqueue)
        context.result = await tool.invoke(arguments=args, context=context)

    task = asyncio.create_task(middleware.process(context, lambda: HookCommitMiddleware().process(context, invoke)))
    try:
        await wait_for(lambda: waiting.is_set() or task.done(), description="file publication pending")
        assert waiting.is_set()
        if queued:
            monkeypatch.setattr(loop, "run_in_executor", original_executor)
        await asyncio.to_thread(target.write_bytes, b"original + peer")
        if scenario.startswith("cancel"):
            task.cancel()
            await asyncio.sleep(0)
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await task
        if queued:
            ((func, params),) = queued
            pending.set_result(await asyncio.to_thread(func, *params))
        if scenario == "edit":
            await task
            assert await asyncio.to_thread(target.read_bytes) == b"ours + peer"
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)

    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    preview = await asyncio.to_thread(tracker.preview_rollback, tracker.get_rollback_plan_for_turns({1}))
    assert preview.paths == ({str(target)} if scenario == "edit" else set())
    (row,) = tracker.get_turn_mutations(1).mutations
    assert row.proves_no_change is (scenario != "edit")
    assert row.t_end is not None
    assert set(tracker.get_session_file_summary()) == preview.paths
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread(target.read_bytes) == b"original + peer"

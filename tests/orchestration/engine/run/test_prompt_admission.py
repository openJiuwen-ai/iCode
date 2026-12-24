# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Prompt and retry admission across concurrent turns and session transitions."""

from __future__ import annotations

import asyncio
import contextlib
from datetime import UTC, datetime

import pytest

from chrys.foundation.events.types import (
    UserMessage,
    UserRetry,
)
from chrys.foundation.trajectory.event_types import EventType
from chrys.orchestration.engine.execution import PendingRetry
from chrys.orchestration.engine.run.runtime_skills import RuntimeSkillRefresher
from chrys.orchestration.engine.state.machine import EngineState
from chrys.service.hooks.schema import HookDecision
from chrys.service.trajectory.preparation import PreparationOutcome
from chrys.service.trajectory.waits import WaitOutcome
from tests.orchestration.engine.run.test_lifecycle_hooks import (
    _BlockingPromptHookManager,
    _cancel_active_run,
    _collect_errors,
    _Executor,
    _Host,
    _install_active_run,
    _never_finishes,
    _StagedSkillsProvider,
    _TrajectoryRecorder,
    on_user_message,
    on_user_retry,
)
from tests.service.trajectory._fakes import FakeSink, make_context
from tests.support.loaded_agents import install_loaded_agent


@pytest.mark.asyncio
async def test_fresh_user_message_waits_while_prompt_admission_closed() -> None:
    host = _Host(decision=HookDecision())
    host._fsm.state = EngineState.IDLE
    host._turn_state.lease.close_prompt_admission_for_rebuild("rebuild")

    task = asyncio.create_task(on_user_message(host, UserMessage(text="fresh after rebuild")))
    try:
        await asyncio.sleep(0)
        assert not task.done()
        assert host.run_texts == []
        assert host.session.hook_manager.payloads == []

        host._turn_state.lease.reopen_prompt_admission_after_rebuild("rebuild")
        await asyncio.wait_for(task, timeout=5.0)
        await asyncio.wait_for(host.run_started.wait(), timeout=5.0)

        assert [payload["text"] for payload in host.session.hook_manager.payloads] == ["fresh after rebuild"]
        assert host.run_texts == ["fresh after rebuild"]
    finally:
        host._turn_state.lease.reopen_prompt_admission_after_rebuild("rebuild")
        host.finish_runs.set()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        current_task = host._turn_state.lease.run_task
        if current_task is not None and not current_task.done():
            current_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await current_task


@pytest.mark.asyncio
async def test_fresh_user_message_reopens_preparation_in_new_session_after_transition_sweep() -> None:
    host = _Host(decision=HookDecision(blocked=True, block_reason="hook 'guard' blocked: inspected after transition"))
    host._fsm.state = EngineState.IDLE
    host.session.hook_manager = _BlockingPromptHookManager(host.session.hook_manager.decision)
    old_sink = FakeSink()
    new_sink = FakeSink()
    host._trajectory_recorder = _TrajectoryRecorder(make_context(old_sink))
    owner = "session:test-resume:1"
    host._turn_state.lease.close_prompt_admission_for_rebuild(owner)
    gate_entered = asyncio.Event()
    wait_for_prompt_admission_open = host._turn_state.lease.wait_for_prompt_admission_open

    async def observed_prompt_gate() -> None:
        gate_entered.set()
        await wait_for_prompt_admission_open()

    host._turn_state.lease.wait_for_prompt_admission_open = observed_prompt_gate  # type: ignore[method-assign]
    task = asyncio.create_task(on_user_message(host, UserMessage(text="fresh in the new session")))
    try:
        await asyncio.wait_for(gate_entered.wait(), timeout=5.0)
        old_entry = next(iter(host._turn_state.lease.pre_admission_preparations.values()))
        old_preparation = old_entry.preparation
        assert old_entry.current_wait is not None

        host._turn_state.lease.invalidate_for_session_transition_pre_shutdown(
            old_session_generation=host.permits.session_generation,
            prompt_admission_owner=owner,
        )
        assert old_preparation.finished_state is True
        assert old_sink.only(EventType.PREPARATION_FINISHED).payload["outcome"] == PreparationOutcome.OWNER_CHANGED
        assert WaitOutcome.CANCELLED in [
            draft.payload["outcome"] for draft in old_sink.of_type(EventType.WAIT_FINISHED)
        ]
        old_sink.assert_operations_settled()

        host.permits.session_generation += 1
        host.session.session_id = "s2"
        host._trajectory_recorder._context = make_context(new_sink)
        host._turn_state.lease.reopen_prompt_admission_after_rebuild(owner)
        await asyncio.wait_for(host.session.hook_manager.entered.wait(), timeout=5.0)

        admission = next(iter(host._turn_state.lease.active_admissions.values()))
        new_preparation = admission.preparation_trace
        assert new_preparation is not None
        assert new_preparation is not old_preparation
        assert new_preparation.finished_state is False
        assert new_preparation.context.sink is new_sink
        assert new_sink.only(EventType.PREPARATION_STARTED).operation_id == new_preparation.operation_id
        assert old_preparation.operation_id not in {draft.operation_id for draft in new_sink.drafts}
        assert admission.session_generation == host.permits.session_generation

        host.session.hook_manager.release.set()
        await asyncio.wait_for(task, timeout=5.0)
        assert new_sink.only(EventType.PREPARATION_FINISHED).payload["outcome"] == PreparationOutcome.REJECTED
        new_sink.assert_operations_settled()
    finally:
        host._turn_state.lease.reopen_prompt_admission_after_rebuild(owner)
        host.session.hook_manager.release.set()
        if not task.done():
            task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task


@pytest.mark.asyncio
async def test_fresh_user_message_waits_while_prompt_admission_closed_before_executor_ready() -> None:
    host = _Host(decision=HookDecision())
    host._fsm.state = EngineState.IDLE
    install_loaded_agent(host, loaded=None)
    host._turn_state.lease.close_prompt_admission_for_rebuild("rebuild")
    errors = await _collect_errors(host._bus)

    task = asyncio.create_task(on_user_message(host, UserMessage(text="fresh after startup rebuild")))
    try:
        await asyncio.sleep(0)
        assert not task.done()
        assert errors == []
        assert host.run_texts == []
        assert host.session.hook_manager.payloads == []

        install_loaded_agent(host, bindings=_Executor())
        host._turn_state.lease.reopen_prompt_admission_after_rebuild("rebuild")
        await asyncio.wait_for(task, timeout=5.0)
        await asyncio.wait_for(host.run_started.wait(), timeout=5.0)

        assert errors == []
        assert [payload["text"] for payload in host.session.hook_manager.payloads] == ["fresh after startup rebuild"]
        assert host.run_texts == ["fresh after startup rebuild"]
    finally:
        host._turn_state.lease.reopen_prompt_admission_after_rebuild("rebuild")
        host.finish_runs.set()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        current_task = host._turn_state.lease.run_task
        if current_task is not None and not current_task.done():
            current_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await current_task


@pytest.mark.asyncio
async def test_user_retry_waits_while_prompt_admission_closed() -> None:
    host = _Host(decision=HookDecision())
    host._turn_state.lease.close_prompt_admission_for_rebuild("rebuild")

    task = asyncio.create_task(on_user_retry(host, UserRetry(text="retry after rebuild")))
    try:
        await asyncio.sleep(0)
        assert not task.done()
        assert host.retry_texts == []
        assert host.session.hook_manager.payloads == []

        host._turn_state.lease.reopen_prompt_admission_after_rebuild("rebuild")
        await asyncio.wait_for(task, timeout=5.0)
        current_task = host._turn_state.lease.run_task
        if current_task is not None:
            await asyncio.wait_for(current_task, timeout=5.0)

        assert [payload["text"] for payload in host.session.hook_manager.payloads] == ["retry after rebuild"]
        assert host.retry_texts == ["retry after rebuild"]
    finally:
        host._turn_state.lease.reopen_prompt_admission_after_rebuild("rebuild")
        with contextlib.suppress(asyncio.CancelledError):
            await task


@pytest.mark.asyncio
async def test_user_retry_waits_while_prompt_admission_closed_before_executor_ready() -> None:
    host = _Host(decision=HookDecision())
    install_loaded_agent(host, loaded=None)
    host._turn_state.lease.close_prompt_admission_for_rebuild("rebuild")

    task = asyncio.create_task(on_user_retry(host, UserRetry(text="retry after startup rebuild")))
    try:
        await asyncio.sleep(0)
        assert not task.done()
        assert host.retry_texts == []
        assert host.session.hook_manager.payloads == []

        install_loaded_agent(host, bindings=_Executor())
        host._turn_state.lease.reopen_prompt_admission_after_rebuild("rebuild")
        await asyncio.wait_for(task, timeout=5.0)
        current_task = host._turn_state.lease.run_task
        if current_task is not None:
            await asyncio.wait_for(current_task, timeout=5.0)

        assert [payload["text"] for payload in host.session.hook_manager.payloads] == ["retry after startup rebuild"]
        assert host.retry_texts == ["retry after startup rebuild"]
    finally:
        host._turn_state.lease.reopen_prompt_admission_after_rebuild("rebuild")
        with contextlib.suppress(asyncio.CancelledError):
            await task


@pytest.mark.asyncio
async def test_prompt_admission_concurrent_fresh_user_message_waits_before_second_hook_then_routes_once() -> None:
    host = _Host(decision=HookDecision())
    host._fsm.state = EngineState.IDLE
    host.session.hook_manager = _BlockingPromptHookManager(HookDecision())
    first = asyncio.create_task(on_user_message(host, UserMessage(text="first fresh")))
    try:
        await asyncio.wait_for(host.session.hook_manager.entered.wait(), timeout=5.0)
        second = asyncio.create_task(on_user_message(host, UserMessage(text="second fresh")))
        try:
            await asyncio.sleep(0)
            assert [payload["text"] for payload in host.session.hook_manager.payloads] == ["first fresh"]
        finally:
            host.session.hook_manager.release.set()
            await asyncio.wait_for(asyncio.gather(first, second), timeout=5.0)
            host.finish_runs.set()

        assert [payload["injected"] for payload in host.session.hook_manager.payloads] == [False, True]
        # The prompt hook is shown the instructions the model will read, not just the message.
        assert all("system_prompt" in payload for payload in host.session.hook_manager.payloads)
        assert host.run_texts == ["first fresh"]
        assert host.current.loaded.bindings.injected == ["second fresh"]
        assert host._turn_state.lease.current_run_scope is not None
        assert host._turn_state.lease.current_run_scope.owner_admission_id == 1
    finally:
        host.session.hook_manager.release.set()
        host.finish_runs.set()
        with contextlib.suppress(asyncio.CancelledError):
            await first


@pytest.mark.asyncio
async def test_prompt_admission_post_hook_promotion_conflict_rejects_without_reroute() -> None:
    host = _Host(decision=HookDecision())
    host._fsm.state = EngineState.IDLE
    host.session.hook_manager = _BlockingPromptHookManager(HookDecision())
    errors = await _collect_errors(host._bus)

    async def _never_finishes() -> None:
        await asyncio.Event().wait()

    message_task = asyncio.create_task(on_user_message(host, UserMessage(text="conflict fresh")))
    conflict_task: asyncio.Task[None] | None = None
    try:
        await asyncio.wait_for(host.session.hook_manager.entered.wait(), timeout=5.0)
        conflict_task = asyncio.create_task(_never_finishes())
        host._turn_state.lease.run_task = conflict_task
        host.session.hook_manager.release.set()
        await message_task

        assert host._turn_state.lease.run_task is conflict_task
        assert host.run_texts == []
        assert [error.code for error in errors] == ["prompt_admission_conflict"]
        assert [payload["injected"] for payload in host.session.hook_manager.payloads] == [False]
    finally:
        host.session.hook_manager.release.set()
        host.finish_runs.set()
        if conflict_task is not None:
            conflict_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await conflict_task
        current_task = host._turn_state.lease.run_task
        if current_task is not None and not current_task.done():
            current_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await current_task
        with contextlib.suppress(asyncio.CancelledError):
            await message_task


@pytest.mark.asyncio
@pytest.mark.parametrize("text", ["", "older guidance"])
async def test_retry_cannot_follow_a_replacement_pass_during_plugin_verification(
    text: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    host = _Host(decision=HookDecision(), executor_running=True)
    _install_active_run(host)
    lease = host._turn_state.lease
    pending = lease.pending_retry
    previous = lease.run_task

    async def replace_pass(_skills: RuntimeSkillRefresher, _pin: object = None) -> bool:
        await _cancel_active_run(host)
        lease.run_task = asyncio.create_task(_never_finishes())
        return True

    monkeypatch.setattr(RuntimeSkillRefresher, "verify_managed_pins", replace_pass)
    event = UserRetry(text=text)
    try:
        await on_user_retry(host, event)
        assert lease.run_task is not previous
        assert event.accepted is False
        assert lease.pending_retry is pending
        assert not host.session.hook_manager.payloads
    finally:
        await _cancel_active_run(host)


@pytest.mark.asyncio
async def test_concurrent_user_retry_uses_latest_pending_retry_note_after_blocked_hook() -> None:
    host = _Host(decision=HookDecision(), executor_running=True)
    provider = _StagedSkillsProvider([])
    install_loaded_agent(host, skills_provider=provider)
    _install_active_run(host)
    host.session.hook_manager = _BlockingPromptHookManager(HookDecision(), blocked_calls=1)
    first_timestamp = datetime(2026, 1, 1, tzinfo=UTC)
    second_timestamp = datetime(2026, 1, 2, tzinfo=UTC)

    older = UserRetry(text="first note", timestamp=first_timestamp)
    first = asyncio.create_task(on_user_retry(host, older))
    try:
        await asyncio.wait_for(host.session.hook_manager.entered.wait(), timeout=5.0)
        await on_user_retry(host, UserRetry(text="second note", timestamp=second_timestamp))
        assert host._turn_state.lease.pending_retry.retry.text == "second note"
        assert host._turn_state.lease.pending_retry.retry.created_at == second_timestamp
    finally:
        host.session.hook_manager.release.set()
        await first
        await _cancel_active_run(host)

    assert older.accepted is False
    assert provider.stage_calls == provider.commit_calls == 1
    assert [payload["text"] for payload in host.session.hook_manager.payloads] == ["first note", "second note"]
    assert host._turn_state.lease.pending_retry.retry.text == "second note"
    assert host._turn_state.lease.pending_retry.retry.created_at == second_timestamp
    assert host._turn_state.lease.pending_retry.owner_admission_id == 2
    assert host._turn_state.lease.pending_retry.updated_by_admission_id == 2


@pytest.mark.asyncio
async def test_user_retry_waits_behind_active_fresh_admission_before_prompt_hook() -> None:
    host = _Host(decision=HookDecision())
    host._fsm.state = EngineState.IDLE
    host.session.hook_manager = _BlockingPromptHookManager(HookDecision(), blocked_calls=1)

    fresh = asyncio.create_task(on_user_message(host, UserMessage(text="fresh prompt")))
    retry = None
    try:
        await asyncio.wait_for(host.session.hook_manager.entered.wait(), timeout=5.0)
        retry = asyncio.create_task(on_user_retry(host, UserRetry(text="retry note")))
        await asyncio.sleep(0)

        assert [payload["text"] for payload in host.session.hook_manager.payloads] == ["fresh prompt"]

        host.session.hook_manager.release.set()
        await asyncio.wait_for(host.session.hook_manager.second_entered.wait(), timeout=5.0)

        assert [payload["text"] for payload in host.session.hook_manager.payloads] == ["fresh prompt", "retry note"]
        assert [payload["injected"] for payload in host.session.hook_manager.payloads] == [False, True]
        assert host.run_texts == ["fresh prompt"]
        assert retry.done() is False

        host.finish_runs.set()
        await asyncio.wait_for(asyncio.gather(fresh, retry), timeout=5.0)
        current_task = host._turn_state.lease.run_task
        if current_task is not None:
            await asyncio.wait_for(current_task, timeout=5.0)

        assert host.retry_texts == ["retry note"]
    finally:
        host.session.hook_manager.release.set()
        host.finish_runs.set()
        with contextlib.suppress(asyncio.CancelledError):
            await fresh
        if retry is not None:
            with contextlib.suppress(asyncio.CancelledError):
                await retry


@pytest.mark.asyncio
async def test_immediate_retry_reuses_existing_reminder_scope_without_allocating_unused_scope() -> None:
    host = _Host(decision=HookDecision())
    scope = host._turn_state.lease.begin_current_run_scope(
        owner_admission_id=1,
        session_generation=host.permits.session_generation,
        build_generation=host.permits.build_generation,
        reminder_scope=host.current.loaded.reminder_middleware.create_current_run_scope(),
    )
    scopes_before = set(host.current.loaded.reminder_middleware._scopes)

    await on_user_retry(host, UserRetry(text="reuse scope"))
    assert host._turn_state.lease.run_task is not None
    await host._turn_state.lease.run_task

    assert host.retry_texts == ["reuse scope"]
    assert set(host.current.loaded.reminder_middleware._scopes) == scopes_before
    assert host._turn_state.lease.current_run_scope is not None
    assert host._turn_state.lease.current_run_scope.reminder_scope == scope.reminder_scope
    assert host._turn_state.lease.current_run_scope.owner_admission_id == 1


@pytest.mark.asyncio
async def test_immediate_retry_stale_shutdown_state_does_not_install_task_after_hook() -> None:
    host = _Host(decision=HookDecision())
    host.session.hook_manager = _BlockingPromptHookManager(HookDecision())

    task = asyncio.create_task(on_user_retry(host, UserRetry(text="retry during shutdown")))
    try:
        await asyncio.wait_for(host.session.hook_manager.entered.wait(), timeout=5.0)
        host.session.shutting_down = True
        host._fsm.state = EngineState.SHUTTING_DOWN
        host.session.hook_manager.release.set()
        await asyncio.wait_for(task, timeout=5.0)

        assert host._turn_state.lease.run_task is None
        assert host.retry_texts == []
        assert host._fsm.transitions == []
        assert host.current.loaded.reminder_middleware.queued == []
    finally:
        host.session.hook_manager.release.set()
        with contextlib.suppress(asyncio.CancelledError):
            await task


@pytest.mark.asyncio
async def test_active_retry_stale_shutdown_after_hook_does_not_queue_pending_retry_or_reminders() -> None:
    host = _Host(decision=HookDecision(), executor_running=True)
    host.session.hook_manager = _BlockingPromptHookManager(HookDecision(system_reminders=["do not queue"]))
    host._turn_state.lease.clear_pending_retry(outcome=PreparationOutcome.DROPPED)
    host._turn_state.lease.clear_pending_retry(outcome=PreparationOutcome.DROPPED)
    _install_active_run(host)

    task = asyncio.create_task(on_user_retry(host, UserRetry(text="retry during shutdown")))
    try:
        await asyncio.wait_for(host.session.hook_manager.entered.wait(), timeout=5.0)
        host.session.shutting_down = True
        host._fsm.state = EngineState.SHUTTING_DOWN
        host.session.hook_manager.release.set()
        await asyncio.wait_for(task, timeout=5.0)

        assert host._turn_state.lease.pending_retry.retry.text == ""
        assert host._turn_state.lease.pending_retry.retry.created_at is None
        assert host._turn_state.lease.pending_retry == PendingRetry()
        assert host.current.loaded.reminder_middleware.queued == []
        assert host._fsm.transitions == []
        assert host.retry_texts == []
    finally:
        host.session.hook_manager.release.set()
        await _cancel_active_run(host)
        with contextlib.suppress(asyncio.CancelledError):
            await task

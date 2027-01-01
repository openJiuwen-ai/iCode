# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for the headless Chrys session host."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any
from unittest.mock import create_autospec

import pytest

import chrys.orchestration.engine.build.builder as builder_module
import chrys.orchestration.session_host as session_host_module
import chrys.orchestration.sub_agents.tools as sub_agent_module
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    AgentLoadFailed,
    AgentLoadFinished,
    AgentLoadStarted,
    AgentRuntimeUpdated,
    ApprovalModeUpdated,
    ApprovalRequest,
    AskUserResponse,
    Error,
    Event,
    InvocationMessage,
    InvocationPaused,
    InvocationSettled,
    InvocationToolCallResult,
    InvocationToolCallStart,
    QuestionToUser,
    TodoListUpdated,
    TurnStarted,
    UnansweredInputDropped,
    UserMessage,
)
from chrys.foundation.i18n import DisplayBlock, DisplaySequence, Localizer, MessageRef
from chrys.foundation.models.ask_user import AskUserAnswer, AskUserQuestion
from chrys.foundation.models.todos import TodoItem
from chrys.foundation.models.workspace import WorkingDir, Workspace
from chrys.foundation.util.chrys_headers import RequestRole, RequestScope
from chrys.orchestration.session_host import (
    AgentProfileNotFoundError,
    ChrysSessionHost,
    Errored,
)
from chrys.service.approval.policy import ApprovalMode
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import (
    AgentProfile,
    ApprovalConfig,
    CompactionConfig,
    SubAgentRef,
    SubAgentsConfig,
    ToolsConfig,
)
from chrys.service.profiles.models.schema import ModelProfile
from chrys.service.state.store import JsonFileStateStore
from chrys.service.tools.builtins.ask_user import ask_user
from chrys.service.tools.builtins.sleep import sleep
from tests.orchestration._session_host_helpers import (
    _make_agent_registry,
    _make_agent_registry_many,
    _make_profile,
    _make_settings_and_models,
    _make_tool,
    _patch_runtime,
)
from tests.support.scripted_clients import ErrorMockChatClient, FrameworkBoom

# Restore-path tests can run two serial authority-bound phases, each with a
# 45s async timeout. The repository's 60s default could kill the worker during
# phase two before its own TimeoutError surfaces; 120s leaves 30s beyond the
# declared 90s path budget for diagnostics and teardown.
pytestmark = pytest.mark.timeout(120)


def _hand_out_sub_agent_client(monkeypatch: pytest.MonkeyPatch, client: MockChatClient) -> None:
    """The parent's delegation creates the child's client through the subagent module."""

    async def create_client(
        model_profile: ModelProfile,
        *,
        session_id: str,
        parent_session_id: str,
        use_route_session_context: bool,
        session_dir: Path,
        tool_result_ceiling_tokens: int | None,
        request_role: RequestRole,
        request_scope: RequestScope | None,
    ) -> MockChatClient:
        return client

    monkeypatch.setattr(sub_agent_module, "create_client", create_client)


def _pending_event_stream_tasks() -> list[asyncio.Task[Any]]:
    current = asyncio.current_task()
    pending: list[asyncio.Task[Any]] = []
    for task in asyncio.all_tasks():
        if task is current or task.done():
            continue
        coro = task.get_coro()
        # This intentionally targets chrys.foundation.events.bus stream iterator tasks without depending on the class name.
        if "EventStream" in coro.__qualname__ and coro.__name__ == "__anext__":
            pending.append(task)
    return pending


@pytest.mark.parametrize("relative", [False, True])
async def test_session_host_initial_workspace_uses_validated_cwd(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, relative: bool
) -> None:
    base = tmp_path / "base"
    workdir = base / "workdir"
    workdir.mkdir(parents=True)
    monkeypatch.chdir(base)
    settings, model_registry = _make_settings_and_models()
    _patch_runtime(monkeypatch, [MockChatClient(responses=[])], [])

    host = ChrysSessionHost(
        profile_name="Headless",
        cwd="workdir" if relative else str(workdir),
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )

    monkeypatch.chdir(tmp_path)
    try:
        await host.start()
        assert host.engine.workspace is not None
        assert Path(host.engine.workspace.primary_cwd) == workdir
    finally:
        await host.shutdown()


@pytest.mark.asyncio
async def test_session_host_defaults_to_bypass_approval(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    client = MockChatClient(
        responses=[
            MockResponse(tool_calls=[("guarded_echo", "c1", {"message": "hi"})]),
            MockResponse(text="done"),
        ]
    )
    _patch_runtime(monkeypatch, [client], [_make_tool()])
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile()),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )

    try:
        result = await host.run_until_final("run the tool", timeout=45, keep_events=True)
    finally:
        await host.shutdown()

    assert host.approval_mode is ApprovalMode.BYPASS
    assert result.text == "done"
    assert any(isinstance(event, AgentLoadStarted) for event in result.events)
    assert any(isinstance(event, AgentLoadFinished) for event in result.events)
    assert not any(isinstance(event, UserMessage) for event in result.events)
    assert not any(isinstance(event, ApprovalRequest) for event in result.events)
    assert any(
        (isinstance(event, InvocationToolCallResult) and event.origin.kind == "turn")
        and event.tool_name == "guarded_echo"
        and "echo: hi" in event.result
        for event in result.events
    )


@pytest.mark.asyncio
async def test_run_until_final_hands_every_streamed_event_to_on_event(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    client = MockChatClient(
        responses=[
            MockResponse(tool_calls=[("guarded_echo", "c1", {"message": "hi"})]),
            MockResponse(text="done"),
        ]
    )
    _patch_runtime(monkeypatch, [client], [_make_tool()])
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile()),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    seen: list[Event] = []

    try:
        result = await host.run_until_final("run the tool", timeout=45, keep_events=True, on_event=seen.append)
    finally:
        await host.shutdown()

    assert result.text == "done"
    assert seen == result.events
    assert any(isinstance(event, InvocationToolCallResult) for event in seen)


@pytest.mark.asyncio
async def test_session_host_auto_start_streams_load_before_final_message(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    client = MockChatClient(responses=[MockResponse(text="done")])
    _patch_runtime(monkeypatch, [client], [])
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )

    try:
        result = await host.run_until_final("prompt", timeout=45, keep_events=True)
    finally:
        await host.shutdown()

    ordered = [
        type(event)
        for event in result.events
        if isinstance(event, AgentLoadStarted | AgentLoadFinished | InvocationMessage)
    ]
    assert ordered == [AgentLoadStarted, AgentLoadFinished, InvocationMessage]


@pytest.mark.parametrize("withdraw", [False, True])
@pytest.mark.parametrize("stream_retry", [False, True])
async def test_host_reports_the_last_pass_of_a_queued_retry(monkeypatch, tmp_path, withdraw, stream_retry):
    from chrys.foundation.events.types import UserRetry
    from chrys.kernel import FunctionTool
    from chrys.sdk import Cancelled, EndTurn, TurnInputs
    from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for

    entered, closing, release = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def listen() -> str:
        entered.set()
        try:
            await release.wait()
        finally:
            closing.set()
            await release.wait()
        return "closed"

    client = MockChatClient(
        responses=[
            MockResponse(tool_calls=[("listen", "c1", {})]),
            MockResponse(text="retried"),
            MockResponse(text="next"),
        ]
    )
    _patch_runtime(monkeypatch, [client], [FunctionTool(func=listen, name="listen", description="Listen")])
    settings, models = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    inputs = TurnInputs(host.event_bus)

    async def retry_stream():
        async for _ in host.iter_retry_events("continue"):
            pass
        return host.last_turn_outcome

    if stream_retry:
        await host.start()
        assert (await inputs.submit(UserMessage(text="first"))).status == "started"
        task = host.engine.turn_lifecycle_task
        assert task is not None
    else:
        task = asyncio.create_task(host.turns.prompt("first"))
    try:
        await wait_for(lambda: entered.is_set() or task.done(), description="tool started", timeout=ENGINE_TURN_TIMEOUT)
        if task.done():
            await task
        assert entered.is_set() and client.call_count == 1
        assert await inputs.cancel(host.session_id)
        await wait_for(lambda: closing.is_set() or task.done(), description="tool cleanup", timeout=ENGINE_TURN_TIMEOUT)
        if task.done():
            await task
        assert closing.is_set() and not task.done()
        if stream_retry:
            task = asyncio.create_task(retry_stream())
            lease = host.engine.turns.turn_state.lease
            await wait_for(
                lambda: lease.pending_retry.owner_admission_id is not None or task.done(),
                description="stream retry queued before cleanup completes",
                timeout=ENGINE_TURN_TIMEOUT,
            )
            assert lease.pending_retry.owner_admission_id is not None
        else:
            assert (await inputs.submit(UserRetry(text="continue", client_message_id="guided"))).status == "retry"
        if withdraw:
            assert await inputs.cancel(host.session_id)
        release.set()
        result = await task
        if withdraw:
            assert isinstance(result, Cancelled)
            assert host.engine.can_retry and client.call_count == 1
            assert await host.turns.retry() == EndTurn(final_text="retried")
        else:
            assert result == EndTurn(final_text="retried")
        assert not host.engine.can_retry and client.call_count == 2
        assert await host.turns.prompt("another") == EndTurn(final_text="next")
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        await host.shutdown()


@pytest.mark.parametrize("cancel", [False, True])
@pytest.mark.parametrize("reopen", [False, True])
async def test_retry_refusal_and_stream_stay_with_the_original_session(monkeypatch, tmp_path, cancel, reopen):
    from chrys.foundation.events.types import SessionNew, UserRetry
    from chrys.sdk import Cancelled, Refused, TurnInputs
    from tests.support.waiting import wait_for

    first = ErrorMockChatClient([FrameworkBoom("retry this")])
    second = MockChatClient(responses=[MockResponse(text="other project")])
    _patch_runtime(monkeypatch, [first, second], [])
    settings, models = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile()),
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    waiting, release = asyncio.Event(), asyncio.Event()
    messages = []

    async def hold_retry(command: UserRetry) -> None:
        waiting.set()
        await release.wait()

    async def observe(event: Event) -> None:
        if isinstance(event, InvocationMessage):
            messages.append(event.text)

    await host.event_bus.subscribe(UserRetry, hold_retry)
    try:
        assert isinstance(await host.turns.prompt("first"), Errored)
        origin = host.session_id
        assert origin and host.engine.can_retry
        task = asyncio.create_task(host.turns.retry("for the original only", on_event=observe))
        try:
            await wait_for(lambda: waiting.is_set() or task.done(), description="retry delivery")
            if task.done():
                await task
            assert waiting.is_set()
            if reopen:
                await host.restore_session(origin)
            else:
                await host.transitions.apply(SessionNew())
                assert host.session_id != origin
            receipt = await TurnInputs(host.event_bus).submit(UserMessage(text="unrelated"))
            assert receipt.status == "started"
            if cancel:
                assert host.engine.is_turn_lifecycle_active
                await host.turns.cancel()
            await host.engine.wait_for_run_task()
        finally:
            release.set()
            await asyncio.gather(task, return_exceptions=True)
        result = task.result()
        assert messages == [] and second.call_count == 1
        assert not host.engine.can_retry
        if cancel:
            assert isinstance(result, Cancelled)
        else:
            assert isinstance(result, Refused) and result.error.code == "retry_owner_changed"
            assert result.error.session_id == origin
    finally:
        await host.shutdown()


@pytest.mark.parametrize(("action", "reopen"), [("retry", True), ("retry", False), ("prompt", False), ("wait", False)])
async def test_slow_reader_keeps_the_saved_turn_across_session_changes(monkeypatch, tmp_path, action, reopen):
    from chrys.foundation.events.types import SessionNew, SessionSaved
    from chrys.sdk import EndTurn

    retry = action == "retry"
    answer = MockResponse(text="saved answer")
    client = ErrorMockChatClient([FrameworkBoom("retry this"), answer] if retry else [answer])
    clients = [client, MockChatClient(responses=[])]
    if action == "wait":
        clients.insert(0, MockChatClient(responses=[]))
    _patch_runtime(monkeypatch, clients, [])
    settings, models = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile()),
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    events = []

    async def switch_before_admission(command: UserMessage) -> None:
        nonlocal origin
        await host.transitions.apply(SessionNew())
        origin = host.session_id

    async def observe(event: Event) -> None:
        events.append(event)
        if isinstance(event, TurnStarted):
            # Let the producer save the answer while its final events are still queued.
            await host.engine.wait_for_run_task()
            assert not host.engine.can_retry
            if reopen:
                await host.restore_session(origin)
            else:
                await host.transitions.apply(SessionNew())
                assert host.session_id != origin

    try:
        if action == "wait":
            await host.event_bus.subscribe(UserMessage, switch_before_admission)
        await host.start()
        origin = host.session_id
        assert origin
        if retry:
            assert isinstance(await host.turns.prompt("first"), Errored)
            result = await host.turns.retry("continue", on_event=observe)
        else:
            result = await host.turns.prompt("first", on_event=observe)
        assert result == EndTurn(final_text="saved answer")
        assert [type(e) for e in events if isinstance(e, TurnStarted | InvocationMessage | SessionSaved)] == [
            TurnStarted,
            InvocationMessage,
            SessionSaved,
        ]
        assert all(e.session_id == origin for e in events)
    finally:
        await host.shutdown()


@pytest.mark.parametrize("failed", [False, True], ids=["answer", "error"])
@pytest.mark.parametrize("reported", [True, False], ids=["usage", "no-usage"])
@pytest.mark.parametrize("close_error", [False, True])
async def test_recall_usage_joins_session_once_without_replacing_main_context(
    monkeypatch, tmp_path, failed, reported, close_error
):
    from unittest.mock import AsyncMock

    from chrys.foundation.errors import ProviderResponseError
    from chrys.foundation.events.types import UsageUpdate
    from chrys.kernel import UsageDetails
    from chrys.sdk import EndTurn
    from chrys.service.llm import clients

    main_usage = UsageDetails(input_token_count=1000, output_token_count=50, total_token_count=1050)
    main = MockChatClient(
        responses=[
            MockResponse(text="Recorded", usage_details=main_usage),
            MockResponse(
                tool_calls=[("compress_context", "fold", {"marker_id": "turn_1", "summary": "Order"})],
                usage_details=main_usage,
            ),
            MockResponse(text="Archived", usage_details=main_usage),
            MockResponse(
                tool_calls=[("recall_context", "recall", {"turn": 1, "question": "Which order?"})],
                usage_details=main_usage,
            ),
            MockResponse(text="Done", usage_details=main_usage),
        ]
    )
    _patch_runtime(monkeypatch, [main], [])
    # Cache reads are part of the input. A provider can omit the separate total.
    usage = (
        UsageDetails(input_token_count=2100, output_token_count=25, cache_read_input_token_count=700)
        if reported
        else None
    )
    recall = ErrorMockChatClient(
        [
            ProviderResponseError("failed", "Recall failed", retryable=False, usage_details=usage)
            if failed
            else MockResponse(text="Order 123", usage_details=usage)
        ]
    )
    if close_error:
        monkeypatch.setattr(recall, "aclose", AsyncMock(side_effect=OSError("close failed")))
    monkeypatch.setattr(clients, "create_client", create_autospec(clients.create_client, return_value=recall))
    profile = _make_profile(approval_default="skip")
    profile.compaction.enabled = True
    settings, models = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name=profile.name,
        settings=settings,
        agent_registry=_make_agent_registry(profile),
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    events: list[Event] = []

    async def observe(event: Event) -> None:
        events.append(event)

    try:
        for prompt in ("Record order 123", "Archive it", "Which order?"):
            assert isinstance(await host.turns.prompt(prompt, on_event=observe), EndTurn)
    finally:
        await host.shutdown()

    assert recall.call_count == 1
    (result,) = [
        e.result for e in events if isinstance(e, InvocationToolCallResult) and e.tool_name == "recall_context"
    ]
    if failed or close_error:
        assert result.startswith("Error:")
    else:
        assert result == "Order 123"
    updates = [e for e in events if isinstance(e, UsageUpdate)]
    # Three main calls before this turn, then the recall between two more main calls.
    expected = [1050, 2100, 3150, 4200]
    expected.extend([6325, 7375] if reported else [5250])
    assert [e.total_session_tokens for e in updates] == expected
    assert all((e.input_tokens, e.output_tokens, e.total_tokens) == (1000, 50, 1050) for e in updates)
    final = updates[-1]
    assert final.total_session_input_tokens == (7100 if reported else 5000)
    assert final.total_session_output_tokens == (275 if reported else 250)
    assert final.total_session_cache_hit_tokens == (700 if reported else None)


async def test_first_retry_stream_uses_the_requested_restore_session(monkeypatch, tmp_path):
    first = ErrorMockChatClient([FrameworkBoom("retry this")])
    restored = MockChatClient(responses=[MockResponse(text="retried")])
    _patch_runtime(monkeypatch, [first, restored], [])
    settings, models = _make_settings_and_models()
    store = JsonFileStateStore(tmp_path / "sessions")

    def make_host(session_id=None):
        return ChrysSessionHost(
            profile_name="Headless",
            session_id=session_id,
            settings=settings,
            agent_registry=_make_agent_registry(_make_profile()),
            model_registry=models,
            state_store=store,
        )

    original = make_host()
    try:
        assert isinstance(await original.turns.prompt("first"), Errored)
        source = original.session_id
        assert source and original.engine.can_retry
    finally:
        await original.shutdown()

    host = make_host(source)
    try:
        events = [event async for event in host.iter_retry_events("continue")]
        assert host.session_id == source
        assert [event.text for event in events if isinstance(event, InvocationMessage)] == ["retried"]
    finally:
        await host.shutdown()


async def test_later_listener_cancelling_a_new_turn_does_not_change_the_first_result(monkeypatch, tmp_path):
    from chrys.sdk import EndTurn, TurnInputs

    client = MockChatClient(responses=[MockResponse(text="saved answer")])
    _patch_runtime(monkeypatch, [client], [])
    settings, models = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile()),
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    inputs = TurnInputs(host.event_bus)
    actions = []

    async def after_admission(command: UserMessage) -> None:
        if command.text == "first":
            await host.engine.wait_for_run_task()
            actions.append((await inputs.submit(UserMessage(text="independent"))).status)
            actions.append(await inputs.cancel(host.session_id))

    try:
        await host.start()
        await host.event_bus.subscribe(UserMessage, after_admission)
        result = await host.turns.prompt("first")
        await host.engine.wait_for_run_task()
        assert actions == ["started", True]
        assert host.engine.can_retry
        assert result == EndTurn(final_text="saved answer")
    finally:
        await host.shutdown()


@pytest.mark.asyncio
async def test_session_host_cancel_between_turns_does_not_cancel_next_turn(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    client = MockChatClient(responses=[MockResponse(text="first"), MockResponse(text="second")])
    _patch_runtime(monkeypatch, [client], [])
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )

    try:
        from chrys.foundation.events.types import SessionSaved
        from chrys.sdk import EndTurn

        saved = False

        async def cancel_after_save(event: Event) -> None:
            nonlocal saved
            if isinstance(event, SessionSaved):
                saved = True
                await host.turns.cancel()

        first = await host.turns.prompt("first prompt", on_event=cancel_after_save)
        assert saved
        await host.cancel_current_turn()
        second = await host.run_until_final("second prompt", timeout=45)
    finally:
        await host.shutdown()

    assert first == EndTurn(final_text="first")
    assert second.text == "second"


@pytest.mark.asyncio
@pytest.mark.parametrize("manual", [False, True])
async def test_sdk_reload_does_not_import_local_profiles_into_injected_registries(
    monkeypatch, tmp_path, manual
) -> None:
    from chrys.sdk import ModelProfileEdits, SetModelProfile, SettingsReload, refresh_edited_models
    from chrys.service.profiles.models.serializer import save_profile

    client = MockChatClient()
    _patch_runtime(monkeypatch, [client, client, client], [])
    settings, models = _make_settings_and_models()
    agents = _make_agent_registry(_make_profile())
    save_profile(ModelProfile(id="mock-profile", name="Other", provider="mock", model_id="other"))
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=agents,
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    try:
        await host.start()
        assert (await host.session_settings.apply(SetModelProfile(profile_id="mock-profile"))).applied
        saved = ModelProfile(id="new", name="New", provider="mock", model_id="new")
        ModelProfileEdits(models).save(saved)
        await refresh_edited_models(models)
        assert (await host.session_settings.apply(SettingsReload(manual=manual))).applied
        assert models.get("new") == saved
        assert host.engine.current.manifest.active_profile.model_id == "mock"
        assert models.get("mock-profile").model_id == "mock"
        assert agents.user_directory is models.user_directory is None
    finally:
        await host.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("manual", [False, True])
async def test_bound_reload_follows_saved_files_without_importing_the_user_directory(
    monkeypatch, tmp_path, manual
) -> None:
    from chrys.sdk import ModelProfileEdits, SettingsReload, UserAgentProfiles
    from chrys.service.profiles.agents.serializer import save_profile
    from chrys.service.profiles.models.registry import ModelProfileRegistry

    _patch_runtime(monkeypatch, [MockChatClient() for _ in range(4)], [])
    settings, models = _make_settings_and_models()
    profile = _make_profile()
    profile.model.profile_id = "mock-profile"
    agents = _make_agent_registry(profile)
    agents.load_user_profiles(tmp_path / "embedded-agents")
    models.load_all(tmp_path / "embedded-models")
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=agents,
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    try:
        await host.start()
        saved = UserAgentProfiles(agents).write({"name": "Research", "instructions": "Search"})
        ModelProfileEdits(models).save(ModelProfile(id="saved", name="Old", model_id="old"))
        other = UserAgentProfiles(AgentProfileRegistry())
        latest = other.write({"name": "Research", "instructions": "Review"})
        other.write({"name": "Unrelated"})
        updated = ModelProfile(id="saved", name="New", model_id="new")
        ModelProfileEdits(ModelProfileRegistry()).save(updated)

        assert (await host.session_settings.apply(SettingsReload(manual=manual))).applied
        assert agents.get("Research") == latest.profile
        assert agents.get("Unrelated") is None
        assert saved.path.exists() and not (agents.directory / "Research.yaml").exists()
        assert models.get("saved") == updated

        shadow = save_profile(AgentProfile(id="embedded", name="Research"), target_dir=agents.directory)
        assert (await host.session_settings.apply(SettingsReload(manual=manual))).applied
        assert agents.get("Research").id == "embedded"
        shadow.unlink()
        assert (await host.session_settings.apply(SettingsReload(manual=manual))).applied
        assert agents.get("Research") == latest.profile
    finally:
        await host.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True])
async def test_sdk_input_is_owned_before_the_first_listener(monkeypatch, tmp_path, cancel: bool) -> None:
    from chrys.sdk import Cancelled, EndTurn
    from tests.support.waiting import wait_for

    client = MockChatClient(responses=[MockResponse(text="done")])
    _patch_runtime(monkeypatch, [client], [])
    settings, models = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile()),
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    original = UserMessage(text="hello", session_id="client-session")
    pending = []
    release = asyncio.Event()

    async def observe(command: UserMessage) -> None:
        pending.append(command)
        await release.wait()

    await host.event_bus.subscribe(UserMessage, observe)
    try:
        await host.start()
        async with asyncio.TaskGroup() as tasks:
            task = tasks.create_task(host.turns.prompt(original))
            try:
                await wait_for(lambda: bool(pending) or task.done(), description="input waiting for the first listener")
                (command,) = pending
                assert command is not original and command.text == original.text
                assert command.session_id == host.session_id
                if cancel:
                    await host.turns.cancel()
            finally:
                release.set()
        assert isinstance(task.result(), Cancelled if cancel else EndTurn)
        assert len(client.call_history) == (0 if cancel else 1)
        assert original.session_id == "client-session" and not original.cancel_requested
    finally:
        await host.event_bus.unsubscribe(UserMessage, observe)
        await host.shutdown()


@pytest.mark.asyncio
async def test_session_host_prestarted_stream_excludes_startup_events(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    client = MockChatClient(responses=[MockResponse(text="done")])
    _patch_runtime(monkeypatch, [client], [])
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    events: list[Any] = []

    async def _collect() -> None:
        async for event in host.iter_run_events("prompt"):
            events.append(event)

    try:
        await host.start()
        await asyncio.wait_for(_collect(), timeout=45)
    finally:
        await host.shutdown()

    assert any(
        (isinstance(event, InvocationMessage) and event.origin.kind == "turn") and event.text == "done"
        for event in events
    )
    assert not any(isinstance(event, AgentLoadStarted | AgentLoadFinished) for event in events)


@pytest.mark.asyncio
async def test_session_host_streams_turn_started_during_turn(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    # TurnStarted is published before the model request, and the ACP server turns
    # it into chrys/turn_started. The bridge only sees it if the headless run
    # stream forwards it, so guard against it being dropped from
    # _HEADLESS_RUN_EVENT_TYPES.
    client = MockChatClient(responses=[MockResponse(text="done")])
    _patch_runtime(monkeypatch, [client], [])
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    events: list[Any] = []

    async def _collect() -> None:
        async for event in host.iter_run_events("prompt"):
            events.append(event)

    try:
        await host.start()
        await asyncio.wait_for(_collect(), timeout=45)
    finally:
        await host.shutdown()

    started = [event for event in events if isinstance(event, TurnStarted)]
    assert len(started) == 1
    assert started[0].session_id == host.session_id
    assert started[0].turn_number == 1
    assert started[0].is_retry is False


@pytest.mark.asyncio
async def test_session_host_streams_runtime_update_during_turn(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    # AgentRuntimeUpdated is published mid-turn by runtime-skill refreshes. The
    # ACP bridge only sees it if the headless run stream forwards it, so guard
    # against it being dropped from _HEADLESS_RUN_EVENT_TYPES.
    client = MockChatClient(responses=[MockResponse(text="done")])
    _patch_runtime(monkeypatch, [client], [])
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    events: list[Any] = []

    async def _collect() -> None:
        published = False
        async for event in host.iter_run_events("prompt"):
            events.append(event)
            if not published:
                # Enqueue on the first streamed event so it precedes the final
                # message in the FIFO stream and is reliably observed.
                published = True
                await host.event_bus.publish(AgentRuntimeUpdated(session_id=host.session_id, model_profile_id="m1"))

    try:
        await host.start()
        await asyncio.wait_for(_collect(), timeout=45)
    finally:
        await host.shutdown()

    assert any(isinstance(event, AgentRuntimeUpdated) and event.model_profile_id == "m1" for event in events)


@pytest.mark.asyncio
async def test_session_host_streams_fresh_turn_cleanup_during_turn(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    # The ACP server turns UnansweredInputDropped into chrys/user_messages_dropped, so the
    # headless run stream must forward it.
    client = MockChatClient(responses=[MockResponse(text="done")])
    _patch_runtime(monkeypatch, [client], [])
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    events: list[Any] = []

    async def _collect() -> None:
        published = False
        async for event in host.iter_run_events("prompt"):
            events.append(event)
            if not published:
                published = True
                await host.event_bus.publish(
                    UnansweredInputDropped(session_id=host.session_id, retired_previous_turn=True, retired_turn_id="t1")
                )

    try:
        await host.start()
        await asyncio.wait_for(_collect(), timeout=45)
    finally:
        await host.shutdown()

    assert any(isinstance(event, UnansweredInputDropped) and event.retired_turn_id == "t1" for event in events)


@pytest.mark.asyncio
async def test_session_host_streams_todo_list_updated_during_turn(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    # Both public stream entry points delegate to _iter_turn_events; this happy path covers both by construction.
    # todo_write publishes TodoListUpdated mid-turn with session_id stamped.
    # The stream test pins BOTH halves of that contract: the type is in
    # _HEADLESS_RUN_EVENT_TYPES, and a sessionless publish is dropped by
    # _event_belongs_to_session (so only a stamped event reaches ACP clients).
    client = MockChatClient(responses=[MockResponse(text="done")])
    _patch_runtime(monkeypatch, [client], [])
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    events: list[Any] = []

    async def _collect() -> None:
        published = False
        async for event in host.iter_run_events("prompt"):
            events.append(event)
            if not published:
                # Enqueue on the first streamed event so both precede the
                # final message in the FIFO stream and are reliably observed.
                published = True
                await host.event_bus.publish(
                    TodoListUpdated(items=[TodoItem(content="stamped")], session_id=host.session_id)
                )
                await host.event_bus.publish(TodoListUpdated(items=[TodoItem(content="sessionless")]))

    try:
        await host.start()
        await asyncio.wait_for(_collect(), timeout=45)
    finally:
        await host.shutdown()

    todo_events = [event for event in events if isinstance(event, TodoListUpdated)]
    assert [item.content for event in todo_events for item in event.items] == ["stamped"]


def test_headless_run_event_types_include_compaction_events() -> None:
    """Phase-4 compaction UX events must reach headless/ACP consumers.

    The ACP server only sees events forwarded by ``iter_turn_events``,
    which filters on this allow-list — guard against the compaction
    events being dropped from it (their sibling ``RetryAttempt`` /
    ``InvocationRetryAttempt`` events are forwarded the same way).
    """
    from chrys.foundation.events.types import (
        CompactionFinished,
        CompactionStarted,
        InvocationCompactionFinished,
        InvocationCompactionStarted,
        InvocationContextPressure,
    )
    from chrys.orchestration.session_host import _HEADLESS_RUN_EVENT_TYPES

    for event_type in (
        CompactionStarted,
        CompactionFinished,
        InvocationContextPressure,
        InvocationCompactionStarted,
        InvocationCompactionFinished,
    ):
        assert event_type in _HEADLESS_RUN_EVENT_TYPES


def test_headless_run_event_types_include_hosted_lifecycle_events() -> None:
    from chrys.foundation.events.types import (
        InvocationToolCallArgsUpdated,
        InvocationToolCallProgress,
        InvocationToolCallStatusUpdated,
    )
    from chrys.orchestration.session_host import _HEADLESS_RUN_EVENT_TYPES

    for event_type in (
        InvocationToolCallArgsUpdated,
        InvocationToolCallStatusUpdated,
        InvocationToolCallArgsUpdated,
        InvocationToolCallStatusUpdated,
        InvocationToolCallProgress,
    ):
        assert event_type in _HEADLESS_RUN_EVENT_TYPES


@pytest.mark.asyncio
async def test_session_host_streams_startup_failure_before_raising(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    async def _raise_create_client(_settings: Any = None, **_kwargs: Any) -> MockChatClient:
        msg = "client boom"
        raise RuntimeError(msg)

    monkeypatch.setattr(builder_module, "create_client", _raise_create_client)
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    events: list[Any] = []

    try:
        with pytest.raises(RuntimeError, match="client boom"):
            async for event in host.iter_run_events("prompt"):
                events.append(event)
        failed_id = host.session_id
        assert failed_id is not None

        _patch_runtime(monkeypatch, [MockChatClient(responses=[])], [])
        await host.start()
        assert host.session_id is not None and host.session_id != failed_id
    finally:
        await host.shutdown()

    assert any(isinstance(event, AgentLoadStarted) for event in events)
    assert any(isinstance(event, AgentLoadFailed) and "client boom" in event.message for event in events)


@pytest.mark.parametrize("with_additional_directory", [False, True])
async def test_session_host_retry_reuses_launch_directories(monkeypatch, tmp_path, with_additional_directory) -> None:
    primary = tmp_path / "primary"
    primary.mkdir()
    extra = tmp_path / "extra"
    extra.mkdir()
    monkeypatch.chdir(tmp_path)
    settings, models = _make_settings_and_models()
    launch_workspace = None
    if with_additional_directory:
        launch_workspace = Workspace(str(primary), [WorkingDir(str(primary), is_primary=True), WorkingDir(str(extra))])
    host = ChrysSessionHost(
        profile_name="Headless",
        cwd=str(primary),
        workspace=launch_workspace,
        settings=settings,
        model_registry=models,
        agent_registry=_make_agent_registry(_make_profile()),
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )

    async def fail_build(*args, **kwargs):
        raise RuntimeError("first build failed")

    monkeypatch.setattr(builder_module, "create_client", fail_build)
    try:
        with pytest.raises(RuntimeError, match="first build failed"):
            await host.start()
        _patch_runtime(monkeypatch, [MockChatClient(responses=[])], [])
        await host.start()

        assert host.engine.workspace == (launch_workspace or Workspace(str(primary)))
        assert host.engine.settings.model_profile == settings.model_profile
    finally:
        await host.shutdown()


@pytest.mark.asyncio
async def test_session_host_requires_existing_profile(tmp_path) -> None:
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Missing",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )

    try:
        with pytest.raises(AgentProfileNotFoundError, match="Agent profile not found: Missing") as exc_info:
            await host.start()
    finally:
        await host.shutdown()

    error = exc_info.value
    assert str(error) == "'Agent profile not found: Missing. Available profiles: Headless'"
    assert isinstance(error.display_message, MessageRef)
    assert error.display_message.definition is session_host_module._AGENT_PROFILE_NOT_FOUND_WITH_AVAILABLE
    assert dict(error.display_message.args) == {
        "name": "Missing",
        "available": DisplaySequence(("Headless",)),
    }


@pytest.mark.asyncio
async def test_session_host_reports_missing_profile_without_available_profiles(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    # The host hands ``load_all`` the directory the registry owns; the stub only
    # has to stay empty so the message carries no available list.
    monkeypatch.setattr(AgentProfileRegistry, "load_all", lambda _self, _user_dir=None: 0)
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Missing",
        settings=settings,
        agent_registry=_make_agent_registry_many(),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )

    try:
        with pytest.raises(AgentProfileNotFoundError, match="Agent profile not found: Missing") as exc_info:
            await host.start()
    finally:
        await host.shutdown()

    error = exc_info.value
    assert str(error) == "'Agent profile not found: Missing'"
    assert isinstance(error.display_message, MessageRef)
    assert error.display_message.definition is session_host_module._AGENT_PROFILE_NOT_FOUND
    assert dict(error.display_message.args) == {"name": "Missing"}


@pytest.mark.asyncio
async def test_session_host_blank_session_id_starts_new_session(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    client = MockChatClient(responses=[MockResponse(text="new response")])
    _patch_runtime(monkeypatch, [client], [])
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        session_id="  ",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )

    try:
        result = await host.run_until_final("new prompt", timeout=45)
    finally:
        await host.shutdown()

    assert result.text == "new response"
    assert result.session_id


@pytest.mark.asyncio
async def test_session_host_hides_ask_user_from_noninteractive_model(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    client = MockChatClient(responses=[MockResponse(text="all done")])
    _patch_runtime(monkeypatch, [client], [ask_user, _make_tool()])
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )

    try:
        result = await host.run_until_final("do this in the background", timeout=45)
        agent = host.engine.current.loaded.agent
        assert agent is not None
        model_tools = agent.default_options["tools"]
    finally:
        await host.shutdown()

    assert result.text == "all done"
    assert [tool.name for tool in model_tools] == ["guarded_echo"]
    assert list(host.engine.current.manifest.tool_names) == ["guarded_echo"]


@pytest.mark.asyncio
async def test_session_host_hides_ask_user_from_delegated_agent(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    parent_client = MockChatClient(
        responses=[
            MockResponse(
                tool_calls=[
                    ("sub_agent", "sub-1", {"action": "start", "profile": "Explore", "prompt": "inspect the workspace"})
                ]
            ),
            MockResponse(tool_calls=[("sleep", "wait", {"seconds": 2})]),
            MockResponse(text="delegation complete"),
        ]
    )
    sub_agent_client = MockChatClient(responses=[MockResponse(text="inspection complete")])
    _patch_runtime(monkeypatch, [parent_client], [ask_user, _make_tool(), sleep])
    monkeypatch.setattr(
        sub_agent_module,
        "create_client",
        create_autospec(sub_agent_module.create_client, return_value=sub_agent_client),
    )
    settings, model_registry = _make_settings_and_models()
    parent_profile = _make_profile(approval_default="skip")
    parent_profile.sub_agents = SubAgentsConfig(agents=[SubAgentRef(profile="Explore")])
    sub_agent_profile = AgentProfile(
        name="Explore",
        sub_agent_only=True,
        instructions="Inspect the workspace without asking the user questions.",
        tools=ToolsConfig(builtins=[]),
        approval=ApprovalConfig(default="skip", overrides={}),
        compaction=CompactionConfig(enabled=False),
    )
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry_many(parent_profile, sub_agent_profile),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )

    try:
        result = await host.run_until_final("delegate this task", timeout=45)
        sub_agent_tools = host.engine.current.loaded.sub_agent_tools
        assert sub_agent_tools is not None
        delegated_agent = sub_agent_tools._agents["Explore"]
        delegated_model_tools = delegated_agent.default_options["tools"]
        delegated_request_tools = sub_agent_client.call_history[0][1]["tools"]
    finally:
        await host.shutdown()

    assert result.text == "delegation complete"
    assert [tool.name for tool in delegated_model_tools] == ["guarded_echo", "sleep"]
    delegated_request_tool_names = [tool.name for tool in delegated_request_tools]
    assert "guarded_echo" in delegated_request_tool_names
    assert "ask_user" not in delegated_request_tool_names


@pytest.mark.asyncio
@pytest.mark.parametrize("entry", ["run_until_final", "iter_turn_events"])
async def test_a_delegated_agents_tool_calls_reach_the_headless_stream(
    monkeypatch: pytest.MonkeyPatch, tmp_path, entry: str
) -> None:
    """Child activity is headless-visible (only its prose stays private), so its local tool calls carry the session.

    ``iter_turn_events`` is the ACP server's entry, which forwards them as ``chrys/sub_agent_tool_call_*``.
    """
    parent_client = MockChatClient(
        responses=[
            MockResponse(
                tool_calls=[
                    ("sub_agent", "sub-1", {"action": "start", "profile": "Explore", "prompt": "inspect the workspace"})
                ]
            ),
            MockResponse(tool_calls=[("sleep", "wait", {"seconds": 2})]),
            MockResponse(text="delegation complete"),
        ]
    )
    sub_agent_client = MockChatClient(
        responses=[
            MockResponse(tool_calls=[("guarded_echo", "child-1", {"message": "hi"})]),
            MockResponse(text="inspection complete"),
        ]
    )
    _patch_runtime(monkeypatch, [parent_client], [_make_tool(), sleep])
    monkeypatch.setattr(
        sub_agent_module,
        "create_client",
        create_autospec(sub_agent_module.create_client, return_value=sub_agent_client),
    )
    settings, model_registry = _make_settings_and_models()
    parent_profile = _make_profile(approval_default="skip")
    parent_profile.sub_agents = SubAgentsConfig(agents=[SubAgentRef(profile="Explore")])
    sub_agent_profile = AgentProfile(
        name="Explore",
        sub_agent_only=True,
        instructions="Inspect the workspace.",
        tools=ToolsConfig(builtins=[]),
        approval=ApprovalConfig(default="skip", overrides={}),
        compaction=CompactionConfig(enabled=False),
    )
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry_many(parent_profile, sub_agent_profile),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )

    try:
        if entry == "run_until_final":
            result = await host.run_until_final("delegate this task", timeout=45, keep_events=True)
            assert result.text == "delegation complete"
            events, session_id = result.events, result.session_id
        else:
            events = [event async for event in host.iter_turn_events("delegate this task")]
            session_id = host.session_id
    finally:
        await host.shutdown()

    child_calls = [
        event
        for event in events
        if isinstance(event, InvocationToolCallStart | InvocationToolCallResult) and event.origin.kind == "sub_agent"
    ]
    assert [type(event) for event in child_calls] == [InvocationToolCallStart, InvocationToolCallResult]
    assert {event.call_id for event in child_calls} == {child_calls[0].call_id}
    assert session_id
    assert all(event.session_id == session_id for event in child_calls)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "host_options",
    [
        # What ``icode run`` builds: the defaults, whose pause flag is on but has no one to ask.
        pytest.param({}, id="headless"),
        pytest.param(
            {"allow_user_interaction": True, "pause_failed_sub_agents": False}, id="interactive-without-pause"
        ),
    ],
)
async def test_session_host_ends_a_failed_delegation_instead_of_pausing_it(
    monkeypatch: pytest.MonkeyPatch, tmp_path, host_options: dict[str, bool]
) -> None:
    """A run with no card to pause on turns a child's failure into a single report.

    A headless run has none; neither has an interactive one whose frontend can't
    answer a paused child (an ACP client that didn't declare it), which would wait forever.
    """
    parent_client = MockChatClient(
        responses=[
            MockResponse(
                tool_calls=[
                    ("sub_agent", "sub-1", {"action": "start", "profile": "Explore", "prompt": "inspect the workspace"})
                ]
            ),
            MockResponse(tool_calls=[("sleep", "wait", {"seconds": 2})]),
            MockResponse(text="reported the failure"),
        ]
    )
    sub_agent_client = ErrorMockChatClient(outcomes=[FrameworkBoom("boom")])
    _patch_runtime(monkeypatch, [parent_client], [_make_tool(), sleep])
    _hand_out_sub_agent_client(monkeypatch, sub_agent_client)
    settings, model_registry = _make_settings_and_models()
    parent_profile = _make_profile(approval_default="skip")
    parent_profile.sub_agents = SubAgentsConfig(agents=[SubAgentRef(profile="Explore")])
    sub_agent_profile = AgentProfile(
        name="Explore",
        sub_agent_only=True,
        instructions="Inspect the workspace.",
        tools=ToolsConfig(builtins=[]),
        approval=ApprovalConfig(default="skip", overrides={}),
        compaction=CompactionConfig(enabled=False),
    )
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry_many(parent_profile, sub_agent_profile),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
        **host_options,
    )

    try:
        result = await host.run_until_final("delegate this task", timeout=45, keep_events=True)
    finally:
        await host.shutdown()

    assert result.text == "reported the failure"
    assert sub_agent_client.call_count == 1
    assert not any(isinstance(event, InvocationPaused) for event in result.events)
    (ended,) = [event for event in result.events if isinstance(event, InvocationSettled)]
    assert ended.status == "failed"
    assert "boom" not in ended.card_text
    (delegated,) = [
        event
        for event in result.events
        if isinstance(event, InvocationToolCallResult) and event.call_id == ended.parent_call_id
    ]
    assert delegated.metadata["sub_agent_invocation_id"] == ended.origin.invocation_id
    assert "boom" not in delegated.result


@pytest.mark.parametrize(
    ("question", "detail"),
    [
        ("Should I proceed?", "1. Should I proceed?"),
        ("   ", "The agent requested user input."),
        ("Line one?\nLine two?", "1. Line one?\nLine two?"),
    ],
    ids=["question-text", "empty-question-fallback", "multiline-question-preserved"],
)
def test_session_host_noninteractive_question_remains_an_error_fallback(
    monkeypatch: pytest.MonkeyPatch,
    question: str,
    detail: str,
) -> None:
    monkeypatch.setenv("CHRYS_LOCALE", "en")
    host = ChrysSessionHost(profile_name="Headless")

    outcome = host._resolve_run_outcome(
        final=None,
        error=None,
        question=QuestionToUser(session_id="session-1", questions=(AskUserQuestion(question=question),)),
    )

    assert isinstance(outcome, Errored)
    expected_message = f"Agent requested user input in headless mode: {detail}"
    assert (outcome.error.code, outcome.error.message, outcome.error.session_id) == (
        "headless_interaction_required",
        expected_message,
        "session-1",
    )
    reference = outcome.error.display_message
    assert reference is not None
    assert reference.definition.key == "session_host.headless_interaction_required"
    assert dict(reference.args) == {"detail": DisplayBlock(detail)}
    assert Localizer(host._settings.locale).render(reference) == expected_message


def test_session_host_noninteractive_error_lists_every_question() -> None:
    host = ChrysSessionHost(profile_name="Headless")
    questions = (AskUserQuestion("First?"), AskUserQuestion("Second?"), AskUserQuestion("Third?"))

    outcome = host._resolve_run_outcome(
        final=None,
        error=None,
        question=QuestionToUser(session_id="session-1", questions=questions),
    )

    assert isinstance(outcome, Errored)
    assert outcome.error.message == ("Agent requested user input in headless mode: 1. First? 2. Second? 3. Third?")


def test_session_host_missing_final_response_has_localizable_error() -> None:
    host = ChrysSessionHost(profile_name="Headless")
    host.engine.session.session_id = "session-1"

    outcome = host._resolve_run_outcome(final=None, error=None, question=None)

    assert isinstance(outcome, Errored)
    error = outcome.error
    assert (error.code, error.message, error.session_id) == (
        "no_final_response",
        "Agent run ended without a final response.",
        "session-1",
    )
    assert error.display_message is not None
    assert error.display_message.definition.key == "session_host.no_final_response"
    assert dict(error.display_message.args) == {}


@pytest.mark.asyncio
async def test_session_host_interactive_ask_user_completes_turn(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    client = MockChatClient(
        responses=[
            MockResponse(
                tool_calls=[
                    (
                        "ask_user",
                        "q1",
                        {
                            "questions": [
                                {"question": "Should I proceed?", "options": [{"label": "yes"}, {"label": "no"}]}
                            ]
                        },
                    )
                ]
            ),
            MockResponse(text="all done"),
        ]
    )
    _patch_runtime(monkeypatch, [client], [ask_user])
    settings, model_registry = _make_settings_and_models()
    bus = EventBus()

    async def _answer_question(event: QuestionToUser) -> None:
        await bus.publish(
            AskUserResponse(
                request_id=event.request_id,
                answers=(AskUserAnswer(values=("yes",)),),
                session_id=event.session_id,
            )
        )

    await bus.subscribe(QuestionToUser, _answer_question)
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        event_bus=bus,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
        allow_user_interaction=True,
    )

    try:
        result = await host.run_until_final("ask me something", timeout=45, keep_events=True)
    finally:
        await host.shutdown()

    assert result.text == "all done"
    assert any(isinstance(event, QuestionToUser) for event in result.events)
    outcome = host.last_turn_outcome
    assert type(outcome).__name__ == "EndTurn"


@pytest.mark.asyncio
async def test_session_host_timeout_interrupts_run(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    client = MockChatClient(responses=[MockResponse(text="too late", delay=1)])
    _patch_runtime(monkeypatch, [client], [])
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )

    try:
        with pytest.raises(TimeoutError):
            await host.run_until_final("slow prompt", timeout=0.05)
        assert not host.engine.is_running
    finally:
        await host.shutdown()


@pytest.mark.asyncio
async def test_session_host_iter_events_timeout_interrupts_run(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    client = MockChatClient(responses=[MockResponse(text="too late", delay=1)])
    _patch_runtime(monkeypatch, [client], [])
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )

    async def _consume_events() -> None:
        async for _event in host.iter_run_events("slow prompt"):
            pass

    try:
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(_consume_events(), timeout=0.05)
        await asyncio.sleep(0)
        assert not host.engine.is_running
        assert _pending_event_stream_tasks() == []
    finally:
        await host.shutdown()


@pytest.mark.asyncio
async def test_session_host_ignores_sessionless_run_events(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    client = MockChatClient(responses=[MockResponse(text="done")])
    _patch_runtime(monkeypatch, [client], [])
    settings, model_registry = _make_settings_and_models()
    bus = EventBus()

    async def _publish_sessionless_error(_event: UserMessage) -> None:
        await bus.publish(Error(code="global", message="global error"))

    await bus.subscribe(UserMessage, _publish_sessionless_error)
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        event_bus=bus,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )

    try:
        result = await host.run_until_final("prompt", timeout=45, keep_events=True)
    finally:
        await host.shutdown()

    assert result.text == "done"
    assert not any(isinstance(event, Error) and event.code == "global" for event in result.events)


@pytest.mark.asyncio
async def test_session_host_rejects_concurrent_turns(tmp_path) -> None:
    settings, model_registry = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    await host._run_lock.acquire()
    try:
        events = host.iter_run_events("overlap")
        with pytest.raises(RuntimeError, match="Concurrent turns are not supported"):
            await events.__anext__()
    finally:
        host._run_lock.release()
        await host.shutdown()


@pytest.mark.asyncio
async def test_session_host_retries_the_failed_turn_with_the_note_in_history(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    """``iter_retry_events`` resumes the failed turn and keeps the note inside it."""
    from chrys.sdk import Refused

    client = ErrorMockChatClient([FrameworkBoom("boom"), MockResponse(text="recovered")])
    _patch_runtime(monkeypatch, [client], [])
    settings, model_registry = _make_settings_and_models()
    store = JsonFileStateStore(tmp_path / "sessions")
    host = ChrysSessionHost(
        cwd=str(tmp_path),
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile(approval_default="skip")),
        model_registry=model_registry,
        state_store=store,
    )
    first: list[Event] = []
    retried: list[Event] = []

    async def _drain(target: list[Event], stream) -> None:
        async for event in stream:
            target.append(event)

    try:
        await host.start()
        await _drain(first, host.iter_turn_events("do it"))
        assert host.engine.can_retry

        (tmp_path / "shot.png").write_bytes(b"image")
        refused = await host.turns.retry("review @shot.png")
        assert isinstance(refused, Refused)
        assert refused.error.code == "image_attachment_retry_unsupported"
        assert refused.error.refused_input == "retry_note"
        assert host.engine.can_retry

        await _drain(retried, host.iter_retry_events("also check env vars"))
    finally:
        await host.shutdown()

    (opening,) = [event for event in first if isinstance(event, TurnStarted)]
    (resumed,) = [event for event in retried if isinstance(event, TurnStarted)]
    assert resumed.turn_id == opening.turn_id
    assert resumed.is_retry is True
    assert resumed.turn_number == opening.turn_number

    transcript = await store.load_session_transcript(host.session_id)
    assert transcript is not None
    # The note is guidance inside the retried turn, not a question of its own:
    # both user messages sit in one turn, whose id the retry kept.
    user_texts = [
        content["text"]
        for message in transcript.messages
        if message["role"] == "user"
        for content in message["contents"]
        if content["type"] == "text"
    ]
    assert [text.splitlines()[0] for text in user_texts] == ["do it", "also check env vars"]
    assert [record.turn_id for record in transcript.turns] == [opening.turn_id]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exit_kind",
    ["cancel", "observer_error", "complete", "observer_cancel", "observer_mode", "cancel_twice", "external_cancel"],
)
async def test_sdk_owns_one_result_and_drains_or_interrupts_a_backlogged_turn(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, exit_kind: str
) -> None:
    from chrys.foundation.events.types import UserInterrupt, Warning
    from chrys.sdk import Cancelled, EndTurn, RetryUnavailable

    client = MockChatClient(responses=[MockResponse(text="done"), MockResponse(text="again")])
    _patch_runtime(monkeypatch, [client], [])
    settings, models = _make_settings_and_models()
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile()),
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    entered = asyncio.Event()
    release = asyncio.Event()
    produced, received, interrupted = [], [], []
    interrupt_started, finish_interrupt = asyncio.Event(), asyncio.Event()
    mode_updates = []

    async def burst(_: UserMessage) -> None:
        for index in range(256):
            await host.event_bus.publish(Warning(session_id=host.session_id, message=str(index), code="probe"))
            produced.append(index)

    async def interrupt(event: UserInterrupt) -> None:
        interrupted.append(event.session_id)
        if exit_kind == "cancel_twice":
            interrupt_started.set()
            await finish_interrupt.wait()
        if exit_kind in ("observer_cancel", "external_cancel"):
            # A cancellation can publish while the stream has no free slots.
            for _ in range(66):
                await host.event_bus.publish(Warning(session_id=host.session_id, code="interrupted"))

    async def observe(event: Event) -> None:
        if isinstance(event, ApprovalModeUpdated):
            mode_updates.append(event)
        if isinstance(event, Warning) and event.code == "probe":
            received.append(int(event.message))
            entered.set()
            await release.wait()
            if exit_kind == "observer_cancel" and len(received) == 1:
                await host.turns.cancel()
            if exit_kind == "observer_mode" and len(received) == 1:
                await asyncio.gather(host.approval_modes.set_mode("manual"))
            if exit_kind == "observer_error":
                raise LookupError("consumer left")

    try:
        await host.start()
        with pytest.raises(RetryUnavailable):
            await host.turns.retry()
        await host.event_bus.subscribe(UserMessage, burst)
        await host.event_bus.subscribe(UserInterrupt, interrupt)
        task = asyncio.create_task(host.turns.prompt("first", on_event=observe))
        try:
            await entered.wait()
            assert 0 < len(produced) < 256
            with pytest.raises(RuntimeError, match="Concurrent turns"):
                await host.turns.prompt("overlap")
            if exit_kind == "external_cancel":
                # ACP releases a blocked permission wait only after the interrupt.
                await asyncio.wait_for(host.turns.cancel(), timeout=3)
            if exit_kind in ("cancel", "cancel_twice"):
                task.cancel()
            if exit_kind == "cancel_twice":
                await interrupt_started.wait()
                task.cancel()
                await asyncio.sleep(0)
                assert not task.done()
                finish_interrupt.set()
            release.set()
            if exit_kind in ("complete", "observer_mode"):
                assert await asyncio.wait_for(task, timeout=3) == EndTurn(final_text="done")
                assert len(mode_updates) == int(exit_kind == "observer_mode")
                assert received == produced == list(range(256))
                assert not interrupted
            elif exit_kind in ("observer_cancel", "external_cancel"):
                assert isinstance(await asyncio.wait_for(task, timeout=3), Cancelled)
                assert interrupted == [host.session_id]
                assert received == produced
            else:
                with pytest.raises(asyncio.CancelledError if exit_kind.startswith("cancel") else LookupError):
                    await task
                assert interrupted == [host.session_id]
        finally:
            finish_interrupt.set()
            release.set()
            await asyncio.gather(task, return_exceptions=True)
        await host.event_bus.unsubscribe(UserMessage, burst)
        assert not host.event_bus._streams
        assert not host.engine.is_running
        assert isinstance(await host.turns.prompt("next"), EndTurn)
    finally:
        await host.shutdown()


@pytest.mark.asyncio
async def test_shutdown_releases_a_backlogged_turn_before_its_view_closes(monkeypatch, tmp_path) -> None:
    from chrys.sdk import Cancelled
    from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for

    client = MockChatClient(responses=[MockResponse(text="x" * 600, chunk_size=1, chunk_delay=0)])
    _patch_runtime(monkeypatch, [client], [])
    settings, models = _make_settings_and_models()
    models.get("mock-profile").stream = True
    host = ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile()),
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    paused, release = asyncio.Event(), asyncio.Event()

    async def render(event: Event) -> None:
        if isinstance(event, TurnStarted):
            paused.set()
            await release.wait()

    await host.start()
    prompt = asyncio.create_task(host.turns.prompt("hello", on_event=render))
    try:
        await wait_for(
            lambda: prompt.done() or (paused.is_set() and host.event_bus._streams[0]._queue.full()),
            timeout=ENGINE_TURN_TIMEOUT,
            description="rendering paused with a full stream",
        )
        assert not prompt.done()
        close = asyncio.create_task(host.shutdown())
        try:
            await wait_for(close.done, description="shutdown without a consumer")
        finally:
            release.set()
            await close
        assert isinstance(await prompt, Cancelled)
        assert not host.engine.is_turn_lifecycle_active
    finally:
        release.set()
        await asyncio.gather(prompt, return_exceptions=True)
        await host.shutdown()


def _startup_host(monkeypatch, tmp_path) -> ChrysSessionHost:
    _patch_runtime(monkeypatch, [MockChatClient(responses=[MockResponse(text="done")])], [])
    settings, models = _make_settings_and_models()
    return ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry(_make_profile()),
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("event", [AgentLoadStarted, AgentLoadFinished])
@pytest.mark.parametrize("prompt", [False, True])
async def test_shutdown_from_inline_load_listener_unwinds_startup(monkeypatch, tmp_path, event, prompt) -> None:
    from chrys.sdk import Cancelled
    from tests.support.waiting import ENGINE_TURN_TIMEOUT

    host = _startup_host(monkeypatch, tmp_path)

    async def close(_event: Event) -> None:
        await host.shutdown()

    await host.event_bus.subscribe(event, close)
    try:
        async with asyncio.timeout(ENGINE_TURN_TIMEOUT):
            if prompt:
                assert isinstance(await host.turns.prompt("first"), Cancelled)
            else:
                with pytest.raises(asyncio.CancelledError):
                    await host.start()
        assert host.engine.current.loaded is None
        assert not host._started
    finally:
        await host.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("prewarm", [False, True])
async def test_sdk_cancel_during_startup_releases_the_turn(monkeypatch, tmp_path, prewarm) -> None:
    from chrys.sdk import Cancelled, EndTurn
    from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for

    host = _startup_host(monkeypatch, tmp_path)
    loading, release = asyncio.Event(), asyncio.Event()
    create = builder_module.create_client

    async def slow_create(*args, **kwargs):
        loading.set()
        await release.wait()
        return await create(*args, **kwargs)

    monkeypatch.setattr(builder_module, "create_client", slow_create)
    try:
        async with asyncio.timeout(ENGINE_TURN_TIMEOUT), asyncio.TaskGroup() as tasks:
            prompt = tasks.create_task(host.turns.prompt("first"))
            await loading.wait()
            if prewarm:
                warm = tasks.create_task(host.start())
                await wait_for(lambda: host._startup_waiters == 2, description="prewarm joined first load")
            await host.turns.cancel()
            await wait_for(prompt.done, description="cancelled prompt released before startup completes")
            assert isinstance(prompt.result(), Cancelled)
            if prewarm:
                assert not warm.done()
            release.set()
        assert await host.turns.prompt("next") == EndTurn(final_text="done")
    finally:
        release.set()
        await host.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["prewarm_first", "prompt_first", "during_cleanup", "close_during_cleanup"])
async def test_cancelling_first_startup_waiter_preserves_the_other(monkeypatch, tmp_path, case) -> None:
    from chrys.sdk import Cancelled, EndTurn
    from tests.support.waiting import ENGINE_TURN_TIMEOUT

    host = _startup_host(monkeypatch, tmp_path)
    prompt_first = case == "prompt_first"
    late = case in ("during_cleanup", "close_during_cleanup")
    loading, joined, draining, release = asyncio.Event(), asyncio.Event(), asyncio.Event(), asyncio.Event()
    create = builder_module.create_client
    start = host.start

    async def slow_create(*args, **kwargs):
        if not loading.is_set():
            loading.set()
            try:
                await release.wait()
            finally:
                draining.set()
                await release.wait()
        return await create(*args, **kwargs)

    async def join_startup() -> None:
        joined.set()
        await start()

    monkeypatch.setattr(builder_module, "create_client", slow_create)
    try:
        async with asyncio.timeout(ENGINE_TURN_TIMEOUT), asyncio.TaskGroup() as tasks:
            first = tasks.create_task(host.turns.prompt("first") if prompt_first else host.start())
            await loading.wait()
            if late:
                first.cancel()
                await draining.wait()
            monkeypatch.setattr(host, "start", join_startup)
            second = tasks.create_task(host.start() if prompt_first else host.turns.prompt("first"))
            await joined.wait()
            if case == "close_during_cleanup":
                tasks.create_task(host.shutdown())
            if late:
                release.set()
            else:
                first.cancel()
            with pytest.raises(asyncio.CancelledError):
                await first
            if not late:
                assert not second.done()
                release.set()
        if case == "close_during_cleanup":
            assert isinstance(second.result(), Cancelled)
            assert host.engine.current.loaded is None
            return
        assert second.result() == (None if prompt_first else EndTurn(final_text="done"))
        assert host.engine.current.loaded is not None
    finally:
        release.set()
        await host.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("entry", ["explicit", "streaming", "paused"])
async def test_shutdown_stops_first_load_before_releasing_the_engine(monkeypatch, tmp_path, entry) -> None:
    from chrys.sdk import Cancelled
    from tests.support.waiting import ENGINE_TURN_TIMEOUT

    host = _startup_host(monkeypatch, tmp_path)
    loading, rendering, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    stopped = asyncio.Event()
    create = builder_module.create_client

    async def slow_create(*args, **kwargs):
        loading.set()
        try:
            await release.wait()
            return await create(*args, **kwargs)
        finally:
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            stopped.set()

    async def render(event: Event) -> None:
        if isinstance(event, AgentLoadStarted):
            rendering.set()
            if entry == "paused":
                await release.wait()

    monkeypatch.setattr(builder_module, "create_client", slow_create)
    try:
        async with asyncio.timeout(ENGINE_TURN_TIMEOUT), asyncio.TaskGroup() as tasks:
            run = tasks.create_task(
                host.start() if entry == "explicit" else host.turns.prompt("first", on_event=render)
            )
            await loading.wait()
            if entry != "explicit":
                await rendering.wait()
            await host.shutdown()
            assert stopped.is_set()
            release.set()
        if entry == "explicit":
            assert run.cancelled()
        else:
            assert isinstance(run.result(), Cancelled)
        assert host.engine.current.loaded is None
        assert not host._started
    finally:
        release.set()
        await host.shutdown()

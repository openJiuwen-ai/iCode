# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for the shared MCP connection cache."""

from __future__ import annotations

import asyncio
import contextlib
import os
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, create_autospec, patch

import pytest

from chrys.foundation.config.settings import Settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import Warning as WarningEvent
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.platform import get_platform
from chrys.foundation.text.tokenizer import MixedLanguageTokenizer
from chrys.foundation.tool_kinds import get_tool_kind
from chrys.kernel import FunctionTool
from chrys.orchestration.invoker.resources import PreparedAgent
from chrys.orchestration.sub_agents import tools as tools_module
from chrys.orchestration.sub_agents.tools import SubAgentTools
from chrys.service.llm.mock import MockChatClient
from chrys.service.mcp._connection import (
    DEFAULT_CONNECT_TIMEOUT_SECONDS,
    _create_tool_with_timeout_floor,
)
from chrys.service.mcp.adapter import MCPAdapter
from chrys.service.mcp.cache import (
    MCPAcquisitionScope,
    MCPConnectionCache,
    MCPConnectionLease,
    mcp_config_cache_key,
    resolve_mcp_effective_config,
)
from chrys.service.mcp.errors import MCPConnectionError
from chrys.service.profiles.agents.schema import (
    AgentProfile,
    CompactionConfig,
    MCPServerConfig,
    SubAgentRef,
    ToolsConfig,
)
from chrys.service.profiles.models.schema import ModelProfile
from tests.support.async_tasks import running_task, wait_for_completion, wait_for_started
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for


async def _remote_tool(ctx, value: str = "") -> str:
    return value or "ok"


def _function_tool(name: str = "remote") -> FunctionTool:
    return FunctionTool(
        func=_remote_tool,
        name=name,
        description="Remote tool",
        input_model={
            "type": "object",
            "properties": {"value": {"type": "string"}},
        },
        additional_properties={
            "_mcp_remote_name": name,
            "_mcp_normalized_name": name,
        },
    )


class _FakeMCPTool:
    def __init__(
        self,
        name: str = "srv",
        *,
        functions: list[FunctionTool] | None = None,
        enter_error: Exception | None = None,
    ) -> None:
        self.name = name
        self.functions = functions if functions is not None else [_function_tool()]
        self.request_timeout = DEFAULT_CONNECT_TIMEOUT_SECONDS
        self.dropped_banner_lines: list[str] = []
        self.enter_error = enter_error
        self.enter_count = 0
        self.exit_count = 0

    async def __aenter__(self) -> _FakeMCPTool:
        self.enter_count += 1
        if self.enter_error is not None:
            raise self.enter_error
        return self

    async def __aexit__(self, *args: object) -> None:
        self.exit_count += 1


async def test_shared_cache_connects_once_and_returns_isolated_tool_clones(monkeypatch: pytest.MonkeyPatch) -> None:
    cache = MCPConnectionCache()
    adapter_a = MCPAdapter(cache=cache)
    adapter_b = MCPAdapter(cache=cache)
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    fake = _FakeMCPTool()

    with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake) as factory:
        monkeypatch.setenv("CHRYS_MODEL_PROFILE", "model-a")
        tools_a = await adapter_a.connect(config)
        monkeypatch.setenv("CHRYS_MODEL_PROFILE", "model-b")
        tools_b = await adapter_b.connect(config)

    assert factory.call_count == 1
    assert fake.enter_count == 1
    assert tools_a[0] is not tools_b[0]
    assert tools_a[0].name == tools_b[0].name == "remote"
    assert get_tool_kind(tools_a[0]) == get_tool_kind(tools_b[0]) == "mcp"
    assert tools_a[0].kind is None

    tools_b[0].description = "mutated"
    assert tools_a[0].description == "Remote tool"

    await adapter_a.disconnect_all()
    assert fake.exit_count == 0
    assert adapter_a.server_names == []
    assert adapter_b.server_names == ["srv"]

    await adapter_b.disconnect_all()
    assert fake.exit_count == 0

    await cache.close_all()
    assert fake.exit_count == 1


async def test_same_managed_child_binding_has_independent_invocation_leases() -> None:
    from chrys.foundation.tool_call_context import get_tool_context
    from chrys.service.plugins.runtime import credential_stamp
    from chrys.service.profiles.agents.schema import BoundMCPServer

    cache = MCPConnectionCache()
    template = MCPAdapter(cache=cache)
    left, right = template.for_invocation(), template.for_invocation()
    config = BoundMCPServer(
        name="srv",
        transport="http",
        url="https://example.org/mcp",
        binding="child-grant",
        optional=False,
        credentials={},
        authorization=credential_stamp(()),
        resolve_header_templates=False,
    )
    first, second = _FakeMCPTool(), _FakeMCPTool()
    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", side_effect=[first, second]) as factory:
            a, b = await asyncio.gather(left.connect_all([config]), right.connect_all([config]))
        assert factory.call_count == 2
        assert all((get_tool_context(t) or {}).get("plugin_binding") == "child-grant" for t in (*a, *b))
        await left.disconnect_all()
        assert first.exit_count + second.exit_count == 1
        assert right.server_names == ["srv"]
    finally:
        await left.disconnect_all()
        await right.disconnect_all()
        await cache.close_all()
    assert first.exit_count == second.exit_count == 1


async def test_shared_connection_applies_each_acquirers_result_cap() -> None:
    cache = MCPConnectionCache()
    adapter_a = MCPAdapter(cache=cache)
    adapter_b = MCPAdapter(cache=cache)
    config_a = MCPServerConfig(
        name="srv",
        transport="stdio",
        command="python",
        max_tool_result_tokens=100,
    )
    config_b = MCPServerConfig(
        name="srv",
        transport="stdio",
        command="python",
        max_tool_result_tokens=500,
    )
    fake = _FakeMCPTool()
    payload = "x" * 10_000

    with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake) as factory:
        tools_a = await adapter_a.connect(config_a)
        tools_b = await adapter_b.connect(config_b)

    result_a = await tools_a[0].func(None, value=payload)
    result_b = await tools_b[0].func(None, value=payload)
    tokenizer = MixedLanguageTokenizer()
    assert factory.call_count == 1
    assert tokenizer.count_tokens(result_a) <= 100
    assert tokenizer.count_tokens(result_b) <= 500
    assert len(result_b) > len(result_a)

    await adapter_a.disconnect_all()
    await adapter_b.disconnect_all()
    await cache.close_all()


async def test_shared_cache_adapters_disagree_on_instructions_exposure() -> None:
    """Adapters sharing one cached connection filter instructions independently.

    ``expose_instructions`` is deliberately excluded from the cache key, so two
    profiles that disagree on it still share a single live connection.
    """
    cache = MCPConnectionCache()
    adapter_a = MCPAdapter(cache=cache)
    adapter_b = MCPAdapter(cache=cache)
    exposed = MCPServerConfig(name="srv", transport="stdio", command="python")
    hidden = MCPServerConfig(name="srv", transport="stdio", command="python", expose_instructions=False)
    fake = _FakeMCPTool()
    fake._server_instructions = "Use the remote tool."

    with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake) as factory:
        await adapter_a.connect(exposed)
        await adapter_b.connect(hidden)

    assert mcp_config_cache_key(exposed) == mcp_config_cache_key(hidden)
    assert factory.call_count == 1
    assert fake.enter_count == 1

    assert adapter_a.get_server_instructions_map() == {"srv": "Use the remote tool."}
    assert adapter_b.get_server_instructions_map() == {}

    await adapter_a.disconnect_all()
    await adapter_b.disconnect_all()
    await cache.close_all()


async def test_private_adapter_disconnect_all_closes_its_private_cache() -> None:
    adapter = MCPAdapter()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    fake = _FakeMCPTool()

    with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake):
        await adapter.connect(config)

    await adapter.disconnect_all()

    assert fake.exit_count == 1
    assert adapter.server_names == []


async def test_clone_failure_does_not_leak_refcount() -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    fn = _function_tool()

    def fail_parameters() -> dict[str, object]:
        raise RuntimeError("schema broke")

    fn.parameters = fail_parameters
    fake = _FakeMCPTool(functions=[fn])

    with (
        patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake),
        pytest.raises(RuntimeError, match="schema broke"),
    ):
        await cache.acquire(config)

    entry = next(iter(cache._entries.values()))
    assert entry.refcount == 0
    await cache.close_all()
    assert fake.exit_count == 1


async def test_cancelled_cache_hit_during_prune_does_not_leak_refcount() -> None:
    cache = MCPConnectionCache()
    target_config = MCPServerConfig(name="target", transport="stdio", command="python")
    stale_config = MCPServerConfig(name="stale", transport="stdio", command="python")
    target_fake = _FakeMCPTool(name="target")
    stale_fake = _FakeMCPTool(name="stale")

    def factory(config: MCPServerConfig) -> _FakeMCPTool:
        return target_fake if config.name == "target" else stale_fake

    with patch("chrys.service.mcp._connection._create_mcp_tool", side_effect=factory):
        target_lease = await cache.acquire(target_config)
        await cache.release(target_lease)
        stale_lease = await cache.acquire(stale_config)
        await cache.release(stale_lease)

    target_key = target_lease.key
    stale_entry = cache._entries[stale_lease.key]
    stale_entry.last_used = datetime.now(UTC) - timedelta(seconds=600)
    entered_close = asyncio.Event()
    release_close = asyncio.Event()

    async def slow_close_tools(_tools: list[object]) -> None:
        entered_close.set()
        await release_close.wait()

    cache._close_tools = slow_close_tools  # type: ignore[method-assign]
    try:
        async with running_task(cache.acquire(target_config)) as task:
            try:
                await wait_for_started(entered_close, task, description="stale MCP connection closing")
                task.cancel()
                release_close.set()
                with pytest.raises(asyncio.CancelledError):
                    await task
            finally:
                release_close.set()

        assert cache._entries[target_key].refcount == 0
    finally:
        release_close.set()
        await cache.close_all()


async def test_cancelled_prune_still_closes_removed_tool() -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="stale", transport="stdio", command="python")
    close_started = asyncio.Event()
    close_continue = asyncio.Event()

    class _SlowExitMCPTool(_FakeMCPTool):
        async def __aexit__(self, *args: object) -> None:
            close_started.set()
            await close_continue.wait()
            await super().__aexit__(*args)

    fake = _SlowExitMCPTool()

    with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake):
        lease = await cache.acquire(config)
        await cache.release(lease)

    cache._entries[lease.key].last_used = datetime.now(UTC) - timedelta(seconds=600)
    async with running_task(cache.prune_idle()) as prune_task:
        try:
            await wait_for_started(close_started, prune_task, description="pruned MCP connection closing")
            prune_task.cancel()
            # Deliver another cancellation after the first reached the cleanup waiter.
            await asyncio.sleep(0)
            prune_task.cancel()
            close_continue.set()

            with pytest.raises(asyncio.CancelledError):
                await prune_task
        finally:
            close_continue.set()

    assert fake.exit_count == 1
    assert lease.key not in cache._entries


async def test_sub_agent_partial_register_cleanup_releases_mcp_adapter() -> None:
    cache = MCPConnectionCache()
    sub_agent_tools = SubAgentTools(mcp_cache=cache)
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    profile = AgentProfile(name="Explore", tools=ToolsConfig(mcp=[config]))
    fake = _FakeMCPTool()

    def fail_context(*args: object, **kwargs: object) -> None:
        # Registration returns only after rollback. Observe the acquired lease at the
        # fault boundary; cleanup after failed registration is now idempotent.
        entry = next(iter(cache._entries.values()))
        # The build scope pins the connection in addition to this adapter's lease.
        assert entry.refcount == 2
        raise RuntimeError("ctx failed")

    with (
        patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake),
        patch("chrys.orchestration.sub_agents.tools.create_client", return_value=MagicMock(aclose=AsyncMock())),
        patch("chrys.orchestration.invoker.runtime.ContextManager", side_effect=fail_context),
        pytest.raises(RuntimeError, match="ctx failed"),
    ):
        await sub_agent_tools.register(
            SubAgentRef(profile="Explore"),
            profile,
            MagicMock(),
            settings=Settings(),
            fallback_profile=ModelProfile(id="test-id", name="test"),
        )

    entry = next(iter(cache._entries.values()))
    assert entry.refcount == 0
    await sub_agent_tools.cleanup()
    assert entry.refcount == 0
    await cache.close_all()
    assert fake.exit_count == 1


def _sub_agent_profile(name: str, config: MCPServerConfig) -> AgentProfile:
    return AgentProfile(
        name=name,
        tools=ToolsConfig(builtins=[], mcp=[config]),
        compaction=CompactionConfig(enabled=False),
    )


class _GatedMCPTool(_FakeMCPTool):
    """A fake whose handshake holds until the test releases it, then succeeds or fails."""

    def __init__(self, entered: asyncio.Event, release: asyncio.Event, error: Exception | None = None) -> None:
        super().__init__()
        self._entered = entered
        self._release = release
        self._error = error

    async def __aenter__(self) -> _FakeMCPTool:
        self.enter_count += 1
        self._entered.set()
        await self._release.wait()
        if self._error is not None:
            raise self._error
        return self


class _CancelledHandshake(_GatedMCPTool):
    """Hold a cancelled handshake in transport cleanup until the test releases it."""

    def __init__(self) -> None:
        self.opening = asyncio.Event()
        self.closing = asyncio.Event()
        self.finish_close = asyncio.Event()
        super().__init__(self.opening, asyncio.Event())

    async def __aexit__(self, *args: object) -> None:
        self.closing.set()
        await self.finish_close.wait()
        await super().__aexit__(*args)


@pytest.mark.parametrize("reconnect", [False, True])
async def test_shutdown_stops_queued_connections_before_transport_creation(reconnect: bool) -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    original = _FakeMCPTool()
    try:
        if reconnect:
            with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=original):
                await cache.release(await cache.acquire(config))
            cache.begin_refresh()
        with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=_FakeMCPTool()) as factory:
            async with running_task(cache.acquire(config)) as request:
                # Queue the handshake behind this task, then start shutdown before it runs.
                await asyncio.sleep(0)
                assert not request.done()
                factory.assert_not_called()
                await cache.close_all()
                factory.assert_not_called()
                with pytest.raises(asyncio.CancelledError):
                    await request
        assert original.exit_count == int(reconnect)
    finally:
        await cache.close_all()


@pytest.mark.parametrize("mode", ["ordinary", "first", "reconnect"])
async def test_idle_pruning_waits_for_lease_handoff(mode: str) -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    opening, ready = asyncio.Event(), asyncio.Event()
    tool = _GatedMCPTool(opening, ready)
    try:
        old = None
        if mode == "reconnect":
            with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=_FakeMCPTool()):
                old = await cache.acquire(config)
        if mode != "ordinary":
            cache.begin_refresh()
        with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=tool):
            async with running_task(cache.acquire(config)) as first, running_task(cache.acquire(config)) as second:
                await wait_for_started(opening, first, description="shared handshake")
                # Publish the connection, then prune before either shielded waiter resumes.
                ready.set()
                await asyncio.sleep(0)
                assert not first.done() and not second.done()
                if old is not None:
                    assert await cache.commit_refresh() == ()
                assert next(iter(cache._entries.values())).mcp_tool is tool
                assert not first.done() and not second.done()
                await cache.prune_idle(max_idle_seconds=0)
                assert tool.exit_count == 0
                leases = await asyncio.gather(first, second)
                for lease in leases:
                    assert lease.mcp_tool is tool
                    await cache.release(lease)
                if mode == "first":
                    assert await cache.commit_refresh() == ()
                if old is not None:
                    await cache.release(old)
                await cache.prune_idle(max_idle_seconds=0)
                assert tool.exit_count == 1
    finally:
        ready.set()
        await cache.close_all()


async def test_cancel_after_publication_does_not_pin_an_idle_connection() -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    opening, ready = asyncio.Event(), asyncio.Event()
    tool = _GatedMCPTool(opening, ready)
    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=tool):
            async with running_task(cache.acquire(config)) as waiter:
                await wait_for_started(opening, waiter, description="handshake")
                ready.set()
                await asyncio.sleep(0)
                assert next(iter(cache._entries.values())).mcp_tool is tool
                assert not waiter.done()
            assert waiter.cancelled()
            await cache.prune_idle(max_idle_seconds=0)
            assert tool.exit_count == 1
    finally:
        ready.set()
        await cache.close_all()


async def test_scoped_consumer_clone_failure_is_reported_in_its_own_refresh() -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    bus = create_autospec(EventBus, instance=True)
    adapters = [MCPAdapter(cache=cache, bus=bus, session_id="s1") for _ in range(2)]
    fn = _function_tool()
    # The scope's pin succeeds. Each consumer then fails independently.
    fn.parameters = create_autospec(
        fn.parameters, side_effect=[fn.parameters(), RuntimeError("schema broke"), RuntimeError("schema broke")]
    )
    tool = _FakeMCPTool(functions=[fn])
    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=tool):
            cache.begin_refresh()
            async with cache.acquisition_scope() as scope:
                results = await asyncio.gather(*(a.connect_all([config], acquisition_scope=scope) for a in adapters))
                assert results == [[], []]
                errors = [a.failures["srv"] for a in adapters]
                assert errors[0] is not errors[1] and all(isinstance(e.cause, RuntimeError) for e in errors)
                bus.publish.assert_not_awaited()
            (report,) = await cache.commit_refresh()
            assert report.server_name == "srv" and not report.kept_existing
            assert all(cache.reported_by_refresh(error) for error in errors)
            await cache.prune_idle(max_idle_seconds=0)
            assert tool.exit_count == 1
    finally:
        for adapter in adapters:
            await adapter.disconnect_all()
        await cache.close_all()


@pytest.mark.parametrize("reconnect", [False, True])
async def test_failed_attempt_reports_even_after_its_waiter_is_cancelled(reconnect: bool) -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    opening, fail = asyncio.Event(), asyncio.Event()

    class Unhealthy(_FakeMCPTool):
        async def probe_session(self, *, timeout: float) -> str:
            return "no answer"

    original = Unhealthy()
    failing = _GatedMCPTool(opening, fail, ValueError("offline"))
    try:
        if reconnect:
            with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=original):
                await cache.release(await cache.acquire(config))
        cache.begin_refresh()
        with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=failing):
            async with running_task(cache.acquire(config)) as request:
                await wait_for_started(opening, request, description="refresh connection")
                round_ = cache._refresh
                assert round_ is not None
                (attempt,) = round_.attempts.values()
            assert request.cancelled()
            fail.set()
            with pytest.raises(MCPConnectionError):
                await wait_for_completion(attempt)
            (report,) = await cache.commit_refresh()
            assert report.server_name == "srv" and not report.kept_existing
            assert ("existing connection: no answer" in report.detail) is reconnect
            assert original.exit_count == int(reconnect)
            assert failing.exit_count == 1
    finally:
        fail.set()
        await cache.close_all()


@pytest.mark.parametrize("failure", ["pin", "consumer", "adapter", "validation"])
async def test_reusing_an_old_scope_cannot_change_a_later_refresh_report(failure: str) -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    first, fresh, replay = (MCPAdapter(cache=cache) for _ in range(3))
    fn = _function_tool()

    def fail_parameters() -> dict[str, object]:
        raise RuntimeError("schema broke")

    invalid = MCPServerConfig(name="srv", transport="stdio", command="")
    previous = invalid if failure == "validation" else config
    if failure == "pin":
        fn.parameters = fail_parameters
    tools = [_FakeMCPTool(functions=[fn]), _FakeMCPTool()]
    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", side_effect=tools) as factory:
            async with cache.acquisition_scope() as old:
                initial = await first.connect_all([previous], acquisition_scope=old)
                assert len(initial) == int(failure in {"consumer", "adapter"})
                cache.begin_refresh()
                assert len(await fresh.connect_all([config])) == 1
                if failure == "consumer":
                    fn.parameters = fail_parameters
                elif failure == "adapter":
                    # Lease succeeds, then the adapter clones the catalog with its own result cap.
                    fn.parameters = create_autospec(
                        fn.parameters, side_effect=[fn.parameters(), RuntimeError("catalog")]
                    )
                assert await replay.connect_all([previous], acquisition_scope=old) == []
                if failure in {"pin", "validation"}:
                    assert replay.failures["srv"] is first.failures["srv"]
                else:
                    assert isinstance(replay.failures["srv"].cause, RuntimeError)
                assert factory.call_count == (1 if failure == "validation" else 2)
                assert await cache.commit_refresh() == ()
    finally:
        for adapter in (first, fresh, replay):
            await adapter.disconnect_all()
        await cache.close_all()


@pytest.mark.parametrize("end", ["commit", "abort", "shutdown"])
@pytest.mark.parametrize(
    "error", [ValueError("bad catalog"), MCPConnectionError("srv", "stdio")], ids=["catalog", "connection"]
)
async def test_retirement_during_failed_handshake_drains_the_close(end: str, error: Exception) -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")

    class FailedHandshake(_CancelledHandshake):
        async def __aenter__(self) -> _FakeMCPTool:
            raise error

    tool = FailedHandshake()
    if end == "abort":
        cache.begin_refresh()
    with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=tool):
        async with running_task(cache.acquire(config)) as request:
            try:
                await wait_for_started(tool.closing, request, description="failed handshake closing")
                if end == "commit":
                    cache.begin_refresh()
                    await cache.commit_refresh()
                elif end == "abort":
                    await cache.abort_refresh()
                async with running_task(cache.close_all()) as shutdown:
                    try:
                        await wait_for(lambda: cache.closed or shutdown.done(), description="shutdown started")
                        assert not shutdown.done()
                    finally:
                        tool.finish_close.set()
                    await wait_for_completion(shutdown)
                    assert tool.exit_count == 1
                with pytest.raises(asyncio.CancelledError):
                    await request
            finally:
                tool.finish_close.set()
                await cache.close_all()


@pytest.mark.parametrize("scoped", [False, True])
@pytest.mark.parametrize("reconnect", [False, True])
async def test_delayed_failure_belongs_to_the_attempts_refresh(scoped: bool, reconnect: bool) -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    adapter = MCPAdapter(cache=cache)
    opening, fail = asyncio.Event(), asyncio.Event()

    class Unhealthy(_FakeMCPTool):
        async def probe_session(self, *, timeout: float) -> str:
            return "no answer"

    original, replacement = Unhealthy(), _FakeMCPTool()

    async def open_tool(effective):
        if not cache.refreshing:
            return original
        if not opening.is_set():
            opening.set()
            await fail.wait()
            raise MCPConnectionError(config.name, config.transport)
        return replacement

    try:
        with patch.object(cache, "_open_mcp_tool", open_tool):
            if reconnect:
                await cache.release(await cache.acquire(config))
            cache.begin_refresh()
            async with cache.acquisition_scope() as scope:
                batch = adapter.connect_all([config], acquisition_scope=scope if scoped else None)
                async with running_task(batch) as request:
                    await wait_for_started(opening, request, description="old round connecting")
                    # Complete the attempt, then switch rounds ahead of its shielded waiter.
                    round_ = cache._refresh
                    assert round_ is not None
                    (attempt,) = round_.attempts.values()
                    fail.set()
                    await asyncio.sleep(0)
                    assert attempt.done() and not attempt.cancelled()
                    assert not request.done()
                    await cache.abort_refresh()
                    cache.begin_refresh()
                    fresh = await cache.acquire(config)
                    assert fresh.mcp_tool is replacement
                    await cache.release(fresh)
                    assert await wait_for_completion(request) == []
                    assert isinstance(adapter.failures["srv"], MCPConnectionError)
                    assert await cache.commit_refresh() == ()
    finally:
        await adapter.disconnect_all()
        await cache.close_all()


@pytest.mark.parametrize("scoped", [False, True])
@pytest.mark.parametrize("boundary", ["begin", "commit", "abort"])
async def test_late_failure_uses_exactly_one_of_warning_or_refresh_report(scoped: bool, boundary: str) -> None:
    cache = MCPConnectionCache()
    bus = EventBus()
    adapter = MCPAdapter(cache=cache, bus=bus, session_id="s1")
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    warnings: list[str] = []
    opening, fail = asyncio.Event(), asyncio.Event()

    async def record(event: WarningEvent) -> None:
        warnings.append(event.code)

    async def open_tool(effective):
        if opening.is_set():
            return _FakeMCPTool()
        opening.set()
        await fail.wait()
        raise ValueError("offline")

    await bus.subscribe(WarningEvent, record)
    try:
        with patch.object(cache, "_open_mcp_tool", open_tool):
            if boundary != "begin":
                cache.begin_refresh()
            async with cache.acquisition_scope() as scope:
                batch = adapter.connect_all([config], acquisition_scope=scope if scoped else None)
                async with running_task(batch) as request:
                    await wait_for_started(opening, request, description="first handshake")
                    attempt = next(iter(cache._entries.values())).connect_task
                    assert attempt is not None
                    fail.set()
                    await asyncio.sleep(0)
                    assert attempt.done() and not request.done()
                    # Cross a refresh boundary before the adapter sees the failure.
                    if boundary == "commit":
                        reports = await cache.commit_refresh()
                        assert [report.server_name for report in reports] == ["srv"]
                    elif boundary == "abort":
                        await cache.abort_refresh()
                    else:
                        cache.begin_refresh()
                        await cache.release(await cache.acquire(config))
                    assert await wait_for_completion(request) == []
                    assert set(adapter.failures) == {"srv"}
                    if boundary == "begin":
                        assert await cache.commit_refresh() == ()
                    assert warnings == ([] if boundary == "commit" else ["mcp.connect_failed"])
    finally:
        fail.set()
        await adapter.disconnect_all()
        await cache.close_all()
        await bus.unsubscribe(WarningEvent, record)


@pytest.mark.parametrize("switch_round", [False, True])
@pytest.mark.parametrize("layer", ["cache", "adapter"])
async def test_tool_clone_failure_is_reported_only_in_its_own_round(switch_round: bool, layer: str) -> None:
    cache = MCPConnectionCache()
    bus = create_autospec(EventBus, instance=True)
    adapter = MCPAdapter(cache=cache, bus=bus)
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    failed = asyncio.Event()
    fn = _function_tool()

    schema = fn.parameters()
    lease_cloned = False

    def fail_parameters() -> dict[str, object]:
        nonlocal lease_cloned
        if layer == "adapter" and not lease_cloned:
            lease_cloned = True
            return schema
        failed.set()
        raise RuntimeError("schema broke")

    fn.parameters = fail_parameters
    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=_FakeMCPTool(functions=[fn])):
            cache.begin_refresh()
            async with running_task(adapter.connect_all([config])) as request:
                if switch_round:
                    # Resume before the adapter's waiter handles the clone error.
                    request.add_done_callback(lambda _: failed.set())
                    await failed.wait()
                    assert not request.done()
                    first = await cache.commit_refresh()
                    assert [r.server_name for r in first] == (["srv"] if layer == "cache" else [])
                    cache.begin_refresh()
                assert await wait_for_completion(request) == []
                assert isinstance(adapter.failures["srv"].cause, RuntimeError)
                reports = await cache.commit_refresh()
                assert [report.server_name for report in reports] == ([] if switch_round else ["srv"])
                # The adapter observes its own clone failure after the first report is sealed.
                assert bus.publish.await_count == int(switch_round and layer == "adapter")
    finally:
        await adapter.disconnect_all()
        await cache.close_all()


async def test_commit_allows_retry_while_cancelled_first_connection_is_closing() -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    old = _CancelledHandshake()
    new = _FakeMCPTool()
    cache.begin_refresh()
    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", side_effect=[old, new]):
            async with running_task(cache.acquire(config)) as waiter:
                await wait_for_started(old.opening, waiter, description="first refresh handshake")
            await cache.commit_refresh()
            await wait_for(old.closing.is_set, description="cancelled handshake closing")
            lease = await wait_for_completion(cache.acquire(config))
            assert lease.mcp_tool is new
            await cache.release(lease)
    finally:
        old.finish_close.set()
        await cache.close_all()
    assert old.exit_count == new.exit_count == 1


@pytest.mark.parametrize("abort", [False, True], ids=["retired-by-commit", "aborted"])
async def test_shutdown_drains_retired_handshake_without_cancelling_cleanup(abort: bool) -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    tool = _CancelledHandshake()
    if abort:
        cache.begin_refresh()
    with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=tool):
        async with running_task(cache.acquire(config)) as waiter:
            await wait_for_started(tool.opening, waiter, description="pending handshake")
        transport = next(iter(cache._entries.values())).connect_task
        assert transport is not None
        try:
            if abort:
                await cache.abort_refresh()
            else:
                # A reload no longer requests the server that the previous build started.
                cache.begin_refresh()
                await cache.commit_refresh()
            await wait_for_started(tool.closing, transport, description="retired handshake closing")
            async with running_task(cache.close_all()) as shutdown:
                try:
                    await wait_for(lambda: cache.closed or shutdown.done(), description="cache shutdown started")
                    assert not shutdown.done()
                    shutdown.cancel()
                    await asyncio.sleep(0)
                    assert not shutdown.done()
                finally:
                    tool.finish_close.set()
                with pytest.raises(asyncio.CancelledError):
                    await shutdown
            assert transport.done()
            assert tool.exit_count == 1
        finally:
            tool.finish_close.set()
            if not transport.done():
                transport.cancel()
            await asyncio.gather(transport, return_exceptions=True)
            await cache.close_all()


@pytest.mark.parametrize("removal", ["release", "abort", "prune"])
async def test_shutdown_waits_for_removed_tool_cleanup(removal: str) -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    closing = asyncio.Event()
    finish = asyncio.Event()

    class SlowClose(_FakeMCPTool):
        async def __aexit__(self, *args: object) -> None:
            closing.set()
            await finish.wait()
            await super().__aexit__(*args)

    tool = SlowClose()
    if removal == "abort":
        cache.begin_refresh()
    with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=tool):
        lease = await cache.acquire(config)
    if removal == "release":
        cache.begin_refresh()
        await cache.commit_refresh()
        remove = cache.release(lease)
    else:
        await cache.release(lease)
        remove = cache.abort_refresh() if removal == "abort" else cache.prune_idle(max_idle_seconds=0)

    # Queue removal between close_all() starting and its shared close task running.
    async with running_task(cache.close_all()) as shutdown, running_task(remove) as removing:
        try:
            await wait_for_started(closing, removing, description="transport closing")
            assert not shutdown.done()
        finally:
            finish.set()
        await wait_for_completion(shutdown)
        assert tool.exit_count == 1
        await removing
    await cache.close_all()
    assert tool.exit_count == 1


@pytest.mark.parametrize("scoped", [False, True])
async def test_retirement_is_per_server_for_an_independent_batch(scoped: bool) -> None:
    cache = MCPConnectionCache()
    adapter = MCPAdapter(cache=cache)
    live = MCPServerConfig(name="live", transport="stdio", command="python")
    pending = MCPServerConfig(name="pending", transport="stdio", command="python")
    healthy = _FakeMCPTool(name="live")
    opening = asyncio.Event()
    slow = _GatedMCPTool(opening, asyncio.Event())

    def factory(config: MCPServerConfig) -> _FakeMCPTool:
        return healthy if config.name == "live" else slow

    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", side_effect=factory):
            expected = await adapter.connect(live)
            async with cache.acquisition_scope() as scope:
                batch = adapter.connect_all([live, pending], acquisition_scope=scope if scoped else None)
                async with running_task(batch) as request:
                    await wait_for_started(opening, request, description="independent handshake")
                    cache.begin_refresh()
                    await cache.commit_refresh()
                    assert await wait_for_completion(request) == expected
                    assert set(adapter.failures) == {"pending"}
                    assert healthy.exit_count == 0
    finally:
        await adapter.disconnect_all()
        await cache.close_all()
    assert healthy.exit_count == slow.exit_count == 1


@pytest.mark.parametrize("scoped", [False, True])
@pytest.mark.parametrize("end", ["commit", "abort"])
async def test_ending_refresh_only_fails_the_reconnecting_server(end: str, scoped: bool) -> None:
    cache = MCPConnectionCache()
    adapter = MCPAdapter(cache=cache)
    live = MCPServerConfig(name="live", transport="stdio", command="python")
    pending = MCPServerConfig(name="pending", transport="stdio", command="python")
    healthy = _FakeMCPTool(name="live")
    original = _FakeMCPTool(name="pending")
    reconnect = _CancelledHandshake()
    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", side_effect=[healthy, original, reconnect]):
            expected = await adapter.connect(live)
            old = await cache.acquire(pending)
            cache.begin_refresh()
            async with cache.acquisition_scope() as scope:
                batch = adapter.connect_all([live, pending], acquisition_scope=scope if scoped else None)
                async with running_task(batch) as request:
                    await wait_for_started(reconnect.opening, request, description="refresh reconnect")
                    if end == "commit":
                        assert await cache.commit_refresh() == ()
                    else:
                        await cache.abort_refresh()
                    await wait_for_started(reconnect.closing, request, description="reconnect cleanup")
                    reconnect.finish_close.set()
                    assert await wait_for_completion(request) == expected
                    assert set(adapter.failures) == {"pending"}
                    assert isinstance(adapter.failures["pending"], MCPConnectionError)
            again = await cache.acquire(pending)
            assert again.mcp_tool is old.mcp_tool is original
            assert original.exit_count == healthy.exit_count == 0
            await cache.release(again)
            await cache.release(old)
    finally:
        reconnect.finish_close.set()
        await adapter.disconnect_all()
        await cache.close_all()
    assert healthy.exit_count == original.exit_count == reconnect.exit_count == 1


@pytest.mark.parametrize("end", ["commit", "abort"])
async def test_refresh_ends_after_reconnect_but_before_the_waiter_takes_a_lease(end: str) -> None:
    cache = MCPConnectionCache()
    adapter = MCPAdapter(cache=cache)
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    opening, ready = asyncio.Event(), asyncio.Event()
    original = _FakeMCPTool()
    candidate = _GatedMCPTool(opening, ready)
    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", side_effect=[original, candidate]):
            old = await cache.acquire(config)
            cache.begin_refresh()
            async with running_task(adapter.connect_all([config])) as request:
                await wait_for_started(opening, request, description="refresh reconnect")
                # Queue the handshake first, then end the round ahead of its shielded waiter.
                ready.set()
                finish = cache.abort_refresh() if end == "abort" else cache.commit_refresh()
                await wait_for_completion(finish)
                tools = await wait_for_completion(request)
                if end == "abort":
                    assert candidate.exit_count == 1
                    assert tools == []
                    assert set(adapter.failures) == {"srv"}
                else:
                    assert candidate.exit_count == 0
                    assert len(tools) == 1
                    assert not adapter.failures
            again = await cache.acquire(config)
            assert again.mcp_tool is (original if end == "abort" else candidate)
            await cache.release(again)
            await cache.release(old)
    finally:
        ready.set()
        await adapter.disconnect_all()
        await cache.close_all()
    assert original.exit_count == candidate.exit_count == 1


async def test_aborted_first_connection_cannot_report_failure_in_the_next_refresh() -> None:
    cache = MCPConnectionCache()
    adapter = MCPAdapter(cache=cache)
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    opening, ready = asyncio.Event(), asyncio.Event()
    first = _GatedMCPTool(opening, ready)
    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=first):
            cache.begin_refresh()
            async with running_task(adapter.connect_all([config])) as request:
                await wait_for_started(opening, request, description="first handshake")
                ready.set()
                async with running_task(cache.abort_refresh()) as abort:
                    # Run the ready handshake and abort before the shielded waiter resumes.
                    await asyncio.sleep(0)
                    assert not request.done()
                    cache.begin_refresh()
                    assert await wait_for_completion(request) == []
                    assert set(adapter.failures) == {"srv"}
                    assert await cache.commit_refresh() == ()
                    await abort
    finally:
        ready.set()
        await adapter.disconnect_all()
        await cache.close_all()
    assert first.exit_count == 1


async def test_refresh_retries_a_first_connection_after_idle_eviction() -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    first, replacement = _FakeMCPTool(), _FakeMCPTool()
    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", side_effect=[first, replacement]):
            cache.begin_refresh()
            await cache.release(await cache.acquire(config))
            await cache.prune_idle(max_idle_seconds=0)
            assert first.exit_count == 1
            again = await cache.acquire(config)
            assert again.mcp_tool is replacement
            await cache.release(again)
            assert await cache.commit_refresh() == ()
    finally:
        await cache.close_all()
    assert first.exit_count == replacement.exit_count == 1


async def test_cancelled_reconnect_does_not_report_failure_in_the_next_refresh() -> None:
    cache = MCPConnectionCache()
    adapter = MCPAdapter(cache=cache)
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    original, replacement = _FakeMCPTool(), _FakeMCPTool()
    reconnect = _CancelledHandshake()
    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", side_effect=[original, reconnect, replacement]):
            old = await cache.acquire(config)
            cache.begin_refresh()
            async with running_task(adapter.connect_all([config])) as request:
                await wait_for_started(reconnect.opening, request, description="first reconnect")
                await cache.abort_refresh()
                await wait_for_started(reconnect.closing, request, description="first reconnect cleanup")
                cache.begin_refresh()
                new = await cache.acquire(config)
                assert new.mcp_tool is replacement
                reconnect.finish_close.set()
                assert await wait_for_completion(request) == []
                assert set(adapter.failures) == {"srv"}
                assert await cache.commit_refresh() == ()
            await cache.release(old)
            await cache.release(new)
    finally:
        reconnect.finish_close.set()
        await adapter.disconnect_all()
        await cache.close_all()
    assert original.exit_count == reconnect.exit_count == replacement.exit_count == 1


@pytest.mark.parametrize("cancel", ["caller", "shutdown"])
async def test_reconnect_preserves_explicit_cancellation(cancel: str) -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    original = _FakeMCPTool()
    reconnect = _CancelledHandshake()
    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", side_effect=[original, reconnect]):
            old = await cache.acquire(config)
            cache.begin_refresh()
            async with running_task(cache.acquire(config)) as request:
                await wait_for_started(reconnect.opening, request, description="refresh reconnect")
                if cancel == "caller":
                    round_ = cache._refresh
                    assert round_ is not None
                    (attempt,) = round_.attempts.values()
                    await cache.abort_refresh()
                    await wait_for_started(reconnect.closing, request, description="reconnect cleanup")
                    # Finish the inner task first, then cancel its caller before
                    # the shield delivers the inner cancellation to that caller.
                    attempt.add_done_callback(lambda _: request.cancel())
                    reconnect.finish_close.set()
                else:
                    reconnect.finish_close.set()
                    await cache.close_all()
                with pytest.raises(asyncio.CancelledError):
                    await wait_for_completion(request)
            await cache.release(old)
    finally:
        reconnect.finish_close.set()
        await cache.close_all()
    assert original.exit_count == reconnect.exit_count == 1


async def test_retirement_preserves_caller_cancellation() -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    tool = _CancelledHandshake()
    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=tool):
            async with running_task(cache.acquire(config)) as request:
                await wait_for_started(tool.opening, request, description="independent handshake")
                cache.begin_refresh()
                await cache.commit_refresh()
                await wait_for_started(tool.closing, request, description="retired connection closing")
                request.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await request
    finally:
        tool.finish_close.set()
        await cache.close_all()
    assert tool.exit_count == 1


async def test_sub_agents_sharing_one_failing_server_connect_once(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Eight sub-agents on one broken MCP server cost one connect attempt, not eight waits.

    The count is the assertion: while the handshake is held open every sub-agent must be
    parked on the same in-flight connect, which only a concurrent registration reaches.
    """
    cache = MCPConnectionCache()
    sub_agent_tools = SubAgentTools(mcp_cache=cache, session_dir=tmp_path)
    monkeypatch.setattr(
        tools_module, "create_client", create_autospec(tools_module.create_client, return_value=MockChatClient())
    )
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    entries = [
        (SubAgentRef(profile=f"Explore{index}"), _sub_agent_profile(f"Explore{index}", config)) for index in range(8)
    ]

    entered = asyncio.Event()
    release = asyncio.Event()
    fake = _GatedMCPTool(entered, release, error=RuntimeError("boom"))
    arrived: list[str] = []
    all_arrived = asyncio.Event()
    acquire = cache.acquire

    async def _counting_acquire(
        config: MCPServerConfig,
        *,
        stdio_cwd: str | None = None,
        workspace_roots: tuple[str, ...] = (),
        acquisition_scope: MCPAcquisitionScope | None = None,
    ) -> MCPConnectionLease:
        arrived.append(config.name)
        if len(arrived) == len(entries):
            all_arrived.set()
        return await acquire(
            config, stdio_cwd=stdio_cwd, workspace_roots=workspace_roots, acquisition_scope=acquisition_scope
        )

    monkeypatch.setattr(cache, "acquire", _counting_acquire)

    with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake) as factory:
        batch = asyncio.create_task(
            sub_agent_tools.register_many(
                entries,
                SessionEnvironment(cwd=str(tmp_path), platform=get_platform()),
                settings=Settings(),
                fallback_profile=ModelProfile(id="test-id", name="test"),
            )
        )
        await wait_for(
            lambda: all_arrived.is_set() or batch.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="every sub-agent waiting on the one connect attempt",
        )
        release.set()
        await batch

    assert factory.call_count == 1
    assert fake.enter_count == 1
    # A failed server costs its tools, never the sub-agent: all eight still register.
    assert sub_agent_tools.tool_names() == [entry[1].name for entry in entries]
    await sub_agent_tools.cleanup()
    await cache.close_all()


async def test_sub_agents_sharing_one_failing_server_warn_once(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Concurrent sub-agents that share one failed attempt also share its one warning."""
    cache = MCPConnectionCache()
    bus = EventBus()
    warnings: list[WarningEvent] = []

    async def record_warning(event: WarningEvent) -> None:
        warnings.append(event)

    await bus.subscribe(WarningEvent, record_warning)
    sub_agent_tools = SubAgentTools(mcp_cache=cache, session_dir=tmp_path, event_bus=bus, session_id="s1")
    monkeypatch.setattr(
        tools_module, "create_client", create_autospec(tools_module.create_client, return_value=MockChatClient())
    )
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    entries = [
        (SubAgentRef(profile=f"Explore{index}"), _sub_agent_profile(f"Explore{index}", config)) for index in range(8)
    ]
    fake = _FakeMCPTool(enter_error=RuntimeError("boom"))

    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake) as factory:
            await sub_agent_tools.register_many(
                entries,
                SessionEnvironment(cwd=str(tmp_path), platform=get_platform()),
                settings=Settings(),
                fallback_profile=ModelProfile(id="test-id", name="test"),
            )
        assert factory.call_count == 1
        assert [(event.code, event.session_id) for event in warnings] == [("mcp.connect_failed", "s1")]
        assert sub_agent_tools.tool_names() == [entry[1].name for entry in entries]
    finally:
        await sub_agent_tools.cleanup()
        await cache.close_all()
        await bus.unsubscribe(WarningEvent, record_warning)


async def test_sub_agents_register_in_declared_order_over_one_connection(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Installing follows the declared order and one connection serves every consumer.

    This pins ordering and sharing, not concurrency: a serial registration would satisfy
    both too. ``test_sub_agents_sharing_one_failing_server_connect_once`` is the test a
    serial registration fails.
    """
    cache = MCPConnectionCache()
    sub_agent_tools = SubAgentTools(mcp_cache=cache, session_dir=tmp_path)
    monkeypatch.setattr(
        tools_module, "create_client", create_autospec(tools_module.create_client, return_value=MockChatClient())
    )
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    entries = [
        (SubAgentRef(profile=f"Explore{index}"), _sub_agent_profile(f"Explore{index}", config)) for index in range(4)
    ]
    fake = _FakeMCPTool()

    with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake) as factory:
        await sub_agent_tools.register_many(
            entries,
            SessionEnvironment(cwd=str(tmp_path), platform=get_platform()),
            settings=Settings(),
            fallback_profile=ModelProfile(id="test-id", name="test"),
        )

    assert factory.call_count == 1
    assert sub_agent_tools.tool_names() == [entry[1].name for entry in entries]
    entry = next(iter(cache._entries.values()))
    assert entry.refcount == 4
    await sub_agent_tools.cleanup()
    await cache.close_all()
    assert fake.exit_count == 1


async def test_a_failing_sub_agent_cancels_the_others_and_keeps_the_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """One failure ends the batch with that same exception, and installs none of the rest."""
    cache = MCPConnectionCache()
    sub_agent_tools = SubAgentTools(mcp_cache=cache, session_dir=tmp_path)
    monkeypatch.setattr(
        tools_module, "create_client", create_autospec(tools_module.create_client, return_value=MockChatClient())
    )
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    entries = [
        (SubAgentRef(profile=f"Explore{index}"), _sub_agent_profile(f"Explore{index}", config)) for index in range(3)
    ]

    entered = asyncio.Event()
    release = asyncio.Event()
    fake = _GatedMCPTool(entered, release)
    prepare = SubAgentTools._prepare

    async def _prepare(
        self: SubAgentTools,
        ref: SubAgentRef,
        profile: AgentProfile,
        runtime: SessionEnvironment,
        **kwargs: object,
    ) -> object:
        if profile.name == "Explore1":
            raise RuntimeError("registration failed")
        return await prepare(self, ref, profile, runtime, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(SubAgentTools, "_prepare", create_autospec(prepare, side_effect=_prepare))

    with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake):
        batch = asyncio.create_task(
            sub_agent_tools.register_many(
                entries,
                SessionEnvironment(cwd=str(tmp_path), platform=get_platform()),
                settings=Settings(),
                fallback_profile=ModelProfile(id="test-id", name="test"),
            )
        )
        await wait_for(
            lambda: entered.is_set() or batch.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="a sub-agent holding the connection while its sibling fails",
        )
        with pytest.raises(RuntimeError, match="registration failed"):
            await asyncio.wait_for(batch, timeout=ENGINE_TURN_TIMEOUT)

    assert sub_agent_tools.tool_names() == []
    await sub_agent_tools.cleanup()
    # Closing the cache cancels the handshake the cancelled registration left behind, so the
    # test never leaves it running past its own end.
    await cache.close_all()


async def test_a_prepared_sibling_is_rolled_back_when_another_sub_agent_fails(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A sibling that finished preparing before the failure opened real resources; nobody would close them."""
    cache = MCPConnectionCache()
    sub_agent_tools = SubAgentTools(mcp_cache=cache, session_dir=tmp_path)
    monkeypatch.setattr(
        tools_module, "create_client", create_autospec(tools_module.create_client, return_value=MockChatClient())
    )
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    entries = [
        (SubAgentRef(profile=f"Explore{index}"), _sub_agent_profile(f"Explore{index}", config)) for index in range(2)
    ]
    first_prepared = asyncio.Event()
    prepare = SubAgentTools._prepare

    async def _prepare(
        self: SubAgentTools,
        ref: SubAgentRef,
        profile: AgentProfile,
        runtime: SessionEnvironment,
        **kwargs: object,
    ) -> object:
        if profile.name == "Explore1":
            await first_prepared.wait()
            raise RuntimeError("registration failed")
        return await prepare(self, ref, profile, runtime, **kwargs)  # type: ignore[arg-type]

    async def _registered(ref: SubAgentRef) -> None:
        if ref.profile == "Explore0":
            first_prepared.set()

    monkeypatch.setattr(SubAgentTools, "_prepare", create_autospec(prepare, side_effect=_prepare))
    fake = _FakeMCPTool()

    with (
        patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake) as factory,
        pytest.raises(RuntimeError, match="registration failed"),
    ):
        await asyncio.wait_for(
            sub_agent_tools.register_many(
                entries,
                SessionEnvironment(cwd=str(tmp_path), platform=get_platform()),
                settings=Settings(),
                fallback_profile=ModelProfile(id="test-id", name="test"),
                on_registered=_registered,
            ),
            timeout=ENGINE_TURN_TIMEOUT,
        )

    assert sub_agent_tools.tool_names() == []
    assert factory.call_count == 1
    entry = next(iter(cache._entries.values()))
    assert entry.refcount == 0
    await sub_agent_tools.cleanup()
    assert entry.refcount == 0
    await cache.close_all()
    assert fake.exit_count == 1


async def test_cancelling_the_batch_mid_rollback_still_closes_every_prepared_sibling(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A cancel that lands while one prepared record is closing must not skip the next one."""
    cache = MCPConnectionCache()
    sub_agent_tools = SubAgentTools(mcp_cache=cache, session_dir=tmp_path)
    monkeypatch.setattr(
        tools_module, "create_client", create_autospec(tools_module.create_client, return_value=MockChatClient())
    )
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    entries = [
        (SubAgentRef(profile=f"Explore{index}"), _sub_agent_profile(f"Explore{index}", config)) for index in range(3)
    ]
    registered: set[str] = set()
    siblings_prepared = asyncio.Event()
    prepare = SubAgentTools._prepare

    async def _prepare(
        self: SubAgentTools,
        ref: SubAgentRef,
        profile: AgentProfile,
        runtime: SessionEnvironment,
        **kwargs: object,
    ) -> object:
        if profile.name == "Explore2":
            await siblings_prepared.wait()
            raise RuntimeError("registration failed")
        return await prepare(self, ref, profile, runtime, **kwargs)  # type: ignore[arg-type]

    async def _registered(ref: SubAgentRef) -> None:
        registered.add(ref.profile)
        if len(registered) == 2:
            siblings_prepared.set()

    rolling_back = asyncio.Event()
    release = asyncio.Event()
    rolled_back: list[object] = []
    rollback = tools_module.rollback_resources

    async def _held_rollback(owner: PreparedAgent) -> None:
        if not rolled_back:
            rolling_back.set()
            await release.wait()
        rolled_back.append(owner)
        await rollback(owner)

    monkeypatch.setattr(SubAgentTools, "_prepare", create_autospec(prepare, side_effect=_prepare))
    monkeypatch.setattr(tools_module, "rollback_resources", _held_rollback)
    fake = _FakeMCPTool()

    with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake):
        batch = asyncio.create_task(
            sub_agent_tools.register_many(
                entries,
                SessionEnvironment(cwd=str(tmp_path), platform=get_platform()),
                settings=Settings(),
                fallback_profile=ModelProfile(id="test-id", name="test"),
                on_registered=_registered,
            )
        )
        await wait_for(
            lambda: rolling_back.is_set() or batch.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="the first prepared sibling's rollback in progress",
        )
        assert not batch.done()
        batch.cancel()
        await asyncio.sleep(0)
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(batch, timeout=ENGINE_TURN_TIMEOUT)

    assert len(rolled_back) == 2
    assert sub_agent_tools.tool_names() == []
    entry = next(iter(cache._entries.values()))
    assert entry.refcount == 0
    await sub_agent_tools.cleanup()
    await cache.close_all()
    assert fake.exit_count == 1


async def test_a_sibling_cleanup_ending_in_cancellation_still_closes_the_rest(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """One record's cleanup raising ``CancelledError`` must not leave the next record open."""
    cache = MCPConnectionCache()
    sub_agent_tools = SubAgentTools(mcp_cache=cache, session_dir=tmp_path)
    monkeypatch.setattr(
        tools_module, "create_client", create_autospec(tools_module.create_client, return_value=MockChatClient())
    )
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    entries = [
        (SubAgentRef(profile=f"Explore{index}"), _sub_agent_profile(f"Explore{index}", config)) for index in range(3)
    ]
    registered: set[str] = set()
    siblings_prepared = asyncio.Event()
    prepare = SubAgentTools._prepare

    async def _prepare(
        self: SubAgentTools,
        ref: SubAgentRef,
        profile: AgentProfile,
        runtime: SessionEnvironment,
        **kwargs: object,
    ) -> object:
        if profile.name == "Explore2":
            await siblings_prepared.wait()
            raise RuntimeError("registration failed")
        return await prepare(self, ref, profile, runtime, **kwargs)  # type: ignore[arg-type]

    async def _registered(ref: SubAgentRef) -> None:
        registered.add(ref.profile)
        if len(registered) == 2:
            siblings_prepared.set()

    rolled_back: list[object] = []
    rollback = tools_module.rollback_resources

    async def _cancelling_rollback(owner: PreparedAgent) -> None:
        rolled_back.append(owner)
        await rollback(owner)
        if len(rolled_back) == 1:
            raise asyncio.CancelledError

    monkeypatch.setattr(SubAgentTools, "_prepare", create_autospec(prepare, side_effect=_prepare))
    monkeypatch.setattr(tools_module, "rollback_resources", _cancelling_rollback)
    fake = _FakeMCPTool()

    with (
        patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake),
        pytest.raises(asyncio.CancelledError),
    ):
        await sub_agent_tools.register_many(
            entries,
            SessionEnvironment(cwd=str(tmp_path), platform=get_platform()),
            settings=Settings(),
            fallback_profile=ModelProfile(id="test-id", name="test"),
            on_registered=_registered,
        )

    assert len(rolled_back) == 2
    assert sub_agent_tools.tool_names() == []
    entry = next(iter(cache._entries.values()))
    assert entry.refcount == 0
    await sub_agent_tools.cleanup()
    await cache.close_all()
    assert fake.exit_count == 1


async def test_a_failing_registered_callback_rolls_the_prepared_sub_agent_back(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A record whose progress callback fails is still prepared, so it must be closed too."""
    cache = MCPConnectionCache()
    sub_agent_tools = SubAgentTools(mcp_cache=cache, session_dir=tmp_path)
    monkeypatch.setattr(
        tools_module, "create_client", create_autospec(tools_module.create_client, return_value=MockChatClient())
    )
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    entries = [(SubAgentRef(profile="Explore0"), _sub_agent_profile("Explore0", config))]
    fake = _FakeMCPTool()

    async def _registered(ref: SubAgentRef) -> None:
        raise RuntimeError("progress failed")

    with (
        patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake),
        pytest.raises(RuntimeError, match="progress failed"),
    ):
        await asyncio.wait_for(
            sub_agent_tools.register_many(
                entries,
                SessionEnvironment(cwd=str(tmp_path), platform=get_platform()),
                settings=Settings(),
                fallback_profile=ModelProfile(id="test-id", name="test"),
                on_registered=_registered,
            ),
            timeout=ENGINE_TURN_TIMEOUT,
        )

    assert sub_agent_tools.tool_names() == []
    entry = next(iter(cache._entries.values()))
    assert entry.refcount == 0
    await sub_agent_tools.cleanup()
    await cache.close_all()
    assert fake.exit_count == 1


def test_effective_stdio_snapshot_is_used_for_tool_creation(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Resolved env and cwd overrides should not be re-read during tool creation."""
    monkeypatch.delenv("CHRYS_SECOND_PASS", raising=False)
    cwd = tmp_path / "workspace"
    cwd.mkdir()
    config = MCPServerConfig(name="srv", transport="stdio", command="python", env={"TOKEN": "{{CHRYS_SECOND_PASS}}"})

    tool = _create_tool_with_timeout_floor(
        config,
        DEFAULT_CONNECT_TIMEOUT_SECONDS,
        resolved_stdio_env={"TOKEN": "{{CHRYS_SECOND_PASS}}"},
        stdio_cwd=str(cwd),
    )

    assert tool.env == {"TOKEN": "{{CHRYS_SECOND_PASS}}"}
    with patch("chrys.service.mcp._stdio_transport.tolerant_stdio_client") as stdio_client:
        tool.get_mcp_client()
    args, kwargs = stdio_client.call_args
    assert args == ()
    assert kwargs["errlog"] is not None
    assert kwargs["inherit_env"] is False
    assert kwargs["server"].cwd == str(cwd)


def test_http_headers_can_bypass_env_template_resolution(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "secret-value")
    config = MCPServerConfig(
        name="srv",
        transport="http",
        url="https://example.test/mcp",
        headers={"Authorization": "Bearer {{OPENAI_API_KEY}}"},
        resolve_header_templates=False,
    )

    effective = resolve_mcp_effective_config(config)
    tool = _create_tool_with_timeout_floor(config, DEFAULT_CONNECT_TIMEOUT_SECONDS)

    assert effective.http_headers == {"Authorization": "Bearer {{OPENAI_API_KEY}}"}
    assert tool._static_headers == {"Authorization": "Bearer {{OPENAI_API_KEY}}"}


def _surrogateescaped_dir(tmp_path: Path, name: bytes) -> tuple[bytes, str]:
    if not get_platform().is_linux:
        pytest.skip("invalid-UTF-8 filesystem paths are Linux-specific")
    raw_path = os.path.join(os.fsencode(tmp_path), name)
    os.mkdir(raw_path)
    return raw_path, os.fsdecode(raw_path)


def test_stdio_cache_key_serializes_raw_getcwd_without_aliasing_literal_escape() -> None:
    raw_cwd = "/work/pro\udcffject"
    literal_escape_cwd = r"/work/pro\udcffject"
    config = MCPServerConfig(name="srv", transport="stdio", command="python")

    with patch("chrys.service.mcp.cache.os.getcwd", return_value=raw_cwd):
        effective = resolve_mcp_effective_config(config)

    assert effective.resolved_stdio_cwd == raw_cwd
    assert effective.key
    assert effective.key != mcp_config_cache_key(config, stdio_cwd=literal_escape_cwd)


def test_stdio_tool_creation_preserves_explicit_surrogateescaped_cwd(tmp_path: Path) -> None:
    raw_bytes, raw_cwd = _surrogateescaped_dir(tmp_path, b"mcp-explicit-\xfe")
    literal_escape_cwd = f"{raw_cwd[:-1]}\\udcfe"
    config = MCPServerConfig(name="srv", transport="stdio", command="python")

    effective = resolve_mcp_effective_config(config, stdio_cwd=raw_cwd)
    tool = _create_tool_with_timeout_floor(
        config,
        DEFAULT_CONNECT_TIMEOUT_SECONDS,
        resolved_stdio_env=effective.stdio_env,
        stdio_cwd=effective.resolved_stdio_cwd,
    )
    with patch("chrys.service.mcp._stdio_transport.tolerant_stdio_client") as stdio_client:
        tool.get_mcp_client()
    _args, kwargs = stdio_client.call_args

    assert effective.resolved_stdio_cwd == raw_cwd
    assert os.fsencode(effective.resolved_stdio_cwd) == raw_bytes
    assert os.path.isdir(effective.resolved_stdio_cwd)
    assert kwargs["server"].cwd == raw_cwd
    assert os.fsencode(kwargs["server"].cwd) == raw_bytes
    assert effective.key != mcp_config_cache_key(config, stdio_cwd=literal_escape_cwd)


async def test_failures_are_not_cached_and_next_acquire_retries() -> None:
    cache = MCPConnectionCache()
    adapter = MCPAdapter(cache=cache)
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    bad = _FakeMCPTool(enter_error=RuntimeError("boom"))
    good = _FakeMCPTool()

    with patch("chrys.service.mcp._connection._create_mcp_tool", side_effect=[bad, good]) as factory:
        with pytest.raises(MCPConnectionError):
            await adapter.connect(config)

        assert factory.call_count == 1
        assert "srv" in adapter.failures

        tools = await adapter.connect(config)

    assert factory.call_count == 2
    assert tools[0].name == "remote"
    assert adapter.failures == {}
    await adapter.disconnect_all()
    await cache.close_all()


async def test_acquire_after_close_all_raises() -> None:
    cache = MCPConnectionCache()
    await cache.close_all()

    with pytest.raises(RuntimeError, match="closed"):
        await cache.acquire(MCPServerConfig(name="srv", transport="stdio", command="python"))


async def test_cancelled_waiter_does_not_cancel_shared_connect_task() -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    entered = asyncio.Event()
    release_enter = asyncio.Event()

    class _SlowMCPTool(_FakeMCPTool):
        async def __aenter__(self) -> _SlowMCPTool:
            self.enter_count += 1
            entered.set()
            await release_enter.wait()
            return self

    fake = _SlowMCPTool()

    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake) as factory:
            async with running_task(cache.acquire(config)) as first:
                await wait_for_started(entered, first, description="shared MCP connection opening")
                async with running_task(cache.acquire(config)) as second:
                    first.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await first
                    release_enter.set()
                    lease = await wait_for_completion(second)

        assert factory.call_count == 1
        assert lease.functions[0].name == "remote"
        await cache.release(lease)
    finally:
        release_enter.set()
        await cache.close_all()
    assert fake.exit_count == 1


async def test_cwd_change_creates_distinct_cache_entry(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    first_dir = tmp_path / "first"
    second_dir = tmp_path / "second"
    first_dir.mkdir()
    second_dir.mkdir()
    calls = 0

    def counted_factory(_config: MCPServerConfig) -> _FakeMCPTool:
        nonlocal calls
        calls += 1
        return _FakeMCPTool(functions=[_function_tool(f"remote_{calls}")])

    with patch("chrys.service.mcp._connection._create_mcp_tool", side_effect=counted_factory):
        monkeypatch.chdir(first_dir)
        lease_a = await cache.acquire(config)
        await cache.release(lease_a)
        monkeypatch.chdir(second_dir)
        lease_b = await cache.acquire(config)

    assert calls == 2
    assert lease_a.key != lease_b.key
    await cache.release(lease_b)
    await cache.close_all()


async def test_explicit_stdio_cwd_controls_cache_key(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    first_dir = tmp_path / "first"
    second_dir = tmp_path / "second"
    process_dir = tmp_path / "process"
    first_dir.mkdir()
    second_dir.mkdir()
    process_dir.mkdir()
    calls = 0

    def counted_factory(_config: MCPServerConfig) -> _FakeMCPTool:
        nonlocal calls
        calls += 1
        return _FakeMCPTool(functions=[_function_tool(f"remote_{calls}")])

    with patch("chrys.service.mcp._connection._create_mcp_tool", side_effect=counted_factory):
        monkeypatch.chdir(process_dir)
        lease_a = await cache.acquire(config, stdio_cwd=str(first_dir))
        await cache.release(lease_a)
        monkeypatch.chdir(second_dir)
        lease_b = await cache.acquire(config, stdio_cwd=str(first_dir))
        await cache.release(lease_b)
        lease_c = await cache.acquire(config, stdio_cwd=str(second_dir))

    assert calls == 2
    assert lease_a.key == lease_b.key
    assert lease_c.key != lease_a.key
    await cache.release(lease_c)
    await cache.close_all()


def test_cache_key_tracks_inherited_stdio_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    monkeypatch.delenv("NO_PROXY", raising=False)
    monkeypatch.delenv("no_proxy", raising=False)
    monkeypatch.delenv("CHRYS_CACHE_TEST_ENV", raising=False)

    key_a = mcp_config_cache_key(config)
    monkeypatch.setenv("CHRYS_CACHE_TEST_ENV", "one")
    key_b = mcp_config_cache_key(config)
    monkeypatch.setenv("NO_PROXY", "localhost")
    key_c = mcp_config_cache_key(config)

    assert key_a != key_b
    assert key_c != key_b

    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "new-inherited-choice")
    assert mcp_config_cache_key(config) == key_c
    config.env = {"CHRYS_MODEL_PROFILE": "explicit-choice"}
    assert mcp_config_cache_key(config) != key_c


def test_cache_key_distinguishes_unspecified_empty_and_named_allowed_tools() -> None:
    common = {"name": "srv", "transport": "stdio", "command": "python"}
    key_all = mcp_config_cache_key(MCPServerConfig(**common))
    key_none = mcp_config_cache_key(MCPServerConfig(**common, allowed_tools=[]))
    key_named = mcp_config_cache_key(MCPServerConfig(**common, allowed_tools=["echo"]))

    assert len({key_all, key_none, key_named}) == 3


async def test_clone_preserves_out_of_band_tool_context() -> None:
    """additional_properties dict-copy does not carry attributes — the clone must re-apply them."""
    from chrys.foundation.tool_call_context import get_tool_context, set_tool_context
    from chrys.service.mcp.cache import clone_mcp_function_tool

    source = _function_tool()
    set_tool_context(source, {"server_name": "srv", "remote_name": "remote", "normalized_name": "remote"})

    clone = clone_mcp_function_tool(source)

    assert clone is not source
    assert get_tool_context(clone) == {"server_name": "srv", "remote_name": "remote", "normalized_name": "remote"}
    assert get_tool_context(clone) is not get_tool_context(source), "clones must not share the context mapping"

    bare_clone = clone_mcp_function_tool(_function_tool())
    assert get_tool_context(bare_clone) is None


async def test_shared_cache_clones_carry_static_context_per_consumer() -> None:
    from chrys.foundation.tool_call_context import get_tool_context, set_tool_context

    cache = MCPConnectionCache()
    adapter_a = MCPAdapter(cache=cache)
    adapter_b = MCPAdapter(cache=cache)
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    source = _function_tool()
    set_tool_context(source, {"server_name": "srv", "remote_name": "remote", "normalized_name": "remote"})
    fake = _FakeMCPTool(functions=[source])

    with patch("chrys.service.mcp._connection._create_mcp_tool", return_value=fake):
        tools_a = await adapter_a.connect(config)
        tools_b = await adapter_b.connect(config)

    try:
        expected = {"server_name": "srv", "remote_name": "remote", "normalized_name": "remote"}
        assert get_tool_context(tools_a[0]) == expected
        assert get_tool_context(tools_b[0]) == expected
        assert get_tool_context(tools_a[0]) is not get_tool_context(tools_b[0])
    finally:
        await adapter_a.disconnect_all()
        await adapter_b.disconnect_all()
        await cache.close_all()


async def test_connect_and_store_cancelled_waiting_on_lock_closes_tool_once() -> None:
    """Cancellation while awaiting self._lock after open must close MCPTool exactly once, not twice."""
    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="python")
    effective = resolve_mcp_effective_config(config)
    key = effective.key
    fake = _FakeMCPTool()
    opened = asyncio.Event()

    async def _fake_open(_effective: object) -> _FakeMCPTool:
        await fake.__aenter__()
        opened.set()
        return fake

    with patch.object(cache, "_open_marked_tool", side_effect=_fake_open):
        async with cache._lock:
            task = asyncio.create_task(cache._connect_and_store(key, effective))
            await opened.wait()
            # Yield once so task reaches `async with self._lock`.
            await asyncio.sleep(0)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

    assert fake.enter_count == 1
    assert fake.exit_count == 1

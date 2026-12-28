# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Local session startup and release shared by interactive and single-turn clients."""

from __future__ import annotations

from typing import TYPE_CHECKING

from chrys.foundation.models.session_surface import SessionSurface
from chrys.service.profiles.agents.registry import AgentProfileRegistry, is_managed_agent_selector
from chrys.service.profiles.models.registry import ModelProfileRegistry

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from pathlib import Path

    from chrys.foundation.config.settings_store import LoadedSettings
    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.models.workspace import Workspace
    from chrys.orchestration.engine.engine import AgentEngine
    from chrys.service.profiles.agents.schema import AgentProfile
    from chrys.service.state.store import StateStore
    from chrys.service.workspaces.registry import RegistrySnapshot


def load_local_profiles(root: Path | None, *, read_only: bool) -> tuple[AgentProfileRegistry, ModelProfileRegistry]:
    """Select profiles in the launch workspace before resolving the requested model."""
    from chrys.service.plugins.runtime import discover_profiles

    agents = AgentProfileRegistry()
    if read_only:
        agents.load_all_readonly()
    else:
        agents.load_all()
    models = ModelProfileRegistry()
    models.load_all()
    discover_profiles(root, agents, models)
    return agents, models


def build_interactive_engine(
    bus: EventBus,
    loaded: LoadedSettings,
    agents: AgentProfileRegistry,
    models: ModelProfileRegistry,
    store: StateStore,
    *,
    on_successful_turn: Callable[[], None],
    on_turn_started: Callable[[], None],
    surface: SessionSurface,
) -> AgentEngine:
    """The local interactive client follows configured approvals and answers tool requests."""
    from chrys.orchestration.engine.assembly import assemble_agent_engine

    return assemble_agent_engine(
        bus,
        loaded_settings=loaded,
        agent_registry=agents,
        model_registry=models,
        state_store=store,
        initial_approval_mode=None,
        allow_user_interaction=True,
        on_successful_turn=on_successful_turn,
        on_turn_started=on_turn_started,
        surface=surface,
        record_hook_runs=surface == SessionSurface.TUI,
    )


class LocalSession:
    """Own the lifetime of one engine. The caller owns UI choices and startup task cancellation."""

    def __init__(self, engine: AgentEngine) -> None:
        self._engine = engine

    async def start_new(
        self,
        profile: AgentProfile,
        *,
        workspace_id: str | None = None,
        workspace: Workspace | None = None,
        workspace_snapshot: RegistrySnapshot | None = None,
    ) -> None:
        if workspace_id is None and workspace is None and workspace_snapshot is None:
            await self._engine.start(profile)
        else:
            await self._engine.start(
                profile, workspace_id=workspace_id, workspace=workspace, workspace_snapshot=workspace_snapshot
            )

    async def prepare_restore(self, profile: AgentProfile | None = None, *, selector: str = "") -> None:
        # A launch plugin missing here can be present in the restored workspace.
        fallback: AgentProfile | str | None = profile
        if profile is None and is_managed_agent_selector(selector):
            fallback = selector
        await self._engine.prepare(fallback)

    async def reset_failed_restore(self, *, reload_settings: bool = True) -> None:
        await self._engine.reset_after_failed_startup_restore(reload_settings=reload_settings)

    def can_yield_session(self) -> bool:
        """A native session may hand off its claim only when all backend work is idle."""
        engine = self._engine
        tasks = engine.session.background_tasks
        return (
            engine.session_id is not None
            and engine.session.guard.owns(engine.session_id)
            and not engine.session.shutting_down
            and engine.session.pending_conversation_save is None
            and not engine.permits.agent_loading
            and not engine.side_questions_block_takeover
            and not engine.execution_busy()
            and engine.turns.turn_state.lease.workflow_start_refusal() is None
            and not (tasks and tasks.running)
        )

    async def close(self, *, after_turns: Callable[[], Awaitable[None]] | None = None) -> None:
        await self._engine.shutdown()
        # The final save may schedule a last title update.
        if after_turns is not None:
            await after_turns()

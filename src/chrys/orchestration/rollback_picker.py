# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Short-lived, session-bound reads for an interactive rollback."""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING

from chrys.service.mutations.rollback_entries import render_plan_entries

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from chrys.orchestration.engine.engine import AgentEngine
    from chrys.service.mutations.diff_entries import DiffFileEntry
    from chrys.service.mutations.types import RollbackPlan


@dataclass(frozen=True)
class RollbackReadState:
    """Read-only state needed to open the rollback modal."""

    available_turns: list[int]
    current_turn: int
    conversation_revision: int
    build_generation: int
    workspace_cwd: str
    turn_prompts: dict[int, str]
    load_preview: Callable[[int], Awaitable[tuple[list[DiffFileEntry], RollbackPlan | None]]] | None = None


class RollbackChanged(Exception):
    """The picker lost its session, conversation or installed workspace."""

    def __init__(self, *, runtime: bool = False) -> None:
        self.runtime = runtime


class RollbackPicker:
    """One gesture. Keep only its latest successful preview identity, never a live plan."""

    def __init__(self, engine: AgentEngine) -> None:
        self._engine = engine
        self.preview_id: str | None = None

    @property
    def current_turn_number(self) -> int:
        return self._engine.current_turn_number

    @property
    def conversation_revision(self) -> int:
        return self._engine.conversation_revision

    async def targets(self) -> list[int]:
        return await asyncio.to_thread(self._engine.available_rollback_turns)

    async def _project[T](self, session_id: str | None, generation: int, read: Callable[[], Awaitable[T]]) -> T:
        owner = await self._engine.begin_rollback_projection(session_id=session_id, session_generation=generation)
        if owner is None:
            raise RollbackChanged()

        async def run() -> T:
            try:
                return await read()
            finally:
                self._engine.finish_rollback_projection(owner)

        # A cancelled view can leave immediately. Its worker still owns the permit
        # until all snapshot reads have returned.
        task = asyncio.create_task(run())
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            task.add_done_callback(_observe_abandoned_read)
            raise

    async def open(
        self, session_id: str | None, generation: int, revision: int, check: Callable[[], None]
    ) -> RollbackReadState | None:
        engine = self._engine

        def check_version(turn: int, build: int, cwd: str) -> None:
            check()
            if engine.current_turn_number != turn or engine.conversation_revision != revision:
                raise RollbackChanged()
            if engine.build_generation != build or engine.workspace_primary_cwd != cwd:
                raise RollbackChanged(runtime=True)

        async def candidates() -> RollbackReadState | None:
            check()
            if engine.conversation_revision != revision:
                raise RollbackChanged()
            turn, build, cwd = engine.current_turn_number, engine.build_generation, engine.workspace_primary_cwd
            state = await asyncio.to_thread(self._state)
            check_version(turn, build, cwd)
            return state

        state = await self._project(session_id, generation, candidates)
        if state is None:
            return None

        async def load_preview(target: int) -> tuple[list[DiffFileEntry], RollbackPlan | None]:
            async def read() -> tuple[str, tuple[list[DiffFileEntry], RollbackPlan | None]]:
                check_version(state.current_turn, state.build_generation, state.workspace_cwd)
                tracker = engine.mutation_tracker
                if tracker is None or target not in state.available_turns:
                    raise RollbackChanged()
                preview, plan = await engine.rollback.project_files(target)
                result = await asyncio.to_thread(render_plan_entries, tracker, target, state.workspace_cwd, plan)
                check_version(state.current_turn, state.build_generation, state.workspace_cwd)
                return preview.preview_id, result

            self.preview_id = None
            # An abandoned read may drain, but it cannot confirm an unseen preview.
            self.preview_id, result = await self._project(session_id, generation, read)
            return result

        return replace(state, load_preview=load_preview)

    def _state(self) -> RollbackReadState | None:
        """Return rollback modal state, or ``None`` when rollback is unavailable."""
        tracker = self._engine.mutation_tracker
        available = self._engine.available_rollback_turns()
        if tracker is None or not available:
            return None
        return RollbackReadState(
            available_turns=available,
            current_turn=self._engine.current_turn_number,
            conversation_revision=self._engine.conversation_revision,
            build_generation=self._engine.build_generation,
            workspace_cwd=self._engine.workspace_primary_cwd,
            turn_prompts=self._engine.turn_prompt_previews(),
        )


def _observe_abandoned_read(task: asyncio.Task[object]) -> None:
    if not task.cancelled() and (error := task.exception()) is not None:
        logging.getLogger(__name__).debug("Abandoned rollback read failed", exc_info=error)

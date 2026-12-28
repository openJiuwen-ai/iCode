# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for the main-screen engine read model."""

from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace

from chrys.sdk import RollbackPicker


def test_engine_read_model_loads_rollback_state_off_event_loop() -> None:
    event_loop_thread = threading.get_ident()
    state_threads: list[int] = []

    def available_rollback_turns() -> list[int]:
        state_threads.append(threading.get_ident())
        return [1, 2]

    engine = SimpleNamespace(
        mutation_tracker=object(),
        mutation_coordinator=None,
        current_turn_number=3,
        conversation_revision=7,
        build_generation=11,
        workspace_primary_cwd="/repo/workspace",
        available_rollback_turns=available_rollback_turns,
        turn_prompt_previews=dict,
    )

    async def begin(**_):
        return "token"

    engine.begin_rollback_projection = begin
    engine.finish_rollback_projection = lambda owner: None
    state = asyncio.run(RollbackPicker(engine).open("session", 1, 7, lambda: None))

    assert state is not None
    assert len(state_threads) == 1
    assert state_threads[0] != event_loop_thread


def test_engine_read_model_returns_no_rollback_state_without_tracker() -> None:
    engine = SimpleNamespace(
        mutation_tracker=None,
        mutation_coordinator=None,
        current_turn_number=3,
        available_rollback_turns=lambda: [1, 2],
        turn_prompt_previews=lambda: {1: "first"},
    )

    assert RollbackPicker(engine)._state() is None


def test_engine_read_model_returns_no_rollback_state_without_available_turns() -> None:
    engine = SimpleNamespace(
        mutation_tracker=object(),
        mutation_coordinator=None,
        current_turn_number=3,
        available_rollback_turns=list,
        turn_prompt_previews=lambda: {1: "first"},
    )

    assert RollbackPicker(engine)._state() is None


def test_engine_read_model_builds_rollback_state() -> None:
    tracker = object()
    engine = SimpleNamespace(
        mutation_tracker=tracker,
        mutation_coordinator=None,
        current_turn_number=3,
        conversation_revision=7,
        build_generation=11,
        workspace_primary_cwd="/repo/workspace",
        available_rollback_turns=lambda: [1, 2],
        turn_prompt_previews=lambda: {1: "first", 2: "second"},
    )

    state = RollbackPicker(engine)._state()

    assert state is not None
    assert not hasattr(state, "tracker")
    assert state.available_turns == [1, 2]
    assert state.current_turn == 3
    assert state.conversation_revision == 7
    assert state.build_generation == 11
    assert state.workspace_cwd == "/repo/workspace"
    assert state.turn_prompts == {1: "first", 2: "second"}
    assert state.load_preview is None


def test_backend_peer_check_uses_the_workspace_for_scope_and_fallback() -> None:
    from chrys.service.mutations.rollback_preview import peer_check

    calls: list[tuple[object, ...]] = []

    class _Coordinator:
        def augment_rollback_plan(self, tracker, plan, *, scope_paths=None, fallback_root=None):
            calls.append(("augment", tracker, plan, scope_paths, fallback_root))
            return "augmented"

    tracker = object()
    augment = peer_check(tracker, _Coordinator())
    assert augment is not None
    assert augment("plan", "/ws") == "augmented"
    assert calls == [("augment", tracker, "plan", ["/ws"], "/ws")]

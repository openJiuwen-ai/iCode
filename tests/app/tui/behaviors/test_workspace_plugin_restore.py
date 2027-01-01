# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A replacement folder determines which plugin agent a restored TUI session can use."""

from __future__ import annotations

import asyncio

import pytest

from tests.app.tui.behaviors._workspace_startup import workspace_argv as workspace_argv
from tests.support.tui_app_harness import await_engine_startup
from tests.support.workspace_registry import default_workspace_registry as default_workspace_registry

TARGET_SESSION = "0f1e2d3c-4b5a-4968-8776-655443322110"


@pytest.mark.parametrize("enabled", [False, True], ids=["source-only", "both"])
def test_tui_restores_the_saved_plugin_agent_in_the_chosen_folder(
    registry, workspace_argv, monkeypatch, tmp_path, enabled
):
    import json

    from chrys.app.tui.screens.dialogs.confirm import ConfirmDialog, StartupSessionChoiceDialog
    from chrys.foundation.events.types import SessionRestore
    from chrys.kernel import Message
    from chrys.service.llm.mock import MockChatClient, MockResponse
    from chrys.service.plugins.runtime import read_catalog
    from tests.app.tui.behaviors.test_missing_working_dir_flows import _choose_folder, _top_screen
    from tests.orchestration import _session_host_helpers as helpers
    from tests.support.event_capture import capture_event_sequence
    from tests.support.rollback_spec import ask
    from tests.support.tui_helpers import click_when_settled
    from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for
    from tests.support.workspace_registry import install_workdir_agent, make_workdirs

    store, launch, _ = workspace_argv
    source, target = make_workdirs(tmp_path, "source", "target")
    folders = (source, target) if enabled else (source,)
    agent = install_workdir_agent(tmp_path / "package", *folders)
    saved_id = read_catalog(source).agents[agent].id
    if enabled:
        assert read_catalog(target).agents[agent].id == saved_id
    workspace = registry.create("Source", str(source))
    registry.set_session_workspace(TARGET_SESSION, workspace.id)
    asyncio.run(
        store.save_session(
            TARGET_SESSION,
            {"messages": [Message("user", ["saved history"]), Message("assistant", ["previous reply"])]},
            agent_profile=agent,
            agent_profile_id=saved_id,
            primary_cwd=str(source),
        )
    )
    checkpoint = store.session_dir(TARGET_SESSION) / "session.json"
    original = checkpoint.read_bytes(), registry.path.read_bytes()
    source.rename(tmp_path / "moved")
    client = MockChatClient(responses=[MockResponse(text="done")])
    helpers._patch_runtime(monkeypatch, [client], [])

    async def examine(app, pilot):
        dialog = await _top_screen(pilot, ConfirmDialog)
        async with capture_event_sequence(app._engine.event_bus, SessionRestore) as events:
            await _choose_folder(pilot, dialog, tmp_path, target)
            await wait_for(
                lambda: bool(events) and events[-1].result is not None,
                pilot=pilot,
                timeout=ENGINE_TURN_TIMEOUT,
                description="restore in replacement folder",
            )
            result = events[-1].result
            if not enabled:
                assert not result.committed
                assert result.error.code == "requested_agent_profile_unresolved"
                # The receipt precedes cleanup. Let startup finish before unmounting the screen.
                await _top_screen(pilot, StartupSessionChoiceDialog)
                assert not client.call_history
                assert (checkpoint.read_bytes(), registry.path.read_bytes()) == original
                await click_when_settled(pilot, "#confirm-yes")
            else:
                assert result.error is None, result.error.code
        await await_engine_startup(app, pilot)
        if not enabled:
            assert app._engine.session_id != TARGET_SESSION
            return
        assert app._engine.session_id == TARGET_SESSION
        assert registry.snapshot().workspace_id_for_session(TARGET_SESSION) is None
        await ask(app._engine, "continue")
        ((messages, options),) = client.call_history
        assert "Review local changes." in options["instructions"]
        assert any("saved history" in m.text for m in messages)
        assert any(f"Working directory: {json.dumps(str(target), ensure_ascii=False)}\n" in m.text for m in messages)

    launch(["-s", TARGET_SESSION], examine)

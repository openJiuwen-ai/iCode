# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""An editor session open re-checks the membership and directory it selected under the target lock."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from acp import RequestError

from chrys.foundation.util.lock import FileLock
from chrys.orchestration.session_host import HeadlessRunError
from tests.app.acp._workspace_fixtures import connected_acp as connected_acp
from tests.app.acp._workspace_fixtures import save_acp_chat as save_acp_chat
from tests.app.acp._workspace_fixtures import workspace_acp as workspace_acp
from tests.support.waiting import ENGINE_TURN_TIMEOUT
from tests.support.workspace_registry import default_workspace_registry as default_workspace_registry
from tests.support.workspace_registry import make_workdirs


async def test_cold_load_refuses_membership_changed_under_lock(
    registry, workspace_acp, save_acp_chat, connected_acp, tmp_path, monkeypatch
):
    from chrys.service.state.locks import ActiveSessionGuard
    from tests.support.workspace_registry import choose_before_restore_lock

    first, second = make_workdirs(tmp_path, "first", "second")
    a, b = registry.create("A", str(first)), registry.create("B", str(second))
    await save_acp_chat("target", first)
    registry.set_session_workspace("target", a.id)
    server, _ = connected_acp
    opened = await server.new_session(cwd=str(first))
    current = workspace_acp.get(opened.session_id)
    acquire = ActiveSessionGuard.acquire_for_restore

    def move_then_lock(guard, session_id, *, timeout=None):
        choose_before_restore_lock(workspace_acp.state_store, registry, session_id, b.id)
        return acquire(guard, session_id, timeout=timeout)

    with monkeypatch.context() as patch:
        patch.setattr(ActiveSessionGuard, "acquire_for_restore", move_then_lock)
        async with asyncio.timeout(ENGINE_TURN_TIMEOUT):
            with pytest.raises(RequestError) as failed:
                await server.load_session("target", cwd=str(first))
    assert isinstance(failed.value.__cause__, HeadlessRunError)
    assert failed.value.__cause__.event.code == "session_workspace_changed"
    assert "Open the session again." in failed.value.data["details"]
    assert workspace_acp.get(opened.session_id) is current
    assert registry.snapshot().workspace_id_for_session("target") == b.id
    await server.load_session("target", cwd=str(second))


@pytest.mark.parametrize("change", ["archive-cwd", "removed-primary", "removed-unspecified", "held-lock"])
async def test_cold_open_revalidates_selected_directory(
    save_acp_chat, connected_acp, workspace_acp, registry, tmp_path, monkeypatch, change
):
    from chrys.service.state.locks import SESSION_RESTORE_ACTIVE_LOCK_TIMEOUT_SECONDS, ActiveSessionGuard

    first, second = make_workdirs(tmp_path, "first", "second")
    await save_acp_chat("target", first)
    if change == "removed-primary":
        workspace = registry.create("Team", str(first))
        registry.set_session_workspace("target", workspace.id)
    acquire = ActiveSessionGuard.acquire_for_restore_async
    store = workspace_acp.state_store

    async def acquire_after_preflight(guard, session_id, *, timeout):
        if change == "held-lock":
            assert timeout == SESSION_RESTORE_ACTIVE_LOCK_TIMEOUT_SECONDS
            with FileLock(store.active_lock_path(session_id), timeout=0):
                return await acquire(guard, session_id, timeout=timeout)
        if change == "archive-cwd":
            with FileLock(store.active_lock_path(session_id), timeout=0):
                await save_acp_chat(session_id, second)
        else:
            first.rmdir()
        return await acquire(guard, session_id, timeout=timeout)

    monkeypatch.setattr(ActiveSessionGuard, "acquire_for_restore_async", acquire_after_preflight)
    server, _ = connected_acp
    with pytest.raises(RequestError) as failed:
        await server.load_session("target", cwd=str(first))
    cause = failed.value.__cause__
    assert isinstance(cause, HeadlessRunError)
    assert (
        cause.event.code
        == {
            "archive-cwd": "session_workspace_changed",
            "removed-primary": "session_cwd_missing",
            "removed-unspecified": "session_cwd_missing",
            "held-lock": "session_in_use",
        }[change]
    )
    if change == "archive-cwd":
        details = failed.value.data["details"]
        assert "saved working directory of this session changed" in details
        assert "workspace of this session changed" not in details
    if change.startswith("removed"):
        expected = "primary folder of workspace" if change == "removed-primary" else "Working directory of session"
        assert expected in cause.event.message


async def test_cold_open_accepts_a_case_alias_of_the_saved_directory(
    save_acp_chat, connected_acp, workspace_acp, tmp_path, monkeypatch
):
    from chrys.service.state.locks import ActiveSessionGuard

    saved = tmp_path / "saved"
    saved.mkdir()
    alias = tmp_path / "SAVED"
    if not alias.is_dir():
        pytest.skip("needs a case-insensitive file system")
    await save_acp_chat("target", saved)
    acquire = ActiveSessionGuard.acquire_for_restore_async
    store = workspace_acp.state_store

    async def save_under_alias(guard, session_id, *, timeout):
        with FileLock(store.active_lock_path(session_id), timeout=0):
            await save_acp_chat(session_id, alias)
        return await acquire(guard, session_id, timeout=timeout)

    monkeypatch.setattr(ActiveSessionGuard, "acquire_for_restore_async", save_under_alias)
    server, _ = connected_acp
    await server.load_session("target", cwd=str(saved))
    opened = workspace_acp.get("target")
    assert opened is not None and Path(opened.cwd).samefile(saved)

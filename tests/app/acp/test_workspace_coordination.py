# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ACP catalog, load and close coordination for workspace-backed sessions."""

from __future__ import annotations

import asyncio
import os
from threading import Event, current_thread
from unittest.mock import create_autospec

import pytest
from acp import RequestError, text_block

from chrys.app.acp import session_manager
from chrys.app.acp.session_manager import AcpSessionError
from chrys.foundation.util.session_ids import session_short_id
from chrys.orchestration.engine.loader import AgentLoader
from chrys.service.mutations import workspace_changes
from tests.app.acp._workspace_fixtures import connected_acp as connected_acp
from tests.app.acp._workspace_fixtures import save_acp_chat as save_acp_chat
from tests.app.acp._workspace_fixtures import workspace_acp as workspace_acp
from tests.support.async_tasks import running_task, wait_for_completion, wait_for_started
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for
from tests.support.workspace_engine import WorkspaceBoundary, before_await
from tests.support.workspace_registry import default_workspace_registry as default_workspace_registry
from tests.support.workspace_registry import make_workdirs


async def test_acp_close_leaves_a_stalled_change_notice_probe_off_the_shutdown_executor(
    registry, workspace_acp, connected_acp, tmp_path, monkeypatch
):
    primary, reference = make_workdirs(tmp_path, "primary", "reference")
    workspace = registry.create("Named", str(primary), [str(reference)])
    server, _client = connected_acp
    opened = await server.new_session(cwd=str(primary))
    engine = workspace_acp.get(opened.session_id).host.engine
    engine.settings_handle.override(workspace_change_notice=True)
    entered, release, finished = Event(), Event(), Event()
    resolve = workspace_changes._resolve_workspace_scope
    workers = []

    def held_scope(candidate):
        if candidate is None or candidate.id != workspace.id:
            return resolve(candidate)
        workers.append(current_thread())
        entered.set()
        try:
            if not release.wait(ENGINE_TURN_TIMEOUT):
                raise TimeoutError("workspace change notice probe was not released")
            return resolve(candidate)
        finally:
            finished.set()

    monkeypatch.setattr(workspace_changes, "_resolve_workspace_scope", held_scope)
    async with running_task(server.prompt([text_block("/workspace switch Named")], opened.session_id)) as pending:
        try:
            await wait_for(
                lambda: entered.is_set() or pending.done(),
                timeout=ENGINE_TURN_TIMEOUT,
                description="workspace change notice probe",
            )
            if pending.done():
                await pending
            assert entered.is_set()
            await wait_for_completion(server.cancel(opened.session_id))
            response = await wait_for_completion(pending)
            await wait_for_completion(server.close_session(opened.session_id))
            assert response.stop_reason == "cancelled"
            assert not finished.is_set()
            assert workers[0].daemon
        finally:
            release.set()
            if entered.is_set():
                await wait_for(finished.is_set, description="workspace notice probe released")


@pytest.mark.parametrize("operation", ["list", "list-disjoint", "cold-load", "active-load", "delete"])
async def test_acp_session_catalog_probes_do_not_block_unrelated_sessions(
    operation, registry, connected_acp, save_acp_chat, tmp_path, monkeypatch
):
    primary, reference, unrelated_cwd = make_workdirs(tmp_path, "primary", "reference", "unrelated")
    workspace = registry.create("Named", str(primary), [str(reference)])
    await save_acp_chat("saved", primary)
    registry.set_session_workspace("saved", workspace.id)
    server, _client = connected_acp
    unrelated = await server.new_session(cwd=str(unrelated_cwd))
    if operation == "active-load":
        await server.load_session("saved", cwd=str(primary))

    # An active load that names the installed roots verbatim needs no disk check; another spelling does.
    reference_spelling = os.path.join(str(reference), ".")
    path_to_hold = {"list": str(reference), "active-load": reference_spelling}.get(operation, str(primary))
    entered, release = Event(), Event()
    loop_thread = current_thread()
    resolve = session_manager.resolve_workspace_directory

    def delayed_resolve(path):
        if os.fspath(path) == path_to_hold and not entered.is_set():
            assert current_thread() is not loop_thread
            entered.set()
            if not release.wait(ENGINE_TURN_TIMEOUT):
                raise TimeoutError("directory probe was not released")
        return resolve(path)

    monkeypatch.setattr(session_manager, "resolve_workspace_directory", delayed_resolve)
    request = {
        "list": lambda: server.list_sessions(cwd=str(primary)),
        "list-disjoint": lambda: server.list_sessions(cwd=str(unrelated_cwd)),
        "cold-load": lambda: server.load_session("saved", cwd=str(primary)),
        "active-load": lambda: server.load_session(
            "saved", cwd=str(primary), additional_directories=[reference_spelling]
        ),
        "delete": lambda: server.delete_session("saved", cwd=str(primary)),
    }[operation]()
    async with running_task(request) as pending:
        try:
            await wait_for(
                lambda: entered.is_set() or pending.done(), description="ACP session catalog directory probe"
            )
            if pending.done():
                await pending
            assert entered.is_set()
            prompt = await wait_for_completion(server.prompt([text_block("/workspace")], unrelated.session_id))
            assert prompt.stop_reason == "end_turn"
            opened = await wait_for_completion(server.new_session(cwd=str(unrelated_cwd)))
            assert opened.session_id != unrelated.session_id
            assert not pending.done()
        finally:
            release.set()
        await wait_for_completion(pending)


async def test_acp_delete_claim_fences_a_concurrent_load(workspace_acp, save_acp_chat, connected_acp, tmp_path):
    await save_acp_chat("saved", tmp_path)
    server, _client = connected_acp
    canonical = await workspace_acp.begin_delete_session(cwd=str(tmp_path), session_id="saved")

    with pytest.raises(RequestError, match="ACP session is closing"):
        await server.load_session("saved", cwd=str(tmp_path))
    await workspace_acp.finish_delete_session(canonical)

    with pytest.raises(RequestError, match="Session not found"):
        await server.load_session("saved", cwd=str(tmp_path))


@pytest.mark.parametrize("phase", ["requested-cwd", "host-start"])
@pytest.mark.parametrize("short_selector", [False, True])
async def test_acp_close_orders_behind_same_id_cold_load(
    phase, short_selector, workspace_acp, save_acp_chat, connected_acp, tmp_path, monkeypatch
):
    primary, unrelated_cwd = make_workdirs(tmp_path, "primary", "unrelated")
    session_id = "12345678-abcd-4444-aaaa-112233445566"
    selector = session_short_id(session_id) if short_selector else session_id
    await save_acp_chat(session_id, primary)
    server, _client = connected_acp
    entered, release_probe = Event(), Event()
    release_start, close_started = asyncio.Event(), asyncio.Event()
    resolve_cwd = workspace_acp._resolve_requested_cwd
    start_host = workspace_acp._start_host

    def blocked_cwd(cwd):
        if cwd == str(primary):
            entered.set()
            if not release_probe.wait(ENGINE_TURN_TIMEOUT):
                raise TimeoutError("requested directory probe was not released")
        return resolve_cwd(cwd)

    async def blocked_start(host, warnings):
        if host._restore_session_id == session_id:
            entered.set()
            await release_start.wait()
        await start_host(host, warnings)

    async def close():
        await wait_for(entered.is_set, description="cold ACP load probe")
        close_started.set()
        return await server.close_session(session_id)

    if phase == "requested-cwd":
        monkeypatch.setattr(workspace_acp, "_resolve_requested_cwd", blocked_cwd)
    else:
        monkeypatch.setattr(workspace_acp, "_start_host", blocked_start)

    async with (
        running_task(server.load_session(selector, cwd=str(primary))) as loading,
        running_task(close()) as closing,
    ):
        try:
            await wait_for(close_started.is_set, description="Close requested while the session loads")
            unrelated = await wait_for_completion(server.new_session(cwd=str(unrelated_cwd)))
            assert unrelated.session_id != session_id
            assert not closing.done()
        finally:
            release_probe.set()
            release_start.set()
        await wait_for_completion(closing)
        try:
            await wait_for_completion(loading)
        except RequestError as error:
            assert "not active" in str(error)

    with pytest.raises(AcpSessionError, match="not active"):
        workspace_acp.get(session_id)


async def test_acp_concurrent_delete_does_not_report_success_when_the_claimant_fails(
    workspace_acp, save_acp_chat, connected_acp, tmp_path, monkeypatch
):
    await save_acp_chat("saved", tmp_path)
    store = workspace_acp.state_store
    server, _client = connected_acp
    boundary = WorkspaceBoundary()

    async def fail_delete(_session_id):
        raise OSError("archive write failed")

    with monkeypatch.context() as patch:
        before_await(patch, server, "_interrupt_and_cancel_pending_waits", boundary.wait)
        patch.setattr(store, "delete_session", fail_delete)
        async with running_task(server.delete_session("saved", cwd=str(tmp_path))) as first:
            try:
                await wait_for_started(boundary.entered, first, description="first ACP archive deletion claim")
                with pytest.raises(RequestError, match="already being deleted"):
                    await server.delete_session("saved", cwd=str(tmp_path))
            finally:
                boundary.open()
            with pytest.raises(RequestError, match="archive write failed"):
                await wait_for_completion(first)

    assert await store.load_session("saved") is not None
    await server.delete_session("saved", cwd=str(tmp_path))
    assert await store.load_session("saved") is None


async def test_acp_switch_records_use_without_waiting_on_the_installed_primary(
    registry, workspace_acp, connected_acp, tmp_path, monkeypatch
):
    (primary,) = make_workdirs(tmp_path, "primary")
    workspace = registry.create("Target", str(primary))
    server, _client = connected_acp
    opened = await server.new_session(cwd=str(primary))
    session = workspace_acp.get(opened.session_id)
    entered, release = Event(), Event()
    isdir = os.path.isdir

    def delayed_isdir(path):
        if (
            path == workspace.primary_cwd
            and current_thread().name == "icode-workspace-folders"
            and session.host.engine.session.workspace_id == workspace.id
        ):
            entered.set()
            if not release.wait(ENGINE_TURN_TIMEOUT):
                raise TimeoutError("post-install directory probe was not released")
        return isdir(path)

    monkeypatch.setattr(os.path, "isdir", delayed_isdir)
    request = server.prompt([text_block("/workspace switch Target")], opened.session_id)
    async with running_task(request) as operation:
        try:
            await wait_for(lambda: operation.done() or entered.is_set(), description="ACP workspace switch")
            assert not entered.is_set()
            await operation
        finally:
            release.set()

    assert session.host.engine.session.workspace_id == workspace.id
    assert registry.snapshot().last_used_at[workspace.id]
    await server.close_session(opened.session_id)


async def test_acp_restore_records_use_without_probing_the_installed_primary(
    registry, save_acp_chat, connected_acp, tmp_path, monkeypatch
):
    workspace = registry.create("Named", str(tmp_path))
    await save_acp_chat("saved", tmp_path)
    registry.set_session_workspace("saved", workspace.id)
    installed = Event()
    finish_load = AgentLoader.finish_load
    isdir = os.path.isdir

    async def mark_install(loader, *args, **kwargs):
        if kwargs["operation"] == "restore":
            installed.set()
        await finish_load(loader, *args, **kwargs)

    def check_isdir(path):
        if path == workspace.primary_cwd and current_thread().name == "icode-workspace-folders":
            assert not installed.is_set(), "restoring probed the named primary after installation"
        return isdir(path)

    monkeypatch.setattr(AgentLoader, "finish_load", create_autospec(finish_load, side_effect=mark_install))
    monkeypatch.setattr(os.path, "isdir", check_isdir)
    server, _client = connected_acp
    await server.load_session("saved", cwd=str(tmp_path))
    assert installed.is_set()
    assert registry.snapshot().last_used_at[workspace.id]

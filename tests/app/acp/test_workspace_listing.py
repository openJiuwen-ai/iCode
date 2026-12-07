# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""An editor session list reports the folders a listed session can open with."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from acp import text_block

from tests.app.acp._workspace_fixtures import connected_acp as connected_acp
from tests.app.acp._workspace_fixtures import save_acp_chat as save_acp_chat
from tests.app.acp._workspace_fixtures import workspace_acp as workspace_acp
from tests.support.symlinks import symlink_or_skip
from tests.support.workspace_registry import default_workspace_registry as default_workspace_registry
from tests.support.workspace_registry import make_workdirs, retarget_workdir_alias


@pytest.mark.parametrize("present", [False, True])
async def test_listed_reference_roots_load_closed_and_active_sessions(
    registry, connected_acp, save_acp_chat, tmp_path, present
):
    primary, reference = make_workdirs(tmp_path, "primary", "reference")
    workspace = registry.create("Team", str(primary), [str(reference)])
    await save_acp_chat("target", primary)
    registry.set_session_workspace("target", workspace.id)
    if not present:
        reference.rmdir()
    server, _ = connected_acp
    (row,) = (await server.list_sessions(cwd=str(primary))).sessions
    expected = [str(reference)] if present else []
    assert (row.additional_directories or []) == expected
    await server.load_session(row.session_id, cwd=row.cwd, additional_directories=row.additional_directories)
    if present:
        reference.rmdir()
    (active,) = (await server.list_sessions(cwd=str(primary))).sessions
    assert (active.additional_directories or []) == expected
    await server.load_session(active.session_id, cwd=active.cwd, additional_directories=active.additional_directories)
    await server.close_session(row.session_id)
    (closed,) = (await server.list_sessions(cwd=str(primary))).sessions
    assert not closed.additional_directories


async def test_reference_link_retargeted_to_the_primary_is_listed_the_same_before_and_after_load(
    registry, connected_acp, save_acp_chat, tmp_path
):
    primary, other = make_workdirs(tmp_path, "primary", "other")
    alias = tmp_path / "PRIMARY"
    if not alias.exists():
        pytest.skip("needs a case-insensitive file system")
    link = tmp_path / "link"
    symlink_or_skip(link, other, target_is_directory=True)
    workspace = registry.create("Team", str(primary), [str(link)])
    await save_acp_chat("target", primary)
    registry.set_session_workspace("target", workspace.id)
    retarget_workdir_alias(link, alias)
    server, _ = connected_acp
    (closed,) = (await server.list_sessions(cwd=str(primary))).sessions
    assert not closed.additional_directories
    await server.load_session(closed.session_id, cwd=closed.cwd)
    (active,) = (await server.list_sessions(cwd=str(primary))).sessions
    assert not active.additional_directories


@pytest.mark.parametrize("through_link", [False, True], ids=["folder", "link"])
@pytest.mark.parametrize("named", [True, False], ids=["workspace", "unspecified"])
async def test_a_listed_offline_reference_reopens_after_close_without_it(
    named, through_link, registry, connected_acp, save_acp_chat, workspace_acp, tmp_path
):
    from chrys.service.tools.builtins.shell import ShellTools

    primary, target = make_workdirs(tmp_path, "primary", "target")
    reference = tmp_path / "reference"
    if through_link:
        # Unmounting a share leaves the link in place with nothing behind it.
        symlink_or_skip(reference, target, target_is_directory=True)
    else:
        reference = target
    if named:
        workspace = registry.create("Team", str(primary), [str(reference)])
        await save_acp_chat("target", primary)
        registry.set_session_workspace("target", workspace.id)
    else:
        await save_acp_chat("target", primary, workdirs=[reference])
    server, client = connected_acp
    await server.load_session("target", cwd=str(primary))
    target.rmdir()
    (active,) = (await server.list_sessions(cwd=str(primary))).sessions
    reference = Path(active.additional_directories[0])
    await server.close_session("target")
    client.ext_notifications.clear()

    await server.load_session("target", cwd=active.cwd, additional_directories=active.additional_directories)

    runtime = workspace_acp.get("target").host.engine.current.require_loaded().runtime
    output = await ShellTools(runtime).list_workspace_dirs()
    notices = [
        payload
        for method, payload in client.ext_notifications
        if method == "chrys/warning" and str(reference) in payload["message"]
    ]
    encoded_reference = json.dumps(str(reference), ensure_ascii=False)
    if named:
        # A workspace open skips a missing reference folder and says so.
        assert [notice["sessionId"] for notice in notices] == ["target"]
        assert f"{encoded_reference} UNAVAILABLE" in output
    else:
        # An Unspecified session keeps its own folder list, as when the load names no folders.
        assert not notices
        assert f"{encoded_reference} MISSING" in output


async def test_active_unspecified_list_keeps_offline_reference(connected_acp, save_acp_chat, workspace_acp, tmp_path):
    from chrys.service.tools.builtins.shell import ShellTools

    primary, reference = make_workdirs(tmp_path, "primary", "reference")
    await save_acp_chat("target", primary, workdirs=[reference])
    server, _ = connected_acp
    await server.load_session("target", cwd=str(primary))
    reference.rmdir()
    (row,) = (await server.list_sessions(cwd=str(primary))).sessions
    assert row.additional_directories == [str(reference)]
    await server.load_session("target", cwd=row.cwd)
    runtime = workspace_acp.get("target").host.engine.current.require_loaded().runtime
    output = await ShellTools(runtime).list_workspace_dirs()
    encoded_reference = json.dumps(str(reference), ensure_ascii=False)
    assert f"{encoded_reference} MISSING" in output
    await server.close_session("target")
    (closed,) = (await server.list_sessions(cwd=str(primary))).sessions
    assert closed.additional_directories == [str(reference)]


async def test_workspace_list_shows_deleted_installed_workspace_first(registry, connected_acp, tmp_path):
    current = registry.create("Old", str(tmp_path))
    server, client = connected_acp
    opened = await server.new_session(cwd=str(tmp_path))
    await server.prompt([text_block("/workspace switch Old")], opened.session_id)
    registry.delete(current.id)
    await server.prompt([text_block("/workspace switch")], opened.session_id)
    lines = client.updates[-1].update.content.text.splitlines()
    assert lines[:2] == [f"- Old (deleted) (`{tmp_path}`) — current workspace", "- Unspecified"]

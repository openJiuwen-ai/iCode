# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ACP workspace command targets follow the identities the conversation displays."""

from __future__ import annotations

import asyncio
import json

import pytest
from acp import text_block

from tests.app.acp._workspace_fixtures import connected_acp as connected_acp
from tests.app.acp._workspace_fixtures import save_acp_chat as save_acp_chat
from tests.app.acp._workspace_fixtures import workspace_acp as workspace_acp
from tests.support.async_tasks import running_task, wait_for_completion, wait_for_started
from tests.support.workspace_engine import WorkspaceBoundary, before_await
from tests.support.workspace_registry import default_workspace_registry as default_workspace_registry
from tests.support.workspace_registry import make_workdirs


@pytest.mark.parametrize("reserved", ["Unspecified", "未指定"])
async def test_acp_delete_unspecified_does_not_remove_a_legacy_workspace(
    reserved, registry, connected_acp, save_acp_chat, tmp_path
):
    here, primary = make_workdirs(tmp_path, "current", "legacy")
    workspace = registry.create("Legacy", str(primary))
    await save_acp_chat("legacy-chat", primary)
    registry.set_session_workspace("legacy-chat", workspace.id)
    stored = json.loads(registry.path.read_text(encoding="utf-8"))
    stored["workspaces"][0]["name"] = reserved
    registry.path.write_text(json.dumps(stored), encoding="utf-8")
    before = registry.snapshot()
    assert before.workspace(workspace.id).name == reserved
    server, client = connected_acp
    opened = await server.new_session(cwd=str(here))

    await server.prompt([text_block(f"/workspace delete {reserved}")], opened.session_id)

    assert client.updates[-1].update.content.text == "Unspecified is a reserved item and cannot be deleted."
    assert registry.snapshot() == before


async def test_acp_switch_lists_only_names_the_command_can_select(registry, connected_acp, tmp_path):
    current_dir, english_dir, chinese_dir = make_workdirs(tmp_path, "current", "english", "chinese")
    current = registry.create("Current", str(current_dir))
    english = registry.create("Legacy English", str(english_dir))
    chinese = registry.create("Legacy Chinese", str(chinese_dir))
    names = {english.id: "Unspecified", chinese.id: "未指定"}
    contents = json.loads(registry.path.read_text(encoding="utf-8"))
    for entry in contents["workspaces"]:
        if entry["id"] in names:
            entry["name"] = names[entry["id"]]
    registry.path.write_text(json.dumps(contents), encoding="utf-8")

    server, client = connected_acp
    opened = await server.new_session(cwd=str(current_dir))
    await server.prompt([text_block("/workspace switch Current")], opened.session_id)
    await server.prompt([text_block("/workspace switch")], opened.session_id)

    listed = client.updates[-1].update.content.text
    assert "Current" in listed and str(current_dir) in listed
    assert str(english_dir) not in listed and str(chinese_dir) not in listed
    assert listed.splitlines().count("- Unspecified") == 1
    snapshot = registry.snapshot()
    assert snapshot.workspace_id_for_session(opened.session_id) == current.id
    assert {workspace_id: snapshot.workspace(workspace_id).name for workspace_id in names} == names


@pytest.mark.parametrize("exposure", ["listed", "installed"])
async def test_acp_workspace_delete_refuses_a_same_name_replacement(
    exposure, registry, connected_acp, save_acp_chat, tmp_path
):
    first, replacement = make_workdirs(tmp_path, "old", "new")
    original = registry.create("Target", str(first))
    server, client = connected_acp
    opened = await server.new_session(cwd=str(first))

    async def command(text):
        return await server.prompt([text_block(text)], opened.session_id)

    await command("/workspace switch" if exposure == "listed" else "/workspace switch Target")
    registry.delete(original.id, expected=original)
    changed = registry.create("Target", str(replacement))
    await save_acp_chat("replacement-chat", replacement)
    registry.set_session_workspace("replacement-chat", changed.id)

    before = registry.snapshot()
    await command("/workspace delete Target")
    assert registry.snapshot() == before
    assert "replaced elsewhere" in client.updates[-1].update.content.text

    await command("/workspace switch")
    await command("/workspace delete Target")
    assert registry.snapshot().workspace(changed.id) is None


@pytest.mark.parametrize("action", ["recreate", "rename", "explicit-switch"])
async def test_acp_workspace_delete_uses_the_identity_from_a_later_command(action, registry, connected_acp, tmp_path):
    primary, reference = make_workdirs(tmp_path, "primary", "reference")
    original = registry.create("Target", str(primary))
    server, client = connected_acp
    opened = await server.new_session(cwd=str(primary))

    async def command(text):
        await server.prompt([text_block(text)], opened.session_id)

    await command("/workspace switch")
    if action == "recreate":
        await command("/workspace delete Target")
        await command("/workspace new Target")
    elif action == "rename":
        await command("/workspace switch Target")
        await command("/workspace rename Old")
        await command(f"/workspace add-folder {reference}")
        await command("/workspace new Target")
    else:
        registry.delete(original.id, expected=original)
        registry.create("Target", str(primary))
        await command("/workspace switch Target")

    target = next(workspace for workspace in registry.snapshot().workspaces if workspace.name == "Target")
    assert target.id != original.id
    await command("/workspace delete Target")
    assert registry.snapshot().workspace(target.id) is None
    assert "Deleted workspace" in client.updates[-1].update.content.text


async def test_acp_workspace_delete_retains_the_last_opened_identity_after_leaving(
    registry, connected_acp, save_acp_chat, tmp_path
):
    primary, replacement = make_workdirs(tmp_path, "primary", "replacement")
    original = registry.create("Target", str(primary))
    await save_acp_chat("saved", primary)
    registry.set_session_workspace("saved", original.id)
    server, client = connected_acp
    await server.load_session("saved", cwd=str(primary))
    await server.prompt([text_block("/workspace switch Unspecified")], "saved")
    registry.delete(original.id, expected=original)
    changed = registry.create("Target", str(replacement))

    await server.prompt([text_block("/workspace delete Target")], "saved")

    assert registry.snapshot().workspace(changed.id) == changed
    assert "replaced elsewhere" in client.updates[-1].update.content.text


@pytest.mark.parametrize("case", ["other-primary", "renamed-current", "missing-primary"])
async def test_acp_workspace_delete_uses_the_identity_shown_in_a_switch_notice(
    case, registry, connected_acp, save_acp_chat, tmp_path
):
    here, remote, replacement = make_workdirs(tmp_path, "current", "remote", "replacement")
    server, client = connected_acp
    opened = await server.new_session(cwd=str(here))

    async def command(text):
        await server.prompt([text_block(text)], opened.session_id)
        return client.updates[-1].update.content.text

    if case == "renamed-current":
        original = registry.create("Old", str(here))
        await command("/workspace switch Old")
        target = registry.update(original.id, name="Target", primary=str(here), expected=original)
    else:
        target = registry.create("Target", str(remote))
        if case == "missing-primary":
            remote.rmdir()

    notice = await command("/workspace switch Target")
    assert "Target" in notice
    assert ("already" in notice.lower()) if case == "renamed-current" else (str(remote) in notice)
    registry.delete(target.id, expected=target)
    changed = registry.create("Target", str(replacement))
    await save_acp_chat("replacement-chat", replacement)
    registry.set_session_workspace("replacement-chat", changed.id)

    before = registry.snapshot()
    assert "replaced elsewhere" in await command("/workspace delete Target")
    assert registry.snapshot() == before


@pytest.mark.parametrize("edit_references", [False, True])
async def test_acp_switch_notice_does_not_restore_an_older_identity_over_a_fresh_list(
    registry, connected_acp, tmp_path, edit_references
):
    here, remote, reference = make_workdirs(tmp_path, "current", "remote", "reference")
    old = registry.create("Target", str(here))
    server, client = connected_acp
    opened = await server.new_session(cwd=str(here))

    async def command(text):
        await server.prompt([text_block(text)], opened.session_id)
        return client.updates[-1].update.content.text

    await command("/workspace switch Target")
    renamed = registry.update(old.id, name="Old", primary=str(here), expected=old)
    listed = registry.create("Target", str(remote))
    assert str(remote) in await command("/workspace switch")
    assert str(remote) in await command("/workspace switch Target")
    registry.update(listed.id, name="Remote", primary=str(remote), expected=listed)
    registry.update(renamed.id, name="Target", primary=str(here), expected=renamed)
    if edit_references:
        assert str(reference) in await command(f"/workspace add-folder {reference}")

    before = registry.snapshot()
    assert "replaced elsewhere" in await command("/workspace delete Target")
    assert registry.snapshot() == before


async def test_acp_workspace_delete_uses_the_name_shown_when_a_switch_races_a_rename(
    registry, workspace_acp, connected_acp, tmp_path, monkeypatch
):
    primary, remote, replacement = make_workdirs(tmp_path, "primary", "remote", "replacement")
    target = registry.create("Target", str(primary))
    listed = registry.create("Alias", str(remote))
    server, client = connected_acp
    opened = await server.new_session(cwd=str(primary))
    await server.prompt([text_block("/workspace switch")], opened.session_id)
    assert "Alias" in client.updates[-1].update.content.text
    boundary = WorkspaceBoundary()
    before_await(monkeypatch, workspace_acp, "_set_workspace_locked", boundary.wait)

    async with running_task(server.prompt([text_block("/workspace switch Target")], opened.session_id)) as switch:
        try:
            await wait_for_started(boundary.entered, switch, description="prepared ACP workspace switch")
            registry.update(listed.id, name="Remote", primary=str(remote), expected=listed)
            renamed = registry.update(target.id, name="Alias", primary=str(primary), expected=target)
        finally:
            boundary.open()
        await wait_for_completion(switch)
    assert "Target" in client.updates[-1].update.content.text
    changed = registry.create("Target", str(replacement))

    await server.prompt([text_block("/workspace delete Target")], opened.session_id)
    assert "replaced elsewhere" in client.updates[-1].update.content.text
    assert registry.snapshot().workspace(changed.id) == changed

    await server.prompt([text_block("/workspace delete Alias")], opened.session_id)
    assert "replaced elsewhere" in client.updates[-1].update.content.text
    assert registry.snapshot().workspace(renamed.id) == renamed


@pytest.mark.parametrize("stop", [False, True])
async def test_acp_workspace_delete_uses_the_identity_from_a_saved_switch_receipt(
    stop, registry, workspace_acp, connected_acp, save_acp_chat, tmp_path, monkeypatch
):
    primary, replacement = make_workdirs(tmp_path, "primary", "replacement")
    target = registry.create("Target", str(primary))
    server, client = connected_acp
    opened = await server.new_session(cwd=str(primary))
    loader = workspace_acp.get(opened.session_id).host.engine.loader
    entered = asyncio.Event()

    async def intercept_reload(*args, **kwargs):
        entered.set()
        if stop:
            await asyncio.Event().wait()
        raise RuntimeError("workspace rebuild failed")

    with monkeypatch.context() as patch:
        patch.setattr(loader, "reload", intercept_reload)
        request = server.prompt([text_block("/workspace switch Target")], opened.session_id)
        async with running_task(request) as switching:
            if stop:
                await wait_for_started(entered, switching, description="saved workspace switch rebuilding")
                await server.cancel(opened.session_id)
            response = await wait_for_completion(switching)

    assert response.stop_reason == ("cancelled" if stop else "end_turn")
    assert registry.snapshot().workspace_id_for_session(opened.session_id) == target.id
    if stop:
        assert any(
            method == "chrys/warning"
            and payload["code"] == "workspace_membership_saved_open_failed"
            and "Membership was saved for Target" in payload["message"]
            for method, payload in client.ext_notifications
        )
    else:
        assert "Membership was saved for Target" in client.updates[-1].update.content.text

    registry.delete(target.id, expected=target)
    changed = registry.create("Target", str(replacement))
    await save_acp_chat("replacement-chat", replacement)
    registry.set_session_workspace("replacement-chat", changed.id)
    before = registry.snapshot()

    await server.prompt([text_block("/workspace delete Target")], opened.session_id)

    assert "replaced elsewhere" in client.updates[-1].update.content.text
    assert registry.snapshot() == before


async def test_acp_switch_does_not_call_a_current_legacy_workspace_deleted(registry, connected_acp, tmp_path):
    (primary,) = make_workdirs(tmp_path, "legacy")
    workspace = registry.create("Legacy", str(primary))
    server, client = connected_acp
    opened = await server.new_session(cwd=str(primary))
    await server.prompt([text_block("/workspace switch Legacy")], opened.session_id)
    contents = json.loads(registry.path.read_text(encoding="utf-8"))
    contents["workspaces"][0]["name"] = "Unspecified"
    registry.path.write_text(json.dumps(contents), encoding="utf-8")
    assert registry.snapshot().workspace(workspace.id) is not None

    await server.prompt([text_block("/workspace switch")], opened.session_id)

    assert "(deleted)" not in client.updates[-1].update.content.text

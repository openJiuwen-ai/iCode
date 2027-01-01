# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ACP lists, loads and replays sessions only for the same directory."""

from __future__ import annotations

import json

import pytest

from tests.app.acp._workspace_fixtures import acp_wire as acp_wire
from tests.app.acp._workspace_fixtures import save_acp_chat as save_acp_chat
from tests.app.acp._workspace_fixtures import workspace_acp as workspace_acp
from tests.support.symlinks import symlink_or_skip
from tests.support.workspace_registry import default_workspace_registry as default_workspace_registry
from tests.support.workspace_registry import make_workdirs


@pytest.mark.parametrize("named", [False, True], ids=["unspecified", "workspace"])
@pytest.mark.parametrize("through_link", [False, True], ids=["folder", "link"])
async def test_acp_reopens_after_case_only_rename(
    registry, workspace_acp, save_acp_chat, acp_wire, tmp_path, named, through_link
):
    from chrys.kernel import Message

    original, other = make_workdirs(tmp_path, "Project", "Other")
    renamed = tmp_path / "project"
    if not renamed.is_dir():
        pytest.skip("needs a case-insensitive file system")
    sid = "032db69e-e30b-4009-bd6b-5c8134097c26"
    await save_acp_chat(sid, original, messages=[Message("user", ["saved conversation"])])
    if named:
        workspace = registry.create("Team", str(original))
        registry.set_session_workspace(sid, workspace.id)
    original.rename(renamed)
    assert original.samefile(renamed)
    if through_link:
        alias = tmp_path / "link"
        symlink_or_skip(alias, renamed, target_is_directory=True)
    else:
        alias = renamed

    _, request = acp_wire
    active = None
    for cwd in (alias, original, alias):
        listing, _ = await request("session/list", cwd=str(cwd))
        assert [row["sessionId"] for row in listing["result"]["sessions"]] == [sid]
        history, _ = await request("_session/history", cwd=str(cwd), sessionId=sid)
        assert history["result"]["sessionId"] == sid
        assert "saved conversation" in json.dumps(history["result"]["messages"])
        loaded, notices = await request("session/load", cwd=str(cwd), sessionId=sid, mcpServers=[])
        assert "result" in loaded
        assert "saved conversation" in json.dumps(notices)
        if active is None:
            active = workspace_acp.get(sid)
            assert active is not None
        else:
            assert workspace_acp.get(sid) is active

    await _assert_acp_cwd_rejected(request, other, sid)


@pytest.mark.parametrize("mode", ["omit", "clear", "replace"])
async def test_case_rename_preserves_reference_folders_until_explicitly_changed(
    workspace_acp, save_acp_chat, acp_wire, tmp_path, mode
):
    from chrys.kernel import Message

    original, docs, shared = make_workdirs(tmp_path, "Project", "RefDocs", "Shared")
    renamed = tmp_path / "project"
    if not renamed.is_dir():
        pytest.skip("needs a case-insensitive file system")
    sid = "032db69e-e30b-4009-bd6b-5c8134097c26"
    await save_acp_chat(sid, original, messages=[Message("user", ["saved"])], workdirs=[original, shared, docs])
    original.rename(renamed)
    expected = {"omit": [str(shared), str(docs)], "clear": [], "replace": [str(docs)]}[mode]
    options = {} if mode == "omit" else {"additionalDirectories": expected}
    _, request = acp_wire
    loaded, _ = await request("session/load", sessionId=sid, cwd=str(renamed), mcpServers=[], **options)
    assert "result" in loaded
    roots = workspace_acp.get(sid).host.engine.workspace.working_dirs
    assert [root.path for root in roots if not root.is_primary] == expected
    closed, _ = await request("session/close", sessionId=sid)
    assert "result" in closed
    saved = await workspace_acp.state_store.load_session_meta(sid)
    assert saved.primary_cwd == str(renamed)
    assert saved.working_dirs == [str(renamed), *expected]


async def test_acp_rejects_an_independent_folder_with_different_case(save_acp_chat, acp_wire, tmp_path):
    (original,) = make_workdirs(tmp_path, "Project")
    other = tmp_path / "project"
    if other.exists():
        pytest.skip("needs a case-sensitive file system")
    other.mkdir()
    assert not original.samefile(other)
    await save_acp_chat("target", original)
    _, request = acp_wire
    await _assert_acp_cwd_rejected(request, other, "target")
    loaded, _ = await request("session/load", cwd=str(original), sessionId="target", mcpServers=[])
    assert "result" in loaded
    await _assert_acp_cwd_rejected(request, other, "target")


async def _assert_acp_cwd_rejected(request, cwd, sid):
    listing, _ = await request("session/list", cwd=str(cwd))
    assert listing["result"]["sessions"] == []
    for method in ("session/load", "_session/history"):
        options = {"mcpServers": []} if method == "session/load" else {}
        refusal, _ = await request(method, cwd=str(cwd), sessionId=sid, **options)
        assert refusal["error"]["code"] == -32602
        assert "belongs to" in refusal["error"]["data"]["details"]

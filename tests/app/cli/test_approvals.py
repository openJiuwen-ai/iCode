# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Remembered grants remain manageable across sessions and feature toggles."""

from __future__ import annotations

import json
import sys
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import create_autospec

import pytest

from chrys.app.cli import app, approvals
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.models.workspace import Workspace
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.files import atomic_write_owner_only_text
from chrys.kernel.middleware import FunctionInvocationContext
from chrys.service.approval.grant_store import session_grants_path
from chrys.service.approval.reuse_binding import ApprovalReuseBinding
from chrys.service.state.store import JsonFileStateStore
from chrys.service.tools.builtins.shell import ShellTools
from chrys.service.workspaces.registry import WorkspaceRegistry


@pytest.fixture
def grants(tmp_path, monkeypatch):
    runtime = SessionEnvironment.capture("session-a", Workspace.from_cwd(str(tmp_path)))
    runtime = replace(runtime, platform=replace(runtime.platform, config_dir=tmp_path / "config"))
    monkeypatch.setattr(approvals, "get_platform", lambda: runtime.platform)
    monkeypatch.setattr(
        approvals,
        "bootstrap_runtime",
        create_autospec(
            approvals.bootstrap_runtime,
            return_value=SimpleNamespace(
                warnings=[], loaded=SimpleNamespace(trust_conflicts=()), settings=SimpleNamespace(locale="en")
            ),
        ),
    )
    tools = ShellTools(runtime).tools()
    binding = ApprovalReuseBinding(runtime, tools)
    candidate = binding.prepare(
        FunctionInvocationContext(tools[0], {"command": "npm run test"}), reusable=True
    ).candidate
    assert candidate is not None
    assert binding.service.remember(candidate, "EXACT_SESSION")
    assert binding.service.remember(candidate, "EXACT_WORKSPACE")
    return binding, candidate


def test_cli_lists_and_revokes_grants(grants, capsys, monkeypatch):
    binding, candidate = grants
    monkeypatch.setattr(sys, "argv", ["icode", "approvals", "list", "--json"])
    assert app.main() == 0
    rows = json.loads(capsys.readouterr().out)
    assert {row["scope"] for row in rows} == {"SESSION", "WORKDIR"}
    for row in rows:
        assert approvals.main(["revoke", row["id"]]) == 0
    assert not binding.service.match(candidate)
    assert approvals.main(["revoke", rows[0]["id"]]) == 1


def test_cli_lists_commands_as_shell_text(grants, capsys):
    assert approvals.main(["list"]) == 0
    lines = capsys.readouterr().out.splitlines()
    assert len(lines) == 2
    assert all(line.endswith("  exact npm run test") for line in lines)
    assert all("workdir=" in line for line in lines)
    assert any("WORKDIR" in line for line in lines)
    assert all("WORKSPACE" not in line for line in lines)


@pytest.mark.parametrize("argv", [[], ["--json"]])
def test_cli_lists_when_no_action_is_given(grants, capsys, argv):
    assert approvals.main(argv) == 0
    out = capsys.readouterr().out
    if argv:
        assert {row["scope"] for row in json.loads(out)} == {"SESSION", "WORKDIR"}
    else:
        assert len(out.splitlines()) == 2


def test_cli_usage_names_the_singular_command_and_public_filters(capsys):
    with pytest.raises(SystemExit):
        approvals.main(["--help"])
    help_text = capsys.readouterr().out
    assert help_text.startswith("usage: icode approval ")
    assert "--workspace" in help_text
    assert "--workdir DIR" in help_text
    assert "--project" not in help_text


@pytest.mark.parametrize("filter_args", [["--session", "session-a"], ["--workdir"], ["--all"]])
def test_cli_selectively_clears_grants(grants, filter_args):
    binding, candidate = grants
    if filter_args == ["--workdir"]:
        filter_args = [*filter_args, candidate.context.workdir]
    assert approvals.main(["clear", *filter_args]) == 0
    remaining = binding.service.rules()
    assert [rule.scope for rule in remaining] == (["WORKDIR"] if filter_args[0] == "--session" else [])


def test_cli_requires_an_explicit_clear_scope(grants):
    binding, _ = grants
    with pytest.raises(SystemExit) as error:
        approvals.main(["clear"])
    assert error.value.code == 2
    assert len(binding.service.rules()) == 2


@pytest.mark.parametrize("command", [["list"], ["clear"], ["clear", "--all"], ["revoke", "grant-id"]])
@pytest.mark.parametrize("flag", ["--workspace", "--workdir", "--project", "--session"])
def test_cli_rejects_empty_filters_before_startup(grants, capsys, command, flag):
    binding, _ = grants
    with pytest.raises(SystemExit) as error:
        approvals.main([*command, flag, ""])
    assert error.value.code == 2
    canonical = "--workdir" if flag == "--project" else flag
    assert f"{canonical} requires a non-empty" in capsys.readouterr().err
    approvals.bootstrap_runtime.assert_not_called()
    assert len(binding.service.rules()) == 2


@pytest.mark.parametrize("flag", ["--workspace", "--workdir", "--project", "--session"])
def test_cli_rejects_all_with_a_filter(grants, capsys, flag):
    binding, _ = grants
    with pytest.raises(SystemExit) as error:
        approvals.main(["clear", "--all", flag, "scope"])
    assert error.value.code == 2
    assert "--all is only valid with an unfiltered clear" in capsys.readouterr().err
    approvals.bootstrap_runtime.assert_not_called()
    assert len(binding.service.rules()) == 2


def test_cli_intersects_session_and_workdir_filters(grants, tmp_path, capsys):
    binding, candidate = grants
    directory = candidate.context.workdir
    session_filter = ["--session", "session-a", "--workdir"]
    assert approvals.main(["list", *session_filter, directory, "--json"]) == 0
    assert [row["scope"] for row in json.loads(capsys.readouterr().out)] == ["SESSION"]
    assert approvals.main(["clear", *session_filter, str(tmp_path / "elsewhere")]) == 0
    assert {rule.scope for rule in binding.service.rules()} == {"SESSION", "WORKDIR"}
    assert approvals.main(["clear", *session_filter, directory]) == 0
    assert [rule.scope for rule in binding.service.rules()] == ["WORKDIR"]


@pytest.mark.parametrize("command", [["list"], ["clear"], ["revoke", "missing-grant"]])
def test_cli_rejects_unknown_session_without_creating_it(grants, capsys, command):
    binding, _ = grants
    missing = session_grants_path(binding.runtime.platform.config_dir, "deadbee").parent
    assert not missing.exists()
    with pytest.raises(SystemExit) as error:
        approvals.main([*command, "--session", "deadbee"])
    assert error.value.code == 2
    assert "Session directory does not exist" in capsys.readouterr().err
    assert not missing.exists()


async def test_session_restore_fork_and_delete_grant_lifecycle(grants):
    binding, candidate = grants
    session_path = binding.service.session_store.path
    store = JsonFileStateStore(session_path.parent.parent)
    await store.save_session(binding.session_id, {"messages": [], "compressed_msgs": []})
    rebuilt = ApprovalReuseBinding(binding.runtime, [])
    assert {rule.scope for rule in rebuilt.service.rules()} == {"SESSION", "WORKDIR"}
    fork_id = store.fork_session(binding.session_id)
    assert not (store.session_dir(fork_id) / session_path.name).exists()
    await store.delete_session(binding.session_id)
    assert not session_path.exists()
    assert [rule.scope for rule in rebuilt.service.rules()] == ["WORKDIR"]
    assert rebuilt.service.match(candidate)


def test_workdir_filter_accepts_removed_directories(grants):
    binding, candidate = grants
    removed = str(binding.runtime.platform.config_dir / "removed")
    removed_candidate = replace(candidate, context=replace(candidate.context, workdir=removed))
    assert binding.service.remember(removed_candidate, "EXACT_WORKSPACE")
    assert approvals.main(["clear", "--workdir", removed]) == 0
    assert not binding.service.match(removed_candidate)


@pytest.mark.parametrize("flag", ["--project", "--workdir"])
def test_directory_filter_lists_revokes_and_clears_session_and_shared_grants(grants, capsys, tmp_path, flag):
    binding, candidate = grants
    directory = candidate.context.workdir
    other_binding = ApprovalReuseBinding(replace(binding.runtime, session_id="session-b"), [])
    other = replace(
        candidate,
        context=replace(candidate.context, session_id=other_binding.session_id, workdir=str(tmp_path / "other")),
    )
    assert other_binding.service.remember(other, "EXACT_SESSION")
    assert approvals.main(["list", flag, directory, "--json"]) == 0
    rows = json.loads(capsys.readouterr().out)
    assert {row["scope"] for row in rows} == {"WORKDIR", "SESSION"}
    assert len(rows) == 2
    (shared,) = [row for row in rows if row["scope"] == "WORKDIR"]
    assert approvals.main(["revoke", shared["id"], flag, other.context.workdir]) == 1
    assert approvals.main(["revoke", shared["id"], flag, directory]) == 0
    assert [rule.scope for rule in binding.service.rules()] == ["SESSION"]
    assert approvals.main(["clear", flag, directory]) == 0
    assert not binding.service.rules()
    [remaining] = other_binding.service.rules()
    assert remaining.scope == "SESSION" and remaining.workdir == other.context.workdir


@pytest.mark.parametrize("flag", ["--project", "--workdir", "--session"])
def test_workspace_filter_excludes_directory_and_session_filters(grants, capsys, flag):
    with pytest.raises(SystemExit) as error:
        approvals.main(["list", flag, "scope", "--workspace", "Team"])
    assert error.value.code == 2
    assert "--workspace cannot be combined" in capsys.readouterr().err
    approvals.bootstrap_runtime.assert_not_called()


@pytest.mark.parametrize("selector", ["name", "prefix", "id", "deleted", "unreadable"])
def test_workspace_filter_leaves_directory_and_session_grants(grants, capsys, tmp_path, selector):
    binding, candidate = grants
    registry = WorkspaceRegistry()
    primary = tmp_path / "primary"
    primary.mkdir()
    workspace = registry.create("Team", str(primary))
    workspace_grant = replace(candidate, context=replace(candidate.context, workspace_id=workspace.id))
    assert binding.service.remember(workspace_grant, "EXACT_WORKSPACE")
    primary.rmdir()
    if selector == "deleted":
        registry.delete(workspace.id)
    if selector == "unreadable":
        registry.path.write_text("broken", encoding="utf-8")
    value = {"name": "tEaM", "prefix": workspace.id[:12]}.get(selector, workspace.id)
    assert approvals.main(["list", "--workspace", value, "--json"]) == 0
    [row] = json.loads(capsys.readouterr().out)
    assert (row["scope"], row["scope_id"]) == ("WORKSPACE", workspace.id)
    assert "workdir" not in row
    assert approvals.main(["clear", "--workspace", value]) == 0
    assert {rule.scope for rule in binding.service.rules()} == {"WORKDIR", "SESSION"}


def test_workspace_filter_reports_unknown_name_and_rejects_directories(grants, capsys):
    _, candidate = grants
    # CLI output stays English whatever the display language.
    approvals.bootstrap_runtime.return_value.settings.locale = "zh-Hans"
    for name in ("Missing", candidate.context.workdir):
        assert approvals.main(["list", "--workspace", name]) == 1
        assert f"No workspace matches {name}." in capsys.readouterr().err


def test_workspace_filter_reports_unreadable_registry_for_names(grants, capsys):
    registry = WorkspaceRegistry()
    registry.path.parent.mkdir(parents=True, exist_ok=True)
    registry.path.write_text("broken", encoding="utf-8")
    assert approvals.main(["list", "--workspace", "Team", "--json"]) == 1
    output = capsys.readouterr()
    assert output.out == ""
    assert json.loads(output.err)["code"] == "workspace_registry_unreadable"


def test_cli_reports_migration_once_on_stderr(capsys, monkeypatch):
    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    settings = get_platform().config_dir / "settings.yaml"
    atomic_write_owner_only_text(settings, "project.hooks_enabled: true\n")
    assert approvals.main(["list", "--json"]) == 0
    output = capsys.readouterr()
    assert json.loads(output.out) == []
    [notice] = output.err.splitlines()
    assert json.loads(notice)["code"] == "workdir_data_migrated"
    assert approvals.main(["list", "--json"]) == 0
    assert capsys.readouterr().err == ""


def test_cli_reports_conflict_when_trust_settings_cannot_be_migrated(capsys, monkeypatch):
    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    config = get_platform().config_dir
    atomic_write_owner_only_text(
        config / "settings.yaml", "project.hooks_enabled: false\nworkdir.hooks_enabled: true\n"
    )
    atomic_write_owner_only_text(config / "backups", "Backup directory unavailable\n")

    assert approvals.main(["list", "--json"]) == 0
    output = capsys.readouterr()
    assert json.loads(output.out) == []
    (conflict,) = [json.loads(line) for line in output.err.splitlines()]
    assert conflict["code"] == "workdir_trust_conflict"
    assert "workdir.hooks_enabled" in conflict["warning"]


def test_stores_normalizes_uppercase_session_ids_to_lowercase(tmp_path) -> None:
    config_dir = tmp_path / "config"
    lowercase_dir = session_grants_path(config_dir, "4201eebcca45").parent
    lowercase_dir.mkdir(parents=True)

    for selector in ("4201EEBC-CA45-4328-8882-272F3D7C41CB", "4201EEBCCA45", " 4201EEBCCA45 "):
        stores = approvals._stores(config_dir, selector, shared_only=False)
        assert len(stores) == 1
        assert stores[0].path.parent.name == "4201eebcca45"

    legacy_dir = session_grants_path(config_dir, "legacy_Sess").parent
    legacy_dir.mkdir(parents=True)
    legacy_stores = approvals._stores(config_dir, "legacy_Sess", shared_only=False)
    assert legacy_stores[0].path.parent.name == "legacy_Sess"


def test_cli_accepts_uppercase_session_ids_on_case_sensitive_fs(tmp_path, monkeypatch, capsys) -> None:
    import os
    from pathlib import Path

    config_dir = tmp_path / "config"
    runtime = SessionEnvironment.capture("4201eebc-ca45-4328-8882-272f3d7c41cb", Workspace.from_cwd(str(tmp_path)))
    runtime = replace(runtime, platform=replace(runtime.platform, config_dir=config_dir))
    monkeypatch.setattr(approvals, "get_platform", lambda: runtime.platform)
    monkeypatch.setattr(
        approvals,
        "bootstrap_runtime",
        create_autospec(
            approvals.bootstrap_runtime,
            return_value=SimpleNamespace(
                warnings=[], loaded=SimpleNamespace(trust_conflicts=()), settings=SimpleNamespace(locale="en")
            ),
        ),
    )
    tools = ShellTools(runtime).tools()
    binding = ApprovalReuseBinding(runtime, tools)
    candidate = binding.prepare(
        FunctionInvocationContext(tools[0], {"command": "npm run test"}), reusable=True
    ).candidate
    assert candidate is not None
    assert binding.service.remember(candidate, "EXACT_SESSION")

    sessions_root = binding.service.session_store.path.parent.parent
    original_is_dir = Path.is_dir

    def _case_sensitive_is_dir(self: Path) -> bool:
        if self.parent == sessions_root:
            try:
                return self.name in os.listdir(sessions_root) and original_is_dir(self)
            except OSError:
                return False
        return original_is_dir(self)

    monkeypatch.setattr(Path, "is_dir", _case_sensitive_is_dir)

    assert approvals.main(["list", "--session", "4201EEBC-CA45-4328-8882-272F3D7C41CB", "--json"]) == 0
    rows_uuid = json.loads(capsys.readouterr().out)
    assert len(rows_uuid) == 1

    assert approvals.main(["list", "--session", "4201EEBCCA45", "--json"]) == 0
    rows_short = json.loads(capsys.readouterr().out)
    assert len(rows_short) == 1

    assert approvals.main(["clear", "--session", "4201EEBCCA45"]) == 0
    capsys.readouterr()
    assert approvals.main(["list", "--session", "4201EEBCCA45", "--json"]) == 0
    assert json.loads(capsys.readouterr().out) == []


def _setup_cli_env(tmp_path, monkeypatch, config_dir):
    from chrys.foundation.config import settings as settings_module

    settings_module._RESOLVED_SESSIONS_DIR_CACHE.clear()
    monkeypatch.delenv(settings_module.SESSION_ROOT_DIR_ENV_VAR, raising=False)
    runtime = SessionEnvironment.capture("dummy", Workspace.from_cwd(str(tmp_path)))
    platform_cfg = replace(runtime.platform, config_dir=config_dir)
    monkeypatch.setattr(approvals, "get_platform", lambda: platform_cfg)
    monkeypatch.setattr(
        approvals,
        "bootstrap_runtime",
        create_autospec(
            approvals.bootstrap_runtime,
            return_value=SimpleNamespace(
                warnings=[], loaded=SimpleNamespace(trust_conflicts=()), settings=SimpleNamespace(locale="en")
            ),
        ),
    )
    return platform_cfg


def _remember_session_grant(tmp_path, config_dir, session_id: str, command: str) -> ApprovalReuseBinding:
    runtime = SessionEnvironment.capture(session_id, Workspace.from_cwd(str(tmp_path)))
    runtime = replace(runtime, platform=replace(runtime.platform, config_dir=config_dir))
    tools = ShellTools(runtime).tools()
    binding = ApprovalReuseBinding(runtime, tools)
    candidate = binding.prepare(FunctionInvocationContext(tools[0], {"command": command}), reusable=True).candidate
    assert candidate is not None
    assert binding.service.remember(candidate, "EXACT_SESSION")
    return binding


def test_cli_dual_case_session_dirs_verify_full_uuid_and_reject_ambiguous_short_id(
    tmp_path, monkeypatch, capsys
) -> None:
    from pathlib import Path

    sid_a = "4201eebc-ca45-4328-8882-272f3d7c41cb"
    sid_b = "4201EEBC-CA45-4328-8882-272F3D7C41CC"
    sid_missing = "4201EEBC-CA45-4328-8882-272F3D7C41CD"

    config_a = tmp_path / "cfg_a"
    config_b = tmp_path / "cfg_b"
    config_main = tmp_path / "cfg_main"
    _setup_cli_env(tmp_path, monkeypatch, config_main)
    sessions_main = session_grants_path(config_main, "4201eebcca45").parent.parent
    sessions_main.mkdir(parents=True)

    binding_a = _remember_session_grant(tmp_path, config_a, sid_a, "echo session-a")
    binding_b = _remember_session_grant(tmp_path, config_b, sid_b, "echo session-b")
    dir_a = binding_a.service.session_store.path.parent
    dir_b = binding_b.service.session_store.path.parent
    assert dir_a.name == "4201eebcca45"
    assert dir_b.name == "4201EEBCCA45"
    atomic_write_owner_only_text(dir_a / "session.json", json.dumps({"meta": {"session_id": sid_a}}))
    atomic_write_owner_only_text(dir_b / "session.json", json.dumps({"meta": {"session_id": sid_b}}))

    original_iterdir = Path.iterdir

    def _dual_iterdir(self: Path):
        if self == sessions_main:
            return iter([dir_a, dir_b])
        return original_iterdir(self)

    monkeypatch.setattr(Path, "iterdir", _dual_iterdir)

    assert approvals.main(["list", "--session", sid_b, "--json"]) == 0
    rows_b = json.loads(capsys.readouterr().out)
    assert len(rows_b) == 1
    assert rows_b[0]["scope_id"] == sid_b
    assert rows_b[0]["key"]["command"] == ["echo", "session-b"]

    with pytest.raises(SystemExit) as exc_info:
        approvals.main(["list", "--session", "4201EEBCCA45", "--json"])
    assert exc_info.value.code == 2
    assert "Ambiguous session ID" in capsys.readouterr().err
    with pytest.raises(SystemExit) as exc_info:
        approvals.main(["clear", "--session", "4201EEBCCA45"])
    assert exc_info.value.code == 2
    capsys.readouterr()

    with pytest.raises(SystemExit) as exc_info:
        approvals.main(["list", "--session", sid_missing, "--json"])
    assert exc_info.value.code == 2
    capsys.readouterr()
    with pytest.raises(SystemExit) as exc_info:
        approvals.main(["clear", "--session", sid_missing])
    assert exc_info.value.code == 2
    capsys.readouterr()

    assert len(binding_a.service.session_store.load()) == 1
    assert len(binding_b.service.session_store.load()) == 1

    grant_id_b = rows_b[0]["id"]
    assert approvals.main(["revoke", grant_id_b, "--session", sid_b]) == 0
    capsys.readouterr()
    assert binding_b.service.session_store.load() == []
    assert len(binding_a.service.session_store.load()) == 1

    _remember_session_grant(tmp_path, config_b, sid_b, "echo session-b-2")
    assert len(binding_b.service.session_store.load()) == 1
    assert approvals.main(["clear", "--session", sid_b]) == 0
    capsys.readouterr()
    assert binding_b.service.session_store.load() == []
    grants_a = binding_a.service.session_store.load()
    assert len(grants_a) == 1
    assert grants_a[0]["scope_id"] == sid_a


def test_cli_dual_case_session_dirs_native_case_sensitive_fs(tmp_path, monkeypatch, capsys) -> None:
    probe = tmp_path / "case_probe"
    (probe / "a").mkdir(parents=True)
    if (probe / "A").exists():
        pytest.skip("Filesystem is case-insensitive")

    sid_a = "4201eebc-ca45-4328-8882-272f3d7c41cb"
    sid_b = "4201EEBC-CA45-4328-8882-272F3D7C41CC"
    config_dir = tmp_path / "config"
    _setup_cli_env(tmp_path, monkeypatch, config_dir)

    binding_a = _remember_session_grant(tmp_path, config_dir, sid_a, "echo native-a")
    binding_b = _remember_session_grant(tmp_path, config_dir, sid_b, "echo native-b")
    dir_a = binding_a.service.session_store.path.parent
    dir_b = binding_b.service.session_store.path.parent
    assert dir_a != dir_b
    atomic_write_owner_only_text(dir_a / "session.json", json.dumps({"meta": {"session_id": sid_a}}))
    atomic_write_owner_only_text(dir_b / "session.json", json.dumps({"meta": {"session_id": sid_b}}))

    assert approvals.main(["list", "--session", sid_b, "--json"]) == 0
    rows_b = json.loads(capsys.readouterr().out)
    assert len(rows_b) == 1
    assert rows_b[0]["scope_id"] == sid_b

    assert approvals.main(["clear", "--session", sid_b]) == 0
    capsys.readouterr()
    assert binding_b.service.session_store.load() == []
    grants_a = binding_a.service.session_store.load()
    assert len(grants_a) == 1
    assert grants_a[0]["scope_id"] == sid_a


def test_cli_mixed_case_hex_legacy_dir_list_revoke_and_clear_with_spaces(tmp_path, monkeypatch, capsys) -> None:
    config_dir = tmp_path / "config"
    _setup_cli_env(tmp_path, monkeypatch, config_dir)
    binding = _remember_session_grant(tmp_path, config_dir, "4201EeBcCa45", "echo legacy-hex")
    assert binding.service.session_store.path.parent.name == "4201EeBcCa45"

    assert approvals.main(["list", "--session", " 4201eebcca45 ", "--json"]) == 0
    rows = json.loads(capsys.readouterr().out)
    assert len(rows) == 1
    grant_id = rows[0]["id"]

    assert approvals.main(["revoke", grant_id, "--session", " 4201EEBCCA45 "]) == 0
    capsys.readouterr()
    assert binding.service.session_store.load() == []

    _remember_session_grant(tmp_path, config_dir, "4201EeBcCa45", "echo legacy-hex-2")
    assert len(binding.service.session_store.load()) == 1
    assert approvals.main(["clear", "--session", " 4201eebcca45 "]) == 0
    capsys.readouterr()
    assert binding.service.session_store.load() == []


@pytest.mark.parametrize("selector", [".", "..", "---", "..-", ".-.", " . ", " .. "])
@pytest.mark.parametrize("action", ["list", "revoke", "clear"])
def test_cli_rejects_traversal_and_empty_short_session_ids_without_touching_grants(
    grants, monkeypatch, capsys, selector: str, action: str
) -> None:
    from chrys.service.approval.grant_store import ApprovalGrantStore

    binding, _ = grants
    assert {rule.scope for rule in binding.service.rules()} == {"SESSION", "WORKDIR"}
    [grant_id] = [rule.id for rule in binding.service.rules() if rule.scope == "SESSION"]

    clear_calls: list[object] = []
    revoke_calls: list[object] = []
    orig_clear = ApprovalGrantStore.clear
    orig_revoke = ApprovalGrantStore.revoke

    def _spy_clear(self: ApprovalGrantStore, *args, **kwargs) -> bool:
        clear_calls.append(self.path)
        return orig_clear(self, *args, **kwargs)

    def _spy_revoke(self: ApprovalGrantStore, *args, **kwargs) -> bool:
        revoke_calls.append(self.path)
        return orig_revoke(self, *args, **kwargs)

    monkeypatch.setattr(ApprovalGrantStore, "clear", _spy_clear)
    monkeypatch.setattr(ApprovalGrantStore, "revoke", _spy_revoke)

    if action == "list":
        argv = ["list", f"--session={selector}", "--json"]
    elif action == "revoke":
        argv = ["revoke", grant_id, f"--session={selector}"]
    else:
        argv = ["clear", f"--session={selector}"]

    with pytest.raises(SystemExit) as exc_info:
        approvals.main(argv)
    assert exc_info.value.code == 2
    assert "A session ID is required" in capsys.readouterr().err
    assert clear_calls == []
    assert revoke_calls == []
    assert {rule.scope for rule in binding.service.rules()} == {"SESSION", "WORKDIR"}


def test_cli_full_uuid_ignores_unrelated_folder_conflict_but_blocks_target_conflict(
    tmp_path, monkeypatch, capsys
) -> None:
    from pathlib import Path

    sid_a1 = "4201eebc-ca45-4328-8882-272f3d7c41ca"
    sid_a2 = "4201eebc-ca45-4328-8882-272f3d7c41cb"
    sid_b = "4201EEBC-CA45-4328-8882-272F3D7C41CC"

    config_a = tmp_path / "cfg_a"
    config_b = tmp_path / "cfg_b"
    config_main = tmp_path / "cfg_main"
    _setup_cli_env(tmp_path, monkeypatch, config_main)
    sessions_main = session_grants_path(config_main, "4201eebcca45").parent.parent
    sessions_main.mkdir(parents=True)

    binding_a = _remember_session_grant(tmp_path, config_a, sid_a1, "echo session-a")
    binding_b = _remember_session_grant(tmp_path, config_b, sid_b, "echo session-b")
    dir_a = binding_a.service.session_store.path.parent
    dir_b = binding_b.service.session_store.path.parent
    atomic_write_owner_only_text(dir_a / "session.json", json.dumps({"meta": {"session_id": sid_a1}}))
    atomic_write_owner_only_text(dir_a / "session.json.bak", json.dumps({"meta": {"session_id": sid_a2}}))
    atomic_write_owner_only_text(dir_b / "session.json", json.dumps({"meta": {"session_id": sid_b}}))

    original_iterdir = Path.iterdir

    def _dual_iterdir(self: Path):
        if self == sessions_main:
            return iter([dir_a, dir_b])
        return original_iterdir(self)

    monkeypatch.setattr(Path, "iterdir", _dual_iterdir)

    assert approvals.main(["list", "--session", sid_b, "--json"]) == 0
    rows_b = json.loads(capsys.readouterr().out)
    assert len(rows_b) == 1
    assert rows_b[0]["scope_id"] == sid_b

    for short_cmd in (["list", "--session", "4201EEBCCA45", "--json"], ["clear", "--session", "4201EEBCCA45"]):
        with pytest.raises(SystemExit) as exc_info:
            approvals.main(short_cmd)
        assert exc_info.value.code == 2
        assert "Ambiguous session ID" in capsys.readouterr().err

    for conflict_cmd in (["list", "--session", sid_a1, "--json"], ["clear", "--session", sid_a1]):
        with pytest.raises(SystemExit) as exc_info:
            approvals.main(conflict_cmd)
        assert exc_info.value.code == 2
        assert "conflicting session identities" in capsys.readouterr().err

    assert len(binding_a.service.session_store.load()) == 1
    assert len(binding_b.service.session_store.load()) == 1

    assert approvals.main(["clear", "--session", sid_b]) == 0
    capsys.readouterr()
    assert binding_b.service.session_store.load() == []
    assert len(binding_a.service.session_store.load()) == 1

    _remember_session_grant(tmp_path, config_b, sid_b, "echo session-b-2")
    atomic_write_owner_only_text(dir_a / "session.json.bak", json.dumps({"meta": {"session_id": sid_b}}))
    for target_conflict_cmd in (["list", "--session", sid_b, "--json"], ["clear", "--session", sid_b]):
        with pytest.raises(SystemExit) as exc_info:
            approvals.main(target_conflict_cmd)
        assert exc_info.value.code == 2
        assert "conflicting session identities" in capsys.readouterr().err
    assert len(binding_a.service.session_store.load()) == 1
    assert len(binding_b.service.session_store.load()) == 1


def test_cli_dual_dirs_reads_legacy_0644_session_metadata_without_grants(tmp_path, monkeypatch, capsys) -> None:
    import sys
    from pathlib import Path

    sid_a = "4201eebc-ca45-4328-8882-272f3d7c41cb"
    sid_b = "4201EEBC-CA45-4328-8882-272F3D7C41CC"

    config_a = tmp_path / "cfg_a"
    config_b = tmp_path / "cfg_b"
    config_main = tmp_path / "cfg_main"
    _setup_cli_env(tmp_path, monkeypatch, config_main)
    sessions_main = session_grants_path(config_main, "4201eebcca45").parent.parent
    sessions_main.mkdir(parents=True)

    binding_a = _remember_session_grant(tmp_path, config_a, sid_a, "echo session-a")
    dir_a = binding_a.service.session_store.path.parent
    atomic_write_owner_only_text(dir_a / "session.json", json.dumps({"meta": {"session_id": sid_a}}))

    dir_b = session_grants_path(config_b, sid_b).parent
    dir_b.mkdir(parents=True)
    for meta_name in ("session.json", "session.json.bak"):
        meta_path = dir_b / meta_name
        atomic_write_owner_only_text(meta_path, json.dumps({"meta": {"session_id": sid_b}}))
        if sys.platform != "win32":
            meta_path.chmod(0o644)

    original_iterdir = Path.iterdir

    def _dual_iterdir(self: Path):
        if self == sessions_main:
            return iter([dir_a, dir_b])
        return original_iterdir(self)

    monkeypatch.setattr(Path, "iterdir", _dual_iterdir)

    assert approvals.main(["list", "--session", sid_b, "--json"]) == 0
    assert json.loads(capsys.readouterr().out) == []
    assert len(binding_a.service.session_store.load()) == 1


@pytest.mark.parametrize("with_session_meta", [True, False])
@pytest.mark.parametrize("renamed_dir_name", ["4201eebcca45", "4201EEBCCA45"])
def test_cli_short_id_rejects_mismatched_session_folder_without_writing(
    tmp_path, monkeypatch, capsys, with_session_meta: bool, renamed_dir_name: str
) -> None:
    from chrys.service.approval.grant_store import ApprovalGrantStore

    sid_a = "11111111-1111-4111-8111-111111111111"
    sid_b_full = "4201EEBC-CA45-4328-8882-272F3D7C41CC"

    config_dir = tmp_path / "config"
    _setup_cli_env(tmp_path, monkeypatch, config_dir)
    binding_a = _remember_session_grant(tmp_path, config_dir, sid_a, "echo mismatch-a")
    dir_a = binding_a.service.session_store.path.parent
    if with_session_meta:
        atomic_write_owner_only_text(dir_a / "session.json", json.dumps({"meta": {"session_id": sid_a}, "state": {}}))

    renamed_dir = dir_a.parent / renamed_dir_name
    dir_a.rename(renamed_dir)
    grant_store = ApprovalGrantStore(renamed_dir / "approval-grants.json")
    stored_grants = grant_store.load()
    assert len(stored_grants) == 1
    grant_id_a = stored_grants[0]["id"]

    clear_calls: list[object] = []
    revoke_calls: list[object] = []
    orig_clear = ApprovalGrantStore.clear
    orig_revoke = ApprovalGrantStore.revoke

    def _spy_clear(self: ApprovalGrantStore, *args, **kwargs) -> bool:
        clear_calls.append(self.path)
        return orig_clear(self, *args, **kwargs)

    def _spy_revoke(self: ApprovalGrantStore, *args, **kwargs) -> bool:
        revoke_calls.append(self.path)
        return orig_revoke(self, *args, **kwargs)

    monkeypatch.setattr(ApprovalGrantStore, "clear", _spy_clear)
    monkeypatch.setattr(ApprovalGrantStore, "revoke", _spy_revoke)

    for selector in ("4201EEBCCA45", "4201eebcca45", sid_b_full):
        for argv in (
            ["list", "--session", selector, "--json"],
            ["revoke", grant_id_a, "--session", selector],
            ["clear", "--session", selector],
        ):
            with pytest.raises(SystemExit) as exc_info:
                approvals.main(argv)
            assert exc_info.value.code == 2
            assert "Session directory does not match requested session ID" in capsys.readouterr().err

    assert clear_calls == []
    assert revoke_calls == []
    assert grant_store.load() == stored_grants


def test_cli_ignores_invalid_grant_rows_for_identity_but_rejects_real_conflict(tmp_path, monkeypatch, capsys) -> None:
    sid_a = "4201eebc-ca45-4328-8882-272f3d7c41cb"
    sid_other = "4201EEBC-CA45-4328-8882-272F3D7C41CC"

    config_dir = tmp_path / "config"
    config_other = tmp_path / "cfg_other"
    _setup_cli_env(tmp_path, monkeypatch, config_dir)

    binding_a = _remember_session_grant(tmp_path, config_dir, sid_a, "echo valid-a")
    grants_path = binding_a.service.session_store.path
    dir_a = grants_path.parent
    atomic_write_owner_only_text(dir_a / "session.json", json.dumps({"meta": {"session_id": sid_a}, "state": {}}))

    valid_payload = json.loads(grants_path.read_text(encoding="utf-8"))
    incomplete_row = {"scope": "SESSION", "scope_id": sid_other}
    atomic_write_owner_only_text(
        grants_path,
        json.dumps({"version": 1, "rules": [*valid_payload["rules"], incomplete_row]}),
    )

    assert approvals.main(["list", "--session", sid_a, "--json"]) == 0
    rows = json.loads(capsys.readouterr().out)
    assert len(rows) == 1
    assert rows[0]["scope_id"] == sid_a
    grant_id_a = rows[0]["id"]

    assert approvals.main(["list", "--session", "4201EEBCCA45", "--json"]) == 0
    rows_short = json.loads(capsys.readouterr().out)
    assert len(rows_short) == 1
    assert rows_short[0]["id"] == grant_id_a

    with pytest.raises(SystemExit) as exc_info:
        approvals.main(["list", "--session", sid_other, "--json"])
    assert exc_info.value.code == 2
    assert "Session directory does not match requested session ID" in capsys.readouterr().err

    assert approvals.main(["revoke", grant_id_a, "--session", sid_a]) == 0
    capsys.readouterr()

    binding_a = _remember_session_grant(tmp_path, config_dir, sid_a, "echo valid-a-2")
    binding_other = _remember_session_grant(tmp_path, config_other, sid_other, "echo valid-other")
    rules_a = json.loads(grants_path.read_text(encoding="utf-8"))["rules"]
    rules_other = json.loads(binding_other.service.session_store.path.read_text(encoding="utf-8"))["rules"]
    atomic_write_owner_only_text(grants_path, json.dumps({"version": 1, "rules": [*rules_a, *rules_other]}))

    for selector in (sid_a, sid_other):
        for argv in (["list", "--session", selector, "--json"], ["clear", "--session", selector]):
            with pytest.raises(SystemExit) as exc_info:
                approvals.main(argv)
            assert exc_info.value.code == 2
            assert "conflicting session identities" in capsys.readouterr().err

    with pytest.raises(SystemExit) as exc_info:
        approvals.main(["list", "--session", "4201eebcca45", "--json"])
    assert exc_info.value.code == 2
    assert "Ambiguous session ID" in capsys.readouterr().err
    assert len(binding_a.service.rules()) == 2
    assert len(binding_a.service.session_store.load()) == 3


@pytest.mark.parametrize("damage_kind", ["state_list", "oversized_int", "deep_nesting"])
def test_cli_tolerates_damaged_backup_checkpoints_when_primary_is_valid(
    tmp_path, monkeypatch, capsys, damage_kind: str
) -> None:
    sid_a = "4201eebc-ca45-4328-8882-272f3d7c41cb"
    sid_other = "4201EEBC-CA45-4328-8882-272F3D7C41CC"

    config_dir = tmp_path / "config"
    _setup_cli_env(tmp_path, monkeypatch, config_dir)

    binding_a = _remember_session_grant(tmp_path, config_dir, sid_a, "echo valid-primary")
    dir_a = binding_a.service.session_store.path.parent
    atomic_write_owner_only_text(dir_a / "session.json", json.dumps({"meta": {"session_id": sid_a}, "state": {}}))

    if damage_kind == "state_list":
        damaged_payload = json.dumps({"meta": {"session_id": sid_other}, "state": []})
    elif damage_kind == "oversized_int":
        digits = "9" * (sys.get_int_max_str_digits() + 100)
        damaged_payload = f'{{"meta": {{"session_id": "{sid_other}"}}, "huge": {digits}}}'
    else:
        depth = sys.getrecursionlimit() + 500
        damaged_payload = ("[" * depth) + ("]" * depth)
    atomic_write_owner_only_text(dir_a / "session.json.bak", damaged_payload)

    assert approvals.main(["list", "--session", sid_a, "--json"]) == 0
    rows_full = json.loads(capsys.readouterr().out)
    assert len(rows_full) == 1
    assert rows_full[0]["scope_id"] == sid_a

    assert approvals.main(["list", "--session", "4201EEBCCA45", "--json"]) == 0
    rows_short = json.loads(capsys.readouterr().out)
    assert len(rows_short) == 1
    grant_id_a = rows_short[0]["id"]

    assert approvals.main(["revoke", grant_id_a, "--session", sid_a]) == 0
    capsys.readouterr()
    assert binding_a.service.session_store.load() == []

    _remember_session_grant(tmp_path, config_dir, sid_a, "echo valid-primary-2")
    assert len(binding_a.service.session_store.load()) == 1
    assert approvals.main(["clear", "--session", "4201EEBCCA45"]) == 0
    capsys.readouterr()
    assert binding_a.service.session_store.load() == []

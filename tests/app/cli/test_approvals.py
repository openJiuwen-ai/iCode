# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Remembered grants remain manageable across sessions and feature toggles."""

from __future__ import annotations

import errno
import json
import os
import subprocess
import sys
import textwrap
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import create_autospec

import pytest

import chrys.foundation.platform.files as platform_files
import chrys.service.approval.grant_store as grant_store
from chrys.app.cli import app, approvals
from chrys.app.cli.display import escaped
from chrys.foundation.branding import APP_COMMAND
from chrys.foundation.config.settings import resolve_sessions_dir
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.models.workspace import Workspace
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.files import Blocker, BlockerKind, SecureFileError, atomic_write_owner_only_text
from chrys.kernel.middleware import FunctionInvocationContext
from chrys.service.approval.grant_store import GRANTS_FILE, ApprovalGrantStore, session_grants_path
from chrys.service.approval.reuse import ApprovalReuseService
from chrys.service.approval.reuse_binding import ApprovalReuseBinding
from chrys.service.state.store import JsonFileStateStore
from chrys.service.tools.builtins.shell import ShellTools
from chrys.service.workspaces.registry import WorkspaceRegistry
from tests.support.paths import SRC_ROOT
from tests.support.symlinks import symlink_or_skip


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


def session_store(config_dir: Path, session_id: str) -> ApprovalGrantStore:
    """A store for one session folder, created on demand and separate from the fixture's."""
    path = session_grants_path(config_dir, session_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    return ApprovalGrantStore(path)


def remember_session_grant(grants, session_id: str) -> ApprovalGrantStore:
    """Remember one session grant for *session_id* and return the store holding it."""
    binding, candidate = grants
    store = session_store(binding.runtime.platform.config_dir, session_id)
    scoped = replace(candidate, context=replace(candidate.context, session_id=session_id))
    assert ApprovalReuseService(binding.service.store, store).remember(scoped, "EXACT_SESSION")
    return store


def stored_scopes(store: ApprovalGrantStore) -> list[str]:
    """The scopes a store still holds; an unreadable store reads as empty, as the CLI does."""
    return [row["scope"] for row in store.load()]


def session_folder(binding, name: str) -> Path:
    """The on-disk session folder called *name*, which need not be a session ID."""
    return resolve_sessions_dir(binding.runtime.platform.config_dir, create=False) / name


def no_session_clear_command(err: str) -> bool:
    """True when *err* offers no runnable ``clear --session`` command.

    The path-only branch names ``clear --session`` in prose, to say why it is not
    offered, so only the runnable form — program name included — can be a hint.
    """
    return f"{APP_COMMAND} approval clear --session" not in err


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


def test_cli_reports_an_unreadable_store_instead_of_an_empty_one(grants, capsys):
    binding, _ = grants
    atomic_write_owner_only_text(binding.service.store.path, "{")
    assert approvals.main(["list"]) == 1
    streams = capsys.readouterr()
    assert "No remembered approvals." not in streams.out
    assert "could not be read" in streams.err
    assert "clear --all" in streams.err
    assert approvals.main(["clear", "--all"]) == 0
    capsys.readouterr()  # consume the clear output so it cannot satisfy the next assertion
    assert approvals.main(["list"]) == 0
    assert "No remembered approvals." in capsys.readouterr().out


def test_cli_scopes_the_recovery_hint_for_a_broken_session_store(grants, capsys):
    binding, _ = grants
    healthy = remember_session_grant(grants, "abcdef012345")
    # A folder named after a full ID plus a suffix: `--session` strips the dash and
    # truncates to twelve characters, so the hint would address the healthy session
    # and leave the broken folder untouched.
    broken = session_folder(binding, "abcdef012345-backup")
    broken.mkdir(parents=True)
    atomic_write_owner_only_text(broken / GRANTS_FILE, "{")

    assert approvals.main(["list"]) == 1
    streams = capsys.readouterr()
    assert "No remembered approvals." not in streams.out
    assert "could not be read" in streams.err
    assert "clear --session abcdef012345" not in streams.err
    assert escaped(str(broken / GRANTS_FILE)) in streams.err
    assert stored_scopes(healthy) == ["SESSION"]


def test_cli_hint_for_a_round_tripping_session_name_repairs_that_store(grants, capsys):
    binding, _ = grants
    config_dir = binding.runtime.platform.config_dir
    # "sessiona" is the short folder of the fixture's "session-a", so the hint maps back.
    broken = session_grants_path(config_dir, "session-a")
    atomic_write_owner_only_text(broken, "{")
    other = remember_session_grant(grants, "abcdef012345")

    assert approvals.main(["list"]) == 1
    assert "clear --session sessiona" in capsys.readouterr().err
    assert approvals.main(["clear", "--session", "sessiona"]) == 0
    assert capsys.readouterr().out == "Cleared selected grants.\n"
    assert stored_scopes(ApprovalGrantStore(broken)) == []
    assert stored_scopes(other) == ["SESSION"]
    assert [rule.scope for rule in binding.service.rules()] == ["WORKDIR"]


def test_cli_does_not_offer_a_clear_that_case_variants_make_ambiguous(tmp_path, monkeypatch, capsys):
    """A short ID the filesystem resolves to two folders is not a usable repair hint."""
    from pathlib import Path

    config_dir = tmp_path / "config"
    _setup_cli_env(tmp_path, monkeypatch, config_dir)
    sessions_dir = resolve_sessions_dir(config_dir, create=False)
    lower = sessions_dir / "4201eebcca45"
    lower.mkdir(parents=True)
    atomic_write_owner_only_text(lower / GRANTS_FILE, "{")
    # A second real folder with the same name up to case lets the selector collide
    # exactly as it would on a case-sensitive filesystem.
    upper = tmp_path / "case-variant" / "4201EEBCCA45"
    upper.mkdir(parents=True)
    original_iterdir = Path.iterdir
    original_glob = Path.glob

    def dual_iterdir(self: Path):
        if self == sessions_dir:
            return iter([lower, upper])
        return original_iterdir(self)

    def dual_glob(self: Path, pattern: str):
        if self == sessions_dir and pattern == f"*/{GRANTS_FILE}":
            return iter([lower / GRANTS_FILE])
        return original_glob(self, pattern)

    monkeypatch.setattr(Path, "iterdir", dual_iterdir)
    monkeypatch.setattr(Path, "glob", dual_glob)

    assert approvals.main(["list"]) == 1
    err = capsys.readouterr().err
    assert no_session_clear_command(err)
    assert escaped(str(lower / GRANTS_FILE)) in err
    with pytest.raises(SystemExit) as error:
        approvals.main(["clear", "--session", "4201eebcca45"])
    assert error.value.code == 2
    assert "Ambiguous session ID" in capsys.readouterr().err
    assert (lower / GRANTS_FILE).read_text(encoding="utf-8") == "{"


@pytest.mark.parametrize("action", ["list", "clear"])
def test_cli_rejects_a_session_folder_that_maps_to_another_store(grants, capsys, action):
    binding, _ = grants
    healthy = remember_session_grant(grants, "abcdef012345")
    session_folder(binding, "abcdef012345-backup").mkdir(parents=True)
    with pytest.raises(SystemExit) as error:
        approvals.main([action, "--session", "abcdef012345-backup"])
    assert error.value.code == 2
    assert "Ambiguous session ID" in capsys.readouterr().err
    assert stored_scopes(healthy) == ["SESSION"]


@pytest.mark.parametrize("action", ["list", "clear"])
def test_cli_rejects_a_backup_selector_that_projects_to_a_broken_session(grants, capsys, action):
    """A suffix folder must not clear the broken store its short projection names."""
    binding, _ = grants
    original = session_folder(binding, "abcdef012345")
    original.mkdir(parents=True, exist_ok=True)
    atomic_write_owner_only_text(original / GRANTS_FILE, "{")
    before = (original / GRANTS_FILE).read_bytes()
    session_folder(binding, "abcdef012345-backup").mkdir(parents=True)

    with pytest.raises(SystemExit) as error:
        approvals.main([action, "--session", "abcdef012345-backup"])
    assert error.value.code == 2
    assert "Ambiguous session ID" in capsys.readouterr().err
    assert (original / GRANTS_FILE).read_bytes() == before


def test_cli_keeps_session_grants_when_a_shared_store_holds_a_directory(grants, capsys):
    binding, _ = grants
    healthy = remember_session_grant(grants, "abcdef012345")
    shared = binding.runtime.platform.config_dir / GRANTS_FILE
    shared.unlink()
    shared.mkdir()

    assert approvals.main(["list"]) == 1
    streams = capsys.readouterr()
    assert escaped(str(shared)) in streams.err
    assert "not a regular file" in streams.err
    assert "clear --all" not in streams.err

    assert approvals.main(["clear", "--all"]) == 1
    streams = capsys.readouterr()
    assert streams.out == ""
    assert "could not be cleared" in streams.err
    assert escaped(str(shared)) in streams.err
    assert shared.is_dir()
    assert stored_scopes(healthy) == ["SESSION"]


def test_cli_does_not_suggest_a_clear_when_the_lock_leaf_is_a_directory(grants, capsys):
    """The sidecar blocks every clear, so the hint must name the path instead."""
    binding, _ = grants
    shared = binding.runtime.platform.config_dir / GRANTS_FILE
    atomic_write_owner_only_text(shared, "{")
    leftover = shared.with_name(shared.name + ".lock")
    leftover.unlink(missing_ok=True)
    leftover.mkdir()
    try:
        assert approvals.main(["list"]) == 1
        err = capsys.readouterr().err
        assert escaped(str(shared)) in err
        assert "Fix or remove" in err
        assert "clear --all" not in err
        # The repair line names the sidecar, not the store: deleting the store here
        # would be harmless but would leave every clear failing.
        [fix] = [line for line in err.splitlines() if "Fix or remove" in line]
        # The path is the last token, so the end of the line delimits it: a directory
        # whose own name reads like prose cannot spill into the sentence before it.
        assert fix.endswith(escaped(str(leftover)))

        # And the command it declined to suggest really would have failed.
        assert approvals.main(["clear", "--all"]) == 1
        assert "could not be cleared" in capsys.readouterr().err
    finally:
        leftover.rmdir()


def test_cli_names_a_read_only_lock_as_the_blocker(grants, capsys):
    """The lock is opened ``O_RDWR``, so a read-only sidecar fails every clear.

    ``chmod`` sets the read-only attribute on Windows and the mode bits elsewhere,
    so the same call builds the blocker on every platform. A user who can write a
    mode-0400 file of their own — root in a container — sees no blocker at all, and
    the case is skipped rather than asserted against a permission that is not there.
    """
    binding, _ = grants
    shared = binding.runtime.platform.config_dir / GRANTS_FILE
    atomic_write_owner_only_text(shared, "{")
    store = ApprovalGrantStore(shared)
    lock = store.lock_path
    lock.write_bytes(b"")
    lock.chmod(0o400)
    if os.access(lock, os.W_OK):
        pytest.skip("this user may write a mode-0400 file, so the lock is not read-only")
    try:
        blocker = store.target_blocker()
        assert blocker is not None
        assert blocker.entry == lock
        assert "read-only" in blocker.reason
        assert blocker.kind is BlockerKind.ENTRY
        assert store.target_problem() == blocker.reason

        assert approvals.main(["list"]) == 1
        err = capsys.readouterr().err
        [fix] = [line for line in err.splitlines() if "Fix or remove" in line]
        assert fix.endswith(escaped(str(lock)))

        # The predicted failure is real: clearing this store reports the lock error.
        assert approvals.main(["clear", "--all"]) == 1
        assert store.clear_or_reason() is not None
    finally:
        lock.chmod(0o600)
        lock.unlink(missing_ok=True)


def test_cli_json_diagnostics_stay_parseable_when_a_store_is_unreadable(grants, capsys):
    binding, _ = grants
    shared = binding.runtime.platform.config_dir / GRANTS_FILE
    atomic_write_owner_only_text(shared, "{")

    assert approvals.main(["list", "--json"]) == 1
    streams = capsys.readouterr()
    assert [row["scope"] for row in json.loads(streams.out)] == ["SESSION"]
    diagnostics = [json.loads(line) for line in streams.err.splitlines() if line.strip()]
    assert [record["code"] for record in diagnostics] == ["approval_store_unreadable"]
    assert str(shared) in diagnostics[0]["error"]


def test_cli_reports_an_incomplete_revoke_lookup_as_json(grants, capsys):
    binding, _ = grants
    shared = binding.runtime.platform.config_dir / GRANTS_FILE
    atomic_write_owner_only_text(shared, "{")

    assert approvals.main(["revoke", "0" * 32, "--json"]) == 1
    diagnostics = [json.loads(line) for line in capsys.readouterr().err.splitlines() if line.strip()]
    # "Not found" would be a guess while a store that may hold the id went unread.
    assert [record["code"] for record in diagnostics] == [
        "approval_store_unreadable",
        "approval_grant_lookup_incomplete",
    ]


def test_cli_reports_an_unknown_revoke_id_as_json(grants, capsys):
    assert approvals.main(["revoke", "0" * 32, "--json"]) == 1
    out = capsys.readouterr()
    assert out.out == ""
    [record] = [json.loads(line) for line in out.err.splitlines() if line.strip()]
    assert record["code"] == "approval_grant_not_found"


@pytest.mark.skipif(os.name == "nt", reason="POSIX mode bits")
def test_cli_does_not_suggest_a_clear_that_cannot_be_written(grants, capsys):
    binding, _ = grants
    shared = binding.runtime.platform.config_dir / GRANTS_FILE
    atomic_write_owner_only_text(shared, "{")
    # A lock file already exists, so the failure below is the parent's permissions,
    # not the inability to create the sidecar.
    shared.with_name(shared.name + ".lock").write_bytes(b"")
    directory = shared.parent
    directory.chmod(0o500)
    try:
        assert approvals.main(["list"]) == 1
        streams = capsys.readouterr()
        assert "not writable" in streams.err or "cannot be opened" in streams.err
        assert "clear --all" not in streams.err
        # The obstacle is the parent, so the repair line must send the user there.
        # Deleting the store would change nothing: the parent is what refuses the entry,
        # and its other contents are not ours to suggest removing.
        [fix] = [line for line in streams.err.splitlines() if line.startswith(("Fix or remove", "Restore access"))]
        assert fix.startswith("Restore access")
        assert "remove" not in fix
        assert fix.endswith(escaped(str(directory)))
        assert escaped(str(shared)) not in fix

        assert approvals.main(["clear", "--all"]) == 1
        streams = capsys.readouterr()
        assert "could not be cleared:" in streams.err
        assert str(shared) in streams.err
        assert "Some approval stores could not be cleared." not in streams.err
    finally:
        directory.chmod(0o700)


def test_escaped_spells_a_backslash_so_a_spelled_escape_cannot_pass_for_it():
    damaged, healthy = "evil\nsession", "evil" + "\\" + "x0asession"

    assert escaped(damaged) == "evil\\x0asession"
    assert escaped(healthy) == "evil\\\\x0asession"
    assert escaped(damaged) != escaped(healthy)


def test_escaped_uses_eight_digits_above_the_bmp():
    """Four digits only span the BMP: a supplementary character needs its own width."""
    astral, bmp_then_digit = "\U000e0001", "\ue000" + "1"

    assert escaped(astral) == "\\U000e0001"
    assert escaped(bmp_then_digit) == "\\ue0001"
    assert escaped(astral) != escaped(bmp_then_digit)


def test_cli_reports_an_unsearchable_parent_instead_of_a_traceback(grants, capsys, monkeypatch):
    """An ancestor the walk cannot inspect must become a diagnostic, not a stack trace."""
    binding, _ = grants
    shared = binding.runtime.platform.config_dir / GRANTS_FILE
    atomic_write_owner_only_text(shared, "{")
    config_dir = shared.parent
    real_lstat = Path.lstat

    def unsearchable(self: Path):
        if self == config_dir:
            raise PermissionError(errno.EACCES, "Permission denied")
        return real_lstat(self)

    monkeypatch.setattr(Path, "lstat", unsearchable)

    assert approvals.main(["list"]) == 1
    err = capsys.readouterr().err
    assert "cannot be inspected" in err
    # The component exists but could not be stat'ed, so nothing tells us whether it is a
    # container: the advice must neither suggest removing it nor claim a plain chmod.
    [fix] = [line for line in err.splitlines() if line.startswith(("Fix or remove", "Restore access", "Check or"))]
    assert fix.startswith("Check or restore")
    assert "remove" not in fix
    # ``lstat`` answers EACCES for a name it may not look up, so the directory that
    # refused is the one above the component it named; pointing at that component
    # would describe a directory whose own permissions are fine.
    assert fix.endswith(escaped(str(config_dir.parent)))


def test_the_hint_never_probes_the_entry_the_preflight_already_classified(grants, monkeypatch):
    """A permission-denied parent must not be re-inspected to choose the wording.

    ``is_dir`` is False for a directory this process may not search, so a second probe
    would silently downgrade the advice to "remove" and invite deleting the config
    directory that holds the sessions.
    """
    binding, _ = grants
    shared = binding.runtime.platform.config_dir / GRANTS_FILE
    atomic_write_owner_only_text(shared, "{")
    config_dir = shared.parent
    real_lstat = Path.lstat

    def unsearchable(self: Path):
        if self == config_dir:
            raise PermissionError(errno.EACCES, "Permission denied")
        return real_lstat(self)

    monkeypatch.setattr(Path, "lstat", unsearchable)
    blocker = ApprovalGrantStore(shared).target_blocker()
    assert blocker is not None

    def second_probe(*_args, **_kwargs):
        raise AssertionError("second probe")

    monkeypatch.setattr(Path, "is_dir", second_probe)
    monkeypatch.setattr(Path, "is_symlink", second_probe)

    hint = approvals._repair_hint(blocker)
    assert hint.startswith("Check or restore")
    assert "remove" not in hint
    assert hint.endswith(str(blocker.entry))


def test_repair_hint_follows_the_kind_the_preflight_observed():
    """Each kind picks its own wording, and every form ends with the path."""
    entry = Path("/somewhere/x")

    container = approvals._repair_hint(Blocker("why", entry, BlockerKind.CONTAINER))
    assert container.startswith("Restore access")
    assert "remove" not in container

    unknown = approvals._repair_hint(Blocker("why", entry, BlockerKind.UNKNOWN))
    assert unknown.startswith("Check or restore")
    assert "remove" not in unknown

    # A link, a reparse point and a leftover entry are all replaced, not re-permissioned.
    for kind in (BlockerKind.LINK, BlockerKind.REPARSE, BlockerKind.ENTRY):
        assert approvals._repair_hint(Blocker("why", entry, kind)).startswith("Fix or remove")

    # A reparse point that holds data is not a link: the entry's own content is behind
    # it, so the advice may not propose removing it the way a link's does.
    holds_data = approvals._repair_hint(Blocker("why", entry, BlockerKind.REPARSE_DATA))
    assert holds_data.startswith("A reparse point holds data")
    assert not holds_data.startswith("Fix or remove")
    assert "lose" in holds_data
    for kind in BlockerKind:
        assert approvals._repair_hint(Blocker("why", entry, kind)).endswith(str(entry))


def test_json_diagnostics_survive_a_path_utf8_cannot_encode():
    """stderr is reconfigured with ``errors="replace"``, which would eat a surrogate.

    ``ensure_ascii=False`` hands the raw surrogate to that stream and each one becomes
    ``?``: the record still parses but no longer names the file. The fallback keeps the
    bytes ASCII so the original string comes back through ``json.loads``.
    """
    script = textwrap.dedent(
        """
        import sys
        sys.path.insert(0, sys.argv[1])
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
        from chrys.app.cli.headless import write_error
        path = "/tmp/sessions/evil\\udcff/approval-grants.json"
        write_error(f"Approval store could not be read: {path}", as_json=True, code="approval_store_unreadable")
        """
    )
    result = subprocess.run(
        [sys.executable, "-c", script, str(SRC_ROOT)],
        capture_output=True,
        stdin=subprocess.DEVNULL,
        check=True,
    )

    assert result.stderr.isascii(), result.stderr
    [record] = [json.loads(line) for line in result.stderr.splitlines() if line.strip()]
    assert record["error"].endswith("/tmp/sessions/evil\udcff/approval-grants.json")


@pytest.mark.skipif(os.name == "nt", reason="Windows file names cannot contain a newline")
def test_cli_keeps_a_real_newline_distinct_from_its_literal_spelling(grants, capsys):
    """``evil\\nfolder`` and ``evil\\x0afolder`` are two directories, so two repair lines.

    Both names are damaged stores, so the pair also proves the diagnostics stay one
    per store: collapsing them would drop a repair and leave that store unfixable.
    """
    binding, _ = grants
    newline_named = session_folder(binding, "evil\nfolder")
    literal_named = session_folder(binding, "evil" + "\\" + "x0afolder")
    for folder in (newline_named, literal_named):
        folder.mkdir(parents=True)
        atomic_write_owner_only_text(folder / GRANTS_FILE, "{")
    literal_before = (literal_named / GRANTS_FILE).read_bytes()

    assert approvals.main(["list"]) == 1
    err = capsys.readouterr().err
    repairs = [line for line in err.splitlines() if line.startswith("Repair ")]
    assert len(repairs) == 2
    # Spelling the backslash is what keeps the two apart; before that both said `\x0a`.
    assert len(set(repairs)) == 2
    assert escaped(str(newline_named / GRANTS_FILE)) in err
    assert escaped(str(literal_named / GRANTS_FILE)) in err
    assert (literal_named / GRANTS_FILE).read_bytes() == literal_before


def test_target_blocker_names_the_linked_directory_not_the_store(grants, capsys):
    """A link in the parent chain is repaired at the link, not at the file below it."""
    binding, _ = grants
    outside = Path(binding.runtime.platform.config_dir).parent / "linked-outside"
    outside.mkdir()
    atomic_write_owner_only_text(outside / GRANTS_FILE, "{")
    link = session_folder(binding, "linked-session")
    link.parent.mkdir(parents=True, exist_ok=True)
    symlink_or_skip(link, outside, target_is_directory=True)

    store = ApprovalGrantStore(link / GRANTS_FILE)
    blocker = store.target_blocker()
    assert blocker is not None
    assert "symbolic link" in blocker.reason
    assert blocker.entry.samefile(link)
    assert store.path != blocker.entry
    # A link is replaced or removed; permissions on what it points at cannot help.
    assert blocker.kind is BlockerKind.LINK

    assert approvals.main(["list"]) == 1
    # The link is the entry to remove even though it resolves to a directory: a hint
    # that refused to name it would leave the store unreachable for every future list.
    [fix] = [line for line in capsys.readouterr().err.splitlines() if "by hand" in line]
    assert fix.startswith("Fix or remove")
    assert fix.endswith(escaped(str(link)))


@pytest.mark.skipif(os.name == "nt", reason="Windows file names cannot contain a newline")
def test_cli_keeps_a_hostile_session_folder_name_on_one_line(grants, capsys):
    from chrys.app.cli.display import one_line

    assert "\n" not in one_line("evil\nfolder")
    binding, _ = grants
    broken = session_folder(binding, "evil\nfolder")
    broken.mkdir(parents=True)
    atomic_write_owner_only_text(broken / GRANTS_FILE, "{")

    assert approvals.main(["list"]) == 1
    err = capsys.readouterr().err
    # The log line the library writes itself is not part of the diagnostic block.
    lines = [line for line in err.splitlines() if line.strip() and "no grants reused" not in line]
    assert len(lines) == 3
    assert all("evil" in line for line in lines[1:])
    # Flattening the name changes it, so `--session` would address some other store.
    assert no_session_clear_command(err)


@pytest.mark.skipif(os.name == "nt", reason="Windows file names cannot contain a newline")
def test_cli_does_not_name_a_session_whose_flattened_name_is_another_store(grants, capsys):
    """``evil\\nfolder`` prints as ``evil\\ufffdfolder``: that is a different session."""
    from chrys.app.cli.display import escaped, one_line

    binding, _ = grants
    # A healthy session whose folder is exactly what the broken name flattens to.
    healthy = remember_session_grant(grants, "evil\ufffdfolder")
    broken = session_folder(binding, "evil\nfolder")
    broken.mkdir(parents=True)
    atomic_write_owner_only_text(broken / GRANTS_FILE, "{")
    before = healthy.path.read_bytes()
    assert one_line("evil\nfolder") == healthy.path.parent.name

    assert approvals.main(["list"]) == 1
    err = capsys.readouterr().err
    # The printed command would have repaired the healthy session and left the
    # broken one alone, so it must not be offered at all.
    assert no_session_clear_command(err)
    assert "cannot be written on one line" in err
    assert escaped(str(broken / GRANTS_FILE)) in err
    assert healthy.path.read_bytes() == before
    assert stored_scopes(healthy) == ["SESSION"]


def test_cli_does_not_name_a_session_whose_name_flattens_on_this_platform(grants, capsys):
    """``U+0085`` is legal in a Windows file name and still flattens onto another session.

    The newline tests above only run on POSIX, so without this case the guard that
    refuses a name ``one_line`` would change is never reached on Windows.
    """
    from chrys.app.cli.display import one_line

    binding, _ = grants
    broken_name = "evil\u0085folder"
    healthy = remember_session_grant(grants, "evil\ufffdfolder")
    broken = session_folder(binding, broken_name)
    try:
        broken.mkdir(parents=True)
    except OSError as error:
        pytest.skip(f"this platform rejects the control character in a file name: {error}")
    atomic_write_owner_only_text(broken / GRANTS_FILE, "{")
    before = healthy.path.read_bytes()
    # The premise: the printed name is the healthy session's folder.
    assert one_line(broken_name) == healthy.path.parent.name
    assert (
        approvals._session_hint_refusal(binding.runtime.platform.config_dir, broken_name, broken / GRANTS_FILE)
        == "the directory name cannot be written on one line"
    )

    assert approvals.main(["list"]) == 1
    err = capsys.readouterr().err
    assert no_session_clear_command(err)
    assert "cannot be written on one line" in err
    assert "not a session ID" not in err
    # `one_line` would print the damaged folder exactly like the healthy one, which
    # is readable and so has no diagnostic of its own. Spelling the character keeps
    # the two apart: `U+FFFD` then stands for the healthy name and nothing else.
    assert "evil\\x85folder" in err
    assert "\ufffd" not in err
    assert healthy.path.read_bytes() == before
    assert stored_scopes(healthy) == ["SESSION"]


def test_cli_refuses_a_session_name_that_needs_shell_quoting(grants, capsys):
    """``shlex.quote`` follows POSIX, so ``'evil b'`` splits in two under ``cmd.exe``."""
    binding, _ = grants
    broken = session_folder(binding, "evil b")
    broken.mkdir(parents=True)
    atomic_write_owner_only_text(broken / GRANTS_FILE, "{")
    config_dir = binding.runtime.platform.config_dir
    assert (
        approvals._session_hint_refusal(config_dir, "evil b", broken / GRANTS_FILE)
        == "the directory name would need shell quoting"
    )

    assert approvals.main(["list"]) == 1
    err = capsys.readouterr().err
    assert no_session_clear_command(err)
    assert "would need shell quoting" in err
    assert "Repair" in err
    assert escaped(str(broken / GRANTS_FILE)) in err

    # The refusal is the only thing standing between the user and a broken command:
    # the name does map back to this store, so every older check accepted it.
    assert session_grants_path(config_dir, "evil b") == broken / GRANTS_FILE


def test_windows_clear_target_verifies_the_owner_sid(grants, monkeypatch):
    binding, _ = grants
    store = binding.service.store
    opened: list[Path] = []

    def open_verified(path: Path) -> None:
        opened.append(path)

    monkeypatch.setattr(grant_store, "verify_owner_identity_path", open_verified)
    store._verify_windows_target(0)
    assert opened == [store.path]

    def deny(path: Path) -> None:
        raise SecureFileError(errno.EACCES, "denied")

    monkeypatch.setattr(grant_store, "verify_owner_identity_path", deny)
    with pytest.raises(SecureFileError, match="owner could not be verified"):
        store._verify_windows_target(0)

    # A directory is rejected on its attributes alone: opening it would only fail later.
    monkeypatch.setattr(grant_store, "verify_owner_identity_path", pytest.fail)
    with pytest.raises(SecureFileError, match="not a regular file"):
        store._verify_windows_target(0x10)


@pytest.mark.parametrize(
    ("attributes", "tag", "expected"),
    [
        (0x0400, 0x9000001A, BlockerKind.REPARSE_DATA),
        (0x0400, 0xA0000003, BlockerKind.REPARSE),
        (0x0010, None, BlockerKind.ENTRY),
    ],
)
def test_windows_clear_target_classifies_a_reparse_point_by_its_tag(grants, monkeypatch, attributes, tag, expected):
    """A cloud placeholder keeps its data behind the reparse point and must not be removed."""
    binding, _ = grants
    store = binding.service.store
    monkeypatch.setattr(grant_store, "verify_owner_identity_path", pytest.fail)

    with pytest.raises(SecureFileError) as error:
        store._verify_windows_target(attributes, tag)

    assert error.value.kind is expected


def test_target_blocker_reports_a_data_reparse_store_without_proposing_removal(grants, monkeypatch):
    """The read-only attribute cannot mask a placeholder: the hint says inspect, not remove."""
    binding, _ = grants
    store = binding.service.store

    class _Cloud:
        st_mode = 0o100600
        st_file_attributes = 0x0400 | 0x80
        st_reparse_tag = 0x9000001A
        st_uid = os.geteuid() if hasattr(os, "geteuid") else 0

    real_lstat = Path.lstat

    def cloud_lstat(self: Path):
        return _Cloud() if self == store.path else real_lstat(self)

    monkeypatch.setattr(Path, "lstat", cloud_lstat)
    monkeypatch.setattr(grant_store, "verify_owner_identity_path", pytest.fail)

    # The read-only attribute is real on disk, so `replace_blocker_target` would report
    # "File is read-only" first; only the target's own classification may replace it.
    store.path.chmod(0o444)
    try:
        blocker = store.target_blocker()
    finally:
        store.path.chmod(0o600)

    assert blocker is not None
    assert blocker.entry == store.path
    assert blocker.kind is BlockerKind.REPARSE_DATA
    hint = approvals._repair_hint(blocker)
    assert hint.startswith("A reparse point holds data")
    assert "Fix or remove" not in hint


def test_target_blocker_reports_a_junction_parent_before_a_data_reparse_leaf(grants):
    """A junction in the parent chain is the entry to fix, even when its leaf is a placeholder."""
    binding, _ = grants
    link = session_folder(binding, "junction-session")
    link.mkdir(parents=True, exist_ok=True)
    atomic_write_owner_only_text(link / GRANTS_FILE, "{")

    class _Cloud:
        st_mode = 0o100600
        st_file_attributes = 0x0400 | 0x80
        st_reparse_tag = 0x9000001A
        st_uid = os.geteuid() if hasattr(os, "geteuid") else 0

    junction = SimpleNamespace(st_mode=0o040700, st_file_attributes=0x0400, st_reparse_tag=0xA0000003)
    real_lstat = Path.lstat

    def fake_lstat(self: Path):
        if self == link:
            return junction
        if self == link / GRANTS_FILE:
            return _Cloud()
        return real_lstat(self)

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(Path, "lstat", fake_lstat)
        patch.setattr(platform_files, "_is_windows", lambda: True)
        # POSIX stat results carry no Windows attributes; ancestors that are not the
        # simulated junction must read as plain entries instead of raising AttributeError.
        patch.setattr(
            platform_files, "_windows_stat_file_attributes", lambda info: getattr(info, "st_file_attributes", 0)
        )
        blocker = ApprovalGrantStore(link / GRANTS_FILE).target_blocker()

    assert blocker is not None
    assert blocker.entry == link
    assert blocker.kind is BlockerKind.REPARSE
    hint = approvals._repair_hint(blocker)
    assert hint.startswith("Fix or remove")
    assert hint.endswith(str(link))
    assert str(link / GRANTS_FILE) not in hint


@pytest.mark.skipif(os.name == "nt", reason="POSIX mode bits")
@pytest.mark.parametrize(("data", "cleared"), [('{"version": 1, "rules": []}\n', True), ("{", False)])
def test_clearing_respects_a_read_only_directory_with_an_existing_lock(grants, data, cleared):
    binding, _ = grants
    store = binding.service.store
    atomic_write_owner_only_text(store.path, data)
    store.lock_path.write_bytes(b"")
    before = store.path.read_bytes()
    directory = store.path.parent
    directory.chmod(0o500)
    try:
        # An empty store needs no write, so a read-only parent and an existing lock
        # cannot fail it; a broken one must still report the failure.
        assert store.clear() is cleared
        assert store.path.read_bytes() == before
    finally:
        directory.chmod(0o700)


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

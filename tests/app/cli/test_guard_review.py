# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Startup boundaries from the second PR1 review, including negative controls."""

from __future__ import annotations

import json
import sys
from types import SimpleNamespace

import pytest

from chrys.app.cli import app, run
from chrys.foundation import guard
from chrys.foundation.config.settings import resolve_sessions_dir
from chrys.foundation.platform import get_platform
from chrys.foundation.util.session_ids import session_short_id
from chrys.service.workspaces.registry import WorkspaceRegistry
from tests.service.state._store_helpers import legacy_envelope
from tests.support.secure_files import plant_owner_only_bytes

_SESSION = "12345678-1234-4234-8234-123456789abc"


@pytest.fixture(autouse=True)
def _guard_state(monkeypatch):
    monkeypatch.setattr(guard, "_current", guard._NoGuard())
    monkeypatch.setattr(guard, "_launch_decision", None)


def _user_settings(text):
    path = get_platform().config_dir / "settings.yaml"
    path.parent.mkdir(parents=True, exist_ok=True)
    plant_owner_only_bytes(path, text.encode())


def _saved_session(tmp_path):
    saved = tmp_path / "saved"
    (saved / ".chrys").mkdir(parents=True)
    plant_owner_only_bytes(saved / ".chrys/settings.yaml", b"sandbox.files.enabled: true\n")
    envelope = legacy_envelope(_SESSION, primary_cwd=str(saved), working_dirs=[str(saved)], agent_profile="Code")
    plant_owner_only_bytes(resolve_sessions_dir() / f"{session_short_id(_SESSION)}.json", json.dumps(envelope).encode())
    return saved


@pytest.mark.parametrize("selector", [_SESSION, session_short_id(_SESSION)])
@pytest.mark.parametrize("command", [["run"], [], [app._TUI_SUBPROCESS_COMMAND]])
def test_guard_reads_restored_session_root_before_runtime(monkeypatch, tmp_path, selector, command):
    saved = _saved_session(tmp_path)
    _user_settings("workdir.config_enabled: true\n")
    decisions = []

    def install(argv, decision, config_dir):
        decisions.append(decision)
        return guard._NoGuard(guard.GuardStatus(state="active", requested=True))

    monkeypatch.setattr(guard, "_load_plugin", lambda: SimpleNamespace(install=install))
    app._enable_sandbox([*command, "--session", selector])
    assert len(decisions) == 1
    assert decisions[0].source == "workdir"
    assert decisions[0].launch_roots[0] == str(saved)


def test_explicit_run_directory_overrides_saved_session_root(monkeypatch, tmp_path):
    _saved_session(tmp_path)
    selected = tmp_path / "selected"
    selected.mkdir()
    _user_settings("workdir.config_enabled: true\n")
    app._enable_sandbox(["run", "-s", _SESSION, "-C", str(selected)])
    assert guard.status().requested is False


def test_registered_workspace_overrides_stale_session_directory(monkeypatch, tmp_path):
    _saved_session(tmp_path)
    selected = tmp_path / "current-workspace"
    (selected / ".chrys").mkdir(parents=True)
    plant_owner_only_bytes(selected / ".chrys/settings.yaml", b"sandbox.files.enabled: true\n")
    registry = WorkspaceRegistry()
    workspace = registry.create(name="Moved", primary=str(selected))
    registry.set_session_workspace(_SESSION, workspace.id)
    _user_settings("workdir.config_enabled: true\n")
    decisions = []

    def install(argv, decision, config_dir):
        decisions.append(decision)
        return guard._NoGuard(guard.GuardStatus(state="active", requested=True))

    monkeypatch.setattr(guard, "_load_plugin", lambda: SimpleNamespace(install=install))
    app._enable_sandbox(["run", "-s", _SESSION])
    assert len(decisions) == 1
    assert decisions[0].launch_roots[0] == str(selected)


@pytest.mark.parametrize(
    "argv",
    [
        ["run", "--help"],
        ["--sandbox", "--version"],
        ["--sandbox", "--help"],
        ["workflow", "list"],
        ["workflow"],
        ["workflows", "--json"],
        ["workflow", "validate", "--help"],
        ["acp", "--help"],
    ],
)
def test_information_commands_do_not_require_guard(monkeypatch, argv):
    _user_settings("sandbox.files.enabled: true\n")

    def missing():
        raise LookupError("test guard unavailable")

    monkeypatch.setattr(guard, "_load_plugin", missing)
    assert app._enable_sandbox(argv) == guard.strip_flags(argv)[0]
    assert guard.status().requested is False


@pytest.mark.parametrize(
    "argv",
    [
        ["workflow", "validate", "example.py"],
        ["workflow", "run", "example"],
        ["run", "-a", "Code", "--", "--help"],
        ["workflow", "run", "example", "--input=--help"],
    ],
)
def test_execution_commands_and_help_text_payload_still_require_guard(monkeypatch, argv):
    _user_settings("sandbox.files.enabled: true\n")

    def missing():
        raise LookupError("test guard unavailable")

    monkeypatch.setattr(guard, "_load_plugin", missing)
    with pytest.raises(SystemExit) as stopped:
        app._enable_sandbox(argv)
    assert stopped.value.code == guard.EXIT_UNAVAILABLE


def test_restored_workdir_unavailable_guard_warns_before_dispatch(monkeypatch, tmp_path, capsys):
    _saved_session(tmp_path)
    _user_settings("workdir.config_enabled: true\n")

    def missing():
        raise LookupError("test guard unavailable")

    monkeypatch.setattr(guard, "_load_plugin", missing)

    def runtime(argv):
        assert guard.status().requested is True
        assert "NOT active" in capsys.readouterr().err
        return 0

    monkeypatch.setattr(run, "main", runtime)
    monkeypatch.setattr(sys, "argv", ["icode", "run", "-s", _SESSION, "-a", "Code", "hello"])
    assert app.main() == 0


def test_real_headless_restore_keeps_saved_directory_policy(monkeypatch, tmp_path, capsys):
    from chrys.service.state.store import JsonFileStateStore
    from tests.support.workspace_engine import mock_headless_workspace_restore

    saved = _saved_session(tmp_path)
    _user_settings("workdir.config_enabled: true\n")
    store = JsonFileStateStore()
    client = mock_headless_workspace_restore(monkeypatch, store)

    def missing():
        raise LookupError("test guard unavailable")

    monkeypatch.setattr(guard, "_load_plugin", missing)
    monkeypatch.setattr(sys, "argv", ["icode", "run", "-s", _SESSION, "-a", "Headless", "hello", "--json"])
    assert app.main() == 0
    output = capsys.readouterr()
    assert json.loads(output.out)["result"] == "done"
    assert "sandbox requested but NOT active" in output.err
    assert guard.status().requested is True
    assert len(client.call_history) == 1
    restored = store.resolve_startup_session_sync(_SESSION)
    assert restored is not None and restored.primary_cwd == str(saved)
    assert "hello" in client.call_history[0][0][0].text


def test_startup_session_lookup_creates_no_threads(monkeypatch, tmp_path):
    import threading

    saved = _saved_session(tmp_path)

    def no_threads(self):
        raise AssertionError("guard lookup must precede runtime threads")

    monkeypatch.setattr(threading.Thread, "start", no_threads)
    assert app._sandbox_launch_roots(["run", "-s", _SESSION]) == [str(saved)]


@pytest.mark.parametrize("selector", ["not-a-session", "00000000-0000-4000-8000-000000000000"])
def test_invalid_restore_does_not_guess_terminal_policy(monkeypatch, tmp_path, selector):
    _saved_session(tmp_path)
    assert app._sandbox_launch_roots(["run", "-s", selector]) == []


def test_tui_restore_uses_saved_root_even_with_launch_directory(tmp_path):
    saved = _saved_session(tmp_path)
    assert app._sandbox_launch_roots(["-s", _SESSION, "-C", str(tmp_path)]) == [str(saved)]


def test_explicit_workspace_takes_precedence_over_session(tmp_path):
    _saved_session(tmp_path)
    selected = tmp_path / "explicit"
    selected.mkdir()
    WorkspaceRegistry().create(name="Explicit", primary=str(selected))
    assert app._sandbox_launch_roots(["run", "-s", _SESSION, "--workspace", "Explicit"])[0] == str(selected)


@pytest.mark.parametrize("prefix", [["--sandbox"], ["--no-sandbox"], ["--sandbox-on-unavailable=warn"]])
def test_run_directory_precedence_survives_leading_guard_flags(tmp_path, prefix):
    _saved_session(tmp_path)
    selected = tmp_path / "retarget"
    selected.mkdir()
    assert app._sandbox_launch_roots([*prefix, "run", "-s", _SESSION, "-C", str(selected)]) == [str(selected)]


@pytest.mark.parametrize("flag", ["--sess", "--se", "--s"])
def test_guard_matches_run_parser_session_abbreviations(tmp_path, flag):
    saved = _saved_session(tmp_path)
    args = [flag, _SESSION, "-a", "Headless", "hello"]
    assert run.build_parser().parse_args(args).session == _SESSION
    assert app._sandbox_launch_roots(["run", *args]) == [str(saved)]

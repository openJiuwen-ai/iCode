# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Startup boundaries from the second PR1 review, including negative controls."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from chrys.app.cli import app, run
from chrys.foundation import guard
from chrys.foundation.config.settings import resolve_sessions_dir
from chrys.foundation.platform import get_platform
from chrys.foundation.sandbox import startup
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

    monkeypatch.setattr(guard, "_load_process_guard", lambda: SimpleNamespace(install=install))
    app._enable_sandbox([*command, "--session", selector])
    assert len(decisions) == 1
    assert decisions[0].source == "workdir"
    assert decisions[0].launch_roots[0] == str(saved)


@pytest.mark.parametrize("target", [".", "demo.py", None], ids=["dot", "file", "absolute-folder"])
def test_workflow_validate_starts_guard_in_launch_folder(monkeypatch, tmp_path, target):
    # The native integration test reuses an installed guard. Exercise the
    # first startup decision independently for every target spelling.
    folder = tmp_path / "demo"
    folder.mkdir()
    (folder / "demo.py").touch()
    monkeypatch.chdir(folder)
    cwd = str(Path.cwd())
    command = ["workflow", "validate", target if target is not None else cwd]
    launches = []

    def install(argv, decision, config_dir):
        launches.append((argv, decision.source, decision.launch_roots))
        return guard._NoGuard(guard.GuardStatus(state="active", requested=True))

    monkeypatch.setattr(guard, "_load_process_guard", lambda: SimpleNamespace(install=install))
    assert app._enable_sandbox([*command, "--sandbox", "--json"]) == [*command, "--json"]
    assert launches == [([*command, "--json"], "cli", (cwd,))]


@pytest.mark.parametrize("command", ["plugin", "plugins"])
def test_plugin_probe_sandbox_json(monkeypatch, command, capsys):
    _user_settings("sandbox.files.enabled: true\n")

    def missing():
        raise LookupError("test guard unavailable")

    monkeypatch.setattr(guard, "_load_process_guard", missing)
    with pytest.raises(SystemExit):
        app._enable_sandbox([command, "--", "test", "acme/kit", "mcp/git", "--json"])
    assert json.loads(capsys.readouterr().err)["code"] == "sandbox_unavailable"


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

    monkeypatch.setattr(guard, "_load_process_guard", lambda: SimpleNamespace(install=install))
    app._enable_sandbox(["run", "-s", _SESSION])
    assert len(decisions) == 1
    assert decisions[0].launch_roots[0] == str(selected)


@pytest.mark.parametrize(
    "argv",
    [
        ["run", "--help"],
        ["run", "-qh"],
        ["run", "-hello"],
        ["workflow", "run", "-hq"],
        ["--sandbox", "--version"],
        ["--sandbox", "--help"],
        ["workflow", "list"],
        ["plugin", "install", "kit", "--scope", "user"],
        ["plugins", "inspect", "kit"],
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

    monkeypatch.setattr(guard, "_load_process_guard", missing)
    assert app._enable_sandbox(argv) == startup.strip_flags(argv)[0]
    assert guard.status().requested is False


@pytest.mark.parametrize(
    "argv",
    [
        ["workflow", "validate", "example.py"],
        ["plugin", "test", "acme/kit", "mcp/git"],
        ["plugins", "--", "test", "acme/kit", "workflow/review"],
        ["workflow", "run", "example"],
        ["run", "-a", "Code", "--", "--help"],
        ["run", "-qahelp", "--", "-qh"],
        ["workflow", "--", "run", "--", "-qh"],
        ["workflow", "run", "example", "--input=--help"],
    ],
)
def test_execution_commands_and_help_text_payload_still_require_guard(monkeypatch, argv):
    _user_settings("sandbox.files.enabled: true\n")

    def missing():
        raise LookupError("test guard unavailable")

    monkeypatch.setattr(guard, "_load_process_guard", missing)
    with pytest.raises(SystemExit) as stopped:
        app._enable_sandbox(argv)
    assert stopped.value.code == guard.EXIT_UNAVAILABLE


def test_restored_workdir_unavailable_guard_warns_before_dispatch(monkeypatch, tmp_path, capsys):
    _saved_session(tmp_path)
    _user_settings("workdir.config_enabled: true\n")

    def missing():
        raise LookupError("test guard unavailable")

    monkeypatch.setattr(guard, "_load_process_guard", missing)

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

    monkeypatch.setattr(guard, "_load_process_guard", missing)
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


@pytest.mark.parametrize(
    "args",
    [
        ["-a", "Headless", "hello", "-qC", "selected"],
        ["-qaCode", "hello", "-C", "selected"],
        ["-qmModel", "-a", "Headless", "hello", "-C", "selected"],
        ["-qtfile", "-a", "Headless", "-C", "selected"],
        ["-a", "Headless", "hello", "-qqCselected"],
    ],
)
def test_quiet_workdir_cluster_uses_selected_directory(monkeypatch, tmp_path, args):
    monkeypatch.chdir(tmp_path)
    parsed = run.build_parser().parse_args(args)
    assert parsed.quiet and parsed.cwd == "selected"
    assert app._sandbox_launch_roots(["run", *args]) == [str(tmp_path / parsed.cwd)]


@pytest.mark.parametrize(
    "argv",
    [
        ["run", "-qs", _SESSION, "-a", "Headless", "hello"],
        ["workflow", "run", "demo", f"-qs{_SESSION}"],
        ["workflows", "--", "run", "demo", "-qs", _SESSION, "--json"],
    ],
)
def test_quiet_session_cluster_uses_saved_policy(monkeypatch, tmp_path, argv):
    from chrys.app.cli import workflow

    saved = _saved_session(tmp_path)
    _user_settings("workdir.config_enabled: true\n")
    parser = run.build_parser() if argv[0] == "run" else workflow.build_parser()
    parsed = parser.parse_args(argv[1:])
    assert parsed.quiet and parsed.session == _SESSION
    decisions = []

    def install(args, decision, config_dir):
        decisions.append(decision)
        return guard._NoGuard(guard.GuardStatus(state="active", requested=True))

    monkeypatch.setattr(guard, "_load_process_guard", lambda: SimpleNamespace(install=install))
    dispatched = app._enable_sandbox(argv)
    assert parser.parse_args(dispatched[1:]) == parsed
    assert len(decisions) == 1
    assert decisions[0].source == "workdir"
    assert decisions[0].launch_roots == (str(saved),)
    assert decisions[0].json_stderr is parsed.json


@pytest.mark.parametrize("requested", [False, True, None], ids=["off", "on", "missing"])
def test_tui_bootstrap_uses_saved_session_policy(monkeypatch, tmp_path, requested):
    from chrys.app.tui import app as tui
    from chrys.foundation.config.settings_store import load_settings
    from chrys.orchestration import startup as runtime

    _user_settings("workdir.config_enabled: true\n")
    saved = _saved_session(tmp_path)
    launch = tmp_path / "launch"
    (launch / ".chrys").mkdir(parents=True)
    if not requested:
        (saved / ".chrys/settings.yaml").rename(launch / ".chrys/settings.yaml")
    selector = session_short_id(_SESSION) if requested is not None else "aaaaaaaabbbb"
    monkeypatch.chdir(launch)

    def install(argv, decision, config_dir):
        return guard._NoGuard(guard.GuardStatus(state="active", requested=True))

    class Bootstrapped(Exception):
        pass

    def bootstrap(*, workdir):
        assert workdir == (saved if requested is not None else None)
        assert load_settings(workdir=workdir).settings.sandbox_selection().enabled is bool(requested)
        raise Bootstrapped

    monkeypatch.setattr(guard, "_load_process_guard", lambda: SimpleNamespace(install=install))
    monkeypatch.setattr(runtime, "bootstrap_runtime", bootstrap)
    monkeypatch.setattr(runtime, "configure_utf8_stdio", lambda: None)
    monkeypatch.setattr(tui, "configure_debug_logging", lambda _path: None)
    monkeypatch.setattr(tui, "stop_debug_logging", lambda _handle: None)
    monkeypatch.setattr("chrys.app.tui.screens.logs.install_log_handler", lambda: None)
    monkeypatch.setattr(sys, "argv", ["icode", "-s", selector])
    with pytest.raises(Bootstrapped):
        app.main()
    assert guard.status().requested is bool(requested)

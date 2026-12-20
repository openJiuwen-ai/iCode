# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""``icode`` hands the sandbox to ``chrys.foundation.guard`` before anything else runs."""

from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from chrys.app.cli import app, headless
from chrys.foundation import guard
from chrys.foundation.sandbox import startup


@pytest.fixture(autouse=True)
def _restore_guard() -> Any:
    installed = guard.current()
    yield
    guard.set_current(installed)


def test_a_command_that_runs_an_agent_starts_the_guard_first(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    started: list[list[str]] = []

    def install(argv: list[str], decision: guard.Decision, config_dir: Path) -> guard.Guard:
        started.append(argv)
        return guard._NoGuard(guard.GuardStatus(state="active", requested=True))

    monkeypatch.setattr(guard, "_load_process_guard", lambda: SimpleNamespace(install=install))
    monkeypatch.setattr(guard, "_config_dir", lambda: tmp_path)
    assert app._enable_sandbox(["run", "--sandbox", "-a", "Code", "hi"]) == ["run", "-a", "Code", "hi"]
    assert started == [["run", "-a", "Code", "hi"]]
    assert guard.status().state == "active"


def test_icode_sandbox_goes_to_the_builtin_cli(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[list[str]] = []
    from chrys.app.cli import sandbox

    monkeypatch.setattr(sandbox, "main", lambda argv: seen.append(argv) or 7)
    monkeypatch.setattr(sys, "argv", ["icode", "sandbox", "status", "--json"])
    assert app.main() == 7
    assert seen == [["status", "--json"]]


@pytest.mark.parametrize("args, code", [(["--help"], 0), (["status", "--help"], 0), (["status", "--limit", "-1"], 2)])
def test_sandbox_parser_exits_before_runtime_bootstrap(
    monkeypatch: pytest.MonkeyPatch, args: list[str], code: int
) -> None:
    from chrys.orchestration import startup as runtime

    assert "  sandbox " in app.build_parser().format_help()
    monkeypatch.setattr(runtime, "bootstrap_runtime", lambda **kwargs: pytest.fail("unexpected settings bootstrap"))
    monkeypatch.setattr(sys, "argv", ["icode", "sandbox", *args])
    with pytest.raises(SystemExit) as exit_info:
        app.main()
    assert exit_info.value.code == code


def test_a_headless_run_says_whether_it_is_sandboxed(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    guard.set_current(guard._NoGuard(guard.GuardStatus(state="active", requested=True, mechanism="Landlock ABI 4")))
    headless.report_sandbox()
    assert capsys.readouterr().err == "Sandbox: active (Landlock ABI 4)\n"
    guard.set_current(guard._NoGuard())
    headless.report_sandbox()
    assert capsys.readouterr().err == ""


@pytest.mark.parametrize("flag", ["--sandbox", "--no-sandbox"])
@pytest.mark.parametrize("before", [False, True])
def test_serve_passes_sandbox_choice_to_sessions_without_confining_server(monkeypatch, flag, before):
    import shlex

    from chrys.app.cli import serve

    def forbidden(argv, *, config_dir=None, resolve_launch_roots=None):
        raise AssertionError("the HTTP server must not initialize a session guard")

    monkeypatch.setattr(guard, "install_at_startup", forbidden)
    argv = [flag, "serve"] if before else ["serve", flag]
    rest = app._enable_sandbox(argv)
    args = serve.build_parser().parse_args(rest[1:])
    child = shlex.split(serve.build_tui_command(args.session, sandbox=args.sandbox))
    _, decision = guard.decide(child, Path("/nonexistent"), env={})
    assert decision.source == "cli"
    assert decision.enabled is (flag == "--sandbox")


def test_run_json_emits_valid_json_for_sandbox_status_and_startup_errors(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    import json

    from tests.support.secure_files import plant_owner_only_bytes

    guard.set_current(guard._NoGuard(guard.GuardStatus(state="active", requested=True, mechanism="Seatbelt")))
    headless.report_sandbox(as_json=True)
    status_lines = [line for line in capsys.readouterr().err.splitlines() if line.strip()]
    assert len(status_lines) == 1
    status_payload = json.loads(status_lines[0])
    assert status_payload["sandbox"]["state"] == "active"
    assert "Sandbox: active" in status_payload["message"]

    guard.set_current(guard._NoGuard())
    monkeypatch.setattr(guard, "_load_process_guard", lambda: (_ for _ in ()).throw(LookupError("missing guard")))
    with pytest.raises(SystemExit) as refused:
        guard.install_at_startup(["run", "--json", "--sandbox", "hi"], config_dir=tmp_path)
    assert refused.value.code == guard.EXIT_UNAVAILABLE
    refused_lines = [line for line in capsys.readouterr().err.splitlines() if line.strip()]
    assert len(refused_lines) == 1
    refused_payload = json.loads(refused_lines[0])
    assert refused_payload["code"] == "sandbox_unavailable"
    assert "missing guard" in refused_payload["error"]

    plant_owner_only_bytes(tmp_path / "settings.yaml", b"sandbox.backend: invalid\nsandbox.enabled: true\n")
    with pytest.raises(SystemExit) as bad_cfg:
        guard.install_at_startup(["run", "--json", "hi"], config_dir=tmp_path)
    assert bad_cfg.value.code == guard.EXIT_UNAVAILABLE
    cfg_lines = [line for line in capsys.readouterr().err.splitlines() if line.strip()]
    assert len(cfg_lines) == 1
    assert json.loads(cfg_lines[0])["code"] == "sandbox_config_error"

    with pytest.raises(SystemExit) as bad_flag:
        guard.install_at_startup(["run", "--json", "--sandbox-on-unavailable=bogus", "hi"], config_dir=tmp_path)
    assert bad_flag.value.code == 2
    flag_lines = [line for line in capsys.readouterr().err.splitlines() if line.strip()]
    assert len(flag_lines) == 1
    assert json.loads(flag_lines[0])["code"] == "sandbox_config_error"


def test_run_json_emits_valid_json_when_installed_bootstrap_fails_or_warns(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    import json

    from chrys.foundation.sandbox.process import bootstrap
    from chrys.foundation.sandbox.process import guard as sandbox_guard
    from tests.support.secure_files import plant_owner_only_bytes

    guard.set_current(guard._NoGuard())
    monkeypatch.delenv(guard.ENV_INHERITED, raising=False)
    monkeypatch.setattr(bootstrap.sandbox_client, "runtime", lambda: None)
    monkeypatch.setattr(guard, "_load_process_guard", lambda: sandbox_guard)
    monkeypatch.setattr(bootstrap.confine, "available", lambda: (False, "kernel confinement unavailable"))

    with pytest.raises(SystemExit) as refused:
        guard.install_at_startup(["run", "--json", "--sandbox", "hi"], config_dir=tmp_path)
    assert refused.value.code == guard.EXIT_UNAVAILABLE
    refused_lines = [line for line in capsys.readouterr().err.splitlines() if line.strip()]
    assert len(refused_lines) == 1
    payload = json.loads(refused_lines[0])
    assert payload["code"] == "sandbox_unavailable"
    assert "kernel confinement unavailable" in payload["error"]

    workdir = tmp_path / "repo"
    (workdir / ".chrys").mkdir(parents=True)
    plant_owner_only_bytes(tmp_path / "settings.yaml", b"workdir.config_enabled: true\n")
    plant_owner_only_bytes(workdir / ".chrys" / "settings.yaml", b"sandbox.files.enabled: false\n")
    guard.set_current(guard._NoGuard())
    guard.install_at_startup(
        ["run", "--json", "--sandbox", "--sandbox-on-unavailable=warn", "-C", str(workdir), "hi"],
        config_dir=tmp_path,
    )
    warn_lines = [line for line in capsys.readouterr().err.splitlines() if line.strip()]
    assert len(warn_lines) == 2
    parsed = [json.loads(line) for line in warn_lines]
    assert parsed[0]["code"] == "sandbox_workdir_off_ignored"
    assert parsed[1]["code"] == "sandbox_unavailable"


@pytest.mark.parametrize("command", ["workflow", "workflows"])
def test_workflow_sandbox_json(command: str, monkeypatch, tmp_path, capsys):
    import json

    from chrys.app.cli import workflow

    guard.set_current(guard._NoGuard(guard.GuardStatus(state="active", requested=True)))

    async def complete(args):
        return 0

    monkeypatch.setattr(workflow, "_run_command", complete)
    assert workflow.main(["run", "example", "--json"]) == 0
    assert json.loads(capsys.readouterr().err)["sandbox"]["state"] == "active"
    guard.set_current(guard._NoGuard())
    for action in ("run", "validate"):
        with pytest.raises(SystemExit):
            guard.install_at_startup(
                [command, action, "example", "--json", "--sandbox-on-unavailable=invalid"], config_dir=tmp_path
            )
        assert json.loads(capsys.readouterr().err)["code"] == "sandbox_config_error"


def test_missing_launch_directory_with_relative_selector(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    def missing() -> str:
        raise FileNotFoundError

    # Windows resolves relative paths via GetFullPathNameW without calling
    # os.getcwd(). Simulate the failure at both OS entry points.
    abspath = guard.os.path.abspath

    def resolve(path: str) -> str:
        if not guard.os.path.isabs(path):
            raise FileNotFoundError
        return abspath(path)

    with monkeypatch.context() as patch:
        patch.setattr(guard.os, "getcwd", missing)
        patch.setattr(guard.os.path, "abspath", resolve)
        assert startup.launch_dirs([]) == []
        assert startup.launch_dirs(["-C", "project"]) == []
        assert startup.launch_dirs(["--workdir=project"]) == []
        assert startup.launch_dirs(["-C", str(tmp_path)]) == [str(tmp_path)]


@pytest.mark.parametrize(
    "failure,expected",
    [("unsupported", 2), ("exit", 1), ("timeout", 1), ("invalid", 1), ("incomplete", 1), ("io", 1)],
)
def test_sandbox_probe_json_reports_failures(monkeypatch, tmp_path, capsys, failure, expected):
    import json
    import subprocess
    from argparse import Namespace
    from unittest.mock import create_autospec

    from chrys.app.cli import sandbox

    monkeypatch.setattr(sandbox.confine, "available", lambda: (failure != "unsupported", "test"))
    monkeypatch.setattr(sandbox.policy, "home", lambda: str(tmp_path))
    run = create_autospec(subprocess.run)
    if failure == "timeout":
        run.side_effect = subprocess.TimeoutExpired("probe", 120)
    elif failure == "io":
        run.side_effect = OSError("cannot start")
    else:
        stdout = {"invalid": "{truncated", "incomplete": "{}"}.get(failure, "")
        run.return_value = subprocess.CompletedProcess(["probe"], int(failure == "exit"), stdout, "failed")
    monkeypatch.setattr(sandbox.subprocess, "run", run)
    assert sandbox._probe(Namespace(json=True)) == expected
    payload = json.loads(capsys.readouterr().out)
    assert payload["code"] == ("probe_invalid" if failure == "incomplete" else f"probe_{failure}")
    assert payload["error"]
    assert not list(tmp_path.glob(".icode-sandbox-probe-*"))

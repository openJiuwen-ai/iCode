# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The user file selects protection through the actual CLI startup and Shell tool."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from tests.support.secure_files import plant_owner_only_bytes

from .conftest import needs_kernel

_CHILD = r"""
import asyncio, json, os, sys
from pathlib import Path
from chrys.foundation import guard
work, secret, flag = sys.argv[1:]
argv = ([flag] if flag else []) + ["-C", work, "run", "test"]
rest, status = guard.install_at_startup(argv)
from chrys.foundation.config.settings_store import load_settings
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.service.tools.builtins.shell import ShellTools
from chrys.foundation.config.process_env import freeze_process_env
freeze_process_env()
settings = load_settings().settings
selection = guard.runtime_selection(settings.sandbox_selection())
result = {"active": guard.current().active, "backend": selection.backend, "enabled": selection.enabled}
try:
    result["private_read"] = Path(secret).read_text()
except PermissionError:
    result["private_read"] = "denied"
async def main():
    tool = ShellTools(SessionEnvironment.capture(), settings=settings)
    result["shell"] = await tool.execute("printf unified-ok | cat > result; cat result", reason="acceptance")
    result["exit"] = await tool.execute("exit 7", reason="acceptance")
asyncio.run(main())
print("@@RESULT@@" + json.dumps(result))
"""


def _launch(tmp_path: Path, configuration: bytes, flag: str = "") -> subprocess.CompletedProcess[str]:
    home = tmp_path / "home"
    work = home / "workspace"
    work.mkdir(parents=True)
    config = home / ".chrys"
    config.mkdir()
    plant_owner_only_bytes(config / "settings.yaml", configuration)
    secret = home / "secret"
    secret.write_text("private", encoding="utf-8")
    env = {key: value for key, value in os.environ.items() if not key.startswith("CHRYS_")}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), CHRYS_OTEL="0")
    return subprocess.run(
        [sys.executable, "-c", _CHILD, str(work), str(secret), flag],
        cwd=work,
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=45,
        check=False,
    )


@needs_kernel
@pytest.mark.parametrize("flag,enabled", [("", True), ("--no-sandbox", False)])
def test_common_user_configuration_controls_real_process_and_shell(tmp_path: Path, flag: str, enabled: bool) -> None:
    done = _launch(tmp_path, b"sandbox:\n  backend: process\n  enabled: true\n", flag)
    assert done.returncode == 0, done.stdout + done.stderr
    records = [line.removeprefix("@@RESULT@@") for line in done.stdout.splitlines() if line.startswith("@@RESULT@@")]
    assert len(records) == 1, done.stdout + done.stderr
    result = json.loads(records[0])
    assert (result["backend"], result["enabled"], result["active"]) == ("process", enabled, enabled)
    assert result["private_read"] == ("denied" if enabled else "private")
    assert "unified-ok" in result["shell"] and "[exit_code: 0]" in result["shell"]
    assert "[exit_code: 7]" in result["exit"]
    assert (tmp_path / "home" / "workspace" / "result").read_text(encoding="utf-8") == "unified-ok"


@pytest.mark.skipif(sys.platform == "win32", reason="uses POSIX shell; platform refusal has separate coverage")
def test_invalid_backend_stops_before_tools_or_private_reads(tmp_path: Path) -> None:
    done = _launch(tmp_path, b"sandbox:\n  backend: unknown\n  enabled: true\n")
    assert done.returncode == 78, done.stdout + done.stderr
    assert "sandbox.backend" in done.stderr
    assert "@@RESULT@@" not in done.stdout
    assert not (tmp_path / "home" / "workspace" / "result").exists()


def test_startup_warning_survives_status_snapshots(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.foundation import guard
    from chrys.foundation.sandbox.process import bootstrap, client

    monkeypatch.setattr(guard, "_current", guard._NoGuard())
    monkeypatch.setattr(guard, "_launch_decision", None)
    monkeypatch.setattr(client, "_runtime", None)
    monkeypatch.setattr(client, "_status", client.Status(state="active", requested=True))
    monkeypatch.setattr(bootstrap, "start", lambda *_: client.status())
    monkeypatch.setenv(guard.ENV_ON_UNAVAILABLE, "sometimes")
    _, initial = guard.install_at_startup(["--sandbox"], config_dir=tmp_path)
    assert any(guard.ENV_ON_UNAVAILABLE in reason for reason in initial.reasons)
    assert initial.reasons == guard.status_report()["reasons"] == guard.status().reasons
    assert guard.ENV_ON_UNAVAILABLE in str(guard.status_line())


def _cli_env(home: Path) -> dict[str, str]:
    env = {key: value for key, value in os.environ.items() if not key.startswith(("CHRYS_", "OTEL_"))}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), CHRYS_OTEL="0")
    return env


@needs_kernel
@pytest.mark.parametrize("launch", ["existing", "deleted", "deleted_no_workdir"])
def test_cli_sandbox_task_outside_workdir(tmp_path: Path, launch: str) -> None:
    home = tmp_path / "home"
    project = home / "project"
    project.mkdir(parents=True)
    (home / "task.md").write_text("review this", encoding="utf-8")
    env = _cli_env(home)
    script = """
import os, sys
from pathlib import Path
from chrys.app.cli import app, run
if sys.argv.pop(1) != "existing":
    os.mkdir("gone")
    os.chdir("gone")
    os.rmdir("../gone")
async def check(args, holder):
    run._apply_cwd(args.cwd)
    assert run._resolve_prompt(args) == "review this"
    assert os.path.samefile(os.getcwd(), args.cwd)
    try:
        Path(args.task).read_bytes()
    except PermissionError:
        pass
    else:
        raise AssertionError("task access outlived prompt loading")
    return 0
run.run_command = check
sys.exit(app.main())
"""
    done = subprocess.run(
        [
            sys.executable,
            "-c",
            script,
            launch,
            "run",
            "--sandbox",
            "--json",
            "-a",
            "Code",
            *([] if launch == "deleted_no_workdir" else ["-C", str(project)]),
            "--task",
            str(home / "task.md"),
        ],
        env=env,
        cwd=home,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    if launch == "deleted_no_workdir":
        assert done.returncode == 1, done.stderr
        assert json.loads(done.stderr.splitlines()[-1])["code"] == "working_dir_missing"
    else:
        assert done.returncode == 0, done.stderr
    assert json.loads(done.stderr.splitlines()[0])["sandbox"]["state"] == "active"


@needs_kernel
@pytest.mark.parametrize("operation", ["rename", "command", "different_cwd"])
def test_missing_launch_directory_keeps_absolute_operations(tmp_path: Path, operation: str) -> None:
    home = tmp_path / "home"
    work = home / "work"
    work.mkdir(parents=True)
    env = _cli_env(home)
    script = """
import os, sys, subprocess
from pathlib import Path
from chrys.foundation import guard
from chrys.foundation.sandbox.process import client, policy
work = Path(sys.argv[1])
os.mkdir("gone")
os.chdir("gone")
os.rmdir("../gone")
guard.install_at_startup(["--sandbox", "-C", str(work)], config_dir=work.parent / ".chrys")
if sys.argv[2] == "rename":
    with client.scoped(policy.Scope("s", (str(work),))):
        (work / "a").mkdir()
        (work / "a").replace(work / "b")
        (work / "b").rmdir()
else:
    if sys.argv[2] == "different_cwd":
        os.chdir(work)
        os.mkdir("gone")
        os.chdir("gone")
        os.rmdir("../gone")
        try:
            subprocess.check_output(["/bin/echo", "wrong directory"])
        except FileNotFoundError:
            sys.exit(0)
        raise AssertionError("command inherited an unrelated broker cwd")
    with guard.current().launching_configured("/bin/echo"):
        assert subprocess.check_output(["/bin/echo", "ok"]) == b"ok\\n"
"""
    result = subprocess.run(
        [sys.executable, "-c", script, str(work), operation],
        cwd=home,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert result.returncode == 0, result.stderr

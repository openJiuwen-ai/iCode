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

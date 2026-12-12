# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The real startup path keeps noninteractive shell output independent of personal shell startup files."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys

import pytest

from tests.support.waiting import ENGINE_TURN_TIMEOUT

from .conftest import Sandbox, needs_kernel

_PROGRAM = r"""
import asyncio, json, os, sys
from pathlib import Path
root = Path(sys.argv[1])
ws, home = root / "ws", root / "home"
from chrys.app.cli.app import _enable_sandbox
_enable_sandbox(["run", "--sandbox", "-C", str(ws), "probe"])
from chrys.foundation import guard
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.service.tools.builtins.shell import ShellTools
async def main():
    with guard.current().session_scope("startup-test", [str(ws)], str(ws)):
        output = await ShellTools(SessionEnvironment.capture()).execute(
            'printf "command:%s:%s\n" "$SSH_CLIENT" "$SSH_CONNECTION"', reason="acceptance", timeout=5
        )
        try:
            (home / ".bashrc").read_text()
        except PermissionError:
            refused = True
        else:
            refused = False
    print("@@SHELL@@" + json.dumps({"output": output, "active": guard.current().active,
                                  "confined": guard.confined(), "startup_file_refused": refused}))
asyncio.run(main())
"""


@needs_kernel
@pytest.mark.parametrize("ssh", [False, True])
@pytest.mark.parametrize("shell_name", ["bash", "zsh", "fish"])
def test_real_shell_startup_preserves_ssh_environment_without_reading_personal_configuration(
    sandbox: Sandbox, ssh: bool, shell_name: str
) -> None:
    executable = shutil.which(shell_name)
    if executable is None:
        pytest.skip(f"{shell_name} is not installed")
    home = sandbox.root / "home"
    home.mkdir()
    (home / ".bashrc").write_text("printf UNEXPECTED_STARTUP_OUTPUT\n", encoding="utf-8")
    (home / ".zshenv").write_text("printf UNEXPECTED_STARTUP_OUTPUT\n", encoding="utf-8")
    fish_config = home / ".config" / "fish"
    fish_config.mkdir(parents=True)
    (fish_config / "config.fish").write_text("printf UNEXPECTED_STARTUP_OUTPUT\n", encoding="utf-8")
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(("CHRYS_", "OTEL_"))
        and key
        not in {"BASH_ENV", "ENV", "SSH_CLIENT", "SSH_CONNECTION", "ZDOTDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME"}
    }
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), SHELL=executable, CHRYS_OTEL="0")
    if ssh:
        env.update(SSH_CLIENT="acceptance-client", SSH_CONNECTION="acceptance-connection")
    result = subprocess.run(
        [sys.executable, "-c", _PROGRAM, str(sandbox.root)],
        cwd=sandbox.ws,
        env=env,
        capture_output=True,
        text=True,
        stdin=subprocess.DEVNULL,
        timeout=ENGINE_TURN_TIMEOUT,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    [line] = [line.removeprefix("@@SHELL@@") for line in result.stdout.splitlines() if line.startswith("@@SHELL@@")]
    actual = json.loads(line)
    values = "acceptance-client:acceptance-connection" if ssh else ":"
    assert actual == {
        "output": f"command:{values}\n\n[exit_code: 0]",
        "active": True,
        "confined": True,
        "startup_file_refused": True,
    }

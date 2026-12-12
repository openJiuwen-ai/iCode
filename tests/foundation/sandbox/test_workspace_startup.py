# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Named workspace startup and shrinking tool boundaries under the real kernel."""

from __future__ import annotations

import json
import os
import subprocess
import sys

from .conftest import Sandbox, needs_kernel

pytestmark = needs_kernel

_SCRIPT = r"""
import json, os, sys
from pathlib import Path
from chrys.foundation.platform import get_platform
from chrys.service.workspaces.registry import WorkspaceRegistry
from chrys.foundation.platform.files import atomic_write_owner_only_text

root = Path(sys.argv[1])
ws, other, extra = (str(root / name) for name in ("ws", "other", "granted"))
config = get_platform().config_dir
config.mkdir(parents=True, exist_ok=True)
atomic_write_owner_only_text(config / "settings.yaml", "workdir.config_enabled: true\n")
Path(ws, ".chrys").mkdir(exist_ok=True)
atomic_write_owner_only_text(Path(ws, ".chrys", "settings.yaml"), "sandbox.files.enabled: true\n")
WorkspaceRegistry().create("Selected", ws, [extra])
from chrys.app.cli.app import _enable_sandbox
from chrys.foundation import guard
_enable_sandbox(["run", "--workspace", "Selected", "hello"])
assert guard.current().active
# Before a tool exists the selected launch directory must be readable.
os.chdir(ws)
result = {"startup": Path("f.txt").read_text()}
with guard.current().session_scope("one", [ws, extra], ws):
    result["extra"] = Path(extra, "f.txt").read_text()
    try:
        result["outside"] = Path(other, "f.txt").read_text()
    except OSError:
        result["outside"] = "denied"
# A rebuild can remove a root, even though it belonged to the launch workspace.
with guard.current().session_scope("one", [ws], ws):
    try:
        result["removed"] = Path(extra, "f.txt").read_text()
    except OSError:
        result["removed"] = "denied"
print("@@RESULT@@" + json.dumps(result))
"""


def test_named_workspace_policy_and_real_scope_shrink(sandbox: Sandbox) -> None:
    home = sandbox.root / "isolated-home"
    home.mkdir()
    env = {key: value for key, value in os.environ.items() if not key.startswith("CHRYS_")}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home / "AppData"))
    proc = subprocess.run(
        [sys.executable, "-c", _SCRIPT, str(sandbox.root)],
        env=env,
        cwd=sandbox.other,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=40,
        check=False,
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    rows = [line.removeprefix("@@RESULT@@") for line in proc.stdout.splitlines() if line.startswith("@@RESULT@@")]
    assert len(rows) == 1, proc.stdout
    assert json.loads(rows[0]) == {"startup": "WS", "extra": "GRANTED", "outside": "denied", "removed": "denied"}

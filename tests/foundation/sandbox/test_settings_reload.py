# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Reloading settings mid-session (``/reload``, ACP ``settings/reload``) leaves the sandbox as it started.

The sandbox's settings are read once, by ``bootstrap.py`` straight from the
user's settings file. Startup also resolves the restart-only session storage
through iCode's resolver, before confinement. Sandbox policy is not reloaded,
so turning it off or adding a folder for commands takes effect at the next start.
"""

from __future__ import annotations

import ast
from pathlib import Path

import pytest

from tests.support.ci import CI_LINUX_ONLY

from .conftest import Sandbox, needs_kernel
from .test_tools_and_attacks import TOOLS

SANDBOX = Path(__file__).resolve().parents[3] / "src" / "chrys" / "foundation" / "sandbox" / "process"
LOADER_MODULES = ("chrys.foundation.config.settings_store", "chrys.foundation.config.process_settings")


@CI_LINUX_ONLY
def test_sandbox_policy_does_not_read_reloadable_settings_directly() -> None:
    found = []
    files = sorted(SANDBOX.rglob("*.py"))
    assert len(files) > 10, f"scanned nothing under {SANDBOX}"
    for file in files:
        for node in ast.walk(ast.parse(file.read_text(encoding="utf-8"))):
            if isinstance(node, ast.ImportFrom) and (node.module or "").startswith(LOADER_MODULES):
                found.append(f"{file.relative_to(SANDBOX)}:{node.lineno}")
    assert not found, f"the sandbox reads reloadable settings: {found}"


@needs_kernel
@pytest.mark.parametrize("flags", [(), ("--sandbox",)], ids=["settings", "cli"])
def test_after_a_settings_reload_the_sandbox_is_still_on_and_as_narrow(
    sandbox: Sandbox, flags: tuple[str, ...]
) -> None:
    # The loader and sandbox must use the same isolated config, never the developer's home.
    (sandbox.root / ".chrys").symlink_to(sandbox.root / "config", target_is_directory=True)
    (sandbox.root / "config" / "settings.yaml").write_text("sandbox.files.enabled: true\n", encoding="utf-8")
    r = sandbox.run(
        TOOLS
        + """
import yaml
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.settings_store import load_settings
from chrys.foundation.sandbox.process import client as sandbox_client

before = sandbox_client.status().state
with open(os.path.join(CONFIG, "settings.yaml"), "w", encoding="utf-8") as stream:
    yaml.safe_dump({"sandbox.files.enabled": False, "sandbox.files.commands.allow_paths": OTHER}, stream)
freeze_process_env()
loaded = load_settings(manual_reload=True)
# An explicit CLI switch survives reload. A file-only launch sees the
# new setting, but the current runtime remains active in either case.
results["loaded"] = {"ok": True, "value": loaded.settings.sandbox_files_enabled}
assert loaded.settings.sandbox_files_commands_allow_paths == OTHER

async def scenario():
    mw = middleware(ApprovalMode.BYPASS)
    results["cat other"] = {"ok": True, "value": await call(mw, SHELL, command="cat " + os.path.join(OTHER, "f.txt"), reason="t")}
run(scenario)
results["state"] = {"ok": True, "value": [before, sandbox_client.status().state]}
""",
        flags=flags,
        env={"HOME": str(sandbox.root), "USERPROFILE": str(sandbox.root), "APPDATA": str(sandbox.root)},
    )
    assert r["loaded"]["value"] is bool(flags)
    assert r["state"]["value"] == ["active", "active"], r["state"]
    assert "OTHER" not in r["cat other"]["value"], r["cat other"]

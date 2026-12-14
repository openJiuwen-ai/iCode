# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Named workspace startup and shrinking tool boundaries under the real kernel."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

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


def test_workspace_switch_loads_project_resources_before_first_tool(sandbox: Sandbox) -> None:
    home = sandbox.root / "switch-home"
    project = home / "project"
    hooks = project / ".chrys" / "hooks"
    skill = project / ".agents" / "skills" / "example"
    for folder in (hooks, skill, home / ".chrys"):
        folder.mkdir(parents=True)
    settings = home / ".chrys" / "settings.yaml"
    settings.write_text(
        "workdir.config_enabled: true\nworkdir.hooks_enabled: true\nworkdir.skills_enabled: true\n",
        encoding="utf-8",
    )
    settings.chmod(0o600)
    (project / "example.txt").write_text("PROJECT-B", encoding="utf-8")
    (project / "AGENTS.md").write_text("Local project instructions", encoding="utf-8")
    (skill / "SKILL.md").write_text("---\nname: example\ndescription: Test skill\n---\nExample", encoding="utf-8")
    (hooks / "hooks.yaml").write_text(
        "version: 1\nhooks:\n  - id: local\n    event: before_tool_call\n    run:\n"
        "      type: command\n      argv: [test-hook-command]\n",
        encoding="utf-8",
    )
    env = {key: value for key, value in os.environ.items() if not key.startswith(("CHRYS_", "OTEL_"))}
    env.update(
        HOME=str(home), USERPROFILE=str(home), PYTHONPATH=str(Path(__file__).resolve().parents[3]), CHRYS_OTEL="0"
    )
    result = subprocess.run(
        [sys.executable, "-c", _SWITCH, str(project)],
        env=env,
        cwd=sandbox.ws,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=40,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr


_SWITCH = r"""
import asyncio, os, sys
from dataclasses import replace
from pathlib import Path
import pytest
from tests.orchestration._session_host_helpers import (
    _make_agent_registry, _make_profile, _make_settings_and_models, _patch_runtime,
)
from chrys.app.cli.app import _enable_sandbox
from chrys.foundation.events.types import WorkspaceChange
from chrys.orchestration.session_host import ChrysSessionHost
from chrys.orchestration.startup import bootstrap_runtime
from chrys.service.llm.mock import MockChatClient
from chrys.service.profiles.agents.schema import MemoryConfig
from chrys.foundation.sandbox.process import client

_enable_sandbox(["--sandbox"])
start = bootstrap_runtime(workdir=Path.cwd(), setup_telemetry=False)
project = sys.argv[1]

async def exercise(patch):
    _patch_runtime(patch, [MockChatClient([]), MockChatClient([])], [])
    settings, models = _make_settings_and_models()
    profile = replace(_make_profile(), memory=MemoryConfig(files=["AGENTS.md"]))
    loaded = replace(start.loaded, settings=replace(start.loaded.settings, model_profile=settings.model_profile))
    host = ChrysSessionHost(
        profile_name=profile.name, loaded_settings=loaded, agent_registry=_make_agent_registry(profile),
        model_registry=models, cwd=str(Path.cwd()),
    )
    try:
        await host.start()
        change = WorkspaceChange(primary_cwd=project, session_id=host.session_id)
        await host.event_bus.publish(change, raise_handler_errors=True)
        assert change.result.committed, change.result.error
        details = host.engine.runtime_details
        assert "AGENTS.md" in details.memory_sources
        assert [s.name for s in details.skill_details] == ["example"]
        assert [h.id for h in host.engine.session.hook_manager.file.hooks] == ["local"]
        from chrys.app.tui.widgets.chrome.file_scanner import scan_workdir_paths
        from chrys.app.tui.terminal.pty_process import spawn_pty_process

        suggestions = await scan_workdir_paths(project)
        assert "example.txt" in {item.path for item in suggestions.paths}, suggestions
        terminal = await spawn_pty_process(
            ["/bin/cat", "example.txt"], env=dict(os.environ), cwd=project, columns=80, lines=24,
        )
        try:
            assert await asyncio.wait_for(terminal.read(), timeout=5) == "PROJECT-B"
        finally:
            await terminal.close()
        assert not client.runtime().service_covers(str(Path.cwd()))
    finally:
        await host.shutdown()
    assert not client.runtime().service_covers(project)

with pytest.MonkeyPatch.context() as patch:
    asyncio.run(exercise(patch))
"""


@pytest.mark.parametrize("name", ["pyproject.toml", "custom.toml"])
def test_linked_ancestor_config_is_readable_by_main_and_commands(sandbox: Sandbox, name: str) -> None:
    target = sandbox.root / "dotfiles" / name
    target.parent.mkdir()
    target.write_text("shared", encoding="utf-8")
    (sandbox.root / "pyproject.toml").symlink_to(target.relative_to(sandbox.root))
    result = sandbox.run(r"""
config = os.path.join(ROOT, "pyproject.toml")
check("main", lambda: open(config).read())
check("child", lambda: cat(config))
results["writes"] = list(RT._service().writes)
""")
    assert result["main"] == result["child"] == {"ok": True, "value": "shared"}, result
    assert str(target) not in result["writes"]


@pytest.mark.parametrize("kind", ["hardlink", "extra"])
def test_unavailable_ancestor_config_keeps_workspace_resources(sandbox: Sandbox, kind: str) -> None:
    config = sandbox.root / "package.json"
    config.write_text("{}", encoding="utf-8")
    if kind == "hardlink":
        (sandbox.root / "backup.json").hardlink_to(config)
    else:
        settings = sandbox.root / "config" / "settings.yaml"
        settings.write_text("sandbox.files.floor.extra:\n  - " + str(config) + "\n", encoding="utf-8")
        settings.chmod(0o600)
    (sandbox.ws / "AGENTS.md").write_text("Project instructions", encoding="utf-8")
    result = sandbox.run(r"""
from chrys.service.context.memory_loader import load_memory_content
from chrys.service.profiles.agents.schema import MemoryConfig
results["loaded"] = load_memory_content(MemoryConfig(files=["AGENTS.md"]), WS).loaded_files
results["served"] = RT.service_paths()
""")
    assert result["loaded"] == ["AGENTS.md"], result
    assert str(config) not in result["served"]


def test_workspace_reads_do_not_rescan_ancestor_configs_for_each_file(sandbox: Sandbox) -> None:
    (sandbox.root / "package.json").write_text("{}", encoding="utf-8")
    result = sandbox.run(r"""
from pathlib import Path
# Helper startup (including recovery from a failed launch) is measured
# separately. Ordinary reads with a live helper must never scan ancestors.
assert (Path(WS) / "f.txt").read_text() == "WS"
original = policy.ancestor_configs
calls = 0
def count(*args):
    global calls
    calls += 1
    return original(*args)
policy.ancestor_configs = count
for _ in range(10):
    assert (Path(WS) / "f.txt").read_text() == "WS"
results["calls"] = calls
check("project", lambda: (Path(WS).parent / "package.json").read_text())
""")
    assert result["calls"] == 0, result
    assert result["project"]["value"] == "{}"

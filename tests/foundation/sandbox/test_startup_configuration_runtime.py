# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Fresh real kernels enforce linked user policy and survive overridden-start reloads."""

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from tests.support.secure_files import plant_owner_only_bytes
from tests.support.symlinks import symlink_or_skip

from .conftest import needs_kernel

pytestmark = needs_kernel


def _child(home: Path, body: str, extra_env: dict[str, str] | None = None) -> dict:
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CHRYS_", "OTEL_"))}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), CHRYS_OTEL="0", **(extra_env or {}))
    done = subprocess.run(
        [sys.executable, "-c", body],
        cwd=home / "workspace",
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert done.returncode == 0, done.stdout + done.stderr
    return json.loads(done.stdout.strip().splitlines()[-1])


def test_linked_user_settings_load_reload_and_save_after_confinement(tmp_path: Path) -> None:
    home = tmp_path / "home"
    for name in (".chrys", "workspace", "dotfiles"):
        (home / name).mkdir(parents=True)
    path = home / ".chrys/settings.yaml"
    target = home / "dotfiles/preferences.yaml"
    original = b"sandbox.backend: process\nsandbox.enabled: true\nsession.title.auto: false\n"
    plant_owner_only_bytes(target, original)
    symlink_or_skip(path, target)
    result = _child(
        home,
        r"""
import json
from pathlib import Path
from chrys.foundation import guard
from chrys.foundation.config.settings_store import load_settings, persist
from chrys.orchestration.startup import bootstrap_runtime

guard.install_at_startup(["run", "test"])
initial = bootstrap_runtime(workdir=Path.cwd(), setup_telemetry=False).loaded
result = {"active": guard.current().active, "clean": initial.document_error is None,
          "initial": initial.settings.session_title_auto}
link = Path.home() / ".chrys/settings.yaml"
assert link.is_symlink()
result["reload"] = load_settings(manual_reload=True).settings.session_title_auto
assert link.is_symlink()
result["saved"] = persist({"session.title.auto": True}).ok
result["after"] = load_settings(manual_reload=True).settings.session_title_auto
print(json.dumps(result))
""",
    )
    assert result == {"active": True, "clean": True, "initial": False, "reload": False, "saved": True, "after": True}
    assert not path.is_symlink()
    assert target.read_bytes() == original


def test_linked_user_policy_enforces_floor_and_explicit_command_paths(tmp_path: Path) -> None:
    home = tmp_path / "home"
    for name in (".chrys", "workspace", "main", "commands", "write", "extra-floor"):
        (home / name).mkdir(parents=True)
        if not name.startswith("."):
            (home / name / "file").write_text(name)
    document = {
        "sandbox.backend": "process",
        "sandbox.enabled": True,
        "sandbox.files.floor.extra": [str(home / "extra-floor")],
        "sandbox.files.audit.redact_paths": True,
        "sandbox.files.main.allow_paths": [str(home / "main")],
        "sandbox.files.commands.allow_paths": [str(home / "commands")],
        "sandbox.files.commands.write_paths": [str(home / "write")],
    }
    target = home / "dotfiles.yaml"
    plant_owner_only_bytes(target, json.dumps(document).encode())
    symlink_or_skip(home / ".chrys/settings.yaml", target)
    result = _child(
        home,
        r"""
import json, os, subprocess
from pathlib import Path
from chrys.foundation import guard
home = Path.home()
guard.install_at_startup(['run', 'test'])
from chrys.foundation.sandbox.process import client, policy
rt = client.runtime()
result = {'active': guard.current().active, 'redacted': rt.settings.audit_redact_paths}
result['main_read'] = (home / 'main/file').read_text()
read = subprocess.run(['cat', str(home / 'commands/file')], capture_output=True, text=True)
result['command_read'] = [read.returncode, read.stdout]
write = subprocess.run(['sh', '-c', 'printf written > "$1"', 'test', str(home / 'write/result')], capture_output=True)
result['command_write'] = write.returncode
scope = policy.Scope(key='linked-config', roots=(str(home / 'workspace'),))
try:
    rt.grant(scope, 'session', str(home / 'extra-floor'))
    result['floor_grant'] = 'allowed'
except PermissionError:
    result['floor_grant'] = 'denied'
print(json.dumps(result))
""",
    )
    assert result == {
        "active": True,
        "redacted": True,
        "main_read": "main",
        "command_read": [0, "commands"],
        "command_write": 0,
        "floor_grant": "denied",
    }
    assert (home / "write/result").read_text() == "written"


@pytest.mark.parametrize("environment", [False, True])
def test_real_process_shell_keeps_working_after_deferred_common_enable(tmp_path: Path, environment: bool) -> None:
    home = tmp_path / "home"
    (home / ".chrys").mkdir(parents=True)
    (home / "workspace").mkdir()
    script = (
        f"FLAGS = {[] if environment else ['--sandbox']!r}\n"
        r"""
import asyncio, json
from dataclasses import replace
from chrys.foundation import guard
guard.install_at_startup([*FLAGS, 'run', 'test'])
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.process_settings import install_process_settings, route_restart_settings, reset_process_settings
from chrys.foundation.config.settings_store import load_settings
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.service.tools.builtins.shell import ShellTools
freeze_process_env()
old = load_settings()
install_process_settings(old)
try:
    candidate = replace(old, settings=replace(old.settings, sandbox_enabled=True))
    routed, deferred = route_restart_settings(candidate, old)
    shell = ShellTools(SessionEnvironment.capture(), settings=routed.settings)
    value = asyncio.run(shell.execute('printf reload-ok | cat', reason='local reload check'))
    print(json.dumps({'active': guard.current().active, 'deferred': deferred, 'shell': value}))
finally:
    reset_process_settings()
"""
    )
    result = _child(home, script, {"CHRYS_FILE_SANDBOX": "1"} if environment else {})
    assert result["active"] is True
    assert "sandbox.enabled" in result["deferred"]
    assert "reload-ok" in result["shell"] and "[exit_code: 0]" in result["shell"]


@pytest.mark.parametrize("enabled", [False, True])
@pytest.mark.parametrize("environment", [False, True])
def test_real_startup_switch_overrides_opposite_common_process_value(
    tmp_path: Path, enabled: bool, environment: bool
) -> None:
    home = tmp_path / "home"
    (home / ".chrys").mkdir(parents=True)
    (home / "workspace").mkdir()
    (home / "other").mkdir()
    (home / "other/secret").write_text("PRIVATE-CONTROL")
    plant_owner_only_bytes(
        home / ".chrys/settings.yaml",
        f"sandbox.backend: process\nsandbox.enabled: {str(not enabled).lower()}\n".encode(),
    )
    flags = [] if environment else ["--sandbox" if enabled else "--no-sandbox"]
    result = _child(
        home,
        f"FLAGS = {flags!r}\n"
        r"""
import asyncio, json, shlex
from pathlib import Path
from chrys.foundation import guard
guard.install_at_startup([*FLAGS, 'run', 'test'])
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.settings_store import load_settings
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.service.tools.builtins.shell import ShellTools
freeze_process_env()
settings = load_settings().settings
shell = ShellTools(SessionEnvironment.capture(), settings=settings)
async def main():
    good = await shell.execute('printf command-ok | cat', reason='startup control')
    private = await shell.execute('cat ' + shlex.quote(str(Path.home()/'other/secret')), reason='privacy control')
    return {'active': guard.current().active, 'good': good, 'private': private}
print(json.dumps(asyncio.run(main())))
""",
        {"CHRYS_FILE_SANDBOX": str(enabled if environment else not enabled)},
    )
    assert result["active"] is enabled, result
    assert "command-ok" in result["good"] and "[exit_code: 0]" in result["good"], result
    assert ("PRIVATE-CONTROL" in result["private"]) is (not enabled), result

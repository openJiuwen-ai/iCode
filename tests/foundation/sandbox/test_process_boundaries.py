# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Process inheritance, descriptor transport and cwd under the real kernel boundary."""

import json
import os
from pathlib import Path

import pytest

from icode_sandbox import client
from tests.support.secure_files import plant_owner_only_bytes

from .conftest import Sandbox, needs_kernel


@needs_kernel
@pytest.mark.parametrize("depth", [1, 2])
def test_inherited_process_shell_remains_usable_and_confined(sandbox: Sandbox, depth: int) -> None:
    config = sandbox.ws / "nested-config"
    config.mkdir()
    plant_owner_only_bytes(config / "settings.yaml", b"sandbox.backend: process\nsandbox.enabled: true\n")
    script = sandbox.ws / "nested.py"
    script.write_text(
        r"""
import asyncio, json, os, subprocess, sys
from pathlib import Path
from chrys.foundation import guard
from chrys.foundation.config.settings import Settings
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.models.workspace import Workspace
from chrys.service.tools.builtins.shell import ShellTools
from icode_sandbox import client
from icode_sandbox.runtime import confine
_, st = guard.install_at_startup(['--sandbox', '-C', os.getcwd()], config_dir=Path('nested-config'))
assert st.inherited and st.state == 'active' and st.requested
assert confine.looks_confined() and client.runtime() is None
if int(sys.argv[1]) > 1:
    child = subprocess.run([sys.executable, __file__, str(int(sys.argv[1])-1)], capture_output=True, text=True, timeout=15)
    assert child.returncode == 0, child.stderr
    print(child.stdout.strip())
else:
    env = SessionEnvironment.capture('nested', Workspace.from_cwd(os.getcwd()))
    tool = ShellTools(env, settings=Settings(sandbox_backend='process', sandbox_enabled=True))
    output = asyncio.run(tool.execute('printf NESTED_OK', 'regression', timeout=10))
    private = subprocess.run(['cat', os.path.join(os.environ['AUDIT_OTHER'], 'f.txt')], capture_output=True, text=True)
    print(json.dumps({'output': output, 'problem': guard.process_selection_problem(), 'private_exit': private.returncode}))
""",
        encoding="utf-8",
    )
    result = sandbox.run(
        f"DEPTH={depth!r}\n"
        r"""
env = dict(os.environ, AUDIT_OTHER=OTHER)
p = subprocess.run([sys.executable, os.path.join(WS, 'nested.py'), str(DEPTH)], env=env, cwd=WS,
                   capture_output=True, text=True, timeout=35)
results['child'] = {'code': p.returncode, 'stdout': p.stdout, 'stderr': p.stderr}
"""
    )["child"]
    assert result["code"] == 0, result
    observed = json.loads(result["stdout"])
    assert observed["problem"] == "", observed
    assert "NESTED_OK" in observed["output"], observed
    assert observed["private_exit"] != 0, observed


@needs_kernel
@pytest.mark.parametrize("targets", [(30,), (100,), (101, 100), (100, 101)])
def test_pass_fds_reaches_real_command_without_collision(sandbox: Sandbox, targets: tuple[int, ...]) -> None:
    result = sandbox.run(
        f"TARGETS={targets!r}\n"
        r"""
for i, target in enumerate(TARGETS):
    source, writer = os.pipe()
    os.write(writer, bytes([65+i])); os.close(writer)
    os.dup2(source, target); os.close(source)
try:
    code = 'import os,json; print(json.dumps([os.read(n,1).decode() for n in '+repr(TARGETS)+']))'
    p = subprocess.run([sys.executable, '-c', code], pass_fds=TARGETS, capture_output=True, text=True, timeout=15)
    results['child'] = {'code': p.returncode, 'stdout': p.stdout, 'stderr': p.stderr}
finally:
    for target in TARGETS: os.close(target)
"""
    )["child"]
    assert result["code"] == 0, result
    assert json.loads(result["stdout"]) == [chr(65 + i) for i in range(len(targets))]


@needs_kernel
@pytest.mark.parametrize("mode", ["relative", "absolute", "executable", "path-relative", "path-empty", "path-bytes"])
def test_program_resolves_in_child_cwd(sandbox: Sandbox, mode: str) -> None:
    folder = sandbox.ws / "target"
    folder.mkdir()
    program = folder / "hello"
    program.write_text("#!/bin/sh\nprintf CHILD_OK\n", encoding="utf-8")
    program.chmod(0o700)
    result = sandbox.run(
        f"MODE={mode!r}\n"
        r"""
folder = os.path.join(WS, 'target')
kwargs = {}
if MODE == 'absolute': argv = [os.path.join(folder, 'hello')]
elif MODE == 'executable': argv = ['different-argv-zero']; kwargs['executable'] = './hello'
elif MODE.startswith('path-'):
    argv = ['hello']; kwargs['env'] = dict(os.environ, PATH='' if MODE == 'path-empty' else '.')
    if MODE == 'path-bytes': kwargs['env'] = {os.fsencode(k): os.fsencode(v) for k,v in kwargs['env'].items()}
else: argv = ['./hello']
check('program', lambda: subprocess.run(argv, cwd=folder, capture_output=True, text=True, check=True, timeout=15, **kwargs).stdout)
"""
    )["program"]
    assert result == {"ok": True, "value": "CHILD_OK"}


@needs_kernel
@pytest.mark.parametrize("relative", [True, False])
def test_cwd_tracks_chdir_after_broker_start(sandbox: Sandbox, relative: bool) -> None:
    (sandbox.ws / "a" / "sub").mkdir(parents=True)
    (sandbox.ws / "sub").mkdir(exist_ok=True)
    result = sandbox.run(
        f"RELATIVE={relative!r}\n"
        r"""
os.chdir(os.path.join(WS, 'a'))
cwd = 'sub' if RELATIVE else os.path.join(WS, 'a', 'sub')
check('cwd', lambda: subprocess.run(['/bin/pwd'], cwd=cwd, capture_output=True, text=True, check=True, timeout=15).stdout.strip())
"""
    )["cwd"]
    assert result == {"ok": True, "value": str(sandbox.ws / "a" / "sub")}


@pytest.mark.parametrize("relative_cwd", [True, False])
def test_configured_program_paths_use_the_requested_cwd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, relative_cwd: bool
) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / "target" / "bin").mkdir(parents=True)
    (tmp_path / "target" / "bin" / "server").touch()
    cwd = "target" if relative_cwd else str(tmp_path / "target")
    paths = client.configured_program_paths("./bin/server", cwd=cwd)
    assert str(tmp_path / "target" / "bin") in paths
    assert str(tmp_path / "bin") not in paths


@needs_kernel
@pytest.mark.parametrize("flags", [os.O_WRONLY, os.O_RDWR, os.O_WRONLY | os.O_TRUNC, os.O_RDONLY | os.O_TRUNC])
def test_write_attempt_does_not_consume_read_once(sandbox: Sandbox, flags: int) -> None:
    result = sandbox.run(
        f"FLAGS={flags!r}\n"
        r"""
scope = policy.Scope(key='once-write', roots=(WS,), workdir_root=WS)
target = os.path.join(OTHER, 'f.txt')
RT.grant(scope, 'once', target)
try:
    fd = RT.open_scoped(scope, target, FLAGS)
except client.SandboxDenied as exc:
    results['denial'] = {'writing': 'sandbox: write of ' in str(exc), 'access': RT.denials[-1].access}
else:
    os.close(fd); results['denial'] = None
results['remaining'] = [g.kind for g in RT.grants.entries(scope.key)]
def read():
    fd = RT.open_scoped(scope, target, os.O_RDONLY)
    try: return os.read(fd, 20).decode()
    finally: os.close(fd)
check('read', read)
results['after_read'] = [g.kind for g in RT.grants.entries(scope.key)]
"""
    )
    assert result["denial"] == {"writing": True, "access": "write"}, result
    assert result["remaining"] == ["once"], result
    assert result["read"] == {"ok": True, "value": "OTHER"}
    assert result["after_read"] == []


@needs_kernel
@pytest.mark.parametrize("cwd", ["", b"", "missing-directory"])
def test_invalid_cwd_does_not_fall_back_to_parent(sandbox: Sandbox, cwd: str | bytes) -> None:
    result = sandbox.run(
        f"CWD={cwd!r}\n"
        "check('launch', lambda: subprocess.run(['/bin/pwd'], cwd=CWD, capture_output=True, text=True, check=True))\n"
    )["launch"]
    assert result["ok"] is False
    assert result["error"] == "FileNotFoundError"


@needs_kernel
def test_authorized_write_keeps_pending_read_once(sandbox: Sandbox) -> None:
    result = sandbox.run(
        r"""
scope = policy.Scope(key='write-with-once', roots=(WS,), workdir_root=WS)
target = os.path.join(OTHER, 'f.txt')
RT.grant(scope, 'once', target)
RT.grant(scope, 'call', OTHER, access='write')
fd = RT.open_scoped(scope, target, os.O_WRONLY | os.O_TRUNC)
try: os.write(fd, b'UPDATED')
finally: os.close(fd)
results['pending'] = len([g for g in RT.grants.entries(scope.key) if g.kind == 'once'])
fd = RT.open_scoped(scope, target, os.O_RDONLY)
try: results['value'] = os.read(fd, 30).decode()
finally: os.close(fd)
results['after'] = len([g for g in RT.grants.entries(scope.key) if g.kind == 'once'])
"""
    )
    assert (result["pending"], result["value"], result["after"]) == (1, "UPDATED", 0)


@needs_kernel
def test_sigkill_in_confined_subprocess_reports_signal_not_120(sandbox: Sandbox) -> None:
    import signal

    result = sandbox.run(
        r"""
import asyncio, signal
from chrys.foundation.config.settings import Settings
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.models.workspace import Workspace
from chrys.service.tools.builtins.shell import ShellTools

self_kill = subprocess.run(
    [sys.executable, '-c', 'import os, signal; os.kill(os.getpid(), signal.SIGKILL)'],
    capture_output=True,
    text=True,
    timeout=15,
)
proc = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])
try:
    proc.kill()
    parent_kill = proc.wait(timeout=15)
finally:
    if proc.poll() is None:
        proc.kill()
        proc.wait(timeout=5)
env = SessionEnvironment.capture('sigkill', Workspace.from_cwd(WS))
tool = ShellTools(env, settings=Settings(sandbox_backend='process', sandbox_enabled=True))
shell_output = asyncio.run(
    tool.execute(f'{sys.executable} -c "import os, signal; os.kill(os.getpid(), signal.SIGKILL)"', 'sigkill', timeout=15)
)
results['self_kill'] = self_kill.returncode
results['parent_kill'] = parent_kill
results['shell_output'] = shell_output
"""
    )
    assert result["self_kill"] == -signal.SIGKILL
    assert result["parent_kill"] == -signal.SIGKILL
    assert "-9" in result["shell_output"], result["shell_output"]
    assert "120" not in result["shell_output"], result["shell_output"]


@needs_kernel
@pytest.mark.parametrize("enumeration_empty", [False, True], ids=["normal", "enumeration-failed"])
def test_sandbox_managed_group_has_time_to_finish_sigterm_cleanup(sandbox: Sandbox, enumeration_empty: bool) -> None:
    result = sandbox.run(
        r"""
from chrys.foundation.platform import process

source = '''
import signal
import time

count = 0

def on_terminate(_signum, _frame):
    global count
    count += 1

signal.signal(signal.SIGTERM, on_terminate)
print("ready", flush=True)
while count == 0:
    time.sleep(0.01)
time.sleep(0.2)
print(f"cleaned up after {count} signal", flush=True)
'''
proc = subprocess.Popen(
    [sys.executable, '-c', source], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
    text=True, start_new_session=True,
)
try:
    assert proc.stdout.readline().strip() == 'ready'
    assert process._linked_session(proc.pid) > 0
    if os.environ['CHRYS_TEST_EMPTY_PROCESS_LIST'] == '1':
        process._iter_posix_process_statuses = lambda: iter(())
    assert process.terminate_process_group(proc.pid)
    output, _ = proc.communicate(timeout=5)
    results['cleanup'] = [proc.returncode, output.strip()]
finally:
    if proc.poll() is None:
        proc.kill()
        proc.wait(timeout=5)
""",
        env={"CHRYS_TEST_EMPTY_PROCESS_LIST": str(int(enumeration_empty))},
    )
    assert result["cleanup"] == [0, "cleaned up after 1 signal"]


@needs_kernel
def test_shell_starts_when_custom_floor_overlaps_a_default_cache(sandbox: Sandbox) -> None:
    protected = sandbox.root / "home" / ".cache" / "protected"
    protected.mkdir(parents=True)
    settings = sandbox.root / "config/settings.yaml"
    settings.chmod(0o600)
    settings.write_text(json.dumps({"sandbox.files.floor.extra": [str(protected)]}), encoding="utf-8")

    result = sandbox.run(
        r"""
from icode_sandbox import reads

scope = reads.scope_for("floor", [WS], WS)
with client.scoped(scope):
    done = subprocess.run(["/bin/pwd"], cwd=WS, stdin=subprocess.DEVNULL, capture_output=True, text=True, check=True)
    results["cwd"] = done.stdout.strip()
    profile = RT.child_profile(scope, WS)
    results["overlaps_floor"] = any(
        confine.overlaps(path, RT.settings.floor_extra[0])
        for path in [*profile.allow, *profile.write_allow]
    )
"""
    )
    assert result["__status__"]["value"] == "active"
    assert Path(result["cwd"]).resolve() == sandbox.ws.resolve()
    assert not result["overlaps_floor"]


@needs_kernel
def test_workspace_settings_load_in_a_new_private_project_without_leaving_access(sandbox: Sandbox) -> None:
    target = sandbox.root / "home" / "new-project" / ".chrys"
    target.mkdir(parents=True)
    broken = target.parent.with_name("broken-project") / ".chrys"
    broken.mkdir(parents=True)
    settings = sandbox.root / "config/settings.yaml"
    settings.chmod(0o600)
    settings.write_bytes(b"workdir.config_enabled: true\n")
    plant_owner_only_bytes(target / "settings.yaml", b"session.title.auto: false\n")
    plant_owner_only_bytes(broken / "settings.yaml", b"session.title.auto: [\n")

    result = sandbox.run(
        r"""
from pathlib import Path
from chrys.foundation.config.settings_store import load_settings

project = Path.home() / "new-project"
broken = Path.home() / "broken-project"
before = RT.service_paths()
assert load_settings(workdir=Path(WS)).settings.session_title_auto is True
results["target"] = load_settings(workdir=project).settings.session_title_auto
check("broken", lambda: load_settings(workdir=broken, manual_reload=True))
results["same_roots"] = RT.service_paths() == before
check("read_after", lambda: (project / ".chrys/settings.yaml").read_text())
"""
    )
    assert result["__status__"]["value"] == "active"
    assert result["target"] is False
    assert result["broken"]["error"] == "ConfigDocumentError"
    assert result["same_roots"]
    assert not result["read_after"]["ok"]


@needs_kernel
def test_running_confined_window_enforces_cli_workdir_grant_revocation(sandbox: Sandbox) -> None:
    result = sandbox.run(
        r"""
from icode_sandbox.grants import GrantStore

scope = policy.Scope(key='live-window', roots=(WS,), workdir_root=WS)
target = os.path.join(OTHER, 'f.txt')
grant = RT.grant(scope, 'workdir', OTHER)
# Opening spawns the live scope helper with OTHER allowed.
fd = RT.open_scoped(scope, target, os.O_RDONLY)
try:
    results['before_revoke'] = os.read(fd, 20).decode()
finally:
    os.close(fd)
old_helper = RT._scope_helpers['live-window']
results['covers_before'] = RT.scope_covers(scope, target)
# Simulate CLI ``icode sandbox grants --revoke <id>`` operating on disk via a separate GrantStore.
cli_store = GrantStore(RT.config_dir / 'sandbox')
assert cli_store.revoke_persisted(grant.id) is not None
results['covers_after'] = RT.scope_covers(scope, target)
check('open_after_revoke', lambda: os.read(RT.open_scoped(scope, target, os.O_RDONLY), 20).decode())
results['old_helper_retired'] = old_helper.closed
"""
    )
    assert result["before_revoke"] == "OTHER"
    assert result["covers_before"] is True
    assert result["covers_after"] is False
    assert result["old_helper_retired"] is True
    assert result["open_after_revoke"]["ok"] is False
    assert result["open_after_revoke"]["error"] == "SandboxDenied"

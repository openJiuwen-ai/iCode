# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Process inheritance, descriptor transport and cwd under the real kernel boundary."""

import json
import os
import sys
from pathlib import Path

import pytest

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
from chrys.foundation.sandbox.process import client
from chrys.foundation.sandbox.process.runtime import confine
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
    from chrys.foundation.sandbox.process import launch

    paths = launch.configured_program_paths("./bin/server", cwd=cwd)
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
import asyncio
from chrys.foundation.platform import process
from tests.support.waiting import wait_for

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
    # The command can write to its pipe before the broker publishes its pid.
    asyncio.run(wait_for(lambda: process._linked_session(proc.pid) > 0, description="broker records child session"))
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
        env={
            "CHRYS_TEST_EMPTY_PROCESS_LIST": str(int(enumeration_empty)),
            "PYTHONPATH": str(Path(__file__).resolve().parents[3]),
        },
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
from chrys.foundation.sandbox.process import reads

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
@pytest.mark.parametrize("spelling", ["new-project", "New-Project"])
def test_workspace_settings_load_in_a_new_private_project_without_leaving_access(
    sandbox: Sandbox, spelling: str
) -> None:
    target = sandbox.root / "home" / "new-project" / ".chrys"
    target.mkdir(parents=True)
    project = target.parent.with_name(spelling)
    if not project.is_dir() or not project.samefile(target.parent):
        pytest.skip("requires a case-insensitive directory")
    target.parent.with_name("project-link").symlink_to(target.parent, target_is_directory=True)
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

project = Path.home() / os.environ["PROJECT_SPELLING"]
broken = Path.home() / "broken-project"
before = RT.service_paths()
assert load_settings(workdir=Path(WS)).settings.session_title_auto is True
results["target"] = load_settings(workdir=project).settings.session_title_auto
results["reload"] = load_settings(workdir=project, manual_reload=True).settings.session_title_auto
results["alias"] = load_settings(workdir=Path.home() / "project-link").settings.session_title_auto
check("broken", lambda: load_settings(workdir=broken, manual_reload=True))
results["same_roots"] = RT.service_paths() == before
check("read_after", lambda: (project / ".chrys/settings.yaml").read_text())
""",
        env={"PROJECT_SPELLING": spelling},
    )
    assert result["__status__"]["value"] == "active"
    assert result["target"] is result["reload"] is result["alias"] is False
    assert result["broken"]["error"] == "ConfigDocumentError"
    assert result["same_roots"]
    assert not result["read_after"]["ok"]


@needs_kernel
def test_running_confined_window_enforces_cli_workdir_grant_revocation(sandbox: Sandbox) -> None:
    result = sandbox.run(
        r"""
from chrys.foundation.sandbox.process.grants import GrantStore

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


@needs_kernel
def test_configured_child_path_for_mcp_and_acp(sandbox: Sandbox) -> None:
    import shlex
    import sys

    tools = sandbox.other / "programs"
    tools.mkdir()
    server = tools / "example-server"
    server.write_text(
        "#!/bin/sh\nexec "
        + shlex.quote(sys.executable)
        + " -c 'from mcp.server.fastmcp import FastMCP; FastMCP(\"notes\").run()'\n",
        encoding="utf-8",
    )
    agent = tools / "example-agent"
    agent.write_text("#!/bin/sh\necho ready\n", encoding="utf-8")
    for program in (server, agent):
        program.chmod(0o700)
    result = sandbox.run(r"""
import asyncio
from pathlib import Path
from mcp import ClientSession
from mcp.client.stdio import StdioServerParameters
from chrys.service.mcp._stdio_transport import tolerant_stdio_client
from chrys.service.acp_client.spec import AcpAgentSpec
from chrys.service.acp_client.spawn import spawn_acp_process
async def main():
    env = {"PATH": os.path.join(OTHER, "programs") + os.pathsep + os.environ["PATH"]}
    spec = AcpAgentSpec(command="example-agent", cwd=WS, stderr_log_path=Path(CONFIG)/"test.log", env=env)
    spawned = await spawn_acp_process(spec)
    spawned.process.close_stdin()
    results["exit"] = await spawned.process.wait()
    await spawned.stderr.stop()
    results["agent"] = (await spawned.process.stdout.read()).decode().strip()
    params = StdioServerParameters(command="example-server", args=[], cwd=WS, env=env)
    async with tolerant_stdio_client(params) as (r, w):
        async with ClientSession(r, w) as session:
            results["server"] = (await session.initialize()).serverInfo.name
asyncio.run(main())
""")
    assert result["exit"] == 0 and result["agent"] == "ready"
    assert result["server"] == "notes"


@needs_kernel
def test_open_pathlike_relative_to_workspace_descriptor(sandbox: Sandbox) -> None:
    result = sandbox.run(
        r"""
from pathlib import Path
folder = os.open(WS, os.O_RDONLY | os.O_DIRECTORY)
def read(path):
    with os.fdopen(os.open(path, os.O_RDONLY, dir_fd=folder)) as stream:
        return stream.read()
try:
    check("relative", lambda: read(Path("f.txt")))
    check("absolute", lambda: read(Path(WS) / "f.txt"))
finally:
    os.close(folder)
"""
    )
    assert result["__status__"]["value"] == "active", result
    assert result["relative"] == result["absolute"] == {"ok": True, "value": "WS"}, result


@needs_kernel
@pytest.mark.parametrize("change", ["chdir", "fchdir"])
def test_descriptor_chdir_and_optional_listing_paths(sandbox: Sandbox, change: str) -> None:
    (sandbox.ws / "sub" / "f.txt").write_text("NESTED", encoding="utf-8")
    result = sandbox.run(
        f"change = os.{change}\n"
        r"""
from pathlib import Path
target = os.path.join(WS, "sub")
folder = os.open(target, os.O_RDONLY | os.O_DIRECTORY)
try:
    change(folder)
finally:
    os.close(folder)
check("cwd", lambda: os.getcwd() == target)
check("read", lambda: Path("f.txt").read_text())
check("list", lambda: sorted(os.listdir(None)))
check("scan", lambda: sorted(item.name for item in os.scandir(None)))
"""
    )
    assert result["cwd"] == {"ok": True, "value": True}, result
    assert result["read"]["value"] == "NESTED"
    assert result["list"] == result["scan"] == {"ok": True, "value": ["f.txt", "g.txt"]}


@needs_kernel
def test_scandir_constructs_only_consumed_entries_and_preserves_paths(sandbox: Sandbox) -> None:
    result = sandbox.run(
        r"""
from chrys.foundation.sandbox.process import patches

built = []
original = patches._Entry
def counted(*args):
    entry = original(*args)
    built.append(entry.name)
    return entry

class BytePath:
    def __fspath__(self):
        return os.fsencode(WS)

with client.scoped(policy.Scope(key="scan", roots=(WS,))):
    patches._Entry = counted
    with os.scandir(WS) as entries:
        first = next(entries)
        results["lazy"] = built == [first.name]
    results["closed"] = next(entries, None) is None
    results["after_close"] = first.stat().st_ino == os.stat(os.path.join(WS, first.name)).st_ino
    results["names"] = sorted(os.listdir(BytePath())) == [b"f.txt", b"sub"]
    with os.scandir(BytePath()) as entries:
        results["bytes"] = sorted(entry.path for entry in entries) == [
            os.fsencode(os.path.join(WS, name)) for name in ("f.txt", "sub")
        ]
"""
    )
    assert all(result[key] for key in ("lazy", "closed", "after_close", "bytes", "names")), result


@needs_kernel
def test_directory_cleanup_handles_symlinks_as_entries(sandbox: Sandbox) -> None:
    folder = sandbox.ws / "build"
    folder.mkdir()
    target = sandbox.other / "f.txt"
    before = target.read_bytes()
    (folder / "artifact").symlink_to(target)
    result = sandbox.run(
        r"""
import shutil
from chrys.foundation.sandbox.process.reads import session_scope
folder = os.path.join(WS, "build")
with session_scope("cleanup", [WS], WS):
    fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
    try:
        check("rename", lambda: os.replace("artifact", "old", src_dir_fd=fd, dst_dir_fd=fd))
    finally:
        os.close(fd)
    check("cleanup", lambda: shutil.rmtree(folder))
"""
    )
    assert result["rename"]["ok"] and result["cleanup"]["ok"], result
    assert not folder.exists()
    assert target.read_bytes() == before


@needs_kernel
@pytest.mark.skipif(sys.platform != "darwin", reason="macOS supports permissions for future paths")
def test_configured_child_can_read_the_output_directory_it_creates(sandbox: Sandbox) -> None:
    result = sandbox.run(
        r"""
output = os.path.join(OTHER, "output")
script = '''
from pathlib import Path
import sys
directory = Path(sys.argv[1])
directory.mkdir(exist_ok=True)
file = directory / 'story.txt'
file.write_text('STORY')
print(file.read_text())
'''
from chrys.foundation.sandbox.process import launch
with launch.launching_configured([], writes=[output]):
    proc = subprocess.run([sys.executable, "-c", script, output], capture_output=True, text=True)
    results["read"] = proc.stdout.strip()
    results["error"] = proc.stderr
"""
    )
    assert result["read"] == "STORY", result


@needs_kernel
def test_unusable_command_output_does_not_break_workspace_reads(sandbox: Sandbox) -> None:
    (sandbox.other / "duplicate").hardlink_to(sandbox.other / "f.txt")
    result = sandbox.run(
        r"""
RT.settings.shell_write = [os.path.join(OTHER, "duplicate")]
scope = policy.Scope("workspace", (WS,))
with client.scoped(scope):
    check("workspace", lambda: open(os.path.join(WS, "f.txt")).read())
"""
    )
    assert result["workspace"] == {"ok": True, "value": "WS"}, result


@needs_kernel
def test_chdir_through_link_tracks_physical_parent(sandbox: Sandbox) -> None:
    (sandbox.other / "alias").symlink_to(sandbox.ws / "sub", target_is_directory=True)
    result = sandbox.run(
        r"""
os.chdir(os.path.join(OTHER, "alias"))
os.chdir("..")
check("parent", os.getcwd)
"""
    )
    assert result["parent"]["value"] == str(sandbox.ws), result


@needs_kernel
def test_child_sees_new_ancestor_files_and_skills_after_first_command(sandbox: Sandbox) -> None:
    result = sandbox.run(r"""
from pathlib import Path
project = Path(WS).parent / "package.json"
skill = Path(CONFIG) / "skills" / "demo" / "SKILL.md"
scope = policy.Scope("fresh", (WS,), WS)
with client.scoped(scope):
    check("start", lambda: cat(os.path.join(WS, "f.txt")))
# The user adds these files between tool calls.
project.write_text("{}")
skill.parent.mkdir(parents=True)
skill.write_text("demo")
with client.scoped(scope):
    check("project", lambda: cat(str(project)))
    check("skill", lambda: cat(str(skill)))
""")
    assert result["start"]["value"] == "WS"
    assert result["project"]["value"] == "{}", result
    assert result["skill"]["value"] == "demo", result


@needs_kernel
def test_explicit_shell_keeps_its_argv_zero(sandbox: Sandbox) -> None:
    result = sandbox.run(r"""
with client.scoped(policy.Scope("shell", (WS,), WS)):
    command = subprocess.run('printf %s "$0"', shell=True, executable="/bin/bash", stdin=subprocess.DEVNULL,
                             text=True, capture_output=True, check=True)
    results["name"] = command.stdout
""")
    assert result["name"] == "/bin/bash", result


@needs_kernel
def test_empty_filename_never_names_the_current_directory(sandbox: Sandbox) -> None:
    result = sandbox.run(r"""
with client.scoped(policy.Scope("entries", (WS,), WS)):
    check("mkdir", lambda: os.mkdir(""))
    check("remove", lambda: os.remove(b""))
    check("rename", lambda: os.rename("f.txt", ""))
""")
    for op in ("mkdir", "remove", "rename"):
        assert result[op].get("error") == "FileNotFoundError", result
    assert (sandbox.ws / "f.txt").exists()


@needs_kernel
def test_exclusive_creation_rejects_dangling_links(sandbox: Sandbox) -> None:
    target = sandbox.ws / "missing"
    (sandbox.ws / "link").symlink_to(target)
    result = sandbox.run(r"""
from pathlib import Path
with client.scoped(policy.Scope("exclusive", (WS,), WS)):
    check("open", lambda: open("link", "x").close())
    check("path", lambda: Path("link").open("x+").close())
    check("new", lambda: open("fresh", "x").close())
""")
    assert result["open"].get("error") == result["path"].get("error") == "FileExistsError", result
    assert result["new"]["ok"] and not target.exists()


@needs_kernel
def test_relaunch_after_directory_link_moves_reads_and_writes_the_new_output(sandbox: Sandbox) -> None:
    for version in ("v1", "v2"):
        (sandbox.other / version / "run").mkdir(parents=True)
        (sandbox.other / version / "data").mkdir()
    result = sandbox.run(r"""
from pathlib import Path
current = Path(WS) / "current"
for version in ("v1", "v2"):
    current.unlink(missing_ok=True)
    current.symlink_to(Path(OTHER) / version / "run", target_is_directory=True)
    from chrys.foundation.sandbox.process import launch
    with launch.launching_configured([str(current)], writes=[str(current / ".." / "data")]):
        proc = subprocess.run(
            ["/bin/sh", "-c", 'echo "$1" > ../data/output && cat ../data/output', "save", version],
            cwd=current, text=True, capture_output=True, stdin=subprocess.DEVNULL,
        )
        results[version] = [proc.returncode, proc.stdout.strip(), proc.stderr]
""")
    for version in ("v1", "v2"):
        assert result[version] == [0, version, ""], result
        assert (sandbox.other / version / "data/output").read_text().strip() == version


@needs_kernel
def test_inherited_child_reads_owner_only_workspace_file(sandbox: Sandbox) -> None:
    plant_owner_only_bytes(sandbox.ws / "state", b"saved")
    result = sandbox.run(r"""
code = '''
from pathlib import Path
from chrys.foundation.platform.files import secure_open_owner_only_binary
with secure_open_owner_only_binary(Path("state")) as stream:
    print(stream.read().decode())
for path in ("missing/state", "f.txt/state"):
    try:
        secure_open_owner_only_binary(Path(path)).close()
    except OSError as exc:
        print(type(exc).__name__)
'''
with client.scoped(policy.Scope("nested", (WS,), WS)):
    child = subprocess.run([sys.executable, "-c", code], cwd=WS, stdin=subprocess.DEVNULL,
                           capture_output=True, text=True)
    results["read"] = [child.returncode, child.stdout.strip(), child.stderr]
""")
    assert result["read"] == [0, "saved\nFileNotFoundError\nNotADirectoryError", ""], result


@needs_kernel
def test_file_api_keeps_literal_tilde_and_directory_suffix(sandbox: Sandbox) -> None:
    (sandbox.ws / "~").mkdir()
    (sandbox.ws / "~" / "info").write_text("literal", encoding="utf-8")
    result = sandbox.run(r"""
from pathlib import Path
with client.scoped(policy.Scope("paths", (WS,), WS)):
    check("literal", lambda: Path("~/info").read_text())
    check("rename", lambda: os.rename("~/info", "~/moved"))
    check("truncate", lambda: open("f.txt/", "w").close())
    check("create", lambda: os.close(os.open("new/", os.O_CREAT | os.O_WRONLY)))
    check("unlink", lambda: os.unlink("f.txt/"))
    check("unlink_dot", lambda: os.unlink("f.txt/."))
    os.mkdir("empty")
    check("rmdir_dot", lambda: os.rmdir("empty/."))
    check("mkdir", lambda: os.mkdir("sub/folder/"))
""")
    assert result["literal"]["value"] == "literal", result
    assert result["rename"]["ok"] and (sandbox.ws / "~" / "moved").exists()
    for action in ("truncate", "create", "unlink", "unlink_dot", "rmdir_dot"):
        assert not result[action]["ok"], result
    assert (sandbox.ws / "f.txt").read_text() == "WS"
    assert not (sandbox.ws / "new").exists()
    assert (sandbox.ws / "empty").is_dir()
    assert result["mkdir"]["ok"] and (sandbox.ws / "sub/folder").is_dir()


@needs_kernel
def test_parent_walk_preserves_errors_and_link_targets(sandbox: Sandbox) -> None:
    (sandbox.ws / "ordinary").touch()
    (sandbox.ws / "link").symlink_to("sub", target_is_directory=True)
    result = sandbox.run(r"""
with client.scoped(policy.Scope("parents", (WS,), WS)):
    for component in ("missing", "ordinary"):
        path = component + "/../f.txt"
        check(component + " open", lambda: open(path, "w").close())
        check(component + " list", lambda: os.listdir(component + "/../sub"))
        check(component + " replace", lambda: os.replace("sub/g.txt", path))
        check(component + " remove", lambda: os.unlink(path))
    check("link", lambda: open("link/../f.txt").read())
""")
    for component, error in (("missing", "FileNotFoundError"), ("ordinary", "NotADirectoryError")):
        for op in ("open", "list", "replace", "remove"):
            assert result[f"{component} {op}"].get("error") == error, result
    assert result["link"]["value"] == "WS"
    assert (sandbox.ws / "sub/g.txt").read_text() == "SUB"


@needs_kernel
def test_open_validates_arguments_before_truncation_and_owns_fd_once(sandbox: Sandbox) -> None:
    result = sandbox.run(r"""
with client.scoped(policy.Scope("mode", (WS,), WS)):
    check("binary", lambda: open("f.txt", "wb", encoding="utf-8").close())
    check("mode", lambda: open("f.txt", "wbt").close())
    check("creation", lambda: open("new", "x", buffering=None).close())
    check("encoding", lambda: open("f.txt", encoding="not-a-codec").close())
    check("original", lambda: open("f.txt").read())
    with open("f.txt", "+rb") as stream:
        stream.write(b"X")
        results["name"] = stream.name
""")
    assert result["binary"]["error"] == result["mode"]["error"] == "ValueError", result
    assert result["creation"]["error"] == "TypeError" and not (sandbox.ws / "new").exists()
    assert result["encoding"]["error"] == "LookupError"
    assert result["original"]["value"] == "WS" and result["name"] == "f.txt"
    assert (sandbox.ws / "f.txt").read_bytes() == b"XS"


@needs_kernel
def test_spawn_refuses_non_executable_before_starting_wait_handle(sandbox: Sandbox) -> None:
    (sandbox.ws / "f.txt").chmod(0o644)
    result = sandbox.run(r"""
def launch(program, cwd=WS):
    return subprocess.run([program], cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True).returncode
check("file", lambda: launch("./f.txt"))
check("directory", lambda: launch(os.path.join(WS, "sub")))
check("cwd", lambda: launch("/bin/pwd", os.path.join(WS, "f.txt")))
""")
    assert result["file"].get("error") == result["directory"].get("error") == "PermissionError", result
    assert result["cwd"].get("error") == "NotADirectoryError", result


@needs_kernel
def test_many_unicode_arguments_reach_direct_and_trampoline_launches(sandbox: Sandbox) -> None:
    result = sandbox.run(r"""
args = ["文" * 1000] * (190 if os.sysconf("SC_ARG_MAX") >= 1048576 else 30)
code = "import sys; print(len(sys.argv)-1, all(a == '文'*1000 for a in sys.argv[1:]))"
with open("f.txt") as stream:
    for name, passed in (("direct", ()), ("extra", (stream.fileno(),))):
        child = subprocess.run([sys.executable, "-c", code, *args], pass_fds=passed, stdin=subprocess.DEVNULL,
                               text=True, capture_output=True)
        results[name] = [child.returncode, child.stdout.strip(), child.stderr]
results["expected"] = str(len(args)) + " True"
""")
    assert result["direct"] == result["extra"] == [0, result["expected"], ""], result


@needs_kernel
def test_reload_in_served_workspace_reuses_reader(sandbox: Sandbox) -> None:
    (sandbox.ws / ".chrys").mkdir()
    settings = sandbox.root / "config/settings.yaml"
    settings.chmod(0o600)
    settings.write_bytes(b"workdir.config_enabled: true\n")
    plant_owner_only_bytes(sandbox.ws / ".chrys/settings.yaml", b"session.title.auto: false\n")
    result = sandbox.run(r"""
from pathlib import Path
from chrys.foundation.config.settings_store import load_settings
path = Path(WS) / ".chrys/settings.yaml"
results["warm"] = path.read_text()
original = RT._spawn_helper
starts = []
def record(paths, *, writes):
    starts.append(paths)
    return original(paths, writes=writes)
RT._spawn_helper = record
results["title"] = load_settings(workdir=Path(WS), manual_reload=True).settings.session_title_auto
results["starts"] = starts
""")
    assert result["warm"] == "session.title.auto: false\n" and result["title"] is False
    assert result["starts"] == [], result


@needs_kernel
@pytest.mark.parametrize("native", [False, True])
def test_scoped_create_only_publishes_once_and_keeps_concurrent_content(sandbox: Sandbox, native: bool) -> None:
    result = sandbox.run(
        f"NATIVE={native!r}\n"
        r"""
import errno
from chrys.foundation.sandbox.process import patches
from chrys.service.tools.approval_targets import ApprovedTargets, approved_targets, file_write_target
from chrys.service.tools.builtins import filesystem
target = os.path.join(WS, "new.md")
publish = filesystem.publish_file_no_replace
def competing_create(source, destination):
    destination.write_text("concurrent")
    publish(source, destination)
def no_links(*args, **kwargs):
    raise OSError(errno.ENOTSUP, "no hard links")
if NATIVE:
    patches._original_link = no_links
with client.scoped(policy.Scope("publish", (WS,), WS)):
    with approved_targets(ApprovedTargets(files=(file_write_target(target),), existed=False)):
        check("create", lambda: filesystem._atomic_write(target, "first"))
    other = os.path.join(WS, "other.md")
    filesystem.publish_file_no_replace = competing_create
    with approved_targets(ApprovedTargets(files=(file_write_target(other),), existed=False)):
        check("race", lambda: filesystem._atomic_write(other, "second"))
"""
    )
    assert result["create"]["ok"], result
    assert result["race"].get("error") == "FileExistsError", result
    assert (sandbox.ws / "new.md").read_text() == "first"
    assert (sandbox.ws / "other.md").read_text() == "concurrent"
    assert not list(sandbox.ws.glob(".chrys-*.tmp"))


@needs_kernel
def test_invalid_file_arguments_leave_workspace_and_reader_intact(sandbox: Sandbox) -> None:
    result = sandbox.run(r"""
with client.scoped(policy.Scope("invalid", (WS,), WS)):
    check("mode", lambda: os.open("new", os.O_CREAT | os.O_WRONLY, "420"))
    check("overflow", lambda: os.open("f.txt", os.O_TRUNC | os.O_WRONLY | (1 << 48)))
    check("mkdir", lambda: os.mkdir("new-dir", 1.5))
    check("link", lambda: os.symlink("bad\x00target", "new-link"))
    check("read", lambda: open("f.txt").read())
""")
    assert result["mode"].get("error") == result["mkdir"].get("error") == "TypeError", result
    assert result["overflow"].get("error") == "OverflowError", result
    assert result["link"].get("error") == "ValueError", result
    assert result["read"].get("value") == "WS", result
    assert not any(os.path.lexists(sandbox.ws / name) for name in ("new", "new-dir", "new-link"))


@needs_kernel
def test_unregistered_workspace_reports_dormant_skills_without_registering_it(sandbox: Sandbox) -> None:
    skill = sandbox.root / "home/new-project/.agents/skills/demo/SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("Demo")
    result = sandbox.run(r"""
from pathlib import Path
from chrys.foundation.config.settings_store import load_settings
project = Path.home() / "new-project"
before = RT.service_paths()
loaded = load_settings(workdir=project)
results["dormant"] = [source.key for source in loaded.dormant_workdir_sources]
results["same_roots"] = RT.service_paths() == before
""")
    assert result["dormant"] == ["workdir.skills_enabled"], result
    assert result["same_roots"]


@needs_kernel
def test_command_can_receive_keyboard_interrupt(sandbox: Sandbox) -> None:
    result = sandbox.run(r"""
code = "import signal; print(signal.getsignal(signal.SIGINT) == signal.default_int_handler)"
check("interrupt", lambda: subprocess.check_output([sys.executable, "-c", code], text=True).strip())
""")
    assert result["interrupt"] == {"ok": True, "value": "True"}


@needs_kernel
def test_app_and_command_can_reopen_private_tempfiles(sandbox: Sandbox) -> None:
    scratch = sandbox.root / "home" / "tmp"
    scratch.mkdir(parents=True)
    result = sandbox.run(
        r"""
import tempfile
from pathlib import Path

def round_trip():
    with tempfile.NamedTemporaryFile() as temp:
        temp.write(b"main")
        temp.flush()
        return Path(temp.name).read_text()

check("main", round_trip)
check("scratch", lambda: subprocess.check_output(["/bin/sh", "-c",
    'echo test > "$TMPDIR/sample" && cat "$TMPDIR/sample"'], text=True).strip())
""",
        env={"TMPDIR": str(scratch)},
    )
    assert result["main"] == {"ok": True, "value": "main"}
    assert result["scratch"] == {"ok": True, "value": "test"}


@needs_kernel
@pytest.mark.parametrize("kind", ["file", "package", "venv", "venv-bin"])
def test_workflow_uses_its_own_workspace_from_preview_through_run_and_delete(sandbox: Sandbox, kind: str) -> None:
    import shlex

    from tests.support.workflow_workers import create_venv, python_workflow

    folder = sandbox.other / ".chrys" / "workflows"
    if kind == "package":
        folder /= "my-demo"
    folder.mkdir(parents=True)
    code = python_workflow(
        "from pathlib import Path\n"
        "def fn(text):\n"
        "    Path('output.txt').write_text(Path('f.txt').read_text())\n"
        "    return 'ok'\n",
        "fn",
    )
    if kind == "package":
        python = sandbox.other / "python"
        python.write_text(f'#!/bin/sh\nexec {shlex.quote(sys.executable)} "$@"\n')
        python.chmod(0o700)
        code = b'# /// script\n# [tool.chrys]\n# python = "../../../python"\n# ///\n' + code
    elif kind in {"venv", "venv-bin"}:
        venv = create_venv(sandbox.root / "home" / "venvs" / "my-wf")
        site = next(venv.glob("lib/python*/site-packages"))
        (site / "workflow_fixture.py").write_text("VALUE = 'selected'\n")
        interpreter = venv if kind == "venv" else venv / "bin" / "python"
        header = f"# /// script\n# [tool.chrys]\n# python = {json.dumps(str(interpreter))}\n# ///\n"
        code = header.encode() + b"from workflow_fixture import VALUE\n" + code
    entry = folder / "my-demo.py"
    entry.write_bytes(code)
    result = sandbox.run(
        r"""
import asyncio
import pytest
from pathlib import Path
from chrys.foundation.models.workspace import Workspace
from chrys.orchestration.workflows.catalog import WorkflowCatalog
from chrys.service.llm.mock import MockChatClient
from tests.orchestration.workflows._hosting import make_host, patch_runtime

async def run():
    with pytest.MonkeyPatch.context() as patch:
        patch_runtime(patch, [MockChatClient(responses=[])])
        host = make_host(Path(CONFIG), project=Path(WS))
        try:
            await host.start()
            target = host.workflow_target("my-demo", new_session=True, workspace=Workspace(OTHER))
            prepared = await host.preview_workflow(target, trust=True)
            catalog = WorkflowCatalog(config_dir=Path(CONFIG), workdir=Path(OTHER))
            results["current"] = catalog.is_current(prepared.preview)
            results["code"] = prepared.preview.read_current_source() == prepared.preview.source.source
            host.confirm_workflow(prepared)
            outcome = await host.run_workflow_until_final(prepared)
            results["outcome"] = outcome.outcome.value
            entry = prepared.preview.source.canonical_path
            catalog.check_delete(entry)
            catalog.delete(entry)
        finally:
            await host.shutdown()

asyncio.run(run())
""",
        env={"PYTHONPATH": str(Path(__file__).resolve().parents[3])},
    )
    assert result["current"]
    assert result["code"]
    assert result["outcome"] == "completed"
    assert not entry.exists()
    assert (sandbox.other / "output.txt").read_text() == "OTHER"
    assert not (sandbox.ws / "output.txt").exists()


@needs_kernel
def test_workflow_agent_reads_the_selected_workspace_memory(sandbox: Sandbox) -> None:
    from tests.orchestration.workflows._hosting import PROFILE

    (sandbox.ws / "NOTES.md").write_text("CHAT-NOTES")
    (sandbox.other / "NOTES.md").write_text("WORKFLOW-NOTES")
    folder = sandbox.other / ".chrys" / "workflows"
    folder.mkdir(parents=True)
    (folder / "demo.py").write_text(
        "from chrys.workflows import WorkflowBuilder\nwf = WorkflowBuilder('agent')\n"
        f"node = wf.agent('node', profile={PROFILE!r})\nwf.start(node)\nwf.output(node)\nworkflow = wf.build()\n"
    )
    result = sandbox.run(
        r"""
import asyncio
import pytest
from pathlib import Path
from chrys.foundation.models.workspace import Workspace
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.profiles.agents.schema import MemoryConfig
from tests.orchestration.workflows._hosting import make_host, make_profile, patch_runtime

async def run():
    with pytest.MonkeyPatch.context() as patch:
        node = MockChatClient(responses=[MockResponse(text="done")])
        patch_runtime(patch, [MockChatClient(responses=[]), node])
        profile = make_profile()
        profile.memory = MemoryConfig(files=["NOTES.md"])
        host = make_host(Path(CONFIG), project=Path(WS), profiles=[profile])
        try:
            await host.start()
            target = host.workflow_target("demo", new_session=True, workspace=Workspace(OTHER))
            prepared = await host.preview_workflow(target, trust=True)
            host.confirm_workflow(prepared)
            outcome = await host.run_workflow_until_final(prepared, input_text="Go")
            results["outcome"] = outcome.outcome.value
            messages, options = node.call_history[-1]
            instructions = options["instructions"]
            results["workflow"] = any(
                (part.text or "").startswith("<system-reminder>\n# Auto-loaded memory\n")
                and "WORKFLOW-NOTES" in part.text
                for part in messages[-1].contents
            )
            results["chat"] = any("CHAT-NOTES" in (message.text or "") for message in messages)
            results["static"] = "WORKFLOW-NOTES" in instructions or "CHAT-NOTES" in instructions
        finally:
            await host.shutdown()

asyncio.run(run())
""",
        env={"PYTHONPATH": str(Path(__file__).resolve().parents[3])},
    )
    assert result["outcome"] == "completed"
    assert result["workflow"]
    assert not result["chat"]
    assert not result["static"]

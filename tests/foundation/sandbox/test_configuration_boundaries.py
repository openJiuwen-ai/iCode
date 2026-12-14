# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""User configuration, diagnostic probes and per-call modes cross real boundaries."""

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

from chrys.foundation import guard
from chrys.foundation.sandbox import startup
from chrys.foundation.sandbox.process.bootstrap import settings_for
from tests.support.secure_files import plant_owner_only_bytes
from tests.support.symlinks import symlink_or_skip

from .conftest import Sandbox, needs_kernel
from .test_tools_and_attacks import TOOLS


def test_owned_symlink_preserves_all_process_subsettings(tmp_path: Path) -> None:
    config = tmp_path / "config"
    config.mkdir()
    target = tmp_path / "dotfiles.yaml"
    plant_owner_only_bytes(
        target,
        b"""sandbox.backend: process
sandbox.enabled: true
sandbox.files.floor.extra: ["/extra-secret"]
sandbox.files.audit.redact_paths: true
sandbox.files.main.allow_paths: ["/main-allowed"]
sandbox.files.commands.allow_paths: ["/command-allowed"]
sandbox.files.commands.write_paths: ["/command-writable"]
""",
    )
    symlink_or_skip(config / "settings.yaml", target)
    _, decision = guard.decide(["run", "hello"], config, env={})
    assert decision.enabled
    settings = settings_for(decision, config)
    assert settings.floor_extra == ["/extra-secret"]
    assert settings.audit_redact_paths is True
    assert settings.main_allow == ["/main-allowed"]
    assert settings.shell_allow == ["/command-allowed"]
    assert settings.shell_write == ["/command-writable"]
    # A project symlink is still untrusted; only the owner-controlled user file follows links.
    assert startup.settings_doc(config / "settings.yaml") == {}


@needs_kernel
@pytest.mark.parametrize(
    "document,overrides",
    [
        ("", {}),
        ("sandbox.backend: jiuwenbox\nsandbox.enabled: true\n", {}),
        ("sandbox.backend: jiuwenbox\nsandbox.enabled: false\n", {}),
        ("sandbox.enabled: true\n", {}),
        ("", {"CHRYS_SANDBOX_BACKEND": "jiuwenbox"}),
        ("", {"CHRYS_SANDBOX_ENABLED": "1", "CHRYS_FILE_SANDBOX": "0"}),
    ],
)
def test_process_probe_is_independent_of_user_selection(
    tmp_path: Path, document: str, overrides: dict[str, str]
) -> None:
    home = tmp_path / "home"
    config = home / ".chrys"
    config.mkdir(parents=True)
    plant_owner_only_bytes(config / "settings.yaml", document.encode())
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CHRYS_", "OTEL_"))}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), CHRYS_OTEL="0", **overrides)
    child = subprocess.run(
        [
            sys.executable,
            "-c",
            'from chrys.app.cli.sandbox import main; raise SystemExit(main(["probe", "--json"]))',
        ],
        cwd=home,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert child.returncode == 0, child.stdout + child.stderr
    result = json.loads(child.stdout)
    assert result["status"] == "active"
    assert len(result["checks"]) >= 18
    assert all(check["pass"] for check in result["checks"])
    # CLI bootstrap may add upstream migration metadata. Sandbox choices must
    # remain untouched; the diagnostic subprocess uses a separate empty home.
    saved = yaml.safe_load((config / "settings.yaml").read_text())
    saved.pop("migrations", None)
    saved.pop("schema_version", None)
    assert saved == (yaml.safe_load(document) or {})
    assert not list(home.glob(".icode-sandbox-probe-*"))


@needs_kernel
def test_multi_path_call_keeps_its_mode_then_next_call_uses_new_mode(sandbox: Sandbox) -> None:
    result = sandbox.run(
        TOOLS
        + r"""
from types import SimpleNamespace
async def scenario():
    mw = middleware()
    original_respond = _respond
    async def respond(event):
        if not ASKED:
            mw.set_approval_mode(ApprovalMode.BYPASS)
        await original_respond(event)
    await BUS.unsubscribe(ApprovalRequest, _respond)
    await BUS.subscribe(ApprovalRequest, respond)
    ANSWER.update(approved=True, remember='')
    paths = [os.path.join(OTHER, 'f.txt'), os.path.join(GRANT, 'f.txt')]
    ctx = FunctionInvocationContext(
        SimpleNamespace(name='read_many', chrys_kind='filesystem.read', bound_instance=None), {'paths': paths})
    values = []
    async def read():
        for path in paths:
            with open(path) as stream:
                values.append(stream.read())
    try:
        await mw.process(ctx, read)
        first_requests = ASKED[:]
        following = await call(mw, 'read_file', path=paths[0])
        results['observed'] = {'ok': True, 'value': {
            'requests': first_requests, 'values': values,
            'following': following, 'all_requests': ASKED[:], 'may_ask_after': mw.may_ask()}}
    finally:
        await BUS.unsubscribe(ApprovalRequest, respond)
        await mw.close()
run(scenario)
"""
    )["observed"]["value"]
    assert result["values"] == ["OTHER", "GRANTED"], result
    assert [item["path"] for item in result["requests"]] == [
        str(sandbox.other / "f.txt"),
        str(sandbox.granted / "f.txt"),
    ]
    assert result["following"].startswith("Error: sandbox:")
    assert result["all_requests"] == result["requests"]
    assert result["may_ask_after"] is False


@needs_kernel
@pytest.mark.parametrize("lifetime", ["session", "workdir"])
@pytest.mark.parametrize("alias", ["canonical", "case", "filesystem"])
def test_whole_private_root_never_poison_commands(sandbox: Sandbox, lifetime: str, alias: str) -> None:
    root = "/Volumes" if sys.platform == "darwin" else "/mnt"
    if alias != "canonical":
        alternate = root.swapcase() if alias == "case" else "/System/Volumes/Data" + root
        if os.path.exists(alternate) and os.path.samefile(root, alternate):
            root = alternate
        else:
            link = sandbox.root / "private-root-alias"
            symlink_or_skip(link, Path(root))
            root = str(link)
    result = sandbox.run(
        f"LIFETIME = {lifetime!r}\nroot = {root!r}\n"
        r"""
scope = policy.Scope(key='private-root', roots=(WS,), workdir_root=WS)
def command():
    with client.scoped(scope):
        return subprocess.run(['sh', '-c', 'printf alive'], capture_output=True, text=True, check=True).stdout
check('before', command)
check('grant', lambda: RT.grant(scope, LIFETIME, root).path)
check('stored', lambda: [g.path for g in RT.grants.entries(scope.key)])
check('after', command)
# Previously persisted invalid grants must be ignored when constructing access.
legacy = RT.grants.add(scope.key, LIFETIME, root, WS, 'user', 'read')
check('legacy_after', command)
check('legacy_covered', lambda: RT.access_set(scope).covers(root))
check('revoke', lambda: RT.revoke(legacy.id).id == legacy.id)
check('recovered', command)
check('valid_grant', lambda: RT.grant(scope, LIFETIME, OTHER).path)
with client.scoped(scope):
    check('granted_read', lambda: cat(os.path.join(OTHER, 'f.txt')))
"""
    )
    assert result["grant"]["ok"] is False, result
    assert result["stored"]["value"] == [], result
    assert result["legacy_covered"]["value"] is False, result
    assert result["revoke"]["value"] is True, result
    assert all(result[key].get("value") == "alive" for key in ("before", "after", "legacy_after", "recovered")), result
    assert result["granted_read"]["value"] == "OTHER", result


@needs_kernel
def test_file_immediately_below_private_root_keeps_call_only_read(sandbox: Sandbox) -> None:
    home = sandbox.root / "home"
    home.mkdir()
    (home / "one.txt").write_text("ONE")
    result = sandbox.run(
        TOOLS
        + r"""
async def scenario():
    mw = middleware()
    original = _respond
    offers = []
    async def respond(event):
        offers.append(event.reuse_offer)
        await original(event)
    await BUS.unsubscribe(ApprovalRequest, _respond)
    await BUS.subscribe(ApprovalRequest, respond)
    ANSWER.update(approved=True, remember='')
    try:
        value = await call(mw, 'read_file', path=os.path.join(os.path.expanduser('~'), 'one.txt'))
        results['file'] = {'ok': True, 'value': value}
        results['only_call'] = {'ok': True, 'value': len(offers) == 1 and offers[0] is None}
        results['remaining'] = {'ok': True, 'value': [g.path for g in RT.grants.entries('s')]}
        results['command'] = {'ok': True, 'value': subprocess.run(
            ['sh', '-c', 'printf alive'], capture_output=True, text=True, check=True).stdout}
    finally:
        await BUS.unsubscribe(ApprovalRequest, respond)
        await mw.close()
run(scenario)
"""
    )
    assert "ONE" in result["file"]["value"], result
    assert result["only_call"]["value"] is True, result
    assert result["remaining"]["value"] == [], result
    assert result["command"]["value"] == "alive", result


@needs_kernel
@pytest.mark.parametrize("kind", ["read", "write"])
def test_remembered_folder_applies_to_remaining_paths_in_call(sandbox: Sandbox, kind: str) -> None:
    (sandbox.other / "g.txt").write_text("SECOND", encoding="utf-8")
    result = sandbox.run(
        TOOLS
        + f"\nKIND = {kind!r}\n"
        + r"""
from types import SimpleNamespace
async def scenario():
    mw = middleware()
    ANSWER.update(approved=True, remember="EXACT_TURN")
    paths = [os.path.join(OTHER, name) for name in ("f.txt", "g.txt")]
    ctx = FunctionInvocationContext(
        SimpleNamespace(name="many", chrys_kind="filesystem." + KIND, bound_instance=None), {"paths": paths})
    ran = []
    async def proceed():
        ran.append(True)
    try:
        await mw.process(ctx, proceed)
        results["observed"] = [ran, [item["path"] for item in ASKED]]
    finally:
        await mw.close()
run(scenario)
"""
    )
    assert result["observed"] == [[True], [str(sandbox.other / "f.txt")]], result

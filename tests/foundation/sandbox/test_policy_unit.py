# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The sandbox's decisions, without confining anything.

Path matching, the broker's profile checks, Seatbelt rendering, the grant
store's lifetimes and the settings precedence — the parts every kernel test
builds on.
"""

from __future__ import annotations

import contextlib
import importlib.util
import json
import os
import subprocess
import sys
from collections.abc import Generator
from dataclasses import fields
from pathlib import Path

import pytest

from chrys.foundation.sandbox.process import bootstrap, policy, spawn
from chrys.foundation.sandbox.process import client as sandbox_client
from chrys.foundation.sandbox.process import reads as sandbox_reads
from chrys.foundation.sandbox.process.client import _running_binary
from chrys.foundation.sandbox.process.grants import GrantKind, GrantStore
from chrys.foundation.sandbox.process.runtime import confine

RUNTIME = Path(confine.__file__).resolve().parent


def _load_broker():
    """The broker as the standalone process loads it (its own ``confine`` copy)."""
    spec = importlib.util.spec_from_file_location("sandbox_broker_under_test", RUNTIME / "broker.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# ----------------------------------------------------------------------- paths


@pytest.mark.parametrize(
    ("path", "root", "within"),
    [
        ("/a/b", "/a", True),
        ("/a", "/a", True),
        ("/ab", "/a", False),
        ("/a/b/c", "/a/b/", True),
        ("/x", "/", True),
        ("/a", "/a/b", False),
    ],
)
def test_is_within(path: str, root: str, within: bool) -> None:
    assert confine.is_within(path, root) is within


def test_same_or_nested_sees_through_aliases(tmp_path: Path) -> None:
    real = tmp_path / 'Secret Dir "quoted" ünï'
    (real / "inner").mkdir(parents=True)
    link = tmp_path / "alias"
    link.symlink_to(real)
    assert confine.same_or_nested(str(link / "inner"), str(real))
    assert confine.same_or_nested(str(real), str(link / "inner"))
    assert not confine.same_or_nested(str(tmp_path / "other"), str(real))
    if sys.platform == "darwin":
        upper = str(real).replace("Secret", "SECRET")
        assert confine.same_or_nested(upper, str(real))


def test_floor_covers_both_homes_and_aliases(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    account = policy.account_home()
    monkeypatch.setattr(policy, "_frozen_home", [])  # as before any confinement
    monkeypatch.setenv("HOME", str(tmp_path))
    floor = policy.floor()
    assert os.path.join(account, ".ssh") in floor
    assert confine.real(str(tmp_path / ".ssh")) in floor
    assert policy.is_protected(os.path.join(account, ".ssh", "id_rsa"))
    assert policy.is_protected(account)  # contains the floor
    assert account in policy.private_roots()
    assert confine.real(str(tmp_path)) in policy.private_roots()


def test_mentions_never_open_a_whole_private_root(tmp_path: Path) -> None:
    home = policy.home()
    found = sandbox_reads.mentioned_paths(
        [f"see @{tmp_path} and @~ and @/ and @{home} and @{tmp_path} and @missing.txt"], str(tmp_path)
    )
    assert found == [confine.real(str(tmp_path))]


def test_ancestor_configs_are_project_files_only(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(policy, "_frozen_home", [])
    monkeypatch.setenv("HOME", str(tmp_path))
    (tmp_path / "pyproject.toml").write_text("", encoding="utf-8")
    (tmp_path / ".npmrc").write_text("//registry:_authToken=x", encoding="utf-8")
    (tmp_path / "a" / "ws").mkdir(parents=True)
    (tmp_path / "a" / "package.json").write_text("{}", encoding="utf-8")
    found = policy.ancestor_configs([str(tmp_path / "a" / "ws")])
    assert found == sorted(
        [confine.real(str(tmp_path / "a" / "package.json")), confine.real(str(tmp_path / "pyproject.toml"))]
    )


# --------------------------------------------------------------- broker checks


@pytest.fixture
def broker():
    module = _load_broker()
    return module.Broker(
        {"python": sys.executable, "python_binary": _running_binary(), "floor": [], "private_roots": []}
    ), module


@pytest.mark.parametrize(
    "allow",
    [
        ["~/.ssh"],
        ["~/.ssh/config"],
        ["~"],
        ["/"],
        ["~/Library/Keychains/login.keychain-db"],
        ["~/.SSH"] if sys.platform == "darwin" else ["~/.gnupg"],
    ],
)
def test_broker_refuses_the_floor_in_any_spelling(broker, allow: list[str]) -> None:
    instance, module = broker
    with pytest.raises(module.Refused):
        instance.check({"mode": "only", "allow": [os.path.expanduser(p) for p in allow]})


def test_broker_hardens_except_profiles(broker, tmp_path: Path) -> None:
    instance, module = broker
    profile = instance.check({"mode": "except", "allow": [str(tmp_path)], "deny_roots": []})
    assert profile.protect_moves is True
    assert policy.account_home() in profile.deny_roots  # can't be dropped by the caller
    with pytest.raises(module.Refused):
        instance.check({"mode": "except", "allow": [policy.account_home()], "deny_roots": []})
    with pytest.raises(module.Refused):
        instance.check({"mode": "except", "write": [str(tmp_path)]})
    with pytest.raises(module.Refused):
        instance.check({"mode": "exec"})
    assert instance.check({"mode": "only", "allow": [str(tmp_path)]}).protect_moves is False


# --------------------------------------------------------------- seatbelt text


@pytest.mark.skipif(sys.platform != "darwin", reason="Seatbelt is macOS-only")
@pytest.mark.skipif(os.environ.get("CHRYS_TEST_SANDBOX") == "1", reason="a confined runner can't apply another profile")
def test_seatbelt_profiles_parse_with_hostile_paths(tmp_path: Path) -> None:
    odd = tmp_path / 'we"ird\\ (path) ünï'
    odd.mkdir()
    for profile in (
        confine.Profile(mode="except", allow=[str(odd)], deny_roots=[str(tmp_path)], protect_moves=True),
        confine.Profile(mode="only", allow=[str(odd)], write=[str(odd)]),
    ):
        source = confine.seatbelt_profile(profile)
        result = subprocess.run(
            ["/usr/bin/sandbox-exec", "-p", source, "/bin/ls", str(odd)],
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
            check=False,
        )
        if profile.mode == "only":
            # Parsed and applied: then exec itself is refused, as helpers want.
            assert "execvp" in result.stderr and "Operation not permitted" in result.stderr, result.stderr
        else:
            assert result.returncode == 0, (source, result.stderr)


@pytest.mark.skipif(sys.platform != "darwin", reason="Seatbelt is macOS-only")
@pytest.mark.skipif(os.environ.get("CHRYS_TEST_SANDBOX") == "1", reason="a confined runner can't apply another profile")
def test_lock_files_beside_a_readable_file_can_be_renamed(tmp_path: Path) -> None:
    """``git config --global`` writes ``~/.gitconfig.lock`` and renames it over ``~/.gitconfig``."""
    private = tmp_path / "home"
    private.mkdir()
    config = private / ".gitconfig"  # not created yet, as on a fresh machine
    profile = confine.Profile(mode="except", allow=[str(config)], deny_roots=[str(private)], protect_moves=True)
    script = f"echo a > {config}.lock && mv {config}.lock {config} && echo s > {private}/other && mv {private}/other {tmp_path}/out"
    result = subprocess.run(
        ["/usr/bin/sandbox-exec", "-p", confine.seatbelt_profile(profile), "/bin/sh", "-c", script],
        capture_output=True,
        text=True,
        stdin=subprocess.DEVNULL,
        check=False,
    )
    assert config.read_text() == "a\n"
    assert (private / "other").exists() and not (tmp_path / "out").exists(), result.stderr


def test_profile_round_trips_through_json() -> None:
    profile = confine.Profile(
        mode="except", allow=["/a"], write=[], deny_roots=["/h"], protect_moves=True, refer=["/w"]
    )
    assert confine.Profile.from_json(profile.to_json()) == profile
    assert json.loads(profile.to_json())["protect_moves"] is True


# ------------------------------------------------------------------ grants


def test_grant_lifetimes(tmp_path: Path) -> None:
    store = GrantStore(tmp_path)
    call = store.add("s1", "call", str(tmp_path / "c"))
    store.add("s1", "turn", str(tmp_path / "t"))
    store.add("s1", "session", str(tmp_path / "s"))
    store.add("s1", "workdir", str(tmp_path / "p"), workdir_root=str(tmp_path / "proj"))
    store.add("s2", "session", str(tmp_path / "other"))
    paths = store.paths("s1", str(tmp_path / "proj"))
    assert {os.path.basename(p) for p in paths} == {"c", "t", "s", "p"}
    assert "other" not in {os.path.basename(p) for p in paths}
    store.revoke(call.id)
    ended = store.end_turn("s1")
    assert {g.kind for g in ended} == {"turn"}
    assert {os.path.basename(p) for p in store.paths("s1", str(tmp_path / "proj"))} == {"s", "p"}
    # Durable kinds survive a restart; the working directory grant follows the working directory, not the session.
    reloaded = GrantStore(tmp_path)
    assert {os.path.basename(p) for p in reloaded.paths("s1", str(tmp_path / "proj"))} == {"s", "p"}
    assert {os.path.basename(p) for p in reloaded.paths("s9", str(tmp_path / "proj"))} == {"p"}
    assert {os.path.basename(p) for p in reloaded.paths("s9", str(tmp_path / "elsewhere"))} == set()
    assert {g.kind for g in reloaded.list_persisted()} == {"session", "workdir"}
    for grant in reloaded.list_persisted():
        assert reloaded.revoke_persisted(grant.id) is not None
    assert GrantStore(tmp_path).list_persisted() == []


def test_grant_store_end_turn_scopes_by_owner_when_given(tmp_path: Path) -> None:
    store = GrantStore(tmp_path)
    a_call = store.add("s1", "call", str(tmp_path / "a_call"), owner="owner-a")
    a_turn = store.add("s1", "turn", str(tmp_path / "a_turn"), owner="owner-a")
    a_once = store.add("s1", "once", str(tmp_path / "a_once"), owner="owner-a")
    b_call = store.add("s1", "call", str(tmp_path / "b_call"), owner="owner-b")
    b_turn = store.add("s1", "turn", str(tmp_path / "b_turn"), owner="owner-b")
    unowned = store.add("s1", "turn", str(tmp_path / "unowned"))
    session = store.add("s1", "session", str(tmp_path / "session"), owner="owner-a")

    ended_a = store.end_turn("s1", owner="owner-a")
    assert {g.id for g in ended_a} == {a_call.id, a_turn.id, a_once.id}
    remaining = {g.id for g in store.entries("s1")}
    assert remaining == {b_call.id, b_turn.id, unowned.id, session.id}

    # Unscoped end_turn (e.g. final release_scope) still clears all remaining temporary grants.
    ended_rest = store.end_turn("s1")
    assert {g.id for g in ended_rest} == {b_call.id, b_turn.id, unowned.id}
    assert {g.id for g in store.entries("s1")} == {session.id}


def test_grant_store_claim_turn_grants_shares_lifecycle_across_same_and_nested_dirs(tmp_path: Path) -> None:
    store = GrantStore(tmp_path)
    shared = tmp_path / "shared"
    nested = shared / "sub"
    nested.mkdir(parents=True)

    read_grant = store.add("s1", "turn", str(shared), owner="owner-a", access="read")
    write_grant = store.add("s1", "turn", str(shared), owner="owner-a", access="write")
    call_grant = store.add("s1", "call", str(shared / "single.txt"), owner="owner-a", access="read")

    # Same-dir read claims both read and write turn grants (write covers read), never the call grant.
    store.claim_turn_grants("s1", str(shared / "b.txt"), owner="owner-b", access="read")
    # Nested child write claims only the write turn grant, not the read-only turn grant.
    store.claim_turn_grants("s1", str(nested / "c.txt"), owner="owner-c", access="write")
    # Claiming a path matching a call grant must never extend that call grant.
    store.claim_turn_grants("s1", str(shared / "single.txt"), owner="owner-b", access="read")

    # Ending owner-a revokes only owner-a's unshared call grant; shared turn grants remain alive.
    ended_a = store.end_turn("s1", owner="owner-a")
    assert {g.id for g in ended_a} == {call_grant.id}
    assert {g.id for g in store.entries("s1")} == {read_grant.id, write_grant.id}

    # Ending owner-b revokes the read grant (only owner-a and owner-b held it), keeping the write grant for owner-c.
    ended_b = store.end_turn("s1", owner="owner-b")
    assert {g.id for g in ended_b} == {read_grant.id}
    assert {g.id for g in store.entries("s1")} == {write_grant.id}

    # Ending owner-c releases the last live owner of the write grant.
    ended_c = store.end_turn("s1", owner="owner-c")
    assert {g.id for g in ended_c} == {write_grant.id}
    assert store.entries("s1") == []


def test_grant_store_ignores_claim_from_retired_registered_owner(tmp_path: Path) -> None:
    store = GrantStore(tmp_path)
    shared = tmp_path / "shared"
    shared.mkdir()
    store.register_owner("s1", "owner-a")
    store.register_owner("s1", "owner-b")

    turn_grant = store.add("s1", "turn", str(shared), owner="owner-a", access="read")
    # owner-b retires before an abandoned worker thread attempts to claim owner-a's grant.
    assert store.end_turn("s1", owner="owner-b") == []
    store.claim_turn_grants("s1", str(shared / "file.txt"), owner="owner-b", access="read")

    # Ending owner-a must immediately revoke the grant instead of leaving retired owner-b pinning it.
    ended_a = store.end_turn("s1", owner="owner-a")
    assert {g.id for g in ended_a} == {turn_grant.id}
    assert store.entries("s1") == []


def test_runtime_claim_turn_grants_skips_workspace_paths_under_ancestor_grant(tmp_path: Path) -> None:
    parent = tmp_path / "parent"
    workspace = parent / "repo"
    workspace.mkdir(parents=True)
    ws_file = workspace / "README.md"
    ws_file.write_text("hi", encoding="utf-8")

    rt = object.__new__(sandbox_client.Runtime)
    rt.grants = GrantStore(tmp_path / "grants")
    rt.register_owner("s1", "owner-a")
    rt.register_owner("s1", "owner-b")
    ancestor_grant = rt.grants.add("s1", "turn", str(parent), owner="owner-a", access="read")

    scope = policy.Scope(key="s1", roots=(str(workspace),), workdir_root=str(workspace))
    with sandbox_client.scoped(scope, owner="owner-b"):
        rt.claim_turn_grants(scope.key, str(ws_file), access="read", workspace_roots=scope.roots)

    # Workspace access must not claim owner-a's out-of-workspace ancestor turn grant.
    ended_a = rt.grants.end_turn("s1", owner="owner-a")
    assert {g.id for g in ended_a} == {ancestor_grant.id}
    assert rt.grants.entries("s1") == []


def test_runtime_change_scoped_claims_rename_dest_and_symlink_parent(tmp_path: Path) -> None:
    workspace = tmp_path / "repo"
    granted_dir = tmp_path / "granted"
    workspace.mkdir()
    granted_dir.mkdir()
    target_in_ws = workspace / "target.txt"
    target_in_ws.write_text("ws", encoding="utf-8")
    link_in_granted = granted_dir / "link.txt"

    rt = object.__new__(sandbox_client.Runtime)
    rt.grants = GrantStore(tmp_path / "grants")
    rt._with_retry = lambda _pick, _msg: 0  # type: ignore[method-assign]
    rt.register_owner("s1", "owner-a")
    rt.register_owner("s1", "owner-b")
    rt.register_owner("s1", "owner-c")
    grant = rt.grants.add("s1", "turn", str(granted_dir), owner="owner-a", access="write")
    scope = policy.Scope(key="s1", roots=(str(workspace),), workdir_root=str(workspace))

    # 1) Rename from workspace into granted_dir must claim the write grant via dest.
    with sandbox_client.scoped(scope, owner="owner-b"):
        rt.change_scoped(scope, {"op": "rename", "path": str(target_in_ws), "dest": str(granted_dir / "moved.txt")})

    # 2) Symlink in granted_dir pointing back into workspace must claim granted_dir, not workspace target.
    if hasattr(os, "symlink"):
        with contextlib.suppress(OSError):
            os.symlink(str(target_in_ws), str(link_in_granted))
    with sandbox_client.scoped(scope, owner="owner-c"):
        rt.change_scoped(scope, {"op": "symlink", "path": str(link_in_granted), "target": str(target_in_ws)})

    assert rt.grants.end_turn("s1", owner="owner-a") == []
    assert rt.grants.end_turn("s1", owner="owner-b") == []
    ended_c = rt.grants.end_turn("s1", owner="owner-c")
    assert {g.id for g in ended_c} == {grant.id}
    assert rt.grants.entries("s1") == []


@pytest.mark.parametrize("kind", ["session", "workdir"])
@pytest.mark.parametrize("action", ["add", "revoke"])
def test_failed_grant_write_leaves_live_and_persisted_state_unchanged(tmp_path, monkeypatch, kind, action):
    import errno

    store = GrantStore(tmp_path / "state")
    path = str(tmp_path / "granted")
    workspace = str(tmp_path / "workspace")
    grant = store.add("s1", kind, path, workspace) if action == "revoke" else None

    def fail_write(*_args):
        raise OSError(errno.ENOSPC, "simulated full grant store")

    monkeypatch.setattr(store, "_write", fail_write)
    with pytest.raises(OSError) as raised:
        if grant is None:
            store.add("s1", kind, path, workspace)
        else:
            store.revoke(grant.id)
    assert raised.value.errno == errno.ENOSPC
    expected = [grant.path] if grant else []
    assert store.paths("s1", workspace) == expected
    assert GrantStore(tmp_path / "state").paths("s1", workspace) == expected


@pytest.mark.parametrize("kind", ["session", "workdir"])
@pytest.mark.parametrize("action", ["add", "revoke", "revoke_persisted"])
@pytest.mark.parametrize("problem", ["read-error", "invalid-json", "invalid-record"])
def test_unreadable_grant_file_aborts_mutation(tmp_path, monkeypatch, kind, action, problem):
    state = tmp_path / "state"
    store = GrantStore(state)
    workspace = str(tmp_path / "workspace")
    saved = store.add("s1", kind, str(tmp_path / "saved"), workspace)
    if action == "add":
        store = GrantStore(state)  # A new writer has no cached copy of the existing grants.
    path = state / ("workdirs.json" if kind == "workdir" else "sessions/s1.json")
    valid = path.read_bytes()
    read_text = Path.read_text

    if problem == "read-error":

        def fail_once(current, *args, **kwargs):
            if current == path:
                monkeypatch.setattr(Path, "read_text", read_text)
                raise OSError("temporary read failure")
            return read_text(current, *args, **kwargs)

        monkeypatch.setattr(Path, "read_text", fail_once)
    elif problem == "invalid-json":
        path.write_bytes(b'{"grants": [')
    else:
        raw = json.loads(valid)
        raw["grants"].append({"id": "unparseable-record"})
        path.write_text(json.dumps(raw), encoding="utf-8")
    before = path.read_bytes()

    def mutate():
        if action == "add":
            return store.add("s1", kind, str(tmp_path / "new"), workspace)
        if action == "revoke":
            return store.revoke(saved.id)
        return store.revoke_persisted(saved.id)

    with pytest.raises((OSError, ValueError)):
        mutate()
    assert path.read_bytes() == before
    path.write_bytes(valid)
    assert store.paths("s1", workspace) == [saved.path]
    changed = mutate()
    assert changed is not None
    expected = {saved.id, changed.id} if action == "add" else set()
    assert {grant.id for grant in GrantStore(state).list_persisted()} == expected


def test_once_grant_is_consumed(tmp_path: Path) -> None:
    store = GrantStore(None)
    store.add("s", "once", str(tmp_path / "f"))
    assert store.take_once("s", str(tmp_path / "f")) is not None
    assert store.take_once("s", str(tmp_path / "f")) is None


@pytest.mark.parametrize("kind", ["session", "workdir"])
def test_grant_cache_retries_read_error_without_a_file_change(tmp_path, monkeypatch, kind):
    state = tmp_path / "state"
    workspace = str(tmp_path / "workspace")
    writer = GrantStore(state)
    before = writer.add("s1", kind, str(tmp_path / "before"), workspace)
    reader = GrantStore(state)
    assert reader.paths("s1", workspace) == [before.path]

    after = writer.add("s1", kind, str(tmp_path / "after"), workspace)
    path = state / ("workdirs.json" if kind == "workdir" else "sessions/s1.json")
    original = Path.read_text

    def fail_once(current, *args, **kwargs):
        if current == path:
            monkeypatch.setattr(Path, "read_text", original)
            raise OSError("temporary read failure")
        return original(current, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", fail_once)
    assert reader.paths("s1", workspace) == []
    assert reader.paths("s1", workspace) == sorted([before.path, after.path])


# ---------------------------------------------------------------- settings


def _settings_dir(tmp_path: Path, text: str) -> Path:
    (tmp_path / "settings.yaml").write_text(text, encoding="utf-8")
    return tmp_path


def test_settings_precedence(tmp_path: Path) -> None:
    config = _settings_dir(
        tmp_path, "sandbox:\n  files:\n    enabled: true\n    on_unavailable: warn\n    floor:\n      extra: /x\n"
    )
    _, s = bootstrap.resolve_settings([], config, env={})
    assert (s.enabled, s.source, s.on_unavailable, s.floor_extra) == (True, "settings", "warn", ["/x"])
    _, s = bootstrap.resolve_settings([], config, env={"CHRYS_FILE_SANDBOX": "0"})
    assert (s.enabled, s.source) == (False, "env")
    rest, s = bootstrap.resolve_settings(["run", "--sandbox", "x"], config, env={"CHRYS_FILE_SANDBOX": "0"})
    assert (s.enabled, s.source, rest) == (True, "cli", ["run", "x"])
    _, s = bootstrap.resolve_settings([], config, env={"CHRYS_FILE_SANDBOX": "maybe"})
    assert (s.enabled, s.source) == (True, "settings")  # an invalid value doesn't override


def test_a_workdir_cannot_turn_the_sandbox_off(tmp_path: Path) -> None:
    config = (
        _settings_dir(tmp_path / "home", "sandbox.files.enabled: true\n")
        if (tmp_path / "home").mkdir() is None
        else None
    )
    workdir = tmp_path / "proj" / ".chrys"
    workdir.mkdir(parents=True)
    (workdir / "settings.yaml").write_text("sandbox:\n  files:\n    enabled: false\n", encoding="utf-8")
    _, s = bootstrap.resolve_settings(["-C", str(tmp_path / "proj")], config, env={})
    assert s.enabled is True


@pytest.mark.parametrize(
    ("user", "workdir", "trusted", "enabled", "source", "ignored"),
    [
        ("true", "false", True, True, "settings", True),
        ("false", "false", True, False, "settings", True),
        ("false", "true", True, True, "workdir", False),
        ("true", "true", True, True, "settings", False),
        ("false", "true", False, False, "settings", False),
        ("true", "false", False, True, "settings", False),
    ],
)
def test_a_workdir_can_turn_the_sandbox_on_but_not_off(
    tmp_path: Path, user: str, workdir: str, trusted: bool, enabled: bool, source: str, ignored: bool
) -> None:
    (tmp_path / "home").mkdir()
    doc = f"sandbox:\n  files:\n    enabled: {user}\nworkdir:\n  config_enabled: {str(trusted).lower()}\n"
    config = _settings_dir(tmp_path / "home", doc)
    (tmp_path / "proj" / ".chrys").mkdir(parents=True)
    (tmp_path / "proj" / ".chrys" / "settings.yaml").write_text(f"sandbox.files.enabled: {workdir}\n", encoding="utf-8")
    _, s = bootstrap.resolve_settings(["-C", str(tmp_path / "proj")], config, env={})
    assert (s.enabled, s.source, s.workdir_off_ignored) == (enabled, source, ignored)
    # An enabled user policy must not be weakened by a second workdir request.
    assert s.on_unavailable == "refuse"


def test_the_command_line_still_outranks_a_workdir(tmp_path: Path) -> None:
    (tmp_path / "home").mkdir()
    config = _settings_dir(tmp_path / "home", "workdir.config_enabled: true\n")
    (tmp_path / "proj" / ".chrys").mkdir(parents=True)
    (tmp_path / "proj" / ".chrys" / "settings.yaml").write_text("sandbox.files.enabled: true\n", encoding="utf-8")
    _, s = bootstrap.resolve_settings(["--no-sandbox", "-C", str(tmp_path / "proj")], config, env={})
    assert (s.enabled, s.source) == (False, "cli")


def test_redaction_is_read_from_the_user_settings_only(tmp_path: Path) -> None:
    (tmp_path / "home").mkdir()
    config = _settings_dir(tmp_path / "home", "sandbox.files.audit.redact_paths: true\nworkdir.config_enabled: true\n")
    assert bootstrap.resolve_settings([], config, env={})[1].audit_redact_paths is True
    (tmp_path / "home2").mkdir()
    config = _settings_dir(tmp_path / "home2", "workdir.config_enabled: true\n")
    (tmp_path / "proj" / ".chrys").mkdir(parents=True)
    (tmp_path / "proj" / ".chrys" / "settings.yaml").write_text(
        "sandbox.files.audit.redact_paths: true\n", encoding="utf-8"
    )
    assert bootstrap.resolve_settings(["-C", str(tmp_path / "proj")], config, env={})[1].audit_redact_paths is False


def test_settings_declare_what_a_workdir_may_do() -> None:
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.config.spec import METADATA_KEY, WorkdirMerge

    rules = {
        f.metadata[METADATA_KEY].key: f.metadata[METADATA_KEY].workdir_merge
        for f in fields(Settings)
        if METADATA_KEY in f.metadata
    }
    assert rules["sandbox.files.enabled"] is WorkdirMerge.ENABLE_ONLY
    for key in ("sandbox.files.on_unavailable", "sandbox.files.main.allow_paths", "sandbox.files.audit.redact_paths"):
        assert rules[key] is WorkdirMerge.DENY


def test_refusal_messages_tell_the_model_what_to_do() -> None:
    protected = sandbox_reads.refusal(sandbox_reads.Blocked("/h/.ssh/id", True), "read_file", can_ask=True)
    assert "protected" in protected and "Do not try other ways" in protected
    headless = sandbox_reads.refusal(sandbox_reads.Blocked("/h/x", False), "read_file", can_ask=False)
    assert "cannot ask the user" in headless and "working directory" in headless
    declined = sandbox_reads.refusal(sandbox_reads.Blocked("/h/x", False), "read_file", can_ask=True, rejected=True)
    assert "declined" in declined
    for text in (protected, headless, declined):
        assert text.startswith("Error: sandbox:")


def test_icode_s_own_code_is_its_install_wherever_it_is_installed() -> None:
    import chrys.foundation

    chrys_dir = confine.real(str(Path(chrys.foundation.__file__).resolve().parent.parent))
    assert chrys_dir in policy.install_paths()
    assert policy.is_write_protected(os.path.join(chrys_dir, "foundation", "guard.py"))
    assert policy.is_write_protected(policy.__file__)


@pytest.mark.skipif(
    os.environ.get("CHRYS_TEST_SANDBOX") == "1", reason="checks an unconfined process; this one is confined"
)
def test_uninstall_restores_every_function_install_replaces(monkeypatch: pytest.MonkeyPatch) -> None:
    """The hooks are the sandbox's whole footprint in the process: each one put in must come out again."""
    import builtins
    import io
    import subprocess

    from chrys.foundation.sandbox.process import patches

    names: list[tuple[object, str]] = [(os, n) for n in ("getcwd", "getcwdb", "chdir", "open", "listdir", "scandir", "mkdir", "unlink",
                               "remove", "rmdir", "replace", "rename", "symlink", "link", "truncate", "chmod",
                               "utime", "system") + (("mkfifo", "mknod", "chown", "posix_spawn", "posix_spawnp") if hasattr(os, "mkfifo") else ())]  # fmt: skip
    names += [(builtins, "open"), (io, "open"), (subprocess.Popen, "_execute_child")]
    before = {(id(owner), name): getattr(owner, name) for owner, name in names}
    monkeypatch.setattr(patches, "_installed", False)
    monkeypatch.setattr(patches, "_cwd", [os.getcwd()])
    try:
        patches.install()
        replaced = [name for owner, name in names if getattr(owner, name) is not before[(id(owner), name)]]
    finally:
        patches.uninstall()
    left = [name for owner, name in names if getattr(owner, name) is not before[(id(owner), name)]]
    assert len(replaced) == len(names), replaced
    assert left == []


@pytest.mark.skipif(os.environ.get("CHRYS_TEST_SANDBOX") == "1", reason="its children would be the broker's")
def test_a_linked_command_lasts_while_its_session_has_a_member() -> None:
    """A command's session outlives its leader while what it started runs; empty, its number may be reused."""
    import subprocess
    import sys

    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], start_new_session=True)
    try:
        assert spawn._still_the_command(child.pid, os.getpid())
        assert not spawn._still_the_command(os.getpid(), os.getppid())  # not a session leader
    finally:
        child.kill()
        child.wait()
    assert not spawn._still_the_command(child.pid, os.getpid())  # gone
    # A leader that exits leaving a process in its session: the session is still there.
    leader = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import subprocess, sys; subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])",
        ],
        start_new_session=True,
    )
    leader.wait()
    try:
        assert spawn._still_the_command(leader.pid, os.getpid())
    finally:
        import psutil

        for proc in psutil.process_iter():
            with contextlib.suppress(OSError, psutil.Error):
                if os.getsid(proc.pid) == leader.pid:
                    proc.kill()


@pytest.mark.parametrize(("abi", "ok"), [(0, False), (1, False), (2, True), (4, True)])
def test_linux_needs_landlock_abi_2(monkeypatch: pytest.MonkeyPatch, abi: int, ok: bool) -> None:
    """ABI 1 refuses every move into another folder from a confined process: tools that rename their
    files into place (uv, pip, cargo) fail. The sandbox says it is unavailable there, with the reason."""
    from chrys.foundation.sandbox.process.runtime import confine as c

    monkeypatch.setattr(c, "PLATFORM", "linux")
    monkeypatch.setattr(c, "_landlock_abi", lambda: abi)
    available, why = c.available()
    assert available is ok, why
    if abi == 1:
        assert "5.19" in why and "ABI 1" in why


def test_toolchain_folders_of_the_account_home_count_when_home_points_elsewhere(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A hook's ``uv run`` finds uv in the account's ``~/.local/bin`` even when ``$HOME`` was moved."""
    account = tmp_path / "account"
    moved = tmp_path / "moved"
    for folder in (account / ".local" / "bin", moved):
        folder.mkdir(parents=True)
    monkeypatch.setattr(policy, "home", lambda: str(moved))
    monkeypatch.setattr(policy, "account_home", lambda: str(account))
    monkeypatch.setattr(policy, "is_private", lambda p: str(p).startswith(str(tmp_path)))
    allowed = policy.child_allow(tmp_path / "config", [str(tmp_path / "ws")])
    assert confine.real(str(account / ".local" / "bin")) in allowed
    assert confine.real(str(moved / ".local" / "bin")) in allowed


@pytest.mark.parametrize("ancestor", [False, True])
def test_private_root_boundaries_match_grants_roots_profiles_and_read_offers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, ancestor: bool
) -> None:
    from chrys.foundation.sandbox.process import client

    private = tmp_path / "private"
    child = private / "child"
    child.mkdir(parents=True)
    leaf = private / "one.txt"
    leaf.write_text("single file")
    valid = confine.real(str(child))
    root = confine.real(str(private))
    broad = confine.real(str(tmp_path if ancestor else private))
    roots = [*policy.private_roots(), root]
    monkeypatch.setattr(policy, "private_roots", lambda: roots)
    rt = client.Runtime(config_dir=tmp_path / "config", settings=client.SandboxSettings())
    monkeypatch.setattr(client, "runtime", lambda: rt)
    scope = policy.Scope(key="bounds", roots=(broad, valid), workdir_root=valid)
    assert rt.register_roots("bounds", scope.roots) == [broad]
    assert rt.access_set(scope).roots == [valid]
    for access in ("read", "write"):
        with pytest.raises(client.SandboxDenied):
            rt.grant(scope, "session", broad, access=access)
    assert rt.grants.entries(scope.key) == []
    assert list(sandbox_reads.blocked_paths(scope, [broad])) == [sandbox_reads.Blocked(broad, protected=True)]
    assert list(sandbox_reads.blocked_paths(scope, [str(leaf)])) == [sandbox_reads.Blocked(str(leaf), protected=False)]
    assert sandbox_reads.offer_for(str(leaf)) is None
    offer = sandbox_reads.offer_for(str(child))
    assert offer is not None and offer.targets == (valid,)
    for allowed in (
        policy.main_allow(tmp_path / "config", [broad, valid]),
        policy.child_allow(tmp_path / "config", [broad, valid]),
        policy.child_write(tmp_path / "config", [broad, valid]),
    ):
        assert broad not in allowed and valid in allowed
    # Settings command allow lists and inherited launch grants use the same boundary.
    rt.settings.shell_allow = [broad, valid]
    rt.settings.shell_write = [broad, valid]
    profile = rt.child_profile(scope)
    assert broad not in profile.allow and broad not in profile.write_allow
    assert valid in profile.allow and valid in profile.write_allow


def test_private_root_alias_cannot_bypass_grant_boundary(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.foundation.sandbox.process import client
    from tests.support.symlinks import symlink_or_skip

    root = tmp_path / "private"
    root.mkdir()
    alias = tmp_path / "alias"
    symlink_or_skip(alias, root)
    roots = [*policy.private_roots(), confine.real(str(root))]
    monkeypatch.setattr(policy, "private_roots", lambda: roots)
    rt = client.Runtime(config_dir=tmp_path / "config", settings=client.SandboxSettings())
    scope = policy.Scope(key="alias", roots=())
    with pytest.raises(client.SandboxDenied):
        rt.grant(scope, "session", str(alias))
    assert rt.grants.entries(scope.key) == []


@pytest.mark.parametrize("write", [False, True])
@pytest.mark.parametrize("alias", ["case", "filesystem"])
def test_broker_refuses_whole_private_root_under_directory_alias(
    broker, tmp_path: Path, write: bool, alias: str
) -> None:
    from tests.support.symlinks import symlink_or_skip

    instance, module = broker
    root = tmp_path / "PrivateRoot"
    root.mkdir()
    alternate = str(root).swapcase() if alias == "case" else "/System/Volumes/Data" + str(root)
    if not (os.path.exists(alternate) and os.path.samefile(root, alternate)):
        link = tmp_path / "root-link"
        symlink_or_skip(link, root)
        alternate = str(link)
    instance.private_roots.append(str(root))
    profile = {"mode": "except", "allow": [], "deny_roots": []}
    profile["write_allow" if write else "allow"] = [alternate]
    with pytest.raises(module.Refused):
        instance.check(profile)
    child = root / "child"
    child.mkdir()
    profile["write_allow" if write else "allow"] = [os.path.join(alternate, "child")]
    assert instance.check(profile).mode == "except"


def test_grant_store_preserves_cross_process_workdir_grants(tmp_path: Path) -> None:
    config = tmp_path / "config"
    workdir_a = tmp_path / "ws-a"
    workdir_b = tmp_path / "ws-b"
    dir_a = tmp_path / "dir-a"
    dir_b = tmp_path / "dir-b"
    dir_c = tmp_path / "dir-c"
    for path in (config, workdir_a, workdir_b, dir_a, dir_b, dir_c):
        path.mkdir(parents=True)

    store_a = GrantStore(config)
    store_b = GrantStore(config)

    # Process A saves a workdir grant while Process B already loaded an empty cache.
    store_b.entries("sess-b")
    store_a.add("sess-a", "workdir", str(dir_a), workdir_root=str(workdir_a))
    # Process B saves a session grant and another workdir grant; neither may clobber A's workdir grant.
    grant_b_session = store_b.add("sess-b", "session", str(dir_b), workdir_root=str(workdir_b))
    store_b.add("sess-b", "workdir", str(dir_c), workdir_root=str(workdir_b))

    fresh = GrantStore(config)
    persisted = fresh.list_persisted()
    workdir_paths = {g.path for g in persisted if g.kind == "workdir"}
    session_paths = {g.path for g in persisted if g.kind == "session" and g.scope_key == "sess-b"}
    assert confine.real(str(dir_a)) in workdir_paths
    assert confine.real(str(dir_c)) in workdir_paths
    assert confine.real(str(dir_b)) in session_paths

    # Removing B's session grant must not drop A's workdir grant.
    store_b.revoke(grant_b_session.id)
    after_remove = GrantStore(config).list_persisted()
    assert confine.real(str(dir_a)) in {g.path for g in after_remove if g.kind == "workdir"}
    assert confine.real(str(dir_c)) in {g.path for g in after_remove if g.kind == "workdir"}


def test_grant_store_preserves_workdir_grants_across_two_real_processes(tmp_path: Path) -> None:
    config = tmp_path / "config"
    workdir_a = tmp_path / "ws-a"
    workdir_b = tmp_path / "ws-b"
    dir_a = tmp_path / "dir-a"
    dir_b = tmp_path / "dir-b"
    dir_c = tmp_path / "dir-c"
    for path in (config, workdir_a, workdir_b, dir_a, dir_b, dir_c):
        path.mkdir(parents=True)

    # Process B starts first and loads an empty GrantStore cache, then waits on stdin
    # until Process A finishes persisting a workdir grant.
    proc_b_code = (
        "import sys; from pathlib import Path; from chrys.foundation.sandbox.process.grants import GrantStore; "
        "store = GrantStore(Path(sys.argv[1])); "
        "store.entries('sess-b'); "
        "print('READY', flush=True); "
        "sys.stdin.readline(); "
        "store.add('sess-b', 'session', sys.argv[2], workdir_root=sys.argv[4]); "
        "store.add('sess-b', 'workdir', sys.argv[3], workdir_root=sys.argv[4])"
    )
    proc_a_code = (
        "import sys; from pathlib import Path; from chrys.foundation.sandbox.process.grants import GrantStore; "
        "store = GrantStore(Path(sys.argv[1])); "
        "store.add('sess-a', 'workdir', sys.argv[2], workdir_root=sys.argv[3])"
    )
    proc_b = subprocess.Popen(
        [sys.executable, "-c", proc_b_code, str(config), str(dir_b), str(dir_c), str(workdir_b)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        assert proc_b.stdout is not None and proc_b.stdin is not None
        assert proc_b.stdout.readline().strip() == "READY"
        proc_a = subprocess.run(
            [sys.executable, "-c", proc_a_code, str(config), str(dir_a), str(workdir_a)],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        assert proc_a.returncode == 0, proc_a.stderr
        proc_b.stdin.write("GO\n")
        proc_b.stdin.flush()
        _out, err = proc_b.communicate(timeout=15)
        assert proc_b.returncode == 0, err
    finally:
        if proc_b.poll() is None:
            proc_b.kill()
            proc_b.wait(timeout=5)

    persisted = GrantStore(config).list_persisted()
    workdir_paths = {g.path for g in persisted if g.kind == "workdir"}
    session_paths = {g.path for g in persisted if g.kind == "session" and g.scope_key == "sess-b"}
    assert confine.real(str(dir_a)) in workdir_paths
    assert confine.real(str(dir_c)) in workdir_paths
    assert confine.real(str(dir_b)) in session_paths


def test_running_grant_store_observes_cross_process_add_and_cli_revoke(tmp_path: Path) -> None:
    config = tmp_path / "config"
    workdir = tmp_path / "ws"
    target = tmp_path / "granted"
    for path in (config, workdir, target):
        path.mkdir(parents=True)

    running = GrantStore(config)
    # Prime the running window's cache before another process writes or revokes.
    assert running.paths("sess-live", str(workdir)) == []

    add_proc = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "import sys; from pathlib import Path; from chrys.foundation.sandbox.process.grants import GrantStore; "
                "g = GrantStore(Path(sys.argv[1])).add('sess-other', 'workdir', sys.argv[2], workdir_root=sys.argv[3]); "
                "print(g.id)"
            ),
            str(config),
            str(target),
            str(workdir),
        ],
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert add_proc.returncode == 0, add_proc.stderr
    grant_id = add_proc.stdout.strip()
    assert running.paths("sess-live", str(workdir)) == [confine.real(str(target))]
    assert any(g.id == grant_id for g in running.entries("sess-live", str(workdir)))

    revoke_proc = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "import sys; from pathlib import Path; from chrys.foundation.sandbox.process.grants import GrantStore; "
                "assert GrantStore(Path(sys.argv[1])).revoke_persisted(sys.argv[2]) is not None"
            ),
            str(config),
            grant_id,
        ],
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert revoke_proc.returncode == 0, revoke_proc.stderr
    assert running.paths("sess-live", str(workdir)) == []
    assert all(g.id != grant_id for g in running.entries("sess-live", str(workdir)))
    assert all(g.id != grant_id for g in running.entries())


@pytest.mark.parametrize("kind", ["session", "workdir"])
def test_grant_cache_refreshes_after_an_interleaved_persisted_add(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: GrantKind
) -> None:
    first = GrantStore(tmp_path / "state")
    second = GrantStore(tmp_path / "state")
    workdir = str(tmp_path / "workspace")
    first_path = str(tmp_path / "first")
    second_path = str(tmp_path / "second")
    actual_lock = first._file_lock

    @contextlib.contextmanager
    def write_after_unlock(path: Path) -> Generator[None]:
        with actual_lock(path):
            yield
        second.add("chat", kind, second_path, workdir_root=workdir)

    monkeypatch.setattr(first, "_file_lock", write_after_unlock)
    first.add("chat", kind, first_path, workdir_root=workdir)

    expected = {confine.real(first_path), confine.real(second_path)}
    assert {entry.path for entry in first.list_persisted()} == expected
    assert set(first.paths("chat", workdir)) == expected


@pytest.mark.parametrize("relative", [True, False])
@pytest.mark.parametrize("repository", ["repo/.git", "project.git"])
def test_worktree_backlink_is_relative_to_its_metadata(tmp_path: Path, relative: bool, repository: str) -> None:
    root = tmp_path.resolve()
    common = root / repository
    linked = common / "worktrees" / "topic"
    for directory in (linked, common / "objects", common / "refs", root / "topic"):
        directory.mkdir(parents=True)
    for directory in (common, linked):
        (directory / "HEAD").write_text("ref: refs/heads/topic", encoding="utf-8")
    marker = root / "topic" / ".git"
    marker.write_text("gitdir: " + os.path.relpath(linked, marker.parent), encoding="utf-8")
    (linked / "commondir").write_text(os.path.relpath(common, linked) if relative else str(common), encoding="utf-8")
    backlink = linked / "gitdir"
    backlink.write_text(os.path.relpath(marker, linked) if relative else str(marker), encoding="utf-8")
    assert policy.git_write_paths(str(marker.parent)) == [str(common)]
    subdir = marker.parent / "sub"
    subdir.mkdir()
    assert policy.git_write_paths(str(subdir)) == []
    assert policy.git_write_paths(str(subdir), opened=[str(marker.parent)]) == [str(common)]
    backlink.write_text(str(marker.with_name(".GIT")), encoding="utf-8")
    assert policy.git_write_paths(str(marker.parent)) == []
    backlink.write_text("../other/.git", encoding="utf-8")
    assert policy.git_write_paths(str(marker.parent)) == []


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (r'"../../../app#1\"copy"', '../../../app#1"copy'),
        (r"../../../mod\\name", "../../../mod\\name"),
        (r'"../../../bad\q"', ""),
        ('"../../../unfinished', ""),
        ("../../../name # comment", ""),
    ],
)
def test_git_config_path(raw: str, expected: str) -> None:
    assert policy._git_config_path(raw) == expected


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX socket descriptors")
def test_slot_start_failure_returns_descriptor_and_releases_slot(broker, monkeypatch: pytest.MonkeyPatch) -> None:
    import socket
    from unittest.mock import Mock

    instance, module = broker
    monkeypatch.setattr(module.threading.Thread, "start", Mock(side_effect=RuntimeError("thread unavailable")))
    left, right = socket.socketpair()
    with left, right:
        with pytest.raises(RuntimeError, match="thread unavailable"):
            instance._start_slot({}, left.fileno())
        assert instance._slot_threads == 0
        assert not instance._slot_pids
        os.fstat(left.fileno())  # caller still owns it on failure


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX broker")
def test_watcher_start_failure_reaps_the_child_before_reporting(broker, monkeypatch: pytest.MonkeyPatch) -> None:
    import socket
    from unittest.mock import Mock

    instance, module = broker
    child = Mock(pid=1234)
    stop = Mock()
    monkeypatch.setattr(module, "kill_session", stop)
    monkeypatch.setattr(module.threading.Thread, "start", Mock(side_effect=RuntimeError("thread unavailable")))
    monkeypatch.setattr(module.subprocess, "Popen", Mock(return_value=child))
    monkeypatch.setattr(instance, "_launch", lambda *args: (["example"], None, -1))
    slot = instance._new_slot()
    left, right = socket.socketpair()
    with left, right:
        module.confine.send(right, {"op": "run", "argv": ["example"]})
        instance._run_slot({"mode": "except", "restrict_writes": True}, left, slot)
        reply, _ = module.confine.recv(right)
    stop.assert_called_once_with(child.pid)
    child.wait.assert_called_once()
    assert child.pid not in module._live and instance.slot_pid(slot) == 0
    assert reply["exit"] != 0 and "monitor" in reply["error"]


def test_user_settings_at_home_are_not_a_workdir_override(tmp_path: Path) -> None:
    config = tmp_path / ".chrys"
    config.mkdir()
    _settings_dir(config, "workdir.config_enabled: true\nsandbox.files.enabled: false\n")
    _, settings = bootstrap.resolve_settings(["-C", str(tmp_path), "--sandbox"], config, env={})
    assert settings.enabled and not settings.workdir_off_ignored


@pytest.mark.parametrize(
    ("extension", "common", "local", "expected"),
    [
        ("true", "other", "mod", True),
        ("2", "other", "mod", True),
        ("-3", "other", "mod", True),
        ("0x10", "other", "mod", True),
        ("01k", "other", "mod", True),
        ("-0", "other", "mod", False),
        ("08", "other", "mod", False),
        ("2g", "other", "mod", False),
        ("2oops", "other", "mod", False),
        ("true", "mod", "other", False),
        ("false", "other", "mod", False),
        ("false", "mod", "other", True),
        ("true", "mod", None, True),
    ],
)
def test_module_worktree_config_precedence(
    tmp_path: Path, extension: str, common: str, local: str | None, expected: bool
) -> None:
    linked = tmp_path / "metadata"
    linked.mkdir()
    (linked / "config").write_text(
        f"[core]\nworktree = ../{common}\n[extensions]\nworktreeConfig = {extension}\n", encoding="utf-8"
    )
    if local is not None:
        (linked / "config.worktree").write_text(f"[core]\nworktree = ../{local}\n", encoding="utf-8")
    marker = tmp_path / "mod" / ".git"
    marker.parent.mkdir()
    assert policy._module_names_back(str(linked), str(marker), policy._read_small) is expected

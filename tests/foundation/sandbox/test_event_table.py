# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""What each boundary event does to a session's read set and its helper.

One test per kind of event (session start and end, grants, revocations, turn ends). No
process starts: the helper is a stand-in that records being retired, so these
pin the bookkeeping that the real-kernel tests then exercise.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest

from chrys.foundation import guard
from chrys.foundation.platform import files
from chrys.foundation.sandbox.process import client, policy, reads
from chrys.foundation.sandbox.process.grants import GrantKind
from chrys.foundation.sandbox.process.guard import GUARD
from chrys.foundation.sandbox.process.runtime import confine
from tests.support.symlinks import symlink_or_skip


class _Helper:
    def __init__(self, paths: list[str]) -> None:
        self.paths = frozenset(paths)
        self.writes: frozenset[str] = frozenset()
        self.closed = False
        self.scratch_dropped = False

    def retire(self) -> None:
        self.closed = True


@pytest.fixture
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A home directory of its own: everything under it is private."""
    root = Path(confine.real(str(tmp_path)))
    for name in ("config", "ws", "ws2", "extra", "other"):
        (root / name).mkdir()
    (root / "other" / "f.txt").write_text("x", encoding="utf-8")
    (root / "other" / "g.txt").write_text("y", encoding="utf-8")
    # Starting a broker freezes HOME in place. Keep that snapshot local
    # to the fixture just like the environment it came from.
    monkeypatch.setattr(policy, "_frozen_home", [])
    monkeypatch.setenv("HOME", str(root))
    monkeypatch.setattr(policy, "private_roots", lambda: [str(root)])
    monkeypatch.setattr(policy, "is_private", lambda p: confine.is_within(p, str(root)))
    return root


@pytest.fixture
def rt(home: Path, monkeypatch: pytest.MonkeyPatch) -> client.Runtime:
    runtime = client.Runtime(config_dir=home / "config", settings=client.SandboxSettings(enabled=True))

    def spawn(paths: list[str], *, writes: list[str]) -> _Helper:
        helper = _Helper(paths)
        helper.writes = frozenset(writes)
        return helper

    monkeypatch.setattr(runtime, "_spawn_helper", spawn)
    return runtime


def _scope(home: Path, *roots: str, key: str = "s1") -> policy.Scope:
    paths = tuple(str(home / r) for r in roots)
    return policy.Scope(key=key, roots=paths, workdir_root=paths[0])


def _reads(rt: client.Runtime, scope: policy.Scope) -> set[str]:
    return set(rt.access_set(scope).paths())


def _helper(rt: client.Runtime, scope: policy.Scope) -> _Helper:
    """The scope's helper; ``paths`` leaves out the scratch and cache folders every helper may write."""
    helper = rt._scope_helper(scope)
    assert isinstance(helper, _Helper)
    if not helper.scratch_dropped:
        access = rt.access_set(scope)
        helper.scratch_dropped = True
        helper.paths = frozenset(helper.paths - (set(rt.write_set(scope)) - set(access.paths())))
    return helper


def test_scoped_io_checks_the_floor_once_per_operation(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    scope = _scope(home, "ws")
    rt._scope_helper(scope)  # Warm the write policy before counting read checks.
    monkeypatch.setattr(_Helper, "request", lambda self, message: 42, raising=False)
    calls = 0

    def floor(extra):
        nonlocal calls
        calls += 1
        return [str(home / ("other" if calls <= 2 else "ws"))]

    monkeypatch.setattr(policy, "floor", floor)
    assert rt.opendir_scoped(scope, str(home / "ws")) == 42
    assert calls == 1
    assert rt.open_scoped(scope, str(home / "ws" / "input"), os.O_RDONLY) == 42
    assert calls == 2
    with pytest.raises(client.SandboxDenied):
        rt.opendir_scoped(scope, str(home / "ws"))


def test_session_start_sets_the_workspace(rt: client.Runtime, home: Path) -> None:
    scope = _scope(home, "ws")
    rt.bind_scope(scope)
    assert _reads(rt, scope) == {str(home / "ws")}
    assert _helper(rt, scope).paths == {str(home / "ws")}


def test_switching_workspace_replaces_it_and_retires_the_helper(rt: client.Runtime, home: Path) -> None:
    old = _scope(home, "ws")
    rt.bind_scope(old)
    first = _helper(rt, old)
    new = _scope(home, "ws2")
    rt.bind_scope(new)
    assert first.closed
    assert _reads(rt, new) == {str(home / "ws2")}
    assert _helper(rt, new).paths == {str(home / "ws2")}


def test_additional_directories_add_to_it_and_retire_the_helper(rt: client.Runtime, home: Path) -> None:
    only = _scope(home, "ws")
    rt.bind_scope(only)
    first = _helper(rt, only)
    both = _scope(home, "ws", "extra")
    rt.bind_scope(both)
    assert first.closed
    assert _helper(rt, both).paths == {str(home / "ws"), str(home / "extra")}


def test_this_call_only_covers_one_file_until_revoked(rt: client.Runtime, home: Path) -> None:
    scope = _scope(home, "ws")
    rt.bind_scope(scope)
    target = str(home / "other" / "f.txt")
    grant = rt.grant(scope, "call", target)
    access = rt.access_set(scope)
    assert access.covers(target)
    assert not access.covers(str(home / "other" / "g.txt"))
    rt.revoke(grant.id)
    assert not rt.access_set(scope).covers(target)


@pytest.mark.parametrize("kind", ["turn", "session"])
def test_a_grant_widens_the_set_and_retires_the_helper(rt: client.Runtime, home: Path, kind: GrantKind) -> None:
    scope = _scope(home, "ws")
    rt.bind_scope(scope)
    first = _helper(rt, scope)
    rt.grant(scope, kind, str(home / "other"))
    assert first.closed
    assert _helper(rt, scope).paths == {str(home / "ws"), str(home / "other")}


def test_turn_end_removes_turn_grants_only_and_retires_the_helper(rt: client.Runtime, home: Path) -> None:
    scope = _scope(home, "ws")
    rt.bind_scope(scope)
    rt.grant(scope, "turn", str(home / "other"))
    rt.grant(scope, "session", str(home / "extra"))
    widened = _helper(rt, scope)
    rt.end_turn(scope.key)
    assert widened.closed
    assert _reads(rt, scope) == {str(home / "ws"), str(home / "extra")}
    assert _helper(rt, scope).paths == {str(home / "ws"), str(home / "extra")}


def test_revoking_narrows_at_once_and_retires_the_helper(rt: client.Runtime, home: Path) -> None:
    scope = _scope(home, "ws")
    rt.bind_scope(scope)
    grant = rt.grant(scope, "session", str(home / "other"))
    widened = _helper(rt, scope)
    rt.revoke(grant.id)
    assert widened.closed
    assert _reads(rt, scope) == {str(home / "ws")}


def test_a_workdir_grant_reaches_other_sessions_of_the_workdir_only(rt: client.Runtime, home: Path) -> None:
    scope = _scope(home, "ws")
    rt.bind_scope(scope)
    rt.grant(scope, "workdir", str(home / "other"))
    assert str(home / "other") in _reads(rt, _scope(home, "ws", key="s2"))
    assert str(home / "other") not in _reads(rt, _scope(home, "ws2", key="s3"))
    if confine.PLATFORM == "macos" and (home / "WS").exists() and (home / "WS").samefile(home / "ws"):
        assert str(home / "other") in _reads(rt, _scope(home, "WS", key="s4"))


def test_session_end_stops_the_helper_after_its_last_owner(rt: client.Runtime, home: Path) -> None:
    scope = _scope(home, "ws")
    rt.hold_scope(scope.key)
    rt.hold_scope(scope.key)
    rt.bind_scope(scope)
    helper = _helper(rt, scope)
    rt.release_scope(scope.key)
    assert not helper.closed
    rt.release_scope(scope.key)
    assert helper.closed
    assert scope.key not in rt._scopes


def test_a_protected_path_is_never_added(home: Path) -> None:
    (home / "keys").mkdir()
    settings = client.SandboxSettings(enabled=True, floor_extra=[str(home / "keys")])
    rt = client.Runtime(config_dir=home / "config", settings=settings)
    scope = _scope(home, "ws")
    rt.bind_scope(scope)
    with pytest.raises(client.SandboxDenied):
        rt.grant(scope, "session", str(home / "keys"))
    assert str(home / "keys") not in _reads(rt, scope)


def test_sessions_do_not_see_each_others_set(rt: client.Runtime, home: Path) -> None:
    one, two = _scope(home, "ws", key="s1"), _scope(home, "ws2", key="s2")
    rt.bind_scope(one)
    rt.bind_scope(two)
    rt.grant(one, "session", str(home / "other"))
    assert _reads(rt, two) == {str(home / "ws2")}


def test_unrelated_scope_and_unowned_denials_are_audited_without_call_notification(rt: client.Runtime) -> None:
    with client.collect_tool_denials("s1", "call-a") as captured:
        rt.record_denial("/a", "s1", "read_file", "refused")
        rt.record_denial("/b", "s2", "grep", "protected")
    rt.record_denial("/unowned", "s1", "", "denied")
    assert [d.path for d in captured] == ["/a"]
    assert [d.path for d in rt.denials] == ["/a", "/b", "/unowned"]


def test_redacted_logs_keep_paths_out_and_digests_stable(home: Path) -> None:
    settings = client.SandboxSettings(enabled=True, audit_redact_paths=True)
    runtime = client.Runtime(config_dir=home / "config", settings=settings)
    runtime.audit("deny", path=str(home / "other"), scope="s1")
    runtime.audit("deny", path=str(home / "other"), scope="s1")
    runtime.audit("helper_started", paths=[str(home / "ws")])
    text = runtime.audit_path.read_text(encoding="utf-8")
    assert str(home) not in text
    digests = [line for line in text.splitlines() if '"deny"' in line]
    digest = runtime.logged_path(str(home / "other"))
    assert digest.startswith("hmac:") and all(digest in line for line in digests)
    key = (home / "config" / "sandbox" / "audit.key").stat()
    assert key.st_mode & 0o077 == 0
    again = client.Runtime(config_dir=home / "config", settings=settings)
    assert again.logged_path(str(home / "other")) == digest


def test_audit_preserves_undecodable_filename_bytes(rt: client.Runtime) -> None:
    path = "/workspace/文件-\udcff"
    rt.record_denial(path, "s1", "read_file", "refused")
    record = json.loads(rt.audit_path.read_text(encoding="utf-8"))
    assert record["path"] == path


def test_logs_hold_paths_when_redaction_is_off(rt: client.Runtime, home: Path) -> None:
    rt.audit("deny", path=str(home / "other"), scope="s1")
    assert str(home / "other") in rt.audit_path.read_text(encoding="utf-8")


def test_service_helper_scans_ancestor_configs_once_per_start(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = str(home / "ws")
    rt.register_roots("launch", [root])
    scans = []
    original = policy.ancestor_configs

    def count(roots, extra):
        scans.append(tuple(roots))
        return original(roots, extra)

    monkeypatch.setattr(policy, "ancestor_configs", count)
    helper = rt._service()
    assert scans == [(root,)]
    assert rt._service() is helper
    assert scans == [(root,)]
    helper.retire()
    assert rt._service() is not helper
    assert scans == [(root,), (root,)]


def test_committed_workspaces_replace_launch_and_outlive_replaced_owners(rt: client.Runtime, home: Path) -> None:
    first, second, extra = (str(home / name) for name in ("ws", "ws2", "extra"))
    rt.register_roots("launch", [first])
    rt.hold_scope("a")
    rt.prepare_workspace_activation("a", [first])()
    rt.hold_scope("b")
    rt.prepare_workspace_activation("b", [extra])()
    rt.hold_scope("a")
    activate = rt.prepare_workspace_activation("a", [second, extra])
    assert rt.service_covers(first) and not rt.service_covers(second)
    activate()
    rt.release_scope("a")
    rt.bind_scope(policy.Scope(key="a", roots=(first,), workdir_root=first))
    assert rt.service_covers(second) and rt.service_covers(extra)
    assert not rt.service_covers(first)
    rt.prepare_workspace_activation("a", [second])()
    rt.release_scope("b")
    assert rt.service_covers(second) and not rt.service_covers(extra)
    rt.release_scope("a")
    assert not rt.service_paths()


def test_public_workspace_is_a_command_workdir_without_a_read_helper(
    rt: client.Runtime, home: Path, tmp_path_factory: pytest.TempPathFactory
) -> None:
    public = confine.real(str(tmp_path_factory.mktemp("public")))
    assert not policy.is_private(public)
    rt.register_roots("launch", [public])
    assert public in rt.child_profile(None, cwd=public).write_allow
    rt.hold_scope("s")
    rt.prepare_workspace_activation("s", [public])()
    assert public in rt.child_profile(None, cwd=public).write_allow
    assert public not in rt.child_profile(None, cwd=str(home / "other")).write_allow
    assert not rt.service_paths()
    rt.release_scope("s")
    assert public not in rt.child_profile(None, cwd=public).write_allow


@pytest.mark.parametrize("workflow", [False, True])
def test_agent_working_directories_follow_only_the_current_launch(
    rt: client.Runtime, home: Path, workflow: bool
) -> None:
    primary, extra, external = (confine.real(str(home / p)) for p in ("ws", "extra", "external"))

    def working_dirs() -> set[str]:
        return {primary, extra, external}.intersection(rt.child_profile(None, cwd=primary).write_allow)

    if not workflow:
        rt.prepare_workspace_activation("chat", [primary, extra])()
    with guard.workspace_context((primary, extra) if workflow else ()):
        assert working_dirs() == {primary}
        with GUARD.launching_configured(agent_directories=(extra, external)):
            assert working_dirs() == {primary, extra}
            with pytest.raises(OSError), GUARD.launching_configured(workspace_roots=(external,)):
                assert working_dirs() == set()
                raise OSError("launch failed")
            assert working_dirs() == {primary, extra}
        assert working_dirs() == {primary}


def test_switch_retires_old_tool_helper_before_next_call(rt: client.Runtime, home: Path) -> None:
    old = _scope(home, "ws")
    rt.hold_scope(old.key)
    rt.prepare_workspace_activation(old.key, list(old.roots))()
    rt.bind_scope(old)
    previous = _helper(rt, old)
    rt.hold_scope(old.key)
    rt.prepare_workspace_activation(old.key, list(old.roots))()
    assert not previous.closed
    rt.prepare_workspace_activation(old.key, [str(home / "ws2")])()
    rt.release_scope(old.key)
    assert previous.closed
    assert old.key not in rt._scopes
    assert old.roots[0] not in rt._git_write_paths
    rt.release_scope(old.key)


def test_unavailable_write_grant_is_not_offered(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(client, "runtime", lambda: rt)
    monkeypatch.setattr(policy, "install_paths", lambda: [str(home / "other/install")])
    path = str(home / "other/f.txt")
    scope = _scope(home, "ws")
    with pytest.raises(client.SandboxDenied):
        rt.grant(scope, "call", reads.grant_target(path), access="write")
    assert list(reads.blocked_writes(scope, [path])) == [reads.Blocked(path, protected=True)]


def test_workspace_status_tracks_live_owners(rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(client, "_runtime", rt)
    rt.status.state = "active"
    root, project = str(home), str(home / "ws")
    rt.register_roots("launch", [root])
    rt.hold_scope("a")
    rt.prepare_workspace_activation("a", [root])()
    assert len(client.status().reasons) == 1
    rt.prepare_workspace_activation("a", [project])()
    assert client.status().label() == "active"
    assert not client.status().reasons
    rt.prepare_workspace_activation("a", [project, root])()
    assert client.status().label() == "degraded"
    rt.hold_scope("b")
    rt.prepare_workspace_activation("b", [root])()
    rt.prepare_workspace_activation("a", [project])()
    assert client.status().label() == "degraded"
    rt.release_scope("b")
    assert client.status().label() == "active"
    rt.prepare_workspace_activation("a", [root])()
    rt._broker_lost("test disconnect")
    rt.release_scope("a")
    assert client.status().label() == "degraded"
    assert client.status().reasons == ["broker lost: test disconnect"]


def test_additional_read_restriction_reports_protected_outside_home(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch, tmp_path_factory: pytest.TempPathFactory
) -> None:
    monkeypatch.setattr(client, "runtime", lambda: rt)
    outside = tmp_path_factory.mktemp("outside")
    path = confine.real(str(outside / "example.txt"))
    assert not policy.is_private(path)
    rt.settings.floor_extra = [path]
    assert list(reads.blocked_paths(_scope(home, "ws"), [path])) == [reads.Blocked(path, protected=True)]
    assert not list(reads.blocked_paths(_scope(home, "ws"), [str(outside)]))


def test_rollback_scope_retires_only_its_own_resources(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(client, "_runtime", rt)
    scope = _scope(home, "ws")
    with reads.session_scope(scope.key, list(scope.roots), scope.workdir_root):
        helper = rt._scope_helper(scope)
        assert isinstance(helper, _Helper)
        with reads.session_scope(scope.key, list(scope.roots), scope.workdir_root):
            assert not helper.closed
        assert not helper.closed
    assert helper.closed
    assert scope.key not in rt._scopes
    assert f"scope:{scope.key}" not in rt._service_roots

    rt.hold_scope(scope.key)
    try:
        with reads.session_scope(scope.key, list(scope.roots), scope.workdir_root):
            active = _helper(rt, scope)
        assert not active.closed
    finally:
        rt.release_scope(scope.key)
    assert active.closed


def test_public_read_denial_is_reported_without_a_preflight(rt, home, monkeypatch, tmp_path_factory):
    from chrys.foundation.sandbox.process import patches

    monkeypatch.setattr(client, "_runtime", rt)
    path = confine.real(str(tmp_path_factory.mktemp("public")))
    rt.settings.floor_extra = [path]
    scope = _scope(home, "ws")
    with client.scoped(scope), client.collect_tool_denials(scope.key, "tool") as denials:
        patches._fallback_fd(path, os.O_RDONLY)
        patches._fallback_dir_fd(path)
    assert [(event.path, event.outcome) for event in denials] == [(path, "protected")] * 2


@pytest.mark.skipif(sys.platform == "win32", reason="the POSIX parent walk")
@pytest.mark.parametrize("long_alias", [False, True])
def test_confined_parent_walk_preserves_nested_directory_under_alias(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch, long_alias: bool
) -> None:
    short, long = home / "short", home / "long" / "project"
    start, alias = (short, long) if long_alias else (long, short)
    nested = start / "settings"
    nested.mkdir(parents=True)
    alias.parent.mkdir(exist_ok=True)
    symlink_or_skip(alias, start, target_is_directory=True)
    original = os.open

    def open_below_root(path, *args, **kwargs):
        if path == "/":
            raise PermissionError(13, "refused", path)
        return original(path, *args, **kwargs)

    monkeypatch.setattr(os, "open", open_below_root)
    rt.main_allow = [str(start)]
    monkeypatch.setattr(client, "_runtime", rt)
    monkeypatch.setattr(guard, "_current", GUARD)
    fd, name = files._open_posix_parent(alias / "settings" / "config.yaml")
    try:
        assert name == "config.yaml"
        assert os.path.samestat(os.fstat(fd), nested.stat())
    finally:
        os.close(fd)


def test_an_existing_turn_grant_becoming_hard_linked_does_not_disable_the_workspace(
    rt: client.Runtime, home: Path
) -> None:
    scope = _scope(home, "ws")
    target = home / "other" / "f.txt"
    rt.grant(scope, "turn", str(target), source="mention")
    first = _helper(rt, scope)
    assert str(target) in first.paths
    target.with_name("copy.txt").hardlink_to(target)
    assert _helper(rt, scope).paths == {str(home / "ws")}
    assert first.closed


def test_grants_refresh_once_and_reload_after_last_owner(rt, home, monkeypatch):
    scope = _scope(home, "ws")
    rt.hold_scope(scope.key)
    rt.hold_scope(scope.key)
    saved = rt.grant(scope, "session", str(home / "other"))
    assert saved is not None
    seen = []
    original = rt.grants._file_sig

    def observe(path):
        seen.append(path.name)
        return original(path)

    monkeypatch.setattr(rt.grants, "_file_sig", observe)
    assert saved.path in _reads(rt, scope)
    assert seen == [f"{scope.key}.json", "workdirs.json"]
    rt.release_scope(scope.key)
    assert saved in rt.grants.entries()
    rt.release_scope(scope.key)
    assert scope.key not in rt.grants._session_sigs
    assert saved not in rt.grants.entries()
    assert saved.path in _reads(rt, scope)

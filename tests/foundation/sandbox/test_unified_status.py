# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Status distinguishes selection, probe readiness and actual enforcement."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from chrys.app.cli import sandbox as cli
from chrys.foundation import guard
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.user_settings import user_settings_path
from tests.support.secure_files import plant_owner_only_bytes


@pytest.mark.parametrize("backend", ["process", "jiuwenbox"])
def test_status_reports_the_selected_scope_without_claiming_a_session_is_guarded(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], backend: str
) -> None:
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    path = user_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    plant_owner_only_bytes(path, f"sandbox:\n  backend: {backend}\n  enabled: true\n".encode())
    freeze_process_env()
    monkeypatch.setattr(cli, "_config_dir", lambda: path.parent)
    monkeypatch.setattr(guard, "_current", guard._NoGuard())
    probes: list[str] = []

    def probe() -> tuple[bool, str]:
        probes.append("probe")
        return True, "throwaway child only"

    monkeypatch.setattr(cli.confine, "available", lambda: (True, "test mechanism"))
    monkeypatch.setattr(cli, "_live_check", probe)
    assert cli.main(["status", "--json"]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["backend"] == backend
    assert report["selected_backend"] == backend
    assert report["selected_enabled"] is True
    assert report["enabled_at_next_start"] is True
    assert report["active_in_this_process"] is False
    assert report["scope"] == ("file_and_command_access" if backend == "process" else "shell_commands")
    assert report["works"] is (True if backend == "process" else None)
    assert probes == ["probe"]
    assert cli.main(["status", "--session", "example", "--json"]) == 0
    detailed = json.loads(capsys.readouterr().out)
    assert detailed["session"] == "example"
    assert detailed["backend"] == "process" and detailed["scope"] == "file_and_command_access"
    assert detailed["works"] is True
    for key in ("selected_backend", "enabled_at_next_start", "selected_enabled"):
        assert detailed[key] == report[key]
    assert cli.main(["status", "--session", "example"]) == 0
    assert f"sandbox ON ({backend}," in capsys.readouterr().out


def test_invalid_status_selection_does_not_emit_a_misleading_off_report(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    plant_owner_only_bytes(tmp_path / "settings.yaml", b"sandbox.backend: typo\nsandbox.enabled: true\n")
    monkeypatch.setattr(cli, "_config_dir", lambda: tmp_path)
    assert cli.main(["status", "--json"]) == 2
    captured = capsys.readouterr()
    error = json.loads(captured.out)
    assert set(error) == {"code", "error"}
    assert error["code"] == "sandbox_config_error"
    assert "sandbox.backend" in error["error"]
    assert not captured.err
    assert cli.main(["status"]) == 2
    captured = capsys.readouterr()
    assert not captured.out
    assert "sandbox.backend" in captured.err


@pytest.mark.parametrize("json_output", [False, True])
@pytest.mark.parametrize("available", [False, True])
def test_default_status_exposes_process_capability_independently(monkeypatch, capsys, json_output, available):
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.setattr(cli.confine, "available", lambda: (available, "test mechanism"))
    monkeypatch.setattr(cli, "_live_check", lambda: (True, "throwaway child only"))
    assert cli.main(["status", *(["--json"] if json_output else [])]) == 0
    output = capsys.readouterr().out
    if json_output:
        report = json.loads(output)
        assert report["selected_backend"] == "jiuwenbox"
        assert report["selected_enabled"] is False
        assert report["backends"]["process"]["supported"] is available
        assert report["backends"]["process"]["works"] is available
        assert report["backends"]["jiuwenbox"]["works"] is None
    else:
        assert "process" in output and "test mechanism" in output


@pytest.mark.parametrize("backend", ["", "jiuwenbox", "process"])
def test_status_reports_process_probe_timeout_without_failing_json_report(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str], backend: str
) -> None:
    import subprocess

    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    yaml_text = f"sandbox.backend: {backend}\nsandbox.enabled: true\n" if backend else "{}\n"
    plant_owner_only_bytes(tmp_path / "settings.yaml", yaml_text.encode())
    freeze_process_env()
    monkeypatch.setattr(cli, "_config_dir", lambda: tmp_path)
    monkeypatch.setattr(cli.confine, "available", lambda: (True, "test mechanism"))

    def timed_out(*_args: object, **_kwargs: object) -> object:
        raise subprocess.TimeoutExpired(cmd=["python"], timeout=30)

    monkeypatch.setattr(cli.subprocess, "run", timed_out)
    assert cli.main(["status", "--json"]) == 0
    report = json.loads(capsys.readouterr().out)
    expected_selected = backend or "jiuwenbox"
    assert report["selected_backend"] == expected_selected
    assert report["backends"]["process"]["supported"] is True
    assert report["backends"]["process"]["works"] is False
    assert "timed out" in report["backends"]["process"]["live_check"]
    assert report["backends"]["jiuwenbox"]["works"] is None
    if expected_selected == "process":
        assert report["works"] is False
        assert "timed out" in report["live_check"]
    else:
        assert report["works"] is None


def test_status_session_short_id_resolves_grants_and_events(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    from chrys.foundation.config.settings import SESSION_ROOT_DIR_ENV_VAR
    from chrys.foundation.sandbox.process.client import SESSION_EVENTS_FILE
    from chrys.foundation.sandbox.process.grants import GrantStore
    from chrys.foundation.util.session_ids import session_short_id
    from tests.service.state._store_helpers import legacy_envelope

    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.delenv(SESSION_ROOT_DIR_ENV_VAR, raising=False)
    config = tmp_path / "config"
    config.mkdir()
    target_dir = tmp_path / "granted"
    target_dir.mkdir()
    full_id = "12345678-90ab-cdef-1234-567890abcdef"
    short_id = session_short_id(full_id)

    sessions_dir = config / "sessions"
    (sessions_dir / short_id).mkdir(parents=True)
    envelope = legacy_envelope(full_id, primary_cwd=str(tmp_path), working_dirs=[str(tmp_path)])
    plant_owner_only_bytes(sessions_dir / f"{short_id}.json", json.dumps(envelope).encode())
    store = GrantStore(config / "sandbox")
    own_grant = store.add(full_id, "session", str(target_dir), workdir_root=str(tmp_path))
    matching_grant = store.add("other-session", "workdir", str(target_dir), workdir_root=str(tmp_path))
    store.add(full_id, "workdir", str(target_dir), workdir_root=str(tmp_path / "other-workspace"))
    (sessions_dir / short_id / SESSION_EVENTS_FILE).write_text(
        json.dumps({"t": 1.0, "scope": full_id, "event": "denied", "path": str(target_dir), "outcome": "deny"}) + "\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(cli, "_config_dir", lambda: config)
    monkeypatch.setattr(cli.confine, "available", lambda: (True, "test mechanism"))
    monkeypatch.setattr(cli, "_live_check", lambda: (True, "throwaway child only"))

    assert cli.main(["status", "--session", short_id, "--json"]) == 0
    short_report = json.loads(capsys.readouterr().out)
    assert cli.main(["status", "--session", full_id, "--json"]) == 0
    full_report = json.loads(capsys.readouterr().out)

    assert short_report["session"] == full_id
    assert short_report["grants"] == full_report["grants"]
    assert {grant["id"] for grant in short_report["grants"]} == {own_grant.id, matching_grant.id}
    assert short_report["events"] == full_report["events"]
    assert len(short_report["events"]) == 1


def test_session_log_accepts_equivalent_uuid_but_not_another_session_with_same_prefix(tmp_path, monkeypatch):
    from chrys.foundation.config.settings import SESSION_ROOT_DIR_ENV_VAR
    from chrys.foundation.util.session_ids import session_short_id

    monkeypatch.delenv(SESSION_ROOT_DIR_ENV_VAR, raising=False)
    session = "abcdef01-2345-6789-abcd-ef0123456789"
    directory = tmp_path / "sessions" / session_short_id(session)
    directory.mkdir(parents=True)
    event = {"scope": session.replace("-", ""), "event": "deny"}
    other = {"scope": session[:-1] + "a", "event": "deny"}
    (directory / cli.core_guard.SANDBOX_EVENTS_FILE).write_text(
        json.dumps(event) + "\n" + json.dumps(other) + "\n", encoding="utf-8"
    )
    assert cli._session_events(tmp_path, session, limit=1) == [event]
    assert cli._session_events(tmp_path, session.upper(), limit=1, resolve_id=True) == [event]


@pytest.mark.parametrize("with_grant", [False, True])
def test_status_accepts_uuid_spellings_when_only_sandbox_records_remain(tmp_path, monkeypatch, capsys, with_grant):
    from chrys.foundation.sandbox.process.grants import GrantStore
    from chrys.foundation.util.session_ids import session_short_id

    monkeypatch.setattr(cli, "_config_dir", lambda: tmp_path)
    monkeypatch.setattr(cli, "_live_check", lambda: (True, "test"))
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    session = "abcdef01-2345-6789-abcd-ef0123456789"
    state = tmp_path / "sandbox"
    state.mkdir()
    if with_grant:
        GrantStore(state).add(session, "session", str(tmp_path / "data"))
    audit = state / "audit.jsonl"
    event = {"scope": session, "event": "deny"}
    audit.write_text(json.dumps(event) + "\n", encoding="utf-8")
    for selector in (session, session.upper(), session.replace("-", ""), session_short_id(session).upper()):
        assert cli.main(["status", "--session", selector, "--json"]) == 0
        report = json.loads(capsys.readouterr().out)
        assert report["session"] == session
        assert report["events"] == [event]
        assert [grant["scope_key"] for grant in report["grants"]] == ([session] if with_grant else [])


def test_status_does_not_guess_an_event_only_session_from_an_ambiguous_prefix(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(cli, "_config_dir", lambda: tmp_path)
    monkeypatch.setattr(cli, "_live_check", lambda: (True, "test"))
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    short = "abcdef012345"
    audit = tmp_path / "sandbox" / "audit.jsonl"
    audit.parent.mkdir()
    audit.write_text("".join(json.dumps({"scope": short + digit * 20}) + "\n" for digit in "12"), encoding="utf-8")
    assert cli.main(["status", "--session", short, "--limit", "1", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["events"] == []


@pytest.mark.parametrize("short_selector", [True, False], ids=["short-id", "full-id"])
def test_status_session_uses_the_registered_workspace_after_move(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str], short_selector: bool
) -> None:
    from chrys.app.cli.launch_cwd import restored_launch_roots
    from chrys.foundation.config.settings import SESSION_ROOT_DIR_ENV_VAR, resolve_sessions_dir
    from chrys.foundation.platform import get_platform
    from chrys.foundation.sandbox.process.grants import GrantStore
    from chrys.foundation.util.session_ids import session_short_id
    from chrys.service.workspaces.registry import WorkspaceRegistry
    from tests.service.state._store_helpers import legacy_envelope

    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.delenv(SESSION_ROOT_DIR_ENV_VAR, raising=False)
    config = get_platform().config_dir
    monkeypatch.setattr(cli, "_config_dir", lambda: config)
    monkeypatch.setattr(cli, "_live_check", lambda: (True, "throwaway child only"))

    old_cwd, current_cwd = tmp_path / "old", tmp_path / "current"
    old_cwd.mkdir()
    current_cwd.mkdir()
    session_id = "12345678-90ab-cdef-1234-567890abcdef"
    short_id = session_short_id(session_id)
    selector = short_id if short_selector else session_id
    sessions_dir = resolve_sessions_dir(config, create=True)
    plant_owner_only_bytes(
        sessions_dir / f"{short_id}.json",
        json.dumps(legacy_envelope(session_id, primary_cwd=str(old_cwd), working_dirs=[str(old_cwd)])).encode(),
    )
    registry = WorkspaceRegistry()
    workspace = registry.create("Current", str(current_cwd), [])
    registry.set_session_workspace(session_id, workspace.id)

    grants = GrantStore(config / "sandbox")
    grants.add(session_id, "workdir", str(tmp_path / "old-grant"), str(old_cwd))
    current = grants.add("other-session", "workdir", str(tmp_path / "current-grant"), str(current_cwd))
    own = grants.add(session_id, "session", str(tmp_path / "session-grant"), str(old_cwd))

    assert restored_launch_roots(selector) == [str(current_cwd.resolve())]
    assert cli.main(["status", "--session", selector, "--json"]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["session"] == session_id
    assert {grant["id"] for grant in report["grants"]} == {current.id, own.id}


def test_revoke_json_reports_success_and_missing_id(monkeypatch, tmp_path, capsys):
    from chrys.foundation.sandbox.process.grants import GrantStore

    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.setattr(cli, "_config_dir", lambda: tmp_path)
    store = GrantStore(tmp_path / "sandbox")
    grant = store.add("one", "session", str(tmp_path / "sample"))
    args = ["grants", "--revoke", grant.id, "--json"]
    assert cli.main(args) == 0
    assert json.loads(capsys.readouterr().out) == {"revoked": True, "id": grant.id}
    assert store.list_persisted() == []
    assert cli.main(args) == 1
    error = json.loads(capsys.readouterr().out)
    assert error["code"] == "grant_not_found"
    assert grant.id in error["error"]


def test_grants_cli_reports_revocation_blocked_by_corrupt_store(monkeypatch, tmp_path, capsys):
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.setattr(cli, "_config_dir", lambda: tmp_path)
    path = tmp_path / "sandbox" / "workdirs.json"
    path.parent.mkdir()
    corrupt = b'{"grants": ['
    path.write_bytes(corrupt)

    assert cli.main(["grants", "--revoke", "saved-id"]) == 1
    output = capsys.readouterr()
    assert not output.out
    assert "Cannot revoke sandbox grant" in output.err
    assert cli.main(["grants", "--revoke", "saved-id", "--json"]) == 1
    error = json.loads(capsys.readouterr().out)
    assert error["code"] == "grant_revoke_failed"
    assert "saved-id" in error["error"]
    assert path.read_bytes() == corrupt


def test_status_text_handles_incomplete_event_records(monkeypatch, tmp_path, capsys):
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.setattr(cli, "_config_dir", lambda: tmp_path)
    monkeypatch.setattr(cli, "_live_check", lambda: (True, "checked"))
    audit = tmp_path / "sandbox" / "audit.jsonl"
    audit.parent.mkdir()
    audit.write_text(
        '{"scope":"example","path":"first","outcome":null,"t":null}\n'
        '{"scope":"example","event":null,"path":"second"}\n'
        '{"scope":"example","event":"deny","path":"third"}\n',
        encoding="utf-8",
    )
    assert cli.main(["status", "--session", "example"]) == 0
    output = capsys.readouterr().out
    assert "first" in output and "second" in output and "third" in output
    assert "unknown" in output and "None" not in output.split("(process grants and events)")[-1]


def test_sandbox_reports_do_not_replace_undecodable_path_bytes(monkeypatch, tmp_path, capsys):
    from chrys.foundation.sandbox.process.grants import GrantStore

    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.setattr(cli, "_config_dir", lambda: tmp_path)
    monkeypatch.setattr(cli, "_live_check", lambda: (True, "checked"))
    path = str(tmp_path / "文件-\udcff")
    grant = GrantStore(tmp_path / "sandbox").add("example", "session", path)
    for command in (["grants"], ["status", "--session", "example"]):
        assert cli.main([*command, "--json"]) == 0
        output = capsys.readouterr().out
        report = json.loads(output.encode("utf-8"))
        grants = report if isinstance(report, list) else report["grants"]
        assert grants[0]["path"] == grant.path


def test_session_events_preserve_complete_lines_before_truncated_utf8(tmp_path):
    audit = tmp_path / "sandbox" / "audit.jsonl"
    audit.parent.mkdir()
    event = {"scope": "example", "path": "文件"}
    line = json.dumps(event, ensure_ascii=False).encode()
    audit.write_bytes(line + b"\n" + line[:-3])
    assert cli._session_events(tmp_path, "example", limit=1) == [event]


@pytest.mark.parametrize("limit", [0, 2, -1])
def test_status_session_event_limit_is_nonnegative(monkeypatch, tmp_path, capsys, limit):
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.setattr(cli, "_config_dir", lambda: tmp_path)
    monkeypatch.setattr(cli, "_live_check", lambda: (True, "throwaway child only"))
    audit = tmp_path / "sandbox" / "audit.jsonl"
    audit.parent.mkdir()
    session = "12345678-90ab-cdef-1234-567890abcdef"
    audit.write_text(
        "".join(json.dumps({"scope": session, "event": "denied", "t": idx}) + "\n" for idx in range(5)),
        encoding="utf-8",
    )
    argv = ["status", "--session", session, "--limit", str(limit), "--json"]
    if limit < 0:
        with pytest.raises(SystemExit) as raised:
            cli.main(argv)
        assert raised.value.code == 2
        assert "non-negative" in capsys.readouterr().err
        return
    assert cli.main(argv) == 0
    report = json.loads(capsys.readouterr().out)
    assert [event["t"] for event in report["events"]] == list(range(5 - limit, 5))


def test_status_session_ambiguous_short_id_does_not_guess_from_grants(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    from chrys.foundation.config.settings import SESSION_ROOT_DIR_ENV_VAR
    from chrys.foundation.sandbox.process.grants import GrantStore
    from chrys.foundation.util.session_ids import session_short_id
    from tests.service.state._store_helpers import legacy_envelope

    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.delenv(SESSION_ROOT_DIR_ENV_VAR, raising=False)
    config = tmp_path / "config"
    config.mkdir()
    target_dir = tmp_path / "granted"
    target_dir.mkdir()
    id_a = "12345678-90ab-cdef-1111-111111111111"
    id_b = "12345678-90ab-cdef-2222-222222222222"
    short_id = session_short_id(id_a)
    assert short_id == session_short_id(id_b)

    sessions_dir = config / "sessions"
    (sessions_dir / short_id).mkdir(parents=True)
    # Two distinct stored identities sharing the same 12-char short prefix.
    plant_owner_only_bytes(
        sessions_dir / f"{short_id}.json",
        json.dumps(legacy_envelope(id_a, primary_cwd=str(tmp_path), working_dirs=[str(tmp_path)])).encode(),
    )
    plant_owner_only_bytes(
        sessions_dir / short_id / "session.json",
        json.dumps(legacy_envelope(id_b, primary_cwd=str(tmp_path), working_dirs=[str(tmp_path)])).encode(),
    )
    # Only id_a has a grant: ambiguous resolution must NOT guess id_a.
    GrantStore(config / "sandbox").add(id_a, "session", str(target_dir), workdir_root=str(tmp_path))

    monkeypatch.setattr(cli, "_config_dir", lambda: config)
    monkeypatch.setattr(cli.confine, "available", lambda: (True, "test mechanism"))
    monkeypatch.setattr(cli, "_live_check", lambda: (True, "throwaway child only"))

    assert cli.main(["status", "--session", short_id, "--json"]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["session"] == short_id
    assert report["grants"] == []


@pytest.mark.parametrize("kind", ["session", "workdir"])
def test_revoke_skips_unrelated_corrupt_file(tmp_path, monkeypatch, capsys, kind):
    from chrys.foundation.sandbox.process.grants import GrantStore

    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.setattr(cli, "_config_dir", lambda: tmp_path)
    state = tmp_path / "sandbox"
    store = GrantStore(state)
    bad = store.add("a", "session", str(tmp_path / "old"))
    target = store.add("b", kind, str(tmp_path / "target"), str(tmp_path))
    keep = store.add("b", kind, str(tmp_path / "keep"), str(tmp_path))
    damaged = state / "sessions/a.json"
    damaged.write_bytes(b'{"grants": [')
    assert cli.main(["grants", "--revoke", target.id]) == 0
    output = capsys.readouterr()
    assert target.id in output.out and "a.json" in output.err
    assert store.list_persisted() == [keep]
    assert cli.main(["grants", "--revoke", bad.id]) == 1
    assert "a.json" in capsys.readouterr().err
    assert damaged.read_bytes() == b'{"grants": ['


@pytest.mark.parametrize("args", [[], ["--json"], ["--session", "one", "--json"]])
@pytest.mark.parametrize("backend", ["jiuwenbox", "process"])
def test_status_shows_startup_configuration_warnings(tmp_path, monkeypatch, capsys, args, backend):
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    plant_owner_only_bytes(
        tmp_path / "settings.yaml",
        (
            f"sandbox.backend: {backend}\nsandbox.files.enabled: typo\n"
            "sandbox.files.commands.allow_paths: [/project, null]\n"
        ).encode(),
    )
    monkeypatch.setattr(cli, "_config_dir", lambda: tmp_path)
    monkeypatch.setattr(cli, "_live_check", lambda: (True, "test"))
    assert cli.main(["status", *args]) == 0
    output = capsys.readouterr()
    if "--json" in args:
        report = json.loads(output.out)
        assert report["selected_backend"] == backend
        assert any("sandbox.files.enabled" in item for item in report["warnings"])
        assert any("sandbox.files.commands.allow_paths" in item for item in report["warnings"])
    else:
        assert "sandbox.files.enabled" in output.err
        assert "sandbox.files.commands.allow_paths" in output.err


@pytest.mark.parametrize("damage", ["partial", "truncated", "bad_timestamp", "bad_id"])
def test_list_and_session_skip_damaged_grants_consistently(tmp_path, monkeypatch, capsys, damage):
    from chrys.foundation.sandbox.process.grants import GrantStore

    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.setattr(cli, "_config_dir", lambda: tmp_path)
    monkeypatch.setattr(cli, "_live_check", lambda: (True, "test"))
    state = tmp_path / "sandbox"
    store = GrantStore(state)
    target = store.add("one", "session", str(tmp_path / "first"))
    good = store.add("two", "session", str(tmp_path / "second"))
    path = state / "sessions/one.json"
    doc = json.loads(path.read_bytes())
    extra = {"id": "incomplete"}
    if damage == "bad_timestamp":
        extra = {**doc["grants"][0], "id": "second", "created_at": None}
    elif damage == "bad_id":
        extra = {**doc["grants"][0], "id": []}
    doc["grants"].append(extra)
    original = json.dumps(doc).encode() if damage != "truncated" else b'{"grants": ['
    path.write_bytes(original)
    assert GrantStore(state).entries("one") == []
    assert cli.main(["grants", "--json"]) == 0
    output = capsys.readouterr()
    assert [row["id"] for row in json.loads(output.out)] == [good.id]
    assert "one.json" in output.err
    assert cli.main(["status", "--session", "one", "--json"]) == 0
    output = capsys.readouterr()
    assert json.loads(output.out)["grants"] == []
    assert "one.json" in output.err
    assert cli.main(["grants", "--revoke", target.id]) == 1
    assert path.read_bytes() == original
    assert cli.main(["grants", "--revoke", good.id]) == 0
    capsys.readouterr()
    assert cli.main(["grants"]) == 0
    output = capsys.readouterr()
    assert "one.json" in output.err
    assert "No durable sandbox grants." not in output.out


def test_unsupported_status_has_no_platform_private_roots(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    path = user_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    plant_owner_only_bytes(path, b"sandbox.backend: process\n")
    freeze_process_env()
    monkeypatch.setattr(cli, "_config_dir", lambda: path.parent)
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.setattr(cli.confine, "PLATFORM", "unsupported")
    assert cli.main(["status", "--json"]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["supported"] is False
    assert set(report["private_roots"]) == {cli.policy.home(), cli.policy.account_home()}


def test_requested_but_inactive_has_one_display_and_wire_format(monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.foundation.sandbox.process import client
    from chrys.foundation.sandbox.process.guard import GUARD

    monkeypatch.setattr(client, "_runtime", None)
    monkeypatch.setattr(client, "_status", client.Status(requested=True, reasons=["one", "two", "three"]))
    monkeypatch.setattr(guard, "_current", GUARD)
    assert (
        guard.status_report()
        == client.status_report()
        == {"requested": True, "state": "inactive", "mechanism": "", "reasons": ["one", "two", "three"]}
    )
    assert guard.status_line() == client.status_line() == "Sandbox: requested-not-active: one; two; three"


@pytest.mark.parametrize("enabled", [False, True])
@pytest.mark.parametrize("legacy", [False, True])
def test_status_uses_restored_workdir_settings(tmp_path, monkeypatch, capsys, enabled, legacy):
    from chrys.foundation.config.settings import SESSION_ROOT_DIR_ENV_VAR
    from chrys.foundation.util.session_ids import session_short_id
    from tests.service.state._store_helpers import legacy_envelope

    monkeypatch.delenv(SESSION_ROOT_DIR_ENV_VAR, raising=False)
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    config = tmp_path / "config"
    sessions = config / "sessions"
    sessions.mkdir(parents=True)
    plant_owner_only_bytes(config / "settings.yaml", b"workdir.config_enabled: true\n")
    target, query = tmp_path / "target", tmp_path / "query"
    for directory, value in ((target, enabled), (query, not enabled)):
        (directory / ".chrys").mkdir(parents=True)
        (directory / ".chrys/settings.yaml").write_text(f"sandbox.files.enabled: {value}\n", encoding="utf-8")
    session = "12345678-90ab-cdef-1234-567890abcdef"
    envelope = (
        legacy_envelope(session)
        if legacy
        else legacy_envelope(session, primary_cwd=str(target), working_dirs=[str(target)])
    )
    plant_owner_only_bytes(sessions / f"{session_short_id(session)}.json", json.dumps(envelope).encode())
    monkeypatch.chdir(target if legacy else query)
    monkeypatch.setattr(cli, "_config_dir", lambda: config)
    monkeypatch.setattr(cli, "_live_check", lambda: (True, "checked"))
    assert cli.main(["status", "--session", session_short_id(session), "--json"]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["selected_enabled"] is report["enabled_at_next_start"] is enabled
    assert report["backend"] == "process"
    assert report["selected_backend"] == ("process" if enabled else "jiuwenbox")


@pytest.mark.parametrize("missing", [False, True])
def test_status_keeps_user_settings_link_and_reports_missing_target(tmp_path, monkeypatch, capsys, missing):
    from tests.support.symlinks import symlink_or_skip

    path = user_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(cli, "_config_dir", lambda: path.parent)
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    target = tmp_path / "dotfiles.yaml"
    if not missing:
        plant_owner_only_bytes(target, b"sandbox.backend: process\nsandbox.enabled: true\n")
    symlink_or_skip(path, target)
    monkeypatch.setattr(cli, "_live_check", lambda: (True, "ok"))
    assert cli.main(["status", "--json"]) == 0
    report = json.loads(capsys.readouterr().out)
    assert path.is_symlink()
    assert report["selected_enabled"] is not missing
    assert bool(report.get("warnings")) is missing

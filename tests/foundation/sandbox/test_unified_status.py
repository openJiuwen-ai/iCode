# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Status distinguishes selection, probe readiness and actual enforcement."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from chrys.foundation import guard
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.user_settings import user_settings_path
from icode_sandbox import cli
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


def test_invalid_status_selection_does_not_emit_a_misleading_off_report(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    monkeypatch.setenv("PYTHONUTF8", "1")
    plant_owner_only_bytes(tmp_path / "settings.yaml", b"sandbox.backend: typo\nsandbox.enabled: true\n")
    monkeypatch.setattr(cli, "_config_dir", lambda: tmp_path)
    assert cli.main(["status", "--json"]) == 2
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
    from chrys.foundation.util.session_ids import session_short_id
    from icode_sandbox.client import SESSION_EVENTS_FILE
    from icode_sandbox.grants import GrantStore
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


@pytest.mark.parametrize("short_selector", [True, False], ids=["short-id", "full-id"])
def test_status_session_uses_the_registered_workspace_after_move(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str], short_selector: bool
) -> None:
    from chrys.app.cli.launch_cwd import restored_launch_roots
    from chrys.foundation.config.settings import SESSION_ROOT_DIR_ENV_VAR, resolve_sessions_dir
    from chrys.foundation.platform import get_platform
    from chrys.foundation.util.session_ids import session_short_id
    from chrys.service.workspaces.registry import WorkspaceRegistry
    from icode_sandbox.grants import GrantStore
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
    assert path.read_bytes() == corrupt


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
    from chrys.foundation.util.session_ids import session_short_id
    from icode_sandbox.grants import GrantStore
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

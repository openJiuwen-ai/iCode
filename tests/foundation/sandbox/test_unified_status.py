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

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for the ``icode usage`` CLI command."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from dataclasses import replace
from datetime import date
from pathlib import Path

import pytest

from chrys.app.cli import usage as cli_usage
from chrys.foundation.trajectory.envelope import ActorRole
from chrys.service.analytics.usage_report import UsageCall, UsageReport


def _sample_report() -> UsageReport:
    today = date(2026, 4, 15)  # Wednesday
    calls = (
        UsageCall(
            day=date(2026, 4, 15),
            hour=10,
            model="claude-sonnet",
            profile="prof-a",
            source=ActorRole.MAIN,
            workdir="/work/alpha",
            new_input=1000,
            cache_read=3000,
            output=500,
            duration_ms=6000,
            first_chunk_ms=1000,
            reported=True,
            failed=False,
        ),
        UsageCall(
            day=date(2026, 4, 14),
            hour=11,
            model="claude-sonnet",
            profile="prof-b",
            source=ActorRole.SUB_AGENT,
            workdir="/work/beta",
            new_input=400,
            cache_read=0,
            output=200,
            duration_ms=2500,
            first_chunk_ms=500,
            reported=True,
            failed=False,
        ),
        UsageCall(
            day=date(2026, 4, 1),
            hour=9,
            model="gpt-5",
            profile="prof-c",
            source=ActorRole.WORKFLOW_NODE,
            workdir="/work/alpha",
            new_input=200,
            cache_read=200,
            output=100,
            duration_ms=1500,
            first_chunk_ms=None,
            reported=True,
            failed=False,
        ),
        UsageCall(
            day=date(2026, 3, 1),
            hour=8,
            model="old-model",
            profile="",
            source=ActorRole.COMPACTION,
            workdir="",
            new_input=0,
            cache_read=0,
            output=0,
            duration_ms=1000,
            first_chunk_ms=None,
            reported=False,
            failed=True,
        ),
    )
    return UsageReport(
        calls=calls,
        today=today,
        unreadable_logs=2,
        new_tokens_by_day={
            date(2026, 3, 1): 0,
            date(2026, 4, 1): 300,
            date(2026, 4, 14): 600,
            date(2026, 4, 15): 1500,
        },
        profile_names={"prof-a": "Primary", "prof-b": "Backup", "prof-c": "OpenAI"},
    )


def test_usage_json_default_30d_splits_model_by_profile_and_warns_unreadable(monkeypatch, capsys) -> None:
    monkeypatch.setattr(cli_usage, "_load_report", _sample_report)

    rc = cli_usage.main(["--json"])
    assert rc == 0
    captured = capsys.readouterr()
    assert "Warning: skipped 2 session logs" in captured.err

    data = json.loads(captured.out)
    assert data["version"] == 1
    assert data["range"] == {"start": "2026-03-17", "end": "2026-04-15"}
    assert data["group"] == "model"
    assert data["unreadable_logs"] == 2
    assert data["total"]["calls"] == 3
    assert data["total"]["new_tokens"] == 2400
    assert data["total"]["cache_read"] == 3200
    assert data["total"]["speed_tps"] == 100.0

    # claude-sonnet ran across two profiles, so it splits by profile.
    labels = [row["label"] for row in data["rows"]]
    assert labels == ["claude-sonnet · Primary", "claude-sonnet · Backup", "gpt-5"]
    assert data["rows"][0]["profile_id"] == "prof-a"
    assert data["rows"][0]["profile_name"] == "Primary"
    assert "profile_id" not in data["rows"][2]


@pytest.mark.parametrize(
    ("argv", "expected_range", "expected_calls"),
    [
        (["--range", "today", "--json"], ("2026-04-15", "2026-04-15"), 1),
        (["--range", "week", "--json"], ("2026-04-13", "2026-04-15"), 2),
        (["--range", "month", "--json"], ("2026-04-01", "2026-04-15"), 3),
        (["--range", "all", "--json"], ("2026-03-01", "2026-04-15"), 4),
        (["--since", "2026-04-01", "--until", "2026-04-14", "--json"], ("2026-04-01", "2026-04-14"), 2),
        (["--since", "2026-05-01", "--json"], ("2026-05-01", "2026-05-01"), 0),
        (["--until", "2026-01-01", "--json"], ("2026-01-01", "2026-01-01"), 0),
    ],
)
def test_usage_date_ranges_and_custom_bounds(
    monkeypatch,
    capsys,
    argv: list[str],
    expected_range: tuple[str, str],
    expected_calls: int,
) -> None:
    monkeypatch.setattr(cli_usage, "_load_report", _sample_report)

    assert cli_usage.main(argv) == 0
    data = json.loads(capsys.readouterr().out)
    assert (data["range"]["start"], data["range"]["end"]) == expected_range
    assert data["total"]["calls"] == expected_calls


@pytest.mark.parametrize(
    ("group", "expected_first_label"),
    [
        ("profile", "Primary"),
        ("source", "Main agent"),
        ("workdir", "/work/alpha"),
    ],
)
def test_usage_grouping_modes(monkeypatch, capsys, group: str, expected_first_label: str) -> None:
    monkeypatch.setattr(cli_usage, "_load_report", _sample_report)

    assert cli_usage.main(["--group", group, "--json"]) == 0
    data = json.loads(capsys.readouterr().out)
    assert data["group"] == group
    assert data["rows"][0]["label"] == expected_first_label


def test_usage_human_table_and_empty_state(monkeypatch, capsys) -> None:
    monkeypatch.setattr(cli_usage, "_load_report", _sample_report)

    assert cli_usage.main(["--range", "all"]) == 0
    out = capsys.readouterr().out
    assert "Range: 2026-03-01..2026-04-15" in out
    assert "Failed: 1" in out
    assert "Unreported: 1" in out
    assert "claude-sonnet" in out

    empty = UsageReport(calls=(), today=date(2026, 4, 15))
    monkeypatch.setattr(cli_usage, "_load_report", lambda: empty)
    assert cli_usage.main([]) == 0
    assert "No model calls recorded" in capsys.readouterr().out


def test_usage_preserves_json_keys_and_sanitizes_labels(monkeypatch, capsys) -> None:
    dirty = UsageReport(
        calls=(
            UsageCall(
                day=date(2026, 4, 15),
                hour=12,
                model="evil\x1b[31m\nmodel",
                profile="p1",
                source=ActorRole.MAIN,
                workdir="/tmp/dir\udce2\nline",
                new_input=10,
                cache_read=0,
                output=5,
                duration_ms=500,
                first_chunk_ms=100,
                reported=True,
                failed=False,
            ),
        ),
        today=date(2026, 4, 15),
        new_tokens_by_day={date(2026, 4, 15): 15},
        profile_names={"p1": "Clean"},
    )
    monkeypatch.setattr(cli_usage, "_load_report", lambda: dirty)

    assert cli_usage.main(["--group", "workdir", "--json"]) == 0
    parsed = json.loads(capsys.readouterr().out)
    assert "\x1b" not in parsed["rows"][0]["label"]
    assert "\n" not in parsed["rows"][0]["label"]
    assert parsed["rows"][0]["workdir"] == dirty.calls[0].workdir

    assert cli_usage.main(["--group", "model", "--json"]) == 0
    model_parsed = json.loads(capsys.readouterr().out)
    assert model_parsed["rows"][0]["model"] == dirty.calls[0].model
    assert "\x1b" not in model_parsed["rows"][0]["label"]


@pytest.mark.parametrize(
    "bad_argv",
    [
        ["--range", "today", "--since", "2026-04-01"],
        ["--range", "week", "--until", "2026-04-15"],
        ["--since", "not-a-date"],
        ["--since", "20260401"],
        ["--until", "2026-W15-3"],
        ["--until", "2026-99-99"],
        ["--since", "2026-04-20", "--until", "2026-04-10"],
    ],
)
def test_usage_rejects_invalid_date_arguments(bad_argv: list[str]) -> None:
    with pytest.raises(SystemExit) as exc_info:
        cli_usage.main(bad_argv)
    assert exc_info.value.code == 2


def test_usage_all_range_with_only_future_records(monkeypatch, capsys) -> None:
    report = _sample_report()
    future = replace(report.calls[0], day=date(2026, 4, 16))
    report = UsageReport(calls=(future,), today=report.today, new_tokens_by_day={future.day: 1})
    monkeypatch.setattr(cli_usage, "_load_report", lambda: report)

    assert cli_usage.main(["--range", "all", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["range"] == {"start": "2026-04-15", "end": "2026-04-15"}


def _isolated_cli_env(tmp_path: Path) -> tuple[Path, dict[str, str]]:
    """Build an isolated config root and subprocess env for Windows and POSIX."""
    home = tmp_path / "home"
    appdata = tmp_path / "appdata"
    home.mkdir(parents=True, exist_ok=True)
    appdata.mkdir(parents=True, exist_ok=True)
    config_dir = (appdata / "chrys") if sys.platform == "win32" else (home / ".chrys")
    config_dir.mkdir(parents=True, exist_ok=True)
    env = {
        **os.environ,
        "HOME": str(home),
        "USERPROFILE": str(home),
        "APPDATA": str(appdata),
        "PYTHONIOENCODING": "utf-8",
    }
    env.pop("CHRYS_SESSION_ROOT_DIR", None)
    return config_dir, env


def _write_exchange_session(
    sessions_dir: Path,
    session_name: str,
    *,
    model: str,
    profile_id: str,
    input_total: int = 100,
    output_total: int = 50,
) -> Path:
    from chrys.foundation.trajectory.envelope import Actor
    from chrys.foundation.trajectory.event_types import EventType, ExchangeOutcome
    from tests.service.analytics._events import TURN_ID, EventLog

    log = EventLog()
    log.add(
        EventType.MODEL_EXCHANGE_FINISHED,
        log.next_sequence,
        turn_id=TURN_ID,
        actor=Actor(kind="agent", role="main"),
        occurred_at="2026-04-15T12:00:00+00:00",
        payload={
            "outcome": ExchangeOutcome.SUCCESS,
            "response_model": model,
            "model_profile_id": profile_id,
            "usage": {"normalized": {"input_total": input_total, "cache_read": 0, "output_total": output_total}},
        },
    )
    path = sessions_dir / session_name / "trajectory" / "events.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    log.write(path)
    return path


def _run_usage_subprocess(
    args: list[str],
    *,
    env: dict[str, str],
    cwd: Path,
    preamble: str = "",
) -> subprocess.CompletedProcess[str]:
    code = f"{preamble}\nfrom chrys.app.cli.app import main\nraise SystemExit(main())\n"
    return subprocess.run(
        [sys.executable, "-c", code, "usage", *args],
        cwd=str(cwd),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )


def _posix_chmod_enforced() -> bool:
    return sys.platform != "win32" and hasattr(os, "geteuid") and os.geteuid() != 0


def test_usage_cli_warns_when_model_profile_invalid_and_keeps_valid_json(tmp_path: Path) -> None:
    """Real subprocess: skipping an invalid model profile warns on stderr while stdout remains valid JSON."""
    config_dir, env = _isolated_cli_env(tmp_path)
    models_dir = config_dir / "models"
    models_dir.mkdir(parents=True)
    sessions_dir = config_dir / "sessions"

    (models_dir / "prof-a.yaml").write_text(
        "id: prof-a\nname: Primary\nprovider: anthropic\nmodel_id: claude-sonnet\n",
        encoding="utf-8",
    )
    prof_b = models_dir / "prof-b.yaml"
    prof_b.write_text(
        "id: prof-b\nname: Backup\nprovider: anthropic\nmodel_id: claude-sonnet\n",
        encoding="utf-8",
    )
    _write_exchange_session(sessions_dir, "sess-1", model="claude-sonnet", profile_id="prof-a")
    _write_exchange_session(sessions_dir, "sess-2", model="claude-sonnet", profile_id="prof-b")

    valid_run = _run_usage_subprocess(["--range", "all", "--group", "model", "--json"], env=env, cwd=tmp_path)
    assert valid_run.returncode == 0, valid_run.stderr
    assert valid_run.stderr == ""
    valid_data = json.loads(valid_run.stdout)
    assert valid_data["total"]["calls"] == 2
    assert len(valid_data["rows"]) == 2

    # Drop required `name` from the second profile; both calls collapse into one row, so stderr must warn.
    prof_b.write_text("id: prof-b\nprovider: anthropic\nmodel_id: claude-sonnet\n", encoding="utf-8")

    broken_run = _run_usage_subprocess(["--range", "all", "--group", "model", "--json"], env=env, cwd=tmp_path)
    assert broken_run.returncode == 0, broken_run.stderr
    assert "Traceback" not in broken_run.stderr
    assert "prof-b.yaml" in broken_run.stderr
    assert "profile grouping" in broken_run.stderr
    broken_data = json.loads(broken_run.stdout)
    assert broken_data["total"]["calls"] == 2
    assert len(broken_data["rows"]) == 1


def test_usage_cli_unreadable_single_log_skips_without_traceback(tmp_path: Path) -> None:
    """Real subprocess: one unreadable log exits 0, counts remaining calls, and emits only the summary warning."""
    config_dir, env = _isolated_cli_env(tmp_path)
    sessions_dir = config_dir / "sessions"
    _write_exchange_session(sessions_dir, "sess-ok", model="claude-sonnet", profile_id="prof-a")

    bad_log = sessions_dir / "sess-bad" / "trajectory" / "events.jsonl"
    use_chmod = _posix_chmod_enforced()
    if use_chmod:
        bad_log.parent.mkdir(parents=True)
        bad_log.write_text("{}\n", encoding="utf-8")
        bad_log.chmod(0o000)
    else:
        # On Windows (or root on POSIX), a directory at events.jsonl triggers OSError on open() without ACL changes.
        bad_log.mkdir(parents=True)

    try:
        result = _run_usage_subprocess(["--range", "all", "--json"], env=env, cwd=tmp_path)
    finally:
        if use_chmod:
            bad_log.chmod(0o644)

    assert result.returncode == 0, result.stderr
    assert "Traceback" not in result.stderr
    assert "Warning: skipped 1 session log" in result.stderr
    data = json.loads(result.stdout)
    assert data["unreadable_logs"] == 1
    assert data["total"]["calls"] == 1


@pytest.mark.parametrize("as_json", [True, False])
@pytest.mark.parametrize("with_invalid_profile", [False, True])
def test_usage_cli_unreadable_sessions_dir_fails_cleanly_without_traceback(
    tmp_path: Path, as_json: bool, with_invalid_profile: bool
) -> None:
    """Real subprocess: an unreadable sessions/ directory fails non-zero with empty stdout and concise stderr."""
    config_dir, env = _isolated_cli_env(tmp_path)
    if with_invalid_profile:
        models_dir = config_dir / "models"
        models_dir.mkdir(parents=True)
        (models_dir / "prof-bad.yaml").write_text(
            "id: prof-bad\nprovider: anthropic\nmodel_id: claude-sonnet\n",
            encoding="utf-8",
        )
    sessions_dir = config_dir / "sessions"
    sessions_dir.mkdir(parents=True)

    use_chmod = _posix_chmod_enforced()
    preamble = ""
    if use_chmod:
        sessions_dir.chmod(0o000)
    else:
        # On Windows (or root on POSIX), simulate PermissionError from os.scandir(sessions_dir) inside the subprocess.
        preamble = (
            "import os, pathlib\n"
            f"_blocked = os.path.normcase(str(pathlib.Path({str(sessions_dir)!r}).resolve()))\n"
            "_real_scandir = os.scandir\n"
            "def _guarded_scandir(path='.'):\n"
            "    if os.path.normcase(str(pathlib.Path(path).resolve())) == _blocked:\n"
            "        raise PermissionError(13, 'Permission denied', str(path))\n"
            "    return _real_scandir(path)\n"
            "os.scandir = _guarded_scandir\n"
        )

    args = ["--json"] if as_json else []
    try:
        result = _run_usage_subprocess(args, env=env, cwd=tmp_path, preamble=preamble)
    finally:
        if use_chmod:
            sessions_dir.chmod(0o755)

    assert result.returncode != 0
    assert result.stdout == ""
    assert "Traceback" not in result.stderr
    assert result.stderr.strip() != ""
    if as_json:
        err_payload = json.loads(result.stderr)
        assert err_payload["code"] == "usage_read_failed"
        assert "Could not read usage sessions" in err_payload["error"]
    else:
        assert "Error: Could not read usage sessions" in result.stderr


def test_usage_cli_includes_enabled_public_plugin_model_profiles(tmp_path: Path) -> None:
    """Real subprocess: visible public plugin models participate in profile and model grouping."""
    from chrys.service.plugins.plan import apply_plan, plan_install

    config_dir, env = _isolated_cli_env(tmp_path)
    models_dir = config_dir / "models"
    models_dir.mkdir(parents=True)
    (models_dir / "standard.yaml").write_text(
        "id: standard\nname: Standard\nprovider: mock\nmodel_id: test-model\n",
        encoding="utf-8",
    )

    package = tmp_path / "metrics-plugin"
    package.mkdir()
    (package / "icode.plugin.yaml").write_text(
        "plugin_api: 1\nid: example/metrics\nversion: 1.0.0\ncomponents:\n  model/local: {path: local.yaml}\n",
        encoding="utf-8",
    )
    (package / "local.yaml").write_text(
        "name: Local\nprovider: mock\nmodel_id: test-model\n",
        encoding="utf-8",
    )
    plan, fetched = plan_install(config_dir, str(package), scope="user")
    apply_plan(config_dir, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)

    models_run = subprocess.run(
        [
            sys.executable,
            "-c",
            "from chrys.app.cli.app import main\nraise SystemExit(main())",
            "model",
            "list",
            "--json",
        ],
        cwd=str(tmp_path),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    assert models_run.returncode == 0, models_run.stderr
    models_payload = json.loads(models_run.stdout)
    plugin_models = [item for item in models_payload["models"] if item["name"] == "example/metrics:model/local"]
    assert len(plugin_models) == 1
    plugin_profile_id = plugin_models[0]["id"]

    sessions_dir = config_dir / "sessions"
    _write_exchange_session(
        sessions_dir, "sess-native", model="test-model", profile_id="standard", input_total=50, output_total=20
    )
    _write_exchange_session(
        sessions_dir, "sess-plugin", model="test-model", profile_id=plugin_profile_id, input_total=100, output_total=40
    )

    profile_run = _run_usage_subprocess(["--range", "all", "--group", "profile", "--json"], env=env, cwd=tmp_path)
    assert profile_run.returncode == 0, profile_run.stderr
    assert profile_run.stderr == ""
    profile_data = json.loads(profile_run.stdout)
    assert [(row["profile_id"], row["profile_name"], row["new_tokens"]) for row in profile_data["rows"]] == [
        (plugin_profile_id, "example/metrics:model/local", 140),
        ("standard", "Standard", 70),
    ]
    assert all(row["label"] != "Other profiles" for row in profile_data["rows"])

    model_run = _run_usage_subprocess(["--range", "all", "--group", "model", "--json"], env=env, cwd=tmp_path)
    assert model_run.returncode == 0, model_run.stderr
    assert model_run.stderr == ""
    model_data = json.loads(model_run.stdout)
    assert [
        (row["model"], row["profile_id"], row["profile_name"], row["new_tokens"]) for row in model_data["rows"]
    ] == [
        ("test-model", plugin_profile_id, "example/metrics:model/local", 140),
        ("test-model", "standard", "Standard", 70),
    ]
    assert model_data["total"] == profile_data["total"]
    assert model_data["total"]["new_tokens"] == 210
    assert model_data["total"]["calls"] == 2


@pytest.mark.parametrize("as_json", [True, False])
def test_usage_cli_sessions_regular_file_fails_while_missing_succeeds(tmp_path: Path, as_json: bool) -> None:
    """Real subprocess: missing sessions dir yields empty report, but a regular file at sessions/ fails cleanly."""
    config_dir, env = _isolated_cli_env(tmp_path)
    args = ["--json"] if as_json else []

    missing_run = _run_usage_subprocess(args, env=env, cwd=tmp_path)
    assert missing_run.returncode == 0, missing_run.stderr
    assert missing_run.stderr == ""
    if as_json:
        missing_data = json.loads(missing_run.stdout)
        assert missing_data["total"]["calls"] == 0
        assert missing_data["unreadable_logs"] == 0

    (config_dir / "sessions").write_text("not a directory", encoding="utf-8")
    file_run = _run_usage_subprocess(args, env=env, cwd=tmp_path)
    assert file_run.returncode != 0
    assert file_run.stdout == ""
    assert "Traceback" not in file_run.stderr
    if as_json:
        err_payload = json.loads(file_run.stderr)
        assert err_payload["code"] == "usage_read_failed"
        assert "Could not read usage sessions" in err_payload["error"]
    else:
        assert "Error: Could not read usage sessions" in file_run.stderr

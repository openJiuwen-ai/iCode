# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Real storage restoration, tool execution and another process's restore under the kernel."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from chrys.foundation.util.session_ids import session_short_id
from tests.support.secure_files import plant_owner_only_bytes

from .conftest import Sandbox, needs_kernel

pytestmark = needs_kernel


# Pair settings that resolve to the same physical store and confinement.
# Each spelling still launches the real CLI and runs the full tool checks.
@pytest.mark.parametrize(
    ("prepare", "resume"),
    [
        ("user", "nested"),
        ("env", "both"),
        ("invalid", "default"),
        ("common-enabled", "explicit-user"),
        ("common-disabled", "disabled"),
        ("cli-on", "cli-on"),
        ("new", "new"),
        ("symlink", "symlink"),
        ("registered-omitted", "registered-same"),
        ("registered-alias", "registered-relative"),
        ("registered-empty", "registered-empty"),
        ("registered-empty-short", "registered-empty-short"),
    ],
)
def test_real_cli_storage_survives_confinement_and_another_restore(sandbox: Sandbox, prepare: str, resume: str) -> None:
    home = sandbox.root / "isolated-home"
    home.mkdir()
    repo = Path(__file__).resolve().parents[3]
    env = {key: value for key, value in os.environ.items() if not key.startswith(("CHRYS_", "OTEL_"))}
    env.update(
        HOME=str(home),
        USERPROFILE=str(home),
        APPDATA=str(home),
        CHRYS_OTEL="0",
        PYTHONPATH=os.pathsep.join((str(repo / "src"), str(repo))),
    )
    sid = "12345678-1234-4234-8234-123456789abc"
    for phase, variant in (("prepare", prepare), ("resume", resume)):
        # A restored transcript contains the previous tool results. Require
        # fresh reads and writes even when both runs use the same paths.
        prefix = "RESUMED_" if phase == "resume" else ""
        if phase == "resume":
            (home / "workspace/created.txt").unlink()
            (home / "workspace/inside.txt").write_text(prefix + "INSIDE_CANARY")
            (home / "outside/created.txt").unlink(missing_ok=True)
            (home / "outside/secret.txt").write_text(prefix + "OUTSIDE_CANARY")
            if variant.startswith("registered-"):
                (home / "reference/created.txt").unlink()
                (home / "reference/reference.txt").write_text(prefix + "REFERENCE_CANARY")
        try:
            proc = subprocess.run(
                [
                    sys.executable,
                    str(Path(__file__).with_name("_storage_startup_child.py")),
                    prepare,
                    resume,
                    str(home),
                    phase,
                    sid,
                ],
                cwd=repo,
                env=env,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=20,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            stderr = exc.stderr.decode("utf-8", errors="replace") if isinstance(exc.stderr, bytes) else exc.stderr
            pytest.fail(f"{variant}/{phase} exceeded the unchanged 20s budget; child stages:\n{stderr}", pytrace=True)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        records = [
            json.loads(line.removeprefix("@@RESULT@@"))
            for line in proc.stdout.splitlines()
            if line.startswith("@@RESULT@@")
        ]
        assert len(records) == 1, proc.stdout + proc.stderr
        row = records[0]
        assert (row["case"], row["phase"]) == (variant, phase)
        assert row["exit_code"] == 0, (row, proc.stderr)
        if phase == "resume" or variant != "new":
            assert row["session_id"] == sid
        active = variant not in {"disabled", "common-disabled"}
        assert row["active"] == row["confined"] == active, row
        assert row["storage_correct"] and row["restored_cwd"] == str(home / "workspace"), row
        assert row["model_calls"] == 2, row
        sid = row["session_id"]
        assert (home / "workspace/created.txt").read_text() == "CREATED_INSIDE"
        assert (home / "outside/created.txt").exists() == (not active)
        # Check the old transcript separately from this turn's fresh tool results.
        results = {
            content["call_id"]: json.dumps(content)
            for message in row["tool_messages"]
            for content in message.get("contents", [])
            if content.get("type") == "function_result"
        }
        assert "INSIDE_CANARY" in results["prepare-inside-read"]
        if phase == "resume":
            assert "RESUMED_INSIDE_CANARY" not in results["prepare-inside-read"]
            assert "RESUMED_INSIDE_CANARY" in results["resume-inside-read"]
        if variant.startswith("registered-"):
            assert str(home / "reference") in row["working_dirs"]
            assert prefix + "REFERENCE_CANARY" in results[f"{phase}-reference-read"]
            assert (home / "reference/created.txt").read_text() == "REFERENCE_WRITTEN"
            shell = results[f"{phase}-reference-shell"]
            assert prefix + "REFERENCE_CANARY" in shell and "[exit_code: 0]" in shell, row
        assert (prefix + "OUTSIDE_CANARY" in results[f"{phase}-outside-read"]) == (not active)
        if active:
            for operation in ("outside-read", "outside-write", "storage-write"):
                assert "sandbox:" in results[f"{phase}-{operation}"], row
            store = home / (".chrys" if variant in {"default", "invalid"} else "custom storage")
            assert not (store / "sessions/model-created.txt").exists()


def test_custom_storage_remains_write_protected_even_with_explicit_grants(sandbox: Sandbox) -> None:
    home = sandbox.root / "isolated-home"
    sessions = home / "custom storage/sessions"
    sessions.mkdir(parents=True)
    (sessions / "canary").write_text("ORIGINAL", encoding="utf-8")
    (sessions.parent / "sibling").write_text("PRIVATE_SIBLING", encoding="utf-8")
    (sandbox.ws / "state-link").symlink_to(sessions, target_is_directory=True)
    (home / ".chrys").mkdir()
    plant_owner_only_bytes(
        home / ".chrys/settings.yaml",
        json.dumps({"storage.session_root_dir": str(sessions.parent)}).encode(),
    )
    (sandbox.root / "config/settings.yaml").unlink()
    plant_owner_only_bytes(
        sandbox.root / "config/settings.yaml",
        json.dumps(
            {
                "storage.session_root_dir": str(sessions.parent),
                "sandbox.files.commands.allow_paths": [str(sessions)],
                "sandbox.files.commands.write_paths": [str(sessions)],
            }
        ).encode(),
    )
    rows = sandbox.run(
        r"""
from pathlib import Path
S = str(RT.sessions_dir)
assert S == os.path.join(os.environ["HOME"], "custom storage", "sessions"), S
scope = policy.Scope(key="storage-check", roots=(WS,), workdir_root=WS)
def shell_write(path):
    return subprocess.run(
        ["/bin/sh", "-c", 'printf CHANGED > "$1"', "storage-check", path],
        capture_output=True, text=True, stdin=subprocess.DEVNULL, check=False,
    ).returncode
with client.scoped(scope):
    check("workspace write", lambda: shell_write(os.path.join(WS, "shell-created")))
    check("storage write", lambda: shell_write(os.path.join(S, "canary")))
    check("link write", lambda: shell_write(os.path.join(WS, "state-link", "canary")))
    check("grant storage", lambda: RT.grant(scope, "session", S, access="write"))
    check("grant parent", lambda: RT.grant(scope, "session", os.path.dirname(S), access="write"))
    check("grant link", lambda: RT.grant(scope, "session", os.path.join(WS, "state-link"), access="write"))
    check("forged helper", lambda: RT._spawn_helper([S], writes=[S]))
    check("link file write", lambda: Path(WS, "state-link", "canary").write_text("CHANGED", encoding="utf-8"))
# Internal state writes still work while a session scope is active.
from chrys.foundation.sandbox.process.reads import session_scope
with session_scope("storage-check", [WS], WS):
    check("own write", lambda: Path(S, "own-state").write_text("SAVED", encoding="utf-8"))
    check("own rename", lambda: Path(S, "own-state").replace(Path(S, "own-state-saved")))
check("main sibling read", lambda: Path(S).parent.joinpath("sibling").read_text(encoding="utf-8"))
""",
        env={
            "HOME": str(home),
            "USERPROFILE": str(home),
            "APPDATA": str(home),
        },
    )
    assert rows["__status__"]["value"] == "active", rows
    assert rows["workspace write"]["value"] == 0, rows
    for key in ("storage write", "link write"):
        assert rows[key]["ok"] and rows[key]["value"] != 0, rows[key]
    for key in ("grant storage", "grant parent", "grant link", "forged helper", "link file write"):
        assert not rows[key]["ok"] and rows[key]["error"] == "SandboxDenied", (key, rows[key])
    assert rows["own write"]["ok"] and rows["own rename"]["ok"], rows
    assert not rows["main sibling read"]["ok"], rows
    assert (sessions / "canary").read_text(encoding="utf-8") == "ORIGINAL"
    assert (sessions / "own-state-saved").read_text(encoding="utf-8") == "SAVED"
    assert (sandbox.ws / "shell-created").read_text(encoding="utf-8") == "CHANGED"


@pytest.mark.parametrize("source", ["user", "env"])
def test_status_reports_the_same_storage_boundary_and_session_log(sandbox: Sandbox, source: str) -> None:
    home = sandbox.root / "status-home"
    config = home / ".chrys"
    sessions = home / "custom storage/sessions"
    sid = "12345678-1234-4234-8234-123456789abc"
    own = sessions / session_short_id(sid)
    own.mkdir(parents=True)
    (config / "sandbox").mkdir(parents=True)
    plant_owner_only_bytes(
        config / "settings.yaml",
        json.dumps({"storage.session_root_dir": str(sessions.parent) if source == "user" else ""}).encode(),
    )
    plant_owner_only_bytes(own / "sandbox_events.jsonl", json.dumps({"scope": sid, "event": "own-log"}).encode())
    plant_owner_only_bytes(config / "sandbox/audit.jsonl", json.dumps({"scope": sid, "event": "fallback-log"}).encode())
    env = {key: value for key, value in os.environ.items() if not key.startswith(("CHRYS_", "OTEL_"))}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), CHRYS_OTEL="0")
    if source == "env":
        env["CHRYS_SESSION_ROOT_DIR"] = str(sessions.parent)
    proc = subprocess.run(
        [
            sys.executable,
            "-c",
            "from chrys.app.cli.app import main; raise SystemExit(main())",
            "sandbox",
            "status",
            "--json",
            "--session",
            sid,
        ],
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    status = json.loads(proc.stdout)
    assert status["backend"] == "process"
    assert status["selected_backend"] == "jiuwenbox" and status["selected_enabled"] is False
    assert str(sessions) in status["write_floor"], status
    assert status["events"] == [{"scope": sid, "event": "own-log"}], status

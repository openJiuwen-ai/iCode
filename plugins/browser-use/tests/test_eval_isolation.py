# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Pre-flight effective tool isolation tests for ``BrowserEval`` (positive A/C + negative D05a/D05b)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

SCRIPT_DIR = Path(__file__).resolve().parents[1] / "scripts"
PLUGIN_ROOT = SCRIPT_DIR.parent
REPO_ROOT = PLUGIN_ROOT.parents[1]
C_BUNDLE_DIR = PLUGIN_ROOT / "bundle"
_A_BUNDLE_RAW = os.environ.get("ICODE_BROWSER_BASELINE_BUNDLE_DIR", "").strip()
A_BUNDLE_DIR = Path(_A_BUNDLE_RAW) if _A_BUNDLE_RAW else None
HELPER_EXE = PLUGIN_ROOT / "native" / "browser-js" / "target" / "release" / "browser-js-helper.exe"

if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import eval_isolation as iso


def _apply_plan(args: list[str], *, env: dict[str, str]) -> None:
    def _run(extra: list[str]) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["uv", "run", "--no-sync", "icode", *args, *extra, "--json"],
            cwd=str(REPO_ROOT),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
            timeout=60.0,
            check=False,
        )

    preview = _run([])
    assert preview.returncode in (0, 2), f"{args}: {preview.stdout}\n{preview.stderr}"
    data: dict[str, Any] = json.loads(preview.stdout)
    if data.get("status") != "confirmation_required":
        return
    digest = str((data.get("plan") or {}).get("plan_digest") or "")
    assert digest, data
    applied = _run(["--confirm", digest])
    assert applied.returncode == 0, f"{args}: {applied.stdout}\n{applied.stderr}"


def _install_group(bundle: Path, workdir: Path, *, appdata_dir: Path, helper: bool) -> None:
    env = dict(os.environ)
    env["APPDATA"] = str(appdata_dir)
    env["HOME"] = str(appdata_dir)
    env["USERPROFILE"] = str(appdata_dir)
    install_args = ["plugin", "install", str(bundle), "--scope", "workdir", "-C", str(workdir)]
    _apply_plan(install_args, env=env)
    cfg_args = [
        "plugin",
        "configure",
        "icode/browser-use",
        "--scope",
        "workdir",
        "-C",
        str(workdir),
        "--consumer",
        "BrowserEval",
        "--attach",
        "extensions=extension/browser",
    ]
    if helper:
        cfg_args.extend(["--bind-input", f"helper={json.dumps(str(HELPER_EXE.resolve()))}"])
    _apply_plan(cfg_args, env=env)


def test_eval_isolation_positive_c_and_negatives_d05(tmp_path: Path) -> None:
    appdata_ok, _meta = iso.prepare_isolated_appdata(tmp_path / "appdata-c", group="C")
    wd = tmp_path / "wd-c"
    wd.mkdir()
    _install_group(C_BUNDLE_DIR, wd, appdata_dir=appdata_ok, helper=True)
    res_ok = iso.probe_offered_tools(
        wd, appdata_dir=appdata_ok, allowed_tools=iso.ALLOWED_TOOLS_C, strip_skill_provider=True
    )
    assert res_ok["ok"] is True, f"Group C BrowserEval leaked extra tools: {res_ok}"
    assert res_ok["offered_tools"] == sorted(iso.ALLOWED_TOOLS_C)
    assert "load_skill" not in res_ok["offered_tools"]
    assert res_ok["skill_names"] == []

    # D05b negative test: default host WITHOUT stripping ChrysSkillsProvider exposes dynamic load_skill -> MUST fail!
    res_dyn = iso.probe_offered_tools(
        wd, appdata_dir=appdata_ok, allowed_tools=iso.ALLOWED_TOOLS_C, strip_skill_provider=False
    )
    assert res_dyn["ok"] is False, f"Negative D05b probe missed dynamic skill tool: {res_dyn}"
    assert "load_skill" in res_dyn["reason"]

    # D05a negative test: inject filesystem.read pack into BrowserEval.yaml -> probe MUST fail even with 0 calls.
    appdata_bad, _ = iso.prepare_isolated_appdata(
        tmp_path / "appdata-c-bad",
        group="C",
        extra_builtins=["filesystem.read"],
    )
    wd_bad = tmp_path / "wd-c-bad"
    wd_bad.mkdir()
    _install_group(C_BUNDLE_DIR, wd_bad, appdata_dir=appdata_bad, helper=True)
    res_bad = iso.probe_offered_tools(
        wd_bad, appdata_dir=appdata_bad, allowed_tools=iso.ALLOWED_TOOLS_C, strip_skill_provider=True
    )
    assert res_bad["ok"] is False, f"Negative D05a probe should have failed: {res_bad}"
    assert "read_file" in res_bad["reason"]


def test_eval_isolation_positive_a(tmp_path: Path) -> None:
    if A_BUNDLE_DIR is None or not A_BUNDLE_DIR.is_dir():
        pytest.skip("ICODE_BROWSER_BASELINE_BUNDLE_DIR is not set or does not exist.")
    appdata_a, _ = iso.prepare_isolated_appdata(tmp_path / "appdata-a", group="A")
    wd = tmp_path / "wd-a"
    wd.mkdir()
    _install_group(A_BUNDLE_DIR, wd, appdata_dir=appdata_a, helper=False)
    res_a = iso.probe_offered_tools(
        wd, appdata_dir=appdata_a, allowed_tools=iso.ALLOWED_TOOLS_A, strip_skill_provider=True
    )
    assert res_a["ok"] is True, f"Group A BrowserEval leaked extra tools: {res_a}"
    assert set(res_a["offered_tools"]) <= iso.ALLOWED_TOOLS_A
    assert "load_skill" not in res_a["offered_tools"]
    assert "browser_goto" in res_a["offered_tools"]
    assert "browser_act" in res_a["offered_tools"]

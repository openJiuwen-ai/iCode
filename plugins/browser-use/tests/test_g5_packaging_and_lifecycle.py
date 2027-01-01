# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""G5 end-to-end packaging & CLI lifecycle test (validate -> pack -> inspect -> install -> configure -> show -> disable -> enable -> uninstall)."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
BUNDLE_DIR = PLUGIN_ROOT / "bundle"
HELPER_EXE = PLUGIN_ROOT / "native" / "browser-js" / "target" / "release" / "browser-js-helper.exe"
REPO_ROOT = PLUGIN_ROOT.parents[1]


def _run_icode(args: list[str], *, env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["uv", "run", "icode", *args],
        cwd=str(REPO_ROOT),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        timeout=60.0,
        check=False,
    )


def _apply_plan(args: list[str], *, env: dict[str, str]) -> dict[str, Any]:
    preview = _run_icode([*args, "--json"], env=env)
    assert preview.returncode in (0, 2), (
        f"preview failed ({preview.returncode}): {args}\n{preview.stdout}\n{preview.stderr}"
    )
    data = json.loads(preview.stdout)
    if data.get("status") != "confirmation_required":
        return data
    digest = str((data.get("plan") or {}).get("plan_digest") or "")
    assert digest, f"Missing plan_digest: {data}"
    applied = _run_icode([*args, "--confirm", digest, "--json"], env=env)
    assert applied.returncode == 0, f"apply failed ({applied.returncode}): {args}\n{applied.stdout}\n{applied.stderr}"
    return json.loads(applied.stdout)


def test_g5_validate_pack_inspect_install_disable_enable_uninstall() -> None:
    env = dict(os.environ)
    workdir = Path(tempfile.mkdtemp(prefix="icode-g5-pack-"))
    zip_path = workdir / "browser-use.icode-plugin.zip"
    try:
        val = _run_icode(["plugin", "validate", str(BUNDLE_DIR)], env=env)
        assert val.returncode == 0 and "VALID icode/browser-use@0.3.0" in val.stdout

        packed = _run_icode(["plugin", "pack", str(BUNDLE_DIR), "-o", str(zip_path), "--json"], env=env)
        assert packed.returncode == 0, f"{packed.stdout}\n{packed.stderr}"
        assert zip_path.is_file()

        inspected = _run_icode(["plugin", "inspect", str(zip_path), "--json"], env=env)
        assert inspected.returncode == 0, f"{inspected.stdout}\n{inspected.stderr}"
        meta = json.loads(inspected.stdout)
        assert "0.3.0" in json.dumps(meta)

        _apply_plan(
            ["plugin", "install", str(zip_path), "--scope", "workdir", "-C", str(workdir), "--select", "skill/browser"],
            env=env,
        )
        helper_json = json.dumps(str(HELPER_EXE.resolve()))
        _apply_plan(
            [
                "plugin",
                "configure",
                "icode/browser-use",
                "--scope",
                "workdir",
                "-C",
                str(workdir),
                "--consumer",
                "Code",
                "--bind-input",
                f"helper={helper_json}",
                "--attach",
                "extensions=extension/browser",
            ],
            env=env,
        )

        show = _run_icode(
            ["plugin", "show", "icode/browser-use", "--scope", "workdir", "-C", str(workdir), "--json"],
            env=env,
        )
        assert show.returncode == 0 and "icode/browser-use" in show.stdout

        # Self-contained rollback lifecycle using a mutable origin directory:
        # install(v0.2.9) -> configure -> swap origin to v0.3.0 -> update -> rollback(->0.2.9) -> update(->0.3.0).
        origin_dir = workdir / "origin_bundle"
        shutil.copytree(BUNDLE_DIR, origin_dir)
        manifest_path = origin_dir / "icode.plugin.yaml"
        orig_manifest_text = manifest_path.read_text(encoding="utf-8")
        manifest_path.write_text(orig_manifest_text.replace("version: 0.3.0", "version: 0.2.9", 1), encoding="utf-8")

        _apply_plan(
            ["plugin", "uninstall", "icode/browser-use", "--scope", "workdir", "-C", str(workdir)],
            env=env,
        )
        _apply_plan(
            [
                "plugin",
                "install",
                str(origin_dir),
                "--scope",
                "workdir",
                "-C",
                str(workdir),
                "--select",
                "skill/browser",
            ],
            env=env,
        )
        _apply_plan(
            [
                "plugin",
                "configure",
                "icode/browser-use",
                "--scope",
                "workdir",
                "-C",
                str(workdir),
                "--consumer",
                "Code",
                "--bind-input",
                f"helper={helper_json}",
                "--attach",
                "extensions=extension/browser",
            ],
            env=env,
        )
        show_029 = _run_icode(
            ["plugin", "show", "icode/browser-use", "--scope", "workdir", "-C", str(workdir), "--json"],
            env=env,
        )
        assert show_029.returncode == 0 and "0.2.9" in show_029.stdout

        manifest_path.write_text(orig_manifest_text, encoding="utf-8")
        _apply_plan(["plugin", "update", "icode/browser-use", "--scope", "workdir", "-C", str(workdir)], env=env)
        show_030 = _run_icode(
            ["plugin", "show", "icode/browser-use", "--scope", "workdir", "-C", str(workdir), "--json"],
            env=env,
        )
        assert show_030.returncode == 0 and "0.3.0" in show_030.stdout

        _apply_plan(["plugin", "rollback", "icode/browser-use", "--scope", "workdir", "-C", str(workdir)], env=env)
        rb_show = _run_icode(
            ["plugin", "show", "icode/browser-use", "--scope", "workdir", "-C", str(workdir), "--json"],
            env=env,
        )
        assert rb_show.returncode == 0 and "0.2.9" in rb_show.stdout

        _apply_plan(["plugin", "update", "icode/browser-use", "--scope", "workdir", "-C", str(workdir)], env=env)
        show_final = _run_icode(
            ["plugin", "show", "icode/browser-use", "--scope", "workdir", "-C", str(workdir), "--json"],
            env=env,
        )
        assert show_final.returncode == 0 and "0.3.0" in show_final.stdout

        _apply_plan(["plugin", "disable", "icode/browser-use", "--scope", "workdir", "-C", str(workdir)], env=env)
        _apply_plan(["plugin", "enable", "icode/browser-use", "--scope", "workdir", "-C", str(workdir)], env=env)
        _apply_plan(["plugin", "uninstall", "icode/browser-use", "--scope", "workdir", "-C", str(workdir)], env=env)

        user_list = _run_icode(["plugin", "list", "--scope", "user", "--json"], env=env)
        assert user_list.returncode == 0
        assert json.loads(user_list.stdout)["plugins"] == []
    finally:
        shutil.rmtree(workdir, ignore_errors=True)

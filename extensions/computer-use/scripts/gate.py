# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Unified computer-use verification gate (Tier 0 contract suite & Tier 1 real desktop Oracle gate)."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
PKG_ROOT = SCRIPT_DIR.parent
REPO_ROOT = PKG_ROOT.parents[1]
if str(PKG_ROOT / "src") not in sys.path:
    sys.path.insert(0, str(PKG_ROOT / "src"))
if str(REPO_ROOT / "src") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "src"))


def _find_ref(envelope: str, label: str, *, role: str = "") -> str:
    pattern = re.compile(r'^\*?\[(e\d+)\]\s+(\S+)\s+"([^"]*)"', re.MULTILINE)
    for match in pattern.finditer(envelope):
        ref, el_role, name = match.groups()
        if name == label and (not role or el_role == role):
            return ref
    return ""


def _find_first_role(envelope: str, role: str) -> str:
    pattern = re.compile(r'^\*?\[(e\d+)\]\s+(\S+)\s+"([^"]*)"', re.MULTILINE)
    for match in pattern.finditer(envelope):
        ref, el_role, _name = match.groups()
        if el_role == role:
            return ref
    return ""


def _find_window_id(apps_text: str, title_substr: str) -> str:
    for line in apps_text.splitlines():
        if title_substr in line:
            match = re.search(r"win=(\S+)", line)
            if match:
                return match.group(1)
    return ""


def run_tier0() -> int:
    """Run 100% pure, desktop-side-effect-free contract, policy, fault-injection, and host-binder tests."""
    cmd = [sys.executable, "-m", "pytest", str(PKG_ROOT / "tests"), "-v"]
    env = dict(os.environ)
    env.pop("ICODE_CUA_RUN_REAL_HELPER", None)
    env["PYTHONPATH"] = os.pathsep.join([str(PKG_ROOT / "src"), str(REPO_ROOT / "src")])
    res = subprocess.run(cmd, env=env, stdin=subprocess.DEVNULL, check=False)
    return res.returncode


def run_real_helper() -> int:
    """Run real compiled Rust helper conformance & orphan tests (fails closed if helper missing or probe fails)."""
    from icode_computer_use.helper import discover_helper
    from icode_computer_use.setup_cli import _probe_helper

    helper = discover_helper(os.environ.get("ICODE_CUA_HELPER", ""))
    if helper is None:
        print(
            "FAIL: --real-helper requires a built/installed icode-cua-helper binary (refusing false-positive skip).",
            file=sys.stderr,
        )
        return 2
    ok, detail = _probe_helper(helper)
    if not ok:
        print(f"FAIL: --real-helper pre-probe failed for {helper}: {detail}", file=sys.stderr)
        return 1
    print(f"[PASS] --real-helper pre-probe verified {helper} ({detail})")

    cmd = [
        sys.executable,
        "-m",
        "pytest",
        str(PKG_ROOT / "tests" / "test_driver_conformance.py"),
        "-k",
        "helper",
        "-v",
    ]
    env = dict(os.environ)
    env["ICODE_CUA_RUN_REAL_HELPER"] = "1"
    env["ICODE_CUA_HELPER"] = str(helper.resolve())
    env["PYTHONPATH"] = os.pathsep.join([str(PKG_ROOT / "src"), str(REPO_ROOT / "src")])
    res = subprocess.run(cmd, env=env, stdin=subprocess.DEVNULL, check=False)
    return res.returncode


def run_rust() -> int:
    """Run cargo fmt --check, cargo clippy -D warnings, and cargo test on native/cua-helper."""
    manifest = str(PKG_ROOT / "native" / "cua-helper" / "Cargo.toml")
    steps = [
        ["cargo", "fmt", "--check", "--manifest-path", manifest],
        ["cargo", "clippy", "--all-targets", "--manifest-path", manifest, "--", "-D", "warnings"],
        ["cargo", "test", "--manifest-path", manifest],
    ]
    for cmd in steps:
        res = subprocess.run(cmd, stdin=subprocess.DEVNULL, check=False)
        if res.returncode != 0:
            return res.returncode
    return 0


async def _run_tier1_async() -> int:
    from chrys.extensions import ToolContext, ToolError

    from icode_computer_use.adapter import (
        computer_act,
        computer_app,
        computer_close,
        computer_list_apps,
        computer_observe,
        configure_driver_factory,
        reset_runtime_for_testing,
    )
    from icode_computer_use.helper import create_helper_driver, discover_helper
    from icode_computer_use.policy import ComputerConfig

    helper = discover_helper()
    if helper is None:
        print("FAIL: Native helper binary not found. Build native/cua-helper first.", file=sys.stderr)
        return 2

    nonce = secrets.token_hex(4)
    title = f"iCode CUA Testbed {nonce}"
    with tempfile.TemporaryDirectory(prefix="icode-cua-tier1-") as td:
        td_path = Path(td)
        state_file = td_path / "oracle.json"
        tb_proc = await asyncio.create_subprocess_exec(
            sys.executable,
            str(SCRIPT_DIR / "testbed.py"),
            "--state-file",
            str(state_file),
            "--title",
            title,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            # Wait for the real desktop GUI window to appear and persist ready=True.
            deadline = time.monotonic() + 10.0
            while time.monotonic() < deadline:
                if state_file.is_file():
                    data = json.loads(state_file.read_text(encoding="utf-8"))
                    if data.get("ready"):
                        break
                await asyncio.sleep(0.1)
            else:
                print("FAIL: Testbed GUI did not become ready within 10s.", file=sys.stderr)
                return 1

            cfg = ComputerConfig(helper_path=str(helper), lease_dir=str(td_path / "lease"), session_idle_seconds=0.0)
            configure_driver_factory(create_helper_driver, cfg)
            ctx = ToolContext.for_testing(
                td_path,
                data_dir=td_path / "data",
                session_data_dir=td_path / "session",
                session_id=f"tier1-{nonce}",
                invocation_type="turn",
            )

            apps = await computer_list_apps(ctx)
            win_id = _find_window_id(apps, title)
            if not win_id:
                print(f"FAIL: Could not find testbed window {title!r} in:\n{apps}", file=sys.stderr)
                return 1
            print(f"[PASS] computer_list_apps found {title!r} -> {win_id}")

            await computer_app(ctx, action="focus", window_id=win_id)
            obs = await computer_observe(ctx, mode="both", window_id=win_id)
            if "[SCREENSHOT]" not in obs:
                print(f"FAIL: Missing screenshot in observe output:\n{obs}", file=sys.stderr)
                return 1
            shot_dir = td_path / "session" / "screenshots"
            shots = list(shot_dir.glob("*.png"))
            if not shots or shots[0].stat().st_size < 100:
                print("FAIL: Screenshot PNG was not persisted properly.", file=sys.stderr)
                return 1
            print(f"[PASS] computer_observe captured PNG ({shots[0].stat().st_size} bytes) + UIA tree")

            inc_ref = _find_ref(obs, "Increment Counter", role="button")
            sub_ref = _find_ref(obs, "Submit Order", role="button")
            chk_ref = _find_ref(obs, "Confirm Batch", role="checkbox")
            edit_ref = _find_first_role(obs, "edit")
            if not (inc_ref and sub_ref and edit_ref):
                print(f"FAIL: Expected UIA refs missing (inc={inc_ref}, sub={sub_ref}, edit={edit_ref}):\n{obs}")
                return 1

            steps: list[dict[str, Any]] = [
                {"op": "click", "ref": inc_ref},
                {"op": "type", "ref": edit_ref, "text": "Hello 中文 42"},
            ]
            if chk_ref:
                steps.append({"op": "click", "ref": chk_ref})
            steps.append({"op": "click", "ref": sub_ref})
            steps.append({"op": "wait_text", "text": "Submitted RCPT-", "timeout_ms": 4000})

            act_out = await computer_act(ctx, steps=steps)  # type: ignore[arg-type]
            print(
                f"[INFO] computer_act output:\n{act_out.splitlines()[0]}\n{act_out.splitlines()[1] if len(act_out.splitlines()) > 1 else ''}"
            )

            # Verify independent ground-truth Oracle JSON written by the real desktop app!
            await asyncio.sleep(0.25)
            oracle = json.loads(state_file.read_text(encoding="utf-8"))
            if oracle.get("clicks", 0) < 1:
                print(f"FAIL: Oracle clicks={oracle.get('clicks')} (expected >= 1)", file=sys.stderr)
                return 1
            subs = oracle.get("submissions", [])
            if not subs or subs[-1].get("text") != "Hello 中文 42":
                print(f"FAIL: Oracle submissions mismatch: {subs}", file=sys.stderr)
                return 1
            print(f"[PASS] Real desktop Oracle verified: clicks={oracle['clicks']}, submission={subs[-1]}")

            # Security negative checks against live helper & policy!
            try:
                await computer_app(ctx, action="open", app_id="1Password")
                print("FAIL: Expected blocked app '1Password' to fail.", file=sys.stderr)
                return 1
            except ToolError as exc:
                if exc.code != "blocked":
                    print(f"FAIL: Expected code='blocked' for 1Password, got {exc.code!r}", file=sys.stderr)
                    return 1
            try:
                await computer_act(ctx, steps=[{"op": "hotkey", "key": "cmd+l"}])
                print("FAIL: Expected blocked hotkey 'cmd+l' to fail.", file=sys.stderr)
                return 1
            except ToolError as exc:
                if exc.code != "blocked":
                    print(f"FAIL: Expected code='blocked' for cmd+l, got {exc.code!r}", file=sys.stderr)
                    return 1
            try:
                await computer_observe(ctx, mode="ui_tree", window_id="w:deadbeef")
                print("FAIL: Expected bare legacy window_id 'w:deadbeef' to fail.", file=sys.stderr)
                return 1
            except ToolError as exc:
                if exc.code != "not_found":
                    print(f"FAIL: Expected code='not_found' for w:deadbeef, got {exc.code!r}", file=sys.stderr)
                    return 1
            print("[PASS] Tier 1 live security negative checks (blocked app, cmd+l alias, bare HWND token)")

            await computer_close(ctx)
            return 0
        finally:
            reset_runtime_for_testing()
            tb_proc.terminate()
            try:
                await asyncio.wait_for(tb_proc.wait(), timeout=3.0)
            except TimeoutError:
                tb_proc.kill()


def main() -> int:
    parser = argparse.ArgumentParser(description="iCode computer-use verification gate")
    parser.add_argument(
        "--tier0", action="store_true", help="Run pure side-effect-free contract & fault-injection pytest suite"
    )
    parser.add_argument(
        "--real-helper", action="store_true", help="Run real compiled native helper conformance & orphan tests"
    )
    parser.add_argument("--tier1", action="store_true", help="Run real Windows desktop GUI Oracle gate")
    parser.add_argument(
        "--rust", action="store_true", help="Run Rust cargo fmt --check, clippy -D warnings, and cargo test"
    )
    args = parser.parse_args()
    if not (args.tier0 or args.real_helper or args.tier1 or args.rust):
        args.tier0 = True
    if args.rust:
        rc = run_rust()
        if rc != 0:
            return rc
    if args.tier0:
        rc = run_tier0()
        if rc != 0:
            return rc
    if args.real_helper:
        rc = run_real_helper()
        if rc != 0:
            return rc
    if args.tier1:
        return asyncio.run(_run_tier1_async())
    return 0


if __name__ == "__main__":
    sys.exit(main())

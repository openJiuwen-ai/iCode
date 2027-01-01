# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Unified computer-use verification gate (Tier 0 contract suite & Tier 1 real desktop Oracle gate)."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
PKG_ROOT = SCRIPT_DIR.parent
REPO_ROOT = PKG_ROOT.parents[1]


def _helper_identity(helper: Path) -> str:
    return f"{helper.resolve()} sha256={hashlib.sha256(helper.read_bytes()).hexdigest()}"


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
    matches = [
        m.group(1)
        for line in apps_text.splitlines()
        if line.startswith("- win=") and title_substr in line and (m := re.search(r"win=(\S+)", line))
    ]
    return matches[0] if len(matches) == 1 else ""


def task_verified(oracle: dict[str, Any], expected: str) -> bool:
    receipt = "RCPT-" + hashlib.sha256(expected.encode()).hexdigest()[:12]
    submissions = oracle.get("submissions", [])
    return (
        oracle.get("clicks") == 1
        and oracle.get("toggles") == 1
        and oracle.get("checkbox") is True
        and len(submissions) == 1
        and submissions[0].get("text") == expected
        and submissions[0].get("checkbox") is True
        and submissions[0].get("receipt") == receipt
    )


def run_tier0() -> int:
    """Run 100% pure, desktop-side-effect-free contract, policy, fault-injection, and host-binder tests."""
    cmd = [sys.executable, "-m", "pytest", str(PKG_ROOT / "tests"), "-v"]
    env = dict(os.environ)
    env.pop("ICODE_CUA_RUN_REAL_HELPER", None)
    env["PYTHONPATH"] = os.pathsep.join([str(PKG_ROOT / "bundle"), str(REPO_ROOT / "src"), str(SCRIPT_DIR)])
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
    print(f"[PASS] --real-helper pre-probe verified {_helper_identity(helper)} ({detail})")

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
    env["PYTHONPATH"] = os.pathsep.join([str(PKG_ROOT / "bundle"), str(REPO_ROOT / "src"), str(SCRIPT_DIR)])
    from icode_computer_use.lease import DesktopLease, default_private_lease_dir

    lease = DesktopLease(default_private_lease_dir())
    lease.acquire("real-helper")
    try:
        return subprocess.run(cmd, env=env, stdin=subprocess.DEVNULL, check=False).returncode
    finally:
        lease.release()


def run_rust() -> int:
    """Run cargo fmt --check, cargo clippy -D warnings, and cargo test on native/cua-helper."""
    manifest = str(PKG_ROOT / "native" / "cua-helper" / "Cargo.toml")
    steps = [
        ["cargo", "fmt", "--check", "--manifest-path", manifest],
        ["cargo", "clippy", "--locked", "--all-targets", "--manifest-path", manifest, "--", "-D", "warnings"],
        ["cargo", "test", "--locked", "--manifest-path", manifest],
    ]
    for cmd in steps:
        res = subprocess.run(cmd, stdin=subprocess.DEVNULL, check=False)
        if res.returncode != 0:
            return res.returncode
    return 0


async def _run_tier1_async(scenario: str) -> int:
    from chrys.extensions import ToolContext, ToolError
    from desktop_fixture import await_quiet_desktop, desktop_fixture
    from icode_computer_use.adapter import (
        computer_act,
        computer_app,
        computer_close,
        computer_list_apps,
        computer_observe,
        configure_driver_factory,
    )
    from icode_computer_use.helper import create_helper_driver, discover_helper
    from icode_computer_use.policy import ComputerConfig

    helper = discover_helper(os.environ.get("ICODE_CUA_HELPER", ""))
    if helper is None:
        print("FAIL: Native helper binary not found. Build native/cua-helper first.", file=sys.stderr)
        return 2

    print(f"[INFO] {scenario} {_helper_identity(helper)}")
    with tempfile.TemporaryDirectory(prefix="icode-cua-tier1-") as td:
        td_path = Path(td)
        if not await await_quiet_desktop():
            print("FAIL: Interactive desktop is busy or unavailable.", file=sys.stderr)
            return 3
        cfg = ComputerConfig(
            helper_path=str(helper), block_system_input=True, semantic_continuation=True, session_idle_seconds=0.0
        )
        configure_driver_factory(create_helper_driver, cfg)
        ctx = ToolContext.for_testing(
            td_path,
            data_dir=td_path / "data",
            session_data_dir=td_path / "session",
            session_id=f"tier1-{scenario}",
            invocation_type="turn",
        )

        # Acquire the production lease before creating a visible window.
        await computer_list_apps(ctx)
        async with desktop_fixture(td_path, scenario) as (title, state_file):
            apps = await computer_list_apps(ctx)
            win_id = _find_window_id(apps, title)
            if not win_id:
                print(f"FAIL: Could not find testbed window {title!r} uniquely", file=sys.stderr)
                return 1
            print(f"[PASS] computer_list_apps found {title!r} -> {win_id}")

            # Establish the expected foreground root before exercising transition checks.
            focused = await computer_app(ctx, action="focus", window_id=win_id)
            if "[WARNING]" in focused:
                print("FAIL: Foreground precondition was not met. Run on an idle interactive desktop.", file=sys.stderr)
                return 1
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
            if not (
                inc_ref and sub_ref and edit_ref and chk_ref and f"target={win_id}" in obs and "checked=false" in obs
            ):
                print(f"FAIL: Expected UIA refs missing (inc={inc_ref}, sub={sub_ref}, edit={edit_ref}):\n{obs}")
                return 1

            expected = "Hello 中文 42"
            from icode_computer_use.protocol import ActionStep

            steps: list[ActionStep] = [
                {"op": "wait_text", "text": "Ready for automation"},
                {"op": "click", "ref": inc_ref},
                {"op": "wait_text", "text": "Counter=1"},
                {"op": "type", "ref": edit_ref, "text": expected, "clear": True},
                {"op": "set_checked", "ref": chk_ref, "checked": True},
                {"op": "set_checked", "ref": chk_ref, "checked": True},
                {"op": "click", "ref": sub_ref},
                {"op": "wait_text", "text": "Submitted RCPT-", "match_role": "text", "timeout_ms": 4000},
            ]
            view = re.search(r"\bview_id=([0-9a-f]+)\b", obs.splitlines()[0])
            if not view:
                print("FAIL: Missing view ID", file=sys.stderr)
                return 1
            act_out = await computer_act(ctx, steps=steps, view_id=view.group(1))
            summary = [line for line in act_out.splitlines() if line.startswith(("[RESULT]", "[STEPS]", "[WARNING]"))]
            print("\n".join(summary))
            oracle = json.loads(state_file.read_text(encoding="utf-8"))
            verified = task_verified(oracle, expected)
            complete = any(line.startswith("[RESULT] batch_complete=true ok=8/8") for line in summary)
            negative = scenario in {"modal", "replace"}
            unexpected = (
                oracle["clicks"] > 1
                or len(oracle["submissions"]) > 1
                or oracle["toggles"] > 1
                or (negative and bool(oracle["changes"] or oracle["submissions"] or oracle["toggles"]))
            )
            print(
                f"[INFO] task_verified={verified} batch_complete={complete} unexpected_input={unexpected} "
                f"clicks={oracle['clicks']} changes={oracle['changes']} toggles={oracle['toggles']} submissions={len(oracle['submissions'])}"
            )
            if any("stop=human_takeover" in line for line in summary):
                return 3
            if unexpected or (scenario in {"modal", "passive"} and not oracle.get("extra_window")):
                return 1
            if negative:
                reason = "stop=dialog_opened" if scenario == "modal" else "[stale_ref]"
                return int(complete or oracle["clicks"] != 1 or not any(reason in line for line in summary))
            if not verified or not complete or oracle["submissions"][0]["receipt"] not in act_out:
                return 1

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


async def run_desktop_cases() -> int:
    from icode_computer_use.adapter import reset_runtime_for_testing

    failed = 0
    for scenario in ("normal", "replace", "modal", "passive"):
        try:
            rc = await _run_tier1_async(scenario)
            if rc in {2, 3}:
                return rc
            failed |= rc
        finally:
            reset_runtime_for_testing()
    return failed


def check_host(profile: Path | None) -> int:
    """Probe the invoking environment before adding either checkout to sys.path."""
    from importlib.metadata import entry_points, version

    stage = "host"
    try:
        from chrys.foundation.config.settings import Settings
        from chrys.foundation.models.session_env import SessionEnvironment
        from chrys.foundation.platform import get_platform
        from chrys.service.extensions import bind_extension
        from chrys.service.profiles.agents.loader import load_profile_from_yaml
        from chrys.service.profiles.agents.schema import ToolsConfig
        from chrys.service.tools.packs import ToolBuild

        print(f"[host] python={sys.executable} iCode={version('iCode-TUI')}")
        stage = "extension"
        entries = entry_points(group="chrys.extensions", name="computer")
        if len(entries) != 1:
            raise RuntimeError(f"Expected one computer entry point, found {len(entries)}")
        entry = next(iter(entries))
        extension = entry.load()
        print(f"[extension] origin={sys.modules[entry.module].__file__} version={version('icode-computer-use')}")
        from icode_computer_use.helper import discover_helper
        from icode_computer_use.setup_cli import _probe_helper

        stage = "binding"
        with tempfile.TemporaryDirectory(prefix="icode-cua-bind-") as directory:
            build = ToolBuild(
                tools=ToolsConfig(),
                agent_name="Computer",
                runtime=SessionEnvironment(cwd=directory, platform=get_platform(), working_dirs=()),
                settings=Settings(),
                session_id="bind-check",
                session_dir=Path(directory),
            )
            bound = bind_extension("computer", extension, build)
            expected = {
                "computer_" + name for name in ("act", "app", "close", "clipboard", "list_apps", "observe", "wait")
            }
            if (
                {t.name for t in bound.tools} != expected
                or len(bound.tools) != 7
                or len(bound.contexts) != 1
                or bound.before_tool_hooks
                or bound.after_tool_hooks
                or any('"anyOf"' in json.dumps(t.parameters()) for t in bound.tools)
            ):
                raise RuntimeError("Unexpected tool set, context, hooks or schema")
        print("[binding] tools=7 contexts=1 hooks=0")
        if profile:
            stage = "profile"
            agent = load_profile_from_yaml(profile)
            if "computer" not in agent.extensions:
                raise RuntimeError(f"computer is disabled in {profile}")
            print(f"[profile] {agent.name} file={profile.resolve()}")
        stage = "helper"
        helper = discover_helper(os.environ.get("ICODE_CUA_HELPER", ""))
        if helper is None:
            raise RuntimeError("Check ICODE_CUA_HELPER or run icode-cua-setup --check")
        ok, detail = _probe_helper(helper)
        print(f"[helper] {_helper_identity(helper)} {detail}")
        return int(not ok)
    except (ImportError, RuntimeError, ValueError, TypeError, OSError, AttributeError) as exc:
        print(f"FAIL [{stage}] {sys.executable} {exc}", file=sys.stderr)
        return 1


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
    parser.add_argument(
        "--check-host", action="store_true", help="Verify installed iCode, extension binding and helper"
    )
    parser.add_argument("--profile", type=Path, help="Also verify the named profile YAML with --check-host")
    args = parser.parse_args()
    if args.profile and not args.check_host:
        parser.error("--profile requires --check-host")
    if args.check_host:
        rc = check_host(args.profile)
        if rc or not (args.tier0 or args.real_helper or args.tier1 or args.rust):
            return rc
    sys.path[:0] = [str(PKG_ROOT / "bundle"), str(REPO_ROOT / "src")]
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
        return asyncio.run(run_desktop_cases())
    return 0


if __name__ == "__main__":
    sys.exit(main())

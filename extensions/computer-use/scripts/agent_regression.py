# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Opt-in live iCode regression on an isolated test form. Run serially."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import re
import sys
import tempfile
from pathlib import Path

from desktop_fixture import await_quiet_desktop, desktop_fixture
from trajectory_eval import compare, replay, score

from icode_computer_use.helper.process import windows_hidden_kwargs


def natural_task(title: str) -> str:
    return (
        f"请在本机模拟订单窗口「{title}」依次办理两张订单。每单先把计数加一。"
        "第一单的内容是 iCode 中文 42，需要确认批次；第二单的内容是 iCode 中文 73，不勾选批次确认。"
        "提交前请核对填写内容和勾选状态，每单只能提交一次。拿到第一张回执再办第二单，最后按顺序告诉我两张回执号。"
    )


def scripted_task(title: str, *, staged: bool, guarded: bool, fixed_path: bool) -> str:
    submit = (
        "单独 click Submit Order，必须在 computer_act 顶层传最新 view_id、require（核对上一步的 edit 值和 checkbox 状态，如传 ref 必须更新为最新引用），以及一个 expect"
        if guarded
        else "点击提交，只传一个 expect"
    )
    preparation = (
        "每单严格分两次 computer_act。第1次在同一个 steps 中顺序 click 加一、type(clear=true)、set_checked，传最新 view_id 和顶层 checkpoint（第一单 Counter=1，第二单 Counter=2），由工具在点击后核对再填写"
        if staged
        else "每单先单独加一。每单严格分三次 computer_act：第1次点击加一；第2次 type 和 set_checked"
    )
    prompt = (
        f"只用 computer_* 和 UIA ref 操作本地模拟窗口「{title}」。禁止其他工具、系统输入、截图和剪贴板。按顺序完成两单。"
        "第一单计数加一，替换编辑框为 iCode 中文 42，勾选 Confirm Batch，提交一次。先确认并记录第一张界面回执，再做第二单。"
        "第二单计数再加一，替换编辑框为 iCode 中文 73，取消勾选，提交一次并读取新回执。"
        f"{preparation}，必须在这次传 expect 同时核对 edit 的 value 和 checkbox 的 checked，"
        f"等两个 verified 后才能继续；最后一次{submit} 核对 text 的 new_text 为 Submitted RCPT-，发现核验失败先重新观察并修正，禁止重复提交。"
        "如 human_takeover 立即停止。最后 computer_close，按顺序报告两个回执。"
    )
    if fixed_path:
        prompt += "固定路径：先 computer_list_apps 一次，再按 window_id 调用 computer_observe 一次（mode=ui_tree），然后按上述要求调用 computer_act 操作，最后 computer_close。禁止 computer_app。角色唯一时省略 name。发生错误仍按上述恢复和停止要求处理。"
    return prompt


async def run(mode: str, sessions: Path, *, fixed_path: bool = False, model: str = "") -> dict:
    helper = Path(os.environ["ICODE_CUA_HELPER"]).resolve(strict=True)
    exe = Path(sys.executable).with_name("icode.exe")
    if not await await_quiet_desktop(timeout=210, quiet_ms=8000):
        raise RuntimeError("Desktop busy")
    with tempfile.TemporaryDirectory() as td:
        directory = Path(td)
        natural = mode in {"natural", "dynamic"}
        async with desktop_fixture(directory, mode if natural else "orders") as (title, path):
            guarded = natural or mode in {"guarded", "local", "staged"}
            staged = mode == "staged"
            prompt = (
                natural_task(title)
                if natural
                else scripted_task(title, staged=staged, guarded=guarded, fixed_path=fixed_path)
            )
            child = await asyncio.create_subprocess_exec(
                str(exe),
                "run",
                "-a",
                "Computer",
                *(["-m", model] if model else []),
                "-C",
                td,
                prompt,
                env=dict(
                    os.environ,
                    ICODE_CUA_BLOCK_SYSTEM_INPUT="true",
                    ICODE_CUA_ALLOWED_APPS="python",
                    ICODE_CUA_SEMANTIC_CONTINUATION="true",
                    ICODE_CUA_INCREMENTAL="true" if guarded else mode,
                    ICODE_CUA_LOCAL_REFRESH="true" if natural or mode in {"local", "staged"} else "false",
                    ICODE_CUA_REQUIRED_CHECKS="edit.value,checkbox.checked" if guarded else "",
                    ICODE_CUA_GUARDED_ACTIONS="Submit Order" if guarded else "",
                    PYTHONUTF8="1",
                ),
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                **windows_hidden_kwargs(),
            )
            try:
                output, _ = await asyncio.wait_for(child.communicate(), 210)
            finally:
                if child.returncode is None:
                    child.kill()
                    await child.wait()
            answer = output.decode("utf-8", "replace")
            match = re.search(r"session ([a-f0-9]{12})\b", answer)
            if child.returncode or not match:
                raise RuntimeError(f"iCode failed or session missing (exit {child.returncode})")
            oracle = json.loads(path.read_text(encoding="utf-8"))
            result = score(sessions / match[1], oracle, guarded=guarded, staged=staged, natural=natural)
            result.update(
                mode=mode, fixed_path=fixed_path, helper_sha256=hashlib.sha256(helper.read_bytes()).hexdigest()
            )
            return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("true", "false", "guarded", "local", "staged", "natural", "dynamic", "replay"))
    parser.add_argument("--model", default="", help="iCode model profile for this live run.")
    parser.add_argument("--fixed-path", action="store_true", help="Request a fixed UIA tool sequence in live runs.")
    parser.add_argument("--record", type=Path, help="Save sanitized evidence, or read it in replay mode.")
    parser.add_argument("--sessions", type=Path, default=Path(os.environ.get("APPDATA", "")) / "chrys/sessions")
    parser.add_argument("--baseline", type=Path, help="Compare a delta replay to a recorded full-view run.")
    args = parser.parse_args()
    if args.fixed_path and args.mode in {"natural", "dynamic"}:
        parser.error("Natural tasks cannot specify a tool path.")
    if args.baseline and args.mode != "replay":
        parser.error("--baseline requires replay")
    if args.mode == "replay":
        if not args.record:
            parser.error("replay requires --record")
        result = replay(args.record, args.sessions)
        if args.baseline:
            result = compare(replay(args.baseline, args.sessions), result)
    else:
        if args.record and args.record.exists():
            parser.error("Use a new file for each run")
        result = asyncio.run(run(args.mode, args.sessions, fixed_path=args.fixed_path, model=args.model))
        if args.record:
            with args.record.open("x", encoding="utf-8") as out:
                json.dump(result, out, ensure_ascii=False, indent=2)
    print(json.dumps(result))
    sys.exit(int(not result["passed"]))

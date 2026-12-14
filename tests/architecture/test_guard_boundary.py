# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Only the guard, CLI diagnostics and service adapter need the process runtime."""

from __future__ import annotations

import ast
from pathlib import Path

SRC = Path(__file__).resolve().parents[2] / "src" / "chrys"
FACADE = SRC / "foundation" / "guard.py"


def test_process_runtime_stays_behind_its_adapters() -> None:
    files = sorted(SRC.rglob("*.py"))
    assert len(files) > 500
    runtime = SRC / "foundation/sandbox/process"
    adapters = {FACADE, SRC / "app/cli/sandbox.py", SRC / "service/sandbox/process_calls.py"}
    assert runtime.is_dir() and all(path.is_file() for path in adapters)
    unexpected = [
        file.relative_to(SRC).as_posix()
        for file in files
        if not file.is_relative_to(runtime)
        and file not in adapters
        and "chrys.foundation.sandbox.process" in file.read_text(encoding="utf-8")
    ]
    assert not unexpected, f"use the guard or service adapter: {unexpected}"


def test_the_facade_holds_no_sandbox_logic() -> None:
    tree = ast.parse(FACADE.read_text(encoding="utf-8"))
    imported = {
        alias.name.split(".")[0]
        for node in ast.walk(tree)
        if isinstance(node, ast.Import | ast.ImportFrom)
        for alias in (node.names if isinstance(node, ast.Import) else [ast.alias(node.module or "")])
    }
    assert not imported & {"ctypes", "fcntl", "socket", "subprocess", "signal", "platform"}, imported
    platform_checks = [
        node.lineno
        for node in ast.walk(tree)
        if isinstance(node, ast.Attribute) and node.attr == "platform" and getattr(node.value, "id", "") == "sys"
    ]
    assert platform_checks == [], f"the facade branches on the platform at lines {platform_checks}"
    text = FACADE.read_text(encoding="utf-8").lower()
    for word in ("seatbelt", "landlock", "sandbox_init", "broker"):
        assert word not in text, f"the facade mentions {word!r}: that belongs in the package"

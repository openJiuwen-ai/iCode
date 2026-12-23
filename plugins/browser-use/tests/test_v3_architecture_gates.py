# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Mechanical Day-1 architecture & anti-relapse gates for Browser Use v0.3."""

from __future__ import annotations

import ast
import sys
from pathlib import Path

import yaml

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ROOT = PLUGIN_ROOT / "bundle"
PKG_ROOT = BUNDLE_ROOT / "icode_browser_use"
if str(BUNDLE_ROOT) not in sys.path:
    sys.path.insert(0, str(BUNDLE_ROOT))

_BANNED_LEGACY_PATTERNS = (
    "MutationObserver",
    "snapshot_bind",
    "ExpectedActionTarget",
    "RefTable",
    "FormData",
    "(-1, -1)",
)
_BANNED_SEMANTIC_PARAMS = frozenset({"purpose", "intent", "user_prompt", "business_goal"})
_MAX_FILE_LINES = 600


def _bundle_py_files() -> list[Path]:
    return sorted(p for p in PKG_ROOT.rglob("*.py") if "__pycache__" not in p.parts)


def _bundle_js_files() -> list[Path]:
    return sorted(PKG_ROOT.rglob("*.js"))


def test_gate_1_no_legacy_610_patterns() -> None:
    hits: list[str] = []
    for path in [*_bundle_py_files(), *_bundle_js_files()]:
        text = path.read_text(encoding="utf-8")
        for pat in _BANNED_LEGACY_PATTERNS:
            if pat in text:
                hits.append(f"{path.relative_to(PLUGIN_ROOT)}: contains banned legacy pattern {pat!r}")
    assert not hits, "\n".join(hits)


def test_gate_2_single_input_dispatcher_owner() -> None:
    senders: set[tuple[str, str]] = set()
    for path in _bundle_py_files():
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and node.value == "Input.dispatchMouseEvent":
                senders.add((str(path.relative_to(PLUGIN_ROOT)), "module"))
    # PR-B: exactly 1 sole InputDispatcher owner (driver/dispatch.py).
    assert len(senders) == 1, f"Expected exactly 1 Input.dispatchMouseEvent owner, found: {senders}"
    owner_path = next(iter(senders))[0].replace("\\", "/")
    assert owner_path == "bundle/icode_browser_use/driver/dispatch.py", (
        f"Input.dispatchMouseEvent must live exclusively in driver/dispatch.py, got: {owner_path}"
    )


def test_gate_3_static_read_write_partition() -> None:
    from icode_browser_use.broker import READ_ONLY_METHODS, WRITE_METHODS

    assert READ_ONLY_METHODS, "READ_ONLY_METHODS must not be empty"
    assert WRITE_METHODS, "WRITE_METHODS must not be empty"
    overlap = READ_ONLY_METHODS & WRITE_METHODS
    assert not overlap, f"READ_ONLY_METHODS and WRITE_METHODS overlap: {overlap}"

    broker_src = (PKG_ROOT / "broker.py").read_text(encoding="utf-8")
    tree = ast.parse(broker_src)
    exec_fn = next(
        node
        for node in ast.walk(tree)
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == "_execute_readonly"
    )
    referenced_writes = [
        node.value
        for node in ast.walk(exec_fn)
        if isinstance(node, ast.Constant) and isinstance(node.value, str) and node.value in WRITE_METHODS
    ]
    assert not referenced_writes, f"_execute_readonly references write methods: {referenced_writes}"


def test_gate_4_line_ceiling_zero_asserts_and_no_semantic_params() -> None:
    oversized: list[str] = []
    for path in [*_bundle_py_files(), *_bundle_js_files()]:
        lines = path.read_text(encoding="utf-8").splitlines()
        if len(lines) > _MAX_FILE_LINES:
            oversized.append(f"{path.relative_to(PLUGIN_ROOT)}: {len(lines)} lines (> {_MAX_FILE_LINES})")
    assert not oversized, "\n".join(oversized)

    assert_hits: list[str] = []
    semantic_hits: list[str] = []
    for path in _bundle_py_files():
        rel = path.relative_to(PKG_ROOT)
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Assert):
                assert_hits.append(f"{rel}:{node.lineno}")
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and (
                rel.name == "broker.py" or rel.parts[0] in {"cdp", "driver"}
            ):
                all_args = [
                    *(a.arg for a in node.args.posonlyargs),
                    *(a.arg for a in node.args.args),
                    *(a.arg for a in node.args.kwonlyargs),
                ]
                bad = _BANNED_SEMANTIC_PARAMS & set(all_args)
                if bad:
                    semantic_hits.append(f"{rel}:{node.name} has semantic params {sorted(bad)}")
    assert not assert_hits, f"assert statements forbidden in bundle Python: {assert_hits}"
    assert not semantic_hits, f"Semantic params forbidden in deterministic layers: {semantic_hits}"


def test_gate_5_prb_manifest_exports() -> None:
    manifest = yaml.safe_load((BUNDLE_ROOT / "icode.plugin.yaml").read_text(encoding="utf-8"))
    assert manifest["version"] == "0.3.0"
    assert manifest["inputs"]["helper"] == {"type": "path", "kind": "file"}
    ext = manifest["components"]["extension/browser"]
    assert ext["default_enabled"] is False
    assert ext["inputs"] == ["helper"]
    exports = ext["exports"]
    assert exports["runtime"] == "session"
    assert exports["contexts"] == ["browser_state"]
    assert exports["tools"] == ["browser_open", "browser_query", "browser_run", "browser_close"]
    assert manifest["components"]["skill/browser"] == {"path": "skills/browser"}
    assert (BUNDLE_ROOT / "skills" / "browser" / "SKILL.md").is_file()

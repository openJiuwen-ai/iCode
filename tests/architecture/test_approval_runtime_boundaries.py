# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Architecture guards for approval execution-lifetime and evidence-delivery boundaries."""

from __future__ import annotations

import ast
from pathlib import Path

from tests.support.ci import CI_LINUX_ONLY
from tests.support.paths import SRC_ROOT

# Platform-independent source scan: Linux CI covers it.
pytestmark = CI_LINUX_ONLY

CHRYS_ROOT = SRC_ROOT / "chrys"

_FOUNDATION_APPROVAL_MODELS = (
    CHRYS_ROOT / "foundation/models/execution_validity.py",
    CHRYS_ROOT / "foundation/models/approval_evidence.py",
)

_KERNEL_EVIDENCE_MODULES = (
    CHRYS_ROOT / "kernel/evidence.py",
    CHRYS_ROOT / "kernel/sessions.py",
    CHRYS_ROOT / "kernel/client.py",
    CHRYS_ROOT / "kernel/middleware.py",
    CHRYS_ROOT / "kernel/loop.py",
)

_THREE_BUILD_PATHS = (
    CHRYS_ROOT / "orchestration/engine/build/builder.py",
    CHRYS_ROOT / "orchestration/sub_agents/tools.py",
    CHRYS_ROOT / "orchestration/workflows/agent_node_build.py",
)

_NO_DYNAMIC_ATTR_MODULES = (
    CHRYS_ROOT / "service/approval/arbitration.py",
    CHRYS_ROOT / "service/approval/evidence.py",
    CHRYS_ROOT / "service/approval/lifecycle.py",
)


def _parse_tree(path: Path) -> ast.Module:
    return ast.parse(path.read_text(encoding="utf-8"), filename=str(path))


def _imported_modules(tree: ast.Module) -> set[str]:
    modules: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                modules.add(alias.name)
        elif isinstance(node, ast.ImportFrom) and node.module:
            modules.add(node.module)
    return modules


def _call_names(tree: ast.Module) -> set[str]:
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            func = node.func
            if isinstance(func, ast.Name):
                names.add(func.id)
            elif isinstance(func, ast.Attribute):
                names.add(func.attr)
    return names


def test_foundation_approval_models_have_no_upward_imports() -> None:
    """Foundation approval models import only stdlib and sibling foundation modules, never upward tiers."""
    import sys

    stdlib = sys.stdlib_module_names
    forbidden_prefixes = ("chrys.kernel", "chrys.service", "chrys.orchestration", "chrys.app")
    for path in _FOUNDATION_APPROVAL_MODELS:
        imported = _imported_modules(_parse_tree(path))
        upward = sorted(name for name in imported if name.startswith(forbidden_prefixes))
        assert not upward, f"{path.name} must not import above foundation; found: {upward}"
        third_party = sorted(
            name for name in imported if not name.startswith("chrys.foundation") and name.split(".")[0] not in stdlib
        )
        assert not third_party, f"{path.name} must not import third-party packages; found: {third_party}"


def test_kernel_evidence_and_continuation_never_import_service_or_higher() -> None:
    """Kernel evidence projection and session continuation stay strictly below service/orchestration/app."""
    forbidden_prefixes = ("chrys.service", "chrys.orchestration", "chrys.app")
    for path in _KERNEL_EVIDENCE_MODULES:
        imported = _imported_modules(_parse_tree(path))
        violations = sorted(name for name in imported if name.startswith(forbidden_prefixes))
        assert not violations, f"{path.relative_to(CHRYS_ROOT)} imports forbidden tier(s): {violations}"


def test_all_three_production_build_paths_wire_scope_fingerprint_and_ask_user_registry() -> None:
    """Main turn, sub-agent, and workflow-node build paths all wire scope fingerprinting and live ask_user evidence."""
    for path in _THREE_BUILD_PATHS:
        source = path.read_text(encoding="utf-8")
        tree = _parse_tree(path)
        calls = _call_names(tree)
        assert "compute_scope_fingerprint" in calls, (
            f"{path.relative_to(CHRYS_ROOT)} must wire compute_scope_fingerprint"
        )
        assert "ask_user_evidence" in source, f"{path.relative_to(CHRYS_ROOT)} must wire session.ask_user_evidence"


def test_approval_platform_modules_avoid_dynamic_getattr_hasattr() -> None:
    """Approval arbitration, evidence, and lifecycle modules use typed Protocols, never getattr/hasattr."""
    for path in _NO_DYNAMIC_ATTR_MODULES:
        calls = _call_names(_parse_tree(path))
        forbidden = sorted(calls & {"getattr", "hasattr"})
        assert not forbidden, f"{path.relative_to(CHRYS_ROOT)} must not use {forbidden}"


def test_formal_evaluator_and_approval_middleware_do_not_scan_ambient_session_history() -> None:
    """Production approval middleware and FormalEvaluator never read session.state['chrys_history'] directly."""
    checked = (
        CHRYS_ROOT / "service/approval/formal.py",
        CHRYS_ROOT / "service/agent_middleware/control/approval.py",
    )
    for path in checked:
        source = path.read_text(encoding="utf-8")
        assert "chrys_history" not in source, (
            f"{path.relative_to(CHRYS_ROOT)} must consume runtime ApprovalEvidence instead of scanning chrys_history"
        )

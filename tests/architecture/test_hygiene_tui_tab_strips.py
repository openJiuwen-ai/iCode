# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Src rule: the TUI builds only the tab strips that carry overflow marks, plus its red/green proofs."""

from __future__ import annotations

import ast
from collections.abc import Mapping
from pathlib import Path

import pytest

from tests.architecture._hygiene_core import _TUI_ROOT, _qualified_name, _tree
from tests.support.ci import CI_LINUX_ONLY

# Platform-independent source analysis: the Linux CI job covers it.
pytestmark = CI_LINUX_ONLY

_TAB_OVERFLOW_MODULE = _TUI_ROOT / "widgets" / "tab_overflow.py"
_TEXTUAL_TAB_STRIPS = frozenset({"TabbedContent", "Tabs", "ContentTabs"})
_TEXTUAL_TAB_MODULES = frozenset({"textual.widgets", "textual.widgets._tabs", "textual.widgets._tabbed_content"})


def _tab_strip_names(tree: ast.Module) -> set[str]:
    """The bare strip names plus every name they are imported under."""
    return _TEXTUAL_TAB_STRIPS | {
        alias.asname or alias.name
        for node in ast.walk(tree)
        if isinstance(node, ast.ImportFrom) and node.module in _TEXTUAL_TAB_MODULES
        for alias in node.names
        if alias.name in _TEXTUAL_TAB_STRIPS
    }


def _assert_tui_tab_strips_carry_overflow_marks(sources: Mapping[Path, str]) -> None:
    violations: list[str] = []
    for path, source in sources.items():
        if not path.is_relative_to(_TUI_ROOT) or path == _TAB_OVERFLOW_MODULE:
            continue
        tree = _tree(path, source)
        strips = _tab_strip_names(tree)
        for node in ast.walk(tree):
            used = [node.func] if isinstance(node, ast.Call) else node.bases if isinstance(node, ast.ClassDef) else []
            violations.extend(
                f"{path.as_posix()}:{node.lineno}: build OverflowTabbedContent / OverflowTabs from "
                f"chrys.app.tui.widgets.tab_overflow instead of {ast.unparse(strip)}"
                for strip in used
                if _qualified_name(strip).rpartition(".")[2] in strips
            )
    assert not violations, "\n".join(violations)


@pytest.mark.parametrize(
    "source",
    [
        "with TabbedContent():\n    pass\n",
        "yield Tabs(id='row')\n",
        "class Mine(TabbedContent):\n    pass\n",
        "class Mine(Tabs, can_focus=False):\n    pass\n",
        "yield textual.widgets.Tabs()\n",
        "from textual.widgets._tabbed_content import ContentTabs as Raw\nyield Raw()\n",
        "from textual.widgets._tabbed_content import TabbedContent as Raw\nclass Mine(Raw):\n    pass\n",
        "from textual.widgets import Tabs as RawTabs\nyield RawTabs(id='row')\n",
        "from textual.widgets import TabbedContent as Strip\nclass Mine(Strip):\n    pass\n",
    ],
)
def test_tab_strip_guard_rejects_bare_textual_strips(source: str) -> None:
    with pytest.raises(AssertionError, match=r"example\.py:\d+: build OverflowTabbedContent"):
        _assert_tui_tab_strips_carry_overflow_marks({_TUI_ROOT / "widgets" / "example.py": source})


def test_tab_strip_guard_allows_lookups_and_overflow_classes() -> None:
    source = (
        "from textual import on\n"
        "from textual.widgets import Tab, Tabs\n"
        "from chrys.app.tui.widgets.tab_overflow import OverflowTabs\n"
        "class Mine(OverflowTabs):\n"
        "    def check(self, other: Tabs) -> None:\n"
        "        assert isinstance(other, Tabs)\n"
        "        self.query_one(Tabs)\n"
        "        self.query_one('#tabs', Tabs)\n"
        "        OverflowTabs(Tab('x', id='x'))\n"
        "    @on(Tabs.TabActivated)\n"
        "    def moved(self, event: Tabs.TabActivated) -> None:\n"
        "        pass\n"
    )
    _assert_tui_tab_strips_carry_overflow_marks({_TUI_ROOT / "widgets" / "example.py": source})

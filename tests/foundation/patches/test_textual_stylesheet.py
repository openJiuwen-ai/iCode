# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The stylesheet only orders candidate rules, preserving Textual's cascade."""

from __future__ import annotations

from copy import copy

import pytest
import textual
from textual.color import Color
from textual.css.model import RuleSet
from textual.css.stylesheet import Stylesheet
from textual.dom import DOMNode

from chrys.foundation.patches import textual_stylesheet


def test_equal_specificity_follows_source_order_after_reparse() -> None:
    sheet = Stylesheet()
    origin = ("theme.tcss", "")
    sheet.add_source(".first {color: red;} .second {color: blue;}", origin)
    both = DOMNode(classes="first second")
    sheet.apply(both)
    assert both.styles.color == Color.parse("blue")
    sheet.add_source(".second {color: blue;} .first {color: red;}", origin)
    sheet.reparse()
    sheet.apply(both)
    assert both.styles.color == Color.parse("red")
    second = DOMNode(classes="second")
    sheet.apply(second)
    assert second.styles.color == Color.parse("blue")


def test_reordering_the_same_rules_list_changes_the_cascade() -> None:
    sheet = Stylesheet()
    sheet.add_source(".first {color: red;} .second {color: blue;}")
    node = DOMNode(classes="first second")
    sheet.apply(node)
    assert node.styles.color == Color.parse("blue")
    sheet.rules.reverse()
    sheet.apply(node)
    assert node.styles.color == Color.parse("red")


def test_rule_removed_after_selector_lookup_before_first_apply() -> None:
    sheet = Stylesheet()
    sheet.add_source(".hit {color: red;} .hit {color: blue;}")
    assert len(sheet.rules_map[".hit"]) == 2
    sheet.rules.pop()
    node = DOMNode(classes="hit")
    sheet.apply(node)
    assert node.styles.color == Color.parse("red")


def test_equal_replacement_does_not_match_the_old_selector_entry() -> None:
    sheet = Stylesheet()
    sheet.add_source(".hit {color: red;} .hit {color: blue;}")
    original = DOMNode(classes="hit")
    sheet.apply(original)
    assert original.styles.color == Color.parse("blue")
    # Textual hashes rules by identity. The copy has not been indexed.
    sheet.rules[-1] = copy(sheet.rules[-1])
    node = DOMNode(classes="hit")
    sheet.apply(node)
    assert node.styles.color == Color.parse("red")


def test_a_repeated_rule_still_wins_at_its_last_occurrence() -> None:
    sheet = Stylesheet()
    sheet.add_source(".hit {color: red;} .hit {color: blue;}")
    sheet.rules.append(sheet.rules[0])
    node = DOMNode(classes="hit")
    sheet.apply(node)
    assert node.styles.color == Color.parse("red")
    sheet.rules.pop()
    sheet.apply(node)
    assert node.styles.color == Color.parse("blue")


@pytest.mark.parametrize("lookup_first", [False, True])
def test_equal_replacement_that_repeats_a_rule_preserves_its_last_position(lookup_first: bool) -> None:
    sheet = Stylesheet()
    sheet.add_source(".hit {color: red;} .hit {color: blue;}")
    if lookup_first:
        assert len(sheet.rules_map[".hit"]) == 2
    sheet.rules.append(copy(sheet.rules[0]))
    sheet.apply(DOMNode(classes="hit"))
    sheet.rules[-1] = sheet.rules[0]
    node = DOMNode(classes="hit")
    sheet.apply(node)
    assert node.styles.color == Color.parse("red")


def test_another_node_does_not_hash_unrelated_rules(monkeypatch: pytest.MonkeyPatch) -> None:
    sheet = Stylesheet()
    sheet.add_source(".hit {color: red;} .unrelated {color: blue;}")
    sheet.apply(DOMNode(classes="hit"))
    matched, unrelated = sheet.rules
    hashed = []
    original = RuleSet.__hash__

    def record(rule: RuleSet) -> int:
        hashed.append(rule)
        return original(rule)

    monkeypatch.setattr(RuleSet, "__hash__", record)
    sheet.apply(DOMNode(classes="hit"))
    assert any(rule is matched for rule in hashed)
    assert all(rule is not unrelated for rule in hashed)


def test_patch_is_idempotent_and_leaves_other_versions_alone(monkeypatch: pytest.MonkeyPatch) -> None:
    installed = Stylesheet.apply
    textual_stylesheet.apply_runtime_patch()
    assert Stylesheet.apply is installed
    monkeypatch.setattr(textual, "__version__", "0.0.0")
    monkeypatch.setattr(textual_stylesheet, "install_patched_members", lambda *a, **kw: pytest.fail("version drift"))
    textual_stylesheet.apply_runtime_patch()

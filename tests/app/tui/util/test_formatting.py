# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for shared TUI formatting helpers."""

from __future__ import annotations

from itertools import pairwise

import pytest
from rich.cells import cell_len
from rich.text import Text

from chrys.app.tui.util.formatting import (
    _cell_width,
    elapsed_parts,
    elide_end,
    format_byte_size,
    format_compact_count,
    format_elapsed,
    format_token_count,
    format_typed_count,
    iter_cell_graphemes,
    iter_layout_graphemes,
    layout_grapheme_edges,
    take_cells,
    with_count_hint,
)


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (0, "0"),
        (999, "999"),
        (1_000, "1.0k"),
        (12_200, "12.2k"),
        (999_949, "999.9k"),
        (999_950, "1.0m"),
        (1_852_300, "1.9m"),
        (999_949_999, "999.9m"),
        (999_950_000, "1.0b"),
        (1_000_000_000, "1.0b"),
    ],
)
def test_format_token_count_uses_compact_units_without_rounded_overflow(value: int, expected: str) -> None:
    assert format_token_count(value) == expected


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (0, "0 B"),
        (1_023, "1023 B"),
        (1_024, "1.0 KB"),
        (1_048_524, "1023.9 KB"),
        (1_048_525, "1.0 MB"),
        (1_048_575, "1.0 MB"),
        (1_048_576, "1.0 MB"),
        (1_073_689_395, "1023.9 MB"),
        (1_073_689_396, "1.0 GB"),
        (1_073_741_823, "1.0 GB"),
        (1_073_741_824, "1.0 GB"),
    ],
)
def test_format_byte_size_switches_unit_before_rounding_reads_1024(value: int, expected: str) -> None:
    assert format_byte_size(value) == expected


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (500, "500"),
        (1_000, "1k"),
        (12_200, "12.2k"),
        (200_000, "200k"),
        (999_949, "999.9k"),
        (999_950, "1.0m"),
        (1_000_000, "1m"),
        (1_500_000, "1.5m"),
    ],
)
def test_format_compact_count_switches_unit_before_rounding_reads_1000(value: int, expected: str) -> None:
    assert format_compact_count(value) == expected


@pytest.mark.parametrize(
    ("value", "expected"),
    [(0, "0"), (999, "999"), (1_000, "1K"), (1_001, "~1K"), (1_010, "1.01K"), (1_100, "1.1K")],
)
def test_format_typed_count_starts_compacting_at_one_thousand(value: int, expected: str) -> None:
    assert format_typed_count(value) == expected


@pytest.mark.parametrize(
    ("value", "expected"),
    [(1_280_000, "1.28M"), (128_040, "128.04K"), (12_340_000_000, "12.34B"), (12_345, "~12.35K")],
)
def test_format_typed_count_keeps_up_to_two_decimals(value: int, expected: str) -> None:
    assert format_typed_count(value) == expected


@pytest.mark.parametrize(
    ("value", "expected"),
    [(128_000, "128K"), (1_000_000, "1M"), (5_000_000_000, "5B"), (1_200_000, "1.2M"), (12_200, "12.2K")],
)
def test_format_typed_count_drops_trailing_zeros(value: int, expected: str) -> None:
    assert format_typed_count(value) == expected


@pytest.mark.parametrize(
    ("value", "expected"),
    [(128_041, "~128.04K"), (1_200_001, "~1.2M"), (3_500_008, "~3.5M"), (128_001, "~128K")],
)
def test_format_typed_count_marks_a_rounded_value(value: int, expected: str) -> None:
    assert format_typed_count(value) == expected


@pytest.mark.parametrize(
    ("value", "expected"),
    [(1_005, "~1.01K"), (1_284_999, "~1.28M"), (1_285_000, "~1.29M")],
)
def test_format_typed_count_rounds_half_up(value: int, expected: str) -> None:
    assert format_typed_count(value) == expected


@pytest.mark.parametrize(
    ("value", "expected"),
    [(999_994, "~999.99K"), (999_995, "~1M"), (999_994_999, "~999.99M"), (999_995_000, "~1B")],
)
def test_format_typed_count_rounding_to_a_thousand_moves_to_the_next_unit(value: int, expected: str) -> None:
    assert format_typed_count(value) == expected


@pytest.mark.parametrize(("raw", "hint"), [("350000", " · 350K"), (" 1280000 ", " · 1.28M"), ("3500008", " · ~3.5M")])
def test_with_count_hint_appends_a_dim_compact_value(raw: str, hint: str) -> None:
    label = Text("Max", style="red")

    hinted = with_count_hint(label, raw)

    assert hinted.plain == f"Max{hint}"
    assert [(span.start, span.end, span.style) for span in hinted.spans] == [(3, 3 + len(hint), "dim")]
    assert hinted.style == "red"
    assert label.plain == "Max"


@pytest.mark.parametrize("raw", ["999", "", "12k", "-5000", "1e6"])
def test_with_count_hint_returns_the_label_unchanged_below_one_thousand_or_for_non_integers(raw: str) -> None:
    label = Text("Max", style="red")

    assert with_count_hint(label, raw) is label
    assert label.plain == "Max"
    assert label.spans == []


@pytest.mark.parametrize(
    ("seconds", "parts", "compact"),
    [
        (-1.0, ((0, "ms"),), "0ms"),
        (0.0, ((0, "ms"),), "0ms"),
        (0.412, ((412, "ms"),), "412ms"),
        (0.9999, ((999, "ms"),), "999ms"),
        (1.0, ((1, "s"),), "1s"),
        (59.9, ((59, "s"),), "59s"),
        (65.0, ((1, "m"), (5, "s")), "1m 05s"),
    ],
)
def test_elapsed_parts_spans_milliseconds_through_days(
    seconds: float, parts: tuple[tuple[int, str], ...], compact: str
) -> None:
    assert elapsed_parts(seconds) == parts
    assert format_elapsed(seconds) == compact


@pytest.mark.parametrize(
    ("text", "end"),
    [
        ("abcdef", "abc…"),
        ("中文天地", "中…"),
        ("ab🇨🇳cd", "ab…"),
        ("ab☀️cd", "ab…"),
        ("ab😀cd", "ab…"),
        ("ab🫠cd", "ab…"),
        ("ab👨\u200d👩\u200d👧cd", "ab…"),
        ("ab\u00adcdef", "ab\u00ad…"),
        ("abe\u0301cd", "abe\u0301…"),
    ],
)
def test_elide_end_keeps_whole_graphemes_within_the_cell_budget(text, end):
    assert elide_end(text, 4) == end
    for width in range(8):
        assert cell_len(elide_end(text, width)) <= width


CELL_BUDGET_CORPUS = [
    # A leading ZWJ run: ``split_graphemes`` charges the whole cluster zero cells
    # though it renders as the two cells of 中.
    "\u200d\u200d中" + "a" * 30,
    # A leading run of zero-width spaces, which renders nothing at all.
    "\u200b" * 4 + "中" + "a" * 30,
    # An interior joiner run before a CJK glyph: no emoji anywhere to join.
    "a" + "\u200d" * 3 + "中" + "a" * 30,
    # 12 hearts whose VS16 follows a combining mark: ``_cell_width`` calls each one
    # cell where Rich and the terminal spend two, so a charge taken from that
    # measure alone lets a 24-cell budget print 36.
    "\u2764\u0301\ufe0f" * 12 + "x" * 30,
    # 13 flags with VS16: 26 cells, and Rich splits each pair across two spans.
    "\U0001f1e8\U0001f1f3\ufe0f" * 13,
    # Flags between plain letters, so the run does not start the string.
    "a\U0001f1e8\U0001f1f3b" * 8,
    # A ZWJ between a letter and a wide glyph: ``cell_len`` measures the whole
    # string at 10 cells where it renders at 30, so a guard taken from that
    # measure alone returns 30 cells for a 12-cell budget.
    "a\u200d中" * 10,
    # The same shape between two flags: 18 cells by ``cell_len``, 24 by the terminal.
    "\U0001f1e8\U0001f1f3\u200d\U0001f1e8\U0001f1f3" * 6,
    # A narrow emoji base carrying a skin tone: ``cell_len`` charges the base one cell
    # though the presentation the modifier gives it spends two.
    # These entries do not catch that bug on their own: the wrong measure is an extra
    # cell, which only under-spends a budget, so ``never_overruns`` stays green under
    # it.  The explicit ``_cell_width(...) == 2`` cases are what bite.
    "\U0001f3cc\U0001f3fd\u200d\u2640\ufe0f" * 4,
    "\u26f9\U0001f3fd\u200d\u2640\ufe0f" * 4,
    # Its wide-base counterpart, where a third cell would be the error.
    "\U0001f469\U0001f3fd\u200d\U0001f4bb" * 4,
]
"""Text where Rich's own cluster width is smaller than what the terminal spends."""

TAKE_CELLS_CORPUS = [
    *CELL_BUDGET_CORPUS,
    # Three Chillu N followed by letters: Rich merges the run *and* the first ``x``
    # into one cluster of one cell where ``_cell_width`` spends four.  The other
    # direction, which only ever leaves ``take_cells`` under its budget.  Kept out
    # of the ``elide_end`` cases: its guard returns the text whole when *Rich's*
    # measure fits, and truncating a Malayalam cluster Rich counts as one cell
    # would cut text that renders inside the cell.
    "\u0d28\u0d4d\u200d" * 3 + "x" * 20,
]
"""Text for the ``take_cells`` budget, including a cluster Rich over-measures."""


def _fits(text: str, width: int) -> bool:
    """Whether *text* stays inside *width* on both width measures."""
    return max(cell_len(text), _cell_width(text)) <= width


@pytest.mark.parametrize("text", TAKE_CELLS_CORPUS)
@pytest.mark.parametrize("width", range(1, 31))
@pytest.mark.parametrize("tail", [False, True], ids=["head", "tail"])
def test_take_cells_never_overruns_its_budget(text: str, width: int, tail: bool) -> None:
    """A cluster costs what it renders, not what ``split_graphemes`` says it costs.

    Rich reports a leading ZWJ run as zero cells, so charging a cluster its span
    width let a 1-cell budget return three cells.  Both measures are checked
    because they disagree in both directions, and the caller prints the string the
    terminal measures, not the one Rich budgets for.
    """
    taken = take_cells(text, width, tail=tail)

    assert _fits(taken, width), f"{taken!r} takes {max(cell_len(taken), _cell_width(taken))} of {width} cells"


@pytest.mark.parametrize("text", CELL_BUDGET_CORPUS)
@pytest.mark.parametrize("width", range(1, 31))
def test_elide_end_never_overruns_its_budget(text: str, width: int) -> None:
    """``elide_end`` inherits the same budget rule, through ``take_cells``."""
    elided = elide_end(text, width)

    assert _fits(elided, width), f"{elided!r} takes {max(cell_len(elided), _cell_width(elided))} of {width} cells"


def test_a_leading_zwj_run_is_charged_the_cells_it_renders() -> None:
    """The reported symptom: a 1-cell budget must not return the two-cell cluster."""
    text = "\u200d\u200d中" + "a" * 30

    assert take_cells(text, 1) == "", "a 1-cell budget kept a cluster that renders as two cells"
    assert _cell_width(take_cells(text, 2)) == 2, "a 2-cell budget no longer keeps the cluster whole"
    elided = elide_end(text, 24)
    assert _cell_width(elided) == 24, f"{elided!r} spends {_cell_width(elided)} of its 24 cells"
    assert cell_len(elided) <= 24, f"{elided!r} renders at {cell_len(elided)} cells"


LAYOUT_MEASURE_TEXT = "\u0d28\u0d4d\u200d x"
"""A Chillu N, then a space and a letter: one cell wider by the budget's measure than by the layout's."""

FLAG_WITH_SELECTOR = "\U0001f1e8\U0001f1f3\ufe0f"
"""A flag whose second indicator carries a VS16: rich splits it into one code point and two."""

LAYOUT_SPLIT_TEXT = "\U0001f1e8\U0001f1f3\u200d\U0001f1ef\U0001f1f5x"
"""Two flags joined by a ZWJ, then a letter: clusters add up to five cells, the layout takes four."""


def test_layout_graphemes_charge_what_the_layout_charged() -> None:
    """Scroll coordinates use the width the label was placed with, not the conservative one.

    ``_cell_width`` spends the space after the Chillu N's joiner, because a
    terminal does; ``rich`` skips it, so the label is laid out two cells wide.
    Charging three would put a page edge past the end of the label.
    """
    assert sum(cells for _, cells in iter_layout_graphemes(LAYOUT_MEASURE_TEXT)) == 2
    assert _cell_width(LAYOUT_MEASURE_TEXT) == 3, "the budget measure stopped being the wider one"


def test_layout_graphemes_keep_a_flag_whole() -> None:
    """Boundaries come from the same split the cuts use, so a page edge cannot split a flag."""
    clusters = [cluster for cluster, _ in iter_layout_graphemes("\U0001f1e8\U0001f1f3" * 3)]

    assert clusters == ["\U0001f1e8\U0001f1f3"] * 3, f"the flags came out as {clusters!r}"
    assert sum(cells for _, cells in iter_layout_graphemes("\U0001f1e8\U0001f1f3" * 3)) == 6


def test_layout_edges_measure_each_prefix_as_the_layout_measured_it() -> None:
    """Adding up cluster widths drifts a cell; the layout width is the whole string's.

    ``rich`` skips the code point behind a ZWJ in the string it measures, so the two
    flags joined by a joiner add up to five cells while the label takes four.  Every
    edge is therefore the width of the prefix up to it, and the last one is the
    width of the whole label -- the number the page arithmetic compares against.
    """
    edges = layout_grapheme_edges(LAYOUT_SPLIT_TEXT)

    assert Text(LAYOUT_SPLIT_TEXT).cell_len == 4
    assert edges[-1][1] == Text(LAYOUT_SPLIT_TEXT).cell_len, "the last edge is not the label's own end"
    assert edges[0][0] == 0
    assert all(left <= right for left, right in edges), f"an edge runs backwards: {edges}"
    assert all(earlier[1] <= later[0] for earlier, later in pairwise(edges)), edges
    assert all(right <= Text(LAYOUT_SPLIT_TEXT).cell_len for _left, right in edges), edges
    assert sum(cells for _, cells in iter_layout_graphemes(LAYOUT_SPLIT_TEXT)) == 4


def test_a_flag_whose_second_half_carries_a_selector_is_kept_whole() -> None:
    """``🇨🇳\\ufe0f`` is one flag; rich reports its halves as one code point and two."""
    clusters = list(iter_cell_graphemes(FLAG_WITH_SELECTOR))

    assert [cluster for cluster, _ in clusters] == [FLAG_WITH_SELECTOR], clusters
    assert clusters[0][1] == 2, "the flag is two cells"
    assert elide_end(FLAG_WITH_SELECTOR * 9, 16) == FLAG_WITH_SELECTOR * 7 + "…"


@pytest.mark.parametrize("text", [FLAG_WITH_SELECTOR, "\U0001f1e8", "\U0001f1e8\ufe0f"])
def test_a_half_flag_is_a_cluster_of_its_own(text: str) -> None:
    """A lone indicator, with or without a selector, has no partner to merge with."""
    clusters = list(iter_cell_graphemes(text))

    assert [cluster for cluster, _ in clusters] == [text], clusters


def test_a_tail_budget_never_opens_on_half_a_flag() -> None:
    """Taking from the end keeps the flag pairs whole, whichever end the cut lands on."""
    text = ("a" + FLAG_WITH_SELECTOR) * 8

    assert [cluster for cluster, _ in iter_cell_graphemes(text)] == ["a", FLAG_WITH_SELECTOR] * 8
    assert take_cells(text, 11) == "a" + (FLAG_WITH_SELECTOR + "a") * 3
    assert take_cells(text, 11, tail=True) == (FLAG_WITH_SELECTOR + "a") * 3 + FLAG_WITH_SELECTOR
    assert take_cells(FLAG_WITH_SELECTOR * 5, 5, tail=True) == FLAG_WITH_SELECTOR * 2

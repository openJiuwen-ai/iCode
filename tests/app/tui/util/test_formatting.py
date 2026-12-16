# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for shared TUI formatting helpers."""

from __future__ import annotations

import time
from itertools import pairwise

import pytest
from rich.cells import cell_len
from rich.text import Text

from chrys.app.tui.util.formatting import (
    _cell_width,
    _display_clusters,
    elapsed_parts,
    elide_end,
    elide_middle,
    format_byte_size,
    format_compact_count,
    format_elapsed,
    format_token_count,
    format_typed_count,
    iter_cell_graphemes,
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
    assert layout_grapheme_edges(LAYOUT_MEASURE_TEXT)[-1][1] == 2
    assert _cell_width(LAYOUT_MEASURE_TEXT) == 3, "the budget measure stopped being the wider one"


def test_layout_graphemes_keep_a_flag_whole() -> None:
    """Boundaries come from the same split the cuts use, so a page edge cannot split a flag."""
    edges = layout_grapheme_edges("\U0001f1e8\U0001f1f3" * 3)

    assert edges == [(0, 2), (2, 4), (4, 6)], f"the flags came out as {edges!r}"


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
    assert sum(right - left for left, right in edges) == 4, f"the edges do not span the label: {edges}"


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


ELIDE_MIDDLE_FLOOR_CASES = [
    ("中文天地玄黄", 5, "中…黄"),
    ("中文天地玄黄", 11, "中文…玄黄"),
]
"""A middle cut that spends far less than its budget is as wrong as one that overruns it.

Every other budget assertion in this file is an upper bound, and a width that
silently collapses to zero -- a cache keyed on the wrong thing, a predicate that
stopped answering -- only ever *under*-spends, so all of them stay green while
``elide_middle`` hands back a bare ellipsis.  These two pin the cells a cut is
expected to keep on each side of the ellipsis.
"""

ELIDE_MIDDLE_FLOOR_CORPUS = [
    "中文天地玄黄",
    "会话工作区与目录",
    "👩\u200d👩 会话",
    "\u0915\u094d\u0937\u0915\u094d\u0937",
    "🇨🇳🇯🇵🇰🇷",
    "e\u0301" * 6,
    "a" * 20,
    "👩\u200d👩",
    "👨\u200d👩\u200d👧",
    "🇨🇳" * 3,
    "a\u200d中",
    "\u200d\u200d中",
    "🏌🏽\u200d♀️",
    "\u0d28\u0d4d\u200d" * 2 + "x",
    "\u0915\u094d\u0937" * 3,
]
"""Text a middle cut is measured against, one shape per way a cluster can be miscounted."""


@pytest.mark.parametrize(("text", "width", "expected"), ELIDE_MIDDLE_FLOOR_CASES)
def test_elide_middle_keeps_cells_on_both_sides_of_the_ellipsis(text: str, width: int, expected: str) -> None:
    """The cut spends the budget it was given instead of throwing the text away."""
    elided = elide_middle(text, width)

    assert elided == expected, f"{text!r} at {width} cells came out as {elided!r}"
    # Within one two-cell glyph of the budget: an odd budget leaves a cell that no
    # whole CJK glyph can use, so the cut may spend one cell less than it was given.
    spent = _cell_width(elided)
    assert width - 2 <= spent <= width, f"{elided!r} spends {spent} of {width} cells"


@pytest.mark.parametrize("text", ELIDE_MIDDLE_FLOOR_CORPUS)
def test_elide_middle_never_spends_far_less_than_it_was_given(text: str) -> None:
    """A cut of a string wider than its budget still keeps all but a few cells.

    Four cells of slack covers what a single cluster that does not fit its share
    can cost, and nothing else: a width measure that answers zero would blow
    straight through it.  A budget that already fits the whole string must return
    it untouched, so the floor is a real floor and not a second cap.
    """
    whole = _cell_width(text)

    for width in range(1, whole + 2):
        elided = elide_middle(text, width)
        assert _cell_width(elided) >= min(whole, width) - 4, (
            f"{text!r} at {width} cells came out as {elided!r}, {_cell_width(elided)} cells"
        )
        if _fits(text, width) and Text(text).cell_len <= width:
            assert elided == text, f"{text!r} fits {width} cells but was cut to {elided!r}"


JOINED_EMOJI_CASES = [
    ("👩\u200d👩", 2),
    ("👨\u200d👩\u200d👧", 2),
]
"""Sequences a joiner holds together: one glyph, two cells, however many people are in it."""


@pytest.mark.parametrize(("text", "width"), JOINED_EMOJI_CASES)
def test_a_joined_emoji_sequence_is_one_glyph_of_two_cells(text: str, width: int) -> None:
    """The joiner joins: the glyph after it spends no cell of its own.

    ``rich`` measures these right, so the budget measure has to agree with it --
    a joiner-aware walk that stops recognising the glyph behind a joiner charges
    the sequence two cells per person and cuts a name that fits.
    """
    assert _cell_width(text) == width, f"{text!r} is {_cell_width(text)} cells, not {width}"
    assert cell_len(text) == width, "the layout stopped agreeing with the budget measure"
    assert _display_clusters(text) == [(0, len(text), width)], _display_clusters(text)


def test_a_joined_emoji_sequence_is_cut_whole() -> None:
    """A sequence is one cluster, so it is kept whole or dropped whole, never halved."""
    text = "👩\u200d👩x"

    assert _cell_width(text) == 3
    assert elide_middle(text, 3) == text, "a three-cell budget no longer fits a two-cell sequence plus a letter"
    assert elide_middle(text, 2) == "…", "the sequence was split to make room"


CONJUNCT = "\u0915\u094d\u0937"
"""A Devanagari conjunct: KA, VIRAMA, SSA.  UAX #29 GB9c keeps it one grapheme."""


def test_a_conjunct_is_one_cluster_of_two_cells() -> None:
    """``split_graphemes`` leaves the consonant after a virama loose; the cut must not.

    Cutting between the virama and the consonant it links to would print half a
    conjunct, so the cluster boundary is the one GB9c draws, not the one ``rich``
    draws, and its width is the whole conjunct's.
    """
    assert _display_clusters(CONJUNCT) == [(0, 3, 2)], _display_clusters(CONJUNCT)
    assert _cell_width(CONJUNCT) == 2


def test_a_conjunct_is_elided_whole() -> None:
    """A budget that holds one conjunct keeps one conjunct, not a fragment of one."""
    text = CONJUNCT * 3

    assert _display_clusters(text) == [(0, 3, 2), (3, 6, 2), (6, 9, 2)], _display_clusters(text)
    assert elide_middle(text, 4) == CONJUNCT + "…"
    assert elide_middle(text, 5) == CONJUNCT + "…" + CONJUNCT


CLUSTER_SUM_CORPUS = [
    "中文天地玄黄",
    "会话工作区与目录",
    "👩\u200d👩 会话",
    "\u0915\u094d\u0937\u0915\u094d\u0937",
    "🇨🇳🇯🇵🇰🇷",
    "e\u0301" * 6,
    "a" * 20,
    "👩\u200d👩",
    "👨\u200d👩\u200d👧",
    "🇨🇳" * 3,
    "a\u200d中",
    "\u200d\u200d中",
    "🏌🏽\u200d♀️",
    "\u0d28\u0d4d\u200d" * 2 + "x",
    "\u0915\u094d\u0937" * 3,
]
"""Text whose clusters are expected to tile it exactly, one cell charge each."""


@pytest.mark.parametrize("text", CLUSTER_SUM_CORPUS)
def test_cluster_widths_are_positive_and_add_up_to_the_whole(text: str) -> None:
    """The clusters tile the string and their charges sum to the string's own width.

    A cluster width of zero is the shape a broken width cache takes: it still
    tiles, it still totals, but every budget arithmetic that walks the clusters
    then thinks the text is free.  Summing to :func:`_cell_width` is what rules
    that out -- the per-cluster charges and the whole-string measure are computed
    by different paths, so they can only agree if both were measured.
    """
    clusters = _display_clusters(text)

    assert clusters, f"{text!r} split into no clusters at all"
    assert all(width > 0 for _start, _end, width in clusters), clusters
    assert clusters[0][0] == 0, f"{text!r} does not start at its first cluster: {clusters}"
    assert clusters[-1][1] == len(text), f"{text!r} does not end at its last cluster: {clusters}"
    assert all(earlier[1] == later[0] for earlier, later in pairwise(clusters)), f"the clusters leave a gap: {clusters}"
    assert sum(width for _start, _end, width in clusters) == _cell_width(text), clusters


FLAG_SEPARATORS = ["\u200b", "\u200c", "\u200d"]
"""Zero-width formats the renderer glues onto the character in front of them."""


@pytest.mark.parametrize("separator", FLAG_SEPARATORS)
def test_a_separator_between_flags_is_not_a_flag_half(separator: str) -> None:
    """A lone indicator, a separator and a whole flag stay three clusters.

    The separator used to glue onto the indicator, so the two halves on either
    side of it paired up as one cluster and the whole flag that followed was left
    to be cut down to a single lettered box.
    """
    text = f"🇨{separator}🇯🇵"

    assert [cluster for cluster, _cells in iter_cell_graphemes(text)] == ["🇨", separator, "🇯🇵"]
    assert take_cells(text, 2, tail=True).replace(separator, "") == "🇯🇵"


def test_a_joiner_between_two_flags_keeps_both_whole() -> None:
    """``🇨🇳\\u200d🇯🇵`` is two flags with a joiner between them, not halves paired across it.

    Pairing at the span level read the second half of the first flag and the first
    half of the second as one flag, so neither flag survived the split.
    """
    text = "🇨🇳\u200d🇯🇵"

    assert [cluster for cluster, _cells in iter_cell_graphemes(text)] == ["🇨🇳", "\u200d", "🇯🇵"]


def test_an_ascii_label_is_one_cell_per_character() -> None:
    """The printable-ASCII fast path is the ordinary case for a node name."""
    text = "build-output"

    assert layout_grapheme_edges(text) == [(index, index + 1) for index in range(len(text))]


@pytest.mark.parametrize(
    "text",
    ["🇨🇳\u200d🇯🇵工作", "👩\u200d🏌🏽x☀\ufe0f", "a\u200d中" * 3, "🇨🇳\ufe0f🇯🇵", "\u0915\u094d\u0937" * 2],
)
def test_each_edge_ends_on_the_width_rich_gives_that_prefix(text: str) -> None:
    """The one-pass snapshot has to agree with measuring each prefix on its own.

    ``rich`` carries one character of state -- a ZWJ swallows the character behind
    it, a VS16 may widen the character it follows -- so the pass has to reproduce
    that state, not just add up the clusters.
    """
    clusters = _display_clusters(text)
    edges = layout_grapheme_edges(text)

    assert len(edges) == len(clusters)
    assert [edge[1] for edge in edges] == [Text(text[:end]).cell_len for _start, end, _width in clusters]


def test_a_long_label_is_measured_in_one_pass() -> None:
    """A workflow node name has no length limit, and a click must not take seconds.

    Every prefix used to be handed to ``rich`` on its own, which is quadratic in
    the label length: ten thousand CJK characters took tens of seconds.  A wall
    clock bound is crude, but the linear pass leaves three orders of magnitude of
    headroom, so only a return to per-prefix measuring can breach it.

    The label is three thousand characters rather than ten thousand on purpose:
    the quadratic version then overruns the bound in seconds and fails on the
    assertion, instead of running into the suite's timeout and reporting a hang.
    """
    text = "构建输出目录" * 500

    started = time.perf_counter()
    edges = layout_grapheme_edges(text)
    elapsed = time.perf_counter() - started

    assert edges[-1][1] == Text(text).cell_len
    assert elapsed < 2.0, f"a {len(text)}-character label took {elapsed:.1f}s"

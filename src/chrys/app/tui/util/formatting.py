# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared formatting helpers for TUI display text."""

from __future__ import annotations

import unicodedata
from functools import lru_cache
from typing import TYPE_CHECKING

from rich.cells import cell_len, get_character_cell_size, load_cell_table, split_graphemes
from rich.text import Text

if TYPE_CHECKING:
    from collections.abc import Iterator

    from chrys.service.state.store import SessionMeta


_SESSION_ID_PREVIEW_LEN = 8
"""Characters to show when a session has no title."""


def fallback_title(session_id: str) -> str:
    """The preview an unsaved or untitled session lists under."""
    return f"{session_id[:_SESSION_ID_PREVIEW_LEN]}.."


def title_display(meta: SessionMeta) -> str:
    """User-facing title, falling back to the same session-id preview F1 shows."""
    return meta.display_title or fallback_title(meta.session_id)


def format_token_count(n: int) -> str:
    """Format a token count with compact human-friendly units."""
    if n >= 999_950_000:
        return f"{n / 1_000_000_000:.1f}b"
    if n >= 999_950:
        return f"{n / 1_000_000:.1f}m"
    if n >= 1_000:
        return f"{n / 1_000:.1f}k"
    return str(n)


def format_typed_count(n: int) -> str:
    """Shorten a count a person typed, so they can check its digits at a glance.

    As is below 1000, else K/M/B with up to two decimals and trailing zeros
    dropped (``128_000`` → ``128K``, ``1_280_000`` → ``1.28M``). A value the two
    decimals do not hold exactly is marked ``~`` (``3_500_008`` → ``~3.5M``).
    Rounding is half-up on integers, and a value that rounds to 1000 of a unit
    moves to the next one (``999_995`` → ``~1M``, never ``~1000K``).
    """
    if n < 1_000:
        return str(n)
    scale, unit = 1_000, "K"
    for next_scale, next_unit in ((1_000_000, "M"), (1_000_000_000, "B")):
        if (n * 100 + scale // 2) // scale < 100_000:
            break
        scale, unit = next_scale, next_unit
    whole, hundredths = divmod((n * 100 + scale // 2) // scale, 100)
    fraction = f"{hundredths:02d}".rstrip("0")
    approximate = "~" if n * 100 % scale else ""
    return f"{approximate}{whole}.{fraction}{unit}" if fraction else f"{approximate}{whole}{unit}"


def with_count_hint(label: Text, raw: str) -> Text:
    """Return *label* followed by a dim ``· 128K`` hint when *raw* is an integer ≥ 1000.

    The hint is ``format_typed_count``'s form, so a rounded value shows as ``· ~3.5M``.
    """
    try:
        value = int(raw.strip())
    except ValueError:
        return label
    if value < 1_000:
        return label
    hinted = label.copy()
    hinted.append(f" · {format_typed_count(value)}", style="dim")
    return hinted


def format_compact_count(n: int) -> str:
    """Format a count as k or m, dropping a trailing ``.0`` (``200k``, ``1.0m``).

    The unit is chosen after rounding, so a count never reads ``1000.0k``
    (``999_950`` → ``1.0m``). ``format_token_count`` always keeps one decimal;
    this is the form the context-size labels show.
    """
    if n < 1_000:
        return str(n)
    if n >= 999_950:
        count, unit = n / 1_000_000, "m"
    else:
        count, unit = n / 1_000, "k"
    text = f"{count:.0f}" if count == int(count) else f"{count:.1f}"
    return f"{text}{unit}"


def format_byte_size(size_bytes: int) -> str:
    """Format bytes as a human-readable string (e.g. '1.2 MB').

    A unit is used only while its rounded value fits inside it, so a size never
    reads ``1024.0 KB`` (1,048,575 bytes is ``1.0 MB``).
    """
    if size_bytes < 1024:
        return f"{size_bytes} B"
    kib = size_bytes / 1024
    if round(kib, 1) < 1024:
        return f"{kib:.1f} KB"
    mib = kib / 1024
    if round(mib, 1) < 1024:
        return f"{mib:.1f} MB"
    gib = mib / 1024
    return f"{gib:.1f} GB"


def elapsed_parts(seconds: float) -> tuple[tuple[int, str], ...]:
    """Decompose elapsed seconds into at most two adjacent units, milliseconds through days.

    A duration under one second is milliseconds alone, truncated as the larger units are.
    """
    total = max(0, int(seconds))
    if total == 0:
        return ((max(0, int(seconds * 1000)), "ms"),)
    for scale, unit, remainder_scale, remainder_unit in (
        (86400, "d", 3600, "h"),
        (3600, "h", 60, "m"),
        (60, "m", 1, "s"),
    ):
        if total >= scale:
            whole, remainder = divmod(total, scale)
            part = remainder // remainder_scale
            return ((whole, unit), (part, remainder_unit)) if part else ((whole, unit),)
    return ((total, "s"),)


def format_elapsed(seconds: float) -> str:
    """Format elapsed seconds using at most two compact units, milliseconds under a second."""
    return " ".join(
        f"{value:02d}{unit}" if index else f"{value}{unit}"
        for index, (value, unit) in enumerate(elapsed_parts(seconds))
    )


def iter_cell_graphemes(value: str) -> Iterator[tuple[str, int]]:
    """Cut *value* where :func:`_display_clusters` cuts it, with each cluster's width.

    One cluster algorithm serves the whole module.  This once re-derived clusters
    from ``split_graphemes`` and merged the two halves of a flag on its own, which
    drifted from :func:`_display_clusters` in precisely the cases the merge got
    wrong: ``split_graphemes`` glues a zero-width format onto the character before
    it, so ``🇨\\u200b🇯🇵`` read as "half flag, half flag" and a budget spent on
    the merged pair cut the whole flag ``🇯🇵`` down to a lone ``🇵``.  Pairing at
    the code-point level keeps a separator a separator and a flag a flag.

    A cluster is charged the larger of the two width measures, never ``rich``'s
    alone: that one calls a leading ZWJ run zero cells, so a 1-cell budget returned
    three.  A charge below either measure overruns the budget the caller prints
    against, so the larger of the two is the only safe one.
    """
    for start, end, cells in _display_clusters(value):
        cluster = value[start:end]
        yield cluster, max(cells, cell_len(cluster))


def take_cells(value: str, width: int, *, tail: bool = False) -> str:
    """Take whole renderer graphemes within a cell budget, from either end."""
    if value.isascii() and value.isprintable():
        # One cell per character: slice without splitting into graphemes.
        width = max(width, 0)
        return value[max(len(value) - width, 0) :] if tail else value[:width]
    graphemes = list(iter_cell_graphemes(value))
    selected = []
    used = 0
    for cluster, cells in reversed(graphemes) if tail else graphemes:
        if used + cells > width:
            break
        selected.append(cluster)
        used += cells
    return "".join(reversed(selected) if tail else selected)


def elide_end(text: str, max_width: int) -> str:
    """Cap *text* at *max_width* terminal cells, eliding the END.

    The head survives: for names that differ by their start, a short column
    keeps the distinguishing prefix readable.  Widths are measured in cells
    so CJK names don't overflow the cap.

    The early exit asks the larger of the two measures, never Rich's
    :func:`rich.cells.cell_len` alone: that one skips the code point after
    every ZWJ, so a string joined by joiners reads short (``"a\\u200d中" * 10``
    is 10 cells to it and 30 to a terminal) and would be returned whole at a
    12-cell budget.  Charging the larger can only under-spend the budget, so it
    is the safe measure to return early on.
    """
    if max(cell_len(text), _cell_width(text)) <= max_width:
        return text
    if max_width <= 0:
        # Not even the ellipsis fits.
        return ""
    budget = max_width - 1  # the ellipsis cell
    return f"{take_cells(text, budget)}…"


_REGIONAL_INDICATOR_LOW = 0x1F1E6
_REGIONAL_INDICATOR_HIGH = 0x1F1FF
"""The two code points of a regional indicator, the halves of a flag emoji."""

_ZERO_WIDTH_FORMAT_CHARS = "\u200c\u200d\u200b\ufeff\u2060"
"""Format controls that render nothing and only dangle at an elision cut.

``split_graphemes`` glues these onto the preceding character (ZWJ, ZWNJ and
ZWSP are Extend in UAX #29; the BOM and word joiner are zero-width formats),
so a cluster can end with one even though it spends no cell.  Left next to the
ellipsis they join nothing, so they are stripped from the cut edge.
"""


def _is_regional_indicator(char: str) -> bool:
    """Return whether *char* is a regional indicator symbol (half a flag)."""
    return _REGIONAL_INDICATOR_LOW <= ord(char) <= _REGIONAL_INDICATOR_HIGH


def _trailing_virama(text: str, start: int, end: int) -> str | None:
    """The virama at the end of ``text[start:end]``, past any trailing Extends.

    ``split_graphemes`` glues a nukta (combining class 7) onto a cluster that
    already carries a virama, so the virama is not always the final code point.
    UAX #29 GB9c continues a conjunct through ``Linker Extend*`` to the next
    consonant, and those Extends must not hide the linker.
    """
    for index in range(end - 1, start - 1, -1):
        character = text[index]
        combining = _combining_class(character)
        if combining == 9:
            return character
        if combining == 0:
            break
    return None


def _ends_with_virama(text: str, start: int, end: int) -> bool:
    """Whether ``text[start:end]`` ends with a virama, possibly followed by Extends."""
    return _trailing_virama(text, start, end) is not None


def _same_indic_script(virama_char: str, letter_char: str) -> bool:
    """Whether *letter_char* is a letter of the script that owns *virama_char*.

    Unicode names start with the script for both a virama (``DEVANAGARI SIGN
    VIRAMA``) and its consonants (``DEVANAGARI LETTER SSA``). Comparing that
    first word keeps a Latin ``A`` beside a Devanagari virama out of the
    conjunct without a hard-coded table of Indic code-point blocks.
    """
    virama_name = unicodedata.name(virama_char, "")
    if not virama_name:
        return False
    script = virama_name.split(" ", 1)[0]
    return unicodedata.name(letter_char, "").startswith(f"{script} ")


def _starts_with_letter(text: str, start: int, end: int) -> bool:
    """Whether ``text[start:end]`` begins with a letter."""
    return end > start and _character_category(text[start]).startswith("L")


_NARROW_TO_WIDE = load_cell_table().narrow_to_wide
"""Characters ``rich`` renders one cell wider once a VS16 gives them emoji presentation."""

_SKIN_TONE_MODIFIERS = frozenset(chr(code_point) for code_point in range(0x1F3FB, 0x1F400))
"""Skin tone modifiers: a narrow emoji base carrying one renders two cells, as with VS16."""


@lru_cache(maxsize=4096)
def _character_category(character: str) -> str:
    """The Unicode general category of one character.

    ``unicodedata.category`` is a table lookup, and the width walk asks it for the
    same few hundred characters on every string.  Keyed by the character alone, so
    the answer cannot depend on anything but that character.
    """
    return unicodedata.category(character)


@lru_cache(maxsize=4096)
def _combining_class(character: str) -> int:
    """The canonical combining class of one character, remembered for the same reason."""
    return unicodedata.combining(character)


@lru_cache(maxsize=4096)
def _is_emoji_part(character: str) -> bool:
    """Whether *character* is a wide emoji glyph a ZWJ can join to the previous one."""
    return get_character_cell_size(character) == 2 and _character_category(character) == "So"


@lru_cache(maxsize=4096)
def _is_emoji_base(character: str) -> bool:
    """Whether a joiner after *character* joins the next glyph to it.

    A wide emoji is such a base.  So is a narrow one: ``🏌`` is one cell to
    ``rich`` yet carries an emoji presentation, and ``🏌‍♀️`` is one glyph a
    terminal spends two cells on.  A joiner after it therefore joins the next
    glyph just as it would after ``👩``, and :func:`_cell_width` charges the
    pair the two cells the sequence renders.

    Only the character decides, so it is remembered: :func:`_cell_width` walks
    every code point of the text and asks this for each one.
    """
    return _is_emoji_part(character) or (character in _NARROW_TO_WIDE and _character_category(character) == "So")


def _joined_glyph_length(text: str, index: int) -> int:
    """Code points of the emoji glyph at *index* a ZWJ can join, or zero if it is none.

    A joined glyph is either a wide emoji already, or a narrow character its own
    VS16 turns into one: ``🏴‍☠️`` and ``👩‍❤️‍💋‍👨`` put such a character after a
    joiner, and the whole sequence still spends two cells.  A narrow character
    without its selector does not count: ``👩‍❤`` and ``🏌🏽‍♀`` are not emoji ZWJ
    sequences, so a terminal draws the two glyphs it has, and the one after the
    joiner spends its own cell.
    """
    if index >= len(text):
        return 0
    if _is_emoji_part(text[index]):
        return 1
    if text[index] in _NARROW_TO_WIDE and index + 1 < len(text) and text[index + 1] == "\ufe0f":
        return 2
    return 0


def _cell_width(text: str) -> int:
    """Measure *text* in terminal cells, ZWJ-aware.

    ``rich.cells.cell_len`` skips the code point after every ZWJ unconditionally,
    which is right for an emoji ZWJ sequence but under-counts a ZWJ glued to a
    non-emoji: it measures ``\\u200d中`` as zero cells though ``中`` really takes
    two.  Here a ZWJ only swallows the following glyph when the glyph before it is
    an emoji base and the one after joins it, so a width budget spends the cells a
    terminal really uses.  VS16 keeps ``rich``'s narrow-to-wide rule, so an emoji
    presentational sequence stays two cells, and a selector only ever widens the
    character it directly follows.

    A skin tone modifier does what VS16 does: carried by a narrow emoji base it
    spends the second cell, so ``🏌🏽`` is two cells where ``rich`` says one.  A
    narrow base joined to a glyph that carries its own VS16 spends two as well --
    ``🏌‍♀️`` is one emoji sequence, not a golfer plus a female sign plus a
    selector -- while a joined glyph with no selector is not a sequence at all,
    so ``👩‍❤`` and ``🏌🏽‍♀`` keep the two glyphs a terminal draws and spend three.
    """
    total = 0
    last_measured_character: str | None = None
    prev_is_emoji = False
    index = 0
    length = len(text)
    while index < length:
        character = text[index]
        if character == "\u200d":
            # A joiner swallows the glyph after it only when the glyph before is
            # an emoji base *and* the one after joins it; otherwise it joins
            # nothing and the following glyph spends its own cells.
            joined = _joined_glyph_length(text, index + 1) if prev_is_emoji else 0
            if joined:
                # A narrow base spends the second cell once a glyph joins it: the
                # pair renders as one emoji glyph, so it is two cells wide.
                if last_measured_character is not None and last_measured_character in _NARROW_TO_WIDE:
                    total += 1
                index += joined
            else:
                prev_is_emoji = False
            # Either way the character before whatever comes next is no longer
            # the one VS16 could widen.
            last_measured_character = None
        elif character == "\ufe0f":
            # VS16 gives a narrow-to-wide character its emoji presentation, but
            # only the character it directly follows: a selector that reaches a
            # base across a joiner or any other zero-width character changes
            # nothing.
            if last_measured_character is not None and last_measured_character in _NARROW_TO_WIDE:
                total += 1
                prev_is_emoji = True
            last_measured_character = None
        elif character in _SKIN_TONE_MODIFIERS:
            # A skin tone modifier gives a narrow emoji base its emoji
            # presentation, the way VS16 does: 🏌🏽 spends two cells though
            # ``rich`` calls 🏌 one, and a joiner after it only joins the next
            # glyph once the base counts as emoji.  A wide base already spent
            # its two cells, so it is not charged again.
            if last_measured_character is not None and last_measured_character in _NARROW_TO_WIDE:
                total += 1
                prev_is_emoji = True
            last_measured_character = None
        else:
            character_width = get_character_cell_size(character)
            if character_width:
                total += character_width
                last_measured_character = character
                prev_is_emoji = _is_emoji_base(character)
            else:
                # Every other zero-width character -- ZWNJ, ZWSP, the BOM, the
                # word joiner, a combining mark -- ends the base a selector could
                # widen; only ZWNJ and ZWSP additionally break a joining
                # sequence.
                last_measured_character = None
                if character in "\u200c\u200b":
                    prev_is_emoji = False
        index += 1
    return total


def _regional_indicator_units(text: str) -> list[tuple[int, int]]:
    """``(start, end)`` of every regional indicator plus its variation selectors.

    Units are found at the code-point level rather than from ``split_graphemes``
    spans, so a ZWJ that glues two indicators into one grapheme span cannot hide
    where one flag ends and the next begins.
    """
    units: list[tuple[int, int]] = []
    index = 0
    length = len(text)
    while index < length:
        if not _is_regional_indicator(text[index]):
            index += 1
            continue
        start = index
        index += 1
        while index < length and (text[index] in "\ufe0e\ufe0f" or _combining_class(text[index]) != 0):
            index += 1
        units.append((start, index))
    return units


@lru_cache(maxsize=8192)
def _cluster_cell_width(cluster: str) -> int:
    """The width of one cluster, remembered: a pure function of that cluster's text.

    A table of session rows re-measures the same few hundred CJK glyphs for every
    name, and :func:`_cell_width` is the width walk itself.  Nothing in it depends
    on anything but the string it is handed, so the cluster is a safe key.
    """
    return _cell_width(cluster)


def _cluster_gap(text: str, offset: int) -> list[tuple[int, int, int]]:
    """Cluster a stretch with no regional indicators through ``split_graphemes``.

    A virama glued to its base but not to the following letter is merged here
    (UAX #29 GB9c), so an Indic conjunct stays whole.  Positions are absolute:
    *offset* is the stretch's start in the source text.
    """
    spans, _total_width = split_graphemes(text)
    clusters: list[tuple[int, int, int]] = []
    total = len(spans)
    index = 0
    while index < total:
        start, end, _reported_width = spans[index]
        index += 1
        while index < total:
            virama = _trailing_virama(text, start, end)
            if virama is None:
                break
            next_start, next_end, _next_width = spans[index]
            if not (
                next_start == end
                and _starts_with_letter(text, next_start, next_end)
                and _same_indic_script(virama, text[next_start])
            ):
                break
            index += 1
            end = next_end
        clusters.append((offset + start, offset + end, _cluster_cell_width(text[start:end])))
    return clusters


def _display_clusters(text: str) -> list[tuple[int, int, int]]:
    """Split *text* into user-perceived characters as ``(start, end, cell_width)``.

    ``rich.cells.split_graphemes`` keeps a ZWJ emoji sequence and a combining
    mark with its base in one cluster, but it reports the two regional
    indicators of a flag as two clusters, which would let a width budget cut a
    flag into two lettered boxes.  Regional indicators are therefore paired
    left-to-right at the code-point level (a half flag may carry a variation
    selector), and a ZWJ glued between two flags stays a separate zero-width
    cluster instead of misaligning the pairing.  An odd leftover indicator
    stays on its own, so it is kept or dropped whole with the rest of an end.

    An Indic virama is a combining mark, so ``split_graphemes`` glues it to the
    preceding letter but — not implementing UAX #29 GB9c — leaves the following
    letter separate; a following consonant of the same script is merged here,
    even with a nukta between them, so a conjunct is never cut whole.

    Widths are measured by :func:`_cell_width` rather than taken from the span:
    a span built by gluing a code point onto a zero-width joiner is reported as
    zero cells wide, while a ``ZWJ + wide letter`` really spends the letter's
    cells.
    """
    units = _regional_indicator_units(text)
    clusters: list[tuple[int, int, int]] = []
    cursor = 0
    index = 0
    while index < len(units):
        start, end = units[index]
        # Pair a regional indicator with the next one when they are adjacent.
        if index + 1 < len(units):
            next_start, next_end = units[index + 1]
            if next_start == end:
                index += 1
                end = next_end
        if cursor < start:
            clusters.extend(_cluster_gap(text[cursor:start], cursor))
        clusters.append((start, end, _cell_width(text[start:end])))
        cursor = end
        index += 1
    if cursor < len(text):
        clusters.extend(_cluster_gap(text[cursor:], cursor))
    return clusters


def layout_grapheme_edges(value: str) -> list[tuple[int, int]]:
    """Where each cluster of *value* starts and ends, in the cells the layout gave it.

    Adding up the clusters' own widths is not the width of the string: ``rich``
    measures a whole string and skips the code point behind a ZWJ there, while a
    cluster of its own is measured with the glyph it holds.  ``"🇨🇳\\u200d🇯🇵x"``
    therefore adds up to five cells although the label takes four, and a page edge
    derived from the running sum drifts one cell past every such joiner.

    These edges are measured instead: each boundary is the width ``rich`` gives the
    prefix up to it, and that is the width the label was placed with.  Boundaries
    come from :func:`_display_clusters`, so an edge can never fall inside a flag or
    an emoji sequence.  The last edge ends on the whole string's width, and no edge
    is narrower than the one before it.

    The prefix widths come from one pass of :func:`_prefix_widths` rather than one
    measurement per boundary, because a workflow node name has no length limit and
    a clicked page must not walk the label once per cluster.
    """
    clusters = _display_clusters(value)
    if not clusters:
        return []
    if value.isascii() and value.isprintable():
        # One cell per character, and the clusters already are the characters.
        return [(index, index + 1) for index in range(len(value))]
    widths = _prefix_widths(value, sorted({start for start, _end, _w in clusters} | {end for _s, end, _w in clusters}))
    edge: list[tuple[int, int]] = []
    previous = 0
    for start, end, _width in clusters:
        left = max(widths[start], previous)
        right = max(widths[end], left)
        edge.append((left, right))
        previous = right
    return edge


@lru_cache(maxsize=4096)
def _widens_past_vs16(character: str) -> bool:
    """Whether a VS16 directly after *character* adds a cell.

    ``rich`` holds a ``narrow_to_wide`` set of exactly those characters and adds a
    cell for each VS16 that follows one.  Asking both spellings through the public
    API answers the same question without reaching into the cell table, and the
    answer is remembered because the same few characters recur.
    """
    return cell_len(character + "\ufe0f") > cell_len(character)


def _prefix_widths(value: str, boundaries: list[int]) -> dict[int, int]:
    """``Text(value[:at]).cell_len`` for every boundary in *boundaries*.

    Measuring each prefix on its own is quadratic in the label length.  ``rich``
    carries only one character of state while it measures -- a ZWJ swallows the
    character behind it, and a VS16 may widen the character it directly follows --
    so a single forward pass that snapshots the running total at each boundary
    yields the same numbers in linear time.
    """
    widths: dict[int, int] = {}
    total = 0
    last: str | None = None
    pending = 0
    index = 0
    length = len(value)
    while True:
        while pending < len(boundaries) and boundaries[pending] <= index:
            widths[boundaries[pending]] = total
            pending += 1
        if index >= length:
            break
        character = value[index]
        if character == "\u200d":
            index += 2
        elif character == "\ufe0f":
            if last is not None:
                total += _widens_past_vs16(last)
                last = None
            index += 1
        else:
            size = cell_len(character)
            if size:
                total += size
                last = character
            index += 1
    return widths


def _side_text(text: str, clusters: list[tuple[int, int, int]], indices: list[int], *, keep_left: bool) -> str:
    """Join *indices* into one end, stripping only the edge that meets the ellipsis.

    The ellipsis sits on the head's right and the tail's left, where a
    zero-width format character usually joins nothing.  The outer edge is part
    of the source text and may carry glyph meaning, so it is kept.

    The cut edge is not always meaningless, either: a ZWJ directly after a
    virama shapes the letter before it (a Malayalam Chillu N is ``NA + VIRAMA +
    ZWJ``), so stripping it would render a dead consonant with a visible virama.
    Only a ZWJ that follows a virama is spared; any other joiner at the cut is
    genuinely dangling and still goes.  Keeping it costs nothing measurable
    either -- ``Text.cell_len`` skips the code point after a ZWJ, so the width
    taken here can only come out a cell short, never over.

    Measuring and rendering share this one string, so a width taken here is the
    width that is finally printed.
    """
    side = "".join(text[clusters[index][0] : clusters[index][1]] for index in indices)
    if keep_left:
        end = len(side)
        while end and side[end - 1] in _ZERO_WIDTH_FORMAT_CHARS:
            # A ZWJ right after a virama shapes the letter before it (Malayalam
            # Chillu N), so it is not dangling at the cut: keep it.
            if side[end - 1] == "\u200d" and end >= 2 and _combining_class(side[end - 2]) == 9:
                break
            end -= 1
        return side[:end]
    return side.lstrip(_ZERO_WIDTH_FORMAT_CHARS)


def _fit_side(
    text: str,
    clusters: list[tuple[int, int, int]],
    indices: list[int],
    cells: int,
    *,
    keep_left: bool,
) -> None:
    """Drop whole clusters from the ellipsis end until *indices* fits *cells*.

    A presentational sequence can measure one cell wider in Rich than in
    :func:`_cell_width`, so a side built to its ``_cell_width`` share may still
    overflow Rich's count.  Shrinking each side to its own Rich-managed share
    keeps the overrun on the side that caused it instead of draining the other.
    Popping from the ellipsis end (the head's tail, the tail's head) leaves the
    head a prefix and the tail a suffix, and ``indices`` shrinks each step so
    the loop terminates even across zero-width clusters.
    """
    while indices and Text(_side_text(text, clusters, indices, keep_left=keep_left)).cell_len > cells:
        if keep_left:
            indices.pop()
        else:
            indices.pop(0)


def _render_elision(
    text: str,
    clusters: list[tuple[int, int, int]],
    head_indices: list[int],
    tail_indices: list[int],
) -> str:
    """Join the chosen clusters into ``head…tail``, stripping only the cut edges."""
    head = _side_text(text, clusters, head_indices, keep_left=True)
    tail = _side_text(text, clusters, tail_indices, keep_left=False)
    return f"{head}…{tail}"


def elide_middle(text: str, max_width: int) -> str:
    """Cap *text* at *max_width* terminal cells, eliding the middle.

    Head and tail survive (both ends of a name tend to carry the
    distinguishing parts); widths are measured in cells so CJK names don't
    overflow the cap.  Cutting happens on display clusters rather than code
    points, so an emoji, a flag or a letter carrying a combining mark is kept
    whole or dropped whole, never sliced in half.  Head and tail stay a
    contiguous prefix and suffix of the input: even a regional indicator left
    without its partner is kept when it falls inside one, while zero-width
    format characters at the cut are stripped so the ellipsis never sits
    beside a dangling joiner.

    The result is never wider than *max_width* as the caller renders it.  The
    budget comes from :func:`_cell_width` (which spends a ZWJ-following glyph's
    cells unless the glyph joins an emoji sequence), then :class:`rich.text.Text`
    rechecks each side because Rich counts some presentation sequences a cell
    wider; a side that overflows its own share is shrunk on that side alone, so
    an overrun in the head never eats the tail.

    The early exit below takes every measure of a string at once: the whole
    text is returned untouched only when :func:`_cell_width`, :func:`rich.cells.cell_len`
    and :class:`rich.text.Text` all call it no wider than the budget.  Rich's
    ``cell_len`` skips the code point after every ZWJ, so on its own it returns
    a joiner-joined string whole at a budget it renders well over; the other two
    catch the shapes where it reads short, and taking the largest of them can
    only under-spend, never over-spend.

    Printable ASCII spends exactly one cell per character, so it is sliced
    directly instead of being measured and clustered first; that is the shape of
    most directory paths and hook ids, which this is called on every frame.  A
    tab, newline, DEL or NUL is ASCII but zero cells wide, so it stays on the
    measured path where its width is counted correctly.
    """
    if max_width <= 0:
        # Not even the ellipsis fits.
        return ""
    if text.isascii() and text.isprintable():
        # One cell per printable ASCII character: slice without scanning for
        # clusters.  ``isprintable`` keeps tabs, newlines and DEL on the slow
        # path, where their zero cells are handled.
        if len(text) <= max_width:
            return text
        budget = max_width - 1  # the ellipsis cell
        tail_budget = budget // 2
        head_budget = budget - tail_budget
        return f"{text[:head_budget]}…{text[len(text) - tail_budget :]}"
    if _cell_width(text) <= max_width and max(cell_len(text), Text(text).cell_len) <= max_width:
        return text
    budget = max_width - 1  # the ellipsis cell
    tail_budget = budget // 2
    head_budget = budget - tail_budget
    clusters = _display_clusters(text)

    head_indices: list[int] = []
    head_used = 0
    for index, (_start, _end, width) in enumerate(clusters):
        if head_used + width > head_budget:
            break
        head_used += width
        head_indices.append(index)
    # A head of only zero-width characters is invisible and only glues the
    # ellipsis to nothing; drop it rather than spend the head's slot on it.
    if head_used == 0:
        head_indices = []
    # Fit the head before choosing the tail.  Rich can measure a presentational
    # sequence a cell above _cell_width, so _fit_side may drop clusters off the
    # head's cut edge; deciding the tail first would have taken those clusters
    # out of its candidate range already, losing them from both ends at once.
    # Only the head's own indices are read here, so the kept clusters are
    # unchanged -- but the tail now chooses from everything they freed.
    _fit_side(text, clusters, head_indices, head_budget, keep_left=True)

    tail_indices: list[int] = []
    tail_used = 0
    head_last = head_indices[-1] if head_indices else -1
    # Stop at the head's last cluster so the two ends never overlap.
    for index in range(len(clusters) - 1, head_last, -1):
        _start, _end, width = clusters[index]
        if tail_used + width > tail_budget:
            break
        tail_used += width
        tail_indices.append(index)
    tail_indices.reverse()
    if tail_used == 0:
        tail_indices = []

    # The head already fits its Rich share, so only the tail is shrunk here.
    # After it Text(head) <= head_budget and Text(tail) <= tail_budget, and the
    # ellipsis is one cell, so the result renders at most
    # head_budget + 1 + tail_budget == max_width -- no second pass needed.
    _fit_side(text, clusters, tail_indices, tail_budget, keep_left=False)
    return _render_elision(text, clusters, head_indices, tail_indices)

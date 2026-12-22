# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared cleaning and truncation helpers for tool output."""

from __future__ import annotations

import re
from collections.abc import Iterable
from itertools import filterfalse, islice

from .tokenizer import MIN_UNITS_PER_CHAR, TOKEN_UNITS_PER_TOKEN, MixedLanguageTokenizer, tokens_from_units

_ANSI_RE = re.compile(
    r"\x1b(?:"
    r"\[[0-?]*[ -/]*[@-~]"  # CSI sequences (colors, cursor, etc.)
    r"|\][^\x07\x1b]*(?:\x07|\x1b\\)"  # OSC sequences (title, hyperlinks)
    r"|[()][0-2AB]"  # Charset designation
    r"|[\x20-\x2F][\x30-\x7E]"  # Two-byte ESC sequences
    r"|[=>NOcDEHMZ78\\]"  # Single-byte ESC sequences and a lone string terminator (ST)
    r")"
)

_tokenizer = MixedLanguageTokenizer()
_NEWLINE_UNITS = _tokenizer.count_token_units("\n")
_DEFAULT_HEAD_RATIO = 1 / 3
# Use a single join or split for short outputs up to 8,192 ASCII tokens
# (at most 128 KiB of text even if one emoji widens the string).
_SMALL_TEXT_CHARS = 32_768


def strip_ansi(text: str, *, replacement: str = "") -> str:
    """Remove ANSI escape sequences or replace them with a boundary marker."""
    if not replacement and "\x1b" not in text:
        return text
    return _ANSI_RE.sub(replacement, text)


def process_carriage_returns(text: str) -> str:
    r"""Collapse carriage-return overwrites while preserving normal newlines."""
    if "\r" not in text:
        return text
    lines = text.split("\n")
    last = len(lines) - 1
    for index, line in enumerate(lines):
        if "\r" not in line:
            continue
        # PTY ONLCR expands CRLF to CRCRLF. Strip all trailing CRs from
        # completed lines; scanning by line stays linear even for long CR runs.
        if index != last:
            line = line.rstrip("\r")
        if "\r" in line:
            line = line[line.rfind("\r") + 1 :]
        lines[index] = line
    return "\n".join(lines)


def _join_sections(*sections: str) -> str:
    return "\n".join(section for section in sections if section)


def _is_blank(text: str) -> bool:
    return not text or text.isspace()


def _line_marker(omitted: int, total_tokens: int) -> str:
    return f"[...truncated {omitted} lines (estimated {total_tokens} tokens total)...]"


def _char_marker(omitted: int, total_tokens: int) -> str:
    return f"[...truncated ~{omitted} chars (estimated {total_tokens} tokens total)...]"


def _largest_prefix_within_budget(text: str, budget: int) -> str:
    """Return the longest prefix whose full estimate fits *budget*."""
    low = 0
    high = len(text)
    while low < high:
        mid = (low + high + 1) // 2
        if _tokenizer.count_tokens(text[:mid]) <= budget:
            low = mid
        else:
            high = mid - 1
    return text[:low]


def _char_truncate(
    text: str,
    max_tokens: int,
    *,
    head_ratio: float,
    truncation_suffix: str,
    total_tokens: int,
    line_fallback: str | None = None,
) -> str:
    """Prefer the line result if no useful fragment fits alongside its notice."""

    def candidate(kept: int, suffix: str, *, fallback: str | None = None) -> str:
        head_count = int(kept * head_ratio)
        tail_count = kept - head_count
        head = text[:head_count]
        tail = text[len(text) - tail_count :] if tail_count else ""
        if fallback is not None and _is_blank(head) and _is_blank(tail):
            return fallback
        marker = _char_marker(len(text) - kept, total_tokens)
        return _join_sections(head, marker, suffix, tail)

    # A suffix is useful only when the marker and suffix fit together.  If
    # they do not, degrade to an ordinary bounded truncation without it.
    suffix = truncation_suffix
    footer_cost = _tokenizer.count_tokens(candidate(0, suffix))
    if line_fallback is not None and footer_cost >= max_tokens:
        return line_fallback
    if footer_cost > max_tokens:
        marker = _char_marker(len(text), total_tokens)
        if not suffix or _tokenizer.count_tokens(marker) > max_tokens:
            return _largest_prefix_within_budget(marker, max_tokens)
        suffix = ""

    low = 0
    # The estimate rounds down, so any cost below the next token can fit.
    max_units = (max_tokens + 1) * TOKEN_UNITS_PER_TOKEN - 1
    high = min(max(0, len(text) - 1), max_units // MIN_UNITS_PER_CHAR)
    while low < high:
        mid = (low + high + 1) // 2
        if _tokenizer.count_tokens(candidate(mid, suffix)) <= max_tokens:
            low = mid
        else:
            high = mid - 1

    # Both the initial marker and every update to low were measured to fit.
    return candidate(low, suffix, fallback=line_fallback)


def _fit_lines(lines: Iterable[str], budget: int) -> tuple[int, int, int]:
    """Return line count, rounded cost for selection and exact units including separators."""
    kept = used = units = 0
    # A line costing the whole budget cannot fit once its separator is charged.
    max_chars = (budget * TOKEN_UNITS_PER_TOKEN - 1) // MIN_UNITS_PER_CHAR
    for line in lines:
        if len(line) > max_chars:
            break
        line_units = _tokenizer.count_token_units(line)
        cost = tokens_from_units(line_units) + 1
        if used + cost > budget:
            break
        used += cost
        units += line_units + _NEWLINE_UNITS
        kept += 1
    return kept, used, units


def truncate_output(
    text: str,
    max_tokens: int,
    *,
    head_ratio: float = _DEFAULT_HEAD_RATIO,
    truncation_suffix: str = "",
    force_truncation: bool = False,
) -> str:
    """Return a head/tail view of *text* bounded by *max_tokens*.

    The complete returned string is measured after assembly, including the
    marker and optional suffix.  The suffix is ignored when the original text
    fits unless ``force_truncation`` is set; multi-item callers use that mode
    when later items must be represented by an omission footer.  ``max_tokens``
    must be at least one; zero is a caller-level disable value and is
    intentionally outside this helper's domain.
    """
    if max_tokens < 1:
        raise ValueError("max_tokens must be at least 1")
    if not 0 <= head_ratio <= 1:
        raise ValueError("head_ratio must be between 0 and 1")

    total_tokens = _tokenizer.count_tokens(text)
    if total_tokens <= max_tokens and not force_truncation:
        return text
    return _truncate_measured(
        text,
        max_tokens,
        total_tokens=total_tokens,
        head_ratio=head_ratio,
        truncation_suffix=truncation_suffix,
        force_truncation=force_truncation,
    )


def _truncate_measured(
    text: str,
    max_tokens: int,
    *,
    total_tokens: int,
    head_ratio: float,
    truncation_suffix: str,
    force_truncation: bool,
) -> str:
    """Truncate an already measured block, reusing its estimate for the marker."""
    result = _line_truncate(
        text,
        max_tokens,
        total_tokens=total_tokens,
        head_ratio=head_ratio,
        truncation_suffix=truncation_suffix,
        force_truncation=force_truncation,
    )
    if result is not None:
        return result
    return _char_truncate(
        text,
        max_tokens,
        head_ratio=head_ratio,
        truncation_suffix=truncation_suffix,
        total_tokens=total_tokens,
    )


def _line_windows(text: str, budget: int) -> tuple[list[str], list[str], int]:
    """Keep only complete lines reachable from each end of a large LF log."""
    # Each selected line costs its rounded-down estimate plus one token,
    # enough for its fractional remainder and LF. Keep splitlines semantics
    # for other separators, including CRLF.
    width = budget * TOKEN_UNITS_PER_TOKEN // MIN_UNITS_PER_CHAR
    if len(text) <= max(_SMALL_TEXT_CHARS, 2 * width) or any(c in text for c in "\r\v\f\x1c\x1d\x1e\x85\u2028\u2029"):
        lines = text.splitlines()
        return lines, lines, len(lines)

    total = text.count("\n") + int(not text.endswith("\n"))
    head_end = text.rfind("\n", 0, width) + 1
    tail_break = text.find("\n", len(text) - width - 1)
    tail_lines = text[tail_break + 1 :].splitlines() if tail_break >= 0 else []
    return text[:head_end].splitlines(), tail_lines, total


def _line_truncate(
    text: str,
    max_tokens: int,
    *,
    total_tokens: int,
    head_ratio: float,
    truncation_suffix: str,
    force_truncation: bool,
) -> str | None:
    """Keep whole lines when possible, otherwise fall back to character truncation."""
    head_lines, tail_lines, line_count = _line_windows(text, max_tokens)
    suffix_units = _tokenizer.count_token_units(truncation_suffix) + _NEWLINE_UNITS if truncation_suffix else 0
    # CRLF normalization can save one character per line plus the final newline.
    # Check the full payload before reserving marker space, without joining huge logs.
    min_units = (len(text) - line_count - 1) * MIN_UNITS_PER_CHAR + suffix_units
    if not force_truncation and tokens_from_units(min_units) <= max_tokens and "\r\n" in text:
        normalized = "\n".join(head_lines)
        if tokens_from_units(_tokenizer.count_token_units(normalized) + suffix_units) <= max_tokens:
            return _join_sections(normalized, truncation_suffix)

    if line_count <= 1:
        return None

    initial_marker = _line_marker(line_count, total_tokens)
    footer_cost = tokens_from_units(_tokenizer.count_token_units(initial_marker) + suffix_units)
    if footer_cost > max_tokens:
        return None

    approximate_payload_budget = max_tokens - footer_cost
    head_budget = int(approximate_payload_budget * head_ratio)
    tail_budget = approximate_payload_budget - head_budget

    head_end, head_used, head_units = _fit_lines(head_lines, head_budget)
    tail_count, tail_used, tail_units = _fit_lines(islice(reversed(tail_lines), line_count - head_end), tail_budget)

    units = head_units + tail_units + suffix_units
    if head_end + tail_count == line_count:
        if force_truncation:
            return None  # Multi-item truncation must actually omit payload.
        # Dropping the final separator alone can also bring the result within budget.
        if tokens_from_units(units - _NEWLINE_UNITS) <= max_tokens:
            return _join_sections("\n".join(head_lines), truncation_suffix)

    # A giant boundary line would otherwise discard all usable payload.
    if head_end == tail_count == 0:
        return None

    # Many short mixed-script lines can each be underestimated by a
    # fraction of a token. Subtract removed lines instead of joining and
    # rescanning the entire remaining output on every iteration.
    while True:
        marker = _line_marker(line_count - head_end - tail_count, total_tokens)
        total = units + _tokenizer.count_token_units(marker)
        # _join_sections skips a section made up of a single empty line.
        if head_end == 1 and not head_lines[0]:
            total -= _NEWLINE_UNITS
        if tail_count == 1 and not tail_lines[-1]:
            total -= _NEWLINE_UNITS
        if tokens_from_units(total) <= max_tokens:
            head = "\n".join(head_lines[:head_end])
            tail = "\n".join(tail_lines[-tail_count:]) if tail_count else ""
            result = _join_sections(head, marker, truncation_suffix, tail)
            if _is_blank(head) and _is_blank(tail):
                # Only whitespace survived. Try to recover visible text at either end.
                return _char_truncate(
                    text,
                    max_tokens,
                    head_ratio=head_ratio,
                    truncation_suffix=truncation_suffix,
                    total_tokens=total_tokens,
                    line_fallback=result,
                )
            return result
        head_share = head_used / head_budget if head_budget else 0.0
        tail_share = tail_used / tail_budget if tail_budget else 0.0
        if head_end > 0 and (tail_count == 0 or head_share >= tail_share):
            head_end -= 1
            removed = _tokenizer.count_token_units(head_lines[head_end])
            head_used -= tokens_from_units(removed) + 1
        else:
            removed = _tokenizer.count_token_units(tail_lines[-tail_count])
            tail_used -= tokens_from_units(removed) + 1
            tail_count -= 1
        units -= removed + _NEWLINE_UNITS


def truncate_content_texts(
    texts: list[str],
    budget: int,
    *,
    truncation_suffix: str = "",
) -> list[str | None] | None:
    """Bound ordered text payloads while preserving their positional shape."""
    if budget < 1:
        raise ValueError("budget must be at least 1")
    # Reject certain overflows before scanning blocks that would be discarded.
    separators = max(0, len(texts) - 1)
    chars = sum(map(len, texts)) + separators
    units = chars * MIN_UNITS_PER_CHAR
    if tokens_from_units(units) <= budget:
        if chars <= _SMALL_TEXT_CHARS:
            units = _tokenizer.count_token_units("\n".join(texts))
        else:
            # The lower bound is exact for ASCII. Refine it for other
            # blocks only until the rounded estimate must exceed budget.
            limit = (budget + 1) * TOKEN_UNITS_PER_TOKEN
            for text in filterfalse(str.isascii, texts):
                units += _tokenizer.count_token_units(text) - len(text) * MIN_UNITS_PER_CHAR
                if units >= limit:
                    break
        if tokens_from_units(units) <= budget:
            return None

    # Keep the exact cost of "\n".join(texts[:index]) instead of rebuilding and
    # rescanning the entire prefix for each text block. Round only after
    # adding the separators and footer that the candidate would contain.
    suffix_units = _tokenizer.count_token_units(truncation_suffix) + _NEWLINE_UNITS if truncation_suffix else 0
    kept_units = 0
    for index, text in enumerate(texts):
        dropped_count = len(texts) - index - 1
        dropped_line = f"[{dropped_count} further text items omitted.]" if dropped_count else ""
        text_units = _tokenizer.count_token_units(text)
        text_tokens = tokens_from_units(text_units)
        marker = _char_marker(len(text), text_tokens)
        prefix_units = kept_units + _NEWLINE_UNITS if index else 0
        candidate_units = prefix_units + text_units
        footer_units = _tokenizer.count_token_units(marker) + suffix_units
        if dropped_line:
            footer_units += _NEWLINE_UNITS + _tokenizer.count_token_units(dropped_line)
        if index or text:  # No separator before the footer for an empty first block.
            footer_units += _NEWLINE_UNITS
        if tokens_from_units(candidate_units + footer_units) <= budget:
            kept_units = candidate_units
            continue

        prefix_cost = tokens_from_units(prefix_units) if index else 0
        slot = budget - prefix_cost
        result: list[str | None] = [None] * len(texts)
        result[:index] = texts[:index]
        if slot < 1:
            return result

        footer_suffix = _join_sections(dropped_line, truncation_suffix)
        while True:
            truncated = _truncate_measured(
                text,
                slot,
                total_tokens=text_tokens,
                head_ratio=_DEFAULT_HEAD_RATIO,
                truncation_suffix=footer_suffix,
                force_truncation=dropped_count > 0,
            )
            # Verify the final block together with the unrounded prefix, including its separator.
            total = tokens_from_units(prefix_units + _tokenizer.count_token_units(truncated))
            if total <= budget:
                result[index] = truncated
                return result
            if slot == 1:
                return result
            slot = max(1, slot - (total - budget))

    return None

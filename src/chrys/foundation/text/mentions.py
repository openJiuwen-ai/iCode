# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared helpers for parsing and formatting user-authored ``@file`` mentions."""

from __future__ import annotations

import unicodedata
from dataclasses import dataclass
from pathlib import Path

_TRAILING_PUNCTUATION = ".,;:!?)]}>"
_CJK_NAME_TOKENS = ("CJK", "HIRAGANA", "KATAKANA", "HANGUL", "BOPOMOFO", "IDEOGRAPH")
# Chinese prose quotes, ellipsis and em dash are East Asian Width "A" (Ambiguous), not "W"/"F",
# yet they regularly bound mentions inline ("看看“@a.png”这个图", "@a.png……", "@a.png——").
_INLINE_STOP_PUNCTUATION = "“”…—"


@dataclass(frozen=True)
class MentionToken:
    """A parsed ``@`` mention plus the unescaped value it refers to."""

    mention: str
    value: str
    start: int
    end: int


def _is_cjk_character(char: str) -> bool:
    # Letters only: some symbols carry CJK in their names (the squared ideograph emoji, U+1F21A).
    if not unicodedata.category(char).startswith("L"):
        return False
    name = unicodedata.name(char, "")
    return any(token in name for token in _CJK_NAME_TOKENS)


def _is_non_ascii_punctuation(char: str) -> bool:
    return not char.isascii() and unicodedata.category(char).startswith("P")


def _is_mention_stop_punctuation(char: str) -> bool:
    # Fullwidth/CJK punctuation (U+FF0C, U+3002, U+300C) plus Chinese inline prose punctuation
    # (“ ” … —), keeping ambiguous punctuation a file name may hold (U+00B7, U+2019, U+2013).
    # The *start* rule in is_mention_boundary is wider on purpose: any preceding non-ASCII
    # punctuation cannot be an email local part.
    return char in _INLINE_STOP_PUNCTUATION or (
        unicodedata.east_asian_width(char) in ("W", "F") and unicodedata.category(char).startswith("P")
    )


def is_mention_boundary(text: str, at_pos: int) -> bool:
    """A mention starts at the beginning or after whitespace, a CJK character or non-ASCII punctuation."""
    if at_pos == 0:
        return True
    previous = text[at_pos - 1]
    return (
        previous.isspace()
        or _is_non_ascii_punctuation(previous)
        or (not previous.isascii() and _is_cjk_character(previous))
    )


def iter_mention_tokens(text: str) -> list[MentionToken]:
    """Return mention tokens using Chrys' user-message ``@file`` parsing rules."""
    tokens: list[MentionToken] = []
    offset = 0
    while (start := text.find("@", offset)) >= 0:
        offset = start + 1
        if is_mention_boundary(text, start) and (parsed := _parse_mention_at(text, start)) is not None:
            token, offset = parsed
            tokens.append(token)
    return tokens


def format_file_mention(path: str | Path, *, always_quote: bool = True) -> str:
    """Quote and escape a path, optionally leaving a round-trippable bare mention as typed."""
    path = str(path)
    if not always_quote:
        bare = "@" + path
        parsed = _parse_mention_at(bare, 0)
        if parsed is not None and parsed[0].value == path:
            return bare
    escaped = path.replace("\\", "\\\\").replace('"', '\\"')
    return f'@"{escaped}"'


def _parse_mention_at(text: str, start: int) -> tuple[MentionToken, int] | None:
    value_start = start + 1
    if value_start >= len(text):
        return None

    quote = text[value_start]
    if quote in ("'", '"'):
        return _parse_quoted_mention(text, start, quote)
    return _parse_unquoted_mention(text, start)


def _parse_quoted_mention(text: str, start: int, quote: str) -> tuple[MentionToken, int] | None:
    value_start = start + 2
    chars: list[str] = []
    i = value_start
    while i < len(text):
        char = text[i]
        if char == "\\" and i + 1 < len(text) and text[i + 1] in (quote, "\\"):
            chars.append(text[i + 1])
            i += 2
            continue
        if char == quote:
            value = "".join(chars)
            if not value.strip():
                return None
            end = i + 1
            return MentionToken(mention=text[start:end], value=value, start=start, end=end), end
        chars.append(char)
        i += 1
    return None


def _parse_unquoted_mention(text: str, start: int) -> tuple[MentionToken, int] | None:
    # An unquoted mention runs to whitespace or CJK/Chinese prose punctuation, so Chinese prose can
    # follow it directly; a name holding either is written quoted.
    end = start + 1
    while end < len(text) and not text[end].isspace() and not _is_mention_stop_punctuation(text[end]):
        end += 1
    while end > start + 1 and (text[end - 1] in _TRAILING_PUNCTUATION or _is_non_ascii_punctuation(text[end - 1])):
        end -= 1
    if end == start + 1:
        return None
    return MentionToken(mention=text[start:end], value=text[start + 1 : end], start=start, end=end), end

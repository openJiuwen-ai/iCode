# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""How the CLI shows things: values from the user's files on one line, and the consoles that render them."""

from __future__ import annotations

import os
import sys
from pathlib import Path

from rich.console import Console

from chrys.foundation.i18n.formatting import sanitize_legacy_scalar
from chrys.foundation.platform.files import surrogate_safe_text

_UNUSABLE_TABLE_WIDTH = 61
"""Smallest width that still keeps every listing column; on legacy Windows
this is COLUMNS=62 minus one. Narrower terminals fall back to the full width."""

_FALLBACK_TABLE_WIDTH = 120
"""Wide enough for all current columns, including a 35-character profile ID."""


def stdout_console() -> Console:
    """A stdout console for human-readable tables, with a usable width floor.

    ``rich`` reads its width from ``COLUMNS``; a degenerate value either makes
    the table render as the empty string or leaves too little room for every
    column, so the listing exits zero while silently hiding data. Below the
    usable width we substitute a width that fits all current columns. The width
    is read once at construction and then frozen by the unconditional assignment,
    so Rich cannot re-probe the terminal between the two reads and print at a
    different width from the one that was checked.
    """
    console = Console(file=sys.stdout, highlight=False)
    width = console.width
    console.width = _FALLBACK_TABLE_WIDTH if width < _UNUSABLE_TABLE_WIDTH else width
    return console


def one_line(text: str) -> str:
    """*text* as one display line: lone surrogates made safe, controls and Unicode line breaks replaced."""
    return sanitize_legacy_scalar(surrogate_safe_text(text)).replace("\u2028", "\ufffd").replace("\u2029", "\ufffd")


def escaped(text: str) -> str:
    """*text* on one line without collapsing different names into the same one.

    ``one_line`` maps newline, tab, NEL, the Unicode line separators and lone
    surrogates all to ``U+FFFD``, so a damaged directory name and a healthy one
    that spells that character would print identically. Spelling the offending
    characters instead keeps the two apart on one line. A backslash is spelled
    too: without that, a name holding a real newline and a name holding the two
    characters ``\\x0a`` would both print as ``\\x0a``. The result is a display
    form, not the file name: callers must say so, and must never hand it back to
    the filesystem or a shell.

    A four-digit ``\\uNNNN`` only spans the BMP, so a character above it is
    spelled with the fixed eight-digit ``\\UXXXXXXXX``: otherwise a private-use
    character followed by a digit would print exactly like the single character
    whose code point continues it.
    """
    if text.isprintable() and "\\" not in text:
        return text
    spelled: list[str] = []
    for character in text:
        if character == "\\":
            spelled.append("\\\\")
        elif character.isprintable():
            spelled.append(character)
        elif ord(character) <= 0xFF:
            spelled.append(f"\\x{ord(character):02x}")
        elif ord(character) <= 0xFFFF:
            spelled.append(f"\\u{ord(character):04x}")
        else:
            spelled.append(f"\\U{ord(character):08x}")
    return "".join(spelled)


def counted(number: int, noun: str) -> str:
    """*number* and *noun*, plural unless *number* is 1: ``1 file``, ``2 files``."""
    return f"{number} {noun}" if number == 1 else f"{number} {noun}s"


def shown_path(path: str, workspace: Path) -> str:
    """``./`` and the path below the current directory, or the absolute path, on one line."""
    try:
        relative = Path(path).relative_to(workspace)
    except ValueError:
        shown = path
    else:
        shown = "." if not relative.parts else f".{os.sep}{relative}"
    return one_line(shown)

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Leading slash tokens in a user message or draft."""

from __future__ import annotations

import re
from dataclasses import dataclass

_SLASH_DRAFT_RE = re.compile(r"[/\uff0f](\S*)(?:(\s+)(.*))?\Z", re.DOTALL)


@dataclass(frozen=True, slots=True)
class SlashDraft:
    """A draft that starts with a slash token, parsed once for every reader of it."""

    name: str
    """Everything after the slash up to the first whitespace; may be empty (``/``)."""
    arguments: str
    """What follows that whitespace, as typed, lines included; empty when nothing does."""
    bare: bool
    """The draft is the token alone, nothing after it, not even whitespace: a suggestion list may filter on it."""
    arguments_start: int
    """Where :attr:`arguments` begins in the parsed text (its end when no argument text follows)."""


def parse_slash_draft(text: str) -> SlashDraft | None:
    """Parse *text* as ``/name arguments`` (the fullwidth slash too); None when it does not start with a slash.

    The one definition of a slash draft: what a typed name names, whether a
    closed list may reopen on it, and what a prompt shortcut's arguments are
    all read from it.
    """
    match = _SLASH_DRAFT_RE.match(text)
    if match is None:
        return None
    arguments = match.group(3) or ""
    arguments_start = match.start(3) if match.group(3) is not None else match.end()
    return SlashDraft(
        name=match.group(1), arguments=arguments, bare=match.group(2) is None, arguments_start=arguments_start
    )

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The configured memory catalog for one built agent."""

from __future__ import annotations

REPLACEMENT = "These memory files replace all previously provided memory files."


def retired_notice(text: str) -> str:
    """Preserve a historical replacement without implying its files are still present."""
    return "Memory files were replaced at this point." if text.startswith(REPLACEMENT + "\n\n") else ""


class MemorySource:
    """Offer the canonical snapshot in the form appropriate for the visible history."""

    name = "memory"
    withdrawn = "Previously provided memory files no longer apply."

    def __init__(self, text: str) -> None:
        self._first = text or None
        self._replacement = f"{REPLACEMENT}\n\n{text}" if text else ""

    def snapshot(self) -> str | None:
        """Return the canonical memory block, if this build loaded any files."""
        return self._first

    def current_text(self, previous: str | None) -> str | None:
        """Retain the visible spelling of the same snapshot for byte-stable replay."""
        first = self.snapshot()
        if first is None:
            return None
        if previous in (first, self._replacement):
            return previous
        return first if previous is None or previous == self.withdrawn else self._replacement

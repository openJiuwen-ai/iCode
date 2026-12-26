# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Line splitting for the tools that show line numbers or take them back."""

from __future__ import annotations

from collections.abc import Iterator


def split_lines(text: str) -> list[str]:
    """Split LF-only *text* into its lines, numbered as editors and ``grep -n`` number them.

    ``str.splitlines`` also breaks at vertical tabs, form feeds, ``\\x1c`` to ``\\x1e``,
    ``\\x85`` and U+2028/U+2029 (a PowerPoint soft line break is a vertical tab),
    which would shift every later line number away from the file's. A trailing
    newline ends the last line and opens no new one.
    """
    lines = text.split("\n")
    if lines[-1] == "":
        lines.pop()
    return lines


def _after_newlines(text: str, remaining: int) -> int:
    """Skip a known number of LFs without allocating the skipped lines."""
    # For deep pages, count whole ranges in C. Finish a short run directly
    # so a request for the first few lines never rescans half the file.
    pos, end = 0, len(text)
    while remaining > 2048:
        mid = (pos + end) // 2
        count = text.count("\n", pos, mid)
        if count >= remaining:
            end = mid
        else:
            pos = mid
            remaining -= count
    for _ in range(remaining):
        pos = text.find("\n", pos) + 1
    return pos


def iter_line_spans(text: str, start: int, limit: int) -> tuple[Iterator[tuple[int, int]], int]:
    """Return half-open spans for split_lines(text)[start:start + limit] and the full line count.

    Let the caller cap the slice before copying any part of a giant line.
    """
    if start < 0 or limit < 0:
        raise ValueError("start and limit must be non-negative")
    total = text.count("\n") + int(bool(text) and not text.endswith("\n"))

    def spans() -> Iterator[tuple[int, int]]:
        if start >= total or not limit:
            return
        # A bounded split would still copy the entire tail. The caller may
        # also exhaust its token budget well before reaching the page limit.
        pos = _after_newlines(text, start)
        for _ in range(min(limit, total - start)):
            end = text.find("\n", pos)
            if end == -1:
                yield pos, len(text)
                return
            yield pos, end
            pos = end + 1

    return spans(), total


def normalize_line_endings(text: str) -> str:
    """Turn CRLF and lone CR line endings into LF, as Python's text-mode reads do."""
    return text.replace("\r\n", "\n").replace("\r", "\n")

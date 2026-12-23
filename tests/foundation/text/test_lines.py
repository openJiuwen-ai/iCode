# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Windowed reads retain the editor's line numbers and total count."""

from __future__ import annotations

import pytest

from chrys.foundation.text.lines import iter_line_spans, split_lines


@pytest.mark.parametrize("text", ["", "a", "\n", "a\n", "\n\n", "a\n\nb\n", "a\nb\n\nc", "中\v文\nb\u2028c\nd"])
def test_line_windows_match_full_split(text: str) -> None:
    lines = split_lines(text)
    for start in (*range(len(lines) + 2), 10**30):
        for limit in (0, 1, 2, 3, 10**30):
            window, total = iter_line_spans(text, start, limit)
            assert total == len(lines)
            assert [text[left:right] for left, right in window] == lines[start : start + limit]


@pytest.mark.parametrize(("start", "limit"), [(-1, 1), (1, -1)])
def test_negative_line_window_is_invalid(start: int, limit: int) -> None:
    with pytest.raises(ValueError, match="non-negative"):
        iter_line_spans("one\ntwo", start, limit)


@pytest.mark.parametrize("ending", ["", "\n"])
def test_deep_line_windows_skip_long_lines_and_preserve_empty_lines(ending: str) -> None:
    text = ("x" * 50000 + "\n") + "\n".join(str(i) if i % 3 else "" for i in range(10000)) + "🙂" + ending
    lines = split_lines(text)
    for start in (0, 2047, 2048, 2049, 3000, 9999, 10000):
        for limit in (1, 4000, 10**30):
            window, total = iter_line_spans(text, start, limit)
            assert total == len(lines)
            assert [text[left:right] for left, right in window] == lines[start : start + limit]


def test_line_spans_do_not_copy_the_selected_line_or_unconsumed_tail() -> None:
    class ObservedText(str):
        def __getitem__(self, key):
            if isinstance(key, slice):
                pytest.fail("The caller decides how much of the line to copy")
            return super().__getitem__(key)

    text = ObservedText("one\n" + "x" * 100_000 + "\nlarge\n" + "🙂")
    window, total = iter_line_spans(text, 1, 10_000)
    assert total == 4
    assert next(window) == (4, 100_004)

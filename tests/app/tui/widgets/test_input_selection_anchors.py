# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Line-offset anchors for selections, drags, edits and label output in long drafts."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest
from textual.events import Paste
from textual.widgets.text_area import Selection

from chrys.app.tui.clipboard import wait_for_clipboard
from chrys.app.tui.widgets.chrome.input_bar import InputBar, _ChatTextArea
from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft
from chrys.foundation.text.draft_references import EMPTY_REFERENCES, ReferenceLabel
from tests.app.tui.widgets._input_reference_helpers import _SIX_LINES, _LabelApp, _live, _parts
from tests.support.waiting import wait_for


class _CountingLines(list[str]):
    def __init__(self, lines: list[str]) -> None:
        super().__init__(lines)
        self.reads = 0

    def __getitem__(self, index: object) -> str:
        self.reads += 1
        return super().__getitem__(index)  # type: ignore[index]


@contextmanager
def _count_document_reads(area: _ChatTextArea) -> Iterator[_CountingLines]:
    counting = _CountingLines(area.document._lines)
    area.document._lines = counting
    try:
        yield counting
    finally:
        # Edits mutate the wrapped list in place; keep those lines and detach only the counter.
        area.document._lines = list(counting)


def _dense_text(line_count: int) -> str:
    return "[]" + "\n[]" * (line_count - 1)


async def _dense_labelled_draft(pilot: Any, bar: InputBar, area: _ChatTextArea, line_count: int) -> tuple[str, str]:
    text = _dense_text(line_count)
    bar.replace_editor_draft(ChatDraft(text), cursor_location=(line_count - 1, 2))
    await wait_for(lambda: area.text == text, pilot=pilot, description="dense draft imported")
    area.focus()
    await area._on_paste(Paste(_SIX_LINES))
    labels = _live(area)
    assert len(labels) == 1
    label = labels[0]
    assert area.text == text + label
    return text, label


def _stylized_label_spans(area: _ChatTextArea, row: int) -> list[tuple[int, int]]:
    style = area.get_component_rich_style("draft--reference", partial=False)
    return [(span.start, span.end) for span in area.get_line(row).spans if span.style == style]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line_count", "fixed_row"),
    [(2_000, 0), (20_000, 0), (20_000, 100)],
    ids=["2k-first-row", "20k-first-row", "20k-non-first-row"],
)
async def test_fixed_start_cross_line_selection_does_not_rescan_span(line_count: int, fixed_row: int) -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        text, label = await _dense_labelled_draft(pilot, bar, area, line_count)
        if fixed_row == 0:
            with _count_document_reads(area) as first_counting:
                area.select_all()
            assert first_counting.reads < 1_000
        else:
            area.selection = Selection((fixed_row, 0), area.document.end)
        area.action_cursor_up(select=True)
        for _ in range(5):
            area.action_cursor_up(select=True)
        assert area.selection == Selection((fixed_row, 0), (line_count - 7, 2))

        with _count_document_reads(area) as counting:
            for _ in range(40):
                area.action_cursor_up(select=True)

        assert counting.reads < 1_000
        assert area.selection == Selection((fixed_row, 0), (line_count - 47, 2))
        assert area.cursor_location == (line_count - 47, 2)
        assert _live(area) == [label]
        assert bar.draft().sent_text() == text + _SIX_LINES


@pytest.mark.asyncio
@pytest.mark.parametrize("line_count", [2_000, 20_000], ids=["2k", "20k"])
async def test_fixed_end_far_reverse_selection_does_not_rescan_span(line_count: int) -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        text, label = await _dense_labelled_draft(pilot, bar, area, line_count)
        fixed_end = area.document.end
        moving_row = 500
        area.selection = Selection(fixed_end, (moving_row, 2))
        for _ in range(5):
            area.action_cursor_up(select=True)
        assert area.selection == Selection(fixed_end, (moving_row - 5, 2))

        with _count_document_reads(area) as counting:
            for _ in range(40):
                area.action_cursor_up(select=True)

        assert counting.reads < 1_000
        assert area.selection == Selection(fixed_end, (moving_row - 45, 2))
        assert area.cursor_location == (moving_row - 45, 2)
        assert _live(area) == [label]
        assert bar.draft().sent_text() == text + _SIX_LINES


@pytest.mark.asyncio
async def test_ssh_positional_labels_keep_bounded_selection_reads(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SSH_CONNECTION", "client 123 server 22")
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        line_count = 2_000
        text, label = await _dense_labelled_draft(pilot, bar, area, line_count)
        assert area.references.bound is not None
        assert _live(area) == [label]
        fixed_end = area.document.end
        moving_row = 500
        area.selection = Selection(fixed_end, (moving_row, 2))
        for _ in range(5):
            area.action_cursor_up(select=True)
        with _count_document_reads(area) as counting:
            for _ in range(40):
                area.action_cursor_up(select=True)

        assert counting.reads < 1_000
        assert area.selection == Selection(fixed_end, (moving_row - 45, 2))
        assert _live(area) == [label]
        assert bar.draft().sent_text() == text + _SIX_LINES


@pytest.mark.asyncio
async def test_mouse_drag_keeps_its_start_and_reads_labels_with_bounded_offsets() -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        bar.styles.height = 24
        await pilot.pause()
        _text, label = await _dense_labelled_draft(pilot, bar, area, 2_000)
        area.move_cursor((0, 0))
        await pilot.pause()

        await pilot.mouse_down(area, offset=(1, 1))
        assert area.selection == Selection((1, 0), (1, 0))
        with _count_document_reads(area) as counting:
            for row in range(1, 6):
                await pilot.hover(area, offset=(1, row + 1))
                assert area.selection == Selection((1, 0), (row + 1, 0))
            await pilot.mouse_up(area, offset=(1, 7))

        assert area.selection == Selection((1, 0), (7, 0))
        assert counting.reads < 500
        assert area.selected_text == "[]\n" * 6
        assert _live(area) == [label]


@pytest.mark.asyncio
async def test_newline_edit_undo_redo_endpoints_and_live_label_copy_cut_submit(
    copied_clipboard: list[str],
) -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        line_count = 12
        text, label = await _dense_labelled_draft(pilot, bar, area, line_count)
        original = Selection((2, 0), (8, 1))
        area.selection = original
        await pilot.pause()

        area.replace("\n", (5, 0), (5, 0))
        edited_selection = Selection((2, 0), (9, 1))
        expected_lines = (text + label).split("\n")
        expected_lines.insert(5, "")
        edited_text = "\n".join(expected_lines)
        assert area.selection == edited_selection
        assert area.text == edited_text
        assert _live(area) == [label]
        assert edited_text.splitlines()[line_count] == "[]" + label
        assert _stylized_label_spans(area, line_count) == [(2, 2 + len(label))]
        expanded = edited_text.replace(label, _SIX_LINES)
        assert bar.draft().sent_text() == expanded

        area.select_all()
        await pilot.press("ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard[-1] == expanded

        area.action_undo()
        assert area.selection == original
        assert area.text == text + label
        assert _live(area) == [label]
        assert _stylized_label_spans(area, line_count - 1) == [(2, 2 + len(label))]

        area.action_redo()
        assert area.selection == edited_selection
        assert area.text == edited_text
        assert _live(area) == [label]
        assert _stylized_label_spans(area, line_count) == [(2, 2 + len(label))]

        area.select_all()
        await pilot.press("ctrl+x")
        await wait_for_clipboard(app)
        assert copied_clipboard[-1] == expanded
        assert area.text == ""
        assert _live(area) == []

        area.action_undo()
        assert area.text == edited_text
        assert _live(area) == [label]
        assert bar.draft().sent_text() == expanded

        area.move_cursor(area.document.end)
        await pilot.press("enter")
        await wait_for(lambda: bool(app.submitted), pilot=pilot, description="edited labelled draft submitted")
        assert app.submitted[-1].text == expanded
        assert app.submitted[-1].draft.sent_text() == expanded


def _whole_labelled_draft() -> tuple[ChatDraft, str, str]:
    references, entry = EMPTY_REFERENCES.with_new("paste", _SIX_LINES)
    whole_text = f"lead\n[]\n[] {entry.label}\n[]\n{entry.label} tail"
    first_start = whole_text.index(entry.label)
    second_start = whole_text.index(entry.label, first_start + len(entry.label))
    whole_references = references.at(
        (
            ReferenceLabel(entry, first_start, first_start + len(entry.label)),
            ReferenceLabel(entry, second_start, second_start + len(entry.label)),
        )
    )
    return ChatDraft(whole_text, references=whole_references), whole_text, entry.label


@pytest.mark.asyncio
async def test_whole_draft_replacement_undo_redo_keeps_live_label_endpoints() -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        dense_text, dense_label = await _dense_labelled_draft(pilot, bar, area, 20)
        area.selection = Selection((2, 0), area.document.end)
        original_selection = area.selection
        whole_draft, whole_text, whole_label = _whole_labelled_draft()

        bar.replace_editor_draft(whole_draft, cursor_location=(3, 0))
        await pilot.pause()
        assert area.text == whole_text
        assert area.selection == Selection((3, 0), (3, 0))
        assert area.cursor_location == (3, 0)
        assert _live(area) == [whole_label, whole_label]
        assert _stylized_label_spans(area, 2) == [(3, 3 + len(whole_label))]
        assert _stylized_label_spans(area, 4) == [(0, len(whole_label))]

        area.action_undo()
        assert area.text == dense_text + dense_label
        assert area.selection == original_selection
        assert _live(area) == [dense_label]
        assert _stylized_label_spans(area, 19) == [(2, 2 + len(dense_label))]

        area.action_redo()
        assert area.text == whole_text
        assert _live(area) == [whole_label, whole_label]
        assert _stylized_label_spans(area, 2) == [(3, 3 + len(whole_label))]
        assert _stylized_label_spans(area, 4) == [(0, len(whole_label))]

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared app and helpers for chat-input reference-label tests."""

from __future__ import annotations

from textual.app import App, ComposeResult

from chrys.app.tui.widgets.chrome.input_bar import InputBar, _ChatTextArea
from chrys.foundation.text.draft_references import iter_reference_labels

_SIX_LINES = "def f():\n    return 1\n\nprint(f())\n# fifth\n# sixth"


class _LabelApp(App):
    def __init__(self) -> None:
        super().__init__()
        self.opened: list[InputBar.ReferenceOpened] = []
        self.submitted: list[InputBar.UserSubmitted] = []
        self.editors: list[InputBar.EditorRequested] = []

    def compose(self) -> ComposeResult:
        yield InputBar()

    def on_input_bar_reference_opened(self, event: InputBar.ReferenceOpened) -> None:
        self.opened.append(event)

    def on_input_bar_editor_requested(self, event: InputBar.EditorRequested) -> None:
        self.editors.append(event)

    def on_input_bar_user_submitted(self, event: InputBar.UserSubmitted) -> None:
        self.submitted.append(event)


def _parts(app: _LabelApp) -> tuple[InputBar, _ChatTextArea]:
    input_bar = app.query_one(InputBar)
    return input_bar, input_bar.query_one("#chat-input", _ChatTextArea)


def _live(text_area: _ChatTextArea) -> list[str]:
    return [
        text_area.text[label.start : label.end] for label in iter_reference_labels(text_area.text, text_area.references)
    ]

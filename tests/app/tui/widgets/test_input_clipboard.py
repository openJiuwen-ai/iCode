# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Ordinary clipboard behavior for labels in the chat input: export, cut and paste."""

from __future__ import annotations

import asyncio
import re
from dataclasses import replace
from pathlib import Path
from types import ModuleType
from typing import ClassVar

import pytest
from textual.events import Paste
from textual.widgets.text_area import Selection

import chrys.app.tui.widgets.chrome.draft_text_area as draft_text_area_module
from chrys.app.tui import clipboard
from chrys.app.tui.behaviors.insert_clipboard import INSERT_CLIPBOARD_BINDINGS, copy_with_insert
from chrys.app.tui.clipboard import wait_for_clipboard
from chrys.app.tui.screens.main.event_handlers import _with_image_paths
from chrys.app.tui.widgets.chrome.input_bar import InputBar, _ChatTextArea
from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft
from chrys.app.tui.widgets.editor import MESSAGE_EDITOR_MAX_CHARACTERS
from chrys.foundation import platform as platform_helpers
from chrys.foundation.text.draft_references import EMPTY_REFERENCES, DraftReference, ReferenceLabel
from chrys.foundation.text.mentions import format_file_mention, iter_mention_tokens
from chrys.foundation.text.tokenizer import MixedLanguageTokenizer
from tests.app.tui.widgets._input_reference_helpers import _SIX_LINES, _LabelApp, _live, _parts
from tests.support.secure_files import plant_owner_only_bytes
from tests.support.toasts import shown_toasts
from tests.support.tui_helpers import click_when_settled, png_bytes
from tests.support.waiting import wait_for

_OTHER_SIX = "def g():\n    return 2\n\nprint(g())\n# fifth\n# sixth"


def _set_live_label(bar: InputBar, area: _ChatTextArea, content: str, *, copies: int = 1) -> tuple[DraftReference, str]:
    """Give the composer an active paste label for *content*, bound at *copies* occurrences."""
    references, entry = EMPTY_REFERENCES.with_new("paste", content)
    text = entry.label * copies
    spans = tuple(
        ReferenceLabel(entry, index * len(entry.label), (index + 1) * len(entry.label)) for index in range(copies)
    )
    bar.set_draft(ChatDraft(text, references=references.at(spans)))
    area.focus()
    area.select_all()
    return entry, entry.label


def _clipboard_platform(monkeypatch: pytest.MonkeyPatch, os_name: str) -> ModuleType:
    """Let only the clipboard adapter see *os_name*, keeping the real platform untouched."""
    platform = clipboard.platform_helpers
    shadow = ModuleType(platform.__name__)
    shadow.__dict__.update(platform.__dict__)
    info = replace(platform.get_platform(), os_name=os_name)
    shadow.get_platform = lambda: info
    monkeypatch.setattr(clipboard, "platform_helpers", shadow)
    return shadow


def _reject_terminal_and_host(monkeypatch: pytest.MonkeyPatch, app: _LabelApp) -> None:
    def reject_terminal(_text: str) -> None:
        raise OSError

    def reject_host(_text: str) -> None:
        raise OSError

    _clipboard_platform(monkeypatch, "linux")
    monkeypatch.setattr(clipboard, "_clipboard_frontend", lambda: "terminal")
    monkeypatch.setattr(app, "copy_to_clipboard", reject_terminal)
    monkeypatch.setattr(clipboard, "clipboard_copy", reject_host)


def _ssh_host_clipboard(
    monkeypatch: pytest.MonkeyPatch, *, host_text: str = "stale server clipboard text"
) -> dict[str, object]:
    writes: list[str] = []
    reads: list[str] = []
    store: dict[str, object] = {"text": host_text, "writes": writes, "reads": reads}
    shadow = _clipboard_platform(monkeypatch, "macos")

    def write_host(text: str) -> None:
        writes.append(text)
        store["text"] = text

    def read_host() -> str:
        reads.append("text")
        return str(store["text"])

    monkeypatch.setattr(clipboard, "clipboard_copy", write_host)
    monkeypatch.setattr(shadow, "clipboard_paste", read_host)
    monkeypatch.setenv("SSH_CONNECTION", "client 123 server 22")
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    return store


def _capture_terminal(monkeypatch: pytest.MonkeyPatch, app: _LabelApp) -> list[str]:
    writes: list[str] = []
    monkeypatch.setattr(app, "copy_to_clipboard", writes.append)
    return writes


def _ab_labelled_draft(bar: InputBar, area: _ChatTextArea) -> tuple[str, str]:
    """Give the composer live paste A and quote B; return A's text and what remains after A is cut."""
    references, paste_entry = EMPTY_REFERENCES.with_new("paste", _SIX_LINES)
    references, quote_entry = references.with_new("quote", "said")
    a_text = f"{paste_entry.label} A"
    b_text = f"B {quote_entry.label}"
    text = f"{a_text} | {b_text}"
    quote_start = text.index(quote_entry.label)
    spans = (
        ReferenceLabel(paste_entry, 0, len(paste_entry.label)),
        ReferenceLabel(quote_entry, quote_start, quote_start + len(quote_entry.label)),
    )
    bar.set_draft(ChatDraft(text, references=references.at(spans)))
    area.focus()
    return a_text, f" | {b_text}"


async def _copy_by_entry(pilot, area: _ChatTextArea, entry: str) -> None:
    if entry == "ctrl-c":
        await pilot.press("ctrl+c")
    elif entry == "ctrl-insert":
        await pilot.press("ctrl+insert")
    elif entry == "ctrl-x":
        await pilot.press("ctrl+x")
    else:
        content = area.content_region
        offset = (content.x - area.region.x + 3, content.y - area.region.y)
        await click_when_settled(pilot, area, offset=offset, button=3)


class _CopyWithInsertLabelApp(_LabelApp):
    """Chat input host with the app-level Ctrl+Insert fallback."""

    BINDINGS: ClassVar[list] = [*INSERT_CLIPBOARD_BINDINGS]

    def action_copy_with_insert(self) -> None:
        copy_with_insert(self)


@pytest.mark.asyncio
@pytest.mark.parametrize("entry", ["ctrl-c", "right-click", "ctrl-insert", "ctrl-x"])
async def test_every_copy_entry_expands_mixed_active_labels_in_order(entry: str, copied_clipboard: list[str]) -> None:
    app = _LabelApp()
    async with app.run_test(size=(120, 40)) as pilot:
        bar, area = _parts(app)
        area.focus()
        area.insert("A ")
        await area._on_paste(Paste(_SIX_LINES))
        area.insert(" B ")
        assert area.insert_reference("quote", "said\n# heading") is not None
        area.insert(" C ")
        assert area.insert_reference("image", "/tmp/shot.png") is not None
        area.move_cursor(area.document.end)
        area.insert(" D")
        mention = format_file_mention("/tmp/shot.png")
        expected = f"A {_SIX_LINES} B \n> said\n> # heading\n\n  C {mention}  D"
        assert bar.draft().sent_text() == expected
        before = bar.draft()
        area.select_all()
        before_selection = area.selection
        await pilot.pause()

        await _copy_by_entry(pilot, area, entry)
        await wait_for_clipboard(app)
        assert copied_clipboard == [expected]
        assert app.clipboard == expected
        assert not shown_toasts(app)

        if entry == "ctrl-x":
            assert area.text == ""
            await pilot.press("ctrl+z")
            assert area.selection == before_selection
            assert bar.draft() == before
            assert _live(area) == ["[Pasted text #1 +5 lines]", "[Quote #1]", "[Image #1]"]
        else:
            assert bar.draft() == before
            if entry == "right-click":
                assert area.selected_text == ""


@pytest.mark.asyncio
async def test_copy_expands_only_selected_active_labels_and_keeps_same_name_literals(
    copied_clipboard: list[str],
) -> None:
    app = _LabelApp()
    async with app.run_test(size=(120, 40)) as pilot:
        bar, area = _parts(app)
        area.focus()
        area.insert("head ")
        await area._on_paste(Paste(_SIX_LINES))
        area.insert(" mid [Pasted text #1 +5 lines] ")
        assert area.insert_reference("quote", "said") is not None
        area.insert(" [Quote #9] tail ")
        text = area.text
        literal = "[Pasted text #1 +5 lines]"
        literal_start = text.index("mid ") + len("mid ")
        literal_end = literal_start + len(literal)
        expected = f"head {_SIX_LINES} mid {literal} \n> said\n\n  [Quote #9] tail "
        area.select_all()
        await pilot.press("ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard[-1] == expected
        assert bar.draft().sent_text() == expected.strip()

        area.selection = Selection((0, literal_start), (0, literal_end))
        await pilot.press("ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard[-1] == literal

        active_start = text.index(literal)
        area.selection = Selection((0, active_start), (0, active_start + len(literal)))
        await pilot.press("ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard[-1] == _SIX_LINES
        assert not shown_toasts(app)


@pytest.mark.asyncio
async def test_copying_label_after_leading_space_preserves_sent_separators_through_paste_folding(
    monkeypatch: pytest.MonkeyPatch, copied_clipboard: list[str]
) -> None:
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    monkeypatch.setattr(
        platform_helpers,
        "clipboard_paste",
        lambda: copied_clipboard[-1] if copied_clipboard else "",
    )
    quote = "q" * 801
    app = _LabelApp()
    async with app.run_test(size=(120, 40)) as pilot:
        bar, area = _parts(app)
        area.focus()
        area.insert(" ")
        assert area.insert_reference("quote", quote) is not None
        area.insert("revise")
        assert area.text == " [Quote #1] revise"
        assert _live(area) == ["[Quote #1]"]
        await pilot.press("home", "shift+right")
        assert area.selected_text == "[Quote #1]"
        direct_sent = bar.draft().sent_text()
        assert direct_sent == f"> {quote}\n\n revise"

        await pilot.press("ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard == [f"> {quote}\n\n"]
        assert app.clipboard == f"> {quote}\n\n"
        await pilot.press("ctrl+v")

        assert _live(area) == ["[Pasted text #1 +2 lines]"]
        assert bar.draft().sent_text() == direct_sent
        await pilot.press("enter")
        assert [event.text for event in app.submitted] == [direct_sent]


@pytest.mark.asyncio
@pytest.mark.parametrize("ssh", [False, True], ids=["local", "ssh"])
@pytest.mark.parametrize("action", ["copy", "cut"])
@pytest.mark.parametrize("scenario", ["quote-body", "quote-trailing-space", "image-adjacent", "image-spaced"])
async def test_label_only_copy_and_paste_keeps_the_sent_spacing(
    scenario: str,
    action: str,
    ssh: bool,
    monkeypatch: pytest.MonkeyPatch,
    copied_clipboard: list[str],
) -> None:
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    store = _ssh_host_clipboard(monkeypatch) if ssh else None
    if not ssh:
        monkeypatch.setattr(
            platform_helpers,
            "clipboard_paste",
            lambda: copied_clipboard[-1] if copied_clipboard else "",
        )
    app = _LabelApp()
    async with app.run_test(size=(120, 40)) as pilot:
        bar, area = _parts(app)
        area.focus()
        if scenario.startswith("quote"):
            assert area.insert_reference("quote", "old plan") is not None
            if scenario == "quote-body":
                area.insert("revise")
                expected = "> old plan\n\n revise"
                copied = "> old plan\n\n"
            else:
                area.insert("  ")
                expected = "> old plan"
                copied = "> old plan"
            await pilot.press("home", "shift+right")
            selected = "[Quote #1]"
        else:
            area.insert("see ")
            assert area.insert_reference("image", "/tmp/a.png") is not None
            area.insert("revise")
            if scenario == "image-adjacent":
                await pilot.press("home", "right", "right", "right", "delete")
                assert area.text == "see[Image #1] revise"
                await pilot.press("home", "right", "right", "right", "shift+right")
                copied = ' @"/tmp/a.png"'
            else:
                assert area.text == "see [Image #1] revise"
                await pilot.press("home", "right", "right", "right", "right", "shift+right")
                copied = '@"/tmp/a.png"'
            expected = 'see @"/tmp/a.png" revise'
            selected = "[Image #1]"

        terminal = _capture_terminal(monkeypatch, app) if ssh else None
        direct_sent = bar.draft().sent_text()
        assert direct_sent == expected
        assert area.selected_text == selected
        assert _live(area) == [selected]
        before_text = area.text

        await pilot.press("ctrl+c" if action == "copy" else "ctrl+x")
        await wait_for_clipboard(app)
        assert (terminal if ssh else copied_clipboard) == [copied]
        assert app.clipboard == copied
        if action == "cut":
            assert area.text == before_text.replace(selected, "", 1)
        await pilot.press("ctrl+v")

        assert bar.draft().sent_text() == direct_sent
        if scenario != "quote-trailing-space":
            assert area.text == direct_sent
        if scenario.startswith("image"):
            assert [token.value for token in iter_mention_tokens(bar.draft().sent_text())] == ["/tmp/a.png"]
        await pilot.press("enter")
        assert [event.text for event in app.submitted] == [direct_sent]
        if ssh:
            assert store is not None
            assert store["writes"] == []
            assert store["reads"] == []


@pytest.mark.asyncio
async def test_cut_then_paste_twice_in_the_same_composer_pastes_ordinary_text_twice(
    monkeypatch: pytest.MonkeyPatch, copied_clipboard: list[str]
) -> None:
    app = _LabelApp()
    async with app.run_test(size=(120, 40)) as pilot:
        bar, area = _parts(app)
        area.focus()
        area.insert("head ")
        await area._on_paste(Paste(_SIX_LINES))
        assert area.insert_reference("quote", "said") is not None
        area.move_cursor(area.document.end)
        area.insert(" tail")
        expected = bar.draft().sent_text()
        assert _SIX_LINES in expected and "> said" in expected

        area.select_all()
        await pilot.press("ctrl+x")
        await wait_for_clipboard(app)
        assert copied_clipboard == [expected]
        assert area.text == "" and _live(area) == []

        monkeypatch.setattr(platform_helpers, "clipboard_paste", lambda: copied_clipboard[-1])
        await pilot.press("ctrl+shift+v")
        labels = _live(area)
        assert len(labels) == 1 and labels[0].startswith("[Pasted text #")
        assert (area.references.entries[-1].kind, area.references.entries[-1].content) == ("paste", expected)
        assert bar.draft().sent_text() == expected

        await pilot.press("ctrl+shift+v")
        labels = _live(area)
        assert len(labels) == 2
        assert labels[1] != labels[0]
        assert all(label.startswith("[Pasted text #") for label in labels)
        assert re.sub(r"#\d+", "#N", labels[0]) == re.sub(r"#\d+", "#N", labels[1])
        assert [(e.kind, e.content) for e in area.references.entries[-2:]] == [("paste", expected)] * 2
        assert bar.draft().sent_text() == expected + expected
        await pilot.press("enter")
        assert [event.text for event in app.submitted] == [expected + expected]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("entry", "app_type"),
    [
        ("ctrl-c", _LabelApp),
        ("ctrl-insert", _CopyWithInsertLabelApp),
        ("ctrl-x", _LabelApp),
        ("right-click", _LabelApp),
    ],
)
async def test_failed_copy_preserves_selection_draft_and_previous_clipboard(
    monkeypatch: pytest.MonkeyPatch,
    copied_clipboard: list[str],
    entry: str,
    app_type: type[_LabelApp],
) -> None:
    app = app_type()
    async with app.run_test(size=(120, 40)) as pilot:
        bar, area = _parts(app)
        area.focus()
        await area._on_paste(Paste(_SIX_LINES))
        assert area.insert_reference("quote", "said") is not None
        area.select_all()
        before_draft = bar.draft()
        before_selection = area.selection
        app._clipboard = "old value"
        _reject_terminal_and_host(monkeypatch, app)

        await _copy_by_entry(pilot, area, entry)
        await pilot.pause()

        assert copied_clipboard == []
        assert app._clipboard == "old value"
        assert area.selection == before_selection
        assert area.text == before_draft.text
        assert _live(area) == ["[Pasted text #1 +5 lines]", "[Quote #1]"]
        assert bar.draft() == before_draft
        messages = [str(toast.message) for toast in shown_toasts(app)]
        assert len(messages) == 1
        assert "Could not copy" in messages[0]


@pytest.mark.asyncio
async def test_copy_allows_more_than_the_cut_token_budget_and_cut_accepts_its_boundary(
    copied_clipboard: list[str],
) -> None:
    from chrys.app.tui.widgets.text_area import MESSAGE_EDITOR_PASTE_MAX_TOKENS

    assert MESSAGE_EDITOR_PASTE_MAX_TOKENS == 30_000
    accepted = "a" * 120_000
    refused = "a" * 120_004
    app = _LabelApp()
    async with app.run_test(size=(120, 40)) as pilot:
        bar, area = _parts(app)
        _entry, label = _set_live_label(bar, area, refused)
        area.select_all()
        await pilot.press("ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard == [refused]
        assert app.clipboard == refused
        assert bar.draft().sent_text() == refused
        assert not shown_toasts(app)

        before_draft = bar.draft()
        before_selection = area.selection
        app._clipboard = "previous"
        await pilot.press("ctrl+x")
        await pilot.pause()
        assert copied_clipboard == [refused]
        assert app.clipboard == "previous"
        assert area.text == label
        assert _live(area) == [label]
        assert bar.draft() == before_draft
        assert area.selection == before_selection
        messages = [str(toast.message) for toast in shown_toasts(app)]
        assert len(messages) == 1
        assert "30,000" in messages[0]

        _entry, accepted_label = _set_live_label(bar, area, accepted)
        await pilot.press("ctrl+x")
        await wait_for_clipboard(app)
        assert copied_clipboard == [refused, accepted]
        assert area.text == ""
        await pilot.press("ctrl+z")
        assert area.text == accepted_label
        assert bar.draft().sent_text() == accepted


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("action", "app_type"),
    [("copy", _LabelApp), ("insert", _CopyWithInsertLabelApp), ("cut", _LabelApp)],
    ids=["ctrl-c", "ctrl-insert", "ctrl-x"],
)
async def test_expanded_selection_over_the_editor_character_limit_is_refused_whole(
    action: str, app_type: type[_LabelApp], copied_clipboard: list[str]
) -> None:
    content = "a" * (MESSAGE_EDITOR_MAX_CHARACTERS + 1)
    app = app_type()
    async with app.run_test(size=(120, 40)) as pilot:
        bar, area = _parts(app)
        _entry, label = _set_live_label(bar, area, content)
        before = bar.draft()
        before_selection = area.selection
        app._clipboard = "previous value"
        if action == "copy":
            await pilot.press("ctrl+c")
        elif action == "insert":
            await pilot.press("ctrl+insert")
        else:
            await pilot.press("ctrl+x")
        await pilot.pause()

        assert copied_clipboard == []
        assert app.clipboard == "previous value"
        assert area.text == label
        assert _live(area) == [label]
        assert bar.draft() == before
        assert area.selection == before_selection
        messages = [str(toast.message) for toast in shown_toasts(app)]
        assert len(messages) == 1
        assert "500,000" in messages[0] and "30,000" not in messages[0]


@pytest.mark.asyncio
async def test_repeated_large_label_budget_counts_once_without_joining(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    content = "a" * 120_004
    references, entry = EMPTY_REFERENCES.with_new("paste", content)
    label = entry.label
    assert label == "[Pasted text #1]"
    text = label + label
    spans = (ReferenceLabel(entry, 0, len(label)), ReferenceLabel(entry, len(label), len(label) * 2))
    references = references.at(spans)
    calls: list[int] = []
    original = MixedLanguageTokenizer.count_token_units

    def counted(self: MixedLanguageTokenizer, piece: str) -> int:
        calls.append(len(piece))
        return original(self, piece)

    monkeypatch.setattr(draft_text_area_module.MixedLanguageTokenizer, "count_token_units", counted)
    app = _LabelApp()
    async with app.run_test(size=(120, 40)) as pilot:
        bar, area = _parts(app)
        bar.set_draft(ChatDraft(text, references=references))
        area.focus()
        area.select_all()
        before = bar.draft()
        app._clipboard = "previous"
        await pilot.press("ctrl+x")
        await pilot.pause()

        assert calls == [len(content)]
        assert area.text == text
        assert _live(area) == [label, label]
        assert bar.draft() == before
        assert app.clipboard == "previous"
        messages = [str(toast.message) for toast in shown_toasts(app)]
        assert len(messages) == 1
        assert "30,000" in messages[0]


@pytest.mark.asyncio
@pytest.mark.parametrize("cut", [True, False], ids=["cut", "copy"])
async def test_ssh_copy_or_cut_expands_labels_isolates_host_and_caches_expanded_text(
    cut: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = _ssh_host_clipboard(monkeypatch, host_text="the server clipboard had older text")
    app = _LabelApp()
    async with app.run_test(size=(120, 40)) as pilot:
        terminal = _capture_terminal(monkeypatch, app)
        bar, area = _parts(app)
        area.focus()
        area.insert("head ")
        await area._on_paste(Paste(_SIX_LINES))
        area.insert(" mid [Pasted text #1 +5 lines] ")
        assert area.insert_reference("quote", "said") is not None
        area.insert(" [Quote #9] tail ")
        assert area.insert_reference("image", "/tmp/shot.png") is not None
        area.move_cursor(area.document.end)
        area.insert(" end")
        literal = area.text
        expected = bar.draft().sent_text()
        live_before = _live(area)
        assert live_before == [
            "[Pasted text #1 +5 lines]",
            "[Quote #1]",
            "[Image #1]",
        ]
        assert expected.count(_SIX_LINES) == 1
        assert "mid [Pasted text #1 +5 lines]" in expected

        area.select_all()
        await pilot.press("ctrl+x" if cut else "ctrl+c")
        await wait_for_clipboard(app)
        assert terminal == [expected]
        assert app.clipboard == expected
        assert store["writes"] == []
        assert store["reads"] == []
        messages = [str(toast.message) for toast in shown_toasts(app)]
        assert messages == [
            "Saved expanded text to the in-app clipboard. System clipboard updates over SSH cannot be confirmed."
        ]
        if cut:
            assert area.text == ""
            assert _live(area) == []
            area.insert("tail")
            area.action_undo()
            assert area.text == ""
            area.action_undo()
            assert area.text == literal
            assert _live(area) == live_before
            assert bar.draft().sent_text() == expected
            area.action_redo()
            assert area.text == ""
            assert _live(area) == []
            area.action_redo()
            assert area.text == "tail"
        else:
            assert area.text == literal
            assert bar.draft().sent_text() == expected
            assert _live(area) == live_before

        bar.set_draft(ChatDraft(""))
        area.focus()
        area.move_cursor(area.document.end)
        await pilot.press("ctrl+shift+v")
        pasted_labels = _live(area)
        assert len(pasted_labels) == 1 and pasted_labels[0].startswith("[Pasted text #")
        pasted_entry = area.references.entries[-1]
        assert (pasted_entry.kind, pasted_entry.content) == ("paste", expected)
        assert bar.draft().sent_text() == expected
        await pilot.press("enter")
        assert [event.text for event in app.submitted] == [expected]


@pytest.mark.asyncio
@pytest.mark.parametrize("ssh", [True, False], ids=["ssh", "non-ssh"])
async def test_external_paste_keeps_registered_label_spellings_literal_for_ssh_and_local(
    ssh: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = _ssh_host_clipboard(monkeypatch) if ssh else None
    app = _LabelApp()
    async with app.run_test(size=(120, 40)) as pilot:
        bar, area = _parts(app)
        area.focus()
        await area._on_paste(Paste(_SIX_LINES))
        assert area.insert_reference("quote", "said") is not None
        area.move_cursor(area.document.end)
        area.insert(" existing [Pasted text #1 +5 lines] [Quote #9]")
        before_text = area.text
        expected_before = bar.draft().sent_text()
        live_before = _live(area)
        assert live_before == ["[Pasted text #1 +5 lines]", "[Quote #1]"]
        assert expected_before.count(_SIX_LINES) == 1
        assert expected_before.count("> said") == 1
        external = "prefix [Pasted text #1 +5 lines] middle [Quote #1] [Quote #9] suffix"
        if ssh:
            assert store is not None
            app._clipboard = external
        else:
            monkeypatch.setattr(platform_helpers, "clipboard_paste", lambda: external)
        await pilot.press("ctrl+shift+v")

        assert area.text == before_text + external
        assert _live(area) == live_before
        sent = bar.draft().sent_text()
        assert sent.count(_SIX_LINES) == 1
        assert sent.count("> said") == 1
        assert external in sent
        if ssh:
            assert store is not None
            assert store["writes"] == []
            assert store["reads"] == []
        await pilot.press("enter")
        assert [event.text for event in app.submitted] == [sent]


@pytest.mark.asyncio
async def test_ssh_positional_label_edits_undo_redo_and_submit(monkeypatch: pytest.MonkeyPatch) -> None:
    _ssh_host_clipboard(monkeypatch)
    app = _LabelApp()
    async with app.run_test(size=(120, 40)) as pilot:
        bar, area = _parts(app)
        area.focus()
        await area._on_paste(Paste(_SIX_LINES))
        label = area.text
        area.insert(f" same {label}")
        entry = area.references.entries[0]
        original = bar.draft().sent_text()
        new_content = _SIX_LINES + "\n# seventh"
        new_label = "[Pasted text #1 +6 lines]"
        bar.edit_paste(entry, new_content, start=0)
        assert area.text == f"{new_label} same {label}"
        assert _live(area) == [new_label]
        assert bar.draft().sent_text() == f"{new_content} same {label}"
        assert area.references.bound is not None

        area.action_undo()
        assert area.text == f"{label} same {label}"
        assert bar.draft().sent_text() == original
        area.action_redo()
        expected = f"{new_content} same {label}"
        assert bar.draft().sent_text() == expected
        await pilot.press("enter")
        assert [event.text for event in app.submitted] == [expected]


@pytest.mark.asyncio
@pytest.mark.parametrize("fail_b", [False, True], ids=["cut-b", "failed-copy-b"])
async def test_ssh_cut_expands_labels_and_failed_cut_keeps_cache_and_selection(
    fail_b: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = _ssh_host_clipboard(monkeypatch)
    app = _LabelApp()
    async with app.run_test(size=(120, 40)) as pilot:
        terminal = _capture_terminal(monkeypatch, app)
        bar, area = _parts(app)
        a_text, b_remainder = _ab_labelled_draft(bar, area)
        expected_a = _SIX_LINES + " A"
        area.selection = Selection((0, 0), (0, len(a_text)))
        await pilot.press("ctrl+x")
        await wait_for_clipboard(app)
        assert terminal == [expected_a]
        assert app.clipboard == expected_a
        assert store["writes"] == []
        assert store["reads"] == []
        assert area.text == b_remainder
        assert _live(area) == ["[Quote #1]"]
        assert any(
            "System clipboard updates over SSH cannot be confirmed." in str(toast.message)
            for toast in shown_toasts(app)
        )

        area.select_all()
        expected_b = bar.draft().sent_text()
        if fail_b:
            before_selection = area.selection

            def reject_terminal(_text: str) -> None:
                raise OSError("client terminal failed")

            with monkeypatch.context() as patch:
                patch.setattr(app, "copy_to_clipboard", reject_terminal)
                await pilot.press("ctrl+c")
                await pilot.pause()
                assert area.text == b_remainder
                assert area.selection == before_selection
                assert _live(area) == ["[Quote #1]"]
                assert app._clipboard == expected_a
                assert store["writes"] == []
                assert store["reads"] == []
                failed = [str(toast.message) for toast in shown_toasts(app) if "Could not copy" in str(toast.message)]
                assert len(failed) == 1
        else:
            await pilot.press("ctrl+x")
            await wait_for_clipboard(app)
            assert terminal == [expected_a, " " + expected_b]
            assert app.clipboard == " " + expected_b
            assert area.text == ""
            assert _live(area) == []
            assert store["writes"] == []
            assert store["reads"] == []

        await pilot.press("ctrl+shift+v")
        sent = bar.draft().sent_text()
        assert sent == (expected_a if fail_b else expected_b)
        await pilot.press("enter")
        assert [event.text for event in app.submitted] == [sent]


@pytest.mark.asyncio
@pytest.mark.parametrize("cut", [False, True], ids=["copy", "cut"])
async def test_ssh_expanded_utf8_cap_accepts_exact_65536_bytes(cut: bool, monkeypatch: pytest.MonkeyPatch) -> None:
    store = _ssh_host_clipboard(monkeypatch)
    content = "中" * (65_536 // 3) + "a"
    assert len(content.encode("utf-8")) == 65_536
    app = _LabelApp()
    async with app.run_test(size=(120, 40)) as pilot:
        terminal = _capture_terminal(monkeypatch, app)
        bar, area = _parts(app)
        _entry, label = _set_live_label(bar, area, content)
        area.select_all()
        await pilot.press("ctrl+x" if cut else "ctrl+c")
        await wait_for_clipboard(app)

        assert terminal == [content]
        assert app.clipboard == content
        assert store["writes"] == []
        assert store["reads"] == []
        assert any(
            "System clipboard updates over SSH cannot be confirmed." in str(toast.message)
            for toast in shown_toasts(app)
        )
        if cut:
            assert area.text == ""
            area.action_undo()
            assert area.text == label
        else:
            assert area.text == label


@pytest.mark.asyncio
@pytest.mark.parametrize("cut", [False, True], ids=["copy", "cut"])
async def test_ssh_expanded_utf8_cap_rejects_65537_bytes_preserving_state(
    cut: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = _ssh_host_clipboard(monkeypatch)
    content = "中" * (65_536 // 3) + "ab"
    assert len(content.encode("utf-8")) == 65_537
    app = _LabelApp()
    async with app.run_test(size=(120, 40)) as pilot:
        terminal = _capture_terminal(monkeypatch, app)
        bar, area = _parts(app)
        _entry, label = _set_live_label(bar, area, content)
        area.move_cursor(area.document.end)
        area.insert(" z")
        area.select_all()
        before_draft = bar.draft()
        before_selection = area.selection
        app._clipboard = "previous"
        await pilot.press("ctrl+x" if cut else "ctrl+c")
        await pilot.pause()

        assert terminal == []
        assert store["writes"] == []
        assert store["reads"] == []
        assert app._clipboard == "previous"
        assert area.text == label + " z"
        assert area.selection == before_selection
        assert bar.draft() == before_draft
        messages = [str(toast.message) for toast in shown_toasts(app)]
        assert messages == [
            (
                "Nothing was copied or cut because expanding the selected tags exceeds the 64 KiB terminal "
                "clipboard limit. Select smaller sections instead."
            )
        ]
        area.action_undo()
        assert area.text == label
        area.action_redo()
        assert area.text == label + " z"


@pytest.mark.asyncio
async def test_ssh_missing_driver_cut_preserves_draft_selection_cache_and_history(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _ssh_host_clipboard(monkeypatch)
    app = _LabelApp()
    async with app.run_test(size=(120, 40)) as pilot:
        bar, area = _parts(app)
        _entry, label = _set_live_label(bar, area, "said")
        area.move_cursor(area.document.end)
        area.insert(" z")
        area.select_all()
        before_draft = bar.draft()
        before_selection = area.selection
        app._clipboard = "previous"
        called: list[str] = []
        monkeypatch.setattr(app, "copy_to_clipboard", called.append)
        monkeypatch.setattr(clipboard, "_terminal_driver_available", lambda _app: False)
        await pilot.press("ctrl+x")
        await pilot.pause()

        assert called == []
        assert area.text == label + " z"
        assert area.selection == before_selection
        assert bar.draft() == before_draft
        assert app._clipboard == "previous"
        assert [str(toast.message) for toast in shown_toasts(app)] == [
            "Could not copy to the system clipboard. Please try again."
        ]
        area.action_undo()
        assert area.text == label
        area.action_redo()
        assert area.text == label + " z"


_PASTE_LABEL = "[Pasted text #1 +5 lines]"


@pytest.mark.asyncio
async def test_history_same_paste_between_drafts_restores_each_table_on_undo_and_redo(
    copied_clipboard: list[str],
) -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        history = "History"
        bar.add_to_history(history)
        area.focus()
        await area._on_paste(Paste(_SIX_LINES))
        original = bar.draft()
        original_entry = original.references.entries[0]
        assert area.text == _PASTE_LABEL

        await pilot.press("up")
        assert bar.value == history
        assert _live(area) == []
        area.move_cursor(area.document.end)
        await area._on_paste(Paste(_SIX_LINES))
        history_text = history + _PASTE_LABEL
        assert area.text == history_text
        history_draft = bar.draft()
        history_entry = history_draft.references.entries[0]
        assert history_entry == original_entry
        assert history_entry.identity is not original_entry.identity
        assert _live(area) == [_PASTE_LABEL]

        await pilot.press("down")
        assert bar.value == _PASTE_LABEL
        assert bar.draft().references.entries[0].identity is original_entry.identity
        assert _live(area) == [_PASTE_LABEL]

        await pilot.press("ctrl+z", "ctrl+z")
        assert (area.text, _live(area)) == (history_text, [_PASTE_LABEL])
        assert bar.draft().sent_text() == history + _SIX_LINES

        await pilot.press("ctrl+a", "ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard[-1] == history + _SIX_LINES

        await pilot.press("ctrl+y")
        assert area.text == ""
        assert bar.draft().sent_text() == ""
        await pilot.press("ctrl+y")
        assert (area.text, _live(area)) == (_PASTE_LABEL, [_PASTE_LABEL])
        assert bar.draft().sent_text() == _SIX_LINES
        bound = area.references.bound
        assert bound is not None and len(bound) == 1

        await pilot.press("ctrl+a", "ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard[-1] == _SIX_LINES

        await pilot.press("ctrl+z", "ctrl+z")
        assert area.text == history_text
        assert _live(area) == [_PASTE_LABEL]
        assert bar.draft().sent_text() == history + _SIX_LINES
        await pilot.press("enter")
        await wait_for(lambda: bool(app.submitted), pilot=pilot, description="history live paste submitted")
        assert [event.text for event in app.submitted] == [history + _SIX_LINES]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("tall", "second"),
    [(True, _SIX_LINES), (True, _OTHER_SIX), (False, _SIX_LINES)],
    ids=["tall-same", "tall-other", "short-same"],
)
async def test_redo_over_sent_draft_restores_next_table_before_paste(
    tall: bool, second: str, copied_clipboard: list[str]
) -> None:
    app = _LabelApp()
    async with app.run_test(size=(90, 30)) as pilot:
        bar, area = _parts(app)
        area.focus()
        await pilot.press("a")
        first_text = "a"
        if tall:
            await pilot.press(*(["shift+enter"] * 10))
            first_text = "a" + "\n" * 10
        await area._on_paste(Paste(_SIX_LINES))
        assert area.show_vertical_scrollbar is tall
        assert bar.draft().sent_text() == first_text + _SIX_LINES
        await pilot.press("enter")
        await wait_for(lambda: len(app.submitted) == 1, pilot=pilot, description="first draft submitted")
        assert app.submitted[0].text == first_text + _SIX_LINES
        assert bar.value == ""
        assert area.show_vertical_scrollbar is False

        await area._on_paste(Paste(second))
        second_draft = bar.draft()
        second_label = area.text
        second_entry = second_draft.references.entries[0]
        second_entries = tuple(entry.identity for entry in second_draft.references.entries)
        assert _live(area) == [second_label]
        assert bar.draft().sent_text() == second

        await pilot.press("ctrl+z", "ctrl+z")
        assert area.text == first_text + _PASTE_LABEL
        assert area.show_vertical_scrollbar is tall
        assert _live(area) == [_PASTE_LABEL]
        assert bar.draft().sent_text() == first_text + _SIX_LINES

        await pilot.press("ctrl+y")
        assert area.text == ""
        assert area.show_vertical_scrollbar is False
        assert tuple(entry.identity for entry in area.references.entries) == second_entries
        await pilot.press("ctrl+y")
        assert area.text == second_label
        assert _live(area) == [second_label]
        assert bar.draft().sent_text() == second
        bound = area.references.bound
        assert bound is not None and len(bound) == 1
        assert bound[0].reference is second_entry

        await pilot.press("ctrl+a", "ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard[-1] == second
        await pilot.press("enter")
        await wait_for(lambda: len(app.submitted) == 2, pilot=pilot, description="second draft submitted")
        assert app.submitted[-1].text == second


@pytest.mark.asyncio
async def test_ordinary_undo_redo_across_scrollbar_restores_labels_and_posts_changed() -> None:
    app = _LabelApp()
    async with app.run_test(size=(90, 30)) as pilot:
        bar, area = _parts(app)
        area.focus()
        await pilot.press("a", *(["shift+enter"] * 10))
        await area._on_paste(Paste(_SIX_LINES))
        before = bar.draft()
        label = before.references.get("paste", 1).label
        entry = before.references.entries[0]
        assert area.text == "a" + "\n" * 10 + label
        assert area.show_vertical_scrollbar is True
        assert _live(area) == [label]

        await pilot.press("ctrl+a", "backspace")
        assert area.text == ""
        assert area.show_vertical_scrollbar is False

        await pilot.press("ctrl+z")
        assert bar.value == before.text
        assert bar.draft().sent_text() == before.sent_text()
        assert bar.draft().references.entries[0].identity is entry.identity
        assert _live(area) == [label]
        assert area.show_vertical_scrollbar is True

        revision = bar.draft_revision
        await pilot.press("ctrl+y")
        assert bar.value == ""
        assert bar.draft_revision == revision + 1
        assert bar.draft().sent_text() == ""
        assert _live(area) == []
        assert area.show_vertical_scrollbar is False
        assert area.selection == Selection.cursor((0, 0))


@pytest.mark.asyncio
async def test_redo_history_insertion_keeps_table_grown_by_later_paste(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from chrys.app.tui.widgets.chrome import input_bar as input_bar_module

    monkeypatch.setattr(input_bar_module, "append_history", lambda *_args, **_kwargs: None)
    app = _LabelApp()
    async with app.run_test(size=(90, 30)) as pilot:
        bar, area = _parts(app)
        bar.add_to_history("history prompt")
        area.focus()
        await pilot.press("up")
        assert bar.value == "history prompt"
        assert not bar.draft().references

        await area._on_paste(Paste(_SIX_LINES))
        pasted = bar.draft()
        entry = pasted.references.entries[0]
        assert _live(area) == [entry.label]

        await pilot.press("ctrl+z")
        assert bar.value == "history prompt"
        assert _live(area) == []
        assert any(candidate.identity is entry.identity for candidate in area.references.entries)
        await pilot.press("ctrl+z")
        assert bar.value == ""
        await pilot.press("ctrl+y")
        assert bar.value == "history prompt"
        await pilot.press("ctrl+y")

        assert _live(area) == [entry.label]
        assert bar.draft().references.get("paste", 1).identity is entry.identity
        assert bar.draft().sent_text() == "history prompt" + entry.content


@pytest.mark.asyncio
async def test_whole_draft_write_same_value_new_identity_undo_redo_across_scrollbar() -> None:
    app = _LabelApp()
    async with app.run_test(size=(90, 30)) as pilot:
        bar, area = _parts(app)
        references_a, entry_a = EMPTY_REFERENCES.with_new("quote", "said")
        text = "a" + "\n" * 10 + entry_a.label
        start = len(text) - len(entry_a.label)
        draft_a = ChatDraft(text, references=references_a.at((ReferenceLabel(entry_a, start, len(text)),)))
        bar.set_draft(draft_a)
        area.focus()
        assert area.show_vertical_scrollbar is True
        assert _live(area) == [entry_a.label]
        area.history.clear()

        references_b, entry_b = EMPTY_REFERENCES.with_new("quote", "said")
        assert entry_b == entry_a and entry_b.identity is not entry_a.identity
        draft_b = ChatDraft(text, references=references_b.at((ReferenceLabel(entry_b, start, len(text)),)))
        bar.set_draft(draft_b)
        current = bar.draft()
        assert current == draft_b
        assert current.references.entries[0].identity is entry_b.identity
        assert area.show_vertical_scrollbar is True

        revision = bar.draft_revision
        await pilot.press("ctrl+z")
        assert bar.value == ""
        assert bar.draft_revision == revision + 1
        assert not bar.draft().references
        assert area.show_vertical_scrollbar is False
        assert area.selection == Selection.cursor((0, 0))
        revision = bar.draft_revision

        await pilot.press("ctrl+z")
        assert bar.value == text
        assert bar.draft_revision == revision + 1
        assert bar.draft().references.entries[0].identity is entry_a.identity
        assert _live(area) == [entry_a.label]
        assert area.show_vertical_scrollbar is True
        revision = bar.draft_revision

        await pilot.press("ctrl+y")
        assert bar.value == ""
        assert bar.draft_revision == revision + 1
        assert not bar.draft().references
        assert area.show_vertical_scrollbar is False
        revision = bar.draft_revision

        await pilot.press("ctrl+y")
        assert bar.value == text
        assert bar.draft_revision == revision + 1
        assert bar.draft().references.entries[0].identity is entry_b.identity
        assert _live(area) == [entry_b.label]
        assert area.show_vertical_scrollbar is True
        assert area.cursor_location == area.document.end


async def _prepare_image_restore(
    pilot,
    app: _LabelApp,
    bar: InputBar,
    area: _ChatTextArea,
    tmp_path: Path,
    copied_clipboard: list[str],
    *,
    first: str = _SIX_LINES,
    restore: bool = True,
) -> tuple[str, str, ChatDraft]:
    for name, color in (("real.png", (10, 20, 30)), ("first.png", (20, 30, 40))):
        await asyncio.to_thread(plant_owner_only_bytes, tmp_path / name, png_bytes(color))
    area.focus()
    await area._on_paste(Paste(first))
    first_label = area.text
    area.move_cursor(area.document.end)
    await area._on_paste(Paste("@real.png\n" + _SIX_LINES))
    second_label = area.text[len(first_label) :]
    assert area.text == first_label + second_label
    area.selection = Selection((0, 0), (0, len(first_label)))
    await pilot.press("ctrl+x")
    await wait_for_clipboard(app)
    assert copied_clipboard[-1] == first
    assert area.text == second_label
    claimed = bar.draft()
    bar.submit_input()
    await wait_for(lambda: bool(app.submitted), pilot=pilot, description="image restore draft submitted")
    assert bar.value == ""
    converted = _with_image_paths(claimed, tmp_path)
    assert converted.references.get("paste", 2).content == f"{tmp_path / 'real.png'}\n{_SIX_LINES}"
    if restore:
        assert bar.restore_draft(converted)
        await pilot.pause()
        assert area.text == second_label
    return first_label, second_label, converted


def _assert_bound_current(area: _ChatTextArea, converted: ChatDraft) -> tuple[ReferenceLabel, ...]:
    references = area.references
    assert references.bound is not None
    current = {entry.identity: entry for entry in references.entries}
    for span in references.bound:
        entry = current.get(span.reference.identity)
        assert entry is not None and entry is span.reference
        assert entry is converted.references.get(entry.kind, entry.number)
        assert area.text[span.start : span.end] == entry.label
    assert _live(area) == [area.text[span.start : span.end] for span in references.bound]
    return references.bound


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["copy", "cut", "submit"])
async def test_converted_image_paths_survive_undo_redo_replay_for_copy_cut_and_submit(
    action: str, tmp_path: Path, copied_clipboard: list[str]
) -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        first_label, second_label, converted = await _prepare_image_restore(
            pilot, app, bar, area, tmp_path, copied_clipboard
        )
        first_content = converted.references.get("paste", 1).content
        expected = converted.references.get("paste", 2).content
        await pilot.press("ctrl+z")
        assert area.text == first_label + second_label
        _assert_bound_current(area, converted)
        assert bar.draft().sent_text() == first_content + expected
        await pilot.press("ctrl+z")
        assert area.text == first_label
        await pilot.press("ctrl+y")
        assert area.text == first_label + second_label
        _assert_bound_current(area, converted)
        await pilot.press("ctrl+y")
        assert area.text == second_label
        bound = _assert_bound_current(area, converted)
        assert bound[0].reference is area.references.get("paste", 2) is converted.references.get("paste", 2)
        assert len(area.history.undo_stack) == 3 and len(area.history.redo_stack) == 0
        assert bar.draft().sent_text() == expected
        if action == "copy":
            await pilot.press("ctrl+a", "ctrl+c")
            await wait_for_clipboard(app)
            assert copied_clipboard[-1] == expected
            assert app.clipboard == expected
            assert area.selected_text == second_label
        elif action == "cut":
            await pilot.press("ctrl+a", "ctrl+x")
            await wait_for_clipboard(app)
            assert copied_clipboard[-1] == expected
            assert app.clipboard == expected
            assert area.text == ""
            assert _live(area) == []
            await pilot.press("ctrl+z")
            assert area.text == second_label
            assert area.references.bound is not None
            assert (
                area.references.bound[0].reference
                is area.references.get("paste", 2)
                is converted.references.get("paste", 2)
            )
            await pilot.press("ctrl+y")
            assert area.text == ""
        else:
            before = len(app.submitted)
            await pilot.press("enter")
            await wait_for(lambda: len(app.submitted) > before, pilot=pilot, description="converted draft submitted")
            event = app.submitted[-1]
            assert event.text == expected
            assert event.draft.sent_text() == expected
            assert event.draft.text == second_label
            refs = event.draft.references
            assert refs.bound is not None and len(refs.bound) == 1
            assert refs.bound[0].reference is refs.get("paste", 2) is converted.references.get("paste", 2)
            assert len(area.history.undo_stack) == 4
            area.action_undo()
            assert area.text == second_label
            _assert_bound_current(area, converted)


@pytest.mark.asyncio
async def test_undo_restores_removed_label_with_converted_content(tmp_path: Path, copied_clipboard: list[str]) -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        first_label, second_label, converted = await _prepare_image_restore(
            pilot, app, bar, area, tmp_path, copied_clipboard, first="@first.png\n" + _SIX_LINES
        )
        first_content = converted.references.get("paste", 1).content
        second_content = converted.references.get("paste", 2).content
        assert first_label == "[Pasted text #1 +6 lines]"
        assert first_content == f"{tmp_path / 'first.png'}\n{_SIX_LINES}"
        assert second_content == f"{tmp_path / 'real.png'}\n{_SIX_LINES}"

        await pilot.press("ctrl+z")
        assert area.text == first_label + second_label
        bound = _assert_bound_current(area, converted)
        assert len(bound) == 2
        assert bound[0].reference is area.references.get("paste", 1) is converted.references.get("paste", 1)
        assert bound[1].reference is area.references.get("paste", 2) is converted.references.get("paste", 2)
        expected = first_content + second_content
        assert bar.draft().sent_text() == expected
        await pilot.press("ctrl+a", "ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard[-1] == expected
        assert app.clipboard == expected
        assert len(area.history.undo_stack) == 2
        assert len(area.history.redo_stack) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["missing", "same_value_new_identity", "label_changed"])
async def test_replayed_removed_label_is_not_activated_for_incompatible_current_entry(
    case: str, tmp_path: Path, copied_clipboard: list[str]
) -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        first_label, second_label, converted = await _prepare_image_restore(
            pilot, app, bar, area, tmp_path, copied_clipboard, restore=False
        )
        references = converted.references
        first_entry = references.get("paste", 1)
        second_entry = references.get("paste", 2)
        assert first_entry is not None and second_entry is not None
        if case == "missing":
            current_first = None
            entries = (second_entry,)
        elif case == "same_value_new_identity":
            current_first = replace(first_entry, identity=object())
            entries = (current_first, second_entry)
        else:
            current_first = replace(first_entry, label="[Pasted text #1 +7 lines]")
            entries = (current_first, second_entry)
        restored = replace(converted, references=replace(references, entries=entries))
        assert bar.restore_draft(restored)
        await pilot.pause()
        await pilot.press("ctrl+z")
        assert area.text == first_label + second_label
        assert _live(area) == [second_label]
        assert bar.draft().sent_text() == first_label + second_entry.content
        bound = area.references.bound
        assert bound is not None and len(bound) == 1
        assert bound[0].reference is second_entry
        assert bound[0].start == len(first_label)
        assert area.references.get("paste", 1) is current_first
        await pilot.press("ctrl+a", "ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard[-1] == first_label + second_entry.content


@pytest.mark.asyncio
@pytest.mark.parametrize("cut", [False, True], ids=["copy", "cut"])
async def test_ssh_plain_selection_with_literal_label_is_not_capped_or_warned(
    cut: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = _ssh_host_clipboard(monkeypatch)
    app = _LabelApp()
    async with app.run_test(size=(120, 40)) as pilot:
        terminal = _capture_terminal(monkeypatch, app)
        bar, area = _parts(app)
        references, entry = EMPTY_REFERENCES.with_new("paste", _SIX_LINES)
        label = entry.label
        literal = f"literal {label} "
        remaining = 65_537 - len(literal.encode("utf-8"))
        selection_text = literal + "中" * (remaining // 3) + "a" * (remaining % 3)
        assert len(selection_text.encode("utf-8")) == 65_537
        text = f"{label} {selection_text}"
        area.focus()
        bar.set_draft(ChatDraft(text, references=references.at((ReferenceLabel(entry, 0, len(label)),))))
        assert _live(area) == [label]
        start = len(label) + 1
        area.selection = Selection(
            area.document.get_location_from_index(start),
            area.document.get_location_from_index(len(text)),
        )

        await pilot.press("ctrl+x" if cut else "ctrl+c")
        await wait_for_clipboard(app)

        assert terminal == [selection_text]
        assert app.clipboard == selection_text
        assert store["writes"] == []
        assert store["reads"] == []
        assert shown_toasts(app) == []
        if cut:
            assert area.text == f"{label} "
            area.action_undo()
            assert area.text == text
            assert _live(area) == [label]
        else:
            assert area.text == text
            assert _live(area) == [label]

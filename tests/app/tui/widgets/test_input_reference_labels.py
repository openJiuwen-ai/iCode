# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Image, quote and pasted-text labels in the chat input: one unit while editing, expanded when sent."""

from __future__ import annotations

import re
from pathlib import Path
from types import SimpleNamespace

import pytest
from textual.app import App, ComposeResult
from textual.events import Paste
from textual.widgets.text_area import Selection

from chrys.app.tui.clipboard import wait_for_clipboard
from chrys.app.tui.i18n import LocaleController
from chrys.app.tui.support import prompt_history
from chrys.app.tui.widgets.chrome import input_bar as input_bar_module
from chrys.app.tui.widgets.chrome.input_bar import InputBar, _ChatTextArea
from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft, ShortcutIntent
from chrys.foundation.config.settings import Settings
from chrys.foundation.text.draft_references import EMPTY_REFERENCES, ReferenceLabel
from chrys.foundation.text.mentions import format_file_mention
from tests.app.tui.widgets._input_reference_helpers import _SIX_LINES, _LabelApp, _live, _parts
from tests.support.toasts import shown_toasts
from tests.support.tui_helpers import click_when_settled, png_bytes
from tests.support.waiting import wait_for


@pytest.mark.asyncio
async def test_registering_a_quote_normalizes_its_line_endings_to_lf() -> None:
    app = _LabelApp()
    async with app.run_test():
        input_bar, text_area = _parts(app)

        assert input_bar.insert_reference("quote", "first\r\nsecond\rthird")

        assert text_area.references.entries[0].content == "first\nsecond\nthird"
        assert input_bar.draft().sent_text() == "> first\n> second\n> third"


@pytest.mark.asyncio
async def test_a_new_quote_lands_beside_the_label_the_cursor_was_put_inside() -> None:
    app = _LabelApp()
    async with app.run_test() as pilot:
        _input_bar, text_area = _parts(app)
        text_area.focus()
        assert text_area.insert_reference("quote", "first")
        text_area.move_cursor((0, 4))
        await pilot.pause()

        assert text_area.insert_reference("quote", "second")

        assert text_area.text == "[Quote #2] [Quote #1] "
        assert _live(text_area) == ["[Quote #2]", "[Quote #1]"]


@pytest.mark.asyncio
async def test_a_programmatic_insert_inside_a_label_goes_after_it() -> None:
    app = _LabelApp()
    async with app.run_test() as pilot:
        _input_bar, text_area = _parts(app)
        assert text_area.insert_reference("quote", "q")
        await pilot.pause()

        text_area.insert("x", (0, 4))

        assert text_area.text == "[Quote #1]x "
        assert _live(text_area) == ["[Quote #1]"]


@pytest.mark.asyncio
async def test_arrow_keys_step_over_a_label_as_one_unit() -> None:
    app = _LabelApp()
    async with app.run_test() as pilot:
        input_bar, text_area = _parts(app)
        input_bar.value = "a "
        text_area.focus()
        text_area.move_cursor((0, 2))
        assert text_area.insert_reference("quote", "q")
        text_area.move_cursor((0, 13))
        await pilot.pause()
        assert text_area.text == "a [Quote #1] "

        await pilot.press("left")
        assert text_area.cursor_location == (0, 12)
        await pilot.press("left")
        assert text_area.cursor_location == (0, 2)
        await pilot.press("right")
        assert text_area.cursor_location == (0, 12)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("cursor", "key", "left"),
    [((0, 13), "backspace", "hi  tail"), ((0, 3), "delete", "hi  tail"), ((0, 13), "ctrl+w", "hi  tail")],
    ids=["backspace-after", "delete-before", "delete-word-left"],
)
async def test_deleting_into_a_label_removes_all_of_it(cursor: tuple[int, int], key: str, left: str) -> None:
    app = _LabelApp()
    async with app.run_test() as pilot:
        input_bar, text_area = _parts(app)
        input_bar.value = "hi  tail"
        text_area.focus()
        text_area.move_cursor((0, 3))
        assert text_area.insert_reference("quote", "q")
        assert text_area.text == "hi [Quote #1] tail"
        text_area.move_cursor(cursor)
        await pilot.pause()

        await pilot.press(key)

        assert text_area.text == left
        assert _live(text_area) == []


@pytest.mark.asyncio
async def test_extending_a_selection_into_a_label_takes_the_whole_label() -> None:
    app = _LabelApp()
    async with app.run_test() as pilot:
        input_bar, text_area = _parts(app)
        text_area.focus()
        assert text_area.insert_reference("quote", "q")
        text_area.move_cursor((0, 10))
        await pilot.pause()

        await pilot.press("shift+left")

        assert text_area.selected_text == "[Quote #1]"
        await pilot.press("x")
        assert input_bar.value == "x "


@pytest.mark.asyncio
async def test_a_typed_label_nobody_registered_is_plain_text() -> None:
    app = _LabelApp()
    async with app.run_test() as pilot:
        input_bar, text_area = _parts(app)
        input_bar.value = "[Quote #1]"
        text_area.focus()
        text_area.move_cursor((0, 10))
        await pilot.pause()

        await pilot.press("left")
        assert text_area.cursor_location == (0, 9)
        await pilot.press("backspace")
        assert input_bar.value == "[Quote #]"


@pytest.mark.asyncio
async def test_a_sent_draft_numbers_the_next_messages_labels_from_one_again() -> None:
    app = _LabelApp()
    async with app.run_test() as pilot:
        input_bar, text_area = _parts(app)
        text_area.focus()
        assert text_area.insert_reference("quote", "a")
        assert text_area.insert_reference("quote", "b")
        await pilot.press("enter")
        await wait_for(lambda: bool(app.submitted), pilot=pilot, description="the draft was sent")
        assert input_bar.value == ""

        assert text_area.insert_reference("quote", "c")

        assert input_bar.value == "[Quote #1] "
        entry = text_area.references.get("quote", 1)
        assert entry is not None
        assert entry.content == "c"


@pytest.mark.asyncio
async def test_undo_after_emptying_the_draft_brings_its_label_back_live() -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        input_bar, text_area = _parts(app)
        text_area.focus()
        await text_area._on_paste(Paste(_SIX_LINES))

        await pilot.press("backspace")
        assert input_bar.value == ""
        text_area.action_undo()

        assert _live(text_area) == ["[Pasted text #1 +5 lines]"]
        assert input_bar.draft().sent_text() == _SIX_LINES


@pytest.mark.asyncio
async def test_undo_and_redo_of_the_only_paste_keep_its_label_live() -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)):
        input_bar, text_area = _parts(app)
        text_area.focus()
        await text_area._on_paste(Paste(_SIX_LINES))

        text_area.action_undo()
        assert input_bar.value == ""
        text_area.action_redo()

        assert input_bar.draft().sent_text() == _SIX_LINES


@pytest.mark.asyncio
async def test_cutting_a_whole_draft_and_pasting_it_back_folds_a_new_paste(
    copied_clipboard: list[str],
) -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        input_bar, text_area = _parts(app)
        text_area.focus()
        await text_area._on_paste(Paste(_SIX_LINES))

        text_area.select_all()
        text_area.action_cut()
        await wait_for_clipboard(app)
        assert input_bar.value == ""
        assert copied_clipboard == [_SIX_LINES]
        await text_area._on_paste(Paste(copied_clipboard[0]))
        new_label = "[Pasted text #2 +5 lines]"
        assert text_area.text == new_label
        assert _live(text_area) == [new_label]

        assert input_bar.draft().sent_text() == _SIX_LINES
        await pilot.press("enter")
        assert [event.text for event in app.submitted] == [_SIX_LINES]


@pytest.mark.asyncio
async def test_history_keeps_the_text_that_was_sent_and_no_labels(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Opt back in to the history file, kept under this test's own folder.
    monkeypatch.setattr(prompt_history, "get_platform", lambda: SimpleNamespace(config_dir=tmp_path))
    monkeypatch.delenv("CHRYS_HISTORY_DISABLE", raising=False)
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        input_bar, text_area = _parts(app)
        text_area.focus()
        text_area.insert("note ")
        await text_area._on_paste(Paste("a secret\nnever\nsent\nat all\nnot\nhere"))
        await pilot.press("backspace")
        assert input_bar.value == "note "
        assert text_area.insert_reference("quote", "kept")
        input_bar.submit_input()
        await wait_for(lambda: bool(app.submitted), pilot=pilot, description="draft submitted")
        input_bar.add_to_history(app.submitted[0].text)
        await input_bar.load_prompt_history(max_entries=10)

    assert prompt_history.load_history() == ["note \n> kept"]
    assert "secret" not in (tmp_path / "prompt_history.jsonl").read_text(encoding="utf-8")


@pytest.mark.asyncio
async def test_clicking_a_label_opens_what_it_stands_for(tmp_path: Path) -> None:
    image = tmp_path / "shot.png"
    image.write_bytes(png_bytes((10, 20, 30)))
    app = _LabelApp()
    async with app.run_test() as pilot:
        input_bar, text_area = _parts(app)
        input_bar.set_paste_cwd(str(tmp_path))
        text_area.focus()
        await text_area._on_paste(Paste(str(image)))
        await pilot.pause()
        assert input_bar.value == "[Image #1] "
        content = text_area.content_region
        offset = (content.x - text_area.region.x + 4, content.y - text_area.region.y)

        await click_when_settled(pilot, text_area, offset=offset)
        await wait_for(lambda: bool(app.opened), pilot=pilot, description="label click reported")

        opened = app.opened[0].reference
        assert (opened.kind, opened.number) == ("image", 1)
        assert Path(opened.content).resolve() == image.resolve()
        assert _live(text_area) == ["[Image #1]"]


@pytest.mark.asyncio
async def test_a_send_expands_labels_and_keeps_the_draft_for_hand_back(tmp_path: Path) -> None:
    image = tmp_path / "shot.png"
    image.write_bytes(png_bytes((10, 20, 30)))
    app = _LabelApp()
    async with app.run_test() as pilot:
        input_bar, text_area = _parts(app)
        input_bar.set_paste_cwd(str(tmp_path))
        input_bar.value = "why "
        text_area.focus()
        text_area.move_cursor((0, 4))
        await text_area._on_paste(Paste(str(image)))
        assert text_area.insert_reference("quote", "it failed")
        await pilot.pause()

        input_bar.submit_input()
        await wait_for(lambda: bool(app.submitted), pilot=pilot, description="draft submitted")

        sent = app.submitted[0]
        entry = sent.draft.references.get("image", 1)
        assert entry is not None
        assert sent.text == f"why {format_file_mention(entry.content)} \n> it failed"
        assert sent.draft.text == "why [Image #1] [Quote #1] "


@pytest.mark.asyncio
async def test_many_pasted_image_paths_stay_image_labels_and_never_fold(tmp_path: Path) -> None:
    images = []
    for index in range(70):
        image = tmp_path / f"shot{index}.png"
        image.write_bytes(png_bytes((10, 20, 30)))
        images.append(image)
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        input_bar, text_area = _parts(app)
        input_bar.set_paste_cwd(str(tmp_path))
        text_area.focus()
        await text_area._on_paste(Paste("\n".join(str(image) for image in images)))

        draft = input_bar.draft()
        assert [entry.kind for entry in draft.references.entries] == ["image"] * 70
        assert len(_live(text_area)) == 70
        await pilot.press("enter")
        await wait_for(lambda: bool(app.submitted), pilot=pilot, description="draft submitted")
        assert app.submitted[0].text.split() == [format_file_mention(str(image)) for image in images]


@pytest.mark.asyncio
async def test_history_brings_a_sent_message_back_as_the_text_it_sent() -> None:
    app = _LabelApp()
    async with app.run_test() as pilot:
        input_bar, text_area = _parts(app)
        text_area.focus()
        assert text_area.insert_reference("quote", "said")
        input_bar.submit_input()
        await wait_for(lambda: bool(app.submitted), pilot=pilot, description="draft submitted")
        input_bar.add_to_history(app.submitted[0].text)
        await pilot.pause()

        await pilot.press("up")

        assert input_bar.value == "> said"
        assert not text_area.references


@pytest.mark.asyncio
async def test_a_long_paste_folds_into_a_label_that_sends_the_text_where_it_stood() -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        input_bar, text_area = _parts(app)
        input_bar.value = "ab"
        text_area.focus()
        text_area.move_cursor((0, 1))
        await pilot.pause()

        await text_area._on_paste(Paste(_SIX_LINES))
        await text_area._on_paste(Paste("x" * 801))

        assert input_bar.value == "a[Pasted text #1 +5 lines][Pasted text #2]b"
        assert _live(text_area) == ["[Pasted text #1 +5 lines]", "[Pasted text #2]"]
        assert input_bar.draft().sent_text() == f"a{_SIX_LINES}{'x' * 801}b"


@pytest.mark.asyncio
async def test_a_short_paste_stays_text() -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        input_bar, text_area = _parts(app)
        text_area.focus()
        await pilot.pause()

        await text_area._on_paste(Paste("one\ntwo\nthree"))

        assert input_bar.value == "one\ntwo\nthree"
        assert not text_area.references


@pytest.mark.asyncio
async def test_a_pasted_text_label_is_one_unit_and_requests_the_editor() -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        input_bar, text_area = _parts(app)
        text_area.focus()
        await text_area._on_paste(Paste(_SIX_LINES))
        await pilot.pause()
        content = text_area.content_region
        offset = (content.x - text_area.region.x + 3, content.y - text_area.region.y)

        await click_when_settled(pilot, text_area, offset=offset)
        await wait_for(lambda: bool(app.editors), pilot=pilot, description="paste label requested editor")
        assert app.editors[0].reference_start == 0
        assert app.opened == []

        text_area.move_cursor((0, len(input_bar.value)))
        await pilot.press("backspace")
        assert input_bar.value == ""


@pytest.mark.asyncio
async def test_a_draft_handed_back_whole_keeps_its_labels_and_sent_text_comes_back_as_text() -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        input_bar, text_area = _parts(app)
        text_area.focus()
        await text_area._on_paste(Paste(_SIX_LINES))
        assert text_area.insert_reference("quote", "said")
        await pilot.pause()
        input_bar.submit_input()
        await wait_for(lambda: bool(app.submitted), pilot=pilot, description="draft submitted")
        submitted = app.submitted[0]

        # A send that is refused hands its draft back whole.
        assert input_bar.restore_draft(submitted.draft)
        assert input_bar.value == "[Pasted text #1 +5 lines] [Quote #1] "
        assert _live(text_area) == ["[Pasted text #1 +5 lines]", "[Quote #1]"]
        assert input_bar.draft().sent_text() == submitted.text

        # Text that was sent (a rollback, a returned injection) comes back as that text.
        input_bar.replace_draft("")
        assert input_bar.restore_draft(submitted.text)
        assert input_bar.value == f"{_SIX_LINES} \n> said"
        assert not text_area.references


_LABEL_SHAPED = re.compile(r"\[(?:Image|Quote|Pasted text) #[0-9]+(?: \+[0-9]+ lines)?\]")


def _dead(text_area: _ChatTextArea) -> list[str]:
    """Label-shaped text in the composer that stands for nothing."""
    live = set(_live(text_area))
    return [match.group(0) for match in _LABEL_SHAPED.finditer(text_area.text) if match.group(0) not in live]


@pytest.mark.asyncio
async def test_undo_never_brings_back_a_label_a_whole_draft_replacement_ended() -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        input_bar, text_area = _parts(app)
        input_bar.add_to_history("recalled prompt")
        text_area.focus()
        await text_area._on_paste(Paste(_SIX_LINES))
        await pilot.pause()

        await pilot.press("up")
        assert input_bar.value == "recalled prompt"
        for _ in range(3):
            text_area.action_undo()
            await pilot.pause()

        assert _dead(text_area) == []
        # A later paste numbered #1 again cannot take over the old label either.
        await text_area._on_paste(Paste("w\nx\ny\nz\nend\nlast"))
        text_area.action_undo()
        text_area.action_undo()
        assert _dead(text_area) == []


@pytest.mark.asyncio
async def test_label_text_inside_a_long_paste_is_sent_as_text() -> None:
    # One level, as Claude Code does: a copied draft pasted back long folds, its label text plain.
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        input_bar, text_area = _parts(app)
        text_area.focus()
        assert text_area.insert_reference("quote", "said")
        await pilot.pause()
        copied = text_area.text

        text_area.move_cursor((0, len(copied)))
        await text_area._on_paste(Paste(f"{copied}\n.\n.\n.\n.\n."))

        assert input_bar.draft().sent_text() == f"> said\n\n {copied}\n.\n.\n.\n.\n.".strip()


@pytest.mark.parametrize(
    ("typed", "shortcut", "sent"),
    [
        ("check !`echo ", True, False),
        ("check !`echo ", False, True),
        ("check !`echo x` and ", True, True),
    ],
    ids=["inside-a-shortcut-command", "not-a-shortcut-draft", "outside-the-command"],
)
@pytest.mark.asyncio
async def test_a_quote_inside_a_command_a_shortcut_runs_is_not_sent(typed: str, shortcut: bool, sent: bool) -> None:
    app = _LabelApp()
    async with app.run_test() as pilot:
        input_bar, text_area = _parts(app)
        text_area.focus()
        text_area.insert(typed)
        assert text_area.insert_reference("quote", "$(id)")
        text_area.insert("`" if typed.endswith("echo ") else "")
        if shortcut:
            text_area.set_draft_owner(ShortcutIntent("deploy", "", ""))
        await pilot.pause()
        draft = input_bar.draft()

        input_bar.submit_input()
        await pilot.pause()

        if sent:
            assert [event.text for event in app.submitted] == [draft.sent_text()]
        else:
            assert app.submitted == []
            assert input_bar.draft() == draft
            assert shown_toasts(app)


@pytest.mark.asyncio
async def test_a_quote_inside_a_command_a_paste_opens_is_not_sent() -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        input_bar, text_area = _parts(app)
        text_area.focus()
        await text_area._on_paste(Paste("one\ntwo\nthree\nfour\nfive\nrun !`echo "))
        assert text_area.insert_reference("quote", "$(id)")
        text_area.insert("`")
        text_area.set_draft_owner(ShortcutIntent("deploy", "", ""))
        await pilot.pause()

        input_bar.submit_input()
        await pilot.pause()

        assert app.submitted == []
        assert shown_toasts(app)


@pytest.mark.asyncio
async def test_an_insert_the_draft_refuses_keeps_the_undo_steps(monkeypatch: pytest.MonkeyPatch) -> None:
    class _Refusing(_ChatTextArea):
        refuse = False

        def _replace_via_keyboard(self, insert, start, end):  # type: ignore[no-untyped-def]
            return None if self.refuse else super()._replace_via_keyboard(insert, start, end)

    monkeypatch.setattr(input_bar_module, "_ChatTextArea", _Refusing)
    app = _LabelApp()
    async with app.run_test() as pilot:
        text_area = app.query_one(_Refusing)
        text_area.focus()
        await pilot.press("a", "b")
        assert text_area.insert_reference("quote", "first")
        text_area.refuse = True

        assert not text_area.insert_reference("quote", "second")

        assert text_area.references.get("quote", 2) is None
        text_area.refuse = False
        text_area.action_undo()
        assert text_area.text == "ab"


@pytest.mark.asyncio
async def test_labels_read_in_the_composers_language(copied_clipboard: list[str]) -> None:
    class _ChineseApp(App):
        def __init__(self) -> None:
            self.locale_controller = LocaleController(Settings(locale="zh-Hans"))
            super().__init__()

        def compose(self) -> ComposeResult:
            yield InputBar()

    app = _ChineseApp()
    async with app.run_test(size=(100, 30)) as pilot:
        input_bar = app.query_one(InputBar)
        text_area = input_bar.query_one("#chat-input", _ChatTextArea)
        text_area.focus()
        assert text_area.insert_reference("quote", "said")
        await text_area._on_paste(Paste(_SIX_LINES))
        await pilot.pause()

        assert input_bar.value == "[引用 #1] [粘贴文本 #1 +5 行]"
        assert _live(text_area) == ["[引用 #1]", "[粘贴文本 #1 +5 行]"]
        text_area.selection = Selection(text_area.document.end, (0, len("[引用 #1] ")))
        await pilot.press("ctrl+insert")
        await wait_for_clipboard(app)
        assert copied_clipboard == [_SIX_LINES]
        assert input_bar.draft().sent_text() == f"> said\n\n {_SIX_LINES}"


def _label_colors(text_area: _ChatTextArea, row: int, label: str) -> set[object]:
    """The colors the label's cells are painted with on screen row *row*."""
    colors: set[object] = set()
    offset = 0
    start = text_area.document[row].index(label)
    for segment in text_area.render_line(row):
        end = offset + len(segment.text)
        if offset < start + len(label) and end > start and segment.style is not None:
            colors.add(segment.style.color)
        offset = end
    return colors


@pytest.mark.asyncio
async def test_a_label_keeps_its_color_on_the_cursor_line() -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        _input_bar, text_area = _parts(app)
        text_area.focus()
        assert text_area.insert_reference("quote", "first")
        text_area.insert("\n")
        assert text_area.insert_reference("quote", "second")
        await pilot.pause()
        assert text_area.highlight_cursor_line
        assert text_area.cursor_location[0] == 1
        label_color = text_area.get_component_rich_style("draft--reference", partial=False).color

        assert _label_colors(text_area, 0, "[Quote #1]") == {label_color}
        assert _label_colors(text_area, 1, "[Quote #2]") == {label_color}


@pytest.mark.asyncio
async def test_a_long_pasted_side_question_keeps_send_and_interrupt_available() -> None:
    """Folded side questions use the running Send action while Interrupt remains available."""
    from textual.widgets import Button

    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        input_bar, text_area = _parts(app)
        input_bar.agent_running = True
        text_area.focus()
        await text_area._on_paste(Paste("/btw " + "why " * 250))
        assert text_area.text.startswith("[Pasted text #1")

        await wait_for(
            lambda: input_bar.query_one("#running-send-btn", Button).display,
            pilot=pilot,
            description="the button offers Send for the side question",
        )
        assert str(input_bar.query_one("#running-send-btn", Button).label) == "Send"
        assert str(input_bar.query_one("#send-btn", Button).label) == "Interrupt"


@pytest.mark.asyncio
async def test_a_quote_is_capped_as_a_paste_of_the_same_text_is() -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        _input_bar, text_area = _parts(app)
        text_area._max_paste_tokens = 20
        long_text = "word " * 200
        await text_area._on_paste(Paste(long_text))
        pasted = text_area.text
        assert len(pasted) < len(long_text)
        text_area.clear()

        assert text_area.insert_reference("quote", long_text)
        await pilot.pause()

        quote = text_area.references.get("quote", 1)
        assert quote is not None
        assert quote.content == pasted


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("locale", "first", "literal"),
    [
        ("en", "[Pasted text #1 +5 lines]", "[Pasted text #2 +6 lines]"),
        ("zh-Hans", "[粘贴文本 #1 +5 行]", "[粘贴文本 #2 +6 行]"),
    ],
)
async def test_editing_a_paste_never_expands_a_neighboring_literal(
    locale: str, first: str, literal: str, copied_clipboard: list[str]
) -> None:
    app = _LabelApp()
    app.locale_controller = LocaleController(Settings(locale=locale))
    async with app.run_test(size=(120, 40)):
        bar, area = _parts(app)
        area.focus()
        suffix = f" literal {literal}"
        area.insert(first + suffix)
        area.selection = Selection((0, 0), (0, len(first)))
        await area._on_paste(Paste(_SIX_LINES))
        before = bar.draft()
        edited = _SIX_LINES + "\nseven"
        bar.edit_paste(area.references.entries[0], edited, start=0)
        assert bar.draft().sent_text() == edited + suffix
        area.select_all()
        area.action_copy()
        await wait_for_clipboard(app)
        assert copied_clipboard == [edited + suffix]
        area.action_undo()
        assert bar.draft() == before
        area.action_redo()
        assert bar.draft().sent_text() == edited + suffix
        area.action_undo()
        area.action_undo()
        assert bar.draft().sent_text() == first + suffix


@pytest.mark.asyncio
@pytest.mark.parametrize("partial", [False, True])
async def test_copy_after_undo_keeps_literal_text(partial: bool, copied_clipboard: list[str]) -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        _bar, area = _parts(app)
        area.focus()
        literal = "[Pasted text #1 +5 lines]"
        area.insert(literal)
        if partial:
            area.move_cursor((0, literal.index("1") + 1))
        else:
            area.select_all()
        area.action_delete_left()
        area.select_all()
        await area._on_paste(Paste(_SIX_LINES))
        area.action_undo()
        area.action_undo()
        assert area.text == literal
        await pilot.press("ctrl+a", "ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard == [literal]
        assert _bar.draft().sent_text() == literal
        area.action_redo()
        area.action_redo()
        await pilot.press("ctrl+a", "ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard == [literal, _SIX_LINES]


@pytest.mark.asyncio
async def test_typing_the_same_spelling_as_a_live_label_stays_text(copied_clipboard: list[str]) -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        area.focus()
        assert area.insert_reference("quote", "said")
        area.insert(" literal ")
        literal = "[Quote #1]"
        await pilot.press(*literal)
        assert bar.draft().sent_text() == f"> said\n\n  literal {literal}"
        area.select_all()
        await pilot.press("ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard == [bar.draft().sent_text()]
        assert literal in copied_clipboard[0]


@pytest.mark.asyncio
@pytest.mark.parametrize("target", ["literal", "live"])
async def test_pasting_a_copied_same_spelled_literal_keeps_it_literal(target: str, copied_clipboard: list[str]) -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        area.focus()
        await area._on_paste(Paste(_SIX_LINES))
        label = area.text
        await pilot.press(*["space" if char == " " else char for char in " " + label])
        area.selection = Selection((0, len(label) + 1), area.document.end)
        await pilot.press("ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard == [label]
        before = bar.draft().sent_text()
        assert before == f"{_SIX_LINES} {label}"

        if target == "literal":
            await area._on_paste(Paste(copied_clipboard[0]))
            submitted = before
            assert (area.text, _live(area), bar.draft().sent_text()) == (f"{label} {label}", [label], before)
        else:
            area.selection = Selection((0, 0), (0, len(label)))
            await area._on_paste(Paste(copied_clipboard[0]))
            submitted = f"{label} {label}"
            assert (area.text, _live(area), bar.draft().sent_text()) == (submitted, [], submitted)
            area.action_undo()
            assert (area.text, _live(area), bar.draft().sent_text()) == (submitted, [label], before)
            area.action_redo()
            assert (area.text, _live(area), bar.draft().sent_text()) == (submitted, [], submitted)

        await pilot.press("enter")
        assert [event.text for event in app.submitted] == [submitted]


@pytest.mark.asyncio
@pytest.mark.parametrize("append", [False, True], ids=["overwrite", "append"])
async def test_editing_a_paste_whose_new_label_matches_ordinary_text_keeps_it_literal_and_repastes_new(
    append: bool, copied_clipboard: list[str]
) -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        area.focus()
        await area._on_paste(Paste(_SIX_LINES))
        original = "[Pasted text #1 +5 lines]"
        assert area.text == original
        area.select_all()
        await pilot.press("ctrl+x")
        await wait_for_clipboard(app)
        assert copied_clipboard == [_SIX_LINES]
        await pilot.press("ctrl+z")
        assert area.text == original
        assert _live(area) == [original]

        grown = "[Pasted text #1 +6 lines]"
        area.move_cursor(area.document.end)
        await area._on_paste(Paste(grown))
        assert area.text == original + grown
        assert _live(area) == [original]

        edited = _SIX_LINES + "\nseven"
        bar.edit_paste(area.references.entries[0], edited, start=0)
        assert area.text == grown + grown
        assert _live(area) == [grown]
        assert bar.draft().sent_text() == edited + grown

        area.selection = Selection((0, len(grown)), area.document.end)
        await pilot.press("backspace")
        assert area.text == grown
        bar.edit_paste(area.references.entries[0], _SIX_LINES, start=0)
        assert area.text == original
        assert bar.draft().sent_text() == _SIX_LINES

        if append:
            area.move_cursor(area.document.end)
        else:
            area.select_all()
        await area._on_paste(Paste(copied_clipboard[0]))
        new_label = "[Pasted text #2 +5 lines]"
        expected = _SIX_LINES + (_SIX_LINES if append else "")
        expected_text = original + new_label if append else new_label
        expected_live = [original, new_label] if append else [new_label]
        assert area.text == expected_text
        assert _live(area) == expected_live
        assert bar.draft().sent_text() == expected
        await pilot.press("enter")
        assert [event.text for event in app.submitted] == [expected]


@pytest.mark.asyncio
async def test_a_trailing_unicode_line_separator_before_a_label_keeps_it_live(
    copied_clipboard: list[str],
) -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        area.focus()
        await area._on_paste(Paste(_SIX_LINES))
        label = area.text
        area.move_cursor((0, 0))
        await area._on_paste(Paste("abc\u2028"))

        assert area.text == "abc" + label
        assert _live(area) == [label]
        assert bar.draft().sent_text() == "abc" + _SIX_LINES
        area.action_undo()
        assert area.text == label
        assert _live(area) == [label]
        area.action_redo()
        assert area.text == "abc" + label
        assert _live(area) == [label]

        area.select_all()
        await pilot.press("ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard == ["abc" + _SIX_LINES]
        await pilot.press("enter")
        assert [event.text for event in app.submitted] == ["abc" + _SIX_LINES]


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["insert", "replace"])
async def test_comment_with_live_label_name_stays_literal(mode: str, copied_clipboard: list[str]) -> None:
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        area.focus()
        await area._on_paste(Paste(_SIX_LINES))
        paste_label = area.text
        if mode == "insert":
            assert bar.insert_reference("quote", "said", following_text=f"check {paste_label}") == "[Quote #1]"
            quote_label = "[Quote #1]"
            original_text = paste_label
            original_live = [paste_label]
        else:
            handle = bar.add_diff_quote("said", "old")
            assert handle is not None
            assert bar.replace_diff_comment(handle, "old", f"check {paste_label}") == "success"
            quote_label = handle.label
            original_text = f"{paste_label}\n{quote_label}\nold\n"
            original_live = [paste_label, quote_label]

        text = f"{paste_label}\n{quote_label}\ncheck {paste_label}\n"
        expected = f"{_SIX_LINES}\n> said\n\ncheck {paste_label}"
        assert area.text == text
        assert _live(area) == [paste_label, quote_label]
        assert bar.draft().sent_text() == expected

        area.action_undo()
        assert area.text == original_text
        assert _live(area) == original_live
        if mode == "replace":
            assert bar.diff_comment(handle) == "old"
        area.action_redo()
        assert area.text == text
        assert _live(area) == [paste_label, quote_label]
        assert bar.draft().sent_text() == expected
        if mode == "replace":
            assert bar.diff_comment(handle) == f"check {paste_label}"

        area.selection = Selection((0, 0), (0, len(paste_label)))
        await pilot.press("ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard == [_SIX_LINES]
        area.select_all()
        await pilot.press("ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard == [
            _SIX_LINES,
            f"{_SIX_LINES}\n> said\n\ncheck {paste_label}\n",
        ]
        await pilot.press("enter")
        assert [event.text for event in app.submitted] == [expected]


@pytest.mark.asyncio
async def test_file_completion_write_keeps_a_label_shaped_filename_literal(
    copied_clipboard: list[str],
) -> None:
    filename = "[Pasted text #1 +5 lines].md"
    mention = format_file_mention(filename, always_quote=False)
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        area.focus()
        await area._on_paste(Paste(_SIX_LINES))
        label = area.text
        await area._on_paste(Paste(" @"))
        assert area.text == f"{label} @"
        bar.replace_trigger_text("@", f"{mention} ")

        expected_text = f"{label} {mention} "
        expected = f"{_SIX_LINES} {mention}"
        assert area.text == expected_text
        assert _live(area) == [label]
        assert bar.draft().sent_text() == expected
        area.select_all()
        await pilot.press("ctrl+c")
        await wait_for_clipboard(app)
        assert copied_clipboard == [f"{_SIX_LINES} {mention} "]
        await pilot.press("enter")
        assert [event.text for event in app.submitted] == [expected]


def _count_document_offsets(area: _ChatTextArea) -> list[object]:
    document = area.document
    calls: list[object] = []
    for name in ("get_index_from_location", "get_location_from_index"):
        original = getattr(document, name)

        def counted(*args: object, _original=original) -> object:
            calls.append(args)
            return _original(*args)

        setattr(document, name, counted)
    return calls


@pytest.mark.asyncio
async def test_long_draft_cursor_paint_edit_and_label_delete_use_no_document_offsets() -> None:
    line_count = 20_000
    lines = [f"line {number}\n" for number in range(line_count)]
    lines[19_970] = "line [literal] 19970\n"
    text = "".join(lines)
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        bar.replace_editor_draft(ChatDraft(text), cursor_location=(line_count, 0))
        await wait_for(lambda: area.text == text, pilot=pilot, description="long draft imported")
        area.focus()
        await area._on_paste(Paste(_SIX_LINES))
        labels = _live(area)
        assert len(labels) == 1
        label = labels[0]
        assert area.text == text + label

        calls = _count_document_offsets(area)
        for _ in range(40):
            await pilot.press("up")
        assert area.cursor_location[0] == line_count - 40
        for _ in range(10):
            await pilot.press("q")
        assert area.text.count("q") == 10

        style = area.get_component_rich_style("draft--reference", partial=False)
        label_line = area.get_line(line_count)
        assert label_line.plain == label
        assert [(span.start, span.end) for span in label_line.spans if span.style == style] == [(0, len(label))]
        assert area.get_line(19_970).plain == "line [literal] 19970"

        area.selection = Selection((line_count, 0), (line_count, len(label)))
        await pilot.press("backspace")
        assert _live(area) == []
        assert label not in area.text
        for _ in range(10):
            await pilot.press("up")
        for _ in range(5):
            await pilot.press("y")
        assert calls == []


class _CountingLines(list[str]):
    reads = 0

    def __getitem__(self, index: object) -> str:
        type(self).reads += 1
        return super().__getitem__(index)  # type: ignore[index]


@pytest.mark.asyncio
async def test_dense_bracket_lines_after_undo_do_not_rescan_from_start() -> None:
    line_count = 20_000
    text = "[]" + "\n[]" * (line_count - 1)
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        bar.replace_editor_draft(ChatDraft(text), cursor_location=(line_count - 1, 2))
        await wait_for(lambda: area.text == text, pilot=pilot, description="dense draft imported")
        area.focus()
        await area._on_paste(Paste(_SIX_LINES))
        label = _live(area)[0]
        await pilot.press("x")
        area.action_undo()
        assert area.text == text + label
        counting = _CountingLines(area.document._lines)
        area.document._lines = counting
        _CountingLines.reads = 0

        for _ in range(40):
            area.action_cursor_up()
        first = _CountingLines.reads
        for _ in range(40):
            area.action_cursor_up()
        await pilot.pause()
        area.get_line(line_count - 1)
        assert first < line_count * 2
        assert _CountingLines.reads - first < line_count
        assert area.cursor_location[0] == line_count - 81


@pytest.mark.asyncio
async def test_label_index_follows_import_fields_same_length_newline_and_undo() -> None:
    references, entry = EMPTY_REFERENCES.with_new("quote", "said")
    text = f"$X\n{entry.label}\ntail"
    label_start = text.index(entry.label)
    references = references.at((ReferenceLabel(entry, label_start, label_start + len(entry.label)),))
    app = _LabelApp()
    async with app.run_test(size=(100, 30)) as pilot:
        bar, area = _parts(app)
        bar.set_draft(ChatDraft(text, fields=((0, 2),), references=references))
        await wait_for(lambda: area.text == text, pilot=pilot, description="draft with field imported")
        area.focus()
        assert _live(area) == [entry.label]
        assert area.prompt_fields == ((0, 2),)
        label_style = area.get_component_rich_style("draft--reference", partial=False)
        field_style = area.get_component_rich_style("draft--prompt-field", partial=False)

        def spans(row: int, style: object) -> list[tuple[int, int]]:
            return [(span.start, span.end) for span in area.get_line(row).spans if span.style == style]

        assert spans(0, field_style) == [(0, 2)]
        assert spans(1, label_style) == [(0, len(entry.label))]

        calls = _count_document_offsets(area)
        area.move_cursor((1, 0))
        await pilot.press("z")
        assert area.text == f"$X\nz{entry.label}\ntail"
        area.selection = Selection((1, 0), (1, 1))
        area._replace_via_keyboard("\n", (1, 0), (1, 1))
        assert area.text == f"$X\n\n{entry.label}\ntail"
        assert _live(area) == [entry.label]
        assert area.references.bound[0].start == label_start + 1
        assert spans(0, field_style) == [(0, 2)]
        assert spans(2, label_style) == [(0, len(entry.label))]
        area.move_cursor((2, 3))
        await pilot.pause()
        assert area.cursor_location == (2, len(entry.label))

        area.action_undo()
        assert area.text == f"$X\nz{entry.label}\ntail"
        assert _live(area) == [entry.label]
        assert spans(0, field_style) == [(0, 2)]
        assert spans(1, label_style) == [(1, 1 + len(entry.label))]
        area.action_redo()
        assert area.text == f"$X\n\n{entry.label}\ntail"
        assert _live(area) == [entry.label]
        assert spans(2, label_style) == [(0, len(entry.label))]

        area.selection = Selection((2, 0), (2, len(entry.label)))
        await pilot.press("backspace")
        assert _live(area) == []
        assert area.prompt_fields == ((0, 2),)
        assert calls == []

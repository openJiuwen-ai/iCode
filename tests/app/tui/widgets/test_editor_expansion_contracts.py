# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Whole-text editor ownership and the text actually delivered to a mock model."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from pathlib import Path

import pytest
from textual.app import App, ComposeResult

from chrys.app.tui.screens.dialogs.editor import EditorDialog
from chrys.app.tui.screens.dialogs.vision_unsupported import VisionUnsupportedDialog
from chrys.app.tui.util.git_branch import GitBranchMonitor
from chrys.app.tui.widgets.chrome.draft_editor import DraftEditor
from chrys.app.tui.widgets.chrome.input_bar import InputBar, _ChatTextArea
from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft, ShortcutIntent
from chrys.foundation.events import types as ev
from chrys.foundation.models.plugins import BindingRef, ComponentRef, ConsumerPath, ManagedComponentPin
from chrys.foundation.text.draft_references import EMPTY_REFERENCES, DraftReferences, iter_reference_labels
from chrys.foundation.text.mentions import format_file_mention
from tests.app.tui.screens.test_prompt_shortcut_send import MAIN_MODEL, mock_model, running_session, turn_finished
from tests.support.engines import AgentEngineFactory
from tests.support.secure_files import plant_owner_only_bytes
from tests.support.tui_helpers import click_when_settled, png_bytes
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for


@pytest.fixture(autouse=True)
def _no_preferences_or_branch_observers(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("chrys.app.tui.screens.main.screen.persist_editor_keymap", lambda _mode: None)
    monkeypatch.setattr(GitBranchMonitor, "_start_observer", lambda _monitor, _target: None)


class _OwnershipApp(App[None]):
    def compose(self) -> ComposeResult:
        yield InputBar()
        yield DraftEditor(
            draft=ChatDraft("original", owner=ShortcutIntent("fix", "Code", "model")),
            paste_cwd=str(Path.cwd()),
            clipboard_image_dir=None,
        )


@pytest.mark.asyncio
async def test_clearing_editor_then_typing_drops_the_shortcut_owner_without_reviving_it_on_undo() -> None:
    app = _OwnershipApp()
    async with app.run_test():
        bar = app.query_one(InputBar)
        editor = app.query_one(DraftEditor)
        area = bar.query_one(_ChatTextArea)
        bar.set_draft(editor.chat_draft())
        editor.clear()
        editor.insert("new text")
        assert editor.chat_draft().owner is None
        area.replace_draft(editor.chat_draft())

        assert area.draft_owner is None
        area.undo()
        assert area.text == "original"
        assert area.draft_owner is None
        area.redo()
        assert area.text == "new text"
        assert area.draft_owner is None


def _positional(text: str, references: DraftReferences) -> DraftReferences:
    """Bind the occurrences a non-SSH composer holds for *text*."""
    if references.bound is None:
        return references.at(tuple(iter_reference_labels(text, references)))
    return references


@pytest.fixture
def managed_owner() -> ShortcutIntent:
    pin = ManagedComponentPin(
        "user",
        "user",
        ComponentRef("acme/docs", "local", "shortcut/explain"),
        BindingRef("user", ConsumerPath("discovery:acme/docs:shortcut/explain")),
        "v1",
        "a" * 64,
        "gr_example",
        1,
        "generation",
    )
    return ShortcutIntent("explain", "", "", plugin_pin=pin, typed_text="/explain")


@pytest.mark.asyncio
async def test_managed_command_example_with_quote_is_literal(managed_owner: ShortcutIntent) -> None:
    app = _OwnershipApp()
    async with app.run_test():
        bar = app.query_one(InputBar)
        area = bar.query_one(_ChatTextArea)
        bar.set_draft(ChatDraft("Report !`echo ", owner=managed_owner))
        assert area.insert_reference("quote", "quoted")
        area.insert("`")
        assert bar._confirm_no_quote_in_command(bar.draft())


@pytest.mark.asyncio
@pytest.mark.parametrize("replacement", ["", "new text"])
async def test_editor_undo_restores_managed_text_with_its_owner(
    replacement: str, managed_owner: ShortcutIntent
) -> None:
    app = _OwnershipApp()
    async with app.run_test():
        bar = app.query_one(InputBar)
        area = bar.query_one(_ChatTextArea)
        original = ChatDraft("/help", owner=managed_owner)
        bar.set_draft(original)
        area.replace_draft(ChatDraft(replacement))
        area.undo()
        assert area.chat_draft() == original
        area.redo()
        assert area.chat_draft() == ChatDraft(replacement)


@pytest.mark.asyncio
async def test_managed_whole_write_round_trips_nonempty_and_empty_endpoints(
    managed_owner: ShortcutIntent,
) -> None:
    app = _OwnershipApp()
    async with app.run_test():
        bar = app.query_one(InputBar)
        area = bar.query_one(_ChatTextArea)
        source_owner = managed_owner
        target_owner = replace(managed_owner, typed_text="/explain target")
        bar.set_draft(ChatDraft("source", ((1, 5),), source_owner))
        area.history.clear()
        area.rewrite_draft(ChatDraft("target", ((0, 6),), target_owner))
        assert (area.text, area.prompt_fields, area.draft_owner) == ("target", ((0, 6),), target_owner)

        area.undo()
        assert (area.text, area.prompt_fields, area.draft_owner) == ("", (), None)
        area.undo()
        assert (area.text, area.prompt_fields, area.draft_owner) == ("source", ((1, 5),), source_owner)
        area.redo()
        assert (area.text, area.prompt_fields, area.draft_owner) == ("", (), None)
        area.redo()
        assert (area.text, area.prompt_fields, area.draft_owner) == ("target", ((0, 6),), target_owner)


@pytest.mark.asyncio
async def test_managed_whole_write_undo_redo_respects_a_cancelled_switch(
    managed_owner: ShortcutIntent,
) -> None:
    app = _OwnershipApp()
    async with app.run_test():
        bar = app.query_one(InputBar)
        area = bar.query_one(_ChatTextArea)
        bar.set_draft(ChatDraft("source", owner=managed_owner))
        area.history.clear()
        area.rewrite_draft(ChatDraft("target", owner=managed_owner))
        cancelled = replace(managed_owner, switch_dropped=True)
        area.set_draft_owner(cancelled)

        area.undo()
        area.undo()
        assert area.text == "source"
        assert area.draft_owner is not None and area.draft_owner.switch_dropped
        area.redo()
        area.redo()
        assert area.text == "target"
        assert area.draft_owner == cancelled


@pytest.mark.asyncio
async def test_managed_editor_replacement_undo_does_not_revive_a_cancelled_switch(
    managed_owner: ShortcutIntent,
) -> None:
    app = _OwnershipApp()
    async with app.run_test():
        bar = app.query_one(InputBar)
        area = bar.query_one(_ChatTextArea)
        bar.set_draft(ChatDraft("original", owner=managed_owner))
        area.history.clear()
        area.replace_draft(ChatDraft("edited", owner=managed_owner))
        cancelled = replace(managed_owner, switch_dropped=True)
        area.set_draft_owner(cancelled)

        area.undo()
        assert (area.text, area.draft_owner) == ("original", cancelled)
        area.redo()
        assert (area.text, area.draft_owner) == ("edited", cancelled)


@pytest.mark.asyncio
async def test_managed_editor_replacement_undo_does_not_revive_an_owner_dropped_on_refusal(
    managed_owner: ShortcutIntent,
) -> None:
    app = _OwnershipApp()
    async with app.run_test():
        bar = app.query_one(InputBar)
        area = bar.query_one(_ChatTextArea)
        bar.set_draft(ChatDraft("original", owner=managed_owner))
        area.history.clear()
        edited = ChatDraft("edited", owner=managed_owner)
        area.replace_draft(edited)
        area.leave_draft()
        assert bar.restore_draft(replace(edited, owner=None))

        area.undo()
        assert (area.text, area.draft_owner) == ("original", None)
        area.redo()
        assert (area.text, area.draft_owner) == ("edited", None)


@pytest.mark.asyncio
async def test_empty_editor_result_undo_restores_fields_and_labels_but_keeps_owner_ended() -> None:
    app = _OwnershipApp()
    async with app.run_test():
        bar = app.query_one(InputBar)
        area = bar.query_one(_ChatTextArea)
        references, entry = EMPTY_REFERENCES.with_new("paste", "first\nsecond")
        text = f"FIELD {entry.label}"
        original = ChatDraft(text, ((0, 5),), ShortcutIntent("fix", "Code", "model"), _positional(text, references))
        bar.set_draft(original)
        area.replace_draft(ChatDraft(""))
        assert area.draft_owner is None

        area.undo()
        assert area.chat_draft() == replace(original, owner=None)
        area.redo()
        assert area.text == ""
        assert area.prompt_fields == ()
        assert area.draft_owner is None


@pytest.mark.asyncio
async def test_folded_image_mention_refusal_restores_then_rewrites_paths_without_old_history(
    agent_engine: AgentEngineFactory, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from chrys.orchestration.engine.run.attachments import replace_image_mentions_with_paths
    from chrys.service.profiles.models.registry import ModelProfileRegistry

    image = tmp_path / "shot.png"
    await asyncio.to_thread(plant_owner_only_bytes, image, png_bytes((20, 30, 40)))
    models = ModelProfileRegistry()
    models.register(replace(mock_model(MAIN_MODEL, "Main"), vision=False))
    mention = format_file_mention(str(image))
    references, paste = EMPTY_REFERENCES.with_new("paste", f"look at {mention}")
    label = paste.label
    text = f"see {label}"
    fields = ((4, len(text)),)
    owner = ShortcutIntent("s", "Code", "model")
    draft = ChatDraft(text, fields, owner, references)
    converted_content = replace_image_mentions_with_paths(paste.content, tmp_path)
    assert converted_content != paste.content

    async with running_session(agent_engine, tmp_path, monkeypatch, models=models) as session:
        session.bar.set_draft(draft)
        await wait_for(lambda: session.bar.value == text, pilot=session.pilot, description="folded image draft ready")
        await session.pilot.press("enter")
        await session.pilot.press("enter")
        await wait_for(
            lambda: isinstance(session.app.screen, VisionUnsupportedDialog) and session.app.screen.is_mounted,
            pilot=session.pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="image refusal dialog shown",
        )
        restored = session.bar.draft()
        assert restored.text == text
        assert restored.fields == fields
        assert restored.owner == owner
        assert restored.references.entries == (paste,)
        assert restored.references.bound is not None
        assert [restored.text[x.start : x.end] for x in iter_reference_labels(restored.text, restored.references)] == [
            label
        ]

        await click_when_settled(session.pilot, "#vision-unsupported-use-paths")
        await wait_for(lambda: session.app.screen is session.main, pilot=session.pilot, description="rewrite returned")
        rewritten = session.bar.draft()
        assert rewritten.text == text
        assert rewritten.fields == ()
        assert rewritten.owner == owner
        assert rewritten.references.get("paste", paste.number).content == converted_content
        assert rewritten.sent_text() == f"see {converted_content}"

        await session.pilot.press("ctrl+z")
        await session.pilot.pause()
        assert session.chat.text == text
        assert session.bar.draft().fields == ()
        assert session.bar.draft().references.get("paste", paste.number).content == converted_content

        await session.pilot.press("!")
        await wait_for(lambda: session.chat.text == f"{text}!", pilot=session.pilot, description="suffix typed")
        await session.pilot.press("ctrl+z")
        await wait_for(lambda: session.chat.text == text, pilot=session.pilot, description="suffix undone")
        assert session.bar.draft().fields == ()
        assert session.bar.draft().references.get("paste", paste.number).content == converted_content
        await session.pilot.press("ctrl+z")
        await session.pilot.pause()
        assert session.chat.text == text

        await session.pilot.press("enter")
        await wait_for(
            lambda: bool(session.model.call_history),
            pilot=session.pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="path-rewritten draft reached model",
        )
        await turn_finished(session)
        submitted = session.seen.of(ev.UserMessage)[-1]
        assert submitted.text == f"see {converted_content}"
        messages, _options = session.model.call_history[-1]
        user = next(message for message in reversed(messages) if message.role == "user")
        assert user.contents[0].text == f"see {converted_content}"
        assert [content for content in user.contents if content.type == "data"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("vision", [False, True])
async def test_edited_expanded_quotes_and_image_reach_the_mock_model_in_their_send_form(
    agent_engine: AgentEngineFactory, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, vision: bool
) -> None:
    from chrys.service.profiles.models.registry import ModelProfileRegistry

    image = tmp_path / "shot.png"
    await asyncio.to_thread(plant_owner_only_bytes, image, png_bytes((20, 30, 40)))
    models = ModelProfileRegistry()
    models.register(replace(mock_model(MAIN_MODEL, "Main"), vision=vision))
    references = EMPTY_REFERENCES
    references, single = references.with_new("quote", "@do-not-attach.py !`do-not-run`")
    references, multi = references.with_new("quote", "first\n@also-inert.py !`still-inert`")
    references, picture = references.with_new("image", str(image))
    text = f"Review {single.label} {multi.label} {picture.label}"
    draft = ChatDraft(text, references=_positional(text, references))
    sending = (
        "Review \n> \\@do-not-attach.py \\!`do-not-run`\n\n \n"
        "> first\n> \\@also-inert.py \\!`still-inert`\n\n " + format_file_mention(str(image))
    )
    async with running_session(agent_engine, tmp_path, monkeypatch, models=models) as session:
        session.bar.set_draft(draft)
        await session.pilot.press("ctrl+o")
        await wait_for(
            lambda: isinstance(session.app.screen, EditorDialog) and session.app.screen.is_mounted,
            pilot=session.pilot,
            description="whole send text editor mounted",
        )
        editor = session.app.screen.query_one(DraftEditor)
        assert editor.text == sending
        editor.insert("!", editor.document.end)
        await session.pilot.press("ctrl+o")
        await wait_for(
            lambda: session.app.screen is session.main, pilot=session.pilot, description="edited send text saved"
        )
        assert session.bar.draft() == ChatDraft(sending + "!")
        await session.pilot.press("enter")
        if not vision:
            await wait_for(
                lambda: isinstance(session.app.screen, VisionUnsupportedDialog) and session.app.screen.is_mounted,
                pilot=session.pilot,
                timeout=ENGINE_TURN_TIMEOUT,
                description="text-only model image fallback",
            )
            await click_when_settled(session.pilot, "#vision-unsupported-use-paths")
            await wait_for(
                lambda: session.app.screen is session.main,
                pilot=session.pilot,
                description="image path fallback returned",
            )
            sending = sending.replace(format_file_mention(str(image)), str(image))
            assert session.bar.value == sending + "!"
            await session.pilot.press("enter")
        await wait_for(
            lambda: bool(session.model.call_history),
            pilot=session.pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="expanded draft reached the model",
        )
        await turn_finished(session)
        submitted = session.seen.of(ev.UserMessage)[-1]
        assert submitted.text == sending + "!"
        messages, _options = session.model.call_history[-1]
        user = next(message for message in reversed(messages) if message.role == "user")
        assert user.contents[0].text == sending + "!"
        image_contents = [content for content in user.contents if content.type == "data"]
        assert len(image_contents) == (1 if vision else 0)

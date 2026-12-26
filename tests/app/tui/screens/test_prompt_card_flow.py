# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Spec tests for the prompt-shortcut card in a real app: its lifetime with the draft, the ✕ button and name precedence."""

from __future__ import annotations

from contextlib import asynccontextmanager
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING

import pytest
from textual import events
from textual.widgets import Button
from textual.widgets.text_area import Selection

import chrys.app.tui.i18n as tui_i18n
from chrys.app.tui.app import ChrysApp
from chrys.app.tui.screens.dialogs.editor import EditorDialog, EditorDialogResult
from chrys.app.tui.screens.main.screen import MainScreen
from chrys.app.tui.widgets.chrome.draft_editor import DraftEditor
from chrys.app.tui.widgets.chrome.input_bar import ChatDraft, InputBar, _ChatTextArea
from chrys.app.tui.widgets.chrome.prompt_card import CardState, PromptCard
from chrys.app.tui.widgets.chrome.prompt_draft import ShortcutIntent
from chrys.app.tui.widgets.chrome.suggestion_list import SuggestionList
from chrys.app.tui.widgets.editor import EditorMode
from chrys.foundation.config.settings import Settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    AgentProfileSwitch,
    AgentRuntimeDetails,
    AgentRuntimeUpdated,
    ProfileSwitched,
    PromptShortcutRef,
    RuntimeSkillDetails,
    SessionOnlySwitch,
    SetModelProfile,
    UserMessage,
)
from chrys.foundation.models.plugins import BindingRef, ComponentRef, ConsumerPath, ManagedComponentPin
from chrys.foundation.platform import get_platform
from chrys.foundation.text.draft_references import iter_reference_labels
from chrys.foundation.text.mentions import format_file_mention
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import ModelProfile
from tests.app.tui.screens._prompt_flow_helpers import (
    _A_SIX_LINES,
    _TAG,
    _highlighted_row,
    _memory_clipboard,
    _ready,
    _Sent,
    _two_agent_registry,
    _type,
)
from tests.support.pilot_barrier import screen_is_settled
from tests.support.toasts import shown_toasts
from tests.support.tui_app_harness import SessionGenerationEngine, make_chrys_app
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import wait_for

if TYPE_CHECKING:
    from textual.pilot import Pilot

    from chrys.foundation.events.types import Event

_SECTION_COMMANDS = "System Commands"
_SECTION_SHORTCUTS = "Prompt Shortcuts"
_SECTION_SKILLS = "Loaded Skills"


@asynccontextmanager
async def _quote_shortcut_flow(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, template: str, *, ssh: bool = False):
    """Open the chat app on shortcut ``s`` with a live quote already typed after ``/s ``."""
    _global_shortcut("s", template)
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, sent = await _ready(pilot, monkeypatch)
        clipboard_text, host_writes, terminal_writes = _memory_clipboard(monkeypatch, app, ssh=ssh)
        await _type(pilot, "/s ")
        assert chat.insert_reference("quote", "Quoted body Q1") == "[Quote #1]"
        yield app, pilot, main, chat, sent, clipboard_text, host_writes, terminal_writes


def _global_shortcut(name: str, text: str) -> None:
    path = get_platform().config_dir / "shortcuts" / f"{name}.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _card(main: MainScreen) -> PromptCard:
    return main.query_one(PromptCard)


def _remove_button(main: MainScreen) -> Button:
    return main.query_one("#prompt-card-remove", Button)


async def _expand_with_card(pilot: Pilot, main: MainScreen, chat: _ChatTextArea, name: str, body: str) -> None:
    await _type(pilot, f"/{name} x")
    await pilot.press("tab")
    await wait_for(lambda: chat.text == f"{body}\n\nx", pilot=pilot, description="shortcut expanded")
    await wait_for(lambda: _card(main).state is not None, pilot=pilot, description="card shown")


class _Switches:
    """Records agent and model switches published on the app's bus."""

    def __init__(self) -> None:
        self.events: list[Event] = []

    async def __call__(self, event: Event) -> None:
        self.events.append(event)


async def _record_switches(bus: EventBus) -> _Switches:
    switches = _Switches()
    await bus.subscribe(AgentProfileSwitch, switches)
    await bus.subscribe(SetModelProfile, switches)
    await bus.subscribe(SessionOnlySwitch, switches)
    return switches


async def test_replacing_the_draft_with_a_slash_command_runs_it_and_drops_the_card(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview this")
    bus = EventBus()
    app = make_chrys_app(
        tmp_path / "state",
        engine=SessionGenerationEngine(),
        agent_registry=_two_agent_registry(tmp_path),
        event_bus=bus,
    )
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, sent = await _ready(pilot, monkeypatch)
        switches = await _record_switches(bus)
        dispatched: list[str] = []
        original = main._suggestions.dispatch_slash_command

        def record(text: str, *, draft: ChatDraft | None = None) -> bool:
            dispatched.append(text)
            return original(text, draft=draft)

        monkeypatch.setattr(main._suggestions, "dispatch_slash_command", record)
        await _expand_with_card(pilot, main, chat, "zzqa", "Review this")
        assert main._prompt_card.active

        chat.select_all()
        await _type(pilot, "/help")
        await wait_for(lambda: chat.text == "/help", pilot=pilot, description="draft replaced by the command")
        await pilot.press("escape")
        await wait_for(lambda: not main.query_one(SuggestionList).is_visible, pilot=pilot, description="list dismissed")
        await pilot.press("enter")

        await wait_for(lambda: dispatched == ["/help"], pilot=pilot, description="/help dispatched")
        await wait_for(lambda: _card(main).state is None, pilot=pilot, description="card gone")
        assert not main._prompt_card.active
        assert switches.events == []
        assert sent.texts == []


def _edited(dialog: object, text: str, mode: EditorMode) -> EditorDialogResult:
    """The result committing *dialog*'s draft with its text made *text*, as typing it there would."""
    assert isinstance(dialog, EditorDialog)
    draft = dialog.query_one(DraftEditor).chat_draft()
    if text != draft.text:
        # Typing over a placeholder makes it the user's text: no field outlives a rewrite.
        draft = replace(draft, text=text, fields=())
    return EditorDialogResult(accepted=True, draft=draft, cursor_location=(0, 0), mode=mode)


async def test_full_screen_editor_result_keeps_the_card(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview this")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, _sent = await _ready(pilot, monkeypatch)
        await _expand_with_card(pilot, main, chat, "zzqa", "Review this")
        before = _card(main).state

        await pilot.press("ctrl+o")
        await wait_for(
            lambda: isinstance(app.screen, EditorDialog) and app.screen.is_mounted,
            pilot=pilot,
            description="editor open",
        )
        app.screen.dismiss(_edited(app.screen, "Review this file instead", main._editor_mode))

        await wait_for(lambda: chat.text == "Review this file instead", pilot=pilot, description="editor text applied")
        await pilot.pause()
        assert main._prompt_card.active
        assert _card(main).state is not None
        assert before is not None
        assert _card(main).state.agent == before.agent  # type: ignore[union-attr]


async def test_an_editor_left_unchanged_keeps_the_draft_whole(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The editor returns the draft it opened on: unchanged, the draft stays as it was, its fields included."""
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview $1 then $2")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, _sent = await _ready(pilot, monkeypatch)
        await _type(pilot, "/zzqa x")
        await pilot.press("tab")
        await wait_for(lambda: chat.text.startswith("Review x then"), pilot=pilot, description="shortcut expanded")
        await wait_for(lambda: _card(main).state is not None, pilot=pilot, description="card shown")
        before = main.query_one(InputBar).draft()
        assert before.fields
        assert before.owner is not None

        await pilot.press("ctrl+o")
        await wait_for(
            lambda: isinstance(app.screen, EditorDialog) and app.screen.is_mounted,
            pilot=pilot,
            description="editor open",
        )
        app.screen.dismiss(_edited(app.screen, before.text, main._editor_mode))
        await wait_for(lambda: app.screen is main, pilot=pilot, description="editor closed")
        await pilot.pause()

        assert main.query_one(InputBar).draft() == before
        assert _card(main).state is not None


async def test_history_up_and_down_bring_the_draft_back_whole(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Stepping into prompt history and back out returns the draft as it left: text, fields and card."""
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview $1 then $2")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, _sent = await _ready(pilot, monkeypatch)
        main.query_one(InputBar).add_to_history("an earlier prompt")
        await _type(pilot, "/zzqa x")
        await pilot.press("tab")
        await wait_for(lambda: chat.text.startswith("Review x then"), pilot=pilot, description="shortcut expanded")
        await wait_for(lambda: _card(main).state is not None, pilot=pilot, description="card shown")
        before = main.query_one(InputBar).draft()
        assert before.fields
        # The first field is selected, on the first line: Up steps into history.
        await pilot.press("up")
        await wait_for(lambda: chat.text == "an earlier prompt", pilot=pilot, description="history entry shown")
        await wait_for(lambda: _card(main).state is None, pilot=pilot, description="history entry has no card")
        assert main.query_one(InputBar).draft_owner is None

        await pilot.press("down")
        await wait_for(lambda: chat.text == before.text, pilot=pilot, description="draft back")
        await wait_for(lambda: _card(main).state is not None, pilot=pilot, description="card back")
        assert main.query_one(InputBar).draft() == before


async def test_an_editor_opened_before_a_draft_came_back_overwrites_it_and_ends_its_card(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The editor saves over a draft it never opened on: that draft's shortcut card ends, as any replaced draft's does."""
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview this !`git status`")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, _sent = await _ready(pilot, monkeypatch)
        # The editor opens on an empty input: no shortcut draft.
        await pilot.press("ctrl+o")
        await wait_for(
            lambda: isinstance(app.screen, EditorDialog) and app.screen.is_mounted,
            pilot=pilot,
            description="editor open",
        )
        editor = app.screen
        assert isinstance(editor, EditorDialog)

        # A shortcut's draft lands in the input meanwhile.
        main.query_one(InputBar).set_draft(
            ChatDraft("Review this !`git status`", owner=ShortcutIntent("zzqa", "QA", ""))
        )
        await wait_for(lambda: main._prompt_card.active, pilot=pilot, description="draft landed with its card")

        editor.dismiss(_edited(editor, "Something else", main._editor_mode))
        await wait_for(lambda: chat.text == "Something else", pilot=pilot, description="editor text applied")
        await pilot.pause()

        assert not main._prompt_card.active
        assert _card(main).state is None


async def test_plain_draft_replacement_drops_the_card(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Positive control for the editor test: a replace that is not the same draft ends the card."""
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview this")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, _sent = await _ready(pilot, monkeypatch)
        await _expand_with_card(pilot, main, chat, "zzqa", "Review this")

        main.query_one(InputBar).replace_draft("something else")

        await wait_for(lambda: _card(main).state is None, pilot=pilot, description="card gone")
        assert not main._prompt_card.active


def _highlighted_section(main: MainScreen) -> str | None:
    suggestions = main.query_one(SuggestionList)
    rows = [content.plain for content in suggestions._contents]
    index = suggestions._highlighted
    if index is None:
        return None
    for row in reversed(rows[: index + 1]):
        if row in (_SECTION_COMMANDS, _SECTION_SHORTCUTS, _SECTION_SKILLS):
            return row
    return None


async def _open_typed(pilot: Pilot, main: MainScreen, name: str) -> None:
    await _type(pilot, f"/{name}")
    suggestions = main.query_one(SuggestionList)
    await wait_for(
        lambda: (
            suggestions.is_visible
            and not suggestions.is_loading
            and any(row.split()[:1] == [f"/{name}"] for row in (c.plain for c in suggestions._contents))
            and _SECTION_SHORTCUTS in [c.plain for c in suggestions._contents]
        ),
        pilot=pilot,
        description=f"/{name} listed",
    )


async def test_exact_typed_skill_name_highlights_the_skill_over_a_same_named_shortcut(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("zzdup", "SHORTCUT BODY")
    app = make_chrys_app(tmp_path / "state")
    async with app.run_test(size=(120, 40)) as pilot:
        main, _chat, _sent = await _ready(pilot, monkeypatch)
        main._state.runtime.details = AgentRuntimeDetails(
            skill_details=[RuntimeSkillDetails(name="zzdup", description="Same-named skill")]
        )
        await _open_typed(pilot, main, "zzdup")

        await wait_for(
            lambda: _highlighted_section(main) == _SECTION_SKILLS, pilot=pilot, description="skill row highlighted"
        )
        assert _highlighted_row(main).split()[0] == "/zzdup"


async def test_exact_typed_command_name_highlights_the_command_over_skill_and_shortcut(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("help", "SHORTCUT BODY")
    app = make_chrys_app(tmp_path / "state")
    async with app.run_test(size=(120, 40)) as pilot:
        main, _chat, _sent = await _ready(pilot, monkeypatch)
        main._state.runtime.details = AgentRuntimeDetails(
            skill_details=[RuntimeSkillDetails(name="help", description="Same-named skill")]
        )
        await _open_typed(pilot, main, "help")

        await wait_for(
            lambda: _highlighted_section(main) == _SECTION_COMMANDS, pilot=pilot, description="command row highlighted"
        )
        assert _highlighted_row(main).split()[0] == "/help"


async def test_dont_switch_button_shows_only_when_something_would_switch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview this")
    _global_shortcut("zzmissing", "---\nagent: NoSuchAgent\n---\nOther")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, _sent = await _ready(pilot, monkeypatch)
        await _expand_with_card(pilot, main, chat, "zzqa", "Review this")
        button = _remove_button(main)
        assert button.visible
        assert "Don't switch" in str(button.label)

        chat.clear()
        await wait_for(lambda: _card(main).state is None, pilot=pilot, description="card ended with the draft")
        await _expand_with_card(pilot, main, chat, "zzmissing", "Other")
        state = _card(main).state
        assert state is not None
        assert state.agent is not None
        assert state.agent.value is None
        assert not _remove_button(main).visible


async def test_the_card_hides_with_the_input_bar_and_comes_back_with_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview this")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, _sent = await _ready(pilot, monkeypatch)
        await _expand_with_card(pilot, main, chat, "zzqa", "Review this")
        card = _card(main)
        state = card.state
        place = card.region

        # F12: the dashboard takes the screen, and the card goes with the input bar.
        await pilot.press("f12")
        await wait_for(lambda: not main.query_one(InputBar).display, pilot=pilot, description="dashboard shown")
        assert not card.display
        await pilot.pause()
        assert main.get_widget_at(place.x + 2, place.y + 1)[0] not in card.walk_children(with_self=True)

        await pilot.press("f12")
        await wait_for(lambda: main.query_one(InputBar).display, pilot=pilot, description="chat back")
        assert card.display
        assert card.state == state
        assert main._prompt_card.active


async def test_dont_switch_button_drops_the_switch(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview this")
    bus = EventBus()
    app = make_chrys_app(
        tmp_path / "state",
        engine=SessionGenerationEngine(),
        agent_registry=_two_agent_registry(tmp_path),
        event_bus=bus,
    )
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, sent = await _ready(pilot, monkeypatch)
        switches = await _record_switches(bus)
        await _expand_with_card(pilot, main, chat, "zzqa", "Review this")

        await click_when_settled(pilot, _remove_button(main))

        await wait_for(lambda: _card(main).state is None, pilot=pilot, description="switch dropped")
        # Still the shortcut's draft: only the switch went.
        assert main._prompt_card.active
        assert chat.text == "Review this\n\nx"
        await pilot.press("enter")
        await wait_for(lambda: sent.texts == ["Review this\n\nx"], pilot=pilot, description="sent as is")
        assert switches.events == []


async def test_editing_a_shown_card_repaints_it_only_when_the_command_count_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The card says how many commands run, not which: typing paints it only when that number changes.

    A new count keeps the card's height, so it never lays the screen out: that costs as much as the transcript is long.
    """
    _global_shortcut("zzqacmd", "---\nagent: QA\n---\nReview !`git status`")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, _sent = await _ready(pilot, monkeypatch)
        await _expand_with_card(pilot, main, chat, "zzqacmd", "Review !`git status`")
        card = _card(main)
        assert card.state is not None
        assert card.state.commands == 1
        await wait_for(lambda: screen_is_settled(app, main), pilot=pilot, description="card laid out")
        painted: list[CardState] = []
        original = card.show_state
        monkeypatch.setattr(card, "show_state", lambda state: (painted.append(state), original(state)))
        layouts: list[None] = []
        monkeypatch.setattr(main, "_refresh_layout", lambda *_args, **_kwargs: layouts.append(None))

        # Inside the command: still one command.
        chat.move_cursor((0, len("Review !`git status")))
        chat.insert(" --short")
        await wait_for(lambda: "--short" in chat.text, pilot=pilot, description="the edit landed")
        assert painted == []

        chat.move_cursor(chat.document.end)
        chat.insert(" !`git log`")
        await wait_for(lambda: len(painted) == 1, pilot=pilot, description="the card took the new count")
        assert painted[0].commands == 2
        await pilot.pause()
        assert layouts == []


async def test_pasting_over_a_commands_only_draft_shows_the_pasted_command_before_it_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("zzstatus", "Status: !`echo clean`")
    bus = EventBus()
    app = make_chrys_app(
        tmp_path / "state",
        agent_registry=_two_agent_registry(tmp_path),
        event_bus=bus,
        engine=SessionGenerationEngine(),
    )
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, sent, _switches = await _ready_with_engine_echo(pilot, monkeypatch, bus)
        await _expand_with_card(pilot, main, chat, "zzstatus", "Status: !`echo clean`")
        assert _card(main).state is not None

        # Ctrl+A, then a paste: one edit that never empties the draft.
        chat.select_all()
        chat.post_message(events.Paste("!`echo pasted`"))
        await wait_for(lambda: chat.text == "!`echo pasted`", pilot=pilot, description="paste replaced the draft")

        state = _card(main).state
        assert state is not None
        assert state.commands == 1
        await pilot.press("enter")
        # Sent as typed, with its shortcut: the engine runs the pasted command (its own tests show it).
        await wait_for(lambda: sent.texts == ["!`echo pasted`"], pilot=pilot, description="sent with its shortcut")
        assert sent.refs[-1] is not None and sent.refs[-1].name == "zzstatus"


async def test_a_command_broken_while_editing_runs_again_once_mended(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("zzstatus", "Status: !`echo clean`")
    bus = EventBus()
    app = make_chrys_app(
        tmp_path / "state",
        agent_registry=_two_agent_registry(tmp_path),
        event_bus=bus,
        engine=SessionGenerationEngine(),
    )
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, sent, _switches = await _ready_with_engine_echo(pilot, monkeypatch, bus)
        await _expand_with_card(pilot, main, chat, "zzstatus", "Status: !`echo clean`")
        closing = len("Status: !`echo clean")

        # Deleting the closing backtick leaves no command for now: the card hides, the draft stays the shortcut's.
        chat.move_cursor((0, closing + 1))
        await pilot.press("backspace")
        await wait_for(lambda: _card(main).state is None, pilot=pilot, description="no command, no card")
        assert main._prompt_card.active

        chat.insert("`")
        await wait_for(
            lambda: _card(main).state is not None and _card(main).state.commands == 1,
            pilot=pilot,
            description="the mended command shows again",
        )
        await pilot.press("enter")
        await wait_for(
            lambda: sent.texts == ["Status: !`echo clean`\n\nx"], pilot=pilot, description="sent with its command"
        )
        assert sent.refs[-1] is not None and sent.refs[-1].name == "zzstatus"


async def test_locale_switch_repaints_a_showing_card(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(tui_i18n, "persist_locale", lambda _locale: None)
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview this")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, _sent = await _ready(pilot, monkeypatch)
        await _expand_with_card(pilot, main, chat, "zzqa", "Review this")
        assert "Don't switch" in str(_remove_button(main).label)

        app.locale_controller.switch_locale("zh-Hans")

        await wait_for(
            lambda: "Don't switch" not in str(_remove_button(main).label), pilot=pilot, description="card relocalized"
        )
        assert _card(main).state is not None


def _registry_with_other_agent(tmp_path: Path) -> AgentProfileRegistry:
    """The builtin agents plus a user agent ``Other``, a third main agent to pick."""
    agents = tmp_path / "agents"
    agents.mkdir(parents=True, exist_ok=True)
    (agents / "Other.yaml").write_text(
        'name: Other\ndescription: "Another main agent"\ninstructions: |\n  Be helpful.\n', encoding="utf-8"
    )
    registry = AgentProfileRegistry()
    registry.load_all(user_dir=agents)
    assert registry.get("Other") is not None
    return registry


class _AgentSwitchEcho:
    """Stands in for the engine: answers every agent switch with the ProfileSwitched it would publish."""

    def __init__(self, bus: EventBus, main: MainScreen) -> None:
        self._bus = bus
        self._main = main

    async def __call__(self, event: AgentProfileSwitch | SessionOnlySwitch) -> None:
        target = event.profile_name if isinstance(event, AgentProfileSwitch) else event.agent
        if isinstance(event, SessionOnlySwitch):
            event.applied = True
        if not target:
            return
        current = self._main._state.runtime.profile_name
        await self._bus.publish(ProfileSwitched(from_profile=current, to_profile=target, to_display_name=target))


async def _ready_with_engine_echo(
    pilot: Pilot, monkeypatch: pytest.MonkeyPatch, bus: EventBus
) -> tuple[MainScreen, _ChatTextArea, _Sent, _Switches]:
    main, chat, sent = await _ready(pilot, monkeypatch)
    # The real submit path this time: the input flow publishes the switch and the message.
    monkeypatch.setattr(main, "_submit_user_text", MainScreen._submit_user_text.__get__(main, MainScreen))

    # A shortcut's send goes through the input flow: record what reaches the bus (no engine admits it here).
    async def published(event: UserMessage) -> None:
        sent(event.text)
        sent.refs.append(event.prompt_shortcut)

    await bus.subscribe(UserMessage, published)
    # The harness has no usable model; every send, a card's included, would stop at the setup dialog.
    monkeypatch.setattr(main, "_model_unconfigured", lambda: False)
    # The screen now knows the session's agent is Code, as a SessionReady would have told it.
    main._refresh_model_indicator()
    switches = await _record_switches(bus)
    echo = _AgentSwitchEcho(bus, main)
    await bus.subscribe(AgentProfileSwitch, echo)
    await bus.subscribe(SessionOnlySwitch, echo)
    return main, chat, sent, switches


def _agent_switches(switches: _Switches) -> list[tuple[str, bool]]:
    """``(agent, for this session only)``: a shortcut's switch is the session's own, the user's pick is not."""
    found: list[tuple[str, bool]] = []
    for event in switches.events:
        if isinstance(event, AgentProfileSwitch):
            found.append((event.profile_name, False))
        elif isinstance(event, SessionOnlySwitch) and event.agent:
            found.append((event.agent, True))
    return found


async def test_users_own_agent_switch_drops_the_cards_switch(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview this")
    bus = EventBus()
    app = make_chrys_app(
        tmp_path / "state",
        agent_registry=_registry_with_other_agent(tmp_path),
        event_bus=bus,
        engine=SessionGenerationEngine(),
    )
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, sent, switches = await _ready_with_engine_echo(pilot, monkeypatch, bus)
        await _expand_with_card(pilot, main, chat, "zzqa", "Review this")

        # The user picks another agent the way the # picker does.
        await main._config_actions.switch_agent_profile("Other")

        await wait_for(lambda: _card(main).state is None, pilot=pilot, description="card's switch dropped")
        assert main._state.runtime.profile_name == "Other"
        assert chat.text == "Review this\n\nx"

        await pilot.press("enter")
        await wait_for(lambda: sent.texts == ["Review this\n\nx"], pilot=pilot, description="sent as is")
        assert _agent_switches(switches) == [("Other", False)]
        assert main._state.runtime.profile_name == "Other"


async def test_runtime_update_that_keeps_agent_and_model_keeps_the_card(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Positive control: only a change of the session's agent or model drops the card's switch."""
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview this")
    bus = EventBus()
    app = make_chrys_app(
        tmp_path / "state",
        agent_registry=_two_agent_registry(tmp_path),
        event_bus=bus,
        engine=SessionGenerationEngine(),
    )
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, _sent, _switches = await _ready_with_engine_echo(pilot, monkeypatch, bus)
        await _expand_with_card(pilot, main, chat, "zzqa", "Review this")
        updates: list[AgentRuntimeUpdated] = []

        async def seen(event: AgentRuntimeUpdated) -> None:
            updates.append(event)

        await bus.subscribe(AgentRuntimeUpdated, seen)

        await bus.publish(AgentRuntimeUpdated(runtime_details=main._state.runtime.details))

        await wait_for(lambda: len(updates) == 1, pilot=pilot, description="runtime update handled")
        await pilot.pause()
        assert main._prompt_card.active
        state = _card(main).state
        assert state is not None
        assert state.agent is not None


async def test_the_cards_own_agent_switch_does_not_cancel_its_send(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview this")
    bus = EventBus()
    app = make_chrys_app(
        tmp_path / "state",
        agent_registry=_two_agent_registry(tmp_path),
        event_bus=bus,
        engine=SessionGenerationEngine(),
    )
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, sent, switches = await _ready_with_engine_echo(pilot, monkeypatch, bus)
        await _expand_with_card(pilot, main, chat, "zzqa", "Review this")

        await pilot.press("enter")
        await wait_for(lambda: sent.texts == ["Review this\n\nx"], pilot=pilot, description="sent after the switch")
        assert _agent_switches(switches) == [("QA", True)]
        assert main._state.runtime.profile_name == "QA"
        # Switching agents preserves the local shortcut's origin even without shell commands.
        path = get_platform().config_dir / "shortcuts" / "zzqa.md"
        assert sent.refs == [PromptShortcutRef(name="zzqa", path=str(path))]


# -- one submit path: Enter and Retry/Continue route a typed shortcut alike ----


async def _ready_for_submit(
    pilot: Pilot, monkeypatch: pytest.MonkeyPatch, *, retry: bool
) -> tuple[MainScreen, _ChatTextArea, _Sent, _Sent]:
    """The main screen, its chat input, what it sends as new turns and what it sends as retry/continue."""
    main, chat, sent = await _ready(pilot, monkeypatch)
    retried = _Sent()
    monkeypatch.setattr(main._input_flow, "request_retry", retried)
    monkeypatch.setattr(main, "_model_unconfigured", lambda: False)
    if retry:
        input_bar = main.query_one(InputBar)
        input_bar.retry_mode = True
        await wait_for(lambda: input_bar.retry_mode, pilot=pilot, description="retry/continue state")
    return main, chat, sent, retried


async def _enter_typed(pilot: Pilot, main: MainScreen, chat: _ChatTextArea, text: str) -> None:
    """Type *text* into an empty draft and press Enter with the suggestion list closed."""
    chat.insert(text)
    await wait_for(lambda: chat.text == text, pilot=pilot, description="draft typed")
    suggestions = main.query_one(SuggestionList)
    await wait_for(
        lambda: not suggestions.is_visible or not suggestions.is_loading, pilot=pilot, description="list settled"
    )
    if suggestions.is_visible:
        await pilot.press("escape")
        await wait_for(lambda: not suggestions.is_visible, pilot=pilot, description="list dismissed")
    await pilot.press("enter")


@pytest.mark.parametrize("retry", [False, True], ids=["normal", "retry-continue"])
@pytest.mark.parametrize(
    ("path", "typed", "body", "arguments"),
    [
        ("zzqa", "/zzqa hello", "Review this", "hello"),
        ("git/review", "/git/review staged", "Review the diff", "staged"),
        ("翻译", "/翻译 hello", "Translate", "hello"),
    ],
    ids=["plain", "nested", "non-ascii"],
)
async def test_typed_shortcut_expands_into_the_draft_and_is_not_sent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, retry: bool, path: str, typed: str, body: str, arguments: str
) -> None:
    _global_shortcut(path, f"---\nagent: QA\n---\n{body}")
    bus = EventBus()
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path), event_bus=bus)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, sent, retried = await _ready_for_submit(pilot, monkeypatch, retry=retry)
        switches = await _record_switches(bus)
        await wait_for(
            lambda: main._suggestions.resolve_typed_name(typed).kind == "shortcut",
            pilot=pilot,
            description="shortcuts loaded",
        )

        await _enter_typed(pilot, main, chat, typed)

        expected = f"{body}\n\n{arguments}"
        await wait_for(lambda: chat.text == expected, pilot=pilot, description="shortcut expanded into the draft")
        await wait_for(lambda: _card(main).state is not None, pilot=pilot, description="card shown")
        state = _card(main).state
        assert state is not None
        assert state.agent is not None
        assert state.agent.value == "QA"
        await pilot.pause()
        assert sent.texts == []
        assert retried.texts == []
        assert switches.events == []


@pytest.mark.parametrize("retry", [False, True], ids=["normal", "retry-continue"])
async def test_typed_shortcut_over_a_card_replaces_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, retry: bool
) -> None:
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview this")
    _global_shortcut("team/other", "---\nagent: Other\n---\nOther work")
    app = make_chrys_app(tmp_path / "state", agent_registry=_registry_with_other_agent(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, sent, retried = await _ready_for_submit(pilot, monkeypatch, retry=retry)
        await _expand_with_card(pilot, main, chat, "zzqa", "Review this")
        first = _card(main).state
        assert first is not None
        assert first.name == "zzqa"

        chat.clear()
        await _enter_typed(pilot, main, chat, "/team/other y")

        await wait_for(lambda: chat.text == "Other work\n\ny", pilot=pilot, description="new shortcut expanded")
        await wait_for(
            lambda: _card(main).state is not None and _card(main).state.name == "team/other",  # type: ignore[union-attr]
            pilot=pilot,
            description="new card shown",
        )
        state = _card(main).state
        assert state is not None
        assert state.agent is not None
        assert state.agent.value == "Other"
        assert sent.texts == []
        assert retried.texts == []


async def test_plain_text_in_retry_state_goes_to_the_retry_request(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview this")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, sent, retried = await _ready_for_submit(pilot, monkeypatch, retry=True)

        await _enter_typed(pilot, main, chat, "keep going")

        await wait_for(lambda: retried.texts == ["keep going"], pilot=pilot, description="sent as the continue note")
        assert sent.texts == []
        assert _card(main).state is None


async def test_a_session_side_agent_change_keeps_the_cards_declaration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A switch the session makes itself (a restore, a reload) is no user pick: the card's switch stays."""
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview this")
    bus = EventBus()
    app = make_chrys_app(
        tmp_path / "state",
        agent_registry=_registry_with_other_agent(tmp_path),
        event_bus=bus,
        engine=SessionGenerationEngine(),
    )
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, sent, switches = await _ready_with_engine_echo(pilot, monkeypatch, bus)
        await _expand_with_card(pilot, main, chat, "zzqa", "Review this")

        # The session moves to the declared agent and back, never by the user's pick.
        for agent in ("QA", "Code"):
            await bus.publish(ProfileSwitched(from_profile="", to_profile=agent, to_display_name=agent))
            await wait_for(lambda a=agent: main._state.runtime.profile_name == a, pilot=pilot, description=agent)
            assert main._prompt_card.active

        await pilot.press("enter")
        await wait_for(lambda: sent.texts == ["Review this\n\nx"], pilot=pilot, description="sent after the switch")
        assert _agent_switches(switches) == [("QA", True)]


@pytest.mark.parametrize("to_agent", ["QA", "Other"], ids=["to-the-declared-agent", "to-another-agent"])
async def test_the_card_shows_only_what_differs_from_the_session_now(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, to_agent: str
) -> None:
    """After a session-side agent change the card compares against the new agent: no "QA → QA" row."""
    _global_shortcut("zzqa", "---\nagent: QA\n---\nReview this")
    bus = EventBus()
    app = make_chrys_app(
        tmp_path / "state",
        agent_registry=_registry_with_other_agent(tmp_path),
        event_bus=bus,
        engine=SessionGenerationEngine(),
    )
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, _sent, _switches = await _ready_with_engine_echo(pilot, monkeypatch, bus)
        await _expand_with_card(pilot, main, chat, "zzqa", "Review this")

        await bus.publish(ProfileSwitched(from_profile="Code", to_profile=to_agent, to_display_name=to_agent))
        await wait_for(
            lambda: main._state.runtime.profile_name == to_agent, pilot=pilot, description="session agent changed"
        )

        if to_agent == "QA":
            await wait_for(
                lambda: _card(main).state is None or _card(main).state.agent is None,  # type: ignore[union-attr]
                pilot=pilot,
                description="no row for the agent the session already uses",
            )
        else:
            await wait_for(
                lambda: (
                    _card(main).state is not None
                    and _card(main).state.agent is not None  # type: ignore[union-attr]
                    and _card(main).state.agent.current == "Other"  # type: ignore[union-attr]
                ),
                pilot=pilot,
                description="row measured against the session's agent now",
            )
        assert main._prompt_card.active


@pytest.mark.parametrize(("named", "row"), [("model-a", False), ("model-p", True)])
async def test_the_cards_model_row_measures_against_the_model_that_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, named: str, row: bool
) -> None:
    """An agent's own model runs while the session's choice waits underneath: a shortcut naming the
    model that runs needs no switch, and one naming another shows what runs as the current one."""
    registry = ModelProfileRegistry()
    registry.register(ModelProfile(id="model-p", name="Model P", model_id="pointer-wire"))
    registry.register(ModelProfile(id="model-a", name="Model A", model_id="agent-wire"))
    _global_shortcut("zzmodel", f"---\nmodel: {named}\n---\nReview this")
    app = make_chrys_app(tmp_path / "state", model_registry=registry)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, _sent = await _ready(pilot, monkeypatch)
        main._services.active_model_profile_id = "model-p"
        main._state.runtime.details_confirmed = True
        main._state.runtime.details.model.profile_id = "model-a"
        main._state.runtime.details.model.selection_source = "agent"

        await _type(pilot, "/zzmodel x")
        await pilot.press("tab")
        await wait_for(lambda: chat.text == "Review this\n\nx", pilot=pilot, description="shortcut expanded")
        await pilot.pause()

        state = _card(main).state
        if row:
            assert state is not None
            assert state.model is not None
            assert state.model.current == "Model A"
        else:
            assert state is None or state.model is None


@pytest.mark.parametrize(("bound", "runs"), [("model-a", "model-a"), ("no-such-model", "model-p"), ("", "model-p")])
async def test_the_cards_model_row_measures_against_what_the_target_agent_would_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, bound: str, runs: str
) -> None:
    """An agent switch rebuilds: its model is the target agent's own when its profile names a registered
    one, else the session's (a stale reference falls back to it), as the engine resolves it."""
    agents = tmp_path / "agents"
    agents.mkdir(parents=True, exist_ok=True)
    model = f"model:\n  profile_id: {bound}\n" if bound else ""
    (agents / "Bound.yaml").write_text(
        f'name: Bound\ndescription: "A main agent"\n{model}instructions: |\n  Be helpful.\n', encoding="utf-8"
    )
    agent_registry = AgentProfileRegistry()
    agent_registry.load_all(user_dir=agents)
    model_registry = ModelProfileRegistry()
    for profile_id in ("model-a", "model-b", "model-p"):
        model_registry.register(ModelProfile(id=profile_id, name=profile_id, model_id=f"{profile_id}-wire"))
    app = make_chrys_app(
        tmp_path / "state",
        settings=Settings(model_profile="model-p"),
        agent_registry=agent_registry,
        model_registry=model_registry,
    )
    async with app.run_test(size=(120, 40)) as pilot:
        main, _chat, _sent = await _ready(pilot, monkeypatch)
        assert main._prompt_card_current_model("Bound")[0] == runs


async def test_a_command_in_a_folded_paste_shows_on_the_card_and_runs_with_its_shortcut(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("zzstatus", "Status: !`echo clean`")
    bus = EventBus()
    app = make_chrys_app(
        tmp_path / "state",
        agent_registry=_two_agent_registry(tmp_path),
        event_bus=bus,
        engine=SessionGenerationEngine(),
    )
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, sent, _switches = await _ready_with_engine_echo(pilot, monkeypatch, bus)
        await _expand_with_card(pilot, main, chat, "zzstatus", "Status: !`echo clean`")

        pasted = "one\ntwo\nthree\nfour\nfive\n!`echo pasted`"
        chat.select_all()
        chat.post_message(events.Paste(pasted))
        await wait_for(lambda: chat.text == "[Pasted text #1 +5 lines]", pilot=pilot, description="paste folded")

        state = _card(main).state
        assert state is not None
        assert state.commands == 1
        await pilot.press("enter")
        await wait_for(lambda: sent.texts == [pasted], pilot=pilot, description="sent with its shortcut")
        assert sent.refs[-1] is not None and sent.refs[-1].name == "zzstatus"


@pytest.mark.parametrize("ssh", [False, True], ids=["local", "ssh"])
async def test_expanding_a_shortcut_keeps_argument_labels_by_frontend(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, ssh: bool
) -> None:
    _global_shortcut("zzpair", "First: $1\nRest: $2")
    if ssh:
        monkeypatch.setenv("SSH_CONNECTION", "client 123 server 22")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        _main, chat, _sent = await _ready(pilot, monkeypatch)
        await _type(pilot, "/zzpair ")
        assert chat.insert_reference("image", "/shots/a.png")
        assert chat.insert_reference("quote", "said")
        await _type(pilot, "more")

        await pilot.press("tab")
        await wait_for(lambda: chat.text.startswith("First:"), pilot=pilot, description="shortcut expanded")

        assert chat.text == "First: [Image #1]\nRest: [Quote #1] more"
        assert chat.references.bound is not None
        live = [chat.text[label.start : label.end] for label in iter_reference_labels(chat.text, chat.references)]
        assert live == ["[Image #1]", "[Quote #1]"]


_B_SIX_LINES = "def g():\n    return 2\n\nprint(g())\n# fifth\n# sixth"


def _live_labels(chat: _ChatTextArea) -> list[str]:
    return [chat.text[label.start : label.end] for label in iter_reference_labels(chat.text, chat.references)]


async def _copy_or_cut_label(pilot: Pilot, app: ChrysApp, chat: _ChatTextArea, label: str, *, cut: bool) -> None:
    from chrys.app.tui.clipboard import wait_for_clipboard

    start = chat.text.index(label)
    chat.selection = Selection((0, start), (0, start + len(label)))
    await pilot.press("ctrl+x" if cut else "ctrl+c")
    await wait_for_clipboard(app)


@pytest.mark.parametrize(
    ("kind", "content", "after_cut"),
    [
        ("paste", _A_SIX_LINES, "/zzsample keep"),
        ("quote", "said", "/zzsample keep  "),
        ("image", "/shots/a.png", "/zzsample keep  "),
    ],
    ids=["paste", "quote", "image"],
)
@pytest.mark.asyncio
async def test_expanding_a_shortcut_in_ssh_cuts_expanded_label_of_each_kind(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
    content: str,
    after_cut: str,
) -> None:
    _global_shortcut("zzsample", "Review $ARGUMENTS")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        _main, chat, sent = await _ready(pilot, monkeypatch)
        clipboard_text, host_writes, terminal_writes = _memory_clipboard(monkeypatch, app, ssh=True)
        await _type(pilot, "/zzsample keep")
        if kind == "paste":
            tag = "[Pasted text #1 +5 lines]"
            chat.post_message(events.Paste(content))
            await wait_for(lambda: chat.text == f"/zzsample keep{tag}", pilot=pilot, description="six lines folded")
            label = tag
        else:
            inserted = chat.insert_reference(kind, content)
            assert inserted is not None
            label = inserted
            await wait_for(lambda: label in chat.text, pilot=pilot, description=f"{kind} label inserted")
        original_entry = chat.chat_draft().references.entries[0]

        await _copy_or_cut_label(pilot, app, chat, label, cut=True)
        assert chat.text == after_cut
        assert _live_labels(chat) == []
        assert len(terminal_writes) == 1
        expanded = terminal_writes[0]
        assert expanded and label not in expanded
        assert app.clipboard == expanded
        assert clipboard_text["value"] == ""
        assert host_writes == []
        assert [
            str(toast.message)
            for toast in shown_toasts(app)
            if "System clipboard updates over SSH cannot be confirmed." in str(toast.message)
        ] == ["Saved expanded text to the in-app clipboard. System clipboard updates over SSH cannot be confirmed."]

        await pilot.press("tab")
        await wait_for(lambda: chat.text == "Review keep", pilot=pilot, description="shortcut expanded")
        assert sent.texts == []

        await pilot.press("ctrl+shift+v")
        await wait_for(
            lambda: chat.text.startswith("Review keep") and chat.text != "Review keep",
            pilot=pilot,
            description="cut expanded text pasted back",
        )
        live_after_paste = list(iter_reference_labels(chat.text, chat.references))
        assert all(item.reference is not original_entry for item in live_after_paste)
        await pilot.press("enter")
        await wait_for(lambda: bool(sent.texts), pilot=pilot, description="prompt submitted")
        assert sent.texts == [f"Review keep{expanded}"]


@pytest.mark.asyncio
async def test_expanding_a_shortcut_in_non_ssh_keeps_a_cut_label_dormant_until_pasted_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    tag = "[Pasted text #1 +5 lines]"
    _global_shortcut("zzsample", f"Review $ARGUMENTS and {tag}")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        _main, chat, sent = await _ready(pilot, monkeypatch)
        clipboard_text, host_writes, terminal_writes = _memory_clipboard(monkeypatch, app, ssh=False)
        await _type(pilot, "/zzsample keep")
        chat.post_message(events.Paste(_A_SIX_LINES))
        await wait_for(lambda: chat.text == f"/zzsample keep{tag}", pilot=pilot, description="six lines folded")

        await _copy_or_cut_label(pilot, app, chat, tag, cut=True)
        assert chat.text == "/zzsample keep"
        assert clipboard_text["value"] == _A_SIX_LINES
        assert host_writes == [_A_SIX_LINES]
        assert terminal_writes == [_A_SIX_LINES]

        await pilot.press("tab")
        await wait_for(lambda: chat.text == f"Review keep and {tag}", pilot=pilot, description="shortcut expanded")
        expanded_live = _live_labels(chat)

        await pilot.press("ctrl+shift+v")
        new_tag = "[Pasted text #2 +5 lines]"
        await wait_for(
            lambda: chat.text == f"Review keep and {tag}{new_tag}",
            pilot=pilot,
            description="pasted content folded as a new label",
        )
        live_before_enter = _live_labels(chat)
        await pilot.press("enter")
        await wait_for(lambda: bool(sent.texts), pilot=pilot, description="prompt submitted")
        assert expanded_live == []
        assert live_before_enter == [new_tag]
        assert sent.texts == [f"Review keep and {tag}{_A_SIX_LINES}"]


_ENCODED_TAG = "[Pasted\ue000text\ue000#1\ue000+5\ue000lines]"
_SIX_LINES_A_TO_F = "A\nB\nC\nD\nE\nF"


@pytest.mark.asyncio
async def test_expanding_shortcut_handoff_counterexample_keeps_literal_examples_and_sources(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("zzsample", f"$2/$1/$1 sample {_ENCODED_TAG}")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        _main, chat, sent = await _ready(pilot, monkeypatch)
        clipboard_text, _host_writes, _terminal_writes = _memory_clipboard(monkeypatch, app, ssh=False)
        await _type(pilot, "/zzsample ")
        chat.insert(r'"a\"b ')
        label = chat.insert_reference("paste", _SIX_LINES_A_TO_F)
        assert label == _TAG
        chat.insert(_ENCODED_TAG + '" Z')
        raw = f'/zzsample "a\\"b {_TAG} {_ENCODED_TAG}" Z'
        await wait_for(lambda: chat.text == raw, pilot=pilot, description="counterexample draft prepared")
        original_entry = chat.chat_draft().references.entries[0]

        await pilot.press("tab")
        expanded = f'Z/a"b {_TAG} {_ENCODED_TAG}/a"b {_TAG} {_ENCODED_TAG} sample {_ENCODED_TAG}'
        await wait_for(lambda: chat.text == expanded, pilot=pilot, description="shortcut expanded by source")
        live = list(iter_reference_labels(chat.text, chat.references))
        assert [(item.start, item.end) for item in live] == [(6, 31), (62, 87)]
        assert all(item.reference is original_entry for item in live)
        assert [chat.text[item.start : item.end] for item in live] == [_TAG, _TAG]

        await _copy_or_cut_label(pilot, app, chat, _ENCODED_TAG, cut=False)
        assert clipboard_text["value"] == _ENCODED_TAG
        await _copy_or_cut_label(pilot, app, chat, _TAG, cut=False)
        assert clipboard_text["value"] == _SIX_LINES_A_TO_F

        first_tag = expanded.index(_TAG)
        cut_text = expanded[:first_tag] + expanded[first_tag + len(_TAG) :]
        await _copy_or_cut_label(pilot, app, chat, _TAG, cut=True)
        assert (chat.text, clipboard_text["value"]) == (cut_text, _SIX_LINES_A_TO_F)
        assert [(item.start, item.end) for item in iter_reference_labels(chat.text, chat.references)] == [(37, 62)]

        await pilot.press("ctrl+z")
        await wait_for(lambda: chat.text == expanded, pilot=pilot, description="cut undone")
        assert [(item.start, item.end) for item in iter_reference_labels(chat.text, chat.references)] == [
            (6, 31),
            (62, 87),
        ]
        await pilot.press("ctrl+y")
        await wait_for(lambda: chat.text == cut_text, pilot=pilot, description="cut redone")
        await pilot.press("ctrl+z")
        await wait_for(lambda: chat.text == expanded, pilot=pilot, description="cut undone again")

        await pilot.press("enter")
        expected_sent = (
            f'Z/a"b {_SIX_LINES_A_TO_F} {_ENCODED_TAG}/a"b {_SIX_LINES_A_TO_F} {_ENCODED_TAG} sample {_ENCODED_TAG}'
        )
        await wait_for(lambda: sent.texts == [expected_sent], pilot=pilot, description="shortcut sent")
        assert sent.drafts[-1] is not None


_IMAGE_1 = "[Image #1]"
_ENCODED_IMAGE = "[Image\ue000#1]"


def _shortcut_pin(name: str) -> ManagedComponentPin:
    return ManagedComponentPin(
        "user",
        "user",
        ComponentRef("acme/docs", "local", f"shortcut/{name}"),
        BindingRef("user", ConsumerPath(f"discovery:acme/docs:shortcut/{name}")),
        "v1",
        "a" * 64,
        "gr_example",
        1,
        "generation",
    )


def _install_plugin_shortcut(main: MainScreen, name: str, pin: ManagedComponentPin) -> None:
    shortcuts = main._suggestions._shortcuts()
    assert shortcuts is not None
    main._suggestions._prompt_shortcuts = tuple(
        replace(shortcut, plugin_pin=pin) if shortcut.name == name else shortcut for shortcut in shortcuts
    )


@pytest.mark.asyncio
async def test_tab_and_enter_take_the_same_shortcut_source_with_leading_space_and_fullwidth_slash(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("zzpair", "$2|$1|$3")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, sent = await _ready(pilot, monkeypatch)
        chat.insert("  \uff0fzzpair ")
        label = chat.insert_reference("paste", _A_SIX_LINES)
        assert label == _TAG
        chat.insert("Z")
        source = chat.chat_draft()
        assert chat.text == f"  \uff0fzzpair {_TAG} Z"
        original_entry = source.references.entries[0]

        await pilot.press("tab")
        expected = f"Z|{_TAG}|argument 3"
        await wait_for(lambda: chat.text == expected, pilot=pilot, description="fullwidth Tab expanded")
        tab_draft = chat.chat_draft()
        tab_live = list(iter_reference_labels(chat.text, chat.references))
        assert [(item.start, item.end) for item in tab_live] == [(2, 2 + len(_TAG))]
        assert tab_live[0].reference is original_entry
        assert chat.prompt_fields == ((expected.index("argument 3"), expected.index("argument 3") + 10),)
        assert sent.texts == []

        main.query_one(InputBar).set_draft(source)
        await wait_for(lambda: chat.text == source.text, pilot=pilot, description="source draft restored")
        await pilot.press("enter")
        await wait_for(lambda: chat.text == expected, pilot=pilot, description="fullwidth Enter expanded")
        enter_draft = chat.chat_draft()
        enter_live = list(iter_reference_labels(chat.text, chat.references))
        assert (enter_draft.text, enter_draft.fields) == (tab_draft.text, tab_draft.fields)
        assert [(item.start, item.end) for item in enter_live] == [(2, 2 + len(_TAG))]
        assert enter_live[0].reference is original_entry
        assert chat.prompt_fields == ((expected.index("argument 3"), expected.index("argument 3") + 10),)
        assert sent.texts == []


@pytest.mark.parametrize("key", ["tab", "enter"], ids=["tab", "enter"])
@pytest.mark.asyncio
async def test_immediate_backspace_then_shortcut_expansion_undo_redo_preserves_live_label(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, key: str
) -> None:
    _global_shortcut("s", "Review $1")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        _main, chat, sent = await _ready(pilot, monkeypatch)
        clipboard_text, _host_writes, _terminal_writes = _memory_clipboard(monkeypatch, app, ssh=False)
        from chrys.app.tui.clipboard import wait_for_clipboard

        clipboard_text["value"] = _SIX_LINES_A_TO_F
        await _type(pilot, "/sx ")
        await pilot.press("ctrl+v")
        await wait_for(lambda: chat.text == f"/sx {_TAG}", pilot=pilot, description="folded paste inserted")
        original_entry = chat.chat_draft().references.entries[0]
        await pilot.press("home", "right", "right", "right")
        assert chat.cursor_location == (0, 3)

        await pilot.press("backspace", key)
        expanded = f"Review {_TAG}"
        await wait_for(lambda: chat.text == expanded, pilot=pilot, description="shortcut expanded immediately")
        assert sent.texts == []

        def live() -> list[tuple[int, int, bool]]:
            return [
                (item.start, item.end, item.reference is original_entry)
                for item in iter_reference_labels(chat.text, chat.references)
            ]

        async def copy_all(value: str) -> None:
            selection = chat.selection
            chat.select_all()
            await pilot.press("ctrl+c")
            await wait_for_clipboard(app)
            chat.selection = selection
            assert clipboard_text["value"] == value

        assert live() == [(7, 7 + len(_TAG), True)]
        await copy_all(f"Review {_SIX_LINES_A_TO_F}")
        await pilot.press("ctrl+z")
        await wait_for(lambda: chat.text == "", pilot=pilot, description="first undo gives empty draft")
        assert live() == []
        await pilot.press("ctrl+z")
        await wait_for(lambda: chat.text == f"/s {_TAG}", pilot=pilot, description="second undo restores argument")
        assert live() == [(3, 3 + len(_TAG), True)]
        await copy_all(f"/s {_SIX_LINES_A_TO_F}")
        await pilot.press("ctrl+z")
        await wait_for(lambda: chat.text == f"/sx {_TAG}", pilot=pilot, description="third undo restores edit")
        assert live() == [(4, 4 + len(_TAG), True)]
        await copy_all(f"/sx {_SIX_LINES_A_TO_F}")

        await pilot.press("ctrl+y")
        await wait_for(lambda: chat.text == f"/s {_TAG}", pilot=pilot, description="first redo restores argument")
        assert live() == [(3, 3 + len(_TAG), True)]
        await pilot.press("ctrl+y")
        await wait_for(lambda: chat.text == "", pilot=pilot, description="second redo gives empty draft")
        assert live() == []
        await pilot.press("ctrl+y")
        await wait_for(lambda: chat.text == expanded, pilot=pilot, description="third redo restores expansion")
        assert live() == [(7, 7 + len(_TAG), True)]

        await pilot.press("ctrl+z", "ctrl+z")
        await wait_for(lambda: chat.text == f"/s {_TAG}", pilot=pilot, description="back to shortcut draft")
        await pilot.press("enter")
        await wait_for(lambda: chat.text == expanded, pilot=pilot, description="enter re-expands /s")
        assert sent.texts == []

        await pilot.press("ctrl+z", "ctrl+z")
        await wait_for(lambda: chat.text == f"/s {_TAG}", pilot=pilot, description="shortcut draft restored again")
        await pilot.press("home")
        await _type(pilot, "note ")
        prefixed = f"note /s {_TAG}"
        await wait_for(lambda: chat.text == prefixed, pilot=pilot, description="ordinary prefix added")
        assert live() == [(8, 8 + len(_TAG), True)]
        await pilot.press("enter")
        await wait_for(
            lambda: sent.texts == [f"note /s {_SIX_LINES_A_TO_F}"],
            pilot=pilot,
            description="prefixed message submitted",
        )
        assert chat.text == ""
        assert live() == []


@pytest.mark.parametrize("key", ["tab", "enter"], ids=["tab", "enter"])
@pytest.mark.parametrize("ssh", [False, True], ids=["local", "ssh"])
@pytest.mark.asyncio
async def test_empty_shortcut_expansion_restores_live_quote_and_literal_on_undo(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, ssh: bool, key: str
) -> None:
    async with _quote_shortcut_flow(tmp_path, monkeypatch, "$4", ssh=ssh) as (
        app,
        pilot,
        _main,
        chat,
        sent,
        clipboard_text,
        host_writes,
        terminal_writes,
    ):
        from chrys.app.tui.clipboard import wait_for_clipboard

        chat.insert('[Quote #1] ""')
        source = chat.chat_draft()
        assert source.text == '/s [Quote #1] [Quote #1] ""'
        live = list(iter_reference_labels(source.text, source.references))
        assert [(item.start, item.end) for item in live] == [(3, 13)]
        entry = source.references.entries[0]
        assert live[0].reference is entry
        expected_copy = source.sent_text()
        assert "> Quoted body Q1" in expected_copy
        assert expected_copy.count("[Quote #1]") == 1

        await pilot.press(key)
        await wait_for(lambda: chat.text == "", pilot=pilot, description="empty shortcut expansion")
        assert sent.texts == []
        assert chat.has_focus
        assert chat.draft_owner is None
        assert chat.prompt_fields == ()
        assert chat.references.entries == ()
        assert _live_labels(chat) == []

        await pilot.press("ctrl+z")
        await wait_for(lambda: chat.text == source.text, pilot=pilot, description="undo restores source draft")
        restored = chat.chat_draft()
        assert restored.fields == source.fields
        assert restored.owner == source.owner
        assert restored.references.same_identity(source.references)
        restored_live = list(iter_reference_labels(chat.text, chat.references))
        assert [(item.start, item.end) for item in restored_live] == [(3, 13)]
        assert restored_live[0].reference is entry
        assert chat.has_focus

        chat.select_all()
        await pilot.press("ctrl+c")
        await wait_for_clipboard(app)
        assert app.clipboard == expected_copy
        assert clipboard_text["value"] == ("" if ssh else expected_copy)
        assert host_writes == ([] if ssh else [expected_copy])
        assert terminal_writes == [expected_copy]

        await pilot.press("ctrl+y")
        await wait_for(lambda: chat.text == "", pilot=pilot, description="redo empties the draft again")
        assert sent.texts == []
        assert chat.draft_owner is None
        assert chat.prompt_fields == ()
        assert chat.references.entries == ()


@pytest.mark.asyncio
async def test_empty_shortcut_expansion_variant_with_live_quote_and_empty_second_argument(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async with _quote_shortcut_flow(tmp_path, monkeypatch, "$2") as (_app, pilot, _main, chat, sent, _text, _hw, _tw):
        chat.insert('""')
        source = chat.chat_draft()
        assert source.text == '/s [Quote #1] ""'
        entry = source.references.entries[0]

        await pilot.press("tab")
        await wait_for(lambda: chat.text == "", pilot=pilot, description="empty shortcut variant expanded")
        assert sent.texts == []
        assert chat.draft_owner is None
        assert chat.references.entries == ()

        await pilot.press("ctrl+z")
        await wait_for(lambda: chat.text == source.text, pilot=pilot, description="undo restores variant source")
        assert chat.chat_draft().references.same_identity(source.references)
        assert next(iter(iter_reference_labels(chat.text, chat.references))).reference is entry
        await pilot.press("ctrl+y")
        await wait_for(lambda: chat.text == "", pilot=pilot, description="redo empties variant source")
        assert sent.texts == []


@pytest.mark.asyncio
async def test_empty_shortcut_expansion_with_dormant_reference_table_is_undoable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async with _quote_shortcut_flow(tmp_path, monkeypatch, "$1") as (_app, pilot, _main, chat, sent, _text, _hw, _tw):
        await _copy_or_cut_label(pilot, _app, chat, "[Quote #1]", cut=True)
        assert chat.text == "/s  "
        assert len(chat.references.entries) == 1
        assert chat.references.bound == ()
        chat.move_cursor(chat.document.end)
        chat.insert('""')
        source = chat.chat_draft()
        assert source.text == '/s  ""'
        entry = source.references.entries[0]
        assert source.references.bound == ()

        await pilot.press("tab")
        await wait_for(lambda: chat.text == "", pilot=pilot, description="empty dormant expansion")
        assert sent.texts == []
        assert chat.references.entries == ()

        await pilot.press("ctrl+z")
        await wait_for(lambda: chat.text == source.text, pilot=pilot, description="undo restores dormant source")
        restored = chat.chat_draft()
        assert restored.references.entries[0] is entry
        assert restored.references.bound == ()
        assert restored.references.same_identity(source.references)
        await pilot.press("ctrl+y")
        await wait_for(lambda: chat.text == "", pilot=pilot, description="redo empties dormant source")
        assert sent.texts == []


@pytest.mark.asyncio
@pytest.mark.parametrize("new_input", ["/help", "hello"], ids=["help-command", "plain-message"])
async def test_managed_empty_expansion_redo_does_not_route_new_input_as_managed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, new_input: str
) -> None:
    pin = _shortcut_pin("s")
    async with _quote_shortcut_flow(tmp_path, monkeypatch, "$2") as (_app, pilot, main, chat, sent, _text, _hw, _tw):
        dispatched: list[str] = []
        original_dispatch = main._suggestions.dispatch_slash_command

        def record_dispatch(text: str, *, draft: ChatDraft | None = None) -> bool:
            dispatched.append(text)
            return original_dispatch(text, draft=draft)

        monkeypatch.setattr(main._suggestions, "dispatch_slash_command", record_dispatch)

        await _type(pilot, '""')
        await wait_for(lambda: chat.text == '/s [Quote #1] ""', pilot=pilot, description="managed target draft")
        await wait_for(
            lambda: main._suggestions._prompt_shortcuts_loading is None,
            pilot=pilot,
            description="shortcut refresh finished",
        )
        _install_plugin_shortcut(main, "s", pin)
        await pilot.press("tab")
        await wait_for(lambda: chat.text == "", pilot=pilot, description="empty managed expansion")
        assert chat.draft_owner is None

        await pilot.press("ctrl+z")
        await wait_for(lambda: chat.text == '/s [Quote #1] ""', pilot=pilot, description="undo restores source")
        await pilot.press("ctrl+y")
        await wait_for(lambda: chat.text == "", pilot=pilot, description="redo returns empty")
        assert chat.draft_owner is None
        assert chat.prompt_fields == ()
        assert chat.references.entries == ()

        await _type(pilot, new_input)
        await wait_for(lambda: chat.text == new_input, pilot=pilot, description="new input typed")
        assert chat.draft_owner is None
        if new_input == "/help":
            await pilot.press("escape")
            await wait_for(
                lambda: not main.query_one(SuggestionList).is_visible, pilot=pilot, description="list dismissed"
            )
        await pilot.press("enter")

        if new_input == "/help":
            await wait_for(lambda: dispatched == ["/help"], pilot=pilot, description="/help dispatched")
            assert sent.texts == []
        else:
            await wait_for(lambda: sent.texts == ["hello"], pilot=pilot, description="plain message sent")
            assert sent.drafts[-1] is not None
            assert sent.drafts[-1].owner is None


@pytest.mark.asyncio
async def test_nonempty_shortcut_expansion_keeps_existing_two_step_undo(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async with _quote_shortcut_flow(tmp_path, monkeypatch, "$4") as (_app, pilot, _main, chat, sent, _text, _hw, _tw):
        chat.insert('[Quote #1] "keep"')
        source = chat.chat_draft()
        assert source.text == '/s [Quote #1] [Quote #1] "keep"'

        await pilot.press("tab")
        await wait_for(lambda: chat.text == "keep", pilot=pilot, description="non-empty shortcut expanded")
        assert sent.texts == []
        owner = chat.draft_owner
        assert owner is not None
        assert (owner.name, owner.agent, owner.model) == ("s", "", "")
        assert chat.references.entries == source.references.entries
        assert chat.references.bound == ()

        await pilot.press("ctrl+z")
        await wait_for(lambda: chat.text == "", pilot=pilot, description="non-empty first undo is empty draft")
        assert sent.texts == []
        await pilot.press("ctrl+z")
        await wait_for(
            lambda: chat.text == source.text, pilot=pilot, description="non-empty second undo restores source"
        )
        assert sent.texts == []


@pytest.mark.asyncio
async def test_image_template_collision_keeps_fields_copy_cut_undo_and_send(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("zzimg", f"{_ENCODED_IMAGE} $1 $2 $3")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        _main, chat, sent = await _ready(pilot, monkeypatch)
        clipboard_text, _host_writes, _terminal_writes = _memory_clipboard(monkeypatch, app, ssh=False)
        await _type(pilot, "/zzimg ")
        label = chat.insert_reference("image", "/shots/a.png")
        assert label == _IMAGE_1
        chat.insert("A")
        await wait_for(lambda: chat.text == f"/zzimg {_IMAGE_1} A", pilot=pilot, description="image argument ready")
        original_entry = chat.chat_draft().references.entries[0]

        await pilot.press("tab")
        expanded = f"{_ENCODED_IMAGE} {_IMAGE_1} A argument 3"
        await wait_for(lambda: chat.text == expanded, pilot=pilot, description="template image collision expanded")
        live = list(iter_reference_labels(chat.text, chat.references))
        live_start = len(_ENCODED_IMAGE) + 1
        assert [(item.start, item.end) for item in live] == [(live_start, live_start + len(_IMAGE_1))]
        assert live[0].reference is original_entry
        field_start = expanded.index("argument 3")
        assert chat.prompt_fields == ((field_start, field_start + 10),)

        await _copy_or_cut_label(pilot, app, chat, _ENCODED_IMAGE, cut=False)
        assert clipboard_text["value"] == _ENCODED_IMAGE
        mention = format_file_mention("/shots/a.png")
        await _copy_or_cut_label(pilot, app, chat, _IMAGE_1, cut=False)
        assert clipboard_text["value"] == mention

        await _copy_or_cut_label(pilot, app, chat, _IMAGE_1, cut=True)
        cut_text = expanded[:live_start] + expanded[live_start + len(_IMAGE_1) :]
        assert (chat.text, clipboard_text["value"]) == (cut_text, mention)
        assert _live_labels(chat) == []
        await pilot.press("ctrl+z")
        await wait_for(lambda: chat.text == expanded, pilot=pilot, description="image cut undone")
        restored_live = list(iter_reference_labels(chat.text, chat.references))
        assert [(item.start, item.end) for item in restored_live] == [(live_start, live_start + len(_IMAGE_1))]
        assert restored_live[0].reference is original_entry

        chat.selection = Selection((0, field_start), (0, field_start + 10))
        await _type(pilot, "b")
        after_field = f"{_ENCODED_IMAGE} {_IMAGE_1} A b"
        await wait_for(lambda: chat.text == after_field, pilot=pilot, description="field replaced")
        assert chat.prompt_fields == ()
        assert _live_labels(chat) == [_IMAGE_1]

        await pilot.press("enter")
        expected_sent = f"{_ENCODED_IMAGE} {mention} A b"
        await wait_for(lambda: sent.texts == [expected_sent], pilot=pilot, description="collision draft sent")
        assert "\ue000" in sent.texts[0]


@pytest.mark.asyncio
async def test_materialized_folded_command_on_enter_records_plugin_typed_text_without_live_binding(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("p", "$1|$2")
    pin = _shortcut_pin("p")
    app = make_chrys_app(tmp_path / "state", engine=SessionGenerationEngine())
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, sent = await _ready(pilot, monkeypatch)
        _install_plugin_shortcut(main, "p", pin)
        await chat._on_paste(events.Paste("/p" + " " * 801))
        await wait_for(lambda: chat.text == "[Pasted text #1]", pilot=pilot, description="first paste folded")
        await chat._on_paste(events.Paste("[Pasted text #2]" + " " * 801))
        await wait_for(
            lambda: chat.text == "[Pasted text #1][Pasted text #2]",
            pilot=pilot,
            description="second paste folded next to the first",
        )

        await pilot.press("enter")
        await wait_for(
            lambda: chat.text == "[Pasted|text #2]", pilot=pilot, description="materialized command expanded"
        )
        draft = chat.chat_draft()
        assert draft.references.bound == ()
        assert len(draft.references.entries) == 2
        assert _live_labels(chat) == []
        assert draft.owner is not None
        assert draft.owner.plugin_pin is pin
        assert draft.owner.typed_text == "/p [Pasted text #2]"
        assert sent.texts == []
        await pilot.press("enter")
        await wait_for(lambda: sent.texts == ["[Pasted|text #2]"], pilot=pilot, description="materialized text sent")


@pytest.mark.asyncio
async def test_a_ready_managed_shortcut_sends_directly_when_the_setting_is_enabled(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("p", "Review ready")
    pin = _shortcut_pin("p")
    registry = ModelProfileRegistry()
    registry.register(ModelProfile(id="model-p", name="Model P", model_id="pointer-wire"))
    app = make_chrys_app(tmp_path / "state", model_registry=registry)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, _sent = await _ready(pilot, monkeypatch)
        scheduled = []
        monkeypatch.setattr(main._input_flow, "_start_worker", scheduled.append)
        assert main._services.settings_handle is not None
        main._services.settings_handle.override(prompt_shortcuts_direct_send=True)
        await _type(pilot, "/p ")
        await wait_for(
            lambda: not main.query_one(SuggestionList).is_visible, pilot=pilot, description="the / list closed"
        )
        await wait_for(
            lambda: main._suggestions._prompt_shortcuts_loading is None,
            pilot=pilot,
            description="shortcut refresh finished",
        )
        _install_plugin_shortcut(main, "p", pin)

        await pilot.press("enter")

        (worker,) = scheduled
        direct = main._state.submit.direct
        assert direct is not None
        draft = direct.effective
        assert draft.sent_text() == "Review ready"
        assert draft is not None and draft.owner is not None
        assert draft.owner.plugin_pin is pin
        assert draft.owner.typed_text == "/p"
        assert chat.text == ""
        await worker()


@pytest.mark.asyncio
async def test_raw_plugin_shortcut_records_expanded_typed_text_and_field_edits(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("p", "Review $1 $2")
    pin = _shortcut_pin("p")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, sent = await _ready(pilot, monkeypatch)
        _memory_clipboard(monkeypatch, app, ssh=False)
        await _type(pilot, "/p ")
        chat.post_message(events.Paste(_A_SIX_LINES))
        await wait_for(lambda: chat.text == f"/p {_TAG}", pilot=pilot, description="argument paste folded")
        original_entry = chat.chat_draft().references.entries[0]
        await wait_for(
            lambda: main._suggestions._prompt_shortcuts_loading is None,
            pilot=pilot,
            description="shortcut refresh finished",
        )
        _install_plugin_shortcut(main, "p", pin)

        await pilot.press("tab")
        expanded = f"Review {_TAG} argument 2"
        await wait_for(lambda: chat.text == expanded, pilot=pilot, description="plugin shortcut expanded")
        draft = chat.chat_draft()
        assert draft.owner is not None
        assert draft.owner.plugin_pin is pin
        assert draft.owner.typed_text == f"/p {_A_SIX_LINES}"
        live = list(iter_reference_labels(chat.text, chat.references))
        assert [(item.start, item.end) for item in live] == [(7, 7 + len(_TAG))]
        assert live[0].reference is original_entry
        field_start = expanded.index("argument 2")
        assert chat.prompt_fields == ((field_start, field_start + 10),)

        await _type(pilot, "x")
        edited = f"Review {_TAG} x"
        await wait_for(lambda: chat.text == edited, pilot=pilot, description="plugin field replaced")
        assert chat.prompt_fields == ()
        assert _live_labels(chat) == [_TAG]

        await pilot.press("enter")
        expected_sent = f"Review {_A_SIX_LINES} x"
        await wait_for(lambda: sent.texts == [expected_sent], pilot=pilot, description="plugin shortcut sent")
        assert sent.drafts[-1] is not None and sent.drafts[-1].owner is not None
        assert sent.drafts[-1].owner.typed_text == f"/p {_A_SIX_LINES}"


@pytest.mark.asyncio
async def test_ssh_launched_browser_uses_positional_handoff_not_ssh_by_name(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.app.tui import clipboard

    _global_shortcut("zzbrowser", f"$1 sample {_TAG}")
    monkeypatch.setenv("SSH_CONNECTION", "client 123 server 22")
    monkeypatch.setattr(clipboard, "_clipboard_frontend", lambda: "browser")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40)) as pilot:
        _main, chat, sent = await _ready(pilot, monkeypatch)
        await _type(pilot, "/zzbrowser ")
        chat.post_message(events.Paste(_A_SIX_LINES))
        await wait_for(lambda: chat.text == f"/zzbrowser {_TAG}", pilot=pilot, description="argument paste folded")
        original_entry = chat.chat_draft().references.entries[0]

        await pilot.press("tab")
        expanded = f"{_TAG} sample {_TAG}"
        await wait_for(lambda: chat.text == expanded, pilot=pilot, description="browser shortcut expanded")
        live = list(iter_reference_labels(chat.text, chat.references))
        assert [(item.start, item.end) for item in live] == [(0, len(_TAG))]
        assert live[0].reference is original_entry
        assert chat.references.bound == (live[0],)

        await pilot.press("enter")
        expected_sent = f"{_A_SIX_LINES} sample {_TAG}"
        await wait_for(lambda: sent.texts == [expected_sent], pilot=pilot, description="browser draft sent")


@pytest.mark.asyncio
async def test_inconsistent_source_slice_and_crossing_label_leave_draft_unchanged_with_warning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("zzsample", "Review $1")
    app = make_chrys_app(tmp_path / "state", agent_registry=_two_agent_registry(tmp_path))
    async with app.run_test(size=(120, 40), notifications=True) as pilot:
        main, chat, sent = await _ready(pilot, monkeypatch)
        _memory_clipboard(monkeypatch, app, ssh=False)
        await _type(pilot, "/zzsample ")
        chat.post_message(events.Paste(_A_SIX_LINES))
        await wait_for(lambda: chat.text == f"/zzsample {_TAG}", pilot=pilot, description="argument paste folded")
        before = chat.chat_draft()
        warnings: list[tuple[object, ...]] = []
        monkeypatch.setattr(
            main._suggestions,
            "_callbacks",
            replace(
                main._suggestions._callbacks,
                notify_warning=lambda *args: warnings.append(args),
            ),
        )
        source = before.command_source()
        typed = main._suggestions.resolve_typed_name(source)
        assert typed.kind == "shortcut"
        assert typed.arguments == _TAG
        assert typed.arguments_start is not None

        stale = replace(typed, arguments=_TAG[:-1])
        assert main._suggestions.expand_typed_name(stale, before) is True
        assert len(warnings) == 1
        assert warnings[0][2] == 5
        assert chat.chat_draft() == before

        crossing = replace(
            typed,
            arguments=_TAG[1:],
            arguments_start=typed.arguments_start + 1,
        )
        assert main._suggestions.expand_typed_name(crossing, before) is True
        assert len(warnings) == 2
        assert chat.chat_draft() == before
        assert sent.texts == []


async def _folded_command_draft(pilot: Pilot, chat: _ChatTextArea, description: str) -> ChatDraft:
    await chat._on_paste(events.Paste("/p" + " " * 801))
    await wait_for(
        lambda: chat.text == "[Pasted text #1]", pilot=pilot, description=f"{description} first paste folded"
    )
    await chat._on_paste(events.Paste("[Pasted text #2]" + " " * 801))
    await wait_for(
        lambda: chat.text == "[Pasted text #1][Pasted text #2]",
        pilot=pilot,
        description=f"{description} second paste folded",
    )
    return chat.chat_draft()


@pytest.mark.parametrize(
    ("frontend", "ssh", "browser"),
    [
        ("local", False, False),
        ("ssh-terminal", True, False),
        ("browser", False, True),
        ("ssh-browser", True, True),
    ],
)
@pytest.mark.asyncio
async def test_folded_command_tab_previews_across_frontends_like_enter(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, frontend: str, ssh: bool, browser: bool
) -> None:
    from chrys.app.tui import clipboard

    _global_shortcut("p", "$1|$2")
    if ssh:
        monkeypatch.setenv("SSH_CONNECTION", "client 123 server 22")
    if browser:
        monkeypatch.setattr(clipboard, "_clipboard_frontend", lambda: "browser")
    app = make_chrys_app(tmp_path / "state", engine=SessionGenerationEngine())
    async with app.run_test(size=(120, 40)) as pilot:
        _main, chat, sent = await _ready(pilot, monkeypatch)
        source = await _folded_command_draft(pilot, chat, frontend)
        assert len(source.references.entries) == 2
        assert source.owner is None

        await pilot.press("tab")
        await wait_for(lambda: chat.text == "[Pasted|text #2]", pilot=pilot, description=f"{frontend} tab previewed")
        assert chat.has_focus
        assert chat.chat_draft().references.bound == ()
        assert len(chat.chat_draft().references.entries) == 2
        assert _live_labels(chat) == []
        assert sent.texts == []
        assert shown_toasts(app) == []

        await pilot.press("enter")
        await wait_for(lambda: sent.texts == ["[Pasted|text #2]"], pilot=pilot, description=f"{frontend} sent")


@pytest.mark.asyncio
async def test_folded_command_tab_does_not_grab_pending_or_missing_tool_shortcut(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _global_shortcut("p", "$1|$2")
    pin = _shortcut_pin("p")
    app = make_chrys_app(tmp_path / "state", engine=SessionGenerationEngine())
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat, sent = await _ready(pilot, monkeypatch)
        source = await _folded_command_draft(pilot, chat, "loading and plugin")
        shortcuts = main._suggestions._shortcuts()
        assert shortcuts is not None
        main._suggestions._prompt_shortcuts = tuple(
            replace(shortcut, plugin_pin=pin, uses=(("acme/docs:tool", "missing", ("missing_tool",)),))
            if shortcut.name == "p"
            else shortcut
            for shortcut in shortcuts
        )
        with monkeypatch.context() as pending:
            pending.setattr(main._suggestions, "_shortcuts", lambda: None)
            await pilot.press("tab")
            await wait_for(lambda: len(shown_toasts(app)) == 1, pilot=pilot, description="pending tab explained wait")
            assert chat.has_focus
            assert chat.chat_draft() == source
            assert sent.texts == []

        main.query_one(InputBar).set_draft(source)
        chat.focus()
        await wait_for(lambda: chat.has_focus and chat.text == source.text, pilot=pilot, description="source back")
        await pilot.press("tab")
        await wait_for(lambda: len(shown_toasts(app)) == 2, pilot=pilot, description="missing tools warned")
        assert chat.has_focus
        assert chat.chat_draft() == source
        assert sent.texts == []

        main.query_one(InputBar).set_draft(ChatDraft("/p x"))
        chat.focus()
        await wait_for(lambda: chat.has_focus and chat.text == "/p x", pilot=pilot, description="visible command")
        await pilot.press("tab")
        await wait_for(lambda: len(shown_toasts(app)) == 3, pilot=pilot, description="visible missing tool warning")
        assert chat.has_focus
        assert chat.text == "/p x"
        assert sent.texts == []

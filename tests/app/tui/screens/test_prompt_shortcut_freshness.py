# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Spec tests in a real app: the / list's shortcuts are only ever used for the folders and switches they were read under.

When the workspace or a ``prompt_shortcuts`` setting changes, shortcuts read
under the old ones stop at once — not listed, not matched, not expanded when
typed, not expanded from a row still on screen — and one new read starts.
A refresh under unchanged folders keeps the current list while it reads. Once
the new read lands, its shortcuts are the ones used.
"""

from __future__ import annotations

import threading
from pathlib import Path
from typing import TYPE_CHECKING, Any

import pytest
from textual.widgets import Button

import chrys.app.tui.screens.main.suggestions as suggestions_module
from chrys.app.tui.app import ChrysApp
from chrys.app.tui.screens.main.screen import MainScreen
from chrys.app.tui.widgets.chrome.input_bar import InputBar, _ChatTextArea
from chrys.app.tui.widgets.chrome.suggestion_list import SuggestionList
from chrys.foundation.config.settings import Settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import AgentRuntimeDetails, RuntimeSkillDetails, UserMessage, UserRetry
from chrys.foundation.platform import get_platform
from chrys.service.prompt_shortcuts import PromptShortcut, load_prompt_shortcuts
from tests.support.toasts import shown_toasts
from tests.support.tui_app_harness import SessionGenerationEngine, make_chrys_app
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for

if TYPE_CHECKING:
    from textual.pilot import Pilot


_SECTION_SHORTCUTS = "Prompt Shortcuts"
_SECTIONS = ("System Commands", _SECTION_SHORTCUTS, "Loaded Skills")


def _write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _global_shortcut(name: str, text: str) -> None:
    _write(get_platform().config_dir / "shortcuts" / f"{name}.md", text)


def _project_shortcut(root: Path, name: str, text: str) -> None:
    _write(root / ".chrys" / "shortcuts" / f"{name}.md", text)


class _GatedLoader:
    """Stands in for the shortcut loader: records every read and, while held, keeps each from landing."""

    def __init__(self) -> None:
        self.reads: list[dict[str, Any]] = []
        self.held = False
        self.release = threading.Event()

    def __call__(self, **folders: Any) -> list[PromptShortcut]:
        self.reads.append(folders)
        if self.held:
            # Runs on a worker thread; bounded so a failing test never wedges teardown.
            self.release.wait(ENGINE_TURN_TIMEOUT)
        return load_prompt_shortcuts(**folders)


@pytest.fixture
def loader(monkeypatch: pytest.MonkeyPatch) -> Any:
    gated = _GatedLoader()
    monkeypatch.setattr(suggestions_module, "load_prompt_shortcuts", gated)
    yield gated
    gated.release.set()


async def _ready(pilot: Pilot) -> tuple[MainScreen, _ChatTextArea]:
    app = pilot.app
    assert isinstance(app, ChrysApp)

    def ready() -> bool:
        screen = app._main_screen
        return (
            screen is not None
            and app.screen is screen
            and not screen._state.run.agent_loading
            and screen.query_one("#chat-input").has_focus
        )

    await wait_for(ready, pilot=pilot, description="main screen ready with chat input focused")
    main = app._main_screen
    assert main is not None
    return main, main.query_one("#chat-input", _ChatTextArea)


def _list(main: MainScreen) -> SuggestionList:
    return main.query_one(SuggestionList)


def _list_open(main: MainScreen) -> bool:
    suggestions = _list(main)
    return suggestions.is_visible and not suggestions.is_loading


def _shortcut_rows(main: MainScreen) -> list[str]:
    rows = [content.plain for content in _list(main)._contents]
    if _SECTION_SHORTCUTS not in rows:
        return []
    group: list[str] = []
    for row in rows[rows.index(_SECTION_SHORTCUTS) + 1 :]:
        if row in _SECTIONS:
            break
        if row.strip():
            group.append(row.split()[0])
    return group


async def _reset(pilot: Pilot, main: MainScreen, chat: _ChatTextArea) -> None:
    if _list(main).is_visible:
        await pilot.press("escape")
    chat.clear()
    await wait_for(lambda: chat.text == "" and not _list(main).is_visible, pilot=pilot, description="composer reset")


async def _open_list(pilot: Pilot, main: MainScreen, chat: _ChatTextArea, text: str = "/zz") -> None:
    chat.insert(text)
    await wait_for(lambda: chat.text == text and _list_open(main), pilot=pilot, description=f"list open for {text}")


async def _typed_tab(pilot: Pilot, main: MainScreen, chat: _ChatTextArea, text: str) -> None:
    """Type ``/name args`` and press Tab, as a user expanding a shortcut by name."""
    await _reset(pilot, main, chat)
    chat.insert(text)
    await wait_for(lambda: chat.text == text, pilot=pilot, description="typed")
    await pilot.press("tab")
    await pilot.pause()


async def _highlight(pilot: Pilot, main: MainScreen, name: str) -> None:
    suggestions = _list(main)
    rows = [content.plain for content in suggestions._contents]
    target = next(
        i for i, row in enumerate(rows) if row.split()[:1] == [f"/{name}"] and i > rows.index(_SECTION_SHORTCUTS)
    )
    for _ in range(len(rows)):
        if suggestions._highlighted == target:
            return
        await pilot.press("down")
    pytest.fail(f"could not highlight /{name}")


async def test_a_workspace_switch_stops_the_old_shortcuts_until_the_new_read_lands(
    tmp_path: Path, loader: _GatedLoader
) -> None:
    _global_shortcut("zzglob", "Global body")
    _project_shortcut(Path.cwd(), "zzproj", "Project body")
    elsewhere = tmp_path / "elsewhere"
    _project_shortcut(elsewhere, "zzother", "Other body")
    app = make_chrys_app(tmp_path / "state")
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _ready(pilot)
        handler = main._suggestions
        await wait_for(
            lambda: handler.resolve_typed_name("/zzproj x").kind == "shortcut",
            pilot=pilot,
            description="first read landed",
        )
        await _open_list(pilot, main, chat)
        await wait_for(
            lambda: _shortcut_rows(main) == ["/zzglob", "/zzproj"], pilot=pilot, description="old rows listed"
        )
        await _highlight(pilot, main, "zzproj")

        loader.held = True
        reads_before = len(loader.reads)
        main._set_workspace_cwd(str(elsewhere))

        # A row still on screen from the old read expands nothing.
        await pilot.press("tab")
        await pilot.pause()
        assert chat.text == "/zz"
        assert not main._prompt_card.active
        # Nothing read under the old folders matches or expands, the global shortcut included.
        assert handler.resolve_typed_name("/zzproj x").kind != "shortcut"
        assert handler.resolve_typed_name("/zzglob x").kind != "shortcut"
        assert not handler.expand_typed_name(handler.resolve_typed_name("/zzproj x"))
        await _typed_tab(pilot, main, chat, "/zzglob x")
        assert chat.text == "/zzglob x"
        await _typed_tab(pilot, main, chat, "/zzproj x")
        assert chat.text == "/zzproj x"
        # Nor is it listed.
        await _reset(pilot, main, chat)
        await _open_list(pilot, main, chat)
        assert _shortcut_rows(main) == []
        # A new read started for the new workspace; more keystrokes start no more.
        new_reads = [read for read in loader.reads[reads_before:] if read["workspace"] == str(elsewhere)]
        assert new_reads
        assert all(read["workspace"] == str(elsewhere) for read in loader.reads[reads_before:])
        reads_while_typing = len(loader.reads)
        await pilot.press("o", "t", "h")
        await wait_for(lambda: chat.text == "/zzoth", pilot=pilot, description="filter typed")
        assert len(loader.reads) == reads_while_typing

        loader.release.set()
        await wait_for(
            lambda: handler.resolve_typed_name("/zzother x").kind == "shortcut",
            pilot=pilot,
            description="new read landed",
        )
        assert handler.resolve_typed_name("/zzproj x").kind != "shortcut"
        assert handler.resolve_typed_name("/zzglob x").kind == "shortcut"
        await _typed_tab(pilot, main, chat, "/zzother y")
        await wait_for(lambda: chat.text == "Other body\n\ny", pilot=pilot, description="new shortcut expanded")


async def test_pending_shortcut_after_agent_change_does_not_select_clear(tmp_path: Path, loader: _GatedLoader) -> None:
    from chrys.foundation.events.types import RuntimeExtensionDetails

    _global_shortcut("cle", "Review body")
    app = make_chrys_app(tmp_path / "state")
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _ready(pilot)
        handler = main._suggestions
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="first read landed")
        loader.held = True
        main._state.runtime.details.extensions = {"checks": RuntimeExtensionDetails(tools=["lint_check"])}
        chat.insert("/cle")
        await wait_for(lambda: _list(main).is_visible, pilot=pilot, description="list open")
        try:
            assert handler.resolve_typed_name("/cle").kind == "pending"
            assert _list(main)._disabled[_list(main)._values.index("clear")]
            assert _list(main)._highlighted is None
        finally:
            loader.release.set()
        await wait_for(lambda: "/cle" in _shortcut_rows(main), pilot=pilot, description="shortcut loaded")
        await pilot.press("enter")
        await wait_for(lambda: chat.text == "Review body", pilot=pilot, description="exact shortcut expanded")


@pytest.mark.parametrize("choice", ["automatic", "enter", "tab", "keep", "removed", "click", "cached"])
async def test_same_folder_refresh_prefers_new_exact_shortcut_unless_user_navigated(
    tmp_path: Path, loader: _GatedLoader, choice: str
) -> None:
    if choice == "cached":
        _global_shortcut("cle", "Exact body")
    _global_shortcut("clever", "Other body")
    app = make_chrys_app(tmp_path / "state")
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _ready(pilot)
        handler = main._suggestions
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="first read landed")
        if choice in ("removed", "cached"):
            (get_platform().config_dir / "shortcuts" / "clever.md").unlink()
        _global_shortcut("cle", "Exact body")
        loader.held = True
        try:
            await _open_list(pilot, main, chat, "/cle")
            suggestions = _list(main)
            assert suggestions._values[suggestions._highlighted] == ("/cle" if choice == "cached" else "clear")
            if choice in ("keep", "removed", "cached"):
                await pilot.press("down")
                assert suggestions._values[suggestions._highlighted] == "/clever"
            if choice == "click":
                row = suggestions._values.index("/clever")
                await pilot.click(suggestions, offset=(2, suggestions.gutter.top + row))
            elif choice != "automatic":
                await pilot.press("tab" if choice == "tab" else "enter")
            if choice != "automatic":
                notice = _STILL_READING_TAB if choice in ("tab", "click") else _STILL_READING
                await wait_for(lambda: notice in _warnings(app), pilot=pilot, description="refresh notice")
                assert chat.text == "/cle" and _list_open(main)
        finally:
            loader.release.set()
        await wait_for(lambda: handler._prompt_shortcuts_loading is None, pilot=pilot, description="refresh landed")
        kept = choice in ("keep", "click")
        assert suggestions._values[suggestions._highlighted] == ("/clever" if kept else "/cle")
        await pilot.press("enter")
        expected = "Other body" if kept else "Exact body"
        await wait_for(lambda: chat.text == expected, pilot=pilot, description="selected shortcut expanded")


async def test_a_refresh_under_unchanged_folders_keeps_the_list_while_it_reads(
    tmp_path: Path, loader: _GatedLoader
) -> None:
    _global_shortcut("zzglob", "Global body")
    app = make_chrys_app(tmp_path / "state")
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _ready(pilot)
        handler = main._suggestions
        await wait_for(
            lambda: handler.resolve_typed_name("/zzglob x").kind == "shortcut",
            pilot=pilot,
            description="first read landed",
        )
        reads_before = len(loader.reads)
        loader.held = True

        handler.refresh_prompt_shortcuts()

        await wait_for(lambda: len(loader.reads) > reads_before, pilot=pilot, description="refresh read started")
        assert len(loader.reads) == reads_before + 1
        assert handler.resolve_typed_name("/zzglob x").kind == "shortcut"
        await _open_list(pilot, main, chat)
        assert _shortcut_rows(main) == ["/zzglob"]
        await _typed_tab(pilot, main, chat, "/zzglob y")
        await wait_for(lambda: chat.text == "Global body\n\ny", pilot=pilot, description="expanded meanwhile")
        loader.release.set()


# -- a /name typed while the shortcuts are still being read -----------------------

_STILL_READING = "Prompt shortcuts are still being read; press Enter again in a moment."


class _Published:
    def __init__(self) -> None:
        self.events: list[UserMessage | UserRetry] = []

    async def __call__(self, event: UserMessage | UserRetry) -> None:
        self.events.append(event)

    def described(self) -> list[tuple[str, str]]:
        return [(type(event).__name__, event.text) for event in self.events]


def _warnings(app: ChrysApp) -> list[str]:
    return [str(notification.message) for notification in shown_toasts(app)]


async def _app_with_bus(tmp_path: Path, *, direct_send: bool = False) -> tuple[ChrysApp, _Published]:
    bus = EventBus()
    published = _Published()
    await bus.subscribe(UserMessage, published)
    await bus.subscribe(UserRetry, published)
    settings = Settings(prompt_shortcuts_direct_send=True) if direct_send else None
    return make_chrys_app(
        tmp_path / "state", settings=settings, engine=SessionGenerationEngine(), event_bus=bus
    ), published


async def _sendable(pilot: Pilot, monkeypatch: pytest.MonkeyPatch) -> tuple[MainScreen, _ChatTextArea]:
    main, chat = await _ready(pilot)
    main._state.runtime.details = AgentRuntimeDetails(
        skill_details=[RuntimeSkillDetails(name="zzskill", description="A loaded skill")]
    )
    # The harness has no usable model; every send would stop at the model setup dialog.
    monkeypatch.setattr(main, "_model_unconfigured", lambda: False)
    return main, chat


@pytest.mark.parametrize("key", ["enter", "tab", "navigate"])
async def test_missing_qualified_route_does_not_run_a_similar_skill(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, key: str
) -> None:
    app, published = await _app_with_bus(tmp_path)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        route = "acme/x:skill/lint"
        skill = RuntimeSkillDetails(name="lintpro", description="present", qualified_route=route + "pro")
        main._state.runtime.details = AgentRuntimeDetails(skill_details=[skill])
        handler = main._suggestions
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="first read landed")
        await _open_list(pilot, main, chat, "/" + route)
        await wait_for(lambda: handler._prompt_shortcuts_loading is None, pilot=pilot, description="refresh landed")
        if key == "navigate":
            await pilot.press("down", "enter")
        else:
            await pilot.press(key)
        if key == "tab":
            assert chat.text == f"/{route}pro " and not published.described()
        else:
            expected = f"/{route}pro" if key == "navigate" else f"/{route}"
            assert published.described() == [("UserMessage", expected)]


async def _send_with(pilot: Pilot, main: MainScreen, chat: _ChatTextArea, entry: str, text: str) -> None:
    """Send *text* from an empty composer through *entry*."""
    await _reset(pilot, main, chat)
    if not chat.has_focus:
        chat.focus()
        await wait_for(lambda: chat.has_focus, pilot=pilot, description="composer focused")
    input_bar = main.query_one(InputBar)
    if entry == "continue":
        input_bar.retry_mode = True
        await wait_for(lambda: input_bar.retry_mode, pilot=pilot, description="continue state")
    chat.insert(text)
    await wait_for(lambda: chat.text == text, pilot=pilot, description="typed")
    suggestions = _list(main)
    if entry == "list_fallback":
        # The / list is open on a name it lists nothing for: Enter falls back to sending the text.
        await wait_for(lambda: _list_open(main), pilot=pilot, description="list open")
        assert suggestions._highlighted is None
        await pilot.press("enter")
        return
    await wait_for(
        lambda: not suggestions.is_visible or not suggestions.is_loading, pilot=pilot, description="list settled"
    )
    if suggestions.is_visible:
        await pilot.press("escape")
        await wait_for(lambda: not suggestions.is_visible, pilot=pilot, description="list dismissed")
    if entry == "send_button":
        # The button's own Pressed message, as a click posts it; where the click lands is not under test.
        send = main.query_one("#send-btn", Button)
        await wait_for(lambda: not send.disabled, pilot=pilot, description="send button enabled by the typed text")
        send.press()
    else:
        await pilot.press("enter")


@pytest.mark.parametrize("entry", ["enter", "send_button", "continue", "list_fallback"])
async def test_a_shortcut_name_sent_before_its_read_lands_waits_and_then_expands(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, loader: _GatedLoader, entry: str
) -> None:
    elsewhere = tmp_path / "elsewhere"
    _project_shortcut(elsewhere, "zzqqq", "Review body")
    app, published = await _app_with_bus(tmp_path)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        handler = main._suggestions
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="startup read landed")
        loader.held = True
        reads_before = len(loader.reads)
        main._set_workspace_cwd(str(elsewhere))
        text = "/zzqqq" if entry == "list_fallback" else "/zzqqq x"

        await _send_with(pilot, main, chat, entry, text)

        await wait_for(lambda: _STILL_READING in _warnings(app), pilot=pilot, description="still-reading warning")
        await wait_for(lambda: chat.text == text, pilot=pilot, description="text back in the composer")
        await pilot.pause()
        assert published.events == []
        assert not main._state.submit.active
        # One read for the new workspace, however many callers asked meanwhile.
        await wait_for(lambda: len(loader.reads) > reads_before, pilot=pilot, description="new read started")
        assert [read["workspace"] for read in loader.reads[reads_before:]] == [str(elsewhere)]

        loader.release.set()
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="new read landed")
        await _send_with(pilot, main, chat, "enter", "/zzqqq x")
        await wait_for(lambda: chat.text == "Review body\n\nx", pilot=pilot, description="expanded once read")
        await pilot.pause()
        assert published.events == []
        assert len(loader.reads) == reads_before + 1


@pytest.mark.parametrize("held", ["help", "skill"])
async def test_system_commands_and_skills_never_wait_for_the_shortcut_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, loader: _GatedLoader, held: str
) -> None:
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    app, published = await _app_with_bus(tmp_path)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        # Whether /help ran is the question, not how fast the guide reads its pages.
        guides: list[object] = []
        monkeypatch.setattr(main._view_adapter, "open_guide", guides.append)
        handler = main._suggestions
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="startup read landed")
        loader.held = True
        main._set_workspace_cwd(str(elsewhere))
        assert handler._shortcuts() is None
        text = "/help" if held == "help" else "/zzskill"
        assert handler.resolve_typed_name(text).kind != "pending"

        await _send_with(pilot, main, chat, "enter", text)

        if held == "help":
            await wait_for(lambda: len(guides) == 1, pilot=pilot, description="/help ran: guide asked for")
            assert published.events == []
        else:
            await wait_for(
                lambda: published.described() == [("UserMessage", "/zzskill")],
                pilot=pilot,
                description="skill sent",
            )
        assert _STILL_READING not in _warnings(app)
        loader.release.set()


async def test_a_failed_read_counts_as_read_with_no_shortcuts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    attempts: list[dict[str, Any]] = []

    def broken(**folders: Any) -> list[PromptShortcut]:
        attempts.append(folders)
        raise OSError("shortcut folder unreadable")

    monkeypatch.setattr(suggestions_module, "load_prompt_shortcuts", broken)
    _global_shortcut("zzqqq", "Review body")
    app, published = await _app_with_bus(tmp_path)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        handler = main._suggestions
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="failed read landed")
        assert attempts
        assert handler._shortcuts() == []
        assert handler.resolve_typed_name("/zzqqq x").kind != "pending"

        await _send_with(pilot, main, chat, "enter", "/zzqqq x")

        # Nothing waits: the text goes out as typed.
        await wait_for(
            lambda: published.described() == [("UserMessage", "/zzqqq x")], pilot=pilot, description="sent as typed"
        )
        assert _STILL_READING not in _warnings(app)


_STILL_READING_TAB = "Prompt shortcuts are still being read; press Tab again in a moment."


async def test_tab_on_a_name_still_being_read_waits_with_a_notice_then_expands(
    tmp_path: Path, loader: _GatedLoader
) -> None:
    """As Enter holds a ``/name`` that may be a shortcut not read yet, Tab keeps it and says so;
    once the read lands, Tab expands it."""
    _global_shortcut("zzglob", "Global body")
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    app = make_chrys_app(tmp_path / "state")
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _ready(pilot)
        handler = main._suggestions
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="first read landed")
        loader.held = True
        main._set_workspace_cwd(str(elsewhere))
        assert handler._shortcuts() is None

        await _typed_tab(pilot, main, chat, "/zzglob x")

        await wait_for(lambda: _STILL_READING_TAB in _warnings(app), pilot=pilot, description="still-reading notice")
        assert chat.text == "/zzglob x"
        assert chat.has_focus
        assert _STILL_READING not in _warnings(app)

        loader.release.set()
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="new read landed")
        await pilot.press("tab")
        await wait_for(lambda: chat.text == "Global body\n\nx", pilot=pilot, description="expanded once read")


@pytest.mark.parametrize("entry", ["typed", "candidate"])
async def test_direct_send_uses_same_folder_cache_until_refresh_lands(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, loader: _GatedLoader, entry: str
) -> None:
    _global_shortcut("zzedit", "Old body")
    app, published = await _app_with_bus(tmp_path, direct_send=True)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        handler = main._suggestions
        await wait_for(
            lambda: handler.resolve_typed_name("/zzedit").kind == "shortcut",
            pilot=pilot,
            description="startup shortcut read landed",
        )
        loader.held = True
        reads_before = len(loader.reads)
        _global_shortcut("zzedit", "New body")

        chat.insert("/zzedit")
        await wait_for(
            lambda: handler._prompt_shortcuts_loading is not None and len(loader.reads) > reads_before,
            pilot=pilot,
            description="same-folder refresh pending",
        )
        if entry == "typed" and _list(main).is_visible:
            await pilot.press("escape")
            await wait_for(lambda: not _list(main).is_visible, pilot=pilot, description="list dismissed")

        bar = main.query_one(InputBar)
        original = bar.draft()
        await pilot.press("enter")

        await wait_for(
            lambda: published.described() == [("UserMessage", "Old body")],
            pilot=pilot,
            description="cached shortcut sent",
        )
        await wait_for(lambda: chat.text == "Old body", pilot=pilot, description="unadmitted expansion returned")
        returned = bar.draft()
        revision = bar.draft_revision
        assert returned.owner is not None and returned.owner.name == "zzedit"
        assert returned.owner.path == str(get_platform().config_dir / "shortcuts" / "zzedit.md")
        assert len(loader.reads) == reads_before + 1

        loader.release.set()
        await wait_for(
            lambda: handler._prompt_shortcuts_loading is None,
            pilot=pilot,
            description="same-folder refresh landed",
        )
        await wait_for(
            lambda: (
                (typed := handler.resolve_typed_name("/zzedit")).kind == "shortcut"
                and typed.shortcut is not None
                and typed.shortcut.template == "New body"
            ),
            pilot=pilot,
            description="edited shortcut refreshed",
        )

        assert bar.draft_revision == revision and bar.draft().same_identity(returned)
        assert len(loader.reads) == reads_before + 1
        assert published.described() == [("UserMessage", "Old body")]
        await pilot.press("ctrl+z", "ctrl+z")
        assert bar.draft().same_identity(original) and chat.text == "/zzedit"
        await pilot.press("enter")

        await wait_for(
            lambda: published.described() == [("UserMessage", "Old body"), ("UserMessage", "New body")],
            pilot=pilot,
            description="fresh shortcut body sent",
        )


async def test_direct_send_during_refresh_keeps_plain_messages_and_tab_preview(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, loader: _GatedLoader
) -> None:
    _global_shortcut("zzold", "Old body")
    app, published = await _app_with_bus(tmp_path, direct_send=True)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        handler = main._suggestions
        await wait_for(
            lambda: handler.resolve_typed_name("/zzold").kind == "shortcut",
            pilot=pilot,
            description="startup shortcut read landed",
        )
        loader.held = True
        reads_before = len(loader.reads)
        _global_shortcut("zzold", "New body")
        handler.refresh_prompt_shortcuts()
        await wait_for(
            lambda: handler._prompt_shortcuts_loading is not None and len(loader.reads) > reads_before,
            pilot=pilot,
            description="same-folder refresh pending",
        )

        chat.insert("hello there")
        await wait_for(lambda: chat.text == "hello there", pilot=pilot, description="plain message typed")
        await pilot.press("enter")
        await wait_for(
            lambda: published.described() == [("UserMessage", "hello there")],
            pilot=pilot,
            description="plain message sent during refresh",
        )
        chat.clear()
        await wait_for(lambda: chat.text == "", pilot=pilot, description="composer cleared")
        assert _STILL_READING not in _warnings(app)

        chat.insert("/zzold")
        await wait_for(lambda: _list_open(main), pilot=pilot, description="shortcut list open")
        await pilot.press("tab")
        await wait_for(lambda: chat.text == "Old body", pilot=pilot, description="Tab still expands preview")
        assert published.described() == [("UserMessage", "hello there")]
        main._set_agent_running(True)
        chat.focus()
        chat.select_all()
        await pilot.press("backspace")
        await wait_for(lambda: chat.text == "", pilot=pilot, description="composer cleared for running Send")
        chat.insert("/zzold")
        await wait_for(lambda: _list_open(main), pilot=pilot, description="shortcut list open again")
        await wait_for(
            lambda: main.query_one("#running-send-btn", Button).display,
            pilot=pilot,
            description="running Send available",
        )
        await click_when_settled(pilot, "#running-send-btn")
        await wait_for(
            lambda: (
                main.query_one(InputBar).draft_owner is not None and chat.text == "Old body" and not _list_open(main)
            ),
            pilot=pilot,
            description="running Send previewed without waiting for refresh",
        )
        assert _STILL_READING not in _warnings(app)
        assert published.described() == [("UserMessage", "hello there")]
        main._set_agent_running(False)
        loader.release.set()
        await wait_for(
            lambda: handler._prompt_shortcuts_loading is None,
            pilot=pilot,
            description="same-folder refresh landed",
        )

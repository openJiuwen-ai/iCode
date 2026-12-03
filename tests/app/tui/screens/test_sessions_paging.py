# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Surface filters, paging, the search and the empty states of the sessions browser."""

from __future__ import annotations

import asyncio
import gc
import inspect
import weakref
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Literal

import pytest
from textual import events
from textual.geometry import Offset
from textual.message import Message
from textual.message_pump import MessagePump
from textual.widget import Widget
from textual.widgets import Button, DataTable, Input, Static

from chrys.app.tui.screens.dialogs.confirm import ConfirmDialog
from chrys.app.tui.screens.sessions import screen as sessions_screen
from chrys.app.tui.screens.sessions.screen import SessionsScreen, _SessionTable
from chrys.app.tui.widgets import Checkbox, HatchedEmptyState, PageNavigator
from chrys.foundation.models.session_surface import SessionSurface
from chrys.foundation.util.session_ids import session_short_id
from chrys.service.state.session_listing import SESSION_PAGE_SIZE, SessionListing
from chrys.service.state.store import SessionMeta, WorkflowSessionMeta
from chrys.service.workflows.history import WorkflowRunMeta
from chrys.service.workflows.outcomes import RunStatus
from tests.support.pilot_barrier import screen_is_settled
from tests.support.sessions_browser import (
    FakeSessionStore,
    GatedPageStore,
    SessionsHostApp,
    confirm_delete,
    wait_for_blocked_loads,
    wait_for_load_idle,
)
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import wait_for

TUI, CLI, ACP = SessionSurface.TUI, SessionSurface.CLI, SessionSurface.ACP


def _checked(screen: SessionsScreen) -> dict[str, bool]:
    return {surface.value: screen.query_one(f"#surface-{surface.value}", Checkbox).value for surface in SessionSurface}


def _pager(screen: SessionsScreen) -> tuple[bool, str, bool]:
    """Previous disabled, the page label, Next disabled."""
    navigator = screen.query_one("#session-pages", PageNavigator)
    return (
        navigator.query_one("#previous-page", Button).disabled,
        str(navigator.query_one("#page-number", Static).content),
        navigator.query_one("#next-page", Button).disabled,
    )


def _subtitle(screen: SessionsScreen) -> str:
    return str(screen.query_one("#container").border_subtitle)


def _note(screen: SessionsScreen) -> str | None:
    """The empty note's text while it shows."""
    note = screen.query_one("#empty-note", HatchedEmptyState)
    return note.label if note.display else None


def _controls_shown(screen: SessionsScreen) -> bool:
    return bool(screen.query_one("#filters").display) and bool(screen.query_one("#footer").display)


async def _click_pager(pilot, screen: SessionsScreen, button: str) -> None:
    """Click Previous or Next: Textual ignores a click while the button still shows its last press."""
    target = screen.query_one(f"#session-pages #{button}", Button)
    await wait_for(lambda: not target.has_class("-active"), pilot=pilot, description=f"{button} takes a click")
    await click_when_settled(pilot, target)


async def _wait_for_page(screen: SessionsScreen, pilot, page: int) -> None:
    await wait_for(
        lambda: screen._page == page and not screen._loading and screen._loading_request is None,
        pilot=pilot,
        description=f"page {page} is loaded",
    )


def _search_box(screen: SessionsScreen) -> Input:
    return screen.query_one("#search", Input)


async def _point(pilot, widget: Widget, x: int, y: int) -> Offset:
    """The cell at *x*, *y* of *widget* once all is drawn: a widget just shown has no place yet when its load ends."""
    await _wait_until_drawn(pilot)
    return widget.region.offset + Offset(x, y)


async def _wait_until_drawn(pilot) -> None:
    app = pilot.app
    await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot, description="the screen is drawn")


async def _mouse(pilot, event: type[events.MouseEvent], at: Offset) -> None:
    """Press or release the mouse as a terminal sends it: the pilot's own go past where the app makes a click of them."""
    await _wait_until_drawn(pilot)
    pilot.app.post_message(
        event(
            widget=None,
            x=at.x,
            y=at.y,
            delta_x=0,
            delta_y=0,
            button=1,
            shift=False,
            meta=False,
            ctrl=False,
            screen_x=at.x,
            screen_y=at.y,
        )
    )


async def _search(screen: SessionsScreen, pilot, query: str) -> None:
    """Type *query* and wait until its results show."""
    _search_box(screen).value = query
    await _wait_for_results(screen, pilot, query)


async def _submit_search(screen: SessionsScreen, pilot, query: str) -> None:
    """Type *query*, press Enter and wait until its results show."""
    search = _search_box(screen)
    search.focus()
    await wait_for(lambda: search.has_focus, pilot=pilot, description="the search box has focus")
    search.value = query
    await pilot.press("enter")
    await _wait_for_results(screen, pilot, query)


async def _wait_for_results(screen: SessionsScreen, pilot, query: str) -> None:
    await wait_for(
        lambda: screen._shown_query == query.strip() and not screen._loading and screen._loading_request is None,
        pilot=pilot,
        description=f"the results for {query!r} show",
    )


def _titled(store: FakeSessionStore, indexes: range, title: str) -> None:
    for index in indexes:
        store.sessions[index].title = f"{title} {index}"


def _workflow_session(index: int, *, status: RunStatus = "completed", input_text: str = "routine") -> SessionMeta:
    updated = datetime(2026, 1, 1, tzinfo=UTC) - timedelta(minutes=index)
    return WorkflowSessionMeta(
        session_id=f"flow-{index}",
        created_at=updated,
        updated_at=updated,
        run_count=1,
        latest_run_id="run",
        latest_run=WorkflowRunMeta("run", "review", "Review", status, updated, input_text),
    )


@pytest.mark.asyncio
async def test_opens_on_the_first_page_of_tui_sessions_counting_unrecorded_ones_as_tui() -> None:
    store = FakeSessionStore(4, surfaces=[CLI, TUI, None, ACP])
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)

        assert _checked(screen) == {"tui": True, "cli": False, "acp": False}
        assert store.pages_requested == [(frozenset({TUI}), 1)]
        assert screen._session_ids == ["session-1", "session-2"]
        assert _subtitle(screen) == "2 sessions"
        assert _pager(screen) == (True, "Page 1 of 1", True)
        tooltips = screen.query_one("#sessions", _SessionTable)._row_tooltips
        assert tooltips[0].plain.endswith("\nLast used in: TUI")
        assert tooltips[1].plain.endswith("\nLast used in: Unknown")


@pytest.mark.asyncio
async def test_opens_with_the_surfaces_it_is_given() -> None:
    store = FakeSessionStore(3, surfaces=[CLI, TUI, ACP])
    screen = SessionsScreen(store, surfaces={CLI, ACP})

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)

        assert _checked(screen) == {"tui": False, "cli": True, "acp": True}
        assert screen._session_ids == ["session-0", "session-2"]
        assert screen.query_one("#sessions", _SessionTable)._row_tooltips[1].plain.endswith("\nLast used in: ACP")


@pytest.mark.asyncio
async def test_workflow_sessions_offer_only_the_surfaces_that_start_runs() -> None:
    store = FakeSessionStore(0)
    reported: list[frozenset[SessionSurface]] = []
    screen = SessionsScreen(store, workflow_mode=True, surfaces={CLI, ACP}, on_surfaces_changed=reported.append)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)

        assert [checkbox.id for checkbox in screen.query("#surface-filters Checkbox")] == [
            "surface-tui",
            "surface-cli",
        ]
        # ACP has no checkbox here, so it could never be unchecked.
        assert store.pages_requested == [(frozenset({CLI}), 1)]
        screen.query_one("#surface-tui", Checkbox).value = True
        await wait_for(lambda: reported == [frozenset({TUI, CLI})], pilot=pilot, description="TUI is added")


@pytest.mark.asyncio
async def test_toggling_a_surface_lists_the_first_page_of_the_new_selection() -> None:
    store = FakeSessionStore(SESSION_PAGE_SIZE + 20, surfaces=[CLI] * 5)
    reported: list[frozenset[SessionSurface]] = []
    screen = SessionsScreen(store, on_surfaces_changed=reported.append)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        assert _subtitle(screen) == "115 sessions"
        await _click_pager(pilot, screen, "next-page")
        await _wait_for_page(screen, pilot, 2)
        assert screen._session_ids == [f"session-{index}" for index in range(105, 120)]

        await click_when_settled(pilot, "#surface-cli")
        await wait_for(
            lambda: store.pages_requested[-1] == (frozenset({TUI, CLI}), 1) and not screen._loading,
            pilot=pilot,
            description="the first page of TUI and CLI sessions is loaded",
        )

        assert reported == [frozenset({TUI, CLI})]
        assert _pager(screen) == (True, "Page 1 of 2", False)
        assert screen._session_ids[:6] == [f"session-{index}" for index in range(6)]
        assert _subtitle(screen) == "120 sessions"
        # Every load pages through the listing taken when the browser opened.
        assert store.listings_opened == ["chat"]


@pytest.mark.asyncio
async def test_filters_that_match_nothing_keep_the_controls_that_undo_them() -> None:
    store = FakeSessionStore(3, surfaces=[CLI] * 3)
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)

        assert _note(screen) == "No sessions match the selected filters."
        assert not screen.query_one("#sessions").display
        assert _controls_shown(screen)
        assert not screen.query_one("#container").has_class("-empty")
        assert _subtitle(screen) == "0 sessions"
        assert _pager(screen) == (True, "Page 1 of 1", True)
        assert screen.query_one("#resume", Button).disabled
        assert not screen.query_one("#cancel", Button).disabled

        await click_when_settled(pilot, "#surface-cli")
        await wait_for(lambda: len(screen._session_ids) == 3, pilot=pilot, description="CLI sessions are listed")
        assert _note(screen) is None
        assert screen.query_one("#sessions").display


@pytest.mark.usefixtures("frozen_earlier_heap")
@pytest.mark.asyncio
async def test_without_saved_sessions_only_the_note_shows_and_escape_closes() -> None:
    screen = SessionsScreen(FakeSessionStore(0))
    results: list[object] = []

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen, results.append)
        await wait_for_load_idle(screen, pilot)

        assert _note(screen) == "No saved sessions."
        assert not screen.query_one("#filters").display
        assert not screen.query_one("#footer").display
        assert screen.query_one("#container").has_class("-empty")
        assert _subtitle(screen) == ""

        await pilot.press("escape")
        await wait_for(lambda: results == [None], pilot=pilot, description="the browser closes")


@pytest.mark.asyncio
async def test_the_search_finds_sessions_on_every_page() -> None:
    store = FakeSessionStore(2 * SESSION_PAGE_SIZE + 10)
    store.sessions[2 * SESSION_PAGE_SIZE + 3].title = "needle on page three"
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)

        await _search(screen, pilot, "needle")
        assert screen._session_ids == [f"session-{2 * SESSION_PAGE_SIZE + 3}"]
        assert _subtitle(screen) == "1/210 sessions"
        assert _pager(screen) == (True, "Page 1 of 1", True)
        assert _note(screen) is None
        # Past the first page, the search read only its match.
        assert store.loaded_ids[1:] == [(f"session-{2 * SESSION_PAGE_SIZE + 3}",)]


@pytest.mark.asyncio
async def test_clearing_the_search_returns_to_the_page_browsed() -> None:
    store = FakeSessionStore(2 * SESSION_PAGE_SIZE + 10)
    store.sessions[5].title = "needle on page one"
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        await _click_pager(pilot, screen, "next-page")
        await _wait_for_page(screen, pilot, 2)

        await _search(screen, pilot, "needle")
        assert screen._session_ids == ["session-5"]
        assert _pager(screen) == (True, "Page 1 of 1", True)
        # A changed search still returns to that page.
        await _search(screen, pilot, "needle on")
        assert screen._session_ids == ["session-5"]

        await _search(screen, pilot, "")
        assert screen._session_ids[0] == f"session-{SESSION_PAGE_SIZE}"
        assert _pager(screen) == (False, "Page 2 of 3", False)
        assert _subtitle(screen) == "210 sessions"


@pytest.mark.asyncio
async def test_clearing_a_search_begun_while_a_page_loaded_returns_to_that_page() -> None:
    store = GatedPageStore(2 * SESSION_PAGE_SIZE + 10)
    store.sessions[5].title = "needle on page one"
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        await _click_pager(pilot, screen, "next-page")
        await wait_for_blocked_loads(store, pilot, 1)
        _search_box(screen).value = "needle"
        await wait_for(
            lambda: screen._loading_request == (1, "needle"), pilot=pilot, description="the search is asked for"
        )
        store.release_all()
        await wait_for_blocked_loads(store, pilot, 2)
        store.release_all()
        await _wait_for_results(screen, pilot, "needle")
        assert screen._session_ids == ["session-5"]

        _search_box(screen).value = ""
        await wait_for_blocked_loads(store, pilot, 3)
        store.release_all()
        await _wait_for_results(screen, pilot, "")
        assert _pager(screen) == (False, "Page 2 of 3", False)


@pytest.mark.asyncio
async def test_the_pager_walks_the_results_shown_until_the_search_runs(monkeypatch: pytest.MonkeyPatch) -> None:
    # Typing never settles here, so only Enter runs a search.
    monkeypatch.setattr(sessions_screen, "_SEARCH_DEBOUNCE_SECONDS", 60)
    store = FakeSessionStore(2 * SESSION_PAGE_SIZE + 10)
    _titled(store, range(0, 2 * SESSION_PAGE_SIZE + 10, 2), "even needle")
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)

        await _submit_search(screen, pilot, "even needle")
        assert _subtitle(screen) == "105/210 sessions"
        assert _pager(screen) == (True, "Page 1 of 2", False)
        assert pilot.app.focused is screen.query_one("#sessions")

        _search_box(screen).value = "something else"
        await _click_pager(pilot, screen, "next-page")
        await _wait_for_page(screen, pilot, 2)
        assert screen._session_ids == [f"session-{index}" for index in range(2 * SESSION_PAGE_SIZE, 210, 2)]
        assert _subtitle(screen) == "105/210 sessions"

        await _submit_search(screen, pilot, "something else")
        assert _note(screen) == "No sessions match your search."
        assert _subtitle(screen) == "0/210 sessions"
        assert _pager(screen) == (True, "Page 1 of 1", True)
        assert _controls_shown(screen)


@pytest.mark.asyncio
async def test_a_search_reads_only_the_result_page_it_shows() -> None:
    store = FakeSessionStore(2 * SESSION_PAGE_SIZE + 10)
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)

        await _search(screen, pilot, "session")
        assert _subtitle(screen) == "210/210 sessions"
        assert _pager(screen) == (True, "Page 1 of 3", False)
        assert store.loaded_ids[-1] == tuple(f"session-{index}" for index in range(SESSION_PAGE_SIZE))
        await _click_pager(pilot, screen, "next-page")
        await _wait_for_page(screen, pilot, 2)
        assert store.loaded_ids[-1] == tuple(
            f"session-{index}" for index in range(SESSION_PAGE_SIZE, 2 * SESSION_PAGE_SIZE)
        )

        # Enter on the search shown runs nothing again: the result page stays.
        _search_box(screen).focus()
        await wait_for(lambda: _search_box(screen).has_focus, pilot=pilot, description="the search box has focus")
        await pilot.press("enter")
        assert screen._loading_request is None
        assert screen._page == 2

        # A search matching nothing reads no session.
        loads = len(store.loaded_ids)
        await _search(screen, pilot, "nothing like it")
        assert len(store.loaded_ids) == loads
        assert _note(screen) == "No sessions match your search."
        assert _subtitle(screen) == "0/210 sessions"
        assert _pager(screen) == (True, "Page 1 of 1", True)


@pytest.mark.asyncio
async def test_toggling_a_surface_during_a_search_searches_the_new_selection() -> None:
    store = FakeSessionStore(SESSION_PAGE_SIZE + 10, surfaces=[CLI] * 5)
    store.sessions[1].title = "needle in the CLI"
    store.sessions[50].title = "needle in the TUI"
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        await _click_pager(pilot, screen, "next-page")
        await _wait_for_page(screen, pilot, 2)
        await _search(screen, pilot, "needle")
        assert screen._session_ids == ["session-50"]
        assert _subtitle(screen) == "1/105 sessions"

        await click_when_settled(pilot, "#surface-cli")
        await wait_for(
            lambda: screen._session_ids == ["session-1", "session-50"] and screen._loading_request is None,
            pilot=pilot,
            description="the search covers CLI sessions too",
        )
        assert _subtitle(screen) == "2/110 sessions"

        # The new selection is browsed from its first page.
        await _search(screen, pilot, "")
        assert _pager(screen) == (True, "Page 1 of 2", False)

        await _search(screen, pilot, "needle")
        await click_when_settled(pilot, "#surface-cli")
        await wait_for(
            lambda: screen._session_ids == ["session-50"] and screen._loading_request is None,
            pilot=pilot,
            description="the search covers TUI sessions only",
        )
        loads = len(store.loaded_ids)
        await click_when_settled(pilot, "#surface-tui")
        await wait_for(
            lambda: not screen._session_ids and screen._loading_request is None,
            pilot=pilot,
            description="no surface is searched",
        )
        assert len(store.loaded_ids) == loads
        assert _note(screen) == "No sessions match the selected filters."
        assert _subtitle(screen) == "0/0 sessions"


@pytest.mark.asyncio
async def test_deleting_the_only_result_of_the_last_result_page_shows_the_page_before() -> None:
    store = FakeSessionStore(2 * SESSION_PAGE_SIZE)
    _titled(store, range(SESSION_PAGE_SIZE + 1), "needle")
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        await _search(screen, pilot, "needle")
        await _click_pager(pilot, screen, "next-page")
        await _wait_for_page(screen, pilot, 2)
        assert screen._session_ids == [f"session-{SESSION_PAGE_SIZE}"]

        await confirm_delete(screen, pilot)
        await _wait_for_page(screen, pilot, 1)

        assert len(screen._session_ids) == SESSION_PAGE_SIZE
        assert _pager(screen) == (True, "Page 1 of 1", True)
        assert _subtitle(screen) == "100/199 sessions"
        assert screen._shown_query == "needle"


@pytest.mark.asyncio
async def test_a_delete_during_a_search_counts_before_the_reload_lands() -> None:
    store = GatedPageStore(5, free_loads=2)
    store.sessions[1].title = "needle one"
    store.sessions[3].title = "needle three"
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        await _search(screen, pilot, "needle")
        assert _subtitle(screen) == "2/5 sessions"

        await confirm_delete(screen, pilot)
        await wait_for_blocked_loads(store, pilot, 1)
        assert _subtitle(screen) == "1/4 sessions"
        store.release_all()
        await wait_for_load_idle(screen, pilot)
        assert _subtitle(screen) == "1/4 sessions"


@pytest.mark.asyncio
async def test_a_delete_while_a_search_loads_reloads_the_search_asked_for() -> None:
    store = GatedPageStore(2 * SESSION_PAGE_SIZE + 10, free_loads=2)
    _titled(store, range(0, 2 * SESSION_PAGE_SIZE + 10, 2), "needle")
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        await _click_pager(pilot, screen, "next-page")
        await _wait_for_page(screen, pilot, 2)
        _search_box(screen).value = "needle"
        await wait_for_blocked_loads(store, pilot, 1)

        # Browse page 2 still shows: delete one of its sessions while the first result page loads.
        await confirm_delete(screen, pilot)
        await wait_for(
            lambda: screen._filtered_total == 2 * SESSION_PAGE_SIZE + 9, pilot=pilot, description="the delete lands"
        )
        store.release_all()
        await wait_for_blocked_loads(store, pilot, 2)
        store.release_all()
        await _wait_for_results(screen, pilot, "needle")

        # The first result page, not the page number browsed.
        assert _pager(screen) == (True, "Page 1 of 2", False)


@pytest.mark.usefixtures("frozen_earlier_heap")
@pytest.mark.parametrize("key", ["enter", "down"])
@pytest.mark.parametrize("keeps_typing", [False, True], ids=["waits", "keeps-typing"])
@pytest.mark.asyncio
async def test_enter_before_its_results_show_hands_them_focus_unless_typing_goes_on(
    monkeypatch: pytest.MonkeyPatch, keeps_typing: bool, key: str
) -> None:
    # Typing never settles here, so only Enter runs a search.
    monkeypatch.setattr(sessions_screen, "_SEARCH_DEBOUNCE_SECONDS", 60)
    store = GatedPageStore(SESSION_PAGE_SIZE + 10)
    store.sessions[5].title = "needle in a haystack"
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        search = _search_box(screen)
        await _submit_search(screen, pilot, "needlx")
        assert not screen.query_one("#sessions").display
        assert pilot.app.focused is search

        search.value = "needle"
        await pilot.press(key)
        await wait_for_blocked_loads(store, pilot, 1)
        # No table shows to take focus yet.
        assert pilot.app.focused is search
        if keeps_typing:
            search.value = "needle in"
        store.release_all()
        await _wait_for_results(screen, pilot, "needle")

        assert screen._session_ids == ["session-5"]
        assert pilot.app.focused is screen.query_one("#search" if keeps_typing else "#sessions")


@pytest.mark.usefixtures("frozen_earlier_heap")
@pytest.mark.parametrize(
    "move",
    ["surface", "pager", "retyped", "undone", "spaced", "left-and-back", "other-window", "covered", "being-covered"],
)
@pytest.mark.asyncio
async def test_enter_hands_focus_only_to_the_results_it_asked_for(monkeypatch: pytest.MonkeyPatch, move: str) -> None:
    if move != "retyped":
        # Typing never settles here, so only Enter runs a search.
        monkeypatch.setattr(sessions_screen, "_SEARCH_DEBOUNCE_SECONDS", 60)
    store = GatedPageStore(3 * SESSION_PAGE_SIZE, surfaces=[CLI] * 3)
    _titled(store, range(0, 3 * SESSION_PAGE_SIZE, 2), "needle")
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        search = _search_box(screen)
        search.focus()
        await wait_for(lambda: search.has_focus, pilot=pilot, description="the search box has focus")
        search.value = "needle"
        await pilot.press("enter")
        await wait_for_blocked_loads(store, pilot, 1)

        # Before the results show, the user moves on, and is back in the search box when they do.
        if move == "surface":
            await click_when_settled(pilot, "#surface-cli")
            await wait_for(lambda: CLI in screen._surfaces, pilot=pilot, description="CLI is selected")
        elif move == "pager":
            # Turns nothing: the pager shows the listing, not the search on its way.
            await _click_pager(pilot, screen, "next-page")
            assert screen._loading_request == (1, "needle")
        elif move == "undone":
            await pilot.press("x", "backspace")
        elif move == "spaced":
            # The results show before the browser has heard of the space typed for the next word.
            _hold_messages(monkeypatch, search, Input.Changed)
            await pilot.press("space")
            assert search.value == "needle "
        elif move == "left-and-back":
            await pilot.press("shift+tab", "tab")
        elif move == "other-window":
            # The app keeps focus in the box then, in a terminal: nothing in the browser is left.
            monkeypatch.setattr(pilot.app, "_watch_app_focus", lambda _focus: None)
            for event, has_focus in ((events.AppBlur(), False), (events.AppFocus(), True)):
                pilot.app.post_message(event)
                await wait_for(
                    lambda has_focus=has_focus: pilot.app.app_focus is has_focus,
                    pilot=pilot,
                    description="the app's focus changes",
                )
                assert pilot.app.focused is search
        elif move == "covered":
            await pilot.app.push_screen(ConfirmDialog(title="Quit", message="Quit?"))
            await pilot.app.pop_screen()
        elif move == "being-covered":
            # The results show before the browser has learned that a dialog is over it.
            _hold_messages(monkeypatch, screen, events.ScreenSuspend)
            await pilot.app.push_screen(ConfirmDialog(title="Quit", message="Quit?"))
        else:
            # The search in between has matches, so it waits for the first read rather than showing first.
            for query in ("needle 1", "needle"):
                search.value = query
                await wait_for(
                    lambda query=query: screen._search_query == query,
                    pilot=pilot,
                    description=f"{query!r} is searched",
                )
        if not search.has_focus:
            await click_when_settled(pilot, search)
            await wait_for(lambda: search.has_focus, pilot=pilot, description="the search box has focus again")
        store.release_all()
        if move in ("surface", "retyped"):
            await wait_for_blocked_loads(store, pilot, 2)
            store.release_all()
        await _wait_for_results(screen, pilot, "needle")
        await pilot.pause()

        assert screen.query_one("#sessions").display
        assert screen.focused is search


@pytest.mark.usefixtures("frozen_earlier_heap")
@pytest.mark.parametrize("move", ["tab", "other-window", "covered"])
@pytest.mark.parametrize("results", ["shown", "on-their-way"])
@pytest.mark.asyncio
async def test_enter_handled_once_the_user_went_on_takes_no_focus(
    monkeypatch: pytest.MonkeyPatch, results: str, move: str
) -> None:
    monkeypatch.setattr(sessions_screen, "_SEARCH_DEBOUNCE_SECONDS", 60)
    store = GatedPageStore(3)
    store.sessions[1].title = "needle"
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        search = _search_box(screen)
        if results == "on-their-way":
            search.value = "needle"
        post = search.post_message
        held = _hold_messages(monkeypatch, search, Input.Submitted)
        await pilot.press("enter")
        assert len(held) == 1
        if move == "tab":
            await pilot.press("shift+tab")
        elif move == "other-window":
            monkeypatch.setattr(pilot.app, "_watch_app_focus", lambda _focus: None)
            pilot.app.post_message(events.AppBlur())
            await wait_for(lambda: not pilot.app.app_focus, pilot=pilot, description="the app loses focus")
        else:
            await pilot.app.push_screen(ConfirmDialog(title="Quit", message="Quit?"))
        focused = screen.focused
        assert (focused is search) == (move != "tab")

        post(held[0])
        if results == "on-their-way":
            # The text is searched all the same, and the user is back in the box when its results show.
            await wait_for_blocked_loads(store, pilot, 1)
            if move == "tab":
                screen.set_focus(search)
            elif move == "other-window":
                pilot.app.post_message(events.AppFocus())
                await wait_for(lambda: pilot.app.app_focus, pilot=pilot, description="the app has focus again")
            else:
                await pilot.app.pop_screen()
            focused = search
            store.release_all()
            await _wait_for_results(screen, pilot, "needle")
        await pilot.pause()
        assert screen.query_one("#sessions").display
        assert screen.focused is focused


@pytest.mark.asyncio
async def test_the_pager_of_a_search_being_replaced_turns_nothing() -> None:
    store = GatedPageStore(3 * SESSION_PAGE_SIZE + 10, free_loads=4)
    _titled(store, range(0, 3 * SESSION_PAGE_SIZE + 10, 2), "needle")
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        for page in (2, 3):
            await _click_pager(pilot, screen, "next-page")
            await _wait_for_page(screen, pilot, page)
        await _search(screen, pilot, "needle")
        assert _pager(screen) == (True, "Page 1 of 2", False)

        _search_box(screen).value = ""
        await wait_for_blocked_loads(store, pilot, 1)
        # Its Next is the results' page 2, not a page of the listing it returns to.
        await _click_pager(pilot, screen, "next-page")
        assert screen._loading_request == (3, "")
        store.release_all()
        await _wait_for_page(screen, pilot, 3)
        assert _pager(screen) == (False, "Page 3 of 4", False)


@pytest.mark.asyncio
async def test_the_pager_of_a_selection_being_replaced_turns_nothing() -> None:
    store = GatedPageStore(4 * SESSION_PAGE_SIZE + 10, free_loads=3, surfaces=[CLI] * 10)
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        for page in (2, 3):
            await _click_pager(pilot, screen, "next-page")
            await _wait_for_page(screen, pilot, page)
        assert _pager(screen) == (False, "Page 3 of 4", False)

        await click_when_settled(pilot, "#surface-cli")
        await wait_for_blocked_loads(store, pilot, 1)
        # Its Next is page 4 of TUI sessions, not a page of the new selection.
        await _click_pager(pilot, screen, "next-page")
        assert screen._loading_request == (1, "")
        store.release_all()
        await _wait_for_page(screen, pilot, 1)
        assert _pager(screen) == (True, "Page 1 of 5", False)


def _hold_messages(monkeypatch: pytest.MonkeyPatch, node: MessagePump, kind: type[Message]) -> list[Message]:
    """Keep the messages of *kind* posted to *node* from being handled, for as long as *monkeypatch* lasts."""
    post = node.post_message
    held: list[Message] = []

    def hold(message: Message) -> bool:
        if isinstance(message, kind):
            held.append(message)
            return True
        return post(message)

    monkeypatch.setattr(node, "post_message", hold)
    return held


@pytest.mark.asyncio
async def test_a_page_turn_that_arrives_after_its_search_was_replaced_turns_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = FakeSessionStore(3 * SESSION_PAGE_SIZE + 10)
    _titled(store, range(0, 3 * SESSION_PAGE_SIZE + 10, 2), "needle")
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        for page in (2, 3):
            await _click_pager(pilot, screen, "next-page")
            await _wait_for_page(screen, pilot, page)
        await _search(screen, pilot, "needle")
        assert _pager(screen) == (True, "Page 1 of 2", False)

        navigator = screen.query_one("#session-pages", PageNavigator)

        # Next is pressed on the results; its page turn reaches the screen once the listing is back.
        with monkeypatch.context() as patch:
            held = _hold_messages(patch, navigator, PageNavigator.Changed)
            await _click_pager(pilot, screen, "next-page")
            await wait_for(lambda: held, pilot=pilot, description="Next asks for a page")
        await _search(screen, pilot, "")
        assert _pager(screen) == (False, "Page 3 of 4", False)
        requested = len(store.pages_requested)
        table = screen.query_one("#sessions", _SessionTable)
        assert not table.has_focus

        navigator.post_message(held[0])
        await wait_for(lambda: table.has_focus, pilot=pilot, description="the screen takes the page turn")
        assert screen._loading_request is None
        assert len(store.pages_requested) == requested
        assert _pager(screen) == (False, "Page 3 of 4", False)


@pytest.mark.asyncio
async def test_a_page_turn_that_arrives_after_an_enter_leaves_it_the_focus(monkeypatch: pytest.MonkeyPatch) -> None:
    store = GatedPageStore(3 * SESSION_PAGE_SIZE, free_loads=2)
    _titled(store, range(0, 3 * SESSION_PAGE_SIZE, 2), "needle")
    _titled(store, range(1, 3 * SESSION_PAGE_SIZE, 2), "pin")
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        await _search(screen, pilot, "needle")
        assert _pager(screen) == (True, "Page 1 of 2", False)
        navigator = screen.query_one("#session-pages", PageNavigator)
        table = screen.query_one("#sessions", _SessionTable)

        # Next is pressed on the results; its page turn reaches the screen only after the user searched again.
        with monkeypatch.context() as patch:
            held = _hold_messages(patch, navigator, PageNavigator.Changed)
            await _click_pager(pilot, screen, "next-page")
            await wait_for(lambda: held, pilot=pilot, description="Next asks for a page")
        search = _search_box(screen)
        await click_when_settled(pilot, search)
        await wait_for(lambda: search.has_focus, pilot=pilot, description="the search box has focus")
        search.value = "pin"
        await pilot.press("enter")
        await wait_for_blocked_loads(store, pilot, 1)

        navigator.post_message(held[0])
        await pilot.pause()
        assert search.has_focus
        assert screen._focus_results_of == "pin"

        store.release_all()
        await _wait_for_results(screen, pilot, "pin")
        await wait_for(lambda: table.has_focus, pilot=pilot, description="the results take focus")
        assert screen._page == 1


@pytest.mark.asyncio
async def test_deleting_the_only_match_leaves_the_search_note() -> None:
    store = FakeSessionStore(5)
    store.sessions[3].title = "needle"
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        await _search(screen, pilot, "needle")
        assert screen._session_ids == ["session-3"]

        await confirm_delete(screen, pilot)
        await wait_for_load_idle(screen, pilot)

        assert "session-3" not in [meta.session_id for meta in store.sessions]
        assert _note(screen) == "No sessions match your search."
        assert _subtitle(screen) == "0/4 sessions"
        assert _controls_shown(screen)


@pytest.mark.asyncio
async def test_a_matching_fork_stays_under_the_parent_it_was_forked_from() -> None:
    # A full page of matches, one of them forked from a session that does not match.
    store = GatedPageStore(SESSION_PAGE_SIZE + 1, free_loads=2)
    _titled(store, range(1, SESSION_PAGE_SIZE + 1), "needle")
    store.sessions[1].parent_session_id = "session-0"
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        await _search(screen, pilot, "needle")

        # The parent anchors the fork, dimmed, besides the page's matches: no match itself, it is not counted.
        table = screen.query_one("#sessions", _SessionTable)
        assert table.row_count == SESSION_PAGE_SIZE + 1
        assert [table.get_row_at(row)[0].plain for row in (0, 1)] == ["session0", "└ session1"]
        assert [row.matched for row in screen._rows[:2]] == [False, True]
        assert _subtitle(screen) == f"{SESSION_PAGE_SIZE}/{SESSION_PAGE_SIZE + 1} sessions"
        assert _pager(screen) == (True, "Page 1 of 1", True)

        # Deleting it takes no match off the count.
        table.move_cursor(row=0)
        await confirm_delete(screen, pilot)
        await wait_for_blocked_loads(store, pilot, 1)
        assert _subtitle(screen) == f"{SESSION_PAGE_SIZE}/{SESSION_PAGE_SIZE} sessions"
        store.release_all()
        await _wait_for_results(screen, pilot, "needle")
        assert table.row_count == SESSION_PAGE_SIZE
        assert table.get_row_at(0)[0].plain == "session1"


@pytest.mark.asyncio
async def test_a_fork_whose_parent_matches_on_another_page_starts_its_own_tree() -> None:
    store = FakeSessionStore(SESSION_PAGE_SIZE + 1)
    _titled(store, range(SESSION_PAGE_SIZE + 1), "needle")
    # The newest match was forked from the oldest, which lists on the next page.
    store.sessions[0].parent_session_id = f"session-{SESSION_PAGE_SIZE}"
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        await _search(screen, pilot, "needle")
        assert screen._session_ids == [f"session-{index}" for index in range(SESSION_PAGE_SIZE)]
        assert screen.query_one("#sessions", _SessionTable).get_row_at(0)[0].plain == "session0"

        await _click_pager(pilot, screen, "next-page")
        await _wait_for_page(screen, pilot, 2)
        assert screen._session_ids == [f"session-{SESSION_PAGE_SIZE}"]


@pytest.mark.asyncio
async def test_the_workflow_window_searches_every_run_input_and_status() -> None:
    store = FakeSessionStore(0)
    store.sessions = [_workflow_session(index) for index in range(SESSION_PAGE_SIZE + 5)]
    store.sessions[SESSION_PAGE_SIZE + 2] = _workflow_session(SESSION_PAGE_SIZE + 2, input_text="find the needle")
    store.sessions[SESSION_PAGE_SIZE + 3] = _workflow_session(SESSION_PAGE_SIZE + 3, status="failed")
    screen = SessionsScreen(store, workflow_mode=True)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        assert _pager(screen) == (True, "Page 1 of 2", False)

        await _search(screen, pilot, "needle")
        assert screen._session_ids == [f"flow-{SESSION_PAGE_SIZE + 2}"]
        assert [row.prompt_only for row in screen._rows] == [True]
        assert _subtitle(screen) == "1/105 workflow sessions"

        # The label the Status column shows.
        await _search(screen, pilot, "error")
        assert screen._session_ids == [f"flow-{SESSION_PAGE_SIZE + 3}"]


@pytest.mark.parametrize(
    ("last_page_renamed", "lands_on"),
    [(False, "#sessions"), (True, "#search")],
    ids=["the-last-page-has-matches", "the-last-page-has-none"],
)
@pytest.mark.asyncio
async def test_turning_to_the_last_page_under_a_search_that_emptied_the_table_leaves_the_pager(
    last_page_renamed: bool, lands_on: str
) -> None:
    store = FakeSessionStore(2 * SESSION_PAGE_SIZE + 1)
    _titled(store, range(0, 2 * SESSION_PAGE_SIZE + 1, 2), "needle")
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        # Renamed since the browser opened: its listing still counts them as matches, but their pages show none.
        _titled(store, range(0, 2 * SESSION_PAGE_SIZE + (1 if last_page_renamed else 0), 2), "renamed")
        await _search(screen, pilot, "needle")
        assert _note(screen) == "No sessions match your search."
        assert _pager(screen) == (True, "Page 1 of 2", False)

        next_page = screen.query_one("#session-pages #next-page", Button)
        next_page.focus()
        await wait_for(lambda: next_page.has_focus, pilot=pilot, description="Next has focus")
        await pilot.press("enter")
        await _wait_for_page(screen, pilot, 2)
        assert _pager(screen) == (False, "Page 2 of 2", True)
        # Not the Previous button, where another Enter would walk back to page one.
        assert pilot.app.focused is screen.query_one(lands_on)


@pytest.mark.asyncio
async def test_a_page_the_search_empties_takes_focus_off_the_hidden_table() -> None:
    store = FakeSessionStore(2 * SESSION_PAGE_SIZE + 1)
    _titled(store, range(0, 2 * SESSION_PAGE_SIZE + 1, 2), "needle")
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        table = screen.query_one("#sessions", _SessionTable)
        # Renamed since the browser opened: its listing still counts it as a match, but its page shows none.
        store.sessions[2 * SESSION_PAGE_SIZE].title = "renamed"
        await _search(screen, pilot, "needle")
        assert len(screen._session_ids) == SESSION_PAGE_SIZE

        next_page = screen.query_one("#session-pages #next-page", Button)
        next_page.focus()
        await wait_for(lambda: next_page.has_focus, pilot=pilot, description="Next has focus")
        await pilot.press("enter")
        await _wait_for_page(screen, pilot, 2)
        assert not table.display
        assert _note(screen) == "No sessions match your search."
        # A hidden table still takes focus; keys would go nowhere visible.
        assert pilot.app.focused is screen.query_one("#search")


@pytest.mark.usefixtures("frozen_earlier_heap")
@pytest.mark.parametrize("key", ["enter", "up", "down", "pageup", "pagedown"])
@pytest.mark.asyncio
async def test_keys_to_the_rows_only_move_focus_and_only_while_the_table_shows(key: str) -> None:
    store = FakeSessionStore(40, surfaces=[CLI] * 40)
    screen = SessionsScreen(store)
    results: list[object] = []

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen, results.append)
        await wait_for_load_idle(screen, pilot)
        assert _note(screen) == "No sessions match the selected filters."
        search = _search_box(screen)
        assert pilot.app.focused is search

        await pilot.press(key)
        table = screen.query_one("#sessions", _SessionTable)
        assert not table.display
        assert pilot.app.focused is search

        # With the table shown, the keys hand it focus, whether a search filters it or not.
        await click_when_settled(pilot, "#surface-cli")
        await wait_for(lambda: len(screen._session_ids) == 40, pilot=pilot, description="CLI sessions are listed")
        for query in ("", "session"):
            screen.set_focus(search)
            await _search(screen, pilot, query)
            table.move_cursor(row=30)
            await pilot.press(key)
            assert pilot.app.focused is table
            assert table.cursor_row == 30
        assert results == []
        if key == "enter":
            # At once: a letter typed right after must not land in the box.
            screen.set_focus(search)
            screen._on_search_submitted()
            assert pilot.app.focused is table

        # There, they act as they do in any table.
        selected = screen._get_selected_session_id()
        await pilot.press(key)
        if key == "enter":
            await wait_for(lambda: results == [selected], pilot=pilot, description="the selected session is resumed")
        else:
            moved = table.cursor_row - 30
            assert moved < 0 if key in ("up", "pageup") else moved > 0
            assert (abs(moved) == 1) == (key in ("up", "down"))


@pytest.mark.usefixtures("frozen_earlier_heap")
@pytest.mark.asyncio
async def test_delete_in_the_search_box_never_deletes_a_session() -> None:
    store = FakeSessionStore(3)
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        search = _search_box(screen)

        await pilot.press("delete")
        assert pilot.app.screen is screen
        assert pilot.app.focused is search

        # Emptying the box leaves the next Delete nothing to act on either.
        await pilot.press("a", "home", "delete", "delete")
        assert search.value == ""
        assert pilot.app.screen is screen
        assert pilot.app.focused is search
        assert [meta.session_id for meta in store.sessions] == ["session-0", "session-1", "session-2"]


@pytest.mark.usefixtures("frozen_earlier_heap")
@pytest.mark.parametrize("pressed", ["row", "resume", "delete"])
@pytest.mark.asyncio
async def test_a_press_does_not_act_on_a_session_that_replaced_the_one_pressed(pressed: str) -> None:
    store = GatedPageStore(5)
    store.sessions[3].title = "needle"
    screen = SessionsScreen(store)
    results: list[object] = []

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen, results.append)
        await wait_for_load_idle(screen, pilot)
        _search_box(screen).value = "needle"
        await wait_for_blocked_loads(store, pilot, 1)
        assert screen._get_selected_session_id() == "session-0"

        # The first row, highlighted: a click there resumes it.
        target = screen.query_one("#sessions" if pressed == "row" else f"#{pressed}")
        at = await _point(pilot, target, 4, 1)
        if isinstance(target, Button):
            # While it shows a press, a button takes no other.
            target.active_effect_duration = 60

        await _mouse(pilot, events.MouseDown, at)
        await pilot.pause()
        store.release_all()
        await _wait_for_results(screen, pilot, "needle")
        assert screen._get_selected_session_id() == "session-3"
        await _mouse(pilot, events.MouseUp, at)
        await pilot.pause()
        assert results == []
        assert pilot.app.screen is screen

        # Tried again at once: the press that did nothing is not in the way.
        await _mouse(pilot, events.MouseDown, at)
        await _mouse(pilot, events.MouseUp, at)
        if pressed == "delete":
            await _wait_until_asked_to_delete(pilot, "session-3")
        else:
            await wait_for(lambda: results == ["session-3"], pilot=pilot, description="the session shown is resumed")


@pytest.mark.usefixtures("frozen_earlier_heap")
@pytest.mark.parametrize("how", ["mouse", "enter"])
@pytest.mark.parametrize("pressed", ["row", "resume", "delete"])
@pytest.mark.asyncio
async def test_a_press_does_not_act_on_a_session_selected_before_it_is_handled(
    pressed: str, how: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Between a widget posting its press and the screen handling it, new rows may show and it may be pressed again."""
    screen = SessionsScreen(GatedPageStore(5))
    results: list[object] = []

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen, results.append)
        await wait_for_load_idle(screen, pilot)
        table = screen.query_one("#sessions", _SessionTable)
        target = table if pressed == "row" else screen.query_one(f"#{pressed}", Button)
        if isinstance(target, Button):
            # It shows the first press until the test ends that.
            target.active_effect_duration = 60
        message = DataTable.RowSelected if pressed == "row" else Button.Pressed
        post = target.post_message

        async def press(*, release: bool = True) -> None:
            if how == "enter":
                target.focus()
                await pilot.press("enter")
            else:
                at = await _point(pilot, target, 4, 1)
                await _mouse(pilot, events.MouseDown, at)
                if release:
                    await _mouse(pilot, events.MouseUp, at)

        held = _hold_messages(monkeypatch, target, message)
        await press()
        await wait_for(lambda: len(held) == 1, pilot=pilot, description="the press is made")
        monkeypatch.setattr(target, "post_message", post)
        table.move_cursor(row=2)
        if pressed != "row":
            # Pressed again: not let go yet, or while it still shows the first press and takes no other.
            await press(release=False)
            assert target.has_class("-active")
        post(held[0])
        await pilot.pause()

        if pressed == "row":
            await wait_for(lambda: results == ["session-0"], pilot=pilot, description="the one pressed is resumed")
            return
        assert results == []
        assert pilot.app.screen is screen
        assert screen._get_selected_session_id() == "session-2"

        # Pressed again, on the session selected by now.
        target.remove_class("-active")
        await press()
        if pressed == "resume":
            await wait_for(lambda: results == ["session-2"], pilot=pilot, description="the session shown is resumed")
        else:
            await _wait_until_asked_to_delete(pilot, "session-2")


async def _wait_until_asked_to_delete(pilot, session_id: str) -> None:
    def asked() -> bool:
        dialog = pilot.app.screen
        return (
            isinstance(dialog, ConfirmDialog)
            and dialog.is_mounted
            and session_short_id(session_id) in str(dialog.query_one("#confirm-message", Static).content)
        )

    await wait_for(asked, pilot=pilot, description=f"it asks to delete {session_id}")


@pytest.mark.usefixtures("frozen_earlier_heap")
@pytest.mark.parametrize("start", ["scrolled", "header"])
@pytest.mark.asyncio
async def test_a_press_elsewhere_does_not_act_on_the_new_rows_under_its_release(start: str) -> None:
    """The first row stays the first: it is the press that was not on it."""
    store = GatedPageStore(60)
    # The first row, and the one pressed once scrolled, which moves up.
    for index in (0, 10):
        store.sessions[index].title = "needle"
    screen = SessionsScreen(store)
    results: list[object] = []

    async with SessionsHostApp().run_test(size=(80, 24)) as pilot:
        await pilot.app.push_screen(screen, results.append)
        await wait_for_load_idle(screen, pilot)
        table = screen.query_one("#sessions", _SessionTable)
        first_row = await _point(pilot, table, 4, 1)
        _search_box(screen).value = "needle"
        await wait_for_blocked_loads(store, pilot, 1)
        if start == "scrolled":
            # Not before: the first load scrolls to its cursor once it is drawn.
            table.scroll_to(y=10, animate=False, force=True)
            await wait_for(lambda: table.scroll_y == 10, pilot=pilot, description="the table scrolls")

        await _mouse(pilot, events.MouseDown, first_row if start == "scrolled" else first_row - Offset(0, 1))
        await pilot.pause()
        assert table.scroll_y == (10 if start == "scrolled" else 0)
        store.release_all()
        await _wait_for_results(screen, pilot, "needle")
        assert (table.scroll_y, screen._get_selected_session_id()) == (0, "session-0")
        await _mouse(pilot, events.MouseUp, first_row)
        await pilot.pause()
        assert results == []
        assert pilot.app.screen is screen

        await _mouse(pilot, events.MouseDown, first_row)
        await _mouse(pilot, events.MouseUp, first_row)
        await wait_for(lambda: results == ["session-0"], pilot=pilot, description="the session shown is resumed")


@pytest.mark.usefixtures("frozen_earlier_heap")
@pytest.mark.parametrize("start", ["row", "header", "blank"])
@pytest.mark.asyncio
async def test_a_press_released_on_another_row_selects_that_row(start: str) -> None:
    """With no new rows in between, where the press was does not matter."""
    screen = SessionsScreen(GatedPageStore(5))

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        table = screen.query_one("#sessions")
        header = await _point(pilot, table, 4, 0)
        press = {"row": 2, "header": 0, "blank": table.region.height - 1}
        await _mouse(pilot, events.MouseDown, header + Offset(0, press[start]))
        await _mouse(pilot, events.MouseUp, header + Offset(0, 3))
        await wait_for(
            lambda: screen._get_selected_session_id() == "session-2", pilot=pilot, description="the row is selected"
        )


@pytest.mark.usefixtures("frozen_earlier_heap")
@pytest.mark.parametrize("pressed", ["row", "header", "row-to-header", "resume", "surface-cli", "cancel", "dialog"])
@pytest.mark.asyncio
async def test_a_press_the_new_rows_do_not_concern_keeps_its_click(pressed: str) -> None:
    store = GatedPageStore(5)
    # The first row, the one selected, stays itself for what acts on it, and gives way to another for the rest.
    store.sessions[0 if pressed in ("row", "resume") else 3].title = "needle"
    screen = SessionsScreen(store)
    results: list[object] = []

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen, results.append)
        await wait_for_load_idle(screen, pilot)
        sort_column = screen._sort_column
        _search_box(screen).value = "needle"
        await wait_for_blocked_loads(store, pilot, 1)
        if pressed == "dialog":
            screen.query_one("#sessions").focus()
            await pilot.press("down", "delete")
            await wait_for(
                lambda: isinstance(pilot.app.screen, ConfirmDialog) and pilot.app.screen.is_mounted,
                pilot=pilot,
                description="it asks first",
            )
            await pilot.pause()
            at = await _point(pilot, pilot.app.screen.query_one("#confirm-no"), 2, 1)
        elif pressed in ("row", "header", "row-to-header"):
            at = await _point(pilot, screen.query_one("#sessions"), 4, 0 if pressed == "header" else 1)
        else:
            at = await _point(pilot, screen.query_one(f"#{pressed}"), 2, 0 if pressed == "surface-cli" else 1)

        await _mouse(pilot, events.MouseDown, at)
        await pilot.pause()
        store.release_all()
        await _wait_for_results(screen, pilot, "needle")
        await _mouse(pilot, events.MouseUp, at - Offset(0, 1) if pressed == "row-to-header" else at)

        done = {
            "row": lambda: results == ["session-0"],
            "header": lambda: screen._sort_column != sort_column,
            "row-to-header": lambda: screen._sort_column != sort_column,
            "resume": lambda: results == ["session-0"],
            "surface-cli": lambda: screen.query_one("#surface-cli", Checkbox).value,
            "cancel": lambda: results == [None],
            "dialog": lambda: pilot.app.screen is screen,
        }
        await wait_for(done[pressed], pilot=pilot, description=f"the click on {pressed} acts")


@pytest.mark.usefixtures("frozen_earlier_heap")
@pytest.mark.asyncio
async def test_a_closed_browser_is_let_go() -> None:
    """Without the terminal losing focus first."""
    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:

        async def open_and_close() -> weakref.ref[SessionsScreen]:
            screen = SessionsScreen(FakeSessionStore(3))
            closed = weakref.ref(screen)
            await pilot.app.push_screen(screen)
            await wait_for_load_idle(screen, pilot)
            await pilot.press("escape")
            await wait_for(lambda: not screen.is_running, pilot=pilot, description="the browser closes")
            return closed

        closed = await open_and_close()

        def released() -> bool:
            gc.collect()
            return closed() is None

        await wait_for(released, pilot=pilot, description="the closed browser is released")


@pytest.mark.usefixtures("frozen_earlier_heap")
@pytest.mark.parametrize("key", ["a", "tab"])
@pytest.mark.asyncio
async def test_controls_hidden_while_the_app_is_out_of_focus_do_not_take_focus_back(key: str) -> None:
    store = GatedPageStore(0, free_loads=0)
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_blocked_loads(store, pilot, 1)
        await pilot.press(key)
        pilot.app.post_message(events.AppBlur())
        await wait_for(lambda: pilot.app.focused is None, pilot=pilot, description="the app loses focus")
        store.release_all()
        await wait_for_load_idle(screen, pilot)
        assert _note(screen) == "No saved sessions."
        pilot.app.post_message(events.AppFocus())
        await pilot.pause()
        assert not screen.query_one("#footer").display
        assert pilot.app.focused is None


@pytest.mark.usefixtures("frozen_earlier_heap")
@pytest.mark.asyncio
async def test_a_list_hidden_while_the_app_is_out_of_focus_does_not_take_focus_back() -> None:
    screen = SessionsScreen(GatedPageStore(5))

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        table = screen.query_one("#sessions")
        screen.set_focus(table)
        pilot.app.post_message(events.AppBlur())
        await wait_for(lambda: pilot.app.focused is None, pilot=pilot, description="the app loses focus")
        _search_box(screen).value = "none"
        await _wait_for_results(screen, pilot, "none")
        pilot.app.post_message(events.AppFocus())
        await pilot.pause()
        assert not table.display
        assert pilot.app.focused is not table


@pytest.mark.usefixtures("frozen_earlier_heap")
@pytest.mark.asyncio
async def test_filters_hidden_while_the_app_is_out_of_focus_do_not_take_focus_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = FakeSessionStore(1)
    screen = SessionsScreen(store)
    deleted = asyncio.Event()
    delete_session = store.delete_session

    async def delete(session_id: str, **options: bool) -> None:
        await deleted.wait()
        await delete_session(session_id, **options)

    monkeypatch.setattr(store, "delete_session", delete)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        # The last session is being deleted.
        await confirm_delete(screen, pilot)
        await wait_for(lambda: pilot.app.screen is screen, pilot=pilot, description="the browser is back")
        checkbox = screen.query_one("#surface-cli")
        screen.set_focus(checkbox)
        assert _controls_shown(screen)
        assert pilot.app.focused is checkbox
        pilot.app.post_message(events.AppBlur())
        await wait_for(lambda: pilot.app.focused is None, pilot=pilot, description="the app loses focus")
        deleted.set()
        await wait_for(lambda: _note(screen) == "No saved sessions.", pilot=pilot, description="the list is empty")
        await wait_for_load_idle(screen, pilot)
        pilot.app.post_message(events.AppFocus())
        await pilot.pause()
        assert pilot.app.focused is None


@pytest.mark.usefixtures("frozen_earlier_heap")
@pytest.mark.parametrize(
    ("listing", "reading", "typed"),
    [
        ([*"session"], ["1"], "session1"),
        # A key to the rows does nothing yet, nor when they show.
        (["1", "enter"], ["down"], "1"),
        (["down"], ["1", "enter", "escape"], ""),
        (["down"], ["enter"], ""),
    ],
)
@pytest.mark.asyncio
async def test_typing_while_the_first_page_loads_searches_once_after_it_is_read(
    listing: list[str], reading: list[str], typed: str
) -> None:
    listed = asyncio.Event()

    class GatedListingStore(GatedPageStore):
        async def open_session_listing(
            self, *, kind: Literal["chat", "workflow"], repair: bool = True
        ) -> SessionListing:
            opened = await super().open_session_listing(kind=kind, repair=repair)
            await listed.wait()
            return opened

    store = GatedListingStore(12, free_loads=0)
    screen = SessionsScreen(store)
    results: list[object] = []

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen, results.append)
        await wait_for(lambda: store.listings_opened == ["chat"], pilot=pilot, description="the listing is being read")
        search = _search_box(screen)
        # Each key as a search of its own would put off the first rows for as long as the user types.
        for key in listing:
            await pilot.press(key)
            await wait_for(lambda: screen._search_timer is None, pilot=pilot, description="the search is due")
        assert store.pages_requested == []

        listed.set()
        await wait_for_blocked_loads(store, pilot, 1)
        for key in reading:
            await pilot.press(key)
            await wait_for(lambda: screen._search_timer is None, pilot=pilot, description="the search is due")
        assert len(store.pages_requested) == 1
        assert search.value == typed
        store.release_all()

        if typed:
            # The sessions show first, not the results of what had been typed by some point on the way.
            await wait_for_blocked_loads(store, pilot, 2)
            assert screen._shown_query == ""
            assert len(screen._session_ids) == 12
            assert pilot.app.focused is search
            store.release_all()
        await _wait_for_results(screen, pilot, typed)
        assert screen._session_ids == [f"session-{index}" for index in ((1, 10, 11) if typed else range(12))]
        table = screen.query_one("#sessions", _SessionTable)
        await pilot.pause()
        assert pilot.app.focused is search
        assert table.cursor_row == 0
        assert results == []
        assert len(store.pages_requested) == (2 if typed else 1)
        assert store.cancelled_loads == 0
        assert store.listings_opened == ["chat"]


@pytest.mark.asyncio
async def test_pager_walks_the_pages_and_hands_focus_to_the_table() -> None:
    store = FakeSessionStore(2 * SESSION_PAGE_SIZE + 50)
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        table = screen.query_one("#sessions", DataTable)
        assert _pager(screen) == (True, "Page 1 of 3", False)
        assert table.row_count == SESSION_PAGE_SIZE
        assert _subtitle(screen) == "250 sessions"

        next_page = screen.query_one("#session-pages #next-page", Button)
        next_page.focus()
        await wait_for(lambda: next_page.has_focus, pilot=pilot, description="Next has focus")
        await pilot.press("enter")
        await _wait_for_page(screen, pilot, 2)
        assert _pager(screen) == (False, "Page 2 of 3", False)
        assert screen._session_ids[0] == f"session-{SESSION_PAGE_SIZE}"
        assert pilot.app.focused is table

        await _click_pager(pilot, screen, "next-page")
        await _wait_for_page(screen, pilot, 3)
        assert _pager(screen) == (False, "Page 3 of 3", True)
        assert table.row_count == 50
        # Not the Previous button, which Textual would pick when Next is disabled under focus.
        assert pilot.app.focused is table

        await _click_pager(pilot, screen, "previous-page")
        await _wait_for_page(screen, pilot, 2)
        assert _pager(screen) == (False, "Page 2 of 3", False)


@pytest.mark.asyncio
async def test_the_last_requested_load_wins() -> None:
    store = GatedPageStore(2 * SESSION_PAGE_SIZE, surfaces=[CLI] * 10)
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)

        await _click_pager(pilot, screen, "next-page")
        await wait_for_blocked_loads(store, pilot, 1)
        await click_when_settled(pilot, "#surface-cli")
        await click_when_settled(pilot, "#surface-acp")
        # Each replacement waits for the page 2 read, which cancelling its load cannot stop.
        store.release_all()
        await wait_for_blocked_loads(store, pilot, 2)
        store.release_all()
        await wait_for_load_idle(screen, pilot)

        # The selection replaced while it waited read nothing.
        assert store.pages_requested[1:] == [(frozenset({TUI}), 2), (frozenset(SessionSurface), 1)]
        assert store.most_loads_running == 1
        assert store.cancelled_loads == 0
        assert screen._page == 1
        assert screen._session_ids[0] == "session-0"


@pytest.mark.asyncio
async def test_asking_again_for_the_page_on_its_way_leaves_its_load_running() -> None:
    store = GatedPageStore(2 * SESSION_PAGE_SIZE + 1)
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)

        await _click_pager(pilot, screen, "next-page")
        await wait_for_blocked_loads(store, pilot, 1)
        # The pager shows page 1 until page 2 arrives, so Next asks for page 2 again.
        await _click_pager(pilot, screen, "next-page")
        # The click still hands the table focus, or Enter on Next would skip a page once it arrives.
        assert pilot.app.focused is screen.query_one("#sessions")
        store.release_all()
        await _wait_for_page(screen, pilot, 2)

        # Read once: a second request would read it again after the first.
        assert store.pages_requested[1:] == [(frozenset({TUI}), 2)]
        assert store.cancelled_loads == 0
        assert _pager(screen) == (False, "Page 2 of 3", False)


@pytest.mark.asyncio
async def test_a_newer_search_waits_for_the_page_read_in_flight() -> None:
    store = GatedPageStore(SESSION_PAGE_SIZE + 10)
    for index, word in ((1, "first"), (2, "second"), (3, "third")):
        store.sessions[index].title = f"{word} needle"
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)

        _search_box(screen).value = "first"
        await wait_for_blocked_loads(store, pilot, 1)
        for word in ("second", "third"):
            _search_box(screen).value = word
            await wait_for(
                lambda word=word: screen._loading_request == (1, word),
                pilot=pilot,
                description=f"the {word} search is asked for",
            )
        store.release_all()
        await wait_for_blocked_loads(store, pilot, 2)
        store.release_all()
        await _wait_for_results(screen, pilot, "third")

        assert screen._session_ids == ["session-3"]
        # The second search, replaced while it waited, read nothing.
        assert store.loaded_ids[1:] == [("session-1",), ("session-3",)]
        assert store.most_loads_running == 1
        assert store.cancelled_loads == 0


@pytest.mark.asyncio
async def test_deleting_from_a_full_page_pulls_the_next_session_up() -> None:
    store = FakeSessionStore(SESSION_PAGE_SIZE + 1)
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        assert _pager(screen) == (True, "Page 1 of 2", False)

        screen.query_one("#sessions", DataTable).move_cursor(row=0)
        await confirm_delete(screen, pilot)
        await wait_for(
            lambda: f"session-{SESSION_PAGE_SIZE}" in screen._session_ids and not screen._loading,
            pilot=pilot,
            description="the next page's first session moves up",
        )

        assert len(screen._session_ids) == SESSION_PAGE_SIZE
        assert _pager(screen) == (True, "Page 1 of 1", True)
        assert _subtitle(screen) == "100 sessions"
        assert screen._get_selected_session_id() == "session-1"


@pytest.mark.asyncio
async def test_deleting_the_only_session_of_the_last_page_shows_the_page_before() -> None:
    store = FakeSessionStore(SESSION_PAGE_SIZE + 1)
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        await _click_pager(pilot, screen, "next-page")
        await _wait_for_page(screen, pilot, 2)
        assert screen._session_ids == [f"session-{SESSION_PAGE_SIZE}"]

        await confirm_delete(screen, pilot)
        await _wait_for_page(screen, pilot, 1)

        assert len(screen._session_ids) == SESSION_PAGE_SIZE
        assert _pager(screen) == (True, "Page 1 of 1", True)
        assert _note(screen) is None


class _GatedDeleteStore(GatedPageStore):
    """A page store whose deletes also wait, for :attr:`delete_gate`."""

    def __init__(self, count: int) -> None:
        super().__init__(count)
        self.delete_gate = asyncio.Event()
        self.deletes_started = 0

    async def delete_session(self, session_id: str, *, allow_active: bool = False) -> None:
        self.deletes_started += 1
        await self.delete_gate.wait()
        await super().delete_session(session_id, allow_active=allow_active)


@pytest.mark.parametrize("pending", ["page-load", "delete"])
@pytest.mark.asyncio
async def test_work_that_finishes_as_the_browser_closes_renders_nothing(pending: str) -> None:
    store = _GatedDeleteStore(SESSION_PAGE_SIZE + 1)
    pruned: list[bool] = []

    class Closing(SessionsScreen):
        # A relative CSS_PATH resolves against the subclass's module.
        CSS_PATH = Path(inspect.getfile(SessionsScreen)).parent / str(SessionsScreen.CSS_PATH)

        async def on_unmount(self) -> None:
            # Removal has pruned every widget, and the browser's work still runs: let it finish now.
            pruned.append(not self.children)
            store.release_all()
            store.delete_gate.set()
            for worker in [worker for worker in self.app.workers if worker.node is self]:
                await worker.wait()

    screen = Closing(store)
    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        if pending == "page-load":
            await _click_pager(pilot, screen, "next-page")
            await wait_for_blocked_loads(store, pilot, 1)
        else:
            await confirm_delete(screen, pilot)
            await wait_for(lambda: store.deletes_started == 1, pilot=pilot, description="the delete waits")
        await pilot.app.pop_screen()
    # Leaving run_test re-raises what the work raised as it finished.
    assert pruned == [True]


@pytest.mark.asyncio
async def test_closing_the_browser_cancels_the_page_load_in_flight() -> None:
    store = GatedPageStore(SESSION_PAGE_SIZE + 1)
    screen = SessionsScreen(store)

    async with SessionsHostApp().run_test(size=(120, 40)) as pilot:
        await pilot.app.push_screen(screen)
        await wait_for_load_idle(screen, pilot)
        await _click_pager(pilot, screen, "next-page")
        await wait_for_blocked_loads(store, pilot, 1)

        await pilot.app.pop_screen()
        await wait_for(lambda: store.cancelled_loads == 1, pilot=pilot, description="the page load is cancelled")

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared real-app setup for prompt-card, suggestion and shortcut flow tests."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import replace
from pathlib import Path
from types import ModuleType
from typing import TYPE_CHECKING, Any

import pytest

from chrys.app.tui.app import ChrysApp
from chrys.app.tui.screens.main.screen import MainScreen
from chrys.app.tui.widgets.chrome.input_bar import ChatDraft, RetainedDraft, _ChatTextArea
from chrys.app.tui.widgets.chrome.suggestion_list import SuggestionList
from chrys.foundation.events.types import PromptShortcutRef
from chrys.foundation.models.plugins import BindingRef, ComponentRef, ConsumerPath, ManagedComponentPin
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.prompt_shortcuts import PromptShortcut, load_prompt_shortcuts
from tests.support.waiting import wait_for

if TYPE_CHECKING:
    from textual.pilot import Pilot

_A_SIX_LINES = "def f():\n    return 1\n\nprint(f())\n# fifth\n# sixth"
_TAG = "[Pasted text #1 +5 lines]"


def use_immediate_shortcut_read(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep the Textual worker and real files, but remove thread scheduling from the fast-read cases."""

    import chrys.app.tui.screens.main.suggestions as suggestions_module

    async def read[T](_name: str, load: Callable[[], T]) -> T:
        return load()

    monkeypatch.setattr(suggestions_module, "run_abandonable", read)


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


def install_managed_shortcut(monkeypatch: pytest.MonkeyPatch, name: str) -> ManagedComponentPin:
    """Attach the managed pin on each file read, including a refresh at submit time."""
    pin = _shortcut_pin(name)

    def load(**folders: Any) -> list[PromptShortcut]:
        return [
            replace(shortcut, plugin_pin=pin) if shortcut.name == name else shortcut
            for shortcut in load_prompt_shortcuts(**folders)
        ]

    monkeypatch.setattr("chrys.app.tui.screens.main.suggestions.load_prompt_shortcuts", load)
    return pin


def _two_agent_registry(tmp_path: Path) -> AgentProfileRegistry:
    """The builtin agents, whose main ones (Code, QA) a card can switch between."""
    registry = AgentProfileRegistry()
    registry.load_all(user_dir=tmp_path / "agents")
    return registry


class _Sent:
    def __init__(self) -> None:
        self.texts: list[str] = []
        self.drafts: list[ChatDraft | None] = []
        self.refs: list[PromptShortcutRef | None] = []

    def __call__(self, text: str, draft: ChatDraft | None = None, *, retained: RetainedDraft | None = None) -> None:
        self.texts.append(text)
        self.drafts.append(draft)


async def _ready(pilot: Pilot, monkeypatch: pytest.MonkeyPatch) -> tuple[MainScreen, _ChatTextArea, _Sent]:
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
    # Until the shortcut files are read, Tab on a typed /name only says they are loading.
    await wait_for(lambda: main._suggestions._shortcuts() is not None, pilot=pilot, description="shortcuts read")
    main._state.runtime.profile_name = "Code"
    main._state.runtime.profile = "Code"
    sent = _Sent()
    monkeypatch.setattr(main, "_submit_user_text", sent)
    return main, main.query_one("#chat-input", _ChatTextArea), sent


async def _type(pilot: Pilot, text: str) -> None:
    await pilot.press(*["space" if char == " " else char for char in text])


def _highlighted_row(main: MainScreen) -> str:
    suggestions = main.query_one(SuggestionList)
    index = suggestions._highlighted
    assert index is not None
    return suggestions._contents[index].plain


def _memory_clipboard(
    monkeypatch: pytest.MonkeyPatch, app: ChrysApp, *, ssh: bool
) -> tuple[dict[str, str], list[str], list[str]]:
    """Route clipboard writes and reads through an in-memory store instead of the host or terminal."""
    from chrys.app.tui import clipboard

    text = {"value": ""}
    host_writes: list[str] = []
    terminal_writes: list[str] = []
    platform = clipboard.platform_helpers
    shadow = ModuleType(platform.__name__)
    shadow.__dict__.update(platform.__dict__)
    info = replace(platform.get_platform(), os_name="macos")
    shadow.get_platform = lambda: info

    def read_host() -> str:
        return text["value"]

    def write_host(value: str) -> None:
        host_writes.append(value)
        text["value"] = value

    def write_terminal(value: str) -> None:
        terminal_writes.append(value)
        app._clipboard = value

    shadow.clipboard_paste = read_host
    monkeypatch.setattr(clipboard, "platform_helpers", shadow)
    monkeypatch.setattr(clipboard, "clipboard_copy", write_host)
    monkeypatch.setattr(app, "copy_to_clipboard", write_terminal)
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    for name in ("SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"):
        if ssh and name == "SSH_CONNECTION":
            monkeypatch.setenv(name, "client 123 server 22")
        else:
            monkeypatch.delenv(name, raising=False)
    return text, host_writes, terminal_writes

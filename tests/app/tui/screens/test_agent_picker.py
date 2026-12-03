# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for the agent picker modal."""

from __future__ import annotations

from pathlib import Path

import pytest
from textual import events
from textual.app import App, ComposeResult
from textual.widgets import OptionList, Static, TextArea

from chrys.app.tui.screens.agents.picker import _AGENTS, AgentsScreen
from chrys.app.tui.screens.main.screen import MainScreen
from chrys.app.tui.widgets.chrome.input_bar import InputBar
from chrys.app.tui.widgets.chrome.suggestion_list import SuggestionList
from chrys.foundation.i18n import Localizer
from chrys.foundation.i18n.formatting import format_message
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import AgentProfile
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import ModelProfile
from tests.support.tui_app_harness import make_chrys_app
from tests.support.waiting import wait_for


def test_agent_picker_title_keeps_english_and_localizes_chinese() -> None:
    assert format_message(_AGENTS.bind()) == "Agents"
    assert Localizer("zh-Hans").render(_AGENTS.bind()) == "智能体"


@pytest.mark.asyncio
async def test_agent_picker_duplicate_queued_selection_events_complete_once() -> None:
    class _Harness(App):
        def __init__(self) -> None:
            super().__init__()
            self.agent_screen: AgentsScreen | None = None
            self.results: list[str | None] = []

        def compose(self) -> ComposeResult:
            yield Static("base")

        def on_mount(self) -> None:
            registry = AgentProfileRegistry()
            registry.load_builtins()
            self.agent_screen = AgentsScreen(registry, current_profile="Code")
            self.push_screen(self.agent_screen, self.results.append)

    async with _Harness().run_test() as pilot:
        await pilot.pause()
        screen = pilot.app.agent_screen
        assert screen is not None
        option_list = screen.query_one(OptionList)
        option_id = "QA"
        option = option_list.get_option(option_id)
        option_index = option_list.get_option_index(option_id)

        option_list.post_message(OptionList.OptionSelected(option_list, option, option_index))
        option_list.post_message(OptionList.OptionSelected(option_list, option, option_index))
        await pilot.pause()

    assert pilot.app.results == ["QA"]


@pytest.mark.parametrize(("mark", "query", "profile_id"), [("#", "Q&A Agent", "QA"), ("\uff04", "Fast", "fast")])
async def test_profile_picker_filters_after_repeated_prefixes(
    tmp_path: Path, mark: str, query: str, profile_id: str
) -> None:
    app = make_chrys_app(tmp_path / "state")
    async with app.run_test(size=(120, 40)) as pilot:
        await wait_for(lambda: isinstance(app.screen, MainScreen) and app.screen.is_mounted, pilot=pilot)
        main = app.screen
        assert isinstance(main, MainScreen)
        agents = AgentProfileRegistry()
        agents.load_all(user_dir=tmp_path / "agents")
        models = ModelProfileRegistry()
        models.register(ModelProfile(id="fast", name="Fast", model_id="vendor/fast"))
        main._services.agent_registry = agents
        main._services.model_registry = models

        bar = main.query_one(InputBar)
        popup = main.query_one(SuggestionList)
        editor = bar.query_one(TextArea)
        bar.focus_input()
        for char in mark * 2 + query:
            editor.post_message(events.Key(char, char))
        await wait_for(lambda: popup.is_visible and popup._values == [profile_id], pilot=pilot)
        assert editor.text == mark * 2 + query


async def test_agent_pickers_only_disable_the_current_profile_when_labels_match(tmp_path: Path) -> None:
    app = make_chrys_app(tmp_path / "state")
    async with app.run_test(size=(120, 40)) as pilot:
        await wait_for(lambda: isinstance(app.screen, MainScreen) and app.screen.is_mounted, pilot=pilot)
        main = app.screen
        assert isinstance(main, MainScreen)
        agents = AgentProfileRegistry()
        for name in ("Legal", "CodeReview"):
            agents.register(AgentProfile(name=name, display_name="Reviewer"))
        main._services.agent_registry = agents

        main._state.runtime.profile = "Reviewer"
        main._state.runtime.profile_name = "CodeReview"
        assert main._config_actions.resolve_profile_name() == "CodeReview"
        main.query_one(InputBar).focus_input()
        await pilot.press(*"#Reviewer")
        popup = main.query_one(SuggestionList)
        await wait_for(lambda: popup.is_visible and len(popup._values) == 2, pilot=pilot)
        assert dict(zip(popup._values, popup._disabled, strict=True)) == {"Legal": False, "CodeReview": True}

        await pilot.press("escape")
        main._config_actions.on_profile_tag_clicked()
        await wait_for(lambda: isinstance(app.screen, AgentsScreen) and app.screen.is_mounted, pilot=pilot)
        options = app.screen.query_one(OptionList)
        assert not options.get_option("Legal").disabled
        assert options.get_option("CodeReview").disabled

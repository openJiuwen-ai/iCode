# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Hidden live tools keep logical state without invalidating the shared screen's layout."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import pytest
from textual.scrollbar import ScrollTo
from textual.widget import Widget
from textual.widgets import Static

from chrys.app.tui.screens.main.screen import MainScreen
from chrys.app.tui.widgets.btw import BtwPage, BtwPanel
from chrys.app.tui.widgets.chat.messages import AgentMessage, UserMessage
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.app.tui.widgets.chat.renderers.ask_user import AskUserToolCall
from chrys.app.tui.widgets.chat.renderers.execute import ExecuteToolCall
from chrys.app.tui.widgets.chat.renderers.hosted_image import HostedImageToolCall
from chrys.app.tui.widgets.chat.renderers.sub_agent import SubAgentToolCall
from chrys.app.tui.widgets.chat.tool_call import ToolGroup
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import InvocationToolCallProgress, InvocationToolCallResult, InvocationToolCallStart
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.models.side_questions import SideQuestionEntry
from chrys.foundation.tool_kinds import KIND_ASK_USER, KIND_FILESYSTEM_WRITE, KIND_SHELL, KIND_SUB_AGENT
from chrys.foundation.tool_result_metadata import SHELL_EXIT_CODE_METADATA_KEY
from tests.support.pilot_barrier import screen_is_settled
from tests.support.tui_app_harness import make_chrys_app
from tests.support.tui_helpers import ChatPanelApp
from tests.support.waiting import wait_for

if TYPE_CHECKING:
    from pathlib import Path

    from textual.geometry import Size


async def test_long_transcript_hidden_tool_events_do_not_relayout_btw(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An existing hidden group handles real tool events without a full screen layout while /btw scrolls."""
    bus = EventBus()
    app = make_chrys_app(tmp_path, event_bus=bus)
    async with app.run_test(size=(110, 36)) as pilot:
        screen = app.screen
        assert isinstance(screen, MainScreen)
        panel = screen.query_one(ChatPanel)
        transcript = []
        # The regression is a full layout, observed directly below. Keep
        # several screens of real mounted messages behind the tool group.
        for index in range(60):
            transcript.extend((UserMessage(f"Question {index}"), AgentMessage(f"Answer {index}.")))
        await panel.mount(*transcript)
        screen._state.run.agent_running = True
        origin = InvocationOrigin("turn", "session", "turn", None)
        await bus.publish(
            InvocationToolCallStart(origin=origin, call_id="seed", tool_name="bash", tool_kind=KIND_SHELL)
        )
        await bus.publish(InvocationToolCallResult(origin=origin, call_id="seed", tool_name="bash", result="done"))
        group = panel.query_one(ToolGroup)
        content = group.query_one("#tg-content")
        btw = screen.query_one(BtwPanel)
        await btw.show_record(
            "side",
            SideQuestionEntry("2026-12-10T00:00:00+00:00", "Why?", "\n\n".join(["Detailed answer."] * 40), "side"),
        )
        page = btw.query_one(BtwPage)
        await wait_for(
            lambda: page.max_scroll_y > 12 and screen_is_settled(app, screen),
            pilot=pilot,
            description="long transcript and side card settled",
        )
        assert panel.virtual_size.height > 5 * panel.size.height
        assert group.collapsed
        assert not content.children

        full_layouts = []
        original_refresh_layout = screen._refresh_layout

        def record_layout(size: Size | None = None, scroll: bool = False) -> None:
            if not scroll:
                full_layouts.append(size)
            original_refresh_layout(size=size, scroll=scroll)

        monkeypatch.setattr(screen, "_refresh_layout", record_layout)
        for index in range(12):
            call_id = f"tool-{index}"
            await bus.publish(
                InvocationToolCallStart(
                    origin=origin,
                    call_id=call_id,
                    tool_name="bash",
                    tool_kind=KIND_SHELL,
                    args={"command": f"echo {index}"},
                )
            )
            await bus.publish(
                InvocationToolCallProgress(origin=origin, call_id=call_id, tool_name="bash", lines=[str(index)])
            )
            await bus.publish(
                InvocationToolCallResult(origin=origin, call_id=call_id, tool_name="bash", result=str(index))
            )
            page.post_message(ScrollTo(y=index + 1, animate=True))
            await pilot.pause()

        assert page.scroll_y == 12
        assert group.all_complete
        assert len(group._tool_records) == 13
        assert group._tool_records["tool-11"].result == "11"
        assert not content.children
        assert not group._tools
        assert full_layouts == []

        # Positive control: creating visible content does require a full layout.
        await panel.mount(UserMessage("Visible content changes the layout"))
        await wait_for(lambda: full_layouts, pilot=pilot, description="visible content triggers layout")


@pytest.mark.parametrize("finish", [False, True], ids=["running", "failed"])
async def test_hidden_shell_restores_edited_args_and_bounded_progress(finish: bool) -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        group = ToolGroup(collapsed=True)
        await panel.mount(group)
        await group.add_tool("shell", "bash", KIND_SHELL, args={"command": "old"})
        group.update_tool_args("shell", {"command": "new"})
        group.update_tool_progress("shell", [f"line {index}" for index in range(15)])
        group.update_tool_progress("shell", ["last"])
        await group.add_tool("shell", "bash", KIND_SHELL, args={"command": "new"})
        if finish:
            group.complete_tool("shell", "", metadata={SHELL_EXIT_CODE_METADATA_KEY: 1})
        assert group.get_tool("shell") is None
        assert not group.query_one("#tg-content").children

        group.collapsed = False
        await group.wait_for_replay_content()
        tool = group.get_tool("shell")
        assert isinstance(tool, ExecuteToolCall)
        assert tool.args == {"command": "new"}
        assert tool._progress_lines == [f"line {index}" for index in range(6, 15)] + ["last"]
        assert tool.status == ("error" if finish else "running")
        group.update_tool_progress("shell", ["after-open"])
        assert tool._progress_lines[-1] == ("last" if finish else "after-open")


async def test_hidden_mixed_group_retains_live_interactive_cards_and_restores_ordinary_tools() -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        group = ToolGroup(collapsed=True)
        await panel.mount(group)
        await group.add_tool("ordinary", "edit_file", KIND_FILESYSTEM_WRITE, args={"path": "a.py"})
        await group.add_tool("ask", "ask_user", KIND_ASK_USER)
        await group.add_tool("agent", "explore_agent", KIND_SUB_AGENT, args={"prompt": "Investigate"})
        ask = group.get_tool("ask")
        agent = group.get_tool("agent")
        assert group.get_tool("ordinary") is None
        assert isinstance(ask, AskUserToolCall)
        assert isinstance(agent, SubAgentToolCall)

        group.complete_tool("ordinary", "Edited a.py", file_snapshot=("old\n", "new\n"))
        group.collapsed = False
        await group.wait_for_replay_content()
        assert group.get_tool("ask") is ask
        assert group.get_tool("agent") is agent
        assert [card.call_id for card in group.query_one("#tg-content").children] == ["ordinary", "ask", "agent"]
        assert group.get_tool("ordinary").status == "complete"


@pytest.mark.parametrize("failed", [False, True], ids=["running", "failed"])
async def test_hidden_hosted_image_restores_latest_snapshot_and_partial_payload(failed: bool) -> None:
    image = {
        "type": "data",
        "uri": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ZkAAAAASUVORK5CYII=",
        "media_type": "image/png",
    }
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        group = ToolGroup(collapsed=True)
        await panel.mount(group)
        await group.add_tool("image", "image", "", provider_hosted=True, hosted_family="image", provider="openai")
        group.update_tool_progress("image", ["old preview"])
        group.update_tool_progress(
            "image", ["new preview"], image_contents=[image], snapshot_metadata={"partial_index": 1}
        )
        # A repeated start is an identity refresh, not a reset of partial output.
        await group.add_tool("image", "image", "", provider_hosted=True, hosted_family="image", provider="openai")
        assert group.get_tool("image") is None
        if failed:
            group.update_tool_status("image", "failed", metadata={"result_text": "Error: generation failed"})
        group.collapsed = False
        await group.wait_for_replay_content()
        card = group.get_tool("image")
        assert isinstance(card, HostedImageToolCall)
        assert card.image_contents == [image]
        assert card.metadata["partial_index"] == 1
        assert card.status == ("error" if failed else "running")
        body = str(card.query_one("#tc-body", Static).content)
        assert ("generation failed" if failed else "new preview") in body
        assert "old preview" not in body
        await wait_for(lambda: card.query("#tc-images"), pilot=pilot, description="restored partial image mounted")


@pytest.mark.parametrize("finish", [False, True], ids=["running", "completed"])
@pytest.mark.parametrize("command", ["old", ""], ids=["existing-command", "empty-command"])
async def test_record_updates_during_expand_mount_are_applied_after_composition(
    finish: bool, command: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Args, progress, and a terminal result must survive the real asynchronous restore-mount window."""
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        group = ToolGroup(collapsed=True)
        await panel.mount(group)
        await group.add_tool("shell", "bash", KIND_SHELL, args={"command": command})
        content = group.query_one("#tg-content")
        original_mount = content.mount
        started = asyncio.Event()
        release = asyncio.Event()

        async def delayed_mount(
            *widgets: Widget,
            before: Widget | str | int | None = None,
            after: Widget | str | int | None = None,
        ) -> None:
            started.set()
            await release.wait()
            await original_mount(*widgets, before=before, after=after)

        monkeypatch.setattr(content, "mount", delayed_mount)
        group.collapsed = False
        task = asyncio.create_task(group.wait_for_replay_content())
        try:
            # The page's pump owns the held mount. A Pilot barrier would wait
            # for that same pump before this test could release it.
            await wait_for(lambda: started.is_set() or task.done(), description="restore mount started")
            if task.done():
                await task
            assert started.is_set()
            assert not task.done()
            group.update_tool_args("shell", {"command": "new"})
            group.update_tool_progress("shell", ["during mount"])
            if finish:
                group.complete_tool("shell", "final output", 50)
        finally:
            release.set()
            await task

        card = group.get_tool("shell")
        assert isinstance(card, ExecuteToolCall)
        assert card.args == {"command": "new"}
        assert str(card.query_one("#exec-cmd", Static).content) == "new"
        assert card._progress_lines == ["during mount"]
        assert card.status == ("complete" if finish else "running")
        if finish:
            assert card.result_text == "final output"


@pytest.mark.parametrize(("tool_name", "tool_kind"), [("bash", KIND_SHELL), ("ordinary", "")])
@pytest.mark.parametrize("result", ["", "partial output"])
async def test_hidden_interrupted_result_restores_error(tool_name: str, tool_kind: str, result: str) -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        group = ToolGroup(collapsed=True)
        await panel.mount(group)
        await group.add_tool("tool", tool_name, tool_kind)
        group.complete_tool("tool", result, canonical_status="interrupted")
        group.collapsed = False
        await group.wait_for_replay_content()
        card = group.get_tool("tool")
        assert card is not None
        assert card.status == "error"
        assert card.canonical_status == "interrupted"
        assert card.result_text == (result or "interrupted")


async def test_empty_hosted_replay_failure_is_not_labeled_interrupted() -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        group = ToolGroup(collapsed=True)
        await panel.mount(group)
        await group.add_collapsed_replay_tool(
            "failed",
            "search",
            "",
            provider_hosted=True,
            hosted_family="search",
            canonical_status="failed",
            result="",
        )
        group.collapsed = False
        await group.wait_for_replay_content()
        card = group.get_tool("failed")
        assert card is not None
        assert card.status == "error"
        assert card.canonical_status == "failed"
        assert card.result_text == ""
        assert "interrupted" not in str(card.query_one("#tc-body", Static).content).lower()


async def test_repeated_hosted_start_preserves_running_status_and_provider_identity() -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        group = ToolGroup(collapsed=True)
        await panel.mount(group)
        await group.add_tool(
            "hosted",
            "search",
            "",
            provider_hosted=True,
            hosted_family="search",
            provider="openai",
            provider_call_id="provider-call",
            provider_item_type="web_search_call",
            canonical_status="running",
        )
        group.update_tool_progress("hosted", ["searching now"], provider_status="searching")
        await group.add_tool("hosted", "search", "", provider_hosted=True, canonical_status="pending")
        record = group._tool_records["hosted"]
        assert record.canonical_status == "running"
        assert record.provider_status == "searching"
        assert record.provider_call_id == "provider-call"
        assert record.provider == "openai"
        assert record.hosted_family == "search"
        assert record.provider_item_type == "web_search_call"
        group.collapsed = False
        await group.wait_for_replay_content()
        card = group.get_tool("hosted")
        assert card is not None
        assert card.canonical_status == "running"
        assert card.provider_status == "searching"
        assert card.provider_call_id == "provider-call"
        assert "searching now" in str(card.query_one("#tc-body", Static).content)


@pytest.mark.parametrize("eager", [False, True], ids=["visible-shell", "hidden-inline-question"])
async def test_add_mount_applies_racing_completion_once(eager: bool, monkeypatch: pytest.MonkeyPatch) -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        group = ToolGroup(collapsed=eager)
        await panel.mount(group)
        content = group.query_one("#tg-content")
        original_mount = content.mount
        started = asyncio.Event()
        release = asyncio.Event()
        terminal_calls = []
        original_build = group._build_tool_widget

        def record_build(record):
            card = original_build(record)
            original_complete = card.set_complete

            def record_complete(
                result,
                duration_ms=0,
                *,
                image_contents=None,
                file_snapshot=None,
                approval=None,
                metadata=None,
                artifacts=None,
                lazy=False,
            ):
                terminal_calls.append(result)
                original_complete(
                    result,
                    duration_ms,
                    image_contents=image_contents,
                    file_snapshot=file_snapshot,
                    approval=approval,
                    metadata=metadata,
                    artifacts=artifacts,
                    lazy=lazy,
                )

            monkeypatch.setattr(card, "set_complete", record_complete)
            return card

        async def delayed_mount(
            *widgets: Widget,
            before: Widget | str | int | None = None,
            after: Widget | str | int | None = None,
        ) -> None:
            started.set()
            await release.wait()
            await original_mount(*widgets, before=before, after=after)

        monkeypatch.setattr(group, "_build_tool_widget", record_build)
        monkeypatch.setattr(content, "mount", delayed_mount)
        task = asyncio.create_task(
            group.add_tool("tool", "ask_user" if eager else "bash", KIND_ASK_USER if eager else KIND_SHELL)
        )
        try:
            await wait_for(lambda: started.is_set() or task.done(), description="initial tool mount held")
            if task.done():
                await task
            assert started.is_set()
            assert not task.done()
            group.update_tool_progress("tool", ["racing progress"])
            group.complete_tool("tool", "final result", 5)
            assert terminal_calls == []
        finally:
            release.set()
            await task
        assert terminal_calls == ["final result"]
        card = group.get_tool("tool")
        assert card is not None
        assert card.status == "complete"
        assert card.result_text == "final result"
        if not eager:
            assert isinstance(card, ExecuteToolCall)
            assert card._progress_lines == ["racing progress"]


async def test_mounted_image_progress_is_recorded_without_duplicate_terminal_preview_decode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    image = {
        "type": "data",
        "uri": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ZkAAAAASUVORK5CYII=",
        "media_type": "image/png",
    }
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        group = ToolGroup()
        await panel.mount(group)
        await group.add_tool("image", "image", "", provider_hosted=True, hosted_family="image")
        group.update_tool_progress("image", ["mounted preview"], image_contents=[image])
        assert group._tool_records["image"].display_state == {"progress_lines": ["mounted preview"]}
        group.update_tool_status("image", "failed", metadata={"result_text": "Error: generation failed"})
        group.collapsed = True
        await wait_for(lambda: group.get_tool("image") is None, pilot=pilot, description="image subtree pruned")

        renders = []
        original_render = HostedImageToolCall._render_image_contents

        def record_images(card, images):
            if images:
                renders.append(list(images))
            original_render(card, images)

        monkeypatch.setattr(HostedImageToolCall, "_render_image_contents", record_images)
        group.collapsed = False
        await group.wait_for_replay_content()
        card = group.get_tool("image")
        assert isinstance(card, HostedImageToolCall)
        assert card.status == "error"
        assert renders == [[image]]

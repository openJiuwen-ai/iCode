# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Drive chat delegation controls through the session bus and real modal stack."""

from __future__ import annotations

import pytest

from chrys.app.tui.screens.dialogs.approval import ApprovalDialog
from chrys.app.tui.screens.dialogs.sub_agent_detail import SubAgentDetail
from chrys.app.tui.screens.main.hook_confirmation_dialog import HookConfirmationDialog
from chrys.app.tui.widgets.chat.messages import AgentMessage
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.foundation.events.types import (
    ApprovalCancelled,
    ApprovalRequest,
    ApprovalResponse,
    HookConfirmationRequest,
    HookConfirmationResponse,
    InvocationDelegationsDrained,
    InvocationPaused,
    InvocationProgress,
    InvocationResumed,
    InvocationSettled,
    InvocationStarted,
    InvocationToolCallStart,
    SleepSkip,
)
from chrys.foundation.i18n.formatting import format_message
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.tool_kinds import KIND_SLEEP
from tests.app.tui.screens.main.test_hook_confirmation_flow import _SESSION, _ready, _setup
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import wait_for


async def _start(bus, suffix):
    parent = InvocationOrigin("turn", _SESSION, "parent", None)
    origin = InvocationOrigin("sub_agent", _SESSION, "abcdef12345" + suffix, parent)
    args = {"action": "start", "profile": "scan", "prompt": "Inspect " + suffix}
    await bus.publish(
        InvocationToolCallStart(
            origin=parent, session_id=_SESSION, call_id=suffix, tool_name="scan", tool_kind="sub_agent", args=args
        )
    )
    await bus.publish(
        InvocationStarted(
            origin=origin,
            session_id=_SESSION,
            tool_name="scan",
            agent_name="Scan",
            parent_call_id=suffix,
            asynchronous=True,
            opening_prompt=args["prompt"],
        )
    )
    return origin


@pytest.mark.asyncio
@pytest.mark.parametrize("from_approval", [False, True], ids=["sidebar", "approval"])
async def test_skip_sleep_from_live_detail_targets_the_selected_child(tmp_path, from_approval):
    bus, _, _, app = await _setup(tmp_path)
    skipped = []

    async def record(event):
        skipped.append(event.call_id)

    await bus.subscribe(SleepSkip, record)
    async with app.run_test(size=(132, 42)) as pilot:
        main = await _ready(pilot)
        main._set_agent_running(True)
        for suffix in ("1", "2"):
            origin = await _start(bus, suffix)
            await bus.publish(
                InvocationToolCallStart(
                    origin=origin,
                    session_id=_SESSION,
                    call_id=f"sleep-{suffix}",
                    tool_name="sleep",
                    tool_kind=KIND_SLEEP,
                    args={"seconds": 60},
                )
            )

        if from_approval:
            # A sibling call in the same batch can be awaiting approval while this sleep runs.
            await bus.publish(
                ApprovalRequest(
                    origin=origin,
                    session_id=_SESSION,
                    request_id="write",
                    tool_name="write_file",
                    args={"path": "a.py", "content": "pass"},
                )
            )
            await wait_for(lambda: isinstance(app.screen, ApprovalDialog) and app.screen.is_mounted, pilot=pilot)
            await pilot.press("ctrl+o")
        else:
            main.open_delegation(origin.invocation_id, from_sidebar=True)
        await wait_for(
            lambda: (
                isinstance(app.screen, SubAgentDetail)
                and app.screen.is_mounted
                and bool(app.screen.query("#sleep-skip-btn"))
            ),
            pilot=pilot,
        )
        await click_when_settled(pilot, "#sleep-skip-btn")
        await wait_for(lambda: bool(skipped), pilot=pilot, description="skip from the transcript")
        assert skipped == ["sleep-2"]
        assert isinstance(app.screen, SubAgentDetail)
        await pilot.press("escape")
        if from_approval:
            await wait_for(lambda: isinstance(app.screen, ApprovalDialog) and app.screen.is_mounted, pilot=pilot)
            assert main.query_one(ChatPanel).delegations[origin.invocation_id].awaiting_approval


@pytest.mark.asyncio
async def test_open_details_during_approval_and_queue_second_task(tmp_path):
    bus, _, _, app = await _setup(tmp_path)
    answers = []

    async def record(event):
        answers.append(event.request_id)

    await bus.subscribe(ApprovalResponse, record)
    await bus.subscribe(HookConfirmationResponse, record)
    async with app.run_test(size=(132, 42)) as pilot:
        main = await _ready(pilot)
        main._set_agent_running(True)
        first = await _start(bus, "1")
        second = await _start(bus, "2")
        runs = main.query_one(ChatPanel).delegations
        one = runs[first.invocation_id]
        two = runs[second.invocation_id]
        assert one.short_id != two.short_id
        await bus.publish(
            ApprovalRequest(
                origin=first,
                session_id=_SESSION,
                request_id="a",
                tool_name="write_file",
                args={"path": "a.py", "content": "pass"},
            )
        )
        await wait_for(
            lambda: isinstance(app.screen, ApprovalDialog) and app.screen.is_mounted and one.awaiting_approval,
            pilot=pilot,
        )
        approval = app.screen
        container = approval.query_one("#approval-container")
        assert not approval.query("#view-sub-agent")
        subtitle = str(container.border_subtitle)
        assert one.short_id in subtitle and "View subagent" in subtitle
        assert "Ctrl+O" not in subtitle
        await click_when_settled(
            pilot, container, offset=(container.outer_size.width - 7, container.outer_size.height - 1)
        )
        await wait_for(lambda: isinstance(app.screen, SubAgentDetail) and app.screen.is_mounted, pilot=pilot)
        detail = app.screen
        assert detail.run_id == one.run_id
        await bus.publish(
            HookConfirmationRequest(
                origin=second,
                session_id=_SESSION,
                request_id="b",
                operation_id="op",
                revision=1,
                run_id="hook-b",
                hook_id="h",
                subject="tool",
                tool_name="edit_file",
            )
        )
        await wait_for(lambda: two.awaiting_approval, pilot=pilot)
        assert app.screen is detail and answers == []
        await pilot.press("escape")
        await wait_for(lambda: app.screen is approval, pilot=pilot)
        await pilot.press("ctrl+o")
        await wait_for(lambda: isinstance(app.screen, SubAgentDetail) and app.screen.is_mounted, pilot=pilot)
        await bus.publish(ApprovalCancelled(session_id=_SESSION, request_id="a"))
        await wait_for(lambda: not one.awaiting_approval, pilot=pilot)
        assert isinstance(app.screen, SubAgentDetail) and answers == []
        await pilot.press("escape")
        await wait_for(lambda: isinstance(app.screen, HookConfirmationDialog) and app.screen.is_mounted, pilot=pilot)
        hook = app.screen
        await pilot.press("ctrl+o")
        await wait_for(
            lambda: (
                isinstance(app.screen, SubAgentDetail) and app.screen.is_mounted and app.screen.run_id == two.run_id
            ),
            pilot=pilot,
        )
        await pilot.press("escape")
        await wait_for(lambda: app.screen is hook, pilot=pilot)
        await click_when_settled(pilot, "#confirm-yes")
        await wait_for(lambda: app.screen is main and answers == ["b"], pilot=pilot)


@pytest.mark.asyncio
async def test_async_pause_and_settlement_survive_parent_teardown(tmp_path):
    bus, _, _, app = await _setup(tmp_path)
    async with app.run_test(size=(132, 42)) as pilot:
        main = await _ready(pilot)
        main._set_agent_running(True)
        origin = await _start(bus, "1")
        run = main.query_one(ChatPanel).delegations[origin.invocation_id]
        paused = InvocationPaused(origin=origin, session_id=_SESSION, parent_call_id="1", reason="acp_transport")
        await bus.publish(paused)
        assert run.status == "paused" and run.pause_event_id == paused.event_id
        assert main._events.attention_mark() == "!"
        assert (
            run.pause_display is not None and format_message(run.pause_display) == "External ACP transport interrupted"
        )
        await bus.publish(InvocationResumed(origin=origin, session_id=_SESSION))
        assert run.status == "running"
        assert main._events.attention_mark() == ""
        main._set_agent_running(False)
        await bus.publish(InvocationProgress(origin=origin, session_id=_SESSION, parent_call_id="1", stopping=True))
        assert run.status == "stopping"
        await bus.publish(paused)
        assert run.status == "stopping"
        finished = InvocationSettled(
            origin=origin,
            session_id=_SESSION,
            parent_call_id="1",
            tool_name="scan",
            status="completed",
            card_text="Reviewed",
        )
        await bus.publish(
            InvocationDelegationsDrained(
                origin=origin.parent, session_id=_SESSION, settlements=(finished,), unsent_ids=(run.run_id,)
            )
        )
        assert run.status == "completed" and run.card_text == "Reviewed" and run.report_unsent


@pytest.mark.asyncio
async def test_reopening_a_settled_task_without_audit_shows_the_full_copyable_answer(tmp_path):
    bus, _, _, app = await _setup(tmp_path)
    async with app.run_test(size=(132, 42)) as pilot:
        main = await _ready(pilot)
        main._set_agent_running(True)
        origin = await _start(bus, "1")
        answer = "reviewed " * 2000 + "end"
        await bus.publish(
            InvocationSettled(
                origin=origin,
                session_id=_SESSION,
                parent_call_id="1",
                tool_name="scan",
                status="completed",
                card_text=answer,
            )
        )
        main.open_delegation(origin.invocation_id)
        await wait_for(
            lambda: (
                isinstance(app.screen, SubAgentDetail)
                and app.screen.is_mounted
                and bool(app.screen.query(AgentMessage))
            ),
            pilot=pilot,
        )
        assert isinstance(app.screen, SubAgentDetail)
        assert app.screen.query_one(AgentMessage).text == app.screen._raw_output == answer


@pytest.mark.asyncio
async def test_stop_confirmation_keeps_enter_and_drops_expired_question(tmp_path):
    from chrys.app.tui.screens.dialogs.confirm import ConfirmDialog
    from chrys.foundation.errors.display import _DNS_FAILED, _MAYBE_OFFLINE
    from chrys.foundation.events.types import AskUserTimedOut, InvocationAbortRequested, QuestionToUser
    from chrys.foundation.models.ask_user import AskUserQuestion

    bus, _, _, app = await _setup(tmp_path)
    stopped = []

    async def record(event):
        stopped.append((event.invocation_id, event.session_id, event.pause_event_id))

    await bus.subscribe(InvocationAbortRequested, record)
    async with app.run_test(size=(132, 42)) as pilot:
        main = await _ready(pilot)
        main._set_agent_running(True)
        child = await _start(bus, "1")
        paused = InvocationPaused(
            origin=child,
            session_id=_SESSION,
            parent_call_id="1",
            last_error="raw provider error",
            last_error_display=_DNS_FAILED.bind(host="test.local"),
            last_error_hint=_MAYBE_OFFLINE.bind(app="iCode"),
        )
        await bus.publish(paused)
        main.open_delegation(child.invocation_id)
        await wait_for(lambda: isinstance(app.screen, SubAgentDetail) and app.screen.is_mounted, pilot=pilot)
        hint = str(app.screen.query_one("#sub-agent-hint").render())
        assert "test.local" in hint and "iCode" in hint and "raw provider error" not in hint
        await click_when_settled(pilot, "#sub-agent-stop")
        await wait_for(lambda: isinstance(app.screen, ConfirmDialog) and app.screen.is_mounted, pilot=pilot)
        confirm = app.screen
        await bus.publish(
            QuestionToUser(request_id="q", session_id=_SESSION, questions=(AskUserQuestion(question="Continue?"),))
        )
        await bus.publish(AskUserTimedOut(request_id="q", session_id=_SESSION))
        assert app.screen is confirm
        await click_when_settled(pilot, "#confirm-yes")
        await wait_for(lambda: bool(stopped), pilot=pilot)
        assert stopped == [(child.invocation_id, _SESSION, paused.event_id)]
        await pilot.press("escape")
        await wait_for(lambda: app.screen is main, pilot=pilot)
        assert not main._events._questions().queue

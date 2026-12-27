# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared async child cards in live and restored parent conversations."""

from __future__ import annotations

import json
from dataclasses import replace

import pytest

from chrys.app.tui.widgets.chat.agent_transcript_surface import TranscriptAssistantOp
from chrys.app.tui.widgets.chat.delegations import Delegation, SubAgentOpened
from chrys.app.tui.widgets.chat.messages import SystemMessage, UserMessage
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.app.tui.widgets.chat.renderers.sub_agent import SubAgentToolCall
from chrys.app.tui.widgets.chat.tool_call import ToolCardHeader, ToolGroup
from chrys.app.tui.widgets.chat.tool_renderers import create_tool_widget, register_dynamic_renderer
from chrys.foundation.events.types import InvocationDelegationsDrained, InvocationSettled, InvocationStarted
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.models.turns import sub_agent_reminder_id
from chrys.foundation.trajectory.metadata import ANALYTICS_ITEM_ID_KEY
from chrys.service.session.message_metadata import TOOL_RESULT_METADATA_KEY
from tests.support.tui_helpers import ChatPanelApp
from tests.support.waiting import wait_for

_PARENT = InvocationOrigin("turn", "session", "root", None)
_ONE = InvocationOrigin("sub_agent", "session", "123456aabbcc", _PARENT)
_TWO = InvocationOrigin("sub_agent", "session", "123456bbccdd", _PARENT)
_ARGS = {"action": "start", "prompt": "review", "profile": "Scan"}


def _receipt(origin: InvocationOrigin) -> dict:
    return {"sub_agent_async": True, "sub_agent_alias": "Scan", "sub_agent_invocation_id": origin.invocation_id}


def _start(call: str, origin: InvocationOrigin) -> InvocationStarted:
    return InvocationStarted(
        origin=origin, parent_call_id=call, tool_name="Scan", asynchronous=True, opening_prompt=f"approved {call}"
    )


def _finish(call: str, origin: InvocationOrigin) -> InvocationSettled:
    return InvocationSettled(
        origin=origin,
        parent_call_id=call,
        tool_name="Scan",
        status="completed",
        card_text=f"reviewed {call}",
        duration_ms=1100,
    )


@pytest.mark.parametrize("action", ["list", "cancel"])
async def test_controls_are_ordinary_tools_even_after_registering_sub_agent(action):
    async with ChatPanelApp().run_test() as pilot:
        cp = pilot.app.query_one(ChatPanel)
        register_dynamic_renderer("sub_agent", SubAgentToolCall)
        args = {"action": action}
        assert not isinstance(create_tool_widget("c", "sub_agent", "sub_agent", args=args), SubAgentToolCall)
        await cp.add_tool_start("c", "sub_agent", "sub_agent", args=args)
        group = cp._current_tool_group
        assert group._tool_records["c"].tool_kind != "sub_agent"
        await cp.add_tool_result("c", "sub_agent", "{}")
        assert group.all_complete and not cp.delegations


async def test_same_alias_reverse_admission_late_receipt_parent_retry_and_drain():
    async with ChatPanelApp().run_test() as pilot:
        cp = pilot.app.query_one(ChatPanel)
        await cp.add_user_message("review")
        for call in ("first", "second"):
            await cp.add_tool_start(call, "Scan", "sub_agent", args=_ARGS)
        group = cp._current_tool_group
        first = group.get_tool("first")
        second = group.get_tool("second")
        assert not cp.delegations
        cp.start_delegation(_start("second", _TWO))
        cp.start_delegation(_start("first", _ONE))
        one, two = cp.delegations[_ONE.invocation_id], cp.delegations[_TWO.invocation_id]
        assert first.delegation is one and second.delegation is two
        assert first._task_prompt == "approved first"
        assert one.short_id != two.short_id
        assert one.short_id in first._render_title()
        await cp.add_tool_result("first", "Scan", "receipt", metadata=_receipt(_ONE))
        assert first.status == "running"
        cp.settle_delegation(_finish("second", _TWO))
        await cp.add_tool_result("second", "Scan", "receipt", metadata=_receipt(_TWO))
        cp.settle_delegation(_finish("second", _TWO))
        assert second.result_text == "reviewed second"
        assert [op.text for op in two.journal.operations if isinstance(op, TranscriptAssistantOp)] == [
            "reviewed second"
        ]
        assert not group.all_complete
        await cp.prepare_retry()
        assert first.status == "running" and _ONE.invocation_id in cp._sub_agent_widgets
        await cp.add_sub_agent_tool_start("Scan", _ONE.invocation_id, "read_file", {"path": "test"}, "nested")
        assert one.journal.has_activity
        one.status = "paused"
        cp.update_delegation(one)
        assert not group.collapse_locked and group.collapsed
        assert first.query_one(ToolCardHeader)._actions_text().plain.strip() == "Resolve pause"
        assert group._title_row().head == f"Scan · {one.short_id} · Paused"
        cp.drain_delegations(
            InvocationDelegationsDrained(
                origin=_PARENT, settlements=(_finish("first", _ONE),), unsent_ids=(_TWO.invocation_id,)
            )
        )
        assert one.status == "completed" and two.report_unsent
        assert "Not included in reply" in second._render_title()
        assert group.all_complete and not cp._sub_agent_widgets
        cp.sub_agent_paused(_ONE.invocation_id, "", "", 0)
        assert first.status == "complete"
        assert first.result_text == "reviewed first"
        assert first.has_class("-complete")
        assert [op.text for op in one.journal.operations if isinstance(op, TranscriptAssistantOp)] == ["reviewed first"]


@pytest.mark.parametrize("cancelled", [False, True])
async def test_open_group_drops_the_last_delegation_activity_on_settlement(cancelled):
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_tool_start("first", "Scan", "sub_agent", args=_ARGS)
        panel.start_delegation(_start("first", _ONE))
        await panel.add_tool_result("first", "Scan", "receipt", metadata=_receipt(_ONE))
        group = panel._current_tool_group
        assert group is not None
        event = _finish("first", _ONE)
        if cancelled:
            run = panel.delegations[_ONE.invocation_id]
            run.status = "stopping"
            panel.update_delegation(run)
            event = replace(event, status="cancelled", cancel_source="user")
        active = group._title_row().head
        assert ("Stopping" if cancelled else "Running") in active
        panel.settle_delegation(event)
        assert group.all_complete
        assert group._title_row().head != active


async def test_missing_start_and_missing_settlement_do_not_complete_a_sibling():
    async with ChatPanelApp().run_test() as pilot:
        cp = pilot.app.query_one(ChatPanel)
        await cp.add_tool_start("a", "sub_agent", "sub_agent", args=_ARGS)
        await cp.add_tool_start("b", "sub_agent", "sub_agent", args=_ARGS)
        cp.settle_delegation(_finish("bad", _TWO))
        assert not cp.delegations
        cp.settle_delegation(_finish("b", _TWO))
        cp.start_delegation(_start("a", _ONE))
        cp.drain_delegations(InvocationDelegationsDrained(origin=_PARENT))
        assert cp.delegations[_ONE.invocation_id].status == "unknown"
        assert cp.delegations[_TWO.invocation_id].status == "completed"
        assert cp._current_tool_group.all_complete


async def test_replay_uses_the_audit_for_card_text_and_hides_model_report(monkeypatch):
    async def load(alias, run_id, status):
        assert (alias, run_id, status) == ("Scan", _ONE.invocation_id, "completed")
        return Delegation(run_id, alias, "", status="completed", card_text="card answer", duration_ms=42)

    def user(text, **extra):
        return {"role": "user", "contents": [{"type": "text", "text": text}], "additional_properties": extra}

    item_id = "a" * 32
    messages = [
        user("review"),
        {
            "role": "assistant",
            "contents": [
                {"type": "function_call", "name": "sub_agent", "arguments": json.dumps(_ARGS), "call_id": "inspect"}
            ],
        },
        {
            "role": "tool",
            "contents": [
                {
                    "type": "function_result",
                    "call_id": "inspect",
                    "result": "receipt",
                    "additional_properties": {
                        TOOL_RESULT_METADATA_KEY: {**_receipt(_ONE), "sub_agent_approved_prompt": "approved input"}
                    },
                }
            ],
        },
        user(
            "Report\n"
            + json.dumps(
                [{"profile": "Scan", "run_id": _ONE.invocation_id, "status": "completed", "text": "model-only"}]
            ),
            **{HistoryMarkerKind.SUB_AGENT_NOTICE_KEY: "report"},
        ),
        user(
            "Reminder",
            **{
                HistoryMarkerKind.SUB_AGENT_NOTICE_KEY: "reminder",
                ANALYTICS_ITEM_ID_KEY: item_id,
                "sub_agent_running": 2,
                "sub_agent_paused": 1,
            },
        ),
    ]
    async with ChatPanelApp().run_test() as pilot:
        cp = pilot.app.query_one(ChatPanel)
        cp._replay_renderer._delegation_loader = load
        await cp.replay_history(messages)
        await cp.wait_replay_complete()
        assert len(cp.query(UserMessage)) == 1
        assert len(cp.query(SystemMessage)) == 1
        run = cp.delegations[_ONE.invocation_id]
        assert run.card_text == "card answer"
        group = cp.query_one(ToolGroup)
        assert not list(cp.query(SubAgentToolCall))
        group.collapsed = False
        await wait_for(lambda: bool(cp.query(SubAgentToolCall)), pilot=pilot, description="expand replay card")
        tc = cp.query_one(SubAgentToolCall)
        assert tc.delegation is run and tc.result_text == "card answer"
        assert tc._task_prompt == "approved input"
        messages_sent = []
        monkeypatch.setattr(tc, "post_message", messages_sent.append)
        tc.open_tool_view()
        assert any(isinstance(msg, SubAgentOpened) and msg.run_id == run.run_id for msg in messages_sent)
        monkeypatch.undo()
        await cp.withdraw_answer((sub_agent_reminder_id(item_id),))
        assert not list(cp.query(SystemMessage))


async def test_fresh_turn_removes_only_retired_subagent_reminders():
    async with ChatPanelApp().run_test() as pilot:
        cp = pilot.app.query_one(ChatPanel)
        await cp.add_user_message("review")
        first, second = (sub_agent_reminder_id(v * 32) for v in ("1", "2"))
        for key in (first, second):
            await cp.add_system("still running", key=key)
        await cp.add_user_message("new task")
        await cp.apply_fresh_turn_cleanup(retired_previous_turn=False, removed_item_ids=(second,))
        assert [w.id for w in cp.query(SystemMessage)] == [first]

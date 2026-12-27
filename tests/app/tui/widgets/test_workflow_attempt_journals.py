# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Each attempt of a workflow agent node has its own live transcript: a retry resumes one or starts over."""

from __future__ import annotations

from chrys.app.tui.widgets.chat.agent_transcript_surface import (
    AgentTranscriptJournal,
    AgentTranscriptOp,
    TranscriptAssistantOp,
    TranscriptDelegationOp,
    TranscriptErrorOp,
    TranscriptNoticeOp,
    TranscriptResumedOp,
    TranscriptToolResultOp,
    TranscriptToolStartOp,
    TranscriptUserOp,
)
from chrys.app.tui.widgets.workflow.projector import WorkflowProjector
from chrys.foundation.events import types as events
from chrys.foundation.models.invocations import ContentStatus, InvocationOrigin
from chrys.foundation.models.turns import sub_agent_reminder_id


def _origin(attempt: int) -> InvocationOrigin:
    return InvocationOrigin("workflow_node", "", "review", None, attempt=attempt)


def _state(attempt: int, state: str, error: str = "") -> events.WorkflowNodeStateChanged:
    return events.WorkflowNodeStateChanged(
        run_id="run",
        node_id="review",
        activation_id="review@iter#1",
        attempt=attempt,
        state=state,
        invocation_id="review",
        error=error,
    )


def _first_attempt(projector: WorkflowProjector) -> None:
    projector.record(events.WorkflowRunStarted(run_id="run", manifest={"nodes": []}))
    projector.record(_state(1, "running"))
    projector.record_invocation(events.InvocationStarted(origin=_origin(1), opening_prompt="Review the change."))
    projector.record_invocation(events.InvocationToolCallStart(origin=_origin(1), call_id="a", tool_name="read"))
    projector.record_invocation(
        events.InvocationToolCallResult(origin=_origin(1), call_id="a", tool_name="read", result="text")
    )
    projector.record(_state(1, "retrying", error="no response within 30s"))


def _kinds(operations: tuple[AgentTranscriptOp, ...]) -> list[type]:
    return [type(operation) for operation in operations]


def test_a_resumed_attempt_carries_the_previous_transcript_on_and_drops_its_late_facts() -> None:
    projector = WorkflowProjector()
    _first_attempt(projector)
    projector.record(_state(2, "running"))
    projector.record_invocation(events.InvocationResumed(origin=_origin(2)))
    # The first attempt's pass drained after its failure was reported; its late fact stays out.
    projector.record_invocation(events.InvocationToolCallStart(origin=_origin(1), call_id="late", tool_name="read"))
    projector.record_invocation(events.InvocationMessage(origin=_origin(2), text="Done.", is_final=True))

    run = projector.current
    assert run is not None
    assert list(run.journals) == [("review", 2)]
    assert _kinds(run.journals["review", 2].operations) == [
        TranscriptUserOp,
        TranscriptToolStartOp,
        TranscriptToolResultOp,
        TranscriptErrorOp,
        TranscriptResumedOp,
        TranscriptAssistantOp,
    ]


def _delta(attempt: int, segment_id: str, text: str) -> events.InvocationContentDelta:
    return events.InvocationContentDelta(origin=_origin(attempt), channel="answer", segment_id=segment_id, text=text)


def _end(attempt: int, segment_id: str, status: ContentStatus = "completed") -> events.InvocationContentFinished:
    return events.InvocationContentFinished(
        origin=_origin(attempt), channel="answer", segment_id=segment_id, status=status
    )


def _answers(journal: AgentTranscriptJournal) -> list[str]:
    return [operation.text for operation in journal.operations if isinstance(operation, TranscriptAssistantOp)]


def test_a_resumed_attempt_leaves_out_the_answer_it_withdraws() -> None:
    projector = WorkflowProjector()
    projector.record(events.WorkflowRunStarted(run_id="run", manifest={"nodes": []}))
    projector.record(_state(1, "running"))
    projector.record_invocation(events.InvocationStarted(origin=_origin(1), opening_prompt="Review the change."))
    projector.record_invocation(events.InvocationToolCallStart(origin=_origin(1), call_id="a", tool_name="read"))
    projector.record_invocation(
        events.InvocationToolCallResult(origin=_origin(1), call_id="a", tool_name="read", result="text")
    )
    run = projector.current
    assert run is not None
    first = run.journals["review", 1]
    # An answer shows whole once its segment completed; the one a failure cut off never shows.
    for event in (_delta(1, "s1", "The change "), _delta(1, "s1", "looks")):
        projector.record_invocation(event)
    assert _answers(first) == []
    for event in (_end(1, "s1"), _delta(1, "s2", "Also"), _end(1, "s2", "failed")):
        projector.record_invocation(event)
    assert _answers(first) == ["The change looks"]
    projector.record(_state(1, "retrying", error="connection reset"))
    projector.record(_state(2, "running"))
    projector.record_invocation(events.InvocationResumed(origin=_origin(2)))
    projector.record_invocation(events.InvocationAnswerWithdrawn(origin=_origin(2), segment_ids=("s1",)))
    for event in (_delta(2, "s3", "The change "), _delta(2, "s3", "is fine."), _end(2, "s3")):
        projector.record_invocation(event)

    # The answer shown before the failure is asked for again too; the first attempt's details keep it.
    assert _answers(first) == ["The change looks"]
    operations = run.journals["review", 2].operations
    assert _kinds(operations) == [
        TranscriptUserOp,
        TranscriptToolStartOp,
        TranscriptToolResultOp,
        TranscriptErrorOp,
        TranscriptResumedOp,
        TranscriptAssistantOp,
    ]
    assert isinstance(operations[-1], TranscriptAssistantOp) and operations[-1].text == "The change is fine."


async def test_retry_withdraws_only_the_stale_subagent_reminder_from_live_and_reopened_views() -> None:
    from chrys.app.tui.widgets.chat.agent_transcript_surface import AgentTranscriptSurface
    from chrys.app.tui.widgets.chat.messages import SystemMessage
    from tests.support.tui_helpers import LocalizedWidgetApp
    from tests.support.waiting import wait_for

    projector = WorkflowProjector()
    projector.record(events.WorkflowRunStarted(run_id="run", manifest={"nodes": []}))
    projector.record(_state(1, "running"))
    projector.record_invocation(events.InvocationStarted(origin=_origin(1), opening_prompt="Review the change."))
    for item_id in ("earlier", "stale"):
        projector.record_invocation(events.InvocationDelegationReminder(origin=_origin(1), item_id=item_id, running=1))
    run = projector.current
    assert run is not None
    first = run.journals["review", 1]
    projector.record(_state(1, "retrying", error="connection reset"))
    projector.record(_state(2, "running"))
    projector.record_invocation(events.InvocationResumed(origin=_origin(2)))
    resumed = run.journals["review", 2]
    surface = AgentTranscriptSurface(resumed)
    earlier, stale = sub_agent_reminder_id("earlier"), sub_agent_reminder_id("stale")
    async with LocalizedWidgetApp(lambda: surface).run_test() as pilot:
        await wait_for(lambda: len(surface.query(SystemMessage)) == 2, pilot=pilot)
        projector.record_invocation(events.InvocationAnswerWithdrawn(origin=_origin(2), segment_ids=(stale,)))
        await wait_for(lambda: [msg.id for msg in surface.query(SystemMessage)] == [earlier], pilot=pilot)
    assert [op.segment_id for op in first.operations if isinstance(op, TranscriptNoticeOp)] == [earlier, stale]
    assert [op.segment_id for op in resumed.operations if isinstance(op, TranscriptNoticeOp)] == [earlier]


def test_an_attempt_that_starts_over_shows_only_the_prompt_and_its_own_facts() -> None:
    projector = WorkflowProjector()
    _first_attempt(projector)
    projector.record(_state(2, "running"))
    projector.record_invocation(events.InvocationToolCallStart(origin=_origin(2), call_id="b", tool_name="read"))
    projector.record_invocation(events.InvocationToolCallStart(origin=_origin(1), call_id="late", tool_name="read"))

    run = projector.current
    assert run is not None
    operations = run.journals["review", 2].operations
    assert _kinds(operations) == [TranscriptUserOp, TranscriptToolStartOp]
    first, tool = operations
    assert isinstance(first, TranscriptUserOp) and first.text == "Review the change."
    assert isinstance(tool, TranscriptToolStartOp) and tool.call_id == "b"


def test_an_attempt_that_fails_before_any_fact_shows_the_prompt_and_its_error() -> None:
    projector = WorkflowProjector()
    _first_attempt(projector)
    projector.record(_state(2, "running"))
    projector.record(_state(2, "failed", error="The ACP agent requires authentication."))

    run = projector.current
    assert run is not None
    operations = run.journals["review", 2].operations
    assert _kinds(operations) == [TranscriptUserOp, TranscriptErrorOp]
    assert isinstance(operations[1], TranscriptErrorOp)
    assert operations[1].reason == "The ACP agent requires authentication."


class _Subscriber:
    def __init__(self) -> None:
        self.received: list[AgentTranscriptOp] = []

    def enqueue(self, operation: AgentTranscriptOp) -> None:
        self.received.append(operation)


def test_a_continued_journal_sends_the_carried_transcript_to_its_live_subscribers() -> None:
    earlier = AgentTranscriptJournal()
    earlier.record(TranscriptUserOp("Review the change."))
    earlier.record(TranscriptErrorOp("failed"))
    journal = AgentTranscriptJournal()
    subscriber = _Subscriber()
    assert journal.subscribe(subscriber) == ()  # type: ignore[arg-type]  # a surface only enqueues

    journal.continue_from(earlier)
    journal.record(TranscriptResumedOp())
    journal.record(TranscriptAssistantOp("Done.", final=True))

    assert _kinds(tuple(subscriber.received)) == [
        TranscriptUserOp,
        TranscriptErrorOp,
        TranscriptResumedOp,
        TranscriptAssistantOp,
    ]
    assert journal.operations == tuple(subscriber.received)


def test_fast_child_finishing_before_the_tool_receipt_appears_completed_without_waiting_for_drain() -> None:
    projector = WorkflowProjector()
    projector.record(events.WorkflowRunStarted(run_id="run", manifest={"nodes": []}))
    projector.record(_state(1, "running"))
    assert projector.current is not None
    journal = projector.current.journals["review", 1]
    owner = _origin(1)
    settlement = events.InvocationSettled(
        origin=InvocationOrigin("sub_agent", "", "worker", owner),
        parent_call_id="call",
        tool_name="reviewer",
        status="completed",
        card_text="Accepted",
    )
    projector.record_invocation(settlement)
    assert not journal.operations
    projector.record_invocation(
        events.InvocationToolCallResult(
            origin=owner,
            call_id="call",
            tool_name="sub_agent",
            result='{"run_id":"worker"}',
            metadata={"sub_agent_async": True, "sub_agent_alias": "reviewer", "sub_agent_invocation_id": "worker"},
        )
    )
    (receipt,) = journal.operations
    assert isinstance(receipt, TranscriptDelegationOp)
    assert receipt.settlement == settlement


async def test_cancelled_node_reconciles_only_its_own_bound_receipt_in_existing_and_reopened_views() -> None:
    from dataclasses import replace

    from chrys.app.tui.widgets.chat.agent_transcript_surface import AgentTranscriptSurface
    from chrys.app.tui.widgets.chat.tool_call import ToolGroup
    from tests.support.tui_helpers import LocalizedWidgetApp
    from tests.support.waiting import wait_for

    projector = WorkflowProjector()
    projector.record(events.WorkflowRunStarted(run_id="run", manifest={"nodes": []}))
    projector.record(_state(1, "running"))
    assert projector.current is not None
    journal = projector.current.journals["review", 1]
    owner = _origin(1)
    child = InvocationOrigin("sub_agent", "", "worker", owner)
    projector.record_invocation(
        events.InvocationToolCallStart(
            origin=owner,
            call_id="call",
            tool_name="reviewer",
            tool_kind="sub_agent",
            args={"action": "start", "profile": "reviewer", "prompt": "Read"},
        )
    )
    projector.record_invocation(
        events.InvocationToolCallResult(
            origin=owner,
            call_id="call",
            tool_name="reviewer",
            result='{"run_id":"worker"}',
            metadata={"sub_agent_async": True, "sub_agent_alias": "reviewer", "sub_agent_invocation_id": "worker"},
        )
    )
    projector.record_invocation(events.InvocationMessage(origin=child, text="untrusted stream", is_final=True))
    projector.record(_state(1, "cancelled"))
    before = journal.operations
    assert len(before) == 3
    settlement = events.InvocationSettled(
        origin=child, parent_call_id="call", tool_name="reviewer", status="completed", card_text="Accepted"
    )
    for foreign in (
        replace(settlement, origin=replace(child, parent=_origin(2))),
        replace(settlement, origin=replace(child, session_id="other", parent=replace(owner, session_id="other"))),
        replace(settlement, origin=replace(child, invocation_id="another")),
        replace(settlement, parent_call_id="wrong"),
    ):
        projector.record_invocation(foreign)
    assert journal.operations == before

    surface = AgentTranscriptSurface(journal)
    async with LocalizedWidgetApp(lambda: surface).run_test() as pilot:
        await wait_for(lambda: "worker" in surface._tools.delegations, pilot=pilot)
        run = surface._tools.delegations["worker"]
        assert run.active and run.prompt == "Read"
        projector.record(_state(2, "running"))
        projector.record_invocation(events.InvocationStarted(origin=_origin(2), opening_prompt="Retry"))
        current = projector.current.journals["review", 2]
        projector.record_invocation(settlement)
        await wait_for(lambda: not run.active, pilot=pilot)
        assert run.status == "completed" and run.card_text == "Accepted"
        projector.record_invocation(
            events.InvocationDelegationsDrained(
                origin=owner, settlements=(replace(settlement, status="failed"),), unsent_ids=("worker",)
            )
        )
        await wait_for(lambda: run.report_unsent, pilot=pilot)
        assert run.status == "completed"
        assert surface.query_one(ToolGroup).all_complete
    assert current.operations == (TranscriptUserOp("Retry"),)
    assert len(journal.operations) == len(before)
    bound = journal.operations[1]
    assert isinstance(bound, TranscriptDelegationOp)
    assert bound.settlement is settlement and bound.unsent
    reopened = AgentTranscriptSurface(journal)
    async with LocalizedWidgetApp(lambda: reopened).run_test() as pilot:
        await wait_for(lambda: "worker" in reopened._tools.delegations, pilot=pilot)
        run = reopened._tools.delegations["worker"]
        assert run.status == "completed" and run.report_unsent
        assert reopened.query_one(ToolGroup).all_complete

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Recent workflow facts and transcript journals for the two most recent observed runs.

Recording never walks a manifest or touches a widget. Frontends coalesce only
visual projection; activation/attempt and process records retain their order.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field, replace
from datetime import datetime
from weakref import WeakValueDictionary

from chrys.app.tui.util.context_pressure import context_pressure_message
from chrys.app.tui.widgets.chat.agent_transcript_surface import (
    AgentTranscriptJournal,
    AgentTranscriptOp,
    AnswerSegments,
    TranscriptAnswerWithdrawnOp,
    TranscriptAssistantOp,
    TranscriptCompactionFinishedOp,
    TranscriptCompactionStartOp,
    TranscriptDelegationOp,
    TranscriptErrorOp,
    TranscriptInterruptedOp,
    TranscriptNoticeOp,
    TranscriptResumedOp,
    TranscriptRetryOp,
    TranscriptToolArgsOp,
    TranscriptToolProgressOp,
    TranscriptToolResultOp,
    TranscriptToolStartOp,
    TranscriptToolStatusOp,
    TranscriptUserOp,
    TranscriptWarningOp,
)
from chrys.app.tui.widgets.chat.delegations import delegation_reminder
from chrys.app.tui.widgets.workflow import text
from chrys.foundation.events import types as events
from chrys.foundation.events.workflow import WORKFLOW_RUN_EVENTS, WorkflowRunEvent
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.models.turns import sub_agent_reminder_id
from chrys.foundation.tool_result_metadata import canonical_tool_result_status
from chrys.service.workflows.transcript import NodeUsage

WORKFLOW_EVENTS = (events.WorkflowRunAccepted, events.WorkflowRunRejected, events.AskUserTimedOut, *WORKFLOW_RUN_EVENTS)
INVOCATION_EVENTS = (
    events.InvocationStarted,
    events.InvocationSettled,
    events.InvocationDelegationsDrained,
    events.InvocationDelegationReminder,
    events.InvocationMessage,
    events.InvocationContentDelta,
    events.InvocationContentFinished,
    events.InvocationToolCallStart,
    events.InvocationToolCallArgsUpdated,
    events.InvocationToolCallStatusUpdated,
    events.InvocationToolCallProgress,
    events.InvocationToolCallResult,
    events.InvocationProgress,
    events.InvocationCompactionStarted,
    events.InvocationCompactionProgress,
    events.InvocationCompactionFinished,
    events.InvocationCompactionCommitted,
    events.InvocationRetryAttempt,
    events.InvocationPaused,
    events.InvocationResumed,
    events.InvocationAnswerWithdrawn,
    events.InvocationCascadeAborted,
    events.InvocationAborted,
    events.InvocationContextPressure,
    events.InvocationContextUpdate,
)


RECENT_FACT_CAPACITY = 200


@dataclass
class NodeTiming:
    """Active time across attempts; manual retry waits do not advance the clock."""

    seconds: float = 0.0
    running_since: datetime | None = None

    def record(self, state: str, timestamp: datetime) -> None:
        if state == "running":
            if self.running_since is None:
                self.running_since = timestamp
        elif self.running_since is not None:
            self.seconds += max(0.0, (timestamp - self.running_since).total_seconds())
            self.running_since = None


@dataclass
class ObservedRun:
    started: events.WorkflowRunStarted
    facts: deque[WorkflowRunEvent] = field(default_factory=lambda: deque(maxlen=RECENT_FACT_CAPACITY))
    fact_count: int = 0
    nodes: dict[str, events.WorkflowNodeStateChanged] = field(default_factory=dict)
    attempts: dict[tuple[str, int], events.WorkflowNodeStateChanged] = field(default_factory=dict)
    iterations: dict[str, events.WorkflowLoopIteration] = field(default_factory=dict)
    journals: dict[tuple[str, int], AgentTranscriptJournal] = field(default_factory=dict)
    """One live transcript per agent invocation attempt: a retry resumes one or starts over, never mixes them."""
    retired: WeakValueDictionary[tuple[str, int], AgentTranscriptJournal] = field(default_factory=WeakValueDictionary)
    """Older attempts stay routable only while a view still owns their journal."""
    prompts: dict[str, str] = field(default_factory=dict)
    """Each invocation's opening prompt, which an attempt starting over shows again."""
    unseeded: set[tuple[str, int]] = field(default_factory=set)
    """Retry attempts whose first fact has yet to tell whether they resume the previous attempt."""
    questions: dict[str, events.WorkflowNodeAskUser] = field(default_factory=dict)
    question_history: dict[str, events.WorkflowNodeAskUser] = field(default_factory=dict)
    question_states: dict[str, str] = field(default_factory=dict)
    answers: dict[str, events.WorkflowNodeAnswered] = field(default_factory=dict)
    notices: dict[str, events.WorkflowRunNotice] = field(default_factory=dict)
    revisions: dict[str, int] = field(default_factory=dict)
    usage: dict[str, NodeUsage] = field(default_factory=dict)
    timings: dict[str, NodeTiming] = field(default_factory=dict)
    finished: events.WorkflowRunFinished | None = None

    @property
    def loop_iterations(self) -> dict[str, tuple[int, int]]:
        """Current iterations come from entry activations; verdicts arrive only after an iteration ends."""
        iterations = {}
        for node in self.started.manifest.get("nodes", []):
            if node["kind"] != "loop":
                continue
            loop_id, loop = node["id"], node["loop"]
            verdict = self.iterations.get(loop_id)
            current = verdict.iteration if verdict is not None else 0
            entry = self.nodes.get(loop["entry"])
            if entry is not None:
                current = max(current, entry.iteration)
            activation = self.nodes.get(loop_id)
            if activation is not None and activation.state not in {"pending", "skipped"}:
                current = max(current, 1)
            if current:
                iterations[loop_id] = current, loop["max_iterations"]
        return iterations

    @property
    def status(self) -> str:
        """One run-level status shared by the graph header and main-screen chrome."""
        if self.finished is not None:
            return self.finished.outcome
        if any(node.state == "awaiting_retry" for node in self.nodes.values()):
            return "awaiting_retry"
        return "running"


class WorkflowProjector:
    def __init__(self) -> None:
        self.current: ObservedRun | None = None
        self.previous: ObservedRun | None = None
        self._answers = AnswerSegments()

    def run(self, run_id: str) -> ObservedRun | None:
        for run in (self.current, self.previous):
            if run is not None and run.started.run_id == run_id:
                return run
        return None

    def record(self, event: WorkflowRunEvent | events.AskUserTimedOut) -> None:
        if isinstance(event, events.AskUserTimedOut):
            # One Python question can expire while its attempt continues.
            for run in (self.current, self.previous):
                if run is not None and run.questions.pop(event.request_id, None) is not None:
                    run.question_states[event.request_id] = "abandoned"
                    break
            return
        if isinstance(event, events.WorkflowRunStarted):
            self.previous, self.current = self.current, ObservedRun(event)
        run = self.run(event.run_id)
        if run is None:
            return
        run.facts.append(event)
        run.fact_count += 1
        if isinstance(event, events.WorkflowNodeStateChanged):
            previous = run.attempts.get((event.activation_id, event.attempt))
            if previous is not None and not event.invocation_id:
                event = replace(event, invocation_id=previous.invocation_id)
            run.nodes[event.node_id] = event
            run.attempts[event.activation_id, event.attempt] = event
            if event.state == "running" or event.activation_id in run.timings:
                run.timings.setdefault(event.activation_id, NodeTiming()).record(event.state, event.timestamp)
            if event.state != "running":
                for key, question in list(run.questions.items()):
                    if (question.activation_id, question.attempt) == (event.activation_id, event.attempt):
                        run.question_states[key] = "cancelled" if event.state == "cancelled" else "abandoned"
                        del run.questions[key]
            if event.invocation_id:
                run.usage.setdefault(event.invocation_id, NodeUsage())
                key = (event.invocation_id, event.attempt)
                journal = run.journals.get(key)
                if journal is None:
                    if any(invocation == event.invocation_id for invocation, _attempt in run.journals):
                        run.unseeded.add(key)
                    journal = run.journals[key] = AgentTranscriptJournal()
                if event.state == "cancelled":
                    _seed_attempt(run, key, None)
                    journal.record(TranscriptInterruptedOp(text.CANCELLED.bind()))
                elif event.state in {"failed", "retrying", "awaiting_retry"}:
                    _seed_attempt(run, key, None)
                    journal.record(TranscriptErrorOp(event.error or text.FAILED.bind()))
        elif isinstance(event, events.WorkflowLoopIteration):
            run.iterations[event.loop_id] = event
        elif isinstance(event, events.WorkflowRunFinished):
            run.finished = event
            for key in run.questions:
                run.question_states[key] = "cancelled" if event.outcome == "cancelled" else "abandoned"
            run.questions.clear()
            for timing in run.timings.values():
                timing.record(event.outcome, event.timestamp)
        elif isinstance(event, events.WorkflowNodeAskUser):
            run.questions[event.request_id] = event
            run.question_history[event.request_id] = event
            run.question_states[event.request_id] = "pending"
        elif isinstance(event, events.WorkflowNodeAnswered):
            run.questions.pop(event.request_id, None)
            run.answers[event.request_id] = event
            run.question_states[event.request_id] = "answered"
        elif isinstance(event, events.WorkflowRunNotice):
            run.notices[event.code] = event
        if isinstance(event, (events.WorkflowNodeStateChanged, events.WorkflowNodeOutput)):
            run.revisions[event.node_id] = run.revisions.get(event.node_id, 0) + 1

    def record_invocation(self, event: events.InvocationEvent) -> None:
        owner = event.origin.parent if isinstance(event, events.InvocationSettled) else event.origin
        if owner is None or owner.kind != "workflow_node" or owner.session_id != event.origin.session_id:
            return
        invocation_id = owner.invocation_id
        key = (invocation_id, owner.attempt)
        for run in (self.current, self.previous):
            if run is None or owner.session_id != (run.started.session_id or ""):
                continue
            journal = run.journals.get(key)
            if isinstance(event, (events.InvocationSettled, events.InvocationDelegationsDrained)):
                target = journal or run.retired.get(key)
                if target is not None:
                    target.reconcile_delegations(event)
                    return
                continue
            if journal is not None:
                if isinstance(event, events.InvocationCompactionProgress):
                    journal.update_compaction(event.compaction_id, event.sample)
                    return
                if isinstance(event, events.InvocationStarted) and event.opening_prompt:
                    run.prompts.setdefault(invocation_id, event.opening_prompt)
                if isinstance(event, events.InvocationProgress):
                    run.usage[invocation_id] = NodeUsage(
                        event.tool_call_count, event.total_usage_tokens, event.usage_unreported_attempts
                    )
                _seed_attempt(run, key, event)
                if (operation := journal_operation(event, self._answers)) is not None:
                    journal.record(operation)
                return


def _seed_attempt(run: ObservedRun, key: tuple[str, int], first: events.InvocationEvent | None) -> None:
    """Open a retry attempt's transcript from its first fact.

    An attempt that resumes announces it first and carries on the previous attempt's transcript; any other
    attempt starts over, from the prompt, in a new session or a fresh history.
    """
    if key not in run.unseeded:
        return
    run.unseeded.discard(key)
    journal = run.journals[key]
    invocation_id, attempt = key
    earlier = [number for invocation, number in run.journals if invocation == invocation_id and number < attempt]
    if isinstance(first, events.InvocationResumed):
        if earlier:
            journal.continue_from(run.journals[invocation_id, max(earlier)])
    elif not isinstance(first, events.InvocationStarted) and (prompt := run.prompts.get(invocation_id)):
        journal.record(TranscriptUserOp(prompt))
    # Earlier attempts display their archives, and their late facts are dropped with them.
    for number in earlier:
        run.retired[invocation_id, number] = run.journals.pop((invocation_id, number))


def journal_operation(event: events.InvocationEvent, answers: AnswerSegments) -> AgentTranscriptOp | None:
    """What one fact adds to its transcript; streamed text adds each answer segment it completes."""
    if isinstance(event, (events.InvocationContentDelta, events.InvocationContentFinished)):
        return answers.take(event)
    return transcript_operation(event)


def transcript_operation(event: events.InvocationEvent) -> AgentTranscriptOp | None:
    if isinstance(event, events.InvocationStarted) and event.opening_prompt:
        return TranscriptUserOp(event.opening_prompt)
    if isinstance(event, events.InvocationMessage):
        return TranscriptAssistantOp(event.text, final=True) if event.is_final else None
    if isinstance(event, events.InvocationToolCallStart):
        return TranscriptToolStartOp(
            event.call_id,
            event.tool_name,
            event.tool_kind,
            event.args,
            event.provider_hosted,
            event.hosted_family,
            event.provider,
            event.provider_item_type,
            event.provider_status,
            event.provider_call_id,
        )
    if isinstance(event, events.InvocationToolCallArgsUpdated):
        return TranscriptToolArgsOp(event.call_id, event.args)
    if isinstance(event, events.InvocationToolCallStatusUpdated):
        return TranscriptToolStatusOp(event.call_id, event.status, event.provider_status, event.metadata)
    if isinstance(event, events.InvocationToolCallProgress):
        return TranscriptToolProgressOp(
            event.call_id, event.lines, event.image_contents, event.snapshot_metadata, event.provider_status
        )
    if isinstance(event, events.InvocationDelegationReminder):
        return TranscriptNoticeOp(
            delegation_reminder(event.running, event.paused), segment_id=sub_agent_reminder_id(event.item_id)
        )
    if isinstance(event, events.InvocationToolCallResult):
        if event.metadata.get("sub_agent_async") is True:
            run_id = event.metadata.get("sub_agent_invocation_id")
            if not isinstance(run_id, str) or not run_id:
                return None
            return TranscriptDelegationOp(
                events.InvocationStarted(
                    origin=InvocationOrigin("sub_agent", event.origin.session_id, run_id, event.origin),
                    tool_name=event.metadata.get("sub_agent_alias", event.tool_name),
                    parent_call_id=event.call_id,
                    opening_prompt=event.metadata.get("sub_agent_approved_prompt", ""),
                    sub_agent_log_file=event.metadata.get("sub_agent_log_file", ""),
                    asynchronous=True,
                )
            )
        canonical_status = canonical_tool_result_status(event.provider_status, event.metadata)
        return TranscriptToolResultOp(
            event.call_id,
            event.tool_name,
            event.result,
            event.duration_ms,
            event.image_contents,
            event.artifacts,
            event.metadata.get("approval"),
            event.metadata,
            event.provider_status,
            canonical_status,
        )
    if isinstance(event, events.InvocationCompactionStarted):
        return TranscriptCompactionStartOp(event.compaction_id)
    if isinstance(event, events.InvocationCompactionFinished):
        return TranscriptCompactionFinishedOp(
            event.compaction_id, event.outcome, event.duration_ms, event.format_violation, event.failure_reason
        )
    if isinstance(event, events.InvocationRetryAttempt):
        if event.scope == "compaction":
            return TranscriptRetryOp(
                event.detail or event.message,
                event.attempt,
                event.max_attempts,
                event.delay_seconds,
                compaction=True,
            )
        return TranscriptRetryOp(
            event.message if event.display_message is None else event.display_message,
            event.attempt,
            event.max_attempts,
            event.delay_seconds,
            hint=None if event.display_message is None else event.display_hint,
        )
    if isinstance(event, events.InvocationPaused):
        return TranscriptErrorOp(event.last_error or text.AWAITING_RETRY.bind())
    if isinstance(event, events.InvocationResumed):
        return TranscriptResumedOp()
    if isinstance(event, events.InvocationAnswerWithdrawn):
        return TranscriptAnswerWithdrawnOp(event.segment_ids)
    if isinstance(event, (events.InvocationAborted, events.InvocationCascadeAborted)):
        return TranscriptInterruptedOp(text.CANCELLED.bind())
    if isinstance(event, events.InvocationContextUpdate) and event.display:
        return TranscriptNoticeOp(f"{event.extension_id} · {event.display}")
    if isinstance(event, events.InvocationContextPressure):
        return TranscriptWarningOp(context_pressure_message(event.reason, source=event.source))
    return None

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Inputs shared by the frontend projection contract tests."""

from __future__ import annotations

from chrys.foundation.events.types import (
    InvocationAborted,
    InvocationCascadeAborted,
    InvocationContentDelta,
    InvocationContentFinished,
    InvocationContextPressure,
    InvocationEvent,
    InvocationMessage,
    InvocationPaused,
    InvocationResumed,
    InvocationRetryAttempt,
    InvocationToolCallArgsUpdated,
    InvocationToolCallStart,
)
from chrys.foundation.models.invocations import InvocationOrigin

PHASES = (
    "answer",
    "reasoning",
    "segment_end",
    "final",
    "wire",
    "run",
    "compaction",
    "connection",
    "paused",
    "resumed",
    "aborted",
    "cascade",
    "tool",
    "pressure",
    "args",
)
PROSE_PHASES = frozenset(PHASES[:4])
"""Model output: streamed answer and reasoning text, a segment's end, and the final completion snapshot."""
ORIGINS = (
    InvocationOrigin("turn", "s1", "main", None),
    InvocationOrigin("sub_agent", "s1", "child", InvocationOrigin("turn", "s1", "main", None)),
    InvocationOrigin("workflow_node", "s1", "node", None),
    InvocationOrigin("sub_agent", "s1", "node-child", InvocationOrigin("workflow_node", "s1", "node", None)),
)
ORIGIN_IDS = ("turn", "chat_child", "workflow_node", "workflow_child")
"""Parametrize ids for ``ORIGINS``: two of them share the ``sub_agent`` kind."""


def has_chat_card(origin: InvocationOrigin) -> bool:
    """A chat turn's subagent has a nested card in every frontend; a workflow node's children have none."""
    return origin.kind == "sub_agent" and origin.root.kind != "workflow_node"


def projection_event(origin: InvocationOrigin, phase: str) -> InvocationEvent:
    """Produce a fact without changing the wire-facing text or control fields."""
    private = origin.kind == "sub_agent"
    if phase in ("answer", "reasoning"):
        return InvocationContentDelta(
            origin=origin,
            session_id=origin.session_id,
            segment_id="segment",
            channel=phase,
            text=f"private child {phase}" if private else f"main {phase}",
        )
    if phase == "segment_end":
        return InvocationContentFinished(
            origin=origin, session_id=origin.session_id, segment_id="segment", channel="answer"
        )
    if phase == "final":
        return InvocationMessage(
            origin=origin,
            session_id=origin.session_id,
            text="private child prose" if private else "main text",
            is_final=True,
        )
    if phase in ("wire", "run", "compaction", "connection"):
        return InvocationRetryAttempt(origin=origin, scope=phase, message="retry", attempt=1, max_attempts=3)
    if phase == "paused":
        return InvocationPaused(origin=origin, reason="framework_exc", last_error="failure")
    if phase == "resumed":
        return InvocationResumed(origin=origin)
    if phase == "aborted":
        return InvocationAborted(origin=origin, last_error="failure")
    if phase == "cascade":
        return InvocationCascadeAborted(origin=origin)
    if phase == "tool":
        return InvocationToolCallStart(origin=origin, call_id="tool", tool_name="read_file")
    if phase == "pressure":
        return InvocationContextPressure(
            origin=origin, reason="round_limit", source="sub_agent" if origin.kind == "sub_agent" else "main"
        )
    if phase == "args":
        return InvocationToolCallArgsUpdated(
            origin=origin, tool_name="read_file", call_id="tool", args={"file_path": "edited"}
        )
    raise AssertionError(phase)

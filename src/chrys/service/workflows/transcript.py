# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Per-attempt agent archives, using the same state and replay contract as sub-agents."""

from __future__ import annotations

import errno
import logging
from collections.abc import Mapping
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

from chrys.service.session.sub_agent_logs import MAX_SUB_AGENT_AUDIT_BYTES
from chrys.service.session.sub_agent_transcript import PersistedSubAgentTranscript, project_agent_transcript
from chrys.service.workflows.store import (
    NODE_RECORD_SESSION,
    NODE_RECORD_USAGE,
    node_record_limit,
    node_value_path,
    read_json_object,
)

logger = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class NodeUsage:
    """Cumulative agent usage, independent of the much larger transcript."""

    tool_calls: int = 0
    usage_tokens: int = 0
    unreported_attempts: int = 0


def parse_node_usage_payload(payload: Mapping[str, Any]) -> NodeUsage:
    """Validate and parse a persisted ``NODE_RECORD_USAGE`` mapping strictly."""
    return NodeUsage(
        tool_calls=_strict_counter(payload, "tool_call_count"),
        usage_tokens=_strict_counter(payload, "total_usage_tokens"),
        unreported_attempts=_strict_counter(payload, "usage_unreported_attempts"),
    )


def read_node_usage(run_dir: Path, activation_id: str, attempt: int) -> NodeUsage | None:
    """Read the small graph summary without deserializing the agent history."""
    path = node_value_path(run_dir, activation_id, attempt, NODE_RECORD_USAGE)
    try:
        payload = read_json_object(path, node_record_limit(NODE_RECORD_USAGE))
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ENOTDIR):
            return None
        raise
    return parse_node_usage_payload(payload)


@dataclass(frozen=True, slots=True)
class NodeTranscript:
    """Replay messages and presentation counters from one immutable attempt boundary."""

    replay: PersistedSubAgentTranscript
    status: str
    error: str
    usage: NodeUsage
    context_tokens: int
    context_mode: str = "isolated"
    turn_index: int | None = None
    inherited_from_activation: str = ""


def read_node_transcript(run_dir: Path, activation_id: str, attempt: int) -> NodeTranscript | None:
    """Load only the selected attempt, with the audit reader's ownership and size bounds."""
    path = node_value_path(run_dir, activation_id, attempt, NODE_RECORD_SESSION)
    try:
        envelope = read_json_object(path, MAX_SUB_AGENT_AUDIT_BYTES)
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ENOTDIR):
            return None
        raise
    meta = envelope.get("meta")
    if (
        not isinstance(meta, dict)
        or meta.get("record_type") != "workflow_node_session"
        or meta.get("activation_id") != activation_id
        or type(meta.get("attempt")) is not int
        or meta.get("attempt") != attempt
    ):
        raise ValueError("Workflow node session identity does not match its attempt")
    # A running snapshot has no live owner when loaded from history. Replay
    # its available prefix, settling any unfinished ACP tools as interrupted.
    if meta.get("status") == "running":
        meta = {**meta, "status": "orphaned"}
        envelope = {**envelope, "meta": meta}
    replay = project_agent_transcript(envelope)
    if replay is None:
        raise ValueError("Invalid workflow agent transcript")
    if meta.get("runner") == "acp":
        # ACP updates contain agent/tool output only. Preserve the exact prompt
        # sent for this attempt, including its archived instructions suffix.
        prompt = envelope["acp_state"].get("prompt")
        if not isinstance(prompt, str):
            raise ValueError("Invalid workflow agent transcript")
        if prompt:
            replay = replace(
                replay,
                messages=[{"role": "user", "contents": [{"type": "text", "text": prompt}]}, *replay.messages],
            )
    raw_turn_index = meta.get("turn_index")
    turn_index = raw_turn_index if type(raw_turn_index) is int and raw_turn_index >= 0 else None
    raw_context_mode = meta.get("context_mode")
    context_mode = raw_context_mode if isinstance(raw_context_mode, str) and raw_context_mode else "isolated"
    raw_inherited = meta.get("inherited_from_activation")
    inherited_from_activation = raw_inherited if isinstance(raw_inherited, str) else ""
    meta_usage = NodeUsage(
        _counter(meta, "tool_call_count"),
        _counter(meta, "total_usage_tokens"),
        _counter(meta, "usage_unreported_attempts"),
    )
    try:
        summary_usage = read_node_usage(run_dir, activation_id, attempt)
    except OSError, ValueError:
        logger.warning(
            "Workflow node usage summary for %s attempt %s is unreadable; falling back to session metadata",
            activation_id,
            attempt,
            exc_info=True,
        )
        summary_usage = None
    if summary_usage is not None and _usage_lags(summary_usage, meta_usage):
        logger.warning(
            "Workflow node usage summary for %s attempt %s lags session metadata (%s < %s); falling back to session metadata",
            activation_id,
            attempt,
            summary_usage,
            meta_usage,
        )
        summary_usage = None
    usage = summary_usage if summary_usage is not None else meta_usage
    return NodeTranscript(
        replay=replay,
        status=str(meta.get("status", "")),
        error=str(meta.get("last_error", "")),
        usage=usage,
        context_tokens=_counter(meta, "total_tokens"),
        context_mode=context_mode,
        turn_index=turn_index,
        inherited_from_activation=inherited_from_activation,
    )


def _strict_counter(payload: Mapping[str, Any], key: str) -> int:
    raw = payload.get(key)
    if type(raw) is not int or raw < 0:
        raise ValueError(f"Workflow node usage record has invalid {key!r}")
    return raw


def _usage_lags(summary: NodeUsage, baseline: NodeUsage) -> bool:
    return (
        summary.tool_calls < baseline.tool_calls
        or summary.usage_tokens < baseline.usage_tokens
        or summary.unreported_attempts < baseline.unreported_attempts
    )


def _counter(meta: dict[str, Any], key: str) -> int:
    value = meta.get(key)
    return value if type(value) is int and value >= 0 else 0

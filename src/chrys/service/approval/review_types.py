# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared approval input, results, prompt formatting, and per-request metering."""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol, TypedDict, runtime_checkable

from chrys.foundation.models.approval_evidence import ApprovalEvidence
from chrys.foundation.text.model_json import model_json
from chrys.kernel import ChatResponse, Message


class SessionTmpReview(TypedDict):
    """Only the host can identify a verified, session-owned file."""

    root: str
    target: str
    operation: str
    sensitive: bool


@dataclass(frozen=True, slots=True, kw_only=True)
class ApprovalJudgeInput:
    """Judge-only fields separate from presentation metadata."""

    tool_name: str
    tool_kind: str
    args: dict[str, Any]
    user_message: str
    user_messages: list[str]
    workspace_roots: list[str]
    session_tmp: SessionTmpReview | None = None


@dataclass(frozen=True, slots=True, kw_only=True)
class ApprovalReviewRequest:
    """Typed internal review request pairing action fields with immutable runtime evidence."""

    judge_input: ApprovalJudgeInput
    evidence: ApprovalEvidence
    request_id: str = ""
    log_dir: Path | None = None


@runtime_checkable
class EvidenceApprovalJudge(Protocol):
    """Typed internal consumer contract for judges that accept immutable runtime evidence."""

    async def evaluate_request(self, request: ApprovalReviewRequest) -> JudgeVerdict: ...


@dataclass
class JudgeVerdict:
    """Result of an LLM approval judge evaluation."""

    approved: bool
    reason: str
    audit: Mapping[str, Any] | None = field(default=None, compare=False, repr=False)
    triggered: tuple[str, ...] = ()
    failure_reason: str | None = None


class FormalEvaluationCancelled(asyncio.CancelledError):
    """Cancellation carrying audit evidence, never an approvable result."""

    def __init__(self, verdict: JudgeVerdict) -> None:
        super().__init__("Formal evaluation cancelled")
        self.verdict = verdict


def current_time_fields() -> dict[str, str]:
    """Return the local and UTC forms of the same instant."""
    now_utc = datetime.now(UTC)
    return {
        "Current time (local)": now_utc.astimezone().isoformat(timespec="seconds"),
        "Current time (UTC)": now_utc.isoformat(timespec="seconds"),
    }


def normalize_user_messages(user_message: str, user_messages: list[str] | None) -> list[str]:
    """Keep nonblank current-turn messages and the latest prompt."""
    messages = [message.strip() for message in (user_messages or []) if message.strip()]
    latest = user_message.strip() or (messages[-1] if messages else "")
    if latest and (not messages or messages[-1] != latest):
        messages.append(latest)
    return messages


def build_user_prompt(request: ApprovalJudgeInput) -> str:
    """Frame the proposed action as data and preserve its exact argument values."""
    review = {
        "current_time": current_time_fields(),
        "workspace_directories": request.workspace_roots,
        **({"session_tmp": request.session_tmp} if request.session_tmp else {}),
        "current_turn_user_prompts": request.user_messages,
        "latest_user_prompt": request.user_message,
        "proposed_action": {
            "tool_name": request.tool_name,
            "tool_kind": request.tool_kind,
            "arguments": request.args,
        },
    }
    payload = model_json(review, default=str, indent=2).replace("<", "\\u003c").replace(">", "\\u003e")
    return f"<review_data>\n{payload}\n</review_data>"


@dataclass(slots=True)
class CallMeter:
    """Track calls and actual usage within a single review deadline."""

    deadline: float
    usage: dict[str, int] = field(default_factory=dict)
    started: bool = False

    async def get_final_response(
        self,
        call: Callable[..., Awaitable[ChatResponse]],
        client: Any,
        messages: list[Message],
        stream: bool,
        options: dict[str, Any] | None,
    ) -> ChatResponse:
        """Account for late responses without accepting expired decisions."""
        task = asyncio.current_task()
        if task is not None and task.cancelling():
            raise asyncio.CancelledError
        if time.monotonic() >= self.deadline:
            raise TimeoutError
        self.started = True
        # For streams, this timeout bounds stalls and resets on progress. The enclosing
        # timeout_at in FormalEvaluator enforces the absolute review deadline.
        response = await call(
            client, messages, stream=stream, options=options, timeout=self.deadline - time.monotonic()
        )
        for key, value in (response.usage_details or {}).items():
            if type(value) is int:
                self.usage[key] = self.usage.get(key, 0) + value
        if task is not None and task.cancelling():
            raise asyncio.CancelledError
        if time.monotonic() >= self.deadline:
            raise TimeoutError
        return response

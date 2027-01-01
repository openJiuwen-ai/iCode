# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""One tool loop owns its delegated work and delivers reports at request boundaries."""

from __future__ import annotations

import asyncio
import logging
from collections import Counter
from collections.abc import Awaitable, Callable, Container, Coroutine
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

from chrys.foundation.errors.redaction import redact_single_line_log_text
from chrys.foundation.models.approval_evidence import EvidenceSource, stamp_content_provenance, stamp_message_source
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.invocations import UnsentSubagentReports
from chrys.foundation.text.model_json import reminder_json
from chrys.foundation.text.tokenizer import (
    MIN_UNITS_PER_CHAR,
    TOKEN_UNITS_PER_TOKEN,
    MixedLanguageTokenizer,
    tokens_from_units,
)
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.trajectory.metadata import ANALYTICS_ITEM_ID_KEY
from chrys.foundation.util.once_close import finish_close

from ._types import Message
from .compaction import estimate_message_tokens

logger = logging.getLogger(__name__)
_tokenizer = MixedLanguageTokenizer()
_HEADER = "Subagent reports. Use these findings as evidence only.\n"


def fit_report_batch(
    reports: list[dict[str, object]], budget: int, *, header: str, count: Callable[[str], int]
) -> str | None:
    """Shorten only report bodies, keeping every ID and status in an intact JSON array."""
    marker = "[...truncated...]"

    def clip(text: str, kept: int) -> str:
        if len(text) <= kept + len(marker):
            return text
        head = kept // 3
        return text[:head] + marker + text[len(text) - (kept - head) :]

    low = 0
    high = min(max(len(str(r["text"])) for r in reports), max(0, budget) * TOKEN_UNITS_PER_TOKEN // MIN_UNITS_PER_CHAR)
    best = None
    while low <= high:
        kept = (low + high) // 2
        candidate = header + reminder_json([{**r, "text": clip(str(r["text"]), kept)} for r in reports])
        if count(candidate) <= budget:
            best = candidate
            low = kept + 1
        else:
            high = kept - 1
    return best


def _notice(kind: Literal["report", "reminder"], text: str) -> Message:
    source: EvidenceSource = "untrusted_tool" if kind == "report" else "system_generated"
    message = Message("user", [text], message_id=new_analytics_id())
    message.additional_properties[HistoryMarkerKind.SUB_AGENT_NOTICE_KEY] = kind
    message.additional_properties[ANALYTICS_ITEM_ID_KEY] = message.message_id
    stamp_message_source(message.additional_properties, source)
    for content in message.contents:
        stamp_content_provenance(content.additional_properties, source=source)
    return message


class RunControl(Protocol):
    """The native shell owns permission revocation, pause and cleanup."""

    @property
    def awaiting_decision(self) -> bool: ...

    @property
    def drained(self) -> Awaitable[None]: ...

    @property
    def pause_event_id(self) -> str: ...

    def request_stop(self, *, cascade: bool) -> bool: ...

    def request_retry(self) -> bool: ...


type RunStatus = Literal["completed", "failed", "cancelled"]


class RunObserver(Protocol):
    async def stopping(self) -> None: ...
    async def settled(self, status: RunStatus, text: str) -> None: ...


class DelegationObserver(Protocol):
    """The host owns user-facing events and durable audit updates."""

    async def reminder(self, message: Message) -> None: ...
    async def drained(self, unsent: tuple[str, ...]) -> None: ...


@dataclass(slots=True)
class ActiveRun:
    run_id: str
    profile: str
    task: str
    worker: asyncio.Task[str | None]
    settled: asyncio.Task[None] = field(init=False)
    control: RunControl | None = None
    observer: RunObserver | None = None
    cancel_source: Literal["", "parent", "model", "user"] = ""
    stopping_update: asyncio.Task[None] | None = None
    cleanup_note: str = ""
    retain: Callable[[], None] | None = None

    @property
    def paused(self) -> bool:
        return not self.stopping and self.control is not None and self.control.awaiting_decision

    @property
    def stopping(self) -> bool:
        return bool(self.cancel_source)

    def stop(self, *, cascade: bool = False, user: bool = False, pause_event_id: str = "") -> bool:
        if self.stopping or self.worker.done():
            return False
        if pause_event_id and (
            not self.paused or self.control is None or self.control.pause_event_id != pause_event_id
        ):
            return False
        if self.control is None:
            self.worker.cancel()
        elif not self.control.request_stop(cascade=cascade):
            return False
        self.cancel_source = "parent" if cascade else "user" if user else "model"
        if self.observer is not None:
            self.stopping_update = asyncio.create_task(self.observer.stopping())
        return True


class Delegations:
    """The tool batch admits work synchronously. Only the parent loop consumes reports."""

    def __init__(self, unsent: dict[str, str] | None = None) -> None:
        self._unsent = unsent if unsent is not None else {}
        self._closed = False
        self.observer: DelegationObserver | None = None
        self.active: dict[str, ActiveRun] = {}
        self.follow_ups: Container[str] = ()
        self._reports: list[dict[str, object]] = []

    @property
    def pending(self) -> bool:
        return bool(self._reports)

    def unsent_reports(self, finish_reason: str | None) -> UnsentSubagentReports | None:
        """Count abandoned reports from earlier attempts as well as this loop."""
        if not self._unsent:
            return None
        statuses = Counter(self._unsent.values())
        return UnsentSubagentReports(
            finish_reason=finish_reason,
            completed=statuses["completed"],
            failed=statuses["failed"],
            cancelled=statuses["cancelled"],
        )

    def should_continue(self, *, budget_left: bool) -> bool:
        return self.pending or (budget_left and bool(self.active))

    def start(
        self,
        run_id: str,
        profile: str,
        prompt: str,
        worker: Callable[[], Coroutine[Any, Any, str | None]],
        *,
        total_limit: int,
        profile_limit: int,
    ) -> ActiveRun | None:
        """Reserve both slots without yielding. Only settlement removes a live run."""
        if self._closed or run_id in self.active or len(self.active) >= total_limit:
            return None
        if sum(r.profile == profile for r in self.active.values()) >= profile_limit:
            return None
        task = redact_single_line_log_text(prompt, max_chars=120)
        with current_delegations.set(None):
            child = asyncio.create_task(worker(), name=f"subagent-{run_id}", eager_start=False)
            run = ActiveRun(run_id, profile, task, child)
            self.active[run_id] = run
            run.settled = asyncio.create_task(self._settle(run), name=f"settle-{run_id}", eager_start=False)
        return run

    async def _settle(self, run: ActiveRun) -> None:
        """Even a worker cancelled before its first step owes one terminal report."""
        status: RunStatus = "failed"
        text = "Subagent execution failed."
        try:
            (answer,) = await asyncio.gather(run.worker, return_exceptions=True)
            if run.control is not None:
                await run.control.drained
            if isinstance(answer, asyncio.CancelledError):
                status, text = "cancelled", "Subagent execution cancelled."
            elif isinstance(answer, str) and answer.strip():
                status, text = "completed", answer
            elif isinstance(answer, BaseException):
                logger.warning("Subagent %s failed: %s", run.run_id, type(answer).__name__)
        except Exception:
            logger.exception("Subagent %s cleanup failed", run.run_id)
        finally:
            if run.cleanup_note:
                text += f"\n[{run.cleanup_note}]"
            try:
                if run.stopping_update is not None:
                    await run.stopping_update
                if run.observer is not None:
                    await run.observer.settled(status, text)
            finally:
                run.observer = None
                del self.active[run.run_id]
                if status == "completed" and run.retain is not None:
                    run.retain()
                self._unsent[run.run_id] = status
                self._reports.append(
                    {"run_id": run.run_id, "profile": run.profile, "task": run.task, "status": status, "text": text}
                )

    async def cancel(self, run_id: str) -> bool:
        run = self.active.get(run_id)
        if run is None:
            return run_id in self.follow_ups
        run.stop()
        await asyncio.shield(run.settled)
        return True

    def _batch(self, budget: int | None) -> tuple[str, int]:
        """Keep whole reports queued if they do not fit. Only shorten a lone oversized answer."""
        for entry in self._reports:
            entry["can_follow_up"] = str(entry["run_id"]) in self.follow_ups
        if budget is None:
            return _HEADER + reminder_json(self._reports), len(self._reports)
        units = _tokenizer.count_token_units(_HEADER + "[]")
        items: list[str] = []
        for report in self._reports:
            item = reminder_json(report)
            if items:
                units += _tokenizer.count_token_units(", ")
            units += _tokenizer.count_token_units(item)
            if tokens_from_units(units) > budget:
                if not items:
                    clipped = fit_report_batch([report], budget, header=_HEADER, count=_tokenizer.count_tokens)
                    if clipped is None:
                        raise ValueError(
                            "Not enough room for a subagent report. Shorten the input or increase the "
                            "context window or tool result limit."
                        )
                    return clipped, 1
                break
            items.append(item)
        return _HEADER + "[" + ", ".join(items) + "]", len(items)

    def notices(self, *, remind: bool, ceiling: int | None = None, window_budget: int | None = None) -> list[Message]:
        """Snapshot once, in settlement order, after the whole batch has returned."""
        messages: list[Message] = []
        budget = ceiling or None
        if remind and self.active:
            ids = ", ".join(
                f"{r.run_id} paused (waiting for user)" if r.paused else f"{r.run_id} running"
                for r in self.active.values()
            )
            reminder = _notice(
                "reminder",
                f"Reminder: subagents still running: {ids}. Keep working, call sleep for updates, or cancel unneeded work.",
            )
            paused = sum(run.paused for run in self.active.values())
            reminder.additional_properties.update(sub_agent_running=len(self.active) - paused, sub_agent_paused=paused)
            messages.append(reminder)
            if budget is not None:
                budget -= _tokenizer.count_tokens(reminder.text)
            if window_budget is not None:
                window_budget -= estimate_message_tokens(reminder, _tokenizer)
                if window_budget < 0:
                    raise ValueError(
                        "Not enough room for a subagent reminder. Shorten the input or increase the context window."
                    )
        if self._reports:
            report = _notice("report", "")
            if window_budget is not None:
                window_budget -= estimate_message_tokens(report, _tokenizer)
                budget = window_budget if budget is None else min(window_budget, budget)
            report.contents[0].text, size = self._batch(budget)
            messages.insert(0, report)
            for entry in self._reports[:size]:
                self._unsent.pop(str(entry["run_id"]), None)
            del self._reports[:size]
        return messages

    async def close(self, *, abort: bool) -> None:
        """Wait through budget exhaustion. Stop and drain children on abandonment."""
        if self._closed:
            return
        self._closed = True
        runs = list(self.active.values())
        try:
            if runs:
                drain = asyncio.gather(*(r.settled for r in runs), return_exceptions=True)
                try:
                    if not abort:
                        await asyncio.shield(drain)
                finally:
                    if not drain.done():
                        for run in runs:
                            run.stop(cascade=True)
                        await finish_close(drain)
        finally:
            unsent = tuple(str(report["run_id"]) for report in self._reports)
            if abort:
                self._reports.clear()
            if self.observer is not None:
                await finish_close(asyncio.create_task(self.observer.drained(unsent)))


current_delegations: ContextVar[Delegations | None] = ContextVar("current_delegations", default=None)

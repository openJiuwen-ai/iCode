# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A chat delegation has one identity and transcript across the card, list and detail."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass, field
from time import monotonic
from typing import TYPE_CHECKING

from rich.text import Text
from textual.message import Message

from chrys.app.tui.binding_display import localized_binding
from chrys.app.tui.util.formatting import elide_end
from chrys.foundation.errors.redaction import redact_single_line_log_text
from chrys.foundation.i18n import MessageRef, msg
from chrys.foundation.i18n.formatting import sanitize_legacy_scalar
from chrys.foundation.util.sub_agent_context import SubAgentProgressTotals
from chrys.service.session.sub_agent_transcript import delegation_replay

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.app.tui.widgets.chat.agent_transcript_surface import AgentTranscriptJournal
    from chrys.foundation.models.invocations import InvocationOrigin

_RUNNING = msg("tui.delegation.running", fallback="Running")
_PAUSED = msg("tui.delegation.paused", fallback="Paused")
_PENDING = msg("tui.delegation.pending", fallback="Awaiting approval")
_STOPPING = msg("tui.delegation.stopping", fallback="Stopping")
_COMPLETED = msg("tui.delegation.completed", fallback="Completed")
_FAILED = msg("tui.delegation.failed", fallback="Failed")
_STOPPED = msg("tui.delegation.stopped", fallback="Stopped")
_INTERRUPTED = msg("tui.delegation.interrupted", fallback="Interrupted")
_UNKNOWN = msg("tui.delegation.unknown", fallback="Status unavailable")
_UNSENT = msg("tui.delegation.unsent", fallback="{status} · Not included in reply")

_LABELS = {
    "running": _RUNNING,
    "paused": _PAUSED,
    "pending": _PENDING,
    "stopping": _STOPPING,
    "completed": _COMPLETED,
    "failed": _FAILED,
    "cancelled": _STOPPED,
    "unknown": _UNKNOWN,
}


def delegation_label(status: str, cancel_source: str, *, report_unsent: bool) -> MessageRef:
    """Show the same delivery status on local and remote delegation cards."""
    label = _INTERRUPTED if status == "cancelled" and cancel_source == "parent" else _LABELS.get(status, _UNKNOWN)
    return _UNSENT.bind(status=label.bind()) if report_unsent else label.bind()


def _new_journal() -> AgentTranscriptJournal:
    from chrys.app.tui.widgets.chat.agent_transcript_surface import AgentTranscriptJournal

    return AgentTranscriptJournal()


@dataclass(slots=True)
class Delegation:
    run_id: str
    alias: str
    prompt: str
    parent: InvocationOrigin | None = None
    parent_call_id: str = ""
    follow_up_of: str = ""
    session_id: str = ""
    log_file: str = ""
    status: str = "running"
    cancel_source: str = ""
    card_text: str = ""
    pause_event_id: str = ""
    pause_display: MessageRef | None = None
    pause_hint: MessageRef | None = None
    short_id: str = ""
    report_unsent: bool = False
    awaiting_approval: bool = False
    duration_ms: int = 0
    progress: SubAgentProgressTotals = field(default_factory=SubAgentProgressTotals)
    started: float = field(default_factory=monotonic)
    ended: float = 0
    journal: AgentTranscriptJournal = field(default_factory=_new_journal)

    _summary: str = field(default="", init=False, repr=False)

    @property
    def summary(self) -> str:
        """Redact once, when the accepted task first becomes visible."""
        if self.prompt and not self._summary:
            self._summary = elide_end(redact_single_line_log_text(self.prompt), 120)
        return self._summary

    def __post_init__(self) -> None:
        self.short_id = self.short_id or self.run_id[:6]

    @property
    def active(self) -> bool:
        return self.status in {"running", "paused", "stopping"}

    @property
    def state(self) -> str:
        return "pending" if self.status == "running" and self.awaiting_approval else self.status

    @property
    def label(self) -> MessageRef:
        return delegation_label(self.state, self.cancel_source, report_unsent=self.report_unsent)


async def load_delegation(
    directory: Path | None, alias: str, run_id: str, report_status: str, *, session_id: str = ""
) -> Delegation:
    """Resolve the same owned audit in chat history and archived workflow attempts."""
    item = await asyncio.to_thread(delegation_replay, directory, alias, run_id, report_status)
    return Delegation(
        run_id,
        alias,
        "",
        session_id=session_id,
        parent_call_id=item.parent_call_id,
        status=item.status,
        card_text=item.card_text,
        cancel_source=item.cancel_source,
        report_unsent=item.report_unsent,
        duration_ms=item.duration_ms,
        ended=item.ended,
        log_file=item.log_file,
        progress=item.progress,
    )


class SubAgentOpened(Message):
    def __init__(self, run_id: str, *, from_sidebar: bool = False) -> None:
        self.from_sidebar = from_sidebar
        super().__init__()
        self.run_id = run_id


class DelegationsChanged(Message):
    """Refresh the views of the current chat, preserving the active selection."""


_ACTIVE = msg(
    "tui.delegation.active",
    fallback="Reminder sent · {count} subagent was running",
    plural_fallback="Reminder sent · {count} subagents were running",
)
_WAITING = msg(
    "tui.delegation.waiting",
    fallback="Reminder sent · {count} subagent was paused",
    plural_fallback="Reminder sent · {count} subagents were paused",
)
_BOTH = msg("tui.delegation.both", fallback="Reminder sent · {running} running · {paused} paused")


def delegation_reminder(running: int, paused: int) -> MessageRef:
    if not running:
        return _WAITING.bind(count=paused)
    return _BOTH.bind(running=running, paused=paused) if paused else _ACTIVE.bind(count=running)


_VIEW = msg("tui.delegation.view", fallback="View subagent")
VIEW_SUB_AGENT_BINDING = localized_binding("ctrl+o", "view_sub_agent", _VIEW, show=False)


@dataclass(frozen=True, slots=True)
class SubAgentLink:
    """A transcript shortcut in the dialog's existing caller attribution."""

    run: Delegation
    label: str
    activate: Callable[[], None]

    def subtitle(self, caller: str = "") -> Text:
        name = sanitize_legacy_scalar(caller or self.run.alias)
        text = Text(f"{name} · {self.run.short_id}  ")
        return text.append(self.label, style="underline").on(click="screen.view_sub_agent")

    @classmethod
    def label_ref(cls) -> MessageRef:
        return _VIEW.bind()

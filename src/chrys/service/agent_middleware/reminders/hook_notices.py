# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Hook notice identities from queuing through observation and withdrawal."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from chrys.foundation.models.history_markers import HistoryMarkerKind, read_pending_hook_notices
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.kernel.context_marks import input_marks

from .records import ReminderItem, find_user_message, history_newest_first, recorded_reminders
from .skills import SkillReferenceReminder

if TYPE_CHECKING:
    from collections.abc import Iterable, Mapping, Sequence

    from chrys.kernel import Message


def queued_events(reminders: Sequence[str | SkillReferenceReminder]) -> list[ReminderItem]:
    # Coalesce identical output before retries can render the same queue again.
    items = []
    for reminder in dict.fromkeys(reminders):
        if isinstance(reminder, SkillReferenceReminder):
            if reminder.text:
                items.append(ReminderItem("event", reminder.text))
        elif reminder:
            items.append(ReminderItem("event", reminder, notice_id=new_analytics_id()))
    return items


def recorded_hook_notices(messages: Iterable[Message], *, include_pending: bool = False) -> tuple[str, ...]:
    """Read carrier IDs even when compaction has hidden them. Tail edits also undo pending observations."""
    ids: list[str] = []
    for message in messages:
        if message.role == "user":
            props = message.additional_properties
            ids.extend(item.notice_id for item in recorded_reminders(props) if item.notice_id)
            if include_pending:
                ids.extend(read_pending_hook_notices(props))
    return tuple(ids)


def observe_hook_notices(messages: Sequence[Message]) -> None:
    """Remember candidate IDs before an observer can be interrupted, without recording a delivery."""
    # Only the last user message receives new Hooks. Earlier carriers replay their records.
    carrier, _ = find_user_message(messages)
    if carrier is None:
        return
    ids = [mark.value for mark in input_marks((carrier,)) if mark.kind == "hook"]
    if not ids:
        return
    props = carrier.additional_properties
    pending = read_pending_hook_notices(props)
    known = set(recorded_hook_notices((carrier,))).union(pending)
    if new := [key for key in ids if key not in known]:
        props[HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY] = [*pending, *new]


def has_pending_hook_notices(state: Mapping[str, Any]) -> bool:
    return any(
        HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY in m.additional_properties for m in history_newest_first(state)
    )


def discard_pending_hook_notices(state: Mapping[str, Any]) -> tuple[str, ...] | None:
    """Retire observations whose in-memory queue was abandoned or did not survive restore.

    Return None for unmodified history. A durable record on any carrier,
    including an excluded or folded one, still owns the same notice.
    """
    pending: list[str] = []
    for message in history_newest_first(state):
        props = message.additional_properties
        if message.role == "user" and (ids := read_pending_hook_notices(props)):
            pending.extend(ids)
            props.pop(HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY)
    if not pending:
        return None
    recorded = set(recorded_hook_notices(history_newest_first(state)))
    return tuple(key for key in dict.fromkeys(pending) if key not in recorded)

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Hook notice identities from queuing through observation and withdrawal."""

from __future__ import annotations

from copy import copy
from dataclasses import dataclass
from itertools import islice
from typing import TYPE_CHECKING, Any

from chrys.foundation.models.history_markers import HistoryMarkerKind, read_pending_hook_notices
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.kernel.context_marks import input_marks

from .records import ReminderItem, find_user_message, history_newest_first, recorded_reminders
from .skills import SkillReferenceReminder

if TYPE_CHECKING:
    from collections.abc import Iterable, Mapping, MutableMapping, Sequence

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


@dataclass(slots=True)
class HookCleanup:
    """Pending properties to clear and the notices that lose their last carrier."""

    pending: dict[int, MutableMapping[str, Any]]
    removed: tuple[str, ...]

    def preview(self, message: Message) -> Message | None:
        """Show a changed carrier for checkpoint hashing without touching live history."""
        if id(message.additional_properties) not in self.pending:
            return None
        cleaned = copy(message)
        cleaned.additional_properties = dict(message.additional_properties)
        del cleaned.additional_properties[HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY]
        return cleaned

    def apply(self) -> None:
        for props in self.pending.values():
            del props[HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY]


def plan_hook_cleanup(state: Mapping[str, Any], tail: Sequence[Message] = (), *, abandon_pending: bool) -> HookCleanup:
    """Withdraw tail-only IDs first, then abandoned observations newest first.

    The tail is the entire original suffix, including structural markers.
    A retry keeps its queue, so surviving pending IDs still protect a notice.
    On a fresh turn or restore, only a recorded body can protect it.
    """

    def survivors() -> Iterable[Message]:
        # Skip the original tail. Structural turn markers carry no reminders.
        return islice(history_newest_first(state), len(tail), None)

    dropped = recorded_hook_notices(tail, include_pending=True)
    pending = {}
    abandoned: dict[str, None] = {}
    if abandon_pending:
        for message in survivors():
            props = message.additional_properties
            if HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY not in props:
                continue
            if message.role == "user" and (ids := read_pending_hook_notices(props)):
                # Multiple views of the same input can share its properties.
                pending[id(props)] = props
                abandoned.update(dict.fromkeys(ids))
    if not dropped and not pending:
        return HookCleanup({}, ())

    recorded = set(recorded_hook_notices(survivors(), include_pending=not abandon_pending))
    tail_only = (key for key in dict.fromkeys(dropped) if key not in abandoned)
    removed = tuple(key for key in (*tail_only, *abandoned) if key not in recorded)
    return HookCleanup(pending, removed)

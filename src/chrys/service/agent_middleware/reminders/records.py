# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Reminder records shared by request delivery, replay and history edits."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any, Literal, cast, get_args

from chrys.foundation.models.history_markers import HistoryMarkerKind, read_pending_hook_notices
from chrys.foundation.models.turns import sub_agent_notice
from chrys.foundation.trajectory.ids import is_valid_analytics_id
from chrys.kernel.context_marks import InputMark

from .mcp import McpSource
from .memory import MemorySource, retired_notice
from .skills import SkillsSource

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable, Sequence

    from chrys.kernel import Message

ReminderKind = Literal["turn", "event", "switch", "catalog", "memory", "retired_memory"]
_REMINDER_KINDS: frozenset[str] = frozenset(get_args(ReminderKind))


@dataclass(frozen=True, slots=True)
class ReminderItem:
    """One reminder text and the rule that decides whether it is sent again.

    ``turn``: turn-start snapshot, sent once per turn as a group.  ``event``:
    sent once per turn per text.  ``switch``: the profile-switch notice, sent
    while the turn's latest switch notice differs.  ``catalog``: standing
    context, sent while the latest version of the catalog *name* in view
    differs.  A retired memory retains its place in the catalog sequence
    for replacement and withdrawal, but its body stays off the wire.
    Records written before the runtime environment, todo list and
    archive pointer became catalogs hold them as ``turn`` items.
    """

    kind: ReminderKind
    text: str
    name: str | None = None
    """Which catalog a ``catalog`` item is a version of; None for other kinds."""

    notice_id: str | None = None
    legacy_event: bool = False

    def origin(self) -> InputMark | None:
        if self.kind == "catalog":
            if self.name == SkillsSource.name and SkillsSource.has_directory(self.text):
                return InputMark("catalog", SkillsSource.name)
            if self.name == McpSource.name and self.text != McpSource.withdrawn:
                return InputMark("catalog", McpSource.name)
        if self.legacy_event:
            return InputMark("legacy_reminders")
        return InputMark("hook", self.notice_id) if self.notice_id else None

    def for_replay(self) -> ReminderItem:
        return replace(self, text=retired_notice(self.text)) if self.kind == "retired_memory" else self

    def to_record(self) -> dict[str, str]:
        record = {"kind": self.kind, "text": self.text}
        if self.name is not None:
            record["name"] = self.name
        if self.notice_id:
            record["notice_id"] = self.notice_id
        elif self.kind == "event" and not self.legacy_event:
            record["source"] = "host"
        return record


def recorded_reminders(properties: Mapping[str, Any]) -> list[ReminderItem]:
    """Return the reminders recorded on a user message, skipping malformed entries."""
    raw = properties.get(HistoryMarkerKind.SYSTEM_REMINDERS_KEY)
    if not isinstance(raw, list):
        return []
    items: list[ReminderItem] = []
    for entry in raw:
        if not isinstance(entry, Mapping):
            continue
        kind = entry.get("kind")
        text = entry.get("text")
        name = entry.get("name")
        # Type checks first: a persisted list or object ``kind`` is unhashable.
        if isinstance(kind, str) and kind in _REMINDER_KINDS and isinstance(text, str) and text:
            resolved_name = (
                MemorySource.name
                if kind in ("memory", "retired_memory")
                else (name if isinstance(name, str) and name else None)
            )
            if kind == "event" and entry.get("source") != "host":
                # Older events mix host and Hook output. Never invent a notice ID.
                raw_id = entry.get("notice_id")
                notice_id = raw_id if is_valid_analytics_id(raw_id) else None
                items.append(ReminderItem("event", text, resolved_name, notice_id, legacy_event=notice_id is None))
            else:
                items.append(ReminderItem(cast("ReminderKind", kind), text, resolved_name))
    return items


def append_reminders(properties: dict[str, Any], items: Sequence[ReminderItem]) -> None:
    """Record *items* on a message, always as a new list.

    Retry rollback restores a props dict from a one-level copy that shares
    its list values, so the stored list itself is never mutated.
    """
    key = HistoryMarkerKind.SYSTEM_REMINDERS_KEY
    previous = properties.get(key)
    records = list(previous) if isinstance(previous, list) else []
    records.extend(item.to_record() for item in items)
    properties[key] = records
    if pending := read_pending_hook_notices(properties):
        delivered = {item.notice_id for item in items}
        remaining = [key for key in pending if key not in delivered]
        if remaining:
            properties[HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY] = remaining
        else:
            properties.pop(HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY)


def record_prepared_reminders(properties: dict[str, Any], items: Sequence[ReminderItem]) -> Callable[[], None] | None:
    """Defer the switch until the first response, keeping its place in wire order.

    A rejected prompt can be retried by another agent. Its unconfirmed tool
    list must not become part of the prompt's replayable history.
    """
    index = next((i for i, item in enumerate(items) if item.kind == "switch"), None)
    if index is None:
        append_reminders(properties, items)
        return None

    key = HistoryMarkerKind.SYSTEM_REMINDERS_KEY
    previous = properties.get(key)
    position = (len(previous) if isinstance(previous, list) else 0) + index
    append_reminders(properties, [*items[:index], *items[index + 1 :]])

    def confirm() -> None:
        records = list(properties[key])
        records.insert(position, items[index].to_record())
        properties[key] = records

    return confirm


def find_user_message(messages: Sequence[Message]) -> tuple[Message | None, int]:
    """Return the last user ``Message`` and its index, or ``(None, -1)``."""
    for i in range(len(messages) - 1, -1, -1):
        if messages[i].role == "user" and not sub_agent_notice(messages[i]):
            return messages[i], i
    return None, -1


def history_newest_first(state: Mapping[str, Any]) -> Iterable[Message]:
    """Live turns follow the folded blocks, even when a later fold removes the last live reminder."""
    yield from reversed(state.get("messages") or ())
    for block in reversed(state.get("compressed_msgs") or ()):
        yield from reversed(block.messages)

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Small inline checkpoints share the history transaction, including forks and rollbacks."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import logging
from itertools import islice
from typing import TYPE_CHECKING, Any

from chrys.foundation.trajectory.ids import is_valid_analytics_id
from chrys.kernel.context_plan import Ledger

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable, Sequence

    from chrys.kernel import Message
    from chrys.service.agent_middleware.reminders.hook_notices import HookCleanup
    from chrys.service.extension_events import ExtensionEvents
    from chrys.service.extension_runtime import BoundRuntime, ExtensionScope

logger = logging.getLogger(__name__)
STATE_KEY = "extension_checkpoint"
MAX_BYTES = 1024 * 1024
_RECENT_IDS = 1024


def _ids(record: dict[str, Any], field: str) -> list[str]:
    values = record.get(field)
    return [key for key in values if isinstance(key, str)] if isinstance(values, list) else []


class EventHistory:
    """Input and answer identities shared by live observers and offline history edits."""

    def __init__(self) -> None:
        self._inputs: dict[str, None] = {}
        self._pending_inputs: dict[str, None] = {}
        self._answers: dict[str, str] = {}
        self._removed_notices: list[str] = []
        self._withdrawn_inputs: list[str] = []
        self._withdrawn_answers: list[str] = []

    @classmethod
    def load(cls, record: dict[str, Any]) -> EventHistory:
        history = cls()
        history._inputs = dict.fromkeys(_ids(record, "inputs")[-_RECENT_IDS:])
        history._pending_inputs = dict.fromkeys(_ids(record, "pending_inputs"))
        answers = record.get("answers")
        if isinstance(answers, dict):
            history._answers = {k: v for k, v in answers.items() if isinstance(k, str) and isinstance(v, str)}
        history._removed_notices = [key for key in _ids(record, "removed_notices") if is_valid_analytics_id(key)]
        history._withdrawn_inputs = _ids(record, "withdrawn_inputs")
        history._withdrawn_answers = _ids(record, "withdrawn_answers")
        if history._withdrawn_answers:
            history.invalidate_answers(history._withdrawn_answers)
        return history

    def snapshot(self) -> dict[str, Any]:
        return {
            "inputs": list(self._inputs),
            "pending_inputs": list(self._pending_inputs),
            "answers": self._answers.copy(),
            "removed_notices": self._removed_notices.copy(),
            "withdrawn_inputs": self._withdrawn_inputs.copy(),
            "withdrawn_answers": self._withdrawn_answers.copy(),
        }

    def retain(self, key: str | None) -> None:
        if key and key not in self._inputs:
            self._pending_inputs[key] = None

    def take_pending(self) -> dict[str, None]:
        pending, self._pending_inputs = self._pending_inputs, {}
        return pending

    def reset(self) -> None:
        # Keep undelivered inputs from a first failed admission with no event version.
        self._inputs.clear()
        self._answers.clear()
        self._removed_notices.clear()
        self._withdrawn_inputs.clear()
        self._withdrawn_answers.clear()

    def accept(self, key: str) -> bool:
        self._pending_inputs.pop(key, None)
        if key in self._inputs:
            return False
        self._inputs[key] = None
        if len(self._inputs) > _RECENT_IDS:
            del self._inputs[next(iter(self._inputs))]
        return True

    def drain_notices(self) -> tuple[str, ...]:
        removed, self._removed_notices = self._removed_notices, []
        return tuple(dict.fromkeys(removed))

    def record_answer(self, segment: str, event: str) -> None:
        self._answers[segment] = event
        if len(self._answers) > _RECENT_IDS:
            del self._answers[next(iter(self._answers))]

    def withdraw(
        self, segments: tuple[str, ...] = (), *, inputs: tuple[str, ...] = (), notices: tuple[str, ...] = ()
    ) -> None:
        self._removed_notices.extend(notices)
        for key in inputs:
            self._pending_inputs.pop(key, None)
            if key in self._inputs:
                del self._inputs[key]
                self._withdrawn_inputs.append(key)
        # Multiple displayed segments can refer to the same observed reply.
        if segments:
            dropped = dict.fromkeys(self._answers[key] for key in segments if key in self._answers)
            self._withdrawn_answers.extend(dropped)
            self.invalidate_answers(dropped)

    def reconcile_answer(self, reply: str, retained: Iterable[str]) -> bool:
        """Queue a withdrawal only when history kept no segment of this reply."""
        if any(self._answers.get(key) == reply for key in retained):
            return False
        self.invalidate_answers((reply,))
        self._withdrawn_answers.append(reply)
        return True

    def invalidate_answers(self, ids: Iterable[str]) -> None:
        dropped = set(ids)
        if dropped and self._answers:
            self._answers = {key: event for key, event in self._answers.items() if event not in dropped}

    def drain_withdrawals(self) -> tuple[str, ...]:
        if not self._withdrawn_inputs and not self._withdrawn_answers:
            return ()
        ids = tuple(dict.fromkeys(self._withdrawn_inputs + self._withdrawn_answers))
        self._withdrawn_inputs.clear()
        self._withdrawn_answers.clear()
        return ids


def _hash_payload(payload: str, *updates: Callable[[bytes], object]) -> None:
    """Share encoded bytes between digests without retaining them across messages."""
    data = payload.encode("utf-8", "surrogatepass")
    for update in updates:
        update(data)
        update(b"\n")


def _digest(state: dict[str, Any]) -> str:
    from chrys.service.state.serializers import serialized_message_payload

    digest = hashlib.sha256()
    for message in state.get("messages", ()):
        _hash_payload(serialized_message_payload(message), digest.update)
    return digest.hexdigest()


def pending_resets(record: dict[str, Any]) -> list[str]:
    return _ids(record, "pending_resets")


def checkpoint(state: dict[str, Any], instances: dict[BoundRuntime, Any], events: ExtensionEvents | None) -> None:
    """Synchronous at a quiescent boundary. Never carry an old snapshot over a failed capture."""
    state.pop(STATE_KEY, None)
    blobs: dict[str, str] = {}
    if events and events.invalid_context:
        Ledger.withdraw(state, events.invalid_context.keys())
    for bound, instance in instances.items():
        if bound.is_session or (events and bound.extension_id in events.pending_resets):
            continue
        try:
            snapshot = getattr(instance, "snapshot", None)
            if snapshot is None:
                continue
            data = snapshot()
            if not isinstance(data, bytes) or len(data) > MAX_BYTES:
                raise ValueError("snapshot() must return at most 1 MiB of bytes")
            blobs[bound.state_key] = base64.b64encode(data).decode("ascii")
        # A synchronous snapshot can read a cancelled Future, but cannot be
        # interrupted by the host at an await point.
        except Exception, SystemExit, asyncio.CancelledError:
            logger.warning("Cannot snapshot extension %s", bound.extension_id, exc_info=True)
    if not blobs and events is None:
        return
    state[STATE_KEY] = {
        "format": 1,
        "history": _digest(state),
        "instances": blobs,
        "version": events.version if events else None,
        **({"managed_observers": events.managed_observers} if events and events.managed_observers else {}),
        **({"pending_resets": sorted(events.pending_resets)} if events and events.pending_resets else {}),
        **(events.history if events else EventHistory()).snapshot(),
    }


def _record(state: dict[str, Any]) -> dict[str, Any]:
    record = state.get(STATE_KEY)
    return record if isinstance(record, dict) and record.get("format") == 1 else {}


def restore(state: dict[str, Any]) -> dict[str, Any]:
    record = _record(state)
    return record if record and record.get("history") == _digest(state) else {}


def restore_for_activation(state: dict[str, Any], *, edit: HistoryEdit | None = None) -> dict[str, Any]:
    """Reconcile a fresh runtime with the checkpoint before opening observers."""
    from chrys.service.agent_middleware.reminders.hook_notices import plan_hook_cleanup

    hooks = plan_hook_cleanup(state, abandon_pending=True)
    if not hooks.pending:
        return restore(state)

    record = state.get(STATE_KEY)
    updated = prepare_history_edit(state, hooks=hooks)
    hooks.apply()
    # Admission can still fail. Only its own edit may follow this verified
    # replacement. Saved snapshots can share the old record and must keep it.
    if updated and edit is not None and edit._state is state and edit._record is record:
        edit._record = updated
    return updated


def _rebase(
    record: dict[str, Any],
    digest: str,
    *,
    opening_id: str | None = None,
    removed_inputs: tuple[str, ...] = (),
    removed_notices: tuple[str, ...] = (),
    withdrawn_segments: tuple[str, ...] = (),
) -> dict[str, Any]:
    updated = {**record, "history": digest}
    if opening_id or removed_inputs or removed_notices or withdrawn_segments:
        history = EventHistory.load(record)
        history.retain(opening_id)
        history.withdraw(withdrawn_segments, inputs=removed_inputs, notices=removed_notices)
        updated.update(history.snapshot())
    return updated


def prepare_history_edit(
    state: dict[str, Any],
    *,
    hooks: HookCleanup,
    tail_start: int | None = None,
    retained: Sequence[Message] = (),
    removed_inputs: tuple[str, ...] = (),
) -> dict[str, Any]:
    """Rebind the checkpoint just before clearing pending Hooks and optionally replacing the tail."""
    from chrys.service.state.serializers import serialized_message_payload

    record = _record(state)
    if not record:
        state.pop(STATE_KEY, None)
        return {}
    # Split at the first changed carrier. After that, feed both digests
    # the same bytes for every unchanged message, even after an early edit.
    messages = iter(state.get("messages", ()))
    original = hashlib.sha256()
    edited = None
    for message in islice(messages, tail_start):
        if hooks.pending and (cleaned := hooks.preview(message)) is not None:
            if edited is None:
                edited = original.copy()
            _hash_payload(serialized_message_payload(cleaned), edited.update)
        elif edited is not None:
            _hash_payload(serialized_message_payload(message), original.update, edited.update)
            continue
        _hash_payload(serialized_message_payload(message), original.update)

    if edited is None:
        edited = original.copy()
    for message in messages:
        _hash_payload(serialized_message_payload(message), original.update)
    if record.get("history") != original.hexdigest():
        state.pop(STATE_KEY, None)
        return {}
    for message in retained:
        _hash_payload(serialized_message_payload(message), edited.update)
    updated = _rebase(record, edited.hexdigest(), removed_inputs=removed_inputs, removed_notices=hooks.removed)
    state[STATE_KEY] = updated
    return updated


class HistoryEdit:
    """Reconcile a host edit with the live observers or their verified checkpoint."""

    def __init__(
        self, state: dict[str, Any], *, opening_id: str | None = None, scope: ExtensionScope | None = None
    ) -> None:
        self._opening_id = opening_id
        self._state = state
        self._scope = scope
        live = scope is not None and scope.active
        self._record = None if live else restore(state) or None
        if not live and self._record is None:
            # Removing a mismatched tail must never revive a stale checkpoint.
            state.pop(STATE_KEY, None)
        self.withdrawn_segments: tuple[str, ...] = ()

    def commit(self, state: dict[str, Any]) -> None:
        if state is not self._state:
            return
        # Activation can finish during admission. Live observers already handled withdrawals.
        if self._scope is not None and self._scope.active:
            if (events := self._scope.events) is not None:
                events.history.retain(self._opening_id)
            return
        if state.get(STATE_KEY) is not self._record or (self._record is None and not self._opening_id):
            return
        # Admission may fail before the first activation. Bind the retained input to
        # its intended observers without carrying pending events across a grant change.
        record = self._record or {"format": 1}
        if self._opening_id and self._scope is not None:
            observers = self._scope.managed_observers
            if record.get("managed_observers", {}) != observers:
                record = {"format": 1, "instances": record.get("instances", {}), "managed_observers": observers}
        state[STATE_KEY] = _rebase(
            record,
            _digest(state),
            opening_id=self._opening_id,
            withdrawn_segments=self.withdrawn_segments,
        )


def snapshot_for(record: dict[str, Any], extension_id: str) -> bytes | None:
    blobs = record.get("instances")
    encoded = blobs.get(extension_id) if isinstance(blobs, dict) else None
    if isinstance(encoded, str) and len(encoded) <= 4 * ((MAX_BYTES + 2) // 3):
        try:
            data = base64.b64decode(encoded, validate=True)
            if len(data) <= MAX_BYTES:
                return data
        except ValueError:
            logger.warning("Invalid snapshot for extension %s", extension_id)
    return None

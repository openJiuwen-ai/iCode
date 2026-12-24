# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Session ownership, retries and receipts for host-driven context delivery."""

from __future__ import annotations

import logging
from collections.abc import Callable, Iterable, Mapping, Sequence, Set
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any, Protocol

from chrys.foundation.models.approval_evidence import ServicePrefixState
from chrys.foundation.platform.files import surrogate_safe_text
from chrys.foundation.trajectory.metadata import read_operation_id, stamp_operation_id

from ._content import Content
from ._types import Message
from .compaction import _IMAGE_FALLBACK_TOKENS, estimate_message_image_tokens
from .context_marks import InputMark
from .context_plan import STATE_KEY as STATE_KEY
from .context_plan import ContextPlan, Key, Ledger, Placement, Projection, RemotePrefix, Target

if TYPE_CHECKING:
    from .client import EffectiveConversationHandle, PreparedRequestObserver
    from .sessions import AgentSession, HistoryProvider

logger = logging.getLogger(__name__)
ATTEMPT_KEY = "_context_attempt"
_HISTORY_SOURCE = "chrys_history"


@dataclass(frozen=True, slots=True)
class ContextPrefix(ServicePrefixState):
    """Costs and unanswered calls travel with the exact prefix restored by rollback."""

    image_tokens: int
    pending_calls: tuple[tuple[str, str | None], ...] = ()
    marks: tuple[InputMark, ...] = (InputMark("unknown_prefix"),)

    @classmethod
    def confirmed(
        cls, prefix: ServicePrefixState, projection: Projection, response: Sequence[Message], calls: Sequence[Content]
    ) -> ContextPrefix:
        # Evidence omits image bytes and dimensions. Keep only the measured cost.
        images = projection.image_tokens + sum(map(estimate_message_image_tokens, response))
        identities = tuple((c.call_id or "", read_operation_id(c.additional_properties)) for c in calls)
        return cls(
            prefix.handle, prefix.scope_fingerprint, prefix.confirmed_snapshot, images, identities, projection.marks
        )

    def pairing_calls(self) -> tuple[Content, ...]:
        # Recreate only what the exchange grammar consumes, never tool arguments.
        calls = []
        for call_id, operation_id in self.pending_calls:
            call = Content.from_function_call(call_id, "")
            if operation_id is not None:
                stamp_operation_id(call.additional_properties, operation_id)
            calls.append(call)
        return tuple(calls)


@dataclass(frozen=True, slots=True)
class Receipt:
    request_id: str
    scope: str | None
    history: dict[str, Any]
    baseline: Ledger
    projection: Projection
    consumed: int
    suspended: bool = False


def _complete_prefix(
    prefix: ServicePrefixState | None, handle: str | None, scope: str | None
) -> ServicePrefixState | None:
    if prefix is None or prefix.handle != handle or prefix.scope_fingerprint != scope:
        return None
    return prefix if prefix.confirmed_snapshot.completeness == "complete" else None


class ContextSource(Protocol):
    """A single pass's producer, shared across its transparent retries."""

    async def collect(self, plan: ContextPlan, messages: Sequence[Message]) -> ContextPlan: ...
    async def accepted(self, projection: Projection) -> None: ...


class ContextDelivery:
    """One live owner per session. The host stages fixed updates before a logical call."""

    def __init__(self, *, budget: int = 8000) -> None:
        self.budget = budget
        self.source: ContextSource | None = None
        self._updates: list[tuple[Key, str | None]] = []
        self._receipt: Receipt | None = None
        self._generation = 0

    def needs_local_replay(self, session: AgentSession, providers: Iterable[HistoryProvider]) -> bool:
        """Fall back only when a loading provider can replay the saved transcript."""
        handle = session.service_session_id
        if not handle or _complete_prefix(session.service_prefix, handle, session.scope_fingerprint) is not None:
            return False
        # Without a transcript, retain the unknown handle for _remote to reject.
        return any(p.can_replay_history(session.state.get(p.source_id, {})) for p in providers)

    def stage(self, key: Key, text: str | None) -> None:
        """None withdraws a key. The final valid update per key wins at preparation."""
        if not all(key) or any("/" in part or surrogate_safe_text(part) != part for part in key):
            raise ValueError("Invalid context identity")
        self._updates.append((key, surrogate_safe_text(text) if text is not None else None))

    def finish_interrupted(self, session: AgentSession, *, retained: bool, invalidated: Set[str] = frozenset()) -> bool:
        """Return whether the retained answer committed its context without confirming delivery."""
        pending = self._receipt
        continuation = session.response_continuation
        resumable = (
            pending is not None
            and continuation is not None
            and continuation.request_snapshot.request_id == pending.request_id
            and self._current(session, pending)
        )
        committed = False
        if retained and pending is not None and not pending.suspended:
            committed = self.commit(session, pending.request_id, partial=True) is not None
        self.cancel()
        if resumable and pending is not None:
            # A checkpoint must not change the baseline of a suspended poll.
            if invalidated and not committed:
                Ledger.withdraw(pending.history, invalidated)
            # Manual Continue may retrieve this exact response. Its create consumed
            # nothing staged after this pass, and cannot land until a matching poll.
            self._receipt = replace(pending, baseline=Ledger.load(pending.history), consumed=0, suspended=True)
        return committed

    def resume_poll(self, session: AgentSession, request_id: str | None) -> None:
        pending = self._receipt
        if pending is None or pending.request_id != request_id or not self._current(session, pending):
            raise ValueError("Unknown context continuation")
        if pending.suspended:
            self._receipt = replace(pending, suspended=False)

    def cancel(self) -> None:
        self._generation += 1
        self._updates.clear()
        self._receipt = None

    def begin(self, session: AgentSession, force_stateless: bool, prefix: ServicePrefixState | None) -> ContextAttempt:
        self._generation += 1
        self._receipt = None
        state = session.state.setdefault(_HISTORY_SOURCE, {})
        return ContextAttempt(
            self,
            session,
            state,
            Ledger.load(state),
            tuple(self._updates),
            self.budget,
            force_stateless,
            prefix,
            session.scope_fingerprint,
            self._generation,
        )

    def _current(self, session: AgentSession, pending: Receipt) -> bool:
        return (
            session.context_delivery is self
            and session.scope_fingerprint == pending.scope
            and session.state.get(_HISTORY_SOURCE) is pending.history
            and pending.baseline.matches(pending.history)
        )

    def commit(self, session: AgentSession, request_id: str, *, partial: bool = False) -> Projection | None:
        pending = self._receipt
        if (
            pending is None
            or pending.suspended
            or pending.request_id != request_id
            or not self._current(session, pending)
        ):
            return None
        projection = pending.projection
        additions = tuple(replace(p, confirmed=not partial) for p in projection.additions)
        replayed = {p.occurrence for p in projection.replay if not p.confirmed and not partial}
        previous = projection.result.placements
        if replayed:
            previous = tuple(replace(p, confirmed=True) if p.occurrence in replayed else p for p in previous)
        committed = replace(projection.result, placements=previous + additions)
        if committed != pending.baseline:
            committed.save(pending.history)
        self._generation += 1
        del self._updates[: pending.consumed]
        self._receipt = None
        return projection


@dataclass(frozen=True, slots=True)
class ContextAttempt:
    owner: ContextDelivery
    session: AgentSession
    history: dict[str, Any]
    baseline: Ledger
    updates: tuple[tuple[Key, str | None], ...]
    budget: int
    force_stateless: bool
    prefix: ServicePrefixState | None
    scope: str | None
    generation: int

    def bind(self, request_id: str, projection: Projection) -> None:
        if (
            self.generation != self.owner._generation
            or self.session.context_delivery is not self.owner
            or self.scope != self.session.scope_fingerprint
            or self.session.state.get(_HISTORY_SOURCE) is not self.history
        ):
            raise ValueError("Obsolete context attempt")
        self.owner._receipt = Receipt(
            request_id,
            self.session.scope_fingerprint,
            self.history,
            self.baseline,
            projection,
            len(self.updates),
        )

    def prepare(self, options: Mapping[str, Any], count: Callable[[str], int]) -> ContextPlan:
        targets = {t.identity: t for t in self.baseline.targets}
        latest: dict[Key, str | None] = {}
        for key, text in self.updates:
            if text is not None and count(text) > 4000:
                logger.warning("Context update exceeds the per-item limit for %s", key)
                continue
            latest[key] = text
        for key, text in latest.items():
            old = targets.get(key)
            if old is None or old.text != text:
                targets[key] = Target(*key, old.version + 1 if old else 1, text)
        result = Ledger(tuple(targets.values()), self.baseline.placements)
        handle = self._handle(options)
        return ContextPlan(handle, self._remote(handle, count), self.baseline.targets, result, count, self.budget)

    def _handle(self, options: Mapping[str, Any]) -> EffectiveConversationHandle:
        from .client import resolve_effective_conversation_handle
        from .sessions import LOCAL_HISTORY_CONVERSATION_ID

        return resolve_effective_conversation_handle(
            options, force_stateless=self.force_stateless, ignored_handle=LOCAL_HISTORY_CONVERSATION_ID
        )

    def _remote(self, resolution: EffectiveConversationHandle, count: Callable[[str], int]) -> RemotePrefix:
        if not resolution.is_continuation:
            return RemotePrefix(placements=(), placement_tokens=0)
        prefix = _complete_prefix(self.prefix, resolution.handle, self.scope)
        if prefix is None:
            raise ValueError("Unknown context prefix")
        snapshot = prefix.confirmed_snapshot
        placements = {p.occurrence: p for p in self.baseline.placements}
        remote = []
        placement_tokens = 0
        native_tokens = 0
        image_tokens = 0
        for entry in snapshot.messages:
            if entry.source == "extension_context":
                if entry.occurrence_id not in placements:
                    raise ValueError("Unknown context prefix")
                placement = placements[entry.occurrence_id]
                remote.append(placement)
                placement_tokens += placement.cost(count)
                continue
            # A service delta omits prior native input and replies. Estimate the
            # confirmed prefix separately, without spending the extension budget.
            native_tokens += 6
            for part in entry.parts:
                if part.occurrence_id == f"{entry.occurrence_id}:typed":
                    continue  # Original shortcut text exists for evidence only.
                native_tokens += sum(
                    count(surrogate_safe_text(value))
                    for value in (part.text, part.arguments_json, part.tool_name, part.call_id)
                    if value
                )
                if part.media_type.startswith("image/"):
                    image_tokens += _IMAGE_FALLBACK_TOKENS
        calls = ()
        if isinstance(prefix, ContextPrefix):
            image_tokens = prefix.image_tokens
            calls = prefix.pairing_calls()
        return RemotePrefix(
            placements=tuple(remote),
            native_tokens=native_tokens + image_tokens,
            image_tokens=image_tokens,
            calls=calls,
            placement_tokens=placement_tokens,
            marks=prefix.marks if isinstance(prefix, ContextPrefix) else (InputMark("unknown_prefix"),),
        )


class ContextSlot(dict[str, Any]):
    """A request-local insertion point. Never forwarded to the SDK."""

    def __init__(self, placement: Placement) -> None:
        super().__init__()
        self.placement = placement


class ProjectedContext(list[Message]):
    """Logical request shared by transport observations and context revisions."""

    def __init__(self, messages: ContextMessages) -> None:
        super().__init__()
        self.projection = messages.projection
        for msg in messages:
            self.append(msg)
            self.extend(slot.placement.message() for slot in messages.slots.get(id(msg), ()))


class EncodedContext(ProjectedContext):
    """Only a verified encoding can supply the projection for a receipt."""


class ContextMessages(list[Message]):
    """Native history and transport-neutral insertion points for the codec."""

    def __init__(
        self,
        messages: Sequence[Message],
        ends: Mapping[str, Message],
        projection: Projection,
        handle: EffectiveConversationHandle,
        options: Mapping[str, Any],
        observer: PreparedRequestObserver | None,
    ) -> None:
        super().__init__(messages)
        self.projection = projection
        self.handle = handle
        self.options = options
        self.observer = observer
        self.slots: dict[int, list[ContextSlot]] = {}
        for placement in (*projection.replay, *projection.additions):
            self.slots.setdefault(id(ends[placement.anchor]), []).append(ContextSlot(placement))

    def observe_encoding(self) -> ProjectedContext:
        if self.observer is None:
            raise ValueError("Context projection requires a request observer")
        encoded = EncodedContext(self)
        self.observer(encoded, self.options)
        return encoded


class ContextReplay(ContextMessages):
    """A detached side-call prefix. No delivery receipt or conversation observer."""

    @classmethod
    def capture(cls, plan: ContextPlan, messages: tuple[Message, ...]) -> Sequence[Message] | None:
        try:
            projection, ends = plan.replay_only(messages)
        except ValueError:
            # An unsafe prefix must use the scoped summary path.
            return None
        if not projection.replay:
            return messages
        return cls(messages, ends, projection, plan.handle, {}, None)

    def rebind(self, views: Sequence[Message], options: Mapping[str, Any]) -> ContextReplay:
        """Bind slots to the new wire wrappers before the appended instruction."""
        ends = {
            slot.placement.anchor: view
            for original, view in zip(self, views, strict=True)
            for slot in self.slots.get(id(original), ())
        }
        return ContextReplay(views, ends, self.projection, self.handle, options, None)

    def observe_encoding(self) -> ProjectedContext:
        return ProjectedContext(self)

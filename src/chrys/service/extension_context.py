# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Translate pre-compaction input and accepted delivery receipts at the extension boundary."""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING

from chrys.extensions import (
    Catalog,
    ContextItem,
    ContextState,
    ContextUpdate,
    ContextView,
    HistorySummary,
    HookNotice,
    RequestMessage,
    RequestResult,
)
from chrys.foundation.events.types import InvocationContextUpdate
from chrys.foundation.models.approval_evidence import read_content_provenance
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.platform.files import surrogate_safe_text
from chrys.foundation.trajectory.metadata import read_analytics_item_id, read_operation_id
from chrys.kernel.compaction import included_messages
from chrys.kernel.context_marks import InputMark, input_marks
from chrys.kernel.context_plan import ContextPlan, Key, Target
from chrys.kernel.evidence import message_source
from chrys.service.agent_middleware.reminders.hook_notices import observe_hook_notices
from chrys.service.extension_events import HostedProjection, _proposal, _text, hosted_status, request_result_facts

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Sequence

    from chrys.foundation.models.invocations import InvocationOrigin
    from chrys.kernel import Message
    from chrys.kernel.context_plan import Projection
    from chrys.service.extension_events import ExtensionEvents

logger = logging.getLogger(__name__)


def _arguments_replaced(approval: object) -> bool:
    if not isinstance(approval, dict):
        return False
    if "arguments_replaced" in approval:
        return approval["arguments_replaced"] == "true"
    # Older sessions recorded the edit and its disposition separately.
    return approval.get("status") == "user_approved" and approval.get("arguments_modified") == "true"


def _snapshot(
    message: Message, index: int, hosted: HostedProjection, seen_operations: set[str]
) -> RequestMessage | None:
    props = message.additional_properties
    if message.role not in ("user", "assistant", "tool") or HistoryMarkerKind.KEY in props:
        return None
    source = message_source(message)
    if source in ("extension_context", "hook_context", "summary"):
        return None
    typed = props.get(HistoryMarkerKind.TYPED_TEXT_KEY)
    text, calls, results = [], [], []
    for offset, item in enumerate(message.contents):
        provenance = read_content_provenance(item.additional_properties)
        if provenance is not None:
            if provenance.source in ("extension_context", "hook_context", "summary", "system_generated"):
                continue
            source = provenance.source
        if item.type == "text":
            text.append((provenance.original_text if provenance else None) or item.text or "")
            continue
        # A standalone hosted result supplies both the start and the end.
        position = index, offset
        proposal = hosted.calls.get(position)
        if proposal is not None:
            calls.append(proposal)
        if pair := hosted.results.get(position):
            call, view = pair
            results.append(
                RequestResult(
                    call.call_id,
                    call.execution_id,
                    view.result_text,
                    status=hosted_status(view.status),
                )
            )
            continue
        if proposal is not None:
            continue
        if item.type == "function_call" and not item.informational_only:
            # Only aliases of the same stamped execution were filtered by the
            # kernel. Providers may reuse a call id in an unrelated exchange.
            call = _proposal(item, fallback_id="")
            # Saved history replays the approval edit in place of the original proposal.
            if _arguments_replaced(item.additional_properties.get("_approval")):
                call = replace(call, arguments=None, replay_arguments=call.arguments)
            if call.execution_id in seen_operations:
                call = replace(call, discarded=True)
            elif call.execution_id:
                seen_operations.add(call.execution_id)
            calls.append(call)
        elif item.type == "function_result":
            results.append(
                RequestResult(
                    item.call_id or "",
                    read_operation_id(item.additional_properties),
                    _text(item),
                    **request_result_facts(item),
                )
            )
    if isinstance(typed, str) and message.role == "user":
        # Command expansion shares provenance with host reminders. Expose only the typed command.
        source, text = "command", [typed]
    if not (text or calls or results):
        return None
    return RequestMessage(message.role, source, "".join(text), tuple(calls), tuple(results))


def _view(marks: tuple[InputMark, ...]) -> ContextView:
    items: list[ContextItem] = []
    reason = None
    for mark in marks:
        if mark.kind in ("unknown_prefix", "legacy_reminders"):
            if reason != "unknown_prefix":
                reason = mark.kind
        elif mark.kind == "catalog":
            items.append(Catalog(mark.value))
        elif mark.kind == "hook":
            items.append(HookNotice(mark.value))
        else:
            items.append(HistorySummary(mark.kind))
    return ContextView(tuple(items), incomplete_reason=reason)


@dataclass(frozen=True, slots=True)
class _RequestSnapshot:
    ids: tuple[str | None, ...]
    messages: tuple[RequestMessage, ...]
    marks: tuple[InputMark, ...]
    extends_previous: bool = field(compare=False)

    @classmethod
    def capture(
        cls, messages: Sequence[Message], previous: _RequestSnapshot | None, prefix: tuple[InputMark, ...] = ()
    ) -> _RequestSnapshot:
        # A retry can mutate messages in place. Compare the detached SDK values,
        # retaining only one copy of the unchanged prefix and its item IDs.
        ids: list[str | None] = []
        items: list[RequestMessage] = []
        visible = included_messages(messages)
        hosted = HostedProjection(visible)
        seen_operations: set[str] = set()
        extends_previous = False
        mark_start = 0
        last_item_end = 0
        for position, message in enumerate(visible):
            item = _snapshot(message, position, hosted, seen_operations)
            if item is None:
                continue
            index = len(items)
            if previous and index == len(previous.messages):
                # Hidden summaries can follow the last old SDK message. The
                # old marks must be complete before the new SDK message, and
                # no new mark may have appeared on the old messages themselves.
                before = input_marks(visible[:last_item_end], prefix)
                prefix = input_marks(visible[last_item_end:position], before) if last_item_end < position else before
                mark_start = position
                extends_previous = (
                    tuple(ids) == previous.ids
                    and tuple(items) == previous.messages
                    and len(before) <= len(previous.marks)
                    and prefix[: len(previous.marks)] == previous.marks
                    # Image-only inputs also lack an SDK message. A new Hook
                    # on such an input changes the prefix just like one on text.
                    and all(mark.kind in ("history_fold", "tool_group") for mark in prefix[len(previous.marks) :])
                )
            elif previous and index < len(previous.messages) and item == previous.messages[index]:
                item = previous.messages[index]
            ids.append(read_analytics_item_id(message.additional_properties))
            items.append(item)
            last_item_end = position + 1
        tail = visible[mark_start:] if mark_start else visible
        return cls(tuple(ids), tuple(items), input_marks(tail, prefix), extends_previous)


class DynamicContext:
    """One logical pass. Only an appended input can inherit uncommitted targets from a previous attempt."""

    def __init__(
        self,
        events: ExtensionEvents | None,
        origin: InvocationOrigin,
        publish: Callable[[InvocationContextUpdate], Awaitable[None]],
        *,
        agent_name: str = "",
    ) -> None:
        self.events = events
        self.origin = origin
        self.publish = publish
        self.agent_name = agent_name
        scope = "main" if origin.kind == "turn" else origin.kind
        self._scopes = (
            {
                name: f"{scope}@{grant}" if (grant := events.managed_observers.get(name)) else scope
                for name in events.producers
            }
            if events
            else {}
        )
        self._previous: _RequestSnapshot | None = None
        self._staged: dict[Key, Target] = {}
        self._incremental = False
        self._invalidations: dict[str, str] = {}
        self._collected: set[str] = set()

    async def collect(self, plan: ContextPlan, messages: Sequence[Message]) -> ContextPlan:
        if self.events is not None:
            await self.events.prepare_context()
            invalid = self.events.invalid_context
            # Discard updates staged before a failed invalidation, never a fresh update
            # collected after the reset and reused by a transparent retry.
            if invalid != self._invalidations:
                changed = {name for name, event in invalid.items() if self._invalidations.get(name) != event}
                self._staged = {k: t for k, t in self._staged.items() if t.extension not in changed}
                self._collected.difference_update(changed)
                self._invalidations = invalid.copy()
        targets = {t.identity: t for t in plan.result.targets}
        for key, old in targets.items():
            if (
                old.scope != self._scopes.get(old.extension) or old.extension in self._invalidations
            ) and old.text is not None:
                targets[key] = replace(old, version=old.version + 1, text=None, display=None)
        if self.events is not None and self._scopes:
            await self._refresh(self.events, plan, messages, targets)
            targets.update(self._staged)
        rank = {name: i for i, name in enumerate(self._scopes)}
        ordered = sorted(targets.values(), key=lambda t: rank.get(t.extension, len(rank)))
        return replace(plan, result=replace(plan.result, targets=tuple(ordered)))

    async def _refresh(
        self, events: ExtensionEvents, plan: ContextPlan, messages: Sequence[Message], targets: dict[Key, Target]
    ) -> None:
        incremental = plan.handle.is_continuation
        previous = self._previous if incremental == self._incremental else None
        snapshot = _RequestSnapshot.capture(messages, previous, plan.remote.marks)
        # A transparent retry can recover a producer skipped while its reset was pending.
        ready = self._scopes.keys() - events.pending_resets
        needed = ready
        if snapshot == previous:
            needed = ready - self._collected
            if not needed:
                return
        elif not snapshot.extends_previous:
            self._staged.clear()

        visible = {p.target.identity: p for p in plan.visible(messages)}
        states: dict[str, list[ContextState]] = {name: [] for name in needed}
        for key, target in (targets | self._staged).items():
            if target.extension not in states or target.scope != self._scopes[target.extension]:
                continue
            placement = visible.get(key)
            shown = placement.target.version if placement and placement.action == "update" else None
            confirmed = bool(
                placement and placement.confirmed and placement.target == target and placement.action != "invalidate"
            )
            states[target.extension].append(ContextState(target.key, target.version, target.text, shown, confirmed))
        if needed and any(mark.kind == "hook" for mark in snapshot.marks):
            observe_hook_notices(messages)
        values = await events.request(
            snapshot.messages, incremental, {k: tuple(v) for k, v in states.items()}, _view(snapshot.marks)
        )
        for extension, value in values:
            if value is None:
                continue
            for update in value if isinstance(value, (list, tuple)) else (value,):
                self._stage(extension, update, targets, plan)
        self._previous = snapshot
        self._collected = ready
        self._incremental = incremental

    def _stage(self, extension: str, update: object, targets: dict[Key, Target], plan: ContextPlan) -> None:
        if not isinstance(update, ContextUpdate):
            logger.warning("Invalid before_model result from %s", extension)
            return
        key = self._scopes[extension], extension, update.key
        text = surrogate_safe_text(update.text) if update.text is not None else None
        if text is not None and plan.count(text) > 4000:
            logger.warning("Context update exceeds the per-item limit for %s", key)
            return
        old = targets.get(key)
        if (old.text if old else None) == text:
            self._staged.pop(key, None)
        else:
            self._staged[key] = Target(*key, old.version + 1 if old else 1, text, update.display)

    async def accepted(self, projection: Projection) -> None:
        if self.events is not None:
            self.events.invalid_context.clear()
            self._invalidations.clear()
        self._previous = None
        self._collected.clear()
        self._staged.clear()
        try:
            async with asyncio.timeout(2):
                await self._notify(projection)
        except Exception:
            logger.warning("Could not present an accepted context update", exc_info=True)

    async def _notify(self, projection: Projection) -> None:
        # A retained partial response records positions but does not acknowledge them.
        seen = {(p.target.identity, p.target.version, p.action) for p in projection.result.placements if p.confirmed}
        for placement in (*projection.replay, *projection.additions):
            target = placement.target
            identity = target.identity, target.version, placement.action
            if identity in seen:
                continue
            seen.add(identity)
            await self.publish(
                InvocationContextUpdate(
                    origin=self.origin,
                    session_id=self.origin.session_id,
                    agent_name=self.agent_name,
                    extension_id=target.extension,
                    key=target.key,
                    version=target.version,
                    action=placement.action,
                    display=target.display if placement.action == "update" else None,
                )
            )

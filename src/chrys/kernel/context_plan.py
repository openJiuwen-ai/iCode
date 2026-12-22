# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Immutable context history and request planning, independent of transport and session lifetime."""

from __future__ import annotations

import logging
from collections import defaultdict
from collections.abc import Callable, Iterable, Mapping, Sequence, Set
from dataclasses import dataclass, replace
from html import escape
from typing import TYPE_CHECKING, Any

from chrys.foundation.models.approval_evidence import stamp_message_source
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.trajectory.metadata import ANALYTICS_ITEM_ID_KEY, read_analytics_item_id, read_operation_id

from ._content import Content
from ._types import Message
from .compaction import estimate_message_image_tokens, included_messages
from .context_marks import InputMark, input_marks
from .exchanges import EmptyIdPolicy, LiveAccessor, NoneIdPolicy, PairingPolicy, iter_exchanges, pair_results

if TYPE_CHECKING:
    from .client import EffectiveConversationHandle
    from .exchanges import Occurrence

logger = logging.getLogger(__name__)
STATE_KEY = "context_delivery"
_FRAMING_TOKENS = 6
type Key = tuple[str, str, str]


@dataclass(frozen=True, slots=True)
class Target:
    scope: str
    extension: str
    key: str
    version: int
    text: str | None
    display: str | None = None

    def to_record(self) -> dict[str, Any]:
        return {
            "scope": self.scope,
            "extension": self.extension,
            "key": self.key,
            "version": self.version,
            "text": self.text,
            "display": self.display,
        }

    @property
    def identity(self) -> Key:
        return self.scope, self.extension, self.key


@dataclass(frozen=True, slots=True)
class Placement:
    target: Target
    anchor: str
    occurrence: str
    action: str
    rendered: str
    confirmed: bool = True

    def to_record(self) -> dict[str, Any]:
        return {
            "target": self.target.to_record(),
            "anchor": self.anchor,
            "occurrence": self.occurrence,
            "action": self.action,
            "rendered": self.rendered,
            "confirmed": self.confirmed,
        }

    def cost(self, count: Callable[[str], int]) -> int:
        # Per-message framing belongs to request admission, outside the body limit.
        return _FRAMING_TOKENS + count(self.rendered)

    def message(self) -> Message:
        msg = Message("user", [self.rendered])
        msg.additional_properties[ANALYTICS_ITEM_ID_KEY] = self.occurrence
        stamp_message_source(msg.additional_properties, source="extension_context")
        return msg


def _matches_record(item: Target | Placement, stored: object) -> bool:
    expected = item.to_record()
    if expected == stored:
        return True
    # Early schema-1 targets omitted the optional label. Only relax an absent
    # label when the baseline also has none, including inside placements.
    target = expected["target"] if isinstance(item, Placement) else expected
    return target.pop("display") is None and expected == stored


@dataclass(frozen=True, slots=True)
class Ledger:
    targets: tuple[Target, ...] = ()
    placements: tuple[Placement, ...] = ()

    @classmethod
    def load(cls, state: Mapping[str, Any]) -> Ledger:
        data = state.get(STATE_KEY)
        if data is None:
            return cls()
        if not isinstance(data, dict) or data.get("schema") != 1:
            raise ValueError("Unsupported context history")
        return cls(
            tuple(Target(**item) for item in data["targets"]),
            tuple(
                Placement(
                    Target(**item["target"]),
                    item["anchor"],
                    item["occurrence"],
                    item["action"],
                    item["rendered"],
                    item["confirmed"],
                )
                for item in data["placements"]
            ),
        )

    @classmethod
    def withdraw(cls, state: dict[str, Any], extensions: Set[str]) -> None:
        """Retire stale targets once, preserving placements already in history."""
        ledger = cls.load(state)
        targets = tuple(
            replace(t, version=t.version + 1, text=None, display=None)
            if t.extension in extensions and t.text is not None
            else t
            for t in ledger.targets
        )
        if targets != ledger.targets:
            replace(ledger, targets=targets).save(state)

    def matches(self, state: Mapping[str, Any]) -> bool:
        """Check the complete persisted baseline without building a second ledger."""
        data = state.get(STATE_KEY)
        if data is None:
            return not self.targets and not self.placements
        return (
            isinstance(data, dict)
            and data.get("schema") == 1
            and len(self.targets) == len(data["targets"])
            and len(self.placements) == len(data["placements"])
            and all(_matches_record(t, row) for t, row in zip(self.targets, data["targets"], strict=True))
            and all(_matches_record(p, row) for p, row in zip(self.placements, data["placements"], strict=True))
        )

    def save(self, state: dict[str, Any]) -> None:
        state[STATE_KEY] = {
            "schema": 1,
            "targets": [t.to_record() for t in self.targets],
            "placements": [p.to_record() for p in self.placements],
        }


def _known_anchor(message: Message) -> str | None:
    props = message.additional_properties
    return props.get("_context_anchor") or read_analytics_item_id(props)


def _anchor(message: Message) -> str:
    return _known_anchor(message) or message.additional_properties.setdefault("_context_anchor", new_analytics_id())


_LIVE = LiveAccessor()
_PAIRING = PairingPolicy(
    call_types=frozenset({"function_call"}),
    include_informational_calls=False,
    result_types=frozenset({"function_result"}),
    none_id=NoneIdPolicy.UNPAIRABLE_OCCURRENCE,
    empty_id=EmptyIdPolicy.POSITIONAL,
    malformed_id="treat_as_none",
)


def _paired_operation(history: Sequence[Message], call: Occurrence, result: Occurrence | None) -> str | None:
    if result is None:
        raise ValueError("Incomplete tool batch")
    source = history[call.message_index].contents[call.content_index]
    output = history[result.message_index].contents[result.content_index]
    expected = read_operation_id(source.additional_properties)
    if read_operation_id(output.additional_properties) != expected:
        raise ValueError("Mismatched tool execution")
    return expected


def _boundaries(messages: Sequence[Message], prior: Sequence[Content]) -> dict[str, Message]:
    """Use the kernel exchange grammar, including the server-held opening call."""
    # Only for pairing. This materialization never enters history or the wire.
    history = list(messages)
    if prior:
        history.insert(0, Message("assistant", list(prior)))
    covered: set[int] = set()
    complete: set[int] = set()
    for exchange in iter_exchanges(history, _LIVE):
        paired = pair_results(history, exchange, _LIVE, _PAIRING)
        if (
            paired.unpairable_calls
            or paired.unpairable_results
            or paired.unconsumed_results
            or any(paired.falsy_unconsumed_results.values())
        ):
            raise ValueError("Incomplete tool batch")
        # Empty provider IDs are dispatched independently in proposal order.
        # They never alias one another, even when the tool names match.
        positional = paired.falsy_assignments["empty"]
        for call, result in positional:
            _paired_operation(history, call, result)
        for assignments in paired.truthy_assignments.values():
            expected = _paired_operation(history, *assignments[0])
            # The loop dispatches the first proposal for a repeated call id
            # and stamps its aliases with the same operation. A provider id
            # alone cannot prove that a single result covers every proposal.
            for alias, extra_result in assignments[1:]:
                item = history[alias.message_index].contents[alias.content_index]
                if (
                    extra_result is not None
                    or expected is None
                    or read_operation_id(item.additional_properties) != expected
                ):
                    raise ValueError("Ambiguous tool batch")
        covered.update(exchange.response_indices)
        covered.update(exchange.output_indices)
        if paired.truthy_assignments or positional:
            # Results can be embedded in a call-bearing assistant message.
            complete.add((exchange.output_indices or exchange.response_indices)[-1])
    ends: dict[str, Message] = {}
    for index, msg in enumerate(history):
        if index not in covered and (msg.role == "tool" or any(c.type in _PAIRING.result_types for c in msg.contents)):
            raise ValueError("Orphan tool result")
        if index not in complete and (msg.role != "user" or _LIVE.has_marker(msg)):
            continue
        anchor = _anchor(msg)
        if anchor in ends:
            raise ValueError("Duplicate context anchor")
        ends[anchor] = msg
    return ends


def _render(target: Target, action: str) -> str:
    label = "/".join(escape(part, quote=True) for part in target.identity)
    body = target.text if action == "update" else ""
    return (
        f'<system-reminder source="{label}" version="{target.version}" action="{action}">'
        f"Previous versions are obsolete.\n{body}</system-reminder>"
    )


def _placement(target: Target, anchor: str, action: str) -> Placement:
    return Placement(target, anchor, new_analytics_id(), action, _render(target, action))


def _notice_reserve(target: Target, count: Callable[[str], int]) -> int:
    # A live update must remain retractable at its next version. This is
    # headroom in the extension quota only, never a charge to the model.
    successor = replace(target, version=target.version + 1)
    return _FRAMING_TOKENS + max(count(_render(successor, action)) for action in ("withdraw", "invalidate"))


@dataclass(frozen=True, slots=True)
class ContextWindow:
    """Uncalibrated room after native input, with legal and useful output reserved."""

    hard_limit: int
    update_limit: int


def _select(
    targets: Sequence[Target],
    visible: Sequence[Placement],
    anchor: str,
    window: ContextWindow,
    quota: int,
    count: Callable[[str], int],
    *,
    preview: bool,
) -> tuple[tuple[Placement, ...], int]:
    """Reserve all required invalidations before spending room on optional replacements."""
    active = {p.target.identity: p for p in visible}
    chosen: dict[Key, Placement] = {}
    waiting: list[tuple[Target, int]] = []
    selected_tokens = 0
    reserved = 0
    for target in targets:
        key = target.identity
        old = active.get(key)
        notice_cost = 0
        if old and old.action == "update":
            if old.target == target:
                if not preview:
                    reserved += _notice_reserve(target, count)
                continue
            notice = _placement(target, anchor, "withdraw" if target.text is None else "invalidate")
            chosen[key] = notice
            notice_cost = notice.cost(count)
            selected_tokens += notice_cost
        if not preview and target.text is not None:
            waiting.append((target, notice_cost))
    # Only replay and mandatory notices can force a fold. An optional
    # update must never evict native history just to be deferred afterward.
    if preview:
        return tuple(chosen.values()), selected_tokens
    if selected_tokens > min(window.hard_limit, quota):
        raise ValueError("No room to invalidate stale context")
    # Mandatory notices can use the hard limit. Only the incremental cost
    # of replacing one with a full update needs to fit the smaller window.
    for target, notice_cost in waiting:
        full = _placement(target, anchor, "update")
        updated = selected_tokens - notice_cost + full.cost(count)
        future_reserve = reserved + _notice_reserve(target, count)
        if updated <= window.update_limit and updated + future_reserve <= quota:
            selected_tokens = updated
            reserved = future_reserve
            chosen[target.identity] = full
        else:
            logger.warning("Context update deferred for %s", target.identity)
    if chosen and not anchor:
        raise ValueError("No complete context boundary")
    return tuple(chosen.values()), selected_tokens


@dataclass(frozen=True, slots=True, kw_only=True)
class RemotePrefix:
    placements: tuple[Placement, ...]
    placement_tokens: int
    native_tokens: int = 0
    image_tokens: int = 0
    calls: tuple[Content, ...] = ()
    marks: tuple[InputMark, ...] = ()

    @property
    def tokens(self) -> int:
        """Stored window cost shared by preview, compaction and final projection."""
        return self.native_tokens + self.placement_tokens


@dataclass(frozen=True, slots=True)
class Projection:
    """Final budget and placements in wire order. No mutable session references."""

    result: Ledger
    replay: tuple[Placement, ...]
    additions: tuple[Placement, ...]
    tokens: int
    image_tokens: int
    local_tokens: int  # Only the replay and additions sent on this request.
    marks: tuple[InputMark, ...] = ()


@dataclass(frozen=True, slots=True)
class ContextPlan:
    """One creation request. Folding may change local visibility, never its inputs."""

    handle: EffectiveConversationHandle
    remote: RemotePrefix
    baseline_targets: tuple[Target, ...]
    result: Ledger
    count: Callable[[str], int]
    budget: int

    def visible(self, messages: Sequence[Message]) -> tuple[Placement, ...]:
        """Placements present in the input before this request's compaction."""
        return self.remote.placements + self._local(self._anchors(messages))

    @staticmethod
    def _anchors(messages: Sequence[Message]) -> Iterable[str]:
        return (key for m in included_messages(messages) if not _LIVE.has_marker(m) and (key := _known_anchor(m)))

    def reserve(self, messages: Sequence[Message]) -> int:
        return self._project(self._anchors(messages), preview=True).tokens

    def project(
        self, messages: Sequence[Message], window: ContextWindow | None = None
    ) -> tuple[Projection, dict[str, Message]]:
        ends = _boundaries(messages, self.remote.calls)
        projection = self._project(
            ends,
            anchor=next(reversed(ends), ""),
            window=window,
            images=sum(map(estimate_message_image_tokens, messages)),
        )
        # Only the final projection can describe the prefix confirmed by an answer.
        return replace(projection, marks=input_marks(messages, self.remote.marks)), ends

    def replay_only(self, messages: Sequence[Message]) -> tuple[Projection, dict[str, Message]]:
        """Replay an established local prefix on a detached compaction snapshot.

        Never select new targets, invent an anchor on live history, or grant a
        side call permission to send a placement still awaiting confirmation.
        """
        ends = _boundaries(messages, ())
        local = self._local(ends)
        if self.handle.is_continuation or any(not p.confirmed for p in local):
            raise ValueError("Unconfirmed context prefix")
        active = {p.target.identity: p for p in local}
        # A fold can hide a retained correction (even one from a partial
        # response), or restore an older version after it. Only the main
        # request can append a correction to a stale prefix.
        latest = {p.target.identity: p.rendered for p in self.result.placements}
        # A successor staged on this request can wait. One already committed
        # supersedes the old value even if its placement was deferred for budget.
        committed = {t.identity: t for t in self.baseline_targets}
        live = {t.identity: t.version for t in self.result.targets if t.text is not None}
        for key, placement in active.items():
            if placement.rendered != latest[key]:
                raise ValueError("Stale context replay")
            if placement.action == "update":
                if committed.get(key) != placement.target:
                    raise ValueError("Superseded context update")
                # A version gap can hide a withdrawal followed by reactivation.
                version = placement.target.version
                if live.get(key) not in (version, version + 1):
                    raise ValueError("Context withdrawal pending")
        cost = sum(p.cost(self.count) for p in local)
        return Projection(Ledger(placements=local), local, (), cost, 0, cost), ends

    def _local(self, anchors: Iterable[str]) -> tuple[Placement, ...]:
        # A restored group may follow a newer placement. Use the actual prefix
        # and local replay order, preserving declaration order within an anchor.
        held = {p.occurrence for p in self.remote.placements}
        by_anchor: dict[str, list[Placement]] = defaultdict(list)
        for p in self.result.placements:
            if p.occurrence not in held:
                by_anchor[p.anchor].append(p)
        return tuple(p for key in anchors for p in by_anchor.get(key, ()))

    def _project(
        self,
        anchors: Iterable[str],
        *,
        preview: bool = False,
        anchor: str = "",
        window: ContextWindow | None = None,
        images: int = 0,
    ) -> Projection:
        local = self._local(anchors)
        visible = self.remote.placements + local
        local_cost = sum(p.cost(self.count) for p in local)
        extension_cost = self.remote.placement_tokens + local_cost
        window_cost = self.remote.native_tokens + extension_cost
        remaining = max(0, self.budget - extension_cost)
        if window is None:
            limits = ContextWindow(remaining, remaining)
        elif window_cost > window.hard_limit:
            if visible:
                raise ValueError("Context replay exceeds the remaining model window")
            # Native history alone can exceed the estimate. Defer optional
            # updates and leave output clamping to the normal admission path.
            limits = ContextWindow(0, 0)
        else:
            limits = ContextWindow(window.hard_limit - window_cost, window.update_limit - window_cost)
        added, added_cost = _select(
            self.result.targets, visible, anchor, limits, remaining, self.count, preview=preview
        )
        return Projection(
            self.result,
            local,
            added,
            window_cost + added_cost,
            self.remote.image_tokens + images,
            local_cost + added_cost,
        )

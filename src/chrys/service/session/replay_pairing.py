# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tool call and result coordinates within one serialized replay segment."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

from chrys.kernel.exchanges import (
    TOOL_RESULT_CONTENT_TYPES,
    DictAccessor,
    EmptyIdPolicy,
    NoneIdPolicy,
    PairingPolicy,
    iter_exchanges,
    pair_results,
)

REPLAY_CALL_TYPES = DictAccessor().call_types()
_HOSTED_RESULT_TYPES = TOOL_RESULT_CONTENT_TYPES - {"function_result"}

type Coordinate = tuple[int, int]


@dataclass(frozen=True)
class ReplayPairingIndex:
    """Keys are (message index, content index) in the supplied segment."""

    result_for_call: dict[Coordinate, Coordinate | None]
    call_for_result: dict[Coordinate, Coordinate]
    standalone_hosted_results: dict[Coordinate, dict[str, object]]


def index_replay_tools(
    messages: Sequence[dict[str, object]], *, malformed_id: Literal["stringify", "treat_as_none"]
) -> ReplayPairingIndex:
    """Index one visible block. Repeated ids consume results only within their exchange."""
    accessor = DictAccessor()
    # Legacy and informational calls both get cards. Missing and empty ids
    # have separate positional queues in both replay clients.
    policy = PairingPolicy(
        call_types=REPLAY_CALL_TYPES,
        include_informational_calls=True,
        result_types=TOOL_RESULT_CONTENT_TYPES,
        none_id=NoneIdPolicy.POSITIONAL,
        empty_id=EmptyIdPolicy.POSITIONAL,
        malformed_id=malformed_id,
    )
    result_for_call: dict[Coordinate, Coordinate | None] = {}
    call_for_result: dict[Coordinate, Coordinate] = {}
    for exchange in iter_exchanges(messages, accessor):
        pairing = pair_results(messages, exchange, accessor, policy)
        for assignments in (*pairing.truthy_assignments.values(), *pairing.falsy_assignments.values()):
            for call, result in assignments:
                call_at = (call.message_index, call.content_index)
                result_at = (result.message_index, result.content_index) if result is not None else None
                result_for_call[call_at] = result_at
                if result_at is not None:
                    call_for_result[result_at] = call_at

    # A hosted result can be left over within an exchange or belong to no
    # exchange at all. One transcript-order pass covers both without pairing by id.
    standalone: dict[Coordinate, dict[str, object]] = {}
    for message_index, message in enumerate(messages):
        if accessor.role(message) not in {"assistant", "tool"} or accessor.has_marker(message):
            continue
        for content_index, content in enumerate(accessor.contents(message)):
            coordinate = (message_index, content_index)
            if coordinate in call_for_result or not isinstance(content, dict):
                continue
            kind = accessor.content_type(content)
            if kind in _HOSTED_RESULT_TYPES or (kind == "function_result" and content.get("provider_hosted")):
                standalone[coordinate] = content

    return ReplayPairingIndex(result_for_call, call_for_result, standalone)

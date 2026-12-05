# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exact reply boundaries for a persisted session fork."""

from __future__ import annotations

from hashlib import sha256
from typing import Any

from chrys.foundation.models.history_markers import ANSWER_SEGMENT_KEY, HistoryMarkerKind
from chrys.foundation.trajectory.metadata import ANALYTICS_ITEM_ID_KEY
from chrys.kernel import EXCLUDED_KEY
from chrys.service.state._session_files import SessionForkError
from chrys.service.state.folds import message_contents, message_properties
from chrys.service.trajectory.state import append_turn, turn_records


def reply_anchor(message: dict[str, Any]) -> tuple[str, str] | None:
    """Return the persisted identity and wire answer segment of a complete reply."""
    properties = message_properties(message)
    item_id = properties.get(ANALYTICS_ITEM_ID_KEY)
    if (
        message.get("role") != "assistant"
        or not isinstance(item_id, str)
        or not item_id
        or properties.get(EXCLUDED_KEY)
        or HistoryMarkerKind.KEY in properties
    ):
        return None
    contents = message_contents(message.get("contents"))
    if not contents or any(
        not isinstance(content, dict) or content.get("type") not in {"text", "text_reasoning"} for content in contents
    ):
        return None
    last = contents[-1]
    if not isinstance(last, dict) or last.get("type") != "text" or not last.get("text"):
        return None
    segment = message_properties(last).get(ANSWER_SEGMENT_KEY)
    return (item_id, segment) if isinstance(segment, str) and segment else None


def reply_cursor_id(session_id: str, item_id: str) -> str:
    return sha256(f"{session_id}\0{item_id}".encode()).hexdigest()


def cut_fork_state(state: dict[str, Any], session_id: str, cursor_id: str) -> dict[str, Any]:
    """Select exactly one current reply and keep only state attributable to its prefix."""
    messages = state.get("messages", [])
    boundaries = [
        index
        for index, message in enumerate(messages)
        if (anchor := reply_anchor(message)) is not None and reply_cursor_id(session_id, anchor[0]) == cursor_id
    ]
    if len(boundaries) != 1:
        raise SessionForkError("The fork cursor no longer points to an available reply.")
    prefix = messages[: boundaries[0] + 1]
    records = turn_records(state)
    active_items = {message_properties(message).get(ANALYTICS_ITEM_ID_KEY) for message in prefix}
    active_items.discard(None)
    cutoff = max((turn.turn_number for turn in records if turn.opening_item_id in active_items), default=0)
    summaries = {
        properties.get("_block_id")
        for message in prefix
        if (properties := message_properties(message)).get(HistoryMarkerKind.KEY) == HistoryMarkerKind.SUMMARY
        and isinstance(properties.get("_block_id"), str)
        and HistoryMarkerKind.ARCHIVE_INDEX_KEY not in properties
    }
    # A later compaction can move a summary before the selected reply.
    blocks = [
        block
        for block in state.get("compressed_msgs", [])
        if block.get("compressed_context_id") in summaries
        and isinstance(span := block.get("turn_range"), list)
        and len(span) == 2
        and type(span[-1]) is int
        and 0 < span[-1] < cutoff
    ]
    kept_summaries = {block["compressed_context_id"] for block in blocks}
    prefix = [
        message
        for message in prefix
        if (properties := message_properties(message)).get(HistoryMarkerKind.KEY) != HistoryMarkerKind.SUMMARY
        or properties.get("_block_id") in kept_summaries
    ]
    retained_items = {
        message_properties(message).get(ANALYTICS_ITEM_ID_KEY)
        for message in [*prefix, *(message for block in blocks for message in block.get("messages", []))]
    }
    retained_items.discard(None)
    retained_turns = [turn for turn in records if turn.opening_item_id in retained_items]
    forked: dict[str, Any] = {
        "messages": prefix,
        "compressed_msgs": blocks,
        "turn_counter": max((turn.turn_number for turn in retained_turns), default=0),
    }
    for turn in retained_turns:
        append_turn(forked, turn)
    return forked

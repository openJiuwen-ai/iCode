# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Body-free facts carried by local input and confirmed conversation prefixes."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import TYPE_CHECKING, Literal, NamedTuple

from chrys.foundation.models.approval_evidence import read_content_provenance
from chrys.foundation.models.history_markers import HistoryMarkerKind

from .compaction import EXCLUDED_KEY, GROUP_ANNOTATION_KEY, SUMMARY_OF_GROUP_IDS_KEY, SUMMARY_OF_MESSAGE_IDS_KEY

if TYPE_CHECKING:
    from ._types import Message


class InputMark(NamedTuple):
    kind: Literal[
        "catalog", "hook", "history_fold", "tool_group", "progress_note", "legacy_reminders", "unknown_prefix"
    ]
    value: str = ""


def input_marks(messages: Sequence[Message], prefix: tuple[InputMark, ...] = ()) -> tuple[InputMark, ...]:
    """Read only included messages. Host markers, never user text, establish provenance."""
    marks = dict.fromkeys(prefix)
    for message in messages:
        props = message.additional_properties
        if props.get(EXCLUDED_KEY):
            continue
        if props.get(HistoryMarkerKind.KEY) == HistoryMarkerKind.SUMMARY:
            if HistoryMarkerKind.ARCHIVE_INDEX_KEY not in props:
                marks[InputMark("history_fold")] = None
            continue
        annotation = props.get(GROUP_ANNOTATION_KEY)
        if isinstance(annotation, Mapping) and (
            SUMMARY_OF_MESSAGE_IDS_KEY in annotation or SUMMARY_OF_GROUP_IDS_KEY in annotation
        ):
            marks[InputMark("tool_group")] = None
            continue
        if message.role != "user":
            continue
        for part in message.contents:
            origin = part.additional_properties.get(HistoryMarkerKind.REMINDER_ORIGIN_KEY)
            if not isinstance(origin, InputMark):
                continue
            provenance = read_content_provenance(part.additional_properties)
            if provenance and provenance.source in ("summary", "system_generated"):
                marks[origin] = None
    return tuple(marks)

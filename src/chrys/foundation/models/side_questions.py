# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Completed side questions, independent of the main conversation."""

from __future__ import annotations

from dataclasses import dataclass

from chrys.foundation.trajectory.ids import is_valid_analytics_id


@dataclass(frozen=True, slots=True)
class SideQuestionPosition:
    """Request-time turn position and approximate message boundary in ``session.json``.

    ``turn_number`` counts ended turns (including failed or interrupted turns
    that carry a turn marker), plus the current turn when ``is_mid_turn`` is
    true (i.e. once an active pass has started its first wire call, or when
    history holds an unclosed turn opener). ``last_item_id`` is a best-effort message-level anchor: the last
    message actually rendered in the snapshot at request time that carries
    ``_chrys_analytics_item_id`` (``None`` for empty or older histories without
    IDs). An empty session (``turn_number == 0`` and no ``last_item_id``) has
    no context.

    To locate approximate context in ``session.json``, first find
    ``last_item_id`` in ``state.messages`` by
    ``additional_properties._chrys_analytics_item_id`` and truncate through
    that message, inclusive, applying ``conversation_snapshot`` filtering
    (omit system/developer messages, ``_excluded`` messages and
    ``HistoryMarkerKind.SESSION_COUNT_EXCLUDED`` markers). If absent there,
    look in ``state.compressed_msgs[*].messages``, whose originals retain their
    analytics IDs.

    This is positioning metadata, not an immutable input snapshot:

    - The side-question call applies ``_bounded_context`` before sending, so
      long conversations may have had their middle omitted.
    - Results in a parallel tool batch share one tool carrier message ID;
      before the batch finishes, that ID cannot distinguish the completed subset.
    - interrupt → /btw → Continue may trim trailing text in an assistant
      message carrying tool calls while retaining its ID, and later compression
      may expand earlier summaries into compressed blocks.
    - After restoring a very old session without persisted IDs, IDs assigned in
      memory are not written to ``session.json`` if only /btw runs and that file
      is never saved again.
    - If neither lookup finds the ID, the message may have been removed (e.g.
      by failed-turn cleanup or /rewind) or its ID was never persisted.
    """

    turn_number: int
    is_mid_turn: bool
    last_item_id: str | None = None

    def __post_init__(self) -> None:
        if (
            type(self.turn_number) is not int
            or self.turn_number < 0
            or type(self.is_mid_turn) is not bool
            or (self.turn_number == 0 and self.is_mid_turn)
        ):
            raise ValueError("Invalid side question turn position")
        if self.last_item_id is not None and not (
            isinstance(self.last_item_id, str) and is_valid_analytics_id(self.last_item_id)
        ):
            raise ValueError("Invalid side question item id")


@dataclass(frozen=True, slots=True)
class SideQuestionEntry:
    """One completed question/answer turn, with thread identity and optional position metadata.

    ``thread_id`` is the first question's ``request_id`` (a uuid4 hex). Empty
    on legacy entries written before threads existed: readers derive the
    thread as the entry's own ``created_at`` via
    ``chrys.service.session.side_questions.entry_thread_id``; the writer side
    never persists an empty id for a new turn.

    ``position`` is ``None`` for legacy ``btw.json`` entries written before
    position metadata was recorded; on disk the position fields stay flat for
    backward compatibility. See ``SideQuestionPosition`` for field semantics.
    """

    created_at: str
    question: str
    answer: str
    thread_id: str = ""
    position: SideQuestionPosition | None = None

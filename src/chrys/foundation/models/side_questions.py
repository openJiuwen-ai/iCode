# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Completed side questions, independent of the main conversation."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class SideQuestionEntry:
    """One completed question/answer turn, tagged with the thread it belongs to.

    ``thread_id`` is the first question's ``request_id`` (a uuid4 hex). Empty
    on legacy entries written before threads existed: readers derive the
    thread as the entry's own ``created_at`` via
    ``chrys.service.session.side_questions.entry_thread_id``; the writer side
    never persists an empty id for a new turn.
    """

    created_at: str
    question: str
    answer: str
    thread_id: str = ""

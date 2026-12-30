# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Small, owner-verified JSON histories containing completed side questions only.

See ``SideQuestionPosition`` for context positioning against ``session.json``.
"""

from __future__ import annotations

import asyncio
import errno
import json
import threading
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from chrys.foundation.models.session_surface import SessionSurface
from chrys.foundation.models.side_questions import SideQuestionEntry, SideQuestionPosition
from chrys.foundation.platform.files import atomic_write_owner_only_text, read_owner_verified_bounded
from chrys.foundation.util.session_ids import same_session_id

BTW_FILE_NAME = "btw.json"
_MAX_HISTORY_BYTES = 32 * 1024 * 1024


class SideQuestionWriteGuard(threading.Event):
    """A queued save can be cancelled until the session write lock protects it."""

    def __init__(self, session_id: str) -> None:
        super().__init__()
        self.session_id = session_id
        self._loop = asyncio.get_running_loop()
        self.protected = asyncio.Event()

    def mark_locked(self) -> None:
        self._loop.call_soon_threadsafe(self.protected.set)


@dataclass(frozen=True, slots=True)
class SideQuestionSessionSeed:
    """Non-secret restore metadata for sessions with only side questions."""

    agent_profile: str = ""
    agent_display_name: str = ""
    agent_profile_id: str = ""
    primary_cwd: str = ""
    working_dirs: tuple[str, ...] = ()
    model_provider: str = ""
    model_api_style: str = ""
    model_id: str = ""
    model_profile_id: str = ""
    last_surface: SessionSurface | None = None


def order_side_questions(entries: tuple[SideQuestionEntry, ...]) -> tuple[SideQuestionEntry, ...]:
    """Navigation follows question time, including old files saved in completion order."""
    return tuple(sorted(entries, key=lambda entry: datetime.fromisoformat(entry.created_at)))


def entry_thread_id(entry: SideQuestionEntry) -> str:
    """The thread an entry belongs to: its explicit id, else its own creation time.

    Legacy files written before thread ids existed carry no ``thread_id`` (or an
    empty one); each such entry is its own single-turn thread, identified by the
    timestamp that is unique within a file. Every grouping or membership check
    goes through this helper so legacy and threaded entries resolve the same way.
    """
    return entry.thread_id or entry.created_at


def load_side_questions(directory: Path, session_id: str) -> tuple[SideQuestionEntry, ...]:
    """An absent file is empty; an invalid file must never be silently overwritten."""
    if not session_id:
        raise ValueError("Side question history requires a session identity")
    try:
        payload = read_owner_verified_bounded(directory / BTW_FILE_NAME, max_bytes=_MAX_HISTORY_BYTES)
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return ()
        raise
    data = json.loads(payload)
    if (
        not isinstance(data, dict)
        or not same_session_id(data.get("session_id"), session_id)
        or not isinstance(data.get("items"), list)
    ):
        raise ValueError("Invalid side question history")
    entries: list[SideQuestionEntry] = []
    for item in data["items"]:
        if not isinstance(item, dict) or any(
            not isinstance(item.get(key), str) or not item[key].strip() for key in ("created_at", "question", "answer")
        ):
            raise ValueError("Invalid side question entry")
        if datetime.fromisoformat(item["created_at"]).utcoffset() is None:
            raise ValueError("Side question timestamps require a timezone")
        raw_thread_id = item.get("thread_id", "")
        # Missing or empty: a legacy single-turn entry, resolved by entry_thread_id.
        # Present but not a string: the file is invalid.
        if not isinstance(raw_thread_id, str):
            raise ValueError("Invalid side question entry")
        thread_id = raw_thread_id.strip()
        has_turn = "turn_number" in item or "is_mid_turn" in item
        has_item_id = "last_item_id" in item
        if has_item_id and item["last_item_id"] is None:
            raise ValueError("Invalid side question item id")
        if has_turn or has_item_id:
            turn_number, is_mid_turn = item.get("turn_number"), item.get("is_mid_turn")
            if turn_number is None or is_mid_turn is None:
                raise ValueError("Invalid side question turn position")
            position: SideQuestionPosition | None = SideQuestionPosition(
                turn_number, is_mid_turn, last_item_id=item.get("last_item_id")
            )
        else:
            position = None
        entries.append(
            SideQuestionEntry(item["created_at"], item["question"], item["answer"], thread_id, position=position)
        )
    return order_side_questions(tuple(entries))


def _entry_dict(entry: SideQuestionEntry) -> dict[str, str | int | bool | None]:
    """Serialize one entry, materializing any implicit thread id and keeping position fields flat."""
    item: dict[str, str | int | bool | None] = {
        "created_at": entry.created_at,
        "question": entry.question,
        "answer": entry.answer,
        "thread_id": entry_thread_id(entry),
    }
    if entry.position is not None:
        item.update(turn_number=entry.position.turn_number, is_mid_turn=entry.position.is_mid_turn)
        if entry.position.last_item_id is not None:
            item["last_item_id"] = entry.position.last_item_id
    return item


def write_side_questions(directory: Path, session_id: str, entries: tuple[SideQuestionEntry, ...]) -> None:
    """Replace one complete snapshot; the caller owns the session's write lock."""
    if not session_id:
        raise ValueError("Side question history requires a session identity")
    payload = json.dumps(
        {"session_id": session_id, "items": [_entry_dict(entry) for entry in order_side_questions(entries)]},
        ensure_ascii=False,
        indent=2,
    )
    payload += "\n"
    if len(payload.encode("utf-8", errors="backslashreplace")) > _MAX_HISTORY_BYTES:
        raise ValueError("Side question history exceeds the storage limit")
    atomic_write_owner_only_text(directory / BTW_FILE_NAME, payload)

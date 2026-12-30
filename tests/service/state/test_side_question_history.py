# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Completed side questions survive session restore and fork without changing turn checkpoints."""

from __future__ import annotations

import asyncio
import json
import threading
from pathlib import Path

import pytest

from chrys.foundation.models.side_questions import SideQuestionEntry, SideQuestionPosition
from chrys.foundation.platform.files import atomic_write_owner_only_text
from chrys.foundation.util.lock import FileLock
from chrys.kernel import Message
from chrys.service.session.side_questions import (
    BTW_FILE_NAME,
    SideQuestionSessionSeed,
    entry_thread_id,
    load_side_questions,
    write_side_questions,
)
from chrys.service.state.store import JsonFileStateStore
from tests.support.waiting import wait_for, wait_until

_FIRST = SideQuestionEntry("2026-11-01T15:08:47+00:00", "What language?", "Mostly **Python**.", thread_id="thread-0001")
_SECOND = SideQuestionEntry(
    "2026-11-01T15:09:47+00:00", "Why?", "Because of its source files.", thread_id="thread-0001"
)


async def test_btw_only_session_is_minimal_restorable_and_forks_independently(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path)
    seed = SideQuestionSessionSeed(agent_profile="Code", agent_display_name="Code", model_id="test-model")
    assert await store.save_side_question("parent", _FIRST, seed)
    assert not await store.save_side_question("parent", _SECOND, seed)
    path = store.session_dir("parent") / BTW_FILE_NAME
    assert json.loads(path.read_text(encoding="utf-8")) == {
        "session_id": "parent",
        "items": [
            {
                "created_at": _FIRST.created_at,
                "question": _FIRST.question,
                "answer": _FIRST.answer,
                "thread_id": _FIRST.thread_id,
            },
            {
                "created_at": _SECOND.created_at,
                "question": _SECOND.question,
                "answer": _SECOND.answer,
                "thread_id": _SECOND.thread_id,
            },
        ],
    }
    assert await store.load_session("parent") == {"messages": [], "compressed_msgs": [], "turn_counter": 0}
    listed = await store.list_sessions()
    assert [session.session_id for session in listed] == ["parent"]
    restored = JsonFileStateStore(tmp_path)
    assert load_side_questions(restored.session_dir("parent"), "parent") == (_FIRST, _SECOND)
    fork = await asyncio.to_thread(restored.fork_session, "parent")
    assert load_side_questions(restored.session_dir(fork), fork) == (_FIRST, _SECOND)
    await restored.save_side_question(fork, _FIRST, seed)
    assert load_side_questions(path.parent, "parent") == (_FIRST, _SECOND)
    await restored.delete_session("parent")
    assert not path.exists()
    assert len(load_side_questions(restored.session_dir(fork), fork)) == 3


async def test_resumed_uuid_alias_can_read_and_append_side_questions(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path)
    saved = "12345678-abcd-4111-8222-123456789abc"
    compact = saved.replace("-", "")
    seed = SideQuestionSessionSeed()
    await store.save_session(saved, {"messages": [Message("user", ["original"])]})
    await store.save_side_question(saved, _FIRST, seed)
    store.save_recovery_session(compact, {"messages": [Message("user", ["continued"])]})
    meta = await store.resolve_startup_session(compact[:12].upper(), require_inactive=True)
    assert meta is not None and meta.session_id == compact
    directory = store.session_dir(meta.session_id)
    with FileLock(store.active_lock_path(compact), timeout=0):
        restored = await store.load_chat_for_restore(compact, prefer_recovery=True)
        assert restored is not None and restored.recovered_from_sidecar
        assert load_side_questions(directory, compact) == (_FIRST,)
        await store.save_side_question(compact, _SECOND, seed)
    assert load_side_questions(directory, saved.upper()) == (_FIRST, _SECOND)
    assert json.loads((directory / BTW_FILE_NAME).read_bytes())["session_id"] == compact


@pytest.mark.parametrize(
    ("saved", "other"),
    [
        ("12345678-abcd-4111-8222-123456789abc", "12345678-abcd-4111-8222-123456789abd"),
        ("12345678abcd", "12345678-abcd-4111-8222-123456789abc"),
        ("opaque-id", "opaqueid"),
    ],
)
async def test_side_questions_reject_different_owners_in_same_folder(tmp_path: Path, saved: str, other: str) -> None:
    store = JsonFileStateStore(tmp_path)
    seed = SideQuestionSessionSeed()
    await store.save_side_question(saved, _FIRST, seed)
    path = store.session_dir(saved) / BTW_FILE_NAME
    before = path.read_bytes()
    with pytest.raises(ValueError, match="Invalid side question history"):
        await store.save_side_question(other, _SECOND, seed)
    assert path.read_bytes() == before


async def test_fork_reads_side_questions_from_parent_directory(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.service.state import _fork

    store = JsonFileStateStore(tmp_path)
    seed = SideQuestionSessionSeed()
    await store.save_side_question("parent", _FIRST, seed)
    await store.save_side_question("parent", _SECOND, seed)
    parent_dir = store.session_dir("parent")

    def load_parent_only(directory: Path, session_id: str) -> tuple[SideQuestionEntry, ...]:
        if directory != parent_dir:
            raise OSError("copied side question file has a different owner")
        return load_side_questions(directory, session_id)

    monkeypatch.setattr(_fork, "load_side_questions", load_parent_only)
    fork = await asyncio.to_thread(store.fork_session, "parent")
    assert load_side_questions(store.session_dir(fork), fork) == (_FIRST, _SECOND)


async def test_btw_commit_preserves_primary_and_inflight_recovery(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path)
    state = {"messages": [Message("user", ["Main task"])]}
    await store.save_session("main", state, agent_profile="Code")
    directory = store.session_dir("main")
    primary = (directory / "session.json").read_bytes()
    backup = (directory / "session.json.bak").read_bytes()
    recovery = directory / "session.recovery.json"
    await asyncio.to_thread(atomic_write_owner_only_text, recovery, '{"checkpoint": "in-flight"}')
    await store.save_side_question("main", _FIRST, SideQuestionSessionSeed(agent_profile="Other"))
    assert (directory / "session.json").read_bytes() == primary
    assert (directory / "session.json.bak").read_bytes() == backup
    assert recovery.read_text(encoding="utf-8") == '{"checkpoint": "in-flight"}'
    assert load_side_questions(directory, "main") == (_FIRST,)


@pytest.mark.parametrize("payload", ['{"session_id":"other","items":[]}', "{broken json"])
async def test_invalid_btw_history_is_not_overwritten(tmp_path: Path, payload: str) -> None:
    store = JsonFileStateStore(tmp_path)
    await store.save_side_question("main", _FIRST, SideQuestionSessionSeed())
    path = store.session_dir("main") / BTW_FILE_NAME
    await asyncio.to_thread(atomic_write_owner_only_text, path, payload)
    with pytest.raises(ValueError):
        await store.save_side_question("main", _SECOND, SideQuestionSessionSeed())
    assert path.read_text(encoding="utf-8") == payload


@pytest.mark.parametrize("payload", ['{"session_id":"other","items":[]}', "{broken json"])
async def test_fork_skips_corrupt_side_history_and_preserves_parent(tmp_path: Path, payload: str, caplog) -> None:
    store = JsonFileStateStore(tmp_path)
    await store.save_session("parent", {"messages": [Message("user", ["Main task"])]})
    source = store.session_dir("parent") / BTW_FILE_NAME
    await asyncio.to_thread(atomic_write_owner_only_text, source, payload)
    fork = await asyncio.to_thread(store.fork_session, "parent")
    assert await store.load_session(fork) is not None
    assert not (store.session_dir(fork) / BTW_FILE_NAME).exists()
    assert source.read_text(encoding="utf-8") == payload
    assert "Omitting unreadable side questions" in caplog.text


@pytest.mark.parametrize("question", ["\n  line1\nline2", "long title " * 30])
async def test_btw_session_title_uses_chat_title_normalization(tmp_path: Path, question: str) -> None:
    from chrys.service.state._session_meta import _extract_title

    store = JsonFileStateStore(tmp_path)
    entry = SideQuestionEntry(_FIRST.created_at, question, _FIRST.answer)
    await store.save_side_question("side", entry, SideQuestionSessionSeed())
    (session,) = await store.list_sessions()
    assert session.title == _extract_title([Message("user", [question])])
    assert "\n" not in session.title


async def test_btw_saving_does_not_refresh_existing_session_recency(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path)
    seed = SideQuestionSessionSeed()
    await store.save_side_question("older", _FIRST, seed)
    await store.save_side_question("newer", _FIRST, seed)
    await store.save_side_question("older", _SECOND, seed)
    assert await store.load_latest_session_id(chat_only=True) == "newer"


@pytest.mark.parametrize("cancel_queued", [False, True])
async def test_btw_save_waits_for_main_write_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, cancel_queued: bool
) -> None:
    from chrys.service.state import store as store_module

    store = JsonFileStateStore(tmp_path)
    entered = threading.Event()
    cancelled = threading.Event()

    class ObservedLock(FileLock):
        def acquire(self) -> None:
            entered.set()
            super().acquire()

    lock = FileLock(store._write_lock_path("main"))
    await asyncio.to_thread(lock.acquire)
    monkeypatch.setattr(store_module, "FileLock", ObservedLock)
    save = asyncio.create_task(store.save_side_question("main", _FIRST, SideQuestionSessionSeed(), cancelled=cancelled))
    try:
        await wait_for(lambda: entered.is_set() or save.done(), description="side save reaches held write lock")
        if save.done():
            await save
        assert entered.is_set()
        assert not await wait_until(save.done, timeout=0.1), "side save must wait for the main checkpoint"
        if cancel_queued:
            cancelled.set()
    finally:
        lock.release()
        await save
    if cancel_queued:
        assert not store.session_dir("main").exists()
    else:
        assert load_side_questions(store.session_dir("main"), "main") == (_FIRST,)


async def test_cancelled_btw_write_cannot_recreate_a_deleted_session(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path)
    await store.save_side_question("main", _FIRST, SideQuestionSessionSeed())
    cancelled = threading.Event()
    cancelled.set()
    await store.delete_session("main")
    await store.save_side_question("main", _SECOND, SideQuestionSessionSeed(), cancelled=cancelled)
    assert not store.session_dir("main").exists()


def test_legacy_completion_order_is_read_in_question_order(tmp_path: Path) -> None:
    # Include different offsets: ordering compares instants, not ISO text.
    first = {"created_at": "2026-11-01T16:00:00+08:00", "question": "First?", "answer": "First."}
    second = {"created_at": "2026-11-01T09:00:00+00:00", "question": "Second?", "answer": "Second."}
    path = tmp_path / BTW_FILE_NAME
    atomic_write_owner_only_text(path, json.dumps({"session_id": "main", "items": [second, first]}))
    before = path.read_bytes()
    assert [entry.question for entry in load_side_questions(tmp_path, "main")] == ["First?", "Second?"]
    assert path.read_bytes() == before


def test_legacy_entries_without_thread_ids_read_as_single_turn_threads(tmp_path: Path) -> None:
    """Old files carry no thread_id (or an empty one): each entry is its own thread."""
    first = {"created_at": "2026-11-01T16:00:00+00:00", "question": "First?", "answer": "First."}
    second = {"created_at": "2026-11-01T16:01:00+00:00", "question": "Second?", "answer": "Second.", "thread_id": ""}
    path = tmp_path / BTW_FILE_NAME
    atomic_write_owner_only_text(path, json.dumps({"session_id": "main", "items": [first, second]}))
    before = path.read_bytes()
    entries = load_side_questions(tmp_path, "main")
    assert [entry_thread_id(entry) for entry in entries] == [first["created_at"], second["created_at"]]
    assert path.read_bytes() == before


def test_thread_ids_round_trip_through_the_file(tmp_path: Path) -> None:
    write_side_questions(tmp_path, "main", (_FIRST, _SECOND))
    assert load_side_questions(tmp_path, "main") == (_FIRST, _SECOND)


def test_writer_materializes_the_implicit_thread_id_of_legacy_entries(tmp_path: Path) -> None:
    """The writer never stores an empty thread id; a legacy entry's implicit id is materialized."""
    legacy = SideQuestionEntry("2026-11-01T16:00:00+00:00", "Old?", "Old answer.")
    write_side_questions(tmp_path, "main", (legacy,))
    (item,) = json.loads((tmp_path / BTW_FILE_NAME).read_text(encoding="utf-8"))["items"]
    assert item["thread_id"] == legacy.created_at
    assert load_side_questions(tmp_path, "main") == (
        SideQuestionEntry(legacy.created_at, legacy.question, legacy.answer, legacy.created_at),
    )


def test_legacy_positioned_entry_without_thread_id_preserves_position_on_read_and_rewrite(tmp_path: Path) -> None:
    """Entries written with turn position but no thread_id read cleanly and keep position when rewritten."""
    positioned = {
        "created_at": "2026-11-01T16:00:00+00:00",
        "question": "Mid-turn?",
        "answer": "Anchored.",
        "turn_number": 3,
        "is_mid_turn": True,
        "last_item_id": "b" * 32,
    }
    path = tmp_path / BTW_FILE_NAME
    atomic_write_owner_only_text(path, json.dumps({"session_id": "main", "items": [positioned]}))
    before = path.read_bytes()
    (loaded,) = load_side_questions(tmp_path, "main")
    assert loaded == SideQuestionEntry(
        positioned["created_at"],
        positioned["question"],
        positioned["answer"],
        "",
        position=SideQuestionPosition(3, True, last_item_id="b" * 32),
    )
    assert entry_thread_id(loaded) == positioned["created_at"]
    assert path.read_bytes() == before

    write_side_questions(tmp_path, "main", (loaded,))
    (rewritten,) = json.loads(path.read_text(encoding="utf-8"))["items"]
    assert rewritten == {**positioned, "thread_id": positioned["created_at"]}
    assert load_side_questions(tmp_path, "main") == (
        SideQuestionEntry(
            positioned["created_at"],
            positioned["question"],
            positioned["answer"],
            positioned["created_at"],
            position=SideQuestionPosition(3, True, last_item_id="b" * 32),
        ),
    )


@pytest.mark.parametrize("thread_id", [17, None, ["t"]])
def test_non_string_thread_id_rejects_the_whole_file(tmp_path: Path, thread_id: object) -> None:
    """A present-but-invalid thread id is a corrupt file, never silently overwritten."""
    path = tmp_path / BTW_FILE_NAME
    atomic_write_owner_only_text(
        path,
        json.dumps(
            {
                "session_id": "main",
                "items": [
                    {
                        "created_at": "2026-11-01T16:00:00+00:00",
                        "question": "Q?",
                        "answer": "A.",
                        "thread_id": thread_id,
                    }
                ],
            }
        ),
    )
    before = path.read_bytes()
    with pytest.raises(ValueError, match="Invalid side question entry"):
        load_side_questions(tmp_path, "main")
    assert path.read_bytes() == before


@pytest.mark.parametrize(
    ("turn_number", "is_mid_turn", "last_item_id"),
    [(0, False, None), (4, True, "a" * 32), (4, False, None)],
)
async def test_turn_positions_round_trip_and_fork_with_legacy_entries(
    tmp_path: Path, turn_number: int, is_mid_turn: bool, last_item_id: str | None
) -> None:
    store = JsonFileStateStore(tmp_path)
    seed = SideQuestionSessionSeed()
    await store.save_side_question("parent", _FIRST, seed)
    directory = store.session_dir("parent")
    legacy_item = {
        "created_at": _FIRST.created_at,
        "question": _FIRST.question,
        "answer": _FIRST.answer,
        "thread_id": _FIRST.thread_id,
    }
    entry = SideQuestionEntry(
        _SECOND.created_at,
        _SECOND.question,
        _SECOND.answer,
        _SECOND.thread_id,
        position=SideQuestionPosition(turn_number, is_mid_turn, last_item_id=last_item_id),
    )
    await store.save_side_question("parent", entry, seed)
    expected_items = [
        legacy_item,
        {
            "created_at": entry.created_at,
            "question": entry.question,
            "answer": entry.answer,
            "thread_id": entry.thread_id,
            "turn_number": turn_number,
            "is_mid_turn": is_mid_turn,
            **({"last_item_id": last_item_id} if last_item_id is not None else {}),
        },
    ]
    assert json.loads((directory / BTW_FILE_NAME).read_text(encoding="utf-8")) == {
        "session_id": "parent",
        "items": expected_items,
    }
    assert load_side_questions(directory, "parent") == (_FIRST, entry)
    fork = await asyncio.to_thread(store.fork_session, "parent")
    fork_dir = store.session_dir(fork)
    assert load_side_questions(fork_dir, fork) == (_FIRST, entry)
    assert json.loads((fork_dir / BTW_FILE_NAME).read_text(encoding="utf-8")) == {
        "session_id": fork,
        "items": expected_items,
    }


@pytest.mark.parametrize(
    ("kwargs", "match"),
    [
        ({"turn_number": True, "is_mid_turn": False}, "Invalid side question turn position"),
        ({"turn_number": 1, "is_mid_turn": 0}, "Invalid side question turn position"),
        ({"turn_number": -1, "is_mid_turn": False}, "Invalid side question turn position"),
        ({"turn_number": 0, "is_mid_turn": True}, "Invalid side question turn position"),
        ({"turn_number": 1, "is_mid_turn": False, "last_item_id": "bad"}, "Invalid side question item id"),
        ({"turn_number": 1, "is_mid_turn": False, "last_item_id": "A" * 32}, "Invalid side question item id"),
    ],
)
def test_side_question_position_rejects_invalid_values(kwargs: dict[str, object], match: str) -> None:
    with pytest.raises(ValueError, match=match):
        SideQuestionPosition(**kwargs)  # type: ignore[arg-type]


@pytest.mark.parametrize(
    ("extra", "match"),
    [
        ({"turn_number": None, "is_mid_turn": None}, "Invalid side question turn position"),
        ({"turn_number": 1}, "Invalid side question turn position"),
        ({"is_mid_turn": False}, "Invalid side question turn position"),
        ({"turn_number": 0, "is_mid_turn": True}, "Invalid side question turn position"),
        ({"last_item_id": "a" * 32}, "Invalid side question turn position"),
        ({"last_item_id": None}, "Invalid side question item id"),
        ({"turn_number": 1, "is_mid_turn": False, "last_item_id": None}, "Invalid side question item id"),
        ({"turn_number": 1, "is_mid_turn": False, "last_item_id": "bad"}, "Invalid side question item id"),
    ],
)
def test_load_side_questions_rejects_malformed_or_explicit_null_fields(
    tmp_path: Path, extra: dict[str, object], match: str
) -> None:
    item = {"created_at": _FIRST.created_at, "question": _FIRST.question, "answer": _FIRST.answer, **extra}
    atomic_write_owner_only_text(tmp_path / BTW_FILE_NAME, json.dumps({"session_id": "main", "items": [item]}))
    with pytest.raises(ValueError, match=match):
        load_side_questions(tmp_path, "main")


async def test_side_only_history_refreshes_restore_target_without_reordering(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path)
    old = SideQuestionSessionSeed(
        agent_profile="Alpha", agent_profile_id="old-agent", agent_display_name="First", model_profile_id="old"
    )
    await store.save_side_question("parent", _FIRST, old)
    await store.update_session_titles("parent", custom_title="Pinned title")
    before = await store.load_session_meta("parent")
    await store.save_side_question("newer", _FIRST, old)
    seed = SideQuestionSessionSeed(
        agent_profile="Beta",
        agent_profile_id="new-agent",
        agent_display_name="Second",
        model_profile_id="new",
        model_id="new-model",
        primary_cwd=str(tmp_path),
        working_dirs=(str(tmp_path),),
    )
    assert not await store.save_side_question("parent", _SECOND, seed)
    meta = await store.load_session_meta("parent")
    assert meta is not None and before is not None
    assert (meta.agent_profile, meta.agent_profile_id, meta.agent_display_name) == ("Beta", "new-agent", "Second")
    assert (meta.model_profile_id, meta.model_id, meta.primary_cwd) == ("new", "new-model", str(tmp_path))
    assert (meta.title, meta.custom_title, meta.updated_at) == (before.title, "Pinned title", before.updated_at)
    assert await store.load_latest_session_id(chat_only=True) == "newer"


async def test_later_side_answer_cannot_replace_the_main_turn_agent(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path)
    seed = SideQuestionSessionSeed(agent_profile="Alpha", agent_profile_id="old-agent", model_profile_id="old")
    await store.save_side_question("parent", _FIRST, seed)
    await store.save_session(
        "parent",
        {"messages": [Message("user", ["Main task"])]},
        agent_profile="Beta",
        agent_profile_id="main-agent",
        model_profile_id="main",
    )
    assert not await store.save_side_question("parent", _SECOND, seed)
    meta = await store.load_session_meta("parent")
    assert meta is not None
    assert (meta.agent_profile, meta.agent_profile_id, meta.model_profile_id) == ("Beta", "main-agent", "main")


async def test_older_side_save_cannot_move_restore_target_back(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path)
    await store.save_side_question(
        "parent", _SECOND, SideQuestionSessionSeed(agent_profile="Beta", model_profile_id="new")
    )
    await store.save_side_question(
        "parent", _FIRST, SideQuestionSessionSeed(agent_profile="Alpha", model_profile_id="old")
    )
    assert load_side_questions(store.session_dir("parent"), "parent") == (_FIRST, _SECOND)
    meta = await store.load_session_meta("parent")
    assert meta is not None and (meta.agent_profile, meta.model_profile_id) == ("Beta", "new")


@pytest.mark.parametrize("failure", ["capacity", "metadata"])
async def test_unsaved_side_question_keeps_previous_restore_target(tmp_path: Path, monkeypatch, failure) -> None:
    from chrys.service.session import side_questions

    store = JsonFileStateStore(tmp_path)
    await store.save_side_question("parent", _FIRST, SideQuestionSessionSeed(model_profile_id="old"))
    directory = store.session_dir("parent")
    original = {name: (directory / name).read_bytes() for name in ("session.json", "session.json.bak", BTW_FILE_NAME)}

    def fail_write(*_args):
        raise OSError("disk full")

    if failure == "capacity":
        monkeypatch.setattr(side_questions, "_MAX_HISTORY_BYTES", len(original[BTW_FILE_NAME]))
    else:
        monkeypatch.setattr(store, "_write_session_envelope_unlocked", fail_write)
    with pytest.raises((OSError, ValueError), match=r"storage limit|disk full"):
        await store.save_side_question("parent", _SECOND, SideQuestionSessionSeed(model_profile_id="new"))
    assert {name: (directory / name).read_bytes() for name in original} == original

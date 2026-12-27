# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for debounced user-settings persistence."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Iterable, Mapping
from typing import Any

import pytest

from chrys.app.tui.screens.main import settings_persistence
from chrys.app.tui.screens.main.settings_persistence import SettingsPersistenceQueue
from chrys.foundation.config.coercion import CoerceReason, invalid
from chrys.foundation.config.settings_store import PersistResult

_DEFAULT_TIMEOUT = object()


class _Recorder:
    def __init__(self, *, rejected: Mapping[str, Any] | None = None, raises: Exception | None = None) -> None:
        self.calls: list[tuple[dict[str, Any], tuple[str, ...], object]] = []
        self._rejected = dict(rejected or {})
        self._raises = raises

    def persist(
        self,
        values: Mapping[str, Any],
        *,
        remove: Iterable[str] = (),
        lock_timeout: object = _DEFAULT_TIMEOUT,
    ) -> PersistResult:
        self.calls.append((dict(values), tuple(remove), lock_timeout))
        if self._raises is not None:
            raise self._raises
        if self._rejected:
            return PersistResult(written={}, rejected=self._rejected)
        return PersistResult(written=dict(values), rejected={})


def _queue(
    monkeypatch: pytest.MonkeyPatch,
    recorder: _Recorder,
    *,
    notify_failure=lambda _exc: None,
    notify_rejected=lambda _result: None,
    on_written=lambda _result: None,
    save_delay_seconds: float = 0,
    flush_lock_timeout_seconds: float = 0.2,
) -> SettingsPersistenceQueue:
    monkeypatch.setattr(settings_persistence, "persist", recorder.persist)
    return SettingsPersistenceQueue(
        notify_failure=notify_failure,
        notify_rejected=notify_rejected,
        logger=logging.getLogger(__name__),
        on_written=on_written,
        save_delay_seconds=save_delay_seconds,
        flush_lock_timeout_seconds=flush_lock_timeout_seconds,
    )


async def test_edit_during_flush_of_an_immediate_write_restarts_debounce(monkeypatch: pytest.MonkeyPatch) -> None:
    recorder = _Recorder()
    queue = _queue(monkeypatch, recorder)
    key = "approval.default_mode"
    queue.schedule({key: "manual"})
    async with asyncio.TaskGroup() as tasks:
        tasks.create_task(queue.persist_immediately({key: "auto"}, bool), eager_start=True)
        tasks.create_task(queue.flush(), eager_start=True)
        queue.schedule({key: "bypass"})
    if queue.save_task is not None:
        await queue.save_task
    assert [values[key] for values, _, _ in recorder.calls] == ["manual", "auto", "bypass"]


async def test_settings_queue_merges_edits_into_one_write(monkeypatch: pytest.MonkeyPatch) -> None:
    recorder = _Recorder()
    queue = _queue(monkeypatch, recorder)

    queue.schedule({"ui.theme": "dark"})
    queue.schedule({"session.title.auto": False})
    queue.schedule({"ui.theme": "light"})
    task = queue.save_task
    assert task is not None
    await task

    assert recorder.calls == [({"ui.theme": "light", "session.title.auto": False}, (), _DEFAULT_TIMEOUT)]


async def test_settings_queue_the_later_instruction_wins_within_the_patch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    recorder = _Recorder()
    queue = _queue(monkeypatch, recorder, save_delay_seconds=60)

    queue.schedule({"ui.theme": "dark"})
    queue.schedule(remove=("ui.theme",))
    queue.schedule({"session.title.auto": False})
    queue.schedule(remove=("session.title.auto",))
    queue.schedule({"session.title.auto": True})
    await queue.flush()

    assert recorder.calls == [({"session.title.auto": True}, ("ui.theme",), 0.2)]


async def test_settings_queue_flush_skips_debounce_and_uses_the_flush_lock_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    recorder = _Recorder()
    queue = _queue(monkeypatch, recorder, save_delay_seconds=60)

    queue.schedule({"ui.theme": "dark"})
    await queue.flush()

    assert recorder.calls == [({"ui.theme": "dark"}, (), 0.2)]


async def test_settings_queue_reports_a_save_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    failures: list[Exception] = []
    recorder = _Recorder(raises=RuntimeError("save failed"))
    queue = _queue(monkeypatch, recorder, notify_failure=failures.append)

    queue.schedule({"ui.theme": "dark"})
    task = queue.save_task
    assert task is not None
    await task

    assert [str(exc) for exc in failures] == ["save failed"]


async def test_settings_queue_surfaces_a_rejected_batch(monkeypatch: pytest.MonkeyPatch) -> None:
    rejections: list[PersistResult] = []
    written: list[PersistResult] = []
    verdict = invalid("nonsense", CoerceReason.EXPECTED_BOOL)
    recorder = _Recorder(rejected={"session.title.auto": verdict})
    queue = _queue(monkeypatch, recorder, notify_rejected=rejections.append, on_written=written.append)

    queue.schedule({"session.title.auto": "nonsense"})
    task = queue.save_task
    assert task is not None
    await task

    assert len(rejections) == 1
    assert rejections[0].rejected == {"session.title.auto": verdict}
    # A rejected batch never counts as written.
    assert written == []


async def test_settings_queue_reports_each_successful_write(monkeypatch: pytest.MonkeyPatch) -> None:
    written: list[PersistResult] = []
    recorder = _Recorder()
    queue = _queue(monkeypatch, recorder, on_written=written.append, save_delay_seconds=60)

    queue.schedule({"ui.theme": "dark"})
    await queue.flush()
    queue.schedule({"session.title.auto": False})
    await queue.flush()

    assert [result.written for result in written] == [{"ui.theme": "dark"}, {"session.title.auto": False}]


async def test_settings_queue_flush_surfaces_an_environmental_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    failures: list[Exception] = []
    recorder = _Recorder(raises=RuntimeError("locked"))
    queue = _queue(monkeypatch, recorder, notify_failure=failures.append, save_delay_seconds=60)

    queue.schedule({"ui.theme": "light"})
    await queue.flush()
    assert [str(exc) for exc in failures] == ["locked"]


async def test_immediate_receipt_is_taken_before_next_writer_or_flush(monkeypatch: pytest.MonkeyPatch) -> None:
    recorder = _Recorder()
    queue = _queue(monkeypatch, recorder)
    key = "approval.default_mode"
    seen = []

    def receipt(saved: bool) -> str:
        assert saved
        seen.append(recorder.calls[-1][0][key])
        return seen[-1]

    async with asyncio.TaskGroup() as tasks:
        async with queue._write_lock:
            first = tasks.create_task(queue.persist_immediately({key: "auto"}, receipt), eager_start=True)
            second = tasks.create_task(queue.persist_immediately({key: "manual"}, receipt), eager_start=True)
            flush = tasks.create_task(queue.flush(), eager_start=True)
        assert await flush
        assert seen == ["auto", "manual"]
    assert first.result() == "auto"
    assert second.result() == "manual"


async def test_cancelled_immediate_writer_finishes_its_dequeued_batch(monkeypatch: pytest.MonkeyPatch) -> None:
    recorder = _Recorder()
    queue = _queue(monkeypatch, recorder)
    async with queue._write_lock:
        queue.schedule({"ui.theme": "dark"})
        write = asyncio.create_task(
            queue.persist_immediately({"approval.default_mode": "auto"}, bool), eager_start=True
        )
        write.cancel()
    with pytest.raises(asyncio.CancelledError):
        await write
    await queue.flush()
    assert [patch for patch, _, _ in recorder.calls] == [{"ui.theme": "dark"}, {"approval.default_mode": "auto"}]


async def test_immediate_write_commits_the_pending_batch_before_later_edits(monkeypatch: pytest.MonkeyPatch) -> None:
    recorder = _Recorder()
    receipts: list[str] = []
    key = "approval.default_mode"
    queue = _queue(monkeypatch, recorder, on_written=lambda result: receipts.append(result.written[key]))

    queue.schedule({key: "manual"})
    assert await queue.persist_immediately({key: "bypass"}, bool)
    queue.schedule({key: "auto"})
    assert await queue.flush()
    assert receipts == ["manual", "bypass", "auto"]


async def test_flush_joins_an_immediate_write_after_the_debounce_ends(monkeypatch: pytest.MonkeyPatch) -> None:
    from threading import Event

    from tests.support.waiting import DEFAULT_WAIT_TIMEOUT

    recorder = _Recorder()
    queue = _queue(monkeypatch, recorder)
    key = "approval.default_mode"

    release = Event()
    committed = asyncio.Event()
    loop = asyncio.get_running_loop()

    def hold_receipt(values, **kwargs):
        result = recorder.persist(values, **kwargs)
        if values[key] == "bypass":
            loop.call_soon_threadsafe(committed.set)
            assert release.wait(DEFAULT_WAIT_TIMEOUT)
        return result

    monkeypatch.setattr(settings_persistence, "persist", hold_receipt)

    queue.schedule({key: "manual"})
    debounce = queue.save_task
    assert debounce is not None
    async with asyncio.TaskGroup() as tasks:
        write = tasks.create_task(queue.persist_immediately({key: "bypass"}, bool), eager_start=True)
        await debounce
        await asyncio.wait_for(committed.wait(), DEFAULT_WAIT_TIMEOUT)
        flush = tasks.create_task(queue.flush(), eager_start=True)
        try:
            assert not flush.done()
        finally:
            release.set()
    assert flush.result() is True
    assert await write
    assert [values[key] for values, _, _ in recorder.calls] == ["manual", "bypass"]


async def test_settings_queue_an_empty_schedule_is_inert(monkeypatch: pytest.MonkeyPatch) -> None:
    recorder = _Recorder()
    queue = _queue(monkeypatch, recorder)

    queue.schedule()
    queue.schedule({}, remove=())

    assert queue.save_task is None
    assert recorder.calls == []


@pytest.mark.parametrize(
    "key,value", [("mutations.snapshot.max_idle_days", 30), ("storage.session_root_dir", "/new-root")]
)
@pytest.mark.parametrize("confirmed", [False, True])
async def test_cleanup_confirmation_batch_reaches_store_guard(
    monkeypatch: pytest.MonkeyPatch, key: str, value: Any, confirmed: bool
) -> None:
    calls: list[tuple[tuple[int, str] | None, bool]] = []
    receipts: list[PersistResult | None] = []

    def record(values, *, remove=(), lock_timeout=None, confirmed_idle_cleanup=None, review_unavailable_cleanup=False):
        calls.append((confirmed_idle_cleanup, review_unavailable_cleanup))
        return PersistResult(written=dict(values), rejected={})

    queue = _queue(monkeypatch, _Recorder())
    monkeypatch.setattr(settings_persistence, "persist", record)
    policy = (30, "/new-root") if confirmed else None
    queue.schedule_cleanup_edit({key: value}, receipts.append, confirmed=policy)
    assert await queue.flush()
    assert calls == [(policy, True)]
    assert receipts == [PersistResult(written={key: value}, rejected={})]


async def test_pending_cleanup_policy_cannot_authorize_another_root(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[dict[str, Any], object]] = []

    def record(values, *, remove=(), lock_timeout=None, confirmed_idle_cleanup=None, review_unavailable_cleanup=False):
        calls.append((dict(values), confirmed_idle_cleanup))
        return PersistResult(written=dict(values), rejected={})

    queue = _queue(monkeypatch, _Recorder())
    monkeypatch.setattr(settings_persistence, "persist", record)
    queue.schedule_cleanup_edit({"mutations.snapshot.max_idle_days": 7}, lambda _receipt: None, confirmed=(7, "/A"))
    queue.schedule_cleanup_edit({"storage.session_root_dir": "/B"}, lambda _receipt: None)
    queue.schedule({"ui.theme": "nord"})
    assert await queue.flush()
    assert calls == [
        ({"mutations.snapshot.max_idle_days": 7}, (7, "/A")),
        ({"storage.session_root_dir": "/B"}, None),
        ({"ui.theme": "nord"}, None),
    ]

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Auto Memory observation settlement: tool outcomes commit once at turn end."""

from __future__ import annotations

import os
from pathlib import Path
from types import SimpleNamespace
from typing import Literal

import pytest

from chrys.foundation import auto_memory_paths as auto_memory_paths_module
from chrys.foundation.auto_memory_paths import auto_memory_global_dir, auto_memory_index_path
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.platform import get_platform
from chrys.kernel import ChatResponse, Content, Message
from chrys.kernel.middleware import ChatContext
from chrys.service.agent_middleware.system_reminder import (
    AUTO_MEMORY_GENTLE_REMINDER,
    AUTO_MEMORY_REMINDER_TURNS,
    SystemReminderMiddleware,
)
from tests.support.reminder_calls import establish_request
from tests.support.symlinks import symlink_or_skip


def _middleware(tmp_path: Path) -> SystemReminderMiddleware:
    return SystemReminderMiddleware(
        runtime=SessionEnvironment(cwd=str(tmp_path), platform=get_platform()),
        auto_memory_writable=True,
    )


def _advance_unused(middleware: SystemReminderMiddleware, turns: int) -> None:
    for _ in range(turns):
        middleware.note_auto_memory_turn_finished(failed=False)


def _reminder_texts(middleware: SystemReminderMiddleware) -> list[str]:
    middleware.prepare_turn()
    state = middleware._turns.current()
    assert state is not None
    return [item.text for item in state.event_reminders]


async def _deliver_reminder(middleware: SystemReminderMiddleware) -> list[str]:
    middleware.prepare_turn()
    state = middleware._turns.current()
    assert state is not None
    texts = [item.text for item in state.event_reminders]
    if texts:
        context = ChatContext(
            client=None, messages=[Message(role="user", contents=[Content.from_text("hello")])], options=None
        )

        async def call_next() -> None:
            await establish_request(context)

        await middleware.process(context, call_next)
    return texts


def test_successful_memory_tool_commits_at_turn_end(tmp_path: Path) -> None:
    middleware = _middleware(tmp_path)
    _advance_unused(middleware, 3)
    memory = auto_memory_index_path(auto_memory_global_dir())

    middleware.note_tool_call("write_file", {"path": str(memory)})
    assert middleware._auto_memory_streak == 3

    middleware.note_auto_memory_turn_finished(failed=False)
    assert middleware._auto_memory_streak == 0


def test_relative_memory_path_hit_uses_workspace_cwd(tmp_path: Path) -> None:
    middleware = _middleware(tmp_path)
    _advance_unused(middleware, 2)
    memory = auto_memory_index_path(auto_memory_global_dir())
    relative = os.path.relpath(str(memory), str(tmp_path))

    middleware.note_tool_call("read_file", {"path": relative})
    middleware.note_auto_memory_turn_finished(failed=False)

    assert middleware._auto_memory_streak == 0


async def test_successful_hit_releases_delivered_reminder_only_at_turn_end(tmp_path: Path) -> None:
    middleware = _middleware(tmp_path)
    _advance_unused(middleware, AUTO_MEMORY_REMINDER_TURNS)
    assert AUTO_MEMORY_GENTLE_REMINDER in await _deliver_reminder(middleware)
    assert middleware._auto_memory_reminded is True

    middleware.note_tool_call("write_file", {"path": str(auto_memory_global_dir() / "topic.md")}, "succeeded")
    assert middleware._auto_memory_reminded is True

    middleware.note_auto_memory_turn_finished(failed=False)
    assert middleware._auto_memory_reminded is False
    assert middleware._auto_memory_streak == 0

    _advance_unused(middleware, AUTO_MEMORY_REMINDER_TURNS - 1)
    assert AUTO_MEMORY_GENTLE_REMINDER not in _reminder_texts(middleware)
    middleware.note_auto_memory_turn_finished(failed=False)
    assert AUTO_MEMORY_GENTLE_REMINDER in _reminder_texts(middleware)


@pytest.mark.parametrize("outcome", ["failed", "blocked", "interrupted"])
def test_unsettled_memory_tool_preserves_count(
    tmp_path: Path, outcome: Literal["failed", "blocked", "interrupted"]
) -> None:
    middleware = _middleware(tmp_path)
    _advance_unused(middleware, 5)

    middleware.note_tool_call("write_file", {"path": str(auto_memory_global_dir() / "topic.md")}, outcome)
    middleware.note_auto_memory_turn_finished(failed=False)

    assert middleware._auto_memory_streak == 5


@pytest.mark.parametrize("outcome", ["failed", "blocked", "interrupted"])
async def test_unsettled_memory_tool_keeps_delivered_reminder_locked(
    tmp_path: Path, outcome: Literal["failed", "blocked", "interrupted"]
) -> None:
    middleware = _middleware(tmp_path)
    _advance_unused(middleware, AUTO_MEMORY_REMINDER_TURNS)
    await _deliver_reminder(middleware)
    assert middleware._auto_memory_reminded is True

    middleware.note_tool_call("write_file", {"path": str(auto_memory_global_dir() / "topic.md")}, outcome)
    middleware.note_auto_memory_turn_finished(failed=False)

    assert middleware._auto_memory_streak == AUTO_MEMORY_REMINDER_TURNS
    assert middleware._auto_memory_reminded is True
    assert AUTO_MEMORY_GENTLE_REMINDER not in _reminder_texts(middleware)


def test_failed_turn_preserves_count_even_after_success(tmp_path: Path) -> None:
    middleware = _middleware(tmp_path)
    _advance_unused(middleware, 6)

    middleware.note_tool_call("read_file", {"path": str(auto_memory_global_dir() / "topic.md")}, "succeeded")
    middleware.note_auto_memory_turn_finished(failed=True)

    assert middleware._auto_memory_streak == 6
    assert middleware._auto_memory_turn_outcome == "none"
    middleware.note_auto_memory_turn_finished(failed=False)
    assert middleware._auto_memory_streak == 7


@pytest.mark.parametrize(
    "outcomes",
    [
        ("failed", "succeeded"),
        ("succeeded", "failed"),
    ],
)
def test_successful_use_takes_priority_over_failed_memory_tool_in_same_turn(
    tmp_path: Path,
    outcomes: tuple[Literal["failed", "succeeded"], Literal["failed", "succeeded"]],
) -> None:
    middleware = _middleware(tmp_path)
    _advance_unused(middleware, 5)

    middleware.note_tool_call("read_file", {"path": str(auto_memory_global_dir() / "missing-topic.md")}, outcomes[0])
    middleware.note_tool_call("write_file", {"path": str(auto_memory_global_dir() / "topic.md")}, outcomes[1])
    assert middleware._auto_memory_streak == 5

    middleware.note_auto_memory_turn_finished(failed=False)
    assert middleware._auto_memory_streak == 0


async def test_successful_use_in_same_turn_releases_delivered_reminder_after_failed_call(tmp_path: Path) -> None:
    middleware = _middleware(tmp_path)
    _advance_unused(middleware, AUTO_MEMORY_REMINDER_TURNS)
    await _deliver_reminder(middleware)
    assert middleware._auto_memory_reminded is True

    middleware.note_tool_call("read_file", {"path": str(auto_memory_global_dir() / "missing-topic.md")}, "failed")
    middleware.note_tool_call("write_file", {"path": str(auto_memory_global_dir() / "topic.md")}, "succeeded")
    middleware.note_auto_memory_turn_finished(failed=False)

    assert middleware._auto_memory_streak == 0
    assert middleware._auto_memory_reminded is False


def test_failed_turn_preserves_count_with_mixed_memory_tool_outcomes(tmp_path: Path) -> None:
    middleware = _middleware(tmp_path)
    _advance_unused(middleware, 6)

    middleware.note_tool_call("read_file", {"path": str(auto_memory_global_dir() / "missing-topic.md")}, "failed")
    middleware.note_tool_call("write_file", {"path": str(auto_memory_global_dir() / "topic.md")}, "succeeded")
    middleware.note_auto_memory_turn_finished(failed=True)

    assert middleware._auto_memory_streak == 6


async def test_user_rejection_resets_despite_failed_turn(tmp_path: Path) -> None:
    middleware = _middleware(tmp_path)
    _advance_unused(middleware, AUTO_MEMORY_REMINDER_TURNS)
    await _deliver_reminder(middleware)
    assert middleware._auto_memory_reminded is True

    middleware.note_tool_call("read_file", {"path": str(auto_memory_global_dir() / "missing-topic.md")}, "failed")
    middleware.note_tool_call("write_file", {"path": str(auto_memory_global_dir() / "topic.md")}, "user_rejected")
    middleware.note_tool_call("read_file", {"path": str(auto_memory_global_dir() / "MEMORY.md")}, "succeeded")
    middleware.note_auto_memory_turn_finished(failed=True)

    assert middleware._auto_memory_streak == 0
    assert middleware._auto_memory_reminded is False


async def test_user_rejection_resets_but_blocked_rejection_preserves(tmp_path: Path) -> None:
    memory = auto_memory_global_dir() / "topic.md"
    rejected = _middleware(tmp_path)
    _advance_unused(rejected, AUTO_MEMORY_REMINDER_TURNS)
    await _deliver_reminder(rejected)
    assert rejected._auto_memory_reminded is True

    rejected.note_tool_call("write_file", {"path": str(memory)}, "user_rejected")
    assert rejected._auto_memory_reminded is True
    rejected.note_auto_memory_turn_finished(failed=False)
    assert rejected._auto_memory_streak == 0
    assert rejected._auto_memory_reminded is False
    _advance_unused(rejected, AUTO_MEMORY_REMINDER_TURNS - 1)
    assert AUTO_MEMORY_GENTLE_REMINDER not in _reminder_texts(rejected)
    rejected.note_auto_memory_turn_finished(failed=False)
    assert AUTO_MEMORY_GENTLE_REMINDER in _reminder_texts(rejected)

    blocked = _middleware(tmp_path)
    _advance_unused(blocked, AUTO_MEMORY_REMINDER_TURNS)
    await _deliver_reminder(blocked)
    blocked.note_tool_call("write_file", {"path": str(memory)}, "blocked")
    blocked.note_auto_memory_turn_finished(failed=False)
    assert blocked._auto_memory_streak == AUTO_MEMORY_REMINDER_TURNS
    assert blocked._auto_memory_reminded is True


def test_non_memory_paths_and_tools_do_not_settle_use(tmp_path: Path) -> None:
    middleware = _middleware(tmp_path)
    _advance_unused(middleware, 2)
    memory = auto_memory_global_dir() / "MEMORY.md"

    middleware.note_tool_call("read_file", {"path": str(tmp_path / "ordinary.md")}, "succeeded")
    middleware.note_tool_call("view_image", {"path": str(memory)}, "succeeded")
    middleware.note_tool_call("delete_session_tmp", {"path": str(memory)}, "succeeded")
    middleware.note_tool_call("write_file", {"path": ""}, "succeeded")
    middleware.note_tool_call(
        "write_file", {"path": str(auto_memory_global_dir().parent.with_name("memory-old") / "MEMORY.md")}
    )
    middleware.note_auto_memory_turn_finished(failed=False)

    assert middleware._auto_memory_streak == 3


def test_turn_start_discards_uncommitted_outcomes(tmp_path: Path) -> None:
    middleware = _middleware(tmp_path)
    _advance_unused(middleware, 2)

    middleware.note_tool_call("read_file", {"path": str(auto_memory_global_dir() / "MEMORY.md")}, "succeeded")
    middleware.prepare_turn()
    assert middleware._auto_memory_turn_outcome == "none"
    middleware.note_auto_memory_turn_finished(failed=False)

    assert middleware._auto_memory_streak == 3


@pytest.mark.parametrize("path_kind", ["logical", "physical"])
def test_logical_config_dir_symlink_hit_uses_single_helper(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, path_kind: str
) -> None:
    real_config = tmp_path / "real-config"
    (real_config / "memory" / "global").mkdir(parents=True)
    logical_config = tmp_path / "logical-config"
    symlink_or_skip(logical_config, real_config, target_is_directory=True)
    platform_info = SimpleNamespace(
        config_dir=real_config,
        logical_config_dir=logical_config,
        is_windows=get_platform().is_windows,
    )
    monkeypatch.setattr(auto_memory_paths_module, "get_platform", lambda: platform_info)
    base = logical_config if path_kind == "logical" else real_config

    hit = _middleware(tmp_path)
    _advance_unused(hit, 3)
    hit.note_tool_call("write_file", {"path": str(base / "memory" / "global" / "new-file.md")})
    hit.note_auto_memory_turn_finished(failed=False)
    assert hit._auto_memory_streak == 0

    non_hit = _middleware(tmp_path)
    _advance_unused(non_hit, 3)
    non_hit.note_tool_call("write_file", {"path": str(base / "memory-old" / "MEMORY.md")})
    non_hit.note_auto_memory_turn_finished(failed=False)
    assert non_hit._auto_memory_streak == 4


async def _send(
    middleware: SystemReminderMiddleware,
    history: list[Message],
    *,
    handle: str | None = None,
    answer: str | None = None,
    fail: bool = False,
    pending: str | None = None,
    poll: str | None = None,
) -> list[Message]:
    context = ChatContext(
        client=None,
        messages=list(history),
        options={
            "store": bool(answer or handle or pending),
            "conversation_id": handle,
            "continuation_token": {"response_id": poll} if poll else None,
        },
    )
    sent: list[Message] = []

    async def call_next() -> None:
        sent.extend(await establish_request(context))
        if fail:
            raise RuntimeError("failed request")
        context.result = ChatResponse(
            messages=[],
            conversation_id=answer,
            response_id=answer,
            continuation_token={"response_id": pending} if pending else None,
        )

    await middleware.process(context, call_next)
    return sent


def _input(text: str, *, injected: bool = False) -> Message:
    msg = Message(role="user", contents=[Content.from_text(text)])
    if injected:
        msg.additional_properties[HistoryMarkerKind.INJECTED_KEY] = True
    return msg


@pytest.mark.parametrize("store", [True, False])
async def test_three_injections_add_only_one_gentle_reminder(tmp_path: Path, store: bool) -> None:
    middleware = _middleware(tmp_path)
    _advance_unused(middleware, AUTO_MEMORY_REMINDER_TURNS)
    middleware.prepare_turn()
    history = [_input("turn 11")]
    handle = "resp_0" if store else None
    first = await _send(middleware, history, answer=handle)
    assert first[-1].text.count(AUTO_MEMORY_GENTLE_REMINDER) == 1
    for index in range(1, 4):
        middleware.queue_hook_reminders([f"fresh hook {index}"])
        history.append(_input(f"steer {index}", injected=True))
        answer = f"resp_{index}" if store else None
        sent = await _send(middleware, history[-1:] if store else history, handle=handle, answer=answer)
        assert AUTO_MEMORY_GENTLE_REMINDER not in sent[-1].text
        assert f"fresh hook {index}" in sent[-1].text
        assert sum(msg.text.count("fresh hook") for msg in sent) == (1 if store else index)
        handle = answer


async def test_failed_creation_replays_event_until_matching_terminal_poll(tmp_path: Path) -> None:
    middleware = _middleware(tmp_path)
    _advance_unused(middleware, AUTO_MEMORY_REMINDER_TURNS)
    middleware.prepare_turn()
    opener = _input("turn 11")
    with pytest.raises(RuntimeError, match="failed request"):
        await _send(middleware, [opener], handle="resp_prior", fail=True)
    middleware.prepare_turn(preserve_turn_reminders=True)
    retry = await _send(
        middleware, [opener, _input("during retry", injected=True)], handle="resp_prior", pending="resp_1"
    )
    assert retry[0].text.count(AUTO_MEMORY_GENTLE_REMINDER) == 1
    assert AUTO_MEMORY_GENTLE_REMINDER not in retry[-1].text
    assert middleware.confirmed_prefix("resp_1") is None
    await _send(middleware, [], poll="resp_1", answer="resp_wrong")
    assert middleware.confirmed_prefix("resp_wrong") is None
    await _send(middleware, [], poll="resp_1", answer="resp_1")
    prefix = middleware.confirmed_prefix("resp_1")
    assert prefix is not None
    middleware.clear_service_catalogs()
    middleware.restore_prefix(prefix)
    sent = await _send(middleware, [_input("more", injected=True)], handle="resp_1", answer="resp_2")
    assert AUTO_MEMORY_GENTLE_REMINDER not in sent[-1].text
    middleware.clear_service_catalogs()
    replay = await _send(middleware, [_input("no prefix", injected=True)], handle="resp_2", answer="resp_3")
    assert AUTO_MEMORY_GENTLE_REMINDER in replay[-1].text


async def test_identical_hook_does_not_lock_host_event_or_cross_turn_boundary(tmp_path: Path) -> None:
    middleware = _middleware(tmp_path)
    middleware.queue_hook_reminders([AUTO_MEMORY_GENTLE_REMINDER])
    middleware.prepare_turn()
    hook = await _send(middleware, [_input("first")], answer="resp_1")
    assert AUTO_MEMORY_GENTLE_REMINDER in hook[-1].text
    _advance_unused(middleware, AUTO_MEMORY_REMINDER_TURNS)
    middleware.prepare_turn()
    host = await _send(middleware, [_input("turn 11")], handle="resp_1", answer="resp_2")
    assert AUTO_MEMORY_GENTLE_REMINDER in host[-1].text
    assert AUTO_MEMORY_GENTLE_REMINDER not in _reminder_texts(middleware)

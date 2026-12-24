# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ToolEventMiddleware tool-result observer: timing, final arguments and outcome classification."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from typing import Any

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.kernel.middleware import MiddlewareTermination
from chrys.service.agent_middleware import ToolEventMiddleware
from chrys.service.agent_middleware._metadata_keys import (
    _APPROVAL_MODIFIED_ARGS_KEY,
    _APPROVAL_REJECTED_KEY,
    _REJECTION_SOURCE_KEY,
)
from chrys.service.agent_middleware.events.tool_events import ToolResultObserver, ToolResultOutcome
from chrys.service.hooks.events import HookEvent
from chrys.service.hooks.schema import HookDecision
from chrys.service.tools.result_metadata import tool_error
from tests.service.agent_middleware._event_fakes import DenyBeforeToolHookManager, _ctx


def _messages() -> list[tuple[str, dict[str, Any], ToolResultOutcome]]:
    return []


def _observer(
    calls: list[tuple[str, dict[str, Any], ToolResultOutcome]],
) -> ToolResultObserver:
    def observe(tool_name: str, args: Mapping[str, Any], outcome: ToolResultOutcome) -> None:
        calls.append((tool_name, dict(args), outcome))

    return observe


def _middleware(calls: list[tuple[str, dict[str, Any], ToolResultOutcome]]) -> ToolEventMiddleware:
    return ToolEventMiddleware(
        EventBus(),
        session_id="test",
        origin=InvocationOrigin("turn", "test", "turn-test", None),
        tool_result_observer=_observer(calls),
    )


async def test_observer_runs_after_tool_result_with_final_args() -> None:
    calls = _messages()
    middleware = _middleware(calls)
    observed_during_execution: list[list[tuple[str, dict[str, Any], ToolResultOutcome]]] = []
    args = {"path": "old", "content": "x"}
    ctx = _ctx(
        "write_file",
        "filesystem.write",
        args=args,
        metadata={_APPROVAL_MODIFIED_ARGS_KEY: {"path": "new", "content": "x"}},
    )

    async def call_next() -> None:
        observed_during_execution.append(list(calls))
        ctx.result = "Written."

    await middleware.process(ctx, call_next)

    assert observed_during_execution == [[]]
    assert calls == [("write_file", {"path": "new", "content": "x"}, "succeeded")]


async def test_observer_reports_failed_tool_result_and_raised_error() -> None:
    failed_calls = _messages()
    failed_middleware = _middleware(failed_calls)
    ctx = _ctx("read_file", "filesystem.read", args={"path": "missing.md"})

    async def call_next_error_result() -> None:
        ctx.result = tool_error("file_not_found", "missing")

    await failed_middleware.process(ctx, call_next_error_result)
    assert failed_calls == [("read_file", {"path": "missing.md"}, "failed")]

    raised_calls = _messages()
    raised_middleware = _middleware(raised_calls)
    raised_ctx = _ctx("read_file", "filesystem.read", args={"path": "boom.md"})

    async def call_next_raise() -> None:
        raise ValueError("boom")

    with pytest.raises(ValueError, match="boom"):
        await raised_middleware.process(raised_ctx, call_next_raise)
    assert raised_calls == [("read_file", {"path": "boom.md"}, "failed")]


@pytest.mark.parametrize(
    ("metadata", "expected"),
    [
        ({_APPROVAL_REJECTED_KEY: True, _REJECTION_SOURCE_KEY: "user"}, "user_rejected"),
        ({_APPROVAL_REJECTED_KEY: True, _REJECTION_SOURCE_KEY: "approval_unanswered"}, "blocked"),
        ({_APPROVAL_REJECTED_KEY: True, _REJECTION_SOURCE_KEY: "approval_invalidated"}, "blocked"),
        ({_APPROVAL_REJECTED_KEY: True}, "blocked"),
    ],
)
async def test_observer_only_marks_explicit_user_rejection(
    metadata: dict[str, Any], expected: ToolResultOutcome
) -> None:
    calls = _messages()
    middleware = _middleware(calls)
    ctx = _ctx("write_file", "filesystem.write", args={"path": "a.txt", "content": "x"}, metadata=metadata)

    async def call_next() -> None:
        ctx.result = "Error: rejected"

    await middleware.process(ctx, call_next)

    assert calls == [("write_file", {"path": "a.txt", "content": "x"}, expected)]


async def test_observer_reports_hook_block_as_blocked() -> None:
    calls = _messages()
    manager = DenyBeforeToolHookManager(
        {
            HookEvent.BEFORE_TOOL_CALL: HookDecision(blocked=True, block_reason="blocked by policy"),
            HookEvent.AFTER_TOOL_CALL: HookDecision(),
        }
    )
    middleware = ToolEventMiddleware(
        EventBus(),
        session_id="test",
        hook_manager=manager,
        profile_name="Code",
        origin=InvocationOrigin("turn", "test", "turn-test", None),
        tool_result_observer=_observer(calls),
    )
    ctx = _ctx("write_file", "filesystem.write", args={"path": "a.txt", "content": "x"})

    async def call_next() -> None:
        raise AssertionError("blocked hook should prevent the tool body")

    await middleware.process(ctx, call_next)

    assert calls == [("write_file", {"path": "a.txt", "content": "x"}, "blocked")]


async def test_observer_reports_cancelled_and_terminated_as_interrupted() -> None:
    cancelled_calls = _messages()
    cancelled_middleware = _middleware(cancelled_calls)
    cancelled_ctx = _ctx("read_file", "filesystem.read", args={"path": "a.md"})

    async def call_next_cancel() -> None:
        raise asyncio.CancelledError()

    with pytest.raises(asyncio.CancelledError):
        await cancelled_middleware.process(cancelled_ctx, call_next_cancel)
    assert cancelled_calls == [("read_file", {"path": "a.md"}, "interrupted")]

    terminated_calls = _messages()
    terminated_middleware = _middleware(terminated_calls)
    terminated_ctx = _ctx("read_file", "filesystem.read", args={"path": "b.md"})

    async def call_next_terminate() -> None:
        raise MiddlewareTermination("stop", result="paused")

    with pytest.raises(MiddlewareTermination):
        await terminated_middleware.process(terminated_ctx, call_next_terminate)
    assert terminated_calls == [("read_file", {"path": "b.md"}, "interrupted")]

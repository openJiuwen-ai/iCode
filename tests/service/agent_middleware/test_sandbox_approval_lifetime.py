# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Sandbox requests obey the same execution lifetime as ordinary approvals."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import ApprovalCancelled, ApprovalRequest, ApprovalResponse
from chrys.foundation.models.approval_evidence import current_approval_evidence
from chrys.foundation.models.execution_validity import ExecutionValidityLatch, PassExecutionBinding
from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
from chrys.service.approval.policy import ApprovalMode, ApprovalPolicy
from chrys.service.profiles.agents.schema import ApprovalConfig
from tests.service.agent_middleware.test_approval import _ctx


class _GrantClient:
    """A backend boundary: grant only after the host returns a human Allow."""

    def __init__(self, host: ApprovalMiddleware) -> None:
        self.host = host
        self.grants: list[str] = []
        self.evidence_seen = False

    async def run(self, context: Any, proceed: Callable[[], Awaitable[None]]) -> None:
        self.evidence_seen = current_approval_evidence.get() is not None
        response = await self.host.ask(
            context, path="/outside/report", tool_name="read_file", kind="sandbox_read", intent="read", offer=None
        )
        if response is not None and response.approved:
            self.grants.append(response.remember_choice)
            await proceed()
        else:
            self.host.refuse(context, "Error: sandbox: read not granted")

    def close(self) -> None:
        pass

    def end_turn(self) -> None:
        pass


def _bind(mw: ApprovalMiddleware, latch: ExecutionValidityLatch) -> None:
    mw.bind_pass(PassExecutionBinding(validity=latch.validity, pass_handle=latch.pass_handle))


@pytest.mark.parametrize("phase", ["before", "publishing", "settled", "rebound", "unsubscribing", "parent"])
async def test_expired_sandbox_request_never_grants_or_runs_after_any_reply_boundary(
    phase: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    bus = EventBus()
    mw = ApprovalMiddleware(ApprovalPolicy(ApprovalConfig(default="skip")), bus)
    parent = ExecutionValidityLatch()
    latch = ExecutionValidityLatch(parent.validity)
    _bind(mw, latch)
    backend = _GrantClient(mw)
    monkeypatch.setattr(mw, "_guard_calls", backend)
    requests: list[ApprovalRequest] = []
    cancellations: list[ApprovalCancelled] = []
    ran: list[str] = []

    async def request(event: ApprovalRequest) -> None:
        requests.append(event)
        if phase == "parent":
            parent.invalidate("parent_stopped")
        if phase in {"publishing", "rebound"}:
            latch.invalidate("steer")
        if phase == "rebound":
            _bind(mw, ExecutionValidityLatch())
        await bus.publish(
            ApprovalResponse(request_id=event.request_id, approved=True, remember_choice="FOLDER_SESSION")
        )
        if phase == "settled":
            latch.invalidate("owner_closed")

    async def cancelled(event: ApprovalCancelled) -> None:
        cancellations.append(event)

    async def run() -> None:
        ran.append("ran")

    original_unsubscribe = bus.unsubscribe

    async def unsubscribe(event_type: Any, handler: Any) -> None:
        if phase == "unsubscribing" and event_type is ApprovalResponse:
            latch.invalidate("closed_while_unsubscribing")
        await original_unsubscribe(event_type, handler)

    monkeypatch.setattr(bus, "unsubscribe", unsubscribe)
    await bus.subscribe(ApprovalRequest, request)
    await bus.subscribe(ApprovalCancelled, cancelled)
    if phase == "before":
        latch.invalidate("stopped")
    try:
        with pytest.raises(asyncio.CancelledError):
            await mw.process(_ctx("read_file", "filesystem.read", {"path": "/outside/report"}), run)
    finally:
        await mw.close()
    assert backend.grants == []
    assert ran == []
    assert len(requests) == (0 if phase == "before" else 1)
    assert len(cancellations) == (1 if phase in {"publishing", "rebound", "parent"} else 0)


@pytest.mark.parametrize("approved,no_preview", [(True, False), (False, False), (True, True)])
async def test_sandbox_answer_is_one_shot_and_no_preview_never_grants(
    approved: bool, no_preview: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    bus = EventBus()
    mw = ApprovalMiddleware(ApprovalPolicy(ApprovalConfig(default="skip")), bus)
    _bind(mw, ExecutionValidityLatch())
    backend = _GrantClient(mw)
    monkeypatch.setattr(mw, "_guard_calls", backend)
    ran: list[str] = []

    async def request(event: ApprovalRequest) -> None:
        await bus.publish(
            ApprovalResponse(
                request_id=event.request_id, approved=approved, no_preview=no_preview, remember_choice="FOLDER_SESSION"
            )
        )
        await bus.publish(
            ApprovalResponse(request_id=event.request_id, approved=True, remember_choice="FOLDER_WORKDIR")
        )

    async def run() -> None:
        ran.append("ran")

    await bus.subscribe(ApprovalRequest, request)
    try:
        await mw.process(_ctx("read_file", "filesystem.read", {"path": "/outside/report"}), run)
    finally:
        await mw.close()
    allowed = approved and not no_preview
    assert backend.grants == (["FOLDER_SESSION"] if allowed else [])
    assert ran == (["ran"] if allowed else [])
    assert backend.evidence_seen


async def test_sandbox_answer_cannot_change_current_call_approval_mode(monkeypatch: pytest.MonkeyPatch) -> None:
    bus = EventBus()
    mw = ApprovalMiddleware(ApprovalPolicy(ApprovalConfig(default="require")), bus)
    monkeypatch.setattr(mw, "_guard_calls", _GrantClient(mw))
    requests: list[ApprovalRequest] = []
    ran: list[str] = []

    async def request(event: ApprovalRequest) -> None:
        requests.append(event)
        sandbox = event.presentation_kind == "sandbox_read"
        if sandbox:
            mw.set_approval_mode(ApprovalMode.BYPASS)
        await bus.publish(ApprovalResponse(request_id=event.request_id, approved=sandbox))

    async def run() -> None:
        ran.append("ran")

    await bus.subscribe(ApprovalRequest, request)
    try:
        await mw.process(_ctx("read_file", "filesystem.read", {"path": "/outside/report"}), run)
        assert ran == []
        assert len(requests) == 2
        assert mw.approval_mode is ApprovalMode.BYPASS
    finally:
        await mw.close()

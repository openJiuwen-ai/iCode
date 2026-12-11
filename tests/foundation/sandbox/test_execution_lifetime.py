# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Real grant storage and middleware lifetime; kernel enforcement is tested separately."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from chrys.foundation import guard
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import ApprovalRequest, ApprovalResponse
from chrys.foundation.models.execution_validity import ExecutionValidityLatch, PassExecutionBinding
from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
from chrys.service.approval.policy import ApprovalPolicy
from chrys.service.profiles.agents.schema import ApprovalConfig
from icode_sandbox import client, reads
from icode_sandbox.grants import GrantStore
from icode_sandbox.guard import GUARD
from tests.service.agent_middleware.test_approval import _ctx

from .test_event_table import home as home
from .test_event_table import rt as rt


def _middleware(
    runtime: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[ApprovalMiddleware, EventBus, ExecutionValidityLatch]:
    monkeypatch.setattr(client, "_runtime", runtime)
    monkeypatch.setattr(guard, "_current", GUARD)
    bus = EventBus()
    mw = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="skip")),
        bus,
        session_id="lifetime",
        workspace_roots=[str(home / "ws")],
        workspace_cwd=str(home / "ws"),
    )
    latch = ExecutionValidityLatch()
    mw.bind_pass(PassExecutionBinding(validity=latch.validity, pass_handle=latch.pass_handle))
    return mw, bus, latch


@pytest.mark.parametrize("boundary", ["candidate_paths", "write_targets"])
@pytest.mark.parametrize("rebind", [False, True])
async def test_cancelled_path_preparation_cannot_create_an_implicit_mention_grant(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch, boundary: str, rebind: bool
) -> None:
    mw, _bus, latch = _middleware(rt, home, monkeypatch)
    target = home / "other" / "f.txt"
    mw.append_user_message(f"Read @{target}")
    original = getattr(reads, boundary)

    def prepare(kind: str, arguments: Any, cwd: str | None) -> list[str]:
        paths = original(kind, arguments, cwd)
        latch.invalidate("cancelled_during_path_preparation")
        if rebind:
            fresh = ExecutionValidityLatch()
            mw.bind_pass(PassExecutionBinding(validity=fresh.validity, pass_handle=fresh.pass_handle))
        return paths

    monkeypatch.setattr(reads, boundary, prepare)
    ran: list[str] = []

    async def run() -> None:
        ran.append("ran")

    try:
        with pytest.raises(asyncio.CancelledError):
            await mw.process(_ctx("read_file", "filesystem.read", {"path": str(target)}), run)
        assert rt.grants.entries("lifetime", str(home / "ws")) == []
        assert ran == []
        assert not any(d.outcome == "granted" for d in rt.denials)
    finally:
        await mw.close()


@pytest.mark.parametrize("choice", ["", "FOLDER_TURN", "FOLDER_SESSION", "FOLDER_WORKDIR"])
@pytest.mark.parametrize("late", [False, True])
async def test_access_answer_preserves_scopes_and_never_persists_a_late_grant(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch, choice: str, late: bool
) -> None:
    mw, bus, latch = _middleware(rt, home, monkeypatch)
    target = home / "other" / "f.txt"
    seen: list[str] = []
    ran: list[str] = []

    async def reply(request: ApprovalRequest) -> None:
        if late:
            latch.invalidate("steer")
        await bus.publish(ApprovalResponse(request_id=request.request_id, approved=True, remember_choice=choice))

    async def run() -> None:
        seen.extend(g.kind for g in rt.grants.entries("lifetime", str(home / "ws")))
        ran.append("ran")

    await bus.subscribe(ApprovalRequest, reply)
    try:
        if late:
            with pytest.raises(asyncio.CancelledError):
                await mw.process(_ctx("read_file", "filesystem.read", {"path": str(target)}), run)
            assert seen == ran == []
        else:
            await mw.process(_ctx("read_file", "filesystem.read", {"path": str(target)}), run)
            assert seen == [choice.removeprefix("FOLDER_").lower() if choice else "call"]
            assert ran == ["ran"]
        expected = [] if late or not choice else [choice.removeprefix("FOLDER_").lower()]
        assert [g.kind for g in rt.grants.entries("lifetime", str(home / "ws"))] == expected
        persisted = GrantStore(home / "config" / "sandbox").list_persisted()
        assert [g.kind for g in persisted] == (
            [expected[0]] if expected and expected[0] in {"session", "workdir"} else []
        )
        mw.reset()
        assert all(g.kind != "turn" for g in rt.grants.entries("lifetime", str(home / "ws")))
    finally:
        await mw.close()


@pytest.mark.parametrize("choice", ["", "FOLDER_SESSION", "FOLDER_WORKDIR"])
async def test_cancellation_after_accepted_grant_cleans_call_grants_and_keeps_durable_scope(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch, choice: str
) -> None:
    mw, bus, latch = _middleware(rt, home, monkeypatch)
    target = home / "other" / "f.txt"
    original = reads.apply_answer

    def apply(scope: Any, path: str, remember_choice: str, access: str = "read") -> str | None:
        grant_id = original(scope, path, remember_choice, access)
        latch.invalidate("stopped_after_valid_commit")
        return grant_id

    monkeypatch.setattr(reads, "apply_answer", apply)

    async def reply(request: ApprovalRequest) -> None:
        await bus.publish(ApprovalResponse(request_id=request.request_id, approved=True, remember_choice=choice))

    async def run() -> None:
        pytest.fail("tool ran after cancellation")

    await bus.subscribe(ApprovalRequest, reply)
    try:
        with pytest.raises(asyncio.CancelledError):
            await mw.process(_ctx("read_file", "filesystem.read", {"path": str(target)}), run)
        expected = [choice.removeprefix("FOLDER_").lower()] if choice else []
        assert [g.kind for g in rt.grants.entries("lifetime", str(home / "ws"))] == expected
        assert [g.kind for g in GrantStore(home / "config" / "sandbox").list_persisted()] == expected
    finally:
        await mw.close()

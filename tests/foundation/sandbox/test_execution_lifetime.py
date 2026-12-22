# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Real grant storage and middleware lifetime; kernel enforcement is tested separately."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from chrys.foundation import guard
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import ApprovalRequest, ApprovalResponse, SandboxAccessDenied
from chrys.foundation.models.approval_reuse import ReuseChoice
from chrys.foundation.models.execution_validity import ExecutionValidityLatch, PassExecutionBinding
from chrys.foundation.sandbox.process import client, reads
from chrys.foundation.sandbox.process.grants import GrantAccess, GrantStore, GrantStoreBusy
from chrys.foundation.sandbox.process.guard import GUARD
from chrys.foundation.util.lock import FileLock
from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
from chrys.service.approval.policy import ApprovalPolicy
from chrys.service.profiles.agents.schema import ApprovalConfig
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


@pytest.mark.parametrize("boundary", ["candidate_paths", "write_targets", "mentioned_paths"])
@pytest.mark.parametrize("rebind", [False, True])
async def test_cancelled_path_preparation_cannot_create_an_implicit_mention_grant(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch, boundary: str, rebind: bool
) -> None:
    mw, _bus, latch = _middleware(rt, home, monkeypatch)
    target = home / "other" / "f.txt"
    mw.append_user_message(f"Read @{target}")
    original = getattr(reads, boundary)

    def prepare(*args: Any) -> list[str]:
        paths = original(*args)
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


@pytest.mark.parametrize("choice", ["", "EXACT_TURN", "EXACT_SESSION", "EXACT_WORKDIR"])
@pytest.mark.parametrize("late", [False, True])
async def test_access_answer_preserves_scopes_and_never_persists_a_late_grant(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch, choice: ReuseChoice, late: bool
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
            assert seen == [choice.removeprefix("EXACT_").lower() if choice else "call"]
            assert ran == ["ran"]
        expected = [] if late or not choice else [choice.removeprefix("EXACT_").lower()]
        assert [g.kind for g in rt.grants.entries("lifetime", str(home / "ws"))] == expected
        persisted = GrantStore(home / "config" / "sandbox").list_persisted()
        assert [g.kind for g in persisted] == (
            [expected[0]] if expected and expected[0] in {"session", "workdir"} else []
        )
        mw.reset()
        assert all(g.kind != "turn" for g in rt.grants.entries("lifetime", str(home / "ws")))
    finally:
        await mw.close()


@pytest.mark.parametrize("choice", ["", "EXACT_SESSION", "EXACT_WORKDIR"])
async def test_cancellation_after_accepted_grant_cleans_call_grants_and_keeps_durable_scope(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch, choice: ReuseChoice
) -> None:
    mw, bus, latch = _middleware(rt, home, monkeypatch)
    target = home / "other" / "f.txt"
    original = reads.apply_answer

    def apply(scope: Any, path: str, remember_choice: str, access: GrantAccess = "read") -> str | None:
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
        expected = [choice.removeprefix("EXACT_").lower()] if choice else []
        assert [g.kind for g in rt.grants.entries("lifetime", str(home / "ws"))] == expected
        assert [g.kind for g in GrantStore(home / "config" / "sandbox").list_persisted()] == expected
    finally:
        await mw.close()


@pytest.mark.parametrize("cancel", [False, True])
async def test_contended_grant_yields_and_rechecks_the_original_pass(rt, home, monkeypatch, cancel):
    mw, bus, latch = _middleware(rt, home, monkeypatch)
    state = home / "config" / "sandbox"
    state.mkdir(parents=True, exist_ok=True)
    lock = FileLock(state / "workdirs.json.lock")
    original = reads.apply_answer
    events = []

    def resume():
        events.append("released")
        if cancel:
            latch.invalidate("cancelled_while_waiting")
            fresh = ExecutionValidityLatch()
            mw.bind_pass(PassExecutionBinding(validity=fresh.validity, pass_handle=fresh.pass_handle))
        lock.release()

    def apply(*args):
        events.append("attempt")
        try:
            return original(*args)
        except GrantStoreBusy:
            asyncio.get_running_loop().call_soon(resume)
            raise

    async def reply(request):
        await bus.publish(
            ApprovalResponse(request_id=request.request_id, approved=True, remember_choice="EXACT_WORKDIR")
        )

    async def run():
        events.append("ran")

    await bus.subscribe(ApprovalRequest, reply)
    monkeypatch.setattr(reads, "apply_answer", apply)
    ctx = _ctx("read_file", "filesystem.read", {"path": str(home / "other" / "f.txt")})
    try:
        with lock:
            if cancel:
                with pytest.raises(asyncio.CancelledError):
                    await mw.process(ctx, run)
            else:
                await mw.process(ctx, run)
        assert events == ["attempt", "released"] + ([] if cancel else ["attempt", "ran"])
        assert len(GrantStore(state).list_persisted()) == (0 if cancel else 1)
    finally:
        await mw.close()


@pytest.mark.parametrize("choice", ["EXACT_WORKDIR", "EXACT_SESSION"])
@pytest.mark.parametrize("failure", ["read", "write", "busy"])
async def test_failed_remember_reports_error_and_stops_tool(rt, home, monkeypatch, choice, failure):
    mw, bus, _ = _middleware(rt, home, monkeypatch)
    errors = []
    state = home / "config" / "sandbox"
    path = state / ("workdirs.json" if choice == "EXACT_WORKDIR" else "sessions/lifetime.json")
    path.parent.mkdir(parents=True, exist_ok=True)
    if failure == "read":
        path.write_bytes(b'{"grants": [')
    elif failure == "busy":
        from chrys.service.sandbox import process_calls

        monkeypatch.setattr(process_calls, "_GRANT_WAIT_SECONDS", 0)

        def busy(_):
            raise GrantStoreBusy

        monkeypatch.setattr(rt.grants, "_file_lock", busy)
    else:

        def fail_write(*_args):
            raise OSError("simulated full disk")

        monkeypatch.setattr(rt.grants, "_write", fail_write)

    async def reply(request):
        await bus.publish(ApprovalResponse(request_id=request.request_id, approved=True, remember_choice=choice))

    async def observe(event):
        errors.append(event.outcome)

    async def run():
        pytest.fail("approval was not persisted")

    await bus.subscribe(ApprovalRequest, reply)
    await bus.subscribe(SandboxAccessDenied, observe)
    ctx = _ctx("read_file", "filesystem.read", {"path": str(home / "other" / "f.txt")})
    try:
        await mw.process(ctx, run)
        assert "could not save" in ctx.result
        assert errors == ["grant_failed"]
        assert rt.grants.entries("lifetime", str(home / "ws")) == []
        if failure == "read":
            assert path.read_bytes() == b'{"grants": ['
    finally:
        await mw.close()


@pytest.mark.parametrize("outcome", ["timeout", "cancelled", "error", "user"])
async def test_sandbox_distinguishes_unanswered_and_declined(rt, home, monkeypatch, outcome):
    mw, bus, _ = _middleware(rt, home, monkeypatch)
    events = []

    async def reply(request):
        await bus.publish(ApprovalResponse(request_id=request.request_id, approved=False, outcome=outcome))

    async def observe(event):
        events.append(event.outcome)

    async def run():
        pytest.fail("tool ran without approval")

    await bus.subscribe(ApprovalRequest, reply)
    await bus.subscribe(SandboxAccessDenied, observe)
    ctx = _ctx("read_file", "filesystem.read", {"path": str(home / "other" / "f.txt")})
    try:
        await mw.process(ctx, run)
        assert events == ["declined" if outcome == "user" else "refused"]
        assert ("user declined" in ctx.result) == (outcome == "user")
    finally:
        await mw.close()


async def test_mentions_refresh_once_per_batch_and_keep_existing_grants(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from unittest.mock import Mock

    mw, _, _ = _middleware(rt, home, monkeypatch)
    paths = [home / "other" / f"file{i}" for i in range(12)]
    for path in paths:
        path.touch()
    mw.append_user_message("Read " + " ".join(f'@"{p}"' for p in paths))
    refresh = Mock(wraps=rt._refresh_scope)
    monkeypatch.setattr(rt, "_refresh_scope", refresh)

    async def run() -> None:
        assert {g.path for g in rt.grants.entries("lifetime")} == set(map(str, paths))

    try:
        for _ in range(2):
            await mw.process(_ctx("read_file", "filesystem.read", {"path": str(paths[0])}), run)
        # Two scope bindings and at most one refresh for all new mentions.
        assert refresh.call_count <= 3
        assert len(rt.grants.entries("lifetime")) == len(paths)
        mw.end_turn()
        assert rt.grants.entries("lifetime") == []
    finally:
        await mw.close()


async def test_parallel_siblings_only_revoke_their_own_turn_grants(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(client, "_runtime", rt)
    monkeypatch.setattr(guard, "_current", GUARD)
    bus = EventBus()

    def _make_sibling() -> ApprovalMiddleware:
        mw = ApprovalMiddleware(
            ApprovalPolicy(ApprovalConfig(default="skip")),
            bus,
            session_id="shared-session",
            workspace_roots=[str(home / "ws")],
            workspace_cwd=str(home / "ws"),
        )
        latch = ExecutionValidityLatch()
        mw.bind_pass(PassExecutionBinding(validity=latch.validity, pass_handle=latch.pass_handle))
        return mw

    dir_a = home / "other" / "a"
    dir_b = home / "other" / "b"
    dir_a.mkdir(parents=True)
    dir_b.mkdir(parents=True)
    file_a = dir_a / "a.txt"
    file_b = dir_b / "b.txt"
    file_a.write_text("A", encoding="utf-8")
    file_b.write_text("B", encoding="utf-8")

    asked: list[str] = []
    approve_next = True

    async def reply(request: ApprovalRequest) -> None:
        asked.append(request.tool_name)
        await bus.publish(
            ApprovalResponse(
                request_id=request.request_id,
                approved=approve_next,
                remember_choice="EXACT_TURN" if approve_next else "",
            )
        )

    await bus.subscribe(ApprovalRequest, reply)
    mw_a = _make_sibling()
    mw_b = _make_sibling()
    ran: list[str] = []

    async def _run_tag(tag: str) -> None:
        ran.append(tag)

    try:
        await mw_b.process(_ctx("read_file", "filesystem.read", {"path": str(file_b)}), lambda: _run_tag("b1"))
        await mw_a.process(_ctx("read_file", "filesystem.read", {"path": str(file_a)}), lambda: _run_tag("a1"))
        assert len(asked) == 2
        assert ran == ["b1", "a1"]

        # Ending sibling A revokes only A's turn grant; B keeps its turn grant without re-prompting.
        mw_a.end_turn()
        remaining_paths = {g.path for g in rt.grants.entries("shared-session") if g.kind == "turn"}
        assert str(dir_a) not in remaining_paths
        assert str(dir_b) in remaining_paths

        approve_next = False
        await mw_b.process(_ctx("read_file", "filesystem.read", {"path": str(file_b)}), lambda: _run_tag("b2"))
        assert len(asked) == 2
        assert ran == ["b1", "a1", "b2"]

        # Ending sibling B expires B's own turn grant, so a subsequent access prompts and is declined.
        mw_b.end_turn()
        assert [g for g in rt.grants.entries("shared-session") if g.kind == "turn"] == []
        declined_ctx = _ctx("read_file", "filesystem.read", {"path": str(file_b)})
        await mw_b.process(declined_ctx, lambda: _run_tag("b3"))
        assert len(asked) == 3
        assert ran == ["b1", "a1", "b2"]
        assert str(declined_ctx.result).startswith("Error: sandbox:")
    finally:
        await mw_a.close()
        await mw_b.close()


@pytest.mark.parametrize("layout", ["same_dir", "parent_child"])
async def test_parallel_siblings_reuse_shared_and_nested_turn_grants_until_all_finish(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch, layout: str
) -> None:
    monkeypatch.setattr(client, "_runtime", rt)
    monkeypatch.setattr(guard, "_current", GUARD)
    bus = EventBus()

    def _make_sibling(*, can_request: bool = True) -> ApprovalMiddleware:
        mw = ApprovalMiddleware(
            ApprovalPolicy(ApprovalConfig(default="skip")),
            bus,
            session_id="shared-dir-session",
            workspace_roots=[str(home / "ws")],
            workspace_cwd=str(home / "ws"),
            sandbox_can_request=can_request,
        )
        latch = ExecutionValidityLatch()
        mw.bind_pass(PassExecutionBinding(validity=latch.validity, pass_handle=latch.pass_handle))
        return mw

    shared = home / "other" / "shared"
    nested = shared / "sub"
    nested.mkdir(parents=True)
    file_a = shared / "a.txt"
    file_b = (shared / "b.txt") if layout == "same_dir" else (nested / "b.txt")
    file_a.write_text("A", encoding="utf-8")
    file_b.write_text("B", encoding="utf-8")

    asked: list[str] = []
    approve_next = True

    async def reply(request: ApprovalRequest) -> None:
        asked.append(request.tool_name)
        await bus.publish(
            ApprovalResponse(
                request_id=request.request_id,
                approved=approve_next,
                remember_choice="EXACT_TURN" if approve_next else "",
            )
        )

    await bus.subscribe(ApprovalRequest, reply)
    mw_a = _make_sibling()
    mw_b = _make_sibling()
    sub = _make_sibling(can_request=False)
    ran: list[str] = []

    async def _run_tag(tag: str) -> None:
        ran.append(tag)

    try:
        # A grants the shared folder for this turn.
        await mw_a.process(_ctx("read_file", "filesystem.read", {"path": str(file_a)}), lambda: _run_tag("a1"))
        assert len(asked) == 1

        # B and a sub-agent reuse the shared folder without prompting; B claims co-ownership, sub-agent does not.
        approve_next = False
        await mw_b.process(_ctx("read_file", "filesystem.read", {"path": str(file_b)}), lambda: _run_tag("b1"))
        await sub.process(_ctx("read_file", "filesystem.read", {"path": str(file_b)}), lambda: _run_tag("sub1"))
        assert len(asked) == 1
        assert ran == ["a1", "b1", "sub1"]

        # Ending A must keep the shared turn grant alive for B.
        mw_a.end_turn()
        assert len([g for g in rt.grants.entries("shared-dir-session") if g.kind == "turn"]) == 1
        await mw_b.process(_ctx("read_file", "filesystem.read", {"path": str(file_b)}), lambda: _run_tag("b2"))
        assert len(asked) == 1
        assert ran == ["a1", "b1", "sub1", "b2"]

        # Ending B releases the last live owner (sub-agent must not pin it), so the next read prompts and fails.
        mw_b.end_turn()
        assert [g for g in rt.grants.entries("shared-dir-session") if g.kind == "turn"] == []
        declined_ctx = _ctx("read_file", "filesystem.read", {"path": str(file_b)})
        await mw_b.process(declined_ctx, lambda: _run_tag("b3"))
        assert len(asked) == 2
        assert ran == ["a1", "b1", "sub1", "b2"]
        assert str(declined_ctx.result).startswith("Error: sandbox:")
    finally:
        await sub.close()
        await mw_a.close()
        await mw_b.close()

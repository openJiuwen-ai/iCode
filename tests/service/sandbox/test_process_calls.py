# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Unit tests for SandboxToolCalls temporary-grant owner lifecycle."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

from chrys.foundation.sandbox.process.grants import GrantStore
from chrys.service.sandbox.process_calls import SandboxToolCalls


class _StubRuntime:
    def __init__(self, state_dir: Path) -> None:
        self.grants = GrantStore(state_dir)
        self._holders: dict[str, int] = {}

    def hold_scope(self, key: str) -> None:
        self._holders[key] = self._holders.get(key, 0) + 1

    def release_scope(self, key: str) -> None:
        remaining = self._holders.get(key, 0) - 1
        if remaining > 0:
            self._holders[key] = remaining
            return
        self._holders.pop(key, None)
        self.grants.end_turn(key)

    def register_owner(self, scope_key: str, owner: str) -> None:
        self.grants.register_owner(scope_key, owner)

    def deregister_owner(self, scope_key: str, owner: str) -> None:
        self.grants.deregister_owner(scope_key, owner)

    def end_turn(self, scope_key: str, *, owner: str | None = None) -> None:
        self.grants.end_turn(scope_key, owner=owner)


def test_sandbox_tool_calls_close_deregisters_owner_without_revoking_sibling_held_grant(tmp_path: Path) -> None:
    """Closing one middleware keeps grants for live siblings while blocking re-claims from retired owners."""
    rt = _StubRuntime(tmp_path / "grants")
    host_a = cast(Any, SimpleNamespace(session_id="sess-shared", can_request=True))
    host_b = cast(Any, SimpleNamespace(session_id="sess-shared", can_request=True))

    calls_a = SandboxToolCalls(cast(Any, rt), host_a)
    calls_b = SandboxToolCalls(cast(Any, rt), host_b)
    shared_dir = tmp_path / "shared"
    shared_dir.mkdir()

    # Sibling close without end_turn keeps existing grant alive while another holder holds the scope.
    grant_a = rt.grants.add("sess-shared", "turn", str(shared_dir), owner=calls_a._owner_id, access="read")
    closed_owner_a = calls_a._owner_id
    calls_a.close()
    assert rt._holders["sess-shared"] == 1
    assert {g.id for g in rt.grants.entries("sess-shared")} == {grant_a.id}

    # However, an abandoned thread carrying closed_owner_a cannot claim a new grant created by calls_b.
    other_dir = tmp_path / "other"
    other_dir.mkdir()
    grant_b = rt.grants.add("sess-shared", "turn", str(other_dir), owner=calls_b._owner_id, access="write")
    rt.grants.claim_turn_grants("sess-shared", str(other_dir / "f.txt"), owner=closed_owner_a, access="write")
    calls_b.end_turn()
    assert all(g.id != grant_b.id for g in rt.grants.entries("sess-shared"))

    calls_b.close()
    assert rt._holders == {}
    assert rt.grants.entries("sess-shared") == []


def test_sandbox_tool_calls_end_turn_before_close_revokes_owner_grants_while_sibling_holds_scope(
    tmp_path: Path,
) -> None:
    """Explicit end_turn() before close() (as in LoopNodeSession._close) revokes grants despite shared scope."""
    rt = _StubRuntime(tmp_path / "grants")
    main_host = cast(Any, SimpleNamespace(session_id="sess-shared", can_request=True))
    loop_host = cast(Any, SimpleNamespace(session_id="sess-shared", can_request=True))

    main_calls = SandboxToolCalls(cast(Any, rt), main_host)
    loop_calls = SandboxToolCalls(cast(Any, rt), loop_host)

    grant = rt.grants.add("sess-shared", "turn", str(tmp_path / "outside"), owner=loop_calls._owner_id, access="write")
    assert {g.id for g in rt.grants.entries("sess-shared")} == {grant.id}

    loop_calls.end_turn()
    loop_calls.close()
    assert rt._holders["sess-shared"] == 1
    assert rt.grants.entries("sess-shared") == []

    main_calls.close()
    assert rt._holders == {}


def test_sandbox_tool_calls_retired_owner_cannot_reclaim_live_sibling_grant(tmp_path: Path) -> None:
    """An abandoned thread carrying a retired owner id must not pin a live sibling's turn grant."""
    rt = _StubRuntime(tmp_path / "grants")
    host_a = cast(Any, SimpleNamespace(session_id="sess-shared", can_request=True))
    host_b = cast(Any, SimpleNamespace(session_id="sess-shared", can_request=True))

    calls_a = SandboxToolCalls(cast(Any, rt), host_a)
    calls_b = SandboxToolCalls(cast(Any, rt), host_b)
    shared_dir = tmp_path / "shared"
    shared_dir.mkdir()

    retired_owner_b = calls_b._owner_id
    calls_b.end_turn()

    grant_a = rt.grants.add("sess-shared", "turn", str(shared_dir), owner=calls_a._owner_id, access="read")
    assert {g.id for g in rt.grants.entries("sess-shared")} == {grant_a.id}
    # Simulate an abandoned worker thread from calls_b's ended turn touching shared_dir.
    rt.grants.claim_turn_grants("sess-shared", str(shared_dir / "file.txt"), owner=retired_owner_b, access="read")

    # Ending calls_a must immediately revoke grant_a (retired_owner_b did not pin it).
    calls_a.end_turn()
    assert rt.grants.entries("sess-shared") == []

    calls_a.close()
    calls_b.close()

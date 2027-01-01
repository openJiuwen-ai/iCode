# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Pin the extension surface ``initialize`` declares to what the server implements.

A client branches on ``_meta.chrys`` instead of on error codes, so a
declaration that nothing implements and a dispatcher branch that is never
declared are both defects. These tests read the server's own source and
compare the two sides as sets.
"""

from __future__ import annotations

import ast
import inspect

import pytest

from chrys.app.acp import server as server_module
from chrys.app.acp.server import (
    ACP_EXTENSION_API_VERSION,
    ACP_EXTENSION_METHODS,
    ACP_EXTENSION_NOTIFICATIONS,
)


def _server_class_def() -> ast.ClassDef:
    tree = ast.parse(inspect.getsource(server_module))
    for node in ast.walk(tree):
        if isinstance(node, ast.ClassDef) and node.name == "ChrysAcpServer":
            return node
    raise AssertionError("ChrysAcpServer is not defined in its own module")


def _dispatched_methods() -> set[str]:
    """Every ``method == "<literal>"`` compared inside ``ChrysAcpServer._dispatch_ext_method``.

    Calls to the *client's* ``ext_method`` are skipped: those name requests the
    server sends (``chrys/request_input``), not methods it answers.
    """
    methods: set[str] = set()
    for node in ast.walk(_server_class_def()):
        if not isinstance(node, ast.AsyncFunctionDef) or node.name != "_dispatch_ext_method":
            continue
        for compare in ast.walk(node):
            if not isinstance(compare, ast.Compare) or len(compare.ops) != 1:
                continue
            if not isinstance(compare.ops[0], ast.Eq):
                continue
            left, right = compare.left, compare.comparators[0]
            if (
                isinstance(left, ast.Name)
                and left.id == "method"
                and isinstance(right, ast.Constant)
                and isinstance(right.value, str)
            ):
                methods.add(right.value)
    return methods


def _dispatched_notifications() -> set[str]:
    """Every first argument of an ``ext_notification("<literal>", ...)`` call."""
    notifications: set[str] = set()
    for node in ast.walk(ast.parse(inspect.getsource(server_module))):
        if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
            continue
        if node.func.attr != "ext_notification" or not node.args:
            continue
        first = node.args[0]
        if isinstance(first, ast.Constant) and isinstance(first.value, str):
            notifications.add(first.value)
    return notifications


def test_declared_methods_match_the_dispatcher() -> None:
    assert set(ACP_EXTENSION_METHODS) == _dispatched_methods()


def test_declared_notifications_match_what_the_server_sends() -> None:
    assert set(ACP_EXTENSION_NOTIFICATIONS) == _dispatched_notifications()


@pytest.mark.anyio
async def test_initialize_declares_the_extension_surface() -> None:
    server = server_module.ChrysAcpServer(_DeclaringManager(), initial_vision=False)  # type: ignore[arg-type]

    response = await server.initialize(
        protocol_version=1,
        client_capabilities=None,
        client_info=None,
    )

    chrys = response.agent_capabilities.field_meta["chrys"]
    assert chrys["apiVersion"] == ACP_EXTENSION_API_VERSION
    assert chrys["diffMetadata"] is True
    assert set(chrys["methods"]) == set(ACP_EXTENSION_METHODS)
    assert set(chrys["notifications"]) == set(ACP_EXTENSION_NOTIFICATIONS)
    # The request the server sends to the client is not a method it answers.
    assert "chrys/request_input" not in chrys["methods"]


class _DeclaringManager:
    """A manager that refuses any session lookup: ``initialize`` needs none."""

    def get(self, session_id: str) -> None:
        raise AssertionError("initialize must not resolve a session")


@pytest.mark.parametrize("state", ["active", "degraded", "inactive"])
async def test_initialize_reports_the_process_guard(monkeypatch: pytest.MonkeyPatch, state: str) -> None:
    """The client learns whether this server runs under the file-access sandbox."""
    from chrys.foundation import guard

    status = guard.GuardStatus(state=state, requested=True, mechanism="Seatbelt")
    monkeypatch.setattr(guard, "_current", guard._NoGuard(status))
    server = server_module.ChrysAcpServer(_DeclaringManager(), initial_vision=False)  # type: ignore[arg-type]

    response = await server.initialize(protocol_version=1, client_capabilities=None, client_info=None)

    assert response.agent_capabilities.field_meta["chrys"]["sandbox"] == {
        "state": state,
        "requested": True,
        "mechanism": "Seatbelt",
        "reasons": [],
    }


@pytest.mark.anyio
async def test_disabled_guard_still_advertises_sandbox_protocol(monkeypatch):
    from chrys.foundation import guard

    monkeypatch.setattr(guard, "_current", guard._NoGuard())
    server = server_module.ChrysAcpServer(_DeclaringManager(), initial_vision=False)  # type: ignore[arg-type]
    response = await server.initialize(protocol_version=1, client_capabilities=None, client_info=None)
    chrys = response.agent_capabilities.field_meta["chrys"]
    assert chrys["sandbox"] == {"state": "inactive", "requested": False, "mechanism": "", "reasons": []}
    assert "chrys/sandbox_denied" in chrys["notifications"]


@pytest.mark.parametrize(
    "chrys",
    [
        None,
        {"apiVersion": 1, "methods": ["session/preview_rollback", "session/commit_rollback"]},
        {"apiVersion": 2, "methods": ["session/rollback"]},
        {"apiVersion": 2, "methods": ["session/preview_rollback"]},
        {"apiVersion": 2, "methods": ["session/commit_rollback"]},
    ],
)
async def test_missing_rollback_capability_never_falls_back_to_a_write(chrys):
    from unittest.mock import AsyncMock

    from acp import PROTOCOL_VERSION, schema

    from chrys.app.acp.client import SessionExtensions
    from chrys.sdk import RollbackPreview

    hello = schema.InitializeResponse(
        protocolVersion=PROTOCOL_VERSION,
        agentCapabilities=schema.AgentCapabilities(field_meta={"chrys": chrys}),
    )
    agent = AsyncMock()
    session = SessionExtensions(agent, hello, "one")
    assert not session.can_rollback
    with pytest.raises(NotImplementedError):
        await session.preview_rollback(0)
    with pytest.raises(NotImplementedError):
        await session.commit_rollback(RollbackPreview("token", "one", 0, (), (), (), (), False))
    agent.ext_method.assert_not_called()


@pytest.mark.parametrize("opt_in", [True, False, None, "true"])
async def test_mode_receipts_require_explicit_negotiation_and_never_save_defaults(opt_in):
    from acp import PROTOCOL_VERSION, schema

    from chrys.app.acp.client import SessionExtensions
    from chrys.sdk import ApprovalModeResult

    changes = []

    class Manager(_DeclaringManager):
        async def set_approval_mode(self, session_id, mode):
            changes.append((session_id, mode))
            return ApprovalModeResult(session_id=session_id, mode=mode, revision=3, warning_codes=("notice",))

    server = server_module.ChrysAcpServer(Manager(), initial_vision=False)
    hello = await server.initialize(
        protocol_version=PROTOCOL_VERSION,
        client_capabilities=schema.ClientCapabilities(field_meta={"chrys": {"modeResult": opt_in}}),
    )
    client = SessionExtensions(server, hello, "one")
    with pytest.raises(PermissionError):
        await client.set_mode("auto", save_default=True)
    assert changes == []
    receipt = await client.set_mode("manual")
    if opt_in is True:
        assert receipt == ApprovalModeResult(session_id="one", mode="manual", revision=3, warning_codes=("notice",))
    else:
        assert receipt is None
        assert (await server.set_session_mode("auto", "two")).field_meta is None
    assert changes == ([("one", "manual")] if opt_in is True else [("one", "manual"), ("two", "auto")])


@pytest.mark.parametrize("supported", [False, True])
async def test_diff_summary_requires_support_and_rejects_a_changed_detail(supported: bool) -> None:
    from unittest.mock import AsyncMock

    from acp import PROTOCOL_VERSION, schema

    from chrys.app.acp.client import SessionExtensions

    meta = {"apiVersion": 2, "methods": ["session/diff"]}
    if supported:
        meta["diffMetadata"] = True
    hello = schema.InitializeResponse(
        protocolVersion=PROTOCOL_VERSION, agentCapabilities=schema.AgentCapabilities(field_meta={"chrys": meta})
    )
    agent = AsyncMock()
    session = SessionExtensions(agent, hello, "one")
    if not supported:
        with pytest.raises(NotImplementedError):
            await session.diff_summary()
        agent.ext_method.assert_not_called()
        return

    row = {
        "path": "/w/f\tname",
        "relPath": "f",
        "operation": "modify",
        "beforeHash": "a",
        "afterHash": "b",
        "bytesChanged": True,
    }
    agent.ext_method.return_value = {"entries": [row]}
    [entry] = (await session.diff_summary()).all_entries
    agent.ext_method.assert_awaited_once_with("session/diff", {"sessionId": "one", "includeContent": False})
    agent.ext_method.return_value = {
        "entries": [dict(row, afterHash="c", beforeText="old", afterText="new", isBinary=False)]
    }
    with pytest.raises(ValueError, match="Reopen /diff"):
        await session.diff_detail(entry)
    assert agent.ext_method.await_args.args[1]["path"] == row["path"]

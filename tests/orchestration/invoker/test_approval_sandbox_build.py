# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Resolved approval roots and sandbox clients survive the shared build entry."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any
from unittest.mock import create_autospec

import pytest

from chrys.foundation import guard
from chrys.foundation.events.bus import EventBus
from chrys.foundation.models.execution_validity import ExecutionValidityLatch, PassExecutionBinding
from chrys.orchestration.invoker.resources import Conversation, PreparedClosed
from chrys.orchestration.invoker.runtime import ApprovalInputs, create_approval
from chrys.service.approval.policy import ApprovalPolicy
from chrys.service.profiles.agents.schema import ApprovalConfig
from tests.service.agent_middleware.test_approval import _ctx


@pytest.mark.parametrize("can_request", [True, False])
@pytest.mark.parametrize("owner_closed", [False, True])
async def test_shared_build_preserves_resolved_roots_sandbox_policy_and_owned_cleanup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, can_request: bool, owner_closed: bool
) -> None:
    workspace = tmp_path / "workspace"
    archive = tmp_path / "archive"
    workspace.mkdir()
    archive.mkdir()
    calls = create_autospec(guard.ToolCalls, instance=True, spec_set=True)
    backend = create_autospec(guard.Guard, instance=True, spec_set=True)
    hosts: list[guard.ToolCallHost] = []

    def attach(host: guard.ToolCallHost) -> guard.ToolCalls:
        hosts.append(host)
        # The backend sees the final roots when it is constructed, not only later.
        assert host.workspace_roots == [str(workspace.resolve())]
        assert host.can_request is can_request
        return calls

    async def proceed(_context: Any, next_call: Callable[[], Awaitable[None]]) -> None:
        await next_call()

    backend.tool_calls.side_effect = attach
    calls.run.side_effect = proceed
    monkeypatch.setattr(guard, "_current", backend)
    inputs = ApprovalInputs(
        approval_policy=ApprovalPolicy(ApprovalConfig(default="skip")),
        event_bus=EventBus(),
        workspace_roots=[str(workspace / ".." / "workspace")],
        session_archive_read_roots=[archive / ".." / "archive"],
        workspace_cwd=str(workspace),
        sandbox_can_request=can_request,
    )
    original_inputs = inputs.copy()
    owner = Conversation()
    ran: list[bool] = []

    async def execute() -> None:
        ran.append(True)

    try:
        if owner_closed:
            await owner.aclose()
            with pytest.raises(PreparedClosed):
                await create_approval(owner, inputs)
        else:
            approval = await create_approval(owner, inputs)
            assert approval._session_archive_read_roots == [str(archive.resolve())]
            latch = ExecutionValidityLatch()
            approval.bind_pass(PassExecutionBinding(validity=latch.validity, pass_handle=latch.pass_handle))
            await approval.process(_ctx("echo", "context", {}), execute)
            calls.run.assert_awaited_once()
            assert ran == [True]
        assert inputs == original_inputs
        assert len(hosts) == 1
    finally:
        await owner.aclose()
    calls.close.assert_called_once_with()

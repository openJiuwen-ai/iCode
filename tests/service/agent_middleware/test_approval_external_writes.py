# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A file write outside every session folder needs a person, never the judge."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import ApprovalRequest, ApprovalResponse
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.models.workspace import Workspace
from chrys.foundation.tool_kinds import KIND_FILESYSTEM_WRITE
from chrys.kernel.middleware import FunctionInvocationContext
from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
from chrys.service.approval.judge import JudgeVerdict
from chrys.service.approval.policy import ApprovalMode, ApprovalPolicy
from chrys.service.approval.reuse_binding import ApprovalReuseBinding
from chrys.service.profiles.agents.schema import ApprovalConfig
from chrys.service.tools.builtins.filesystem import FilesystemTools
from tests.service.agent_middleware.test_approval import _ctx, _FakeJudge, _Harness
from tests.support.symlinks import directory_link_or_skip


@pytest.mark.parametrize("tool_name", ["write_file", "edit_file"])
@pytest.mark.parametrize("path", ["../outside.txt", "../.env", "../.ssh/id_rsa"])
async def test_external_file_write_requires_a_person_not_the_auto_judge(tmp_path, tool_name: str, path: str) -> None:
    """The judge model cannot authorize a destination outside the workspace."""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    bus = EventBus()
    judge = _FakeJudge(verdict=JudgeVerdict(approved=True, reason="model approved"))
    middleware = ApprovalMiddleware(
        approval_policy=ApprovalPolicy(ApprovalConfig(default="auto")),
        event_bus=bus,
        approval_mode=ApprovalMode.AUTO,
        approval_judge=judge,
        workspace_roots=[str(workspace)],
        workspace_cwd=str(workspace),
    )
    harness = await _Harness.attach(bus)

    task = harness.start(middleware, _ctx(tool_name, KIND_FILESYSTEM_WRITE, {"path": path}))
    request = await harness.next_request()
    assert request.judging is False
    assert judge.called_with is None
    await bus.publish(ApprovalResponse(request_id=request.request_id, approved=True))
    await task
    assert harness.called is True


@pytest.mark.parametrize("tool_name", ["write_file", "edit_file"])
async def test_a_folder_link_out_of_the_workspace_cannot_hide_an_external_write(tmp_path, tool_name: str) -> None:
    """A link inside the workspace that leads outside it is an external write, shown to a person."""
    workspace = tmp_path / "workspace"
    outside = tmp_path / "outside"
    workspace.mkdir()
    outside.mkdir()
    directory_link_or_skip(workspace / "link", outside)
    bus = EventBus()
    judge = _FakeJudge(verdict=JudgeVerdict(approved=True, reason="model approved"))
    middleware = ApprovalMiddleware(
        approval_policy=ApprovalPolicy(ApprovalConfig(default="auto")),
        event_bus=bus,
        approval_mode=ApprovalMode.AUTO,
        approval_judge=judge,
        workspace_roots=[str(workspace)],
        workspace_cwd=str(workspace),
    )
    harness = await _Harness.attach(bus)

    task = harness.start(middleware, _ctx(tool_name, KIND_FILESYSTEM_WRITE, {"path": "link/pwned.txt"}))
    request = await harness.next_request()
    assert request.judging is False
    assert judge.called_with is None
    await bus.publish(ApprovalResponse(request_id=request.request_id, approved=False))
    await task
    assert harness.called is False
    assert not (outside / "pwned.txt").exists()


@pytest.mark.parametrize("tool_name", ["write_file", "edit_file"])
@pytest.mark.parametrize("escape", ["folder_link", "deleted_cwd"])
@pytest.mark.parametrize("with_reuse", [False, True], ids=["one-time-approval", "reuse-binding"])
async def test_an_external_write_the_person_approved_lands_where_it_really_is(
    tmp_path: Path, tool_name: str, escape: str, with_reuse: bool
) -> None:
    """Through the real tools: the judge is not asked, and the approved write lands at the resolved destination."""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    target = outside / "result.txt"
    target.write_text("original", encoding="utf-8")
    if escape == "folder_link":
        directory_link_or_skip(workspace / "link", outside)
        path = "link/result.txt"
    else:
        workspace.rmdir()
        path = str(target)
    runtime = SessionEnvironment.capture("session-a", Workspace.from_cwd(str(tmp_path)))
    runtime = replace(runtime, cwd=str(workspace), platform=replace(runtime.platform, config_dir=tmp_path / "config"))
    tools = FilesystemTools(runtime).tools()
    tool = next(tool for tool in tools if tool.name == tool_name)
    arguments: dict[str, object] = {"path": path}
    if tool_name == "write_file":
        arguments.update(content="changed", overwrite=True)
    else:
        arguments.update(old_string="original", new_string="changed")
    context = FunctionInvocationContext(tool, arguments)
    bus = EventBus()
    judge = _FakeJudge(verdict=JudgeVerdict(approved=True, reason="model approved"))
    middleware = ApprovalMiddleware(
        approval_policy=ApprovalPolicy(ApprovalConfig(default="auto")),
        event_bus=bus,
        approval_mode=ApprovalMode.AUTO,
        approval_judge=judge,
        reuse=ApprovalReuseBinding(runtime, tools) if with_reuse else None,
        workspace_roots=[str(workspace)],
        workspace_cwd=str(workspace),
    )
    requests: list[ApprovalRequest] = []

    async def respond(event: ApprovalRequest) -> None:
        requests.append(event)
        await bus.publish(ApprovalResponse(request_id=event.request_id, approved=True))

    async def execute() -> None:
        context.result = await context.function.invoke(context=context, skip_parsing=True)

    await bus.subscribe(ApprovalRequest, respond)
    try:
        await middleware.process(context, execute)
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, respond)

    assert len(requests) == 1 and requests[0].judging is False
    assert judge.called_with is None
    assert not str(context.result).startswith("Error")
    assert target.read_text(encoding="utf-8") == "changed"

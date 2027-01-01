# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""An approval covers the destination it was given for, not one swapped in later."""

from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import ApprovalRequest, ApprovalResponse
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.models.workspace import Workspace
from chrys.kernel import FunctionTool
from chrys.kernel.middleware import FunctionInvocationContext
from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
from chrys.service.approval.policy import ApprovalMode, ApprovalPolicy
from chrys.service.approval.reuse_binding import ApprovalReuseBinding
from chrys.service.profiles.agents.schema import ApprovalConfig
from chrys.service.tools.approval_targets import file_write_target
from chrys.service.tools.builtins import filesystem
from chrys.service.tools.builtins.filesystem import FilesystemTools
from tests.support.symlinks import symlink_or_skip


def test_write_containment_requires_directory_identity_when_casing_differs(tmp_path):
    root = tmp_path / "Workspace"
    root.mkdir()
    spelling = tmp_path / "workspace"
    same_directory = spelling.exists()
    if not same_directory:
        spelling.mkdir()
    # Missing parents are ordinary new write destinations, so the workspace
    # ancestor is the only existing path we can compare.
    target = file_write_target(str(spelling / "new-parent" / "notes.txt"))
    assert target.is_within([str(root.resolve())]) is same_directory


@pytest.fixture
def setup(tmp_path):
    runtime = SessionEnvironment.capture("session-a", Workspace.from_cwd(str(tmp_path)))
    runtime = replace(runtime, platform=replace(runtime.platform, config_dir=tmp_path / "config"))
    tools = FilesystemTools(runtime).tools()
    return tools, ApprovalReuseBinding(runtime, tools), EventBus(), ApprovalPolicy(ApprovalConfig(default="require"))


@pytest.fixture
def destinations(tmp_path):
    first, second, link = (tmp_path / name for name in ("first", "second", "output"))
    first.mkdir()
    second.mkdir()
    for directory in (first, second):
        (directory / "result.txt").write_text("original", encoding="utf-8")
    symlink_or_skip(link, first, target_is_directory=True)
    return first, second, link


def retarget(link, destination):
    link.unlink()
    symlink_or_skip(link, destination, target_is_directory=True)


def reuse_candidate(binding, context):
    return binding.prepare(context, reusable=True).candidate


def file_context(tools, operation):
    tool = next(tool for tool in tools if tool.name == operation)
    args = {"path": "output/result.txt"}
    if operation == "write_file":
        args.update(content="changed", overwrite=True)
    else:
        args.update(old_string="original", new_string="changed")
    return FunctionInvocationContext(tool, args)


@pytest.mark.parametrize("operation", ["write_file", "edit_file"])
@pytest.mark.parametrize("phase", ["before_call", "match", "approval", "remember", "execution"])
async def test_retargeted_directory_cannot_use_old_file_approval(setup, destinations, monkeypatch, operation, phase):
    tools, binding, bus, policy = setup
    first, second, link = destinations
    context = file_context(tools, operation)
    candidate = reuse_candidate(binding, context)
    assert candidate is not None
    if phase in {"before_call", "match", "execution"}:
        assert await asyncio.to_thread(binding.service.remember, candidate, "EXACT_SESSION")
    if phase == "before_call":
        await asyncio.to_thread(retarget, link, second)
    elif phase in {"match", "remember"}:
        original = binding.service.match if phase == "match" else binding.service.remember

        def changed_match(current):
            result = original(current)
            retarget(link, second)
            return result

        def changed_remember(current, choice):
            result = original(current, choice)
            retarget(link, second)
            return result

        monkeypatch.setattr(binding.service, phase, changed_match if phase == "match" else changed_remember)
    requests = []

    async def respond(event):
        requests.append(event)
        if phase == "approval" and len(requests) == 1:
            await asyncio.to_thread(retarget, link, second)
        await bus.publish(
            ApprovalResponse(
                request_id=event.request_id,
                approved=phase in {"approval", "remember"} and len(requests) == 1,
                remember_choice="EXACT_SESSION",
            )
        )

    async def execute():
        if phase == "execution":
            await asyncio.to_thread(retarget, link, second)
        context.result = await context.function.invoke(context=context, skip_parsing=True)

    middleware = ApprovalMiddleware(policy, bus, reuse=binding)
    await bus.subscribe(ApprovalRequest, respond)
    try:
        await middleware.process(context, execute)
        assert (second / "result.txt").read_text(encoding="utf-8") == "original"
        assert (first / "result.txt").read_text(encoding="utf-8") == "original"
        assert str(context.result).startswith("Error:")
        # A grant still runs, and an approval is still given, for the original
        # destination only: the tool refuses the swapped one instead of asking again.
        assert len(requests) == (0 if phase in {"match", "execution"} else 1)
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, respond)


@pytest.mark.parametrize("operation", ["write_file", "edit_file"])
async def test_stable_directory_alias_reuses_file_approval(setup, destinations, operation):
    tools, binding, bus, policy = setup
    first, second, _ = destinations
    context = file_context(tools, operation)
    candidate = reuse_candidate(binding, context)
    assert candidate is not None
    assert await asyncio.to_thread(binding.service.remember, candidate, "EXACT_SESSION")
    request = AsyncMock(spec=lambda event: None)
    await bus.subscribe(ApprovalRequest, request)
    middleware = ApprovalMiddleware(policy, bus, reuse=binding)

    async def execute():
        context.result = await context.function.invoke(context=context, skip_parsing=True)

    try:
        await middleware.process(context, execute)
        request.assert_not_awaited()
        assert (first / "result.txt").read_text(encoding="utf-8") == "changed"
        assert (second / "result.txt").read_text(encoding="utf-8") == "original"
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, request)


def test_old_unstructured_grants_are_not_adopted(setup, destinations):
    tools, binding, _, _ = setup
    candidate = reuse_candidate(binding, file_context(tools, "write_file"))
    assert candidate is not None
    old = {"id": "old", "scope": "SESSION", "display": "file_paths", "path_resolution": "physical"}
    assert binding.service.session_store.add_many([old])
    assert not binding.service.match(candidate)
    assert binding.service.session_store.load() == [old]
    assert binding.service.remember(candidate, "EXACT_SESSION")
    assert binding.service.match(candidate)


@pytest.mark.parametrize("operation", ["write_file", "edit_file"])
async def test_final_file_symlink_uses_ordinary_approval_without_changing_replace_semantics(setup, tmp_path, operation):
    tools, binding, bus, policy = setup
    target = tmp_path / "target.txt"
    target.write_text("original", encoding="utf-8")
    link = tmp_path / "leaf.txt"
    symlink_or_skip(link, target)
    context = file_context(tools, operation)
    context.arguments["path"] = str(link)
    assert reuse_candidate(binding, context) is None
    requests = []

    async def respond(event):
        requests.append(event)
        await bus.publish(ApprovalResponse(request_id=event.request_id, approved=True, remember_choice="EXACT_SESSION"))

    async def execute():
        context.result = await context.function.invoke(context=context, skip_parsing=True)

    middleware = ApprovalMiddleware(policy, bus, reuse=binding)
    await bus.subscribe(ApprovalRequest, respond)
    try:
        await middleware.process(context, execute)
        assert len(requests) == 1 and not requests[0].reuse_offer
        assert not binding.service.rules()
        assert not link.is_symlink()
        assert link.read_text(encoding="utf-8") == "changed"
        assert target.read_text(encoding="utf-8") == "original"
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, respond)


async def test_opaque_custom_arguments_keep_ordinary_approval(setup):
    _, binding, bus, policy = setup
    context = FunctionInvocationContext(FunctionTool(name="opaque"), {"value": object()})
    middleware = ApprovalMiddleware(policy, bus, reuse=binding)
    called = AsyncMock(spec=lambda: None)

    async def respond(event):
        assert event.reuse_offer is None
        await bus.publish(ApprovalResponse(request_id=event.request_id, approved=True))

    await bus.subscribe(ApprovalRequest, respond)
    try:
        await middleware.process(context, called)
        called.assert_awaited_once()
        assert not binding.service.rules()
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, respond)


@pytest.mark.parametrize("operation", ["write_file", "edit_file"])
@pytest.mark.parametrize("phase", ["approval", "execution"])
@pytest.mark.parametrize("changed_link", ["parent", "leaf"])
async def test_final_symlink_destination_remains_tracked_for_one_time_approval(
    setup, destinations, operation, phase, changed_link
):
    tools, binding, bus, policy = setup
    first, second, link = destinations
    for directory in (first, second):
        (directory / "referent.txt").write_text("original", encoding="utf-8")
        (directory / "result.txt").unlink()
        symlink_or_skip(directory / "result.txt", directory / "referent.txt")
    context = file_context(tools, operation)
    assert reuse_candidate(binding, context) is None
    requests = []

    def change_target():
        if changed_link == "parent":
            retarget(link, second)
        else:
            (first / "result.txt").unlink()
            symlink_or_skip(first / "result.txt", second / "referent.txt")

    async def respond(event):
        requests.append(event)
        if len(requests) == 1 and phase == "approval":
            await asyncio.to_thread(change_target)
        await bus.publish(ApprovalResponse(request_id=event.request_id, approved=len(requests) == 1))

    async def execute():
        if phase == "execution":
            await asyncio.to_thread(change_target)
        context.result = await context.function.invoke(context=context, skip_parsing=True)

    middleware = ApprovalMiddleware(policy, bus, reuse=binding)
    await bus.subscribe(ApprovalRequest, respond)
    try:
        await middleware.process(context, execute)
        assert (first / "result.txt").is_symlink()
        assert (second / "result.txt").is_symlink()
        assert (first / "referent.txt").read_text(encoding="utf-8") == "original"
        assert (second / "referent.txt").read_text(encoding="utf-8") == "original"
        assert len(requests) == 1 and not requests[0].reuse_offer
        assert str(context.result).startswith("Error:")
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, respond)


@pytest.mark.parametrize("link_kind", ["dangling", "looping"])
async def test_unchanged_final_symlink_can_still_be_replaced_once(setup, tmp_path, link_kind):
    tools, binding, bus, policy = setup
    link = tmp_path / "result.txt"
    symlink_or_skip(link, link if link_kind == "looping" else tmp_path / "missing.txt")
    context = file_context(tools, "write_file")
    context.arguments["path"] = str(link)
    requests = []

    async def respond(event):
        requests.append(event)
        await bus.publish(ApprovalResponse(request_id=event.request_id, approved=True, remember_choice="EXACT_SESSION"))

    async def execute():
        context.result = await context.function.invoke(context=context, skip_parsing=True)

    middleware = ApprovalMiddleware(policy, bus, reuse=binding)
    await bus.subscribe(ApprovalRequest, respond)
    try:
        await middleware.process(context, execute)
        assert len(requests) == 1 and not requests[0].reuse_offer
        assert not binding.service.rules()
        assert not link.is_symlink()
        assert link.read_text(encoding="utf-8") == "changed"
        assert not (tmp_path / "missing.txt").exists()
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, respond)


@pytest.mark.parametrize(
    ("path", "reason"),
    [
        ("", "file path must be a non-empty string"),
        ("invalid\0name.txt", "file path contains a NUL character"),
        ("output/result.txt", "Cannot resolve the target during approval"),
    ],
)
async def test_unresolved_write_target_reports_the_error_without_a_request(
    setup, destinations, monkeypatch, path, reason
):
    tools, binding, bus, _ = setup
    first, _, _ = destinations
    context = file_context(tools, "write_file")
    context.arguments["path"] = path

    if path == "output/result.txt":

        def unavailable(path, *, base_cwd=None):
            raise OSError("Cannot resolve the target during approval")

        # Only the approval adapter fails; do not let execution rediscover the file.
        monkeypatch.setattr(filesystem, "file_write_target", unavailable)

    requests = []

    async def respond(event):
        requests.append(event)
        await bus.publish(ApprovalResponse(request_id=event.request_id, approved=True))

    called = AsyncMock(spec=lambda: None)
    policy = ApprovalPolicy(ApprovalConfig(default="auto"))
    middleware = ApprovalMiddleware(policy, bus, reuse=binding)
    await bus.subscribe(ApprovalRequest, respond)
    try:
        await middleware.process(context, called)
        assert not requests
        called.assert_not_awaited()
        assert (first / "result.txt").read_text(encoding="utf-8") == "original"
        assert str(context.result).startswith("Error:")
        assert reason in str(context.result)
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, respond)


@pytest.mark.parametrize("operation", ["write_file", "edit_file"])
@pytest.mark.parametrize(
    "mode, allow, edit_content",
    [(ApprovalMode.AUTO, False, False), (ApprovalMode.AUTO, True, True), (ApprovalMode.BYPASS, True, False)],
)
async def test_external_write_gate_uses_the_frozen_physical_target(tmp_path, operation, mode, allow, edit_content):
    workspace = tmp_path / "workspace"
    external = tmp_path / "external"
    workspace.mkdir()
    external.mkdir()
    destination = external / "result.txt"
    destination.write_text("original", encoding="utf-8")
    symlink_or_skip(workspace / "output", external, target_is_directory=True)

    runtime = SessionEnvironment.capture("session-a", Workspace.from_cwd(str(workspace)))
    runtime = replace(runtime, platform=replace(runtime.platform, config_dir=tmp_path / "config"))
    tools = FilesystemTools(runtime).tools()
    context = file_context(tools, operation)
    binding = ApprovalReuseBinding(runtime, tools)
    existing_grant = reuse_candidate(binding, context)
    assert existing_grant is not None
    assert await asyncio.to_thread(binding.service.remember, existing_grant, "EXACT_SESSION")
    judge = AsyncMock()
    requests = []
    bus = EventBus()
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="auto")),
        bus,
        approval_mode=mode,
        approval_judge=judge,
        workspace_cwd=str(workspace),
        reuse=binding,
    )

    async def respond(event):
        requests.append(event)
        await bus.publish(
            ApprovalResponse(
                request_id=event.request_id,
                approved=allow,
                modified_args={("content" if operation == "write_file" else "new_string"): "edited"}
                if edit_content
                else None,
            )
        )

    async def execute():
        assert requests or mode is ApprovalMode.BYPASS
        context.result = await context.function.invoke(context=context, skip_parsing=True)

    await bus.subscribe(ApprovalRequest, respond)
    try:
        await middleware.process(context, execute)
        if mode is ApprovalMode.AUTO:
            (request,) = requests
            assert request.args["path"] == str(destination.resolve())
            assert request.judging is False
            assert request.human_only is True
            assert request.reuse_offer is None
            assert request.may_fail_unasked is False
        else:
            assert not requests
        judge.evaluate.assert_not_awaited()
        assert destination.read_text(encoding="utf-8") == (
            "edited" if edit_content else "changed" if allow else "original"
        )
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, respond)


async def test_external_symlink_request_shows_entry_and_referent(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    referent = tmp_path / "source.txt"
    referent.write_text("original", encoding="utf-8")
    entry = workspace / "output"
    symlink_or_skip(entry, referent)
    runtime = SessionEnvironment.capture("session-a", Workspace.from_cwd(str(workspace)))
    tool = FilesystemTools(runtime).write_file
    context = FunctionInvocationContext(tool, {"path": "output", "content": "edited", "overwrite": True})
    bus = EventBus()
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="auto")), bus, workspace_roots=[str(workspace)]
    )
    requests = []

    async def respond(event):
        requests.append(event)
        await bus.publish(
            ApprovalResponse(request_id=event.request_id, approved=True, modified_args={"path": str(referent)})
        )

    execute = AsyncMock()
    await bus.subscribe(ApprovalRequest, respond)
    try:
        await middleware.process(context, execute)
        (request,) = requests
        assert request.args["path"] == str(workspace.resolve() / entry.name)
        assert request.file_referent == str(referent.resolve())
        execute.assert_not_awaited()
        assert "request approval again" in str(context.result)
        assert entry.is_symlink()
        assert referent.read_text(encoding="utf-8") == "original"
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, respond)


@pytest.mark.parametrize("decision", ["reject", "approve", "changed_again"])
async def test_whole_file_approval_refreshes_a_changed_source(setup, tmp_path, decision):
    tools, binding, bus, policy = setup
    context = file_context(tools, "write_file")
    target = tmp_path / "notes.md"
    context.arguments["path"] = target.name
    target.write_text("first", encoding="utf-8")
    requests = []
    executed = []

    async def respond(event):
        requests.append(event)
        if len(requests) == 1:
            target.write_text("saved", encoding="utf-8")
        elif decision == "changed_again":
            target.write_text("third", encoding="utf-8")
        await bus.publish(
            ApprovalResponse(
                request_id=event.request_id,
                approved=len(requests) == 1 or decision != "reject",
                reason="Keep my file" if len(requests) == 2 and decision == "reject" else "",
                remember_choice="EXACT_SESSION" if len(requests) == 1 else "",
            )
        )

    async def execute():
        executed.append(True)
        context.result = await context.function.invoke(context=context, skip_parsing=True)

    middleware = ApprovalMiddleware(policy, bus, reuse=binding)
    await bus.subscribe(ApprovalRequest, respond)
    try:
        await middleware.process(context, execute)
        assert (
            target.read_text(encoding="utf-8")
            == {"reject": "saved", "approve": "changed", "changed_again": "third"}[decision]
        )
        assert len(requests) == 2 and requests[0].request_id != requests[1].request_id
        assert requests[1].human_only and requests[1].reuse_offer is None
        (record,) = middleware.drain_decisions()
        assert record["request_id"] == requests[1].request_id
        if decision == "reject":
            assert record["status"] == "user_rejected" and record["reason"] == "Keep my file"
            authorization = json.loads(record["authorization"])
            assert authorization["decision"] == "rejected"
            assert authorization["proposed_action"]["operation"] == "file.overwrite"
        elif decision == "changed_again":
            assert record["status"] == "approval_expired" and "authorization" not in record
        else:
            assert record["status"] == "user_approved"
        assert not binding.service.rules()
        assert len(executed) == (decision == "approve")
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, respond)


@pytest.mark.parametrize("initial", [None, "first"])
async def test_whole_file_approval_rechecks_content_inside_the_write_lock(setup, tmp_path, initial):
    tools, binding, bus, policy = setup
    context = file_context(tools, "write_file")
    target = tmp_path / "notes.md"
    context.arguments["path"] = target.name
    if initial is not None:
        target.write_text(initial, encoding="utf-8")

    async def respond(event):
        await bus.publish(ApprovalResponse(request_id=event.request_id, approved=True))

    async def execute():
        target.write_text("saved", encoding="utf-8")
        context.result = await context.function.invoke(context=context, skip_parsing=True)

    middleware = ApprovalMiddleware(policy, bus, reuse=binding)
    await bus.subscribe(ApprovalRequest, respond)
    try:
        await middleware.process(context, execute)
        assert target.read_text(encoding="utf-8") == "saved"
        assert "changed after approval" in str(context.result)
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, respond)

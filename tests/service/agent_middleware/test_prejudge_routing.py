# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
"""Structured pre-judge middleware decisions without importing optional parsers."""

from __future__ import annotations

import asyncio
import logging
import sys
from pathlib import Path
from types import MappingProxyType
from unittest.mock import AsyncMock, create_autospec

import pytest
from pydantic import BaseModel

from chrys.foundation.config.settings import Settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import ApprovalRequest, ApprovalResponse, ApprovalReviewed, InvocationToolCallResult
from chrys.foundation.models.approval_evidence import InheritedApprovalContext, current_approval_evidence
from chrys.foundation.models.execution_validity import ExecutionValidityLatch, PassExecutionBinding
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.models.workspace import Workspace
from chrys.foundation.tool_kinds import KIND_SHELL, set_tool_kind
from chrys.foundation.tool_result_metadata import TOOL_ERROR_KIND_METADATA_KEY
from chrys.kernel.middleware import FunctionInvocationContext
from chrys.kernel.tools import FunctionTool
from chrys.service.agent_middleware.control import approval as approval_module
from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
from chrys.service.agent_middleware.control.hook_commit import HookCommitMiddleware
from chrys.service.agent_middleware.events.hook_dispatch import apply_before_tool_hooks
from chrys.service.agent_middleware.events.tool_events import ToolEventMiddleware
from chrys.service.approval import prejudge_v2
from chrys.service.approval.judge import ApprovalJudge, JudgeVerdict
from chrys.service.approval.policy import ApprovalMode, ApprovalPolicy
from chrys.service.approval.prejudge_v2 import Matcher, Policy, PreJudgeResult, Route, Rule, load_policy, route
from chrys.service.approval.prejudge_v2.execution import isolated_shell_call
from chrys.service.approval.reuse_binding import ApprovalReuseBinding
from chrys.service.approval.safety_classifier import ShellReviewReason, shell_command_review_reason
from chrys.service.profiles.agents.schema import ApprovalConfig
from chrys.service.tools.builtins.shell import ShellTools
from tests.support.event_capture import capture_events
from tests.support.prejudge import bound_bash_tool, require_grammars, set_fixture_search_path


@pytest.mark.parametrize(
    ("mode", "suggestion", "sandbox", "expected_executions", "expected_requests"),
    [
        ("enforce", Route.ALLOW, False, 1, 0),
        ("enforce", Route.ALLOW, True, 1, 1),
        ("enforce", Route.DEFER, False, 1, 1),
        ("shadow", Route.ALLOW, False, 1, 1),
        ("shadow", Route.DEFER, False, 1, 1),
    ],
)
async def test_shell_allow_and_defer_follow_existing_approval(
    tmp_path, monkeypatch, caplog, mode, suggestion, sandbox, expected_executions, expected_requests
):
    monkeypatch.setattr(approval_module, "load_policy", lambda _: Policy(mode, "pilot", ()))
    monkeypatch.setattr(
        approval_module,
        "route",
        lambda cmd, dialect, policy: PreJudgeResult(suggestion, "test", (), policy.policy_id, "digest"),
    )
    await set_fixture_search_path(monkeypatch, tmp_path)
    tool = bound_bash_tool()
    if sandbox:
        monkeypatch.setattr(tool.bound_instance, "_settings", Settings(sandbox_enabled=True))
    bus = EventBus()
    requests = []

    async def approve(req: ApprovalRequest):
        requests.append(req)
        await bus.publish(ApprovalResponse(request_id=req.request_id, approved=True))

    await bus.subscribe(ApprovalRequest, approve)
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require"), tools=[tool]),
        bus,
        approval_mode=ApprovalMode.MANUAL,
    )
    context = FunctionInvocationContext(tool, {"command": "unknown_tool"})
    executed = 0

    async def execute():
        nonlocal executed
        assert (isolated_shell_call.get() is not None) is (expected_requests == 0)
        executed += 1

    try:
        logger = approval_module._prejudge_logger.name
        with caplog.at_level(logging.INFO, logger=logger):
            await middleware.process(context, execute)
        (prediction,) = [record.getMessage() for record in caplog.records if record.name == logger]
        launch = "none"
        if not sandbox and suggestion is Route.ALLOW:
            launch = "preview" if mode == "shadow" else "prepared"
        assert "matches=none matches_truncated=false" in prediction
        assert f"shell_review=none launch={launch}" in prediction
        assert executed == expected_executions
        assert len(requests) == expected_requests
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, approve)


@pytest.mark.parametrize(
    "outcome", ["launched", "gate_expired", "args_changed", "launch_expired", "sandbox_changed", "cancelled", "failed"]
)
async def test_structured_allow_respects_commit_and_launch_lifetime(tmp_path, monkeypatch, outcome):
    require_grammars("tree_sitter", "tree_sitter_bash")
    command = "printf fixture"
    policy = Policy("enforce", "pilot", (Rule("printf", Matcher("argv_exact", ("printf", "fixture"))),))
    monkeypatch.setattr(approval_module, "load_policy", lambda _: policy)
    await set_fixture_search_path(monkeypatch, tmp_path)
    tool = bound_bash_tool()
    shell = tool.bound_instance
    assert isinstance(shell, ShellTools)
    bus = EventBus()
    requests = await capture_events(bus, ApprovalRequest)
    middleware = ApprovalMiddleware(ApprovalPolicy(ApprovalConfig(default="require"), tools=[tool]), bus)
    latch = ExecutionValidityLatch()
    middleware.bind_pass(PassExecutionBinding(latch.validity))
    commit = HookCommitMiddleware()
    commit.bind_validity(latch.validity)
    context = FunctionInvocationContext(tool, {"command": command, "reason": "fixture"})
    assert not await apply_before_tool_hooks(
        manager=None,
        context=context,
        session_id="fixture",
        profile_name="Code",
        tool_name=tool.name,
        kind=KIND_SHELL,
        call_id="fixture",
        args=context.arguments,
        workspace_cwd=str(tmp_path),
    )

    launch_calls = 0
    seen_binding = None

    async def issue_launch() -> None:
        nonlocal launch_calls
        approved = isolated_shell_call.get()
        if outcome == "sandbox_changed":
            monkeypatch.setattr(shell, "_settings", Settings(sandbox_enabled=True))
            result = await shell.execute(command, "fixture")
            assert "Shell execution path changed after structured approval." in result
            return
        assert approved is not None and approved.claim(shell.shell, command)
        if outcome == "launch_expired":
            latch.invalidate("before shell launch")
        if outcome == "cancelled":
            raise asyncio.CancelledError
        if outcome == "failed":
            raise RuntimeError("fixture failure")
        await approved.require_launch(shell.shell, command)
        launch_calls += 1

    async def commit_then_launch() -> None:
        nonlocal seen_binding
        seen_binding = isolated_shell_call.get()
        assert seen_binding is not None
        assert current_approval_evidence.get() is not None
        if outcome == "gate_expired":
            latch.invalidate("before hook commit")
        if outcome == "args_changed":
            context.arguments["reason"] = "changed after check"
        await commit.process(context, issue_launch)

    try:
        if outcome in {"gate_expired", "launch_expired", "cancelled"}:
            with pytest.raises(asyncio.CancelledError):
                await middleware.process(context, commit_then_launch)
        elif outcome == "failed":
            with pytest.raises(RuntimeError, match="fixture failure"):
                await middleware.process(context, commit_then_launch)
        else:
            await middleware.process(context, commit_then_launch)
        assert launch_calls == (1 if outcome == "launched" else 0)
        if outcome == "args_changed":
            assert context.metadata[approval_module._REJECTION_SOURCE_KEY] == "hook"
        assert [entry["status"] for entry in middleware.drain_decisions()] == (
            ["prejudge_approved"] if outcome == "launched" else []
        )
        assert seen_binding is not None and not seen_binding.active
        assert isolated_shell_call.get() is None
        assert current_approval_evidence.get() is None
        assert not requests
    finally:
        await middleware.close()


async def test_non_shell_tool_never_invokes_prejudge(monkeypatch):
    monkeypatch.setattr(approval_module, "load_policy", lambda _: Policy("enforce", "pilot", ()))

    def forbidden(*args, **kwargs):
        pytest.fail("Non-shell call must not enter pre-judge")

    monkeypatch.setattr(approval_module, "route", forbidden)
    tool = FunctionTool(name="other_tool")
    context = FunctionInvocationContext(tool, {})
    bus = EventBus()
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="skip"), tools=[tool]),
        bus,
    )
    executed = False

    async def execute():
        nonlocal executed
        executed = True

    try:
        await middleware.process(context, execute)
        assert executed
    finally:
        await middleware.close()


async def test_approval_invalidation_source_is_persisted(monkeypatch):
    """Exercise real ApprovalMiddleware before ToolEventMiddleware persistence."""
    monkeypatch.setattr(approval_module, "load_policy", lambda _: Policy("enforce", "pilot", ()))
    bus = EventBus()
    results = await capture_events(bus, InvocationToolCallResult)
    tool = FunctionTool(name="bash")
    set_tool_kind(tool, KIND_SHELL)
    approval = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require"), tools=[tool]),
        bus,
        approval_mode=ApprovalMode.MANUAL,
    )
    event_mw = ToolEventMiddleware(
        bus,
        session_id="test",
        origin=InvocationOrigin("turn", "test", "turn-prejudge", None),
    )
    context = FunctionInvocationContext(tool, {"command": "rm fixture"})
    executed = False

    async def execute():
        nonlocal executed
        executed = True

    monkeypatch.setattr(
        approval_module,
        "route",
        lambda cmd, dialect, policy: PreJudgeResult(Route.DEFER, "unmatched_unit", (), policy.policy_id, "digest"),
    )

    async def reply(request: ApprovalRequest) -> None:
        await bus.publish(
            ApprovalResponse(
                request_id=request.request_id,
                approved=True,
                modified_args={"command": "echo approved"},
            )
        )

    await bus.subscribe(ApprovalRequest, reply)

    async def rewrite_edited_command(**kwargs) -> bool:
        kwargs["context"].arguments["command"] = "echo rewritten"
        return False

    monkeypatch.setattr(approval_module, "apply_before_tool_hooks", rewrite_edited_command)

    try:
        await event_mw.process(context, lambda: approval.process(context, execute))
        assert not executed
        assert len(results) == 1
        assert results[0].metadata[TOOL_ERROR_KIND_METADATA_KEY] == "approval_invalidated"
        assert "approval" not in results[0].metadata
    finally:
        await approval.close()
        await bus.unsubscribe(ApprovalRequest, reply)


class _ShellArgs(BaseModel):
    command: str


@pytest.mark.parametrize(
    "arguments",
    [
        _ShellArgs(command="unknown_tool fixture"),
        MappingProxyType({"command": "unknown_tool fixture"}),
        '{"command": "unknown_tool fixture"}',
    ],
    ids=["pydantic_model", "read_only_mapping", "json_string"],
)
async def test_enforce_defer_reads_non_dict_shell_arguments(monkeypatch, arguments):
    """The route and ordinary approval request see the same command text."""
    monkeypatch.setattr(approval_module, "load_policy", lambda _: Policy("enforce", "pilot", ()))
    routed: list[str] = []

    def defer(cmd, dialect, policy):
        routed.append(cmd)
        return PreJudgeResult(Route.DEFER, "unmatched_unit", (), policy.policy_id, "digest")

    monkeypatch.setattr(approval_module, "route", defer)
    tool = FunctionTool(name="bash")
    set_tool_kind(tool, KIND_SHELL)
    bus = EventBus()
    requests: list[ApprovalRequest] = []

    async def reject(req: ApprovalRequest):
        requests.append(req)
        await bus.publish(ApprovalResponse(request_id=req.request_id, approved=False))

    await bus.subscribe(ApprovalRequest, reject)
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require"), tools=[tool]),
        bus,
        approval_mode=ApprovalMode.MANUAL,
    )
    context = FunctionInvocationContext(tool, arguments)
    executed = False

    async def execute():
        nonlocal executed
        executed = True

    try:
        await middleware.process(context, execute)
        assert routed == ["unknown_tool fixture"]
        assert len(requests) == 1
        assert requests[0].args == {"command": "unknown_tool fixture"}
        assert not executed
        assert context.metadata[approval_module._REJECTION_SOURCE_KEY] == "user"
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, reject)


async def test_enforce_without_command_text_logs_defer_and_asks(monkeypatch, caplog):
    monkeypatch.setattr(approval_module, "load_policy", lambda _: Policy("enforce", "pilot", ()))

    def forbidden(*args, **kwargs):
        pytest.fail("No command text must not be routed")

    monkeypatch.setattr(approval_module, "route", forbidden)
    tool = FunctionTool(name="bash")
    set_tool_kind(tool, KIND_SHELL)
    bus = EventBus()
    requests: list[ApprovalRequest] = []

    async def approve(req: ApprovalRequest):
        requests.append(req)
        await bus.publish(ApprovalResponse(request_id=req.request_id, approved=True))

    await bus.subscribe(ApprovalRequest, approve)
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require"), tools=[tool]),
        bus,
        approval_mode=ApprovalMode.MANUAL,
    )
    context = FunctionInvocationContext(tool, "not json")
    executed = False

    async def execute():
        nonlocal executed
        executed = True

    try:
        with caplog.at_level(logging.INFO, logger=approval_module.__name__ + ".prejudge"):
            await middleware.process(context, execute)
        assert "enforce route=defer reason=no_command_text policy=pilot" in caplog.messages
        assert len(requests) == 1
        assert executed
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, approve)


@pytest.mark.parametrize(
    ("command", "expected_executions", "expected_requests"),
    [
        ("git status", 1, 0),
        ("git 'status'", 1, 0),  # Valid quoted literal still ALLOWs
        ("ls *.py", 0, 1),  # Ordinary syntax review takes precedence over readonly.
        ("rm x", 0, 1),  # Unmatched commands enter ordinary approval
        ("$'rm' x", 0, 1),
        ("$'\\x72m' x", 0, 1),
        ("rm x\n)", 0, 1),
        ("git\\\nstatus", 0, 1),  # Escaped newline is not static argv [git, status]
        ('unsafe_tool -f "pyproject."*', 0, 1),  # Concatenated glob is dynamic
        ("unsafe_tool -f {a,b}.txt", 0, 1),  # Brace expansion is dynamic
        ("echo ~", 1, 0),  # Structured DEFER; legacy readonly approval still applies
    ],
)
async def test_real_parser_yaml_policy_and_approval_integration(
    tmp_path, monkeypatch, command, expected_executions, expected_requests
):
    require_grammars("tree_sitter", "tree_sitter_bash")
    policy_file = tmp_path / "prejudge.yaml"
    policy_file.write_text(
        'schema_version: 1\nmode: "enforce"\npolicy_id: end-to-end\n'
        "rules:\n"
        "  - id: allow-status\n    effect: allow\n    target: command\n"
        "    match:\n      argv_exact: [git, status]\n"
        "  - id: bad-static-glob\n    effect: allow\n    target: command\n"
        '    match:\n      argv_exact: [unsafe_tool, "-f", "pyproject.*"]\n'
        "  - id: bad-brace\n    effect: allow\n    target: command\n"
        '    match:\n      argv_exact: [unsafe_tool, "-f", "{a,b}.txt"]\n'
        "  - id: bad-tilde\n    effect: allow\n    target: command\n"
        '    match:\n      argv_exact: [echo, "~"]\n',
        encoding="utf-8",
    )
    policy = load_policy(policy_file)
    monkeypatch.setattr(approval_module, "load_policy", lambda _: policy)
    await set_fixture_search_path(monkeypatch, tmp_path)
    tool = bound_bash_tool()
    bus = EventBus()
    requests: list[ApprovalRequest] = []

    async def reject(request: ApprovalRequest) -> None:
        requests.append(request)
        await bus.publish(ApprovalResponse(request_id=request.request_id, approved=False))

    await bus.subscribe(ApprovalRequest, reject)
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require"), tools=[tool]),
        bus,
        approval_mode=ApprovalMode.MANUAL,
    )
    context = FunctionInvocationContext(tool, {"command": command})
    executions = 0

    async def execute() -> None:
        nonlocal executions
        executions += 1

    try:
        await middleware.process(context, execute)
        assert executions == expected_executions
        assert len(requests) == expected_requests
        if command == "echo ~":
            assert middleware._decisions[-1]["status"] == "auto_approved"
        if expected_requests:
            assert context.metadata[approval_module._REJECTION_SOURCE_KEY] == "user"
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, reject)


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("matches", [False, True], ids=["unmatched", "matching"])
@pytest.mark.parametrize("path", ["policy-auto", "legacy-readonly", "daa", "auto-judge"])
async def test_decoded_target_requires_approval_in_all_modes(tmp_path, monkeypatch, caplog, mode, matches, path):
    require_grammars("tree_sitter", "tree_sitter_bash")
    executable = "cat" if path == "legacy-readonly" else "review_fixture_tool"
    command = f"{executable} .e'n'v"
    assert shell_command_review_reason(command, shell_name="bash") is ShellReviewReason.SENSITIVE_TARGET
    policy_file = tmp_path / "prejudge.yaml"
    rules = (
        "rules:\n  - id: fixture\n    effect: allow\n    target: command\n"
        f"    match:\n      argv_first: [{executable}]\n"
        if matches
        else "rules: []\n"
    )
    policy_file.write_text(f'schema_version: 1\nmode: "{mode}"\npolicy_id: fixture\n{rules}', encoding="utf-8")
    policy = load_policy(policy_file)
    monkeypatch.setattr(approval_module, "load_policy", lambda _: policy)
    tool = bound_bash_tool()
    context = FunctionInvocationContext(tool, {"command": command, "reason": "Classify an inert test string"})
    require = path in {"legacy-readonly", "daa"}
    config = ApprovalPolicy(
        ApprovalConfig(default="require" if require else "auto", overrides={} if require else {"shell": "auto"}),
        tools=[tool],
    )
    reuse = None
    if path == "daa":
        runtime = SessionEnvironment.capture("decoded-target", Workspace.from_cwd(str(tmp_path)))
        reuse = ApprovalReuseBinding(runtime, [tool])
        prepared = reuse.prepare(context, reusable=True)
        assert prepared.candidate is not None
        assert reuse.service.remember(prepared.candidate, "EXACT_SESSION")
    judge = create_autospec(ApprovalJudge, instance=True) if path == "auto-judge" else None
    if judge is not None:
        judge.evaluate_request.return_value = JudgeVerdict(approved=False, reason="fixture rejection")
    inherited_context = InheritedApprovalContext("workflow_anchor", workflow_anchor_text="fixture anchor")
    bus = EventBus()
    requests = []

    async def answer(request: ApprovalRequest) -> None:
        requests.append(request)
        if judge is None:
            await bus.publish(ApprovalResponse(request_id=request.request_id, approved=False))

    async def reject_review(event: ApprovalReviewed) -> None:
        await bus.publish(ApprovalResponse(request_id=event.request_id, approved=False))

    await bus.subscribe(ApprovalRequest, answer)
    await bus.subscribe(ApprovalReviewed, reject_review)
    middleware = ApprovalMiddleware(
        config,
        bus,
        reuse=reuse,
        approval_judge=judge,
        inherited_context=inherited_context,
        approval_mode=ApprovalMode.AUTO if judge is not None else ApprovalMode.MANUAL,
    )
    execute = AsyncMock(spec=lambda: None)
    try:
        logger = approval_module._prejudge_logger.name
        with caplog.at_level(logging.INFO, logger=logger):
            await middleware.process(context, execute)
        records = [record.getMessage() for record in caplog.records if record.name == logger]
        if mode == "off":
            assert not records
        else:
            (prediction,) = records
            assert f"{mode} route=defer reason=sensitive_target " in prediction
            assert f"policy_candidate={'allow' if matches else 'defer'} decoded_sensitive_target=true" in prediction
            assert "shell_review=sensitive_target launch=none" in prediction
            assert command not in prediction
            assert ".env" not in prediction
        execute.assert_not_awaited()
        (request,) = requests
        assert request.reuse_offer is None
        assert request.judging is (judge is not None)
        if judge is not None:
            judge.evaluate_request.assert_awaited_once()
            (review,) = judge.evaluate_request.await_args.args
            assert review.request_id == request.request_id
            assert review.judge_input.args == context.arguments
            assert review.evidence.inherited_context is inherited_context
        assert current_approval_evidence.get() is None
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, answer)
        await bus.unsubscribe(ApprovalReviewed, reject_review)


@pytest.mark.parametrize(
    "command",
    [
        "ls *.py",
        "ls 2>/dev/null",
        "sort f",
    ],
)
async def test_real_parser_empty_policy_preserves_ordinary_review(tmp_path, monkeypatch, command):
    require_grammars("tree_sitter", "tree_sitter_bash")
    from chrys.service.approval.prejudge_v2 import load_policy

    path = tmp_path / "prejudge.yaml"
    path.write_text(
        'schema_version: 1\nmode: "enforce"\npolicy_id: empty\nrules: []\n',
        encoding="utf-8",
    )
    loaded = load_policy(path)
    assert loaded.rules == ()
    monkeypatch.setattr(approval_module, "load_policy", lambda _: loaded)
    tool = FunctionTool(name="bash")
    set_tool_kind(tool, KIND_SHELL)
    bus = EventBus()
    requests = []

    async def reject(request: ApprovalRequest) -> None:
        requests.append(request)
        await bus.publish(ApprovalResponse(request_id=request.request_id, approved=False))

    await bus.subscribe(ApprovalRequest, reject)
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require"), tools=[tool]),
        bus,
        approval_mode=ApprovalMode.MANUAL,
    )
    context = FunctionInvocationContext(tool, {"command": command})
    executed = False

    async def execute():
        nonlocal executed
        executed = True

    try:
        await middleware.process(context, execute)
        reviewed = command == "ls *.py"
        assert len(requests) == int(reviewed)
        assert executed is not reviewed
        assert middleware._decisions[-1]["status"] == ("user_rejected" if reviewed else "auto_approved")
    finally:
        await middleware.close()


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("matches", [False, True])
@pytest.mark.parametrize("quote", ["'", '"'], ids=["literal", "expansion"])
async def test_literal_dollar_argv_preserves_readonly_approval(tmp_path, monkeypatch, mode, matches, quote):
    require_grammars("tree_sitter", "tree_sitter_bash")
    argv = ("grep", "-F", "$DEMO_TOKEN", "README.md")
    command = f"grep -F {quote}$DEMO_TOKEN{quote} README.md"
    rules = (Rule("grep", Matcher("argv_exact", argv)),) if matches else ()
    policy = Policy(mode, "grep-literal", rules)
    monkeypatch.setattr(approval_module, "load_policy", lambda _: policy)
    result = route(command, "bash", policy)
    literal = quote == "'"
    assert result.sensitive is (mode != "off" and not literal)
    assert result.decoded_sensitive_target is False
    assert (result.route is Route.ALLOW) is (mode != "off" and matches and literal)
    await set_fixture_search_path(monkeypatch, tmp_path)
    tool = bound_bash_tool()
    bus = EventBus()
    requests = []

    async def reject(request: ApprovalRequest) -> None:
        requests.append(request)
        await bus.publish(ApprovalResponse(request_id=request.request_id, approved=False))

    await bus.subscribe(ApprovalRequest, reject)
    middleware = ApprovalMiddleware(ApprovalPolicy(ApprovalConfig(default="require"), tools=[tool]), bus)

    async def issue_if_bound() -> None:
        if (approved := isolated_shell_call.get()) is not None:
            shell = tool.bound_instance
            assert isinstance(shell, ShellTools)
            assert approved.claim(shell.shell, command)
            await approved.require_launch(shell.shell, command)

    execute = AsyncMock(spec=lambda: None, side_effect=issue_if_bound)
    try:
        await middleware.process(FunctionInvocationContext(tool, {"command": command}), execute)
        (decision,) = middleware.drain_decisions()
        if literal:
            execute.assert_awaited_once()
            assert not requests
            assert decision["status"] == ("prejudge_approved" if mode == "enforce" and matches else "auto_approved")
        else:
            execute.assert_not_awaited()
            assert len(requests) == 1
            assert decision["status"] == "user_rejected"
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, reject)


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("matches", [False, True])
@pytest.mark.parametrize(
    ("command", "head", "detected"),
    [
        pytest.param("exec bash -c printenv", "exec", "source", id="followup-exec"),
        pytest.param("exec -a x bash -c printenv", "exec", "source", id="followup-exec-argv0"),
        pytest.param("time printenv", "time", "source", id="followup-time"),
        pytest.param("builtin eval printenv", "builtin", "source", id="followup-builtin"),
        pytest.param("command exec bash -c printenv", "command", "source", id="followup-command-exec"),
        pytest.param("coproc bash -c printenv", "coproc", "unresolved", id="followup-coproc"),
        ("eval 'echo' '$DEMO_TOKEN'", "eval", "source"),
        ("timeout -s TERM 5 bash -c 'echo $DEMO_TOKEN'", "timeout", "source"),
        ("bash --noprofile -c 'echo $DEMO_TOKEN'", "bash", "legacy"),
        ("nice -n 5 /bin/bash -c 'echo $DEMO_TOKEN'", "nice", "source"),
        ("xargs -n1 bash -c 'echo $DEMO_TOKEN'", "xargs", "source"),
        pytest.param("xargs -0 -r -n 1 bash -c 'echo $DEMO_TOKEN'", "xargs", "source", id="xargs-separate"),
        pytest.param("xargs -0rn 1 bash -c 'echo $DEMO_TOKEN'", "xargs", "source", id="xargs-grouped"),
        pytest.param("xargs -0rn1 bash -c 'echo $DEMO_TOKEN'", "xargs", "source", id="xargs-attached"),
        pytest.param(
            "/usr/bin/xargs -0 -n 1 /bin/bash -c 'echo $DEMO_TOKEN'", "/usr/bin/xargs", "source", id="absolute-xargs"
        ),
        pytest.param(
            "/usr/bin/XaRgS -0n1 /bin/BaSh -c 'echo $DEMO_TOKEN'", "/usr/bin/XaRgS", "source", id="absolute-alias"
        ),
        pytest.param("xargs -0n1 BASH -c 'echo $DEMO_TOKEN'", "xargs", "source", id="nested-shell-alias"),
        pytest.param("XARGS \"$GROUP_FLAGS\" BASH -c 'echo $DEMO_TOKEN'", "XARGS", "unresolved", id="dynamic-alias"),
        pytest.param("TIMEOUT 5 XARGS '-I{}' BASH -c 'echo $DEMO_TOKEN'", "TIMEOUT", "unresolved", id="nested-alias"),
        pytest.param("xargs '--replace={}' bash -c 'echo $DEMO_TOKEN'", "xargs", "unresolved", id="xargs-unresolved"),
        pytest.param(
            "xargs \"$GROUP_FLAGS\" bash -c 'echo $DEMO_TOKEN'", "xargs", "unresolved", id="xargs-dynamic-options"
        ),
        pytest.param(
            "timeout 5 xargs '--replace={}' bash -c 'echo $DEMO_TOKEN'",
            "timeout",
            "unresolved",
            id="nested-unresolved",
        ),
        pytest.param("xargs --version", "xargs", "clear", id="xargs-version"),
        pytest.param("xargs -0rn1 grep -F '$DEMO_TOKEN'", "xargs", "clear", id="xargs-literal"),
        pytest.param("exec -a fixture bash -c 'printf fixture'", "exec", "clear", id="exec-benign"),
        pytest.param("/bin/sh -c 'printf fixture'", "/bin/sh", "unresolved", id="sh-uncertified"),
        pytest.param("/bin/sh -c '</dev/null printf fixture'", "/bin/sh", "unresolved", id="sh-redirect-before"),
        pytest.param("timeout 5 /bin/sh -c 'printf fixture'", "timeout", "unresolved", id="sh-wrapped"),
        pytest.param("builtin printenv", "builtin", "clear", id="builtin-no-external-command"),
    ],
)
async def test_carrier_source_sensitivity_is_enforce_only(monkeypatch, caplog, mode, matches, command, head, detected):
    await _assert_carrier_sensitivity(monkeypatch, caplog, mode, matches, command, head, detected)


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("matches", [False, True])
@pytest.mark.parametrize(
    ("command", "head", "detected"),
    [
        pytest.param('echo "$(bash -c printenv)"', "echo", "legacy", id="canonical"),
        pytest.param("echo \"$(/bin/sh -c 'printf fixture')\"", "echo", "unresolved", id="sh-substitution"),
        pytest.param('echo "$(BASH -c printenv)"', "echo", "source", id="case-alias"),
        pytest.param("echo `BASH -c printenv`", "echo", "source", id="backticks"),
        pytest.param("cat <(BASH -c printenv)", "cat", "source", id="process-input"),
        pytest.param('echo "$(xargs -0 bash -c printenv)"', "echo", "source", id="xargs"),
        pytest.param('echo "$(nice bash -c printenv)"', "echo", "source", id="nice"),
        pytest.param('echo "$(eval printenv)"', "echo", "source", id="eval"),
        pytest.param('echo "$(xargs -Z bash -c x)"', "echo", "unresolved", id="unresolved"),
        pytest.param('echo "$( (bash -c printenv) )"', "echo", "unresolved", id="followup-subshell"),
        pytest.param('echo "$({ printenv; })"', "echo", "unresolved", id="followup-braces"),
        pytest.param('echo "$(if true; then bash -c printenv; fi)"', "echo", "unresolved", id="followup-if"),
        pytest.param(
            'echo "$(for i in 1; do xargs -0 bash -c printenv; done)"', "echo", "unresolved", id="followup-for"
        ),
        pytest.param('echo "$(! printenv)"', "echo", "unresolved", id="followup-negation"),
        pytest.param('echo "$(time printenv)"', "echo", "source", id="followup-time"),
        pytest.param('echo "$(x=1 printenv)"', "echo", "source", id="followup-assignment"),
        pytest.param('echo "$( (cat .env) )"', "echo", "unresolved", id="followup-subshell-path"),
        pytest.param('echo "$(xargs -0 bash -c printenv </dev/null)"', "echo", "source", id="redirect-after"),
        pytest.param('echo "$(</dev/null xargs -0 bash -c printenv)"', "echo", "unresolved", id="redirect-before"),
        pytest.param('echo "`xargs -0 bash -c printenv`"', "echo", "source", id="backtick-control"),
        pytest.param('echo "`\\"xargs\\" -0 bash -c printenv`"', "echo", "source", id="backtick-escaped-quotes"),
        pytest.param('echo "$(xargs -n 1 bash -c printenv)"', "echo", "source", id="static-option"),
        pytest.param(
            "echo \"$(xargs -n $(printf '%s' 1) bash -c printenv)\"", "echo", "unresolved", id="substitution-option"
        ),
        pytest.param('echo "$((1 + $(xargs -n 1 bash -c printenv)))"', "echo", "source", id="arithmetic-child"),
    ],
)
async def test_reported_substitution_enforces_approval(monkeypatch, caplog, mode, matches, command, head, detected):
    await _assert_carrier_sensitivity(monkeypatch, caplog, mode, matches, command, head, detected)


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("matches", [False, True], ids=["unmatched", "matching"])
@pytest.mark.parametrize(
    ("command", "head", "detected", "clear_reason"),
    [
        pytest.param("cat .e'n'v *.txt", "cat", "decoded", "dynamic_word", id="literal-before-glob"),
        pytest.param("cat *.txt .e'n'v", "cat", "decoded", "dynamic_word", id="literal-after-glob"),
        pytest.param("cat *.txt", "cat", "clear", "dynamic_word", id="ordinary-glob"),
        pytest.param("(xargs -Z printf fixture); echo 'café'", "xargs", "unresolved", "", id="missing-ast"),
        pytest.param("(echo xargs); echo 'café'", "echo", "clear", "unsupported_input", id="unicode-literal"),
        pytest.param(r"echo $'\''$(xargs -Z printf fixture)", "echo", "unresolved", "", id="argument-substitution"),
        pytest.param(r"echo $'\''$(printf fixture)", "echo", "clear", "dynamic_word", id="ordinary-substitution"),
        pytest.param("""bash -c 'trap "printf fixture" EXIT'""", "bash", "unresolved", "", id="trap-handler"),
        pytest.param("bash -c 'trap -p'", "bash", "clear", "opaque_carrier", id="trap-list"),
    ],
)
async def test_review_p2_dec07_approval(monkeypatch, caplog, mode, matches, command, head, detected, clear_reason):
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, matches, command, head, detected, clear_reason=clear_reason
    )


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("matches", [False, True], ids=["unmatched", "matching"])
@pytest.mark.parametrize(
    ("command", "ordinary_review"),
    [
        pytest.param("<fixture.txt time printf café", None, id="literal"),
        pytest.param('<"$FIXTURE_PATH" time printf café', ShellReviewReason.UNRESOLVED_SYNTAX, id="variable"),
        pytest.param("FIXTURE_MODE=1 <fixture.txt time printf café", None, id="assignment"),
        pytest.param("<fixture.txt FIXTURE_MODE=1 >fixture-output.txt time printf café", None, id="interleaved"),
        pytest.param('<<<"time" time printf café', None, id="here-string"),
        pytest.param("! <fixture.txt time printf café", None, id="negated"),
        pytest.param("<fixture.txt&>fixture-output.txt time printf café", None, id="adjacent-output"),
        pytest.param("<<'FIXTURE' time bash\nprintf café\nFIXTURE\n", None, id="heredoc-leading"),
        pytest.param("time bash <<'FIXTURE'\nprintf café\nFIXTURE\n", None, id="heredoc-trailing"),
        pytest.param("<<-'FIXTURE' time bash\n\tprintf café\n\tFIXTURE\n", None, id="heredoc-tabs-leading"),
        pytest.param("time bash <<-'FIXTURE'\n\tprintf café\n\tFIXTURE\n", None, id="heredoc-tabs-trailing"),
        pytest.param("FIXTURE_MODE=1&>fixture-output.txt time printf café", None, id="assignment-adjacent-output"),
        pytest.param("FIXTURE_MODE=1 &>fixture-output.txt time printf café", None, id="assignment-spaced-output"),
        pytest.param("FIXTURE_MODE=1&>>fixture-output.txt time printf café", None, id="assignment-adjacent-append"),
        pytest.param("FIXTURE_MODE=1 &>>fixture-output.txt time printf café", None, id="assignment-spaced-append"),
    ],
)
async def test_review_p2_leading_redirection_approval(monkeypatch, caplog, mode, matches, command, ordinary_review):
    assert shell_command_review_reason(command, shell_name="bash") is ordinary_review
    await _assert_carrier_sensitivity(monkeypatch, caplog, mode, matches, command, "time", "unresolved")


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("matches", [False, True], ids=["unmatched", "matching"])
@pytest.mark.parametrize(
    ("command", "detected"),
    [
        pytest.param(
            "cat <<'FIXTURE'\n'\nFIXTURE\n<fixture.txt time printf café\n# '\n",
            "unresolved",
            id="first-line-quoted",
        ),
        pytest.param(
            "printf café\ncat <<'FIXTURE'\n'\nFIXTURE\n<fixture.txt time printf café\n# '\n",
            "unresolved",
            id="later-line-quoted",
        ),
        pytest.param(
            "printf café\ncat <<-'FIXTURE'\n\t'\n\tFIXTURE\n<fixture.txt time printf café\n# '\n",
            "unresolved",
            id="later-line-tabs",
        ),
        pytest.param(
            "cat <<'ONE'\nfixture\nONE\ncat <<'FIXTURE'\n'\nFIXTURE\n<fixture.txt time printf café\n# '\n",
            "unresolved",
            id="sequential-quoted",
        ),
        pytest.param(
            "printf café\ncat <<'FIXTURE'\n'\nFIXTURE\nprintf café time\n# '\n",
            "clear",
            id="later-line-no-carrier",
        ),
        pytest.param(
            "printf café\ncat <<'FIXTURE'\n<<'literal' time bash\nFIXTURE\nprintf café",
            "clear",
            id="literal-body-not-command",
        ),
        pytest.param("cat <<FIXTURE\nfixture café\nFIXTURE\nprintf café", "unresolved", id="uncertified-unquoted"),
    ],
)
async def test_review_p2_heredoc_boundary_approval(monkeypatch, caplog, mode, matches, command, detected):
    assert shell_command_review_reason(command, shell_name="bash") is None
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, matches, command, "time", detected, clear_reason="unsupported_input"
    )


@pytest.mark.parametrize("mode", ["shadow", "enforce"])
@pytest.mark.parametrize(
    ("command", "detected"),
    [
        pytest.param(
            "printf first; cat <<'FIXTURE'\ntime bash\nFIXTURE\nprintf last",
            "clear",
            id="literal-carrier-text",
        ),
        pytest.param("cat <<'FIXTURE'\nprintenv\nFIXTURE", "clear", id="literal-printenv-text"),
        pytest.param(
            "cat <<-'FIXTURE'\n\ttime bash\n\tFIXTURE\nprintf last",
            "clear",
            id="literal-carrier-text-with-tabs",
        ),
        pytest.param(
            "cat <<'FIXTURE' | wc\n\"\nFIXTURE\n<fixture.txt time printf marker\n# \"",
            "unresolved",
            id="redirected-carrier-after-body",
        ),
        pytest.param(
            "cat <<'FIXTURE'\n\"\nFIXTURE\n{ bash -c 'printf fixture'; }\n# \"",
            "clear",
            id="certified-compound-command-after-body",
        ),
        pytest.param(
            "bash -o <<'FIXTURE' posix\nfixture\nFIXTURE",
            "unresolved",
            id="interleaved-redirect-with-stdin",
        ),
        pytest.param(
            "bash -o <<'FIXTURE' posix ./fixture.sh\nfixture\nFIXTURE",
            "clear",
            id="interleaved-redirect-with-script",
        ),
        pytest.param(
            "cat <<FIXTURE\nfixture\nFIXTURE\nprintf last",
            "unresolved",
            id="uncertified-expanding-body",
        ),
        pytest.param(
            "cat <<'FIXTURE'\nfixture\nFIXTURE # trailing text\n",
            "unresolved",
            id="uncertified-terminator",
        ),
    ],
)
async def test_partial_ast_heredoc_approval(monkeypatch, caplog, mode, command, detected):
    assert shell_command_review_reason(command, shell_name="bash") is None
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, False, command, "cat", detected, clear_reason="redirected_statement"
    )


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize(
    "command",
    [
        pytest.param("cat >out.txt <<'EOF'\nfixture\nEOF", id="file-then-heredoc"),
        pytest.param("cat 2>/dev/null <<'EOF' | wc\nfixture\nEOF", id="heredoc-pipe"),
        pytest.param("cat >out.txt <<'END-OF-FILE'\nfixture\nEND-OF-FILE", id="redirect-hyphenated"),
        pytest.param("cat >out.txt <<'123'\nfixture\n123", id="redirect-numeric"),
        pytest.param("cat >out.txt <<'file.txt'\nfixture\nfile.txt", id="redirect-dotted"),
        pytest.param("cat >out.txt <<\\EOF\nfixture\nEOF", id="redirect-backslash"),
        pytest.param("cat <<'END-OF-FILE' | wc -l\nfixture\nEND-OF-FILE", id="pipe-hyphenated"),
        pytest.param("cat <<'END-OF-FILE'\nfixture\nEND-OF-FILE", id="plain-hyphenated"),
        pytest.param("cat <<'EOF' | awk '\n{ print $1 }\n'\nfixture data\nEOF", id="multiline-awk"),
        pytest.param("cat <<'EOF' | awk '{ print $1 }'\nfixture data\nEOF", id="single-line-awk"),
        pytest.param("cat <<'EOF' | sed '\ns/data/example/\n'\nfixture data\nEOF", id="multiline-sed"),
        pytest.param("cat <<'EOF' | sed 's/data/example/'\nfixture data\nEOF", id="single-line-sed"),
        pytest.param("cat <<'EOF' && echo \"first\nsecond\"\nfixture data\nEOF", id="multiline-echo"),
        pytest.param("cat <<'EOF' && echo \"first second\"\nfixture data\nEOF", id="single-line-echo"),
    ],
)
async def test_partial_ast_preserves_auto_approval(monkeypatch, caplog, mode, command):
    assert shell_command_review_reason(command, shell_name="bash") is None
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, False, command, "cat", "clear", clear_reason="redirected_statement"
    )


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("quote", ["'", '"'])
@pytest.mark.parametrize("delimiter", ["END OF TEXT", "END;TEXT", "END|TEXT", "END&TEXT", "END-OF-TEXT"])
async def test_fully_quoted_heredoc_delimiters(monkeypatch, caplog, mode, quote, delimiter):
    command = f"cat <<{quote}{delimiter}{quote}\nfixture\n{delimiter}"
    assert shell_command_review_reason(command, shell_name="bash") is None
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, False, command, "cat", "clear", clear_reason="redirected_statement"
    )


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize(
    ("command", "head"),
    [
        ("if command -v git >/dev/null 2>&1; then git status; fi", "command"),
        ("if command -v git >/dev/null 2>&-; then echo ok; fi", "command"),
        ("if command -v git >/dev/null 2>&1; then echo ok; fi", "command"),
        ("if bash ./build.sh <&-; then echo ok; fi", "bash"),
        ("if bash ./build.sh 0<&-; then echo ok; fi", "bash"),
        ("if bash ./build.sh 3<&-; then echo ok; fi", "bash"),
        ("if command -v git >&-; then echo ok; fi", "command"),
        ("if command -v git 12>&-; then echo ok; fi", "command"),
        ("if command -v git >log 0<&-; then echo ok; fi", "command"),
        ("if ! command -v python3 >/dev/null 2>&1; then echo missing; fi", "command"),
        ("if test -f file; then bash ./build.sh 2>build.log; fi", "bash"),
        ("if command -v git; then git status; fi", "command"),
        ("if ! bash ./build.sh >out <<'EOF' 2>&1 # build\nyes\nEOF\nthen echo ok; fi", "bash"),
    ],
)
async def test_conditional_file_redirect_preserves_auto_approval(monkeypatch, caplog, mode, command, head):
    assert shell_command_review_reason(command, shell_name="bash") is None
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, False, command, head, "clear", clear_reason="if_statement"
    )


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("argv", ["command -v git", "bash ./build.sh"])
@pytest.mark.parametrize(
    "redirects",
    [
        "2>& 1>log",
        "2>& 0<&-",
        "2<& 1>log",
        "2>& 1 >log",
        "2>&1 >log",
        "2>& 1 0</dev/null",
        "2>&- 0</dev/null",
        "2>/dev/null 0</dev/null",
        ">log 0<&- 0>&-",
        "2>&- </dev/null",
        "0</dev/null 2>&-",
        "2>&1 0</dev/null",
        "2>&- 0>>log",
    ],
)
async def test_conditional_redirect_chain_preserves_auto_approval(monkeypatch, caplog, mode, argv, redirects):
    command = f"if {argv} {redirects}; then echo ok; fi"
    assert shell_command_review_reason(command, shell_name="bash") is None
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, False, command, argv.split()[0], "clear", clear_reason="if_statement"
    )


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("argv", ["command -v git", "bash ./build.sh", "env LC_ALL=C grep -q ready build.sh"])
@pytest.mark.parametrize("redirect", [">log", "2>&-"])
async def test_standalone_argument_after_redirect_preserves_auto_approval(monkeypatch, caplog, mode, argv, redirect):
    command = f"{argv} {redirect} extra"
    assert shell_command_review_reason(command, shell_name="bash") is None
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, False, command, argv.split()[0], "clear", clear_reason="redirected_statement"
    )


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("argv", ["bash ./build.sh", "env LC_ALL=C bash ./build.sh"])
@pytest.mark.parametrize(
    "template",
    [
        "{} >log --release 2>&1",
        "{} >log 2>&1 --release",
        "{} --release >log 2>&1",
        "{} >log --release",
        "true && {} >log --release 2>&1",
        "printf hello | {} >log --release 2>&1",
        "printf hello | {} 0</dev/null",
    ],
)
async def test_script_arguments_among_redirects_preserve_auto_approval(monkeypatch, caplog, mode, argv, template):
    command = template.format(argv)
    assert shell_command_review_reason(command, shell_name="bash") is None
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, False, command, argv.split()[0], "clear", clear_reason="redirected_statement"
    )


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("argv", ["bash ./build.sh", "env LC_ALL=C bash ./build.sh"])
@pytest.mark.parametrize(
    "layout",
    [
        "--release 2>err",
        "2>err --release",
        "2>err --release >log",
        "--release >log 2>&1",
        ">log --release",
        ">log --release 2>&1",
        ">log 2>&1 --release",
    ],
)
@pytest.mark.parametrize(
    ("template", "reason"),
    [
        ("{} && echo ok", "redirected_statement"),
        ("{} || echo retry", "redirected_statement"),
        ("{} | cat", "redirected_statement"),
        ("if true; then {}; fi", "if_statement"),
        ("if false; then echo skipped; else {}; fi", "if_statement"),
        ("for i in 1; do {}; done", "for_statement"),
        ("while true; do {}; break; done", "while_statement"),
        ("until false; do {}; break; done", "while_statement"),
        ("! {}", "redirected_statement"),
        ("if true; then ! {}; fi", "if_statement"),
        ("for i in 1; do ! {}; done", "for_statement"),
        ("while true; do ! {}; break; done", "while_statement"),
        ("until false; do ! {}; break; done", "while_statement"),
        ("true && ! {}", "redirected_statement"),
        ("false || ! {}", "redirected_statement"),
        ("if {}; then echo ok; fi", "if_statement"),
        ("if false; then :; elif {}; then echo ok; fi", "if_statement"),
        ("while {}; do break; done", "while_statement"),
        ("until {}; do break; done", "while_statement"),
    ],
)
async def test_nested_script_arguments_among_redirects(monkeypatch, caplog, mode, argv, layout, template, reason):
    command = template.format(f"{argv} {layout}")
    assert shell_command_review_reason(command, shell_name="bash") is None
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, False, command, argv.split()[0], "clear", clear_reason=reason
    )


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("argv", ["bash ./build.sh", "env LC_ALL=C bash ./build.sh"])
@pytest.mark.parametrize("redirect", ["2>err", ">log"])
@pytest.mark.parametrize(
    "header",
    ["--release {} <<'EOF'", "{} --release <<'EOF'", "<<'EOF' {} --release", "{} <<'EOF' --release"],
)
async def test_script_arguments_around_quoted_heredoc(monkeypatch, caplog, mode, argv, redirect, header):
    command = f"{argv} {header.format(redirect)}\nhello\nEOF"
    assert shell_command_review_reason(command, shell_name="bash") is None
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, False, command, argv.split()[0], "clear", clear_reason="redirected_statement"
    )


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
async def test_script_condition_with_argument_after_heredoc_redirect(monkeypatch, caplog, mode):
    command = "if bash ./build.sh <<'EOF' >out file\nyes\nEOF\nthen echo ok; fi"
    assert shell_command_review_reason(command, shell_name="bash") is None
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, False, command, "bash", "clear", clear_reason="if_statement"
    )


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("argv", ["command -v git", "bash ./build.sh", "env LC_ALL=C grep -q ready build.sh"])
@pytest.mark.parametrize("gap", [" ", "\n  ", " # check\n  "])
@pytest.mark.parametrize(
    ("template", "reason"),
    [
        ("if test -d . &&{gap}! {} >/dev/null 2>&1; then echo missing; fi", "if_statement"),
        ("if test -d . &&{gap}{} >/dev/null 2>&1; then echo missing; fi", "if_statement"),
        ("if test -d . &&{gap}! {}; then echo missing; fi", "if_statement"),
        ("false ||{gap}! {} >/dev/null 2>&1", "redirected_statement"),
        ("false ||{gap}! {} >/dev/null", "redirected_statement"),
        ("false ||{gap}{} >/dev/null", "redirected_statement"),
        ("true &&{gap}{} 0</dev/null", "redirected_statement"),
        ("false ||{gap}{} >log extra 2>&1", "redirected_statement"),
        ("false ||{gap}! {}", "negated_command"),
        ("true && false ||{gap}! {} 0</dev/null 2>&-", "redirected_statement"),
    ],
)
async def test_final_list_command_preserves_auto_approval(monkeypatch, caplog, mode, argv, gap, template, reason):
    command = template.format(argv, gap=gap)
    if reason == "negated_command" and "#" in gap:
        reason = "comment"
    assert shell_command_review_reason(command, shell_name="bash") is None
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, False, command, argv.split()[0], "clear", clear_reason=reason
    )


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize(
    ("argv", "redirect", "body"),
    [("bash ./build.sh", "2>build.log", "yes"), ("env LC_ALL=C grep -q ready", ">/dev/null", "ready")],
)
@pytest.mark.parametrize("header", ["{file} <<'EOF'", "<<'EOF' {file}", "{file}", "<<'EOF'"])
async def test_conditional_heredoc_and_file_redirect(monkeypatch, caplog, mode, argv, redirect, body, header):
    condition = f"{argv} {header.format(file=redirect)}"
    if "<<" in header:
        condition += f"\n{body}\nEOF"
    command = f"if {condition}\nthen echo ok; fi"
    assert shell_command_review_reason(command, shell_name="bash") is None
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, False, command, argv.split()[0], "clear", clear_reason="if_statement"
    )


@pytest.mark.parametrize(
    ("mode", "stub_ordinary_clear"),
    [
        pytest.param("off", False, id="off"),
        pytest.param("shadow", False, id="shadow"),
        pytest.param("enforce", False, id="enforce"),
        pytest.param("shadow", True, id="shadow-ordinary-clear"),
        pytest.param("enforce", True, id="enforce-ordinary-clear"),
    ],
)
@pytest.mark.parametrize(
    ("command", "head", "reason"),
    [
        pytest.param("(bash ./build.sh) # build", "bash", "comment", id="subshell-comment"),
        pytest.param("(bash ./build.sh) >build.log", "bash", "redirected_statement", id="subshell-redirect"),
        pytest.param("(( mask = 1 << 3 )); echo ready", "echo", "unsupported_punctuation", id="left-shift"),
        pytest.param("echo hello; (( mask <<= 1 ))", "echo", "unsupported_punctuation", id="left-shift-assign"),
    ],
)
async def test_partial_ast_defers_compounds_to_ordinary_review(
    monkeypatch, caplog, mode, stub_ordinary_clear, command, head, reason
):
    # Ordinary approval reviews parentheses even with Pre-Judge off. Also isolate
    # Pre-Judge so an extra prompt cannot be hidden by that existing review.
    assert shell_command_review_reason(command, shell_name="bash") is ShellReviewReason.UNRESOLVED_SYNTAX
    if stub_ordinary_clear:
        monkeypatch.setattr(approval_module, "shell_arg_review_reason", lambda args, *, shell_name: None)
    await _assert_carrier_sensitivity(monkeypatch, caplog, mode, False, command, head, "clear", clear_reason=reason)


@pytest.mark.parametrize("mode", ["shadow", "enforce"])
@pytest.mark.parametrize(
    ("command", "head", "ordinary_review"),
    [
        pytest.param("if bash -s >build.log; then echo done; fi", "bash", None, id="redirect-stdin-shell"),
        pytest.param("if bash 0<&-; then echo ok; fi", "bash", None, id="close-stdin-shell"),
        pytest.param("if bash 0</dev/null; then echo ok; fi", "bash", None, id="redirect-stdin-no-script"),
        pytest.param("false || ! bash 0</dev/null", "bash", None, id="negated-list-stdin"),
        pytest.param("false || # check\n  ! bash 0</dev/null", "bash", None, id="commented-list-stdin"),
        pytest.param("true &&\n  ! command -v git >log extra", "command", None, id="multiline-list-extra-word"),
        pytest.param("true && bash 0</dev/null", "bash", None, id="list-stdin-no-script"),
        pytest.param("printf hello | bash 0</dev/null", "bash", None, id="pipeline-stdin-no-script"),
        pytest.param("! bash <<'EOF' extra\nhi\nEOF", "bash", None, id="negated-heredoc-trailing-word"),
        pytest.param("printf hello | bash <<'EOF' extra\nhi\nEOF", "bash", None, id="pipeline-heredoc-trailing-word"),
        pytest.param("true && bash 0</dev/null extra", "bash", None, id="list-stdin-trailing-word"),
        pytest.param("false || command -v git 2> 0</dev/null", "command", None, id="list-missing-file-target"),
        pytest.param("bash 2>&- extra", "bash", None, id="shell-after-close"),
        pytest.param("bash >log extra 2>&1", "bash", None, id="shell-between-redirects"),
        pytest.param("bash >log 2>&1 extra", "bash", None, id="shell-after-redirects"),
        pytest.param("bash 2>err ./build.sh | cat", "bash", None, id="pipeline-missing-script-before-redirect"),
        pytest.param("for i in 1; do bash 2>err ./build.sh; done", "bash", None, id="loop-missing-script"),
        pytest.param(
            'while true; do env LC_ALL=C bash ./build.sh >"$log" --release; break; done',
            "env",
            ShellReviewReason.UNRESOLVED_SYNTAX,
            id="loop-dynamic-target",
        ),
        pytest.param(
            "until false; do bash ./build.sh 2> 0</dev/null --release; break; done",
            "bash",
            None,
            id="loop-missing-target",
        ),
        pytest.param(
            "if true; then env LC_ALL=C bash >log ./build.sh 2>&1; fi", "env", None, id="branch-missing-script"
        ),
        pytest.param(
            'bash ./build.sh >"$log" --release && echo ok',
            "bash",
            ShellReviewReason.UNRESOLVED_SYNTAX,
            id="list-dynamic-redirect",
        ),
        pytest.param(
            "if false; then echo skipped; else bash ./build.sh 2> 0</dev/null --release; fi",
            "bash",
            None,
            id="branch-missing-target",
        ),
        pytest.param("bash ./build.sh 2> 0</dev/null extra", "bash", None, id="missing-target-before-extra"),
        pytest.param("bash -e 2>&- extra", "bash", None, id="shell-option-after-close"),
        pytest.param("true && ! command -v git >log extra", "command", None, id="negated-list-extra-word"),
        pytest.param("if command -v git 2> 0</dev/null; then echo ok; fi", "command", None, id="missing-file-target"),
        pytest.param("if command -v git 2>& 1>log extra; then echo ok; fi", "command", None, id="extra-after-dup"),
        pytest.param(
            'false || ! command -v git >"$log" 2>&1',
            "command",
            ShellReviewReason.UNRESOLVED_SYNTAX,
            id="negated-list-dynamic",
        ),
        pytest.param("if command -v git >log 0 </dev/null; then echo ok; fi", "command", None, id="separate-zero"),
        pytest.param(
            "if command -v git >log extra 0</dev/null; then echo ok; fi", "command", None, id="extra-before-fd"
        ),
        pytest.param(
            "if command -v git 2>&- 0<$src; then echo ok; fi",
            "command",
            ShellReviewReason.UNRESOLVED_SYNTAX,
            id="dynamic-after-close",
        ),
        pytest.param("if command -v git 2>&- extra; then echo ok; fi", "command", None, id="word-after-close"),
        pytest.param(
            "if command -v git 2>&$fd; then echo ok; fi",
            "command",
            ShellReviewReason.UNRESOLVED_SYNTAX,
            id="dynamic-descriptor",
        ),
        pytest.param("if bash -s <<'EOF' 2>log\nyes\nEOF\nthen echo ok; fi", "bash", None, id="mixed-stdin"),
        pytest.param("if bash ./build.sh >log <<EOF\nyes\nEOF\nthen echo ok; fi", "bash", None, id="mixed-unquoted"),
        pytest.param("! bash 2>err ./build.sh", "bash", None, id="negated-missing-script"),
        pytest.param("while bash -s >log --release; do break; done", "bash", None, id="condition-stdin"),
        pytest.param("if bash ./build.sh 2> 0</dev/null extra; then :; fi", "bash", None, id="condition-no-target"),
        pytest.param("bash ./build.sh 2>err --release <<EOF\nhello\nEOF", "bash", None, id="unverified-heredoc"),
        pytest.param("bash <<'EOF' >out file\nyes\nEOF", "bash", None, id="mixed-missing-script"),
        pytest.param(
            "bash ./build.sh <<'EOF' >\"$log\" file\nyes\nEOF",
            "bash",
            ShellReviewReason.UNRESOLVED_SYNTAX,
            id="mixed-dynamic-target",
        ),
        pytest.param(
            "if bash ./build.sh <<'EOF' >$log\nyes\nEOF\nthen echo ok; fi",
            "bash",
            ShellReviewReason.UNRESOLVED_SYNTAX,
            id="mixed-dynamic",
        ),
        pytest.param("if command -v git >log next; then echo ok; fi", "command", None, id="argument-after-redirect"),
        pytest.param(
            "if command -v git >$log; then echo ok; fi",
            "command",
            ShellReviewReason.UNRESOLVED_SYNTAX,
            id="dynamic-redirect",
        ),
        pytest.param(
            "if command -v git >*.log; then echo ok; fi",
            "command",
            ShellReviewReason.UNRESOLVED_SYNTAX,
            id="glob-redirect",
        ),
        pytest.param("cat >out.txt <<EOF\nfixture\nEOF", "cat", None, id="expanding-after-file"),
        pytest.param("cat >out.txt <<file.txt\nfixture\nfile.txt", "cat", None, id="unquoted-dotted"),
        pytest.param("cat <<\\END OF TEXT\nfixture\nEND OF TEXT", "cat", None, id="escaped-word-with-spaces"),
        pytest.param("cat <<'END|TEXT'\nfixture\nEND|TEXT # extra", "cat", None, id="quoted-inexact-end"),
        pytest.param("cat <<'EOF' |\ncat\nfixture\nEOF", "cat", None, id="unquoted-header-newline"),
        pytest.param(
            "cat <<'EOF' | awk '\n{ print $1 }\n'\nfixture data\nEOF\nbash -s",
            "bash",
            None,
            id="stdin-shell-after-multiline-header",
        ),
        pytest.param(
            "cat >out.txt <<'END-OF-FILE'\nfixture\nEND-OF-FILE # trailing text\n",
            "cat",
            None,
            id="inexact-terminator",
        ),
        pytest.param("cat >out.txt <<'EOF' | bash\nfixture\nEOF", "cat", None, id="heredoc-stdin-shell"),
        pytest.param("(bash -s) >build.log", "bash", ShellReviewReason.UNRESOLVED_SYNTAX, id="subshell-stdin"),
        pytest.param(
            "(( mask = 1 << 3 )); cat <<TAG\nfixture\nTAG",
            "cat",
            ShellReviewReason.UNRESOLVED_SYNTAX,
            id="shift-then-expanding-heredoc",
        ),
    ],
)
async def test_partial_ast_preserves_uncertain_review(monkeypatch, caplog, mode, command, head, ordinary_review):
    assert shell_command_review_reason(command, shell_name="bash") is ordinary_review
    await _assert_carrier_sensitivity(monkeypatch, caplog, mode, False, command, head, "unresolved")


async def test_verified_heredoc_keeps_ordinary_sensitive_target_review(monkeypatch, caplog):
    command = "cat <<'FIXTURE'\n.env\nFIXTURE"
    assert shell_command_review_reason(command, shell_name="bash") is ShellReviewReason.SENSITIVE_TARGET
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, "enforce", False, command, "cat", "clear", clear_reason="redirected_statement"
    )


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("matches", [False, True], ids=["unmatched", "matching"])
@pytest.mark.parametrize(
    ("command", "head", "detected"),
    [
        pytest.param(
            "bash -o <<'FIXTURE' posix\nprintf café\nFIXTURE\n",
            "bash",
            "unresolved",
            id="option-interleaved",
        ),
        pytest.param("bash -o posix <<'FIXTURE'\nprintf café\nFIXTURE\n", "bash", "unresolved", id="option-trailing"),
        pytest.param(
            "time bash -O <<-'FIXTURE' extglob\n\tprintf café\n\tFIXTURE\n",
            "time",
            "unresolved",
            id="wrapped-option-interleaved",
        ),
        pytest.param(
            "time bash -O extglob <<-'FIXTURE'\n\tprintf café\n\tFIXTURE\n",
            "time",
            "unresolved",
            id="wrapped-option-trailing",
        ),
        pytest.param(
            "bash -o <<'FIXTURE' posix ./fixture.sh\nprintf café\nFIXTURE\n",
            "bash",
            "clear",
            id="explicit-script",
        ),
        pytest.param("printf <<'bash' café time\nfixture\nbash\n", "printf", "clear", id="non-carrier"),
    ],
)
async def test_review_p2_heredoc_header_approval(monkeypatch, caplog, mode, matches, command, head, detected):
    assert shell_command_review_reason(command, shell_name="bash") is None
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, matches, command, head, detected, clear_reason="unsupported_input"
    )


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("matches", [False, True])
async def test_plain_arithmetic_follows_ordinary_syntax_review(monkeypatch, caplog, mode, matches):
    command = 'echo "$((1 + 2))"'
    assert shell_command_review_reason(command, shell_name="bash") is ShellReviewReason.UNRESOLVED_SYNTAX
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, matches, command, "echo", "clear", clear_reason="dynamic_word"
    )


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("matches", [False, True], ids=["empty", "matching"])
@pytest.mark.parametrize(
    ("command", "head", "detected"),
    [
        pytest.param("sh <<'EOF'\nprintf fixture\nEOF", "sh", "unresolved", id="sh-heredoc"),
        pytest.param("bash <<'EOF'\nprintf fixture\nEOF", "bash", "unresolved", id="bash-heredoc"),
        pytest.param("sh <<< 'printf fixture'", "sh", "unresolved", id="sh-here-string"),
        pytest.param("bash <<< 'printf fixture'", "bash", "unresolved", id="bash-here-string"),
        pytest.param("printf fixture | sh", "sh", "unresolved", id="sh-pipe"),
        pytest.param("printf fixture | bash", "bash", "unresolved", id="bash-pipe"),
        pytest.param("bash < ./fixture.sh", "bash", "unresolved", id="stdin-redirect"),
        pytest.param("sh -s -- ./fixture.sh", "sh", "unresolved", id="explicit-stdin"),
        pytest.param("bash", "bash", "unresolved", id="no-operand"),
        pytest.param("bash --unknown ./fixture.sh", "bash", "unresolved", id="unknown-option"),
        pytest.param("timeout 5 ash", "timeout", "unresolved", id="wrapped-stdin"),
        pytest.param('echo "$(printf fixture | sh)"', "echo", "unresolved", id="nested-pipe"),
        pytest.param("rbash -c 'printf fixture'", "rbash", "unresolved", id="additional-shell"),
        pytest.param("BusyBox.EXE ASH.EXE", "BusyBox.EXE", "unresolved", id="busybox-ash"),
        pytest.param("busybox --", "busybox", "unresolved", id="unknown-applet"),
        pytest.param('busybox "$FIXTURE_APPLET"', "busybox", "unresolved", id="dynamic-applet"),
        pytest.param("sh ./fixture.sh", "sh", "clear", id="script-file"),
        pytest.param("bash --help", "bash", "clear", id="help"),
        pytest.param("bash -c 'printf fixture'", "bash", "clear", id="bash-ast-positive-control"),
    ],
)
async def test_child_source_input_preserves_approval(monkeypatch, caplog, mode, matches, command, head, detected):
    await _assert_carrier_sensitivity(monkeypatch, caplog, mode, matches, command, head, detected)


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("matches", [False, True], ids=["empty", "matching"])
@pytest.mark.parametrize(
    ("command", "head", "detected"),
    [
        pytest.param("printf fixture | source /dev/stdin", "source", "unresolved", id="source-stdin"),
        pytest.param("printf fixture | . /dev/fd/0", ".", "unresolved", id="dot-fd"),
        pytest.param("source <(printf fixture)", "source", "unresolved", id="source-process"),
        pytest.param("builtin source /dev/stdin", "builtin", "unresolved", id="builtin-source"),
        pytest.param("command -p . -- /proc/1234/fd/0", "command", "unresolved", id="command-dot"),
        pytest.param("bash /proc/1234/fd/0", "bash", "unresolved", id="numeric-fd"),
        pytest.param('source "$FIXTURE_PATH"', "source", "unresolved", id="source-incomplete"),
        pytest.param("nohup /bin/sh", "nohup", "unresolved", id="nohup-stdin"),
        pytest.param("nohup bash -c 'echo $DEMO_TOKEN'", "nohup", "source", id="nohup-positive"),
        pytest.param("setsid -fw -- bash", "setsid", "unresolved", id="setsid-combined"),
        pytest.param("setsid --unknown printf fixture", "setsid", "unresolved", id="setsid-unknown"),
        pytest.param("stdbuf --output=L bash -c 'echo $DEMO_TOKEN'", "stdbuf", "source", id="stdbuf-positive"),
        pytest.param("doas -nuuser -- sh", "doas", "unresolved", id="doas-user"),
        pytest.param("su fixture", "su", "unresolved", id="su-opaque"),
        pytest.param("busybox env sh", "busybox", "unresolved", id="busybox-env"),
        pytest.param("busybox timeout 5 sh", "busybox", "unresolved", id="busybox-timeout"),
        pytest.param("BusyBox.EXE XARGS.EXE sh", "BusyBox.EXE", "unresolved", id="busybox-xargs"),
        pytest.param("busybox nohup sh", "busybox", "unresolved", id="busybox-nohup"),
        pytest.param('busybox nohup "$FIXTURE_COMMAND"', "busybox", "unresolved", id="busybox-incomplete"),
        pytest.param("busybox env", "busybox", "source", id="busybox-environment"),
        pytest.param("source ./fixture.sh", "source", "clear", id="source-file"),
        pytest.param("builtin . ./fixture.sh", "builtin", "clear", id="builtin-dot-file"),
        pytest.param("nohup printf fixture", "nohup", "clear", id="nohup-clear"),
        pytest.param("setsid -fw printf fixture", "setsid", "clear", id="setsid-clear"),
        pytest.param("stdbuf -oL printf fixture", "stdbuf", "clear", id="stdbuf-clear"),
        pytest.param("doas -n -u fixture printf fixture", "doas", "clear", id="doas-clear"),
    ],
)
async def test_stream_source_carrier_preserves_approval(monkeypatch, caplog, mode, matches, command, head, detected):
    await _assert_carrier_sensitivity(monkeypatch, caplog, mode, matches, command, head, detected)


def test_stream_source_carrier_keeps_confirmed_sensitivity():
    require_grammars("tree_sitter", "tree_sitter_bash")
    result = route('source /dev/stdin; echo "$DEMO_TOKEN"', "bash", Policy("enforce", "fixture", ()))
    assert result.route is Route.DEFER
    assert result.reason_code == "sensitive_target"
    assert result.sensitive
    assert result.unresolved_carrier


@pytest.mark.parametrize("command", ["busybox cat fixture.txt", "printf '%s' 'source /dev/stdin'"])
def test_stream_source_carrier_retains_ordinary_policy_match(command):
    require_grammars("tree_sitter", "tree_sitter_bash")
    rule = Rule("fixture", Matcher("argv_first", (command.split()[0],)))
    result = route(command, "bash", Policy("enforce", "fixture", (rule,)))
    assert result.route is Route.ALLOW
    assert not result.sensitive
    assert not result.unresolved_carrier


def test_child_source_input_keeps_confirmed_sensitivity():
    require_grammars("tree_sitter", "tree_sitter_bash")
    result = route('sh -s; echo "$DEMO_TOKEN"', "bash", Policy("enforce", "fixture", ()))
    assert result.route is Route.DEFER
    assert result.reason_code == "sensitive_target"
    assert result.sensitive
    assert result.unresolved_carrier


@pytest.mark.parametrize("command", ["busybox cat fixture.txt", "printf '%s' 'busybox sh'"])
def test_child_source_input_keeps_non_shell_matching(command):
    require_grammars("tree_sitter", "tree_sitter_bash")
    rule = Rule("fixture", Matcher("argv_first", (command.split()[0],)))
    result = route(command, "bash", Policy("enforce", "fixture", (rule,)))
    assert result.route is Route.ALLOW
    assert not result.sensitive
    assert not result.unresolved_carrier


@pytest.mark.parametrize("command", ["(printf fixture)", "{ printf fixture; }"])
def test_top_level_compound_with_certified_commands_still_matches_policy(command):
    require_grammars("tree_sitter", "tree_sitter_bash")
    rules = (Rule("fixture", Matcher("argv_exact", ("printf", "fixture"))),)
    result = route(command, "bash", Policy("enforce", "fixture", rules))
    assert result.route is Route.ALLOW
    assert not result.unresolved_carrier


def test_substitution_uncertainty_preserves_decoded_sensitive_target():
    require_grammars("tree_sitter", "tree_sitter_bash")
    result = route("""echo "$(xargs -Z bash -c x)"; cat .e'n'v""", "bash", Policy("enforce", "fixture", ()))
    assert result.route is Route.DEFER
    assert result.reason_code == "sensitive_target"
    assert result.sensitive
    assert result.decoded_sensitive_target
    assert result.unresolved_carrier


@pytest.mark.skipif(sys.platform != "darwin", reason="requires the native macOS system xargs filesystem")
@pytest.mark.parametrize("case_alias", [False, True], ids=["canonical", "case-alias"])
async def test_macos_xargs_case_alias_requires_approval(monkeypatch, caplog, case_alias):
    canonical = Path("/usr/bin/xargs")
    alias = canonical.with_name("XARGS")
    assert await asyncio.to_thread(canonical.is_file)
    if not await asyncio.to_thread(alias.exists):
        pytest.skip("The macOS system xargs volume does not resolve a differently cased filename")
    assert await asyncio.to_thread(canonical.samefile, alias)
    head = str(alias if case_alias else canonical)
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, "enforce", False, f"{head} -0n1 /bin/bash -c 'echo $DEMO_TOKEN'", head, "source"
    )


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("matches", [False, True], ids=["unmatched", "matching"])
@pytest.mark.parametrize(
    ("command", "head", "detected"),
    [
        pytest.param("bash -c - 'printenv PR_DEC03_FIXTURE'", "bash", "source", id="dash"),
        pytest.param("bash -c -- 'printenv PR_DEC03_FIXTURE'", "bash", "source", id="double-dash"),
        pytest.param("bash -c + -o posix 'printenv PR_DEC04_FIXTURE'", "bash", "source", id="plus-options"),
        pytest.param(
            "bash + -c 'printf fixture' 'printenv PR_DEC04_FIXTURE'",
            "bash",
            "clear",
            id="plus-options-positional",
        ),
        pytest.param("bash -co posix + 'printenv PR_DEC03_FIXTURE'", "bash", "source", id="group-value"),
        pytest.param("timeout 5 bash -c - 'printenv PR_DEC03_FIXTURE'", "timeout", "source", id="wrapped"),
        pytest.param("echo \"$(bash -c - 'printenv PR_DEC03_FIXTURE')\"", "echo", "source", id="nested"),
        pytest.param("bash -c -", "bash", "unresolved", id="missing"),
        pytest.param('bash -c - "$FIXTURE_COMMAND"', "bash", "unresolved", id="dynamic"),
        pytest.param("bash -c - 'printf fixture' 'printenv PR_DEC03_FIXTURE'", "bash", "clear", id="positional"),
    ],
)
async def test_review_p2_bash_command_approval(monkeypatch, caplog, mode, matches, command, head, detected):
    await _assert_carrier_sensitivity(monkeypatch, caplog, mode, matches, command, head, detected)


@pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
@pytest.mark.parametrize("matches", [False, True], ids=["unmatched", "matching"])
@pytest.mark.parametrize(
    ("command", "head", "detected"),
    [
        pytest.param("busybox printenv", "busybox", "source", id="all"),
        pytest.param(
            "/usr/bin/BusyBox.EXE PRINTENV.EXE PR_DEC03_FIXTURE", "/usr/bin/BusyBox.EXE", "source", id="alias"
        ),
        pytest.param("timeout 5 busybox printenv PR_DEC03_FIXTURE", "timeout", "source", id="wrapped"),
        pytest.param('echo "$(busybox printenv PR_DEC03_FIXTURE)"', "echo", "source", id="nested"),
        pytest.param('busybox printenv "$FIXTURE_VARIABLE"', "busybox", "source_unresolved", id="partial"),
        pytest.param("busybox --unknown printenv", "busybox", "unresolved", id="unknown"),
        pytest.param('busybox "$FIXTURE_APPLET"', "busybox", "unresolved", id="dynamic"),
    ],
)
async def test_review_p2_busybox_environment_approval(monkeypatch, caplog, mode, matches, command, head, detected):
    await _assert_carrier_sensitivity(
        monkeypatch,
        caplog,
        mode,
        matches,
        command,
        head,
        detected.removesuffix("_unresolved"),
        additional_uncertainty=detected == "source_unresolved",
    )


@pytest.mark.parametrize(
    "command",
    ["bash -c - 'printenv PR_DEC03_FIXTURE'", "busybox printenv PR_DEC03_FIXTURE"],
    ids=["bash", "busybox"],
)
async def test_review_p2_sensitive_carriers_override_readonly_and_remembered_grants(tmp_path, monkeypatch, command):
    require_grammars("tree_sitter", "tree_sitter_bash")
    monkeypatch.setattr(approval_module, "load_policy", lambda _: Policy("enforce", "fixture", ()))
    tool = bound_bash_tool()
    context = FunctionInvocationContext(tool, {"command": command, "reason": "Inspect a synthetic fixture command"})
    runtime = SessionEnvironment.capture("p2-sensitive", Workspace.from_cwd(str(tmp_path)))
    reuse = ApprovalReuseBinding(runtime, [tool])
    candidate = reuse.prepare(context, reusable=True).candidate
    assert candidate is not None and reuse.service.remember(candidate, "EXACT_SESSION")
    bus = EventBus()
    requests = []

    async def reject(request: ApprovalRequest) -> None:
        requests.append(request)
        await bus.publish(ApprovalResponse(request_id=request.request_id, approved=False))

    await bus.subscribe(ApprovalRequest, reject)
    middleware = ApprovalMiddleware(ApprovalPolicy(ApprovalConfig(default="require"), tools=[tool]), bus, reuse=reuse)
    execute = AsyncMock(spec=lambda: None)
    try:
        from chrys.service.tools.builtins import shell_filter

        readonly = create_autospec(shell_filter.is_safe_readonly_command, return_value=True)
        monkeypatch.setattr(shell_filter, "is_safe_readonly_command", readonly)
        await middleware.process(context, execute)
        readonly.assert_not_called()
        execute.assert_not_awaited()
        (request,) = requests
        assert request.reuse_offer is None
        (decision,) = middleware.drain_decisions()
        assert decision["status"] == "user_rejected"
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, reject)


async def _assert_carrier_sensitivity(
    monkeypatch,
    caplog,
    mode,
    matches,
    command,
    head,
    detected,
    *,
    clear_reason="opaque_carrier",
    additional_uncertainty=False,
):
    require_grammars("tree_sitter", "tree_sitter_bash")
    rules = (Rule("carrier", Matcher("argv_first", (head,))),) if matches else ()
    policy = Policy(mode, "carrier-policy", rules)
    monkeypatch.setattr(approval_module, "load_policy", lambda _: policy)
    observed = route(command, "bash", policy)
    unresolved = additional_uncertainty or detected == "unresolved"
    ordinary_review = approval_module.shell_arg_review_reason({"command": command}, shell_name="bash")
    if detected == "legacy":
        assert ordinary_review is ShellReviewReason.SENSITIVE_TARGET

    tool = bound_bash_tool()
    bus = EventBus()
    requests = []

    async def reject(request: ApprovalRequest) -> None:
        requests.append(request)
        await bus.publish(ApprovalResponse(request_id=request.request_id, approved=False))

    await bus.subscribe(ApprovalRequest, reject)
    config = ApprovalConfig(default="auto", overrides={"shell": "auto"})
    middleware = ApprovalMiddleware(ApprovalPolicy(config, tools=[tool]), bus)
    execute = AsyncMock(spec=lambda: None)
    try:
        with caplog.at_level(logging.INFO, logger=approval_module._prejudge_logger.name):
            await middleware.process(FunctionInvocationContext(tool, {"command": command}), execute)
        if ordinary_review is not None or (mode == "enforce" and detected != "clear"):
            assert len(requests) == 1, (observed.reason_code, execute.await_count)
            (decision,) = middleware.drain_decisions()
            assert decision["status"] == "user_rejected"
            execute.assert_not_awaited()
        else:
            assert not requests
            assert not middleware.drain_decisions()
            execute.assert_awaited_once()
        if mode != "off":
            reason = {"unresolved": "unresolved_carrier", "clear": clear_reason}.get(detected, "sensitive_target")
            if ordinary_review is ShellReviewReason.SENSITIVE_TARGET:
                reason = "sensitive_target"
            assert f"{mode} route=defer reason={reason}" in caplog.text
            assert f"decoded_sensitive_target={str(detected == 'decoded').lower()}" in caplog.text
            assert f"unresolved_carrier={str(unresolved).lower()}" in caplog.text
            effective_review = ordinary_review
            if mode == "enforce":
                if observed.sensitive:
                    effective_review = ShellReviewReason.SENSITIVE_TARGET
                elif unresolved and ordinary_review is None:
                    effective_review = ShellReviewReason.UNRESOLVED_SYNTAX
            assert f"shell_review={effective_review or 'none'} launch=none" in caplog.text
            assert command not in caplog.text
    finally:
        await middleware.close()

    assert observed.route is Route.DEFER
    assert observed.policy_candidate is Route.DEFER
    assert observed.sensitive is (mode != "off" and detected in {"decoded", "source", "legacy"})
    assert observed.decoded_sensitive_target is (mode != "off" and detected == "decoded")
    assert observed.unresolved_carrier is (mode != "off" and unresolved)


@pytest.mark.parametrize(
    "command",
    [
        "rm x",
        "printf fixture | sh",
        "printf fixture | source /dev/stdin",
        "bash -c - 'printenv PR_DEC03_FIXTURE'",
        "busybox printenv PR_DEC03_FIXTURE",
        '<"$FIXTURE_PATH" time printf café',
        "FIXTURE_MODE=1 <fixture.txt time printf café",
        "<fixture.txt FIXTURE_MODE=1 >fixture-output.txt time printf café",
        '<<<"time" time printf café',
        "! <fixture.txt time printf café",
        "<fixture.txt&>fixture-output.txt time printf café",
    ],
    ids=[
        "existing",
        "child_source_input",
        "stream_source_carrier",
        "review_p2_bash",
        "review_p2_busybox",
        "leading_redirection_variable",
        "leading_redirection_assignment",
        "leading_redirection_interleaved",
        "leading_redirection_here_string",
        "leading_redirection_negated",
        "leading_redirection_adjacent_output",
    ],
)
async def test_bypass_skips_invalid_policy_loading_and_shadow(monkeypatch, caplog, command):
    def forbidden_loader(_):
        pytest.fail("BYPASS must not load a policy it will never evaluate")

    monkeypatch.setattr(approval_module, "load_policy", forbidden_loader)
    monkeypatch.setattr(
        approval_module,
        "route",
        lambda *a, **kw: pytest.fail("BYPASS must not route or shadow-log"),
    )
    bus = EventBus()
    tool = FunctionTool(name="bash")
    set_tool_kind(tool, KIND_SHELL)
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require"), tools=[tool]),
        bus,
        approval_mode=ApprovalMode.BYPASS,
    )
    executed = False

    async def execute():
        nonlocal executed
        executed = True

    try:
        with caplog.at_level(logging.INFO, logger=approval_module._prejudge_logger.name):
            await middleware.process(FunctionInvocationContext(tool, {"command": command}), execute)
        assert executed
        assert "shadow route=" not in caplog.text
    finally:
        await middleware.close()


async def test_session_policy_snapshot_shared_by_middleware_instances(monkeypatch):
    calls = []
    version = ["v1"]

    def load(_):
        calls.append(True)
        return Policy("enforce", version[0], ())

    monkeypatch.setattr(approval_module, "load_policy", load)
    bus = EventBus()
    policy = ApprovalPolicy(ApprovalConfig(default="require"))
    first = ApprovalMiddleware(policy, bus)
    # A later on-disk edit would produce v2 on reload. The next sub-agent
    # middleware must instead see the same session snapshot as the main agent.
    version[0] = "v2"
    second = ApprovalMiddleware(policy, bus)
    try:
        assert len(calls) == 1
        assert first._prejudge is second._prejudge
        assert second._prejudge.policy_id == "v1"
    finally:
        await first.close()
        await second.close()


async def test_bypass_to_manual_lazily_loads_one_session_snapshot(monkeypatch):
    calls = []

    def load(_, *, report_shadow_failure=False):
        assert report_shadow_failure
        calls.append(True)
        return Policy("enforce", "switch", ())

    monkeypatch.setattr(approval_module, "load_policy", load)
    bus = EventBus()
    policy = ApprovalPolicy(ApprovalConfig(default="require"))
    first = ApprovalMiddleware(policy, bus, approval_mode=ApprovalMode.BYPASS)
    try:
        assert not calls
        first.set_approval_mode(ApprovalMode.MANUAL)
        assert len(calls) == 1
        second = ApprovalMiddleware(policy, bus, approval_mode=ApprovalMode.MANUAL)
        try:
            assert first._prejudge is second._prejudge
            assert len(calls) == 1
        finally:
            await second.close()
    finally:
        await first.close()


async def test_shadow_logs_bounded_node_matches_without_command_text(monkeypatch, caplog):
    require_grammars("tree_sitter", "tree_sitter_bash")
    argument = "x" * 510 + "hidden_suffix"
    first = f"echo {argument}"
    command = f"{first}; printf fixture"
    rules = (
        Rule("echo-first", Matcher("argv_first", ("echo",))),
        Rule("echo-exact", Matcher("argv_exact", ("echo", argument))),
        Rule("printf:one,two|three% four\n", Matcher("argv_first", ("printf",))),
        Rule("printf-omitted", Matcher("argv_first", ("printf",))),
    )
    monkeypatch.setattr(approval_module, "load_policy", lambda _: Policy("shadow", "pilot", rules))
    monkeypatch.setattr(prejudge_v2, "_MATCH_DIAGNOSTIC_LIMIT", 3)
    bus = EventBus()
    tool = FunctionTool(name="bash")
    set_tool_kind(tool, KIND_SHELL)
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="skip"), tools=[tool]),
        bus,
    )
    executed = False

    async def execute():
        nonlocal executed
        executed = True

    try:
        logger = approval_module._prejudge_logger.name
        with caplog.at_level(logging.INFO, logger=logger):
            await middleware.process(FunctionInvocationContext(tool, {"command": command}), execute)
        assert executed
        (prediction,) = [record.getMessage() for record in caplog.records if record.name == logger]
        assert "shadow route=defer" in prediction
        assert (
            f"matches=0-{len(first)}:echo-first,echo-exact|{len(first) + 2}-{len(command)}:"
            "printf%3Aone%2Ctwo%7Cthree%25%20four%0A matches_truncated=true policy_candidate=allow"
        ) in prediction
        assert "printf-omitted" not in caplog.text
        assert "command=" not in caplog.text
        assert command not in caplog.text
        assert "hidden_suffix" not in caplog.text
    finally:
        await middleware.close()


@pytest.fixture
def loopback_otlp_logs():
    from concurrent.futures import ThreadPoolExecutor

    import grpc
    from opentelemetry.proto.collector.logs.v1.logs_service_pb2 import ExportLogsServiceResponse
    from opentelemetry.proto.collector.logs.v1.logs_service_pb2_grpc import (
        LogsServiceServicer,
        add_LogsServiceServicer_to_server,
    )

    received = []

    class Receiver(LogsServiceServicer):
        def Export(self, request, context):
            received.append(request.SerializeToString())
            return ExportLogsServiceResponse()

    with ThreadPoolExecutor(max_workers=1) as pool:
        server = grpc.server(pool)
        add_LogsServiceServicer_to_server(Receiver(), server)
        port = server.add_insecure_port("127.0.0.1:0")
        server.start()
        try:
            yield f"http://127.0.0.1:{port}", received
        finally:
            assert server.stop(0).wait(timeout=5)


async def test_shadow_debug_and_exception_records_are_safe_for_otlp(monkeypatch, caplog, loopback_otlp_logs, tmp_path):
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.observability import setup as otel
    from chrys.foundation.observability.gate import TELEMETRY_GATE

    require_grammars("tree_sitter", "tree_sitter_bash")
    endpoint, received = loopback_otlp_logs
    for name in ("ENDPOINT", "TRACES_ENDPOINT", "METRICS_ENDPOINT", "HEADERS", "LOGS_HEADERS"):
        monkeypatch.delenv(f"OTEL_EXPORTER_OTLP_{name}", raising=False)
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", endpoint)
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_PROTOCOL", "grpc")
    monkeypatch.setenv("no_grpc_proxy", "127.0.0.1")
    # The actual handler uses its explicit provider. Avoid changing the SDK's set-once global.
    monkeypatch.setattr("opentelemetry.logs.set_logger_provider", lambda provider: None)
    assert otel.setup_otel(Settings(otel_enabled=True, otel_sensitive_data=False)) is not None
    provider = otel._INSTALLED_LOGGER_PROVIDER
    assert TELEMETRY_GATE.enabled and not TELEMETRY_GATE.sensitive_enabled

    marker = "ICODE_PREJUDGE_SECRET_MARKER_20261124"
    command = f"echo {marker}"
    monkeypatch.setattr(approval_module, "load_policy", lambda _: Policy("shadow", "otel-fixture", ()))
    tool = bound_bash_tool()
    middleware = ApprovalMiddleware(ApprovalPolicy(ApprovalConfig(default="skip"), tools=[tool]), EventBus())
    execute = AsyncMock(spec=lambda: None)

    def fail_with_source(command: str, dialect: str, policy: Policy) -> PreJudgeResult:
        raise ValueError(command)

    def fail_parser_initialization() -> None:
        raise RuntimeError(marker)

    try:
        with caplog.at_level(logging.DEBUG, logger=approval_module._prejudge_logger.name):
            approval_module._prejudge_logger.debug("OTLP DEBUG control")
            await middleware.process(FunctionInvocationContext(tool, {"command": command}), execute)
            monkeypatch.setattr(approval_module, "route", fail_with_source)
            await middleware.process(FunctionInvocationContext(tool, {"command": command}), execute)
            path = tmp_path / "test-prejudge.yaml"
            # Startup can log an exception. Exercise the public error, including its chain.
            await asyncio.to_thread(path.write_text, f'mode: "shadow"\nrules: [{marker}\n', encoding="utf-8")
            with pytest.raises(ValueError, match="Invalid YAML syntax") as failure:
                load_policy(path)
            assert failure.value.__context__ is None
            startup_logger = logging.getLogger(approval_module._prejudge_logger.name)
            startup_logger.warning("Startup failure", exc_info=failure.value)

            header = 'schema_version: 1\nmode: "shadow"\npolicy_id: privacy\n'
            invalid_rule = (
                f"rules:\n  - id: {marker}\n    effect: allow\n    target: command\n"
                f"    match:\n      {marker}: [echo]\n"
            )
            await asyncio.to_thread(path.write_text, header + invalid_rule, encoding="utf-8")
            assert load_policy(path).mode == "off"
            with pytest.raises(ValueError, match="rule 1: Unsupported matcher field") as failure:
                load_policy(path, report_shadow_failure=True)
            assert marker not in str(failure.value)

            monkeypatch.setattr(prejudge_v2, "_language", fail_parser_initialization)
            await asyncio.to_thread(path.write_text, header + "rules: []\n", encoding="utf-8")
            assert load_policy(path).mode == "off"
            with pytest.raises(RuntimeError, match="Parser unavailable") as failure:
                load_policy(path, report_shadow_failure=True)
            assert failure.value.__context__ is None
        assert execute.await_count == 2
        assert [entry["status"] for entry in middleware.drain_decisions()] == ["auto_approved", "auto_approved"]
        assert await asyncio.to_thread(provider.force_flush, timeout_millis=5000)
        data = b"".join(received)
        assert b"OTLP DEBUG control" in data
        assert b"shadow route=defer reason=unmatched_unit policy=otel-fixture" in data
        assert b"shadow pre-judge evaluation failed (ValueError); deferring" in data
        assert b"Invalid YAML syntax" in data
        assert b"rule 1: Unsupported matcher field" in data
        assert b"Parser unavailable" in data
        assert marker.encode() not in data
        assert "shadow pre-judge evaluation failed (ValueError); deferring" in caplog.text
        assert marker not in caplog.text
    finally:
        await middleware.close()
        await asyncio.to_thread(otel._revoke_previous_setup)
        await asyncio.to_thread(provider.shutdown)


async def test_human_edited_command_does_not_reenter_prejudge(monkeypatch):
    monkeypatch.setattr(approval_module, "load_policy", lambda _: Policy("enforce", "pilot", ()))
    routed = []

    def fake_route(command, dialect, policy):
        routed.append(command)
        return PreJudgeResult(
            Route.DEFER,
            "unmatched_unit",
            (),
            policy.policy_id,
            "digest",
        )

    monkeypatch.setattr(approval_module, "route", fake_route)
    tool = FunctionTool(name="bash")
    set_tool_kind(tool, KIND_SHELL)
    bus = EventBus()

    async def approve(req: ApprovalRequest):
        await bus.publish(ApprovalResponse(request_id=req.request_id, approved=True, modified_args={"command": "rm x"}))

    await bus.subscribe(ApprovalRequest, approve)
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require"), tools=[tool]),
        bus,
        approval_mode=ApprovalMode.MANUAL,
    )
    ran = False

    async def execute():
        nonlocal ran
        ran = True

    try:
        await middleware.process(FunctionInvocationContext(tool, {"command": "unknown_tool"}), execute)
        assert routed == ["unknown_tool"]
        assert ran
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, approve)

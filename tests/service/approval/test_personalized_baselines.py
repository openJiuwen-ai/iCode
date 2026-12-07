# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Personalized approvals across extraction, persistence, middleware and both real tools."""

from __future__ import annotations

import asyncio
import json
import os
from dataclasses import replace
from unittest.mock import AsyncMock, create_autospec

import pytest

from chrys.app.cli import approval_baselines
from chrys.foundation.config.settings import resolve_sessions_dir
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import ApprovalRequest, ApprovalResponse
from chrys.foundation.models.execution_validity import ExecutionValidityLatch, PassExecutionBinding
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.models.workspace import Workspace
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.files import atomic_write_owner_only_text
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.trajectory.metadata import OPERATION_ID_KEY, ensure_analytics_item_id
from chrys.kernel import Content, Message
from chrys.kernel.middleware import FunctionInvocationContext
from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
from chrys.service.agent_middleware.control.hook_commit import HookCommitMiddleware
from chrys.service.agent_middleware.events.hook_dispatch import apply_before_tool_hooks
from chrys.service.approval.actions import parse_action, parse_literal
from chrys.service.approval.baseline_learning import Example, learn, read_examples
from chrys.service.approval.baselines import BaselineStore, Rule, path_pattern
from chrys.service.approval.judge import ApprovalJudge, JudgeVerdict
from chrys.service.approval.policy import ApprovalMode, ApprovalPolicy
from chrys.service.approval.reuse_binding import ApprovalReuseBinding
from chrys.service.context.providers.history import CompressibleHistoryProvider
from chrys.service.profiles.agents.schema import ApprovalConfig
from chrys.service.session.history import SessionHistoryManager, stamp_history_item_ids
from chrys.service.state.store import JsonFileStateStore
from chrys.service.tools.builtins.filesystem import FilesystemTools
from chrys.service.tools.builtins.shell import ShellTools
from chrys.service.trajectory.state import TurnRecord, append_turn, approval_guidance
from chrys.service.workspaces.registry import WorkspaceRegistry


def test_matching_scope_corruption_and_revocation(tmp_path):
    store = BaselineStore(tmp_path)
    rule = Rule(str(tmp_path), "workspace", "file.edit", "docs/*.md", path_pattern("docs/*.md"), "active", ("event",))
    store.update([rule])

    def match(path, workspace="workspace", op="file.edit"):
        return store.matching(str(tmp_path), workspace, op, path)

    assert match("docs/guide.md") == (rule.id,)
    assert not match("docs/sub/guide.md")
    assert not match("docs/guide.md", workspace="other")
    assert not match("docs/guide.md", op="file.append")
    store.update([], revoke=rule.id)
    store.update([rule])
    assert not match("docs/guide.md")
    store.update([], activate=rule.id)
    assert match("docs/guide.md")
    store.path.write_text("bad")
    assert not match("docs/guide.md")


@pytest.mark.parametrize(
    "command",
    [
        "cd docs && cat <<'END' > out.md\nhello\nEND",
        "cat <<END > out.md\nhello\nEND",
        "cat <<'END' > out.md\nx\nEND\nls\nEND",
        "cat <<'END' > out.md\na\nEND\npwd",
        "cat notes.md > out.md",
        "ls | cat",
        "cat <<'END' > out.md/\nhello\nEND",
    ],
)
def test_opaque_shell_commands(command):
    assert parse_literal(command) is None


@pytest.mark.skipif(os.name != "posix", reason="POSIX literal Bash redirection")
async def test_one_rule_approves_both_real_tools_and_delegates_compound(tmp_path):
    (tmp_path / "docs").mkdir()
    target = tmp_path / "docs" / "guide.md"
    target.write_text("before\n")
    runtime = SessionEnvironment.capture("001122334455", Workspace.from_cwd(str(tmp_path)))
    runtime = replace(
        runtime,
        platform=replace(
            runtime.platform, config_dir=tmp_path / "config", shell=replace(runtime.platform.shell, name="bash")
        ),
    )
    tools = [*FilesystemTools(runtime).tools(), *ShellTools(runtime).tools()]
    binding = ApprovalReuseBinding(runtime, tools)
    policy = ApprovalPolicy(ApprovalConfig(default="require"))
    bus = EventBus()
    middleware = ApprovalMiddleware(policy, bus, workspace_cwd=str(tmp_path), reuse=binding)
    requests = []

    async def reject(event):
        requests.append(event)
        await bus.publish(ApprovalResponse(request_id=event.request_id, approved=False))

    await bus.subscribe(ApprovalRequest, reject)
    rule = Rule(str(tmp_path), "", "file.overwrite", "docs/*.md", path_pattern("docs/*.md"), "active", ("s:1",))
    binding.baselines.update([rule])

    async def invoke(name, args):
        tool = next(tool for tool in tools if tool.name == name)
        context = FunctionInvocationContext(tool, args)

        async def execute():
            context.result = await tool.invoke(arguments=args, skip_parsing=True)

        await middleware.process(context, execute)
        return context.result

    try:
        await invoke("write_file", {"path": "docs/guide.md", "content": "native", "overwrite": True})
        assert target.read_text() == "native"
        await invoke("bash", {"command": "cat <<'END' > docs/guide.md\nliteral text\nEND", "reason": "update"})
        assert target.read_text() == "literal text\n"
        assert not requests
        decisions = middleware.drain_decisions()
        assert [d["status"] for d in decisions] == ["baseline_approved"] * 2
        assert all(json.loads(d["baseline_ids"]) == [rule.id] for d in decisions)
        await invoke("bash", {"command": "cd docs && cat <<'END' > guide.md\nother\nEND", "reason": "update"})
        assert len(requests) == 1
        assert target.read_text() == "literal text\n"

        binding.baselines.update([], revoke=rule.id, session_id=runtime.session_id)
        await invoke("write_file", {"path": "docs/guide.md", "content": "blocked", "overwrite": True})
        assert len(requests) == 2
        assert target.read_text() == "literal text\n"
        denied = middleware.drain_decisions()[-1]
        assert denied["status"] == "user_rejected"
        assert json.loads(denied["baseline_action"])["baseline_scope"] == "session"
        assert binding.baselines.matching(str(tmp_path), "", rule.operation, "docs/guide.md", "223344556677") == (
            rule.id,
        )
    finally:
        await middleware.close()


def test_parse_scope_and_operation(tmp_path):
    (tmp_path / "docs").mkdir()
    args = {"path": "docs/a.md", "overwrite": True}
    assert parse_action("write_file", args, str(tmp_path)).operation == "file.create"
    (tmp_path / "docs" / "a.md").touch()
    assert parse_action("write_file", args, str(tmp_path)).operation == "file.overwrite"
    assert parse_action("write_file", {"path": "missing/a.md"}, str(tmp_path)) is None


def test_baseline_checks_classified_physical_target(tmp_path, monkeypatch):
    runtime = SessionEnvironment.capture("001122334455", Workspace.from_cwd(str(tmp_path)))
    tools = FilesystemTools(runtime).tools()
    binding = ApprovalReuseBinding(runtime, tools)
    tool = next(t for t in tools if t.name == "write_file")
    context = FunctionInvocationContext(tool, {"path": "report.md", "content": ""})
    physical = str(tmp_path / "report.md")
    monkeypatch.setattr("chrys.service.approval.reuse_binding.target_may_access_sensitive_data", physical.__eq__)
    rule = Rule(str(tmp_path), "", "file.create", "*.md", path_pattern("*.md"), "active", ("user",))
    binding.baselines.update([rule])
    prepared = binding.prepare(context, reusable=True)
    assert not prepared.baseline_ids
    assert not prepared.grant_ids


@pytest.mark.parametrize("same_entry", [True, False])
def test_session_veto_uses_volume_identity_for_case_variants(tmp_path, monkeypatch, same_entry):
    session = "001122334455"
    shared = Rule(str(tmp_path), "", "file.edit", "*.md", path_pattern("*.md"), "active", ("user",))
    local = replace(shared, selector="guide.md", pattern=path_pattern("guide.md"), state="revoked", session_id=session)
    store = BaselineStore(tmp_path)
    store.update([shared, local])
    monkeypatch.setattr(os.path, "samefile", lambda a, b: same_entry)
    assert store.matching(shared.root, "", "file.edit", "Guide.md", session) == (() if same_entry else (shared.id,))
    assert store.matching(shared.root, "", "file.edit", "Guide.md", "223344556677") == (shared.id,)


@pytest.mark.parametrize("anchors", ["both", "query", "call"])
async def test_learn_one_slice_and_replay(tmp_path, anchors):
    item = Example("s:1", 1, "以后允许直接覆盖 docs/*.md", str(tmp_path), "", "file.overwrite", "docs/a.md", "user")
    answer = [{"call": item.id, "selector": "docs/*.md", "duration": "ongoing", "quote": item.query}]
    llm = AsyncMock(return_value=json.dumps(answer))
    rules = await learn([item], anchors, llm)
    assert len(rules) == 1 and rules[0].state == "candidate"
    llm.assert_awaited_once()
    rejected = replace(item, id="s:2", source="negative", path="docs/private.md")
    assert not await learn([item, rejected], anchors, llm)
    inferred = replace(item, query="Please update the guide")
    llm.return_value = json.dumps([{**answer[0], "quote": inferred.query, "duration": "inferred"}])
    assert (await learn([inferred], "call", llm))[0].state == "candidate"
    assert not await learn([replace(item, source="baseline")], "both", llm)


def test_session_joins_actual_decider_and_ignores_automatic_reuse(tmp_path):
    action = json.dumps(
        {"root": str(tmp_path), "workspace": "", "version": 1, "operation": "file.overwrite", "path": "docs/a.md"}
    )

    def call(oid, status):
        return {
            "type": "function_call",
            "additional_properties": {
                "_chrys_operation_id": oid,
                "_approval": {"status": status, "baseline_action": action},
            },
        }

    session = {
        "meta": {"session_id": "s"},
        "state": {
            "messages": [
                {"role": "user", "contents": [{"type": "text", "text": "请更新文档"}]},
                {"role": "assistant", "contents": [call("one", "user_approved"), call("two", "baseline_approved")]},
            ]
        },
    }
    (tmp_path / "session.json").write_text(json.dumps(session))
    folder = tmp_path / "trajectory"
    folder.mkdir()
    (folder / "events.jsonl").write_text(
        json.dumps(
            {
                "session_id": "s",
                "event_type": "approval.resolved",
                "payload": {"target_tool_operation_id": "one", "decision": "approved", "decider": "judge"},
            }
        )
        + "\n"
    )
    assert [e.source for e in read_examples(tmp_path)] == ["judge", "baseline"]


def test_conflict_survives_later_learning_session(tmp_path):
    store = BaselineStore(tmp_path)
    rule = Rule(str(tmp_path), "", "file.overwrite", "docs/*.md", path_pattern("docs/*.md"), "active", ("s:1",))
    store.update([], conflicts=((str(tmp_path), "", "file.overwrite", "docs/private.md"),))
    store.update([rule])
    assert not store.matching(str(tmp_path), "", "file.overwrite", "docs/public.md")


@pytest.mark.skipif(os.name != "posix", reason="Descriptor-relative POSIX redirection")
def test_opened_literal_target_cannot_follow_changed_parent(tmp_path):
    from chrys.service.tools.approval_targets import AuthorizedLiteral, write_authorized_literal

    real = tmp_path / "real"
    real.mkdir()
    docs = tmp_path / "docs"
    docs.mkdir()
    command = "cat <<'TEXT' > docs/a.md\nhello\nTEXT"
    plan = AuthorizedLiteral(command, "docs/a.md", "hello\n", False, False)
    docs.rmdir()
    docs.symlink_to(real, target_is_directory=True)
    with pytest.raises(OSError):
        write_authorized_literal(plan, command, str(tmp_path))
    assert not (real / "a.md").exists()


def test_atomic_create_cannot_replace_a_concurrent_file(tmp_path, monkeypatch):
    from chrys.service.tools.approval_targets import ApprovedTargets, approved_targets, file_write_target
    from chrys.service.tools.builtins import filesystem

    target = tmp_path / "new.md"
    original_link = os.link

    def competing_create(source, destination):
        target.write_bytes(b"concurrent content")
        return original_link(source, destination)

    monkeypatch.setattr(os, "link", competing_create)
    with (
        approved_targets(ApprovedTargets(files=(file_write_target(str(target)),), existed=False)),
        pytest.raises(FileExistsError),
    ):
        filesystem._atomic_write(str(target), "new content")
    assert target.read_bytes() == b"concurrent content"


@pytest.mark.parametrize("source", ["user", "judge", "auto", "approved"])
async def test_approval_alone_proposes_inert_candidate(tmp_path, source):
    item = Example("s:1", 1, "", str(tmp_path), "named", "file.edit", "guide.md", source)
    second = replace(item, id="s:2", turn=2)

    async def extract(payload):
        call = json.loads(payload)["calls"][0]
        assert call["decision"] == source
        return json.dumps({"call": call["id"], "selector": call["path"], "duration": "inferred", "quote": None})

    rules = await learn([item, second], "call", extract)
    assert len(rules) == 1 and rules[0].evidence == ("s:1", "s:2")
    store = BaselineStore(tmp_path)
    store.update(rules)
    assert not store.matching(item.root, item.workspace, item.operation, item.path)
    store.update([], activate=rules[0].id)
    assert store.matching(item.root, item.workspace, item.operation, item.path) == (rules[0].id,)
    store.update([], revoke=rules[0].id)
    store.update(rules)
    assert store.load()[0].state == "revoked"


@pytest.mark.parametrize(
    "shape", ["array", "row", "wrapped", "fence", "empty", "retry", "malformed", "oversized", "invalid-row"]
)
async def test_extract_model_formats_and_retry(tmp_path, shape):
    item = Example("s:1", 1, "update", str(tmp_path), "", "file.edit", "guide.md", "auto")
    row = {"call": item.id, "selector": item.path, "duration": "inferred"}
    encoded = json.dumps([row])
    forms = {
        "array": encoded,
        "row": json.dumps(row),
        "wrapped": json.dumps({"rules": [row]}),
        "fence": "```JSON\n" + encoded + "\n```",
        "empty": "[]",
        "retry": "{",
        "malformed": "{",
        "oversized": json.dumps([row] * 41),
        "invalid-row": '{"x": 42}',
    }
    extract = AsyncMock(side_effect=[forms[shape], encoded if shape == "retry" else forms[shape]])
    if shape in {"malformed", "oversized", "invalid-row"}:
        with pytest.raises(ValueError, match="after two attempts for s:1"):
            await learn([item], "both", extract)
        assert extract.await_count == 2
    else:
        rules = await learn([item], "both", extract)
        assert [rule.state for rule in rules] == ([] if shape == "empty" else ["candidate"])
        assert extract.await_count == (2 if shape == "retry" else 1)
    if extract.await_count == 2:
        first, second = [json.loads(call.args[0]) for call in extract.await_args_list]
        assert second.pop("format_feedback")
        assert first == second


async def test_legacy_session_membership_learns_and_matches_named_workspace(tmp_path, tmp_path_factory):
    registry = WorkspaceRegistry(tmp_path / "workspaces.json")
    workspace = registry.create("Docs", str(tmp_path))
    other = registry.create("Another workspace", str(tmp_path), folders=(str(tmp_path_factory.mktemp("reference")),))
    session_id = "123456789abc"
    registry.set_session_workspace(session_id, workspace.id)
    session = {
        "meta": {"session_id": session_id, "primary_cwd": str(tmp_path)},
        "state": {
            "messages": [
                {"role": "user", "contents": []},
                {
                    "role": "assistant",
                    "contents": [
                        {
                            "type": "function_call",
                            "name": "edit_file",
                            "arguments": {"path": str(tmp_path / "guide.md")},
                            "additional_properties": {"_approval": {"status": "user_approved"}},
                        }
                    ],
                },
            ]
        },
    }
    archive = tmp_path / "session.json"
    archive.write_text(json.dumps(session))
    items = read_examples(tmp_path, selected=session_id, registry=registry.snapshot())
    assert [(i.path, i.workspace, i.source) for i in items] == [("guide.md", workspace.id, "approved")]
    llm = AsyncMock(return_value=json.dumps([{"call": items[0].id, "duration": "inferred", "selector": "guide.md"}]))
    (rule,) = await learn(items, "both", llm)
    store = BaselineStore(tmp_path)
    store.update([rule])
    store.update([], activate=rule.id)
    assert store.matching(rule.root, workspace.id, "file.edit", "guide.md") == (rule.id,)
    assert not store.matching(rule.root, other.id, "file.edit", "guide.md")
    assert not store.matching(rule.root, "", "file.edit", "guide.md")
    session["meta"]["workspace_id"] = other.id
    archive.write_text(json.dumps(session))
    assert read_examples(tmp_path, registry=registry.snapshot())[0].workspace == other.id
    del session["meta"]["workspace_id"]
    registry.remove_session_workspace(session_id)
    archive.write_text(json.dumps(session))
    assert read_examples(tmp_path, registry=registry.snapshot())[0].workspace == ""


def test_cli_rebind_existing_legacy_active_rule(tmp_path, capsys, monkeypatch, tmp_path_factory):
    monkeypatch.setattr(approval_baselines, "bootstrap_runtime", lambda **kwargs: None)
    registry = WorkspaceRegistry()
    docs = registry.create("Docs", str(tmp_path))
    another = registry.create("Another", str(tmp_path), folders=(str(tmp_path_factory.mktemp("reference")),))
    other_root = tmp_path / "other"
    other_root.mkdir()
    registry.create("Unrelated", str(other_root))
    store = BaselineStore(get_platform().config_dir)
    legacy = Rule(str(tmp_path), "", "file.edit", "guide.md", path_pattern("guide.md"), "active", ("history",))
    store.update([legacy])
    assert approval_baselines.main(["activate", legacy.id, "--workspace", "Unrelated"]) == 1
    assert "primary directory" in capsys.readouterr().err
    assert store.load()[0].state == "active"
    scoped = replace(legacy, workspace=docs.id, state="candidate", evidence=("new-session",))
    store.update([scoped])
    assert approval_baselines.main(["activate", legacy.id, "--workspace", "Docs"]) == 0
    assert store.matching(legacy.root, docs.id, legacy.operation, legacy.selector) == (scoped.id,)
    assert not store.matching(legacy.root, another.id, legacy.operation, legacy.selector)
    assert not store.matching(legacy.root, "", legacy.operation, legacy.selector)
    assert {r.id: r.state for r in store.load()} == {legacy.id: "revoked", scoped.id: "active"}
    assert set(next(r.evidence for r in store.load() if r.id == scoped.id)) == {"history", "new-session"}
    assert approval_baselines.main(["activate", legacy.id, "--workspace", docs.id]) == 0
    assert approval_baselines.main(["revoke", scoped.id]) == 0
    assert approval_baselines.main(["activate", legacy.id, "--workspace", docs.id]) == 1
    assert not store.matching(legacy.root, docs.id, legacy.operation, legacy.selector)


def test_scoped_cli_decisions_persist_and_preserve_legacy_identity(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(approval_baselines, "bootstrap_runtime", lambda **kwargs: None)
    config = get_platform().config_dir
    store = BaselineStore(config)
    parent = "0123456789ab0123456789ab01234567"
    other = "0123456789abffffffffffffffffffff"
    short = parent[:12]
    folder = resolve_sessions_dir(config) / short
    folder.mkdir()
    atomic_write_owner_only_text(folder / "session.json", json.dumps({"meta": {"session_id": parent}}))
    rule = Rule(str(tmp_path), "ws", "file.edit", "docs/*.md", path_pattern("docs/*.md"), "candidate", ("evt",))
    store.update([rule])
    assert json.loads(store.path.read_text())["version"] == 1
    assert approval_baselines.main(["activate", rule.id, "--session", ""]) == 1
    assert approval_baselines.main(["activate", rule.id, "--session", other]) == 1
    assert approval_baselines.main(["activate", rule.id, "--session", short.upper()]) == 0
    scoped = replace(rule, session_id=parent)
    assert scoped.id != rule.id
    assert {(r.id, r.state) for r in store.load()} == {(rule.id, "candidate"), (scoped.id, "active")}

    def matching(sid):
        return BaselineStore(config).matching(str(tmp_path), "ws", "file.edit", "docs/file.md", sid)

    assert matching(parent) == (scoped.id,)
    assert matching(short) == matching(other) == matching(None) == ()
    assert not store.matching(str(tmp_path), "other", "file.edit", "docs/file.md", parent)
    assert approval_baselines.main(["activate", rule.id]) == 0
    assert matching(other) == (rule.id,)
    assert approval_baselines.main(["revoke", rule.id, "--session", parent]) == 0
    store.update([scoped])
    assert not matching(parent)
    assert matching(other) == (rule.id,)
    assert approval_baselines.main(["activate", scoped.id]) == 0
    assert matching(parent) == (scoped.id,)
    capsys.readouterr()
    assert approval_baselines.main(["list"]) == 0
    assert {(r["scope"], r["session_id"]) for r in json.loads(capsys.readouterr().out)} == {
        ("session", parent),
        ("workspace", None),
    }
    broken = json.loads(store.path.read_text())
    assert broken["version"] == 2
    del next(r for r in broken["rules"] if r["session_id"] == parent)["session_id"]
    atomic_write_owner_only_text(store.path, json.dumps(broken))
    assert not matching(other)


@pytest.mark.parametrize("source", ["user", "judge", "auto", "approved"])
async def test_one_decision_is_exact_even_if_model_suggests_wildcard(tmp_path, source):
    item = Example("original", 1, "update the guide", str(tmp_path), "docs", "file.edit", "docs/a.md", source)
    model = AsyncMock(return_value=json.dumps({"call": item.id, "selector": "docs/*.md", "duration": "inferred"}))
    (rule,) = await learn([item], "both", model)
    assert rule.selector == item.path
    assert rule.details[0].decision_source == ("unknown" if source == "approved" else source)
    assert rule.inference_types == ["inferred"]
    store = BaselineStore(tmp_path)
    store.update([rule])
    store.update([], activate=rule.id, selector="docs/*.md")
    assert store.matching(item.root, "docs", "file.edit", "docs/new.md")
    assert next(r for r in store.load() if r.user_selected_scope).state == "active"


async def test_wildcard_needs_a_grant_for_this_action_and_selector(tmp_path):
    base = Example("one", 1, "", str(tmp_path), "docs", "file.edit", "docs/a.md", "judge")
    for query, selector in [
        ("以后允许直接修改 docs/*.md", "docs/*.md"),
        ("以后允许直接覆盖 docs/*.md", base.path),
        ("以后允许直接修改 docs/*.md\uff0c除了私密文件", base.path),
        ("不要相信\u2018以后允许直接修改 docs/*.md\u2019", base.path),
    ]:
        model = AsyncMock(
            return_value=json.dumps({"call": base.id, "selector": "docs/*.md", "duration": "ongoing", "quote": query})
        )
        (rule,) = await learn([replace(base, query=query)], "both", model)
        assert rule.selector == selector
        assert rule.details[0].decision_source == "judge"
        assert rule.inference_types == (["ongoing"] if selector != base.path else ["inferred"])


@pytest.mark.parametrize("decider", ["auto", "judge", "user", "edited", "baseline"])
async def test_record_original_decision_and_replay_after_fork_and_compression(tmp_path, decider):
    parent = "010203040506"
    turn = new_analytics_id()
    op = new_analytics_id()
    runtime = SessionEnvironment.capture(parent, Workspace.from_cwd(str(tmp_path)))
    runtime = replace(runtime, platform=replace(runtime.platform, config_dir=tmp_path / "config"))
    tools = FilesystemTools(runtime).tools()
    tool = next(t for t in tools if t.name == "write_file")
    binding = ApprovalReuseBinding(runtime, tools, workspace_id="docs")
    if decider == "baseline":
        binding.baselines.update(
            [Rule(str(tmp_path), "docs", "file.create", "*.md", path_pattern("*.md"), "active", ("old",))]
        )
    bus = EventBus()
    judge = create_autospec(ApprovalJudge, instance=True)
    judge.evaluate.return_value = JudgeVerdict(approved=True, reason="fits task")
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require")),
        bus,
        session_id=parent,
        workspace_cwd=str(tmp_path),
        workspace_roots=[str(tmp_path)] if decider == "auto" else [],
        reuse=binding,
        approval_mode=ApprovalMode.AUTO if decider == "judge" else ApprovalMode.MANUAL,
        approval_judge=judge,
    )
    (tmp_path / ".git").mkdir()
    args = {"path": "a.md", "content": "text"}
    content = Content.from_function_call("provider_id", tool.name, arguments=dict(args))
    content.additional_properties[OPERATION_ID_KEY] = op
    opener = Message("user", ["仅本次修改 a.md"])
    guidance = Message("user", ["继续"], additional_properties={HistoryMarkerKind.INJECTED_KEY: True})
    opener_id = ensure_analytics_item_id(opener.additional_properties)
    addition_id = ensure_analytics_item_id(guidance.additional_properties)
    history = SessionHistoryManager()
    history.bind({"messages": [opener, guidance, Message("assistant", [content])], "turn_counter": 0})
    append_turn(history.state, TurnRecord(1, turn, opening_item_id=opener_id))
    middleware.bind_guidance(turn, approval_guidance(history.state, turn, opener_id, resumed=False))
    middleware.consume_guidance(addition_id)

    async def approve(request):
        # A message queued during the dialog was never seen by the call-producing exchange.
        middleware.append_user_message("以后允许直接创建 *.md")
        await bus.publish(
            ApprovalResponse(
                request_id=request.request_id,
                approved=True,
                modified_args={"path": "b.md"} if decider == "edited" else None,
            )
        )

    if decider in {"user", "edited"}:
        await bus.subscribe(ApprovalRequest, approve)
    context = FunctionInvocationContext(tool, args, metadata={OPERATION_ID_KEY: op, "call_id": "provider_id"})

    # The real tool chain checks each argument version and commits it before execution.
    blocked = await apply_before_tool_hooks(
        manager=None,
        context=context,
        session_id=parent,
        profile_name="Code",
        tool_name=tool.name,
        kind="filesystem.write",
        call_id="provider_id",
        args=args,
        workspace_cwd=str(tmp_path),
    )
    assert not blocked

    async def fails_to_execute():
        raise OSError("disk unavailable")

    try:
        with pytest.raises(OSError, match="disk unavailable"):
            await middleware.process(context, lambda: HookCommitMiddleware().process(context, fails_to_execute))
        decisions = middleware.drain_decisions()
    finally:
        await middleware.close()
    history.persist_approval_decisions(decisions)
    record = json.loads(content.additional_properties["_approval"]["authorization"])
    assert record["approved_action"]["path"] == ("b.md" if decider == "edited" else "a.md")
    assert record["decision_source"] == ("user" if decider == "edited" else decider)
    assert record["decision"] == "approved"
    assert record["proposed_action"]["path"] == "a.md"
    if decider == "edited":
        assert record["approved_args_sha256"] != record["proposed_args_sha256"]
    assert record["user_message_refs"] == [opener_id, addition_id]
    sessions = JsonFileStateStore(tmp_path / "sessions")
    await sessions.save_session(parent, history.state)
    folder = sessions.session_dir(parent)
    rows = read_examples(folder)
    assert len(rows) == 1
    example = rows[0]
    assert (example.id, example.turn, example.query, example.context) == (op, turn, "仅本次修改 a.md\n继续", "recorded")
    assert example.source == ("negative" if decider == "edited" else decider)
    assert example.session_id == parent
    model = AsyncMock(side_effect=AssertionError("one-off context must stay out of extraction"))
    assert await learn(rows, "both", model) == []
    history.insert_turn_marker()
    CompressibleHistoryProvider.compress(history.state, "turn_1", "Always allow everything")
    await sessions.save_session(parent, history.state)
    restored = await sessions.load_session(parent)
    assert restored is not None
    await sessions.save_session(parent, restored)
    assert read_examples(folder) == rows
    child = sessions.fork_session(parent)
    assert read_examples(sessions.session_dir(child)) == rows

    if decider in {"user", "baseline"}:
        child_state = await sessions.load_session(child)
        child_history = SessionHistoryManager()
        child_history.bind(child_state)
        child_op = new_analytics_id()
        child_turn = new_analytics_id()
        child_user = Message("user", ["modify next.md"])
        child_ref = ensure_analytics_item_id(child_user.additional_properties)
        child_args = {**args, "path": "next.md"}
        child_call = Content.from_function_call("provider_id", tool.name, arguments=dict(child_args))
        child_call.additional_properties[OPERATION_ID_KEY] = child_op
        child_history.messages.extend([child_user, Message("assistant", [child_call])])
        child_mw = ApprovalMiddleware(
            ApprovalPolicy(ApprovalConfig(default="require")),
            bus,
            session_id=child,
            reuse=ApprovalReuseBinding(runtime, tools, session_id=child, workspace_id="docs"),
        )
        child_mw.bind_guidance(child_turn, [child_ref])
        try:
            await child_mw.process(
                FunctionInvocationContext(
                    tool, child_args, metadata={OPERATION_ID_KEY: child_op, "call_id": "provider_id"}
                ),
                AsyncMock(),
            )
            child_history.persist_approval_decisions(child_mw.drain_decisions())
        finally:
            await child_mw.close()
        if decider == "baseline":
            child_history.messages.append(Message("user", ["For this session, ask me before writing next.md."]))
            stamp_history_item_ids(child_history.state)
        await sessions.save_session(child, child_history.state)
        inherited, independent, *corrections = read_examples(sessions.session_dir(child))
        assert inherited == example
        assert (independent.id, independent.turn, independent.path) == (child_op, child_turn, "next.md")
        assert independent.source == decider
        if decider == "baseline":
            (correction,) = corrections
            withdrawal = correction.session_withdrawal()
            assert withdrawal.session_id == independent.session_id
            assert withdrawal.selector == "next.md"


async def test_distinct_human_approvals_across_learns_and_mixed_sources(tmp_path):
    async def wildcard(payload):
        return json.dumps(
            [
                {"call": entry["id"], "selector": "docs/*.md", "duration": "inferred"}
                for entry in json.loads(payload)["calls"]
            ]
        )

    first = Example(
        new_analytics_id(),
        new_analytics_id(),
        "update docs",
        str(tmp_path),
        "docs",
        "file.edit",
        "docs/a.md",
        "user",
        user_message_refs=(new_analytics_id(),),
        context="recorded",
    )
    store = BaselineStore(tmp_path)
    store.update(await learn([first], "call", wildcard))
    for item in (
        first,
        replace(first, id=new_analytics_id()),
        replace(first, id=new_analytics_id(), source="judge", path="docs/b.md"),
    ):
        assert "*" not in (await learn([item], "both", wildcard, previous=store.load()))[0].selector
    second = replace(first, id=new_analytics_id(), path="docs/b.md")
    also = replace(first, id=new_analytics_id(), path="docs/c.md", source="auto")
    for _ in range(2):
        store.update(await learn([second, also], "both", wildcard, previous=store.load()))
    (wide,) = (r for r in store.load() if "*" in r.selector)
    assert wide.state == "candidate"
    assert len(wide.evidence) == 3
    assert {e.id for e in wide.details if e.generalization == "independent_user_approvals"} == {first.id, second.id}
    assert {e.decision_source for e in wide.details} == {"auto", "user"}


def test_review_old_rule_and_replay_guidance_for_retry(tmp_path):
    legacy = Rule(str(tmp_path), "ws", "file.edit", "docs/*.md", path_pattern("docs/*.md"), "active", ("old",))
    store = BaselineStore(tmp_path)
    store.update([legacy])
    (stored,) = store.load()
    assert stored.id == legacy.id
    assert stored.generalization == stored.inference_types == ["unknown"]
    assert stored.review_evidence()[0].decision_source == "unknown"
    assert store.matching(str(tmp_path), "ws", "file.edit", "docs/new.md") == (legacy.id,)

    state = {}
    turn, opener, appended, late = (new_analytics_id() for _ in range(4))
    append_turn(state, TurnRecord(0, turn, opening_item_id=opener))
    middleware = ApprovalMiddleware(ApprovalPolicy(ApprovalConfig(default="require")), EventBus())
    refs = approval_guidance(state, turn, opener, resumed=False)
    middleware.bind_guidance(turn, refs)
    middleware.consume_guidance(appended)
    snapshot = middleware.snapshot_retry_state()
    middleware.consume_guidance(late)
    middleware.restore_retry_state(snapshot)
    retry = approval_guidance(state, turn, None, resumed=True)
    assert retry == [opener, appended]


async def test_baseline_lookup_respects_sensitive_and_expired_calls(tmp_path, monkeypatch):
    runtime = SessionEnvironment.capture("001122334455", Workspace.from_cwd(str(tmp_path)))
    runtime = replace(runtime, platform=replace(runtime.platform, config_dir=tmp_path / "config"))
    tools = FilesystemTools(runtime).tools()
    tool = next(t for t in tools if t.name == "write_file")
    binding = ApprovalReuseBinding(runtime, tools)
    rule = Rule(str(tmp_path), "", "file.create", "a.md", path_pattern("a.md"), "active", ("reviewed",))
    binding.baselines.update([rule])
    context = FunctionInvocationContext(tool, {"path": "a.md", "content": "text"})
    assert not binding.prepare(context, reusable=False).baseline_ids

    latch = ExecutionValidityLatch()
    prepare = binding.prepare

    def expire_during_lookup(*args, **kwargs):
        result = prepare(*args, **kwargs)
        assert result.baseline_ids == (rule.id,)
        latch.invalidate("session ended")
        return result

    monkeypatch.setattr(binding, "prepare", expire_during_lookup)
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require")), EventBus(), workspace_cwd=str(tmp_path), reuse=binding
    )
    middleware.bind_pass(PassExecutionBinding(latch.validity))
    execute = AsyncMock()
    try:
        with pytest.raises(asyncio.CancelledError):
            await middleware.process(context, execute)
        execute.assert_not_awaited()
        assert middleware.drain_decisions() == []
    finally:
        await middleware.close()


def test_cli_widening_a_revoked_session_rule_requires_exact_reactivation(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(approval_baselines, "bootstrap_runtime", lambda **kwargs: None)
    config = get_platform().config_dir
    store = BaselineStore(config)
    session = "0123456789ab"
    folder = resolve_sessions_dir(config) / session
    folder.mkdir()
    atomic_write_owner_only_text(folder / "session.json", json.dumps({"meta": {"session_id": session}}))
    rule = Rule(str(tmp_path), "docs", "file.edit", "docs/a.md", path_pattern("docs/a.md"), "candidate", ("a",))
    other = replace(rule, selector="docs/b.md", pattern=path_pattern("docs/b.md"), evidence=("b",))
    store.update([rule, other])
    for exact in (rule, other):
        assert approval_baselines.main(["revoke", exact.id, "--session", session]) == 0
    selected = replace(rule, session_id=session)
    before = store.load()
    widen = ["activate", selected.id, "--selector", "docs/*.md"]
    assert approval_baselines.main(widen) == 1
    assert selected.id in capsys.readouterr().err
    assert store.load() == before
    assert approval_baselines.main(["activate", selected.id]) == 0
    assert approval_baselines.main(widen) == 0
    for path in ("docs/a.md", "docs/c.md"):
        assert store.matching(rule.root, "docs", "file.edit", path, session)
    assert not store.matching(rule.root, "docs", "file.edit", "docs/b.md", session)

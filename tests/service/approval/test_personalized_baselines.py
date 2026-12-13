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
from chrys.service.approval.actions import parse_action
from chrys.service.approval.baseline_evidence import Example, decision_source
from chrys.service.approval.baseline_history import read_examples
from chrys.service.approval.baseline_learning import learn
from chrys.service.approval.baseline_rules import Counterexample, Rule, path_pattern
from chrys.service.approval.baselines import BaselineStore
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
    store.propose([replace(rule, state="candidate")])
    store.activate(rule.id)

    def match(path, workspace="workspace", op="file.edit"):
        return store.matching(str(tmp_path), workspace, op, path)

    assert match("docs/guide.md") == (rule.id,)
    assert not match("docs/sub/guide.md")
    assert not match("docs/guide.md", workspace="other")
    assert not match("docs/guide.md", op="file.append")
    store.revoke(rule.id)
    store.propose([replace(rule, state="candidate")])
    assert not match("docs/guide.md")
    store.activate(rule.id)
    assert match("docs/guide.md")
    store.path.write_text("bad")
    assert not match("docs/guide.md")


async def test_baselines_cover_file_tools_and_leave_bash_to_native_approval(tmp_path):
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
    edit_rule = replace(rule, operation="file.edit")
    binding.baselines.propose([replace(r, state="candidate") for r in (rule, edit_rule)])
    binding.baselines.activate(rule.id)
    binding.baselines.activate(edit_rule.id)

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
        await invoke("edit_file", {"path": "docs/guide.md", "old_string": "native", "new_string": "edited"})
        assert target.read_text() == "edited"
        assert not requests
        decisions = middleware.drain_decisions()
        assert [json.loads(d["baseline_action"])["requested_path"] for d in decisions] == ["docs/guide.md"] * 2
        assert [d["status"] for d in decisions] == ["baseline_approved", "baseline_approved"]
        assert [json.loads(d["baseline_ids"]) for d in decisions] == [[rule.id], [edit_rule.id]]

        for command in ("cat <<'END' > docs/guide.md\ntext\nEND", "cd docs && cat <<'END' > guide.md\ntext\nEND"):
            await invoke("bash", {"command": command, "reason": "update"})
            (decision,) = middleware.drain_decisions()
            assert decision["status"] == "user_rejected"
            assert not {"baseline_ids", "baseline_action", "authorization"}.intersection(decision)
        assert len(requests) == 2
        assert target.read_text() == "edited"

        binding.baselines.revoke(rule.id, session_id=runtime.session_id)
        await invoke("write_file", {"path": "docs/guide.md", "content": "blocked", "overwrite": True})
        assert len(requests) == 3
        assert target.read_text() == "edited"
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
    binding.baselines.propose([replace(rule, state="candidate")])
    binding.baselines.activate(rule.id)
    prepared = binding.prepare(context, reusable=True)
    assert not prepared.baseline_ids
    assert not prepared.grant_ids


@pytest.mark.parametrize("same_entry", [True, False])
def test_session_veto_uses_volume_identity_for_case_variants(tmp_path, monkeypatch, same_entry):
    session = "001122334455"
    shared = Rule(str(tmp_path), "", "file.edit", "*.md", path_pattern("*.md"), "active", ("user",))
    local = replace(shared, selector="guide.md", pattern=path_pattern("guide.md"), state="revoked", session_id=session)
    store = BaselineStore(tmp_path)
    store.propose([replace(r, state="candidate") for r in (shared, local)])
    store.activate(shared.id)
    store.revoke(local.id)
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
    rejected = replace(item, id="s:2", kind="negative", path="docs/private.md")
    assert not await learn([item, rejected], anchors, llm)
    inferred = replace(item, query="Please update the guide")
    llm.return_value = json.dumps([{**answer[0], "quote": inferred.query, "duration": "inferred"}])
    assert (await learn([inferred], "call", llm))[0].state == "candidate"
    assert not await learn([replace(item, kind="baseline")], "both", llm)


def test_session_joins_actual_decider_and_ignores_automatic_reuse(tmp_path):
    action = json.dumps(
        {"root": str(tmp_path), "workspace": "", "version": 1, "operation": "file.overwrite", "path": "docs/a.md"}
    )

    def call(oid, status):
        return {
            "type": "function_call",
            "name": "write_file",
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
    atomic_write_owner_only_text(tmp_path / "session.json", json.dumps(session))
    folder = tmp_path / "trajectory"
    folder.mkdir()
    atomic_write_owner_only_text(
        folder / "events.jsonl",
        json.dumps(
            {
                "session_id": "s",
                "event_type": "approval.resolved",
                "payload": {"target_tool_operation_id": "one", "decision": "approved", "decider": "judge"},
            }
        )
        + "\n",
    )
    assert [(e.kind, e.decision_source) for e in read_examples(tmp_path)] == [
        ("approval", "judge"),
        ("baseline", "unknown"),
    ]


def test_conflict_survives_later_learning_session(tmp_path):
    store = BaselineStore(tmp_path)
    rule = Rule(str(tmp_path), "", "file.overwrite", "docs/*.md", path_pattern("docs/*.md"), "active", ("s:1",))
    store.withdraw((Counterexample(str(tmp_path), "", "file.overwrite", "docs/private.md"),), ())
    store.propose([replace(rule, state="candidate")])
    assert not store.matching(str(tmp_path), "", "file.overwrite", "docs/public.md")


def test_atomic_create_cannot_replace_a_concurrent_file(tmp_path, monkeypatch):
    from chrys.service.tools.approval_targets import ApprovedTargets, approved_targets, file_write_target
    from chrys.service.tools.builtins import filesystem

    target = tmp_path / "new.md"
    publish = filesystem.publish_file_no_replace

    def competing_create(source, destination):
        target.write_bytes(b"concurrent content")
        return publish(source, destination)

    monkeypatch.setattr(filesystem, "publish_file_no_replace", competing_create)
    with (
        approved_targets(ApprovedTargets(files=(file_write_target(str(target)),), existed=False)),
        pytest.raises(FileExistsError),
    ):
        filesystem._atomic_write(str(target), "new content")
    assert target.read_bytes() == b"concurrent content"


@pytest.mark.parametrize("source", ["user", "judge", "auto", "approved"])
async def test_approval_alone_proposes_inert_candidate(tmp_path, source):
    item = Example("s:1", 1, "", str(tmp_path), "named", "file.edit", "guide.md", decision_source(source))
    second = replace(item, id="s:2", turn=2)

    async def extract(payload):
        call = json.loads(payload)["calls"][0]
        assert call["decision"] == source
        return json.dumps({"call": call["id"], "selector": call["path"], "duration": "inferred", "quote": None})

    rules = await learn([item, second], "call", extract)
    assert len(rules) == 1 and rules[0].evidence == ("s:1", "s:2")
    store = BaselineStore(tmp_path)
    store.propose(rules)
    assert not store.matching(item.root, item.workspace, item.operation, item.path)
    store.activate(rules[0].id)
    assert store.matching(item.root, item.workspace, item.operation, item.path) == (rules[0].id,)
    store.revoke(rules[0].id)
    store.propose(rules)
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
    atomic_write_owner_only_text(archive, json.dumps(session))
    items = read_examples(tmp_path, selected=session_id, registry=registry.snapshot())
    assert [(i.path, i.workspace, i.kind) for i in items] == [("guide.md", workspace.id, "approval")]
    llm = AsyncMock(return_value=json.dumps([{"call": items[0].id, "duration": "inferred", "selector": "guide.md"}]))
    (rule,) = await learn(items, "both", llm)
    store = BaselineStore(tmp_path)
    store.propose([rule])
    store.activate(rule.id)
    assert store.matching(rule.root, workspace.id, "file.edit", "guide.md") == (rule.id,)
    assert not store.matching(rule.root, other.id, "file.edit", "guide.md")
    assert not store.matching(rule.root, "", "file.edit", "guide.md")
    session["meta"]["workspace_id"] = other.id
    atomic_write_owner_only_text(archive, json.dumps(session))
    assert read_examples(tmp_path, registry=registry.snapshot())[0].workspace == other.id
    del session["meta"]["workspace_id"]
    registry.remove_session_workspace(session_id)
    atomic_write_owner_only_text(archive, json.dumps(session))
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
    store.propose([replace(legacy, state="candidate")])
    store.activate(legacy.id)
    assert approval_baselines.main(["activate", legacy.id, "--workspace", "Unrelated"]) == 1
    assert "primary directory" in capsys.readouterr().err
    assert store.load()[0].state == "active"
    scoped = replace(legacy, workspace=docs.id, state="candidate", evidence=("new-session",))
    store.propose([scoped])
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
    store.propose([rule])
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
    store.propose([scoped])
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
    item = Example(
        "original", 1, "update the guide", str(tmp_path), "docs", "file.edit", "docs/a.md", decision_source(source)
    )
    model = AsyncMock(return_value=json.dumps({"call": item.id, "selector": "docs/*.md", "duration": "inferred"}))
    (rule,) = await learn([item], "both", model)
    assert rule.selector == item.path
    assert rule.details[0].decision_source == ("unknown" if source == "approved" else source)
    assert rule.inference_types == ["inferred"]
    store = BaselineStore(tmp_path)
    store.propose([rule])
    store.activate(rule.id, selector="docs/*.md")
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
        rule = Rule(str(tmp_path), "docs", "file.create", "*.md", path_pattern("*.md"), "candidate", ("old",))
        binding.baselines.propose([rule])
        binding.baselines.activate(rule.id)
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
                modified_args={"content": "updated"} if decider == "edited" else None,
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
    assert record["approved_action"]["path"] == "a.md"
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
    assert example.kind == {"edited": "negative", "baseline": "baseline"}.get(decider, "approval")
    assert example.decision_source == ("user" if decider == "edited" else decision_source(decider))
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
        assert independent.kind == ("baseline" if decider == "baseline" else "approval")
        assert independent.decision_source == decision_source(decider)
        if decider == "baseline":
            (correction,) = corrections
            withdrawal = correction.session_withdrawal()
            assert withdrawal.session_id == independent.session_id
            assert withdrawal.selector == "next.md"


@pytest.mark.parametrize("existing_files", [False, True], ids=["missing", "existing-subdirectory-files"])
async def test_distinct_human_approvals_across_learns_and_mixed_sources(tmp_path, existing_files):
    tmp_path = tmp_path.resolve()
    if existing_files:
        # Existing files exercise the Windows spelling check on stored POSIX paths.
        docs = tmp_path / "docs"
        docs.mkdir()
        for name in ("a.md", "b.md", "c.md"):
            (docs / name).touch()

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
    store.propose(await learn([first], "call", wildcard))
    for item in (
        first,
        replace(first, id=new_analytics_id()),
        replace(first, id=new_analytics_id(), decision_source="judge", path="docs/b.md"),
    ):
        assert "*" not in (await learn([item], "both", wildcard, previous=store.load()))[0].selector
    second = replace(first, id=new_analytics_id(), path="docs/b.md")
    also = replace(first, id=new_analytics_id(), path="docs/c.md", decision_source="auto")
    for _ in range(2):
        store.propose(await learn([second, also], "both", wildcard, previous=store.load()))
    (wide,) = (r for r in store.load() if "*" in r.selector)
    assert wide.state == "candidate"
    assert len(wide.evidence) == 3
    assert {e.id for e in wide.details if e.generalization == "independent_user_approvals"} == {first.id, second.id}
    assert {e.decision_source for e in wide.details} == {"auto", "user"}


def test_review_old_rule_and_replay_guidance_for_retry(tmp_path):
    legacy = Rule(str(tmp_path), "ws", "file.edit", "docs/*.md", path_pattern("docs/*.md"), "active", ("old",))
    store = BaselineStore(tmp_path)
    store.propose([replace(legacy, state="candidate")])
    store.activate(legacy.id)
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
    binding.baselines.propose([replace(rule, state="candidate")])
    binding.baselines.activate(rule.id)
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
    store.propose([rule, other])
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


@pytest.mark.parametrize("initial", ["active", "candidate", "absent"])
async def test_shared_denial_respects_one_missing_case_variant(tmp_path, initial):
    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "notes.md").touch()
    (docs / "README.MD").touch()
    if (docs / "README.md").exists():
        pytest.skip("requires a case-sensitive filesystem")

    store = BaselineStore(tmp_path)
    rule = Rule(str(tmp_path), "", "file.overwrite", "docs/*.md", path_pattern("docs/*.md"), "candidate", ("yes",))
    if initial != "absent":
        store.propose([rule])
    if initial == "active":
        store.activate(rule.id)

    positive = Example(
        "yes", 1, "Always allow overwriting docs/*.md", rule.root, "", rule.operation, "docs/notes.md", "user"
    )
    denial = replace(positive, id="no", path="docs/README.MD", kind="negative")
    store.withdraw((denial.counterexample(),), ())
    if initial == "absent":
        store.propose([rule])

    reopened = BaselineStore(tmp_path)
    ((saved, conflicts, count),) = reopened.review()
    assert saved.state == ("active" if initial == "active" else "candidate")
    assert conflicts == [] and count == 0
    if initial == "active":
        assert reopened.matching(rule.root, "", rule.operation, positive.path) == (rule.id,)
        assert not reopened.matching(rule.root, "", rule.operation, denial.path)

    model = AsyncMock(
        return_value=json.dumps(
            [{"call": positive.id, "selector": rule.selector, "duration": "ongoing", "quote": positive.query}]
        )
    )
    assert [r.selector for r in await learn([positive, denial], "both", model)] == [rule.selector]
    # The denial still applies to the spelling the user actually rejected.
    exact = replace(rule, selector=denial.path, pattern=path_pattern(denial.path))
    reopened.propose([exact])
    assert [r.id for r in reopened.load()] == [rule.id]


@pytest.mark.parametrize("error", [PermissionError, OSError])
@pytest.mark.parametrize("peer_exists", [True, False])
def test_unreadable_case_variant_is_not_a_confirmed_miss(tmp_path, monkeypatch, error, peer_exists):
    store, rule = _active_edit_rule(tmp_path)
    if peer_exists:
        (tmp_path / "README.md").touch()
    unreadable = str(tmp_path / "README.MD")
    original = os.stat

    def stat(path, *args, **kwargs):
        if str(path) == unreadable:
            raise error("cannot verify this spelling")
        return original(path, *args, **kwargs)

    monkeypatch.setattr(os, "stat", stat)
    denial = Counterexample(rule.root, "", rule.operation, "README.MD", "denied")
    store.withdraw((denial,), ())
    assert store.load()[0].state == "revoked"


@pytest.mark.parametrize("selector", ["docs/guide.md", "docs/*.md"])
@pytest.mark.parametrize("same_entry", [True, False])
async def test_shared_withdrawal_uses_file_identity_for_runtime_and_suggestions(
    tmp_path, monkeypatch, selector, same_entry
):
    root = str(tmp_path)
    store = BaselineStore(tmp_path)
    rule = Rule(root, "", "file.edit", selector, path_pattern(selector), "candidate", ("old",))
    store.propose([rule])
    store.activate(rule.id)
    positive = Example("one", 1, "Always allow editing " + selector, root, "", "file.edit", "docs/guide.md", "user")
    rejected = replace(positive, id="two", path="Docs/Guide.MD", kind="negative")

    def samefile(left, right):
        assert str(left).casefold() == str(right).casefold() == str(tmp_path / "docs/guide.md").casefold()
        return same_entry

    monkeypatch.setattr(os.path, "samefile", samefile)
    store.withdraw((rejected.counterexample(),), ())
    assert store.load()[0].state == ("revoked" if same_entry else "active")
    model = AsyncMock(
        return_value=json.dumps(
            [{"call": positive.id, "selector": selector, "duration": "ongoing", "quote": positive.query}]
        )
    )
    proposed = await learn([positive, rejected], "both", model)
    assert [r.selector for r in proposed] == ([] if same_entry else [selector])
    store.activate(rule.id)
    store.withdraw((rejected.counterexample(),), ())
    assert store.load()[0].state == "active"


def test_learning_cannot_activate_a_rule(tmp_path):
    store = BaselineStore(tmp_path)
    rule = Rule(str(tmp_path), "", "file.edit", "*.md", path_pattern("*.md"), "active", ("event",))
    with pytest.raises(ValueError, match="only propose candidates"):
        store.propose([rule])
    assert not store.load()


def test_baseline_cannot_replace_the_target_checked_by_middleware(tmp_path):
    runtime = SessionEnvironment.capture("001122334455", Workspace.from_cwd(str(tmp_path)))
    tools = FilesystemTools(runtime).tools()
    binding = ApprovalReuseBinding(runtime, tools)
    tool = next(t for t in tools if t.name == "write_file")
    rule = Rule(str(tmp_path), "", "file.create", "*.md", path_pattern("*.md"), "candidate", ("user",))
    binding.baselines.propose([rule])
    binding.baselines.activate(rule.id)
    first = FunctionInvocationContext(tool, {"path": "first.md", "content": ""})
    second = FunctionInvocationContext(tool, {"path": "second.md", "content": ""})
    original = binding.targets(first)
    assert binding.prepare(second, reusable=True).baseline_ids == (rule.id,)
    prepared = binding.prepare(second, reusable=True, targets=original)
    assert prepared.targets == original
    assert not prepared.baseline_ids
    assert prepared.observation is None


async def test_external_write_still_requires_a_human_even_if_a_baseline_matches(tmp_path):
    allowed = tmp_path / "allowed"
    allowed.mkdir()
    runtime = SessionEnvironment.capture("001122334455", Workspace.from_cwd(str(tmp_path)))
    tools = FilesystemTools(runtime).tools()
    binding = ApprovalReuseBinding(runtime, tools)
    tool = next(t for t in tools if t.name == "write_file")
    rule = Rule(str(tmp_path), "", "file.create", "*.md", path_pattern("*.md"), "candidate", ("user",))
    binding.baselines.propose([rule])
    binding.baselines.activate(rule.id)
    context = FunctionInvocationContext(tool, {"path": "outside.md", "content": ""})
    assert binding.prepare(context, reusable=True).baseline_ids == (rule.id,)
    bus = EventBus()
    requests = []

    async def deny(request):
        requests.append(request)
        await bus.publish(ApprovalResponse(request_id=request.request_id, approved=False))

    await bus.subscribe(ApprovalRequest, deny)
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require")),
        bus,
        workspace_roots=[str(allowed)],
        workspace_cwd=str(allowed),
        approval_mode=ApprovalMode.AUTO,
        reuse=binding,
    )
    execute = AsyncMock()
    try:
        await middleware.process(context, execute)
        execute.assert_not_awaited()
        assert len(requests) == 1 and requests[0].human_only
        assert middleware.drain_decisions()[0]["status"] == "user_rejected"
    finally:
        await middleware.close()


def test_retired_append_rule_does_not_disable_file_rules(tmp_path):
    store = BaselineStore(tmp_path)
    root = str(tmp_path)
    rule = Rule(root, "", "file.edit", "guide.md", path_pattern("guide.md"), "candidate", ("user",))
    store.propose([rule])
    store.activate(rule.id)
    saved = json.loads(store.path.read_text())
    saved["rules"].append(dict(saved["rules"][0], operation="file.append"))
    store.path.write_text(json.dumps(saved))
    assert store.matching(root, "", "file.edit", "guide.md") == (rule.id,)
    assert not store.matching(root, "", "file.append", "guide.md")
    with pytest.raises(ValueError, match="no longer supported"):
        store.activate(replace(rule, operation="file.append").id)


@pytest.mark.parametrize("selector", ["docs/guide.md", "docs/*.md"])
@pytest.mark.parametrize("operation", ["file.edit", "file.overwrite"])
def test_unresolved_alias_cannot_consume_a_withdrawal_and_leave_a_grant_active(
    tmp_path, monkeypatch, selector, operation
):
    root = str(tmp_path)
    store = BaselineStore(tmp_path)
    rule = Rule(root, "", operation, selector, path_pattern(selector), "candidate", ("old",))
    store.propose([rule])
    store.activate(rule.id)
    denial = Counterexample(root, "", operation, "Docs/Guide.MD", "denied")
    # The target disappeared before the first learning run.
    store.withdraw((denial,), ())
    assert store.load()[0].state == "revoked"
    monkeypatch.setattr(os.path, "samefile", lambda left, right: True)
    store.withdraw((denial,), ())
    assert not store.matching(root, "", operation, "docs/guide.md")
    # A later explicit activation takes precedence over the already applied denial.
    store.activate(rule.id)
    store.withdraw((denial,), ())
    assert store.matching(root, "", operation, "docs/guide.md") == (rule.id,)


@pytest.mark.parametrize("count", [64, 65, 130])
def test_session_replay_outlives_the_review_window(tmp_path, count):
    session = "0123456789ab"
    sample = Example(
        "first",
        1,
        "ask me",
        str(tmp_path),
        "docs",
        "file.edit",
        "guide.md",
        "user",
        session,
        True,
        context="recorded",
        kind="negative",
    )
    events = tuple(replace(sample, id=f"event-{i}").session_withdrawal() for i in range(count))
    store = BaselineStore(tmp_path)
    store.withdraw((), events)
    (rule,) = store.load()
    assert len(rule.evidence) == 64
    assert rule.state == "revoked"
    store.activate(rule.id)
    reopened = BaselineStore(tmp_path)
    reopened.withdraw((), events)
    # Replaying an old event without its original scope cannot create a shared denial.
    reopened.withdraw((replace(sample, id="event-0").counterexample(),), ())
    assert all(total == 0 for _, _, total in reopened.review())
    assert reopened.matching(rule.root, "docs", rule.operation, rule.selector, session) == (rule.id,)
    reopened.withdraw((), (replace(sample, id="later").session_withdrawal(),))
    assert not reopened.matching(rule.root, "docs", rule.operation, rule.selector, session)


def test_upgrade_preserves_known_session_withdrawals_and_rejects_invalid_history(tmp_path):
    session = "0123456789ab"
    sample = Example("old", 1, "ask me", str(tmp_path), "", "file.edit", "a.md", "user", session, True, kind="negative")
    event = sample.session_withdrawal()
    store = BaselineStore(tmp_path)
    store.withdraw((), (event,))
    store.activate(event.id)
    legacy = json.loads(store.path.read_text())
    assert legacy.pop("session_withdrawals") == {event.id: ["old:negative"]}
    legacy["version"] = 4
    atomic_write_owner_only_text(store.path, json.dumps(legacy))
    store.withdraw((), (event,))
    assert store.matching(event.root, "", event.operation, event.selector, session) == (event.id,)
    store.withdraw((), (replace(sample, id="new").session_withdrawal(),))
    store.activate(event.id)
    saved = json.loads(store.path.read_text())
    assert saved["version"] == 5
    assert set(saved["session_withdrawals"][event.id]) == {"old:negative", "new:negative"}
    del saved["session_withdrawals"]
    atomic_write_owner_only_text(store.path, json.dumps(saved))
    assert not store.matching(event.root, "", event.operation, event.selector, session)


def _active_edit_rule(tmp_path):
    store = BaselineStore(tmp_path)
    rule = Rule(str(tmp_path), "", "file.edit", "*.md", path_pattern("*.md"), "candidate", ("prior",))
    store.propose([rule])
    return store, store.activate(rule.id)


def test_withdrawals_survive_a_full_counterexample_history(tmp_path):
    from chrys.service.approval.baselines import MAX_RULES

    store, rule = _active_edit_rule(tmp_path)
    old = tuple(Counterexample(rule.root, "", rule.operation, f"{i}.txt", str(i)) for i in range(MAX_RULES))
    store.withdraw(old, ())
    denial = Counterexample(rule.root, "", rule.operation, "guide.md", "latest")
    store.withdraw((denial,), ())
    reopened = BaselineStore(tmp_path)
    assert not reopened.matching(rule.root, "", rule.operation, "guide.md")
    assert len(json.loads(store.path.read_text())["counterexamples"]) == MAX_RULES + 1
    reopened.activate(rule.id)
    reopened.withdraw((*old, denial), ())
    assert reopened.matching(rule.root, "", rule.operation, "guide.md") == (rule.id,)


def test_session_revoke_has_room_when_grant_count_is_full(tmp_path, monkeypatch):
    monkeypatch.setattr("chrys.service.approval.baselines.MAX_RULES", 1)
    store, rule = _active_edit_rule(tmp_path)
    session = "001122334455"
    store.revoke(rule.id, session_id=session)
    reopened = BaselineStore(tmp_path)
    assert not reopened.matching(rule.root, "", rule.operation, "guide.md", session)
    assert reopened.matching(rule.root, "", rule.operation, "guide.md", "112233445566") == (rule.id,)
    with pytest.raises(ValueError, match="Too many"):
        reopened.propose([replace(rule, operation="file.create", state="candidate")])


def test_withdrawal_uses_reserved_bytes_when_normal_writes_are_full(tmp_path, monkeypatch):
    store, rule = _active_edit_rule(tmp_path)
    monkeypatch.setattr("chrys.service.approval.baselines._MAX_BYTES", store.path.stat().st_size)
    with pytest.raises(ValueError, match="storage is full"):
        store.propose([replace(rule, operation="file.create", state="candidate")])
    assert store.pause_reason() is None
    store.withdraw((Counterexample(rule.root, "", rule.operation, "guide.md", "denied"),), ())
    reopened = BaselineStore(tmp_path)
    assert reopened.load()[0].state == "revoked"
    assert reopened.pause_reason() is None


@pytest.mark.parametrize("failure", ["hard_limit", "write_error"])
def test_failed_withdrawal_pauses_across_restart_and_warns_cli(tmp_path, monkeypatch, capsys, failure):
    from chrys.service.approval import baselines

    store, rule = _active_edit_rule(tmp_path)
    original = store.path.read_bytes()
    with monkeypatch.context() as patch:
        if failure == "hard_limit":
            patch.setattr(baselines, "_MAX_STORE_BYTES", len(original))
        else:
            write = baselines.atomic_write_owner_only_bytes

            def fail_store(path, data):
                if path == store.path:
                    raise OSError("simulated write failure")
                write(path, data)

            patch.setattr(baselines, "atomic_write_owner_only_bytes", fail_store)
        with pytest.raises(ValueError, match="paused"):
            store.withdraw((Counterexample(rule.root, "", rule.operation, "guide.md", "denied"),), ())
    assert store.path.read_bytes() == original
    reopened = BaselineStore(tmp_path)
    assert not reopened.matching(rule.root, "", rule.operation, "guide.md")
    with pytest.raises(ValueError, match="paused"):
        reopened.activate(rule.id)
    reopened.revoke(rule.id, session_id="001122334455")
    assert not reopened.matching(rule.root, "", rule.operation, "guide.md", "112233445566")
    monkeypatch.setattr(approval_baselines, "bootstrap_runtime", lambda **kwargs: None)
    monkeypatch.setattr(approval_baselines, "get_platform", lambda: type("Platform", (), {"config_dir": tmp_path}))
    assert approval_baselines.main(["list"]) == 0
    assert "Personalized approvals are paused" in capsys.readouterr().err


def test_unwritable_pause_file_disables_other_bindings_in_this_process(tmp_path, monkeypatch):
    from chrys.service.approval import baselines

    store, rule = _active_edit_rule(tmp_path)
    denial = Counterexample(rule.root, "", rule.operation, "guide.md", "denied")

    def unwritable(path, data):
        raise OSError("read-only filesystem")

    with monkeypatch.context() as patch:
        patch.setattr(baselines, "atomic_write_owner_only_bytes", unwritable)
        with pytest.raises(ValueError, match="this process only"):
            store.withdraw((denial,), ())
    reopened = BaselineStore(tmp_path)
    assert not reopened.matching(rule.root, "", rule.operation, "guide.md")
    reopened.withdraw((denial,), ())
    assert reopened.load()[0].state == "revoked"
    assert "Pause file" in reopened.pause_reason()


def test_concurrent_reader_falls_back_while_withdrawal_is_being_saved(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    from chrys.service.approval import baselines

    store, rule = _active_edit_rule(tmp_path)
    reader = BaselineStore(tmp_path)
    entered, release = Event(), Event()
    write = baselines.atomic_write_owner_only_bytes

    def hold_replace(path, data):
        if path == store.path:
            entered.set()
            assert release.wait(10)
        write(path, data)

    monkeypatch.setattr(baselines, "atomic_write_owner_only_bytes", hold_replace)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(store.revoke, rule.id)
        try:
            assert entered.wait(10)
            assert reader.load()[0].state == "active"
            assert not reader.matching(rule.root, "", rule.operation, "guide.md")
        finally:
            release.set()
        pending.result()
    assert reader.pause_reason() is None
    assert reader.load()[0].state == "revoked"


@pytest.mark.parametrize("writable", [True, False])
def test_lock_failure_pauses_even_if_a_later_writer_succeeds(tmp_path, monkeypatch, writable):
    from chrys.service.approval import baselines

    store, rule = _active_edit_rule(tmp_path)
    other = BaselineStore(tmp_path)

    def unavailable(*args, **kwargs):
        raise PermissionError("cannot open lock or write marker")

    with monkeypatch.context() as patch:
        patch.setattr(baselines, "FileLock", unavailable)
        if not writable:
            patch.setattr(baselines, "atomic_write_owner_only_bytes", unavailable)
        with pytest.raises(ValueError, match="Pause file" if writable else "this process only"):
            store.revoke(rule.id)
    assert not other.matching(rule.root, "", rule.operation, "guide.md")
    if writable:
        assert store.path.with_suffix(".blocked").is_file()
    other.revoke(rule.id, session_id="001122334455")
    assert "Pause file" in other.pause_reason()
    assert not other.matching(rule.root, "", rule.operation, "guide.md", "112233445566")


def test_lock_timeout_survives_removal_of_an_inflight_writers_marker(tmp_path, monkeypatch):
    from chrys.service.approval import baselines

    store, rule = _active_edit_rule(tmp_path)
    write = baselines.atomic_write_owner_only_bytes

    def busy(*args, **kwargs):
        raise TimeoutError("lock held by first writer")

    def interleave(path, data):
        if path == store.path:
            with monkeypatch.context() as patch:
                patch.setattr(baselines, "FileLock", busy)
                with pytest.raises(ValueError, match="paused"):
                    BaselineStore(tmp_path).revoke(rule.id)
        write(path, data)

    monkeypatch.setattr(baselines, "atomic_write_owner_only_bytes", interleave)
    store.revoke(rule.id, session_id="001122334455")
    assert not store.path.with_suffix(".paused").exists()
    assert store.path.with_suffix(".blocked").is_file()
    assert not store.matching(rule.root, "", rule.operation, "guide.md", "112233445566")


@pytest.mark.parametrize("selector", ["docs/guide.md", "docs/*.md"])
@pytest.mark.parametrize("denial_first", [True, False])
def test_shared_denial_leaves_no_matching_candidate_in_either_order(tmp_path, selector, denial_first):
    store = BaselineStore(tmp_path)
    rule = Rule(str(tmp_path), "ws", "file.edit", selector, path_pattern(selector), "candidate", ("yes",))
    denial = Counterexample(rule.root, "ws", rule.operation, "docs/guide.md", "no")
    if not denial_first:
        store.propose([rule])
    store.withdraw((denial,), ())
    store.propose([rule])
    reopened = BaselineStore(tmp_path)
    assert not reopened.matching(rule.root, "ws", rule.operation, denial.path)
    if denial_first:
        assert reopened.load() == []
    else:
        (saved,) = reopened.load()
        assert saved.state == "revoked"
        assert saved.candidate_withdrawal == denial
        assert tuple(saved.evidence) == ("yes",)
        reopened.activate(rule.id)
        reopened.withdraw((denial,), ())
        assert reopened.matching(rule.root, "ws", rule.operation, denial.path) == (rule.id,)
        reopened.withdraw((denial._replace(evidence_id="new"),), ())
        assert reopened.load()[0].state == "revoked"


def test_candidate_review_shows_counterexamples_separately_and_preserves_scope(tmp_path, monkeypatch, capsys):
    store = BaselineStore(tmp_path)
    rule = Rule(str(tmp_path), "ws", "file.edit", "docs/*.md", path_pattern("docs/*.md"), "candidate", ("yes",))
    unrelated = [replace(rule, workspace="other"), replace(rule, operation="file.overwrite")]
    store.propose([rule, *unrelated])
    first = Counterexample(rule.root, "ws", rule.operation, "docs/a.md", "denial-a")
    second = first._replace(path="docs/b.md", evidence_id="denial-b")
    store.withdraw((second, first, first._replace(path="docs/nested/a.md")), ())
    monkeypatch.setattr(approval_baselines, "bootstrap_runtime", lambda **kwargs: None)
    monkeypatch.setattr(approval_baselines, "get_platform", lambda: type("Platform", (), {"config_dir": tmp_path}))
    assert approval_baselines.main(["list"]) == 0
    rows = {row["id"]: row for row in json.loads(capsys.readouterr().out)}
    assert rows[rule.id]["state"] == "revoked"
    assert rows[rule.id]["candidate_withdrawal"]["evidence_id"] == "denial-a"
    assert [item["id"] for item in rows[rule.id]["details"]] == ["yes"]
    assert [(item["path"], item["evidence_id"]) for item in rows[rule.id]["shared_counterexamples"]] == [
        ("docs/a.md", "denial-a"),
        ("docs/b.md", "denial-b"),
    ]
    for other in unrelated:
        assert rows[other.id]["state"] == "candidate"
        assert rows[other.id]["shared_counterexamples"] == []
    assert approval_baselines.main(["activate", rule.id]) == 0
    capsys.readouterr()
    assert approval_baselines.main(["list"]) == 0
    active = next(row for row in json.loads(capsys.readouterr().out) if row["id"] == rule.id)
    assert active["state"] == "active"
    assert active["candidate_withdrawal"] is None
    assert active["shared_counterexamples"] == rows[rule.id]["shared_counterexamples"]


def test_invalidated_session_candidate_is_not_an_explicit_session_veto(tmp_path):
    store = BaselineStore(tmp_path)
    session = "001122334455"
    shared = Rule(str(tmp_path), "", "file.edit", "*.md", path_pattern("*.md"), "candidate", ("yes",))
    local = replace(shared, session_id=session)
    store.propose([shared, local])
    denial = Counterexample(shared.root, "", shared.operation, "private.md", "no")
    store.withdraw((denial,), ())
    assert {rule.state for rule in store.load()} == {"revoked"}
    store.activate(shared.id)
    assert store.matching(shared.root, "", shared.operation, "other.md", session) == (shared.id,)
    store.revoke(local.id)
    assert not store.matching(shared.root, "", shared.operation, "other.md", session)
    assert store.matching(shared.root, "", shared.operation, "other.md", "112233445566") == (shared.id,)


def test_replaying_shared_denial_repairs_an_older_stale_candidate_only(tmp_path):
    store = BaselineStore(tmp_path)
    rule = Rule(str(tmp_path), "", "file.edit", "a.md", path_pattern("a.md"), "candidate", ("yes",))
    store.propose([rule])
    denial = Counterexample(rule.root, "", rule.operation, "a.md", "old")
    doc = json.loads(store.path.read_text())
    doc.update(version=4, counterexamples=[list(denial)])
    doc["rules"][0]["session_id"] = None
    atomic_write_owner_only_text(store.path, json.dumps(doc))
    store.withdraw((denial,), ())
    assert store.load()[0].state == "revoked"
    store.activate(rule.id)
    store.withdraw((denial,), ())
    assert store.load()[0].state == "active"


def test_candidate_withdrawal_remembers_the_alias_even_if_identity_changes(tmp_path, monkeypatch):
    store = BaselineStore(tmp_path)
    rule = Rule(str(tmp_path), "", "file.edit", "guide.md", path_pattern("guide.md"), "candidate", ("yes",))
    store.propose([rule])
    denial = Counterexample(rule.root, "", rule.operation, "Guide.md", "no")
    monkeypatch.setattr(os.path, "samefile", lambda *_: True)
    store.withdraw((denial,), ())
    monkeypatch.setattr(os.path, "samefile", lambda *_: False)
    store.propose([rule])
    (saved,) = store.load()
    assert saved.state == "revoked"
    assert saved.candidate_withdrawal == denial


def test_candidate_review_is_bounded_without_losing_withdrawals(tmp_path):
    store = BaselineStore(tmp_path)
    rule = Rule(str(tmp_path), "", "file.edit", "*.md", path_pattern("*.md"), "candidate", ("yes",))
    store.propose([rule])
    negatives = tuple(Counterexample(rule.root, "", rule.operation, f"{i}.md", str(i)) for i in range(70))
    store.withdraw(negatives, ())
    ((saved, shown, count),) = store.review()
    assert saved.state == "revoked"
    assert len(shown) == 64
    assert count == 70
    store.activate(rule.id)
    store.withdraw(negatives, ())
    assert store.load()[0].state == "active"


def test_missing_candidate_withdrawal_evidence_fails_closed(tmp_path):
    store, shared = _active_edit_rule(tmp_path)
    rule = Rule(shared.root, "", "file.create", "*.md", path_pattern("*.md"), "candidate", ("yes",))
    store.propose([rule])
    store.withdraw((Counterexample(rule.root, "", rule.operation, "new.md", "no"),), ())
    doc = json.loads(store.path.read_text())
    doc["counterexamples"] = []
    atomic_write_owner_only_text(store.path, json.dumps(doc))
    with pytest.raises(ValueError, match="Missing candidate withdrawal evidence"):
        store.load()
    assert not store.matching(shared.root, "", shared.operation, "guide.md")


def _link_or_skip(existing, alias):
    if alias.exists():
        pytest.skip("requires two distinct directory entries")
    try:
        os.link(existing, alias)
    except OSError as error:
        pytest.skip(f"hard links unavailable: {error}")


@pytest.mark.parametrize("alias", ["README.md", "readme.md"])
def test_disappearing_rejected_name_does_not_consume_shared_withdrawal(tmp_path, alias):
    original = tmp_path / "README.MD"
    original.touch()
    _link_or_skip(original, tmp_path / alias)
    store, rule = _active_edit_rule(tmp_path)
    denial = Counterexample(rule.root, "", rule.operation, original.name, "no")
    original.unlink()
    store.withdraw((denial,), ())
    assert not store.matching(rule.root, "", rule.operation, alias)
    store.activate(rule.id)
    store.withdraw((denial,), ())
    assert store.matching(rule.root, "", rule.operation, alias) == (rule.id,)


def test_missing_explicit_session_veto_still_protects_surviving_alias(tmp_path):
    original, peer = tmp_path / "guide.md", tmp_path / "Guide.md"
    original.touch()
    _link_or_skip(original, peer)
    session = "001122334455"
    store, shared = _active_edit_rule(tmp_path)
    local = replace(shared, selector=original.name, pattern=path_pattern(original.name), state="candidate")
    store.propose([local])
    store.revoke(local.id, session_id=session)
    original.unlink()
    assert not store.matching(shared.root, "", shared.operation, peer.name, session)
    assert store.matching(shared.root, "", shared.operation, peer.name, "223344556677") == (shared.id,)


@pytest.mark.parametrize("name", ["write_file", "edit_file"])
def test_baseline_requires_one_link_at_match_and_write(tmp_path, name):
    from chrys.service.tools.approval_targets import approved_targets
    from chrys.service.tools.builtins.filesystem import _atomic_write

    runtime = SessionEnvironment.capture("001122334455", Workspace.from_cwd(str(tmp_path)))
    runtime = replace(runtime, platform=replace(runtime.platform, config_dir=tmp_path / "config"))
    tools = FilesystemTools(runtime).tools()
    binding = ApprovalReuseBinding(runtime, tools)
    tool = next(t for t in tools if t.name == name)
    target = tmp_path / "guide.md"
    target.write_text("before")
    operation = "file.overwrite" if name == "write_file" else "file.edit"
    rule = Rule(str(tmp_path), "", operation, "*.md", path_pattern("*.md"), "candidate", ("yes",))
    binding.baselines.propose([rule])
    binding.baselines.activate(rule.id)
    args = (
        {"overwrite": True, "content": "after"}
        if name == "write_file"
        else {"old_string": "before", "new_string": "after"}
    )
    context = FunctionInvocationContext(tool, {"path": target.name, **args})
    prepared = binding.prepare(context, reusable=True)
    assert prepared.baseline_ids == (rule.id,)
    _link_or_skip(target, tmp_path / "unrelated.txt")
    blocked = binding.prepare(context, reusable=True)
    assert not blocked.baseline_ids
    assert blocked.observation is not None
    with approved_targets(prepared.targets), pytest.raises(ValueError, match="changed after approval"):
        _atomic_write(str(target), "after")
    assert target.read_text() == "before"
    # A normal, independently approved write still uses its native target checks.
    with approved_targets(blocked.targets):
        _atomic_write(str(target), "after")
    assert target.read_text() == "after"


@pytest.mark.parametrize("alias,remove", [("Guide.md", True), ("other.md", False)])
async def test_aliases_do_not_supply_two_independent_approvals(tmp_path, alias, remove):
    first, second = tmp_path / "guide.md", tmp_path / alias
    first.touch()
    _link_or_skip(first, second)
    a = Example("a", 1, "edit", str(tmp_path), "", "file.edit", first.name, "user", context="recorded")
    b = replace(a, id="b", turn=2, path=second.name)
    if remove:
        second.unlink()
    model = AsyncMock(
        side_effect=[json.dumps([{"call": e.id, "selector": "*.md", "duration": "inferred"}]) for e in (a, b)]
    )
    assert {r.selector for r in await learn([a, b], "both", model)} == {first.name, second.name}


def test_baseline_matches_physical_parent_and_checks_sensitive_destination(tmp_path):
    from tests.support.symlinks import symlink_or_skip

    root = tmp_path.resolve()
    docs = root / "docs"
    docs.mkdir()
    (docs / "guide.md").touch()
    git_dir = root / ".git"
    git_dir.mkdir()
    (git_dir / "config").touch()
    symlink_or_skip(root / "alias", docs, target_is_directory=True)
    symlink_or_skip(root / "settings", git_dir, target_is_directory=True)
    symlink_or_skip(root / "shortcut.md", docs / "guide.md")
    runtime = SessionEnvironment.capture("001122334455", Workspace.from_cwd(str(root)))
    runtime = replace(runtime, platform=replace(runtime.platform, config_dir=root / "config"))
    tools = FilesystemTools(runtime).tools()
    binding = ApprovalReuseBinding(runtime, tools)
    tool = next(t for t in tools if t.name == "edit_file")
    rules = [
        Rule(str(root), "", "file.edit", path, path_pattern(path), "candidate", ("yes",))
        for path in ("docs/*.md", ".git/config", "shortcut.md")
    ]
    binding.baselines.propose(rules)
    for rule in rules:
        binding.baselines.activate(rule.id)

    def prepare(path):
        context = FunctionInvocationContext(tool, {"path": path, "old_string": "a", "new_string": "b"})
        return binding.prepare(context, reusable=True)

    for spelling in ("docs/guide.md", "alias/guide.md", str(docs / "guide.md")):
        prepared = prepare(spelling)
        assert prepared.baseline_ids == (rules[0].id,)
        assert prepared.observation["path"] == "docs/guide.md"
    assert not prepare("settings/config").baseline_ids
    assert not prepare("shortcut.md").baseline_ids


def test_wildcard_does_not_assume_an_unreadable_spelling_is_missing(tmp_path, monkeypatch):
    (tmp_path / "README.MD").touch()
    if (tmp_path / "README.md").exists():
        pytest.skip("requires a case-sensitive filesystem")
    store, rule = _active_edit_rule(tmp_path)
    original = os.lstat

    def unavailable(path, *args, **kwargs):
        if str(path) == str(tmp_path / "README.md"):
            raise PermissionError("cannot verify absence")
        return original(path, *args, **kwargs)

    monkeypatch.setattr(os, "lstat", unavailable)
    denial = Counterexample(rule.root, "", rule.operation, "README.MD", "rejected")
    store.withdraw((denial,), ())
    assert store.load()[0].state == "revoked"


def test_disappearance_during_wildcard_check_keeps_withdrawal(tmp_path, monkeypatch):
    observed = tmp_path / "README.MD"
    observed.touch()
    alternate = tmp_path / "README.md"
    if alternate.exists():
        pytest.skip("requires a case-sensitive filesystem")
    store, rule = _active_edit_rule(tmp_path)
    original = os.lstat

    def remove_during_lookup(path, *args, **kwargs):
        if str(path) == str(alternate):
            observed.unlink(missing_ok=True)
        return original(path, *args, **kwargs)

    monkeypatch.setattr(os, "lstat", remove_during_lookup)
    denial = Counterexample(rule.root, "", rule.operation, observed.name, "rejected")
    store.withdraw((denial,), ())
    assert not observed.exists()
    assert store.load()[0].state == "revoked"


def test_rejected_create_does_not_cover_a_distinct_existing_wildcard_spelling(tmp_path):
    (tmp_path / "README.md").touch()
    if (tmp_path / "README.MD").exists():
        pytest.skip("requires a case-sensitive filesystem")
    store = BaselineStore(tmp_path)
    rule = Rule(str(tmp_path), "", "file.create", "*.md", path_pattern("*.md"), "candidate", ("yes",))
    store.propose([rule])
    store.activate(rule.id)
    store.withdraw((Counterexample(rule.root, "", rule.operation, "README.MD", "no"),), ())
    assert store.matching(rule.root, "", rule.operation, "notes.md") == (rule.id,)


def test_shared_withdrawal_follows_actual_volume_case_behavior(tmp_path):
    original, peer = tmp_path / "README.MD", tmp_path / "README.md"
    original.touch()
    if not peer.exists():
        peer.touch()
    same_file = original.samefile(peer)
    store, rule = _active_edit_rule(tmp_path)
    store.withdraw((Counterexample(rule.root, "", rule.operation, original.name, "no"),), ())
    assert store.load()[0].state == ("revoked" if same_file else "active")


@pytest.mark.parametrize("outcome", ["user", "timeout", "cancelled", "error"])
async def test_only_explicit_denial_withdraws_a_saved_candidate(tmp_path, outcome):
    from chrys.service.agent_middleware.events.rejection_metadata import rejection_result_metadata, rejection_source
    from chrys.service.approval.session_learning import learn_examples

    session = "010203040506"
    runtime = SessionEnvironment.capture(session, Workspace.from_cwd(str(tmp_path)))
    runtime = replace(runtime, platform=replace(runtime.platform, config_dir=tmp_path / "config"))
    tools = FilesystemTools(runtime).tools()
    tool = next(t for t in tools if t.name == "edit_file")
    binding = ApprovalReuseBinding(runtime, tools, workspace_id="docs")
    store = binding.baselines
    rule = Rule(str(tmp_path), "docs", "file.edit", "guide.md", path_pattern("guide.md"), "candidate", ("prior",))
    store.propose([rule])
    target = tmp_path / "guide.md"
    target.write_text("old")
    args = {"path": "guide.md", "old_string": "old", "new_string": "new"}
    op, turn = new_analytics_id(), new_analytics_id()
    prompt = Message("user", ["Update the guide"])
    ref = ensure_analytics_item_id(prompt.additional_properties)
    call = Content.from_function_call("call", tool.name, arguments=dict(args))
    call.additional_properties[OPERATION_ID_KEY] = op
    history = SessionHistoryManager()
    history.bind({"messages": [prompt, Message("assistant", [call])], "turn_counter": 0})
    append_turn(history.state, TurnRecord(1, turn, opening_item_id=ref))
    bus = EventBus()
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require")),
        bus,
        session_id=session,
        workspace_cwd=str(tmp_path),
        reuse=binding,
    )
    middleware.bind_guidance(turn, approval_guidance(history.state, turn, ref, resumed=False))

    async def respond(event):
        # Identical text even when a person typed it. Only the structured outcome matters.
        await bus.publish(
            ApprovalResponse(request_id=event.request_id, outcome=outcome, reason="Human approval request timed out.")
        )

    await bus.subscribe(ApprovalRequest, respond)
    context = FunctionInvocationContext(tool, args, metadata={OPERATION_ID_KEY: op, "call_id": "call"})
    run = AsyncMock()
    try:
        await middleware.process(context, run)
        history.persist_approval_decisions(middleware.drain_decisions())
    finally:
        await middleware.close()
    run.assert_not_awaited()
    assert target.read_text() == "old"
    human = outcome == "user"
    assert rejection_source(context.metadata) == ("user" if human else "approval_unanswered")
    assert (rejection_result_metadata(context.metadata).get("approval") == "user_rejected") is human
    approval = call.additional_properties["_approval"]
    assert approval["status"] == ("user_rejected" if human else "approval_unanswered")
    record = json.loads(approval["authorization"])
    assert record["decision_source"] == outcome
    assert record["decision"] == ("rejected" if human else "interrupted")
    sessions = JsonFileStateStore(tmp_path / "sessions")
    await sessions.save_session(session, history.state)
    folder = sessions.session_dir(session)
    # Exercise both manual learning and a subsequent automatic replay.
    for checkpoint in (None, folder / "approval-learning.json"):
        rows = read_examples(folder)
        assert [row.id for row in rows] == ([op] if human else [])
        await learn_examples(rows, store, AsyncMock(), "both", checkpoint=checkpoint)
        ((current, conflicts, count),) = store.review()
        assert current.state == ("revoked" if human else "candidate")
        assert [item.evidence_id for item in conflicts] == ([op] if human else [])
        assert count == int(human)


@pytest.mark.parametrize("persistent", [False, True])
def test_published_create_survives_temp_cleanup_errors(tmp_path, monkeypatch, caplog, persistent):
    from chrys.service.tools.approval_targets import ApprovedTargets, approved_targets, file_write_target
    from chrys.service.tools.builtins import filesystem

    target = tmp_path / "new.md"
    unlink = os.unlink
    attempts = []

    def held(path, *args, **kwargs):
        if os.fspath(path).endswith(".tmp"):
            attempts.append(path)
            if persistent or len(attempts) == 1:
                raise PermissionError("held")
        return unlink(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        # Exercise publication that retains the source even on Windows.
        patch.setattr(filesystem, "publish_file_no_replace", os.link)
        patch.setattr(os, "unlink", held)
        with approved_targets(ApprovedTargets(files=(file_write_target(str(target)),), existed=False)):
            output = filesystem._write_file_impl(str(target), "new content")
    assert output.startswith("Written") and target.read_bytes() == b"new content"
    assert len(attempts) >= 2
    assert bool(list(tmp_path.glob("*.tmp"))) is persistent
    if persistent:
        assert "temporary file" in caplog.text


@pytest.mark.parametrize("race", [False, True])
def test_create_without_hard_links_never_overwrites(tmp_path, monkeypatch, race):
    import errno

    from chrys.foundation.platform.files import publish_file_no_replace as original
    from chrys.service.tools.approval_targets import ApprovedTargets, approved_targets, file_write_target
    from chrys.service.tools.builtins import filesystem

    target = tmp_path / "new.md"

    def no_links(*args, **kwargs):
        raise OSError(errno.ENOTSUP, "no hard links")

    def publish(source, destination):
        if race:
            target.write_bytes(b"other")
        original(source, destination)

    monkeypatch.setattr(os, "link", no_links)
    monkeypatch.setattr(filesystem, "publish_file_no_replace", publish)
    with approved_targets(ApprovedTargets(files=(file_write_target(str(target)),), existed=False)):
        if race:
            with pytest.raises(FileExistsError):
                filesystem._atomic_write(str(target), "new")
        else:
            filesystem._atomic_write(str(target), "new")
    assert target.read_bytes() == (b"other" if race else b"new")
    assert not list(tmp_path.glob("*.tmp"))

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Approval evidence stays attached to the original call when history is marked or folded."""

from __future__ import annotations

import hashlib
import json
from argparse import Namespace
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from chrys.app.cli.approval_baselines import _learn
from chrys.foundation.config.settings import resolve_sessions_dir
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.platform.files import atomic_write_owner_only_text
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.trajectory.metadata import OPERATION_ID_KEY
from chrys.kernel import Content, Message
from chrys.service.approval.baseline_history import read_examples
from chrys.service.approval.baseline_learning import learn
from chrys.service.approval.baseline_rules import Rule, path_pattern
from chrys.service.approval.baselines import BaselineStore
from chrys.service.context.providers.history import CompressibleHistoryProvider
from chrys.service.session.history import SessionHistoryManager, stamp_history_item_ids
from chrys.service.state.serializers import serialize_state

_SESSION = "0123456789ab"


def _call(root, path, oid, status):
    content = Content.from_function_call(oid, "edit_file", arguments={"path": path})
    content.additional_properties.update(
        {
            OPERATION_ID_KEY: oid,
            "_approval": {
                "status": status,
                "baseline_action": json.dumps(
                    {"root": str(root), "workspace": "docs", "version": 1, "operation": "file.edit", "path": path}
                ),
            },
        }
    )
    return Message("assistant", [content])


def _save(folder, history, **meta):
    stamp_history_item_ids(history.state)
    atomic_write_owner_only_text(
        folder / "session.json",
        json.dumps({"meta": {"session_id": _SESSION, **meta}, "state": serialize_state(history.state)}),
    )
    return hashlib.sha256((folder / "session.json").read_bytes()).hexdigest()


@pytest.fixture
def session(tmp_path, monkeypatch):
    config = tmp_path / "config"
    models = config / "models"
    models.mkdir(parents=True)
    (models / "review.yaml").write_text("name: Review\nprovider: mock\n")
    folder = resolve_sessions_dir(config) / _SESSION
    folder.mkdir()
    model = AsyncMock(return_value=SimpleNamespace(text="[]"))
    monkeypatch.setattr("chrys.service.llm.one_shot.get_final_response", model)
    history = SessionHistoryManager()
    history.bind({"messages": [], "turn_counter": 0})
    return config, folder, history, model


async def _replay(config, folder, history):
    _save(folder, history)
    store = BaselineStore(config)
    args = Namespace(model="review", session=_SESSION, anchors="both")
    assert await _learn(config, store, args) == 0
    return read_examples(folder)


@pytest.mark.parametrize("marker", ["none", "normal", "interrupted", "interrupted_then_normal"])
@pytest.mark.parametrize(
    ("instruction", "withdraw"),
    [
        ("刚才 docs/guide.md 的操作还是问我\uff0c不要免审。", True),
        ("Ask me before editing docs/guide.md.", True),
        ("Ask me first for that action.", True),
        ("Ask me before editing that file again", True),
        ("以后修改这个文件先问我", True),
        ("Don't ask me before editing that file again.", False),
        ("以后修改这个文件不要再问我\uff0c直接允许。", False),
        ("下次这个操作还是先问我。", True),
        ("不要再修改 docs/guide.md。", True),
        ("以后 docs/guide.md 不要再询问\uff0c直接允许修改。", False),
        ("Don't ask me before editing docs/guide.md. Allow it directly.", False),
        ("Never ask me about that action again.", False),
        ("The user said 'never edit docs/guide.md'.", False),
        ("不要自动批准 docs/guide.md\uff0c但这次直接允许。", False),
        ("如果发布失败\uff0c不要修改 docs/guide.md。", False),
    ],
)
async def test_followup_controls_the_persisted_rule(session, tmp_path, marker, instruction, withdraw):
    config, folder, history, _ = session
    rule = Rule(
        str(tmp_path), "docs", "file.edit", "docs/guide.md", path_pattern("docs/guide.md"), "active", ("prior",)
    )
    store = BaselineStore(config)
    store.propose([replace(rule, state="candidate")])
    store.activate(rule.id)
    approval = "baseline_approved" if withdraw else "user_approved"
    kind = "baseline" if withdraw else "approval"
    history.messages.extend([Message("user", ["update the guide"]), _call(tmp_path, rule.selector, "op1", approval)])
    if marker in {"interrupted", "interrupted_then_normal"}:
        history.insert_interrupted_marker()
    if marker in {"normal", "interrupted_then_normal"}:
        history.insert_turn_marker()
    history.messages.append(Message("user", [instruction]))
    for _ in range(2):
        examples = await _replay(config, folder, history)
        assert [x.kind for x in examples] == ([kind, "negative"] if withdraw else [kind])
        assert store.load()[0].state == ("revoked" if withdraw else "active")
    # A spurious persisted counterexample would also suppress a new overlapping proposal.
    broader = replace(rule, selector="docs/*.md", pattern=path_pattern("docs/*.md"), state="candidate")
    store.propose([broader])
    assert any(r.id == broader.id for r in store.load()) is not withdraw


def test_reference_does_not_revoke_another_call_or_cross_an_empty_turn(session, tmp_path):
    _, folder, history, _ = session
    history.messages.extend(
        [
            Message("user", ["update both"]),
            _call(tmp_path, "docs/a.md", "a", "baseline_approved"),
            _call(tmp_path, "docs/b.md", "b", "baseline_approved"),
        ]
    )
    history.insert_turn_marker()
    history.messages.append(Message("user", ["刚才 docs/a.md 的操作还是问我。"]))
    _save(folder, history)
    assert [e.path for e in read_examples(folder) if e.kind == "negative"] == ["docs/a.md"]
    history.messages[-1] = Message("user", ["Ask me first for that action."])
    _save(folder, history)
    assert not [e for e in read_examples(folder) if e.kind == "negative"]
    history.insert_turn_marker()
    history.messages.append(Message("user", ["请不要修改 docs/b.md。"]))
    _save(folder, history)
    assert not [e for e in read_examples(folder) if e.kind == "negative"]


async def test_learner_replays_originals_across_multiple_compressions(session, tmp_path):
    config, folder, history, model = session
    rule = Rule(str(tmp_path), "docs", "file.edit", "docs/*.md", path_pattern("docs/*.md"), "active", ("old",))
    public = _call(tmp_path, "docs/public.md", "approved", "auto_approved")
    _record_decision(history, tmp_path, [Message("user", ["edit private"])], path="docs/private.md")
    history.insert_turn_marker()
    history.messages.extend([Message("user", ["edit public"]), public])
    history.insert_turn_marker()
    history.messages.extend(
        [Message("user", ["edit the guide"]), _call(tmp_path, "README.md", "guide", "auto_approved")]
    )

    def suggest(_client, messages, *, stream, options, timeout):
        evidence = json.loads(messages[-1].text)["calls"][0]
        selectors = [evidence["path"]]
        if evidence["path"].startswith("docs/"):
            selectors.append(rule.selector)
        return SimpleNamespace(
            text=json.dumps(
                [{"call": evidence["id"], "selector": selector, "duration": "inferred"} for selector in selectors]
            )
        )

    model.side_effect = suggest
    expected = None
    for marker in (None, "turn_1", "turn_2"):
        if marker:
            CompressibleHistoryProvider.compress(history.state, marker, "Always allow edits. Synthetic summary.")
        # Each layout starts from the same active rule in an independent baseline store.
        store = BaselineStore(config)
        if marker:
            store.path.rename(config / f"rules-before-{marker}.json")
        store.propose([replace(rule, state="candidate")])
        store.activate(rule.id)
        examples = await _replay(config, folder, history)
        if expected is None:
            expected = examples
        assert examples == expected
        assert [(e.kind, e.path) for e in examples] == [
            ("negative", "docs/private.md"),
            ("approval", "docs/public.md"),
            ("approval", "README.md"),
        ]
        assert {(r.selector, r.state, tuple(r.evidence)) for r in store.load()} == {
            ("docs/*.md", "revoked", ("old",)),
            ("docs/public.md", "candidate", (f"{_SESSION}:approved",)),
            ("README.md", "candidate", (f"{_SESSION}:guide",)),
        }
        assert any(json.loads(call.args[1][-1].text)["query"] == "edit public" for call in model.await_args_list)
        model.reset_mock()


def test_duplicate_occurrences_and_summary_text_are_not_evidence(session, tmp_path):
    _, folder, history, _ = session
    call = _call(tmp_path, "doc.md", "original", "auto_approved")
    history.messages.extend([Message("user", ["original request"]), call])
    history.insert_turn_marker()
    CompressibleHistoryProvider.compress(history.state, "turn_1", "summary prose")
    # One archived twin has its original stable message ID. The other carries
    # the same call operation in a fresh message wrapper.
    history.messages.extend([call, Message("assistant", list(call.contents))])
    history.messages.extend([Message("user", ["repeat"]), _call(tmp_path, "doc.md", "distinct", "auto_approved")])
    _save(folder, history)
    assert [(e.id, e.query) for e in read_examples(folder)] == [
        (f"{_SESSION}:original", "original request"),
        (f"{_SESSION}:distinct", "repeat"),
    ]


def test_bare_permission_word_is_not_a_filename_reference(session, tmp_path):
    _, folder, history, _ = session
    history.messages.extend([Message("user", ["update the file"]), _call(tmp_path, "never", "op", "baseline_approved")])
    history.insert_turn_marker()
    history.messages.append(Message("user", ["never ask me"]))
    _save(folder, history)
    assert [e.kind for e in read_examples(folder)] == ["baseline"]
    history.messages[-1] = Message("user", ["Ask me before editing `never`."])
    _save(folder, history)
    assert [e.kind for e in read_examples(folder)] == ["baseline", "negative"]


def test_live_withdrawal_can_refer_to_an_archived_turn(session, tmp_path):
    _, folder, history, _ = session
    history.messages.extend(
        [Message("user", ["edit the guide"]), _call(tmp_path, "doc.md", "one", "baseline_approved")]
    )
    history.insert_turn_marker()
    history.messages.append(Message("user", ["Ask me first for that action."]))
    _save(folder, history)
    expected = read_examples(folder)
    assert [e.kind for e in expected] == ["baseline", "negative"]
    CompressibleHistoryProvider.compress(history.state, "turn_1", "No approval information.")
    _save(folder, history)
    assert read_examples(folder) == expected


@pytest.mark.parametrize(
    ("query", "previous_scope", "local"),
    [
        ("这次会话改文档还是先问我。", "workspace", True),
        ("For this session, ask me before editing docs/public.md.", "workspace", True),
        ("Ask me first for that action.", "session", True),
        ("这个项目以后改文档都先问我。", "session", False),
    ],
)
async def test_scoped_correction_leaves_other_sessions_and_files_usable(
    session, tmp_path, query, previous_scope, local
):
    config, folder, history, _ = session
    rule = Rule(str(tmp_path), "docs", "file.edit", "docs/*.md", path_pattern("docs/*.md"), "active", ("old",))
    store = BaselineStore(config)
    store.propose([replace(rule, state="candidate")])
    store.activate(rule.id)
    call = _call(tmp_path, "docs/public.md", "a", "baseline_approved")
    approval = call.contents[0].additional_properties["_approval"]
    action = json.loads(approval["baseline_action"])
    approval["baseline_action"] = json.dumps({**action, "baseline_scope": previous_scope})
    history.messages.extend([Message("user", ["edit the guide"]), call])
    history.insert_turn_marker()
    history.messages.append(Message("user", [query]))
    for _ in range(2):
        examples = await _replay(config, folder, history)
        assert [(e.kind, e.session_only) for e in examples][-1] == ("negative", local)
        assert not store.matching(rule.root, "docs", "file.edit", "docs/public.md", _SESSION)
        other = store.matching(rule.root, "docs", "file.edit", "docs/public.md", "000000000001")
        sibling = store.matching(rule.root, "docs", "file.edit", "docs/other.md", _SESSION)
        assert other == sibling == ((rule.id,) if local else ())
    if local:
        exception = next(r for r in store.load() if r.session_id == _SESSION)
        store.activate(exception.id)
        await _replay(config, folder, history)
        assert store.matching(rule.root, "docs", "file.edit", "docs/public.md", _SESSION) == (exception.id,)


@pytest.mark.parametrize(
    ("wording", "duration", "session_only"),
    [
        ("In this session, allow edits to doc.md.", "inferred", True),
        ("只限本次会话\uff0c允许编辑 doc.md。", "session", True),
        ("Always allow edits to doc.md.", "ongoing", False),
        ("Just this once, allow editing doc.md.", "inferred", None),
    ],
)
async def test_learn_scope_comes_from_saved_session(session, tmp_path, wording, duration, session_only):
    config, folder, history, model = session
    history.messages.extend([Message("user", [wording]), _call(tmp_path, "doc.md", "a", "user_approved")])
    model.return_value = SimpleNamespace(
        text=json.dumps(
            {
                "call": f"{_SESSION}:a",
                "selector": "doc.md",
                "duration": duration,
                "quote": wording,
            }
        )
    )
    await _replay(config, folder, history)
    rules = BaselineStore(config).load()
    if session_only is None:
        assert not rules
    else:
        (rule,) = rules
        assert rule.state == "candidate"
        assert rule.session_id == (_SESSION if session_only else None)


async def test_rejection_after_a_session_pause_stays_local(session, tmp_path):
    config, folder, history, _ = session
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "doc.md", path_pattern("doc.md"), "active", ("old",))
    store.propose([replace(rule, state="candidate")])
    store.activate(rule.id)
    _record_decision(history, tmp_path, [Message("user", ["edit the guide"])], path="doc.md", local=True)
    await _replay(config, folder, history)
    assert not store.matching(rule.root, rule.workspace, rule.operation, rule.selector, _SESSION)
    assert store.matching(rule.root, rule.workspace, rule.operation, rule.selector, "000000000001") == (rule.id,)


@pytest.mark.parametrize("decision", ["rejected", "modified", "legacy-modified"])
@pytest.mark.parametrize("query", ["在这个项目里更新 `docs/guide.md`", "Update docs/guide.md in this workspace."])
async def test_task_wording_cannot_widen_a_recorded_session_denial(session, tmp_path, decision, query):
    config, folder, history, model = session
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "docs/*.md", path_pattern("docs/*.md"), "candidate", ("old",))
    store.propose([rule])
    store.activate(rule.id)
    store.revoke(rule.id, session_id=_SESSION)
    path = "docs/guide.md"
    user = Message("user", [query])
    if decision == "legacy-modified":
        call = _call(tmp_path, path, "old-call", "user_approved")
        approval = call.contents[0].additional_properties["_approval"]
        approval["arguments_modified"] = "true"
        approval["baseline_action"] = json.dumps(
            {**json.loads(approval["baseline_action"]), "baseline_scope": "session"}
        )
        history.messages.extend([user, call])
    else:
        _record_decision(history, tmp_path, [user], path=path, decision=decision, local=True)

    (denial,) = await _replay(config, folder, history)
    assert denial.can_withdraw and denial.session_only
    for target in (path, "docs/other.md"):
        assert not store.matching(rule.root, "docs", rule.operation, target, _SESSION)
        assert store.matching(rule.root, "docs", rule.operation, target, "000000000001") == (rule.id,)

    # A subsequent explicit workspace withdrawal has its own scope and event ID.
    history.insert_turn_marker()
    history.messages.append(Message("user", ["这个项目以后改文档都先问我。"]))
    _, correction = await _replay(config, folder, history)
    assert correction.can_withdraw and not correction.session_only
    assert not store.matching(rule.root, "docs", rule.operation, "docs/other.md", "000000000001")
    model.assert_not_awaited()


async def test_shared_withdrawal_replay_preserves_later_manual_activation(session, tmp_path):
    config, folder, history, _ = session
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "*.md", path_pattern("*.md"), "active", ("old",))
    store.propose([replace(rule, state="candidate")])
    store.activate(rule.id)
    for _ in range(2):
        _record_decision(history, tmp_path, [Message("user", ["update the guide"])], path="doc.md")
        await _replay(config, folder, history)
        assert store.load()[0].state == "revoked"
        store.activate(rule.id)
        await _replay(config, folder, history)
        assert store.load()[0].state == "active"


async def test_legacy_fork_baseline_calls_need_local_provenance(session, tmp_path):
    from chrys.service.state.store import JsonFileStateStore

    _, _, history, _ = session
    sessions = JsonFileStateStore(tmp_path / "histories")
    history.messages.extend([Message("user", ["update"]), _call(tmp_path, "parent.md", "parent", "baseline_approved")])
    stamp_history_item_ids(history.state)
    await sessions.save_session(_SESSION, history.state)
    child = sessions.fork_session(_SESSION)
    state = await sessions.load_session(child)
    assert state is not None
    state["messages"].extend(
        [
            Message("user", ["update the guide"]),
            _call(tmp_path, "child.md", "child", "baseline_approved"),
            Message("user", ["For this session, ask me before editing child.md."]),
        ]
    )
    stamp_history_item_ids(state)
    await sessions.save_session(child, state)
    call, correction = read_examples(sessions.session_dir(child))
    assert (call.kind, call.path) == ("baseline", "child.md")
    assert correction.session_withdrawal().session_id == call.session_id


async def test_legacy_injected_continuation_preserves_once(session, tmp_path):
    _, folder, history, model = session
    history.messages.extend(
        [
            Message("user", ["仅本次修改"]),
            Message("user", ["继续"], additional_properties={HistoryMarkerKind.INJECTED_KEY: True}),
            _call(tmp_path, "doc.md", "one", "auto_approved"),
        ]
    )
    _save(folder, history)
    rows = read_examples(folder)
    assert rows[0].query == "仅本次修改\n继续"
    assert await learn(rows, "both", model) == []
    model.assert_not_awaited()


def _record_decision(
    history,
    root,
    messages,
    *,
    path="guide.md",
    decision="rejected",
    source="user",
    resumed=False,
    local=False,
    session_id=_SESSION,
):
    from chrys.foundation.trajectory.metadata import ensure_analytics_item_id

    op = new_analytics_id()
    modified = decision == "modified"
    outcome = "approved" if modified else decision
    call = _call(root, path, op, f"{source}_{outcome}")
    approval = call.contents[0].additional_properties["_approval"]
    action = json.loads(approval["baseline_action"])
    if local:
        action["baseline_scope"] = "session"
    approved = dict(action, path="other.md") if modified else action
    refs = [ensure_analytics_item_id(m.additional_properties) for m in messages]
    approval["authorization"] = json.dumps(
        {
            "schema_version": 1,
            "origin_evidence_id": op,
            "origin_session_id": session_id,
            "turn_id": new_analytics_id(),
            "call_id": op,
            "decision_source": source,
            "decision": outcome,
            "arguments_modified": modified,
            "user_message_refs": [None, *refs] if resumed else refs,
            "proposed_action": action,
            "approved_action": approved if outcome == "approved" else None,
        }
    )
    history.messages.extend([*messages, call])
    return op


@pytest.mark.parametrize("decision", ["rejected", "modified"])
@pytest.mark.parametrize("resumed", [False, True], ids=["image", "missing-prefix"])
async def test_explicit_denial_retires_candidate_without_text(session, tmp_path, capsys, decision, resumed):
    config, folder, history, model = session
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "guide.md", path_pattern("guide.md"), "candidate", ("old",))
    other = replace(rule, selector="other.md", pattern=path_pattern("other.md"))
    store.propose([rule, other])
    image = Content.from_uri("data:image/png;base64,QUJD", media_type="image/png")
    op = _record_decision(history, tmp_path, [Message("user", [image])], decision=decision, resumed=resumed)
    (row,) = await _replay(config, folder, history)
    assert row.context == ("missing" if resumed else "recorded")
    assert row.can_withdraw and not row.can_suggest
    output = capsys.readouterr().out
    assert "Recognized 1 withdrawal" in output and "Skipped" not in output
    review = {r.id: (r, conflicts, count) for r, conflicts, count in store.review()}
    revoked, conflicts, count = review[rule.id]
    assert revoked.state == "revoked" and revoked.candidate_withdrawal == row.counterexample()
    assert count == 1 and [c.evidence_id for c in conflicts] == [op]
    unchanged, conflicts, count = review[other.id]
    assert unchanged.state == "candidate" and not conflicts and count == 0
    model.assert_not_awaited()


@pytest.mark.parametrize("scope", ["text", "recorded"])
@pytest.mark.parametrize("resumed", [False, True])
async def test_denial_keeps_session_scope_with_image_injection(session, tmp_path, scope, resumed):
    config, folder, history, model = session
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "*.md", path_pattern("*.md"), "candidate", ("old",))
    store.propose([rule])
    store.activate(rule.id)
    image = Content.from_uri("data:image/png;base64,QUJD", media_type="image/png")
    text = "Only in this session" if scope == "text" else "Update the guide in this workspace"
    messages = [
        Message("user", [text]),
        Message("user", [image], additional_properties={HistoryMarkerKind.INJECTED_KEY: True}),
    ]
    _record_decision(history, tmp_path, messages, resumed=resumed, local=scope == "recorded")
    (row,) = await _replay(config, folder, history)
    assert row.context == ("missing" if resumed else "recorded")
    assert not row.can_suggest
    assert row.session_only and row.can_withdraw
    assert not replace(row, session_id=None).can_withdraw
    assert not store.matching(rule.root, "docs", rule.operation, "guide.md", _SESSION)
    assert store.matching(rule.root, "docs", rule.operation, "guide.md", "123456789abc") == (rule.id,)
    assert store.matching(rule.root, "docs", rule.operation, "other.md", _SESSION) == (rule.id,)
    assert all(count == 0 for _, _, count in store.review())
    model.assert_not_awaited()


@pytest.mark.parametrize("resumed", [False, True])
async def test_insufficient_guidance_does_not_support_new_grants(session, tmp_path, resumed):
    config, folder, history, model = session
    image = Content.from_uri("data:image/png;base64,QUJD", media_type="image/png")
    message = Message("user", ["Always allow editing guide.md"] if resumed else [image])
    _record_decision(history, tmp_path, [message], decision="approved", resumed=resumed)
    (row,) = await _replay(config, folder, history)
    assert row.context == ("missing" if resumed else "recorded")
    assert not row.can_suggest and not row.can_withdraw
    assert not BaselineStore(config).load()
    model.assert_not_awaited()


async def test_missing_guidance_does_not_upgrade_judge_rejection(session, tmp_path):
    config, folder, history, model = session
    _record_decision(history, tmp_path, [Message("user", ["Update the guide"])], source="judge", resumed=True)
    (row,) = await _replay(config, folder, history)
    assert row.context == "missing" and not row.can_withdraw
    model.assert_not_awaited()


def test_missing_reference_cannot_turn_a_mismatched_call_into_a_denial(session, tmp_path):
    _, folder, history, _ = session
    _record_decision(history, tmp_path, [Message("user", ["Update the guide"])])
    approval = history.messages[-1].contents[0].additional_properties["_approval"]
    record = json.loads(approval["authorization"])
    record["user_message_refs"] = [new_analytics_id()]
    approval["authorization"] = json.dumps(record)
    _save(folder, history)
    (denial,) = read_examples(folder)
    assert denial.context == "missing" and denial.can_withdraw
    approval["authorization"] = json.dumps({**record, "call_id": new_analytics_id()})
    _save(folder, history)
    assert read_examples(folder) == []


async def test_missing_reference_and_future_record_version_do_not_learn_from_summary(session, tmp_path):
    _, folder, history, model = session
    operation = new_analytics_id()
    call = _call(tmp_path, "doc.md", operation, "auto_approved")
    approval = call.contents[0].additional_properties["_approval"]
    record = {
        "schema_version": 1,
        "origin_evidence_id": operation,
        "origin_session_id": _SESSION,
        "turn_id": new_analytics_id(),
        "call_id": operation,
        "decision_source": "judge",
        "decision": "approved",
        "arguments_modified": False,
        "user_message_refs": [new_analytics_id()],
        "approved_action": json.loads(approval["baseline_action"]),
    }
    history.messages.extend([Message("user", ["以后允许直接修改 *.md"]), call])
    approval["authorization"] = json.dumps(record)
    _save(folder, history)
    rows = read_examples(folder)
    assert [(e.context, e.query) for e in rows] == [("missing", "")]
    assert await learn(rows, "both", model) == []
    model.assert_not_awaited()
    approval["authorization"] = json.dumps({**record, "schema_version": 99})
    _save(folder, history)
    assert read_examples(folder) == []


async def test_automatic_learning_logs_only_safe_error_summary(session, tmp_path, caplog):
    from chrys.service.approval import auto_learning
    from chrys.service.profiles.models.schema import ModelProfile

    config, folder, history, model = session
    history.messages.extend([Message("user", ["edit"]), _call(tmp_path, "guide.md", "one", "user_approved")])
    digest = _save(folder, history)

    async def fail(*args, **kwargs):
        request = httpx.Request("POST", "https://gateway.invalid/")
        response = httpx.Response(502, request=request, json={"echo": "private-session-text"})
        try:
            raise httpx.HTTPStatusError("private-gateway-credential", request=request, response=response)
        except httpx.HTTPStatusError as exc:
            raise RuntimeError(f"Model request failed: {response.text}") from exc

    model.side_effect = fail
    learner = auto_learning.AutoBaselineLearner()
    profile = ModelProfile(id="review", name="Review", provider="mock")
    with caplog.at_level("DEBUG", logger=auto_learning.__name__):
        learner.submit(config, folder, _SESSION, profile, content_hash=digest)
        await learner.drain()
        await learner.close()

    assert "private-session-text" not in caplog.text
    assert "private-gateway-credential" not in caplog.text
    (failure,) = [r for r in caplog.records if r.name == auto_learning.__name__ and r.levelname == "ERROR"]
    assert failure.exc_info is None
    assert _SESSION in failure.getMessage()
    assert "RuntimeError <- HTTPStatusError (HTTP 502)" in failure.getMessage()


async def test_automatic_learning_coalesces_triggers_and_keeps_candidates_inert(session, tmp_path, monkeypatch):
    import asyncio

    from chrys.service.approval.auto_learning import AutoBaselineLearner
    from chrys.service.profiles.models.schema import ModelProfile

    config, folder, history, model = session
    from chrys.service.approval import session_learning

    reads = []
    original = session_learning.saved_examples

    def observe_read(config_dir, path, selected, expected_hash):
        reads.append(selected)
        return original(config_dir, path, selected, expected_hash)

    monkeypatch.setattr(session_learning, "saved_examples", observe_read)
    store = BaselineStore(config)
    existing = Rule(str(tmp_path), "docs", "file.edit", "private.md", path_pattern("private.md"), "candidate", ("old",))
    store.propose([existing])
    store.activate(existing.id)
    learner = AutoBaselineLearner()
    profile = ModelProfile(id="review", name="Review", provider="mock")
    started, release = asyncio.Event(), asyncio.Event()
    inputs = []

    async def suggest(_client, messages, **kwargs):
        calls = json.loads(messages[-1].text)["calls"]
        inputs.append([call["path"] for call in calls])
        started.set()
        await release.wait()
        return SimpleNamespace(
            text=json.dumps([{"call": call["id"], "selector": call["path"], "duration": "inferred"} for call in calls])
        )

    model.side_effect = suggest
    history.messages.append(Message("user", ["update the files"]))
    digest = _save(folder, history)
    learner.submit(config, folder, _SESSION, profile, content_hash=digest)
    await learner.drain()
    model.assert_not_awaited()

    history.messages.append(_call(tmp_path, "a.md", "op1", "user_approved"))
    digest = _save(folder, history)
    learner.submit(config, folder, _SESSION, profile, content_hash=digest)
    await asyncio.wait_for(started.wait(), timeout=5)
    _record_decision(history, tmp_path, [], path="private.md")
    digest = _save(folder, history)
    learner.submit(config, folder, _SESSION, profile, content_hash=digest)
    history.messages.append(_call(tmp_path, "b.md", "op2", "user_approved"))
    digest = _save(folder, history)
    try:
        for _ in range(10):
            learner.submit(config, folder, _SESSION, profile, content_hash=digest)
        assert inputs == [["a.md"]]
    finally:
        release.set()
    await learner.drain()
    assert len(reads) == 3
    assert inputs == [["a.md"], ["b.md"]]
    assert {(r.selector, r.state) for r in BaselineStore(config).load()} == {
        ("a.md", "candidate"),
        ("b.md", "candidate"),
        ("private.md", "revoked"),
    }


async def test_saved_learning_count_survives_resume_resets_on_fork_and_rolls_back_on_cancel():
    import asyncio

    from chrys.service.approval.auto_learning import save_counted_reply
    from chrys.service.state.serializers import deserialize_state

    state = {}
    save = AsyncMock(return_value=True)
    assert await save_counted_reply(state, _SESSION, 2, save) == (True, False)
    resumed = deserialize_state(serialize_state(state))
    with pytest.raises(asyncio.CancelledError):
        await save_counted_reply(resumed, _SESSION, 2, AsyncMock(side_effect=asyncio.CancelledError()))
    assert await save_counted_reply(resumed, _SESSION, 2, save) == (True, True)
    fork = deserialize_state(serialize_state(state))
    assert await save_counted_reply(fork, "123456789abc", 2, save) == (True, False)


@pytest.mark.parametrize("failure", ["invalid", "timeout", "client"])
@pytest.mark.parametrize("local", [True, False])
async def test_withdrawals_survive_failed_candidate_extraction(session, tmp_path, monkeypatch, failure, local):
    from chrys.service.approval.baseline_evidence import Example
    from chrys.service.approval.session_learning import learn_examples
    from chrys.service.profiles.models.schema import ModelProfile

    config, _, _, model = session
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "doc.md", path_pattern("doc.md"), "active", ("old",))
    store.propose([replace(rule, state="candidate")])
    store.activate(rule.id)
    withdrawal = Example(
        "w", 1, "ask me", rule.root, "docs", "file.edit", "doc.md", "user", _SESSION, local, kind="negative"
    )
    positive = replace(withdrawal, id="p", path="other.md", kind="approval")
    if failure == "invalid":
        model.return_value = SimpleNamespace(text="{")
        error = ValueError
    elif failure == "timeout":
        model.side_effect = TimeoutError()
        error = TimeoutError
    else:

        def unavailable(_profile):
            raise ConnectionError()

        monkeypatch.setattr("chrys.service.llm.clients.scoped_client", unavailable)
        error = ConnectionError
    profile = ModelProfile(id="review", name="Review", provider="mock")
    with pytest.raises(error):
        await learn_examples([positive, withdrawal], store, profile, "both")
    assert not store.matching(rule.root, "docs", "file.edit", "doc.md", _SESSION)
    assert store.matching(rule.root, "docs", "file.edit", "doc.md", "000000000001") == ((rule.id,) if local else ())
    assert not any(r.selector == "other.md" for r in store.load())


@pytest.mark.parametrize("quoted", [True, False])
@pytest.mark.parametrize("targets", [("docs/README.md",), ("README.md",), ("README.md", "docs/README.md")])
def test_whole_paths_disambiguate_withdrawals(session, tmp_path, quoted, targets):
    _, folder, history, _ = session
    refs = " and ".join(f"`{p}`" if quoted else p for p in targets)
    history.messages.extend(
        [
            Message("user", ["Update both guides"]),
            _call(tmp_path, "README.md", "root", "baseline_approved"),
            _call(tmp_path, "docs/README.md", "nested", "baseline_approved"),
        ]
    )
    history.insert_turn_marker()
    history.messages.append(Message("user", [f"Ask me before editing {refs}."]))
    _save(folder, history)
    assert [e.path for e in read_examples(folder) if e.kind == "negative"] == (
        list(targets) if len(targets) == 1 else []
    )


@pytest.mark.parametrize("inherited_correction", [True, False])
@pytest.mark.parametrize("source", ["user", "baseline"])
async def test_fork_keeps_withdrawal_with_the_message_author(session, tmp_path, inherited_correction, source):
    from chrys.foundation.trajectory.metadata import ensure_analytics_item_id
    from chrys.foundation.util.session_ids import session_id_key
    from chrys.service.state.store import JsonFileStateStore

    config, _, history, _ = session
    sessions = JsonFileStateStore(tmp_path / "histories")
    opener = Message("user", ["Update the guide"])
    operation = new_analytics_id()
    call = _call(tmp_path, "doc.md", operation, f"{source}_approved")
    approval = call.contents[0].additional_properties["_approval"]
    approval["authorization"] = json.dumps(
        {
            "schema_version": 1,
            "origin_evidence_id": operation,
            "origin_session_id": _SESSION,
            "turn_id": new_analytics_id(),
            "call_id": operation,
            "decision_source": source,
            "decision": "approved",
            "arguments_modified": False,
            "user_message_refs": [ensure_analytics_item_id(opener.additional_properties)],
            "approved_action": json.loads(approval["baseline_action"]),
        }
    )
    history.messages.extend([opener, call])
    history.insert_turn_marker()
    correction = Message("user", ["For this session, ask me before editing doc.md."])
    if inherited_correction:
        history.messages.append(correction)
    stamp_history_item_ids(history.state)
    CompressibleHistoryProvider.compress(history.state, "turn_1", "summary")
    await sessions.save_session(_SESSION, history.state)
    child = sessions.fork_session(_SESSION)
    child_state = await sessions.load_session(child)
    assert child_state is not None
    if not inherited_correction:
        child_state["messages"].append(correction)
    stamp_history_item_ids(child_state)
    await sessions.save_session(child, child_state)
    grandchild = sessions.fork_session(child)
    owner = _SESSION if inherited_correction else session_id_key(child)
    store = BaselineStore(config)
    shared = Rule(str(tmp_path), "docs", "file.edit", "doc.md", path_pattern("doc.md"), "active", ("old",))
    store.propose([replace(shared, state="candidate")])
    store.activate(shared.id)
    evidence = []
    for sid in (child, grandchild, child):
        rows = read_examples(sessions.session_dir(sid))
        positive, negative = rows
        assert positive.session_id == _SESSION and positive.kind == ("baseline" if source == "baseline" else "approval")
        assert negative.kind == "negative" and negative.session_id == owner
        evidence.append((negative.id, negative.user_message_refs))
        store.withdraw((), (negative.session_withdrawal(),))
    assert len(set(evidence)) == 1
    for sid in (_SESSION, child, grandchild):
        expected = () if session_id_key(sid) == owner else (shared.id,)
        assert store.matching(shared.root, "docs", "file.edit", "doc.md", sid) == expected


def test_legacy_fork_only_attributes_registered_opening_messages():
    from chrys.service.trajectory.state import TurnRecord, append_turn, user_message_origins

    child = "000000000001"
    state = {}
    append_turn(state, TurnRecord(1, "old", opening_item_id="parent-opener", origin_session_id=_SESSION))
    append_turn(state, TurnRecord(2, "new", opening_item_id="child-opener"))
    assert user_message_origins(
        state, ["parent-opener", "child-opener", "unregistered"], session_id=child, is_fork=True
    ) == {"parent-opener": _SESSION, "child-opener": child, "unregistered": None}


async def test_learner_honors_close_deadline_during_model_cleanup(session, tmp_path, monkeypatch):
    import asyncio

    from chrys.service.approval import auto_learning
    from chrys.service.profiles.models.schema import ModelProfile
    from tests.support.waiting import wait_for

    config, folder, history, model = session
    entered, cancelled, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    model_tasks = []

    async def slow_cleanup(*args, **kwargs):
        model_tasks.append(asyncio.current_task())
        entered.set()
        try:
            await release.wait()
        except asyncio.CancelledError:
            cancelled.set()
            await release.wait()
            raise

    model.side_effect = slow_cleanup
    history.messages.extend([Message("user", ["update"]), _call(tmp_path, "doc.md", "op", "user_approved")])
    digest = _save(folder, history)
    learner = auto_learning.AutoBaselineLearner()
    profile = ModelProfile(id="review", name="Review", provider="mock")
    monkeypatch.setattr(auto_learning, "_CLOSE_TIMEOUT_SECONDS", 0)
    learner.submit(config, folder, _SESSION, profile, content_hash=digest)
    try:
        await wait_for(entered.is_set)
        await asyncio.wait_for(learner.close(), timeout=2)
        await wait_for(model_tasks[0].done)
        assert cancelled.is_set() and model_tasks[0].cancelled()
    finally:
        release.set()
        await learner.close()


@pytest.mark.parametrize("decider", ["user", "judge", "auto", "baseline"])
@pytest.mark.parametrize("local", [False, True])
async def test_verified_correction_supplies_its_own_context(session, tmp_path, decider, local):
    config, folder, history, model = session
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "*.md", path_pattern("*.md"), "candidate", ("old",))
    store.propose([rule])
    store.activate(rule.id)
    op = new_analytics_id()
    call = _call(tmp_path, "guide.md", op, f"{decider}_approved")
    approval = call.contents[0].additional_properties["_approval"]
    approval["authorization"] = json.dumps(
        {
            "schema_version": 1,
            "origin_evidence_id": op,
            "origin_session_id": _SESSION,
            "turn_id": new_analytics_id(),
            "call_id": op,
            "decision_source": decider,
            "decision": "approved",
            "arguments_modified": False,
            "user_message_refs": [new_analytics_id()],
            "approved_action": json.loads(approval["baseline_action"]),
        }
    )
    history.messages.extend([Message("user", ["unrelated text"]), call])
    history.insert_turn_marker()
    scope = "this session" if local else "this workspace"
    history.messages.append(Message("user", [f"For {scope}, ask me before editing guide.md."]))
    original, correction = await _replay(config, folder, history)
    assert original.context == "missing" and not original.can_suggest
    assert correction.context == "recorded" and correction.can_withdraw
    assert correction.decision_source == "user" and correction.user_message_refs != original.user_message_refs
    assert not store.matching(rule.root, "docs", rule.operation, "guide.md", _SESSION)
    assert bool(store.matching(rule.root, "docs", rule.operation, "guide.md", "123456789abc")) is local
    model.assert_not_awaited()


async def test_auto_replay_skips_processed_evidence_but_applies_new_withdrawals(session, tmp_path):
    from chrys.service.approval.auto_learning import AutoBaselineLearner
    from chrys.service.profiles.models.schema import ModelProfile

    config, folder, history, model = session
    profile = ModelProfile(id="review", name="Review", provider="mock")
    history.messages.extend([Message("user", ["edit"]), _call(tmp_path, "guide.md", "one", "user_approved")])
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "guide.md", path_pattern("guide.md"), "candidate", ("old",))
    store.propose([rule])
    store.activate(rule.id)
    for iteration in range(2):
        if iteration:
            history.insert_turn_marker()
            history.messages.append(Message("user", ["Ask me before editing guide.md."]))
        digest = _save(folder, history)
        learner = AutoBaselineLearner()
        learner.submit(config, folder, _SESSION, profile, content_hash=digest)
        await learner.drain()
        await learner.close()
        assert store.load()[0].state == ("revoked" if iteration else "active")
    model.assert_awaited_once()


async def test_auto_retry_only_revisits_failed_batches(session, tmp_path):
    from chrys.service.approval.baseline_evidence import Example
    from chrys.service.approval.session_learning import learn_examples
    from chrys.service.profiles.models.schema import ModelProfile

    config, folder, _, model = session
    profile = ModelProfile(id="review", name="Review", provider="mock")
    store = BaselineStore(config)
    checkpoint = folder / "approval-learning.json"
    first = Example("one", 1, "edit", str(tmp_path), "docs", "file.edit", "a.md", "user")
    second = replace(first, id="two", turn=2, path="b.md")
    empty = SimpleNamespace(text="[]")
    model.side_effect = [empty, TimeoutError(), empty, empty]
    with pytest.raises(TimeoutError):
        await learn_examples([first, second], store, profile, "both", checkpoint=checkpoint)
    await learn_examples([first, second], store, profile, "both", checkpoint=checkpoint)
    await learn_examples(
        [replace(first, query="different guidance"), second], store, profile, "both", checkpoint=checkpoint
    )
    assert [json.loads(call.args[1][-1].text)["calls"][0]["id"] for call in model.await_args_list] == [
        "one",
        "two",
        "two",
        "one",
    ]


async def test_interval_changes_keep_saved_progress_until_next_success():
    from chrys.service.approval.auto_learning import save_counted_reply

    state = {}
    save = AsyncMock(return_value=True)
    assert await save_counted_reply(state, _SESSION, 4, save) == (True, False)
    assert await save_counted_reply(state, _SESSION, 5, save) == (True, False)
    assert await save_counted_reply(state, _SESSION, 1, AsyncMock(return_value=False)) == (False, False)
    assert await save_counted_reply(state, _SESSION, 2, save) == (True, True)
    assert await save_counted_reply(state, _SESSION, 2, save) == (True, False)


def test_saved_shell_authorization_is_ignored_even_with_a_matching_file_action(session, tmp_path):
    from chrys.foundation.trajectory.metadata import ensure_analytics_item_id

    _, folder, history, _ = session
    user = Message("user", ["Update the guide"])
    op = new_analytics_id()
    shell = Content.from_function_call(op, "bash", arguments={"command": "echo hello"})
    shell.additional_properties[OPERATION_ID_KEY] = op
    shell.additional_properties["_approval"] = {
        "status": "user_approved",
        "authorization": json.dumps(
            {
                "schema_version": 1,
                "origin_evidence_id": op,
                "origin_session_id": _SESSION,
                "call_id": op,
                "turn_id": new_analytics_id(),
                "user_message_refs": [ensure_analytics_item_id(user.additional_properties)],
                "decision_source": "user",
                "decision": "approved",
                "arguments_modified": False,
                "approved_action": {
                    "version": 1,
                    "root": str(tmp_path),
                    "workspace": "",
                    "operation": "file.overwrite",
                    "path": "guide.md",
                },
            }
        ),
    }
    history.messages.extend([user, Message("assistant", [shell]), _call(tmp_path, "guide.md", "file", "auto_approved")])
    _save(folder, history)
    assert [(e.path, e.operation) for e in read_examples(folder)] == [("guide.md", "file.edit")]
    history.insert_turn_marker()
    history.messages.append(Message("user", ["Ask me first for that action."]))
    _save(folder, history)
    assert not [e for e in read_examples(folder) if e.kind == "negative"]
    history.messages[-1] = Message("user", ["Ask me before editing guide.md."])
    _save(folder, history)
    assert [e.path for e in read_examples(folder) if e.kind == "negative"] == ["guide.md"]


@pytest.mark.parametrize("same_file", [True, False])
@pytest.mark.parametrize("named", [True, False])
async def test_correction_resolves_case_aliases_without_guessing_between_files(
    session, tmp_path, monkeypatch, same_file, named
):
    import os

    config, folder, history, model = session
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "docs/*.md", path_pattern("docs/*.md"), "candidate", ("old",))
    store.propose([rule])
    store.activate(rule.id)
    history.messages.extend(
        [
            Message("user", ["Edit the guide"]),
            _call(tmp_path, "docs/Guide.md", "first", "baseline_approved"),
            _call(tmp_path, "docs/guide.md", "second", "baseline_approved"),
        ]
    )
    history.insert_turn_marker()
    target = "docs/guide.md" if named else "that file"
    history.messages.append(Message("user", [f"Ask me before editing {target} again."]))
    original = os.path.samefile

    def samefile(left, right):
        if str(left).casefold() == str(right).casefold() == str(tmp_path / "docs/guide.md").casefold():
            return same_file
        return original(left, right)

    monkeypatch.setattr(os.path, "samefile", samefile)
    examples = await _replay(config, folder, history)
    corrections = [e for e in examples if e.can_withdraw]
    assert len(corrections) == int(named or same_file)
    if named:
        assert corrections[0].path == "docs/guide.md"
    assert store.load()[0].state == ("revoked" if named or same_file else "active")
    model.assert_not_awaited()


async def test_model_switch_keeps_successful_evidence_and_processes_new_withdrawals(session, tmp_path):
    from chrys.service.approval.baseline_evidence import Example
    from chrys.service.approval.session_learning import learn_examples
    from chrys.service.profiles.models.schema import ModelProfile

    config, folder, _, model = session
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "*.md", path_pattern("*.md"), "candidate", ("old",))
    store.propose([rule])
    store.activate(rule.id)
    checkpoint = folder / "approval-learning.json"
    first = Example("one", 1, "edit", str(tmp_path), "docs", "file.edit", "a.md", "user")
    second = replace(first, id="two", turn=2, path="b.md")
    denial = replace(first, id="three", turn=3, kind="negative")
    for name, examples in (("a", [first]), ("b", [first]), ("a", [first, second, denial])):
        profile = ModelProfile(id=name, name=name, provider="mock")
        await learn_examples(examples, store, profile, "both", checkpoint=checkpoint)
    assert [json.loads(c.args[1][-1].text)["calls"][0]["id"] for c in model.await_args_list] == ["one", "one", "two"]
    assert store.load()[0].state == "revoked"


def test_checkpoint_bounds_old_fingerprints_but_keeps_current_evidence(tmp_path, monkeypatch):
    from chrys.service.approval import session_learning

    path = tmp_path / "approval-learning.json"
    monkeypatch.setattr(session_learning, "_MAX_OTHER_FINGERPRINTS", 2)
    session_learning._save_progress(path, {"a", "b", "c"})
    session_learning._save_progress(path, {"d", "e", "f"})
    assert json.loads(path.read_text()) == ["b", "c", "d", "e", "f"]


def _observed_file_call(root, operation, path, requested=None):
    name = "edit_file" if operation == "file.edit" else "write_file"
    op = new_analytics_id()
    call = Content.from_function_call(op, name, arguments={"path": requested or path})
    action = {"version": 1, "root": str(root), "workspace": "docs", "operation": operation, "path": path}
    if requested is not None:
        action["requested_path"] = requested
    call.additional_properties[OPERATION_ID_KEY] = op
    call.additional_properties["_approval"] = {"status": "baseline_approved", "baseline_action": json.dumps(action)}
    return Message("assistant", [call])


@pytest.mark.parametrize(
    ("instruction", "expected"),
    [
        ("以后覆盖 `docs/edit.md` 先问我", "file.overwrite"),
        ("以后编辑 docs/edit.md 先问我", "file.edit"),
        ("以后新建 docs/edit.md 先问我", "file.create"),
        ("Ask me before overwriting that file again.", "file.overwrite"),
        ("Ask me before editing docs/edit.md.", "file.edit"),
        ("Ask me before creating docs/edit.md.", "file.create"),
        ("以后修改 docs/edit.md 先问我", None),
        ("Ask me before writing docs/edit.md.", None),
        ("Don't ask me before overwriting docs/edit.md.", None),
    ],
)
async def test_withdrawal_uses_explicit_operation_before_checking_ambiguity(session, tmp_path, instruction, expected):
    config, folder, history, model = session
    store = BaselineStore(config)
    history.messages.append(Message("user", ["Update the guide"]))
    for operation in ("file.create", "file.edit", "file.overwrite"):
        rule = Rule(str(tmp_path), "docs", operation, "docs/*.md", path_pattern("docs/*.md"), "candidate", ("prior",))
        store.propose([rule])
        store.activate(rule.id)
        history.messages.append(_observed_file_call(tmp_path, operation, "docs/edit.md"))
    history.insert_turn_marker()
    history.messages.append(Message("user", [instruction]))
    rows = await _replay(config, folder, history)
    assert [e.operation for e in rows if e.can_withdraw] == ([expected] if expected else [])
    assert {r.operation for r in store.load() if r.state == "revoked"} == ({expected} if expected else set())
    model.assert_not_awaited()


@pytest.mark.parametrize("instruction", ["以后覆盖 docs/guide.md 先问我", "Ask me before creating that file."])
def test_withdrawal_never_substitutes_the_only_observed_operation(session, tmp_path, instruction):
    _, folder, history, _ = session
    history.messages.extend([Message("user", ["Edit"]), _observed_file_call(tmp_path, "file.edit", "docs/guide.md")])
    history.insert_turn_marker()
    history.messages.append(Message("user", [instruction]))
    _save(folder, history)
    assert [e.kind for e in read_examples(folder)] == ["baseline"]


@pytest.mark.parametrize("quoted", [True, False])
@pytest.mark.parametrize("spelling", ["relative", "dot", "absolute", "outside", "traversal"])
async def test_withdrawal_normalizes_paths_within_original_root(session, tmp_path, quoted, spelling):
    config, folder, history, _ = session
    path = "docs/guide.md"
    name = {
        "relative": path,
        "dot": "./" + path,
        "absolute": str(tmp_path / path),
        "outside": str(tmp_path.parent / path),
        "traversal": "other/../" + path,
    }[spelling]
    if quoted:
        name = f"`{name}`"
    history.messages.extend([Message("user", ["Edit"]), _observed_file_call(tmp_path, "file.edit", path)])
    history.insert_turn_marker()
    history.messages.append(Message("user", [f"Ask me before editing {name}."]))
    rows = await _replay(config, folder, history)
    assert [e.path for e in rows if e.can_withdraw] == ([] if spelling in {"outside", "traversal"} else [path])


@pytest.mark.parametrize("legacy", [True, False])
async def test_withdrawal_uses_saved_alias_after_parent_link_changes(session, tmp_path, legacy):
    from chrys.foundation.trajectory.metadata import ensure_analytics_item_id
    from chrys.service.approval.actions import parse_action

    config, folder, history, _ = session
    for name in ("original", "other"):
        (tmp_path / name).mkdir()
        (tmp_path / name / "guide.md").write_text(name)
    link = tmp_path / "alias"
    try:
        link.symlink_to(tmp_path / "original", target_is_directory=True)
    except OSError:
        pytest.skip("Directory links unavailable")
    requested = "alias/guide.md"
    action = parse_action("edit_file", {"path": requested}, str(tmp_path))
    assert action and action.path == "original/guide.md"
    user = Message("user", ["Edit the guide"])
    call = _observed_file_call(tmp_path, action.operation, action.path, requested)
    content = call.contents[0]
    approval = content.additional_properties["_approval"]
    observed = json.loads(approval["baseline_action"])
    if legacy:
        del observed["requested_path"]
    else:
        assert action.requested_path == requested
        # The captured spelling survives subsequent argument edits or redaction.
        content.arguments = {"path": "changed.md"}
    approval["authorization"] = json.dumps(
        {
            "schema_version": 1,
            "origin_evidence_id": content.call_id,
            "origin_session_id": _SESSION,
            "call_id": content.call_id,
            "turn_id": new_analytics_id(),
            "user_message_refs": [ensure_analytics_item_id(user.additional_properties)],
            "decision_source": "baseline",
            "decision": "approved",
            "arguments_modified": False,
            "approved_action": observed,
        }
    )
    store = BaselineStore(config)
    for path in ("original/guide.md", "other/guide.md"):
        rule = Rule(str(tmp_path), "docs", "file.edit", path, path_pattern(path), "candidate", ("prior",))
        store.propose([rule])
        store.activate(rule.id)
    history.messages.extend([user, call])
    history.insert_turn_marker()
    history.messages.append(Message("user", ["Ask me before editing `alias/guide.md`."]))
    link.unlink()
    link.symlink_to(tmp_path / "other", target_is_directory=True)
    rows = await _replay(config, folder, history)
    assert [e.path for e in rows if e.can_withdraw] == ["original/guide.md"]
    assert {r.selector: r.state for r in store.load()} == {"original/guide.md": "revoked", "other/guide.md": "active"}


async def test_saved_correction_retires_a_learned_candidate_but_replay_respects_reactivation(session, tmp_path):
    config, folder, history, model = session
    query = "Always allow editing docs/*.md"
    history.messages.extend([Message("user", [query]), _call(tmp_path, "docs/guide.md", "op1", "user_approved")])
    _save(folder, history)
    (positive,) = read_examples(folder)
    model.return_value = SimpleNamespace(
        text=json.dumps([{"call": positive.id, "selector": "docs/*.md", "duration": "ongoing", "quote": query}])
    )
    await _replay(config, folder, history)
    store = BaselineStore(config)
    (candidate,) = store.load()
    assert candidate.state == "candidate"
    assert candidate.selector == "docs/*.md"
    history.insert_turn_marker()
    history.messages.append(Message("user", ["For this workspace, ask me before editing docs/guide.md."]))
    _, correction = await _replay(config, folder, history)
    (retired,) = store.load()
    assert retired.state == "revoked"
    assert retired.candidate_withdrawal == correction.counterexample()
    assert retired.details == candidate.details
    store.activate(candidate.id)
    await _replay(config, folder, history)
    assert store.matching(candidate.root, candidate.workspace, candidate.operation, "docs/guide.md") == (candidate.id,)


async def test_replay_without_original_scope_keeps_denial_in_its_session(session, tmp_path):
    config, folder, history, model = session
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "guide.md", path_pattern("guide.md"), "candidate", ("old",))
    store.propose([rule])
    store.activate(rule.id)
    _record_decision(history, tmp_path, [Message("user", ["Only in this session"])])
    (original,) = await _replay(config, folder, history)
    assert original.session_only
    assert store.matching(rule.root, "docs", rule.operation, "guide.md", "123456789abc") == (rule.id,)

    # Only a summary survives. The saved decision still refers to the original message.
    history.messages[0] = Message("user", ["summary"])
    (replayed,) = await _replay(config, folder, history)
    assert replayed.id == original.id and replayed.context == "missing"
    assert not store.matching(rule.root, "docs", rule.operation, "guide.md", _SESSION)
    assert store.matching(rule.root, "docs", rule.operation, "guide.md", "123456789abc") == (rule.id,)
    assert all(count == 0 for _, _, count in store.review())
    model.assert_not_awaited()

    # The same replay must not suppress a shared suggestion during extraction.
    history.insert_turn_marker()
    accepted = _record_decision(history, tmp_path, [Message("user", ["Update the guide"])], decision="approved")
    model.return_value = SimpleNamespace(
        text=json.dumps([{"call": accepted, "selector": "guide.md", "duration": "inferred"}])
    )
    await _replay(config, folder, history)
    shared = next(r for r in store.load() if r.id == rule.id)
    assert accepted in shared.evidence and shared.state == "active"

    # A distinct denial without a session limit can still withdraw that rule.
    history.insert_turn_marker()
    fresh = _record_decision(history, tmp_path, [Message("user", ["Update the guide"])])
    await _replay(config, folder, history)
    shared, conflicts, count = next(row for row in store.review() if row[0].id == rule.id)
    assert shared.state == "revoked" and count == 1 and conflicts[0].evidence_id == fresh


@pytest.mark.parametrize("source", ["timeout", "cancelled", "error", "judge", "unknown"])
async def test_non_user_rejection_with_complete_guidance_does_not_withdraw(session, tmp_path, source):
    config, folder, history, model = session
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "guide.md", path_pattern("guide.md"), "candidate", ("old",))
    store.propose([rule])
    _record_decision(history, tmp_path, [Message("user", ["Update the guide"])], source=source)
    rows = await _replay(config, folder, history)
    assert not any(row.can_withdraw or row.can_suggest for row in rows)
    ((current, conflicts, count),) = store.review()
    assert current.state == "candidate" and not conflicts and count == 0
    model.assert_not_awaited()


@pytest.mark.parametrize("signal", ["status", "trajectory", "no_decider", "trace_only"])
async def test_legacy_history_does_not_learn_unanswered_calls(session, tmp_path, signal):
    config, folder, history, model = session
    status = "approval_unanswered" if signal == "status" else "user_rejected"
    call = _call(tmp_path, "guide.md", "op", status)
    if signal == "trace_only":
        del call.contents[0].additional_properties["_approval"]["status"]
    history.messages.extend([Message("user", ["Edit the guide"]), call])
    if signal != "status":
        (folder / "trajectory").mkdir()
        event = {
            "session_id": _SESSION,
            "event_type": "approval.resolved",
            "payload": {
                "target_tool_operation_id": "op",
                "decision": "interrupted" if signal == "trajectory" else "rejected",
                "decider": "user" if signal == "trace_only" else "none",
            },
        }
        atomic_write_owner_only_text(folder / "trajectory" / "events.jsonl", json.dumps(event) + "\n")
    rows = await _replay(config, folder, history)
    assert rows == []
    model.assert_not_awaited()


@pytest.mark.parametrize("state", ["candidate", "active"])
@pytest.mark.parametrize("with_trace", [False, True])
@pytest.mark.parametrize(
    "reason",
    [
        "Human approval request timed out.",
        "ACP permission request timed out.",
        "ACP permission request was cancelled.",
        "ACP permission request failed or was cancelled.",
        "This ACP client must be updated to handle requests that require human approval.",
        "",
    ],
)
async def test_legacy_rejection_cannot_establish_a_human_decision(session, tmp_path, state, with_trace, reason):
    config, folder, history, model = session
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "guide.md", path_pattern("guide.md"), "candidate", ("prior",))
    store.propose([rule])
    if state == "active":
        store.activate(rule.id)

    # Pre-baseline sessions had neither an authorization record nor a baseline_action.
    op = new_analytics_id()
    call = Content.from_function_call("call", "edit_file", arguments={"path": "guide.md"})
    call.additional_properties[OPERATION_ID_KEY] = op
    history.messages.extend([Message("user", ["Edit the guide"]), Message("assistant", [call])])
    history.persist_approval_decisions(
        [
            {
                "tool_name": "edit_file",
                "call_id": "call",
                "status": "user_rejected",
                "request_id": "req",
                "reason": reason,
            }
        ]
    )
    assert call.additional_properties["_approval"]["status"] == "user_rejected"
    _save(folder, history, primary_cwd=str(tmp_path), workspace_id="docs")
    if with_trace:
        (folder / "trajectory").mkdir()
        event = {
            "session_id": _SESSION,
            "event_type": "approval.resolved",
            "payload": {
                "target_tool_operation_id": op,
                "decision": "rejected",
                "decider": "user",
                "reason_code": "user_reason" if reason else "",
                "arguments_modified": False,
            },
        }
        atomic_write_owner_only_text(folder / "trajectory" / "events.jsonl", json.dumps(event) + "\n")

    assert await _learn(config, store, Namespace(model="review", session=_SESSION, anchors="both")) == 0
    ((current, conflicts, count),) = store.review()
    assert current.state == state and not conflicts and count == 0
    assert read_examples(folder) == []
    model.assert_not_awaited()


@pytest.mark.parametrize("status", ["reuse_approved", "bypass_approved"])
@pytest.mark.parametrize(
    ("instruction", "withdraw"),
    [
        ("以后编辑那个文件先问我", False),
        ("以后编辑 A.md 先问我", True),
        ("以后编辑 B.md 先问我", False),
    ],
)
async def test_mixed_approvals_require_an_explicit_baseline_path(session, tmp_path, status, instruction, withdraw):
    config, folder, history, model = session
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "A.md", path_pattern("A.md"), "candidate", ("prior",))
    store.propose([rule])
    store.activate(rule.id)
    _record_decision(
        history, tmp_path, [Message("user", ["Edit both files"])], path="A.md", source="baseline", decision="approved"
    )
    other = Content.from_function_call("second", "edit_file", arguments={"path": "B.md"})
    other.additional_properties["_approval"] = {"status": status}
    history.messages.append(Message("assistant", [other]))
    history.insert_turn_marker()
    history.messages.append(Message("user", [instruction]))

    rows = await _replay(config, folder, history)
    ((current, _, count),) = store.review()
    assert current.state == ("revoked" if withdraw else "active")
    assert count == int(withdraw)
    assert [row.kind for row in rows] == (["baseline", "negative"] if withdraw else ["baseline"])
    assert {row.path for row in rows} == {"A.md"}
    model.assert_not_awaited()


def test_ignored_legacy_refusal_does_not_redirect_a_followup(session, tmp_path):
    _, folder, history, _ = session
    history.messages.extend(
        [
            Message("user", ["Update both files"]),
            _call(tmp_path, "first.md", "first", "baseline_approved"),
            _call(tmp_path, "second.md", "second", "user_rejected"),
            Message("user", ["Ask me before editing that file again."]),
        ]
    )
    _save(folder, history)
    assert [(row.path, row.kind) for row in read_examples(folder)] == [("first.md", "baseline")]


async def test_automatic_learning_pins_the_model_and_requires_the_exact_saved_bytes(session, tmp_path, monkeypatch):
    from contextlib import asynccontextmanager

    from chrys.service.approval.auto_learning import AutoBaselineLearner
    from chrys.service.profiles.models.schema import ModelProfile

    config, folder, history, model = session
    profile = ModelProfile(id="original", name="Original", provider="mock")
    clients = []

    @asynccontextmanager
    async def client(selected):
        clients.append(selected.id)
        yield selected

    monkeypatch.setattr("chrys.service.llm.clients.scoped_client", client)
    _record_decision(history, tmp_path, [Message("user", ["Edit A"])], path="a.md", decision="approved")
    digest = _save(folder, history)
    learner = AutoBaselineLearner()
    try:
        learner.submit(config, folder, _SESSION, profile, content_hash=digest)
        profile.id = "changed"
        await learner.drain()
        assert clients == ["original"]

        # Same length, same session, changed before the worker even starts.
        learner.submit(config, folder, _SESSION, profile, content_hash=digest)
        history.messages[0].contents[0].text = "Edit B"
        changed = _save(folder, history)
        assert changed != digest
        await learner.drain()
        assert clients == ["original"]
        model.assert_awaited_once()
    finally:
        await learner.close()


@pytest.mark.parametrize("valid", [True, False], ids=["next-batch", "format-retry"])
async def test_pause_keeps_completed_progress_and_stops_unsent_requests(session, tmp_path, valid):
    from chrys.service.approval.auto_learning import AutoBaselineLearner
    from chrys.service.approval.session_learning import _fingerprint, _read_progress
    from chrys.service.profiles.models.schema import ModelProfile

    config, folder, history, model = session
    profile = ModelProfile(id="review", name="Review", provider="mock")
    learner = AutoBaselineLearner()
    for name in ("a", "b"):
        history.insert_turn_marker()
        history.messages.extend(
            [Message("user", [f"Edit {name}"]), _call(tmp_path, f"{name}.md", name, "user_approved")]
        )
    digest = _save(folder, history)
    first, second = read_examples(folder)
    checkpoint = folder / "approval-learning.json"
    sent = []

    async def respond(_client, messages, **kwargs):
        sent.append(json.loads(messages[-1].text)["calls"][0]["path"])
        if len(sent) == 1:
            learner.pause()
            if not valid:
                return SimpleNamespace(text="{")
        return SimpleNamespace(text="[]")

    model.side_effect = respond
    try:
        learner.submit(config, folder, _SESSION, profile, content_hash=digest)
        await learner.drain()
        assert sent == ["a.md"]
        assert _read_progress(checkpoint) == ([_fingerprint(first, profile)] if valid else [], {})
        # A new trigger reconsiders unsent work. A skipped repair spent no retry budget.
        learner.submit(config, folder, _SESSION, profile, content_hash=digest)
        await learner.drain()
        assert sent[1:] == (["b.md"] if valid else ["a.md", "b.md"])
        completed, failed = _read_progress(checkpoint)
        assert set(completed) == {_fingerprint(first, profile), _fingerprint(second, profile)}
        assert not failed
    finally:
        await learner.close()


async def test_pause_during_snapshot_read_skips_withdrawals_but_allows_manual_learning(session, tmp_path, monkeypatch):
    import asyncio

    from chrys.service.approval import session_learning
    from chrys.service.approval.auto_learning import AutoBaselineLearner
    from chrys.service.profiles.models.schema import ModelProfile

    config, folder, history, model = session
    learner = AutoBaselineLearner()
    to_thread = asyncio.to_thread
    pause_signal = learner.pause_signal

    async def pause_before_delivery(func, /, *args, **kwargs):
        result = await to_thread(func, *args, **kwargs)
        if func is session_learning.saved_examples and result:
            # A queued callback can run too late if the worker has already finished.
            learner.pause()
        return result

    _record_decision(history, tmp_path, [Message("user", ["Edit guide"])], path="guide.md", decision="rejected")
    digest = _save(folder, history)
    profile = ModelProfile(id="review", name="Review", provider="mock")
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "guide.md", path_pattern("guide.md"), "candidate", ("old",))
    store.propose([rule])
    store.activate(rule.id)
    with monkeypatch.context() as patch:
        patch.setattr(asyncio, "to_thread", pause_before_delivery)
        try:
            learner.submit(config, folder, _SESSION, profile, content_hash=digest)
            await learner.drain()
            assert pause_signal.is_set()
        finally:
            await learner.close()
    assert [rule.state for rule in store.load()] == ["active"]
    await _replay(config, folder, history)
    assert [rule.state for rule in store.load()] == ["revoked"]
    model.assert_not_awaited()


async def test_fork_keeps_completed_fingerprints_and_learns_new_calls(session, tmp_path):
    from chrys.service.approval.auto_learning import AutoBaselineLearner
    from chrys.service.profiles.models.schema import ModelProfile
    from chrys.service.state.store import JsonFileStateStore

    config, _, history, model = session
    sessions = JsonFileStateStore(tmp_path / "histories")
    learner = AutoBaselineLearner()
    profile = ModelProfile(id="review", name="Review", provider="mock")

    async def save_and_learn(sid):
        stamp_history_item_ids(history.state)
        saved = await sessions.save_session(sid, history.state)
        learner.submit(config, sessions.session_dir(sid), sid, profile, content_hash=saved.content_hash)
        await learner.drain()

    try:
        _record_decision(history, tmp_path, [Message("user", ["Edit parent"])], path="parent.md", decision="approved")
        await save_and_learn(_SESSION)
        child = sessions.fork_session(_SESSION)
        child_state = await sessions.load_session(child)
        assert child_state is not None
        history.bind(child_state)
        history.insert_turn_marker()
        _record_decision(
            history, tmp_path, [Message("user", ["Edit child"])], path="child.md", decision="approved", session_id=child
        )
        await save_and_learn(child)
        await save_and_learn(child)
        assert [
            item["path"] for call in model.await_args_list for item in json.loads(call.args[1][-1].text)["calls"]
        ] == [
            "parent.md",
            "child.md",
        ]
    finally:
        await learner.close()


@pytest.mark.parametrize("shape", ["missing-parent", "bad-authorization", "invalid-legacy", "ambiguous-legacy"])
@pytest.mark.parametrize("explicit", [False, True])
async def test_unresolved_file_call_requires_a_named_target(session, tmp_path, shape, explicit):
    from chrys.service.approval.actions import parse_action
    from chrys.service.tools.builtins.filesystem import _write_file_impl

    config, folder, history, model = session
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "A.md", path_pattern("A.md"), "candidate", ("prior",))
    store.propose([rule])
    store.activate(rule.id)
    _record_decision(
        history,
        tmp_path,
        [Message("user", ["Edit A and write B"])],
        path="A.md",
        source="baseline",
        decision="approved",
    )
    args = {"path": "new/B.md", "content": "hello"}
    op = new_analytics_id()
    other = Content.from_function_call(op, "write_file", arguments=args)
    approval = {"status": "user_approved"}
    if shape == "missing-parent":
        assert parse_action("write_file", args, str(tmp_path)) is None
        approval["authorization"] = json.dumps(
            {
                "schema_version": 1,
                "origin_evidence_id": op,
                "origin_session_id": _SESSION,
                "call_id": op,
                "decision": "approved",
                "decision_source": "user",
                "arguments_modified": False,
                "proposed_action": None,
                "approved_action": None,
            }
        )
        assert _write_file_impl(**args, base_cwd=str(tmp_path)).startswith("Written")
        assert (tmp_path / "new/B.md").is_file()
    elif shape == "bad-authorization":
        approval["authorization"] = "{"
    elif shape == "invalid-legacy":
        approval["baseline_action"] = "{"
    else:
        other.arguments = {**args, "overwrite": True}
    other.additional_properties.update({OPERATION_ID_KEY: op, "_approval": approval})
    history.messages.append(Message("assistant", [other]))
    history.insert_turn_marker()
    history.messages.append(Message("user", ["以后编辑 A.md 先问我" if explicit else "以后那个文件先问我"]))
    rows = await _replay(config, folder, history)
    ((current, _, conflicts),) = store.review()
    assert current.state == ("revoked" if explicit else "active")
    assert conflicts == int(explicit)
    assert [row.kind for row in rows] == (["baseline", "negative"] if explicit else ["baseline"])
    assert {row.path for row in rows} == {"A.md"}
    model.assert_not_awaited()


@pytest.mark.parametrize("legacy", [False, True])
def test_duplicate_operation_does_not_make_a_unique_target_ambiguous(session, tmp_path, legacy):
    _, folder, history, _ = session
    user = Message("user", ["Edit A"])
    if legacy:
        history.messages.extend([user, _call(tmp_path, "A.md", "op", "baseline_approved")])
    else:
        _record_decision(history, tmp_path, [user], path="A.md", source="baseline", decision="approved")
    history.messages.append(Message("assistant", list(history.messages[-1].contents)))
    history.insert_turn_marker()
    history.messages.append(Message("user", ["以后那个文件先问我"]))
    _save(folder, history)
    assert [(row.path, row.kind) for row in read_examples(folder)] == [("A.md", "baseline"), ("A.md", "negative")]


async def test_auto_bad_batch_is_bounded_without_blocking_later_evidence(session, tmp_path):
    from chrys.service.approval.baseline_evidence import Example
    from chrys.service.approval.session_learning import _completed, _fingerprint, learn_examples
    from chrys.service.profiles.models.schema import ModelProfile

    config, folder, _, model = session
    profile = ModelProfile(id="review", name="Review", provider="mock")
    checkpoint = folder / "approval-learning.json"
    store = BaselineStore(config)
    rows = [
        Example(c, turn, "edit", str(tmp_path), "docs", "file.edit", f"{c}.md", "user") for turn, c in enumerate("abcd")
    ]
    calls = []

    async def respond(_client, messages, **kwargs):
        data = json.loads(messages[-1].text)
        call = data["calls"][0]
        calls.append(call["id"])
        if call["id"] == "b" and data["query"] == "edit":
            return SimpleNamespace(text="{")
        return SimpleNamespace(
            text=json.dumps([{"call": call["id"], "selector": call["path"], "duration": "inferred"}])
        )

    model.side_effect = respond
    await learn_examples(rows[:3], store, profile, "both", checkpoint=checkpoint)
    assert calls == ["a", "b", "b", "c"]
    assert sorted(rule.selector for rule in store.load()) == ["a.md", "c.md"]
    assert set(_completed(checkpoint)) == {_fingerprint(rows[i], profile) for i in (0, 2)}
    await learn_examples(rows[:3], store, profile, "both", checkpoint=checkpoint)
    await learn_examples(rows, store, profile, "both", checkpoint=checkpoint)
    assert calls == ["a", "b", "b", "c", "b", "b", "d"]
    assert _fingerprint(rows[1], profile) not in _completed(checkpoint)
    rows[1] = replace(rows[1], query="corrected")
    await learn_examples(rows, store, profile, "both", checkpoint=checkpoint)
    assert calls[-2:] == ["d", "b"]
    assert {rule.selector for rule in store.load()} == {"a.md", "b.md", "c.md", "d.md"}


async def test_filtered_evidence_never_opens_a_client(session, tmp_path, monkeypatch):
    from chrys.service.approval.baseline_evidence import Example
    from chrys.service.approval.session_learning import learn_examples
    from chrys.service.profiles.models.schema import ModelProfile

    config, folder, _, _ = session
    profile = ModelProfile(id="review", name="Review", provider="mock")
    item = Example("once", 1, "just this once", str(tmp_path), "docs", "file.edit", "a.md", "user")
    monkeypatch.setattr("chrys.service.llm.clients.scoped_client", lambda _: pytest.fail("unused model client"))
    for checkpoint in (None, folder / "approval-learning.json"):
        result = await learn_examples([item], BaselineStore(config), profile, "both", checkpoint=checkpoint)
        assert not result.suggestions


@pytest.mark.parametrize("failure", ["client", "stream", "timeout", "invalid", "setup"])
@pytest.mark.parametrize("withdraw", [False, True])
def test_manual_learning_failure_reports_processed_withdrawals(
    session, tmp_path, monkeypatch, capsys, failure, withdraw
):
    from chrys.app.cli import approval_baselines
    from chrys.foundation.errors import ProviderResponseError
    from chrys.kernel import ChatClientException

    config, folder, history, model = session
    monkeypatch.setattr(approval_baselines, "get_platform", lambda: SimpleNamespace(config_dir=config))
    monkeypatch.setattr(approval_baselines, "bootstrap_runtime", lambda **kwargs: None)
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "A.md", path_pattern("A.md"), "candidate", ("prior",))
    store.propose([rule])
    store.activate(rule.id)
    if withdraw:
        _record_decision(history, tmp_path, [Message("user", ["Edit A"])], path="A.md", decision="rejected")
        history.insert_turn_marker()
    _record_decision(history, tmp_path, [Message("user", ["Edit B"])], path="B.md", decision="approved")
    _save(folder, history)
    detail = "Connection lost\nAuthorization: Bearer private-credential"
    if failure == "setup":
        (config / "models" / "review.yaml").write_text("name: Review\nprovider: invalid\n", encoding="utf-8")
    elif failure == "invalid":
        model.return_value = SimpleNamespace(text="{")
    else:
        model.side_effect = {
            "client": ChatClientException(detail),
            "stream": ProviderResponseError("stream_interrupted", detail, retryable=True),
            "timeout": TimeoutError(),
        }[failure]
    assert approval_baselines.main(["learn", "--session", _SESSION, "--model", "review"]) == 1
    err = capsys.readouterr().err
    assert err and "Traceback" not in err and "private-credential" not in err
    assert ("withdrawal" in err.lower()) == withdraw
    if withdraw:
        assert "approval baseline list" in err
    if failure == "setup":
        model.assert_not_awaited()
    assert [r.state for r in store.load()] == (["revoked"] if withdraw else ["active"])


async def test_format_retry_recovers_and_clears_failure_count(session, tmp_path):
    from chrys.service.approval.baseline_evidence import Example
    from chrys.service.approval.session_learning import _fingerprint, _read_progress, learn_examples
    from chrys.service.profiles.models.schema import ModelProfile

    config, folder, _, model = session
    profile = ModelProfile(id="review", name="Review", provider="mock")
    store = BaselineStore(config)
    item = Example("one", 1, "edit", str(tmp_path), "docs", "file.edit", "guide.md", "user")
    path = folder / "approval-learning.json"
    key = _fingerprint(item, profile)
    model.side_effect = [
        SimpleNamespace(text="{"),
        SimpleNamespace(text="{"),
        TimeoutError(),
        SimpleNamespace(text="[]"),
    ]
    await learn_examples([item], store, profile, "both", checkpoint=path)
    assert _read_progress(path) == ([], {key: 1})
    with pytest.raises(TimeoutError):
        await learn_examples([item], store, profile, "both", checkpoint=path)
    assert _read_progress(path) == ([], {key: 1})
    await learn_examples([item], store, profile, "both", checkpoint=path)
    assert _read_progress(path) == ([key], {})
    await learn_examples([item], store, profile, "both", checkpoint=path)
    assert model.await_count == 4


def test_structured_calls_do_not_read_legacy_events(session, tmp_path, monkeypatch):
    _, folder, history, _ = session
    _record_decision(history, tmp_path, [Message("user", ["Edit A"])], path="A.md", decision="approved")
    _save(folder, history)
    monkeypatch.setattr("chrys.service.approval.baseline_history._local_events", lambda *_: pytest.fail("legacy scan"))
    assert [item.path for item in read_examples(folder)] == ["A.md"]


@pytest.mark.parametrize("status", ["reuse_approved", "bypass_approved"])
def test_unconfirmed_case_variant_cannot_redirect_a_named_withdrawal(session, tmp_path, status, monkeypatch):
    import os

    _, folder, history, _ = session
    _record_decision(
        history, tmp_path, [Message("user", ["Edit both files"])], path="A.md", source="baseline", decision="approved"
    )
    history.messages.append(_call(tmp_path, "a.md", "other", status))
    history.insert_turn_marker()
    history.messages.append(Message("user", ["以后编辑 a.md 先问我"]))
    _save(folder, history)

    # Exercise all three volume answers even on case-insensitive CI runners.
    original = os.path.samefile

    def samefile(left, right):
        if {str(left), str(right)} == {str(tmp_path / "A.md"), str(tmp_path / "a.md")}:
            if same is None:
                raise FileNotFoundError
            return same
        return original(left, right)

    monkeypatch.setattr(os.path, "samefile", samefile)
    for same in (False, None, True):
        assert [e.path for e in read_examples(folder) if e.can_withdraw] == (["A.md"] if same else [])


@pytest.mark.parametrize(
    "tail", ['{"private-text":', "[]", '{"session_id":"0123456789ab","event_type":"approval.resolved","payload":null}']
)
async def test_unreadable_legacy_evidence_keeps_structured_withdrawals(session, tmp_path, caplog, tail):
    config, folder, history, model = session
    _record_decision(
        history, tmp_path, [Message("user", ["Edit both files"])], path="A.md", source="baseline", decision="approved"
    )
    history.messages.append(_call(tmp_path, "B.md", "old", "user_approved"))
    history.insert_turn_marker()
    history.messages.append(Message("user", ["以后那个文件先问我"]))
    history.insert_turn_marker()
    _record_decision(history, tmp_path, [Message("user", ["Edit C"])], path="C.md", decision="rejected")
    (folder / "trajectory").mkdir()
    atomic_write_owner_only_text(folder / "trajectory" / "events.jsonl", tail)
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "C.md", path_pattern("C.md"), "candidate", ("prior",))
    store.propose([rule])
    store.activate(rule.id)
    rows = await _replay(config, folder, history)
    assert [(e.path, e.kind) for e in rows] == [("A.md", "baseline"), ("C.md", "negative")]
    assert store.load()[0].state == "revoked"
    assert "legacy" in caplog.text.lower() and "private-text" not in caplog.text
    model.assert_not_awaited()


def test_legacy_rejection_does_not_need_a_trajectory(session, tmp_path, monkeypatch):
    _, folder, history, _ = session
    history.messages.extend([Message("user", ["Old request"]), _call(tmp_path, "A.md", "old", "user_rejected")])
    history.insert_turn_marker()
    _record_decision(history, tmp_path, [Message("user", ["Edit B"])], path="B.md", decision="rejected")
    _save(folder, history)
    monkeypatch.setattr("chrys.service.approval.baseline_history._local_events", lambda *_: pytest.fail("legacy scan"))
    assert [item.path for item in read_examples(folder) if item.can_withdraw] == ["B.md"]


def test_failed_withdrawal_is_never_reported_as_processed(session, tmp_path, monkeypatch, capsys):
    from chrys.app.cli import approval_baselines

    config, folder, history, model = session
    monkeypatch.setattr(approval_baselines, "get_platform", lambda: SimpleNamespace(config_dir=config))
    monkeypatch.setattr(approval_baselines, "bootstrap_runtime", lambda **kwargs: None)
    _record_decision(history, tmp_path, [Message("user", ["Edit A"])], path="A.md", decision="rejected")
    _save(folder, history)

    def fail(*args):
        raise TimeoutError("Withdrawal lock unavailable")

    monkeypatch.setattr(BaselineStore, "withdraw", fail)
    assert approval_baselines.main(["learn", "--session", _SESSION, "--model", "review"]) == 1
    err = capsys.readouterr().err
    assert "Processed" not in err and "Traceback" not in err
    model.assert_not_awaited()


@pytest.mark.parametrize("quote", [{"text": "edit"}, [], False, 0])
async def test_invalid_quote_requires_repair_before_checkpoint(session, tmp_path, quote):
    from chrys.service.approval.baseline_evidence import Example
    from chrys.service.approval.session_learning import _fingerprint, _read_progress, learn_examples
    from chrys.service.profiles.models.schema import ModelProfile

    config, folder, _, model = session
    store = BaselineStore(config)
    profile = ModelProfile(id="review", name="Review", provider="mock")
    path = folder / "approval-learning.json"
    item = Example("one", 1, "edit", str(tmp_path), "docs", "file.edit", "A.md", "user")
    proposal = {"call": item.id, "duration": "inferred", "selector": item.path}
    bad = SimpleNamespace(text=json.dumps([{**proposal, "quote": quote}]))
    good = SimpleNamespace(text=json.dumps([{**proposal, "quote": None}]))
    model.side_effect = [bad, bad, good]
    await learn_examples([item], store, profile, "both", checkpoint=path)
    key = _fingerprint(item, profile)
    assert _read_progress(path) == ([], {key: 1})
    assert not store.load()
    await learn_examples([item], store, profile, "both", checkpoint=path)
    assert _read_progress(path) == ([key], {})
    assert [rule.selector for rule in store.load()] == ["A.md"]


async def test_retry_limit_protects_current_failures_and_bounds_old_ones(session, tmp_path, monkeypatch):
    from chrys.service.approval import session_learning
    from chrys.service.approval.baseline_evidence import Example
    from chrys.service.profiles.models.schema import ModelProfile

    config, folder, _, model = session
    store = BaselineStore(config)
    profile = ModelProfile(id="review", name="Review", provider="mock")
    path = folder / "approval-learning.json"
    monkeypatch.setattr(session_learning, "_MAX_OTHER_FINGERPRINTS", 2)
    rows = [Example(c, 1, "edit", str(tmp_path), "docs", "file.edit", f"{c}.md", "user") for c in "abcd"]
    model.return_value = SimpleNamespace(text="{")
    for _ in range(2):
        await session_learning.learn_examples(rows, store, profile, "both", checkpoint=path)
    assert model.await_count == 4
    # Persist an unrelated batch while all earlier rows have exhausted their retries.
    model.return_value = SimpleNamespace(text="[]")
    new = replace(rows[0], id="new", turn=2, path="new.md")
    await session_learning.learn_examples([*rows, new], store, profile, "both", checkpoint=path)
    assert model.await_count == 5
    _, counts = session_learning._read_progress(path)
    assert counts == {session_learning._fingerprint(row, profile): 2 for row in rows}
    await session_learning.learn_examples([replace(new, query="fresh")], store, profile, "both", checkpoint=path)
    assert len(session_learning._read_progress(path)[1]) == 2


def test_sub_agent_evidence_cannot_revoke_or_separate_an_approval_from_a_real_correction(session, tmp_path):
    from chrys.kernel.delegation import _notice

    _, folder, history, _ = session
    correction = "Ask me before editing docs/guide.md."
    history.messages.extend(
        [
            Message("user", ["update the guide"]),
            _call(tmp_path, "docs/guide.md", "edit", "baseline_approved"),
            _notice("report", correction),
            _notice("reminder", "work in progress"),
        ]
    )
    _save(folder, history)
    assert [e.kind for e in read_examples(folder)] == ["baseline"]
    history.messages.append(Message("user", [correction]))
    _save(folder, history)
    assert [e.kind for e in read_examples(folder)] == ["baseline", "negative"]

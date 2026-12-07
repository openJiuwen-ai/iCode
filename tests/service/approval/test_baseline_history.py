# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Approval evidence stays attached to the original call when history is marked or folded."""

from __future__ import annotations

import json
from argparse import Namespace
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from chrys.app.cli.approval_baselines import _learn
from chrys.foundation.config.settings import resolve_sessions_dir
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.platform.files import atomic_write_owner_only_text
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.trajectory.metadata import OPERATION_ID_KEY
from chrys.kernel import Content, Message
from chrys.service.approval.baseline_learning import learn, read_examples
from chrys.service.approval.baselines import BaselineStore, Rule, path_pattern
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


def _save(folder, history):
    stamp_history_item_ids(history.state)
    atomic_write_owner_only_text(
        folder / "session.json", json.dumps({"meta": {"session_id": _SESSION}, "state": serialize_state(history.state)})
    )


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
    store.update([rule])
    approval = "baseline_approved" if withdraw else "user_approved"
    source = "baseline" if withdraw else "approved"
    history.messages.extend([Message("user", ["update the guide"]), _call(tmp_path, rule.selector, "op1", approval)])
    if marker in {"interrupted", "interrupted_then_normal"}:
        history.insert_interrupted_marker()
    if marker in {"normal", "interrupted_then_normal"}:
        history.insert_turn_marker()
    history.messages.append(Message("user", [instruction]))
    for _ in range(2):
        examples = await _replay(config, folder, history)
        assert [x.source for x in examples] == ([source, "negative"] if withdraw else [source])
        assert store.load()[0].state == ("revoked" if withdraw else "active")
    # A spurious persisted counterexample would also suppress a new overlapping proposal.
    broader = replace(rule, selector="docs/*.md", pattern=path_pattern("docs/*.md"), state="candidate")
    store.update([broader])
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
    assert [e.path for e in read_examples(folder) if e.source == "negative"] == ["docs/a.md"]
    history.messages[-1] = Message("user", ["Ask me first for that action."])
    _save(folder, history)
    assert not [e for e in read_examples(folder) if e.source == "negative"]
    history.insert_turn_marker()
    history.messages.append(Message("user", ["请不要修改 docs/b.md。"]))
    _save(folder, history)
    assert not [e for e in read_examples(folder) if e.source == "negative"]


async def test_learner_replays_originals_across_multiple_compressions(session, tmp_path):
    config, folder, history, model = session
    rule = Rule(str(tmp_path), "docs", "file.edit", "docs/*.md", path_pattern("docs/*.md"), "active", ("old",))
    private = _call(tmp_path, "docs/private.md", "rejected", "user_rejected")
    public = _call(tmp_path, "docs/public.md", "approved", "auto_approved")
    history.messages.extend([Message("user", ["edit private"]), private])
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
        store.update([rule])
        examples = await _replay(config, folder, history)
        if expected is None:
            expected = examples
        assert examples == expected
        assert [(e.source, e.path) for e in examples] == [
            ("negative", "docs/private.md"),
            ("auto", "docs/public.md"),
            ("auto", "README.md"),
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
    assert [e.source for e in read_examples(folder)] == ["baseline"]
    history.messages[-1] = Message("user", ["Ask me before editing `never`."])
    _save(folder, history)
    assert [e.source for e in read_examples(folder)] == ["baseline", "negative"]


def test_live_withdrawal_can_refer_to_an_archived_turn(session, tmp_path):
    _, folder, history, _ = session
    history.messages.extend(
        [Message("user", ["edit the guide"]), _call(tmp_path, "doc.md", "one", "baseline_approved")]
    )
    history.insert_turn_marker()
    history.messages.append(Message("user", ["Ask me first for that action."]))
    _save(folder, history)
    expected = read_examples(folder)
    assert [e.source for e in expected] == ["baseline", "negative"]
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
    store.update([rule])
    call = _call(tmp_path, "docs/public.md", "a", "baseline_approved")
    approval = call.contents[0].additional_properties["_approval"]
    action = json.loads(approval["baseline_action"])
    approval["baseline_action"] = json.dumps({**action, "baseline_scope": previous_scope})
    history.messages.extend([Message("user", ["edit the guide"]), call])
    history.insert_turn_marker()
    history.messages.append(Message("user", [query]))
    for _ in range(2):
        examples = await _replay(config, folder, history)
        assert [(e.source, e.session_only) for e in examples][-1] == ("negative", local)
        assert not store.matching(rule.root, "docs", "file.edit", "docs/public.md", _SESSION)
        other = store.matching(rule.root, "docs", "file.edit", "docs/public.md", "000000000001")
        sibling = store.matching(rule.root, "docs", "file.edit", "docs/other.md", _SESSION)
        assert other == sibling == ((rule.id,) if local else ())
    if local:
        exception = next(r for r in store.load() if r.session_id == _SESSION)
        store.update([], activate=exception.id)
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
    store.update([rule])
    call = _call(tmp_path, "doc.md", "asked-again", "user_rejected")
    approval = call.contents[0].additional_properties["_approval"]
    action = json.loads(approval["baseline_action"])
    approval["baseline_action"] = json.dumps({**action, "baseline_scope": "session"})
    history.messages.extend([Message("user", ["edit the guide"]), call])
    await _replay(config, folder, history)
    assert not store.matching(rule.root, rule.workspace, rule.operation, rule.selector, _SESSION)
    assert store.matching(rule.root, rule.workspace, rule.operation, rule.selector, "000000000001") == (rule.id,)


async def test_shared_withdrawal_replay_preserves_later_manual_activation(session, tmp_path):
    config, folder, history, _ = session
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "*.md", path_pattern("*.md"), "active", ("old",))
    store.update([rule])
    for operation in ("first", "second"):
        history.messages.extend(
            [Message("user", ["update the guide"]), _call(tmp_path, "doc.md", operation, "user_rejected")]
        )
        await _replay(config, folder, history)
        assert store.load()[0].state == "revoked"
        store.update([], activate=rule.id)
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
    assert (call.source, call.path) == ("baseline", "child.md")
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


async def test_automatic_learning_snapshots_each_trigger_and_keeps_candidates_inert(session, tmp_path):
    import asyncio

    from chrys.service.approval.auto_learning import AutoBaselineLearner
    from chrys.service.profiles.models.schema import ModelProfile

    config, folder, history, model = session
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
    _save(folder, history)
    await learner.submit(config, folder, _SESSION, profile)
    await learner.drain()
    model.assert_not_awaited()

    history.messages.append(_call(tmp_path, "a.md", "op1", "user_approved"))
    _save(folder, history)
    await learner.submit(config, folder, _SESSION, profile)
    await asyncio.wait_for(started.wait(), timeout=5)
    history.messages.append(_call(tmp_path, "b.md", "op2", "user_approved"))
    _save(folder, history)
    try:
        await asyncio.wait_for(learner.submit(config, folder, _SESSION, profile), timeout=5)
        assert inputs == [["a.md"]]
    finally:
        release.set()
    await learner.drain()
    assert inputs[0] == ["a.md"]
    assert "b.md" in [path for batch in inputs[1:] for path in batch]
    assert {(r.selector, r.state) for r in BaselineStore(config).load()} == {
        ("a.md", "candidate"),
        ("b.md", "candidate"),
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
    from chrys.service.approval.baseline_learning import Example
    from chrys.service.approval.session_learning import learn_examples
    from chrys.service.profiles.models.schema import ModelProfile

    config, _, _, model = session
    store = BaselineStore(config)
    rule = Rule(str(tmp_path), "docs", "file.edit", "doc.md", path_pattern("doc.md"), "active", ("old",))
    store.update([rule])
    withdrawal = Example("w", 1, "ask me", rule.root, "docs", "file.edit", "doc.md", "negative", _SESSION, local)
    positive = replace(withdrawal, id="p", path="other.md", source="user")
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
    assert [e.path for e in read_examples(folder) if e.source == "negative"] == (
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
    store.update([shared])
    evidence = []
    for sid in (child, grandchild, child):
        rows = read_examples(sessions.session_dir(sid))
        positive, negative = rows
        assert positive.session_id == _SESSION and positive.source == source
        assert negative.source == "negative" and negative.session_id == owner
        evidence.append((negative.id, negative.user_message_refs))
        store.update([], session_withdrawals=(negative.session_withdrawal(),))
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
    _save(folder, history)
    learner = auto_learning.AutoBaselineLearner()
    profile = ModelProfile(id="review", name="Review", provider="mock")
    monkeypatch.setattr(auto_learning, "_CLOSE_TIMEOUT_SECONDS", 0)
    await learner.submit(config, folder, _SESSION, profile)
    try:
        await wait_for(entered.is_set)
        await asyncio.wait_for(learner.close(), timeout=2)
        await wait_for(model_tasks[0].done)
        assert cancelled.is_set() and model_tasks[0].cancelled()
    finally:
        release.set()
        await learner.close()

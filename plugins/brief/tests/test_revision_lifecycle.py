# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Recovery, redelivery, and shortcut routing through the installed plugin."""
# ruff: noqa: S101 - test assertions.

from __future__ import annotations

import json

import pytest
import test_host_flow as flow
from plugins.brief.scripts.brief.adapters.context import _template_prefix
from plugins.brief.scripts.brief.implementation.gate.controller import STATE

from chrys.extensions import ContextState

home, endpoint = flow.home, flow.endpoint


def host(root):
    return flow.Host(root, flow.loaded_entry.extension, managed=flow._MANAGED)


async def test_restore_withdraws_only_invalid_inputs_and_their_projection(home, endpoint):
    h = host(home)
    h.select_maintenance_profile()
    async with h:
        await h.user_input(flow._REQUEST)
        key = flow.new_analytics_id()
        await h.scope.events.input(key, "Expanded OLDPLAN", source="command", injected=False, typed="/plan OLDPLAN")
        await h.shell("cat total.py", "return a + b")
        await h.runtime.update_requirements()
        assert h.runtime.gate.latest_brief()
    async with host(home) as r:
        await r.scope.events.change("restore", (key,))
        g = r.runtime.gate
        assert not g.latest_brief()
        assert key not in g.state()[STATE].get("shortcut_context", {})
        assert len((await g.ready()).evidence.snapshot()) == 1
        assert not (await g.ready()).goals.snapshot().description
        await r.user_input("Also add tests.")
        await r.runtime.update_requirements()
        issue, ctx = (await g.ready())._extracted_input
        assert flow._REQUEST in issue and "Also add tests." in issue
        assert "OLDPLAN" not in issue + ctx
        await r.scope.events.change("retry", (flow.new_analytics_id(),))
        assert g.latest_brief()
    async with host(home) as r:
        assert len(r.runtime.gate.state()[STATE]["user_inputs"]) == 2


async def test_withdraw_unprocessed_input_keeps_earlier_assessment(home, endpoint):
    h = host(home)
    h.select_maintenance_profile()
    async with h:
        await h.user_input(flow._REQUEST)
        await h.runtime.update_requirements()
        old = h.runtime.gate.latest_brief()
        key = flow.new_analytics_id()
        await h.scope.events.input(key, "Abandoned task", source="user", injected=False)
        await h.scope.events.change("withdraw", (key,))
        assert h.runtime.gate.latest_brief() == old
        assert [row["text"] for row in h.runtime.gate.state()[STATE]["user_inputs"]] == [flow._REQUEST]


async def test_workspace_identity_and_root_alias(home, endpoint):
    h = host(home)
    h.select_maintenance_profile()
    async with h:
        await h.user_input(flow._REQUEST)
        await h.shell("cat total.py", "return a + b")
        await h.runtime.update_requirements()
    from plugins.brief.scripts.brief.adapters.session.storage import Artifacts
    from plugins.brief.scripts.brief.implementation.gate.controller import BriefGate

    g = h.runtime.gate
    alias = home / "alias"
    alias.symlink_to(g.cwd, target_is_directory=True)
    other = home / "other"
    other.mkdir()
    for root in (alias, other):
        check = BriefGate(
            model=g.model, directory=g.directory, cwd=root, session_id=g.session_id, artifacts=Artifacts()
        )
        check.bind()
        sess = await check.ready()
        if root == alias:
            assert check.latest_brief() and sess.evidence.snapshot()
        else:
            assert not check.latest_brief()
            assert not sess.evidence.snapshot() and not sess.current_claims().state.active_ids
            assert "workspace" in (await check.inspect(["R1"])).lower()
            assert (await check.review_brief())["reason"] == "workspace_changed"
            assert check.state()[STATE]["user_inputs"][0]["text"] == flow._REQUEST


@pytest.mark.parametrize(
    ("sources", "keep"),
    [
        ([], True),
        ([(".", "filesystem.read")], True),
        ([("alias", "filesystem.read")], True),
        ([("sub", "shell"), (".", "filesystem.read")], True),
        ([("sub", "shell")], False),
        ([("sub", "filesystem.read"), (".", "filesystem.read")], False),
        ([("..", "filesystem.read")], False),
        ([(".", "filesystem.read"), ("..", "shell")], False),
        ([("", "filesystem.read")], False),
        ([("relative", "filesystem.read")], False),
    ],
)
async def test_legacy_workspace_evidence(tmp_path, sources, keep):
    from brief_testing import ScriptedModel, open_gate

    (tmp_path / "sub").mkdir()
    (tmp_path / "alias").symlink_to(tmp_path, target_is_directory=True)
    model = ScriptedModel()
    gate, session = await open_gate(tmp_path, model)
    gate.capture_user_input("m1", flow._REQUEST)
    for step, (source, kind) in enumerate(sources, 1):
        await session.evidence.record(
            kind="observation",
            outcome="ok",
            tool_name="bash" if kind == "shell" else "read_file",
            tool_kind=kind,
            step=step,
            target="total.py",
            summary="read total.py",
            excerpt="a + b",
            raw_result="a + b",
            files=("total.py",),
            working_dir=source if source in ("", "relative") else str(tmp_path / source),
        )
    gate.save()
    old = gate.store.load()
    old.pop("workspace_root")
    gate.store.save(old)
    restored, current = await open_gate(tmp_path, model)
    assert restored.state()[STATE]["user_inputs"] == old["user_inputs"]
    assert len(current.evidence.snapshot()) == (len(sources) if keep else 0)
    archive = gate.store.ledger / "session.json"
    assert archive.exists() != keep
    if not keep:
        archived = json.loads(archive.read_text(encoding="utf-8"))["state"]
        assert archived["core"]["brief"]["evidence"] == old["core"]["brief"]["evidence"]
        assert (await restored.review_brief())["reason"] == "workspace_unverified"
        assert "cannot verify" in (await restored.inspect(["R1"])).lower()
        assert not model.calls


async def test_legacy_pending_write_outside_workspace_is_archived(tmp_path):
    from brief_testing import ScriptedModel, open_gate
    from plugins.brief.scripts.brief.implementation.evidence.observation import ToolObservation

    gate, _ = await open_gate(tmp_path, ScriptedModel())
    gate.observe(ToolObservation("bash", "shell", {"command": "touch total.py"}, working_dir=str(tmp_path.parent)))
    old = gate.store.load()
    old.pop("workspace_root")
    gate.store.save(old)
    restored, _ = await open_gate(tmp_path, ScriptedModel())
    assert not restored.state()[STATE]["pending"]
    assert (await restored.review_brief())["reason"] == "workspace_unverified"
    assert json.loads((gate.store.ledger / "session.json").read_text(encoding="utf-8"))["state"] == old


async def test_acknowledged_brief_refreshes_settings_only_on_withdrawal(home, endpoint):
    h = host(home)
    h.select_maintenance_profile()
    config = home / "config/brief.json"
    config.write_text('{"auto_update_requirement_status":true}', encoding="utf-8")
    async with h:
        await h.user_input(flow._REQUEST)
        await h.runtime.update_requirements()
        h.runtime.gate.acknowledge_request(1)
    config.write_text('{"brief_budget_chars":1000}', encoding="utf-8")
    async with host(home) as r:
        delivery = r.runtime.delivery
        assert await delivery.context_update(None) is None
        assert r.runtime.gate.latest_brief()["sequence"] == 1
        assert await delivery.context_update(ContextState("brief", 2, None, 2, True))
        current = r.runtime.gate.latest_brief()
        assert current["sequence"] == 2 and not current["auto_update_requirement_status"]
        assert current["brief_budget_chars"] == 1000


@pytest.mark.parametrize(
    ("before", "after", "expected"),
    [
        ("", "update goal 每页 50 条", "每页 50 条"),
        ("update goal 每页 20 条", "update goal 每页 50 条", "每页 50 条"),
        ("update goal 每页 20 条", "check R1", None),
    ],
)
async def test_edited_managed_arguments(home, endpoint, before, after, expected):
    h = host(home)
    h.select_maintenance_profile()
    async with h:
        await h.user_input(flow._REQUEST)
        await h.runtime.update_requirements()
        context = h.bound.contexts[0]
        raw = ("/brief " + before).strip()
        note = await context.declaration.func(context.turn_context(raw))
        assert "Open requirements:" not in (note or "")
        await h.scope.events.input(
            flow.new_analytics_id(), _template_prefix() + after, source="command", injected=False, typed=raw
        )
        rows = [r["text"] for r in h.runtime.gate.state()[STATE]["user_inputs"]]
        assert rows == [flow._REQUEST] + ([expected] if expected else [])


async def test_inspect_path_boundaries(home, endpoint):
    h = host(home)
    h.select_maintenance_profile()
    async with h:
        await h.user_input(flow._REQUEST)
        names = [
            "Dockerfile",
            "LICENSE",
            "app.config",
            "my app.py",
            "docs/使用 指南.md",
            "subtotal.py",
            "a/x.py",
            "b/x.py",
        ]
        for f in names:
            await h.tool_result("read_file", "filesystem.read", {"path": f}, "1|data")
        await h.runtime.update_requirements()
        before = len(endpoint.calls)
        for i, f in enumerate(names, 1):
            assert f"E-{i:03d}" in await h.runtime.inspect([f])
        for query in ("total.py", "pkg/Dockerfile", "./"):
            assert "not found" in await h.runtime.inspect([query])
        assert "ambiguous" in (await h.runtime.inspect(["x.py"])).lower()
        assert len(endpoint.calls) == before
        assert "Search:" in await h.runtime.inspect(["src/login.py改过吗"])


async def test_lookup_dispatches_final_id_and_rejects_modified_template(home, endpoint):
    h = host(home)
    h.select_maintenance_profile()
    async with h:
        await h.user_input(flow._REQUEST)
        await h.shell("cat total.py", "return a + b")
        await h.runtime.update_requirements()
        before = len(endpoint.calls)
        raw = "/brief check R1"
        context = h.bound.contexts[0]
        note = await context.declaration.func(context.turn_context(raw))
        assert "R1" not in note
        await h.scope.events.input(
            flow.new_analytics_id(), _template_prefix() + "check E-001", source="command", injected=False, typed=raw
        )
        [result] = await h.model_request()
        assert result.key == "brief.shortcut" and "E-001" in result.text
        await h.scope.events.input(
            flow.new_analytics_id(),
            "unrecognized expansion",
            source="command",
            injected=False,
            typed="/brief update goal old",
        )
        [result] = await h.model_request()
        assert "re-enter" in result.text
        assert [r["text"] for r in h.runtime.gate.state()[STATE]["user_inputs"]] == [flow._REQUEST]
        assert len(endpoint.calls) == before


async def test_batch_queries_stay_local(home, endpoint):
    h = host(home)
    h.select_maintenance_profile()
    async with h:
        await h.user_input(flow._REQUEST)
        await h.runtime.update_requirements()
        before = len(endpoint.calls)
        result = await h.runtime.inspect(["total function?", "sum?", "R1"])
        assert "Batch lookup uses local keywords" in result and "R1" in result
        assert len(endpoint.calls) == before


def test_large_edit_and_lf_read_range(tmp_path):
    from plugins.brief.scripts.brief.implementation.evidence.models import EvidenceRecord
    from plugins.brief.scripts.brief.implementation.review import review_change_context

    p = tmp_path / "total.py"
    p.write_text("x\n" * 10000 + "return a - b\n" + "x\n" * 10000, encoding="utf-8")
    edit = EvidenceRecord(
        1, "change", "ok", "edit_file", files=(p.name,), action_input=json.dumps({"new_string": "a - b"})
    )
    shown = review_change_context(str(tmp_path), (edit,))
    assert "return a - b" in shown["changes"]["E-001"][p.name]
    assert len(shown["changes"]["E-001"][p.name]) <= 16000
    assert shown["incomplete_changes"] == ["E-001"]
    p.write_text("old\fhidden\nreturn a - b\nlast\n", encoding="utf-8")
    read = EvidenceRecord(1, "observation", "ok", "read_file", files=(p.name,), read_range=(2, 2))
    shown = review_change_context(str(tmp_path), (read,), recheck_reads=frozenset({"E-001"}))
    assert shown["current_reads"]["E-001"][p.name] == "[lines 2-2]\nreturn a - b"


def test_offline_rejects_unknown_format_and_dangling_claim(tmp_path):
    document = {"format": "brief-session-v1", "state": {"version": 1, "core": {"brief": None}}}
    for value in (
        {},
        {"schema_version": 90},
        {"schema_version": 1, "goal": {}, "evidence": [], "claims": {"state": {"active_ids": ["C-001"]}}},
    ):
        document["state"]["core"]["brief"] = value
        (tmp_path / "session.json").write_text(json.dumps(document), encoding="utf-8")
        with pytest.raises(ValueError):
            flow.status.snapshot(tmp_path)


async def test_restore_more_than_4096_claims():
    from plugins.brief.scripts.brief.implementation.claims.store import ClaimStore

    store = ClaimStore()
    snap = await store.restore(
        {
            "claims": [{"id": f"C-{i:03d}", "statement": "request", "kind": "stated"} for i in range(1, 4098)],
            "state": {"active_ids": ["C-4097"]},
        }
    )
    assert len(snap.claims) == 4097 and snap.state.active_ids == ("C-4097",)
    assert store._next_sequence == 4098


async def test_short_read_only_task_can_start_explicit_review(home, endpoint):
    h = host(home)
    h.select_maintenance_profile()
    async with h:
        await h.user_input(flow._REQUEST)
        await h.tool_result("read_file", "filesystem.read", {"path": "total.py"}, "1|return a + b")
        await h.runtime.review_brief()
        assert endpoint.calls.count("BriefRequirementAssessment") == 1


@pytest.mark.parametrize("suffix", ["", " && cat previous.log"])
async def test_mixed_stdout_never_supplies_named_passes(home, endpoint, suffix):
    h = host(home)
    h.select_maintenance_profile()
    async with h:
        await h.user_input(flow._REQUEST)
        name = "test_b.py::test_b" if suffix else "test_a.py::test_a"
        await h.shell("pytest -v test_a.py" + suffix, f"{name} PASSED\n1 passed")
        gate = h.runtime.gate
        session = await gate.ready()
        await gate.flush_observations(session)
        checks = await session.reusable_checks()
        details = (await session._assessment_evidence({"E-001"}, []))["E-001"]
        if suffix:
            assert not checks and not details["tests"]
            assert details["mixed_output"]
        else:
            assert checks == {"E-001": [name]} and details["tests"] == [name]


async def test_compact_diagnostics_do_not_truncate_the_checkpoint(home, endpoint, monkeypatch):
    from plugins.brief.scripts.brief.adapters.session import tool_session as runtime_module

    h = host(home)
    h.select_maintenance_profile()
    async with h:
        await h.user_input(flow._REQUEST)
        await h.shell("cat total.py", "return a + b")
        await h.runtime.update_requirements()
        monkeypatch.setattr(runtime_module, "MAX_EVIDENCE_DISPLAY_RECORDS", 0)
        info = h.runtime._diagnostic_state()
        assert info["core"] is None and info["evidence_count"] == 1
        assert len(h.runtime.gate.store.load()["core"]["brief"]["evidence"]) == 1

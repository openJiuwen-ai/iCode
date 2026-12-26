# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Reviews compare the actual work with each requirement, independent of suggested links."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import json

import pytest
from brief_testing import ScriptedModel, claim, delta, open_gate, record_edit, set_requirements, verdict
from plugins.brief.scripts.brief.implementation.evidence.models import EvidenceRecord
from plugins.brief.scripts.brief.implementation.gate.controller import STATE
from plugins.brief.scripts.brief.implementation.ports import ModelReply
from plugins.brief.scripts.brief.implementation.review import REVIEW_PROMPT, review_changes


class RequestModel(ScriptedModel):
    async def complete(self, *, response_schema, **kwargs):
        if response_schema["title"] == "IssueRequirementExtraction":
            # Splitting a task into items can lose a condition supplied in a follow-up.
            return ModelReply(
                json.dumps(
                    {
                        "goal": "Display a total.",
                        "requirements": [{"id": "R1", "text": "Display a total.", "reference_derived": False}],
                        "constraints": [],
                        "signature_changes": [],
                    }
                )
            )
        return await super().complete(response_schema=response_schema, **kwargs)


async def test_review_preserves_user_scope_across_extraction_and_restore(tmp_path):
    root = tmp_path.resolve()
    model = RequestModel([delta(coverage={"R1": []})], [verdict("R1", "met", ["E-001"])])
    gate, session = await open_gate(root, model)
    request = "Display a total on all pages."
    correction = "Limit this to the summary page."
    gate.capture_user_input("u1", request)
    gate.capture_user_input("u2", correction)
    await gate.update_requirements()
    (root / "pages.py").write_text("if page == 'summary': display(total)", encoding="utf-8")
    await record_edit(session, "pages.py", step=1)
    gate.save()

    restored, _ = await open_gate(root, model)
    await restored.review_brief()

    prompt = json.loads(model.asked[-1])
    assert prompt["original_request"] == f"{request}\n\n--- User follow-up ---\n\n{correction}"
    assert prompt["items"][0]["requirement"] == "Display a total."
    assert "repository_context" not in prompt
    assert "original_request" in REVIEW_PROMPT


async def test_review_uses_current_code_and_unlinked_claim_without_a_test(tmp_path):
    model = ScriptedModel(
        [
            delta(
                claims=[claim("The empty branch returns zero.", ["E-001"], ["total.py"])],
                coverage={"R1": [], "R2": ["<new:0>"], "R3": []},
            )
        ],
        [
            verdict("R1", "met", ["C-001"]),
            verdict("R2", "partial", ["E-001"], check="Reject negative inputs.")
            | {"why": "The sum works but negative inputs are still accepted."},
            verdict("R3", "met", ["E-001"]),
        ],
    )
    gate, session = await open_gate(tmp_path.resolve(), model)
    await set_requirements(session, "Return zero for no values.", "Sum and reject negatives.", "Sum all values.")
    source = "def total(values): return sum(values)"
    (tmp_path / "total.py").write_text(source, encoding="utf-8")
    await record_edit(session, "total.py", step=1)
    await gate.automatic_brief()
    result = await gate.review_brief()
    prompt = json.loads(model.asked[-1])
    assert prompt["original_request"] == ""
    assert prompt["items"][0]["suggested_claims"] == []
    assert prompt["changes"]["E-001"]["total.py"] == source
    assert prompt["claims"]["C-001"]["statement"] == "The empty branch returns zero."
    assert "test" not in REVIEW_PROMPT.lower()
    assert "evidence" not in prompt
    assert result["requirement_statuses"]["met"] == ["R1", "R3"]
    assert result["requirement_statuses"]["partial"] == ["R2"]
    (group,) = result["open_items"]["groups"]
    assert group["why"] == "The sum works but negative inputs are still accepted."
    assert group["check"] == "Reject negative inputs."
    assert result["next_check"] == "R2: Reject negative inputs."
    assert result["next_check"] in result["priority_checks"]
    assert "next_action" not in result
    assert "inspect_brief" not in result["next_check"]
    assert (await gate.review_brief())["next_check"] == result["next_check"]
    assert len(model.asked) == 1
    assert session.claims.snapshot().state.requirement_status["R1"].claim_ids == ("C-001",)


async def test_current_file_supersedes_a_previous_change(tmp_path):
    model = ScriptedModel([delta(coverage={"R1": []})], [verdict("R1", "met", ["E-001"])])
    gate, session = await open_gate(tmp_path.resolve(), model)
    await set_requirements(session, "Return zero.")
    path = tmp_path / "total.py"
    path.write_text("total = 0", encoding="utf-8")
    await record_edit(session, "total.py", step=1)
    await gate.automatic_brief()
    assert (await gate.review_brief())["requirement_statuses"]["met"] == ["R1"]
    path.write_text("total = 1", encoding="utf-8")
    await record_edit(session, "total.py", step=2)
    model.verdicts = [verdict("R1", "unverified", ["E-002"], check="Return zero instead of one.")]
    result = await gate.review_brief()
    assert result["requirement_statuses"]["unverified"] == ["R1"]
    assert json.loads(model.asked[-1])["changes"] == {"E-002": {"total.py": "total = 1"}}


def test_hidden_script_writes_need_a_matching_observation(tmp_path):
    root = tmp_path.resolve()
    for name in ("changed.py", "unrelated.py", "mentioned.py"):
        (root / name).write_text(name, encoding="utf-8")
    changes = review_changes(
        str(root),
        (
            EvidenceRecord(1, "change", "ok", "bash", opaque_write=True, action_input="update changed.py mentioned.py"),
            EvidenceRecord(
                2,
                "observation",
                "ok",
                "bash",
                action_input="git status --short",
                excerpt=" M changed.py\n M unrelated.py\n",
            ),
        ),
    )
    assert changes == {"E-001": {"changed.py": "changed.py"}}


def test_review_omits_sensitive_and_out_of_scope_files(tmp_path):
    root = tmp_path.resolve() / "repo"
    root.mkdir()
    (root.parent / "outside").write_text("private", encoding="utf-8")
    (root / "link").symlink_to(root.parent / "outside")
    (root / ".env").write_text("secret", encoding="utf-8")
    (root / "data").write_bytes(b"x\x00y")
    row = EvidenceRecord(
        1, "change", "ok", "bash", files=("../outside", "link", ".env", "data"), deleted_files=("old.py",)
    )
    assert review_changes(str(root), (row,)) == {"E-001": {"old.py": "[deleted]"}}


@pytest.mark.parametrize("previous_version", [None, 2, 3, 4])
async def test_existing_session_rechecks_legacy_verdict_once(tmp_path, previous_version):
    root = tmp_path.resolve()
    model = ScriptedModel([delta(coverage={"R1": []})], [verdict("R1", "unverified", [], check="Check the result.")])
    gate, session = await open_gate(root, model)
    await set_requirements(session, "Return zero.")
    (root / "total.py").write_text("total = 0", encoding="utf-8")
    await record_edit(session, "total.py", step=1)
    assert (await gate.review_brief())["requirement_statuses"]["unverified"] == ["R1"]
    if previous_version is None:
        gate.state()[STATE].pop("review_version")
        gate.state()[STATE].pop("last_open")
    else:
        gate.state()[STATE]["review_version"] = previous_version
    gate.save()

    model.verdicts = [verdict("R1", "met", ["E-001"])]
    reopened, _ = await open_gate(root, model)
    assert (await reopened.review_brief())["requirement_statuses"]["met"] == ["R1"]
    assert not (await reopened.review_brief())["open_items"]
    assert len(model.asked) == 2


@pytest.mark.parametrize("refs", [[], ["C-999", "E-999"], None, "invalid", [None, 42]])
async def test_citations_do_not_gate_a_review_or_revive_a_stale_verdict(tmp_path, refs):
    root = tmp_path.resolve()
    answer = verdict("R1", "met", [])
    if refs is None:
        del answer["refs"]
    else:
        answer["refs"] = refs
    model = ScriptedModel([delta(coverage={"R1": []})], [answer])
    gate, session = await open_gate(root, model)
    await set_requirements(session, "Return zero.")
    path = root / "total.py"
    path.write_text("total = 0", encoding="utf-8")
    await record_edit(session, "total.py", step=1)
    result = await gate.review_brief()
    assert result["requirement_statuses"]["met"] == ["R1"]
    assert not result["open_items"] and not result["priority_checks"]
    row = session.current_claims().state.requirement_status["R1"]
    assert row.why == "R1 is met"
    assert not row.claim_ids and not row.evidence_refs

    gate, session = await open_gate(root, model)
    assert (await gate.review_brief())["assessment"]["met"] == 1
    assert len(model.asked) == 1
    path.write_text("total = 1", encoding="utf-8")
    await record_edit(session, "total.py", step=2)
    model.verdicts = [verdict("R1", "partial", ["C-999", "E-002", "E-002"], check="Return zero.")]
    updated = await gate.review_brief()
    assert len(model.asked) == 2
    assert updated["requirement_statuses"]["partial"] == ["R1"]
    assert updated["next_check"] == "R1: Return zero."
    assert session.current_claims().state.requirement_status["R1"].evidence_refs == ("E-002",)


async def test_brief_only_reminds_about_unresolved_items_after_review(tmp_path):
    model = ScriptedModel(
        [delta(coverage={"R1": [], "R2": []})],
        [verdict("R1", "met", []), verdict("R2", "unverified", ["C-999"], check="Inspect the caller.")],
    )
    gate, session = await open_gate(tmp_path.resolve(), model)
    await set_requirements(session, "Return zero.", "Reject invalid inputs.")
    await record_edit(session, "total.py", step=1)
    await gate.update_brief()
    for step in range(2, 15):
        await record_edit(session, "caller.py", step=step)
    result = await gate.review_brief()
    assert result["requirement_statuses"]["unverified"] == ["R2"]
    assert result["next_check"] == "R2: Inspect the caller."
    assert "[R2] has weak evidence" in gate.latest_brief()["body"]
    details = await gate.inspect(["R2"])
    assert "Inspect the caller." in details
    assert "git status" not in details and "rerun" not in details.lower()


async def test_skipped_file_is_reported_by_record_id_without_content(tmp_path):
    model = ScriptedModel([delta(coverage={"R1": []})], [verdict("R1", "met", [])])
    gate, session = await open_gate(tmp_path.resolve(), model)
    await set_requirements(session, "Return zero.")
    (tmp_path / ".env").write_text("PRIVATE_SAMPLE", encoding="utf-8")
    await record_edit(session, ".env", step=1)
    result = await gate.review_brief()
    prompt = json.loads(model.asked[-1])
    assert prompt["changes"] == {} and prompt["incomplete_changes"] == ["E-001"]
    assert "PRIVATE_SAMPLE" not in model.asked[-1] and ".env" not in model.asked[-1]
    assert result["requirement_statuses"]["met"] == ["R1"]


def test_workspace_alias_never_authorizes_descendant_links(tmp_path):
    root = tmp_path.resolve() / "project"
    root.mkdir()
    alias = root.parent / "alias"
    alias.symlink_to(root, target_is_directory=True)
    (root / "a.py").write_text("return_value = 1", encoding="utf-8")
    (root / "b.py").symlink_to(root / "a.py")
    record = EvidenceRecord(1, "change", "ok", "edit_file", files=(str(alias / "a.py"), str(alias / "b.py")))
    assert review_changes(str(alias), (record,)) == {"E-001": {"a.py": "return_value = 1"}}

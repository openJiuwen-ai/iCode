# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Phase 3 RSI profile/skills mutations, gated optimize, and install export."""

from __future__ import annotations

import json
import math
from pathlib import Path

import pytest

from chrys.service.profiles.agents.schema import AgentProfile, SkillConfig, SkillsConfig
from chrys.service.rsi import build_rsi_service_context, case_runner
from chrys.service.rsi.case_runner import ProfileAwareStubRunner, _synthesize_passing_case
from chrys.service.rsi.dataset import RsiCase, ScriptExpect
from chrys.service.rsi.mutations import (
    AppendInstructions,
    RemoveInlineSkill,
    UpsertInlineSkill,
    apply_mutations,
    case_marker,
    parse_mutation,
)
from chrys.service.rsi.script_judge import judge_case
from chrys.service.rsi.snapshot import load_candidate, read_best_pointer

_OPTIMIZE_FIXTURE = Path(__file__).parent / "fixtures" / "optimize_dataset.json"


def test_apply_append_and_inline_skill_mutations() -> None:
    base = AgentProfile(name="RsiCandidate", instructions="base\n")
    mutated = apply_mutations(
        base,
        [
            AppendInstructions(text=case_marker("need-hello")),
            UpsertInlineSkill(
                name="rsi-fix-need-hello",
                description="fix",
                instructions=f"do it\n{case_marker('need-hello')}\n",
            ),
        ],
    )
    assert case_marker("need-hello") in (mutated.instructions or "")
    assert any(skill.name == "rsi-fix-need-hello" for skill in mutated.skills.inline)
    removed = apply_mutations(mutated, [RemoveInlineSkill(name="rsi-fix-need-hello")])
    assert all(skill.name != "rsi-fix-need-hello" for skill in removed.skills.inline)


def test_parse_mutation_rejects_unknown_kind() -> None:
    with pytest.raises(Exception, match="unsupported mutation"):
        parse_mutation({"kind": "rewrite_system_prompt", "text": "x"})


@pytest.mark.asyncio
async def test_optimize_stub_improves_and_install_exports(tmp_path: Path) -> None:
    ctx = build_rsi_service_context(tasks_root=tmp_path / "tasks")
    created = ctx.create_task(
        name="opt-demo",
        max_iterations=2,
        optimization_instruction="add skill markers",
        dataset_path=_OPTIMIZE_FIXTURE,
    )
    task_id = created["task_id"]

    result = await ctx.optimize_task(
        task_id,
        base_profile=AgentProfile(name="RsiCandidate", instructions=""),
        max_epochs=2,
    )
    assert result.baseline_score == 0.0
    assert result.best_score == 1.0
    assert result.perfect is True
    assert result.best_candidate_id != "baseline"
    assert len(result.epochs) >= 1

    pointer = read_best_pointer(ctx.store, task_id)
    snap = load_candidate(ctx.store, task_id, str(pointer["candidate_id"]))
    assert case_marker("need-hello") in (snap.profile.instructions or "")
    assert case_marker("need-ready") in (snap.profile.instructions or "")
    # instruction contained "skill" → stub also upserts an inline skill
    assert any(skill.name.startswith("rsi-fix-") for skill in snap.profile.skills.inline)

    tree = ctx.get_tree(task_id)
    by_description = {node.get("description"): node for node in tree["nodes"]}
    assert by_description["scored baseline"]["type"] == "ADOPTED"
    assert by_description["scored baseline"]["parent_id"] == "ROOT"
    epoch_nodes = [
        node
        for node in tree["nodes"]
        if isinstance(node.get("description"), str) and "append_instructions" in node["description"]
    ]
    assert epoch_nodes
    assert epoch_nodes[0]["type"] == "ADOPTED"
    assert epoch_nodes[0]["parent_id"] == by_description["scored baseline"]["node_id"]
    progress = ctx.get_task(task_id)["progress"]
    assert progress["baseline"] == 0.0
    assert progress["score"] == 1.0

    export_dir = tmp_path / "user_agents"
    summary = ctx.install_best(task_id)
    export_path = Path(summary["export_path"])
    assert export_path.is_file()
    assert "RsiCandidate" in export_path.name
    text = export_path.read_text(encoding="utf-8")
    assert case_marker("need-hello") in text

    # Explicit user-dir write is opt-in only.
    user_summary = ctx.install_best(
        task_id,
        user_agents_dir=export_dir,
        write_user=True,
    )
    user_path = Path(user_summary["export_path"])
    assert user_path.is_file()
    assert user_path.parent == export_dir.resolve()


@pytest.mark.asyncio
async def test_install_refuses_user_without_dir(tmp_path: Path) -> None:
    ctx = build_rsi_service_context(tasks_root=tmp_path / "tasks")
    created = ctx.create_task(name="opt", max_iterations=1, dataset_path=_OPTIMIZE_FIXTURE)
    await ctx.optimize_task(created["task_id"], max_epochs=1)
    with pytest.raises(Exception, match="user_agents_dir"):
        ctx.install_best(created["task_id"], write_user=True)


@pytest.mark.asyncio
async def test_builtin_candidate_exports_full_prompt_and_installs_as_custom_agent(tmp_path: Path) -> None:
    from chrys.service.profiles.agents.loader import load_profile_from_yaml
    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.agents.serializer import save_profile

    registry = AgentProfileRegistry()
    registry.load_builtins()
    base = registry.get_builtin_template("Code")
    base.instructions = "experimental RSI prompt"
    base.compaction.last_words_template = "experimental memory prompt"
    ctx = build_rsi_service_context(tasks_root=tmp_path / "tasks")
    created = ctx.create_task(name="builtin candidate", max_iterations=1, dataset_path=_OPTIMIZE_FIXTURE)
    await ctx.optimize_task(created["task_id"], base_profile=base, max_epochs=1)
    baseline_id = next((tmp_path / "tasks" / created["task_id"] / "run" / "candidates").glob("*-baseline")).name
    destination = tmp_path / "maintainer" / "Code.yaml"
    ctx.install_best(created["task_id"], candidate_id=baseline_id, destination=destination)
    assert load_profile_from_yaml(destination).instructions == base.instructions
    assert load_profile_from_yaml(destination).compaction.last_words_template == base.compaction.last_words_template
    user_dir = tmp_path / "agents"
    save_profile(AgentProfile(name="Code-copy", instructions="existing copy"), target_dir=user_dir)
    installed = ctx.install_best(
        created["task_id"], candidate_id=baseline_id, user_agents_dir=user_dir, write_user=True
    )
    profile = load_profile_from_yaml(Path(installed["export_path"]))
    assert profile.name == "Code-copy-2"
    assert profile.id != base.id
    assert profile.instructions == base.instructions
    assert profile.compaction.last_words_template == base.compaction.last_words_template
    assert load_profile_from_yaml(user_dir / "Code-copy.yaml").instructions == "existing copy"
    assert not (user_dir / "Code.yaml").exists()


def test_mutations_preserve_existing_inline_skills() -> None:
    base = AgentProfile(
        name="RsiCandidate",
        skills=SkillsConfig(
            inline=[SkillConfig(name="keep", description="d", instructions="i")],
        ),
    )
    mutated = apply_mutations(
        base,
        [UpsertInlineSkill(name="added", description="x", instructions="y")],
    )
    names = {skill.name for skill in mutated.skills.inline}
    assert names == {"keep", "added"}


@pytest.mark.asyncio
async def test_optimize_reruns_only_failing_cases(tmp_path: Path) -> None:
    dataset = tmp_path / "suite.json"
    dataset.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "dataset_id": "partial",
                "cases": [
                    {
                        "case_id": "already-ok",
                        "prompt": "Say ready",
                        "evaluation": {"method": "script_based", "expect": {"response_contains": ["ready"]}},
                        "fixture": {"response": "ready"},
                    },
                    {
                        "case_id": "need-hello",
                        "prompt": "Write hello.txt",
                        "evaluation": {
                            "method": "script_based",
                            "expect": {"response_contains": ["hello"], "files_exist": ["hello.txt"]},
                        },
                        "fixture": {"response": "not yet", "files": {}},
                    },
                ],
            }
        ),
        encoding="utf-8",
    )
    calls: list[list[str]] = []

    def factory(profile: AgentProfile):
        bucket: list[str] = []
        calls.append(bucket)
        inner = ProfileAwareStubRunner(profile)

        class _Runner:
            async def run_case(self, case, workdir):
                bucket.append(case.case_id)
                return await inner.run_case(case, workdir)

        return _Runner()

    ctx = build_rsi_service_context(tasks_root=tmp_path / "tasks")
    created = ctx.create_task(name="partial", max_iterations=1, dataset_path=dataset)
    result = await ctx.optimize_task(created["task_id"], max_epochs=1, runner_factory=factory)
    assert result.baseline_score == 0.5
    assert result.best_score == 1.0
    assert result.epochs[0].adopted is True
    assert calls[0] == ["already-ok", "need-hello"]  # baseline full suite
    assert calls[1] == ["need-hello"]  # gate: only still-failing ids
    assert calls[2] == ["already-ok", "need-hello"]  # full-suite confirm before adopt


# ---------------------------------------------------------------------------
# AppendInstructions paragraph-block de-duplication (regression tests)
# ---------------------------------------------------------------------------


def test_append_instructions_does_not_drop_substring_between_different_blocks() -> None:
    """A paragraph whose text appears inside an existing paragraph must still be appended."""
    base = "Build everything first, then run tests."
    profile = AgentProfile(name="P", instructions=base)
    result = apply_mutations(profile, [AppendInstructions(text="run tests.")])
    assert result.instructions == f"{base}\n\nrun tests.\n"


def test_append_instructions_preserves_indentation_when_deduping() -> None:
    """Blocks that differ only in leading indentation must both be kept."""
    base = " send()"
    add = "  send()"
    profile = AgentProfile(name="P", instructions=base)
    result = apply_mutations(profile, [AppendInstructions(text=add)])
    assert result.instructions == f"{base}\n\n{add}\n"


def test_append_instructions_dedupes_with_crlf_and_space_only_blank_lines() -> None:
    """Windows line endings and whitespace-only blank lines are still recognised as paragraph separators."""
    base = "A\r\n  \r\nB"
    profile = AgentProfile(name="P", instructions=base)
    result = apply_mutations(profile, [AppendInstructions(text="B")])
    assert result.instructions.count("B") == 1


def test_append_instructions_is_idempotent_when_blocks_match_exactly() -> None:
    """Applying the same full-blocks instruction twice appends nothing the second time."""
    profile = AgentProfile(name="P")
    first = apply_mutations(profile, [AppendInstructions(text="Block one\n\nBlock two")])
    second = apply_mutations(first, [AppendInstructions(text="Block one\n\nBlock two")])
    assert second.instructions.count("Block one") == 1
    assert second.instructions.count("Block two") == 1
    assert second.instructions == first.instructions


def test_append_instructions_adds_non_contiguous_multi_block_instructions() -> None:
    """A non-contiguous subset of existing blocks must still be appended."""
    profile = AgentProfile(name="P", instructions="P1\n\nP2\n\nP3")
    result = apply_mutations(profile, [AppendInstructions(text="P1\n\nP3")])
    assert result.instructions == "P1\n\nP2\n\nP3\n\nP1\n\nP3\n"


def test_append_instructions_pure_whitespace_is_a_noop() -> None:
    """Appending only whitespace / newlines should not write empty blocks."""
    profile = AgentProfile(name="P")
    result = apply_mutations(profile, [AppendInstructions(text="   \n\n  ")])
    assert result.instructions == ""


def test_append_instructions_dedupes_exact_single_block() -> None:
    """Single full block present exactly once should not be doubled."""
    profile = AgentProfile(name="P", instructions="Middle block.")
    result = apply_mutations(profile, [AppendInstructions(text="Middle block.")])
    assert result.instructions.count("Middle block.") == 1


def test_append_instructions_ignores_trailing_whitespace_when_deduping() -> None:
    """Trailing spaces are stripped on save, so replaying the instruction must not duplicate it."""
    profile = AgentProfile(name="P")
    first = apply_mutations(profile, [AppendInstructions(text="Run tests.  ")])
    second = apply_mutations(first, [AppendInstructions(text="Run tests.")])
    assert second.instructions.count("Run tests.") == 1
    assert second.instructions == first.instructions


@pytest.mark.asyncio
async def test_optimize_stub_synthesizes_regex_response(tmp_path: Path) -> None:
    dataset = tmp_path / "suite.json"
    dataset.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "dataset_id": "regex-stub",
                "cases": [
                    {
                        "case_id": "regex-only",
                        "prompt": "Announce the deployment",
                        "evaluation": {
                            "method": "script_based",
                            "expect": {"response_regex": ["deployed successfully"]},
                        },
                    },
                    {
                        "case_id": "mixed-checks",
                        "prompt": "Confirm the rollout",
                        "evaluation": {
                            "method": "script_based",
                            "expect": {
                                "response_contains": ["rollout complete"],
                                "response_regex": ["zero downtime"],
                            },
                        },
                    },
                ],
            }
        ),
        encoding="utf-8",
    )
    ctx = build_rsi_service_context(tasks_root=tmp_path / "tasks")
    created = ctx.create_task(name="regex-opt", max_iterations=1, dataset_path=dataset)
    result = await ctx.optimize_task(created["task_id"], max_epochs=1)
    assert result.baseline_score == 0.0
    assert result.best_score == 1.0
    assert result.perfect is True


@pytest.mark.parametrize(
    ("expect", "expected_response"),
    [
        # Anchored pattern already matched by the contains text: keep it verbatim.
        (ScriptExpect(response_contains=("done",), response_regex=("^done$",)), "done"),
        # Alternation would inject a forbidden word; the contains text already matches.
        (
            ScriptExpect(
                response_contains=("done",),
                response_not_contains=("error",),
                response_regex=("done|error",),
            ),
            "done",
        ),
        # Regex-only case leans on the "ok" fallback, which already matches.
        (ScriptExpect(response_regex=("[a-z]{2}",)), "ok"),
        # A forbidden fallback word must not be prefixed to a regex-only response.
        (ScriptExpect(response_regex=("ready",), response_not_contains=("ok",)), "ready"),
        # Both checks were satisfied by the same text before: still exactly "ok".
        (ScriptExpect(response_contains=("ok",), response_regex=("ok",)), "ok"),
        # A pattern absent from the fallback text is still appended literally.
        (ScriptExpect(response_regex=("deployed successfully",)), "ok deployed successfully"),
        (
            ScriptExpect(response_contains=("rollout complete",), response_regex=("zero downtime",)),
            "rollout complete zero downtime",
        ),
        # A lookahead before a digit literal only passes once the digit comes first.
        (
            ScriptExpect(response_contains=("status",), response_regex=("ok(?!.*\\d)", "1")),
            "status 1 ok(?!.*\\d)",
        ),
        # A satisfied alternation is not spliced back in, so no forbidden word.
        (
            ScriptExpect(
                response_contains=("done",),
                response_not_contains=("error",),
                response_regex=("done|error", "ok(?!.*\\d)", "1"),
            ),
            "done 1 ok(?!.*\\d)",
        ),
        # More than six segments: contains keep their order, only regexes reverse.
        (
            ScriptExpect(
                response_contains=("status", "details", "result", "format", "2026"),
                response_regex=("ok(?!.*\\d)", "1"),
            ),
            "status details result format 2026 1 ok(?!.*\\d)",
        ),
        # Duplicate contains are preserved so the preferred text keeps matching.
        (
            ScriptExpect(response_contains=("done", "done"), response_regex=("^done done$",)),
            "done done",
        ),
    ],
)
def test_synthesize_passing_case_keeps_existing_response(
    tmp_path: Path, expect: ScriptExpect, expected_response: str
) -> None:
    case = RsiCase(case_id="c1", prompt="p", expect=expect)
    result = _synthesize_passing_case(case, tmp_path)
    assert result.error is None
    assert result.response_text == expected_response
    judged = judge_case(case, response_text=result.response_text, workdir=tmp_path, dataset_dir=tmp_path)
    assert judged.passed, judged.findings


def test_synthesize_passing_case_keeps_regexes_valid(tmp_path: Path) -> None:
    # Appending the second literal used to invalidate the first lookahead.
    expect = ScriptExpect(response_regex=("ok(?!.*\\d)", "1"))
    case = RsiCase(case_id="c1", prompt="p", expect=expect)
    result = _synthesize_passing_case(case, tmp_path)
    assert result.error is None
    judged = judge_case(case, response_text=result.response_text, workdir=tmp_path, dataset_dir=tmp_path)
    assert judged.passed, judged.findings


@pytest.mark.parametrize(
    ("expect", "expected_response"),
    [
        # A ^-anchored regex only passes when its literal precedes the contains
        # text; the fixed-base construction could not express that ordering.
        (
            ScriptExpect(response_contains=("bar",), response_regex=("foo", "^foo")),
            "foo bar",
        ),
        # Beyond the permutation cap, reversing the contains text dodges a
        # forbidden "a b" that the declaration order otherwise always emits.
        (
            ScriptExpect(
                response_contains=("a", "b", "c", "d", "e", "f", "g"),
                response_not_contains=("a b",),
                response_regex=("g",),
            ),
            "g f e d c b a",
        ),
        # Beyond the permutation cap, an anchored regex still needs to precede
        # the contains text; the long branch emits one regex-first composition.
        (
            ScriptExpect(
                response_contains=("bar", "status", "details", "result", "format"),
                response_regex=("foo", "^foo"),
            ),
            "foo bar status details result format",
        ),
        # The mirrored declaration also passes: the reversed regex-first
        # candidate puts the unanchored literal before its anchored counterpart,
        # which would otherwise swallow ``foo`` as a substring of ``^foo``.
        (
            ScriptExpect(
                response_contains=("bar", "status", "details", "result", "format"),
                response_regex=("^foo", "foo"),
            ),
            "foo bar status details result format",
        ),
    ],
)
def test_synthesize_passing_case_reorders_segments(
    tmp_path: Path, expect: ScriptExpect, expected_response: str
) -> None:
    case = RsiCase(case_id="c1", prompt="p", expect=expect)
    result = _synthesize_passing_case(case, tmp_path)
    assert result.error is None
    assert result.response_text == expected_response
    judged = judge_case(case, response_text=result.response_text, workdir=tmp_path, dataset_dir=tmp_path)
    assert judged.passed, judged.findings


def test_candidate_orderings_skips_duplicate_pass_for_pure_regex() -> None:
    """Pure-regex cases skip the redundant order-respecting pass."""
    patterns = ["^ready$", "r", "e", "a", "d", "y"]
    candidates = list(case_runner._candidate_orderings([], patterns))
    # One empty-string candidate plus 6! permutations x 2 fallbacks; the
    # order-respecting pass is skipped because it would duplicate those.
    assert len(candidates) == 1 + 2 * math.factorial(len(patterns))


def test_synthesize_response_skips_orderings_when_preferred_passes(monkeypatch: pytest.MonkeyPatch) -> None:
    """A passing preferred response returns before any alternate ordering is built."""

    def _fail(*args: object, **kwargs: object) -> None:
        raise AssertionError("alternate orderings must not be built")

    monkeypatch.setattr(case_runner, "_candidate_orderings", _fail)
    expect = ScriptExpect(response_contains=("done",), response_regex=("^done$",))
    assert case_runner._synthesize_response(expect) == "done"


@pytest.mark.asyncio
async def test_optimize_stub_avoids_forbidden_fallback_word(tmp_path: Path) -> None:
    dataset = tmp_path / "suite.json"
    dataset.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "dataset_id": "forbidden-fallback",
                "cases": [
                    {
                        "case_id": "ready-only",
                        "prompt": "Report readiness",
                        "evaluation": {
                            "method": "script_based",
                            "expect": {
                                "response_regex": ["ready"],
                                "response_not_contains": ["ok"],
                            },
                        },
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    ctx = build_rsi_service_context(tasks_root=tmp_path / "tasks")
    created = ctx.create_task(name="forbidden-fallback", max_iterations=1, dataset_path=dataset)
    result = await ctx.optimize_task(created["task_id"], max_epochs=1)
    assert result.baseline_score == 0.0
    assert result.best_score == 1.0
    assert result.perfect is True


@pytest.mark.asyncio
async def test_optimize_stub_regex_order_independent(tmp_path: Path) -> None:
    dataset = tmp_path / "suite.json"
    dataset.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "dataset_id": "regex-order",
                "cases": [
                    {
                        "case_id": "order-sensitive",
                        "prompt": "Emit a status token",
                        "evaluation": {
                            "method": "script_based",
                            "expect": {
                                "response_contains": ["status"],
                                "response_regex": ["ok(?!.*\\d)", "1"],
                            },
                        },
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    ctx = build_rsi_service_context(tasks_root=tmp_path / "tasks")
    created = ctx.create_task(name="regex-order", max_iterations=1, dataset_path=dataset)
    result = await ctx.optimize_task(created["task_id"], max_epochs=1)
    assert result.baseline_score == 0.0
    assert result.best_score == 1.0
    assert result.perfect is True

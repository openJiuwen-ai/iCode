# Copyright (c) 2026 Chrys. All rights reserved.

"""Mechanical rendering of the active Goal & Claims Brief."""

from __future__ import annotations

import json
import re
from dataclasses import replace
from typing import Final

from ..claims.models import (
    ClaimGrounding,
    ClaimRecord,
    ClaimSnapshot,
    RequirementCoverage,
    parse_claim_id,
    parse_evidence_id,
    statement_excerpt,
)
from ..evidence.actions import is_test_attempt
from ..evidence.models import EvidenceRecord, evidence_id
from ..task_contract.extraction import requirement_entries
from ..task_contract.models import GoalState
from .failures import failed_check_reviews
from .policy import weak_requirements

_GROUNDING_ORDER: Final[dict[ClaimGrounding, int]] = {
    "repo_test": 0,
    "new_test": 1,
    "repo": 2,
    "agent_only": 3,
    "self_check": 4,
    "issue": 5,
}
# Shared by the Brief and Brief UI; explain provenance, never completion.
_SOURCE_MEANINGS = {
    "agent-only": (
        "agent-originated statements or work without stronger grounding recorded; "
        "this can include tool results and self-checks"
    ),
    "code-read": "repository content was read, not behavior-tested",
    "issue": "task or issue document",
    "self-check": "execution check recorded, not necessarily passed",
    "session-test": "test added in this session",
    "repo-test": "repository-original test",
    "repo-tested": "repository-original test",
    "no-evidence": "no usable related evidence",
    "claimed": "agent statement only",
}


def claim_legend(labels) -> str:
    labels = tuple(dict.fromkeys(labels))
    meanings = "\n".join(f"  - {label} = {_SOURCE_MEANINGS[label]}" for label in labels if label in _SOURCE_MEANINGS)
    return "Key: grounding describes a Claim's recorded basis, not certainty." + (
        " Options shown here:\n" + meanings if meanings else ""
    )


def _claims_intro(snapshot: ClaimSnapshot, shown: int, labels=(), *, compact=False) -> str:
    active = sum(item.id in snapshot.state.active_ids for item in snapshot.claims)
    heading = f"Claims ({len(snapshot.claims)} total, {active} active, {shown} shown):\n"
    return (
        heading + 'Use inspect_brief(["claims"]) for all recorded Claims, including inactive history.\n'
        "Claims index recorded observations and assessments.\n"
        + claim_legend(labels)
        + '\nParenthesized E-IDs link evidence. Use inspect_brief(["C-001"]) for a full Claim '
        'or inspect_brief(["E-001"]) for evidence details.'
    )


ASSESSED_NOTE = (
    'Markers reflect the model\'s assessment of each requirement. inspect_brief(["R1"]) shows the rule-based level.'
)


# With statuses updated on review only, the Brief shows no status: a marker here would be the last review's verdict
# beside Claims that are maintained live, and the two disagree as soon as a linked Claim changes.
STATUS_ON_REVIEW_NOTE = (
    "Statuses are not shown here. Call review_brief() for assessments. "
    'C-IDs link claims, not proof of completion. Use inspect_brief(["R1"]) for details. '
    "Reuse current passing evidence. Repeat checks only for changes or gaps."
)


def _review_note(snapshot: ClaimSnapshot) -> str:
    if snapshot.state.assessment_errors or snapshot.state.reruns:
        return "Pending review. Previous assessments are historical. Call review_brief() to reassess."
    return STATUS_ON_REVIEW_NOTE


def review_label(snapshot: ClaimSnapshot, identity: str) -> str:
    """Describe a saved verdict without applying any pending change to it."""
    state = snapshot.state
    status = state.requirement_status.get(identity)
    if error := state.assessment_errors.get(identity):
        previous = f"Last review: {status.status}" if status else "Not yet reviewed"
        return f"{previous} (pending review, assessment failed: {error})"
    if status is None:
        return "Not yet reviewed"
    if status.expired:
        return f"Previous assessment: {status.status} (expired)"
    # False is a recorded addition, distinct from no pending change.
    lost = state.pending_review.get(identity)
    change = "no evidence change recorded"
    if lost is not None:
        change = "evidence changed, support lost" if lost else "evidence added"
    return f"Last review: {status.status} ({change})"


def requirement_legend(levels=(), *, compact=False, review_only=False) -> str:
    if review_only:
        return (
            "Claim links can change between reviews. Only review_brief() updates the assessment. "
            "Review again after evidence changes."
        )
    return (
        "Legend (also used below): ! = unverified or awaiting review. "
        "? = partial. "
        "Parenthesized C-IDs link related claims, not necessarily proof of completion. "
        'Use inspect_brief(["R1"]) to inspect a requirement and its linked claims.\n'
        "Unmarked = assessed as met by the model."
    )


_RUNTIME_GOAL_RE: Final[re.Pattern[str]] = re.compile(
    r"(?:\bCurrently at\b[^.;\n]*[.;]?|\bStep\s+\d+\b[^.;\n]*[.;]?)",
    re.IGNORECASE,
)
_IDENTIFIER_RE: Final[re.Pattern[str]] = re.compile(r"`([^`\n]{1,60})`")
_MAX_KEPT_IDENTIFIER_CHARS: Final[int] = 160
_REQUIREMENT_LABEL_CHARS: Final[int] = 80
_CLAIM_TEXT_CHARS: Final[int] = 160
_REQUIREMENT_CONFLICTS_SHOWN: Final[int] = 3


#: The detail entry the Brief names by default. A host whose tools are reached
#: differently passes its own; the Brief must never tell a model to call
#: something that host cannot execute.
CANONICAL_DETAIL_ENTRY: Final = "inspect_brief"


def render_active_brief(
    snapshot: ClaimSnapshot,
    goal: GoalState,
    evidence: tuple[EvidenceRecord, ...],
    *,
    current_step: int | None = None,
    phase: str = "",
    repo_path: str = "",
    max_already_read: int | None = None,
    brief_budget_chars: int | None = None,
    requirement_excerpt_chars: int = _REQUIREMENT_LABEL_CHARS,
    claim_excerpt_chars: int = _CLAIM_TEXT_CHARS,
    detail_entry: str = CANONICAL_DETAIL_ENTRY,
    detail_renderer=None,
    review_only: bool | None = None,
) -> str:
    """Render active context; max_already_read is accepted for legacy callers but no longer displayed."""
    brief, _actions = render_active_brief_with_actions(
        snapshot,
        goal,
        evidence,
        current_step=current_step,
        phase=phase,
        repo_path=repo_path,
        brief_budget_chars=brief_budget_chars,
        requirement_excerpt_chars=requirement_excerpt_chars,
        claim_excerpt_chars=claim_excerpt_chars,
        detail_entry=detail_entry,
        detail_renderer=detail_renderer,
        review_only=review_only,
    )
    return brief


def render_active_brief_with_actions(
    snapshot: ClaimSnapshot,
    goal: GoalState,
    evidence: tuple[EvidenceRecord, ...],
    *,
    current_step: int | None = None,
    phase: str = "",
    repo_path: str = "",
    max_already_read: int | None = None,
    brief_budget_chars: int | None = None,
    requirement_excerpt_chars: int = _REQUIREMENT_LABEL_CHARS,
    claim_excerpt_chars: int = _CLAIM_TEXT_CHARS,
    detail_entry: str = CANONICAL_DETAIL_ENTRY,
    detail_renderer=None,
    review_only: bool | None = None,
) -> tuple[str, tuple[str, ...]]:
    """Render the Brief and report every deterministic budget action applied.

    ``review_only`` is the store's mode. A caller without a store leaves it out, and the mode is
    then read from the coverage rows, which carry it once maintenance has committed.
    """
    if review_only and not _status_on_review(snapshot):
        snapshot = _with_status_on_review(snapshot, goal)
    elif review_only is False and _status_on_review(snapshot):
        # A read-only preview may precede restoration of a session saved in the other mode.
        coverage = {key: replace(row, review_only=False) for key, row in snapshot.state.requirement_coverage.items()}
        snapshot = replace(snapshot, state=replace(snapshot.state, requirement_coverage=coverage))
    open_loops = open_loop_reminder(
        snapshot,
        requirement_entries(goal),
        evidence=evidence,
        current_step=current_step if current_step is not None else (evidence[-1].sequence if evidence else None),
    )
    if brief_budget_chars is None:
        brief, actions = _render_canonical_brief(
            snapshot,
            goal,
            evidence,
            current_step=current_step,
            phase=phase,
            repo_path=repo_path,
            brief_budget_chars=None,
            requirement_excerpt_chars=requirement_excerpt_chars,
            claim_excerpt_chars=claim_excerpt_chars,
        )
        reference = _reference_contract(snapshot, goal, budget=None)
        brief = "\n\n".join(section for section in (reference, brief, open_loops) if section)
        rendered = detail_renderer(brief) if detail_renderer else brief.replace(CANONICAL_DETAIL_ENTRY, detail_entry)
        return rendered, actions
    budget = max(1, brief_budget_chars)
    omitted_open_loops = bool(open_loops and len(open_loops) + 100 > budget)
    if omitted_open_loops:
        open_loops = ""
    canonical_budget = budget - (len(open_loops) + 2 if open_loops else 0)
    while True:
        reference = (
            _reference_contract(snapshot, goal, budget=canonical_budget * 2 // 5) if canonical_budget >= 1400 else ""
        )
        brief, actions = _render_canonical_brief(
            snapshot,
            goal,
            evidence,
            current_step=current_step,
            phase=phase,
            repo_path=repo_path,
            brief_budget_chars=canonical_budget - len(reference) - (2 if reference else 0),
            requirement_excerpt_chars=requirement_excerpt_chars,
            claim_excerpt_chars=claim_excerpt_chars,
        )
        if reference:
            brief = reference + "\n\n" + brief
        if open_loops:
            brief += "\n\n" + open_loops
        rendered = detail_renderer(brief) if detail_renderer else brief.replace(CANONICAL_DETAIL_ENTRY, detail_entry)
        if len(rendered) <= budget:
            return rendered, (
                *actions,
                *(("open_loops_omitted_for_budget",) if omitted_open_loops else ()),
            )
        # Re-render whole entries instead of cutting a Claim or host command.
        # The one-character omission marker contains no entry and always fits.
        if canonical_budget == 1 and open_loops:
            open_loops = ""
            omitted_open_loops = True
            canonical_budget = budget
        else:
            canonical_budget = max(1, canonical_budget - (len(rendered) - budget))


def _reference_contract(snapshot: ClaimSnapshot, goal: GoalState, *, budget: int | None) -> str:
    """Prioritize derived clarifications, without promoting them to verified facts."""
    conclusions = [c for tag in ("criteria", "constraint") for c in goal.conclusions if c.tag == tag]
    entries = [
        entry
        for entry, conclusion in zip(requirement_entries(goal), conclusions, strict=True)
        if conclusion.reference_derived
    ]
    if not entries:
        return ""
    offset = snapshot.state.revision % len(entries)
    entries = entries[offset:] + entries[:offset]
    lines = ["Priority contract clarifications — check against issue/source; not verification:"]
    for identity, content in entries:
        line = f"- {identity}: {content}"
        if budget is not None and len("\n".join([*lines, line])) > budget:
            continue  # Keep full clauses; the canonical index still exposes every ID.
        lines.append(line)
        if budget is not None and len(lines) == 4:
            break
    return "\n".join(lines) if len(lines) > 1 else ""


def _render_canonical_brief(
    snapshot: ClaimSnapshot,
    goal: GoalState,
    evidence: tuple[EvidenceRecord, ...],
    *,
    current_step: int | None,
    phase: str,
    repo_path: str,
    brief_budget_chars: int | None,
    requirement_excerpt_chars: int = _REQUIREMENT_LABEL_CHARS,
    claim_excerpt_chars: int = _CLAIM_TEXT_CHARS,
) -> tuple[str, tuple[str, ...]]:
    unbounded = brief_budget_chars is None
    latest_evidence_step = evidence[-1].sequence if evidence else 0
    effective_current_step = max(
        snapshot.state.processed_step,
        current_step if current_step is not None else latest_evidence_step,
    )
    active = {item.id: item for item in snapshot.claims if item.id in snapshot.state.active_ids}
    shown = [
        active[item]
        for item in snapshot.state.active_ids
        if item in active
        and active[item].kind != "activity"
        and not active[item].needs_refresh
        and not active[item].superseded_by
    ]
    # A grep miss or shell/poll timeout is not by itself an unresolved behavior failure.
    # Failure history is independently indexed; select recent findings relevant to the current contract.
    failed_refs = {
        evidence_id(item.sequence)
        for item in evidence
        if item.outcome == "error" and (item.kind == "test" or is_test_attempt(item.target))
    }
    failed_claim_ids = frozenset(
        ref for review in failed_check_reviews(snapshot, evidence) for ref in review["claim_ids"]
    )
    related = {
        ref
        for identity, _ in requirement_entries(goal)
        for ref in snapshot.state.requirement_coverage.get(identity, RequirementCoverage()).claim_ids
    }
    shown.sort(
        key=lambda item: (
            item.id not in related,
            *_claim_sort_key(item, failed_refs, failed_claim_ids),
        )
    )
    actions: list[str] = []
    all_tensions = tension_lines(active, snapshot.conflict_notes, requirements=requirement_entries(goal))
    tension_count = len(all_tensions)
    # Keep a small window of concrete observations/risks while shortening prose.
    # Otherwise a long contract can consume the entire Brief and hide every fact.
    claim_limit = min(10, len(shown))
    priority_claims = [item for item in shown[:10] if _priority_claim(item)]
    claim_floor = min(3, len(priority_claims))
    requirement_chars = None
    claim_chars = None

    def _render(claims: int) -> str:
        return _render_brief(
            snapshot,
            goal,
            evidence,
            active=active,
            shown=shown,
            claim_limit=claims,
            current_step=effective_current_step,
            phase=phase,
            repo_path=repo_path,
            requirement_chars=requirement_chars,
            claim_chars=claim_chars,
        )

    brief = _render(claim_limit)
    if unbounded:
        return brief, (f"tensions_rendered_{tension_count}", "tensions_suppressed_0")
    budget = max(1, brief_budget_chars)
    if len(brief) > budget:
        requirement_chars = requirement_excerpt_chars
        claim_chars = claim_excerpt_chars
        actions.append("item_excerpts_applied")
        brief = _render(claim_limit)
    while len(brief) > budget and claim_limit > claim_floor:
        claim_limit -= 1
        brief = _render(claim_limit)
    while len(brief) > budget and requirement_chars is not None and requirement_chars > 64:
        requirement_chars = max(64, requirement_chars - 16)
        actions.append(f"requirement_chars_{requirement_chars}")
        brief = _render(claim_limit)
    if len(brief) > budget:
        actions.append("brief_compacted")
        priority_lines: list[str] = []
        priority_labels: list[str] = []
        priority_budget = budget // 2 if budget >= 700 else 0
        for item in priority_claims:
            candidate = [
                *priority_lines,
                _claim_line(item, statement_chars=claim_excerpt_chars),
            ]
            labels = [*priority_labels, claim_source_label(item)]
            if (
                len("\n".join(candidate)) + len(_claims_intro(snapshot, len(candidate), labels, compact=True)) + 4
                > priority_budget
            ):
                continue  # Omit this whole row, not every later row that would fit.
            priority_lines = candidate
            priority_labels = labels
        claim_limit = len(priority_lines)
        priority_block = (
            "\n"
            + _claims_intro(snapshot, claim_limit, priority_labels, compact=True)
            + "\n"
            + "\n".join(priority_lines)
            if priority_lines
            else ""
        )
        if not priority_block and active and budget >= 300:
            priority_block = (
                "\nClaims ("
                + str(len(snapshot.claims))
                + ' total, 0 shown; details omitted): inspect_brief(["claims"]).'
            )
        brief = (
            _minimal_brief(
                snapshot,
                goal,
                active=active,
                current_step=effective_current_step,
                budget=budget - len(priority_block),
                requirement_chars=min(48, requirement_chars),
            )
            + priority_block
        )
    # Report the final trimmed count, including zero, rather than intermediate limits.
    if claim_limit < len(shown):
        actions.append(f"claims_{claim_limit}")
    delivered_tensions = _delivered_tension_count(brief, all_tensions)
    actions.extend(
        (
            f"tensions_rendered_{delivered_tensions}",
            f"tensions_suppressed_{max(0, tension_count - delivered_tensions)}",
        )
    )
    return brief, tuple(dict.fromkeys(actions))


def _render_brief(
    snapshot: ClaimSnapshot,
    goal: GoalState,
    evidence: tuple[EvidenceRecord, ...],
    *,
    active: dict[str, ClaimRecord],
    shown: list[ClaimRecord],
    claim_limit: int,
    current_step: int | None,
    phase: str,
    repo_path: str,
    requirement_chars: int | None,
    claim_chars: int | None,
) -> str:
    visible_claims = shown[:claim_limit]
    requirements = requirement_entries(goal)
    description = (
        goal.description if requirement_chars is None else _RUNTIME_GOAL_RE.sub("", goal.description).strip(" ;-:")
    ) or "(not set)"
    lines: list[str] = []
    if snapshot.state.maintenance_degraded_after_step is not None:
        lines.append(
            f"[maintenance degraded: last maintained through step {snapshot.state.processed_step}; "
            "later evidence is pending. Earlier claims are not current guarantees; unverified decisions remain assumptions.]"
        )
    lines.append(f"Goal: {description}")
    lines.extend(_contract_warning(goal))
    lines.extend(_symptom_context(goal, compact=False, complete=requirement_chars is None))
    top_conflicts = requirement_conflicts(
        active,
        snapshot.conflict_notes,
        requirements=requirements,
        limit=None if requirement_chars is None else _REQUIREMENT_CONFLICTS_SHOWN,
    )
    if top_conflicts:
        lines.extend(("", *_requirement_conflict_block(top_conflicts)))
    behavior_requirements = tuple(item for item in requirements if item[0].startswith("R"))
    constraints = tuple(item for item in requirements if item[0].startswith("K"))
    _append_requirement_section(
        lines,
        snapshot,
        title="Requirements:",
        items=behavior_requirements,
        content_chars=requirement_chars,
    )
    _append_requirement_section(
        lines,
        snapshot,
        title="Constraints:",
        items=constraints,
        content_chars=requirement_chars,
        show_legend=not behavior_requirements,
    )
    lines.extend(
        (
            "",
            _claims_intro(
                snapshot,
                len(visible_claims),
                (claim_source_label(item) for item in visible_claims),
            ),
        )
    )
    if visible_claims:
        lines.extend(_claim_line(item, statement_chars=claim_chars) for item in visible_claims)
    elif active:
        lines.append('- Active claims omitted from this view; inspect_brief(["claims"]) returns all recorded Claims.')
    else:
        lines.append("- No maintained claims yet.")

    conflict_lines = [
        item
        for item in tension_lines(active, snapshot.conflict_notes, requirements=requirement_entries(goal))
        if item not in top_conflicts
    ]
    if conflict_lines:
        lines.extend(
            (
                "",
                "Tensions (judge before acting):",
                *conflict_lines,
            )
        )

    lines.append(evidence_freshness(snapshot, evidence, current_step=current_step))
    return "\n".join(lines).strip()


def evidence_freshness(snapshot: ClaimSnapshot, evidence: tuple[EvidenceRecord, ...], *, current_step=None) -> str:
    """Compact model reminder position, not file validity or sidebar status."""
    latest_sequence = evidence[-1].sequence if evidence else 0
    start_sequence = snapshot.state.processed_evidence_seq + 1
    recorded = "none"
    if latest_sequence:
        recorded = (
            evidence_id(latest_sequence)
            if start_sequence > latest_sequence
            else f"{evidence_id(start_sequence)}..{evidence_id(latest_sequence)}"
        )
    step = current_step if current_step is not None else latest_sequence
    since = max(0, step - snapshot.state.last_brief_step)
    return f"Evidence recorded: {recorded}; Steps since last reminder: {since}."


def _with_status_on_review(snapshot: ClaimSnapshot, goal: GoalState) -> ClaimSnapshot:
    """Mark every requirement's row: before the first commit there are no rows to carry the mode."""
    coverage = dict(snapshot.state.requirement_coverage)
    for identity, _ in requirement_entries(goal):
        coverage[identity] = replace(coverage.get(identity, RequirementCoverage()), review_only=True)
    return replace(snapshot, state=replace(snapshot.state, requirement_coverage=coverage))


def _status_on_review(snapshot: ClaimSnapshot) -> bool:
    return any(row.review_only for row in snapshot.state.requirement_coverage.values())


def _coverage_marker(coverage: RequirementCoverage) -> str:
    """Only the model can mark an item met. Evidence strength is separate."""
    return {"met": "", "partial": "? "}.get(coverage.assessed, "! ")


def _append_requirement_section(
    lines: list[str],
    snapshot: ClaimSnapshot,
    *,
    title: str,
    items: tuple[tuple[str, str], ...],
    content_chars: int | None,
    show_legend: bool = True,
) -> None:
    if not items:
        return
    lines.extend(("", title))
    status_on_review = _status_on_review(snapshot)
    if show_legend:
        lines.append(_review_note(snapshot) if status_on_review else requirement_legend())
        if not status_on_review and any(
            snapshot.state.requirement_coverage.get(requirement_id, RequirementCoverage()).assessed
            for requirement_id, _ in items
        ):
            lines.append(ASSESSED_NOTE)
    for requirement_id, content in items:
        coverage = snapshot.state.requirement_coverage.get(requirement_id, RequirementCoverage())
        identifiers = f" ({', '.join(coverage.claim_ids)})" if coverage.claim_ids else ""
        marker = "" if status_on_review else _coverage_marker(coverage)
        if error := snapshot.state.assessment_errors.get(requirement_id):
            identifiers += f" [pending review: {error}]"
            marker = "" if status_on_review else "! "
        lines.append(f"  {marker}{requirement_id}: {_requirement_digest(content, content_chars)}{identifiers}")


def _scope_to_inspect(snapshot, requirements, evidence) -> str:
    """Show one actual comparison before review; absence from one check is not a defect."""
    if not evidence or not snapshot.state.requirement_checks:
        return ""
    requirements = dict(requirements)
    claims = {
        c.id: c
        for c in snapshot.claims
        if c.id in snapshot.state.active_ids and not c.needs_refresh and not c.superseded_by
    }
    records = {evidence_id(e.sequence): e for e in evidence}
    checks = [
        c
        for c in snapshot.state.requirement_checks
        if c.requirement_id.startswith("R")
        and snapshot.state.requirement_coverage.get(c.requirement_id, RequirementCoverage()).assessed != "met"
        and c.requirement_text == requirements.get(c.requirement_id)
        and c.claim_id in claims
        and claims[c.claim_id].statement == c.claim_statement
    ]
    answered = {}
    for check in checks:
        for question, ref, _, _ in check.question_resolutions:
            if ref in records and ref in claims[check.claim_id].evidence_refs:
                key = check.requirement_id, question
                answered[key] = max(answered.get(key, 0), records[ref].sequence)
    for check in sorted(checks, key=lambda c: c.checked_sequence, reverse=True):
        claim = claims[check.claim_id]
        refs = [
            ref
            for ref in claim.evidence_refs
            if ref in records
            and (
                records[ref].kind == "test"
                or records[ref].action_class in {"test", "new_test", "self_script", "reproduce"}
            )
        ]
        if claim.kind != "observation" or not refs:
            continue
        for clause, question in check.questions:
            if answered.get((check.requirement_id, question), 0) > dict(check.question_sequences).get(
                question, check.checked_sequence
            ):
                continue
            # Require a quoted scope from this comparison. Merely linking two IDs
            # (e.g. source-depth enforcement and bare-name resolution) is insufficient.
            quote = next((q for req, q, rel in check.items if req == clause and q and rel == "reading_differs"), "")
            if not quote:
                quote = next((q for _, q, rel in check.items if rel == "same" and q), "")
            if not quote:
                continue
            ref = max(refs, key=lambda r: records[r].sequence)
            lookup = json.dumps([check.requirement_id, claim.id, ref])
            return (
                "OPEN LOOPS — weak support:\n"
                f"Recorded check ({claim.id}): {statement_excerpt(' '.join(quote.split()), 240)}\n"
                f"Still unverified ({check.requirement_id}): {' '.join(question.split())}\n"
                f"Before running another check, inspect_brief({lookup}). "
                "Compare the recorded input and result; test only the condition still missing."
            )
    return ""


def open_loop_reminder(snapshot, requirements, *, current_step=None, evidence=()) -> str:
    """A short index into overdue weak support; original rows remain inspectable."""
    scoped = _scope_to_inspect(snapshot, requirements, evidence)
    if scoped:
        return scoped
    active = {item.id: item for item in snapshot.claims if item.id in snapshot.state.active_ids}
    refs: list[str] = []
    for _, identity, _, _ in weak_requirements(snapshot, requirements, current_step=current_step, minimum_age=11):
        if not identity.startswith("R"):
            continue
        refs.append(identity)
        coverage = snapshot.state.requirement_coverage.get(identity, RequirementCoverage())
        related = [
            active[ref]
            for ref in coverage.claim_ids
            if ref in active and active[ref].kind != "activity" and not active[ref].superseded_by
        ]
        related.sort(
            key=lambda item: (item.created_step, parse_claim_id(item.id) or 0),
            reverse=True,
        )
        if related and related[0].id not in refs:
            refs.append(related[0].id)
        if len(refs) >= 5:
            break
    if not refs:
        return ""
    lines = ["OPEN LOOPS — weak support:", "Suggest to deep look:"]
    for kind in ("R", "C"):
        group = [ref for ref in refs[:5] if ref.startswith(kind)]
        if not group:
            continue
        if kind == "C":
            # Only requirement items have a weak-since timer. Do not invent a Claim duration.
            reason = "Related claims for the weak-support items above."
        else:
            verb = "has" if len(group) == 1 else "have"
            reason = f"{verb} weak evidence for more than 10 steps."
        lines.append(f"- [{', '.join(group)}] {reason}")
    # The first Claim, when present immediately after R, was selected from that R's links.
    first = refs[:2] if len(refs) > 1 and refs[1].startswith("C-") else refs[:1]
    lines.append(
        f"If this affects your next check, inspect the recorded scope first: inspect_brief({json.dumps(first)})."
    )
    return "\n".join(lines)


def append_before_open_loops(body: str, section: str) -> str:
    """Keep the generated ID-only footer below delivery-only failure details."""
    prefix, separator, footer = body.rpartition("\n\nOPEN LOOPS — weak support:\n")
    if separator and re.fullmatch(
        r"Recorded check \(C-\d{3,}\): [^\n]+\nStill unverified \(R\d+\): [^\n]+\n"
        r'Before running another check, inspect_brief\(\["R\d+", "C-\d{3,}", "E-\d{3,}"\]\)\. '
        r"Compare the recorded input and result; test only the condition still missing\.",
        footer,
    ):
        return prefix + section + separator + footer
    if separator and re.fullmatch(
        r"Suggest to deep look:\n"
        r"(?:- \[(?:[RK]\d+|C-\d{3,})(?:, (?:[RK]\d+|C-\d{3,})){0,4}\] [^\n]+\n){1,3}"
        r"(?:You can consider to enhance their evidence\.|If this affects your next check, inspect the recorded scope first: "
        r'inspect_brief\(\["R\d+"(?:, "C-\d{3,}")?\]\)\.)',
        footer,
    ):
        return prefix + section + separator + footer
    return body + section


def attention_lines(snapshot, requirements, *, current_step=None, minimum_age=24, content_chars=None) -> list[str]:
    """Detailed weak-coverage reminders for the read-only sidebar."""
    overdue = weak_requirements(snapshot, requirements, current_step=current_step, minimum_age=minimum_age)
    lines = []
    for age, requirement_id, severity, content in overdue:
        lines.append(
            f"- [{severity}] {requirement_id} has stayed weak for {age} steps — {_requirement_digest(content, content_chars)}"
        )
    return lines


def _priority_claim(item: ClaimRecord) -> bool:
    return not item.needs_refresh and (item.kind in {"observation", "stated"} or bool(item.conflicts_with))


def _claim_sort_key(
    item: ClaimRecord,
    failed_refs: set[str],
    failed_claim_ids: frozenset[str] = frozenset(),
) -> tuple[int, ...]:
    # Only failed checks raise visibility, not every failed shell operation.
    latest_ref = max(item.evidence_refs, key=lambda ref: parse_evidence_id(ref) or 0, default="")
    risk = bool(item.conflicts_with) or item.id in failed_claim_ids or bool(set(item.evidence_refs) & failed_refs)
    return (
        item.needs_refresh,
        not _priority_claim(item),
        -(parse_evidence_id(latest_ref) or 0),
        -item.created_step,
        not risk,
        _GROUNDING_ORDER[item.grounding],
        -(parse_claim_id(item.id) or 0),
    )


def claim_source_label(item: ClaimRecord) -> str:
    return {
        "agent_only": "agent-only",
        "self_check": "self-check",
        "new_test": "session-test",
        "repo_test": "repo-test",
        "issue": "issue",
        "repo": "code-read",
    }[item.grounding]


def _claim_line(item: ClaimRecord, *, statement_chars: int | None) -> str:
    grounding = claim_source_label(item)
    status = f" [grounding={grounding}]"
    kind = " [stated]" if item.kind == "stated" else ""
    if statement_chars is None:
        provenance = ", ".join(item.evidence_refs)
        if item.supporting_claim_ids:
            provenance += ("; " if provenance else "") + "merged from " + ", ".join(item.supporting_claim_ids)
        return f"- {item.id}{status}{kind} {item.statement} ({provenance or 'no tool evidence'})"
    if item.evidence_refs:
        provenance = ", ".join(item.evidence_refs[-3:])
        if len(item.evidence_refs) > 3:
            provenance += f"; +{len(item.evidence_refs) - 3} refs"
    elif item.supporting_claim_ids:
        provenance = f"merged from {', '.join(item.supporting_claim_ids[:3])}"
        if len(item.supporting_claim_ids) > 3:
            provenance += f"; +{len(item.supporting_claim_ids) - 3} claims"
    else:
        provenance = "no tool evidence"
    # A linked ID is not delivery of the decision. Keep the stored decision whole;
    # the outer budget loop drops whole rows and reports omitted details.
    text = " ".join(item.statement.split())
    if item.kind != "stated":
        text = statement_excerpt(text, statement_chars)
    return f"- {item.id}{status}{kind} {text} ({provenance})"


def tension_lines(
    active: dict[str, ClaimRecord],
    notes: tuple[tuple[str, str, str], ...],
    *,
    unresolved_only: bool = False,
    requirements: tuple[tuple[str, str], ...] = (),
) -> list[str]:
    """Render tensions and resolution history, or only unresolved review work.

    Computing it from all active claims is what keeps a conflict visible when
    neither of its two claims made the shown window.
    """
    contract_text = dict(requirements)
    note_map = {frozenset((a, b)): note for a, b, note in notes}
    seen: set[frozenset[str]] = set()
    lines: list[str] = []
    for item in active.values():
        for other_id in item.conflicts_with:
            pair = frozenset((item.id, other_id))
            if pair in seen or other_id not in active:
                continue
            seen.add(pair)
            other = active[other_id]
            note = note_map.get(pair) or "Recorded conflict; compare both claims."
            if not note.startswith("resolved: ") and any(
                claim.needs_refresh or claim.superseded_by for claim in (item, other)
            ):
                continue
            if unresolved_only and note.startswith("resolved: "):
                continue
            line = f"- {item.id} ↔ {other_id}: {note}"
            if not note.startswith("resolved: "):
                line += (
                    f"\n  {item.id} recorded claim: {item.statement}\n  {other_id} recorded claim: {other.statement}"
                )
            lines.append(line)
    for a, b, note in notes:
        if unresolved_only and note.startswith("resolved: "):
            continue
        if re.fullmatch(r"[RK]\d+", a):
            requirement_id, claim_id = a, b
        elif re.fullmatch(r"[RK]\d+", b):
            requirement_id, claim_id = b, a
        else:
            continue
        pair = frozenset((requirement_id, claim_id))
        if pair in seen or (claim_id not in active and not note.startswith("resolved: ")):
            continue
        claim = active.get(claim_id)
        if not note.startswith("resolved: ") and claim is not None and (claim.needs_refresh or claim.superseded_by):
            continue
        seen.add(pair)
        line = f"- {requirement_id} ↔ {claim_id}: {note}"
        if not note.startswith("resolved: "):
            if requirement_id in contract_text:
                line += f"\n  {requirement_id} recorded contract: {contract_text[requirement_id]}"
            if claim is not None:
                line += f"\n  {claim_id} recorded claim: {claim.statement}"
        lines.append(line)
    return lines


def requirement_conflicts(
    active: dict[str, ClaimRecord],
    notes: tuple[tuple[str, str, str], ...],
    *,
    limit: int | None = _REQUIREMENT_CONFLICTS_SHOWN,
    requirements: tuple[tuple[str, str], ...] = (),
) -> list[str]:
    """The newest unresolved requirement ↔ claim tensions, shown whole at the top of every Brief."""
    lines = [
        line
        for line in tension_lines(active, notes, unresolved_only=True, requirements=requirements)
        if line[2:3] in {"R", "K"}
    ]
    return lines if limit is None else lines[-limit:]


CONFLICT_REVIEW_GUIDANCE = (
    "If the wording allows two readings, check both on the same public object, conditions and observable outcome. "
    "Use task text and repository evidence to decide; do not narrow a requirement to match your implementation. "
    "Documentation, a changed test expectation or a different entry point does not resolve the original gap. "
    "If still untested, keep that scope explicitly unverified."
)


def _requirement_conflict_block(lines: list[str]) -> list[str]:
    if not lines:
        return []
    return [
        "Requirement conflicts — compare your behavior with the quoted task wording:",
        *lines,
        CONFLICT_REVIEW_GUIDANCE,
    ]


def _truncate(value: str, length: int) -> str:
    clean = " ".join(value.split())
    if len(clean) <= length:
        return clean
    return f"{clean[: max(0, length - 1)].rstrip()}…"


def _requirement_digest(value: str, length: int | None) -> str:
    """Render a bounded head/tail digest plus literal contract tokens.

    The issue text already sits in the agent's prompt, so restating requirement
    prose here only duplicates it — and it is bulky enough that budget pressure
    used to drop the whole requirement section. What the Brief uniquely carries
    is the coverage state; what decides correctness is the backticked
    identifiers and the clause ending, which an acceptance check may compare
    verbatim. Keep both ends and those identifiers; leave the full prose to
    inspect_brief.
    """
    if length is None:
        return value
    clean = " ".join(value.split())
    tokens = list(dict.fromkeys(_IDENTIFIER_RE.findall(clean)))
    joined = ", ".join(tokens)
    if len(joined) > _MAX_KEPT_IDENTIFIER_CHARS:
        kept: list[str] = []
        size = 0
        for token in tokens:
            if size + len(token) + 2 > _MAX_KEPT_IDENTIFIER_CHARS:
                break
            kept.append(token)
            size += len(token) + 2
        joined = f"{', '.join(kept)}, +{len(tokens) - len(kept)} more"
    token_suffix = f" [{joined}]" if joined else ""
    prose_budget = max(16, length - len(token_suffix))
    if len(clean) <= prose_budget:
        prose = clean
    else:
        body_budget = max(8, prose_budget - 3)
        head_chars = max(4, (body_budget * 3) // 5)
        tail_chars = max(4, body_budget - head_chars)
        prose = f"{clean[:head_chars].rstrip()} … {clean[-tail_chars:].lstrip()}"
    return f"{prose}{token_suffix}".strip()


def _delivered_tension_count(brief: str, tensions: list[str]) -> int:
    return sum(line.partition(":")[0].removeprefix("- ") in brief for line in tensions)


def _minimal_brief(
    snapshot: ClaimSnapshot,
    goal: GoalState,
    *,
    active: dict[str, ClaimRecord],
    current_step: int | None,
    budget: int,
    requirement_chars: int = 48,
) -> str:
    """Build a compact critical index instead of slicing a full reminder mid-section."""
    requirements = requirement_entries(goal)
    step = max(snapshot.state.processed_step, current_step or 0)
    top_conflicts = requirement_conflicts(active, snapshot.conflict_notes, requirements=requirements)
    tensions = [
        item.removeprefix("- ")
        for item in tension_lines(active, snapshot.conflict_notes, requirements=requirement_entries(goal))
        if item not in top_conflicts
    ]
    # Requirement tensions outrank claim-to-claim ones when not all fit.
    tensions.sort(key=lambda item: item[0] not in "RK")

    result = _render_minimal_brief(
        snapshot,
        goal,
        requirements=requirements,
        step=step,
        tensions=tensions,
        conflicts=top_conflicts,
        budget=budget,
        include_contract_content=True,
        requirement_chars=requirement_chars,
    )
    if len(result) <= budget:
        return result

    # Contract prose is available through inspect_brief.  Before falling back
    # to an omission index, remove only that prose and retain every R/K ID plus
    # its live coverage marker.  This avoids the old head/tail slice silently
    # deleting IDs from the middle of a long contract list.
    result = _render_minimal_brief(
        snapshot,
        goal,
        requirements=requirements,
        step=step,
        tensions=tensions,
        conflicts=top_conflicts,
        budget=budget,
        include_contract_content=False,
        requirement_chars=requirement_chars,
    )
    if len(result) <= budget:
        return result
    return _traceable_contract_index(
        snapshot,
        goal,
        requirements=requirements,
        step=step,
        active=active,
        budget=budget,
    )


def _render_minimal_brief(
    snapshot: ClaimSnapshot,
    goal: GoalState,
    *,
    requirements: tuple[tuple[str, str], ...],
    step: int,
    tensions: list[str],
    conflicts: list[str],
    budget: int,
    include_contract_content: bool,
    requirement_chars: int = 48,
) -> str:
    """Render compact contract rows, optionally dropping only their prose."""
    lines: list[str] = []
    if snapshot.state.maintenance_degraded_after_step is not None:
        lines.append(
            f"[maintenance degraded: last maintained through step {snapshot.state.processed_step}; "
            "later evidence is pending. Earlier claims are not current guarantees; unverified decisions remain assumptions.]"
        )
    lines.append(f"Goal: {_requirement_digest(goal.description, 80)}")
    lines.extend(_contract_warning(goal))
    lines.extend(_symptom_context(goal, compact=True))
    lines.extend(_requirement_conflict_block(conflicts))
    status_on_review = _status_on_review(snapshot)
    for prefix, title in (("R", "Requirements"), ("K", "Constraints")):
        items = tuple(item for item in requirements if item[0].startswith(prefix))
        if not items:
            continue
        rows = []
        for requirement_id, content in items:
            coverage = snapshot.state.requirement_coverage.get(requirement_id, RequirementCoverage())
            row = f"{'' if status_on_review else _coverage_marker(coverage)}{requirement_id}:"
            # Behavioral requirement wording often carries exact output keys
            # that must remain visible.  On the ID-only fallback, retain that
            # bounded R prose while K rows remain traceable by their complete
            # ID list and can be expanded with inspect_brief.
            if include_contract_content or prefix == "R":
                row = f"{row} {_requirement_digest(content, requirement_chars)}"
            if coverage.claim_ids:
                row += f" ({', '.join(coverage.claim_ids)})"
            if error := snapshot.state.assessment_errors.get(requirement_id):
                row += f" [pending review: {error}]"
            rows.append(row)
        lines.append(f"{title}:")
        if prefix == "R" or not any(identity.startswith("R") for identity, _ in requirements):
            lines.append(_review_note(snapshot) if status_on_review else requirement_legend(compact=True))
            if not status_on_review and any(
                snapshot.state.requirement_coverage.get(identity, RequirementCoverage()).assessed
                for identity, _ in requirements
            ):
                lines.append(ASSESSED_NOTE)
        lines.extend(rows)
    footer = (
        f"Evidence step: {step}; Steps since last reminder: {max(0, step - snapshot.state.last_brief_step)}. "
        "inspect_brief([...]) returns every full item."
    )
    if tensions:
        # Fill the tension line up to the budget and say how many did not
        # fit, instead of slicing the finished text and losing an unknown number.
        used = len("\n".join(lines)) + len("\nTensions: ") + len(footer) + 1
        shown: list[str] = []
        for index, item in enumerate(tensions):
            more = f"; +{len(tensions) - index} more (inspect_brief([]))"
            if used + len(item) + len(more) > budget:
                break
            shown.append(item)
            used += len(item) + 2
        rest = len(tensions) - len(shown)
        lines.append("Tensions: " + "; ".join(shown) + (f"; +{rest} more (inspect_brief([]))" if rest else ""))
    lines.append(footer)
    return "\n".join(lines).strip()


def _traceable_contract_index(
    snapshot: ClaimSnapshot,
    goal: GoalState,
    *,
    requirements: tuple[tuple[str, str], ...],
    step: int,
    active: dict[str, ClaimRecord],
    budget: int,
) -> str:
    """Return a bounded omission index without silently losing contract IDs."""
    lines: list[str] = []
    if snapshot.state.maintenance_degraded_after_step is not None:
        lines.append(
            f"[maintenance degraded: last maintained through step {snapshot.state.processed_step}; "
            "later evidence is pending. Earlier claims are not current guarantees; unverified decisions remain assumptions.]"
        )
    lines.extend(
        (
            "[Goal & Claims — compact index]",
            f"Goal: {_requirement_digest(goal.description, 48)}",
        )
    )
    lines.extend(_contract_warning(goal))
    lines.extend(_symptom_context(goal, compact=True))
    for prefix, title in (("R", "Requirements"), ("K", "Constraints")):
        items = tuple(item for item in requirements if item[0].startswith(prefix))
        if not items:
            continue
        ids = tuple(item_id for item_id, _content in items)
        lines.append(f"{title}: {len(ids)} details omitted; IDs {_compact_id_ranges(ids)} — inspect_brief by ID.")
    tension_count = len(tension_lines(active, snapshot.conflict_notes, requirements=requirement_entries(goal)))
    if tension_count:
        lines.append(f"Tensions: {tension_count} details omitted — inspect_brief([]).")
    lines.append(f"Evidence step: {step}; inspect_brief([...]) returns every full item.")
    result = "\n".join(lines).strip()
    if len(result) <= budget:
        return result

    # Keep progressively smaller *whole* omission markers for custom profiles
    # with tiny budgets.  Never slice a field: at the smallest sizes the
    # ellipsis is the explicit contract that the complete index was omitted.
    counts = []
    for prefix in ("R", "K"):
        ids = tuple(item_id for item_id, _content in requirements if item_id.startswith(prefix))
        if ids:
            counts.append(f"{prefix}:{len(ids)} omitted ({_compact_id_ranges(ids)})")
    if counts:
        compact = f"Contract details omitted: {'; '.join(counts)}; inspect_brief by ID."
        if len(compact) <= budget:
            return compact
    compact_counts = "/".join(
        f"{prefix}{sum(item_id.startswith(prefix) for item_id, _content in requirements)}"
        for prefix in ("R", "K")
        if any(item_id.startswith(prefix) for item_id, _content in requirements)
    )
    traceable = f"{compact_counts}→inspect_brief" if compact_counts else "…→inspect_brief"
    if len(traceable) <= budget:
        return traceable
    categories = "/".join(
        prefix for prefix in ("R", "K") if any(item_id.startswith(prefix) for item_id, _content in requirements)
    )
    omission = f"{categories}→…" if categories else "…"
    if len(omission) <= budget:
        return omission
    return "…"


def _compact_id_ranges(ids: tuple[str, ...]) -> str:
    """Represent sequential contract IDs without losing their boundaries."""
    if not ids:
        return "none"
    ranges: list[str] = []
    start = ids[0]
    previous = ids[0]
    for item_id in ids[1:]:
        same_prefix = item_id[:1] == previous[:1]
        consecutive = item_id[1:].isdigit() and previous[1:].isdigit() and int(item_id[1:]) == int(previous[1:]) + 1
        if same_prefix and consecutive:
            previous = item_id
            continue
        ranges.append(start if start == previous else f"{start}-{previous}")
        start = previous = item_id
    ranges.append(start if start == previous else f"{start}-{previous}")
    return ", ".join(ranges)


def _contract_warning(goal: GoalState) -> tuple[str, ...]:
    if any(item.tag == "extraction" and "regex_fallback" in item.content for item in goal.conclusions):
        return (
            "[Contract extraction degraded: R/K may omit behavior. Check the original task; coverage is incomplete.]",
        )
    return ()


def _symptom_context(goal: GoalState, *, compact: bool, complete: bool = False) -> tuple[str, ...]:
    symptoms = [item.content for item in goal.conclusions if item.tag == "symptom"]
    if not symptoms:
        return ()
    if compact:
        return (f'Reported symptoms: {len(symptoms)} background entries, not requirements; inspect_brief(["goal"]).',)
    return (
        "",
        "Reported symptoms (background, not requirements or verified current behavior):",
        *(
            "- " + _requirement_digest(text, None if complete else 240)
            for text in (symptoms if complete else symptoms[:3])
        ),
        f'Full symptom context ({len(symptoms)} entries): inspect_brief(["goal"]).',
    )

"""Human commands: reuse the two update tools, inspect snapshots without mutation."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from ...implementation.briefing.failures import review_state
from ...implementation.briefing.render import render_active_brief, review_label
from ...implementation.claims.models import ClaimSnapshot, parse_claims
from ...implementation.claims.store import ClaimStore
from ...implementation.evidence.models import EvidenceRecord, parse_evidence
from ...implementation.gate.controller import STATE
from ...implementation.state import STATE_KEY, decode_state
from ...implementation.task_contract.extraction import requirement_entries
from ...implementation.task_contract.models import GoalState, parse_goal_state

if TYPE_CHECKING:
    from ..session.tool_session import ToolBrief


@dataclass(frozen=True)
class BriefStatus:
    goal: str
    contracts: tuple[tuple[str, str], ...]
    claims: tuple[tuple[str, str], ...]
    evidence: tuple[tuple[str, str], ...]
    revision: int
    active_claims: int
    queued_observations: int
    pending_evidence: int
    phase: str
    reason: str
    error: str
    brief: str
    processed_evidence: int = 0
    remaining_steps: int = 0
    goal_state: GoalState = field(default_factory=GoalState)
    claim_snapshot: ClaimSnapshot = field(default_factory=ClaimSnapshot)
    evidence_records: tuple[EvidenceRecord, ...] = ()
    review_only: bool = False


def assessment_label(snapshot: ClaimSnapshot, identity: str) -> str:
    """A lapsed verdict never counts as met. Keep missing assessments visible."""
    if error := snapshot.state.assessment_errors.get(identity):
        return f"pending review ({error})"
    row = snapshot.state.requirement_status.get(identity)
    coverage = snapshot.state.requirement_coverage.get(identity)
    if (row and row.expired) or (
        coverage and not coverage.review_only and coverage.expired_ids and not coverage.assessed
    ):
        return "expired"
    if identity in snapshot.state.pending_review and coverage and not coverage.review_only:
        return "pending review"
    return row.status if row else "unassessed"


def status_counts(snapshot: BriefStatus) -> str:
    counts = {}
    for identity, _ in snapshot.contracts:
        previous = snapshot.claim_snapshot.state.requirement_status.get(identity)
        label = (
            previous.status
            if snapshot.review_only and previous
            else assessment_label(snapshot.claim_snapshot, identity)
        )
        counts[label] = counts.get(label, 0) + 1
    summary = " · ".join(f"{key} {value}" for key, value in counts.items()) or "No requirements"
    if snapshot.review_only and counts:
        pending = snapshot.claim_snapshot.state.pending_review
        changed = sum(key in pending for key, _ in snapshot.contracts)
        summary = f"Last review · {summary} · Evidence changed: {changed}"
        if pending:
            summary += " · Pending review: " + ", ".join(pending)
    if snapshot.queued_observations:
        summary = "New observations queued. Showing previous status. " + summary
    return summary


def status_report(snapshot: BriefStatus) -> str:
    """Only send IDs, status labels and counts to the chat model, never raw evidence or goal text."""
    label = review_label if snapshot.review_only else assessment_label
    items = [f"{key} {label(snapshot.claim_snapshot, key)}" for key, _ in snapshot.contracts]
    return "\n".join(
        [
            f"Brief status · revision {snapshot.revision}",
            *([snapshot.reason] if snapshot.phase == "paused" else []),
            status_counts(snapshot),
            f"Active claims {snapshot.active_claims} · pending evidence {snapshot.pending_evidence} · queued observations {snapshot.queued_observations}",
            *items,
        ]
    )


def status_snapshot(runtime: ToolBrief) -> BriefStatus:
    """No ready/flush/restore/save: viewing cannot advance state or write artifacts."""
    gate = runtime.gate
    review_only = not gate.auto_update_requirement_status
    saved = gate.state().get(STATE) or {}
    if gate.session is not None:
        session = gate.session
        goal, evidence, claims = session.goals.snapshot(), session.evidence.snapshot(), session.current_claims()
        status = session.maintenance_status()
        phase, reason, error = status.phase, status.reason, status.error
        decision = gate.maintenance_decision(session)
        if decision.trigger and not error:
            phase, reason = "ready", decision.reason
        remaining = decision.remaining
        brief = session.brief_for_request()
    else:
        checkpoint = saved.get("core") or (gate.state().get("brief_interactive") or {}).get("core") or {}
        raw_goal, raw_evidence, raw_claims = decode_state(checkpoint.get(STATE_KEY))
        goal, evidence, claims = parse_goal_state(raw_goal), parse_evidence(raw_evidence), parse_claims(raw_claims)
        if any(item.sequence > claims.state.processed_evidence_seq for item in evidence):
            claims = ClaimStore.saved_review(claims, evidence, repo_path=str(gate.cwd), review_only=review_only)
        claims = review_state(claims, evidence, (checkpoint.get(STATE_KEY) or {}).get("assessment_errors", {}))
        phase, reason, error = "not_loaded", "", claims.state.last_maintenance_error
        brief = (
            render_active_brief(claims, goal, evidence, review_only=review_only)
            if goal.description or goal.conclusions
            else claims.latest_brief
        )
        remaining = 0
    if runtime.model.maintenance_notice:
        phase, reason = "paused", runtime.model.maintenance_notice
    return BriefStatus(
        review_only=review_only,
        goal_state=goal,
        claim_snapshot=claims,
        evidence_records=evidence,
        goal=goal.description,
        contracts=tuple(requirement_entries(goal)),
        claims=tuple((item.id, item.statement) for item in claims.claims),
        evidence=tuple((f"E-{item.sequence:03d}", item.summary) for item in evidence),
        revision=claims.state.revision,
        active_claims=len(claims.state.active_ids),
        queued_observations=len(saved.get("pending", [])),
        pending_evidence=max(
            0, max((item.sequence for item in evidence), default=0) - claims.state.processed_evidence_seq
        ),
        phase="busy" if gate.lock.locked() else phase,
        reason=reason,
        error=error,
        brief=brief,
        processed_evidence=claims.state.processed_evidence_seq,
        remaining_steps=remaining,
    )


async def maintain(runtime: ToolBrief) -> dict[str, Any]:
    """Always enter both tool operations. Their existing policies decide model work.

    The UI must bind this operation to an idle session; slash text is never a
    user requirement, and viewing the result never marks a Brief as delivered.
    """
    result = await runtime.update_requirements()
    if result["outcome"] == "requirements_incomplete":
        return result
    return json.loads(await runtime.update_brief())


def brief_history(runtime: ToolBrief) -> tuple[tuple[int, str], ...]:
    """Read this session's immutable archives; an archive is not a delivery receipt."""
    directory = runtime.gate.store.ledger / "claims" / "briefs"
    entries = []
    for path in directory.glob("brief-*.txt"):
        match = re.fullmatch(r"brief-(\d+)\.txt", path.name)
        if match is None:
            continue
        with runtime.artifacts.open_verified_binary(path) as handle:
            entries.append((int(match[1]), handle.read().decode("utf-8")))
    return tuple(sorted(entries))

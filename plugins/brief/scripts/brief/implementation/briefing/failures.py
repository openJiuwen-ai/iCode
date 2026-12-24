"""Historical failed checks, projected from evidence rather than claim liveness.

These are review records, not a verdict about the current candidate. Keeping
them does not reject legitimate test corrections or require a repaired test to
fail again. Evidence already supplies durable identity and restore semantics.
"""

from __future__ import annotations

import json

from ..claims.models import ClaimSnapshot
from ..evidence.actions import (
    is_test_attempt,
    is_verification_attempt,
    opaque_command_reports_test_failure,
)
from ..evidence.models import EvidenceRecord, evidence_id

COMPLETION_REVIEW = (
    "Before reporting completion, account for every original failed case in failure_review by Evidence ID: "
    "state whether the implementation was fixed, the test expectation was corrected, the check could not run, "
    "or the result remains unverified. Cite the original input/expected/actual result and the later evidence "
    "for the same condition. For a changed expectation, quote the authorizing original requirement or "
    "repository contract and explain the old and new assertions; a green run alone is not that justification. "
    "Inspect the original Evidence when an excerpt is incomplete. Report unresolved cases and changed-test "
    "justifications in the final answer. Historical failures are not automatically current defects, and "
    "claim supersession is not verification."
)


def failed_check_reviews(snapshot: ClaimSnapshot, evidence: tuple[EvidenceRecord, ...]) -> list[dict]:
    """Keep each original failed observation once, including unclaimed failures.

    Claim text is only a legacy fallback when the stored output is empty.
    Staleness, merges and replacement affect the claim projection, not history.
    Recognized reproduction failures remain reviewable without Claim/requirement
    links. Other self-script errors still require relevance; grep misses and
    unrelated patch errors stay out. A reproduction error is not a defect verdict.
    """
    records = {item.id: item for item in snapshot.claims}
    pending = [
        ref
        for identity, coverage in snapshot.state.requirement_coverage.items()
        if identity.startswith("R")
        for ref in coverage.claim_ids
    ]
    predecessors: dict[str, list[str]] = {}
    for claim in snapshot.claims:
        if claim.superseded_by:
            predecessors.setdefault(claim.superseded_by, []).append(claim.id)
    related = set()
    while pending:
        identity = pending.pop()
        if identity in related or identity not in records:
            continue
        related.add(identity)
        pending.extend(records[identity].supporting_claim_ids)
        pending.extend(predecessors.get(identity, ()))
    claims_by_evidence: dict[str, list] = {}
    for claim in sorted(snapshot.claims, key=lambda item: (item.created_step, item.id)):
        if claim.kind == "observation":
            for ref in claim.evidence_refs:
                claims_by_evidence.setdefault(ref, []).append(claim)
    reviews = []
    for item in evidence:
        if item.outcome != "error":
            continue
        ref = evidence_id(item.sequence)
        claims = claims_by_evidence.get(ref, [])
        try:
            arguments = json.loads(item.action_input)
        except ValueError, TypeError:
            # Shell observations store the command itself; older adapters may
            # serialize an argument object. Both are recorded inputs.
            arguments = {"command": item.action_input} if item.tool_kind == "shell" else {}
        command = arguments.get("command") if isinstance(arguments, dict) else None
        command = command if isinstance(command, str) and command else item.target
        reported_failure = item.tool_kind == "shell" and opaque_command_reports_test_failure(command, item.excerpt)
        if not (
            item.kind == "test"
            or is_test_attempt(command)
            or reported_failure
            or item.action_class == "reproduce"
            or (item.tool_kind == "shell" and is_verification_attempt(command))
            or (item.action_class == "self_script" and any(c.id in related for c in claims))
        ):
            continue
        reviews.append(
            {
                "evidence_id": ref,
                "command": command,
                "working_dir": item.working_dir,
                "exit_code": item.exit_code,
                "original_output": item.excerpt,
                "claim_ids": [claim.id for claim in claims],
                "legacy_claim_context": claims[0].statement if claims and not item.excerpt else "",
                **(
                    {"review_basis": "Failed test report in opaque shell output; execution scope requires inspection."}
                    if reported_failure
                    else {}
                ),
            }
        )
    return reviews

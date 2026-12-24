"""Incremental Requirement-Claim links and evidence-backed retractions."""

import re
from collections.abc import Mapping
from dataclasses import dataclass

from ..evidence.models import is_passing_test
from .models import WEAK_COVERAGE_LEVELS, ClaimRecord, RequirementCoverage, evidence_id


def inspection_candidates(requirement, status, evidence):
    """Return recent checks worth inspecting. A lexical match never grants coverage."""
    terms = set(re.findall(r"[\w-]{3,}", (requirement + " " + (status.check if status else "")).casefold()))
    terms -= {"the", "and", "for", "that", "with", "run", "test", "check", "git", "should", "after", "before"}
    matches = []
    cited = set(status.evidence_refs) if status else set()
    for item in reversed(evidence):
        if item.kind == "change" and item.outcome == "ok":
            break
        if item.exit_code != 0 or item.outcome != "ok":
            continue
        if (status and status.about == "repository_state") or (status is None and item.kind != "test"):
            if (
                item.kind != "observation"
                or item.tool_kind != "shell"
                or item.action_class not in {"read", "search", "safe"}
            ):
                continue
        elif not is_passing_test(item):
            continue
        # A skipped test in a filtered run supplies no positive match.
        output = re.sub(r"(?im)^\s*(?:○\s*)?skipped\b.*$", "", item.excerpt)
        words = set(re.findall(r"[\w-]{3,}", (item.target + " " + output).casefold()))
        if terms & words or evidence_id(item.sequence) in cited:
            # A file named only by a later git command does not scope a suite run.
            commands = re.split(r"&&|[;|\n]", item.action_input or item.target)
            focused = item.kind == "test" and any(
                path in command
                and re.search(
                    r"(?:^|[\s/])(?:jest|vitest|pytest|test|unittest|rspec)(?:\s|$)", command.partition(path)[0]
                )
                for path in item.files
                for command in commands
            )
            matches.append(((focused, len(terms & words) if item.kind == "test" else 0, item.sequence), item))
            if len(matches) == 12:
                break
    matches.sort(key=lambda pair: pair[0], reverse=True)
    return tuple(item for _, item in matches[:3])


def is_weak_coverage(coverage: RequirementCoverage | None, claims: Mapping[str, ClaimRecord]) -> bool:
    """Reminder eligibility, separate from the historical provenance label.

    Callers supply active claims. Test provenance is evidence only for the
    stated scope, not proof that a requirement is satisfied. Conflicts and
    observations invalidated by later changes remain review signals.
    """
    if coverage is None or coverage.level in WEAK_COVERAGE_LEVELS:
        return True
    return not any(
        (claim := claims.get(claim_id)) is not None
        and claim.kind != "activity"
        and not claim.assumes_external_provision
        and claim.grounding in {"new_test", "repo_test"}
        and bool(claim.evidence_refs)
        and not claim.needs_refresh
        and not claim.conflicts_with
        and not claim.superseded_by
        for claim_id in coverage.claim_ids
    )


@dataclass(frozen=True, slots=True)
class CoverageRetraction:
    requirement_id: str
    claim_id: str
    reason: str
    evidence_refs: tuple[str, ...]


def retract_links(
    links: Mapping[str, tuple[str, ...]],
    retractions: tuple[CoverageRetraction, ...],
    *,
    requirement_ids: frozenset[str],
    evidence_ids: frozenset[str],
    added_pairs: set[tuple[str, str]],
) -> tuple[dict[str, tuple[str, ...]], tuple[CoverageRetraction, ...]]:
    """Only explicit, justified removals may subtract an existing link.

    Evidence IDs must belong to this maintenance window. This validates the
    provenance, not the semantic truth of the model's explanation. Conflicting
    add/remove instructions fail closed by retaining the link.
    """
    result = dict(links)
    accepted = []
    for item in retractions:
        existing = result.get(item.requirement_id, ())
        if (
            item.requirement_id not in requirement_ids
            or item.claim_id not in existing
            or (item.requirement_id, item.claim_id) in added_pairs
            or not item.reason.strip()
            or not item.evidence_refs
            or not set(item.evidence_refs).issubset(evidence_ids)
        ):
            continue
        result[item.requirement_id] = tuple(value for value in existing if value != item.claim_id)
        accepted.append(item)
    return result, tuple(accepted)

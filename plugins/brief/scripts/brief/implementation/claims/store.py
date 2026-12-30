# Copyright (c) 2026 Chrys. All rights reserved.

"""Session-owned Claim Table with validated commits and audit persistence."""

from __future__ import annotations

import asyncio
import errno
import json
import logging
import re
import shlex
from collections.abc import Awaitable, Callable
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Final, Literal

from ..evidence.actions import (
    contains_test_attempt,
    extract_files,
    is_read_only_command,
    is_test_command,
    observes_clean_tree,
    pipefail_test_stage,
)
from ..evidence.models import EvidenceRecord
from ..ports import MissingArtifactStore, SessionArtifactStore
from .coverage import CoverageRetraction, is_weak_coverage, retract_links
from .models import (
    CLAIM_KINDS,
    MAX_CLAIM_DIGEST_LENGTH,
    MAX_CLAIM_STATEMENT_LENGTH,
    MAX_CLAIMS,
    ClaimGrounding,
    ClaimKind,
    ClaimRecord,
    ClaimSnapshot,
    ClaimState,
    CoverageLevel,
    RequirementCheck,
    RequirementCoverage,
    RequirementStatus,
    claim_id,
    evidence_id,
    parse_claim_id,
    parse_claims,
    parse_evidence_id,
    serialize_claim,
    serialize_claims,
)

KIND_SHELL = "shell"

logger = logging.getLogger(__name__)

_GROUNDING_PRIORITY: Final[dict[ClaimGrounding, int]] = {
    "agent_only": 0,
    "issue": 1,
    "self_check": 2,
    "repo": 3,
    "new_test": 4,
    "repo_test": 5,
}


def brief_filename(revision: int) -> str:
    """Return the audit filename corresponding to one rendered Brief revision."""
    return f"brief-{max(0, revision):04d}.txt"


CorrectionKind = Literal["agent_corrected", "user_corrected", "state_changed"]
ContradictionVerdict = Literal["conflict", "compatible", "unclear"]
_ACTIVITY_RE = re.compile(
    r"^(?:(?:Agent |The agent )?(?:wrote|created|edited|ran|deleted|modified)\b|(?:After cleanup, )?git (?:status|diff)\b)",
    re.IGNORECASE,
)
_HARNESS_ASSUMPTION_RE: Final[re.Pattern[str]] = re.compile(
    r"(?:"
    r"\b(?:grader|harness|evaluation\s+harness|test\s+patch)\b[^.]{0,80}?"
    r"\b(?:will|would|should)\b[^.]{0,40}?\b(?:suppl|provid|appl|add|creat)"
    r"|"
    r"\b(?:will|would|should)\b[^.]{0,40}?\b(?:suppl|provid|appl|add|creat)"
    r"[^.]{0,80}?\b(?:grader|harness|evaluation\s+harness|test\s+patch)\b"
    r")",
    re.IGNORECASE,
)


class ClaimCommitError(ValueError):
    """Raised when a maintenance delta violates a mechanical host constraint."""


@dataclass(frozen=True, slots=True)
class NewClaim:
    statement: str
    kind: ClaimKind
    evidence_refs: tuple[str, ...]
    evidence_digest: str = ""
    grounding: ClaimGrounding | None = None
    assumes_external_provision: bool = False
    dependency_files: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class ClaimAugment:
    id: str
    evidence_refs: tuple[str, ...] = ()
    evidence_digest: str = ""


@dataclass(frozen=True, slots=True)
class ClaimMerge:
    statement: str
    supporting_claim_ids: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class ClaimConflict:
    a: str
    b: str
    note: str = ""


@dataclass(frozen=True, slots=True)
class RequirementContradiction:
    requirement_id: str
    claim_id: str
    verdict: ContradictionVerdict
    requirement_excerpt: str = ""
    claim_excerpt: str = ""
    resolution: str = ""


@dataclass(frozen=True, slots=True)
class ClaimDeactivate:
    id: str
    evidence_refs: tuple[str, ...]
    reason_kind: CorrectionKind
    superseded_by: str = ""


@dataclass(frozen=True, slots=True)
class ClaimDelta:
    new_claims: tuple[NewClaim, ...] = ()
    augment: tuple[ClaimAugment, ...] = ()
    merge: tuple[ClaimMerge, ...] = ()
    conflicts: tuple[ClaimConflict, ...] = ()
    contradiction_scan: tuple[RequirementContradiction, ...] = ()
    deactivate: tuple[ClaimDeactivate, ...] = ()
    requirement_coverage: tuple[tuple[str, tuple[str, ...]], ...] = ()
    coverage_retractions: tuple[CoverageRetraction, ...] = ()
    requirement_checks: tuple[RequirementCheck, ...] = ()


@dataclass(frozen=True, slots=True)
class ClaimCommitResult:
    snapshot: ClaimSnapshot
    new_ids: tuple[str, ...]
    rejected_merges: int = 0


class ClaimStore:
    """In-memory authority for claims; ``session.json`` remains restore truth."""

    def __init__(
        self,
        session_dir: Path | None = None,
        *,
        artifacts: SessionArtifactStore | None = None,
        task_documents: frozenset[str] = frozenset(),
        evidence_lookup: Callable[[str], EvidenceRecord | None] | None = None,
        session_created_paths: Callable[[], frozenset[str]] | None = None,
    ) -> None:
        self.review_only = False
        self.reassess_reruns: Callable[[ClaimStore, frozenset[str]], Awaitable[None]] | None = None
        self._artifacts = artifacts or MissingArtifactStore()
        self.task_documents = task_documents
        self._snapshot = ClaimSnapshot()
        self._claims_by_id: dict[str, ClaimRecord] = {}
        self._evidence_to_claims: dict[str, tuple[str, ...]] = {}
        self._next_sequence = 1
        self._session_dir = session_dir
        self._audit_lines: list[str] = []
        self._lock = asyncio.Lock()
        self._evidence_lookup = evidence_lookup or (lambda _evidence_id: None)
        self._session_created_paths = session_created_paths or frozenset

    def configure_grounding(
        self,
        *,
        evidence_lookup: Callable[[str], EvidenceRecord | None],
        session_created_paths: Callable[[], frozenset[str]],
    ) -> None:
        """Install the session evidence views used for mechanical grounding."""
        self._evidence_lookup = evidence_lookup
        self._session_created_paths = session_created_paths

    def set_session_dir(self, session_dir: Path | None) -> None:
        """Update the audit directory after a session transition."""
        self._session_dir = session_dir

    def snapshot(self) -> ClaimSnapshot:
        """Return the current immutable snapshot."""
        return self._snapshot

    def assessment_refs(self, claim: ClaimRecord, repo_path: str) -> tuple[str, ...]:
        """An aggregate with a current run can also cite older runs that predate a mutation."""
        if not any((row := self._evidence_lookup(ref)) and row.kind == "test" for ref in claim.evidence_refs):
            return claim.evidence_refs
        result = []
        for ref in claim.evidence_refs:
            item = self._evidence_lookup(ref)
            if item and item.kind == "test" and item.exit_code == 0:
                later = frozenset(
                    f"E-{i:03}" for i in range(item.sequence + 1, self._snapshot.state.processed_evidence_seq + 1)
                )
                if later and _claims_staled_by_changes(
                    (replace(claim, evidence_refs=(ref,), supporting_claim_ids=(), replacement_through=0),),
                    records=self._claims_by_id,
                    evidence_lookup=self._evidence_lookup,
                    evidence_delta_ids=later,
                    processed_evidence_seq=item.sequence,
                    repo_path=repo_path,
                ):
                    continue
            result.append(ref)
        return tuple(result)

    def _invalidation(
        self, stale: dict[str, tuple[str, ...]], repo_path: str, snapshot: ClaimSnapshot | None = None
    ) -> dict[str, ClaimRecord]:
        """Keep only independently assessed slices of shared checks outside known test edits."""
        result = {}
        state = (snapshot or self._snapshot).state
        records = {c.id: c for c in snapshot.claims} if snapshot else self._claims_by_id
        for cid, refs in stale.items():
            claim = records[cid]
            owners = [key for key, row in state.requirement_coverage.items() if cid in row.claim_ids]
            surviving = []
            if repo_path and (len(owners) > 1 or claim.current_for):
                for key in owners:
                    verdict = state.requirement_status.get(key)
                    if not verdict or verdict.expired or cid not in verdict.claim_ids or not verdict.test_files:
                        continue
                    scope = frozenset(_normalized_path(p, repo_path) for p in verdict.test_files)
                    # An unknown write, a production change or a shared fixture can affect every check.
                    if all(
                        (change := self._evidence_lookup(ref)) is not None
                        and _outside_verdict(change, verdict, scope, repo_path)
                        for ref in refs
                    ):
                        surviving.append(key)
            if surviving:
                result[cid] = replace(claim, current_for=tuple(sorted(surviving)))
            else:
                result[cid] = replace(claim, needs_refresh=True, evidence_refs=_unique((*claim.evidence_refs, *refs)))
        return result

    def _rerun_links(self, snapshot: ClaimSnapshot, changed: frozenset[str]) -> dict[str, tuple[str, ...]]:
        """A rerun may replace lost support for the same file, never the previous verdict."""
        state = snapshot.state
        latest = state.processed_evidence_seq
        start = self._snapshot.state.processed_evidence_seq
        window = [item for i in range(start + 1, latest + 1) if (item := self._evidence_lookup(f"E-{i:03}"))]
        boundary = max((x.sequence for x in window if x.kind == "change" or _failed_check(x)), default=start)
        if boundary == latest:
            return {}
        current: dict[str, dict[str, tuple[int, bool]]] = {}
        for claim in snapshot.claims:
            if (
                claim.id not in state.active_ids
                or claim.kind != "observation"
                or claim.conflicts_with
                or claim.current_for
                or claim.assumes_external_provision
            ):
                continue
            for ref in claim.evidence_refs:
                run = self._evidence_lookup(ref)
                if not run or not boundary < run.sequence <= latest or not complete_file_pass(run):
                    continue
                for path in _passed_files(run):
                    # Keep both the suite confirmation and the specific run whose assertions
                    # it corroborates. Neither result grants automatic credit.
                    by_claim = current.setdefault(path, {})
                    if run.sequence > by_claim.get(claim.id, (0, False))[0]:
                        by_claim[claim.id] = (run.sequence, run.files == (path,))
        result = {}
        for key, verdict in state.requirement_status.items():
            if not verdict.expired or verdict.about != "behaviour" or key in changed or not verdict.claim_ids:
                continue
            if any(key in (a, b) and not note.startswith("resolved: ") for a, b, note in snapshot.conflict_notes):
                continue
            paths = set(verdict.test_files)
            if not paths:
                # Even an open judgment can have a previous single-file test citation.
                paths = {
                    path
                    for ref in verdict.evidence_refs
                    if (row := self._evidence_lookup(ref)) and row.kind == "test"
                    for path in row.files
                    if _TEST_FILE.search(Path(path).name)
                }
                if len(paths) != 1:
                    continue
            candidates = set.intersection(*(set(current.get(path, {})) for path in paths))
            if candidates:
                ranked = sorted(
                    candidates, key=lambda cid: (min(current[path][cid][0] for path in paths), cid), reverse=True
                )
                focused = next((cid for cid in ranked if all(current[path][cid][1] for path in paths)), None)
                result[key] = _unique((ranked[0], focused)) if focused else (ranked[0],)
        return result

    async def _renew_before_publish(
        self, snapshot: ClaimSnapshot, retracted: tuple[CoverageRetraction, ...]
    ) -> ClaimSnapshot:
        """Stage links and model decisions together. Readers never see tentative new verdicts."""
        if not self.reassess_reruns:
            return snapshot
        links = self._rerun_links(snapshot, frozenset(item.requirement_id for item in retracted))
        if not links:
            return snapshot
        coverage = dict(snapshot.state.requirement_coverage)
        for key, cids in links.items():
            row = coverage.get(key, RequirementCoverage())
            coverage[key] = replace(row, claim_ids=_unique((*row.claim_ids, *cids)))
        staged = ClaimStore(evidence_lookup=self._evidence_lookup)
        staged._install(replace(snapshot, state=replace(snapshot.state, requirement_coverage=coverage)))
        if not self.review_only:
            await self.reassess_reruns(staged, frozenset(links))
        return staged.snapshot()

    def _status_view(self, state: ClaimState, previous: ClaimState) -> ClaimState:
        """Keep the reviewed verdict independent of live evidence links until explicit review."""
        if not self.review_only:
            return state
        held = {key: previous.requirement_status[key] for key in state.requirement_status}
        pending = {key: lost for key, lost in previous.pending_status_checks.items() if key in held}
        for key, row in held.items():
            current = state.requirement_status[key]
            if current != row:
                pending[key] = current.expired or pending.get(key, False)
        coverage = {}
        for key, item in state.requirement_coverage.items():
            row = held.get(key)
            assessed = row.status if row and not row.expired else ""
            coverage[key] = replace(item, assessed=assessed, review_only=True)
        return replace(
            state,
            requirement_status=held,
            pending_status_checks=pending,
            requirement_coverage=coverage,
        )

    def apply_pending_status_checks(self) -> bool:
        """Called under the gate lock, after review drains evidence, or when resuming automatic mode."""
        state = self._snapshot.state
        if not state.pending_status_checks:
            return False
        statuses = dict(state.requirement_status)
        for key, lost in state.pending_status_checks.items():
            if key in statuses:
                statuses[key] = replace(statuses[key], expired=lost, needs_assessment=True)
        state = replace(state, requirement_status=statuses, pending_status_checks={})
        self._install(replace(self._snapshot, state=state))
        return True

    @classmethod
    def saved_review(cls, snapshot, evidence, *, repo_path: str, review_only: bool) -> ClaimSnapshot:
        """Apply the same pending evidence projection before the live session is loaded."""
        records = {evidence_id(item.sequence): item for item in evidence}
        store = cls(evidence_lookup=records.get)
        store.review_only = review_only
        store._install(snapshot)
        pending = frozenset(
            key for key, item in records.items() if item.sequence > snapshot.state.processed_evidence_seq
        )
        return store.snapshot_for_review(pending, repo_path=repo_path)

    def snapshot_for_review(self, pending_evidence_ids: frozenset[str], *, repo_path: str = "") -> ClaimSnapshot:
        """Apply recorded pending mutations read-only, without advancing maintenance.

        The submission turn records observations without maintenance. Reuse the
        commit's invalidation rules so its last edit cannot inherit an old pass.
        Pending test results still need maintenance to establish new support.
        """
        stale = _claims_staled_by_changes(
            self.active_claims(),
            records=self._claims_by_id,
            evidence_lookup=self._evidence_lookup,
            evidence_delta_ids=pending_evidence_ids,
            processed_evidence_seq=self._snapshot.state.processed_evidence_seq,
            repo_path=repo_path,
        )
        affected = self._invalidation(stale, repo_path)
        claims = tuple(affected.get(item.id, item) for item in self._snapshot.claims)
        records = {item.id: item for item in claims}
        active = _without_expired(self._snapshot.state.active_ids, records)
        state = self._snapshot.state
        coverage = _project_coverage(
            {key: value.claim_ids for key, value in state.requirement_coverage.items()},
            records,
            set(active),
            self._snapshot.conflict_notes,
            expired=_expired_links(state.requirement_coverage),
            statuses=state.requirement_status,
        )
        projected = replace(
            state,
            active_ids=active,
            requirement_coverage=coverage,
            requirement_status=_expire_statuses(state.requirement_status, coverage),
        )
        return replace(self._snapshot, claims=claims, state=self._status_view(projected, state))

    def active_claims(self) -> tuple[ClaimRecord, ...]:
        """Return active records in their stable projection order."""
        return tuple(self._claims_by_id[item] for item in self._snapshot.state.active_ids if item in self._claims_by_id)

    def get(self, record_id: str) -> ClaimRecord | None:
        """Look up any active or inactive claim by canonical ID."""
        return self._claims_by_id.get(record_id)

    def claims_for_evidence(self, evidence_ref: str) -> tuple[str, ...]:
        """Return the reverse mapping for an evidence ID."""
        return self._evidence_to_claims.get(evidence_ref, ())

    def serialize(self) -> dict[str, object]:
        """Return the complete JSON-compatible session payload."""
        return serialize_claims(self._snapshot)

    async def clear(self) -> None:
        """Reset all claim state for a fresh session."""
        async with self._lock:
            self._install(ClaimSnapshot())
            self._audit_lines = []

    async def restore(self, raw: object, *, repo_path: str = "") -> ClaimSnapshot:
        """Hydrate from ``chrys_claims`` and rebuild reverse indexes."""
        async with self._lock:
            snapshot = parse_claims(raw)
            # Reconcile derived fields against recorded evidence, including old
            # snapshots that lost failed-read dependencies. Never rewrite raw
            # Evidence, statements, historical Briefs or maintenance cursors.
            records = {item.id: item for item in snapshot.claims}
            for item in snapshot.claims:
                if (
                    item.grounding == "agent_only"
                    and item.kind == "observation"
                    and not item.assumes_external_provision
                ):
                    grounding = self._derive_grounding(
                        kind=item.kind,
                        evidence_refs=item.evidence_refs,
                        supporting_claim_ids=(),
                        records=records,
                        created_paths=frozenset(),
                        repo_path=repo_path,
                        statement=item.statement,
                    )
                    # Only migrate newly recognized check provenance; other
                    # historical provenance cannot be reconstructed here.
                    if grounding in {"self_check", "new_test", "repo_test"}:
                        records[item.id] = replace(item, grounding=grounding)
            stale = _claims_staled_by_changes(
                tuple(records[item] for item in snapshot.state.active_ids),
                records=records,
                evidence_lookup=self._evidence_lookup,
                evidence_delta_ids=frozenset(
                    f"E-{seq:03}" for seq in range(1, snapshot.state.processed_evidence_seq + 1)
                ),
                processed_evidence_seq=0,
                repo_path=repo_path,
            )
            records.update(self._invalidation(stale, repo_path, snapshot))
            # A stale Claim has expired, including one an older version kept active.
            active = _without_expired(snapshot.state.active_ids, records)
            snapshot = replace(
                snapshot,
                claims=tuple(records[item.id] for item in snapshot.claims),
                state=replace(
                    snapshot.state,
                    active_ids=active,
                    requirement_coverage=_project_coverage(
                        {key: value.claim_ids for key, value in snapshot.state.requirement_coverage.items()},
                        records,
                        set(active),
                        snapshot.conflict_notes,
                        expired=_expired_links(snapshot.state.requirement_coverage),
                        statuses=snapshot.state.requirement_status,
                    ),
                ),
            )
            self._install(replace(snapshot, state=_close_rejected_replacements(snapshot.state, records)))
            if not self.review_only:
                self.apply_pending_status_checks()
            restored_audit = await asyncio.to_thread(self._read_audit_lines)
            self._audit_lines = restored_audit or [
                json.dumps(serialize_claim(item), ensure_ascii=True) for item in snapshot.claims
            ]
            return self._snapshot

    async def append_brief_metrics(
        self,
        *,
        brief_file: str,
        step: int,
        phase: str,
        chars: int,
        active: int,
        shown: int,
        actions: tuple[str, ...],
        tensions_rendered: int,
        tensions_suppressed: int,
        weak_requirements: tuple[str, ...],
    ) -> None:
        """Append one final-render record to the session's Claim metrics log."""
        async with self._lock:
            if self._session_dir is None:
                return
            path = self._session_dir / "claims" / "brief_metrics.jsonl"
            brief_path = self._session_dir / "claims" / "briefs" / brief_file
            if not await asyncio.to_thread(brief_path.is_file):
                raise FileNotFoundError(f"Claim Brief metrics target does not exist: {brief_path}")
            lines = await asyncio.to_thread(_read_owner_only_lines, path, "Claim Brief metrics", self._artifacts)
            lines.append(
                json.dumps(
                    {
                        "brief_file": brief_file,
                        "step": max(0, step),
                        "phase": phase,
                        "chars": max(0, chars),
                        "active": max(0, active),
                        "shown": max(0, shown),
                        "actions": list(actions),
                        "tensions_rendered": max(0, tensions_rendered),
                        "tensions_suppressed": max(0, tensions_suppressed),
                        "weak_requirements": list(weak_requirements),
                    },
                    ensure_ascii=True,
                    separators=(",", ":"),
                )
            )
            await asyncio.to_thread(self._artifacts.write_text, path, "\n".join(lines) + "\n")

    async def commit(
        self,
        delta: ClaimDelta,
        *,
        phase: str,
        evidence_delta_ids: frozenset[str],
        processed_evidence_seq: int,
        processed_step: int,
        retrieved_evidence_ids: frozenset[str] = frozenset(),
        brief_renderer: Callable[[ClaimSnapshot], str] | None = None,
        append_brief: bool = True,
        requirement_ids: frozenset[str] = frozenset(),
        replace_requirement_coverage: bool = False,
        maintenance_complete: bool = True,
        repo_path: str = "",
        has_agent_statements: bool = False,
        isolate_invalid: bool = False,
        required_assessment: frozenset[str] = frozenset(),
    ) -> ClaimCommitResult:
        """Validate and atomically install one maintenance delta and its Brief.

        Retrieved IDs permit citations, not new processing: staleness, cursor advancement
        and coverage retractions still use only the fresh evidence window.
        """
        allowed_evidence_ids = evidence_delta_ids | retrieved_evidence_ids
        async with self._lock:
            previous_snapshot = self._snapshot
            previous_next_sequence = self._next_sequence
            previous_audit_length = len(self._audit_lines)
            records = dict(self._claims_by_id)
            active = list(self._snapshot.state.active_ids)
            active_set = set(active)
            changed: dict[str, ClaimRecord] = {}
            new_ids: list[str] = []
            new_claim_ids: list[str] = []
            rejected_merges = 0
            next_sequence = self._next_sequence
            created_paths = self._session_created_paths()
            rejections = [dict(row) for row in self._snapshot.state.maintenance_rejections]
            accepted_keys: set[str] = set()
            rejected_keys: set[str] = set()

            if replace_requirement_coverage:
                for row in rejections:
                    if row.get("operation") in {"requirement_coverage", "contradiction_scan"} and not row.get(
                        "resolved_revision"
                    ):
                        row["resolved_revision"] = self._snapshot.state.revision + 1
                        row["resolution"] = "contract_replaced"

            def new_claim_key(payload):
                # Evidence/digest are exactly what a corrected proposal changes.
                # Match only the same assertion and kind; no semantic guessing.
                return "new_claims:" + json.dumps(
                    {key: payload.get(key) for key in ("statement", "kind", "assumes_external_provision")},
                    sort_keys=True,
                )

            def operation_key(field, item):
                if field == "new_claims":
                    return new_claim_key(asdict(item))
                if field == "requirement_coverage":
                    return f"{field}:{item[0]}"
                if hasattr(item, "id"):
                    return f"{field}:{item.id}"
                return f"{field}:" + json.dumps(asdict(item), sort_keys=True)

            def reject(field, index, item, error):
                key = operation_key(field, item)
                rejected_keys.add(key)
                payload = json.loads(json.dumps(list(item) if field == "requirement_coverage" else asdict(item)))
                if not any(
                    row.get("key") == key and row.get("reason") == str(error) and not row.get("resolved_revision")
                    for row in rejections
                ):
                    rejections.append(
                        {
                            "key": key,
                            "operation": field,
                            "index": index,
                            "payload": payload,
                            "reason": str(error),
                            "revision": self._snapshot.state.revision + 1,
                            "evidence_ids": sorted(allowed_evidence_ids),
                            "new_claim_bindings": {f"<new:{i}>": ref for i, ref in enumerate(new_claim_ids) if ref},
                        }
                    )

            def accept(field, item):
                accepted_keys.add(operation_key(field, item))

            # Delay expiry until replacement links are validated. A suspected invalidating
            # edit must never become a citation for a successor the model retained.
            pending_expiry: dict[str, tuple[str, ...]] = {}
            stale_reasons = _claims_staled_by_changes(
                tuple(records[record_id] for record_id in active if record_id in records),
                records=records,
                evidence_lookup=self._evidence_lookup,
                evidence_delta_ids=evidence_delta_ids,
                processed_evidence_seq=self._snapshot.state.processed_evidence_seq,
                repo_path=repo_path,
            )
            for record_id, updated in self._invalidation(stale_reasons, repo_path).items():
                if updated.needs_refresh:
                    pending_expiry[record_id] = stale_reasons[record_id]
                    continue
                records[record_id] = updated
                changed[record_id] = updated

            for operation_index, item in enumerate(delta.new_claims):
                try:
                    _validate_statement(item.statement)
                    if item.kind not in CLAIM_KINDS:
                        raise ClaimCommitError(f"unknown claim kind: {item.kind}")
                    _validate_evidence_refs(item.evidence_refs, allowed_evidence_ids, required=item.kind != "stated")
                    if not item.evidence_refs and not has_agent_statements:
                        raise ClaimCommitError("statement without recorded agent text or evidence")
                    if not item.assumes_external_provision and _HARNESS_ASSUMPTION_RE.search(item.statement):
                        logger.warning(
                            "claims: external-provision sentinel matched an unflagged claim: %s",
                            item.statement.strip(),
                        )
                    record_kind: ClaimKind = (
                        "stated"
                        if item.assumes_external_provision
                        else "activity"
                        if item.kind == "observation" and _ACTIVITY_RE.match(item.statement.strip())
                        else item.kind
                    )
                    # A model's activity label must not hide a recorded failure or test result.
                    if record_kind == "activity" and any(
                        (evidence := self._evidence_lookup(ref)) is not None
                        and (evidence.outcome == "error" or evidence.kind == "test")
                        for ref in item.evidence_refs
                    ):
                        record_kind = "observation"
                    record_id = claim_id(next_sequence)
                    next_sequence += 1
                    grounding = item.grounding or self._derive_grounding(
                        kind=record_kind,
                        evidence_refs=_unique(item.evidence_refs),
                        supporting_claim_ids=(),
                        records=records,
                        created_paths=created_paths,
                        repo_path=repo_path,
                        statement=item.statement.strip(),
                    )
                    if not item.evidence_refs:
                        grounding = "agent_only"
                    if item.assumes_external_provision:
                        grounding = _weaker_grounding(grounding, "agent_only")
                    record = ClaimRecord(
                        id=record_id,
                        statement=item.statement.strip(),
                        kind=record_kind,
                        phase=phase,
                        created_step=processed_step,
                        grounding=grounding,
                        evidence_refs=_unique(item.evidence_refs),
                        evidence_digest=item.evidence_digest.strip()[:MAX_CLAIM_DIGEST_LENGTH],
                        assumes_external_provision=item.assumes_external_provision,
                        dependency_files=_verified_dependencies(item, self._evidence_lookup, repo_path),
                    )
                    pending_changes = _claims_staled_by_changes(
                        (record,),
                        records=records,
                        evidence_lookup=self._evidence_lookup,
                        evidence_delta_ids=evidence_delta_ids,
                        processed_evidence_seq=self._snapshot.state.processed_evidence_seq,
                        repo_path=repo_path,
                    )
                    pending_expiry.update(pending_changes)
                    records[record_id] = record
                    changed[record_id] = record
                    active.append(record_id)
                    active_set.add(record_id)
                    new_ids.append(record_id)
                    new_claim_ids.append(record_id)
                    accept("new_claims", item)
                except ClaimCommitError as exc:
                    if not isolate_invalid:
                        raise
                    reject("new_claims", operation_index, item, exc)
                    new_claim_ids.append("")

            for operation_index, item in enumerate(delta.augment):
                try:
                    if item.id not in active_set:
                        raise ClaimCommitError(f"augment references inactive claim: {item.id}")
                    _validate_evidence_refs(item.evidence_refs, allowed_evidence_ids, required=False)
                    current = records[item.id]
                    digest = item.evidence_digest.strip()[:MAX_CLAIM_DIGEST_LENGTH] or current.evidence_digest
                    updated = replace(
                        current,
                        evidence_refs=_unique((*current.evidence_refs, *item.evidence_refs)),
                        evidence_digest=digest,
                        # An expired Claim is never revived; later evidence makes a new Claim.
                        needs_refresh=current.needs_refresh,
                    )
                    updated = replace(
                        updated,
                        grounding=_stronger_grounding(
                            current.grounding,
                            self._derive_grounding(
                                kind=updated.kind,
                                evidence_refs=updated.evidence_refs,
                                supporting_claim_ids=updated.supporting_claim_ids,
                                records=records,
                                created_paths=created_paths,
                                repo_path=repo_path,
                                statement=updated.statement,
                            ),
                        ),
                    )
                    records[item.id] = updated
                    changed[item.id] = updated
                    accept("augment", item)
                except ClaimCommitError as exc:
                    if not isolate_invalid:
                        raise
                    reject("augment", operation_index, item, exc)

            child_to_parent: dict[str, str] = {}
            for operation_index, item in enumerate(delta.merge):
                try:
                    resolved_item = replace(
                        item,
                        supporting_claim_ids=tuple(
                            _resolve_new_ref(ref, new_claim_ids) for ref in item.supporting_claim_ids
                        ),
                    )
                    _validate_merge(resolved_item, records=records, active_set=active_set)
                    owners = {
                        key
                        for key, row in self._snapshot.state.requirement_coverage.items()
                        if any(
                            child_to_parent.get(cid, cid) in resolved_item.supporting_claim_ids for cid in row.claim_ids
                        )
                    }
                    if len(owners) > 1 or any(records[cid].current_for for cid in resolved_item.supporting_claim_ids):
                        raise ClaimCommitError(
                            "Keep findings for different requirements separate. Reuse Evidence instead."
                        )
                    supporting, inherited_refs = _merge_sources(resolved_item.supporting_claim_ids, records)
                except ClaimCommitError as exc:
                    if isolate_invalid:
                        reject("merge", operation_index, item, exc)
                    rejected_merges += 1
                    logger.info("claims: rejected merge: %s", exc)
                    continue
                selected = _unique(resolved_item.supporting_claim_ids)
                merged_grounding = self._derive_grounding(
                    kind="observation",
                    evidence_refs=inherited_refs,
                    supporting_claim_ids=supporting,
                    records=records,
                    created_paths=created_paths,
                    repo_path=repo_path,
                    statement=item.statement.strip(),
                )
                if any(records[child].grounding == "self_check" for child in supporting if child in records):
                    merged_grounding = _weaker_grounding(merged_grounding, "self_check")
                elif any(records[child].grounding == "new_test" for child in supporting if child in records):
                    merged_grounding = _weaker_grounding(merged_grounding, "new_test")
                record_id = claim_id(next_sequence)
                next_sequence += 1
                record = ClaimRecord(
                    id=record_id,
                    statement=item.statement.strip(),
                    kind="observation",
                    phase=phase,
                    created_step=processed_step,
                    grounding=merged_grounding,
                    needs_refresh=any(records[cid].needs_refresh for cid in (*selected, *supporting)),
                    evidence_refs=inherited_refs,
                    supporting_claim_ids=supporting,
                    conflicts_with=_unique(
                        tuple(
                            conflict
                            for child_id in selected
                            for conflict in records[child_id].conflicts_with
                            if conflict not in supporting
                        )
                    ),
                )
                inherited = _unique(
                    tuple(ref for cid in (*selected, *supporting) for ref in pending_expiry.get(cid, ()))
                )
                if inherited:
                    pending_expiry[record_id] = inherited
                records[record_id] = record
                changed[record_id] = record
                active = [value for value in active if value not in selected]
                active_set.difference_update(selected)
                active.append(record_id)
                active_set.add(record_id)
                new_ids.append(record_id)
                # Flatten prior remaps when several merges happen in the same delta.
                child_to_parent = {
                    key: record_id if value in selected else value for key, value in child_to_parent.items()
                }
                child_to_parent.update(dict.fromkeys((*selected, *supporting), record_id))
                accept("merge", item)

            notes = list(self._snapshot.conflict_notes)
            if replace_requirement_coverage:
                # R/K IDs are scoped to the replaced contract. Archive notes in
                # prior revisions, but never attach them to a reused R1/K1.
                # Claim-to-claim tensions remain valid and are retained.
                notes = [entry for entry in notes if all(parse_claim_id(ref) is not None for ref in entry[:2])]
            if child_to_parent:
                for record_id in tuple(active):
                    current = records[record_id]
                    transferred = _unique(tuple(child_to_parent.get(value, value) for value in current.conflicts_with))
                    transferred = tuple(value for value in transferred if value != record_id and value in active_set)
                    if transferred != current.conflicts_with:
                        updated = replace(current, conflicts_with=transferred)
                        records[record_id] = updated
                        changed[record_id] = updated
                transferred_notes: list[tuple[str, str, str]] = []
                for a, b, note in notes:
                    resolved_a, resolved_b = child_to_parent.get(a, a), child_to_parent.get(b, b)
                    if resolved_a != resolved_b and _conflict_note_is_live(
                        resolved_a,
                        resolved_b,
                        note,
                        active_set=active_set,
                        known_claim_ids=set(records),
                    ):
                        folded_markers = tuple(
                            f"(counterpart folded into {resolved})"
                            for original, resolved in ((a, resolved_a), (b, resolved_b))
                            if original != resolved
                        )
                        transferred_note = " ".join((note, *folded_markers)).strip()[:200]
                        entry = (resolved_a, resolved_b, transferred_note)
                        if entry not in transferred_notes:
                            transferred_notes.append(entry)
                notes = transferred_notes

            deactivated: set[str] = set()
            candidates = []
            for operation_index, item in enumerate(delta.deactivate):
                try:
                    if item.id not in records:
                        raise ClaimCommitError(f"deactivate references unknown claim: {item.id}")
                    parent_ids = {
                        record_id for record_id in active_set if item.id in records[record_id].supporting_claim_ids
                    }
                    if item.id not in active_set and not parent_ids:
                        raise ClaimCommitError(f"deactivate references inactive claim: {item.id}")
                    if item.reason_kind not in {"agent_corrected", "user_corrected", "state_changed"}:
                        raise ClaimCommitError(f"invalid deactivation reason: {item.reason_kind}")
                    _validate_evidence_refs(item.evidence_refs, allowed_evidence_ids, required=True)
                    superseded_by = _resolve_new_ref(item.superseded_by, new_claim_ids) if item.superseded_by else ""
                    superseded_by = child_to_parent.get(superseded_by, superseded_by)
                    if superseded_by and superseded_by not in active_set:
                        raise ClaimCommitError(f"superseding claim is inactive: {superseded_by}")
                    if superseded_by == item.id:
                        raise ClaimCommitError("a claim cannot supersede itself")
                    if item.reason_kind == "state_changed" and not superseded_by:
                        raise ClaimCommitError("state change requires a replacement claim")
                    if any(other.id == item.id for _, other, _, _ in candidates):
                        raise ClaimCommitError(f"duplicate deactivation: {item.id}")
                    candidates.append((operation_index, item, superseded_by, parent_ids))
                except ClaimCommitError as exc:
                    if not isolate_invalid:
                        raise
                    reject("deactivate", operation_index, item, exc)

            # Validate cross-operation dependencies before mutating any Claim.
            while True:
                deactivated = {item.id for _, item, _, _ in candidates}
                previous = set()
                while previous != deactivated:
                    previous = set(deactivated)
                    deactivated.update(
                        record_id
                        for record_id in active_set
                        if any(child in deactivated for child in records[record_id].supporting_claim_ids)
                    )
                invalid = [entry for entry in candidates if entry[2] and entry[2] in deactivated]
                if not invalid:
                    break
                if not isolate_invalid:
                    raise ClaimCommitError("state change replacement must remain active")
                for index, item, _, _ in invalid:
                    reject("deactivate", index, item, "state change replacement must remain active")
                candidates = [entry for entry in candidates if entry not in invalid]
            # The model decides which state survived the changes in this evidence window.
            # Future edits still invalidate it, including after checkpoint restore.
            replacements = {ref for _, item, ref, _ in candidates if item.reason_kind == "state_changed"}
            for cid in replacements:
                pending_expiry.pop(cid, None)
                records[cid] = changed[cid] = replace(records[cid], replacement_through=processed_evidence_seq)
            for cid, refs in pending_expiry.items():
                current = records[cid]
                records[cid] = changed[cid] = replace(
                    current, needs_refresh=True, evidence_refs=_unique((*current.evidence_refs, *refs))
                )
            for _, item, superseded_by, _ in candidates:
                updated = replace(
                    records[item.id],
                    evidence_refs=_unique((*records[item.id].evidence_refs, *item.evidence_refs)),
                    superseded_by=superseded_by,
                )
                records[item.id] = updated
                changed[item.id] = updated
                accept("deactivate", item)
            active = [value for value in active if value not in deactivated]
            active_set.difference_update(deactivated)

            resolved_conflicts: list[ClaimConflict] = []
            for operation_index, item in enumerate(delta.conflicts):
                try:
                    a = _resolve_new_ref(item.a, new_claim_ids)
                    b = _resolve_new_ref(item.b, new_claim_ids)
                    a, b = child_to_parent.get(a, a), child_to_parent.get(b, b)
                    if a == b or a not in active_set or b not in active_set:
                        raise ClaimCommitError(f"conflict must reference two active claims: {a}, {b}")
                    older = min((a, b), key=lambda ref: parse_claim_id(ref) or 0)
                    if older in replacements and not (a in new_ids and b in new_ids):
                        raise ClaimCommitError(f"conflict would deactivate a replacement: {older}")
                    resolved_conflicts.append(ClaimConflict(a=a, b=b, note=item.note.strip()[:200]))
                    accept("conflicts", item)
                except ClaimCommitError as exc:
                    if not isolate_invalid:
                        raise
                    reject("conflicts", operation_index, item, exc)

            for item in resolved_conflicts:
                # A conflict with an older Claim expires the older one; the newer one stays.
                # Two Claims made in this same commit are both new: keep both and the tension.
                if not (item.a in new_ids and item.b in new_ids):
                    older, newer = sorted((item.a, item.b), key=lambda ref: parse_claim_id(ref) or 0)
                    if older in active_set and newer in active_set:
                        updated = replace(records[older], superseded_by=newer)
                        records[older] = updated
                        changed[older] = updated
                        active = [value for value in active if value != older]
                        active_set.discard(older)
                    continue
                for left, right in ((item.a, item.b), (item.b, item.a)):
                    current = records[left]
                    updated = replace(current, conflicts_with=_unique((*current.conflicts_with, right)))
                    records[left] = updated
                    changed[left] = updated
                if item.note:
                    notes = [entry for entry in notes if frozenset(entry[:2]) != frozenset((item.a, item.b))]
                    notes.append((item.a, item.b, item.note))

            # The scan is a secondary diagnostic: an unusable row is dropped so
            # that one bad reference cannot discard the claims, merges and
            # requirement coverage carried by the same maintenance window.  A
            # row that would silently clear a recorded tension is dropped too,
            # which leaves the tension standing.
            for item in delta.contradiction_scan:
                requirement_id = item.requirement_id
                if requirement_id not in requirement_ids:
                    logger.warning("claims: dropped contradiction row for unknown requirement %s", requirement_id)
                    continue
                if not item.claim_id:
                    continue
                try:
                    record_id = _resolve_new_ref(item.claim_id, new_claim_ids)
                    record_id = child_to_parent.get(record_id, record_id)
                except ClaimCommitError as exc:
                    if not isolate_invalid:
                        raise
                    reject("contradiction_scan", 0, item, exc)
                    continue
                if record_id not in active_set:
                    logger.warning(
                        "claims: dropped contradiction row for %s referencing inactive claim %s",
                        requirement_id,
                        record_id,
                    )
                    continue
                record = records[record_id]
                grounded = record.grounding in {"repo", "new_test", "repo_test"}
                # A decision or the agent's own observation can contradict the
                # contract without repository support. Record the tension, never
                # promote it to a fact or let an unsupported claim resolve one.
                ungrounded_conflict = record.kind != "activity" and item.verdict == "conflict"
                if record.needs_refresh or record.superseded_by or not (grounded or ungrounded_conflict):
                    logger.warning(
                        "claims: dropped contradiction row for %s referencing ineligible claim %s",
                        requirement_id,
                        record_id,
                    )
                    continue
                pair = frozenset((requirement_id, record_id))
                previous_note = next((note for a, b, note in notes if frozenset((a, b)) == pair), "")
                unreasoned_resolution = (
                    item.verdict == "compatible"
                    and previous_note
                    and not previous_note.startswith("resolved: ")
                    and not item.resolution.strip()
                )
                if unreasoned_resolution:
                    logger.warning(
                        "claims: kept unresolved tension %s ↔ %s; the scan gave no resolution reason",
                        requirement_id,
                        record_id,
                    )
                    continue
                notes = [entry for entry in notes if frozenset(entry[:2]) != pair]
                if item.verdict == "conflict":
                    notes.append(
                        (
                            requirement_id,
                            record_id,
                            _requirement_conflict_note(item.requirement_excerpt, item.claim_excerpt),
                        )
                    )
                elif item.verdict == "compatible" and previous_note and not previous_note.startswith("resolved: "):
                    notes.append((requirement_id, record_id, f"resolved: {item.resolution.strip()[:190]}"))
                elif previous_note:
                    notes.append((requirement_id, record_id, previous_note))

            # A stale Claim expires here and never returns to the active set. A link the
            # model makes to it in this window still records it as an expired link.
            expired_now = {value for value in active if value in records and records[value].needs_refresh}
            active = [value for value in active if value not in expired_now]
            active_set.difference_update(expired_now)

            # Merges and corrections both remove records from the active
            # projection.  Conflict edges may only connect records that
            # remain active, regardless of which operation removed one.
            for record_id in records:
                current = records[record_id]
                kept = (
                    tuple(value for value in current.conflicts_with if value in active_set)
                    if record_id in active_set
                    else ()
                )
                if kept != current.conflicts_with:
                    updated = replace(current, conflicts_with=kept)
                    records[record_id] = updated
                    changed[record_id] = updated
            notes = [
                entry
                for entry in notes
                if _conflict_note_is_live(
                    *entry,
                    active_set=active_set,
                    known_claim_ids=set(records),
                )
            ]

            # A requirement drops its links to expired Claims (the projection below remembers
            # the stale ones) and gains a new Claim only when this window links it. A merge is
            # the one exception: the merged Claim is its sources combined, and a fold window
            # emits no links, so their links move to it.
            coverage_ids = {
                requirement_id: _unique(
                    tuple(child_to_parent.get(item, item) for item in requirement_coverage.claim_ids)
                )
                for requirement_id, requirement_coverage in self._snapshot.state.requirement_coverage.items()
            }
            expired_links = _expired_links(self._snapshot.state.requirement_coverage)
            if replace_requirement_coverage:
                coverage_ids = dict.fromkeys(sorted(requirement_ids, key=_requirement_sort_key), ())
                expired_links = {}
            # Model proposals are additions, never implicit retractions. An empty
            # row records assessment only for a previously unassessed requirement.
            # Full replacement is reserved for explicit trusted Store callers;
            # model maintenance (including phase-end) never requests it.
            added_pairs = set()
            seen_coverage: set[str] = set()
            for index, (requirement_id, covered_by) in enumerate(delta.requirement_coverage):
                row = (requirement_id, covered_by)
                try:
                    if requirement_id not in requirement_ids:
                        raise ClaimCommitError(f"unknown requirement coverage id: {requirement_id}")
                    if requirement_id in seen_coverage:
                        raise ClaimCommitError(f"duplicate requirement coverage row: {requirement_id}")
                    seen_coverage.add(requirement_id)
                    resolved = _unique(tuple(_resolve_new_ref(value, new_claim_ids) for value in covered_by))
                    resolved = _unique(tuple(child_to_parent.get(value, value) for value in resolved))
                    if any(record_id not in active_set and record_id not in expired_now for record_id in resolved):
                        raise ClaimCommitError(f"coverage references inactive claims: {covered_by}")
                except ClaimCommitError as exc:
                    if isolate_invalid:
                        reject("requirement_coverage", index, row, exc)
                    logger.info("claims: ignored invalid coverage for %s: %s", requirement_id, exc)
                    continue
                # Sharing establishes relevance only. Stale slices cannot be linked back by the model.
                if any(records[cid].current_for and requirement_id not in records[cid].current_for for cid in resolved):
                    reason = "Expired evidence for this requirement; cite a new observation."
                    if isolate_invalid:
                        reject("requirement_coverage", index, row, reason)
                        continue
                    raise ClaimCommitError(reason)
                coverage_ids[requirement_id] = _unique((*coverage_ids.get(requirement_id, ()), *resolved))
                added_pairs.update((requirement_id, value) for value in resolved)
                accept("requirement_coverage", row)
            for requirement_id in sorted(required_assessment - seen_coverage):
                reject("requirement_coverage", -1, (requirement_id, ()), "missing current requirement assessment")
            coverage_ids, retracted = retract_links(
                coverage_ids,
                delta.coverage_retractions,
                requirement_ids=requirement_ids,
                evidence_ids=evidence_delta_ids,
                added_pairs=added_pairs,
            )
            # A changed contract starts with no prior judgments.
            statuses = (
                {}
                if replace_requirement_coverage
                else {
                    requirement_id: record
                    for requirement_id, record in self._snapshot.state.requirement_status.items()
                    if not requirement_ids or requirement_id in requirement_ids
                }
            )
            # An earlier window may have invalidated support before a later rerun restored links.
            for key, lost in previous_snapshot.state.pending_status_checks.items():
                if lost and key in statuses:
                    statuses[key] = replace(statuses[key], expired=True)
            # A new check can fill an open gap without invalidating the prior partial result.
            # A new contradiction or failing test must never leave a green verdict in place.
            last_edit = max(
                (
                    row.sequence
                    for ref in evidence_delta_ids
                    if (row := self._evidence_lookup(ref)) and row.may_have_changed_files
                ),
                default=0,
            )
            unlinked = active_set.intersection(new_ids).difference(*coverage_ids.values())
            previous_notes = set(self._snapshot.conflict_notes)
            for identity, status in statuses.items():
                if status.expired:
                    continue
                linked = coverage_ids.get(identity, ())
                # A merge preserves its child evidence. A correction does not.
                inherited = _unique(tuple(child_to_parent.get(cid, cid) for cid in status.claim_ids))
                if inherited != status.claim_ids:
                    status = statuses[identity] = replace(status, claim_ids=inherited)
                previous = self._snapshot.state.requirement_coverage.get(identity, RequirementCoverage()).claim_ids
                additions = {
                    ref
                    for cid in linked
                    if cid in active_set
                    for ref in records[cid].evidence_refs
                    if cid not in previous or ref not in self._claims_by_id[cid].evidence_refs
                }
                conflict = any(
                    identity in (a, b) and not note.startswith("resolved: ") and (a, b, note) not in previous_notes
                    for a, b, note in notes
                )
                conflict |= any(
                    records[cid].conflicts_with
                    and (cid not in previous or records[cid].conflicts_with != self._claims_by_id[cid].conflicts_with)
                    for cid in linked
                    if cid in active_set
                )
                latest = max((parse_evidence_id(ref) or 0 for ref in status.evidence_refs), default=0)
                fresh = [item for ref in additions if (item := self._evidence_lookup(ref)) and item.sequence > latest]
                direct_change = any(
                    (row := self._evidence_lookup(ref)) and row.kind == "change" for ref in status.evidence_refs
                )
                # Without a narrower dependency, a verdict covers the reviewed snapshot.
                if conflict or ((direct_change or not status.evidence_refs) and last_edit > latest):
                    statuses[identity] = replace(status, expired=True)
                # Updated support can confirm or contradict any verdict. Only the reviewer decides which.
                elif fresh or set(linked) - set(previous) or (status.status != "met" and (last_edit or unlinked)):
                    statuses[identity] = replace(status, needs_assessment=True)
            coverage = _project_coverage(
                coverage_ids, records, active_set, tuple(notes), expired=expired_links, statuses=statuses
            )
            statuses = _expire_statuses(statuses, coverage)
            weak_requirement_since: dict[str, int] = {}
            # Remember even requirements the model omitted, without fabricating
            # an assessed coverage row. Full replacement may remove old task IDs.
            previous_since = {} if replace_requirement_coverage else self._snapshot.state.weak_requirement_since
            tracked_requirements = coverage.keys() | requirement_ids | previous_since.keys()
            for requirement_id in sorted(tracked_requirements, key=_requirement_sort_key):
                if is_weak_coverage(coverage.get(requirement_id), records):
                    weak_requirement_since[requirement_id] = self._snapshot.state.weak_requirement_since.get(
                        requirement_id, processed_step
                    )

            for row in rejections:
                # Legacy rejection keys included the invalid evidence refs.
                # Preserve the audit key; normalize only for repair matching.
                key = (
                    new_claim_key(row["payload"])
                    if row.get("operation") == "new_claims" and isinstance(row.get("payload"), dict)
                    else row.get("key")
                )
                if key in accepted_keys - rejected_keys and not row.get("resolved_revision"):
                    row["resolved_revision"] = self._snapshot.state.revision + 1
                    row["resolution"] = "validated_corrected_operation"
            pending_rejections = any(not row.get("resolved_revision") for row in rejections)

            # Keep quoted open conditions independently of Claim lifecycle. A later
            # summary, stale Claim or omitted comparison is not a resolution.
            checks = (
                {}
                if replace_requirement_coverage
                else {
                    (c.requirement_id, c.claim_id, c.requirement_text, c.claim_statement): c
                    for c in self._snapshot.state.requirement_checks
                }
            )
            for check in delta.requirement_checks:
                key = check.requirement_id, check.claim_id, check.requirement_text, check.claim_statement
                previous = checks.get(key)
                # Timestamp new questions at this commit, never at the older pair's check.
                question_sequences = dict(previous.question_sequences) if previous else {}
                if previous:
                    for _, question in previous.questions:
                        question_sequences.setdefault(question, previous.checked_sequence)
                for _, question in check.questions:
                    question_sequences.setdefault(question, processed_evidence_seq)
                check = replace(check, question_sequences=tuple(question_sequences.items()))
                if previous:
                    check = replace(
                        check,
                        items=tuple(dict.fromkeys((*previous.items, *check.items))),
                        checked_sequence=previous.checked_sequence,
                        resolutions=tuple(dict.fromkeys((*previous.resolutions, *check.resolutions))),
                        questions=tuple(dict.fromkeys((*previous.questions, *check.questions))),
                        question_resolutions=tuple(
                            dict.fromkeys((*previous.question_resolutions, *check.question_resolutions))
                        ),
                    )
                elif not check.checked_sequence:
                    check = replace(check, checked_sequence=processed_evidence_seq)
                checks[key] = check
            checks = tuple(c for c in checks.values() if not requirement_ids or c.requirement_id in requirement_ids)[
                -MAX_CLAIMS:
            ]

            state = ClaimState(
                revision=self._snapshot.state.revision + 1,
                active_ids=tuple(active),
                processed_evidence_seq=processed_evidence_seq,
                processed_step=processed_step,
                # External result commits also use this transaction,
                # so only the explicit scheduling path may advance the model-
                # call cooldown.  Preserve its independently persisted cursor.
                last_maintenance_attempt_step=self._snapshot.state.last_maintenance_attempt_step,
                last_brief_step=self._snapshot.state.last_brief_step,
                last_maintenance_ok=not pending_rejections,
                last_maintenance_error="partial_delta" if pending_rejections else "",
                maintenance_rejections=tuple(rejections),
                maintenance_degraded_after_step=(
                    None
                    if brief_renderer is not None and append_brief and maintenance_complete
                    else self._snapshot.state.maintenance_degraded_after_step
                ),
                requirement_coverage=coverage,
                weak_requirement_since=weak_requirement_since,
                requirement_checks=checks,
                requirement_status=statuses,
            )
            state = _close_rejected_replacements(state, records)
            ordered = tuple(sorted(records.values(), key=lambda record: parse_claim_id(record.id) or 0))
            snapshot = ClaimSnapshot(
                state=state,
                claims=ordered,
                conflict_notes=tuple(notes),
                latest_brief=self._snapshot.latest_brief,
            )
            if (
                maintenance_complete
                and not replace_requirement_coverage
                and evidence_delta_ids
                and any(row.expired and row.about == "behaviour" for row in statuses.values())
            ):
                snapshot = await self._renew_before_publish(snapshot, retracted)
            if self.review_only:
                snapshot = replace(snapshot, state=self._status_view(snapshot.state, previous_snapshot.state))
            persist_brief = brief_renderer is not None and append_brief
            if brief_renderer is not None:
                rendered_brief = brief_renderer(snapshot)
                snapshot = replace(
                    snapshot,
                    state=(
                        replace(
                            snapshot.state,
                            last_brief_step=processed_step,
                        )
                        if append_brief
                        else snapshot.state
                    ),
                    latest_brief=rendered_brief,
                )
            self._next_sequence = next_sequence
            self._snapshot = snapshot
            self._claims_by_id = records
            self._rebuild_reverse_index()
            self._audit_lines.extend(json.dumps(serialize_claim(item), ensure_ascii=True) for item in changed.values())
            try:
                await self._persist_audit(brief=persist_brief)
            except OSError:
                self._install(previous_snapshot)
                self._next_sequence = previous_next_sequence
                del self._audit_lines[previous_audit_length:]
                raise
            for item in retracted:
                logger.info(
                    "claims: coverage retracted rev=%s %s/%s evidence=%s reason=%s",
                    state.revision,
                    item.requirement_id,
                    item.claim_id,
                    ",".join(item.evidence_refs),
                    item.reason,
                )
            return ClaimCommitResult(
                snapshot=self._snapshot,
                new_ids=tuple(new_ids),
                rejected_merges=rejected_merges,
            )

    async def mark_maintenance_attempt(self, step: int) -> ClaimSnapshot:
        """Durably advance the model-call cooldown without consuming evidence."""
        step = max(0, step)
        async with self._lock:
            previous = self._snapshot
            if step <= previous.state.last_maintenance_attempt_step:
                return previous
            self._snapshot = replace(
                previous,
                state=replace(previous.state, last_maintenance_attempt_step=step),
            )
            try:
                await self._persist_audit()
            except OSError:
                self._snapshot = previous
                raise
            return self._snapshot

    async def record_requirement_status(
        self, proposed: dict[str, RequirementStatus], *, repo_path: str = ""
    ) -> dict[str, str]:
        """Record model verdicts and attach usable references for inspection and later changes."""
        async with self._lock:
            previous = self._snapshot
            coverage = dict(previous.state.requirement_coverage)
            statuses = dict(previous.state.requirement_status)
            accepted = {}
            active = {
                c.id: c
                for c in self.active_claims()
                if not c.needs_refresh and not c.superseded_by and not c.assumes_external_provision
            }
            conflicts = _requirement_conflicts(previous.conflict_notes, set(active))
            for key, record in proposed.items():
                linked = coverage.get(key, RequirementCoverage())
                # An unusable link must not cause the new verdict to expire on projection.
                cited = tuple(
                    cid
                    for cid in record.claim_ids
                    if cid in active
                    and (not active[cid].current_for or key in active[cid].current_for)
                    and (key, cid) not in conflicts
                )
                refs = _unique(
                    (
                        *record.evidence_refs,
                        *(ref for cid in cited for ref in self.assessment_refs(active[cid], repo_path)),
                    )
                )
                coverage[key] = replace(linked, claim_ids=_unique((*linked.claim_ids, *cited)))
                statuses[key] = replace(record, claim_ids=cited, evidence_refs=refs)
                accepted[key] = record.status
            if not accepted:
                return {}
            self._install(
                replace(
                    previous, state=replace(previous.state, requirement_status=statuses, requirement_coverage=coverage)
                )
            )
            try:
                await self._persist_audit()
            except OSError:
                self._install(previous)
                raise
            return accepted

    def _derive_grounding(
        self,
        *,
        kind: ClaimKind,
        evidence_refs: tuple[str, ...],
        supporting_claim_ids: tuple[str, ...],
        records: dict[str, ClaimRecord],
        created_paths: frozenset[str],
        repo_path: str,
        statement: str,
    ) -> ClaimGrounding:
        candidates: list[ClaimGrounding] = [records[item].grounding for item in supporting_claim_ids if item in records]
        statement_tokens = _statement_evidence_tokens(statement)
        for evidence_ref in evidence_refs:
            evidence = self._evidence_lookup(evidence_ref)
            if evidence is None:
                continue
            if evidence.kind == "change":
                continue
            evidence_paths = (*evidence.files, evidence.target)
            has_shell_action = evidence.tool_kind == KIND_SHELL
            if has_shell_action and evidence.action_class in {"reproduce", "self_script"}:
                # This labels the source of an observation, not success. Keep
                # exit status/output and failed-check history intact even for
                # scanners that return nonzero when they find an issue.
                candidates.append("self_check")
                continue
            if (
                has_shell_action
                and evidence.kind == "test"
                and contains_test_attempt(evidence.action_input or evidence.target)
                and not is_test_command(evidence.target)
                and not _recorded_test_pipeline(evidence)
            ):
                # Attempt-only pipelines cannot become test support, including
                # when their named paths happen to be candidate-authored tests.
                continue
            is_legacy = not evidence.tool_kind and not evidence.action_class
            is_self_script = (has_shell_action and evidence.action_class == "self_script") or (
                is_legacy and evidence.summary.startswith("self-script:")
            )
            is_new_test = (
                (has_shell_action and evidence.action_class == "new_test")
                or (is_legacy and evidence.summary.startswith("new-test:"))
                or any(_path_matches_created(path, created_paths, repo_path) for path in evidence_paths if path)
            )
            if is_self_script and evidence.kind == "test":
                candidates.append("self_check")
                continue
            if is_new_test and evidence.kind == "test":
                candidates.append("new_test")
                continue
            if any(
                _normalized_path(path, repo_path) == _normalized_path(document, repo_path)
                for path in evidence_paths
                if path
                for document in self.task_documents
            ):
                candidates.append("issue")
                continue
            if evidence.kind == "test" and _is_repository_test(evidence):
                candidates.append("repo_test")
                continue
            if (
                evidence.kind == "observation"
                and evidence.files
                and all(
                    _is_repo_path(path, repo_path) and not _path_matches_created(path, created_paths, repo_path)
                    for path in evidence.files
                )
                and (kind != "stated" or _evidence_matches_statement(evidence, statement_tokens))
            ):
                candidates.append("repo")
                continue
            if (
                evidence.kind == "observation"
                and not evidence.files
                and is_read_only_command(evidence.target)
                and _command_targets_repo(evidence.target, repo_path)
            ):
                candidates.append("repo")
        return max(candidates, key=_GROUNDING_PRIORITY.__getitem__, default="agent_only")

    async def mark_maintenance_failed(
        self,
        *,
        skip_window: bool,
        processed_evidence_seq: int,
        processed_step: int,
        error: str = "maintenance_failed",
    ) -> ClaimSnapshot:
        """Record failure without acknowledging evidence. Legacy skip requests are ignored."""
        async with self._lock:
            previous = self._snapshot
            degraded_after_step = self._snapshot.state.maintenance_degraded_after_step
            if degraded_after_step is None:
                degraded_after_step = self._snapshot.state.processed_step
            state = replace(
                self._snapshot.state,
                last_maintenance_ok=False,
                maintenance_degraded_after_step=degraded_after_step,
                last_maintenance_error=error[:200],
            )
            self._snapshot = replace(self._snapshot, state=state)
            try:
                await self._persist_audit()
            except OSError:
                self._snapshot = previous
                raise
            return self._snapshot

    def _install(self, snapshot: ClaimSnapshot) -> None:
        self._claims_by_id = {item.id: item for item in snapshot.claims}
        active = set(snapshot.state.active_ids)
        coverage = _project_coverage(
            {key: value.claim_ids for key, value in snapshot.state.requirement_coverage.items()},
            self._claims_by_id,
            active,
            snapshot.conflict_notes,
            expired=_expired_links(snapshot.state.requirement_coverage),
            statuses=snapshot.state.requirement_status,
        )
        weak_requirement_since = {
            requirement_id: snapshot.state.weak_requirement_since.get(requirement_id, snapshot.state.processed_step)
            for requirement_id in coverage.keys() | snapshot.state.weak_requirement_since.keys()
            if is_weak_coverage(coverage.get(requirement_id), self._claims_by_id)
        }
        state = replace(
            snapshot.state,
            requirement_coverage=coverage,
            weak_requirement_since=weak_requirement_since,
            requirement_status=_expire_statuses(snapshot.state.requirement_status, coverage),
        )
        self._snapshot = replace(snapshot, state=self._status_view(state, snapshot.state))
        self._next_sequence = max((parse_claim_id(item.id) or 0 for item in snapshot.claims), default=0) + 1
        self._rebuild_reverse_index()

    def _rebuild_reverse_index(self) -> None:
        mapping: dict[str, list[str]] = {}
        for item in self._claims_by_id.values():
            for ref in item.evidence_refs:
                mapping.setdefault(ref, []).append(item.id)
        self._evidence_to_claims = {key: tuple(value) for key, value in mapping.items()}

    def _read_audit_lines(self) -> list[str]:
        if self._session_dir is None:
            return []
        path = self._session_dir / "claims" / "claims.jsonl"
        return _read_owner_only_lines(path, "Claim audit log", self._artifacts)

    async def _persist_audit(self, *, brief: bool = False) -> None:
        # Once a transaction starts writing, cancellation waits for its commit
        # marker; neither live nor saved cursors may get ahead of persistence.
        task = asyncio.create_task(self._write_audit(brief=brief))
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            await task
            raise

    async def _write_audit(self, *, brief: bool = False) -> None:
        if self._session_dir is None:
            return
        claims_dir = self._session_dir / "claims"
        state_payload = json.dumps(serialize_claims(self._snapshot), indent=2, ensure_ascii=True)
        log_payload = "\n".join(self._audit_lines)
        if log_payload:
            log_payload += "\n"
        await asyncio.to_thread(self._artifacts.write_text, claims_dir / "claims.jsonl", log_payload)
        if brief and self._snapshot.state.revision > 0:
            path = claims_dir / "briefs" / brief_filename(self._snapshot.state.revision)
            await asyncio.to_thread(self._artifacts.write_text, path, self._snapshot.latest_brief)
        # ``state.json`` is the audit directory's commit marker.  It is
        # deliberately replaced after the append-log and optional Brief.
        await asyncio.to_thread(self._artifacts.write_text, claims_dir / "state.json", state_payload)


def _read_owner_only_lines(path: Path, label: str, artifacts: SessionArtifactStore) -> list[str]:
    try:
        with artifacts.open_verified_binary(path) as file:
            payload = file.read().decode("utf-8")
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return []
        logger.warning("Ignoring unreadable %s at %s", label, path, exc_info=True)
        return []
    except UnicodeError:
        logger.warning("Ignoring undecodable %s at %s", label, path, exc_info=True)
        return []
    return [line for line in payload.splitlines() if line.strip()]


def _validate_statement(statement: str) -> None:
    if not statement.strip():
        raise ClaimCommitError("claim statement is empty")
    if len(statement.strip()) > MAX_CLAIM_STATEMENT_LENGTH:
        raise ClaimCommitError("claim statement exceeds the configured limit")


def _validate_merge(
    item: ClaimMerge,
    *,
    records: dict[str, ClaimRecord],
    active_set: set[str],
) -> None:
    _validate_statement(item.statement)
    supporting = _unique(item.supporting_claim_ids)
    if len(supporting) < 2:
        raise ClaimCommitError("merge requires at least two distinct supporting claims")
    if any(record_id not in active_set for record_id in supporting):
        raise ClaimCommitError("merge references an inactive claim")
    if any(other in supporting for record_id in supporting for other in records[record_id].conflicts_with):
        raise ClaimCommitError("merge would fold a recorded conflict into one claim")
    if any(records[record_id].kind != "observation" for record_id in supporting):
        raise ClaimCommitError("merge requires observations; preserve agent-stated assumptions separately")
    old_length = sum(len(records[record_id].statement) for record_id in supporting)
    if len(item.statement.strip()) >= old_length:
        raise ClaimCommitError("merge does not reduce the rendered claim length")


def _merge_sources(ids: tuple[str, ...], records: dict[str, ClaimRecord]) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Flatten lineage while retaining evidence added directly to earlier summaries."""
    leaves: list[str] = []
    refs: list[str] = []
    visited: set[str] = set()
    visiting: set[str] = set()

    def visit(identity: str) -> None:
        if identity in visiting:
            raise ClaimCommitError("merge lineage contains a cycle")
        if identity in visited:
            return
        if identity not in records:
            raise ClaimCommitError(f"merge lineage references unknown claim: {identity}")
        visiting.add(identity)
        claim = records[identity]
        refs.extend(claim.evidence_refs)
        if claim.supporting_claim_ids:
            for child in claim.supporting_claim_ids:
                visit(child)
        else:
            leaves.append(identity)
        visiting.remove(identity)
        visited.add(identity)

    for identity in ids:
        visit(identity)
    return _unique(tuple(leaves)), _unique(tuple(refs))


def _validate_evidence_refs(refs: tuple[str, ...], allowed: frozenset[str], *, required: bool) -> None:
    if required and not refs:
        raise ClaimCommitError("claim requires evidence references")
    unknown = set(refs) - allowed
    if unknown:
        raise ClaimCommitError(f"evidence references are outside this maintenance window: {sorted(unknown)}")


def _unique(values: tuple[str, ...]) -> tuple[str, ...]:
    return tuple(dict.fromkeys(values))


def _resolve_new_ref(value: str, new_ids: list[str]) -> str:
    if not value.startswith("<new:") or not value.endswith(">"):
        return value
    try:
        index = int(value[5:-1])
    except ValueError as exc:
        raise ClaimCommitError(f"invalid new-claim reference: {value}") from exc
    if index < 0 or index >= len(new_ids):
        raise ClaimCommitError(f"new-claim reference is out of range: {value}")
    if not new_ids[index]:
        raise ClaimCommitError(f"new-claim reference was rejected: {value}")
    return new_ids[index]


def _statement_evidence_tokens(statement: str) -> tuple[str, ...]:
    values = re.findall(r"`([^`]+)`|\b([\w./-]+\.py)\b", statement)
    return _unique(tuple((quoted or path).lower() for quoted, path in values if quoted or path))


def _evidence_matches_statement(evidence: EvidenceRecord, tokens: tuple[str, ...]) -> bool:
    if not tokens:
        return False
    haystack = "\n".join((evidence.target, evidence.excerpt, *evidence.files)).lower()
    return any(token in haystack for token in tokens)


def _path_matches_created(path: str, created_paths: frozenset[str], repo_path: str) -> bool:
    candidate = _normalized_path(path, repo_path)
    return any(candidate == _normalized_path(created, repo_path) for created in created_paths)


def _normalized_path(path: str, repo_path: str) -> Path:
    candidate = Path(path)
    if not repo_path:
        return candidate
    if not candidate.is_absolute() and repo_path:
        candidate = Path(repo_path) / candidate
    try:
        return candidate.resolve(strict=False)
    except OSError:
        return candidate


def _is_repo_path(path: str, repo_path: str) -> bool:
    if not path:
        return False
    candidate = _normalized_path(path, repo_path)
    if not repo_path:
        return not candidate.is_absolute()
    try:
        root = Path(repo_path).resolve(strict=False)
        candidate.relative_to(root)
    except OSError, ValueError:
        return False
    return True


def _recorded_test_pipeline(evidence: EvidenceRecord) -> bool:
    # record_observation persists test/new_test only after establishing
    # pipefail + zero status for a supported pipeline. Reuse that provenance;
    # a target-only reparse would throw it away. Never grant it to old 'other'
    # attempts, status-masking tails or a nonzero/unknown shell result.
    return (
        evidence.tool_kind == KIND_SHELL
        and evidence.kind == "test"
        and evidence.action_class in {"test", "new_test"}
        and evidence.outcome == "ok"
        and evidence.exit_code == 0
        and bool(pipefail_test_stage(evidence.action_input or evidence.target))
    )


def _is_repository_test(evidence: EvidenceRecord) -> bool:
    # New records persist the action classifier's exact decision.  Reclassify
    # the target only for old session records that predate ``action_class``.
    # Do not infer this from the display summary: a third-party tool whose name
    # merely contains "test" is rendered as a test observation but is not
    # necessarily a repository test runner.
    if evidence.tool_kind == KIND_SHELL:
        if evidence.action_class == "test":
            # The target is whitespace-compacted; a multi-line ``set -e`` script parses only as
            # recorded, and only when its excerpt kept every line.
            return (
                not evidence.target
                or is_test_command(evidence.target)
                or ("[... output omitted ...]" not in evidence.action_input and is_test_command(evidence.action_input))
                or _recorded_test_pipeline(evidence)
            )
        return not evidence.action_class and is_test_command(evidence.target)
    # Sessions written before tool-kind and action-class provenance existed
    # can retain repo-test grounding, but only when their target parses as an
    # actual test command.  One missing field is not legacy: fail closed when
    # a partially populated modern record carries inconsistent provenance.
    return not evidence.tool_kind and not evidence.action_class and is_test_command(evidence.target)


def _close_rejected_replacements(state: ClaimState, records: dict[str, ClaimRecord]) -> ClaimState:
    """Keep invalid replacement links in the audit trail without scheduling repair or blocking review."""
    if state.last_maintenance_error != "partial_delta":
        return state
    live = set(state.active_ids)
    for cid in state.active_ids:
        live.update(records[cid].supporting_claim_ids)
    rows = list(state.maintenance_rejections)
    for index, row in enumerate(rows):
        payload = row.get("payload")
        if (
            row.get("resolved_revision")
            or row.get("operation") != "deactivate"
            or not isinstance(payload, dict)
            or payload.get("reason_kind") != "state_changed"
        ):
            continue
        cid = payload.get("id")
        if isinstance(cid, str) and cid not in live and (old := records.get(cid)) and old.needs_refresh:
            resolution = "obsolete_after_expiry"
        else:
            resolution = "skipped_replacement"
        rows[index] = dict(row, resolution=resolution, resolved_revision=state.revision)
    pending = any(not row.get("resolved_revision") for row in rows)
    return replace(
        state,
        maintenance_rejections=tuple(rows),
        last_maintenance_ok=not pending,
        last_maintenance_error="partial_delta" if pending else "",
    )


def _without_expired(active_ids: tuple[str, ...], records: dict[str, ClaimRecord]) -> tuple[str, ...]:
    """Active IDs minus stale Claims: a Claim only moves from active to expired."""
    return tuple(value for value in active_ids if value in records and not records[value].needs_refresh)


def _expired_links(coverage: dict[str, RequirementCoverage]) -> dict[str, tuple[str, ...]]:
    return {requirement_id: item.expired_ids for requirement_id, item in coverage.items() if item.expired_ids}


def _expire_statuses(
    statuses: dict[str, RequirementStatus], coverage: dict[str, RequirementCoverage]
) -> dict[str, RequirementStatus]:
    """Mark every status that no longer stands as expired; an expired one never stands again."""
    return {
        requirement_id: record
        if record.expired or (requirement_id in coverage and coverage[requirement_id].assessed)
        else replace(record, expired=True)
        for requirement_id, record in statuses.items()
    }


def _repository_observation(item: EvidenceRecord) -> bool:
    return (
        item.exit_code == 0
        and item.outcome == "ok"
        and item.kind == "observation"
        and item.tool_kind == "shell"
        and item.action_class in {"read", "search", "safe"}
    )


def _failed_check(item: EvidenceRecord) -> bool:
    # Failed shell tests are recorded as error, even when the action is a test.
    return (
        item.kind == "test"
        or (
            item.kind == "error"
            and (
                item.action_class in {"test", "new_test", "self_script"}
                or is_test_command(item.action_input or item.target)
            )
        )
    ) and (item.outcome == "error" or item.exit_code not in (0, None))


def _requirement_conflicts(notes: tuple[tuple[str, str, str], ...], active: set[str]) -> set[tuple[str, str]]:
    return {
        (a, b) if _is_requirement_id(a) else (b, a)
        for a, b, note in notes
        if not note.startswith("resolved: ")
        and ((_is_requirement_id(a) and b in active) or (_is_requirement_id(b) and a in active))
    }


def _project_coverage(
    coverage_ids: dict[str, tuple[str, ...]],
    records: dict[str, ClaimRecord],
    active: set[str],
    notes: tuple[tuple[str, str, str], ...],
    *,
    expired: dict[str, tuple[str, ...]] | None = None,
    statuses: dict[str, RequirementStatus] | None = None,
) -> dict[str, RequirementCoverage]:
    """Keep links to active Claims only, and remember the stale Claims a requirement lost.

    A lost stale Claim stays in ``expired_ids`` until the requirement's current links
    support it at least as strongly as that Claim did before it went stale. A recorded
    status is shown (``assessed``) while its original support remains available.
    """
    conflicts = _requirement_conflicts(notes, active)
    coverage = {}
    seen, shared = set(), set()
    for row in coverage_ids.values():
        shared.update(seen.intersection(row))
        seen.update(row)
    for requirement_id, claim_ids in coverage_ids.items():
        eligible = tuple(
            record_id
            for record_id in claim_ids
            if record_id in active
            and (not records[record_id].current_for or requirement_id in records[record_id].current_for)
            and not records[record_id].assumes_external_provision
            and (requirement_id, record_id) not in conflicts
        )
        level = _coverage_level(eligible, records)
        # Shared repository test backing alone is not an independent verdict.
        if (
            level == "repo_test"
            and shared.intersection(eligible)
            and not any(cid not in shared and records[cid].grounding == "repo_test" for cid in eligible)
        ):
            level = "new_test"
        lost = tuple(
            record_id
            for record_id in _unique((*(expired or {}).get(requirement_id, ()), *claim_ids))
            if (record := records.get(record_id)) is not None
            and (
                (record_id not in active and record.needs_refresh)
                or (record.current_for and requirement_id not in record.current_for)
            )
            and not record.superseded_by
            and _LEVEL_PRIORITY[_coverage_level((record_id,), {record_id: replace(record, needs_refresh=False)})]
            > _LEVEL_PRIORITY[level]
        )
        status = (statuses or {}).get(requirement_id)
        stands = status is not None and not status.expired and set(status.claim_ids).issubset(eligible)
        coverage[requirement_id] = RequirementCoverage(eligible, level, lost, status.status if stands else "")
    return coverage


_LEVEL_PRIORITY: dict[str, int] = {"none": 0, "self_check": 1, "stated": 2, "repo": 3, "new_test": 4, "repo_test": 5}


def _coverage_level(claim_ids: tuple[str, ...], records: dict[str, ClaimRecord]) -> CoverageLevel:
    levels: list[CoverageLevel] = ["none"]
    for record_id in claim_ids:
        record = records.get(record_id)
        if (
            record is None
            or record.needs_refresh
            or record.kind == "activity"
            or record.grounding == "issue"
            or record.assumes_external_provision
        ):
            continue
        if record.grounding in {"repo", "new_test", "repo_test", "self_check"}:
            levels.append(record.grounding)
        elif record.kind == "stated" and record.grounding == "agent_only":
            levels.append("stated")
    return max(levels, key=_LEVEL_PRIORITY.__getitem__)


_TEST_FILE = re.compile(r"(?:\.test\.|\.spec\.|^test_|\btest\.|_test\.)", re.IGNORECASE)
_SOURCE_FILE = re.compile(r"^[\w-]+\.(?:py|[cm]?[jt]sx?|go|rs|java|rb|cpp|c|cs)$", re.IGNORECASE)


def _passed_files(run: EvidenceRecord) -> set[str]:
    return set(re.findall(r"(?m)^PASS[ \t]+(\S+\.[jt]sx?)[ \t]*(?:\(.*\))?[ \t]*$", run.excerpt))


def complete_file_pass(run: EvidenceRecord) -> bool:
    """Require an explicit unfiltered file PASS and complete runner totals, even after shell pipelines."""
    if (
        run.kind != "test"
        or run.outcome != "ok"
        or run.exit_code != 0
        or run.action_class not in {"test", "new_test"}
        or not _passed_files(run)
    ):
        return False
    if re.search(r"(?m)^FAIL\s|\b\d+ (?:skipped|pending|todo|failed|deselected)\b", run.excerpt):
        return False
    if re.search(
        r"(?:^|\s)(?:-[tk]|--(?:testNamePattern|test-name-pattern|grep|filter|onlyChanged|bail))(?:[=\s]|$)|::",
        run.action_input or run.target,
    ):
        return False
    totals = re.findall(r"(?m)^Tests:\s+(\d+) passed, (\d+) total\s*$", run.excerpt)
    return len(totals) == 1 and totals[0][0] == totals[0][1] and int(totals[0][0]) > 0


def _verified_dependencies(item: NewClaim, lookup, repo_path: str) -> tuple[str, ...]:
    """A declared scope may narrow invalidation only with matching local file evidence."""
    if not repo_path or not item.dependency_files:
        return ()
    cited = [entry for ref in item.evidence_refs if (entry := lookup(ref)) is not None]
    # Shell runners can have unknown write side effects while still naming a
    # concrete test file. Opaque subsequent mutations always invalidate below.
    if not any(entry.kind == "test" for entry in cited) or any(
        entry.kind == "change" and entry.opaque_write for entry in cited
    ):
        return ()
    observed = {
        _normalized_path(path, entry.working_dir or repo_path)
        for entry in cited
        if entry.kind == "test" or entry.outcome == "ok"
        for path in entry.files
    }
    if not all(
        chr(0) not in path and _is_repo_path(path, repo_path) and _normalized_path(path, repo_path) in observed
        for path in item.dependency_files
    ):
        return ()
    if not any(_TEST_FILE.search(Path(path).name) for path in item.dependency_files):
        return ()
    return _unique(item.dependency_files)


def _outside_verdict(
    change: EvidenceRecord, verdict: RequirementStatus, scope: frozenset[Path], repo_path: str
) -> bool:
    paths = _evidence_paths(change, repo_path)
    if _outside_check(change, paths, scope, repo_path, directly_observed=False):
        return True
    return bool(
        change.tool_name == "edit_file"
        and not change.opaque_write
        and not change.deleted_files
        and not change.creation_candidates
        and len(paths) == 1
        and paths <= scope
        and _TEST_FILE.search(next(iter(paths)).name)
        and change.edited_test
        and verdict.test_names
        and change.edited_test not in verdict.test_names
    )


def _outside_check(
    change: EvidenceRecord, paths: frozenset[Path], scope: frozenset[Path], repo_path: str, *, directly_observed: bool
) -> bool:
    """Global inputs, opaque writes and unknown dependencies still require verification."""
    if (
        not scope
        or not repo_path
        or change.opaque_write
        or not paths
        or change.deleted_files
        or change.creation_candidates
    ):
        return False
    if any(not _is_repo_path(str(path), repo_path) for path in paths):
        return False
    if directly_observed or any(path.is_relative_to(dependency) for path in paths for dependency in scope):
        return False
    has_source = any(_SOURCE_FILE.fullmatch(p.name) and not _TEST_FILE.search(p.name) for p in scope)
    return all(
        _TEST_FILE.search(p.name)
        or (
            has_source
            and _SOURCE_FILE.fullmatch(p.name)
            and p.stem not in {"conftest", "setup", "__init__", "index", "mod", "build", "settings", "config"}
        )
        for p in paths
    )


def _search_covers(item: EvidenceRecord, paths: frozenset[Path], repo_path: str) -> bool:
    """Negative grep and glob results still depend on matching paths in the search root."""
    if item.tool_kind != "search" or item.tool_name not in {"grep", "glob"} or item.outcome != "ok":
        return False
    try:
        args = json.loads(item.action_input)
    except ValueError:
        return False
    if not isinstance(args, dict):
        return False
    pattern = args.get("glob" if item.tool_name == "grep" else "pattern")
    directory = args.get("path") or "."
    if not isinstance(directory, str):
        return False
    root = _normalized_path(directory, item.working_dir or repo_path)
    for path in paths:
        if not path.is_relative_to(root):
            continue
        relative = path.relative_to(root)
        if not isinstance(pattern, str) or not pattern:
            return True
        target = Path(relative.name) if "/" not in pattern else relative
        if target.full_match(pattern.removeprefix("./").removeprefix("/")):
            return True
    return False


def _claims_staled_by_changes(
    claims: tuple[ClaimRecord, ...],
    *,
    records: dict[str, ClaimRecord],
    evidence_lookup: Callable[[str], EvidenceRecord | None],
    evidence_delta_ids: frozenset[str],
    processed_evidence_seq: int,
    repo_path: str,
) -> dict[str, tuple[str, ...]]:
    """Map claims to recorded changes after their last cited observation."""
    changes = tuple(
        sorted(
            (
                (evidence_ref, evidence)
                for evidence_ref in evidence_delta_ids
                if parse_evidence_id(evidence_ref) is not None
                and (evidence := evidence_lookup(evidence_ref)) is not None
                and evidence.sequence > processed_evidence_seq
                and evidence.may_have_changed_files
            ),
            key=lambda item: (item[1].sequence, item[0]),
        )
    )
    if not changes:
        return {}
    change_paths = {evidence_ref: _evidence_paths(evidence, repo_path) for evidence_ref, evidence in changes}
    stale: dict[str, tuple[str, ...]] = {}
    for claim in claims:
        sources = (claim, *(records[item] for item in claim.supporting_claim_ids if item in records))
        evidence = tuple(
            item
            for source in sources
            for evidence_ref in source.evidence_refs
            if (item := evidence_lookup(evidence_ref)) is not None
        )
        if not evidence:
            continue
        observations = tuple(item for item in evidence if item.kind != "change")
        runs = tuple(item for item in observations if item.kind == "test")
        observed_seq = max(item.sequence for item in (runs or observations or evidence))
        observed_seq = max(observed_seq, claim.replacement_through)
        evidence_paths = frozenset(path for item in evidence for path in _evidence_paths(item, repo_path))
        related_changes = tuple(
            evidence_ref
            for evidence_ref, paths in change_paths.items()
            if paths.intersection(evidence_paths)
            or any(_search_covers(item, paths, repo_path) for item in observations)
        )
        test_conclusion = any(item.kind == "test" for item in evidence) or any(
            source.grounding in {"self_check", "new_test", "repo_test"} for source in sources
        )
        if test_conclusion:
            scope = frozenset(_normalized_path(path, repo_path) for path in claim.dependency_files)
            related_changes = tuple(
                evidence_ref
                for evidence_ref, change in changes
                if (evidence_ref in related_changes or _could_change_test_candidate(change, repo_path))
                and not _outside_check(
                    change,
                    change_paths[evidence_ref],
                    scope,
                    repo_path,
                    directly_observed=evidence_ref in related_changes,
                )
            )
        elif any(
            _repository_observation(item) and observes_clean_tree(item.action_input or item.target, item.excerpt)
            for item in observations
        ):
            # Only an observation of a clean repository depends on every tracked path.
            related_changes = _unique(
                (
                    *related_changes,
                    *(
                        ref
                        for ref, change in changes
                        if change.opaque_write
                        or not change_paths[ref]
                        or any(_is_repo_path(str(p), repo_path) for p in change_paths[ref])
                    ),
                )
            )
        elif any(
            (item.tool_kind == "filesystem.read" or item.action_class == "read")
            and any(_is_repo_path(str(path), repo_path) for path in _evidence_paths(item, repo_path))
            for item in observations
        ):
            # A patch without a path list may overlap a previous file read.
            related_changes = _unique((*related_changes, *(ref for ref, change in changes if change.opaque_write)))
        related_changes = tuple(ref for ref in related_changes if (parse_evidence_id(ref) or 0) > observed_seq)
        if related_changes:
            stale[claim.id] = related_changes
    return stale


_INDEX_FILE = r"\.git/index(?:\.[\w-]+|\d+)?"
_INDEX_WRITE = re.compile(
    rf"(?:cp {_INDEX_FILE} {_INDEX_FILE}|rm -f {_INDEX_FILE}|ln -s index(?:\.[\w-]+|\d+) \.git/index"
    r"|git reset --mixed HEAD(?:\s*>/dev/null)?)"
)
_INDEX_READ = re.compile(
    rf"(?:ls -[la]+ (?:{_INDEX_FILE}\*?)(?: {_INDEX_FILE})*(?: 2>&1)?|sha1sum {_INDEX_FILE}"
    r"|git ls-files|git status --porcelain(?:=v1)?|wc -l|head -\d+|sleep \d+|echo '[\w :.-]+')"
)


def _only_index_changes(change: EvidenceRecord, repo_path: str) -> bool:
    """Exempt only fully accounted-for index maintenance from broad test invalidation.

    Keep the original change for direct path dependencies and repository checks.
    A path alone cannot rule out a checkout, a hard reset or a second write.
    """
    if change.tool_kind != KIND_SHELL or not repo_path or not change.working_dir or change.opaque_write:
        return False
    if _normalized_path(change.working_dir, repo_path) != _normalized_path(repo_path, ""):
        return False
    paths = (*change.files, *change.creation_candidates, *change.deleted_files)
    if not paths or not all(re.fullmatch(_INDEX_FILE, path) for path in paths):
        return False
    # Match complete segments, not arbitrary prefixes. No expansion, alternate
    # redirections, chains with unknown commands, or workspace destinations.
    command = change.action_input.strip()
    if "\n" in command or "\r" in command:
        return False
    parts = re.split(r"\s*(?:&&|;|\|)\s*", command)
    return any(_INDEX_WRITE.fullmatch(p) for p in parts) and all(
        _INDEX_WRITE.fullmatch(p) or _INDEX_READ.fullmatch(p) for p in parts
    )


def _could_change_test_candidate(change: EvidenceRecord, repo_path: str) -> bool:
    """Only proven index operations and known writes outside the tree escape broad invalidation.

    Path intersections still invalidate tests that directly depend on those files.
    """
    paths = _unique((*change.files, *change.creation_candidates, *change.deleted_files))
    if not repo_path or change.opaque_write or not paths:
        return True
    if _only_index_changes(change, repo_path):
        return False
    command = change.action_input or change.target
    for path in paths:
        if "$" in path:
            # Only resolve a whole variable with one literal assignment in this
            # same recorded command (e.g. the temporary GIT_INDEX_FILE).
            match = re.fullmatch(r"\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})", path)
            if match is None:
                return True
            name = match[1] or match[2]
            assignments = re.findall(rf"(?:^|[;\n])\s*(?:export\s+)?{name}=([^;\n]+)", command)
            if len(assignments) != 1:
                return True
            try:
                values = shlex.split(assignments[0])
            except ValueError:
                return True
            if len(values) != 1 or any(c in values[0] for c in "$`~"):
                return True
            path = values[0]
        if any(c in path for c in "$`~*?["):
            return True
        candidate = _normalized_path(path, change.working_dir or repo_path)
        if candidate.is_relative_to(_normalized_path(repo_path, "")):
            return True
    return False


def _evidence_paths(evidence: EvidenceRecord, repo_path: str) -> frozenset[Path]:
    paths = _unique((*evidence.files, *evidence.creation_candidates, *evidence.deleted_files))
    if not paths and evidence.tool_kind == KIND_SHELL and evidence.action_class == "read":
        # Legacy failed reads predate dependency capture. Do not treat the
        # command itself as a path, or promote its failed read to code evidence.
        paths = extract_files(evidence.action_input or evidence.target)
    if (
        not paths
        and evidence.target
        and not any(character.isspace() for character in evidence.target)
        and "." in Path(evidence.target).name
    ):
        paths = (evidence.target,)
    return frozenset(_normalized_path(path, evidence.working_dir or repo_path) for path in paths)


def _is_requirement_id(value: str) -> bool:
    return re.fullmatch(r"[RK]\d+", value) is not None


def _conflict_note_is_live(
    a: str,
    b: str,
    note: str,
    *,
    active_set: set[str],
    known_claim_ids: set[str],
) -> bool:
    if _is_requirement_id(a) and b in known_claim_ids:
        return note.startswith("resolved: ") or b in active_set
    if _is_requirement_id(b) and a in known_claim_ids:
        return note.startswith("resolved: ") or a in active_set
    return a in active_set and b in active_set


def _requirement_conflict_note(requirement_excerpt: str, claim_excerpt: str) -> str:
    requirement = " ".join(requirement_excerpt.split())[:80]
    claim = " ".join(claim_excerpt.split())[:80]
    return f'requirement: "{requirement}" ↔ claim: "{claim}"'[:200]


def _stronger_grounding(left: ClaimGrounding, right: ClaimGrounding) -> ClaimGrounding:
    return max((left, right), key=_GROUNDING_PRIORITY.__getitem__)


def _weaker_grounding(left: ClaimGrounding, right: ClaimGrounding) -> ClaimGrounding:
    return min((left, right), key=_GROUNDING_PRIORITY.__getitem__)


def _command_targets_repo(command: str, repo_path: str) -> bool:
    if not repo_path:
        return False
    normalized = repo_path.rstrip("/")
    return normalized in command or bool(re.search(rf"\bcd\s+['\"]?{re.escape(normalized)}(?:/|['\"\s;&]|$)", command))


def _normalize_statement(statement: str) -> str:
    return "".join(character for character in statement.lower() if character.isalnum())


def _requirement_sort_key(value: str) -> tuple[int, int]:
    try:
        return ({"R": 0, "K": 1}.get(value[:1], 2), int(value[1:]))
    except ValueError:
        return 2, 0

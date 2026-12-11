# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""File identity, approval scope and explicit changes to personalized rules."""

from __future__ import annotations

import hashlib
import json
import os
import re
import unicodedata
from dataclasses import dataclass, replace
from pathlib import Path
from typing import TYPE_CHECKING, Literal, NamedTuple

from chrys.foundation.models.workspace import same_directory
from chrys.foundation.util.session_ids import normalized_session_id
from chrys.service.approval.actions import OPERATIONS
from chrys.service.tools.approval_targets import baseline_file_exists

if TYPE_CHECKING:
    from chrys.foundation.models.workspace import Workspace


def _fold(path: str) -> str:
    return unicodedata.normalize("NFD", path).casefold()


def same_target(root: str, left: str, right: str, *, wildcard_operation: str | None = None) -> bool | None:
    """Compare spellings. For a wildcard, left is generated and right is the observed target.

    Return None when identity is uncertain. Callers keep withdrawals conservative
    and require independent evidence before suggesting a wider grant.
    """
    if left == right:
        return True
    if _fold(left) != _fold(right):
        return False
    a, b = Path(root, left), Path(root, right)
    try:
        return os.path.samefile(a, b)
    except FileNotFoundError:
        # Only a wildcard invents a spelling (left) that may never have existed.
        # A missing recorded edit/overwrite may have lost its name before learning.
        # A create, by contrast, normally targets an absent name.
        if wildcard_operation is None:
            return None
        observed = baseline_file_exists(b)
        if observed is None or (observed is False and wildcard_operation != "file.create"):
            return None
        alternate = baseline_file_exists(a)
        if alternate is None or alternate == observed:
            return None
        # Do not infer distinct names if the observed entry changed during the checks.
        return False if baseline_file_exists(b) is observed else None
    except OSError:
        return None


def path_pattern(selector: str) -> str:
    """An exact relative file, or a direct-child suffix selector such as docs/*.md."""
    if not isinstance(selector, str) or len(selector) > 512:
        raise ValueError("Invalid baseline selector")
    parts = selector.split("/")
    for part in parts:
        if not part or part in {".", ".."} or any(ord(c) < 32 or c in "\\:?" for c in part):
            raise ValueError("Expected a workspace-relative file selector")
    if "*" not in selector:
        return re.escape(selector)
    if selector.count("*") != 1 or not re.fullmatch(r"\*\.[\w-]+", parts[-1]):
        raise ValueError("Only a literal file or a direct-child *.extension is supported")
    prefix = selector[: selector.index("*")]
    return re.escape(prefix) + r"[^/]+" + re.escape(parts[-1][1:])


@dataclass(frozen=True)
class Evidence:
    id: str
    decision_source: str = "unknown"
    inference_type: str = "unknown"
    user_message_refs: tuple[str, ...] = ()
    path: str = ""
    generalization: str = "none"
    context: str = "unknown"
    quote: str = ""
    origin_session_id: str | None = None
    turn_id: str | None = None
    workspace: str | None = None
    session_scope: str | None = None

    def __post_init__(self) -> None:
        if (
            self.decision_source not in {"user", "judge", "auto", "unknown"}
            or self.inference_type not in {"ongoing", "inferred", "unknown"}
            or self.generalization not in {"none", "explicit_selector", "independent_user_approvals"}
            or self.context not in {"recorded", "legacy", "missing", "unknown"}
            or not isinstance(self.user_message_refs, (list, tuple))
            or not all(isinstance(ref, str) for ref in self.user_message_refs)
            or not isinstance(self.quote, str)
        ):
            raise ValueError("Invalid approval evidence")
        object.__setattr__(self, "user_message_refs", tuple(self.user_message_refs))


@dataclass(frozen=True)
class Rule:
    root: str
    workspace: str
    operation: str
    selector: str
    pattern: str
    state: Literal["active", "candidate", "revoked"]
    evidence: tuple[str, ...]
    session_id: str | None = None

    details: tuple[Evidence, ...] = ()
    user_selected_scope: bool = False
    # A discarded suggestion never granted permission. Keep the triggering
    # evidence even if a filesystem alias later refers to a different file.
    candidate_withdrawal: Counterexample | None = None

    @property
    def inference_types(self) -> list[str]:
        return sorted({item.inference_type for item in self.review_evidence()})

    def review_evidence(self) -> list[Evidence]:
        by_id = {item.id: item for item in self.details}
        return [by_id.get(key, Evidence(key)) for key in self.evidence]

    @property
    def generalization(self) -> list[str]:
        if "*" not in self.selector:
            return ["none"]
        reasons = {e.generalization for e in self.details if e.generalization != "none"}
        if self.user_selected_scope:
            reasons.add("user_selected")
        return sorted(reasons or {"unknown"})

    def merge(self, previous: Rule) -> Rule:
        ids = dict.fromkeys((*previous.evidence, *self.evidence))
        details = {item.id: item for item in previous.details}
        for item in self.details:
            old = details.get(item.id)
            if old is not None:
                if old.inference_type == "ongoing" and item.inference_type != "ongoing":
                    continue
                if old.generalization != "none" and item.generalization == "none":
                    item = replace(item, generalization=old.generalization)
            details[item.id] = item
        # Keep the explanation for a wildcard even when the history limit is reached.
        protected: list[str] = []
        paths: set[str] = set()
        has_explicit = False
        for e in details.values():
            if e.generalization == "explicit_selector" and not has_explicit:
                protected.append(e.id)
                has_explicit = True
            if e.generalization == "independent_user_approvals" and len(paths) < 2 and e.path not in paths:
                protected.append(e.id)
                paths.add(e.path)
        tail = [key for key in ids if key not in protected]
        keep = set(protected + tail[-(64 - len(protected)) :])
        kept = tuple(key for key in ids if key in keep)
        return replace(
            self,
            evidence=kept,
            details=tuple(details[key] for key in kept if key in details),
            user_selected_scope=self.user_selected_scope or previous.user_selected_scope,
        )

    @property
    def scope(self) -> str:
        if self.session_id is not None:
            return "session"
        return "workspace" if self.workspace else "workdir"

    @property
    def id(self) -> str:
        identity = [self.root, self.workspace, self.operation, self.selector]
        if self.session_id is not None:
            identity.append(self.session_id)
        raw = json.dumps(identity, ensure_ascii=True)
        return hashlib.sha256(raw.encode()).hexdigest()[:24]

    def covers(self, root: str, workspace: str, operation: str, path: str, *, withdrawal: bool) -> bool:
        """Grants require exact scope and spelling. Withdrawals also cover filesystem aliases."""
        if self.operation != operation or self.workspace != workspace:
            return False
        if root != self.root and not (withdrawal and same_directory(self.root, root)):
            return False
        if re.fullmatch(self.pattern, path):
            return True
        if not withdrawal:
            return False
        alternate = self.selector.replace("*", Path(path).stem)
        if not re.fullmatch(self.pattern, alternate):
            return False
        operation_for_wildcard = self.operation if "*" in self.selector else None
        return same_target(root, alternate, path, wildcard_operation=operation_for_wildcard) is not False

    def __post_init__(self) -> None:
        if (
            not isinstance(self.root, str)
            or not os.path.isabs(self.root)
            or not isinstance(self.workspace, str)
            or (
                self.session_id is not None
                and (not isinstance(self.session_id, str) or normalized_session_id(self.session_id) != self.session_id)
            )
            or self.operation not in OPERATIONS | {"file.append"}  # Read retired rows alongside current rules.
            or self.pattern != path_pattern(self.selector)
            or self.state not in {"active", "candidate", "revoked"}
            or (self.candidate_withdrawal is not None and self.state != "revoked")
            or not isinstance(self.user_selected_scope, bool)
            or any(not isinstance(item, Evidence) or item.id not in self.evidence for item in self.details)
            or not self.evidence
            or not isinstance(self.evidence, (tuple, list))
            or not all(isinstance(e, str) for e in self.evidence)
        ):
            raise ValueError("Invalid baseline rule")


class Counterexample(NamedTuple):
    root: str
    workspace: str
    operation: str
    path: str
    evidence_id: str = ""

    @property
    def session_evidence_id(self) -> str:
        return f"{self.evidence_id}:negative"

    def matches(self, rule: Rule) -> bool:
        return rule.covers(self.root, self.workspace, self.operation, self.path, withdrawal=True)


@dataclass
class RuleSet:
    rules: dict[str, Rule]
    history: set[Counterexample]
    session_withdrawals: set[tuple[str, str]]

    def blocked_targets(self) -> set[Counterexample]:
        return {sample._replace(evidence_id="") for sample in self.history}

    def select(self, rule_id: str, session_id: str | None) -> Rule:
        if rule_id not in self.rules:
            raise ValueError("Unknown baseline ID")
        rule = self.rules[rule_id]
        if session_id is None:
            return rule
        if rule.session_id not in {None, session_id}:
            raise ValueError("Cannot move a rule between scopes")
        scoped = replace(rule, session_id=session_id)
        return self.rules.get(scoped.id, scoped)

    def bind(self, rule: Rule, workspace: Workspace) -> Rule:
        if rule.session_id is not None or not workspace.id or rule.workspace not in {"", workspace.id}:
            raise ValueError("Rule is already scoped to a different workspace")
        if not same_directory(rule.root, workspace.primary_cwd, realpath_fallback=True):
            raise ValueError("Workspace primary directory does not match this rule")
        scoped = replace(rule, workspace=workspace.id, root=os.path.realpath(workspace.primary_cwd))
        if scoped.id == rule.id:
            return rule
        previous = self.rules.get(scoped.id)
        if previous and previous.state == "revoked":
            raise ValueError(f"Target rule was revoked. Inspect {previous.id} before activating it directly")
        self.rules[rule.id] = replace(rule, state="revoked")
        return scoped.merge(previous) if previous else scoped

    def widen(self, rule: Rule, selector: str) -> Rule:
        pattern = path_pattern(selector)
        if "*" in rule.selector or not re.fullmatch(pattern, rule.selector):
            raise ValueError("Choose a selector covering the selected exact path")
        if rule.state == "revoked" and rule.session_id is not None and rule.id in self.rules:
            raise ValueError(f"Activate the exact session rule {rule.id} before widening its selector")
        wider = replace(rule, selector=selector, pattern=pattern, user_selected_scope=True)
        if any(sample.matches(wider) for sample in self.blocked_targets()):
            raise ValueError("Selected scope includes a recorded counterexample")
        previous = self.rules.get(wider.id)
        if previous and previous.state == "revoked":
            raise ValueError("Inspect and activate the previously revoked rule directly")
        return wider.merge(previous) if previous else wider

    def add_candidates(self, additions: list[Rule]) -> None:
        blocked = self.blocked_targets()
        for rule in additions:
            if rule.state != "candidate":
                raise ValueError("Learning can only propose candidates")
            if any(sample.matches(rule) for sample in blocked):
                continue
            previous = self.rules.get(rule.id)
            if previous:
                rule = replace(
                    rule.merge(previous), state=previous.state, candidate_withdrawal=previous.candidate_withdrawal
                )
            self.rules[rule.id] = rule

    def withdraw(self, conflicts: tuple[Counterexample, ...], local: tuple[Rule, ...]) -> set[str]:
        """Return the IDs of incoming shared withdrawals that must stay session-only."""
        # A replay can lose the message that limited the denial to one session.
        # Use the durable event IDs, even after the review details have expired.
        local_keys = {key for _, key in self.session_withdrawals}
        local_keys.update(key for rule in local for key in rule.evidence)
        narrowed = {c.evidence_id for c in conflicts if c.evidence_id and c.session_evidence_id in local_keys}
        observed = {c for c in conflicts if c.evidence_id not in narrowed}
        fresh = observed - self.history
        self.history.update(fresh)
        # Replaying a denial may repair an older stale candidate, but only a
        # new denial can override a user's later explicit activation.
        ordered = sorted(observed)
        for key, rule in self.rules.items():
            if rule.state == "candidate":
                match = next((sample for sample in ordered if sample.matches(rule)), None)
                if match is not None:
                    self.rules[key] = replace(rule, state="revoked", candidate_withdrawal=match)
            elif rule.state == "active" and any(sample.matches(rule) for sample in fresh):
                self.rules[key] = replace(rule, state="revoked")
        for withdrawal in local:
            if withdrawal.session_id is None or withdrawal.state != "revoked":
                raise ValueError("Expected a session withdrawal")
            # Review details are capped. Replay protection must outlive that window.
            events = {(withdrawal.id, key) for key in withdrawal.evidence}
            if events <= self.session_withdrawals:
                continue
            self.session_withdrawals.update(events)
            previous = self.rules.get(withdrawal.id)
            self.rules[withdrawal.id] = withdrawal.merge(previous) if previous else withdrawal
        return narrowed

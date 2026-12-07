# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""User-owned approval baselines. Compile the restricted path language at the trust boundary."""

from __future__ import annotations

import errno
import hashlib
import json
import os
import re
import unicodedata
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import TYPE_CHECKING, Literal, NamedTuple

from chrys.foundation.models.workspace import same_directory
from chrys.foundation.platform.files import atomic_write_owner_only_bytes, secure_open_owner_only_binary
from chrys.foundation.util.lock import FileLock
from chrys.foundation.util.session_ids import normalized_session_id
from chrys.service.approval.actions import OPERATIONS

if TYPE_CHECKING:
    from chrys.foundation.models.workspace import Workspace

BASELINES_FILE = "approval-baselines.json"
MAX_RULES = 1000
_MAX_BYTES = 2 * 1024 * 1024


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

    def matches(self, operation: str, path: str) -> bool:
        return self.operation == operation and re.fullmatch(self.pattern, path) is not None

    def vetoes(self, operation: str, path: str) -> bool:
        if self.operation != operation:
            return False
        if re.fullmatch(self.pattern, path):
            return True
        # Compare the directory entries using the volume's own case semantics.
        # A suffix selector leaves the requested stem unconstrained.
        alternate = self.selector.replace("*", Path(path).stem)
        alternate_key = unicodedata.normalize("NFD", alternate).casefold()
        requested_key = unicodedata.normalize("NFD", path).casefold()
        if alternate_key != requested_key and not re.fullmatch(self.pattern, path, re.IGNORECASE):
            return False
        try:
            return os.path.samefile(Path(self.root, alternate), Path(self.root, path))
        except FileNotFoundError:
            # There is no file identity yet. Require ordinary approval for a
            # case-only variant of a withdrawn create, even on a sensitive volume.
            return operation == "file.create"

    def __post_init__(self) -> None:
        if (
            not isinstance(self.root, str)
            or not os.path.isabs(self.root)
            or not isinstance(self.workspace, str)
            or (
                self.session_id is not None
                and (not isinstance(self.session_id, str) or normalized_session_id(self.session_id) != self.session_id)
            )
            or self.operation not in OPERATIONS
            or self.pattern != path_pattern(self.selector)
            or self.state not in {"active", "candidate", "revoked"}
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

    def matches(self, rule: Rule) -> bool:
        return self.root == rule.root and self.workspace == rule.workspace and rule.matches(self.operation, self.path)


class BaselineStore:
    def __init__(self, config_dir: Path) -> None:
        self.path = config_dir / BASELINES_FILE

    def _read(self) -> tuple[list[Rule], set[Counterexample]]:
        try:
            with secure_open_owner_only_binary(self.path) as handle:
                blob = handle.read(_MAX_BYTES + 1)
        except OSError as error:
            if error.errno == errno.ENOENT:
                return [], set()
            raise
        if len(blob) > _MAX_BYTES:
            raise ValueError("Baseline file too large")
        doc = json.loads(blob)
        if not isinstance(doc, dict) or doc.get("version") not in (1, 2, 3, 4):
            raise ValueError("Unknown baseline format")
        rows = doc.get("rules")
        if not isinstance(rows, list) or len(rows) > MAX_RULES:
            raise ValueError("Invalid baseline list")
        if not all(isinstance(row, dict) and ("session_id" in row) == (doc["version"] >= 2) for row in rows):
            raise ValueError("Invalid baseline scope fields")
        samples = doc.get("counterexamples", [])
        if not isinstance(samples, list) or (doc["version"] < 4 and len(samples) > MAX_RULES):
            raise ValueError("Invalid baseline counterexample list")
        conflicts = set()
        lengths = (4, 5) if doc["version"] == 4 else (4,)
        for sample in samples:
            if (
                not isinstance(sample, list)
                or len(sample) not in lengths
                or not all(isinstance(x, str) for x in sample)
            ):
                raise ValueError("Malformed baseline counterexample")
            conflicts.add(Counterexample(*sample))
        if len({sample[:4] for sample in conflicts}) > MAX_RULES:
            raise ValueError("Too many baseline counterexample paths")
        rules = []
        for row in rows:
            details = tuple(Evidence(**entry) for entry in row.pop("details", ()))
            rules.append(Rule(**row, details=details))
        return rules, conflicts

    def load(self) -> list[Rule]:
        rules, _ = self._read()
        return rules

    def applicable_rules(
        self, root: str, workspace: str, operation: str, path: str, session_id: str | None = None
    ) -> tuple[Rule, ...]:
        """Return the session veto, or the active rules from the closest matching scope."""
        current = normalized_session_id(session_id) if session_id else None
        shared = []
        local = []
        try:
            for rule in self.load():
                if rule.workspace != workspace:
                    continue
                if current is not None and rule.session_id == current and rule.state == "revoked":
                    if (rule.root == root or same_directory(rule.root, root)) and rule.vetoes(operation, path):
                        return (rule,)
                    continue
                if rule.state != "active" or rule.root != root or not rule.matches(operation, path):
                    continue
                if rule.session_id is None:
                    shared.append(rule)
                elif rule.session_id == current:
                    local.append(rule)
        except OSError, ValueError, TypeError, RecursionError:
            return ()
        return tuple(local or shared)

    def matching(
        self, root: str, workspace: str, operation: str, path: str, session_id: str | None = None
    ) -> tuple[str, ...]:
        return tuple(
            r.id for r in self.applicable_rules(root, workspace, operation, path, session_id) if r.state == "active"
        )

    def update(
        self,
        additions: list[Rule],
        *,
        revoke: str | None = None,
        activate: str | None = None,
        selector: str | None = None,
        bind_workspace: Workspace | None = None,
        session_id: str | None = None,
        session_withdrawals: tuple[Rule, ...] = (),
        conflicts: tuple[Counterexample | tuple[str, str, str, str], ...] = (),
    ) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with FileLock(self.path.with_suffix(".lock"), timeout=2):
            existing, history = self._read()
            new_conflicts = {Counterexample(*sample) for sample in conflicts} - history
            history.update(new_conflicts)
            # Bound distinct targets as in v1-v3. Repeated decisions on a single
            # target share one selector check; the byte limit bounds the event log.
            blocked_targets = {sample._replace(evidence_id="") for sample in history}
            rules = {rule.id: rule for rule in existing}
            selected = revoke or activate
            if selected is not None:
                if selected not in rules:
                    raise ValueError("Unknown baseline ID")
                rule = rules[selected]
                if session_id is not None:
                    if bind_workspace is not None or rule.session_id not in {None, session_id}:
                        raise ValueError("Cannot move a rule between scopes")
                    # Narrowing a shared candidate leaves its shared record inert.
                    scoped = replace(rule, session_id=session_id)
                    rule = rules.get(scoped.id, scoped)
                if bind_workspace is not None:
                    if (
                        not activate
                        or rule.session_id is not None
                        or not bind_workspace.id
                        or (rule.workspace and rule.workspace != bind_workspace.id)
                    ):
                        raise ValueError("Rule is already scoped to a different workspace")
                    if not same_directory(rule.root, bind_workspace.primary_cwd, realpath_fallback=True):
                        raise ValueError("Workspace primary directory does not match this rule")
                    # Keep a tombstone so relearning cannot revive the unscoped rule.
                    scoped = replace(
                        rule, workspace=bind_workspace.id, root=os.path.realpath(bind_workspace.primary_cwd)
                    )
                    if scoped.id != rule.id:
                        rules[rule.id] = replace(rule, state="revoked")
                        previous = rules.get(scoped.id)
                        if previous and previous.state == "revoked":
                            raise ValueError(
                                f"Target rule was revoked. Inspect {previous.id} before activating it directly"
                            )
                        if previous:
                            scoped = scoped.merge(previous)
                        rule = scoped
                if selector is not None and selector != rule.selector:
                    pattern = path_pattern(selector)
                    if not activate or "*" in rule.selector or not re.fullmatch(pattern, rule.selector):
                        raise ValueError("Choose a selector covering the selected exact path")
                    if rule.state == "revoked" and rule.session_id is not None and rule.id in rules:
                        raise ValueError(f"Activate the exact session rule {rule.id} before widening its selector")
                    wider = replace(rule, selector=selector, pattern=pattern, user_selected_scope=True)
                    if any(sample.matches(wider) for sample in blocked_targets):
                        raise ValueError("Selected scope includes a recorded counterexample")
                    previous = rules.get(wider.id)
                    if previous is not None and previous.state == "revoked":
                        raise ValueError("Inspect and activate the previously revoked rule directly")
                    rule = wider.merge(previous) if previous else wider
                rules[rule.id] = replace(rule, state="active" if activate else "revoked")
            for rule in additions:
                if any(sample.matches(rule) for sample in blocked_targets):
                    continue
                previous = rules.get(rule.id)
                if previous:
                    state = previous.state if previous.state in {"active", "revoked"} else rule.state
                    rule = replace(rule.merge(previous), state=state)
                rules[rule.id] = rule
            for key, rule in rules.items():
                if rule.state == "active" and any(sample.matches(rule) for sample in new_conflicts):
                    rules[key] = replace(rule, state="revoked")
            for withdrawal in session_withdrawals:
                if withdrawal.session_id is None or withdrawal.state != "revoked":
                    raise ValueError("Expected a session withdrawal")
                previous = rules.get(withdrawal.id)
                if previous:
                    if set(withdrawal.evidence).issubset(previous.evidence):
                        continue  # Replaying this event must respect a subsequent manual activation.
                    withdrawal = withdrawal.merge(previous)
                rules[withdrawal.id] = withdrawal
            # Older readers must fail closed when a session exception exists.
            with_details = any(rule.details or rule.user_selected_scope for rule in rules.values())
            identified_conflicts = any(sample.evidence_id for sample in history)
            scoped_format = (
                identified_conflicts or with_details or any(rule.session_id is not None for rule in rules.values())
            )
            rows = [asdict(rule) for rule in rules.values()]
            for row in rows:
                if not row["details"]:
                    del row["details"]
                if not row["user_selected_scope"]:
                    del row["user_selected_scope"]
            if not scoped_format:
                for row in rows:
                    del row["session_id"]
            data = json.dumps(
                {
                    "version": 4 if identified_conflicts else 3 if with_details else 2 if scoped_format else 1,
                    "rules": rows,
                    "counterexamples": [sample if sample.evidence_id else sample[:4] for sample in sorted(history)],
                },
                indent=2,
            ).encode()
            if len(data) > _MAX_BYTES or max(len(rules), len(blocked_targets)) > MAX_RULES:
                raise ValueError("Too many approval baselines")
            atomic_write_owner_only_bytes(self.path, data)

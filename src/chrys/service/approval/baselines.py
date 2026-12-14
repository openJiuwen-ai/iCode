# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Lock, validate and atomically persist user-owned approval baselines."""

from __future__ import annotations

import errno
import json
from contextlib import contextmanager
from dataclasses import asdict, replace
from pathlib import Path
from typing import TYPE_CHECKING

from chrys.foundation import guard
from chrys.foundation.platform.files import atomic_write_owner_only_bytes, secure_open_owner_only_binary
from chrys.foundation.util.lock import FileLock
from chrys.foundation.util.session_ids import normalized_session_id
from chrys.service.approval.actions import OPERATIONS
from chrys.service.approval.baseline_rules import Counterexample, Evidence, Rule, RuleSet

if TYPE_CHECKING:
    from collections.abc import Generator

    from chrys.foundation.models.workspace import Workspace

BASELINES_FILE = "approval-baselines.json"
MAX_RULES = 1000
_MAX_BYTES = 2 * 1024 * 1024
# Keep extra space for withdrawals even when proposals have filled their budget.
_MAX_STORE_BYTES = 2 * _MAX_BYTES
# If the filesystem cannot even create a guard, all bindings in this process
# must still stop matching. A later successful write can persist the warning.
_UNSAVED_PAUSES: set[Path] = set()
_PAUSE_NOTICE = (
    "Personalized approvals are paused because a withdrawal may not have been saved. "
    "Check storage, retry the affected learn or revoke commands and verify the rules "
    "before removing the pause file. Native approvals still apply."
)


def _counterexample(raw: object, lengths: tuple[int, ...]) -> Counterexample:
    if not isinstance(raw, list) or len(raw) not in lengths or not all(isinstance(x, str) for x in raw):
        raise ValueError("Malformed baseline counterexample")
    return Counterexample(*raw)


class BaselineStore:
    def __init__(self, config_dir: Path) -> None:
        self.path = config_dir / BASELINES_FILE
        self._pause = self.path.with_suffix(".paused").absolute()
        # A writer that cannot take the lock must not share a temporary marker
        # with an in-flight writer that will remove its own marker on success.
        self._blocked = self._pause.with_suffix(".blocked")

    def pause_reason(self) -> str | None:
        if self._pause in _UNSAVED_PAUSES:
            return (
                "Personalized approvals are paused in this process only. The withdrawal and pause file "
                "could not be saved. Stop other sessions, restore write access and retry before restarting."
            )
        markers = []
        for marker in (self._pause, self._blocked):
            try:
                marker.lstat()
            except FileNotFoundError:
                continue
            markers.append(str(marker))
        return f"{_PAUSE_NOTICE} Pause file: {', '.join(markers)}" if markers else None

    def _mark_pause(self, marker: Path) -> None:
        try:
            atomic_write_owner_only_bytes(marker, _PAUSE_NOTICE.encode())
        except OSError as error:
            _UNSAVED_PAUSES.add(self._pause)
            raise ValueError(self.pause_reason()) from error
        if marker == self._blocked:
            _UNSAVED_PAUSES.discard(self._pause)

    def _read(self) -> RuleSet:
        try:
            with secure_open_owner_only_binary(self.path) as handle:
                blob = handle.read(_MAX_STORE_BYTES + 1)
        except OSError as error:
            if error.errno == errno.ENOENT:
                return RuleSet({}, set(), set())
            raise
        if len(blob) > _MAX_STORE_BYTES:
            raise ValueError("Baseline file too large")
        doc = json.loads(blob)
        if not isinstance(doc, dict) or doc.get("version") not in (1, 2, 3, 4, 5):
            raise ValueError("Unknown baseline format")
        rows = doc.get("rules")
        if not isinstance(rows, list):
            raise ValueError("Invalid baseline list")
        if not all(isinstance(row, dict) and ("session_id" in row) == (doc["version"] >= 2) for row in rows):
            raise ValueError("Invalid baseline scope fields")
        samples = doc.get("counterexamples", [])
        if not isinstance(samples, list):
            raise ValueError("Invalid baseline counterexample list")
        lengths = (4, 5) if doc["version"] >= 4 else (4,)
        conflicts = {_counterexample(sample, lengths) for sample in samples}
        rules = []
        for row in rows:
            details = tuple(Evidence(**entry) for entry in row.pop("details", ()))
            if "candidate_withdrawal" in row:
                reason = _counterexample(row["candidate_withdrawal"], (5,))
                if reason not in conflicts:
                    raise ValueError("Missing candidate withdrawal evidence")
                if reason.operation != row.get("operation") or reason.workspace != row.get("workspace"):
                    raise ValueError("Invalid candidate withdrawal scope")
                row["candidate_withdrawal"] = reason
            rules.append(Rule(**row, details=details))
        if sum(rule.state != "revoked" for rule in rules) > MAX_RULES:
            raise ValueError("Too many approval baselines")
        by_id = {rule.id: rule for rule in rules}
        if doc["version"] >= 5:
            saved = doc.get("session_withdrawals")
            if not isinstance(saved, dict):
                raise ValueError("Missing session withdrawal history")
            events: set[tuple[str, str]] = set()
            for rule_id, keys in saved.items():
                if (
                    rule_id not in by_id
                    or not by_id[rule_id].session_id
                    or not isinstance(keys, list)
                    or not all(isinstance(key, str) and key for key in keys)
                ):
                    raise ValueError("Invalid session withdrawal history")
                events.update((rule_id, key) for key in keys)
        else:
            # Older versions kept processed session withdrawals only in review evidence.
            events = {
                (rule.id, key)
                for rule in rules
                if rule.session_id
                for key in rule.evidence
                if key.endswith(":negative")
            }
        return RuleSet(by_id, conflicts, events)

    def load(self) -> list[Rule]:
        return list(self._read().rules.values())

    def review(self) -> Generator[tuple[Rule, list[Counterexample], int]]:
        """Join shared evidence only when listing rules, outside the approval path."""
        state = self._read()
        history = sorted(state.history)
        for rule in state.rules.values():
            matching = [item for item in history if item == rule.candidate_withdrawal or item.matches(rule)]
            yield rule, matching[:64], len(matching)

    def applicable_rules(
        self, root: str, workspace: str, operation: str, path: str, session_id: str | None = None
    ) -> tuple[Rule, ...]:
        """Return the session veto, or the active rules from the closest matching scope."""
        if operation not in OPERATIONS:
            return ()
        current = normalized_session_id(session_id) if session_id else None
        shared = []
        local = []
        try:
            with guard.current().approval_storage():
                rules = self.load()
                if self.pause_reason():
                    return ()
            for rule in rules:
                # Discarding an ungranted session candidate must not create a veto.
                if rule.candidate_withdrawal is not None:
                    continue
                if current is not None and rule.session_id == current and rule.state == "revoked":
                    if rule.covers(root, workspace, operation, path, withdrawal=True):
                        return (rule,)
                    continue
                if rule.state != "active" or not rule.covers(root, workspace, operation, path, withdrawal=False):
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

    def activate(
        self,
        rule_id: str,
        *,
        session_id: str | None = None,
        bind_workspace: Workspace | None = None,
        selector: str | None = None,
    ) -> Rule:
        with self._transaction() as state:
            if reason := self.pause_reason():
                raise ValueError(reason)
            rule = state.select(rule_id, session_id)
            if rule.operation not in OPERATIONS:
                raise ValueError(f"This operation is no longer supported: {rule.operation}")
            if bind_workspace is not None:
                rule = state.bind(rule, bind_workspace)
            if selector is not None and selector != rule.selector:
                rule = state.widen(rule, selector)
            active = replace(rule, state="active", candidate_withdrawal=None)
            state.rules[active.id] = active
        return active

    def revoke(self, rule_id: str, *, session_id: str | None = None) -> Rule:
        with self._transaction(withdrawal=True) as state:
            revoked = replace(state.select(rule_id, session_id), state="revoked", candidate_withdrawal=None)
            state.rules[revoked.id] = revoked
        return revoked

    def propose(self, candidates: list[Rule]) -> None:
        if candidates:
            with self._transaction() as state:
                state.add_candidates(candidates)

    def withdraw(self, conflicts: tuple[Counterexample, ...], local: tuple[Rule, ...]) -> set[str]:
        if not conflicts and not local:
            return set()
        with self._transaction(withdrawal=True) as state:
            return state.withdraw(conflicts, local)

    @contextmanager
    def _transaction(self, *, withdrawal: bool = False) -> Generator[RuleSet]:
        try:
            with self._locked_update(withdrawal=withdrawal) as state:
                yield state
        except OSError as error:
            if not withdrawal:
                raise
            self._mark_pause(self._blocked)
            raise ValueError(f"Withdrawal failed ({error}). {self.pause_reason()}") from error

    @contextmanager
    def _locked_update(self, *, withdrawal: bool) -> Generator[RuleSet]:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with FileLock(self.path.with_suffix(".lock"), timeout=2):
            original = self._read()
            state = RuleSet(original.rules.copy(), original.history.copy(), original.session_withdrawals.copy())
            yield state
            if state == original:
                return
            if not withdrawal:
                self._write(state, withdrawal=False)
                return

            # Publish a durable veto before replacing the store. A crash or failed
            # write must not leave the old grants usable. Never clear an earlier
            # failure just because an unrelated withdrawal succeeded.
            already_paused = self.pause_reason() is not None
            if self._pause in _UNSAVED_PAUSES:
                self._mark_pause(self._blocked)
                already_paused = True
            elif not already_paused:
                self._mark_pause(self._pause)
            try:
                self._write(state, withdrawal=True)
                if not already_paused:
                    self._pause.unlink()
            except (OSError, ValueError) as error:
                raise ValueError(f"Withdrawal failed ({error}). {self.pause_reason()}") from error

    def _write(self, state: RuleSet, *, withdrawal: bool) -> None:
        rules, history = state.rules, state.history
        # Older readers must fail closed when a session exception exists.
        with_details = any(rule.details or rule.user_selected_scope for rule in rules.values())
        identified_conflicts = any(sample.evidence_id for sample in history)
        scoped_format = (
            identified_conflicts or with_details or any(rule.session_id is not None for rule in rules.values())
        )
        rows = [asdict(rule) for rule in rules.values()]
        for row in rows:
            if row["candidate_withdrawal"] is None:
                del row["candidate_withdrawal"]
            if not row["details"]:
                del row["details"]
            if not row["user_selected_scope"]:
                del row["user_selected_scope"]
        if not scoped_format:
            for row in rows:
                del row["session_id"]
        doc = {
            "version": 4 if identified_conflicts else 3 if with_details else 2 if scoped_format else 1,
            "rules": rows,
            "counterexamples": [sample if sample.evidence_id else sample[:4] for sample in sorted(history)],
        }
        if state.session_withdrawals:
            events: dict[str, list[str]] = {}
            for rule_id, key in sorted(state.session_withdrawals):
                events.setdefault(rule_id, []).append(key)
            doc.update(version=5, session_withdrawals=events)
        data = json.dumps(doc, indent=2).encode()
        # Counterexamples and session vetoes never compete with grants for
        # the rule count. The byte limit still bounds the complete document.
        if len(data) > (_MAX_STORE_BYTES if withdrawal else _MAX_BYTES):
            raise ValueError("Approval baseline storage is full")
        if sum(rule.state != "revoked" for rule in rules.values()) > MAX_RULES:
            raise ValueError("Too many approval baselines")
        atomic_write_owner_only_bytes(self.path, data)

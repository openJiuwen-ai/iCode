# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Decide what a saved observation can establish, independently of its decision maker."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Literal

from chrys.foundation.models.workspace import same_directory
from chrys.service.approval.baseline_rules import Counterexample, Evidence, Rule, path_pattern, same_target

type DecisionSource = Literal["user", "judge", "auto", "unknown"]
type EvidenceKind = Literal["approval", "observation", "negative", "baseline"]
type Context = Literal["recorded", "legacy", "missing"]


def decision_source(value: object) -> DecisionSource:
    if value == "user":
        return "user"
    if value == "judge":
        return "judge"
    if value == "auto":
        return "auto"
    return "unknown"


SESSION_SCOPE = re.compile(
    r"(?:仅|只)?(?:在|限)?(?:本次|这次|本|当前|这个)(?:会话|对话)(?:期间|中|里|内)?|"
    r"\b(?:(?:only |just )?(?:in |for |during )?(?:the rest of )?(?:this|the current) (?:session|conversation))(?: only)?\b",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class Example:
    id: str
    turn: int | str
    query: str
    root: str
    workspace: str
    operation: str
    path: str
    decision_source: DecisionSource
    session_id: str | None = None
    session_only: bool = False

    user_message_refs: tuple[str, ...] = ()
    context: Context = "legacy"
    kind: EvidenceKind = "approval"

    @property
    def _has_guidance(self) -> bool:
        # Legacy approvals can still support exact candidates from the call alone.
        return self.context == "legacy" or (self.context == "recorded" and bool(self.query.strip()))

    @property
    def can_suggest(self) -> bool:
        return self._has_guidance and self.kind in {"approval", "observation"}

    @property
    def can_withdraw(self) -> bool:
        # A verified human rejection or edit establishes opposition to the
        # proposed action independently of the original prompt.
        return (
            self.kind == "negative"
            and (self.decision_source == "user" or self._has_guidance)
            and (not self.session_only or self.session_id is not None)
        )

    def same_action(self, other: Example) -> bool:
        """A back-reference can combine calls only when their targets are unambiguous."""
        return (
            self.workspace == other.workspace
            and self.operation == other.operation
            and (self.root == other.root or same_directory(self.root, other.root))
            and same_target(self.root, self.path, other.path) is True
        )

    def counterexample(self) -> Counterexample:
        return Counterexample(self.root, self.workspace, self.operation, self.path, self.id)

    def blocks(self, rule: Rule) -> bool:
        if not self.can_withdraw or (self.session_only and rule.session_id != self.session_id):
            return False
        return self.counterexample().matches(rule)

    def session_withdrawal(self) -> Rule:
        if self.session_id is None or not self.session_only or not self.can_withdraw:
            raise ValueError("Missing session withdrawal evidence")
        evidence_id = self.counterexample().session_evidence_id
        return Rule(
            self.root,
            self.workspace,
            self.operation,
            self.path,
            path_pattern(self.path),
            "revoked",
            (evidence_id,),
            self.session_id,
            (
                Evidence(
                    evidence_id,
                    self.decision_source,
                    user_message_refs=self.user_message_refs,
                    path=self.path,
                    context=self.context,
                    origin_session_id=self.session_id,
                    workspace=self.workspace,
                    session_scope=self.session_id,
                ),
            ),
        )

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Single-winner approval attempt state machine and synchronous side-effect gates."""

from __future__ import annotations

from collections.abc import Mapping
from typing import TYPE_CHECKING, Any, Literal

from chrys.foundation.models.execution_validity import ALWAYS_VALID, ExecutionValidity
from chrys.service.trajectory.approvals import ApprovalDecider, ApprovalTrace

if TYPE_CHECKING:
    from chrys.foundation.events.types import ApprovalResponse

ApprovalAttemptState = Literal["pending", "decided", "no_preview", "expired", "closed"]
ApprovalHookKind = Literal["requested", "resolved", "modified_args"]


class ApprovalAttempt:
    """Binds one approval request and every side effect to a fixed execution lifetime.

    Transitions are strictly synchronous (no ``await`` between checking validity
    and claiming a side-effect permit):

    * ``pending`` → ``decided`` on the first valid response, including an
      unanswered request that denies execution without a human decision.
    * ``pending`` → ``no_preview`` on a valid frontend ``no_preview`` settlement
      (no human or judge decision).
    * ``pending`` → ``expired`` on explicit :meth:`expire` or validity failure.
    * ``decided`` / ``no_preview`` → ``expired`` once the bound validity fails.
    * Any state → ``closed`` once cleanup finishes.

    Each downstream side effect (request publish, judge review, observer hooks,
    argument-update event, remember-grant write, tool execution / ACP allow)
    acquires its permit through this object. Finalization of ``ApprovalTrace``
    and pending decision metadata is idempotent across all exits.
    """

    __slots__ = (
        "_arguments_modified",
        "_cancel_published",
        "_decider",
        "_decision_record",
        "_execution_committed",
        "_finalized",
        "_hooks_started",
        "_judge_audit",
        "_publish_started",
        "_remember_committed",
        "_resolution_reason",
        "_response",
        "_review_published",
        "_state",
        "_trace",
        "validity",
    )

    def __init__(
        self,
        *,
        validity: ExecutionValidity = ALWAYS_VALID,
        decision_record: dict[str, str] | None = None,
    ) -> None:
        self.validity = validity
        self._decision_record = decision_record
        self._trace: ApprovalTrace | None = None
        self._state: ApprovalAttemptState = "pending"
        self._response: ApprovalResponse | None = None
        self._decider = ""
        self._publish_started = False
        self._review_published = False
        self._hooks_started: set[str] = set()
        self._remember_committed = False
        self._execution_committed = False
        self._cancel_published = False
        self._finalized = False
        self._resolution_reason = ""
        self._arguments_modified = False
        self._judge_audit: Mapping[str, Any] | None = None

    @property
    def is_expired(self) -> bool:
        self._sync_expiry()
        return self._state == "expired"

    @property
    def decided(self) -> bool:
        return self._sync_expiry() and self._state == "decided"

    @property
    def unanswered(self) -> bool:
        """The frontend ended the wait without a decision by a person or judge."""
        return self._response is not None and self._response.outcome not in {"user", "judge"}

    @property
    def no_preview(self) -> bool:
        return self._sync_expiry() and self._state == "no_preview"

    def attach_trace(self, trace: ApprovalTrace | None) -> None:
        self._trace = trace

    def record_judge_audit(self, audit: Mapping[str, Any] | None) -> None:
        if audit is not None:
            self._judge_audit = audit

    def set_resolution_details(self, *, reason: str = "", arguments_modified: bool = False) -> None:
        self._resolution_reason = reason
        self._arguments_modified = arguments_modified

    def expire(self) -> None:
        """Synchronously expire an undecided attempt before cancelling/draining the judge.

        Leaves trace finalization to the caller's post-drain exit so any late
        owner-only judge audit recorded during drain is preserved.
        """
        if self._state == "pending":
            self._state = "expired"

    def _sync_expiry(self) -> bool:
        if self._state == "closed":
            return False
        if not self.validity.is_valid:
            self._state = "expired"
            return False
        return self._state != "expired"

    # ── synchronous side-effect permits ──────────────────────────────

    def try_start_publish(self) -> bool:
        if not self._sync_expiry() or self._state != "pending" or self._publish_started:
            return False
        self._publish_started = True
        return True

    def can_judge(self) -> bool:
        return self._sync_expiry() and self._state == "pending"

    def try_start_review_publish(self) -> bool:
        if not self._sync_expiry() or self._state != "pending" or self._review_published:
            return False
        self._review_published = True
        return True

    def try_accept_decision(self, response: ApprovalResponse, *, by_user: bool) -> bool:
        if not self._sync_expiry() or self._state != "pending":
            return False
        self._state = "decided"
        self._response = response
        if self.unanswered:
            self._decider = ApprovalDecider.NONE
        else:
            self._decider = ApprovalDecider.USER if by_user and response.outcome == "user" else ApprovalDecider.JUDGE
        return True

    def try_accept_no_preview(self, response: ApprovalResponse) -> bool:
        """Accept a valid frontend ``no_preview`` settlement without claiming a decision."""
        if not self._sync_expiry() or self._state != "pending":
            return False
        self._state = "no_preview"
        self._response = response
        self._decider = ""
        return True

    def try_start_hook(self, kind: ApprovalHookKind) -> bool:
        if not self._sync_expiry() or kind in self._hooks_started:
            return False
        if kind == "requested":
            if self._state != "pending":
                return False
        elif kind == "resolved":
            if self._state != "decided" or self._decider != ApprovalDecider.USER:
                return False
        elif kind == "modified_args" and (
            self._state != "decided" or self._response is None or not self._response.approved
        ):
            return False
        self._hooks_started.add(kind)
        return True

    def can_publish_args_updated(self) -> bool:
        return (
            self._sync_expiry() and self._state == "decided" and self._response is not None and self._response.approved
        )

    def try_commit_remember(self) -> bool:
        if (
            not self._sync_expiry()
            or self._state != "decided"
            or self._response is None
            or not self._response.approved
            or self._decider != ApprovalDecider.USER
            or self._remember_committed
        ):
            return False
        self._remember_committed = True
        return True

    def try_commit_execution(self) -> bool:
        if (
            not self._sync_expiry()
            or self._state != "decided"
            or self._response is None
            or not self._response.approved
            or self._execution_committed
        ):
            return False
        self._execution_committed = True
        return True

    def try_claim_cancel_publish(self) -> bool:
        """Claim the one-shot right to publish ``ApprovalCancelled`` for an unanswered request."""
        if not self._publish_started or self._cancel_published or self._response is not None:
            return False
        self._cancel_published = True
        return True

    # ── idempotent synchronous finalization ──────────────────────────

    def _update_decision_status(self, status: str, *, reason: str = "") -> None:
        if self._decision_record is None:
            return
        self._decision_record["status"] = status
        if reason:
            self._decision_record["reason"] = reason
        else:
            self._decision_record.pop("reason", None)

    def finalize_approved_execution(self, *, reason_code: str | None = None) -> None:
        """Finalize trace and decision metadata synchronously at execution commit."""
        if self._finalized:
            return
        self._finalized = True
        self._update_decision_status("user_approved", reason=self._resolution_reason)
        if self._trace is not None:
            resolved_reason = (
                reason_code if reason_code is not None else ("user_reason" if self._resolution_reason else "")
            )
            self._trace.resolved_soon(
                approved=True,
                decider=self._decider or ApprovalDecider.USER,
                reason_code=resolved_reason,
                arguments_modified=self._arguments_modified,
                judge_audit=self._judge_audit,
            )

    def finalize_blocked(self, reason_code: str) -> None:
        """Finalize an approved decision blocked by a non-expired hook or commit refusal."""
        if self._finalized:
            return
        if not self._sync_expiry():
            self.finalize_expired()
            return
        self._finalized = True
        self._update_decision_status("user_approved", reason=self._resolution_reason)
        if self._trace is not None:
            self._trace.resolved_soon(
                approved=True,
                decider=self._decider or ApprovalDecider.USER,
                reason_code=reason_code,
                arguments_modified=self._arguments_modified,
                judge_audit=self._judge_audit,
            )

    def finalize_denied(self, *, reason_code: str | None = None) -> None:
        """Deny the call, distinguishing a decision from an unanswered request."""
        if self._finalized:
            return
        if not self._sync_expiry():
            self.finalize_expired()
            return
        self._finalized = True
        if self._response is not None and self.unanswered:
            self._update_decision_status("approval_unanswered", reason=self._resolution_reason)
            if self._trace is not None:
                self._trace.interrupted_soon(reason_code=self._response.outcome, judge_audit=self._judge_audit)
            return
        self._update_decision_status("user_rejected", reason=self._resolution_reason)
        if self._trace is not None:
            resolved_reason = (
                reason_code if reason_code is not None else ("user_reason" if self._resolution_reason else "")
            )
            self._trace.resolved_soon(
                approved=False,
                decider=self._decider or ApprovalDecider.USER,
                reason_code=resolved_reason,
                arguments_modified=False,
                judge_audit=self._judge_audit,
            )

    def finalize_no_preview(self, *, reason_code: str = "call_failed") -> None:
        """Finalize a valid ``no_preview`` settlement without fabricating a human decision."""
        if self._finalized:
            return
        if not self._sync_expiry():
            self.finalize_expired()
            return
        self._finalized = True
        if self._trace is not None:
            self._trace.interrupted_soon(reason_code=reason_code, judge_audit=self._judge_audit)

    def finalize_expired(self, *, reason_code: str = "interrupted") -> None:
        """Finalize an expired, cancelled, or failed approval without claiming execution."""
        if self._finalized:
            return
        self._finalized = True
        if self._state != "closed":
            self._state = "expired"
        expired_status = "approval_expired" if not self.validity.is_valid else "approval_cancelled"
        self._update_decision_status(expired_status)
        if self._trace is not None:
            self._trace.interrupted_soon(reason_code=reason_code, judge_audit=self._judge_audit)

    def close(self) -> None:
        self._state = "closed"

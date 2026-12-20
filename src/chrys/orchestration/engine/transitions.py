# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Request-local settlement shared by a transition's protected child steps.

Only the public engine handler writes the command's immutable result.
Collaborators record facts into the private ``Transition`` accumulator at their
actual commit and refusal boundaries, including child tasks that finish a
committed step after the requester has been cancelled. Once settled, further
writes from lingering context copies are ignored.
"""

from __future__ import annotations

from contextvars import ContextVar
from dataclasses import dataclass

from chrys.foundation.config.errors import ConfigError
from chrys.foundation.errors.display import display_fields
from chrys.foundation.events.types import (
    Error,
    RollbackResult,
    SessionTransitionResult,
    Warning,
    WorkspaceUpdated,
)


@dataclass
class Transition:
    """Mutable request-local accumulator sealed into a frozen result on exit."""

    request_id: str
    session_id: str | None = None
    committed: bool = False
    error: Error | Warning | None = None
    rollback: RollbackResult | None = None
    workspace_update: WorkspaceUpdated | None = None
    missing_cwd: str | None = None
    completed: bool = False
    settled: bool = False
    # Only the incoming build in this transition needs the preflight result.
    requires_plugin_state: bool = False

    def freeze(self, *, runtime_session_id: str | None) -> SessionTransitionResult:
        """Seal this transition and return its immutable public result."""
        self.settled = True
        return SessionTransitionResult(
            request_id=self.request_id,
            session_id=self.session_id,
            committed=self.committed,
            runtime_session_id=runtime_session_id,
            error=self.error,
            rollback=self.rollback,
            workspace_update=self.workspace_update,
            missing_cwd=self.missing_cwd,
        )


current_transition: ContextVar[Transition | None] = ContextVar("session_transition", default=None)


class TransitionRejected(RuntimeError):
    """Carry a typed refusal through shared build helpers without losing its fields."""

    def __init__(self, error: Error) -> None:
        super().__init__(error.message)
        self.error = error


def _active_transition() -> Transition | None:
    transition = current_transition.get()
    return transition if transition is not None and not transition.settled else None


def transition_is_active() -> bool:
    """Whether this context still belongs to an unsettled request."""
    return _active_transition() is not None


def transition_committed() -> None:
    """Record a durable write or runtime handoff before the next await."""
    if (transition := _active_transition()) is not None:
        transition.committed = True


def transition_complete(error: Error | Warning | None = None) -> None:
    """Record the core's outcome without settling the public command yet."""
    if (transition := _active_transition()) is not None:
        transition.completed = True
        if error is not None:
            transition.error = error


def transition_rollback(result: RollbackResult) -> None:
    """Attach the rollback payload owned by the active transition."""
    if (transition := _active_transition()) is not None:
        transition.rollback = result


def transition_workspace_update(update: WorkspaceUpdated) -> None:
    """Attach the installed workspace snapshot at its commit boundary."""
    if (transition := _active_transition()) is not None:
        transition.workspace_update = update


def transition_missing_cwd(path: str) -> None:
    """Record the missing working directory that caused a restore refusal."""
    if (transition := _active_transition()) is not None:
        transition.missing_cwd = path


def transition_exception(exc: Exception, *, code: str, session_id: str | None = None) -> Error:
    """Use the same diagnostic mapping as AgentLoader, preserving wrapped hints."""
    if isinstance(exc, TransitionRejected):
        return exc.error
    display, hint = (exc.display, exc.display_hint) if isinstance(exc, ConfigError) else display_fields(exc)
    return Error(code=code, message=str(exc), display_message=display, display_hint=hint, session_id=session_id)

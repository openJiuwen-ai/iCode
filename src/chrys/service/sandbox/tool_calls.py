# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Bind the approval middleware to the active process sandbox, if any."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Protocol

from chrys.foundation import guard

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from chrys.foundation.models.execution_validity import ExecutionValidity


class ToolCallHost(Protocol):
    """What a tool call's approval middleware offers the guard."""

    @property
    def session_id(self) -> str | None: ...

    @property
    def workspace_roots(self) -> list[str]: ...

    @property
    def workspace_cwd(self) -> str | None: ...

    @property
    def execution_validity(self) -> ExecutionValidity:
        """Capture at call entry; recheck after awaits and before granting access."""
        ...

    @property
    def can_request(self) -> bool:
        """False for sub-agents: they share their parent's grants but can't ask for more."""
        ...

    def tool_kind(self, context: Any) -> str: ...

    def tool_call_id(self, context: Any) -> str: ...

    def may_ask(self) -> bool:
        """Whether the person can be asked now (manual approval)."""
        ...

    def user_messages(self) -> list[str]: ...

    async def ask(self, context: Any, *, path: str, tool_name: str, kind: str, intent: str, offer: Any) -> Any:
        """Ask about *path* within this execution; None if no human decision exists.

        Apply an approved grant synchronously after checking execution_validity.
        Access approval is separate from ordinary tool approval and execution.
        """
        ...

    def refuse(self, context: Any, message: str) -> None:
        """End the call with *message* as its result, recorded as refused by the guard."""
        ...

    async def publish(self, event: Any) -> None: ...


class ToolCalls(Protocol):
    """A guard's part in one agent's tool calls."""

    async def run(self, context: Any, proceed: Callable[[], Awaitable[None]]) -> None:
        """Run the call within the guard's scope, asking or refusing first as needed; *proceed* runs it."""
        ...

    def prepare_workspace_activation(self) -> Callable[[], None]:
        """Resolve the candidate roots and return a callback for a successful installation."""
        ...

    def end_turn(self) -> None:
        """End the logical turn's temporary grants; retain session grants."""
        ...

    def close(self) -> None:
        """Release this owner; the last owner discards temporary scope grants. Safe to repeat."""
        ...


class _NoToolCalls:
    async def run(self, context: Any, proceed: Callable[[], Awaitable[None]]) -> None:
        await proceed()

    def prepare_workspace_activation(self) -> Callable[[], None]:
        return lambda: None

    def end_turn(self) -> None:
        return None

    def close(self) -> None:
        return None


def attach(host: ToolCallHost) -> ToolCalls:
    runtime = guard.current().active_runtime()
    if runtime is None:
        return _NoToolCalls()
    from chrys.service.sandbox.process_calls import SandboxToolCalls

    return SandboxToolCalls(runtime, host)

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""In-process iCode approval controls. A binding belongs to one running host."""

from __future__ import annotations

from typing import TYPE_CHECKING

from chrys.foundation.events.types import ApprovalDefaultWrite, ApprovalModeResult, SetApprovalMode
from chrys.service.approval.policy import ApprovalMode

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from chrys.foundation.events.bus import EventBus

__all__ = ["ApprovalDefaultWrite", "ApprovalMode", "ApprovalModeResult", "ApprovalModes"]


class ApprovalModes:
    """Bind once per host. Only a host with an ordered writer can change defaults."""

    def __init__(
        self,
        bus: EventBus,
        *,
        session_id: str | None = None,
        reserve_write: Callable[[str], Awaitable[ApprovalDefaultWrite]] | None = None,
    ) -> None:
        self._bus = bus
        self._session_id = session_id
        self._reserve_write = reserve_write

    async def set_mode(self, mode: str, *, save_default: bool = False) -> ApprovalModeResult:
        """Apply a mode and optionally wait for its own write receipt.

        Concurrent calls may finish out of order. Compare revisions within
        the same host when projecting the latest result into a view.
        """
        target = ApprovalMode(mode)
        if save_default and self._reserve_write is None:
            raise PermissionError("This binding can only change the session approval mode.")
        command = SetApprovalMode(
            mode=target.value,
            session_id=self._session_id,
            reserve_write=self._reserve_write if save_default else None,
        )
        try:
            await self._bus.publish(command, raise_handler_errors=True, isolate_handler_cancellation=True)
        except Exception:
            # EventBus logs every handler failure. An unrelated observer cannot
            # turn an already applied and acknowledged change into a failure.
            if command.result is None:
                raise
        if command.result is None:
            raise RuntimeError("Approval mode change did not reach an active session.")
        return command.result

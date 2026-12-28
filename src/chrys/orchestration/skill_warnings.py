# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Route skill diagnostics from agent initialization and refresh to the owning session."""

from __future__ import annotations

from typing import TYPE_CHECKING

from chrys.foundation.events.types import Warning

if TYPE_CHECKING:
    from collections.abc import Iterable

    from chrys.foundation.events.bus import EventBus
    from chrys.service.skills.model import SkillProviderWarning


async def publish_skill_warnings(
    bus: EventBus | None,
    warnings: Iterable[SkillProviderWarning],
    *,
    session_id: str | None,
    request_id: str = "",
) -> None:
    """Sub-agents share the chat or workflow session, even when their model requests use a separate route."""
    if bus is None:
        return
    for warning in warnings:
        await bus.publish(
            Warning(
                request_id=request_id,
                code=warning.code,
                message=warning.message,
                display_message=warning.display_message,
                session_id=session_id,
            ),
            isolate_handler_cancellation=True,
        )

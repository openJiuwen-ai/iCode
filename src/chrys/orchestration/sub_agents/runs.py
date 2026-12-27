# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Completed conversations belong to a registration. Work in progress belongs to its parent pass."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from chrys.foundation.text.model_json import reminder_json
from chrys.foundation.text.tokenizer import MixedLanguageTokenizer

if TYPE_CHECKING:
    import asyncio
    from typing import Any

    from chrys.kernel import AgentSession
    from chrys.kernel.delegation import ActiveRun
    from chrys.service.agent_middleware.system_reminder import ServiceCatalogs


@dataclass(slots=True)
class ChildSession:
    profile: str
    route_id: str
    task: str = ""
    session: AgentSession | None = None
    catalogs: ServiceCatalogs | None = None


class Conversations:
    """Idle sessions in settlement order. An accepted follow-up consumes its old key."""

    def __init__(self, limit: int) -> None:
        self.limit = limit
        self.active: dict[str, ActiveRun] = {}
        self.publishers: set[asyncio.Task[Any] | None] = set()
        self.idle: dict[str, ChildSession] = {}

    def retain(self, run_id: str, child: ChildSession) -> None:
        self.idle[run_id] = child
        if len(self.idle) > self.limit:
            del self.idle[next(iter(self.idle))]

    def listing(self, ceiling: int | None) -> str:
        rows: list[dict[str, str | bool]] = [
            {"run_id": r.run_id, "profile": r.profile, "task": r.task, "status": "paused" if r.paused else "running"}
            for r in self.active.values()
        ]
        rows.extend(
            {"run_id": key, "profile": c.profile, "task": c.task, "status": "completed", "can_follow_up": True}
            for key, c in reversed(self.idle.items())
        )
        text = reminder_json({"runs": rows})
        count = MixedLanguageTokenizer().count_tokens
        if not ceiling or count(text) <= ceiling:
            return text
        # Keep IDs and states ahead of task previews. Measure complete JSON including the omitted count.
        for row in rows:
            del row["task"]
        text = reminder_json({"runs": rows})
        if count(text) <= ceiling:
            return text
        low, high = 0, len(rows) - 1
        while low < high:
            mid = (low + high + 1) // 2
            if count(reminder_json({"runs": rows[:mid], "omitted": len(rows) - mid})) <= ceiling:
                low = mid
            else:
                high = mid - 1
        return reminder_json({"runs": rows[:low], "omitted": len(rows) - low})

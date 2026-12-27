# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared subagent registration checks and the model-facing profile list."""

from __future__ import annotations

from typing import TYPE_CHECKING

from chrys.foundation.text.model_json import reminder_json

if TYPE_CHECKING:
    from collections.abc import Iterable

    from chrys.service.profiles.agents.schema import AgentProfile, SubAgentRef


def profile_description(ref: SubAgentRef, child: AgentProfile) -> str:
    """Use the same alias description for approval targets and model reminders."""
    description = (
        ref.tool_description.strip()
        or child.description.strip()
        or f"Delegate task to {child.display_name or child.name}"
    )
    return " ".join(description.split())


def delegation_tip(entries: Iterable[tuple[SubAgentRef, AgentProfile]], names: list[str], total: int) -> str:
    """Show only registered profiles, in declaration order, including external agents."""
    lines = [f"Available profiles for sub_agent(action='start', profile=..., prompt=...) (max {total} concurrent):"]
    for ref, child in entries:
        name = ref.tool_name or child.name
        if name in names:
            description = profile_description(ref, child)
            limit = f" (max {ref.max_concurrency})" if ref.max_concurrency < total else ""
            lines.append(f"- {reminder_json(name)}{limit}: {description}")
    return "\n".join(lines)

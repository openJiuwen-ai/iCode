# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Which of a profile's sub-agent references become tools, shared by the chat and workflow builders."""

from __future__ import annotations

import os
from typing import TYPE_CHECKING, Literal

from chrys.service.tools.names import reserved_delegation_names

if TYPE_CHECKING:
    from collections.abc import Iterable

    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.agents.schema import AgentProfile, SubAgentRef

ACP_SUB_AGENT_DEPTH_LIMIT = 3
"""External ACP sub-agents stop nesting at this depth; the spawn layer raises the counter per child."""

type SubAgentRegistrationState = Literal["missing", "empty_command", "depth_limit", "registered"]


def acp_sub_agent_depth() -> int:
    """How many external ACP parents this process already runs under."""
    try:
        return max(0, int(os.environ.get("CHRYS_ACP_SUBAGENT_DEPTH", "0")))
    except ValueError:
        return 0


def sub_agent_registration_state(profile: AgentProfile | None, *, acp_depth: int) -> SubAgentRegistrationState:
    """Whether a referenced sub-agent profile is registered as a tool, and if not, why."""
    if profile is None:
        return "missing"
    if profile.acp is not None and not profile.acp.command:
        return "empty_command"
    if profile.acp is not None and acp_depth >= ACP_SUB_AGENT_DEPTH_LIMIT:
        return "depth_limit"
    return "registered"


def registered_sub_agents(
    agent: AgentProfile, children: AgentProfileRegistry
) -> list[tuple[SubAgentRef, AgentProfile]]:
    """Resolve only the children that will claim an alias at runtime."""
    depth = acp_sub_agent_depth()
    return [
        (ref, child)
        for ref in agent.sub_agents.agents
        if (child := children.get(ref.profile)) and sub_agent_registration_state(child, acp_depth=depth) == "registered"
    ]


def validate_sub_agent_aliases(entries: Iterable[tuple[SubAgentRef, AgentProfile]], taken: Iterable[str] = ()) -> None:
    occupied = reserved_delegation_names()
    occupied.update(taken)
    for ref, child in entries:
        alias = ref.tool_name or child.name
        if alias in occupied:
            raise ValueError(f"Subagent profiles need distinct aliases. Name {alias!r} is taken.")
        occupied.add(alias)

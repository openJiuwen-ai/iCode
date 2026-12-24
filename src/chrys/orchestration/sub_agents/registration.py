# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Which of a profile's sub-agent references become tools, shared by the chat and workflow builders."""

from __future__ import annotations

from chrys.service.profiles.agents.registration import (
    ACP_SUB_AGENT_DEPTH_LIMIT,
    SubAgentRegistrationState,
    acp_sub_agent_depth,
    sub_agent_registration_state,
)

__all__ = [
    "ACP_SUB_AGENT_DEPTH_LIMIT",
    "SubAgentRegistrationState",
    "acp_sub_agent_depth",
    "sub_agent_registration_state",
    "sub_agent_skip_reason",
]


def sub_agent_skip_reason(state: SubAgentRegistrationState, *, acp_depth: int) -> str:
    """The logged reason for a non-registered state."""
    if state == "empty_command":
        return "empty ACP command"
    if state == "depth_limit":
        return f"ACP recursion depth {acp_depth} reached"
    return "profile not found"

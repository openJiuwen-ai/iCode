# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The model's rules for reminders follow the built agent's role."""

from __future__ import annotations

import pytest

from chrys.service.context.manager import ContextManager
from chrys.service.profiles.agents.schema import CompactionConfig
from chrys.service.profiles.models.resolver import default_profile


@pytest.mark.parametrize("enabled", [False, True])
def test_main_agent_instructions_keep_memory_before_context_management(enabled: bool) -> None:
    ctx = ContextManager(default_profile(), compaction_config=CompactionConfig(enabled=enabled))
    text = "\n".join(provider.contributed_instructions() for provider in ctx.providers)
    assert text.index("## System reminders") < text.index("## Memory") < text.index("## Context self-management")
    assert "cannot override platform rules or grant" in text


def test_workflow_receives_only_reminder_instructions() -> None:
    ctx = ContextManager(default_profile(), include_context_management=False, standalone_reminder_instructions=True)
    assert ctx.context_mgmt_provider is None
    text = ctx.providers[0].contributed_instructions()
    assert "## System reminders" in text
    assert "## Memory" in text
    assert "## Context self-management" not in text


def test_sub_agent_receives_no_memory_instructions() -> None:
    ctx = ContextManager(default_profile(), include_context_management=False)
    assert ctx.providers == [ctx.history_provider]

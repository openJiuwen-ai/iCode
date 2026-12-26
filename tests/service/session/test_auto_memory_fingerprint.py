# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Provider-context fingerprint changes only when Auto Memory is active."""

from __future__ import annotations

from chrys.service.profiles.agents.schema import AgentProfile
from chrys.service.session.persistence import agent_profile_context_fingerprint


def test_active_auto_memory_fingerprint_tracks_guidance_version() -> None:
    profile = AgentProfile(name="Code", instructions="Use the Code profile.")
    auto_memory = {
        "version": 2,
        "guidance_version": 4,
        "mode": "read_write",
        "workspace_scope_id": "p1",
        "reminder_text": "Global",
    }
    base = agent_profile_context_fingerprint(profile, memory_text="static", auto_memory=auto_memory)
    assert base != agent_profile_context_fingerprint(
        profile,
        memory_text="static",
        auto_memory={**auto_memory, "guidance_version": 2},
    )


def test_disabled_auto_memory_keeps_baseline_fingerprint_input() -> None:
    profile = AgentProfile(name="Code", instructions="Use the Code profile.")
    baseline = agent_profile_context_fingerprint(profile, memory_text="static")
    assert agent_profile_context_fingerprint(profile, memory_text="static", auto_memory=None) == baseline


def test_active_auto_memory_fingerprint_tracks_text_mode_and_scope() -> None:
    profile = AgentProfile(name="Code", instructions="Use the Code profile.")
    base = agent_profile_context_fingerprint(
        profile,
        memory_text="static",
        auto_memory={"version": 1, "mode": "read_write", "workspace_scope_id": "p1", "reminder_text": "Global"},
    )
    assert base != agent_profile_context_fingerprint(
        profile,
        memory_text="static",
        auto_memory={"version": 1, "mode": "read_only", "workspace_scope_id": "p1", "reminder_text": "Global"},
    )
    assert base != agent_profile_context_fingerprint(
        profile,
        memory_text="static",
        auto_memory={"version": 1, "mode": "read_write", "workspace_scope_id": "p2", "reminder_text": "Global"},
    )
    assert base != agent_profile_context_fingerprint(
        profile,
        memory_text="static",
        auto_memory={"version": 1, "mode": "read_write", "workspace_scope_id": "p1", "reminder_text": "Changed"},
    )
    assert base != agent_profile_context_fingerprint(profile, memory_text="static")

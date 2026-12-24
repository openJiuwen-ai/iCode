# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared hidden-skill fixture and model-request assertions for frontend tests."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest

from chrys.foundation.config.settings_store import LoadedSettings
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.profiles.agents.schema import AgentProfile, SkillsConfig
from chrys.service.skills.constants import EMPTY_SKILL_CATALOG
from chrys.service.state.store import JsonFileStateStore
from tests.orchestration import _session_host_helpers as host_helpers

SKILL = "receipts"
BODY = "Receipt 5824."
FINAL = "Done."
CASES = (
    pytest.param(f"/{SKILL} explain", True, id="slash"),
    pytest.param(f"Use the {SKILL} skill", False, id="prose"),
)


def write_hidden_skill(root: Path) -> Path:
    folder = root / SKILL
    folder.mkdir(parents=True)
    (folder / "SKILL.md").write_text(
        f"---\nname: {SKILL}\ndescription: Generate receipts\ndisable-model-invocation: true\n---\n{BODY}\n",
        encoding="utf-8",
    )
    return root


def hidden_skill_profile(root: Path, name: str = "Worker") -> AgentProfile:
    return replace(
        host_helpers._make_profile(approval_default="auto"),
        name=name,
        skills=SkillsConfig(paths=[str(root)], auto_load_user_agents_skills=False, auto_load_cwd_agents_skills=False),
    )


def hidden_skill_responses() -> list[MockResponse]:
    return [MockResponse(tool_calls=[("load_skill", "load", {"skill_name": SKILL})]), MockResponse(text=FINAL)]


def hidden_skill_runtime(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, skill_root: Path):
    profile = hidden_skill_profile(skill_root)
    settings, models = host_helpers._make_settings_and_models()
    loaded = LoadedSettings(settings=replace(settings, session_title_auto=False), provenance={})
    client = MockChatClient(hidden_skill_responses())
    host_helpers._patch_runtime(monkeypatch, [client], [])
    store = JsonFileStateStore(tmp_path / "sessions")
    return profile.name, loaded, host_helpers._make_agent_registry(profile), models, client, store


def assert_hidden_skill_requests(client: MockChatClient, *, prompt: str, slash: bool) -> None:
    assert len(client.call_history) == 2
    for messages, options in client.call_history:
        latest_user = next(message.text for message in reversed(messages) if message.role == "user")
        assert EMPTY_SKILL_CATALOG in latest_user
        instructions = " ".join((options.get("instructions") or "").split())
        assert SKILL not in instructions
        assert "automatic matching" in instructions
        assert "latest skill catalog" in instructions
        assert "unlisted skill only when the user explicitly requests it by name" in instructions
    first_user = next(m.text for m in reversed(client.call_history[0][0]) if m.role == "user")
    assert prompt in first_user and ("[Skill Reference]" in first_user) is slash
    assert (f"User explicitly invoked a skill: {SKILL}" in first_user) is slash
    contents = [content for message in client.call_history[-1][0] for content in message.contents]
    calls = [content for content in contents if content.type == "function_call" and content.name == "load_skill"]
    results = [content for content in contents if content.type == "function_result"]
    assert len(calls) == 1 and SKILL in str(calls[0].arguments)
    assert len(results) == 1 and results[0].call_id == calls[0].call_id and BODY in str(results[0].result)

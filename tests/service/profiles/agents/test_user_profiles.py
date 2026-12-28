# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""User-profile operations without an ACP session or TUI editor."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest

from chrys.service.profiles.agents.edits import AgentProfileEdits, ProfileEditConflict
from chrys.service.profiles.agents.loader import load_profile_from_yaml
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import AgentProfile
from chrys.service.profiles.agents.serializer import profile_to_dict
from chrys.service.profiles.agents.user_profiles import UserAgentProfileError, UserAgentProfiles
from chrys.service.profiles.reload import ProfileReload
from tests.support.platform_fakes import platform_with_config_dir


@pytest.fixture
def registry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> AgentProfileRegistry:
    platform = platform_with_config_dir(tmp_path)
    monkeypatch.setattr("chrys.foundation.platform.get_platform", lambda: platform)
    registry = AgentProfileRegistry()
    registry.load_all()
    return registry


def test_write_under_a_new_name_preserves_the_source_and_its_references(registry: AgentProfileRegistry) -> None:
    profiles = UserAgentProfiles(registry)
    original = profiles.write({"name": "Research", "instructions": "Search"})
    parent = profiles.write({"name": "Lead", "sub_agents": {"agents": [{"profile": "Research"}]}})
    copy = profiles.write({**profile_to_dict(original.profile), "name": "Second", "instructions": "Review"})

    assert copy.profile.id == original.profile.id
    assert load_profile_from_yaml(original.path).instructions == "Search"
    assert load_profile_from_yaml(copy.path).instructions == "Review"
    assert load_profile_from_yaml(parent.path).sub_agents.agents[0].profile == "Research"

    assert profiles.delete("Research")
    assert not original.path.exists()
    assert not load_profile_from_yaml(parent.path).sub_agents.agents
    assert registry.get("Second") == copy.profile


def test_builtin_override_and_reset_preserve_integrations(registry: AgentProfileRegistry) -> None:
    profiles = UserAgentProfiles(registry)
    template = registry.get_builtin_template("Code")
    assert template is not None
    edit = profile_to_dict(template)
    edit.update(instructions="Custom", model={"profile_id": "other"}, skills={"paths": ["private"]})
    saved = profiles.write(edit)

    assert saved.ignored_fields == ("instructions",)
    assert saved.profile.instructions == template.instructions
    assert saved.profile.model.profile_id == "other"
    reset, changed = profiles.reset("Code")
    assert changed
    assert reset.model == template.model
    assert load_profile_from_yaml(saved.path).skills.paths == ["private"]


@pytest.mark.parametrize("instructions", ["search  \nreview", ["search  ", "review"]])
def test_multiline_agent_can_be_deleted_in_the_same_editor(
    registry: AgentProfileRegistry, instructions: str | list[str]
) -> None:
    profiles = UserAgentProfiles(registry)
    saved = profiles.write({"name": "Notes", "instructions": instructions})
    assert registry.get("Notes") == load_profile_from_yaml(saved.path)
    assert profiles.delete("Notes")
    assert not saved.path.exists()


def test_first_sdk_write_keeps_builtin_prompts() -> None:
    registry = AgentProfileRegistry()
    saved = UserAgentProfiles(registry).write({"name": "Code", "instructions": "Custom"})
    assert saved.ignored_fields == ("instructions",)
    assert saved.profile.instructions != "Custom"


@pytest.mark.parametrize("edit", [{"name": "Research"}, profile_to_dict(AgentProfile(name="Research"))])
def test_writing_by_name_preserves_the_running_agent_on_reload(
    registry: AgentProfileRegistry, edit: dict[str, object]
) -> None:
    profiles = UserAgentProfiles(registry)
    previous = profiles.write({"name": "Research", "instructions": "Search"}).profile
    edited = profiles.write({**edit, "model": {"profile_id": "alt"}}).profile
    reload = ProfileReload(registry, None)
    reload.scan(read_only=True)
    assert reload.updated_agent(previous) == edited
    assert previous.id == edited.id


def test_user_only_registry_cannot_delete_a_builtin_override(registry: AgentProfileRegistry) -> None:
    profiles = UserAgentProfiles(registry)
    saved = profiles.write({"name": "Code", "skills": {"paths": ["work"]}})
    parent = profiles.write({"name": "Lead", "sub_agents": {"agents": [{"profile": "Code"}]}})
    partial = AgentProfileRegistry()
    partial.load_user_profiles()

    with pytest.raises(ProfileEditConflict):
        AgentProfileEdits(partial).delete("Code", cascade=True)
    with pytest.raises(UserAgentProfileError, match="Built-in"):
        UserAgentProfiles(partial).delete("Code")
    assert load_profile_from_yaml(saved.path).skills.paths == ["work"]
    assert load_profile_from_yaml(parent.path).sub_agents.agents[0].profile == "Code"


def test_reset_keeps_integrations_written_by_another_editor(registry: AgentProfileRegistry) -> None:
    first = UserAgentProfiles(registry)
    second = UserAgentProfiles(AgentProfileRegistry())
    saved = second.write({"name": "Code", "description": "Changed", "skills": {"paths": ["private"]}})

    reset, changed = first.reset("Code")

    assert changed and reset.skills.paths == ["private"]
    assert reset.description != "Changed"
    assert load_profile_from_yaml(saved.path).skills.paths == ["private"]
    assert not first.reset("Code")[1]


def test_reset_to_template_allows_the_next_batch_edit(registry: AgentProfileRegistry) -> None:
    profiles = UserAgentProfiles(registry)
    original = registry.get_builtin_template("Code")
    assert original is not None
    saved = profiles.write(profile_to_dict(replace(original, description="First")))
    reset, changed = profiles.reset("Code")
    assert changed and not saved.path.exists()

    AgentProfileEdits(registry).save([("Code", replace(reset, description="Second"))])
    assert load_profile_from_yaml(saved.path).description == "Second"


def test_first_write_keeps_the_id_of_an_injected_agent() -> None:
    registry = AgentProfileRegistry()
    registry.register(AgentProfile(name="Research", id="injected"))
    saved = UserAgentProfiles(registry).write({"name": "Research", "instructions": "Review"})
    assert saved.profile.id == "injected"


def test_recreating_a_renamed_agent_does_not_reuse_its_id(registry: AgentProfileRegistry) -> None:
    profiles = UserAgentProfiles(registry)
    original = profiles.write({"name": "Research"}).profile
    other = AgentProfileRegistry()
    other.load_all()
    AgentProfileEdits(other).save([("Research", replace(original, name="Search"))])
    assert profiles.write({"name": "Research"}).profile.id != original.id

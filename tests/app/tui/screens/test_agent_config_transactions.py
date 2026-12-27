# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Agent edits must be committed against the profiles the user actually saw."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest
from textual.widgets import Button, Input, OptionList, Select, TabbedContent
from textual.widgets._select import SelectCurrent

from chrys.foundation.platform.files import atomic_write_owner_only_text
from chrys.foundation.text.yaml_io import dump_yaml
from chrys.service.plugins.state import ensure_empty_state_initialized
from chrys.service.profiles.agents.loader import load_profile_from_yaml
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import SubAgentRef, SubAgentsConfig
from chrys.service.profiles.agents.serializer import save_profile
from chrys.service.profiles.file_scan import read_profile_mapping
from tests.app.tui.screens._agent_config_support import (
    _activate_agent_config_tab,
    _draft_for_original,
    _wait_for_confirm_button,
    _wait_for_hydrated,
    _wait_for_selected_profile_name,
    _wait_for_selectors,
    make_profile,
    open_agent_config,
)
from tests.support.secure_files import plant_owner_only_bytes
from tests.support.symlinks import symlink_or_skip
from tests.support.waiting import wait_for

pytestmark = pytest.mark.usefixtures("isolated_chrys_config_dir")


def _profiles(*, parent: str = "", child_id: str = "0123456789ab") -> AgentProfileRegistry:
    registry = AgentProfileRegistry()
    if parent == "Code":
        registry.load_builtins()
    child = make_profile("Child", id=child_id, display_name="Child Agent", description="Child agent")
    other = make_profile(parent or "Other", id="0123456789ac", display_name="Other Agent", description="Another agent")
    if parent:
        other.sub_agents = SubAgentsConfig(agents=[SubAgentRef(profile="Child")])
    if parent == "Code":
        other.id = registry.get("Code").id
    for profile in (child, other):
        path = registry.save(profile)
        registry.register(profile, source=path)
    return registry


async def _rename(screen, pilot, name: str = "Helper") -> None:
    screen.query_one("#bc-name", Input).value = name
    await _wait_for_selected_profile_name(screen, pilot, name)
    await wait_for(lambda: not screen.query_one("#ac-save", Button).disabled, pilot=pilot, description="rename ready")


async def _choose(screen, pilot, key: str) -> None:
    sidebar = screen.query_one("#ac-list", OptionList)
    sidebar.highlighted = sidebar.get_option_index(key)
    sidebar.action_select()
    await wait_for(lambda: screen._selected_draft_key == key, pilot=pilot, description=f"select {key}")
    await _wait_for_hydrated(screen, pilot)


async def _submit(screen, pilot, button: Button) -> None:
    before = {notice.identity for notice in screen.app._notifications}
    button.press()
    await wait_for(
        lambda: any(notice.identity not in before for notice in screen.app._notifications),
        pilot=pilot,
        description="profile operation reported",
    )


def _remove_id(path: Path) -> None:
    lines = path.read_text(encoding="utf-8").splitlines(keepends=True)
    atomic_write_owner_only_text(path, "".join(line for line in lines if not line.startswith("id:")))


def _fail_write(monkeypatch: pytest.MonkeyPatch, name: str) -> list[str]:
    writes: list[str] = []

    def write(path: Path, text: str) -> None:
        writes.append(path.stem)
        if path.stem == name:
            raise OSError("simulated write failure")
        atomic_write_owner_only_text(path, text)

    monkeypatch.setattr("chrys.service.profiles.agents.serializer.atomic_write_owner_only_text", write)
    monkeypatch.setattr("chrys.service.profiles.agents.edits.atomic_write_owner_only_text", write)
    return writes


def _files(registry: AgentProfileRegistry) -> dict[str, bytes]:
    return {path.name: path.read_bytes() for path in registry.directory.glob("*.yaml")}


async def _assert_delete_blocked(screen, pilot, parent: str) -> None:
    before = {notice.identity for notice in screen.app._notifications}
    screen.query_one("#ac-delete", Button).press()
    await wait_for(
        lambda: screen.app.screen is not screen or any(n.identity not in before for n in screen.app._notifications),
        pilot=pilot,
        description="delete guarded or confirmation shown",
    )
    assert screen.app.screen is screen
    assert any(parent in str(n.message) for n in screen.app._notifications if n.identity not in before)


@pytest.mark.parametrize("reference", ["saved", "draft"])
async def test_immediate_delete_checks_saved_and_draft_references(reference: str) -> None:
    registry = _profiles(parent="Parent" if reference == "saved" else "")
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        await _rename(screen, pilot)
        parent = _draft_for_original(screen, "Parent" if reference == "saved" else "Other")
        if reference == "saved":
            # A draft unlink does not take effect until save.
            parent.profile.sub_agents.agents.clear()
        else:
            parent.profile.sub_agents.agents.append(SubAgentRef(profile="Helper"))
        parent.dirty = True
        await _assert_delete_blocked(screen, pilot, "Other Agent")


async def test_new_parent_reusing_child_name_blocks_delete() -> None:
    registry = _profiles()
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        await _rename(screen, pilot)
        screen.query_one("#ac-new", Button).press()
        await _wait_for_selected_profile_name(screen, pilot, "new-agent")
        await _wait_for_hydrated(screen, pilot)
        await _rename(screen, pilot, "Child")
        await _activate_agent_config_tab(screen, pilot, "sub-agents")
        screen.query_one("#sa-add-btn", Button).press()
        await _wait_for_selectors(screen, pilot, "#sa-profile-0")
        screen.query_one("#sa-profile-0", Select).value = "Helper"
        await _choose(screen, pilot, _draft_for_original(screen, "Child").key)
        await _assert_delete_blocked(screen, pilot, "new-agent")


@pytest.mark.parametrize("plugins", [False, True])
@pytest.mark.parametrize("owner", ["Helper", "Different", "invalid", "new-agent"])
async def test_occupied_destination_between_edit_and_save(tmp_path: Path, owner: str, plugins: bool) -> None:
    if plugins:
        ensure_empty_state_initialized(tmp_path)
    registry = _profiles()
    before = registry.snapshot()
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        if owner == "new-agent":
            screen.query_one("#ac-new", Button).press()
            await _wait_for_selected_profile_name(screen, pilot, owner)
            await _wait_for_hydrated(screen, pilot)
            target = owner
        else:
            target = "Helper"
            await _rename(screen, pilot)
        content = "name: [\n" if owner == "invalid" else f"name: {owner}\nid: 999999999abc\ninstructions: external\n"
        plant_owner_only_bytes(registry.directory / f"{target}.yaml", content.encode())
        files = _files(registry)
        await _submit(screen, pilot, screen.query_one("#ac-save", Button))
        assert _files(registry) == files
        assert registry.snapshot() == before
        assert screen._cancel_result() == ""


@pytest.mark.parametrize("operation", ["rename", "delete"])
@pytest.mark.parametrize("change", ["same-id", "lost-id", "replaced", "new-parent", "missing"])
async def test_stale_child_edit_leaves_the_whole_batch_untouched(operation: str, change: str) -> None:
    registry = _profiles()
    if change in {"same-id", "lost-id"}:
        ensure_empty_state_initialized(registry.directory.parent)
    before = registry.snapshot()
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        if operation == "delete":
            screen.query_one("#ac-delete", Button).press()
            submit = await _wait_for_confirm_button(screen.app, pilot)
        else:
            await _rename(screen, pilot)
            submit = screen.query_one("#ac-save", Button)
        child = registry.get("Child")
        if change == "new-parent":
            save_profile(make_profile("Parent", sub_agents=SubAgentsConfig(agents=[SubAgentRef(profile="Child")])))
        elif change == "missing":
            (registry.directory / "Child.yaml").unlink()
        elif change == "same-id":
            save_profile(replace(child, instructions="An edit by a second user"))
        elif change == "lost-id":
            _remove_id(registry.directory / "Child.yaml")
        else:
            save_profile(replace(child, id="999999999abc"))
        files = _files(registry)
        await _submit(screen, pilot, submit)
        assert _files(registry) == files
        assert registry.snapshot() == before
        assert screen._cancel_result() == ""


@pytest.mark.parametrize("fault", ["concurrent-edit", "write-failure"])
async def test_rename_preserves_both_profiles_on_parent_failure(monkeypatch: pytest.MonkeyPatch, fault: str) -> None:
    registry = _profiles(parent="Parent")
    before = registry.snapshot()
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        await _rename(screen, pilot)
        if fault == "concurrent-edit":
            save_profile(replace(registry.get("Parent"), instructions="Newer parent prompt"))
        else:
            writes = _fail_write(monkeypatch, "Parent")
        files = _files(registry)
        await _submit(screen, pilot, screen.query_one("#ac-save", Button))
        assert _files(registry) == files
        assert registry.snapshot() == before
        if fault == "write-failure":
            assert "Parent" in writes
        assert _draft_for_original(screen, "Parent").profile.sub_agents.agents[0].profile == "Child"
    reloaded = AgentProfileRegistry()
    reloaded.load_all_readonly()
    assert reloaded.get("Child") is not None and reloaded.get("Helper") is None
    assert reloaded.get("Parent").sub_agents.agents[0].profile == "Child"


@pytest.mark.parametrize("dangling", [True, False])
async def test_rename_preserves_link_and_its_target(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, dangling: bool
) -> None:
    registry = _profiles()
    target = tmp_path / "unrelated"
    link = registry.directory / "Helper.yaml"
    if not dangling:
        plant_owner_only_bytes(target, b"unrelated data")
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        await _rename(screen, pilot)
        symlink_or_skip(link, target)
        original_target = link.readlink()
        if dangling:
            _fail_write(monkeypatch, "Helper")
        await _submit(screen, pilot, screen.query_one("#ac-save", Button))
        assert link.is_symlink() and link.readlink() == original_target
        if dangling:
            assert not target.exists()
        else:
            assert target.read_bytes() == b"unrelated data"
        assert registry.get("Child") is not None and registry.get("Helper") is None


@pytest.mark.parametrize(
    "destination,fail_backup",
    [("Helper", False), ("Code-Modified", False), ("code-modified", False), ("Helper", True)],
)
async def test_prompt_backup_created_during_rename_keeps_the_right_child(
    monkeypatch: pytest.MonkeyPatch, destination: str, fail_backup: bool
) -> None:
    registry = _profiles(parent="Code")
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        await _rename(screen, pilot, destination)
        code = registry.get("Code")
        if fail_backup:
            writes = _fail_write(monkeypatch, "Code-Modified")
        source = save_profile(
            replace(
                code,
                instructions="Custom prompt",
                compaction=replace(code.compaction, last_words_template="Custom handoff"),
            )
        )
        data = read_profile_mapping(source.read_text(encoding="utf-8"))
        data["future_setting"] = "keep this"
        data["sub_agents"]["agents"][0]["future_setting"] = "keep this too"
        atomic_write_owner_only_text(source, dump_yaml(data))
        await _submit(screen, pilot, screen.query_one("#ac-save", Button))

    backup_data = read_profile_mapping((registry.directory / "Code-Modified.yaml").read_text(encoding="utf-8"))
    assert backup_data["future_setting"] == "keep this"
    assert backup_data["sub_agents"]["agents"][0]["future_setting"] == "keep this too"
    if fail_backup:
        assert "Code-Modified" in writes
    child = "Helper" if destination == "Helper" and not fail_backup else "Child"
    reloaded = AgentProfileRegistry()
    reloaded.load_all_readonly()
    for view in (registry, reloaded):
        backup = view.get("Code-Modified")
        assert backup is not None
        assert backup.instructions == "Custom prompt"
        assert backup.compaction.last_words_template == "Custom handoff"
        assert view.get(child) is not None
        assert backup.id and backup.id not in {code.id, view.get(child).id}
        assert [ref.profile for ref in backup.sub_agents.agents] == [child]
        assert [ref.profile for ref in view.get("Code").sub_agents.agents] == [child]
        assert view.get(child).id == "0123456789ab"


@pytest.mark.parametrize("destination", ["Child", "Helper"])
async def test_select_new_child_during_name_swap_or_chained_rename(destination: str) -> None:
    registry = _profiles()
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        await _rename(screen, pilot, "Other")
        screen._load_profile(_draft_for_original(screen, "Other").key)
        await _wait_for_hydrated(screen, pilot)
        await _rename(screen, pilot, destination)
        screen._load_profile(_draft_for_original(screen, "Child").key)
        await _wait_for_hydrated(screen, pilot)
        await _activate_agent_config_tab(screen, pilot, "sub-agents")
        screen.query_one("#sa-add-btn", Button).press()
        await _wait_for_selectors(screen, pilot, "#sa-profile-0")
        select = screen.query_one("#sa-profile-0", Select)
        if destination == "Child":
            # The only other agent is the original Other, now named Child.
            select.focus()
            await pilot.press("enter", "down", "enter")
        else:
            # A fresh name remains directly selectable before the save.
            select.value = destination
        await wait_for(
            lambda: str(select.query_one(SelectCurrent).label) == "Other Agent",
            pilot=pilot,
            description="selected child is the other agent",
        )
        await _submit(screen, pilot, screen.query_one("#ac-save", Button))
    reloaded = AgentProfileRegistry()
    reloaded.load_all_readonly()
    for view in (registry, reloaded):
        assert view.get("Other").id == "0123456789ab"
        assert view.get(destination).id == "0123456789ac"
        assert [ref.profile for ref in view.get("Other").sub_agents.agents] == [destination]


@pytest.mark.parametrize("open_subagents", [False, True])
async def test_self_reference_survives_another_draft_reusing_the_old_name(open_subagents: bool) -> None:
    registry = _profiles()
    child = registry.get("Child")
    child.sub_agents.agents = [SubAgentRef("Child")]
    registry.register(child, source=registry.save(child))
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        await _rename(screen, pilot)
        await _choose(screen, pilot, _draft_for_original(screen, "Other").key)
        await _rename(screen, pilot, "Child")
        await _choose(screen, pilot, _draft_for_original(screen, "Child").key)
        if open_subagents:
            # Wait for the untouched picker without assuming it still matches the draft.
            screen.query_one("#ac-tabs", TabbedContent).active = "sub-agents"
            await _wait_for_selectors(screen, pilot, "#sa-profile-0")
            await wait_for(lambda: not screen._hydrating, pilot=pilot, description="sub-agent picker ready")
        await _submit(screen, pilot, screen.query_one("#ac-save", Button))
    reloaded = AgentProfileRegistry()
    reloaded.load_all_readonly()
    saved = reloaded.get("Helper")
    assert saved.id == "0123456789ab"
    assert [reloaded.get(ref.profile).id for ref in saved.sub_agents.agents] == [saved.id]


async def test_clone_of_parent_reusing_child_name_keeps_child_reference() -> None:
    registry = _profiles(parent="Parent")
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        await _rename(screen, pilot)
        await _choose(screen, pilot, _draft_for_original(screen, "Parent").key)
        await _rename(screen, pilot, "Child")
        screen.query_one("#ac-clone", Button).press()
        await _wait_for_selected_profile_name(screen, pilot, "Child-copy")
        await _wait_for_hydrated(screen, pilot)
        await _submit(screen, pilot, screen.query_one("#ac-save", Button))
    for name in ("Child", "Child-copy"):
        saved = load_profile_from_yaml(registry.directory / f"{name}.yaml")
        assert [ref.profile for ref in saved.sub_agents.agents] == ["Helper"]


async def test_open_subagent_panel_tracks_a_renamed_self_reference() -> None:
    registry = _profiles()
    child = registry.get("Child")
    child.sub_agents.agents = [SubAgentRef("Child"), SubAgentRef("Other")]
    registry.register(child, source=registry.save(child))
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        await _activate_agent_config_tab(screen, pilot, "sub-agents")
        await _activate_agent_config_tab(screen, pilot, "basic")
        await _rename(screen, pilot)
        await _activate_agent_config_tab(screen, pilot, "sub-agents")
        await wait_for(
            lambda: "Helper" in screen.query_one("#sa-tool-name-0", Input).placeholder,
            pilot=pilot,
            description="self-reference hint follows the new default alias",
        )
        screen.query_one("#sa-tool-name-1", Input).value = "Child"
        await _submit(screen, pilot, screen.query_one("#ac-save", Button))
    saved = load_profile_from_yaml(registry.directory / "Helper.yaml")
    assert [(ref.profile, ref.tool_name) for ref in saved.sub_agents.agents] == [("Helper", ""), ("Other", "Child")]


async def test_subagent_alias_can_reuse_a_renamed_childs_old_name() -> None:
    registry = _profiles()
    parent = make_profile("Parent", id="0123456789ad", display_name="Parent Agent", description="Uses two children")
    parent.sub_agents.agents = [SubAgentRef("Child"), SubAgentRef("Other")]
    registry.register(parent, source=registry.save(parent))
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        await _rename(screen, pilot)
        await _choose(screen, pilot, _draft_for_original(screen, "Parent").key)
        await _activate_agent_config_tab(screen, pilot, "sub-agents")
        screen.query_one("#sa-tool-name-1", Input).value = "Child"
        await _submit(screen, pilot, screen.query_one("#ac-save", Button))
    saved = load_profile_from_yaml(registry.directory / "Parent.yaml")
    assert [(ref.profile, ref.tool_name) for ref in saved.sub_agents.agents] == [("Helper", ""), ("Other", "Child")]


@pytest.mark.parametrize("clone", [False, True])
async def test_reusing_a_temporary_name_keeps_the_selected_child(clone: bool) -> None:
    registry = _profiles()
    parent = make_profile("Parent", id="0123456789ad", display_name="Parent Agent", description="Uses a child")
    registry.register(parent, source=registry.save(parent))
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        if clone:
            screen.query_one("#ac-clone", Button).press()
            await _wait_for_selected_profile_name(screen, pilot, "Child-copy")
            await _wait_for_hydrated(screen, pilot)
        child = screen._drafts[screen._selected_draft_key]
        child_id = child.profile.id
        parent_key = _draft_for_original(screen, "Parent").key
        await _rename(screen, pilot, "Temporary")
        screen.query_one("#bc-display-name", Input).value = "Chosen child"
        await _choose(screen, pilot, parent_key)
        await _activate_agent_config_tab(screen, pilot, "sub-agents")
        screen.query_one("#sa-add-btn", Button).press()
        await _wait_for_selectors(screen, pilot, "#sa-profile-0")
        select = screen.query_one("#sa-profile-0", Select)
        select.value = "Temporary"
        await wait_for(
            lambda: str(select.query_one(SelectCurrent).label) == "Chosen child",
            pilot=pilot,
            description="selected the renamed child",
        )
        final = "Child" if clone else "Final"
        await _choose(screen, pilot, child.key)
        await _activate_agent_config_tab(screen, pilot, "basic")
        await _rename(screen, pilot, final)
        if clone:
            # Both drafts are temporarily called Child, including the selected clone.
            await _choose(screen, pilot, parent_key)
            await _activate_agent_config_tab(screen, pilot, "sub-agents")
            await _wait_for_selectors(screen, pilot, "#sa-profile-0")
            await wait_for(
                lambda: str(screen.query_one("#sa-profile-0", Select).query_one(SelectCurrent).label) == "Chosen child",
                pilot=pilot,
                description="a duplicate name does not clear the selected clone",
            )
            await _choose(screen, pilot, _draft_for_original(screen, "Child").key)
            await _activate_agent_config_tab(screen, pilot, "basic")
            await _rename(screen, pilot, "Moved")
        await _choose(screen, pilot, _draft_for_original(screen, "Other").key)
        await _rename(screen, pilot, "Temporary")
        await _choose(screen, pilot, parent_key)
        await _activate_agent_config_tab(screen, pilot, "sub-agents")
        await _wait_for_selectors(screen, pilot, "#sa-profile-0")
        await wait_for(
            lambda: screen.query_one("#sa-profile-0", Select).value == "Child",
            pilot=pilot,
            description="reopened picker follows the selected child",
        )
        await _submit(screen, pilot, screen.query_one("#ac-save", Button))
        await _wait_for_hydrated(screen, pilot)
        await _activate_agent_config_tab(screen, pilot, "basic")
        screen.query_one("#bc-display-name", Input).value = "Edited parent"
        save = screen.query_one("#ac-save", Button)
        await wait_for(lambda: not save.disabled, pilot=pilot, description="second save enabled")
        await _submit(screen, pilot, save)

    reloaded = AgentProfileRegistry()
    reloaded.load_all_readonly()
    for view in (registry, reloaded):
        assert view.get("Temporary").id == "0123456789ac"
        assert view.get(final).id == child_id
        assert view.get("Parent").display_name == "Edited parent"
        assert [ref.profile for ref in view.get("Parent").sub_agents.agents] == [final]


async def test_legacy_profile_without_id_when_opened_can_still_be_renamed() -> None:
    registry = _profiles(child_id="")
    _remove_id(registry.directory / "Child.yaml")
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        await _rename(screen, pilot)
        await _submit(screen, pilot, screen.query_one("#ac-save", Button))
    assert registry.get("Child") is None
    assert registry.get("Helper").display_name == "Child Agent"
    assert (registry.directory / "Helper.yaml").is_file()


async def test_display_edit_cannot_replace_a_newer_prompt_with_the_same_id() -> None:
    registry = _profiles()
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        screen.query_one("#bc-display-name", Input).value = "New label"
        save = screen.query_one("#ac-save", Button)
        await wait_for(lambda: not save.disabled, pilot=pilot, description="display name edited")
        save_profile(replace(registry.get("Child"), instructions="More recent instructions"))
        files = _files(registry)
        await _submit(screen, pilot, save)
        assert _files(registry) == files
        assert registry.get("Child").display_name == "Child Agent"


async def test_retargeting_a_legacy_builtin_shadow_recovers_its_builtin_id() -> None:
    registry = _profiles(parent="Code")
    path = registry.directory / "Code.yaml"
    _remove_id(path)
    current = AgentProfileRegistry()
    current.load_all_readonly()
    async with open_agent_config(current, current_profile="Child Agent") as (screen, pilot):
        await _rename(screen, pilot)
        await _submit(screen, pilot, screen.query_one("#ac-save", Button))
    saved = load_profile_from_yaml(path)
    assert [ref.profile for ref in saved.sub_agents.agents] == ["Helper"]
    assert saved.id == current.get_builtin_template("Code").id


@pytest.mark.parametrize("parent", ["Parent", "Code"])
async def test_rename_changes_only_references_on_an_untouched_parent(parent: str) -> None:
    registry = _profiles(parent=parent)
    path = registry.directory / f"{parent}.yaml"
    original = read_profile_mapping(path.read_text(encoding="utf-8"))
    original["future_setting"] = "preserve"
    atomic_write_owner_only_text(path, dump_yaml(original))
    registry.load_all_readonly()
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        await _rename(screen, pilot)
        await _submit(screen, pilot, screen.query_one("#ac-save", Button))
    original["sub_agents"]["agents"][0]["profile"] = "Helper"
    assert read_profile_mapping(path.read_text(encoding="utf-8")) == original


@pytest.mark.parametrize("next_agent", ["Child", "Other"])
async def test_second_save_uses_the_last_committed_version_of_each_agent(next_agent: str) -> None:
    from textual.widgets import TextArea

    registry = _profiles()
    other = registry.directory / "Other.yaml"
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        # This editor never saw the additional setting in Other.
        newer = other.read_text(encoding="utf-8") + "future_setting: keep\n"
        atomic_write_owner_only_text(other, newer)
        await _activate_agent_config_tab(screen, pilot, "instructions")
        screen.query_one("#ic-instructions", TextArea).load_text("first  \nsecond")
        save = screen.query_one("#ac-save", Button)
        await wait_for(lambda: not save.disabled, pilot=pilot, description="instructions edited")
        await _submit(screen, pilot, save)
        await _wait_for_hydrated(screen, pilot)
        assert registry.get("Child").instructions == "first\nsecond"
        if next_agent == "Other":
            screen._load_profile(_draft_for_original(screen, "Other").key)
            await _wait_for_hydrated(screen, pilot)
        await _activate_agent_config_tab(screen, pilot, "basic")
        screen.query_one("#bc-display-name", Input).value = "Updated"
        await wait_for(lambda: not save.disabled, pilot=pilot, description="display name edited")
        await _submit(screen, pilot, save)
    assert other.read_text(encoding="utf-8") == newer
    assert registry.get("Other").display_name == "Other Agent"
    assert (registry.get("Child").display_name == "Updated") == (next_agent == "Child")


@pytest.mark.parametrize("changed_backup", [False, True])
async def test_retry_rename_after_related_prompt_backups(monkeypatch: pytest.MonkeyPatch, changed_backup: bool) -> None:
    from chrys.service.profiles.agents.schema import SubAgentRef

    registry = _profiles(parent="Code")
    code = registry.get("Code")
    code.sub_agents.agents.append(SubAgentRef(profile="Explore"))
    registry.save(code)
    async with open_agent_config(registry, current_profile="Child Agent") as (screen, pilot):
        await _rename(screen, pilot)
        for name in ("Code", "Explore"):
            save_profile(replace(registry.get(name), instructions=f"Custom {name}"))
        save = screen.query_one("#ac-save", Button)
        with monkeypatch.context() as patch:
            writes = _fail_write(patch, "Code-Modified")
            await _submit(screen, pilot, save)
            assert "Code-Modified" in writes
        assert registry.get("Helper") is None
        backup = registry.directory / "Code-Modified.yaml"
        if changed_backup:
            atomic_write_owner_only_text(backup, backup.read_text(encoding="utf-8") + "future_setting: keep\n")
        before = _files(registry)
        await _submit(screen, pilot, save)
        if changed_backup:
            assert _files(registry) == before
            assert registry.get("Helper") is None
        else:
            assert registry.get("Helper") is not None
            assert [ref.profile for ref in load_profile_from_yaml(backup).sub_agents.agents] == [
                "Helper",
                "Explore-Modified",
            ]


async def test_legacy_child_without_id_cannot_be_replaced_while_adding_a_reference() -> None:
    registry = _profiles(child_id="")
    async with open_agent_config(registry, current_profile="Other Agent") as (screen, pilot):
        await _activate_agent_config_tab(screen, pilot, "sub-agents")
        screen.query_one("#sa-add-btn", Button).press()
        await _wait_for_selectors(screen, pilot, "#sa-profile-0")
        screen.query_one("#sa-profile-0", Select).value = "Child"
        save = screen.query_one("#ac-save", Button)
        await wait_for(lambda: not save.disabled, pilot=pilot, description="child selected")
        save_profile(replace(registry.get("Child"), instructions="Different agent", display_name="Replacement"))
        before = _files(registry)
        await _submit(screen, pilot, save)
        assert _files(registry) == before
        assert not registry.get("Other").sub_agents.agents

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The profile editor validates and commits an entire proposed graph under the directory lock."""

from __future__ import annotations

import os
from dataclasses import replace
from pathlib import Path

import pytest

from chrys.service.profiles.agents import edits
from chrys.service.profiles.agents.edits import AgentProfileEdits, ProfileEditConflict
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import AgentProfile, SubAgentRef, SubAgentsConfig
from chrys.service.profiles.agents.serializer import save_profile
from tests.support.secure_files import plant_owner_only_bytes


def _parent(child: str) -> AgentProfile:
    return AgentProfile(
        name="Parent", id="123456789abc", sub_agents=SubAgentsConfig(agents=[SubAgentRef(profile=child)])
    )


def _profiles(directory: Path) -> tuple[AgentProfileRegistry, AgentProfile]:
    child = AgentProfile(name="Child", id="0123456789ab", instructions="Original instructions")
    save_profile(child, target_dir=directory)
    save_profile(_parent("Child"), target_dir=directory)
    registry = AgentProfileRegistry()
    registry.load_user_profiles(directory)
    return registry, replace(child, name="Helper")


def test_parent_replace_error_cannot_abort_rollback_of_other_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    registry, helper = _profiles(tmp_path)
    before = registry.snapshot()
    parent = tmp_path / "Parent.yaml"
    child = tmp_path / "Child.yaml"
    initial = parent.read_bytes(), child.read_bytes()
    real_replace = os.replace
    attempted = []

    def deny_parent(src, dst, *, src_dir_fd=None, dst_dir_fd=None):
        name = Path(dst).name
        if name in {"Helper.yaml", parent.name}:
            attempted.append(name)
        if name == parent.name:
            raise OSError("Parent is still unwritable")
        real_replace(src, dst, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)

    monkeypatch.setattr(os, "replace", deny_parent)
    with pytest.raises(OSError, match="Parent is still unwritable"):
        AgentProfileEdits(registry).save([("Child", helper), ("Parent", _parent("Helper"))])
    # A replace that failed before publishing leaves the original intact.
    # Rewriting that file during undo would hit the same error a second time.
    assert attempted == ["Helper.yaml", "Parent.yaml"]
    assert not (tmp_path / "Helper.yaml").exists()
    assert (parent.read_bytes(), child.read_bytes()) == initial
    assert registry.snapshot() == before


def test_unlisted_slot_is_not_a_free_destination(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    registry, helper = _profiles(tmp_path)
    editor = AgentProfileEdits(registry)
    scan = edits.scan_profile_dir(tmp_path)
    destination = tmp_path / "Helper.yaml"
    alias = tmp_path / "Helper.YAML"
    plant_owner_only_bytes(alias, b"name: [")
    if not destination.exists() or alias.match("*.yaml"):
        # Reproduce a caseless volume paired with case-sensitive glob matching.
        if not destination.exists():
            alias.rename(destination)
        monkeypatch.setattr(edits, "scan_profile_dir", lambda _directory: scan)
    with pytest.raises(ProfileEditConflict):
        editor.save([("Child", helper), ("Parent", _parent("Helper"))])
    assert destination.read_bytes() == b"name: ["
    assert (tmp_path / "Child.yaml").exists()


@pytest.mark.parametrize("change", ["delete", "replace", "edit"])
def test_new_reference_must_still_identify_the_reviewed_child(tmp_path: Path, change: str) -> None:
    child = AgentProfile(name="Child", id="0123456789ab")
    parent = _parent("Child")
    save_profile(child, target_dir=tmp_path)
    path = save_profile(replace(parent, sub_agents=SubAgentsConfig()), target_dir=tmp_path)
    original = path.read_bytes()
    first = AgentProfileRegistry()
    second = AgentProfileRegistry()
    for registry in (first, second):
        registry.load_user_profiles(tmp_path)
    editor = AgentProfileEdits(first)
    concurrent = AgentProfileEdits(second)
    if change == "edit":
        concurrent.save([("Child", replace(child, instructions="More recent prompt"))])
        editor.save([("Parent", parent)])
        assert first.get("Parent") == parent
        assert "More recent prompt" in (tmp_path / "Child.yaml").read_text(encoding="utf-8")
    else:
        concurrent.delete("Child")
        if change == "replace":
            concurrent.save([(None, replace(child, id="9876543210ab"))])
        with pytest.raises(ProfileEditConflict, match="Child"):
            editor.save([("Parent", parent)])
        assert path.read_bytes() == original
        assert not first.get("Parent").sub_agents.agents


def test_direct_edit_must_not_save_a_stale_parent_reference(tmp_path: Path) -> None:
    registry, helper = _profiles(tmp_path)
    before = registry.snapshot()
    with pytest.raises(ProfileEditConflict):
        AgentProfileEdits(registry).save([("Child", helper), ("Parent", _parent("Child"))])
    assert registry.snapshot() == before
    assert (tmp_path / "Child.yaml").exists()
    assert not (tmp_path / "Helper.yaml").exists()


@pytest.mark.parametrize("case", ["changed-id", "duplicate-id", "builtin-name"])
def test_direct_edits_preserve_identity_and_reserved_names(tmp_path: Path, case: str) -> None:
    registry, helper = _profiles(tmp_path)
    registry.load_builtins()
    code = registry.get("Code")
    child = registry.get("Child")
    before = registry.snapshot()
    files = {path.name: path.read_bytes() for path in tmp_path.glob("*.yaml")}
    if case == "changed-id":
        changes = [("Child", replace(child, id=code.id))]
    elif case == "duplicate-id":
        changes = [(None, replace(helper, id=code.id))]
    else:
        changes = [("Child", replace(child, name="code")), ("Parent", _parent("code"))]
    with pytest.raises(ProfileEditConflict):
        AgentProfileEdits(registry).save(changes)
    assert registry.snapshot() == before
    assert {path.name: path.read_bytes() for path in tmp_path.glob("*.yaml")} == files


@pytest.mark.parametrize("reoccupied", [False, True])
def test_deleted_name_can_be_reused_only_while_free(tmp_path: Path, reoccupied: bool) -> None:
    registry, helper = _profiles(tmp_path)
    editor = AgentProfileEdits(registry)
    editor.delete("Parent")
    target = replace(helper, name="Parent")
    if reoccupied:
        path = save_profile(_parent("Child"), target_dir=tmp_path)
        original = path.read_bytes()
        with pytest.raises(ProfileEditConflict):
            editor.save([("Child", target)])
        assert path.read_bytes() == original
    else:
        editor.save([("Child", target)])
        assert registry.get("Parent") == target
        assert registry.get("Child") is None


def test_builtin_id_removed_after_opening_conflicts(tmp_path: Path) -> None:
    registry = AgentProfileRegistry()
    registry.load_all(tmp_path)
    code = registry.get("Code")
    path = registry.save(code)
    editor = AgentProfileEdits(registry)
    registry.save(replace(code, id=""))
    original = path.read_bytes()
    with pytest.raises(ProfileEditConflict):
        editor.save([("Code", replace(code, display_name="My Code"))])
    assert path.read_bytes() == original


def test_unrelated_save_never_migrates_a_linked_builtin_prompt(tmp_path: Path) -> None:
    from tests.support.symlinks import symlink_or_skip

    registry = AgentProfileRegistry()
    registry.load_all(tmp_path / "agents")
    editor = AgentProfileEdits(registry)
    target = tmp_path / "external"
    content = b"name: Code\ninstructions: Keep\n"
    plant_owner_only_bytes(target, content)
    registry.directory.mkdir(exist_ok=True)
    link = registry.directory / "Code.yaml"
    symlink_or_skip(link, target)
    with pytest.raises(OSError, match="Code"):
        editor.save([(None, AgentProfile(name="Helper", id="0123456789ab"))])
    assert link.is_symlink() and link.readlink() == target
    assert target.read_bytes() == content
    assert not (registry.directory / "Code-Modified.yaml").exists()
    assert not (registry.directory / "Helper.yaml").exists()

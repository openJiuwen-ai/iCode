# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The profile editor validates and commits an entire proposed graph under the directory lock."""

from __future__ import annotations

import os
from dataclasses import replace
from pathlib import Path

import pytest

from chrys.foundation.platform import files
from chrys.foundation.platform.files import atomic_write_owner_only_bytes
from chrys.service.profiles import file_scan
from chrys.service.profiles.agents import edits
from chrys.service.profiles.agents.edits import AgentProfileEdits, ProfileEditConflict
from chrys.service.profiles.agents.loader import load_profile_from_yaml
from chrys.service.profiles.agents.registration import registered_sub_agents, validate_sub_agent_aliases
from chrys.service.profiles.agents.registry import AgentProfileRegistry, resolve_launch_profile
from chrys.service.profiles.agents.schema import AgentProfile, SubAgentRef, SubAgentsConfig
from chrys.service.profiles.agents.serializer import save_profile
from chrys.service.profiles.reload import ProfileReload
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
        if name == parent.name:
            assert (tmp_path / "Helper.yaml").exists()
            attempted.append(name)
            raise OSError("Parent is still unwritable")
        real_replace(src, dst, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)

    monkeypatch.setattr(os, "replace", deny_parent)
    with pytest.raises(OSError, match="Parent is still unwritable"):
        AgentProfileEdits(registry).save([("Child", helper), ("Parent", _parent("Helper"))])
    # A replace that failed before publishing leaves the original intact.
    # Rewriting that file during undo would hit the same error a second time.
    assert attempted == ["Parent.yaml"]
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


def _deny_profile_read(monkeypatch: pytest.MonkeyPatch, path: Path) -> None:
    read = file_scan.read_profile_bytes

    def read_except_one(candidate: Path) -> bytes:
        if candidate == path:
            raise PermissionError("temporarily unreadable")
        return read(candidate)

    monkeypatch.setattr(file_scan, "read_profile_bytes", read_except_one)


@pytest.mark.parametrize("operation", ["delete", "cascade", "rename", "edit"])
def test_an_unreadable_new_parent_blocks_removing_a_name_but_not_editing_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    child = AgentProfile(name="Child", id="0123456789ab", sub_agent_only=True)
    path = save_profile(child, target_dir=tmp_path)
    registry = AgentProfileRegistry()
    registry.load_all(tmp_path)
    editor = AgentProfileEdits(registry)
    parent = save_profile(_parent("Child"), target_dir=tmp_path)
    _deny_profile_read(monkeypatch, parent)
    if operation == "edit":
        editor.save([("Child", replace(child, description="Updated"))])
        assert load_profile_from_yaml(path).description == "Updated"
        return

    before = registry.snapshot()
    with pytest.raises(ProfileEditConflict, match="Parent"):
        if operation == "rename":
            editor.save([("Child", replace(child, name="Helper"))])
        else:
            editor.delete("Child", cascade=operation == "cascade")
    assert registry.snapshot() == before
    assert path.is_file() and not (tmp_path / "Helper.yaml").exists()


@pytest.mark.parametrize("spare", [False, True])
def test_a_new_unreadable_override_cannot_supply_the_last_main(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, spare: bool
) -> None:
    registry = AgentProfileRegistry()
    registry.load_all(tmp_path)
    editor = AgentProfileEdits(registry)
    override = registry.save(replace(registry.get("Code"), sub_agent_only=True))
    _deny_profile_read(monkeypatch, override)
    changes = [("QA", replace(registry.get("QA"), sub_agent_only=True))]
    if spare:
        registry.save(AgentProfile(name="Spare", id="0123456789ab"))
        assert editor.save(changes).name == "Spare"
    else:
        with pytest.raises(ProfileEditConflict):
            editor.save(changes)
        assert not (tmp_path / "QA.yaml").exists()


def test_two_editors_cannot_retire_both_builtin_main_agents(tmp_path: Path) -> None:
    first = AgentProfileRegistry()
    second = AgentProfileRegistry()
    first.load_all(tmp_path)
    second.load_all(tmp_path)
    editor = AgentProfileEdits(second)
    AgentProfileEdits(first).save([("Code", replace(first.get("Code"), sub_agent_only=True))])
    with pytest.raises(ProfileEditConflict):
        editor.save([("QA", replace(second.get("QA"), sub_agent_only=True))])
    fresh = AgentProfileRegistry()
    fresh.load_all(tmp_path)
    assert resolve_launch_profile(fresh, "Code") == fresh.get("QA")


@pytest.mark.parametrize("valid_canonical", [False, True])
def test_retiring_main_ignores_a_conflicting_spare(tmp_path: Path, valid_canonical: bool) -> None:
    registry = AgentProfileRegistry()
    registry.load_all(tmp_path)
    editor = AgentProfileEdits(registry)
    registry.save(replace(registry.get("QA"), sub_agent_only=True))
    plant_owner_only_bytes(tmp_path / "Spare.yml", b"name: Spare\nid: 0123456789ab\n")
    canonical = tmp_path / "Spare.yaml"
    plant_owner_only_bytes(canonical, b"name: Spare\nid: 123456789abc\n" if valid_canonical else b"name: [")
    changes = [("Code", replace(registry.get("Code"), sub_agent_only=True))]
    if valid_canonical:
        assert editor.save(changes).id == "123456789abc"
    else:
        with pytest.raises(ProfileEditConflict, match="Code"):
            editor.save(changes)
        assert not (tmp_path / "Code.yaml").exists()


def test_unreadable_builtin_override_cannot_authorize_removal_of_the_last_main(tmp_path: Path) -> None:
    registry = AgentProfileRegistry()
    registry.load_all(tmp_path)
    code = registry.save(replace(registry.get("Code"), sub_agent_only=True))
    registry.save(AgentProfile(name="Spare", id="0123456789ab"))
    registry.load_user_profiles(tmp_path)
    editor = AgentProfileEdits(registry)
    registry.save(replace(registry.get("QA"), sub_agent_only=True))
    code.write_text("name: [", encoding="utf-8")
    with pytest.raises(ProfileEditConflict, match="Spare"):
        editor.delete("Spare")
    assert (tmp_path / "Spare.yaml").is_file()


def test_loaded_versions_follow_normalized_filenames(tmp_path: Path) -> None:
    for file, name in (("A", "B"), ("B", "A")):
        plant_owner_only_bytes(tmp_path / f"{file}.yaml", f"name: {name}\nid: 0123456789a{name.lower()}\n".encode())
    registry = AgentProfileRegistry()
    registry.load_user_profiles(tmp_path)
    AgentProfileEdits(registry).save([("A", replace(registry.get("A"), display_name="Edited"))])
    assert load_profile_from_yaml(tmp_path / "A.yaml").display_name == "Edited"


def test_delete_uses_a_main_agent_still_eligible_on_disk(tmp_path: Path) -> None:
    for name in ("First", "Second", "Third"):
        save_profile(AgentProfile(name=name), target_dir=tmp_path)
    registry = AgentProfileRegistry()
    registry.load_user_profiles(tmp_path)
    editor = AgentProfileEdits(registry)
    save_profile(replace(registry.get("Second"), sub_agent_only=True), target_dir=tmp_path)
    assert editor.delete("First").name == "Third"
    with pytest.raises(ProfileEditConflict):
        editor.delete("Third")
    assert (tmp_path / "Third.yaml").is_file()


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
    original_target = link.readlink()
    with pytest.raises(OSError, match="Code"):
        editor.save([(None, AgentProfile(name="Helper", id="0123456789ab"))])
    assert link.is_symlink() and link.readlink() == original_target
    assert target.read_bytes() == content
    assert not (registry.directory / "Code-Modified.yaml").exists()
    assert not (registry.directory / "Helper.yaml").exists()


def test_invalid_deep_builtin_override_does_not_prevent_editing_another_profile(tmp_path: Path) -> None:
    broken = tmp_path / "Code.yaml"
    original = b"name: Code\nmetadata: " + b"[" * 600 + b"]" * 600
    plant_owner_only_bytes(broken, original)
    registry = AgentProfileRegistry()
    registry.load_all(tmp_path)
    AgentProfileEdits(registry).save([(None, AgentProfile(name="Another", id="123456789abc"))])
    assert broken.read_bytes() == original
    assert registry.get("Another") is not None


@pytest.mark.parametrize("change", ["extra-field", "typed-metadata"])
@pytest.mark.parametrize("before_open", [False, True])
def test_external_changes_lost_by_normalization_are_conflicts(tmp_path: Path, change: str, before_open: bool) -> None:
    child = AgentProfile(name="Child", id="0123456789ab", metadata={"priority": 1})
    path = save_profile(child, target_dir=tmp_path)
    registry = AgentProfileRegistry()
    registry.load_user_profiles(tmp_path)
    if not before_open:
        editor = AgentProfileEdits(registry)
    if change == "typed-metadata":
        save_profile(replace(child, metadata={"priority": True}), target_dir=tmp_path)
    else:
        plant_owner_only_bytes(path, b"future_setting: external\n")
    if before_open:
        editor = AgentProfileEdits(registry)
    newer = path.read_bytes()
    with pytest.raises(ProfileEditConflict, match="Child"):
        editor.save([("Child", replace(child, display_name="My child"))])
    assert path.read_bytes() == newer


@pytest.mark.parametrize("case", ["retained", "normalize-other", "missing-fingerprint"])
def test_reload_keeps_the_fingerprint_of_a_retained_profile(tmp_path: Path, case: str) -> None:
    child = AgentProfile(name="Child", id="0123456789ab", metadata={"priority": 1})
    path = save_profile(child, target_dir=tmp_path)
    registry = AgentProfileRegistry()
    registry.load_user_profiles(tmp_path)
    if case == "missing-fingerprint":
        registry.register(child, source=path)
    original = registry.source_fingerprints.get("Child")
    atomic_write_owner_only_bytes(path, b"name: [")
    if case == "normalize-other":
        plant_owner_only_bytes(tmp_path / "Other.yaml", b"name: Other\n")
    reload = ProfileReload(registry, None)
    reload.scan()
    reload.normalize()
    reload.install()
    save_profile(replace(child, metadata={"priority": True}), target_dir=tmp_path)
    with pytest.raises(ProfileEditConflict, match="Child"):
        AgentProfileEdits(registry).save([("Child", replace(registry.get("Child"), display_name="My child"))])
    assert registry.source_fingerprints.get("Child") == original
    assert load_profile_from_yaml(path).metadata["priority"] is True


@pytest.mark.parametrize("name", ["Helper", "LateParent", "Child"])
def test_rename_rechecks_files_after_prompt_migration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    registry, helper = _profiles(tmp_path)
    before = registry.snapshot()
    migrate = registry.migrate_builtin_prompts
    external = replace(_parent("Child"), name=name, id="fedcba987654", instructions="Keep this")

    def concurrent_edit():
        save_profile(external, target_dir=tmp_path)
        return migrate()

    monkeypatch.setattr(registry, "migrate_builtin_prompts", concurrent_edit)
    with pytest.raises(ProfileEditConflict):
        AgentProfileEdits(registry).save([("Child", helper), ("Parent", _parent("Helper"))])
    assert registry.snapshot() == before
    assert (tmp_path / "Child.yaml").exists()
    assert b"Keep this" in (tmp_path / f"{name}.yaml").read_bytes()
    assert (tmp_path / "Helper.yaml").exists() == (name == "Helper")


def test_retargeting_an_existing_parent_preserves_unknown_yaml(tmp_path: Path) -> None:
    _, helper = _profiles(tmp_path)
    path = tmp_path / "Parent.yaml"
    raw = path.read_bytes().replace(b"profile: Child", b"profile: Child\n    future_option: keep")
    atomic_write_owner_only_bytes(path, raw + b"future_setting: preserve\n")
    registry = AgentProfileRegistry()
    registry.load_user_profiles(tmp_path)
    assert registry.get("Parent") is not None
    AgentProfileEdits(registry).save([("Child", helper), ("Parent", _parent("Helper"))])
    assert b"future_setting: preserve" in path.read_bytes()
    assert b"future_option: keep" in path.read_bytes()
    assert b"profile: Helper" in path.read_bytes()


def test_retargeting_does_not_change_aliases_of_the_original_yaml(tmp_path: Path) -> None:
    registry, helper = _profiles(tmp_path)
    path = tmp_path / "Parent.yaml"
    atomic_write_owner_only_bytes(
        path,
        b"name: Parent\nid: 123456789abc\nsub_agents: &section\n  agents: &refs\n    - &child {profile: Child}\n"
        b"metadata:\n  section: *section\n  refs: *refs\n  original_ref: *child\n",
    )
    parent = load_profile_from_yaml(path)
    registry.register(parent, source=path)
    draft = replace(parent, sub_agents=_parent("Helper").sub_agents)
    AgentProfileEdits(registry).save([("Child", helper), ("Parent", draft)])
    saved = load_profile_from_yaml(path)
    assert saved.sub_agents.agents[0].profile == "Helper"
    assert saved.metadata == parent.metadata


def test_registering_builtin_does_not_mutate_the_callers_draft(tmp_path: Path) -> None:
    registry = AgentProfileRegistry()
    registry.load_all(tmp_path)
    template = registry.get("Code")
    draft = replace(template, id="", instructions="Draft prompt")
    AgentProfileEdits(registry).save([("Code", draft)])
    assert registry.get("Code").instructions == template.instructions
    assert registry.get("Code").id == template.id
    assert draft.id == "" and draft.instructions == "Draft prompt"


def test_memory_only_parent_blocks_deletion(tmp_path: Path) -> None:
    registry = AgentProfileRegistry()
    save_profile(AgentProfile(name="Child", id="0123456789ab"), target_dir=tmp_path)
    registry.load_user_profiles(tmp_path)
    registry.register(_parent("Child"))
    with pytest.raises(ProfileEditConflict, match="Parent"):
        AgentProfileEdits(registry).delete("Child")
    assert registry.get("Child") is not None


@pytest.mark.parametrize("existing", [False, True])
def test_an_external_change_to_a_builtin_override_is_not_overwritten(tmp_path: Path, existing: bool) -> None:
    registry = AgentProfileRegistry()
    registry.load_all(tmp_path)
    code = registry.get("Code")
    if existing:
        registry.save(code)
        registry.load_all(tmp_path)
    editor = AgentProfileEdits(registry)
    path = registry.save(code)
    newer = path.read_bytes() + b"future_setting: external\n"
    atomic_write_owner_only_bytes(path, newer)
    with pytest.raises(ProfileEditConflict, match="Code"):
        editor.save([("Code", replace(code, display_name="Local"))])
    assert path.read_bytes() == newer


@pytest.mark.parametrize("refs_only", [False, True])
@pytest.mark.parametrize("replaced", [False, True])
def test_failed_post_publish_verification_restores_only_vacant_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, refs_only: bool, replaced: bool
) -> None:
    registry, helper = _profiles(tmp_path)
    before = registry.snapshot()
    path = tmp_path / "Parent.yaml"
    original = path.read_bytes()

    def fail_verification(target, data, **kwargs):
        atomic_write_owner_only_bytes(target, data, **kwargs)
        if target == path and data != original:
            # The owner-only writer removes its own publication on failed verification.
            target.unlink()
            if replaced:
                atomic_write_owner_only_bytes(target, b"foreign")
            raise OSError("post-publish verification failed")

    monkeypatch.setattr(files, "atomic_write_owner_only_bytes", fail_verification)
    changes = [("Parent", replace(_parent("Child"), display_name="Edited"))]
    if refs_only:
        changes = [("Child", helper), ("Parent", _parent("Helper"))]
    with pytest.raises(OSError, match="post-publish verification failed"):
        AgentProfileEdits(registry).save(changes)
    assert path.read_bytes() == (b"foreign" if replaced else original)
    assert not (tmp_path / "Helper.yaml").exists()
    assert registry.snapshot() == before


@pytest.mark.parametrize("when", ["before-publish", "after-publish", "before-rollback"])
def test_a_new_owner_of_the_destination_survives_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, when: str
) -> None:
    registry, helper = _profiles(tmp_path)
    destination = tmp_path / "Helper.yaml"
    original = edits.serializer.atomic_write_owner_only_bytes

    def publish(path, data, **kwargs):
        if when == "before-publish":
            atomic_write_owner_only_bytes(destination, b"foreign")
        original(path, data, **kwargs)
        if when == "after-publish":
            atomic_write_owner_only_bytes(destination, b"foreign")

    def fail_parent(path, data):
        if when == "before-rollback":
            atomic_write_owner_only_bytes(destination, b"foreign")
        raise OSError("Parent write failed")

    monkeypatch.setattr(edits.serializer, "atomic_write_owner_only_bytes", publish)
    monkeypatch.setattr(edits, "atomic_write_owner_only_text", fail_parent)
    with pytest.raises(ProfileEditConflict, match="Helper"):
        AgentProfileEdits(registry).save([("Child", helper), ("Parent", _parent("Helper"))])
    assert destination.read_bytes() == b"foreign"
    assert (tmp_path / "Child.yaml").exists()
    assert registry.get("Helper") is None


@pytest.mark.parametrize("operation", ["rename", "delete"])
def test_managed_parent_blocks_removing_a_native_child(tmp_path: Path, operation: str) -> None:
    child = AgentProfile(name="Child", id="0123456789ab")
    path = save_profile(child, target_dir=tmp_path)
    registry = AgentProfileRegistry()
    registry.load_user_profiles(tmp_path)
    parent = replace(_parent("Child"), name="plugin:agent/parent", sub_agent_only=True)
    registry.managed[parent.name] = parent
    editor = AgentProfileEdits(registry)
    original = path.read_bytes()
    with pytest.raises(ProfileEditConflict, match=parent.name):
        if operation == "delete":
            editor.delete("Child")
        else:
            editor.save([("Child", replace(child, name="Helper"))])
    assert path.read_bytes() == original
    assert not (tmp_path / "Helper.yaml").exists()
    assert registry.get("Child") is not None
    assert registry.managed[parent.name].sub_agents.agents[0].profile == "Child"


def test_prompt_backup_preserves_child_tool_when_renamed_to_a_reserved_name(tmp_path: Path) -> None:
    registry = AgentProfileRegistry()
    registry.load_builtins()
    child = AgentProfile(name="Child", id="0123456789ab")
    code = replace(registry.get("Code"), sub_agents=_parent("Child").sub_agents)
    save_profile(child, target_dir=tmp_path)
    registry.save(code, target_dir=tmp_path, user_dir=tmp_path)
    registry.load_user_profiles(tmp_path)
    editor = AgentProfileEdits(registry)
    save_profile(replace(code, instructions="Custom prompt"), target_dir=tmp_path)
    editor.save(
        [
            ("Child", replace(child, name="web_search")),
            ("Code", replace(code, sub_agents=SubAgentsConfig())),
        ]
    )
    fresh = AgentProfileRegistry()
    fresh.load_all(tmp_path)
    for view in (registry, fresh):
        backup = view.get("Code-Modified")
        entries = registered_sub_agents(backup, view)
        validate_sub_agent_aliases(entries)
        assert [(ref.tool_name, target.id) for ref, target in entries] == [("Child", child.id)]

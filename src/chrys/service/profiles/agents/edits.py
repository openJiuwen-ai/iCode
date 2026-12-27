# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Optimistic edits of a group of agent profiles in one directory."""

from __future__ import annotations

import stat
from contextlib import ExitStack
from copy import deepcopy
from typing import TYPE_CHECKING

from chrys.foundation.platform.files import atomic_write_owner_only_bytes, atomic_write_owner_only_text
from chrys.foundation.text.yaml_io import dump_yaml
from chrys.service.profiles.agents import serializer
from chrys.service.profiles.agents.cloning import name_key
from chrys.service.profiles.agents.loader import AgentProfileLoadError, load_profile_from_yaml, scan_profile_dir
from chrys.service.profiles.file_scan import is_filename_safe_profile_name, read_profile_bytes, read_profile_mapping

if TYPE_CHECKING:
    from pathlib import Path
    from typing import Any

    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.agents.schema import AgentProfile


class ProfileEditConflict(ValueError):
    """A file, identity or reference changed since editing began."""

    def __init__(self, name: str) -> None:
        super().__init__(name)
        self.name = name


def retarget_children(profile: AgentProfile, renames: dict[str, str]) -> bool:
    """Resolve each old name once, including swaps and chains."""
    changed = False
    for ref in profile.sub_agents.agents:
        if ref.profile in renames:
            ref.profile = renames[ref.profile]
            changed = True
    return changed


def _regular_file(path: Path) -> bool:
    try:
        mode = path.lstat().st_mode
    except FileNotFoundError:
        return False
    if not stat.S_ISREG(mode):
        raise ProfileEditConflict(path.stem)
    return True


def _restore_file(path: Path, original: bytes | None) -> None:
    exists = _regular_file(path)
    if original is None:
        if exists:
            path.unlink()
    elif not exists or read_profile_bytes(path) != original:
        atomic_write_owner_only_bytes(path, original)


def _write_backup_refs(path: Path, original: bytes, profile: AgentProfile) -> None:
    # A migration preserves settings this version does not understand. Its new
    # UTF-8 backup and the parsed profile have the same child order.
    data = read_profile_mapping(original.decode("utf-8"))
    for entry, ref in zip(data["sub_agents"]["agents"], profile.sub_agents.agents, strict=True):
        entry["profile"] = ref.profile
    atomic_write_owner_only_text(path, dump_yaml(data))


def _legacy_builtin(path: Path) -> bool:
    # A read-only reload supplies the packaged ID in memory only. Remember
    # which overrides already lacked an ID when the editor opened.
    try:
        return _regular_file(path) and not load_profile_from_yaml(path).id
    except AgentProfileLoadError, OSError, ProfileEditConflict:
        return False


class AgentProfileEdits:
    """One editor snapshot. Rebuild after save, keep other drafts across a deletion."""

    def __init__(self, registry: AgentProfileRegistry) -> None:
        self._registry = registry
        self._directory = registry.directory
        self._original = {
            profile.name: self._settings(profile)
            for profile in registry.list_profiles(include_sub_agent_only=True, include_managed=False)
        }
        self._legacy_builtins = {
            name for name in self._original if registry.is_builtin(name) and _legacy_builtin(self._path(name))
        }
        self._stored = set(registry.sources.values())
        if registry.user_directory is None:
            # Hosts may inject profiles directly without passing a source path.
            self._stored.update(name for name in self._original if self._path(name).is_file())

    def _settings(self, profile: AgentProfile) -> dict[str, Any]:
        if self._registry.is_builtin(profile.name):
            data = serializer.builtin_override_dict(profile)
            if not profile.id:
                template = self._registry.get_builtin_template(profile.name)
                if template is not None:
                    data["id"] = template.id
            return data
        return serializer.profile_to_dict(profile)

    def _path(self, name: str) -> Path:
        if not is_filename_safe_profile_name(name):
            raise ProfileEditConflict(name)
        return self._directory / f"{name}.yaml"

    def _check(self, sources: set[str], updates: list[AgentProfile], removed: set[str], new_ids: set[str]) -> None:
        """Verify files to write and the identities their references still depend on."""
        targets = {profile.name for profile in updates}
        children = {ref.profile for profile in updates for ref in profile.sub_agents.agents} - targets
        missing = (children & removed) | (children - self._original.keys() - self._registry.managed.keys())
        if missing:
            raise ProfileEditConflict(min(missing))
        inputs = sources | (children & self._original.keys())
        affected = {name_key(name) for name in inputs | targets}
        occupied = {name for name in inputs | targets if _regular_file(self._path(name))}
        scan = scan_profile_dir(self._directory)
        if scan.directory_error:
            raise scan.directory_error
        for path in scan.invalid:
            if name_key(path.stem) in affected:
                raise ProfileEditConflict(path.stem)
        checked: set[str] = set()
        for path, profile in scan.loaded:
            name = profile.name
            if profile.id in new_ids:
                raise ProfileEditConflict(name)
            if name_key(path.stem) in affected or name_key(name) in affected:
                if (
                    name not in inputs
                    or name in checked
                    or name not in occupied
                    or (not profile.id and self._registry.is_builtin(name) and name not in self._legacy_builtins)
                    or name_key(path.stem) != name_key(name)
                    or not _regular_file(path)
                    or not self._path(name).samefile(path)
                ):
                    raise ProfileEditConflict(name)
                # Children we only refer to may have newer content. A different
                # ID would silently bind this parent to another agent.
                original = self._original[name]
                current = self._settings(profile)
                if current["id"] != original["id"] or (name in sources and current != original):
                    raise ProfileEditConflict(name)
                checked.add(name)
            if name not in sources and any(ref.profile in removed for ref in profile.sub_agents.agents):
                # A parent discovered after the user reviewed the graph must not
                # silently join a destructive edit or keep a stale reference.
                raise ProfileEditConflict(name)
        # A caseless volume may resolve a filename the scanner did not list
        # (e.g. Helper.YAML). Every occupied slot needs a confirmed owner.
        owners = {name_key(name): name for name in checked}
        for name in occupied - checked:
            owner = owners.get(name_key(name))
            if owner is None or not self._path(name).samefile(self._path(owner)):
                raise ProfileEditConflict(name)
        missing = (inputs & self._stored) - checked
        if missing:
            raise ProfileEditConflict(min(missing))

    def delete(self, name: str) -> None:
        with serializer.profile_directory_lock(self._directory):
            if self._registry.is_builtin(name) or name not in self._original:
                raise ProfileEditConflict(name)
            self._check({name}, [], {name}, set())
            self._commit([], {name}, [])
            del self._original[name]
            self._stored.discard(name)

    def save(self, changes: list[tuple[str | None, AgentProfile]]) -> None:
        """Commit staged edits and their already validated parent changes."""
        with serializer.profile_directory_lock(self._directory):
            sources: set[str] = set()
            renames: dict[str, str] = {}
            ids = {settings["id"] for settings in self._original.values()}
            new_ids: set[str] = set()
            targets: set[str] = set()
            updates: list[AgentProfile] = []
            for old, profile in changes:
                key = name_key(profile.name)
                if key in targets:
                    raise ProfileEditConflict(profile.name)
                if old is None:
                    if profile.id:
                        if profile.id in ids or profile.id in new_ids:
                            raise ProfileEditConflict(profile.name)
                        new_ids.add(profile.id)
                elif (
                    old not in self._original
                    or old in sources
                    or (old != profile.name and self._registry.is_builtin(old))
                    or self._settings(profile)["id"] != self._original[old]["id"]
                ):
                    raise ProfileEditConflict(old)
                if old is not None:
                    sources.add(old)
                    if old != profile.name:
                        renames[old] = profile.name
                targets.add(key)
                updates.append(profile)
            for registered in self._registry.list_names():
                if registered not in sources and name_key(registered) in targets:
                    raise ProfileEditConflict(registered)
            self._check(sources, updates, set(renames), new_ids)

            # Migration owns its recovery journal. Preserve its completed backups
            # even if the edit fails, but include their references in this edit.
            backups = self._registry.migrate_builtin_prompts()
            for name in backups:
                if name_key(name) in targets:
                    raise ProfileEditConflict(name)
                backup = self._registry.get(name)
                if backup is not None:
                    parent = deepcopy(backup)
                    if retarget_children(parent, renames):
                        updates.append(parent)
            self._commit(updates, set(renames), backups)

    def _commit(self, updates: list[AgentProfile], renamed: set[str], backups: list[str]) -> None:
        registry = self._registry
        targets = {p.name for p in updates}
        # Restore in reverse write order. A failed undo must not prevent the
        # remaining files and registry from being restored.
        with ExitStack() as undo:
            for profile in updates:
                path = self._path(profile.name)
                original = read_profile_bytes(path) if _regular_file(path) else None
                undo.callback(_restore_file, path, original)
                if profile.name in backups:
                    if original is None:
                        raise ProfileEditConflict(profile.name)
                    _write_backup_refs(path, original, profile)
                    continue
                builtin = registry.is_builtin(profile.name)
                if builtin and not profile.id:
                    profile.id = self._original[profile.name]["id"]
                serializer.save_profile(profile, target_dir=self._directory, builtin_override=builtin)
            for name in renamed - targets:
                path = self._path(name)
                if _regular_file(path) and not any(path.samefile(self._path(target)) for target in targets):
                    undo.callback(_restore_file, path, read_profile_bytes(path))
                    path.unlink()
            undo.callback(registry.restore, registry.snapshot())
            for name in renamed:
                registry.remove(name, cascade=False)
            for profile in updates:
                registry.register(profile, source=self._path(profile.name))
            undo.pop_all()

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Optimistic edits of a group of agent profiles in one directory."""

from __future__ import annotations

import stat
from contextlib import ExitStack
from copy import deepcopy
from typing import TYPE_CHECKING

from chrys.foundation.platform.files import atomic_write_owner_only_bytes, atomic_write_owner_only_text, digest_bytes
from chrys.foundation.text.encoding import decode_bytes
from chrys.foundation.text.yaml_io import dump_yaml
from chrys.service.profiles.agents import serializer
from chrys.service.profiles.agents.cloning import name_key
from chrys.service.profiles.agents.loader import _parse_profile, scan_profile_dir
from chrys.service.profiles.agents.registry import _is_canonical_profile_file
from chrys.service.profiles.file_scan import (
    is_filename_safe_profile_name,
    profile_fingerprint,
    read_profile_bytes,
    read_profile_mapping,
)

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


def _checked_bytes(path: Path, expected: str | None) -> bytes | None:
    raw = read_profile_bytes(path) if _regular_file(path) else None
    if digest_bytes(raw) != expected:
        raise ProfileEditConflict(path.stem)
    return raw


def _restore_file(path: Path, original: bytes | None, published: str | None) -> None:
    # A later writer may now own this pathname, even during rollback.
    if _checked_bytes(path, published) is None:
        if original is not None:
            atomic_write_owner_only_bytes(path, original, create_only=True)
    elif original is None:
        path.unlink()
    else:
        atomic_write_owner_only_bytes(path, original)


def _write_updated_refs(path: Path, original: bytes, profile: AgentProfile, *, backup: bool, unlink: str | None) -> str:
    # Preserve unknown settings in untouched parents, including old prompt backups.
    data = read_profile_mapping(decode_bytes(original, errors="strict"))
    if profile.id and not data.get("id"):
        data["id"] = profile.id
    # YAML aliases may share any of these containers with unrelated settings.
    section = data["sub_agents"]
    agents = []
    for entry, ref in zip(section["agents"], profile.sub_agents.agents, strict=True):
        if ref.profile == unlink:
            continue
        updated = {**entry, "profile": ref.profile}
        # A migrated prompt still calls its tools by the original aliases.
        if backup and entry["profile"] != ref.profile and not ref.tool_name:
            updated["tool_name"] = entry["profile"]
        agents.append(updated)
    data["sub_agents"] = {**section, "agents": agents}
    text = dump_yaml(data)
    atomic_write_owner_only_text(path, text)
    return text


class AgentProfileEdits:
    """One editor snapshot. Advance only the entries actually committed by this editor."""

    def __init__(self, registry: AgentProfileRegistry, *, directory: Path | None = None) -> None:
        self._registry = registry
        self._directory = directory or registry.directory
        self._original = {
            profile.name: self._settings(profile)
            for profile in registry.list_profiles(include_sub_agent_only=True, include_managed=False)
        }
        stored = set(registry.sources.values())
        if registry.user_directory is None:
            # Hosts may inject profiles directly without passing a source path.
            stored.update(name for name in self._original if self._path(name).is_file())

        # Use the version read with the profile. A file may already have
        # changed between application startup and opening the editor.
        versions = registry.source_fingerprints if self._directory == registry.directory else {}
        self._fingerprints = {
            name: versions[name] if name in versions else profile_fingerprint(self._path(name))
            for name in stored & self._original.keys()
        }
        self._pending_backups: set[str] = set()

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

    def _check(
        self,
        sources: set[str],
        updates: list[AgentProfile],
        removed: set[str],
        new_ids: set[str],
        *,
        unlink_parents: set[str] | None = None,
    ) -> tuple[dict[str, str | None], AgentProfile | None]:
        """Verify files to write and the identities their references still depend on."""
        targets = {profile.name for profile in updates}
        children = {ref.profile for profile in updates for ref in profile.sub_agents.agents} - targets
        missing = (children & removed) | (children - self._original.keys() - self._registry.managed.keys())
        if missing:
            raise ProfileEditConflict(min(missing))
        inputs = sources | (children & self._original.keys())
        # Only a new destination reserves every spelling. A delete on a
        # case-sensitive volume must leave a distinct, differently cased owner alone.
        destinations = {name_key(name) for name in targets}

        def affected(name: str) -> bool:
            return name in inputs or name_key(name) in destinations

        occupied = {name for name in inputs | targets if _regular_file(self._path(name))}
        scan = scan_profile_dir(self._directory)
        if scan.directory_error:
            raise scan.directory_error
        for path in scan.invalid:
            # Removing a name requires checking every potential parent, including
            # files created since the editor opened. Unread bytes can hide a reference.
            if affected(path.stem) or (removed and scan.fingerprints[path] is None):
                raise ProfileEditConflict(path.stem)
        if removed:
            for parent in self._registry.list_profiles(include_sub_agent_only=True):
                if unlink_parents and parent.name in unlink_parents:
                    continue
                if parent.name not in sources and any(ref.profile in removed for ref in parent.sub_agents.agents):
                    raise ProfileEditConflict(parent.name)
        checked: dict[str, str | None] = {}
        for path, profile in scan.loaded:
            name = profile.name
            if profile.id in new_ids:
                raise ProfileEditConflict(name)
            if affected(path.stem) or affected(name):
                if (
                    name not in inputs
                    or name in checked
                    or name not in occupied
                    # Legacy profiles have no stable identity to compare.
                    or (not profile.id and scan.fingerprints[path] != self._fingerprints.get(name))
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
                # Migration can replace a builtin with its canonical settings.
                # Accept only the exact bytes of the original settings.
                if (
                    name in sources
                    and scan.fingerprints[path] != self._fingerprints.get(name)
                    and (
                        not self._registry.is_builtin(name)
                        or scan.fingerprints[path] != digest_bytes(dump_yaml(original).encode())
                    )
                ):
                    raise ProfileEditConflict(name)
                checked[name] = scan.fingerprints[path]
            if name not in sources and any(ref.profile in removed for ref in profile.sub_agents.agents):
                # A parent discovered after the user reviewed the graph must not
                # silently join a destructive edit or keep a stale reference.
                raise ProfileEditConflict(name)
        # A caseless volume may resolve a filename the scanner did not list
        # (e.g. Helper.YAML). Every occupied slot needs a confirmed owner.
        missing = (inputs & self._fingerprints.keys()) - checked.keys()
        if missing:
            raise ProfileEditConflict(min(missing))
        owners = {name_key(name): name for name in checked}
        for name in occupied - checked.keys():
            owner = owners.get(name_key(name))
            if owner is None or not self._path(name).samefile(self._path(owner)):
                raise ProfileEditConflict(name)
            checked[name] = checked[owner]

        # A second editor may have retired the fallback shown in the draft.
        # Choose its replacement from the same locked view used to authorize the edit.
        fallback = None
        retiring = {p.name for p in self._registry.list_profiles(include_managed=False)} & (
            removed | {p.name for p in updates if p.sub_agent_only}
        )
        if retiring:
            base = self._registry.reload_base()
            live = {p.name: p for p in base.list_profiles(include_sub_agent_only=True, include_managed=False)}
            # Reload keeps unreadable overrides. Their pristine templates
            # cannot vouch for an eligible replacement on disk.
            for path in scan.invalid:
                if name := self._registry.sources.get(path):
                    live.pop(name, None)
                # A first override has no recorded source yet.
                if scan.fingerprints[path] is None and (builtin := self._registry.resolve_builtin_filename(path.stem)):
                    live.pop(builtin, None)
            # A noncanonical file may override a builtin or be quarantined.
            # Count only overrides already at their registered paths.
            disk = {p.name: p for path, p in scan.loaded if _is_canonical_profile_file(path, self._path(p.name))}
            for _, profile in scan.loaded:
                if profile.name not in disk:
                    live.pop(profile.name, None)
            live.update(disk)
            for name in removed:
                live.pop(name, None)
            live.update((p.name, p) for p in updates)
            fallback = next((p for p in live.values() if not p.sub_agent_only), None)
            if fallback is None:
                raise ProfileEditConflict(min(retiring))

        return checked, fallback

    def delete(self, name: str, *, cascade: bool = False) -> AgentProfile | None:
        """Editors require an explicit unlink. ACP removes the references in the same transaction."""
        with serializer.profile_directory_lock(self._directory):
            if self._registry.protects_builtin_name(name) or name not in self._original:
                raise ProfileEditConflict(name)
            parents = self._registry.profiles_referencing(name) if cascade else []
            # A packaged template has no user file to change. An override does.
            stored = [p for p in parents if not self._registry.is_builtin(p.name) or p.name in self._fingerprints]
            sources = {name, *(p.name for p in stored)}
            expected, fallback = self._check(sources, [], {name}, set(), unlink_parents={p.name for p in parents})
            self._commit(deepcopy(stored), {name}, sources, expected, unlink=name if cascade else None)
            return fallback

    def _forget(self, name: str) -> None:
        self._fingerprints.pop(name, None)
        self._pending_backups.discard(name)
        del self._original[name]

    def save(self, changes: list[tuple[str | None, AgentProfile]]) -> AgentProfile | None:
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
                if key in targets or (
                    self._registry.protects_builtin_name(profile.name) and not self._registry.is_builtin(profile.name)
                ):
                    raise ProfileEditConflict(profile.name)
                if old is None:
                    if profile.id:
                        if profile.id in ids or profile.id in new_ids:
                            raise ProfileEditConflict(profile.name)
                        new_ids.add(profile.id)
                elif (
                    old not in self._original
                    or old in sources
                    or (old != profile.name and self._registry.protects_builtin_name(old))
                    or self._settings(profile)["id"] != self._original[old]["id"]
                ):
                    raise ProfileEditConflict(old)
                if old is not None:
                    sources.add(old)
                    if old != profile.name:
                        renames[old] = profile.name
                targets.add(key)
                updates.append(deepcopy(profile))
            for registered in self._registry.list_names():
                if registered not in sources and name_key(registered) in targets:
                    raise ProfileEditConflict(registered)

            # Migration owns its recovery journal. Preserve its completed backups
            # even if the edit fails, but include their references in this edit.
            for name in self._registry.migrate_builtin_prompts():
                backup = self._registry.get(name)
                if backup is not None and name not in self._original:
                    self._original[name] = self._settings(backup)
                    self._fingerprints[name] = profile_fingerprint(self._path(name))
                    self._pending_backups.add(name)

            refs_only: set[str] = set()
            if renames:
                for old, proposed in changes:
                    if old != proposed.name or old not in self._fingerprints:
                        continue
                    parent = deepcopy(self._registry.get(old))
                    if parent is not None and retarget_children(parent, renames) and parent == proposed:
                        refs_only.add(old)
            # A completed migration survives a failed save. On retry use its
            # original snapshot, including siblings only referenced by a backup.
            for name in sorted(self._pending_backups):
                if name_key(name) in targets:
                    raise ProfileEditConflict(name)
                parent = deepcopy(self._registry.get(name))
                if parent is not None and retarget_children(parent, renames):
                    updates.append(parent)
                    refs_only.add(name)
                    sources.add(name)
            expected, fallback = self._check(sources, updates, set(renames), new_ids)
            self._commit(updates, set(renames), refs_only, expected)
            self._pending_backups.clear()
            return fallback

    def _commit(
        self,
        updates: list[AgentProfile],
        renamed: set[str],
        refs_only: set[str],
        expected: dict[str, str | None],
        *,
        unlink: str | None = None,
    ) -> None:
        registry = self._registry
        written: dict[str, str | None] = {}
        saved: list[AgentProfile] = []
        # Restore in reverse write order. A failed undo must not prevent the
        # remaining files and registry from being restored.
        with ExitStack() as undo:
            for profile in updates:
                path = self._path(profile.name)
                original = _checked_bytes(path, expected.get(path.stem))
                builtin = registry.is_builtin(profile.name)
                if builtin and not profile.id:
                    profile.id = self._original[profile.name]["id"]
                try:
                    if profile.name in refs_only:
                        if original is None:
                            raise ProfileEditConflict(profile.name)
                        text = _write_updated_refs(
                            path, original, profile, backup=profile.name in self._pending_backups, unlink=unlink
                        )
                    else:
                        text = serializer.profile_yaml(profile, builtin_override=builtin)
                        serializer.save_profile(
                            profile, target_dir=self._directory, create_only=original is None, _prepared_yaml=text
                        )
                except BaseException as exc:
                    # Failed post-publication verification removes the writer's
                    # file. Restore only an empty slot, never a replacement.
                    if original is not None and not _regular_file(path):
                        atomic_write_owner_only_bytes(path, original, create_only=True)
                    if isinstance(exc, FileExistsError):
                        raise ProfileEditConflict(profile.name) from exc
                    raise
                # A reread here could adopt another writer's replacement as ours.
                written[profile.name] = digest_bytes(text.encode("utf-8", errors="backslashreplace"))
                undo.callback(_restore_file, path, original, written[profile.name])
                saved.append(_parse_profile(path, text))
            for name in renamed - written.keys():
                path = self._path(name)
                if _regular_file(path) and any(path.samefile(self._path(target)) for target in written):
                    continue
                original = _checked_bytes(path, expected.get(path.stem))
                if original is not None:
                    path.unlink()
                    undo.callback(_restore_file, path, original, None)
            undo.callback(registry.restore, registry.snapshot())
            for name in renamed:
                registry.remove(name, cascade=name == unlink)
            for profile in saved:
                registry.register(profile, source=self._path(profile.name), fingerprint=written[profile.name])
            undo.pop_all()
        for name in renamed:
            self._forget(name)
        self._fingerprints.update(written)
        for profile in saved:
            self._original[profile.name] = self._settings(profile)

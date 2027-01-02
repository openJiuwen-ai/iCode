# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Model file edits and the default-selection policy of an interactive editor."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import TYPE_CHECKING, cast

from chrys.foundation.config.errors import ConfigValueError
from chrys.foundation.config.runtime_pointer import set_model_pointer
from chrys.foundation.config.settings_store import ModelDefaultChanged
from chrys.foundation.config.spec import SettingOrigin, Source
from chrys.foundation.i18n import msg
from chrys.foundation.text.reading_order import reading_order
from chrys.foundation.text.yaml_io import normalized_yaml_string
from chrys.service.profiles.agents.serializer import profile_directory_lock
from chrys.service.profiles.models import env_bridge, serializer
from chrys.service.profiles.models.loader import parse_model_mapping, read_profile_dir, stored_profile
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.resolver import (
    canonical_model_id,
    is_managed_model_id,
    is_managed_model_route,
    resolve_profile_selector,
    resolve_selectable_profile,
)
from chrys.service.profiles.models.schema import ModelProfile, is_model_profile_selectable
from chrys.service.profiles.reload import ProfileReload

if TYPE_CHECKING:
    from collections.abc import Mapping


_EDIT_CHANGED = msg(
    "profiles.model_edit_changed", fallback="Model profile changed on disk. Run /reload and reopen the editor."
)
_NAME_CONFLICT = msg("profiles.model_name_conflict", fallback="A model profile with this name already exists.")
_AMBIGUOUS_DEFAULT = msg(
    "profiles.model_default_ambiguous",
    fallback="The default model name is ambiguous. Select a model by ID before editing.",
)


@dataclass(frozen=True, slots=True)
class ModelCloneSource:
    """Source captured before handing a copy to the writer thread."""

    profile: ModelProfile = field(repr=False)
    files: frozenset[Path] | None  # None only for injected models.


@dataclass(frozen=True, slots=True)
class ModelDeletion:
    deleted: bool
    missing: bool


@dataclass(frozen=True, slots=True)
class ModelEditResult:
    """The profile change committed even if saving the separate default failed."""

    default_id: str
    default_error: OSError | ValueError | None = None
    missing: bool = False
    saved_source: ModelCloneSource | None = field(default=None, repr=False, compare=False)


def _set_active(profile_id: str | None) -> None:
    set_model_pointer(profile_id, origin=SettingOrigin(layer=Source.PROCESS_RUNTIME))


def _read_models(
    directory: Path | None, *, tracked_paths: frozenset[Path] = frozenset(), preferred_directory: Path | None = None
) -> ModelProfileRegistry:
    """Read current files with reload precedence, without retaining invalid documents."""
    scan = read_profile_dir(directory, tracked_paths=tracked_paths)
    if scan.directory_error:
        raise scan.directory_error
    profiles = ModelProfileRegistry()
    profiles.register_sources(scan.loaded, directory=directory or preferred_directory)
    return profiles


def _check_name(profiles: ModelProfileRegistry, profile_id: str, name: str) -> None:
    current = profiles.get(profile_id)
    if current and current.name == name:
        return  # Existing case variants can still be edited or renamed apart.
    if any(other.id != profile_id and other.name.casefold() == name.casefold() for other in profiles.list_profiles()):
        raise ConfigValueError(_NAME_CONFLICT.bind())


class ModelProfileEdits:
    """Use save/delete for plain file operations, without adopting or changing defaults."""

    def __init__(self, registry: ModelProfileRegistry) -> None:
        if registry.uninitialized:
            registry.load_all()
        self._registry = registry

    def editable_profiles(self) -> list[ModelProfile]:
        """Use the same reading order for the editor and for default promotion."""
        drafts = (replace(profile) for profile in self._registry.list_profiles(include_managed=False))
        return sorted(drafts, key=lambda p: reading_order(p.name))

    def _editable_sources(self, profile_id: str, *, saving: bool = False) -> list[Path]:
        # An embedded registry can read a different directory. Its files are
        # not targets for user edits, even if a user profile has the same ID.
        sources = self._registry.source_paths(profile_id)
        # Reading another ID can transfer the last path away from an open editor.
        # Only an explicit reread or reload may establish its new source.
        if saving and not sources and self._registry.is_file_backed(profile_id):
            raise ConfigValueError(_EDIT_CHANGED.bind())
        target = serializer.profile_path(profile_id)
        if any(path.parent != target.parent for path in sources):
            raise ValueError(f"Model profile {profile_id!r} is outside the user models directory.")
        # Check every target before removing even the first legacy copy.
        targets = [target] if saving or not sources else sources
        for path in targets:
            owner = stored_profile(path)
            if owner is not None and not sources and self._registry.get(profile_id) is not None:
                raise ValueError(f"Model profile {profile_id!r} has no registered source for {path.name!r}.")
            if owner is not None and owner.id != profile_id:
                raise ValueError(f"Model profile file {path.name!r} belongs to {owner.id!r}. Reload and retry.")
        return targets

    def read_for_edit(self, profile_id: str) -> ModelProfile | None:
        """An explicit read advances one editor's baseline. A failed write never does."""
        known = self._registry.get(profile_id)
        sources = self._registry.source_paths(profile_id)
        directory = serializer.user_profiles_dir()
        if any(path.parent != directory for path in sources):
            return known  # Respect embedded registries.
        if not sources:
            if self._registry.is_file_backed(profile_id):
                if self._registry.user_directory != directory:
                    return None  # Never substitute a user file for a lost embedded source.
            elif known is not None or self._registry.user_directory != directory:
                return known  # An injected profile can have no file yet.
        disk = _read_models(directory)
        current = disk.get(profile_id)
        if current is None:
            # Keep the old identity so retrying the stale update cannot recreate it.
            return None
        if current != known or sources != disk.source_paths(profile_id):
            self._registry.remove(profile_id)
            self._registry.register_sources(
                (path, value) for path, value in disk.sources.items() if value.id == profile_id
            )
        return current

    def save_patch(
        self, profile_id: str, fields: Mapping[str, object], *, baseline: ModelProfile | None = None
    ) -> Path:
        """Merge an ACP partial edit against the last committed document."""
        with profile_directory_lock(serializer.user_profiles_dir()):
            known = baseline or self._registry.get(profile_id)
            sources = self._registry.source_paths(profile_id)
            self._editable_sources(profile_id, saving=True)
            disk = _read_models(serializer.user_profiles_dir())
            current = disk.get(profile_id)
            if len(disk.source_paths(profile_id)) > 1 and serializer.profile_path(profile_id) not in disk.sources:
                raise ValueError("Multiple files define this model profile. Resolve the conflict and retry.")
            if current is None and not sources:
                current = self._registry.get(profile_id)  # An injected profile can have no file yet.
            if current != known and (
                current is None
                or known is None
                or (current.name != known.name and current.name != fields.get("name"))
                or any(
                    key not in {"id", "name"} and value is not None and not (key == "api_key" and value in ("", "***"))
                    for key, value in fields.items()
                )
            ):
                raise ValueError("Model profile changed on disk. Read it again before saving.")
            data = serializer.profile_to_dict(current) if current else {}
            data.update({key: value for key, value in fields.items() if value is not None})
            data["id"] = profile_id
            if current is not None and fields.get("api_key") in (None, "", "***"):
                data["api_key"] = current.api_key
            elif fields.get("api_key") == "***":
                raise ValueError(
                    "Model profile api_key is still masked; re-enter the secret after renaming or copying the profile."
                )
            name = data.get("name")
            if isinstance(name, str):
                _check_name(disk, profile_id, normalized_yaml_string(name))
            return self._save(data)

    def save(self, profile: ModelProfile | Mapping[str, object]) -> Path:
        with profile_directory_lock(serializer.user_profiles_dir()):
            return self._save(profile)

    def _save(self, profile: ModelProfile | Mapping[str, object]) -> Path:
        return self._publish(self._prepare(profile))

    def _prepare(self, profile: ModelProfile | Mapping[str, object]) -> ModelProfile:
        """Validate a complete draft with the same rules as a later reload."""
        data = serializer.profile_to_dict(profile) if isinstance(profile, ModelProfile) else dict(profile)
        for key, value in data.items():
            if isinstance(value, str):
                data[key] = normalized_yaml_string(value)
        profile_id = data.setdefault("id", "")
        saved = parse_model_mapping(data, Path(f"{profile_id}.yaml"))
        self._editable_sources(saved.id, saving=True)
        return saved

    def _publish(self, saved: ModelProfile) -> Path:
        path = serializer.save_profile(saved)
        self._registry.register(saved, source=path)
        return path

    def delete(self, profile_id: str, *, baseline: ModelProfile | None = None) -> ModelDeletion:
        with profile_directory_lock(serializer.user_profiles_dir()):
            # A client may delete from the live session list or from an older open editor.
            known = baseline or self._registry.get(profile_id)
            if known is not None:
                disk = _read_models(serializer.user_profiles_dir())
                current = disk.get(profile_id)
                # Missing aliases are harmless. A new source would survive the deletion.
                new_sources = set(disk.source_paths(profile_id)).difference(self._registry.source_paths(profile_id))
                if current is not None and (current != known or new_sources):
                    raise ValueError("Model profile changed on disk. Read it again before deleting.")
            return self._delete(profile_id)

    def _delete(self, profile_id: str) -> ModelDeletion:
        # A canonical save may sit alongside the original .yml or differently named file.
        # Every source must go or a reload will resurrect the profile.
        sources = self._editable_sources(profile_id)
        deleted = False
        for path in sources:
            if serializer.delete_profile(profile_id, path=path):
                deleted = True
        self._registry.remove(profile_id)
        return ModelDeletion(deleted, not deleted and not any(path.is_file() for path in sources))

    def _selected_default(self, selector: str) -> str:
        # Resolve before a rename or deletion can give this name a new owner.
        profile = resolve_profile_selector(self._registry, selector)
        if (
            profile is None
            and selector
            and any(
                candidate.name.casefold() == selector.casefold()
                for candidate in self._registry.list_profiles(include_managed=False)
            )
        ):
            raise ConfigValueError(_AMBIGUOUS_DEFAULT.bind())
        return profile.id if profile is not None else selector

    def clone_source(self, profile_id: str) -> ModelCloneSource | None:
        source = self._registry.get(profile_id)
        if source is None or profile_id in self._registry.managed:
            return None
        files = (
            frozenset(self._registry.source_paths(profile_id)) if self._registry.is_file_backed(profile_id) else None
        )
        return ModelCloneSource(replace(source), files)

    def _check_clone(self, disk: ModelProfileRegistry, target_id: str, source: ModelCloneSource | None) -> None:
        if source is None:
            return
        if self._registry.get(target_id) is not None or disk.get(target_id) is not None:
            raise ConfigValueError(_EDIT_CHANGED.bind())
        original = source.profile
        if self.clone_source(original.id) != source:
            raise ConfigValueError(_EDIT_CHANGED.bind())
        # Source ownership follows reload, even when the destination is the user directory.
        # An unbound file-backed registry owns only its explicitly tracked paths.
        directory = self._registry.user_directory
        user_dir = serializer.user_profiles_dir()
        if directory is None and source.files is None:
            directory = user_dir  # Keep checking for files that supersede a fileless injection.
        paths = source.files or frozenset()
        if directory != user_dir or any(path.parent != directory for path in paths):
            disk = _read_models(directory, tracked_paths=paths, preferred_directory=self._registry.preferred_directory)
            # A newly added model in a bound directory would shadow this copy on reload.
            if disk.get(target_id) is not None:
                raise ConfigValueError(_EDIT_CHANGED.bind())
        if source.files is None:
            if disk.get(original.id) is not None:
                raise ConfigValueError(_EDIT_CHANGED.bind())
            return
        if disk.get(original.id) != original or frozenset(disk.source_paths(original.id)) != source.files:
            raise ConfigValueError(_EDIT_CHANGED.bind())

    def create(self, profile: ModelProfile, *, clone_source: ModelCloneSource | None = None) -> Path:
        """Persist a new editor draft unless another window already claimed its ID or name."""
        with profile_directory_lock(serializer.user_profiles_dir()):
            disk = _read_models(serializer.user_profiles_dir())
            self._check_clone(disk, profile.id, clone_source)
            if disk.get(profile.id) is not None:
                raise ConfigValueError(_EDIT_CHANGED.bind())
            _check_name(disk, profile.id, normalized_yaml_string(profile.name))
            return self._save(profile)

    def save_edit(
        self, profile: ModelProfile, default_id: str, *, clone_source: ModelCloneSource | None = None
    ) -> ModelEditResult:
        """Preserve a selection by name across a rename. A first save claims a missing default."""
        with profile_directory_lock(serializer.user_profiles_dir()):
            selected = self._selected_default(default_id)
            selector = env_bridge.get_active_profile_id()
            active = resolve_profile_selector(self._registry, selector)
            profile = self._prepare(profile)
            disk = _read_models(serializer.user_profiles_dir())
            self._check_clone(disk, profile.id, clone_source)
            current = disk.get(profile.id)
            file_backed = current is not None or bool(self._registry.source_paths(profile.id))
            if file_backed and current != self._registry.get(profile.id):
                raise ConfigValueError(_EDIT_CHANGED.bind())
            _check_name(disk, profile.id, profile.name)
            # While the old name still identifies this profile, switch the
            # durable selector to its ID. A failed settings write must leave
            # that name intact, even when another profile differs only by case.
            pinned = None
            if (
                current is not None
                and current.name != profile.name
                and default_id != selected == profile.id
                and resolve_profile_selector(disk, default_id) is current
            ):
                pinned = _write_default(default_id, profile.id)
                if pinned.default_error is not None:
                    raise pinned.default_error
            self._publish(profile)
            if (
                active is not None
                and active.id == profile.id
                and canonical_model_id(self._registry, selector) != profile.id
            ):
                _set_active(profile.id)
            # Return the committed source under the same lock, even if writing the
            # default fails. A later registry refresh must not replace the editor's view.
            saved_source = self.clone_source(profile.id)
            result = pinned or self._default_after_save(disk, profile.id, default_id, selected)
            return replace(result, saved_source=saved_source)

    def _default_after_save(
        self, disk: ModelProfileRegistry, profile_id: str, default_id: str, selected: str
    ) -> ModelEditResult:
        # A peer may have added the durable default after this editor opened.
        # Only reclaim a missing or hollow selection if disk agrees.
        if is_managed_model_id(default_id) or is_managed_model_route(default_id):
            return ModelEditResult(default_id)
        on_disk = resolve_selectable_profile(disk, default_id)
        if on_disk is not None and on_disk.id != profile_id:
            return ModelEditResult(default_id)
        if profile_id == selected or resolve_selectable_profile(self._registry, selected) is None:
            return _write_default(default_id, profile_id)
        return ModelEditResult(default_id)

    def delete_edit(self, profile_id: str, default_id: str, *, seed: ModelProfile | None = None) -> ModelEditResult:
        """Repair each pointer only if it referred to the deleted profile."""
        with profile_directory_lock(serializer.user_profiles_dir()):
            # Check the original file owners before refreshing the list of
            # candidates. A peer may have both changed and removed defaults.
            self._editable_sources(profile_id)
            active = resolve_profile_selector(self._registry, env_bridge.get_active_profile_id())
            latest = ProfileReload(None, self._registry)
            latest.scan(read_only=True, bound_only=True)
            latest.check_versions()
            models = cast("ModelProfileRegistry", latest.models)
            # An empty unbound registry may load user files on editor construction.
            # Check the exact view the deletion will use, including those sources.
            edits = ModelProfileEdits(models)
            target = models.get(profile_id)
            # A new file is not part of the confirmed deletion, even if its contents match.
            new_sources = set(models.source_paths(profile_id)).difference(self._registry.source_paths(profile_id))
            if target is None:
                # A bound-only scan can miss an untracked canonical file. Never delete it by fallback.
                if stored_profile(serializer.profile_path(profile_id)) is not None:
                    raise ConfigValueError(_EDIT_CHANGED.bind())
            elif target != self._registry.get(profile_id) or new_sources:
                raise ConfigValueError(_EDIT_CHANGED.bind())
            current = env_bridge.get_global_default_profile_id()
            selected = edits._selected_default(current)
            # If the file itself is already gone, its old name can only be
            # recovered from the open editor, and only if still unclaimed.
            if current == default_id and target is None and resolve_profile_selector(models, current) is None:
                selected = self._selected_default(default_id)
            removal = edits._delete(profile_id) if target is not None else ModelDeletion(deleted=False, missing=True)
            profiles = edits.editable_profiles()
            if not profiles and seed is not None:
                edits._save(seed)
                profiles = [seed]
            latest.install()
            first = next((p for p in profiles if is_model_profile_selectable(p)), None)
            result = ModelEditResult(current)
            if profile_id == selected:
                fallback = first or (profiles[0] if profiles else None)
                result = _write_default(current, fallback.id if fallback else "")
        if active is not None and active.id == profile_id:
            # A dangling or hollow file default cannot replace the runtime model.
            file_default = env_bridge.get_global_default_profile_id()
            replacement = resolve_selectable_profile(self._registry, file_default) or first
            _set_active(replacement.id if replacement else None)
        return ModelEditResult(result.default_id, result.default_error, missing=removal.missing)


def _write_default(previous: str, selected: str) -> ModelEditResult:
    # Match the exact selector we read. A peer can add a new ID equal to an
    # old display name, or explicitly clear a previously nonempty default.
    try:
        env_bridge.set_global_default_profile_id(selected, expected_models=frozenset({previous}))
    except ModelDefaultChanged as exc:
        return ModelEditResult(exc.current)
    except (OSError, ValueError) as exc:
        return ModelEditResult(previous, default_error=exc)
    return ModelEditResult(selected)


async def refresh_edited_models(registry: ModelProfileRegistry | None) -> None:
    """Refresh files on editor close and adopt the saved default only without a usable selection."""
    if registry is not None:
        profiles = ProfileReload(None, registry)
        await asyncio.to_thread(profiles.scan, read_only=True, bound_only=True)
        profiles.check_versions()
        profiles.install()
    active_id = env_bridge.get_active_profile_id()
    if active_id and (registry is None or resolve_selectable_profile(registry, active_id) is not None):
        return
    default_id = await asyncio.to_thread(env_bridge.get_global_default_profile_id)
    if default_id and (registry is None or resolve_selectable_profile(registry, default_id) is not None):
        _set_active(default_id)

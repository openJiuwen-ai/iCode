# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Single-agent writes by name, including built-in overrides and cascading deletes."""

from __future__ import annotations

import uuid
from copy import deepcopy
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from chrys.service.profiles.agents import serializer
from chrys.service.profiles.agents.edits import AgentProfileEdits, ProfileEditConflict
from chrys.service.profiles.agents.loader import AgentProfileLoadError, _parse_profile, parse_agent_mapping
from chrys.service.profiles.agents.registry import BUILTIN_PROFILE_NAMES

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.agents.schema import AgentProfile


class UserAgentProfileError(ValueError):
    """The requested operation cannot modify the named user profile."""


@dataclass(frozen=True, slots=True)
class AgentProfileWrite:
    profile: AgentProfile
    path: Path
    ignored_fields: tuple[str, ...]


def _stored_profile(name: str) -> AgentProfile | None:
    try:
        return serializer.stored_profile(name)
    except AgentProfileLoadError as err:
        msg = f"Cannot verify ownership of agent profile file for {name!r}; refusing to modify it. {err}"
        raise UserAgentProfileError(msg) from err


def _require_owner(name: str, owner: AgentProfile | None) -> None:
    if owner is not None and owner.name != name:
        raise UserAgentProfileError(
            f"Agent profile file for {name!r} belongs to {owner.name!r}; refusing to modify it."
        )


def _override_settings(profile: AgentProfile) -> dict[str, Any]:
    """Compare only user-owned settings, ignoring the order of script extensions."""
    normalized = deepcopy(profile)
    normalized.skills.script_extensions.sort()
    return serializer.builtin_override_dict(normalized)


class UserAgentProfiles:
    """Operate on the user directory even when the registry was loaded elsewhere."""

    def __init__(self, registry: AgentProfileRegistry) -> None:
        if not registry.list_names():
            registry.load_all(registry.user_directory)
        self._registry = registry

    def write(
        self,
        data: dict[str, object],
        *,
        restore_masked: Callable[[dict[str, object]], None] | None = None,
    ) -> AgentProfileWrite:
        """Write a complete profile by name. A different name leaves the original intact."""
        directory = serializer.user_profiles_dir()
        with serializer.profile_directory_lock(directory):
            # A masked read must be resolved while the same lock covers the write.
            # Neither the caller nor a later edit should see our restored secrets.
            fields = deepcopy(data)
            if restore_masked is not None:
                restore_masked(fields)
            target = directory / f"{fields.get('name', 'profile')}.yaml"
            profile = parse_agent_mapping(fields, target)
            name = profile.name
            stored = _stored_profile(name)
            _require_owner(name, stored)
            registry = self._registry
            builtin = registry.is_builtin(name)
            if name in BUILTIN_PROFILE_NAMES and not builtin:
                raise UserAgentProfileError(f"Load the built-in template before editing {name!r}.")
            if not profile.id:
                previous = stored or registry.get_builtin_template(name)
                if previous is None and name not in registry.sources.values():
                    previous = registry.get_native_profile(name, "")
                profile.id = previous.id if previous and previous.id else uuid.uuid4().hex[:12]
            # Reparse the exact text being published, as in batch edits. This
            # includes list instructions joined before YAML trims line endings.
            text = serializer.profile_yaml(profile, builtin_override=builtin)
            saved = _parse_profile(target, text)
            if builtin:
                registry.migrate_builtin_prompts(directory)
            path = serializer.save_profile(saved, target_dir=directory, _prepared_yaml=text)
            registry.register(saved, source=path)
            # Registration enforces built-in prompts. Only report an explicit attempt to change them.
            ignored = []
            if builtin and "instructions" in fields and saved.instructions != profile.instructions:
                ignored.append("instructions")
            compaction = fields.get("compaction")
            if (
                builtin
                and isinstance(compaction, dict)
                and "last_words_template" in compaction
                and saved.compaction.last_words_template != profile.compaction.last_words_template
            ):
                ignored.append("compaction.last_words_template")
            return AgentProfileWrite(saved, path, tuple(ignored))

    def delete(self, name: str) -> bool:
        """Remove a user profile and its references in one edit transaction."""
        directory = serializer.user_profiles_dir()
        with serializer.profile_directory_lock(directory):
            registry = self._registry
            # An unregistered spelling may alias the built-in's file on a caseless volume.
            builtin = name if name in BUILTIN_PROFILE_NAMES else None
            if not builtin and registry.get(name) is None:
                builtin = registry.resolve_builtin_filename(name)
            if builtin:
                raise UserAgentProfileError(f"Built-in agent profiles cannot be deleted; reset {builtin!r} instead.")
            owner = _stored_profile(name)
            _require_owner(name, owner)
            if owner is None:
                return False
            for parent in registry.profiles_referencing(name):
                if registry.is_builtin(parent.name):
                    continue
                parent_owner = _stored_profile(parent.name)
                if parent_owner is None:
                    msg = (
                        f"Parent agent profile file for {parent.name!r} is missing; "
                        "refusing to recreate it during deletion."
                    )
                    raise UserAgentProfileError(msg)
                _require_owner(parent.name, parent_owner)
            try:
                AgentProfileEdits(registry, directory=directory).delete(name, cascade=True)
            except ProfileEditConflict as exc:
                raise UserAgentProfileError(
                    f"Cannot verify ownership of agent profile file for {exc.name!r}. Reload and retry."
                ) from exc
            return True

    def reset(self, name: str) -> tuple[AgentProfile, bool]:
        """Reset a built-in, keeping an override only when integrations require one."""
        directory = serializer.user_profiles_dir()
        with serializer.profile_directory_lock(directory):
            registry = self._registry
            current = registry.get(name)
            template = registry.get_builtin_template(name)
            if current is None or template is None:
                raise UserAgentProfileError(f"Built-in agent profile not found: {name}")
            owner = _stored_profile(name)
            override = owner if owner is not None and owner.name == name else None
            if override is not None:
                registry.migrate_builtin_prompts(directory)
            # Preserve integrations from the locked file, including changes
            # made after this editor opened.
            reset = registry.build_builtin_reset(name, preserve_from=override)
            settings = _override_settings(reset)
            changed = reset != current
            if settings == _override_settings(template):
                # The alias may be owned by a distinct, case-variant user profile.
                if override is not None:
                    changed = serializer.delete_profile(name) or changed
                if changed:
                    registry.register_template(reset)
            elif changed or (override is not None and settings != _override_settings(override)):
                _require_owner(name, owner)
                source = serializer.save_profile(reset, target_dir=directory, builtin_override=True)
                registry.register(reset, source=source)
                changed = True
            return reset, changed

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""AgentProfileRegistry — register, load, and switch agent profiles."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import unicodedata
import uuid
from collections import Counter
from collections.abc import Callable, Collection, Iterable
from copy import deepcopy
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Final

from chrys.foundation.config.errors import ConfigError
from chrys.foundation.config.settings import DEFAULT_AGENT_PROFILE
from chrys.foundation.i18n import DisplayPath, msg
from chrys.service.profiles.agents.loader import (
    AgentProfileLoadError,
    load_profile_from_yaml,
    scan_profile_dir,
)
from chrys.service.profiles.file_scan import profile_fingerprint

if TYPE_CHECKING:
    from chrys.service.profiles.agents.schema import AgentProfile
    from chrys.service.profiles.file_scan import ProfileDirScan

logger = logging.getLogger(__name__)

_UNVERIFIED_CHILD = msg(
    "profiles.reload_unverified_child",
    fallback="Cannot verify the subagents of {parent}. Check {path} and retry the reload.",
)

# Stable hardcoded ids for built-in profiles.  Mirrors what is stamped into
# the YAML files under ``service/profiles/agents/builtins/``.  Used by the legacy-id
# migration so a user's shadow profile (e.g. ``~/.chrys/agents/Code.yaml``)
# inherits the same id as the builtin it overrides — preserving the
# "this is still the Code agent" identity for future sync/distribution.
_BUILTIN_IDS: dict[str, str] = {
    "Code": "b011c0de0001",
    "Explore": "b011e80e0002",
    "General": "b0119e4e0004",
    "QA": "b0119a000005",
}
BUILTIN_PROFILE_NAMES: Final = frozenset(_BUILTIN_IDS)

# The removed builtin ``Plan`` subagent, whose references user profiles may still carry.
_RETIRED_PLAN_PROFILE = "Plan"


@dataclass
class AgentProfileRegistrySnapshot:
    """Restorable snapshot of registry-owned in-memory state.

    Transactional saves currently mutate only ``profiles``, but the full
    registry metadata is captured so future changes stay rollback-safe.
    """

    profiles: dict[str, AgentProfile]
    builtin_profiles: dict[str, AgentProfile]
    user_dir: Path | None
    sources: dict[Path, str] = field(default_factory=dict)
    source_fingerprints: dict[str, str | None] = field(default_factory=dict)


def legacy_profile_id(name: str) -> str:
    return _BUILTIN_IDS.get(name) or uuid.uuid4().hex[:12]


def builtin_profile_paths() -> list[Path]:
    return sorted((Path(__file__).parent / "builtins").glob("*.yaml"))


def _default_user_dir() -> Path:
    from chrys.foundation.platform import get_platform

    return get_platform().config_dir / "agents"


_MAX_QUARANTINE_SUFFIX = 100


def _free_sibling(path: Path, stem: str, suffix: str) -> Path | None:
    """Return a free ``<stem>.<suffix>[-N]`` sibling of *path*, or None if all are taken."""
    base = path.with_name(f"{stem}{suffix}")
    if not base.exists():
        return base
    for n in range(2, _MAX_QUARANTINE_SUFFIX + 1):
        candidate = path.with_name(f"{stem}-{n}{suffix}")
        if not candidate.exists():
            return candidate
    return None


def _canonical_caseless(value: str) -> str:
    """Key for the Unicode canonical caseless match (``NFD(casefold(NFD(x)))``).

    Case folding alone is not enough on either side: the input must be
    normalized so decomposed and precomposed spellings fold alike, and the
    folded result must be normalized again because some foldings emit
    sequences that are canonically equivalent but not byte-identical
    (U+0390 folds to U+03B9 U+0308 U+0301, while U+0399 U+0308 U+0301
    normalizes to U+03AA U+0301 and folds to U+03CA U+0301).
    """
    return unicodedata.normalize("NFD", unicodedata.normalize("NFD", value).casefold())


def _is_same_filename_spelling(a: str, b: str) -> bool:
    """True when *a* and *b* differ only in case or Unicode normalization form.

    macOS filesystems resolve ``Café`` typed as NFC and stored as NFD to the
    same entry (HFS+ even rewrites every name to NFD), and case-insensitive
    ones fold ``code``/``Code``; such a directory listing is still the file
    that ``<name>.yaml`` addresses.
    """
    return _canonical_caseless(a) == _canonical_caseless(b)


def _is_canonical_profile_file(path: Path, canonical: Path) -> bool:
    """A spelling alias is canonical only if the filesystem resolves it to the same file."""
    if not _is_same_filename_spelling(path.name, canonical.name):
        return False
    try:
        return canonical.samefile(path)
    except OSError:
        return False


def _quarantine_path(path: Path) -> Path | None:
    """Return a free ``<file>.conflict[-N]`` sibling for *path* (outside the ``*.yaml``/``*.yml`` scan)."""
    return _free_sibling(path, f"{path.name}.conflict", "")


def _parking_path(path: Path) -> Path | None:
    """Return a free ``<stem>.moving[-N].yaml`` sibling used to break a rename cycle mid-migration.

    The parked file stays inside the ``*.yaml`` scan on purpose: should the
    process die between the two renames, the next load picks it up as an
    ordinary non-canonical file and finishes the move.
    """
    return _free_sibling(path, f"{path.stem}.moving", ".yaml")


def _profile_id_matches(profiles: Iterable[AgentProfile], profile_id: str) -> list[AgentProfile]:
    """Return every profile carrying the non-empty stable id."""
    if not profile_id:
        return []
    return [profile for profile in profiles if profile.id == profile_id]


def _warn_ambiguous_profile_id(profile_id: str, matches: Iterable[AgentProfile]) -> None:
    names = ", ".join(repr(name) for name in sorted({profile.name for profile in matches}))
    logger.warning(
        "Agent profile id %r is ambiguous across profiles %s; refusing to resolve by id",
        profile_id,
        names,
    )


def resolve_profile_selector(profiles: Iterable[AgentProfile], selector: str) -> AgentProfile | None:
    """Resolve a profile by id, name, or display name from *profiles*."""
    raw = selector.strip()
    if not raw:
        return None
    candidates = list(profiles)
    if is_managed_agent_selector(raw):
        from chrys.service.profiles.agents.schema import BoundAgentProfile

        # A stale plugin selector must never resolve to a native display name.
        candidates = [p for p in candidates if isinstance(p, BoundAgentProfile) and p.binding]
    id_matches = _profile_id_matches(candidates, raw)
    if len(id_matches) == 1:
        return id_matches[0]
    if len(id_matches) > 1:
        _warn_ambiguous_profile_id(raw, id_matches)
        return None

    exact_name_matches = [profile for profile in candidates if profile.name == raw]
    if len(exact_name_matches) == 1:
        return exact_name_matches[0]
    if len(exact_name_matches) > 1:
        logger.warning("Agent profile name %r is ambiguous; use a profile id instead", raw)
        return None

    exact_display_matches = [profile for profile in candidates if profile.display_name == raw]
    if len(exact_display_matches) == 1:
        return exact_display_matches[0]
    if len(exact_display_matches) > 1:
        logger.warning("Agent profile display name %r is ambiguous; use a profile id instead", raw)
        return None

    folded = raw.casefold()
    folded_name_matches = [profile for profile in candidates if profile.name.casefold() == folded]
    if len(folded_name_matches) == 1:
        return folded_name_matches[0]
    if len(folded_name_matches) > 1:
        logger.warning("Agent profile name %r is ambiguous ignoring case; use a profile id instead", raw)
        return None

    folded_display_matches = [
        profile for profile in candidates if profile.display_name and profile.display_name.casefold() == folded
    ]
    if len(folded_display_matches) == 1:
        return folded_display_matches[0]
    if len(folded_display_matches) > 1:
        logger.warning("Agent profile display name %r is ambiguous ignoring case; use a profile id instead", raw)
    return None


class AgentProfileRegistry:
    """Central registry for all available agent profiles.

    Manages built-in profiles, user-defined profiles, and profile switching.
    """

    def __init__(self) -> None:
        self._profiles: dict[str, AgentProfile] = {}
        self.managed: dict[str, AgentProfile] = {}
        self._builtin_profiles: dict[str, AgentProfile] = {}
        self._user_dir: Path | None = None
        self.sources: dict[Path, str] = {}
        self.source_fingerprints: dict[str, str | None] = {}
        self.revision = 0
        self.refresh_lock = asyncio.Lock()
        self.prompt_backups: list[str] = []

    @property
    def directory(self) -> Path:
        return self._user_dir or _default_user_dir()

    @property
    def user_directory(self) -> Path | None:
        """The directory this registry actually loaded from, never a host default.

        A registry built only with ``register()`` / ``load_builtins()`` has no user
        directory.  A diagnostic re-read must not scan the host default in that
        case: a broken file there would be blamed on a selector this registry
        never had anything to do with.
        """
        return self._user_dir

    def reload_base(self) -> AgentProfileRegistry:
        """The builtins and host-injected profiles that survive a complete directory scan."""
        view = AgentProfileRegistry()
        view.managed = self.managed.copy()
        view._user_dir = self._user_dir
        view.prompt_backups = self.prompt_backups.copy()
        view._builtin_profiles = self._builtin_profiles.copy()
        view._profiles = {
            **deepcopy(view._builtin_profiles),
            **{name: p for name, p in self._profiles.items() if name not in self.sources.values()},
        }
        return view

    def install_reload(self, view: AgentProfileRegistry) -> None:
        self._profiles = view._profiles
        self.sources = view.sources
        self.source_fingerprints = view.source_fingerprints
        self.prompt_backups = view.prompt_backups
        self._enforce_builtin_prompt_invariant()
        self.revision += 1

    def enforce_builtin_prompts(self, profile: AgentProfile) -> None:
        """Keep package-owned prompts even when the builtin value is empty."""
        template = self._builtin_profiles.get(profile.name)
        if template is not None:
            profile.instructions = template.instructions
            profile.compaction.last_words_template = template.compaction.last_words_template

    def _enforce_builtin_prompt_invariant(self) -> None:
        for profile in self._profiles.values():
            self.enforce_builtin_prompts(profile)

    def migrate_builtin_prompts(self, directory: Path | None = None) -> list[str]:
        from chrys.service.profiles.agents.prompt_migration import migrate_builtin_prompts

        directory = directory if directory is not None else self.directory
        backups = migrate_builtin_prompts(self, directory)
        self.prompt_backups.extend(name for name in backups if name not in self.prompt_backups)
        for name in backups:
            path = directory / f"{name}.yaml"
            self.register(load_profile_from_yaml(path), source=path)
        return backups

    def save(self, profile: AgentProfile, *, target_dir: Path | None = None, user_dir: Path | None = None) -> Path:
        """Persist user settings; full exports and experimental snapshots remain lossless."""
        from chrys.service.profiles.agents.serializer import profile_directory_lock, save_profile

        directory = user_dir if user_dir is not None else self.directory
        with profile_directory_lock(directory):
            if self.is_builtin(profile.name):
                source = directory / f"{profile.name}.yaml"
                if source.exists() or source.is_symlink():
                    try:
                        owner = load_profile_from_yaml(source).name
                    except AgentProfileLoadError as exc:
                        raise OSError(
                            f"Cannot read target agent profile {profile.name!r}; the original file was preserved."
                        ) from exc
                    if owner != profile.name:
                        raise ValueError(f"Agent profile file for {profile.name!r} belongs to another profile.")
                self.migrate_builtin_prompts(directory)
            effective = deepcopy(profile)
            self.enforce_builtin_prompts(effective)
            if not self.is_builtin(profile.name):
                return save_profile(effective, target_dir=target_dir if target_dir is not None else directory)
            return save_profile(
                effective,
                target_dir=target_dir if target_dir is not None else directory,
                builtin_override=self.is_builtin(profile.name),
            )

    def clone(
        self,
        profile: AgentProfile,
        *,
        reserved_profiles: Iterable[AgentProfile] = (),
        self_reference: tuple[str, str] | None = None,
    ) -> AgentProfile:
        """Create an independent editable identity for a runtime candidate or installed copy."""
        from chrys.service.profiles.agents.cloning import allocate_identity, copy_profile, name_key

        profiles = [*self._profiles.values(), *reserved_profiles, profile]
        occupied = {name_key(p.name) for p in profiles}
        occupied.update(name_key(p.display_name) for p in profiles)
        if self.directory.exists():
            occupied.update(name_key(path.stem) for path in self.directory.iterdir())
        identity = allocate_identity(profile, occupied, {p.id for p in profiles})
        return copy_profile(profile, identity, self_reference=self_reference)

    def register(self, profile: AgentProfile, *, source: Path | None = None, fingerprint: str | None = None) -> None:
        """Register an agent profile definition."""
        self.enforce_builtin_prompts(profile)
        conflicts = _profile_id_matches(
            (candidate for name, candidate in self._profiles.items() if name != profile.name),
            profile.id,
        )
        if conflicts:
            names = ", ".join(repr(name) for name in sorted({candidate.name for candidate in conflicts}))
            logger.warning(
                "Duplicate agent profile id %r for profile %r conflicts with registered profiles %s; "
                "id lookups will fail closed",
                profile.id,
                profile.name,
                names,
            )
        self._profiles[profile.name] = profile
        if fingerprint is None:
            self.source_fingerprints.pop(profile.name, None)
        else:
            self.source_fingerprints[profile.name] = fingerprint
        if source is not None:
            self.sources[source] = profile.name
        elif self._user_dir is not None:
            self.sources[self._user_dir / f"{profile.name}.yaml"] = profile.name
        self.revision += 1

    def snapshot(self) -> AgentProfileRegistrySnapshot:
        """Return a deep snapshot of registry state for transactional callers."""
        return AgentProfileRegistrySnapshot(
            profiles=deepcopy(self._profiles),
            builtin_profiles=deepcopy(self._builtin_profiles),
            user_dir=self._user_dir,
            sources=self.sources.copy(),
            source_fingerprints=self.source_fingerprints.copy(),
        )

    def restore(self, snapshot: AgentProfileRegistrySnapshot) -> None:
        """Restore a snapshot created by :meth:`snapshot`."""
        self._profiles = deepcopy(snapshot.profiles)
        self._builtin_profiles = deepcopy(snapshot.builtin_profiles)
        self._user_dir = snapshot.user_dir
        self.sources = snapshot.sources.copy()
        self.source_fingerprints = snapshot.source_fingerprints.copy()
        self._enforce_builtin_prompt_invariant()
        self.revision += 1

    def get(self, name: str) -> AgentProfile | None:
        """Get a registered agent profile by name."""
        return self.managed.get(name) or self._profiles.get(name)

    def get_native_profile(self, name: str, profile_id: str) -> AgentProfile | None:
        """Use the recorded native ID when available, otherwise the exact legacy name."""
        if not profile_id:
            return self._profiles.get(name)
        return self.get_by_id(profile_id, disambiguating_name=name, include_managed=False)

    def child_view(self, parent: AgentProfile) -> AgentProfileRegistry:
        """Bind only direct child definitions. A missing child stays missing for this build."""
        view = AgentProfileRegistry()
        for ref in parent.sub_agents.agents:
            name = ref.profile
            if name in self._profiles:
                view._profiles[name] = self._profiles[name]
            if name in self.managed:
                view.managed[name] = self.managed[name]
        return view

    def match_main(self, previous: AgentProfile) -> AgentProfile | None:
        """Find this main agent in the current registry, without choosing a replacement."""
        if is_managed_agent_name(previous.name):
            # Plugin identities are scoped to their route and source.
            match = self.managed.get(previous.name)
            if match is None or match.id != previous.id:
                return None
        else:
            match = self.get_native_profile(previous.name, previous.id)
        return match if match is not None and not match.sub_agent_only else None

    def get_by_id(
        self, profile_id: str, *, disambiguating_name: str = "", include_managed: bool = True
    ) -> AgentProfile | None:
        """Get a profile by stable id, using an exact name only to break an id tie.

        A missing id never falls back to the name: that would let a deleted
        profile silently adopt a different agent whose name was later reused.
        """
        candidates = self.list_profiles(include_sub_agent_only=True, include_managed=include_managed)
        matches = _profile_id_matches(candidates, profile_id)
        if len(matches) == 1:
            return matches[0]
        if len(matches) > 1 and disambiguating_name:
            named_matches = [profile for profile in matches if profile.name == disambiguating_name]
            if len(named_matches) == 1:
                logger.warning(
                    "Agent profile id %r is ambiguous; resolving by exact saved profile name %r",
                    profile_id,
                    disambiguating_name,
                )
                return named_matches[0]
        if len(matches) > 1:
            _warn_ambiguous_profile_id(profile_id, matches)
        return None

    def resolve_selector(self, selector: str) -> AgentProfile | None:
        """Resolve a profile by id, name, or display name.

        Selector precedence is id, exact name, exact display name, case-insensitive
        name, then case-insensitive display name. Ambiguous display/name matches
        return ``None`` so callers can ask the user to disambiguate with an id.
        """
        return resolve_profile_selector(self.list_profiles(include_sub_agent_only=True), selector)

    def list_names(self) -> list[str]:
        """List names of all registered agent profiles."""
        return [*self._profiles, *self.managed]

    def list_profiles(
        self, *, include_sub_agent_only: bool = False, include_managed: bool = True
    ) -> list[AgentProfile]:
        """List registered agent profiles.

        Args:
            include_managed: Set to False for native profile editors.
            include_sub_agent_only: If False (default), excludes profiles marked
                ``sub_agent_only=True``.  Pass True to include all profiles.
        """
        profiles = list(self._profiles.values())
        if include_managed:
            profiles.extend(self.managed.values())
        if not include_sub_agent_only:
            profiles = [p for p in profiles if not p.sub_agent_only]
        return profiles

    def register_template(self, profile: AgentProfile) -> None:
        """Install a packaged definition without claiming a user override file."""
        self.register(profile)
        self.sources = {path: name for path, name in self.sources.items() if name != profile.name}

    def load_builtins(self) -> int:
        """Load all built-in agent profile definitions from service/profiles/agents/builtins/*.yaml.

        Returns the number of profiles loaded.
        """
        loaded = 0
        # Case-folded key → original filename.  Names are case-insensitive
        # because the filesystem is (macOS/Windows), so "Code.yaml" and
        # "code.yaml" would clobber each other on disk.
        seen: dict[str, str] = {}
        for path in builtin_profile_paths():
            try:
                profile = load_profile_from_yaml(path)
                key = profile.name.casefold()
                if key in seen:
                    logger.warning(
                        "Duplicate agent profile name %r in builtins (%s shadows %s) — later file wins.",
                        profile.name,
                        path.name,
                        seen[key],
                    )
                seen[key] = path.name
                if not profile.id:
                    # Builtin YAMLs must carry a hardcoded ``id``.  Refuse to
                    # silently auto-assign one because that would defeat the
                    # whole point of stable identifiers across installations.
                    logger.error(
                        "Builtin agent profile %r at %s is missing required 'id' field.",
                        profile.name,
                        path.name,
                    )
                self._builtin_profiles[profile.name] = deepcopy(profile)
                self.register_template(profile)
                loaded += 1
            except AgentProfileLoadError as e:
                logger.warning("Failed to load builtin agent profile %s: %s", path.name, e)
        return loaded

    def main_after_edit(self, preferred: AgentProfile | None) -> AgentProfile | None:
        """Follow a saved identity across renames, selecting a fallback only if necessary."""
        return resolve_new_session_profile(self, preferred or "", DEFAULT_AGENT_PROFILE)

    async def reload_main_after_edit(self, preferred: AgentProfile | None) -> AgentProfile | None:
        """Resolve the committed choice against one complete, current directory view."""
        from chrys.service.profiles.agents.serializer import async_profile_directory_lock

        async with async_profile_directory_lock(self.directory):
            self.reload_user_profiles_locked()
            return self.main_after_edit(preferred)

    def reload_user_profiles_locked(self) -> None:
        """Replace the live registry only after a checked scan. The caller holds the directory lock."""
        view = self.reload_base()
        view._load_user_files(self.directory, previous=self)
        self.install_reload(view)

    def _bind_user_directory(self, target: Path) -> None:
        # A checked reload of the previous directory is stale even if this scan
        # finds no valid profiles to register.
        if self._user_dir != target:
            self._user_dir = target
            self.revision += 1

    def load_user_profiles(self, directory: Path | None = None) -> int:
        """Load user-defined agent profiles from a directory.

        Args:
            directory: Path to scan. Defaults to ``~/.chrys/agents/``.

        Returns the number of profiles loaded.  Warns once per name if
        two YAML files in the directory share the same ``name`` — names
        are registry keys, so later files silently shadow earlier ones.
        Files stored under a filename other than ``<name>.yaml`` are moved
        to that canonical path so later saves and deletes address them.
        """
        target = directory or _default_user_dir()
        self._bind_user_directory(target)
        try:
            return self._load_user_files(target)
        except OSError as exc:
            logger.warning("Could not update agent profiles; loading without writes: %s", exc)
            registered = 0
            scan = scan_profile_dir(target)
            for path, profile in scan.loaded:
                canonical = target / f"{profile.name}.yaml"
                # Noncanonical files must first be normalized by a writable load:
                # otherwise an editor would save/delete a different file.
                if _is_canonical_profile_file(path, canonical):
                    self.register(profile, source=path, fingerprint=scan.fingerprints[path])
                    registered += 1
            return registered

    def retain_invalid(self, path: Path, previous: AgentProfile | None, fingerprints: dict[str, str | None]) -> bool:
        """Keep a temporarily unreadable definition unless a valid file now supplies it."""
        if previous is None or previous.name in self.sources.values():
            return False
        self.register(previous, source=path)
        # An unknown baseline must not be inferred from a later repair.
        self.source_fingerprints[previous.name] = fingerprints.get(previous.name)
        return True

    def check_partial_reload(self, previous: dict[str, AgentProfile], invalid: Collection[Path]) -> None:
        """A binding touching an unreadable file must be provable from the last working registry."""
        failed = {_canonical_caseless(self.sources.get(path, path.stem)): path for path in invalid}
        if not failed:
            return
        # A readable user definition wins over an invalid second source.
        readable = {name for path, name in self.sources.items() if path not in invalid}

        def failure(name: str) -> Path | None:
            return None if name in readable else failed.get(_canonical_caseless(name))

        def bindings(profiles: dict[str, AgentProfile]):
            counts = Counter(p.id for p in profiles.values() if p.id and not is_managed_agent_name(p.name))
            for parent in profiles.values():
                if is_managed_agent_name(parent.name):
                    continue
                for ref in parent.sub_agents.agents:
                    child = profiles.get(ref.profile)
                    # Duplicate IDs cannot prove a binding. An absent target can stay absent.
                    if counts[parent.id] > 1 or (child and counts[child.id] > 1):
                        yield parent.name, ref.profile, None
                        continue
                    # An ID-less profile is comparable only if the exact object was retained.
                    parent_id = parent.id or id(parent)
                    child_id = (child.id or id(child)) if child else None
                    yield parent.name, ref.profile, (parent_id, ref.profile, ref.tool_name or ref.profile, child_id)

        known = {binding for _, _, binding in bindings(previous) if binding is not None}
        for parent, child, binding in bindings(self._profiles | self.managed):
            path = failure(parent) or failure(child)
            if path is not None and binding not in known:
                raise ConfigError(_UNVERIFIED_CHILD.bind(parent=parent, path=DisplayPath(path)))

    def _load_user_files(self, target: Path, *, previous: AgentProfileRegistry | None = None) -> int:
        from chrys.service.profiles.agents.serializer import profile_directory_lock

        scan = scan_profile_dir(target)
        if scan.directory_error:
            raise scan.directory_error
        needs_write = (target / ".builtin-prompt-migration.json").exists() or any(
            not _is_canonical_profile_file(path, target / f"{p.name}.yaml")
            or not p.id
            or (self.is_builtin(p.name) and bool(p.instructions.strip() or p.compaction.last_words_template.strip()))
            or (
                not scan.invalid
                and self.get("Plan") is None
                and not any(parsed.name == "Plan" for _, parsed in scan.loaded)
                and any(ref.profile == "Plan" for ref in p.sub_agents.agents)
            )
            for path, p in scan.loaded
        )
        loaded = scan.loaded
        if needs_write:
            with profile_directory_lock(target):
                # Only the write phase holds the lock; re-read under it before
                # normalizing so an earlier scan can never overwrite a newer save.
                scan = scan_profile_dir(target)
                if scan.directory_error:
                    raise scan.directory_error

                def move(source: Path, destination: Path) -> None:
                    # Versions follow files through renames, including swaps.
                    source.rename(destination)
                    scan.fingerprints[destination] = scan.fingerprints.pop(source)

                loaded = self.canonicalize_profile_files(scan.loaded, target, move=move)
                try:
                    migrated = self.migrate_builtin_prompts()
                except (OSError, ValueError) as exc:
                    logger.warning("Builtin prompt backup is pending; original files were preserved: %s", exc)
                else:
                    if migrated:
                        scan = scan_profile_dir(target)
                        if scan.directory_error:
                            raise scan.directory_error
                        loaded = self.canonicalize_profile_files(scan.loaded, target, move=move)
                for path, profile in loaded:
                    if not profile.id:
                        self._migrate_legacy_id_if_needed(profile, target)
                        if profile.id:
                            scan.fingerprints[path] = profile_fingerprint(path)
                self._drop_retired_plan_refs((profile for _, profile in loaded), scan, target)
        elif scan.invalid:
            # This path only explains why Plan cleanup is deferred; it cannot write.
            self._drop_retired_plan_refs((profile for _, profile in loaded), scan, target)
        # Case-folded names: the registry key is the raw name, but
        # filesystem casing varies, so treat "Code" == "code" for
        # warning purposes.
        seen: set[str] = set()
        registered = 0
        for source, p in loaded:
            key = p.name.casefold()
            if key in seen:
                logger.warning(
                    "Duplicate agent profile name %r found in %s — "
                    "rename one via the agent configuration screen to avoid shadowing.",
                    p.name,
                    target,
                )
            else:
                seen.add(key)
            self.register(p, source=source, fingerprint=scan.fingerprints.get(source))
            registered += 1
        if previous is not None:
            for path in scan.invalid:
                name = previous.sources.get(path)
                if name is not None:
                    self.retain_invalid(path, previous.get(name), previous.source_fingerprints)
            if scan.invalid:
                self.check_partial_reload(previous._profiles | previous.managed, scan.invalid)
        return registered

    def canonicalize_profile_files(
        self,
        loaded: list[tuple[Path, AgentProfile]],
        user_dir: Path,
        *,
        move: Callable[[Path, Path], object] | None = None,
    ) -> list[tuple[Path, AgentProfile]]:
        """Move every loaded profile file to ``<name>.yaml``; return the profiles that may be registered.

        Every write path (save, delete, rename, built-in reset) addresses a
        user profile by ``<name>.yaml``, while the loader accepts any
        ``*.yaml``/``*.yml`` file and takes the name from its contents.  A
        profile stored under another filename would therefore look editable
        but keep reappearing from the untouched file on the next load.  The
        registry only ever registers profiles whose file sits at the
        canonical path, so:

        - a file already at ``<name>.yaml`` (or a case-only alias of it on a
          case-insensitive filesystem) is registered as is;
        - a file elsewhere is moved to ``<name>.yaml`` first;
        - a file whose canonical path is taken by a *different* file that
          keeps that name is quarantined as ``<file>.conflict`` (outside the
          ``*.yaml``/``*.yml`` scan, contents untouched) and not registered —
          leaving it in place would let it resurface as soon as the canonical
          file is deleted;
        - a file that cannot be moved is not registered either, since every
          editor operation would silently miss it.

        Moves are planned over the whole directory before anything is
        quarantined: a canonical path occupied by another file that is itself
        about to move (``A.yaml`` defining ``B`` while ``B.yaml`` defines
        ``A``) is a pending target, not a conflict, so both files end up
        under their own names.  A file that should have moved away but could
        not (permissions, no free quarantine name) keeps blocking its path;
        files waiting on that path are left untouched and skipped rather than
        quarantined, so the next load can finish the migration once the
        blocker is fixed.
        """
        rename = move or Path.rename
        registrable: list[tuple[Path, AgentProfile]] = []
        # Canonical paths owned by files that stay put — the only true conflicts.
        claimed: set[Path] = set()
        # Paths still occupied by files that failed to move aside this load.
        blocked: set[Path] = set()
        pending: list[tuple[Path, AgentProfile]] = []
        for path, profile in loaded:
            canonical = user_dir / f"{profile.name}.yaml"
            if path.name == canonical.name:
                claimed.add(canonical)
                registrable.append((path, profile))
            else:
                pending.append((path, profile))

        while pending:
            pending_paths = {path for path, _profile in pending}
            waiting: list[tuple[Path, AgentProfile]] = []
            for path, profile in pending:
                canonical = user_dir / f"{profile.name}.yaml"
                try:
                    if canonical in claimed:
                        if not self._quarantine_conflicting_profile(profile, path, canonical, rename):
                            blocked.add(path)
                        continue
                    if canonical in blocked:
                        # The occupant wanted to leave but could not; it is not a
                        # rival for the name, so leave this file alone as well.
                        self._warn_blocked_profile(profile, path, canonical)
                        blocked.add(path)
                        continue
                    if canonical.exists() or canonical.is_symlink():
                        if canonical in pending_paths:
                            # Occupied by a file that is itself moving away; retry once it has.
                            waiting.append((path, profile))
                            continue
                        if _is_same_filename_spelling(path.name, canonical.name) and canonical.samefile(path):
                            # Case- or normalization-only difference on a filesystem that
                            # folds those: name-based lookups already resolve to this file.
                            # Any other alias (e.g. a hard link) would resurface after a delete.
                            claimed.add(canonical)
                            registrable.append((path, profile))
                            continue
                        if not self._quarantine_conflicting_profile(profile, path, canonical, rename):
                            blocked.add(path)
                        continue
                    rename(path, canonical)
                except OSError as exc:
                    self._warn_unmovable_profile(profile, path, canonical, exc)
                    blocked.add(path)
                    continue
                logger.info("Moved agent profile %r from %s to canonical path %s.", profile.name, path.name, canonical)
                claimed.add(canonical)
                registrable.append((canonical, profile))
            if len(waiting) == len(pending):
                # Every remaining file waits on another remaining file, so the
                # targets form a cycle.  Park one file that is itself a target
                # under a temporary name; the file waiting on it can then move
                # and the cycle unwinds over the following passes.
                targets = {user_dir / f"{profile.name}.yaml" for _path, profile in waiting}
                index = next(i for i, (path, _profile) in enumerate(waiting) if path in targets)
                path, profile = waiting[index]
                parked = _parking_path(path)
                try:
                    if parked is None:
                        raise OSError("no free temporary name")
                    rename(path, parked)
                except OSError as exc:
                    self._warn_unmovable_profile(profile, path, user_dir / f"{profile.name}.yaml", exc)
                    blocked.add(path)
                    waiting.pop(index)
                else:
                    waiting[index] = (parked, profile)
            pending = waiting
        return registrable

    @staticmethod
    def _warn_unmovable_profile(profile: AgentProfile, path: Path, canonical: Path, exc: OSError) -> None:
        logger.warning(
            "Ignoring agent profile %r in %s: it could not be moved to %s (%s). "
            "Rename the file yourself or fix the directory permissions to use it.",
            profile.name,
            path,
            canonical.name,
            exc,
        )

    @staticmethod
    def _warn_blocked_profile(profile: AgentProfile, path: Path, canonical: Path) -> None:
        logger.warning(
            "Ignoring agent profile %r in %s for now: %s is still occupied by a file that could not be "
            "moved aside. It will be moved into place on the next load once that file is fixed.",
            profile.name,
            path,
            canonical.name,
        )

    @staticmethod
    def _quarantine_conflicting_profile(
        profile: AgentProfile, path: Path, canonical: Path, rename: Callable[[Path, Path], object]
    ) -> bool:
        """Move a duplicate source out of the scan as ``<file>.conflict``; contents are untouched.

        Returns whether *path* was actually vacated; a file that stays behind
        keeps blocking that path for anything waiting to move there.
        """
        quarantine = _quarantine_path(path)
        if quarantine is not None:
            try:
                rename(path, quarantine)
            except OSError as exc:
                logger.warning(
                    "Ignoring agent profile %r in %s because %s already defines that name; the duplicate "
                    "could not be moved aside (%s) — rename or remove it to keep it from resurfacing.",
                    profile.name,
                    path,
                    canonical.name,
                    exc,
                )
                return False
            logger.warning(
                "Agent profile %r in %s duplicates %s; moved it to %s so the canonical file stays the only "
                "source. Rename it back under a different name if you still need it.",
                profile.name,
                path.name,
                canonical.name,
                quarantine.name,
            )
            return True
        logger.warning(
            "Ignoring agent profile %r in %s because %s already defines that name and no free quarantine "
            "name was available; rename or remove the extra file.",
            profile.name,
            path,
            canonical.name,
        )
        return False

    # =========================================================================
    # BEGIN legacy-id migration
    # ---------------------------------------------------------------------
    # User profile YAMLs written before the ``id`` field existed don't have
    # one.  We mint a UUID-hex (12 chars, matching ModelProfile) and rewrite
    # the file in place so the id sticks across runs.
    #
    # TODO(remove-after-migration): once user profiles in the wild all carry
    # an ``id:`` field, delete this method and its single caller in
    # ``load_user_profiles``.  The schema default of ``id: ""`` plus the
    # builtin sanity check in ``load_builtins`` is enough on its own.
    # =========================================================================
    def _migrate_legacy_id_if_needed(self, profile: AgentProfile, user_dir: Path) -> None:
        """Assign an id and rewrite the YAML if the loaded profile lacks one.

        If the profile's name matches a built-in (e.g. a user's customized
        ``Code.yaml`` that shadows the builtin), reuse the builtin's
        hardcoded id so the two stay linked for sync/distribution.
        Otherwise mint a fresh UUID-hex.  Callers guarantee the profile's
        file already sits at ``<name>.yaml`` (see
        :meth:`_canonicalize_profile_filename`), so the rewrite updates the
        file that was loaded rather than creating a second one.

        A failed rewrite restores the empty legacy id in memory.  Exposing an
        unpersisted generated id would let sessions record an identity that
        changes on the next process start.
        """
        if profile.id:
            return
        builtin_id = _BUILTIN_IDS.get(profile.name)
        migrated_id = legacy_profile_id(profile.name)
        profile.id = migrated_id
        source = "builtin" if builtin_id else "generated"
        try:
            self.save(profile, target_dir=user_dir)
        except (OSError, ValueError) as exc:
            profile.id = ""
            logger.warning(
                "Could not persist migrated id %s for legacy profile %r in %s: %s",
                migrated_id,
                profile.name,
                user_dir,
                exc,
            )
            return
        logger.info(
            "Migrated legacy agent profile %r: assigned %s id %s and rewrote %s.",
            profile.name,
            source,
            profile.id,
            user_dir / f"{profile.name}.yaml",
        )

    # =========================================================================
    # END legacy-id migration
    # =========================================================================

    # =========================================================================
    # BEGIN retired Plan subagent migration
    # ---------------------------------------------------------------------
    # The builtin ``Plan`` subagent was removed.  User profiles saved while it
    # shipped — every ``Code.yaml`` customized from the agent configuration
    # screen among them — still list it under ``sub_agents``, where every
    # build would now skip it as unknown.  Those references are dropped and
    # the file is rewritten once.
    #
    # TODO(remove-after-migration): once user profiles in the wild no longer
    # reference ``Plan``, delete this method, its single caller in
    # ``load_user_profiles`` and ``_RETIRED_PLAN_PROFILE``.
    # =========================================================================
    def _drop_retired_plan_refs(
        self, profiles: Iterable[AgentProfile], scan: ProfileDirScan[AgentProfile], user_dir: Path
    ) -> None:
        """Remove user profiles' subagent references to the retired builtin ``Plan`` and rewrite their YAML.

        A ``Plan`` profile of the user's own keeps every reference valid, so
        nothing is touched while one exists: registered, or parsed but kept
        out of the registry by a file move that failed.  A profile file that
        failed to parse might be that ``Plan``, so the migration waits until
        the directory loads cleanly.  A failed rewrite still drops the
        references in memory and is retried on the next load.
        """
        referencing = [
            profile
            for profile in profiles
            if any(ref.profile == _RETIRED_PLAN_PROFILE for ref in profile.sub_agents.agents)
        ]
        if not referencing:
            return
        if self.get(_RETIRED_PLAN_PROFILE) is not None or any(
            parsed.name == _RETIRED_PLAN_PROFILE for _path, parsed in scan.loaded
        ):
            return
        if scan.invalid:
            logger.warning(
                "Keeping references to the removed Plan subagent in %s for now: %s could not be loaded and "
                "may define a Plan profile of your own. Fix or remove it to finish the migration.",
                ", ".join(repr(profile.name) for profile in referencing),
                ", ".join(path.name for path in scan.invalid),
            )
            return
        for profile in referencing:
            profile.sub_agents.agents = [
                ref for ref in profile.sub_agents.agents if ref.profile != _RETIRED_PLAN_PROFILE
            ]
            try:
                path = self.save(profile, target_dir=user_dir)
                scan.fingerprints[path] = profile_fingerprint(path)
            except (OSError, ValueError) as exc:
                logger.warning(
                    "Dropped agent profile %r's references to the removed Plan subagent for this run but could "
                    "not rewrite its file in %s: %s",
                    profile.name,
                    user_dir,
                    exc,
                )
                continue
            logger.info(
                "Dropped agent profile %r's references to the removed Plan subagent and rewrote %s.",
                profile.name,
                path,
            )

    # =========================================================================
    # END retired Plan subagent migration
    # =========================================================================

    def remove(self, name: str, *, cascade: bool = True) -> bool:
        """Remove a profile from the registry.

        Args:
            name: Registry name to remove.
            cascade: When True, remove subagent references to ``name`` from
                other profiles. Transactional rename paths pass False after
                retargeting references themselves.
        """
        existed = self._profiles.pop(name, None) is not None
        if existed:
            self.revision += 1
            self.sources = {path: key for path, key in self.sources.items() if key != name}
            self.source_fingerprints.pop(name, None)
        if existed and cascade:
            self._remove_sub_agent_refs(name)
        return existed

    def is_builtin(self, name: str) -> bool:
        """Check whether a profile was loaded from the builtins directory."""
        return name in self._builtin_profiles

    def protects_builtin_name(self, name: str) -> bool:
        """User-only scans can see overrides without templates. In-memory hosts own their names."""
        return self.is_builtin(name) or (self._user_dir is not None and name in BUILTIN_PROFILE_NAMES)

    def resolve_builtin_filename(self, name: str) -> str | None:
        """Resolve a name that could address a builtin's shadow on a caseless filesystem.

        This is a deletion guard, not profile identity: registered names and
        reset templates retain exact spelling, including distinct user names.
        """
        return next(
            (builtin_name for builtin_name in self._builtin_profiles if _is_same_filename_spelling(name, builtin_name)),
            None,
        )

    def get_builtin_template(self, name: str) -> AgentProfile | None:
        """Return an isolated copy of the pristine built-in profile named *name*."""
        profile = self._builtin_profiles.get(name)
        return deepcopy(profile) if profile is not None else None

    def build_builtin_reset(
        self,
        name: str,
        *,
        preserve_from: AgentProfile | None = None,
    ) -> AgentProfile:
        """Build a pristine built-in profile while retaining user-owned integrations."""
        template = self.get_builtin_template(name)
        if template is None:
            message = f"Agent profile is not built-in: {name}"
            raise ValueError(message)
        current = preserve_from or self._profiles.get(name)
        if current is None:
            message = f"Agent profile not found: {name}"
            raise ValueError(message)
        template.skills = deepcopy(current.skills)
        template.tools.mcp = deepcopy(current.tools.mcp)
        template.memory = deepcopy(current.memory)
        template.extensions = list(current.extensions)
        return template

    def profiles_referencing(self, name: str, *, include_managed: bool = False) -> list[AgentProfile]:
        """Show managed parents in deletion previews but never rewrite them."""
        return [
            profile
            for profile in self.list_profiles(include_sub_agent_only=True, include_managed=include_managed)
            if profile.name != name and any(ref.profile == name for ref in profile.sub_agents.agents)
        ]

    def _remove_sub_agent_refs(self, name: str) -> None:
        """Update the in-memory view only. The edit transaction owns all file changes."""
        for profile in self.profiles_referencing(name):
            # An engine may still be running this exact definition with its original tools.
            updated = deepcopy(profile)
            updated.sub_agents.agents = [a for a in updated.sub_agents.agents if a.profile != name]
            self._profiles[updated.name] = updated

    def load_all(self, user_dir: Path | None = None) -> int:
        """Load builtins + user profiles. Returns total loaded."""
        target = user_dir or _default_user_dir()
        self._bind_user_directory(target)
        with contextlib.suppress(OSError):
            (target / ".hidden.yaml").unlink(missing_ok=True)
        count = self.load_builtins()
        count += self.load_user_profiles(target)
        return count

    def load_all_readonly(self) -> None:
        """Load profiles for prechecks without migrating user YAML files."""
        from chrys.service.profiles.reload import ProfileReload

        self.load_builtins()
        profiles = ProfileReload(self, None)
        profiles.scan(read_only=True)
        # The scan reads the real user directory even though the base view has no
        # explicit one; keeping it lets a later miss name the file that failed to parse.
        if profiles.agents is not None:
            self._user_dir = profiles.agents.directory
        profiles.install()


def is_managed_agent_name(name: str) -> bool:
    """Resolved plugin names are qualified routes. Native names can look like plugin IDs."""
    return ":agent/" in name.casefold()


def is_managed_agent_selector(selector: str) -> bool:
    """Plugin roots can be named by qualified route or by their source-specific profile ID."""
    folded = selector.strip().casefold()
    return ":agent/" in folded or re.fullmatch(r"agent_[0-9a-f]{24}", folded) is not None


def resolve_new_session_profile(
    registry: AgentProfileRegistry, launch: AgentProfile | str, default_agent: str
) -> AgentProfile | None:
    """Resolve a known launch choice against the current public profiles."""
    if isinstance(launch, str):
        return resolve_launch_profile(registry, launch)
    kept = registry.match_main(launch)
    if kept is not None:
        return kept
    fallback = resolve_launch_profile(registry, default_agent)
    if is_managed_agent_name(launch.name) and fallback is not None and fallback.name == launch.name:
        return None
    return fallback


def resolve_launch_profile(registry: AgentProfileRegistry, preferred_name: str) -> AgentProfile | None:
    """Resolve a main agent for a fresh start, falling back through Code to the first visible profile.

    The TUI's launch profile, and the agent a new session starts on once the
    one it named no longer resolves.
    """
    requested = preferred_name.strip() or DEFAULT_AGENT_PROFILE
    # Match the TUI picker: hidden and subagent-only profiles are not valid main launch profiles.
    profiles = registry.list_profiles()
    by_name = {profile.name: profile for profile in profiles}

    profile = resolve_profile_selector(profiles, requested)
    if profile is not None:
        return profile

    if is_managed_agent_selector(requested):
        return None
    if requested != DEFAULT_AGENT_PROFILE:
        fallback = by_name.get(DEFAULT_AGENT_PROFILE)
        if fallback is not None:
            logger.warning(
                "Default agent profile %r is not usable as a launch profile, falling back to %r.",
                requested,
                DEFAULT_AGENT_PROFILE,
            )
            return fallback

    # A managed root is available only by explicit selection.
    profiles = [p for p in profiles if ":agent/" not in p.name]
    if profiles:
        logger.warning(
            "Default agent profile %r is not usable as a launch profile, falling back to %r.",
            requested,
            profiles[0].name,
        )
        return profiles[0]
    return None

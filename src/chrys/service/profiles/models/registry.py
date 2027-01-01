# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ModelProfileRegistry — register, load, and manage model profiles."""

from __future__ import annotations

import asyncio
import logging
from pathlib import Path
from typing import TYPE_CHECKING

from chrys.service.profiles.models.loader import scan_profile_dir
from chrys.service.profiles.models.serializer import user_profiles_dir as _default_user_dir

if TYPE_CHECKING:
    from collections.abc import Iterable

    from chrys.service.profiles.file_scan import ProfileDirScan
    from chrys.service.profiles.models.schema import ModelProfile

logger = logging.getLogger(__name__)


class ModelProfileRegistry:
    """Central registry for all available model profiles.

    Manages user-defined model profiles stored in ``~/.chrys/models/``.
    Unlike ``AgentProfileRegistry``, there are no built-in profiles —
    users create and manage all profiles themselves.
    """

    def __init__(self) -> None:
        self._profiles: dict[str, ModelProfile] = {}
        self.managed: dict[str, ModelProfile] = {}
        self._user_dir: Path | None = None
        self._preferred_directory: Path | None = None
        self.sources: dict[Path, ModelProfile] = {}
        # register() may reserve a prospective path for a fileless injected model.
        self._file_backed_ids: set[str] = set()
        self.revision = 0
        self.refresh_lock = asyncio.Lock()

    @property
    def directory(self) -> Path:
        return self._user_dir or _default_user_dir()

    @property
    def user_directory(self) -> Path | None:
        """The directory this registry actually loaded from, never a host default."""
        return self._user_dir

    @property
    def preferred_directory(self) -> Path | None:
        """Directory whose tracked files take precedence, without granting a directory scan."""
        return self._preferred_directory

    @property
    def uninitialized(self) -> bool:
        """An empty registry with no directory has yet to load user files."""
        return self._user_dir is None and not self._profiles and not self.managed

    def reload_base(self) -> ModelProfileRegistry:
        view = ModelProfileRegistry()
        view.managed = self.managed.copy()
        view._user_dir = self._user_dir
        view._preferred_directory = self._preferred_directory
        # A file can now belong to another ID. Its former owner must also be rebuilt from disk.
        disk_ids = self._file_backed_ids | {p.id for p in self.sources.values()}
        view._profiles = {key: p for key, p in self._profiles.items() if key not in disk_ids}
        return view

    def install_reload(self, view: ModelProfileRegistry) -> None:
        self._profiles = view._profiles
        self._preferred_directory = view._preferred_directory
        self.sources = view.sources
        self._file_backed_ids = view._file_backed_ids
        self.revision += 1

    def is_file_backed(self, profile_id: str) -> bool:
        """Only an explicit source establishes that a backing file must exist."""
        return profile_id in self._file_backed_ids

    def register(self, profile: ModelProfile, *, source: Path | None = None) -> None:
        """Register a model profile."""
        self._profiles[profile.id] = profile
        if source is not None:
            self.sources[source] = profile
            self._file_backed_ids.add(profile.id)
        elif self._user_dir is not None:
            self.sources[self._user_dir / f"{profile.id}.yaml"] = profile
        self.revision += 1

    def register_sources(self, sources: Iterable[tuple[Path, ModelProfile]], *, directory: Path | None = None) -> None:
        """Prefer the last directory scanned, then <id>.yaml within each directory."""
        # A full reload can scan the default directory without binding it.
        # Tracked-only refreshes retain that ordering on the candidate view.
        if directory is not None:
            self._preferred_directory = directory
        preferred = self._preferred_directory
        if preferred is not None:
            sources = sorted(sources, key=lambda item: item[0].parent == preferred)
        canonical = {}
        for path, profile in sources:
            self.register(profile, source=path)
            key = (path.parent, profile.id)
            if path.name == f"{profile.id}.yaml":
                canonical[key] = profile
            elif key in canonical:
                # Keep the legacy file's actual value in sources for later reloads.
                self._profiles[profile.id] = canonical[key]

    def get(self, profile_id: str) -> ModelProfile | None:
        """Get a registered model profile by ID."""
        return self._profiles.get(profile_id) or self.managed.get(profile_id)

    def list_profiles(self, *, include_managed: bool = True) -> list[ModelProfile]:
        """List selectable profiles, or just native records for editors."""
        profiles = list(self._profiles.values())
        if include_managed:
            profiles.extend(self.managed.values())
        return profiles

    def list_ids(self) -> list[str]:
        """List IDs of all registered model profiles."""
        return [*self._profiles, *self.managed]

    def read_profiles(self, directory: Path | None = None) -> tuple[Path, ProfileDirScan[ModelProfile]]:
        """Read profile files without mutating this registry.

        Keeping acquisition separate lets async frontends move disk I/O to a
        worker thread and install the result back on their owning event loop.
        """
        target = directory or _default_user_dir()
        return target, scan_profile_dir(target)

    def install_profiles(self, directory: Path, profiles: ProfileDirScan[ModelProfile]) -> int:
        """Install profiles already read from *directory* into this registry."""
        if self._user_dir != directory:
            self._user_dir = directory
            self.revision += 1  # Even an empty binding invalidates a pending reload.
        # Case-folded key → first-seen id.  Name comparison is case-
        # insensitive to match the uniqueness rule enforced by the UI
        # (avoids the user creating two profiles that only differ in
        # case and then being unable to tell them apart in listings).
        seen_names: dict[str, str] = {}
        # Deleting a profile removes every file with its ID. Warn about shadowed copies.
        seen_ids: dict[str, Path] = {}
        for path, profile in profiles.loaded:
            if profile.id in seen_ids:
                logger.warning(
                    "Duplicate model profile id %r found (files: %s, %s) — "
                    "the canonical <id>.yaml takes precedence, otherwise the later file wins.",
                    profile.id,
                    seen_ids[profile.id],
                    path,
                )
            else:
                seen_ids[profile.id] = path
            key = profile.name.casefold()
            if key in seen_names:
                logger.warning(
                    "Duplicate model profile name %r found (ids: %s, %s) — "
                    "rename one via the model configuration screen to avoid ambiguity.",
                    profile.name,
                    seen_names[key],
                    profile.id,
                )
            else:
                seen_names[key] = profile.id
        self.register_sources(profiles.loaded, directory=directory)
        return len(profiles.loaded)

    def load_profiles(self, directory: Path | None = None) -> int:
        """Load model profiles from a directory.

        Args:
            directory: Path to scan. Defaults to ``~/.chrys/models/``.

        Returns the number of profiles loaded.  Emits a warning if two
        loaded profiles share a display name — ids disambiguate them in
        the registry, but name collisions make the UI ambiguous.
        """
        target, profiles = self.read_profiles(directory)
        return self.install_profiles(target, profiles)

    def remove(self, profile_id: str) -> bool:
        """Remove a profile from the registry."""
        if self._profiles.pop(profile_id, None) is None:
            return False
        self._file_backed_ids.discard(profile_id)
        self.sources = {path: p for path, p in self.sources.items() if p.id != profile_id}
        self.revision += 1
        return True

    def source_paths(self, profile_id: str) -> list[Path]:
        """Return every on-disk source file recorded for *profile_id*.

        A single id may be recorded from several files — for example after an
        edit-save that writes the canonical ``<id>.yaml`` alongside the original
        ``.yml`` the profile was loaded from.  Callers that delete a profile must
        remove all of them, or a reload will resurrect the entry from the file
        that was left behind.  After loading a directory this can also include a
        prospective path for an injected model. See is_file_backed().
        """
        return [path for path, profile in self.sources.items() if profile.id == profile_id]

    def source_path(self, profile_id: str) -> Path | None:
        """Return the first on-disk source file recorded for *profile_id*, if any.

        The recorded path is the real file the profile was loaded from (which
        may be a ``.yml`` file or a filename that does not match the id).  Use
        :meth:`source_paths` when every recorded file matters (e.g. deletion).
        """
        paths = self.source_paths(profile_id)
        return paths[0] if paths else None

    def load_all(self, user_dir: Path | None = None) -> int:
        """Load all user profiles. Returns total loaded."""
        return self.load_profiles(user_dir)

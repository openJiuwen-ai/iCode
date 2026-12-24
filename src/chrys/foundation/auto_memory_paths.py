# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Reserved auto-memory directory layout and path ownership."""

from __future__ import annotations

import functools
import os
import unicodedata
from dataclasses import dataclass
from pathlib import Path

from chrys.foundation.platform import get_platform
from chrys.foundation.platform.files import directory_ignores_case, directory_normalizes_unicode

AUTO_MEMORY_DIR_NAME = "memory"
GLOBAL_SCOPE_ID = "global"
PROJECTS_DIR_NAME = "projects"
MEMORY_INDEX_NAME = "MEMORY.md"
_ROOT_PROFILE_CACHE_SIZE = 32


@dataclass(frozen=True, slots=True)
class _RootProfile:
    """Normalized lexical data for one reserved root, cached per config directory."""

    norm: str
    prefix: str
    parts: tuple[str, ...]
    split_parts: tuple[str, ...]
    split_spelling_keys: tuple[str, ...]
    fold: str


def auto_memory_root(config_dir: Path | None = None) -> Path:
    """The reserved auto-memory directory under the real user config directory."""
    base = config_dir if config_dir is not None else get_platform().config_dir
    return Path(base) / AUTO_MEMORY_DIR_NAME


def auto_memory_global_dir(config_dir: Path | None = None) -> Path:
    """Directory holding the cross-project ``MEMORY.md`` and its topic files."""
    return auto_memory_root(config_dir) / GLOBAL_SCOPE_ID


def auto_memory_project_dir(scope_id: str, config_dir: Path | None = None) -> Path:
    """Directory holding one project scope's ``MEMORY.md`` and topic files."""
    return auto_memory_root(config_dir) / PROJECTS_DIR_NAME / scope_id


def auto_memory_index_path(directory: Path) -> Path:
    """The fixed index file inside a memory layer directory."""
    return Path(directory) / MEMORY_INDEX_NAME


def _nearest_existing_directory(path: str) -> str | None:
    probe = path
    while probe:
        if os.path.isdir(probe):
            return probe
        parent = os.path.dirname(probe)
        if parent == probe:
            break
        probe = parent
    return None


def _spelling_key(part: str) -> str:
    """Per-component NFC+casefold key used only to filter potential aliases."""
    return unicodedata.normalize("NFC", part).casefold()


@functools.lru_cache(maxsize=_ROOT_PROFILE_CACHE_SIZE)
def _root_profile(config_dir: str) -> _RootProfile:
    """Cache a config directory's reserved-root parts, spelling keys and prefixes."""
    root_norm = os.path.normpath(os.fspath(auto_memory_root(Path(config_dir))))
    parts = Path(root_norm).parts
    split_parts = tuple(root_norm.split(os.sep))
    return _RootProfile(
        norm=root_norm,
        prefix=root_norm + os.sep,
        parts=parts,
        split_parts=split_parts,
        split_spelling_keys=tuple(_spelling_key(part) for part in split_parts),
        fold=root_norm.casefold(),
    )


def _posix_spelling_matches(candidate_norm: str, profile: _RootProfile) -> bool:
    """Reject ordinary paths after checking only the root-depth spelling prefix."""
    limit = len(profile.split_parts)
    parts = candidate_norm.split(os.sep, limit)
    if len(parts) < limit:
        return False
    for index in range(limit):
        candidate_part = parts[index]
        root_part = profile.split_parts[index]
        if candidate_part == root_part:
            continue
        if candidate_part.isascii() and root_part.isascii():
            if len(candidate_part) != len(root_part) or candidate_part.lower() != root_part.lower():
                return False
            continue
        if unicodedata.normalize("NFC", candidate_part).casefold() != profile.split_spelling_keys[index]:
            return False
    return True


def _missing_spelling_matches(candidate_prefix: str, root: str, probe: str) -> bool:
    """Decide a missing-root spelling alias by the volume rules of its parent."""
    needs_unicode = False
    needs_case = False
    for candidate_part, root_part in zip(Path(candidate_prefix).parts, Path(root).parts, strict=True):
        if candidate_part == root_part:
            continue
        candidate_nfc = unicodedata.normalize("NFC", candidate_part)
        root_nfc = unicodedata.normalize("NFC", root_part)
        if candidate_nfc != root_nfc:
            needs_case = True
        if candidate_part != candidate_nfc or root_part != root_nfc:
            needs_unicode = True
    if needs_unicode and not directory_normalizes_unicode(probe):
        return False
    if needs_case and not directory_ignores_case(probe):
        return False
    return needs_unicode or needs_case


def _same_memory_root_identity(candidate_prefix: str, root: str) -> bool:
    """Verify a potential spelling alias names the resolved root on this volume.

    Only called after the lexical/component spelling filter matched, so
    ordinary paths never touch the filesystem.  Existing entries are compared
    by directory identity (never treating equivalent characters alone as the
    same directory); a missing root verifies both existing parent directories
    by identity before deciding its leaf by volume spelling rules.
    """
    try:
        root_exists = os.path.exists(root)
        candidate_exists = os.path.exists(candidate_prefix)
        if root_exists and candidate_exists:
            return os.path.samefile(candidate_prefix, root)
        # A missing root (fresh config) has no inode to compare. When both
        # parent directories exist, verify they are the same directory first;
        # only then may the leaf spelling rules differ.
        root_parent = os.path.dirname(root)
        candidate_parent = os.path.dirname(candidate_prefix)
        if os.path.isdir(root_parent) and os.path.isdir(candidate_parent):
            if not os.path.samefile(candidate_parent, root_parent):
                return False
            candidate_leaf = Path(candidate_prefix).name
            root_leaf = Path(root).name
            if candidate_leaf == root_leaf:
                return True
            return _missing_spelling_matches(candidate_leaf, root_leaf, root_parent)
        # Neither parent pair can be compared by identity; decide by the
        # directory that owns the entry, respecting the volume's case and
        # Unicode-normalization lookup rules.
        probe = _nearest_existing_directory(root_parent)
        if probe is None:
            return False
        return _missing_spelling_matches(candidate_prefix, root, probe)
    except OSError, ValueError:
        return False


def _reserved_profiles(config_dir: Path | None) -> tuple[_RootProfile, ...]:
    """Cached reserved-root profiles for one config directory or the platform's."""
    if config_dir is not None:
        return (_root_profile(os.fspath(config_dir)),)
    platform_info = get_platform()
    physical = _root_profile(os.fspath(platform_info.config_dir))
    logical_dir = platform_info.logical_config_dir
    if logical_dir is None:
        return (physical,)
    logical = _root_profile(os.fspath(logical_dir))
    return (physical,) if logical.norm == physical.norm else (physical, logical)


def _is_reserved_under(
    candidate_norm: str,
    profile: _RootProfile,
    identity_cache: dict[tuple[str, str], bool] | None = None,
) -> bool:
    if not os.path.isabs(profile.norm):
        return False
    if candidate_norm == profile.norm or candidate_norm.startswith(profile.prefix):
        return True
    if get_platform().is_windows:
        candidate_fold = candidate_norm.casefold()
        if not (candidate_fold == profile.fold or candidate_fold.startswith(profile.fold + os.sep)):
            return False
    elif not _posix_spelling_matches(candidate_norm, profile):
        return False
    candidate_parts = Path(candidate_norm).parts
    if len(candidate_parts) < len(profile.parts):
        return False
    candidate_prefix = str(Path(*candidate_parts[: len(profile.parts)]))
    key = (profile.norm, candidate_prefix)
    if identity_cache is not None:
        cached = identity_cache.get(key)
        if cached is not None:
            return cached
    result = _same_memory_root_identity(candidate_prefix, profile.norm)
    if identity_cache is not None:
        identity_cache[key] = result
    return result


class ReservedPathScan:
    """Reuse variant-directory identity probes within one caller-owned scan.

    The cache is deliberately per instance: a later scan must observe when an
    alias directory was replaced or re-targeted instead of trusting a
    process-lifetime identity decision.
    """

    __slots__ = ("_identity",)

    def __init__(self) -> None:
        self._identity: dict[tuple[str, str], bool] = {}


def is_reserved_auto_memory_path(
    path: str | os.PathLike[str],
    *,
    config_dir: Path | None = None,
    scan: ReservedPathScan | None = None,
) -> bool:
    """Whether *path* names the reserved auto-memory root or a descendant.

    The exact spelling check is lexical and probes no filesystem.  Non-Windows
    potential aliases are filtered per component with NFC+casefold and then
    verified against the directory's volume identity, so case or Unicode
    aliases on normalizing/case-insensitive volumes are reserved without
    treating a distinct-inode sibling as memory.  Windows keeps its per-entry
    case-sensitivity check because ``normcase`` cannot decide whether a
    sibling ``Memory`` is the same directory.

    Root parts, spelling keys and prefixes are cached by config directory
    (bounded LRU).  When *config_dir* is omitted, both the platform's physical
    ``config_dir`` and its ``logical_config_dir`` are reserved; an explicit
    *config_dir* reserves only that directory's root.  Passing a
    :class:`ReservedPathScan` reuses exists/samefile probes for one variant
    prefix only within that scan; standalone calls re-probe every time.
    """
    candidate_norm = os.path.normpath(os.fspath(path))
    if not os.path.isabs(candidate_norm):
        return False
    identity_cache = scan._identity if scan is not None else None
    return any(
        _is_reserved_under(candidate_norm, profile, identity_cache) for profile in _reserved_profiles(config_dir)
    )

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Canonical immutable plugin tree validation, hashing, and deterministic ZIP packing."""

from __future__ import annotations

import hashlib
import ntpath
import unicodedata
import zipfile
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Final

from chrys.foundation.platform.files import atomic_write_owner_only_bytes
from chrys.service.plugins.errors import SourceError

MANIFEST_FILENAME: Final = "icode.plugin.yaml"

MAX_TREE_FILES: Final = 2000
MAX_TREE_DEPTH: Final = 16
MAX_SEGMENT_BYTES: Final = 255
MAX_SINGLE_FILE_BYTES: Final = 16 * 1024 * 1024
MAX_TOTAL_TREE_BYTES: Final = 64 * 1024 * 1024
# ZIP headers and deflate overhead count toward transport, not expanded file bytes.
MAX_ARCHIVE_BYTES: Final = 80 * 1024 * 1024

EXCLUDED_DIR_NAMES: Final[frozenset[str]] = frozenset({".git", "__pycache__"})

_DETERMINISTIC_ZIP_DATE: Final = (2026, 1, 1, 0, 0, 0)
_TREE_HASH_PREFIX: Final = b"chrys-plugin-tree-v1\n"


@dataclass(frozen=True, slots=True)
class CanonicalFileEntry:
    """One validated regular file in a canonical plugin tree."""

    relpath: str
    content: bytes
    executable: bool = False


@dataclass(frozen=True, slots=True)
class CanonicalTree:
    """Validated, sorted, immutable content tree with deterministic SHA-256."""

    entries: tuple[CanonicalFileEntry, ...]
    tree_sha256: str
    total_bytes: int


def validate_relative_member_path(raw: str, *, zip_directory: bool = False) -> tuple[str, ...]:
    """Validate one POSIX relative path inside a plugin tree and return its segments.

    Rejects:
    - non-UTF-8 / lone surrogates / control characters
    - absolute paths, drive prefixes, backslashes, empty segments, ``.`` or ``..``
    - Windows reserved device names, ADS (``:``), forbidden characters, trailing dots or spaces
    """
    if not isinstance(raw, str) or not raw:
        raise SourceError("Plugin member path must be a non-empty string.", code="invalid_member_path")
    try:
        raw.encode("utf-8", errors="strict")
    except UnicodeEncodeError as exc:
        raise SourceError(f"Plugin member path {raw!r} is not valid strict UTF-8.", code="invalid_member_path") from exc
    if "\\" in raw:
        raise SourceError(
            f"Plugin member path {raw!r} must use '/' separators, not backslashes.", code="invalid_member_path"
        )
    if raw.startswith("/") or raw.endswith("/"):
        raise SourceError(
            f"Plugin member path {raw!r} must be a relative file path without leading/trailing '/'.",
            code="invalid_member_path",
        )
    if any(ord(ch) < 32 or 127 <= ord(ch) <= 159 for ch in raw):
        raise SourceError(f"Plugin member path {raw!r} contains control characters.", code="invalid_member_path")
    segments = tuple(raw.split("/"))
    # ZIP directory markers are never materialized. Still reject unsafe syntax
    # and drive prefixes, which ntpath strips before checking reserved names.
    if ":" in raw or (not zip_directory and ntpath.isreserved(raw)):
        raise SourceError(f"Plugin member path {raw!r} is reserved on Windows.", code="invalid_windows_path")
    for segment in segments:
        if not segment or segment in {".", ".."}:
            raise SourceError(
                f"Plugin member path {raw!r} contains an illegal segment {segment!r}.",
                code="path_traversal",
            )
        if segment.casefold() in EXCLUDED_DIR_NAMES:
            raise SourceError(
                f"Plugin member path {raw!r} references excluded directory {segment!r}.",
                code="excluded_member_path",
            )
    return segments


def is_excluded_path(relpath: str) -> bool:
    """Return whether *relpath* lives inside an excluded metadata/cache directory."""
    return not EXCLUDED_DIR_NAMES.isdisjoint(relpath.casefold().split("/"))


def normalize_manifest_relpath(raw: str, *, field_name: str = "path") -> str:
    """Validate a manifest-declared relative path (file or directory) inside the package root."""
    if not isinstance(raw, str) or not raw.strip():
        raise SourceError(f"Field '{field_name}' must be a non-empty relative path.", code="invalid_member_path")
    cleaned = raw.rstrip("/")
    if not cleaned:
        raise SourceError(f"Field '{field_name}' must point below the package root.", code="invalid_member_path")
    validate_relative_member_path(cleaned)
    return cleaned


def compute_tree_sha256(entries: Iterable[CanonicalFileEntry]) -> str:
    """Compute canonical length-delimited SHA-256 over sorted ``(relpath, exec_bit, content)``."""
    digest = hashlib.sha256()
    digest.update(_TREE_HASH_PREFIX)
    for entry in sorted(entries, key=lambda item: item.relpath.encode("utf-8")):
        path_bytes = entry.relpath.encode("utf-8")
        mode_byte = b"1" if entry.executable else b"0"
        digest.update(f"{len(path_bytes)}:".encode("ascii"))
        digest.update(path_bytes)
        digest.update(b":")
        digest.update(mode_byte)
        digest.update(f":{len(entry.content)}:".encode("ascii"))
        digest.update(entry.content)
        digest.update(b"\n")
    return digest.hexdigest()


def _validate_executable_set(executable_files: Iterable[str], entry_paths: Mapping[str, bytes]) -> frozenset[str]:
    seen: set[str] = set()
    for path in executable_files:
        validate_relative_member_path(path)
        if path in seen:
            raise SourceError(f"Duplicate entry in executable_files: {path!r}.", code="duplicate_executable_file")
        if path not in entry_paths:
            prefix = f"{path}/"
            if any(name.startswith(prefix) for name in entry_paths):
                raise SourceError(
                    f"executable_files entry {path!r} names a directory, not a regular file.",
                    code="directory_in_executable_files",
                )
            raise SourceError(
                f"executable_files entry {path!r} does not exist in the package tree.",
                code="missing_executable_file",
            )
        seen.add(path)
    return frozenset(seen)


def count_tree_member(name: str, size: int, count: int, total: int) -> int:
    """Apply the same budget to the selected subtree before reading each file."""
    if name.count("/") >= MAX_TREE_DEPTH:
        raise SourceError(
            f"Plugin member path {name!r} exceeds maximum depth of {MAX_TREE_DEPTH}.",
            code="tree_depth_exceeded",
        )
    if any(len(part.encode("utf-8")) > MAX_SEGMENT_BYTES for part in name.split("/")):
        raise SourceError(
            f"Plugin member path {name!r} has a segment longer than {MAX_SEGMENT_BYTES} UTF-8 bytes.",
            code="member_name_too_long",
        )
    if count >= MAX_TREE_FILES:
        raise SourceError(f"Plugin exceeds {MAX_TREE_FILES} files.", code="tree_file_limit_exceeded")
    if not 0 <= size <= MAX_SINGLE_FILE_BYTES:
        raise SourceError(f"Invalid size for plugin file {name!r}.", code="tree_file_too_large")
    if total + size > MAX_TOTAL_TREE_BYTES:
        raise SourceError("Plugin exceeds the total size limit.", code="tree_size_limit_exceeded")
    return total + size


def build_canonical_tree(raw_files: Mapping[str, bytes], executable_files: Iterable[str] = ()) -> CanonicalTree:
    """Validate raw ``(relpath, content)`` pairs and construct an immutable :class:`CanonicalTree`.

    Enforces:
    - member count, depth, single-file and total byte ceilings
    - exact duplicate, case-insensitive, and Unicode NFC/NFD collision checks
    - file-vs-directory prefix conflict checks
    - canonical sorting and length-delimited SHA-256
    """
    entries: list[CanonicalFileEntry] = []
    executables = _validate_executable_set(executable_files, raw_files)
    seen_spellings: dict[str, str] = {}
    seen_dirs: set[str] = set()
    total_bytes = 0

    for canonical_path, content in raw_files.items():
        segments = validate_relative_member_path(canonical_path)
        total_bytes = count_tree_member(canonical_path, len(content), len(entries), total_bytes)

        # Implicit directories share the same portable namespace as files.
        for idx in range(1, len(segments) + 1):
            prefix = "/".join(segments[:idx])
            key = unicodedata.normalize("NFD", unicodedata.normalize("NFD", prefix).casefold())
            other = seen_spellings.setdefault(key, prefix)
            if other != prefix:
                code = "case_collision" if other.casefold() == prefix.casefold() else "unicode_collision"
                raise SourceError(f"Colliding member paths in plugin tree: {other!r} and {prefix!r}.", code=code)
            if idx < len(segments):
                seen_dirs.add(prefix)
        entries.append(
            CanonicalFileEntry(relpath=canonical_path, content=content, executable=canonical_path in executables)
        )

    # Reject any file path that also serves as a directory prefix of another member.
    for entry in entries:
        if entry.relpath in seen_dirs:
            raise SourceError(
                f"Path conflict: {entry.relpath!r} is both a file and a directory.",
                code="path_type_conflict",
            )

    sorted_entries = tuple(sorted(entries, key=lambda item: item.relpath.encode("utf-8")))
    return CanonicalTree(
        entries=sorted_entries,
        tree_sha256=compute_tree_sha256(sorted_entries),
        total_bytes=total_bytes,
    )


def canonical_zip_bytes(tree: CanonicalTree) -> bytes:
    """Encode the same deterministic ZIP for standalone and offline packages."""
    import io

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for entry in tree.entries:
            info = zipfile.ZipInfo(filename=entry.relpath, date_time=_DETERMINISTIC_ZIP_DATE)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3  # Unix permissions stored in external_attr
            mode = 0o100755 if entry.executable else 0o100644
            info.external_attr = mode << 16
            archive.writestr(info, entry.content)
    payload = buffer.getvalue()
    if len(payload) > MAX_ARCHIVE_BYTES:
        raise SourceError("Packed ZIP exceeds the archive size limit.", code="archive_size_limit_exceeded")
    return payload


def pack_canonical_tree_to_zip(tree: CanonicalTree, output_path: Path) -> str:
    """Write *tree* as a deterministic ``.icode-plugin.zip`` and return its transport SHA-256."""
    payload = canonical_zip_bytes(tree)
    transport_sha256 = hashlib.sha256(payload).hexdigest()
    atomic_write_owner_only_bytes(output_path, payload)
    return transport_sha256


__all__ = [
    "EXCLUDED_DIR_NAMES",
    "MANIFEST_FILENAME",
    "MAX_ARCHIVE_BYTES",
    "MAX_SEGMENT_BYTES",
    "MAX_SINGLE_FILE_BYTES",
    "MAX_TOTAL_TREE_BYTES",
    "MAX_TREE_DEPTH",
    "MAX_TREE_FILES",
    "CanonicalFileEntry",
    "CanonicalTree",
    "build_canonical_tree",
    "canonical_zip_bytes",
    "compute_tree_sha256",
    "count_tree_member",
    "is_excluded_path",
    "normalize_manifest_relpath",
    "pack_canonical_tree_to_zip",
    "validate_relative_member_path",
]

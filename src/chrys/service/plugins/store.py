# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Content-addressed immutable plugin store and credential-free config blob storage."""

from __future__ import annotations

import errno
import hashlib
import os
import secrets
import shutil
import stat
import time
from pathlib import Path
from typing import Any, Final

from chrys.foundation import guard
from chrys.foundation.models.plugins import CanonicalOrigin, canonical_json_bytes, is_valid_sha256, load_plugin_json
from chrys.foundation.models.workspace import path_identity
from chrys.foundation.platform.files import (
    atomic_write_owner_only_bytes,
    create_owner_only_directory,
    fsync_directory,
    read_owner_verified_bounded,
    secure_open_owner_only,
    secure_open_owner_verified_binary,
)
from chrys.foundation.util.lock import FileLock
from chrys.service.plugins.errors import PluginError, SourceError, StoreCorruptionError
from chrys.service.plugins.tree import (
    MAX_SINGLE_FILE_BYTES,
    CanonicalFileEntry,
    CanonicalTree,
    compute_tree_sha256,
    count_tree_member,
)

_COMPLETE_MARKER: Final = ".complete"
_PAYLOAD_DIRNAME: Final = "payload"
_MAX_BLOB_BYTES: Final = 2 * 1024 * 1024


def plugins_root_dir(config_dir: Path) -> Path:
    """Return ``<config_dir>/plugins``."""
    return config_dir / "plugins"


def validate_export_path(config_dir: Path, output: Path, *origins: CanonicalOrigin) -> None:
    """Keep an export out of the plugin store and the local source it was built from."""
    target = output.resolve()
    if output.is_symlink() or target.is_dir():
        raise PluginError("Choose a regular output file.", code="invalid_output_path")
    roots = [plugins_root_dir(config_dir).resolve()]
    for origin in origins:
        if origin.carrier == "dir" or (origin.carrier == "git" and Path(origin.locator).is_absolute()):
            roots.append((Path(origin.locator) / origin.subdir).resolve())
        elif origin.carrier == "zip" and path_identity(target) == path_identity(origin.locator):
            raise PluginError("A plan cannot replace its source ZIP.", code="invalid_output_path")
    parents = {path_identity(parent) for parent in target.parents}
    for root in roots:
        if target.is_relative_to(root) or path_identity(root) in parents:
            raise PluginError(f"Choose an output file outside {root}.", code="invalid_output_path")


def ensure_owner_dir(path: Path) -> Path:
    """Create an owner-only POSIX directory and reject linked roots."""
    create_owner_only_directory(path, parents=True, exist_ok=True)
    if path.is_symlink() or path.is_junction():
        raise StoreCorruptionError(f"Plugin directory is linked: {path.name!r}.")
    if os.name != "nt":
        os.chmod(path, 0o700)
    return path


def _tree_metadata(digest: str, entries: list[CanonicalFileEntry]) -> dict[str, Any]:
    return {
        "v": 1,
        "tree_sha256": digest,
        "files": len(entries),
        "total_bytes": sum(len(entry.content) for entry in entries),
        "executable_files": sorted(entry.relpath for entry in entries if entry.executable),
    }


class PluginStore:
    """Manages immutable ``store/<tree-sha256>/payload/`` trees and ``blobs/<sha256>`` snapshots."""

    def __init__(self, config_dir: Path) -> None:
        self._root = plugins_root_dir(config_dir)
        self._store_dir = self._root / "store"
        self._blobs_dir = self._root / "blobs"
        self._quarantine_dir = self._store_dir / ".quarantine"

    def tree_container(self, tree_sha256: str, *, preview: bool = False) -> Path:
        if not is_valid_sha256(tree_sha256):
            raise StoreCorruptionError(f"Invalid tree SHA-256: {tree_sha256!r}.")
        return self._store_dir / (f".preview-{tree_sha256}" if preview else tree_sha256)

    def blob_path(self, blob_sha256: str) -> Path:
        if not is_valid_sha256(blob_sha256):
            raise StoreCorruptionError(f"Invalid blob SHA-256: {blob_sha256!r}.")
        return self._blobs_dir / blob_sha256

    def verify_tree(self, tree_sha256: str) -> Path:
        payload, _ = self.read_verified_tree(tree_sha256)
        return payload

    def read_verified_tree(self, tree_sha256: str) -> tuple[Path, dict[str, bytes]]:
        """Return the exact file bytes used to verify the tree digest."""
        return self._read_tree(self.tree_container(tree_sha256), tree_sha256)

    @guard.host_storage()
    def _read_tree(self, container: Path, tree_sha256: str) -> tuple[Path, dict[str, bytes]]:
        marker = container / _COMPLETE_MARKER
        payload = container / _PAYLOAD_DIRNAME
        try:
            # Path.is_dir/is_file also return False on I/O errors. Only a confirmed
            # missing or malformed entry can be quarantined by a publisher.
            for directory in (container, payload):
                if not stat.S_ISDIR(directory.lstat().st_mode) or directory.is_junction():
                    raise StoreCorruptionError(f"Invalid store directory for tree {tree_sha256}.")
            if not stat.S_ISREG(marker.lstat().st_mode):
                raise StoreCorruptionError(f"Invalid completion marker for tree {tree_sha256}.")
            marker_data = load_plugin_json(read_owner_verified_bounded(marker, max_bytes=_MAX_BLOB_BYTES))
            flags = marker_data.get("executable_files") if isinstance(marker_data, dict) else None
            if not isinstance(flags, list) or not all(isinstance(path, str) for path in flags):
                raise StoreCorruptionError("Store tree metadata has invalid executable flags.")
            exec_files = frozenset(flags)
            entries = self._scan_payload_entries(payload, windows_exec_files=exec_files)
            if marker_data != _tree_metadata(tree_sha256, entries) or compute_tree_sha256(entries) != tree_sha256:
                raise StoreCorruptionError(f"Store tree {tree_sha256} failed integrity verification.")
        except FileNotFoundError as exc:
            raise StoreCorruptionError(
                f"Store tree {tree_sha256} is missing or incomplete.", code="store_tree_missing"
            ) from exc
        except OSError as exc:
            raise StoreCorruptionError(
                f"Cannot read store tree {tree_sha256}: {exc}", code="store_tree_unreadable"
            ) from exc
        except (ValueError, RecursionError) as exc:
            raise StoreCorruptionError(f"Invalid store tree {tree_sha256}: {exc}") from exc
        return payload, {entry.relpath: entry.content for entry in entries}

    def _reuse_tree(self, container: Path, digest: str) -> bool:
        try:
            self._read_tree(container, digest)
        except StoreCorruptionError as exc:
            if exc.code == "store_tree_unreadable":
                raise
            return False
        return True

    def _publish_locked(self, source: Path, target: Path, digest: str) -> Path:
        """Move a verified replacement into place, retaining the damaged copy."""
        if target.exists(follow_symlinks=False):
            self._quarantine_container(target, digest)
        os.rename(source, target)
        fsync_directory(self._store_dir)
        return target / _PAYLOAD_DIRNAME

    def _ensure_store(self) -> None:
        ensure_owner_dir(self._root)
        ensure_owner_dir(self._store_dir)

    @guard.host_storage()
    def promote_preview(self, digest: str) -> Path:
        """A saved plan may publish its cached tree only after confirmation."""
        live = self.tree_container(digest)
        self._ensure_store()
        if self._reuse_tree(live, digest):
            return live / _PAYLOAD_DIRNAME
        staged = self.tree_container(digest, preview=True)
        with FileLock(self._store_dir / ".publish.lock", timeout=30):
            if self._reuse_tree(live, digest):
                return live / _PAYLOAD_DIRNAME
            self._read_tree(staged, digest)
            return self._publish_locked(staged, live, digest)

    @guard.host_storage()
    def publish_tree(self, tree: CanonicalTree, *, preview: bool = False) -> Path:
        """Stage and verify a tree. A preview may reuse a live tree but never replace it."""
        self._ensure_store()
        digest = tree.tree_sha256
        live = self.tree_container(digest)
        if self._reuse_tree(live, digest):
            return live / _PAYLOAD_DIRNAME
        container = self.tree_container(digest, preview=preview)
        if preview and self._reuse_tree(container, digest):
            return container / _PAYLOAD_DIRNAME

        stage_name = f".stage-{tree.tree_sha256[:12]}-{os.getpid()}-{secrets.token_hex(6)}"
        stage_dir = self._store_dir / stage_name
        stage_payload = stage_dir / _PAYLOAD_DIRNAME
        try:
            ensure_owner_dir(stage_dir)
            directories = {ensure_owner_dir(stage_payload)}
            for entry in tree.entries:
                target_file = stage_payload / entry.relpath
                parent = stage_payload
                for part in entry.relpath.split("/")[:-1]:
                    parent /= part
                    if parent not in directories:
                        directories.add(ensure_owner_dir(parent))

                # The entire staging directory is published atomically. Creating
                # each file once also leaves the full basename available to authors.
                fd = secure_open_owner_only(target_file, write=True, create=True)
                with os.fdopen(fd, "wb") as handle:
                    handle.write(entry.content)
                    handle.flush()
                    if os.name != "nt" and entry.executable:
                        os.fchmod(fd, 0o700)
                    os.fsync(fd)
            for directory in sorted(directories, key=lambda path: len(path.parts), reverse=True):
                fsync_directory(directory)

            # Verify staged payload before publication
            exec_files = frozenset(entry.relpath for entry in tree.entries if entry.executable)
            staged_entries = self._scan_payload_entries(stage_payload, windows_exec_files=exec_files)
            staged_sha = compute_tree_sha256(staged_entries)
            if staged_sha != tree.tree_sha256:
                raise StoreCorruptionError(
                    f"Staged tree digest mismatch: expected {tree.tree_sha256}, got {staged_sha}."
                )

            # Write completion metadata outside payload/
            marker_payload = canonical_json_bytes(_tree_metadata(tree.tree_sha256, staged_entries))
            if len(marker_payload) > _MAX_BLOB_BYTES:
                raise StoreCorruptionError("Plugin tree metadata exceeds the size limit.")
            atomic_write_owner_only_bytes(stage_dir / _COMPLETE_MARKER, marker_payload)

            # Another publisher may have supplied the same content while we staged it.
            with FileLock(self._store_dir / ".publish.lock", timeout=30):
                if self._reuse_tree(container, digest):
                    return container / _PAYLOAD_DIRNAME
                return self._publish_locked(stage_dir, container, digest)
        finally:
            if stage_dir.exists():
                shutil.rmtree(stage_dir, ignore_errors=True)

    @guard.host_storage()
    def put_blob(self, data: dict[str, Any]) -> str:
        """Persist an immutable credential-free JSON blob and return its SHA-256 digest."""
        ensure_owner_dir(self._root)
        ensure_owner_dir(self._blobs_dir)
        payload = canonical_json_bytes(data)
        if len(payload) > _MAX_BLOB_BYTES:
            raise StoreCorruptionError("Config blob exceeds maximum allowed size.", code="blob_too_large")
        digest = hashlib.sha256(payload).hexdigest()
        target = self.blob_path(digest)
        try:
            with secure_open_owner_verified_binary(target) as handle:
                if handle.read(len(payload) + 1) == payload:
                    return digest
        except OSError as exc:
            if exc.errno != errno.ENOENT:
                raise StoreCorruptionError(f"Cannot read config blob {digest}: {exc}") from exc
        # The digest was derived from these exact bytes. Replace a mismatched
        # cache entry atomically instead of permanently blocking this setting.
        atomic_write_owner_only_bytes(target, payload)
        return digest

    @guard.host_storage()
    def get_blob(self, blob_sha256: str) -> dict[str, Any]:
        """Read and integrity-verify an immutable config blob."""
        target = self.blob_path(blob_sha256)
        if not target.is_file():
            raise StoreCorruptionError(f"Config blob {blob_sha256} is missing.", code="blob_missing")
        try:
            raw = read_owner_verified_bounded(target, max_bytes=_MAX_BLOB_BYTES)
        except (OSError, ValueError) as exc:
            raise StoreCorruptionError(f"Failed reading config blob {blob_sha256}: {exc}") from exc
        if hashlib.sha256(raw).hexdigest() != blob_sha256:
            raise StoreCorruptionError(f"Config blob {blob_sha256} failed integrity check.", code="blob_corrupted")
        try:
            decoded = load_plugin_json(raw.decode("utf-8"))
        except (ValueError, RecursionError) as exc:
            raise StoreCorruptionError(f"Invalid config blob {blob_sha256}: {exc}", code="blob_corrupted") from exc
        if not isinstance(decoded, dict):
            raise StoreCorruptionError(f"Config blob {blob_sha256} is not a JSON object.", code="blob_corrupted")
        return decoded

    def _scan_payload_entries(
        self,
        payload_dir: Path,
        *,
        windows_exec_files: frozenset[str] = frozenset(),
    ) -> list[CanonicalFileEntry]:
        entries: list[CanonicalFileEntry] = []
        total = 0

        def fail_scan(error: OSError) -> None:
            raise error

        for current_dir, dirnames, filenames in os.walk(payload_dir, followlinks=False, onerror=fail_scan):
            current_path = Path(current_dir)
            dirnames.sort()
            for dirname in dirnames:
                child = current_path / dirname
                if not stat.S_ISDIR(child.lstat().st_mode) or child.is_junction():
                    raise StoreCorruptionError(f"Store payload contains non-directory entry {dirname!r}.")
            for filename in sorted(filenames):
                file_path = current_path / filename
                st = os.lstat(file_path)
                if not stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode):
                    raise StoreCorruptionError(f"Store payload contains non-regular file {filename!r}.")
                relpath = file_path.relative_to(payload_dir).as_posix()
                try:
                    total = count_tree_member(relpath, st.st_size, len(entries), total)
                except SourceError as exc:
                    raise StoreCorruptionError(str(exc)) from exc
                content = read_owner_verified_bounded(file_path, max_bytes=MAX_SINGLE_FILE_BYTES)
                if len(content) != st.st_size:
                    raise StoreCorruptionError("Store payload changed during verification.")
                executable = bool(st.st_mode & stat.S_IXUSR) if os.name != "nt" else (relpath in windows_exec_files)
                entries.append(CanonicalFileEntry(relpath=relpath, content=content, executable=executable))
        return entries

    def _quarantine_container(self, container: Path, tree_sha256: str) -> None:
        ensure_owner_dir(self._quarantine_dir)
        dest = self._quarantine_dir / f"{tree_sha256}-{int(time.time())}-{secrets.token_hex(4)}"
        os.rename(container, dest)


__all__ = [
    "PluginStore",
    "ensure_owner_dir",
    "plugins_root_dir",
    "validate_export_path",
]

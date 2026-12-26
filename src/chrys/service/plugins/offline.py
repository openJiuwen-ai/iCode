# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Offline distribution of one pinned dependency graph. No archive member is extracted to disk."""

from __future__ import annotations

import hashlib
import io
import stat
import zipfile
from collections.abc import Callable
from typing import Any

from chrys.foundation.models.plugins import (
    CanonicalOrigin,
    canonical_json_bytes,
    is_valid_git_commit,
    is_valid_sha256,
    load_plugin_json,
    validate_plugin_id,
)
from chrys.service.plugins.errors import PluginError
from chrys.service.plugins.manifest import parse_package_manifest
from chrys.service.plugins.sources import FetchedSource, _extract_zip_bytes, _locator
from chrys.service.plugins.tree import (
    MAX_ARCHIVE_BYTES,
    MAX_TOTAL_TREE_BYTES,
    MAX_TREE_FILES,
    build_canonical_tree,
    canonical_zip_bytes,
    validate_relative_member_path,
)

_MAX_PACKAGES = 32
_MAX_INDEX = 512 * 1024


def _require(valid: object, reason: str) -> None:
    if not valid:
        raise PluginError(reason, code="invalid_offline_package")


def remote_origin(data: Any) -> CanonicalOrigin:
    """Accept only canonical, query-free remote origins, never local Git addresses."""
    if (
        not isinstance(data, dict)
        or set(data) != {"carrier", "locator", "subdir"}
        or not all(isinstance(v, str) for v in data.values())
        or data["carrier"] not in ("git", "https")
    ):
        raise PluginError("Invalid portable origin.", code="nonportable_origin")
    origin = CanonicalOrigin.from_dict(data)
    locator = origin.locator
    if (
        not locator.startswith(("https://", "ssh://", "git@"))
        or "?" in locator
        or any(ord(c) < 32 for c in locator)
        or _locator(locator, origin.carrier) != locator
    ):
        raise PluginError("Use a canonical remote URL without credentials or a query.", code="nonportable_origin")
    if origin.subdir:
        validate_relative_member_path(origin.subdir)
    return origin


def _closure(root: str, load: Callable[[str], FetchedSource]) -> dict[str, FetchedSource]:
    """Check every edge, including second visits through another alias. Dependencies precede consumers."""
    ordered: dict[str, FetchedSource] = {}
    visiting: set[str] = set()
    files = size = 0

    def visit(pid: str) -> FetchedSource:
        nonlocal files, size
        if pid in ordered:
            return ordered[pid]
        _require(pid not in visiting, "Circular offline dependency.")
        _require(len(ordered) + len(visiting) < _MAX_PACKAGES, "Too many offline packages.")
        visiting.add(pid)
        source = load(pid)
        _require(source.manifest.plugin_id == pid, "Offline plugin ID mismatch.")
        # Dependencies are imported with no selected roots. Only public providers can activate that way.
        _require(
            pid == root or source.manifest.public,
            f"Offline dependency {pid!r} must declare at least one public entry.",
        )
        files += len(source.tree.entries)
        size += source.tree.total_bytes
        _require(files <= MAX_TREE_FILES and size <= MAX_TOTAL_TREE_BYTES, "Offline closure exceeds the tree budget.")
        for spec in source.manifest.imports.values():
            dependency = visit(spec.plugin_id)
            _require(
                dependency.origin.canonical == spec.origin
                and dependency.revision == spec.revision
                and dependency.tree.tree_sha256 == spec.tree,
                f"Offline dependency {spec.plugin_id!r} does not match its pin.",
            )
        visiting.remove(pid)
        ordered[pid] = source
        return source

    visit(root)
    return ordered


def pack_offline(root: str, load: Callable[[str], FetchedSource], options: dict[str, Any]) -> tuple[bytes, list[str]]:
    """Wrap deterministic plugin ZIPs in a stored ZIP. The index names only portable sources."""
    sources = _closure(root, load)
    records = {}
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for pid, source in sources.items():
            origin = source.origin
            if (
                pid == root
                and origin.carrier in ("dir", "zip", "git")
                and not origin.locator.startswith(("https://", "ssh://", "git@"))
            ):
                # A local package root is distributed solely by content. Never rewrite an embedded dependency pin.
                claim = None
                revision = f"tree:{source.tree.tree_sha256}"
            else:
                claim = remote_origin(origin.to_dict()).to_dict()
                revision = source.revision
            payload = canonical_zip_bytes(source.tree)
            records[pid] = {
                "origin": claim,
                "revision": revision,
                "tree": source.tree.tree_sha256,
                "transport": hashlib.sha256(payload).hexdigest(),
            }
            archive.writestr(zipfile.ZipInfo(f"{pid}.zip"), payload)
        index = canonical_json_bytes({"version": 1, "root": root, "plugins": records, "options": options})
        _require(len(index) <= _MAX_INDEX, "Offline index is too large.")
        archive.writestr(zipfile.ZipInfo("index.json"), index)
    _require(buffer.tell() <= MAX_ARCHIVE_BYTES, "Offline archive is too large.")
    return buffer.getvalue(), list(sources)


def _unpack(archive: zipfile.ZipFile, chosen: str) -> tuple[FetchedSource, dict[str, Any]]:
    members = archive.infolist()
    names = set(archive.namelist())
    _require(
        len(members) == len(names) <= _MAX_PACKAGES + 1
        and "index.json" in names
        and archive.getinfo("index.json").file_size <= _MAX_INDEX
        and sum(m.file_size for m in members) <= MAX_ARCHIVE_BYTES
        and all(
            m.filename == m.orig_filename
            and m.compress_type == zipfile.ZIP_STORED
            and m.compress_size == m.file_size
            and stat.S_IFMT(m.external_attr >> 16) in (0, stat.S_IFREG)
            for m in members
        ),
        "Invalid offline archive members.",
    )
    index = load_plugin_json(archive.read("index.json"))
    _require(
        isinstance(index, dict)
        and set(index) == {"version", "root", "plugins", "options"}
        and type(index["version"]) is int
        and index["version"] == 1
        and isinstance(index["plugins"], dict)
        and isinstance(index["options"], dict),
        "Invalid offline index.",
    )
    root, records = index["root"], index["plugins"]
    validate_plugin_id(root)
    for pid in records:
        validate_plugin_id(pid)
    _require(names == {"index.json", *(f"{pid}.zip" for pid in records)}, "Missing or unexpected offline archive.")

    def load(pid: str) -> FetchedSource:
        record = records.get(pid)
        _require(
            isinstance(record, dict) and set(record) == {"origin", "tree", "transport", "revision"},
            f"Missing or invalid offline record for {pid!r}.",
        )
        payload = archive.read(f"{pid}.zip")
        transport = hashlib.sha256(payload).hexdigest()
        _require(transport == record["transport"], "Offline transport digest mismatch.")
        files = _extract_zip_bytes(payload, "")
        manifest = parse_package_manifest(files)
        tree = build_canonical_tree(files, manifest.executable_files)
        _require(tree.tree_sha256 == record["tree"], "Offline content digest mismatch.")
        revision = record["revision"]
        if record["origin"] is None and pid == root:
            origin = CanonicalOrigin("offline", "")
            _require(revision == f"tree:{tree.tree_sha256}", "Invalid local content revision.")
        else:
            origin = remote_origin(record["origin"])
            prefix, _, digest = str(revision).partition(":")
            _require(
                (prefix == "git" and is_valid_git_commit(digest))
                if origin.carrier == "git"
                else (prefix == "sha256" and is_valid_sha256(digest)),
                "Invalid offline revision.",
            )
        return FetchedSource(origin, revision, tree, manifest, transport)

    sources = _closure(root, load)
    _require(sources.keys() == records.keys(), "Unreferenced offline plugin.")
    _require(chosen in sources, f"Choose one of {', '.join(sources)}.")
    return sources[chosen], index["options"] if chosen == root else {"select": []}


def read_offline(payload: bytes, chosen: str) -> tuple[FetchedSource, dict[str, Any]]:
    """Verify all packages on every import, including dependencies already in the store."""
    _require(len(payload) <= MAX_ARCHIVE_BYTES, "Offline archive is too large.")
    try:
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            source, options = _unpack(archive, chosen)
    except (zipfile.BadZipFile, ValueError, RecursionError, RuntimeError, EOFError, NotImplementedError) as exc:
        raise PluginError("Invalid offline archive.", code="invalid_offline_package") from exc
    claim = source.origin.canonical if source.origin.carrier != "offline" else ""
    # Bind both grants and data to this exact distribution, never to the unverified origin.
    origin = CanonicalOrigin("offline", hashlib.sha256(payload).hexdigest(), claim)
    return FetchedSource(origin, source.revision, source.tree, source.manifest, source.transport_sha256), options

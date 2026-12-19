# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Canonical plugin source fetchers for local directories, ZIP archives, HTTPS bundles, and Git repositories."""

from __future__ import annotations

import hashlib
import io
import mmap
import os
import shutil
import stat
import subprocess
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import zipfile
import zlib
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Final

from chrys.foundation.models.plugins import (
    CanonicalOrigin,
    PluginDiagnostic,
    SourceCarrier,
    is_valid_git_commit,
)
from chrys.foundation.platform.files import secure_open_regular_binary
from chrys.foundation.platform.paths import real_path
from chrys.foundation.platform.process import windows_hidden_subprocess_kwargs
from chrys.service.plugins.errors import SourceError
from chrys.service.plugins.manifest import (
    PluginManifest,
    parse_package_manifest,
)
from chrys.service.plugins.tree import (
    MANIFEST_FILENAME,
    MAX_ARCHIVE_BYTES,
    CanonicalTree,
    build_canonical_tree,
    count_tree_member,
    is_excluded_path,
    normalize_manifest_relpath,
    validate_relative_member_path,
)

_GIT_TIMEOUT_SECONDS: Final = 120
_HTTPS_TIMEOUT_SECONDS: Final = 60


@dataclass(frozen=True, slots=True)
class FetchedSource:
    """Canonicalized, statically validated source snapshot ready for inspect/plan/publish."""

    origin: CanonicalOrigin
    revision: str
    tree: CanonicalTree
    manifest: PluginManifest
    transport_sha256: str | None = None
    git_ref: str | None = None

    @property
    def diagnostics(self) -> tuple[PluginDiagnostic, ...]:
        return self.manifest.diagnostics

    @property
    def display_version(self) -> str:
        return self.manifest.version


def _file_stamp(info: os.stat_result) -> tuple[int, int, int, int, int]:
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _read_source_file(path: Path, expected: os.stat_result) -> bytes:
    """Read only the regular file and size recorded during enumeration."""
    stamp = _file_stamp(expected)
    with secure_open_regular_binary(path) as handle:
        opened = _file_stamp(os.fstat(handle.fileno()))
        # Windows lstat and fstat can disagree on ctime. Compare it within each API across the read.
        if opened != stamp and (os.name != "nt" or opened[:-1] != stamp[:-1]):
            raise SourceError(f"Plugin source file changed: {path.name!r}.", code="source_entity_changed")
        content = handle.read(expected.st_size + 1)
        end = os.fstat(handle.fileno())
    if len(content) != expected.st_size or _file_stamp(end) != opened or _file_stamp(path.lstat()) != stamp:
        raise SourceError(f"Plugin source file changed: {path.name!r}.", code="source_entity_changed")
    return content


def _source_directory(root: Path, subdir: str) -> Path:
    target = root
    for segment in subdir.split("/") if subdir else ():
        target = target / segment
        if target.is_symlink() or target.is_junction() or not target.is_dir():
            raise SourceError(f"Invalid plugin source subdirectory: {subdir!r}.", code="missing_subdir")
    return target


def _directory_members(root: Path) -> dict[str, os.stat_result]:
    """Enumerate the selected files without following nested links or reading their contents."""
    files: dict[str, os.stat_result] = {}
    total = 0
    pending = [root]
    while pending:
        directory = pending.pop()
        if directory.is_symlink() or directory.is_junction():
            raise SourceError(f"Linked plugin directory: {directory.name!r}.", code="symlink_rejected")
        for child in directory.iterdir():
            if is_excluded_path(child.name):
                continue
            name = child.relative_to(root).as_posix()
            info = child.lstat()
            if stat.S_ISLNK(info.st_mode) or child.is_junction():
                raise SourceError(f"Plugin directory contains a link: {name!r}.", code="symlink_rejected")
            if stat.S_ISDIR(info.st_mode):
                pending.append(child)
                continue
            if not stat.S_ISREG(info.st_mode):
                raise SourceError(f"Not a regular plugin file: {name!r}.", code="special_file_rejected")
            validate_relative_member_path(name)
            total = count_tree_member(name, info.st_size, len(files), total)
            files[name] = info
    return files


def _read_directory(root: Path, subdir: str) -> dict[str, bytes]:
    if not root.is_dir():
        raise SourceError(f"Plugin directory {str(root)!r} does not exist.", code="source_not_found")
    try:
        initial_root = root.stat()
        target = _source_directory(root, subdir)
        initial_target = target.stat()
        members = _directory_members(target)
        files = {name: _read_source_file(target / name, info) for name, info in members.items()}

        # Recheck the full selection, including files read before a later edit or rename.
        current = _directory_members(target)
        if (
            not os.path.samestat(initial_root, root.stat())
            or not os.path.samestat(initial_target, _source_directory(root, subdir).stat())
            or current.keys() != members.keys()
            or any(_file_stamp(current[name]) != _file_stamp(info) for name, info in members.items())
        ):
            raise SourceError(f"Plugin directory {str(target)!r} changed during read.", code="source_entity_changed")
        return files
    except FileNotFoundError as exc:
        raise SourceError(f"Plugin directory {str(root)!r} changed during read.", code="source_entity_changed") from exc
    except OSError as exc:
        raise SourceError(f"Cannot read plugin directory: {exc}", code="source_unreadable") from exc


def _extract_zip_bytes(payload: bytes, subdir: str) -> dict[str, bytes]:
    prefix = f"{subdir}/" if subdir else ""
    files: dict[str, bytes] = {}
    seen: set[str] = set()
    total = 0
    try:
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            for info in archive.infolist():
                path = info.filename.removesuffix("/")
                ancestor = bool(prefix and prefix.startswith(path + "/"))
                if not ancestor and not info.filename.startswith(prefix):
                    continue
                name = path if ancestor else path[len(prefix) :]
                if is_excluded_path(name):
                    continue
                if info.orig_filename != info.filename or (not info.filename.isascii() and not info.flag_bits & 0x800):
                    raise SourceError("ZIP member name is not UTF-8 or was truncated.", code="invalid_member_path")
                validate_relative_member_path(name, zip_directory=info.is_dir())
                if path in seen:
                    raise SourceError(f"Duplicate ZIP member {path!r}.", code="duplicate_member")
                seen.add(path)
                mode = stat.S_IFMT(info.external_attr >> 16)
                if mode == stat.S_IFLNK:
                    raise SourceError(f"ZIP member {path!r} is a symbolic link.", code="symlink_rejected")
                if mode not in (0, stat.S_IFDIR if info.is_dir() else stat.S_IFREG):
                    raise SourceError(f"Unsupported ZIP member type: {path!r}.", code="special_file_rejected")
                if info.is_dir() and not info.file_size:
                    continue
                if ancestor or info.is_dir():
                    raise SourceError(f"Invalid ZIP directory: {path!r}.", code="invalid_zip")
                total = count_tree_member(name, info.file_size, len(files), total)
                with archive.open(info) as handle:
                    content = handle.read(info.file_size + 1)
                if len(content) != info.file_size:
                    raise SourceError(f"ZIP member {name!r} changed size.", code="invalid_zip")
                files[name] = content
    except (zipfile.BadZipFile, UnicodeDecodeError, NotImplementedError, RuntimeError, EOFError, zlib.error) as exc:
        raise SourceError(f"Invalid ZIP archive: {exc}", code="invalid_zip") from exc
    return files


def _parse_url(url: str) -> urllib.parse.SplitResult:
    try:
        parsed = urllib.parse.urlsplit(url)
        # Accessing port also validates its syntax and range.
        _ = parsed.port
    except ValueError as exc:
        raise SourceError("Invalid plugin source URL.", code="invalid_source_url") from exc
    if any(c.isspace() for c in url):
        raise SourceError("Encode spaces in plugin URLs.", code="invalid_source_url")
    return parsed


def _remote_locator(url: str, *, git: bool) -> str:
    parsed = _parse_url(url)
    schemes = ("https", "ssh") if git else ("https",)
    if parsed.scheme not in schemes or not parsed.hostname:
        raise SourceError("Expected an HTTPS or Git SSH URL with a host.", code="invalid_source_url")
    if parsed.password is not None or (parsed.username is not None and parsed.scheme != "ssh"):
        raise SourceError("Credentials in plugin URLs are not allowed.", code="credentials_in_url_rejected")
    if "#" in url or (git and "?" in url):
        raise SourceError("Use --ref or --subdir instead of a Git query or URL fragment.", code="invalid_source_url")
    # Normalize the host only. SSH account names and remote paths are case sensitive.
    account, sep, host = parsed.netloc.rpartition("@")
    return parsed._replace(netloc=account + sep + host.lower(), path=parsed.path or "/").geturl()


class _HttpsOnlyRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return super().redirect_request(req, fp, code, msg, headers, _remote_locator(newurl, git=False))


def _download_zip(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "iCode-Plugin-Fetcher/1"})  # noqa: S310
    try:
        opener = urllib.request.build_opener(_HttpsOnlyRedirect())
        with opener.open(req, timeout=_HTTPS_TIMEOUT_SECONDS) as response:
            payload = response.read(MAX_ARCHIVE_BYTES + 1)
    except (urllib.error.URLError, OSError) as exc:
        raise SourceError(f"Failed to fetch HTTPS plugin archive: {exc}", code="https_fetch_failed") from exc
    if len(payload) > MAX_ARCHIVE_BYTES:
        raise SourceError("Remote ZIP exceeds the archive size limit.", code="archive_size_limit_exceeded")
    return payload


def _run_git(args: list[str], *, input_bytes: bytes | None = None, stdout: int = subprocess.PIPE) -> bytes:
    git_bin = shutil.which("git")
    if not git_bin:
        raise SourceError("Git executable was not found on PATH.", code="git_not_found")
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": os.environ.get("HOME", ""),
        "USERPROFILE": os.environ.get("USERPROFILE", ""),
        "SYSTEMROOT": os.environ.get("SYSTEMROOT", ""),
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_ALLOW_PROTOCOL": "https:file:ssh",
    }
    cmd = [
        git_bin,
        "-c",
        "protocol.ext.allow=never",
        "-c",
        "http.followRedirects=false",
        "-c",
        "core.symlinks=false",
        "-c",
        "core.autocrlf=false",
        "-c",
        "submodule.recurse=false",
        *args,
    ]
    kwargs = windows_hidden_subprocess_kwargs()
    try:
        # The executable is the host Git binary and the caller fences positional inputs with "--".
        proc = subprocess.run(  # noqa: S603
            cmd,
            env=env,
            stdin=subprocess.DEVNULL if input_bytes is None else None,
            input=input_bytes,
            stdout=stdout,
            stderr=subprocess.PIPE,
            timeout=_GIT_TIMEOUT_SECONDS,
            check=False,
            **kwargs,
        )
    except subprocess.TimeoutExpired as exc:
        raise SourceError(f"Git command timed out: {' '.join(args[:3])}.", code="git_timeout") from exc
    except OSError as exc:
        raise SourceError(f"Failed to execute git: {exc}", code="git_exec_failed") from exc

    if proc.returncode != 0:
        stderr = proc.stderr.decode("utf-8", errors="replace").strip()
        raise SourceError(f"Git command failed ({proc.returncode}): {stderr}", code="git_fetch_failed")
    return proc.stdout or b""


def _git_tree_records(repo_dir: Path, treeish: str) -> Iterator[bytes]:
    """Keep the unfiltered listing off the Python heap until file limits have been checked."""
    with tempfile.TemporaryFile(dir=repo_dir.parent) as output:
        _run_git(["--git-dir", str(repo_dir), "ls-tree", "-r", "-l", "-z", treeish], stdout=output.fileno())
        if not os.fstat(output.fileno()).st_size:
            return
        with mmap.mmap(output.fileno(), 0, access=mmap.ACCESS_READ) as listing:
            start = 0
            while start < len(listing):
                end = listing.find(b"\0", start)
                if end < 0:
                    raise SourceError("Truncated git ls-tree output.", code="git_tree_parse_error")
                yield listing[start:end]
                start = end + 1


def _read_git(locator: str, ref: str | None, subdir: str) -> tuple[dict[str, bytes], str]:
    with tempfile.TemporaryDirectory(prefix="chrys-plugin-git-") as tmp_dir:
        repo_dir = Path(tmp_dir) / "repo.git"
        _run_git(["init", "--bare", str(repo_dir)])
        _run_git(["--git-dir", str(repo_dir), "fetch", "--depth=1", "--no-tags", "--", locator, ref or "HEAD"])
        commit_out = _run_git(["--git-dir", str(repo_dir), "rev-parse", "--verify", "FETCH_HEAD^{commit}"])
        commit = commit_out.decode("ascii", errors="strict").strip()
        if not is_valid_git_commit(commit):
            raise SourceError(
                f"Git fetch did not resolve to a valid 40-hex commit: {commit!r}.", code="invalid_git_commit"
            )

        # Read raw tree entries without checkout or archive transformations
        treeish = f"{commit}:{subdir}" if subdir else commit
        blob_requests: dict[str, tuple[str, int]] = {}
        expected_bytes = 0
        for record in _git_tree_records(repo_dir, treeish):
            header, sep, raw_path = record.partition(b"\t")
            if not sep:
                raise SourceError("Malformed git ls-tree output.", code="git_tree_parse_error")
            header_parts = header.decode("ascii").split()
            if len(header_parts) != 4:
                raise SourceError("Malformed git ls-tree header.", code="git_tree_parse_error")
            mode, obj_type, obj_sha, size_text = header_parts
            try:
                relpath = raw_path.decode("utf-8", errors="strict")
            except UnicodeDecodeError as exc:
                raise SourceError("Git tree contains a non-UTF-8 path.", code="invalid_member_path") from exc

            if is_excluded_path(relpath):
                continue

            if mode == "160000" or obj_type == "commit":
                raise SourceError(
                    f"Git repository contains a submodule at {relpath!r}; submodules are rejected.",
                    code="git_submodule_rejected",
                )
            if mode == "120000":
                raise SourceError(
                    f"Git repository contains a symbolic link at {relpath!r}; symlinks are rejected.",
                    code="symlink_rejected",
                )
            if obj_type != "blob" or mode not in ("100644", "100755"):
                raise SourceError(
                    f"Git repository contains unsupported object {mode} {obj_type} at {relpath!r}.",
                    code="special_file_rejected",
                )
            validate_relative_member_path(relpath)
            if relpath in blob_requests:
                raise SourceError(f"Git tree contains duplicate member {relpath!r}.", code="duplicate_member")
            size = int(size_text)
            expected_bytes = count_tree_member(relpath, size, len(blob_requests), expected_bytes)
            blob_requests[relpath] = obj_sha, size

        if not blob_requests:
            return {}, commit

        batch_input = "".join(f"{sha}\n" for sha, _ in blob_requests.values()).encode("ascii")
        output = _run_git(["--git-dir", str(repo_dir), "cat-file", "--batch"], input_bytes=batch_input)
        stream = io.BytesIO(output)
        files = {}
        for relpath, (sha, size) in blob_requests.items():
            if stream.readline() != f"{sha} blob {size}\n".encode("ascii"):
                raise SourceError(f"Unexpected Git blob for {relpath!r}.", code="git_tree_parse_error")
            files[relpath] = stream.read(size)
            if stream.read(1) != b"\n":
                raise SourceError(f"Truncated Git blob for {relpath!r}.", code="git_tree_parse_error")
        if stream.read(1):
            raise SourceError("Unexpected trailing Git data.", code="git_tree_parse_error")
        return files, commit


def detect_source_carrier(source: str, *, ref: str | None = None) -> SourceCarrier:
    """Infer the source carrier for a user-supplied *source* locator."""
    if "://" in source:
        parsed = _parse_url(source)
        if parsed.scheme == "https":
            return "https" if parsed.path.lower().endswith(".zip") else "git"
        if parsed.scheme in ("ssh", "file"):
            return "git"
        raise SourceError("Expected a local path, HTTPS or SSH URL.", code="insecure_source_scheme")
    if source.startswith("git@") and ":" in source:
        return "git"
    path = Path(source).expanduser()
    if path.is_dir():
        if ref is not None and (path / ".git").exists():
            return "git"
        if (path / "HEAD").is_file() and (path / "objects").is_dir() and not (path / MANIFEST_FILENAME).is_file():
            return "git"
        return "dir"
    if path.is_file():
        if path.suffix.lower() == ".zip":
            return "zip"
        raise SourceError("Expected a plugin directory or ZIP file.", code="unsupported_local_source")
    raise SourceError(f"Plugin source {source!r} does not exist.", code="source_not_found")


def _locator(source: str, carrier: SourceCarrier) -> str:
    if carrier == "https":
        return _remote_locator(source, git=False)
    if carrier == "git":
        if source.startswith("git@") and ":" in source:
            # SCP paths are relative to the SSH home. Keep them distinct from absolute ssh:// paths.
            host, _, path = source[4:].partition(":")
            if not host or any(c in host for c in "/@?#") or not path:
                raise SourceError("Invalid Git SCP address.", code="invalid_source_url")
            _remote_locator(f"ssh://git@{host}/{path}", git=True)
            return f"git@{host.lower()}:{path}"
        if source.lower().startswith("file://"):
            if "?" in source or "#" in source:
                raise SourceError("Use --ref or --subdir with a file URI.", code="invalid_source_url")
            try:
                source = str(Path.from_uri("file:" + source.split(":", 1)[1]))
            except ValueError as exc:
                raise SourceError("Invalid local Git URI.", code="invalid_source_url") from exc
        elif "://" in source:
            return _remote_locator(source, git=True)
    return str(real_path(Path(source).expanduser()))


def fetch_source(
    source: str,
    *,
    carrier: SourceCarrier | None = None,
    ref: str | None = None,
    subdir: str | None = None,
    allow_unsupported_api: bool = False,
) -> FetchedSource:
    """Fetch, canonicalize, and statically validate a plugin source without executing any package code."""
    if "://" in source or source.lstrip().startswith("git@"):
        source = source.strip()
    if not source.strip():
        raise SourceError("Specify a plugin source.", code="source_not_found")
    carrier = carrier or detect_source_carrier(source, ref=ref)
    if ref is not None:
        ref = ref.strip()
        if carrier != "git" or not ref or any(c in ref for c in ":*") or ref.startswith(("+", "^")):
            raise SourceError("--ref requires a single Git branch, tag or commit.", code="invalid_git_ref")
    subdir = normalize_manifest_relpath(subdir, field_name="subdir") if subdir is not None else ""
    locator = _locator(source, carrier)
    origin = CanonicalOrigin(carrier=carrier, locator=locator, subdir=subdir)
    transport = None
    revision = None
    if carrier == "dir":
        files = _read_directory(Path(locator), subdir)
    elif carrier == "git":
        files, commit = _read_git(locator, ref, subdir)
        revision = f"git:{commit}"
    elif carrier in ("zip", "https"):
        if carrier == "https":
            payload = _download_zip(locator)
        else:
            path = Path(locator)
            try:
                info = path.stat()
                if info.st_size > MAX_ARCHIVE_BYTES:
                    raise SourceError("Local ZIP exceeds the archive size limit.", code="archive_size_limit_exceeded")
                payload = _read_source_file(path, info)
            except OSError as exc:
                raise SourceError(f"Cannot read plugin ZIP: {exc}", code="source_unreadable") from exc
        transport = hashlib.sha256(payload).hexdigest()
        revision = f"sha256:{transport}"
        files = _extract_zip_bytes(payload, subdir)
    else:
        raise SourceError(f"Unsupported source carrier: {carrier!r}.", code="unsupported_carrier")

    if subdir and not files:
        raise SourceError(f"No files found under {subdir!r}.", code="missing_subdir")
    manifest = parse_package_manifest(files, allow_unsupported_api=allow_unsupported_api)
    tree = build_canonical_tree(files, manifest.executable_files)
    return FetchedSource(
        origin=origin,
        revision=revision or f"tree:{tree.tree_sha256}",
        tree=tree,
        manifest=manifest,
        transport_sha256=transport,
        git_ref=None if ref == "HEAD" else ref,
    )


__all__ = [
    "FetchedSource",
    "detect_source_carrier",
    "fetch_source",
]

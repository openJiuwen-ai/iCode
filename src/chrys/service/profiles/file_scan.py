# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read a profile directory without changing its files or a live registry."""

from __future__ import annotations

import errno
import logging
import ntpath
import os
import stat
import sys
from collections.abc import Callable, Generator, Iterable, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path, PurePath, PureWindowsPath
from typing import TYPE_CHECKING, Any

import yaml
from yaml.constructor import ConstructorError

from chrys.foundation.i18n import DisplaySequence
from chrys.foundation.platform.files import digest_bytes
from chrys.foundation.text.encoding import decode_bytes

if TYPE_CHECKING:
    from chrys.service.mutations.restore_view import RollbackFiles

# Only the read-only registry scans for the pending rollback see projected profiles.
_PROFILE_FILES: ContextVar[RollbackFiles | None] = ContextVar("chrys_profile_files", default=None)


@contextmanager
def profile_file_view(files: RollbackFiles | None) -> Generator[None]:
    with _PROFILE_FILES.set(files):
        yield


def is_projected_profile_view() -> bool:
    """Whether profile reads currently include a pending rollback."""
    return _PROFILE_FILES.get() is not None


# A diagnostic re-read — "why did this selector miss?" — must not repeat the
# WARNING/ERROR the first read already emitted.  One filter per logger, shared
# by agents and models, keyed off a ContextVar so the normal listing still speaks.
_SILENT_PROFILE_READ: ContextVar[bool] = ContextVar("chrys_profile_read_silent", default=False)


class _SilentProfileReadFilter(logging.Filter):
    """Drop parse-time records a diagnostic re-read would only repeat."""

    def filter(self, record: logging.LogRecord) -> bool:
        return not _SILENT_PROFILE_READ.get()


# The legacy-kind WARNING comes from foundation, not from either loader, so a
# filter on the loader loggers alone leaves it audible during a silent re-read.
_silent_filter = _SilentProfileReadFilter()
for _logger_name in (
    "chrys.service.profiles.agents.loader",
    "chrys.service.profiles.models.loader",
    "chrys.foundation.tool_kinds",
):
    logging.getLogger(_logger_name).addFilter(_silent_filter)


@contextmanager
def silent_profile_read() -> Generator[None]:
    """Suppress parse-time logs while re-reading profiles for a diagnostic."""
    token = _SILENT_PROFILE_READ.set(True)
    try:
        yield
    finally:
        _SILENT_PROFILE_READ.reset(token)


class _ProfileLoader(yaml.SafeLoader):
    """Keep the source position when a safe scalar constructor rejects its value."""

    def construct_object(self, node: yaml.Node, deep: bool = False) -> Any:
        try:
            return super().construct_object(node, deep)
        except (AttributeError, LookupError, TypeError, ValueError, OverflowError) as exc:
            raise ConstructorError(problem="Invalid YAML value", problem_mark=node.start_mark) from exc


def read_profile_mapping(text: str) -> dict[str, Any]:
    loader = _ProfileLoader(text)
    try:
        node = loader.get_single_node()
        data = loader.construct_document(node) if node is not None else None
        if not isinstance(data, dict):
            mark = node.start_mark if node is not None else loader.get_mark()
            raise ConstructorError(problem="Profile YAML must be a mapping", problem_mark=mark)
        return data
    finally:
        loader.dispose()


class ProfileLoadError(Exception):
    """Caller-facing diagnostics may contain raw fields. Only log a safe reason."""

    def __init__(self, message: str, *, field: str | None = None, log_reason: str | None = None) -> None:
        self.field = field
        self.log_reason = log_reason
        super().__init__(message)


@dataclass(frozen=True)
class ProfileFileIssue:
    # The toast uses language-neutral YAML coordinates, a schema field, or an OS error code.
    location: str
    reason: str


@dataclass
class ProfileDirScan[P]:
    loaded: list[tuple[Path, P]] = field(default_factory=list)
    invalid: dict[Path, ProfileFileIssue] = field(default_factory=dict)
    fingerprints: dict[Path, str | None] = field(default_factory=dict)
    directory_error: OSError | None = None
    directory: Path | None = None


def unreadable_notes(scan: ProfileDirScan[Any], *, basenames: bool = False) -> DisplaySequence | None:
    """Every reason the scan could not see a selector, or None when it saw everything.

    A file whose YAML does not parse leaves no profile behind, so a selector aimed
    at it reads exactly like a selector aimed at nothing.  A directory that cannot
    be listed hides every file inside it the same way, and ``invalid`` stays empty
    in that case — so the directory error has to be reported on its own.

    ``basenames`` reports the file name alone, for a summary with a length budget:
    a long absolute path spends that budget without telling two files apart.  The
    notes are still raw text — a POSIX name may carry a line break — so whatever
    renders them into one line keeps doing that.
    """
    notes = [f"{path.name if basenames else path} ({issue.reason})" for path, issue in sorted(scan.invalid.items())]
    error = scan.directory_error
    if error is not None:
        code = errno.errorcode.get(error.errno, type(error).__name__)
        if scan.directory is None:
            where = "<profile directory>"
        elif basenames:
            where = scan.directory.name or "<profile directory>"
        else:
            where = str(scan.directory)
        notes.append(f"{where} ({code}: {error.strerror or code})")
    return DisplaySequence(tuple(notes)) if notes else None


def unreadable_file_notes(invalid: Mapping[Path, ProfileFileIssue]) -> DisplaySequence | None:
    """One note per profile file the scan could not read, or None when they all loaded.

    Kept for callers that already hold only ``scan.invalid``; callers with the full
    scan should use :func:`unreadable_notes` so a directory error is not lost.
    """
    if not invalid:
        return None
    return DisplaySequence(tuple(f"{path} ({issue.reason})" for path, issue in sorted(invalid.items())))


def read_profile_bytes(path: Path) -> bytes:
    # A FIFO replacing a profile must never block the TUI's reload worker.
    def open_profile(name: str, flags: int) -> int:
        if sys.platform != "win32":
            flags |= os.O_NONBLOCK
        return os.open(name, flags)

    with open(path, "rb", opener=open_profile) as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise OSError("Not a regular profile file")
        return stream.read()


def profile_fingerprint(path: Path) -> str | None:
    try:
        return digest_bytes(read_profile_bytes(path))
    except OSError:
        return None


# The exact spelling matters when the filename supplies the model ID, even
# on a case-insensitive filesystem. Only successful parses can be reused.
type ProfileParseCache[P] = dict[str, tuple[str, P]]


def scan_profiles[P](
    directory: Path | None,
    parse: Callable[[Path, str], P],
    load_error: type[ProfileLoadError],
    *,
    skip_hidden: bool,
    tracked_paths: Iterable[Path] = (),
    cache: ProfileParseCache[P] | None = None,
) -> ProfileDirScan[P]:
    """Keep the fingerprint of the bytes parsed, including malformed documents.

    A genuinely absent directory is empty. A listing failure cannot establish
    deletion, including a failure after the filesystem returned some entries.
    An optional caller-owned cache is specific to one parser. Always read the
    current bytes (including rollback projections) before consulting it.
    """
    scan = ProfileDirScan[P](directory=directory)
    files = _PROFILE_FILES.get()
    paths: list[Path] = []
    if directory is not None:
        try:
            paths = files.iterdir(directory) if files else list(directory.iterdir())
        except FileNotFoundError as exc:
            try:
                directory.lstat()
            except FileNotFoundError:
                pass
            except OSError as stat_error:
                scan.directory_error = stat_error
                return scan
            else:
                scan.directory_error = exc
                return scan
        except OSError as exc:
            scan.directory_error = exc
            return scan

    # A host can own individual files without owning their containing directory.
    paths.extend(path for path in tracked_paths if path.parent != directory)
    for pattern in ("*.yaml", "*.yml"):
        for path in sorted(p for p in paths if p.match(pattern) and not (skip_hidden and p.name.startswith("."))):
            scan.fingerprints[path] = None
            try:
                raw = files.read_bytes(path, read_profile_bytes) if files else read_profile_bytes(path)
                fingerprint = digest_bytes(raw)
                scan.fingerprints[path] = fingerprint
                cached = cache.get(str(path)) if cache is not None else None
                if cached is not None and cached[0] == fingerprint:
                    profile = cached[1]
                else:
                    profile = parse(path, decode_bytes(raw, errors="strict"))
                    if cache is not None and fingerprint is not None:
                        cache[str(path)] = (fingerprint, profile)
            except (OSError, UnicodeError, RecursionError, OverflowError, load_error) as exc:
                if isinstance(exc, FileNotFoundError) and path.parent != directory:
                    # A tracked file, unlike a listed one, may already have been removed.
                    del scan.fingerprints[path]
                    continue
                # A YAML exception may echo credentials from the offending line.
                cause = exc.__cause__
                if isinstance(cause, yaml.MarkedYAMLError) and cause.problem_mark is not None:
                    mark = cause.problem_mark
                    issue = ProfileFileIssue(
                        f"YAML {mark.line + 1}:{mark.column + 1}",
                        f"Invalid YAML at line {mark.line + 1}, column {mark.column + 1}",
                    )
                elif isinstance(exc, ProfileLoadError) and exc.field:
                    issue = ProfileFileIssue(exc.field, exc.log_reason or f"Invalid or missing field {exc.field}")
                elif isinstance(exc, OSError):
                    code = errno.errorcode.get(exc.errno, type(exc).__name__)
                    issue = ProfileFileIssue(code, exc.strerror or code)
                elif isinstance(exc, UnicodeError):
                    issue = ProfileFileIssue("encoding", "Invalid document encoding")
                else:
                    issue = ProfileFileIssue("YAML", "Invalid YAML document")
                scan.invalid[path] = issue
            else:
                scan.loaded.append((path, profile))
    return scan


def is_filename_safe_profile_name(name: str) -> bool:
    """Return True when ``name`` can serve as a bare ``<name>.yaml`` stem.

    Every persistence path resolves a user profile as ``<name>.yaml`` under
    the profiles directory, so a name carrying separators, drive or root
    prefixes, ``.``/``..``, or NUL would escape that directory.  The
    resulting filename must also be legal on every platform a config
    directory can be shared with: Windows device names (``CON``, ``NUL``,
    ``COM1`` …), NTFS stream syntax (``foo:bar``), wildcard and control
    characters are rejected regardless of the current OS.
    """
    if not name or name != name.strip() or name in {".", ".."} or "\0" in name:
        return False
    posix_path = PurePath(name)
    windows_path = PureWindowsPath(name)
    if (
        posix_path.is_absolute()
        or windows_path.is_absolute()
        or windows_path.drive
        or posix_path.name != name
        or windows_path.name != name
    ):
        return False
    return not ntpath.isreserved(f"{name}.yaml")

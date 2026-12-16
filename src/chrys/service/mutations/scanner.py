# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""WorkspaceScanner — before/after directory comparison for shell commands.

Detects file changes by comparing directory state (mtime + size) before
and after shell command execution.  Supports filtering via:

1. A built-in set of well-known directories to skip (node_modules, .git, ...)
2. Caller-supplied gitignore rules (via ``pathspec.GitIgnoreSpec``)

**Scalability**: full-tree scanning is O(n) in files.  For large repos
(100K+ files), use :meth:`WorkspaceScanner.scan_paths` to scan only
specific files/directories identified by :class:`ShellMutationDetector`,
or set ``max_files`` to cap the walk.

Cross-platform: uses ``os.walk`` + ``os.lstat`` which work identically
on Windows, macOS, and Linux.  Path separators are normalized internally.
"""

from __future__ import annotations

import errno
import logging
import os
import stat
import time
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import PurePath

import pathspec

from chrys.service.mutations.types import MutationOp

logger = logging.getLogger(__name__)


def _raise_scan_error(error: OSError) -> None:
    """Only a missing entry is absence; discard scans with unreadable coverage."""
    if error.errno not in (errno.ENOENT, errno.ENOTDIR):
        raise error


# ---------------------------------------------------------------------------
# Default exclude directories — well-known generated / VCS / dependency dirs
# ---------------------------------------------------------------------------

DEFAULT_EXCLUDES: frozenset[str] = frozenset(
    {
        # Version control
        ".git",
        ".svn",
        ".hg",
        ".bzr",
        # JavaScript / Node
        "node_modules",
        "bower_components",
        ".next",
        ".nuxt",
        ".turbo",
        ".parcel-cache",
        # Python
        "__pycache__",
        ".venv",
        "venv",
        "env",
        ".eggs",
        "*.egg-info",  # handled via _matches_any_pattern
        ".tox",
        ".nox",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        ".pytype",
        "htmlcov",
        ".coverage",
        # Rust / Java / .NET
        "target",
        ".gradle",
        ".mvn",
        "bin",
        "obj",
        # Go / PHP
        "vendor",
        # Ruby
        ".bundle",
        # General build output
        "build",
        "dist",
        "out",
        # IDE / editor
        ".idea",
        ".vscode",
        ".vs",
        ".eclipse",
        # Caches
        ".cache",
        ".sass-cache",
        ".eslintcache",
        ".stylelintcache",
        # OS artifacts
        ".DS_Store",
        "Thumbs.db",
        # Containers / infra
        ".terraform",
        ".serverless",
    }
)


# ---------------------------------------------------------------------------
# Gitignore rule matcher (powered by pathspec)
# ---------------------------------------------------------------------------


class GitignoreFilter:
    """Gitignore-style path filter using ``pathspec.GitIgnoreSpec``.

    Supports the full gitignore specification including:

    - ``*.ext`` -- match by extension
    - ``dirname/`` -- match directories by name
    - ``path/to/file`` -- match specific relative paths
    - ``**/pattern`` -- match in any subdirectory
    - ``a/**/b`` -- match across directory levels
    - ``[charset]`` character ranges
    - ``!pattern`` -- negate a previous rule
    - ``#`` comments and blank lines are ignored
    """

    def __init__(self, rules: list[str] | None = None) -> None:
        self._spec = pathspec.GitIgnoreSpec.from_lines(rules or [])

    @classmethod
    def from_file(cls, path: str) -> GitignoreFilter:
        """Load rules from a ``.gitignore`` file."""
        try:
            with open(path, encoding="utf-8", errors="replace") as f:
                lines = f.read().splitlines()
        except OSError:
            return cls()
        return cls(lines)

    @classmethod
    def from_text(cls, text: str) -> GitignoreFilter:
        """Load rules from a gitignore-formatted string."""
        return cls(text.splitlines())

    def is_ignored(self, rel_path: str, *, is_dir: bool = False) -> bool:
        """Test whether a relative path should be ignored.

        Args:
            rel_path: Path relative to the scan root, using ``/`` separators.
            is_dir: Whether the path is a directory.

        Returns:
            True if the path matches an ignore rule (and is not negated).
        """
        # ``pathspec`` expects POSIX separators; ``PurePath.as_posix()`` is
        # platform-aware (converts ``\\`` on Windows, no-op on POSIX).
        rel_path = PurePath(rel_path).as_posix().strip("/")
        # pathspec needs trailing slash to identify directories
        if is_dir:
            rel_path = rel_path.rstrip("/") + "/"
        return self._spec.match_file(rel_path)


# ---------------------------------------------------------------------------
# File stat snapshot
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class FileStat:
    """Lightweight file stat for change detection."""

    mtime_ns: int
    size: int
    mode: int = 0
    link_target: str | None = None
    identity: tuple[int, int] | None = None


# ---------------------------------------------------------------------------
# Workspace scanner
# ---------------------------------------------------------------------------

# Safety cap: if the tree walk encounters more files than this,
# stop early and log a warning.  Prevents unbounded memory/time
# on giant monorepos.  Callers should prefer scan_paths() for
# targeted scanning when the command's targets are known.
_DEFAULT_MAX_FILES = 50_000


def _walk(root: str, max_depth: int, *, capture_links: bool = False) -> Iterator[tuple[str, str, list[str], list[str]]]:
    """Yield directories through max_depth, pruning before os.walk opens the next level."""
    if max_depth < 0:
        return
    prefix_len = len(root) if root.endswith(os.sep) else len(root) + 1
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False, onerror=_raise_scan_error):
        rel_dir = dirpath[prefix_len:]
        depth = rel_dir.count(os.sep) + 1 if rel_dir else 0
        if capture_links:
            # Directory links are in dirnames. Let the same lstat filter
            # distinguish them from real directories and surface I/O errors.
            filenames.extend(dirnames)
        if depth >= max_depth:
            dirnames.clear()
        yield dirpath, rel_dir, dirnames, filenames


class _ScanResult(dict[str, FileStat]):
    """Keep older file stats available for comparison without returning them as matches."""

    def __init__(self) -> None:
        super().__init__()
        self.filtered_out: dict[str, FileStat] = {}
        self.complete = True

    def copy(self) -> _ScanResult:
        snapshot = _ScanResult()
        snapshot.update(self)
        snapshot.filtered_out = self.filtered_out.copy()
        snapshot.complete = self.complete
        return snapshot


def _confirmed_absent(scan: dict[str, FileStat], path: str) -> bool:
    # Use only the captured observations. The filesystem may already have changed.
    if isinstance(scan, _ScanResult) and (not scan.complete or path in scan.filtered_out):
        return False
    return path not in scan


class WorkspaceScanner:
    """Detects file changes by comparing directory state before/after execution.

    Two scanning modes:

    1. **Full scan** (:meth:`scan`): walks the workspace tree.  Best for
       small-to-medium repos.  Capped by ``max_files`` to avoid runaway
       on giant trees.

    2. **Targeted scan** (:meth:`scan_paths`): stats only specific files
       or shallow directories.  O(targets) regardless of repo size.  Use
       this when :class:`ShellMutationDetector` identifies the likely
       targets.

    Typical usage::

        # Option A — targeted (preferred for large repos)
        targets = ShellMutationDetector.detect_targets(command, cwd)
        target_paths = [p for p, _ in targets]
        before = scanner.scan_paths(target_paths)
        # ... execute ...
        after = scanner.scan_paths(target_paths)

        # Option B — full workspace scan (small repos only)
        before = scanner.scan()
        # ... execute ...
        after = scanner.scan()

        changed = WorkspaceScanner.diff(before, after)
    """

    def __init__(
        self,
        root: str,
        *,
        excludes: frozenset[str] | None = None,
        gitignore: GitignoreFilter | None = None,
        max_depth: int = 10,
        max_files: int = _DEFAULT_MAX_FILES,
        exclude_roots: frozenset[str] | set[str] | None = None,
        deadline: float | None = None,
    ) -> None:
        """
        Args:
            root: Workspace root directory to scan.
            excludes: Directory / file names to skip. Defaults to
                :data:`DEFAULT_EXCLUDES`.
            gitignore: Optional gitignore filter for additional exclusion.
            max_depth: Maximum directory depth to walk (0 = root only).
            max_files: Limit on matching files. The same limit separately
                bounds older file stats retained for comparisons.
                Set to 0 for unlimited (not recommended for unknown repos).
        """
        self._root = os.path.normpath(os.path.abspath(root))
        self._excludes = excludes if excludes is not None else DEFAULT_EXCLUDES
        self._gitignore = gitignore
        self._max_depth = max_depth
        self._max_files = max_files
        self._exclude_roots = frozenset(
            os.path.normcase(os.path.realpath(os.path.abspath(path))) for path in (exclude_roots or ())
        )
        self._deadline = deadline

    def scan(self, *, since_ns: int = 0, stop_at_limit: bool = False) -> dict[str, FileStat]:
        """Walk the workspace and return ``{abs_path: stat}`` for every file.

        Skips directories in the exclude set, respects max_depth and
        max_files, and applies gitignore filtering.  Symlinks are not
        followed to avoid cycles.

        If the file count exceeds ``max_files``, the scan stops early
        and a warning is logged.  Use :meth:`scan_paths` for targeted
        scanning when this happens.

        Args:
            since_ns: Only include files with ``mtime_ns >= since_ns`` when
                nonzero. Older stats are retained for ``diff()`` even when
                both snapshots use a cutoff.
            stop_at_limit: Return an incomplete snapshot as soon as
                ``max_files`` matches are found. Use this when reaching the
                limit already proves overflow. Zero remains unlimited.
        """
        result = _ScanResult()
        cap = self._max_files

        for dirpath, rel_dir, dirnames, filenames in _walk(self._root, self._max_depth):
            if self._deadline is not None and time.monotonic() >= self._deadline:
                result.complete = False
                return result

            # Prune excluded directories (in-place to prevent os.walk descent)
            dirnames[:] = [
                d
                for d in dirnames
                if not self._is_excluded_dir(d, rel_dir + os.sep + d if rel_dir else d)
                and os.path.normcase(os.path.realpath(os.path.join(dirpath, d))) not in self._exclude_roots
            ]

            for fname in filenames:
                if self._deadline is not None and time.monotonic() >= self._deadline:
                    result.complete = False
                    return result
                if fname in self._excludes:
                    continue
                if self._gitignore and self._gitignore.is_ignored(rel_dir + os.sep + fname if rel_dir else fname):
                    continue
                fpath = os.path.join(dirpath, fname)
                entry = self._stat_file(fpath)
                if entry is None:
                    continue
                if since_ns and entry.mtime_ns < since_ns:
                    if not cap or len(result.filtered_out) < cap:
                        result.filtered_out[fpath] = entry
                        continue
                    if result.complete:
                        logger.warning("WorkspaceScanner: exceeded max_files cap (%d) for filtered files", cap)
                        result.complete = False
                elif cap and len(result) >= cap:
                    logger.warning(
                        "WorkspaceScanner: hit max_files cap (%d) — scan truncated. "
                        "Use scan_paths() for targeted scanning on large repos.",
                        cap,
                    )
                    result.complete = False
                    return result
                else:
                    result[fpath] = entry

                # Normally an exact fit still needs a look ahead to prove completeness.
                if (stop_at_limit or not result.complete) and cap and len(result) >= cap:
                    result.complete = False
                    return result

        return result

    def scan_paths(
        self, paths: list[str], *, shallow_depth: int = 1, capture_links: bool = False
    ) -> dict[str, FileStat]:
        """Stat specific files or shallow-scan specific directories.

        Unlike :meth:`scan`, this does NOT walk the full workspace tree.
        It only examines the given *paths*:

        - If a path is a file, stat it directly.
        - If a path is a directory, walk it up to *shallow_depth* levels.
        - If a path doesn't exist, skip it (it may be a deletion target).

        This is O(len(paths)) for files, making it safe for any repo size.

        Args:
            paths: Absolute or relative paths to scan. Relative paths
                are resolved against the scanner's root.
            shallow_depth: When a path is a directory, how many levels
                deep to walk (1 = immediate children only, 0 skips
                directory contents). Explicit files are always checked.
            capture_links: Record link entries themselves for shell backups.
                The caller resolves any initial directory aliases before scanning.

        Returns:
            ``{abs_path: stat}`` for regular files and any requested link entries.
        """
        result: dict[str, FileStat] = {}

        for raw_path in paths:
            abs_path = os.path.normpath(raw_path if os.path.isabs(raw_path) else os.path.join(self._root, raw_path))

            try:
                entry = os.lstat(abs_path)
            except ValueError:
                # An embedded NUL is invalid, not an unreadable live endpoint.
                continue
            except OSError as exc:
                _raise_scan_error(exc)
                continue
            if stat.S_ISLNK(entry.st_mode) and not capture_links:
                # Preserve explicit directory aliases as scan roots. A file
                # link is still excluded by _stat_file; nested directory
                # links remain excluded by walk(followlinks=False).
                try:
                    entry = os.stat(abs_path)
                except OSError as exc:
                    _raise_scan_error(exc)
                    continue
            if stat.S_ISREG(entry.st_mode) or (capture_links and stat.S_ISLNK(entry.st_mode)):
                fs = self._stat_file(abs_path, capture_links=capture_links)
                if fs is not None:
                    result[abs_path] = fs

            elif stat.S_ISDIR(entry.st_mode):
                for dirpath, _, dirnames, filenames in _walk(abs_path, shallow_depth - 1, capture_links=capture_links):
                    # Still respect excludes within the shallow walk
                    dirnames[:] = [d for d in dirnames if d not in self._excludes]
                    for fname in filenames:
                        if fname in self._excludes:
                            continue
                        fpath = os.path.join(dirpath, fname)
                        fs = self._stat_file(fpath, capture_links=capture_links)
                        if fs is not None:
                            result[fpath] = fs

            # else: path doesn't exist — skip (may be a deletion target)

        return result

    @staticmethod
    def _stat_file(fpath: str, *, capture_links: bool = False) -> FileStat | None:
        """Stat a regular file or an opted-in link without following it."""
        try:
            st = os.lstat(fpath)
            link = capture_links and stat.S_ISLNK(st.st_mode)
            if not link and not stat.S_ISREG(st.st_mode):
                return None
            return FileStat(
                mtime_ns=st.st_mtime_ns,
                size=st.st_size,
                mode=stat.S_IMODE(st.st_mode),
                link_target=os.readlink(fpath) if link else None,
                identity=(st.st_dev, st.st_ino) if capture_links else None,
            )
        except OSError as exc:
            _raise_scan_error(exc)
            return None

    def _is_excluded_dir(self, dirname: str, rel_path: str) -> bool:
        """Check if a directory should be skipped."""
        # Exact name match (e.g. ".git", "node_modules")
        if dirname in self._excludes:
            return True
        # Pattern match for entries like "*.egg-info"
        if any(dirname.endswith(pat.removeprefix("*")) for pat in self._excludes if pat.startswith("*")):
            return True
        # Gitignore check — ``is_ignored`` normalises separators internally.
        return bool(self._gitignore and self._gitignore.is_ignored(rel_path, is_dir=True))

    @staticmethod
    def diff(
        before: dict[str, FileStat],
        after: dict[str, FileStat],
    ) -> list[tuple[str, MutationOp]]:
        """Compare two scan results and return detected changes.

        Returns a list of ``(abs_path, operation)`` tuples:

        - Files in *after* confirmed absent from *before* -> ``CREATE``
        - Files in *before* confirmed absent from *after* -> ``DELETE``
        - Files in both with changed mtime, size or mode -> ``MODIFY``

        The before scan includes older stats for comparison. The after
        cutoff selects which present files can produce CREATE or MODIFY.
        A scan that ran out of time or space cannot establish absence.
        Use the original snapshots or their ``.copy()`` results. Converting
        to plain dicts discards metadata and implies complete coverage.

        Note: MOVE is not directly detectable from stat comparison.
        A move appears as ``DELETE`` + ``CREATE``.  Higher-level logic
        can correlate these using content hashes if needed.
        """
        changes: list[tuple[str, MutationOp]] = []
        baseline = before
        if isinstance(before, _ScanResult) and before.filtered_out:
            baseline = before.filtered_out | before

        for path, after_stat in after.items():
            before_stat = baseline.get(path)
            if before_stat is None:
                if _confirmed_absent(before, path):
                    changes.append((path, MutationOp.CREATE))
            elif (
                before_stat.mtime_ns != after_stat.mtime_ns
                or before_stat.size != after_stat.size
                or before_stat.mode != after_stat.mode
                or before_stat.link_target != after_stat.link_target
                or before_stat.identity != after_stat.identity
            ):
                changes.append((path, MutationOp.MODIFY))

        changes.extend((path, MutationOp.DELETE) for path in baseline if _confirmed_absent(after, path))

        return changes

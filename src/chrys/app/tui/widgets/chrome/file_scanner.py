# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Async working directory path discovery and fuzzy filtering.

The scanner supports million-scale workspaces by streaming subprocess sources
to bounded file budgets and returning explicit truncation metadata instead of
silently stopping.  CPU-heavy fallback walking and file-to-directory suggestion
materialization must stay off the Textual event loop when called from the TUI
warmup path.  Keep ``--sort path`` unless a measured change intentionally
updates empty-query ordering expectations.
"""

from __future__ import annotations

import asyncio
import ntpath
import os
import unicodedata
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from typing import Literal

from chrys.foundation.platform import get_platform
from chrys.foundation.platform.process import (
    MissingWorkingDirectoryError,
    decode_subprocess_output,
    managed_subprocess,
)
from chrys.foundation.vendor import find_rg

WorkdirPathKind = Literal["file", "directory"]
WorkdirPathOrdering = Literal["path-sorted", "discovery"]

DEFAULT_FILE_DISCOVERY_BUDGET = 1_000_000
DEFAULT_SUGGESTION_BUDGET = 2_000_000


@dataclass(frozen=True, slots=True)
class WorkdirPathSuggestion:
    """A referenceable working directory path shown in the ``@`` suggestion menu."""

    path: str
    kind: WorkdirPathKind


@dataclass(frozen=True, slots=True)
class WorkdirPathScanResult:
    """Working directory path suggestions plus scan budget/truncation metadata."""

    root: str
    paths: list[WorkdirPathSuggestion]
    file_count: int
    suggestion_count: int
    truncated: bool
    file_budget: int
    suggestion_budget: int
    source_truncations: dict[str, bool] = field(default_factory=dict)
    ordering: WorkdirPathOrdering = "path-sorted"

    @classmethod
    def from_suggestions(
        cls,
        *,
        root: str,
        paths: list[WorkdirPathSuggestion],
        file_budget: int | None = None,
        suggestion_budget: int | None = None,
        truncated: bool = False,
        source_truncations: dict[str, bool] | None = None,
        ordering: WorkdirPathOrdering = "path-sorted",
    ) -> WorkdirPathScanResult:
        """Wrap a prebuilt suggestion list in scan-result metadata."""
        file_count = sum(1 for path in paths if path.kind == "file")
        suggestion_count = len(paths)
        return cls(
            root=root,
            paths=paths,
            file_count=file_count,
            suggestion_count=suggestion_count,
            truncated=truncated,
            file_budget=file_budget if file_budget is not None else file_count,
            suggestion_budget=suggestion_budget if suggestion_budget is not None else suggestion_count,
            source_truncations=dict(source_truncations or {}),
            ordering=ordering,
        )


@dataclass(frozen=True, slots=True)
class _PathSourceResult:
    """Bounded file paths from one discovery source."""

    paths: list[str]
    truncated: bool = False


@dataclass(frozen=True, slots=True)
class _SuggestionBuildResult:
    """Bounded file/directory suggestions derived from file paths."""

    suggestions: list[WorkdirPathSuggestion]
    truncated: bool = False


@dataclass(frozen=True, slots=True)
class _IgnoredVisibleProbe:
    """Ignored visible files read under the supplemental source cap.

    ``paths`` holds only paths that pass the visibility filters, so a caller can
    ask for a smaller budget after the probe finished without re-running git.
    ``lines_after_last`` counts rejected rows that followed the last kept path
    and ``more_lines`` reports output that continued past the read cap; together
    they reproduce the truncation a budget-bound read would have reported.
    """

    paths: list[str]
    lines_after_last: int = 0
    more_lines: bool = False


@dataclass(frozen=True, slots=True)
class _PathProbes:
    """Results of every bounded discovery probe, gathered concurrently."""

    rg: _PathSourceResult
    git_cached: _PathSourceResult
    dot_entries: _PathSourceResult
    ignored_visible: _IgnoredVisibleProbe
    ignored_dot: _IgnoredVisibleProbe


_NON_REFERENCEABLE_FILE_EXTENSIONS: frozenset[str] = frozenset(
    {
        ".7z",
        ".a",
        ".app",
        ".avi",
        ".bin",
        ".bz2",
        ".class",
        ".db",
        ".db3",
        ".dll",
        ".dmg",
        ".dylib",
        ".ear",
        ".eot",
        ".exe",
        ".feather",
        ".gz",
        ".jar",
        ".mov",
        ".mp3",
        ".mp4",
        ".npy",
        ".npz",
        ".o",
        ".obj",
        ".otf",
        ".parquet",
        ".pickle",
        ".pkl",
        ".pyc",
        ".pyd",
        ".rar",
        ".so",
        ".sqlite",
        ".sqlite3",
        ".tar",
        ".tgz",
        ".ttf",
        ".war",
        ".wasm",
        ".webm",
        ".whl",
        ".woff",
        ".woff2",
        ".xz",
        ".zip",
    }
)
_MAX_SUPPLEMENTAL_IGNORED_FILES = 5000
_READ_CHUNK_BYTES = 65536
_NOISE_TOPLEVEL_DIRS: frozenset[str] = frozenset(
    {
        ".venv",
        "__pycache__",
        "build",
        "coverage",
        "dist",
        "htmlcov",
        "node_modules",
        "venv",
    }
)
# Ignored dot directories that hold tool state, caches or build output, at any
# depth; a dot directory whose name ends in ``cache`` counts too.
_IGNORED_DOT_NOISE_DIRS: frozenset[str] = frozenset(
    {
        ".angular",
        ".bloop",
        ".bsp",
        ".build",
        ".dart_tool",
        ".direnv",
        ".docusaurus",
        ".eggs",
        ".expo",
        ".gradle",
        ".history",
        ".hypothesis",
        ".idea",
        ".ipynb_checkpoints",
        ".metals",
        ".next",
        ".npm",
        ".nox",
        ".nuxt",
        ".nyc_output",
        ".output",
        ".pnpm-store",
        ".serverless",
        ".settings",
        ".stack-work",
        ".svelte-kit",
        ".terraform",
        ".tox",
        ".turbo",
        ".vercel",
        ".vs",
        ".yarn",
    }
)
# Ignored dot directories that usually hold credentials stay out of ``@``: secret
# stores, and the tool homes that keep tokens in plain files (``.codex/auth.json``,
# ``.config/gh/hosts.yml``, ``.cargo/credentials.toml``).
_CREDENTIAL_DOT_DIRS: frozenset[str] = frozenset(
    {
        ".android",
        ".aws",
        ".azure",
        ".cargo",
        ".codex",
        ".config",
        ".credentials",
        ".docker",
        ".gem",
        ".gnupg",
        ".kube",
        ".local",
        ".m2",
        ".minikube",
        ".oci",
        ".password-store",
        ".pki",
        ".secret",
        ".secrets",
        ".ssh",
        ".subversion",
        ".terraform.d",
    }
)
# Every path with a dot segment: a dotfile, or anything under a dot directory, at any depth.
_DOT_PATH_PATHSPECS: tuple[str, ...] = (":(glob)**/.*", ":(glob)**/.*/**")
_PLATFORM = get_platform()


def _rg_path() -> str:
    """Best-effort rg path: vendored copy → PATH."""
    return find_rg() or "rg"


async def scan_workdir_paths(
    root: str,
    max_paths: int | None = None,
    *,
    file_budget: int = DEFAULT_FILE_DISCOVERY_BUDGET,
    suggestion_budget: int = DEFAULT_SUGGESTION_BUDGET,
) -> WorkdirPathScanResult:
    """Return relative file and directory paths from *root* with scan metadata.

    Strategy:
    1. ``rg --files`` — fast, .gitignore-aware, lists all non-hidden files
       on the filesystem (tracked AND untracked).
    2. ``git ls-files --cached`` — complements ripgrep with tracked files
       it omits because they are hidden or ignored by Git, ``.ignore``,
       ``.rgignore``, or ripgrep-specific configuration.
    3. ``git ls-files`` — tracked + untracked-but-not-ignored files so that
       newly created files aren't silently dropped.
    4. ``os.walk`` — plain directory walk (no ignore rules, skips dotfiles).

    Ignored files are appended by two supplemental passes so user-owned
    private docs remain referenceable: ``drafts/notes.md`` from one, and
    ``.scratch/spec.md`` or ``docs/.notes/plan.md`` (under a dot directory)
    from the other, each under its own cap.  Both reject high-noise
    directories and non-referenceable file extensions; the dot pass also
    rejects tool-state, cache and credential directories and ignored
    dotfiles such as ``.env``.

    Directory suggestions are derived from the final file list.  That means
    folders inherit the exact same ignore/noise behavior as files: empty
    folders and folders containing only non-referenceable files are omitted.
    Directory paths include a trailing slash and the repo root is not included.
    The file discovery budget is counted before these derived directories are
    added; ``suggestion_budget`` bounds the combined file plus directory rows.

    Every source is started before the first result is awaited — see
    :func:`_run_probes` — so a cold scan costs the longest probe instead of
    their sum.  The merge below applies the exact same priority order, budget
    and de-duplication rules as a serial scan, so the visible path set is
    unchanged; each probe can therefore read at most ``file_budget`` rows
    without losing a path that the merge could still have placed.

    Dot files/folders (e.g. ``.github/``, ``.claude/``, ``docs/.scratch/``) are
    handled by a supplementary pass — see :func:`_scan_dot_entries` — and
    appended to the primary result with de-duplication.  This is layered on top
    rather than folded into the primary commands because:

    - ``rg --files --hidden`` also pulls in ``.git/`` (rg's default
      gitignore-aware mode does not drop ``.git/``; confirmed locally),
      so it would need a separate ``--glob '!.git'`` anyway.
    - The ``git ls-files`` tier already includes dot entries, so it's
      untouched; the dedup keeps the output stable regardless of which
      tier produced the primary list.
    """
    if max_paths is not None:
        file_budget = max_paths
        suggestion_budget = max_paths
    file_budget = max(0, file_budget)
    suggestion_budget = max(0, suggestion_budget)
    if not os.path.isdir(root):
        return WorkdirPathScanResult(
            root=root,
            paths=[],
            file_count=0,
            suggestion_count=0,
            truncated=False,
            file_budget=file_budget,
            suggestion_budget=suggestion_budget,
            source_truncations={},
        )
    primary: list[str] = []
    source_truncations: dict[str, bool] = {}
    ordering: WorkdirPathOrdering = "path-sorted"
    rg_truncated = False

    probes = await _run_probes(root, file_budget=file_budget)

    # Try ripgrep. ``--path-separator /`` forces POSIX separators on Windows
    # so downstream fuzzy matching and string compares behave identically
    # across platforms.
    if probes.rg.paths:
        primary = probes.rg.paths
        rg_truncated = probes.rg.truncated
        if rg_truncated:
            source_truncations["rg"] = True

    # Try git ls-files (tracked + untracked-but-not-ignored)
    if not primary:
        git_result = await _scan_git_files(root, file_budget)
        if git_result.paths:
            primary = git_result.paths
            if git_result.truncated:
                source_truncations["git_files"] = True

    # Fallback: os.walk
    if not primary:
        walk_result = await asyncio.to_thread(_scan_os_walk_files, root, file_budget)
        primary = walk_result.paths
        ordering = "discovery"
        if walk_result.truncated:
            source_truncations["os_walk"] = True

    seen = set(primary)
    # Add tracked files that ripgrep can omit when a path is hidden or ignored.
    if (
        probes.rg.paths
        and file_budget > 0
        and not (rg_truncated and len(primary) >= file_budget)
        and (
            _append_unique_paths(primary, seen, probes.git_cached.paths, file_budget=file_budget)
            or probes.git_cached.truncated
        )
    ):
        source_truncations["git_cached"] = True

    # Append supplemental paths. Dedup preserves primary order and keeps
    # lower-priority hidden/ignored entries after the normal working directory files.
    if file_budget > 0 and (
        _append_unique_paths(primary, seen, probes.dot_entries.paths, file_budget=file_budget)
        or probes.dot_entries.truncated
    ):
        source_truncations["dot_entries"] = True

    # Ignored files under dot directories come last, from a probe with its own
    # cap: a large ignored dot directory never crowds out ignored visible docs.
    for key, probe in (("ignored_visible", probes.ignored_visible), ("ignored_dot", probes.ignored_dot)):
        if _append_ignored_files(primary, seen, probe, file_budget=file_budget):
            source_truncations[key] = True

    # Drop duplicate source listings before the builder allocates its own
    # set including parent directories. The loop still holds the last probe.
    del seen, probes, probe
    suggestions = await asyncio.to_thread(_workdir_path_suggestions, primary, suggestion_budget=suggestion_budget)
    if suggestions.truncated:
        source_truncations["suggestions"] = True
    return WorkdirPathScanResult(
        root=root,
        paths=suggestions.suggestions,
        file_count=len(primary),
        suggestion_count=len(suggestions.suggestions),
        truncated=any(source_truncations.values()),
        file_budget=file_budget,
        suggestion_budget=suggestion_budget,
        source_truncations=source_truncations,
        ordering=ordering,
    )


def _append_ignored_files(paths: list[str], seen: set[str], probe: _IgnoredVisibleProbe, *, file_budget: int) -> bool:
    """Append an ignored-file probe's paths within the remaining budget and report what it left out."""
    if len(paths) < file_budget:
        selected = _select_ignored_visible_files(probe, file_budget - len(paths))
        appended_short = _append_unique_paths(paths, seen, selected.paths, file_budget=file_budget)
        return selected.truncated or appended_short
    if file_budget > 0:
        selected = _select_ignored_visible_files(probe, 1)
        return selected.truncated or any(path not in seen for path in selected.paths)
    return False


def _append_unique_paths(paths: list[str], seen: set[str], candidates: list[str], *, file_budget: int) -> bool:
    """Append unseen candidates up to *file_budget* and report dropped unique paths."""
    for path in candidates:
        if path in seen:
            continue
        if len(paths) >= file_budget:
            return True
        seen.add(path)
        paths.append(path)
    return False


async def _run_probes(root: str, *, file_budget: int) -> _PathProbes:
    """Start every discovery probe at once and return their bounded results.

    ``file_budget`` bounds each probe's rows: no source can contribute more rows
    to the merged list than the budget, so a bounded read there cannot drop a
    path the merge would still have placed.  Probes are independent — one that
    fails or returns nothing leaves the others untouched — and a failure
    propagates only after all of them finished, exactly like the serial scan it
    replaces.
    """
    empty = _PathSourceResult([])
    if file_budget <= 0:
        nothing = _IgnoredVisibleProbe([])
        return _PathProbes(rg=empty, git_cached=empty, dot_entries=empty, ignored_visible=nothing, ignored_dot=nothing)
    dot_entries = _top_level_dot_entries(root)
    results = await asyncio.gather(
        _scan_rg_files(root, file_budget),
        _scan_git_ls_files(root, "--cached", max_files=file_budget),
        _probe_ignored_visible_files(root),
        _probe_ignored_dot_files(root),
        _scan_dot_entries(root, dot_entries, max_files=file_budget),
        return_exceptions=True,
    )
    rg, git_cached, ignored_visible, ignored_dot, dot = results
    return _PathProbes(
        rg=_probe_or_raise(rg),
        git_cached=_probe_or_raise(git_cached),
        dot_entries=_probe_or_raise(dot),
        ignored_visible=_probe_or_raise(ignored_visible),
        ignored_dot=_probe_or_raise(ignored_dot),
    )


def _probe_or_raise[T](result: T | BaseException) -> T:
    """Return a gathered probe result, re-raising the failure it reported."""
    if isinstance(result, BaseException):
        raise result
    return result


def _workdir_path_suggestions(
    paths: list[str],
    *,
    suggestion_budget: int | None = None,
    max_paths: int | None = None,
) -> _SuggestionBuildResult:
    """Return file suggestions plus parent-directory suggestions in input order.

    A previously emitted directory already has all its ancestors in the
    list. Reuse this prefix between files and siblings, even across sources.
    """
    if suggestion_budget is None:
        suggestion_budget = max_paths if max_paths is not None else DEFAULT_SUGGESTION_BUDGET
    suggestion_budget = max(0, suggestion_budget)
    if suggestion_budget <= 0:
        return _SuggestionBuildResult([], truncated=bool(paths))
    suggestions: list[WorkdirPathSuggestion] = []
    seen: set[str] = set()
    previous_directory = ""

    for raw_index, raw_path in enumerate(paths):
        path = raw_path.strip("/")
        if not path:
            continue
        # Ancestors come from the separator-joined path, the file row keeps its
        # original spelling; both must match the pre-reuse output byte for byte.
        directory_source = "/".join(part for part in path.split("/") if part) if "//" in path else path
        # Most files share a directory or its parent. Limit lookups
        # from the end so an unrelated deep path still stops at the budget.
        cut = directory_source.rfind("/") + 1
        directory = directory_source[:cut]
        if cut and directory not in seen:
            cut = directory_source.rfind("/", 0, cut - 1) + 1
            if cut and directory_source[:cut] not in seen:
                # Sorted paths can descend several levels in one step.
                cut = len(previous_directory) if directory_source.startswith(previous_directory) else 0
        previous_directory = directory
        while (separator := directory_source.find("/", cut)) >= 0:
            cut = separator + 1
            directory = directory_source[:cut]
            if directory in seen:
                continue
            seen.add(directory)
            suggestions.append(WorkdirPathSuggestion(path=directory, kind="directory"))
            if len(suggestions) >= suggestion_budget:
                return _SuggestionBuildResult(suggestions, truncated=True)
        if path not in seen:
            seen.add(path)
            suggestions.append(WorkdirPathSuggestion(path=path, kind="file"))
            if len(suggestions) >= suggestion_budget:
                return _SuggestionBuildResult(suggestions, truncated=raw_index < len(paths) - 1)
    return _SuggestionBuildResult(suggestions)


async def _scan_rg_files(root: str, max_files: int) -> _PathSourceResult:
    """Return non-hidden ripgrep file paths from *root*."""
    if max_files <= 0:
        return _PathSourceResult([], truncated=False)
    try:
        async with managed_subprocess(
            _rg_path(),
            "--files",
            "--sort",
            "path",
            "--path-separator",
            "/",
            cwd=root,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        ) as proc:
            result = await _read_limited_stdout_lines(proc, max_files)
            if result.truncated or proc.returncode == 0:
                return result
    except FileNotFoundError, NotADirectoryError, MissingWorkingDirectoryError:
        pass
    return _PathSourceResult([])


async def _scan_git_files(root: str, max_files: int) -> _PathSourceResult:
    """Return tracked plus untracked-but-not-ignored git files from *root*."""
    return await _scan_git_ls_files(
        root,
        "--cached",
        "--others",
        "--exclude-standard",
        max_files=max_files,
    )


async def _read_git_ls_files(root: str, *args: str, max_files: int) -> _PathSourceResult | None:
    """Return bounded ``git ls-files`` output for *args*, or None when git could not answer."""
    if max_files <= 0:
        return _PathSourceResult([])
    try:
        async with managed_subprocess(
            "git",
            "-c",
            "core.quotePath=false",
            "ls-files",
            *args,
            cwd=root,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        ) as proc:
            result = await _read_limited_stdout_lines(proc, max_files)
            if result.truncated or proc.returncode == 0:
                return result
    except FileNotFoundError, NotADirectoryError, MissingWorkingDirectoryError:
        return None
    return None


async def _scan_git_ls_files(root: str, *args: str, max_files: int) -> _PathSourceResult:
    """Return bounded ``git ls-files`` output for *args*."""
    result = await _read_git_ls_files(root, *args, max_files=max_files)
    if result is None:
        return _PathSourceResult([])
    return result


def _scan_os_walk_files(root: str, max_files: int) -> _PathSourceResult:
    """Return a bounded plain directory walk of visible files."""
    if max_files <= 0:
        return _PathSourceResult([])
    paths: list[str] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [
            dirname for dirname in dirnames if not dirname.startswith(".") and _is_referenceable_walk_name(dirname)
        ]
        for fname in filenames:
            if fname.startswith(".") or not _is_referenceable_walk_name(fname):
                continue
            rel = _walk_relative_path(root, dirpath, fname)
            if len(paths) >= max_files:
                return _PathSourceResult(paths, truncated=True)
            paths.append(rel)
    return _PathSourceResult(paths)


def _top_level_dot_entries(root: str) -> list[str]:
    """Return the sorted top-level dot entries that can hold referenceable files."""
    try:
        return sorted(entry for entry in os.listdir(root) if entry.startswith(".") and entry != ".git")
    except OSError:
        return []


async def _scan_dot_entries(root: str, dot_entries: list[str], max_files: int) -> _PathSourceResult:
    """Return bounded files on a dot path at any depth, walking the top-level *dot_entries* when git cannot answer.

    Ripgrep skips hidden paths, so git lists the tracked and the untracked,
    not ignored ones: ``.github/ci.yml`` as well as ``docs/.scratch/spec.md``.
    """
    if max_files <= 0:
        return _PathSourceResult([])

    result = await _read_git_ls_files(
        root,
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
        *_DOT_PATH_PATHSPECS,
        max_files=max_files,
    )
    if result is not None:
        return result
    if not dot_entries:
        return _PathSourceResult([])
    walked: list[str] = []
    truncated = await asyncio.to_thread(
        _append_unseen_dot_entries_from_walk,
        root,
        dot_entries,
        walked,
        set(),
        file_budget=max_files,
    )
    return _PathSourceResult(walked, truncated=truncated)


def _append_unseen_dot_entries_from_walk(
    root: str,
    dot_entries: list[str],
    paths: list[str],
    seen: set[str],
    *,
    file_budget: int,
) -> bool:
    """Append unseen dot-entry fallback walk paths and report omitted unseen paths."""
    for entry in dot_entries:
        full = os.path.join(root, entry)
        if os.path.isfile(full):
            if entry in seen:
                continue
            if len(paths) >= file_budget:
                return True
            seen.add(entry)
            paths.append(entry)
            continue
        if not os.path.isdir(full):
            continue
        for dirpath, dirnames, filenames in os.walk(full):
            dirnames[:] = [dirname for dirname in dirnames if _is_referenceable_walk_name(dirname)]
            for fname in filenames:
                if not _is_referenceable_walk_name(fname):
                    continue
                rel = _walk_relative_path(root, dirpath, fname)
                if rel in seen:
                    continue
                if len(paths) >= file_budget:
                    return True
                seen.add(rel)
                paths.append(rel)
    return False


def _is_referenceable_walk_name(name: str) -> bool:
    """Return whether *name* can be referenced as a filesystem component on this platform."""
    return not (_PLATFORM.is_windows and ntpath.isreserved(name))


def _walk_relative_path(root: str, dirpath: str, filename: str) -> str:
    """Return an ``os.walk`` file path relative to *root* without resolving device names.

    ``os.walk`` preserves its root spelling as the lexical prefix of every
    yielded directory.  Slicing that prefix avoids ``os.path.relpath`` and its
    Windows ``GetFullPathName`` normalization, which rewrites reserved final
    components such as ``nul`` into the ``\\\\.\\nul`` device mount.
    """
    full_path = os.path.join(dirpath, filename)
    return full_path[len(root) :].lstrip(os.sep).replace(os.sep, "/")


async def _probe_ignored_visible_files(root: str) -> _IgnoredVisibleProbe:
    """Read gitignored files on no dot path, such as ``drafts/notes.md``, under the supplemental source cap."""
    exclude_pathspecs = [":(exclude).*", *(f":(exclude){entry}" for entry in sorted(_NOISE_TOPLEVEL_DIRS))]
    return await _probe_ignored_files(root, exclude_pathspecs, _include_ignored_visible_path)


async def _probe_ignored_dot_files(root: str) -> _IgnoredVisibleProbe:
    """Read gitignored files under dot directories, such as ``.scratch/spec.md``, under a cap of their own.

    Tool-state, cache and credential directories are left out, and so are
    ignored dotfiles (``.env``): see :func:`_include_ignored_dot_path`.  Git
    names an ignored directory without entering it (``--directory``), so an
    ignored ``.venv`` or ``node_modules/.pnpm`` costs one row instead of a walk
    of every file in it: an exclude pathspec only filters what git already
    walked.  The directories ``@`` offers are then walked here, skipping denied
    directories and nested repositories as git does.
    """
    entries, more = await _read_ignored_dot_listing(root)
    if not entries:
        return _IgnoredVisibleProbe([])
    return await asyncio.to_thread(_read_ignored_dot_entries, root, entries, more)


async def _read_ignored_dot_listing(root: str) -> tuple[list[str], bool]:
    """Return git's ignored entries on dot paths, up to the supplemental cap, and whether more followed.

    Git can name a directory and also the ignored files inside it (an ignore
    rule such as ``*.md`` and a folder holding only such files).  Its output is
    sorted, so a directory comes before its contents: those are left to the
    directory's walk and take no row of their own.  Entries on a denied
    directory take none either, so a folder git cannot collapse (one holding a
    tracked ``.gitignore``) never spends the cap.
    """
    entries: list[str] = []
    directories: set[str] = set()
    try:
        async with managed_subprocess(
            "git",
            "-c",
            "core.quotePath=false",
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "--",
            *_DOT_PATH_PATHSPECS,
            cwd=root,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        ) as proc:
            if proc.stdout is None:
                await proc.wait()
                return [], False
            reader = _ChunkedLineReader(proc.stdout)
            while line := await reader.line():
                entry = decode_subprocess_output(line).rstrip("\r\n")
                if any(entry[: index + 1] in directories for index, char in enumerate(entry[:-1]) if char == "/"):
                    continue
                if not _offers_ignored_dot_entry(entry):
                    continue
                if len(entries) >= _MAX_SUPPLEMENTAL_IGNORED_FILES:
                    return entries, True
                entries.append(entry)
                if entry.endswith("/"):
                    directories.add(entry)
            await proc.wait()
            return entries, False
    except FileNotFoundError, NotADirectoryError, MissingWorkingDirectoryError:
        return [], False


def _read_ignored_dot_entries(root: str, entries: list[str], more: bool) -> _IgnoredVisibleProbe:
    """Keep the offered files under git's ignored dot *entries*, counting rows as :func:`_probe_ignored_files` does."""
    paths: list[str] = []
    rows_after_last = 0
    for rows, path in enumerate(_iter_ignored_dot_files(root, entries)):
        if rows >= _MAX_SUPPLEMENTAL_IGNORED_FILES:
            return _IgnoredVisibleProbe(paths, lines_after_last=rows_after_last, more_lines=True)
        if _include_ignored_dot_path(path) and not _has_non_referenceable_file_extension(path):
            paths.append(path)
            rows_after_last = 0
        else:
            rows_after_last += 1
    return _IgnoredVisibleProbe(paths, lines_after_last=rows_after_last, more_lines=more)


def _iter_ignored_dot_files(root: str, entries: list[str]) -> Iterator[str]:
    """Yield the files git's ignored *entries* name, walking each directory entry in git's path order."""
    for entry in entries:
        if not entry.endswith("/"):
            yield entry
            continue
        top = os.path.join(root, entry.rstrip("/"))
        if not os.path.lexists(os.path.join(top, ".git")):
            yield from _iter_sorted_walk(root, top)


def _iter_sorted_walk(root: str, directory: str) -> Iterator[str]:
    """Yield the files under *directory* relative to *root*, in the order ``git ls-files`` sorts their paths.

    Each directory's contents come where its path sorts (``a/plan.md`` before
    ``b.md``), so a cap on the rows read keeps the same paths a git listing
    would.  Denied directories and nested repositories are not entered; as in
    git's listing, a symbolic link or junction is a row of its own.
    """
    try:
        with os.scandir(directory) as scan:
            children = [
                (child.name, child.is_dir(follow_symlinks=False) and not child.is_junction())
                for child in scan
                if _is_referenceable_walk_name(child.name)
            ]
    except OSError:
        return
    for name, is_directory in sorted(children, key=lambda child: f"{child[0]}/" if child[1] else child[0]):
        if not is_directory:
            yield _walk_relative_path(root, directory, name)
            continue
        path = os.path.join(directory, name)
        if not _is_denied_dot_scan_directory(name) and not os.path.lexists(os.path.join(path, ".git")):
            yield from _iter_sorted_walk(root, path)


async def _probe_ignored_files(root: str, pathspecs: list[str], include: Callable[[str], bool]) -> _IgnoredVisibleProbe:
    """Read the gitignored files *pathspecs* select once, keeping those *include* accepts.

    The budget a caller wants is only known after the primary list exists, so the
    probe keeps the filtered rows plus the two trail facts a budget-bound read
    would have used to decide truncation — see
    :func:`_select_ignored_visible_files`.
    """
    paths: list[str] = []
    lines_read = 0
    lines_after_last = 0
    try:
        async with managed_subprocess(
            "git",
            "-c",
            "core.quotePath=false",
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--",
            *pathspecs,
            cwd=root,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        ) as proc:
            if proc.stdout is None:
                await proc.wait()
                return _IgnoredVisibleProbe([])
            reader = _ChunkedLineReader(proc.stdout)
            while lines_read < _MAX_SUPPLEMENTAL_IGNORED_FILES:
                line = await reader.line()
                if not line:
                    await proc.wait()
                    return _IgnoredVisibleProbe(paths, lines_after_last=lines_after_last)
                lines_read += 1
                path = decode_subprocess_output(line).rstrip("\r\n")
                if include(path) and not _has_non_referenceable_file_extension(path):
                    paths.append(path)
                    lines_after_last = 0
                else:
                    lines_after_last += 1
            extra = await reader.line()
            return _IgnoredVisibleProbe(paths, lines_after_last=lines_after_last, more_lines=bool(extra))
    except FileNotFoundError, NotADirectoryError, MissingWorkingDirectoryError:
        pass
    return _IgnoredVisibleProbe([])


def _select_ignored_visible_files(probe: _IgnoredVisibleProbe, max_files: int) -> _PathSourceResult:
    """Return the probe's files cut to *max_files* with the truncation it would have reported."""
    budget = min(max_files, _MAX_SUPPLEMENTAL_IGNORED_FILES)
    if budget <= 0:
        return _PathSourceResult([])
    if len(probe.paths) > budget:
        return _PathSourceResult(probe.paths[:budget], truncated=True)
    if len(probe.paths) == budget:
        return _PathSourceResult(probe.paths, truncated=probe.lines_after_last > 0 or probe.more_lines)
    return _PathSourceResult(probe.paths, truncated=probe.more_lines)


class _ChunkedLineReader:
    """Split a subprocess stdout stream into lines from block reads.

    ``StreamReader.readline`` wakes the event loop once per line.  Discovery
    sources emit thousands of short paths, so those wake-ups add roughly 8-20us
    per row: 20-45ms for the 2.5k-line sources on this project, more than any
    other phase after the subprocess itself.  Reading fixed blocks instead keeps
    the line boundaries and the bytes each line carries identical to
    ``readline`` (splitting on ``b"\\n"`` and holding the unfinished tail until
    the next block) while awaiting once per block.
    """

    __slots__ = ("_buffer", "_chunk_size", "_eof", "_offset", "_stream")

    def __init__(self, stream: asyncio.StreamReader, chunk_size: int = _READ_CHUNK_BYTES) -> None:
        self._stream = stream
        self._chunk_size = chunk_size
        self._buffer = b""
        self._offset = 0
        self._eof = False

    async def line(self) -> bytes:
        """Return the next newline-terminated line, the trailing fragment at EOF, or b"" at EOF."""
        while True:
            newline = self._buffer.find(b"\n", self._offset)
            if newline >= 0:
                line = self._buffer[self._offset : newline + 1]
                self._offset = newline + 1
                return line
            if self._eof:
                if self._offset >= len(self._buffer):
                    return b""
                line = self._buffer[self._offset :]
                self._offset = len(self._buffer)
                return line
            if self._offset:
                self._buffer = self._buffer[self._offset :]
                self._offset = 0
            chunk = await self._stream.read(self._chunk_size)
            if chunk:
                self._buffer += chunk
            else:
                self._eof = True


async def _read_limited_stdout_lines(proc: asyncio.subprocess.Process, max_lines: int) -> _PathSourceResult:
    """Read up to *max_lines* from process stdout and detect one extra line."""
    if max_lines <= 0 or proc.stdout is None:
        await proc.wait()
        return _PathSourceResult([])
    reader = _ChunkedLineReader(proc.stdout)
    paths: list[str] = []
    while len(paths) < max_lines:
        line = await reader.line()
        if not line:
            await proc.wait()
            return _PathSourceResult(paths)
        paths.append(decode_subprocess_output(line).rstrip("\r\n"))
    extra = await reader.line()
    if extra:
        return _PathSourceResult(paths, truncated=True)
    await proc.wait()
    return _PathSourceResult(paths)


def _include_ignored_visible_path(path: str) -> bool:
    """Return whether an ignored path should still be offered in ``@`` suggestions."""
    parts = [part for part in path.replace("\\", "/").split("/") if part and part != "."]
    if not parts:
        return False
    if any(part.startswith(".") for part in parts):
        return False
    return parts[0] not in _NOISE_TOPLEVEL_DIRS


def _include_ignored_dot_path(path: str) -> bool:
    """Return whether an ignored file under a dot directory should be offered in ``@`` suggestions."""
    parts = [part for part in path.replace("\\", "/").split("/") if part and part != "."]
    if len(parts) < 2 or parts[-1].startswith("."):
        return False
    return _offers_ignored_dot_directories(parts[:-1])


def _offers_ignored_dot_entry(entry: str) -> bool:
    """Return whether a git listing *entry*, a file or a directory ending in ``/``, can give ``@`` a file."""
    if entry.endswith("/"):
        return _offers_ignored_dot_directories(entry[:-1].split("/"))
    return _include_ignored_dot_path(entry) and not _has_non_referenceable_file_extension(entry)


def _offers_ignored_dot_directories(directories: list[str]) -> bool:
    """Return whether ignored files under the *directories* path may be offered: on a dot directory, none denied."""
    parts = [part for part in directories if part and part != "."]
    return any(part.startswith(".") for part in parts) and not any(
        _is_denied_dot_scan_directory(part) for part in parts
    )


def _is_denied_dot_scan_directory(name: str) -> bool:
    """Return whether ignored files under directory *name* stay out: tool state, caches, build output, credentials."""
    folded = name.casefold()
    if folded in _NOISE_TOPLEVEL_DIRS or folded in _IGNORED_DOT_NOISE_DIRS or folded in _CREDENTIAL_DOT_DIRS:
        return True
    return folded.startswith(".") and folded.endswith("cache")


def _has_non_referenceable_file_extension(path: str) -> bool:
    """Return whether *path* has a noisy extension that is poor ``@`` material."""
    _, ext = os.path.splitext(path)
    return ext.casefold() in _NON_REFERENCEABLE_FILE_EXTENSIONS


def _normalize_for_search(value: str) -> str:
    """Normalize path/query text for ``@`` search comparisons."""
    normalized = unicodedata.normalize("NFC", value).casefold()
    # The resident index keeps both spellings. Share the original when they agree.
    return value if normalized == value else normalized


def fuzzy_filter(query: str, candidates: list[str], max_results: int = 30) -> list[str]:
    """Case-insensitive substring match, sorted by match position then length.

    Normalises both query and candidates to NFC so that CJK characters
    (Korean Hangul, Japanese dakuten, etc.) match regardless of whether the
    filesystem returns NFD paths (macOS) or NFC paths (Linux/Windows).
    """
    if not query:
        return candidates[:max_results]
    q = _normalize_for_search(query)
    scored: list[tuple[int, int, str]] = []
    for c in candidates:
        idx = _normalize_for_search(c).find(q)
        if idx >= 0:
            scored.append((idx, len(c), c))
    scored.sort()
    return [s[2] for s in scored[:max_results]]

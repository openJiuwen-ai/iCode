# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Pure presentation logic for the sessions browser.

Sorting, fork-tree assembly, and search filtering for
:class:`~chrys.app.tui.screens.sessions.screen.SessionsScreen`, kept free of
Textual imports so the ordering/filtering rules stay unit-testable without a
running app.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from datetime import datetime
from typing import TYPE_CHECKING, Any

from chrys.app.tui.util.formatting import elide_middle, format_byte_size, title_display
from chrys.app.tui.util.time_ago import time_ago
from chrys.foundation.i18n import MessageDef, MessageRef, msg
from chrys.foundation.i18n.formatting import format_message
from chrys.foundation.models.session_surface import SessionSurface
from chrys.foundation.util.session_ids import session_id_key, session_short_id

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable, Mapping, Sequence

    from chrys.service.state.session_listing import SessionListingEntry
    from chrys.service.state.store import ChatSessionMeta, SessionMeta, WorkflowSessionMeta
    from chrys.service.workflows.history import WorkflowRunMeta
    from chrys.service.workspaces.registry import RegistrySnapshot


_DIRECTORY_MAX_WIDTH = 24
"""Cell-width cap for the Directory column; longer names elide the middle."""


@dataclass(frozen=True, slots=True)
class WorkspaceNames:
    """Workspace names resolved from one registry read, with the running session's current workspace overlaid."""

    by_session: Mapping[str, str] = field(default_factory=dict)
    unspecified: str = ""
    """Shown when a session has no registered workspace."""
    has_workspaces: bool = False
    primary_dirs: Mapping[str, str] = field(default_factory=dict)
    """The folder a workspace session opens in: its workspace's primary folder, by session."""
    snapshot: RegistrySnapshot | None = None


_NO_WORKSPACE_NAMES = WorkspaceNames()
"""No registry read (unreadable, or a browser opened without one): every Workspace cell stays empty."""

_COLUMN_WORKSPACE = msg("tui.sessions.column.workspace", fallback="Workspace")
_COLUMN_SESSION_ID = msg("tui.sessions.column.session_id", fallback="Session ID")
_COLUMN_TITLE = msg("tui.sessions.column.title", fallback="Title")
_COLUMN_DIRECTORY = msg("tui.sessions.column.directory", fallback="Directory")
_COLUMN_LAST_ACTIVE = msg("tui.sessions.column.last_active", fallback="Last Active")
_COLUMN_TURNS = msg("tui.sessions.column.turns", fallback="Turns")
_COLUMN_SIZE = msg("tui.sessions.column.size", fallback="Size")
_COLUMN_WORKFLOW = msg("tui.sessions.column.workflow", fallback="Workflow")
_COLUMN_RUNS = msg("tui.sessions.column.runs", fallback="Runs")
_COLUMN_STATUS = msg("tui.sessions.column.status", fallback="Status")
_STATUS_RUNNING = msg("tui.sessions.status.running", fallback="Running")
_STATUS_INTERRUPTED = msg("tui.sessions.status.interrupted", fallback="Interrupted")
_STATUS_CANCELLED = msg("tui.sessions.status.cancelled", fallback="Cancelled")
_STATUS_FAILED = msg("tui.sessions.status.failed", fallback="Error")
_STATUS_COMPLETED = msg("tui.sessions.status.completed", fallback="Completed")

_SURFACE_TUI = msg("tui.sessions.surface.tui", fallback="TUI")
_SURFACE_CLI = msg("tui.sessions.surface.cli", fallback="CLI")
_SURFACE_ACP = msg("tui.sessions.surface.acp", fallback="ACP")
SURFACE_LABELS = {
    SessionSurface.TUI: _SURFACE_TUI,
    SessionSurface.CLI: _SURFACE_CLI,
    SessionSurface.ACP: _SURFACE_ACP,
}
_SURFACE_UNKNOWN = msg("tui.sessions.surface.unknown", fallback="Unknown")


def surface_label(surface: SessionSurface | None) -> MessageRef:
    """Where the session was last used; sessions saved before that was recorded read as unknown."""
    return (SURFACE_LABELS[surface] if surface is not None else _SURFACE_UNKNOWN).bind()


WORKFLOW_STATUSES = {
    "running": _STATUS_RUNNING,
    "interrupted": _STATUS_INTERRUPTED,
    "cancelled": _STATUS_CANCELLED,
    "failed": _STATUS_FAILED,
    "completed": _STATUS_COMPLETED,
}


def workflow_status_labels(render_message: Callable[[MessageRef], str] = format_message) -> dict[str, str]:
    """Every run status's label as the Status column shows it, rendered once for matching off the UI thread."""
    return {status: render_message(label.bind()) for status, label in WORKFLOW_STATUSES.items()}


def format_size(size_bytes: int) -> str:
    """Format bytes as a human-readable string (e.g. '1.2 MB')."""
    return format_byte_size(size_bytes)


_TOKEN_UNITS = (
    # The unit changes where one decimal would otherwise round up into the
    # next unit's name: 999,950 tokens reads "1m", never "1000k".
    (999_950_000, 1_000_000_000, "b"),
    (999_950, 1_000_000, "m"),
    (1_000, 1_000, "k"),
)


def format_tokens(count: int) -> str:
    """Compact token count (500, 3k, 1.5m, 5b)."""
    for smallest, scale, suffix in _TOKEN_UNITS:
        if count >= smallest:
            scaled = f"{count / scale:.1f}".removesuffix(".0")
            return f"{scaled}{suffix}"
    return str(count)


def last_interaction_display(dt: datetime) -> str:
    """Absolute local-timezone timestamp (tooltip counterpart of time_ago)."""
    return dt.astimezone().strftime("%Y/%m/%d %H:%M")


def profile_display(meta: ChatSessionMeta) -> str:
    """User-facing profile name for a session row."""
    if meta.agent_profile_history:
        return meta.agent_profile_history[-1]
    return meta.agent_display_name or meta.agent_profile or "?"


def listed_cwd(meta: ChatSessionMeta, workspace_names: WorkspaceNames) -> str:
    """The folder a restore opens *meta* in, as registered when the list was read."""
    return workspace_names.primary_dirs.get(session_id_key(meta.session_id), meta.primary_cwd)


def directory_display(full_path: str) -> str:
    """Trailing directory name of a session's folder."""
    return full_path.rsplit("/", 1)[-1].rsplit("\\", 1)[-1] if full_path else ""


def workspace_display(meta: ChatSessionMeta, workspace_names: WorkspaceNames) -> str:
    """The same resolved name drives the cell, search and sort order."""
    if not workspace_names.has_workspaces:
        return ""
    return workspace_names.by_session.get(session_id_key(meta.session_id), workspace_names.unspecified)


@dataclass(frozen=True)
class SessionColumn:
    """One sortable column of the sessions table."""

    key: str
    label: MessageDef
    width: int | None
    """Fixed cell width; ``None`` lets the column flex."""
    sort_value: Callable[[SessionRow], Any]
    """Comparable sort key for a row (values are homogeneous per column)."""
    default_reverse: bool = False
    """First-click sort direction (True = descending first)."""
    numeric: bool = False
    """Right-align cell contents (counts / sizes)."""
    searched: bool = True
    """The search reads its cells, so a match is highlighted there (see ``_matches_cells``)."""


COLUMNS: tuple[SessionColumn, ...] = (
    # Sized by its content like Directory (cells are elided at the cap), so short names keep the table narrow.
    SessionColumn("workspace", _COLUMN_WORKSPACE, None, lambda row: row.cells.get("workspace", "").casefold()),
    SessionColumn("id", _COLUMN_SESSION_ID, 12, lambda row: session_short_id(row.meta.session_id)),
    SessionColumn("title", _COLUMN_TITLE, 30, lambda row: row.cells["title"].lower()),
    SessionColumn("directory", _COLUMN_DIRECTORY, None, lambda row: directory_display(row.cwd).lower()),
    SessionColumn(
        "last_active", _COLUMN_LAST_ACTIVE, 11, lambda row: row.updated_at, default_reverse=True, searched=False
    ),
    SessionColumn("turns", _COLUMN_TURNS, 5, lambda row: int(row.cells["turns"]), default_reverse=True, numeric=True),
    SessionColumn(
        "size",
        _COLUMN_SIZE,
        9,
        lambda row: row.meta.size_bytes,
        default_reverse=True,
        numeric=True,
        searched=False,
    ),
)

_COLUMNS_BY_KEY = {column.key: column for column in COLUMNS}

# The Workflow tab keeps the chat columns it shares by key, so a column
# added to (or moved within) the chat table never changes this one.
WORKFLOW_COLUMNS: tuple[SessionColumn, ...] = (
    _COLUMNS_BY_KEY["id"],
    SessionColumn("workflow", _COLUMN_WORKFLOW, 30, lambda row: row.cells["workflow"].casefold()),
    _COLUMNS_BY_KEY["directory"],
    _COLUMNS_BY_KEY["last_active"],
    SessionColumn("status", _COLUMN_STATUS, 11, lambda row: row.cells["status"].casefold()),
    SessionColumn(
        "runs",
        _COLUMN_RUNS,
        5,
        lambda row: int(row.cells["runs"]),
        default_reverse=True,
        numeric=True,
    ),
    _COLUMNS_BY_KEY["size"],
)

DEFAULT_SORT_COLUMN = "last_active"
DEFAULT_SORT_REVERSE = True


def column_by_key(key: str, *, workflow: bool = False) -> SessionColumn:
    """Resolve a column spec, falling back to the default sort column."""
    columns = {column.key: column for column in WORKFLOW_COLUMNS} if workflow else _COLUMNS_BY_KEY
    return columns.get(key, columns[DEFAULT_SORT_COLUMN])


def _identity_cells(meta: SessionMeta, cwd: str, *, directory_cache: dict[str, str] | None = None) -> dict[str, str]:
    name = directory_display(cwd)
    if directory_cache is None:
        directory = elide_middle(name, _DIRECTORY_MAX_WIDTH)
    else:
        # The cut depends only on the name and the fixed width, so every session
        # sharing a directory name can reuse one result.
        directory = directory_cache.get(name)
        if directory is None:
            directory = directory_cache[name] = elide_middle(name, _DIRECTORY_MAX_WIDTH)
    return {
        "id": session_short_id(meta.session_id),
        "directory": directory,
    }


def _chat_search_cells(
    meta: ChatSessionMeta,
    workspace_names: WorkspaceNames = _NO_WORKSPACE_NAMES,
    *,
    directory_cache: dict[str, str] | None = None,
) -> dict[str, str]:
    """The searched cells of a Chat row: every column but Last Active and Size.

    The Workspace cell holds the whole name, like Title: the column shows at
    most 16 cells of it, so the search must not depend on what it shows.
    """
    cells = _identity_cells(meta, listed_cwd(meta, workspace_names), directory_cache=directory_cache) | {
        "title": title_display(meta),
        "turns": str(meta.turn_count),
    }
    if workspace_names.has_workspaces:
        cells["workspace"] = workspace_display(meta, workspace_names)
    return cells


def _workflow_search_cells(
    meta: WorkflowSessionMeta,
    run: WorkflowRunMeta,
    status_labels: Mapping[str, str],
    *,
    directory_cache: dict[str, str] | None = None,
) -> dict[str, str]:
    """The searched cells of a Workflow row: every column but Last Active and Size."""
    return _identity_cells(meta, meta.primary_cwd, directory_cache=directory_cache) | {
        "workflow": run.title,
        "runs": str(meta.run_count),
        "status": status_labels[run.status],
    }


def row_cells(
    meta: ChatSessionMeta,
    *,
    now: datetime | None = None,
    render_message: Callable[[MessageRef], str] = format_message,
    workspace_names: WorkspaceNames = _NO_WORKSPACE_NAMES,
) -> dict[str, str]:
    """Plain display strings for a Chat row, keyed by column key."""
    return _complete_chat_cells(_chat_search_cells(meta, workspace_names), meta, now, render_message)


def _complete_chat_cells(
    cells: dict[str, str], meta: ChatSessionMeta, now: datetime | None, render_message: Callable[[MessageRef], str]
) -> dict[str, str]:
    """Add display-only columns after matching the searchable cells."""
    cells.setdefault("workspace", "")
    cells["last_active"] = time_ago(meta.updated_at, now=now, render_message=render_message)
    cells["size"] = format_size(meta.size_bytes)
    return cells


def _matches_cells(cells: dict[str, str], query_norm: str) -> bool:
    """Search the strings of the visible columns selected for matching.

    These are the cells before the table fits them to the window: the full
    title and workspace name, and the directory name already capped at
    ``_DIRECTORY_MAX_WIDTH`` cells. Text the window then hides is still found;
    the row tooltip shows it whole, with the match highlighted.

    The directory cap is a budget, not a guarantee: it is cut at grapheme
    clusters, so a two-cell flag is kept whole or dropped whole and the result
    can come out one cell short of 24 rather than split a cluster on the cut.

    Deliberately NOT the full session UUID or full cwd path — matching text
    the table doesn't display reads as a false positive (a row appears with
    no visible highlight).  Last Active and Size are left out: one is
    localized relative time that matches nearly every row ("days"), the
    other needs a folder walk per session, which a search across every
    session cannot afford.
    """
    return not query_norm or query_norm in "\n".join(cells.values()).lower()


@dataclass(frozen=True, slots=True)
class SearchMatch:
    """How the query matches one session; both False when it does not."""

    cells: bool
    """A searched cell of the row shows the query (always True for an empty query)."""
    prompt: bool
    """The session's indexed prompt text (a workflow's run input) holds the query."""

    @property
    def any(self) -> bool:
        return self.cells or self.prompt


def normalize_query(query: str) -> str:
    """The form every match compares: trimmed and lower-cased like the haystacks."""
    return query.strip().lower()


def chat_match(
    meta: ChatSessionMeta,
    query_norm: str,
    workspace_names: WorkspaceNames = _NO_WORKSPACE_NAMES,
    *,
    directory_cache: dict[str, str] | None = None,
) -> SearchMatch:
    """Match a Chat session against a normalized query: searched cells, then indexed prompt excerpts."""
    if not query_norm:
        return SearchMatch(cells=True, prompt=False)
    return SearchMatch(
        cells=_matches_cells(_chat_search_cells(meta, workspace_names, directory_cache=directory_cache), query_norm),
        prompt=query_norm in _prompt_haystack(meta).lower(),
    )


def workflow_match(
    meta: WorkflowSessionMeta,
    query_norm: str,
    status_labels: Mapping[str, str],
    *,
    directory_cache: dict[str, str] | None = None,
) -> SearchMatch:
    """Match a Workflow session by its latest run; one without a run summary has no row to match."""
    run = meta.latest_run
    if run is None:
        return SearchMatch(cells=False, prompt=False)
    if not query_norm:
        return SearchMatch(cells=True, prompt=False)
    return SearchMatch(
        cells=_matches_cells(
            _workflow_search_cells(meta, run, status_labels, directory_cache=directory_cache), query_norm
        ),
        prompt=query_norm in run.input_text.lower(),
    )


def rank_search_matches(
    entries: Iterable[SessionListingEntry],
    query: str,
    *,
    status_labels: Mapping[str, str],
    workspace_names: WorkspaceNames = _NO_WORKSPACE_NAMES,
) -> tuple[SessionListingEntry, ...]:
    """The entries whose session matches *query*, ranked as the browser lists search results.

    Sessions with a visible cell match come first, then those found only
    through prompt text, each group in the given (listing) order. Matching
    reads only each entry's snapshot meta, through the same rule the rows
    use, and makes no localization calls (*status_labels* come rendered from
    :func:`workflow_status_labels`), so it can run off the event loop.
    """
    query_norm = normalize_query(query)
    if not query_norm:
        return tuple(entry for entry in entries if entry.meta.kind == "chat" or entry.meta.latest_run is not None)
    visible: list[SessionListingEntry] = []
    prompt_only: list[SessionListingEntry] = []
    directory_cache: dict[str, str] = {}
    for entry in entries:
        meta = entry.meta
        if meta.kind == "chat":
            cells = _chat_search_cells(meta, workspace_names, directory_cache=directory_cache)
            prompt = _prompt_haystack(meta)
        elif (run := meta.latest_run) is not None:
            cells = _workflow_search_cells(meta, run, status_labels, directory_cache=directory_cache)
            prompt = run.input_text
        else:
            continue
        # Ranking only needs the first hit. Leave the full prompt untouched for visible matches.
        if _matches_cells(cells, query_norm):
            visible.append(entry)
        elif query_norm in prompt.lower():
            prompt_only.append(entry)
    return (*visible, *prompt_only)


def fork_anchors(
    page: Sequence[SessionListingEntry],
    candidates: Iterable[SessionListingEntry],
    matches: Iterable[SessionListingEntry],
) -> tuple[SessionListingEntry, ...]:
    """The sessions a result page shows only to anchor its forks: their parents that do not match.

    The rows nest a fork under its parent and keep an unmatched parent,
    dimmed, so the tree stays anchored (:func:`build_session_rows`). A result
    page holds only *matches*, so each fork's parents come from *candidates*
    (the snapshot entries searched), up its chain to the first one that
    matches: that one lists on its own result page, and a fork on another
    page starts its own tree there, as when browsing.
    """
    by_short: dict[str, SessionListingEntry] = {}
    for entry in candidates:
        by_short.setdefault(session_short_id(entry.session_id), entry)
    # Also ends a chain at an anchor already taken, and so at any parent cycle.
    taken = {session_short_id(entry.session_id) for entry in matches}
    anchors: list[SessionListingEntry] = []
    for entry in page:
        meta = entry.meta
        while meta.kind == "chat" and meta.parent_session_id:
            short = session_short_id(meta.parent_session_id)
            parent = by_short.get(short)
            if parent is None or short in taken:
                break
            taken.add(short)
            anchors.append(parent)
            meta = parent.meta
    return tuple(anchors)


def _prompt_haystack(meta: ChatSessionMeta) -> str:
    """User-typed prompt text searchable beyond the visible cells.

    ``meta.user_prompt_search_text`` carries head+tail-capped excerpts
    from EVERY turn's user messages (extracted during the meta scan);
    metas built without it fall back to ``meta.title``, the first prompt
    capped at save time.  Text that doubles as the displayed title is
    harmless here — such a query already cell-matches, so ``prompt_only``
    stays False and the row ranks as a visible hit.  The final ``""`` is
    load-bearing: a legacy envelope can carry ``title: null``, which the
    state reader passes through despite the ``str`` annotation, and the
    caller lowercases this return value.
    """
    return meta.user_prompt_search_text or meta.title or ""


_PROMPT_SNIPPET_CONTEXT = 24
"""Characters of first-prompt context kept on each side of a match."""


def _source_index(prompt: str, offset: int) -> int:
    """Locate a character of prompt.lower() in the original prompt.

    Only İ expands under default lowercasing. Count it in the left half
    of each remaining range, so the total number of characters scanned
    stays linear even if the match is at the very end.
    """
    lo, hi = 0, min(offset, len(prompt) - 1)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        width = mid - lo + prompt.count("İ", lo, mid)
        if offset < width:
            hi = mid - 1
        else:
            lo = mid
            offset -= width
    return lo


def _row_match(cells: dict[str, str], query_norm: str, prompt: str) -> tuple[bool, str]:
    """Whether to show this row and, for a prompt-only hit, its first snippet.

    A visible hit needs no snippet. Otherwise one search both filters the
    row and locates its tooltip evidence.

    Lowercasing may change string length ("İ" lowers to "i" plus a
    combining dot), so an index found in ``prompt.lower()`` cannot be
    applied to *prompt* itself — after any expanding character it drifts
    right of the real match and slices a wrong or even empty window.
    The match position is ALWAYS taken from the whole-string lowered
    copy — the same string the row-match filter searches, including its
    Greek final-sigma context handling; re-finding in a char-by-char
    lowered copy could hit an earlier position the filter never matched.
    """
    if _matches_cells(cells, query_norm):
        return True, ""
    lowered = prompt.lower()
    index = lowered.find(query_norm)
    if index < 0:
        return False, ""
    if len(lowered) == len(prompt):
        # Equal lengths guarantee a 1:1 char mapping (every char lowers
        # to at least one char), so the index is a source offset already.
        match_start = index
        match_end = index + len(query_norm)
    else:
        match_start = _source_index(prompt, index)
        match_end = _source_index(prompt, index + len(query_norm) - 1) + 1
    start = max(0, match_start - _PROMPT_SNIPPET_CONTEXT)
    end = min(len(prompt), match_end + _PROMPT_SNIPPET_CONTEXT)
    snippet = " ".join(prompt[start:end].split())
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(prompt) else ""
    return True, f"{prefix}{snippet}{suffix}"


@dataclass(frozen=True)
class SessionRow:
    """One display row of the (tree-flattened, sorted, filtered) table."""

    meta: SessionMeta
    depth: int
    """0 for roots; +1 per fork level."""
    tree_prefix: str
    """Tree guide glyphs prepended to the first column ('' for roots)."""
    cells: dict[str, str]
    """Plain display strings keyed by column key (no tree prefix)."""
    matched: bool
    """Whether this row itself matched the active query (vs. shown as a
    tree ancestor of a matching fork)."""
    prompt_only: bool = False
    """Matched ONLY via user prompt text — nothing visible in the row
    contains the query, so the screen renders an explicit cue."""
    prompt_snippet: str = ""
    """Prompt context around the match ('' unless ``prompt_only``);
    surfaced in the row tooltip as match evidence."""
    workflow: WorkflowRunMeta | None = None
    cwd: str = ""
    """The folder the session opens in: its workspace's primary folder, else its saved one."""

    @property
    def key(self) -> str:
        return self.meta.session_id

    @property
    def updated_at(self) -> datetime:
        return self.workflow.updated_at if self.workflow is not None else self.meta.updated_at


@dataclass(frozen=True, slots=True)
class ChatSessionPick:
    session_id: str
    workspace_snapshot: RegistrySnapshot


@dataclass(frozen=True, slots=True)
class WorkflowSessionPick:
    session_id: str


type SessionPick = str | ChatSessionPick | WorkflowSessionPick


def build_workflow_rows(
    sessions: list[SessionMeta],
    *,
    sort_column: str = DEFAULT_SORT_COLUMN,
    sort_reverse: bool = DEFAULT_SORT_REVERSE,
    query: str = "",
    now: datetime | None = None,
    render_message: Callable[[MessageRef], str] = format_message,
) -> list[SessionRow]:
    """One row per workflow session, summarized by its latest run."""
    query_norm = normalize_query(query)
    column = column_by_key(sort_column, workflow=True)
    status_labels = workflow_status_labels(render_message)
    directory_cache: dict[str, str] = {}
    rows = []
    for meta in sessions:
        if meta.kind != "workflow" or meta.latest_run is None:
            continue
        run = meta.latest_run
        cells = _workflow_search_cells(meta, run, status_labels, directory_cache=directory_cache)
        matched, snippet = _row_match(cells, query_norm, run.input_text)
        if matched:
            cells["last_active"] = time_ago(run.updated_at, now=now, render_message=render_message)
            cells["size"] = format_size(meta.size_bytes)
            rows.append(
                SessionRow(
                    meta,
                    0,
                    "",
                    cells,
                    True,
                    prompt_only=bool(snippet),
                    prompt_snippet=snippet,
                    workflow=run,
                    cwd=meta.primary_cwd,
                )
            )

    return _rank_flat_rows(rows, column, sort_reverse, query_norm)


def _rank_flat_rows(
    rows: list[SessionRow], column: SessionColumn, sort_reverse: bool, query_norm: str
) -> list[SessionRow]:
    """Order matching rows without forks by the user's sort, with prompt-only hits last."""
    rows.sort(key=column.sort_value, reverse=sort_reverse)
    if query_norm:
        rows.sort(key=lambda row: row.prompt_only)
    return rows


def build_session_rows(
    sessions: list[SessionMeta],
    *,
    sort_column: str = DEFAULT_SORT_COLUMN,
    sort_reverse: bool = DEFAULT_SORT_REVERSE,
    query: str = "",
    now: datetime | None = None,
    render_message: Callable[[MessageRef], str] = format_message,
    workspace_names: WorkspaceNames = _NO_WORKSPACE_NAMES,
) -> list[SessionRow]:
    """Assemble display rows: fork tree, per-level sorting, query filter.

    Forked sessions (``parent_session_id`` set and the parent present in
    *sessions*) nest under their parent; nesting recurses for forks of
    forks.  Siblings — including the roots — are ordered by *sort_column* /
    *sort_reverse*.  A non-empty *query* keeps rows whose searchable text
    contains it case-insensitively, plus their ancestors so the tree stays
    anchored.  Corrupt parent chains (cycles) are defensively promoted to
    roots rather than dropped.

    Matching is two-tier: visible cell strings first, then the user-typed
    prompt excerpts of every turn (``meta.user_prompt_search_text``,
    head+tail-capped at scan time).  Within every sibling group — roots and fork children
    alike — subtrees containing at least one visible cell match list
    before subtrees found only through prompt text, so rows whose match
    the user can actually see stay on top.
    """
    column = column_by_key(sort_column)
    sort_key = column.sort_value
    query_norm = normalize_query(query)

    by_short: dict[str, ChatSessionMeta] = {}
    for meta in sessions:
        if meta.kind != "chat":
            continue
        by_short.setdefault(session_short_id(meta.session_id), meta)

    children: dict[str, list[str]] = {}
    roots: list[str] = []
    for short, meta in by_short.items():
        parent = session_short_id(meta.parent_session_id) if meta.parent_session_id else ""
        if parent and parent != short and parent in by_short:
            children.setdefault(parent, []).append(short)
        else:
            roots.append(short)

    rows_by_short: dict[str, SessionRow] = {}
    directory_cache: dict[str, str] = {}
    for short, meta in by_short.items():
        cells = _chat_search_cells(meta, workspace_names, directory_cache=directory_cache)
        matched, snippet = _row_match(cells, query_norm, _prompt_haystack(meta))
        if not matched and short not in children:
            continue  # Only a parent can anchor a matching fork.
        rows_by_short[short] = SessionRow(
            meta,
            0,
            "",
            _complete_chat_cells(cells, meta, now, render_message),
            matched,
            prompt_only=bool(snippet),
            prompt_snippet=snippet,
            cwd=listed_cwd(meta, workspace_names),
        )

    if not children:
        return _rank_flat_rows(list(rows_by_short.values()), column, sort_reverse, query_norm)

    # Parent cycles leave members unreachable from any root. Promote
    # them so every session lists, then emit each at most once.
    reachable: set[str] = set()
    pending = roots.copy()
    while pending:
        short = pending.pop()
        if short in reachable:
            continue
        reachable.add(short)
        pending.extend(children.get(short, ()))
    roots.extend(short for short in by_short if short not in reachable)

    # Bottom-up subtree visibility: a row stays when it matches or any
    # descendant does (ancestors anchor the tree for matching forks).
    # Iterative post-order — fork chains can be arbitrarily deep, so no
    # recursion here (or in the emit walk below).  The same walk aggregates
    # whether a subtree holds any VISIBLE cell match (`cell_reach`), which
    # decides the root-level cell-vs-prompt ordering below.
    visible: dict[str, bool] = {}
    cell_reach: dict[str, bool] = {}
    for start in rows_by_short if query_norm else ():
        if start in visible:
            continue
        on_path: set[str] = set()
        walk: list[tuple[str, bool]] = [(start, False)]
        while walk:
            short, expanded = walk.pop()
            if expanded:
                on_path.discard(short)
                child_shorts = children.get(short, ())
                row = rows_by_short[short]
                visible[short] = row.matched or any(visible.get(child, False) for child in child_shorts)
                cell_reach[short] = (row.matched and not row.prompt_only) or any(
                    cell_reach.get(child, False) for child in child_shorts
                )
                continue
            if short not in rows_by_short or short in visible or short in on_path:
                continue
            on_path.add(short)
            walk.append((short, True))
            walk.extend(
                (child, False) for child in children.get(short, ()) if child not in visible and child not in on_path
            )

    def ranked(siblings: list[str]) -> list[str]:
        """Sort every sibling group by the user's sort, then move prompt-only subtrees last."""
        if query_norm:
            siblings = [short for short in siblings if visible.get(short)]
        result = sorted(siblings, key=lambda short: sort_key(rows_by_short[short]), reverse=sort_reverse)
        if query_norm:
            result.sort(key=lambda short: not cell_reach[short])
        return result

    rows: list[SessionRow] = []
    emitted: set[str] = set()
    # Pre-order DFS. Siblings share the completed guide of their ancestors.
    stack = [(short, 0, "", True) for short in reversed(ranked(roots))]
    while stack:
        short, depth, indent, last = stack.pop()
        if short in emitted:
            continue
        emitted.add(short)
        row = rows_by_short[short]
        if depth:
            row = replace(row, depth=depth, tree_prefix=indent + ("└ " if last else "├ "))
        rows.append(row)
        if short not in children:
            continue
        if depth:
            indent += "  " if last else "│ "
        kept = [child for child in ranked(children[short]) if child not in emitted]
        for index, child in enumerate(reversed(kept)):
            stack.append((child, depth + 1, indent, index == 0))
    return rows

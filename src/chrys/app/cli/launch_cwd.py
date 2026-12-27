# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Check that the directory a command was launched from still exists.

A shell can keep a directory as its cwd after it was deleted or moved. Commands
that use the cwd to resolve a workspace or working directory settings check it after
parsing their arguments. A valid absolute ``-C`` path also passes this check.
Otherwise, a missing cwd stops the command with a single error message.
"""

from __future__ import annotations

import os
import stat
from pathlib import Path
from typing import TYPE_CHECKING

from chrys.service.workspaces.paths import (
    MissingWorkspacePrimary,
    keeps_workspace_primary,
    resolve_reference_dirs,
    resolve_workspace_directory,
)
from chrys.service.workspaces.registry import (
    WORKSPACE_ID_PREFIX,
    RegistrySnapshot,
    WorkspaceRegistry,
    workspace_selector_ambiguous,
    workspace_selector_not_found,
)

if TYPE_CHECKING:
    from chrys.foundation.models.workspace import Workspace
    from chrys.service.state.store import SessionMeta

LAUNCH_CWD_MISSING_CODE = "working_dir_missing"


def launch_cwd_missing_message(*, workdir_flag: bool, workdir: str = "") -> str | None:
    """Return the error line when the process cwd no longer exists, else ``None``.

    *workdir_flag* says whether the command accepts ``-C``, so the hint only
    names options the user can actually pass. *workdir* is the ``-C`` value
    given, if any: with the launch directory gone only an existing absolute
    directory replaces it, because a relative one (``-C .``) resolves against
    the missing directory.
    """
    try:
        cwd = os.getcwd()
    except OSError:
        cwd = None
    if cwd is not None and os.path.isdir(cwd):
        return None
    expanded = os.path.expanduser(workdir) if workdir else ""
    if expanded and os.path.isabs(expanded) and os.path.isdir(expanded):
        return None
    hint = (
        "cd to an existing directory or pass -C with an absolute path."
        if workdir_flag
        else "cd to an existing directory."
    )
    return f"The current directory no longer exists; {hint}"


def resolve_workdir(cwd: str) -> str:
    """Validate an explicit -C path without changing the process directory."""
    try:
        resolved = Path(cwd).expanduser().resolve(strict=True)
        mode = resolved.stat().st_mode
    except FileNotFoundError as exc:
        raise FileNotFoundError(f"Working directory does not exist: {cwd}") from exc
    except NotADirectoryError as exc:
        raise NotADirectoryError(f"Working directory is not a directory: {cwd}") from exc
    if not stat.S_ISDIR(mode):
        raise NotADirectoryError(f"Working directory is not a directory: {resolved}")
    return os.fspath(resolved)


def resolve_workspace_selector(selector: str, *, exact_id_first: bool = True) -> tuple[Workspace, RegistrySnapshot]:
    """Resolve a case-insensitive name or ID prefix, optionally prioritizing an exact ID.

    Every ID starts with the same prefix, so a selector no longer than it names no workspace by ID.
    """
    if not selector.strip():
        raise workspace_selector_not_found(selector)
    registry = WorkspaceRegistry()
    snapshot = registry.snapshot()
    if snapshot.error:
        raise snapshot.error
    if exact_id_first and (selected := snapshot.workspace(selector)) is not None:
        return selected, snapshot
    folded = selector.casefold()
    accepts_prefix = len(selector) > len(WORKSPACE_ID_PREFIX)
    matches = [
        workspace
        for workspace in snapshot.workspaces
        if workspace.name.casefold() == folded or (accepts_prefix and workspace.id.startswith(selector))
    ]
    if len(matches) > 1:
        raise workspace_selector_ambiguous(selector)
    if not matches:
        raise workspace_selector_not_found(selector)
    return matches[0], snapshot


def open_launch_workspace(selector: str) -> tuple[Workspace, RegistrySnapshot, str]:
    """Enter the selected folder before loading working directory configuration."""
    selected, snapshot = resolve_workspace_selector(selector)
    resolved = resolve_workspace_directory(selected.primary_cwd)
    if resolved is None:
        raise MissingWorkspacePrimary(selected.primary_cwd, workspace_name=selected.name)
    try:
        # Windows can keep the link spelling as the cwd. Enter the target so
        # relative paths still resolve there if the registry's link is retargeted.
        os.chdir(resolved)
    except (FileNotFoundError, NotADirectoryError) as exc:
        raise MissingWorkspacePrimary(selected.primary_cwd, workspace_name=selected.name) from exc
    return selected, snapshot, os.getcwd()


def resolve_restored_workspace(meta: SessionMeta) -> tuple[Workspace | None, str]:
    """Resolve the current registered workspace and primary for a saved session."""
    workspace = WorkspaceRegistry().snapshot().session_workspace(meta.session_id)
    if workspace is None:
        return None, meta.primary_cwd or os.getcwd()
    return workspace, resolve_workspace_directory(workspace.primary_cwd) or workspace.primary_cwd


def restored_launch_roots(selector: str, *, workdir: str | None = None) -> list[str]:
    """Resolve saved settings/grant roots synchronously, before guard activation.

    Use the same selector lookup as runtime restore, including short-ID
    ambiguity and recovery metadata. Live workspace membership takes priority
    over stale saved roots. Do not start an event loop or executor before the
    process guard. Normal command handling reports invalid/unreadable sessions.
    """
    from chrys.foundation.config.process_env import freeze_process_env
    from chrys.foundation.config.settings import resolve_sessions_dir
    from chrys.service.state.store import JsonFileStateStore

    # This policy lookup precedes runtime bootstrap. Opt into the same file
    # layers now, or the shared resolver sees only env/default storage.
    # Bootstrap reuses this snapshot; no runtime or threads are started here.
    freeze_process_env()
    try:
        directory = resolve_sessions_dir(create=False)
        if not directory.is_dir():
            return []
        store = JsonFileStateStore(directory)
        meta = store.resolve_startup_session_sync(selector)
        if meta is None:
            return []
        target = None
        if workdir:
            target = resolve_workspace_directory(os.path.expanduser(workdir)) or str(
                Path(workdir).expanduser().absolute()
            )
        workspace, primary = resolve_restored_workspace(meta)
        if workspace is not None:
            if target is not None and not keeps_workspace_primary(
                workspace.primary_cwd,
                target,
                resolved_primary=primary,
            ):
                return [target]
            workspace, _missing = resolve_reference_dirs(workspace)
            return list(dict.fromkeys((target or primary, *(item.path for item in workspace.working_dirs))))
        if target is not None and target != primary:
            return [target]
        return list(dict.fromkeys((target or primary, *meta.working_dirs)))
    except OSError, ValueError:
        # No guessed terminal-cwd policy for a session we could not resolve.
        return []

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tool errors for a session working directory that no longer exists, and workspace containment.

The working directory can be deleted or moved outside the app while a turn
runs. Tools then report that fact in one wording, which tells the model to
stop and leave the choice of a new directory to the user, instead of a
misleading "not found" about the shell, interpreter or file.

Whether a path lies in the workspace is decided by where its folders really
are, so a link inside the workspace cannot stand for a folder outside it.
"""

from __future__ import annotations

import os
from collections.abc import Sequence

from chrys.foundation.branding import APP_DISPLAY_NAME
from chrys.foundation.platform.paths import is_absolute_path
from chrys.foundation.text.model_json import model_path
from chrys.service.tools.result_metadata import tool_error
from chrys.service.tools.session_artifacts import is_document_artifact_handle

WORKING_DIR_MISSING_KIND = "working_dir_missing"


def working_dir_missing_error(path: str) -> str:
    """Return the model-visible error for a session working directory that is gone."""
    return tool_error(
        WORKING_DIR_MISSING_KIND,
        f"working directory no longer exists — {model_path(path)} (deleted or moved outside {APP_DISPLAY_NAME}). "
        "Stop and tell the user; they need to choose another working directory.",
        details={"cwd": path},
    )


def missing_base_cwd_error(raw_path: str, base_cwd: str | None) -> str | None:
    """Return :func:`working_dir_missing_error` when *raw_path* depends on a missing *base_cwd*.

    A relative path resolves against the working directory, and an absolute
    path at or under it names a place inside it: using either would fail, or
    a write would quietly recreate the deleted directory. Absolute paths
    elsewhere and session artifact handles keep working; a write to such a
    path is still checked against the workspace and needs its approval when
    it lies outside.
    """
    if not base_cwd or os.path.isdir(base_cwd):
        return None
    if is_document_artifact_handle(raw_path):
        return None
    expanded = os.path.expanduser(raw_path.strip())
    if (os.path.isabs(expanded) or is_absolute_path(expanded)) and not is_path_within(expanded, base_cwd):
        return None
    return working_dir_missing_error(base_cwd)


def is_path_within(path: str, base: str) -> bool:
    """Return whether the entry absolute *path* names is *base* or lies under it.

    Compared by the real location of the folders on the way, with symbolic
    links and junctions resolved. A link inside *base* that leads outside it
    does not count as inside; another spelling of a folder inside it (a
    symlinked parent folder, macOS's ``/tmp`` and ``/private/tmp``) does. The
    final name is kept as written, because a write replaces that entry instead
    of following it. ``..`` is removed first, as the tools' own resolver does,
    so a ``..`` after a link climbs the path as written rather than the link's
    target. A missing tail resolves as written.
    """
    # A path absolute only under the other platform's rules names no place here.
    if not (os.path.isabs(path) and os.path.isabs(base)):
        return False
    try:
        return _is_lexically_within(_entry_location(path), os.path.realpath(os.path.normpath(base)))
    except OSError, ValueError:
        # Where that is could not be worked out, so it is not known to be inside.
        return False


def is_write_within(path: str, roots: Sequence[str]) -> bool:
    """Return whether a write to absolute *path* lands in one of the session's *roots*.

    The one containment answer both the approval dialog and the tool use, so
    they cannot disagree about which writes are external.
    """
    return any(is_path_within(path, root) for root in roots)


def _entry_location(path: str) -> str:
    # Resolve every folder on the way and keep the final name: the entry a
    # write replaces sits in the resolved folder, whatever the name links to.
    parent, name = os.path.split(os.path.normpath(path))
    return os.path.join(os.path.realpath(parent), name)


def _is_lexically_within(path: str, base: str) -> bool:
    # normpath, not abspath: abspath of a relative base would read the process
    # cwd, which may be the deleted directory itself.
    path_key = os.path.normcase(os.path.normpath(path))
    base_key = os.path.normcase(os.path.normpath(base))
    try:
        return os.path.commonpath((path_key, base_key)) == base_key
    except ValueError:
        # Different drives, or an absolute and a relative path: never inside.
        return False

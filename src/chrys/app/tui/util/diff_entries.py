# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Diff entry data models shared by TUI diff surfaces."""

from __future__ import annotations

from dataclasses import dataclass

from chrys.foundation.i18n import msg

MAX_PREVIEW_FILES = 10
MAX_COUNTED_LINES = 20000
SKIP_BACKUP_REMOVED = msg("tui.diff.skip_reason.backup_removed", fallback="file backup missing or unreadable")


@dataclass(frozen=True)
class DiffFocus:
    """Open the session-wide changes and optionally select a display key."""

    display_key: str | None = None

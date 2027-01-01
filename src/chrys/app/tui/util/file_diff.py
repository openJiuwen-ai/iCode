# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read one recorded file for the terminal's read-only Diff viewer."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Protocol

from chrys.service.mutations.diff_entries import DiffFileEntry, DiffLoadResult, entry_has_visible_change

FILE_DIFF_USAGE = "/diff [--turn N] PATH"


class FileDiffReader(Protocol):
    async def __call__(self, *, path: str, turn: int | None) -> list[DiffFileEntry]: ...


def prepare_file_diff(argument: str, read: FileDiffReader) -> Callable[[], Awaitable[DiffLoadResult]] | None:
    """Validate before opening the viewer, then defer the read until it mounts."""
    path = argument.strip()
    if not path:
        return None
    turn = None
    # Keep the host's path spelling, including spaces and backslashes.
    parts = path.split(maxsplit=2)
    if parts[0] == "--turn":
        if len(parts) != 3 or not parts[1].isdecimal():
            return None
        try:
            turn = int(parts[1])
        except ValueError:
            return None
        path = parts[2]
        if turn < 1:
            return None

    async def load() -> DiffLoadResult:
        entries = [row for row in await read(path=path, turn=turn) if entry_has_visible_change(row)]
        if not entries:
            return DiffLoadResult.empty()
        if turn is not None:
            return DiffLoadResult(all_entries=[], per_period_entries={turn: entries}, total_periods=1)
        return DiffLoadResult(all_entries=entries, per_period_entries={}, total_periods=0)

    return load

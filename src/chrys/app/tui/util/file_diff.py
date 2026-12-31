# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read one recorded file for the terminal's read-only Diff viewer."""

from __future__ import annotations

from typing import Protocol

from chrys.service.mutations.diff_entries import DiffFileEntry, DiffLoadResult, entry_has_visible_change

FILE_DIFF_USAGE = "/diff [--turn N] PATH"


class FileDiffReader(Protocol):
    async def __call__(self, *, path: str, turn: int | None) -> list[DiffFileEntry]: ...


async def load_file_diff(argument: str, read: FileDiffReader) -> DiffLoadResult:
    """Keep the path in the host's spelling, including spaces and backslashes."""
    path = argument.strip()
    turn = None
    parts = path.split(maxsplit=2)
    if parts and parts[0] == "--turn":
        if len(parts) != 3 or not parts[1].isdecimal() or int(parts[1]) < 1:
            raise ValueError(FILE_DIFF_USAGE)
        turn, path = int(parts[1]), parts[2]
    if not path:
        raise ValueError(FILE_DIFF_USAGE)

    entries = [row for row in await read(path=path, turn=turn) if entry_has_visible_change(row)]
    if not entries:
        return DiffLoadResult.empty()
    if turn is not None:
        return DiffLoadResult(all_entries=[], per_period_entries={turn: entries}, total_periods=1)
    return DiffLoadResult(all_entries=entries, per_period_entries={}, total_periods=0)

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Display identity and leaf labels shared by file-change surfaces."""

from __future__ import annotations

from collections.abc import Callable

from rich.text import Text

from chrys.foundation.i18n import MessageRef, msg
from chrys.foundation.i18n.formatting import format_message
from chrys.service.mutations.diff_entries import DiffFileEntry
from chrys.service.mutations.diff_entries import entry_display_key as entry_display_key
from chrys.service.mutations.diff_entries import filter_and_dedupe_entries as filter_and_dedupe_entries
from chrys.service.mutations.diff_entries import is_within_cwd as is_within_cwd
from chrys.service.mutations.types import MutationOp, MutationSource

_NO_BACKUP = msg("tui.diff.no_backup", fallback=" (no backup)")
_LARGE_FILE = msg("tui.diff.large_file", fallback=" (large file)")

_OP_SEGMENTS: dict[MutationOp, list[tuple[str, str]]] = {
    MutationOp.MODIFY: [("[", "bold orange1"), ("+", "bold green"), ("-", "bold red"), ("]", "bold orange1")],
    MutationOp.CREATE: [("[+]", "bold green")],
    MutationOp.DELETE: [("[-]", "bold red")],
    MutationOp.MOVE: [("[→]", "bold cyan")],
}


def entry_source_suffix(entry: DiffFileEntry) -> list[tuple[str, str]]:
    """Provenance badges rendered right-aligned at the end of a leaf row.

    ``?`` implicit detection, ``~`` window-diff inference (assumed
    provenance), ``!`` contested — a peer chrys session also wrote the
    path, so disk may differ from "our" after state and rollback will
    exclude it.  ``!`` is dim while the row's own attribution is itself
    inference (``?``/``~`` rows) and bold yellow on proven rows, where
    it flags a hard both-sessions-wrote conflict.
    """
    badges: list[tuple[str, str]] = []
    implicit = entry.source == MutationSource.IMPLICIT.value
    if implicit:
        badges.append(("?", "bold yellow"))
    elif entry.inferred:
        badges.append(("~", "dim"))
    if entry.contested:
        badges.append(("!", "dim" if (implicit or entry.inferred) else "bold yellow"))
    return badges


def entry_badge_text(entry: DiffFileEntry) -> Text:
    """Provenance markers separated by one cell on every file-change surface."""
    return Text(" ").join(Text(marker, style=style) for marker, style in entry_source_suffix(entry))


def entry_label_parts(
    entry: DiffFileEntry,
    render_message: Callable[[MessageRef], str] = format_message,
) -> tuple[Text, Text]:
    """The operation and availability note; only the path between them may shrink."""
    operation = Text.assemble(*_OP_SEGMENTS.get(entry.operation, [("[?]", "bold white")]), " ")
    note = Text(render_message(_NO_BACKUP.bind()), style="dim") if entry.content_omitted else Text()
    if entry.line_count_result == "large":
        note = Text(render_message(_LARGE_FILE.bind()), style="dim")
    return operation, note

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Accumulate current-turn tool events and reconcile them with saved file changes."""

from __future__ import annotations

import logging
from collections.abc import Mapping, MutableMapping, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal, Protocol

from chrys.foundation.platform.paths import display_relpath, resolve_workspace_path
from chrys.service.mutations.diff_entries import (
    CONTENT_OMITTED_BACKUP_REMOVED,
    filter_diff_entry,
    is_hidden_diff_path,
    merge_mutation_source,
)
from chrys.service.mutations.git_state import entry_display_path
from chrys.service.mutations.types import FileHashDiff, FileMutationTextSnapshot, MutationOp

if TYPE_CHECKING:
    from chrys.service.mutations.diff_entries import DiffFileEntry
    from chrys.service.mutations.store import SnapshotStore


logger = logging.getLogger(__name__)

LiveMutationOp = Literal["create", "modify", "delete", "move"]

_OP_STR_TO_MUTATION_OP: dict[str, MutationOp] = {
    "create": MutationOp.CREATE,
    "modify": MutationOp.MODIFY,
    "delete": MutationOp.DELETE,
    "move": MutationOp.MOVE,
}


@dataclass(frozen=True)
class LiveFileMutation:
    """Accumulated live /diff state for one file path."""

    before_text: str
    after_text: str
    operation: LiveMutationOp
    bytes_changed: bool
    before_hash: str | None = None
    after_hash: str | None = None
    source: str = ""
    # SnapshotSkipReason value ("too_large" / "binary") when a side's
    # content backup was withheld by SnapshotPolicy — texts/hashes are
    # then empty/None without meaning "no content".  "" = content
    # available.
    content_omitted: str = ""
    # True when a non-None hash on that endpoint failed to read from disk.
    before_missing: bool = False
    after_missing: bool = False
    # MutationProvenance value of the underlying mutation(s); "" for
    # legacy metadata.  Foreign rows are filtered before reaching the
    # live model, so this is "proven" / "assumed" in practice.
    provenance: str = ""
    contested: bool = False
    last_changed_at: float = 0


def merge_provenance(current: str, latest: str) -> str:
    """Merge provenance values across collapsed live rows, sticky-assumed."""
    from chrys.service.mutations.types import MutationProvenance

    assumed = MutationProvenance.ASSUMED.value
    if current == assumed or latest == assumed:
        return assumed
    return latest or current


def infer_live_op(before_text: str, op_str: str | None) -> LiveMutationOp:
    """Infer the mutation op used by live /diff accumulation."""
    match op_str:
        case "create" | "modify" | "delete" | "move":
            return op_str
        case _:
            return "create" if not before_text else "modify"


def mutation_op_for_live_op(operation: str | None) -> MutationOp:
    """Return the persisted diff operation for a live operation string."""
    return _OP_STR_TO_MUTATION_OP.get(operation or "", MutationOp.MODIFY)


def merge_live_mutation(
    original: LiveFileMutation,
    latest: LiveFileMutation,
) -> LiveFileMutation | None:
    """Return the net live mutation, or ``None`` when it cancels out."""
    existed_at_start = original.operation != "create"
    exists_at_end = latest.operation != "delete"

    if not existed_at_start and not exists_at_end:
        return None

    if not existed_at_start and exists_at_end:
        net_op = "create"
    elif existed_at_start and not exists_at_end:
        net_op = "delete"
    else:
        # Once a MOVE is followed by another live mutation, the net row
        # is treated as a content/state change at the destination path.
        net_op = "modify"

    if existed_at_start != exists_at_end:
        net_bytes_changed = True
    elif original.before_hash is not None or latest.after_hash is not None:
        net_bytes_changed = original.before_hash != latest.after_hash
    elif original.before_text != latest.after_text:
        net_bytes_changed = True
    elif latest.before_text != latest.after_text:
        # Text changed during this mutation but returned to the original
        # decoded content. Without hashes, preserve the historical behavior:
        # treat it as a net-zero live edit.
        net_bytes_changed = False
    else:
        net_bytes_changed = original.bytes_changed or latest.bytes_changed

    if original.before_text == latest.after_text and not net_bytes_changed:
        return None

    return LiveFileMutation(
        before_text=original.before_text,
        after_text=latest.after_text,
        operation=net_op,
        bytes_changed=net_bytes_changed,
        before_hash=original.before_hash,
        after_hash=latest.after_hash,
        source=merge_mutation_source(original.source, latest.source),
        # Sticky: once either side of the net view relies on withheld
        # content, the merged texts stay untruthful.
        content_omitted=latest.content_omitted or original.content_omitted,
        before_missing=original.before_missing,
        after_missing=latest.after_missing,
        # Sticky-assumed: once the net view includes an inferred delta,
        # the merged row stays inferred.  Contested is sticky-True.
        provenance=merge_provenance(original.provenance, latest.provenance),
        contested=original.contested or latest.contested,
        last_changed_at=max(original.last_changed_at, latest.last_changed_at),
    )


def build_live_diff_entries(
    live_mutations: Mapping[str, LiveFileMutation],
    cwd: str,
) -> list[DiffFileEntry]:
    """Build visible diff viewer entries from accumulated live mutations."""
    from chrys.service.mutations.diff_entries import DiffFileEntry, entry_has_visible_change

    entries: list[DiffFileEntry] = []
    for path, mutation in live_mutations.items():
        if is_hidden_diff_path(path):
            continue
        rel_path = display_relpath(path, cwd)
        content_omitted = mutation.content_omitted
        before_text = mutation.before_text
        after_text = mutation.after_text
        if not content_omitted and (mutation.before_missing or mutation.after_missing):
            content_omitted = CONTENT_OMITTED_BACKUP_REMOVED
            before_text = ""
            after_text = ""
        entry = DiffFileEntry(
            path=path,
            rel_path=rel_path,
            operation=mutation_op_for_live_op(mutation.operation),
            old_path=None,
            before_text=before_text,
            after_text=after_text,
            is_binary=False,
            encoding="utf-8",
            bytes_changed=mutation.bytes_changed,
            before_hash=mutation.before_hash,
            after_hash=mutation.after_hash,
            source=mutation.source,
            content_omitted=content_omitted,
            before_available=not content_omitted,
            contested=mutation.contested,
            inferred=mutation.provenance == "assumed",
            last_changed_at=mutation.last_changed_at,
        )
        if entry_has_visible_change(entry):
            entries.append(entry)
    entries.sort(key=lambda entry: entry.rel_path)
    return entries


def merge_live_entries_into_all(
    all_entries: Sequence[DiffFileEntry],
    live_entries: Sequence[DiffFileEntry],
    *,
    live_mutations: Mapping[str, LiveFileMutation] | None = None,
    store: SnapshotStore | None = None,
    entries_filtered: bool = False,
) -> list[DiffFileEntry]:
    """Merge current-turn live entries into the session-wide diff entries."""
    from chrys.service.mutations.diff_entries import DiffFileEntry, read_diff_content

    if entries_filtered:
        merged_entries = list(all_entries)
    else:
        merged_entries = []
        for entry in all_entries:
            filtered = filter_diff_entry(entry)
            if filtered is not None:
                merged_entries.append(filtered)
    by_path = {entry.path: index for index, entry in enumerate(merged_entries)}
    dropped_indices: set[int] = set()
    for live in live_entries:
        filtered_live = filter_diff_entry(live)
        if filtered_live is None:
            continue
        live = filtered_live
        # A fully-skipped MODIFY (both backups withheld, existence
        # unchanged) has no provable net change — the tracker's session
        # summary drops exactly this case, so keep the live All view
        # consistent with the persisted All tab after the turn
        # completes.  Skipped creates/deletes stay: their existence
        # change is a real net change even with (None, None) hashes.
        if (
            live.content_omitted
            and live.before_hash is None
            and live.after_hash is None
            and live.operation is MutationOp.MODIFY
        ):
            continue

        idx = by_path.get(live.path)
        if idx is None:
            by_path[live.path] = len(merged_entries)
            merged_entries.append(live)
            continue

        existing = merged_entries[idx]
        existed_at_start = existing.operation != MutationOp.CREATE
        exists_at_end = live.operation != MutationOp.DELETE

        # Mirror the tracker's skip-aware ``is_net_zero``: an existence
        # flip is a provable net change even when withheld backups leave
        # both hashes None; with existence unchanged, hash inequality
        # decides, and the both-hashes-None case (fully-skipped MODIFY,
        # or an existence bounce-back like skipped CREATE → DELETE)
        # falls back to text equality — no provable change nets out,
        # keeping the live All view consistent with the persisted All
        # tab after the turn completes.
        if existed_at_start != exists_at_end:
            net_bytes_changed = True
        elif existing.before_hash is not None or live.after_hash is not None:
            net_bytes_changed = existing.before_hash != live.after_hash
        else:
            net_bytes_changed = existing.before_text != live.after_text

        if not net_bytes_changed:
            dropped_indices.add(idx)
            continue

        if not existed_at_start and exists_at_end:
            net_op = MutationOp.CREATE
        elif existed_at_start and not exists_at_end:
            net_op = MutationOp.DELETE
        else:
            net_op = MutationOp.MODIFY

        existing_policy = "" if existing.content_omitted == CONTENT_OMITTED_BACKUP_REMOVED else existing.content_omitted
        live_policy = "" if live.content_omitted == CONTENT_OMITTED_BACKUP_REMOVED else live.content_omitted
        policy_omitted = live_policy or existing_policy
        net_before_text = existing.before_text
        net_after_text = live.after_text
        net_is_binary = existing.is_binary or live.is_binary
        net_encoding = existing.encoding
        before_ok = existing.before_available
        if policy_omitted:
            net_content_omitted = policy_omitted
        elif (
            existing.content_omitted == CONTENT_OMITTED_BACKUP_REMOVED
            or live.content_omitted == CONTENT_OMITTED_BACKUP_REMOVED
        ):
            live_mut = live_mutations.get(live.path) if live_mutations is not None else None
            before_ok = False
            before_is_binary = False
            if existing.before_available:
                before_ok = True
                net_before_text = existing.before_text
            elif existing.before_hash is None:
                before_ok = True
                net_before_text = ""
            elif store is not None:
                before_resolved = read_diff_content(store, existing.before_hash, None)
                if before_resolved.available:
                    before_ok = True
                    net_before_text = before_resolved.before_text
                    before_is_binary = before_resolved.is_binary
                    net_encoding = before_resolved.encoding

            after_ok = False
            after_is_binary = False
            if live.content_omitted != CONTENT_OMITTED_BACKUP_REMOVED:
                after_ok = True
                net_after_text = live.after_text
                after_is_binary = live.is_binary
            elif live_mut is not None and not live_mut.after_missing:
                after_ok = True
                net_after_text = live_mut.after_text
            elif live.after_hash is None:
                after_ok = True
                net_after_text = ""
            elif store is not None:
                after_resolved = read_diff_content(store, None, live.after_hash)
                if after_resolved.available:
                    after_ok = True
                    net_after_text = after_resolved.after_text
                    after_is_binary = after_resolved.is_binary
                    net_encoding = after_resolved.encoding

            if before_ok and after_ok:
                net_is_binary = before_is_binary or after_is_binary
                net_content_omitted = ""
            else:
                net_before_text = ""
                net_after_text = ""
                before_ok = False
                net_content_omitted = CONTENT_OMITTED_BACKUP_REMOVED
        else:
            net_content_omitted = ""

        merged_entries[idx] = DiffFileEntry(
            path=existing.path,
            rel_path=existing.rel_path,
            operation=net_op,
            old_path=existing.old_path,
            before_text=net_before_text,
            after_text=net_after_text,
            is_binary=net_is_binary,
            encoding=net_encoding,
            bytes_changed=net_bytes_changed,
            before_hash=existing.before_hash,
            after_hash=live.after_hash,
            source=merge_mutation_source(existing.source, live.source),
            content_omitted=net_content_omitted,
            before_available=before_ok if not policy_omitted else existing.before_available,
            contested=existing.contested or live.contested,
            inferred=existing.inferred or live.inferred,
            last_changed_at=max(existing.last_changed_at, live.last_changed_at),
        )

    if dropped_indices:
        merged_entries = [entry for index, entry in enumerate(merged_entries) if index not in dropped_indices]
    merged_entries.sort(key=lambda entry: entry.rel_path)
    return merged_entries


class LiveDiffToolResult(Protocol):
    """Tool-result event surface needed for live diff accumulation."""

    call_id: str
    metadata: dict[str, Any]


@dataclass(frozen=True)
class LiveDiffOwner:
    """Session and run identity that owns one live mutation snapshot."""

    session_id: str
    session_generation: int
    run_generation: int


def _metadata_bool(value: object, *, default: bool) -> bool:
    """Read a boolean metadata value while preserving explicit ``False``."""
    return value if isinstance(value, bool) else default


def mutation_hashes(value: object) -> FileHashDiff:
    """Read before/after hashes from event metadata."""
    if isinstance(value, FileHashDiff):
        return value
    if value is not None:
        logger.debug("dropping unexpected file_mutation_hashes payload: %r", value)
    return FileHashDiff(before=None, after=None)


class LiveDiffTracker:
    """Accumulate current-turn file mutations for the diff viewer."""

    def __init__(
        self,
        *,
        call_paths: MutableMapping[str, str] | None = None,
        file_mutations: MutableMapping[str, LiveFileMutation] | None = None,
        owner: LiveDiffOwner | None = None,
    ) -> None:
        self.call_paths: MutableMapping[str, str] = call_paths if call_paths is not None else {}
        self.file_mutations: MutableMapping[str, LiveFileMutation] = (
            file_mutations if file_mutations is not None else {}
        )
        self.owner = owner

    def reset_for_run_start(self, owner: LiveDiffOwner) -> None:
        """Clear current-turn state and bind subsequent mutations to *owner*."""
        self.call_paths.clear()
        self.file_mutations.clear()
        self.owner = owner

    def record_tool_start(
        self,
        call_id: str,
        tool_name: str,
        args: dict[str, Any] | None,
        *,
        workspace_cwd: str,
    ) -> None:
        """Remember file-tool paths so results can attach snapshots."""
        if tool_name not in ("write_file", "edit_file") or not args:
            return
        path = args.get("file_path") or args.get("path", "")
        if isinstance(path, str) and path:
            # Match the mutation ledger and shell snapshots before merging:
            # tool paths are relative to the workspace, not the process cwd.
            resolved = resolve_workspace_path(path, base_cwd=workspace_cwd)
            display = entry_display_path(resolved)
            if is_hidden_diff_path(display):
                return
            self.call_paths[call_id] = display

    def record_tool_result(self, event: LiveDiffToolResult) -> bool:
        """Accumulate snapshots and report whether this result carries file state."""
        recorded = False
        metadata = event.metadata
        file_snapshot = metadata.get("file_snapshot")
        if (
            isinstance(file_snapshot, tuple)
            and len(file_snapshot) == 2
            and event.call_id in self.call_paths
            and isinstance(file_snapshot[0], str)
            and isinstance(file_snapshot[1], str)
        ):
            path = self.call_paths[event.call_id]
            if not is_hidden_diff_path(path):
                recorded = True
                before_text, after_text = file_snapshot
                hashes = mutation_hashes(metadata.get("file_mutation_hashes"))
                op = metadata.get("file_mutation_op")
                changed_at = metadata.get("file_changed_at")
                skip = hashes.after_skip or hashes.before_skip
                missing = metadata.get("file_snapshot_missing")
                before_missing = isinstance(missing, tuple) and len(missing) == 2 and bool(missing[0])
                after_missing = isinstance(missing, tuple) and len(missing) == 2 and bool(missing[1])
                self.accumulate_live_mutation(
                    path,
                    before_text,
                    after_text,
                    op if isinstance(op, str) else None,
                    bytes_changed=_metadata_bool(
                        metadata.get("file_bytes_changed"),
                        default=before_text != after_text,
                    ),
                    before_hash=hashes.before,
                    after_hash=hashes.after,
                    content_omitted=skip.value if skip else "",
                    before_missing=before_missing,
                    after_missing=after_missing,
                    last_changed_at=float(changed_at) if isinstance(changed_at, int | float) else 0.0,
                )
        return self.accumulate_shell_snapshots(metadata) or recorded

    def accumulate_live_mutation(
        self,
        path: str,
        before_text: str,
        after_text: str,
        op_str: str | None = None,
        *,
        bytes_changed: bool | None = None,
        before_hash: str | None = None,
        after_hash: str | None = None,
        source: str = "",
        content_omitted: str = "",
        before_missing: bool = False,
        after_missing: bool = False,
        provenance: str = "",
        contested: bool = False,
        last_changed_at: float = 0.0,
    ) -> None:
        """Record a single live file mutation for the current turn."""
        if is_hidden_diff_path(path):
            return
        latest_op = infer_live_op(before_text, op_str)
        latest_bytes_changed = before_text != after_text if bytes_changed is None else bytes_changed
        latest = LiveFileMutation(
            before_text=before_text,
            after_text=after_text,
            operation=latest_op,
            bytes_changed=latest_bytes_changed,
            before_hash=before_hash,
            after_hash=after_hash,
            source=source,
            content_omitted=content_omitted,
            before_missing=before_missing,
            after_missing=after_missing,
            provenance=provenance,
            contested=contested,
            last_changed_at=last_changed_at,
        )
        existing = self.file_mutations.get(path)
        if existing is not None:
            merged = merge_live_mutation(existing, latest)
            if merged is None:
                self.file_mutations.pop(path, None)
            else:
                self.file_mutations[path] = merged
            return

        if latest_op == "modify" and before_text == after_text and not latest_bytes_changed:
            return
        self.file_mutations[path] = latest

    def accumulate_shell_snapshots(self, metadata: dict[str, Any]) -> bool:
        """Accumulate shell-detected file mutations from event metadata."""
        shell_snapshots = metadata.get("shell_file_snapshots")
        if not isinstance(shell_snapshots, dict):
            return False
        recorded = False
        for path, snapshot in shell_snapshots.items():
            if not isinstance(path, str) or is_hidden_diff_path(path):
                continue
            if not isinstance(snapshot, FileMutationTextSnapshot):
                logger.debug("dropping unexpected shell snapshot payload for %r: %r", path, snapshot)
                continue
            recorded = True
            skip = snapshot.after_skip or snapshot.before_skip
            self.accumulate_live_mutation(
                path,
                snapshot.before_text,
                snapshot.after_text,
                snapshot.operation,
                bytes_changed=snapshot.bytes_changed,
                before_hash=snapshot.before_hash,
                after_hash=snapshot.after_hash,
                source=snapshot.source,
                content_omitted=skip.value if skip else "",
                before_missing=snapshot.before_missing,
                after_missing=snapshot.after_missing,
                provenance=snapshot.provenance,
                contested=snapshot.contested,
                last_changed_at=snapshot.last_changed_at,
            )

        return recorded

    def has_live_entries(self) -> bool:
        """Return whether any live mutations are currently tracked."""
        return bool(self.file_mutations)

    def is_owned_by(self, owner: LiveDiffOwner) -> bool:
        """Return whether the tracked mutations belong to *owner*."""
        return self.owner == owner

    def snapshot_file_mutations(self) -> dict[str, LiveFileMutation]:
        """Return an immutable-value snapshot of the current live turn."""
        return dict(self.file_mutations)

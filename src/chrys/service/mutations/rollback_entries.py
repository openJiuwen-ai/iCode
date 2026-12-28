# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Render the inverse changes of the exact file plan pinned by a rollback preview."""

from __future__ import annotations

from typing import TYPE_CHECKING

from chrys.foundation.platform.paths import display_relpath
from chrys.service.mutations.diff import net_operation
from chrys.service.mutations.diff_entries import (
    CONTENT_OMITTED_BACKUP_REMOVED,
    DiffFileEntry,
    decode_diff_content,
    filter_and_dedupe_entries,
    is_hidden_diff_path,
)
from chrys.service.mutations.diff_entries import (
    merge_mutation_source as _merge_source,
)
from chrys.service.mutations.types import EntryTypeChange, FileHashDiff, MutationOp, MutationProvenance

if TYPE_CHECKING:
    from chrys.service.mutations.tracker import MutationTracker
    from chrys.service.mutations.types import RollbackPlan


def _build_cumulative_entries(
    tracker: MutationTracker,
    from_turn_id: int,
    cwd: str,
    *,
    plan: RollbackPlan | None = None,
) -> list[DiffFileEntry]:
    """Aggregate per-file diffs for all turns with ``turn_id >= from_turn_id``.

    Matches :func:`_build_session_entries` semantics but filtered to a
    suffix of the turn history: earliest ``before_hash`` wins, latest
    ``after_hash`` wins, net-zero churn is filtered out.

    Which entries are offered mirrors the rollback plan exactly
    (WYSIWYG): only paths present in
    :meth:`MutationTracker.get_rollback_plan_for_turns` for the same
    window are shown, so every plan-side safety filter (restorability,
    move atomicity) is inherited rather than re-implemented.  Entries
    whose content backup was withheld by SnapshotPolicy are still
    offered when the plan can act on them (delete a skipped create,
    restore a grown/binary file from its stored before-blob), carrying
    ``content_omitted`` so the pane renders a message instead of an
    untruthful empty diff.
    """

    turns = [t for t in tracker.get_all_turns() if t.turn_id >= from_turn_id]
    if not turns:
        return []

    if plan is None:
        plan = tracker.get_rollback_plan_for_turns({t.turn_id for t in turns})
    plan_snaps = dict(plan.entries)
    result: dict[str, FileHashDiff] = {}
    old_paths: dict[str, str] = {}
    sources: dict[str, str] = {}
    inferred_paths: set[str] = set()

    for turn in sorted(turns, key=lambda t: t.turn_id):
        for m in turn.mutations:
            if m.provenance is MutationProvenance.FOREIGN or m.proves_no_change:
                continue
            path = plan.path_for(m.path)
            old = plan.path_for(m.old_path) if m.old_path else None
            if old and old != path and not is_hidden_diff_path(old):
                old_paths[path] = old
            # The plan owns the earliest pre-image and eligibility. Fold only
            # the latest endpoint and attribution across its verified aliases.
            for entry in (path, old) if old and old != path else (path,):
                snap = plan_snaps.get(entry)
                if snap is None:
                    continue
                if m.provenance is MutationProvenance.ASSUMED:
                    inferred_paths.add(entry)
                sources[entry] = _merge_source(sources.get(entry, ""), m.source.value)
                # A later interrupted file tool may have observed another
                # version. Use the same shell endpoint the plan will verify.
                endpoint = plan.endpoints.get(entry)
                if endpoint is not None:
                    after, skip, link = endpoint.digest, endpoint.skip, endpoint.is_symlink
                elif entry in result and m.endpoints_match:
                    # An interrupted edit may have only observed a temporary
                    # version. Keep the prior change for the live comparison.
                    continue
                elif entry == path:
                    after, skip, link = m.after_hash, m.after_skip, m.after_symlink
                else:
                    after, skip, link = None, None, False
                diff_type = EntryTypeChange if link is not None and snap.is_symlink != link else FileHashDiff
                result[entry] = diff_type(
                    before=snap.content_hash if snap.existed else None,
                    before_skip=snap.skip_reason,
                    after=after,
                    after_skip=skip,
                )

    filtered = {path: diff for path, diff in result.items() if not diff.is_net_zero}
    if not filtered:
        return []

    store = tracker.store
    entries: list[DiffFileEntry] = []
    for file_path, diff in filtered.items():
        if file_path in plan.endpoints or plan.blocked_by_missing_backup:
            after_bytes = store.read_blob(diff.after) if diff.after else None
        else:
            # File tools restore the selected snapshot even if the user
            # edited the file afterwards. Show what would be overwritten.
            snap = plan_snaps[file_path]
            live, after_bytes = store.preview_file(snap)
            kind = EntryTypeChange if live.is_symlink != snap.is_symlink else FileHashDiff
            diff = kind(
                before=diff.before, before_skip=diff.before_skip, after=live.content_hash, after_skip=live.skip_reason
            )
            if diff.is_net_zero:
                continue
        before_bytes = store.read_blob(diff.before) if diff.before else None
        content = decode_diff_content(diff.before, diff.after, before_bytes, after_bytes)
        op = net_operation(diff)
        rel = display_relpath(file_path, cwd)

        entries.append(
            DiffFileEntry(
                path=file_path,
                rel_path=rel,
                operation=op,
                old_path=old_paths.get(file_path),
                before_text=content.before_text,
                after_text=content.after_text,
                is_binary=content.is_binary,
                encoding=content.encoding,
                bytes_changed=True,
                before_hash=diff.before,
                after_hash=diff.after,
                source=sources.get(file_path, ""),
                # Only the after side can be skip-marked here — a
                # before-side skip makes the earliest snapshot
                # non-restorable, which the filter above already drops.
                content_omitted=diff.after_skip.value
                if diff.after_skip
                else (CONTENT_OMITTED_BACKUP_REMOVED if not content.available else ""),
                inferred=file_path in inferred_paths,
            ),
        )

    entries.sort(key=lambda e: e.rel_path)
    return entries


def _invert_entry(entry: DiffFileEntry) -> DiffFileEntry:
    """Return the reverse of ``entry`` — what the revert will apply.

    Swaps ``before_text`` ↔ ``after_text`` and flips the operation:

    - ``CREATE`` (file was created) → ``DELETE`` (revert will remove it)
    - ``DELETE`` (file was deleted) → ``CREATE`` (revert will restore it)
    - ``MODIFY`` stays ``MODIFY``, but texts are swapped (revert writes
      the pre-range content)

    ``old_path`` is cleared: the reverse of a MOVE A→B is naturally
    represented by the already-emitted pair (``DELETE`` at B plus
    ``CREATE`` at A) that :func:`_build_cumulative_entries` produces.
    Carrying the forward-direction ``old_path`` annotation through
    would mis-label those entries.
    """
    if entry.operation is MutationOp.CREATE:
        new_op = MutationOp.DELETE
    elif entry.operation is MutationOp.DELETE:
        new_op = MutationOp.CREATE
    else:
        new_op = entry.operation

    return DiffFileEntry(
        path=entry.path,
        rel_path=entry.rel_path,
        operation=new_op,
        old_path=None,
        before_text=entry.after_text,
        after_text=entry.before_text,
        is_binary=entry.is_binary,
        encoding=entry.encoding,
        bytes_changed=entry.bytes_changed,
        before_hash=entry.after_hash,
        after_hash=entry.before_hash,
        source=entry.source,
        content_omitted=entry.content_omitted,
        contested=entry.contested,
        inferred=entry.inferred,
    )


def _entries_for_target(
    tracker: MutationTracker,
    target_turn: int,
    cwd: str,
    *,
    plan: RollbackPlan | None = None,
) -> list[DiffFileEntry]:
    """Build the diff entries shown when the user previews keeping ``target_turn`` turns.

    The diff represents **what the workspace will look like AFTER the
    revert** compared to the current state — i.e. the inverse of the
    cumulative changes made across turns with ``tracker_turn_id >
    target_turn``.  We reuse the same "All"-tab aggregation (filtered
    to turns that would be discarded) and then invert each entry:
    created files become deletions, deleted files become creations,
    and modifies swap their before/after texts.  The effect is that
    "left" in the viewer shows the current on-disk content and "right"
    shows what the file will contain after the revert is applied.

    Under the "keep N turns" convention, ``target_turn = 0`` aggregates
    every tracker turn (discard everything); ``target_turn = N >= 1``
    aggregates tracker turns with ``turn_id >= target_turn + 1``.
    ``turn_id`` matches against tracker entries directly (NOT treated
    as an index into ``get_all_turns()``) — the two are kept in sync
    by the engine (``start_turn(self._turn_number)`` uses the same
    counter that names snapshot files and history turn markers), so a
    ``turn_id`` lookup is both correct and gap-safe.
    """
    all_turns = tracker.get_all_turns()
    if target_turn < 0 or not all_turns:
        return []

    first_turn_id = min(t.turn_id for t in all_turns) if target_turn == 0 else target_turn + 1
    forward = _build_cumulative_entries(tracker, first_turn_id, cwd, plan=plan)
    return [_invert_entry(e) for e in forward]


def render_plan_entries(
    tracker: MutationTracker, target_turn: int, cwd: str, plan: RollbackPlan | None
) -> tuple[list[DiffFileEntry], RollbackPlan | None]:
    if plan is None:
        return [], None
    entries = _entries_for_target(tracker, target_turn, cwd, plan=plan)
    return filter_and_dedupe_entries(entries), plan

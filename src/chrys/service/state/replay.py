# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Resolve the restore location and project one accepted checkpoint for display."""

from __future__ import annotations

import asyncio
import os
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal

from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.todos import parse_todo_items
from chrys.foundation.trajectory.metadata import OPERATION_ID_KEY
from chrys.foundation.util.abandonable import run_abandonable
from chrys.service.mutations.file_snapshot import (
    FileSnapshotKey,
    FileSnapshotPayload,
    FileSnapshotRef,
    should_externalize_snapshot,
    snapshot_payload_from_hashes,
)
from chrys.service.mutations.live_diff import mutation_hashes
from chrys.service.mutations.store import SnapshotStore
from chrys.service.workspaces.paths import resolve_workspace_directory

if TYPE_CHECKING:
    from chrys.foundation.events.types import SessionRestored
    from chrys.foundation.models.todos import TodoItem
    from chrys.foundation.models.workspace import Workspace
    from chrys.service.context.providers.history import CompressedBlock
    from chrys.service.state.store import SessionMeta, SessionReplay, SessionTranscript, StateStore
    from chrys.service.workspaces.registry import RegistrySnapshot


@dataclass(frozen=True, slots=True)
class RestoreLocation:
    path: str
    workspace: Workspace | None
    resolved: str | None

    @classmethod
    def check(cls, saved_cwd: str, workspace: Workspace | None) -> RestoreLocation:
        """Only a named workspace replaces a saved directory with its resolved primary."""
        if workspace is not None:
            path = workspace.primary_cwd
            return cls(path, workspace, resolve_workspace_directory(path))
        return cls(saved_cwd, None, saved_cwd if os.path.isdir(saved_cwd) else None)


@dataclass(frozen=True, slots=True)
class HistoryView:
    meta: SessionMeta | None
    transcript: SessionTranscript
    has_messages: bool
    blocks: tuple[CompressedBlock, ...]
    todos: tuple[TodoItem, ...]
    snapshots: dict[FileSnapshotKey, list[FileSnapshotPayload]]
    retry: Literal["retry", "continue"] | None


def _retry_action(transcript: SessionTranscript) -> Literal["retry", "continue"] | None:
    for message in reversed(transcript.messages):
        attrs = message.get("additional_properties") or {}
        marker = attrs.get(HistoryMarkerKind.KEY)
        if marker == HistoryMarkerKind.TURN:
            continue
        if marker == HistoryMarkerKind.INTERRUPTED:
            return "retry" if attrs.get("_interrupted_by") == "error" else "continue"
        break
    return None


class SessionHistory:
    """Read a session without opening an engine or retaining its history."""

    def __init__(self, store: StateStore | None) -> None:
        self._store = store

    async def location(
        self, session_id: str, snapshot: RegistrySnapshot, saved_cwd: str | None
    ) -> RestoreLocation | None:
        if saved_cwd is None:
            if self._store is None:
                return None
            try:
                meta = await self._store.load_session_meta(session_id, prefer_recovery=True)
            except Exception:
                # The actual restore reports checkpoint read failures.
                return None
            if meta is None:
                return None
            session_id, saved_cwd = meta.session_id, meta.primary_cwd
        workspace = snapshot.session_workspace(session_id)
        if not saved_cwd and workspace is None:
            return None
        return await run_abandonable("icode-workspace-folders", RestoreLocation.check, saved_cwd, workspace)

    async def replay(self, event: SessionRestored) -> HistoryView | None:
        if not event.session_id:
            return None
        loaded = event.replay
        if loaded is None and self._store is not None:
            loaded = await self._store.load_session_for_replay(
                event.session_id, prefer_recovery=event.recovered_from_sidecar
            )
        if loaded is None:
            return None
        return await asyncio.to_thread(self._project, event.session_id, loaded)

    def _project(self, session_id: str, replay: SessionReplay) -> HistoryView:
        from chrys.service.session.persistence import has_real_messages

        state, transcript = replay.state, replay.transcript
        return HistoryView(
            replay.meta,
            transcript,
            has_real_messages(state),
            tuple(state.get("compressed_msgs", ())),
            parse_todo_items(state.get("chrys_todos")),
            self.file_snapshots(session_id, transcript.messages, state) if transcript.messages else {},
            _retry_action(transcript),
        )

    def live_file_snapshot(self, session_id: str, metadata: dict[str, Any]) -> FileSnapshotPayload | None:
        """Keep small tool results inline and reuse the recorded blobs for large edits."""
        snapshot = metadata.get("file_snapshot")
        if not isinstance(snapshot, tuple) or len(snapshot) != 2:
            return None
        before, after = snapshot
        if not isinstance(before, str) or not isinstance(after, str):
            return None
        missing = metadata.get("file_snapshot_missing")
        hashes = mutation_hashes(metadata.get("file_mutation_hashes"))
        if isinstance(missing, tuple) and len(missing) == 2 and any(missing):
            return FileSnapshotRef(None, hashes.before, hashes.after, missing=True)
        if self._store is None or not session_id or (hashes.before is None and hashes.after is None):
            return before, after
        if not should_externalize_snapshot((before, after)):
            return before, after
        try:
            directory = SnapshotStore(self._store.session_dir(session_id)).mutations_dir
        except Exception:
            return before, after
        return FileSnapshotRef(directory, hashes.before, hashes.after)

    def file_snapshots(
        self,
        session_id: str,
        messages: list[dict],
        state: dict[str, Any] | None,
    ) -> dict[FileSnapshotKey, list[FileSnapshotPayload]]:
        """Pair file diffs by operation identity, retaining positional replay for legacy records."""
        if self._store is None:
            return {}
        try:
            from chrys.service.mutations.tracker import MutationTracker

            mutations_data = state.get("chrys_mutations") if state is not None else None
            if not mutations_data:
                return {}

            # Route through the store so the folder derivation matches
            # wherever the session was actually saved (handles short/long
            # ids and alternate store roots, e.g. in tests).
            session_dir = self._store.session_dir(session_id)
            store = SnapshotStore(session_dir)
            tracker = MutationTracker.deserialize(mutations_data, store)
            edit_snapshot_refs = tracker.get_file_edit_snapshot_refs()
            if not edit_snapshot_refs:
                return {}

            _file_tools = {"edit_file", "write_file"}
            fw_calls: list[tuple[str, str | None]] = []
            for message_item in messages:
                if message_item.get("role") != "assistant":
                    continue
                additional = message_item.get("additional_properties")
                if isinstance(additional, dict) and HistoryMarkerKind.KEY in additional:
                    # Marker payloads are chrome that replay never renders;
                    # the tracker records snapshots only for executed calls,
                    # so a marker-carried call must not shift the zip.
                    continue
                for c in message_item.get("contents", []):
                    if isinstance(c, dict) and c.get("type") == "function_call":
                        name = c.get("name", "")
                        cid = c.get("call_id", "")
                        if name in _file_tools and cid:
                            extra = c.get("additional_properties")
                            operation_id = extra.get(OPERATION_ID_KEY) if isinstance(extra, dict) else None
                            fw_calls.append((cid, operation_id if isinstance(operation_id, str) else None))

            # Positional pairing: fw_calls[i] ↔ edit_snapshots[i].  Bucket
            # into per-call_id lists so duplicate call_ids each keep their
            # own snapshot.  ``zip(..., strict=False)`` silently truncates if
            # the lists disagree in length — preserves existing fail-soft
            # semantics when history and tracker data are out of sync.
            buckets: dict[FileSnapshotKey, list[FileSnapshotPayload]] = {}
            for snap_ref in edit_snapshot_refs:
                if snap_ref.tool_operation_id:
                    buckets.setdefault(("operation", snap_ref.tool_operation_id), []).append(
                        snapshot_payload_from_hashes(store.mutations_dir, snap_ref.before, snap_ref.after)
                    )
            for (cid, call_operation_id), snap_ref in zip(fw_calls, edit_snapshot_refs, strict=False):
                if snap_ref.tool_operation_id:
                    continue
                # Tool calls carried operation ids before mutations did, and
                # replay looks a stamped call up by its operation: an unstamped
                # record follows the call it pairs with.
                key: FileSnapshotKey = ("operation", call_operation_id) if call_operation_id else cid
                buckets.setdefault(key, []).append(
                    snapshot_payload_from_hashes(store.mutations_dir, snap_ref.before, snap_ref.after)
                )
            return buckets
        except Exception:
            return {}

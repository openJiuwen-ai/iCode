# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Helpers for rollback snapshot files and turn prompt previews."""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from functools import cache
from pathlib import Path
from typing import TYPE_CHECKING

from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.plugins import MANAGED_PLUGIN_BINDINGS_KEY, MANAGED_PLUGIN_HISTORY_KEY
from chrys.foundation.models.turns import is_human_user_message
from chrys.foundation.util.lock import FileLock
from chrys.foundation.util.session_ids import same_session_id
from chrys.service.mutations.path_identity import ParentChain
from chrys.service.mutations.tracker import CheckpointMoves, MutationTracker
from chrys.service.session.history import SessionHistoryManager, shortcut_pin_from_contents
from chrys.service.session.persistence import has_real_messages
from chrys.service.state._session_files import (
    SESSION_WRITE_LOCK_TIMEOUT_SECONDS,
    atomic_copy_file,
    dump_session_envelope,
    parse_snapshot_turn,
    read_session_envelope,
    validated_checkpoint,
)
from chrys.service.state._session_meta import resolve_session_kind
from chrys.service.state.serializers import deserialize_state, serialize_message
from chrys.service.trajectory.state import TurnRecord, turn_records

if TYPE_CHECKING:
    from collections.abc import Iterable, Iterator, Sequence

    from chrys.kernel import Message
    from chrys.service.context.providers.history import CompressedBlock

logger = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class SnapshotAgent:
    name: str
    profile_id: str
    primary_cwd: str
    has_plugin_bindings: bool = False


def _snapshot_agent(meta: object, state: object) -> SnapshotAgent | None:
    if not isinstance(meta, dict) or not isinstance(name := meta.get("agent_profile", ""), str):
        return None
    return SnapshotAgent(
        name,
        meta.get("agent_profile_id", ""),
        meta.get("primary_cwd", ""),
        isinstance(state, dict) and bool(state.get(MANAGED_PLUGIN_BINDINGS_KEY)),
    )


@dataclass(frozen=True, slots=True)
class RollbackSnapshot:
    """The complete primary checkpoint to publish and its trajectory registry."""

    payload: str
    agent: SnapshotAgent | None
    moves: CheckpointMoves
    turns: list[TurnRecord]
    """The registry as of that turn; empty when the snapshot predates the registry."""

    def release_payload(
        self,
        primary: Path,
        keys: list[str],
        parents: dict[tuple[int, int, str, float], ParentChain],
        reverted: list[str],
    ) -> str:
        """Under the write lock, preserve metadata edits but never patch another checkpoint."""
        _, current = read_session_envelope(primary)
        published = json.loads(self.payload)
        if (
            current is None
            or current["meta"]["session_id"] != published["meta"]["session_id"]
            or current["state"] != published["state"]
        ):
            raise ValueError("Rollback checkpoint changed during file restoration")
        ledger = current["state"].get("chrys_mutations") or {}
        if reverted and ledger.get("turns"):
            ledger["reverted_claims"] = reverted
        for key in keys:
            del ledger["snapshots"][key]["from_before_unbacked_move"]
        if parents:
            for turn in ledger.get("turns", []):
                for index, row in enumerate(turn["mutations"]):
                    occurrence = (turn["turn_id"], index, row["path"], row["timestamp"])
                    if occurrence in parents:
                        row["restored_parent"] = [list(pair) for pair in parents[occurrence]]
        return dump_session_envelope(current)


def rollback_snapshot_paths(session_dir: Path | None) -> list[Path]:
    """Return rollback snapshot files sorted by their filename turn."""
    if session_dir is None:
        return []
    snap_dir = session_dir / "snapshots"
    if not snap_dir.is_dir():
        return []
    return sorted(
        (p for p in snap_dir.glob("*.json") if parse_snapshot_turn(p) >= 1),
        key=parse_snapshot_turn,
    )


def rollback_snapshot_path(session_dir: Path | None, turn: int) -> Path | None:
    """Return the rollback snapshot path for *turn*."""
    if session_dir is None:
        return None
    return session_dir / "snapshots" / f"turn_{turn}.json"


def prune_rollback_snapshots(session_dir: Path | None, keep: int) -> None:
    """Drop rollback snapshots older than the newest *keep* entries."""
    if session_dir is None:
        return
    snap_dir = session_dir / "snapshots"
    if not snap_dir.is_dir():
        return

    effective_keep = max(1, keep)
    snaps = rollback_snapshot_paths(session_dir)
    if len(snaps) <= effective_keep:
        return
    for old in snaps[:-effective_keep]:
        try:
            old.unlink()
        except OSError:
            logger.debug("Failed to prune rollback snapshot %s", old, exc_info=True)


def write_rollback_snapshot(
    *,
    session_dir: Path | None,
    session_id: str | None,
    turn_number: int,
    keep: int,
    lock_path: Path | None,
) -> None:
    """Atomically copy ``session.json`` to the current turn snapshot."""
    if session_dir is None or session_id is None:
        return
    session_file = session_dir / "session.json"
    if not session_file.exists():
        return
    snapshot_path = rollback_snapshot_path(session_dir, turn_number)
    if snapshot_path is None or lock_path is None:
        return
    try:
        with FileLock(lock_path, timeout=SESSION_WRITE_LOCK_TIMEOUT_SECONDS):
            if not session_file.exists():
                return
            atomic_copy_file(session_file, snapshot_path)
    except TimeoutError:
        logger.warning("Timed out acquiring session lock for rollback snapshot %s", snapshot_path, exc_info=True)
        return
    except OSError:
        logger.warning("Failed to write rollback snapshot %s", snapshot_path, exc_info=True)
        return
    prune_rollback_snapshots(session_dir, keep)


def snapshot_target_turns(session_dir: Path | None) -> set[int]:
    """Return rollback target turns implied by on-disk snapshots."""
    turns: set[int] = set()
    for path in rollback_snapshot_paths(session_dir):
        turn = snapshot_target_turn(path)
        if turn is not None and turn >= 1:
            turns.add(turn)
    return turns


def rollback_snapshot_for_target(session_dir: Path, target_turn: int) -> Path | None:
    """Choose the newest filename representing this target, including legacy layouts."""
    matches = (path for path in rollback_snapshot_paths(session_dir) if snapshot_target_turn(path) == target_turn)
    return max(matches, key=parse_snapshot_turn, default=None)


def read_rollback_snapshot(
    chosen: Path,
    target_turn: int,
    session_id: str,
    overlays: dict[str, str],
    *,
    tracker: MutationTracker | None,
    managed_plugin_influence: bool = False,
) -> RollbackSnapshot | None:
    """Verify and prepare the exact bytes read under the publication lock."""
    try:
        raw, envelope = read_session_envelope(chosen)
        envelope = validated_checkpoint(envelope)
        if envelope is None:
            raise ValueError("invalid checkpoint")
        state, meta = envelope.get("state"), envelope["meta"]
        if not isinstance(state, dict) or not same_session_id(meta.get("session_id"), session_id):
            raise ValueError("invalid session state or identity")
        if resolve_session_kind(meta) != "chat":
            raise ValueError("expected a chat snapshot")
        payload_turn = _payload_turn(state)
        if (payload_turn if payload_turn is not None else _filename_target(chosen)) != target_turn:
            return None
        decoded = deserialize_state(state)
        if not has_real_messages(decoded):
            raise ValueError("empty history")

        history = SessionHistoryManager()
        history.bind(decoded)
        added_boundary = history.close_unfinished_turn(completed_turn=target_turn)
        if added_boundary:
            # Preserve unknown fields on the original messages and envelope.
            state["messages"].append(serialize_message(history.messages[-1]))
        snapshots = (state.get("chrys_mutations") or {}).get("snapshots")
        moves = tracker.protect_checkpoint(target_turn, snapshots) if tracker and snapshots else CheckpointMoves()
        if (
            moves.changed
            or added_boundary
            or type(state.get("turn_counter")) is not int
            or state["turn_counter"] != target_turn
            or overlays
            or managed_plugin_influence
        ):
            state["turn_counter"] = target_turn
            if managed_plugin_influence:
                state[MANAGED_PLUGIN_HISTORY_KEY] = True
            meta.update(overlays)
            payload = dump_session_envelope(envelope)
        else:
            payload = raw.decode("utf-8")
        return RollbackSnapshot(payload, _snapshot_agent(meta, state), moves, turn_records(state))
    except FileNotFoundError, NotADirectoryError:
        return None
    except (OSError, KeyError, ValueError, TypeError, AttributeError, RecursionError) as exc:
        raise ValueError(f"Snapshot for turn {target_turn} is unreadable.") from exc


def snapshot_target_turn(path: Path) -> int | None:
    """Return the turn count represented by a rollback snapshot.

    Modern snapshots are taken at the start of turn ``N`` and therefore
    contain ``state.turn_counter == N - 1``.  Older snapshots were named
    after the completed turn and contain ``state.turn_counter == N``.
    Reading the payload first keeps both layouts usable.  Malformed
    prefixed snapshots fall back to the modern filename convention;
    malformed bare numeric snapshots fall back to the legacy after-turn
    convention (``1.json`` means turn 1).
    """
    turn, _ = snapshot_target(path)
    if turn is not None:
        return turn
    return _filename_target(path)


def _filename_target(path: Path) -> int | None:
    snapshot_turn = parse_snapshot_turn(path)
    if snapshot_turn >= 1:
        return snapshot_turn if _is_legacy_numeric_snapshot_name(path) else snapshot_turn - 1
    return None


def _is_legacy_numeric_snapshot_name(path: Path) -> bool:
    stem = path.stem
    return bool(stem) and stem.isdecimal()


def snapshot_target(path: Path) -> tuple[int | None, SnapshotAgent | None]:
    """Read both preflight facts in the same scan. Publication rechecks them under the write lock."""
    return _snapshot_facts(path)[:2]


def intermediate_rollback_notices(
    session_dir: Path | None, session_id: str, target: int, current: int
) -> Iterator[tuple[int, object]]:
    """Only reopen intervening checkpoints flagged by the existing target scan."""
    if current <= target + 1:
        return
    for path in rollback_snapshot_paths(session_dir):
        turn, _, has_notices = _snapshot_facts(path)
        if not has_notices or turn is None or not target < turn < current:
            continue
        try:
            _, raw = read_session_envelope(path)
            envelope = validated_checkpoint(raw)
            if envelope is None or not same_session_id(envelope["meta"].get("session_id"), session_id):
                continue
            state = envelope.get("state", {})
            if _payload_turn(state) == turn:
                yield turn, state.get("chrys_workspace_baseline")
        except OSError, ValueError, RecursionError:
            logger.debug("Cannot recover rollback reminders from %s", path, exc_info=True)


def _snapshot_facts(path: Path) -> tuple[int | None, SnapshotAgent | None, bool]:
    try:
        stat = path.stat()
    except OSError:
        return None, None, False
    return _cached_snapshot_target(path, stat.st_mtime_ns, stat.st_size)


@cache
def _cached_snapshot_target(path: Path, mtime_ns: int, size: int) -> tuple[int | None, SnapshotAgent | None, bool]:
    # A replaced whole-file snapshot gets a new key, including when its turn number is reused.
    _ = mtime_ns, size
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except ValueError, OSError, RecursionError:
        return None, None, False
    if not isinstance(raw, dict):
        return None, None, False
    state = raw.get("state")
    baseline = state.get("chrys_workspace_baseline") if isinstance(state, dict) else None
    has_notices = isinstance(baseline, dict) and bool(baseline.get("pending_safety"))
    return (
        _payload_turn(state if isinstance(state, dict) else raw),
        _snapshot_agent(raw.get("meta"), state),
        has_notices,
    )


def _payload_turn(state: dict[str, object]) -> int | None:
    counter = _nonnegative_int(state.get("turn_counter"))
    if counter is not None:
        if counter > 0 or not _state_has_messages(state):
            return counter
        return _max_marker_turn(state)
    return _max_marker_turn(state)


def _nonnegative_int(value: object) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, str):
        try:
            parsed = int(value)
        except ValueError:
            return None
        return parsed if parsed >= 0 else None
    return None


def _state_has_messages(state: dict[str, object]) -> bool:
    messages = state.get("messages")
    return isinstance(messages, list) and bool(messages)


def _max_marker_turn(state: dict[str, object]) -> int | None:
    messages = state.get("messages")
    if not isinstance(messages, list):
        return None
    max_turn: int | None = None
    for message in messages:
        if not isinstance(message, dict):
            continue
        additional = message.get("additional_properties")
        if not isinstance(additional, dict):
            continue
        turn = _nonnegative_int(additional.get("_turn"))
        if turn is not None and (max_turn is None or turn > max_turn):
            max_turn = turn
    return max_turn


def scan_turn_prompts(messages: Sequence[Message], out: dict[int, str], *, for_draft: bool = False) -> None:
    """Walk messages and fill ``out[turn] = first_user_prompt``.

    Synthetic ``continue`` nudges are skipped — a crash-leftover nudge
    would otherwise label a rollback preview "continue".
    """
    pending: list[str] = []
    for message in messages:
        ap = message.additional_properties or {}
        kind = ap.get(HistoryMarkerKind.KEY)
        if kind == HistoryMarkerKind.TURN:
            idx = ap.get("_turn")
            if isinstance(idx, int) and pending and idx not in out:
                out[idx] = pending[0]
            pending = []
            continue
        if kind is not None:
            continue
        if is_human_user_message(message):
            if shortcut_pin_from_contents(message.contents, ap) is not None:
                # The plain-text draft cannot carry the shortcut pin. Keep its turn
                # occupied so a later prompt cannot take its place on rollback.
                pending.append("" if for_draft else ap.get(HistoryMarkerKind.TYPED_TEXT_KEY, ""))
                continue
            text = (message.text or "").strip()
            if text:
                pending.append(text)


def turn_prompt_previews(
    messages: Sequence[Message],
    compressed_blocks: Iterable[CompressedBlock],
    *,
    for_draft: bool = False,
) -> dict[int, str]:
    """Return ``{turn_number: first_user_prompt}`` from live and compressed history."""
    result: dict[int, str] = {}
    try:
        scan_turn_prompts(messages, result, for_draft=for_draft)
        for block in compressed_blocks:
            scan_turn_prompts(list(block.messages or []), result, for_draft=for_draft)
    except Exception:
        return {}
    return result

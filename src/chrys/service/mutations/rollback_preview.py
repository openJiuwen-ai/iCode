# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The same rollback window and peer exclusions for interactive and remote previews."""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Callable

    from chrys.service.mutations.coordination import MutationCoordinator
    from chrys.service.mutations.tracker import MutationTracker
    from chrys.service.mutations.types import FileSnapshot, RollbackPlan, ShellEndpoint


def plan_for_target(tracker: MutationTracker, target_turn: int) -> RollbackPlan | None:
    """Keep the first target_turn turns, including when tracker ordinals have gaps."""
    all_turns = tracker.get_all_turns()
    if target_turn < 0 or not all_turns:
        return None
    turn_ids = {t.turn_id for t in all_turns if target_turn == 0 or t.turn_id > target_turn}
    if not turn_ids:
        return None
    return tracker.get_rollback_plan_for_turns(turn_ids)


def peer_check(
    tracker: MutationTracker,
    coordinator: MutationCoordinator | None,
    session_id: str | None = None,
) -> Callable[[RollbackPlan, str], RollbackPlan]:
    def augment(plan: RollbackPlan, cwd: str) -> RollbackPlan:
        if coordinator is None:
            from chrys.service.mutations.coordination import guard_inherited_files

            return guard_inherited_files(tracker, plan, session_id)
        return coordinator.augment_rollback_plan(tracker, plan, scope_paths=[cwd], fallback_root=cwd)

    return augment


def preview_plan(
    tracker: MutationTracker,
    target_turn: int,
    cwd: str,
    augment: Callable[[RollbackPlan, str], RollbackPlan] | None,
) -> RollbackPlan | None:
    plan = plan_for_target(tracker, target_turn)
    if plan is None:
        return None
    if augment is not None:
        plan = augment(plan, cwd)
    return tracker.preview_rollback(plan, hide_matched=True)


@dataclass(frozen=True)
class RollbackPreview:
    """A single-use selection. The backend retains the evidence behind this view."""

    preview_id: str
    session_id: str
    target_turn: int
    paths: tuple[str, ...]
    recovery_only: tuple[str, ...]
    exclusions: tuple[tuple[str, str], ...]
    warnings: tuple[str, ...]
    blocked: bool

    def require_session(self, session_id: str | None) -> None:
        if self.session_id != session_id:
            raise ValueError("The rollback preview belongs to a different session.")


def _probe(
    tracker: MutationTracker, path: str, saved: FileSnapshot, expected: ShellEndpoint | None = None
) -> tuple[ShellEndpoint, bool]:
    from chrys.service.mutations.store import entry_version
    from chrys.service.mutations.types import ShellEndpoint, SnapshotSkipReason

    # Bind the directory entry before reading the contents. A failed stat
    # cannot authorize a write, even if a subsequent read succeeds.
    try:
        revision = entry_version(path)
    except OSError:
        return ShellEndpoint(None, False, SnapshotSkipReason.UNREADABLE), False
    if expected is not None:
        # A direct Shell restore already knows the required contents.
        return replace(expected, revision=revision), False
    live = tracker.store.probe(path)
    endpoint = ShellEndpoint(live.content_hash, live.is_symlink, live.skip_reason, revision, file_tool=True)
    return endpoint, endpoint.matches(saved) and (not saved.is_symlink or tracker.store.link_kind_matches(saved))


@dataclass(frozen=True)
class FileEvidence:
    """The eligible set, backup identities and bounded probes of the live endpoints."""

    entries: tuple[tuple[str, str | None, bool, ShellEndpoint], ...] = ()
    recovery: tuple[tuple[str, str | None], ...] = ()
    recovery_only: tuple[str, ...] = ()
    exclusions: tuple[tuple[str, str], ...] = ()
    warnings: tuple[str, ...] = ()
    blocked: bool = False
    cancelled: frozenset[str] = frozenset()

    @classmethod
    def capture(cls, tracker: MutationTracker, plan: RollbackPlan | None) -> tuple[FileEvidence, RollbackPlan | None]:
        from chrys.service.mutations.types import RollbackExclusionReason, SnapshotSkipReason

        if plan is None:
            return cls(), None
        endpoints = {}
        unavailable = {}
        matched = set()
        for path, saved in plan.entries:
            endpoint, matches = _probe(tracker, path, saved)
            if endpoint.skip is SnapshotSkipReason.UNREADABLE or (endpoint.skip is not None and not endpoint.revision):
                unavailable[path] = RollbackExclusionReason.UNVERIFIED_CONTENT
            else:
                endpoints[path] = endpoint
                if matches:
                    matched.add(path)
        if unavailable:
            plan = plan.exclude_unavailable(unavailable).exclude_blocked_moves()
        if matched:
            plan = plan.without_matched(matched)
        evidence = cls(
            entries=tuple(
                (path, saved.content_hash, saved.is_symlink, endpoints[path]) for path, saved in plan.entries
            ),
            recovery=tuple((snap.path, snap.content_hash) for snap in plan.recovery_snapshots),
            recovery_only=plan.recovery_only_paths(),
            exclusions=tuple((path, reason.value) for path, reason in plan.exclusions),
            warnings=tuple(warning.code for warning in plan.warnings),
            blocked=plan.blocked_by_missing_backup,
            cancelled=frozenset(plan.path_for(snap.path) for snap in plan.cancelled_edits),
        )
        return evidence, plan

    @classmethod
    def for_direct_writes(
        cls, tracker: MutationTracker, plan: RollbackPlan, only_paths: set[str] | None
    ) -> FileEvidence:
        """Bind versions without applying picker filters or hiding individual restore failures."""
        return cls(
            entries=tuple(
                (path, saved.content_hash, saved.is_symlink, _probe(tracker, path, saved, plan.endpoints.get(path))[0])
                for path, saved in plan.selected_entries(only_paths)
            )
        )

    def matched_omissions(self, tracker: MutationTracker, plan: RollbackPlan) -> set[str]:
        """Only suppress hidden no-ops that still match after the restore."""
        visible = {row[0] for row in self.entries}
        visible.update(path for path, _ in self.exclusions)
        return {path for path, saved in plan.entries if path not in visible and _probe(tracker, path, saved)[1]}

    def guard_writes(self, plan: RollbackPlan) -> RollbackPlan:
        """Extend the existing final write checks to file-tool edits as well as shell edits."""
        from chrys.service.mutations.types import SnapshotSkipReason

        endpoints = dict(plan.endpoints)
        versions = {}
        for path, _, _, live in self.entries:
            # A failed stat has no version. A directory still has an identity,
            # so the store can report why a file cannot be restored over it.
            versions[path] = None if not live.revision and live.skip is SnapshotSkipReason.UNREADABLE else live.revision
            # Preserve the original Shell or inherited content requirement.
            # A confirmed inode belongs to one name, never to the whole group.
            if path not in endpoints:
                endpoints[path] = replace(live, revision=())
        # The full execution plan still lists shell edits hidden by the picker.
        # Verify only those it identified as cancelled, never unchecked paths.
        cancelled = plan.cancelled_edits + tuple(snap for path, snap in plan.entries if path in self.cancelled)
        return replace(plan, endpoints=endpoints, write_versions=versions, cancelled_edits=cancelled)

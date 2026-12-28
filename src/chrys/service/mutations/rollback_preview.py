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
) -> Callable[[RollbackPlan, str], RollbackPlan] | None:
    if coordinator is None:
        return None

    def augment(plan: RollbackPlan, cwd: str) -> RollbackPlan:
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


def _probe(tracker: MutationTracker, path: str, saved: FileSnapshot) -> tuple[ShellEndpoint, bool]:
    from chrys.service.mutations.types import ShellEndpoint

    live = tracker.store.probe(path)
    # Large and binary outputs have no digest. The restore path can
    # still verify their filesystem revision before replacing them.
    revision = tracker.store.revision(path) if live.skip_reason is not None else ()
    endpoint = ShellEndpoint(live.content_hash, live.is_symlink, live.skip_reason, revision)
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
        )
        return evidence, plan

    def matched_omissions(self, tracker: MutationTracker, plan: RollbackPlan) -> set[str]:
        """Only suppress hidden no-ops that still match after the restore."""
        visible = {row[0] for row in self.entries}
        visible.update(path for path, _ in self.exclusions)
        return {path for path, saved in plan.entries if path not in visible and _probe(tracker, path, saved)[1]}

    def guard_writes(self, plan: RollbackPlan) -> RollbackPlan:
        """Extend the existing final write checks to file-tool edits as well as shell edits."""
        endpoints = dict(plan.endpoints)
        for path, _, _, live in self.entries:
            endpoints.setdefault(path, live)
        return replace(plan, endpoints=endpoints)

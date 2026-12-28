# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read-only TUI projection over backend engine state."""

from __future__ import annotations

from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    from chrys.foundation.models.hook_runs import HookRunDetail, HookRunRecord
    from chrys.service.hooks.run_log import HookRunLog


class EngineSnapshotSource(Protocol):
    @property
    def hook_runs(self) -> HookRunLog | None: ...


class EngineReadModel:
    """TUI-local read model for engine-owned state."""

    def __init__(self, engine: EngineSnapshotSource) -> None:
        self._engine = engine

    def hook_runs(self) -> tuple[HookRunRecord, ...]:
        """Every session's hook runs since iCode started, in the Hooks panel's order; in memory, cheap."""
        log = self._engine.hook_runs
        return log.records() if log is not None else ()

    def hook_runs_dropped(self) -> int:
        """Ended runs the run log no longer keeps, past its cap."""
        log = self._engine.hook_runs
        return log.dropped if log is not None else 0

    def hook_run_detail(self, run_id: str) -> HookRunDetail | None:
        """One run's details; None once the run log no longer keeps the run."""
        log = self._engine.hook_runs
        return log.detail(run_id) if log is not None else None

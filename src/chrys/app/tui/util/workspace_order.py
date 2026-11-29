# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Order workspace choices by working-directory match, then recent use."""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import TYPE_CHECKING

from chrys.service.workspaces.paths import contains

if TYPE_CHECKING:
    from collections.abc import Iterable, Mapping

    from chrys.foundation.models.workspace import Workspace
    from chrys.service.workspaces.registry import RegistrySnapshot, WorkspaceRegistry


def sorted_workspaces(
    workspaces: Iterable[Workspace],
    cwd: str,
    last_used_at: Mapping[str, str],
) -> list[Workspace]:
    def order(workspace: Workspace) -> tuple[bool, str]:
        folders = (workspace.primary_cwd, *(directory.path for directory in workspace.working_dirs))
        return any(contains(folder, cwd) for folder in folders), last_used_at.get(workspace.id, "")

    return sorted(workspaces, key=order, reverse=True)


@dataclass(frozen=True, slots=True)
class WorkspaceOrder:
    """Registry choices scoped to the active chat, optionally ordered by physical paths."""

    snapshot: RegistrySnapshot
    cwd: str
    current_id: str | None
    workspaces: tuple[Workspace, ...]
    physical: bool = False

    def matches(self, snapshot: RegistrySnapshot, cwd: str, current_id: str | None) -> bool:
        return self.snapshot is snapshot and self.cwd == cwd and self.current_id == current_id


def read_workspace_order(
    registry: WorkspaceRegistry, cwd: str, current_id: str | None, cached: WorkspaceOrder | None = None
) -> WorkspaceOrder:
    """Read a usable list without probing any workspace folders."""
    snapshot = registry.snapshot()
    if cached is not None and cached.matches(snapshot, cwd, current_id):
        return cached
    ordered = tuple(sorted(snapshot.workspaces, key=lambda item: snapshot.last_used_at.get(item.id, ""), reverse=True))
    return WorkspaceOrder(snapshot, cwd, current_id, ordered)


def refine_workspace_order(order: WorkspaceOrder) -> WorkspaceOrder:
    """Resolve physical containment after the choices are already usable."""
    workspaces = sorted_workspaces(order.snapshot.workspaces, order.cwd, order.snapshot.last_used_at)
    return replace(order, workspaces=tuple(workspaces), physical=True)

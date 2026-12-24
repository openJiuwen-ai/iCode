# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Visible mutation endpoints after reserved auto-memory paths are hidden.

One projection rule is shared by the mutation summary, ACP detail rows and
TUI diff entries:

* a move into reserved memory keeps its ordinary source as a DELETE;
* a move out of reserved memory keeps the ordinary target, drops the hidden
  source, and is a CREATE when the target did not exist before, else MODIFY;
* an ordinary move stays a MOVE, and a row whose endpoints both lie under the
  reserved root is hidden.
"""

from __future__ import annotations

from dataclasses import dataclass

from chrys.foundation.auto_memory_paths import ReservedPathScan, is_reserved_auto_memory_path
from chrys.service.mutations.types import MutationOp, SnapshotSkipReason


def is_reserved_mutation_path(path: str | None, *, scan: ReservedPathScan | None = None) -> bool:
    """Whether *path* lies under the reserved auto-memory directory."""
    if not path:
        return False
    try:
        return is_reserved_auto_memory_path(path, scan=scan)
    except OSError, ValueError:
        return False


class MutationPathClassifier:
    """Memoizes reserved-path checks for one scan of mutation rows."""

    __slots__ = ("_reserved", "_scan")

    def __init__(self) -> None:
        self._reserved: dict[str, bool] = {}
        self._scan = ReservedPathScan()

    def is_reserved(self, path: str | None) -> bool:
        """Whether *path* is reserved, classifying each distinct path once."""
        if not path:
            return False
        reserved = self._reserved.get(path)
        if reserved is None:
            reserved = is_reserved_mutation_path(path, scan=self._scan)
            self._reserved[path] = reserved
        return reserved


@dataclass(frozen=True)
class ProjectedEndpoints:
    """The ordinary endpoints a mutation row shows once reserved paths are hidden."""

    path: str
    operation: MutationOp
    old_path: str | None
    # The row is the source deletion of a move into reserved memory: callers
    # must use the source's own snapshot, never the hidden target's.
    source_delete: bool = False


def project_mutation_endpoints(
    path: str,
    operation: MutationOp,
    old_path: str | None,
    *,
    before_hash: str | None = None,
    before_skip: SnapshotSkipReason | None = None,
    classifier: MutationPathClassifier | None = None,
) -> ProjectedEndpoints | None:
    """Project one mutation row onto its visible ordinary endpoints.

    A hash or withheld backup proves the ordinary target existed before; with
    both absent the move-out target is a CREATE.
    """
    is_reserved = classifier.is_reserved if classifier is not None else is_reserved_mutation_path
    if is_reserved(path):
        if not old_path or is_reserved(old_path):
            return None
        return ProjectedEndpoints(path=old_path, operation=MutationOp.DELETE, old_path=None, source_delete=True)
    if old_path and is_reserved(old_path):
        if operation is MutationOp.MOVE:
            existed = before_hash is not None or before_skip is not None
            operation = MutationOp.MODIFY if existed else MutationOp.CREATE
        return ProjectedEndpoints(path=path, operation=operation, old_path=None)
    return ProjectedEndpoints(path=path, operation=operation, old_path=old_path)

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Physical directory entity probing, verification, and workdir scope key derivation."""

from __future__ import annotations

import os
import stat
import sys
from pathlib import Path

from chrys.foundation.models.plugins import (
    USER_SCOPE_KEY,
    DirectoryEntityProof,
    ScopeEntity,
    path_safe_key,
)
from chrys.foundation.platform.paths import real_path
from chrys.service.plugins.errors import StateError


def probe_directory_entity(path: str | Path) -> DirectoryEntityProof:
    """Capture physical directory identity for scope selection and commit checks."""
    raw = Path(path)
    resolved = real_path(raw)
    try:
        info = os.stat(resolved, follow_symlinks=True)
    except OSError as exc:
        raise StateError(
            f"Working directory {str(raw)!r} cannot be verified: {exc}",
            code="workdir_unverifiable",
            stage="resolve",
        ) from exc
    if not stat.S_ISDIR(info.st_mode):
        raise StateError(
            f"Working directory {str(raw)!r} is not a directory.",
            code="workdir_not_directory",
            stage="resolve",
        )
    device = int(info.st_dev)
    inode = int(info.st_ino)
    # Zero inode (e.g. some network or synthetic filesystems) cannot prove entity continuity.
    path_bound_only = inode == 0
    return DirectoryEntityProof(
        platform=sys.platform,
        resolved_path=str(resolved),
        device=device,
        inode=inode,
        path_bound_only=path_bound_only,
    )


def derive_workdir_scope_key(proof: DirectoryEntityProof) -> str:
    """Derive a collision-resistant scope key from a verified physical directory entity."""
    if proof.path_bound_only or proof.inode == 0:
        raise StateError(
            f"Directory {proof.resolved_path!r} cannot prove physical identity (zero inode); refusing workdir authorization.",
            code="workdir_identity_unverifiable",
            stage="resolve",
        )
    return path_safe_key(
        {
            "platform": proof.platform,
            "resolved_path": proof.resolved_path,
            "device": proof.device,
            "inode": proof.inode,
        },
        prefix="wd_",
    )


def make_user_scope_entity() -> ScopeEntity:
    """Construct the canonical global user scope entity."""
    return ScopeEntity(scope_key=USER_SCOPE_KEY, kind="user", primary_cwd="", entity=None)


__all__ = [
    "derive_workdir_scope_key",
    "make_user_scope_entity",
    "probe_directory_entity",
]

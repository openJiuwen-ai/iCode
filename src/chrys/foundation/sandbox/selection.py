# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Select one existing sandbox from the normal settings, without loading either runtime."""

from __future__ import annotations

import os
from dataclasses import dataclass
from enum import StrEnum


class SandboxBackend(StrEnum):
    PROCESS = "process"
    JIUWENBOX = "jiuwenbox"


SANDBOX_KEYS = ("sandbox.backend", "sandbox.enabled", "sandbox.files.enabled")
BACKEND_CHOICES = ("", *(backend.value for backend in SandboxBackend))


@dataclass(frozen=True, slots=True)
class SandboxSelection:
    backend: str
    enabled: bool
    problem: str = ""


def select_backend(
    *, backend: str, enabled: bool, files_enabled: bool = False, legacy_process_flag: bool | None = None
) -> SandboxSelection:
    """Blank backend preserves the two legacy switches; conflicting choices fail closed.

    ``sandbox.enabled`` without a backend keeps its established jiuwenbox
    meaning. The unpublished file switch remains readable for existing users.
    An explicit process choice makes enabled the common switch. A legacy CLI
    or environment flag can override it; the legacy YAML key must agree.
    """
    if backend and backend not in SandboxBackend:
        return SandboxSelection("", False, "sandbox.backend must select a supported backend.")
    if legacy_process_flag is not None:
        if backend == SandboxBackend.PROCESS:
            return SandboxSelection(backend, legacy_process_flag)
        # Off retains the previous backend. An explicit one-shot request
        # can select process, but never displace an enabled jiuwenbox.
        if legacy_process_flag and backend == SandboxBackend.JIUWENBOX and not enabled:
            return SandboxSelection(SandboxBackend.PROCESS.value, True)
    if backend:
        if files_enabled and (backend != SandboxBackend.PROCESS or not enabled):
            return SandboxSelection(backend, False, "sandbox.files.enabled conflicts with sandbox.backend/enabled.")
        return SandboxSelection(backend, enabled)
    if files_enabled:
        if enabled:
            return SandboxSelection("", False, "Both legacy sandboxes are enabled; select one sandbox.backend.")
        return SandboxSelection(SandboxBackend.PROCESS.value, True)
    return SandboxSelection(SandboxBackend.JIUWENBOX.value, enabled)


def sandbox_paths(value: object, *, discarded: list[object] | None = None) -> list[str]:
    """Parse legacy delimited text or a YAML sequence with one literal path per element."""
    if isinstance(value, str):
        parts = value.replace(os.pathsep, "\n").replace(",", "\n").splitlines()
        return [part.strip() for part in parts if part.strip()]
    paths = []
    if isinstance(value, (list, tuple)):
        for item in value:
            if isinstance(item, (str, os.PathLike)):
                if (path := str(item)).strip():
                    paths.append(path)
            elif discarded is not None:
                discarded.append(item)
    elif discarded is not None and value is not None:
        discarded.append(value)
    return paths

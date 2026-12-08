# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Select one existing sandbox from the normal settings, without loading either runtime."""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum


class SandboxBackend(StrEnum):
    PROCESS = "process"
    JIUWENBOX = "jiuwenbox"


BACKEND_CHOICES = ("", *(backend.value for backend in SandboxBackend))


@dataclass(frozen=True, slots=True)
class SandboxSelection:
    backend: str
    enabled: bool
    problem: str = ""


def select_backend(*, backend: str, enabled: bool, files_enabled: bool = False) -> SandboxSelection:
    """Blank backend preserves the two legacy switches; conflicting choices fail closed.

    ``sandbox.enabled`` without a backend keeps its established jiuwenbox
    meaning. The unpublished file switch remains readable for existing users.
    An explicit process choice makes enabled the common switch; old true file
    settings may agree with it, but cannot silently override a new off choice.
    """
    if backend and backend not in SandboxBackend:
        return SandboxSelection("", False, "sandbox.backend must select a supported backend.")
    if backend:
        if files_enabled and (backend != SandboxBackend.PROCESS or not enabled):
            return SandboxSelection(backend, False, "sandbox.files.enabled conflicts with sandbox.backend/enabled.")
        return SandboxSelection(backend, enabled)
    if files_enabled:
        if enabled:
            return SandboxSelection("", False, "Both legacy sandboxes are enabled; select one sandbox.backend.")
        return SandboxSelection(SandboxBackend.PROCESS.value, True)
    return SandboxSelection(SandboxBackend.JIUWENBOX.value, enabled)

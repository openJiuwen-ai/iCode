# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The current build resources and the last installed configuration."""

from __future__ import annotations

from chrys.orchestration.engine.build.loaded import AgentManifest, LoadedAgent


class CurrentAgent:
    """Keep resource lifetime separate from manifest lifetime."""

    __slots__ = ("loaded", "manifest")

    loaded: LoadedAgent | None
    manifest: AgentManifest

    def __init__(self) -> None:
        self.loaded = None
        self.manifest = AgentManifest.empty()

    def has_plugin_bindings(self) -> bool:
        """An unreadable catalog must not turn an existing managed build into a native one."""
        loaded = self.loaded
        if loaded is None:
            return False
        return bool(
            (loaded.plugin_admission and loaded.plugin_admission.digest)
            or (loaded.skills_provider and loaded.skills_provider.managed_pins())
        )

    def require_loaded(self) -> LoadedAgent:
        """Read the current build at use time; do not retain it across rebuilds."""
        if self.loaded is None:
            raise RuntimeError("The current agent has not been loaded.")
        return self.loaded

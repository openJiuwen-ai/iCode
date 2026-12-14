# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A single sandbox choice keeps backend, enable flag and legacy settings consistent."""

from __future__ import annotations

import sys
from typing import Any

from chrys.app.tui.i18n import render_str, widget_localizer
from chrys.app.tui.screens.settings.provenance import provenance_view
from chrys.app.tui.screens.settings.rows import SelectRow
from chrys.foundation import guard
from chrys.foundation.config.process_settings import running_sandbox_selection
from chrys.foundation.config.spec import Source
from chrys.foundation.i18n import msg
from chrys.foundation.sandbox.selection import SANDBOX_KEYS, SandboxBackend, select_backend

_LABEL = msg("tui.settings.sandbox.label", fallback="Protection")
_INVALID = msg("tui.settings.sandbox.invalid", fallback="Invalid configuration")
_OFF = msg("tui.settings.sandbox.off", fallback="Off")
_PROCESS = msg("tui.settings.sandbox.process", fallback="{backend} · files and commands")
_SHELL = msg("tui.settings.sandbox.shell", fallback="{backend} · Shell only")
_PINNED = msg("tui.settings.sandbox.pinned", fallback="The launch options control the sandbox for this session.")
_INHERITED = msg(
    "tui.settings.sandbox.inherited",
    fallback="Inherited from the parent window. Use /reload to read settings. Restart to switch backends or change process protection.",
)
_UNSUPPORTED = msg("tui.settings.sandbox.unsupported", fallback="No local sandbox is available on this platform.")
_CONFIRM = msg(
    "tui.settings.sandbox.confirm", fallback="Change sandbox protection to {mode}? This affects all workspaces."
)
_MODES = {
    "": _OFF.bind(),
    "invalid": _INVALID.bind(),
    SandboxBackend.PROCESS: _PROCESS.bind(backend=SandboxBackend.PROCESS.value),
    SandboxBackend.JIUWENBOX: _SHELL.bind(backend=SandboxBackend.JIUWENBOX.value),
}


class SandboxRow(SelectRow):
    """One saved choice. The footer independently shows current process protection."""

    def label_text(self) -> str:
        return render_str(widget_localizer(self), _LABEL.bind())

    def _base_options(self) -> list[tuple[str, str]]:
        options = [""]
        if sys.platform in {"darwin", "linux"}:
            options.append(SandboxBackend.PROCESS.value)
        if sys.platform == "linux":
            options.append(SandboxBackend.JIUWENBOX.value)
        if self._last_value and self._last_value not in options:
            options.append(self._last_value)
        return [(render_str(widget_localizer(self), _MODES[name]), name) for name in options]

    def project(self) -> None:
        loaded = self._ports.loaded
        backend, enabled, legacy = (self._ports.projected_value(key) for key in SANDBOX_KEYS)
        selection = select_backend(backend=backend, enabled=enabled, files_enabled=legacy)
        rejected = next((key for key in SANDBOX_KEYS if key in loaded.sealed_keys), None)
        invalid = bool(selection.problem) or (loaded.sandbox_needs_repair and not self._ports.sandbox_edit_pending())
        self._last_value = "invalid" if invalid else selection.backend if selection.enabled else ""
        self._error = None
        self.read_only_reason = None
        self._provenance = provenance_view(loaded, rejected if invalid and rejected else self.spec.key)
        # A process override can also supply the normalized common keys.
        # Prefer its actual variable name over the derived settings' names.
        keys = reversed(SANDBOX_KEYS) if selection.backend == SandboxBackend.PROCESS else SANDBOX_KEYS
        for key in keys:
            origin = loaded.next_source_for(key)
            if origin.layer not in {Source.DEFAULT, Source.USER}:
                self._provenance = provenance_view(loaded, key)
                if self._provenance.editable:
                    inherited = (
                        origin.layer is Source.CLI
                        and loaded.inherited_sandbox_selection is not None
                        and guard.startup_file_flag() is None
                    )
                    self.read_only_reason = (_INHERITED if inherited else _PINNED).bind()
                break
        else:
            if sys.platform not in {"darwin", "linux"} and not self._last_value:
                self.read_only_reason = _UNSUPPORTED.bind()
        self.write_control(self._last_value, editable=self._provenance.editable and self.read_only_reason is None)
        self.refresh_localization()
        self._projected = True

    def _edited(self, value: Any, *, allow_confirm: bool = True) -> None:
        if not self._projected or value == self._last_value:
            return
        if value == "invalid" or not allow_confirm or self.read_only_reason or not self._provenance.editable:
            self.project()
            return

        def confirmed(accepted: bool) -> None:
            if not accepted:
                self.project()
                return
            # Off cancels a pending backend switch. Keep all three keys in
            # one receipt even if the earlier write is still in the queue.
            backend = value or running_sandbox_selection(self._ports.loaded.settings).backend
            changes = {"sandbox.backend": backend, "sandbox.enabled": bool(value), "sandbox.files.enabled": False}
            self._last_value = value
            self._ports.schedule_persist(changes)
            self.refresh_localization()

        mode = render_str(widget_localizer(self), _MODES[value])
        self._ports.confirm(_CONFIRM.bind(mode=mode), confirmed, default_cancel=True)

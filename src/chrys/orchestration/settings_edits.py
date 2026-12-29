# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Track committed settings until the interactive session reloads or restarts."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from chrys.foundation.config.process_settings import running_sandbox_selection
from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import is_user_setting_overridden
from chrys.foundation.config.spec import Apply, specs_by_key
from chrys.foundation.sandbox.selection import SANDBOX_KEYS, SandboxBackend, select_backend

if TYPE_CHECKING:
    from collections.abc import Mapping

    from chrys.foundation.config.settings_store import PersistResult, SettingsHandle

# Rebuilds keep the running agent and approval mode. Successful approval
# defaults are already reflected in the handle, even without an editor.
_TRACKED = {
    key: spec.apply
    for key, spec in specs_by_key(Settings).items()
    if spec.persist and spec.apply is not Apply.LIVE and key != "approval.default_mode"
}
_RELOAD_KEYS = frozenset(
    key
    for key, apply in _TRACKED.items()
    if apply is Apply.RELOAD and key != "agent.default_profile" and key not in SANDBOX_KEYS
)


class SettingsEdits:
    """One editor's saved choices, independent of its unsaved drafts and lifetime."""

    def __init__(self, handle: SettingsHandle) -> None:
        self._handle = handle
        self.restart_in_force = {
            key: handle.loaded.value_for(key) for key, apply in _TRACKED.items() if apply is Apply.RESTART
        }
        self._desired: dict[str, Any] = {}
        self._reload_dirty = False

    def on_written(self, result: PersistResult) -> None:
        """Track a successful write after the host has confirmed it on the handle."""
        for key, value in result.written.items():
            if key in _TRACKED:
                self._desired[key] = value
            if key in _RELOAD_KEYS:
                self._reload_dirty = True
        if self._handle.loaded.sandbox_needs_repair and not result.written.keys().isdisjoint(SANDBOX_KEYS):
            # Repair may leave the effective value unchanged. Retire the rejection too.
            self._reload_dirty = True

    def projected_value(self, key: str, pending: Mapping[str, Any] | None = None) -> Any:
        """Show a pending or saved choice unless a higher priority source controls it."""
        loaded = self._handle.loaded
        deferred = loaded.sandbox_next_start.get(key)
        current = deferred[0] if deferred is not None else loaded.value_for(key)
        if is_user_setting_overridden(loaded.next_source_for(key)):
            self._desired.pop(key, None)
            return current
        # An older reload can still replace the current value. Reconcile on installation, not on paint.
        if pending is not None and key in pending:
            return pending[key]
        return self._desired.get(key, current)

    def sandbox_edit_pending(self, pending: Mapping[str, Any]) -> bool:
        """A complete selector edit supersedes a rejected file value."""
        return "sandbox.backend" in self._desired or pending.get("sandbox.backend") is not None

    def _sandbox_apply(self) -> Apply | None:
        """The process backend and backend switches take effect at startup."""
        loaded = self._handle.loaded
        if not loaded.sandbox_next_start and self._desired.keys().isdisjoint(SANDBOX_KEYS):
            return None
        current = loaded.settings
        running = running_sandbox_selection(current)
        values = {key: value for key, (value, _) in loaded.sandbox_next_start.items()} | self._desired
        saved = select_backend(
            backend=values.get("sandbox.backend", current.sandbox_backend),
            enabled=values.get("sandbox.enabled", current.sandbox_enabled),
            files_enabled=values.get("sandbox.files.enabled", current.sandbox_files_enabled),
        )
        if running == saved:
            return None
        if running.backend != saved.backend or running.backend == SandboxBackend.PROCESS or saved.problem:
            return Apply.RESTART
        return Apply.RELOAD

    def restart_pending_keys(self) -> frozenset[str]:
        pending = frozenset(
            key
            for key, original in self.restart_in_force.items()
            if key not in SANDBOX_KEYS and key in self._desired and self._desired[key] != original
        )
        return pending | {"sandbox.backend"} if self._sandbox_apply() is Apply.RESTART else pending

    def reload_dirty(self) -> bool:
        # A later choice can undo a sandbox edit before the reload starts.
        return self._reload_dirty or (
            not self._desired.keys().isdisjoint(SANDBOX_KEYS) and self._sandbox_apply() is Apply.RELOAD
        )

    def begin_reload(self) -> bool:
        """Consume the current request so newer writes can request another reload."""
        if not self.reload_dirty():
            # A saved undo needs no reload, so no installation will prune it.
            self.prune()
            return False
        self._reload_dirty = False
        return True

    def finish_reload(self, applied: bool) -> None:
        """Only this request can retire a saved choice that differs from the effective value."""
        if not applied:
            self._reload_dirty = True
        elif not self._reload_dirty:
            for key in self._desired.keys() & _RELOAD_KEYS:
                del self._desired[key]

    def on_reloaded(self) -> bool:
        """Reconcile a reload and report whether it missed a newer sandbox choice."""
        revision = self._handle.loaded.sandbox_write_revision
        if revision == self._handle.sandbox_write_revision:
            for key in SANDBOX_KEYS:
                self._desired.pop(key, None)
        self.prune()
        return (
            revision is not None
            and revision < self._handle.sandbox_write_revision
            and self._sandbox_apply() is Apply.RELOAD
        )

    def prune(self) -> None:
        """Drop choices superseded by the installed settings or an external source."""
        loaded = self._handle.loaded
        for key in list(self._desired):
            if is_user_setting_overridden(loaded.next_source_for(key)) or (
                key not in SANDBOX_KEYS and loaded.value_for(key) == self._desired[key]
            ):
                del self._desired[key]

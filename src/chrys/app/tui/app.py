# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Chrys TUI — Textual-based terminal UI entry point.

This is the Textual app entry point used by ``chrys``.
It launches the Textual app which communicates with the backend Engine
exclusively through the EventBus.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import inspect
import logging
import os
from collections.abc import Callable
from dataclasses import replace
from importlib import import_module
from pathlib import Path
from typing import TYPE_CHECKING, ClassVar
from weakref import WeakKeyDictionary

from textual import __version__ as TEXTUAL_VERSION
from textual import events as textual_events
from textual._path import CSSPathType
from textual.app import App, ScreenStackError
from textual.await_remove import AwaitRemove
from textual.css.stylesheet import Stylesheet, StylesheetError
from textual.css.tokenizer import TokenError
from textual.dom import DOMNode, NoScreen
from textual.errors import NoWidget
from textual.screen import Screen
from textual.scrollbar import ScrollBar
from textual.theme import Theme
from textual.widget import Widget

from chrys import __version__
from chrys.app.cli.launch_cwd import launch_cwd_missing_message, open_launch_workspace
from chrys.app.features.buddy.lifecycle import on_successful_turn as on_buddy_successful_turn
from chrys.app.parsing import (
    WORKDIR_OPTIONS,
    SanitizingArgumentParser,
    WorkspaceHelpFormatter,
    add_startup_session_option,
)
from chrys.app.tui.behaviors.insert_clipboard import INSERT_CLIPBOARD_BINDINGS, copy_with_insert, paste_with_insert
from chrys.app.tui.behaviors.right_click_copy import cancel_textual_mouse_chain
from chrys.app.tui.binding_display import QUIT_BINDING, localized_binding
from chrys.app.tui.clipboard import (
    ClipboardWriteFailed,
    clipboard_failure_is_current,
    close_clipboard,
    copy_text_to_clipboards,
    open_clipboard,
    stop_clipboard,
    uses_native_windows_clipboard,
)
from chrys.app.tui.copy_messages import COPY_FAILED
from chrys.app.tui.graphics.detect import ask_terminal
from chrys.app.tui.i18n import LocaleController, render_str
from chrys.app.tui.notifications import NotificationService, NotificationSettings
from chrys.app.tui.session_lookup import SESSION_IN_USE, SESSION_NOT_FOUND, lookup_session
from chrys.app.tui.session_takeover import TakeoverListener
from chrys.app.tui.support.gc_freeze import (
    GC_FREEZE_ENABLED,
    GC_FREEZE_WATCHDOG_PERIOD_SECONDS,
    GcAbsorbReason,
    GcAbsorbRequested,
    GcFreezeBlockReason,
    GcFreezeCoordinator,
    GcReclaimReason,
    GcReclaimRequested,
)
from chrys.app.tui.terminal.program_status import ProgramStatusReporter
from chrys.app.tui.terminal.title import (
    running_under_textual_web_driver,
    set_app_terminal_title_for_current_cwd,
    set_terminal_title_for_current_cwd,
)
from chrys.app.tui.theme import (
    CHRYS_ANSI_THEME,
    CHRYS_LEGACY_THEME,
    CHRYS_THEME,
    TuiVariableDefaultsMixin,
    with_tui_css_variables,
)
from chrys.app.tui.theme_loader import UserThemeScan, load_user_themes, user_theme_warning
from chrys.app.tui.theme_stylesheet import ThemeStylesheet
from chrys.app.tui.toasts import TEXTUAL_TOAST_RACK_FORK_VERSION, refresh_newest_first
from chrys.app.tui.util.debug_log import configure_debug_logging, stop_debug_logging
from chrys.app.tui.widgets.chrome.status_bar import STATUS_AGENT_STARTUP_FAILED
from chrys.foundation import platform as chrys_platform
from chrys.foundation.branding import APP_DISPLAY_NAME, format_app_version_title
from chrys.foundation.config.errors import ConfigError
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.runtime_pointer import SessionDefaultModel, model_selection_revision, set_model_pointer
from chrys.foundation.config.settings import (
    DEFAULT_AGENT_PROFILE,
    DEFAULT_THEME,
    Settings,
    persist_theme,
    resolve_sessions_dir,
)
from chrys.foundation.config.settings_store import LoadedSettings, SettingsHandle, load_settings
from chrys.foundation.config.spec import SettingOrigin, Source
from chrys.foundation.errors.display import with_display_hint
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import Error, Warning
from chrys.foundation.i18n import Localizer, MessageRef, msg
from chrys.foundation.models.session_surface import SessionSurface
from chrys.foundation.models.workspace import Workspace
from chrys.foundation.platform.signals import HANGUP_SIGNALS
from chrys.foundation.util.session_ids import session_short_id
from chrys.orchestration.engine.workspaces import workspace_error_display
from chrys.orchestration.startup import catalog_load_warning
from chrys.orchestration.workdir_migration import MIGRATION_NOTICE
from chrys.service.profiles.agents.registry import (
    AgentProfileRegistry,
    is_managed_agent_selector,
    resolve_launch_profile,
)
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.resolver import (
    format_available_profile_labels,
    loaded_with_active_model_profile,
)
from chrys.service.profiles.models.resolver import (
    resolve_profile_selector as resolve_model_profile_selector,
)
from chrys.service.tools.background.crash import find_left_behind, forget_left_behind, stop_left_behind
from chrys.service.workspaces.paths import MissingWorkspacePrimary
from chrys.service.workspaces.registry import RegistrySnapshot, WorkspaceRegistryError

logger = logging.getLogger(__name__)

_SESSION_NOTIFICATION_TITLE = msg("tui.startup.title.session", fallback="Session")
_AGENT_STARTUP_FAILED_TITLE = msg(
    "tui.startup.title.agent_failed",
    fallback="Agent startup failed",
)
_SESSION_RESTORE_FALLBACK = msg(
    "tui.startup.session.restore_fallback",
    fallback="Could not open session {session_id}.",
)
_START_NEW = msg("tui.startup.session.start_new", fallback="Start new session")
_RETRY = msg("tui.startup.session.retry", fallback="Retry")
_SESSION_RESTORE_FAILED = msg(
    "tui.startup.session.restore_failed",
    fallback="Could not restore session {session_id}: {error}",
)
_WORKSPACE_SESSION_RESTORE_FAILED = msg(
    "tui.startup.session.workspace_restore_failed",
    fallback="Could not restore session {session_id}.",
)
_WORKSPACE_SESSION_RESTORE_DECLINED = msg(
    "tui.startup.session.workspace_restore_declined",
    fallback="Session restore was cancelled.",
)
_WORKSPACE_SESSION_RESTORE_RESTART = msg(
    "tui.startup.session.workspace_restore_restart",
    fallback=(
        "If the workspace's primary folder is missing, restore it, then start again with --workspace and -s. "
        "To choose another folder, start with -s alone."
    ),
)
_WORKSPACE_RESTART = msg(
    "tui.startup.workspace.restart",
    fallback="Restore the workspace's primary folder, then start again with --workspace.",
)
_SETTINGS_SAVE_FAILED = msg("tui.app.settings_save_failed", fallback="Saving settings failed: {reason}")
_QUIT_HELP = msg("tui.app.quit_help", fallback="Press {key} to quit the app")
_QUIT_HELP_TITLE = msg("tui.app.quit_help_title", fallback="Do you want to quit?")

_GC_FREEZE_DISABLED_WARNING_CODE = "gc_freeze_disabled"
_TEXTUAL_LOAD_SCREEN_CSS_FORK_VERSION = "8.2.7"
_GC_ACTIVITY_EVENTS = (
    textual_events.Key,
    textual_events.Paste,
    textual_events.MouseDown,
    textual_events.MouseUp,
    textual_events.MouseScrollDown,
    textual_events.MouseScrollUp,
    textual_events.MouseScrollLeft,
    textual_events.MouseScrollRight,
    textual_events.Resize,
    textual_events.AppFocus,
)

_TERMINAL_MODE_RESET = (
    "\x1b[?1000l"  # Disable VT200 mouse
    "\x1b[?1002l"  # Disable button-event mouse
    "\x1b[?1003l"  # Disable any-event mouse
    "\x1b[?1005l"  # Disable UTF-8 extended mouse
    "\x1b[?1006l"  # Disable SGR mouse
    "\x1b[?1015l"  # Disable urxvt mouse
    "\x1b[?1004l"  # Disable focus-in/focus-out reports
    "\x1b[?1007l"  # Disable alternate-scroll mouse mode
    "\x1b[?25h"  # Show cursor
    "\x1b[?2004l"  # Disable bracketed paste
    "\x1b[>4;0m"  # Disable xterm modifyOtherKeys
    "\x1b[?9001l"  # Disable win32-input-mode
    "\x1b[<u"  # Disable Kitty keyboard protocol
    "\x1b[=0;1u"  # Hard-reset Kitty keyboard flags
)
if TYPE_CHECKING:
    from rich.console import RenderableType
    from textual.app import ComposeResult
    from textual.driver import Driver
    from textual.geometry import Offset
    from textual.message import Message
    from textual.timer import Timer

    from chrys.app.features.session_title import SessionTitleUpdater
    from chrys.app.tui.graphics.manager import TerminalGraphics
    from chrys.app.tui.graphics.probe import TerminalReport
    from chrys.app.tui.screens.main import MainScreen
    from chrys.app.tui.themes.preview import ThemePreview
    from chrys.app.tui.widgets.loading import ChrysLoadingIndicator
    from chrys.app.tui.widgets.markdown.diagram.messages import DiagramOpenRequested
    from chrys.app.update_check import UpdateCheck
    from chrys.orchestration.engine.engine import AgentEngine
    from chrys.service.profiles.agents.schema import AgentProfile
    from chrys.service.state.store import JsonFileStateStore


def _apply_startup_active_model_selection(
    parser: argparse.ArgumentParser,
    loaded: LoadedSettings,
    model_registry: ModelProfileRegistry,
    model_profile: str,
) -> LoadedSettings:
    model = model_profile.strip()
    if not model:
        return loaded
    profile = resolve_model_profile_selector(model_registry, model)
    if profile is None:
        error_message = f"Model profile not found: {model}"
        available = format_available_profile_labels(model_registry)
        if available:
            error_message = f"{error_message}. Available model profiles: {available}"
        parser.error(error_message)
    selected = loaded_with_active_model_profile(loaded, profile, Source.CLI)
    origin = SettingOrigin(layer=Source.CLI)
    if ":model/" in profile.id:
        # Keep the selection across reloads without exporting a workdir-bound ID to child processes.
        return replace(
            selected, session_default_model=SessionDefaultModel(profile.id, origin, model_selection_revision())
        )
    # Keep startup --model durable across SettingsReload without writing the
    # user's settings file. ModelConfigScreen may still replace this process-local value
    # later when the user intentionally applies a different active profile.
    set_model_pointer(profile.id, origin=origin)
    return selected


def _restore_terminal_after_run(app: ChrysApp) -> None:
    """Restore terminal state after a native TUI run."""
    if running_under_textual_web_driver():
        return

    import sys

    reset = _TERMINAL_MODE_RESET
    # Include alt-screen exit only when Textual exited normally. On error exit,
    # Textual already sent \x1b[?1049l in stop_application_mode() before
    # printing the traceback to stderr.
    if app._return_code == 0:
        reset += "\x1b[?1049l"  # Exit alt screen
    sys.stderr.write(reset)
    sys.stderr.flush()


def _reset_terminal_title_after_run() -> None:
    """Leave the host shell with a cwd title instead of the last prompt preview."""
    set_terminal_title_for_current_cwd()


def _print_settings_save_failure(app: ChrysApp) -> None:
    """Tell, where the user is now, a save failure the screen did not have the time to show."""
    if app.settings_save_failure is None:
        return

    import sys

    message = render_str(app.localizer, _SETTINGS_SAVE_FAILED.bind(reason=app.settings_save_failure))
    with contextlib.suppress(OSError, ValueError):  # A closed terminal, or a closed stderr, shows nothing.
        sys.stderr.write(f"{message}\n")
        sys.stderr.flush()


class ChrysApp(TuiVariableDefaultsMixin, App):
    """Textual application for Chrys."""

    TITLE = format_app_version_title(__version__)
    CSS_PATH: ClassVar[CSSPathType | None] = ["chrys.tcss", "screens/themes/editor.tcss"]
    COMMAND_PALETTE_BINDING = "ctrl+q"
    BINDINGS: ClassVar[list] = [
        # Application fallbacks cover selectable screens and stock Textual
        # controls. Chrys editors bind these keys themselves so specialized
        # paste behavior (image paste and Vim mode gating) runs first, and
        # modal roots repeat the bindings because Textual stops the
        # non-priority binding chain at a modal screen.
        *INSERT_CLIPBOARD_BINDINGS,
        # Shadow stock App's ctrl+q so screens without their own quit binding
        # (e.g. DiffScreen) still resolve a localized command-palette slot.
        localized_binding("ctrl+q", "quit", QUIT_BINDING, show=False, priority=True),
    ]

    def __init__(
        self,
        event_bus: EventBus,
        engine: AgentEngine,
        settings: Settings | None = None,
        profile_name: str = "",
        state_store: JsonFileStateStore | None = None,
        agent_registry: AgentProfileRegistry | None = None,
        model_registry: ModelProfileRegistry | None = None,
        startup_warnings: list[Warning] | None = None,
        settings_warnings: list[Warning] | None = None,
        startup_session_id: str = "",
        startup_workspace_id: str | None = None,
        startup_workspace_snapshot: RegistrySnapshot | None = None,
        startup_workspace_cwd: str = "",
        apply_saved_model_on_restore: bool = True,
        session_title_updater: SessionTitleUpdater | None = None,
        *,
        localizer: Localizer | None = None,
        settings_handle: SettingsHandle | None = None,
        gc_freeze_enabled: bool | None = None,
        gc_freeze_measure_counts: bool = False,
        update_check: UpdateCheck | None = None,
        idle_mutation_cleanup: Callable[[], None] | None = None,
        show_startup_loading: bool = False,
        terminal_report: TerminalReport | None = None,
    ) -> None:
        from chrys.service.state.store import JsonFileStateStore

        self._show_startup_loading = show_startup_loading
        # What the terminal answered when asked before the app took its input; None when it was not asked.
        self._terminal_report = terminal_report
        self._startup_loading_indicator: ChrysLoadingIndicator | None = None
        self._bus = event_bus
        self._engine = engine
        self._takeover_listener: TakeoverListener | None = None
        if settings_handle is not None and settings is not None and settings is not settings_handle.settings:
            error_message = "Pass either settings or settings_handle, not two different ones."
            raise ValueError(error_message)
        # ``main()`` passes the engine's handle, so the two read one value
        # rather than two that started equal. An app built without one owns
        # its settings alone.
        self._settings_handle = settings_handle or SettingsHandle(
            LoadedSettings(settings=settings or Settings.from_env(), provenance={})
        )
        self._locale_controller = LocaleController(
            localizer=localizer,
            settings_handle=self._settings_handle,
        )
        self._profile_name = (profile_name or self._settings.default_agent).strip() or DEFAULT_AGENT_PROFILE
        self._state_store = state_store or JsonFileStateStore()
        self._agent_registry = agent_registry or AgentProfileRegistry()
        self._model_registry = model_registry or ModelProfileRegistry()
        # Warnings collected during pre-mount setup (e.g. invalid env
        # values scrubbed before the bus had subscribers); flushed after
        # MainScreen subscribes to ``Warning`` so the user sees them as
        # toast notifications.
        self._startup_session_id = startup_session_id.strip()
        self._startup_workspace_id = startup_workspace_id
        self._startup_workspace_snapshot = startup_workspace_snapshot
        self._startup_workspace_cwd = startup_workspace_cwd
        self._startup_warnings: list[Warning] = list(startup_warnings or [])
        # Settings-derived warnings describe the bootstrap load rooted at the
        # process cwd. A startup restore replaces those settings with ones
        # loaded from the restored session's own root — and the restore
        # republishes that load's warnings itself — so flushing these up
        # front would report a repository the session doesn't live in (or
        # duplicate every warning when the roots coincide). Deferred until
        # the restore's outcome is known; dropped on success, flushed when
        # the app falls back to the bootstrap settings.
        self._deferred_settings_warnings: list[Warning] = []
        if self._startup_session_id:
            self._deferred_settings_warnings.extend(settings_warnings or [])
        else:
            self._startup_warnings.extend(settings_warnings or [])
        if self.localizer.first_load_warning is not None:
            self._startup_warnings.append(catalog_load_warning(self.localizer.first_load_warning))
        self._apply_saved_model_on_restore = apply_saved_model_on_restore
        self._session_title_updater = session_title_updater
        # OSC 7501 reporting lives and dies with the app: subscribed before
        # any screen mounts (so the first turn event is never missed) and
        # torn down first on unmount.
        self._program_status_reporter = ProgramStatusReporter(event_bus, app_provider=lambda: self)
        # Projected from the loaded settings: bootstrap folds any legacy
        # ``notifications.yaml`` into the settings document before those
        # settings are loaded, so this view never reads the retired file.
        self._notification_service = NotificationService(
            self,
            NotificationSettings.from_settings(self._settings),
            locale_controller=self._locale_controller,
        )
        # Crash-log state: first crash within a run truncates error.log,
        # subsequent crashes append (so cascading teardown errors survive).
        self._crash_log_initialized = False
        self._startup_task: asyncio.Task[None] | None = None
        self._idle_mutation_cleanup = idle_mutation_cleanup
        self._update_check = update_check
        self._update_check_task: asyncio.Task[None] | None = None
        self._left_behind_task: asyncio.Task[None] | None = None
        self._terminal_graphics: TerminalGraphics | None = None
        self._main_screen: MainScreen | None = None
        self.settings_save_failure: str | MessageRef | None = None
        self._gc_freeze_watchdog: Timer | None = None
        self._gc_pointer_buttons_down: set[int] = set()
        # Textual remembers only the last target, even with several buttons down.
        self._mouse_presses: dict[int, Widget | None] = {}
        self._interrupted_presses: WeakKeyDictionary[Widget, object] = WeakKeyDictionary()
        self._gc_effective_theme = ""
        # Set before ``super().__init__()``: Textual initialization can invoke
        # the theme watcher, which must not treat startup as a user's choice.
        self._theme_persist_armed = False
        self.theme_preview: ThemePreview | None = None
        self._theme_preview_source = ""
        self._theme_selection_depth = 0
        freeze_enabled = GC_FREEZE_ENABLED if gc_freeze_enabled is None else gc_freeze_enabled
        # Textual initialization may invoke reactive watchers, so the
        # coordinator exists first.  It stays inert until ``start()`` after the
        # main screen has mounted.
        self._gc_freeze = GcFreezeCoordinator(
            self,
            enabled=freeze_enabled,
            measure_freeze_counts=gc_freeze_measure_counts,
        )
        super().__init__()
        self.register_theme(CHRYS_THEME)
        self.register_theme(CHRYS_LEGACY_THEME)
        self.register_theme(CHRYS_ANSI_THEME)
        # User themes come from <config_dir>/themes/*.yaml; per-file failures
        # surface as startup warnings and never block the app.
        user_themes, user_theme_warnings = load_user_themes()
        for user_theme in user_themes:
            self.register_theme(user_theme)
        self._user_theme_names = {theme.name for theme in user_themes}
        stylesheet = ThemeStylesheet(variables=self.get_css_variables(), recover=self._recover_user_theme)
        stylesheet.source = self.stylesheet.source.copy()
        self.stylesheet = stylesheet
        self._startup_warnings.extend(user_theme_warnings)
        # Resolve the persisted theme; fall back to the default if empty,
        # unknown, or unregistered.
        theme_name = self._settings.theme
        if not theme_name or theme_name not in self.available_themes:
            theme_name = DEFAULT_THEME
        self.theme = theme_name
        # Only now may a theme change be written back. The fallback above is a
        # decision about what to *draw* when the saved name resolves to nothing
        # — a theme renamed between releases, a typo, a value some other writer
        # damaged. Persisting it would delete the name the user chose, which is
        # the one thing the loader's ``FALL_THROUGH`` policy exists to preserve:
        # an unusable value costs them this session's colours, not the setting.
        self._theme_persist_armed = True

    @property
    def _settings(self) -> Settings:
        """Read-only: settings change through the handle, not the holder."""
        return self._settings_handle.settings

    @property
    def _loaded_settings(self) -> LoadedSettings:
        return self._settings_handle.loaded

    @property
    def settings_handle(self) -> SettingsHandle:
        """The shared settings cell, for screens that project or overlay it."""
        return self._settings_handle

    @property
    def engine(self) -> AgentEngine:
        """Public accessor for the backend engine.

        Screens and widgets should read the engine through this property
        rather than poking at ``self.app._engine`` — keeps the
        private-attr boundary explicit and lets the TUI layer mock a
        stand-in engine in tests by subclassing ``ChrysApp``.
        """
        return self._engine

    @property
    def localizer(self) -> Localizer:
        """Application-owned display localizer."""
        return self._locale_controller.localizer

    @property
    def locale_controller(self) -> LocaleController:
        """Application-owned locale switch and live-surface controller."""
        return self._locale_controller

    @property
    def notification_service(self) -> NotificationService:
        """Runtime desktop notification service."""
        return self._notification_service

    def override_notification_settings(self, settings: NotificationSettings) -> None:
        """Install a live notification choice in the shared handle.

        The same pairing every other live surface uses — theme, locale and the
        approval mode each persist *and* overlay — and for the same reason. The
        write to disk is debounced, so between the edit and the write the handle
        is the only place the choice exists; a reload landing in that window
        installs the pre-edit document, and :meth:`refresh_notification_settings`
        then projects it straight back over the delivery service. The overlay
        survives that reload by construction, which is what makes the edit
        survive it too.
        """
        self._settings_handle.override(**settings.to_settings_fields())

    def refresh_notification_settings(self) -> None:
        """Re-project the notification settings into the delivery service.

        The service holds a projection taken from ``Settings``, not the
        settings themselves — so when a reload installs new values into the
        shared handle, the LIVE ``notifications.*`` fields only take effect
        once someone projects them again. This is that someone.
        """
        self._notification_service.update_settings(NotificationSettings.from_settings(self._settings))

    def freeze_block_reason(self) -> GcFreezeBlockReason | None:
        """Return the App-owned top-screen gate for GC freeze dispatch."""
        from chrys.orchestration.engine.engine import AgentEngine

        if self._gc_pointer_buttons_down:
            return GcFreezeBlockReason.POINTER_BUTTON_HELD
        # Tests use deliberately tiny engine stand-ins.  Production always
        # owns AgentEngine, whose run task remains active through session save
        # and after-turn hooks even after the UI has rendered its terminal.
        if isinstance(self._engine, AgentEngine) and self._engine.is_turn_lifecycle_active:
            return GcFreezeBlockReason.BACKEND_TURN_LIFECYCLE
        # A watchdog tick can land after Textual removes the last screen,
        # before on_unmount closes the coordinator. The screen property raises there.
        screens = self.screen_stack
        if self._main_screen is None or not screens or screens[-1] is not self._main_screen:
            return GcFreezeBlockReason.TOP_SCREEN
        return self._main_screen.gc_freeze_block_reason()

    def prepare_for_gc_freeze(self) -> None:
        """Prepare mounted freeze participants.

        The MainScreen aggregate owns the concrete participant list.
        """
        if self._main_screen is not None:
            self._main_screen.prepare_for_gc_freeze()

    def after_gc_freeze(self) -> None:
        """Renew mounted mutable cyclic participants after a freeze.

        The MainScreen aggregate owns the concrete participant list.
        """
        if self._main_screen is not None:
            self._main_screen.after_gc_freeze()

    def abort_gc_freeze(self) -> None:
        """Best-effort normalize mounted caches after an incomplete hook pass."""
        if self._main_screen is not None:
            self._main_screen.abort_gc_freeze()

    def on_gc_absorb_requested(self, event: GcAbsorbRequested) -> None:
        """Forward a UI-local absorb request with its source timestamp."""
        self._gc_freeze.request_absorb(
            reason=event.reason,
            terminal_boundary=event.terminal_boundary,
            requested_at=event.time,
        )

    def on_gc_reclaim_requested(self, event: GcReclaimRequested) -> None:
        """Forward a UI-local reclaim request with its source timestamp."""
        self._gc_freeze.request_reclaim(
            reason=event.reason,
            prompt=event.prompt,
            requested_at=event.time,
            removed=event.removed,
        )

    def on_diagram_open_requested(self, event: DiagramOpenRequested) -> None:
        """Present a Markdown diagram without introducing a widget-to-screen import."""
        from chrys.app.tui.screens.dialogs.diagram import DiagramDialog

        event.stop()
        self.push_screen(DiagramDialog(event.diagram))

    @property
    def _web_host(self) -> bool:
        """Honor both a running web driver and one selected before startup."""
        return self.is_web or running_under_textual_web_driver()

    def _build_driver(self, headless: bool, inline: bool, mouse: bool, size: tuple[int, int] | None) -> Driver:
        driver = super()._build_driver(headless, inline, mouse, size)
        if self._web_host or not mouse:
            return driver
        process = driver.process_message

        def process_message(message: Message) -> None:
            # Textual 8.2.7 would synthesize MouseUp at the last motion's
            # position, possibly clicking a button the pointer already left.
            # Let the App cancel the gesture when it receives this hover.
            if isinstance(message, textual_events.MouseMove) and not message.button:
                driver._down_buttons.clear()
            process(message)

        driver.process_message = process_message  # ty: ignore[invalid-assignment]  # Wrap only this driver instance.
        return driver

    def _watch_app_focus(self, focus: bool) -> None:
        """Preserve native widget focus without restyling or relayout.

        Textual clears and restores the focused widget across App blur/focus.
        Each transition refreshes bindings, which makes Footer request several
        full-screen layouts. Chrys's native UI has no App-focus-dependent CSS,
        and it receives no input while the terminal is unfocused, so retaining
        the internal focused widget is both sufficient and transcript-size
        independent. The web host keeps Textual's exact behavior.
        """
        if self._web_host:
            super()._watch_app_focus(focus)
            # A dialog may have closed while the web page was unfocused.
            if focus:
                self._queue_terminal_focus(True)
            return

        self._last_focused_on_app_blur = None
        self._queue_terminal_focus(focus)

    def _queue_terminal_focus(self, focus: bool) -> None:
        if self.screen_stack:
            from chrys.app.tui.terminal.widget import Terminal

            # Keep child focus reports in order with queued presses and MouseRelease.
            if isinstance(terminal := self.focused, Terminal):
                terminal.call_later(terminal.report_app_focus, focus)

    def _on_app_focus(self, event: textual_events.AppFocus) -> None:  # ty: ignore[invalid-method-override]  # Textual dispatch accepts sync handlers.
        """Record focus and recover bindings for the visible screen only."""
        self._notification_service.set_focused(True)
        if self._web_host:
            return
        event.prevent_default()
        self.app_focus = True
        screen_stack = self.screen_stack
        if not screen_stack:
            return
        screen = screen_stack[-1]
        if self._main_screen is not None and screen is self._main_screen:
            self._main_screen.sync_footer_bindings()
        else:
            # Stock Footer deliberately ignores binding changes while the App
            # is unfocused. Deferred screens may become interactive during
            # that interval, so mirror Textual's refocus recovery for the
            # active overlay without restyling the suspended transcript.
            screen.refresh_bindings()

    def _on_app_blur(self, event: textual_events.AppBlur) -> None:  # ty: ignore[invalid-method-override]  # Textual dispatch accepts sync handlers.
        """Record blur while retaining the native focused widget."""
        self._notification_service.set_focused(False)
        if self._web_host:
            return
        event.prevent_default()
        self.app_focus = False
        self._cancel_pointer_gesture()

    def _cancel_pointer_gesture(self) -> None:
        """Forget an interrupted press even when the terminal never sent a release."""
        # A context menu or an interrupted drag can leave xterm.js unable to
        # report subsequent releases. Cycling on every blur would clear selections.
        interrupted = bool(self._mouse_presses)
        self._clear_pointer_gesture()
        if interrupted:
            self._recover_vscode_mouse(manual=False)

    def _clear_pointer_gesture(self) -> None:
        owners = {self.mouse_captured, *self._mouse_presses.values()}
        self._mouse_presses.clear()
        self._gc_pointer_buttons_down.clear()
        if not self.screen_stack:
            return
        cancel_textual_mouse_chain(self.screen)
        for owner in owners:
            if owner is not None:
                self._cancel_press(owner, self.mouse_position)

    def _cancel_press(self, owner: Widget, position: Offset) -> None:
        # Release immediately. Until the queued callback, any capture request
        # from this widget still belongs to the interrupted gesture.
        if self.mouse_captured is owner:
            owner.release_mouse()
        elif not isinstance(owner, ScrollBar):
            # End a queued drag before the next press, without an App click.
            # A scrollbar counts real captures for animation and had none.
            owner.post_message(textual_events.MouseRelease(position))
        token = object()
        self._interrupted_presses[owner] = token

        def finish_press() -> None:
            if self._interrupted_presses.get(owner) is token:
                del self._interrupted_presses[owner]

        owner.call_later(finish_press)

    def capture_mouse(self, widget: Widget | None) -> None:
        """A queued press from before blur must not displace a newer drag."""
        if widget is None or widget not in self._interrupted_presses:
            super().capture_mouse(widget)

    def _finish_mouse_press(self, event: textual_events.MouseUp | textual_events.MouseDown) -> Widget | None:
        """End a press on release or when a second down reveals a missing release."""
        owner = self._mouse_presses.pop(event.button)
        if owner is None:
            return None
        if isinstance(event, textual_events.MouseUp):
            if self.mouse_captured is owner:
                return owner
            # A scrollbar's queued grab can take effect after MouseUp. Cancel
            # it even over the thumb. Other widgets can handle a direct hit.
            if self.mouse_captured is None and not isinstance(owner, ScrollBar):
                with contextlib.suppress(NoWidget):
                    if self.get_widget_at(*event.screen_offset)[0] is owner:
                        return owner

        if isinstance(event, textual_events.MouseUp) or owner in self._mouse_presses.values():
            from chrys.app.tui.terminal.widget import Terminal

            if isinstance(owner, Terminal):
                # Queue just this button's release behind the pending presses.
                # MouseRelease would also end the other button's drag.
                region = owner.region
                release = textual_events.MouseUp.from_event(owner, event._apply_offset(-region.x, -region.y))
                owner.call_later(owner.on_mouse_up, release)
                return owner
        self._cancel_press(owner, event.screen_offset)
        return owner

    def _recover_vscode_mouse(self, *, manual: bool) -> bool:
        """Cycle tracking only on a lost release or an explicit request."""
        driver = self._driver
        if (
            os.environ.get("TERM_PROGRAM") != "vscode"
            or driver is None
            or self._web_host
            or driver.is_headless
            or not driver._mouse
        ):
            return False
        modes = "\x1b[?1003l\x1b[?1003h"
        if manual:
            if self.focused is None or self.focused.id != "chat-input":
                return False
            self._clear_pointer_gesture()
            # Only request focus reports explicitly: enabling them elicits an immediate reply.
            encoding = "\x1b[?1016h" if getattr(driver, "_mouse_pixels", False) else "\x1b[?1006h"
            modes += encoding + "\x1b[?1004h"
        with contextlib.suppress(OSError, ValueError):
            driver.write(modes)
            driver.flush()
        return True

    def _display(self, screen: Screen, renderable: RenderableType | None) -> None:
        """Have the row overlay draw images over a frame, inside Textual's own write of it.

        Appending to the frame keeps Textual's synchronized update, cursor restore and Windows
        chunking around the images; a frame Textual skips or fails to render draws none.
        """
        graphics = self._terminal_graphics
        super()._display(screen, renderable if graphics is None else graphics.frame(renderable))

    def _load_screen_css(self, screen: Screen) -> None:
        """Load native secondary-screen CSS without restyling the underlay.

        Textual updates the entire App when it discovers a Screen stylesheet.
        Chrys secondary-screen styles are screen-local, so existing MainScreen
        nodes cannot start matching them. Parse globally so subsequently mounted
        children see the new rules, then update only the already-registered
        screen root. Keep Textual's behavior for web and the startup MainScreen.

        This is a version-gated fork of Textual's private
        ``App._load_screen_css`` implementation. The intentional semantic deltas
        are updating ``screen`` rather than the entire App, and parsing the live
        stylesheet in place rather than reparsing into a fresh one: the fresh
        stylesheet's empty rule cache re-tokenizes every source, while the live
        cache only holds rules for the current variables (``set_variables``
        clears it), so only the new sources are tokenized.
        """
        if (
            TEXTUAL_VERSION != _TEXTUAL_LOAD_SCREEN_CSS_FORK_VERSION
            or running_under_textual_web_driver()
            or self._main_screen is None
            or screen is self._main_screen
        ):
            super()._load_screen_css(screen)
            return

        if self.css_monitor is not None:
            self.css_monitor.add_paths(screen.css_path)

        update = False
        for path in screen.css_path:
            if not self.stylesheet.has_source(str(path), ""):
                self.stylesheet.read(path)
                update = True
        if screen.CSS:
            try:
                screen_path = inspect.getfile(screen.__class__)
            except TypeError, OSError:
                screen_path = ""
            screen_class_var = f"{screen.__class__.__name__}.CSS"
            if not self.stylesheet.has_source(screen_path, screen_class_var):
                self.stylesheet.add_source(
                    screen.CSS,
                    read_from=(screen_path, screen_class_var),
                    is_default_css=False,
                    scope=screen._css_type_name if screen.SCOPED_CSS else "",
                )
                update = True
        if update:
            self.stylesheet.parse()
            self.stylesheet.update(screen)

    def _refresh_notifications(self) -> None:
        """Show toasts under the header with the newest on top.

        Textual appends each new toast below the older ones and scrolls the
        rack to its end, the right stacking for its bottom-docked rack. Chrys
        docks the rack under the header, so new toasts mount ahead of the
        older ones and the rack keeps its start in view: the stack grows
        downward from the newest toast.

        This is a version-gated fork of Textual's private
        ``App._refresh_notifications`` and ``ToastRack.show``. The only
        intentional semantic delta is where new toasts mount and which end of
        the rack stays in view.
        """
        if TEXTUAL_VERSION != TEXTUAL_TOAST_RACK_FORK_VERSION:
            super()._refresh_notifications()
            return
        refresh_newest_first(self)

    def _prune(self, *nodes: Widget, parent: DOMNode | None = None) -> AwaitRemove:
        """Prune whole-screen overlays without relayout of the screen beneath.

        Textual's generic DOM prune refreshes the parent with ``layout=True``.
        Screens fill the viewport independently, so removing a Screen from the
        App cannot change MainScreen geometry. Descendant pruning retains the
        stock path, including its required parent layout.
        """
        whole_screens = parent is self and nodes and all(isinstance(node, Screen) for node in nodes)
        if not whole_screens:
            return super()._prune(*nodes, parent=parent)

        # Suppress only App.refresh(layout=True). Textual's normal post-prune
        # path also transfers hover state to the newly revealed screen, which
        # must still happen without moving the mouse.
        await_remove = super()._prune(*nodes, parent=None)
        try:
            revealed_screen = self.screen
        except ScreenStackError, NoScreen:
            return await_remove

        if self.mouse_over is None:
            return await_remove

        async def update_mouse_over_after_remove() -> None:
            await await_remove
            if revealed_screen._running:
                try:
                    mouse_over, hover_over = revealed_screen.get_hover_widgets_at(*self.mouse_position).widgets
                except NoWidget:
                    self._set_mouse_over(None, None)
                else:
                    self._set_mouse_over(mouse_over, hover_over)

        self.call_next(update_mouse_over_after_remove)
        return await_remove

    async def on_event(self, event: textual_events.Event) -> None:
        """Observe pointer gestures and GC activity before Textual dispatches input."""
        forwarded = event.is_forwarded
        other_click = None
        if not forwarded:
            if isinstance(event, textual_events.MouseDown) and event.button:
                if event.button in self._mouse_presses:
                    self._finish_mouse_press(event)
                self._gc_pointer_buttons_down.add(event.button)
            elif isinstance(event, textual_events.MouseUp) and event.button:
                self._gc_pointer_buttons_down.discard(event.button)
                # Ignore late releases after an interrupted gesture.
                if not self._web_host:
                    if event.button not in self._mouse_presses:
                        return
                    owner = self._finish_mouse_press(event)
                    # Textual clears the press position on any release. Keep
                    # it with the other button's target for fold drag detection.
                    target = self._mouse_down_widget
                    if target is not owner:
                        if target is not None and target in self._mouse_presses.values():
                            other_click = target, self.screen._mouse_down_offset
                        self._mouse_down_widget = None
            elif isinstance(event, textual_events.MouseMove):
                if event.button == 1 and event.screen_offset != self.mouse_position:
                    self._discard_dragged_fold_click()
                if event.button:
                    self._gc_pointer_buttons_down.add(event.button)
                    self._gc_freeze.note_input(occurred_at=event.time)
                elif self._mouse_presses:
                    # A multiplexer can omit both blur and release. End the
                    # child's gesture on this hover, before the next click.
                    self._queue_terminal_focus(False)
                    self._cancel_pointer_gesture()
                    self._queue_terminal_focus(True)
                elif self._gc_pointer_buttons_down:
                    self._gc_pointer_buttons_down.clear()
            elif isinstance(event, (textual_events.AppBlur, textual_events.AppFocus)):
                self._gc_pointer_buttons_down.clear()

            if isinstance(event, _GC_ACTIVITY_EVENTS):
                self._gc_freeze.note_input(occurred_at=event.time)
                if isinstance(event, textual_events.Resize):
                    self._gc_freeze.request_absorb(
                        reason=GcAbsorbReason.VIEWPORT_UPDATED,
                        terminal_boundary=False,
                        requested_at=event.time,
                    )
            # Recover before dispatching a click from the same batch of input.
            if (
                isinstance(event, textual_events.Key)
                and event.key == "ctrl+l"
                and self._recover_vscode_mouse(manual=True)
            ):
                return
        await super().on_event(event)
        if other_click is not None:
            self._mouse_down_widget, self.screen._mouse_down_offset = other_click
        elif not forwarded and isinstance(event, textual_events.MouseDown) and event.button and not self._web_host:
            self._mouse_presses[event.button] = self.mouse_captured or self._mouse_down_widget

    def _discard_dragged_fold_click(self) -> None:
        origin = self._mouse_down_widget
        if origin is None or not origin.is_attached or (press := self.screen._mouse_down_offset) is None:
            return

        from chrys.app.tui.widgets.chat.guide_fold import SameCellClick

        if any(
            isinstance(widget, SameCellClick) and widget.fold_click_at(origin, press)
            for widget in origin.ancestors_with_self
        ):
            # Textual sends motion to the hovered widget, then can synthesize a click at the press target.
            # Drop only that click. The screen still owns the drag selection.
            self._mouse_down_widget = None

    @property
    def current_theme(self) -> Theme:
        if self.theme_preview is not None and self.theme_preview.current is not None:
            return self.theme_preview.current
        return super().current_theme

    def get_css_variables(self) -> dict[str, str]:
        if self.theme_preview is not None and self.theme_preview.variables is not None:
            self.theme_variables = self.theme_preview.variables.copy()
            return self.theme_variables
        return super().get_css_variables()

    def begin_theme_preview(self, theme: Theme) -> bool:
        from chrys.app.tui.themes.preview import ThemePreview

        if self.theme_preview is not None:
            return False
        self._theme_preview_source = self.theme
        self.theme_preview = ThemePreview(self)
        return self.theme_preview.show(theme)

    def end_theme_preview(self) -> None:
        preview = self.theme_preview
        if preview is None:
            return
        source = self.get_theme(self.theme)
        restored = source is not None and preview.show(source)
        self.theme_preview = None
        if not restored:
            # Restore classes, Rich consumers and CSS even if preview admission
            # failed. Closing an editor must never persist a fallback selection.
            self.suspend_theme_choice()
            try:
                if source is None:
                    self.set_reactive(App.theme, DEFAULT_THEME)
                self._watch_theme(self.theme)
            finally:
                self.resume_theme_choice()

    def suspend_theme_choice(self) -> None:
        self._theme_selection_depth += 1

    def resume_theme_choice(self) -> None:
        self._theme_selection_depth = max(0, self._theme_selection_depth - 1)

    def register_user_theme(self, theme: Theme) -> None:
        from chrys.app.tui.theme_loader import theme_is_read_only

        if theme_is_read_only(theme.name):
            raise ValueError("Built-in themes are read-only")
        self.register_theme(theme)
        self._user_theme_names.add(theme.name)

    def apply_saved_theme(self, theme: Theme) -> None:
        """Apply an editor's successful save and make it the new preview exit target."""
        self.register_user_theme(theme)
        preview = self.theme_preview
        # Only a completed save commits a selection while editing. Reuse the
        # normal watcher/persistence path, then retain the editor's live preview.
        self.theme_preview = None
        try:
            self.apply_theme_setting(theme.name)
            self._theme_preview_source = self.theme
        finally:
            self.theme_preview = preview

    def unregister_user_theme(self, name: str) -> None:
        """Forget a deleted file and repair its applied selection, including previews."""
        from chrys.app.tui.theme_loader import theme_is_read_only
        from chrys.app.tui.themes.preview import ThemePreview

        if theme_is_read_only(name):
            raise ValueError("Built-in themes are read-only")
        if name in {self.theme, self._settings.theme}:
            preview = self.theme_preview
            self.theme_preview = None
            previous = self.theme
            self.apply_theme_setting(DEFAULT_THEME)
            if preview is not None:
                # Applying a different name schedules the required style pass.
                # An already active fallback also needs to shed its draft CSS.
                if previous == self.theme:
                    self._watch_theme(self.theme)
                self._theme_preview_source = self.theme
                self.theme_preview = ThemePreview(self)
        self.unregister_theme(name)
        self._user_theme_names.discard(name)

    def themes_after(self, scan: UserThemeScan) -> tuple[str, ...]:
        """The theme names :meth:`follow_user_themes` would leave registered."""
        gone = scan.absent_from(self._user_theme_names)
        names = {name for name in self.available_themes if name not in gone}
        return tuple(names.union(theme.name for theme in scan.themes))

    def follow_user_themes(self, scan: UserThemeScan) -> None:
        """Put the theme files and the settings' theme on screen, recording no choice.

        A style pass reaches the whole transcript, so it runs only when what is
        on screen changes, and once: a new or edited theme that is not showing
        costs none, and one whose variables the styles reject is never shown
        (recovering from it would be a second pass, on every reload after).
        Nothing is written, even when the settings name a theme that no longer
        exists: that costs this session's colours, not the setting. A preview
        owns ``theme`` until it closes; the picker and the editor stay shut
        during a reload, so none should be open here.
        """
        if self.theme_preview is not None or self._theme_selection_depth:
            return
        active = self.theme
        edited = {theme.name: theme for theme in scan.themes if self.get_theme(theme.name) != theme}
        gone = scan.absent_from(self._user_theme_names)
        registered = (set(self.available_themes) - gone) | set(edited)
        target = DEFAULT_THEME
        for name in (self._settings.theme, active):
            if name not in registered:
                continue
            if name == active and name not in edited:
                target = name
                break
            theme = edited.get(name) or self.get_theme(name)
            if theme is not None and self._parses_with(self.stylesheet, self._css_variables_of(theme)):
                target = name
                break
            edited.pop(name, None)
            reason = f"Theme {name!r} has invalid CSS; it was not applied"
            self.call_next(self._bus.publish, user_theme_warning(name, reason))
        for theme in edited.values():
            self.register_user_theme(theme)
        self.suspend_theme_choice()
        try:
            if target != active:
                self.theme = target
            elif target in edited:
                self._watch_theme(active)
                self._gc_freeze.request_reclaim(reason=GcReclaimReason.THEME_UPDATED, prompt=False)
        finally:
            self.resume_theme_choice()
        for name in gone:
            self.unregister_theme(name)
            self._user_theme_names.discard(name)

    def _css_variables_of(self, theme: Theme) -> dict[str, str]:
        return with_tui_css_variables(
            theme, {**self.get_theme_variable_defaults(), **theme.to_color_system().generate(), **theme.variables}
        )

    @staticmethod
    def _parses_with(stylesheet: Stylesheet, variables: dict[str, str]) -> bool:
        """Whether these same styles work with *variables*, leaving the live sheet alone."""
        probe = Stylesheet(variables=variables)
        probe.source = stylesheet.source.copy()
        try:
            probe.parse()
        except StylesheetError, TokenError:
            return False
        return True

    def _watch_theme(self, theme_name: str) -> None:
        """Apply the selected theme and persist confirmed choices."""
        if self.theme_preview is not None:
            self.set_reactive(App.theme, self._theme_preview_source)
            return
        previous_theme = self._gc_effective_theme
        if self.ansi_color is not None:
            self.ansi_color = None
        super()._watch_theme(theme_name)
        # Persist the choice so it survives restart.  Skip no-op writes
        # (startup applies the already-persisted value), ignore transient names
        # not registered as real themes, and stay out of startup entirely —
        # see ``_theme_persist_armed`` in ``__init__``.
        if (
            self._theme_persist_armed
            and theme_name
            and theme_name in self.available_themes
            and theme_name != self._settings.theme
        ):
            self._record_theme_choice(theme_name)
        self._gc_effective_theme = theme_name
        if previous_theme and theme_name != previous_theme:
            self._gc_freeze.request_reclaim(
                reason=GcReclaimReason.THEME_UPDATED,
                prompt=False,
            )

    def _recover_user_theme(self, stylesheet: Stylesheet, error: Exception) -> bool:
        """Fall back only if these same styles work with the default theme."""
        if self.theme_preview is not None:
            return self.theme_preview.recover(stylesheet, error)
        name = self.theme
        if name not in self._user_theme_names:
            return False
        fallback = self._css_variables_of(CHRYS_THEME)
        if not self._parses_with(stylesheet, fallback):
            # An application CSS error must still surface as an application error.
            return False
        stylesheet.set_variables(fallback)
        # As with an unknown saved theme, recovery must not overwrite the choice.
        armed = self._theme_persist_armed
        self._theme_persist_armed = False
        try:
            self.theme = DEFAULT_THEME
        finally:
            self._theme_persist_armed = armed
        logger.warning("User theme %r failed CSS parsing; using %s", name, DEFAULT_THEME, exc_info=error)
        warning = user_theme_warning(name, f"Theme {name!r} has invalid CSS; using {DEFAULT_THEME}")
        if self._main_screen is None:
            self._startup_warnings.append(warning)
        else:
            self.call_next(self._bus.publish, warning)
        return True

    def _record_theme_choice(self, theme_name: str) -> None:
        """Persist a theme choice and overlay it on the shared handle, as a pair."""
        if self.theme_preview is not None or self._theme_selection_depth:
            return
        self._settings_handle.override(theme=theme_name)
        failure = persist_theme(theme_name)
        if failure is None:
            self._settings_handle.confirm_written({"ui.theme": theme_name})
        else:
            self.notify(
                render_str(self.localizer, failure.display) if isinstance(failure, ConfigError) else str(failure),
                severity="error",
                markup=False,
            )

    def apply_theme_setting(self, theme_name: str) -> bool:
        """Apply and persist an explicit theme choice, including an unchanged fallback.

        Normally the reactive assignment runs ``_watch_theme`` and that
        persists. The exception is a theme already showing but not saved —
        a saved theme that no longer exists fell back to the default at
        startup, and the user now picks that default: the reactive does not
        fire on an equal value, so the persist/overlay pair runs directly.
        """
        if self.theme_preview is not None:
            from chrys.app.tui.screens.settings.dialog import THEME_PREVIEW_HINT

            self.notify(render_str(self.localizer, THEME_PREVIEW_HINT.bind()), severity="warning", markup=False)
            return False
        if theme_name not in self.available_themes:
            return False
        if theme_name == self.theme:
            if theme_name != self._settings.theme:
                self._record_theme_choice(theme_name)
            return True
        self.theme = theme_name
        return True

    def action_command_palette(self) -> None:
        """Repurpose command palette shortcut as quit."""
        self.exit()

    async def action_quit(self) -> None:
        """Ctrl+Q with a modal on top: let the Settings dialog commit what is being typed first.

        The dialog may sit under another modal (a confirmation, a file picker),
        so the whole stack is checked rather than the top screen alone.
        """
        main = self._main_screen
        if main is not None:
            # Only the main screen opens Settings. Before it exists there is nothing to
            # commit, and importing here could race the main screen's import on its thread.
            from chrys.app.tui.screens.settings import SettingsDialog

            for screen in self.screen_stack:
                if isinstance(screen, SettingsDialog):
                    screen.commit_pending()
        if main is not None and main in self.screen_stack and main.background_tasks_running:
            main.action_quit()  # It asks whether the background commands may stop.
            return
        self.exit()

    def copy_to_clipboard(self, text: str) -> None:
        """Include stock Textual copy/cut actions in the native Windows queue."""
        if uses_native_windows_clipboard():
            if not copy_text_to_clipboards(self, text):
                self.notify(render_str(self.localizer, COPY_FAILED.bind()), severity="error", markup=False)
        else:
            super().copy_to_clipboard(text)

    def on_clipboard_write_failed(self, event: ClipboardWriteFailed) -> None:
        event.stop()
        if self.is_running and clipboard_failure_is_current(self, event):
            self.notify(render_str(self.localizer, COPY_FAILED.bind()), severity="error", markup=False)

    def action_copy_with_insert(self) -> None:
        """Copy the focused editor selection, then fall back to the screen selection."""
        copy_with_insert(self)

    def action_paste_with_insert(self) -> None:
        """Route clipboard text through the same Paste event used by the terminal driver."""
        paste_with_insert(self)

    def action_help_quit(self) -> None:
        """Localize stock App's inherited ctrl+c hint (English notify)."""
        for key, active_binding in self.active_bindings.items():
            if active_binding.binding.action in ("quit", "app.quit"):
                self.notify(
                    render_str(self.localizer, _QUIT_HELP.bind(key=key)),
                    title=render_str(self.localizer, _QUIT_HELP_TITLE.bind()),
                    markup=False,
                )
                return

    def _record_editor_keymap_override(self, value: str) -> None:
        """Record the editor's keymap pick like the theme and locale pickers.

        A RUNTIME override on the shared handle keeps settings describing the
        screen — the persisting write next to it swallows failures, and a
        reload must not un-switch the visible keymap.
        """
        self._settings_handle.override(editor_keymap=value)

    def _build_main_screen(self) -> MainScreen:
        """Build the main screen mounted at startup.

        Subclasses can override this factory to provide a MainScreen variant
        while reusing the standard app bootstrap.
        """
        from chrys.app.tui.screens.main import MainScreen

        return MainScreen(
            self._bus,
            state_store=self._state_store,
            agent_registry=self._agent_registry,
            model_registry=self._model_registry,
            active_model_profile_id=self._settings.model_profile,
            apply_saved_model_on_restore=self._apply_saved_model_on_restore,
            workspace_mru_max_entries=self._settings.workspace_mru_max_entries,
            editor_keymap=self._settings.editor_keymap,
            trajectory_verify_commands=self._settings.trajectory_verify_commands,
            engine_provider=lambda: self._engine,
            settings_handle=self._settings_handle,
            localization=self.localizer,
            locale_controller=self._locale_controller,
            on_editor_keymap_changed=self._record_editor_keymap_override,
            approval_mode=self._engine.approval_mode,
            reset_program_status=self._program_status_reporter.reset_context,
        )

    def compose(self) -> ComposeResult:
        """Paint the native app shell before importing the main screen."""
        if self._show_startup_loading:
            from rich.text import Text
            from textual.containers import Center, Vertical
            from textual.widgets import Static

            from chrys.app.tui.util.logo import TUI_LOGO
            from chrys.app.tui.widgets.loading import ChrysLoadingIndicator

            self._startup_loading_indicator = ChrysLoadingIndicator(id="startup-loading")
            # Each row centers itself (the indicator centers its dots); the shell centers the rows.
            with Vertical(id="startup-shell"):
                with Center():
                    yield Static(Text(TUI_LOGO.strip("\n")), id="startup-logo")
                yield self._startup_loading_indicator

    def enable_session_takeover(self) -> None:
        """Only the native CLI owns its entire process; embedded apps never opt in."""
        self._takeover_listener = TakeoverListener(
            lambda: self._engine.session.guard.takeover_owner, self._takeover_idle, self._finish_takeover
        )

    def _takeover_idle(self) -> bool:
        screen = self._main_screen
        engine = self._engine
        tasks = engine.session.background_tasks
        return (
            not self._exit
            and not self._closing
            and screen is not None
            and self.screen is screen
            and screen.idle_for_takeover()
            and engine.session_id is not None
            and engine.session.guard.owns(engine.session_id)
            and not engine.session.shutting_down
            and engine.session.pending_conversation_save is None
            and not engine.permits.agent_loading
            and not engine.side_questions_block_takeover
            and not engine.execution_busy()
            and engine.turns.turn_state.lease.workflow_start_refusal() is None
            and not (tasks and tasks.running)
        )

    def _finish_takeover(self) -> None:
        """Commit the native process exit before another input or session transition can run."""
        self._engine.session.mark_closing()
        self.exit()  # Unmount drains engine children, saves, and releases the active lock.

    async def on_mount(self) -> None:
        """Start the main screen after the optional loading shell paints."""
        if self._takeover_listener is not None:
            try:
                self._engine.session.guard.takeover_port = await self._takeover_listener.start()
            except OSError:
                logger.debug("Session takeover unavailable", exc_info=True)
        open_clipboard(self)
        await self._program_status_reporter.subscribe()
        self._set_terminal_title_for_cwd()
        # Closing the terminal or SIGTERM quits without asking, so the session's background commands stop.
        for signum in HANGUP_SIGNALS:
            asyncio.get_running_loop().add_signal_handler(signum, self.exit)
        if self._show_startup_loading:
            self._startup_task = asyncio.create_task(self._mount_main_after_refresh())
            return
        screen, profile = await self._prepare_main_screen()
        if profile is not None or self._startup_session_id:
            self._startup_task = asyncio.create_task(self._start_engine_after_refresh(profile, screen))
        self._left_behind_task = asyncio.create_task(self._offer_to_stop_left_behind(screen))

    async def _mount_main_after_refresh(self) -> None:
        """Own deferred screen construction and agent startup as one task."""
        try:
            if not await self._wait_for_startup_refresh():
                return
            # Importing is most of the wait; off the event loop, the loading dots keep moving.
            await asyncio.to_thread(import_module, "chrys.app.tui.screens.main")
            if self.exiting:
                return
            indicator = self._startup_loading_indicator
            if indicator is not None:
                indicator.pause_animation()
            screen, profile = await self._prepare_main_screen()
            self._left_behind_task = asyncio.create_task(self._offer_to_stop_left_behind(screen))
            if profile is not None or self._startup_session_id:
                await self._start_engine_after_refresh(profile, screen)
        except asyncio.CancelledError:
            raise
        except Exception as error:
            self._handle_exception(error)
        finally:
            indicator = self._startup_loading_indicator
            if indicator is not None:
                indicator.pause_animation()

    async def _prepare_main_screen(self) -> tuple[MainScreen, AgentProfile | None]:
        """Mount the main screen and prepare its subscriptions and loading state."""
        # Here, not at mount: the main screen's import has brought in the image code by now.
        from chrys.app.tui.graphics.manager import start_terminal_graphics

        self._terminal_graphics = start_terminal_graphics(
            self, enabled=self._settings.chat_image_graphics, report=self._terminal_report
        )
        screen = self._build_main_screen()
        await self.push_screen(screen)
        self._main_screen = screen
        if self._update_check is not None:
            self._update_check_task = asyncio.create_task(self._run_update_check(self._update_check, screen))
        self._gc_freeze.start()
        if self._gc_freeze.startup_warning is not None:
            self._startup_warnings.append(
                Warning(code=_GC_FREEZE_DISABLED_WARNING_CODE, message=self._gc_freeze.startup_warning)
            )
        if self._gc_freeze.started:
            self._gc_freeze_watchdog = self.set_interval(GC_FREEZE_WATCHDOG_PERIOD_SECONDS, self._gc_freeze.on_tick)

        # A restore replaces the transcript. Add its startup notice afterwards.
        await self._publish_startup_warnings(defer_migration_notice=True)

        registry = self._agent_registry
        if not registry.list_profiles():
            if self._startup_workspace_id is not None:
                try:
                    registry.load_all_readonly()
                except ConfigError as exc:
                    self.exit(return_code=1, message=render_str(self.localizer, exc.display))
                    return screen, None
            else:
                registry.load_all()

        profile = resolve_launch_profile(registry, self._profile_name)
        # A saved session can supply its own agent even when the launch default is unavailable.
        if profile is not None or self._startup_session_id:
            screen.set_startup_agent_loading(True)
        elif is_managed_agent_selector(self._profile_name):
            await self._exit_missing_agent()
        else:
            # No engine start means no restore either: the bootstrap settings
            # stay in force, so their warnings are due after all.
            await self._flush_deferred_settings_warnings()
            await self._publish_startup_warnings()
        return screen, profile

    async def _exit_missing_agent(self) -> None:
        from chrys.orchestration.session_host import agent_profile_not_found

        error = await asyncio.to_thread(agent_profile_not_found, self._profile_name, self._agent_registry)
        message = render_str(self.localizer, error.display_message) if error.display_message else str(error)
        self.exit(return_code=1, message=message)

    async def _start_engine_after_refresh(self, profile: AgentProfile | None, screen: MainScreen) -> None:
        """Let the main screen paint before agent construction imports its tools."""
        if await self._wait_for_startup_refresh():
            opened = await self._start_engine(profile, screen)
            await self._publish_startup_warnings()
            # Only once the session asked for is open: cleanup must not prune its file backups.
            if opened and self._idle_mutation_cleanup is not None:
                self._idle_mutation_cleanup()

    async def _publish_startup_warnings(self, *, defer_migration_notice: bool = False) -> None:
        warnings, self._startup_warnings = self._startup_warnings, []
        for warning in warnings:
            if defer_migration_notice and warning.code == MIGRATION_NOTICE:
                self._startup_warnings.append(warning)
            else:
                await self._bus.publish(warning)

    async def _wait_for_startup_refresh(self) -> bool:
        """Wait for a paint while tolerating shutdown and a late callback."""
        painted: asyncio.Future[None] = asyncio.get_running_loop().create_future()

        def on_painted() -> None:
            if not painted.done():
                painted.set_result(None)

        if not self.call_after_refresh(on_painted):
            return False
        await painted
        return not self.exiting

    @property
    def exiting(self) -> bool:
        """Whether the app is ending: an exit was requested, or the pump is closing after a crash."""
        # exit() records its request before ExitApp closes the message pump.
        return self._exit or self._closing or not self.is_running

    async def _run_update_check(self, check: UpdateCheck, screen: MainScreen) -> None:
        # A check that fails in any way just leaves the welcome screen as it is.
        try:
            await check.run(screen.show_update_notice)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.debug("Update check failed", exc_info=True)

    async def _offer_to_stop_left_behind(self, screen: MainScreen) -> None:
        """Ask whether to stop the background commands launches that crashed left running."""
        from chrys.app.tui.screens.dialogs.background_task import confirm_stopping_left_behind

        try:
            # After the startup session: what it asks comes first.
            if self._startup_task is not None:
                await asyncio.wait([self._startup_task])
            left = await asyncio.to_thread(find_left_behind, resolve_sessions_dir(create=False))
            if not left:
                return
            answer: asyncio.Future[bool] = asyncio.get_running_loop().create_future()

            def settle(stop: bool | None) -> None:
                if not answer.done():
                    answer.set_result(bool(stop))

            commands = [command for record in left for command in record.commands]
            self.push_screen(confirm_stopping_left_behind(commands, screen), settle)
            await asyncio.to_thread(stop_left_behind if await answer else forget_left_behind, left)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.warning("Could not check for background commands left running", exc_info=True)

    async def _flush_deferred_settings_warnings(self, *, fallback: bool = False) -> None:
        if fallback:
            from chrys.foundation.config.warnings import settings_warning_events

            # Reset installed the launch directory's settings. The deferred
            # warnings belong to the session we could not open.
            self._deferred_settings_warnings = settings_warning_events(self._loaded_settings)
        for w in self._deferred_settings_warnings:
            await self._bus.publish(w)
        self._deferred_settings_warnings.clear()

    async def _start_engine(self, profile: AgentProfile | None, screen: MainScreen) -> bool:
        """Start the backend without holding Textual's mount path.

        Returns whether it started, with the session the launch asked for, if any.
        """
        restoring_session = bool(self._startup_session_id)
        try:
            while self._startup_session_id:
                # A missing launch plugin may become available after restoring a different agent.
                launch = profile
                if launch is None and is_managed_agent_selector(self._profile_name):
                    launch = self._profile_name
                await self._engine.prepare(launch)
                problem = await self._restore_startup_session(screen, self._startup_session_id)
                if problem is None:
                    self._startup_session_id = ""
                    self._deferred_settings_warnings.clear()
                    return True
                screen.cancel_startup_session_restore()
                screen.set_startup_agent_loading(True)
                await self._engine.reset_after_failed_startup_restore()
                screen.set_startup_workspace_pending(False)
                start_new = await self._choose_new_startup_session(screen, problem)
                screen.set_startup_workspace_pending(True)
                if start_new:
                    self._startup_session_id = ""
                    await self._flush_deferred_settings_warnings(fallback=True)
            if profile is None:
                await self._exit_missing_agent()
                return False
            if self._startup_workspace_id is None:
                await self._engine.start(profile)
            else:
                await self._engine.start(
                    profile,
                    workspace_id=self._startup_workspace_id,
                    workspace=Workspace.from_cwd(self._startup_workspace_cwd),
                    workspace_snapshot=self._startup_workspace_snapshot,
                )
            return not restoring_session
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            screen.set_startup_workspace_pending(False)
            if self._startup_workspace_id is not None:
                display = workspace_error_display(exc)
                message = render_str(self.localizer, display) if display is not None else str(exc)
                if isinstance(exc, MissingWorkspacePrimary):
                    message = _workspace_restart_message(self.localizer, message, restoring_session=restoring_session)
                self.exit(return_code=1, message=message)
                return False
            if screen.is_startup_agent_loading():
                screen.set_startup_agent_loading(False)
                self._show_startup_failure(screen, exc)
            logger.exception("Engine startup failed")
            return False

    async def _restore_startup_session(self, screen: MainScreen, selector: str) -> MessageRef | None:
        workspace_start = self._startup_workspace_id is not None
        screen.set_startup_agent_loading(True)
        meta = await lookup_session(self._state_store, selector, require_inactive=True)
        if isinstance(meta, MessageRef):
            if workspace_start:
                raise RuntimeError(render_str(self.localizer, meta))
            return meta
        await self._dismiss_startup_load_dialog_before_restore(screen)
        try:
            outcome = (
                await screen.restore_startup_session(
                    meta.session_id,
                    saved_cwd=meta.primary_cwd,
                    workspace_id=self._startup_workspace_id,
                    workspace_snapshot=self._startup_workspace_snapshot,
                    primary_cwd=self._startup_workspace_cwd,
                )
                if workspace_start
                else await screen.restore_startup_session(meta.session_id, saved_cwd=meta.primary_cwd)
            )
        except Exception as exc:
            if workspace_start:
                raise
            logger.warning("Failed to restore startup session %s", selector, exc_info=True)
            return _SESSION_RESTORE_FAILED.bind(session_id=selector, error=str(exc))
        if outcome == "restored":
            return None

        def error_detail(error: Error) -> str:
            return with_display_hint(
                error.message if error.display_message is None else render_str(self.localizer, error.display_message),
                render_str(self.localizer, error.display_hint) if error.display_hint is not None else None,
                render=lambda message: render_str(self.localizer, message),
            )

        if workspace_start:
            # --workspace never falls back to another folder or workspace: it exits.
            if isinstance(outcome, Error):
                raise RuntimeError(error_detail(outcome))
            if outcome == "declined":
                status = render_str(self.localizer, _WORKSPACE_SESSION_RESTORE_DECLINED.bind())
                restart = render_str(self.localizer, _WORKSPACE_SESSION_RESTORE_RESTART.bind())
                raise RuntimeError(f"{status}\n{restart}")
            raise RuntimeError(
                render_str(
                    self.localizer,
                    _WORKSPACE_SESSION_RESTORE_FAILED.bind(session_id=session_short_id(meta.session_id)),
                )
            )
        if isinstance(outcome, Error) and outcome.code == "session_in_use":
            return SESSION_IN_USE.bind(session_id=selector)
        if isinstance(outcome, Error) and outcome.code == "session_not_found":
            return SESSION_NOT_FOUND.bind(session_id=selector)
        if isinstance(outcome, Error):
            # A workspace or settings error carries its own text; the startup message still names the session.
            return _SESSION_RESTORE_FAILED.bind(session_id=selector, error=error_detail(outcome))
        return _SESSION_RESTORE_FALLBACK.bind(session_id=selector)

    async def _dismiss_startup_load_dialog_before_restore(self, screen: MainScreen) -> None:
        await screen.dismiss_startup_load_dialog_before_restore()

    async def _choose_new_startup_session(self, screen: MainScreen, problem: MessageRef) -> bool:
        """Only the explicit new-session action may abandon the requested session."""
        from chrys.app.tui.screens.dialogs.confirm import StartupSessionChoiceDialog

        await screen.dismiss_startup_load_dialog_before_restore()
        answer: asyncio.Future[bool] = asyncio.get_running_loop().create_future()

        def settle(start_new: bool | None) -> None:
            if not answer.done():
                answer.set_result(start_new is True)

        await self.push_screen(
            StartupSessionChoiceDialog(
                title=_SESSION_NOTIFICATION_TITLE.bind(),
                message=problem,
                confirm_label=_START_NEW.bind(),
                cancel_label=_RETRY.bind(),
                locale_controller=self._locale_controller,
            ),
            settle,
        )
        return await answer

    def _set_terminal_title_for_cwd(self) -> None:
        """Set the terminal title for the active workspace directory."""
        set_app_terminal_title_for_current_cwd(self)

    def _show_startup_failure(self, screen: MainScreen, exc: Exception) -> None:
        """Surface startup failures that occur before AgentLoadStarted exists."""
        message = str(exc) or type(exc).__name__
        with contextlib.suppress(Exception):
            from chrys.app.tui.widgets.chrome.status_bar import StatusBar

            screen.query_one(StatusBar).flash(STATUS_AGENT_STARTUP_FAILED.bind(message=message), error=True)
        with contextlib.suppress(Exception):
            screen.notify(
                message,
                title=render_str(self.localizer, _AGENT_STARTUP_FAILED_TITLE.bind()),
                severity="error",
                timeout=10,
                markup=False,
            )

    def on_exit_app(self) -> None:
        """Free the terminal's images while the app's screen is still the terminal's.

        Textual leaves the alternate screen before Unmount, and kitty and Ghostty keep each screen's
        images apart: deleted any later, they would stay in the terminal's memory.
        """
        if self._terminal_graphics is not None:
            self._terminal_graphics.stop()

    async def on_unmount(self) -> None:
        """Shutdown engine on exit."""
        if self._takeover_listener is not None:
            self._takeover_listener.close()
        stop_clipboard(self)
        try:
            # While the terminal can still be written (Unmount precedes the
            # driver close), settle the OSC 7501 record on idle and stop
            # reporting; the engine shutdown below then cannot overwrite it.
            await self._program_status_reporter.close()
            if self._terminal_graphics is not None:
                # Its images were freed when the app exited or crashed; this also ends the payload job.
                await self._terminal_graphics.close()
            self._gc_freeze.close()
            if self._gc_freeze_watchdog is not None:
                self._gc_freeze_watchdog.stop()
                self._gc_freeze_watchdog = None
            if self._startup_task is not None and not self._startup_task.done():
                self._startup_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await self._startup_task
            self._startup_task = None
            if self._update_check_task is not None and not self._update_check_task.done():
                self._update_check_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await self._update_check_task
            self._update_check_task = None
            if self._left_behind_task is not None and not self._left_behind_task.done():
                self._left_behind_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await self._left_behind_task
            self._left_behind_task = None
            await self._engine.shutdown()
            # After the engine: its shutdown drains a still-finalizing run
            # whose success callback can schedule one last title task; the
            # updater must outlive the engine so that task is
            # cancelled and awaited (its closed flag backstops other hosts).
            if self._session_title_updater is not None:
                await self._session_title_updater.shutdown()
        finally:
            # Clipboard failures must not prevent engine, signal or title cleanup.
            try:
                await close_clipboard(self)
            except Exception:
                logger.debug("Clipboard shutdown failed", exc_info=True)
            finally:
                # Keep repeat hangups handled through the last bounded drain,
                # including cancellation or failure of clipboard cleanup.
                for signum in HANGUP_SIGNALS:
                    asyncio.get_running_loop().remove_signal_handler(signum)

    def _handle_exception(self, error: Exception) -> None:
        """Mirror Textual's crash handling, but also dump the traceback to a file.

        Textual's default path renders the traceback to ``self.error_console``
        (stderr) only after the terminal has been restored at shutdown.  That
        is great for visibility but the trace is lost the moment the user
        clears the terminal.  Writing it to ``~/.chrys/logs/error.log`` gives
        the user a persistent copy without changing Textual's console output.
        """
        # File logging must NEVER break the crash-handling path.
        with contextlib.suppress(Exception):
            self._write_crash_log(error)
        if self._terminal_graphics is not None:
            # The app ends without handling ExitApp: free the terminal's images as ``on_exit_app`` does.
            with contextlib.suppress(Exception):
                self._terminal_graphics.stop()
        super()._handle_exception(error)

    def _write_crash_log(self, error: Exception) -> None:
        """Write a plain-text crash report to ``~/.chrys/logs/error.log``.

        The first crash within a single app run truncates the file (so stale
        data from a previous run never confuses the user); subsequent crashes
        in the same run append, preserving cascading teardown errors that
        Textual would otherwise collect into ``_exit_renderables``.
        """
        import traceback
        from datetime import datetime

        pinfo = chrys_platform.get_platform()
        log_path = pinfo.config_dir / "logs" / "error.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)

        mode = "w" if not self._crash_log_initialized else "a"
        self._crash_log_initialized = True

        version = __version__

        # Indent every line of the (possibly multi-line) error message by 4
        # spaces so continuation lines stay visually inside the Error block.
        msg_lines = str(error).splitlines() or [""]
        first_msg, *rest_msg = msg_lines
        message_block = "\n".join([f"    Message: {first_msg}", *(f"    {line}" for line in rest_msg)])

        header = (
            "================================================================\n"
            f"{APP_DISPLAY_NAME} Crash Report\n"
            f"Time:     {datetime.now().astimezone().isoformat(timespec='seconds')}\n"
            f"Version:  {version}\n"
            f"OS:       {pinfo.os_display}\n"
            f"Release:  {pinfo.os_version}\n"
            f"Arch:     {pinfo.arch}\n"
            f"Shell:    {pinfo.shell.path}\n"
            f"Cwd:      {chrys_platform.safe_getcwd()}\n"
            "Error:\n"
            f"    {type(error).__name__}\n"
            f"{message_block}\n"
            "================================================================\n"
        )

        # Try a rich Traceback for parity with what Textual prints to stderr
        # (frames + locals).  Fall back to stdlib if rich rendering itself
        # raises — we must always produce *some* output here.
        body: str
        try:
            import io

            import rich
            from rich.console import Console
            from rich.traceback import Traceback

            buf = io.StringIO()
            console = Console(file=buf, no_color=True, force_terminal=False, width=120)
            tb = Traceback.from_exception(
                type(error),
                error,
                error.__traceback__,
                show_locals=True,
                locals_max_length=5,
                suppress=[rich],
            )
            console.print(tb)
            body = buf.getvalue()
        except Exception:
            body = "".join(traceback.format_exception(type(error), error, error.__traceback__))

        with open(log_path, mode, encoding="utf-8") as f:
            f.write(header)
            f.write(body)
            if not body.endswith("\n"):
                f.write("\n")
            f.write("\n")


def _workspace_restart_message(localizer: Localizer, message: str, *, restoring_session: bool) -> str:
    restart = _WORKSPACE_SESSION_RESTORE_RESTART if restoring_session else _WORKSPACE_RESTART
    return f"{message}\n{render_str(localizer, restart.bind())}"


def main(app_cls: type[ChrysApp] = ChrysApp) -> None:
    """Entry point for the ``chrys`` console script.

    ``app_cls`` lets development tools swap in a ``ChrysApp`` subclass
    while reusing the rest of the bootstrap wiring.  Defaults to
    ``ChrysApp`` for the production entry point.
    """
    import logging

    from chrys.app.features.session_title import SessionTitleUpdater
    from chrys.app.update_check import for_this_copy
    from chrys.foundation.config.warnings import settings_warning_events
    from chrys.orchestration.engine.assembly import assemble_agent_engine
    from chrys.orchestration.startup import bootstrap_runtime, configure_utf8_stdio, start_idle_mutation_cleanup
    from chrys.service.state.store import JsonFileStateStore

    configure_utf8_stdio()

    # Early argparse prose remains English; dynamic error details are sanitized.
    parser = SanitizingArgumentParser(
        formatter_class=WorkspaceHelpFormatter,
        description=f"{APP_DISPLAY_NAME} - A general-purpose extensible agent platform for rapidly building and evolving custom agents.",
    )
    add_startup_session_option(parser)
    parser.add_argument(
        "-a", "--agent", default="", help="Start with the given agent profile id, name, or display name."
    )
    parser.add_argument(
        "-m",
        "--model",
        default="",
        help="Start with the given active model profile id or name.",
    )
    workspace_flags = parser.add_mutually_exclusive_group()
    workspace_flags.add_argument("--workspace", metavar="WORKSPACE", help="Open a workspace by name or ID prefix")
    workspace_flags.add_argument(
        *WORKDIR_OPTIONS, default="", metavar="DIR", help="Start in the given working directory."
    )
    args = parser.parse_args()
    selected = None
    workspace_snapshot = None
    workspace_cwd = ""
    if args.workspace is not None:
        try:
            selected, workspace_snapshot, workspace_cwd = open_launch_workspace(args.workspace)
        except (MissingWorkspacePrimary, WorkspaceRegistryError) as exc:
            freeze_process_env()
            localizer = Localizer(load_settings().settings.locale)
            display = render_str(localizer, exc.display_message)
            if isinstance(exc, MissingWorkspacePrimary):
                display = _workspace_restart_message(localizer, display, restoring_session=bool(args.session))
            parser.exit(1, f"{display}\n")
        except (OSError, ValueError) as exc:
            parser.exit(1, f"Error: {exc}\n")
    if (
        selected is None
        and (missing_cwd := launch_cwd_missing_message(workdir_flag=True, workdir=args.workdir)) is not None
    ):
        parser.exit(1, f"Error: {missing_cwd}\n")
    if args.workdir:
        workdir = Path(args.workdir).expanduser()
        if not workdir.is_dir():
            parser.error(f"workdir does not exist or is not a directory: {args.workdir}")
        os.chdir(workdir)

    log_dir = chrys_platform.get_platform().config_dir / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    debug_log = configure_debug_logging(log_dir / "debug.log")
    try:
        # Silence noisy third-party loggers
        logging.getLogger("markdown_it").setLevel(logging.WARNING)

        # Install the in-memory log handler used by the F6 Log Viewer modal
        # *before* any engine / agent / profile code runs, so logs emitted
        # during startup (profile load, engine build, OTel setup, first agent
        # construction) are captured and visible the moment the viewer is
        # opened.
        from chrys.app.tui.screens.logs import install_log_handler

        install_log_handler()

        # A restored session can have a different workdir policy than the
        # terminal. Reuse the guard's lookup before freezing restart settings.
        from chrys.foundation.guard import startup_session_workdir

        root = startup_session_workdir() if args.session and not workspace_cwd else Path(workspace_cwd or os.getcwd())
        bootstrap = bootstrap_runtime(workdir=root)

        bus = EventBus()
        registry = AgentProfileRegistry()
        if selected is not None:
            try:
                registry.load_all_readonly()
            except ConfigError as exc:
                parser.exit(1, f"{render_str(Localizer(bootstrap.loaded.settings.locale), exc.display)}\n")
        else:
            registry.load_all()
        model_registry = ModelProfileRegistry()
        model_registry.load_all()
        from chrys.service.plugins.runtime import discover_profiles

        discover_profiles(root, registry, model_registry)
        loaded = _apply_startup_active_model_selection(parser, bootstrap.loaded, model_registry, args.model)
        state_store = JsonFileStateStore()
        session_title_updater = SessionTitleUpdater(bus, state_store)

        def _on_successful_turn() -> None:
            on_buddy_successful_turn()
            session_title_updater.on_turn_finished()

        engine = assemble_agent_engine(
            bus,
            loaded_settings=loaded,
            agent_registry=registry,
            state_store=state_store,
            model_registry=model_registry,
            on_successful_turn=_on_successful_turn,
            on_turn_started=session_title_updater.on_turn_started,
            surface=SessionSurface.TUI,
            record_hook_runs=True,
        )

        # Last before the app runs: Textual would type the terminal's replies into the prompt as keys.
        terminal_report = ask_terminal(os.environ, enabled=loaded.settings.chat_image_graphics)
        app = app_cls(
            bus,
            engine,
            settings_handle=engine.settings_handle,
            profile_name=args.agent,
            state_store=state_store,
            agent_registry=registry,
            model_registry=model_registry,
            startup_warnings=[*bootstrap.warnings],
            settings_warnings=settings_warning_events(loaded),
            startup_session_id=args.session or "",
            startup_workspace_id=selected.id if selected is not None else None,
            startup_workspace_snapshot=workspace_snapshot,
            startup_workspace_cwd=workspace_cwd,
            apply_saved_model_on_restore=not bool(args.model.strip()),
            session_title_updater=session_title_updater,
            update_check=for_this_copy(enabled=loaded.settings.update_check, served=running_under_textual_web_driver()),
            idle_mutation_cleanup=lambda: start_idle_mutation_cleanup(
                loaded,
                state_store.sessions_root,
                opened_identity=state_store.sessions_root_identity,
            ),
            show_startup_loading=True,
            terminal_report=terminal_report,
        )
        try:
            # On Windows, the ProactorEventLoop shutdown can raise KeyboardInterrupt
            # from GetQueuedCompletionStatus when a pending signal races with asyncio
            # runner cleanup.  The app has already exited at this point — safe to suppress.
            if isinstance(app, ChrysApp) and not running_under_textual_web_driver():
                app.enable_session_takeover()
            with contextlib.suppress(KeyboardInterrupt):
                app.run()
            if selected is not None and app.return_code:
                raise SystemExit(app.return_code)
        finally:
            # Safety net: ensure terminal is fully restored after native Textual exits.
            # Textual should handle this, but shell PTY activity during shutdown can
            # race with cleanup, leaving mouse tracking, focus reports, or alt screen on.
            _restore_terminal_after_run(app)
            _reset_terminal_title_after_run()
            if isinstance(app, ChrysApp):
                _print_settings_save_failure(app)
    finally:
        stop_debug_logging(debug_log)


if __name__ == "__main__":
    main()

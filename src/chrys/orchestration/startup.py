# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared process bootstrap for Chrys entrypoints."""

from __future__ import annotations

import contextlib
import logging
import os
import sys
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from chrys.foundation.branding import APP_DISPLAY_NAME
from chrys.foundation.config.context import EvalContext
from chrys.foundation.config.errors import ConfigError
from chrys.foundation.config.process_settings import install_process_settings, settle_session_root
from chrys.foundation.config.runtime_pointer import MODEL_POINTER_KEY, remember_file_model, set_model_pointer
from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import (
    DEFAULT_EVAL_CONTEXT,
    LoadedSettings,
    load_settings,
    trusted_idle_cleanup_days,
)
from chrys.foundation.events.types import Warning
from chrys.foundation.i18n import CatalogLoadWarning, CatalogWarningCode, msg
from chrys.foundation.i18n.formatting import format_message

logger = logging.getLogger(__name__)

_INVALID_NO_PROXY_ENV = msg(
    "startup.invalid_no_proxy_env",
    fallback="{var} is invalid for httpx and was ignored ({value}). Remove or fix this environment value.",
)
_INVALID_PROXY_ENV = msg(
    "startup.invalid_proxy_env",
    fallback=(
        "{var} is not a proxy address {app} can use and was ignored ({value}). "
        "Use an http://, https://, socks5:// or socks5h:// address, or remove this environment value."
    ),
)
_CATALOG_LOAD_FAILED = msg(
    "i18n.catalog_load_failed",
    fallback="Could not load translations for locale {locale}; using English.",
)
_RAW_HTTP_CAPTURE_ON = msg(
    "startup.raw_http_capture_on",
    fallback=(
        "Raw HTTP capture is on ({source}): logs record prompts, model output, and any credentials"
        " in URLs, custom headers, or request bodies in plain text. Turn it off when you are done."
    ),
)
_NOTIFICATIONS_MIGRATION_RETRY = msg(
    "startup.notifications_migration_retry",
    fallback="Could not import previous notification preferences. The migration will retry on the next start.",
)
_NOTIFICATIONS_MIGRATION_FAILED = msg(
    "startup.notifications_migration_failed",
    fallback=(
        "Notification migration into {path} failed ({error}). It will retry on the next start. "
        "Until then, your previous notification preferences may not apply."
    ),
)


@dataclass(frozen=True)
class RuntimeBootstrap:
    """Result of entrypoint runtime bootstrapping."""

    loaded: LoadedSettings
    warnings: list[Warning] = field(default_factory=list)

    @property
    def settings(self) -> Settings:
        """The assembled settings, for callers that need nothing else."""
        return self.loaded.settings


def _dangerous_setting_warnings(loaded: LoadedSettings) -> list[Warning]:
    """Say out loud what a dangerous switch is doing to this process.

    Not a rejected value, so it never appears in ``LoadedSettings.warnings``:
    the setting is valid, took effect, and that is the problem. Raw HTTP capture
    writes full prompts, model output, and any unredacted URL, custom header, or body
    credentials to disk, and it persists across restarts by design — someone who
    turned it on to chase one bug should not find out months later that it never
    stopped.

    Composed from the installed process values rather than the candidate
    settings, because this field is ``Apply.RESTART``: a reload that changed it
    would report a state this process is not in.
    """
    from chrys.foundation.config.process_settings import process_settings
    from chrys.foundation.config.warnings import setting_source_label

    if not process_settings().raw_http_capture:
        return []
    key = "log.raw_http_capture"
    display_message = _RAW_HTTP_CAPTURE_ON.bind(source=setting_source_label(key, loaded.source_for(key)))
    return [
        Warning(
            code="raw_http_capture_on",
            message=format_message(display_message),
            display_message=display_message,
        )
    ]


def _migrate_legacy_settings(backup: Callable[[Path, bytes | None], None]) -> list[Warning]:
    """Import notification preferences and move retired theme names and keys at startup."""
    from chrys.foundation.config.migrations import (
        migrate_buddy_model_profile,
        migrate_notifications_v0,
        migrate_renamed_theme,
    )
    from chrys.foundation.config.user_settings import user_settings_path

    warnings: list[Warning] = []
    try:
        migrate_notifications_v0(backup=backup)
    except Exception as error:
        display_message = _NOTIFICATIONS_MIGRATION_FAILED.bind(path=str(user_settings_path()), error=str(error))
        warnings.append(
            Warning(
                code="notifications_migration_failed",
                message=format_message(display_message),
                display_message=_NOTIFICATIONS_MIGRATION_RETRY.bind()
                if isinstance(error, ConfigError)
                else display_message,
                display_hint=error.display if isinstance(error, ConfigError) else None,
            )
        )
    try:
        migrate_renamed_theme(backup=backup)
    except Exception:
        logger.info("Could not rename the saved theme in %s", user_settings_path(), exc_info=True)
    try:
        migrate_buddy_model_profile(_buddy_model_profile, backup=backup)
    except Exception:
        logger.info("Could not move the saved buddy model in %s", user_settings_path(), exc_info=True)
    return warnings


def _buddy_model_profile(model_id: str) -> str | None:
    """The model profile a saved bare buddy model id becomes, for ``migrate_buddy_model_profile``.

    A value that already names a profile stays; a model exactly one profile
    serves becomes that profile's id; anything else becomes ``""``, the active
    profile. While a profile file or the directory cannot be read, the answer
    could change once it can, so it is None and the value waits.
    """
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.resolver import resolve_profile_selector

    registry = ModelProfileRegistry()
    directory, scan = registry.read_profiles()
    if scan.invalid or scan.directory_error is not None:
        return None
    registry.install_profiles(directory, scan)
    if resolve_profile_selector(registry, model_id) is not None:
        return model_id
    serving = [profile.id for profile in registry.list_profiles() if profile.model_id == model_id]
    return serving[0] if len(serving) == 1 else ""


def catalog_load_warning(warning: CatalogLoadWarning) -> Warning:
    """Compose a catalog-load failure for a root's normal warning route."""
    display_message = _CATALOG_LOAD_FAILED.bind(locale=warning.requested_locale)
    return Warning(
        code=str(CatalogWarningCode.LOAD_FAILED),
        message=format_message(display_message),
        display_message=display_message,
    )


def configure_utf8_stdio() -> None:
    """Force UTF-8 for this process and spawned subprocesses."""
    os.environ.setdefault("PYTHONUTF8", "1")
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            with contextlib.suppress(Exception):
                reconfigure(encoding="utf-8", errors="replace")


def set_process_title(title: str = "chrys") -> None:
    """Set the visible process title when the optional platform support works."""
    try:
        from setproctitle import setproctitle
    except Exception:
        return

    with contextlib.suppress(Exception):
        setproctitle(title)


def bootstrap_runtime(
    *,
    configure_stdio: bool = False,
    apply_patches: bool = True,
    setup_telemetry: bool = True,
    eval_context: EvalContext = DEFAULT_EVAL_CONTEXT,
    workdir: Path | None = None,
) -> RuntimeBootstrap:
    """Freeze the startup environment, apply process patches, and build settings.

    Args:
        eval_context: The frontend's own policy, passed *into* the load rather
            than substituted afterwards. ``chrys run`` raises the transient
            retry default, and that number is an input to the working directory layer's
            tighten/loosen verdicts — replacing it after the fact would arrive
            after the decisions it informs.
        workdir: The session directory from which to load trusted settings. The TUI and ``chrys run`` pass their working
            directory — except a ``chrys run --session`` restore, which passes
            nothing because the saved session's own root is the one the restore
            loads from; the ACP manager passes nothing — its base settings are
            loaded without a working-directory layer because each session derives its own
            root, and a manager-level working directory layer would leak one session's
            trust decisions into every other.
    """
    set_process_title()

    if configure_stdio:
        configure_utf8_stdio()

    from chrys.foundation.config.process_env import freeze_process_env
    from chrys.service.profiles.models.env_bridge import sanitize_no_proxy_env, sanitize_proxy_url_env

    freeze_process_env()

    warnings = [
        Warning(
            code="invalid_proxy",
            message=(
                f"{var} is not a proxy address {APP_DISPLAY_NAME} can use and was ignored ({value!r}). "
                "Use an http://, https://, socks5:// or socks5h:// address, or remove this environment value."
            ),
            display_message=_INVALID_PROXY_ENV.bind(var=var, app=APP_DISPLAY_NAME, value=repr(value)),
        )
        for var, value in sanitize_proxy_url_env().items()
    ]
    warnings.extend(
        Warning(
            code="invalid_no_proxy",
            message=f"{var} is invalid for httpx and was ignored ({value!r}). Remove or fix this environment value.",
            display_message=_INVALID_NO_PROXY_ENV.bind(var=var, value=repr(value)),
        )
        for var, value in sanitize_no_proxy_env().items()
    )
    from chrys.foundation.platform import get_platform
    from chrys.orchestration.workdir_migration import WorkdirMigration

    migration = WorkdirMigration(get_platform().config_dir)
    migration.migrate_global()
    warnings.extend(_migrate_legacy_settings(migration.backup_config_original))

    if apply_patches:
        from chrys.foundation.patches import apply_all

        apply_all()

    loaded = settle_session_root(load_settings(workdir=workdir, eval_context=eval_context))
    install_process_settings(loaded)
    migration.migrate_sessions()
    warnings.extend(migration.finish())
    remember_file_model(loaded.file_model)
    # Seed the live model pointer with the layered verdict, origin intact —
    # never an unconditional overwrite: when the shell exported a value, that
    # value IS the verdict, so the write is a no-op and the origin stays ENV.
    if loaded.settings.model_profile:
        set_model_pointer(loaded.settings.model_profile, origin=loaded.source_for(MODEL_POINTER_KEY))
    warnings.extend(_dangerous_setting_warnings(loaded))

    if setup_telemetry:
        from chrys.foundation.observability.setup import setup_otel

        setup_otel(loaded.settings)

    return RuntimeBootstrap(loaded=loaded, warnings=warnings)


def start_idle_mutation_cleanup(
    loaded: LoadedSettings,
    sessions_dir: Path,
    *,
    opened_identity: tuple[int, int] | None = None,
) -> None:
    """Delete ``mutations/`` file backups of inactive sessions in a daemon thread.

    *sessions_dir* and *opened_identity* come from the session store that opened
    the root, so no synchronous filesystem I/O runs on the startup thread.
    """
    import threading

    from chrys.foundation.config.process_settings import process_settings

    days = trusted_idle_cleanup_days(loaded)
    if days <= 0 or opened_identity is None:
        return
    # Read here: by the time the thread runs, another load may have replaced it.
    session_root = process_settings().session_root_dir

    def work() -> None:
        try:
            _clean_up_idle_mutations(days, session_root, sessions_dir, opened_identity)
        except Exception:
            logger.debug("Failed to clean idle mutation backups", exc_info=True)

    try:
        threading.Thread(target=work, name="icode-mutation-cleanup", daemon=True).start()
    except RuntimeError:
        logger.debug("Failed to start idle mutation cleanup thread", exc_info=True)


def _clean_up_idle_mutations(
    days: int, session_root: str, sessions_dir: Path, opened_identity: tuple[int, int]
) -> None:
    """Run idle cleanup only while *sessions_dir* remains the opened configured root."""
    from chrys.foundation.config.settings import configured_sessions_dir
    from chrys.foundation.platform.paths import dir_identity, real_path
    from chrys.service.mutations.idle_cleanup import delete_idle_mutation_blobs

    def verify_root() -> bool:
        configured = configured_sessions_dir(session_root)
        return (
            configured is not None
            and configured == real_path(sessions_dir)
            and dir_identity(sessions_dir) == opened_identity
        )

    if not verify_root():
        logger.warning("Idle backup cleanup skipped because the configured sessions directory is unavailable.")
        return
    delete_idle_mutation_blobs(sessions_dir, days, verify_root=verify_root)

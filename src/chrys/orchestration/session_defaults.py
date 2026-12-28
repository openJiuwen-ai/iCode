# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Settings shared by sessions of one host. Workspace layers belong to individual sessions."""

from __future__ import annotations

import threading
from dataclasses import dataclass, replace
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING

from chrys.foundation.config.context import EvalContext
from chrys.foundation.config.process_settings import reattribute_command_line, route_restart_settings
from chrys.foundation.config.runtime_pointer import (
    MODEL_POINTER_KEY,
    SessionDefaultModel,
    model_selection_revision,
    set_model_pointer,
)
from chrys.foundation.config.settings_store import LoadedSettings, load_settings, persist
from chrys.foundation.config.spec import SettingOrigin, Source
from chrys.foundation.config.user_settings import flatten_user_doc, user_settings_path
from chrys.foundation.config.yaml_store import read_yaml_doc
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.resolver import is_managed_model_route, stable_model_selector
from chrys.service.profiles.reload import ProfileReload

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable


@dataclass(frozen=True, slots=True)
class SettingSnapshot:
    """The saved value and the values actually used by the host and the selected session."""

    stored: object
    base: object
    base_source: Source
    session: object = None
    session_source: Source | None = None


class SessionDefaults:
    """One per multi-session host. Run blocking file operations off the event loop."""

    def __init__(self, loaded: LoadedSettings) -> None:
        self._base = loaded
        # The document lock only covers the file. Keep readers out until the
        # process pointer and the base for future sessions have caught up too.
        self._lock = threading.RLock()

    def write(self, key: str, value: object | None, *, models: ModelProfileRegistry | None = None) -> object:
        """Set a host default by document key, or remove it with None.

        A host-wide model choice also sets the process pointer. Merely editing
        a model profile or choosing a model for one session does not come here.
        """
        commit = self.prepare_write(key, value, models=models)
        return commit()

    def prepare_write(
        self, key: str, value: object | None, *, models: ModelProfileRegistry | None = None
    ) -> Callable[[], object]:
        """Capture the live registry on its owning loop before handing disk I/O to a worker."""
        if (
            key != MODEL_POINTER_KEY
            or not isinstance(value, str)
            or not value
            or is_managed_model_route(value)
            or (models is not None and models.get(value) is not None)
        ):
            return partial(self._commit, key, value)

        # Re-resolve display names on the worker. An injected registry may own
        # individual saved files without owning the whole user directory.
        bound_only = models is not None and not models.uninitialized
        profiles = ProfileReload(None, models or ModelProfileRegistry())

        def save_named_model() -> object:
            profiles.scan(read_only=True, bound_only=bound_only)
            profiles.check_versions()
            return self._commit(key, stable_model_selector(profiles.models, value))

        return save_named_model

    def _commit(self, key: str, value: object | None) -> object:
        with self._lock:
            result = persist({key: value}) if value is not None else persist({}, remove=(key,))
            result.require_saved()
            stored = result.written[key] if value is not None else None
            if key == MODEL_POINTER_KEY:
                pointer = str(stored) if stored else None
                set_model_pointer(pointer, origin=SettingOrigin(layer=Source.PROCESS_RUNTIME))
            self.refresh()
            return stored

    def read(self, keys: Iterable[str], *, session: LoadedSettings | None = None) -> dict[str, SettingSnapshot]:
        """Read only the requested keys against one published base."""
        selected = frozenset(keys)
        with self._lock:
            doc = read_yaml_doc(user_settings_path()) or {}
            values, _ = flatten_user_doc(doc, selected)
            return {
                key: SettingSnapshot(
                    values.get(key),
                    self._base.value_for(key),
                    self._base.source_for(key).layer,
                    session.value_for(key) if session is not None else None,
                    session.source_for(key).layer if session is not None else None,
                )
                for key in selected
            }

    def for_workspace(self, cwd: str) -> LoadedSettings:
        """Apply only this workspace's project layer, preserving process and CLI choices."""
        with self._lock:
            return self._load(Path(cwd))

    def refresh(self, *, strict: bool = False) -> None:
        """Refresh future sessions without replacing process startup or CLI values."""
        with self._lock:
            # A full reload must report an unreadable file before publishing a new base.
            if strict:
                load_settings(manual_reload=True, session_scoped_model=True)
            self._base = self._load()

    def _load(self, workdir: Path | None = None) -> LoadedSettings:
        base = self._base
        context = EvalContext(
            frontend_default_max_transient_retries=base.settings.frontend_default_max_transient_retries
        )
        fresh = _past_stale_seeded_pointer(load_settings(workdir=workdir, eval_context=context))
        loaded, _ = route_restart_settings(reattribute_command_line(fresh, base), base)
        # ACP owns the question lifetime, including an explicit no-timeout choice.
        # Other hosts can take a new timeout from the settings document.
        if base.source_for("tools.ask_user.timeout_seconds").layer is Source.CLI:
            return loaded.overlay(Source.CLI, ask_user_timeout_seconds=base.settings.ask_user_timeout_seconds)
        return loaded


def _past_stale_seeded_pointer(loaded: LoadedSettings) -> LoadedSettings:
    """Let the file's current model through a pointer that startup seeded from an older version of it.

    Startup parks the file's model in the process pointer, credited to the file,
    and the pointer outranks the file on every later load. A session built after
    the file changed would start on what it used to say, so it takes the file's
    value now and keeps it until a process-wide model choice is made.
    A pointer from any other source (a shell export, a process-wide selection)
    is a real choice and stands, as it does when the file cannot be read.
    """
    origin = loaded.source_for(MODEL_POINTER_KEY)
    value = loaded.file_model
    if origin.layer is not Source.USER or loaded.document_error is not None or loaded.settings.model_profile == value:
        return loaded
    settled = SessionDefaultModel(
        value, origin if value else SettingOrigin(layer=Source.DEFAULT), model_selection_revision()
    )
    return replace(
        loaded,
        settings=replace(loaded.settings, model_profile=value),
        provenance={**loaded.provenance, MODEL_POINTER_KEY: settled.origin},
        session_default_model=settled,
    )

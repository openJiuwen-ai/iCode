# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Local SDK projections for committed and effective interactive settings."""

from __future__ import annotations

from pathlib import Path

import pytest

from chrys.foundation.config.context import EvalContext
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.runtime_pointer import MODEL_POINTER_ENV, MODEL_POINTER_KEY
from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import LoadedSettings, PersistResult, SettingsHandle, load_settings
from chrys.foundation.config.spec import SettingOrigin, Source
from chrys.sdk import ModelProfileEdits, SessionDefaults, SettingsEdits
from chrys.service.profiles.models import env_bridge
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import ModelProfile


@pytest.mark.parametrize("from_env", [False, True])
def test_approval_receipt_before_first_edit_respects_environment(from_env: bool) -> None:
    key = "approval.default_mode"
    handle = SettingsHandle(
        LoadedSettings(
            settings=Settings(default_approval_mode="manual"),
            provenance={key: SettingOrigin(layer=Source.ENV)} if from_env else {},
        )
    )
    receipt = PersistResult(written={key: "auto"}, rejected={})
    receipt.confirm(handle)
    edits = SettingsEdits(handle)
    assert handle.loaded.value_for(key) == ("manual" if from_env else "auto")
    assert edits.projected_value(key, {key: "bypass"}) == ("manual" if from_env else "bypass")
    assert not edits.reload_dirty()


def test_deferred_sandbox_value_only_appears_in_the_editor() -> None:
    handle = SettingsHandle(
        LoadedSettings(
            settings=Settings(sandbox_backend="jiuwenbox"),
            provenance={},
            sandbox_next_start={"sandbox.backend": ("process", SettingOrigin(layer=Source.DEFAULT))},
        )
    )
    edits = SettingsEdits(handle)
    assert handle.loaded.value_for("sandbox.backend") == "jiuwenbox"
    assert edits.projected_value("sandbox.backend") == "process"
    assert edits.restart_pending_keys() == {"sandbox.backend"}
    assert not edits.reload_dirty()


@pytest.mark.parametrize("pinned", [False, True])
def test_host_defaults_respect_only_explicit_ask_user_timeout_overrides(tmp_path: Path, pinned: bool) -> None:
    freeze_process_env()
    key = "tools.ask_user.timeout_seconds"
    loaded = load_settings()
    if pinned:
        loaded = loaded.overlay(Source.CLI, ask_user_timeout_seconds=None)
    defaults = SessionDefaults(loaded)
    defaults.write(key, 15)
    snapshot = defaults.read([key], session=defaults.for_workspace(str(tmp_path)))[key]
    assert snapshot.stored == 15
    assert snapshot.base == snapshot.session == (None if pinned else 15)
    assert snapshot.base_source == snapshot.session_source == (Source.CLI if pinned else Source.USER)


def test_host_keeps_its_retry_default_after_a_settings_write(tmp_path: Path) -> None:
    freeze_process_env()
    defaults = SessionDefaults(load_settings(eval_context=EvalContext(frontend_default_max_transient_retries=7)))
    defaults.write("rollback.snapshots_keep", 5)
    assert defaults.for_workspace(str(tmp_path)).settings.frontend_default_max_transient_retries == 7


def test_host_saves_the_named_model_by_id(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(MODEL_POINTER_ENV, "")
    freeze_process_env()
    defaults = SessionDefaults(load_settings())
    edits = ModelProfileEdits(ModelProfileRegistry())
    edits.save(ModelProfile(id="a", name="Production", model_id="model-a"))
    assert defaults.write(MODEL_POINTER_KEY, "Production") == "a"
    assert env_bridge.get_active_profile_id() == env_bridge.get_global_default_profile_id() == "a"


def test_editor_removes_a_default_selected_by_name(tmp_path: Path) -> None:
    registry = ModelProfileRegistry()
    registry.load_all(tmp_path / "embedded")
    edits = ModelProfileEdits(registry)
    path = edits.save(ModelProfile(id="a", name="Production", model_id="model-a"))
    edits.save(ModelProfile(id="b", name="Other", model_id="model-b"))
    env_bridge.set_global_default_profile_id("Production")
    result = edits.delete_edit("a", env_bridge.get_global_default_profile_id())
    assert not path.exists()
    assert result.default_id == env_bridge.get_global_default_profile_id() == "b"

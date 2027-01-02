# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Local SDK projections for committed and effective interactive settings."""

from __future__ import annotations

from pathlib import Path

import pytest

from chrys.foundation.config.context import EvalContext
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.runtime_pointer import MODEL_POINTER_ENV, MODEL_POINTER_KEY
from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import LoadedSettings, PersistResult, SettingsHandle, load_settings, persist
from chrys.foundation.config.spec import SettingOrigin, Source
from chrys.sdk import ModelProfileEdits, SessionDefaults, SettingsEdits, refresh_edited_models
from chrys.service.profiles.models import env_bridge
from chrys.service.profiles.models.loader import ModelProfileLoadError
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


@pytest.mark.parametrize("models", [None, ModelProfileRegistry()])
def test_host_saves_the_named_model_by_id(monkeypatch: pytest.MonkeyPatch, models: ModelProfileRegistry | None) -> None:
    monkeypatch.setenv(MODEL_POINTER_ENV, "")
    freeze_process_env()
    defaults = SessionDefaults(load_settings())
    edits = ModelProfileEdits(ModelProfileRegistry())
    edits.save(ModelProfile(id="a", name="Production", model_id="model-a"))
    assert defaults.write(MODEL_POINTER_KEY, "Production", models=models) == "a"
    assert env_bridge.get_active_profile_id() == env_bridge.get_global_default_profile_id() == "a"


def test_host_resolves_a_reassigned_name_without_replacing_the_live_registry(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(MODEL_POINTER_ENV, "")
    freeze_process_env()
    defaults = SessionDefaults(load_settings())
    editor = ModelProfileEdits(ModelProfileRegistry())
    editor.save(ModelProfile(id="a", name="Production", model_id="model-a"))
    live = ModelProfileRegistry()
    live.load_all()
    editor.save(ModelProfile(id="a", name="Development", model_id="model-a"))
    editor.save(ModelProfile(id="b", name="Production", model_id="model-b"))

    assert defaults.write(MODEL_POINTER_KEY, "Production", models=live) == "b"
    assert env_bridge.get_active_profile_id() == env_bridge.get_global_default_profile_id() == "b"
    assert live.get("b") is None


@pytest.mark.asyncio
async def test_editor_removes_a_default_selected_by_name(tmp_path: Path) -> None:
    registry = ModelProfileRegistry()
    registry.load_all(tmp_path / "embedded")
    edits = ModelProfileEdits(registry)
    path = edits.save(ModelProfile(id="a", name="Production", model_id="model-a"))
    edits.save(ModelProfile(id="b", name="Other", model_id="model-b"))
    await refresh_edited_models(registry)
    env_bridge.set_global_default_profile_id("Production")
    result = edits.delete_edit("a", env_bridge.get_global_default_profile_id())
    assert not path.exists()
    assert result.default_id == env_bridge.get_global_default_profile_id() == "b"


def test_embedded_model_cannot_overwrite_a_user_profile_with_the_same_id(tmp_path: Path) -> None:
    user = ModelProfileEdits(ModelProfileRegistry())
    user_path = user.save(ModelProfile(id="a", name="User", model_id="user-model"))
    original = user_path.read_bytes()
    embedded = tmp_path / "embedded"
    embedded.mkdir()
    path = embedded / "a.yaml"
    path.write_text("id: a\nname: Embedded\nmodel_id: embedded-model\n", encoding="utf-8")
    registry = ModelProfileRegistry()
    registry.load_all(embedded)
    edits = ModelProfileEdits(registry)

    with pytest.raises(ValueError, match="user models directory"):
        edits.save_edit(ModelProfile(id="a", name="Edited", model_id="new"), "a")
    with pytest.raises(ValueError, match="user models directory"):
        edits.delete_edit("a", "a")
    assert user_path.read_bytes() == original
    assert path.exists()
    model = registry.get("a")
    assert model is not None and model.model_id == "embedded-model"


def test_new_editor_honors_an_existing_default_and_its_legacy_file() -> None:
    original = ModelProfileEdits(ModelProfileRegistry())
    path = original.save(ModelProfile(id="a", name="Alpha", model_id="one"))
    legacy = path.rename(path.with_suffix(".yml"))
    env_bridge.set_global_default_profile_id("a")

    edits = ModelProfileEdits(ModelProfileRegistry())
    result = edits.save_edit(ModelProfile(id="b", name="Beta", model_id="two"), "a")
    assert result.default_id == env_bridge.get_global_default_profile_id() == "a"
    assert edits.delete("a").deleted
    assert not legacy.exists()


def test_model_edit_keeps_a_name_selection_until_rename_commits(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(MODEL_POINTER_ENV, "Alpha")
    registry = ModelProfileRegistry()
    edits = ModelProfileEdits(registry)
    edits.save(ModelProfile(id="a", name="Alpha", model_id="one"))
    edits.save(ModelProfile(id="b", name="Beta", model_id="two"))
    draft = edits.editable_profiles()[0]
    draft.name = "Changed"
    edits.save_edit(draft, "b")
    assert env_bridge.get_active_profile_id() == "a"
    draft.name = "Unsaved"
    assert {p.id: p.name for p in edits.editable_profiles()} == {"a": "Changed", "b": "Beta"}


def test_invalid_model_edit_preserves_the_saved_model() -> None:
    edits = ModelProfileEdits(ModelProfileRegistry())
    original = ModelProfile(id="a", name="Alpha", model_id="one")
    path = edits.save(original)
    before = path.read_bytes()
    with pytest.raises(ModelProfileLoadError, match="http_read_timeout"):
        edits.save_edit(ModelProfile(id="a", name="Alpha", model_id="one", http_read_timeout=0), "")
    assert path.read_bytes() == before
    assert edits.editable_profiles() == [original]


@pytest.mark.asyncio
async def test_closing_editor_after_external_removal_adopts_remaining_default(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(MODEL_POINTER_ENV, "a")
    registry = ModelProfileRegistry()
    registry.load_all()
    edits = ModelProfileEdits(registry)
    path = edits.save(ModelProfile(id="a", name="Alpha", model_id="one"))
    edits.save_edit(ModelProfile(id="b", name="Beta", model_id="two"), "")
    path.unlink()
    await refresh_edited_models(registry)
    assert env_bridge.get_active_profile_id() == "b"


@pytest.mark.asyncio
async def test_embedded_reload_rechecks_only_the_user_models_saved_by_this_editor(tmp_path: Path) -> None:
    directory = tmp_path / "embedded"
    directory.mkdir()
    registry = ModelProfileRegistry()
    registry.load_all(directory)
    editor = ModelProfileEdits(registry)
    user = ModelProfile(id="a", name="User", model_id="one")
    path = editor.save(user)
    ModelProfileEdits(ModelProfileRegistry()).save(ModelProfile(id="other", name="Unrelated"))
    shadow = directory / "a.yaml"
    shadow.write_text("id: a\nname: Embedded\nmodel_id: two\n", encoding="utf-8")
    await refresh_edited_models(registry)
    assert registry.get("a") == ModelProfile(id="a", name="Embedded", model_id="two")
    shadow.unlink()
    await refresh_edited_models(registry)
    assert registry.get("a") == user
    assert registry.source_paths("a") == [path]
    assert registry.get("other") is None

    path.write_text("id: b\nname: New owner\n", encoding="utf-8")
    await refresh_edited_models(registry)
    assert registry.get("a") is None
    assert not registry.source_paths("a")
    with pytest.raises(ValueError, match="belongs to"):
        editor.delete("a")
    assert path.exists()


def test_injected_registry_resolves_names_from_its_saved_files_only(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(MODEL_POINTER_ENV, "")
    freeze_process_env()
    defaults = SessionDefaults(load_settings())
    live = ModelProfileRegistry()
    live.register(ModelProfile(id="host", name="Injected", model_id="host"))
    editor = ModelProfileEdits(live)
    editor.save(ModelProfile(id="a", name="Production", model_id="model-a"))
    editor.save(ModelProfile(id="b", name="Testing", model_id="model-b"))
    other = ModelProfileEdits(ModelProfileRegistry())
    other.save(ModelProfile(id="a", name="Development", model_id="model-a"))
    other.save(ModelProfile(id="b", name="Production", model_id="model-b"))
    other.save(ModelProfile(id="c", name="Production", model_id="unrelated"))

    assert defaults.write(MODEL_POINTER_KEY, "Production", models=live) == "b"
    assert live.get("c") is None


def test_injected_model_cannot_claim_a_user_file_with_the_same_id() -> None:
    user = ModelProfileEdits(ModelProfileRegistry())
    path = user.save(ModelProfile(id="local", name="User", model_id="user"))
    original = path.read_bytes()
    registry = ModelProfileRegistry()
    injected = ModelProfile(id="local", name="Host", model_id="host")
    registry.register(injected)
    edits = ModelProfileEdits(registry)

    with pytest.raises(ValueError):
        edits.save(injected)
    with pytest.raises(ValueError):
        edits.delete("local")
    assert registry.get("local") == injected
    assert path.read_bytes() == original


@pytest.mark.parametrize("default", ["a", "acme/review-kit:model/review", "acme/review-kit:model/review@abc"])
def test_model_save_keeps_an_external_or_project_default(default: str) -> None:
    edits = ModelProfileEdits(ModelProfileRegistry())
    edits.save(ModelProfile(id="a", name="Alpha", model_id="one"))
    edits.save(ModelProfile(id="b", name="Beta", model_id="two"))
    durable = "b" if default == "a" else default
    persist({MODEL_POINTER_KEY: durable})
    edits.save_edit(ModelProfile(id="a", name="New", model_id="one"), default)
    assert env_bridge.get_global_default_profile_id() == durable


def test_rename_does_not_retarget_active_name_to_a_case_variant(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(MODEL_POINTER_ENV, "Alpha")
    edits = ModelProfileEdits(ModelProfileRegistry())
    edits.save(ModelProfile(id="a", name="Alpha", model_id="one"))
    edits.save(ModelProfile(id="b", name="alpha", model_id="two"))
    edits.save_edit(ModelProfile(id="a", name="New", model_id="one"), "b")
    assert env_bridge.get_active_profile_id() == "a"


def test_save_again_after_an_external_default_change_keeps_a_model_added_by_the_other_window() -> None:
    left = ModelProfileEdits(ModelProfileRegistry())
    left.save(ModelProfile(id="a", name="Alpha", model_id="one"))
    env_bridge.set_global_default_profile_id("a")
    right = ModelProfileEdits(ModelProfileRegistry())
    right.save(ModelProfile(id="b", name="Beta", model_id="two"))
    env_bridge.set_global_default_profile_id("b")
    selector = "a"
    for timeout in (90, 91):
        draft = ModelProfile(id="a", name="Alpha", model_id="one", http_read_timeout=timeout)
        selector = left.save_edit(draft, selector).default_id
        assert selector == env_bridge.get_global_default_profile_id() == "b"


@pytest.mark.parametrize("operation", ["save", "delete"])
def test_edit_respects_a_default_cleared_in_another_window(operation: str) -> None:
    edits = ModelProfileEdits(ModelProfileRegistry())
    a = ModelProfile(id="a", name="Alpha", model_id="one")
    edits.save(a)
    edits.save(ModelProfile(id="b", name="Beta", model_id="two"))
    env_bridge.set_global_default_profile_id("a")
    selector = env_bridge.get_global_default_profile_id()
    env_bridge.set_global_default_profile_id("")
    result = edits.save_edit(a, selector) if operation == "save" else edits.delete_edit(a.id, selector)
    assert result.default_id == env_bridge.get_global_default_profile_id() == ""


@pytest.mark.parametrize("operation", ["save", "delete"])
def test_nondefault_edit_retains_spelling_for_later_rename(operation: str) -> None:
    edits = ModelProfileEdits(ModelProfileRegistry())
    edits.save(ModelProfile(id="a", name="Alpha", model_id="one"))
    b = ModelProfile(id="b", name="Beta", model_id="two")
    edits.save(b)
    env_bridge.set_global_default_profile_id("AlPhA")
    result = edits.save_edit(b, "AlPhA") if operation == "save" else edits.delete_edit(b.id, "AlPhA")
    assert result.default_id == env_bridge.get_global_default_profile_id() == "AlPhA"
    edits.save_edit(ModelProfile(id="a", name="New", model_id="one"), result.default_id)
    assert env_bridge.get_global_default_profile_id() == "a"


@pytest.mark.parametrize("operation", ["save", "delete"])
def test_stale_editor_draft_cannot_overwrite_or_restore_an_external_change(operation: str) -> None:
    left = ModelProfileEdits(ModelProfileRegistry())
    a = ModelProfile(id="a", name="Alpha", model_id="one")
    path = left.save(a)
    right = ModelProfileEdits(ModelProfileRegistry())
    if operation == "save":
        right.save(ModelProfile(id="a", name="Alpha", model_id="two"))
    else:
        right.delete("a")
    before = path.read_bytes() if path.exists() else None
    with pytest.raises(ValueError, match="changed on disk"):
        left.save_edit(a, "")
    assert (path.read_bytes() if path.exists() else None) == before
    assert not env_bridge.get_global_default_profile_id()


@pytest.mark.parametrize("imported", [False, True])
def test_editor_delete_requires_reload_after_another_window_changed_the_target(imported: bool) -> None:
    original = ModelProfile(id="a", name="Alpha", model_id="one")
    path = ModelProfileEdits(ModelProfileRegistry()).save(original)
    targets = [path]
    if imported:
        targets.append(path.rename(path.with_name("imported.yml")))
    env_bridge.set_global_default_profile_id("a")
    registry = ModelProfileRegistry()
    left = ModelProfileEdits(registry)
    right = ModelProfileEdits(ModelProfileRegistry())
    right.save(ModelProfile(id="a", name="Renamed" if imported else "Alpha", model_id="two"))
    before = [p.read_bytes() for p in targets]

    with pytest.raises(ValueError, match="changed on disk"):
        left.delete_edit("a", "a")
    assert [p.read_bytes() for p in targets] == before
    assert registry.get("a") == original
    assert env_bridge.get_global_default_profile_id() == "a"

    fresh = ModelProfileEdits(ModelProfileRegistry())
    right.save(ModelProfile(id="b", name="Beta", model_id="other"))
    assert fresh.delete_edit("a", "a").default_id == "b"
    assert not any(p.exists() for p in targets)


def test_editor_can_clear_a_missing_target_and_use_the_updated_fallback() -> None:
    left = ModelProfileEdits(ModelProfileRegistry())
    left.save(ModelProfile(id="a", name="Alpha", model_id="one"))
    left.save(ModelProfile(id="b", name="Beta", model_id="two"))
    env_bridge.set_global_default_profile_id("a")
    right = ModelProfileEdits(ModelProfileRegistry())
    right.delete("a")
    right.save(ModelProfile(id="b", name="Other", model_id="three"))
    result = left.delete_edit("a", "a")
    assert result.missing
    assert result.default_id == env_bridge.get_global_default_profile_id() == "b"
    assert left.editable_profiles() == [ModelProfile(id="b", name="Other", model_id="three")]


@pytest.mark.parametrize("operation", ["save", "delete"])
def test_new_default_id_matching_old_display_name_is_not_owned_by_the_editor(operation: str) -> None:
    left = ModelProfileEdits(ModelProfileRegistry())
    a = ModelProfile(id="a", name="Alpha", model_id="one")
    left.save(a)
    env_bridge.set_global_default_profile_id("a")
    right = ModelProfileEdits(ModelProfileRegistry())
    right.save(ModelProfile(id="Alpha", name="Beta", model_id="two"))
    env_bridge.set_global_default_profile_id("Alpha")
    result = left.save_edit(a, "a") if operation == "save" else left.delete_edit(a.id, "a")
    assert result.default_id == env_bridge.get_global_default_profile_id() == "Alpha"


def test_failed_default_write_keeps_name_bound_to_original_profile_until_retry(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(MODEL_POINTER_ENV, "Claude")
    registry = ModelProfileRegistry()
    edits = ModelProfileEdits(registry)
    upper = ModelProfile(id="upper", name="Claude", model_id="one")
    path = edits.save(upper)
    edits.save(ModelProfile(id="lower", name="claude", model_id="two"))
    env_bridge.set_global_default_profile_id("Claude")
    before = path.read_bytes()
    renamed = ModelProfile(id="upper", name="Claude-v2", model_id="one")

    def locked(_profile_id: str, *, expected_models: frozenset[str]) -> None:
        raise TimeoutError("settings busy")

    with monkeypatch.context() as changes:
        changes.setattr(env_bridge, "set_global_default_profile_id", locked)
        with pytest.raises(TimeoutError, match="settings busy"):
            edits.save_edit(renamed, "Claude")
    assert path.read_bytes() == before
    assert registry.get("upper") == upper
    assert env_bridge.get_global_default_profile_id() == env_bridge.get_active_profile_id() == "Claude"

    result = edits.save_edit(renamed, "Claude")
    assert (
        result.default_id == env_bridge.get_global_default_profile_id() == env_bridge.get_active_profile_id() == "upper"
    )
    reopened = ModelProfileRegistry()
    reopened.load_all()
    assert reopened.get(result.default_id) == renamed


@pytest.mark.parametrize("new_default", ["b", "bEtA"])
def test_delete_repairs_a_default_selected_after_the_editor_opened(new_default: str) -> None:
    edits = ModelProfileEdits(ModelProfileRegistry())
    edits.save(ModelProfile(id="a", name="Alpha", model_id="one"))
    edits.save(ModelProfile(id="b", name="Beta", model_id="two"))
    edits.save(ModelProfile(id="c", name="Charlie", model_id="three"))
    env_bridge.set_global_default_profile_id("a")
    original = env_bridge.get_global_default_profile_id()

    peer = ModelProfileEdits(ModelProfileRegistry())
    env_bridge.set_global_default_profile_id(new_default)
    peer.delete("a")
    result = edits.delete_edit("b", original)
    assert result.default_id == env_bridge.get_global_default_profile_id() == "c"


@pytest.mark.parametrize("entry", ["create", "save_edit"])
@pytest.mark.parametrize("change", ["removed_key", "refreshed", "deleted"])
def test_clone_checks_the_captured_source_before_writing(entry: str, change: str) -> None:
    registry = ModelProfileRegistry()
    edits = ModelProfileEdits(registry)
    original = ModelProfile(id="a", name="Alpha", model_id="one", api_key="synthetic")
    path = edits.save(original)
    source = edits.clone_source(original.id)
    assert source is not None
    draft = ModelProfile(id="b", name="Copy", model_id="one", api_key=source.profile.api_key)
    peer = ModelProfileEdits(ModelProfileRegistry())
    if change == "deleted":
        peer.delete(original.id)
    else:
        peer.save(ModelProfile(id="a", name="Alpha", model_id="one"))
        if change == "refreshed":
            edits.read_for_edit(original.id)
    before = path.read_bytes() if path.exists() else None
    with pytest.raises(ValueError, match="changed on disk"):
        if entry == "create":
            edits.create(draft, clone_source=source)
        else:
            edits.save_edit(draft, "", clone_source=source)
    assert not path.with_name("b.yaml").exists()
    assert (path.read_bytes() if path.exists() else None) == before
    assert registry.get(draft.id) is None
    assert not env_bridge.get_global_default_profile_id()


def test_clone_distinguishes_a_prospective_path_from_a_deleted_file() -> None:
    registry = ModelProfileRegistry()
    edits = ModelProfileEdits(registry)
    original = ModelProfile(id="a", name="Alpha", model_id="one")
    registry.register(original)
    assert registry.source_paths(original.id)
    source = edits.clone_source(original.id)
    assert source is not None
    copy = ModelProfile(id="b", name="Copy", model_id="one")
    assert edits.create(copy, clone_source=source).is_file()
    assert registry.get("b") == copy


def test_clone_cannot_replace_a_target_after_refresh() -> None:
    registry = ModelProfileRegistry()
    edits = ModelProfileEdits(registry)
    edits.save(ModelProfile(id="a", name="Alpha", model_id="one"))
    source = edits.clone_source("a")
    assert source is not None
    peer = ModelProfile(id="b", name="Peer", model_id="two")
    target = edits.save(peer)
    before = target.read_bytes()
    with pytest.raises(ValueError, match="changed on disk"):
        edits.save_edit(ModelProfile(id="b", name="Copy", model_id="one"), "", clone_source=source)
    assert target.read_bytes() == before
    assert registry.get("b") == peer


def test_clone_cannot_substitute_an_identical_user_file_for_an_embedded_source(tmp_path: Path) -> None:
    user = ModelProfileEdits(ModelProfileRegistry())
    path = user.save(ModelProfile(id="a", name="Alpha", model_id="one"))
    embedded = tmp_path / "embedded"
    embedded.mkdir()
    other = embedded / path.name
    other.write_bytes(path.read_bytes())
    registry = ModelProfileRegistry()
    registry.load_all(embedded)
    edits = ModelProfileEdits(registry)
    source = edits.clone_source("a")
    assert source is not None
    copy = edits.create(ModelProfile(id="copied", name="First copy", model_id="one"), clone_source=source)
    assert copy.parent == path.parent
    assert copy.is_file()
    other.unlink()
    with pytest.raises(ValueError, match="changed on disk"):
        edits.create(ModelProfile(id="b", name="Copy", model_id="one"), clone_source=source)
    assert not path.with_name("b.yaml").exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("entry", ["create", "save_edit"])
async def test_clone_does_not_treat_a_reassigned_source_as_an_injected_profile(entry: str) -> None:
    registry = ModelProfileRegistry()
    injected = ModelProfile(id="i", name="Injected", model_id="injected")
    registry.register(injected)
    registry.load_all()
    edits = ModelProfileEdits(registry)
    path = edits.save(ModelProfile(id="a", name="Alpha", model_id="one"))
    path.write_text("id: b\nname: Beta\nmodel_id: two\n", encoding="utf-8")
    replacement = ModelProfile(id="b", name="Beta", model_id="two")
    assert edits.read_for_edit("b") == replacement
    source = edits.clone_source("a")
    assert source is not None
    draft = ModelProfile(id="c", name="Copy", model_id="one")

    def reject_stale_copy() -> None:
        with pytest.raises(ValueError, match="changed on disk"):
            if entry == "create":
                edits.create(draft, clone_source=source)
            else:
                edits.save_edit(draft, "", clone_source=source)
        assert not path.with_name("c.yaml").exists()
        assert registry.get("c") is None
        assert not env_bridge.get_global_default_profile_id()

    reject_stale_copy()
    await refresh_edited_models(registry)
    assert edits.clone_source("a") is None
    reject_stale_copy()
    current = edits.clone_source("b")
    assert current is not None and current.profile == replacement and current.files == frozenset({path})
    other = edits.clone_source("i")
    assert other is not None and other.profile == injected and other.files is None


@pytest.mark.parametrize("entry", ["read", "save_edit", "save_patch", "save"])
def test_model_edit_cannot_recreate_an_id_after_its_last_file_changes_owner(entry: str) -> None:
    original = ModelProfile(id="a", name="Alpha", model_id="one")
    path = ModelProfileEdits(ModelProfileRegistry()).save(original)
    legacy = path.rename(path.with_name("legacy.yaml"))
    registry = ModelProfileRegistry()
    edits = ModelProfileEdits(registry)
    assert edits.read_for_edit("a") == original
    legacy.write_text("id: b\nname: Beta\nmodel_id: two\n", encoding="utf-8")
    before = legacy.read_bytes()
    assert edits.read_for_edit("b") == ModelProfile(id="b", name="Beta", model_id="two")
    assert registry.is_file_backed("a") and not registry.source_paths("a")
    draft = ModelProfile(id="a", name="Updated", model_id="one")
    for _ in range(2):
        if entry == "read":
            assert edits.read_for_edit("a") is None
        else:
            with pytest.raises(ValueError, match="changed on disk"):
                if entry == "save_edit":
                    edits.save_edit(draft, "")
                elif entry == "save_patch":
                    edits.save_patch("a", {"name": draft.name})
                else:
                    edits.save(draft)
        assert not path.exists() and legacy.read_bytes() == before
        assert registry.source_paths("b") == [legacy]
        assert not env_bridge.get_global_default_profile_id()
    # A real replacement on disk can still be adopted by explicitly rereading it.
    path.write_text("id: a\nname: Replacement\nmodel_id: three\n", encoding="utf-8")
    assert edits.read_for_edit("a") == ModelProfile(id="a", name="Replacement", model_id="three")
    assert registry.source_paths("a") == [path]


@pytest.mark.parametrize("entry", ["save_edit", "save_patch"])
def test_fileless_model_can_still_be_edited(entry: str) -> None:
    registry = ModelProfileRegistry()
    original = ModelProfile(id="a", name="Alpha", model_id="one")
    registry.register(original)
    edits = ModelProfileEdits(registry)
    assert edits.read_for_edit("a") == original
    draft = ModelProfile(id="a", name="Updated", model_id="one")
    if entry == "save_edit":
        edits.save_edit(draft, "")
    else:
        edits.save_patch("a", {"name": draft.name})
    assert ModelProfileEdits(ModelProfileRegistry()).read_for_edit("a") == draft


def test_lost_embedded_source_does_not_adopt_a_same_id_user_file(tmp_path: Path) -> None:
    user = ModelProfileEdits(ModelProfileRegistry())
    path = user.save(ModelProfile(id="a", name="User", model_id="user"))
    before = path.read_bytes()
    embedded = tmp_path / "embedded"
    embedded.mkdir()
    legacy = embedded / "legacy.yaml"
    legacy.write_text("id: a\nname: Alpha\nmodel_id: one\n", encoding="utf-8")
    registry = ModelProfileRegistry()
    registry.load_all(embedded)
    legacy.write_text("id: b\nname: Beta\nmodel_id: two\n", encoding="utf-8")
    registry.load_all(embedded)
    assert registry.is_file_backed("a") and not registry.source_paths("a")
    edits = ModelProfileEdits(registry)
    assert edits.read_for_edit("a") is None
    with pytest.raises(ValueError, match="changed on disk"):
        edits.save_patch("a", {"name": "Edited"})
    assert path.read_bytes() == before


@pytest.mark.parametrize("reassigned", [True, False])
def test_editor_delete_rejects_a_new_source_even_with_identical_model_contents(reassigned: bool) -> None:
    original = ModelProfile(id="a", name="Alpha", model_id="one")
    path = ModelProfileEdits(ModelProfileRegistry()).save(original)
    legacy = path.rename(path.with_name("legacy.yaml"))
    replacement = path.with_name("replacement.yml")
    content = legacy.read_bytes()
    registry = ModelProfileRegistry()
    edits = ModelProfileEdits(registry)
    env_bridge.set_global_default_profile_id("a")
    if reassigned:
        legacy.write_text("id: b\nname: Beta\nmodel_id: two\n", encoding="utf-8")
        assert edits.read_for_edit("b") == ModelProfile(id="b", name="Beta", model_id="two")
    before = legacy.read_bytes()
    replacement.write_bytes(content)
    with pytest.raises(ValueError, match="changed on disk"):
        edits.delete_edit("a", "a")
    assert replacement.read_bytes() == content and legacy.read_bytes() == before
    assert env_bridge.get_global_default_profile_id() == "a"
    assert registry.source_paths("a") == ([] if reassigned else [legacy])
    # An explicit reread authorizes removal of the sources now visible to the editor.
    assert edits.read_for_edit("a") == original
    edits.delete_edit("a", "a")
    assert not replacement.exists()
    assert legacy.exists() is reassigned


def test_editor_delete_checks_sources_loaded_when_the_last_tracked_file_disappears() -> None:
    registry = ModelProfileRegistry()
    original = ModelProfile(id="a", name="Alpha", model_id="one")
    registry.register(original)
    edits = ModelProfileEdits(registry)
    path = edits.save(original)
    replacement = path.rename(path.with_name("replacement.yml"))
    assert registry.user_directory is None
    with pytest.raises(ValueError, match="changed on disk"):
        edits.delete_edit("a", "a")
    assert replacement.is_file() and registry.source_paths("a") == [path]


def test_editor_delete_never_falls_back_to_an_untracked_canonical_file() -> None:
    original = ModelProfile(id="a", name="Alpha", model_id="one")
    path = ModelProfileEdits(ModelProfileRegistry()).save(original)
    legacy = path.rename(path.with_name("legacy.yml"))
    registry = ModelProfileRegistry()
    registry.register(original, source=legacy)
    registry.register(ModelProfile(id="i", name="Injected", model_id="injected"))
    edits = ModelProfileEdits(registry)
    legacy.rename(path)
    before = path.read_bytes()
    with pytest.raises(ValueError, match="changed on disk"):
        edits.delete_edit("a", "a")
    assert path.read_bytes() == before and registry.source_paths("a") == [legacy]


@pytest.mark.asyncio
@pytest.mark.parametrize("entry", ["create", "save_edit"])
@pytest.mark.parametrize(
    "change",
    ["none", "user_only", "added", "removed", "changed", "reassigned", "invalid", "user_removed", "user_reassigned"],
)
async def test_clone_rechecks_embedded_and_tracked_user_sources(tmp_path: Path, entry: str, change: str) -> None:
    from dataclasses import replace

    directory = tmp_path / "embedded"
    directory.mkdir()
    registry = ModelProfileRegistry()
    registry.load_all(directory)
    edits = ModelProfileEdits(registry)
    user = edits.save(ModelProfile(id="a", name="User", model_id="one"))
    # A bound legacy file takes precedence even over a canonical user file.
    shadow = directory / "legacy.yml"
    embedded = "id: a\nname: Embedded\nmodel_id: two\n"
    if change not in ("added", "user_only"):
        shadow.write_text(embedded, encoding="utf-8")
    await refresh_edited_models(registry)
    source = edits.clone_source("a")
    assert source is not None
    assert source.profile.model_id == ("two" if shadow.exists() else "one")
    draft = replace(source.profile, id="copy", name="New copy")
    if change == "added":
        shadow.write_text(embedded, encoding="utf-8")
    elif change == "removed":
        shadow.unlink()
    elif change == "changed":
        shadow.write_text(embedded.replace("two", "three"), encoding="utf-8")
    elif change == "invalid":
        shadow.write_text("id: [", encoding="utf-8")
    elif change == "user_removed":
        user.unlink()
    elif change in ("reassigned", "user_reassigned"):
        path = user if change == "user_reassigned" else shadow
        path.write_text("id: b\nname: Other\nmodel_id: other\n", encoding="utf-8")

    def save_copy() -> None:
        if entry == "create":
            edits.create(draft, clone_source=source)
        else:
            edits.save_edit(draft, "", clone_source=source)

    target = user.with_name("copy.yaml")
    if change in ("none", "user_only"):
        save_copy()
        assert registry.get("copy") == draft and target.is_file()
    else:
        with pytest.raises(ValueError, match="changed on disk"):
            save_copy()
        assert registry.get("copy") is None and not target.exists()
        assert not env_bridge.get_global_default_profile_id()


@pytest.mark.parametrize("register_first", [True, False])
@pytest.mark.parametrize("new_file", ["user", "embedded", "none"])
def test_injected_clone_checks_only_its_bound_source_directory(
    tmp_path: Path, register_first: bool, new_file: str
) -> None:
    directory = tmp_path / "embedded"
    directory.mkdir()
    registry = ModelProfileRegistry()
    injected = ModelProfile(id="a", name="Injected", model_id="one")
    if register_first:
        registry.register(injected)
    registry.load_all(directory)
    if not register_first:
        registry.register(injected)
    edits = ModelProfileEdits(registry)
    source = edits.clone_source("a")
    assert source is not None and source.files is None
    draft = ModelProfile(id="copy", name="Copy", model_id="one")
    if new_file == "embedded":
        (directory / "a.yaml").write_text("id: a\nname: Embedded\nmodel_id: two\n", encoding="utf-8")
        with pytest.raises(ValueError, match="changed on disk"):
            edits.create(draft, clone_source=source)
        assert registry.get("copy") is None
    else:
        if new_file == "user":
            ModelProfileEdits(ModelProfileRegistry()).save(ModelProfile(id="a", name="User", model_id="two"))
        assert edits.create(draft, clone_source=source).is_file()
        assert registry.get("copy") == draft


@pytest.mark.asyncio
@pytest.mark.parametrize("entry", ["create", "save_edit"])
@pytest.mark.parametrize("mode", ["unbound", "default", "unbound_user", "separate_directories"])
async def test_clone_only_reads_bound_directory_and_tracked_files(tmp_path: Path, mode: str, entry: str) -> None:
    from dataclasses import replace

    from chrys.service.profiles.models.serializer import save_profile

    registry = ModelProfileRegistry()
    if mode == "default":
        registry.load_all()
    original = ModelProfile(id="a", name="Alpha", model_id="one")
    other = replace(original, model_id="other")
    expected = set()
    if mode == "unbound_user":
        path = save_profile(original)
        path = path.rename(path.with_name("legacy.yml"))
        save_profile(other)  # Same directory, but this registry never loaded it.
    else:
        if mode == "separate_directories":
            registry.load_all(tmp_path / "embedded")
            canonical = tmp_path / "a.yaml"
            canonical.write_text("id: a\nname: Alpha\nmodel_id: other\n", encoding="utf-8")
            registry.register(other, source=canonical)
            expected.add(canonical)
        path = tmp_path / "external" / "legacy.yml"
        path.parent.mkdir()
        path.write_text("id: a\nname: Alpha\nmodel_id: one\n", encoding="utf-8")
    registry.register(original, source=path)
    edits = ModelProfileEdits(registry)
    await refresh_edited_models(registry)
    source = edits.clone_source("a")
    assert source is not None and source.profile == original
    assert source.files == expected | {path}

    def clone(target: str) -> None:
        draft = replace(original, id=target, name=target)
        if entry == "create":
            edits.create(draft, clone_source=source)
        else:
            edits.save_edit(draft, "", clone_source=source)
        assert registry.get(target) == draft

    clone("copy")
    path.unlink()
    with pytest.raises(ValueError, match="changed on disk"):
        clone("stale")
    assert registry.get("stale") is None


@pytest.mark.asyncio
@pytest.mark.parametrize("entry", ["create", "save_edit"])
async def test_clone_after_save_prefers_canonical_file_alongside_external_legacy(
    tmp_path: Path, entry: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dataclasses import replace

    from chrys.service.profiles.models.serializer import save_profile

    monkeypatch.setenv(MODEL_POINTER_ENV, "")
    registry = ModelProfileRegistry()
    registry.load_all(tmp_path / "embedded")
    original = ModelProfile(id="a", name="Alpha", model_id="old")
    canonical = save_profile(original)
    legacy = canonical.rename(canonical.with_name("legacy.yml"))
    registry.register(original, source=legacy)
    edits = ModelProfileEdits(registry)
    updated = replace(original, model_id="new")
    edits.save_edit(updated, "")
    for target in ("immediate", "refreshed"):
        if target == "refreshed":
            await refresh_edited_models(registry)
        assert registry.sources[legacy] == original and registry.sources[canonical] == updated
        source = edits.clone_source("a")
        assert source is not None and source.profile == updated and source.files == {legacy, canonical}
        draft = replace(updated, id=target, name=target)
        if entry == "create":
            edits.create(draft, clone_source=source)
        else:
            edits.save_edit(draft, "", clone_source=source)
        assert registry.get(target) == draft


@pytest.mark.asyncio
@pytest.mark.parametrize("entry", ["create", "save_edit"])
@pytest.mark.parametrize("change", ["none", "user", "external", "reassigned"])
async def test_clone_after_full_reload_preserves_precedence_without_importing_new_files(
    tmp_path: Path, entry: str, change: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dataclasses import replace

    from chrys.service.profiles.models.serializer import save_profile
    from chrys.service.profiles.reload import ProfileReload

    monkeypatch.setenv(MODEL_POINTER_ENV, "")
    registry = ModelProfileRegistry()
    external = tmp_path / "legacy.yml"
    original = ModelProfile(id="a", name="Alpha", model_id="original")
    external.write_text("id: a\nname: Alpha\nmodel_id: original\n", encoding="utf-8")
    registry.register(original, source=external)
    # Equal initial values catch stale copies accepted by rechecking the wrong file.
    user = original if change == "user" else replace(original, model_id="user")
    path = save_profile(user)
    reload = ProfileReload(None, registry)
    reload.scan()
    reload.check_versions()
    reload.install()
    edits = ModelProfileEdits(registry)
    source = edits.clone_source("a")
    assert source is not None and source.profile == user and source.files == {path, external}
    path.with_name("extra.yml").write_bytes(path.read_bytes())
    save_profile(replace(user, id="new", name="Untracked"))
    expected = user
    if change == "user":
        expected = replace(user, model_id="updated")
        save_profile(expected)
    elif change == "external":
        external.write_text("id: a\nname: Alpha\nmodel_id: hidden\n", encoding="utf-8")
    elif change == "reassigned":
        path.write_text("id: reassigned\nname: Other\nmodel_id: other\n", encoding="utf-8")
        expected = original

    draft = replace(user, id="copy", name="Copy")

    def clone() -> None:
        if entry == "create":
            edits.create(draft, clone_source=source)
        else:
            edits.save_edit(draft, "", clone_source=source)

    if change in ("user", "reassigned"):
        with pytest.raises(ValueError, match="changed on disk"):
            clone()
        assert registry.get("copy") is None and not path.with_name("copy.yaml").exists()
    else:
        clone()
        assert registry.get("copy") == draft
    for _ in range(2):
        await refresh_edited_models(registry)
        assert registry.user_directory is None and registry.get("a") == expected
        assert registry.get("new") is None and registry.get("reassigned") is None
        assert set(registry.source_paths("a")) == ({external} if change == "reassigned" else {path, external})


def test_clone_reload_candidate_cannot_override_a_later_empty_binding(tmp_path: Path) -> None:
    from chrys.foundation.config.errors import ConfigError
    from chrys.service.profiles.models.serializer import save_profile
    from chrys.service.profiles.reload import ProfileReload

    registry = ModelProfileRegistry()
    profile = ModelProfile(id="a", name="Alpha", model_id="user")
    save_profile(profile)
    candidate = ProfileReload(None, registry)
    candidate.scan()
    assert registry.load_all(tmp_path / "empty") == 0
    with pytest.raises(ConfigError):
        candidate.check_versions()
    assert registry.get("a") is None and registry.user_directory == tmp_path / "empty"


@pytest.mark.asyncio
async def test_failed_full_reload_does_not_change_clone_precedence(tmp_path: Path) -> None:
    from dataclasses import replace

    from chrys.foundation.config.errors import ConfigError
    from chrys.service.profiles.models.serializer import save_profile
    from chrys.service.profiles.reload import ProfileReload

    registry = ModelProfileRegistry()
    user = ModelProfile(id="a", name="Alpha", model_id="user")
    external = replace(user, model_id="external")
    registry.register(user, source=save_profile(user))
    legacy = tmp_path / "legacy.yml"
    legacy.write_text("id: a\nname: Alpha\nmodel_id: external\n", encoding="utf-8")
    registry.register(external, source=legacy)
    candidate = ProfileReload(None, registry)
    candidate.scan()
    assert candidate.models is not None and candidate.models.get("a") == user
    save_profile(replace(user, id="another", name="Another"))
    with pytest.raises(ConfigError):
        candidate.normalize()
    await refresh_edited_models(registry)
    assert registry.get("a") == external and registry.get("another") is None
    edits = ModelProfileEdits(registry)
    source = edits.clone_source("a")
    assert source is not None
    assert edits.create(replace(external, id="copy", name="Copy"), clone_source=source).is_file()


@pytest.mark.parametrize("entry", ["create", "save_edit"])
@pytest.mark.parametrize("injected", [False, True])
def test_clone_rejects_target_added_to_bound_directory(tmp_path, entry, injected):
    from chrys.service.profiles.models.serializer import profile_path

    directory = tmp_path / "embedded"
    directory.mkdir()
    registry = ModelProfileRegistry()
    if not injected:
        (directory / "a.yaml").write_text("id: a\nname: Alpha\nmodel_id: one\n", encoding="utf-8")
    registry.load_all(directory)
    if injected:
        registry.register(ModelProfile(id="a", name="Alpha", model_id="one"))
    edits = ModelProfileEdits(registry)
    source = edits.clone_source("a")
    assert source is not None
    peer = directory / "peer.yaml"
    peer.write_text("id: copy\nname: Peer\nmodel_id: two\n", encoding="utf-8")
    before = peer.read_bytes()
    draft = ModelProfile(id="copy", name="Copy", model_id="one")
    with pytest.raises(ValueError, match="changed on disk"):
        if entry == "create":
            edits.create(draft, clone_source=source)
        else:
            edits.save_edit(draft, "", clone_source=source)
    assert peer.read_bytes() == before
    assert registry.get("copy") is None and not profile_path("copy").exists()
    assert not env_bridge.get_global_default_profile_id()

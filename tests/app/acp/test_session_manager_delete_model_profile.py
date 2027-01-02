# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for deleting model profiles through the ACP session manager."""

from __future__ import annotations

from pathlib import Path

import pytest

from chrys.app.acp.session_manager import AcpSessionError, AcpSessionManager
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import AgentProfile
from chrys.service.profiles.models import env_bridge, serializer
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import ModelProfile
from tests.app.acp._session_manager_fakes import _profile_manager
from tests.support.platform_fakes import platform_with_config_dir


def _manager_with_model() -> tuple[AcpSessionManager, ModelProfileRegistry]:
    """A manager whose model registry already holds one in-memory profile."""
    agent_registry = AgentProfileRegistry()
    agent_registry.register(AgentProfile(name="Code"))
    model_registry = ModelProfileRegistry()
    model_registry.register(ModelProfile(id="model", name="Mock"))
    return _profile_manager("Code", agent_registry, model_registry), model_registry


def test_delete_model_profile_drops_entry_even_when_file_already_gone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A missing file must still drop the stale in-memory entry."""
    manager, model_registry = _manager_with_model()
    assert model_registry.get("model") is not None
    monkeypatch.setattr(serializer, "delete_profile", lambda _profile_id, **_kwargs: False)

    result = manager.delete_model_profile("model")

    assert result == {"id": "model", "deleted": False}
    assert model_registry.get("model") is None


def test_delete_model_profile_drops_entry_and_reports_success(monkeypatch: pytest.MonkeyPatch) -> None:
    """A successful delete removes both the file (stubbed) and the in-memory entry."""
    manager, model_registry = _manager_with_model()
    monkeypatch.setattr(serializer, "delete_profile", lambda _profile_id, **_kwargs: True)

    result = manager.delete_model_profile("model")

    assert result == {"id": "model", "deleted": True}
    assert model_registry.get("model") is None


def test_delete_model_profile_removes_real_yml_file_with_mismatched_filename(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A profile loaded from a ``.yml`` file whose name differs from its id is
    deleted by its real source path, not a reconstructed ``<id>.yaml``."""
    monkeypatch.setattr(
        "chrys.foundation.platform.get_platform",
        lambda: platform_with_config_dir(tmp_path),
    )
    models_dir = tmp_path / "models"
    models_dir.mkdir(parents=True)
    yml_path = models_dir / "custom-name.yml"
    yml_path.write_text("id: model\nname: Mock\n", encoding="utf-8")

    model_registry = ModelProfileRegistry()
    model_registry.load_all()
    assert model_registry.get("model") is not None
    assert model_registry.source_path("model") == yml_path

    agent_registry = AgentProfileRegistry()
    agent_registry.register(AgentProfile(name="Code"))
    manager = _profile_manager("Code", agent_registry, model_registry)

    result = manager.delete_model_profile("model")

    assert result == {"id": "model", "deleted": True}
    assert not yml_path.exists()
    assert model_registry.get("model") is None

    # A fresh reload must not resurrect the deleted profile.
    reloaded = ModelProfileRegistry()
    reloaded.load_all()
    assert reloaded.get("model") is None


def test_delete_model_profile_after_edit_save_removes_all_sources(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Editing a ``.yml`` profile writes the canonical ``<id>.yaml`` beside it;
    deleting must remove both files so a reload cannot resurrect the profile."""
    monkeypatch.setattr(
        "chrys.foundation.platform.get_platform",
        lambda: platform_with_config_dir(tmp_path),
    )
    models_dir = tmp_path / "models"
    models_dir.mkdir(parents=True)
    yml_path = models_dir / "custom-name.yml"
    yml_path.write_text("id: model\nname: Mock\n", encoding="utf-8")

    model_registry = ModelProfileRegistry()
    model_registry.load_all()
    assert model_registry.get("model") is not None
    yaml_path = models_dir / "model.yaml"
    assert not yaml_path.exists()

    agent_registry = AgentProfileRegistry()
    agent_registry.register(AgentProfile(name="Code"))
    manager = _profile_manager("Code", agent_registry, model_registry)

    # Edit-save persists the canonical ``<id>.yaml`` and records a second source,
    # mirroring the "load .yml → edit save" flow that produced two files.
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "model")
    env_bridge.set_global_default_profile_id("other")
    manager.write_model_profile({"id": "model", "name": "Updated"})
    assert yml_path.exists()
    assert yaml_path.exists()
    assert set(model_registry.source_paths("model")) == {yml_path, yaml_path}
    model_registry.load_all()
    edited = model_registry.get("model")
    assert edited is not None and edited.name == "Updated"

    result = manager.delete_model_profile("model")

    assert result == {"id": "model", "deleted": True}
    assert not yml_path.exists()
    assert not yaml_path.exists()
    assert model_registry.get("model") is None

    # Plain file edits through ACP do not adopt a default or switch a running process.
    assert env_bridge.get_active_profile_id() == "model"
    assert env_bridge.get_global_default_profile_id() == "other"

    # A fresh reload must not resurrect the profile from either file.
    reloaded = ModelProfileRegistry()
    reloaded.load_all()
    assert reloaded.get("model") is None


@pytest.mark.parametrize("action", ["write", "delete"])
async def test_changed_file_owner_refuses_an_edit_before_touching_any_source(
    action: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from acp import RequestError

    from chrys.app.acp.server import ChrysAcpServer

    platform = platform_with_config_dir(tmp_path)
    monkeypatch.setattr("chrys.foundation.platform.get_platform", lambda: platform)
    manager, registry = _manager_with_model()
    registry.load_all()
    original = Path(manager.write_model_profile({"id": "model", "name": "Original"})["path"])
    legacy = original.with_suffix(".yml")
    legacy.write_bytes(original.read_bytes())
    registry.load_all()
    original.write_text("id: other\nname: Other\n", encoding="utf-8")
    before = original.read_bytes(), legacy.read_bytes()

    server = ChrysAcpServer(manager, initial_vision=False)
    params = {"id": "model"} if action == "delete" else {"profile": {"id": "model", "name": "Updated"}}
    with pytest.raises(RequestError) as failure:
        await server.ext_method(f"profiles/models/{action}", params)
    assert failure.value.code == -32602
    assert (original.read_bytes(), legacy.read_bytes()) == before


def test_model_receipt_matches_reload_after_yaml_whitespace_cleanup() -> None:
    manager, _ = _manager_with_model()
    reply = manager.write_model_profile({"id": "model", "name": "Foo  \nBar", "model_id": "one"})
    fresh, registry = _manager_with_model()
    registry.load_all()
    assert reply["profile"] == fresh.list_model_profiles()[0]


def test_stale_rename_merges_latest_model_and_cannot_recreate_deleted_profile() -> None:
    manager, registry = _manager_with_model()
    path = Path(manager.write_model_profile({"id": "model", "name": "Before", "model_id": "one"})["path"])
    peer, other = _manager_with_model()
    other.load_all()
    peer.write_model_profile({"id": "model", "name": "Before", "model_id": "two", "base_url": "https://second.invalid"})
    manager.write_model_profile({"id": "model", "name": "After"})
    registry.load_all()
    current = registry.get("model")
    assert current is not None and current.name == "After"
    assert current.model_id == "two" and current.base_url == "https://second.invalid"
    with pytest.raises(AcpSessionError, match="changed on disk"):
        peer.delete_model_profile("model")
    assert peer.read_model_profile("model")["name"] == "After"
    peer.delete_model_profile("model")
    for _ in range(2):
        with pytest.raises(AcpSessionError, match="changed on disk"):
            manager.write_model_profile({"id": "model", "name": "Orphan"})
        assert not path.exists()
    with pytest.raises(AcpSessionError, match="not found"):
        manager.read_model_profile("model")
    with pytest.raises(AcpSessionError, match="changed on disk"):
        manager.write_model_profile({"id": "model", "name": "Orphan"})
    assert not path.exists()


@pytest.mark.parametrize("added", [False, True])
def test_delete_checks_for_new_sources_but_allows_a_missing_duplicate(added: bool) -> None:
    manager, registry = _manager_with_model()
    path = Path(manager.write_model_profile({"id": "model", "name": "Current"})["path"])
    duplicate = path.with_name("imported.yml")
    duplicate.write_bytes(path.read_bytes())
    if added:
        with pytest.raises(AcpSessionError, match="changed on disk"):
            manager.delete_model_profile("model")
        assert duplicate.exists() and path.exists()
        manager.read_model_profile("model")
    else:
        registry.load_all()
        duplicate.unlink()
    assert manager.delete_model_profile("model")["deleted"]
    assert not path.exists() and not duplicate.exists()


@pytest.mark.parametrize("imported", [False, True])
@pytest.mark.parametrize("source", ["editor", "session", "reloaded_session"])
async def test_delete_checks_the_model_seen_by_the_client(source: str, imported: bool) -> None:
    from chrys.service.profiles.reload import ProfileReload

    peer, _ = _manager_with_model()
    path = Path(
        peer.write_model_profile({"id": "model", "name": "Original", "model_id": "one", "provider": "mock"})["path"]
    )
    original = path.rename(path.with_name("imported.yml")) if imported else path
    manager, registry = _manager_with_model()
    registry.load_all()
    assert manager.list_model_profiles(selectable_only=source != "editor")[0]["modelId"] == "one"
    peer.write_model_profile({"id": "model", "name": "Original", "model_id": "two"})
    if source != "session":
        await ProfileReload.refresh_bound(None, registry)

    # A reload advances the live session list, but not an open editor.
    if source != "reloaded_session":
        with pytest.raises(AcpSessionError, match="changed on disk"):
            manager.delete_model_profile("model")
        assert original.exists() and path.exists()
        assert manager.read_model_profile("model")["model_id"] == "two"
    assert manager.delete_model_profile("model")["deleted"]
    assert not original.exists() and not path.exists()


def test_stale_full_draft_is_rejected_and_duplicate_names_are_checked_on_disk() -> None:
    manager, registry = _manager_with_model()
    path = Path(manager.write_model_profile({"id": "model", "name": "Before", "model_id": "one"})["path"])
    peer, other = _manager_with_model()
    other.load_all()
    peer.write_model_profile({"id": "model", "name": "Before", "model_id": "two"})
    peer.write_model_profile({"id": "other", "name": "Reserved", "model_id": "three"})
    before = path.read_bytes()
    for _ in range(2):
        with pytest.raises(AcpSessionError, match="changed on disk"):
            manager.write_model_profile({"id": "model", "name": "Changed", "model_id": "one"})
        assert path.read_bytes() == before
        manager.list_model_profiles()
        assert registry.get("model").model_id == "one"
    assert manager.read_model_profile("model")["model_id"] == "two"
    assert registry.get("model").model_id == "two"
    with pytest.raises(AcpSessionError, match="already exists"):
        manager.write_model_profile({"id": "model", "name": "reserved"})
    assert path.read_bytes() == before


def test_concurrent_renames_require_an_explicit_read_before_overwriting_the_other_name() -> None:
    manager, _ = _manager_with_model()
    manager.write_model_profile({"id": "model", "name": "Original", "model_id": "one"})
    peer, registry = _manager_with_model()
    registry.load_all()
    peer.write_model_profile({"id": "model", "name": "Independent"})
    with pytest.raises(AcpSessionError, match="changed on disk"):
        manager.write_model_profile({"id": "model", "name": "Stale"})
    assert manager.read_model_profile("model")["name"] == "Independent"
    manager.write_model_profile({"id": "model", "name": "Intentional"})
    assert peer.read_model_profile("model")["name"] == "Intentional"


def test_explicit_model_read_loads_an_empty_embedded_registry_from_its_own_directory(tmp_path: Path) -> None:
    registry = ModelProfileRegistry()
    registry.load_all(tmp_path)
    manager = _profile_manager("Code", AgentProfileRegistry(), registry)
    (tmp_path / "custom.yaml").write_text("name: Local\nmodel_id: inside\n", encoding="utf-8")
    assert manager.read_model_profile("custom")["model_id"] == "inside"
    assert registry.user_directory == tmp_path


@pytest.mark.parametrize("deleted", [False, True])
async def test_session_reload_does_not_refresh_an_open_model_form(deleted: bool) -> None:
    from chrys.service.profiles.reload import ProfileReload

    peer, _ = _manager_with_model()
    path = Path(peer.write_model_profile({"id": "model", "name": "Original", "model_id": "one"})["path"])
    manager, registry = _manager_with_model()
    registry.load_all()
    draft = manager.read_model_profile("model")
    if deleted:
        peer.delete_model_profile("model")
        draft = {"id": "model"}
    else:
        peer.write_model_profile({"id": "model", "name": "Original", "model_id": "two"})

    # Changing a setting in another session refreshes the shared registry.
    await ProfileReload.refresh_bound(None, registry)
    draft["name"] = "Renamed"
    with pytest.raises(AcpSessionError, match="changed on disk"):
        manager.write_model_profile(draft)
    if deleted:
        assert not path.exists()
    else:
        manager.write_model_profile({"id": "model", "name": "Renamed"})
        assert manager.read_model_profile("model")["model_id"] == "two"


@pytest.mark.parametrize("deleted", [False, True])
async def test_rename_from_model_list_preserves_the_original_target_across_reload(deleted: bool) -> None:
    from chrys.service.profiles.reload import ProfileReload

    peer, _ = _manager_with_model()
    path = Path(peer.write_model_profile({"name": "Original", "model_id": "one"})["path"])
    manager, registry = _manager_with_model()
    registry.load_all()
    profile_id = next(p["id"] for p in manager.list_model_profiles() if p["name"] == "Original")
    if deleted:
        peer.delete_model_profile(profile_id)
    else:
        peer.write_model_profile({"id": profile_id, "name": "Independent"})

    await ProfileReload.refresh_bound(None, registry)
    manager.list_model_profiles()  # A list refresh must not rebase an open rename.
    with pytest.raises(AcpSessionError, match="changed on disk"):
        manager.write_model_profile({"id": profile_id, "name": "Renamed"})
    if deleted:
        assert not path.exists()
    else:
        assert manager.read_model_profile(profile_id)["name"] == "Independent"
        manager.write_model_profile({"id": profile_id, "name": "Renamed"})
        assert peer.read_model_profile(profile_id)["name"] == "Renamed"


def test_model_edit_after_legacy_file_changes_owner_cannot_revive_the_old_id() -> None:
    path = serializer.save_profile(ModelProfile(id="a", name="Alpha", model_id="one"))
    legacy = path.rename(path.with_name("legacy.yaml"))
    manager, registry = _manager_with_model()
    registry.load_all()
    assert manager.read_model_profile("a")["model_id"] == "one"
    legacy.write_text("id: b\nname: Beta\nmodel_id: two\n", encoding="utf-8")
    before = legacy.read_bytes()
    assert manager.read_model_profile("b")["model_id"] == "two"
    for _ in range(2):
        with pytest.raises(AcpSessionError, match="not found"):
            manager.read_model_profile("a")
        with pytest.raises(AcpSessionError, match="changed on disk"):
            manager.write_model_profile({"id": "a", "name": "Updated"})
        assert not path.exists() and legacy.read_bytes() == before

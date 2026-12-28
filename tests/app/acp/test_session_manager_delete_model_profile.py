# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for deleting model profiles through the ACP session manager."""

from __future__ import annotations

from pathlib import Path

import pytest

from chrys.app.acp.session_manager import AcpSessionManager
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

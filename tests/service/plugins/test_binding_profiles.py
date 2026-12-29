# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Native attachment checks must observe edits even during one prompt."""

from __future__ import annotations

import asyncio
import os
from typing import TYPE_CHECKING
from unittest.mock import patch

import pytest

from chrys.foundation.config.settings import Settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import Error, UserMessage
from chrys.foundation.models.session_surface import SessionSurface
from chrys.foundation.models.workspace import Workspace
from chrys.foundation.platform import get_platform
from chrys.orchestration.engine.run.runtime_skills import RuntimeSkillRefresher
from chrys.service.mutations.restore_view import RollbackFiles
from chrys.service.mutations.types import FileSnapshot
from chrys.service.plugins import bindings
from chrys.service.plugins.errors import ManifestError, PlanError
from chrys.service.plugins.manifest import InputSpec, PluginManifest
from chrys.service.plugins.plan import apply_plan, plan_disable
from chrys.service.profiles.agents import identities, loader
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.file_scan import profile_file_view
from chrys.service.profiles.models import loader as model_loader
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import ModelProfile
from chrys.service.state.store import JsonFileStateStore
from tests.service.plugins._extensions import attach_conflicting_tools

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.foundation.models.plugins import ManagedComponentPin


def _rewrite(path: Path, text: str) -> None:
    before = path.stat()
    path.write_text(text, encoding="utf-8")
    assert path.stat().st_size == before.st_size
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))


def test_identity_reuse_checks_contents_and_directory_membership() -> None:
    directory = get_platform().config_dir / "agents"
    directory.mkdir(parents=True, exist_ok=True)
    child = directory / "child.yml"
    external = "name: Child\nid: child\nsub_agent_only: true\nacp: {command: example}\n"
    child.write_text(external, encoding="utf-8")
    # A legacy override inherits the builtin ID. A custom agent without one cannot receive a mount.
    code = directory / "Code.yaml"
    builtin = bindings.native_consumers()["chat:Code"]["profile"]
    code.write_text("name: Code\nsub_agents: {agents: [{profile: Child}]}\n", encoding="utf-8")
    name = "chat:Code/sub_agents:Child"
    with patch.object(loader, "_parse_profile", wraps=loader._parse_profile) as parse:
        assert name not in bindings.native_consumers()
        assert bindings.native_consumers()["chat:Code"]["profile"] == builtin
        assert [call.args[0] for call in parse.call_args_list] == [code]
        _rewrite(child, external.replace("acp:", "#   "))
        assert bindings.native_consumers()[name]["parent"] == builtin
        assert [call.args[0] for call in parse.call_args_list] == [code, child]
    child.unlink()
    assert name not in bindings.native_consumers()
    child.write_text("name: Child\n", encoding="utf-8")
    with pytest.raises(ManifestError, match="stable ID"):
        bindings.native_consumers(attaching=name)
    code.write_text("name: Code\nid: custom\nsub_agent_only: true\nacp: {}\n", encoding="utf-8")
    assert "chat:Code" not in bindings.native_consumers()
    code.write_text("name: Code\nid: custom\nacp: [broken]\n", encoding="utf-8")
    assert bindings.native_consumers()["chat:Code"]["profile"] == builtin


def test_rollback_preview_does_not_displace_live_identities() -> None:
    directory = get_platform().config_dir / "agents"
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / "Reviewer.yaml"
    path.write_text("name: Reviewer\nid: current\n", encoding="utf-8")
    snap = FileSnapshot(str(path), 2, existed=True, content_hash="backup")
    files = RollbackFiles([(snap.path, snap)], {"backup": b"name: Reviewer\nid: old\n"}, lambda _: None)
    assert bindings.native_consumers()["chat:Reviewer"]["profile"] == "current"
    with patch.object(loader, "_parse_profile", wraps=loader._parse_profile) as parse:
        with profile_file_view(files):
            assert bindings.native_consumers()["chat:Reviewer"]["profile"] == "old"
        assert bindings.native_consumers()["chat:Reviewer"]["profile"] == "current"
        assert [call.args[0] for call in parse.call_args_list] == [path]


def test_scan_over_capacity_reuses_the_retained_entries(monkeypatch: pytest.MonkeyPatch) -> None:
    capacity = len(identities.builtin_profile_paths()) + 1
    monkeypatch.setattr(identities, "_MAX_IDENTITIES", capacity)
    monkeypatch.setattr(identities, "_identities", {})
    directory = get_platform().config_dir / "agents"
    directory.mkdir(parents=True, exist_ok=True)
    for name in ("A", "B"):
        (directory / f"{name}.yaml").write_text(f"name: {name}\nid: {name}\n", encoding="utf-8")
    before = bindings.native_consumers()
    assert len(identities._identities) == capacity
    with patch.object(loader, "_parse_profile", wraps=loader._parse_profile) as parse:
        assert bindings.native_consumers() == before
        assert [call.args[0] for call in parse.call_args_list] == [directory / "B.yaml"]


def test_host_refs_reuse_parsing_but_recheck_the_model_target() -> None:
    directory = get_platform().config_dir / "models"
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / "review.yaml"
    original = "name: Review\nprovider: mock\nmodel_id: v1\n"
    path.write_text(original, encoding="utf-8")
    manifest = PluginManifest(plugin_api=1, plugin_id="acme/tools", version="1.0.0", components={})
    for name in ("main", "child"):
        manifest.inputs[name] = InputSpec(name, "host_ref", kind="model")
    ref = bindings.model_reference(bindings.native_models()["review"])
    graph = {
        "inputs": dict.fromkeys(manifest.inputs, ref),
        "pins": {key: bindings._pin_input(spec, ref) for key, spec in manifest.inputs.items()},
    }
    with patch.object(model_loader, "_parse_profile", wraps=model_loader._parse_profile) as parse:
        bindings.recheck_bindings(manifest, graph)
        assert parse.call_count == 1

    target = bindings.model_target

    def change_after_first_pin(profile: ModelProfile):
        result = target(profile)
        _rewrite(path, original.replace("v1", "v2"))
        return result

    with (
        patch.object(bindings, "model_target", change_after_first_pin),
        pytest.raises(PlanError, match=r"child.*changed"),
    ):
        bindings.recheck_bindings(manifest, graph)


@pytest.mark.parametrize("change", ["identity", "revoke"])
async def test_second_prompt_check_detects_change_after_first(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine, change: str
) -> None:
    directory = get_platform().config_dir
    await asyncio.to_thread(attach_conflicting_tools, tmp_path, "lint_check")
    agents = AgentProfileRegistry()
    agents.load_builtins()
    code = agents.get("Code")
    assert code
    path = directory / "agents" / "Code.yaml"
    original = f"name: Code\nid: {code.id}\n"

    def write_override() -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(original, encoding="utf-8")

    await asyncio.to_thread(write_override)
    models = ModelProfileRegistry()
    models.register(ModelProfile(id="test", name="Test", provider="mock"))
    bus = EventBus()
    engine = agent_engine(
        bus,
        settings=Settings(model_profile="test"),
        agent_registry=agents,
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
        surface=SessionSurface.TUI,
    )
    await engine.start(code, workspace=Workspace.from_cwd(str(tmp_path)))
    assert "lint_check" in engine.current.manifest.tool_names
    verify = RuntimeSkillRefresher.verify_managed_pins
    checks = []
    errors = []

    def edit() -> None:
        if change == "identity":
            _rewrite(path, original.replace(code.id, "aabbccdd1122"))
        else:
            plan = plan_disable(directory, "acme/tools", scope="user")
            apply_plan(directory, plan, confirm_digest=plan.plan_digest)

    async def after_check(self: RuntimeSkillRefresher, shortcut_pin: ManagedComponentPin | None = None) -> bool:
        result = await verify(self, shortcut_pin)
        checks.append(result)
        if len(checks) == 1:
            await asyncio.to_thread(edit)
        return result

    async def record(error: Error) -> None:
        errors.append(error.code)

    monkeypatch.setattr(RuntimeSkillRefresher, "verify_managed_pins", after_check)
    message = UserMessage(text="test")
    await bus.subscribe(Error, record)
    try:
        await bus.publish(message, raise_handler_errors=True)
    finally:
        await bus.unsubscribe(Error, record)
    assert checks == [True, False]
    assert errors == ["plugin_build_stale"]
    assert not message.started_turn

# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Main-agent build wiring for Auto Memory: guidance, snapshot, fingerprint and host gates."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import create_autospec

import pytest

from chrys.foundation.auto_memory_paths import auto_memory_global_dir, auto_memory_index_path, auto_memory_project_dir
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.settings import Settings
from chrys.foundation.models.workspace import WorkingDir, Workspace
from chrys.kernel import Content, Message
from chrys.kernel.middleware import ChatContext
from chrys.orchestration.engine.build import builder
from chrys.service.agent_middleware import ResponseBatchCounter
from chrys.service.agent_middleware.injection import InjectionMiddleware
from chrys.service.agent_middleware.system_reminder import SystemReminderMiddleware
from chrys.service.context.auto_memory import (
    _READ_ONLY_GUIDANCE,
    _READ_WRITE_GUIDANCE,
    AutoMemorySnapshot,
    workspace_scope_id,
)
from chrys.service.profiles.agents.schema import ToolsConfig
from tests.support.components import plan_workspace
from tests.support.initialization_build import InitializationBuild
from tests.support.reminder_calls import establish_request
from tests.support.secure_files import plant_owner_only_bytes


async def _build(
    probe: InitializationBuild,
    *,
    memory_enabled: bool,
    builtins: list[str],
    auto_memory_host: bool = True,
    auto_memory_read_only: bool = False,
    workspace: Path | None = None,
    workspace_model: Workspace | None = None,
) -> builder.AgentBuildResult:
    probe.profile.tools = ToolsConfig(builtins=builtins)
    target = (
        workspace_model if workspace_model is not None else (Workspace.from_cwd(str(workspace)) if workspace else None)
    )
    plan = plan_workspace(target) if target is not None else None
    return await builder.build_agent(
        profile=probe.profile,
        settings=Settings(
            model_profile="mock-model",
            workspace_change_notice=False,
            memory_enabled=memory_enabled,
        ),
        workspace=plan.workspace if plan is not None else None,
        missing_working_dirs=plan.missing_working_dirs if plan is not None else (),
        workspace_folders=plan.workspace_folders if plan is not None else (),
        session_id="auto-memory-build",
        bus=probe.bus,
        agent_registry=probe.registry,
        model_registry=probe.models,
        injection=InjectionMiddleware(),
        batch_counter=ResponseBatchCounter(),
        on_intermediate=_noop_intermediate,
        on_usage=_noop_usage,
        session_dir=probe.root / "session",
        auto_memory_host=auto_memory_host,
        auto_memory_read_only=auto_memory_read_only,
    )


def _noop_intermediate(text: str) -> None:
    return None


def _noop_usage(
    total: int,
    input_tokens: int,
    output_tokens: int,
    local_tokens: int,
    calibration_ratio: float,
    system_overhead: int,
    cache_hit_tokens: int,
    calibration_initialized: bool,
    use_local_context_estimate: bool,
) -> None:
    return None


def _write_memory(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    plant_owner_only_bytes(path, text.encode("utf-8"))


async def _request_text(middleware: SystemReminderMiddleware) -> str:
    middleware.prepare_turn()
    context = ChatContext(
        client=None, messages=[Message(role="user", contents=[Content.from_text("hello")])], options=None
    )

    async def call_next() -> None:
        await establish_request(context)

    await middleware.process(context, call_next)
    model_message = next(message for message in reversed(context.messages) if message.role == "user")
    return "\n".join(content.text for content in model_message.contents if content.type == "text" and content.text)


@pytest.mark.asyncio
async def test_enabled_build_injects_guidance_snapshot_and_fingerprint(
    git_repo_factory, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    probe = InitializationBuild(tmp_path, 0, [])
    probe.install(monkeypatch)
    freeze_process_env()
    _write_memory(auto_memory_index_path(auto_memory_global_dir()), "Global preference\n")

    disabled = await _build(
        probe, memory_enabled=False, builtins=["filesystem.read", "filesystem.write"], workspace=repo
    )
    try:
        assert _READ_WRITE_GUIDANCE not in disabled.instructions
        assert disabled.reminder_middleware.memory_for_review is None
        disabled_fingerprint = disabled.agent_profile_fingerprint
    finally:
        await disabled.prepared.aclose()

    enabled = await _build(probe, memory_enabled=True, builtins=["filesystem.read", "filesystem.write"], workspace=repo)
    try:
        assert _READ_WRITE_GUIDANCE in enabled.instructions
        assert enabled.reminder_middleware.memory_for_review is None
        assert enabled.agent_profile_fingerprint != disabled_fingerprint
        request_text = await _request_text(enabled.reminder_middleware)
        assert "# Auto memory" in request_text
        assert "Global preference" in request_text
    finally:
        await enabled.prepared.aclose()


@pytest.mark.asyncio
async def test_cli_read_only_build_uses_read_only_guidance(
    git_repo_factory, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    probe = InitializationBuild(tmp_path, 0, [])
    probe.install(monkeypatch)
    freeze_process_env()
    result = await _build(
        probe,
        memory_enabled=True,
        builtins=["filesystem.read", "filesystem.write"],
        auto_memory_read_only=True,
        workspace=repo,
    )
    try:
        assert _READ_ONLY_GUIDANCE in result.instructions
        assert _READ_WRITE_GUIDANCE not in result.instructions
        request_text = await _request_text(result.reminder_middleware)
        assert "# Auto memory" in request_text
    finally:
        await result.prepared.aclose()


@pytest.mark.asyncio
async def test_build_loads_primary_and_reference_memory_with_real_workspace_dedupe(
    git_repo_factory, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    primary = git_repo_factory(tmp_path / "primary")
    nested = primary / "nested"
    nested.mkdir()
    reference = git_repo_factory(tmp_path / "reference")
    reference_file = tmp_path / "reference-notes.md"
    reference_file.write_text("reference file note\n", encoding="utf-8")
    _write_memory(auto_memory_index_path(auto_memory_global_dir()), "global note\n")
    _write_memory(
        auto_memory_index_path(auto_memory_project_dir(workspace_scope_id((primary / ".git").resolve()))),
        "primary project note\n",
    )
    _write_memory(
        auto_memory_index_path(auto_memory_project_dir(workspace_scope_id((reference / ".git").resolve()))),
        "reference project note\n",
    )
    workspace = Workspace(
        str(primary),
        [WorkingDir(str(reference)), WorkingDir(str(nested))],
        reference_files=[str(reference_file)],
        id="memory-workspace",
        name="Memory Workspace",
    )
    probe = InitializationBuild(tmp_path, 0, [])
    probe.install(monkeypatch)
    freeze_process_env()
    result = await _build(
        probe,
        memory_enabled=True,
        builtins=["filesystem.read", "filesystem.write"],
        workspace_model=workspace,
    )
    try:
        request_text = await _request_text(result.reminder_middleware)
        assert f"## Project (primary: {primary})" in request_text
        assert f"## Project (reference: {reference})" in request_text
        assert request_text.index("primary project note") < request_text.index("reference project note")
        assert request_text.count("primary project note") == 1
        assert request_text.count("reference project note") == 1
        assert "reference file note" not in request_text
    finally:
        await result.prepared.aclose()


@pytest.mark.asyncio
async def test_build_requires_read_tool_and_host_eligibility(
    git_repo_factory, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    probe = InitializationBuild(tmp_path, 0, [])
    probe.install(monkeypatch)
    freeze_process_env()
    no_read = await _build(probe, memory_enabled=True, builtins=["filesystem.write"], workspace=repo)
    try:
        assert _READ_WRITE_GUIDANCE not in no_read.instructions
        assert _READ_ONLY_GUIDANCE not in no_read.instructions
    finally:
        await no_read.prepared.aclose()

    ineligible_host = await _build(
        probe,
        memory_enabled=True,
        builtins=["filesystem.read", "filesystem.write"],
        auto_memory_host=False,
        workspace=repo,
    )
    try:
        assert _READ_WRITE_GUIDANCE not in ineligible_host.instructions
        assert "Auto memory" not in ineligible_host.instructions
    finally:
        await ineligible_host.prepared.aclose()


@pytest.mark.asyncio
async def test_inactive_snapshot_build_skips_guidance_reminder_and_fingerprint(
    git_repo_factory, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    probe = InitializationBuild(tmp_path, 0, [])
    probe.install(monkeypatch)
    freeze_process_env()
    _write_memory(auto_memory_index_path(auto_memory_global_dir()), "Global preference\n")

    inactive = create_autospec(
        builder.prepare_auto_memory,
        return_value=AutoMemorySnapshot(active=False, read_only=False),
    )
    monkeypatch.setattr(builder, "prepare_auto_memory", inactive)
    result = await _build(probe, memory_enabled=True, builtins=["filesystem.read", "filesystem.write"], workspace=repo)
    try:
        assert _READ_WRITE_GUIDANCE not in result.instructions
        assert _READ_ONLY_GUIDANCE not in result.instructions
        assert "Auto memory" not in result.instructions
        request_text = await _request_text(result.reminder_middleware)
        assert "# Auto memory" not in request_text
        assert "Global preference" not in request_text
        disabled = await _build(
            probe, memory_enabled=False, builtins=["filesystem.read", "filesystem.write"], workspace=repo
        )
        try:
            assert result.agent_profile_fingerprint == disabled.agent_profile_fingerprint
        finally:
            await disabled.prepared.aclose()
    finally:
        await result.prepared.aclose()

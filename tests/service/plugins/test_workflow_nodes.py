# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Workflow nodes resolve one scoped catalog, with private dependencies and explicit role grants."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from chrys.foundation.config.settings import Settings
from chrys.foundation.platform import get_platform
from chrys.service.llm.clients import verify_bound_model_admission
from chrys.service.plugins.bindings import BindingEdit
from chrys.service.plugins.errors import ManifestError
from chrys.service.plugins.manifest import parse_package_manifest
from chrys.service.plugins.plan import apply_plan, plan_configure, plan_disable, plan_install
from chrys.service.plugins.runtime import prepare_profiles
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import (
    AgentProfile,
    BoundAgentProfile,
    BoundMCPServer,
    MCPServerConfig,
    ModelConfig,
)
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import BoundModelProfile, ModelProfile
from chrys.service.workflows.admission import (
    REJECT_AGENT_PROFILE_MISSING,
    AdmissionError,
    AdmittedManifest,
    admit_manifest,
)
from chrys.service.workflows.sdk import WorkflowBuilder
from tests.service.plugins._extensions import attach_conflicting_tools


def _install(tmp_path: Path, manifest: str, **files: str) -> Path:
    directory = get_platform().config_dir
    package = tmp_path / "package"
    package.mkdir()
    for file, content in {
        "icode.plugin.yaml": "plugin_api: 1\nid: acme/flow\nversion: 1.0.0\n" + manifest,
        **files,
    }.items():
        (package / file).parent.mkdir(parents=True, exist_ok=True)
        (package / file).write_text(content, encoding="utf-8", newline="\n")
    plan, source = plan_install(directory, str(package), scope="user")
    apply_plan(directory, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    return directory


@pytest.mark.parametrize(
    "binding",
    [
        "agents: {Reviewer: {ref: model/local}}",
        "models: [{ref: model/local}]",
        "interpreter: {input: data}",
    ],
)
def test_validate_rejects_invalid_workflow_bindings_before_activation(binding: str) -> None:
    manifest = f"""plugin_api: 1
id: acme/flow
version: 1.0.0
inputs:
  data: {{type: path, kind: dir}}
components:
  workflow/main: {{path: main.py, default_enabled: false}}
  model/local: {{path: local.yaml}}
bindings:
  workflow/main:
    {binding}
"""
    with pytest.raises(ManifestError) as error:
        parse_package_manifest(
            {"icode.plugin.yaml": manifest.encode(), "main.py": b"pass", "local.yaml": b"name: Local\nprovider: mock\n"}
        )
    assert error.value.code == "invalid_binding"


def test_unsupported_model_skips_only_dependent_workflows(tmp_path: Path) -> None:
    from chrys.foundation.models.plugins import USER_SCOPE_KEY
    from chrys.service.plugins.errors import UnsupportedFeatureError
    from chrys.service.plugins.plan import plan_enable
    from chrys.service.plugins.state import load_state

    directory = _install(
        tmp_path,
        """components:
  shortcut/help: {path: help.md}
  workflow/direct: {path: main.py}
  workflow/indirect: {path: main.py}
  agent/reviewer: {path: reviewer.yaml, default_enabled: false}
  model/future: {path: future.yaml, default_enabled: false, requires_features: [future-model]}
bindings:
  workflow/direct:
    models: {Local: {ref: model/future}}
  workflow/indirect:
    agents: {Reviewer: {ref: agent/reviewer}}
  agent/reviewer:
    model: {ref: model/future}
""",
        **{
            "help.md": "Explain the review.\n",
            "main.py": "pass\n",
            "reviewer.yaml": "name: Reviewer\ninstructions: Review.\n",
            "future.yaml": "name: Local\nprovider: mock\n",
        },
    )
    assert load_state(directory).activations[USER_SCOPE_KEY]["acme/flow"].selected_roots == ("shortcut/help",)
    with pytest.raises(UnsupportedFeatureError, match="model/future"):
        plan_enable(directory, "acme/flow", scope="user", selected_roots=("shortcut/help", "workflow/direct"))


async def test_private_workflow_agent_model_and_child(tmp_path: Path) -> None:
    directory = _install(
        tmp_path,
        """components:
  workflow/main: {path: main.py}
  agent/reviewer: {path: reviewer.yaml, default_enabled: false}
  agent/helper: {path: helper.yaml, default_enabled: false}
  model/local: {path: local.yaml, default_enabled: false}
  mcp/db: {path: db.yaml}
  extension/lint: {path: lint.py, runtime: host, exports: {tools: [missing]}}
bindings:
  workflow/main:
    agents: {Reviewer: {ref: agent/reviewer}}
    models: {Local: {ref: model/local}}
  agent/reviewer:
    model: {ref: model/local}
    sub_agents: [{ref: agent/helper}]
    mcp: [{ref: mcp/db}, {ref: mcp/db, as: mirror}]
  agent/helper:
    extensions: [{ref: extension/lint}]
""",
        **{
            "main.py": "pass\n",
            "reviewer.yaml": "name: Reviewer\ninstructions: Review.\n",
            "helper.yaml": "name: Helper\ninstructions: Help.\n",
            "local.yaml": "name: Local\nprovider: mock\n",
            "db.yaml": "name: db\ntransport: http\nurl: https://db.example.org/mcp\n",
            "lint.py": "from chrys.extensions import Extension\nextension = Extension()\n",
        },
    )
    wf = WorkflowBuilder("admit")
    review = wf.agent("review", profile="Reviewer", model="Local")
    wf.start(review)
    wf.output(review)
    agents = AgentProfileRegistry()
    agents.register(AgentProfile(name="Reviewer"))
    models = ModelProfileRegistry()
    workflow = wf.build()
    admitted = admit_manifest(
        workflow.manifest(),
        cwd=str(tmp_path),
        workflow="acme/flow:workflow/main",
        agent_registry=agents,
        model_registry=models,
        settings=Settings(model_profile="removed:model/unused"),
    )
    assert set(admitted.plugin_pins) == {"node:review"}
    assert set(admitted.binding_summary["node:review"]) == {
        "acme/flow:agent/reviewer",
        "acme/flow:model/local",
        "acme/flow:agent/helper",
        "acme/flow:extension/lint",
        "acme/flow:mcp/db",
        "acme/flow:mcp/db as mirror",
    }
    binding = admitted.binding("review")
    assert binding.agent.name == "acme/flow:agent/reviewer"
    assert isinstance(binding.model, BoundModelProfile)
    # The node overrides its agent's private model. Auxiliary clients must recheck the same workflow grants.
    await verify_bound_model_admission(binding.model)
    # A run snapshot exposes the ID, not permission to reuse the workflow's private alias.
    other = AgentProfile(name="Other", model=ModelConfig(binding.model.id))
    for catalog in (None, admitted.catalog):
        with pytest.raises(ValueError, match="bound model is unavailable"):
            prepare_profiles(str(tmp_path), other, agents, models, Settings(), catalog=catalog)
    assert binding.agent_registry is not None
    helper = binding.agent_registry.get("acme/flow:agent/helper")
    assert isinstance(helper, BoundAgentProfile) and helper.managed_extensions
    # A child is callable by its parent only. Its internal path is not a workflow alias.
    direct = workflow.manifest()
    direct["nodes"][0]["agent"]["profile"] = "Reviewer/sub_agents:acme/flow:agent/helper"
    with pytest.raises(AdmissionError) as error:
        admit_manifest(
            direct,
            cwd=str(tmp_path),
            workflow="acme/flow:workflow/main",
            agent_registry=agents,
            model_registry=models,
            settings=Settings(),
        )
    assert error.value.code == REJECT_AGENT_PROFILE_MISSING
    assert not agents.managed and not models.managed
    # Even a child extension must be ready before the first node runs.
    with pytest.raises(ValueError, match="Cannot load"):
        await admitted.prepare_plugins(str(tmp_path), Settings())
    disable = plan_disable(directory, "acme/flow", scope="user")
    apply_plan(directory, disable, confirm_digest=disable.plan_digest)
    with pytest.raises(ValueError, match="bindings changed"):
        await admitted.prepare_plugins(str(tmp_path), Settings())
    with pytest.raises(ValueError, match="bindings changed"):
        await verify_bound_model_admission(binding.model)


def _admit_code(tmp_path: Path, *servers: MCPServerConfig, second_model: str = "") -> AdmittedManifest:
    agents = AgentProfileRegistry()
    agents.load_builtins()
    code = agents.get("Code")
    assert code is not None
    code.tools.mcp.extend(servers)
    models = ModelProfileRegistry()
    models.register(ModelProfile(id="local", name="Local", provider="mock"))
    wf = WorkflowBuilder("admit")
    node = wf.agent("check", profile="Code", model="local")
    wf.start(node)
    if second_model:
        models.register(
            ModelProfile(id="hosted", name="Hosted", provider="mock", chat_options='{"tools":[{"type":"web_search"}]}')
        )
        second = wf.agent("second", profile="Code", model=second_model)
        wf.edge(node, second)
        node = second
    wf.output(node)
    return admit_manifest(
        wf.build().manifest(), cwd=str(tmp_path), agent_registry=agents, model_registry=models, settings=Settings()
    )


async def test_chat_and_workflow_attachments_are_independent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("WORKFLOW_GIT_TOKEN", raising=False)
    directory = _install(
        tmp_path,
        """inputs:
  token: {type: secret, env: WORKFLOW_GIT_TOKEN}
components:
  mcp/git: {path: git.yaml}
bindings:
  mcp/git:
    headers: {Authorization: {input: token}}
""",
        **{"git.yaml": "name: git\ntransport: http\nurl: https://git.example.org/mcp\n"},
    )
    native = MCPServerConfig(name="git", transport="http", url="https://native.example.org/mcp", enabled=False)
    for consumer in ("Code", "workflow:Code"):
        plan = plan_configure(
            directory,
            "acme/flow",
            scope="user",
            bindings=BindingEdit(consumer=consumer, attach=("mcp=mcp/git",)),
        )
        apply_plan(directory, plan, confirm_digest=plan.plan_digest)
        admitted = _admit_code(tmp_path, native)
        servers = [s for s in admitted.binding("check").agent.tools.mcp if isinstance(s, BoundMCPServer)]
        assert len(servers) == (1 if consumer == "workflow:Code" else 0)
        assert bool(admitted.plugin_pins) == bool(servers)
        assert native in admitted.binding("check").agent.tools.mcp

    with pytest.raises(ValueError, match="managed credential"):
        await admitted.prepare_plugins(str(tmp_path), Settings())
    monkeypatch.setenv("WORKFLOW_GIT_TOKEN", "present")
    await _admit_code(tmp_path, native).prepare_plugins(str(tmp_path), Settings())

    native.enabled = True
    with pytest.raises(AdmissionError, match="Duplicate MCP server 'git'"):
        _admit_code(tmp_path, native)


@pytest.mark.parametrize("required", [False, True])
async def test_workflow_uses_agent_requirements_even_for_chat_mounts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, required: bool
) -> None:
    from chrys.service.plugins.runtime import read_catalog

    monkeypatch.delenv("WORKFLOW_GIT_TOKEN", raising=False)
    directory = _install(
        tmp_path,
        f"""inputs:
  token: {{type: secret, env: WORKFLOW_GIT_TOKEN}}
components:
  agent/reviewer:
    path: reviewer.yaml
    requires: [{"mcp/git" if required else ""}]
  mcp/git: {{path: git.yaml}}
  extension/checks: {{path: checks.py, runtime: host, exports: {{tools: [missing]}}}}
bindings:
  agent/reviewer:
    mcp: [{{ref: mcp/git, optional: true}}]
    extensions: [{{ref: extension/checks, optional: true}}]
  mcp/git:
    headers: {{Authorization: {{input: token}}}}
""",
        **{
            "reviewer.yaml": "name: Reviewer\ninstructions: Review.\n",
            "git.yaml": "name: git\ntransport: http\nurl: https://git.example.org/mcp\n",
            "checks.py": "from chrys.extensions import Extension\nextension = Extension()\n",
        },
    )
    consumer = "chat:acme/flow:agent/reviewer"
    plan = plan_configure(
        directory,
        "acme/flow",
        scope="user",
        bindings=BindingEdit(consumer=consumer, attach=("mcp=mcp/git", "extensions=extension/checks")),
    )
    apply_plan(directory, plan, confirm_digest=plan.plan_digest)
    chat = read_catalog(tmp_path)
    assert not chat.servers[consumer][0].optional
    assert not chat.extensions[consumer][0].optional

    wf = WorkflowBuilder("review")
    node = wf.agent("check", profile="acme/flow:agent/reviewer", model="local")
    wf.start(node)
    wf.output(node)
    models = ModelProfileRegistry()
    models.register(ModelProfile(id="local", name="Local", provider="mock"))
    admitted = admit_manifest(
        wf.build().manifest(),
        cwd=str(tmp_path),
        agent_registry=AgentProfileRegistry(),
        model_registry=models,
        settings=Settings(),
    )
    agent = admitted.binding("check").agent
    assert isinstance(agent, BoundAgentProfile)
    (server,) = agent.tools.mcp
    assert isinstance(server, BoundMCPServer) and server.optional is not required
    assert agent.managed_extensions[0].optional
    if required:
        with pytest.raises(ValueError, match="managed credential"):
            await admitted.prepare_plugins(str(tmp_path), Settings())
    else:
        await admitted.prepare_plugins(str(tmp_path), Settings())


async def test_workflow_checks_credentials_for_selected_models_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("WORKFLOW_MODEL_TOKEN", raising=False)
    _install(
        tmp_path,
        """inputs:
  token: {type: secret, env: WORKFLOW_MODEL_TOKEN}
components:
  model/review: {path: review.yaml}
bindings:
  model/review: {api_key: {input: token}}
""",
        **{
            "review.yaml": "name: Review\nprovider: openai\nmodel_id: review\nbase_url: https://review.example.org/v1\n"
        },
    )
    await _admit_code(tmp_path).prepare_plugins(str(tmp_path), Settings())
    admitted = _admit_code(tmp_path, second_model="acme/flow:model/review")
    with pytest.raises(ValueError, match="model credential"):
        await admitted.prepare_plugins(str(tmp_path), Settings())


@pytest.mark.parametrize("tool", ["check", "explore_agent", "web_search"])
async def test_workflow_rejects_extension_tool_conflicts_before_running_nodes(tmp_path: Path, tool: str) -> None:
    attach_conflicting_tools(tmp_path, tool, "workflow:Code")
    settings = Settings(web_search_mode="off")
    if tool == "web_search":
        # With local search disabled, only the second node's model owns the name.
        await _admit_code(tmp_path).prepare_plugins(str(tmp_path), settings)
    admitted = _admit_code(tmp_path, second_model="hosted" if tool == "web_search" else "")
    with pytest.raises(ValueError, match=f"already in use: {tool}"):
        await admitted.prepare_plugins(str(tmp_path), settings)


def _managed_skill_package(fields: str) -> dict[str, bytes]:
    return {
        "icode.plugin.yaml": b"plugin_api: 1\nid: acme/flow\nversion: 1.0.0\ncomponents:\n  skill/on: {path: on}\n",
        "on/SKILL.md": f"---\nname: on\ndescription: True\n{fields}\n---\nBody".encode(),
    }


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("", False),
        ("~", False),
        ("Null", False),
        ("True", True),
        ("False", False),
        ("yes", True),
        ("off", False),
        ('"true"', True),
        ('"false"', False),
        ('"True"', "invalid"),
        ('""', "invalid"),
        ('"~"', "invalid"),
        ("bad", "invalid"),
        ("[true]", "invalid"),
    ],
)
def test_managed_skill_resolves_only_the_invocation_switch_as_yaml(value: str, expected: bool | str) -> None:
    manifest = parse_package_manifest(_managed_skill_package(f'"Disable-Model-Invocation": {value}'))
    entry = manifest.components["skill/on"].text
    assert entry is not None
    assert (entry.skill_name, entry.description) == ("on", "True")
    if isinstance(expected, bool):
        assert entry.disable_model_invocation is expected
    else:
        assert entry.disable_model_invocation == expected
    assert not manifest.diagnostics


def test_managed_skill_rejects_identical_duplicate_invocation_keys() -> None:
    package = _managed_skill_package("disable-model-invocation: true\ndisable-model-invocation: false")
    with pytest.raises(ManifestError) as error:
        parse_package_manifest(package)
    assert error.value.code == "duplicate_yaml_key"


async def _managed_switch_setup(tmp_path: Path, bad: str):
    from chrys.foundation.models.session_env import SessionEnvironment
    from chrys.foundation.models.workspace import Workspace
    from chrys.service.plugins.state import load_state
    from chrys.service.profiles.agents.schema import SkillsConfig

    directory = await asyncio.to_thread(
        _install,
        tmp_path,
        "components:\n  skill/guide: {path: guide}\n  skill/auto: {path: auto}\n  skill/bad: {path: bad}\n",
        **{
            f"{name}/SKILL.md": f"---\nname: {name}\ndescription: Review\nDisable-Model-Invocation: {value}\n---\nBody"
            for name, value in (("guide", "true"), ("auto", "null"), ("bad", bad))
        },
    )
    state = await asyncio.to_thread(load_state, directory)
    assert {g.component_ref.component_id for g in state.grants.values()} == {"skill/guide", "skill/auto", "skill/bad"}
    config = SkillsConfig(auto_load_user_agents_skills=False, auto_load_cwd_agents_skills=False)
    runtime = await asyncio.to_thread(SessionEnvironment.capture, workspace=Workspace.from_cwd(str(tmp_path)))
    return directory, runtime, config


async def test_managed_invalid_switch_value_degrades_to_hidden_with_warning(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    import logging
    from unittest.mock import patch

    from chrys.service.plugins.resolver import verify_managed_admission
    from chrys.service.skills.adapter import create_skills_provider

    directory, runtime, config = await _managed_switch_setup(tmp_path, "1")
    with caplog.at_level(logging.WARNING, logger="chrys.service.skills.adapter"):
        provider, warnings = await create_skills_provider(config, runtime, include_managed=True)
    assert provider is not None
    [warning] = warnings
    assert warning.code == "invalid_skill_switch"
    assert warning.message == (
        "Skill 'acme/flow:skill/bad' has an invalid disable-model-invocation value; "
        "treating as true (hidden from automatic matching, still invocable by name)."
    )
    assert warning.display_message is not None
    logged = [record.getMessage() for record in caplog.records if record.name == "chrys.service.skills.adapter"]
    assert logged == [warning.message]
    assert set(provider.skill_names()) == {"auto", "guide", "bad"}
    catalog = provider.render_catalog_reminder()
    assert "acme/flow:skill/auto" in catalog
    assert "acme/flow:skill/guide" not in catalog and "acme/flow:skill/bad" not in catalog
    assert "Body" in await provider._load_skill(provider._skills, "acme/flow:skill/guide")
    assert "Body" in await provider._load_skill(provider._skills, "acme/flow:skill/bad")
    pins = provider.managed_pins()
    assert pins is not None and len(pins) == 3
    assert await asyncio.to_thread(verify_managed_admission, directory, runtime.cwd, skill_pins=pins, shortcut_pin=None)
    admitted = await asyncio.to_thread(_admit_code, tmp_path)
    assert tuple(s.pin for s in admitted.binding("check").managed_skills) == pins
    # The previous loader ignored the switch. Existing checkpoints must still match.
    with patch("chrys.service.plugins.manifest.parse_disable_model_invocation", autospec=True, return_value=False):
        previous = await asyncio.to_thread(_admit_code, tmp_path)
    assert len(previous.binding("check").managed_skills) == 3
    assert admitted.binding_summary == previous.binding_summary
    assert admitted.plugin_pins == previous.plugin_pins
    await admitted.prepare_plugins(str(tmp_path), Settings())


async def test_managed_conflicting_switch_keys_skip_skill_with_warning(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    import logging

    from chrys.service.plugins.resolver import verify_managed_admission
    from chrys.service.skills.adapter import create_skills_provider

    directory, runtime, config = await _managed_switch_setup(tmp_path, "true\ndisable-model-invocation: false")
    with caplog.at_level(logging.WARNING, logger="chrys.service.skills.adapter"):
        provider, warnings = await create_skills_provider(config, runtime, include_managed=True)
    assert provider is not None
    [warning] = warnings
    assert warning.code == "invalid_skill_switch"
    assert (
        warning.message == "Skill 'acme/flow:skill/bad' has conflicting disable-model-invocation keys; skipping skill."
    )
    assert warning.display_message is not None
    logged = [record.getMessage() for record in caplog.records if record.name == "chrys.service.skills.adapter"]
    assert logged == [warning.message]
    assert set(provider.skill_names()) == {"auto", "guide"}
    assert "not found" in await provider._load_skill(provider._skills, "acme/flow:skill/bad")
    pins = provider.managed_pins()
    assert pins is not None and len(pins) == 3
    assert await asyncio.to_thread(verify_managed_admission, directory, runtime.cwd, skill_pins=pins, shortcut_pin=None)
    admitted = await asyncio.to_thread(_admit_code, tmp_path)
    assert tuple(s.pin for s in admitted.binding("check").managed_skills) == pins
    assert "acme/flow:skill/bad" in admitted.binding_summary["skills"]
    await admitted.prepare_plugins(str(tmp_path), Settings())


async def test_hook_grants_cover_python_only_runs_and_skills_follow_agent_nodes(tmp_path: Path) -> None:
    from chrys.service.plugins.state import state_file_path
    from chrys.service.skills.adapter import create_skills_provider

    _install(
        tmp_path,
        """components:
  skill/guide: {path: guide}
  hook/format: {path: hooks.yaml, entry: format, default_enabled: true}
""",
        **{
            "guide/SKILL.md": "---\nname: guide\ndescription: How to review.\n---\nReview carefully.\n",
            "guide/reference.md": "Checklist\n",
            "hooks.yaml": """version: 1
hooks:
  - id: format
    event: before_tool_call
    run: {type: script, path: format.py}
    execution: {mode: blocking}
""",
            "format.py": "pass\n",
        },
    )
    agents = AgentProfileRegistry()
    agents.register(AgentProfile(name="Reviewer"))
    models = ModelProfileRegistry()
    models.register(ModelProfile(id="local", name="Local", provider="mock"))
    for python_only in (True, False):
        wf = WorkflowBuilder("admit")
        node = wf.python("check", lambda text: text) if python_only else wf.agent("check", profile="Reviewer")
        wf.start(node)
        wf.output(node)
        admitted = admit_manifest(
            wf.build().manifest(),
            cwd=str(tmp_path),
            agent_registry=agents,
            model_registry=models,
            settings=Settings(model_profile="local"),
        )
        assert admitted.binding_summary["hooks"] == ["acme/flow:hook/format"]
        await admitted.prepare_plugins(str(tmp_path), Settings())
        if python_only:
            assert set(admitted.plugin_pins) == {"hooks"}
            continue
        binding = admitted.binding("check")
        assert admitted.binding_summary["skills"] == ["acme/flow:skill/guide"]
        assert binding.managed_skills[0].resources == (("reference.md", b"Checklist\n"),)
        provider, _ = await create_skills_provider(binding.agent.skills, managed_snapshot=binding.managed_skills)
        assert provider is not None and provider.managed_pins() == (binding.managed_skills[0].pin,)

    state_file_path(get_platform().config_dir).write_text("broken", encoding="utf-8")
    with pytest.raises(ValueError, match=r"state\.json"):
        await admitted.prepare_plugins(str(tmp_path), Settings())


async def test_dynamic_mcp_probe_enumerates_the_catalog_without_progressive_controls(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from unittest.mock import AsyncMock

    from chrys.orchestration.plugin_test import preview_test, run_test
    from chrys.service.mcp.adapter import MCPAdapter

    directory = _install(
        tmp_path,
        "components:\n  mcp/git: {path: git.yaml}\n",
        **{
            "git.yaml": "name: git\ntransport: http\nurl: https://git.example.org/mcp\nuse_progressive_disclosure: true\nalways_load: [status]\n"
        },
    )
    plan = plan_configure(
        directory, "acme/flow", scope="user", bindings=BindingEdit(consumer="Code", attach=("mcp=mcp/git",))
    )
    apply_plan(directory, plan, confirm_digest=plan.plan_digest)
    connect = AsyncMock(return_value=[])
    close = AsyncMock()
    monkeypatch.setattr(MCPAdapter, "connect", connect)
    monkeypatch.setattr(MCPAdapter, "disconnect_all", close)
    preview = preview_test(directory, tmp_path, "acme/flow", "mcp/git")
    connect.assert_not_awaited()
    await run_test(directory, tmp_path, "acme/flow", "mcp/git", preview["digest"])
    server = connect.await_args.args[0]
    assert not server.use_progressive_disclosure and not server.always_load and not server.load_prompts
    close.assert_awaited_once()

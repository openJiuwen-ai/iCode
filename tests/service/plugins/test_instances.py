# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Ordered groups and per-instance choices use the same graph as ordinary plugin bindings."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

import pytest

from chrys.foundation.config.settings import Settings
from chrys.foundation.models.plugins import ConsumerPath
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.platform import get_platform
from chrys.service.plugins.bindings import BindingEdit, Choices, compile_bindings, consumed_inputs
from chrys.service.plugins.errors import ManifestError, PlanError
from chrys.service.plugins.managed_extensions import prepare_extensions
from chrys.service.plugins.manifest import parse_package_manifest
from chrys.service.plugins.plan import apply_plan, plan_configure, plan_enable, plan_install
from chrys.service.plugins.resolver import resolve_effective_view, verify_managed_admission
from chrys.service.plugins.runtime import read_catalog
from chrys.service.profiles.agents.schema import ToolsConfig
from chrys.service.tools.packs import ToolBuild, assemble_extensions

if TYPE_CHECKING:
    from pathlib import Path

_CONFIG = """\
plugin_api: 1
id: acme/review
version: 1.0.0
settings:
  prefix: {type: string, default: primary}
  limit: {type: integer, minimum: 1, default: 30}
inputs:
  token: {type: secret, env: PRIMARY}
  extra: {type: secret, env: SECONDARY}
  file: {type: path, kind: file}
components:
  agent/review: {path: agent.yaml}
  mcp/git:
    path: server.yaml
    instance_settings: [prefix]
    instance_inputs: [token]
groups:
  first: [{ref: mcp/git}]
  all:
    - {group: first}
    - ref: mcp/git
      as: mirror
      with:
        settings: {prefix: mirror}
        inputs: {token: {input: extra}}
bindings:
  agent/review:
    mcp: [{group: all}, {ref: mcp/git, optional: true}]
  mcp/git:
    tool_name_prefix: {setting: prefix}
    request_timeout: {setting: limit}
    headers: {Authorization: {input: token}}
"""
_AGENT = "name: Review\ninstructions: Review the result.\n"
_SERVER = "name: git\ntransport: http\nurl: https://git.example.org/mcp\n"


def _compile(text: str):
    manifest = parse_package_manifest(
        {"icode.plugin.yaml": text.encode(), "agent.yaml": _AGENT.encode(), "server.yaml": _SERVER.encode()}
    )
    return manifest, compile_bindings(
        manifest, "local", ("agent/review",), {"prefix": "primary", "limit": 45}, Choices(), Choices()
    )


def test_groups_merge_on_provider_and_instance_preserving_order_and_pins() -> None:
    manifest, graph = _compile(_CONFIG)
    primary, mirror, _ = graph["nodes"]
    assert not primary["optional"]
    assert primary["server"]["name"] == "git"
    assert primary["server"]["tool_name_prefix"] == "primary"
    assert primary["server"]["headers"]["Authorization"]["env"] == "PRIMARY"
    assert mirror["server"]["name"] == mirror["server"]["tool_name_prefix"] == "mirror"
    assert mirror["server"]["headers"]["Authorization"]["env"] == "SECONDARY"
    assert mirror["server"]["request_timeout"] == primary["server"]["request_timeout"] == 45
    assert graph["pins"] == {"token": {"env": "PRIMARY"}, "extra": {"env": "SECONDARY"}}
    path = ConsumerPath.from_dict(mirror["path"])
    assert path.hops[-1].instance_id == "mirror"
    assert consumed_inputs(manifest, path, manifest.components["mcp/git"]) == {"extra"}
    _, reordered = _compile(_CONFIG.replace("    - {group: first}\n", ""))
    assert reordered["nodes"][:2] == [mirror, {**primary, "optional": True}]


@pytest.mark.parametrize(
    ("before", "after", "error"),
    [
        ("{group: first}", "{group: all}", "Group cycle"),
        ("{group: first}", "{group: missing}", "declared group"),
        ("as: mirror", "as: ''", "Invalid binding"),
        ("as: mirror", "as: [mirror]", "Invalid binding"),
        ("as: mirror", "", "Conflicting overrides"),
        ("{prefix: mirror}", "{limit: 10}", "Invalid instance settings"),
        ("{prefix: mirror}", "{prefix: false}", "expects a string"),
        ("{input: extra}", "{env: LITERAL}", "Expected an input"),
        ("{input: extra}", "{input: missing}", "Expected an input"),
        ("{input: extra}", "{input: file}", "not a secret"),
        ("token: {input: extra}", "file: {input: extra}", "Invalid instance inputs"),
        ("as: mirror", "import: unknown", "undeclared import"),
    ],
)
def test_reject_invalid_expansion_or_instance(before: str, after: str, error: str) -> None:
    with pytest.raises(ManifestError, match=error):
        _compile(_CONFIG.replace(before, after))


async def test_extension_projection_and_shortcut_require_exact_instance(tmp_path: Path) -> None:
    package = tmp_path / "bundle"
    package.mkdir()
    manifest = """\
plugin_api: 1
id: acme/review
version: 1.0.0
settings:
  strict: {type: boolean, default: false}
  private: {type: string, default: internal}
inputs:
  rules: {type: path, kind: file}
  other: {type: path, kind: file}
components:
  shortcut/check: {path: check.md, uses: [{ref: extension/check, as: strict, tools: [lint_check]}]}
  agent/review: {path: agent.yaml}
  extension/check:
    path: check.py
    runtime: host
    exports: {tools: [lint_check], observers: [on_user_input]}
    settings: [strict]
    inputs: [rules]
    instance_settings: [strict]
    instance_inputs: [rules]
bindings:
  agent/review:
    extensions:
      - ref: extension/check
        as: strict
        with:
          settings: {strict: true}
          inputs: {rules: {input: other}}
"""
    module = """\
from chrys.extensions import Extension, ToolContext
extension = Extension()
@extension.tool
async def lint_check(ctx: ToolContext) -> str:
    '''Check the local rules.'''
    return ctx.inputs["rules"]
@extension.on_user_input
async def observe(event): pass
"""
    for name, text in {
        "icode.plugin.yaml": manifest,
        "agent.yaml": _AGENT,
        "check.md": "Check.",
        "check.py": module,
    }.items():
        (package / name).write_text(text, encoding="utf-8")
    rules = tmp_path / "rules"
    rules.write_text("local rules", encoding="utf-8")
    directory = get_platform().config_dir
    plan, source = plan_install(directory, str(package), scope="user", inactive=True)
    apply_plan(directory, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    edit = BindingEdit(inputs={"other": str(rules)})
    change = plan_configure(directory, "acme/review", scope="user", bindings=edit)
    apply_plan(directory, change, confirm_digest=change.plan_digest)
    enable = plan_enable(directory, "acme/review", scope="user")
    apply_plan(directory, enable, confirm_digest=enable.plan_digest)

    entries = read_catalog(tmp_path).extensions["chat:acme/review:agent/review"]
    (item,) = entries
    await prepare_extensions(entries, str(tmp_path))
    build = ToolBuild(ToolsConfig(), "Review", SessionEnvironment(str(tmp_path), get_platform()), Settings())
    parts = await assemble_extensions(build, [], taken=[], managed=entries)
    context = parts.runtimes[0].context
    assert context.settings == {"strict": True}
    assert context.inputs == {"rules": str(rules.resolve())}
    (shortcut,) = resolve_effective_view(directory, primary_cwd=str(tmp_path), kind="shortcut").shortcuts

    def admitted() -> bool:
        return verify_managed_admission(
            directory, str(tmp_path), skill_pins=None, shortcut_pin=shortcut.pin, extensions=parts.details
        )

    assert admitted()
    details = parts.details[item.id]
    assert details.instance_id == "strict"
    parts.details[item.id] = replace(details, instance_id="")
    assert not admitted()
    parts.details[item.id] = details
    duplicate = replace(item, binding="duplicate")
    parts.details[duplicate.id] = replace(details, binding_id=duplicate.binding)
    assert not admitted()


def test_bounded_group_expansion_and_conflicting_typed_overrides() -> None:
    groups = "".join(f"  g{i}: [{{group: g{i - 1}}}, {{group: g{i - 1}}}]\n" for i in range(1, 16))
    with pytest.raises(ManifestError, match="too large"):
        _compile(_CONFIG.replace("groups:\n", "groups:\n  g0: [{ref: mcp/git}]\n" + groups))

    text = _CONFIG.replace("instance_settings: [prefix]", "instance_settings: [prefix, limit]")
    text = text.replace(
        "{group: all}, {ref: mcp/git, optional: true}",
        "{ref: mcp/git, with: {settings: {limit: 1}}}, {ref: mcp/git, with: {settings: {limit: true}}}",
    )
    with pytest.raises(ManifestError, match="Conflicting overrides"):
        _compile(text)


def _install_imported_instances(tmp_path: Path, config: str = _CONFIG) -> None:
    directory = get_platform().config_dir
    provider = tmp_path / "common"
    provider.mkdir()
    text = config.replace("id: acme/review", "id: acme/common\npublic: [mcp/git]").replace(
        "{path: agent.yaml}", "{path: agent.yaml, default_enabled: false}"
    )
    (provider / "icode.plugin.yaml").write_text(text, encoding="utf-8")
    (provider / "server.yaml").write_text(_SERVER, encoding="utf-8")
    (provider / "agent.yaml").write_text(_AGENT, encoding="utf-8")
    plan, source = plan_install(directory, str(provider), scope="user")
    apply_plan(directory, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    package = tmp_path / "kit"
    package.mkdir()
    manifest = f"""\
plugin_api: 1
id: acme/kit
version: 1.0.0
imports:
  common:
    plugin_id: acme/common
    origin: '{source.origin.canonical}'
    revision: '{source.revision}'
    tree: '{source.tree.tree_sha256}'
inputs:
  extra: {{type: secret, env: LOCAL_ONLY}}
components:
  agent/review: {{path: agent.yaml}}
bindings:
  agent/review:
    mcp:
      - {{import: common, ref: mcp/git}}
      - import: common
        ref: mcp/git
        as: mirror
        with:
          inputs: {{token: {{input: extra}}}}
          settings: {{prefix: mirror}}
"""
    (package / "icode.plugin.yaml").write_text(manifest, encoding="utf-8")
    (package / "agent.yaml").write_text(_AGENT, encoding="utf-8")
    plan, source = plan_install(directory, str(package), scope="user")
    apply_plan(directory, plan, fetched_source=source, confirm_digest=plan.plan_digest)


def test_imported_instances_use_provider_inputs_and_keep_private_pins_separate(tmp_path: Path) -> None:
    from chrys.orchestration.plugin_test import preview_test

    _install_imported_instances(tmp_path)
    directory = get_platform().config_dir
    primary, mirror = read_catalog(tmp_path).servers["chat:acme/kit:agent/review"]
    assert preview_test(directory, tmp_path, "acme/common", "mcp/git")["binding"] == primary.grant
    with pytest.raises(PlanError, match="Attach"):
        preview_test(directory, tmp_path, "acme/kit", "mcp/git")
    assert primary.binding != mirror.binding
    assert (primary.name, mirror.name) == ("git", "mirror")
    assert (primary.tool_name_prefix, mirror.tool_name_prefix) == ("primary", "mirror")
    assert primary.credentials["Authorization"]["env"] == "PRIMARY"
    assert mirror.credentials["Authorization"]["env"] == "SECONDARY"
    status = next(s for s in resolve_effective_view(directory, tmp_path).plugins if s.plugin_id == "acme/kit")
    assert not status.bindings["pins"]
    assert status.bindings["providers"]["acme/common"]["pins"] == {
        "token": {"env": "PRIMARY"},
        "extra": {"env": "SECONDARY"},
    }


def test_mcp_probe_identifies_the_selected_instance_even_when_it_matches_the_component(tmp_path: Path) -> None:
    from chrys.orchestration.plugin_test import preview_test

    package = tmp_path / "kit"
    package.mkdir()
    manifest = _CONFIG.replace("    - {group: first}\n", "").replace("as: mirror", "as: git")
    (package / "icode.plugin.yaml").write_text(manifest, encoding="utf-8")
    (package / "server.yaml").write_text(_SERVER.replace("name: git", "name: primary"), encoding="utf-8")
    (package / "agent.yaml").write_text(_AGENT, encoding="utf-8")
    directory = get_platform().config_dir
    plan, source = plan_install(directory, str(package), scope="user")
    apply_plan(directory, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    probe = preview_test(directory, tmp_path, "acme/review", "mcp/git")
    assert probe["instance_id"] == "git"
    assert probe["server"]["tool_name_prefix"] == "mirror"


def test_only_consumed_provider_inputs_require_reconfirmation(tmp_path: Path) -> None:
    config = _CONFIG.replace("env: PRIMARY", "env: PRIMARY, optional: true").replace("env: SECONDARY", "optional: true")
    _install_imported_instances(tmp_path, config)
    directory = get_platform().config_dir
    consumer = "chat:acme/kit:agent/review"
    _, mirror = read_catalog(tmp_path).servers[consumer]
    assert not mirror.credentials

    def configure(edit: BindingEdit) -> str:
        plan = plan_configure(directory, "acme/common", scope="user", bindings=edit)
        apply_plan(directory, plan, confirm_digest=plan.plan_digest)
        return plan.runtime_effect

    assert configure(BindingEdit(inputs={"file": str(tmp_path / "common" / "agent.yaml")})) == "none"
    assert read_catalog(tmp_path).servers[consumer][1].grant == mirror.grant
    assert configure(BindingEdit(inputs={"extra": {"env": "SECONDARY"}})) == "next_turn_or_reload"
    assert consumer in read_catalog(tmp_path).blocked
    enable = plan_enable(directory, "acme/kit", scope="user")
    apply_plan(directory, enable, confirm_digest=enable.plan_digest)
    assert read_catalog(tmp_path).servers[consumer][1].credentials["Authorization"]["env"] == "SECONDARY"
    configure(BindingEdit(clear=("extra",)))
    assert consumer in read_catalog(tmp_path).blocked


def test_preserved_workdir_provider_does_not_restore_revoked_consumer(tmp_path: Path) -> None:
    _install_imported_instances(tmp_path)
    directory = get_platform().config_dir
    consumer = "chat:acme/kit:agent/review"
    local = plan_configure(directory, "acme/common", scope="workdir", primary_cwd=tmp_path, set_values={"limit": 10})
    apply_plan(directory, local, confirm_digest=local.plan_digest)
    enable = plan_enable(directory, "acme/kit", scope="workdir", primary_cwd=tmp_path)
    apply_plan(directory, enable, confirm_digest=enable.plan_digest)
    assert consumer in read_catalog(tmp_path).servers

    # The directory overrides limit but inherits the input used only by its consumer.
    for limit, env in ((40, "NEW"), (30, "SECONDARY")):
        edit = plan_configure(
            directory,
            "acme/common",
            scope="user",
            set_values={"limit": limit},
            bindings=BindingEdit(inputs={"extra": {"env": env}}),
        )
        apply_plan(directory, edit, confirm_digest=edit.plan_digest)
        assert consumer in read_catalog(tmp_path).blocked


def test_unavailable_resource_drops_only_the_optional_instance() -> None:
    manifest = parse_package_manifest(
        {
            "icode.plugin.yaml": b"""\
plugin_api: 1
id: acme/kit
version: 1.0.0
components:
  agent/review: {path: agent.yaml}
  extension/check: {path: check.py, runtime: host, exports: {}, requires: [exec/tool]}
resources:
  exec/tool:
    variants: [{os: unavailable, path: tool.py}]
bindings:
  agent/review:
    extensions: [{ref: extension/check, as: extra, optional: true}]
""",
            "agent.yaml": _AGENT.encode(),
            "check.py": b"pass",
            "tool.py": b"pass",
        }
    )
    graph = compile_bindings(manifest, "local", ("agent/review",), {}, Choices(), Choices())
    assert [node["component"] for node in graph["nodes"]] == ["agent/review"]
    assert len(graph["skipped"]) == 1
    assert "No unique executable" in graph["skipped"][0]

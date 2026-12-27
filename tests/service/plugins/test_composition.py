# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exercise provider identity and resource delivery through the real activation transaction."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from chrys.extensions import ToolContext
from chrys.foundation.platform import get_platform
from chrys.service.plugins.errors import ManifestError, PlanError
from chrys.service.plugins.manifest import parse_package_manifest
from chrys.service.plugins.plan import apply_plan, plan_configure, plan_disable, plan_enable, plan_install
from chrys.service.plugins.resolver import resolve_effective_view
from chrys.service.plugins.runtime import read_catalog

if TYPE_CHECKING:
    from pathlib import Path


def _provider(tmp_path: Path, *, unsupported: str = "") -> str:
    directory = get_platform().config_dir
    package = tmp_path / "common"
    package.mkdir()
    (package / "rules.txt").write_text("rules", encoding="utf-8")
    (package / "check.py").write_text("extension = None", encoding="utf-8")
    (package / "agent.yaml").write_text("name: Child\ninstructions: Check.\n", encoding="utf-8")
    (package / "icode.plugin.yaml").write_text(
        """\
plugin_api: 1
id: demo/common
version: 1.0.0
public: [agent/child, file/rules, exec/tool]
settings:
  language: {type: string, default: en}
resources:
  file/rules: {path: rules.txt}
  exec/tool: {variants: [{os: unavailable, path: rules.txt}]}
components:
  agent/child: {path: agent.yaml, default_enabled: false}
  extension/private: {path: check.py, runtime: host, exports: {}, settings: [language], requires: [file/rules]}
bindings:
  agent/child:
    extensions: [{ref: extension/private}]
""",
        encoding="utf-8",
    )
    if unsupported:
        path = package / "icode.plugin.yaml"
        text = path.read_text(encoding="utf-8")
        if unsupported == "nested":
            text = text.replace("components:", "components:\n  agent/leaf: {path: agent.yaml, default_enabled: false}")
            text = text.replace("    extensions:", "    sub_agents: [{ref: agent/leaf}]\n    extensions:")
        elif unsupported.startswith("agent/"):
            text = text.replace("agent/child", unsupported)
        else:
            text = text.replace("default_enabled: false", "default_enabled: false, requires_features: [future]")
        path.write_text(text, encoding="utf-8")
    plan, fetched = plan_install(directory, str(package), scope="user")
    apply_plan(directory, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    return f"{{plugin_id: demo/common, origin: '{fetched.origin.canonical}', revision: '{fetched.revision}', tree: '{fetched.tree.tree_sha256}'}}"


def _consumer(tmp_path: Path, pin: str, target: str = "sub_agents: [{import: common, ref: agent/child}]") -> Path:
    package = tmp_path / "kit"
    package.mkdir()
    (package / "check.py").write_text("extension = None", encoding="utf-8")
    (package / "agent.yaml").write_text("name: Main\ninstructions: Check.\n", encoding="utf-8")
    (package / "icode.plugin.yaml").write_text(
        f"""\
plugin_api: 1
id: demo/kit
version: 1.0.0
settings:
  color: {{type: string, default: green}}
imports:
  common: {pin}
components:
  agent/main: {{path: agent.yaml}}
  extension/private: {{path: check.py, runtime: host, exports: {{}}}}
bindings:
  agent/main:
    {target}
    extensions: [{{ref: extension/private}}]
  extension/private:
    resources:
      rules: {{import: common, ref: file/rules}}
""",
        encoding="utf-8",
    )
    return package


def test_provider_private_dependency_and_revocation(tmp_path: Path) -> None:
    directory = get_platform().config_dir
    source = _consumer(tmp_path, _provider(tmp_path))
    plan, fetched = plan_install(directory, str(source), scope="user")
    apply_plan(directory, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    consumer = "chat:demo/kit:agent/main"
    catalog = read_catalog(tmp_path)
    child = f"{consumer}/sub_agents:demo/common:agent/child"
    assert "demo/common:agent/child" not in catalog.agents
    assert child in catalog.private_agents
    local = catalog.extensions[consumer][0]
    private = catalog.extensions[child][0]
    assert local.partition != private.partition
    assert private.plugin_id == "demo/common"
    assert local.resources["rules"] == private.resources["file/rules"]
    ctx = ToolContext.for_testing(tmp_path, resources=local.resources)
    assert ctx.resource_path("rules").read_text(encoding="utf-8") == "rules"
    with pytest.raises(KeyError):
        ctx.resource_path("../check.py")

    def toggle(pid: str, *, disable: bool = False, workdir: bool = False) -> None:
        action = plan_disable if disable else plan_enable
        preview = action(
            directory, pid, scope="workdir" if workdir else "user", primary_cwd=tmp_path if workdir else None
        )
        apply_plan(directory, preview, confirm_digest=preview.plan_digest)

    toggle("demo/common", disable=True, workdir=True)
    assert consumer in read_catalog(tmp_path).blocked
    assert consumer in read_catalog(None).extensions
    toggle("demo/common", workdir=True)
    assert consumer in read_catalog(tmp_path).extensions
    toggle("demo/common", disable=True)
    assert consumer in read_catalog(tmp_path).blocked
    toggle("demo/common")
    assert consumer in read_catalog(tmp_path).blocked
    toggle("demo/kit")
    assert consumer in read_catalog(tmp_path).extensions


def test_private_and_mismatched_imports_are_rejected(tmp_path: Path) -> None:
    directory = get_platform().config_dir
    pin = _provider(tmp_path)
    source = _consumer(tmp_path, pin, "mcp: [{import: common, ref: extension/private}]")
    with pytest.raises(ManifestError, match="does not export"):
        plan_install(directory, str(source), scope="user")
    manifest = source / "icode.plugin.yaml"
    manifest.write_text(manifest.read_text(encoding="utf-8").replace("dir:", "zip:"), encoding="utf-8")
    with pytest.raises(PlanError, match="pinned revision"):
        plan_install(directory, str(source), scope="user")


@pytest.mark.parametrize("duplicate", [False, True])
def test_unique_executable_variant(duplicate: bool) -> None:
    host = get_platform()
    text = f"""\
plugin_api: 1
id: demo/resource
version: 1.0.0
public: [exec/tool]
resources:
  exec/tool:
    variants:
      - {{os: {host.os_name}, arch: {host.arch}, path: tool.py}}
      - {{os: {host.os_name if duplicate else "other"}, path: other.py}}
"""
    package = parse_package_manifest({"icode.plugin.yaml": text.encode(), "tool.py": b"", "other.py": b""})
    assert package.resources["exec/tool"].path == ("" if duplicate else "tool.py")
    with pytest.raises(ManifestError, match=r"other\.py"):
        parse_package_manifest({"icode.plugin.yaml": text.encode(), "tool.py": b""})


def test_resource_provider_requires_package_features(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.service.plugins import manifest

    directory = get_platform().config_dir
    package = tmp_path / "common"
    package.mkdir()
    (package / "rules.txt").write_text("rules", encoding="utf-8")
    (package / "icode.plugin.yaml").write_text(
        "plugin_api: 1\nid: demo/common\nversion: 1.0.0\nrequires_features: [future]\n"
        "public: [file/rules]\nresources:\n  file/rules: {path: rules.txt, selectable: true}\n",
        encoding="utf-8",
    )
    with pytest.raises(ManifestError, match="future"):
        plan_install(directory, str(package), scope="user", selected_roots=("file/rules",))
    with monkeypatch.context() as host:
        host.setattr(manifest, "SUPPORTED_HOST_FEATURES", manifest.SUPPORTED_HOST_FEATURES | {"future"})
        plan, fetched = plan_install(directory, str(package), scope="user")
        apply_plan(directory, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
        pin = (
            f"{{plugin_id: demo/common, origin: '{fetched.origin.canonical}', "
            f"revision: '{fetched.revision}', tree: '{fetched.tree.tree_sha256}'}}"
        )
        source = _consumer(tmp_path, pin, target="")
        plan, fetched = plan_install(directory, str(source), scope="user")
        apply_plan(directory, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
        assert read_catalog(tmp_path).extensions
    assert not read_catalog(tmp_path).extensions
    with pytest.raises(ManifestError, match="future"):
        plan_enable(directory, "demo/kit", scope="user")


def test_declared_import_with_only_a_text_root(tmp_path: Path) -> None:
    directory = get_platform().config_dir
    source = _consumer(tmp_path, _provider(tmp_path))
    (source / "info.md").write_text("Hello", encoding="utf-8")
    manifest = source / "icode.plugin.yaml"
    manifest.write_text(
        manifest.read_text(encoding="utf-8").replace("components:", "components:\n  shortcut/info: {path: info.md}"),
        encoding="utf-8",
    )
    plan, fetched = plan_install(directory, str(source), scope="user", selected_roots=("shortcut/info",))
    apply_plan(directory, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    catalog = read_catalog(tmp_path)
    assert not catalog.extensions
    assert not catalog.blocked
    assert resolve_effective_view(directory, tmp_path, kind="shortcut").shortcuts
    disable = plan_disable(directory, "demo/common", scope="user")
    apply_plan(directory, disable, confirm_digest=disable.plan_digest)
    assert not resolve_effective_view(directory, tmp_path, kind="shortcut").shortcuts


def test_colliding_local_and_imported_child_names(tmp_path: Path) -> None:
    directory = get_platform().config_dir
    source = _consumer(
        tmp_path, _provider(tmp_path), "sub_agents: [{ref: agent/child}, {import: common, ref: agent/child}]"
    )
    manifest = source / "icode.plugin.yaml"
    manifest.write_text(
        manifest.read_text(encoding="utf-8").replace(
            "components:", "components:\n  agent/child: {path: agent.yaml, default_enabled: false}"
        ),
        encoding="utf-8",
    )
    with pytest.raises(ManifestError, match="sub-agent tool name"):
        plan_install(directory, str(source), scope="user")


def test_reconfirm_intermediate_provider_before_new_consumer(tmp_path: Path) -> None:
    directory = get_platform().config_dir
    source = _consumer(tmp_path, _provider(tmp_path))
    manifest = source / "icode.plugin.yaml"
    manifest.write_text(
        manifest.read_text(encoding="utf-8").replace("components:", "public: [extension/private]\ncomponents:"),
        encoding="utf-8",
    )
    plan, kit = plan_install(directory, str(source), scope="user")
    apply_plan(directory, plan, fetched_source=kit, confirm_digest=plan.plan_digest)
    for action in (plan_disable, plan_enable):
        plan = action(directory, "demo/common", scope="user")
        apply_plan(directory, plan, confirm_digest=plan.plan_digest)
    top = tmp_path / "top"
    top.mkdir()
    (top / "agent.yaml").write_text("name: Top\ninstructions: Check.\n", encoding="utf-8")
    (top / "icode.plugin.yaml").write_text(
        f"""\
plugin_api: 1
id: demo/top
version: 1.0.0
imports:
  kit: {{plugin_id: demo/kit, origin: '{kit.origin.canonical}', revision: '{kit.revision}', tree: '{kit.tree.tree_sha256}'}}
components:
  agent/top: {{path: agent.yaml}}
bindings:
  agent/top:
    extensions: [{{import: kit, ref: extension/private}}]
""",
        encoding="utf-8",
    )
    with pytest.raises(PlanError, match="Reconfirm demo/kit"):
        plan_install(directory, str(top), scope="user")


def test_workdir_can_reconfirm_imported_bindings_without_copying_roots(tmp_path: Path) -> None:
    directory = get_platform().config_dir
    source = _consumer(tmp_path, _provider(tmp_path))
    plan, fetched = plan_install(directory, str(source), scope="user")
    apply_plan(directory, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    consumer = "chat:demo/kit:agent/main"
    child = f"{consumer}/sub_agents:demo/common:agent/child"

    def configure(pid: str, **settings: str) -> None:
        plan = plan_configure(
            directory, pid, scope="workdir", primary_cwd=tmp_path, set_values=settings, reset_settings=not settings
        )
        apply_plan(directory, plan, confirm_digest=plan.plan_digest)

    configure("demo/common", language="fr")
    assert consumer in read_catalog(tmp_path).blocked
    assert "--scope workdir" in resolve_effective_view(directory, tmp_path).diagnostics[0].message
    preview = plan_enable(directory, "demo/kit", scope="workdir", primary_cwd=tmp_path)
    assert preview.requires_confirmation and preview.grants_to_issue
    assert preview.operation and preview.operation["selection_inherited"]
    apply_plan(directory, preview, confirm_digest=preview.plan_digest)
    assert read_catalog(tmp_path).extensions[child][0].settings["language"] == "fr"
    assert read_catalog(None).extensions[child][0].settings["language"] == "en"
    configure("demo/kit", color="red")
    configure("demo/kit")
    assert read_catalog(tmp_path).extensions[child][0].settings["language"] == "fr"
    configure("demo/common")
    preview = plan_enable(directory, "demo/kit", scope="workdir", primary_cwd=tmp_path)
    assert preview.operation and preview.operation["op"] == "clear_override"
    apply_plan(directory, preview, confirm_digest=preview.plan_digest)
    assert read_catalog(tmp_path).extensions[child][0].settings["language"] == "en"


def test_plan_output_must_stay_outside_imported_packages(tmp_path: Path) -> None:
    from chrys.service.plugins.errors import PluginError
    from chrys.service.plugins.plan import plan_update, write_plan_file

    directory = get_platform().config_dir
    source = _consumer(tmp_path, _provider(tmp_path))
    plan, fetched = plan_install(directory, str(source), scope="workdir", primary_cwd=tmp_path)
    with pytest.raises(PluginError, match="outside"):
        write_plan_file(directory, plan, tmp_path / "common" / "plan.json", fetched_source=fetched)
    apply_plan(directory, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    unchanged = plan_enable(directory, "demo/kit", scope="workdir", primary_cwd=tmp_path)
    assert unchanged.operation is None
    update, _ = plan_update(directory, "demo/kit", scope="workdir", primary_cwd=tmp_path)
    for preview in (unchanged, update):
        with pytest.raises(PluginError, match="outside"):
            write_plan_file(directory, preview, tmp_path / "common" / "plan.json")


@pytest.mark.parametrize("case", ["feature", "nested", "agent/child.v2", "agent/sleep", "agent/web_search"])
def test_unsupported_import_skips_only_the_dependent_root(tmp_path: Path, case: str) -> None:
    from chrys.service.plugins.errors import UnsupportedFeatureError

    directory = get_platform().config_dir
    pin = _provider(tmp_path, unsupported=case)
    child = case if case.startswith("agent/") else "agent/child"
    source = _consumer(tmp_path, pin, f"sub_agents: [{{import: common, ref: {child}}}]")
    manifest = source / "icode.plugin.yaml"
    manifest.write_text(
        manifest.read_text(encoding="utf-8").replace("components:", "components:\n  shortcut/help: {path: help.md}"),
        encoding="utf-8",
    )
    (source / "help.md").write_text("Help", encoding="utf-8")
    plan, fetched = plan_install(directory, str(source), scope="user")
    assert plan.operation and plan.operation["selected_roots"] == ["shortcut/help"]
    assert any(d.binding == "agent/main" and child in d.message for d in plan.diagnostics)
    assert len(plan.grants_to_issue) == 1
    apply_plan(directory, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    assert resolve_effective_view(directory).shortcuts
    with pytest.raises(UnsupportedFeatureError, match=child):
        plan_enable(directory, "demo/kit", scope="user", selected_roots=("agent/main", "shortcut/help"))


@pytest.mark.parametrize("attached_only", [True, False])
def test_update_drops_unavailable_import_and_marks_the_agent_mount_stale(tmp_path: Path, attached_only: bool) -> None:
    from chrys.service.plugins.bindings import BindingEdit
    from chrys.service.plugins.plan import plan_update

    directory = get_platform().config_dir
    source = _consumer(tmp_path, _provider(tmp_path))
    manifest = source / "icode.plugin.yaml"
    text = manifest.read_text(encoding="utf-8").replace("components:", "components:\n  shortcut/help: {path: help.md}")
    if attached_only:
        text = text.replace("    extensions: [{ref: extension/private}]\n", "")
    manifest.write_text(text, encoding="utf-8")
    (source / "help.md").write_text("Help", encoding="utf-8")
    plan, fetched = plan_install(directory, str(source), scope="user")
    apply_plan(directory, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    edit = BindingEdit(consumer="demo/kit:agent/main", attach=("extensions=extension/private",))
    plan = plan_configure(directory, "demo/kit", scope="user", bindings=edit)
    apply_plan(directory, plan, confirm_digest=plan.plan_digest)
    manifest.write_text(text.replace("ref: file/rules", "ref: exec/tool"), encoding="utf-8")
    update, fetched = plan_update(directory, "demo/kit", scope="user")
    assert update.operation
    expected = {"shortcut/help", "agent/main"} if attached_only else {"shortcut/help"}
    assert set(update.operation["selected_roots"]) == expected
    assert all(
        (grant["component_ref"]["plugin_id"], grant["component_ref"]["component_id"])
        != ("demo/kit", "extension/private")
        for grant in update.grants_to_issue
    )
    assert all(mount["status"] == "stale" for mount in update.operation["choices"]["mounts"].values())
    apply_plan(directory, update, fetched_source=fetched, confirm_digest=update.plan_digest)
    assert resolve_effective_view(directory).shortcuts
    assert "chat:demo/kit:agent/main" in read_catalog(tmp_path).blocked


@pytest.mark.parametrize("disabled", [True, False])
@pytest.mark.parametrize("agent_target", [True, False])
def test_workdir_only_mount_cannot_skip_an_unavailable_import(
    tmp_path: Path, disabled: bool, agent_target: bool
) -> None:
    from chrys.service.plugins.bindings import BindingEdit
    from chrys.service.plugins.plan import plan_rollback, plan_update

    directory = get_platform().config_dir
    source = _consumer(tmp_path, _provider(tmp_path))
    manifest = source / "icode.plugin.yaml"
    text = manifest.read_text(encoding="utf-8").replace("components:", "components:\n  shortcut/help: {path: help.md}")
    text = text.replace("components:", "components:\n  extension/other: {path: check.py, runtime: host, exports: {}}")
    # An explicit requirement wins over the optional flag on its binding.
    text = text.replace("path: agent.yaml", "path: agent.yaml, requires: [extension/private]").replace(
        "extensions: [{ref: extension/private}]", "extensions: [{ref: extension/private, optional: true}]"
    )
    manifest.write_text(text, encoding="utf-8")
    (source / "help.md").write_text("Help", encoding="utf-8")
    plan, fetched = plan_install(directory, str(source), scope="user", selected_roots=("shortcut/help",))
    apply_plan(directory, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    consumer = "demo/kit:agent/main" if agent_target else "Code"
    if agent_target:
        plan = plan_enable(directory, "demo/kit", scope="workdir", primary_cwd=tmp_path, selected_roots=("agent/main",))
        apply_plan(directory, plan, confirm_digest=plan.plan_digest)
    edit = BindingEdit(
        consumer=consumer, attach=("extensions=extension/other" if agent_target else "extensions=extension/private",)
    )
    plan = plan_configure(directory, "demo/kit", scope="workdir", primary_cwd=tmp_path, bindings=edit)
    apply_plan(directory, plan, confirm_digest=plan.plan_digest)
    assert f"chat:{consumer}" in read_catalog(tmp_path).extensions
    if disabled:
        disable = plan_disable(directory, "demo/kit", scope="user")
        apply_plan(directory, disable, confirm_digest=disable.plan_digest)
    manifest.write_text(text.replace("ref: file/rules", "ref: exec/tool"), encoding="utf-8")
    update, fetched = plan_update(directory, "demo/kit", scope="user")
    apply_plan(directory, update, fetched_source=fetched, confirm_digest=update.plan_digest)
    rollback = plan_rollback(directory, "demo/kit", scope="user")
    apply_plan(directory, rollback, confirm_digest=rollback.plan_digest)
    if disabled:
        enable = plan_enable(directory, "demo/kit", scope="user")
        apply_plan(directory, enable, confirm_digest=enable.plan_digest)
    assert not read_catalog(tmp_path).extensions
    enable = plan_enable(directory, "demo/kit", scope="workdir", primary_cwd=tmp_path)
    apply_plan(directory, enable, confirm_digest=enable.plan_digest)
    assert f"chat:{consumer}" in read_catalog(tmp_path).blocked

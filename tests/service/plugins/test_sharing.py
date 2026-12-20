# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Project suggestions and offline plugin transfer must go through local authorization."""

from __future__ import annotations

import io
import json
import shutil
import zipfile
from dataclasses import replace
from typing import TYPE_CHECKING
from unittest.mock import patch

import pytest

from chrys.app.cli import plugin
from chrys.app.parsing import is_plugin_host_command
from chrys.foundation.models.plugins import CanonicalOrigin
from chrys.foundation.platform import get_platform
from chrys.service.plugins import offline, sharing
from chrys.service.plugins.errors import PluginError
from chrys.service.plugins.manifest import load_yaml_strict
from chrys.service.plugins.plan import apply_plan, plan_install
from chrys.service.plugins.resolver import resolve_effective_view
from chrys.service.plugins.sources import fetch_source
from chrys.service.plugins.state import derive_data_domain, load_state
from chrys.service.plugins.store import PluginStore
from tests.support.symlinks import symlink_or_skip

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.service.plugins.sources import FetchedSource

_PID = "acme/kit"
_PROVIDER = "acme/common"
_URL = "https://example.org/common.git"


def _package(root: Path, pid: str, extra: str = "") -> Path:
    package = root / pid.split("/")[1]
    package.mkdir(parents=True)
    (package / "icode.plugin.yaml").write_text(
        f"plugin_api: 1\nid: {pid}\nversion: 1.0.0\n"
        "settings:\n  size: {type: integer, default: 1}\n  name: {type: string, default: private}\n"
        "inputs:\n  token: {type: secret}\ncomponents:\n  shortcut/run: {path: run.md}\n" + extra,
        encoding="utf-8",
    )
    (package / "run.md").write_text("Run checks.\n", encoding="utf-8")
    return package


def _suggest(project: Path, row: str) -> Path:
    path = project / sharing.PROJECT_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"plugins:\n  {_PID}: {{{row}}}\n", encoding="utf-8")
    return path


def _preview(config: Path, project: Path, document: Path | None = None, pid: str = _PID):
    return sharing.plan_import(
        config, pid, scope="workdir", primary_cwd=project, document=document, inputs={}, inactive=False, url=None
    )


def test_project_hint_and_explicit_confirmation_round_trip(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    config = get_platform().config_dir
    project = tmp_path / "project"
    _package(project, _PID)
    path = _suggest(project, "source: kit, settings: {size: 3, name: '1e3'}, select: [shortcut/run]")
    args = ["-C", str(project), "--scope", "workdir", "--json"]
    with (
        patch.object(plugin.headless, "prepare_runtime", autospec=True),
        patch.object(plugin.headless, "configure_logging", autospec=True),
    ):
        assert plugin.main(["list", *args]) == 0
        assert json.loads(capsys.readouterr().out)["project_suggestions"] == sharing.PROJECT_FILE
        assert not load_state(config).persisted
        command = ["import", _PID, *args, "--bind-input", 'token={"env":"PRIVATE_TOKEN"}']
        assert plugin.main(command) == 2
        plan = json.loads(capsys.readouterr().out)["plan"]
        assert not load_state(config).installations
        assert plugin.main([*command, "--confirm", plan["plan_digest"]]) == 0
        assert json.loads(capsys.readouterr().out)["status"] == "applied"
        assert plugin.main(["export", _PID, *args, "--out", str(path), "--setting", "size", "--setting", "name"]) == 0
        assert json.loads(capsys.readouterr().out)["import_order"] == [_PID]
    state = load_state(config)
    key = state.resolve_scope("workdir", project).scope_key
    assert state.activations[key][_PID].choices.inputs == {"token": {"env": "PRIVATE_TOKEN"}}
    shared = path.read_text(encoding="utf-8")
    assert all(s not in shared for s in (str(tmp_path), "PRIVATE_TOKEN", "private", "grant", "domain"))
    clone = tmp_path / "clone"
    shutil.copytree(project, clone)
    other, _ = _preview(config, clone)
    assert other.requires_confirmation and other.target_scope != key
    assert other.operation and other.operation["settings_overrides"] == {"size": 3, "name": "1e3"}
    assert other.operation["choices"]["inputs"] == {}
    (clone / "kit/run.md").write_text("Changed", encoding="utf-8")
    with pytest.raises(PluginError, match="pinned content"):
        _preview(config, clone)


def test_export_preserves_yaml_strings_and_typed_values() -> None:
    row = {
        "source": "1e3",
        "settings": {"-1e2": ["1.5e3", "null", "true", "换行\x85示例\r\n  ", 1.5, None, False]},
    }
    shared = sharing._dump_yaml(_PID, row).decode()
    assert load_yaml_strict(shared) == {"plugins": {_PID: row}}


@pytest.mark.parametrize(
    "row",
    [
        "source: ../kit",
        "source: /kit",
        "source: kit, inputs: {}",
        "source: kit, grants: []",
        "source: kit, settings: {name: /local/path}",
        "source: kit, settings: {bad: true}",
    ],
)
def test_rejects_nonportable_suggestions(tmp_path: Path, row: str) -> None:
    _package(tmp_path, _PID)
    _suggest(tmp_path, row)
    with pytest.raises(PluginError):
        _preview(get_platform().config_dir, tmp_path)


def test_rejects_linked_project_source(tmp_path: Path) -> None:
    package = _package(tmp_path, _PID)
    project = tmp_path / "project"
    _suggest(project, "source: kit")
    symlink_or_skip(project / "kit", package, target_is_directory=True)
    with pytest.raises(PluginError, match="links"):
        _preview(get_platform().config_dir, project)


def test_inactive_import_requires_confirmation_and_rechecks_entity(tmp_path: Path) -> None:
    project = tmp_path / "project"
    _package(project, _PID)
    _suggest(project, "source: kit, inactive: true")
    config = get_platform().config_dir
    plan, fetched = _preview(config, project)
    assert plan.requires_confirmation and not plan.grants_to_issue
    project.rename(tmp_path / "old")
    project.mkdir()
    with pytest.raises(PluginError, match="directory changed"):
        apply_plan(config, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    assert not load_state(config).installations


def test_offline_archive_rechecks_every_member_and_isolates_origins(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config = get_platform().config_dir
    from chrys.service.plugins.runtime import read_catalog

    common = _package(
        tmp_path,
        _PROVIDER,
        "  extension/check: {path: check.py, runtime: host, exports: {runtime: session}}\npublic: [extension/check]\n",
    )
    (common / "check.py").write_text("# Never execute this during import.\n", encoding="utf-8")
    provider = replace(
        fetch_source(str(common)),
        origin=CanonicalOrigin("git", _URL),
        revision="git:" + "a" * 40,
    )
    kit = _package(
        tmp_path,
        _PID,
        "  agent/check: {path: agent.yaml}\n"
        "imports:\n  common:\n"
        f"    plugin_id: {_PROVIDER}\n    origin: {provider.origin.canonical}\n"
        f"    revision: {provider.revision}\n    tree: {provider.tree.tree_sha256}\n"
        "bindings:\n  agent/check:\n    extensions: [{import: common, ref: extension/check}]\n",
    )
    (kit / "agent.yaml").write_text("name: Check\ninstructions: Review.\n", encoding="utf-8")
    root = fetch_source(str(kit))
    for source in (provider, root):
        with patch("chrys.service.plugins.plan.fetch_source", autospec=True, return_value=source):
            plan, fetched = plan_install(config, source.origin.locator, scope="user")
        apply_plan(config, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    archive = tmp_path / "plugins.zip"
    exported = sharing.export_plugin(config, _PID, archive, scope="user", primary_cwd=None, settings=[], offline=True)
    assert exported["import_order"] == [_PROVIDER, _PID]
    with zipfile.ZipFile(archive) as wrapped:
        parts = {name: wrapped.read(name) for name in wrapped.namelist()}
    assert str(tmp_path).encode() not in parts["index.json"]
    assert b"grant" not in parts["index.json"]
    # The user-scope package has the right version but cannot stand in for an offline dependency.
    with pytest.raises(PluginError, match="pinned revision"):
        _preview(config, tmp_path, archive, _PID)
    for pid in (_PROVIDER, _PID):
        preview, selected = _preview(config, tmp_path, archive, pid)
        assert preview.requires_confirmation
        assert selected.origin.carrier == "offline" and selected.origin.locator == exported["transport_sha256"]
        apply_plan(config, preview, fetched_source=selected, confirm_digest=preview.plan_digest)
    state = load_state(config)
    key = state.resolve_scope("workdir", tmp_path).scope_key
    inst = state.installations[key][_PROVIDER]
    assert "bundle_sharing" in state.required_write_capabilities
    assert inst.origin.subdir == provider.origin.canonical
    assert not state.activations[key][_PROVIDER].selected_roots
    consumer = f"chat:{_PID}:agent/check"
    (extension,) = read_catalog(tmp_path).extensions[consumer]
    (online,) = read_catalog(None).extensions[consumer]
    assert extension.origin == inst.origin.canonical
    assert extension.session_key and extension.session_key != online.session_key
    assert extension.partition != online.partition
    assert inst.data_domain != derive_data_domain(_PROVIDER, provider.origin.canonical)
    with patch.object(sharing, "fetch_source", autospec=True, return_value=provider):
        result = sharing.verify_origin(
            config, _PROVIDER, scope="workdir", primary_cwd=tmp_path, source=_URL, subdir=None
        )
        assert result["verified"] == _PROVIDER
    assert state.to_dict() == load_state(config).to_dict()

    with monkeypatch.context() as limits:
        limits.setattr(offline, "MAX_TREE_FILES", 3)
        with pytest.raises(PluginError, match="budget"):
            offline.read_offline(archive.read_bytes(), _PID)
    # Both verified trees exist in cache. A corrupt dependency still invalidates the root.
    parts[f"{_PROVIDER}.zip"] += b"changed"
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as bad:
        for name, payload in parts.items():
            bad.writestr(name, payload)
    with pytest.raises(PluginError, match="transport"):
        offline.read_offline(buffer.getvalue(), _PID)

    (PluginStore(config).verify_tree(inst.tree_sha256) / "check.py").unlink()
    view = resolve_effective_view(config, tmp_path)
    diagnostic = next(d for d in view.diagnostics if d.code == "store_or_manifest_invalid")
    assert diagnostic.blocking_action == "reinstall"
    assert "offline" in diagnostic.message and "plugin update" not in diagnostic.message


@pytest.mark.parametrize("alias", ["plugin", "plugins"])
def test_plugin_sharing_commands_use_host_paths(alias: str) -> None:
    for command in ("import", "export", "verify"):
        assert is_plugin_host_command([alias, command])


def test_portable_remote_export_requires_an_explicit_fetch(tmp_path: Path) -> None:
    config = get_platform().config_dir
    package = replace(
        fetch_source(str(_package(tmp_path, _PID))),
        origin=CanonicalOrigin("git", _URL, "kit"),
        revision="git:" + "b" * 40,
        git_ref="main",
    )
    with patch("chrys.service.plugins.plan.fetch_source", autospec=True, return_value=package):
        plan, fetched = plan_install(config, _URL, scope="user")
    apply_plan(config, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    output = tmp_path / "review.yaml"
    sharing.export_plugin(config, _PID, output, scope="user", primary_cwd=None, settings=[], offline=False)
    assert "main" not in output.read_text(encoding="utf-8")
    with patch.object(sharing, "fetch_source", autospec=True, return_value=package) as fetch:
        with pytest.raises(PluginError, match="exact remote URL"):
            _preview(config, tmp_path, output)
        fetch.assert_not_called()
        imported, _ = sharing.plan_import(
            config,
            _PID,
            scope="workdir",
            primary_cwd=tmp_path,
            document=output,
            inputs={},
            inactive=False,
            url=_URL,
        )
        assert imported.requires_confirmation
        fetch.assert_called_once_with(_URL, carrier="git", ref="b" * 40, subdir="kit")


def _dependent_kit(tmp_path: Path, provider: FetchedSource) -> Path:
    return _package(
        tmp_path,
        _PID,
        "imports:\n  common:\n"
        f"    plugin_id: {_PROVIDER}\n    origin: {json.dumps(provider.origin.canonical)}\n"
        f"    revision: {provider.revision}\n    tree: {provider.tree.tree_sha256}\n",
    )


def test_offline_refuses_machine_specific_dependency_pins(tmp_path: Path) -> None:
    provider = fetch_source(str(_package(tmp_path, _PROVIDER, "public: [shortcut/run]\n")))
    root = fetch_source(str(_dependent_kit(tmp_path, provider)))
    with pytest.raises(PluginError) as rejected:
        offline.pack_offline(_PID, {_PID: root, _PROVIDER: provider}.__getitem__, {})
    assert rejected.value.code == "nonportable_origin"


def test_offline_requires_public_provider(tmp_path: Path) -> None:
    provider = replace(
        fetch_source(str(_package(tmp_path, _PROVIDER))),
        origin=CanonicalOrigin("git", _URL),
        revision="git:" + "a" * 40,
    )
    root = fetch_source(str(_dependent_kit(tmp_path, provider)))
    with pytest.raises(PluginError, match=r"acme/common.*public"):
        offline.pack_offline(_PID, {_PID: root, _PROVIDER: provider}.__getitem__, {})


async def test_session_import_preserves_inactive_selection(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    from chrys.app.plugin_management import Preview, preview_command
    from chrys.app.plugin_summary import PluginSummary
    from chrys.service.plugins.plan import plan_enable

    config = get_platform().config_dir
    _package(tmp_path, _PID, "  shortcut/extra: {path: run.md, default_enabled: false}\n")
    _suggest(tmp_path, "source: kit, select: [shortcut/extra]")
    listing = preview_command(config, tmp_path, ["list"])
    assert isinstance(listing, dict)
    assert "/plugins import" in PluginSummary().result(listing, tmp_path).plain
    preview = preview_command(config, tmp_path, ["import", _PID, "--scope", "workdir", "--inactive"])
    assert isinstance(preview, Preview) and preview.payload["requires_confirmation"]
    assert not preview.payload["grants_to_issue"]
    assert "shortcut/extra" in PluginSummary().preview(preview).plain
    with (
        patch.object(plugin.headless, "prepare_runtime", autospec=True),
        patch.object(plugin.headless, "configure_logging", autospec=True),
    ):
        assert plugin.main(["import", _PID, "--scope", "workdir", "-C", str(tmp_path), "--inactive"]) == 2
    assert "shortcut/extra" in capsys.readouterr().out
    await preview.confirm(config)
    plan = plan_enable(config, _PID, scope="workdir", primary_cwd=tmp_path)
    assert plan.operation and plan.operation["selected_roots"] == ["shortcut/extra"]
    assert len(plan.grants_to_issue) == 1


def test_share_project_subdirectory(tmp_path: Path) -> None:
    config = get_platform().config_dir
    project = tmp_path / "project"
    _package(project, _PID)
    plan, fetched = plan_install(config, str(project), subdir="kit", scope="workdir", primary_cwd=project)
    apply_plan(config, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    sharing.export_plugin(
        config, _PID, project / sharing.PROJECT_FILE, scope="workdir", primary_cwd=project, settings=[], offline=False
    )
    clone = tmp_path / "clone"
    shutil.copytree(project, clone)
    _, imported = _preview(config, clone)
    assert imported.tree.tree_sha256 == fetched.tree.tree_sha256
    assert imported.origin.locator == str(clone / "kit")


def test_project_export_cannot_overwrite_an_installed_provider(tmp_path: Path) -> None:
    config = get_platform().config_dir
    common = _package(tmp_path, _PROVIDER)
    plan, provider = plan_install(config, str(common), scope="user")
    apply_plan(config, plan, fetched_source=provider, confirm_digest=plan.plan_digest)
    kit = _dependent_kit(tmp_path, provider)
    plan, source = plan_install(config, str(kit), scope="workdir", primary_cwd=tmp_path)
    apply_plan(config, plan, fetched_source=source, confirm_digest=plan.plan_digest)

    manifest = common / "icode.plugin.yaml"
    before = manifest.read_bytes()
    with pytest.raises(PluginError, match="outside"):
        sharing.export_plugin(config, _PID, manifest, scope="workdir", primary_cwd=tmp_path, settings=[], offline=False)
    assert manifest.read_bytes() == before


def test_enabling_a_provider_does_not_select_its_default_roots(tmp_path: Path) -> None:
    from chrys.service.plugins.plan import plan_disable, plan_enable

    config = get_platform().config_dir
    _package(tmp_path, _PID, "public: [shortcut/run]\n")
    _suggest(tmp_path, "source: kit, inactive: true, select: []")
    plan, fetched = _preview(config, tmp_path)
    apply_plan(config, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    for action in (plan_enable, plan_disable, plan_enable):
        plan = action(config, _PID, scope="workdir", primary_cwd=tmp_path)
        assert not plan.grants_to_issue
        apply_plan(config, plan, confirm_digest=plan.plan_digest)


def test_provider_update_does_not_opt_into_new_defaults_on_reenable(tmp_path: Path) -> None:
    from chrys.service.plugins.plan import plan_disable, plan_enable, plan_update

    config = get_platform().config_dir
    package = _package(tmp_path, _PID, "public: [shortcut/run]\n")
    manifest = package / "icode.plugin.yaml"
    updated = manifest.read_text(encoding="utf-8")
    manifest.write_text(updated.replace("path: run.md", "path: run.md, default_enabled: false"), encoding="utf-8")
    plan, fetched = plan_install(config, str(package), scope="user")
    apply_plan(config, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    manifest.write_text(updated, encoding="utf-8")
    plan, fetched = plan_update(config, _PID, scope="user")
    apply_plan(config, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    assert plan_enable(config, _PID, scope="user").operation is None
    disable = plan_disable(config, _PID, scope="user")
    apply_plan(config, disable, confirm_digest=disable.plan_digest)
    assert not plan_enable(config, _PID, scope="user").grants_to_issue
    assert plan_enable(config, _PID, scope="user", selected_roots=("shortcut/run",)).grants_to_issue


def test_disabled_provider_losing_last_selection_does_not_enable_another_root(tmp_path: Path) -> None:
    from chrys.service.plugins.plan import plan_disable, plan_enable, plan_update

    config = get_platform().config_dir
    package = _package(tmp_path, _PID, "  shortcut/old: {path: old.md}\npublic: [shortcut/run]\n")
    (package / "old.md").write_text("Old", encoding="utf-8")
    plan, fetched = plan_install(config, str(package), scope="user", selected_roots=("shortcut/old",))
    apply_plan(config, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    disable = plan_disable(config, _PID, scope="user")
    apply_plan(config, disable, confirm_digest=disable.plan_digest)
    manifest = package / "icode.plugin.yaml"
    manifest.write_text(
        manifest.read_text(encoding="utf-8").replace("  shortcut/old: {path: old.md}\n", ""), encoding="utf-8"
    )
    plan, fetched = plan_update(config, _PID, scope="user")
    apply_plan(config, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    assert not plan_enable(config, _PID, scope="user").grants_to_issue

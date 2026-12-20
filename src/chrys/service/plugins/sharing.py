# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Explicit project imports and portable plugin selections. Inputs and grants stay local."""

from __future__ import annotations

import hashlib
import re
from pathlib import Path
from typing import Any

from chrys.foundation.models.plugins import (
    ScopeKind,
    is_valid_git_commit,
    is_valid_sha256,
    validate_plugin_id,
)
from chrys.foundation.platform.files import atomic_write_owner_only_bytes, secure_open_regular_binary
from chrys.service.plugins.errors import PluginError
from chrys.service.plugins.manifest import load_yaml_strict, parse_package_manifest
from chrys.service.plugins.offline import pack_offline, read_offline, remote_origin
from chrys.service.plugins.plan import PlanDocument, plan_fetched_install
from chrys.service.plugins.resolver import compute_effective_settings, select_activation
from chrys.service.plugins.sources import FetchedSource, fetch_source
from chrys.service.plugins.state import InstallationRecord, load_state
from chrys.service.plugins.store import PluginStore, validate_export_path
from chrys.service.plugins.tree import MAX_ARCHIVE_BYTES, build_canonical_tree, validate_relative_member_path

PROJECT_FILE = ".chrys/plugins.yaml"
_MAX_DOCUMENT = 512 * 1024


def _check(condition: object, message: str) -> None:
    if not condition:
        raise PluginError(message, code="invalid_plugin_share")


def _project_path(root: Path, relative: str) -> Path:
    path = root
    for part in validate_relative_member_path(relative):
        path /= part
        _check(not path.is_symlink() and not path.is_junction(), "Project paths cannot contain links.")
    _check(path.resolve().is_relative_to(root), "Expected a path inside the primary directory.")
    return path


def _check_settings(value: Any) -> None:
    """Reject local paths even in structured settings. Secrets must use typed inputs."""
    if isinstance(value, dict):
        for key, item in value.items():
            _check_settings(key)
            _check_settings(item)
    elif isinstance(value, list):
        for item in value:
            _check_settings(item)
    elif isinstance(value, str):
        _check(
            not re.search(r"(?:^|[=\s])(?:[A-Za-z]:|~|file:)?[/\\]", value, re.IGNORECASE),
            "Keep machine-specific paths in local inputs.",
        )


def _installed(installs: dict[str, InstallationRecord], pid: str) -> InstallationRecord:
    inst = installs.get(pid)
    if inst is None:
        raise PluginError(f"Plugin {pid!r} is not installed in this scope.", code="plugin_not_installed")
    return inst


def _dump_yaml(plugin_id: str, row: dict[str, Any]) -> bytes:
    import yaml

    class ProjectDumper(yaml.SafeDumper):
        """Keep the project scalar rules local to this export."""

    def represent_text(dumper: yaml.SafeDumper, value: str) -> yaml.ScalarNode:
        # The strict reader recognizes JSON exponents such as 1e3. Escape line breaks to avoid YAML folding.
        style = '"' if re.search(r"^[-0-9]|[\r\n\x85\u2028\u2029]", value) else None
        return dumper.represent_scalar("tag:yaml.org,2002:str", value, style=style)

    ProjectDumper.add_representer(str, represent_text)
    return yaml.dump({"plugins": {plugin_id: row}}, Dumper=ProjectDumper, allow_unicode=True, sort_keys=False).encode()


def export_plugin(
    config_dir: Path,
    plugin_id: str,
    output: Path,
    *,
    scope: ScopeKind,
    primary_cwd: Path | None,
    settings: list[str],
    offline: bool,
) -> dict[str, Any]:
    """Export an installation, omitting implicit defaults, machine bindings and authorization records."""
    state = load_state(config_dir)
    target = state.resolve_scope(scope, primary_cwd)
    key = target.scope_key
    root = _installed(state.installations.get(key, {}), plugin_id)
    store = PluginStore(config_dir)

    def load(pid: str) -> FetchedSource:
        inst = root if pid == plugin_id else select_activation(state, key, pid)[0]
        if inst is None:
            raise PluginError(f"Install the pinned dependency {pid!r} before export.", code="plugin_not_installed")
        _, files = store.read_verified_tree(inst.tree_sha256)
        manifest = parse_package_manifest(files)
        tree = build_canonical_tree(files, manifest.executable_files)
        _check(manifest.plugin_id == pid and tree.tree_sha256 == inst.tree_sha256, "Installation content mismatch.")
        return FetchedSource(inst.origin, inst.revision, tree, manifest)

    package = load(plugin_id)
    act = state.activations.get(key, {}).get(plugin_id)
    effective = compute_effective_settings(package.manifest, act.settings_overrides if act else None)
    _check(all(name in effective for name in settings), "Select only declared settings with values.")
    values = {name: effective[name] for name in settings}
    _check_settings(values)
    options = {
        "settings": values,
        "select": [cid for cid in act.selected_roots if cid not in act.excluded_roots] if act else [],
        "inactive": not (act and act.enabled),
    }
    if not options["select"] and not (act and (act.enabled or act.explicit_empty_selection)):
        # A newly registered, inactive package has no selection yet.
        del options["select"]
    if offline:
        _check(output.suffix.lower() == ".zip", "Choose a .zip filename for offline export.")
        payload, order = pack_offline(plugin_id, lambda pid: package if pid == plugin_id else load(pid), options)
    else:
        _check(output.suffix.lower() in (".yaml", ".yml"), "Choose a YAML filename.")
        origin = root.origin
        if origin.carrier in ("dir", "zip"):
            path = Path(origin.locator)
            subdir = origin.subdir
            if origin.carrier == "dir" and subdir:
                path /= subdir
                subdir = ""
            _check(
                scope == "workdir" and path.is_relative_to(target.primary_cwd),
                "Use --offline for local sources outside the project.",
            )
            relative = path.relative_to(target.primary_cwd).as_posix()
            _project_path(Path(target.primary_cwd), relative)
            source = {"source": relative, "subdir": subdir}
        else:
            source = {"origin": remote_origin(origin.to_dict()).to_dict()}
        row = {**source, **options, "revision": root.revision, "tree": root.tree_sha256}
        payload = _dump_yaml(plugin_id, row)
        _check(len(payload) <= _MAX_DOCUMENT, "Project document too large.")
        order = [plugin_id]
    validate_export_path(config_dir, output, *state.installed_origins(key))
    _check(state.scope_is_live(target), "The export scope has changed.")
    atomic_write_owner_only_bytes(output, payload)
    return {"output": str(output), "import_order": order, "transport_sha256": hashlib.sha256(payload).hexdigest()}


def _read_yaml(raw: bytes, pid: str, root: Path | None, url: str | None) -> tuple[FetchedSource, dict[str, Any]]:
    doc = load_yaml_strict(raw.decode("utf-8"), source_label=PROJECT_FILE)
    _check(
        isinstance(doc, dict) and set(doc) == {"plugins"} and isinstance(doc["plugins"], dict),
        "Expected a plugins mapping.",
    )
    row = doc["plugins"].get(pid)
    _check(isinstance(row, dict), f"No entry for {pid!r}.")
    _check(
        row.keys() <= {"source", "subdir", "origin", "revision", "tree", "select", "settings", "inactive"},
        "Unsupported project option. Bind inputs locally.",
    )
    options = dict(row)
    revision = options.pop("revision", None)
    tree = options.pop("tree", None)
    if "source" in options:
        if root is None or url is not None:
            raise PluginError("Relative sources require --scope workdir without --source.", code="invalid_plugin_share")
        relative = options.pop("source")
        path = _project_path(root, relative)
        subdir = options.pop("subdir", "")
        _check(isinstance(subdir, str), "Expected a string subdirectory.")
        source = fetch_source(str(path), carrier="dir" if path.is_dir() else "zip", subdir=subdir or None)
        _check(Path(source.origin.locator) == _project_path(root, relative), "Project source changed during import.")
    else:
        origin = remote_origin(options.pop("origin", None))
        _check(url == origin.locator, "Supply the exact remote URL with --source to authorize fetching.")
        _check(isinstance(tree, str) and is_valid_sha256(tree), "Expected a pinned tree.")
        prefix, _, digest = str(revision).partition(":")
        if origin.carrier == "git":
            _check(prefix == "git" and is_valid_git_commit(digest), "Expected a pinned commit.")
            ref = digest
        else:
            _check(prefix == "sha256" and is_valid_sha256(digest), "Expected a pinned ZIP digest.")
            ref = None
        source = fetch_source(origin.locator, carrier=origin.carrier, ref=ref, subdir=origin.subdir or None)
        _check(source.origin == origin, "Remote origin changed during import.")
    _check(
        source.manifest.plugin_id == pid
        and (revision is None or source.revision == revision)
        and (tree is None or source.tree.tree_sha256 == tree),
        "Plugin identity or pinned content changed.",
    )
    return source, options


def plan_import(
    config_dir: Path,
    plugin_id: str,
    *,
    scope: ScopeKind,
    primary_cwd: Path | None,
    document: Path | None,
    inputs: dict[str, Any],
    inactive: bool,
    url: str | None,
) -> tuple[PlanDocument, FetchedSource]:
    """Select one shared entry. Every invocation must be authorized in this local generation."""
    try:
        validate_plugin_id(plugin_id)
    except ValueError as exc:
        raise PluginError(str(exc), code="invalid_plugin_share") from exc
    target = load_state(config_dir).resolve_scope(scope, primary_cwd)
    root = Path(target.primary_cwd) if scope == "workdir" else None
    if document is None:
        if root is None or url is not None:
            raise PluginError("Import project suggestions in workdir scope only.", code="invalid_plugin_share")
        document = _project_path(root, PROJECT_FILE)
    archive = document.suffix.lower() == ".zip"
    limit = MAX_ARCHIVE_BYTES if archive else _MAX_DOCUMENT
    try:
        with secure_open_regular_binary(document) as stream:
            raw = stream.read(limit + 1)
    except OSError as exc:
        raise PluginError(f"Cannot read the import document: {exc}", code="invalid_plugin_share") from exc
    _check(len(raw) <= limit, "Import document too large.")
    if archive:
        _check(url is None, "Offline import does not take a remote source.")
        source, options = read_offline(raw, plugin_id)
    else:
        source, options = _read_yaml(raw, plugin_id, root, url)
    _check(options.keys() <= {"select", "settings", "inactive"}, "Only select, inactive and settings can be shared.")
    _check(type(options.get("inactive", False)) is bool, "Expected a boolean inactive flag.")
    inactive = inactive or options.get("inactive", False)
    selected = options.get("select")
    _check(
        selected is None or (isinstance(selected, list) and all(isinstance(s, str) for s in selected)),
        "Expected a list of component IDs.",
    )
    settings = options.get("settings", {})
    _check(isinstance(settings, dict), "Expected a settings mapping.")
    _check_settings(settings)
    plan, fetched = plan_fetched_install(
        config_dir,
        source,
        scope=scope,
        primary_cwd=primary_cwd,
        selected_roots=tuple(selected) if selected is not None else None,
        inactive=inactive,
        imported=True,
        settings=settings,
        inputs=inputs,
    )
    _check(target == plan.scope_entity, "The primary directory changed during import.")
    return plan, fetched


def verify_origin(
    config_dir: Path,
    plugin_id: str,
    *,
    scope: ScopeKind,
    primary_cwd: Path | None,
    source: str,
    subdir: str | None,
) -> dict[str, Any]:
    """Independently fetch a claimed origin without rewriting grants, data or pins."""
    state = load_state(config_dir)
    key = state.resolve_scope(scope, primary_cwd).scope_key
    inst = _installed(state.installations.get(key, {}), plugin_id)
    _check(inst.origin.carrier == "offline" and inst.origin.subdir, "No remote origin to verify.")
    PluginStore(config_dir).verify_tree(inst.tree_sha256)
    git = inst.revision.startswith("git:")
    origin = remote_origin({"carrier": "git" if git else "https", "locator": source, "subdir": subdir or ""})
    _check(origin.canonical == inst.origin.subdir, "Source does not match the claimed origin.")
    fetched = fetch_source(source, carrier=origin.carrier, ref=inst.revision[4:] if git else None, subdir=subdir)
    _check(
        fetched.manifest.plugin_id == plugin_id
        and fetched.origin == origin
        and fetched.revision == inst.revision
        and fetched.tree.tree_sha256 == inst.tree_sha256,
        "Fetched package does not match the offline installation.",
    )
    return {"verified": plugin_id, "origin": origin.canonical, "revision": inst.revision, "tree": inst.tree_sha256}

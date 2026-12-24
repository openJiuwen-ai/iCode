# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Link an activation to explicitly enabled, pinned providers in the same effective view."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from chrys.foundation.models.plugins import USER_SCOPE_KEY, CanonicalOrigin
from chrys.service.plugins.errors import ManifestError, PlanError
from chrys.service.plugins.manifest import PluginManifest, parse_package_manifest

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.service.mutations.restore_view import RollbackFiles
    from chrys.service.plugins.state import InstallationRecord, PluginState
    from chrys.service.plugins.store import PluginStore


@dataclass(frozen=True, slots=True)
class Provider:
    manifest: PluginManifest
    installation: InstallationRecord
    root: Path
    settings: dict[str, Any]
    inputs: dict[str, Any]
    authorization: dict[str, Any]

    @property
    def origin(self) -> str:
        return self.installation.origin.canonical


def linked_provider(
    manifest: PluginManifest, entry: dict[str, Any], providers: dict[str, Provider] | None
) -> Provider | None:
    if "import" not in entry:
        return None
    spec = manifest.imports[entry["import"]]
    provider = (providers or {}).get(spec.plugin_id)
    if not provider or entry["ref"] not in provider.manifest.public:
        raise ManifestError(f"{spec.plugin_id} does not export {entry['ref']!r}.", code="private_component")
    return provider


def resolve_imports(
    manifest: PluginManifest,
    state: PluginState,
    store: PluginStore,
    scope: str,
    *,
    distribution: str = "",
    rollback: RollbackFiles | None = None,
) -> dict[str, Provider]:
    """Verify the closure once. A private edge uses its owner's imports and configuration."""
    from chrys.service.plugins.bindings import effective_inputs
    from chrys.service.plugins.resolver import ActivationVerifier, compute_effective_settings, select_activation

    if not manifest.imports:
        return {}
    verifier = ActivationVerifier(state, store)
    providers: dict[str, Provider] = {}
    visiting: set[str] = set()

    def visit(owner: PluginManifest) -> None:
        visiting.add(owner.plugin_id)
        for spec in owner.imports.values():
            pid = spec.plugin_id
            if pid in visiting:
                raise ManifestError(f"Cyclic plugin import via {pid}.", code="dependency_cycle")
            inst, act = select_activation(state, scope, pid)
            # Archive claims never resolve to an independently installed package.
            expected = CanonicalOrigin("offline", distribution, spec.origin).canonical if distribution else spec.origin
            if not inst or (inst.origin.canonical, inst.revision, inst.tree_sha256) != (
                expected,
                spec.revision,
                spec.tree,
            ):
                raise PlanError(
                    f"Install the pinned revision of {pid} before enabling {manifest.plugin_id}.",
                    code="import_mismatch",
                )
            if pid in providers:
                continue
            if len(visiting) >= 32 or len(providers) >= 128:
                raise ManifestError("Plugin import graph is too large.")
            if not act or not act.enabled or act.masked:
                raise PlanError(f"Enable provider {pid} first.", code="import_disabled")
            parent = None
            if act.scope_key != inst.scope_key:
                parent = state.activations.get(USER_SCOPE_KEY, {}).get(pid)
                if not act.inherits_from(inst, parent):
                    raise PlanError(f"Reconfirm provider {pid} in this workdir.", code="authorization_stale")
            root, files = store.read_verified_tree(inst.tree_sha256)
            package = parse_package_manifest(files)
            package.check_host_features()
            settings = compute_effective_settings(
                package, parent.settings_overrides if parent else None, act.settings_overrides
            )
            if package.plugin_id != pid or not verifier.is_authorized(inst, act, settings):
                raise PlanError(f"Reconfirm provider {pid}.", code="authorization_stale")
            inputs = effective_inputs(package, *((parent.choices,) if parent else ()), act.choices)
            authorization = {
                "origin": inst.origin.canonical,
                "revision": inst.revision,
                "tree": inst.tree_sha256,
                "scope": act.scope_key,
                "generation": act.activation_generation,
                "config": act.config_digest,
            }
            providers[pid] = Provider(package, inst, root, settings, inputs, authorization)
            visit(package)
            if act.has_bindings:
                graph = store.get_blob(act.config_digest)["bindings"]
                _check_pins(package, graph, providers, rollback)
        visiting.remove(owner.plugin_id)

    visit(manifest)
    return providers


def resource_bindings(package: PluginManifest, cid: str, providers: dict[str, Provider]) -> dict[str, dict[str, str]]:
    """Only declared resources cross the author API, never arbitrary filesystem paths."""
    comp = package.components[cid]
    entries = {ref: {"ref": ref} for ref in comp.requires if ref in package.resources}
    entries.update(package.bindings.get(cid, {}).get("resources", {}))
    result = {}
    for name, entry in entries.items():
        provider = linked_provider(package, entry, providers)
        owner = provider.manifest if provider else package
        ref = entry["ref"]
        resource = owner.resources.get(ref)
        if resource is None or not resource.is_known_kind:
            raise ManifestError(f"Unavailable resource {ref!r} for {cid}.")
        if not resource.path:
            raise ManifestError(f"No unique executable for {ref!r} on this platform.", code="unsupported_component")
        result[name] = {"plugin_id": owner.plugin_id, "ref": ref, "path": resource.path}
    return result


def verify_graph(
    manifest: PluginManifest,
    state: PluginState,
    store: PluginStore,
    scope: str,
    graph: dict[str, Any],
    *,
    files: RollbackFiles | None = None,
) -> dict[str, Provider]:
    providers = resolve_imports(
        manifest, state, store, scope, distribution=graph.get("distribution", ""), rollback=files
    )
    _check_pins(manifest, graph, providers, files)
    return providers


def _check_pins(
    manifest: PluginManifest, graph: dict[str, Any], providers: dict[str, Provider], files: RollbackFiles | None
) -> None:
    from chrys.service.plugins.bindings import recheck_bindings

    recheck_bindings(manifest, graph, files=files)
    for node in graph.get("nodes", ()):
        for res in node.get("resources", {}).values():
            owner = providers[res["plugin_id"]].manifest if res["plugin_id"] != manifest.plugin_id else manifest
            if owner.resources[res["ref"]].path != res["path"]:
                raise PlanError(f"Resource {res['ref']} changed. Reconfirm {manifest.plugin_id}.")
        if hook := node.get("hook"):
            ref = (manifest.bindings.get(node["component"], {}).get("run.path") or {}).get("ref")
            if ref and manifest.resources[ref].path != hook["script"]["path"]:
                raise PlanError(f"Hook resource {ref} changed. Reconfirm {manifest.plugin_id}.")
    for pid, pinned in graph.get("providers", {}).items():
        provider = providers.get(pid)
        if (
            provider is None
            or pinned.get("authorization") != provider.authorization
            or any(provider.inputs.get(key) != value for key, value in pinned.get("inputs", {}).items())
        ):
            raise PlanError(f"Provider {pid} changed. Reconfirm {manifest.plugin_id}.", code="authorization_stale")
        recheck_bindings(provider.manifest, pinned, files=files)

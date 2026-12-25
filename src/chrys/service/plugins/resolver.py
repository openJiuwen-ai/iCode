# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Resolve managed skills and shortcuts for the selected scope."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

from chrys.foundation import guard
from chrys.foundation.branding import APP_COMMAND
from chrys.foundation.models.plugins import (
    USER_SCOPE_KEY,
    BindingRef,
    ComponentRef,
    ConsumerPath,
    ManagedComponentPin,
    PluginDiagnostic,
    canonical_sha256,
)
from chrys.service.plugins.composition import Provider, verify_graph
from chrys.service.plugins.errors import ManifestError, PlanError, StateError, StoreCorruptionError
from chrys.service.plugins.manifest import (
    PluginManifest,
    component_support_problem,
    parse_package_manifest,
)
from chrys.service.plugins.state import (
    ActivationRecord,
    GrantRecord,
    InstallationRecord,
    PluginState,
    load_state,
    state_lock,
)
from chrys.service.plugins.store import PluginStore
from chrys.service.skills.loader import (
    DEFAULT_RESOURCE_EXTENSIONS,
    DEFAULT_SEARCH_DEPTH,
    SKILL_FILE_NAME,
    DisableModelInvocation,
)

if TYPE_CHECKING:
    from chrys.foundation.events.types import RuntimeExtensionDetails
    from chrys.service.mutations.restore_view import RollbackFiles
    from chrys.service.plugins.runtime import Admission


@dataclass(frozen=True, slots=True)
class ManagedSkillEntry:
    """A verified text skill with an active grant."""

    skill_name: str
    description: str
    resources: tuple[tuple[str, bytes], ...] = field(repr=False)
    content: str
    pin: ManagedComponentPin
    alias: str = ""
    disable_model_invocation: DisableModelInvocation = False


@dataclass(frozen=True, slots=True)
class ManagedShortcutEntry:
    """A verified text shortcut with an active grant."""

    alias: str
    shortcut_path: Path
    description: str
    content: str
    pin: ManagedComponentPin
    uses: tuple[tuple[str, str, tuple[str, ...]], ...] = ()


def missing_shortcut_tools(
    uses: tuple[tuple[str, str, tuple[str, ...]], ...], extensions: dict[str, RuntimeExtensionDetails]
) -> tuple[str, ...]:
    missing = []
    for route, instance, required in uses:
        matches = [
            value
            for name, value in extensions.items()
            if value.binding_id and value.instance_id == instance and name == f"{route}@{value.binding_id}"
        ]
        available = matches[0].tools if len(matches) == 1 else ()
        missing.extend(tool for tool in required if tool not in available)
    return tuple(missing)


@dataclass(frozen=True, slots=True)
class EffectivePluginStatus:
    """Resolved status of one installed or inherited plugin in the target scope."""

    plugin_id: str
    effective_scope: str
    auth_scope: str
    installation: InstallationRecord
    activation: ActivationRecord | None
    status: str  # active | inactive | masked | blocked | corrupted
    payload_dir: Path = field(default_factory=Path, repr=False)
    active_grants: tuple[GrantRecord, ...] = ()
    effective_settings: dict[str, Any] = field(default_factory=dict)
    bindings: dict[str, Any] = field(default_factory=dict)
    manifest: PluginManifest | None = field(default=None, repr=False)
    binding_grants: tuple[GrantRecord, ...] = ()
    providers: dict[str, Provider] = field(default_factory=dict, repr=False)
    inherited_consumers: tuple[str, ...] = ()
    diagnostics: tuple[PluginDiagnostic, ...] = ()

    @property
    def active_roots(self) -> tuple[str, ...]:
        return tuple(grant.component_ref.component_id for grant in self.active_grants)


@dataclass(frozen=True, slots=True)
class ResolvedPluginView:
    """Read-only resolved effective view for a scope (never mutates state or runs package code)."""

    execution_scope: str
    workdir_scope_key: str | None
    state_generation: str
    state_revision: int
    plugins: tuple[EffectivePluginStatus, ...] = ()
    skills: tuple[ManagedSkillEntry, ...] = ()
    shortcuts: tuple[ManagedShortcutEntry, ...] = ()
    diagnostics: tuple[PluginDiagnostic, ...] = ()


def compute_effective_settings(
    manifest: PluginManifest,
    user_overrides: dict[str, Any] | None = None,
    workdir_overrides: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute effective settings: ``default -> user -> workdir`` (skipping user if independent)."""
    effective = {key: schema["default"] for key, schema in manifest.settings.items() if "default" in schema}
    for layer in (user_overrides, workdir_overrides):
        if not layer:
            continue
        for key, value in layer.items():
            manifest.validate_setting(key, value)
            effective[key] = value
    return effective


def settings_snapshot(plugin_id: str, scope: str, settings: dict[str, Any]) -> dict[str, Any]:
    """Canonical configuration shared by previews, grants and the runtime."""
    return {"v": 1, "plugin_id": plugin_id, "scope": scope, "settings": settings}


def _verify_settings(store: PluginStore, act: ActivationRecord, settings: dict[str, Any]) -> dict[str, Any]:
    expected = settings_snapshot(act.plugin_id, act.scope_key, settings)
    blob = store.get_blob(act.config_digest)
    if act.has_bindings:
        expected["bindings"] = blob.get("bindings")
        if not isinstance(expected["bindings"], dict):
            raise StoreCorruptionError("Missing activation bindings.")
    if act.config_digest != act.config_blob_sha256 or canonical_sha256(expected) != act.config_digest:
        raise StoreCorruptionError("Activation does not match its effective settings.")
    return blob.get("bindings", {})


class ActivationVerifier:
    """Index grants once for a single read of the state, including multi-directory plans."""

    def __init__(self, state: PluginState, store: PluginStore) -> None:
        self._generation = state.generation
        self._store = store
        self._grants: dict[tuple[str, str], list[GrantRecord]] = {}
        for grant in state.grants.values():
            self._grants.setdefault((grant.auth_scope, grant.plugin_id), []).append(grant)

    def matching_grants(self, inst: InstallationRecord, act: ActivationRecord) -> dict[ConsumerPath, GrantRecord]:
        """Match complete grant identities within the relevant scope and plugin."""
        origin = inst.origin.canonical
        matches: dict[ConsumerPath, GrantRecord] = {}
        for grant in self._grants.get((act.scope_key, inst.plugin_id), ()):
            cid = grant.component_ref.component_id
            ref = (
                grant.consumer_path.hops[-1].provider_ref
                if grant.consumer_path.hops
                else ComponentRef(inst.plugin_id, origin, cid)
            )
            if (
                grant.origin == origin
                and grant.revision == inst.revision
                and grant.tree_sha256 == inst.tree_sha256
                and grant.activation_generation == act.activation_generation
                and grant.state_generation == self._generation
                and grant.config_digest == grant.config_blob_sha256 == act.config_digest
                and grant.component_ref == ref
                and (ref.plugin_id != inst.plugin_id or ref.origin == origin)
                and (
                    grant.consumer_path.hops
                    or grant.consumer_path == ConsumerPath(root=f"discovery:{ref.qualified_route}")
                )
            ):
                matches.setdefault(grant.consumer_path, grant)
        return matches

    def is_authorized(self, inst: InstallationRecord, act: ActivationRecord, settings: dict[str, Any]) -> bool:
        """Only a fully authorized activation can be reused unchanged."""
        if (
            not act.enabled
            or act.masked
            or not (act.selected_roots or act.has_bindings)
            or set(act.selected_roots).intersection(act.excluded_roots)
        ):
            return False
        try:
            graph = _verify_settings(self._store, act, settings)
        except StoreCorruptionError, ValueError:
            return False
        paths = {ConsumerPath(f"discovery:{inst.plugin_id}:{cid}") for cid in act.selected_roots}
        paths.update(ConsumerPath.from_dict(node["path"]) for node in graph.get("nodes", []))
        # A stale attachment blocks its consumer but grants no access.
        return bool(paths or graph.get("mounts") or graph.get("public")) and paths.issubset(
            self.matching_grants(inst, act)
        )


def overrides_user_activation(state: PluginState, scope: str, plugin_id: str) -> bool:
    """Would an enabled user activation be shadowed in this directory?"""
    override = state.activations.get(scope, {}).get(plugin_id)
    return bool(
        override
        and (
            override.masked
            or override.enabled
            or (override.choices.hidden and plugin_id not in state.installations.get(scope, {}))
        )
    )


def select_activation(
    state: PluginState, scope: str, plugin_id: str
) -> tuple[InstallationRecord | None, ActivationRecord | None]:
    """Resolve masks, local installations and inherited overrides before checking grants."""
    user = state.installations.get(USER_SCOPE_KEY, {}).get(plugin_id)
    parent = state.activations.get(USER_SCOPE_KEY, {}).get(plugin_id)
    if scope == USER_SCOPE_KEY:
        return user, parent
    local = state.installations.get(scope, {}).get(plugin_id)
    override = state.activations.get(scope, {}).get(plugin_id)
    if overrides_user_activation(state, scope, plugin_id):
        return local or user, override
    # A dormant installation does not shadow an active user plugin.
    if local and not (user and parent and parent.enabled and not parent.masked):
        return local, override
    return user, parent


def has_workdir_provider(state: PluginState, scope: str, graph: dict[str, Any]) -> bool:
    """A directory-selected provider needs a directory grant even when the roots follow the user."""
    if scope != USER_SCOPE_KEY:
        for pid in graph.get("providers", {}):
            _, act = select_activation(state, scope, pid)
            if act and act.scope_key == scope:
                return True
    return False


def select_mount_source(local: ActivationRecord | None, parent: ActivationRecord | None) -> ActivationRecord | None:
    """Pending inputs, settings and hidden mounts do not replace the parent's selected roots."""
    if not parent or not parent.enabled or parent.masked:
        return local
    if local and (local.enabled or local.masked or local.has_local_selection or local.choices.mounts):
        return local
    return parent


def _component_pin(scope: str, inst: InstallationRecord, grant: GrantRecord, data_format: str) -> ManagedComponentPin:
    return ManagedComponentPin(
        execution_scope=scope,
        auth_scope=grant.auth_scope,
        component_ref=grant.component_ref,
        binding_ref=BindingRef(execution_scope=scope, consumer_path=grant.consumer_path),
        revision=grant.revision,
        tree_sha256=grant.tree_sha256,
        grant_id=grant.grant_id,
        activation_generation=grant.activation_generation,
        state_generation=grant.state_generation,
        config_digest=grant.config_digest,
        config_blob_sha256=grant.config_blob_sha256,
        data_domain=inst.data_domain,
        data_format=data_format,
    )


def _skill_resources(files: dict[str, bytes], prefix: str) -> tuple[tuple[str, bytes], ...]:
    """Keep immutable bytes from this snapshot, ordered by package-relative name."""
    resources = []
    for path, data in files.items():
        if not path.startswith(prefix):
            continue
        name = path[len(prefix) :]
        if name.count("/") >= DEFAULT_SEARCH_DEPTH:
            continue
        file = Path(name)
        if file.name.upper() != SKILL_FILE_NAME.upper() and file.suffix.lower() in DEFAULT_RESOURCE_EXTENSIONS:
            resources.append((name, data))
    return tuple(sorted(resources))


def resolve_effective_view(
    config_dir: Path, primary_cwd: str | Path | None = None, *, kind: Literal["skill", "shortcut"] | None = None
) -> ResolvedPluginView:
    """Build the runtime view only for a live directory or an explicit user context."""
    state = load_state(config_dir)
    scope = state.resolve_scope("workdir" if primary_cwd is not None else "user", primary_cwd)
    return resolve_scope_view(
        config_dir,
        state,
        scope.scope_key,
        include=None if kind is None else lambda _pid, root: root.startswith(f"{kind}/"),
        load_resources=True,
    )


def resolve_scope_view(
    config_dir: Path,
    state: PluginState,
    execution_scope: str,
    *,
    only_plugin: str | None = None,
    include: Callable[[str, str], bool] | None = None,
    load_resources: bool = False,
    bindings_only: bool = False,
    include_manifests: bool = False,
    rollback_files: RollbackFiles | None = None,
) -> ResolvedPluginView:
    """Verify selected packages. Only a runtime build needs to retain the resource bytes."""
    store = PluginStore(config_dir)
    verifier = ActivationVerifier(state, store)
    wd_key = None if execution_scope == USER_SCOPE_KEY else execution_scope
    diagnostics: list[PluginDiagnostic] = []
    plugin_ids = (
        {only_plugin}
        if only_plugin is not None
        else state.installations.get(USER_SCOPE_KEY, {}).keys() | state.installations.get(execution_scope, {}).keys()
    )
    statuses: list[EffectivePluginStatus] = []
    skills: list[ManagedSkillEntry] = []
    shortcuts: list[ManagedShortcutEntry] = []

    for plugin_id in sorted(plugin_ids):
        inst, act = select_activation(state, execution_scope, plugin_id)
        if inst is None:
            continue
        roots = act.selected_roots if act else ()
        if include is not None:
            roots = tuple(root for root in roots if include(plugin_id, root))
            if not roots:
                continue
        auth_scope = act.scope_key if act else inst.scope_key
        status = EffectivePluginStatus(
            plugin_id=plugin_id,
            effective_scope=execution_scope,
            auth_scope=auth_scope,
            installation=inst,
            activation=act,
            status="masked" if act and act.masked else "inactive",
        )
        if act is None or act.masked:
            if not bindings_only:
                statuses.append(status)
            continue
        parent = state.activations.get(USER_SCOPE_KEY, {}).get(plugin_id) if inst.scope_key != auth_scope else None
        # Mount IDs include the origin. A replacement contributes new consumers only while enabled.
        same_origin = act.inherited_origin == inst.origin.canonical
        if parent and (parent.enabled or same_origin):
            inherited = [
                record["consumer"] for key, record in parent.choices.mounts.items() if key not in act.choices.hidden
            ]
            # Reconfirmation discards local root selections from the previous source.
            inherit_roots = not same_origin or not act.has_local_selection
            if inherit_roots and parent.enabled and any(root.startswith("hook/") for root in parent.selected_roots):
                inherited.append("*")
            status = replace(status, inherited_consumers=tuple(inherited))
        # Hiding the last mount leaves no grant. New visible attachments or roots need confirmation.
        if not act.enabled and not (
            parent and parent.enabled and (parent.selected_roots or status.inherited_consumers)
        ):
            if not bindings_only:
                statuses.append(replace(status, status="masked") if act.choices.hidden else status)
            continue
        if inst.scope_key != auth_scope and (not act.enabled or not act.inherits_from(inst, parent)):
            message = (
                f"User activation changed for {plugin_id}. Confirm it here with {APP_COMMAND} plugin enable {plugin_id} --scope workdir."
                if parent and parent.enabled and not parent.masked
                else f"{plugin_id} is disabled globally. To remove saved bindings without enabling it, "
                f"run {APP_COMMAND} plugin disable {plugin_id} --scope workdir first."
            )
            diag = PluginDiagnostic(
                code="inherited_generation_stale",
                stage="resolve",
                message=message,
                scope=auth_scope,
                blocking_action="reconfirm",
            )
            diagnostics.append(diag)
            statuses.append(replace(status, status="blocked", diagnostics=(diag,)))
            continue

        # A stale text-only override can also block a newly inherited server.
        if bindings_only and not act.has_bindings:
            continue

        # The installation owns the tree. A workdir can own a separate settings snapshot.
        repair, repair_scope = "update", inst.scope_key
        try:
            payload_dir, files = store.read_verified_tree(inst.tree_sha256)
            manifest = parse_package_manifest(
                files, roots=None if act.has_bindings or include_manifests else frozenset(roots)
            )
            if manifest.plugin_id != plugin_id:
                raise StoreCorruptionError("The installed manifest does not match the selected plugin.")

            manifest.check_host_features()
            repair, repair_scope = "enable", auth_scope
            effective_settings = compute_effective_settings(
                manifest,
                user_overrides=parent.settings_overrides if parent else None,
                workdir_overrides=act.settings_overrides,
            )
            graph = _verify_settings(store, act, effective_settings)
            grants = verifier.matching_grants(inst, act)
            providers = {}
            bound = []
            if graph:
                if has_workdir_provider(state, execution_scope, graph):
                    repair_scope = execution_scope
                providers = verify_graph(manifest, state, store, execution_scope, graph, files=rollback_files)
                for node in graph["nodes"]:
                    grant = grants.get(ConsumerPath.from_dict(node["path"]))
                    if grant is None or grant.component_ref.component_id != node["component"]:
                        raise PlanError("The component binding needs a new grant.")
                    provider = providers.get(grant.component_ref.plugin_id)
                    owner = provider.manifest if provider else manifest
                    if problem := component_support_problem(owner, owner.components[node["component"]]):
                        raise PlanError(problem)
                    if include is None:
                        bound.append(grant)
        except (StoreCorruptionError, ManifestError, PlanError, OSError, ValueError) as exc:
            layer = "user" if repair_scope == USER_SCOPE_KEY else "workdir"
            if repair == "update" and inst.origin.carrier == "offline":
                repair = "reinstall"
                hint = f"Uninstall {plugin_id} in the {layer} scope and import it again from the offline archive."
            else:
                hint = f"Try 'icode plugin {repair} {plugin_id} --scope {layer}'."
            diag = PluginDiagnostic(
                code="settings_snapshot_invalid" if repair == "enable" else "store_or_manifest_invalid",
                stage="resolve",
                message=f"Cannot verify {plugin_id}: {exc} {hint}",
                scope=repair_scope,
                blocking_action=repair,
            )
            diagnostics.append(diag)
            statuses.append(replace(status, status="corrupted", diagnostics=(diag,)))
            continue

        plugin_diags: list[PluginDiagnostic] = []
        active_grants: list[GrantRecord] = []
        for root_id in roots:
            if root_id in act.excluded_roots:
                continue
            comp = manifest.components.get(root_id)
            if comp is None:
                resource = manifest.resources.get(root_id)
                if resource and resource.selectable and resource.path:
                    grant = grants.get(ConsumerPath(f"discovery:{plugin_id}:{root_id}"))
                    if grant:
                        active_grants.append(grant)
                continue
            problem = component_support_problem(manifest, comp)
            if problem is not None:
                plugin_diags.append(
                    PluginDiagnostic(
                        code="unsupported_component",
                        stage="resolve",
                        message=problem,
                        scope=auth_scope,
                        binding=root_id,
                    )
                )
                continue
            grant = grants.get(ConsumerPath(f"discovery:{plugin_id}:{root_id}"))
            if grant is None:
                plugin_diags.append(
                    PluginDiagnostic(
                        code="missing_or_revoked_grant",
                        stage="resolve",
                        message=f"Component '{root_id}' of {plugin_id} lacks an active grant in scope {auth_scope}.",
                        scope=auth_scope,
                        binding=root_id,
                        blocking_action="reauthorize",
                    )
                )
                continue

            pin = _component_pin(execution_scope, inst, grant, comp.data_format)
            text = comp.text
            if text is None:
                if comp.kind in ("agent", "model", "hook", "workflow") and grant in bound:
                    active_grants.append(grant)
                continue
            if comp.kind == "skill":
                prefix = f"{comp.path}/"
                skills.append(
                    ManagedSkillEntry(
                        skill_name=text.skill_name,
                        disable_model_invocation=text.disable_model_invocation,
                        description=text.description,
                        resources=_skill_resources(files, prefix) if load_resources else (),
                        content=text.content,
                        pin=pin,
                        alias=comp.alias,
                    )
                )
            elif comp.kind == "shortcut":
                shortcuts.append(
                    ManagedShortcutEntry(
                        alias=comp.alias or comp.local_id,
                        shortcut_path=payload_dir / comp.path,
                        uses=tuple(
                            (f"{plugin_id}:{item['ref']}", item.get("as", ""), tuple(item["tools"]))
                            for item in comp.raw.get("uses", ())
                        ),
                        content=text.content,
                        description=text.description,
                        pin=pin,
                    )
                )
            else:
                continue
            active_grants.append(grant)

        diagnostics.extend(plugin_diags)
        statuses.append(
            replace(
                status,
                status="active" if active_grants or bound or graph.get("public") else "blocked",
                providers=providers,
                bindings=graph,
                manifest=manifest if bound or include_manifests else None,
                binding_grants=tuple(bound),
                payload_dir=payload_dir,
                active_grants=tuple(active_grants),
                effective_settings=effective_settings,
                diagnostics=tuple(plugin_diags),
            )
        )

    return ResolvedPluginView(
        execution_scope=execution_scope,
        workdir_scope_key=wd_key,
        state_generation=state.generation if state.persisted else "",
        state_revision=state.revision,
        plugins=tuple(statuses),
        skills=tuple(skills),
        shortcuts=tuple(shortcuts),
        diagnostics=tuple(diagnostics),
    )


def admission_is_current(config_dir: Path, state: PluginState, primary_cwd: str | None, scope_key: str) -> bool:
    """Recheck the state and directory under lock after verifying files outside the lock."""
    kind = "workdir" if primary_cwd is not None else "user"
    with guard.host_storage(), state_lock(config_dir):
        current = load_state(config_dir)
        return (
            current.generation == state.generation
            and current.revision == state.revision
            and current.resolve_scope(kind, primary_cwd).scope_key == scope_key
        )


def verify_managed_admission(
    config_dir: Path,
    primary_cwd: str | None,
    *,
    skill_pins: tuple[ManagedComponentPin, ...] | None,
    shortcut_pin: ManagedComponentPin | None,
    admission: Admission | None = None,
    extensions: dict[str, RuntimeExtensionDetails] | None = None,
) -> bool:
    """Compare this build with live discovery, including an initially empty skill selection.

    Cache repair can make a skill available without changing the state revision.
    Only roles that never load managed skills pass None.
    """
    native_only = not skill_pins and shortcut_pin is None and not (admission and admission.digest)
    try:
        state = load_state(config_dir)
        kind = "workdir" if primary_cwd is not None else "user"
        scope = state.resolve_scope(kind, primary_cwd)

        def requested(plugin_id: str, root: str) -> bool:
            if skill_pins is not None and root.startswith("skill/"):
                return True
            return (
                shortcut_pin is not None
                and plugin_id == shortcut_pin.component_ref.plugin_id
                and root == shortcut_pin.component_ref.component_id
            )

        if admission is not None:
            from chrys.service.plugins.runtime import catalog_from_view

            bound = resolve_scope_view(config_dir, state, scope.scope_key, bindings_only=True)
            try:
                if catalog_from_view(bound, workflow=admission.workflow).admission(admission.selection) != admission:
                    return False
            except ValueError:
                return False
        view = resolve_scope_view(config_dir, state, scope.scope_key, include=requested)
        if shortcut_pin is not None and not any(
            entry.pin == shortcut_pin and not missing_shortcut_tools(entry.uses, extensions or {})
            for entry in view.shortcuts
        ):
            return False
        if skill_pins is not None and tuple(entry.pin for entry in view.skills) != skill_pins:
            return False
        # Without a relevant selection there was no package I/O or grant to recheck.
        if not (admission and admission.digest) and all(item.status in ("masked", "inactive") for item in view.plugins):
            return True
        return admission_is_current(config_dir, state, primary_cwd, scope.scope_key)
    except StateError, StoreCorruptionError, OSError, ValueError:
        # Native builds can proceed on unavailable storage. Recheck on every turn.
        return native_only


__all__ = [
    "ActivationVerifier",
    "EffectivePluginStatus",
    "ManagedShortcutEntry",
    "ManagedSkillEntry",
    "ResolvedPluginView",
    "admission_is_current",
    "compute_effective_settings",
    "resolve_effective_view",
    "resolve_scope_view",
    "select_activation",
    "select_mount_source",
    "settings_snapshot",
    "verify_managed_admission",
]

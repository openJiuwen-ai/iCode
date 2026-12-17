# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Resolve managed skills and shortcuts for the selected scope."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Literal

from chrys.foundation import guard
from chrys.foundation.models.plugins import (
    USER_SCOPE_KEY,
    BindingRef,
    ComponentRef,
    ConsumerPath,
    ManagedComponentPin,
    PluginDiagnostic,
    canonical_sha256,
)
from chrys.service.plugins.errors import ManifestError, StateError, StoreCorruptionError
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
from chrys.service.skills.loader import DEFAULT_RESOURCE_EXTENSIONS, DEFAULT_SEARCH_DEPTH, SKILL_FILE_NAME


@dataclass(frozen=True, slots=True)
class ManagedSkillEntry:
    """A verified text skill with an active grant."""

    skill_name: str
    description: str
    resources: tuple[tuple[str, bytes], ...] = field(repr=False)
    content: str
    pin: ManagedComponentPin
    alias: str = ""


@dataclass(frozen=True, slots=True)
class ManagedShortcutEntry:
    """A verified text shortcut with an active grant."""

    alias: str
    shortcut_path: Path
    description: str
    content: str
    pin: ManagedComponentPin


@dataclass(frozen=True, slots=True)
class EffectivePluginStatus:
    """Resolved status of one installed or inherited plugin in the target scope."""

    plugin_id: str
    effective_scope: str
    auth_scope: str
    installation: InstallationRecord
    activation: ActivationRecord | None
    status: str  # active | inactive | masked | blocked | corrupted
    active_grants: tuple[GrantRecord, ...] = ()
    effective_settings: dict[str, Any] = field(default_factory=dict)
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


def _verify_settings(store: PluginStore, act: ActivationRecord, settings: dict[str, Any]) -> None:
    expected = settings_snapshot(act.plugin_id, act.scope_key, settings)
    if act.config_digest != act.config_blob_sha256 or canonical_sha256(expected) != act.config_digest:
        raise StoreCorruptionError("Activation does not match its effective settings.")
    store.get_blob(act.config_digest)


class ActivationVerifier:
    """Index grants once for a single read of the state, including multi-directory plans."""

    def __init__(self, state: PluginState, store: PluginStore) -> None:
        self._generation = state.generation
        self._store = store
        self._grants: dict[tuple[str, str], list[GrantRecord]] = {}
        for grant in state.grants.values():
            self._grants.setdefault((grant.auth_scope, grant.plugin_id), []).append(grant)

    def matching_grants(self, inst: InstallationRecord, act: ActivationRecord) -> dict[str, GrantRecord]:
        """Match complete grant identities within the relevant scope and plugin."""
        origin = inst.origin.canonical
        matches: dict[str, GrantRecord] = {}
        for grant in self._grants.get((act.scope_key, inst.plugin_id), ()):
            cid = grant.component_ref.component_id
            ref = ComponentRef(plugin_id=inst.plugin_id, origin=origin, component_id=cid)
            if (
                grant.origin == origin
                and grant.revision == inst.revision
                and grant.tree_sha256 == inst.tree_sha256
                and grant.activation_generation == act.activation_generation
                and grant.state_generation == self._generation
                and grant.config_digest == grant.config_blob_sha256 == act.config_digest
                and grant.component_ref == ref
                and grant.consumer_path == ConsumerPath(root=f"discovery:{ref.qualified_route}")
            ):
                matches.setdefault(cid, grant)
        return matches

    def is_authorized(self, inst: InstallationRecord, act: ActivationRecord, settings: dict[str, Any]) -> bool:
        """Only a fully authorized activation can be reused unchanged."""
        if (
            not act.enabled
            or act.masked
            or not act.selected_roots
            or set(act.selected_roots).intersection(act.excluded_roots)
        ):
            return False
        try:
            _verify_settings(self._store, act, settings)
        except StoreCorruptionError, ValueError:
            return False
        return set(act.selected_roots).issubset(self.matching_grants(inst, act))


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
    if override and (override.masked or override.enabled):
        return local or user, override
    # A dormant installation does not shadow an active user plugin.
    if local and not (user and parent and parent.enabled and not parent.masked):
        return local, override
    return user, parent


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
        if act is None or not act.enabled or act.masked:
            statuses.append(status)
            continue
        parent = state.activations.get(USER_SCOPE_KEY, {}).get(plugin_id) if inst.scope_key != auth_scope else None
        if inst.scope_key != auth_scope and not act.inherits_from(inst, parent):
            diag = PluginDiagnostic(
                code="inherited_generation_stale",
                stage="resolve",
                message=f"User activation changed for {plugin_id}. Enable it in this workdir to confirm the selection.",
                scope=auth_scope,
                blocking_action="reconfirm",
            )
            diagnostics.append(diag)
            statuses.append(replace(status, status="blocked", diagnostics=(diag,)))
            continue

        # The installation owns the tree. A workdir can own a separate settings snapshot.
        repair, repair_scope = "update", inst.scope_key
        try:
            payload_dir, files = store.read_verified_tree(inst.tree_sha256)
            manifest = parse_package_manifest(files, roots=frozenset(roots))
            if manifest.plugin_id != plugin_id:
                raise StoreCorruptionError("The installed manifest does not match the selected plugin.")

            repair, repair_scope = "enable", auth_scope
            effective_settings = compute_effective_settings(
                manifest,
                user_overrides=parent.settings_overrides if parent else None,
                workdir_overrides=act.settings_overrides,
            )
            _verify_settings(store, act, effective_settings)
        except (StoreCorruptionError, ManifestError, OSError, ValueError) as exc:
            layer = "user" if repair_scope == USER_SCOPE_KEY else "workdir"
            diag = PluginDiagnostic(
                code="store_or_manifest_invalid" if repair == "update" else "settings_snapshot_invalid",
                stage="resolve",
                message=f"Cannot verify {plugin_id}: {exc} Try 'icode plugin {repair} {plugin_id} --scope {layer}'.",
                scope=repair_scope,
                blocking_action=repair,
            )
            diagnostics.append(diag)
            statuses.append(replace(status, status="corrupted", diagnostics=(diag,)))
            continue

        plugin_diags: list[PluginDiagnostic] = []
        active_grants: list[GrantRecord] = []
        grants = verifier.matching_grants(inst, act)
        for root_id in roots:
            if root_id in act.excluded_roots:
                continue
            comp = manifest.components.get(root_id)
            if comp is None:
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
            grant = grants.get(root_id)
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
                continue
            if comp.kind == "skill":
                prefix = f"{comp.path}/"
                skills.append(
                    ManagedSkillEntry(
                        skill_name=text.skill_name,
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
                status="active" if active_grants else "blocked",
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


def verify_managed_admission(
    config_dir: Path,
    primary_cwd: str | None,
    *,
    skill_pins: tuple[ManagedComponentPin, ...] | None,
    shortcut_pin: ManagedComponentPin | None,
) -> bool:
    """Compare this build with live discovery, including an initially empty skill selection.

    Cache repair can make a skill available without changing the state revision.
    Only roles that never load managed skills pass None.
    """
    native_only = not skill_pins and shortcut_pin is None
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

        view = resolve_scope_view(config_dir, state, scope.scope_key, include=requested)
        if shortcut_pin is not None and not any(entry.pin == shortcut_pin for entry in view.shortcuts):
            return False
        if skill_pins is not None and tuple(entry.pin for entry in view.skills) != skill_pins:
            return False
        # Without a relevant selection there was no package I/O or grant to recheck.
        if all(item.status in ("masked", "inactive") for item in view.plugins):
            return True
        with guard.host_storage(), state_lock(config_dir):
            current = load_state(config_dir)
            return (
                current.generation == state.generation
                and current.revision == state.revision
                and current.resolve_scope(kind, primary_cwd) == scope
            )
    except StateError, StoreCorruptionError, OSError, ValueError:
        # Native builds can proceed on unavailable storage. Recheck on every turn.
        return native_only


__all__ = [
    "ActivationVerifier",
    "EffectivePluginStatus",
    "ManagedShortcutEntry",
    "ManagedSkillEntry",
    "ResolvedPluginView",
    "compute_effective_settings",
    "resolve_effective_view",
    "resolve_scope_view",
    "select_activation",
    "settings_snapshot",
    "verify_managed_admission",
]

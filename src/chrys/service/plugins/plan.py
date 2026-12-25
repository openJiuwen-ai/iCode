# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Deterministic plugin transaction planning, digest verification, and atomic apply."""

from __future__ import annotations

import errno
import json
import secrets
from dataclasses import dataclass, replace
from functools import cache
from pathlib import Path
from typing import Any, Literal

from chrys.foundation import guard
from chrys.foundation.branding import APP_COMMAND
from chrys.foundation.models.plugins import (
    PLUGIN_PLAN_SCHEMA_VERSION,
    USER_SCOPE_KEY,
    CanonicalOrigin,
    ComponentRef,
    ConsumerPath,
    PlanPurpose,
    PluginDiagnostic,
    ScopeEntity,
    ScopeKind,
    canonical_sha256,
    is_valid_sha256,
    load_plugin_json,
)
from chrys.foundation.platform.files import (
    atomic_write_owner_only_text,
    read_owner_verified_bounded,
    secure_open_regular_binary,
)
from chrys.service.plugins.bindings import (
    BindingEdit,
    Choices,
    compile_bindings,
    consumed_inputs,
    edit_choices,
    effective_inputs,
)
from chrys.service.plugins.composition import resolve_imports, verify_graph
from chrys.service.plugins.errors import (
    AuthorizationError,
    ManifestError,
    PlanError,
    PlanStaleError,
    StateError,
    StoreCorruptionError,
    UnsupportedFeatureError,
)
from chrys.service.plugins.manifest import (
    PluginManifest,
    component_support_problem,
    parse_package_manifest,
)
from chrys.service.plugins.resolver import (
    ActivationVerifier,
    compute_effective_settings,
    has_workdir_provider,
    select_activation,
    select_mount_source,
    settings_snapshot,
)
from chrys.service.plugins.sources import FetchedSource, fetch_source
from chrys.service.plugins.state import (
    ActivationRecord,
    ApplyReceipt,
    GrantRecord,
    InstallationRecord,
    PluginState,
    RevisionSnapshot,
    derive_data_domain,
    ensure_empty_state_initialized,
    load_state,
    save_state_locked,
    state_lock,
    utc_now_iso,
)
from chrys.service.plugins.store import PluginStore, ensure_owner_dir, plugins_root_dir, validate_export_path


@dataclass(frozen=True, slots=True)
class PlanDocument:
    """Serializable, server-verifiable transaction plan."""

    schema_version: int
    purpose: PlanPurpose
    action: str
    state_generation: str
    state_revision: int
    target_scope: str
    target_scope_kind: ScopeKind
    scope_entity: ScopeEntity
    plugin_id: str
    operation: dict[str, Any] | None
    grants_to_issue: tuple[dict[str, Any], ...]
    grants_to_revoke: tuple[str, ...]
    diagnostics: tuple[PluginDiagnostic, ...]
    runtime_effect: str
    created_at: str
    offline: bool = False
    plan_digest: str = ""

    def __post_init__(self) -> None:
        op = self.operation
        if type(self.offline) is not bool or (
            self.offline and (self.target_scope_kind != "workdir" or self.action not in ("disable", "uninstall"))
        ):
            raise PlanError("Invalid offline target.", code="invalid_plan")
        if self.target_scope != self.scope_entity.scope_key or self.target_scope_kind != self.scope_entity.kind:
            raise PlanError("Plan scope does not match the target entity.", code="invalid_plan")
        if op is None:
            if self.grants_to_issue or self.grants_to_revoke:
                raise PlanError("An empty plan cannot change grants.", code="invalid_plan")
            return
        kind = op.get("op")
        if kind == "clear_override":
            matches = self.target_scope_kind == "workdir" and self.action in ("enable", "configure")
        else:
            matches = self.action == ("update" if kind == "update_ref" else kind)
        if not matches or op.get("scope_key") != self.target_scope or op.get("plugin_id") != self.plugin_id:
            raise PlanError("Plan operation does not match its target.", code="invalid_plan")
        if op["op"] == "update_ref" and (self.grants_to_issue or self.grants_to_revoke):
            raise PlanError("Changing the tracking ref cannot change grants.", code="invalid_plan")
        if self.grants_to_issue and not op.get("enabled"):
            raise PlanError("Only an active selection can issue grants.", code="invalid_plan")

    def semantic_payload(self) -> dict[str, Any]:
        """Return the canonical semantic fields hashed into ``plan_digest``."""
        return {
            "schema_version": self.schema_version,
            "purpose": self.purpose,
            "action": self.action,
            "state_generation": self.state_generation,
            "state_revision": self.state_revision,
            "target_scope": self.target_scope,
            "target_scope_kind": self.target_scope_kind,
            "offline": self.offline,
            "scope_entity": self.scope_entity.to_dict(),
            "plugin_id": self.plugin_id,
            "operations": [self.operation] if self.operation is not None else [],
            "grants_to_issue": list(self.grants_to_issue),
            "grants_to_revoke": list(self.grants_to_revoke),
        }

    def compute_digest(self) -> str:
        return canonical_sha256(self.semantic_payload())

    @property
    def requires_confirmation(self) -> bool:
        """Both preview and apply derive confirmation from the same operations."""
        op = self.operation
        return op is not None and bool(
            self.grants_to_issue
            or self.grants_to_revoke
            or op["op"] != "install"
            or op["enabled"]
            or op.get("imported")
            or op["replaces_override"]
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            **self.semantic_payload(),
            "plan_digest": self.plan_digest or self.compute_digest(),
            "diagnostics": [d.to_dict() for d in self.diagnostics],
            "requires_confirmation": self.requires_confirmation,
            "runtime_effect": self.runtime_effect,
            "created_at": self.created_at,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> PlanDocument:
        if not isinstance(data, dict):
            raise PlanError("Plan JSON must be an object.", code="invalid_plan")
        schema_version = data.get("schema_version")
        if type(schema_version) is not int or schema_version != PLUGIN_PLAN_SCHEMA_VERSION:
            raise PlanError(
                f"Unsupported plan schema_version {schema_version!r}. Preview the command again with --out.",
                code="unsupported_plan_schema",
            )
        purpose = data.get("purpose")
        if purpose not in ("apply", "test"):
            raise PlanError(f"Unsupported plan purpose {purpose!r}.", code="invalid_plan_purpose")
        scope_kind = data.get("target_scope_kind")
        if scope_kind not in ("user", "workdir"):
            raise PlanError(f"Invalid target_scope_kind {scope_kind!r}.", code="invalid_plan")
        operations = data["operations"]
        if not isinstance(operations, list) or len(operations) > 1:
            raise PlanError("Expected a single lifecycle change or an empty plan.", code="invalid_plan")
        # Never trust foreign requires_confirmation or plan_digest; recompute both on apply.
        return cls(
            schema_version=schema_version,
            purpose=purpose,
            action=str(data["action"]),
            state_generation=str(data["state_generation"]),
            state_revision=int(data["state_revision"]),
            target_scope=str(data["target_scope"]),
            target_scope_kind=scope_kind,
            offline=data["offline"],
            scope_entity=ScopeEntity.from_dict(data["scope_entity"]),
            plugin_id=str(data["plugin_id"]),
            operation=dict(operations[0]) if operations else None,
            grants_to_issue=tuple(dict(g) for g in data.get("grants_to_issue", ())),
            grants_to_revoke=tuple(str(gid) for gid in data.get("grants_to_revoke", ())),
            diagnostics=tuple(PluginDiagnostic.from_dict(d) for d in data.get("diagnostics", ())),
            runtime_effect=str(data.get("runtime_effect", "next_turn_or_reload")),
            created_at=str(data.get("created_at", "")),
            plan_digest=str(data.get("plan_digest", "")),
        )


def _source_summary(inst: InstallationRecord) -> dict[str, Any]:
    return {
        "scope_key": inst.scope_key,
        "origin": inst.origin.to_dict(),
        "display_version": inst.display_version,
        "revision": inst.revision,
    }


def _make_plan(
    state: PluginState,
    scope: ScopeEntity,
    plugin_id: str,
    action: str,
    op: dict[str, Any] | None = None,
    *,
    issue: tuple[dict[str, Any], ...] = (),
    revoke: tuple[str, ...] = (),
    diagnostics: tuple[PluginDiagnostic, ...] = (),
    changes_runtime: bool = True,
    offline: bool = False,
) -> PlanDocument:
    """Freeze a single lifecycle change against the state used to preview it."""
    if op is not None:
        # Capture both sources at preview time. A dormant local install can be the
        # write target while the directory still uses the user installation.
        key = scope.scope_key
        local = state.installations.get(key, {}).get(plugin_id)
        current = None if offline else select_activation(state, key, plugin_id)[0]
        if current:
            op["current_source"] = _source_summary(current)
        if local and local is not current:
            op["local_source"] = _source_summary(local)
        previous = state.activations.get(key, {}).get(plugin_id)
        if previous and ("choices" in op or op["op"] in ("install", "clear_override", "uninstall")):
            for kind in ("inputs", "mounts", "hidden"):
                removed_keys = set(previous.choices.to_dict()[kind]) - set(op.get("choices", {}).get(kind, ()))
                if removed_keys:
                    op[f"removed_{kind}"] = sorted(removed_keys)
        if "settings_overrides" in op or op["op"] in ("install", "clear_override", "uninstall"):
            before = previous.settings_overrides if previous else {}
            after = op.get("settings_overrides", {})
            removed = before.keys() - after.keys()
            if removed:
                op["removed_settings"] = sorted(removed)
            if op["op"] == "configure":
                op["changed_settings"] = sorted(
                    k for k in after if k not in before or canonical_sha256(before[k]) != canonical_sha256(after[k])
                )
    affected = {state.grants[gid].auth_scope for gid in revoke} - {scope.scope_key}
    if op:
        affected.difference_update(op.get("deactivated_workdirs", ()))
    diagnostics += tuple(
        PluginDiagnostic(
            code="workdir_reconfirmation_required",
            stage="plan",
            severity="info",
            scope=key,
            message=f"This change revokes inherited authorization in workdir {state.scopes[key].primary_cwd!r} ({key}).",
            blocking_action="reconfirm",
        )
        for key in sorted(affected)
    )
    plan = PlanDocument(
        schema_version=PLUGIN_PLAN_SCHEMA_VERSION,
        purpose="apply",
        action=action,
        state_generation=state.generation,
        state_revision=state.revision,
        target_scope=scope.scope_key,
        target_scope_kind=scope.kind,
        offline=offline,
        scope_entity=scope,
        plugin_id=plugin_id,
        operation=op,
        grants_to_issue=issue,
        grants_to_revoke=revoke,
        diagnostics=diagnostics,
        runtime_effect="next_turn_or_reload" if changes_runtime and op else "none",
        created_at=utc_now_iso(),
    )
    return replace(plan, plan_digest=plan.compute_digest())


_MAX_PLAN_BYTES = 4 * 1024 * 1024


def _local_plan_path(config_dir: Path, digest: str) -> Path:
    return plugins_root_dir(config_dir) / "cache" / "plans" / f"{digest}.json"


def write_plan_file(
    config_dir: Path,
    plan: PlanDocument,
    output_path: Path | None,
    *,
    fetched_source: FetchedSource | None = None,
) -> None:
    """Remember the planner's trusted snapshot and optionally export it for confirmation."""
    text = json.dumps(plan.to_dict(), indent=2, sort_keys=True, ensure_ascii=True, allow_nan=False) + "\n"
    if len(text) > _MAX_PLAN_BYTES:
        raise PlanError("Plugin plan is too large.", code="invalid_plan_file")
    state = load_state(config_dir)
    _check_baseline(state, plan)
    if output_path is not None:
        origins = state.installed_origins(plan.target_scope)
        if fetched_source is not None:
            origins.add(fetched_source.origin)
        validate_export_path(config_dir, output_path, *origins)
    if fetched_source is not None:
        _prepare_content(PluginStore(config_dir), state, plan, fetched_source, preview=True)
    local_path = _local_plan_path(config_dir, plan.compute_digest())
    with guard.host_storage():
        for directory in (plugins_root_dir(config_dir), local_path.parent.parent, local_path.parent):
            ensure_owner_dir(directory)
        atomic_write_owner_only_text(local_path, text)
    if output_path is not None:
        atomic_write_owner_only_text(output_path, text)


def read_plan_file(config_dir: Path, plan_path: Path) -> PlanDocument:
    """Check the submitted operations against the snapshot produced by the local planner."""
    try:
        with secure_open_regular_binary(plan_path) as handle:
            raw = handle.read(_MAX_PLAN_BYTES + 1)
        if len(raw) > _MAX_PLAN_BYTES:
            raise ValueError("plan exceeds the size limit")
        submitted = load_plugin_json(raw)
        digest = submitted.get("plan_digest") if isinstance(submitted, dict) else None
        if not isinstance(digest, str) or not is_valid_sha256(digest):
            raise PlanError("Missing or invalid plan digest.", code="plan_digest_mismatch")
        try:
            trusted = read_owner_verified_bounded(_local_plan_path(config_dir, digest), max_bytes=_MAX_PLAN_BYTES)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                raise PlanError(
                    "No local preview found. Repeat the original command with --out.", code="plan_not_found"
                ) from exc
            raise PlanError(f"Cannot read the local preview: {exc}", code="invalid_plan_file") from exc
        plan = PlanDocument.from_dict(load_plugin_json(trusted))
        if plan.plan_digest != digest or plan.compute_digest() != digest:
            raise PlanError("Plan does not match the local preview.", code="plan_digest_mismatch")
        # Hash submitted JSON directly. Coercing values while decoding could hide changed types or keys.
        if canonical_sha256({key: submitted[key] for key in plan.semantic_payload()}) != digest:
            raise PlanError("Plan digest does not match the supplied operations.", code="plan_digest_mismatch")
    except (OSError, ValueError, TypeError, KeyError, AttributeError, OverflowError, RecursionError) as exc:
        raise PlanError(f"Failed to read plan file {str(plan_path)!r}: {exc}", code="invalid_plan_file") from exc
    return plan


def _empty_selection(manifest: PluginManifest, diagnostics: list[PluginDiagnostic]) -> tuple[str, str]:
    for diagnostic in diagnostics:
        if diagnostic.code == "skipped_component":
            return "no_activatable_components", diagnostic.message
    for cid, component in manifest.components.items():
        if component.kind not in ("mcp", "extension") and component_support_problem(manifest, component) is None:
            return "no_components_selected", f"No components selected for {manifest.plugin_id!r}. Try --select {cid}."
    return "no_activatable_components", f"Plugin {manifest.plugin_id!r} has no components that can be enabled."


def _select_roots_for_activation(
    manifest: PluginManifest,
    requested_roots: tuple[str, ...] | None = None,
    *,
    retaining: bool = False,
) -> tuple[tuple[str, ...], list[PluginDiagnostic]]:
    """Explicit selections are atomic. Defaults and retained selections may shrink."""
    diagnostics: list[PluginDiagnostic] = []
    candidates = requested_roots if requested_roots is not None else manifest.default_enabled_roots()
    selected: list[str] = []
    for cid in dict.fromkeys(candidates):
        comp = manifest.components.get(cid)
        resource = manifest.resources.get(cid)
        if comp is not None:
            problem = component_support_problem(manifest, comp)
        elif resource is not None:
            problem = (
                None
                if resource.selectable and resource.is_known_kind and resource.path
                else f"Resource '{cid}' is unavailable."
            )
        else:
            problem = f"Component '{cid}' is missing from {manifest.plugin_id}."
        if comp and comp.kind in {"extension", "mcp"}:
            problem = f"{cid} must be bound to a consumer."
        if problem is None:
            selected.append(cid)
        elif requested_roots is not None and not retaining:
            if comp is None and resource is None:
                raise PlanError(problem, code="unknown_component")
            if (comp and comp.kind in {"extension", "mcp"}) or (resource and not resource.selectable):
                raise PlanError(f"'{cid}' cannot be selected as a root.", code="non_selectable_root")
            raise UnsupportedFeatureError(problem, code="unsupported_component")
        else:
            diagnostics.append(
                PluginDiagnostic(
                    code="removed_selection" if retaining else "skipped_component",
                    stage="plan",
                    severity="warning",
                    message=problem,
                    binding=cid,
                )
            )
    return tuple(selected), diagnostics


def _snapshot(
    state: PluginState,
    store: PluginStore,
    manifest: PluginManifest,
    origin: CanonicalOrigin,
    scope: str,
    settings: dict[str, Any],
    roots: tuple[str, ...],
    local: Choices | None = None,
    parent: ActivationRecord | None = None,
    *,
    enabled: bool = True,
    skipped: list[PluginDiagnostic] | None = None,
) -> tuple[dict[str, Any], set[str]]:
    """Return the approved graph and any components unavailable after linking imports."""
    snapshot = settings_snapshot(manifest.plugin_id, scope, settings)
    if not enabled:
        return snapshot, set()
    if manifest.public or any(cid in manifest.resources for cid in roots):
        manifest.check_host_features()
    distribution = origin.locator if origin.carrier == "offline" and manifest.imports else ""
    providers = resolve_imports(manifest, state, store, scope, distribution=distribution)
    unavailable: dict[str, str] = {}
    bindings = compile_bindings(
        manifest,
        origin.canonical,
        roots,
        settings,
        local or Choices(),
        parent.choices if parent else Choices(),
        providers=providers,
        unavailable=unavailable if skipped is not None else None,
    )
    if skipped is not None and unavailable:
        skipped.extend(
            PluginDiagnostic(
                code="skipped_component",
                stage="plan",
                severity="warning",
                binding=cid,
                message=f"Skipping {cid}: {reason}",
            )
            for cid, reason in unavailable.items()
        )
        if unavailable.keys() >= set(roots) and not manifest.public and not bindings.get("mounts"):
            return snapshot, set(unavailable)
    if distribution:
        bindings["distribution"] = distribution
    if manifest.public:
        bindings["public"] = list(manifest.public)
    for pid, provider in providers.items():
        bindings.setdefault("providers", {}).setdefault(pid, {})["authorization"] = provider.authorization
    if bindings:
        bindings.setdefault("nodes", [])
        snapshot["bindings"] = bindings
    return snapshot, set(unavailable)


def _build_grants(
    source: FetchedSource | InstallationRecord | RevisionSnapshot,
    auth_scope: str,
    plugin_id: str,
    selected_roots: tuple[str, ...],
    activation_generation: int,
    snapshot: dict[str, Any],
) -> tuple[dict[str, Any], ...]:
    config_digest = canonical_sha256(snapshot)
    origin_canonical = source.origin.canonical
    tree_sha256 = source.tree.tree_sha256 if isinstance(source, FetchedSource) else source.tree_sha256
    grants: list[dict[str, Any]] = []
    targets = [(cid, ConsumerPath(root=f"discovery:{plugin_id}:{cid}")) for cid in selected_roots]
    targets.extend(
        (node["component"], ConsumerPath.from_dict(node["path"]))
        for node in snapshot.get("bindings", {}).get("nodes", [])
        if node["path"]["hops"]
    )
    for cid, consumer_path in targets:
        comp_ref = (
            consumer_path.hops[-1].provider_ref
            if consumer_path.hops
            else ComponentRef(plugin_id=plugin_id, origin=origin_canonical, component_id=cid)
        )
        grants.append(
            {
                "auth_scope": auth_scope,
                "plugin_id": plugin_id,
                "origin": origin_canonical,
                "revision": source.revision,
                "tree_sha256": tree_sha256,
                "component_ref": comp_ref.to_dict(),
                "consumer_path": consumer_path.to_dict(),
                "activation_generation": activation_generation,
                "config_digest": config_digest,
            }
        )
    return tuple(grants)


def _active_grant_ids_for_plugin(
    state: PluginState, *, auth_scope: str, plugin_id: str, keep_inherited: frozenset[str] = frozenset()
) -> tuple[str, ...]:
    return tuple(
        sorted(
            gid
            for gid, grant in state.grants.items()
            if grant.plugin_id == plugin_id
            and (
                grant.auth_scope == auth_scope
                or (
                    auth_scope == USER_SCOPE_KEY
                    and grant.auth_scope not in keep_inherited
                    and plugin_id not in state.installations.get(grant.auth_scope, {})
                )
            )
        )
    )


def _restored_inheritance(state: PluginState, scope: ScopeEntity, plugin_id: str) -> tuple[PluginDiagnostic, ...]:
    """Removing a directory override can surface a different selection without issuing grants."""
    if scope.kind != "workdir":
        return ()
    local = state.activations.get(scope.scope_key, {}).get(plugin_id)
    parent = state.activations.get(USER_SCOPE_KEY, {}).get(plugin_id)
    user = state.installations.get(USER_SCOPE_KEY, {}).get(plugin_id)
    if not (
        local
        and (local.enabled or local.masked or local.choices.hidden)
        and user
        and parent
        and parent.enabled
        and not parent.masked
    ):
        return ()
    return (
        PluginDiagnostic(
            code="restore_user_inheritance",
            stage="plan",
            severity="info",
            message=(
                f"This workdir will inherit {plugin_id!r} version {user.display_version} "
                f"from {user.origin.canonical!r} at {user.revision!r} "
                f"with selection {', '.join(parent.selected_roots) or '-'} "
                f"and attachments {', '.join(m['consumer'] + ' -> ' + m['ref'] for m in parent.choices.mounts.values()) or '-'}."
            ),
            scope=scope.scope_key,
        ),
    )


def plan_install(
    config_dir: Path,
    source: str,
    *,
    scope: ScopeKind,
    primary_cwd: str | Path | None = None,
    ref: str | None = None,
    subdir: str | None = None,
    inactive: bool = False,
    selected_roots: tuple[str, ...] | None = None,
) -> tuple[PlanDocument, FetchedSource]:
    """Fetch *source* and plan installation, initializing only the state generation if absent."""
    if inactive and selected_roots is not None:
        raise PlanError("Cannot combine --inactive and --select.", code="invalid_arguments")
    fetched = fetch_source(source, ref=ref, subdir=subdir, allow_unsupported_api=False)
    return plan_fetched_install(
        config_dir, fetched, scope=scope, primary_cwd=primary_cwd, inactive=inactive, selected_roots=selected_roots
    )


def plan_fetched_install(
    config_dir: Path,
    fetched: FetchedSource,
    *,
    scope: ScopeKind,
    primary_cwd: str | Path | None,
    inactive: bool,
    selected_roots: tuple[str, ...] | None,
    imported: bool = False,
    settings: dict[str, Any] | None = None,
    inputs: dict[str, Any] | None = None,
) -> tuple[PlanDocument, FetchedSource]:
    """Use the normal installation transaction for checked, immutable source bytes."""
    manifest = fetched.manifest
    # Ensure state generation exists (short init transaction if brand-new)
    state = ensure_empty_state_initialized(config_dir)
    state.check_writable()
    scope_entity = state.resolve_scope(scope, primary_cwd)
    scope_key = scope_entity.scope_key
    _require_new_install(state, scope_key, manifest.plugin_id)

    existing_act = state.activations.get(scope_key, {}).get(manifest.plugin_id)
    # One version clock per state generation, including uninstall/reinstall.
    next_act_gen = state.revision + 1

    diagnostics: list[PluginDiagnostic] = list(fetched.diagnostics)
    if fetched.origin.carrier == "offline":
        diagnostics.append(
            PluginDiagnostic(
                code="unverified_origin",
                stage="plan",
                severity="warning",
                message="This offline package has an unverified origin and a separate data directory.",
            )
        )
    replaces_override = existing_act is not None and (existing_act.enabled or existing_act.has_choices)
    if replaces_override:
        diagnostics.append(
            PluginDiagnostic(
                code="replace_workdir_override",
                stage="plan",
                severity="warning",
                scope=scope_key,
                message="A workdir installation replaces this directory's inherited selection and setting overrides.",
            )
        )
    # Inactive imports can retain an explicit selection until local inputs are ready.
    requested = (selected_roots or ()) if inactive else selected_roots
    chosen_roots, _ = _select_roots_for_activation(manifest, requested)
    choices = (
        edit_choices(
            manifest, fetched.origin.canonical, scope_entity, Choices(), Choices(), BindingEdit(inputs=inputs or {})
        )
        if inputs
        else Choices()
    )
    config_snapshot, unavailable = _snapshot(
        state,
        PluginStore(config_dir),
        manifest,
        fetched.origin,
        scope_key,
        compute_effective_settings(manifest, settings),
        chosen_roots,
        choices,
        enabled=not inactive and bool(chosen_roots or manifest.public),
        skipped=diagnostics if selected_roots is None else None,
    )
    chosen_roots = tuple(cid for cid in chosen_roots if cid not in unavailable)
    enabled = not inactive and bool(chosen_roots or manifest.public)
    if not inactive and not enabled:
        code, reason = _empty_selection(manifest, diagnostics)
        diagnostics.append(
            PluginDiagnostic(code=code, stage="plan", severity="info", message=f"Inactive installation. {reason}")
        )
    masked = bool(existing_act is not None and existing_act.masked and not enabled)
    restored = _restored_inheritance(state, scope_entity, manifest.plugin_id) if not enabled and not masked else ()
    diagnostics.extend(restored)
    config_digest = canonical_sha256(config_snapshot)

    grants_to_issue = _build_grants(
        fetched, scope_key, manifest.plugin_id, chosen_roots if enabled else (), next_act_gen, config_snapshot
    )
    grants_to_revoke = _active_grant_ids_for_plugin(state, auth_scope=scope_key, plugin_id=manifest.plugin_id)

    op = {
        "op": "install",
        "plugin_id": manifest.plugin_id,
        "scope_key": scope_key,
        "origin": fetched.origin.to_dict(),
        "revision": fetched.revision,
        "tree_sha256": fetched.tree.tree_sha256,
        "display_version": fetched.display_version,
        "transport_sha256": fetched.transport_sha256,
        "git_ref": fetched.git_ref,
        "enabled": enabled,
        "masked": masked,
        "replaces_override": replaces_override,
        "selected_roots": list(chosen_roots),
        "activation_generation": next_act_gen,
        "config_snapshot": config_snapshot,
        "config_digest": config_digest,
    }
    if imported:
        if selected_roots == ():
            op["explicit_empty_selection"] = True
        op.update(imported=True, settings_overrides=settings or {}, choices=choices.to_dict())
    changes_runtime = bool(enabled or grants_to_revoke or restored or (existing_act and existing_act.enabled))
    plan = _make_plan(
        state,
        scope_entity,
        manifest.plugin_id,
        "install",
        op,
        issue=grants_to_issue,
        revoke=grants_to_revoke,
        diagnostics=tuple(diagnostics),
        changes_runtime=changes_runtime,
    )
    return plan, fetched


def _require_new_install(state: PluginState, scope_key: str, plugin_id: str) -> None:
    if plugin_id in state.installations.get(scope_key, {}):
        raise PlanError(
            f"Plugin {plugin_id!r} is already installed in scope {scope_key!r}. Use 'icode plugin update'.",
            code="plugin_already_installed",
        )


def compatible_settings(
    activation: ActivationRecord | None,
    manifest: PluginManifest,
    diagnostics: list[PluginDiagnostic],
) -> dict[str, Any]:
    if activation is None:
        return {}
    kept: dict[str, Any] = {}
    for key, value in activation.settings_overrides.items():
        try:
            manifest.validate_setting(key, value)
            kept[key] = value
        except ManifestError as exc:
            diagnostics.append(
                PluginDiagnostic(
                    code="setting_schema_drift",
                    stage="plan",
                    severity="warning",
                    message=f"Setting {key!r} override will be dropped: {exc}",
                    field=f"settings.{key}",
                )
            )
    return kept


def _activation_target(
    store: PluginStore,
    state: PluginState,
    scope_key: str,
    plugin_id: str,
) -> tuple[InstallationRecord, PluginManifest, ActivationRecord | None]:
    """Enable and configure prefer the local install, even if it is currently dormant."""
    inst = state.installations.get(scope_key, {}).get(plugin_id) or state.installations.get(USER_SCOPE_KEY, {}).get(
        plugin_id
    )
    if inst is None:
        raise PlanError(f"Plugin {plugin_id!r} is not installed in scope {scope_key!r}.", code="plugin_not_installed")
    _, files = store.read_verified_tree(inst.tree_sha256)
    manifest = parse_package_manifest(files)
    if manifest.plugin_id != plugin_id:
        raise PlanError("The installed manifest does not match the selected plugin.", code="revision_mismatch")
    parent = state.activations.get(USER_SCOPE_KEY, {}).get(plugin_id) if inst.scope_key != scope_key else None
    return inst, manifest, parent


def _require_user_grant(
    verifier: ActivationVerifier, inst: InstallationRecord, manifest: PluginManifest, parent: ActivationRecord
) -> None:
    settings = compute_effective_settings(manifest, parent.settings_overrides)
    if not verifier.is_authorized(inst, parent, settings):
        raise PlanError("Renew the user activation before inheriting it.", code="authorization_stale")


def needs_workdir_grant(state: PluginState, store: PluginStore, scope: str, parent: ActivationRecord) -> bool:
    return (
        parent.enabled
        and parent.has_bindings
        and has_workdir_provider(state, scope, store.get_blob(parent.config_digest)["bindings"])
    )


def _clear_override(
    state: PluginState,
    scope: ScopeEntity,
    pid: str,
    action: Literal["enable", "configure"],
    diagnostics: list[PluginDiagnostic],
    *,
    keep_bindings: bool = False,
) -> PlanDocument:
    """Release the directory grant. Only enable can lift a directory mask."""
    key = scope.scope_key
    local = state.activations.get(key, {}).get(pid)
    user = state.installations.get(USER_SCOPE_KEY, {}).get(pid)
    revoke = _active_grant_ids_for_plugin(state, auth_scope=key, plugin_id=pid)
    if not revoke and (local is None or local.is_empty):
        return _make_plan(state, scope, pid, action)
    masked = bool(action == "configure" and local and local.masked)
    retained = local if keep_bindings and local and not local.choices.empty else None
    follows_user = not masked and not retained
    op: dict[str, Any] = {
        "op": "clear_override",
        "plugin_id": pid,
        "scope_key": key,
        "tree_sha256": user.tree_sha256 if user and follows_user else None,
        "masked": masked,
    }
    if retained:
        op.update(choices=retained.choices.to_dict(), inherited_origin=retained.inherited_origin)
    elif not masked:
        diagnostics.extend(_restored_inheritance(state, scope, pid))
    return _make_plan(
        state,
        scope,
        pid,
        action,
        op,
        revoke=revoke,
        diagnostics=tuple(diagnostics),
        changes_runtime=bool(
            local and (local.enabled or local.masked != masked or (local.choices.hidden and follows_user))
        ),
    )


def plan_enable(
    config_dir: Path,
    plugin_id: str,
    *,
    scope: ScopeKind,
    primary_cwd: str | Path | None = None,
    selected_roots: tuple[str, ...] | None = None,
) -> PlanDocument:
    """Build a plan to enable an installed plugin in *scope*."""
    state = load_state(config_dir)
    state.check_writable()
    scope_entity = state.resolve_scope(scope, primary_cwd)
    scope_key = scope_entity.scope_key

    store = PluginStore(config_dir)
    inst, manifest, user_act = _activation_target(store, state, scope_key, plugin_id)
    verifier = ActivationVerifier(state, store)
    if inst.scope_key != scope_key and (user_act is None or not user_act.enabled or user_act.masked):
        raise PlanError(f"Plugin {plugin_id!r} has no enabled user activation to inherit.", code="plugin_not_enabled")

    existing_act = state.activations.get(scope_key, {}).get(plugin_id)
    retained = existing_act
    diagnostics: list[PluginDiagnostic] = []
    if (
        user_act is not None
        and existing_act is not None
        and existing_act.inherited_origin not in (None, inst.origin.canonical)
    ):
        retained = None
        if existing_act.has_choices:
            diagnostics.append(
                PluginDiagnostic(
                    code="inherited_origin_changed",
                    stage="plan",
                    severity="warning",
                    message="The user installation changed origin. Previous workdir selections and settings will be discarded.",
                )
            )

    overrides = compatible_settings(retained, manifest, diagnostics)
    choices = retained.choices if retained else Choices()
    if user_act and choices.mounts:
        # Same-source reinstalls can leave directory mounts from an older manifest.
        # As on update, keep their IDs for removal without granting them access.
        choices = choices.mark_stale(unavailable_mounts(manifest, choices.mounts))
    follow_user = user_act is not None and selected_roots is None and not (retained and retained.has_local_selection)
    if (
        follow_user
        and user_act is not None
        and not overrides
        and choices.empty
        and not needs_workdir_grant(state, store, scope_key, user_act)
    ):
        _require_user_grant(verifier, inst, manifest, user_act)
        return _clear_override(state, scope_entity, plugin_id, "enable", diagnostics)

    selection = user_act if follow_user else retained
    retaining = (
        selected_roots is None
        and selection is not None
        and bool(selection.selected_roots or selection.explicit_empty_selection)
    )
    if selected_roots is None and (choices.mounts or follow_user) and not retaining:
        selected_roots = ()
    if retaining and selection is not None:
        selected_roots = tuple(cid for cid in selection.selected_roots if cid not in selection.excluded_roots)
    chosen_roots, changes = _select_roots_for_activation(manifest, selected_roots, retaining=retaining)
    diagnostics.extend(changes)

    effective_settings = compute_effective_settings(
        manifest,
        user_overrides=user_act.settings_overrides if user_act is not None else None,
        workdir_overrides=overrides,
    )
    config_snapshot, unavailable = _snapshot(
        state,
        store,
        manifest,
        inst.origin,
        scope_key,
        effective_settings,
        chosen_roots,
        choices,
        user_act,
        skipped=diagnostics if retaining or selected_roots is None else None,
    )
    if unavailable:
        chosen_roots = tuple(cid for cid in chosen_roots if cid not in unavailable)
        linked_mounts = config_snapshot.get("bindings", {}).get("mounts", {})
        choices = choices.mark_stale([key for key in choices.mounts if linked_mounts[key].get("status") == "stale"])
    enabled = bool(chosen_roots or manifest.public or config_snapshot.get("bindings", {}).get("mounts"))
    # The last visible global component disappeared. Retire the stale directory
    # grant without discarding opt-outs or turning the hidden mounts back on.
    if not enabled and not (
        follow_user
        and retained
        and retained.enabled
        and choices.hidden
        and not retained.inherits_from(inst, user_act)
        and not unavailable
    ):
        code, reason = _empty_selection(manifest, diagnostics)
        raise PlanError(reason, code=code)
    if (
        existing_act is not None
        and existing_act.config_digest == canonical_sha256(config_snapshot)
        and not existing_act.excluded_roots
        and existing_act.selection_inherited == follow_user
        and existing_act.selected_roots == chosen_roots
        and existing_act.settings_overrides == overrides
        and (inst.scope_key == scope_key or existing_act.inherits_from(inst, user_act))
        and verifier.is_authorized(inst, existing_act, effective_settings)
    ):
        return _make_plan(state, scope_entity, plugin_id, "enable")

    config_digest = canonical_sha256(config_snapshot)
    next_act_gen = state.revision + 1
    grants_to_issue = (
        _build_grants(inst, scope_key, plugin_id, chosen_roots, next_act_gen, config_snapshot) if enabled else ()
    )
    grants_to_revoke = _active_grant_ids_for_plugin(state, auth_scope=scope_key, plugin_id=plugin_id)

    op = {
        "op": "enable",
        "masked": False,
        "enabled": enabled,
        "plugin_id": plugin_id,
        "scope_key": scope_key,
        "tree_sha256": inst.tree_sha256,
        "selected_roots": list(chosen_roots),
        "selection_inherited": follow_user,
        "choices": choices.to_dict(),
        "activation_generation": next_act_gen,
        "settings_overrides": overrides,
        "config_snapshot": config_snapshot,
        "config_digest": config_digest,
        "inherited_user_generation": user_act.activation_generation if user_act is not None else None,
        "inherited_origin": inst.origin.canonical if inst.scope_key != scope_key else None,
    }
    return _make_plan(
        state,
        scope_entity,
        plugin_id,
        "enable",
        op,
        issue=grants_to_issue,
        revoke=grants_to_revoke,
        diagnostics=tuple(diagnostics),
    )


def plan_disable(
    config_dir: Path,
    plugin_id: str,
    *,
    scope: ScopeKind | None = None,
    primary_cwd: str | Path | None = None,
    scope_id: str | None = None,
) -> PlanDocument:
    """Build a plan to disable (or mask in workdir) *plugin_id* and revoke its grants."""
    state = load_state(config_dir)
    state.check_writable()
    scope_entity = state.resolve_scope(scope, primary_cwd, scope_id=scope_id)
    scope_key = scope_entity.scope_key

    mask_inherited = scope_entity.kind == "workdir"
    existing_act = state.activations.get(scope_key, {}).get(plugin_id)
    # An inherited selection may outlive its user installation.
    if (
        existing_act is None
        and plugin_id not in state.installations.get(scope_key, {})
        and (scope_id is not None or plugin_id not in state.installations.get(USER_SCOPE_KEY, {}))
    ):
        raise PlanError(f"Plugin {plugin_id!r} is not installed in scope {scope_key!r}.", code="plugin_not_installed")

    grants_to_revoke = _active_grant_ids_for_plugin(state, auth_scope=scope_key, plugin_id=plugin_id)
    already_disabled = (
        not existing_act.enabled and existing_act.masked == mask_inherited if existing_act else not mask_inherited
    )
    if already_disabled and not grants_to_revoke:
        return _make_plan(state, scope_entity, plugin_id, "disable", offline=scope_id is not None)

    op = {
        "op": "disable",
        "plugin_id": plugin_id,
        "scope_key": scope_key,
        "mask_inherited": mask_inherited,
        "activation_generation": state.revision + 1,
    }
    return _make_plan(
        state,
        scope_entity,
        plugin_id,
        "disable",
        op,
        revoke=grants_to_revoke,
        offline=scope_id is not None,
        changes_runtime=scope_id is None,
    )


def plan_uninstall(
    config_dir: Path,
    plugin_id: str,
    *,
    scope: ScopeKind | None = None,
    primary_cwd: str | Path | None = None,
    scope_id: str | None = None,
) -> PlanDocument:
    """Build a plan to uninstall *plugin_id* from *scope* (retaining business data and store cache)."""
    state = load_state(config_dir)
    state.check_writable()
    scope_entity = state.resolve_scope(scope, primary_cwd, scope_id=scope_id)
    scope_key = scope_entity.scope_key
    if plugin_id not in state.installations.get(scope_key, {}) and plugin_id not in state.activations.get(
        scope_key, {}
    ):
        raise PlanError(f"Plugin {plugin_id!r} is not present in scope {scope_key!r}.", code="plugin_not_installed")

    grants_to_revoke = _active_grant_ids_for_plugin(state, auth_scope=scope_key, plugin_id=plugin_id)
    live = scope_id is None
    op = {
        "op": "uninstall",
        "plugin_id": plugin_id,
        "scope_key": scope_key,
    }
    return _make_plan(
        state,
        scope_entity,
        plugin_id,
        "uninstall",
        op,
        revoke=grants_to_revoke,
        diagnostics=_restored_inheritance(state, scope_entity, plugin_id) if live else (),
        offline=scope_id is not None,
        changes_runtime=live,
    )


def plan_update(
    config_dir: Path,
    plugin_id: str,
    *,
    scope: ScopeKind,
    primary_cwd: str | Path | None = None,
    ref: str | None = None,
) -> tuple[PlanDocument, FetchedSource]:
    """Re-fetch an installed plugin's recorded origin and plan an update with fresh authorization."""
    state = load_state(config_dir)
    state.check_writable()
    scope_entity = state.resolve_scope(scope, primary_cwd)
    scope_key = scope_entity.scope_key
    inst = state.installations.get(scope_key, {}).get(plugin_id)
    if inst is None:
        raise PlanError(f"Plugin {plugin_id!r} is not installed in scope {scope_key!r}.", code="plugin_not_installed")

    if inst.origin.carrier == "offline":
        raise PlanError("Reinstall an offline package to change its source.", code="unverified_origin")
    fetched = fetch_source(
        inst.origin.locator,
        carrier=inst.origin.carrier,
        ref=ref if ref is not None else inst.git_ref,
        subdir=inst.origin.subdir or None,
    )
    if fetched.manifest.plugin_id != plugin_id:
        raise PlanError(
            f"Updated source declared plugin id {fetched.manifest.plugin_id!r}, expected {plugin_id!r}.",
            code="plugin_id_mismatch",
        )

    if fetched.origin != inst.origin:
        raise PlanError("The recorded source has moved. Reinstall to change origin.", code="origin_mismatch")
    if fetched.revision == inst.revision and fetched.tree.tree_sha256 == inst.tree_sha256:
        old_ref, new_ref = inst.git_ref or "HEAD", fetched.git_ref or "HEAD"
        if old_ref != new_ref:
            # A different branch pointing to the same commit only changes future fetches.
            op = {
                "op": "update_ref",
                "plugin_id": plugin_id,
                "scope_key": scope_key,
                "git_ref": fetched.git_ref,
                "tree_sha256": inst.tree_sha256,
            }
            diagnostic = PluginDiagnostic(
                code="tracking_ref_changed",
                stage="plan",
                severity="info",
                message=f"Track Git ref {new_ref!r} instead of {old_ref!r} at {inst.revision}.",
            )
        else:
            op = None
            diagnostic = PluginDiagnostic(
                code="plugin_already_current",
                stage="plan",
                severity="info",
                message=f"{plugin_id} is already at {inst.revision}.",
            )
        return _make_plan(
            state, scope_entity, plugin_id, "update", op, diagnostics=(diagnostic,), changes_runtime=False
        ), fetched

    target = RevisionSnapshot(
        origin=fetched.origin,
        revision=fetched.revision,
        tree_sha256=fetched.tree.tree_sha256,
        display_version=fetched.display_version,
        transport_sha256=fetched.transport_sha256,
        git_ref=fetched.git_ref,
    )
    return _plan_revision_change(state, PluginStore(config_dir), scope_entity, inst, target, fetched.manifest), fetched


def plan_rollback(
    config_dir: Path,
    plugin_id: str,
    *,
    scope: ScopeKind,
    primary_cwd: str | Path | None = None,
) -> PlanDocument:
    """Plan rolling *plugin_id* back to its immediately previous recorded revision with fresh grant."""
    state = load_state(config_dir)
    state.check_writable()
    scope_entity = state.resolve_scope(scope, primary_cwd)
    scope_key = scope_entity.scope_key
    inst = state.installations.get(scope_key, {}).get(plugin_id)
    if inst is None:
        raise PlanError(f"Plugin {plugin_id!r} is not installed in scope {scope_key!r}.", code="plugin_not_installed")
    if not inst.previous_revisions:
        raise PlanError(
            f"Plugin {plugin_id!r} has no recorded previous revision to roll back to.", code="no_rollback_target"
        )

    prev = inst.previous_revisions[-1]
    store = PluginStore(config_dir)
    _, files = store.read_verified_tree(prev.tree_sha256)
    manifest = parse_package_manifest(files)

    return _plan_revision_change(state, store, scope_entity, inst, prev, manifest, rollback=True)


def _mount_endpoints(pid: str, mount: dict[str, str]) -> tuple[str, ...]:
    if mount["consumer"].startswith(f"chat:{pid}:agent/"):
        return mount["ref"], mount["profile"]
    return (mount["ref"],)


def unavailable_mounts(manifest: PluginManifest, mounts: dict[str, dict[str, str]]) -> list[str]:
    """Find attachments whose endpoints are gone before compiling the binding graph."""
    return [
        key
        for key, mount in mounts.items()
        if any(
            cid not in manifest.components or manifest.components[cid].unsupported
            for cid in _mount_endpoints(manifest.plugin_id, mount)
        )
    ]


def _stale_mounts(
    state: PluginState,
    inst: InstallationRecord,
    manifest: PluginManifest,
    store: PluginStore,
    available: set[str],
    changes: list[PluginDiagnostic],
) -> dict[str, list[str]]:
    """Remember removals even in dormant workdirs that may skip this revision."""

    @cache
    def pinned(tree: str) -> PluginManifest | None:
        try:
            return parse_package_manifest(store.read_verified_tree(tree)[1])
        except StoreCorruptionError, ManifestError:
            # Missing providers block activation but do not prove a removal.
            return None

    @cache
    def supported(cid: str, tree: str = "", *, imported: bool = False) -> bool:
        owner = pinned(tree) if tree else manifest
        if owner is None:
            return True
        if imported:
            if cid not in owner.public or owner.missing_host_features:
                return False
            # Mounts target chat agents. Imported agents below them are sub-agents.
            if cid.startswith("agent/") and owner.sub_agent_problem(cid):
                return False
        if cid in owner.resources:
            return bool(owner.resources[cid].path)
        comp = owner.components[cid]
        if comp.unsupported:
            return False
        return all(supported(ref, tree) for ref in (*comp.required_refs, *comp.requires)) and all(
            supported(ref, spec.tree, imported=True) for spec, ref in comp.required_imports
        )

    stale: dict[str, list[str]] = {}
    for scope, records in state.activations.items():
        act = records.get(inst.plugin_id)
        if not act or (
            scope != inst.scope_key
            and (inst.scope_key != USER_SCOPE_KEY or act.inherited_origin != inst.origin.canonical)
        ):
            continue
        for key, mount in act.choices.mounts.items():
            if mount.get("status") == "stale":
                continue
            if all(cid in available and supported(cid) for cid in _mount_endpoints(inst.plugin_id, mount)):
                continue
            stale.setdefault(scope, []).append(key)
            changes.append(
                PluginDiagnostic(
                    code="stale_attachment",
                    stage="plan",
                    severity="warning",
                    scope=scope,
                    binding=key,
                    message=(
                        f"Unavailable attachment {key} ({mount['ref']}) in {scope} will block {mount['consumer']} "
                        "until detached or explicitly attached again."
                    ),
                )
            )
    return stale


def _plan_revision_change(
    state: PluginState,
    store: PluginStore,
    scope: ScopeEntity,
    inst: InstallationRecord,
    target: RevisionSnapshot,
    manifest: PluginManifest,
    *,
    rollback: bool = False,
) -> PlanDocument:
    """Both directions retain compatible choices, never new defaults or old grants."""
    plugin_id = inst.plugin_id
    if manifest.plugin_id != plugin_id or target.origin != inst.origin:
        raise PlanError("Revision does not belong to this installation.", code="revision_mismatch")
    act = state.activations.get(scope.scope_key, {}).get(plugin_id)
    generation = state.revision + 1
    retained = tuple(cid for cid in act.selected_roots if cid not in act.excluded_roots) if act else ()
    roots, changes = _select_roots_for_activation(manifest, retained, retaining=True)
    overrides = compatible_settings(act, manifest, changes)
    settings = compute_effective_settings(manifest, workdir_overrides=overrides)
    was_active = bool(act and act.enabled and not act.masked)
    choices = act.choices if act else Choices()
    # Exclude missing local endpoints before compiling. Linking can remove additional roots.
    local = choices.mark_stale(unavailable_mounts(manifest, choices.mounts))
    snapshot, unavailable = _snapshot(
        state,
        store,
        manifest,
        inst.origin,
        scope.scope_key,
        settings,
        roots,
        local,
        enabled=was_active,
        skipped=changes,
    )
    available = manifest.components.keys() - unavailable
    stale = _stale_mounts(state, inst, manifest, store, available, changes)
    choices = choices.mark_stale(stale.pop(scope.scope_key, []))
    roots = tuple(cid for cid in roots if cid not in unavailable)
    digest = canonical_sha256(snapshot)
    issue = _build_grants(target, scope.scope_key, plugin_id, roots if was_active else (), generation, snapshot)
    revoke = _active_grant_ids_for_plugin(state, auth_scope=scope.scope_key, plugin_id=plugin_id)
    # Losing the last selected component must not activate another installation.
    enabled = was_active and bool(roots or choices.mounts or manifest.public)
    mask = scope.kind == "workdir" and was_active and not enabled
    if mask:
        changes.append(
            PluginDiagnostic(
                code="workdir_selection_empty",
                stage="plan",
                severity="warning",
                message="No selected components remain. The workdir will stay disabled until enabled or uninstalled.",
            )
        )
    action = "rollback" if rollback else "update"
    op = {
        "op": action,
        "plugin_id": plugin_id,
        "scope_key": scope.scope_key,
        "target_revision": target.to_dict(),
        "choices": choices.to_dict(),
        "stale_workdir_mounts": stale,
        "enabled": enabled,
        "masked": mask or bool(act and act.masked),
        "selected_roots": list(roots),
        "activation_generation": generation,
        "settings_overrides": overrides,
        "config_snapshot": snapshot,
        "config_digest": digest,
    }
    # Disabled providers have no binding snapshot to distinguish a lost selection from a first enable.
    if manifest.public and retained and not roots:
        op["explicit_empty_selection"] = True
    return _make_plan(
        state,
        scope,
        plugin_id,
        action,
        op,
        issue=issue,
        revoke=revoke,
        diagnostics=(*manifest.diagnostics, *changes),
        changes_runtime=was_active or bool(revoke),
    )


def plan_configure(
    config_dir: Path,
    plugin_id: str,
    *,
    scope: ScopeKind,
    primary_cwd: str | Path | None = None,
    set_values: dict[str, Any] | None = None,
    unset_keys: tuple[str, ...] = (),
    reset_settings: bool = False,
    bindings: BindingEdit | None = None,
) -> PlanDocument:
    """Plan setting overrides for *plugin_id* in *scope* (zero code execution)."""
    bindings = bindings or BindingEdit()
    state = load_state(config_dir)
    state.check_writable()
    scope_entity = state.resolve_scope(scope, primary_cwd)
    scope_key = scope_entity.scope_key

    existing_act = state.activations.get(scope_key, {}).get(plugin_id)
    inherited = scope == "workdir" and plugin_id not in state.installations.get(scope_key, {})
    if inherited and existing_act and existing_act.is_empty:
        existing_act = None
    user = state.installations.get(USER_SCOPE_KEY, {}).get(plugin_id)
    if (
        inherited
        and existing_act
        and existing_act.inherited_origin not in (None, user.origin.canonical if user else None)
    ):
        if existing_act.enabled or not reset_settings or set_values or unset_keys or bindings != BindingEdit():
            raise PlanError(
                "The user installation changed or was removed. Disable here and use --reset-settings to clear settings.",
                code="inherited_origin_changed",
            )
        warning = PluginDiagnostic(
            code="inherited_origin_changed",
            stage="plan",
            severity="warning",
            message="Clear workdir root selections and settings. Saved bindings remain tied to the previous source.",
        )
        if not (existing_act.settings_overrides or existing_act.selected_roots or existing_act.excluded_roots):
            return _make_plan(state, scope_entity, plugin_id, "configure")
        return _clear_override(state, scope_entity, plugin_id, "configure", [warning], keep_bindings=True)

    store = PluginStore(config_dir)
    inst, manifest, user_act = _activation_target(store, state, scope_key, plugin_id)
    verifier = ActivationVerifier(state, store)
    diagnostics: list[PluginDiagnostic] = []
    if bindings.hide and not (user_act and user_act.enabled and not user_act.masked):
        raise PlanError("Only active inherited attachments can be hidden.", code="plugin_not_enabled")
    previous_choices = existing_act.choices if existing_act else Choices()
    choices = edit_choices(
        manifest,
        inst.origin.canonical,
        scope_entity,
        previous_choices,
        user_act.choices if user_act else Choices(),
        bindings,
    )
    previous_settings = existing_act.settings_overrides if existing_act else {}
    stale = bool(inherited and existing_act and existing_act.enabled and not existing_act.inherits_from(inst, user_act))
    # A stale grant can be released only by explicitly removing all its overrides.
    # Schema drift alone must not turn an unrelated unset into direct inheritance.
    if reset_settings:
        overrides = {}
    elif stale:
        overrides = dict(previous_settings)
    else:
        overrides = compatible_settings(existing_act, manifest, diagnostics)
    for uk in unset_keys:
        if uk in (set_values or {}):
            raise PlanError(f"Cannot both set and unset {uk!r}.", code="conflicting_settings")
        if uk not in manifest.settings and uk not in previous_settings:
            raise PlanError(f"Unknown setting {uk!r} for plugin {plugin_id!r}.", code="unknown_setting")
        overrides.pop(uk, None)
    for sk, sval in (set_values or {}).items():
        if sk not in manifest.settings:
            raise PlanError(f"Unknown setting {sk!r} for plugin {plugin_id!r}.", code="unknown_setting")
        manifest.validate_setting(sk, sval)
        overrides[sk] = sval

    follow_user = inherited and not (existing_act and existing_act.has_local_selection)
    changed = bool(reset_settings or set_values or unset_keys) and canonical_sha256(overrides) != canonical_sha256(
        previous_settings
    )
    changed = changed or canonical_sha256(previous_choices.to_dict()) != canonical_sha256(choices.to_dict())
    if follow_user and changed and not overrides and choices.empty:
        # Unhiding the last mount can reactivate a directory with a local provider.
        keep_local = (
            existing_act
            and (existing_act.enabled or (bindings.unhide and not existing_act.masked))
            and user_act
            and needs_workdir_grant(state, store, scope_key, user_act)
        )
        if not keep_local:
            if existing_act and not existing_act.masked and user_act and user_act.enabled and not user_act.masked:
                _require_user_grant(verifier, inst, manifest, user_act)
            return _clear_override(state, scope_entity, plugin_id, "configure", diagnostics)
    if stale:
        raise PlanError(
            f"The user activation for {plugin_id!r} changed. Enable it in this workdir to confirm the current selection. "
            "To change inputs first, disable it in this workdir, configure the inputs, then enable it again.",
            code="inherited_generation_stale",
        )
    if not changed:
        return _make_plan(
            state,
            scope_entity,
            plugin_id,
            "configure",
            diagnostics=(
                PluginDiagnostic(
                    code="settings_unchanged", stage="plan", severity="info", message="No setting overrides changed."
                ),
            ),
        )

    effective_settings = compute_effective_settings(
        manifest,
        user_overrides=user_act.settings_overrides if user_act is not None else None,
        workdir_overrides=overrides,
    )
    source_act = existing_act
    if existing_act is None or bindings.attach or bindings.hide or bindings.unhide:
        source_act = select_mount_source(existing_act, user_act)
    was_enabled = source_act is not None and source_act.enabled
    chosen_roots = source_act.selected_roots if source_act is not None else ()
    if source_act is not None and was_enabled:
        previous = compute_effective_settings(
            manifest,
            user_act.settings_overrides if user_act else None,
            source_act.settings_overrides if source_act is not user_act else None,
        )
        if not verifier.is_authorized(inst, source_act, previous):
            raise PlanError(
                f"Enable {plugin_id!r} to renew its authorization before configuring it.", code="authorization_stale"
            )
        _select_roots_for_activation(manifest, chosen_roots)
    elif (overrides or choices.inputs) and not bindings.attach:
        diagnostics.append(
            PluginDiagnostic(
                code="settings_pending_enable",
                stage="plan",
                severity="info",
                scope=scope_key,
                message="Settings will be saved here. Enable the plugin in this scope to use them.",
            )
        )
    # Attaching a server explicitly never opts into the package's default roots.
    if bindings.attach and existing_act and existing_act.has_dormant_selection:
        diagnostics.append(
            PluginDiagnostic(
                code="attachment_pending_enable",
                stage="plan",
                severity="info",
                message="This plugin is disabled. The attachment is saved without restoring the previous selection. Use enable to activate it.",
            )
        )
    elif bindings.attach and not was_enabled:
        if user_act and user_act.enabled:
            _require_user_grant(verifier, inst, manifest, user_act)
        was_enabled = True
    if inherited and was_enabled and not (user_act and user_act.enabled):
        raise PlanError("Enable the user installation before adding a workdir binding.", code="plugin_not_enabled")
    config_snapshot, _ = _snapshot(
        state,
        store,
        manifest,
        inst.origin,
        scope_key,
        effective_settings,
        chosen_roots,
        choices,
        user_act,
        enabled=was_enabled,
    )
    config_digest = canonical_sha256(config_snapshot)
    has_active = bool(chosen_roots or manifest.public or config_snapshot.get("bindings", {}).get("mounts"))
    hide_last = bool(inherited and choices.hidden and not has_active)
    was_enabled = was_enabled and has_active
    deactivated = bool(existing_act and existing_act.enabled and not was_enabled)
    if bindings.detach and deactivated and not hide_last:
        diagnostics.extend(_restored_inheritance(state, scope_entity, plugin_id))
    # The provider snapshot omits inputs used only by workdir bindings or other plugins.
    changed_inputs: set[str] = set()
    if choices.inputs != previous_choices.inputs:
        parent = user_act.choices if user_act else Choices()
        before = effective_inputs(manifest, parent, previous_choices)
        after = effective_inputs(manifest, parent, choices)
        changed_inputs = {key for key in before.keys() | after.keys() if before.get(key) != after.get(key)}
    affected_workdirs = (
        _workdirs_using_inputs(state, manifest, changed_inputs)
        if scope_key == USER_SCOPE_KEY and changed_inputs
        else set()
    )
    keep_scope_grants = bool(
        was_enabled and existing_act and existing_act.enabled and existing_act.config_digest == config_digest
    )
    next_act_gen = existing_act.activation_generation if keep_scope_grants and existing_act else state.revision + 1
    preserved_workdirs: list[str] = []
    deactivated_workdirs: list[str] = []
    if scope_key == USER_SCOPE_KEY and existing_act and existing_act.enabled and not keep_scope_grants:
        preserved_workdirs, deactivated_workdirs = _workdir_grant_changes(
            state, verifier, inst, manifest, existing_act, choices, overrides, affected_workdirs, enabled=was_enabled
        )

    grants_to_issue = (
        _build_grants(inst, scope_key, plugin_id, chosen_roots, next_act_gen, config_snapshot)
        if was_enabled and not keep_scope_grants
        else ()
    )
    grants_to_revoke: tuple[str, ...] = ()
    if not keep_scope_grants:
        grants_to_revoke = _active_grant_ids_for_plugin(
            state, auth_scope=scope_key, plugin_id=plugin_id, keep_inherited=frozenset(preserved_workdirs)
        )
    elif affected_workdirs:
        grants_to_revoke = tuple(
            sorted(
                gid
                for gid, grant in state.grants.items()
                if grant.plugin_id == plugin_id and grant.auth_scope in affected_workdirs
            )
        )
    if changed_inputs and manifest.public:
        imported = _import_grants_using_inputs(state, store, scope_key, plugin_id, changed_inputs)
        grants_to_revoke = tuple(sorted((*grants_to_revoke, *imported)))
    # A directory can have no grants left to revoke after hiding the last
    # attachment or while awaiting reauthorization. New visible mounts still block there.
    if scope_key == USER_SCOPE_KEY and was_enabled and bindings.attach:
        added = choices.mounts.keys() - previous_choices.mounts.keys()
        covered = set(preserved_workdirs) | {state.grants[gid].auth_scope for gid in grants_to_revoke}
        for key, records in sorted(state.activations.items()):
            local = records.get(plugin_id)
            if (
                local
                and key not in covered
                and not local.masked
                and (local.enabled or local.choices.hidden)
                and plugin_id not in state.installations.get(key, {})
                and added.difference(local.choices.hidden)
            ):
                diagnostics.append(
                    PluginDiagnostic(
                        code="workdir_reconfirmation_required",
                        stage="plan",
                        severity="warning",
                        scope=key,
                        message=f"The new binding will be blocked in {state.scopes[key].primary_cwd!r} until you run "
                        f"{APP_COMMAND} plugin enable {plugin_id} --scope workdir there.",
                        blocking_action="reconfirm",
                    )
                )
    op = {
        "op": "configure",
        "masked": bool(existing_act and existing_act.masked),
        "plugin_id": plugin_id,
        "scope_key": scope_key,
        "tree_sha256": inst.tree_sha256,
        "settings_overrides": overrides,
        "config_snapshot": config_snapshot,
        "config_digest": config_digest,
        "activation_generation": next_act_gen,
        "enabled": was_enabled,
        "selected_roots": list(chosen_roots),
        "selection_inherited": follow_user,
        "choices": choices.to_dict(),
        "inherited_user_generation": user_act.activation_generation if user_act is not None else None,
        "inherited_origin": inst.origin.canonical if inst.scope_key != scope_key else None,
        "preserved_workdirs": preserved_workdirs,
        "deactivated_workdirs": deactivated_workdirs,
        "invalidated_workdirs": sorted(affected_workdirs) if keep_scope_grants else [],
    }
    return _make_plan(
        state,
        scope_entity,
        plugin_id,
        "configure",
        op,
        issue=grants_to_issue,
        revoke=grants_to_revoke,
        diagnostics=tuple(diagnostics),
        changes_runtime=bool((was_enabled and not keep_scope_grants) or grants_to_revoke or hide_last or deactivated),
    )


def _import_grants_using_inputs(
    state: PluginState, store: PluginStore, scope: str, pid: str, changed: set[str]
) -> list[str]:
    """Revoke a consumer's imported grants only for sources it obtained from this layer."""
    by_snapshot: dict[str, list[str]] = {}
    for gid, grant in state.grants.items():
        if grant.plugin_id != pid and grant.component_ref.plugin_id == pid:
            by_snapshot.setdefault(grant.config_digest, []).append(gid)

    revoke = []
    for digest, ids in by_snapshot.items():
        try:
            pinned = store.get_blob(digest)["bindings"]["providers"][pid]
        except StoreCorruptionError:
            # A missing snapshot already blocks the consumer.
            continue
        layer = pinned["authorization"]["scope"]
        keys = changed.intersection(pinned.get("inputs", {}))
        if layer != scope:
            if scope != USER_SCOPE_KEY or pid in state.installations.get(layer, {}):
                continue
            if local := state.activations.get(layer, {}).get(pid):
                keys.difference_update(local.choices.inputs)
        if keys:
            revoke.extend(ids)
    return revoke


def _workdirs_using_inputs(state: PluginState, manifest: PluginManifest, changed: set[str]) -> set[str]:
    """Include optional inputs even when the previous binding had no value to pin."""
    pid = manifest.plugin_id
    affected = set()
    for grant in state.grants.values():
        key = grant.auth_scope
        if (
            grant.plugin_id != pid
            or grant.component_ref.plugin_id != pid
            or key == USER_SCOPE_KEY
            or pid in state.installations.get(key, {})
        ):
            continue
        local = state.activations.get(key, {}).get(pid)
        component = manifest.components.get(grant.component_ref.component_id)
        if (
            local
            and component
            and any(
                k in changed and k not in local.choices.inputs
                for k in consumed_inputs(manifest, grant.consumer_path, component)
            )
        ):
            affected.add(key)
    return affected


def _workdir_grant_changes(
    state: PluginState,
    verifier: ActivationVerifier,
    inst: InstallationRecord,
    manifest: PluginManifest,
    user_act: ActivationRecord,
    choices: Choices,
    overrides: dict[str, Any],
    affected_workdirs: set[str],
    *,
    enabled: bool,
) -> tuple[list[str], list[str]]:
    """Identify unchanged grants and directories left with only hidden mounts."""

    def by_consumer(item: tuple[str, dict[str, str]]) -> str:
        return item[1]["consumer"]

    unchanged: list[str] = []
    inactive: list[str] = []
    for scope_key, activations in state.activations.items():
        if scope_key == USER_SCOPE_KEY or user_act.plugin_id in state.installations.get(scope_key, {}):
            continue
        local = activations.get(user_act.plugin_id)
        if local is None or not local.enabled or local.masked or local.inherited_origin != inst.origin.canonical:
            continue
        updated = local.choices.effective_mounts(choices)
        # Removing the last visible mount leaves only opt-outs, even after consecutive edits.
        # No grant is carried forward in this case.
        if (
            not updated
            and local.choices.hidden
            and not (local.has_local_selection or user_act.selected_roots or manifest.public)
        ):
            inactive.append(scope_key)
            continue
        if not enabled or not local.inherits_from(inst, user_act) or scope_key in affected_workdirs:
            continue
        # Stable sorting ignores interleaving across agents but preserves the
        # order of extensions observing the same consumer's events.
        prior = local.choices.effective_mounts(user_act.choices)
        if sorted(prior.items(), key=by_consumer) != sorted(updated.items(), key=by_consumer):
            continue
        try:
            before = compute_effective_settings(manifest, user_act.settings_overrides, local.settings_overrides)
            after = compute_effective_settings(manifest, overrides, local.settings_overrides)
        except ManifestError:
            # A stale directory must reconfirm without blocking the user-scope edit.
            continue
        if canonical_sha256(before) == canonical_sha256(after) and verifier.is_authorized(inst, local, before):
            unchanged.append(scope_key)
    return sorted(unchanged), sorted(inactive)


def _apply_operation(state: PluginState, op: dict[str, Any], now: str) -> None:
    """Apply one checked lifecycle change to the in-memory state."""
    op_kind = op["op"]
    scope_key = str(op["scope_key"])
    plugin_id = str(op["plugin_id"])
    scope_installs = state.installations.setdefault(scope_key, {})
    scope_acts = state.activations.setdefault(scope_key, {})

    previous = scope_acts.get(plugin_id)
    if op_kind == "uninstall":
        scope_installs.pop(plugin_id, None)
        scope_acts.pop(plugin_id, None)
        return
    if op_kind == "clear_override":
        if op["masked"] or "choices" in op:
            scope_acts[plugin_id] = ActivationRecord(
                plugin_id=plugin_id,
                scope_key=scope_key,
                masked=op["masked"],
                choices=Choices.read(op.get("choices", {})),
                inherited_origin=op.get("inherited_origin"),
                activation_generation=state.revision + 1,
                updated_at=now,
            )
        else:
            scope_acts.pop(plugin_id, None)
        return
    if op_kind == "disable":
        scope_acts[plugin_id] = replace(
            previous or ActivationRecord(plugin_id=plugin_id, scope_key=scope_key),
            enabled=False,
            masked=op["mask_inherited"],
            activation_generation=op["activation_generation"],
            updated_at=now,
        )
        return
    if op_kind == "update_ref":
        scope_installs[plugin_id] = replace(scope_installs[plugin_id], git_ref=op["git_ref"], updated_at=now)
        return
    if op_kind in ("install", "update", "rollback"):
        target = RevisionSnapshot.from_dict(op.get("target_revision", op))
        history: tuple[RevisionSnapshot, ...] = ()
        installed_at = now
        if op_kind == "install":
            _require_new_install(state, scope_key, plugin_id)
        else:
            current = scope_installs[plugin_id]
            installed_at = current.installed_at
            if op_kind == "update":
                history = (*current.previous_revisions[-9:], current.snapshot())
            else:
                history = current.previous_revisions[:-1]
        scope_installs[plugin_id] = InstallationRecord(
            plugin_id=plugin_id,
            scope_key=scope_key,
            origin=target.origin,
            revision=target.revision,
            tree_sha256=target.tree_sha256,
            display_version=target.display_version,
            data_domain=derive_data_domain(plugin_id, target.origin.canonical),
            transport_sha256=target.transport_sha256,
            git_ref=target.git_ref,
            installed_at=installed_at,
            updated_at=now,
            previous_revisions=history,
        )
    elif op_kind not in ("enable", "configure"):
        raise PlanError(f"Unsupported operation {op_kind!r}.", code="invalid_plan")

    # An active provider may publish components without selecting any roots.
    # Keep that choice across updates, even if a later revision adds default roots.
    empty_selection = (
        op.get("explicit_empty_selection", False)
        or (op_kind != "install" and previous is not None and previous.explicit_empty_selection)
        or (
            op["enabled"]
            and op["config_snapshot"].get("bindings", {}).get("public")
            and not op.get("selection_inherited")
        )
    )
    activation = ActivationRecord(
        plugin_id=plugin_id,
        scope_key=scope_key,
        enabled=op["enabled"],
        masked=op["masked"],
        activation_generation=op["activation_generation"],
        selected_roots=tuple(op["selected_roots"]),
        explicit_empty_selection=bool(not op["selected_roots"] and empty_selection),
        selection_inherited=op.get("selection_inherited", False),
        excluded_roots=previous.excluded_roots if previous and op_kind in ("configure", "update", "rollback") else (),
        settings_overrides=dict(op.get("settings_overrides", {})),
        choices=Choices.read(op.get("choices", {})),
        has_bindings=bool(op["config_snapshot"].get("bindings")),
        config_digest=op["config_digest"],
        config_blob_sha256=op["config_digest"],
        inherited_user_generation=op.get("inherited_user_generation"),
        inherited_origin=op.get("inherited_origin"),
        updated_at=now,
    )
    scope_acts[plugin_id] = activation
    for key, mounts in op.get("stale_workdir_mounts", {}).items():
        overrides = state.activations[key]
        local = overrides[plugin_id]
        overrides[plugin_id] = replace(local, choices=local.choices.mark_stale(mounts))
    for key in op.get("deactivated_workdirs", ()):
        overrides = state.activations[key]
        overrides[plugin_id] = replace(overrides[plugin_id], enabled=False, selected_roots=(), updated_at=now)
    for key in op.get("invalidated_workdirs", ()):
        overrides = state.activations[key]
        overrides[plugin_id] = replace(overrides[plugin_id], inherited_user_generation=None)
    for key in op.get("preserved_workdirs", ()):
        overrides = state.activations[key]
        overrides[plugin_id] = replace(overrides[plugin_id], inherited_user_generation=op["activation_generation"])


def _planned_tree(state: PluginState, plan: PlanDocument) -> str | None:
    op = plan.operation
    if op is None:
        # An unchanged revision can still have a missing or damaged package cache.
        if plan.action == "update":
            return state.installations[plan.target_scope][plan.plugin_id].tree_sha256
        return None
    if op["op"] in ("disable", "uninstall"):
        return None
    return op.get("target_revision", op)["tree_sha256"]


def _prepare_content(
    store: PluginStore, state: PluginState, plan: PlanDocument, fetched: FetchedSource | None, *, preview: bool = False
) -> None:
    """Match fetched content to the plan. Only apply publishes live content and settings."""

    def recheck(tree: str, graph: dict[str, Any]) -> None:
        _, files = store.read_verified_tree(tree)
        verify_graph(parse_package_manifest(files), state, store, plan.target_scope, graph)

    tree = _planned_tree(state, plan)
    if fetched is not None and fetched.tree.tree_sha256 != tree:
        raise PlanError("Fetched content differs from the preview.", code="plan_digest_mismatch")
    op = plan.operation
    # Even an unchanged enable depends on the tree and settings still being readable.
    if op is None and plan.action == "enable":
        inst, act = select_activation(state, plan.target_scope, plan.plugin_id)
        if inst is None or act is None or not act.enabled:
            raise PlanStaleError("The activation is unavailable. Preview the command again.")
        if graph := store.get_blob(act.config_digest).get("bindings"):
            recheck(inst.tree_sha256, graph)
        else:
            store.verify_tree(inst.tree_sha256)
        return
    if tree is None:
        return
    if fetched is not None:
        store.publish_tree(fetched.tree, preview=preview)
    elif not preview and plan.action in ("install", "update"):
        store.promote_preview(tree)
    else:
        store.verify_tree(tree)
    if preview or op is None or op["op"] == "update_ref":
        return
    # State revision pins the records, but their cached snapshots can disappear
    # independently. Check the grants we are about to reuse outside the state lock.
    if op["op"] == "clear_override":
        parent = state.activations.get(USER_SCOPE_KEY, {}).get(plan.plugin_id)
        if parent and parent.enabled:
            graph = store.get_blob(parent.config_digest).get("bindings")
            if graph:
                recheck(tree, graph)
        return
    for key in op.get("preserved_workdirs", ()):
        store.get_blob(state.activations[key][plan.plugin_id].config_digest)
    snapshot = op.get("config_snapshot")
    if isinstance(snapshot, dict) and (graph := snapshot.get("bindings")):
        recheck(tree, graph)
    digest = op.get("config_digest")
    if (
        not isinstance(snapshot, dict)
        or store.put_blob(snapshot) != digest
        or any(
            grant.get("config_digest") != digest
            or grant.get("tree_sha256") != tree
            or grant.get("auth_scope") != plan.target_scope
            or grant.get("plugin_id") != plan.plugin_id
            for grant in plan.grants_to_issue
        )
    ):
        raise PlanError("Configuration does not match the plan.", code="plan_digest_mismatch")


def _check_baseline(state: PluginState, plan: PlanDocument) -> ApplyReceipt | None:
    """A retry returns its receipt even when later commits have advanced the revision."""
    receipt = state.find_receipt(plan.plan_digest)
    if receipt is not None:
        return receipt
    state.check_writable()
    if state.generation != plan.state_generation or state.revision != plan.state_revision:
        raise PlanStaleError("Plugin state changed since preview. Preview the command again.")
    if plan.target_scope_kind == "workdir":
        try:
            target = (
                state.resolve_scope(None, None, scope_id=plan.target_scope)
                if plan.offline
                else state.resolve_scope("workdir", plan.scope_entity.primary_cwd)
            )
        except StateError as exc:
            raise PlanStaleError("Working directory availability changed. Preview the command again.") from exc
        if target != plan.scope_entity:
            raise PlanStaleError("Working directory changed since preview. Preview the command again.")
    return None


def apply_plan(
    config_dir: Path,
    plan: PlanDocument,
    *,
    fetched_source: FetchedSource | None = None,
    confirm_digest: str | None = None,
    interactive_confirm: bool = False,
) -> ApplyReceipt:
    """Atomically apply *plan* after verifying digest, confirmation, store objects, and state baseline."""
    if plan.purpose != "apply":
        raise PlanError(
            f"Cannot apply a plan with purpose={plan.purpose!r}; expected 'apply'.",
            code="invalid_plan_purpose",
        )

    recomputed_digest = plan.compute_digest()
    if plan.plan_digest != recomputed_digest:
        raise PlanError(
            "Plan digest does not match canonical plan contents (plan may have been tampered with).",
            code="plan_digest_mismatch",
        )

    if (
        (plan.requires_confirmation or confirm_digest is not None)
        and not interactive_confirm
        and (not confirm_digest or confirm_digest.strip() != recomputed_digest)
    ):
        raise AuthorizationError(
            f"Confirmation required. Re-run with --confirm {recomputed_digest}",
            code="confirmation_required",
        )

    state = load_state(config_dir)
    receipt = _check_baseline(state, plan)
    if receipt is not None:
        return receipt

    _prepare_content(PluginStore(config_dir), state, plan, fetched_source)

    with state_lock(config_dir):
        state = load_state(config_dir)
        receipt = _check_baseline(state, plan)
        if receipt is not None:
            return receipt

        now = utc_now_iso()
        if plan.operation is not None:
            state.scopes.setdefault(plan.target_scope, plan.scope_entity)
            _apply_operation(state, plan.operation, now)
            # Grant IDs are never reused. Absence invalidates old pins.
            for gid in plan.grants_to_revoke:
                state.grants.pop(gid, None)
            for spec in plan.grants_to_issue:
                gid = f"gr_{secrets.token_hex(12)}"
                state.grants[gid] = GrantRecord.from_dict(
                    {
                        **spec,
                        "grant_id": gid,
                        "state_generation": state.generation,
                        "config_blob_sha256": spec["config_digest"],
                        "granted_at": now,
                    }
                )
            state.revision += 1
        receipt = ApplyReceipt(
            plan_digest=recomputed_digest,
            purpose="apply",
            state_generation=state.generation,
            committed_revision=state.revision,
            target_scope=plan.target_scope,
            summary=(
                f"{plan.action} {plan.plugin_id} in {plan.target_scope}"
                if plan.operation is not None
                else f"No changes for {plan.plugin_id} in {plan.target_scope}"
            ),
            applied_at=now,
            runtime_effect=plan.runtime_effect,
        )
        if plan.operation is not None:
            state.append_receipt(receipt)
            save_state_locked(config_dir, state)
        return receipt


__all__ = [
    "PlanDocument",
    "apply_plan",
    "plan_configure",
    "plan_disable",
    "plan_enable",
    "plan_fetched_install",
    "plan_install",
    "plan_rollback",
    "plan_uninstall",
    "plan_update",
    "read_plan_file",
    "write_plan_file",
]

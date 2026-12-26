# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Single authoritative plugin state store with FileLock serialization, backup, and recovery."""

from __future__ import annotations

import json
import secrets
from collections.abc import Generator
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Final

from chrys.foundation import guard
from chrys.foundation.models.plugins import (
    PLUGIN_STATE_SCHEMA_VERSION,
    USER_SCOPE_KEY,
    CanonicalOrigin,
    ComponentRef,
    ConsumerPath,
    ScopeEntity,
    ScopeKind,
    load_plugin_json,
    path_safe_key,
)
from chrys.foundation.platform.files import (
    atomic_write_owner_only_text,
    read_owner_verified_bounded,
)
from chrys.foundation.util.lock import FileLock
from chrys.service.plugins.bindings import Choices
from chrys.service.plugins.errors import (
    StateCorruptionError,
    StateError,
    StateReadOnlyError,
)
from chrys.service.plugins.scope import (
    derive_workdir_scope_key,
    make_user_scope_entity,
    probe_directory_entity,
)
from chrys.service.plugins.store import ensure_owner_dir, plugins_root_dir

HOST_WRITE_CAPABILITIES: Final[frozenset[str]] = frozenset(
    {"core_v1", "skill_text", "shortcut_text", "inherited_selection", "bindings", "bundle_sharing"}
)
_MAX_STATE_BYTES: Final = 16 * 1024 * 1024
_MAX_RECEIPTS: Final = 100
_STATE_LOCK_TIMEOUT_SECONDS: Final = 30.0


def _check_write_capabilities(required: tuple[str, ...], supported: frozenset[str] = HOST_WRITE_CAPABILITIES) -> None:
    missing = sorted(set(required) - supported)
    if missing:
        raise StateReadOnlyError(
            f"Plugin state requires unsupported write capabilities {missing}.",
            missing_capabilities=missing,
        )


def _boolean(data: dict[str, Any], key: str) -> bool:
    value = data[key]
    if not isinstance(value, bool):
        raise StateCorruptionError(f"Plugin state field {key!r} must be a boolean.")
    return value


def _generation(value: Any) -> int:
    if type(value) is not int or value < 1:
        raise StateCorruptionError("Invalid plugin activation generation.")
    return value


def _roots(data: dict[str, Any], key: str) -> tuple[str, ...]:
    roots = data.get(key, [])
    if (
        not isinstance(roots, list)
        or not all(isinstance(item, str) and item for item in roots)
        or len(set(roots)) != len(roots)
    ):
        raise StateCorruptionError(f"Plugin state field {key!r} must be a list of distinct component IDs.")
    return tuple(roots)


def utc_now_iso() -> str:
    """Return an ISO-8601 UTC timestamp string."""
    return datetime.now(UTC).isoformat()


@dataclass(frozen=True, slots=True)
class RevisionSnapshot:
    """Recorded historical revision for rollback support."""

    origin: CanonicalOrigin
    revision: str
    tree_sha256: str
    display_version: str
    transport_sha256: str | None = None
    git_ref: str | None = None
    installed_at: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "origin": self.origin.to_dict(),
            "revision": self.revision,
            "tree_sha256": self.tree_sha256,
            "display_version": self.display_version,
            "transport_sha256": self.transport_sha256,
            "git_ref": self.git_ref,
            "installed_at": self.installed_at,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> RevisionSnapshot:
        return cls(
            origin=CanonicalOrigin.from_dict(data["origin"]),
            revision=str(data["revision"]),
            tree_sha256=str(data["tree_sha256"]),
            display_version=str(data.get("display_version", "")),
            transport_sha256=str(data["transport_sha256"]) if data.get("transport_sha256") else None,
            git_ref=str(data["git_ref"]) if data.get("git_ref") else None,
            installed_at=str(data.get("installed_at", "")),
        )


@dataclass(frozen=True, slots=True)
class InstallationRecord:
    """Installed plugin revision in a specific scope."""

    plugin_id: str
    scope_key: str
    origin: CanonicalOrigin
    revision: str
    tree_sha256: str
    display_version: str
    data_domain: str
    transport_sha256: str | None = None
    git_ref: str | None = None
    installed_at: str = ""
    updated_at: str = ""
    previous_revisions: tuple[RevisionSnapshot, ...] = ()

    def snapshot(self) -> RevisionSnapshot:
        """Preserve only the current source and revision, never the history itself."""
        return RevisionSnapshot(
            origin=self.origin,
            revision=self.revision,
            tree_sha256=self.tree_sha256,
            display_version=self.display_version,
            transport_sha256=self.transport_sha256,
            git_ref=self.git_ref,
            installed_at=self.installed_at,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "plugin_id": self.plugin_id,
            "scope_key": self.scope_key,
            "origin": self.origin.to_dict(),
            "revision": self.revision,
            "tree_sha256": self.tree_sha256,
            "display_version": self.display_version,
            "data_domain": self.data_domain,
            "transport_sha256": self.transport_sha256,
            "git_ref": self.git_ref,
            "installed_at": self.installed_at,
            "updated_at": self.updated_at,
            "previous_revisions": [item.to_dict() for item in self.previous_revisions],
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> InstallationRecord:
        return cls(
            plugin_id=str(data["plugin_id"]),
            scope_key=str(data["scope_key"]),
            origin=CanonicalOrigin.from_dict(data["origin"]),
            revision=str(data["revision"]),
            tree_sha256=str(data["tree_sha256"]),
            display_version=str(data.get("display_version", "")),
            data_domain=str(data["data_domain"]),
            transport_sha256=str(data["transport_sha256"]) if data.get("transport_sha256") else None,
            git_ref=str(data["git_ref"]) if data.get("git_ref") else None,
            installed_at=str(data.get("installed_at", "")),
            updated_at=str(data.get("updated_at", "")),
            previous_revisions=tuple(RevisionSnapshot.from_dict(item) for item in data.get("previous_revisions", ())),
        )


@dataclass(frozen=True, slots=True)
class ActivationRecord:
    """Scope-level activation, root selection, mask, and settings overrides."""

    plugin_id: str
    scope_key: str
    enabled: bool = False
    masked: bool = False
    activation_generation: int = 1
    selected_roots: tuple[str, ...] = ()
    excluded_roots: tuple[str, ...] = ()
    selection_inherited: bool = False
    explicit_empty_selection: bool = False
    settings_overrides: dict[str, Any] = field(default_factory=dict)
    choices: Choices = field(default_factory=Choices)
    has_bindings: bool = False
    config_digest: str = ""
    config_blob_sha256: str = ""
    inherited_user_generation: int | None = None
    inherited_origin: str | None = None
    updated_at: str = ""

    @property
    def has_dormant_selection(self) -> bool:
        """Adding a binding must not reactivate a previously disabled selection."""
        return not self.enabled and bool(
            self.masked or self.selected_roots or self.explicit_empty_selection or self.choices.mounts
        )

    @property
    def has_local_selection(self) -> bool:
        """Roots captured for a settings grant do not express a workdir selection."""
        return bool(
            self.excluded_roots
            or self.explicit_empty_selection
            or (self.selected_roots and not self.selection_inherited)
        )

    @property
    def has_choices(self) -> bool:
        """A mask alone leaves the directory free to resume user inheritance."""
        return self.has_local_selection or bool(self.settings_overrides) or not self.choices.empty

    @property
    def is_empty(self) -> bool:
        """An empty activation has no effect on inheritance or future selections."""
        return not (self.enabled or self.masked or self.has_choices)

    def inherits_from(self, installation: InstallationRecord, parent: ActivationRecord | None) -> bool:
        """A directory override is bound to one live user activation."""
        return (
            parent is not None
            and parent.enabled
            and not parent.masked
            and self.inherited_origin == installation.origin.canonical
            and self.inherited_user_generation == parent.activation_generation
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "plugin_id": self.plugin_id,
            "scope_key": self.scope_key,
            "enabled": self.enabled,
            "masked": self.masked,
            "activation_generation": self.activation_generation,
            "selected_roots": list(self.selected_roots),
            "excluded_roots": list(self.excluded_roots),
            "selection_inherited": self.selection_inherited,
            **({"explicit_empty_selection": True} if self.explicit_empty_selection else {}),
            "settings_overrides": dict(self.settings_overrides),
            "choices": self.choices.to_dict(),
            "has_bindings": self.has_bindings,
            "config_digest": self.config_digest,
            "config_blob_sha256": self.config_blob_sha256,
            "inherited_user_generation": self.inherited_user_generation,
            "inherited_origin": self.inherited_origin,
            "updated_at": self.updated_at,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ActivationRecord:
        overrides = data.get("settings_overrides", {})
        if not isinstance(overrides, dict):
            raise StateCorruptionError("Plugin setting overrides must be an object.")
        return cls(
            plugin_id=str(data["plugin_id"]),
            scope_key=str(data["scope_key"]),
            enabled=_boolean(data, "enabled"),
            masked=_boolean(data, "masked"),
            activation_generation=_generation(data.get("activation_generation", 1)),
            selected_roots=_roots(data, "selected_roots"),
            excluded_roots=_roots(data, "excluded_roots"),
            explicit_empty_selection="explicit_empty_selection" in data and _boolean(data, "explicit_empty_selection"),
            # Older snapshots cannot distinguish copied roots from explicit choices.
            selection_inherited=_boolean(data, "selection_inherited") if "selection_inherited" in data else False,
            settings_overrides=dict(overrides),
            choices=Choices.read(data.get("choices", {})),
            has_bindings=_boolean(data, "has_bindings") if "has_bindings" in data else False,
            config_digest=str(data.get("config_digest", "")),
            config_blob_sha256=str(data.get("config_blob_sha256", "")),
            inherited_origin=data.get("inherited_origin"),
            inherited_user_generation=(
                _generation(data["inherited_user_generation"])
                if data.get("inherited_user_generation") is not None
                else None
            ),
            updated_at=str(data.get("updated_at", "")),
        )


@dataclass(frozen=True, slots=True)
class GrantRecord:
    """Explicit authorization grant pinning scope, origin, revision, tree, path, and config."""

    grant_id: str
    auth_scope: str
    plugin_id: str
    origin: str
    revision: str
    tree_sha256: str
    component_ref: ComponentRef
    consumer_path: ConsumerPath
    activation_generation: int
    state_generation: str
    config_digest: str = ""
    config_blob_sha256: str = ""
    granted_at: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "grant_id": self.grant_id,
            "auth_scope": self.auth_scope,
            "plugin_id": self.plugin_id,
            "origin": self.origin,
            "revision": self.revision,
            "tree_sha256": self.tree_sha256,
            "component_ref": self.component_ref.to_dict(),
            "consumer_path": self.consumer_path.to_dict(),
            "activation_generation": self.activation_generation,
            "state_generation": self.state_generation,
            "config_digest": self.config_digest,
            "config_blob_sha256": self.config_blob_sha256,
            "granted_at": self.granted_at,
            "revoked": False,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> GrantRecord:
        return cls(
            grant_id=str(data["grant_id"]),
            auth_scope=str(data["auth_scope"]),
            plugin_id=str(data["plugin_id"]),
            origin=str(data["origin"]),
            revision=str(data["revision"]),
            tree_sha256=str(data["tree_sha256"]),
            component_ref=ComponentRef.from_dict(data["component_ref"]),
            consumer_path=ConsumerPath.from_dict(data["consumer_path"]),
            activation_generation=_generation(data["activation_generation"]),
            state_generation=str(data["state_generation"]),
            config_digest=str(data.get("config_digest", "")),
            config_blob_sha256=str(data.get("config_blob_sha256", "")),
            granted_at=str(data.get("granted_at", "")),
        )


@dataclass(frozen=True, slots=True)
class ApplyReceipt:
    """Bounded commit receipt stored in authoritative state and queryable by plan digest."""

    plan_digest: str
    purpose: str
    state_generation: str
    committed_revision: int
    target_scope: str
    summary: str
    applied_at: str
    runtime_effect: str = "next_turn_or_reload"

    def to_dict(self) -> dict[str, Any]:
        return {
            "plan_digest": self.plan_digest,
            "purpose": self.purpose,
            "state_generation": self.state_generation,
            "committed_revision": self.committed_revision,
            "target_scope": self.target_scope,
            "summary": self.summary,
            "applied_at": self.applied_at,
            "runtime_effect": self.runtime_effect,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ApplyReceipt:
        return cls(
            plan_digest=str(data["plan_digest"]),
            purpose=str(data.get("purpose", "apply")),
            state_generation=str(data["state_generation"]),
            committed_revision=int(data["committed_revision"]),
            target_scope=str(data["target_scope"]),
            summary=str(data.get("summary", "")),
            applied_at=str(data.get("applied_at", "")),
            runtime_effect=str(data.get("runtime_effect", "next_turn_or_reload")),
        )


@dataclass(slots=True)
class PluginState:
    """In-memory representation of ``<config_dir>/plugins/state.json``."""

    schema_version: int = PLUGIN_STATE_SCHEMA_VERSION
    generation: str = field(default_factory=lambda: secrets.token_hex(16))
    revision: int = 0
    required_write_capabilities: tuple[str, ...] = ("core_v1",)
    scopes: dict[str, ScopeEntity] = field(default_factory=lambda: {USER_SCOPE_KEY: make_user_scope_entity()})
    installations: dict[str, dict[str, InstallationRecord]] = field(default_factory=dict)
    activations: dict[str, dict[str, ActivationRecord]] = field(default_factory=dict)
    grants: dict[str, GrantRecord] = field(default_factory=dict)
    receipts: list[ApplyReceipt] = field(default_factory=list)
    persisted: bool = False

    def resolve_scope(
        self, scope: ScopeKind | None, primary_cwd: str | Path | None, *, scope_id: str | None = None
    ) -> ScopeEntity:
        """Resolve one target against this snapshot. Only offline management may supply an ID."""
        if scope_id is not None:
            if scope is not None or primary_cwd is not None:
                raise StateError("Cannot combine a scope ID with a live target.", code="invalid_scope_id")
            registered = self.scopes.get(scope_id)
            if registered is None or registered.kind != "workdir":
                raise StateError(f"Unknown workdir scope {scope_id!r}.", code="unknown_scope_id")
            if self.scope_is_live(registered):
                raise StateError(
                    "This working directory is online. Use --scope workdir and -C instead of --scope-id.",
                    code="scope_online",
                )
            return registered
        if scope == "user":
            return self.scopes[USER_SCOPE_KEY]
        if scope != "workdir" or primary_cwd is None:
            raise StateError("Select a user scope or a working directory.", code="missing_scope")
        proof = probe_directory_entity(primary_cwd)
        key = derive_workdir_scope_key(proof)
        existing = self.scopes.get(key)
        if existing is None:
            return ScopeEntity(key, "workdir", proof.resolved_path, proof)
        if existing.entity != proof or existing.primary_cwd != proof.resolved_path:
            raise StateError("The registered directory identity has changed.", code="workdir_entity_mismatch")
        return existing

    def installed_origins(self, scope: str) -> set[CanonicalOrigin]:
        """Protect sources in both layers, including inactive and shadowed installations."""
        return {inst.origin for key in {scope, USER_SCOPE_KEY} for inst in self.installations.get(key, {}).values()}

    def scope_is_live(self, scope: ScopeEntity) -> bool:
        """A registered ID remains manageable after its physical directory disappears."""
        if scope.kind == "user":
            return True
        try:
            return self.resolve_scope("workdir", scope.primary_cwd) == scope
        except StateError:
            return False

    def find_receipt(self, plan_digest: str) -> ApplyReceipt | None:
        for receipt in self.receipts:
            if (
                receipt.plan_digest == plan_digest
                and receipt.state_generation == self.generation
                and receipt.committed_revision <= self.revision
            ):
                return receipt
        return None

    def append_receipt(self, receipt: ApplyReceipt) -> None:
        self.receipts.append(receipt)
        if len(self.receipts) > _MAX_RECEIPTS:
            del self.receipts[:-_MAX_RECEIPTS]

    def check_writable(self, host_capabilities: frozenset[str] = HOST_WRITE_CAPABILITIES) -> None:
        _check_write_capabilities(self.required_write_capabilities, host_capabilities)

    def _write_capabilities(self) -> set[str]:
        # Older writers cannot preserve copied selections. Release that requirement with the last override.
        required = set(self.required_write_capabilities)
        if any(act.selection_inherited for records in self.activations.values() for act in records.values()):
            required.add("inherited_selection")
        else:
            required.discard("inherited_selection")
        if any(a.has_bindings or not a.choices.empty for acts in self.activations.values() for a in acts.values()):
            required.add("bindings")
        else:
            required.discard("bindings")
        if any(
            i.origin.carrier == "offline" for installs in self.installations.values() for i in installs.values()
        ) or any(
            a.explicit_empty_selection or (a.selection_inherited and not a.has_choices)
            for acts in self.activations.values()
            for a in acts.values()
        ):
            required.add("bundle_sharing")
        else:
            required.discard("bundle_sharing")
        return required

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": self.schema_version,
            "generation": self.generation,
            "revision": self.revision,
            "required_write_capabilities": sorted(self._write_capabilities()),
            "scopes": {k: v.to_dict() for k, v in sorted(self.scopes.items())},
            "installations": {
                sk: {pid: rec.to_dict() for pid, rec in sorted(recs.items())}
                for sk, recs in sorted(self.installations.items())
            },
            "activations": {
                sk: {pid: rec.to_dict() for pid, rec in sorted(recs.items())}
                for sk, recs in sorted(self.activations.items())
            },
            "grants": {gid: rec.to_dict() for gid, rec in sorted(self.grants.items())},
            "receipts": [item.to_dict() for item in self.receipts[-_MAX_RECEIPTS:]],
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any], *, persisted: bool = True) -> PluginState:
        if not isinstance(data, dict):
            raise StateCorruptionError("Plugin state root must be a JSON object.")
        schema_version = data.get("schema_version")
        if type(schema_version) is not int:
            raise StateCorruptionError("Plugin state schema_version must be an integer.")
        if schema_version != PLUGIN_STATE_SCHEMA_VERSION:
            raise StateReadOnlyError(
                f"Unsupported plugin state schema_version {schema_version!r} (expected {PLUGIN_STATE_SCHEMA_VERSION}).",
            )
        if not isinstance(data.get("generation"), str) or not data["generation"]:
            raise StateCorruptionError("Missing plugin state generation.")
        if type(data.get("revision")) is not int or data["revision"] < 0:
            raise StateCorruptionError("Invalid plugin state revision.")
        for field_name in ("scopes", "installations", "activations", "grants"):
            if not isinstance(data.get(field_name), dict):
                raise StateCorruptionError(f"Plugin state field {field_name!r} must be an object.")
        capabilities = data.get("required_write_capabilities")
        if not isinstance(capabilities, list) or not all(isinstance(cap, str) for cap in capabilities):
            raise StateCorruptionError("Invalid plugin write capabilities.")
        scopes: dict[str, ScopeEntity] = {}
        for sk, sval in data["scopes"].items():
            scope = ScopeEntity.from_dict(sval)
            if scope.scope_key != sk or (scope.kind == "user") != (sk == USER_SCOPE_KEY):
                raise StateCorruptionError("Mismatched plugin scope identity.")
            scopes[sk] = scope
        if USER_SCOPE_KEY not in scopes:
            raise StateCorruptionError("Missing plugin user scope.")

        installations: dict[str, dict[str, InstallationRecord]] = {}
        for sk, recs in data["installations"].items():
            installations[str(sk)] = {str(pid): InstallationRecord.from_dict(rval) for pid, rval in recs.items()}

        activations: dict[str, dict[str, ActivationRecord]] = {}
        for sk, recs in data["activations"].items():
            activations[str(sk)] = {str(pid): ActivationRecord.from_dict(rval) for pid, rval in recs.items()}

            for pid, act in activations[sk].items():
                if act.enabled and act.masked:
                    raise StateCorruptionError("An enabled activation cannot be masked.")
                if act.selection_inherited and (
                    sk == USER_SCOPE_KEY
                    or pid in installations.get(sk, {})
                    or not act.inherited_origin
                    or (not act.settings_overrides and act.choices.empty and not act.has_bindings)
                    or act.excluded_roots
                ):
                    raise StateCorruptionError("Invalid inherited workdir selection.")

        # Older snapshots can include revoked records. Never restore those as active.
        grants = {
            gid: GrantRecord.from_dict(raw) for gid, raw in data["grants"].items() if not _boolean(raw, "revoked")
        }
        for records in (installations, activations):
            for key, plugins in records.items():
                if key not in scopes or any(
                    record.scope_key != key or record.plugin_id != pid for pid, record in plugins.items()
                ):
                    raise StateCorruptionError("Mismatched plugin or scope identity.")
        if any(grant.grant_id != gid or grant.auth_scope not in scopes for gid, grant in grants.items()):
            raise StateCorruptionError("Mismatched plugin grant identity.")
        receipts = [ApplyReceipt.from_dict(item) for item in (data.get("receipts") or ())]
        return cls(
            schema_version=PLUGIN_STATE_SCHEMA_VERSION,
            generation=str(data["generation"]),
            revision=int(data["revision"]),
            required_write_capabilities=tuple(capabilities),
            scopes=scopes,
            installations=installations,
            activations=activations,
            grants=grants,
            receipts=receipts,
            persisted=persisted,
        )


def state_file_path(config_dir: Path) -> Path:
    return plugins_root_dir(config_dir) / "state.json"


def state_backup_path(config_dir: Path) -> Path:
    return plugins_root_dir(config_dir) / "state.json.bak"


def state_lock_path(config_dir: Path) -> Path:
    return plugins_root_dir(config_dir) / "state.lock"


def derive_data_domain(plugin_id: str, origin_canonical: str) -> str:
    """Derive a collision-resistant data domain key for ``(plugin_id, origin)``."""
    return path_safe_key({"plugin_id": plugin_id, "origin": origin_canonical}, prefix="dom_")


@contextmanager
def state_lock(config_dir: Path, *, timeout: float = _STATE_LOCK_TIMEOUT_SECONDS) -> Generator[None]:
    """Acquire the exclusive cross-process lock on ``plugins/state.lock``."""
    with ExitStack() as stack:
        with guard.host_storage():
            ensure_owner_dir(plugins_root_dir(config_dir))
            stack.enter_context(FileLock(state_lock_path(config_dir), timeout=timeout))
        yield


def _present(path: Path) -> bool:
    """An access error is not evidence that a state file is absent."""
    try:
        path.lstat()
    except FileNotFoundError:
        return False
    except OSError as exc:
        raise StateError(f"Cannot inspect {path.name}: {exc}", code="state_unreadable") from exc
    return True


def _read_state_file(path: Path) -> PluginState:
    """Decode the primary and backup with identical compatibility rules."""
    try:
        raw = read_owner_verified_bounded(path, max_bytes=_MAX_STATE_BYTES)
    except (OSError, ValueError) as exc:
        raise StateError(f"Cannot read {path.name}: {exc}", code="state_unreadable") from exc
    try:
        data = load_plugin_json(raw.decode("utf-8"))
    except (ValueError, RecursionError) as exc:
        raise StateCorruptionError(f"Invalid JSON in {path.name}: {exc}") from exc
    try:
        return PluginState.from_dict(data)
    except (
        StateCorruptionError,
        AttributeError,
        KeyError,
        TypeError,
        ValueError,
        OverflowError,
        RecursionError,
    ) as exc:
        # A newer writer may use a record shape we cannot decode. Never
        # offer to overwrite it as corruption, even if the backup is older.
        capabilities = data.get("required_write_capabilities") if isinstance(data, dict) else None
        if isinstance(capabilities, list) and all(isinstance(cap, str) for cap in capabilities):
            _check_write_capabilities(tuple(capabilities))
        raise StateCorruptionError(f"Invalid records in {path.name}: {exc}") from exc


@guard.host_storage()
def load_state(config_dir: Path) -> PluginState:
    """Read without initializing state. Preview caches alone do not prove a prior commit."""
    path = state_file_path(config_dir)
    if _present(path):
        return _read_state_file(path)
    if _present(state_backup_path(config_dir)):
        raise StateCorruptionError(
            "Missing state.json with a prior backup. Run explicit state recovery.",
            code="state_missing_with_evidence",
        )
    return PluginState()


@guard.host_storage()
def save_state_locked(config_dir: Path, state: PluginState) -> None:
    """Persist *state* atomically under ``state.lock``, updating ``state.json.bak`` first."""
    state.check_writable()
    ensure_owner_dir(plugins_root_dir(config_dir))
    path = state_file_path(config_dir)
    serialized = json.dumps(state.to_dict(), indent=2, sort_keys=True, ensure_ascii=True, allow_nan=False) + "\n"
    if len(serialized) > _MAX_STATE_BYTES:
        raise StateError("Plugin state exceeds the maximum size.", code="state_too_large")
    if state.persisted:
        existing = read_owner_verified_bounded(path, max_bytes=_MAX_STATE_BYTES)
        atomic_write_owner_only_text(state_backup_path(config_dir), existing.decode("utf-8"))
    atomic_write_owner_only_text(path, serialized)
    state.persisted = True


def ensure_empty_state_initialized(config_dir: Path) -> PluginState:
    """Short transaction registering an initial empty state generation if none exists yet."""
    with state_lock(config_dir):
        state = load_state(config_dir)
        if not state.persisted:
            save_state_locked(config_dir, state)
        return state


def recover_corrupted_state(config_dir: Path) -> PluginState:
    """Explicitly recover a corrupted or missing state with a fresh generation and zero restored grants."""
    with state_lock(config_dir):
        try:
            current = load_state(config_dir)
        except StateCorruptionError:
            pass
        else:
            if current.persisted:
                raise StateError("Plugin state is healthy.", code="state_recovery_not_needed")
            raise StateError("No prior plugin state to recover.", code="state_recovery_not_needed")
        backup = state_backup_path(config_dir)
        if not _present(backup):
            raise StateError("No backup available. The damaged state was left intact.", code="state_backup_missing")
        old = _read_state_file(backup)
        old.check_writable()
        now = utc_now_iso()
        # Keep dormant records for offline management. Enable rechecks the
        # directory, tree and settings before issuing any new grant.
        recovered = PluginState(
            revision=1,
            required_write_capabilities=old.required_write_capabilities,
            scopes=old.scopes,
            installations=old.installations,
            activations={
                sk: {
                    pid: replace(
                        act,
                        enabled=False,
                        masked=act.masked or (sk != USER_SCOPE_KEY and act.enabled),
                        activation_generation=1,
                        inherited_user_generation=None,
                        updated_at=now,
                    )
                    for pid, act in acts.items()
                }
                for sk, acts in old.activations.items()
            },
        )
        recovered.append_receipt(
            ApplyReceipt(
                plan_digest="recovery",
                purpose="apply",
                state_generation=recovered.generation,
                committed_revision=recovered.revision,
                target_scope=USER_SCOPE_KEY,
                summary="Recovered plugin state with fresh generation; all prior grants cleared.",
                applied_at=now,
                runtime_effect="immediate_revoke",
            )
        )
        save_state_locked(config_dir, recovered)
        return recovered


__all__ = [
    "HOST_WRITE_CAPABILITIES",
    "ActivationRecord",
    "ApplyReceipt",
    "GrantRecord",
    "InstallationRecord",
    "PluginState",
    "RevisionSnapshot",
    "derive_data_domain",
    "ensure_empty_state_initialized",
    "load_state",
    "recover_corrupted_state",
    "save_state_locked",
    "state_backup_path",
    "state_file_path",
    "state_lock",
    "state_lock_path",
    "utc_now_iso",
]

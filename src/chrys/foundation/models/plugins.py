# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Stdlib-only identity, scope, reference, pin, and diagnostic models for plugins."""

from __future__ import annotations

import hashlib
import json
import math
import re
from dataclasses import dataclass
from typing import Any, Literal

PLUGIN_API_VERSION = 1
PLUGIN_STATE_SCHEMA_VERSION = 1
PLUGIN_PLAN_SCHEMA_VERSION = 4

USER_SCOPE_KEY = "user"
MANAGED_PLUGIN_HISTORY_KEY = "managed_plugin_influence"
MANAGED_SHORTCUT_RETRY_PIN_KEY = "managed_shortcut_retry_pin"

type ScopeKind = Literal["user", "workdir"]
type SourceCarrier = Literal["dir", "zip", "https", "git"]
type DiagnosticStage = Literal[
    "fetch",
    "validate",
    "inspect",
    "resolve",
    "plan",
    "apply",
    "runtime",
]
type PlanPurpose = Literal["apply", "test"]

KNOWN_COMPONENT_KINDS: frozenset[str] = frozenset(
    {
        "skill",
        "mcp",
        "hook",
        "shortcut",
        "agent",
        "model",
        "extension",
        "workflow",
    }
)
KNOWN_RESOURCE_KINDS: frozenset[str] = frozenset({"file", "tree", "exec"})
TEXT_COMPONENT_KINDS: frozenset[str] = frozenset({"skill", "shortcut"})

_SLUG_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$")
_LOCAL_ID_RE = re.compile(r"^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$")
_HEX_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_GIT_COMMIT_RE = re.compile(r"^[0-9a-f]{40}$")
_DATA_FORMAT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$")
_QUALIFIED_ROUTE_RE = re.compile(
    r"^(?P<publisher>[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)"
    r"/(?P<package>[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)"
    r":(?P<kind>[a-z][a-z0-9_-]*)"
    r"/(?P<local_id>[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?)$"
)


def load_plugin_json(raw: str | bytes) -> Any:
    """Decode plans, state and overrides without losing duplicate keys or accepting non-finite numbers."""

    def unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError("Duplicate JSON object key.")
        return result

    def finite_number(text: str) -> float:
        value = float(text)
        if not math.isfinite(value):
            raise ValueError("JSON numbers must be finite.")
        return value

    return json.loads(raw, object_pairs_hook=unique_object, parse_constant=finite_number, parse_float=finite_number)


def canonical_json_bytes(value: Any) -> bytes:
    """Serialize *value* to canonical deterministic UTF-8 JSON bytes."""
    return json.dumps(
        value,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
        allow_nan=False,
    ).encode("utf-8")


def canonical_sha256(value: Any) -> str:
    """Compute a SHA-256 hex digest over canonical JSON encoding of *value*."""
    return hashlib.sha256(canonical_json_bytes(value)).hexdigest()


def path_safe_key(identity: Any, *, prefix: str = "p_") -> str:
    """Derive a collision-resistant path-safe key from a full structured identity."""
    return f"{prefix}{canonical_sha256(identity)[:24]}"


def validate_plugin_id(value: str) -> tuple[str, str]:
    """Validate ``publisher/name`` and return ``(publisher, name)``."""
    if not isinstance(value, str) or value.count("/") != 1:
        raise ValueError(f"Invalid plugin id {value!r}: expected 'publisher/name'.")
    publisher, name = value.split("/", 1)
    if not _SLUG_RE.fullmatch(publisher) or not _SLUG_RE.fullmatch(name):
        raise ValueError(
            f"Invalid plugin id {value!r}: publisher and name must be lowercase alphanumeric/hyphen slugs (1-64 chars)."
        )
    return publisher, name


def validate_member_id(value: str, *, allowed_kinds: frozenset[str] | None = None) -> tuple[str, str]:
    """Validate a ``kind/local-id`` component or resource identifier."""
    if not isinstance(value, str) or value.count("/") != 1:
        raise ValueError(f"Invalid identifier {value!r}: expected 'kind/local-id'.")
    kind, local_id = value.split("/", 1)
    if not kind or not re.fullmatch(r"^[a-z][a-z0-9_-]{0,31}$", kind):
        raise ValueError(f"Invalid kind {kind!r} in identifier {value!r}.")
    if allowed_kinds is not None and kind not in allowed_kinds:
        raise ValueError(f"Unsupported kind {kind!r} in identifier {value!r}.")
    if not _LOCAL_ID_RE.fullmatch(local_id):
        raise ValueError(
            f"Invalid local id {local_id!r} in identifier {value!r}: must use lowercase letters, digits, '.', '_' or '-'."
        )
    return kind, local_id


def validate_data_format(value: str) -> str:
    """Validate a bounded non-empty data_format token."""
    if not isinstance(value, str) or not _DATA_FORMAT_RE.fullmatch(value):
        raise ValueError(f"Invalid data_format {value!r}: expected 1-32 safe characters.")
    return value


def is_valid_sha256(value: str) -> bool:
    """Return whether *value* is a lowercase 64-hex SHA-256 digest."""
    return isinstance(value, str) and bool(_HEX_SHA256_RE.fullmatch(value))


def is_valid_git_commit(value: str) -> bool:
    """Return whether *value* is a full 40-hex Git commit SHA."""
    return isinstance(value, str) and bool(_GIT_COMMIT_RE.fullmatch(value))


@dataclass(frozen=True, slots=True)
class QualifiedPluginRoute:
    """Parsed ``<publisher>/<package>:<kind>/<local-id>`` slash route token."""

    plugin_id: str
    kind: str
    local_id: str

    @property
    def component_id(self) -> str:
        return f"{self.kind}/{self.local_id}"

    @property
    def route(self) -> str:
        return f"{self.plugin_id}:{self.component_id}"


def parse_qualified_plugin_route(token: str) -> QualifiedPluginRoute | None:
    """Parse ``publisher/package:kind/local-id`` (without leading ``/``); return ``None`` if not one."""
    match = _QUALIFIED_ROUTE_RE.fullmatch(token)
    if match is None:
        return None
    return QualifiedPluginRoute(
        plugin_id=f"{match.group('publisher')}/{match.group('package')}",
        kind=match.group("kind"),
        local_id=match.group("local_id"),
    )


def looks_like_qualified_plugin_route(token: str) -> bool:
    """Return whether *token* uses the plugin-qualified ``<id>:<component>`` syntax.

    Used to ensure malformed or unknown plugin-qualified routes fail closed
    instead of falling through to the model as plain text.
    """
    if ":" not in token or "/" not in token:
        return False
    left, right = token.split(":", 1)
    return "/" in left and "/" in right


@dataclass(frozen=True, slots=True)
class CanonicalOrigin:
    """Canonical source identity separating carrier from logical locator."""

    carrier: SourceCarrier
    locator: str
    subdir: str = ""

    @property
    def canonical(self) -> str:
        # The first literal '#' separates the locator from the package root.
        locator = self.locator.replace("%", "%25").replace("#", "%23")
        base = f"{self.carrier}:{locator}"
        return f"{base}#{self.subdir}" if self.subdir else base

    def to_dict(self) -> dict[str, Any]:
        return {
            "carrier": self.carrier,
            "locator": self.locator,
            "subdir": self.subdir,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> CanonicalOrigin:
        carrier = data["carrier"]
        if carrier not in ("dir", "zip", "https", "git"):
            raise ValueError(f"Unsupported origin carrier: {carrier!r}")
        return cls(
            carrier=carrier,
            locator=str(data["locator"]),
            subdir=str(data.get("subdir", "")),
        )


@dataclass(frozen=True, slots=True)
class ComponentRef:
    """Versioned, unambiguous identity for a plugin component."""

    plugin_id: str
    origin: str
    component_id: str
    version: int = 1

    @property
    def kind(self) -> str:
        return self.component_id.split("/", 1)[0]

    @property
    def local_id(self) -> str:
        return self.component_id.split("/", 1)[1]

    @property
    def qualified_route(self) -> str:
        return f"{self.plugin_id}:{self.component_id}"

    def to_dict(self) -> dict[str, Any]:
        return {
            "v": self.version,
            "plugin_id": self.plugin_id,
            "origin": self.origin,
            "component_id": self.component_id,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ComponentRef:
        return cls(
            plugin_id=str(data["plugin_id"]),
            origin=str(data["origin"]),
            component_id=str(data["component_id"]),
            version=int(data.get("v", 1)),
        )


@dataclass(frozen=True, slots=True)
class ResourceRef:
    """Versioned identity for an immutable plugin resource."""

    plugin_id: str
    origin: str
    resource_id: str
    version: int = 1

    def to_dict(self) -> dict[str, Any]:
        return {
            "v": self.version,
            "plugin_id": self.plugin_id,
            "origin": self.origin,
            "resource_id": self.resource_id,
        }


@dataclass(frozen=True, slots=True)
class NativeRef:
    """Identity for a native (non-plugin) host component."""

    kind: str
    source: str
    scope: ScopeKind
    native_id: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "source": self.source,
            "scope": self.scope,
            "native_id": self.native_id,
        }


@dataclass(frozen=True, slots=True)
class ConsumerHop:
    """One hop in a ConsumerPath from root consumer to provider."""

    slot: str
    instance_id: str
    provider_ref: ComponentRef

    def to_dict(self) -> dict[str, Any]:
        return {
            "slot": self.slot,
            "instance_id": self.instance_id,
            "provider_ref": self.provider_ref.to_dict(),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ConsumerHop:
        return cls(
            slot=str(data["slot"]),
            instance_id=str(data["instance_id"]),
            provider_ref=ComponentRef.from_dict(data["provider_ref"]),
        )


@dataclass(frozen=True, slots=True)
class ConsumerPath:
    """Root consumer or discovery entry plus explicit dependency hops."""

    root: str
    hops: tuple[ConsumerHop, ...] = ()

    @property
    def canonical_key(self) -> str:
        return path_safe_key(self.to_dict(), prefix="cp_")

    def to_dict(self) -> dict[str, Any]:
        return {
            "root": self.root,
            "hops": [hop.to_dict() for hop in self.hops],
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ConsumerPath:
        return cls(
            root=str(data["root"]),
            hops=tuple(ConsumerHop.from_dict(item) for item in data.get("hops", ())),
        )


@dataclass(frozen=True, slots=True)
class BindingRef:
    """Execution scope + ConsumerPath identifying one concrete component use."""

    execution_scope: str
    consumer_path: ConsumerPath
    version: int = 1

    @property
    def safe_key(self) -> str:
        return path_safe_key(self.to_dict(), prefix="p_")

    def to_dict(self) -> dict[str, Any]:
        return {
            "v": self.version,
            "execution_scope": self.execution_scope,
            "consumer_path": self.consumer_path.to_dict(),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> BindingRef:
        return cls(
            execution_scope=str(data["execution_scope"]),
            consumer_path=ConsumerPath.from_dict(data["consumer_path"]),
            version=int(data.get("v", 1)),
        )


@dataclass(frozen=True, slots=True)
class DirectoryEntityProof:
    """Platform-specific physical directory identity proof."""

    platform: str
    resolved_path: str
    device: int
    inode: int
    path_bound_only: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "platform": self.platform,
            "resolved_path": self.resolved_path,
            "device": self.device,
            "inode": self.inode,
            "path_bound_only": self.path_bound_only,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> DirectoryEntityProof:
        return cls(
            platform=str(data["platform"]),
            resolved_path=str(data["resolved_path"]),
            device=int(data["device"]),
            inode=int(data["inode"]),
            path_bound_only=bool(data.get("path_bound_only", False)),
        )


@dataclass(frozen=True, slots=True)
class ScopeEntity:
    """Registered workdir or user scope entity in authoritative state."""

    scope_key: str
    kind: ScopeKind
    primary_cwd: str = ""
    entity: DirectoryEntityProof | None = None
    created_at: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "scope_key": self.scope_key,
            "kind": self.kind,
            "primary_cwd": self.primary_cwd,
            "entity": self.entity.to_dict() if self.entity is not None else None,
            "created_at": self.created_at,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ScopeEntity:
        raw_entity = data.get("entity")
        kind = data["kind"]
        if kind not in ("user", "workdir"):
            raise ValueError(f"Unsupported scope kind: {kind!r}")
        return cls(
            scope_key=str(data["scope_key"]),
            kind=kind,
            primary_cwd=str(data.get("primary_cwd", "")),
            entity=DirectoryEntityProof.from_dict(raw_entity) if isinstance(raw_entity, dict) else None,
            created_at=str(data.get("created_at", "")),
        )


def same_pin_data(left: object, right: object) -> bool:
    """Compare serialized pins without Python equating true, 1 and 1.0."""
    if left is None or right is None:
        return left is right
    try:
        return canonical_json_bytes(left) == canonical_json_bytes(right)
    except TypeError, ValueError, OverflowError, RecursionError:
        return False


@dataclass(frozen=True, slots=True)
class ManagedComponentPin:
    """Pinned runtime identity and authorization proof for an admitted component."""

    execution_scope: str
    auth_scope: str
    component_ref: ComponentRef
    binding_ref: BindingRef
    revision: str
    tree_sha256: str
    grant_id: str
    activation_generation: int
    state_generation: str
    config_digest: str = ""
    config_blob_sha256: str = ""
    data_domain: str = ""
    data_format: str = "1"

    def to_dict(self) -> dict[str, Any]:
        return {
            "execution_scope": self.execution_scope,
            "auth_scope": self.auth_scope,
            "component_ref": self.component_ref.to_dict(),
            "binding_ref": self.binding_ref.to_dict(),
            "revision": self.revision,
            "tree_sha256": self.tree_sha256,
            "grant_id": self.grant_id,
            "activation_generation": self.activation_generation,
            "state_generation": self.state_generation,
            "config_digest": self.config_digest,
            "config_blob_sha256": self.config_blob_sha256,
            "data_domain": self.data_domain,
            "data_format": self.data_format,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ManagedComponentPin:
        return cls(
            execution_scope=str(data["execution_scope"]),
            auth_scope=str(data["auth_scope"]),
            component_ref=ComponentRef.from_dict(data["component_ref"]),
            binding_ref=BindingRef.from_dict(data["binding_ref"]),
            revision=str(data["revision"]),
            tree_sha256=str(data["tree_sha256"]),
            grant_id=str(data["grant_id"]),
            activation_generation=int(data["activation_generation"]),
            state_generation=str(data["state_generation"]),
            config_digest=str(data.get("config_digest", "")),
            config_blob_sha256=str(data.get("config_blob_sha256", "")),
            data_domain=str(data.get("data_domain", "")),
            data_format=str(data.get("data_format", "1")),
        )


@dataclass(frozen=True, slots=True)
class PluginDiagnostic:
    """Structured diagnostic with stable code, stage, scope, and blocking metadata."""

    code: str
    stage: DiagnosticStage
    message: str
    severity: Literal["error", "warning", "info"] = "error"
    scope: str = ""
    binding: str = ""
    field: str = ""
    dependency_chain: tuple[str, ...] = ()
    blocking_action: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "stage": self.stage,
            "severity": self.severity,
            "message": self.message,
            "scope": self.scope,
            "binding": self.binding,
            "field": self.field,
            "dependency_chain": list(self.dependency_chain),
            "blocking_action": self.blocking_action,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> PluginDiagnostic:
        stage = data["stage"]
        severity = data.get("severity", "error")
        return cls(
            code=str(data["code"]),
            stage=stage,
            message=str(data["message"]),
            severity=severity,
            scope=str(data.get("scope", "")),
            binding=str(data.get("binding", "")),
            field=str(data.get("field", "")),
            dependency_chain=tuple(str(item) for item in data.get("dependency_chain", ())),
            blocking_action=str(data.get("blocking_action", "")),
        )


__all__ = [
    "KNOWN_COMPONENT_KINDS",
    "KNOWN_RESOURCE_KINDS",
    "PLUGIN_API_VERSION",
    "PLUGIN_PLAN_SCHEMA_VERSION",
    "PLUGIN_STATE_SCHEMA_VERSION",
    "TEXT_COMPONENT_KINDS",
    "USER_SCOPE_KEY",
    "BindingRef",
    "CanonicalOrigin",
    "ComponentRef",
    "ConsumerHop",
    "ConsumerPath",
    "DiagnosticStage",
    "DirectoryEntityProof",
    "ManagedComponentPin",
    "NativeRef",
    "PlanPurpose",
    "PluginDiagnostic",
    "QualifiedPluginRoute",
    "ResourceRef",
    "ScopeEntity",
    "ScopeKind",
    "SourceCarrier",
    "canonical_json_bytes",
    "canonical_sha256",
    "is_valid_git_commit",
    "is_valid_sha256",
    "load_plugin_json",
    "looks_like_qualified_plugin_route",
    "parse_qualified_plugin_route",
    "path_safe_key",
    "same_pin_data",
    "validate_data_format",
    "validate_member_id",
    "validate_plugin_id",
]

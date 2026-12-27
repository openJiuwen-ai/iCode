# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Safe YAML manifest parser, bounded settings schema validator, and static tree checks."""

from __future__ import annotations

import math
import re
from collections.abc import Collection, Mapping
from dataclasses import asdict, dataclass, field, replace
from graphlib import CycleError, TopologicalSorter
from pathlib import PurePosixPath
from typing import Any, Final

from chrys.foundation.models.plugins import (
    KNOWN_COMPONENT_KINDS,
    KNOWN_RESOURCE_KINDS,
    PLUGIN_API_VERSION,
    TEXT_COMPONENT_KINDS,
    PluginDiagnostic,
    is_valid_sha256,
    validate_data_format,
    validate_member_id,
    validate_plugin_id,
)
from chrys.service.plugins.errors import ManifestError, SourceError
from chrys.service.plugins.tree import MANIFEST_FILENAME, normalize_manifest_relpath
from chrys.service.prompt_shortcuts.loader import MAX_COMMAND_FILE_BYTES
from chrys.service.prompt_shortcuts.shell import shell_commands
from chrys.service.skills.loader import (
    FRONTMATTER_RE,
    DisableModelInvocation,
    load_skill_yaml,
    parse_disable_model_invocation,
    validate_skill_metadata,
)
from chrys.service.tools.names import reserved_delegation_names

SUPPORTED_HOST_FEATURES: Final[frozenset[str]] = frozenset(
    {
        "skill_text",
        "shortcut_text",
        "agent",
        "model",
        "mcp",
        "extension",
        "session_runtime",
        "hook",
        "workflow",
        "tool_result_images",
        "inputs",
        "bindings",
        "groups",
        "imports",
    }
)

_ALLOWED_TOP_LEVEL_KEYS: Final[frozenset[str]] = frozenset(
    {
        "plugin_api",
        "id",
        "version",
        "name",
        "description",
        "public",
        "settings",
        "inputs",
        "components",
        "resources",
        "bindings",
        "imports",
        "groups",
        "executable_files",
        "requires_features",
    }
)

_TEXT_COMPONENT_KEYS: Final = frozenset(
    {
        "path",
        "default_enabled",
        "alias",
        "data_format",
        "inputs",
        "settings",
        "instance_inputs",
        "instance_settings",
        "requires",
        "requires_features",
    }
)

_ALLOWED_SETTING_SCHEMA_KEYS: Final[frozenset[str]] = frozenset(
    {
        "type",
        "default",
        "title",
        "description",
        "deprecated",
        "enum",
        "minimum",
        "maximum",
        "minLength",
        "maxLength",
        "minItems",
        "maxItems",
        "items",
        "properties",
        "required",
    }
)
_PRIMITIVE_SETTING_TYPES: Final[frozenset[str]] = frozenset(
    {"boolean", "integer", "number", "string", "array", "object"}
)
_KNOWN_INPUT_TYPES: Final[frozenset[str]] = frozenset({"secret", "path", "interpreter", "host_ref"})
_SETTING_KEY_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$")
_ALIAS_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$")

_MAX_YAML_CHARS = 512 * 1024
_MAX_YAML_DEPTH = 32


@dataclass(frozen=True, slots=True)
class ImportSpec:
    """Exact provider source and revision expected by an importing package."""

    plugin_id: str
    origin: str
    revision: str
    tree: str


@dataclass(frozen=True, slots=True)
class InputSpec:
    """Declared typed external input in ``inputs:``."""

    key: str
    input_type: str
    optional: bool = False
    env: str = ""
    kind: str = ""
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def is_known_type(self) -> bool:
        return self.input_type in _KNOWN_INPUT_TYPES


@dataclass(frozen=True, slots=True)
class TextEntry:
    """Text and metadata read together from one package file."""

    content: str = field(repr=False)
    description: str
    skill_name: str = ""
    changes_target: bool = False
    disable_model_invocation: DisableModelInvocation = False


@dataclass(frozen=True, slots=True)
class ComponentSpec:
    """One declared component under ``components:``."""

    component_id: str
    kind: str
    local_id: str
    path: str
    default_enabled: bool
    text: TextEntry | None = None
    profile: dict[str, Any] | None = field(default=None, repr=False)
    unsupported: str = ""
    entry: str = ""
    alias: str = ""
    runtime: str = ""
    data_format: str = "1"
    inputs: tuple[str, ...] = ()
    settings: tuple[str, ...] = ()
    instance_settings: tuple[str, ...] = ()
    instance_inputs: tuple[str, ...] = ()
    requires: tuple[str, ...] = ()
    binding_refs: tuple[str, ...] = ()
    required_refs: tuple[str, ...] = ()
    required_imports: tuple[tuple[ImportSpec, str], ...] = ()
    requires_features: tuple[str, ...] = ()
    exports: dict[str, Any] | None = None
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def is_known_kind(self) -> bool:
        return self.kind in KNOWN_COMPONENT_KINDS


@dataclass(frozen=True, slots=True)
class ResourceSpec:
    """One declared resource under ``resources:``."""

    resource_id: str
    kind: str
    local_id: str
    path: str
    selectable: bool = False
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def is_known_kind(self) -> bool:
        return self.kind in KNOWN_RESOURCE_KINDS


@dataclass(frozen=True, slots=True)
class PluginManifest:
    """Parsed and statically validated ``icode.plugin.yaml``."""

    plugin_api: int
    plugin_id: str
    version: str
    name: str = ""
    description: str = ""
    public: tuple[str, ...] = ()
    settings: dict[str, dict[str, Any]] = field(default_factory=dict)
    inputs: dict[str, InputSpec] = field(default_factory=dict)
    imports: dict[str, ImportSpec] = field(default_factory=dict)
    components: dict[str, ComponentSpec] = field(default_factory=dict)
    resources: dict[str, ResourceSpec] = field(default_factory=dict)
    bindings: dict[str, dict[str, Any]] = field(default_factory=dict)
    executable_files: tuple[str, ...] = ()
    requires_features: tuple[str, ...] = ()
    files: Mapping[str, bytes] = field(default_factory=dict, repr=False, compare=False)
    extensions_metadata: dict[str, Any] = field(default_factory=dict)
    dependency_order: tuple[str, ...] = field(default=(), repr=False)
    unsupported_api_version: bool = False
    diagnostics: tuple[PluginDiagnostic, ...] = ()

    @property
    def publisher(self) -> str:
        return self.plugin_id.split("/", 1)[0]

    @property
    def package_name(self) -> str:
        return self.plugin_id.split("/", 1)[1]

    @property
    def missing_host_features(self) -> set[str]:
        return set(self.requires_features) - SUPPORTED_HOST_FEATURES

    def check_host_features(self) -> None:
        """Package requirements also cover public exports and standalone resources."""
        if missing := self.missing_host_features:
            raise ManifestError(
                f"{self.plugin_id} requires unsupported features: {', '.join(sorted(missing))}.",
                code="unsupported_component",
            )

    def sub_agent_problem(self, ref: str) -> str | None:
        """Check constraints specific to using a component as a sub-agent."""
        if "." in ref:
            return f"Cannot use {ref} as a sub-agent. Invocation aliases cannot contain dots."
        if ref.removeprefix("agent/") in reserved_delegation_names():
            return f"Cannot use {ref} as a sub-agent. The name is reserved by iCode."
        if self.bindings.get(ref, {}).get("sub_agents"):
            return f"Nested sub-agent dispatch via {ref} is not supported."
        return None

    def validate_setting(self, key: str, value: Any) -> None:
        schema = self.settings.get(key)
        if schema is None:
            raise ManifestError(f"Undeclared setting {key!r}.", code="undeclared_setting")
        _validate_json_value_against_schema(key, value, schema)

    def default_enabled_roots(self) -> tuple[str, ...]:
        """Return component IDs whose ``default_enabled`` is true."""
        return tuple(cid for cid, comp in self.components.items() if comp.default_enabled)

    def to_summary_dict(self) -> dict[str, Any]:
        return {
            "plugin_api": self.plugin_api,
            "id": self.plugin_id,
            "version": self.version,
            "name": self.name,
            "description": self.description,
            "unsupported_api_version": self.unsupported_api_version,
            "public": list(self.public),
            **({"imports": {key: asdict(value) for key, value in self.imports.items()}} if self.imports else {}),
            "settings": self.settings,
            "inputs": {
                key: {"type": spec.input_type, "optional": spec.optional, **({"kind": spec.kind} if spec.kind else {})}
                for key, spec in self.inputs.items()
            },
            "components": [
                {
                    "id": comp.component_id,
                    "kind": comp.kind,
                    "path": comp.path,
                    "default_enabled": comp.default_enabled,
                    "alias": comp.alias,
                    "inputs": list(comp.inputs),
                    "settings": list(comp.settings),
                    "instance_inputs": list(comp.instance_inputs),
                    "instance_settings": list(comp.instance_settings),
                    "requires": list(comp.requires),
                    "binding_refs": list(comp.binding_refs),
                    "requires_features": list(comp.requires_features),
                    **(
                        {"exports": comp.exports, "uses_model": comp.raw.get("uses_model", False)}
                        if comp.kind == "extension"
                        else {}
                    ),
                    **({"uses": comp.raw["uses"]} if "uses" in comp.raw else {}),
                    "supported": component_support_problem(self, comp) is None,
                }
                for comp in self.components.values()
            ],
            "resources": [
                {
                    "id": res.resource_id,
                    "kind": res.kind,
                    "path": res.path,
                    "selectable": res.selectable,
                }
                for res in self.resources.values()
            ],
            "executable_files": list(self.executable_files),
            "requires_features": list(self.requires_features),
            "diagnostics": [diag.to_dict() for diag in self.diagnostics],
        }


def _text_contract_problem(manifest: PluginManifest, component: ComponentSpec) -> str | None:
    """Decide whether this host understands the declaration before reading its entry format."""
    cid = component.component_id
    if component.kind not in TEXT_COMPONENT_KINDS:
        return f"Component '{cid}' is not supported by the text runtime."
    allowed = _TEXT_COMPONENT_KEYS | ({"uses"} if component.kind == "shortcut" else set())
    unsupported = sorted(k for k in component.raw if k not in allowed and not k.startswith("x-"))
    if unsupported:
        return f"Component '{cid}' declares unsupported fields: {', '.join(unsupported)}."
    missing = sorted((set(manifest.requires_features) | set(component.requires_features)) - SUPPORTED_HOST_FEATURES)
    if missing:
        return f"Component '{component.component_id}' requires unsupported features: {', '.join(missing)}."
    if (
        component.requires
        or component.inputs
        or component.settings
        or any(not slot.startswith("x-") for slot in manifest.bindings.get(cid, {}))
    ):
        return (
            f"Component '{component.component_id}' declares dependencies or bindings unsupported by the text runtime."
        )
    return None


def component_support_problem(manifest: PluginManifest, component: ComponentSpec) -> str | None:
    """The same eligibility rule for inspection, activation and runtime discovery."""
    if component.kind in PROFILE_SLOTS:
        return component.unsupported or (None if component.profile is not None else "Missing profile entry.")
    if problem := _text_contract_problem(manifest, component):
        return problem
    if component.text is None:
        return f"Component '{component.component_id}' requires verified package content."
    if component.kind == "shortcut" and (component.text.changes_target or shell_commands(component.text.content)):
        return f"Shortcut '{component.component_id}' changes agent/model or contains shell commands."
    return None


def load_yaml_strict(text: str, *, source_label: str = MANIFEST_FILENAME, skill_frontmatter: bool = False) -> Any:
    """Parse bounded YAML with literal maps and no alias expansion."""
    import yaml
    from yaml.resolver import BaseResolver

    if len(text) > _MAX_YAML_CHARS:
        raise ManifestError(f"YAML in {source_label} is too large.", code="yaml_size_limit")

    class _UniqueKeySafeLoader(yaml.SafeLoader):
        def __init__(self, stream: str) -> None:
            super().__init__(stream)
            self._depth = 0

        def compose_node(self, parent: yaml.Node | None, index: object) -> yaml.Node | None:
            event = self.peek_event()
            if isinstance(event, yaml.NodeEvent) and getattr(event, "tag", None) is not None:
                raise ManifestError(f"YAML in {source_label} must not use explicit tags.", code="yaml_tag")
            if isinstance(event, yaml.NodeEvent) and event.anchor is not None:
                raise ManifestError(f"YAML in {source_label} must not use anchors or aliases.", code="yaml_alias")
            if self._depth >= _MAX_YAML_DEPTH:
                raise ManifestError(f"YAML in {source_label} is nested too deeply.", code="yaml_depth_limit")
            self._depth += 1
            try:
                return super().compose_node(parent, index)
            finally:
                self._depth -= 1

    def _construct_mapping(loader: yaml.SafeLoader, node: yaml.MappingNode, deep: bool = False) -> dict[Any, Any]:
        mapping: dict[Any, Any] = {}
        for key_node, value_node in node.value:
            key = loader.construct_object(key_node, deep=deep)
            if not isinstance(key, str):
                raise ManifestError(f"Mapping keys in {source_label} must be strings.", code="invalid_yaml_key")
            if key in mapping:
                raise ManifestError(
                    f"Duplicate key {key!r} in {source_label}.",
                    code="duplicate_yaml_key",
                )
            mapping[key] = loader.construct_object(value_node, deep=deep)
        return mapping

    # Resolve only JSON scalar spellings. A name like "on" or an ISO date
    # remains text instead of becoming a YAML 1.1 boolean or timestamp.
    _UniqueKeySafeLoader.yaml_implicit_resolvers = {}
    for tag, pattern, initial in (
        ("null", r"null$", "n"),
        ("bool", r"(?:true|false)$", "tf"),
        ("int", r"-?(?:0|[1-9][0-9]*)$", "-0123456789"),
        ("float", r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$", "-0123456789"),
    ):
        _UniqueKeySafeLoader.add_implicit_resolver(f"tag:yaml.org,2002:{tag}", re.compile(pattern), list(initial))

    _UniqueKeySafeLoader.add_constructor(
        BaseResolver.DEFAULT_MAPPING_TAG,
        _construct_mapping,
    )
    loader = None
    try:
        loader = _UniqueKeySafeLoader(text)
        return load_skill_yaml(loader, managed=True) if skill_frontmatter else loader.get_single_data()
    except ManifestError:
        raise
    except (yaml.YAMLError, ValueError, OverflowError) as exc:
        raise ManifestError(f"Failed to parse YAML in {source_label}: {exc}", code="yaml_parse_error") from exc
    finally:
        if loader is not None:
            loader.dispose()


def _validate_json_value_against_schema(key: str, value: Any, schema: Mapping[str, Any]) -> None:
    """Validate *value* strictly (no implicit coercion) against bounded JSON Schema *schema*."""
    raw_type = schema["type"]
    nullable = False
    if isinstance(raw_type, list):
        nullable = "null" in raw_type
        value_type = next(t for t in raw_type if t != "null")
    else:
        value_type = raw_type

    if "enum" in schema and value not in schema["enum"]:
        raise ManifestError(f"Setting '{key}' must be one of {schema['enum']!r}.", code="invalid_setting_value")

    if value is None:
        if not nullable:
            raise ManifestError(f"Setting '{key}' cannot be null.", code="invalid_setting_value")
        return

    if value_type == "boolean":
        if not isinstance(value, bool):
            raise ManifestError(f"Setting '{key}' expects a boolean.", code="invalid_setting_value")
    elif value_type == "integer":
        if isinstance(value, bool) or not isinstance(value, int):
            raise ManifestError(f"Setting '{key}' expects an integer.", code="invalid_setting_value")
    elif value_type == "number":
        if (
            isinstance(value, bool)
            or not isinstance(value, (int, float))
            or (isinstance(value, float) and not math.isfinite(value))
        ):
            raise ManifestError(f"Setting '{key}' expects a finite number.", code="invalid_setting_value")
    elif value_type == "string":
        if not isinstance(value, str):
            raise ManifestError(f"Setting '{key}' expects a string.", code="invalid_setting_value")
        min_len = schema.get("minLength")
        max_len = schema.get("maxLength")
        if isinstance(min_len, int) and len(value) < min_len:
            raise ManifestError(f"Setting '{key}' is shorter than minLength {min_len}.", code="invalid_setting_value")
        if isinstance(max_len, int) and len(value) > max_len:
            raise ManifestError(f"Setting '{key}' exceeds maxLength {max_len}.", code="invalid_setting_value")
    elif value_type == "array":
        if not isinstance(value, list):
            raise ManifestError(f"Setting '{key}' expects an array.", code="invalid_setting_value")
        min_items = schema.get("minItems")
        max_items = schema.get("maxItems")
        if isinstance(min_items, int) and len(value) < min_items:
            raise ManifestError(f"Setting '{key}' has fewer than {min_items} items.", code="invalid_setting_value")
        if isinstance(max_items, int) and len(value) > max_items:
            raise ManifestError(f"Setting '{key}' has more than {max_items} items.", code="invalid_setting_value")
        item_schema = schema.get("items")
        if isinstance(item_schema, Mapping):
            for idx, item in enumerate(value):
                _validate_json_value_against_schema(f"{key}[{idx}]", item, item_schema)
    elif value_type == "object":
        if not isinstance(value, dict):
            raise ManifestError(f"Setting '{key}' expects an object.", code="invalid_setting_value")
        props = schema.get("properties") or {}
        req = schema.get("required") or []
        for req_key in req:
            if req_key not in value:
                raise ManifestError(
                    f"Setting '{key}' is missing required property '{req_key}'.",
                    code="invalid_setting_value",
                )
        for prop_key, prop_val in value.items():
            if prop_key not in props:
                raise ManifestError(
                    f"Setting '{key}' contains unknown property '{prop_key}'.",
                    code="invalid_setting_value",
                )
            _validate_json_value_against_schema(f"{key}.{prop_key}", prop_val, props[prop_key])

    if value_type in ("integer", "number"):
        minimum = schema.get("minimum")
        maximum = schema.get("maximum")
        if minimum is not None and value < minimum:
            raise ManifestError(f"Setting '{key}' must be >= {minimum}.", code="invalid_setting_value")
        if maximum is not None and value > maximum:
            raise ManifestError(f"Setting '{key}' must be <= {maximum}.", code="invalid_setting_value")


def _flag(raw: Mapping[str, Any], key: str, *, default: bool = False) -> bool:
    value = raw.get(key, default)
    if not isinstance(value, bool):
        raise ManifestError(f"Field {key!r} must be a boolean.", code="invalid_manifest")
    return value


def _validate_setting_schema(key: str, raw: Any, *, depth: int = 0) -> None:
    if depth > 4:
        raise ManifestError(f"Setting schema '{key}' exceeds maximum nesting depth.", code="invalid_settings_schema")
    if not isinstance(raw, dict):
        raise ManifestError(f"Setting '{key}' schema must be a mapping.", code="invalid_settings_schema")
    unknown_keys = set(raw.keys()) - _ALLOWED_SETTING_SCHEMA_KEYS
    if unknown_keys:
        raise ManifestError(
            f"Setting '{key}' uses unsupported schema keywords: {sorted(unknown_keys)}.",
            code="invalid_settings_schema",
        )
    if "type" not in raw:
        raise ManifestError(f"Setting '{key}' schema must declare 'type'.", code="invalid_settings_schema")
    raw_type = raw["type"]
    if isinstance(raw_type, str):
        if raw_type not in _PRIMITIVE_SETTING_TYPES:
            raise ManifestError(f"Setting '{key}' has unsupported type {raw_type!r}.", code="invalid_settings_schema")
        value_type = raw_type
    elif isinstance(raw_type, list) and len(raw_type) == 2 and "null" in raw_type:
        other = next((item for item in raw_type if item != "null"), None)
        if not isinstance(other, str) or other not in _PRIMITIVE_SETTING_TYPES:
            raise ManifestError(
                f"Setting '{key}' has invalid nullable type {raw_type!r}.", code="invalid_settings_schema"
            )
        value_type = other
    else:
        raise ManifestError(
            f"Setting '{key}' type must be a primitive type or [T, 'null'].",
            code="invalid_settings_schema",
        )

    for low, high, types in (
        ("minimum", "maximum", ("integer", "number")),
        ("minLength", "maxLength", ("string",)),
        ("minItems", "maxItems", ("array",)),
    ):
        for field_name in (low, high):
            if field_name not in raw:
                continue
            bound = raw[field_name]
            if low == "minimum":
                valid = type(bound) is int or (isinstance(bound, float) and math.isfinite(bound))
            else:
                valid = type(bound) is int and bound >= 0
            if value_type not in types or not valid:
                raise ManifestError(f"Invalid {field_name} for setting '{key}'.", code="invalid_settings_schema")
        if low in raw and high in raw and raw[low] > raw[high]:
            raise ManifestError(f"Setting '{key}' has reversed bounds.", code="invalid_settings_schema")

    if value_type == "array" and "items" not in raw:
        raise ManifestError(f"Array setting '{key}' requires an items schema.", code="invalid_settings_schema")
    if "items" in raw:
        if value_type != "array":
            raise ManifestError(f"Setting '{key}.items' is only valid for array type.", code="invalid_settings_schema")
        _validate_setting_schema(f"{key}[]", raw["items"], depth=depth + 1)

    if "properties" in raw:
        if value_type != "object" or not isinstance(raw["properties"], dict):
            raise ManifestError(f"Setting '{key}.properties' requires object type.", code="invalid_settings_schema")
        for prop_key, prop_schema in raw["properties"].items():
            if not isinstance(prop_key, str) or not _SETTING_KEY_RE.fullmatch(prop_key):
                raise ManifestError(
                    f"Invalid property name {prop_key!r} in setting '{key}'.",
                    code="invalid_settings_schema",
                )
            _validate_setting_schema(f"{key}.{prop_key}", prop_schema, depth=depth + 1)

    if "required" in raw:
        if value_type != "object" or not isinstance(raw["required"], list):
            raise ManifestError(
                f"Setting '{key}.required' must be a list of property names.", code="invalid_settings_schema"
            )
        props = raw.get("properties") if isinstance(raw.get("properties"), dict) else {}
        for req_key in raw["required"]:
            if not isinstance(req_key, str) or req_key not in props:
                raise ManifestError(
                    f"Setting '{key}.required' references unknown property {req_key!r}.",
                    code="invalid_settings_schema",
                )

    if "enum" in raw:
        choices = raw["enum"]
        if not isinstance(choices, list) or not choices:
            raise ManifestError(f"Setting '{key}.enum' must be a nonempty array.", code="invalid_settings_schema")
        constraints = {name: item for name, item in raw.items() if name != "enum"}
        for choice in choices:
            _validate_json_value_against_schema(key, choice, constraints)
    if "default" in raw:
        _validate_json_value_against_schema(key, raw["default"], raw)
    _text(raw, "title")
    _text(raw, "description")
    _flag(raw, "deprecated")


def _text(raw: Mapping[str, Any], key: str) -> str:
    value = raw.get(key, "")
    if not isinstance(value, str):
        raise ManifestError(f"Field '{key}' must be a string.", code="invalid_manifest")
    return value


def _strings(raw: Mapping[str, Any], key: str, prefix: str = "") -> tuple[str, ...]:
    value = raw.get(key, [])
    if not isinstance(value, list) or not all(isinstance(item, str) and item.strip() for item in value):
        raise ManifestError(f"Field '{prefix}{key}' must be a list of non-empty strings.", code="invalid_manifest")
    return tuple(value)


def _section(raw: Mapping[str, Any], key: str) -> dict[str, Any]:
    value = raw.get(key, {})
    if not isinstance(value, dict):
        code = "invalid_settings_schema" if key == "settings" else f"invalid_{key}"
        raise ManifestError(f"Field '{key}' must be a mapping.", code=code)
    return value


def _resource_entry(rid: str, spec: Any) -> tuple[str, str, str]:
    """A missing or ambiguous host match disables only consumers of this resource."""
    if not isinstance(spec, dict) or "variants" not in spec:
        return _member(rid, spec, "resource")
    from platform import libc_ver
    from sysconfig import get_config_var

    from chrys.foundation.platform import get_platform

    variants = spec["variants"]
    if "path" in spec or not isinstance(variants, list) or not variants or not rid.startswith("exec/"):
        raise ManifestError(f"Expected a list of executable variants instead of path for {rid!r}.")
    host = get_platform()
    abi = host.os_name
    if host.os_name == "linux":
        abi = "musl" if "musl" in (get_config_var("HOST_GNU_TYPE") or "") else libc_ver()[0]
    target = {"os": host.os_name, "arch": host.arch, "abi": abi}
    matches = []
    for variant in variants:
        _, _, path = _member(rid, variant, "resource")
        if set(variant) - {"path", *target} or any(not isinstance(v, str) or not v for v in variant.values()):
            raise ManifestError(f"Invalid platform selector for {rid!r}.")
        if all(variant.get(k, v) == v for k, v in target.items()):
            matches.append(path)
    return "exec", rid.split("/", 1)[1], matches[0] if len(matches) == 1 else ""


def _member(member_id: str, spec: Any, category: str) -> tuple[str, str, str]:
    try:
        kind, local_id = validate_member_id(member_id)
    except ValueError as exc:
        raise ManifestError(str(exc), code=f"invalid_{category}_id") from exc
    path = spec.get("path") if isinstance(spec, dict) else None
    if not isinstance(path, str) or not path.strip():
        raise ManifestError(
            f"{category.title()} '{member_id}' requires a non-empty 'path'.", code=f"invalid_{category}s"
        )
    try:
        return kind, local_id, normalize_manifest_relpath(path, field_name=f"{category}s.{member_id}.path")
    except SourceError as exc:
        raise ManifestError(str(exc), code=exc.code) from exc


def valid_instance(entry: dict[str, Any]) -> bool:
    return "as" not in entry or (isinstance(entry["as"], str) and bool(_ALIAS_RE.fullmatch(entry["as"])))


def _imports(raw: dict[str, Any]) -> dict[str, ImportSpec]:
    imports = {}
    for alias, item in _section(raw, "imports").items():
        if (
            not _ALIAS_RE.fullmatch(alias)
            or not isinstance(item, dict)
            or set(item) != {"plugin_id", "origin", "revision", "tree"}
            or not all(isinstance(value, str) and value.strip() for value in item.values())
            or not is_valid_sha256(item["tree"])
        ):
            raise ManifestError(f"Expected a pinned import for {alias!r}.", code="invalid_import")
        try:
            validate_plugin_id(item["plugin_id"])
        except ValueError as exc:
            raise ManifestError(str(exc), code="invalid_import") from exc
        if item["plugin_id"] == raw["id"]:
            raise ManifestError("A plugin cannot import itself.", code="import_cycle")
        imports[alias] = ImportSpec(**item)
    return imports


def _expand_groups(groups: dict[str, Any], bindings: dict[str, Any]) -> None:
    """Expand ordered lists before collecting dependencies. Bound the entire expansion, even for a DAG."""
    dependencies: dict[str, list[str]] = {}
    for alias, items in groups.items():
        if not _ALIAS_RE.fullmatch(alias) or not isinstance(items, list):
            raise ManifestError(f"Expected a binding list for group {alias!r}.", code="invalid_group")
        dependencies[alias] = []
        for item in items:
            if not isinstance(item, dict) or not ({"ref", "group"} & item.keys()):
                raise ManifestError("Expected a component or group reference.", code="invalid_group")
            if "group" in item:
                name = item["group"]
                if not isinstance(name, str) or name not in groups:
                    raise ManifestError("Expected a declared group reference.", code="invalid_group")
                dependencies[alias].append(name)

    expanded: dict[str, list[dict[str, Any]]] = {}
    budget = 10000

    def expand(entries: list[Any]) -> list[dict[str, Any]]:
        nonlocal budget
        result = []
        for entry in entries:
            if isinstance(entry, dict) and "group" in entry:
                name = entry["group"]
                if set(entry) != {"group"} or not isinstance(name, str) or name not in expanded:
                    raise ManifestError("Expected a declared group reference.", code="invalid_group")
                result.extend(expanded[name])
            else:
                result.append(entry)
            if len(result) > budget:
                raise ManifestError("Expanded binding groups are too large.", code="invalid_group")
        budget -= len(result)
        return result

    try:
        for name in TopologicalSorter(dependencies).static_order():
            expanded[name] = expand(groups[name])
    except CycleError as exc:
        raise ManifestError(f"Group cycle detected: {' -> '.join(exc.args[1])}.", code="group_cycle") from exc
    for cid, slots in bindings.items():
        if cid.startswith("agent/"):
            for slot in ("mcp", "extensions"):
                entries = slots.get(slot)
                if isinstance(entries, list) and any(isinstance(e, dict) and "group" in e for e in entries):
                    slots[slot] = expand(entries)


def parse_manifest(text: str, *, allow_unsupported_api: bool = False) -> PluginManifest:
    """Parse and validate ``icode.plugin.yaml`` text into a :class:`PluginManifest`."""
    raw = load_yaml_strict(text, source_label=MANIFEST_FILENAME)
    if not isinstance(raw, dict):
        raise ManifestError(f"{MANIFEST_FILENAME} root must be a YAML mapping.", code="invalid_manifest")

    plugin_api = raw.get("plugin_api")
    if isinstance(plugin_api, bool) or not isinstance(plugin_api, int) or plugin_api < 1:
        raise ManifestError("Field 'plugin_api' must be a positive integer.", code="invalid_plugin_api")

    raw_id = raw.get("id")
    if not isinstance(raw_id, str):
        raise ManifestError("Field 'id' must be a 'publisher/name' string.", code="invalid_plugin_id")
    try:
        validate_plugin_id(raw_id)
    except ValueError as exc:
        raise ManifestError(str(exc), code="invalid_plugin_id") from exc

    raw_version = raw.get("version")
    if not isinstance(raw_version, str) or not raw_version.strip():
        raise ManifestError("Field 'version' must be a non-empty string.", code="invalid_version")
    version = raw_version.strip()

    if plugin_api != PLUGIN_API_VERSION:
        diag = PluginDiagnostic(
            code="unsupported_plugin_api",
            stage="validate",
            message=(
                f"Manifest declares plugin_api={plugin_api}, but this host supports plugin_api={PLUGIN_API_VERSION}."
            ),
            field="plugin_api",
            blocking_action="upgrade_host",
        )
        if not allow_unsupported_api:
            raise ManifestError(diag.message, code=diag.code, diagnostics=(diag,))
        return PluginManifest(
            plugin_api=plugin_api,
            plugin_id=raw_id,
            version=version,
            name=raw["name"] if isinstance(raw.get("name"), str) else "",
            description=raw["description"] if isinstance(raw.get("description"), str) else "",
            unsupported_api_version=True,
            diagnostics=(diag,),
        )

    extensions_metadata: dict[str, Any] = {}
    for top_key in raw:
        if top_key.startswith("x-"):
            extensions_metadata[top_key] = raw[top_key]
        elif top_key not in _ALLOWED_TOP_LEVEL_KEYS:
            raise ManifestError(f"Unknown top-level manifest field {top_key!r}.", code="unknown_manifest_field")

    diagnostics: list[PluginDiagnostic] = []

    # settings
    settings_map = _section(raw, "settings")
    for s_key, s_val in settings_map.items():
        if not isinstance(s_key, str) or not _SETTING_KEY_RE.fullmatch(s_key):
            raise ManifestError(f"Invalid setting key {s_key!r}.", code="invalid_settings_schema")
        _validate_setting_schema(s_key, s_val)

    # inputs
    inputs_map: dict[str, InputSpec] = {}
    for i_key, i_val in _section(raw, "inputs").items():
        if not isinstance(i_key, str) or not _SETTING_KEY_RE.fullmatch(i_key):
            raise ManifestError(f"Invalid input key {i_key!r}.", code="invalid_inputs")
        if not isinstance(i_val, dict) or not isinstance(i_val.get("type"), str) or not i_val["type"].strip():
            raise ManifestError(f"Input '{i_key}' must be a mapping with a string 'type'.", code="invalid_inputs")
        spec = InputSpec(
            key=i_key,
            input_type=i_val["type"],
            optional=_flag(i_val, "optional"),
            env=_text(i_val, "env"),
            kind=_text(i_val, "kind"),
            raw=dict(i_val),
        )
        inputs_map[i_key] = spec
        if not spec.is_known_type:
            diagnostics.append(
                PluginDiagnostic(
                    code="unknown_input_type",
                    stage="validate",
                    severity="warning",
                    message=f"Input '{i_key}' uses unknown type {spec.input_type!r}.",
                    field=f"inputs.{i_key}",
                )
            )

    component_specs = _section(raw, "components")
    bindings_map = _section(raw, "bindings")
    for target_id, slots in bindings_map.items():
        if target_id not in component_specs:
            raise ManifestError(
                f"Binding target {target_id!r} does not name a declared component.",
                code="invalid_binding_target",
            )
        if not isinstance(slots, dict):
            raise ManifestError(f"Bindings for '{target_id}' must be a mapping.", code="invalid_bindings")

    imports = _imports(raw)
    _expand_groups(_section(raw, "groups"), bindings_map)

    # components & resources share kind/local-id namespace
    components_map: dict[str, ComponentSpec] = {}
    for cid, cval in component_specs.items():
        kind, local_id, norm_path = _member(cid, cval, "component")
        default_enabled = _flag(cval, "default_enabled", default=kind not in {"hook", "extension", "mcp"})
        if default_enabled and kind in {"extension", "mcp"}:
            raise ManifestError(f"Component '{cid}' requires a consumer binding.", code="invalid_components")
        alias = _text(cval, "alias")
        if "alias" in cval and not _ALIAS_RE.fullmatch(alias):
            raise ManifestError(f"Component '{cid}.alias' has invalid format.", code="invalid_components")
        try:
            data_format = validate_data_format(cval.get("data_format", "1"))
        except ValueError as exc:
            raise ManifestError(str(exc), code="invalid_data_format") from exc

        prefix = f"components.{cid}."
        bindings, required_imports = _binding_keys(kind, bindings_map.get(cid, {}), imports)
        comp_settings = tuple(dict.fromkeys((*_strings(cval, "settings", prefix), *bindings["setting"])))
        comp_inputs = tuple(dict.fromkeys((*_strings(cval, "inputs", prefix), *bindings["input"])))
        inst_settings = _strings(cval, "instance_settings", prefix)
        inst_inputs = _strings(cval, "instance_inputs", prefix)
        for key, declared, consumed, instance in (
            ("setting", settings_map, comp_settings, inst_settings),
            ("input", inputs_map, comp_inputs, inst_inputs),
        ):
            for name in consumed:
                if name not in declared:
                    raise ManifestError(
                        f"Component '{cid}' references undeclared {key} {name!r}.",
                        code=f"undeclared_{key}",
                    )
            if not set(instance).issubset(consumed):
                raise ManifestError(
                    f"Component '{cid}.instance_{key}s' must be a subset of '{key}s'.",
                    code=f"invalid_instance_{key}s",
                )

        comp = ComponentSpec(
            component_id=cid,
            kind=kind,
            local_id=local_id,
            path=norm_path,
            default_enabled=default_enabled,
            entry=_text(cval, "entry"),
            alias=alias,
            runtime=_text(cval, "runtime"),
            data_format=data_format,
            inputs=comp_inputs,
            settings=comp_settings,
            instance_settings=inst_settings,
            instance_inputs=inst_inputs,
            requires=_strings(cval, "requires", prefix),
            binding_refs=tuple(dict.fromkeys(bindings["ref"])),
            required_refs=tuple(dict.fromkeys(bindings["required"])),
            required_imports=tuple(dict.fromkeys(required_imports)),
            requires_features=_strings(cval, "requires_features", prefix),
            exports=_section(cval, "exports") if "exports" in cval else None,
            raw=dict(cval),
        )
        if kind == "extension" and comp.exports and comp.exports.get("runtime") == "session":
            comp = replace(comp, requires_features=tuple(dict.fromkeys((*comp.requires_features, "session_runtime"))))
        components_map[cid] = comp
        if not comp.is_known_kind:
            diagnostics.append(
                PluginDiagnostic(
                    code="unknown_component_kind",
                    stage="validate",
                    severity="warning",
                    message=f"Component '{cid}' uses unknown kind {kind!r}.",
                    field=f"components.{cid}",
                )
            )

    resources_map: dict[str, ResourceSpec] = {}
    for rid, rval in _section(raw, "resources").items():
        kind, local_id, norm_path = _resource_entry(rid, rval)
        if rid in components_map:
            raise ManifestError(f"Duplicate component/resource id {rid!r}.", code="duplicate_member_id")
        res = ResourceSpec(
            resource_id=rid,
            kind=kind,
            local_id=local_id,
            path=norm_path,
            selectable=_flag(rval, "selectable"),
            raw=dict(rval),
        )
        resources_map[rid] = res
        if not res.is_known_kind:
            diagnostics.append(
                PluginDiagnostic(
                    code="unknown_resource_kind",
                    stage="validate",
                    severity="warning",
                    message=f"Resource '{rid}' uses unknown kind {kind!r}.",
                    field=f"resources.{rid}",
                )
            )

    # public
    public_list = _strings(raw, "public")
    for pub_id in public_list:
        if pub_id not in components_map and pub_id not in resources_map:
            raise ManifestError(
                f"Public entry {pub_id!r} does not name a declared component or resource.",
                code="invalid_public_member",
            )

    # executable_files
    exec_files = _strings(raw, "executable_files")
    requires_features = _strings(raw, "requires_features")

    # Package must have at least one selectable root or public export
    if not components_map and not any(res.selectable for res in resources_map.values()) and not public_list:
        raise ManifestError(
            "Plugin must declare at least one component, selectable resource, or public export.",
            code="empty_plugin",
        )

    manifest = PluginManifest(
        plugin_api=plugin_api,
        plugin_id=raw_id,
        version=version,
        name=_text(raw, "name"),
        description=_text(raw, "description"),
        public=public_list,
        settings=settings_map,
        inputs=inputs_map,
        imports=imports,
        components=components_map,
        resources=resources_map,
        bindings=bindings_map,
        executable_files=exec_files,
        requires_features=requires_features,
        extensions_metadata=extensions_metadata,
        diagnostics=tuple(diagnostics),
    )
    return replace(manifest, dependency_order=_dependency_order(manifest))


# Only these slots contain local references. Imported members belong to another package's namespace.
_REFERENCE_SLOTS: Final = {
    "agent": {"model", "skills", "mcp", "extensions", "sub_agents", "hooks"},
    "workflow": {"agents", "models", "interpreter"},
    "shortcut": {"agent", "model", "commands"},
    "mcp": {"command", "args", "cwd", "read_paths", "write_paths"},
    "model": {"api_key"},
}
_MCP_SETTINGS: Final = {"tool_name_prefix", "allowed_tools", "request_timeout", "timeout", "max_tool_result_tokens"}


PROFILE_SLOTS: Final = {
    "workflow": frozenset(_REFERENCE_SLOTS["workflow"]),
    "agent": frozenset({"mcp", "model", "sub_agents", "extensions"}),
    "extension": frozenset({"resources"}),
    "hook": frozenset({"run.path", "interpreter", "args", "env"}),
    "model": frozenset({"api_key"}),
    "mcp": frozenset(_MCP_SETTINGS | _REFERENCE_SLOTS["mcp"] | {"env", "headers"}),
}


def _profile_entry(manifest: PluginManifest, comp: ComponentSpec, files: Mapping[str, bytes]) -> ComponentSpec:
    raw = files.get(comp.path)
    slots = manifest.bindings.get(comp.component_id, {})
    fields = {"extension": {"runtime", "exports", "uses_model"}, "hook": {"entry"}}.get(comp.kind, set())
    unknown = (set(comp.raw) - _TEXT_COMPONENT_KEYS - fields) | (set(slots) - PROFILE_SLOTS[comp.kind])
    unknown = {key for key in unknown if not key.startswith("x-")}
    unknown.update((set(manifest.requires_features) | set(comp.requires_features)) - SUPPORTED_HOST_FEATURES)
    unknown.update(key for key in comp.inputs if not manifest.inputs[key].is_known_type)
    if unknown:
        return replace(
            comp, unsupported=f"{comp.component_id} requires unsupported features or fields: {sorted(unknown)}."
        )
    if comp.kind == "extension":
        from chrys.service.plugins.managed_extensions import extension_problem

        return replace(comp, profile={}, unsupported=extension_problem(manifest, comp, files))
    if comp.kind == "hook":
        from chrys.service.plugins.managed_hooks import validate_hook

        script = slots.get("run.path")
        if (
            isinstance(script, dict)
            and isinstance(ref := script.get("ref"), str)
            and ref in manifest.resources
            and not manifest.resources[ref].path
        ):
            return replace(comp, unsupported=f"No unique executable for {ref!r} on this platform.")
        validate_hook(manifest, comp, files)
        return replace(comp, profile={})
    if comp.kind == "workflow":
        from chrys.service.plugins.bindings import validate_workflow_bindings
        from chrys.service.workflows.discovery import MAX_SOURCE_BYTES
        from chrys.service.workflows.environment import WorkflowEnvironmentError, parse_environment_request

        validate_workflow_bindings(manifest, slots)
        if raw is None or not comp.path.endswith(".py"):
            raise ManifestError(f"Expected a Python workflow entry at {comp.path!r}.", code="missing_component_file")
        if len(raw) > MAX_SOURCE_BYTES:
            raise ManifestError(
                f"Workflow entry {comp.path!r} exceeds {MAX_SOURCE_BYTES} bytes.", code="invalid_workflow"
            )
        try:
            request = parse_environment_request(raw)
        except WorkflowEnvironmentError as exc:
            raise ManifestError(str(exc), code="invalid_workflow") from exc
        if request.python:
            raise ManifestError(
                "Bind an interpreter input instead of declaring tool.chrys.python.", code="invalid_workflow"
            )
        return replace(comp, profile={})
    if raw is None:
        raise ManifestError(f"Missing profile {comp.path!r}.", code="missing_component_file")
    try:
        data = load_yaml_strict(raw.decode("utf-8-sig"), source_label=comp.path)
    except UnicodeDecodeError as exc:
        raise ManifestError(f"Invalid UTF-8 in {comp.path!r}.", code="invalid_component_encoding") from exc
    if not isinstance(data, dict):
        raise ManifestError(f"Expected a profile mapping in {comp.path!r}.", code="invalid_profile")
    from chrys.service.plugins.bindings import validate_profile

    validate_profile(comp.kind, data, slots, comp.path)
    return replace(comp, profile=data)


def _binding_keys(
    kind: str, slots: Mapping[str, Any], imports: dict[str, ImportSpec]
) -> tuple[dict[str, list[str]], list[tuple[ImportSpec, str]]]:
    """Collect dependencies and consumed keys without resolving inputs or traversing literal data."""
    required_imports: list[tuple[ImportSpec, str]] = []
    keys: dict[str, list[str]] = {"ref": [], "required": [], "setting": [], "input": []}

    def collect(value: Any, *allowed: str) -> None:
        if isinstance(value, list):
            for item in value:
                collect(item, *allowed)
            return
        if not isinstance(value, dict):
            return
        if "import" in value:
            if not isinstance(value["import"], str) or value["import"] not in imports:
                raise ManifestError("Binding references an undeclared import.", code="invalid_import")
            if "ref" in allowed and not value.get("optional") and isinstance(value.get("ref"), str):
                required_imports.append((imports[value["import"]], value["ref"]))
            return
        for key in allowed:
            if key in value:
                name = value[key]
                if not isinstance(name, str) or not name.strip():
                    raise ManifestError(f"Binding '{key}' must be a non-empty string.", code="invalid_bindings")
                keys[key].append(name)
                if key == "ref" and not value.get("optional"):
                    keys["required"].append(name)
        if "ref" in allowed and not ("ref" in value or "input" in value):
            # A command or workflow profile can contain several references.
            for field_name, child in value.items():
                if not field_name.startswith("x-") and field_name != "with":
                    collect(child, *allowed)

    for slot, value in slots.items():
        if kind == "extension" and slot == "resources":
            for name, entry in _section(slots, slot).items():
                if not _ALIAS_RE.fullmatch(name) or not isinstance(entry, dict) or set(entry) - {"ref", "import"}:
                    raise ManifestError("Expected a named resource reference.", code="invalid_binding")
                try:
                    validate_member_id(entry.get("ref"), allowed_kinds=KNOWN_RESOURCE_KINDS)
                except ValueError as exc:
                    raise ManifestError(str(exc), code="invalid_binding") from exc
                collect(entry, "ref")
        elif kind == "mcp" and slot in _MCP_SETTINGS:
            collect(value, "setting")
        elif kind == "mcp" and slot in ("env", "headers") and isinstance(value, dict):
            for entry in value.values():
                collect(entry, "input")
        elif kind == "hook" and slot == "run.path":
            collect(value, "ref")
        elif kind == "hook" and slot in ("interpreter", "args"):
            collect(value, "input", "setting")
        elif kind == "hook" and slot == "env" and isinstance(value, dict):
            for entry in value.values():
                collect(entry, "input", "setting")
        elif kind == "hook" and slot == "run" and isinstance(value, dict):
            collect(value.get("path"), "ref", "input")
            collect(value.get("args"), "setting")
            env = value.get("env")
            if isinstance(env, dict):
                for entry in env.values():
                    collect(entry, "input")
        elif slot in _REFERENCE_SLOTS.get(kind, ()):
            # Profile names and command keys may themselves be named "ref" or "with".
            if slot in ("agents", "models", "commands") and isinstance(value, dict):
                value = list(value.values())
            collect(value, "ref", "input")
    return keys, required_imports


def _dependency_order(manifest: PluginManifest) -> tuple[str, ...]:
    """Reject construction dependency cycles across ``requires`` and ``bindings`` (including optional edges)."""
    graph: dict[str, list[str]] = {}
    all_members = set(manifest.components) | set(manifest.resources)
    for cid, comp in manifest.components.items():
        edges: list[str] = []
        for req in comp.requires:
            if req not in all_members:
                raise ManifestError(
                    f"Component '{cid}' requires unknown member {req!r}.",
                    code="unknown_dependency",
                )
            edges.append(req)
        for ref in comp.binding_refs:
            if ref not in all_members:
                raise ManifestError(
                    f"Binding on '{cid}' references unknown member {ref!r}.",
                    code="unknown_binding_ref",
                )
            edges.append(ref)
        graph[cid] = edges

    try:
        return tuple(cid for cid in TopologicalSorter(graph).static_order() if cid in manifest.components)
    except CycleError as exc:
        cycle = " -> ".join(exc.args[1])
        raise ManifestError(f"Dependency cycle detected: {cycle}.", code="dependency_cycle") from exc


def parse_package_manifest(
    files: Mapping[str, bytes], *, allow_unsupported_api: bool = False, roots: Collection[str] | None = None
) -> PluginManifest:
    """Read all entries for management, or just the selected text entries for runtime discovery."""
    try:
        text = files[MANIFEST_FILENAME].decode("utf-8")
    except KeyError as exc:
        raise ManifestError(f"Package is missing {MANIFEST_FILENAME}.", code="missing_manifest") from exc
    except UnicodeDecodeError as exc:
        raise ManifestError(f"{MANIFEST_FILENAME} is not valid UTF-8.", code="invalid_manifest_encoding") from exc
    manifest = parse_manifest(text, allow_unsupported_api=allow_unsupported_api)
    if manifest.unsupported_api_version:
        return manifest

    directories = {name[: match.start()] for name in files for match in re.finditer("/", name)}
    components = dict(manifest.components)
    entries: dict[tuple[str, str], TextEntry] = {}
    diagnostics = list(manifest.diagnostics)
    for cid in manifest.dependency_order:
        comp = components[cid]
        if roots is not None and cid not in roots:
            continue
        if comp.kind in PROFILE_SLOTS:
            comp = _profile_entry(manifest, comp, files)
            if any(
                ref in manifest.resources and not manifest.resources[ref].path
                for ref in (*comp.requires, *comp.binding_refs)
            ):
                comp = replace(comp, unsupported=f"No unique executable for {cid!r} on this platform.")
            # Only actual bindings have a runtime that can establish availability.
            available = set(comp.binding_refs)
            if comp.kind == "extension":
                available.update(rid for rid, resource in manifest.resources.items() if resource.is_known_kind)
                if set(comp.binding_refs) - manifest.resources.keys():
                    raise ManifestError("Expected an extension resource.", code="invalid_binding")
            unbound = sorted(set(comp.requires) - available)
            if unbound:
                comp = replace(comp, unsupported=f"{cid} has unbound requirements: {', '.join(unbound)}.")
            elif comp.kind in ("agent", "workflow") and not comp.unsupported:
                for ref in (*comp.required_refs, *comp.requires):
                    sub_agent = comp.kind == "agent" and ref.startswith("agent/")
                    if sub_agent and (problem := manifest.sub_agent_problem(ref)):
                        comp = replace(comp, unsupported=f"{cid}: {problem}")
                        break
                    if ref in components and components[ref].unsupported:
                        comp = replace(comp, unsupported=f"{cid} requires unavailable component {ref}.")
                        break
            components[cid] = comp
        elif _text_contract_problem(manifest, comp) is None:
            if "uses" in comp.raw:
                uses = comp.raw["uses"]
                if not isinstance(uses, list) or not all(
                    isinstance(item, dict)
                    and set(item) - {"as"} == {"ref", "tools"}
                    and valid_instance(item)
                    and isinstance(item["ref"], str)
                    and item["ref"].startswith("extension/")
                    and item["ref"] in components
                    and isinstance(item["tools"], list)
                    and item["tools"]
                    and all(isinstance(tool, str) and tool for tool in item["tools"])
                    for item in uses
                ):
                    raise ManifestError(f"Invalid shortcut tool requirements in {cid!r}.")
            key = (comp.kind, comp.path)
            if key not in entries:
                entries[key] = _read_text_entry(comp, files)
            comp = replace(comp, text=entries[key])
            components[cid] = comp
        elif comp.path not in files and comp.path not in directories:
            raise ManifestError(
                f"Component '{cid}' path {comp.path!r} does not exist in package tree.",
                code="missing_component_file",
            )
        if roots is None and (problem := component_support_problem(manifest, comp)):
            diagnostics.append(
                PluginDiagnostic(
                    code="unsupported_component",
                    stage="validate",
                    severity="warning",
                    message=problem,
                    binding=cid,
                )
            )

    for rid, res in manifest.resources.items():
        if res.kind == "tree":
            if res.path not in directories:
                raise ManifestError(
                    f"Tree resource '{rid}' at {res.path!r} must contain at least one file.",
                    code="empty_tree_resource",
                )
            continue
        # Validate the entire package, even when this host selects a different executable.
        paths = [normalize_manifest_relpath(v["path"]) for v in res.raw.get("variants", ())]
        for path in paths or [res.path]:
            if path not in files and (res.is_known_kind or path not in directories):
                raise ManifestError(
                    f"Resource '{rid}' path {path!r} does not exist in package tree.",
                    code="missing_resource_file",
                )
    return replace(
        manifest,
        components=components,
        diagnostics=tuple(diagnostics),
        files=files if any(c.kind in ("hook", "workflow") for c in components.values()) else {},
    )


def _read_text_entry(comp: ComponentSpec, files: Mapping[str, bytes]) -> TextEntry:
    """Use the manifest's strict scalar and duplicate-key rules for managed frontmatter."""
    relpath = f"{comp.path}/SKILL.md" if comp.kind == "skill" else comp.path
    raw = files.get(relpath)
    if raw is None:
        raise ManifestError(f"Component '{comp.component_id}' is missing {relpath!r}.", code="missing_component_file")
    if comp.kind == "shortcut" and len(raw) > MAX_COMMAND_FILE_BYTES:
        raise ManifestError(f"Shortcut '{comp.component_id}' exceeds the size limit.", code="shortcut_size_limit")
    try:
        content = raw.decode("utf-8-sig").replace("\r\n", "\n").replace("\r", "\n")
    except UnicodeDecodeError as exc:
        raise ManifestError(f"Invalid UTF-8 in {relpath!r}.", code="invalid_component_encoding") from exc

    match = FRONTMATTER_RE.match(content)
    if match is None and (comp.kind == "skill" or re.match(r"---[ \t]*(?:\n|\Z)", content)):
        raise ManifestError(
            f"Expected frontmatter delimited by '---' lines in {relpath!r}.",
            code="invalid_skill_frontmatter" if comp.kind == "skill" else "invalid_shortcut",
        )
    fm = load_yaml_strict(match.group(1), source_label=relpath, skill_frontmatter=comp.kind == "skill") if match else {}
    if fm is None and comp.kind == "shortcut":
        fm = {}
    if not isinstance(fm, dict):
        raise ManifestError(
            f"Frontmatter in {relpath!r} must be a mapping.",
            code="invalid_skill_frontmatter" if comp.kind == "skill" else "invalid_shortcut",
        )
    if comp.kind == "shortcut":
        # Native shortcut field names are case-insensitive. Preserve that convention
        # without letting two spellings silently replace a target declaration.
        fields = {key.lower(): value for key, value in fm.items()}
        if len(fields) != len(fm):
            raise ManifestError(f"Duplicate shortcut field in {relpath!r}.", code="duplicate_yaml_key")
        body = (content[match.end() :] if match else content).strip()
        if not body:
            raise ManifestError(f"Empty shortcut '{comp.component_id}'.", code="invalid_shortcut")
        return TextEntry(
            content=body,
            description=" ".join(_text(fields, "description").split()),
            changes_target=bool(_text(fields, "agent").strip() or _text(fields, "model").strip()),
        )

    name = _text(fm, "name")
    description = _text(fm, "description")
    compatibility = fm.get("compatibility")
    problem = validate_skill_metadata(
        name, description, str(compatibility) if isinstance(compatibility, (str, int, float, bool)) else None
    )
    folder = PurePosixPath(relpath).parent.name
    if problem is None and name != folder:
        problem = f"frontmatter name {name!r} does not match its directory {folder!r}"
    if problem is not None:
        raise ManifestError(f"Skill {relpath!r}: {problem}.", code="invalid_skill_frontmatter")
    return TextEntry(
        content=content,
        description=description,
        skill_name=name,
        disable_model_invocation=parse_disable_model_invocation(fm),
    )


__all__ = [
    "SUPPORTED_HOST_FEATURES",
    "ComponentSpec",
    "ImportSpec",
    "InputSpec",
    "PluginManifest",
    "ResourceSpec",
    "component_support_problem",
    "load_yaml_strict",
    "parse_manifest",
    "parse_package_manifest",
    "valid_instance",
]

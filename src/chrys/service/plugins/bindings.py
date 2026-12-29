# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Compile declared and local bindings into a deterministic, credential-free activation."""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

from chrys.foundation.models.plugins import (
    ComponentRef,
    ConsumerHop,
    ConsumerPath,
    NativeRef,
    ScopeEntity,
    canonical_json_bytes,
    path_safe_key,
)
from chrys.service.plugins.errors import ManifestError, PlanError, UnsupportedFeatureError
from chrys.service.profiles.agents.loader import parse_agent_mapping, parse_mcp_server
from chrys.service.profiles.agents.schema import MCPServerConfig
from chrys.service.profiles.file_scan import ProfileLoadError, ProfileParseCache, profile_file_view
from chrys.service.profiles.models.loader import parse_model_mapping, scan_profile_dir
from chrys.service.profiles.models.schema import ModelProfile, is_model_profile_selectable

if TYPE_CHECKING:
    from chrys.service.mutations.restore_view import RollbackFiles
    from chrys.service.plugins.composition import Provider
    from chrys.service.plugins.manifest import ComponentSpec, InputSpec, PluginManifest

ATTACHMENTS = {"mcp": "mcp", "extensions": "extension"}

_ENV = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_HEADER = re.compile(r"[A-Za-z0-9_-]+")
_RESERVED = {
    "PATH",
    "HOME",
    "USERPROFILE",
    "SYSTEMROOT",
    "WINDIR",
    "SHELL",
    "COMSPEC",
    "LD_PRELOAD",
    "DYLD_INSERT_LIBRARIES",
    "PYTHONPATH",
    "PYTHONHOME",
}
_COMMON = {
    "name",
    "transport",
    "description",
    "tool_name_prefix",
    "allowed_tools",
    "request_timeout",
    "timeout",
    "max_tool_result_tokens",
    "use_progressive_disclosure",
    "always_load",
    "load_prompts",
    "expose_instructions",
}
_STDIO = {"command", "args", "cwd", "encoding"}
_HTTP = {"url", "terminate_on_close", "verify_ssl", "bypass_proxy"}


def _check(condition: object, message: str) -> None:
    if not condition:
        raise ManifestError(message, code="invalid_binding")


def _endpoint(value: Any) -> None:
    _check(isinstance(value, str) and value and not any(c.isspace() or c in "{}\\" for c in value), "Invalid endpoint.")
    url = urlsplit(value)
    _check(
        url.hostname
        and url.username is None
        and not url.query
        and not url.fragment
        and (url.scheme == "https" or (url.scheme == "http" and url.hostname in ("localhost", "127.0.0.1", "::1"))),
        "Use an explicit HTTPS or loopback HTTP endpoint without credentials, query or fragment.",
    )
    if url.port is not None:
        _check(url.port > 0, "Invalid endpoint port.")


def _mcp(data: dict[str, Any]) -> MCPServerConfig:
    _check(isinstance(data.get("name"), str) and data["name"].strip(), "Missing MCP name.")
    _check(not ("timeout" in data and "request_timeout" in data), "Conflicting MCP timeout aliases.")
    timeout = data.get("timeout", data.get("request_timeout"))
    _check(
        timeout is None or (type(timeout) in (int, float) and timeout > 0 and math.isfinite(timeout)),
        "MCP request_timeout must be a finite positive number or null.",
    )
    for name in (
        "use_progressive_disclosure",
        "load_prompts",
        "expose_instructions",
        "terminate_on_close",
        "verify_ssl",
        "bypass_proxy",
    ):
        _check(name not in data or type(data[name]) is bool, f"Expected a boolean for {name}.")
    _check(data.get("verify_ssl", True), "Managed connections require TLS verification.")
    for name in ("args", "allowed_tools", "always_load"):
        if name in data:
            _check(isinstance(data[name], list) and all(isinstance(x, str) for x in data[name]), f"Invalid {name}.")
    if data.get("transport") == "http":
        _endpoint(data.get("url"))
    return parse_mcp_server(data)


def validate_profile(kind: str, data: dict[str, Any], slots: dict[str, Any], path: str) -> None:
    """Decode using native loaders. No discovery, environment expansion or profile writes."""
    try:
        if kind == "agent":
            _check(
                not set(data).intersection(
                    {"acp", "extensions", "hooks", "model", "sub_agents", "approval", "skills", "sandbox"}
                ),
                "Bind agent dependencies through the manifest. Host approval policy applies.",
            )
            profile = parse_agent_mapping(data, Path(path))
            _check(
                not profile.tools.mcp and not profile.tools.web_fetch and not profile.tools.web_search,
                "Declare managed servers separately and bind them to the agent.",
            )
        elif kind == "model":
            _check(
                not set(data).intersection({"api_key", "http_headers", "sandbox"}),
                "Bind the model credential through inputs.",
            )
            model = parse_model_mapping(dict(data), Path(path))
            _check(is_model_profile_selectable(model) and model.verify_ssl, "Invalid or incomplete model profile.")
            if model.provider != "mock":
                _endpoint(model.base_url)
                _check("api_key" in slots, "A remote model requires an api_key secret input.")
            options = json.loads(model.chat_options or "{}")
            _check(
                isinstance(options, dict)
                and "{{" not in json.dumps(options)
                and not {"extra_headers", "extra_query", "api_key", "base_url"}.intersection(options),
                "Model options must be literal and cannot override the connection.",
            )
        else:
            stdio = data.get("transport") == "stdio"
            _check(
                not set(data) - (_COMMON | (_STDIO if stdio else _HTTP)),
                "Unknown or misplaced MCP fields. Use bindings for credentials and paths.",
            )
            _check(
                not set(slots).intersection(
                    {"headers"} if stdio else {"env", "command", "args", "cwd", "read_paths", "write_paths"}
                ),
                "MCP bindings do not match the transport.",
            )
            if stdio:
                _check(
                    "command" in slots and "command" not in data,
                    "Bind an explicit executable or interpreter input to command.",
                )
                _check(not data.get("cwd"), "Bind cwd through a directory input.")
            _check(not ({"request_timeout", "timeout"} <= set(slots)), "Conflicting timeout bindings.")
            _mcp(data)
    except (ProfileLoadError, ValueError, TypeError, OverflowError) as exc:
        raise ManifestError(f"Invalid {kind} profile in {path!r}: {exc}", code="invalid_profile") from exc


def native_models(cache: ProfileParseCache[ModelProfile] | None = None) -> dict[str, ModelProfile]:
    from chrys.service.profiles.models.registry import ModelProfileRegistry

    registry = ModelProfileRegistry()
    directory = registry.directory
    scan = scan_profile_dir(directory, cache=cache)
    registry.install_profiles(directory, scan)
    return {m.id: m for m in registry.list_profiles() if is_model_profile_selectable(m)}


def model_reference(model: ModelProfile) -> dict[str, Any]:
    # Do not fingerprint credential values in a portable reference.
    return NativeRef("model", "profile", "user", model.id).to_dict()


def model_target(profile: ModelProfile) -> dict[str, Any]:
    from chrys.service.llm.clients import effective_model_base_url
    from chrys.service.llm.request_fields import body_model

    # Pin the actual recipient, including provider defaults and the SDK's extra_body override.
    url = effective_model_base_url(profile)
    if url:
        _endpoint(url)
    try:
        options = json.loads(profile.chat_options or "{}")
    except TypeError, ValueError:
        options = {}
    model = body_model(options if isinstance(options, dict) else {}, profile.model_id)
    _check(
        isinstance(model, str) and (model or profile.provider == "mock") and "{{" not in model, "Invalid target model."
    )
    return {
        "provider": profile.provider,
        "base_url": url,
        "model_id": profile.model_id,
        "request_model": model,
        "verify_ssl": profile.verify_ssl,
        "bypass_proxy": profile.bypass_proxy,
        "api_style": profile.api_style,
    }


def consumer_name(parent: str, child: str = "", *, role: str = "chat") -> str:
    return f"{role}:{parent}/sub_agents:{child}" if child else f"{role}:{parent}"


def native_consumers(*, attaching: str = "") -> dict[str, dict[str, Any]]:
    from chrys.service.profiles.agents.identities import read_agent_identities

    try:
        agents = read_agent_identities()
    except OSError as exc:
        raise ManifestError(
            "Cannot read agent profiles to verify plugin attachments.", code="consumer_unavailable"
        ) from exc
    result = {}
    for agent in agents.values():
        if agent.is_acp:
            continue
        for child in [None, *agent.children]:
            target = agents.get(child) if child else agent
            if not target or target.is_acp:
                continue
            for role in ("workflow",) if agent.sub_agent_only else ("chat", "workflow"):
                name = consumer_name(agent.name, child or "", role=role)
                if not agent.id or not target.id:
                    if name == attaching:
                        missing = agent if not agent.id else target
                        raise ManifestError(
                            f"Agent {missing.name!r} needs a stable ID before attachment. "
                            "Start the TUI to migrate the agent YAML or add an explicit id.",
                            code="invalid_binding",
                        )
                    continue
                result[name] = {
                    "root": name,
                    "hops": [],
                    "profile": target.id,
                    "parent": agent.id,
                    "slots": list(ATTACHMENTS),
                }
    return result


def check_input(spec: InputSpec, value: Any, scope: ScopeEntity) -> Any:
    """Keep the spelling for later link revalidation. Never read a secret here."""
    if value is None:
        return None
    if spec.input_type == "secret":
        _check(
            isinstance(value, dict)
            and set(value) == {"env"}
            and isinstance(value["env"], str)
            and _ENV.fullmatch(value["env"]),
            f"{spec.key} requires an environment reference.",
        )
    elif spec.input_type in {"path", "interpreter"}:
        _check(isinstance(value, str) and value and "\x00" not in value, f"{spec.key} requires a path.")
        path = Path(value)
        if not path.is_absolute():
            _check(scope.primary_cwd, "User-level paths must be absolute.")
            path = Path(scope.primary_cwd or "") / path
        return str(path)
    elif spec.input_type == "host_ref" and spec.kind == "model":
        _check(
            isinstance(value, dict)
            and isinstance(value.get("native_id"), str)
            and value == NativeRef("model", "profile", "user", value["native_id"]).to_dict(),
            f"{spec.key} requires a model reference from plugin show --json.",
        )
    else:
        raise ManifestError(f"Unsupported input {spec.key!r}.", code="unsupported_input")
    return value


def _pin_input(
    spec: InputSpec,
    value: Any,
    *,
    files: RollbackFiles | None = None,
    models: ProfileParseCache[ModelProfile] | None = None,
) -> Any:
    if spec.input_type == "secret":
        _check(
            isinstance(value, dict)
            and set(value) == {"env"}
            and isinstance(value["env"], str)
            and _ENV.fullmatch(value["env"]),
            f"Invalid environment reference for {spec.key!r}.",
        )
        return value
    if spec.input_type == "host_ref":
        _check(isinstance(value, dict) and isinstance(value.get("native_id"), str), "Invalid model reference.")
        _check(spec.kind == "model", "Invalid native model kind.")
        with profile_file_view(files):
            profile = native_models(models).get(value["native_id"])
        _check(profile and value == model_reference(profile), f"Unknown model for {spec.key!r}.")
        if not profile:
            raise ManifestError("Missing model.")
        return {**value, **model_target(profile)}
    try:
        _check(isinstance(value, str) and Path(value).is_absolute(), f"Invalid path input {spec.key!r}.")
        planned = files.resolve(Path(value)) if files else (Path(value), None)
        if planned is None:
            raise FileNotFoundError(value)
        path, snapshot = planned
        # Rollback already resolved the planned links. The old parent may itself be replaced.
        resolved = path if snapshot else path.resolve(strict=True)
        proof: dict[str, Any] = {"path": str(resolved), "kind": spec.kind or "file"}
        if spec.kind == "dir" and spec.input_type == "path":
            _check(snapshot is None and resolved.is_dir(), f"{spec.key} requires a directory.")
            stat = resolved.stat()
            _check(stat.st_ino, f"{spec.key} requires a directory.")
            proof.update(device=stat.st_dev, inode=stat.st_ino)
        else:
            _check(
                spec.kind in ("file", "") and (snapshot is not None or resolved.is_file()),
                f"{spec.key} requires a regular file.",
            )
            if spec.input_type == "interpreter":
                executable = files.executable(path, snapshot) if snapshot and files else os.access(resolved, os.X_OK)
                _check(
                    executable and resolved.suffix.lower() not in (".bat", ".cmd"),
                    f"{spec.key} is not an executable interpreter.",
                )
                # Executing the resolved binary bypasses a virtual environment's entry point.
                proof.update(path=value, target=str(resolved))
                if snapshot:
                    proof["sha256"] = snapshot.content_hash
                else:
                    with resolved.open("rb") as stream:
                        proof["sha256"] = hashlib.file_digest(stream, "sha256").hexdigest()
        return proof
    except (OSError, RuntimeError, ValueError) as exc:
        raise ManifestError(f"Cannot resolve path input {spec.key!r}.", code="invalid_input") from exc


@dataclass(frozen=True)
class Choices:
    """Only this scope's edits are persisted. None explicitly hides a default input."""

    inputs: dict[str, Any] = field(default_factory=dict)
    mounts: dict[str, dict[str, str]] = field(default_factory=dict)
    hidden: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        data = {"inputs": self.inputs, "mounts": self.mounts, "hidden": list(self.hidden)}
        # Canonical JSON sorts mapping keys. Mount IDs are hashes, not execution order.
        if len(self.mounts) > 1:
            data["mount_order"] = list(self.mounts)
        return data

    @classmethod
    def read(cls, raw: dict[str, Any]) -> Choices:
        if (
            not isinstance(raw, dict)
            or not isinstance(raw.get("inputs", {}), dict)
            or not isinstance(raw.get("mounts", {}), dict)
        ):
            raise ValueError("Invalid plugin binding choices.")
        mounts = raw.get("mounts", {})
        order = raw.get("mount_order", sorted(mounts))
        if not isinstance(order, list) or not all(isinstance(k, str) for k in order) or sorted(order) != sorted(mounts):
            raise ValueError("Invalid plugin attachment order.")
        hidden = raw.get("hidden", [])
        fields = {"consumer", "slot", "ref", "parent", "profile"}
        if (
            not isinstance(hidden, list)
            or not all(isinstance(key, str) for key in hidden)
            or not all(
                isinstance(m, dict)
                and (set(m) == fields or (set(m) == fields | {"status"} and m["status"] == "stale"))
                and all(isinstance(v, str) for v in m.values())
                and m["slot"] in ATTACHMENTS
                for m in mounts.values()
            )
        ):
            raise ValueError("Invalid plugin attachment.")
        return cls(dict(raw.get("inputs", {})), {key: mounts[key] for key in order}, tuple(hidden))

    def effective_mounts(self, parent: Choices) -> dict[str, dict[str, str]]:
        """Apply directory hides and local attachments in execution order."""
        inherited = {k: v for k, v in parent.mounts.items() if k not in self.hidden}
        return {**inherited, **self.mounts}

    def mark_stale(self, keys: list[str]) -> Choices:
        """Keep the attachment ID so only an explicit attach or detach clears the block."""
        mounts = dict(self.mounts)
        for key in keys:
            mounts[key] = {**mounts[key], "status": "stale"}
        return Choices(self.inputs, mounts, self.hidden)

    @property
    def empty(self) -> bool:
        return not (self.inputs or self.mounts or self.hidden)


@dataclass(frozen=True)
class BindingEdit:
    inputs: dict[str, Any] = field(default_factory=dict)
    unset: tuple[str, ...] = ()
    clear: tuple[str, ...] = ()
    consumer: str = ""
    attach: tuple[str, ...] = ()
    detach: tuple[str, ...] = ()
    hide: tuple[str, ...] = ()
    unhide: tuple[str, ...] = ()


def mount_record(
    plugin_id: str, origin: str, consumer: str, slot: str, ref: str, profile: str, parent: str
) -> tuple[str, dict[str, str]]:
    """A hidden attachment keeps this identity even after the global mount is removed."""
    record = {"consumer": consumer, "slot": slot, "ref": ref, "profile": profile, "parent": parent}
    return path_safe_key([plugin_id, origin, record], prefix="mt_"), record


def edit_choices(
    manifest: PluginManifest, origin: str, scope: ScopeEntity, local: Choices, parent: Choices, change: BindingEdit
) -> Choices:
    models: ProfileParseCache[ModelProfile] = {}
    inputs = dict(local.inputs)
    actions = (*change.inputs, *change.unset, *change.clear)
    _check(len(actions) == len(set(actions)), "Conflicting input changes.")
    for key in actions:
        if key in change.unset:
            _check(key in manifest.inputs or key in inputs, f"Unknown input {key!r}.")
            inputs.pop(key, None)
            continue
        _check(key in manifest.inputs, f"Unknown input {key!r}.")
        value = change.inputs.get(key)
        _check(key in change.clear or value is not None, "Use --clear-input to mask an input.")
        inputs[key] = check_input(manifest.inputs[key], value, scope)
        if value is not None and manifest.inputs[key].input_type != "secret":
            _pin_input(manifest.inputs[key], inputs[key], models=models)
    mounts = dict(local.mounts)
    hidden = set(local.hidden)
    _check(bool(change.consumer) == bool(change.attach), "Use --consumer and --attach together.")
    if change.attach:
        consumer = change.consumer
        if not consumer.startswith(("chat:", "workflow:")):
            consumer = consumer_name(consumer)
        native = native_consumers(attaching=consumer).get(consumer)
        own = consumer.removeprefix(f"chat:{manifest.plugin_id}:")
        _check(
            native or (consumer.startswith(f"chat:{manifest.plugin_id}:agent/") and own in manifest.components),
            f"Unknown consumer {consumer!r}. See plugin show --json.",
        )
        for entry in change.attach:
            slot, _, ref = entry.partition("=")
            _check(
                slot in ATTACHMENTS
                and ref in manifest.components
                and manifest.components[ref].kind == ATTACHMENTS[slot],
                "Expected mcp=mcp/<id> or extensions=extension/<id>.",
            )
            key, record = mount_record(
                manifest.plugin_id,
                origin,
                consumer,
                slot,
                ref,
                native["profile"] if native else own,
                native["parent"] if native else own,
            )
            mounts[key] = record
    _check(not set(change.hide).intersection(change.unhide), "Conflicting visibility changes.")
    for key in change.detach:
        _check(key in mounts, f"Unknown local attachment {key!r}.")
        del mounts[key]
    for key in change.hide:
        _check(key in parent.mounts, f"Unknown inherited attachment {key!r}.")
        hidden.add(key)
    for key in change.unhide:
        _check(key in hidden, f"Attachment {key!r} is not hidden.")
        hidden.remove(key)
    return Choices(inputs, mounts, tuple(sorted(hidden)))


def validate_workflow_bindings(manifest: PluginManifest, slots: dict[str, Any]) -> None:
    if "interpreter" in slots:
        _input_spec(slots["interpreter"], manifest, "interpreter")
    for slot, kind in (("agents", "agent"), ("models", "model")):
        aliases = slots.get(slot, {})
        _check(isinstance(aliases, dict), f"Expected a workflow {slot} mapping.")
        for name, entry in aliases.items():
            ref = entry.get("ref") if isinstance(entry, dict) else None
            if not (
                name.strip()
                and isinstance(ref, str)
                and set(entry) <= {"ref", "import"}
                and ref.startswith(kind + "/")
                and ("import" in entry or ref in manifest.components)
            ):
                raise ManifestError(f"Invalid workflow {slot} binding for {name!r}.", code="invalid_binding")


def _input_spec(expr: Any, manifest: PluginManifest, expected: str, *, prefix: bool = False) -> InputSpec:
    _check(
        isinstance(expr, dict)
        and set(expr) <= ({"input", "prefix"} if prefix else {"input"})
        and isinstance(expr.get("input"), str)
        and expr["input"] in manifest.inputs,
        "Expected an input binding.",
    )
    key = expr["input"]
    spec = manifest.inputs[key]
    _check(
        spec.input_type == expected or (expected == "dir" and spec.input_type == "path" and spec.kind == "dir"),
        f"Input {key!r} is not a {expected} input.",
    )
    return spec


def _input(expr: Any, manifest: PluginManifest, inputs: dict[str, Any], expected: str, *, prefix: bool = False) -> Any:
    spec = _input_spec(expr, manifest, expected, prefix=prefix)
    key = spec.key
    value = inputs.get(key)
    _check(value is not None or spec.optional, f"Bind required input {key!r} before enabling this component.")
    if expected == "secret":
        literal = expr.get("prefix", "")
        _check(isinstance(literal, str) and not any(c in literal for c in "\r\n\x00"), "Invalid credential prefix.")
        return None if value is None else {"env": value["env"], "prefix": literal}
    if value is None or expected == "host_ref":
        return value
    return value["path"]


def _server(
    manifest: PluginManifest, comp: ComponentSpec, settings: dict[str, Any], inputs: dict[str, Any]
) -> dict[str, Any]:
    data = dict(comp.profile or {})
    slots = manifest.bindings.get(comp.component_id, {})
    if "timeout" in data:
        data["request_timeout"] = data.pop("timeout")
    for name, expr in slots.items():
        if name.startswith("x-"):
            continue
        if name in ("headers", "env"):
            _check(isinstance(expr, dict), f"{name} requires a mapping.")
            result = {}
            header_names: set[str] = set()
            for key, ref in expr.items():
                if name == "env":
                    _check(
                        _ENV.fullmatch(key)
                        and key.upper() not in _RESERVED
                        and not key.upper().startswith(("CHRYS_", "ICODE_", "LD_", "DYLD_")),
                        f"Invalid or reserved environment key {key!r}.",
                    )
                else:
                    _check(
                        _HEADER.fullmatch(key)
                        and key.lower() not in {"host", "content-length", "transfer-encoding", "connection"}
                        and key.lower() not in header_names,
                        f"Invalid or duplicate header {key!r}.",
                    )
                    header_names.add(key.lower())
                value = _input(ref, manifest, inputs, "secret", prefix=True)
                if value is not None:
                    result[key] = value
            data[name] = result
        elif name in ("read_paths", "write_paths", "args"):
            _check(isinstance(expr, list), f"Expected a list for {name}.")
            items = []
            for item in expr:
                if name == "args" and isinstance(item, str):
                    items.append(item)
                elif (path := _input(item, manifest, inputs, "path" if name == "args" else "dir")) is not None:
                    items.append(path)
            data[name] = items
        elif name == "command":
            data[name] = _input(expr, manifest, inputs, "interpreter")
            _check(data[name], "Missing command input.")
        elif name == "cwd":
            if (cwd := _input(expr, manifest, inputs, "dir")) is not None:
                data[name] = cwd
        else:
            _check(
                isinstance(expr, dict)
                and set(expr) == {"setting"}
                and isinstance(expr["setting"], str)
                and expr["setting"] in settings,
                f"Bind {name} to a setting with a value.",
            )
            data["request_timeout" if name == "timeout" else name] = settings[expr["setting"]]
    try:
        _mcp({k: v for k, v in data.items() if k not in ("headers", "env")})
    except (ProfileLoadError, TypeError, ValueError, OverflowError) as exc:
        raise ManifestError(f"Invalid server {comp.component_id}: {exc}", code="invalid_binding") from exc
    return data


def effective_inputs(manifest: PluginManifest, *layers: Choices) -> dict[str, Any]:
    """Merge input references without resolving credentials. An explicit None masks the default."""
    values = {k: {"env": v.env} for k, v in manifest.inputs.items() if v.env and v.input_type == "secret"}
    for layer in layers:
        values.update(layer.inputs)
    return values


def _instance_config(
    manifest: PluginManifest, comp: ComponentSpec, settings: dict[str, Any], overrides: Any
) -> tuple[dict[str, Any], dict[str, str]]:
    """Use literal setting values and remap typed references, never raw local input values."""
    _check(isinstance(overrides, dict) and not overrides.keys() - {"settings", "inputs"}, "Invalid binding 'with'.")
    edits = overrides.get("settings", {})
    refs = overrides.get("inputs", {})
    _check(isinstance(edits, dict) and not edits.keys() - comp.instance_settings, "Invalid instance settings.")
    _check(isinstance(refs, dict) and not refs.keys() - comp.instance_inputs, "Invalid instance inputs.")
    for key, value in edits.items():
        manifest.validate_setting(key, value)
    sources = {key: key for key in comp.inputs}
    for key, expr in refs.items():
        expected = manifest.inputs[key]
        source = _input_spec(expr, manifest, expected.input_type)
        _check((source.kind or "file") == (expected.kind or "file"), f"Wrong input kind for {key!r}.")
        sources[key] = source.key
    return {**settings, **edits} if edits else settings, sources


def consumed_inputs(manifest: PluginManifest, path: ConsumerPath, component: ComponentSpec) -> set[str]:
    """Include absent optional inputs in inheritance invalidation, under their selected source names."""
    if path.hops and (hop := path.hops[-1]).slot in ATTACHMENTS:
        parent = path.hops[-2].provider_ref.component_id if len(path.hops) > 1 else path.root.rsplit(":", 1)[-1]
        for item in manifest.bindings.get(parent, {}).get(hop.slot, []):
            if "import" not in item and item["ref"] == component.component_id and item.get("as", "") == hop.instance_id:
                _, sources = _instance_config(manifest, component, {}, item.get("with", {}))
                return set(sources.values())
    return set(component.inputs)


def compile_bindings(
    manifest: PluginManifest,
    origin: str,
    roots: tuple[str, ...],
    settings: dict[str, Any],
    local: Choices,
    parent: Choices,
    providers: dict[str, Provider] | None = None,
    unavailable: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Resolve once for preview. The snapshot and every grant cover the same paths."""
    from chrys.service.plugins.composition import linked_provider, resource_bindings
    from chrys.service.plugins.manifest import component_support_problem, valid_instance

    models: ProfileParseCache[ModelProfile] = {}
    mounts = local.effective_mounts(parent)
    values = effective_inputs(manifest, parent, local)
    nodes: dict[ConsumerPath, tuple[dict[str, Any], dict[str, Any]]] = {}
    instances: dict[ConsumerPath, dict[str, Any]] = {}
    skipped = []
    pid = manifest.plugin_id

    def resolve(owner: Provider | None, item: dict[str, Any], kind: str) -> tuple[ComponentRef, Provider | None]:
        linked = linked_provider(owner.manifest if owner else manifest, item, providers) or owner
        package = linked.manifest if linked else manifest
        ref = item["ref"]
        _check(ref in package.components and package.components[ref].kind == kind, f"Wrong component for {kind!r}.")
        return ComponentRef(package.plugin_id, linked.origin if linked else origin, ref), linked

    def visit(
        cid: str,
        path: ConsumerPath,
        consumer: str,
        owner: Provider | None = None,
        optional: bool = False,
    ) -> None:
        _check(len(nodes) < 1000 and len(path.hops) < 32, "Plugin dependency graph is too large.")
        package = owner.manifest if owner else manifest
        comp = package.components[cid]
        if path in nodes:
            if not optional:
                nodes[path][0]["optional"] = False
            return
        if problem := component_support_problem(package, comp):
            raise ManifestError(problem, code="unsupported_component")
        overrides = instances.get(path, {})
        options, sources = _instance_config(package, comp, owner.settings if owner else settings, overrides)
        available = owner.inputs if owner else values
        inputs = {}
        for key, source in sources.items():
            spec = package.inputs[key]
            value = available.get(source)
            if value is None:
                _check(spec.optional, f"Bind required input {source!r}.")
                continue
            _check(spec.is_known_type, f"Unsupported input {key!r}.")
            inputs[key] = _pin_input(package.inputs[source], value, models=models)
        node: dict[str, Any] = {"component": cid, "path": path.to_dict(), "consumer": consumer, "optional": optional}
        slots = package.bindings.get(cid, {})
        if comp.kind == "mcp":
            node["server"] = _server(package, comp, options, inputs)
            if path.hops[-1].instance_id:
                node["server"]["name"] = path.hops[-1].instance_id
        elif comp.kind == "extension":
            if resources := resource_bindings(package, cid, providers or {}):
                node["resources"] = resources
            # An explicit override can equal the default. Put both effective
            # configurations in the plan so the preview can group them exactly.
            if overrides or owner or (comp.exports or {}).get("runtime") == "session":
                node["settings"] = {k: options[k] for k in comp.settings if k in options}
                node["inputs"] = {k: pin["path"] for k, pin in inputs.items()}
            node["exports"] = comp.exports
            node["uses_model"] = comp.raw.get("uses_model", False)
        elif comp.kind == "hook":
            from chrys.service.plugins.managed_hooks import compile_hook

            node["hook"] = compile_hook(package, comp, package.files, options, inputs)
        elif comp.kind == "model":
            if "api_key" in slots:
                node["api_key"] = _input(slots["api_key"], package, inputs, "secret")
                _check(node["api_key"], "Missing model API key reference.")
            node["endpoint"] = model_target(parse_model_mapping(dict(comp.profile or {}), Path(comp.path)))
        elif comp.kind == "workflow":
            if "interpreter" in slots:
                node["interpreter"] = _input(slots["interpreter"], package, inputs, "interpreter")
                _check(node["interpreter"], "Missing workflow interpreter.")
            for slot in ("agents", "models"):
                for name, entry in slots.get(slot, {}).items():
                    provider, linked = resolve(owner, entry, "agent" if slot == "agents" else "model")
                    hop = ConsumerHop(slot, name, provider)
                    prefix = "chat:" if slot == "agents" else ""
                    visit(entry["ref"], ConsumerPath(path.root, (hop,)), f"{prefix}{pid}:{cid}/{slot}:{name}", linked)
        elif comp.kind == "agent":
            children: dict[str, ComponentRef] = {}
            for slot, entries in slots.items():
                if slot.startswith("x-"):
                    continue
                if slot == "model":
                    if isinstance(entries, dict) and "input" in entries:
                        node["model"] = _input(entries, package, inputs, "host_ref")
                        continue
                    entries = [entries]
                _check(isinstance(entries, list), f"Invalid agent slot {slot!r}.")
                for item in entries:
                    _check(
                        isinstance(item, dict)
                        and set(item)
                        <= ({"ref", "import", "as", "with", "optional"} if slot in ATTACHMENTS else {"ref", "import"})
                        and valid_instance(item)
                        and isinstance(item.get("ref"), str)
                        and type(item.get("optional", False)) is bool,
                        f"Invalid binding for {slot!r}.",
                    )
                    ref = item["ref"]
                    kind = "agent" if slot == "sub_agents" else ATTACHMENTS.get(slot, slot)
                    provider, linked = resolve(owner, item, kind)
                    target_package = linked.manifest if linked else manifest
                    if slot == "sub_agents":
                        if problem := target_package.sub_agent_problem(ref):
                            raise ManifestError(problem, code="unsupported_component")
                        _check(
                            children.setdefault(ref, provider) == provider,
                            f"Duplicate sub-agent tool name for {ref!r}.",
                        )
                    optional_binding = item.get("optional", False) and ("import" in item or ref not in comp.requires)
                    exports = target_package.components[ref].exports or {}
                    _check(
                        not (
                            kind == "extension"
                            and optional_binding
                            and (exports.get("before_tool_hooks") or exports.get("after_tool_hooks"))
                        ),
                        "Extensions with tool hooks cannot be optional.",
                    )
                    subpath = ConsumerPath(path.root, (*path.hops, ConsumerHop(slot, item.get("as", ""), provider)))
                    target = consumer if slot != "sub_agents" else f"{consumer}/sub_agents:{provider.qualified_route}"
                    overrides_for_child = item.get("with", {})
                    previous = instances.setdefault(subpath, overrides_for_child)
                    # JSON distinguishes true from 1, including inside nested setting values.
                    if previous is not overrides_for_child:
                        try:
                            same = canonical_json_bytes(previous) == canonical_json_bytes(overrides_for_child)
                        except ValueError:
                            same = False
                        _check(same, f"Conflicting overrides for {ref!r}. Select another instance with 'as'.")
                    checkpoint = len(nodes)
                    try:
                        visit(ref, subpath, target, linked, optional_binding)
                    except ManifestError as exc:
                        if not optional_binding:
                            raise
                        # Drop the whole optional branch, including any already resolved requirements.
                        while len(nodes) > checkpoint:
                            nodes.popitem()
                        skipped.append(f"{ref}: {exc}")
        # Keep missing optional sources so a later provider binding also requires confirmation.
        nodes[path] = node, {source: inputs.get(key) for key, source in sources.items()}

    def link(cid: str, path: ConsumerPath, consumer: str) -> bool:
        # Only host capability failures may shrink defaults and retained selections.
        checkpoint = len(nodes)
        try:
            visit(cid, path, consumer)
            return True
        except ManifestError as exc:
            if exc.code != "unsupported_component":
                raise
            if unavailable is None:
                raise UnsupportedFeatureError(str(exc), code=exc.code) from exc
            unavailable[cid] = str(exc)
            while len(nodes) > checkpoint:
                nodes.popitem()
            return False

    # Hook short-circuiting makes declaration order observable, independent of --select order.
    selected = set(roots)
    for cid in manifest.components:
        if cid in selected and cid.startswith(("agent/", "model/", "hook/", "workflow/")):
            route = f"{pid}:{cid}"
            link(cid, ConsumerPath(f"discovery:{route}"), "*" if cid.startswith("hook/") else consumer_name(route))
    native = None
    for key, record in mounts.items():
        if record.get("status") == "stale":
            continue
        consumer = record["consumer"]
        ref = record["ref"]
        _check(
            ref in manifest.components and manifest.components[ref].kind == ATTACHMENTS[record["slot"]],
            f"Missing mounted component {ref!r}. Detach it first.",
        )
        if consumer.startswith(f"chat:{pid}:agent/"):
            own = consumer.removeprefix("chat:")
            if unavailable and record["profile"] in unavailable:
                mounts[key] = {**record, "status": "stale"}
                continue
            _check(own.removeprefix(f"{pid}:") in selected, "Enable the target agent before attaching a component.")
            root = f"discovery:{own}"
        else:
            if native is None:
                native = native_consumers()
            target = native.get(consumer)
            _check(
                target and all(target[k] == record[k] for k in ("profile", "parent")), f"Consumer {consumer!r} changed."
            )
            root = consumer
        path = ConsumerPath(root, (ConsumerHop(record["slot"], "", ComponentRef(pid, origin, ref)),))
        if not link(ref, path, consumer):
            mounts[key] = {**record, "status": "stale"}
    if not nodes and not mounts and not local.hidden:
        return {}
    pins: dict[str, Any] = {}
    imported: dict[str, dict[str, Any]] = {}
    for path, (_, used) in nodes.items():
        owner_id = path.hops[-1].provider_ref.plugin_id if path.hops else pid
        present = {key: pin for key, pin in used.items() if pin is not None}
        if owner_id == pid:
            pins.update(present)
        elif providers:
            record = imported.setdefault(owner_id, {"inputs": {}, "pins": {}})
            record["inputs"].update({key: providers[owner_id].inputs.get(key) for key in used})
            record["pins"].update(present)
    return {
        **({"providers": imported} if imported else {}),
        "nodes": [node for node, _ in nodes.values()],
        "inputs": {k: values[k] for k in pins},
        "pins": pins,
        "mounts": mounts,
        "skipped": skipped,
    }


def recheck_bindings(manifest: PluginManifest, graph: dict[str, Any], *, files: RollbackFiles | None = None) -> None:
    models: ProfileParseCache[ModelProfile] = {}
    for name, value in graph.get("inputs", {}).items():
        if (
            value is not None
            and _pin_input(manifest.inputs[name], value, files=files, models=models) != graph["pins"][name]
        ):
            raise PlanError(f"Input {name!r} changed. Preview the activation again.", code="input_changed")
    native = None
    for record in graph.get("mounts", {}).values():
        if record.get("status") == "stale":
            continue
        consumer = record["consumer"]
        if not consumer.startswith(f"chat:{manifest.plugin_id}:agent/"):
            if native is None:
                with profile_file_view(files):
                    native = native_consumers()
            target = native.get(consumer)
            if not target or any(target[k] != record[k] for k in ("profile", "parent")):
                raise PlanError(f"Consumer {consumer!r} changed.", code="consumer_changed")

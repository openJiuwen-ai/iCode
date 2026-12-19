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
    path_safe_key,
)
from chrys.foundation.platform import get_platform
from chrys.service.plugins.errors import ManifestError, PlanError
from chrys.service.profiles.agents.loader import parse_agent_mapping, parse_mcp_server
from chrys.service.profiles.agents.schema import MCPServerConfig
from chrys.service.profiles.file_scan import ProfileLoadError, profile_file_view
from chrys.service.profiles.models.loader import parse_model_mapping
from chrys.service.profiles.models.schema import ModelProfile, is_model_profile_selectable

if TYPE_CHECKING:
    from chrys.service.mutations.restore_view import RollbackFiles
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


def native_models() -> dict[str, ModelProfile]:
    from chrys.service.profiles.models.registry import ModelProfileRegistry

    registry = ModelProfileRegistry()
    directory, scan = registry.read_profiles()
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
    from chrys.foundation.config.errors import ConfigError
    from chrys.service.profiles.agents.registry import AgentProfileRegistry

    agents = AgentProfileRegistry()
    try:
        agents.load_all_readonly()
    except ConfigError as exc:
        raise ManifestError(
            "Cannot read agent profiles to verify plugin attachments.", code="consumer_unavailable"
        ) from exc
    result = {}
    for agent in agents.list_profiles(include_sub_agent_only=True):
        if agent.acp is not None:
            continue
        for child in [None, *agent.sub_agents.agents]:
            target = agents.get(child.profile) if child else agent
            if not target or target.acp is not None:
                continue
            for role in ("workflow",) if agent.sub_agent_only else ("chat", "workflow"):
                name = consumer_name(agent.name, child.profile if child else "", role=role)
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


def _pin_input(spec: InputSpec, value: Any, *, files: RollbackFiles | None = None) -> Any:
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
            profile = native_models().get(value["native_id"])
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
                if snapshot and files and not files.writes_in_place(path):
                    # Windows X_OK checks existence. A new POSIX file has no execute bits.
                    executable = get_platform().is_windows
                else:
                    executable = os.access(resolved, os.X_OK)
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


def edit_choices(
    manifest: PluginManifest, origin: str, scope: ScopeEntity, local: Choices, parent: Choices, change: BindingEdit
) -> Choices:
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
            _pin_input(manifest.inputs[key], inputs[key])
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
            record = {
                "consumer": consumer,
                "slot": slot,
                "ref": ref,
                "profile": native["profile"] if native else own,
                "parent": native["parent"] if native else own,
            }
            key = path_safe_key([manifest.plugin_id, origin, record], prefix="mt_")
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
                and set(entry) == {"ref"}
                and ref in manifest.components
                and manifest.components[ref].kind == kind
            ):
                raise ManifestError(f"Invalid workflow {slot} binding for {name!r}.", code="invalid_binding")


def _input_spec(expr: Any, manifest: PluginManifest, expected: str, *, prefix: bool = False) -> InputSpec:
    _check(
        isinstance(expr, dict)
        and set(expr) <= ({"input", "prefix"} if prefix else {"input"})
        and isinstance(expr.get("input"), str),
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


def compile_bindings(
    manifest: PluginManifest,
    origin: str,
    roots: tuple[str, ...],
    settings: dict[str, Any],
    local: Choices,
    parent: Choices,
) -> dict[str, Any]:
    """Resolve once for preview. The snapshot and every grant cover the same paths."""
    from chrys.service.plugins.manifest import component_support_problem

    inherited = {k: v for k, v in parent.mounts.items() if k not in local.hidden}
    mounts = {**inherited, **local.mounts}
    values = effective_inputs(manifest, parent, local)
    nodes: dict[ConsumerPath, tuple[dict[str, Any], dict[str, Any]]] = {}
    skipped = []
    pid = manifest.plugin_id

    def visit(cid: str, path: ConsumerPath, consumer: str, optional: bool = False) -> None:
        _check(len(nodes) < 1000 and len(path.hops) < 32, "Plugin dependency graph is too large.")
        comp = manifest.components[cid]
        if path in nodes:
            if not optional:
                nodes[path][0]["optional"] = False
            return
        if problem := component_support_problem(manifest, comp):
            raise ManifestError(problem, code="unsupported_component")
        inputs = {}
        for key in comp.inputs:
            spec = manifest.inputs[key]
            value = values.get(key)
            if value is None:
                _check(spec.optional, f"Bind required input {key!r}.")
                continue
            _check(spec.is_known_type, f"Unsupported input {key!r}.")
            inputs[key] = _pin_input(spec, value)
        node: dict[str, Any] = {"component": cid, "path": path.to_dict(), "consumer": consumer, "optional": optional}
        slots = manifest.bindings.get(cid, {})
        if comp.kind == "mcp":
            node["server"] = _server(manifest, comp, settings, inputs)
        elif comp.kind == "extension":
            node["exports"] = comp.exports
            node["uses_model"] = comp.raw.get("uses_model", False)
        elif comp.kind == "hook":
            from chrys.service.plugins.managed_hooks import compile_hook

            node["hook"] = compile_hook(manifest, comp, manifest.files, settings, inputs)
        elif comp.kind == "model":
            if "api_key" in slots:
                node["api_key"] = _input(slots["api_key"], manifest, inputs, "secret")
                _check(node["api_key"], "Missing model API key reference.")
            node["endpoint"] = model_target(parse_model_mapping(dict(comp.profile or {}), Path(comp.path)))
        elif comp.kind == "workflow":
            if "interpreter" in slots:
                node["interpreter"] = _input(slots["interpreter"], manifest, inputs, "interpreter")
                _check(node["interpreter"], "Missing workflow interpreter.")
            for slot in ("agents", "models"):
                for name, entry in slots.get(slot, {}).items():
                    ref = entry["ref"]
                    hop = ConsumerHop(slot, name, ComponentRef(pid, origin, ref))
                    prefix = "chat:" if slot == "agents" else ""
                    visit(ref, ConsumerPath(path.root, (hop,)), f"{prefix}{pid}:{cid}/{slot}:{name}")
        elif comp.kind == "agent":
            if path.hops and path.hops[-1].slot == "sub_agents":
                _check(not slots.get("sub_agents"), "Nested sub-agent dispatch is not supported.")
            for slot, entries in slots.items():
                if slot.startswith("x-"):
                    continue
                if slot == "model":
                    if isinstance(entries, dict) and "input" in entries:
                        node["model"] = _input(entries, manifest, inputs, "host_ref")
                        continue
                    entries = [entries]
                _check(isinstance(entries, list), f"Invalid agent slot {slot!r}.")
                for item in entries:
                    _check(
                        isinstance(item, dict)
                        and set(item) <= ({"ref", "optional"} if slot in ATTACHMENTS else {"ref"})
                        and isinstance(item.get("ref"), str)
                        and type(item.get("optional", False)) is bool,
                        f"Invalid binding for {slot!r}.",
                    )
                    ref = item["ref"]
                    kind = "agent" if slot == "sub_agents" else ATTACHMENTS.get(slot, slot)
                    _check(
                        ref in manifest.components and manifest.components[ref].kind == kind,
                        f"Wrong component for {slot!r}.",
                    )
                    optional_binding = item.get("optional", False) and ref not in comp.requires
                    exports = manifest.components[ref].exports or {}
                    _check(
                        not (
                            kind == "extension"
                            and optional_binding
                            and (exports.get("before_tool_hooks") or exports.get("after_tool_hooks"))
                        ),
                        "Extensions with tool hooks cannot be optional.",
                    )
                    subpath = ConsumerPath(
                        path.root, (*path.hops, ConsumerHop(slot, "", ComponentRef(pid, origin, ref)))
                    )
                    target = consumer if slot != "sub_agents" else f"{consumer}/sub_agents:{pid}:{ref}"
                    checkpoint = len(nodes)
                    try:
                        visit(ref, subpath, target, optional_binding)
                    except ManifestError as exc:
                        if not optional_binding:
                            raise
                        # Drop the whole optional branch, including any already resolved requirements.
                        while len(nodes) > checkpoint:
                            nodes.popitem()
                        skipped.append(f"{ref}: {exc}")
        nodes[path] = node, inputs

    # Hook short-circuiting makes declaration order observable, independent of --select order.
    selected = set(roots)
    for cid in manifest.components:
        if cid in selected and cid.startswith(("agent/", "model/", "hook/", "workflow/")):
            route = f"{pid}:{cid}"
            visit(cid, ConsumerPath(f"discovery:{route}"), "*" if cid.startswith("hook/") else consumer_name(route))
    native = None
    for record in mounts.values():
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
            _check(own.removeprefix(f"{pid}:") in roots, "Enable the target agent before attaching a component.")
            root = f"discovery:{own}"
        else:
            if native is None:
                native = native_consumers()
            target = native.get(consumer)
            _check(
                target and all(target[k] == record[k] for k in ("profile", "parent")), f"Consumer {consumer!r} changed."
            )
            root = consumer
        visit(ref, ConsumerPath(root, (ConsumerHop(record["slot"], "", ComponentRef(pid, origin, ref)),)), consumer)
    if not nodes and not mounts and not local.hidden:
        return {}
    pins = {key: value for _, inputs in nodes.values() for key, value in inputs.items()}
    return {
        "nodes": [node for node, _ in nodes.values()],
        "inputs": {k: values[k] for k in pins},
        "pins": pins,
        "mounts": mounts,
        "skipped": skipped,
    }


def recheck_bindings(manifest: PluginManifest, graph: dict[str, Any], *, files: RollbackFiles | None = None) -> None:
    for name, value in graph.get("inputs", {}).items():
        if _pin_input(manifest.inputs[name], value, files=files) != graph["pins"][name]:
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

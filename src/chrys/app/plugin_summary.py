# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Human-readable summaries of the exact operations held by the plugin manager."""

from __future__ import annotations

import shlex
from typing import TYPE_CHECKING, Any

from rich.cells import cell_len
from rich.text import Text

from chrys.foundation.i18n import MessageDef, msg
from chrys.foundation.i18n.formatting import format_message, sanitize_legacy_scalar
from chrys.foundation.models.plugins import USER_SCOPE_KEY
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.command_line import join_windows_command_line
from chrys.service.plugins.plan import PlanDocument
from chrys.service.plugins.runtime import session_group

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

    from chrys.app.plugin_management import Preview
    from chrys.foundation.i18n import MessageRef

_INSTALL = msg("tui.plugins.install", fallback="Install")
_ENABLE = msg("tui.plugins.enable", fallback="Enable")
_DISABLE = msg("tui.plugins.disable", fallback="Disable")
_UNINSTALL = msg("tui.plugins.uninstall", fallback="Uninstall")
_CONFIGURE = msg("tui.plugins.configure", fallback="Configure")
_UPDATE = msg("tui.plugins.update", fallback="Update")
_ROLLBACK = msg("tui.plugins.rollback", fallback="Roll back")
_ACTIVE = msg("tui.plugins.active", fallback="Active")
_INACTIVE = msg("tui.plugins.inactive", fallback="Inactive")
_MASKED = msg("tui.plugins.masked", fallback="Hidden here")
_BLOCKED = msg("tui.plugins.blocked", fallback="Blocked")
_CORRUPTED = msg("tui.plugins.corrupted", fallback="Damaged")
_GLOBAL_SCOPE = msg("tui.plugins.global_scope", fallback="All working directories")
_WORKDIR = msg("tui.plugins.workdir", fallback="Working directory")
_SCOPE = msg("tui.plugins.scope", fallback="Applies to")
_FROM = msg("tui.plugins.from", fallback="Current source")
_SOURCE = msg("tui.plugins.source", fallback="Source")
_INSTALLED = msg("tui.plugins.installed", fallback="Installed here")
_TRACKING = msg("tui.plugins.tracking", fallback="Git ref")
_ENABLED = msg("tui.plugins.enabled", fallback="Enabled components")
_DEPENDS = msg("tui.plugins.depends", fallback="Dependencies")
_GRANT = msg("tui.plugins.grant", fallback="New authorizations")
_REVOKE = msg("tui.plugins.revoke", fallback="Revoked authorizations")
_NO_CHANGES = msg("tui.plugins.no_changes", fallback="No changes are needed.")
_DONE = msg("tui.plugins.done", fallback="Changes saved")
_LATER = msg("tui.plugins.later", fallback="Takes effect on the next turn or reload.")
_INHERIT = msg("tui.plugins.inherit", fallback="This directory will use the global installation again.")
_MASK = msg("tui.plugins.mask", fallback="This directory will block the global plugin.")
_PENDING = msg("tui.plugins.pending", fallback="Settings take effect when the plugin is enabled.")
_REPLACE = msg("tui.plugins.replace", fallback="Replaces the installation or overrides in this directory.")
_EMPTY = msg("tui.plugins.empty", fallback="No plugins in this scope.")
_SETTINGS = msg("tui.plugins.settings", fallback="Settings")
_INPUTS = msg("tui.plugins.inputs", fallback="Inputs")
_ATTACHMENTS = msg("tui.plugins.attachments", fallback="Attachments")
_HIDDEN = msg("tui.plugins.hidden", fallback="Hidden attachments")
_REMOVE = msg("tui.plugins.remove", fallback="Remove")
_COMPONENTS = msg("tui.plugins.components", fallback="Components")
_UNAVAILABLE = msg("tui.plugins.unavailable", fallback="Unavailable")
_LOADED = msg("tui.plugins.loaded", fallback="Workflow loaded")
_NODES = msg("tui.plugins.nodes", fallback="Nodes")
_TOOLS = msg("tui.plugins.tools", fallback="Available tools")
_PREVIEW_ONLY = msg("tui.plugins.preview_only", fallback="Preview only. Nothing has been installed.")
_USES_MODEL = msg("tui.plugins.uses_model", fallback="This extension can call the current model.")
_TEST_LOAD = msg(
    "tui.plugins.test_load",
    fallback="Loads the module and runs its top-level code once. No nodes run and no trust decision is saved.",
)
_TEST_TOOLS = msg("tui.plugins.test_tools", fallback="Connects once to list tools. No tools will be called.")
_INTERPRETER = msg("tui.plugins.interpreter", fallback="Interpreter")
_COMMAND = msg("tui.plugins.command", fallback="Command")
_READ = msg("tui.plugins.read", fallback="Read access")
_WRITE = msg("tui.plugins.write", fallback="Write access")
_CREDENTIALS = msg("tui.plugins.credentials", fallback="Credential variables")
_CONSUMER = msg("tui.plugins.consumer", fallback="Used by")
_SESSION_SHARED = msg("tui.plugins.session_shared", fallback="Share one instance in this chat")
_PUBLIC = msg("tui.plugins.public", fallback="Available to other plugins")
_ENDPOINT = msg("tui.plugins.endpoint", fallback="Endpoint")
_EXTENSION = msg("tui.plugins.extension", fallback="Runs in the host process")
_HOOKS = msg("tui.plugins.hooks", fallback="Hooks")
_TIME = msg("tui.plugins.time", fallback="Applied at")

_MODEL = msg("tui.plugins.model", fallback="Model")
_BOUND = msg("tui.plugins.bound", fallback="Bound components")

_ACTIONS = {
    "install": _INSTALL,
    "enable": _ENABLE,
    "disable": _DISABLE,
    "uninstall": _UNINSTALL,
    "configure": _CONFIGURE,
    "update": _UPDATE,
    "rollback": _ROLLBACK,
}
_STATES = {"active": _ACTIVE, "inactive": _INACTIVE, "masked": _MASKED, "blocked": _BLOCKED, "corrupted": _CORRUPTED}


def _value(value: Any) -> str:
    if isinstance(value, dict):
        return ", ".join(f"{key}={_value(item)}" for key, item in value.items())
    if isinstance(value, (tuple, list)):
        return ", ".join(map(_value, value))
    return str(value) if value is not None else "—"


def _source(source: dict[str, Any]) -> str:
    origin = source["origin"]
    location = origin["locator"]
    if origin.get("subdir"):
        location += "#" + origin["subdir"]
    return "  ·  ".join(filter(None, (source.get("display_version"), location, source.get("git_ref"))))


def _consumer(name: str, plugin: str) -> str:
    name = name.removeprefix(f"chat:{plugin}:")
    if name.startswith("workflow/"):
        name = name.replace("/agents:", " → ", 1)
    return name.replace("/sub_agents:", " → ")


def _binding_label(plugin: str, cid: str, path: dict[str, Any]) -> str:
    if hops := path.get("hops"):
        hop = hops[-1]
        owner = hop["provider_ref"]["plugin_id"]
        if owner != plugin:
            cid = f"{owner}:{cid}"
        if hop["slot"] in ("extensions", "mcp") and hop["instance_id"]:
            cid += f"  ·  {hop['instance_id']}"
    return cid


class PluginSummary:
    def __init__(self, render: Callable[[MessageRef], str] = format_message) -> None:
        self.render = render
        self.body = Text()

    def label(self, message: MessageDef) -> str:
        return self.render(message.bind())

    def line(self, value: Any, label: MessageDef | None = None, *, heading: bool = False) -> None:
        if self.body:
            self.body.append("\n\n" if heading else "\n")
        if label:
            key = self.label(label)
            self.body.append(key + " " * max(2, 14 - cell_len(key)), style="bold")
        self.body.append(sanitize_legacy_scalar(_value(value)), style="bold" if heading else "")

    def _execution(self, spec: dict[str, Any]) -> None:
        command = spec["script"]["path"] if "script" in spec else spec.get("command")
        if command:
            join = join_windows_command_line if get_platform().is_windows else shlex.join
            self.line(join([command, *spec.get("args", [])]), _COMMAND)
        if spec.get("url"):
            self.line(spec["url"], _ENDPOINT)
        for key, label in (("cwd", _WORKDIR), ("read_paths", _READ), ("write_paths", _WRITE)):
            if spec.get(key):
                self.line(spec[key], label)
        for field in ("headers", "env"):
            for target, ref in spec.get(field, {}).items():
                if "env" in ref:
                    self.line(f"{target}  ←  ${ref['env']}", _CREDENTIALS)

    def _choices(self, choices: dict[str, Any], bindings: dict[str, Any], *, show_ids: bool = False) -> None:
        # The graph includes inherited references but omits unused and explicitly cleared inputs.
        for key, value in (choices.get("inputs", {}) | bindings.get("inputs", {})).items():
            if isinstance(value, dict):
                value = "$" + value["env"] if "env" in value else value["native_id"]
            self.line({key: value}, _INPUTS)
        for key, mount in bindings.get("mounts", choices.get("mounts", {})).items():
            label = _UNAVAILABLE if mount.get("status") == "stale" else _ATTACHMENTS
            attachment = f"{mount['consumer']}  →  {mount['ref']}"
            self.line(f"{attachment}  ·  {key}" if show_ids else attachment, label)
        if hidden := choices.get("hidden"):
            self.line(hidden if show_ids else len(hidden), _HIDDEN)

    def bindings(self, op: dict[str, Any], plugin: str) -> Text:
        graph = op.get("config_snapshot", {}).get("bindings", {})
        self._choices(op.get("choices", {}), graph)
        if graph.get("public"):
            self.line(graph["public"], _PUBLIC)
        for pid, provider in graph.get("providers", {}).items():
            auth = provider["authorization"]
            self.line(f"{pid}  ·  {auth['origin']}  ·  {auth['revision']}", _DEPENDS)
        groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
        for node in graph.get("nodes", []):
            cid = _binding_label(plugin, node["component"], node.get("path", {}))
            key = session_group(node)
            if not key and ("settings" in node or "inputs" in node or node.get("server")):
                key = node["consumer"]
            groups.setdefault((cid, key), []).append(node)
        for (cid, _), uses in groups.items():
            node = uses[0]
            consumers = [_consumer(n["consumer"], plugin) for n in uses]
            if server := node.get("server"):
                self.line(cid, heading=True)
                self.line(consumers, _CONSUMER)
                self._execution(server)
            elif hook := node.get("hook"):
                self.line(cid, heading=True)
                self.line(hook["entry"].get("event", ""), _HOOKS)
                self._execution(hook)
                if names := [name for name, ref in hook["env"].items() if "value" in ref]:
                    self.line({"run.env": names})
                if hook["interpreter"]:
                    self.line(hook["interpreter"]["path"], _INTERPRETER)
            elif node["component"].startswith("extension/"):
                self.line(cid, heading=True)
                shared = len(uses) > 1 and session_group(node)
                self.line(consumers, _SESSION_SHARED if shared else _CONSUMER)
                self.line(node.get("exports") or "✓", _EXTENSION)
                if node.get("settings"):
                    self.line(node["settings"], _SETTINGS)
                if node.get("inputs"):
                    self.line(node["inputs"], _INPUTS)
                for name, res in node.get("resources", {}).items():
                    self.line(f"{name}  →  {res['plugin_id']}:{res['ref']}", _DEPENDS)
                if node.get("uses_model"):
                    self.line(self.label(_USES_MODEL))
            elif endpoint := node.get("endpoint") or node.get("model"):
                self.line(cid, heading=True)
                model = endpoint.get("request_model") or endpoint.get("model_id") or endpoint.get("native_id")
                self.line("  ·  ".join(filter(None, (endpoint.get("provider"), model))), _MODEL)
                if endpoint.get("base_url"):
                    self.line(endpoint["base_url"], _ENDPOINT)
                if key := node.get("api_key"):
                    self.line(key["env"], _CREDENTIALS)
            elif node.get("interpreter"):
                self.line(cid, heading=True)
                self.line(node["interpreter"], _INTERPRETER)
        for warning in graph.get("skipped", []):
            self.line(f"⚠  {warning}")
        return self.body

    def _plan(self, plan: PlanDocument) -> None:
        self.line(f"{self.label(_ACTIONS[plan.action])}  {plan.plugin_id}", heading=True)
        self.line(plan.scope_entity.primary_cwd or self.label(_GLOBAL_SCOPE), _SCOPE)
        op = plan.operation
        if op is None:
            self.line(self.label(_NO_CHANGES))
            return
        sources = [
            (op[key], label)
            for key, label in (("current_source", _FROM), ("local_source", _INSTALLED), ("target_revision", _SOURCE))
            if key in op
        ]
        if "origin" in op:
            sources.append((op, _SOURCE))
        compare = len({source["revision"] for source, _ in sources}) > 1
        for source, label in sources:
            value = _source(source)
            if compare:
                kind, _, digest = source["revision"].partition(":")
                value += f"  ·  {kind}:{digest[:10]}"
            self.line(value, label)
        if op["op"] == "update_ref":
            self.line(op.get("git_ref") or "HEAD", _TRACKING)
        if op.get("replaces_override"):
            self.line(self.label(_REPLACE))
        if op.get("masked") or op.get("mask_inherited"):
            self.line(self.label(_MASK))
        elif op["op"] == "clear_override" and "choices" not in op:
            self.line(self.label(_INHERIT))
        elif op.get("enabled") is False:
            self.line(self.label(_PENDING if op["op"] == "configure" else _INACTIVE))
        overrides = op.get("settings_overrides", {})
        keys = op.get("changed_settings", overrides)
        if keys:
            self.line({k: overrides[k] for k in keys}, _SETTINGS)
        if op.get("selected_roots"):
            self.line(op["selected_roots"], _ENABLED if op["enabled"] else _COMPONENTS)
        if plan.grants_to_issue:
            components = dict.fromkeys(
                _binding_label(plan.plugin_id, g["component_ref"]["component_id"], g["consumer_path"])
                for g in plan.grants_to_issue
            )
            deps = [c for c in components if c not in op.get("selected_roots", ())]
            if deps:
                self.line(deps, _DEPENDS)
            self.line(len(plan.grants_to_issue), _GRANT)
        if plan.grants_to_revoke:
            self.line(len(plan.grants_to_revoke), _REVOKE)
        for key, label in (("settings", _SETTINGS), ("inputs", _INPUTS), ("mounts", _ATTACHMENTS), ("hidden", _HIDDEN)):
            if removed := op.get("removed_" + key):
                self.line(
                    f"{self.label(label)}  ·  {_value(removed) if key in ('inputs', 'settings') else len(removed)}",
                    _REMOVE,
                )
        for diagnostic in plan.diagnostics:
            self.line(f"⚠  {diagnostic.message}")
        self.bindings(op, plan.plugin_id)

    def preview(self, preview: Preview) -> Text:

        if not isinstance(preview.operation, PlanDocument):
            return self.probe(preview.payload, preview.operation[0])
        self._plan(preview.operation)
        return self.body

    def probe(self, data: dict[str, Any], plugin: str) -> Text:
        component = data["component"]
        if instance := data.get("instance_id"):
            component += f"  ·  {instance}"
        self.line(component, heading=True)
        self.line(data["workdir"], _WORKDIR)
        if data["action"] == "load_workflow":
            self.line(data["plugin"]["origin"].removeprefix("dir:"), _SOURCE)
            if data["plugin"]["interpreter"]:
                self.line(data["plugin"]["interpreter"], _INTERPRETER)
            self.line(self.label(_TEST_LOAD))
        else:
            self.line(_consumer(data["consumer"], plugin), _CONSUMER)
            self._execution(data["server"])
            self.line(self.label(_TEST_TOOLS))
        return self.body

    def result(self, data: dict[str, Any], cwd: Path, plan: PlanDocument | None = None) -> Text:
        if "operations" in data:
            self._plan(PlanDocument.from_dict(data))
            self.line(self.label(_PREVIEW_ONLY))
            return self.body
        if "plugins" in data:
            self.line(self.label(_GLOBAL_SCOPE) if data["target_scope"] == USER_SCOPE_KEY else cwd, _SCOPE)
            for item in data["plugins"]:
                self.line(f"{item['plugin_id']}  ·  {item['version'] or '—'}  ·  {self.label(_STATES[item['status']])}")
                if item["installed_version"] and item["auth_scope"] != data["target_scope"]:
                    self.line(item["installed_version"], _INSTALLED)
                if item["settings_pending_enable"]:
                    self.line(self.label(_PENDING))
            if not data["plugins"]:
                self.line(self.label(_EMPTY))
            self.line("")
            self.line("/plugins show <id>    /man plugins")
            if suggestion := data.get("project_suggestions"):
                self.line(f"{suggestion}  →  /plugins import <id> --scope workdir", _SOURCE)
            self.line("/plugins install <source> --scope workdir")
        elif "receipt" in data or "committed_revision" in data:
            receipt = data.get("receipt", data)
            if plan:
                self.line(plan.plugin_id, _DONE if plan.operation else _NO_CHANGES)
                self.line(plan.scope_entity.primary_cwd or self.label(_GLOBAL_SCOPE), _SCOPE)
            else:
                self.line(receipt["summary"], heading=True)
                self.line(receipt["applied_at"], _TIME)
            if receipt["runtime_effect"] != "none":
                self.line(self.label(_LATER))
        elif "component" in data:
            self.line(data["component"], heading=True)
            if "nodes" in data:
                self.line(self.label(_LOADED))
                self.line(data["nodes"], _NODES)
            else:
                self.line(data["tools"] or "—", _TOOLS)
        else:
            # The manifest describes the write target, which may be a dormant local install.
            local = data.get("target_installation")
            separate = local is not None and local != data.get("installation")
            manifest = {} if separate else data.get("manifest", {})
            name = data.get("plugin_id") or manifest.get("id")
            version = data.get("version") or manifest.get("version")
            self.line(f"{name}  ·  {version}" if version else name, heading=True)
            if manifest.get("description"):
                self.line(manifest["description"])
            if "status" in data:
                self.line(self.label(_STATES[data["status"]]))
                self.line(self.label(_GLOBAL_SCOPE) if data["auth_scope"] == USER_SCOPE_KEY else cwd, _SCOPE)
                if inst := data.get("installation"):
                    self.line(_source(inst), _SOURCE)
                if data["active_roots"]:
                    self.line(data["active_roots"], _ENABLED)
                bound = dict.fromkeys(
                    _binding_label(data["plugin_id"], g["component_ref"]["component_id"], g["consumer_path"])
                    for g in data["binding_grants"]
                )
                if deps := [cid for cid in bound if cid not in data["active_roots"]]:
                    self.line(deps, _BOUND)
                choices = (data.get("activation") or {}).get("choices", {})
                self._choices(choices, data["bindings"], show_ids=True)
            else:
                self.line(_source(data), _SOURCE)
            for supported, label in ((True, _COMPONENTS), (False, _UNAVAILABLE)):
                components = [c["id"] for c in manifest.get("components", []) if c["supported"] == supported]
                if components and (not supported or not data.get("active_roots")):
                    self.line(components, label)
            if settings := data.get("effective_settings") or list(manifest.get("settings", {})):
                self.line(settings, _SETTINGS)
            if manifest.get("inputs"):
                self.line(list(manifest["inputs"]), _INPUTS)
            if separate:
                self.line(_source(local), _INSTALLED)
            if data.get("settings_pending_enable"):
                self.line(self.label(_PENDING))
        for diagnostic in data.get("diagnostics", []):
            self.line(f"⚠  {diagnostic['message']}")
        return self.body

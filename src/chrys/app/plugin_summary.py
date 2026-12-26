# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Human-readable summaries of the exact operations held by the plugin manager."""

from __future__ import annotations

import shlex
from typing import TYPE_CHECKING, Any

from rich.cells import cell_len
from rich.text import Text

from chrys.foundation.branding import APP_COMMAND, APP_DISPLAY_NAME
from chrys.foundation.i18n import MessageDef, msg
from chrys.foundation.i18n.formatting import format_message, sanitize_legacy_scalar
from chrys.foundation.models.plugins import USER_SCOPE_KEY, CanonicalOrigin
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.command_line import join_windows_command_line
from chrys.service.plugins.managed_extensions import extension_load_issue, extension_requires_restart
from chrys.service.plugins.plan import PlanDocument
from chrys.service.plugins.runtime import session_group

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

    from chrys.app.plugin_extensions import ExtensionMount
    from chrys.app.plugin_management import Preview
    from chrys.foundation.i18n import MessageRef
    from chrys.service.plugins.resolver import EffectivePluginStatus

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
RECONFIRM_NEEDED = msg("tui.plugins.reconfirm_needed", fallback="Review required")
RECONFIRM_HINT = msg(
    "tui.plugins.reconfirm_hint",
    fallback="Global settings changed. Review plugin permissions for this directory.",
)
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
_EMPTY = msg("tui.plugins.empty", fallback="No plugins installed.")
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

_CURRENT_DIRECTORY = msg("tui.plugins.current_directory", fallback="Current directory")
_FOLLOWS = msg("tui.plugins.follows", fallback="{state} (global default)")
_DEFAULTS = msg("tui.plugins.defaults", fallback="Global defaults")
_PACKAGE = msg("tui.plugins.package", fallback="Plugin")
_SHORTCUT = msg("tui.plugins.shortcut", fallback="Shortcut")
_AGENT_EXTENSION = msg("tui.plugins.agent_extension", fallback="Extensions for {agent}")
_ON = msg("tui.plugins.on", fallback="Enabled")
_OFF = msg("tui.plugins.off", fallback="Not enabled")
_RESTART = msg("tui.plugins.restart", fallback="Restart {app} to use this version.")
_LOAD_FAILED = msg("tui.plugins.load_failed", fallback="Failed to load. Fix the extension and restart {app}.")
LOAD_ISSUES = {"restart": _RESTART.bind(app=APP_DISPLAY_NAME), "failed": _LOAD_FAILED.bind(app=APP_DISPLAY_NAME)}
DETAILS_COMMAND = msg("tui.plugins.details_command", fallback="View details")
_HELP = msg("tui.plugins.help", fallback="Plugin help")
_ADD_EXTENSION = msg("tui.plugins.add_extension", fallback="{agent} will start using {name}.")
_STOP_EXTENSION = msg(
    "tui.plugins.stop_extension", fallback="{agent} will stop using {name}. The plugin stays installed."
)
_HIDE_EXTENSION = msg(
    "tui.plugins.hide_extension", fallback="{agent} will stop using {name} here. Global defaults stay unchanged."
)
_CLEAR_OPT_OUT = msg(
    "tui.plugins.clear_opt_out",
    fallback="Clear the exception for {name} on {agent}. The plugin stays disabled in this directory.",
)
_RESUME_EXTENSION = msg(
    "tui.plugins.resume_extension", fallback="{agent} will use the global setting for {name} again."
)
_KEEP_OFF = msg(
    "tui.plugins.keep_off",
    fallback="This extension will stay off here even if enabled globally.",
)
_WORKFLOW_MODEL_CONFLICT = msg(
    "tui.plugins.workflow_model_conflict",
    fallback="A workflow node using its default model may have duplicate tools ({tools}). Choose another model for that node or rename the tool.",
)
_REMOVE_EXTENSION = msg("tui.plugins.remove_extension", fallback="Remove the inactive entry for {name} from {agent}.")
_SWITCH_VERSION = msg(
    "tui.plugins.switch_version", fallback="This directory will use {local} instead of global version {previous}."
)
_REPLACED = msg("tui.plugins.replaced", fallback="Global features that will stop here")
_FALLBACK = msg("tui.plugins.fallback", fallback="{agent} will use {name} from global version {version}.")
_LOCAL_EFFECT = msg("tui.plugins.local_effect", fallback="Only in this directory")
_GLOBAL_EFFECT = msg(
    "tui.plugins.global_effect", fallback="Applies to directories that use this agent's global defaults."
)
_ALL_AGENTS = msg("tui.plugins.all_agents", fallback="All agents")
_PROVIDER_OVERRIDE = msg(
    "tui.plugins.provider_override",
    fallback="{agents} will be blocked in {directory}. Check that the local dependencies ({providers}) are enabled and compatible, then run {command} there if still blocked.",
)
_REAUTHORIZE = msg(
    "tui.plugins.reauthorize_agents",
    fallback="{agents} will be blocked in {directory}. Choose Reauthorize there to restore access.",
)
_REMOVED_BINDINGS = msg(
    "tui.plugins.removed_bindings",
    fallback="Remove invalid bindings for {agents} in {directory} ({bindings}). If Remove is unavailable, reauthorize the plugin in that directory first.",
)
_REENABLE = msg(
    "tui.plugins.reenable_agents",
    fallback="{agents} will be blocked in {directory}. To restore access, enable the plugin globally, then choose Reauthorize in that directory.",
)
_NEEDS_TOOLS = msg("tui.plugins.needs_tools", fallback="These shortcuts need the extension to run — {commands}")
_PURPOSE = msg("tui.plugins.purpose", fallback="Description")
_CAPABILITIES = msg("tui.plugins.capabilities", fallback="What the extension can do")
_REMOVED_CAPABILITIES = msg(
    "tui.plugins.removed_capabilities", fallback="Capabilities this extension will stop providing"
)
_READ_EVENTS = msg("tui.plugins.read_events", fallback="Can read")
_USER_INPUT = msg("tui.plugins.user_input", fallback="your messages")
_TOOL_RESULT = msg("tui.plugins.tool_result", fallback="tool calls and results")
_MODEL_REQUEST = msg("tui.plugins.model_request", fallback="messages sent to the model")
_MODEL_REPLY = msg("tui.plugins.model_reply", fallback="model replies")
_HISTORY_CHANGE = msg("tui.plugins.history_change", fallback="changes to chat history")
_CONTEXT = msg("tui.plugins.context", fallback="Can add context to model requests.")
_BEFORE_TOOL = msg("tui.plugins.before_tool", fallback="Can block tool calls or change their arguments.")
_AFTER_TOOL = msg("tui.plugins.after_tool", fallback="Can change the tool results the model receives.")
_RUN_AS_YOU = msg(
    "tui.plugins.run_as_you",
    fallback="Runs Python code inside {app} with your permissions. Only enable code you trust.",
)
_TRUST = msg("tui.plugins.trust", fallback="Code and permissions")
_ISSUES = msg("tui.plugins.issues", fallback="Other changes to review")
_RESTORING = msg(
    "tui.plugins.restoring", fallback="Global settings will take effect again. Review the restored permissions below."
)
_RECHECK = msg(
    "tui.plugins.recheck",
    fallback="Review the related components and configuration in Technical details before confirming.",
)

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
TOOL_CONFLICT = msg(
    "tui.plugins.tool_conflict",
    fallback="Name already in use — {tools}. Rename or disable the conflicting tool or MCP server.",
)
_DEPENDENT_PIN = msg(
    "tui.plugins.dependent_pin",
    fallback="If the source or version changes, restore the pinned version from its original source or update the dependent plugins before running these commands.",
)
_DEPENDENTS = msg(
    "tui.plugins.dependents",
    fallback="Dependent plugins cannot run until you confirm their access again. Review these commands",
)
_RESTORED_BLOCKED = msg(
    "tui.plugins.restored_blocked",
    fallback="After restoring global defaults, these agents cannot run until you repair their plugin bindings",
)
_RESTORED_USERS = msg("tui.plugins.restored_users", fallback="Other agents using this plugin here after confirmation")
STALE_BINDINGS = msg(
    "tui.plugins.stale_bindings",
    fallback="This agent is blocked. Remove invalid bindings first (check global defaults too) — {bindings}",
)
_LOCAL_EXTENSIONS = msg("tui.plugins.local_extensions", fallback="Extensions in the installed directory version")
_STATES = {"active": _ACTIVE, "inactive": _INACTIVE, "masked": _MASKED, "blocked": _BLOCKED, "corrupted": _CORRUPTED}


def _value(value: Any) -> str:
    if isinstance(value, dict):
        return ", ".join(f"{key}={_value(item)}" for key, item in value.items())
    if isinstance(value, (tuple, list)):
        return ", ".join(map(_value, value))
    return str(value) if value is not None else "—"


def _requires_restart(plan: PlanDocument) -> bool:
    # A global update or rollback can replace code loaded only in a directory.
    # Its extension grants are issued later, when that directory reauthorizes.
    target = (plan.operation or {}).get("target_revision")
    if target:
        origin = CanonicalOrigin.from_dict(target["origin"])
        return extension_requires_restart(plan.plugin_id, origin.canonical, target["revision"], target["tree_sha256"])
    return any(
        extension_requires_restart(g["plugin_id"], g["origin"], g["revision"], g["tree_sha256"])
        for g in plan.grants_to_issue
        if g["component_ref"]["plugin_id"] == plan.plugin_id
        and g["component_ref"]["component_id"].startswith("extension/")
    )


def _restored_requires_restart(restored: EffectivePluginStatus | None) -> bool:
    # Dropping the last local binding can restore a different version for another agent.
    return bool(
        restored
        and restored.status == "active"
        and any(node["component"].startswith("extension/") for node in restored.bindings.get("nodes", ()))
        and extension_load_issue(restored.installation) == "restart"
    )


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


def plugin_badge(name: str) -> Text:
    return Text(f" {sanitize_legacy_scalar(name)} ", style="reverse dim")


class PluginSummary:
    def __init__(self, render: Callable[[MessageRef], str] = format_message) -> None:
        self.render = render
        self.body = Text()

    def label(self, message: MessageDef) -> str:
        return self.render(message.bind())

    def line(self, value: Any, label: MessageDef | MessageRef | None = None, *, heading: bool = False) -> None:
        if self.body:
            self.body.append("\n\n" if heading else "\n")
        self._field(value, label, heading=heading)

    def _field_label(self, label: MessageDef | MessageRef) -> str:
        return self.label(label) if isinstance(label, MessageDef) else sanitize_legacy_scalar(self.render(label))

    def _field(self, value: Any, label: MessageDef | MessageRef | str | None, *, heading: bool = False) -> None:
        if label:
            key = label if isinstance(label, str) else self._field_label(label)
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

    def _plan(self, plan: PlanDocument, *, restored: EffectivePluginStatus | None = None) -> None:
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
        if _requires_restart(plan) or _restored_requires_restart(restored):
            self.line("⚠  " + self.render(LOAD_ISSUES["restart"]))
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

    def extension_change(
        self, preview: Preview, row: ExtensionMount, agent: str, restored: EffectivePluginStatus | None
    ) -> Text:
        """Explain the requested change separately from the full grant replacement plan."""
        plan = preview.operation
        if not isinstance(plan, PlanDocument) or not plan.operation or not row.edit:
            return self.preview(preview, restored=restored)
        op = plan.operation
        action = row.action(agent, restored)
        snapshot = op.get("config_snapshot", {})
        graph = restored.bindings if restored else snapshot.get("bindings", {})
        # Following an off default clears an exception without enabling any tools.
        stays_off = action == "restore" and row.edit.unhide[0] not in graph.get("mounts", {})
        enabling = action in ("attach", "restore", "fallback") and not stays_off
        if action == "restore" and op["masked"]:
            self.line(self.render(_CLEAR_OPT_OUT.bind(agent=agent, name=row.title)), heading=True)
        else:
            self._extension_heading(row, agent, action, restored, enabling=enabling)
        if action == "remove" and row.edit.hide:
            self.line(self.label(_KEEP_OFF))
        if plan.scope_entity.primary_cwd:
            self.line(plan.scope_entity.primary_cwd, _LOCAL_EFFECT)
        else:
            self.line(self.label(_GLOBAL_EFFECT))
        if row.previous_version:
            self.line("⚠  " + self.render(_SWITCH_VERSION.bind(local=row.version, previous=row.previous_version)))
            if row.replaces:
                self.line(row.replaces, _REPLACED)
        if row.description and action not in ("remove", "fallback"):
            self.line(row.description, _PURPOSE)
        if row.shortcuts and action != "fallback":
            self.line(self.render(_NEEDS_TOOLS.bind(commands=", ".join(row.shortcuts))))

        if not stays_off and action not in ("remove", "fallback"):
            self._extension_capabilities(row, enabling=enabling)

        if action == "fallback" and restored:
            version = restored.installation.display_version
            source = restored.installation.to_dict()
        else:
            version = row.version
            source = op.get("local_source") or op.get("current_source")
        self.line(self.label(_TRUST), heading=True)
        if enabling:
            self.line(self.render(_RUN_AS_YOU.bind(app=APP_DISPLAY_NAME)))
        self.line(f"{row.plugin}  ·  {version}", _PACKAGE)
        if source:
            self.line(_source(source | {"display_version": ""}), _SOURCE)
        if inputs := graph.get("inputs"):
            self.line(list(inputs), _INPUTS)
        if settings := (restored.effective_settings if restored else snapshot.get("settings")):
            self.line(list(settings), _SETTINGS)
        if (
            any(
                n["component"] != row.component
                or n["consumer"] != f"chat:{agent}"
                or n.get("inputs")
                or n.get("settings")
                or n.get("resources")
                for n in graph.get("nodes", [])
            )
            or graph.get("inputs")
            or settings
            or graph.get("providers")
            or graph.get("skipped")
            or op.get("invalidated_workdirs")
        ):
            self.line("⚠  " + self.label(_RECHECK))
        preserved = set(op.get("preserved_workdirs", ()))
        if dependents := [command for key, command in row.dependents if key not in preserved]:
            self.line("⚠  " + self.label(_DEPENDENTS), heading=True)
            if row.previous_version or (restored and not row.installed_globally):
                self.line(self.label(_DEPENDENT_PIN))
            for dependent in dependents:
                self.line(dependent)
        if restored:
            from chrys.service.plugins.runtime import blocked_consumers

            blocked = sorted(name.removeprefix("chat:") for name in blocked_consumers(restored))
            if blocked:
                self.line(blocked, _RESTORED_BLOCKED, heading=True)
        if restored and row.edit.unhide:
            others = sorted(
                {
                    _consumer(m["consumer"], row.plugin).removeprefix("chat:")
                    for m in restored.bindings.get("mounts", {}).values()
                    if m["consumer"] != f"chat:{agent}" and m.get("status") != "stale"
                }
            )
            if others:
                self.line(others, _RESTORED_USERS, heading=True)
        self._extension_warnings(preview, plan, restored, unhide=bool(row.edit.unhide))
        self._binding_warnings(preview, plan)
        if restored and (
            not row.edit.unhide
            or any(ref != row.component for ref in row.restored_extensions(agent, restored))
            or any(node.get("hook") or node.get("server") for node in restored.bindings.get("nodes", ()))
        ):
            self.line(self.label(_RESTORING), heading=True)
            self.bindings({"config_snapshot": {"bindings": restored.bindings}}, row.plugin)
        return self.body

    def _extension_heading(
        self, row: ExtensionMount, agent: str, action: str, restored: EffectivePluginStatus | None, *, enabling: bool
    ) -> None:
        load_issue = row.load_issue if enabling else None
        if action == "fallback" and restored:
            name = (restored.manifest.name if restored.manifest else "") or row.plugin
            extensions = row.restored_extensions(agent, restored)
            name += " / " + ", ".join(ref.removeprefix("extension/") for ref in extensions)
            load_issue = extension_load_issue(restored.installation, *extensions)
            headline = _FALLBACK.bind(agent=agent, name=name, version=restored.installation.display_version)
        else:
            message = {
                "attach": _ADD_EXTENSION,
                "restore": _RESUME_EXTENSION,
                "remove": _REMOVE_EXTENSION,
                "hide": _HIDE_EXTENSION,
                "detach": _STOP_EXTENSION,
            }[action]
            headline = message.bind(agent=agent, name=row.title)
        self.line(self.render(headline), heading=True)
        if action != "fallback" and _restored_requires_restart(restored):
            load_issue = "restart"
        if load_issue:
            self.line("⚠  " + self.render(LOAD_ISSUES[load_issue]))

    def _extension_capabilities(self, row: ExtensionMount, *, enabling: bool) -> None:
        exports = row.exports
        if not row.uses_model and not any(
            exports.get(key) for key in ("tools", "contexts", "before_tool_hooks", "after_tool_hooks", "observers")
        ):
            return
        self.line(self.label(_CAPABILITIES if enabling else _REMOVED_CAPABILITIES), heading=True)
        if tools := exports.get("tools"):
            self.line(tools, _TOOLS)
        events = {
            "on_user_input": _USER_INPUT,
            "on_tool_result": _TOOL_RESULT,
            "before_model": _MODEL_REQUEST,
            "after_model": _MODEL_REPLY,
            "on_history_change": _HISTORY_CHANGE,
        }
        observers = exports.get("observers", [])
        if observers:
            self.line(" · ".join(self.label(events[key]) for key in observers if key in events), _READ_EVENTS)
        if exports.get("contexts") or "before_model" in observers:
            self.line("• " + self.label(_CONTEXT))
        if exports.get("before_tool_hooks"):
            self.line("• " + self.label(_BEFORE_TOOL))
        if exports.get("after_tool_hooks"):
            self.line("• " + self.label(_AFTER_TOOL))
        if row.uses_model:
            self.line("• " + self.label(_USES_MODEL))

    def _agent_names(self, consumers: list[str], plugin: str) -> str:
        if "*" in consumers:
            return self.label(_ALL_AGENTS)
        return ", ".join(_consumer(name, plugin).removeprefix("chat:") for name in consumers)

    def _binding_warnings(self, preview: Preview, plan: PlanDocument) -> None:
        if preview.workflow_warnings:
            self.line("⚠  " + self.render(_WORKFLOW_MODEL_CONFLICT.bind(tools=preview.workflow_warnings)))
        for directory, (consumers, providers) in preview.provider_overrides.items():
            warning = _PROVIDER_OVERRIDE.bind(
                agents=self._agent_names(consumers, plan.plugin_id),
                directory=directory,
                providers=", ".join(providers),
                command=f"{APP_COMMAND} plugin enable {plan.plugin_id} --scope workdir",
            )
            self.line("⚠  " + self.render(warning))

    def _extension_warnings(
        self, preview: Preview, plan: PlanDocument, restored: EffectivePluginStatus | None, *, unhide: bool
    ) -> None:
        # Keep the full grant and binding records in the technical view.
        warnings = [d for d in plan.diagnostics if not (unhide and d.code == "restore_user_inheritance")]
        if restored and restored.status != "active":
            warnings.extend(restored.diagnostics)
        if warnings:
            self.line(self.label(_ISSUES), heading=True)
            for diagnostic in warnings:
                if diagnostic.code == "workdir_reconfirmation_required" and diagnostic.scope in preview.reauthorization:
                    directory, consumers, missing = preview.reauthorization[diagnostic.scope]
                    agents = self._agent_names(consumers, plan.plugin_id)
                    if missing:
                        warning = _REMOVED_BINDINGS.bind(
                            agents=agents, directory=directory, bindings=", ".join(missing)
                        )
                        self.line("⚠  " + self.render(warning))
                        continue
                    message = _REAUTHORIZE if plan.operation and plan.operation["enabled"] else _REENABLE
                    self.line("⚠  " + self.render(message.bind(agents=agents, directory=directory)))
                else:
                    self.line("⚠  " + diagnostic.message)

    def preview(self, preview: Preview, *, restored: EffectivePluginStatus | None = None) -> Text:

        if not isinstance(preview.operation, PlanDocument):
            return self.probe(preview.payload, preview.operation[0])
        plan = preview.operation
        self._plan(plan, restored=restored)
        self._binding_warnings(preview, plan)
        snapshot = (plan.operation or {}).get("config_snapshot", {})
        if settings := (restored.effective_settings if restored else snapshot.get("settings")):
            self.line(settings, _SETTINGS)
        if restored:
            self.bindings({"config_snapshot": {"bindings": restored.bindings}}, plan.plugin_id)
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

    def blocked_agent(
        self, blockers: dict[str, list[str]], conflicts: list[str] | None = None, *, explained: set[str] | None = None
    ) -> Text:
        if conflicts:
            self.line(self.render(TOOL_CONFLICT.bind(tools=", ".join(conflicts))))
        stale = [f"{pid} · {ref}" for pid, refs in blockers.items() for ref in refs]
        if stale:
            self.line(self.render(STALE_BINDINGS.bind(bindings=", ".join(stale))))
        if unavailable := [pid for pid, refs in blockers.items() if not refs and not (explained and pid in explained)]:
            self.line(unavailable, _BLOCKED)
        return self.body

    def list_header(self, data: dict[str, Any], cwd: Path) -> Text:
        if data["target_scope"] == USER_SCOPE_KEY:
            self.line(self.label(_DEFAULTS), heading=True)
        else:
            self.line(cwd, _CURRENT_DIRECTORY)
        explained = {item["plugin_id"] for item in data["plugins"] if item.get("reconfirm")}
        return self.blocked_agent(data.get("agent_blockers", {}), data.get("tool_conflicts"), explained=explained)

    def scope_heading(self, scope: str) -> None:
        self.line(self.label(_DEFAULTS if scope == "user" else _CURRENT_DIRECTORY), heading=True)

    def _extension_state(self, item: dict[str, Any], *, show_names: bool) -> str:
        if item.get("reconfirm"):
            return self.label(RECONFIRM_NEEDED)
        if not item.get("extensions"):
            return ""
        if item.get("agent_blocked"):
            return self.label(_BLOCKED)
        states = []
        extensions = item["extensions"]
        for ref, enabled in extensions.items():
            issue = item.get("extension_issues", {}).get(ref)
            status = self.render(LOAD_ISSUES[issue]) if issue else self.label(_ON if enabled else _OFF)
            states.append(f"{ref}  {status}" if show_names else status)
        return " · ".join(states)

    def plugin_item(
        self,
        item: dict[str, Any],
        target_scope: str,
        shortcut_route: Callable[[str], str] | None,
        *,
        default: dict[str, Any] | None = None,
        can_manage: bool = False,
    ) -> tuple[Text, str, list[tuple[str, str]]]:
        """Return the badge, metadata, and labeled values for one plugin."""
        global_defaults = target_scope == USER_SCOPE_KEY
        pid = item["plugin_id"]
        name = item.get("name") or pid
        badge = plugin_badge(name)
        metadata = [pid if name != pid else "", item["version"]]
        if default and default["version"] != item["version"]:
            metadata.append(f"{self.label(_DEFAULTS)} {default['version']}")
        if item.get("reconfirm"):
            metadata.append(self.label(RECONFIRM_NEEDED))
        elif not item.get("extensions") and not item.get("shortcuts"):
            metadata.append(self.label(_STATES[item["status"]]))
        fields: list[tuple[str, str]] = []

        def detail(value: Any, label: MessageDef | MessageRef | None = None) -> None:
            fields.append((self._field_label(label) if label else "", sanitize_legacy_scalar(_value(value))))

        shortcuts = item.get("shortcuts", {})
        if item.get("reconfirm"):
            detail(self.label(RECONFIRM_HINT))
            if item.get("restart_required"):
                detail(self.render(LOAD_ISSUES["restart"]))
            # F2 may only offer to unhide the agent's mount. Keep the command to preserve that opt-out.
            if not can_manage or item.get("has_hidden_mounts"):
                detail(f"/plugins enable {pid} --scope workdir")
        elif not shortcuts and item.get("description"):
            detail(item["description"], _PURPOSE)
        for cid, (alias, description) in shortcuts.items():
            route = f"{pid}:{cid}"
            # A short name may be owned by a command, a skill or another shortcut.
            name = alias if not global_defaults and shortcut_route and shortcut_route(alias) == route else route
            detail("  ·  ".join(filter(None, ("/" + name, description))), _SHORTCUT)
        if roots := [root for root in item["active_roots"] if root not in shortcuts]:
            detail(roots, _ENABLED)
        if default:
            extra = [root for root in default["active_roots"] if root not in item["active_roots"]]
            inherited = item["auth_scope"] == USER_SCOPE_KEY and item["status"] == default["status"]
            if not inherited and default["status"] != "active":
                extra.append(self.label(_STATES[default["status"]]))
            if default["settings_pending_enable"]:
                extra.append(self.label(_PENDING))
            if extra:
                detail(extra, _DEFAULTS)
        extensions = item.get("extensions")
        if extensions and item["status"] != "active" and not item.get("reconfirm"):
            detail(self.label(_STATES[item["status"]]), _PACKAGE)
        global_extensions = default.get("extensions") if default else None
        if extensions or global_extensions:
            agent = item.get("extension_agent") or (default or {}).get("extension_agent")
            if agent:
                show_names = len(set(extensions or {}) | set(global_extensions or {})) > 1
                current = self._extension_state(item, show_names=show_names)
                if default and global_extensions:
                    global_state = self._extension_state(default, show_names=show_names)
                    if item["auth_scope"] == USER_SCOPE_KEY and current == global_state:
                        current = self.render(_FOLLOWS.bind(state=current))
                    else:
                        here = f"{self.label(_CURRENT_DIRECTORY)} {current}  ·  " if current else ""
                        current = f"{here}{self.label(_DEFAULTS)} {global_state}"
                detail(current, _AGENT_EXTENSION.bind(agent=agent))
            else:
                detail(list(dict.fromkeys([*(extensions or {}), *(global_extensions or {})])), _COMPONENTS)
        for child, issue in item.get("child_extension_issues", {}).items():
            detail(self.render(LOAD_ISSUES[issue]), _AGENT_EXTENSION.bind(agent=child))
        if item["installed_version"] and item["auth_scope"] != target_scope:
            detail(item["installed_version"], _INSTALLED)
        if local := item.get("local_extensions"):
            detail(local, _LOCAL_EXTENSIONS)
        if item["settings_pending_enable"]:
            detail(self.label(_PENDING))
        return badge, sanitize_legacy_scalar("  ·  ".join(filter(None, metadata))), fields

    def plugin_help(self) -> Text:
        self.line("/man plugins", _HELP)
        return self.body

    def list_footer(
        self, data: dict[str, Any], defaults: dict[str, Any] | None = None, *, include_help: bool = True
    ) -> Text:
        scope_option = " --scope user" if data["target_scope"] == USER_SCOPE_KEY else ""
        if not data["plugins"] and not (defaults and defaults["plugins"]):
            self.line(self.label(_EMPTY), heading=True)
            self.line("/plugins install <source>" + (scope_option or " --scope workdir"), _INSTALL)
        if include_help:
            if self.body:
                self.line("")
            self.plugin_help()
        if suggestion := data.get("project_suggestions"):
            self.line(f"{suggestion}  →  /plugins import <id> --scope workdir", _SOURCE)
        return self._diagnostics(data, defaults)

    def result(
        self,
        data: dict[str, Any],
        cwd: Path,
        plan: PlanDocument | None = None,
        *,
        restored: EffectivePluginStatus | None = None,
        shortcut_route: Callable[[str], str] | None = None,
    ) -> Text:
        if "operations" in data:
            self._plan(PlanDocument.from_dict(data))
            self.line(self.label(_PREVIEW_ONLY))
            return self.body
        if "plugins" in data:
            self.list_header(data, cwd)
            scope_option = " --scope user" if data["target_scope"] == USER_SCOPE_KEY else ""
            for item in data["plugins"]:
                self.body.append("\n\n")
                badge, metadata, fields = self.plugin_item(item, data["target_scope"], shortcut_route)
                self.body.append(badge)
                if metadata:
                    self.body.append(" ·  " + metadata)
                for label, value in fields:
                    self.body.append("\n   ")
                    self._field(value, label)
                self.line(f"/plugins show {item['plugin_id']}{scope_option}", DETAILS_COMMAND)
            return self.list_footer(data)
        if "receipt" in data or "committed_revision" in data:
            receipt = data.get("receipt", data)
            if plan:
                self.line(plan.plugin_id, _DONE if plan.operation else _NO_CHANGES)
                self.line(plan.scope_entity.primary_cwd or self.label(_GLOBAL_SCOPE), _SCOPE)
            else:
                self.line(receipt["summary"], heading=True)
                self.line(receipt["applied_at"], _TIME)
            if plan and (_requires_restart(plan) or _restored_requires_restart(restored)):
                self.line(self.render(LOAD_ISSUES["restart"]))
            elif receipt["runtime_effect"] != "none":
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
        return self._diagnostics(data)

    def _diagnostics(self, data: dict[str, Any], defaults: dict[str, Any] | None = None) -> Text:
        seen: set[str] = set()
        for scope in (data, defaults):
            if not scope:
                continue
            explained = {item.get("reconfirm") for item in scope.get("plugins", [])}
            for diagnostic in scope.get("diagnostics", []):
                message = diagnostic["message"]
                if message not in explained and message not in seen:
                    self.line(f"⚠  {message}")
                    seen.add(message)
        return self.body

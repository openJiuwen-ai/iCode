# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Build-local profile overlays and admission of managed agent, model and server bindings."""

from __future__ import annotations

import os
from copy import copy
from dataclasses import dataclass, field, replace
from functools import lru_cache
from pathlib import Path
from typing import TYPE_CHECKING, Any

from chrys.foundation import guard
from chrys.foundation.models.plugins import BindingRef, ComponentRef, ConsumerPath, canonical_sha256, path_safe_key
from chrys.foundation.platform import get_platform
from chrys.foundation.trajectory.fingerprint import fingerprint_json
from chrys.foundation.trajectory.keys import load_or_create_fingerprint_key
from chrys.service.plugins.bindings import consumer_name, model_target
from chrys.service.plugins.errors import PluginError, StateError
from chrys.service.plugins.managed_extensions import ManagedExtension
from chrys.service.plugins.resolver import (
    EffectivePluginStatus,
    ManagedSkillEntry,
    ResolvedPluginView,
    admission_is_current,
    resolve_scope_view,
)
from chrys.service.plugins.state import load_state
from chrys.service.profiles.agents.loader import parse_agent_mapping, parse_mcp_server
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import (
    AgentProfile,
    BoundAgentProfile,
    BoundMCPServer,
    ModelConfig,
    SubAgentRef,
)
from chrys.service.profiles.models.loader import parse_model_mapping
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import BoundModelProfile, ModelProfile

if TYPE_CHECKING:
    from chrys.foundation.config.settings import Settings
    from chrys.service.mutations.restore_view import RollbackFiles
    from chrys.service.plugins.composition import Provider
    from chrys.service.plugins.manifest import ComponentSpec, PluginManifest


@lru_cache(maxsize=1)
def _credential_key(config_dir: Path) -> bytes:
    # Loaded during off-thread preparation. Session continuation survives a process restart.
    with guard.host_storage():
        return load_or_create_fingerprint_key(config_dir)


def credential_snapshot(names: tuple[str, ...]) -> tuple[dict[str, str | None], str]:
    """Fingerprint exactly the values supplied to the client, without persisting them."""
    values = {name: os.environ.get(name) for name in sorted(set(names)) if name}
    if not values:
        return {}, canonical_sha256({})
    return values, fingerprint_json(_credential_key(get_platform().config_dir), "chrys.plugins.credentials", values)


def credential_stamp(names: tuple[str, ...]) -> str:
    return credential_snapshot(names)[1]


def bound_model_key(profile: BoundModelProfile) -> str:
    env, stamp = credential_snapshot((profile.key_env,))
    api_key = env.get(profile.key_env)
    if not api_key or profile.authorization != stamp:
        raise ValueError("Managed model credential missing or changed. Reload the agent.")
    return api_key


@dataclass(frozen=True)
class Selection:
    agent: str
    children: tuple[str, ...]
    models: tuple[str, ...]
    role: str = "chat"

    @property
    def consumers(self) -> tuple[str, ...]:
        return tuple(consumer_name(self.agent, child, role=self.role) for child in ("", *self.children))


@dataclass(frozen=True)
class Admission:
    selection: Selection
    digest: str
    credentials: tuple[str, ...]
    stamp: str
    workflow: bool = False


@dataclass
class Catalog:
    agents: dict[str, AgentProfile] = field(default_factory=dict)
    models: dict[str, ModelProfile] = field(default_factory=dict)
    private_agents: dict[str, AgentProfile] = field(default_factory=dict)
    workflow_agents: dict[str, AgentProfile] = field(default_factory=dict)
    private_models: dict[str, ModelProfile] = field(default_factory=dict)
    extensions: dict[str, list[ManagedExtension]] = field(default_factory=dict)
    hooks: list[tuple[dict[str, Any], Path, str]] = field(default_factory=list)
    servers: dict[str, list[BoundMCPServer]] = field(default_factory=dict)
    identities: dict[str, list[tuple[str, str]]] = field(default_factory=dict)
    blocked: set[str] = field(default_factory=set)
    blocked_reasons: dict[str, str] = field(default_factory=dict, repr=False)
    targets: dict[str, dict[str, str]] = field(default_factory=dict)
    model_refs: dict[str, dict[str, object]] = field(default_factory=dict)
    skills: tuple[ManagedSkillEntry, ...] = ()
    workflow: bool = False

    def publish(self, agents: AgentProfileRegistry | None, models: ModelProfileRegistry | None) -> None:
        if agents is not None:
            agents.managed = self.agents.copy()
        if models is not None:
            models.managed = self.models.copy()

    def check_bound_model(self, agent: AgentProfile, consumer: str) -> None:
        mid = agent.model.profile_id
        if (
            ":model/" in mid.casefold()
            and mid not in self.models
            and not (mid.startswith(f"{consumer}:") and mid in self.private_models)
        ):
            raise ValueError("A bound model is unavailable.")

    def models_for_agent(
        self, settings: Settings, models: ModelProfileRegistry | None, profile: AgentProfile | None
    ) -> tuple[ModelProfileRegistry, ModelProfile]:
        """Validate the effective main model. Children inherit it unless they have their own binding."""
        from chrys.service.profiles.models.resolver import resolve_selection_for_agent

        models = copy(models) if models else ModelProfileRegistry()
        self.publish(None, models)
        models.managed.update(self.private_models)
        if profile is not None and not settings.model_profile_override:
            self.check_bound_model(profile, consumer_name(profile.name))
        selection = resolve_selection_for_agent(models, settings, profile or AgentProfile(name=""))
        selector = settings.model_profile_override or settings.model_profile
        if selection.source != "agent" and ":model/" in selector.casefold():
            # Settings may select only public roots. A saved ID must match its original source.
            selected = selection.profile
            if self.models.get(selected.id) is not selected or ("@" in selector and selected.id != selector):
                raise ValueError("Selected managed model is unavailable. Select an authorized model.")
        return models, selection.profile

    def selected_extensions(self, selection: Selection) -> list[ManagedExtension]:
        return [item for name in selection.consumers for item in self.extensions.get(name, ())]

    def admission(self, selection: Selection) -> Admission:
        names = (*selection.consumers, *selection.models, "*")
        for name in names:
            if name in self.blocked:
                raise ValueError(
                    self.blocked_reasons.get(
                        name, "Managed plugin authorization is no longer valid. Re-enable the plugin and reload."
                    )
                )
        pins = [pin for name in names for _, pin in self.identities.get(name, ())]
        env = {
            ref["env"] for name in names for server in self.servers.get(name, ()) for ref in server.credentials.values()
        }
        env.update(value["env"] for node, _, _ in self.hooks for value in node["env"].values() if "env" in value)
        for mid in selection.models:
            model = self.models.get(mid) or self.private_models.get(mid)
            if isinstance(model, BoundModelProfile) and model.key_env:
                env.add(model.key_env)
        keys = tuple(sorted(env))
        return Admission(
            selection, canonical_sha256(pins) if pins else "", keys, credential_stamp(keys), workflow=self.workflow
        )


def workflow_model_id(workflow: str, alias: str) -> str:
    """Keep workflow aliases in the same private namespace as agent models."""
    return f"{consumer_name(workflow)}:model/{alias}"


def session_group(node: dict[str, Any]) -> str:
    """Group main-chat bindings within one activation, for both preview and runtime."""
    if node.get("exports", {}).get("runtime") != "session":
        return ""
    consumer = node["consumer"]
    # Only a direct chat binding has one hop. Native sub-agent mounts name the child in the root.
    hops = node["path"]["hops"]
    if len(hops) != 1 or not consumer.startswith("chat:") or "/sub_agents:" in consumer:
        return ""
    return canonical_sha256([hops[0], node.get("settings"), node.get("inputs")])


def blocked_consumers(item: EffectivePluginStatus, *, workflow: bool = False) -> set[str]:
    """Consumers that cannot run until this plugin's activation or bindings are repaired."""
    act = item.activation
    if not act or item.status in ("inactive", "masked"):
        return set()
    if item.status == "active":
        return {
            mount["consumer"]
            for mount in item.bindings.get("mounts", {}).values()
            if mount.get("status") == "stale" and not (workflow and mount["consumer"].startswith("chat:"))
        }
    affected = set(item.inherited_consumers)
    affected.update(r["consumer"] for r in act.choices.mounts.values())
    affected.update(consumer_name(f"{item.plugin_id}:{root}") for root in act.selected_roots)
    if any(r.startswith("hook/") for r in act.selected_roots):
        affected.add("*")
    return affected


def _add_profile(
    catalog: Catalog,
    agents: dict[str, AgentProfile],
    node: dict[str, Any],
    comp: ComponentSpec,
    ref: ComponentRef,
    binding: BindingRef,
    *,
    identity: str = "",
    target: str = "",
) -> None:
    """Build the same profile for preview and runtime. Only a verified grant binds it."""
    consumer = node["consumer"]
    route = ref.qualified_route
    hops = binding.consumer_path.hops
    if comp.kind == "agent":
        agent = parse_agent_mapping(dict(comp.profile or {}), Path(comp.path))
        agent.id = path_safe_key(ref.to_dict(), prefix="agent_")
        agent.name = agent.display_name = route
        agent.sub_agent_only = agent.sub_agent_only or bool(hops)
        if identity:
            agent = BoundAgentProfile(**vars(agent), binding=binding.safe_key, grant=identity)
        if native := node.get("model"):
            agent.model = ModelConfig(native["native_id"])
            catalog.model_refs[consumer] = native
        agents[consumer] = agent
        if not hops:
            catalog.agents[route] = agent
        elif hops[-1].slot == "agents":
            catalog.workflow_agents[consumer] = agent
        else:
            catalog.private_agents[consumer] = agent
    else:
        mid = target if not hops or hops[-1].slot == "models" else f"{consumer}:{route}"
        raw = parse_model_mapping(dict(comp.profile or {}), Path(comp.path))
        model = replace(raw, id=mid, name=mid if hops else route)
        if identity:
            model = BoundModelProfile(**vars(model), binding=identity, key_env=node.get("api_key", {}).get("env", ""))
        (catalog.private_models if hops else catalog.models)[mid] = model


def _link_profiles(agents: dict[str, AgentProfile], nodes: list[dict[str, Any]]) -> None:
    # Dependencies can precede their parent in the graph.
    for node in nodes:
        hops = node["path"]["hops"]
        if not hops or hops[-1]["slot"] not in ("sub_agents", "model"):
            continue
        consumer = node["consumer"]
        ref = ComponentRef.from_dict(hops[-1]["provider_ref"])
        if hops[-1]["slot"] == "sub_agents":
            parent = agents[consumer.rsplit("/sub_agents:", 1)[0]]
            parent.sub_agents.agents.append(SubAgentRef(profile=ref.qualified_route, tool_name=ref.local_id))
        else:
            agents[consumer].model = ModelConfig(f"{consumer}:{ref.qualified_route}")


def preview_agent_profiles(
    graph: dict[str, Any], scope: str, manifest: PluginManifest, origin: str, providers: dict[str, Provider]
) -> Catalog:
    """Read agent declarations and their private dependencies without publishing grants."""
    catalog = Catalog()
    agents: dict[str, AgentProfile] = {}
    for node in graph["nodes"]:
        cid = node["component"]
        if not cid.startswith(("agent/", "model/")):
            continue
        path = ConsumerPath.from_dict(node["path"])
        if cid.startswith("model/") and (not path.hops or path.hops[-1].slot != "model"):
            continue
        ref = path.hops[-1].provider_ref if path.hops else ComponentRef(manifest.plugin_id, origin, cid)
        owner = manifest if ref.plugin_id == manifest.plugin_id else providers[ref.plugin_id].manifest
        _add_profile(catalog, agents, node, owner.components[cid], ref, BindingRef(scope, path))
    _link_profiles(agents, graph["nodes"])
    return catalog


def catalog_from_view(view: ResolvedPluginView, *, for_rollback: bool = False, workflow: bool = False) -> Catalog:
    catalog = Catalog(skills=view.skills, workflow=workflow)
    for item in view.plugins:
        act = item.activation
        if not act or item.status in ("inactive", "masked"):
            continue
        affected = blocked_consumers(item, workflow=workflow)
        catalog.blocked.update(affected)
        if item.status != "active":
            if for_rollback and item.diagnostics:
                catalog.blocked_reasons.update(dict.fromkeys(affected, item.diagnostics[0].message))
            continue
        chat_mounts = set()
        for mount in item.bindings.get("mounts", {}).values():
            if workflow and mount["consumer"].startswith("chat:"):
                chat_mounts.add((mount["consumer"], mount["ref"]))
                continue
            if mount.get("status") != "stale" and not mount["consumer"].startswith(f"chat:{item.plugin_id}:agent/"):
                catalog.targets[mount["consumer"]] = mount
        manifest = item.manifest
        if not manifest:
            continue
        agents = {}
        # Membership is confined to a single activation. Every member appeared in the
        # confirmed graph and must still have its own matching grant.
        sessions: dict[str, list[tuple[str, int, str]]] = {}
        for node, grant in zip(item.bindings["nodes"], item.binding_grants, strict=True):
            ref = grant.component_ref
            cid = ref.component_id
            route = ref.qualified_route
            provider = item.providers.get(ref.plugin_id)
            owner = provider.manifest if provider else manifest
            comp = owner.components[cid]
            path = grant.consumer_path
            consumer = node["consumer"]
            optional = node["optional"]
            if (consumer, cid) in chat_mounts and not provider and not path.hops[-1].instance_id:
                # Chat merges an explicit mount with the agent's own binding, making it required.
                # Workflows use only the manifest declaration, including its original optionality.
                parent_id = consumer.removeprefix(f"chat:{item.plugin_id}:")
                declared = [
                    entry
                    for entry in manifest.bindings.get(parent_id, {}).get(path.hops[-1].slot, ())
                    if entry.get("ref") == cid and not entry.get("as") and not entry.get("import")
                ]
                if not declared:
                    continue
                optional = (
                    all(entry.get("optional") for entry in declared)
                    and cid not in manifest.components[parent_id].requires
                )
            identity = canonical_sha256([view.execution_scope, grant.to_dict()])
            root = not path.hops
            # The route is a selectable name. Saved model IDs and admission also identify the origin.
            target = path_safe_key(ref.to_dict(), prefix=f"{route}@") if root and comp.kind == "model" else consumer
            if comp.kind == "model" and not root:
                hop = path.hops[-1]
                if hop.slot == "models":
                    if not workflow:
                        continue
                    target = workflow_model_id(path.root.removeprefix("discovery:"), hop.instance_id)
                elif workflow:
                    # A node can explicitly override its agent's private model.
                    target = f"{consumer}:{route}"
            instance = path.hops[-1].instance_id if comp.kind in ("extension", "mcp") else ""
            label = f"{route} as {instance}" if instance else route
            catalog.identities.setdefault(target, []).append((label, identity))
            if comp.kind in ("agent", "model"):
                _add_profile(
                    catalog,
                    agents,
                    node,
                    comp,
                    ref,
                    BindingRef(view.execution_scope, path),
                    identity=identity,
                    target=target,
                )
            elif comp.kind == "extension":
                installation = provider.installation if provider else item.installation
                settings = provider.settings if provider else item.effective_settings
                pins = (item.bindings["providers"][ref.plugin_id] if provider else item.bindings).get("pins", {})
                resources = {}
                for name, resource in node.get("resources", {}).items():
                    source = item.providers.get(resource["plugin_id"])
                    resources[name] = (source.root if source else item.payload_dir) / resource["path"]
                catalog.extensions.setdefault(consumer, []).append(
                    ManagedExtension(
                        plugin_id=ref.plugin_id,
                        origin=ref.origin,
                        revision=installation.revision,
                        tree=installation.tree_sha256,
                        resources=resources,
                        component=cid,
                        path=comp.path,
                        binding=BindingRef(view.execution_scope, path).safe_key,
                        authorization=identity,
                        instance_id=path.hops[-1].instance_id,
                        partition=path_safe_key(
                            [view.execution_scope, installation.data_domain, cid, comp.data_format]
                        ),
                        data_format=comp.data_format,
                        settings=node.get("settings", {k: settings[k] for k in comp.settings if k in settings}),
                        inputs=node.get("inputs", {k: pins[k]["path"] for k in comp.inputs if k in pins}),
                        exports=node["exports"],
                        optional=optional,
                        uses_model=node["uses_model"],
                    )
                )
                if not workflow and (group := session_group(node)):
                    entries = catalog.extensions[consumer]
                    domain = canonical_sha256([entries[-1].partition, group])
                    sessions.setdefault(domain, []).append((consumer, len(entries) - 1, identity))
            elif comp.kind == "hook":
                scope = "workdir" if item.auth_scope == view.workdir_scope_key else "user"
                hook = {**node["hook"], "scope": scope, "execution_scope": view.execution_scope}
                catalog.hooks.append((hook, item.payload_dir, grant.grant_id))
            elif comp.kind == "mcp":
                data = dict(node["server"])
                refs = data.pop("env", {}) if data["transport"] == "stdio" else data.pop("headers", {})
                data["resolve_header_templates"] = False
                parsed = parse_mcp_server(data)
                # The native YAML parser trims cwd. A pinned directory is already an exact path.
                if parsed.cwd:
                    parsed.cwd = data["cwd"]
                server = BoundMCPServer(
                    **vars(parsed),
                    binding=BindingRef(view.execution_scope, path).safe_key,
                    grant=identity,
                    optional=optional,
                    credentials=refs,
                    authorization="",
                )
                catalog.servers.setdefault(consumer, []).append(server)
        for domain, members in sessions.items():
            session_key = canonical_sha256([domain, sorted(identity for _, _, identity in members)])
            for consumer, index, _ in members:
                entries = catalog.extensions[consumer]
                entries[index] = replace(entries[index], session_key=session_key)
                catalog.identities[consumer].append((entries[index].id, session_key))
        _link_profiles(agents, item.bindings["nodes"])
    return catalog


def read_catalog(
    cwd: str | Path | None, *, required: bool = False, files: RollbackFiles | None = None, workflow: bool = False
) -> Catalog:
    directory = get_platform().config_dir
    try:
        with guard.host_storage():
            state = load_state(directory)
    except StateError:
        # Native workflows can still be admitted. Prepared and resumed runs must match their saved pins.
        if required or not workflow:
            raise
        return Catalog(workflow=True)
    if not state.persisted:
        if required:
            raise ValueError("Plugin registry state.json is missing.")
        return Catalog(workflow=workflow)
    scope = state.resolve_scope("workdir" if cwd else "user", cwd or None)
    view = resolve_scope_view(
        directory, state, scope.scope_key, bindings_only=not workflow, load_resources=workflow, rollback_files=files
    )
    if workflow and not admission_is_current(directory, state, str(cwd) if cwd else None, scope.scope_key):
        raise ValueError("Workflow plugin bindings changed. Preview the workflow again.")
    return catalog_from_view(view, workflow=workflow, for_rollback=files is not None)


def restorable_agent(cwd: str, name: str, saved_id: str, *, files: RollbackFiles | None = None) -> AgentProfile | None:
    """Check the saved selection and its consumers without importing or connecting."""
    try:
        catalog = read_catalog(cwd, files=files)
        agent = catalog.agents.get(name.casefold())
        if agent is None:
            agent = next((root for root in catalog.agents.values() if root.id == name), None)
        if agent is None or agent.sub_agent_only or (saved_id and agent.id != saved_id):
            return None
        children = tuple(child.profile for child in agent.sub_agents.agents)
        catalog.admission(Selection(agent.name, children, ()))
        return agent
    except PluginError, OSError, ValueError:
        return None


def profile_catalog(cwd: str | Path | None, *, required: bool = False, files: RollbackFiles | None = None) -> Catalog:
    """Native discovery may continue without a catalog unless a build already depends on it."""
    try:
        return read_catalog(cwd, required=required, files=files)
    except (PluginError, OSError, ValueError) as exc:
        if required:
            raise ValueError(f"Cannot load plugin bindings: {exc}") from exc
        return Catalog()


def discover_profiles(
    cwd: str | Path | None, agents: AgentProfileRegistry | None, models: ModelProfileRegistry | None
) -> None:
    """Expose only selected roots. Private profiles exist solely on build copies."""
    profile_catalog(cwd).publish(agents, models)


def prepare_profiles(
    cwd: str,
    profile: AgentProfile,
    agents: AgentProfileRegistry | None,
    models: ModelProfileRegistry | None,
    settings: Settings,
    *,
    require_plugin_state: bool = False,
    files: RollbackFiles | None = None,
    catalog: Catalog | None = None,
    agent_alias: str = "",
    node_model: ModelProfile | None = None,
) -> tuple[Catalog, Admission, AgentProfile, AgentProfileRegistry, ModelProfileRegistry]:
    from chrys.service.profiles.models.resolver import resolve_for_agent, resolve_profile_selector

    # Session preflight may have already selected the launch agent from this catalog.
    if catalog is None:
        catalog = profile_catalog(cwd, required=require_plugin_state, files=files)
    parent = agent_alias or profile.name
    role = "workflow" if catalog.workflow and not isinstance(profile, BoundAgentProfile) else "chat"
    if not catalog.workflow and ":agent/" in profile.name:
        selected = catalog.agents.get(profile.name)
        if not selected or selected.id != profile.id or selected.sub_agent_only:
            raise ValueError("The selected managed agent is unavailable. Select an authorized agent.")
        profile = selected
    agents = copy(agents) if agents else AgentProfileRegistry()
    catalog.publish(agents, None)
    if catalog.workflow:
        # Only the node's effective model matters. The default may be unavailable.
        models = copy(models) if models is not None else ModelProfileRegistry()
        catalog.publish(None, models)
    else:
        models, active = catalog.models_for_agent(settings, models, profile)

    def attach(agent: AgentProfile, consumer: str, *, explicit_model: bool = False) -> AgentProfile:
        if catalog.workflow and not explicit_model:
            catalog.check_bound_model(agent, consumer)
            mid = agent.model.profile_id
            if mid in catalog.private_models:
                models.managed[mid] = catalog.private_models[mid]
        if (target := catalog.targets.get(consumer)) and (
            target["profile"] != agent.id or target["parent"] != profile.id
        ):
            raise ValueError("The native agent changed. Review the attachment again.")
        if not explicit_model and (reference := catalog.model_refs.get(consumer)):
            selected_model = models.get(agent.model.profile_id)
            if not selected_model or any(v != reference[k] for k, v in model_target(selected_model).items()):
                raise ValueError("Reload the native model before using this binding.")
        servers = catalog.servers.get(consumer, ())
        if ext := catalog.extensions.get(consumer):
            base = agent if isinstance(agent, BoundAgentProfile) else BoundAgentProfile(**vars(agent), binding="")
            agent = replace(base, managed_extensions=tuple(ext))
        if not servers:
            return agent
        mounted = [
            replace(server, authorization=credential_stamp(tuple(r["env"] for r in server.credentials.values())))
            for server in servers
        ]
        tools = replace(agent.tools, mcp=[*agent.tools.mcp, *mounted])
        if catalog.workflow:
            from chrys.service.mcp.adapter import enabled_mcp_configs

            # Reject name collisions before earlier nodes can run. Keep disabled entries in the profile.
            enabled_mcp_configs(tools.mcp)
        return replace(agent, tools=tools)

    profile = attach(profile, consumer_name(parent, role=role), explicit_model=node_model is not None)
    children = []
    if catalog.workflow:
        active = node_model or resolve_for_agent(models, settings, profile)
        if isinstance(active, BoundModelProfile):
            models.managed[active.id] = active
    used_models = [active.id]
    for ref in profile.sub_agents.agents:
        consumer = consumer_name(parent, ref.profile, role=role)
        sub = catalog.private_agents.get(consumer) if ":agent/" in ref.profile else agents.get(ref.profile)
        if not sub:
            if ":agent/" in ref.profile:
                raise ValueError("A bound sub-agent is unavailable.")
            continue
        if sub.acp is not None:
            continue
        children.append(ref.profile)
        if not catalog.workflow and not (
            settings.model_profile_override and settings.model_profile_override_sub_agents
        ):
            catalog.check_bound_model(sub, consumer)
        adjusted = attach(sub, consumer)
        if adjusted is not sub or consumer in catalog.private_agents:
            agents.managed[ref.profile] = adjusted
        used_models.append(resolve_for_agent(models, settings, adjusted, fallback=active).id)
    admission = catalog.admission(Selection(parent, tuple(children), tuple(used_models), role))
    grants = dict.fromkeys(used_models, admission)
    if not catalog.workflow and (selector := settings.approval_judge_model_profile):
        judge = resolve_profile_selector(models, selector)
        # A separate judge must be enabled as a model root, not private to another agent.
        if isinstance(judge, BoundModelProfile) and judge.id in catalog.models and judge.id not in grants:
            # The judge verifies its own grant on use. Its credentials do not gate ordinary chat.
            grants[judge.id] = catalog.admission(replace(admission.selection, models=(judge.id,)))
    for mid, grant in grants.items():
        bound = models.managed.get(mid)
        if isinstance(bound, BoundModelProfile):
            models.managed[mid] = replace(
                bound, authorization=credential_stamp((bound.key_env,)), admission=grant, binding_cwd=cwd
            )
    return catalog, admission, profile, agents, models


def registered_sub_agent_tools(agent: AgentProfile, children: AgentProfileRegistry) -> set[str]:
    """Only registered children claim a tool name on the main agent."""
    from chrys.service.profiles.agents.registration import acp_sub_agent_depth, sub_agent_registration_state

    depth = acp_sub_agent_depth()
    return {
        ref.tool_name or child.name
        for ref in agent.sub_agents.agents
        if (child := children.get(ref.profile)) and sub_agent_registration_state(child, acp_depth=depth) == "registered"
    }


def available_web_tool_names(agent: AgentProfile, settings: Settings, model: ModelProfile | None) -> set[str]:
    """Only web tools provided by this agent or its model reserve their names."""
    from chrys.service.profiles.models.options import effective_chat_options
    from chrys.service.tools.builtins.web.build import assemble_web_tools
    from chrys.service.tools.builtins.web.hosted import HOSTED_WEB_TOOL_NAMES

    web = assemble_web_tools(
        agent.tools.builtins,
        settings,
        agent.tools.web_search,
        agent.tools.web_fetch,
        chat_options=effective_chat_options(model) if model else None,
        agent=agent.name,
        model_profile_id=model.id if model else "",
        session_id=None,
    )
    return {name for name in HOSTED_WEB_TOOL_NAMES if name in web.hosted or web.tools(name)}


def check_session_profiles(
    cwd: str,
    profile: AgentProfile,
    agents: AgentProfileRegistry | None,
    models: ModelProfileRegistry | None,
    settings: Settings,
    *,
    require_plugin_state: bool = False,
    files: RollbackFiles | None = None,
    catalog: Catalog | None = None,
) -> bool:
    """Check static bindings and report whether the selected build requires the plugin registry."""
    from chrys.service.plugins.managed_hooks import check_rollback_hooks

    # An independent judge is optional and rechecks its grant and key when first used.
    # A model shared with the main agent or a child remains required through that binding.
    catalog, admission, main, children, endpoints = prepare_profiles(
        cwd,
        profile,
        agents,
        models,
        replace(settings, approval_judge_model_profile=""),
        require_plugin_state=require_plugin_state,
        files=files,
        catalog=catalog,
    )
    try:
        check_rollback_hooks(catalog.hooks, cwd, workdir_hooks_enabled=settings.workdir_hooks_enabled, files=files)
    except PluginError as exc:
        raise ValueError(str(exc)) from exc
    check_profile_bindings(cwd, settings, admission.selection, main, children, endpoints)
    return bool(admission.digest)


def check_profile_bindings(
    cwd: str,
    settings: Settings,
    selection: Selection,
    main: AgentProfile,
    children: AgentProfileRegistry,
    endpoints: ModelProfileRegistry,
) -> None:
    """Check a prepared agent and its children without opening connections or importing extensions."""
    from chrys.service.llm.clients import validate_wire_charset
    from chrys.service.mcp.adapter import enabled_mcp_configs
    from chrys.service.mcp.cache import resolve_mcp_effective_config
    from chrys.service.plugins.managed_extensions import check_loaded_extensions
    from chrys.service.tools.builtins.web.hosted import HOSTED_WEB_TOOL_NAMES

    # prepare_profiles records each consumer's resolved model in the same order, including inherited models.
    consumers = (main, *(children.get(name) for name in selection.children))
    for agent, mid in zip(consumers, selection.models, strict=True):
        model = endpoints.get(mid)
        if isinstance(model, BoundModelProfile) and model.provider != "mock":
            validate_wire_charset(model, api_key=bound_model_key(model), headers={})
        if agent is None:
            continue
        if isinstance(agent, BoundAgentProfile) and agent.managed_extensions:
            taken = registered_sub_agent_tools(agent, children) if agent is main else set()
            if any(
                HOSTED_WEB_TOOL_NAMES.intersection(item.exports.get("tools", ())) for item in agent.managed_extensions
            ):
                taken.update(available_web_tool_names(agent, settings, model))
            check_loaded_extensions(agent.managed_extensions, other_tools=taken)
        for server in enabled_mcp_configs(agent.tools.mcp):
            if isinstance(server, BoundMCPServer) and not server.optional:
                resolve_mcp_effective_config(server, stdio_cwd=cwd)

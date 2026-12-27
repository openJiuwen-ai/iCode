# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Manifest admission: the spec digest, and the agent/model binding every agent node needs before a run starts.

Admission is deterministic and runs no user code. It validates the data-only
manifest as a graph, then binds each agent node to the profile and model the
run will use. The binding snapshot is what ``run.json`` and
``WorkflowRunStarted`` carry, so the user sees exactly which agent and model
each node runs on, and the shell opens the same objects at activation time.
"""

from __future__ import annotations

import asyncio
import hashlib
from collections.abc import Mapping
from copy import copy
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, Final

from chrys.foundation.config.settings import Settings
from chrys.foundation.models.plugins import canonical_sha256
from chrys.foundation.models.workflow_session import WorkflowModelSelection
from chrys.service.llm.clients import effective_model_base_url
from chrys.service.plugins.bindings import consumer_name
from chrys.service.plugins.errors import PluginError
from chrys.service.plugins.managed_extensions import prepare_extensions
from chrys.service.plugins.resolver import ManagedSkillEntry
from chrys.service.plugins.runtime import (
    Admission,
    Catalog,
    Selection,
    check_profile_bindings,
    prepare_profiles,
    read_catalog,
    workflow_model_id,
)
from chrys.service.profiles.agents.loader import AgentProfileLoadError, validate_sub_agents
from chrys.service.profiles.agents.loader import read_profile_dir as read_agent_profile_dir
from chrys.service.profiles.agents.registration import registered_sub_agents, validate_sub_agent_aliases
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import AgentProfile, BoundAgentProfile
from chrys.service.profiles.diagnostics import (
    profile_miss_facts,
    profile_miss_sentence,
    selectable_model_labels,
)
from chrys.service.profiles.models.loader import read_profile_dir as read_model_profile_dir
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.resolver import resolve_for_agent, resolve_selectable_profile
from chrys.service.profiles.models.schema import BoundModelProfile, ModelProfile, is_model_profile_selectable
from chrys.service.session.sub_agent_logs import sanitize_base_url_origin
from chrys.service.workflows.graph import CONTEXT_MODE_ISOLATED, CONTEXT_MODE_LOOP, KIND_AGENT, GraphSpec, ManifestError
from chrys.service.workflows.values import canonical_json

REJECT_MANIFEST_INVALID: Final = "manifest_invalid"
REJECT_AGENT_PROFILE_MISSING: Final = "agent_profile_missing"
REJECT_MODEL_UNRESOLVABLE: Final = "model_unresolvable"
REJECT_ACP_CONTEXT_CONTINUATION_UNSUPPORTED: Final = "acp_context_continuation_unsupported"


class AdmissionError(Exception):
    """The manifest cannot be run against the current registries; ``code`` is the rejection reason.

    ``node_id`` names the agent node that could not be bound, when one is at fault.
    """

    def __init__(self, code: str, message: str, *, node_id: str | None = None, available: tuple[str, ...] = ()) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.node_id = node_id
        self.available = available


def spec_digest(entry_digest: str, manifest_digest: str, schema_version: int) -> str:
    """One digest over the triple the worker reports; the ledger and every run record pin this."""
    payload = canonical_json({"entry": entry_digest, "manifest": manifest_digest, "schema": schema_version})
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


@dataclass(frozen=True, slots=True)
class AgentBinding:
    """The profile and model an agent node runs on, plus the data-only snapshot the run records."""

    node_id: str
    agent: AgentProfile
    model: ModelProfile | None
    instructions_suffix: str
    context_mode: str = CONTEXT_MODE_ISOLATED
    admission: Admission | None = None
    agent_registry: AgentProfileRegistry | None = None
    model_registry: ModelProfileRegistry | None = None
    managed_skills: tuple[ManagedSkillEntry, ...] = ()

    def snapshot(self) -> dict[str, Any]:
        model = self.model
        acp = self.agent.acp
        return {
            "node_id": self.node_id,
            "agent": self.agent.name,
            "agent_id": self.agent.id,
            "agent_display_name": self.agent.display_name or self.agent.name,
            "acp": self.agent.acp is not None,
            "context_mode": self.context_mode,
            "model_profile_id": model.id if model is not None else "",
            "model_profile_name": model.name if model is not None else "",
            "provider": model.provider if model is not None else "",
            "api_style": model.api_style if model is not None else "",
            "model_id": model.model_id if model is not None else acp.model_id if acp is not None else "",
            "base_url_origin": sanitize_base_url_origin(effective_model_base_url(model)) if model is not None else "",
            "instructions_suffix": self.instructions_suffix,
        }


@dataclass(frozen=True, slots=True)
class AdmittedManifest:
    graph: GraphSpec
    bindings: Mapping[str, AgentBinding]
    catalog: Catalog | None = None
    hooks: Admission | None = None
    default_model: WorkflowModelSelection | None = None

    @property
    def _skills(self) -> tuple[ManagedSkillEntry, ...]:
        return next((b.managed_skills for b in self.bindings.values() if b.managed_skills), ())

    @property
    def binding_summary(self) -> dict[str, list[str]]:
        """Names to review alongside the opaque grant digests."""
        if not self.catalog:
            return {}
        identities = self.catalog.identities
        summary = {}
        for binding in self.bindings.values():
            if not binding.admission:
                continue
            selection = binding.admission.selection
            routes = [
                route for key in (*selection.consumers, *selection.models) for route, _ in identities.get(key, ())
            ]
            if routes:
                summary[f"node:{binding.node_id}"] = list(dict.fromkeys(routes))
        if "*" in identities:
            summary["hooks"] = [route for route, _ in identities["*"]]
        if self._skills:
            summary["skills"] = [s.pin.component_ref.qualified_route for s in self._skills]
        return summary

    @property
    def plugin_pins(self) -> dict[str, str]:
        """Stable grants, keyed by node id. Credential values stay local to the run."""
        pins = {
            f"node:{b.node_id}": b.admission.digest
            for b in self.bindings.values()
            if b.admission and b.admission.digest
        }
        if self.hooks and self.hooks.digest:
            pins["hooks"] = self.hooks.digest
        if self._skills:
            pins["skills"] = canonical_sha256([s.pin.to_dict() for s in self._skills])
        return pins

    async def prepare_plugins(self, cwd: str, settings: Settings) -> None:
        """Recheck the graph before import, then validate each node with its actual model."""
        if self.catalog is None or not self.plugin_pins:
            return
        try:
            current = await asyncio.to_thread(read_catalog, cwd, workflow=True, required=True)
            if self.catalog.skills != current.skills and any(b.agent.acp is None for b in self.bindings.values()):
                raise ValueError("Workflow skills changed. Preview the workflow again.")
            admissions = [b.admission for b in self.bindings.values() if b.admission]
            if self.hooks:
                admissions.append(self.hooks)
            if any(current.admission(a.selection) != a for a in admissions):
                raise ValueError("Workflow plugin bindings changed. Preview the workflow again.")
            names = dict.fromkeys(name for a in admissions for name in a.selection.consumers)
            items = [item for name in names for item in current.extensions.get(name, ())]
            await prepare_extensions(items, cwd, workflow=True)
            await asyncio.to_thread(self._check_bindings, cwd, settings)
        except (PluginError, OSError) as exc:
            raise ValueError(str(exc)) from exc

    def _check_bindings(self, cwd: str, settings: Settings) -> None:
        # Two nodes can share an agent but reserve different provider-hosted tools.
        for node in self.bindings.values():
            if node.admission and node.agent_registry is not None and node.model_registry is not None:
                check_profile_bindings(
                    cwd, settings, node.admission.selection, node.agent, node.agent_registry, node.model_registry
                )

    def binding(self, node_id: str) -> AgentBinding:
        return self.bindings[node_id]

    def resolved_nodes(self) -> list[dict[str, Any]]:
        return [binding.snapshot() for binding in self.bindings.values()]


def admit_manifest(
    manifest: Mapping[str, Any],
    *,
    agent_registry: AgentProfileRegistry,
    model_registry: ModelProfileRegistry | None,
    settings: Settings,
    include_available_models: bool = True,
    cwd: str = "",
    workflow: str = "",
) -> AdmittedManifest:
    """Validate the manifest as a graph and bind every agent node, in node order.

    Agent nodes name a profile by selector (id, name or display name); a node
    that names a model resolves it as a selectable profile, otherwise the
    profile's own model binding applies exactly as it does for a sub-agent.
    ACP profiles use their remote model id unless the node explicitly overrides
    it with a selectable Chrys model profile; no kernel client is constructed.

    ``include_available_models=False`` drops the model list from the message a
    mistyped ``model=`` produces.  Only a caller whose own hint line already
    lists those profiles sets it, so the same list is not printed twice.
    """
    try:
        graph = GraphSpec.from_manifest(manifest)
    except ManifestError as exc:
        raise AdmissionError(REJECT_MANIFEST_INVALID, str(exc)) from exc
    catalog = None
    hooks = None
    if cwd:
        try:
            catalog = read_catalog(cwd, workflow=True, required=bool(workflow))
            if workflow and consumer_name(workflow) not in catalog.identities:
                raise ValueError("Workflow plugin binding is unavailable. Preview the workflow again.")
            hooks = catalog.admission(Selection("", (), ()))
        except (OSError, ValueError, PluginError) as exc:
            raise AdmissionError(REJECT_MANIFEST_INVALID, str(exc)) from exc
        # Chat and workflow can be rooted in different directories.
        agent_registry = copy(agent_registry)
        model_registry = copy(model_registry) if model_registry is not None else ModelProfileRegistry()
        catalog.publish(agent_registry, model_registry)

    bindings: dict[str, AgentBinding] = {}
    for node_id in graph.node_order:
        node = graph.nodes[node_id]
        if node.kind != KIND_AGENT:
            continue
        agent = node.agent
        if agent is None:
            raise RuntimeError("A validated agent node has no agent specification.")
        selector = agent.profile
        alias = f"{workflow}/agents:{selector}"
        profile = catalog.workflow_agents.get(consumer_name(alias)) if catalog and workflow else None
        if profile is None:
            alias = ""
            profile = agent_registry.resolve_selector(selector)
        if profile is None:
            user_dir = agent_registry.user_directory
            scan = read_agent_profile_dir(user_dir) if user_dir is not None else None
            facts = profile_miss_facts(selector, agent_registry.list_names(), scan)
            raise AdmissionError(
                REJECT_AGENT_PROFILE_MISSING,
                # The caller's hint line already lists the available agent
                # profiles, so repeating them here would print one list twice.
                # Unreadable files are still reported, since nothing else does.
                profile_miss_sentence(
                    facts,
                    base=f"Node {node_id!r} names agent profile {selector!r}, which is not available",
                    include_available=False,
                ),
                node_id=node_id,
                available=facts.available,
            )
        # A caller without a workflow directory has only the shared Chat registry.
        if catalog is None and isinstance(profile, BoundAgentProfile) and profile.binding:
            raise AdmissionError(
                REJECT_AGENT_PROFILE_MISSING,
                f"Node {node_id!r} cannot use plugin agent {profile.name!r}. Select a native agent.",
                node_id=node_id,
            )
        if agent.context_mode == CONTEXT_MODE_LOOP and profile.acp is not None:
            raise AdmissionError(
                REJECT_ACP_CONTEXT_CONTINUATION_UNSUPPORTED,
                (
                    f"Node {node_id!r} enables cross-iteration context continuation (context_mode='loop'), "
                    f"which is not supported for external ACP agent profile {profile.name!r}."
                ),
                node_id=node_id,
            )
        model_selector = agent.model
        if profile.acp is not None and not model_selector:
            bindings[node_id] = AgentBinding(
                node_id, profile, None, agent.instructions_suffix, context_mode=agent.context_mode
            )
            continue
        if model_selector is not None:
            model = (
                catalog.private_models.get(workflow_model_id(workflow, model_selector))
                if catalog and workflow
                else None
            )
            if model is None:
                model = resolve_selectable_profile(model_registry, model_selector)
            if model is None:
                user_dir = model_registry.user_directory if model_registry is not None else None
                scan = read_model_profile_dir(user_dir) if user_dir is not None else None
                facts = profile_miss_facts(
                    model_selector, _selectable_model_labels(model_registry, include_managed=catalog is not None), scan
                )
                raise AdmissionError(
                    REJECT_MODEL_UNRESOLVABLE,
                    profile_miss_sentence(
                        facts,
                        base=f"Node {node_id!r} names model profile {model_selector!r}, which is not available",
                        available_label="Available model profiles",
                        # ``workflow validate`` prints the same list on its help
                        # line, so repeating it here would show it twice.
                        include_available=include_available_models,
                    ),
                    node_id=node_id,
                    available=facts.available,
                )
        else:
            if catalog is None:
                _check_agent_model(node_id, profile)
            model = None
        plugin_admission = None
        agents = models = None
        try:
            if catalog and profile.acp is None:
                _, plugin_admission, profile, agents, models = prepare_profiles(
                    cwd,
                    profile,
                    agent_registry,
                    model_registry,
                    settings,
                    catalog=catalog,
                    agent_alias=alias,
                    node_model=model,
                )
                if model is not None:
                    model = models.get(model.id) or model
            elif catalog and model is not None:
                plugin_admission = catalog.admission(Selection("", (), (model.id,)))
            elif profile.acp is None:
                validate_sub_agents(profile.sub_agents)
            if profile.acp is None and profile.sub_agents.agents:
                # Reject static conflicts before earlier nodes can perform work.
                # The node builder also checks the tools available at activation.
                validate_sub_agent_aliases(registered_sub_agents(profile, agents or agent_registry))
        except (OSError, ValueError, PluginError, AgentProfileLoadError) as exc:
            raise AdmissionError(REJECT_MANIFEST_INVALID, f"Node {node_id!r}: {exc}", node_id=node_id) from exc
        if model is None:
            model = resolve_for_agent(models or model_registry, settings, profile)
            if not is_model_profile_selectable(model):
                # A corrupt model file reads exactly like an unconfigured machine, so
                # name it: the agent's own binding cannot be fixed by choosing another.
                selector = profile.model.profile_id if profile.model else ""
                user_dir = model_registry.user_directory if model_registry is not None else None
                scan = read_model_profile_dir(user_dir) if user_dir is not None else None
                facts = profile_miss_facts(
                    selector, _selectable_model_labels(model_registry, include_managed=catalog is not None), scan
                )
                raise AdmissionError(
                    REJECT_MODEL_UNRESOLVABLE,
                    profile_miss_sentence(
                        facts,
                        base=(
                            f"Node {node_id!r} has no usable model: agent profile {profile.name!r} resolves to no model"
                        ),
                        available_label="Available model profiles",
                        # The old message listed nothing; keep that shape so only the
                        # unreadable-file notes are new.
                        include_available=False,
                    ),
                    node_id=node_id,
                    available=facts.available,
                )
        if catalog is None:
            if isinstance(model, BoundModelProfile):
                raise AdmissionError(
                    REJECT_MODEL_UNRESOLVABLE,
                    f"Node {node_id!r} cannot use a plugin model. Select a non-plugin model before starting.",
                    node_id=node_id,
                )
            if profile.acp is None:
                for ref in profile.sub_agents.agents:
                    # A plugin child cannot be resolved through the public registry,
                    # even when the user also enabled it as a standalone agent.
                    if ":agent/" in ref.profile.casefold():
                        raise AdmissionError(
                            REJECT_AGENT_PROFILE_MISSING,
                            f"Node {node_id!r} requires plugin sub-agent {ref.profile!r}, which requires a workflow directory.",
                            node_id=node_id,
                        )
                    child = agent_registry.get(ref.profile)
                    if child is not None and child.acp is None:
                        _check_agent_model(node_id, child)
        bindings[node_id] = AgentBinding(
            node_id,
            profile,
            model,
            agent.instructions_suffix,
            context_mode=agent.context_mode,
            admission=plugin_admission,
            agent_registry=agents,
            model_registry=models,
            managed_skills=catalog.skills if catalog and profile.acp is None else (),
        )
    # Persist the default from the same directory registry as the nodes. An unused default may be missing.
    default = resolve_selectable_profile(model_registry, settings.model_profile) if settings.model_profile else None
    selection = WorkflowModelSelection(default.id, default.name, default.model_id) if default else None
    return AdmittedManifest(graph, MappingProxyType(bindings), catalog, hooks, selection)


def _check_agent_model(node_id: str, profile: AgentProfile) -> None:
    # Plugin bindings may be private to Chat. Do not fall back to the parent
    # or workflow default just because the binding is missing from this registry.
    if profile.model and ":model/" in profile.model.profile_id.casefold():
        raise AdmissionError(
            REJECT_MODEL_UNRESOLVABLE,
            f"Agent {profile.name!r} in node {node_id!r} requires a non-plugin model.",
            node_id=node_id,
        )


def _selectable_model_labels(model_registry: ModelProfileRegistry | None, *, include_managed: bool) -> list[str]:
    """The labels a caller may pick from, or nothing when no registry was supplied."""
    return (
        selectable_model_labels(model_registry.list_profiles(include_managed=include_managed))
        if model_registry is not None
        else []
    )

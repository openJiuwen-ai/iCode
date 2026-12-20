# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A separately confirmed probe of one active component, with no session resources."""

from __future__ import annotations

import asyncio
from dataclasses import asdict, replace
from pathlib import Path
from typing import TYPE_CHECKING, Any

from chrys.foundation import guard
from chrys.foundation.models.plugins import canonical_sha256
from chrys.foundation.util.once_close import finish_close
from chrys.service.plugins.errors import PlanError
from chrys.service.plugins.resolver import admission_is_current, resolve_scope_view
from chrys.service.plugins.runtime import catalog_from_view, credential_stamp
from chrys.service.plugins.state import load_state
from chrys.service.workflows.discovery import WorkflowSource, discover_workflows

if TYPE_CHECKING:
    from chrys.service.profiles.agents.schema import BoundMCPServer


def _target(
    config_dir: Path, cwd: Path, plugin_id: str, component_id: str
) -> tuple[dict[str, Any], WorkflowSource | BoundMCPServer]:
    route = f"{plugin_id}:{component_id}"
    data: dict[str, Any] = {"component": route, "workdir": str(cwd.resolve(strict=True))}
    with guard.host_storage():
        state = load_state(config_dir)
    scope = state.resolve_scope("workdir", str(cwd)).scope_key
    target: WorkflowSource | BoundMCPServer
    if component_id.startswith("workflow/"):
        source = discover_workflows(config_dir=config_dir, workdir=cwd).find(route)
        if not source or not source.plugin:
            raise PlanError(f"Enable {route} in this workspace first.")
        data.update(action="load_workflow", plugin=asdict(source.plugin))
        target = source
    elif component_id.startswith("mcp/"):
        view = resolve_scope_view(config_dir, state, scope, bindings_only=True)
        catalog = catalog_from_view(view)
        for item in view.plugins:
            for node, grant in zip(item.bindings.get("nodes", ()), item.binding_grants, strict=True):
                if grant.component_ref.qualified_route != route:
                    continue
                pin = canonical_sha256([scope, grant.to_dict()])
                server = next(s for s in catalog.servers[node["consumer"]] if s.grant == pin)
                data.update(
                    action="list_tools",
                    binding=pin,
                    consumer=node["consumer"],
                    server=node["server"],
                    instance_id=grant.consumer_path.hops[-1].instance_id,
                )
                target = server
                break
            else:
                continue
            break
        else:
            raise PlanError(f"Attach {route} to an active consumer first.")
    else:
        raise PlanError("Only MCP servers and workflows support a dynamic test.")
    if not admission_is_current(config_dir, state, str(cwd), scope):
        raise PlanError("The plugin state changed. Preview the test again.")
    return {**data, "digest": canonical_sha256(data)}, target


def preview_test(config_dir: Path, primary_cwd: Path, plugin_id: str, component_id: str) -> dict[str, Any]:
    return _target(config_dir, primary_cwd, plugin_id, component_id)[0]


async def run_test(
    config_dir: Path, primary_cwd: Path, plugin_id: str, component_id: str, digest: str
) -> dict[str, Any]:
    from chrys.orchestration.workflows.preview import (
        WorkflowPreviewError,
        materialize_runtime_sdk,
        preview_workflow,
        worker_bytecode_cache_dir,
    )
    from chrys.service.mcp.adapter import MCPAdapter
    from chrys.service.mcp.errors import MCPConnectionError

    preview, target = await asyncio.to_thread(_target, config_dir, primary_cwd, plugin_id, component_id)
    if digest != preview["digest"]:
        raise PlanError("The test digest does not match. Preview the test again.")
    primary_cwd = Path(preview["workdir"])
    try:
        async with asyncio.timeout(60):
            if isinstance(target, WorkflowSource):
                graph = await preview_workflow(
                    target,
                    sdk=await materialize_runtime_sdk(config_dir),
                    workspace=primary_cwd,
                    bytecode_cache=worker_bytecode_cache_dir(config_dir),
                )
                return {
                    "component": preview["component"],
                    "nodes": len(graph.manifest["nodes"]),
                    "spec": graph.spec_digest,
                }
            adapter = MCPAdapter(stdio_cwd=str(primary_cwd), workspace_roots=(str(primary_cwd),))
            try:
                stamp = credential_stamp(tuple(ref["env"] for ref in target.credentials.values()))
                tools = await adapter.connect(
                    replace(
                        target,
                        authorization=stamp,
                        load_prompts=False,
                        use_progressive_disclosure=False,
                        always_load=[],
                    )
                )
                return {"component": preview["component"], "tools": [tool.name for tool in tools]}
            finally:
                await finish_close(asyncio.create_task(adapter.disconnect_all()))
    except (OSError, ValueError, MCPConnectionError, WorkflowPreviewError) as exc:
        raise PlanError(
            f"Could not complete {preview['action']} for {preview['component']}.", code="test_failed"
        ) from exc

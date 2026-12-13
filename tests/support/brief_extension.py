# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""SDK acceptance fixture. All Brief policy lives outside the host."""

from __future__ import annotations

import json

from chrys.extensions import ContextUpdate, Extension, ModelMessage, ToolContext, ToolError

extension = Extension()


class Brief:
    def __init__(self, snapshot):
        self.data = json.loads(snapshot) if snapshot else {"goal": "", "brief": "", "records": {}}

    def snapshot(self):
        return json.dumps(self.data).encode()

    async def aclose(self):
        pass


@extension.runtime
async def open_brief(ctx):
    return Brief(ctx.snapshot)


@extension.on_user_input
async def remember(event):
    event.context.runtime.data["records"][event.event_id] = ["requirement", event.typed_text or event.text]


@extension.on_tool_result
async def evidence(event):
    if not event.call.name.endswith(("_compass_brief", "_compass_requirements")):
        event.context.runtime.data["records"][event.event_id] = ["evidence", event.call.name, event.status, event.text]


@extension.after_model
async def claims(event):
    if event.text:
        event.context.runtime.data["records"][event.event_id] = ["unverified", event.text]


@extension.on_history_change
async def invalidate(event):
    data = event.context.runtime.data
    for key in event.invalidated_ids:
        if data["records"].pop(key, None):
            data["brief"] = ""


@extension.before_model
async def deliver(request):
    data = request.context.runtime.data
    if data["brief"] or data["goal"]:
        return ContextUpdate("progress", data["brief"] or data["goal"], "Brief updated")
    return None


@extension.tool(requires_approval=False)
async def inspect_compass_brief(ctx: ToolContext, query: str = "") -> str:
    data = ctx.runtime.data
    if not query:
        return data["brief"] or data["goal"]
    return json.dumps({key: row for key, row in data["records"].items() if query in key or query in str(row)})


@extension.tool(requires_approval=False)
async def update_compass_requirements(ctx: ToolContext, goal: str) -> str:
    ctx.runtime.data.update(goal=goal, brief="")
    return goal


async def _maintain(ctx: ToolContext, instruction: str) -> str:
    if ctx.model is None:
        raise ToolError("No local model")
    result = await ctx.model.complete(
        [
            ModelMessage(
                "user", instruction + "\nUse tool evidence only to verify claims.\n" + json.dumps(ctx.runtime.data)
            )
        ]
    )
    ctx.runtime.data["brief"] = result.text
    return result.text


@extension.tool(requires_approval=False)
async def update_compass_brief(ctx: ToolContext) -> str:
    return await _maintain(ctx, "Summarize progress against the goal.")


@extension.tool(requires_approval=False)
async def review_compass_brief(ctx: ToolContext) -> str:
    return await _maintain(ctx, "List remaining gaps and next checks.")

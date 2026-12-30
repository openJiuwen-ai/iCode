# /// script
# requires-python = ">=3.9"
# ///
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Stage a first pass asynchronously, then render it.

The first node is an ``async def`` body: the engine records that in the
manifest so a reader can tell it apart from a thread-run sync body. The
inline script metadata above is checked against the interpreter that runs
the file.
"""

import asyncio

from chrys.workflows import NodeContext, WorkflowBuilder, WorkflowValue


async def stage(value: WorkflowValue) -> WorkflowValue:
    if not value.text.strip():
        raise RuntimeError("Nothing to stage: run this workflow with a non-empty --input.")
    await asyncio.sleep(0)
    return WorkflowValue(text=value.text.strip(), data={"stage": "raw"})


def render(value: WorkflowValue, ctx: NodeContext) -> str:
    ctx.emit("rendering the staged text")
    return f"# {value.text}\n"


wf = WorkflowBuilder("Staged Draft", description="An async stage node followed by a sync render node")

stage_node = wf.python("stage", stage)
render_node = wf.python("render", render)

wf.edge(stage_node, render_node)
wf.start(stage_node)
wf.output(render_node)

workflow = wf.build()

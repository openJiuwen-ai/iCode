# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from chrys.workflows import NodeContext, Retry, WorkflowBuilder, WorkflowValue

SUFFIX = "Keep the draft under 200 words and end it with a one-line summary."


def seed(value: WorkflowValue) -> WorkflowValue:
    if not value.text.strip():
        raise RuntimeError("Nothing to write: run this workflow with a non-empty --input.")
    return WorkflowValue(text=value.text.strip(), data={"words": len(value.text.split())})


def tidy(value: WorkflowValue, ctx: NodeContext) -> WorkflowValue:
    ctx.emit("tidying the draft")
    text = " ".join(value.text.split())
    return WorkflowValue(text=text, data={"words": len(text.split())})


wf = WorkflowBuilder("Draft Writer", description="An agent writes a draft; a Python node tidies it")

seed_node = wf.python("seed", seed)
writer_node = wf.agent(
    "writer",
    profile="Code",
    model="Corpus Mock",
    instructions_suffix=SUFFIX,
    timeout=90.0,
    retry=Retry(max_attempts=3, backoff=5.0),
)
tidy_node = wf.python("tidy", tidy)

wf.edge(seed_node, writer_node)
wf.edge(writer_node, tidy_node)

wf.start(seed_node)
wf.output(tidy_node)

workflow = wf.build()

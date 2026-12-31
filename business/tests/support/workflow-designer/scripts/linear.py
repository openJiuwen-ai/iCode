# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from chrys.workflows import NodeContext, Retry, WorkflowBuilder, WorkflowValue


def collect(value: WorkflowValue) -> str:
    if not value.text.strip():
        raise RuntimeError("Nothing to summarise: run this workflow with a non-empty --input.")
    return value.text.strip()


def summarise(value: WorkflowValue, ctx: NodeContext) -> WorkflowValue:
    paragraphs = [block for block in value.text.split("\n\n") if block.strip()]
    ctx.emit(f"summarising {len(value.text)} characters in {len(paragraphs)} paragraph(s)")
    summary = " ".join(block.strip() for block in paragraphs)
    return WorkflowValue(text=summary, data={"paragraphs": len(paragraphs)})


wf = WorkflowBuilder("Brief Summary", description="Collect a brief and summarise it in one pass")

collect_node = wf.python("collect", collect)
summarise_node = wf.python(
    "summarise",
    summarise,
    timeout=45.0,
    retry=Retry(max_attempts=2, backoff=2.5),
)

wf.edge(collect_node, summarise_node)
wf.start(collect_node)
wf.output(summarise_node)

workflow = wf.build()

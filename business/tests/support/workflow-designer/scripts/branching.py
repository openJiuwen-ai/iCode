# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from chrys.workflows import NodeContext, SourceValue, WorkflowBuilder, WorkflowValue


def ingest(value: WorkflowValue) -> WorkflowValue:
    if not value.text.strip():
        raise RuntimeError("Nothing to route: run this workflow with a non-empty --input.")
    lines = [line.strip() for line in value.text.splitlines() if line.strip()]
    return WorkflowValue(text=lines[0], data={"notes": lines[1:]})


def pick(value: WorkflowValue, ctx: NodeContext) -> WorkflowValue:
    ctx.emit("picking a branch")
    return value


def is_trivial(value: WorkflowValue) -> bool:
    return len(value.text) < 20


def is_hot(value: WorkflowValue) -> bool:
    return "hot" in value.text.lower()


def is_cold(value: WorkflowValue) -> bool:
    return "cold" in value.text.lower()


def quick(value: WorkflowValue) -> str:
    return f"quick: {value.text}"


def fast_path(value: WorkflowValue, ctx: NodeContext) -> str:
    ctx.emit("taking the hot path")
    return f"hot: {value.text}"


def slow_path(value: WorkflowValue, ctx: NodeContext) -> str:
    ctx.emit("taking the cold path")
    return f"cold: {value.text}"


def fallback(value: WorkflowValue) -> str:
    return f"everyday: {value.text}"


def merge_results(sources: list[SourceValue]) -> WorkflowValue:
    parts = [f"{source.node_id} -> {source.value.text}" for source in sources]
    return WorkflowValue(text="\n".join(parts), data={"branches": [source.node_id for source in sources]})


def merge(value: WorkflowValue) -> WorkflowValue:
    return value


def render(value: WorkflowValue) -> str:
    return value.text


wf = WorkflowBuilder("Request Router", description="Route a request by condition and merge the branch outputs")

ingest_node = wf.python("ingest", ingest)
pick_node = wf.python("pick", pick)
quick_node = wf.python("quick", quick)
fast_node = wf.python("fast_path", fast_path)
slow_node = wf.python("slow_path", slow_path)
fallback_node = wf.python("fallback", fallback)
merge_node = wf.python("merge", merge)
render_node = wf.python("render", render)

wf.edge(ingest_node, pick_node)
wf.edge(ingest_node, quick_node, when=is_trivial)
wf.switch(pick_node, [(is_hot, fast_node), (is_cold, slow_node)], fallback_node)
wf.join([fast_node, slow_node, quick_node, fallback_node], merge_node, combine=merge_results)
wf.edge(merge_node, render_node)

wf.start(ingest_node)
wf.output(render_node)

workflow = wf.build()

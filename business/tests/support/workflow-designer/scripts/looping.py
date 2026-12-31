# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from chrys.workflows import BuilderScope, NodeContext, WorkflowBuilder, WorkflowValue

MAX_ROUNDS = 3


def prepare(value: WorkflowValue) -> WorkflowValue:
    if not value.text.strip():
        raise RuntimeError("Nothing to draft: run this workflow with a non-empty --input.")
    return WorkflowValue(text=value.text.strip(), data={"round": 0, "draft": ""})


def start_round(value: WorkflowValue, ctx: NodeContext) -> WorkflowValue:
    state = dict(value.data or {})
    state["round"] = int(state.get("round", 0)) + 1
    ctx.emit(f"round {state['round']}")
    return WorkflowValue(text=value.text, data=state)


def work(value: WorkflowValue, ctx: NodeContext) -> WorkflowValue:
    state = dict(value.data or {})
    draft = str(state.get("draft", ""))
    state["draft"] = (draft + " Another sentence is added to the draft.").strip()
    ctx.emit(f"draft is now {len(str(state['draft']))} characters")
    return WorkflowValue(text=value.text, data=state)


def is_ready(value: WorkflowValue) -> bool:
    return len(str((value.data or {}).get("draft", ""))) >= 200


def finish(value: WorkflowValue) -> str:
    return str((value.data or {}).get("draft", value.text))


def is_finished(value: WorkflowValue) -> bool:
    return len(str((value.data or {}).get("draft", ""))) >= 200


def refine_round(scope: BuilderScope) -> tuple:
    entry = scope.python("start_round", start_round)
    work_node = scope.python("work", work)
    exit_node = scope.python("finish", finish)
    scope.edge(entry, work_node)
    scope.edge(work_node, exit_node, when=is_ready)
    return entry, exit_node


def render(value: WorkflowValue) -> str:
    return value.text


wf = WorkflowBuilder("Draft Reviser", description="Revise a draft in a bounded loop until it is long enough")

prepare_node = wf.python("prepare", prepare)
refine_node = wf.loop("refine", refine_round, is_finished, MAX_ROUNDS, on_exhausted="fail")
render_node = wf.python("render", render)

wf.edge(prepare_node, refine_node)
wf.edge(refine_node, render_node)

wf.start(prepare_node)
wf.output(render_node)

workflow = wf.build()

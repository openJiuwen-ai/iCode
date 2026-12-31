# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from typing import Any

from chrys.workflows import Question, Retry, SourceValue, WorkflowBuilder, WorkflowValue

SKIPPED_DIRECTORIES = frozenset({"node_modules", ".git", ".venv"})
LIMITS = (2, 250)
DEFAULTS = {"depth": "quick", "interactive": False}
READ_ONLY_RULES = (
    "Read only: never modify the project."
    " Do not run tests, install anything or write a file."
)
ASK_DEPTH = Question("How deep should the tour go?")


def read_request(value: WorkflowValue) -> str:
    return value.text


def scan_tree(value: WorkflowValue) -> str:
    return value.text


def wants_deep(value: WorkflowValue) -> bool:
    return True


def merge_findings(sources: list[SourceValue]) -> str:
    return "".join(source.value.text for source in sources)


def open_round(value: WorkflowValue) -> str:
    return value.text


def brief(value: WorkflowValue) -> str:
    return value.text


def settled(value: WorkflowValue) -> bool:
    return True


def refine_round(scope) -> tuple:
    entry: Any = scope.python("open_round", open_round)
    prompt: NodeHandle = scope.python("brief", brief)
    scope.chain(entry, prompt)
    return entry, prompt


def deep_scan(value: WorkflowValue) -> str:
    return value.text


def render_tour(value: WorkflowValue) -> str:
    return value.text


wf = WorkflowBuilder("Hand Written", description="A hand-written script whose top level is not in the static subset")

request_node: Any = wf.python("read_request", read_request)
scan_node: NodeHandle = wf.python("scan_tree", scan_tree)
dispatch = wf.python("fan_out", scan_tree)
scanner = wf.agent("deep_scan", profile="QA", instructions_suffix=("Rules: " + READ_ONLY_RULES))
refine: Any = wf.loop("refine", body=refine_round, until=settled, max_iterations=2, on_exhausted="continue")
merged = wf.python("merge_findings", merge_findings)
render_node = wf.python("render_tour", render_tour)

wf.start(request_node)
wf.chain(request_node, scan_node)
wf.switch(scan_node, cases=[(wants_deep, dispatch)], default=refine)
wf.join([dispatch, scanner, refine], merged, combine=merge_findings)
wf.edge(merged, render_node)
wf.output(render_node)

workflow = wf.build()

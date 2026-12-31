# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from chrys.workflows import BuilderScope, WorkflowBuilder


def body(value):
    return "step"


def until(value):
    return True


def outer_body(scope: BuilderScope):
    entry = scope.python("entry", body)
    exit_node = scope.python("exit", body)
    scope.edge(entry, exit_node)
    wf.loop("inner", outer_body, until, 2)
    return entry, exit_node


wf = WorkflowBuilder("Nested Loop")

outer = wf.loop("outer", outer_body, until, 2)

wf.start(outer)
wf.output(outer)

workflow = wf.build()

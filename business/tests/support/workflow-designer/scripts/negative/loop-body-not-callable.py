# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from chrys.workflows import WorkflowBuilder


def node_body(value):
    return "step"


def until(value):
    return True


wf = WorkflowBuilder("Loop Body Not Callable")

some = wf.python("some", node_body)

loop = wf.loop("outer", some, until, 2)

wf.start(loop)
wf.output(loop)

workflow = wf.build()

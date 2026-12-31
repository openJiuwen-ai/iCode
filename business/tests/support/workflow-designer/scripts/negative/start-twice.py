# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from chrys.workflows import WorkflowBuilder


def a_body(value):
    return "a"


def b_body(value):
    return "b"


wf = WorkflowBuilder("Start Twice")

a = wf.python("a", a_body)
b = wf.python("b", b_body)

wf.edge(a, b)
wf.start(a)
wf.start(b)

wf.output(b)

workflow = wf.build()

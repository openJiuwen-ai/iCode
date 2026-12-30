# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from chrys.workflows import WorkflowBuilder


def start_body(value):
    return "start"


def end_body(value):
    return "end"


def orphan_body(value):
    return "orphan"


wf = WorkflowBuilder("Unreachable Node")

alpha = wf.python("alpha", start_body)
beta = wf.python("beta", end_body)
orphan = wf.python("orphan", orphan_body)

wf.edge(alpha, beta)
wf.edge(orphan, beta)

wf.start(alpha)
wf.output(beta)

workflow = wf.build()

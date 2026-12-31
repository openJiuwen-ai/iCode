# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from chrys.workflows import WorkflowBuilder


def alpha_body(value):
    return "alpha"


def beta_body(value):
    return "beta"


wf = WorkflowBuilder("Cycle")

alpha = wf.python("alpha", alpha_body)
beta = wf.python("beta", beta_body)

wf.edge(alpha, beta)
wf.edge(beta, alpha)

wf.start(alpha)
wf.output(beta)

workflow = wf.build()

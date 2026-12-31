# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from chrys.workflows import WorkflowBuilder


def x_body(value):
    return "x"


def y_body(value):
    return "y"


def w_body(value):
    return "w"


def z_body(value):
    return "z"


def combine(sources):
    return "combined"


wf = WorkflowBuilder("Join Target Also Directly Reached")

x = wf.python("x", x_body)
y = wf.python("y", y_body)
w = wf.python("w", w_body)
z = wf.python("z", z_body)

wf.edge(x, y)
wf.edge(x, w)
wf.join([x, y], z, combine=combine)
wf.edge(w, z)

wf.start(x)
wf.output(z)

workflow = wf.build()

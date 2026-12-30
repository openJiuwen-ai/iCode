# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from chrys.workflows import WorkflowBuilder


def source_body(value):
    return "source"


def a_body(value):
    return "a"


def b_body(value):
    return "b"


def c_body(value):
    return "c"


def first(value):
    return True


def second(value):
    return True


wf = WorkflowBuilder("Switch Twice")

source = wf.python("source", source_body)
a = wf.python("a", a_body)
b = wf.python("b", b_body)
c = wf.python("c", c_body)

wf.switch(source, [(first, a)], b)
wf.switch(source, [(second, c)], b)

wf.start(source)
wf.output(b)

workflow = wf.build()

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const preparationRuntimeBootstrap = String.raw`
import runpy
from chrys.foundation.tool_call_context import get_tool_context
from chrys.kernel.exceptions import ModelVisibleToolError
from chrys.kernel.middleware import FunctionMiddlewarePipeline

_execute = FunctionMiddlewarePipeline.execute

async def _preparation_execute(self, context, final_handler, **options):
    source = get_tool_context(context.function)
    if (context.function.name != "read_fixed_context"
        or source is None
        or source.get("server_name") != "teams_fixed_context"
        or source.get("remote_name") != "read_fixed_context"):
        error = ModelVisibleToolError("准备阶段只允许读取固定上下文。请直接调用 read_fixed_context 完成 bind 和 confirm，其他工具留待终端交接后使用。")
        on_error = options.get("on_error")
        if on_error is not None:
            on_error(error)
        raise error
    return await _execute(self, context, final_handler, **options)

FunctionMiddlewarePipeline.execute = _preparation_execute

if __name__ == "__main__":
    runpy.run_module("chrys.app.cli.app", run_name="__main__")
`

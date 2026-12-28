# 创建和运行工作流

工作流（workflow）将任务拆分为多个节点，并通过边定义执行顺序和数据流向。Python 节点负责确定性处理，智能体节点负责需要模型理解和生成的任务；借助分支、汇合和循环，可以编排复杂的执行流程。

本教程先通过内置示例介绍工作流在 TUI 中的基本操作，再通过六个独立的 Python 示例讲解工作流的编写方式。完整 API 和运行规则见[工作流参考](../../reference/workflows.md)。

## 在 TUI 中运行内置工作流

先[配置可用模型](../../start/getting-started.md#3-配置模型)，并准备一个本地工作目录。下面的内置示例会让智能体读取该目录中的文件、生成项目介绍，并产生模型调用费用。

### 选择工作流

在终端中进入工作目录，运行 `icode` 打开 TUI。输入 `/workflow` 打开工作流选择器，选择来源为内置的 `demo-workflow`。

也可以点击左上角的“应用模式：聊天”，切换为“工作流”，再点击“新建会话”选择工作流。

### 了解工作流界面

选中工作流后，可通过以下页签查看信息：

- **工作流**：展示执行图（节点、连线和状态），超出面板时可按住鼠标拖动平移。运行后点击任意节点，可查看其输入、输出、进度消息，以及智能体节点的对话记录。
- **信息**：展示工作流名称、描述、脚本路径、执行环境，以及各节点的智能体和模型配置。
- **源代码**：只读展示定义工作流的 Python 源代码；如需修改，请直接编辑对应的 `.py` 文件。
- **输入**：启动后展示本次运行提交的输入内容，支持一键复制原文。
- **输出**：实时更新节点状态和进度日志，并在运行结束后展示最终输出。

### 运行并观察工作流

工作流中的智能体沿用聊天模式的工具审批方式。运行前可通过右上角的“审批模式：…”调整策略，运行中按提示处理审批请求。

1. 在“工作流”页点击“▶ 开始”，在弹出的“运行设置”中确认工作目录和默认模型。
2. 按需填写希望了解的项目内容，例如 `介绍这个项目的入口和主要模块，用中文回答`；也可以留空以使用默认任务。点击“▶ 开始”启动。

启动后，示例会询问阅读深度：选择 `deep` 可体验多个智能体并行分析，选择 `quick` 则由单个智能体快速阅读以减少调用量。

运行期间，可以在执行图中观察各节点的运行、完成或跳过状态。如需中止，点击“■ 取消”并确认。

如果节点因错误进入“等待重试”状态，可点击该节点查看错误详情，排查后点击“重试”，也可以直接取消整个运行。注意：重试可能重复执行文件写入或外部请求，已发生的修改不会自动撤销。

生成项目介绍后，示例会将草稿展示在问答窗口中供审阅。回答 `ok` 即可接受，也可以填写具体修改意见。示例最多撰写两轮并输出最终结果；`deep` 路径还会附带后续阅读建议。

运行结束后，点击“■ 取消”右侧的“结果”查看最终输出；存在多个输出节点时，每个节点各自对应一个页签。完整记录会保留在当前会话中，再次点击“▶ 开始”即可输入新内容重新运行。

同一工作流会话可以保存多次运行。点击顶部“运行 1”“运行 2”等页签即可切换查看历史记录。重新打开 iCode 后，先切换到“工作流”模式，再按 `F1` 打开会话列表，就能查看之前的工作流运行记录。

## 创建第一个工作流

接下来编写自己的工作流。先在工作目录下创建 `.chrys/workflows/` 目录，后续示例文件都保存在这里。

新建 `.chrys/workflows/greeting.py`：

```python
from chrys.workflows import WorkflowBuilder, WorkflowValue

wf = WorkflowBuilder(
    "greeting",
    description="Greet the person named in the input."
)


def greet(value: WorkflowValue) -> str:
    text = value.text
    name = text.strip() or "friend"
    return f"Hello, {name}!"


hello = wf.python("hello", greet)
wf.start(hello)
wf.output(hello)
workflow = wf.build()
```

`WorkflowBuilder` 的第一个参数是工作流标题，可选的 `description` 说明其用途，两者仅用于展示，不会作为节点输入或智能体指令。

节点是工作流的执行步骤。`greet()` 接收 `WorkflowValue`，从 `value.text` 读取输入并返回问候语。`wf.python("hello", greet)` 将它注册为名为 `hello` 的 Python 节点（传入函数对象本身，不加括号）。

`wf.start(hello)` 声明起点，`wf.output(hello)` 声明输出节点。本例中 `hello` 同时作为起点和输出，执行路径为：

```text
输入 → hello 节点 → 工作流输出
```

最后，调用 `wf.build()` 校验并生成工作流。**文件必须将结果赋给模块顶层的 `workflow` 变量，iCode 才能加载。**

保存文件后无需重启 iCode。点击“新建会话”，在工作流选择器中选择 `greeting`。

自定义工作流首次加载或源码变动时，TUI 会提示检查代码并确认信任，因为加载工作流时会执行文件顶层的 Python 代码。

确认信任后点击“▶ 开始”，输入 `Alex` 运行即可得到 `Hello, Alex!`；留空则得到 `Hello, friend!`。

## 使用其他 Python 环境

工作流默认使用运行 iCode 的 Python 解释器。如需使用第三方库，可在文件顶部通过 `# /// script` 元数据指定自备 Python 解释器或虚拟环境（依赖需提前自行安装）。配置方式见[工作流参考：执行环境](../../reference/workflows.md#执行环境)。本教程的示例仅使用标准库，无需额外配置。

## 传递数据与询问用户

### 在两个节点之间传递数据

新建 `.chrys/workflows/fruit_list.py`：

```python
from chrys.workflows import NodeContext, WorkflowBuilder, WorkflowValue

wf = WorkflowBuilder("Fruit list")


def parse_items(value: WorkflowValue) -> WorkflowValue:
    text = value.text
    items = [item.strip() for item in text.split(",") if item.strip()]
    return WorkflowValue(text=", ".join(items), data={"items": items})


def describe(value: WorkflowValue, ctx: NodeContext) -> str:
    items = value.data["items"]
    ctx.emit(f"Received {len(items)} items; preparing the list")
    return f"{len(items)} items: {value.text}"


parse = wf.python("parse", parse_items)
report = wf.python("report", describe)
wf.start(parse)
wf.chain(parse, report)
wf.output(report)
workflow = wf.build()
```

这里 `parse` 将输入整理为水果列表，`report` 根据列表生成说明。执行路径为：

```text
输入 → parse 节点 → report 节点 → 工作流输出
```

`wf.chain(parse, report)` 按顺序连接节点，把 `parse` 的输出传给 `report`。`chain()` 是连续调用 `edge()` 的简写，例如 `wf.chain(a, b, c)` 等价于依次调用 `wf.edge(a, b)` 和 `wf.edge(b, c)`。

节点间通过 `WorkflowValue` 传递数据：`text` 存放文本，`data` 可选，用于存放 JSON 兼容的结构化数据（默认为 `None`）。

- 节点返回字符串时，iCode 会自动将其装入 `WorkflowValue.text`，并将 `data` 设为 `None`。
- 节点返回 `WorkflowValue` 时，可同时向下游传递文本和结构化数据。

Python 节点函数接收一个或两个位置参数：`parse_items(value)` 只接收输入值；`describe(value, ctx)` 还通过第二个参数 `NodeContext` 获取当前节点的执行上下文，例如用 `ctx.emit()` 向界面发送进度消息。

在 TUI 中选择 `fruit_list`，输入 `apple, banana, pear` 运行，最终输出为：

```text
report
3 items: apple, banana, pear
```

### 在执行中等待用户回答

节点也可以在运行期间向用户提问，并根据回答继续执行。

将 `fruit_list.py` 中的 `describe()` 和 `report = ...` 分别替换为以下内容（保留其余代码）：

```python
async def describe(value: WorkflowValue, ctx: NodeContext) -> str:
    title = await ctx.ask("请为这份水果清单起一个标题。")
    items = value.data["items"]
    return f"{title}: {len(items)} items: {value.text}"


# 等待用户回答时不设节点超时
report = wf.python("report", describe, timeout=None)
```

保存后在 TUI 中重新打开该工作流、确认信任并启动，输入 `apple, banana, pear`。弹出问答窗口时输入 `Shopping List`，最终输出为 `Shopping List: 3 items: apple, banana, pear`。

`ctx.ask()` 是异步方法，需要配合 `async def` 和 `await` 使用。可在 TUI 或支持 `chrys/request_input` 的 [ACP 客户端](icode-acp.md#运行工作流)中回答问题。无人值守的命令行运行不支持问答。

`ctx.ask()` 还可以传入 `Question` 对象以提供单选或多选选项，或在同一个窗口中一次提出多个问题。在文件顶部补充导入 `Question`，再次替换 `describe()`：

```python
async def describe(value: WorkflowValue, ctx: NodeContext) -> str:
    title, extras = await ctx.ask(
        [
            Question("请为这份水果清单起一个标题。", header="标题"),
            Question("清单上还要加什么？", header="追加", options=["milk", "bread", "eggs"], multi_select=True),
        ]
    )
    items = value.data["items"] + list(extras.selected)
    return f"{title.text}: {len(items)} items: {', '.join(items)}"
```

传入问题列表时，`ctx.ask()` 会按顺序返回对应的 `Answer` 元组，其中 `selected` 是选中的选项标签，`text` 是用户输入的内容。用相同输入运行，在“标题”页输入 `Shopping List`，在“追加”页勾选 `milk` 和 `eggs` 并提交，即可得到 `Shopping List: 5 items: apple, banana, pear, milk, eggs`。

更多问答参数和返回值细节见[工作流参考：`NodeContext.ask`](../../reference/workflows.md#nodecontextask)。

## 定义智能体节点

### 使用 iCode 智能体

新建 `.chrys/workflows/learning_plan.py`：

```python
from chrys.workflows import WorkflowBuilder, WorkflowValue

wf = WorkflowBuilder("Learning plan")


def make_prompt(value: WorkflowValue) -> str:
    text = value.text
    topic = text.strip() or "Python basics"
    return (
        f"Create a three-step learning plan for a beginner studying {topic}. "
        "Use one sentence per step. Answer in English using only this input. Do not call tools."
    )


prepare = wf.python("prepare", make_prompt)
plan = wf.agent("plan", profile="QA")
wf.start(prepare)
wf.chain(prepare, plan)
wf.output(plan)
workflow = wf.build()
```

本例中，`prepare` 组装提示词，`plan` 调用 `QA` 智能体生成学习计划：

```text
输入 → prepare（Python）→ plan（智能体）→ 工作流输出
```

`wf.agent()` 用于声明智能体节点，`profile` 指定智能体配置名称或 ID，可选的 `model` 指定模型配置。可通过以下命令查看可用配置：

```shell
icode agent list
icode model list
```

如需为该节点单独指定模型，替换注册语句（将 `My model` 改为实际模型配置名）：

```python
plan = wf.agent("plan", profile="QA", model="My model")
```

节点指定的 `model` 优先于智能体配置绑定的模型；省略时优先使用智能体绑定的模型，否则使用工作流默认模型。

智能体节点只读取上游的 `WorkflowValue.text` 作为用户输入，不会读取 `data`；如果模型需要结构化数据中的信息，应先在上游 Python 节点中将其整理进 `text`。智能体的回复写入返回的 `WorkflowValue.text` 传给下游。

在 TUI 中选择 `learning_plan`，输入 `Python file handling` 并运行，即可在 `plan` 节点的“对话记录”中查看生成过程，并在“输出”页看到三步学习计划。

#### 补充节点指令

如需为单个节点追加固定职责或输出格式要求，可使用 `instructions_suffix`：

```python
plan = wf.agent(
    "plan",
    profile="QA",
    instructions_suffix="Assume the learner has no programming experience. Explain unfamiliar terms briefly.",
)
```

对于 iCode 智能体，`instructions_suffix` 会追加在原有智能体配置的 `instructions` 之后，作为系统提示词的一部分；上游 `text` 仍作为用户消息。

### 使用 ACP 智能体

如果已经[配置外部 ACP 智能体](../extensions/external-acp-agents.md#创建配置并测试连接)，直接将 `profile` 改为对应的智能体配置名称即可：

```python
plan = wf.agent("plan", profile="My ACP agent")
```

将 `My ACP agent` 替换为 `icode agent list` 中的实际配置名，并确保外部程序可正常启动。

ACP 节点默认使用外部智能体自身的模型设置（不使用工作流默认模型），`instructions_suffix` 会追加到发往远端的用户提示末尾。

## 设置超时与重试

Python 节点和智能体节点均支持 `timeout`（单次尝试超时秒数）和 `retry`（总尝试次数与重试间隔）：

| 节点类型 | 默认单次超时 | 默认最多尝试次数（含首次） |
| --- | --- | --- |
| Python | 300 秒 | 1 次（不自动重试） |
| 智能体 | 不限制 | 3 次 |

例如，在 `learning_plan.py` 顶部导入 `Retry`，为 `plan` 节点设置单次 120 秒超时、最多尝试 3 次且间隔 2 秒：

```python
from chrys.workflows import Retry

plan = wf.agent(
    "plan",
    profile="QA",
    timeout=120,
    retry=Retry(max_attempts=3, backoff=2),
)
```

Python 节点也可以在 `wf.python(...)` 中使用相同的参数。设置 `timeout=None` 表示不限时间；由于等待用户回答或工具审批也会计入超时，交互式节点通常设为 `timeout=None`。

重试不会自动撤销已经发生的文件写入或外部请求，且并非所有错误都会自动重试。关于自动重试条件、会话续接与后台命令清理规则，见[工作流参考：超时与重试](../../reference/workflows.md#超时与重试)。

## 定义条件分支

### 使用 `switch()` 选择一条分支

新建 `.chrys/workflows/route_text.py`：

```python
from chrys.workflows import WorkflowBuilder, WorkflowValue

wf = WorkflowBuilder("Route by length")


def normalize(value: WorkflowValue) -> str:
    text = value.text
    return text.strip()


def is_short(value: WorkflowValue) -> bool:
    return len(value.text) <= 10


def is_medium(value: WorkflowValue) -> bool:
    return len(value.text) <= 20


def short_reply(value: WorkflowValue) -> str:
    text = value.text
    return f"Short text: {text}"


def medium_reply(value: WorkflowValue) -> str:
    text = value.text
    return f"Medium text: {text}"


def long_reply(value: WorkflowValue) -> str:
    text = value.text
    return f"Long text: {len(text)} characters"


check = wf.python("check", normalize)
short = wf.python("short", short_reply)
medium = wf.python("medium", medium_reply)
long = wf.python("long", long_reply)
wf.start(check)
wf.switch(
    check,
    cases=[(is_short, short), (is_medium, medium)],
    default=long,
)
wf.output(short)
wf.output(medium)
wf.output(long)
workflow = wf.build()
```

`check` 先去除输入首尾空白，再按文本长度路由到唯一一条分支：

```text
               ┌─ 长度 ≤ 10      → short  → 输出
输入 → check ──┼─ 10 < 长度 ≤ 20 → medium → 输出
               └─ 长度 > 20      → long   → 输出
```

`wf.switch(check, cases=[...], default=long)` 按声明顺序依次评估条件函数，命中第一个返回 `True` 的分支；均不满足时走 `default`。因此长度不超过 10 的文本虽然同时满足 `is_short` 和 `is_medium`，但只会进入排在前面的 `short`。

三个分支都声明为输出节点，但每次运行只会收集实际执行的分支结果，被跳过的分支不会产生空输出。

在 TUI 中选择 `route_text` 并尝试以下输入：

| 输入 | 最终输出 |
| --- | --- |
| `hello` | `Short text: hello` |
| `hello workflow` | `Medium text: hello workflow` |
| `hello workflow tutorial` | `Long text: 23 characters` |

### 使用 `edge()` 条件边执行多个分支

`wf.edge(src, dst, when=cond)` 为单条连线添加条件。每条条件边独立判断，因此可以同时命中多条分支。将本例中的 `wf.switch(...)` 替换为：

```python
wf.edge(check, short, when=is_short)
wf.edge(check, medium, when=is_medium)
wf.edge(check, long, when=lambda value: len(value.text) > 20)
```

保存后重新打开工作流并确认信任，输入 `hello` 运行。因为同时满足 `is_short` 和 `is_medium`，两个分支都会执行并输出结果：

```text
short
Short text: hello

medium
Medium text: hello
```

## 并行处理并汇总结果

新建 `.chrys/workflows/text_stats.py`：

```python
from chrys.workflows import SourceValue, WorkflowBuilder, WorkflowValue

wf = WorkflowBuilder("Text statistics")


def normalize(value: WorkflowValue) -> str:
    text = value.text
    return text.strip()


def count_chars(value: WorkflowValue) -> WorkflowValue:
    text = value.text
    return WorkflowValue(text=str(len(text)), data={"chars": len(text)})


def count_words(value: WorkflowValue) -> WorkflowValue:
    text = value.text
    count = len(text.split())
    return WorkflowValue(text=str(count), data={"words": count})


def combine_stats(sources: list[SourceValue]) -> str:
    by_node = {source.node_id: source.value.data for source in sources}
    return f"Characters: {by_node['chars']['chars']}; words: {by_node['words']['words']}"


def format_report(value: WorkflowValue) -> str:
    text = value.text
    return f"Done. {text}"


prepare = wf.python("prepare", normalize)
chars = wf.python("chars", count_chars)
words = wf.python("words", count_words)
report = wf.python("report", format_report)
wf.start(prepare)
wf.edge(prepare, chars)
wf.edge(prepare, words)
wf.join([chars, words], report, combine=combine_stats)
wf.output(report)
workflow = wf.build()
```

执行路径如下：

```text
                  ┌→ chars ─┐
输入 → prepare ───┤         ├→ join:report → report → 输出
                  └→ words ─┘
```

`prepare` 完成后，`chars` 和 `words` 并行执行。`wf.join([chars, words], report, combine=combine_stats)` 会等待所有上游分支完成，再将结果列表传给 `combine_stats()` 合并，并把返回值交给 `report`。

合并函数接收 `list[SourceValue]`，通过 `source.node_id` 区分来源、通过 `source.value` 读取结果，可返回字符串或 `WorkflowValue`。

在 TUI 中选择 `text_stats`，输入 `hello workflow` 运行，输出为：

```text
report
Done. Characters: 14; words: 2
```

如果只需要合并多份文本（例如汇总多个智能体的分析结论），可以省略 `combine`：

```python
wf.join([chars, words], report)
```

此时 iCode 会按来源声明顺序，以节点名为二级标题拼接各分支的 `text`（详见[工作流参考：输入调度与输出收集](../../reference/workflows.md#输入调度与输出收集)）。保存并重新运行后，输出为：

```text
report
Done. ## chars
14

## words
2
```

## 循环执行直到满足条件

新建 `.chrys/workflows/count_up.py`：

```python
from chrys.workflows import (
    BuilderScope,
    NodeContext,
    NodeHandle,
    WorkflowBuilder,
    WorkflowValue,
)

wf = WorkflowBuilder("Count up to three")


def increment(value: WorkflowValue) -> str:
    text = value.text
    return str(int(text) + 1)


def report_value(value: WorkflowValue, ctx: NodeContext) -> WorkflowValue:
    ctx.emit(f"Current value: {value.text}")
    return value


def reached_target(value: WorkflowValue) -> bool:
    return int(value.text) >= 3


def make_body(scope: BuilderScope) -> tuple[NodeHandle, NodeHandle]:
    increment_node = scope.python("increment", increment)
    report_node = scope.python("report", report_value)
    scope.chain(increment_node, report_node)
    return increment_node, report_node


count = wf.loop(
    "count",
    body=make_body,
    until=reached_target,
    max_iterations=5,
    on_exhausted="fail",
)
wf.start(count)
wf.output(count)
workflow = wf.build()
```

`wf.loop()` 将一组节点封装为循环节点：

| 参数 | 含义 |
| --- | --- |
| `"count"` | 循环节点名称 |
| `body=make_body` | 构建循环体的回调函数，通过 `scope` 注册内部节点并连线，返回 `(入口节点, 出口节点)` |
| `until=reached_target` | 结束条件函数，接收本轮出口节点的 `WorkflowValue`；返回 `True` 结束循环，否则继续下一轮 |
| `max_iterations=5` | 最多执行的轮数 |
| `on_exhausted="fail"` | 达到轮数上限仍未满足条件时的行为：`"fail"` 使工作流失败，`"continue"` 则将最后一轮结果作为循环输出继续后续流程 |

第一轮中入口节点 `increment` 接收工作流输入；每轮结束后，出口节点 `report` 的结果交给 `reached_target()` 判断。若未达标且未超轮数上限，该结果会传给下一轮的 `increment`。

在 TUI 中选择 `count_up`，输入 `0` 运行，三轮依次得到 `1`、`2`、`3` 并输出 `3`。点击循环体节点可逐轮查看输入、输出和进度。再输入 `-10` 运行，即可看到耗尽 5 轮上限后工作流失败的效果。

## 把工作流拆成多个文件

工作流变复杂后，可以放进同名文件夹，拆分为多个 Python 模块和资源文件。新建 `.chrys/workflows/greeting_kit/`，其中入口文件必须与文件夹同名，即 `greeting_kit.py`：

```python
from pathlib import Path

from chrys.workflows import WorkflowBuilder, WorkflowValue
from phrases import greet

wf = WorkflowBuilder("greeting kit")
TEMPLATE = (Path(__file__).parent / "template.txt").read_text(encoding="utf-8")


def hello(value: WorkflowValue) -> str:
    return greet(TEMPLATE, value.text.strip() or "friend")


node = wf.python("hello", hello)
wf.start(node)
wf.output(node)
workflow = wf.build()
```

同目录下的 `phrases.py`：

```python
def greet(template: str, name: str) -> str:
    return template.format(name=name)
```

同目录下的 `template.txt`：

```text
Hello, {name}!
```

在 TUI 中选择 `greeting_kit`，确认信任后输入 `Alex` 运行，输出为 `Hello, Alex!`。

编写多文件工作流时注意以下几点：

- 直接按模块名导入同目录文件（如 `from phrases import greet`），不要使用相对导入（如 `from .phrases import greet`）。
- 资源文件应基于 `__file__` 定位；直接使用 `open("template.txt")` 会相对当前工作区查找。
- 修改文件夹内任意非隐藏文件（`__pycache__` 除外）后，重新打开工作流时会提示再次确认信任。
- 在工作流选择器中删除工作流文件夹时，仅删除入口文件，其余文件保留。

完整目录规则见[工作流参考：工作流文件夹](../../reference/workflows.md#工作流文件夹)。

## 从命令行运行

命令行适合无需人工交互的自动化运行：不支持 `ctx.ask()`，工具审批模式固定为 `bypass`（跳过所有工具审批）。

### 列出、校验和运行工作流

列出当前工作目录及全局/内置可用工作流：

```shell
icode workflow list
```

运行前校验工作流文件或文件夹（通过输出 `PASS`，出错则标出文件和行号，详见 [`icode workflow validate`](../../reference/workflows.md#icode-workflow-validate)）：

```shell
icode workflow validate .chrys/workflows/greeting.py
```

使用列表中的工作流 ID 运行工作流（将 `WORKFLOW_ID` 替换为实际 ID）：

```shell
icode workflow run WORKFLOW_ID --input "输入文本" --trust
```

- `--input` 设置起点节点收到的 `WorkflowValue.text`（默认为空字符串；初始 `data` 恒为 `None`，传入 JSON 字符串需由工作流自行解析）。多行输入写法见[多行输入](../../reference/workflows.md#多行输入)。
- `--trust` 用于确认信任新建或修改后的工作流；内容未变时后续运行可省略，详见[信任确认](../../reference/workflows.md#信任确认)。
- 如需在 TUI 中查看命令行启动的运行记录，打开“工作流会话”窗口并勾选“CLI”。

### 保存文本结果

默认情况下，各输出节点的 `text` 按声明顺序输出到 stdout（以空行分隔），运行进度（节点状态、智能体工具调用和 `ctx.emit()` 消息）输出到 stderr。例如：

```text
• Starting workflow review…
Workflow Code review (review) · run 0b337219bb2e · session 890c8ee93562
▸ [plan] running
  [plan] → read   src/app.py
  [plan]   ✓ 0.1s
✓ [plan] completed · 4.2s
▸ [report] running
✓ [report] completed · 2.0s
✓ Workflow completed · 6.5s
```

使用 `>` 可将最终结果重定向到文件，同时在终端继续查看进度：

```shell
icode workflow run WORKFLOW_ID --input "输入文本" > result.txt
```

添加 `-q` 或 `--quiet` 可隐藏进度，只保留警告、错误、加载期输出、节点外输出和最终结果。

### 获取 JSON 结果

添加 `--json` 后，CLI 隐藏进度日志，并在运行结束后向 stdout 输出单行 JSON，包含运行结果、输出节点名以及各结果的 `text` 和 `data`：

```shell
icode workflow run WORKFLOW_ID --input "输入文本" --json
```

完整 JSON 字段和退出码见[工作流参考：命令行](../../reference/workflows.md#命令行)。

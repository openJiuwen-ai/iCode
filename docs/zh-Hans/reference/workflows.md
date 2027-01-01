# 工作流参考

本页提供工作流开发所需的 Python API、数据与调度规则、执行环境、生命周期 Hooks 以及命令行参考。

## 工作流文件

### 文件定义与校验

工作流通过 `.py` 文件定义。以下是将输入原样返回的最小示例：

```python
from chrys.workflows import WorkflowBuilder, WorkflowValue

wf = WorkflowBuilder("Echo")


def echo(value: WorkflowValue) -> WorkflowValue:
    return value


node = wf.python("echo", echo)  # 注册节点
wf.start(node)                 # 声明唯一的顶层起点
wf.output(node)                # 至少声明一个输出，可以与起点相同
workflow = wf.build()          # 校验并构建，赋给模块顶层的 workflow 变量
```

模块顶层必须定义名为 `workflow` 的变量，其值为 `WorkflowBuilder.build()` 返回的 `Workflow` 对象。构建器变量名（如 `wf`）可自定义，但入口变量名 `workflow` 固定，且不可放在函数内部或 `if __name__ == "__main__":` 块中。

语法错误、顶层代码异常、结构校验失败或缺少有效 `workflow` 对象均会阻止加载。结构校验规则见 [`WorkflowBuilder.build()`](#workflowbuilderbuild)；运行前可用 [`icode workflow validate`](#icode-workflow-validate) 检查工作流。

### 文件发现

原生工作流可以是单个 `.py` 文件，也可以是工作流文件夹（文件夹内包含同名入口文件，如 `code-review/code-review.py`）。工作流 ID 为文件名去掉 `.py` 后的名称或文件夹名，与 `WorkflowBuilder` 标题无关。

iCode 在以下位置查找工作流：

| 位置 | 来源 |
| --- | --- |
| 当前工作目录的 `.chrys/workflows/` | `workdir` |
| iCode 配置目录：Windows 为 `%APPDATA%\chrys\workflows\`；Linux / macOS 为 `~/.chrys/workflows/` | `global` |
| 随 iCode 提供的内置示例 | `builtin` |
| 主工作目录中启用的插件 | `plugin` |

运行[插件工作流](../guides/extensions/plugins.md#分发工作流)时，使用 `icode workflow list` 列出的完整 ID，例如 `acme/review-kit:workflow/check`。它可以与名为 `check` 的原生工作流共存。

存在同名 ID 时，按以下优先级取第一个可读取的工作流：

| 优先级 | 工作流 |
| --- | --- |
| 1 | 工作目录工作流文件夹 |
| 2 | 工作目录 `.py` 文件 |
| 3 | 全局工作流文件夹 |
| 4 | 全局 `.py` 文件 |
| 5 | 内置工作流 |

工作目录工作流仅从当前目录的 `.chrys/workflows/` 查找，不向上级目录搜索。各目录仅扫描直接子项，忽略以 `.` 或 `_` 开头的名称，以及不含同名入口文件的普通文件夹（如 `data/`、`.venv/`）；全局目录保留名称 `sdk` 供 iCode 内部使用。

用户工作流文件及文件夹内容不能是符号链接（或 Windows 目录联接），需通过文件所有权检查，并受大小和文件数上限约束（单文件上限 4 MiB；文件夹上限 1000 项、512 MiB、16 层嵌套，统计排除以 `.` 开头的隐藏项及 `__pycache__`）。无法读取的工作流会被跳过并告警，回退到下一个同 ID 的工作流。

### 工作流文件夹

将工作流放入同名文件夹即可拆分为多个模块和资源文件：

```text
.chrys/workflows/
  code-review/
    code-review.py        # 入口文件：与文件夹同名
    steps.py              # 用 `from steps import ...` 导入
    prompts/summary.md    # 相对 __file__ 读取
```

- 文件夹位于 `sys.path` 最前，直接按模块名导入同级或子目录模块（如 `from steps import check`、`from helpers.git import diff`）。入口文件不属于包，不能使用相对导入（如 `from .steps import check`）。
- 资源文件应相对 `__file__` 读取（例如 `Path(__file__).parent / "prompts" / "summary.md"`）；直接使用 `open("summary.md")` 会相对当前工作区解析。
- 避免将入口文件或模块命名为标准库或第三方包同名文件（如 `json.py`），也不要在其他模块中反过来导入入口文件。
- 将 `review.py` 迁移为 `review/review.py` 会改变路径，需重新确认信任，且原工作流会话无法继续运行它，请新建会话。

### 信任确认

首次加载自定义工作流前需要确认信任：

- **TUI**：选择工作流后弹出“信任工作流”对话框，检查源码与执行环境后点击“信任”。
- **CLI**：在 `icode workflow run` 中传入 `--trust`：

```shell
icode workflow run echo --trust --input "Hello"
```

信任记录会被持久化，后续运行可省略 `--trust`。当工作流源码、构建出的工作流定义或所选 Python 解释器环境发生变化时，需重新确认信任（已安装第三方包的变化不在此列）。单个 `.py` 文件仅校验该文件本身，不校验其导入的其他 Python 文件；工作流文件夹则涵盖所有非隐藏项（不含 `__pycache__`），修改文件夹内文件后请在 TUI 中重新打开工作流并再次确认。

> **警告**：工作流代码以当前系统用户的权限执行。确认信任后的预览会执行模块顶层代码，正式运行时会再次加载。请务必将实际业务逻辑放入节点函数，模块顶层只保留导入、函数定义和工作流构建。

## Python API

`chrys.workflows` 提供以下公开类型：

| 名称 | 用途 |
| --- | --- |
| `WorkflowBuilder` | 创建顶层节点、连线、循环、起点和输出 |
| `BuilderScope` | 在循环体内创建节点和连线 |
| `NodeHandle` | 构建方法返回的节点引用，只读属性 `node_id` 为节点名称 |
| `Workflow` | `build()` 返回的已构建工作流，赋给顶层 `workflow` 变量 |
| `WorkflowValue` | 节点之间传递的文本与结构化数据 |
| `SourceValue` | 汇合函数 `combine` 收到的来源项 |
| `NodeContext` | Python 节点的进度上报与用户问答入口 |
| `Question` | `NodeContext.ask` 的问题定义，支持单选或多选 |
| `Option` | `Question` 的单个选项 |
| `Answer` | 用户对单个 `Question` 的回答 |
| `Retry` | 节点重试次数与间隔配置 |

### `WorkflowBuilder`

创建顶层工作流构建器：

```python
WorkflowBuilder(title: str, *, description: str | None = None)
```

`title` 必须为非空字符串，`description` 可选；两者仅用于展示，不作为节点输入或智能体指令。

`WorkflowBuilder` 继承 `BuilderScope`，可直接调用 [`python()`](#builderscopepython)、[`agent()`](#builderscopeagent)、[`edge()`](#builderscopeedge)、[`chain()`](#builderscopechain)、[`switch()`](#builderscopeswitch) 和 [`join()`](#builderscopejoin)。

#### `WorkflowBuilder.start`

```python
start(node: NodeHandle) -> None
```

声明唯一的顶层起点节点，只能调用一次。`node` 必须是由当前构建器创建的顶层节点引用。

#### `WorkflowBuilder.output`

```python
output(node: NodeHandle) -> None
```

将 `node` 声明为工作流输出节点。可多次调用以收集不同顶层节点的结果，但同一节点不能重复声明。

声明为输出不会中止下游执行，工作流仍会等待其余可执行路径完成。收集顺序与跳过行为见[输入调度与输出收集](#输入调度与输出收集)。

#### `WorkflowBuilder.build`

```python
build() -> Workflow
```

校验并冻结工作流，返回 `Workflow`（每个构建器只能成功调用一次）：

- 必须声明一个起点（`start()`）和至少一个输出（`output()`）。
- 所有顶层节点必须可从起点到达；循环体内的节点必须可从循环体入口到达。
- 不允许重复连线、自连线、跨循环体边界直接连线，也不允许图连线成环（重复执行请使用 `loop()`）。

#### `WorkflowBuilder.loop`

将一组节点封装为循环节点，重复执行直到满足结束条件或达到轮数上限。

```python
loop(name, body, until, max_iterations, on_exhausted="continue") -> NodeHandle
```

| 参数 | 规则 |
| --- | --- |
| `name` | 循环节点名称，全工作流唯一；非空，不能以 `join:` 开头或包含 `->` |
| `body` | 构建循环体的同步函数 `(scope: BuilderScope) -> tuple[NodeHandle, NodeHandle]`，返回该循环体内的 `(entry, exit)` 引用（可为同一节点）；循环体内不能嵌套循环 |
| `until` | 同步结束条件 `(value: WorkflowValue) -> bool`，接收本轮 `exit` 的输出，返回 `True` 结束循环 |
| `max_iterations` | 必填，最多执行轮数（整数，≥ 1） |
| `on_exhausted` | 达到轮数上限仍未满足 `until` 时的行为：`"continue"`（默认，以最后一轮结果继续下游）或 `"fail"`（以 `loop_exhausted` 结束运行） |

**执行规则**：

1. 首轮将循环节点的输入传给 `entry`，后续轮次将上一轮 `exit` 的输出传给 `entry`。
2. 每轮等待循环体完成并取 `exit` 输出；若本轮没有任何分支到达 `exit`，循环报 `loop_no_value` 失败。
3. 将出口值交给 `until` 判断（因此循环至少执行一轮）。返回 `True` 时以此值作为循环输出；返回 `False` 且未超上限则进入下一轮。

### `BuilderScope`

提供节点与连线构建方法。顶层通过 `WorkflowBuilder` 实例调用，循环体内通过 `loop()` 传给 `body` 的 `scope` 调用（无需手动构造）。

**节点命名规则**：全工作流唯一，非空，不能以 `join:` 开头或包含 `->`。

#### `BuilderScope.python`

定义执行 Python 函数的节点：

```python
python(name, fn, *, timeout=300.0, retry=None) -> NodeHandle
```

| 参数 | 含义 |
| --- | --- |
| `name` | 节点名称 |
| `fn` | 同步或异步（`async def`）Python 函数 |
| `timeout` | 单次尝试超时秒数（默认 `300.0`，正数或 `None` 表示不限） |
| `retry` | [`Retry`](#retry) 实例；省略时不自动重试（仅执行 1 次） |

`fn` 接收 1 个或 2 个位置参数：第一个为 [`WorkflowValue`](#workflowvalue)，可选第二个为 [`NodeContext`](#nodecontext)。位置参数不能有默认值，也不能声明 `*args`、`**kwargs` 或必填关键字专用参数。

```python
def transform(value: WorkflowValue) -> str:
    return value.text.strip()


def report(value: WorkflowValue, ctx: NodeContext) -> WorkflowValue:
    ctx.emit("Preparing result")
    return value
```

`fn` 必须返回 `str`（自动包装为 `WorkflowValue(text=..., data=None)`）或 `WorkflowValue`。节点内的相对文件路径以工作流会话的工作目录为基准。

#### `BuilderScope.agent`

定义执行智能体任务的节点：

```python
agent(
    name,
    *,
    profile,
    model=None,
    instructions_suffix=None,
    timeout=None,
    retry=None,
    context_mode="isolated",
) -> NodeHandle
```

| 参数 | 含义 |
| --- | --- |
| `name` | 节点名称 |
| `profile` | 必填，已有智能体配置的 ID、名称或显示名称（推荐使用 `icode agent list` 中的 ID） |
| `model` | 可选，模型配置的 ID 或名称（见 `icode model list`） |
| `instructions_suffix` | 可选字符串，补充当前节点指令 |
| `timeout` | 单次尝试超时秒数（默认不限制，正数或 `None`） |
| `retry` | [`Retry`](#retry) 实例；省略时最多尝试 3 次且间隔为 0 |
| `context_mode` | 循环迭代中的上下文模式：`"isolated"`（默认，每轮独立新上下文）或 `"loop"`（在所属 `loop()` 内跨轮续接对话上下文，仅支持普通 iCode 智能体） |

##### 智能体与模型解析

- `profile` 按以下顺序匹配：ID → 精确名称 → 精确显示名称 → 忽略大小写名称 → 忽略大小写显示名称；未匹配或匹配到多个配置时报错。
- `model` 按以下顺序匹配：ID → 精确名称 → 忽略大小写名称；未匹配或匹配到多个配置时报错。
- 包内工作流优先解析声明的智能体和模型别名。其他节点可通过限定名使用已授权的插件配置。工作流使用其主工作目录中启用的插件。
- 在“运行设置”中选择工作流默认模型。聊天中的工具挂载不会自动带入工作流。运行前请核对工作流绑定。审批裁判解析为插件模型时，工作流会转为人工审批。
- 普通 iCode 智能体的模型优先级为：
  1. `agent()` 的 `model` 参数（指定但不可用时直接报错）。
  2. 智能体配置中绑定的模型（不存在时回退至下一级）。
  3. 工作流默认模型（TUI 在“运行设置”中指定；CLI 使用 `--session` 时沿用会话保存的模型），未设置时回退到 [iCode 默认模型](settings.md#智能体模型与请求)。

##### 输入、输出与循环上下文续接

智能体节点以传入的 `WorkflowValue.text` 作为用户输入，不会自动附带 `WorkflowValue.data`。通常输出为 `WorkflowValue(text=回复文本, data=None)`。若最终回复无正文，则按顺序拼接本次执行中输出的过程文本。连线不会在不同节点之间传递对话历史或工具调用记录。

如果主模型没收到全部子任务报告，工作流默认仍会继续。下游 Python 节点可以用 `(value.data or {}).get("unsent_subagent_reports")` 检查是否有遗漏，再决定是否继续。

默认情况下（`context_mode="isolated"`），节点的每次执行（包括 `loop()` 中的每一轮迭代）都会开启全新独立上下文。在 `loop()` 循环体内的普通 iCode 智能体节点上显式设置 `context_mode="loop"` 后，该节点会在同一次循环内跨轮续接自身对话上下文：

- 仅允许在 `loop()` 循环体内使用（顶层 `wf.agent(..., context_mode="loop")` 会在构建阶段报错），且仅支持普通 iCode 智能体（外部 ACP 智能体配置设置 `context_mode="loop"` 会在 `icode workflow validate` 与运行准入阶段被拒绝）。
- 同一循环内的不同节点彼此隔离，不共享历史；某一轮因分支跳过该节点时，其既有历史保持不变供后续轮次继续续接。
- 启用 `context_mode="loop"` 的节点具备独立完整的跨轮上下文管理能力（`compress_context`、`recall_context`、`list_compressed_contexts`、自动压缩与隔离的归档目录索引）；与其它工作流节点一致，不支持 `todo_write`。
- 每一轮仍按本轮增量切片保存独立的记录归档与用量统计；所属循环结束或运行取消时立即释放该节点的会话资源。

##### 智能体配置生效范围

普通 iCode 智能体节点对配置项的支持如下（字段说明见[智能体配置文件参考](agent-profile.md)）：

| 配置项 | 节点中的行为 |
| --- | --- |
| `instructions` | 使用配置指令，并在末尾追加 `instructions_suffix` |
| `model` | 参与模型选择 |
| `tools.builtins` | 加载内置工具；CLI 运行不提供“询问用户”工具，不支持待办跟踪（`todo_write`） |
| `tools.shell_filter` | 应用 Shell 命令过滤规则 |
| `tools.mcp` | 加载 MCP 工具及范围、渐进披露与结果限制 |
| `extensions` | 加载配置的 Python 扩展及其工具、上下文与钩子 |
| `tools.web_search`、`tools.web_fetch` | 应用网络搜索与网页读取设置 |
| `approval` | 沿用[工具审批规则](../guides/configuration/approval.md) |
| `compaction` | 应用上下文压缩配置 |
| `sub_agents` | 提供统一的 [`sub_agent` 工具](tool-kinds-and-names.md#子智能体工具名称)。每次节点执行独立管理子任务，完成或失败后自动向节点模型汇报。 |
| `skills` | 加载 Skill 并提供 `load_skill` 工具 |
| `memory` | 加载配置的记忆文件或目录 |

##### 外部 ACP 智能体

`profile` 可直接引用已配置的外部 ACP 智能体（包括标记为“仅用作子智能体”的配置）。配置方式见[外部 ACP 智能体](../guides/extensions/external-acp-agents.md)与 [`acp` 配置参考](agent-profile.md#acp)。

ACP 节点的差异如下：

- 省略 `model` 时使用远端默认模型，不使用工作流默认模型。显式指定 `model` 时仅提取其中的 `model_id` 请求远端切换；若远端不支持或拒绝切换，则继续使用远端默认模型。
- `instructions_suffix` 追加到发往外部智能体的用户提示末尾。
- 节点输出由 [`acp.result_mode`](agent-profile.md#acp) 控制（最后一个消息片段或完整记录）。
- 工具由外部智能体自行执行，仅当其通过 ACP 发起权限请求时进入 iCode 审批流程。
- 不支持 `context_mode="loop"`；ACP 节点必须省略 `context_mode` 或保持 `"isolated"`。

#### `BuilderScope.edge`

连接来源节点与目标节点：

```python
edge(src: NodeHandle, dst: NodeHandle, *, when=None) -> None
```

省略 `when` 时无条件传递结果；指定 `when` 时，该同步单参数函数（不能有默认值）接收来源节点的 `WorkflowValue`，返回 `True` 才传递。多条出边的条件独立评估，可同时命中多个目标。条件函数抛出异常会令来源节点失败。`src` 与 `dst` 必须属于同一作用域。

#### `BuilderScope.chain`

```python
chain(*nodes: NodeHandle) -> None
```

按顺序连接至少两个同一作用域内的节点，`chain(a, b, c)` 等价于 `edge(a, b)` 加 `edge(b, c)`。

#### `BuilderScope.switch`

为来源节点按顺序选择唯一一条下游分支：

```python
switch(
    src: NodeHandle,
    cases: Sequence[tuple[Callable[[WorkflowValue], bool], NodeHandle]],
    default: NodeHandle,
) -> None
```

依次评估 `cases` 中的 `(条件函数, 目标节点)`，命中首个返回 `True` 的分支后停止；均不满足则进入必填的 `default` 分支。条件函数为同步单参数函数，抛异常会令来源节点失败。同一来源节点只能定义一个 `switch()`，但可与普通 `edge()` 并存；涉及节点须在同一作用域内。

#### `BuilderScope.join`

汇合多个来源节点的结果并传给目标节点：

```python
join(
    sources: Sequence[NodeHandle],
    dst: NodeHandle,
    *,
    combine=None,
) -> None
```

`sources` 为非空 `NodeHandle` 序列，`join()` 创建名为 `join:<目标名称>` 的汇合节点并连向 `dst`（`dst` 不能再有其他直接入边，所有节点须在同一作用域）。

- 省略 `combine` 时按[默认合并规则](#输入调度与输出收集)处理。
- 指定 `combine` 时，须为同步单参数函数，接收按 `sources` 声明顺序排列的 `list[SourceValue]`（不含被跳过的来源），返回 `str` 或 `WorkflowValue`。只要至少有一个来源提供输入就会调用 `combine`；所有来源均被跳过时，汇合节点与 `dst` 一并跳过。

### `NodeHandle`

```python
class NodeHandle:
    node_id: str  # 只读属性
```

由 `python()`、`agent()` 或 `loop()` 返回的节点引用，请勿手动实例化。

### `Workflow`

```python
class Workflow:
    definition: WorkflowDefinition  # 只读属性
```

由 `WorkflowBuilder.build()` 返回，赋给模块顶层的 `workflow` 变量。

### `WorkflowValue`

```python
class WorkflowValue:
    text: str
    data: dict | list | str | int | float | bool | None = None
```

节点间传递的值。`text` 为必填字符串；`data` 为可选 JSON 兼容数据（支持 `str`、`int`、有限 `float`、`bool`、`None` 以及嵌套 `list` 和字符串键 `dict`，不支持 `set`、`tuple`、`bytes`、`NaN`/无穷大或自定义对象）。

### `SourceValue`

```python
class SourceValue:
    node_id: str
    activation_id: str
    value: WorkflowValue
```

`combine` 函数收到的来源项，包含来源节点名称 `node_id`、该次执行的激活标识 `activation_id`（循环各轮互不相同）及输出的 `WorkflowValue`。

### `NodeContext`

Python 节点的可选第二个位置参数，每次调用（含每轮循环与重试）都会创建全新实例，请勿在其中保存跨调用状态。

#### `NodeContext.emit`

```python
emit(text: str) -> None
```

向 TUI“输出”页或 CLI stderr（文本模式）发送进度消息，不影响节点返回值。

#### `NodeContext.ask`

```python
async ask(prompt: str) -> str
async ask(prompt: Question) -> Answer
async ask(prompt: list[Question] | tuple[Question, ...]) -> tuple[Answer, ...]
```

在异步节点函数中通过 `await ctx.ask(...)` 向用户提问并等待回答：

- 传入非空 `str`：提出开放式问题，返回用户输入文本。
- 传入 [`Question`](#question)：支持单选/多选选项，返回 [`Answer`](#answer)。
- 传入 1–5 个 `Question` 组成的列表或元组：在多标签页对话框中一并提问，按顺序返回 `Answer` 元组（单元素列表同样返回元组）。

非法参数类型引发 `TypeError`，空列表或超过 5 个问题引发 `ValueError`。CLI 不支持用户交互，调用会以 `ask_unavailable` 失败。等待回答的时间计入节点 `timeout`（不沿用智能体提问工具的超时设置）；如需无限等待，注册节点时应设 `timeout=None`。

### `Question`

```python
Question(
    question: str,
    header: str = "",
    options: list[Option | str] | tuple[Option | str, ...] = (),
    multi_select: bool = False,
)
```

- `question`：问题正文（支持 Markdown，不能为空）。
- `header`：多问题时的标签页短标题（最多 64 字符）。
- `options`：最多 8 个选项；传入字符串等价于 `Option(label=...)`。
- `multi_select`：设为 `True` 时允许复选，且至少需提供一个选项。

选项标签会自动去除首尾空白且同一问题内不能重复；非法参数在构造时即抛出 `TypeError` 或 `ValueError`。无论是否提供选项，用户均可自行输入回答或在选择时附带备注。

### `Option`

```python
Option(label: str, description: str = "")
```

- `label`：选项标签（最多 200 字符），返回在 `Answer.selected` 中。
- `description`：标签下方的说明文字（最多 500 字符）。

### `Answer`

```python
class Answer:
    selected: tuple[str, ...] = ()
    text: str = ""
    answered: bool       # 只读属性
    choice: str | None   # 只读属性
```

- `selected`：命中的选项标签（按选项声明顺序排列）。
- `text`：用户输入的自定义回答或附带备注。
- `answered`：仅当用户跳过该问题时为 `False`。
- `choice`：单选时的唯一选中标签（未选为 `None`；多选命中多项时读取会引发 `ValueError`，请改用 `selected`）。

| `selected` | `text` | 含义 |
| --- | --- | --- |
| 非空 | 备注或 `""` | 选中了选项（单选最多一项） |
| `()` | 非空 | 与选项不匹配的自定义回答 |
| `()` | `""` | 用户跳过 |

`Answer` 不能直接作为节点返回值；若要将选择传给下游，建议同时写入 `WorkflowValue.text` 和 `WorkflowValue.data`：

```python
async def pick_areas(value: WorkflowValue, ctx: NodeContext) -> WorkflowValue:
    answer = await ctx.ask(Question("涉及哪些部分？", options=["API", "Storage", "UI"], multi_select=True))
    text = "\n".join(part for part in (", ".join(answer.selected), answer.text) if part)
    return WorkflowValue(text=text, data={"selected": list(answer.selected), "text": answer.text})
```

### `Retry`

```python
Retry(max_attempts: int, backoff: float = 0.0)
```

`max_attempts` 为包含首次执行在内的总尝试次数（≥ 1），`backoff` 为固定重试等待秒数（有限非负数）。

## 数据与调度规则

### 数据与输出限制

工作流适用于传递任务文本和轻量 JSON 数据。返回值若无法序列化或超出以下上限，节点或尝试会直接失败（不会自动截断）：

| 项目 | 上限 |
| --- | --- |
| 单个 `WorkflowValue` 消息 | UTF-8 JSON 最大 16 MiB；最大嵌套深度 64 层；最多 200,000 个值；单个字符串最长 4,194,304 字符 |
| `combine` 汇合输入合计 | 最大 12 MiB |
| `ctx.emit()`（每次尝试） | 任意连续 1 秒内最多 200 条；累计最多 10,000 条；累计最大 8 MiB |
| 标准输出 / 错误（如 `print()`） | Python 节点每次尝试合计保留前 64 KiB（UTF-8），超出部分截断，不影响节点返回值也不会导致失败 |

### 输入调度与输出收集

节点可拥有多条入边，并在所有入边均确定是否传递结果后再执行或跳过。除指定了自定义 `combine` 的汇合节点外，均采用以下默认合并规则：

| 实际收到结果的来源数 | 行为 |
| --- | --- |
| 0 个 | 跳过该节点及其仅依赖它的下游节点 |
| 1 个 | 原样传递该来源的 `WorkflowValue`（保留 `data`） |
| 多个 | 按入边声明顺序以节点名为二级标题拼接 `text`，并将 `data` 设为 `None` |

多来源默认合并格式示例：

```text
## first_node
第一份输出

## second_node
第二份输出
```

就绪分支可并行调度；单次运行最多同时执行 4 个智能体尝试，超出时排队等待。工作流按 `output()` 声明顺序收集已完成且有结果的输出节点，跳过的输出节点不会产生空占位。

### 超时与重试

节点的 `timeout` 限制单次尝试的执行时长（包含等待用户问答或审批的时间），每次重试重新计时。此外，工作流加载固定限时 60 秒，条件表达式（出边、`switch`、`until`）和 `combine` 固定限时 30 秒，均不受 `timeout=None` 影响。

失败后是否自动重试取决于错误类型和 `Retry` 配置：

| 场景 | 自动重试规则 |
| --- | --- |
| Python 节点抛异常或超时 | 未达 `Retry.max_attempts` 时自动重试 |
| 非 ACP 智能体节点遇到临时请求错误（连接中断、限流、请求超时） | 先按聊天模式在当前尝试内重试模型请求；仍失败且未达 `Retry.max_attempts` 时重试节点 |
| 非 ACP 智能体节点达到节点超时 | 未达 `Retry.max_attempts` 时自动重试节点 |
| 非 ACP 智能体节点超出上下文窗口 | 开启上下文压缩时尝试压缩并重发一次；仍失败则不自动重试节点 |
| 外部 ACP 智能体节点断连、无响应、报错或超时 | 未达 `Retry.max_attempts` 时自动重试；启动失败、配置被拒、拒答或空回复不自动重试 |
| 永久性错误（额度耗尽、需登录、条件/合并计算失败、返回值非法或超限、CLI 调用 `ctx.ask()` 等） | 不自动重试 |

重试执行方式如下：

- **非 ACP 智能体节点**：失败或超时重试会接着已有对话继续执行，已完成的工具调用不会重复执行；若中断于模型写回复阶段，则重新生成该回复。节点中转入后台的 Shell 命令会在该次尝试结束时停止，重试不会沿用它们（参见[在后台继续运行的命令](../guides/configuration/tools.md#在后台继续运行的命令)）。
- **外部 ACP 智能体节点**：使用相同输入开启新会话。
- **Python 节点**：重新执行整个节点函数。循环节点在结束条件或出边条件失败时，手动重试仅重算失败的条件，保留已完成轮次。

在 TUI 中，节点耗尽自动重试或遇到不可自动重试的错误后会进入 `awaiting_retry`，用户可查看诊断后手动重试或取消运行；CLI 不支持手动重试，失败即终止整个运行。

> **注意**：重试可能重复执行文件写入或外部请求，请确保关键操作幂等。超时或取消不会撤销已发生的副作用，也不保证立即终止阻塞中的同步 Python 函数。

## 执行环境

工作流默认使用运行 iCode 的 Python 解释器。如需第三方包，可在文件顶部使用 PEP 723 风格的 `# /// script` 元数据指定已有的 Python 3.9+ 虚拟环境或可执行文件：

```python
# /// script
# [tool.chrys]
# python = "../../.venv"
# ///
```

- `python` 填写相对路径时，以工作流文件所在目录为基准（例如工作流文件夹内的 `.venv` 写为 `".venv"`，指向工作区根目录的 `.venv` 写为 `"../../../.venv"`）；也可填绝对路径（如 `"/opt/homebrew/bin/python3.12"`）。iCode 不会在 `PATH` 中搜索命令。
- iCode **不会自动安装依赖**，请提前在所选环境中安装第三方包。`chrys.workflows` 由 iCode 在运行时注入，无需安装。

元数据还支持以下两个可选顶层字段（放在 `[tool.chrys]` 之前）：

| 字段 | 说明 |
| --- | --- |
| `requires-python` | Python 版本约束字符串（如 `">=3.10,<3.13"`）；所选解释器不满足时拒绝加载 |
| `dependencies` | 依赖声明字符串数组；非空时必须同时指定 `[tool.chrys] python`（iCode 不会自动安装或校验已安装版本） |

完整示例：

```python
# /// script
# requires-python = ">=3.10,<3.13"
# dependencies = ["requests"]
# [tool.chrys]
# python = "../../.venv"
# ///
```

## 会话、运行与记录

工作流会话独立于聊天会话，可保存同一工作流在同一工作区中的多次运行。每次运行都会分配新的 `run_id` 并使用本次输入，不自动带入历史对话。

### 会话设置

| 会话与工作流来源 | 工作目录规则 |
| --- | --- |
| 尚未运行的新会话（内置或全局工作流） | 可在“运行设置”中修改工作目录 |
| 尚未运行的新会话（工作目录工作流） | 固定为发现该工作流的工作目录 |
| 已有运行的会话 | 工作目录固定；更换目录或工作流需新建会话 |

包含 iCode 智能体节点时，可在“运行设置”中选择工作流默认模型。工作流会话与聊天模式共用 TUI 当前的审批模式；CLI 运行固定为 `bypass`。

### 运行结果与恢复

重新打开会话可查看历史或发起新运行，但不能从中断的节点续跑。`icode workflow run --json` 的 `outcome` 字段表示运行终态：

| `outcome` | 含义 |
| --- | --- |
| `completed` | 运行完成 |
| `node_failed` | 节点失败 |
| `loop_exhausted` | 循环按 `on_exhausted="fail"` 耗尽轮数 |
| `cancelled` | 运行取消（`reason="deadline_exceeded"` 表示总超时） |
| `worker_lost` | 执行进程异常丢失 |
| `storage_failed` | 运行记录写入失败 |
| `orphaned` | 原进程异常终止，运行未正常收尾 |

取消、重试或再次运行均不会自动回滚文件修改。

### 查看与导出记录

在 TUI 中可通过顶部运行页签切换同一会话的各次运行，查看历史不会执行工作流源码。运行记录保存在[会话目录](../guides/daily-use/sessions.md#查找会话-id-和会话保存位置)下，仅用于回溯与分析导出，不支持续跑。

导出轨迹分析数据（工作流会话支持 JSON 与 Perfetto 格式）：

```shell
icode trajectory export --session <session-id> --format json --out workflow.json
icode trajectory export --session <session-id> --format perfetto --out workflow.perfetto.json
```

## 生命周期 Hooks

工作流支持外部 Hooks（配置格式见[Hooks 参考](hooks.md)）。只有通过源码、环境和智能体配置等启动检查的运行才会触发下表事件；节点执行不会单独触发会话事件。

| 事件 | 触发时机 | 额外字段 |
| --- | --- | --- |
| `session_start` | 新建工作流会话首次运行时（早于 `workflow_run_start`） | 无 |
| `session_restored` | 已保存的工作流会话在本次进程中首次发起新运行时（早于 `workflow_run_start`） | `restored_session_id` |
| `session_end` | 本次进程中运行过的工作流会话被删除、iCode 正常退出或 CLI 运行结束时 | 无 |
| `workflow_run_start` | 每次运行通过启动检查后、执行节点前 | `run_id`、`input_text` |
| `workflow_run_end` | 每次运行收尾并确定终态后（含失败与取消） | `run_id`、`outcome`、`reason` |

同一会话在单次 iCode 进程内仅首次运行触发 `session_start` 或 `session_restored`；每次运行各触发一次 `workflow_run_start` 和 `workflow_run_end`（节点重试不重复触发）。所有事件均携带 `session_kind: "workflow"`、`workflow_id`、`session_id`、`cwd` 以及空字符串 `profile`（通用字段见[Hooks 基础字段](hooks.md#基础字段)）。

`workflow_run_start` 和 `workflow_run_end` 仅用于通知与记录：即使配置为阻塞模式，iCode 也会忽略其返回的 `action: block`，`on_error: block` 按警告处理。

## 命令行

### `icode workflow list`

按[文件发现](#文件发现)规则列出可用工作流，不执行工作流代码（直接运行 `icode workflow` 效果相同）：

```shell
icode workflow list [--json]
```

文本模式输出 `ID`、`Source`、`Title` 和 `Path`（未知标题显示为 `-`，标题取自已保存的信任记录）。`--json` 模式输出包含 `workflows` 数组的对象，每项含 `id`、`source`（`builtin`/`global`/`workdir`/`plugin`）、`layout`（`file`/`package`）、`title` 与 `path`。跳过文件的告警写入 stderr。

### `icode workflow validate`

在运行前检查并加载工作流，逐项定位错误文件、行号与修复建议：

```shell
icode workflow validate <path> [--json]
```

`<path>` 为相对当前目录的 `.py` 文件或[工作流文件夹](#工作流文件夹)（不必位于发现目录下）。校验会执行模块顶层代码，但不运行任何节点也不调用模型，也不会记录信任确认。

检查按以下顺序执行，并在首个失败阶段停止：

| 阶段 | 检查内容 | 常见诊断代码 |
| --- | --- | --- |
| `resolve` | 路径存在、非符号链接、名称合法、文件夹含同名入口文件 | `path_not_found`、`path_is_link`、`path_not_workflow`、`name_ignored`、`name_reserved`、`entry_missing`、`shadowed`（警告） |
| `read` | 文件可读、入口文件为 UTF-8 编码、未超出体积与文件数限制 | `source_too_large`、`package_too_large`、`source_unreadable`、`package_unreadable`、`package_link`、`source_not_utf8` |
| `metadata` | `# /// script` 块语法与字段有效 | `metadata_invalid` |
| `environment` | 所选 Python 解释器存在且可启动 | `environment_invalid` |
| `load` | 编译通过、顶层代码无异常、存在 `build()` 生成的 `workflow` | `syntax_error`、`load_error`、`sdk_validation_error`、`missing_workflow`、`load_timeout` |
| `graph` | 图结构有效，提示潜在风险 | `manifest_invalid`、`loop_exit_all_conditional`（警告） |
| `bindings` | 各智能体节点的配置与模型在本机可用 | `agent_profile_missing`、`model_unresolvable` |

#### 文本报告

问题按 `文件:行:列: error: 消息 [代码]` 格式展示，并附带源码定位、`note:` 调用链和 `help:` 建议。通过时输出一行摘要（如 `PASS code-review (package) · 1 node · 0 edges`），警告不会导致校验失败。

```text
./.chrys/workflows/code-review/steps.py:2:10: error: NameError: name 'summarise' is not defined [load_error]
    2 | PROMPT = summarise("diff")
      |          ^~~~~~~~~
  note: imported from ./.chrys/workflows/code-review/code-review.py:3
captured output (load):
  | loading steps
FAIL code-review (package): 1 error
```

#### JSON 报告

`--json` 向 stdout 输出一个 JSON 对象，包含以下主要字段：

| 字段 | 类型与含义 |
| --- | --- |
| `version` | 整数：报告格式版本（当前为 `1`） |
| `status` | 字符串：`pass` 或 `fail` |
| `target` | 对象：包含 `path`、`layout`（`file`/`package`）、`workflow_id`、`entry`、`package_dir`、`source_digest`、`files` |
| `stages` | 对象数组：各阶段的 `name` 与 `status`（`pass`/`fail`/`skipped`） |
| `diagnostics` | 对象数组：问题列表，每项含 `severity`、`code`、`stage`、`message`、`file`、`line`、`column`、`end_line`、`end_column`、`node`、`source_line`、`notes`、`hint`、`traceback` |
| `diagnostics_truncated` | 布尔值：是否因数量上限省略了部分加载问题 |
| `sites_truncated` | 布尔值：节点过多未能全部记录声明位置（图结构或绑定诊断可能缺少行号） |
| `workflow` | 对象或 `null`：加载成功时含 `title`、`node_count`、`edge_count`、`outputs` |
| `output` | 对象：加载期间捕获的 `text` 及是否截断（`truncated`） |

#### 退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 通过（可能含警告） |
| `1` | 校验失败 |
| `2` | 参数解析错误 |
| `130` | 捕获到键盘中断 |

### `icode workflow run`

运行指定工作流并输出结果。

#### 参数

```shell
icode workflow run <workflow-id> [--input TEXT] [-s SESSION] [--trust] [--confirm-bindings DIGEST] [--timeout SECONDS] [--json] [-q]
```

| 参数 | 说明 |
| --- | --- |
| `<workflow-id>` | 工作流 ID，可通过 `icode workflow list` 查看 |
| `--input TEXT` | 传给起点的 `WorkflowValue.text`，默认为空字符串（见[多行输入](#多行输入)） |
| `-s` / `--session` | 在已有工作流会话中发起新运行（不续跑旧运行）；`<workflow-id>` 须与会话绑定的工作流一致 |
| `--trust` | 信任当前自定义源码与环境（内置工作流无需传入） |
| `--confirm-bindings DIGEST` | 确认此次工作流使用的插件绑定。先用 `--trust` 查看组件和摘要。插件仍需启用并获授权 |
| `--timeout SECONDS` | 运行总超时秒数（有限正数），默认不限；超时后取消运行 |
| `--json` | 以单行 JSON 输出运行结果 |
| `-q` / `--quiet` | 隐藏 stderr 进度日志，保留警告、错误、加载期输出、节点外输出和最终结果 |
| `-h` / `--help` | 显示帮助 |

#### 多行输入

bash 和 zsh 中使用 `$'...'` 并以 `\n` 表示换行：

```shell
icode workflow run demo-workflow --input $'interactive: false\ndepth: deep\nhow are errors handled?'
```

PowerShell 中在双引号内使用 `` `n `` 表示换行（PowerShell 不识别 `$'...'`）：

```powershell
icode workflow run demo-workflow --input "interactive: false`ndepth: deep`nhow are errors handled?"
```

#### 文本输出

默认文本模式将各输出节点的 `text` 按声明顺序写入 stdout（以空行分隔），将节点状态、智能体工具调用、`ctx.emit()` 消息、循环迭代和运行诊断写入 stderr。`--quiet` 隐藏进度，但保留警告、错误、加载期输出、节点外输出与最终结果。

#### JSON 输出

`--json` 模式不向 stderr 输出运行进度，并将错误（及启动时已有的警告）以 JSON 对象写入 stderr。已有运行结果时，向 stdout 输出一个单行 JSON 对象：

| 字段 | 类型与含义 |
| --- | --- |
| `session_id` | 字符串或 `null`：会话 ID |
| `run_id` | 字符串：本次运行 ID |
| `outcome` | 字符串：运行终态，见[运行结果与恢复](#运行结果与恢复) |
| `reason` | 字符串：原因代码，无原因时为 `""` |
| `node_id` | 字符串：相关失败节点 ID，无则为空 |
| `error` | 字符串：错误描述，无错误时为 `""` |
| `duration` | 数值：总耗时秒数 |
| `diagnostics` | 对象或 `null`：加载期与节点外诊断，不包含节点内部 `print()`；可包含可选的 `load`（`text`、`truncated`）、`native`（`text`、`dropped_bytes`）与 `error`（采集或读取诊断失败时附带，`error` 可与 `load` 同时出现并省略 `native`） |
| `outputs` | 对象数组：按声明顺序排列的最终输出，无结果时为空数组 |

`outputs` 数组每项的结构如下：

| 字段 | 类型与含义 |
| --- | --- |
| `node_id` | 字符串：输出节点 ID |
| `activation_id` | 字符串：产生该输出的节点激活标识 |
| `text` | 字符串：`WorkflowValue.text` |
| `data` | JSON 值：`WorkflowValue.data`（结构由工作流自定义，或为 `null`） |

#### 节点诊断

节点内 `print()` 等写入标准输出/错误的内容不会输出到 CLI stderr，也不包含在结果 JSON 的 `diagnostics` 中，而是保存在[会话目录](../guides/daily-use/sessions.md#查找会话-id-和会话保存位置)的 `workflows/<run_id>/nodes/` 下的诊断 JSON 文件中（捕获文本位于 `phases[].stdout.text`）。在 TUI 中也可直接在节点详情的“输出”页签查看。

#### 错误处理与退出码

文本与 JSON 模式共用以下退出码。失败或取消时，文本模式向 stderr 输出错误文本，JSON 模式向 stderr 输出错误 JSON；参数解析错误在两种模式下均以文本输出到 stderr。

若失败发生在生成运行结果之前（如工作流不存在或尚未确认信任），stdout 为空；若失败前已产生运行结果，stdout 仍可能包含输出。脚本应始终根据退出码判断成败。

| 退出码 | 含义 |
| --- | --- |
| `0` | 运行完成 |
| `1` | 运行失败、被拒绝或取消 |
| `2` | 参数解析错误 |
| `124` | 工作流运行超时 |
| `130` | 捕获到键盘中断 |

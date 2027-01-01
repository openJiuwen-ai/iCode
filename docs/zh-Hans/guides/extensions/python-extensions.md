# Python 扩展

Python 扩展是用 Python 模块为智能体补充自定义能力的方式，各组件均以 `async def` 函数定义：

- **工具**：供模型调用。模型可见其名称、说明和参数；调用时 iCode 执行对应函数并将返回值传回模型。
- **上下文**：每轮开始前自动收集上下文并注入对话（如当前分支对应的工单号），参阅[每轮为智能体提供上下文](#每轮为智能体提供上下文)。
- **工具钩子**：拦截智能体发起的每次工具调用，可在执行前拒绝或修改参数，或在执行后修改返回给模型的结果，参阅[检查或修改工具调用](#检查或修改工具调用)。

扩展直接在 iCode 进程内以当前用户权限运行，可读写你拥有权限的全部资源，并可见传递给工具的参数；带工具钩子的扩展还会看到所有工具调用及其结果。请像对待普通 Python 包一样，只安装可信来源的扩展。

在 TUI 和 `icode run` 中，Brief 默认跟随当前会话的模型。若要固定使用某个模型，请在 Brief 扩展数据目录的 `maintenance-profile.txt` 中填写本地模型配置 ID，然后重启 iCode。删除该文件并重启即可恢复自动跟随。无法确认配置时，Brief 会暂停模型请求，保留本地记录和查询功能。

如果安装了 Brief 扩展，调用 `review_brief()` 时，评审模型会收到原始任务、后续修订、拆分后的需求、Claim 和本次会话改动文件的当前内容片段。模型以你的原文为准，沿需求适用的代码路径核对实际结果。每项需求是否满足由评审模型判断。引用便于追溯，缺失或无效的引用不会改变结论。只有任务明确要求验证时，才把验证作为验收条件。对仍有缺口的条目，查看 `why` 了解原因，查看 `check` 了解下一步建议。

同一条 Shell 命令先改文件再运行检查时，Brief 会分开记录能识别的写入和检查结果。若代码可能已变更，复核时会由模型重新判断受影响的需求。命令退出码本身不决定复核结论。

Brief 将快捷指令展开的内容与用户原话分开。无法读取部分改动文件时，评审模型会收到对应的证据编号。测试输出只有通过数量时，详情可列出相关测试文件。仅凭数量无法确认具体通过了哪些用例。Claim 被替换后，仍可查询相关的历史失败记录。

默认情况下，Brief 会更新 Claim，跳过单独对比需求与 Claim 的模型请求。调用 `review_brief()` 时，模型会评估需求是否达标。开启 `auto_update_requirement_status` 后，实时维护也会执行这项对比。相关依据更新后，Brief 会将需求交给模型重新评估。查看状态时，可以同时看到上次结论和待复核的条目。

Brief 的维护模型根据实际输出、适用范围和后续改动判断一条 Claim 是否已被另一条取代。引用无效的替换会跳过并记录原因，不会触发额外重试或阻止评审。替换本身不代表需求已满足，也不会让旧测试结果重新有效。

安装或更新 Brief 快捷指令后，直接输入 `/brief 哪些需求还没完成？` 即可查询，也可以保留 `check`。查询会显示当前 Brief 中未关闭的需求和约束数量，以及与问题相关的记录。查询不会修改任务或发起新的评审。

`review_ready` 表示评审已生成。请查看 `open_items` 了解剩余工作。仅有 Claim 维护警告时，无需重复评审。

## 扩展、MCP 服务器和 Skills

| 方案 | 适用场景 |
| --- | --- |
| Python 扩展 | 只需几个本机运行的 Python 函数（例如读取 `pyproject.toml` 版本号，或用个人令牌查询问题跟踪系统）。 |
| [MCP 服务器](./mcp.md) | 已有现成的 MCP 服务器、采用其他语言编写，或需要跨多个应用复用。 |
| [Skill](./skills.md) | 智能体需要按任务查阅的操作说明、参考文件或脚本，而非带参数调用的结构化工具。 |

## 快速上手

1. 将以下内容保存为 `~/.chrys/extensions/hello.py`（Windows 为 `%APPDATA%\chrys\extensions\hello.py`）：

   ```python
   """Greetings for trying out extensions."""

   from typing import Annotated

   from chrys.extensions import Extension

   extension = Extension()


   @extension.tool(requires_approval=False)
   async def hello_greet(name: Annotated[str, "Who to greet"]) -> str:
       """Greet someone by name."""
       return f"Hello, {name}!"
   ```

2. 启动 iCode，输入 `/agents tools`，在“本地扩展工具”下勾选 `hello` 并点击“保存”。
3. 对智能体说：“用 hello_greet 向小明问好。”对话中会显示该工具调用及其参数和返回值。

较大的扩展可以拆分为多模块目录，参阅[安装扩展](#安装扩展)。

## 安装扩展

“本地扩展工具”列出通过以下两种方式安装的 Python 扩展。iCode 不会自动加载工作目录中的扩展。

- **文件或目录**：复制到配置目录的 `extensions/` 下（macOS/Linux 为 `~/.chrys/extensions/`，Windows 为 `%APPDATA%\chrys\extensions\`）。既可以是单文件 `<扩展 ID>.py`，也可以是包含 `__init__.py` 的目录 `<扩展 ID>/`（参阅[将扩展拆分为多个文件](#将扩展拆分为多个文件)）：

  ```text
  extensions/
  ├── hello.py             # 扩展 "hello"
  └── tracker/             # 扩展 "tracker"
      ├── __init__.py
      └── client.py
  ```

  以 `_` 或 `.` 开头的名称会被忽略。此方式安装的扩展只能导入自身模块及 iCode 运行环境中已有的依赖。

- **Python 包**：将已发布的包安装到 iCode 的运行环境中。使用 uv 安装 iCode 时，通过 `--with` 附加扩展包：

  ```bash
  uv tool install iCode-TUI --with icode-pyproject
  ```

  uv 只保留最近一次命令指定的 `--with` 包，因此每次需列出所有使用的扩展。以包安装时会自动安装扩展的第三方依赖；离线安装包不支持附加额外包，请改用文件方式。

扩展 ID 即文件名、目录名或包入口点名称，仅限小写字母、数字和 `_`，必须以字母开头，且不能与内置工具类别（如 `shell`、`todo`、`sleep`）重名。如果两处安装了相同 ID 的扩展，两份均不会加载，请删除其一。

## 为智能体启用扩展

通过 `icode plugin install` 安装的扩展请在 [F2 → 插件](./using-plugins.md) 中启用。

1. 输入 `/agents tools` 打开当前智能体的“工具”标签页（可在左侧列表切换其他智能体）。
2. 在“本地扩展工具”下勾选需要启用的扩展（重复安装的扩展无法勾选）。
3. 点击“保存”。

该设置对应智能体配置顶层的 `extensions` 列表（参阅 [extensions](../../reference/agent-profile.md#extensions)）。尚未安装的扩展也会保留在配置中，方便先配置后安装。每个智能体独立配置，子智能体和工作流节点仅使用自身配置中列出的扩展。

iCode 仅在首次启动使用某扩展的智能体时导入代码，在“工具”标签页中列出扩展不会执行其代码。修改扩展后请重启 iCode。

如果加载失败，智能体会在不含该扩展的情况下启动并给出警告。输入 `/runtime` 打开“工具”标签页，可查看各扩展实际加载的工具、上下文、工具钩子及加载失败的扩展（参阅[排查问题](#排查问题)）。

## 审批扩展中的工具

即使智能体审批的 `default` 为 `auto`，扩展工具默认仍会请求审批，除非作者通过 `requires_approval=False` 显式标记为只读安全工具。智能体配置中的审批规则优先级更高。扩展工具的工具类别为 `extension.<扩展 ID>`，例如：

```yaml
approval:
  overrides:
    extension.tracker: auto
    extension.tracker.tracker_create_issue: require
```

上述规则使 `tracker` 扩展下的工具自动放行，仅 `tracker_create_issue` 需先审批。Hooks 同样可用 `match.tool_kind: extension.tracker` 匹配扩展工具，参阅[配置审批模式](../configuration/approval.md)和[工具类别和名称](../../reference/tool-kinds-and-names.md#扩展中的工具名称)。

> `icode run` 不请求审批，包括扩展工具在内的所有工具都会直接运行，参阅[使用 icode run 执行无界面任务](../running/icode-run.md)。

## 编写扩展

在模块中创建名为 `extension` 的 `Extension` 实例，用 `@extension.tool` 注册异步工具函数。下面的 `pyproject.py` 示例读取项目的 `pyproject.toml` 版本号：

```python
"""Read details from the project's pyproject.toml."""

import tomllib
from typing import Annotated

from chrys.extensions import Extension, ToolContext, ToolError

extension = Extension()


@extension.tool(requires_approval=False)
async def pyproject_version(
    ctx: ToolContext,
    path: Annotated[str, "Path to pyproject.toml, relative to the working directory"] = "pyproject.toml",
) -> str:
    """Read the project's version from pyproject.toml."""
    try:
        data = tomllib.loads((ctx.cwd / path).read_text(encoding="utf-8"))
        return data["project"]["version"]
    except (OSError, tomllib.TOMLDecodeError, KeyError) as exc:
        raise ToolError("pyproject.toml is missing or names no project version.", code="no_version") from exc
```

模块文档字符串的第一行会作为扩展说明显示在“工具”标签页中。`@extension.tool` 可直接使用默认参数，也支持以下配置项：

- **名称**：默认取函数名，或通过 `@extension.tool(name="...")` 指定。限字母、数字、`_` 和 `-`，最多 64 个字符，不能与内置工具、子智能体、MCP 工具或同一智能体的其他扩展工具重名。建议以扩展 ID 作为前缀。
- **说明**：默认取函数文档字符串，或通过 `@extension.tool(description="...")` 指定，供模型判断何时调用。
- **参数**：每个参数都必须标注类型，可用 `Annotated[类型, "说明"]` 补充参数说明。支持 `str`、`int`、`float`、`bool`、`None`、`Any`、`Literal[...]`、`list[...]`、`dict[str, ...]`、联合类型（如 `str | None`）及 `TypedDict`；带默认值的为可选参数。不支持 `*args`、`**kwargs` 和仅限位置参数。
- **上下文**：声明一个类型为 `ToolContext` 的参数（名称任意）即可获取运行上下文，该参数对模型不可见。
- **返回值**：可返回字符串、`None` 或可 JSON 序列化的值（如 `dict`、`list`），其他类型（如日期）请先转为字符串。结果默认超过 8,000 token 时截断并将完整内容写入会话目录；可用 `@extension.tool(max_result_tokens=...)` 调整上限（`0` 表示不单独限制），全局上限 [`tools.result.ceiling_tokens`](../../reference/settings.md)（默认 64,000 token）仍生效。
- **错误**：抛出 `ToolError("message", code="...")` 将错误原因反馈给模型（`code` 会记录在会话日志中）。其他未捕获异常只会向模型返回通用失败提示，避免泄露路径、地址或令牌。
- **审批**：默认需要审批；仅对不修改外部状态的只读工具设置 `@extension.tool(requires_approval=False)`，使其遵循智能体的常规审批策略。

导入扩展时会校验上述规则：非 `async def`、缺少或不支持的参数类型、工具重名等都会导致加载失败并给出警告。

### 避免阻塞 iCode

- 工具运行在 iCode 的主事件循环中，耗时的文件 I/O、同步网络请求或重计算会卡住界面，请用 `await asyncio.to_thread(...)` 放到工作线程运行。
- 模型可能并行发起多个工具调用；若涉及共享状态（如写入同一文件），请用 `asyncio.Lock` 保护。
- 用户中断任务时，iCode 会取消运行中的调用并抛出 `asyncio.CancelledError`，请让该异常继续传播并在 `finally` 中完成清理。

### 工具上下文

| `ToolContext` 字段 | 说明 |
| --- | --- |
| `cwd` | 当前[工作目录](../daily-use/workspaces.md)，用于解析相对路径 |
| `workspace_dirs` | 主工作目录及所有附加工作目录 |
| `agent_name` | 调用工具的智能体配置名称 |
| `caller_name` | 主智能体配置名称、子智能体注册的工具名（如 `Explore`）或工作流节点 ID |
| `invocation_type` | 调用类型：扩展回调中为 `turn`、`sub_agent` 或 `workflow_node`，调用外为 `None` |
| `invocation_id` | 当前主智能体轮次、单次子智能体调用或工作流节点激活的唯一 ID，调用外为 `None` |
| `session_id` | 当前会话 ID，无会话时为 `None` |
| `data_dir` | 跨会话持久化的扩展数据目录（配置目录下的 `extension-data/<扩展 ID>`） |
| `runtime` | 未声明运行实例时为 `None`，否则为当前作用域的共享实例 |
| `session_data_dir` | 当前会话专用的扩展数据目录（无会话目录时为 `None`）；复刻会话时会一并复制，建议保存相对路径 |

例如，智能体配置 `Researcher` 被注册为子智能体 `Explore` 时，回调会读到 `agent_name="Researcher"` 和 `caller_name="Explore"`；并行发起的两次 `Explore` 调用具有相同的 `caller_name` 和 `invocation_type`，但 `invocation_id` 各不相同，可用来区分并发调用的独立状态。

`data_dir` 和 `session_data_dir` 会在首次访问时自动创建（仅当前用户可读）。`ToolContext` 仅在当次调用期间有效，请勿跨调用缓存。

### 在调用间共享资源

需要复用浏览器、连接或缓存时，声明一个异步工厂。宿主在首次收集轮首说明前调用工厂。工具和轮首说明通过 `ctx.runtime` 访问实例，工具钩子通过 `call.context.runtime` 访问。工厂执行时该字段为 `None`。

```python
class Cache:
    def __init__(self):
        self.items = {}

    async def aclose(self):
        self.items.clear()


@extension.runtime(timeout=10)
async def open_cache(ctx: ToolContext) -> Cache:
    return Cache()
```

主智能体在同一会话的当前构建内跨轮复用实例。每次子智能体调用各有独立实例。工作流节点按 `context_mode` 区分生命周期：默认的 `isolated` 模式在每次节点激活时创建独立实例，接着已保留的工作重试时复用实例，从头重跑时会关闭旧实例并创建新实例，观察者会收到 `restart` 历史事件；`loop` 模式让同一节点在同一次循环内跨轮复用同一个扩展实例，从头重试或整轮回滚时不会创建新实例、也不会发送 `restart`，而是恢复宿主维护的会话历史、清除本轮新增的 spill 记录（共享配额下已被全局 FIFO 淘汰的旧记录无法恢复），并通过 `on_history_change` 通知观察者哪些本轮事件已撤销；宿主不会自动回滚扩展实例的内部状态或外部副作用，扩展需根据撤销通知自行清理并保留先前已提交轮次的数据。并行工具可能同时读写实例，扩展需自行协调。

宿主在退出作用域时调用 `await instance.aclose()`。创建和关闭分别计时，默认各 10 秒。工厂在返回前失败或被取消时，应自行清理已申请的资源。创建失败会停用本次作用域中的整个扩展并告警。若扩展声明了工具钩子，宿主会终止本次调用。

需要存档时，在实例上实现同步的 `snapshot() -> bytes`，直接返回已准备好的数据，最多 1 MiB。会话重开、分叉或回滚后，工厂通过 `ctx.snapshot` 读取对应历史版本的数据，收到 `None` 时从头建立状态。连接句柄和 `session_data_dir` 下的文件不会自动回滚。

### 观察执行过程

每个装饰器接收一个异步函数，参数为只读事件。用 `event.context.runtime` 维护状态，用 `event.event_id` 去重。`history_version` 是不透明的版本标识。单次回调默认限时 2 秒，可用 `timeout=` 调整。每一步的回调共享 5 秒执行预算，失败时记录警告。

| 装饰器 | 事件 | 可见信息 |
| --- | --- | --- |
| `on_user_input` | `UserInput` | 接纳的文本、来源、是否轮中追加、命令展开前的用户原文 |
| `after_model` | `ModelReply` | 完整正文、可见推理和摘要、工具提议及是否被裁掉、宿主补写的内容 |
| `on_tool_result` | `ObservedResult` | `call` 中的提议和执行 ID、最终文本、状态、截断与扣留标记、已知退出码 |
| `on_history_change` | `HistoryChange` | 失效的事件 ID 或原事件序列的重置通知 |

`call.arguments` 和 `executed_arguments` 都是 JSON 文本。未观察到实际执行时，后者为空，包括被拒绝和由服务商托管的调用。并行工具按完成顺序通知。重置后以工厂收到的状态为起点处理新事件。

停止运行时，宿主会在剩余回调预算内完成已接纳输入、模型回复、工具结果和历史失效通知的投递。模型回复先于对应的服务商托管工具结果送达。尚未派发的本地工具会报告 `interrupted`，执行参数为空。

重试会保留原输入。如果开启新一轮时移除了未获回答的输入，或者 `context_mode="loop"` 的工作流节点在从头重试、整轮回滚时撤销了本轮事件，`on_history_change` 会在 `invalidated_ids` 中列出对应的事件 ID（`reason` 为 `"withdraw"` 或 `"retry"`，且 `reset=False`）。宿主只负责发送撤销通知，不会自动还原扩展实例内存或外部资源；扩展应根据 `invalidated_ids` 自行清理已撤销事件对应的实例内部状态与外部副作用，同时保留先前已提交轮次的数据；即使在恢复会话时收到通知，也应一并清理。

必需的工具钩子初始化失败时，宿主会保留上次有效的扩展快照。下次成功激活时，`on_history_change` 会通知扩展这段时间内撤回的输入和回复。重试时，`on_user_input` 会先补发仍在历史中且未通知过的输入，再发送新的补充说明。

### 在下一次模型请求前更新上下文

`before_model` 在本轮追加输入已接纳、工具批次已结束后读取压缩前的只读消息。它也会在首次请求和收尾请求前运行。以下示例按工具输出约定保留最近的失败信息，无需额外调用模型。

```python
from chrys.extensions import ContextUpdate, Extension, ModelRequest, withdraw

extension = Extension()

@extension.before_model
async def track_tests(request: ModelRequest):
    for message in reversed(request.messages):
        for result in reversed(message.results):
            if result.text.startswith("FAILED "):
                return ContextUpdate("tests", result.text[:500], "Tests failed")
            if result.text == "All tests passed":
                return withdraw("tests")
```

`request.messages` 提供消息来源、正文、工具提议和结果，可按 `execution_id` 关联。内部提醒和宿主生成的压缩摘要不会进入快照。审批修改覆盖历史中的原始提议后，快照用 `call.replay_arguments` 提供保存的 JSON，`call.arguments` 为 `None`。需要原始提议时，在 `after_model` 中记录。`incremental` 表示本次只发送增量。需要跟踪完整状态时，在 `on_tool_result` 中更新 `request.context.runtime` 对应的实例。

返回单个更新、列表或元组。返回 `None` 保留原目标，`withdraw(key)` 显式撤回。key 在扩展内独立，限 1–64 个英文字母、数字、点、下划线或连字符。每条正文最多 4,000 token，空间不足时可能延后投递。`request.states` 只列出本扩展的目标版本、正文、当前可见版本和确认状态。相同输入的透明重试复用本次采集结果。

可选的 `display` 最多 160 个可打印字符。新版本送达后，聊天界面显示这一行，省略时静默。TUI 会在子智能体的提示前标明其名称。无头事件 `InvocationContextUpdate` 和 ACP 通知 `chrys/context_update` 包含来源、key、版本、动作和展示文案，均不携带正文。重放已投递的版本不会重复通知。

### 查看本次请求中的目录、提醒和摘要

在 `before_model` 中读 `request.visible_context`，无需解析提示词。视图反映本次压缩前的候选输入，包含同一轮工具调用之间已经生效的摘要。即使 `request.messages` 只有增量，视图也包含已确认的远端前缀。后续压缩可能改变最终发送的内容。

```python
from chrys.extensions import Extension, ModelRequest, ContextUpdate, withdraw

extension = Extension()

@extension.before_model
async def remind(request: ModelRequest):
    view = request.visible_context
    if view.has_catalog("skills") is True:
        return withdraw("skill_hint")
    if view.has_catalog("skills") is False and view.has_compacted_history is True:
        return ContextUpdate("skill_hint", "需要时请重新查看可用技能。")
```

`view.items` 按首次出现的顺序列出不同的只读条目，省略内部正文。

- `Catalog(name)` 表示输入中出现了 `skills` 或 `mcp` 目录。只要旧目录正文仍可见，即使宿主随后发了撤回通知，查询仍返回 `True`。工具是否可用需另行判断。
- `view.hook_notices` 中的 `HookNotice(notice_id)` 对应实际呈现的 Hook 提醒。重试和历史回放保留 ID。同轮合并的相同提醒共用一个 ID，后续轮次重新注入有新 ID。
- `view.summaries` 中的 `HistorySummary(kind)` 区分历史折叠 `history_fold`、工具组摘要 `tool_group` 和进度记录 `progress_note`。前两种会使 `has_compacted_history` 为真。

目录和压缩历史查询在确认存在时返回 `True`，确认缺失时返回 `False`。若 `view.complete` 为假，可查看 `view.incomplete_reason`。远端前缀未知时（`unknown_prefix`），未找到的项返回 `None`。旧提醒缺少来源时（`legacy_reminders`），只有 Hook 提醒列表可能不完整。插话在保存和恢复后保留已知来源，仅凭旧记录的文本匹配无法确认用户身份。

折叠可能暂时隐藏提醒。历史编辑删除最后一条承载它的输入时，`on_history_change` 的 `event.removed_hook_notices` 会列出该提醒。如果插件在 `before_model` 中看到了提醒，但请求在宿主记录正文前中止，直接重试仍可沿用该提醒。用新问题结束旧轮次或恢复会话时，如果保留的输入（包括已折叠的输入）都没有记录这条提醒的正文，宿主会在下次 `before_model` 前通知插件撤回它。收到 `event.reset` 时清空本地记录。

### 调用当前模型

工具、轮首说明、工具钩子和观察回调可以直接 `await ctx.model.complete(...)`。仅发送显式提供的 `user`、`assistant` 文本。辅助请求不携带会话历史、主提示或工具，也不会触发扩展回调。可通过 `ctx.model.info` 读取提供商、模型 ID、上下文和输出上限。没有可用模型时 `ctx.model` 为 `None`。不要保存句柄或交给后台任务。

```python
from chrys.extensions import Extension, ModelMessage, ToolContext, ToolError

extension = Extension()

@extension.tool
async def summarize(ctx: ToolContext, text: str) -> str:
    if ctx.model is None:
        raise ToolError("No local model is configured.")
    result = await ctx.model.complete(
        [ModelMessage("user", "Summarize this text in one sentence.\n" + text)],
        max_output_tokens=512,
        timeout=10,
    )
    return result.text
```

结果包含 `text`、`truncated` 和 `usage`（未报告时为空）。请求失败、超时、超出预算或模型尝试调用工具时抛出 `ModelError`。宿主按扩展和调用来源统计已报告用量，包括被丢弃的回复。按来源查看用量时，这些请求归入「扩展」，不会改变主会话的上下文用量读数。

每次主轮次、子智能体调用或工作流节点调用内，各扩展共享 2 个并发名额、8 次请求和 65,536 token 的预算（估算输入加预留输出）。单次最多 128 条消息，输出上限取模型配置与 4,096 的较小值，超时最多 30 秒。外层回调的时限仍有效，较长的推理请放在显式工具里。

### 示例：搜索团队的问题跟踪系统

下面的 `tracker.py` 从环境变量读取令牌，在工作线程中请求 Web API，并将常见错误转换为模型可理解的 `ToolError`（使用时替换为实际接口与字段）：

```python
"""Search issues in the team's issue tracker."""

import asyncio
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Annotated, Literal

from chrys.extensions import Extension, ToolError

extension = Extension()

API = "https://tracker.example.com/api"


def _get(path: str) -> dict:
    token = os.environ.get("TRACKER_TOKEN")
    if not token:
        raise ToolError("TRACKER_TOKEN is not set; set it before starting iCode.", code="missing_token")
    request = urllib.request.Request(API + path, headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return json.load(response)
    except urllib.error.HTTPError as exc:
        raise ToolError(f"The tracker answered HTTP {exc.code}.", code="http_error") from exc
    except OSError as exc:
        raise ToolError("The tracker cannot be reached.", code="unreachable") from exc


@extension.tool(requires_approval=False)
async def tracker_search(
    query: Annotated[str, "Words to look for in issue titles"],
    status: Annotated[Literal["open", "closed", "any"], "Which issues to include"] = "open",
) -> list[dict[str, str]]:
    """Search the team's issue tracker; returns each matching issue's id, title, and status."""
    data = await asyncio.to_thread(_get, "/issues?" + urllib.parse.urlencode({"q": query, "status": status}))
    return [{"id": i["id"], "title": i["title"], "status": i["status"]} for i in data["issues"]]
```

### 每轮为智能体提供上下文

用 `@extension.context` 注册异步函数，可在每轮开始前自动收集上下文（如当前分支对应的工单或值班服务）。函数接收 `TurnContext`，返回字符串，无需注入上下文时返回 `None`：

```python
"""Tell the agent which ticket the current branch is for."""

import asyncio
import re
import subprocess

from chrys.extensions import Extension, TurnContext

extension = Extension()


def _current_branch(cwd) -> str:
    result = subprocess.run(
        ["git", "branch", "--show-current"],
        cwd=cwd,
        capture_output=True,
        text=True,
        stdin=subprocess.DEVNULL,  # never read iCode's own input
    )
    return result.stdout.strip()


@extension.context
async def ticket(ctx: TurnContext) -> str | None:
    """Name the ticket in a branch such as ABC-123-fix-login."""
    branch = await asyncio.to_thread(_current_branch, ctx.cwd)
    match = re.match(r"[A-Z]+-\d+", branch)
    if match is None:
        return None
    return f"The current branch {branch} is for ticket {match[0]}. Mention the ticket in commit messages."
```

- **触发时机**：每轮开始前（用户发送消息、子智能体接收任务或工作流节点启动智能体时）并发执行所有上下文函数，等待全部完成后进入本轮；请保持快速返回，阻塞操作放到 `await asyncio.to_thread(...)`。
- **可用字段**：`ctx.prompt` 为本轮输入（用户消息、子智能体任务或节点提示词），其余字段与 [`ToolContext`](#工具上下文) 相同。
- **注入与更新**：返回的文本随本轮消息提供给模型，仅在内容变化时更新；返回 `None` 或空白字符串（或禁用该扩展）会清除先前的上下文。超过 4,000 token 会被截断。
- **名称**：默认取函数名，或通过 `@extension.context(name="...")` 指定（限字母、数字、`_`、`-`，最多 64 字符，扩展内唯一）。会话记录按名称追踪上下文，重命名相当于新建一项。
- **失败处理**：抛出异常、超时（默认 10 秒，可用 `@extension.context(timeout=...)` 调整）或返回非字符串时，本轮跳过该上下文（等同返回 `None`），首次失败时显示警告。

### 检查或修改工具调用

工具钩子会拦截当前智能体发起的所有工具调用（包括内置工具、MCP 工具、子智能体和扩展工具；子智能体自身发起的调用只经过其自身配置启用的扩展钩子）。用 `@extension.before_tool` 在调用前检查或改写参数，用 `@extension.after_tool` 在调用后修改返回给模型的内容：

```python
"""Keep .env files unchanged and tokens out of tool results."""

import re
from pathlib import PurePath

from chrys.extensions import Extension, ToolCall, ToolError, ToolResult

extension = Extension()

TOKEN = re.compile(r"ghp_[A-Za-z0-9]{36}")


@extension.before_tool
async def protect_env(call: ToolCall) -> None:
    if call.kind == "filesystem.write" and PurePath(call.arguments.get("path", "")).name == ".env":
        raise ToolError("Changing .env files is not allowed; ask the user to change them.")


@extension.after_tool
async def hide_tokens(call: ToolCall, result: ToolResult) -> str | None:
    if TOKEN.search(result.text):
        return TOKEN.sub("[token removed]", result.text)
    return None
```

- **调用前（`before_tool`）**：接收 `ToolCall`，包含 `name`、[`kind`](../../reference/tool-kinds-and-names.md)、`arguments`（JSON 值字典）、`call_id` 以及带扩展目录的 `context`。抛出 `ToolError` 可拒绝调用（模型收到对应错误信息）；返回完整参数字典可替换本次调用参数；返回 `None` 保持不变。后续的 [Hooks](./hooks.md) 和审批流程看到的都是钩子修改后的参数；如果用户在审批时修改了参数，`before_tool` 会针对修改后的参数再次运行。
- **调用后（`after_tool`）**接收 `ToolCall` 和 `ToolResult`（含 `text`、`failed`、`rejected`、`duration_ms`、`image_count`）。返回 `None` 保持原样，返回非空字符串替换正文并保留附件。返回 `""` 可同时扣留正文和附件，也能扣留工具抛出的异常。非空改写不能覆盖抛出的异常，也不能覆盖图片无效时要求先核对执行状态的提示。扩展和 MCP 工具返回长结果时，只有审查后保留原文，iCode 才会将全文保存到文件。
- **执行顺序**：按智能体启用扩展的顺序及各扩展内声明的顺序依次执行，后一个钩子看到前一个钩子修改后的结果。Python 扩展工具钩子先于 `hooks.yaml` 中的钩子运行。
- **失败处理**：`before_tool` 抛出 `ToolError` 以外的异常、超时（默认 10 秒，可通过 `timeout=...` 设置）或返回非字典时会拒绝该调用；`after_tool` 出错、超时或返回非字符串时会隐去原始结果并向模型返回提示。具体异常不会暴露给模型，TUI 下会记入配置目录的 `logs/debug.log`。
- **不经过钩子的调用**：模型服务商自带的服务端工具（如服务端网页搜索）、参数校验未通过的调用，以及[外部 ACP 智能体](./external-acp-agents.md)的工具调用。

同一回复中的多个工具调用可能并发执行，对应钩子也会并发运行。

### 将扩展拆分为多个文件

将扩展放入目录 `<扩展 ID>/` 中，在 `__init__.py` 里定义 `extension` 并使用相对导入引用同目录模块（`__init__.py` 文档字符串首行作为扩展说明）：

```python
# tracker/client.py
def search_issues(query: str) -> list[dict[str, str]]:
    ...  # the request to the tracker, as in the example above
```

```python
# tracker/__init__.py
"""Search issues in the team's issue tracker."""

import asyncio
from typing import Annotated

from chrys.extensions import Extension

from .client import search_issues

extension = Extension()


@extension.tool(requires_approval=False)
async def tracker_search(query: Annotated[str, "Words to look for in issue titles"]) -> list[dict[str, str]]:
    """Search the team's issue tracker; returns each matching issue's id, title, and status."""
    return await asyncio.to_thread(search_issues, query)
```

该目录不在 Python 全局导入路径中，必须使用相对导入（如 `from .client import ...`），不能写 `import client`。

### 测试扩展

工具、上下文和钩子都是普通异步函数，可在开发环境中安装 `iCode-TUI` 后直接用测试上下文编写单元测试：

```python
import asyncio

from chrys.extensions import ToolContext

from icode_pyproject import pyproject_version


def test_reads_the_version(tmp_path):
    (tmp_path / "pyproject.toml").write_text('[project]\nname = "demo"\nversion = "1.2.0"\n', encoding="utf-8")
    ctx = ToolContext.for_testing(tmp_path)
    assert asyncio.run(pyproject_version(ctx)) == "1.2.0"
```

`ToolContext.for_testing(cwd, data_dir=..., session_data_dir=..., agent_name=..., session_id=..., caller_name=..., invocation_type=..., invocation_id=...)` 仅提供显式传入的目录（未传 `data_dir` 时访问会报错，未传 `session_data_dir` 时为 `None`）。

上下文可用 `TurnContext.for_testing(tmp_path, prompt="...")` 测试，工具钩子可直接构造 `ToolCall` 和 `ToolResult` 调用：

```python
import asyncio

import pytest
from chrys.extensions import ToolCall, ToolContext, ToolError

from icode_guard import protect_env


def test_refuses_to_change_env_files(tmp_path):
    call = ToolCall(
        name="write_file",
        kind="filesystem.write",
        call_id="call-1",
        arguments={"path": ".env", "content": "KEY=1"},
        context=ToolContext.for_testing(tmp_path),
    )
    with pytest.raises(ToolError):
        asyncio.run(protect_env(call))
```

### 将扩展发布为包

在 `pyproject.toml` 的 `chrys.extensions` 入口点组中注册扩展（键为扩展 ID，值为模块与 `extension` 属性路径）：

```toml
[project]
name = "icode-pyproject"
version = "0.1.0"
description = "Read details from the project's pyproject.toml"
requires-python = ">=3.14"
dependencies = []

[project.entry-points."chrys.extensions"]
pyproject = "icode_pyproject:extension"

[build-system]
requires = ["hatchling"]
build-backend = "hatchling.build"

[dependency-groups]
dev = ["iCode-TUI", "pytest"]
```

- “工具”标签页显示包的 `description`。
- iCode 要求 Python 3.14 及以上。只需将扩展自身的第三方依赖写入 `dependencies`，不要把 `iCode-TUI` 列入运行依赖，放到 `dev` 开发依赖即可。
- 使用 `uv sync` 在本地安装开发依赖并运行测试，使用 `uv build` 构建发布包到 `dist/`。安装到 iCode 运行环境后，扩展就会出现在“工具”标签页中。

## 排查问题

| 现象 | 检查项 |
| --- | --- |
| “工具”标签页中看不到扩展 | 确认文件位于配置目录的 `extensions/`（而非工作目录），以 `.py` 结尾或是含 `__init__.py` 的目录，且不以 `_` 或 `.` 开头；若以包安装，确认装在 iCode 所在的运行环境中。 |
| “扩展”下显示已跳过 | 扩展 ID 不符合命名规则或与内置工具类别重名，重命名文件或目录即可。 |
| 警告智能体启动时未包含该扩展 | 按警告提示检查：未安装、重复安装、导入报错，或工具名与其他工具冲突。 |
| 工具调用返回通用失败提示 | 工具抛出了 `ToolError` 以外的异常。在 TUI 中可查看配置目录的 `logs/debug.log`；需告知模型的错误请改为抛出 `ToolError`。 |
| 警告缺少某个上下文 | 上下文函数抛出异常、超时或返回了非字符串，本轮已跳过该上下文。 |
| `before_tool` 钩子导致调用被拦截 | 钩子抛出了 `ToolError` 以外的异常、超时或未返回参数字典；TUI 中可在 `logs/debug.log` 查看详细错误。 |
| `after_tool` 钩子扣留了结果 | 检查钩子是否返回了 `""`、抛出异常、超时或返回了无效值。TUI 会在配置目录的 `logs/debug.log` 中记录钩子错误。 |
| 修改代码后未生效 | 重启 iCode，运行期间每个扩展只导入一次。 |

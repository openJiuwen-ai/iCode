# Hooks 配置参考

钩子（Hooks）让 iCode 在指定事件发生时自动运行本地脚本或命令。本页列出完整的配置字段、默认值、事件负载、结果文件协议及 CLI 命令。初次上手建议先阅读[配置和编写 Hooks](../guides/extensions/hooks.md)。

> **安全提示**
>
> 钩子以当前用户权限运行，不经过工具审批。开启进程沙箱后，钩子命令也受其文件访问限制。启用工作目录自带的钩子前，请先审查其配置与脚本内容。
>
> 钩子可能接收对话内容、工具参数与结果；若向外发送数据，请注意脱敏。

## 配置文件位置

iCode 分别从全局配置目录和当前工作目录各加载最多一个配置文件：

| 范围 | macOS / Linux | Windows |
| --- | --- | --- |
| 全局 | `~/.chrys/hooks/hooks.yaml` | `%APPDATA%\chrys\hooks\hooks.yaml` |
| 工作目录 | `<working-directory>/.chrys/hooks/hooks.yaml` | `<working-directory>\.chrys\hooks\hooks.yaml` |

两处均支持 `hooks.yaml`、`hooks.yml` 或 `hooks.json`；同一目录存在多个文件时，按此顺序仅加载第一个。建议使用 UTF-8 编码。工作目录配置仅查找 `<working-directory>/.chrys/hooks/`，不扫描父目录或子目录。

## 加载配置文件

工作目录钩子默认关闭。如需开启，在 TUI 按 **F10** 打开“设置 → 安全管控 → 工作目录信任”，勾选“加载工作目录钩子”（`workdir.hooks_enabled`）。全局钩子始终加载。

修改配置文件后不会实时生效，需在空闲时执行 `/reload`、切换会话或重启 iCode；仅修改钩子脚本内容无需重载，下次触发即生效。在 TUI 输入 `/runtime` 的“钩子”标签页可查看已加载的钩子；在终端可用 [`icode hook list`](#icode-hook-list) 查看加载列表，用 [`icode hook validate`](#icode-hook-validate) 校验配置。

## 配置文件结构

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `version` | 整数 | `1` | 配置格式版本（目前仅支持 `1`）。 |
| `settings` | 对象 | 各字段默认值 | 当前文件内所有钩子共用的并发、退出等待与重试设置。 |
| `hooks` | 列表 | `[]` | 钩子条目列表。 |

### 全局设置

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `shutdown_grace_seconds` | 有限数值（>= `0`） | `5.0` | 会话结束（`session_end`）时等待异步钩子完成的最长秒数，超时取消。 |
| `max_parallel_hooks` | 整数（>= `1`） | `4` | 同时运行的钩子上限（`detach: true` 的钩子不受限制）。 |
| `outbox_retry_age_seconds` | 有限数值（>= `0`） | `60.0` | 仅用于 `delivery: durable`。启动时重试未完成任务前需等待的最少秒数（自上次开始执行或创建时起算）。 |
| `outbox_max_retries` | 整数（>= `0`） | `3` | 仅用于 `delivery: durable`。单个任务最多启动次数（含首次）；`1` 不重试，`0` 将未启动任务直接记为失败。 |

同时存在工作目录和全局配置时，`settings` 按字段合并：工作目录 > 全局 > 默认值。

### 定义钩子

`hooks` 列表中每项定义一个钩子：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `id` | 字符串 | 必填 | 钩子标识（去除首尾空白后 1–512 字符，不可含换行或制表符，含空格或特殊字符时加引号）。同文件内不可重复；工作目录与全局文件可同名，两者都会运行。 |
| `event` | 字符串 | 必填 | 触发事件，见[事件](#事件)。 |
| `run` | 对象 | 必填 | 要执行的脚本、命令或 Shell 片段，见[运行配置](#运行配置)。 |
| `execution` | 对象 | 见[执行方式](#执行方式) | 等待模式、超时与失败策略。 |
| `match` | 对象 | 无筛选 | 筛选触发该钩子的智能体或工具调用，见[匹配条件](#匹配条件)。 |
| `enabled` | 布尔值 | `true` | 设为 `false` 可停用该钩子。 |
| `description` | 字符串 | `""` | 备注说明，不影响运行。 |

## 事件

所有事件均包含[基础字段](#基础字段)，部分事件附带下述额外字段。

### 会话事件

| 事件 | 触发时机 | 额外字段 |
| --- | --- | --- |
| `session_start` | 智能体就绪后（启动、新建会话或撤回至会话起点时触发；切换智能体或模型不触发）。 | 无 |
| `session_restored` | 已保存的会话恢复后（启动即恢复时可能与 `session_start` 同时触发）。 | `restored_session_id`：恢复的会话 ID |
| `session_end` | 会话结束时（退出、切换/新建/清空会话或撤回至起点）。 | 无 |

### 轮次事件

| 事件 | 触发时机 | 额外字段 |
| --- | --- | --- |
| `before_turn` | 一轮开始前（从提交请求到智能体停止生成和调用工具为一轮）。 | `turn`：从 `1` 起的轮次号<br>`user_text`：本轮用户文本<br>`is_retry`：是否为重试同一轮 |
| `after_turn` | 一轮结束后（含正常完成、中断和失败）。 | `turn`：轮次号<br>`status`：`ok`、`interrupted` 或 `failed`<br>`failed`：布尔值，失败或中断均为 `true`<br>`usage`：token 用量（见下） |

### 用户操作事件

| 事件 | 触发时机 | 额外字段 |
| --- | --- | --- |
| `user_prompt_submit` | 提交主对话新消息、运行中补充消息或 `/btw` 顺便问时。 | `text`：提交的文本（顺便问不含 `/btw` 前缀）<br>`injected`：`true` 表示运行中向主轮次发送的补充消息；`false` 表示新主轮次消息或顺便问<br>`side_question`：顺便问为 `true`，主对话消息省略（按 `false` 处理）<br>`side_question_follow_up`：顺便问追问轮为 `true`，新顺便问省略（按 `false` 处理）<br>`usage`：token 用量（见下）<br>`system_prompt`：包含系统指令和当前加载的静态配置记忆正文（不含自动记忆 `MEMORY.md` 索引正文），不附加旧记忆。模型通过会话中的系统提醒接收记忆。没有加载智能体时为空。`/btw` 使用独立提示，追问时会包含适用的上下文裁剪说明 |
| `user_interrupt` | 用户中断当前轮后。 | 无 |

判断消息是否开启主对话新轮次时，请同时检查 `not payload.get("injected", False)` 和 `not payload.get("side_question", False)`。顺便问不触发 `before_turn` / `after_turn`；仅输入 `/btw` 查看已有顺便问也不触发 `user_prompt_submit`。

`after_turn` 和 `user_prompt_submit` 的 `usage` 字段提供 iCode 记录的 token 用量。其中，`input_tokens` 和 `total_tokens` 通常为服务商上报值，当服务商省略上下文窗口用量时回退为本地估算值；`output_tokens` 和所有会话累计值始终反映服务商上报数据。判断上下文预算时请直接使用这些字段，无需在钩子中重新分词估算。

| 字段 | 含义 |
| --- | --- |
| `input_tokens`、`output_tokens`、`total_tokens` | 最近一次已完成模型调用的用量（尚未完成调用时为 `0`）。 |
| `cache_hit_tokens` | 最近一次调用的缓存命中 token 数；该次调用未上报缓存信息时为 `null`。 |
| `total_session_tokens`、`total_session_input_tokens`、`total_session_output_tokens` | 当前会话的累计用量。 |
| `total_session_cache_hit_tokens` | 当前会话的累计缓存命中 token 数；服务商首次上报前为 `null`，之后保持已有累计值。 |

### 工具事件

`tool` 和 `result` 结构见[工具事件字段](#工具事件字段)。

| 事件 | 触发时机 | 额外字段 |
| --- | --- | --- |
| `before_tool_call` | 工具进入审批和执行前（人工审批中修改参数后会以新参数再次触发）。 | `tool`：工具名、类别、调用 ID 与参数<br>`origin`：调用来源（见下） |
| `after_tool_call` | 工具调用返回、审批拒绝或被 `before_tool_call` 钩子拒绝后。 | `tool`、`origin`、`result` |
| `tool_error` | 工具调用抛出异常后（同一调用先触发 `after_tool_call`，再触发 `tool_error`）。 | `tool`、`origin`、`result`（`result.error` 为 `true`） |

`origin` 描述发起调用的上下文，包含 `kind`（`turn`、`sub_agent` 或 `workflow_node`）、`session_id`、`invocation_id`、`attempt` 及递归指向上层的 `parent`（顶层或无绑定时为 `null`）。并发子智能体可读写同一状态文件，需要按子智能体隔离状态时请使用 `origin.invocation_id` 而非 `session_id`。

### 审批事件

审批事件仅覆盖 iCode 自身处理的工具审批，不含外部 ACP 智能体转发的审批。结构见[审批事件字段](#审批事件字段)。

| 事件 | 触发时机 | 额外字段 |
| --- | --- | --- |
| `approval_requested` | 工具审批进入人工等待时。 | `request_id`、`caller_name`、`tool` |
| `approval_resolved` | 人工批准或拒绝后、继续执行前（等待被中断时不触发）。 | 同上，另含 `approved` |

自动审批模式（`auto`）下仅在仍需人工决定时触发。审批事件仅供观察，不能通过结果文件修改审批决定。

### 子智能体事件

| 事件 | 触发时机 | 额外字段 |
| --- | --- | --- |
| `sub_agent_start` | 子智能体调用开始时。 | `sub_agent`：`name`、`tool_name`、`invocation_id`、`parent_call_id`、`parent_provider_call_id` |
| `sub_agent_end` | 子智能体调用结束时。 | `sub_agent`（同上）、`status`（`ok`/`failed`/`cancelled`）、`result_summary`（最长 500 字符） |

### 上下文压缩事件

| 事件 | 触发时机 | 额外字段 |
| --- | --- | --- |
| `pre_compact` | 上下文即将压缩时。 | `trigger`（见下表）、`usage_pct`（压缩前占比，`1` 为 100%）、`tokens_before`（压缩前 token 数）、`sub_agent`（仅子智能体压缩时提供，含 `name` 和 `tool_name`） |

| `trigger` | 含义 |
| --- | --- |
| `phase1` | 缩减较早的工具结果 |
| `phase2` | 移除较早的工具调用及结果 |
| `phase3` | 用摘要替换较早的已完成轮次 |
| `phase4` | 生成当前任务续接信息（Last Words）并缩减本轮内容 |

### 工作流事件

| 事件 | 触发时机 | 额外字段 |
| --- | --- | --- |
| `workflow_run_start` | 工作流通过启动检查后、执行节点前。 | `run_id`、`input_text` |
| `workflow_run_end` | 工作流结束后（含失败和取消）。 | `run_id`、`outcome`、`reason` |

仅在工作流会话中触发，仅供通知与记录（`action: block` 无效）。详见[生命周期 Hooks](./workflows.md#生命周期-hooks)。

### 阻塞式钩子的影响

仅以下事件会应用阻塞式钩子写入结果文件的操作决定：

| 事件 | 可执行的操作 |
| --- | --- |
| `user_prompt_submit` | 拒绝消息、[请你确认](#请你确认)或添加系统提醒。被拒主对话消息留在输入框中（运行中提交不影响主任务继续）；被拒顺便问在卡片中显示原因，系统提醒仅作用于该顺便问。 |
| `before_tool_call` | 拒绝调用、[请你确认](#请你确认)或修改参数（不能批准调用或绕过审批）。 |
| `after_tool_call` | 追加工具结果上下文或替换结果文本（无法撤销已执行的调用）。 |
| `tool_error` | 追加错误上下文或替换结果文本（无法撤销已执行的调用）。 |

### 异步钩子的等待时机

异步钩子（`mode: async`）触发后立即并发执行，不阻塞当前操作；若尚未完成，iCode 会在以下时机等待：

- 当前轮结束时：等待本轮触发的异步钩子（`user_interrupt` 和顺便问除外）。
- 当前会话结束时：等待会话事件及顺便问触发的异步钩子（受 `shutdown_grace_seconds` 和钩子自身 `timeout_seconds` 限制）。

## 匹配条件

`match` 进一步筛选触发钩子的事件；省略或写 `{}` 表示不限制，多项条件须同时满足。

| 字段 | 类型 | 适用事件 | 匹配条件 |
| --- | --- | --- | --- |
| `profile` | 字符串 | 全部 | 事件的智能体名称等于指定值 |
| `profiles` | 字符串列表 | 全部 | 事件的智能体名称在列表中（空列表不限制） |
| `tool_kind` | 字符串 | 工具、审批 | 工具类别等于指定值 |
| `tool_name` | 字符串 | 工具、审批 | 工具名称等于指定值 |
| `args` | 对象 | 工具、审批 | 工具参数满足条件，见[工具参数匹配](#工具参数匹配) |

子智能体事件及子智能体内部的工具/审批/压缩事件中，智能体名称为子智能体的配置名称。可用工具类别与名称见[工具类别和名称](./tool-kinds-and-names.md)。

### 工具参数匹配

`args` 以工具参数名为键配置条件，所有参数和运算符均须同时满足：

```yaml
match:
  args:
    path:
      contains: "src/"
      regex: '\.py$'
```

| 运算符 | 含义 | 示例 |
| --- | --- | --- |
| `equals` | 参数字符串完全相等 | `equals: "README.md"` |
| `contains` | 参数字符串包含子串 | `contains: "src/"` |
| `regex` | 参数字符串匹配 Python 正则表达式 | `regex: '\.py$'` |

规则：

- 缺失或为 `null` 的参数不匹配；`path: {}` 仅校验 `path` 存在且非 `null`。
- 条件值须为字符串（YAML 中的数字或布尔值须加引号，否则停用整份文件）。
- 非字符串参数先经 Python `str()` 转换再匹配（如 JSON `true` 转为 `"True"`）。
- 正则建议使用单引号；无效正则会导致该钩子启动时被跳过并告警（不影响同文件其他钩子）。

## 运行配置

`run.type` 决定启动方式，三类均支持[环境变量和工作目录](#设置环境变量和工作目录)：

| `type` | 用途 | 必填字段 |
| --- | --- | --- |
| `script` | 运行脚本文件，按扩展名选择运行程序 | `path` |
| `command` | 直接启动可执行文件（不经 Shell 解释） | `argv` |
| `shell` | 通过 Shell 执行命令字符串 | `shell` |

### 运行脚本

```yaml
run:
  type: script
  path: scripts/check.py
  args: ["--strict"]
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `type` | `script` | 必填 | 固定为 `script`。 |
| `path` | 字符串 | 必填 | 脚本路径（相对路径基于钩子配置文件所在目录）。 |
| `args` | 字符串列表 | `[]` | 追加在脚本路径后的参数。 |

扩展名映射：

| 扩展名 | 运行程序 |
| --- | --- |
| `.py` | 依次查找 `PATH` 中的 `uv`（以 `uv run` 执行）、`python3`、`python`，否则回退到 iCode 内置环境 |
| `.ps1` | `pwsh` 或 `powershell` |
| `.sh`、`.bash`、`.zsh` | `bash` 或 `sh`（Windows 需 Git Bash 等原生 Windows `bash`，不支持 WSL `bash`） |
| `.js`、`.mjs` | `node` |
| `.ts` | `npx tsx` |
| `.rb` | `ruby` |
| `.pl` | `perl` |
| 其他 | 按 Python 脚本运行 |

在 Windows 上，`.py` 钩子会自动跳过系统的 Microsoft Store Python 占位程序；运行其他脚本前请确保对应解释器已在 `PATH` 中。

### 运行命令

```yaml
run:
  type: command
  argv: ["git", "status", "--short"]
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `type` | `command` | 必填 | 固定为 `command`。 |
| `argv` | 字符串列表 | 必填 | 非空列表，首项为可执行文件，其余为固定参数（不经 Shell 解释）。 |
| `args` | 字符串列表 | `[]` | 追加在 `argv` 末尾的参数。 |

不依赖 Shell 语法时优先使用 `command`，可避免跨平台转义差异。Windows 上通过 `command` 或 `shell` 调用 Python 时建议写明解释器完整路径（或关闭系统的 Microsoft Store 应用执行别名），避免命中系统占位程序。

### 运行 Shell 片段

```yaml
run:
  type: shell
  shell: "echo hook triggered >> hook-events.log"
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `type` | `shell` | 必填 | 固定为 `shell`。 |
| `shell` | 字符串 | 必填 | 交给 Shell 解释的命令字符串（不使用 `args`）。 |

macOS / Linux 使用 `$SHELL`（未设时 `/bin/sh`），Windows 使用 CMD。切勿直接拼接不可信内容，以防命令注入。

### 设置环境变量和工作目录

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `env` | 字符串对象 | `{}` | 附加到钩子进程的环境变量（同名覆盖 iCode 传递值）。 |
| `cwd` | 字符串 | `""` | 钩子进程工作目录（留空使用当前会话工作目录；相对路径按 iCode 进程工作目录而非会话工作目录或钩子配置目录解析，建议使用绝对路径或模板，目标目录须存在）。 |

```yaml
run:
  type: script
  path: scripts/check.py
  env:
    CHECK_LEVEL: strict
    SESSION_NAME: "${session_id}"
  cwd: "${workspace_cwd}"
```

`env` 值和 `cwd` 支持以下字面量模板（不展开 `~`、`$VAR` 或其他 Shell 表达式）：

| 模板 | 值 |
| --- | --- |
| `${workspace_cwd}` | 当前会话工作目录 |
| `${chrys_home}` | iCode 配置目录（`~/.chrys` 或 `%APPDATA%\chrys`） |
| `${session_id}` | 当前会话 ID |
| `${profile}` | 事件所属的智能体名称 |

## 执行方式

`execution` 所有字段均可省略。默认模式为 `fire_and_forget`，超时 30 秒，失败告警。

### 选择运行模式

| `mode` | 等待行为 | 适用场景 | 能否影响当前操作 |
| --- | --- | --- | --- |
| `blocking` | 等待完成后再继续；多个按顺序执行 | 检查、拦截或修改操作 | 部分事件可以，见[结果文件](#结果文件) |
| `async` | 不阻塞当前操作，但在本轮或会话结束前等待 | 不拖慢主流程但需确保落盘的通知/日志 | 否 |
| `fire_and_forget`（默认） | 立即继续且退出时不等待 | 允许被退出打断的通知/日志 | 否 |

### 设置运行时限和失败处理

| 字段 | 类型 / 取值 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `timeout_seconds` | 有限数值（> `0`） | `30.0` | 最长运行秒数（启用 `detach` 时忽略）。 |
| `on_error` | `block`、`warn`、`ignore` | `warn` | 钩子启动失败、超时或返回非零退出码时的处理策略。下列四种事件的阻塞式钩子写入无效结果文件时也适用。 |

| `on_error` | 行为 |
| --- | --- |
| `block` | 阻塞式钩子失败时，`user_prompt_submit` 和 `before_tool_call` 会拒绝操作。`after_tool_call` 和 `tool_error` 会扣留完整结果，此时操作可能已执行。其他事件及非阻塞式钩子按 `warn` 处理。 |
| `warn` | 记录警告并继续。 |
| `ignore` | 仅在调试日志中记录并继续（超时或被终止仍会告警）。 |

阻塞式钩子失败时，忽略其结果文件并仅应用 `on_error`：

```yaml
execution:
  mode: blocking
  timeout_seconds: 5
  on_error: block
```

### 退出后继续运行

`detach`（布尔值，默认 `false`）仅适用于 `mode: fire_and_forget`。设为 `true` 时，已启动的钩子在 iCode 退出后继续运行，不受 `max_parallel_hooks` 和 `timeout_seconds` 限制，stdout/stderr 写入 `~/.chrys/hooks/logs`（Windows：`%APPDATA%\chrys\hooks\logs`）。

### 重试未完成的任务

| `delivery` | 行为 |
| --- | --- |
| `best_effort`（默认） | 不重试。 |
| `durable` | 持久化待执行任务，在后续启动时按[全局设置](#全局设置)重试未完成任务（仅支持 `async` / `fire_and_forget`；已明确失败或超时的任务不重试）。脚本须支持幂等重跑。 |

开启进程沙箱时，iCode 负责管理钩子的输入文件和投递记录。即使你在审批时修改参数，或由子代理触发钩子，钩子命令也沿用调用方的工作区。

进程沙箱中的后台工作进程会记录钩子命令的退出状态。如果 iCode 已经退出，下次恢复投递队列时会先处理这份记录，再重试未完成的任务。记录了工作目录的待投递任务会等到你重新将该目录作为主工作目录打开时再执行。打开其他工作区不会消耗重试次数。

下面的配置同时启用了 `detach` 和 `delivery: durable`。

```yaml
execution:
  mode: fire_and_forget
  detach: true
  delivery: durable
```

## 脚本输入与输出

钩子进程通过以下环境变量定位事件输入与结果文件（均为 UTF-8 JSON，钩子结束后自动删除）：

| 环境变量 | 说明 |
| --- | --- |
| `CHRYS_HOOK_ID` | 当前钩子的 `id` |
| `CHRYS_HOOK_EVENT` | 当前事件名 |
| `CHRYS_HOOK_PAYLOAD_FILE` | 事件负载 JSON 文件路径 |
| `CHRYS_HOOK_RESULT` | 结果 JSON 文件路径（初始为空） |
| `PYTHONUTF8` | 固定为 `1` |
| `PYTHONIOENCODING` | 固定为 `utf-8` |

stdout 和 stderr 不作为操作决定解析，iCode 各保留首尾最多 256 KiB（`detach` 写入日志文件不受此限）。

### 基础字段

所有事件负载均包含：

| 字段 | 含义 |
| --- | --- |
| `schema` | 负载格式版本（当前 `1`） |
| `event` | 事件名称 |
| `timestamp` | UTC 时间戳 |
| `session_id` | 当前会话 ID |
| `profile` | 当前智能体名称（子智能体相关事件为子智能体名称） |
| `cwd` | 当前会话工作目录（不受 `run.cwd` 影响） |
| `confirmation_available` | 仅 `user_prompt_submit` / `before_tool_call`：当前钩子能否[请你确认](#请你确认)（阻塞式且存在交互用户；`icode run` 与命令行工作流为 `false`） |
| `extra_context_available` | 仅 `before_tool_call`：阻塞式钩子返回 `extra_context` 可送达模型时为 `true` |
| `result_override_available` | 仅 `after_tool_call` / `tool_error`：阻塞式钩子可覆盖结果文本时为 `true` |
| `withhold_result_available` | `after_tool_call` 或 `tool_error` 的阻塞式钩子可扣留完整结果时为 `true`。旧版本没有该字段。 |
| `operation` | 仅 `user_prompt_submit` / `before_tool_call`：操作标识，含 `id`（单次操作唯一）、`revision`（参数修改版本）与 `check`（本次操作已开始的检查次数：首次检查为 `1`，审批改参或确认后从头重检时从 `2` 起递增）。按调用计数时请以 `operation.id` 去重 |

示例（`before_tool_call` 基础字段）：

```json
{
  "schema": 1,
  "event": "before_tool_call",
  "timestamp": "2026-05-14T15:00:00Z",
  "session_id": "abc-123",
  "profile": "Code",
  "cwd": "/path/to/working-directory"
}
```

### 工具事件字段

```json
{
  "tool": {
    "name": "edit_file",
    "kind": "filesystem.write",
    "call_id": "abcdef123456",
    "args": {
      "path": "src/example.py",
      "old_string": "old",
      "new_string": "new"
    }
  },
  "result": {
    "text": "OK",
    "duration_ms": 42,
    "error": false,
    "failed": false,
    "approval_rejected": false
  }
}
```

`before_tool_call` 不含 `result`；`after_tool_call` 和 `tool_error` 的 `result` 状态字段：

| 字段 | 含义 |
| --- | --- |
| `error` | 工具抛出异常时为 `true`；正常返回失败结果或被拒绝时为 `false`。 |
| `failed` | 发生异常、返回失败结果（如非零退出码）或调用被拒绝时为 `true`。 |
| `approval_rejected` | 工具调用在执行前被拒绝时为 `true`，包括未获得审批答复的情况。 |
| `rejection_source` | 仅在拒绝调用时出现。可选值为 `user`（用户拒绝）、`hook`（钩子拒绝）、`sandbox`（沙箱拒绝）、`approval_invalidated`（审批后参数改写使授权失效）或 `approval_unanswered`（超时、取消或请求失败）。 |
| `hook_denied` | 仅被拒绝时出现：仅钩子拒绝为 `true`，其他拒绝来源均为 `false`。 |
| `hook_confirmation` | 仅经钩子[请你确认](#请你确认)且未继续时出现：`declined`、`timed_out` 或 `unavailable`（此时 `rejection_source` 为 `hook`）。 |
| `outcome` | 调用结果状态：`rejected`（未执行）、`errored`（抛异常）、`failed`（返回失败）或 `ok`（成功）。按调用计数请以 `tool.call_id` 去重或仅监听 `after_tool_call`。 |

`tool_error` 仅在抛出异常时触发；如需捕获全部失败，请监听 `after_tool_call` 并检查 `result.failed`。

### 审批事件字段

```json
{
  "request_id": "approval-123",
  "caller_name": "Code",
  "tool": {
    "name": "edit_file",
    "kind": "filesystem.write",
    "call_id": "call-456",
    "args": {
      "path": "src/example.py",
      "old_string": "old",
      "new_string": "new"
    }
  },
  "approved": true
}
```

| 字段 | 含义 |
| --- | --- |
| `request_id` | 审批请求 ID（同一等待的 `approval_requested` 与 `approval_resolved` 相同）。 |
| `caller_name` | 发起调用的智能体显示名（未配置时为配置名；基础字段 `profile` 始终为配置名）。 |
| `tool` | 进入人工等待时的工具信息（人工审批中编辑的参数不回写到此字段）。 |
| `approved` | 仅 `approval_resolved` 出现：`true` 批准，`false` 拒绝。 |

## 结果文件

阻塞式钩子返回退出码 `0` 时，向 `CHRYS_HOOK_RESULT` 写入 UTF-8 JSON 对象（上限 1 MiB）以返回操作决定；非阻塞钩子的结果文件不会影响 iCode 行为。

| 字段 | 类型 | 生效事件与条件 | 说明 |
| --- | --- | --- | --- |
| `action` | `allow`、`block`、`modify`、`ask`、`warn` | `user_prompt_submit`、`before_tool_call` | 默认 `allow`。`modify` 仅限 `before_tool_call`；`warn` 放行并保留附加文本。 |
| `reason` | 字符串 | `user_prompt_submit`、`before_tool_call`（`block` 或 `ask`） | 向用户展示的原因（工具被拒时一并告知模型）。 |
| `args_override` | 对象 | `before_tool_call`（`modify`） | 合并到 `tool.args` 顶层，同名键整体覆盖。 |
| `system_reminder` | 字符串 | `user_prompt_submit` | 作为系统提醒注入本轮每次模型调用。 |
| `extra_context` | 字符串 | `before_tool_call`、`after_tool_call`、`tool_error` | 追加到工具结果文本（`before_tool_call` 的内容排在 `after_tool_call` 之前；被拒调用不附带；重检时仅保留最后一次内容）。 |
| `result_override` | 字符串 | `after_tool_call`、`tool_error` | 替换模型看到的工具结果文本（后执行的钩子覆盖前者；空字符串清空文本；省略保留原文本；带图片结果仅替换文本；`extra_context` 附在其后）。 |
| `withhold_result` | 布尔值 | `after_tool_call`、`tool_error` | 设为 `true` 会丢弃正文、附件和所有追加内容，优先于 `result_override`。后续钩子无法恢复结果。 |

读取规则：

- 空文件等同于 `{"action": "allow"}`。
- 结果文件包含无效 JSON、顶层为非对象或大小超过 1 MiB 时，iCode 会忽略该文件。`user_prompt_submit`、`before_tool_call`、`after_tool_call` 和 `tool_error` 的阻塞式钩子会触发 `on_error`。
- 在 `user_prompt_submit` 和 `before_tool_call` 上，未知 `action` 按钩子失败处理。iCode 忽略未知动作和字段。如果操作未被阻止，其余有效字段仍然生效。

### 请你确认

阻塞式 `user_prompt_submit` 或 `before_tool_call` 钩子可返回 `action: ask` 将决定交由用户：

```json
{"action": "ask", "reason": "本次操作将修改生产环境配置，是否继续？"}
```

iCode 暂停操作并向用户展示钩子、原因及待执行内容（ACP 客户端显示为权限请求）：

- **继续**：继续运行后续钩子并执行操作（若需工具审批，仍按审批流程处理）。
- **取消**：终止本次操作（工具被拒原因告知模型；被拒消息留在输入框中，ACP 显示 `Input rejected:`，`icode run` 以错误退出）。
- **未回答**：默认一直等待直至回答或操作取消；若配置了**人工审批超时（秒）**则超时拒绝。无交互入口（如 `icode run`）时立即拒绝，钩子可通过 `confirmation_available` 提前判断。

等待确认的时间不计入 `timeout_seconds`。确认仅对当前操作生效；若后续钩子或审批修改了参数，可能会重新询问（建议将 `modify` 钩子排在 `ask` 钩子之前）。

## 多个钩子的执行顺序与配置合并

### 执行顺序

同一事件分两阶段执行：

1. **阻塞式钩子**：按工作目录配置顺序执行完后，再按全局配置顺序执行。
2. **非阻塞钩子**（`async` / `fire_and_forget`）：若未被阻塞式钩子拒绝，按工作目录再全局的顺序并发启动（完成顺序不固定）。

多个阻塞式钩子的结果合并规则：

| 字段 | 合并规则 |
| --- | --- |
| `args_override` | 立即生效，后续钩子基于新参数匹配与检查；同名键后者覆盖前者。 |
| `system_reminder`、`extra_context` | 按执行顺序依次追加。 |
| `result_override` | 按执行顺序后者覆盖前者。 |
| `action: block` 或 `on_error: block` | 在 `user_prompt_submit` 和 `before_tool_call` 上终止该事件剩余的所有钩子（含未启动的非阻塞钩子）。 |
| `action: ask` | 在下一个钩子前询问用户；多个钩子返回 `ask` 时依次询问，任一取消则按拒绝处理。 |

### 同名 ID 不会覆盖钩子

同一文件内 `id` 不可重复（重复会导致整份文件加载失败）。工作目录与全局文件可使用相同 `id`，两条钩子都会执行并记录重名警告；工作目录钩子不会覆盖或禁用全局钩子，如需停用全局钩子请直接修改全局配置。

### 设置合并与加载失败

`settings` 按字段合并（工作目录 > 全局 > 默认值）。任一配置文件无效时仅停用该文件并发出警告，另一处有效配置继续生效；未找到配置文件不告警。完整问题检查请运行 [`icode hook validate`](#icode-hook-validate)。

## 命令行

### `icode hook list`

列出在当前目录启动会话时会加载的钩子，不执行任何钩子（直接运行 `icode hook` 效果相同）：

```shell
icode hook list [--json]
```

依次列出工作目录和全局配置文件，每份文件标注其状态：

| 状态 | 含义 |
| --- | --- |
| `loaded` | 会话将运行该文件中的钩子 |
| `not loaded` | 工作目录钩子未开启（若文件同时有错，显示首个错误） |
| `invalid, not loaded` | 文件存在错误，全部钩子未加载（运行 `icode hook validate` 查看全部问题） |

随后按顺序列出钩子 ID、事件、模式、匹配条件和运行目标（参数、环境变量值和 Shell 片段不会显示以防泄露敏感信息；无法直接定位的脚本路径或程序显示为 `…`；正则无效的钩子列在 `skipped` 中）。即使存在无效文件，退出码仍为 `0`。

```text
Working directory hooks: ./.chrys/hooks/hooks.yaml (loaded)
  record-turn (after_turn, fire_and_forget)
    run: script scripts/record_turn.py
  protect-env (before_tool_call, blocking)
    match: tool_kind=filesystem.write, args.path matches '(^|[\\/])\.env$'
    run: script scripts/protect_env.py
```

添加 `--json` 时，stdout 输出以下 JSON 对象：

| 字段 | 类型与含义 |
| --- | --- |
| `version` | 整数：格式版本，当前为 `1` |
| `files` | 对象数组：每份文件含 `scope`（`workdir`/`global`）、`path`、`state`（`loaded`/`not_loaded`/`invalid`）、`error`（阻止加载的首个诊断对象或 `null`）、`hooks`（每项含 `id`、`event`、`enabled`、`description`、`execution`、`match`、`run`，其中 `run` 含 `type`、`path`、`program`，未显示或非对应类型为 `null`）和 `skipped`（每项含 `id`、`reason`） |
| `searched` | 字符串数组：查找过的目录列表 |

### `icode hook validate`

按会话加载规则检查钩子配置，报告全部错误与警告及其文件、行号（不运行钩子）：

```shell
icode hook validate [<path>] [--json]
```

省略 `<path>` 时同时检查当前目录的工作目录配置（即使未开启加载）与全局配置；指定文件或目录时检查对应文件。无错误输出 `PASS`（退出码 `0`），有错误输出 `FAIL`（退出码 `1`）；警告不影响通过。

```text
./my-hooks.yaml:2: warning: hook 'record-turn': match.tool_kind never matches on after_turn, which has no tool [match_never_fires]
./my-hooks.yaml:9: error: hook 'protect-env': execution.mode must be 'blocking' / 'async' / 'fire_and_forget', got 'block' [schema]
FAIL 1 file · 2 hooks: 1 error, 1 warning
```

错误诊断码（出现 `syntax`、`decode`、`unreadable`、`schema` 时会话不会加载该文件任何钩子）：

| 代码 | 含义 |
| --- | --- |
| `syntax` | 无效 YAML 或 JSON |
| `decode` | 无法解码文件文本 |
| `unreadable` | 无法读取文件（如权限不足） |
| `schema` | 缺少必填字段、未知字段、无效取值或同文件 `id` 重复 |
| `regex_invalid` | `match.args` 中的正则表达式无效（会话跳过该钩子，已停用钩子也会检查） |
| `script_missing` | 已启用钩子的脚本不存在 |
| `no_config` | 未在查找路径中找到钩子配置文件 |
| `not_found` | 指定的 `<path>` 不存在 |

警告诊断码：

| 代码 | 含义 |
| --- | --- |
| `match_never_fires` | 在不含工具调用的事件上设置了工具匹配条件，永不触发 |
| `unknown_tool_kind` | `match.tool_kind` 不是已知工具类别，见[工具类别和名称](tool-kinds-and-names.md) |
| `unknown_profile` | `match.profile` / `match.profiles` 指定的智能体不存在 |
| `on_error_block_ignored` | 当前钩子失败时无法拒绝操作或扣留结果，`block` 按 `warn` 处理。 |
| `durable_blocking` | 在阻塞式钩子上设置了 `delivery: durable`（不生效） |
| `broad_before_tool_call` | `before_tool_call` 未设置匹配条件，每次工具调用都会触发 |
| `retired_shell_arg` | `match.args` 使用了已更名的 shell 参数旧名（`working_dir` 应改为 `workdir`，`tool_kind: shell` 下的 `max_tokens` 应改为 `max_output_tokens`） |
| `duplicate_id_across_files` | 工作目录和全局配置定义了相同 `id`（两者均会运行） |
| `shadowed_file` | 同目录存在多个候选配置文件，仅读取第一个 |
| `program_not_found` | `PATH` 中找不到已启用钩子所需的程序（或 Windows 上仅命中 Microsoft Store Python 占位程序） |
| `unknown_template_var` | `run.cwd`/`run.env` 使用了未支持的 `${...}` 模板，或在 `run.argv`/`run.args` 中使用了 `${...}`（不会展开） |

脚本与程序存在性仅检查已启用的钩子；`run.env` 中自定义了 `PATH` 时跳过程序检查。

添加 `--json` 时，stdout 输出以下 JSON 对象（所有字段始终存在，未知值为 `null`）：

| 字段 | 类型与含义 |
| --- | --- |
| `version` | 整数：格式版本，当前为 `1` |
| `status` | 字符串：`pass` 或 `fail` |
| `files` | 对象数组：每份文件含 `scope`（`workdir`/`global`/`path`）、`path`、`loaded`（`path` 时为 `null`）和 `hook_count` |
| `searched` | 字符串数组：查找过的目录或路径 |
| `diagnostics` | 对象数组：每条含 `severity`（`error`/`warning`）、`code`、`message`、`file`、`line` 与 `column`（从 1 起）、`hook_id` 及 `entry`（`hooks` 中从 0 起的索引） |

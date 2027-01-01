# 使用 icode run 执行无界面任务

`icode run` 直接在终端中执行任务并返回智能体的最终回复，不打开 TUI。运行期间逐行输出进展，适合一次性任务、脚本和自动化流程。

## 开始前

运行前请确认：

- 已安装 iCode 并至少配置一个可用模型，详见[开始使用 iCode](../../start/getting-started.md)和[配置模型](../configuration/models.md)。
- 已选好智能体：内置 `QA`（TUI 中的“Q&A Agent”）以只读分析为主，但仍可执行 Shell 命令；`Code` 可读写文件并执行命令。自定义智能体的能力取决于其[智能体配置](../configuration/agents.md)。
- 如果任务可能修改文件，先保存未落盘内容并在 Git 仓库等可恢复目录中执行。

> **注意**
>
> `icode run` 始终跳过工具审批，不会在执行 Shell、写入文件或运行 Skill 前等待确认。仅在可信目录中运行可信任务。

`icode run` 运行期间无法人工交互，请在提示词中一次给出完整要求与上下文。

## 执行任务

在工作目录中运行命令，通过 `-a` / `--agent` 指定智能体（任务文本含空格时加引号）：

```shell
icode run "概述这个项目的目录结构和主要模块" --agent QA
```

运行期间逐行打印进度，完成后输出汇总与最终回复：

```text
• Q&A Agent ready · Example Model · session 8de5057d58ff · ~/projects/demo
I'll start with the top-level layout.
→ shell  ls
  ✓ 0.1s
→ read   README.md
  ✓ 0.0s

✓ Done · 8.2s · 2 tool calls · session 8de5057d58ff
The project has three main parts: ...
```

任务失败时，错误信息写入 `stderr` 并以非零状态码退出（可识别的模型错误会同时显示原因和原始 `detail:` 信息）。

如需修改或验证代码，使用 `Code` 智能体：

```shell
icode run "修复登录表单的验证错误，并运行相关测试" --agent Code
```

运行期间转入后台的 Shell 命令会在本次运行结束时自动停止并提示警告，详见[在后台继续运行的命令](../configuration/tools.md#在后台继续运行的命令)。运行 `icode run --help` 可查看全部选项。

## 查看运行进度

进度输出到 `stderr`，最终回复输出到 `stdout`。直接重定向即可只保存最终回复：

```shell
icode run "为最近的改动撰写发布说明" --agent QA > notes.md
```

进度行含义如下：

| 行 | 含义 |
| --- | --- |
| `• Q&A Agent ready · …` | 智能体已就绪，显示模型、会话和工作目录 |
| 普通文本 | 智能体在步骤间的说明，或中断/失败前已写出的内容 |
| `→ read   README.md` | 调用工具 |
| `✓ 0.1s` 或 `✗ exit 1 · 2.5s` | 工具完成或失败及耗时 |
| `↳ Explore → grep   TODO` | 子智能体的工具步骤 |
| `↻ … Retrying in 7s (attempt 2/18)` | 模型请求因临时故障自动重试 |
| `Todo 1/3 · → Running tests` | 待办列表更新 |
| `Warning: …` | 非致命警告 |
| `✓ Done · 8.2s · 2 tool calls · session …` | 任务完成汇总 |

只需查看警告、错误和最终回复时，添加 `-q` / `--quiet`：

```shell
icode run "概述这个项目" --agent QA --quiet
```

可以将 `-q` 与 `-C` 或 `-s` 合写。`-qC DIR` 和 `-qs SESSION` 使用的目录和沙箱设置分别与 `-q -C DIR` 和 `-q -s SESSION` 相同。

## 指定工作目录

通过 `-C` / `--workdir` 指定工作目录（支持绝对路径或相对路径，目录必须已存在）：

```shell
icode run "检查未提交的变更并说明风险" --agent QA --workdir <working-directory>
```

也可以通过 `--workspace <名称或 ID 前缀>` 在已创建工作区的主文件夹中运行（智能体同时可访问参考文件夹）。`--workspace` 与 `-C` 不能同时使用。

## 从文件读取任务

较长或由脚本生成的提示词可放入任意文本文件，通过 `-t` / `--task` 读取：

```shell
icode run --task prompts/review.md --agent Code --workdir <working-directory>
```

相对路径以 `--workdir` 或 `--workspace` 主文件夹为基准（均未指定时以当前目录为准）。命令行直接传入提示词与 `--task` 二选一，不能同时使用。

## 选择智能体和模型

`--agent` 为必填项。运行 `icode agent list` 查看可用智能体配置：

```text
Default  Name  Display Name  ID            Model
   *     Code  Code Agent    b011c0de0001  active
         QA    Q&A Agent     b0119a000005  Example Model
```

`Name`、`Display Name` 和 `ID` 均可传给 `--agent`。`Model` 为 `active` 时，可用 `-m` / `--model` 指定本次运行的模型；若智能体已绑定固定模型，`--model` 不生效。

运行 `icode model list` 查看模型配置（`ID` 或 `Name` 均可传给 `--model`，`*` 表示默认模型）：

```text
Active  ID            Name           Provider  API   Model          Context  Flags
   *    0123456789ab  Example Model  openai    chat  example-model  200k     stream
```

## 取得 JSON 输出

添加 `--json` 可隐藏进度，将最终结果以 JSON 写入 `stdout`，将错误及关键警告以 JSON 写入 `stderr`（如需查看全部运行期警告，请去掉 `--json` 或使用 `--quiet`）：

```shell
icode run "hello" -a QA --json
```

成功输出示例（`stdout`）：

```json
{"session_id": "8de5057d-58ff-477e-9158-2f1b8d8e9fc0", "result": "Hello! How can I help with this codebase?", "duration": 9.018}
```

字段说明：`session_id` 为会话 ID，`result` 为最终回复，`duration` 为耗时（秒）。

即使命令成功，主模型也可能没收到全部子任务报告。文本模式下，iCode 会显示警告。使用 `--json` 时，如果出现 `unsent_subagent_reports` 字段，请先核对遗漏的结果。

失败输出示例（`stderr`，如任务文件不存在）：

```shell
icode run --task missing.md -a QA --json
```

```json
{"error": "Task file does not exist: missing.md", "code": "task_file_not_found"}
```

`error` 为错误描述，`code` 为错误类别。当错误已绑定到具体识别出的会话时（如会话创建后失败，或已识别目标会话但恢复失败），输出还可能附带可选的 `session_id` 及修复提示；若会话不存在（如 `session_not_found`）或 ID 有歧义，则不含 `session_id`。

## 继续已有会话

使用 `-s` / `--session` 续跑已有会话（支持 12 位短 ID 或完整 UUID，不区分大小写，完整 UUID 可省略连字符；可配合 `--workspace` 在指定工作区中打开）。恢复失败时会直接退出，不提交新任务。

默认沿用该会话保存时的工作目录；如需覆盖（或原目录已不存在），显式传入 `-C` / `--workdir`。自动化脚本建议始终显式指定工作目录。

在多轮脚本中，先取第一轮 JSON 输出的 `session_id`，再传给下一轮：

```shell
icode run "检查当前改动并列出需要补充的测试" --agent Code --json
icode run "根据上一轮的结果，补充缺少的测试" --agent Code -s <session-id> --json
```

通过 `icode run` 创建或继续的会话可在 TUI 的“聊天会话”窗口中勾选“CLI”查看，详见[恢复已有会话](../daily-use/sessions.md#恢复已有会话)。

## 退出状态

| 状态 | 含义 |
| --- | --- |
| `0` | 任务正常完成 |
| `1` | 配置、任务文件、智能体、模型、会话恢复或执行出错（详情见 `stderr`） |
| `2` | 命令行参数无效（即使指定 `--json`，用法说明仍以纯文本写入 `stderr`） |
| `124` | 单次操作超时（`icode run` 不限制任务总时长） |
| `130` | 运行被中断 |

## 沙箱启动策略

`--sandbox` 请求可选的文件访问沙箱；`--no-sandbox` 为本次启动关闭沙箱。请求的沙箱不可用时，`--sandbox-on-unavailable=refuse` 拒绝启动，`--sandbox-on-unavailable=warn` 则明确告警后继续运行。这个参数优先于 `CHRYS_FILE_SANDBOX_ON_UNAVAILABLE` 和用户的 `sandbox.files.on_unavailable` 设置。

只有你启用了工作目录配置，工作目录设置才能请求沙箱。如果这是唯一的请求来源，沙箱不可用时只告警，不阻止启动。它不能削弱你在个人设置中开启的沙箱或失败策略。分叉的 TUI 窗口会保留父窗口的沙箱选择和实际失败策略。

使用 `icode run -s` 恢复会话时，启动阶段会先读取会话保存的工作目录（或它当前所属的注册工作区），再决定沙箱策略。查找会话与运行时恢复使用相同的存储配置，包括个人设置中的 `storage.session_root_dir` 和优先级更高的 `CHRYS_SESSION_ROOT_DIR` 环境变量。`run` 的非空显式 `-C` 覆盖保存目录；空 `-C ""` 在沙箱启动和会话恢复中均按未指定处理；`--workspace` 使用所选工作区的主目录。TUI 恢复会话时遵循保存的会话/工作区，即使终端启动目录不同。

帮助、版本、只读工作流列表及工作区管理（`workspace` / `workspaces`）无需启动进程沙箱。工作区管理只操作保存的定义，在这些工作区运行 agent 仍遵循沙箱策略。`workflow validate` 会执行工作流顶层代码，因此与 `workflow run` 一样保留沙箱保护。参数分隔符 `--` 后的普通文本 `--help` 不会绕过保护。

失败策略与设置加载器共用空白和大小写规范化规则，`" warn "` 按 `warn` 处理。无效的沙箱环境变量会产生诊断，只显示变量名而不回显其值，并保留较低优先级的策略，不会静默关闭用户已启用的沙箱。

同时使用 -s 和 -C 恢复会话时，如果目录仍是注册工作区当前的主目录（包括等价的相对路径或符号链接），会保留参考目录；指定不同目录则离开该工作区。本轮沙箱授权在回答完成或停止时到期；同一回答中的中途改指令不会开始新一轮。

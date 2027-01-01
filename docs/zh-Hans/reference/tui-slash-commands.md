# TUI 斜杠命令参考

斜杠命令是在 TUI 输入栏中使用的快捷命令，用于管理会话、切换配置、查看信息和打开功能窗口。

## 输入斜杠命令

斜杠命令必须位于输入开头，命令和参数写在同一行（`/btw` 支持多行问题）。

- 正例：`/diff` 会作为命令执行。
- 反例：`请执行 /diff` 不会触发命令。

输入 `/` 后，输入栏上方会显示命令建议列表。继续输入可筛选命令，按 **Tab** 补全当前选中项。若命令没有参数建议，补全后可直接按 **Enter** 执行；若接受参数，可继续输入参数后再按 **Enter** 执行。

以下命令提供参数建议列表：`/theme`、`/workspace`、`/language`、`/approval`、`/buddy`、`/agents`、`/settings` 和 `/man`。按 **Tab** 补全这些命令，或输入完整命令后按空格键或 **Enter**，都会打开参数列表。

- 示例：输入 `/approval` 后按空格键，会显示 `Manual`、`Auto` 和 `Bypass`。

参数建议列表打开后，可用上下方向键选择并按 **Enter** 执行，或直接用鼠标点击。

## 查看命令说明

使用 `/man` 查看内置斜杠命令的说明：

- `/man`：按空格键或 **Enter** 显示命令列表，选中后查看详细说明。
- `/man <command>`：直接查看指定命令的详细说明，`command` 可以是命令名或别名，例如 `/man theme`、`/man diff` 或 `/man quit`。

## 命令参考

下表列出 iCode 的内置斜杠命令。

智能体运行期间，多数命令在 `/` 列表中呈灰色不可用，按 **Enter** 只会提示无法执行。运行期间仍可用的命令为 `/btw`、`/copy`、`/diff`、`/approval`、`/models`、`/agents`、`/runtime`、`/usage`、`/help` 和 `/man`。

表中符号约定：

- `<arg>` 表示必填参数，`[arg]` 表示可选参数。
- `|` 表示任选其一，例如 `[N|all]` 表示正整数或 `all`。
- `<`、`>`、`[`、`]` 仅用于标注参数，输入时不要包含这些符号。

| 命令与用法 | 别名 | 说明 | 选项 |
| --- | --- | --- | --- |
| `/btw [question]` | — | 基于当前对话顺便提问，不影响主任务继续运行。回答显示在主对话下方的独立卡片中，可在卡片内继续追问。详见[顺便问一个问题](../guides/daily-use/sessions.md#顺便问一个问题)。 | `question`：可选，支持多行；省略时打开本会话已保存的顺便问。 |
| `/new` | — | 开始新会话并保留当前会话。详见[切换到新会话](../guides/daily-use/sessions.md#切换到新会话)。 | — |
| `/clear` | — | 删除当前会话并开始新会话；确认后无法恢复。详见[切换到新会话](../guides/daily-use/sessions.md#切换到新会话)。 | — |
| `/exit` | `/quit` | 退出 iCode 并返回终端。 | — |
| `/resume` | — | 恢复最近的聊天会话（跳过工作流会话）。详见[恢复已有会话](../guides/daily-use/sessions.md#恢复已有会话)。 | — |
| `/fork` | — | 从当前会话分出一条新对话，与原会话共用项目文件。 | 可留在原会话、切换到分支、在新终端打开分支，或复制恢复命令。 |
| `/rename [title]` | — | 设置或清除会话标题。详见[修改会话标题](../guides/daily-use/sessions.md#修改会话标题)。 | `title`：直接应用的自定义标题；省略或仅输入空白时打开标题编辑器。 |
| `/sessions [session_id]` | — | 浏览已保存的会话，或按 ID 直接打开。详见[管理和恢复会话](../guides/daily-use/sessions.md)。 | 12 位短 ID 或完整 UUID；省略时打开会话列表。 |
| `/theme [theme]` | — | 切换界面主题。详见[外观设置](../guides/configuration/settings.md#外观)。 | `theme`：直接切换到指定主题；省略时按空格键或 **Enter** 显示可用主题。 |
| `/language [locale]` | — | 切换界面语言。详见[外观设置](../guides/configuration/settings.md#外观)。 | `locale`：支持 `system`（跟随系统）、`en`（英文）和 `zh-Hans`（简体中文）；省略时按空格键或 **Enter** 显示可用值。 |
| `/workspace` | — | 显示[工作区命令](../guides/daily-use/workspaces.md#在终端和编辑器中使用工作区命令)用法。 | 提交前按 **Esc** 关闭补全。 |
| `/workspace switch [名称]` | — | 切换到指定工作区；省略名称时打开选择器。 | 名称不区分大小写。输入 `Unspecified` 或当前界面显示名（如 `未指定`），可保留工作目录并切回未指定状态。 |
| `/workspace new <名称>` | — | 以当前工作目录为主文件夹新建工作区。 | — |
| `/workspace rename <新名称>` | — | 重命名当前工作区。 | — |
| `/workspace add-folder <路径>` | — | 为当前工作区添加参考文件夹。 | — |
| `/workspace remove-folder <路径>` | — | 从当前工作区移除参考文件夹。 | — |
| `/workspace delete <名称>` | — | 删除指定工作区，保留文件夹和会话。 | — |
| `/chdir [path]` | `/cd` | 切换当前会话的工作目录。详见[在会话中切换工作目录](../guides/daily-use/workspaces.md#在会话中切换工作目录)。 | `path`：已存在的目标目录（绝对路径或相对当前工作目录）；省略时打开目录选择器。 |
| `/copy [N]`<br>`/copy agent [N\|all]`<br>`/copy user [N\|all]`<br>`/copy all` | — | 将对话内容复制到剪贴板。 | 省略参数：复制最近一条智能体消息（工具调用之间的文本单算一条）。<br>`N`：正整数，复制最近 `N` 条智能体消息，等同于 `/copy agent N`。<br>`agent [N\|all]`：复制最近 `N` 条或全部智能体消息，省略数量时复制最近一条。<br>`user [N\|all]`：复制最近 `N` 条或全部用户消息，省略数量时复制最近一条。<br>`all`：复制完整对话记录。 |
| `/fold` | — | 统一切换执行过程块、工具调用组、**思考**、工具调用间的文本及压缩摘要的折叠状态：有展开项则全部收起，否则全部展开。 | — |
| `/diff`<br>`/diff [--turn N] PATH` | — | 逐行查看当前聊天中新增、修改和删除的文件。工作目录外的文件归入 **External（外部）** 分组。视图不包含 `<config_dir>/memory/`。 | 不带参数时，点击行号可添加评论，按 **Shift+Enter** 换行，按 **Enter** 将评论插入输入栏。<br>`/diff src/main.py` 可只读查看单个文件的变更记录，`/diff --turn 2 src/main.py` 只看聊天记录中的第 2 轮。旧会话的轮次号若有缺失，完整差异视图中的标签编号可能与之不同。支持绝对路径和相对工作区主目录的路径，含空格时无需引号。快照设置排除的二进制文件和超限文件没有可显示的单文件差异。 |
| `/rollback`<br>`/rollback <N>`<br>`/rollback to <N>` | — | [撤回对话和文件修改](../guides/daily-use/sessions.md#撤回对话和文件修改)，并停止这些轮次启动的[后台命令](../guides/configuration/tools.md#在后台继续运行的命令)。**此操作无法撤销。** | 不带参数时先预览，可选择要恢复的文件。<br>`N` 直接撤回最近 N 轮并恢复文件。<br>`to N` 保留前 N 轮，撤回之后的对话和文件修改。用 `to 0` 撤回全部。 |
| `/approval [manual\|auto\|bypass]` | — | 切换审批模式，并保存为下次启动的默认模式。详见[配置审批模式](../guides/configuration/approval.md)。 | `manual`：需要审批的调用由用户确认。<br>`auto`：由审批裁判模型判断，无法确认安全时交由用户决定。<br>`bypass`：跳过工具调用审批。<br>省略参数：按空格键或 **Enter** 显示模式列表。 |
| `/models` | — | 打开模型配置窗口。详见[配置模型](../guides/configuration/models.md)。 | — |
| `/buddy [command]` | — | 管理 Buddy 伙伴。孵化前仅可用 `hatch`，孵化后可使用其余子命令。 | 省略参数：按空格键或 **Enter** 显示可用命令。<br>`hatch`：孵化新伙伴。<br>`info`：查看伙伴信息。<br>`pet`：与伙伴互动并生成回复。<br>`mute`：开启或关闭伙伴通知。<br>`name <new-name>`：将伙伴重命名为 `new-name`。 |
| `/agents [target]` | `/agent`<br>`/config` | 打开智能体配置窗口。详见[配置智能体](../guides/configuration/agents.md#打开智能体配置窗口)。 | 省略参数：按空格键或 **Enter** 显示可用标签页。<br>`target`：直接打开指定标签页，可选 `basic`、`instructions`、`tools`、`plugins`、`subagents`、`skills`、`mcp`、`memory`、`compaction`。<br>参数别名：`sub-agents` 等同于 `subagents`，`skill` 等同于 `skills`。 |
| `/reload` | — | 空闲且主题编辑器关闭时，重新读取设置、智能体与模型配置、[钩子](../guides/extensions/hooks.md#用-reload-应用修改)、记忆文件、Skills、[主题](themes.md)及[快捷指令](../guides/extensions/shortcuts.md)，并[重新连接 MCP 服务器](../guides/extensions/mcp.md#用-reload-重新连接)。 | — |
| `/runtime` | `/details` | 打开“运行时详情”窗口，查看当前模型配置与模型 ID、按类别分组的内置工具、上下文管理工具、子智能体工具、按服务器分组的 MCP 工具、按来源分组的快捷指令与 Skills、已加载的钩子及预配置记忆文件。 | — |
| `/usage` | — | 打开 token 用量窗口，查看所有会话的合计、趋势与速度。详见[查看 token 用量和速度](../guides/daily-use/sessions.md#查看-token-用量和速度)。 | — |
| `/settings [tab]` | — | 打开设置窗口。详见[配置 iCode 设置](../guides/configuration/settings.md#设置窗口)。 | `tab`：直接打开指定标签页，可选 `general`、`models`、`safety`、`sessions`、`tools`、`notifications`；省略时按空格键或 **Enter** 显示列表。 |
| `/plugins [command] [args]` | — | [查看插件和快捷指令](../guides/extensions/using-plugins.md)。 | 选择**管理扩展**打开 F2。用 `/plugins list --scope user` 查看全局设置。 |
| `/workflow` | — | 进入工作流模式并选择工作流。详见[创建和运行工作流](../guides/running/workflows.md)。 | — |
| `/help` | — | 打开“iCode 用户指南”窗口，也可按 **F8** 或点击底栏 `f8 帮助`。 | — |
| `/man [command]` | — | 显示内置斜杠命令说明。 | 省略参数：按空格键或 **Enter** 显示命令列表。<br>`command`：命令名或别名，显示该命令的用法、说明、别名和选项。 |

### 撤回文件前请注意

- **分支和原会话共用项目文件。** 在分支中恢复文件也会改变原会话看到的文件，但不会改动原会话的对话记录。
- **恢复文件可能覆盖你的修改。** 输入 `/rollback` 先看预览，取消勾选想保留的文件。标有 `[!]` 的文件会保持原样。
- **备份缺失时**，可以先撤回备份完整的较新轮次。
- **找回备份。** 若有“另存文件副本”选项，勾选后点击**撤回并保存副本**。这会撤回对话并保留当前文件。打开配置目录下的 `rollback-recovery/`，按 `index.json` 中的原路径查找副本。
- **重要文件请另行备份。** 批量删除文件或切换 Git 版本时，部分文件可能无法恢复，尤其是 Git 忽略的文件。恢复后请检查文件内容是否符合预期。

## 快捷指令

快捷指令是保存为 Markdown 文件的提示词，放在 `~/.chrys/shortcuts`（Windows：`%APPDATA%\chrys\shortcuts`）或工作目录的 `.chrys/shortcuts` 中。输入 `/` 后它们会显示在“快捷指令”分组中。默认情况下，选中一项或输入 `/名称 参数` 后按 **Tab** 或 **Enter**，提示词会填入输入栏供编辑后发送。在 **设置 → 安全管控 → 快捷指令** 开启 **直接发送** 后，完整输入免填或参数齐全的快捷指令名并按 **Enter**（未用方向键选候选）会直接发送：`` !`命令` `` 会立即执行且不经工具审批（含工作目录和工作区快捷指令），当前会话的智能体或模型切换也会无预览生效；从候选列表选择、按 **Tab** 或缺少参数仍会先展开。详见[编写和使用快捷指令](../guides/extensions/shortcuts.md)。

直接输入名称时，匹配优先级为：内置命令 > Skill > 快捷指令。

## Skill 命令

运行时加载的 Skill 可通过 `/skill-name` 调用。提交后，iCode 会指示智能体在本轮任务中使用该 Skill。

可在 Skill 名称后附带任务描述，一并提交给智能体按 Skill 说明处理。例如，已加载 `review` 时：

- `/review`：调用该 Skill。
- `/review 检查当前更改中的潜在问题`：调用该 Skill 并说明任务。

Skill 命令不是内置命令；若 Skill 与内置命令同名，内置命令优先。安装与用法见[安装和使用 Skills](../guides/extensions/skills.md#使用-skill)。

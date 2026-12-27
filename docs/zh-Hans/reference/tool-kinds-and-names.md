# 工具类别和名称

iCode 用工具类别（`tool_kind`）按用途或来源对工具分组，用工具名称（`tool_name`）标识具体工具。例如，`filesystem.write` 类别包含 `write_file` 和 `edit_file`。

在 TUI 输入 `/runtime`（或点击状态栏右端的工具数量）可打开“运行时详情”窗口，查看按类别分组的内置工具、扩展工具、上下文与子智能体工具，以及“MCP”标签页中按服务器分组的 MCP 工具名称（Skill 工具不在此列出）。智能体只能调用当前已加载的工具。

## 类别和名称概览

“内置”表示可通过智能体配置的 `tools.builtins` 启用。

| 工具类别 | 内置 | 用途或来源 | 工具名称 |
| --- | --- | --- | --- |
| `shell` | 是 | 执行 Shell 命令 | 当前 Shell 的名称；Windows 上检测到 Git Bash 时还包括 `git_bash`，会话有额外工作文件夹时还包括 `list_workspace_dirs` |
| `filesystem.read` | 是 | 读取文件和查看图像 | `read_file`、`view_image` |
| `filesystem.write` | 是 | 创建、覆写和编辑文件 | `write_file`、`edit_file` |
| `search` | 是 | 搜索文件内容和文件名 | `grep`、`glob` |
| `web_search` | 是 | 在网络上搜索链接和摘要 | `web_search` |
| `web_fetch` | 是 | 按 URL 读取网页内容 | `web_fetch` |
| `ask_user` | 是 | 在任务中询问用户 | `ask_user` |
| `sleep` | 否，每个智能体自带 | 等待 | `sleep` |
| `doc_converter` | 是 | 转换 PDF 和 Office 文档 | `convert_document` |
| `todo` | 是 | 维护待办事项 | `todo_write` |
| `sub_agent` | 否 | 调用子智能体 | `sub_agent` |
| `mcp` | 否 | MCP 服务器工具和按需加载控制工具 | 由 MCP 服务器及其配置决定 |
| `extension.<扩展 ID>` | 否，通过 `extensions` 启用 | [Python 扩展](../guides/extensions/python-extensions.md)中的工具 | 由扩展决定 |
| `skill` | 否 | 加载 Skill、读取资源和运行脚本 | `load_skill`、`read_skill_resource`、`run_skill_script` |
| `context` | 否 | 压缩和查询对话上下文 | `compress_context`、`recall_context`、`list_compressed_contexts` |

具体工具是否可用还取决于当前智能体、模型能力和运行方式。例如，`view_image` 仅提供给支持图片输入的模型，无界面模式 `icode run` 不提供 `ask_user`。

无论 `tools.builtins` 列出哪些类别，每个智能体都自带 `sleep`。

内置智能体默认不启用 `web_search` 和 `web_fetch`。即使智能体配置中启用了它们，当对应工具模式为 `off` 或模型提供方已启用同名服务端网络工具时，本地工具也不会加载。详见[配置网络工具](../guides/configuration/web-tools.md)。

## Shell 工具名称

`shell` 类别的主工具使用当前检测到的 Shell 名称，例如 `zsh`、`bash`、`pwsh`、`powershell` 或 `cmd`。Windows 上检测到 Git Bash 时，还会额外提供 `git_bash`。

会话包含额外工作文件夹（工作区参考文件夹或 ACP 客户端提供的目录）时，还会提供 `list_workspace_dirs`，用于列出会话目录并标记不可用的文件夹。

## 子智能体工具名称

启用子智能体后，聊天和工作流节点都使用同一个 `sub_agent` 工具。原配置的 [`tool_name`](./agent-profile.md#sub_agents) 现在是 `profile` 参数的调用别名，留空时使用配置名。系统提醒列出可用别名、用途和并发限制。若自定义提示中写了 `explore_agent(prompt="检查测试")`，改成 `sub_agent(action="start", profile="explore_agent", prompt="检查测试")`。旧会话的同步调用仍可回放。

`start` 立即返回 `run_id`。父智能体可继续工作，也可以在下一批调用 `sleep`。子任务结束会唤醒 `sleep` 并主动汇报，无需轮询。父模型尝试结束时若还有活动任务，系统会提醒它继续处理。父任务中断时会清理所属子任务。CLI 的进度写入 stderr，stdout 和工作流节点输出只保留正式答案。

首次委派与追问均按别名执行审批和钩子。建议用 `sub_agent.<完整别名>` 配置审批，例如别名 `code.review` 对应 `sub_agent.code.review`。结果钩子审查一次子答复，获准内容才会发送给父模型并写入审计记录。普通提问由父智能体发起，子任务仍可请求工具审批。

调用 `sub_agent(action="list")` 可找回 ID，查看运行中、已暂停和仍可追问的任务。暂停的子任务仍占用名额，父智能体可继续工作。总并发上限和各配置的并发上限都须为正整数。超限时直接拒绝，不排队。

外部 ACP 子任务只执行一次。内建子任务的报告中有 `can_follow_up=true` 时，再次调用 `start`，将 `profile` 换成 `run_id` 并传入新任务。受理后旧 ID 失效，新 ID 沿用子对话历史。会话最多保留 `max_total_concurrency` 个空闲实例，超出时先淘汰最早完成的实例。调用 `sub_agent(action="cancel", run_id=...)` 可停止本次运行。清理结束后返回 ID，实际结果由报告送达，已做的修改会保留。

## 扩展中的工具名称

每个 [Python 扩展](../guides/extensions/python-extensions.md)对应独立类别 `extension.<扩展 ID>`（如 `extension.tracker`），工具名称由扩展定义。扩展工具不能与内置工具、子智能体、MCP 工具或同一智能体的其他扩展工具重名；只要存在重名，该扩展将不会加载。

在 `approval.overrides` 和 Hooks 的 `match.tool_kind` 中，无论扩展是否已安装，`extension.<扩展 ID>` 都是有效类别。

## MCP 工具名称

`mcp` 类别包含 MCP 服务器提供的工具。工具名称中的特殊字符会被规范化；若设置了 `tool_name_prefix`，最终名称按 `<前缀>_<工具名称>` 拼接（例如前缀为 `github` 且服务器提供 `search` 时，名称为 `github_search`）。

配置 `approval.overrides` 或 Hooks 的 `match.tool_name` 时，请**以“运行时详情”窗口“MCP”标签页中显示的实际工具名称为准**。

启用按需加载时，iCode 还会提供三个控制工具：

- `<前缀>_list_mcp_tools`
- `<前缀>_load_tool`
- `<前缀>_unload_tool`

未配置 `tool_name_prefix` 时，控制工具前缀为 `mcp_<编码后的服务器名>`，其中英文字母和数字以外的字符编码为 `-<十六进制码>-`（例如 `my-server` 对应 `mcp_my-2d-server_list_mcp_tools`；过长名称会截短并附加哈希后缀）。控制工具不会显示在“运行时详情”窗口的“MCP”标签页中。

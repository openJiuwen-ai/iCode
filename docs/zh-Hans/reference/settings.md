# iCode 设置文件参考

`settings.yaml` 保存 iCode 的界面偏好、默认智能体、会话和工具设置。本页按用途列出公开设置键、对应环境变量、默认值、优先级规则及工作目录覆盖范围。

在 TUI 中调整设置的步骤与生效时机，见[配置 iCode 设置](../guides/configuration/settings.md)。

## 文件位置与格式

| 配置来源 | macOS / Linux | Windows | 用途 |
| --- | --- | --- | --- |
| 用户设置 | `~/.chrys/settings.yaml` | `%APPDATA%\chrys\settings.yaml` | 保存个人设置；TUI 设置窗口写入此文件 |
| 工作目录设置 | 工作目录下的 `.chrys/settings.yaml` | 同左 | 覆盖该工作目录的部分设置，默认不加载 |

iCode 仅在当前会话的工作目录中查找 `.chrys/settings.yaml`，不向父目录或子目录递归查找。配置文件使用 YAML 格式，建议使用 UTF-8 编码。键名中的点号表示嵌套层级，例如 `llm.retry.max_transient` 写为：

```yaml
llm:
  retry:
    max_transient: 3
```

手动编辑并保存配置后，可在 TUI 空闲时运行 `/reload` 使大部分设置生效（同时重新加载智能体与模型配置、[钩子](../guides/extensions/hooks.md#用-reload-应用修改)并[重连 MCP 服务器](../guides/extensions/mcp.md#用-reload-重新连接)）。聊天显示、默认智能体、默认审批模式等启动项需重启 iCode 后生效；若文件存在语法错误，`/reload` 会中止并保留原文件。

## 设置键

下表中“无”表示无对应环境变量，“未指定”表示无默认保存值。通用语法与无效值处理见[值的写法与无效值](#值的写法与无效值)。

### 界面与输入

| YAML 键 | 环境变量 | 默认值 | 类型、取值与效果 |
| --- | --- | --- | --- |
| `ui.theme` | `CHRYS_THEME` | `chrys` | 字符串；TUI 主题列表（**F9**）中的主题名称。已停用的 `chrys-dark` 按 `chrys` 处理，其他未知名称回退默认主题 |
| `ui.locale` | `CHRYS_LOCALE` | `system` | 字符串；`system`（跟随系统）、`en` 或 `zh-Hans`。不支持的值回退英语；不影响模型回复语言 |
| `ui.editor.keymap` | `CHRYS_EDITOR_KEYMAP` | `standard` | 字符串；`standard`、`emacs` 或 `vim`，指定消息编辑器的按键模式 |
| `ui.chat.image_graphics` | 无 | `true` | 布尔值；检测终端图形能力，在支持的终端（Ghostty、kitty、iTerm2 3.7.5+、WezTerm、开启终端图片的 VS Code、Windows Terminal 1.22+）中全彩显示图片；设为 `false` 时以彩色色块渲染。启动时读取 |
| `ui.chat.file_snapshot_inline_chars` | `CHRYS_TUI_FILE_SNAPSHOT_INLINE_CHARS` | `131072` | 整数；单张文件编辑卡片直接内联载入的改动前后总字节上限，超出后展开差异时再读取。`0` 或负数表示不内联载入 |
| `history.prompt.enabled` | `CHRYS_HISTORY_DISABLE` | `true` | 布尔值；跨会话保存与读取输入历史，关闭不删除已有记录。环境变量含义相反：仅精确为 `1` 时禁用 |
| `app.update_check` | `CHRYS_UPDATE_CHECK` | `true` | 布尔值；TUI 每天启动时最多检查一次新版本并在欢迎页提示（不携带个人信息）。`icode run`、`icode acp` 和 `icode serve` 不检查 |
| `workspace.mru_max_entries` | `CHRYS_WORKSPACE_MRU_MAX_ENTRIES` | `20` | 整数；最近使用工作目录的最大保留条数，上限 `100`，`0` 或负数禁用记录 |

### 智能体、模型与请求

当前模型和各用途模型都可填写模型配置的 ID 或唯一名称。已启用的插件模型可在 `model.profile.active` 中填写限定名称，例如 `acme/review-kit:model/review`。会话保存的模型 ID 包含来源摘要，恢复时会核对原始来源。

| YAML 键 | 环境变量 | 默认值 | 类型、取值与效果 |
| --- | --- | --- | --- |
| `agent.default_profile` | `CHRYS_DEFAULT_AGENT` | `Code` | 字符串；下次启动 TUI 的默认智能体（不切换当前会话）；显式 `--agent` 优先 |
| `memory.enabled` | 无 | `false` | 布尔值；为主智能体启用全局与工作区项目的自动记忆（Git 同仓共享，非 Git 按目录隔离；仅用户设置，工作目录设置不可覆盖）。见[自动记忆](../guides/configuration/memory.md#自动记忆) |
| `model.profile.active` | `CHRYS_MODEL_PROFILE` | 未指定 | 字符串；智能体未指定有效 `model.profile_id` 时的后备模型配置。`--model` 优先于此键但仍作后备；ACP 会话中显式切换的模型优先于智能体配置 |
| `model.role.approval_judge` | `CHRYS_MODEL_PROFILE_APPROVAL_JUDGE` | 未指定 | 字符串；自动审批裁判使用的模型配置，未指定时使用当前模型 |
| `model.role.session_title` | `CHRYS_MODEL_PROFILE_SESSION_TITLE` | 未指定 | 字符串。自动标题默认使用当前模型。若当前为插件模型，请在此指定原生模型，否则不会自动生成标题。 |
| `model.role.buddy` | `CHRYS_MODEL_PROFILE_BUDDY` | 未指定 | 字符串。Buddy 默认使用当前模型。若当前为插件模型，请在此指定原生模型，否则 Buddy 只使用预设回复。 |
| `llm.retry.max_transient` | `CHRYS_MAX_TRANSIENT_RETRIES` | `null` | 整数或 `null`；`null` 使用各入口默认值：TUI（含 `icode serve`）和 `icode acp` 为 `10`，`icode run` 和 `icode workflow run` 为 `18`。每次重试退避等待最长 10 分钟。`0` 禁用重试，负数无效，上限 `50` |
| `llm.credential_command.ttl_seconds` | `CHRYS_CREDENTIAL_COMMAND_TTL_SECONDS` | `3600` | 整数；`{{!command}}` 获取凭据的缓存秒数（最小 `60`），过期后在下次请求前重新执行；服务端拒绝该凭据时立即刷新。重启后生效。见[通过命令获取 API 密钥](../guides/configuration/models.md#通过命令获取-api-密钥) |

瞬时错误重试覆盖临时网络故障、超时与限流等可恢复错误。提高重试次数会增加最终失败前的等待时间；该数值不代表整轮任务的总请求次数。

### 审批与工作目录信任

审批模式的差异与配置见[配置审批模式](../guides/configuration/approval.md)。

| YAML 键 | 环境变量 | 默认值 | 类型、取值与效果 |
| --- | --- | --- | --- |
| `approval.default_mode` | `CHRYS_DEFAULT_APPROVAL_MODE` | `manual` | 字符串；`manual`（手动）、`auto`（自动）或 `bypass`（跳过）。修改默认模式不影响当前会话 |
| `approval.allow_git_writes` | `CHRYS_APPROVAL_ALLOW_GIT_WRITES` | `true` | 布尔值；关闭后，Git 仓库内的文件写入和编辑也按当前审批模式处理。工作目录不可覆盖 |
| `approval.auto_review` | `CHRYS_APPROVAL_AUTO_REVIEW` | `direct` | 字符串；`direct`（直接审查）或 `formal`（逐项风险检查），仅在 `auto` 模式下生效。工作目录不可覆盖，无效值回退 `direct`。见[选择自动审查方式](../guides/configuration/approval.md#选择自动审查方式) |
| `approval.baseline_learning_interval_replies` | `CHRYS_APPROVAL_BASELINE_LEARNING_INTERVAL_REPLIES` | `0` | 仅用户设置。设置自动学习的间隔。例如，设为 `3` 时，主智能体每成功保存 3 条回复，iCode 就会学习一次，处理撤销并提出建议。新规则须手动启用。`0` 关闭自动学习。手动编辑设置文件后，在空闲时执行 `/reload`。见[开启自动学习](../guides/configuration/approval.md#开启自动学习) |
| `approval.timeout_seconds` | `CHRYS_APPROVAL_TIMEOUT_SECONDS` | `0` | 整数；TUI 和 ACP 等待人工审批的秒数，`0`（或负数调整为 `0`）表示不超时；超时则拒绝该工具调用。重启后生效 |
| `ui.approval.defer_while_judging` | 无 | `true` | 布尔值；自动审批模式下，TUI 仅在裁判标记风险或评估失败时弹出审批窗口；`false` 表示评估期间立即弹出。`icode acp` 和 `icode run` 忽略此键 |
| `ui.prompt_shortcuts.direct_send` | 无 | `false` | 布尔值；TUI 中完整输入免填或参数齐全的快捷指令名并按 **Enter** 直接发送而不先预览，立即执行 `` !`命令` `` 且不经工具审批（含没有单独信任开关的工作目录/工作区快捷指令及参数、粘贴带入的命令）并应用会话级智能体/模型切换；从候选列表选择、按 **Tab** 或缺参仍先展开。仅用户设置生效；`icode acp` 和 `icode run` 忽略此键 |
| `workdir.config_enabled` | 无 | `false` | 布尔值；是否加载会话主工作目录的 `.chrys/settings.yaml`（须在用户设置中开启） |
| `workdir.hooks_enabled` | 无 | `false` | 布尔值；是否加载工作目录 `.chrys/hooks` 中的 Hooks（须在用户设置中开启，不影响用户级 Hooks） |
| `workdir.skills_enabled` | 无 | `false` | 布尔值；是否加载主工作目录及工作区参考文件夹中的 `.agents/skills`（须在用户设置与智能体设置中同时开启；工作流节点不加载参考文件夹 Skills） |

使用 `/approval bypass` 可切换至绕过模式并保存为默认。若设置了 `CHRYS_DEFAULT_APPROVAL_MODE`，启动时以环境变量为准且设置面板显示为只读；TUI 以绕过模式启动时会显示风险提示。

三项工作目录开关彼此独立且默认关闭，工作目录包含未启用的项时 iCode 会提示。Hooks 见[配置和编写 Hooks](../guides/extensions/hooks.md)，Skills 见[安装和使用 Skills](../guides/extensions/skills.md)。

### 会话与文件恢复

| YAML 键 | 环境变量 | 默认值 | 类型、取值与效果 |
| --- | --- | --- | --- |
| `session.title.auto` | `CHRYS_SESSION_TITLE_AUTO` | `true` | 布尔值；自动调用模型生成会话标题；手动改名后不再自动更新 |
| `storage.session_root_dir` | `CHRYS_SESSION_ROOT_DIR` | 未指定 | 路径字符串；会话存储根目录（默认使用用户配置目录，会话存于其下的 `sessions` 子目录）。支持 `~`，建议写绝对路径 |
| `rollback.snapshots_keep` | `CHRYS_ROLLBACK_SNAPSHOTS_KEEP` | `20` | 整数；每个会话保留的回滚快照数量，最小 `1`，超出时删除较早快照 |
| `mutations.snapshot.max_file_mb` | `CHRYS_MUTATION_SNAPSHOT_MAX_FILE_MB` | `50` | 整数；单个文件备份的大小上限（MiB），`0` 或负数取消限制。超限文件仍记录变更但不备份内容，无法查看差异或还原 |
| `mutations.snapshot.skip_binary` | `CHRYS_MUTATION_SNAPSHOT_SKIP_BINARY` | `true` | 布尔值；是否跳过二进制文件备份；设为 `false` 时仍受单文件大小上限约束 |
| `mutations.snapshot.max_idle_days` | `CHRYS_MUTATION_SNAPSHOT_MAX_IDLE_DAYS` | `0` | 整数；默认 `0` 关闭。设为正整数后，超过该天数未使用的会话会自动清理其文件变更备份（不影响对话历史和 `/rollback` 快照，但不再支持文件还原和差异预览）。相对路径会话目录不执行清理，已删除备份无法恢复。重启后生效 |

修改 `storage.session_root_dir` 不会自动迁移已有会话；目录不可用时将提示并回退到默认路径。迁移步骤见[迁移会话存储位置](../guides/daily-use/sessions.md#迁移会话存储位置)。

### 工具与工作目录变更

| YAML 键 | 环境变量 | 默认值 | 类型、取值与效果 |
| --- | --- | --- | --- |
| `tools.search.respect_gitignore` | 无 | `true` | 布尔值；`grep` 和 `glob` 是否遵循 `.gitignore`。设为 `false` 时仍会跳过隐藏路径并遵循 `.ignore` 等规则 |
| `tools.image.send_limit_kb` | `CHRYS_IMAGE_SEND_LIMIT_KB` | `256` | 整数，`32`–`3072`（超界截断到边界）；单张图片发给模型前的体积上限（KB）。超限图片会自动压缩为 JPEG，会话中历史超限图片在后续轮次也会按此压缩 |
| `tools.ask_user.inline` | `CHRYS_ASK_USER_INLINE` | `false` | 布尔值；TUI 中将智能体提问内联显示在对话流而非弹窗中 |
| `tools.ask_user.timeout_seconds` | `CHRYS_ASK_USER_TIMEOUT_SECONDS` | `900` | 整数或 `null`；等待用户回答的秒数，超时返回超时结果；`0`、负数或用户 YAML 中的 `null` 表示无限等待 |
| `tools.result.ceiling_tokens` | `CHRYS_TOOL_RESULT_CEILING_TOKENS` | `64000` | 整数；单条工具结果传给模型前的最大 token 数。`0` 关闭限制，正数最小 `2000`，负数无效 |
| `workspace.change_notice.enabled` | `CHRYS_WORKSPACE_CHANGE_NOTICE` | `true` | 布尔值；提交新提示词时，向智能体提供自上次提交以来的工作目录文件变更摘要（含外部改动） |
| `workspace.change_notice.max_entries` | `CHRYS_WORKSPACE_CHANGE_NOTICE_MAX_ENTRIES` | `50` | 整数；变更摘要的最大条目数，范围 `1`–`100` |
| `mutations.parallel_implicit_tools` | `CHRYS_PARALLEL_IMPLICIT_TOOLS` | `true` | 布尔值。允许同一会话并行调用 Shell 和 Skill 脚本，也适用于工作流中的智能体节点。设为 `false` 会串行处理这些调用，便于追踪文件改动来源。已转入后台的命令仍可与后续调用并行执行。 |
| `mutations.coordination.enabled` | `CHRYS_MUTATION_COORDINATION` | `true` | 布尔值；协助区分共享工作目录的多个 iCode 会话各自造成的文件改动 |

各工具可能还有自身输出上限（如 MCP 结果、Skill 资源，以及 Shell/Skill 脚本单路输出 32 MiB 上限）；将 `tools.result.ceiling_tokens` 设为 `0` 不会解除工具自身限制。

### 网络工具

以下键用于配置 `web_search` 和 `web_fetch`（默认关闭，且需在智能体中启用）。均无环境变量，仅可在用户 `settings.yaml` 中配置，工作目录设置不可覆盖。用法见[配置网络工具](../guides/configuration/web-tools.md)。

来源列表可写为 YAML 列表或 JSON 数组字符串（TUI 保存时使用 JSON 数组字符串），每项须为确切来源（协议、主机名及可选端口，如 `https://docs.example.com`），不含路径、查询参数、凭据或通配符；无效值会被报告并忽略。

| YAML 键 | 默认值 | 类型、取值与效果 |
| --- | --- | --- |
| `tools.web_search.mode` | `auto` | 字符串或布尔值；`auto` 或 `off`。`auto` 时未配置提供方的智能体默认使用 Exa 公开端点 `https://mcp.exa.ai/mcp`。智能体配置优先 |
| `tools.web_search.num_results` | `8` | 整数，`1`–`20`；每次搜索默认返回结果数。智能体配置优先 |
| `tools.web_search.timeout_seconds` | `30` | 整数，`1`–`120`；单次搜索超时（秒）。智能体配置优先 |
| `tools.web_search.custom_endpoints` | `[]` | 对象列表，每项为 `{"url": "...", "credential_env_names": ["..."]}`；授权 `custom_http` 搜索端点及其允许读取的环境变量，URL 不可重复 |
| `tools.web_search.private_origins` | `[]` | 来源列表；允许解析到私有或非公网地址的搜索端点 |
| `tools.web_search.http_origins` | `[]` | 来源列表；允许通过明文 `http://` 访问的搜索端点 |
| `tools.web_fetch.mode` | `on` | 字符串或布尔值；`on` 或 `off`。智能体配置优先 |
| `tools.web_fetch.max_tokens` | `16000` | 整数，`1`–`64000`；单页返回的最大 token 数。智能体配置优先 |
| `tools.web_fetch.timeout_seconds` | `60` | 整数，`1`–`120`；单次网页读取超时（秒）。智能体配置优先 |
| `tools.web_fetch.private_origins` | `[]` | 来源列表；允许 `web_fetch` 访问的非公网来源 |
| `tools.web_fetch.http_origins` | `[]` | 来源列表；允许 `web_fetch` 通过明文 `http://` 访问的来源 |
| `tools.web_fetch.allowed_origins` | `[]` | 来源列表；非空时，`web_fetch` 仅从这些来源读取 |
| `tools.web_fetch.denied_origins` | `[]` | 来源列表；`web_fetch` 禁止读取的来源，优先级高于其他列表 |
| `tools.web_egress.proxy_url` | 未指定 | 字符串；专供网络工具使用的 `http://` 或 `https://` 代理来源（不含凭据和路径，如 `http://proxy.example.com:8080`）。网络工具忽略 `HTTP_PROXY` / `HTTPS_PROXY` |
| `tools.web_egress.proxy_dns` | `local` | 字符串；`local`（本地解析并仅连公网地址）或 `remote`（交由代理端解析），仅在设置了 `proxy_url` 时生效。见[使用 fake-IP 代理](../guides/configuration/web-tools.md#使用-fake-ip-代理) |

例如，接入 DeepSeek Search API 时，需授权 `https://api.deepseek.com/v1/tools/search` 并在 `credential_env_names` 中列出 `DEEPSEEK_API_KEY`。

### 上下文与轨迹分析

以下键无对应环境变量。

| YAML 键 | 默认值 | 类型、取值与效果 |
| --- | --- | --- |
| `context.warn_threshold_pct` | `0.5` | 数值，`0`–`1`；上下文窗口占用达到该比例时向智能体提示一次（回落后再超会重新提示）。默认 50%，不影响自动压缩触发时机 |
| `trajectory.verify_commands` | 内置常见测试与检查命令 | 字符串；逗号分隔的验证命令词（如 `"pytest,ruff,npm test"`），自定义值替换整份列表；仅用于轨迹分类，不执行命令 |

### 通知

以下键均为布尔值，默认 `true`，无对应环境变量，用于控制 TUI 事件通知：

| YAML 键 | 效果 |
| --- | --- |
| `notifications.enabled` | 事件通知总开关 |
| `notifications.delivery.desktop` | 发送桌面弹窗 |
| `notifications.delivery.sound` | 播放提示音 |
| `notifications.suppress_when_focused` | iCode 处于焦点窗口时暂停通知 |
| `notifications.events.approval_required` | 需要审批时通知 |
| `notifications.events.ask_user` | 智能体需要输入时通知 |
| `notifications.events.turn_complete` | 任务完成时通知 |
| `notifications.events.turn_error` | 任务出错时通知 |

通知仅在总开关、对应事件开关及至少一种发送方式均开启，且未因窗口聚焦而暂停时触发。关闭总开关不会清空其余开关状态。

### 诊断与遥测

**原始 HTTP 日志可能包含完整对话和明文凭据**，仅在排查问题时开启。见[诊断设置](../guides/configuration/settings.md#诊断)。

| YAML 键 | 环境变量 | 默认值 | 类型、取值与效果 |
| --- | --- | --- | --- |
| `log.raw_http_capture` | `CHRYS_DEBUG_LLM_RAW_HTTP_LOG` | `false` | 布尔值；将模型原始 HTTP 请求与响应写入当前会话目录的 `llm_raw_http.jsonl` |
| `otel.enabled` | `CHRYS_OTEL` | `false` | 布尔值；启用 OpenTelemetry 导出 |
| `otel.endpoint` | `CHRYS_OTEL_ENDPOINT` | 未指定 | 字符串；遥测收集器端点。未配置任何端点时追踪和日志保存在本地；标准 OTLP 环境变量优先。配置端点后停止本地保存且失败不回退 |
| `otel.sensitive_data` | `CHRYS_OTEL_SENSITIVE_DATA` | `false` | 布尔值；额外记录提示词、模型回复、工具参数与结果（可能含私密信息） |

遥测详情见 [OpenTelemetry 参考](./opentelemetry.md)。

## 来源优先级

每个键独立按以下顺序取第一个有效值（工作目录设置须满足[工作目录级设置](#工作目录级设置)约束）：

| 优先级 | 来源 |
| --- | --- |
| 1 | 当前会话明确选择、命令行参数或入口固定行为 |
| 2 | 启动进程时的环境变量 |
| 3 | 已启用且允许覆盖的工作目录设置 |
| 4 | 用户设置 |
| 5 | 内置默认值 |

iCode 不读取工作目录或配置目录中的 `.env` 文件。API 密钥、代理（`HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`）、`OTEL_*` 及占位符引用的变量请在启动环境中设置后重启 iCode。

## 值的写法与无效值

- **布尔值**：YAML 中写 `true` / `false`；环境变量接受 `1`/`true`/`yes`/`on` 和 `0`/`false`/`no`/`off`（不区分大小写，例外已在表中注明）。
- **整数**：有上下限的键超界时截断到边界；禁止负数的键会拒绝负值。`0` 或负数的特殊语义以各键说明为准。
- **省略与清空**：未写或空字符串通常不覆盖；要移除某层的设置请删除该键（仍可能继承其他来源的值）。
- **`null`**：标明“整数或 `null`”的键接受 `null`；工作目录文件中的 `null` 不产生覆盖。
- **未知键与无效值**：未知键会被报告并忽略。多数无效值会被忽略并继续向更低优先级查找；但安全、审批与敏感日志相关键（`approval.default_mode`、`approval.auto_review`、`tools.result.ceiling_tokens`、`log.raw_http_capture`、`otel.sensitive_data`）遇到无效值时会直接回退到内置安全默认值，不再向低优先级回退。

## 工作目录级设置

工作目录设置默认关闭，需先在用户 `settings.yaml` 中开启（或在 TUI“设置 → 安全管控”中开启“加载工作目录设置”）：

```yaml
workdir:
  config_enabled: true
```

工作目录文件仅允许配置下表中的键。有方向限制的键以用户 YAML 的值（未设时以内置默认值，其中 `llm.retry.max_transient` 按当前入口默认值）为基准校验，超出方向限制的值会被忽略。环境变量不参与基准比较，但优先级仍高于工作目录设置。

| 工作目录可配置的键 | 允许的覆盖方向 |
| --- | --- |
| `llm.retry.max_transient` | 仅可减少或保持重试次数 |
| `tools.result.ceiling_tokens` | 仅可降低或保持上限；仅当用户设置已为 `0`（无限制）时工作目录才能写 `0` |
| `session.title.auto` | 可关闭；不可重新开启用户已关闭的选项 |
| `mutations.parallel_implicit_tools` | 可关闭；不可重新开启用户已关闭的选项 |
| `mutations.coordination.enabled` | 可开启；不可关闭用户已开启的选项 |
| `workspace.change_notice.enabled` | 可开启；不可关闭用户已开启的选项 |
| `workspace.change_notice.max_entries` | `1`–`100` 范围内覆盖 |
| `context.warn_threshold_pct` | `0`–`1` 范围内覆盖 |
| `trajectory.verify_commands` | 可替换验证命令列表 |

网络工具键（`tools.web_search.*`、`tools.web_fetch.*`、`tools.web_egress.*`）不在此白名单中，工作目录无法启用网络搜索或放宽网络访问范围。

示例（`.chrys/settings.yaml`）：

```yaml
llm:
  retry:
    max_transient: 3
```

若用户未配置重试次数，此设置生效为 `3`；若用户已设为 `1`，则 `3` 会被拒绝并维持 `1`。不允许的键、超限值或未知键会提示并忽略，其余有效键照常生效。

## 启动入口的差异

| 入口 | 与设置文件有关的行为 |
| --- | --- |
| `icode`（TUI） | 应用界面、输入和通知设置；默认智能体取自 `agent.default_profile` |
| `icode run` | 固定跳过审批且不等待用户回答，不受默认审批模式和提问超时影响 |
| `icode acp` | 初始智能体与审批模式由 `--agent`、`--approval` 决定（默认 `Code`、`manual`）；提问默认无限等待，可用 `--ask-user-timeout` 设置超时 |
| `icode serve` | 在浏览器中提供 TUI；配置文件和环境变量均取自运行服务的主机 |

## 设置未生效时

1. 确认文件路径正确，保存后运行 `/reload`（需要重启的设置请重启 iCode）。
2. 检查是否存在更高优先级的来源（如环境变量或 CLI 参数）。
3. 若为工作目录设置，确认已在用户设置中开启加载，且键名与覆盖方向符合白名单。
4. 查看启动或 `/reload` 报告的警告信息，按[值的写法与无效值](#值的写法与无效值)排查。

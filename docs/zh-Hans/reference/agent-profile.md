# 智能体配置文件参考

智能体配置文件是保存在本机的 YAML 文件，用于定义智能体的名称、指令、模型、工具、审批策略、Skills、记忆、上下文压缩和子智能体。本页列出文件加载规则以及所有公开字段、默认值和约束。

通过 TUI 配置智能体见[配置智能体](../guides/configuration/agents.md)；手工编辑 YAML 时以本页为准。

## 用户智能体配置目录

用户智能体配置文件存放在以下目录：

| 平台 | 目录 |
| --- | --- |
| macOS / Linux | `~/.chrys/agents/` |
| Windows | `%APPDATA%\chrys\agents\` |

iCode 仅加载目录中扩展名为 `.yaml` 或 `.yml` 的非隐藏文件，建议使用 UTF-8 编码。无效配置会被跳过并在启动日志中记录警告，不影响其他配置加载。

iCode 在启动和执行 `/reload` 时加载配置；手工增删改文件后，在空闲时执行 `/reload` 或重启即可生效。

## 配置文件命名和规范化

每个智能体配置必须包含 `name`。`name` 用作文件名，须为合法的跨平台文件名（不能包含路径分隔符、冒号、控制字符或 `* ? " < > |`，不能为 `.`、`..` 或 Windows 保留设备名）。

加载用户配置时，iCode 会按以下规则规范化文件（如需保留原格式，请先备份）：

- 文件名不是 `<name>.yaml` 时，重命名为 `<name>.yaml`（含 `.yml` 转 `.yaml`）。
- 缺少 `id` 时自动分配稳定 ID 并重写文件（重写不保留原注释和格式）。
- 目标文件名已被其他配置占用时，冲突文件不会加载，并会被重命名为带 `.conflict` 后缀的文件。

发生冲突时，可对比 `<name>.yaml` 与 `.conflict` 文件保留所需版本；如需两者共存，将其中一个修改 `name`、删除 `id` 并改回 `.yaml` 扩展名，重启后会自动分配新 ID。

## 覆盖内置智能体

内置智能体的 `name` 为 `Code`、`QA`、`Explore` 和 `General`。通过 TUI 保存对内置智能体的修改，或在[用户智能体配置目录](#用户智能体配置目录)中创建同名 YAML 文件，都会覆盖对应的内置智能体。

覆盖内置智能体时，`instructions` 和 `compaction.last_words_template` 始终使用当前安装版本的内置值，其余字段取自用户文件（不与内置默认值合并）。如需自定义提示词，请克隆内置智能体并使用新的名称和 ID。删除用户配置文件并重启即可恢复内置配置。

## 基础配置示例

`name` 为必填字段，建议同时填写 `display_name`、`description` 和 `instructions`。例如，创建一个代码审查智能体 `Reviewer.yaml`：

```yaml
name: Reviewer
display_name: 代码审查
description: 检查代码质量和潜在缺陷
instructions: |
  阅读相关代码和测试。
  优先报告会影响用户的缺陷，并给出文件位置。
tools:
  builtins:
    - filesystem.read
    - search
```

示例省略了 `id`，首次加载时 iCode 会自动分配并回写。保存到[用户智能体配置目录](#用户智能体配置目录)后，运行以下命令确认加载成功：

```bash
icode agent list
```

若列表中出现“代码审查”，即表示加载成功；否则请查看启动日志中的解析或校验警告。

## 顶层字段说明

> **YAML 类型要求**：字符串字段中的纯数字或布尔字面量须加引号（如 `id: "123"`、`display_name: "2024"`）；布尔字段请使用标准 YAML 的 `true`/`false`；列表字段必须写成 YAML 列表。类型不匹配或值越界会导致整份智能体配置被跳过。

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `name` | 字符串 | 必填 | 配置名称及规范文件名主体；子智能体引用此值。 |
| `id` | 字符串 | 自动分配 | 稳定标识符。省略或留空时自动分配 12 位十六进制 ID（与内置智能体同名时沿用其 ID）。复制配置新建智能体时请删除原 `id`。 |
| `display_name` | 字符串 | 空 | 显示名称。 |
| `description` | 字符串 | 空 | 用途说明，也作为子智能体未设置 `tool_description` 时的默认描述。 |
| `sub_agent_only` | 布尔值 | `false` | 为 `true` 时不可选作主智能体，仅可作为子智能体调用。外部 ACP 智能体强制为 `true`。 |
| `instructions` | 字符串或字符串列表 | 空 | 智能体的主要行为指令（列表按行拼接）。外部 ACP 智能体忽略此字段。 |
| `model` | 对象 | `{}` | 绑定模型配置，见 [model](#model)。 |
| `tools` | 对象 | `{}` | 内置工具、MCP、Shell 过滤与网络工具，见 [tools](#tools)。 |
| `extensions` | 字符串列表 | `[]` | 要加载的 Python 扩展 ID 列表，见 [extensions](#extensions)。 |
| `approval` | 对象 | 见下文 | 工具调用初始审批级别，见 [approval](#approval)。 |
| `skills` | 对象 | 见下文 | Skill 来源与内嵌 Skill，见 [skills](#skills)。 |
| `memory` | 对象 | `{}` | 自动加载的参考文件，见 [memory](#memory)。 |
| `compaction` | 对象 | 见下文 | 上下文压缩配置，见 [compaction](#compaction)。 |
| `sub_agents` | 对象 | 见下文 | 可调用的子智能体列表，见 [sub_agents](#sub_agents)。 |
| `acp` | 对象 | 未启用 | 出现此字段即成为外部 ACP 智能体（含 `acp: {}` 或空值，但缺少 `command` 无法启动），见 [acp](#acp)。 |

## model

绑定指定的模型配置：

```yaml
model:
  profile_id: 0123456789ab
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `profile_id` | 字符串 | 空 | 要绑定的模型配置 ID（可通过 `icode model list` 查看）。 |

省略、留空或找不到对应 ID（同时记录警告）时，主智能体使用当前会话生效的模型，子智能体继承父智能体实际使用的模型。模型配置见[配置模型](../guides/configuration/models.md)。

## tools

```yaml
tools:
  builtins:
    - filesystem.read
    - search
    - shell
  mcp: []
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `builtins` | 字符串列表 | `[]` | 启用的内置工具类别，可用值见[类别和名称概览](./tool-kinds-and-names.md#类别和名称概览)中“内置”为“是”的行。内置智能体默认不包含 `web_search` 和 `web_fetch`；每个智能体自带 `sleep`，无需列出。 |
| `mcp` | 对象列表 | `[]` | MCP 服务器配置，见 [tools.mcp](#toolsmcp)。 |
| `shell_filter` | 字符串或对象 | 未设置（不过滤） | 限制 Shell 可执行的命令，见 [tools.shell_filter](#toolsshell_filter)。 |
| `web_search` | 对象 | 未设置（用用户设置） | `web_search` 模式与搜索提供方，见 [tools.web_search](#toolsweb_search)。 |
| `web_fetch` | 对象 | 未设置（用用户设置） | `web_fetch` 模式与限制，见 [tools.web_fetch](#toolsweb_fetch)。 |

### tools.mcp

每个条目配置一个 MCP 服务器。`name`（同一智能体内不区分大小写唯一）和 `transport` 必填；HTTP 连接需 `url`，STDIO 连接需 `command`。

STDIO 示例：

```yaml
tools:
  mcp:
    - name: local-server
      transport: stdio
      command: python
      args: ["-m", "example_mcp_server"]
      env:
        API_KEY: "{{MCP_API_KEY}}"
        LOG_LEVEL: info
```

HTTP 示例：

```yaml
tools:
  mcp:
    - name: remote-server
      transport: http
      url: https://example.com/mcp
      headers:
        Authorization: "Bearer {{MCP_API_TOKEN}}"
```

`env` 和 `headers` 支持直接填写值、`{{ENV_VAR}}` 环境变量引用和 `{{!command}}` 命令输出（见[通过命令获取 API 密钥](../guides/configuration/models.md#通过命令获取-api-密钥)）。`env` 中变量缺失/为空或命令失败会导致连接失败；`headers` 仅在 `resolve_header_templates: true` 时解析占位符并适用此规则。

| 字段 | 类型 | 默认值 | 适用 | 说明 |
| --- | --- | --- | --- | --- |
| `name` | 字符串 | 必填 | 通用 | 服务器名称。 |
| `transport` | `http` 或 `stdio` | 必填 | 通用 | 传输方式。 |
| `enabled` | 布尔值 | `true` | 通用 | 是否连接并提供该服务器能力。 |
| `description` | 字符串 | 空 | 通用 | 备注信息，不发送给智能体。 |
| `tool_name_prefix` | 字符串 | 空 | 通用 | 为工具名添加 `<前缀>_`。仅限字母、数字、下划线和连字符，须以字母或数字起止，拼接后总长不超过 64 字符（启用按需加载时前缀本身不超过 49 字符）。 |
| `allowed_tools` | 字符串列表或 `null` | `null` | 通用 | `null` 允许全部工具，`[]` 禁用全部，列表仅允许指定工具。 |
| `use_progressive_disclosure` | 布尔值 | `false` | 通用 | 为 `true` 时按需加载允许的工具（`allowed_tools` 为 `[]` 时不可开启）。 |
| `always_load` | 字符串列表 | `[]` | 通用 | 按需加载时初始可见的工具（须包含在 `allowed_tools` 中，关闭按需加载时必须为空）。 |
| `load_prompts` | 布尔值 | `true` | 通用 | 是否将服务器提示词模板加载为工具。 |
| `expose_instructions` | 布尔值 | `true` | 通用 | 是否将服务器使用说明注入模型上下文。 |
| `timeout` | 正整数或 `null` | `null` | 通用 | 单次 MCP 请求超时秒数，`null` 为默认 30 秒，须大于 `0`。 |
| `max_tool_result_tokens` | 整数或 `null` | `null` | 通用 | 单次工具文本结果上限；`null` 默认 `8000` token，`0` 取消此限制，正整数须至少 `100`。 |
| `command` | 字符串 | 空 | STDIO | 服务器可执行文件名或路径（勿在此拼接参数）。 |
| `args` | 字符串列表 | `[]` | STDIO | 传给服务器进程的参数列表。 |
| `cwd` | 字符串 | 空 | STDIO | 启动目录，留空使用当前会话工作目录；支持相对路径、`~/`、绝对路径及 `{{ENV_VAR}}`（不支持 `{{!command}}`，不能含 NUL）。见[选择工作目录](../guides/extensions/mcp.md#选择工作目录)。 |
| `env` | 字符串对象 | `{}` | STDIO | 传给服务器进程的环境变量（HTTP 忽略）。 |
| `encoding` | 字符串或 `null` | `null` | STDIO | 标准输入输出编码，通常留空。 |
| `url` | 字符串 | 空 | HTTP | 以 `http://` 或 `https://` 开头的服务器 URL。 |
| `headers` | 字符串对象 | `{}` | HTTP | HTTP 请求头。 |
| `resolve_header_templates` | 布尔值 | `true` | HTTP | 是否解析 `headers` 中的 `{{ENV_VAR}}` 和 `{{!command}}`；`false` 按字面发送。 |
| `verify_ssl` | 布尔值 | `true` | HTTP | 是否校验证书；关闭会降低安全性。 |
| `bypass_proxy` | 布尔值 | `false` | HTTP | 是否绕过环境变量中的 HTTP/HTTPS 代理直连。 |
| `terminate_on_close` | 布尔值或 `null` | `null` | HTTP | 关闭连接时是否请求终止远程会话，`null` 默认 `true`。 |

`allowed_tools` 和 `always_load` 填写服务器提供的原始工具名；`tool_name_prefix` 会改变智能体调用和 `approval.overrides` 使用的名称，详见 [MCP 工具名称](./tool-kinds-and-names.md#mcp-工具名称)。连接测试与排错见[连接 MCP 服务器](../guides/extensions/mcp.md)。

### tools.shell_filter

`shell_filter` 仅作用于 `shell` 类别工具，省略或设为 `unrestricted` 时不进行过滤。Shell 调用先经过[审批](#approval)，通过后再由 `shell_filter` 检查命令；被阻止时直接返回工具错误，不启动 Shell 进程。

可使用预设（直接写预设名或在对象中写 `preset`，效果相同）：

```yaml
tools:
  shell_filter: read_only
```

```yaml
tools:
  shell_filter:
    preset: read_only
```

| 预设 | 行为 |
| --- | --- |
| `read_only` | 仅允许内置命令列表（如 `ls`、`cat`、`rg`、`git`、`python`、`curl`、PowerShell `Get-Content` 等），并阻止未加引号的重定向与命令替换。不检查参数、子命令或脚本内容，**不保证只读，也不是安全沙箱**。 |
| `unrestricted` | 不过滤 Shell 命令（与省略相同）。 |

仅支持上表中的预设名；其他值会导致该智能体配置无效并被跳过。

自定义过滤规则使用对象形式：

```yaml
tools:
  shell_filter:
    mode: whitelist
    commands: [git, rg]
    allow_redirections: false
    allow_subshells: false
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `preset` | `read_only`、`unrestricted` 或空 | 空 | 选择预设；有效预设优先于其余自定义字段。 |
| `mode` | `whitelist` 或 `blacklist` | `whitelist` | `whitelist` 仅允许 `commands` 中的命令；`blacklist` 阻止 `commands` 中的命令。 |
| `commands` | 字符串列表 | `[]` | 可执行文件名名单（区分大小写；使用绝对路径时需写完整路径）。为空时不生效。 |
| `allow_redirections` | 布尔值 | `true` | 是否允许未加引号的 `>`、`>>`、`<`。 |
| `allow_subshells` | 布尔值 | `true` | 是否允许未加引号的 `$()` 和反引号命令替换。 |

对于以 `|`、`&&`、`||`、`;` 连接的复合命令，iCode 会逐段检查，所有子命令均符合规则才放行。例如上例允许 `rg foo .`，但阻止 `rg foo . | less`。

### tools.web_search

配置 `web_search` 工具（仅当 `builtins` 包含 `web_search` 时生效）；省略的字段继承[网络工具用户设置](./settings.md#网络工具)。详见[配置网络工具](../guides/configuration/web-tools.md)。

```yaml
tools:
  builtins: [filesystem.read, search, web_search]
  web_search:
    mode: auto
    fallback_chain: [primary, backup]
    num_results: 8
    timeout_seconds: 30
    providers:
      primary:
        type: tavily
        api_key_env: TAVILY_API_KEY
      backup:
        type: duckduckgo_html
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `mode` | `auto`、`provider`、`off` 或布尔值 | 用户设置（`auto`） | `auto`：未配置提供方时使用 Exa 公开端点，配置 `providers` 时须设置 `fallback_chain`；`provider`：仅使用 `provider` 指定的单一提供方（不可同时设置 `fallback_chain`）；`off`：关闭。`true` 同 `auto`，`false` 同 `off`。 |
| `provider` | 字符串 | 未设置 | `provider` 模式下使用的提供方 ID（须在 `providers` 中定义）。 |
| `fallback_chain` | 字符串列表 | 未设置 | `auto` 模式下按顺序尝试的提供方 ID（最多 5 个，不可重复）。 |
| `providers` | 对象 | 未设置 | 自定义 ID 为键的提供方映射（ID 以小写字母开头，仅含小写字母、数字、`_`、`-`，最长 64 字符）。 |
| `num_results` | 整数 | 用户设置（`8`） | 默认每次搜索返回结果数，`1`–`20`。 |
| `timeout_seconds` | 整数 | 用户设置（`30`） | 单次搜索超时秒数，`1`–`120`。 |

若模式与字段组合不匹配（如 `provider` 模式未填 `provider` 或引用不存在的 ID），该智能体不会加载网络工具并显示警告。

`providers` 条目字段：

| 字段 | 适用于 | 说明 |
| --- | --- | --- |
| `type` | 全部 | 必填。免密钥：`exa_mcp`、`bing_html`、`duckduckgo_html`、`keenable`；需密钥 API：`tavily`、`brave`、`exa`；自定义：`custom_http`。 |
| `api_key_env` | `tavily`、`brave`、`exa` | 必填，存放 API 密钥的环境变量名（这三种类型不接受其他字段）。 |
| `preset` | `custom_http` | `searxng` 或 `serpapi`，自动补全请求/响应映射（`serpapi` 同时设置 `endpoint` 和 `auth`）；显式填写的字段优先。 |
| `endpoint` | `custom_http` | 搜索端点 URL（须在用户设置 `tools.web_search.custom_endpoints` 中授权该 URL 及所读环境变量）。 |
| `method` | `custom_http` | `GET`（默认）或 `POST`。 |
| `auth` | `custom_http` | 包含 `location`（`header`、`query` 或默认 `none`）、`name`、`key_env` 和可选 `prefix`（如 `"Bearer "`）。`header` 模式下 `name` 仅限 `Authorization`、`X-API-Key` 或 `X-Subscription-Token`。 |
| `headers` | `custom_http` | 仅限 `Accept` 和 `Content-Type`（须为 `application/json`）；密钥请通过 `auth` 传递。 |
| `request` | `custom_http` | `query_params` 与 `POST` 时的 `json`。支持 `{$input: query}`、`{$input: limit}`、`{$input: allowed_domains}`、`{$input: blocked_domains}` 及 `{$env: NAME}` 占位符。 |
| `response` | `custom_http` | JSON Pointer：`results_pointer` 和 `url_pointer`（无预设时必填），可选 `title_pointer` 和 `snippet_pointer`。 |

`exa_mcp`、`bing_html`、`duckduckgo_html`、`keenable` 仅接受 `type`。DeepSeek Search API 完整示例见[配置网络工具](../guides/configuration/web-tools.md#deepseek-search-api)。

### tools.web_fetch

配置 `web_fetch` 工具（仅当 `builtins` 包含 `web_fetch` 时生效）；省略的字段继承[网络工具用户设置](./settings.md#网络工具)。

```yaml
tools:
  builtins: [filesystem.read, search, web_search, web_fetch]
  web_fetch:
    mode: on
    max_tokens: 16000
    timeout_seconds: 60
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `mode` | `on`、`off` 或布尔值 | 用户设置（`on`） | `on`（或 `true`）启用，`off`（或 `false`）关闭。 |
| `max_tokens` | 整数 | 用户设置（`16000`） | 单页返回最大 token 数，`1`–`64000`。 |
| `timeout_seconds` | 整数 | 用户设置（`60`） | 单次网页读取超时秒数，`1`–`120`。 |

代理、来源列表与自定义端点授权只能在用户设置中配置，详见[网络工具](./settings.md#网络工具)。

## extensions

```yaml
extensions:
  - tracker
```

智能体按顺序加载的 [Python 扩展](../guides/extensions/python-extensions.md) ID 列表。未安装的扩展不会阻止智能体启动，但会显示警告。

## approval

`approval` 定义工具调用的**初始审批级别**（决定是否进入审批流程）；进入审批后如何处理由会话的**审批模式**决定。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `default` | `auto`、`require` 或 `skip` | 未匹配 `overrides` 时的默认审批级别。 |
| `overrides` | 对象 | 按工具类别或工具名称覆盖审批级别。 |

未配置 `approval` 时的默认值：

```yaml
approval:
  default: auto
  overrides:
    shell: require
    filesystem.write: require
    todo: skip
```

### 审批级别

| 值 | 行为 |
| --- | --- |
| `require` | 初始需要审批。 |
| `auto`、`skip` | 初始无需审批（当前行为相同）。 |

工具调用按以下顺序判定：

1. 根据 `default` 和 `overrides` 得出初始审批级别。
2. 应用安全规则调整：访问敏感目标的 Shell 命令与文件操作提升为需要审批；已知安全的只读 Shell 命令及会话 Git 仓库内的非敏感文件写入可直接放行（关闭设置中的“允许直接修改 Git 仓库内的文件”后按当前审批模式处理）。
3. 仍需审批的调用交由当前会话审批模式处理（用户确认、裁判模型判断或跳过）。详见[配置审批模式](../guides/configuration/approval.md)。

### 覆盖规则

工具类别和名称见[工具类别和名称](./tool-kinds-and-names.md)。`overrides` 的键支持三种粒度，匹配优先级从高到低（与 YAML 书写顺序无关）：

1. `<工具类别>.<工具名称>`（如 `filesystem.write.write_file`）
2. `<工具名称>`（如 `write_file`）
3. `<工具类别>`（如 `shell`）
4. `default`

与工具类别同名的键始终按类别匹配；如需匹配与类别同名的具体工具（如名为 `search` 的 MCP 工具），请写 `<类别>.<名称>`（如 `mcp.search`）。例外：`web_search` 和 `web_fetch` 同时匹配该类别及任意同名工具（例如名为 `web_search` 的 MCP 工具）。

示例：

```yaml
approval:
  default: auto
  overrides:
    filesystem.write: require
    filesystem.write.write_file: auto
```

上例中 `write_file` 匹配 `filesystem.write.write_file`（`auto`），其余写文件工具匹配 `filesystem.write`（`require`），其他工具取 `default`（`auto`）。

省略 `overrides` 时采用默认覆盖项（`shell: require`、`filesystem.write: require`、`todo: skip`）；显式写 `overrides: {}` 可清空默认覆盖项。

以下工具即使 `default: auto` 也默认需要审批，除非在 `overrides` 中显式放行：

- `run_skill_script`（可通过 `skill`、`run_skill_script` 或 `skill.run_skill_script` 覆盖）
- `web_search` 和 `web_fetch` 类别工具
- [Python 扩展](../guides/extensions/python-extensions.md)中未由作者标记为安全直行的工具（可通过 `extension.<ID>` 或具体工具名覆盖）

## skills

```yaml
skills:
  paths:
    - ./team-skills
  script_timeout: 300
  script_extensions: [.py, .sh, .ps1]
  auto_load_user_agents_skills: true
  auto_load_cwd_agents_skills: true
  inline:
    - name: release-notes
      description: 根据提交记录起草面向用户的发布说明
      instructions: |
        读取变更并按新增、修复和兼容性变化分类。
      resources:
        - name: style-guide
          description: 发布说明的写作规则
          content: |
            使用简短标题，只描述用户可观察的变化。
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `paths` | 字符串列表 | `[]` | 额外的 Skill 搜索根目录（最多向下查两层寻找 `SKILL.md`；支持相对工作目录路径和 `~`）。 |
| `inline` | 对象列表 | `[]` | 内嵌在配置中的 Skill，见下表。 |
| `script_timeout` | 正整数 | `300` | Skill 脚本最长运行秒数。 |
| `script_extensions` | 字符串列表 | `[.py, .sh, .ps1]` | 允许运行的脚本扩展名（需本机已安装对应解释器）。 |
| `auto_load_user_agents_skills` | 布尔值 | `true` | 是否加载用户级共享 Agent Skills 目录。 |
| `auto_load_cwd_agents_skills` | 布尔值 | `true` | 是否加载主工作目录及工作区参考文件夹中的 `.agents/skills`（同时需开启设置中的 `workdir.skills_enabled`；工作流节点不加载参考文件夹 Skills）。 |

iCode 用户 Skill 目录始终加载；其余自动加载目录可通过对应 `auto_load_*` 开关控制。各目录路径见 [Skill 安装位置](../guides/extensions/skills.md#skill-安装位置)。

同名 Skill 优先级从高到低：`paths`（靠前优先）> iCode 用户目录 > 用户级共享 Agent Skills 目录 > 当前工作目录 > 工作区参考文件夹（按工作区顺序）> `inline`（靠前优先）。同一搜索根目录下请勿放置多个同名 Skill。

> **注意**：Skill 脚本在本机运行。启用[进程沙箱](../guides/configuration/file-sandbox.md)后，脚本的文件访问受沙箱规则限制。启用前请审查 `SKILL.md` 和脚本内容，只加载可信 Skill。

### skills.inline

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `name` | 字符串 | 必填 | 1–64 字符，仅限小写字母、数字和连字符（连字符不能连续或位于首尾）。 |
| `description` | 字符串 | 必填 | 非空，最长 1024 字符，用于帮助智能体判断何时加载。 |
| `instructions` | 字符串或字符串列表 | 空 | 加载后提供给智能体的说明（列表按行拼接）。 |
| `resources` | 对象列表 | `[]` | 内嵌文本资源，见下表。 |

| `resources` 子字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `name` | 字符串 | 必填 | 资源标识（非文件路径），同一 Skill 内不区分大小写唯一。 |
| `description` | 字符串 | 空 | 资源说明。 |
| `content` | 字符串 | 空 | 文本内容；为空的资源会被忽略。 |

内嵌 Skill 不支持文件资源或脚本；如需使用，请创建目录 Skill。详见[安装和使用 Skills](../guides/extensions/skills.md)。

## memory

```yaml
memory:
  files:
    - AGENTS.md
    - docs/working-directory-context.md
  folders:
    - docs/reference
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `files` | 字符串列表或 `null` | `[]` | 要加载的单个 `.md` 或 `.txt` 文件；`null` 表示不加载。 |
| `folders` | 字符串列表或 `null` | `[]` | 扫描其中 `.md` 和 `.txt` 文件的目录；`null` 表示不加载。 |

路径可为绝对路径或相对当前工作目录（相对路径不可指向工作目录之外）。主智能体和工作流节点加载记忆；子智能体不加载记忆。扫描深度、文件数与总 token 上限见[配置记忆](../guides/configuration/memory.md)。

## compaction

配置压缩当前任务时生成的续接信息（Last Words）；不影响较早工具结果或已完成轮次的摘要。

```yaml
compaction:
  last_words_template: |
    优先保留复现步骤、关键日志和仍待验证的假设。
  last_words_max_output_tokens: 20000
  phase4_side_call_token_budget: -1
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `last_words_template` | 字符串 | 空 | 附加到固定 Last Words 要求后的补充说明，用于强调需保留的内容，不替换固定格式。 |
| `last_words_max_output_tokens` | 整数 | `20000` | Last Words 最大输出 token 数（不超过当前模型输出上限）。 |
| `phase4_side_call_token_budget` | 整数或 `null` | `-1` | 单轮任务内生成 Last Words 额外请求的累计估算输入 token 预算。`-1` 或 `null` 不限，`0` 禁用，正整数为上限（不能小于 `-1`）。 |

`compaction` 不提供手动触发阈值，iCode 按模型上下文窗口、最大输出 token 数与安全余量自动触发。详见[配置上下文压缩](../guides/configuration/compaction.md)。

## sub_agents

```yaml
sub_agents:
  max_total_concurrency: 3
  agents:
    - profile: Explore
      tool_name: explore
      tool_description: 搜索并分析相关代码
      max_concurrency: 3
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `max_total_concurrency` | 正整数 | `3` | 所有子智能体调用合计的最大并发数。 |
| `agents` | 对象列表 | `[]` | 允许调用的子智能体列表。 |
| `agents[].profile` | 字符串 | 必填 | 填写已加载智能体的 `name`。缺少 `profile` 会报配置错误。不可引用自身。多次引用同一配置时需使用不同别名。 |
| `agents[].tool_name` | 字符串 | 子智能体 `name` | `sub_agent` 使用的调用别名。同一父智能体内唯一，单行，首尾无空白。 |
| `agents[].tool_description` | 字符串 | 子智能体 `description` | 帮助父智能体判断何时调用。 |
| `agents[].max_concurrency` | 正整数 | `3` | 此子智能体的最大并发数。 |

迁移时可保留已有的 `tool_name` 和 `tool_description`。支持 `docs-v2`、`code.review` 和 `代码检查` 等别名。若配置报错，按条目补齐 `profile`，将并发上限改为正整数，避开重复名、内建工具名、`web_search` 和 `web_fetch`。改名后同步更新自定义提示、钩子和审批规则。详见[子智能体工具名称](./tool-kinds-and-names.md#子智能体工具名称)。

非 ACP 子智能体内部的工具调用沿用父智能体的 `approval` 配置，其自身的 `approval` 不生效。非 ACP 子智能体向父智能体返回最终回复（最终回复无文本时返回其全部输出文本）；ACP 子智能体的返回内容由 [`result_mode`](#acp) 决定。详见[配置智能体](../guides/configuration/agents.md#为智能体配置子智能体)。

## acp

顶层出现 `acp` 时，该配置成为外部 ACP 智能体，且强制仅作为子智能体使用。外部进程决定其指令、模型和工具；当前配置中的 `instructions`、`model.profile_id`、`tools`、`extensions`、`skills`、`memory`、`compaction`、`approval` 和 `sub_agents` 均不生效。

```yaml
name: ExternalReviewer
display_name: 外部审查智能体
description: 通过 ACP 调用外部审查程序
acp:
  command: example-agent
  args: [acp]
  env:
    API_KEY: "{{EXAMPLE_API_KEY}}"
  result_mode: last_segment
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `command` | 字符串 | 空 | 启动外部智能体的可执行文件名或路径（启动必填，不能含 NUL，勿拼接参数）。 |
| `args` | 字符串列表 | `[]` | 传给进程的参数列表（不能含 NUL）。 |
| `env` | 字符串对象 | `{}` | 传给进程的环境变量（名称不区分大小写唯一；`CHRYS_ACP_SUBAGENT_DEPTH` 为保留变量）。 |
| `cwd` | 字符串 | 空 | 工作目录；留空使用当前会话工作目录，相对路径以此目录为基准，支持 `{{ENV_VAR}}`。 |
| `allow_external_cwd` | 布尔值 | `false` | 是否允许在当前会话工作目录、会话附加文件夹及其子目录之外启动。为 `false` 时，越界 `cwd` 会报错拒绝启动。仅校验启动目录，不限制进程的文件权限。 |
| `session_mode` | 字符串 | 空 | 请求外部智能体使用的会话模式 ID。 |
| `model_id` | 字符串 | 空 | 请求外部智能体使用的模型 ID（不支持时回退）。 |
| `config_options` | 对象 | `{}` | 外部智能体配置项（键为非空字符串，值为字符串或布尔值）。 |
| `best_effort_options` | 布尔值 | `false` | 是否忽略外部智能体不支持的会话模式和配置项并继续连接。 |
| `result_mode` | `last_segment` 或 `transcript` | `last_segment` | 向父智能体返回最后一段消息，或完整对话记录。 |
| `handshake_timeout_seconds` | 数字 | `30.0` | 启动、初始化和建会话超时秒数，须大于 `0`（无效值回退默认并告警）。 |
| `idle_timeout_seconds` | 数字 | `600.0` | 调用期间无活动超时秒数，`0` 表示不限时，不可为负（无效值回退默认并告警）。 |

`allow_external_cwd` 为 `false` 时，允许的目录范围包括当前会话工作目录、工作区参考文件夹（或 ACP 客户端提供的会话文件夹列表）以及它们的子目录。

`command`、`args`、`env` 值和 `cwd` 均支持 `{{ENV_VAR}}`（变量缺失或为空时启动失败）；`args` 和 `env` 值还支持 `{{!command}}`（每次启动运行，`command` 和 `cwd` 不支持）。详见[配置外部 ACP 智能体](../guides/extensions/external-acp-agents.md)。

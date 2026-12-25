# 插件与 Bundle

用插件把团队常用的 Skill、快捷指令、Agent、模型、MCP 服务、Python 扩展、工作流和脚本 Hook 放在一起，按项目启用或全局共享。例如，团队可以把代码评审规则写成 Skill，再用快捷指令生成评审摘要。

插件用 `icode.plugin.yaml` 声明组件。`icode plugin pack` 把清单和包内文件打成一个可分发的 **Bundle**（`.icode-plugin.zip`）。你也可以直接从本地目录、本地 ZIP、HTTPS ZIP 或 Git 仓库安装。

安装前，用 `icode plugin validate` 校验清单，用 `icode plugin inspect` 查看组件和依赖。这两个命令都不会运行包内代码。安装时选择 `user`（全局）或 `workdir`（工作区主目录），用 `--out` 预览变更，确认后用 `apply` 一次性提交。

聊天和工作流分别按各自的主工作目录解析插件 Agent、模型和工具绑定。用 `icode -s` 恢复会话时，即使默认插件 Agent 已停用，仍可使用会话中保存的可用 Agent。如果插件登记文件缺失或不可读，已有插件绑定的会话无法重载、恢复，也无法在同一工作目录用 `/new` 或 `/clear` 重新开始。请修复登记状态后重试。只使用原生组件的会话和工作流可以继续运行。

## 最小清单示例

在 `review-text/` 下创建清单 `icode.plugin.yaml`。

```yaml
plugin_api: 1
id: acme/review-text
version: 1.0.0
settings:
  max_findings: {type: integer, default: 10, minimum: 1}
components:
  skill/review:
    path: skills/review
  shortcut/summary:
    path: shortcuts/summary.md
    alias: summary
```

在 `review-text/skills/review/SKILL.md` 中写入评审规则。

```markdown
---
name: review
description: 评审代码变更，查找影响用户的行为变化。
---
逐项说明触发条件、用户影响和建议的修复方式。
```

在 `review-text/shortcuts/summary.md` 中写入一句提示词，例如「按影响程度汇总本次评审发现，并列出相关文件。」快捷指令可用独占一行的 `---` 分隔前言与正文，只有正文作为模板。清单和包内前言按 JSON 规则识别标量，拒绝重复键、锚点和显式标签。`on` 是字符串，布尔值写 `true` 或 `false`。

示例中的 `max_findings` 用来演示设置的校验和保存。两个纯文本组件都不读取它。要限制摘要条数，请直接把要求写进提示词。

## 选择组件

运行 `icode plugin inspect ./review-text` 查看每个组件是否受支持、是否默认启用。加上 `--json` 可以读取以下字段。

| 字段 | 含义 |
| --- | --- |
| `manifest.components[].supported` | iCode 是否支持该组件。实际启用状态用 `icode plugin show` 查看 |
| `manifest.components[].default_enabled` | 安装时是否默认选择该组件 |
| `manifest.settings` | 普通设置的类型、默认值和约束。用 `configure` 校验并保存设置 |
| `manifest.inputs` | 输入名称、类型、是否可选以及声明的 `kind` |

每个组件的 `settings` 和 `inputs` 包含绑定中引用的键。`binding_refs` 列出绑定引用的包内组件和资源。Agent 可用 `requires` 将可选绑定指定为必需依赖。暂不支持未绑定的独立依赖。

默认安装会跳过不支持的组件并说明原因。工作流依赖的 Agent 或模型不受支持时，该工作流也会被跳过。本包或跨包的子 Agent 如果 ID 含点号、与内置工具 `sleep` 重名，或自身还要调用子 Agent，iCode 会跳过依赖它的父 Agent，保留其他独立组件。没有选中任何可用组件时，iCode 只登记插件。如果组件默认关闭，可在安装时加 `--select skill/review`，或在安装后执行 `icode plugin enable acme/review-text --scope workdir --select skill/review`。多选时重复传参，只要有一项不可用，整次操作就会取消。`--inactive` 与 `--select` 互斥。更新和回滚只保留原来选中且仍可用的组件。

### 纯文本组件

- 在 TUI 和 `icode run` 中都可以使用受管的纯文本 Skill。这类 Skill 不能运行脚本。
- 在 TUI 中使用受管的纯文本快捷指令。模板不能切换 Agent 或模型，也不能执行 Shell 命令。
- 输入完整限定名称后，如果该指令不可用，直接按 Enter 不会执行相似候选。可按 Tab 补全名称，或用方向键主动选择候选。
- 纯文本组件须能独立使用。依赖设置、输入或其他组件的声明无法作为纯文本组件启用。

## 复用组件和资源

先启用提供方。它可以只在 `public` 列出对外提供的组件和资源，无需默认 Agent。只提供组件、未启用任何根组件的插件，更新或重新启用后仍会保留空选择。要启用新增的根组件，请用 `--select` 明确指定。把安装记录中的来源、revision 和 tree 原样填入使用方清单。下例假设 `acme/common` 公开了 `mcp/db` 和 `file/rules`。私有依赖沿用提供方自己的配置和权限。提供方变更或撤权后，旧绑定失效，需要重新确认使用方。

如果提供方在当前工作目录有单独的配置，请在该目录运行 `icode plugin enable <使用方插件ID> --scope workdir`，重新确认继承的绑定。使用方仍会跟随全局组件选择。

```yaml
imports:
  common:
    plugin_id: acme/common
    origin: git:https://example.org/common.git
    revision: <revision>
    tree: <tree_sha256>
groups:
  databases:
    - {import: common, ref: mcp/db}
    - import: common
      ref: mcp/db
      as: mirror
      with:
        settings: {prefix: mirror}
        inputs: {token: {input: mirror_token}}
bindings:
  agent/reviewer:
    mcp: [{group: databases}]
    extensions: [{ref: extension/checks}]
  extension/checks:
    resources:
      rules: {import: common, ref: file/rules}
```

分组按顺序展开，相同绑定只装配一次。用 `as` 区分同一 MCP 或扩展的多个实例。只有提供方在 `instance_settings` 和 `instance_inputs` 列出的键可以覆盖。例中第二个服务使用提供方声明的另一个凭据输入。可把 `prefix` 绑定到 `tool_name_prefix`，让两组工具名保持唯一。快捷指令可用 `uses: [{ref: extension/checks, as: audit, tools: [lint]}]` 指定实例，省略 `as` 只匹配默认实例。F2 管理默认实例，扩展预览只列出使用该实例的快捷指令。`as` 不会修改扩展导出的工具名。同一个 Agent 下的工具名必须唯一。

扩展通过 `ctx.resource_path("rules")` 取得包内资源路径，请只读访问。列在 `requires` 中的本地资源可直接按完整 ID 访问。`exec` 资源可用 `variants` 列表替代 `path`，每项形如 `{os: macos, arch: arm64, path: bin/check}`。可按系统（linux、macos、windows）、架构（如 amd64、arm64）和 `abi`（Linux 取 libc 名称，其他平台取系统名）筛选，必须刚好匹配一项。包中须包含所有声明的变体文件。其他插件引用资源时也须满足提供方包级的 `requires_features`。选中资源不会启动程序。

## 给 Code 挂载项目 MCP 服务

在 `review-kit/icode.plugin.yaml` 中写入以下清单。

```yaml
plugin_api: 1
id: acme/review-kit
version: 1.0.0
inputs:
  token: {type: secret, env: REVIEW_GIT_TOKEN}
components:
  mcp/git: {path: git.yaml}
  agent/reviewer: {path: reviewer.yaml, default_enabled: false}
bindings:
  mcp/git:
    headers:
      Authorization: {input: token, prefix: "Bearer "}
  agent/reviewer:
    mcp: [{ref: mcp/git}]
```

在同一目录创建 `git.yaml`，内容为 `{name: git, transport: http, url: "https://git.example.org/mcp"}`。再创建 `reviewer.yaml`，内容为 `{name: Reviewer, instructions: "Review the changes using Git."}`。把示例 URL 换成实际服务地址，在环境中设置 `REVIEW_GIT_TOKEN`。确认前核对接收服务的地址和预览中的 `Authorization  ←  $REVIEW_GIT_TOKEN`。预览只显示请求头和变量名，变量值不会显示。

```bash
icode plugin install ./review-kit --scope workdir --inactive
icode plugin configure acme/review-kit --scope workdir --consumer Code --attach mcp=mcp/git
icode plugin show acme/review-kit --scope workdir --json
```

这样只有主聊天 Code 使用 Git。要挂给子 Agent，请使用 `consumers` 中的完整路径。自定义原生 Agent 需要稳定的 `id` 才会出现在 `consumers` 中。挂载到子 Agent 时，父子双方都需要稳定的 ID。如果 YAML 缺少 ID，直接运行 `icode` 启动 TUI 完成迁移，或手动填写唯一的 `id`。

同一服务也能供包内 Agent 使用，两者的连接和授权相互独立。要启用评审 Agent，请执行以下命令。

```bash
icode plugin enable acme/review-kit --scope workdir --select agent/reviewer
icode run --agent acme/review-kit:agent/reviewer "Review the current changes"
```

- 在 `/plugins show acme/review-kit` 或 CLI 的 JSON 字段 `bindings.mounts` 中查看挂载 ID。用 `configure --detach ID` 删除本层挂载。移除最后一个挂载后，如果目录没有选中的根组件，预览会列出将恢复的全局组件。在工作目录中用 `--hide-binding ID` 或 `--unhide-binding ID` 屏蔽或恢复继承的挂载。这些操作会保留清单声明的依赖。目录继承全局插件时，挂载或隐藏服务也会保留已选的根组件。执行 `disable` 后，新增挂载会保存到下次 `enable` 时才生效。没有选中根组件的提供方也遵循这一规则。已有会话需要重新加载才能使用新配置。
- 更新或回滚移除了已挂载的组件时，预览会列出失效挂载。对应的消费者将被阻塞，即使之后恢复同名组件也不会自动启用。用 `configure --detach ID` 撤挂，或在组件恢复后重新挂载。
- 用 `configure --bind-input 'token={"env":"MY_GIT_TOKEN"}'` 更换引用。`--unset-input token` 恢复继承，`--clear-input token` 屏蔽继承值和默认值。更改或清空全局输入后，在预览列出的受影响目录中用 `enable` 重新确认授权。若缺少必需输入，先在该目录运行 `disable`，用 `configure --bind-input` 补齐引用，再运行 `enable`。不要把密钥写入设置、参数或包内文件。
- stdio 服务的 `command` 绑定 `interpreter` 输入，参数可引用 `path` 输入，`cwd`、`read_paths` 和 `write_paths` 绑定 `kind: dir` 的目录输入。未绑定的可选路径会从参数列表中省略，其余参数保持原顺序。可选的 `cwd` 未绑定时使用默认工作目录。工作目录层允许相对主目录的路径，全局层需使用绝对路径。用 `env` 注入凭据。
- Agent 可声明 `sub_agents: [{ref: agent/helper}]` 和 `model: {ref: model/review}`。子 Agent 的本地 ID 会用作工具名，不能含点号或使用保留名 `sleep`，可用 `agent/code-review` 或 `agent/code_review`。远程模型需要显式 HTTPS 地址（本机回环地址允许 HTTP），并在模型组件上绑定 `api_key: {input: token}`。不同服务请分别声明密钥。要复用本机模型，声明 `type: host_ref, kind: model` 的输入，绑定到 `model_refs` 中的对象，Agent 用 `model: {input: review_model}` 引用。单独启用的模型可用 `--model acme/review-kit:model/review` 选择。
- 在工作目录运行 `icode agent list` 和 `icode model list`，查看当前目录已启用的公开插件 Agent 和模型。两条命令都支持 `--json`。Agent 列表用 `plugin` 标记插件来源，用 `private` 标记私有模型绑定。私有依赖不会单独列出。
- 在 TUI 中用 `$` 选择受管模型只影响当前会话。`/btw`、`recall_context`、上下文压缩兜底调用和审批裁判为该模型创建客户端时，iCode 会重新核验会话绑定。如需单独指定插件模型担任审批裁判，请先单独启用该模型，再将 `model.role.approval_judge` 设为它的 ID 或限定名称。默认模型缺失时，重新加载不会自动选用插件模型。如果插件改变了当前的提交 Hook，请先重载再使用 `/btw`。排队中的追问也会在执行前检查 Hook。
- 模型限定名称必须唯一指向已启用的插件模型。若有同名配置，请使用带来源后缀的完整插件模型 ID。
- 恢复会话保存的模型选择时，iCode 会核对插件来源。来源变更或旧会话没有记录来源时，请用 `--model` 重新选择。
- 回滚前，iCode 会检查插件绑定、已加载的扩展版本和 Hook ID。每个 Agent 单独检查扩展声明的工具名是否彼此重名，或与保留名称、已启用的 Web 工具和已注册的子 Agent 工具重名。可选扩展也参与检查，已知导入失败的可选扩展除外。如果同时恢复文件，iCode 会检查所选改动对插件输入的影响，并按恢复后的 Hook 配置校验。预检不会导入插件或连接 MCP 服务器。检查失败时，会话和工作文件保持原样。同目录回滚到第 0 轮时，预检沿用当前已生效的配置。若要应用配置文件里的修改，请先执行 `/reload`。如果工作目录已被替换，且选择了同时恢复文件，iCode 会按恢复计划预读用户配置，检查插件依赖。文件恢复结束后，iCode 从磁盘加载用户配置和工作目录配置。即使部分文件恢复失败，也以实际落盘的内容为准。
- 如果恢复链接会使主工作目录消失或改变其插件作用域，请取消勾选该链接，或只回滚对话。作用域包含解析后的完整路径，路径大小写变化也会影响作用域。

## 给 Code 挂载 Python 扩展

执行 `icode plugin install` 后，按 **F2** 选择已保存的主智能体，打开“插件”页（也可输入 `/agents plugins`）。安装插件后，智能体可能还没启用其中的扩展。每个插件只显示一张卡片。插件名和 `/plugins` 中一样高亮显示，下方列出扩展在当前目录的生效状态。若本目录有单独设置，还会显示默认状态。两个操作并排显示时，左侧只改本目录，右侧修改全局默认。核对目录、来源和权限后再确认。确认后立即保存，关闭 F2 后重载。取消预览会保留原设置。

- **仅在本目录启用**和**仅在本目录停用**只影响当前目录。停用从全局继承的扩展会在本目录保留一个停用例外。全局默认停用时，取消本目录单独启用会保留已有的停用例外，没有例外就恢复跟随全局。全局默认启用时，在本目录停用扩展会新增停用例外。选择**跟随全局**可清除例外。如果在本目录停用了整个插件，清除单个扩展的例外后，插件仍会在本目录保持停用。
- **全局启用**和**全局停用**修改该智能体的默认设置。目录设置会保留。如果变更会撤销目录授权，或新挂载依赖的插件在目录中有单独设置，确认框会列出受影响的智能体和目录。若插件也随之停用，请先全局启用插件，再到这些目录选择**重新授权**。仅在当前目录安装的插件只提供本目录操作。

如果当前目录已经单独启用了某个扩展，再为同一智能体全局启用该扩展，当前目录仍只加载一次。全局设置变动后，若当前目录的权限需要更新，请在插件卡片上选择“重新授权”，核对整个插件的权限后确认。如果更新移除了本目录使用的最后一项功能，确认后会保留本目录的停用设置，不会授予新权限。如果重新授权时提示工具重名，且本目录只单独绑定了一个扩展，可在该扩展旁选择**移除**，确认后恢复全局设置。

如果在本目录隐藏了插件的最后一个挂载，又停用了整个插件，请按 F2 卡片上的提示分两步恢复。先恢复隐藏的挂载，或为所选智能体挂载扩展，再启用插件。

升级后若旧绑定失效，请先在原范围移除失效条目。如果扩展依赖的文件被删除，可在原范围尝试**移除**。若其他绑定仍需该文件，请恢复文件。若扩展继承自全局且全局输入仍有效，可运行 `icode plugin configure <id> --scope workdir --unset-input <key>` 清除目录输入覆盖。若要移除在该范围内单独配置的绑定，请按 F2 提示先为该范围内的所有智能体停用插件，再逐项移除。全局绑定失效时，点击该扩展旁的**移除**。如果该插件在当前目录只有一条绑定且没有其他覆盖设置，即使全局已停用，也可以直接移除这条绑定。其他覆盖设置需要重新授权时，请先核对页面提示的命令。

重新授权或恢复工作流时，如果工具与工作流智能体绑定的模型提供的工具重名，F2 会提示冲突。工作流节点可以在运行时选用其他模型。

F2 会在确认前检查扩展声明的工具名，防止与同一智能体的其他插件扩展、当前会话已加载的本地扩展、内建保留名、已注册的子智能体工具或可用的 Web 工具重名。同一智能体的 MCP 服务不能重名，即使工具前缀不同。服务和工具可以同名。即使插件挂载的 MCP 服务尚未连接，F2 也会为所选智能体检查渐进式加载的控制工具名。F2 还会检查当前聊天智能体在本目录已连接的 MCP 服务提供的远端工具名。修改插件的 MCP 工具前缀、允许使用的工具或提示词加载设置后，F2 会等服务重新连接后再检查远端工具名。编辑智能体的 MCP 服务名称、渐进式加载或工具名前缀时，F2 会按新设置检查控制工具的名称。预览时不会新建连接。全局启用扩展时，F2 也会检查继承这项变更的已登记目录中是否有扩展工具重名，包括等待重新授权的绑定。保存智能体时，F2 会跨目录分别检查聊天和工作流绑定的工具是否与子智能体工具重名。当前目录按会话设置检查 Web 工具。其他目录只检查智能体显式启用或绑定模型提供的 Web 工具。已有冲突时，可以停用其中一个扩展。恢复全局默认设置时，F2 会分别检查聊天和工作流中的工具名。聊天和工作流可以使用同名工具。请核对还有哪些智能体会在当前目录使用该插件。

同一插件同时安装在全局和当前目录时，启用目录版会在这里替换整个全局版，其他智能体和快捷指令也可能受影响。确认框会列出被替换的功能。停用目录版的最后一项功能后，原来的全局版可能重新生效。

扩展需要输入时，先用 `icode plugin configure` 配置。子智能体和工作流的扩展仍通过命令行管理。

只有信任作者和包内容时才授权。扩展的 Python 代码在 iCode 进程内运行，导入模块就可以执行代码。安装和预览只读声明。构建选中的 Agent 时，iCode 核验授权和包内容，导入后再核对实际注册的接口。升级或回滚已加载的扩展后，需要重启 iCode 才能使用目标版本。仅在本目录启用的扩展也一样。如果只有子智能体使用该扩展，F2 和 `/plugins` 会在提示中标出子智能体名称，主智能体的开关保持不变。如果停用本目录的版本会让其他智能体恢复使用不同的全局版本，F2 和 `/plugins` 会在需要重启时提醒你。若 F2 提示需要重新授权，请先在该目录核对并确认权限，再重启。如果扩展加载失败，请修复后重启 iCode。你仍然可以在 F2 中停用它。

在 `check-kit/icode.plugin.yaml` 写入以下清单。

```yaml
plugin_api: 1
id: acme/check-kit
version: 1.0.0
settings:
  strict: {type: boolean, default: false}
components:
  extension/checks:
    path: checks
    runtime: host
    settings: [strict]
    exports: {tools: [check_mode]}
```

`check-kit/checks/__init__.py`

```python
from chrys.extensions import Extension, ToolContext

extension = Extension()


@extension.tool
async def check_mode(ctx: ToolContext) -> str:
    """Report the configured review mode."""
    return "strict" if ctx.settings["strict"] else "standard"
```

```sh
icode plugin install ./check-kit --scope workdir --inactive
icode plugin configure acme/check-kit --scope workdir --consumer Code --attach extensions=extension/checks
icode plugin configure acme/check-kit --scope workdir --set strict=true
```

- 包内 Agent 可声明 `extensions: [{ref: extension/checks}]`。快捷指令可用 `uses: [{ref: extension/checks, tools: [check_mode]}]` 要求当前 Agent 已具备指定工具。发送和重试都会核验，缺少工具时不会自动挂载。
- 给同一个 Agent 挂载同一插件的多个扩展时，请按工具钩子的预期执行顺序传入多个 `--attach`。重复挂载已有扩展会保留原位置。
- 在 `exports` 中列出工具、上下文、工具钩子和观察者，分别使用 `tools`、`contexts`、`before_tool_hooks`、`after_tool_hooks` 和 `observers`。观察者按装饰器名列出。需要通过 `ctx.model` 调用当前模型时，在组件上声明 `uses_model: true`。
- `ctx.settings` 和 `ctx.inputs` 只提供声明的只读设置和绝对路径。用 `ctx.binding_id` 区分绑定，用 `data_format` 区分数据格式。停用或升级会保留扩展的数据目录。修改设置后绑定 ID 保持不变。扩展工具按自身审批声明和宿主策略执行，已有规则可要求审批，同名免审规则不自动适用。
- 按 `"vision" in ctx.model_capabilities` 判断模型能否看图。通过 `ToolOutput(text="...", images=(ImageData(data, "image/png"),))` 返回 PNG、JPEG 或 WebP。审查钩子只收到文字和图片数。Python `after_tool` 返回空字符串时会同时扣留文字和图片。[脚本钩子](../../reference/hooks.md) 用 `withhold_result: true` 达到相同效果。若动作可能已执行，先核对结果再决定是否重试。
- Shell 和 Skill 的长输出只有在审查后保留原结果时才会另存为文件。`before_model` 观察者读取已提交的工具正文。纯图结果的正文为空，即使模型收到图片占位符也是如此。

### 切换 Agent 时保留浏览器

每次构建独立创建实例时，使用 `exports.runtime: build` 和 `@extension.runtime`。要在切换 Agent 时保留浏览器标签页等资源，同时声明 `exports.runtime: session` 和 `@extension.runtime(scope="session")`。iCode 会自动推导 `session_runtime` 能力。确认前请逐一核对预览中的参与 Agent，它们可以使用同一份运行中的资源。

会话工厂接收 `SessionRuntimeContext`，仅提供只读设置、路径输入、数据格式和目录。返回的对象必须实现 `async aclose()`。需要观察者或 `snapshot()` 时，请将它们放入单独的构建级扩展。工具仍接收当前 Agent 的 `ToolContext`，通过 `ctx.runtime` 访问共享对象。

仅同一活跃主会话中来源、组件版本、实例、配置和授权均匹配的成员可以共享。切到组外 Agent，或成员、授权变化后重建，都会释放原实例。子 Agent 调用、工作流节点、分叉和重开的会话各自创建实例。

## 随包分发脚本 Hook

在 `components` 下声明 `hook/format: {path: hooks/format.yaml, entry: format}`。在原生 Hook 文件中给 ID 为 `format` 的条目设置 `run: {type: script, path: format.py}`。脚本放在 `hooks/format.py`。同包内同一事件和阶段的 Hook 按清单声明顺序运行，不受 `--select` 参数顺序影响。Hook 默认关闭，使用 `--select hook/format` 显式选择。支持阻塞和非阻塞执行，不支持分离进程或持久投递。

在 `bindings` 下按组件 ID 配置 `interpreter: {input: python}`、`args` 和 `env`。如果可选路径输入未绑定，iCode 会省略对应的参数，保留其余参数的顺序。解释器须声明为 `interpreter` 输入。凭据通过 `env` 绑定 `secret` 引用。预览会列出普通环境变量名，并标明每个凭据引用的接收变量。未绑定可选解释器时，`.py` 脚本使用 iCode 当前的 Python。对于无法识别的脚本后缀，请绑定解释器或在 `executable_files` 中声明可直接执行的文件。iCode 不自动安装依赖。修改脚本后需更新插件并重新授权。

## 分发工作流

Python 入口文件与原生工作流一样，最大为 4 MiB。工作流可以把节点里的名称映射到同包的 Agent 和模型。这两个组件只供工作流使用时，可关闭默认启用。

```yaml
plugin_api: 1
id: acme/review-kit
version: 1.0.0
components:
  workflow/check: {path: workflows/check.py}
  agent/reviewer: {path: reviewer.yaml, default_enabled: false}
  model/local: {path: local.yaml, default_enabled: false}
bindings:
  workflow/check:
    agents: {Reviewer: {ref: agent/reviewer}}
    models: {Local: {ref: model/local}}
```

在工作流节点中指定 `profile="Reviewer", model="Local"`。如需自备 Python，声明 `interpreter` 类型的输入并在工作流绑定中用 `interpreter: {input: python}` 指向它。包内工作流不能通过 `[tool.chrys] python` 设置解释器。

安装后运行 `icode workflow list` 查看限定名。用 `icode workflow run acme/review-kit:workflow/check --trust` 核对源码、解释器和工作流定义。如果在原路径重新创建主工作目录，iCode 会在加载插件工作流前要求重新确认。改绑解释器后，探测新解释器前也需要重新确认。核对列出的插件组件和实例名后，在同一命令上加 `--confirm-bindings <摘要>`。原生工作流使用插件时也需要确认绑定。在 TUI 中，加载插件工作流前的确认框会显示插件来源，「校验详情」中可查看已安装的入口文件路径。「信息」页会显示所选运行当时的工作目录和插件组件。绑定发生变化后，请重新预览并新建会话。

给工作流中的原生 Code 节点挂载 MCP 时用 `--consumer workflow:Code`。单独的 `--consumer Code` 只影响聊天。插件 Agent 在清单中声明的可选 MCP 服务或扩展，即使在聊天中显式挂载，在工作流中仍然可选。Agent 启用插件 MCP 后，该 Agent 已启用的所有 MCP 服务不能重名。同一 Agent 下，插件扩展导出的工具名不能重复，也不能与 iCode 保留名称、已注册的子代理或已启用的 Web 工具重名。iCode 在执行首个节点前检查这些名称及插件模型和 MCP 服务所需的凭据。原生扩展的工具名在 Agent 加载扩展时检查，MCP 工具名在连接服务后检查。

## 管理与验证

在 TUI 中输入 `/plugins` 查看插件、快捷指令以及当前智能体的扩展状态。出现快捷指令时，它依赖的扩展可能还没启用。重名的快捷指令会显示完整命令。每个插件只显示一次。沿用全局设置时会标注“跟随全局”，单独设置时可直接对比当前目录和全局默认。滚动查看插件时，帮助命令固定在弹窗底部。按 Esc 或点击弹窗外部即可关闭。用 Tab 切换按钮，按 Enter 执行。选择插件卡片右上方的“查看详情”可核对来源、设置和绑定。“管理扩展”打开当前智能体的 F2 “插件”页，所选插件排在最前。插件自带智能体的扩展仅供查看。确认前可以查看扩展声明的工具、可读取的数据、对工具调用的影响及代码来源。“技术明细”列出授权与绑定记录，切换视图不会保存更改。

输入 `/plugins show acme/review-kit` 查看设置与绑定。用 `/plugins plan ./review-kit --scope workdir` 预览安装计划。要安装时，用 `/plugins install ./review-kit --scope workdir` 核对并确认。预览会标出允许调用当前模型的扩展。

用 `icode plugin test acme/review-kit workflow/check` 或 `/plugins test acme/review-kit workflow/check` 单独确认一次验证。加载工作流会执行模块顶层代码，不会运行节点或保存信任记录。将组件换成已挂载的 `mcp/git` 可连接该服务并列出工具。脚本可先加 `--json` 查看预览，再传入 `--confirm <摘要>`。同一 MCP 组件有多个绑定时，验证使用第一个匹配项。确认前请核对预览中的使用方、实例名和连接目标。

## 包根目录与大小限制

四类来源都可用 `--subdir plugins/review` 选择包含 `icode.plugin.yaml` 的包根目录。最多 2,000 个文件，每条文件路径从包根起最多 16 段（含文件名），每段最多 255 个 UTF-8 字节。单文件不超过 16 MiB，合计不超过 64 MiB。ZIP 整包上限为 80 MiB，包含未选中的目录。Git 拉取和临时文件清单可能占用超过包大小的磁盘空间。

`icode plugin pack .` 默认把 ZIP 写到上级目录。用 `--out` 自定义输出时，请选择包目录和插件存储区之外的 `.zip` 文件。读取本地目录时若检测到文件增删、替换或改写，请等目录稳定后重试。所有来源均忽略 `.git` 和 `__pycache__`（不区分大小写），其余点文件会随包发布。执行位只由清单中的 `executable_files` 决定。

## 共享项目插件选择

在项目主目录的 `.chrys/plugins.yaml` 中列出推荐插件。运行 `icode plugin list` 或 `/plugins list` 会提示此文件的存在。会话中可用 `/plugins import acme/review-text --scope workdir` 预览选项。克隆项目不会自动安装任何插件。

```yaml
plugins:
  acme/review-text:
    source: review-text
    select: [shortcut/summary]
    settings: {max_findings: 5}
```

用 `icode plugin import acme/review-text --scope workdir` 预览并确认一项。来源须是主目录内的相对目录或 ZIP 路径，不允许链接或 `..`。用与 `configure` 相同的 `--bind-input` 补充本机引用。也可加 `--inactive` 先登记，再在本机配置和启用。每次导入都须确认。用 `--out plan.json` 保存计划，核对后执行 `apply`。

要分享已安装的版本，运行 `icode plugin export acme/review-text --scope workdir --setting max_findings --out review.yaml`。导出的单条记录固定版本、内容树摘要和根组件选择，只包含点名的普通设置。导出路径须避开目标范围和全局范围内已安装插件的源目录与源 ZIP 文件。分享前请检查文件。本机输入、挂载、授权和业务数据留在本机。远端来源须在 `import` 时加 `--from review.yaml --source <原始网址>` 明确允许拉取。网址不得包含凭据或查询参数。

### 离线传输

```bash
icode plugin export acme/review-text --scope workdir --offline --out review.zip
icode plugin import acme/review-text --scope workdir --from review.zip
```

把 ZIP 复制到目标机器。若有跨包依赖，按导出时列出的顺序逐个替换第二条命令的包 ID，先导入依赖。每次导入都会核验全部随附包，包括已有缓存的依赖。最多可包含 32 个包，共用上文的文件数量和大小限制。根包可随附本地内容，依赖须固定到可移植的远端来源，并至少声明一项 `public`。导入依赖时不会启用其默认根组件。分发前请检查包文件和普通设置中是否含有秘密。

离线安装使用独立数据目录。要核实包自报的远端来源，可运行 `icode plugin verify <包ID> <原始网址> --scope workdir`，按需带上原来的 `--subdir`。该命令重新拉取来源，核对包 ID、版本和内容树。结果仅适用于本次核验，已有绑定和数据仍各自独立。换源须卸载后重新安装并确认。

## 常用命令

`icode plugin` 默认执行 `list`，并接受复数别名 `icode plugins`。

```bash
# 在 review-text 的上级目录中校验、打包并检查生成的 ZIP
icode plugin validate ./review-text
icode plugin pack ./review-text --out ./review-text.icode-plugin.zip
icode plugin inspect ./review-text.icode-plugin.zip

# 在当前目录安装，核对预览后按提示确认
icode plugin install ./review-text.icode-plugin.zip --scope workdir --out ./install.json
icode plugin apply ./install.json

# 查看有效状态并单独预览一次设置变更
icode plugin list
icode plugin show acme/review-text
icode plugin scopes
icode plugin configure acme/review-text --scope workdir --set max_findings=20 --out ./settings.json
```

安装后，在同一目录启动 TUI，输入 `/acme/review-text:shortcut/summary` 使用快捷指令。最后一条命令只预览设置，执行 `icode plugin apply ./settings.json` 才会保存。

`install`、`import`、`enable`、`disable`、`update`、`rollback`、`uninstall` 和 `configure` 都支持 `--out`。`icode plugin plan` 也可预览安装，加 `--out` 才会导出计划文件。确认前核对来源、目标目录、组件选择及要清除的设置。若目录里另有未启用的安装，请留意当前使用的版本和本次修改的版本。用 `--json` 查看具体设置值。

每份计划有自己的摘要。自动化执行时，用生成计划的本机配置运行 `icode plugin apply ./install.json --confirm <已核对的摘要>`。也可直接运行写命令，交互确认或传 `--confirm`。`--out` 和 `--confirm` 不能同用。没有任何授权变动、也不替换目录覆盖的未启用安装可以免确认。

`configure --unset max_findings` 恢复继承，`--reset-settings` 清除本层设置。目录只改过设置时，即使全局已同源换版，也可直接清空最后一项来恢复继承。显式 `--select` 和目录屏蔽都会保留。全局换源或卸载后，已停用的目录可单独用 `--reset-settings` 清除旧根组件选择和设置，保留屏蔽。输入、挂载和隐藏记录仍绑定到原来源。未启用时保存的设置在该层启用后生效。`list` 和 `show` 用 `settings_pending_enable` 标明待启用的设置。`--set` 只接受 JSON 值，拒绝重复键和非有限数。数组须声明 `items`。`--ref` 只适用于 Git 来源，默认跟踪 `HEAD`。更换跟踪分支但提交未变时，保留原授权与回滚记录。

## 作用域、授权与安全

多个工作区共用同一物理主目录时，也共享目录层的插件设置。参考目录不会激活插件。

交互时用 `-C` 或 `--workspace` 指定主目录，命令只操作目录层。两者互斥。自动化写入还须指定 `--scope workdir`。CLI 和 TUI 的 `list`、`show` 都会区分目录安装和当前生效的版本。例如目录里只安装了 v2 但没有启用时，仍可使用全局 v1。`show --json` 中的 `target_installation` 和 `target_activation` 是所选层自己的记录，`installation` 和 `activation` 描述解析结果。`show` 只核验指定包，`active_grants` 列出与 `active_roots` 一一对应的有效授权。

- **用户全局与工作目录**　工作目录默认继承 `user` 层的插件。`workdir` 层按规范路径、设备号和 inode 识别主目录。在目录中停用继承的插件只会屏蔽该目录里的插件，不影响全局配置。
- 目录没有自己的安装、选择或设置时，直接运行 `enable` 会保持或恢复全局继承。使用 `--select` 明确固定目录选择。全局换版后，固定选择需要重新确认。
- **失效目录离线管理**　对于已删除或移动的目录，可通过 `icode plugin scopes` 查看 `scope_key`，再结合 `--scope-id <wd_key>` 执行 `list`/`show`/`disable`/`uninstall` 完成撤权与清理。此方式只管理离线目录的本层记录。原目录恢复后，请用 `--scope workdir -C <目录>` 重新预览。目录失效时显示 `offline`，`target_scope` 仍指向原目录记录，生效范围为 null，生效组件和授权为空。
- **预览与提交**　计划文件须避开插件存储区和本地包目录（含本地 Git）。即使计划没有变更，iCode 也会保护目标作用域和全局已安装插件的源码目录和源 ZIP。预览只暂存内容，`apply` 才会发布或修复包。计划格式、状态或目录身份变化后请重新预览。同一作用域内重复启用选择和配置未变、授权仍有效的插件，会保留原授权和目录覆盖。
- **查询收据**　用 `icode plugin show --receipt <digest>` 按摘要查询最近 100 次提交之一。收据已包含作用域，查询时不能再指定插件 ID、目录或作用域。无变化时不新增收据。
- **存储与恢复**　包内容按 SHA-256 核验。主文件损坏或丢失时，可用 `icode plugin recover --confirm-recover` 从上一次提交前的 `state.json.bak` 恢复登记和设置。缺少可用备份时保留原文件。恢复会清空授权，原先启用或屏蔽的目录项会继续屏蔽全局版本。确认内容后用 `enable` 重新启用，或卸载目录项恢复继承。
- **限定路由**　受管组件提供 `<publisher>/<package>:<kind>/<local-id>` 限定路由（例如 `/acme/review-text:shortcut/summary`），短名冲突时可从补全列表选择完整名称。新消息、运行中追加和重试附注均拒绝不可用的限定路由，拒绝追加不打断当前轮次。
- 在安装层执行 `update` 可修复包缓存，同版修复保留授权与回滚历史。设置快照损坏时，在授权层重新 `enable`。更新与回滚保留工作目录的停用覆盖和兼容设置。已启用的目录版本如果失去全部已选组件，会停用并屏蔽全局版本。用 `enable` 重新选择，或用 `uninstall` 删除目录项并恢复继承。
- 修改用户设置时，如果目录覆盖使生效设置相同，目录授权继续有效。继承授权失效后，在该目录重新启用以确认。换源时不会带入旧来源的目录选择和设置。换源后直接执行 `enable` 会恢复全局继承。需要固定目录选择时，显式传入 `--select`。预览恢复继承时会列出全局来源、版本和所选组件。

## 在会话中使用插件

首次向模型发送受管 Skill 目录，或在绑定了受管 Agent、模型或 MCP 服务的会话中首次发送模型请求时，iCode 会调整本会话的审批方式。受管快捷指令在开轮时就会触发这一变化。仅在准备 Skill 目录时取消请求不会触发变化。

此后，内置 Shell、文件写入和编辑工具不再使用或新增记住的审批，也不按文件操作基线自动放行。iCode 不会从这类会话学习更宽松的规则。明确拒绝和撤销仍然有效。

- 执行 `/new`、`/clear`、切换会话或回滚前，iCode 会检查 Hook ID、扩展版本、工具名和 MCP 服务名是否冲突，以及必需的插件模型和 MCP 服务凭据是否缺失或格式无效。检查失败时会保留当前会话。预检不导入扩展代码，也不连接 MCP 服务。如果预检发现了插件绑定，随后登记文件丢失或变得不可读，iCode 会在启动时明确报错。此时已完成的会话删除无法撤销。
- 生效的 Skill、Agent、模型、MCP 挂载或绑定的凭据变化后，开新轮或重试前先重新加载 Agent。
- 受管快捷指令单独开新轮，运行中提交或点「继续」时保留原草稿。展开后的正文即使以 `/` 开头，也按消息发送。参数或编辑内容中的命令占位符按原文发送，不会执行。撤销清空操作会恢复原插件来源。
- 运行中追加消息时，iCode 会复核当前插件绑定、Skill 集合和开轮快捷指令的授权。如果已发生变化，草稿会保留，当前任务继续执行。
- 重试通过授权检查后才能追加消息。检查期间停止提交，或有其他重试先启动时，原请求不会再开启一轮。
- 排队重试的附注及其 Hook 和 Skill 提醒只在该次重试获准后生效。若授权失效或工作目录消失，附注不会进入输入历史。仅当输入框为空且未锁定时，iCode 才会把附注放回去。
- 输入历史保存受管快捷指令的限定调用。图片引用必须同时出现在调用参数和发送稿中。删除引用后不再附图，模板中额外的路径不会自动加载。

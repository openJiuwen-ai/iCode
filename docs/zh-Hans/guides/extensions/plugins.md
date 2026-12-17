# 插件与 Bundle

用插件把团队常用的 Skill 和快捷指令放在一起，按项目启用或全局共享。例如，团队可以把代码评审规则写成 Skill，再用快捷指令生成评审摘要。

插件用 `icode.plugin.yaml` 声明组件。`icode plugin pack` 把清单和包内文件打成一个可分发的 **Bundle**（`.icode-plugin.zip`）。你也可以直接从本地目录、本地 ZIP、HTTPS ZIP 或 Git 仓库安装。

安装前，用 `icode plugin validate` 校验清单，用 `icode plugin inspect` 查看组件和依赖。这两个命令都不会运行包内代码。安装时选择 `user`（全局）或 `workdir`（工作区主目录），用 `--out` 预览变更，确认后用 `apply` 一次性提交。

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

每个组件的 `settings` 和 `inputs` 包含绑定中引用的键。`requires` 列出显式依赖，`binding_refs` 列出绑定引用的包内组件和资源。

默认安装会跳过不支持的组件并说明原因。没有选中任何可用组件时，iCode 只登记插件。如果组件默认关闭，可在安装时加 `--select skill/review`，或在安装后执行 `icode plugin enable acme/review-text --scope workdir --select skill/review`。多选时重复传参，只要有一项不可用，整次操作就会取消。`--inactive` 与 `--select` 互斥。更新和回滚只保留原来选中且仍可用的组件。

### 纯文本组件

- 在 TUI 和 `icode run` 中都可以使用受管的纯文本 Skill。这类 Skill 不能运行脚本。
- 在 TUI 中使用受管的纯文本快捷指令。模板不能切换 Agent 或模型，也不能执行 Shell 命令。
- 输入完整限定名称后，如果该指令不可用，直接按 Enter 不会执行相似候选。可按 Tab 补全名称，或用方向键主动选择候选。
- 纯文本组件须能独立使用。依赖设置、输入或其他组件的声明无法作为纯文本组件启用。

## 包根目录与大小限制

四类来源都可用 `--subdir plugins/review` 选择包含 `icode.plugin.yaml` 的包根目录。最多 2,000 个文件，每条文件路径从包根起最多 16 段（含文件名），每段最多 255 个 UTF-8 字节。单文件不超过 16 MiB，合计不超过 64 MiB。ZIP 整包上限为 80 MiB，包含未选中的目录。Git 拉取和临时文件清单可能占用超过包大小的磁盘空间。

`icode plugin pack .` 默认把 ZIP 写到上级目录。用 `--out` 自定义输出时，请选择包目录和插件存储区之外的 `.zip` 文件。读取本地目录时若检测到文件增删、替换或改写，请等目录稳定后重试。所有来源均忽略 `.git` 和 `__pycache__`（不区分大小写），其余点文件会随包发布。执行位只由清单中的 `executable_files` 决定。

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

`install`、`enable`、`disable`、`update`、`rollback`、`uninstall` 和 `configure` 都支持 `--out`。`icode plugin plan` 也可预览安装，加 `--out` 才会导出计划文件。确认前核对来源、目标目录、组件选择及要清除的设置。若目录里另有未启用的安装，请留意当前使用的版本和本次修改的版本。用 `--json` 查看具体设置值。

每份计划有自己的摘要。自动化执行时，用生成计划的本机配置运行 `icode plugin apply ./install.json --confirm <已核对的摘要>`。也可直接运行写命令，交互确认或传 `--confirm`。`--out` 和 `--confirm` 不能同用。没有任何授权变动、也不替换目录覆盖的未启用安装可以免确认。

`configure --unset max_findings` 恢复继承，`--reset-settings` 清除本层设置。目录只改过设置时，即使全局已同源换版，也可直接清空最后一项来恢复继承。显式 `--select` 和目录屏蔽都会保留。全局换源或卸载后，已停用的目录可单独用 `--reset-settings` 清掉旧来源的选择和设置，保留屏蔽。未启用时保存的设置在该层启用后生效。`list` 和 `show` 用 `settings_pending_enable` 标明待启用的设置。`--set` 只接受 JSON 值，拒绝重复键和非有限数。数组须声明 `items`。`--ref` 只适用于 Git 来源，默认跟踪 `HEAD`。更换跟踪分支但提交未变时，保留原授权与回滚记录。

## 作用域、授权与安全

多个工作区共用同一物理主目录时，也共享目录层的插件设置。参考目录不会激活插件。

交互时用 `-C` 或 `--workspace` 指定主目录，命令只操作目录层。两者互斥。自动化写入还须指定 `--scope workdir`。`list` 和 `show` 会区分目录安装和当前生效的版本。例如目录里只安装了 v2 但没有启用时，仍可使用全局 v1。`show --json` 中的 `target_installation` 和 `target_activation` 是所选层自己的记录，`installation` 和 `activation` 描述解析结果。`show` 只核验指定包，`active_grants` 列出与 `active_roots` 一一对应的有效授权。

- **用户全局与工作目录**　工作目录默认继承 `user` 层的插件。`workdir` 层按规范路径、设备号和 inode 识别主目录。在目录中停用继承的插件只会屏蔽该目录里的插件，不影响全局配置。
- 目录没有自己的安装、选择或设置时，直接运行 `enable` 会保持或恢复全局继承。使用 `--select` 明确固定目录选择。全局换版后，固定选择需要重新确认。
- **失效目录离线管理**　对于已删除或移动的目录，可通过 `icode plugin scopes` 查看 `scope_key`，再结合 `--scope-id <wd_key>` 执行 `list`/`show`/`disable`/`uninstall` 完成撤权与清理。此方式只管理离线目录的本层记录。原目录恢复后，请用 `--scope workdir -C <目录>` 重新预览。目录失效时显示 `offline`，`target_scope` 仍指向原目录记录，生效范围为 null，生效组件和授权为空。
- **预览与提交**　计划文件须避开插件存储区、涉及的本地包目录（含本地 Git）和源 ZIP。预览只暂存内容，`apply` 才会发布或修复包。计划格式、状态或目录身份变化后请重新预览。同一作用域内重复启用选择和配置未变、授权仍有效的插件，会保留原授权和目录覆盖。
- **查询收据**　用 `icode plugin show --receipt <digest>` 按摘要查询最近 100 次提交之一。收据已包含作用域，查询时不能再指定插件 ID、目录或作用域。无变化时不新增收据。
- **存储与恢复**　包内容按 SHA-256 核验。主文件损坏或丢失时，可用 `icode plugin recover --confirm-recover` 从上一次提交前的 `state.json.bak` 恢复登记和设置。缺少可用备份时保留原文件。恢复会清空授权，原先启用或屏蔽的目录项会继续屏蔽全局版本。确认内容后用 `enable` 重新启用，或卸载目录项恢复继承。
- **限定路由**　受管组件提供 `<publisher>/<package>:<kind>/<local-id>` 限定路由（例如 `/acme/review-text:shortcut/summary`），短名冲突时可从补全列表选择完整名称。新消息、运行中追加和重试附注均拒绝不可用的限定路由，拒绝追加不打断当前轮次。
- 在安装层执行 `update` 可修复包缓存，同版修复保留授权与回滚历史。设置快照损坏时，在授权层重新 `enable`。更新与回滚保留工作目录的停用覆盖和兼容设置。已启用的目录版本如果失去全部已选组件，会停用并屏蔽全局版本。用 `enable` 重新选择，或用 `uninstall` 删除目录项并恢复继承。
- 修改用户设置时，如果目录覆盖使生效设置相同，目录授权继续有效。继承授权失效后，在该目录重新启用以确认。换源时不会带入旧来源的目录选择和设置。换源后直接执行 `enable` 会恢复全局继承。需要固定目录选择时，显式传入 `--select`。预览恢复继承时会列出全局来源、版本和所选组件。

## 在会话中使用插件

当模型请求首次携带受管 Skill 目录，或受管快捷指令开启新一轮时，iCode 会调整本会话的审批方式。仅在准备 Skill 目录时取消请求不会触发变化。快捷指令展开后的正文可能在重试时复用，因此从开轮起就计入。

此后，内置 Shell、文件写入和编辑工具不再使用或新增记住的审批，也不按文件操作基线自动放行。iCode 不会从这类会话学习更宽松的规则。明确拒绝和撤销仍然有效。

- 生效的 Skill 集合有变化时，开新轮或重试前先重新加载 Agent。受管快捷指令单独开新轮，运行中提交或点「继续」时保留原草稿。展开后的正文即使以 `/` 开头，也按消息发送。参数或编辑内容中的命令占位符按原文发送，不会执行。撤销清空操作会恢复原插件来源。
- 运行中追加消息时，iCode 会复核当前 Skill 集合和开轮快捷指令的授权。如果已发生变化，草稿会保留，当前任务继续执行。
- 重试通过授权检查后才能追加消息。检查期间停止提交，或有其他重试先启动时，原请求不会再开启一轮。
- 排队重试的附注及其 Hook 和 Skill 提醒只在该次重试获准后生效。若授权失效或工作目录消失，附注不会进入输入历史。仅当输入框为空且未锁定时，iCode 才会把附注放回去。
- 输入历史保存受管快捷指令的限定调用。图片引用必须同时出现在调用参数和发送稿中。删除引用后不再附图，模板中额外的路径不会自动加载。

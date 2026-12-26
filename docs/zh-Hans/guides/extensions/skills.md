# 安装和使用 Skills

Skill 是一组可复用的操作说明，可以附带参考资料和脚本，用于扩展智能体处理特定任务的能力。本指南介绍如何为内置智能体安装、确认和使用 Skill。外部 ACP 智能体是否支持 Skill 以及如何配置，由外部智能体决定。

## Skill 安装位置

根据使用范围和共享需求，选择合适的安装位置：

| 位置 | 适合情况 | iCode 中的加载方式 |
| --- | --- | --- |
| iCode 用户 Skill 目录 | 供所有内置智能体使用 | 始终自动加载 |
| Agent Skills 共享目录 | 与其他支持 Agent Skills 的工具共享 | 默认自动加载，可按智能体关闭 |
| `<working-directory>/.agents/skills` | 仅在当前工作目录中使用 | 开启“加载工作目录 Skills”后加载，可按智能体关闭 |
| 工作区文件夹中的 `.agents/skills` | 供该工作区的会话使用 | 受“加载工作目录 Skills”和智能体的工作文件夹 Skill 开关控制 |
| 自定义目录 | 从指定位置加载 | 需在对应智能体配置中手动添加 |

其中，`<working-directory>` 表示当前工作目录。工作目录中的 Skill 随仓库而来，需先在“设置 → 安全管控 → 工作目录信任”中勾选“加载工作目录 Skills”才会加载；工作目录存在未加载的 Skill 时，iCode 会给出提示。切换工作目录或工作区后，iCode 会自动重新加载。

两个用户级目录在各平台上的路径如下：

| 目录 | macOS 和 Linux | Windows |
| --- | --- | --- |
| iCode 用户 Skill 目录 | `~/.chrys/skills` | `%APPDATA%\chrys\skills` |
| Agent Skills 共享目录 | `~/.agents/skills` | `%USERPROFILE%\.agents\skills` |

使用默认位置时，将 Skill 目录复制或移动到对应路径即可；使用自定义目录时，无需移动文件，直接在对应智能体配置中添加目录路径。

iCode 会在已配置的 Skill 目录及其最多两层子目录中查找 `SKILL.md`。一旦找到 `SKILL.md`，就会将所在目录识别为一个 Skill，不再继续向下查找嵌套 Skill。

## 安装并启用 Skill

默认情况下，iCode 用户 Skill 目录始终加载，Agent Skills 共享目录也会自动加载；当前工作目录中的 Skill 在勾选“加载工作目录 Skills”后生效。若要在智能体配置中调整来源、添加自定义目录或配置脚本权限，按以下步骤操作：

1. 输入 `/agents skills`，打开当前智能体的“Skills”标签页（可在左侧列表切换其他智能体）。
2. 确认所需来源已启用：
   * “从用户文件夹加载 Skills（如果存在）”对应 Agent Skills 共享目录；
   * “从工作目录和参考文件夹加载 Skills（如果存在）”对应 `<working-directory>/.agents/skills` 及工作区参考文件夹中的 `.agents/skills`（需同时勾选“加载工作目录 Skills”）。
3. 如需从其他目录加载，点击“+ 添加”并填写目录路径：相对工作目录的路径勾选“相对路径”，绝对路径取消勾选。
4. 若 Skill 包含脚本，确认其扩展名已列入“允许的脚本扩展名”（默认启用 `.py`、`.sh`、`.ps1`，还可选 `.ts`、`.js`、`.rb`），并确保已安装对应解释器。在 Windows 上，`.sh` 脚本需要 Windows 版 `bash`（例如 Git for Windows 提供的 `bash`），不会使用 WSL 的 `bash`。
5. 如需调整脚本最长运行时间，在“脚本执行超时（秒）”中填写正整数。
6. 点击“保存”。

如需直接在智能体 YAML 中定义不带文件的内嵌 Skill，参阅[智能体配置文件](../../reference/agent-profile.md#skillsinline)。

> **注意**：Skill 脚本在本机运行。启用[进程沙箱](../configuration/file-sandbox.md)后，脚本的文件访问受沙箱规则限制。安装第三方 Skill 前，请检查其 `SKILL.md`、脚本及相关文件，仅使用可信来源。iCode 通过 `run_skill_script` 工具执行脚本，是否需要审批取决于智能体审批规则和[当前审批模式](../configuration/approval.md)。

## 确认 Skill 已加载

保存智能体配置并返回会话后，iCode 会立即重新加载 Skill。如果直接在磁盘上增删或修改 Skill 文件，改动会在下次发送消息或执行 `/reload` 时生效。

可通过以下任一方式确认 Skill 已加载：

* 在输入栏中输入 `/` 加名称前缀（如 `/release-`），若出现在补全列表的“已加载 Skills”分组中，即表示已加载。
* 输入 `/runtime`，或点击输入栏上方状态栏右端的 Skill 数量，在“运行时详情 → Skills”中查看名称和来源。

如果智能体或子智能体配置中的绝对路径指向不存在的 Skill 目录，iCode 会跳过该目录。在文本输出模式下，`icode run` 和 `icode workflow run` 会在警告中显示缺失的路径。

如果 Skill 未出现，请依次检查：

* 对应来源是否已启用（工作目录 Skill 需同时开启“加载工作目录 Skills”）；自定义目录是否已添加到当前智能体。
* Skill 目录是否位于目标位置或其最多两层子目录中。
* `SKILL.md` 是否符合[创建 Skill 的基本规范](#创建-skill-的基本规范)。

## 使用 Skill

Skill 通常无需手动触发。任务与某个 Skill 的描述匹配时，智能体会自动加载其说明并按指引执行。例如：

```text
根据当前仓库从上一个版本以来的变更起草发布说明。
```

在 `SKILL.md` 开头设置 `disable-model-invocation: true` 后，iCode 会将该 Skill 从供智能体自动匹配的目录中隐藏，并提示智能体仅在你点名使用时调用。该 Skill 仍可补全，下方两种方式都可以调用。此设置不改变工具调用权限，若智能体已从对话历史中知道名称，仍可调用该 Skill。

如需显式调用，在消息开头输入 `/skill-name`，并用空格或换行分隔后续要求：

```text
/release-notes 根据当前仓库从上一个版本以来的变更起草发布说明。
```

若 Skill 名称与内置斜杠命令重名，无法用 `/skill-name` 触发，可以直接在消息中点名调用：

```text
使用 release-notes Skill，根据当前仓库从上一个版本以来的变更起草发布说明。
```

首次加载该 Skill 时，对话中会出现对应的 `load_skill` 工具调用卡片。

## 同名 Skill 的优先级

除目录 Skill 外，iCode 还支持在智能体配置文件中直接定义内嵌 Skill。存在多个同名 Skill 时，iCode 只加载优先级最高的一个，从高到低依次为：

1. 智能体“Skills”标签页中手动添加的目录（越靠上优先级越高，新添加的排在顶部）；
2. iCode 用户 Skill 目录；
3. Agent Skills 共享目录；
4. 当前工作目录中的 Skill；
5. 当前[工作区参考文件夹](../daily-use/workspaces.md#工作区)中的 Skill（按工作区中的文件夹顺序；工作流节点不加载参考文件夹中的 Skill）；
6. 智能体配置文件中的内嵌 Skill（按定义顺序）。

同一安装位置或自定义目录内存在多个同名 Skill 时，加载顺序不确定，请仅保留一份。

## 附录

### 创建 Skill 的基本规范

每个 Skill 使用独立目录，并在根层放置一个 `SKILL.md`。下面是一个最小示例：

```markdown
---
name: release-notes
description: 根据提交记录起草面向用户的发布说明
---

# 起草发布说明

1. 读取上一个版本以来的提交记录。
2. 按新增、修复和兼容性变化分类。
3. 只写用户可观察到的变化。
```

#### 编写 `SKILL.md`

`SKILL.md` 建议使用 UTF-8 编码。文件开头需包含由 `---` 包围的有效 YAML frontmatter，之后为提供给智能体的操作说明。各字段要求如下：

| 内容 | 要求 |
| --- | --- |
| frontmatter | 必填；有效的 YAML 键值对象 |
| `name` | 必填；必须与目录名完全一致；1～64 个字符，仅限小写字母、数字和连字符（`-`），不能以连字符开头或结尾，也不能包含连续连字符 |
| `description` | 必填；文本，不超过 1024 个字符。建议同时说明用途和适用场景，方便智能体判断何时加载 |
| `disable-model-invocation` | 可选。接受 YAML 布尔值或字符串 `"true"`/`"false"`。缺省或为 `null` 时按 `false` 处理。如果该字段只出现一次且能解析，但值不合法，iCode 会告警并按 `true` 处理（从自动匹配目录隐藏，仍可点名调用）。 |
| `compatibility` | 可选；文本，不超过 500 个字符，用于说明运行环境依赖 |
| `license` | 可选；文本，声明许可证名称或目录中的许可证文件名 |
| `allowed-tools` | 可选；文本，按 Agent Skills 规范声明预批准工具（目前仅保留字段值，不会自动授予权限） |
| `metadata` | 可选；值为纯文本或数字的 YAML 键值对象（格式无效时忽略该字段） |
| 正文 | 无额外长度或结构限制 |

缺少 frontmatter、`name` 或 `description`，或字段未通过上述校验时，iCode 不会加载该 Skill。

iCode 遵循 Agent Skills 通用规范，字段详解与完整规范见 [Agent Skills 官方规范](https://agentskills.io/specification)。

#### 添加脚本和资源

Skill 目录中可以按需附带脚本、参考资料等文件，例如：

```text
release-notes/
├── SKILL.md
├── scripts/
│   └── collect.py
├── references/
│   └── style-guide.md
└── assets/
    └── template.html
```

* 支持识别为文本资源的扩展名：`.md`、`.txt`、`.rst`、`.html`、`.htm`、`.xml`、`.svg`、`.json`、`.jsonl`、`.yaml`、`.yml`、`.toml`、`.csv`、`.tsv`、`.ini`、`.cfg`、`.css`，建议使用 UTF-8 编码。
* 脚本扩展名须包含在智能体配置的“允许的脚本扩展名”中。
* 仅扫描 Skill 目录根层及其下两级子目录（如 `references/api/guide.md` 可被发现，更深层级会被忽略）。
* 会跳过 Skill 目录内部的符号链接和 Windows 目录联接，请将实际文件直接放在目录内。

不符合上述规则的文件不会出现在资源或脚本清单中，但不影响有效的 `SKILL.md` 加载。

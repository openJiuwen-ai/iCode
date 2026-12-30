# 使用与配置

安装步骤和快捷指令见 [README](../README.md)。配置目录在 macOS 和 Linux 上为 `~/.chrys`，在 Windows 上为 `%APPDATA%\chrys`。

## 无界面模式

`icode run` 没有启用扩展的命令行选项，需要在智能体配置中启用 `brief`。

1. 按 [README](../README.md) 中的步骤为智能体启用 `brief`。受管安装直接使用已绑定的 Code Agent。以下手动配置仅适用于复制安装。可以编辑配置目录下的 `agents/<名称>.yaml`，在顶层的 `extensions` 列表中添加 `brief`，保留已有条目：

   ```yaml
   extensions:
     - brief
   ```

   从源码运行 iCode 时，可以在源码根目录执行以下命令，基于内置的 Code 智能体创建已启用 Brief 的 `BriefEval`：

   ```bash
   uv run python -m plugins.brief.scripts.brief.implementation --prepare-only --config-dir ~/.chrys
   ```

   Windows 上将 `~/.chrys` 替换为 `"$env:APPDATA\chrys"`。

2. 使用已绑定的智能体运行任务。手动创建了 `BriefEval` 时将 `Code` 换成 `BriefEval`。`icode run` 不请求审批，请在可信的工作目录中使用。

   ```bash
   icode run "修复登录校验，运行相关测试，最后调用 review_brief 复核" --agent Code --json
   ```

   Brief 默认跟随智能体实际使用的模型。若智能体指定了自己的模型，它可能与命令行的 `--model` 不同。

3. 查看结果。JSON 输出中的 `session_id` 去掉连字符后，前 12 位是会话目录名：

   ```bash
   uv run python -I plugins/brief/status.py ~/.chrys/sessions/<会话目录名>
   ```

   在源码根目录运行。手动安装时也可使用配置目录下的 `extensions/brief/status.py`。若会话内有多份 Brief 记录，请把会话路径替换为[具体的数据目录](how-it-works.md#数据存储)，例如 `<会话目录>/extension-data/.managed/<分区>`。

   Windows 上将路径中的 `~/.chrys` 替换为 `$env:APPDATA\chrys`，并为路径加上双引号。该命令需要 Python 3.14，只读取已保存的简报和复核状态，不请求模型。它同样适用于交互界面中的会话。

   `assessments` 保留上次复核的判断。`pending_review` 按编号列出等待复核的原因，`support_lost` 表示原依据已失效，`new_evidence` 表示有新增依据。离线脚本只能显示已保存的标记，尚未维护的改动可能暂时看不到。

`/brief` 快捷指令只能在交互界面中使用。

## 行为配置

在 iCode 配置目录下创建 `brief.json`，只需写入要修改的字段。修改后重启 iCode。

```json
{
  "auto_update_requirement_status": true
}
```

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `auto_update_requirement_status` | `false` | 默认继续维护 Claim，跳过单独的需求与 Claim 对比，调用 `review_brief()` 时评估要求状态。设为 `true` 时，执行过程中也会对比并自动评估要求状态，简报用 `!` 标出待评审或未验证的要求，用 `?` 标出部分达标的要求。只有模型判为达标的要求不带标记 |
| `turn_budget_calls` | `40` | 每轮 Brief 辅助模型请求总次数，最小为 `5`。包含失败重试，最后 20% 保留给显式复核 |
| `turn_budget_tokens` | `655360` | 每轮 Brief 输入和输出合计上限，最小为 `65536`。最后 20% 保留给显式复核。最低额度适合短任务。长任务可能需要更多额度。调整总额度不会改变单次请求的模型窗口 |
| `brief_budget_chars` | `15000` | 简报的字符数上限，最小为 `1000`，`null` 表示不设此上限。单次投递另有 4,000 token 的固定上限 |
| `requirement_excerpt_chars` | `80` | 简报超出上限时，每项要求保留的摘录长度，最小为 `16` |
| `claim_excerpt_chars` | `160` | 简报超出上限时，每条结论保留的摘录长度，最小为 `16` |

显式复核及其前置整理可以使用全部剩余额度。默认设置下，普通更新、自动维护和检索到达 32 次或 524,288 个 token 后会停止发送新请求。上述数字是上限，实际用量取决于任务。额度不足时会保留未整理的记录，下一轮可继续。检索会回退到本地关键词匹配。

被缩短或省略的内容可用 `inspect_brief` 查看全文。

## 维护模型

TUI 和 `icode run` 默认跟随当前会话的模型，无需额外设置。切换模型或恢复会话后，Brief 会重新确认当前配置，使用独立客户端向该服务发送任务、工具输出和代码片段。

多个服务可以使用同一个模型名。只要能确认当前会话选中的配置，Brief 就会跟随它。无界面运行时，如果同一个配置 ID 对应多个文件，或配置与当前连接不一致，Brief 会暂停模型请求。

### 可选的固定模型

如果希望 Brief 始终使用同一个模型，请在配置目录内的[扩展数据目录](how-it-works.md#数据存储)创建 `maintenance-profile.txt`，写入模型配置中的 `id`。以下以手动安装和 `models/my-model.yaml` 为例。受管安装时将 `brief` 目录换成 `.managed/<分区>`，分区名与当前会话使用的一致。

```bash
mkdir -p ~/.chrys/extension-data/brief && echo "my-model" > ~/.chrys/extension-data/brief/maintenance-profile.txt
```

Windows（PowerShell）：

```powershell
New-Item -ItemType Directory -Force "$env:APPDATA\chrys\extension-data\brief"
Set-Content -Encoding ascii "$env:APPDATA\chrys\extension-data\brief\maintenance-profile.txt" "my-model"
```

示例中配置的 `id` 为 `my-model`，可以与文件名不同。请勿填写 `model_id`、服务地址或密钥。修改后重启 iCode。会话切换模型后，Brief 仍使用这里指定的配置。

删除该文件并重启可恢复自动跟随。若无法确认会话模型，或手动指定的配置无效，Brief 会暂停模型请求，不会改用其他服务。此时仍会在本地记录证据，按编号和路径查询可用，自然语言查询会尝试本地关键词匹配。用 `/brief status` 查看状态。修正配置并重启后，可在原会话调用 `update_brief` 处理积压的记录。

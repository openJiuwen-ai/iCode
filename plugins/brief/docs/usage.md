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

   使用 `--model` 指定的模型与用户设置中的当前模型不同时，请先按[维护模型](#维护模型)指定维护模型，否则 Brief 无法请求模型来提取要求和整理结论。

3. 查看结果。JSON 输出中的 `session_id` 去掉连字符后，前 12 位是会话目录名：

   ```bash
   uv run python -I plugins/brief/status.py ~/.chrys/sessions/<会话目录名>
   ```

   在源码根目录运行。手动安装时也可使用配置目录下的 `extensions/brief/status.py`。若会话内有多份 Brief 记录，请把会话路径替换为[具体的数据目录](how-it-works.md#数据存储)，例如 `<会话目录>/extension-data/.managed/<分区>`。

   Windows 上将路径中的 `~/.chrys` 替换为 `$env:APPDATA\chrys`，并为路径加上双引号。该命令需要 Python 3.14，只读取已保存的简报和复核状态，不请求模型。它同样适用于交互界面中的会话。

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
| `auto_update_requirement_status` | `false` | 设为 `true` 时，执行过程中也会自动评估要求状态，简报用 `!` 标出缺少有力证据的要求，用 `?` 标出依据有限的要求 |
| `brief_budget_chars` | `15000` | 简报的字符数上限，最小为 `1000`，`null` 表示不设此上限。单次投递另有 4,000 token 的固定上限 |
| `requirement_excerpt_chars` | `80` | 简报超出上限时，每项要求保留的摘录长度，最小为 `16` |
| `claim_excerpt_chars` | `160` | 简报超出上限时，每条结论保留的摘录长度，最小为 `16` |

被缩短或省略的内容可用 `inspect_brief` 查看全文。

## 维护模型

Brief 默认使用用户设置中的当前模型（`model.profile.active`）。如果会话或命令行临时切换到了其他模型，Brief 会停止自动选择，不发送维护请求。

如需固定使用某个模型，在配置目录内的[扩展数据目录](how-it-works.md#数据存储)创建 `maintenance-profile.txt`，写入 `models/` 中模型配置的文件名，不含 `.yaml`。以下以手动安装和 `models/my-model.yaml` 为例。受管安装时将 `brief` 目录换成 `.managed/<分区>`，分区名与当前会话使用的一致。

```bash
mkdir -p ~/.chrys/extension-data/brief && echo "my-model" > ~/.chrys/extension-data/brief/maintenance-profile.txt
```

Windows（PowerShell）：

```powershell
New-Item -ItemType Directory -Force "$env:APPDATA\chrys\extension-data\brief"
Set-Content -Encoding ascii "$env:APPDATA\chrys\extension-data\brief\maintenance-profile.txt" "my-model"
```

该设置优先于自动选择。模型配置中的 `id` 必须与文件名一致。请勿在此文件中填写密钥。修改后重启 iCode，删除该文件并重启可恢复默认。多个模型配置使用同一模型 ID 时，建议明确指定。

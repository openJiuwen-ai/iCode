# iCode 个性化权限审批

`feature/personalized-approval` 分支让主智能体复用当前用户在同一工作区的审批偏好。例如，用户可以允许覆盖 `docs/` 直属的 Markdown 文件。只要目标文件已存在，内置 `write_file` 和受支持的 Bash 写入都可以匹配同一条规则。新建文件、追加内容和编辑局部文本各自需要对应的规则。

## 在线审批如何使用规则

主智能体处理工具调用时，iCode 先检查原生快速放行条件和已记住的授权。仍需审批的调用进入动作解析（Action Parse）。解析器根据工具参数和目标文件状态确定操作类型与相对路径，全程在本地执行。只有工作目录、工作区标识、操作类型和路径正则都与一条已启用规则匹配时才放行。其余调用继续走当前模式下的 iCode 审批流程。

下表假设只启用了一条规则，操作类型为 `file.overwrite`，路径为 `docs/*.md`，且 `docs/guide.md` 已存在。

| 工具调用 | 个性化审批的处理 |
| --- | --- |
| `write_file` 写入 `docs/guide.md`，并指定 `overwrite=true` | 识别为覆盖，命中规则 |
| POSIX Bash 以单条固定文本命令覆盖同一文件，格式见下例 | 同样识别为覆盖，命中同一条规则 |
| `edit_file` 替换该文件中的一段文字 | 识别为 `file.edit`，交回原审批 |
| 写入尚不存在的 `docs/new.md`，或覆盖 `docs/api/guide.md` | 前者是新建，后者位于子目录，均交回原审批 |
| 先 `cd docs` 再用 `&&` 连接写入命令 | 整条交回原审批 |

支持的 Bash 写法使用固定相对路径和单引号包住的结束标记。下例中的 `>` 覆盖已有文件，换成 `>>` 则是追加。

```bash
cat <<'END' > docs/guide.md
项目使用说明
END
```

## 从一次已保存的会话学习

在用户设置 `~/.chrys/settings.yaml` 中设置学习间隔。例如，每次主智能体回复后自动学习：

```yaml
approval:
  baseline_learn_every: 1
```

默认值为 `0`，只在手动运行 `learn` 时学习。设为 `3` 时，各会话在第 3、6、9 次成功保存回复后分别学习；恢复会话继续计数，新会话从零开始。工具调用和中断的回复不计数。手改配置后在 TUI 空闲时执行 `/reload`。也可在设置的“安全 → 审批”中修改。

每次触发都从当时已保存的完整会话提取审批证据，使用会话当前模型和 `both` 锚点。若上一次提取仍在运行，本次快照进入后台队列。聊天可以继续，学习器按顺序处理每个快照。新规则仍需手动激活。

也可以随时手动学习：

1. 在本分支的检出目录运行 `uv sync` 和 `uv run icode`。首次使用可按 **F4** 配置模型。用主智能体在手动或自动审批模式下完成一次涉及文件写入的任务。在 TUI 的 `/sessions` 中复制已保存的会话 ID。
2. 在同一检出目录运行以下命令。用上一步的会话 ID 替换 `SESSION_ID`，用模型列表中的配置 ID 替换 `MODEL_PROFILE_ID`。

   ```sh
   uv run icode model list
   uv run icode approval baseline learn --session SESSION_ID --model MODEL_PROFILE_ID --anchors both
   uv run icode approval baseline list
   ```

   `--anchors query` 从包含偏好表达的用户指令选片段，`call` 从有审批来源的工具调用选片段。`both` 是默认值，会合并两路选中的同轮证据。提取时会把片段中的用户原话、调用标识、动作、路径和审批来源发送给指定模型，本地代码负责校验证据并生成路径正则。

3. 检查 `list` 输出中的作用域、动作、路径规则、证据 ID 和状态。单次人工批准、判官批准、原生自动放行都可以提出候选。用户明确说“以后允许直接覆盖 docs/*.md”也会先生成 `candidate`。只有手动启用才成为 `active`。要启用候选，或撤销已有规则，复制规则的 `id` 替换下面的 `RULE_ID`，执行相应命令。

   | 目的 | 命令 |
   | --- | --- |
   | 启用候选，使其参与之后的审批 | `uv run icode approval baseline activate RULE_ID` |
   | 仅在指定的已保存会话中启用候选 | `uv run icode approval baseline activate RULE_ID --session SESSION_ID` |
   | 仅在指定会话暂停该规则并回退到原生审批 | `uv run icode approval baseline revoke RULE_ID --session SESSION_ID` |
   | 将空工作区的历史规则绑定到同一主目录下的命名工作区并启用 | `uv run icode approval baseline activate RULE_ID --workspace "工作区名称"` |
   | 撤销授权，使规则停止匹配 | `uv run icode approval baseline revoke RULE_ID` |

`list` 的 `scope` 和 `session_id` 显示生效范围。会话级规则有独立 ID，恢复原会话时生效，其他会话或分叉会话继续使用自己的规则。共享候选默认按工作区及实际根目录复用。

规则保存在当前用户的 iCode 配置目录下的 `approval-baselines.json` 中。已由基线放行的调用不会成为新的正例。分支自带的测试覆盖了两种工具共用一条规则、复合命令回退等行为。

```sh
uv run pytest -n0 -q tests/service/approval/test_personalized_baselines.py
```

[审批模式与个性化基线](docs/zh-Hans/guides/configuration/approval.md#个性化审批基线) · [查找已保存的会话](docs/zh-Hans/guides/daily-use/sessions.md)

### 审阅候选证据

`approval baseline list` 中的 `details` 逐条显示批准来源、原始会话、用户消息引用和实际路径。`inference_types` 区分用户明确表达的持续偏好（`ongoing`）和从已批准调用推断的候选（`inferred`）。历史记录无法证明来源时显示 `unknown`。

一次人工、判官或原生策略批准都可以产生精确路径候选。模型推荐 `docs/*.md` 时，学习器会核对用户是否明确授权了这个操作和范围，或同一作用域内是否已有针对两个不同匹配文件的独立人工批准。`generalization` 和证据 ID 可以用来核对原因。证据不足时只保留实际文件。用户可以自行选择范围并激活，例如：

```sh
uv run icode approval baseline activate RULE_ID --selector 'docs/*.md'
```

新审批在原调用中记录逻辑轮次、原始证据 ID 和当时已送达模型的用户消息引用。压缩和 fork 保留这些引用。缺少必要原文时跳过学习；旧格式会话仍支持有限提取。保存审阅元数据时使用版本 3，保存带证据 ID 的共享反例时使用版本 4。旧规则保留原 ID、作用域和状态。

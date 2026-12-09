# iCode 个性化权限审批

本分支让主智能体复用当前用户在同一工作区的审批偏好。例如，用户可以允许覆盖 `docs/` 直属的 Markdown 文件。目标文件已存在时，内置 `write_file` 可使用这条覆盖规则。创建新文件和使用 `edit_file` 局部编辑分别需要创建规则和编辑规则。

## 在线审批如何使用规则

主智能体处理工具调用时，iCode 先检查原生快速放行条件和已记住的授权。仍需审批的调用进入动作解析（Action Parse）。解析器根据工具参数和目标文件状态确定操作类型与相对路径，全程在本地执行。只有工作目录、工作区标识、操作类型和路径正则都与一条已启用规则匹配时才放行。其余调用继续走当前模式下的 iCode 审批流程。

下表假设只启用了一条规则，操作类型为 `file.overwrite`，路径为 `docs/*.md`，且 `docs/guide.md` 已存在。

| 工具调用 | 个性化审批的处理 |
| --- | --- |
| `write_file` 写入 `docs/guide.md`，并指定 `overwrite=true` | 识别为覆盖，命中规则 |
| `edit_file` 替换该文件中的一段文字 | 识别为 `file.edit`，交回原审批 |
| 写入尚不存在的 `docs/new.md`，或覆盖 `docs/api/guide.md` | 前者是新建，后者位于子目录，均交回原审批 |
| 通过 Shell 命令写入同一个文件 | 按 iCode 的 Shell 审批和执行设置处理 |

学习器只处理内置 `write_file` 和 `edit_file` 的审批记录。旧会话里的 Shell 调用也会跳过。旧版的 `file.append` 规则可以查看和撤销，不能再激活或放行调用。

## 从一次已保存的会话学习

在用户设置 `~/.chrys/settings.yaml` 中设置学习间隔。例如，每次主智能体回复后自动学习：

```yaml
approval:
  baseline_learning_interval_replies: 1
```

默认值 `0` 暂停自动学习。设为正整数后，每累计相应次数的成功保存回复就安排一次后台处理。同一会话的重复触发会合并。学习器先处理撤销，再对新增或变化的证据提出建议。**新规则须手动激活。**

聊天中的撤销要等自动或手动学习处理。需要立即停用时，先用 `icode approval baseline list` 查找 ID，再用 `icode approval baseline revoke RULE_ID` 撤销并确认。仅暂停当前会话时加上 `--session SESSION_ID`。详见[审批方式选择与计数规则](docs/zh-Hans/guides/configuration/approval.md#个性化审批基线)。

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

明确说“以后覆盖 `./docs/guide.md` 先问我”时，只会撤销匹配的覆盖许可。引用调用时的目录链接也会使用当时记录的物理目标。如果上一轮没有对应操作，或存在多个可能目标，请按规则 ID 撤销。

存储为撤销预留了空间。如果写入失败且留下 `approval-baselines.paused` 或 `approval-baselines.blocked`，个性化放行会暂停。请先查看 `approval baseline list` 的提示，并按[恢复说明](docs/zh-Hans/guides/configuration/approval.md#个性化审批暂停时如何处理)核对撤销。

### 审阅候选证据

共享反例先到时，学习器会过滤匹配的候选。候选已经存在时，匹配的共享反例会将它标为 `revoked`，保留原批准证据，并在 `candidate_withdrawal` 中记录一条触发撤销的反例。失效的会话候选不会自动变成会话拒绝。重放旧会话可以修正此前遗漏的候选。按 ID 手动重新激活后，同一反例不会再次撤销规则，新的反例仍会生效。

`approval baseline list` 在 `shared_counterexamples` 中单独列出最多 64 条匹配的共享反例，包含路径和证据 ID。`shared_counterexample_count` 是匹配总数。审阅时请同时查看规则状态，已重新激活的规则也可能有历史反例。

`approval baseline list` 中的 `details` 逐条显示批准来源、原始会话、用户消息引用和实际路径。`inference_types` 区分用户明确表达的持续偏好（`ongoing`）和从已批准调用推断的候选（`inferred`）。历史记录无法证明来源时显示 `unknown`。

一次人工、判官或原生策略批准都可以产生精确路径候选。模型推荐 `docs/*.md` 时，学习器会核对用户是否明确授权了这个操作和范围，或同一作用域内是否已有针对两个不同匹配文件的独立人工批准。`generalization` 和证据 ID 可以用来核对原因。证据不足时只保留实际文件。用户可以自行选择范围并激活，例如：

```sh
uv run icode approval baseline activate RULE_ID --selector 'docs/*.md'
```

新审批在原调用中记录逻辑轮次、原始证据 ID 和当时已送达模型的用户消息引用。压缩和 fork 保留这些引用。缺少必要原文时跳过学习；旧格式会话仍支持有限提取。版本 3 保存审阅元数据，版本 4 保存共享反例 ID，版本 5 单独保存会话撤销 ID。每条规则最多展示 64 条证据，较早的撤销仍可去重。旧规则保留原 ID、作用域和状态。升级时只能导入旧文件中仍然存在的撤销 ID。

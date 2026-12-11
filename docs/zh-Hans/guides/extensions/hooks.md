# 配置和编写 Hooks

钩子（Hooks）用于在指定事件发生时自动运行本地脚本或命令，例如每轮结束后记录日志、工具执行前校验参数，或提交消息时为模型补充提醒。

本指南通过上手示例介绍如何编写和启用钩子。完整的事件、字段、默认值与输入输出协议请参阅 [Hooks 配置参考](../../reference/hooks.md)。如果希望用进程内 Python 函数拦截或修改工具调用，请参阅 [Python 扩展中的工具钩子](./python-extensions.md#检查或修改工具调用)（运行顺序早于此处配置的钩子）。

> **安全提示**：钩子以当前用户权限直接运行，不经过审批也不受沙箱限制，且可能接收对话内容、工具参数和结果。启用工作目录自带的钩子前，请先审查其配置与脚本，并避免向外泄露敏感信息。

## 创建第一个钩子

以下示例为当前工作目录添加一个钩子：每轮结束后，将轮次编号和状态追加到 `hook-events.log`。

### 1. 创建配置

新建 `.chrys/hooks/hooks.yaml`：

```yaml
hooks:
  - id: record-turn
    event: after_turn
    run:
      type: script
      path: scripts/record_turn.py
```

`id` 在同一配置文件中必须唯一。脚本相对路径以配置文件所在目录为基准，因此 `scripts/record_turn.py` 指向 `.chrys/hooks/scripts/record_turn.py`。

### 2. 创建脚本

新建 `.chrys/hooks/scripts/record_turn.py`：

```python
import json
import os
from pathlib import Path

with open(os.environ["CHRYS_HOOK_PAYLOAD_FILE"], encoding="utf-8") as payload_file:
    payload = json.load(payload_file)

with Path("hook-events.log").open("a", encoding="utf-8") as log_file:
    log_file.write(f"turn={payload['turn']} status={payload['status']}\n")
```

iCode 通过环境变量 `CHRYS_HOOK_PAYLOAD_FILE` 传入本次事件的 JSON 输入文件（`after_turn` 包含 `turn` 和 `status`）。脚本默认在当前会话的工作目录中运行。

### 3. 加载并验证

在工作目录中运行以下命令校验配置（不会执行钩子）：

```shell
icode hook validate
```

无误时会输出类似：

```text
PASS 1 file · 1 hook
```

工作目录钩子默认关闭。在 TUI 中按 **F10** 打开“设置”，在“安全管控 → 工作目录信任”中勾选“加载工作目录钩子”（若已勾选，在空闲时执行 `/reload` 即可生效）。

随后可按以下方式确认生效：

- 运行 `icode hook list`，确认 `Working directory hooks` 显示为 `(loaded)` 且列出 `record-turn`。
- 在 TUI 中输入 `/runtime` 打开“钩子”标签页确认已加载。发送一条消息并等待本轮结束，工作目录中应生成包含 `turn=1 status=ok` 的 `hook-events.log`。

## 示例：按工具参数阻止操作

使用 `before_tool_call` 和 `blocking` 模式可在工具运行前拦截操作。以下示例阻止文件写入工具修改 `.env` 文件。

将以下条目添加到 `.chrys/hooks/hooks.yaml` 的 `hooks` 列表中：

```yaml
  - id: protect-env
    event: before_tool_call
    match:
      tool_kind: filesystem.write
      args:
        path:
          regex: "(^|[\\\\/])\\.env$"
    run:
      type: script
      path: scripts/protect_env.py
    execution:
      mode: blocking
      timeout_seconds: 5
      on_error: block
```

创建 `.chrys/hooks/scripts/protect_env.py`：

```python
import json
import os

with open(os.environ["CHRYS_HOOK_RESULT"], "w", encoding="utf-8") as result_file:
    json.dump(
        {"action": "block", "reason": "不允许通过文件写入工具修改 .env"},
        result_file,
        ensure_ascii=False,
    )
```

脚本通过 `CHRYS_HOOK_RESULT` 指定的结果文件返回决定（stdout/stderr 不会作为操作决定解析）。设置 `on_error: block` 后，脚本启动失败、超时或返回非零退出码时也会阻止调用。注意此规则只拦截 `filesystem.write`，不影响 Shell 命令。

执行 `/reload` 后，让智能体尝试用文件写入工具修改一个测试 `.env` 文件，即可确认调用在执行前被拒绝并显示上述原因。

## 示例：操作前请你确认

钩子也可以把决定交给你。以下示例在任意包含 `prod` 的 Shell 命令运行前弹出确认。

将以下条目添加到 `.chrys/hooks/hooks.yaml` 的 `hooks` 列表中：

```yaml
  - id: confirm-prod
    event: before_tool_call
    match:
      tool_kind: shell
      args:
        command:
          contains: prod
    run:
      type: script
      path: scripts/confirm_prod.py
    execution:
      mode: blocking
      timeout_seconds: 5
```

创建 `.chrys/hooks/scripts/confirm_prod.py`：

```python
import json
import os

with open(os.environ["CHRYS_HOOK_RESULT"], "w", encoding="utf-8") as result_file:
    json.dump(
        {"action": "ask", "reason": "此命令提到了 prod，是否运行？"},
        result_file,
        ensure_ascii=False,
    )
```

命中时，iCode 会展示钩子原因和命令：选择**继续**放行，选择**取消**拒绝。等待确认的时间不计入超时。完整规则见[请你确认](../../reference/hooks.md#请你确认)。

## 示例：为模型添加系统提醒

`user_prompt_submit` 钩子可在用户提交消息时为模型附加提醒。以下示例仅对 Code 智能体生效，提醒它在修改 Python 文件后运行测试。

将以下条目添加到 `.chrys/hooks/hooks.yaml` 的 `hooks` 列表中：

```yaml
  - id: remind-python-tests
    event: user_prompt_submit
    match:
      profile: Code
    run:
      type: script
      path: scripts/remind_python_tests.py
    execution:
      mode: blocking
      timeout_seconds: 5
```

创建 `.chrys/hooks/scripts/remind_python_tests.py`：

```python
import json
import os

with open(os.environ["CHRYS_HOOK_RESULT"], "w", encoding="utf-8") as result_file:
    json.dump(
        {"system_reminder": "修改 Python 文件后，运行与改动相关的测试。"},
        result_file,
        ensure_ascii=False,
    )
```

执行 `/reload` 后生效。阻塞式钩子成功返回后，iCode 会将提醒包在 `<system-reminder>` 标签中随用户消息一起发给模型（对话界面不显示该提醒）。如需按消息内容有条件地注入提醒，可读取 `CHRYS_HOOK_PAYLOAD_FILE` 中的 `text` 字段再决定是否写入结果文件。

用 Code 智能体发送一条消息后，可在侧栏的“钩子”标签页中点击本次运行记录，查看“输出”中的结果文件以验证提醒已生效。

## 选择运行方式

按当前操作是否需要等待钩子结果选择 `execution.mode`：

| 需求 | 模式 | 说明 |
| --- | --- | --- |
| 执行前检查、拒绝或修改操作 | `blocking` | 等待钩子完成并采纳结果文件中的决定 |
| 不阻塞当前操作，但在本轮或会话结束时等待收尾 | `async` | 立即继续，在轮次或会话结束时等待完成（受等待上限限制） |
| 通知或可随时中断的记录任务 | `fire_and_forget` | 立即继续且退出时不等待（默认模式） |

关于等待上限、`delivery: durable` 重试等详细配置，参阅 [Hooks 配置参考 — 执行方式](../../reference/hooks.md#执行方式)。

## 用 /reload 应用修改

修改钩子配置文件后，在会话空闲时执行 `/reload`，iCode 会重新读取全局配置以及（若已开启信任）工作目录配置，后续事件即按新规则运行：

- 规则有变更时，新规则替换旧规则，运行中的异步钩子按会话结束规则收尾，`session_start` 不会重跑。
- 若配置文件无法读取或存在无效规则，iCode 会保留当前生效的全部规则并提示具体出错位置，修正后再次执行 `/reload` 即可。

## 查看运行过的钩子

对话期间，右下角会提示正在等待的钩子；点击它或按 **Ctrl+G** 打开侧栏并切换到“钩子”标签页，即可查看本次启动以来对话中运行过的钩子记录、状态图标与耗时。点击任意记录可查看“输入”（payload 与运行方式）和“输出”（结果文件、采纳情况及 stdout/stderr）。要查看当前已加载的全部钩子规则，输入 `/runtime` 打开“钩子”标签页。

## 使用全局钩子

如果希望同一套钩子对所有工作目录生效，可将配置写入全局路径（macOS/Linux 为 `~/.chrys/hooks/hooks.yaml`，Windows 为 `%APPDATA%\chrys\hooks\hooks.yaml`）。全局配置与工作目录配置可同时生效，执行顺序与合并规则参阅[配置文件位置](../../reference/hooks.md#配置文件位置)和[多个钩子的执行顺序与配置合并](../../reference/hooks.md#多个钩子的执行顺序与配置合并)。

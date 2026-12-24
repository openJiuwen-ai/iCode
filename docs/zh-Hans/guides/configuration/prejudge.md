# 结构化 Shell Pre-Judge

iCode 可选使用 Tree-sitter 与字面量 YAML 规则在进入常规审批前预审 Bash 命令。该功能**默认关闭**，且只返回 **ALLOW**（自动放行）或 **DEFER**（交给原有审批流程），本身不会直接拒绝命令。现有的 Hooks、只读快捷放行、已记住审批和执行前 Shell 命令过滤器均不受影响。

结构化 `ALLOW` **仅支持 Bash 和 Git Bash**；zsh（macOS 默认）和 PowerShell（Windows 默认）始终 `DEFER` 到原有审批流程。在 macOS 上可通过 `SHELL=/bin/bash icode` 启动以使用 Bash；在 Windows 上，只有经由 `git_bash` 工具（安装 Git Bash 后可用）发起的调用符合条件。

将配置文件放在受信任的用户配置目录中（macOS/Linux 为 `~/.chrys/prejudge.yaml`，Windows 为 `%APPDATA%\chrys\prejudge.yaml`）。该策略对该配置目录的所有智能体配置和工作区统一生效。

```yaml
schema_version: 1
mode: "shadow"
policy_id: example-v1
rules:
  - id: allow-git-status
    effect: allow
    target: command
    match:
      argv_exact: [git, status]
  - id: allow-echo
    effect: allow
    target: command
    match:
      argv_first: [echo]
```

## 匹配规则与运行模式

每条规则须指定 `effect: allow`、`target: command`，并在 `match` 中使用以下**唯一**字面量匹配器（须为非空字符串列表，不支持正则、通配符或逻辑组合；未匹配时默认 `DEFER`）：

| 匹配器 | 含义 |
| --- | --- |
| `argv_exact: [git, status]` | 完整静态参数列表与给定序列完全一致 |
| `argv_first: [echo]` | 完整静态参数列表的首个命令词与给定项一致（须为单元素列表） |

> 对含高风险子命令或参数的工具优先使用 `argv_exact`：例如 `argv_first: [git]` 会放行所有静态参数的 Git 子命令（包括修改或删除操作）。匹配按字面命令词进行，不做路径规范化（`rm` 不会匹配 `/bin/rm`）。

通过 `mode` 控制行为（推荐使用带引号的字符串；空文件、`mode: false` 或未加引号的 `mode: off` 均视为关闭，不会加载解析器）：

- **`"off"`**：关闭功能。
- **`"shadow"`**：仅记录建议的 `ALLOW`/`DEFER` 判定，不改变实际审批行为。可正常解析但规则无效时会告警并停止观察。
- **`"enforce"`**：启用符合条件的 `ALLOW` 放行。配置无效会导致加载失败。

任何模式下，若 YAML 语法本身损坏，正常启动审批时会报错并指出文件路径。

## 安装可选解析器

`shadow` 和 `enforce` 模式需要在运行 iCode 的同一 Python 环境中安装固定版本解析器。标准 wheel 和离线二进制包未内置这些解析器，`off` 模式无需安装。

以下示例使用 Python 3.14。如果 iCode 运行在 Python 3.15 上，请在 uv 命令中使用 `--python 3.15`。当前固定版本的 tree-sitter 在 3.15 上需要使用 C 编译器从源码构建。

| 安装方式 | 命令 |
| --- | --- |
| 源码检出 | `uv sync --locked`，再运行 `uv run icode` |
| uv tool | `uv tool install --reinstall --python 3.14 --with tree-sitter==0.25.2 --with tree-sitter-bash==0.25.1 iCode-TUI` |
| pipx（已安装 `iCode-TUI`） | `pipx inject iCode-TUI "tree-sitter==0.25.2" "tree-sitter-bash==0.25.1"` |

可在对应环境中运行 `python -c "from importlib.metadata import version; print(version('tree-sitter'), version('tree-sitter-bash'))"` 确认版本。

## 放行条件与隔离启动

只有当命令语法完整、不涉及敏感目标且**每一条可执行命令**都匹配 `ALLOW` 规则时，才会触发结构化放行：

- 动态展开、重定向、通配符、多数控制流、包装命令（如 `command`、`env`、`time`、`eval`、子 Shell）以及改变目录的复合命令（如 `cd sub && git status`）均会 `DEFER` 到原有审批流程（原有只读快捷放行在 `DEFER` 后仍照常生效）。
- 对于分隔符带引号且边界明确的 Bash here-document，Pre-Judge 将正文视为字面输入，仍会检查命令头和后续命令。
- 每个 iCode 进程最多同时运行四个预审启动检查。取消检查后，正在进行的文件系统读取仍会占用名额，直到读取结束。名额用尽时，新命令回退到常规审批（`reason=launch_check_busy`）。已通过预审的命令在执行前最多等待 250 毫秒获取复核名额。如果仍无名额，iCode 会提示检查已满并停止本次启动，文件系统恢复响应后可重试。只有复核成功才能启动。
- 符合条件的命令会以 `bash --noprofile --norc` 执行，并从子进程环境中移除 `BASH_ENV`、`ENV` 和 `BASH_FUNC_*`，因此依赖 Shell 启动脚本或继承函数的命令可能表现不同。
- 如果 `PATH` 中包含相对路径或位于工作区内的目录（例如已激活的项目 `.venv`，或将用户主目录作为工作区），或目标可执行文件位于工作区内，结构化放行会被禁用（诊断中记为 `reason=untrusted_launch_context`）并回退到常规审批。请将可信程序和搜索目录放在智能体无法修改的位置。

## 审批边界与生效时机

- **跳过 `BYPASS`**：`BYPASS` 模式（含 `icode run` 和 `icode workflow run`）完全跳过 Pre-Judge，不验证配置也不写 shadow 日志。
- **审批与过滤顺序**：强制敏感目标检查优先；符合条件的结构化 `ALLOW` 或原有只读放行可先于已记住审批、自动审批裁判或人工弹窗满足 `shell: require`。`enforce` 模式下，若 Pre-Judge 在解码参数、子 Shell 或包装命令中发现隐藏的敏感目标或无法可靠分析的来源，会将命令送入常规审批（即使配置了 `shell: auto` 或 `rules: []`）。
- **与人工编辑和过滤器配合**：用户在审批弹窗中编辑并批准的命令不会再经 Pre-Judge 或裁判模型重审，但仍须经过 `before_tool_call` Hooks 和执行前 Shell 命令过滤器（参见[配置审批模式](./approval.md)）。Pre-Judge 是快捷审批层，不是沙箱，也与 `shell_filter: read_only` 预设相互独立。
- **进程级快照**：`prejudge.yaml` 在每个 iCode 进程中加载一次（若以 `BYPASS` 启动，则在首次切回 `MANUAL`/`AUTO` 时加载）。`/new`、恢复会话或切换智能体不会重新加载；修改配置或安装解析器后请**重启 iCode** 生效。

## 查看 Shadow 诊断日志

`shadow` 模式按与 `enforce` 相同的规则评估命令但不干预审批，日志中不包含命令原文或策略片段：

- **TUI**：在配置目录的 `logs/debug.log` 中搜索 `shadow route=`。
- **ACP**：开启 `CHRYS_OTEL=true`（保持遥测端点和敏感数据采集未配置），在会话目录的 `otel/logs.jsonl` 中查看。

日志中的 `policy_candidate` 表示规则本身是否匹配，`route` 表示最终是否符合结构化放行，`decoded_sensitive_target=true` 或 `unresolved_carrier=true` 表示发现敏感目标或无法确认的子命令来源（在 `enforce` 模式下会要求常规审批）。`shell_review` 表示 Shell 命令需要审批的原因，`launch` 表示是否已准备好隔离启动，或仅在 Shadow 模式下进行预演。

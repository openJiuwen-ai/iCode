# RSI 实验（实验性）

RSI（Recursive Self-Improvement）是一套**实验性离线优化闭环**：使用固定评测集为智能体配置打分，由优化模型提出小范围改动，仅在分数严格提升时采纳候选，最后导出 YAML 供人工审阅。

目前 RSI **仅支持命令行**（`icode rsi …`），没有 TUI 或 ACP 入口。任务数据保存在 `<config_dir>/rsi/tasks/`（macOS/Linux 默认为 `~/.chrys/rsi/tasks/`），与聊天会话和工作流会话相互独立。

> [!WARNING]
> 评测与优化均以无交互模式运行，**不会弹出工具审批提示**（与 `icode run` 相同）。导出的智能体配置在投入使用前务必人工审阅。

## 工作流程

```text
  数据集 JSON           基线智能体配置
       │                       │
       ▼                       ▼
  dataset validate ──► create 任务 ──►（可选）eval 基线
                                          │
                                          ▼
                                      optimize
                          ┌───────────────┴───────────────┐
                          │  给基线打分                   │
                          │  提出白名单改动               │
                          │  门控验证（快速拒绝→全量确认）│
                          │  分数严格提升才采纳           │
                          └───────────────┬───────────────┘
                                          │
                                     get / tree
                                          │
                                          ▼
                                 审阅 → install（导出）
```

| 阶段 | 说明 | 常用命令 |
| --- | --- | --- |
| 准备用例 | 编写提示词与断言/判分脚本 | 编辑数据集 JSON → `dataset validate` |
| 创建任务 | 初始化独立任务目录并绑定数据集 | `create --dataset …` |
| 基线打分（可选） | 优化前查看当前智能体表现，或复测导出结果 | `eval --task …` / `eval --dataset …` |
| 迭代优化 | 多轮基线 → 改动 → 门控 → 采纳/拒绝 | `optimize` |
| 查看分析 | 查看分数、演进树与候选 YAML | `get` / `tree` |
| 导出配置 | 将最佳候选导出为 YAML（不会热加载） | `install` |

## 使用步骤

### 1. 编写数据集

按 `chrys-rsi.dataset.v1` 格式创建 JSON 文件（结构见[数据集格式](#数据集格式chrys-rsidatasetv1)）。每个用例包含 `prompt` 以及 `evaluation.expect` 断言或本地判分脚本 `script`。

涉及代码仓任务时，可通过 `workdir` 指定种子目录。源目录按只读处理，RSI 会为每个用例在系统临时目录中隔离出一份独立副本或私有 Git 克隆，不会修改原仓库。若系统默认临时目录空间不足，可通过环境变量 `TMPDIR`（Windows 为 `TEMP`）指定其他位置。

编写 `prompt` 时不要直接泄露待检查的期望字符串或答案，否则基线可能侥幸通过，导致优化失去方向。

### 2. 校验数据集

创建任务前先检查数据集格式：

```bash
icode rsi dataset validate ./suite.json
```

### 3. 创建任务

```bash
icode rsi create \
  --name live-probe \
  --max-iterations 2 \
  --dataset ./suite.json \
  --instruction "Append the missing requirements so the checks pass. Do not replace existing instructions."
```

命令会输出形如 `rsi-…` 的任务 ID，并将数据集与种子目录快照保存到任务目录中。`--instruction` 是给优化模型的指导说明（用于约束改动方向），而非评测用例的用户提示词；`--max-iterations` 为 `optimize` 的默认轮数上限。

### 4. 基线打分（可选）

正式优化前，可先对当前智能体配置跑一次评测（也可以直接跳到 `optimize`，优化会自动先跑基线）：

```bash
icode rsi eval --task rsi-<id> -a Code -m <model>
```

使用 `--profile` 替代 `-a` 可直接评测磁盘上的 YAML 文件，常用于在未参与优化的留出数据集上复测导出结果：

```bash
icode rsi eval --dataset ./held-out.json --profile ./candidate.yaml -m <model>
```

命令会输出 `passed=N/M` 和 `errored=K`。环境或模型调用失败以及超时用例会自动重试一次，以第二次结果为准：

- **`errored`**：模型/服务商错误或工作目录准备失败；计入未通过，解读分数前应先排查。
- **`case_timeout`**：两次均达到 `--timeout` 上限，归类为失败。
- **`agent_error`**：智能体自身中止（如超出上下文窗口、被内容策略拒绝或在无交互模式下向用户提问），不重试。
- **`judge_tampered`**：智能体修改了任务目录中的判分文件，RSI 会自动还原并判该用例失败。

> 如果用例提供了 `fixture`，也可以通过 `icode rsi eval --task rsi-<id> --stub` 进行不调用模型的干跑检查。若指定 `--out DIR`，输出目录须位于 Git 仓库和种子源目录之外。

### 5. 运行门控优化

```bash
icode rsi optimize rsi-<id> --agent Code -m <model> --epochs 2 --timeout 180
```

每次 `optimize` 运行按以下流程执行：

1. **基线打分**：真实用例评测必须传入 `--agent`（可再配合 `--profile` 用本地 YAML 覆盖基线配置）；省略 `--agent` 时用例评测走模拟（stub）模式，但只要传入 `--optimizer-model` 仍会调用真实模型提出改动（同时省略 `--agent` 和 `--optimizer-model` 才完全不调用模型）。若基线存在 `errored` 用例，优化会中止并报错。
2. **提出改动**：优化模型根据失败摘要和本轮已采纳/已拒绝的历史记录，仅从以下三类白名单改动中提出修改：
   - `append_instructions`：在原有指令末尾追加内容（不覆盖原指令）
   - `upsert_inline_skill`：新增或更新内联 Skill
   - `remove_inline_skill`：移除内联 Skill
3. **生成候选**：将修改后的候选配置写入 `<task>/run/candidates/<run>-epoch-N/`。
4. **门控验证**：先只重跑当前未通过的用例（快速拒绝）；若合并分数优于当前最佳，再跑完整评测集确认无回归后才采纳。候选用例若发生环境错误（`errored`），该轮记为 `inconclusive` 且不采纳。
5. **终止条件**：达到 `--epochs` 上限、拿到满分（`perfect=True`），或优化模型主动返回空改动列表时结束。

常用参数组合：

```bash
# 分别指定优化模型与被测智能体模型
icode rsi optimize rsi-<id> --agent Code --optimizer-model <proposer> -m <tester>

# 基于本地 YAML 文件作为基线
icode rsi optimize rsi-<id> --agent Code --profile ./base.yaml -m <model>
```

> 传入 `--agent` 时，若基线智能体配置绑定了有效的 `model.profile_id`，用例评测始终优先使用该绑定模型；仅在未绑定模型时才使用 `-m` 指定的模型（省略 `-m` 则使用当前默认模型）。同一任务多次运行 `optimize` 时，`run/best.json` 会在同类且同基线的运行打平或更高分时更新，在同类运行更换基线或从模拟切换到真实评测时也会被替换（已有真实评测结果时，后续模拟运行即使换了基线也不会覆盖原指针）；执行 `install` 前请核对 `icode rsi get` 中的 `last_optimize_install_candidate`（对应 `optimize` 输出中的 `install_candidate`，未必等于最近一次运行的 `best_candidate`）。

### 6. 查看结果

```bash
icode rsi get rsi-<id>
icode rsi tree rsi-<id>
```

也可以直接查看任务目录（默认位于 `~/.chrys/rsi/tasks/rsi-<id>/`）下的产物：

| 路径 | 含义 |
| --- | --- |
| `run/best.json` | 当前最佳已采纳候选的指针 |
| `run/candidates/<run>-…/` | 各轮候选智能体配置 YAML 与 `mutations.json` |
| `run/analysis/<run>/epoch-N.json` | 失败摘要与该轮提议的改动 |
| `run/evaluations/<label>/eval-<id>/` | `scorecard.json`、`cases.jsonl` 与各用例的工作目录 |
| `tree.json` | 候选演进树（`ADOPTED` / `REJECTED`） |

### 7. 导出配置供审阅

RSI 不会将优化结果热加载到运行中的会话，需通过 `install` 导出后人工审阅：

```bash
# 默认导出到 <task>/export/<name>.yaml
icode rsi install rsi-<id>

# 导出到指定路径（也可通过 --candidate <run>-epoch-N 指定非最佳候选）
icode rsi install rsi-<id> --out ./candidate.yaml

# 显式写入用户 agents 目录（与内置智能体同名时会自动重命名为副本）
icode rsi install rsi-<id> --user --user-dir ~/.chrys/agents

# 覆盖已存在的目标文件
icode rsi install rsi-<id> --out ./candidate.yaml --force
```

`--out` 与 `--user` 互斥。除默认的 `<task>/export/` 路径外，覆盖已有文件均需显式传入 `--force`。

### 8. 清理任务

任务目录会保留每次评测与优化的候选及用例工作区，占用空间会随运行次数增长。不再需要时可执行清理：

```bash
icode rsi list
icode rsi delete rsi-<id>
```

## 命令一览

| 命令 | 说明 |
| --- | --- |
| `dataset validate <file>` | 校验数据集 JSON 格式，不创建任务、不调用模型 |
| `create` | 创建任务目录，可选通过 `--dataset` 绑定并快照数据集 |
| `list` / `get <task>` | 列出全部任务，或查看单个任务摘要 |
| `eval` | 运行一次评测（支持 `--task` 或 `--dataset`，以及 `-a`、`--profile` 或 `--stub`） |
| `optimize <task>` | 运行多轮门控优化闭环 |
| `tree <task>` | 打印候选演进树 |
| `install <task>` | 导出最佳或指定候选 YAML（支持 `--out`、`--user --user-dir`、`--force`） |
| `delete <task>` | 删除任务目录（其他命令正在使用该任务时拒绝删除） |

> `icode rsi --help` 中列出的 `start` 命令仅使用模拟提供方，不执行真实模型优化；真实优化请使用 `optimize`。

## 数据集格式（`chrys-rsi.dataset.v1`）

```json
{
  "schema_version": 1,
  "dataset_id": "demo",
  "support_files": ["check_helpers.py", "expected/"],
  "cases": [
    {
      "case_id": "hello-file",
      "prompt": "Write hello.txt containing hello world",
      "workdir": {
        "from": "./seeds/mini-app",
        "strategy": "copy"
      },
      "evaluation": {
        "method": "script_based",
        "expect": {
          "response_contains": ["hello"],
          "files_exist": ["hello.txt"],
          "file_contains": { "hello.txt": ["hello world"] }
        },
        "script": "optional_check.py"
      }
    }
  ]
}
```

- **`evaluation.method`**：目前仅支持 `script_based`（暂不支持 LLM-as-judge）。仅 `prompt` 和工作目录会提供给智能体，`evaluation.*` 只用于判分。
- **`workdir`**（可选）：为用例初始化隔离工作目录。
  - `from`：绝对路径，或相对于数据集 JSON 所在目录的路径。
  - `strategy`：`copy`（默认，复制整个目录树，包括 `.env` 等被 Git 忽略的文件）或 `git_clone`（创建私有 Git 克隆，仅包含已提交内容，不含未跟踪文件和 submodule）。指向源目录外的符号链接会被拒绝。
  - `ref`（可选）：`git_clone` 时指定的分支或提交。
- **`evaluation.expect`**：支持 `response_contains`、`response_not_contains`、`response_regex`、`files_exist`、`file_contains` 和 `file_equals`。所有声明的检查均通过时用例才算通过。
- **`evaluation.script`**（可选）：须位于数据集目录内，作为可信本地代码运行（`stdin` 关闭），通过环境变量接收 `CHRYS_RSI_WORKDIR`（用例工作目录）、`CHRYS_RSI_RESPONSE_PATH`（智能体最终回复文件）和 `CHRYS_RSI_DATASET_DIR`（数据集脚本目录）。
- **`support_files`**（可选，顶层字段）：声明判分脚本依赖的辅助文件或目录（相对数据集 JSON 所在目录）。判分前 RSI 会将脚本与这些文件复制到独立临时目录运行，未列出的文件在脚本中不可见。
- **`fixture`**（可选）：仅用于 `--stub` 干跑的预设输出；真实评测时省略。

评测结果写入输出目录下的 `eval-<id>/scorecard.json` 与 `cases.jsonl`。

## 演示样例：Rust 复数计算器

iCode 源码仓库的 `playground/rsi/complex-calc/` 提供了一个完整的端到端样例（需克隆源码仓库，不在安装包内，运行环境需安装 `cargo`）：

- `dataset.json`：单个编程用例，要求从零实现名为 `complex_calc` 的 Cargo 二进制程序。
- `seed/`：空种子目录。
- `check.py`：可信判分脚本，负责执行 `cargo build` 并测试各类复数运算、优先级、右结合幂运算与非法输入报错。

在仓库根目录执行以下命令即可走完整个闭环：

```bash
# 1. 校验并创建任务
icode rsi dataset validate playground/rsi/complex-calc/dataset.json
icode rsi create --name complex-calc --max-iterations 2 \
  --dataset playground/rsi/complex-calc/dataset.json \
  --instruction "Prefer clear parsing, right-associative ^, and strict rejection of malformed operator sequences. Append guidance; do not replace existing instructions."

# 2. 运行门控优化（冷编译较慢时可调大 --timeout）
icode rsi optimize rsi-<id> --agent Code -m <model> --epochs 2 --timeout 600

# 3. 查看演进树并导出候选配置
icode rsi get rsi-<id>
icode rsi tree rsi-<id>
icode rsi install rsi-<id> --out ./complex-calc-Code.yaml
```

优化输出包含 `baseline_score`、`best_score`、`best_candidate` 与 `perfect` 等摘要字段。被拒绝的轮次不会叠加到下一轮候选中（新候选始终基于当前最佳节点演进）；由于模型输出具有非确定性，若首轮未提升分数，可适当增大 `--epochs` 或重新运行。

## 注意事项与局限

- **实验性功能**：仅通过 CLI 提供；即使套件达到 `perfect=True`，也只代表通过当前评测集，切勿未经人工审阅直接用于生产环境。
- **权限与防篡改边界**：智能体在无审批模式下运行，仍具备当前系统用户的完整文件访问权限。RSI 在每个用例结束后会校验并还原任务目录内的判分文件（若被改动则判为 `judge_tampered`），但这只是一道防护而非安全沙箱。
- **样本量与复测**：每次评测中每个用例只运行一次，用例过少容易受单次随机波动影响。建议为关键能力设计多个用例，并在导出后使用 `eval --profile` 在留出数据集上复测。
- **环境一致性**：评测会继承当前环境已配置的 Hooks、MCP 服务器和 Skills；含副作用的 Hook 在每个用例、每轮都会触发。
- **敏感信息隔离**：`strategy: "copy"` 会完整复制目录中的 `.env` 等文件。请勿在种子目录存放密钥，或改用仅包含已提交文件的 `git_clone`。

# RSI 实验（实验性）

RSI（recursive self-improvement）是一套**实验性离线闭环**：用固定评测集给 agent profile 打分，提出白名单内的小改动，仅当分数**严格提升**时采纳候选，再导出 YAML 供人工审阅。

**目前唯一支持的使用方式是命令行。** 没有 TUI 面板，也没有 ACP 入口。请在终端使用 `icode rsi …`。任务保存在 `<config_dir>/rsi/tasks/`（macOS/Linux 上通常为 `~/.chrys/rsi/tasks/`），与聊天会话、workflow 会话相互独立。

在线评测和在线 optimize **不会弹出工具审批**（与 `icode run` 相同的 headless 模式）。导出的 profile 在依赖之前务必人工审阅。

## 闭环如何串起来

```text
  数据集 JSON           基线 profile
       │                     │
       ▼                     ▼
  validate ──► create 任务 ──►（可选）eval 基线
                                  │
                                  ▼
                            optimize
                     ┌──────────┴──────────┐
                     │  给基线打分         │
                     │  提出 mutation      │
                     │  门控再打分         │
                     │  更好才采纳         │
                     └──────────┬──────────┘
                                  │
                    tree / get / best.json / analysis/
                                  │
                                  ▼
                         审阅 → install（导出）
```

| 闭环中的位置 | 你在做什么 | 常用命令 |
|--------------|------------|----------|
| 准备用例 | 定义 prompt 与声明式检查 | 编辑数据集 JSON → `dataset validate` |
| 打开工作区 | 创建独立任务目录并挂上数据集 | `create --dataset …` |
| 可选冒烟打分 | 优化前先看当前 agent 表现 | `eval --task …` 或 `eval --dataset …` |
| 改进 | 基线 → 改动 → 门控 → 采纳/拒绝，共 N 轮 | `optimize` |
| 查看 | 读分数、演进树、分析、候选 YAML | `get` / `tree` / 任务目录下的文件 |
| 导出 | 把最佳候选拷出去审阅（不会热加载） | `install` |

`icode rsi start` **不是**上面这条闭环。它仍跑 **mock** provider，只用来锻炼任务 worker 与树投影。真打分用 `eval`；带门控的搜索用 `optimize`。

## 典型操作指南（live optimize）

目标：在小型 `script_based` 数据集上，用真模型改进 profile，再导出胜出候选供审阅。

live 样例 **`playground/rsi/complex-calc/`**（Rust 复数计算器）在**源码仓库**里，**不在 PyPI wheel** 中——需 clone 或 checkout iCode 才能使用。完整的 create → eval → optimize → install 说明见 [演示样例：Rust 复数计算器](#演示样例rust-复数计算器)。下面步骤是同一套闭环，适用于你自己编写的任意数据集。

### 1. 编写数据集

创建 JSON 文件（`chrys-rsi.dataset.v1`）。每个 case 需要 `prompt` 和 `evaluation.expect` 检查（和/或可信 `script`）。Live 跑法请**省略** `fixture`（fixture 是给 CI stub 用的罐头输出）。

若题目是在**代码树**上加特性 / 修 bug，请加 `workdir` 种子。源路径按**只读**处理：RSI 会物化一份私有副本或 git clone 到 case 目录，**不会**原地打开你的原目录。请使用 `strategy: "copy"` 或 `"git_clone"`。旧数据集里的 `"git_worktree"` 仍然可用，现在的行为与 `"git_clone"` 完全相同，所以 case 不会和你的仓库共享分支、配置或 remote。

case 里的每个 git 仓库都是一个全新的私有仓库，包括顶层仓库、嵌套仓库、submodule，以及复制过来的 linked worktree。它们和你的源仓库有相同的提交，但没有任何 remote，也没有指回你仓库的链接，所以在 case 里 commit、checkout 或 `git push` 都改不到你自己的仓库。源目录里未提交的修改，在 `strategy: "copy"` 的 case 里同样显示为未提交的修改；`git_clone` 的 case 只含 `from` 已提交的内容（设置 `ref` 时是该 ref 的内容），所以要先提交希望 agent 看到的内容。如果某个 `.git` 条目 git 打不开（例如主仓库已被移走的 worktree），运行会报错并指出它。

agent 自己执行的 git 命令也碰不到你的仓库。即使你是从 git hook 里、或者从设置了 `GIT_DIR`、`GIT_WORK_TREE` 的终端里启动 `icode rsi`，case 运行期间这些设置都会被清除。git 不会去 case 目录上面的各级目录里找仓库：case 本身没有仓库时，git 会报告"不是 git 仓库"，agent 跑到上级目录里执行 git 也一样。

`create --dataset` 时，每个种子会快照到任务的 `input/seeds/<case_id>/`，并改写存盘数据集为从该快照 `copy`，之后的 eval/optimize 不再访问调用方原来的路径。

每个 case 都在系统临时目录里的一个新目录中运行，不在任务目录下，所以 agent 用 `../..` 这样的相对路径找不到任务的任何文件（数据集、种子或候选 profile）。case 判完分后，RSI 会把这个目录移到这次评测的 `case_workspaces/` 下（见[查看结果](#6-查看结果)）。想换一个临时目录，可以设置 `TMPDIR`（Windows 上是 `TEMP`），例如你的临时目录放在内存里、而种子又很大的时候。如果移动失败，目录会留在原来运行的位置，路径就是 `cases.jsonl` 里这个 case 的 `workdir`。

Prompt 里不要直接写出将要检查的子串或文件内容。否则基线可能因「猜到答案」而通过，optimize 就没有真正可修的失败。

为什么做这一步：数据集是唯一的评分标准。Optimize 不会发明新的判分规则，只会尝试提高这些 case 的通过率。

### 2. 校验文件

```bash
icode rsi dataset validate ./suite.json
```

为什么：在拷进任务之前抓住格式错误。此时还不打分。

### 3. 创建任务并挂上数据集

```bash
icode rsi create \
  --name live-probe \
  --max-iterations 2 \
  --dataset ./suite.json \
  --instruction "Append the missing requirements so the checks pass. Do not replace existing instructions."
```

会打印形如 `rsi-…` 的任务 id。数据集复制到 `<task>/input/`。`--instruction` 是给 **optimizer** 模型的优化说明（偏好怎样的 mutation），不是 case 里那个 agent 的用户 prompt。`--max-iterations` 是 `optimize` 的默认 epoch 上限（mock `start` 也会用到）。

为什么：每次 optimize 都需要持久任务工作区来放候选、scorecard、analysis 和 `best.json`。

### 4.（可选）先给当前 agent 打一次分

```bash
icode rsi eval --task rsi-<id> -a Code -m <model>
```

或不调模型的干跑（每个 case 需要 `fixture`）：

```bash
icode rsi eval --task rsi-<id> --stub
```

结果默认放在任务目录下。若传 `--out DIR`，请选一个不在任何 git 仓库里、也不在任何 `workdir.from` 源目录里的目录。`eval` 会拒绝位于 git 仓库内的 `--out`，否则判完分的 case 目录（连同里面的私有仓库）会落进你的仓库。

要给不在 agents 目录里的 profile YAML 打分（例如用 `install` 导出的候选），用 `--profile` 代替 `-a`。可以用它在一份没参与优化的数据集上复测导出的候选：

```bash
icode rsi eval --dataset ./held-out.json --profile ./candidate.yaml -m <model>
```

Stdout 会显示 `passed=N/M` 和 `errored=K`。case 因 agent 以外的原因没能跑，或者撞上了 `--timeout`，会在新的工作目录里再跑一次，以第二次的结果为准。记录里显示 `"attempts": 2`，`first_error` 写明第一次失败的原因：

- **errored**：仍有 agent 控制不了的原因让它没能跑：模型或 provider 出错（iCode 自己的重试之后仍然失败），或者工作目录准备失败。它在 `cases.jsonl` 里的记录带 `"errored": true` 和错误信息；两次失败原因不同时，错误信息会把两次都写上（`first run: …; second run: …`）。
- **未通过**，发现项为 `case_timeout`：两次都撞上了 `--timeout`。agent 陷入循环或者做得太慢，是要改进的地方，不是环境坏了。
- **未通过**，发现项为 `agent_error`，不再重跑：是 agent 自己让这次运行结束的。它的对话超出了模型的上下文窗口、请求大到 provider 不接受、被 provider 的内容过滤拒绝，或者在无人值守的运行里向用户提问。
- **未通过**，发现项为 `judge_tampered`（只出现在任务评测里）：agent 改动了任务 `input/` 目录里判分要读的文件。RSI 已经把原文件放回去了，这次改动不会让分数变高（见[状态与边界](#状态与边界)）。

errored 的 case 在这个分数里算未通过，所以先看看它们，再把分数当作 agent 的水平。

为什么：在烧 epoch 之前确认数据集与 headless 路径可用。若直接 `optimize` 可跳过（optimize 总会先打基线分）。

### 5. 跑带门控的 optimize

```bash
icode rsi optimize rsi-<id> --agent Code -m <model> --epochs 2 --timeout 180
```

一次 `optimize` 内部会：

1. **Baseline** — 用基线 profile（`Code`，除非 `--profile` 指向 YAML）跑完全部 case。
2. **Propose** — optimizer 模型阅读失败摘要，只能发出白名单 mutation（`append_instructions`、`upsert_inline_skill`、`remove_inline_skill`）。它还能看到本次 run 里自己之前的提议哪些已被采纳（已经在 profile 里）、哪些被拒绝，避免重复提出。
3. **Materialize** — 写入 `<task>/run/candidates/<run>-epoch-N/`（每次 optimize 有独立 run id，重跑不会覆盖上一次的 baseline）。
4. **Gate** — 先**只重跑仍失败的 case**（快速拒绝）；合并分数看起来更好时，再**用完整套件确认**后才采纳。`perfect` / `best` 一律以完整套件结果为准。
5. 直到 epoch 用尽、分数已完美，或模型返回空的 `{"mutations":[]}`（主动停止）。模型调用失败或非法 JSON 会 **drop** 该轮并继续；被丢弃的提议不会安装。

只有判分脚本实际判过的 case 才参与比较；每次评测都会像第 4 步那样，给 errored 或超时的 case 再跑一次。如果基线仍有 **errored** 的 case，optimize 会报错停止并列出它们，因为没有哪个候选能和这样的基线公平比较：请检查模型、provider 和 case 的准备步骤。如果某个候选仍有 errored 的 case，这一轮记为 **inconclusive**：不采纳，下一轮从当前 best 继续。超时和 agent 自己结束的运行和其他失败一样：优化器能看到它们（`case_timeout`、`agent_error`），可以提出修改。

`best.json`（`install` 导出的就是它）只在本轮跑完后写入，而且只在可比的运行之间比较分数：

- stub 分数和 live 分数互不比较：live（`--agent`）结果总会取代 stub 的 best，stub 干跑永远不会取代 live 的 best。
- 从不同基线 profile 出发的运行（换了 `--agent`、换了 `--profile` YAML，或者同一个 agent 被你改过）也互不比较：以最近一次的基线为准，直接替换。
- 同一种跑法、同一个基线之间，新 best 的分数**不低于**旧的才会替换。

Stdout 含本轮的 `baseline_score`、`best_score`、`best_candidate`、`epochs`、`dropped`、`inconclusive`、`perfect`，还有 `best_json_updated`，以及 `install` 实际会导出的 `install_candidate` / `install_score` / `install_kind`。`best_json_updated=False` 时，本轮的 `best_candidate` **不是** `install` 导出的那个；`icode rsi get` 里的 `last_optimize_install_*` 显示同样的信息。

为什么：这才是真正的 RSI 搜索。不传 `--agent` 且不传 `--optimizer-model` 的 stub optimize 用于 CI 与接线检查，不会调用模型。第一次 live 之前跑过的 stub 干跑不会挡住 live 结果写入 `best.json`；live 之后再跑 stub，也不会用只有 `rsi:case:` 标记的 stub profile 覆盖它。

常用变体：

```bash
# 提议模型与跑 case 的模型分开
icode rsi optimize rsi-<id> --agent Code --optimizer-model <proposer> -m <tester>

# 基线 profile 来自 YAML（不必磁盘上已有同名 --agent）
icode rsi optimize rsi-<id> --agent Code --profile ./base.yaml -m <model>

# Stub optimize（不调模型）：CI / 干跑
icode rsi optimize rsi-<id> --epochs 2

# 导出指定候选，而不是 best.json
icode rsi install rsi-<id> --candidate <run>-epoch-2 --out ./candidate.yaml
```

### 6. 查看结果

```bash
icode rsi get rsi-<id>
icode rsi tree rsi-<id>
```

也可直接打开磁盘上的任务目录（默认在 `~/.chrys/rsi/tasks/rsi-<id>/`）：

| 路径 | 含义 |
|------|------|
| `run/best.json` | 指向最佳已采纳候选（`kind`：stub 或 live） |
| `run/candidates/<run>-…/` | Profile YAML + `mutations.json`（按 optimize run 隔离） |
| `run/analysis/<run>/epoch-N.json` | 失败摘要与提议的 mutation |
| `run/evaluations/<label>/eval-<id>/` | `scorecard.json`、`cases.jsonl`，以及每个 case 判完分后移到这里的工作目录：`case_workspaces/<case_id>/`（跑了第二次的 case 在 `retry_workspaces/<case_id>/`） |
| `run/evaluations/<label>/eval-<id>/case_workspaces/.<case_id>.sessions/` | live case 的会话记录，放在 agent 工作目录的旁边（不在里面） |
| `tree.json` | 演进树（`ADOPTED` / `REJECTED`） |

为什么：导出前判断胜出改动是真改进，还是过拟合补丁。

### 7. 导出供审阅（可选写入 agents 目录）

```bash
# 默认：复制最佳 YAML 到 <task>/export/<name>.yaml
icode rsi install rsi-<id>

# 或指定路径
icode rsi install rsi-<id> --out ./candidate.yaml

# 显式写入用户 agents 目录（两个开关都要）
icode rsi install rsi-<id> --user --user-dir ~/.chrys/agents

# 覆盖 --out 或 --user-dir 下已存在的文件
icode rsi install rsi-<id> --out ./candidate.yaml --force
```

`--out` 与 `--user` 互斥，只能二选一。默认的 `<task>/export/` 文件每次 `install` 都会刷新；其他已存在的目标文件不会被覆盖，除非加 `--force`。

为什么：RSI 止于**导出**，不会热加载进正在跑的聊天会话。是否使用这份 YAML 由你决定。

### 8. 结束后清理

```bash
icode rsi list
icode rsi delete rsi-<id>
```

只有在另一个 `eval`、`optimize` 或 `start` 正在使用该任务时，`delete` 才会拒绝。命令被强行结束后停在 `RUNNING` 或 `QUEUED` 的任务可以删除；`task.json` 损坏的任务也可以删除：`list` 会把它显示为 `CORRUPT`，`get` 会给出文件路径。

任务目录会保留每次运行的全部候选、scorecard 和 case 工作目录，每跑一次 `eval` 或 `optimize` 都会变大（`workdir` 种子大时更明显）。不再需要的任务请删除。

## 命令一览

| 命令 | 在 RSI 中的角色 | 做什么 |
|------|-----------------|--------|
| `dataset validate` | 准备 | 校验数据集 JSON；不建任务、不调模型 |
| `create` | 准备 | 创建 `<config_dir>/rsi/tasks/<id>/`；可选把 `--dataset` 拷进 `input/` |
| `list` / `get` | 查看 | 列出任务，或查看单个任务元数据 / 最近 optimize 摘要 |
| `eval` | 度量 | 跑一次 `script_based` 打分（stub fixture、live `--agent` 或 live `--profile` YAML） |
| `optimize` | 改进 | 完整门控环：基线、提议、门控、采纳/拒绝 |
| `tree` | 查看 | 打印演进树（mock `start` 或 `optimize` 之后） |
| `install` | 导出 | 拷出最佳候选 YAML；除非 `--user` + `--user-dir`（不能和 `--out` 同用），否则不写用户 agents；`--force` 覆盖已存在的文件。只有使用 `--user --user-dir` 时，候选与内置智能体同名才会以改名后的副本（例如 `<Name>-copy.yaml`，带新的名称和 ID）安装，而不是替换该内置配置；`install` 与 `install --out` 都保留候选自己的名称和 ID |
| `delete` | 清理 | 删除任务目录，除非另一个命令正在使用该任务 |
| `start` | **仅 mock** | 把 mock provider 跑完（不是真 optimize） |

## 数据集格式（chrys-rsi.dataset.v1）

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
      },
      "fixture": {
        "response": "Created hello.txt",
        "files": { "hello.txt": "hello world\n" }
      }
    }
  ]
}
```

- 仅支持 `evaluation.method: script_based`（本版不做 LLM-as-judge）。
- **交给 agent 的输入**：`prompt`（用户消息）+ 物化后的 case 工作目录（以及 `--agent` / `--profile` 的基线 profile）。`evaluation.*` 只用于判分，不会发给模型。
- **`workdir`**（可选）：从源目录为 case 播种私有 cwd。
  - `from` — 绝对路径，或相对数据集 JSON 所在目录的路径
  - `strategy` — `copy`（默认；任意目录树，包括 git 忽略的文件，例如 `.env`、`node_modules`、`target`）或 `git_clone`（对 `from` 处仓库做私有 clone；不含未跟踪文件和 submodule 内容）。`git_worktree` 是 `git_clone` 的别名，仍然可用。
  - `ref` — 可选；`git_clone` 的 commit/分支
  - 解析到源目录外（`copy`）或 clone 目录外（`git_clone`）的 symlink 会被拒绝
  - case 目录在系统临时目录中创建，因此绝不会位于 `from` 之内；如果把 `TMPDIR`（Windows 上是 `TEMP`）指向某个种子来源内部，受影响的 case 会失败，具体路径错误记录在 `scorecard.json` / `cases.jsonl` 中，其他 case 仍会继续运行。`eval --out` 指向 git 仓库内部时会被拒绝。
- `evaluation.expect` 检查 agent 的最终回复和文件：`response_contains`、`response_not_contains`（子串，全部命中或全部不出现）、`response_regex`（正则）、`files_exist`（路径）、`file_contains`（路径 → 子串）与 `file_equals`（路径 → 精确文本）。列出的检查全部通过，case 才算通过。
- `fixture` 为 `--stub` / CI 提供罐头 `response` 与文件；live `--agent` 请省略。
- 可选 `script` 必须位于数据集目录内；以关闭的 `stdin` 运行，并接收 `CHRYS_RSI_WORKDIR`（case 的工作目录）、`CHRYS_RSI_RESPONSE_PATH`（agent 最终回答所在的文件）和 `CHRYS_RSI_DATASET_DIR`。请将其视为可信本地代码。
- **`support_files`**（可选，顶层字段）：判分脚本要读的、和数据集 JSON 放在一起的文件或目录，例如脚本 import 的辅助模块、期望输出。路径相对数据集所在目录。
  - 判一个 case 之前，RSI 会把每个 case 的 `script` 和每个 `support_files` 条目复制到一个新的临时目录（不在任何 case 目录下），保持相对路径不变。脚本从这份副本运行，`CHRYS_RSI_DATASET_DIR` 指向它。这份副本要等这个 case 的 agent 跑完才生成，内容是评测开始时那一刻的文件。`eval --dataset` 和任务都这样做，所以同一份数据集两种跑法的分数一致。
  - 脚本需要、但没列在 `support_files` 里的文件，两种跑法都找不到，case 在 `eval --dataset` 和 `optimize` 里会以同样的方式失败。把它列上，再校验一次。

评测产物写入输出目录下的 `eval-<id>/scorecard.json` 与 `cases.jsonl`。

### 演示样例：Rust 复数计算器

`playground/rsi/complex-calc/` 是 **RSI 的正式 live 演示样例**：单个编程 case、空 workdir 种子、可信 `script_based` 判分。它展示完整离线闭环——基线常在难题上失败，optimize 提出白名单 mutation，后续 epoch 可以把套件分数提到 `1.0`（`perfect=True`），且不会热加载进聊天会话。

#### 目录里有什么

| 路径 | 作用 |
|------|------|
| `dataset.json` | `chrys-rsi.dataset.v1`，单个 case（`complex-calc`）；prompt 要求实现名为 `complex_calc` 的 Cargo 二进制 |
| `seed/` | 空目录（`from: "seed"`，`strategy: "copy"`）。`create` 时会快照；智能体必须从零写出项目 |
| `check.py` | 可信判分：`cargo build`，再跑多组算式与非法输入退出。**期望值只写在这里**，不进 prompt / seed |

需要 `PATH` 上有 `cargo`。可信脚本超时 300s（覆盖冷编译）。跑 case 的 `--timeout` 建议至少约 600s，以便容纳构建与工具循环。

#### 为什么适合当演示

- **难度够，基线经常是 `0.0`。** 普通四则运算可能过；判分还要求右结合 `2^3^2` → `512+0i`、倒数 `(2-i)^(-1)`、裸 `i` / `-i`、无括号优先级，以及畸形输入如 `1++2i` 必须**非零退出**（不能静默把 `++` 收成 `+`）。
- **标准答案不在 workdir。** 空 seed 里没有期望表。**已知限制：** live case 跑时跳过工具审批（同 `icode run`），agent 若愿意，按完整路径找到任务目录后可以读取任务 `input/` 下拷贝的可信 `check.py`——设计数据集时请考虑这一点。agent 如果改了它，RSI 会放回原文件，并判这个 case 失败（见[状态与边界](#状态与边界)）。
- **Optimize 有明确可修点。** 典型失败是解析 / 优先级 / 非法退出。成功的 epoch 常是 `append_instructions` 和/或 `upsert_inline_skill`（例如简短的「严格词法 / 拒绝 `1++2i`」技能），而不是整段替换 profile。
- **Live runner 先加载 builtins**，再叠候选 profile，因此 Code 声明的 Explore/General 会像普通 headless 会话一样解析到。

#### 端到端跑一遍

在仓库根目录（或能解析到数据集路径的 cwd）：

```bash
# 1. 校验 + 建任务（把 seed/ 快照进任务）
icode rsi dataset validate playground/rsi/complex-calc/dataset.json
icode rsi create --name complex-calc --max-iterations 2 \
  --dataset playground/rsi/complex-calc/dataset.json \
  --instruction "Prefer clear parsing, right-associative ^, and strict rejection of malformed operator sequences. Append guidance; do not replace existing instructions."

# 2. 可选：搜索前先给 Code 打一次分
icode rsi eval --task rsi-<id> -a Code -m <model> --timeout 600

# 3. 门控搜索（总会先打 baseline）
icode rsi optimize rsi-<id> --agent Code -m <model> --epochs 2 --timeout 600

# 4. 查看 + 导出供人工审阅（不会热加载）
icode rsi get rsi-<id>
icode rsi tree rsi-<id>
icode rsi install rsi-<id> --out ./complex-calc-Code.yaml
```

把 `rsi-<id>` 换成 `create` 打印的任务 id。`-m` 指向已配置的模型 profile。本机冷 `cargo` 较慢时加大 `--timeout`。

#### 怎样读一次成功的跑分

Optimize 的 stdout 类似：

```text
task_id=rsi-…
baseline_score=0.0
best_score=1.0
best_candidate=r1a2b3c4d-epoch-2
epochs=2
dropped=0
inconclusive=0
perfect=True
best_json_updated=True
install_candidate=r1a2b3c4d-epoch-2
install_score=1.0
install_kind=live
```

含义：

- **`baseline_score=0.0`** — 未改动的 Code 至少挂了一项判分（常见是 `2^3^2` 或 `1++2i`）。
- **`best_candidate=<run>-epoch-N`** — 该轮 mutation 因套件分数**严格上升**而被 **ADOPT**。
- **`best_score=1.0` / `perfect=True`** — 在这份数据集上，采纳候选通过了 case（构建 + 全部算式 + 非法退出）。分数满分时 RSI 会提前结束。
- **`best_json_updated=True`** 和几行 `install_*` — `install` 会导出本轮的最佳候选。
- 产物在 `<config_dir>/rsi/tasks/rsi-…/`：`run/best.json`、`run/candidates/<run>-epoch-N/Code.yaml`、`run/analysis/<run>/epoch-N.json`（提议的 mutation）、`run/evaluations/`（各轮 scorecard / `cases.jsonl`）。

第一轮仍可能是 `0.0`（进树但未采纳，或增益不够）；真正 ADOPT 可能发生在更晚的 epoch。编程评测**非确定性**：同样命令不一定每次都到 `perfect=True`。若分数卡在 `0.0`，可再跑 `optimize` 或加大 `--epochs`。

`perfect=True` 只表示**这份套件**在导出的 profile 下做对了——不等于同类编程题都会过，也不等于应未经审阅就把 YAML 装成日常 Code。

#### 相对基线改了什么（一次成功跑分示例）

在一次 live 跑到 `baseline_score=0.0` → `best_candidate=<run>-epoch-2` / `perfect=True` 的任务里，**被采纳**的 profile 仍是 builtin Code，只叠加了白名单 mutation。与 `run/candidates/<run>-baseline/Code.yaml` 的 diff：

1. **`append_instructions`** — 在 `instructions` 末尾追加一小段，对准一直拖垮套件的判分失败：二进制 `+` 后紧跟一元 `+`（例如 `1++2i`）必须非零退出；不得把 `++` 收成 `+`；保留合法一元减（`-i`、`-(1+2i)`）与负指数（`2^-3`）。
2. **`upsert_inline_skill`** — 新增 inline skill `complex-expression-parser`：运算符与字面量分开分词；求值前校验 token 序列；拒绝 `1++2i`（不要把第二个 `+` 当一元加）；在表达式开头、`(` 之后、`^` 之后保留一元减；重申 `^` 右结合 / 仅整型指数与优先级；成功输出必须是无空格的 `A+Bi` / `A-Bi`，整数部分不带 `.0`。

profile 其余部分未改（tools、approval、子 agent、原有 instruction 正文不变）。

同一次搜索在树上的样子：

| 候选 | 父节点 | Mutation | 门控分数 | 结果 |
|------|--------|----------|----------|------|
| `<run>-baseline` | — | — | `0.0` | 作为起点 ADOPT（套件失败；常见 findings：`2^3^2` 和/或 `1++2i`） |
| `<run>-epoch-1` | baseline | 仅 `append_instructions`（更宽的「严格词法 / `++` / `^`」说明） | `0.0` | REJECTED — 分数未超过基线（常仍挂在 `1++2i`，直到 inline skill 落地） |
| `<run>-epoch-2` | baseline | 上文的 `append_instructions` + `upsert_inline_skill` | `1.0` | ADOPTED / best — 构建 + 全部算式 + 非法退出均过 |

Epoch-2 的父节点仍是 **baseline**，不是 epoch-1：被拒绝的 epoch 不会叠进下一轮候选。本机可用 `icode rsi tree <task>`、`run/analysis/<run>/epoch-N.json`，以及对 `run/candidates/` 下 `<run>-baseline` 与 `<run>-epoch-2` 做 `diff` 核对。之后重跑可能写出不同措辞；预期形态是对着 failure summary 的小段 instruction / skill 叠层，而不是整份重写 profile。

## Optimize 行为（细节）

允许的 mutation：

- `append_instructions` — 追加到 profile instructions（从不整段替换）
- `upsert_inline_skill` / `remove_inline_skill` — 按名称管理 inline skills

默认 stub optimize 使用确定性 proposer 与 profile-aware stub runner（指令标记形如 `rsi:case:<case_id>`），不会调用模型。

基线之后，后续每一轮先只重跑仍然失败的 case（快速拒绝）。合并分数看起来更好时，optimize 会在采纳前**再跑完整套件**，因此弄坏了原先已通过 case 的候选不会被写成 `best` / `perfect`。

`--agent NAME` 把每个候选的评测改为 headless 会话，并让模型按同一白名单提出改动。基线 profile 是 `NAME`，除非 `--profile` 指向一份 YAML。`--optimizer-model` 选择提议模型；`-m` 选择跑 case 的模型（省略 `-m` 时用当前激活模型——即使设置了 `--optimizer-model`）。只传 `--optimizer-model`、不传 `--agent` 时仍会调用提议模型，但候选分数由 stub runner 计算。Live 候选 runner 会先加载 builtins 与用户 agents，再把突变后的 profile 注册上去，因此 Code 声明的 Explore/General 等子 agent 会像普通 iCode 会话一样解析到。

## 状态与边界

- 实验性：人工审阅之前，不要把导出当作生产 agent 配置。
- 仅 CLI：RSI 没有 TUI 或 ACP 入口。
- `icode rsi start` 仍是 mock 训练循环，不会执行 optimize。
- case 在任务目录之外运行，但按完整路径找到任务（默认在 `~/.chrys/rsi/tasks/` 下）的 agent 仍然能读到 `input/dataset.json`。编写 prompt 与布局时，尽量让 expect 内容不容易从任务目录直接发现。
- agent 运行时没有审批提示，所以它也可能按完整路径改动任务目录里的文件。每个 case 跑完，RSI 都会检查判分要读的文件（判分脚本、`support_files` 和 `dataset.json`）。agent 改了其中任何一个，RSI 都会放回原文件，并判这个 case 失败，发现项为 `judge_tampered`。如果这些文件是别的原因被改的（例如手动修改，或者某次运行被强行终止），`eval` 和 `optimize` 会报错停止并列出这些文件：请用你的数据集重新创建任务。`input/seeds/` 下的种子和 `run/candidates/` 下的候选 profile 不做检查。`eval --dataset` 判分时用的是评测开始那一刻数据集里的文件，RSI 也从不改动你的数据集目录。这是一道防护，不是沙箱：一个存心作弊的 agent 仍然能碰到你这个用户账号能碰到的一切。
- 每次评测里每个 case 只跑一次。live agent 每次的表现不完全一样，case 很少时，一次运气好或运气差的运行就可能决定候选是否被采纳。请为每种在意的行为准备多个 case，并在依赖导出的候选之前用 `eval --profile` 复测（最好用一份没参与优化的数据集）。
- live case 使用你平时的配置：你的 hooks、MCP 服务器和 skills 对每个 case 都生效，所以不同机器或不同配置下的分数不能直接比较；带副作用的 hook 每个 case、每个 epoch 都会触发一次。
- `strategy: "copy"` 会把源目录里的所有内容复制进每个 case，包括 `.env` 之类的文件。agent 在那里工作时不会弹审批，所以不要把密钥放在种子目录里（或者改用只复制已提交文件的 `git_clone`）。

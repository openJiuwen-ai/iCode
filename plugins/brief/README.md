# iCode-Brief · 动态任务简报

Brief 为 iCode 记录任务要求、代码变更和验证结果，在任务推进时更新简报。上下文压缩后，智能体仍能查看任务进度、查询依据，并在结束前逐项复核。

## 快速上手

**当前推荐用 `cp` 手动安装**，安装后可在 iCode 的 TUI 中勾选 Brief。请使用包含 `plugins/brief` 的 iCode 0.41.0 源码，以下两种方式任选一种，避免重复绑定。

### 用 `cp` 手动安装（推荐）

以下命令适用于 macOS 和 Linux。Windows 用户请看 [PowerShell 安装步骤](#手动安装)。

```bash
# 进入 iCode 源码根目录，请将 /path/to/iCode 换成实际路径
cd /path/to/iCode

# 创建扩展和快捷指令目录
mkdir -p ~/.chrys/extensions ~/.chrys/shortcuts

# 复制 Brief 扩展
cp -R plugins/brief ~/.chrys/extensions/

# 安装 /brief 快捷指令
cp -i plugins/brief/shortcuts/brief.md ~/.chrys/shortcuts/
```

重启 iCode，按 **F2**，在 **Code Agent → Tools → Extensions** 中勾选 `brief` 并保存。

### 用 `plugin install` 安装

iCode 0.41.0 的 **F2 → Tools → Extensions** 暂不支持显示通过 `plugin install` 安装的扩展。请用 `plugin configure` 绑定 Code Agent。

```bash
# 进入 iCode 源码根目录，请将 /path/to/iCode 换成实际路径
cd /path/to/iCode

# 从本地目录安装 Brief 插件
icode plugin install plugins/brief

# 将 Brief 扩展绑定到 Code Agent，让它能生成简报、查询进度和复核需求
icode plugin configure icode/brief --consumer Code --attach extensions=extension/brief
```

从源码运行时，可将 `icode` 换为 `uv run icode`。安装和绑定时选择**同一作用域**。要在其他项目中使用，两次都选 **User global**。确认来源和权限后，重启 iCode。

TUI 和 `icode run` 默认使用当前会话实际选中的模型维护简报，无需额外配置。切换模型后，Brief 也会切换。若要固定使用另一个模型，请参阅[维护模型](docs/usage.md#维护模型)。

### 验证安装

用 Code Agent 新建会话，输入 `/runtime`。在“工具”页确认已加载 `inspect_brief`、`update_brief_requirements`、`update_brief` 和 `review_brief`。

[更多安装方式与更新步骤](#安装与更新)

## 简报的生成与使用

1. **记录**：从用户原话中提取要求和约束，将读写文件、搜索和 Shell 命令的结果记录为证据。
2. **整理**：由模型将证据归纳为结论，并关联到对应的要求。代码改动影响依据时，相关结论失效。
3. **投递**：有新版简报时，在下一次请求模型前加入上下文。
4. **查询与复核**：智能体按需查询记录，在任务结束前逐项复核要求。

完整流程见[工作原理](docs/how-it-works.md)。

## 简报的内容

下图以任务“将分页改为每页 20 条”为例，左侧是智能体收到的简报，右侧是各字段的含义。绿色为目标，蓝色为依据。

![简报示例与字段含义：绿色为目标，蓝色为依据](docs/images/brief-anatomy.svg)

## 记录结构

要求（R）和约束（K）关联结论（C），结论引用证据（E）。每条记录都有编号，可以从要求逐级查到原始输出。

![任务目标、要求、约束、结论与证据的关联关系](docs/images/record-structure.svg)

## 工具

启用后，主会话的智能体可以使用以下四个工具：

| 工具 | 用途 |
| --- | --- |
| `inspect_brief` | 按编号、文件路径或自然语言问题查询记录 |
| `update_brief_requirements` | 根据用户原话更新要求和约束 |
| `update_brief` | 整理新证据，更新简报 |
| `review_brief` | 逐项判断要求是否满足，说明还缺什么、哪些地方无法确认，并建议下一步 |

## 使用

启用 Brief 后，照常描述任务即可。Brief 会自动记录进展。最后一次改动或检查后，可以请智能体调用 `review_brief()` 复核。

复核时，模型对照你的原始要求和后续补充，结合当前代码与已有结论，沿实际调用路径判断每项要求是否满足。对于未完成或无法确认的部分，复核结果会给出原因和下一步建议。

### 快捷指令

受管安装自带 `/brief`，手动安装可[复制模板](#手动安装)。在输入栏直接提问，按 Enter 展开模板，再按一次 Enter 发送。

```text
/brief 哪些需求还没完成？
/brief 上次改动后，测试过空密码登录吗？
```

Brief 会先显示整个任务中还有多少要求和约束待确认，再列出与问题相关的记录。查询不会修改任务或发起新的复核。

也可以保留 `check`，例如 `/brief check 哪些需求还没完成？`。

| 指令 | 用途 |
| --- | --- |
| `/brief status` | 打开状态弹窗，查看要求、约束、结论和证据 |
| `/brief check` | 显示完整简报 |
| `/brief check R1` | 查看指定条目，支持 R、K、C、E 编号 |
| `/brief check claims` | 查看全部结论，包括已失效的结论 |
| `/brief update brief` | 整理新证据并更新简报 |
| `/brief update goal <变更内容>` | 更新任务要求 |

### 状态弹窗

发送 `/brief status` 可以查看要求、结论、证据和历史简报。标准安装无需修改 iCode，指令会作为一条消息发给智能体。

仅在手动安装且从源码运行 iCode 0.41.0 时，可使用[可选补丁](docs/tui-dialog.md#可选补丁)在本地直接打开弹窗，免发消息和模型请求。

![Brief 状态弹窗的要求页，列出各项要求、上次复核结论和关联的结论编号](docs/images/status-dialog.png)

### 无界面模式

绑定 Code Agent 后，可在可信目录中运行以下命令。`icode run` 不请求审批，详见[使用与配置](docs/usage.md#无界面模式)。

```bash
icode run "修复登录校验，运行相关测试，最后调用 review_brief 复核" --agent Code --json
```

## 安装与更新

三种方式都需要手动发起更新，更新后重启 iCode。插件以当前用户权限运行，整理简报时会向模型发送任务要求、代码和工具输出，请仅安装可信来源的代码。

已有手动安装的用户切换到受管安装前，先在 `/agents tools` 中取消勾选 `brief` 并保存。若复制过快捷指令，将旧的 `shortcuts/brief.md` 移到快捷指令目录外，以免重复加载或调用旧模板。

### 本地安装

使用 `plugin install` 从本地目录安装后，更新时回到**原安装目录对应的仓库**，先更新源码，再让 iCode 读取新版本。

```bash
git pull --ff-only
icode plugin update icode/brief
```

### 远程安装

**官方仓库收录 Brief 后**，可直接从 Git 子目录安装。安装与绑定选择同一作用域。

```bash
icode plugin install https://github.com/openJiuwen-ai/iCode.git --subdir plugins/brief
icode plugin configure icode/brief --consumer Code --attach extensions=extension/brief
```

更新时执行 `icode plugin update icode/brief`，iCode 从已记录的来源拉取新版本。

### 手动安装

macOS 和 Linux 的复制命令见[快速上手](#快速上手)。Windows 用户在源码仓库根目录运行以下 PowerShell 命令。

```powershell
# 复制 Brief 扩展
New-Item -ItemType Directory -Force "$env:APPDATA\chrys\extensions"
Copy-Item -Recurse -Force ".\plugins\brief" "$env:APPDATA\chrys\extensions\"

# 安装 /brief 快捷指令
New-Item -ItemType Directory -Force "$env:APPDATA\chrys\shortcuts"
Copy-Item "$env:APPDATA\chrys\extensions\brief\shortcuts\brief.md" "$env:APPDATA\chrys\shortcuts\"
```

重启 iCode，在 `/agents tools` 的“扩展”下勾选 `brief` 并保存。

更新时将旧的 `extensions/brief/` 移到扩展目录外，再复制新版本。使用 `/brief` 时也要替换旧模板。停用时取消勾选并保存即可。

### 会话数据

受管安装在同一来源和作用域内更新或回滚会保留会话记录，重启后恢复原会话即可查看。手动安装只需替换扩展和模板，保留会话目录。两种方式使用不同的数据目录，切换后不会自动合并历史记录。旧记录仍可用 [`status.py`](docs/usage.md#无界面模式) 查看。

## 更多文档

- [使用与配置](docs/usage.md)：无界面模式、行为配置和维护模型
- [工作原理](docs/how-it-works.md)：工作流程、证据范围、失效规则和查询方式
- [已知限制与故障排查](docs/troubleshooting.md)
- [状态弹窗与可选补丁](docs/tui-dialog.md)
- [与 iCode 的集成](docs/host-integration.md)：面向开发者
- [更新日志](CHANGELOG.md)

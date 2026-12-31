# 开始使用 iCode

本教程介绍如何安装 iCode、配置模型，并在项目中通过智能体完成一次开发任务。

## 1. 安装 iCode

推荐使用 [uv](https://docs.astral.sh/uv/getting-started/installation/) 安装。PyPI 版支持 Python 3.14 和 3.15，uv 会在需要时自动下载 Python。

```shell
uv tool install iCode-TUI
```

要指定 Python 3.15，可运行 `uv tool install --python 3.15 iCode-TUI`。离线安装包内置 Python 3.14。

- **升级**：运行 `uv tool upgrade iCode-TUI`（有新版本时，欢迎页也会提示）。
- **卸载**：运行 `uv tool uninstall iCode-TUI`。
- **系统要求**：Windows（x64）与 Linux（x86-64 / ARM64，glibc 2.27+）开箱即用；Apple 芯片 Mac 需先运行 `xcode-select --install` 安装 Xcode 命令行工具，以便 uv 编译依赖。

如果之前通过离线安装包安装过 iCode（或 uv 提示 `icode` 命令已存在），请先运行 `icode uninstall` 卸载旧版本（见[卸载 iCode](#卸载-icode)），再重新安装。

### 离线安装包

Intel Mac、Windows on Arm、较旧 Linux 或无法联网的环境，可使用 [iCode Releases](https://github.com/openJiuwen-ai/iCode/releases) 提供的预构建离线安装包（已自带 Python 和全部依赖）。

如果首次解压中断，可重新运行同一个离线包。iCode 会检查运行环境，并自动重建默认安装位置下的残缺版本。如果提示运行环境正在使用，请先关闭其他 iCode 进程，再重试。重试时，iCode 会尝试清理同一安装包在该安装位置留下的废弃解压文件，将损坏的运行环境单独保留，并保留配置、会话和其他版本。在 macOS 和 Linux 上，修复时还会保留运行环境目录和完成标记的访问权限。

**使用安装脚本**（自动匹配平台、校验并安装；再次运行同一命令即可升级）：

在 macOS 或 Linux 上：

```bash
curl -fsSL https://raw.githubusercontent.com/openJiuwen-ai/iCode/main/scripts/install.sh | sh
```

在 Windows PowerShell 中：

```powershell
irm https://raw.githubusercontent.com/openJiuwen-ai/iCode/main/scripts/install.ps1 | iex
```

脚本默认从 GitHub 下载，失败时自动切换至 GitCode。如需直接从 GitCode 获取并下载：

```bash
curl -fsSL https://raw.gitcode.com/openJiuwen/iCode/raw/main/scripts/install.sh | sh -s -- --source gitcode
```

```powershell
$env:ICODE_SOURCE = "gitcode"; irm https://raw.gitcode.com/openJiuwen/iCode/raw/main/scripts/install.ps1 | iex
```

如需安装指定版本，在 macOS/Linux 上将末尾 `| sh` 改为 `| sh -s -- --version 0.29.1`；在 Windows 上先设置 `$env:ICODE_VERSION = "0.29.1"`（仅在当前 PowerShell 窗口有效）。

**手动安装**：下载对应平台的离线包，将下方 `<version>` 和 `<architecture>` 替换为实际文件名中的值。

#### macOS

下载 `icode-macos-aarch64-v<version>-offline.tar.gz`（Apple 芯片）或 `icode-macos-x86_64-v<version>-offline.tar.gz`（Intel），在下载目录运行：

```bash
tar xzf icode-macos-<architecture>-v<version>-offline.tar.gz
chmod +x ./icode
./icode install
```

#### Linux

下载 `icode-linux-x86_64-v<version>-offline.tar.gz`（需 glibc 2.17+）或 `icode-linux-aarch64-v<version>-offline.tar.gz`（需 glibc 2.18+；不支持 Alpine 等仅含 musl 的发行版），在下载目录运行：

```bash
tar xzf icode-linux-<architecture>-v<version>-offline.tar.gz
chmod +x ./icode
./icode install
```

#### Windows

下载并解压 `icode-windows-x86_64-v<version>-offline.zip`（Arm 版选择 `aarch64`），在 PowerShell 进入解压目录后运行：

```powershell
.\icode.exe install
```

安装器会尝试将 iCode 加入当前用户的 `PATH`，完成后请打开新终端。

### 验证安装

```shell
icode --version
```

命令应输出版本号。若终端找不到 `icode`：

- **uv 安装**：运行 `uv tool update-shell`，然后打开新终端。
- **离线安装包**：macOS/Linux 按提示将 `~/.local/bin` 加入 `PATH`（若已有同名 `icode` 命令，可改用 `chrys`）；Windows 打开新终端，或手动将 `%LOCALAPPDATA%\chrys\bin` 加入用户 `PATH`。

### 卸载 iCode

```shell
icode uninstall
```

- **离线安装包**：列出并移除 `icode`/`chrys` 命令及解压文件（Windows 同时清理用户 `PATH`），保留下载的压缩包。
- **uv 安装**：提示执行 `uv tool uninstall iCode-TUI`。

iCode 的配置、密钥、模型、智能体、Skills 和会话默认保存在 `~/.chrys`（Windows 为 `%APPDATA%\chrys`），普通卸载会保留此目录。如需连同数据和会话一并删除，运行：

```shell
icode uninstall --purge
```

如果设置了自定义会话目录：写成**绝对路径**时，`--purge` 会同时删除该目录下的 `sessions` 子目录；写成**相对路径**时，这些会话会保留在原处。可附加 `--yes` 跳过确认。使用 uv 安装时，请先执行 `icode uninstall --purge`，再执行 `uv tool uninstall iCode-TUI`。

## 2. 在工作目录中启动 iCode

建议在已纳入 Git 管理或可安全恢复的项目中体验本教程。在让智能体改代码前，先保存未落盘的文件并提交已有变更，便于对照改动和随时回退。

在终端进入项目目录并启动：

```shell
cd <working-directory>
icode
```

将 `<working-directory>` 替换为项目路径。启动后如需切换目录或管理工作区，请参阅[工作目录](../guides/daily-use/workspaces.md)。

## 3. 配置模型

1. 按 **F4** 或点击底部状态栏的 `f4 模型`，打开“模型配置”窗口。
2. 点击 **新建**，输入自定义配置名称（例如 `我的模型`）。
3. 选择 **提供商**。选择 OpenAI 或 DeepSeek（OpenAI）时，按服务商文档选择支持的 **API 样式**（`Chat Completions` 或 `Responses`）。
4. 按服务商要求填写 **模型** ID、**服务地址** 和 **API 密钥**。
5. 按模型说明填写 **最大上下文窗口** 和 **最大输出 token 数**。
6. 保存并关闭窗口。如果此前没有模型配置，新建的配置会自动设为当前模型。

> **提示**
>
> 直接填写的 API 密钥会保存在本机配置文件中。如果不希望将密钥写入文件，请改为[通过环境变量提供 API 密钥](../guides/configuration/models.md#通过环境变量提供-api-密钥)。

### 验证模型连接

在输入栏发送：

```text
你好
```

收到正常回复即表示连接成功。如果报错，请重新核对模型 ID、服务地址和 API 密钥。运行期间，输入栏上方的状态栏会显示耗时、工具调用次数和输出速度。

## 4. 使用智能体

### 选择智能体

iCode 默认内置两个主智能体：

- **Q&A Agent**：偏只读，适合了解项目、解释代码、追踪实现和讨论方案。
- **Code Agent**：可修改文件并运行命令，适合开发、重构、调试和验证代码。

智能体空闲时，可在空输入栏中输入 `#` 筛选并选择智能体（方向键 + **Enter** 或鼠标点击），也可以点击状态栏中的智能体名称进行切换。

### 使用 Q&A Agent

切换到 **Q&A Agent**，输入 `/new` 并按 **Enter** 开启新会话。以下以一个待办事项应用为例，请按你的实际项目调整提问：

```text
请分析任务列表的实现，并为增加“清除已完成任务”功能提出方案。说明需要修改哪些文件以及实现步骤。
```

Q&A Agent 会搜索并读取相关文件。执行过程中的工具调用会折叠为卡片，点击标题可展开查看详情；如果智能体使用 `sleep` 等待，展开对应卡片点击 **跳过** 可提前结束等待。分析完成后，智能体会给出实现方案。

### 使用 Code Agent

在同一会话中直接切换到 **Code Agent**——切换智能体不会清空上下文，它会基于刚讨论的方案继续开发：

```text
请根据刚才讨论的方案实现“清除已完成任务”功能。修改代码并运行必要的测试。
```

弹出审批对话框时，请核对即将执行的命令、目标文件和影响范围，确认无误后再批准。审批模式的说明见[配置审批模式](../guides/configuration/approval.md)。

完成后，检查智能体的回复，用 `/diff` 浏览当前会话的文件改动，再用 Git 复核全部变更并确认测试通过，无误后即可提交。

### 询问 iCode 本身的用法

你可以直接在输入栏向智能体提问 iCode 的用法（例如“如何在 iCode 中配置 MCP 服务器？”），智能体会查阅当前版本附带的用户指南并列出参考页面。也可以输入 `/help` 或按 **F8** 自己查阅指南。

### 在内置终端中运行命令

智能体空闲时，在空输入栏输入 `!` 即可在当前工作目录打开内置终端直接执行 shell 命令。不在 vim 等全屏程序中时，连按两次 **Esc** 可返回聊天（shell 保持后台运行）；输入 `exit` 则退出 shell。智能体运行中输入的开头 `!` 会作为普通消息发送。

### 输入多行消息

- **发送**：按 **Enter**。
- **换行**：按 **Shift+Enter**、**Ctrl+Enter** 或 **Ctrl+J**（在 macOS 自带“终端”或部分 tmux 配置中，若前两者会直接发送，请改用 **Ctrl+J**）。
- **大编辑器**：按 **Ctrl+O** 打开提示词编辑器，编辑完成后按 **Ctrl+O** 或 **Ctrl+Enter** 提交。

### 附带文件、图片、引用和长文本

- **引用文件**：输入 `@` 打开文件补全列表，按 **Enter** 填入选中项。文件名含空格或全角标点时（如 `截图（1）.png`），从列表选择或写成 `@"截图（1）.png"`。
- **图片与长文本**：在输入栏粘贴或拖入图片会显示为 **[图片 #1]**；粘贴较长文本会折叠为 **[粘贴文本 #1 …]**。点击图片或引用标签可预览，点击粘贴标签可单独编辑，按 **Ctrl+O** 可编辑完整消息。
- **引用对话与 `/diff` 评论**：用鼠标选中对话内容可点击 **引用**（插入 **[引用 #1]**）或 **复制**。在 `/diff` 中悬停代码行点击行号旁的 💬 可添加行评论，按 **Enter** 加入输入栏。
- **复制与剪切标签**：复制或剪切选中的标签时，会将其展开为纯文本（粘贴标签展开为原文，引用展开为 Markdown 引用，图片展开为 `@路径`）。在 SSH 终端中，展开后的文本会存入应用剪贴板，但无法保证写入本机系统剪贴板。
- **找回刚发出的消息**：发送后在空输入栏按 **Ctrl+Z**，可找回刚才发送的整条消息（含标签）。

### 阅读和复制回复

- **富文本渲染**：回复支持 Markdown、数学公式（`$...$`、`$$...$$`、`math` 代码块）和 Mermaid 图表（点击 **打开完整图表** 查看和滚动完整图表）。
- **折叠与展开**：思考过程、工具调用和中间文本会自动折叠为紧凑的执行过程行。点击可随时展开查看，或使用 `/fold` 一键展开/收起全部区域。
- **复制内容**：鼠标划选复制渲染后的纯文本，不会带入屏幕折行产生的多余换行；点击消息标题旁的 **复制** 则复制原始 Markdown 和 LaTeX（不包含思考过程）。

如果在 VS Code 中关闭右键菜单或切换终端标签页后点击无效，可在 iCode 聊天输入框按 **Ctrl+L** 重新启用鼠标上报。草稿会保留，但终端原生选区可能被清除，请先复制需要的文本。

如果在 VS Code 中通过 tmux 运行 iCode，可尝试进入再退出 tmux 复制模式。使用默认快捷键时，依次按 **Ctrl+B**、**[**、**q**。

## 5. 结束本次使用

输入 `/exit` 或按 **Ctrl+Q** 退出 iCode。

在 Linux 或 macOS 上，如果 SSH 断开导致终端关闭，iCode 会退出并停止本次会话的后台命令。需要断线后继续运行时，请先在远端启动 `tmux`，再在里面运行 iCode。也可以在重连后[恢复已保存的会话](../guides/daily-use/sessions.md#恢复已有会话)。

## 下一步

你已完成安装、模型配置和首次开发任务。接下来可以继续探索：

- [配置智能体](../guides/configuration/agents.md)：创建或定制智能体的指令、模型、工具和子智能体
- [配置模型](../guides/configuration/models.md)：接入和切换不同模型服务
- [工作目录](../guides/daily-use/workspaces.md)：切换目录与使用工作区
- [配置审批模式](../guides/configuration/approval.md)：按需调整工具审批策略
- 通过 [Skills](../guides/extensions/skills.md)、[MCP](../guides/extensions/mcp.md) 和 [Python 扩展](../guides/extensions/python-extensions.md)扩展 iCode

# 客户端安装与升级

本文供客户端、Control 与制品发布维护者使用，说明三平台首次安装、重装、本地环境配置、管理命令及统一升级边界。本地源码调试见[README](../../../README.md#quick-start)，运行关系见[运行与部署指南](../../../docs/architecture/overview.md)。

## 首次安装

环境维护者须先按[出包指南](../../../operations/applications/deployment/docs/offline-enterprise-deployment.md)发布 `client-full` 或 `all`。安装入口默认连接正式环境（`profile=prod`，将下方 `https://teams.example.com` 替换为实际 Control HTTPS 地址）：

```bash
# macOS（Intel x86_64、Apple Silicon）/ Linux x64 / Linux ARM64（正式环境）
curl -fsSL https://teams.example.com/install.sh | sh
```

```powershell
# Windows x64（在目标用户桌面会话中执行，按需弹出 UAC 并以同一用户确认）
powershell -c "irm https://teams.example.com/install.ps1 | iex"
```

测试环境须同时显式指定 profile 与服务地址（MAIN、自建 Control 与本机开发同理）：

```bash
curl -fsSL https://teams-test.example.com/install.sh | sh -s -- --profile test --server https://teams-test.example.com
```

```powershell
powershell -c "& ([scriptblock]::Create((irm https://teams-test.example.com/install.ps1 -ErrorAction Stop))) -Profile test -ServerUrl https://teams-test.example.com"
```

- **macOS 架构**：在原生终端运行同一条安装命令。Intel Mac 使用 `darwin-x64`，Apple Silicon 使用 `darwin-arm64`。安装脚本按架构下载 Node，安装和升级只启用对应的原生进程管理器。
- **目录与非交互参数**：交互终端安装默认先确认目录（Windows 默认 `D:\iCodeTeams` / `D:\iCodeTeamsTest`）；自动化传 `--root <绝对路径>`（`-Root`）与 `--non-interactive`（`-NonInteractive`）。
- **Windows 零注册表写入与用户 SID 绑定**：新装绑定 `state/client-management.json` 中的用户 SID，随包 Node 管理器以该普通用户权限启动，Core 与 Worker 沿用同一身份；关闭浏览器不停止后台服务，开机启动由用户自行配置。安装、覆盖升级与卸载全程不写注册表（不写 `HKCU\Environment\Path`、`HKLM\...\Environment\Path` 或 `Uninstall` 键；仅在卸载老版本时只删存量残留 `Uninstall` 键）。新装在 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\iCode Teams<Suffix>\` 创建 `iCode Teams`（启动）与 `卸载 iCode Teams`（交互确认卸载）两个开始菜单快捷方式及桌面快捷方式。无桌面自动化安装须显式传 `-TargetUserSid`。不再支持从历史 Windows 计划任务或 SYSTEM 安装原地迁移，历史安装请卸载后重新安装。
- **免 Token 与 Chrys 解耦**：安装无需 token，业务登录后自动注册并绑定设备；Teams 安装/重装不自动安装或升级 iCode/Chrys 引擎，由管理页按需发现与维护（见[Chrys 升级维护](../../../business/foundation/agent-management)）。

## 主动重装与命名实例

- **主动重装**：重复原安装命令并保持 `--profile` 与 `--server` 一致；安装器自动识别原目录，保留设备身份、会话、配置、插件数据及兼容非默认插件，已安装成员不自动降级。同一安装根禁止改绑 profile 或服务器。
- **命名隔离实例**：POSIX 用 `--instance <名称>`、Windows 用 `-Instance <名称>`，须配独立 `--root` 与独立 `ICODE_CORE_PORT` / `ICODE_DAEMON_PORT` / `ICODE_UI_PORT`。`profile=test, instance=main` 的管理命令简写为 `icode-teams-main`，例如：
  ```sh
  ICODE_CORE_PORT=47831 ICODE_DAEMON_PORT=47832 ICODE_UI_PORT=47833 sh install.sh --profile test --instance main --root "$HOME/.local/share/icode-teams-main" --server https://YOUR-MAIN-ORIGIN
  ```
- **已确认生产版本的首次安装**：从生产确认目录获取 `install.sh` / `install.ps1`，向生产 Control 执行 `--profile prod --server <生产 HTTPS origin>`；运输计划与完整计划绑定同一 `confirmationId`，中途切换或摘要不符明确失败。

## 本地客户端环境设置

基础插件 `client-configuration` 在设置页提供“本地客户端环境”，可修改控制服务与业务服务地址（须为 HTTPS origin，本机开发允许 loopback HTTP）：

- 保存前须退出当前账号并清结未完成的部署/更新；保存仅写 `state/plugins/client-configuration/data/configuration.json`，**不自动重启**，须手动执行对应管理命令 `restart` 生效。
- 切换控制服务会生成新的待绑定设备身份并将旧管理历史归档至 `state/environment-history/`，保留组件与业务数据；仅改业务服务地址保留设备身份。不能通过本页变更 `prod`/`test` profile、端口或安装路径。

## 发布元数据与版本选择

- **不可变安装计划**：安装器从 `GET /api/bootstrap/install-plan.json?platform=<平台>` 获取冻结计划，全部成员源自不可变 npm 目录并校验大小与 SHA-256，校验失败即停止，不切换本地替代目录（信任边界见[发布信任边界](../../../docs/zh/explanation/trust-boundaries.md)）。
- **应用版本与插件隔离**：`clientVersion` 通过冻结清单绑定组件与材料，真实重启核验完成后才提交 `product-release.json`；历史无基线设备标为“整体版本未确认”。手工部署或摘要不符的插件标记隔离，全量升级跳过其及其依赖关联组件。
- **后台准备 + 真实重启生效**：日常升级由 Daemon 后台下载校验（按 SHA-256 缓存、支持 HTTP Range 续传）后进入 `prepared`（待重启），推送任务到此完成；用户点击“重启并更新”或真正停服后重开时，由固定独立 Installer 在本地事务中完成切换与健康核验（仅刷新/关闭浏览器不算进程重启）。新授权目标按 revision 覆盖未生效旧目标；`prepared` 不等于升级或业务验收通过。
- **启动时自动消费更新**：桌面入口及 `open`/`start`/`restart` 在确认进程完全停止后，会先拉取并消费当前授权目标，安装事务到达 `applied` 且基础健康后才打开工作台（OS 服务拉起或崩溃恢复不触发此流程）。
- **运行中故障与探活**：单插件依赖故障仅阻断受影响插件，不暂停 Core 全局业务；Daemon 持续探活 Core `/health`，仅在连续无响应后按有界退避重启，安装事务进行期间不打断事务。

## 安装事务与状态保留

- 首次安装、完整覆盖与在线推送均由独立 Installer 在 `client-management.lock` 下执行，安装事务记录在 `installation/transactions/<目标ID>/record.json`；失败或中断由固定执行器恢复本次备份的程序与系统资产，**设备身份、配置、日志与业务数据始终保留在原位**。
- 正常卸载移除程序与桌面入口，保留 `state/` 与业务数据。可在工作台的「客户端设置 → 高级选项」卸载，或直接运行 `icode-teams uninstall [--purge] [--force]`，也可直接运行安装根目录的 `uninstall.sh`（macOS / Linux）或 `uninstall.ps1`（Windows）。执行 `--purge` / `-Purge` 或从安装目录内直接执行时，脚本会自动复制自身到系统临时目录并脱离安装根运行，无需预先手工拷贝出安装目录；若安装目录已损坏或被误删，默认模式会明确报错并提示加 `--force` / `-Force` 执行基于严格归属校验的 OS 原生清理（也可从 Control 的 `/uninstall.sh` 或 `/uninstall.ps1` 获取独立脚本急救清理）。Windows 卸载与安装清理内置长路径（`\\?\`）删除能力，避免 `MAX_PATH` 删除失败。
- 常见故障排查：
  - **悬空 launcher**：若手工删除了安装目录而残留 `icode-teams[-test][.cmd]`，安装脚本会明确打印残留 launcher 路径、记录的旧安装目录及清理指引；非交互安装严格失败退出，交互终端下可显式确认清理失效 launcher 后按全新安装继续。
  - **目标端口占用**：全新安装前会在下载与写事务前执行 `Core` / `Daemon` / `UI` 端口预检；重装停服后若端口仍未释放，也会明确打印具体端口号与可观测到的占用进程（PID / 进程名）。
- 诊断计划留存于 `logs/client-install/attempt-*`，已提交计划位于 `state/install-plan.json`。核心回归见 [client-install-plan](../../../operations/tests/integration/applications/deployment/client-install-plan.test.ts)、[install-plan-plugins](../../tests/integration/client/installation/install-plan-plugins.test.ts)、[install-management-boundary](../../tests/integration/client/installation/install-management-boundary.test.ts) 与[统一安装器回归](../../../operations/tests/system/applications/deployment/client-upgrade.test.ts)（验收证据要求见[测试门禁](../../../engineering/docs/testing-gates.md#验收结果的存放与引用)）。

## 管理命令与平台入口

Windows 在启动 Core、重新拉起 Daemon/Gateway 时，通过随包 Go 原生工具（`control-pipe.exe read-env`）直接调用 Win32 Registry API 内存只读当前绑定用户与系统持久配置，刷新 `PATH`、`PATHEXT` 及 Pi/OpenCode 入口变量（不调用 `reg.exe`、不写临时文件）。PATH 按当前顺序替换，删除的入口变量不再沿用；安装身份、端口、凭据和进程专用网络配置继续由原配置管理。Git 项目扫描与 Codex 查找/新连接也读取最新环境，Pi/OpenCode 可通过「重新查找」刷新；正在运行的 Agent 连接保留启动时环境，读取失败明确报错。Linux/macOS 继续使用启动进程显式提供的环境。

测试环境将命令替换为 `icode-teams-test`，`main` 实例使用 `icode-teams-main`：

```bash
icode-teams              # 启动基础服务并打开 Web UI
icode-teams open|status|--version|start|stop|restart|uninstall
icode-teams share        # Linux 局域网共享（支持 start / stop / ssh user@linux-host）
```

- 在可信内网中，Linux 客户端共享支持持有有效链接且能连接共享端口的访客跨网段访问。共享链接按凭据管理，使用后关闭共享。
- **退出码与健康范围**：`status` 健康退出 `0`、异常 `1`、参数错误 `2`；`healthScope: "base"` 仅判定 Daemon/Gateway 就绪，不代表 Core 或业务插件就绪。`--version` 展示整体应用版本，Core 不可用或未确认时明确失败。
- **Windows 遗留计划任务安装**：这类安装的服务以最高权限运行，普通权限调用方无法校验其进程归属，`status`／`start` 等命令须在管理员终端执行；重新安装为随包 Node 管理器的安装后恢复普通权限入口。
- **业务 CLI 自省**：顶层 `--help` 指向 `business --help`；逐层支持 `--help --json` 与 `--kind <动作> --help --json` 查询可用命令、版本与参数 schema（只读不执行业务）。
- **平台入口与进程管理**：macOS / Linux 用户入口为 `~/.local/bin/icode-teams[-test]`（Linux system 为 `/usr/local/bin`），Windows 新装入口为 `%LOCALAPPDATA%\Microsoft\WindowsApps\icode-teams[-test].cmd` 与同目录无后缀 POSIX 包装脚本 `icode-teams[-test]`（PowerShell / CMD / Git Bash 无需重启即可直接执行；`.command.ps1` 置于 `<InstallRoot>\installation\`，不修改 `WindowsApps` ACL；若目标机 `WindowsApps` 不可用或不在 `PATH` 中，不静默回退写注册表，CLI 落于 `<InstallRoot>\bin\` 并输出明确提示与完整路径；存量 `iCodeTeamsCommands` 安装升级保持兼容）。三端新装统一使用随包 Node 管理器（Linux 随包子进程回收程序、Windows Job Object、macOS 登录会话 + 内核资源分组）；存量 systemd / LaunchAgent 可显式传 `--migrate-service-manager` 迁移，缺少对应内核能力的旧 macOS 可显式传 `--service-manager native`。Core 始终由 Daemon 唯一监督，不注册独立 OS 服务。

# 配置沙箱

用一个用户文件 `~/.chrys/settings.yaml`（Windows 为 `%APPDATA%\chrys\settings.yaml`）选择一种沙箱。两种实现都随 iCode 安装，但保护范围不同；选择一种不会叠加两种保护。

沙箱默认关闭。此时 Shell 命令直接在宿主机运行，支持[实时输出和后台执行](./tools.md#在后台继续运行的命令)。

在 macOS 或 Linux 上，按 **F10** 打开**安全管控 → 沙箱**，或输入 `/settings safety`。选择**关闭**、**process · 文件和命令**（macOS、Linux）或 **jiuwenbox · 仅 Shell 命令**（Linux），确认后保存到用户设置。切换后端或更改 process 开关需要重启 iCode。同一 jiuwenbox 后端的开关会在关闭设置后重载，正在执行的回合会先结束。启动参数、环境变量或工作目录控制沙箱时，选择框为只读。底栏盾牌只反映当前进程的文件访问保护。

重启前选择**关闭**会取消尚未生效的后端切换，原后端仍按自身的重载或重启规则关闭。

手动修改配置文件后，执行 `/reload`。F10 会显示下次启动时的选择，底栏仍显示当前进程的状态。

```yaml
sandbox:
  enabled: true
  backend: process
```

| 后端 | 保护范围 | 平台 |
|---|---|---|
| `process` | 文件工具与子进程：读写边界、保护路径和按作用域授权 | macOS Seatbelt、Linux Landlock |
| `jiuwenbox` | Shell 命令：内置引擎或指定服务，使用其网络和文件系统策略 | Linux |

`enabled: false` 在下次启动时关闭所选后端。未知后端、无效开关值或冲突的旧开关会被拒绝，不会悄悄换成其他实现。process 不可用时默认拒绝启动；jiuwenbox 出错时拒绝执行该 Shell 命令。已有的 process 显式 `warn` 策略仍允许告警后在无保护状态下运行。

可以自己编辑这个文件，也可以授权具备正常文件访问权限的 Agent 修改，然后重启 iCode。受限 Agent 不能自行授权覆盖受保护的用户设置。项目配置不能选择 `sandbox.backend` 或修改公共开关。

## process 后端

上面的示例启用[文件访问沙箱](./file-sandbox.md)。原有的 `sandbox.files.main.*`、`sandbox.files.commands.*`、`sandbox.files.floor.*`、审计和失败策略仍写在同一文件里。保留流式输出、后台命令和授权生命周期；不实现 `sandbox.network`，该选项属于 jiuwenbox。

### process 后端的审批

process 后端的路径授权只允许访问该路径，不等于批准工具操作。在手动和自动模式下，内置工具写入或编辑会话工作目录之外的文件，每次调用仍须人工批准，即使已有本轮或会话路径授权。拒绝操作审批后不会执行写入。

调用等待沙箱访问授权期间切换审批模式，不会改变当前调用的路径询问或普通操作审批要求，包括一次访问多个路径的调用。新模式适用于后续调用。

## 旧配置与切换

不指定 `sandbox.backend` 时，`sandbox.enabled: true` 仍表示 jiuwenbox，`sandbox.files.enabled: true` 表示 process；两个旧开关同时开启会被拒绝。迁移到公共入口时，删除旧的 `sandbox.files.enabled` 键；旧键为 true 且与公共后端或 `enabled: false` 冲突时会报错。

`CHRYS_SANDBOX_BACKEND`、`CHRYS_SANDBOX_ENABLED` 优先于文件中的公共设置。`--sandbox`、`--no-sandbox` 和 `CHRYS_FILE_SANDBOX` 仍只控制 process，不会启用或关闭 jiuwenbox。显式 `--no-sandbox` 或 `CHRYS_FILE_SANDBOX=0` 会在启动和运行时加载中覆盖旧的 `sandbox.files.enabled: true`，包括新终端窗口。不要把 process 请求与已启用的 jiuwenbox 混用。只有用户文件和环境变量均未指定公共后端或公共开关时，工作目录的旧配置才可请求 process 保护；显式关闭也属于用户选择，项目不能覆盖，更不能削弱用户已有要求。

jiuwenbox 已关闭时，可用 `--sandbox` 或 `CHRYS_FILE_SANDBOX=1` 临时选择 process，配置文件保持不变。执行 `icode -s ID` 恢复会话时，TUI 按目标会话的主工作目录读取沙箱配置。

更换实际选中的后端必须重启，包括通过旧开关切换。重启之前，原后端及其启用状态会一起保留。process 的启用和关闭也必须重启，因为运行中进程的限制无法解除。保持 jiuwenbox 后端不变时，沿用其已有的智能体重载行为。继承了进程限制的子进程也不能启动 jiuwenbox（含远程服务）；切换时应启动一个新的、未受限的 iCode 进程。

后端更换或冲突时，原后端及启用状态保留至重启。对于同一个 jiuwenbox 后端，非法的 `sandbox.enabled` 会拒绝后续 Shell 命令，直到重载有效值；不会悄悄关闭保护。新终端窗口会保留通过环境变量选择的 jiuwenbox 后端及启用状态，即使终端宿主不继承原进程环境。

派生窗口自动重载和手动执行 `/reload` 时都会提示沙箱配置冲突。请先修正配置再重启。如果 F10 中的选择框可编辑，可选择“关闭”或受支持的后端。否则请修改 `settings.yaml` 并执行 `/reload`。

进程沙箱运行时无法从当前会话打开独立终端。执行 `/fork` 后，可以在当前窗口切换到派生会话，或复制恢复命令到其他终端运行。

通过 `/fork` 在新终端打开的会话会继承原会话的沙箱后端和启用状态。切换模型或工作目录会保留这一选择。F10 会将继承的选项标为只读。执行 `/reload` 可重新读取配置文件。若要在派生会话中更改同一 jiuwenbox 后端的启用状态，请修改用户 `settings.yaml` 中的 `sandbox.enabled`，然后执行 `/reload`。如果原会话通过 `--sandbox` 或 `--no-sandbox` 显式指定了进程沙箱的开关，新窗口执行 `/reload` 后仍保留该选择。配置文件中对进程沙箱开关的更改需要重启后才能生效。

“复制恢复命令”会在 process 已开启时带上 `--sandbox`，也会保留显式指定的 `--no-sandbox`。命令启动时会重新读取目标终端的环境变量和配置。若目标终端已启用 jiuwenbox，请去掉 `--sandbox` 以使用 jiuwenbox 恢复会话。`--no-sandbox` 只会关闭 process。如果“在新窗口中打开”或“在新标签页打开”可用，这两个操作会完整继承当前后端选择。

`icode sandbox status --json` 报告所选后端、保护范围及下次启动开关。process 会通过一次性子进程检查真实隔离，但不表示检查进程或其他会话已经受保护。jiuwenbox 返回 `works: null`：状态查询不会启动或连接服务，真实可用性在执行 Shell 时验证。`grants` 和 `probe` 只检查 process 后端。

`icode sandbox probe --json` 完成检查后返回包含 `checks` 的报告。无法生成报告时，返回包含 `code` 和 `error` 的对象。检查通过时退出码为 0，平台不支持时为 2，其他失败为 1。

后端切换等待重启时，运行中的沙箱完整保留当前配置：后端、开关、URL、令牌、网络策略和校验状态。其他可重载设置仍正常生效。同一 jiuwenbox 后端的连接和网络配置仍可重载。

新终端窗口也会保留显式关闭的 process 选择，即使终端宿主丢失父进程环境且用户文件选择了 jiuwenbox。`sandbox status --json` 新增 `backends`，始终列出两种后端的能力；`selected_backend` 和 `selected_enabled` 仍表示当前配置。process 能力包含一次性子进程隔离检查，jiuwenbox 保持未检查（`works: null`），不会启动服务。

即使 process 已关闭，`status --session ID` 仍可检查其已保存的授权和日志。该报告的 `backend` 表示正在检查的后端；`selected_backend` 和 `selected_enabled` 单独表示配置中下次启动的选择。

## jiuwenbox 后端

```yaml
sandbox:
  enabled: true
  backend: jiuwenbox
  url: ""
  token: ""
  network: guarded
```

- `sandbox.enabled`：`true` 开启，`false` 关闭。
- `sandbox.url`：留空表示由 iCode 自动启动自带沙箱引擎；如需连接已有的外部沙箱服务，请填写其地址。
- `sandbox.token`：可选。使用自带沙箱时留空；连接需要鉴权的外部 `sandbox.url` 服务时填写对应令牌。
- `sandbox.network`：网络模式，可选 `guarded`（默认）、`host` 或 `offline`（参见[网络访问](#网络访问)）。

请在用户设置文件中配置这些选项。jiuwenbox 隔离 Shell 命令。

### 系统要求与失败行为

jiuwenbox 仅在 **Linux** 上可用。内置引擎需要 `bubblewrap`、`python3` 和支持 Landlock 的内核。请使用非 `root` 用户运行 iCode。

启用 jiuwenbox 后，若因系统不支持（包括在 Windows 或 macOS 上开启）、缺少依赖、内核无 Landlock 或沙箱引擎异常而无法执行，Shell 工具会直接返回错误，**绝不会回退到宿主机运行**。

命令执行前，[审批模式](./approval.md)仍正常生效；被拒绝的命令不会进入沙箱运行。

对于可以自动放行、直接运行的程序，沙箱会使用同一份经过校验的参数（argv）执行，而不是把命令文本交给 Shell 重新解析，并应用与宿主机路径相同的分页器和 Git 设置。对于免审批命令，iCode 还会要求内置沙箱服务在命令启动前移除 Shell 启动钩子（`BASH_ENV`、`ENV`、`ZDOTDIR`）、语言运行时或动态加载器注入变量，以及 Git 命令行配置（`GIT_CONFIG_PARAMETERS`、`GIT_CONFIG_KEY_*`），让沙箱里的命令与宿主机的免审批命令从同一份干净环境开始。如果使用 `sandbox.url` 连接外部服务，该服务也必须支持同样的清理；旧版服务在运行免审批命令时会被拒绝，并提示升级，而不是在未清理环境的情况下继续运行。

### 输出与执行差异

jiuwenbox 会改变 Shell 命令的执行方式。

- **非实时输出**：命令执行期间不实时流式显示输出，待命令结束后统一返回输出与退出码。
- **输出上限**：标准输出和标准错误各自保留前 16 MiB，超出部分会丢弃并在末尾提示截断。
- **不支持后台命令**：沙箱模式不会将命令转入后台。命令到达时间上限时会直接结束，按 **Ctrl+T** 不会转入后台，也不会出现在“后台任务”中。
- **进程清理**：停止命令、超时或命令正常结束时，该命令及其启动的子进程都会一并终止，不影响同沙箱中的其他命令。

### 文件写入与敏感目录保护

- **工作区可写**：会话工作区及额外添加的工作目录以可写方式挂载，改动会直接写入宿主机，停止沙箱不会回滚文件修改（添加或移除工作目录在下一条 Shell 命令生效）。
- **敏感配置只读**：若工作区包含主目录（例如在 `~` 或 `/home` 中启动 iCode），当前用户主目录下的常见敏感配置与凭据路径（如 `.ssh`、`.gnupg`、`.aws`、`.kube`、`.docker`、`.gitconfig`、`.git-credentials`、`.npmrc`、`.pypirc`、`.bashrc`、`.zshrc`、`.config/gh`、`.config/gcloud`、`.local/share/keyrings` 等真实文件或目录）保持只读。
- **iCode 配置与会话目录不可见**：沙箱内看不到 `~/.chrys` 与会话存储目录（若工作区包含它们，在沙箱内呈现为空的只读目录；除非直接在 `~/.chrys` 的某个子目录内启动 iCode）。
- **禁止的根目录**：工作区或工作目录不能直接是 `/`、`/tmp`、`/run` 或 `/var/run`（请改用其子目录，如 `/tmp/project`），否则 Shell 命令会直接报错。

### 网络访问

`sandbox.network` 控制 iCode 自带沙箱的网络权限（使用外部 `sandbox.url` 时由远端服务决定）：

- `guarded`（默认）：命令不接入宿主机网络，仅支持 `HTTP_PROXY` 的程序可通过内置代理访问公网（如安装依赖包）。代理拒绝访问本机、私网和云元数据地址 `169.254.169.254`；不走代理的程序无网络访问。
- `host`：直接使用宿主机网络，可访问本机服务、互联网及云元数据地址。
- `offline`：完全断网，无法访问本机网络、互联网或代理。

**隔离边界提醒：**

- 在 `guarded` 和 `offline` 模式下，沙箱会尽量遮蔽启动时可见的宿主机 Unix socket（如 Docker socket），但这属于尽力隔离；若需严格防止命令访问某服务，请限制该 socket 的账户权限或将其放在沙箱不可见的路径下。
- 沙箱不挂载工作区之外的主目录和 `/root`，但命令仍以当前账户只读访问其他系统路径（如 `/usr`、`/etc`）；在 `host` 模式下，命令可将读到的内容通过网络发出。

宿主服务在同一路径替换监听 socket 时，即使文件系统复用了旧 socket 文件的属性，也会将它视为新的监听端点。如果现有沙箱能访问替换后的端点，会在下一条命令前停止并替换该沙箱。宿主服务正常接受新连接不会被误判为端点替换。

### 资源配额

- **内存与进程**：本机允许创建 cgroup 时，沙箱内所有命令共享 4 GiB 内存与 1024 个进程上限，超限会停止沙箱中的任务；若宿主机无法创建 cgroup，命令仍会运行且不受这两项限制。
- **磁盘空间**：单个新建文件上限 4 GiB；工作区所在文件系统剩余空间低于 1 GiB 时，沙箱会停止命令并在释放空间前拒绝新命令（正在进行的写入可能短暂越过该阈值）。
- **系统调用**：禁止修改内核、挂载文件系统或跟踪其他进程等特权系统调用。

## 配置何时生效

保持 jiuwenbox 后端不变时，开关、地址、令牌和网络设置在下一次重新加载智能体时生效，不会在一轮中途切换。更换后端，或启用、关闭 process 保护，必须重启 iCode。

`sandbox.network` 改变后，iCode 会为下一条 Shell 命令启动一个使用新网络的沙箱。旧沙箱里已经在运行的命令不会被停止：它会在旧沙箱里运行完，等没有命令再使用旧沙箱时，iCode 才关闭它。

设置了 `sandbox.url` 或关闭沙箱后，iCode 会在下一条 Shell 命令时关闭它自己启动的沙箱；那里仍在运行的命令会先运行完。之后如果把 `sandbox.url` 改回 iCode 用过的服务，它会继续使用之前在那个服务上的沙箱。

iCode 退出时，也会删除它在用过的每个 `sandbox.url` 上创建的沙箱。

## Windows 和 macOS

Windows 不支持这两种后端，设置中隐藏整个“沙箱”区块，用户文件里的已有配置会保留。macOS 的设置中可选**关闭**或 **process**。在 Windows 或 macOS 上通过配置文件启用 jiuwenbox 时，即使指定远程服务地址，Shell 命令也会返回错误。

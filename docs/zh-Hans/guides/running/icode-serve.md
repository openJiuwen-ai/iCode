# 在浏览器中运行 iCode

`icode serve` 可在浏览器中运行 iCode TUI，支持对话、审批工具调用和修改配置。完整启动参数见 `icode serve --help`。

开始前，运行服务的机器（服务端）需已[安装 iCode](../../start/getting-started.md#1-安装-icode)。浏览器仅提供交互界面，所有文件读写与命令均在服务端以启动用户的权限执行；所有访问者共享服务端的配置、文件和会话，没有独立账户隔离。

首次登录若尚未配置模型，请先在浏览器中[配置模型](../../start/getting-started.md#3-配置模型)。任务运行期间需保持页面连接，关闭、刷新页面或断线都会中断当前任务。

按访问方式选择对应章节：

| 使用场景 | 操作章节 |
| --- | --- |
| 本机运行与访问 | [在本机启动 iCode](#在本机启动-icode) |
| 通过 SSH 隧道访问远程服务器 | [从本机访问远程 iCode](#从本机访问远程-icode) |
| 通过固定 HTTPS 域名访问 | [通过固定的 HTTPS 域名访问](#通过固定的-https-域名访问) |

## 在本机启动 iCode

### 1. 启动服务

在工作目录中运行：

```shell
icode serve --auth-required
```

按提示设置非空的浏览器登录密码（不加认证选项则无需登录即可访问）。终端显示 `Serving iCode TUI on ...` 及访问地址后即启动完成。

### 2. 在浏览器中登录

在浏览器打开 `http://localhost:7777` 并输入密码。登录后会沿用服务端已有的模型配置，发送“你好”即可验证。

初始工作目录为启动命令所在目录，点击底部右侧路径可[切换工作目录](../daily-use/workspaces.md#在会话中切换工作目录)。传入 `icode serve -s <ID>` 可让每个新连接自动打开指定会话并沿用其工作目录；若该会话已被其他标签页或终端占用，可关闭对方后点击 **重试**，或选择 **开始新会话**。

### 3. 结束使用

使用期间保持服务终端运行，结束时按 **Ctrl+C** 停止。

每次新打开页面都会在服务端启动独立的 iCode 实例，会话历史保存在服务端，重开页面后可[恢复已有会话](../daily-use/sessions.md#恢复已有会话)。登录有效期为 12 小时，服务重启后需重新登录。同一客户端地址连续输错 5 次密码会被锁定，重启服务方可解除（重启会断开所有已连接页面）。

## 从本机访问远程 iCode

如果能通过 SSH 登录远程服务器，可直接用 SSH 隧道加密转发连接，无需配置域名（需在本机打开两个终端）。

### 1. 登录远程服务器并启动 iCode

```shell
ssh <user>@<server>
```

登录后进入远程工作目录并启动服务：

```shell
icode serve --auth-required
```

设置登录密码，确认服务地址已输出并保持终端运行。

### 2. 在第二个终端建立隧道

```shell
ssh -N -o ExitOnForwardFailure=yes -L 7777:localhost:7777 <user>@<server>
```

认证通过后该终端通常无输出且不返回提示符，保持运行即可。如果 SSH 需要自定义端口或密钥，两条命令均须加上对应参数。

### 3. 在本机浏览器中访问

打开 `http://localhost:7777` 并输入第一步设置的密码（保持 `localhost`，不要改为远程 IP）。结束后分别在两个终端按 **Ctrl+C** 停止服务和隧道。

## 通过固定的 HTTPS 域名访问

如需通过 `https://icode.example.com` 等固定域名访问，需要前置反向代理负责 TLS 终止（iCode 本身不提供 HTTPS）。

### 1. 启动 iCode

代理与 iCode 同机部署时，进入工作目录并将 `icode.example.com` 替换为实际域名后运行：

```shell
icode serve --host 127.0.0.1 --port 7777 --public-url https://icode.example.com --auth-required
```

### 2. 配置反向代理

代理需满足：

- 将该域名的请求转发至 `http://127.0.0.1:7777`。
- 保留原始 `Host` 请求头，以便 iCode 校验访问域名。
- 支持 WebSocket 连接。

默认按代理来源地址累计密码错误次数，多名访问者可能互相影响。如果代理可信且正确覆盖 `X-Forwarded-For` 头，可加上 `--auth-trust-forwarded-for`，改为按真实访问者地址计数。

### 3. 验证访问

在浏览器打开 `https://icode.example.com`（无需加 `:7777`），确认无证书警告且登录后可正常对话。

### 其他部署方式

如果代理位于独立服务器或容器而无法访问 `127.0.0.1`，调整 `--host` 后务必用防火墙或容器网络规则限制后端端口仅对可信代理开放。设置 HTTPS `--public-url` 不会加密代理到 iCode 之间的 HTTP 连接。

## 从文件或环境变量读取密码

无法在终端交互输入密码时，可通过以下任一方式提供（均自动启用认证，无需再传 `--auth-required`，两者不能同时使用）：

- **密码文件**：将非空密码写入 UTF-8 纯文本文件（自动忽略末尾换行），启动时指定路径：

  ```shell
  icode serve --auth-password-file "<password-file>"
  ```

- **环境变量**：设置非空环境变量（如 `CHRYS_SERVE_PASSWORD`），启动时传入变量名：

  ```shell
  icode serve --auth-password-env CHRYS_SERVE_PASSWORD
  ```

## 直接通过局域网 IP 访问

局域网 HTTP 直连会以明文传输密码与对话内容，仅限明确接受此风险的网络环境。将 `192.168.1.20` 替换为服务端实际局域网 IP 后运行：

```shell
icode serve --host 0.0.0.0 --public-url http://192.168.1.20:7777 --auth-required --allow-insecure-auth
```

`--host 0.0.0.0` 允许局域网设备连接，`--allow-insecure-auth` 显式允许明文登录（省略时 iCode 会拒绝启动）。随后在浏览器访问 `http://192.168.1.20:7777`；连不上时请检查网络连通性与 TCP `7777` 端口防火墙规则。

## 故障排查

### 本机启动提示端口被占用

用 `--port` 指定空闲端口并在浏览器使用相同端口，例如：

```shell
icode serve --port 8888 --auth-required
```

随后访问 `http://localhost:8888`。

### SSH 隧道提示本地端口被占用

修改 `-L` 的第一个本地端口（如改为 `8888`），同时重启远程 iCode 指定对应的 `--public-url`：

```shell
# 本机建立隧道
ssh -N -o ExitOnForwardFailure=yes -L 8888:localhost:7777 <user>@<server>

# 远程重启服务
icode serve --public-url http://localhost:8888 --auth-required
```

随后在本机访问 `http://localhost:8888`。

### 浏览器提示无法访问

确认服务仍在运行，且浏览器地址与访问方式一致（本机/SSH 用 `localhost`，HTTPS 用配置域名，局域网直连用服务端 IP）。地址正确仍连不上时，检查 SSH 隧道状态或域名解析与代理配置。

### HTTPS 页面出现证书警告

确认访问的是配置的域名，检查代理证书是否过期、域名是否匹配以及签发机构是否受浏览器信任。

### HTTPS 页面返回 `502`

检查 iCode 是否仍在运行、代理转发目标与监听地址端口是否一致，以及代理能否连通后端（详情查代理日志）。

### 页面返回 `421`

请使用启动输出中显示的地址和端口访问；经代理访问时，确认代理保留了原始 `Host` 头。

### WebSocket 连接返回 `403`

核对浏览器地址与 `--public-url` 的协议（`http`/`https`）、域名和端口是否完全一致。

### 登录时返回 `403`

提示 `Invalid login token` 时刷新登录页重试；提示 `Invalid login origin` 时核对浏览器地址与配置访问地址是否一致。

### 提示密码尝试次数过多

该来源地址已被锁定。确认其他页面无运行中任务后，按 **Ctrl+C** 重启服务即可解锁。如经反向代理访问导致多人同时被锁，请检查是否应启用 `--auth-trust-forwarded-for`。

### 页面刷新或断线后未显示原对话

重连后会启动新实例，可在会话列表中[恢复已有会话](../daily-use/sessions.md#恢复已有会话)，但被中断的任务不会自动继续。

### 复制失败

若弹出复制对话框，点击 **Copy**，或选中其中文本使用浏览器快捷键手动复制。

## 文件访问沙箱

使用 `icode serve --sandbox`（或 `icode --sandbox serve`）为每个浏览器会话请求可选的文件访问沙箱。HTTP 服务本身不进入沙箱。使用 `--no-sandbox` 为这些会话关闭沙箱；不指定开关时，每个会话照常读取设置和环境变量。

请求的沙箱不可用时，会话默认拒绝启动。只有愿意在没有隔离保护的情况下继续运行时，才添加 `--sandbox-on-unavailable=warn`。降级会话会打印警告，并在底栏持续显示**沙箱未启用**，即使沙箱包缺失也会提示。

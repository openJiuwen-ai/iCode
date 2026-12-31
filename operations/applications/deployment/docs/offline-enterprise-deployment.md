# 企业断网/内网离线部署与升级指南

本文面向在物理隔离或纯内网环境中运行 iCode Teams 的企业运维与研发团队，说明官方两包离线交付形态、内网首次部署与后续升级、外网源码定制导包、内网私有业务插件共存以及断网验收清单。服务端数据库权限模型与外接方式见[PostgreSQL 部署与连接](./postgres.md)，客户端首次安装、重装与管理命令见[客户端安装与升级](../../../../framework/client/docs/client-installation.md)。

## 两包交付形态

离线交付拆分为**基础运行包**与**版本更新包**，两者均附带 `SHA256SUMS.txt` 校验清单，过网闸后先验签/验摘要再导入，不依赖公网镜像仓或公网 npm 源。

| 交付包 | 产物文件名 | 包含内容 | 使用频率 |
| --- | --- | --- | --- |
| 基础运行包 | `icode-teams-infra-<version>.tar.gz` + `SHA256SUMS.txt` | Control / Business 运行镜像、内置本地 Verdaccio 制品仓镜像与配置、可选内置 PostgreSQL 镜像（`--profile bundled-pg`）、离线编排文件与启动脚本 | 首次建站，或基础运行镜像升级时 |
| 版本更新包 | `icode-teams-<version>-release.tar.gz` + `SHA256SUMS.txt` | 平台底座（`control-host`、`business-host`）、三端客户端全套（macOS / Linux / Windows 及随包 Node 运行时）、平台基础插件、官方开源业务插件、`@icode-teams/plugin-sdk` 与完整发行版 catalog | 首次初始化及每次版本升级 |

- **运行边界**：内网 Control 仅从本地 Verdaccio 读取不可变制品与 catalog，不访问外网；制品导入通过 CLI 显式校验完整性并提交原子目录头，不做静默跳过或降级回退。
- **内置与外接数据库**：默认支持外接企业现有 PostgreSQL 17（`--pg-url` / `ICODE_PG_URL`，权限要求见[PostgreSQL 部署与连接](./postgres.md#主库与普通账号)）、MySQL 8（`--database-url mysql://...` / `ICODE_DATABASE_URL`）或 SQLite（`--database-url sqlite:///var/lib/icode-teams/business/<name>.db`）；无独立数据库环境时可通过 `--profile bundled-pg` 启用内置 PostgreSQL 容器。

## 场景一：纯二进制内网首次部署与后续升级

适用于无需修改源码、直接部署官方开源发布包的隔离内网环境。

### 1. 校验交付包并初始化基础运行栈

将基础运行包与版本更新包拷入内网目标主机后，先校验 SHA-256，再解压并启动基础运行栈：

```bash
sha256sum -c SHA256SUMS.txt
tar -xzf icode-teams-infra-<version>.tar.gz -C /opt/icode-teams/offline

# 方式 A1：对接企业现有 PostgreSQL
bash operations/applications/deployment/install/server/offline/bootstrap-offline-stack.sh \
  --infra-dir /opt/icode-teams/offline \
  --pg-url postgresql://icode_teams:<password>@postgres.corp.example:5432/icode_teams \
  --public-origin https://teams.corp.example:8443 \
  --tls-cert /etc/icode-teams/tls/tls.crt --tls-key /etc/icode-teams/tls/tls.key

# 方式 A2：对接企业现有 MySQL 8（也可通过 --database-url 传入 postgresql:// 或 sqlite:///）
bash operations/applications/deployment/install/server/offline/bootstrap-offline-stack.sh \
  --infra-dir /opt/icode-teams/offline \
  --database-url mysql://icode_teams:<password>@mysql.corp.example:3306/icode_teams \
  --public-origin https://teams.corp.example:8443 \
  --tls-cert /etc/icode-teams/tls/tls.crt --tls-key /etc/icode-teams/tls/tls.key

# 方式 B：启用内置 PostgreSQL 容器
bash operations/applications/deployment/install/server/offline/bootstrap-offline-stack.sh \
  --infra-dir /opt/icode-teams/offline \
  --bundled-pg \
  --public-origin https://teams.corp.example:8443 \
  --self-signed
```

离线编排由 `docker compose -f operations/applications/deployment/install/server/offline/compose.offline.yaml` 驱动，启动内网 Verdaccio、Business Service 与 Control。生产入口应前置企业内网 HTTPS 反向代理（自签或企业私有 CA 需按内网信任根分发到客户端与宿主机）。

### 2. 导入版本更新包到内网 Verdaccio

通过 CLI 将版本更新包导入内网 Verdaccio，校验压缩包清单与每个 tarball 的 `sha512` 完整性，并将上游 URL 重写为内网制品仓地址后原子提交 catalog：

```bash
node --import tsx engineering/release/import-release-bundle.ts \
  --bundle /opt/icode-teams/bundles/icode-teams-<version>-release.tar.gz \
  --target-registry http://127.0.0.1:4873/ \
  --token-file /opt/icode-teams/shared-secrets/npm-publish-token
```

导入完成后，内网 Control 自动发现新版本组件与客户端/服务端应用版本。

### 3. 客户端首次安装与后续灰度/全员升级

1. **客户端首次安装**：内网终端直接从内网 Control HTTPS 地址拉取引导脚本，全部组件与随包 Node 均由内网 Control 签名归档分发：
   ```bash
   # macOS / Linux
   curl -fsSL https://teams.example.com/install.sh -o /tmp/icode-teams-install.sh && \
   sh /tmp/icode-teams-install.sh --profile prod --server https://teams.example.com
   ```
   ```powershell
   # Windows x64（目标用户桌面会话）
   powershell -c "& ([scriptblock]::Create((irm https://teams.example.com/install.ps1 -ErrorAction Stop))) -Profile prod -ServerUrl https://teams.example.com"
   ```
2. **后续版本升级**：将新版本 `icode-teams-<next-version>-release.tar.gz` 过网闸后执行同一条 `import-release-bundle.ts` 命令导入内网 Verdaccio；随后在内网 Control 控制台先对服务端预览并执行升级，再对客户端按群组/设备分批灰度推送与全员升级（后台下载校验后进入 `prepared`，用户重启生效）。

## 场景二：外网/研发网源码适配定制

适用于企业需要在外网或可联网研发网 Fork 开源仓库（`teams` 分支）进行品牌、认证或内置业务定制，再导入隔离内网的场景。

1. **在研发网完成构建与本地门禁**：
   ```bash
   npm ci --no-audit
   npm run typecheck
   npm run lint:ui
   npm test
   npm run package
   ```
2. **导出定制版本更新包（按需同步导出基础运行包）**：
   ```bash
   # 导出定制版本更新包与 SHA256SUMS.txt
   node --import tsx engineering/release/export-release-bundle.ts \
     --upstream-registry http://127.0.0.1:4873/ \
     --release-version <custom-version> \
     --pack-sdk \
     --output /tmp/offline-out/icode-teams-<custom-version>-release.tar.gz

   # 仅当自定义了基础运行镜像或编排脚本时，重新导出基础运行包
   node --import tsx operations/applications/deployment/install/server/offline/export-infra-bundle.ts export \
     --version <custom-version> \
     --output /tmp/offline-out \
     --runtime-image icode-teams-runtime:<custom-version> \
     --registry-image icode-teams-registry:<custom-version>
   ```
3. **过网闸导入**：将生成的 `icode-teams-<custom-version>-release.tar.gz` 与 `SHA256SUMS.txt` 拷入内网，沿用场景一的 `node --import tsx engineering/release/import-release-bundle.ts` 导入同一内网 Verdaccio，并通过 Control 完成升级。定制包与官方包共享同一套 catalog 格式与完整性校验规则。

## 场景三：内网私有业务插件研发与共存

企业可在不修改主仓源码的前提下，基于独立仓库开发私有客户端/服务端业务插件，并与官方基座升级长期共存。插件契约、SDK 导出与模板脚手架分别见[业务插件约束](../../../../framework/docs/business-plugin.md)、[Plugin SDK 说明](../../../../framework/sdk/README.md)、[三方插件模板](../../../../examples/third-party-plugin-template/README.md)与[npm 三方 Plugin 市场](../../docs/npm-plugin-market.md)。

### 1. 内网研发与依赖来源

- **SDK 来源**：每次导入版本更新包后，`@icode-teams/plugin-sdk` 已同步发布在内网 Verdaccio，私有插件项目的 `.npmrc` 将 `@icode-teams:registry` 指向该内网 Verdaccio 即可解析精确 SDK 版本。
- **常规构建依赖**：TypeScript、esbuild 等前端/构建工具链依赖走企业内部 npm 代理仓，或在研发网离线打包（`teams-plugin build` / `teams-plugin pack`）后再将产物导入内网。
- **本地联调**：通过 `icode-teams --sideload <本地插件目录>` 或 `icode-teams plugin-install-local ./dist` 直接在已安装客户端加载调试。

### 2. 发布方式与官方升级共存边界

私有插件支持两条发布路径，与官方版本更新包共存且互不覆盖：

- **企业受管插件 Feed（客户端 + 服务端，推荐用于企业统一推送）**：使用 `teams-plugin pack --sign` 以企业 Ed25519 密钥签发到内网 Verdaccio 的 `@teams-private-<org>/plugins` scope，并在 Control 配置 `ICODE_PLUGIN_FEED_FILE` 与 `ICODE_PLUGIN_POLICY`（配置 `disabled` / `config` / 隔离 `secrets`）。
- **内网 npm 三方插件市场（客户端可选插件）**：通过 `icode-teams plugin-publish` 发布到内网 Verdaccio（`@teams-user-<uuid>/*` 或 `@teams-group-<uuid>/*`）并在市场登记，终端用户按需安装。

当企业后续导入官方新版（如 `v2` → `v3`）并升级基座与官方插件时：

1. **目录合并保留私有组件**：`import-release-bundle.ts` 复用镜像目录合并逻辑，将内网独有的私有组件、feature 元数据与本地组合原样保留，只增量合入新官方版本，不覆盖既有不可变历史。
2. **部署规划与引导安装保留私有插件**：Control 规划官方服务端与客户端升级时，保留已启用的私有插件（受管 Feed 插件与内网 npm 市场插件均不触发整机隔离、不被官方推送静默移除）；客户端 `ProductRelease` 引导安装固定官方组件版本的同时保留受信企业 Feed 默认插件。
3. **不兼容显式阻断**：若保留的私有插件声明的 `hostApi`、`uiApi` 或组件依赖版本范围与新版官方基座/插件不兼容，部署规划与引导安装会明确报错并给出冲突插件名与原因，须先发布适配新版的私有插件或显式停用后再推进官方升级。

## 断网验收与自检清单

首次交付或大版本升级后，在完全断网（出网防火墙丢弃所有外网连接、无公网 DNS/代理）环境下逐项完成 A0–A5 验收：

| 编号 | 验收阶段 | 核验要点 | 通过标准 |
| --- | --- | --- | --- |
| **A0** | 断网与制品完整性预检 | 校验 `SHA256SUMS.txt`；确认主机无公网连通且容器未配置外网代理 | 全部摘要一致，外网探测失败，`compose.offline.yaml` 仅引用本地已加载镜像 |
| **A1** | 基础栈与数据库就绪 | 启动 Verdaccio、Business Service、Control 及数据库（外接 PostgreSQL / MySQL / SQLite 或 `--profile bundled-pg`） | `GET /health` 返回健康，`database.reachable: true`，Verdaccio 可响应本地包查询 |
| **A2** | 版本包导入与目录提交 | 运行 `import-release-bundle.ts` 导入官方或定制更新包 | 全量 tarball `sha512` 校验通过，catalog 原子提交成功，Control `/api/releases` 可见完整版本 |
| **A3** | 客户端纯内网首次安装 | 在目标桌面终端（macOS / Linux / Windows）执行内网 Control 引导安装脚本 | 零公网请求完成安装与设备绑定，工作台正常打开，账号/团队/基础插件全部健康 |
| **A4** | 私有插件发布与共存 | 发布私有插件（Feed 或内网市场）并启用，验证客户端/服务端调用正常 | 私有插件独立运行，密钥与数据库 schema 严格隔离，未影响官方基座健康 |
| **A5** | 官方跨版本升级与兼容拦截 | 导入新版更新包，验证官方升级保留兼容私有插件；构造不兼容 `hostApi`/依赖私有插件验证拦截 | 兼容私有插件在升级后保持启用；不兼容私有插件在预检阶段明确报错阻断，无静默降级或丢弃 |

记录交付包摘要、目标平台和各项验收结果。使用 Docker 自动化验收时，确保容器与宿主机都满足 A0 的断网条件。

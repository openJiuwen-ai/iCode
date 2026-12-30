# 服务端 PostgreSQL 部署与连接

Service 的数据库为必配部署前提（边界见[Worker 宿主数据库协议](../../../../framework/shared/plugin-contracts/server-service.ts)）：未配置或不可达一律拒绝启动，无文件回退。本页面向环境维护者，描述部署 PostgreSQL 实例的标准形态，以及两类客户端（同 VPC 服务主机、开发者本机）的连接方式。具体主机地址、SSH 登录入口、端口与凭据位置由环境维护者维护，不入库；下文主机按职责命名，命令中的地址与端口以当前环境实际约定为准。

## 主库与普通账号

企业 PostgreSQL 或 RDS 每环境预建一个独立业务库，分配独立普通登录账号，使用主写地址。DBA 在目标库授予 `GRANT CONNECT, CREATE ON DATABASE icode_teams TO icode_app`。不要授予管理属性、其他特权角色成员资格或其他环境的数据权限。检查 PUBLIC、默认授权和网络访问。Docker 的 POSTGRES_USER 是初始化管理员，不能填入运行配置。

宿主创建 service_host 和各插件 schema。所有服务端插件共享数据库权限，须统一审核发布。主库默认连接预算为公共池 4 + 长连接锁 1 + 每个数据库插件 2，另计部署和运维余量。连接必须保持会话，不能使用事务池代理。数据平台的分析索引和共享会话共用主库普通账号、插件连接池及 `data_platform_shared` schema。

## 从插件独立角色升级

升级顺序为停写备份、DBA 迁移、切换宿主和账号、启用新版业务插件。新版插件依赖宿主提供数据库类型和命名空间，不能先在旧宿主上加载。跨权限模型升级不要使用先切插件再切宿主的联合发布。发布验收在隔离库中单独执行 DBA 步骤，生产安装器不会自动迁移属主。

1. 清点已安装和停用插件的 schema、组件 ID、旧属主、授权及当前版本。备份数据库、角色定义、部署配置与宿主数据目录，验证恢复。停掉旧宿主及自动重启，确认无其他写入。不要让旧版和新版交替接管此库。
2. DBA 预建上述普通账号，在业务库中先查询 `SELECT nspname,pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname='service_host' OR pg_get_userbyid(nspowner) LIKE 'icode-plugin-%'`。对照实际制品声明填写完整映射，长组件 ID 仍填写原文。以下从仓库根目录使用 DBA 的 psql 会话执行[迁移脚本](../install/business/migrate-single-account.sql)，示例值必须替换。

   ```sql
   \set ON_ERROR_STOP on
   SET icode.target_login = 'icode_app';
   SET icode.previous_host = 'old_host';
   SET icode.plugin_schemas = '{"team_groups":"team-groups-server","account_access":"account-access-server"}';
   \i operations/applications/deployment/install/business/migrate-single-account.sql
   ```

3. 脚本在一个事务中检查宿主锁、旧属主和清单，迁移 schema、表、序列与视图并记录组件标记。宿主在首次启用后台任务时才创建 service_host，未启用的旧库仅迁移插件 schema。遇到清单不全、未知属主、自定义函数或不支持的类型时停止，回滚并由 DBA 核查。不要跨库批量转移所有权。旧角色属于整个集群，由 DBA 盘点所有数据库引用和剩余授权后单独回收。
4. 切换运行连接串及部署配置，执行部署预检。若旧版使用独立分析库，须在停写期间先[导入历史数据并复核](#从独立-postgresql-分析库导入历史数据)，再启动新版。检查登录、团队读写、后台任务和重启。升级后需要退回旧版时，停写并保存新增数据，按已演练的恢复方案还原迁移前数据库、角色、配置、宿主目录和旧制品；仅切换二进制不能回滚所有权。

## 部署形态

也可使用自建 Docker 数据库（`postgres:17.12-alpine`，与 CI 及本地开发指南同版本系），数据持久化在命名卷，`--restart unless-stopped` 随机自启。容器发布两条宿主机端口映射，指向同一个数据库实例：

| 门 | 绑定地址 | 用途 |
| --- | --- | --- |
| 回环门 | `127.0.0.1:5432` | 数据库主机本机访问；SSH 隧道的落点 |
| 内网门 | `<数据库主机内网地址>:<对外端口>` | 同 VPC 内服务主机直连；示例使用 `52480` |

```bash
docker run -d --name icode-teams-pg \
  -e POSTGRES_USER=bootstrap_admin -e POSTGRES_PASSWORD=<随机强口令> -e POSTGRES_DB=icode_teams \
  -p 127.0.0.1:5432:5432 \
  -p <数据库主机内网地址>:52480:5432 \
  -v icode-teams-pg-data:/var/lib/postgresql/data \
  --restart unless-stopped postgres:17.12-alpine
```

强口令只保存在数据库主机与各服务主机的私有凭据文件中，不进代码、不进 git、不进聊天记录。连接串为 `postgresql://<用户>:<口令>@<数据库主机内网地址>:52480/icode_teams`。

网络放行要求（三层各自独立，缺一不通）：

1. **容器发布**：`-p` 绑定到内网网卡（不要用 `0.0.0.0`，更不要绑定公网入口）。
2. **宿主机防火墙**：若主机启用 nftables/iptables 且 forward 链为 `policy drop`，需为「内网来源 → docker0 的 DNAT 新连接」补充精确放行（按 `iifname <内网网卡> oifname "docker0" tcp dport <容器端口> ct status dnat accept` 语义），并持久化到配置文件。
3. **云安全组**：仅放行 VPC 内网来源到对外端口；公网入口永远不为数据库开端口。

## 方式一：同 VPC 服务主机直连

业务 Service 主机与数据库主机同 VPC 时直接内网连接，不走任何隧道。凭据按仓库约定放私有文件，服务只引用文件路径：

```bash
# 服务主机上：凭据文件（内容仅一行连接串）
/opt/icode-teams/shared-secrets/pg-url   # 权限 600，server-install 要求宿主机文件属主 UID 1000

# iCode-teams Service 的环境配置
ICODE_PG_URL_FILE=/opt/icode-teams/shared-secrets/pg-url
```

安装器只把该文件按原绝对路径只读挂载到 Business 容器。不要同时配置 `ICODE_PG_URL`、`ICODE_DATABASE_URL` 或 `ICODE_DATABASE_URL_FILE`。

部署后自检：

```bash
nc -zv -w 3 <数据库主机内网地址> 52480              # 端口可达
docker run --rm postgres:17.12-alpine psql "$(cat /opt/icode-teams/shared-secrets/pg-url)" -tAc 'SELECT 1'
curl http://127.0.0.1:45840/health                  # Service 期望 pg.reachable: true
```

量级参考（同 VPC 实测）：TCP 往返 ≈ 0.5ms；全新 PG 连接 ≈ 14ms（大头是服务端后端进程 fork 与认证往返，属 PostgreSQL 固有成本，连接池建立后摊销为零）；池内复用查询 ≈ 0.5ms。

## 方式二：开发者本机经 SSH 隧道

本机不在 VPC 内，无法直连内网地址；公网入口只保留 SSH，因此借 SSH 隧道访问。隧道目标写数据库主机上的回环门：

```bash
ssh -N -L 5433:127.0.0.1:5432 <数据库主机SSH别名>
# 本机连接串（端口是隧道本侧端口；本机 5432 被本地开发 PG 占用时选 5433）
postgresql://<用户>:<口令>@127.0.0.1:5433/icode_teams
```

GUI 工具（DBeaver、TablePlus 等）通常内置 SSH 隧道：SSH 页填数据库主机 SSH 入口与本机私钥，数据库页填 `127.0.0.1:5432` 即可，无需手挂隧道。

边界：隧道链路受公网往返时延支配（数十毫秒每次查询、首次建联数百毫秒），适合 GUI、脚本与取数；本地 iCode-teams 开发栈不适用——插件启动的多轮数据库查询会顶穿生命周期窗口，本地开发一律连本地 Docker PostgreSQL（见 [CONTRIBUTING.md](../../../../CONTRIBUTING.md#local-validation)）。

## 常见问题

- **公网直连数据库端口超时**：符合预期。数据库只绑内网网卡与回环，公网入口只保留 SSH；本机访问一律走隧道。
- **内网直连超时（connect timed out 而非 refused）**：包被中途丢弃。按「容器发布 → 宿主机防火墙 forward 链 → 云安全组」顺序排查；`refused` 说明包已到主机、是端口未监听，`timed out` 才是防火墙/安全组丢包。
- **端口翻译链**：客户端只见连接串里的对外端口 → Docker 按建容器时的 `-p` 规则 DNAT 到容器 `5432` → 容器内 PostgreSQL 始终监听默认端口。改对外端口只需换 `-p` 并同步更新各处连接串。
- **改口令**：`ALTER USER ... WITH PASSWORD` 后同步更新数据库主机与服务主机的凭据文件，重启引用服务。

## data-access-server 插件的数据库依赖

数据开放插件（`data-access-server`）不再自持任何数据库连接：主存储经平台 PG 设施（复用上文 `ICODE_PG_URL`，插件表落在宿主按制品声明供给的 `data_access` schema，2026-10 完成 PG 设施迁移①）；其对 data-platform 的摄取拉取唯一通路是受信入口 call 通道（`sessions.scan` / `objects.locate`，零配置回环自连）。部署装了该插件的 Service 无需为它单独提供数据库连接串；受信入口调用面亦零配置（缺省链回环自连所在 Service 受信入口并以 `ICODE_BUSINESS_CALL_TOKEN` 鉴权，两个 DP 专属 env `ICODE_DATA_ACCESS_DP_SERVER_URL` / `ICODE_DATA_ACCESS_DP_CALL_TOKEN` 仅作非标准拓扑的显式覆盖，见 compose.yaml），标准入口通过 data-platform 的短期下载票据读取正文，无需对象根。连接安全要求与上文相同：只走内网或回环，凭据只进私有配置。

### 升级已有的数据开放投影表

已启用 `data-access-server` 的 PostgreSQL 库在升级前运行[投影表预检工具](../migrations/data-access/prepare-records.ts)。新库由插件首次启动建表。工具仅适用于已完成单账号迁移的业务库。使用目标版本源码和已安装的依赖，从仓库根目录执行。通过受控环境注入业务普通账号的 `ICODE_PG_URL` 或 `ICODE_PG_URL_FILE`，二者只能指定一个。

1. 先运行默认只读预检。工具核对 schema 绑定、表属主、三条迁移记录的指纹和投影列定义。若 `ready` 为 `true`，跳到第 3 步。其他结构异常会导致命令失败，须先核查目标库和具体报错。

   ```sh
   node --import tsx operations/applications/deployment/migrations/data-access/prepare-records.ts
   ```

2. 若 `missing` 列出 `total_tokens` 或 `preview_text`，停止 Business Host、自动重启和其他写入，备份并核对目标库。执行下列命令。工具须先取得宿主单例锁，再在同一事务内复查结构、仅补齐缺失的可空列 `total_tokens BIGINT` 和 `preview_text TEXT` 并验证。锁等待超时或校验失败会回滚。操作保留原有记录和迁移账本，历史记录不回填。重复执行时 `added` 应为空。

   ```sh
   node --import tsx operations/applications/deployment/migrations/data-access/prepare-records.ts --apply
   ```

3. 运行只读复核。缺列时命令返回非零退出码。确认退出码为零且 `ready` 为 `true` 后再部署新版并检查历史记录查询和新记录写入。需要回退时停止新版写入，保留新增可空列，切回原制品并核对记录和同步水位。

   ```sh
   node --import tsx operations/applications/deployment/migrations/data-access/prepare-records.ts --verify-only
   ```

## 从独立 PostgreSQL 分析库导入历史数据

历史部署若使用独立分析库，须在新版宿主首次启动前，从仓库根目录运行[离线导入工具](../../../../business/tests/support/data-platform/import-data-platform.ts)。工具只支持 PostgreSQL 到 PostgreSQL，允许跨实例、跨数据库或同库不同 schema。已有共享会话表 `ss_*` 和对象存储正文保留原位。未启用过独立分析库的环境可直接由新版宿主初始化。

1. **停写并备份。** 停止旧版和新版所有宿主、扫描器、定时任务和自动重启，等待旧维护租约过期。备份主库、旧分析库、对象存储配置和旧版制品并演练恢复。由 DBA 切断旧库所有写入口，保留只读访问。若旧库与主库共用同一个数据库，只限制旧分析 schema 的写入。导入工具会检查目标宿主锁、旧租约和两次源数据摘要，这些检查无法代替停写。
2. **核对来源。** 源账号只需旧库的 `CONNECT`、旧 schema 的 `USAGE` 及分析表的完整 `SELECT`，不应授予写权限。要求源 `schema_meta` 中 `data-platform-server` 的兼容代为 9，且 `schema_migrations` 已记录 10 至 16 的全部迁移。更早的库先恢复到隔离副本，按原独立分析库安装流程把副本升级到上述版本，再将副本设为只读。保留原库供回滚。
3. **核对目标。** 使用新版普通业务账号和主写地址。如需合并旧插件角色，先完成上文的单账号迁移。工具在一个事务内创建或校验 `data_platform_shared`，要求已有 schema 归当前登录账号且标记为 `icode-plugin:data-platform-server`。已有共享会话数据可保留，目标分析表须为空。预留源、目标各一个直连会话，以及全表排序临时空间、目标表索引和 WAL 空间。
4. **导入并复核。** 用受控凭据管理注入 `ICODE_ANALYTICS_SOURCE_PG_URL` 和 `ICODE_PG_URL`，分别指定只读源和业务主库。源 schema 默认为 `public`，其他值通过 `ICODE_ANALYTICS_SOURCE_SCHEMA` 显式指定。连接串不作为命令参数。用已安装依赖的目标版本源码运行下列命令，保存输出后，在仍停写时再运行一次。

   ```bash
   node --import tsx business/tests/support/data-platform/import-data-platform.ts
   ```

   首次成功输出 `imported`、各表行数、失效快照数和 SHA-256 摘要。工具仅在导入事务内关闭语句超时及事务空闲超时，锁等待上限为 5 秒。大库需预留全表排序空间和停机窗口，并核查代理或托管端的连接时限。工具按表分批复制全部租户的分析数据，复核源数据和目标实际内容，成功后在主库写入 `analytics_history_import` 回执。再次执行仅当数据与回执一致时返回 `verified`。无回执的非空目标或数据不一致均拒绝导入，禁止删表强行重试。若连接在提交时中断，保持停写并重新执行以确认结果。
5. **切换和验收。** 移除导入工具的临时源凭据及旧分析连接配置，用主库启动新版宿主。保留原宿主目录时会恢复原插件版本，必须通过发布流程升级数据平台服务插件，并核对实际插件版本及制品摘要。确认数据平台快照中分析状态为 `configured`，历史会话数与预期一致后再恢复写入。核对共享会话、历史检索、清单与对象读取、统计及扫描器。旧维护租约不迁移。证据行写入主库后 PostgreSQL 会重新分配 `xmin`，旧事务快照即使在同一实例也无法证明新行已被读取。工具保留采纳证据及历史判定，只将目标 `attribution_runs.evidence_snapshot` 置空。上线后扫描器会重新核验未覆盖证据，留意扫描积压和上游访问量。

若需回滚，先停止新版和所有写入，保全切换后新增数据。按备份恢复主库、旧制品和旧配置，确认只有旧版能写后再由 DBA 恢复原分析库写权限。导入工具不会回写源库，切换后新增数据需单独核对和处理。

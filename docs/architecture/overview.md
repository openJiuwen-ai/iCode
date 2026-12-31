# iCode Teams 当前软件架构

本文描述当前实现的组件、合同与责任边界。产品领域不直接等同于代码目录、进程或发布单元，产品目标也不代表已实现能力。

当前 Native／H5／MiniApp 合同不支持直接加载 DSH 插件包。扩展准入与宿主能力见[业务插件规范](../../framework/docs/business-plugin.md)。

## 源码与责任边界

本仓源码按六个一级责任目录组织边界检查，另在 `packages/` 维护对外插件契约与构建检查包；目录不构成新的进程或发布单元：

| 目录 | 当前职责 |
| --- | --- |
| `business/` | 平台基础插件（`foundation/`：账号、认证、团队、项目管理、Agent 管理/执行/Hook、代码平台接入、客户端配置）、留在本仓的领域插件与适配器（`domain/`） |
| `packages/` | 对外发布的 `@icode-teams/plugin-sdk`（仅承载宿主/UI/基础层公开平台契约）与 `@icode-teams/plugin-cli`（独立插件构建、检查与签名 CLI）；不对外发布的主仓领域内部共享包 `packages/internal-*`（受 `engineering/architecture/internal-packages-policy.json` 消费白名单约束） |
| `framework/` | 客户端应用层、通用安装与升级能力、Core／Daemon／Gateway／UI／CLI，服务端 business-host 及公开运行合同 |
| `operations/` | 设备与应用管理、部署目标与准入、集群编排、服务端安装执行；调用客户端公开能力 |
| `observability/` | Telemetry、Trace、诊断及其适配实现 |
| `engineering/` | 开发工具、测试设施、架构检查、CI、出包与发布 |
| `console/` | Control 的管理接入、导航、前后端装配与组合状态提交 |

独立扩展仓中的业务插件通过 `@icode-teams/plugin-sdk` 与多 Feed 机制独立演进和发布，其详细设计与运维文档随代码归属扩展仓，本仓仅保留跨仓公开契约、适配入口与文档索引；主仓构建目标以[主仓插件清单](../../engineering/release/build/plugin-targets.json)为准。

每个一级目录的 `tests/` 按 `unit`（单元测试）、`integration`（集成测试）、`system`（主仓系统测试）及对象或场景组织；端到端业务测试 `e2e` 由对应扩展仓维护；专用辅助代码随所属范围，跨范围公共测试设施归 `engineering/testing/`。已有独立包保留包内测试和独立构建边界。根 npm 工程仍统一编排构建与测试。

客户端 CLI 位于 `framework/client/cli/`，保留独立发布身份和用户命令入口。客户端首页、业务导航与现有页面交互由 `framework/client/ui/` 装配；具体业务、运维和观测能力由相应范围提供。Control 产品名、公开 API、安装布局及发布组件身份不随源码目录改变。

## 依赖与状态

业务插件经公开合同使用宿主能力，不导入宿主内部实现；基础业务插件不依赖领域业务插件。框架核心经运行合同调用运维与观测能力，具名启动入口负责组合实现。运维消费工程发布目录及制品，维测记录运行证据；管理控制台组合各范围的公开能力，不成为第二份业务或发布事实来源。源码依赖由[架构边界用例](../../engineering/tests/unit/architecture/architecture-boundaries.test.ts)看护。

项目成员 CLI 通过具名公开合同调用会话与启动能力，业务授权仍由服务端判定。具名消费者的许可不扩展到相邻文件或整个业务目录。

[公共边界登记](../../engineering/architecture/public-boundaries.json)聚焦受控能力实现与具名装配入口（`implementation`）、其所实现的公共合同（可选 `implements`）以及直接源码消费者（`consumers`）。纯公共合同（`contracts/`、`*-contracts/`、`contract.ts` 等）由[源码边界检查](../../engineering/architecture/source-boundaries.ts)自动发现并按跨责任域方向规则看护，不在登记表中维护逐文件消费方快照。宿主安装装配只允许具名产品入口，发布写入与下载签名保留工程所有权。登记不授予整目录实现访问许可；受控实现新增、删除或移动消费者时同步审查登记。内部协作和真实启动装配按具体职责判断，不要求所有调用都新增接口。

架构保护覆盖浏览器打包、无 Node 类型公共合同、进程隔离、职责规则及包含类型依赖的模块环。静态检查不能证明动态调用、提交顺序或恢复行为，这些由真实消费者和故障用例验证。

[源码边界检查](../../engineering/architecture/source-boundaries.ts)与 fallback 扫描自动发现六个责任目录的源码；`source-path-map.json` 只保留迁移映射，不决定新增源码是否受检。具体规则与正反样例由[架构边界用例](../../engineering/tests/unit/architecture/architecture-boundaries.test.ts)维护。

客户端应用能力集中在 `framework/client/`：`application` 持有安装绑定、环境投影与启动协调，`installation` 持有安装、卸载、系统服务与管理命令，`plugins` 持有 Native／H5／MiniApp 的安装库存、制品校验和运行宿主，`updates` 持有本地升级、切换、回滚与恢复。Core、Daemon、Gateway、CLI 的入口组合这些能力；宿主按注入的安装合同访问唯一库存对象。Daemon 保持进程监督、管理锁、进程身份核验与关闭顺序，升级执行器通过公开接缝调用监督者。

`integrations/control` 承接设备登记、心跳、Desired／Actual 和远程指令，将 Control 冻结计划及隔离策略转换为本地能力调用。安装器、插件安装和本地升级模块不依赖运维协议。`operations` 维护部署策略、目标选择和编排；共享组件、安装及操作结果合同位于 `framework/shared`，Control 特有的计划与回执保留在运维合同。服务端的库存、安装证明与快照写入仍由运维库存对象持有，Service 宿主只消费安装能力合同。宿主保留激活、排空、失败清理及原提交窗口；写入成功后才采纳运行状态，不增加第二份库存或状态写者。

普通客户端推送由 Daemon 中的 Control 适配器持有目标、最新排队目标和结果发件箱；Core 只代理展示及重启请求。独立 Installer 程序是安装事务的唯一写者，负责准备、停止服务、整体切换状态目录、验证、提交和恢复，平台与业务组件使用同一流程。执行前固定安装器字节和 Node 到安装根的 `installation/executors`，操作系统一次性任务承载执行，更新或停止 Daemon 不终止事务。Runner 只按持久记录恢复同一执行器。已准备目标仍须在真正执行前获得绑定设备／目标／revision 的短期授权；撤回或离线时继续使用当前版本。完整覆盖安装在取得本机所有权后可接管旧工作状态，保留身份和数据，成功验证后仅结清服务端预先捕获的本设备旧任务，迟到回执不能取消新推送。

浏览器跨插件状态使用 UI API 8 的命名空间、版本、只读订阅及 Owner 动作合同。全局工具经通用 `global-tool` 槽位挂载一次，宿主仅管理布局、响应式侧栏和清理；`teams-assistant` 业务插件通过显式可选的公开状态引用与区域组合处理入口、会话和记录。可选提供方缺失或版本不兼容时保持不可用，不能绕过必需依赖、权限或业务 Owner。UI 框架复用每个 bundle 的 Cordis fiber 持有发布租约和依赖失效，统一协调导航准备、dirty guard、提交与取消；它不保存团队/项目业务值或解释业务路由参数。account-access 提供真实非敏感请求身份，team-groups 唯一维护当前团队，project-management 提供经归属/权限核验的完整工作范围。项目协作消费这一完整范围；URL 是显式输入，页面切换不构成清空选择。任务与节点保持工作区局部状态，原有 iCode 作业回执和会话继续绑定原身份、scope 与 cwd。

项目范围须在重新聚焦和运行期间重新核验版本与访问权，不能用团队目录未变化代替项目授权核验；授权变化或核验失败时撤销旧范围。具体刷新与释放机制见[项目选择提供方](../../business/foundation/project-management/src/client/ui/selection-provider.ts)。

账号、客户端环境配置等业务由 `business/foundation` 插件维护。配置保存只写插件自己的版本化文件，运行期间不应用。手动启动／重启时，客户端应用层确认安装进程已停止，通过专用校验宿主启动配置插件及其声明的依赖，调用公开启动协议验证账号状态，再提交安装环境投影。系统服务启动与管理命令共享同一流程。启动宿主不加载无关插件，不解码账号私有会话文件；Gateway 只提供当前运行信息，页面结合插件保存值计算待重启状态。环境历史由各状态所有者声明文件及空闲准入，应用层协调原有可恢复提交。

Service 依赖初始化由宿主按完整制品声明装配，只在启动及候选激活期向明确动作开放组件身份通道，不携带用户凭据或管理员身份。基础团队插件维护通用资源引用与生命周期栅栏，项目插件提交自身关联及业务 Owner 事实；框架不解释团队、项目或成员业务 ID，插件数据库隔离保持。未声明消费者、未完成初始化及失效引用明确拒绝，不作零引用处理。合同见[Service 依赖初始化](../../framework/docs/business-plugin.md#service-依赖初始化)与 [`team-groups/src/contract.ts`](../../business/foundation/team-groups/src/contract.ts)。

最小观测接口归框架公开合同，观测实现归维测；Core、Service 与 UI 的启动入口负责显式装配。通用运行工具和业务插件不直接依赖观测实现。

插件隔离机制负责启动、调用、超时、退出与清理，维测适配负责证据编码、存储与上下文传播。Worker 边界不传递函数，观测生命周期随所属资源释放。

浏览器观测由框架公开合同接入，UI 根装配适配器，页面通过注入能力发起受观测请求。Manifest 声明所需 UI API，宿主在加载前拒绝未知或不兼容版本；缺少装配时显式失败，不创建第二份 SDK 或降级为普通请求。当前接口见[UI 合同](../../framework/client/ui/src/contracts/ui.ts)，传播与证据要求见[框架观测入口](../../engineering/docs/testing-gates.md#框架-trace-看护合同)。

业务插件的配置值使用框架 `configuration.ts`，运维继续维护配置版本、期望值和回执。框架依赖检查只接收标识、版本及可选健康状态，保持缺失、重复、不兼容及非正常健康状态的拒绝规则，不取得运维完整组件状态。设备与应用管理取得组合层提供的必要群组投影，不导入业务实现；业务群组与设备在线统计由 Control 显式组合。维测接收鉴权后的必要记录身份及 `ReleaseEvidenceQuery`，不反向取得设备或部署状态模型。

页面贡献声明、框架扩展说明及安装状态分别维护；插件运行 Manifest 不依赖安装库存或首次安装策略。首次安装策略与发布组件分类归工程交付合同，安装规划结合目标环境消费发布者的声明。发布批次验证与目录提交由工程维护，调用者持有发布锁，目录原子提交后才对外可见。

## 运行与发布

部署目标与客户端重装的依赖求解复用框架共享的 `dependencies/release-planner.ts`。运维部署层的 `contracts/deployment-policy.ts` 维护环境用途、通道准入及候选要求，`src/runtime/client-installation-selection.ts` 根据这些策略选择首次安装和重装的精确版本组合。框架安装器消费冻结计划，负责制品、兼容性、本机绑定及事务校验，不决定环境用途、通道资格或最新版本；既有 `profile=test/prod` 仅作为安装身份命名空间，保持原安装绑定及计划格式。工程的发布合同提供唯一的组件分类、客户端文件布局、版本比较、发布依赖声明和目录渠道校验；发布最终集合的依赖核验由工程公开的 `validation/release-set.ts` 提供。运维复用这些规则而不复制实现，框架复用必要的制品格式与兼容性校验。工程的发布依赖求解仍用于出包与发布，不成为部署目标选择器。

版本比较统一由工程的 [`compareReleaseVersions`](../../engineering/release/contracts/release-versions.ts) 维护，Control React 页面消费同一合同，避免页面排序与部署选版采用不同规则。

安装候选通过工程的 `assemble-bootstrap.ts` 读取精确 BOM 与组件制品，验证版本、文件归属及编码后写入候选 app 布局。这是正式制品的安装消费入口；安装侧必须保留这些校验。桌面启动器通过框架 CLI 的 `installed-management.ts` 执行已选安装的管理命令，不自行装配 CLI registry。Service 与服务端安装器共用 `framework/shared/database-contracts/pg-url.ts` 的 PostgreSQL 地址合同，驱动连接和数据库生命周期留在 Service 适配器。

独立的遥测、操作证据、问题及功能分析 HTTP 查询由维测的 `diagnostics/src/routes/queries.ts` 维护；Control 注入授权、可见设备身份与已提交的观测记录。发布变更集与证据的组合由 `console/src/routes/release-evidence.ts` 完成。设备撤销和卸载由设备路由维护，以上路由仍由 Control 在既有队列中装配，不新增状态写者或提交队列。

发布撤回与 npm 制品下载由工程的 `release/src/routes/publication.ts` 接入，Control 只装配管理授权及目录缓存失效通知。撤回核对精确版本与 catalog revision，仍通过工程发布目录的原提交点生效，不进入 Control 状态保存，也不取消已有部署。工程的 `artifact-delivery.ts` 持有归档路径和下载签名密钥，维护制品复制、摘要核对与归档提交；运维目录只取得 `ArtifactDelivery` 合同中的交付能力及必要的配置结果，保留部署准入、Manifest 验证和安装规划。撤回后原制品保持可供恢复使用，下载仍验证签名和不可变摘要。

工程发布与插件市场通过共享 HTTP 模块向指定 Registry 提交标准 npm 包。工程发布先验证独占写入契约，提交后回读精确版本并比对 SHA-512。镜像同步保留上游版本元数据，遇到版本冲突时单独核对已存摘要。Registry 请求拒绝跳转，生产归档不携带 Registry 令牌。元数据和精确包按目标及身份隔离缓存，每次在线复验，Control 限额读取不落缓存。Go 工具链按固定 SHA-256 验证，离线出包前需将校验过的压缩包以摘要为文件名放入 `ICODE_GO_TOOLCHAIN_CACHE` 指定的目录。

H5／MiniApp 的下载、安装、更新、启停和 `extensions/inventory.json` 提交由客户端 `plugins` 的 `CustomExtensionManager` 维护，宿主通过 `CustomExtensionInstallation` 合同调用。声明与资源路径校验使用框架的共同扩展合同，框架 `CustomExtensionHost` 保留页面生命周期、Native 运行投影、资源响应与 Bridge 校验。Native 投影继续消费 BundleHost 的唯一安装库存，不写入 H5／MiniApp 库存文件。每个扩展的修改队列和全库存的持久化队列仍在原提交顺序中协作，rename 成功后才发布内存状态；读取或解析整个库存失败仍中止恢复，单条损坏记录仅按已有登记场景隔离并报告。

客户端账号状态查询、市场凭据保护、身份变化广播与远端委托能力由基础平台插件在 `manifest.json` 中通过 `hostOnlyActions`、`remoteDelegatedActions`、`hostIdentity`、`remoteDelegation` 自声明，Core 由 [host-identity.ts](../../framework/client/core/src/host-identity.ts) 严格按已验证的官方平台清单发现并消费，缺失、重复或越权声明均 fail-closed 拒绝。通用请求层在调用前执行授权检查，仅在插件调用成功后触发缓存失效与 `x-icode-identity-changed` 通知；失败调用不触发身份变化通知，现有 403 响应及插件使用范围校验保持。

管理身份路由只维护管理用户、会话和自动化凭据。设备注册和注册重放由设备管理的 `registration.ts` 处理；账号设备登记、凭据索引更新及重新绑定由 `account-device-commands.ts` 维护。账号声明由账号业务接入核验，群组投影消费调用方已验证的账号目录合同。Teams 用户账号删除功能及其客户端、Control 和 Service 专属调用链已移除；退出登录只使会话失效，账号入库和人工清理另案处理。Control 的 `account-devices.ts` 显式组合设备登记和绑定步骤，并继续在原 `withStore()` 队列中调用同一 `save()`；保存失败恢复原快照和凭据索引，不新增设备库存或跨进程事务。已撤销设备仅可凭有效设备凭据和新鲜账号声明恢复绑定，其他设备 API 仍受撤销限制。

Control 管理页由 [`console/src/ui/pages/`](../../console/src/ui/pages) 下的 React 页面实现，Console 统一装配导航、登录、请求和主题。部署、远程操作、观测查询及发布撤回的领域合同分别由运维、维测和工程维护；页面消费公开能力，不复制领域状态或规则。

部署 HTTP 路由消费 `AdminDeploymentService` 公开合同。概览、详情和告警查询由已有管理服务在原 Control 队列内读取，路由只负责鉴权及 HTTP 参数校验，不取得部署、预览和设备的完整状态布局。配置修改由运维 `updateRuntimeConfig()` 集中递增版本、更新期望值、应用服务端配置并保存；console 原 `locked()` 持有整个过程的队列，并负责保存失败后的本地恢复，命令不再次进入队列。维测查询消费者使用 `ObservationRecordReader` 只读记录合同，接入事件使用框架公开 `ObserveService`；真实启动装配和职责内部的类型推导继续保留。

Daemon 的 `platform.json`、`recovery-operations.json` 解码、校验和串行提交由客户端 `updates/daemon-management.ts` 实现。该模块维护唯一的恢复操作结果记录，先保存结果未知的意图，再调用监督者执行，提交结果后才允许发送回执；重启后不重复执行已有记录。精确 Core 选版恢复、Daemon 交接选版及启动时的激活恢复规则也归客户端升级能力，复用原有切换接缝。Daemon 保留组合状态协调、管理锁、进程身份核验、监督、重启及关闭顺序，不增加监督者或安装状态写者。

救援证据由维测维护，使用设备身份和进程状态的必要输入。证据存储与操作意图、结果持久化相互独立；观测失败不能成为业务成功的依据，也不阻断权威管理结果提交。采集和恢复边界见[客户端可诊断性](../zh/explanation/trust-boundaries.md)。

```mermaid
flowchart LR
    UI["Client UI / CLI"] --> Gateway --> Core
    Daemon -->|监督与重启| Core
    Core --> CP["客户端插件"]
    Core <-->|心跳与状态| Control
    Control -->|下发升级目标| Daemon
    Control --> Service --> SP["服务端插件"]
    SP -->|宿主数据库接口| DB[(PostgreSQL)]
```

Control 与 Service 仍是独立进程；客户端 Core、Daemon、Gateway、UI 和 CLI 保持现有发布单元。客户端与服务端插件可独立出包、版本化和回滚，发布时由现有变更集冻结组合。Control 保存发布控制状态并下发目标，Service 不决定发布策略。客户端离线不阻塞发布任务，重新上线后按 Desired 状态收敛。详细流程见[业务变更端到端发布](../../operations/applications/deployment/docs/offline-enterprise-deployment.md)与[客户端安装与升级](../../framework/client/docs/client-installation.md)。

插件 UI 使用[公开 UI 合同](../../framework/client/ui/src/contracts/ui.ts)，宿主提供[设计系统](../../framework/client/ui/src/design-system.ts)。插件不能导入宿主 UI 内部实现或注入全局样式。正式目录、依赖方向、Manifest、UI API 或发布边界改变时，应同步更新对应实现、架构看护和本页。

## 保证与限制

当前文件状态提交和恢复按单实例、单写者设计。进程重启和明确写盘失败的恢复不等于断电后最后响应的持久性；不提供多写者协调、服务端高可用或通用分布式事务。Worker 是故障隔离边界，不是恶意代码权限沙箱；内核 I/O 卡死或没有终止权限不能由等待超时推断为已清理。

可选观测的丢弃和截止只适用于[已授权范围](../../engineering/docs/fallback-policy.md)，不能用于操作意图、幂等和结果提交等权威事实。容量结论须按[验收标准](../../engineering/docs/testing-gates.md#容量与性能验收标准)引用对应 PR/CI 的实际测量；有限测量窗口不能证明真实千设备安装、长期容量上限或完整物理 I/O。

本机 Agent 执行通过 Personal Space 的正式「Agent 会话」页面槽位接入。管理层核对实例，execution 协调各运行时 adapter，各 adapter 独立持有原生协议与自有进程；会话记录仍由工具保存。详见[原生 Agent 会话](../../business/foundation/agent-execution)。

单仓协作启动复用管理、execution、资源与 adapter 的原职责。execution 的本地启动回执只保存准备、原生请求核对和材料交接事实，按认证主体及服务 origin 隔离；业务对象、状态与成果关联继续由所属业务写入。项目和资源准备是按作业选用的具名宿主派发端口，避免默认执行能力与业务外壳/资源应用的静态依赖环。调用者与动作限制见[宿主派发](../../framework/docs/business-plugin.md#具名的本地启动准备端口)；派发不替代用户、项目或资源授权，也不成为业务状态写入口。

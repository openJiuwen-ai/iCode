# 业务插件约束

业务插件是 Teams 内部领域模块，按独立业务职责、生命周期或可测试合同拆分。`business/foundation/` 与 `business/domain/` 由仓内构建器标记为 Teams 插件；标准第三方 npm 包由发布者声明 `sourceKind: "third-party"` 并按[插件市场规范](../../operations/applications/docs/npm-plugin-market.md)分发（统一三方开发契约与本地合规工具见 [`@icode-teams/plugin-sdk`](../sdk/README.md)）。当前插件合同不支持直接加载 DSH 插件包。

## 标准结构

一插件一平铺目录，按需包含客户端、服务端或两端实现，不创建空目录、不嵌套独立插件：

```text
business/domain/<plugin-id>/   # foundation/ 同构
├── manifest.json              # 根级源声明 { id, client?, service? }
├── pack.ts                    # 导出 (version, outputFile) => Promise<unknown>
├── src/
│   ├── client/index.ts        # 按需：客户端入口（含 ui/）
│   ├── service/index.ts       # 按需：服务端入口
│   ├── contract.ts            # 按需：公开请求/响应/事件/错误与运行时校验
│   └── shared/                # 按需：本插件两端共用代码
└── docs/                      # 按需
```

本地构建与热载命令：

```sh
npm run package -- --plugin business/domain/<plugin-id>/pack.ts --export packClient --version 1.0.0 --out .demo-data/owner/artifact.json
npm run dev:plugin -- --plugin business/domain/<plugin-id>/pack.ts --export packClient --once
npm run publish:release -- --assemble-only 1.0.0 .demo-data/owner/artifact.json <component-id>
```

## 文件与运行时边界

- **Manifest**：字段定义见 [`declarations.ts`](../shared/plugin-contracts/declarations.ts)，校验见 [`bundle-host.ts`](../client/plugins/src/bundle-host.ts)。`version` 须与 Business/UI 导出一致；`hostApi`（客户端 `2`–`6`，服务端 `server-v2`/`v3`/`v4`）与 `uiApi`（`2`–`11`）必须如实声明，旧宿主明确拒绝不支持的 API；跨插件调用须声明 `pluginScope` 与 `dependencies`（范围同时含下界与下一主版本上界，跨端须显式 `host: "service"`）。
- **客户端安装平台**：`clientInstall` 保留 `default` 和 `capabilities`。省略 `platforms` 时跟随宿主支持范围，发布时保留缺省状态。仅在确有限制时列出允许的系统与架构组合，例如 `"platforms": ["win32-x64"]`。列表必须非空、无重复且目标已受宿主支持。原生制品的 `runtimePlatform` 仍须单独匹配。
- **`contract.ts`**：只放协议类型与运行时校验，不导入 UI、存储、网络或插件实现；跨插件只引用平台插件公开 contract，不从 `protocol` 导入身份/群组类型。
- **运行端入口**：通过 `ctx.provide()` 暴露 Service，资源（监听器、定时器、子进程）通过 `ctx.effect()` 注册并在卸载时按 LIFO 串行清理；日志只用 `ctx.logger(...)`（禁止 `console` / `stdout`），观测只用 `ctx.observe`（禁止自建 Exporter）。
- **启动失败隔离**：客户端插件源清单须显式声明 `startup: "optional"`，单插件初始化失败不阻塞 Core 其余能力；但清单/制品损坏或插件自有持久状态损坏必须抛出顶层错误码 `PLUGIN_STATE_INVALID`（`pluginStateError()`）中止启动，不得吞错。
- **Worker 与存储**：每个客户端与服务端插件运行在独立 Worker 中（故障隔离，非恶意代码沙箱）；服务端插件持久化走[Worker 宿主数据库协议](../shared/plugin-contracts/server-service.ts)与[宿主对象存储合同](../shared/plugin-contracts/server-service.ts)（配置见[业务部署对象存储章节](../../operations/applications/deployment/docs/offline-enterprise-deployment.md)，契约见 [`server-service.ts`](../shared/plugin-contracts/server-service.ts)），严禁直连 `pg`。
- **对象存储部署**：社区版支持本地文件系统（`fs`）和公有云 OBS（`huawei-obs`）。OBS 的 `endpoint` 填写区域地址，例如 `https://obs.cn-north-9.myhuaweicloud.com`，桶名单独填写。省略 `pathStyle` 或设为 `false`。配置不符合要求时宿主会拒绝加载。详见[部署配置类型](../shared/plugin-contracts/object-storage-deployment.ts)。
- **按需懒启动、空闲回收与统一调度**：客户端插件默认 `activation: "on-demand"`（仅 `account-access` 等确需常驻插件显式声明 `eager`），休眠态由 Core 从持久化清单直接提供 UI 贡献、静态前端模块与 CLI 目录，调用时经单飞锁按依赖拓扑唤醒，空闲且无活跃请求/租约/繁忙锁时优雅回收；定时任务统一走 Core 主线程 `schedules`（支持 manifest 静态声明与 `ClientPluginConfig.schedules` 动态持久化注册），不在 Worker 内常驻自建定时器。
- **用户身份与管理投影**：服务端业务入口 `POST /business/<componentId>/call` 由 `ICODE_BUSINESS_AUTHORIZER` 校验凭据并向插件注入可信 `{ subject }`，不得从 input 或请求头信任用户身份；`managementSnapshot()` 仅作只读管理投影，严禁包含密钥或业务私密正文。企业登录与外部凭证中心分别归 `account-access` 与 `auth-management`（见[鉴权接口规范](../../business/foundation/account-access)）。
- **结果未知命令的身份绑定**：需显式重试的写操作通过 `POST /api/bundles/<id>/call-bound` 与 `x-icode-expected-identity` 头绑定 `{ contractVersion: 1, subject, serviceBindingId }`，防止跨账号/跨环境误重放。
- **受管后台依赖调用**：`ClientPluginConfig.dependencies.call(pluginId, input, { timeoutMs, signal })` 允许 `call` 返回后的受管后台流程继续依赖调用；不传按宿主默认 30s，`timeoutMs` 须为 1–600000ms，`signal` 通过取消协议传播到宿主调用。长任务必须用 Service `isBusy()` 或租约防止空闲回收，卸载清理仍交给 Fiber/effect。
- **浏览器字节上传**：`POST /api/bundles/<id>/upload` 只接受 `application/octet-stream` 正文，调用参数经 `x-icode-upload-command`（base64url JSON，不得含 `filePath`，暂存路径由 Core 注入）传入；该路由**不支持** `call-bound` 身份绑定与 `browser-location`，需要身份绑定的写操作走 `/call-bound`。

## Trace 看护

每条主业务操作必须能仅凭服务端 Trace 判断执行对象、关键步骤、最终结果与首个失败点（字段与隐私限制见[客户端可诊断性规范](../../docs/zh/explanation/trust-boundaries.md)）：

```ts
return ctx.observe.run('work.create', { componentId: 'teams-workbench', version, workId }, async operation => {
  operation.event('work.context-resolved', { sourceCount })
  const result = await createWork()
  operation.result({ outcome: 'created', workId: result.id })
  return result
})
```

- 名称用稳定低基数 `domain.action`，动态值放属性；禁止记录 Token、Secret、Prompt、源码与完整请求/响应正文。

## 插件能力与跨插件调用

| 需求 | 使用方式 |
| --- | --- |
| 暴露插件 Service | `ctx.provide(componentId, service)`（同 Worker 内由宿主读取，不做跨插件直接注入） |
| 跨插件调用与返回值 | 受管 `callPlugin` / `dependencies.call` / `dispatch.call` |
| 随插件卸载的资源 | `ctx.effect()`（`DisposableScope` 严格 LIFO 串行清理并聚合异常） |

- **受管 `callPlugin`**：同宿主调用经宿主检查依赖范围、目标版本与 `pluginScope`（平台只调平台，业务可调平台及同范围；跨业务须目标声明 `peerActions` 且调用方声明 `actions` 子集，拒绝通配符）。调用方必须 `await`，不得保存回调供后台使用；跨插件调用不得绕过宿主直接读取其他插件 Service。
- **宿主派发（`hostDispatch`）**：异步 hook 由请求方声明 `hostDispatch: true`、被请求方声明精确 `dispatchActions`（拒绝通配符），仅随 Native API 5 注入 `config.dispatch.call(...)`；同步 hook 由 CLI 转发本地 Core 校验摘要并执行，Core 不可用时显式失败，不离线本地执行。
- **UI 贡献发现**通过 UI API 9 的 `uiExtensions.contributes` / `discovers` 声明具名贡献点。只读外部记录提供方按 `external-records-v1` 声明能力及允许派发的动作。企业连接宿主负责发现、展示与账号切换隔离，任务插件负责关联资料；厂商字段和查询逻辑留在提供方。[第三方 SDK 接入与合规检查](../sdk/README.md)
- **CLI 作用域**由声明了 `cliScopeResolver` 的插件按原会话解析。带 CLI 能力的业务会话在启动时生成 `ICODE_PLUGIN_CLI_BINDING`，CLI 将绑定交给 Core 解析原会话作用域。会话恢复沿用原调用身份。`default-context` 提供已安装的业务命令和可覆盖的默认参数，服务端校验目标权限。`restricted` 按原作用域过滤命令和动作。业务会话不因此取得客户端安装管理能力。[公开作用域合同](../shared/plugin-contracts/cli-contribution.ts)

### 业务 CLI 与 UI 共用用例

插件在打包时通过 `manifest.cliCommands` 提供命令。CLI 适配只负责参数、文件输入、调用上下文和结果展示，转换为 UI 使用的同一业务命令并进入 Owner 的公开用例；权限、版本校验、状态变化和外部副作用只在业务层实现。纯参数校验使用公开 `framework/shared/cli/cli.ts` 的 `checkedCliValues`，业务不导入宿主内部 `plugin-validation` 实现。贡献 CLI 不等于插件调用 CLI，无反向调用时不新增 `client-cli` 或 `core.local_api` 依赖。

默认人工输出由 `PluginCliOutput` 声明；`--json` 返回结构化结果，显式 `--fields` 只裁剪选定结果字段。`output.actions` 按已文档化的 `--kind` 选择展示（只允许一层），受限会话同步过滤不可用 action 的展示声明。`metadata` 从结果 `value` 读取分页、匹配数量、版本、未完成状态等附加字段，避免表格掩盖结果不完整或名称歧义。声明 `input` 的命令自动支持 `--input-file <path|->`，不得同时提供两种输入；声明 `resolvePath: 'cwd'` 的单值或 `repeatable: true` 路径参数统一按调用方当前工作目录解析；声明 `secret: true` 的凭据参数禁止明文传参，仅允许 `--<name>-env <ENV_VAR>`。

新增入口应验证实际打包产物的命令清单、作用域与 Owner 调用，不只测试元数据常量。新命令不自动获得现有 Agent 会话的授权；Core `/api/cli/execute` 仅在业务返回 `status === 'ok'` 时触发账号身份变更通知（`accountAccess.didCall`）。共享输出合同的变更由 Core 与 CLI 同步实现并随消费插件协调交付，不引入旧合同兼容分支。

### 具名的本地启动准备端口

为避免 `agent-execution` 反向依赖 `project-management` / `agent-resources` 成环，执行协调器通过 Native API 5 宿主派发调用具名只读准备端口（`launch.authority` / `launch.project` / `launch.directory-resolve` / `launch.directory-verify`、`skill.prepare`）。提供方须校验 `caller.componentId === 'agent-execution'`，端口不得回调发起方或开放普通写权限。

## 调用超时与 Worker 恢复

客户端 Core 对普通插件调用默认等待 **30 秒**。这个时限来自宿主检测插件健康状态的需要。插件在期限内没有响应时，Core 结束本次等待，再用独立探针检查 Worker 的消息循环能否响应。

对于可能耗时的 UI 操作，插件应在完成必要校验、确认可以接单后，先向页面返回受理回执，再通过宿主支持的后台通道异步执行。页面凭回执查询最终结果。整个任务可以超过 30 秒，执行中的每次依赖调用仍遵守各自的时限。

- **普通超时**：超期立即返回 `TimeoutError`，只结束调用方等待，不自动取消或重放；迟到结果丢弃（超时不代表事务回滚）。
- **存活探针与单次重建**：超时后宿主发送独立消息循环 ping 探针，连续两次无响应才终止 Worker（异步长任务不会误杀）。因存活检查失败终止、或专用宿主派发因超时/取消成功终止并完成收尾的 Worker，允许后续新请求按已安装版本**单次重建**（并发共享结果，不重放旧请求，受生命周期锁约束）；业务拒绝、状态损坏或终止/收尾失败不获得恢复资格。

## Service 依赖初始化

- 服务端插件可声明 `initializationActions` 仅在宿主启动或候选激活期接收依赖初始化，所有实际入向服务依赖须显式声明对应字段（无义务写 `[]`）。
- 提供方实现 `initializeDependencies`，接收方实现 `expectInitializers` 与 `initializeFromDependency`；初始化通道不含用户/管理凭据，共用宿主生命周期预算。
- 有活动消费者时，接收方禁止普通热替换，须由 Service 部署以 `activation: cold` 暂停并按依赖顺序冷启动完整组合后一次原子提交 `active.json`，失败恢复完整旧组合。

## UI API 2 的页面与编辑合同

公开合同见 [`ui-contributions.ts`](../client/ui/src/contracts/ui-contributions.ts) 与 [`ui.ts`](../client/ui/src/contracts/ui.ts)（支持 API 2–11，拒绝 API 1）：

- **视觉与样式**：插件仅使用宿主公开类名与设计 Token，可加局部样式但严禁覆盖 `:root` / `html` / `body` / `*`；仅经 Local API 调业务模块，不直接触碰文件、数据库或 Secret。
- **Slot 与页面**：支持 `page`（独立页或宿主页 `main`/`additional`）、`settings`、`card`（`home.activity`）、`startup`（唯一工作台前置页，如登录门）、`region`（API 6 子区域组合，含顶栏 `header.*`）、`global-tool`（API 8+ 侧栏工具）。
- **通知与草稿**：API 4 提供 `context.notifications`（`notify` / `attention` / `resolveAttention`）；每次挂载提供 `signal`、`setDirty`、`reportError`，插件须在未保存业务编辑时标记 dirty（搜索筛选不标），并在卸载时按 `signal` 清理全部监听与请求。
- **壳层事件通路**：统一经同源 `/api/client-events` WebSocket 接收只读失效通知，不回退逐页 SSE。

## UI API 5 的导航声明

[公共导航合同](../client/ui/src/contracts/navigation.ts)定义四个固定分组：`personal`、`team`、`custom`、`shared`。API 5+ 的独立 `page`（含 H5/MiniApp）可声明 `groupId`、`icon`、`order`、`when`（`groupId` 与 `hostPage` 互斥，省略默认 `custom`，非法值拒绝）；API 7 支持 `navigation: 'hidden'` 隐藏入口但保留路由。分组只决定导航位置，不授予业务权限。

## UI API 8 的状态与导航扩展

- **版本化状态**：[`ui-state.ts`](../client/ui/src/contracts/ui-state.ts) 定义 `UiStateRef<Value, Action>`，插件在 manifest 与 UI 模块一致声明 `uiExtensions`（`provides` / `consumes` / `navigation`）；消费者仅可 `read` / `subscribe` / `request`，不可代发；可选消费须显式标 `optional: true`。
- **事务导航与保留周期**：`config.navigation` 经 `resolveInputs` → `prepare` → dirty 确认后单事务提交；支持 `routeLifecycle: retained` 保留局部工作区状态，范围变化时必须卸载重挂，不得改绑旧请求。

## UI API 11 的文件预览

插件在 manifest 与 UI 模块声明 `uiApi: '11'` 后，页面和嵌套区域可从挂载上下文取得 [filePreview](../client/ui/src/contracts/ui.ts)。宿主负责阅读器、版本切换、重新授权读取、字节校验和资源回收。业务插件决定可见文件与顺序，并提供绑定身份和内容提供方认可的固定版本引用。

```ts
if (!context.filePreview) throw new Error('客户端未提供文件预览能力')
const item = { key: versionKey, name, label, componentId, reference, expected }
const handle = context.filePreview.open({
  requestIdentity,
  groups: [{ key: materialKey, initialKey: item.key, versions: [item] }],
  initialGroupKey: materialKey,
})
```

版本和分组键须稳定且唯一。直接文件通过 `expected` 提供 `sizeBytes`、`sha256`、`contentType`。间接引用首次读取后绑定回执，后续读取和下载核对同一指纹。业务范围变化或文件移除时调用 `handle.close()`，卸载由挂载信号清理。单独下载调用 `context.filePreview.download(item, requestIdentity)`。两者均经提供方既有 content 路由授权，不接收文件 URL、路径或自定义渲染器。

版本化附件和只读文件共用宿主的 [MarkdownReader](../client/ui/src/components/markdown-reader.tsx)。阅读器从同一份 Markdown 语法树渲染正文和分级目录，点击目录只滚动当前文档。默认忽略原始 HTML，链接按文字显示，图片仅允许通过格式、大小和像素校验的内嵌 PNG、JPEG 和 WebP。插件通过文件预览入口使用，无需自行解析 Markdown。

HTML 默认无脚本阅读，交互只在用户确认后使用受限 iframe。业务页含路由参数时从独立窗口运行。页面自身导航仍有外发风险，严格断网材料不得使用交互模式。

打开版本化附件、切换版本、重试、下载或启动交互时，按原端点和请求身份重新授权并校验内容。运行确认仅限当前身份和文件版本。切换账号、撤权或关闭时清空内容并销毁脚本框架。独立窗口必须完成握手后才能读取，URL 不承载业务数据或凭据。阅读器遥测不记录文件名、正文、摘要或交互输入。

交付时先升级宿主再启用依赖该接口的插件，回退顺序相反。需在安装态和开发态分别验证本机与远端绑定、内嵌与独立窗口。用真实协作材料核对多版本交接、注销清理、弹窗拦截和脚本隔离，覆盖 Windows 桌面与目标浏览器。

## UI API 12 的只读文件预览

插件声明 UI API 12 后，可以调用 `context.filePreview.openFiles({ name, layout, prefix, files })`。目录预览（`directory`）始终展示可折叠的文件树，默认打开第一项。独立文档预览（`document`）只接收一个文件，直接展示正文。每项提供 `path` 和 `read(signal)`，选中后才读取字节并复用公共预览。目录与文件合计最多 500 个节点，最多 12 层。可选的 `prefix` 只用于显示，宿主不从磁盘解析路径。

插件负责限定文件范围，固定请求身份并在每次读取时校验权限。切换选择、关闭弹窗或卸载会取消读取，业务范围变化时应调用返回句柄的 `close()`。此入口只在当前窗口阅读，不执行脚本，不提供下载或独立窗口。版本化附件仍使用 `open` 和固定版本引用。

## 最小验收

- Manifest、Host/UI API 与依赖声明校验通过；黄金路径与非法输入拒绝均通过且可定位。
- 插件可加载、调用、卸载无资源残留；有 UI 时验证 Slot 挂载、交互与清理；有状态迁移时验证升级、失败回滚与数据保留。
- 关键业务入口产出含组件、版本、动作与结果摘要的 Trace，不含敏感正文；失败路径首个错误可见。

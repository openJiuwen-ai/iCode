# Fallback 看护

默认禁止新增或扩大未经要求的 fallback。需求依据必须来自明确要求或实际用户／实际测试暴露的异常；先修根因，不为“可能会发生”建设替代路径。新增例外由用户／维护者确认，不能用自己新写的 mock 测试反向证明有需求。

PR #4 队列收尾、后台状态与版本未知的既有授权条件见下方“既有例外的授权边界”；整理文档不修改例外登记或指纹。

## 执行

```bash
npm run test:fallback
```

该命令运行登记范围的静态看护及行为回归；`npm test` 同样包含它们。直接扫描存量，不用数量预算，也不自动生成允许名单。

扫描范围由 `engineering/tests/unit/architecture/fallback-policy.test.ts` 定义：读取 `engineering/architecture/source-boundaries.ts` 的 `collectResponsibilitySources` 自动发现集——六个责任目录下的 JS/TS/JSX/TSX 源文件（排除 `tests|docs|node_modules|dist|coverage` 与 `.d.ts`），不再以 `source-path-map.json` 为输入；支持无插值 HTML 模板中的 script。该范围覆盖新增源码与其他脚本，动态生成代码仍需人工审查，不声明已全仓语义覆盖。

明确拦截：空 catch、catch 直接返回字面量／空对象／空数组／undefined、只输出 console 日志后吞错，以及已登记坏扩展隔离所用的受管报告回调。解析失败即失败。正常默认值、显式抛错、带明确错误条件的处理不机械判错；其条件是否合理仍须审查。

保留项在紧邻 handler 中标记 `fallback-reviewed: <id>`，并在 `engineering/architecture/fallback-exceptions.json` 中绑定文件、代码指纹、场景、理由与真实测试名称。未登记、复用 ID、缺证据、代码改变、失效测试引用和无引用记录均失败。引用存在只证明证据可定位，不证明测试充分或需求获批；相关测试仍须运行并审查。

不要通过换语法、改写成 helper、加一条日志或自动刷新指纹绕过规则。条件分支、动态调用和多个数据格式等语义 fallback 由[通用检查入口](../../.agents/skills/architecture-self-check/SKILL.md)结合相关代码补充核查。延续 PR4 的“自动硬检查 + 审查提示 + 行为验证”分工，不建立新规则平台。

## 存量处理边界

### 独立配置来源的部分读取

用户报告 Skill 目录触发 `Native configuration directory must be a real directory` 后，其他正常目录也无法显示，并明确要求按前述排查方案修改全部独立读取场景。实际目录、UTF-8、解析和缺失引用复现覆盖 iCode、OpenCode、Codex、DeepSeek Harness、Pi。读取请求不能自动修复用户文件、权限或目录归属；授权边界是保留健康来源并报告失败来源，不替换数据源、不改变原文件、不将异常当作不存在。

目录、文件、条目及可选详情分别隔离；Codex 原文读取不要求无关 MCP 字段通过写入校验，Pi 摘要用 `partial` / `failed` 标明读取缺口。非法目标正文、实例绑定、取消和超时仍明确失败；无法读取的高优先级 Hook 不启用其他 Hook 文件，损坏文件不生成 `newFile` 占位。写入的修订、内容、引用及路径保护保留，覆盖关系未知的 iCode 角色只读。诊断不复制配置正文或凭据。

回归位于 `business/tests/integration/agent-management/` 的 `icode-local-configuration.test.ts`、`opencode-configuration.test.ts`、`agent-native-files.test.ts`、`dsh-configuration.test.ts` 和 `pi-configuration.test.ts`，覆盖健康结果、诊断、修复恢复及拒绝不安全写入。此处记录本次明确授权的读取合同；不修改静态扫描或例外指纹规则。

同一授权涵盖公共编辑器的独立目录请求、逐字段错误显示、正文与可选启用信息隔离，以及安全可读损坏文件的原文修复。公共目录读取失败不能绕过应用归属或 CAS；重试保存结果只核对原操作，关联补记不重放已提交的原生写入。`unified-configuration.test.ts` 覆盖草稿保留、旧结果标记、详情切换、字段隔离、原文修复和两种恢复边界。

### iCode 配置解析与可选信息的可用性边界

用户明确要求“如果 python 方式失败了，就应该换成 Teams 读文件解析”，并在确认配置可用性方案后要求实施：优先显示已有配置，不因可选原生信息失败阻断安全修改。所选安装的 Python 进程不可用时，Teams 无法在配置请求中修复外部运行时。已核验实例与配置根后，仅原生解析运行时不可用、进程失败（含单次子进程超时）或协议无效触发本次操作剩余纯解析调用改用 Teams YAML 解析，并返回 `parser-unavailable`；不重放整个操作或任何写入。此边界也适用于保存前校验、默认模型设置和启动准备中的模型文件读取，原生加载／运行是否成功仍需各自验证。

取消、整次操作截止、实例身份变化、目录／文件访问错误、原生返回的单文件校验错误不触发切换；文件问题逐项报告。保存前仍执行本地内容校验、修订检查、路径限制、未知字段保留及托管字段保护；来源冲突和无法核验删除引用仍阻断相应修改。内置模板不可核验时仅显示用户文件，提示来源缺失并保守保护提示词，不猜测其他安装模板。已确认提交的写入不因后续回读或 Skill 的 Agent 关联信息失败而改报保存失败；返回保存结果和待复核提示，未知提交结果仍明确报错。

界面先读本地文件，再补充受支持版本的原生信息。补充失败不清空文件或草稿；同一界面原生请求串行，失败后 30 秒内不重复尝试，用户主动刷新可重新核验。原生解析结果不跨操作缓存，后台结果只适用于同一范围和修订，不能覆盖草稿。

回归：`business/tests/integration/agent-management/icode-model-editor.test.ts` 的 “Unavailable native parsing preserves reads and safe writes without bypassing invalid files or cancellation”、“Missing Python and runtime sources still expose selected user files without bypassing instance binding”、“Committed model saves keep their result without invoking optional native parsing again”、“Hook deletion and Skill writes survive unavailable unrelated Agent sources”；`icode-local-configuration-ui.test.ts` 的 “Local configuration appears before native enrichment and late results never overwrite a draft” 及 “Detail-only parser fallback remains visible and clears after a recovered read”。此处登记带诊断的语义例外，未放宽静态扫描和指纹规则。

文件正常缺失可按具体首次安装合同处理；损坏、不可读、非法指针与目录读取失败必须明确报告。请求失败不能冒充重启成功，JSON 解析失败不能转换为空内容后删除原始数据。关闭、候选失败与队列收尾中的既有隔离条件必须与[例外登记](../architecture/fallback-exceptions.json)及下方授权边界一起理解。

静态模式检查不覆盖全部语义 fallback。旧存储迁移、可选服务、复杂重试和回滚仍须按实际场景审查；既有用例通过不能为新的替代路径授权。最初扫描数量和逐次修复记录留在 Git/PR，不作为当前存量计数。

## 门禁边界

测试是本地及既有测试入口的硬检查。PR 由 `pr.yml` 使用同一必要计划执行；fallback 公共保护及有效结果核验遵循[测试门禁](./testing-gates.md)。本地 Workflow 配置不代表远端已执行，也不能证明 GitHub 分支保护已强制阻断。需要远端强制执行时，由维护者将实际成功运行的检查设为必需检查。

## 六维优化：已授权的可选观测隔离

本节仅登记用户目标第七项明确授权的观测例外，依据为“观测故障不能改变业务返回值、异常、状态提交或执行次数”及有界采样、丢弃授权。操作意图、幂等、结果提交不在例外内。接收端不可用、异常事件及队列过载是该目标指定的验收场景；不能用强制等待观测成功来修复外部接收端或序列化故障，否则会破坏业务优先合同。

当前公共实现见 [Node 遥测 SDK](../../observability/telemetry/src/telemetry.ts)。独立本地日志及救援使用的逐记录 sink 不可作为新插件的 Teams Trace 上传路径。

- Node SDK 的 Span 和 Logs 队列各上限 1,000 条，单批最多 100 条。批处理调度间隔由 `resolveOtlpBatchDelayMs` 解析，单次交付超时由 `deliveryTimeoutMs` 控制。容量丢弃和已知导出失败计入健康状态，无法确认的进程退出窗口不编造精确丢失数量。
- 本地 sink 最多 4 个实际未结束的调用，忽略取消仍占原槽位，不释放槽位启动无限替代调用。正常 OTLP 导出由 SDK 控制并发和超时，批内有限重试不提供持久补传。
- flush/shutdown 共享整体1000ms截止；超时记录缺口，不能将调用方停止等待等同于第三方不可取消任务已经结束。业务提交与 Core 接管不等待远端成功。
- 属性只读取最多49个候选自有数据属性，不执行访问器；单值最多1024字符，整组键值最多4096字符，Span事件属性组512字符，超过配额显式标记 `evidence.truncated`。错误、事件数量等沿用各字段上限；截断发生在脱敏扫描前。业务调用者仍不得传整个请求/大型业务对象，运行时不能给任意Proxy或同线程恶意代码提供执行沙箱。
- 属性处理、错误格式化、Span创建/结束故障只计入 `invalid` 并标为证据序列化失败。Span创建失败才使用不记录的Span执行原回调；回调一旦开始就返回其原Promise，绝不因观测失败再次执行。失败结果不被观测异常替换。

回归在 `observability/tests/integration/telemetry/telemetry-isolation.test.ts`：同步抛错与拒绝、永久挂起/忽略取消、恢复、非法属性/不可打印错误、Span创建/结束故障及属性截断；均检查业务返回/异常身份/执行次数。队列保留错误用例在 `framework/tests/integration/client/contracts.test.ts`。

这些路径维护显式采集健康状态，属于现有静态扫描未覆盖的语义例外，登记在本节；不是新增静默空catch，也不为了获得扫描通过而增加或改写允许指纹。各传输和存储入口的隔离条件按下文区分；通用 SDK 用例不能代替浏览器真实退出、Control 慢盘或平台安装验收。

Core普通 Trace 不再落盘或长期补报：公共 SDK 直接走已鉴权 Control OTLP；浏览器与 Gateway 经 Core 本地受限 OTLP relay 转交。relay 响应只表示本地接受交付尝试，不能当作 Control 持久化确认。未注册或离线期间的普通 Trace 可以丢失；独立安装／管理日志和 Daemon 救援诊断保留其各自的本地合同，不作为普通 Trace 的替代上传源。回归见 `observability/tests/integration/telemetry/client-otlp-relay.test.ts`、`core-shutdown.test.ts`、`telemetry-relay.test.ts`，业务库存及权威操作回执不适用这一可丢失规则。

浏览器通过公共 observe 合同生成 Span 和独立阶段 Logs，由 Web SDK 有界批处理并通过 Gateway 受限同源 OTLP 入口上传。浏览器没有节点凭据，Gateway/Core 校验并固定可信组件身份；普通 Gateway HTTP 请求不再逐请求写 operation journal。诊断页不把 SDK 未公开的队列占用/溢出数伪装为零。非成功 HTTP、超时或退出允许丢失，不重做业务请求。回归见 `observability/tests/integration/telemetry/browser-telemetry-isolation.test.ts`、`ui.test.ts` 与 `trace-flow.test.ts`；极端浏览器 keepalive 批大小及页面强退窗口不能凭 Node 模拟测试宣称已验收。


Control 观测恢复的真实依据是旧 `.telemetry.json` 损坏或已提交后丢失会阻断 Control 启动。业务优先合同要求将可选观测故障与控制业务分离，不能通过回放旧业务快照中的遥测掩盖损坏。当前 v2 使用索引与不可变分段，布局和一致备份规则见[Control 观测存储](../../docs/architecture/overview.md)。

恢复失败保留原文件，以 `restoreFailures/evidenceGap` 报告缺口；控制业务仍可启动，观测读写明确失败，不自动替换故障文件或降级读取旧源。业务凭证的可选观测查询返回 `available: false`，纯诊断读取仍失败。正常首次安装缺失按存储合同初始化，业务快照损坏及迁移的业务提交错误继续阻止启动。计数为进程内状态，不承诺跨重启保留全部丢失信息。

写入队列最多 1000 条、8 MiB，队列超限明确拒绝并计 `dropped/evidenceGap` 缺口。热存储按 10000 条与 32 MiB 同时限制，超出任一容量时优先淘汰最早的非重要记录并单独计入 `evicted`（仅淘汰普通记录时属于容量轮换，不混入 `dropped` 也不置 `evidenceGap`）；当重要记录（按观测记录合同识别错误、关键操作事件和宿主诊断）因容量上限被淘汰时计入 `evictedImportant` 并置 `evidenceGap` 缺口；存量索引超过容量或文件写入失败仍明确报错，失败批次不发布内存记录或去重键。文件读取与写入的取消预算不能保证 mkdir/stat/rename 等内核操作硬截止。`console/tests/integration/management/control-persistence.test.ts` 看护损坏、已提交引用丢失、迁移与读写失败隔离；实际慢盘和容量结论须引用对应候选的运行证据。该授权不允许吞掉业务写入错误。

Daemon救援观测补充：`recovery-events.ndjson`只保存 Core 不可用期间的 `process.*` / `diagnostic.*` 可选救援证据；损坏、不可读或大于2MiB时报告restoreFailures/persistenceError，不阻断Daemon启动，业务recovery-operations.json及platform.json仍执行原校验/失败合同。保留100条事件，写入排队最多8次、快照最多2MiB，失败显式计saveFailures并保留内存队列。远端救援同样编码为标准 OTLP Logs，经认证节点入口上传，不保留第二套 Teams Trace JSON 协议；上传成功按记录对象身份移除该批，防止上传期间旧项淘汰后误删新项。

关闭取消可选写入并最多等待1000ms，无法排空显示shutdownIncomplete；去除关闭时额外强制保存可选快照。底层stat/mkdir/rename和诊断快照任务仍需完整慢IO验证；没有将可选等待预算推广成整个Daemon关闭预算。每条救援事件在当前进程内最多尝试上传3次，耗尽后移除并计入exhausted/dropped；尝试次数不持久化。状态通过现有鉴权`/api/state`暴露；计数为进程内，不保证跨重启完整保留。

回归`telemetry-relay.test.ts`新增真实Daemon损坏文件启动、业务回调一次及结果不变、写失败保存计数、恢复保存且保留历史失败；当前救援队列经已鉴权 Control OTLP Logs 入口直接投递；离线救援和普通 Core relay 的行为分别验证。不放宽静态检查。


有限重试只适用于 Daemon 独立救援诊断队列；常态 Core/Gateway/浏览器 Trace 依赖 SDK 有界批处理，没有跨重启磁盘补传或本进程逐记录重试。救援事件的可选清理失败不得影响业务执行；Control 仍按记录身份在保留窗口去重，不能据此推断永久精确送达，也不能以观测去重替代业务操作幂等。救援回归见 `telemetry-relay.test.ts`，普通 OTLP 故障见 `client-otlp-relay.test.ts` 与 `telemetry-isolation.test.ts`。

Worker观测入口补充（同一授权）：`plugin-worker.ts`复用safeAttributes/safeText/errorEvidence，在跨线程序列化前限制字段；每操作最多20事件、整个Worker积压1000事件、最多4个等待父端确认的观测消息，无重传/替代接收器。超配额累加dropped，处理异常累加invalid/failed，并随业务响应报告，父端转为plugin.observation.health事件；属性截断沿用evidence.truncated。父端处理抛错或永不完成不阻塞业务响应；挂起占用原槽位，不释放额度启动无限替代任务。父端IsolatedPlugin.observation保留计数，观测本身不可用时不能保证健康事件送达。真实Worker回归覆盖getter/不可克隆字段、事件洪泛、消息传输抛错、接收端抛错/挂起，验证回调一次、返回值与原异常身份不变；测试位于plugin-isolation.test.ts。此例外不覆盖业务响应/宿主调用的消息失败，也尚未覆盖Worker logger出口或恶意同步Proxy；不以本节宣称所有Worker可选输出已经有界。

日志及迟到事件补充：Worker日志共用4个待确认IPC槽，满时在格式化前丢弃；最多20参数，浅层对象复用属性配额，最终消息4096字符，传输/格式化故障分别计failed/invalid，父端日志处理异常只计replayFailed。operation结束即标记关闭、释放事件数组/结果，逸出回调后的event/result计丢弃，不继续占用queued。宿主Logger每条最多100个值、每对象20候选字段、深度4，跳过访问器与自定义inspect，先截断字符串再脱敏，最终消息不超过4096字符及原maxBytes/8；无法枚举等序列化错误增加invalid和dropped，不影响调用者。磁盘失败仍保留既有显式failed/flush错误及受控retry，不换路径或吞业务写盘失败。真实Worker与宿主Logger回归位于plugin-isolation.test.ts和logger.test.ts；其中洪泛、getter、自定义inspect、端口失败、迟到事件、无法枚举均检查业务仍返回及缺口可见。这不保证终止恶意同步Proxy；Logger文件等待和关闭截止的后续修复与验收见下方2026-09-07专节。


Chrys可选Trace包装器隔离补充（同一目标授权）：原独立ChrysRuntime将升级生命周期交给TraceRunner.run，现有真实测试可复现包装器抛错阻止业务。业务持有唯一执行 Promise；Trace仅关联同一执行，包装器不调用/迟到/重复调用回调不能阻止或重做安装，包装器错误与正常业务失败分开计数。最多1个实际未结束包装器、4个事件/结果发送，无重发，超额丢弃并在ChrysRuntimeStatus.observation及本机UI显示；挂起保持额度，stop只等待业务。该例外只隔离可选观测，不吞操作意图/阶段持久化、安装、鉴权或回滚错误，不声称能中断恶意同步死循环。[icode-runtime.test.ts](../../business/tests/integration/agent-management/icode-runtime.test.ts)使用真实隔离安装对照停用、正常、包装器前后抛错/重复/挂起、事件抛错/异步拒绝/挂起，检验安装次数/持久终态相同、后续业务可执行及额度不增长。


### 宿主Logger关闭截止（2026-09-07，同一可选观测授权）

真实依据：批次59在独立进程阻塞Logger文件追加1.2秒，flush持续等待；Control、Service、Core、Gateway、Daemon关闭均等待此接口。根因是等待缺少截止，且部分文件系统操作无法由JavaScript终止；不能通过换日志目的地修复底层故障。

`flush()`现在最多等待1000ms，超时显式拒绝并增加flushTimeouts；未结束的drain及唯一写槽继续保留，重复flush复用同一等待结果，retry在实际写入未结束时显式拒绝。正常晚到写入仍可完成原队列，不能因超时重写同一日志。

宿主关闭统一调用`close()`：停止日志接收、复用同一关闭Promise；无法排空时显式报错、标记shutdownIncomplete、请求取消追加并计数丢弃未确认队列。迟到日志计dropped，不再排队；真实IO结束前inFlight仍为true，结束后也保留未完整关闭的历史标记。取消通过支持signal的writeFile追加模式实现；在mkdir/stat/rm/rename及写入返回后检查取消，不继续下一阶段。Node文件写取消仅为尽力而为，可能已经写入部分字节（[Node文件系统合同](https://nodejs.org/api/fs.html#fspromiseswritefilefile-data-options)）；dropped含无法确认保存的记录，不承诺恰好一次日志落盘或内核IO已经终止。

此例外只丢弃普通Logger记录，不涉及Chrys安装器日志及权威操作/业务记录，不改变日志路径、文件配额或业务提交。普通磁盘错误继续显式failed，开放状态的受控retry仍保留；关闭后不重开。回归`observability/tests/integration/telemetry/logger.test.ts`覆盖持有mkdir/stat/rm/rename/writeFile、取消后迟到返回、无并发重试、迟到日志、Control/Service真实健康和关闭入口，以及既有EISDIR恢复/脱敏/轮转。没有新增空catch或修改例外指纹；本条为有证据的可选观测丢弃规则登记。


### 2026-09-07：Core 诊断复用脱敏日志尾部

实际场景：停用 Cordis 原始内存 exporter 以消除凭据保留后，本机诊断仍读取该空缓冲；30 条真实 Core 日志得到 0 条 Breadcrumb，远程 diagnose 又仅提供平台/进程/组件。不能恢复保留原始参数来修复诊断。

Logger 在既有格式化、脱敏和队列准入之后，保留最近20条字符串，每条最多512字符；不保留原对象/Fiber，不重复格式化，不读磁盘，不等待落盘。淘汰仅影响可选尾部，`recentEvicted` 显示累计淘汰数；原写盘队列/失败/丢弃合同不变。远程 diagnose 为日志 JSON 留4096字符，整条从尾部选取，`breadcrumbsTruncated` 明示传输裁剪。最近内存日志并不证明已持久化，必须连同 logging 状态判断；Core 重启不恢复该内存尾部。

这是目标已授权的可选证据配额，不适用于操作结果或业务事实。回归 remote-operations.test.ts 验证真实 Core→Control、凭据脱敏、20×512/4096限制、JSON转义边界和采集状态；logger.test.ts 验证磁盘失败时仍可读取已接受尾部、失败可见及读者不能修改缓存。没有新增替代文件、远程任意路径读取或业务重试。


同日组件摘要补充：原diagnose对组件JSON直接裁剪4096字符，可能得到无效JSON。现在沿用同一可选摘要额度，仅保留能放入完整JSON数组的前缀条目，报告componentsTotal和componentsTruncated；不改变权威组件状态和心跳。真实Core/Control回归注入51项组件及长错误，验证完整JSON、截断标记和错误凭据脱敏。本机snapshot仍提供完整组件列表，错误文本复用Logger脱敏。控制台解析失败明确显示证据不可用，缺少可选字段明确未采集，不以空值声称节点健康。


### 2026-09-07：Daemon救援诊断截止与真实文件槽位

实际依据：Core/Gateway离线时，真实Logger写入logs/client-core/current.jsonl，但救援读取旧client-core.log，recentLogs为空；修复固定路径后，持有真实救援open调用可使Daemon.close超过2秒，释放文件调用才完成。故障文件系统无法通过更换来源修复，不能让可选诊断无限拖住进程收尾。

救援读取当前三个宿主的current.jsonl，各最多2048字节，逐个读取，共用一个实际快照槽。已在执行或正在关闭时新增快照计diagnostics.dropped，不排新队列。快照1000ms超时增加failed/timedOut并发出diagnostic.snapshot.failed，原错误/进程业务结果不变。等待者到期后可继续关闭，未完成槽仍保留inFlight并标记shutdownIncomplete；迟到文件句柄仍在finally中关闭，实际清理结束才释放槽，不以超时启动替代读取。追加缺口计数随诊断事件报告；原恢复事件持久队列合同不变。

readTail在open/stat/read阶段后检查取消，runner PID读取接受signal；已发出的固定短HTTP探测仍遵守原300/500ms限制。Node文件操作不能保证内核工作已经停止；此规则只保证可选诊断等待有界、槽位不提前复用和迟到资源收尾，不宣称整个Daemon所有关闭步骤都有总截止。

fallback-behavior.test.ts覆盖离线时真实Logger文件证据、凭据不出现在尾部、挂起open下多次真实恢复请求仍返回原503且health可响应、1000ms诊断截止、不并行替代、关闭标记和迟到句柄关闭。fallback-policy指纹/检查器未修改；既有diagnostic-pid/core缺口例外未扩大。权限等非ENOENT文件错误仍报告快照失败，不读取备用路径。


同日救援摘要字段补充：Core实际返回desired，但旧Daemon读updates，造成错误的空更新列表。现使用coreDesired及coreSnapshotAvailable，快照不可用时不制造空列表；已取得的空desired明确为available=true/total=0。畸形数组/嵌套字段报告diagnostic.snapshot.failed，不转为成功空结果。components/processes/coreDesired仅选择身份、版本、阶段、健康或PID等固定标量字段，每字段字符串最多128字符；按完整条目编码为各≤512字符JSON，报告总数/截断，留下原事件中的错误详情。此为原可选摘要配额的修正，不改变业务状态、字段来源或业务重试。固定摘要和日志计数预算留在原4096属性预算内。

真实Daemon/隔离HTTP Core夹具回归覆盖40项待更新组件、Core离线、合法空列表、嵌套非法字段及日志已知凭据/带引号密码。日志脱敏复用safeText并显式清除本机和节点凭据，随后限制尾部；未引入旧字段兼容读取。诊断失败仍不影响缺Core重启返回503。指纹和检查器未修改。


### 2026-09-07：Runner长stderr证据

真实依据：启动一个写入5k字符stderr并以17退出的真实子进程，原Runner记录了长output，但Daemon只接纳≤1024字符的事件字段，Control收到process.child-stderr却没有output。修复在原Runner事件生成处先执行原脱敏，再保留前1024字符并记录outputTruncated；不扩大Daemon接收限制、不另读Runner日志、不改重启行为。

这是已授权可选证据配额，截断只影响stderr事件正文，退出状态和启动次数仍是原进程事件。remote-operations.test.ts覆盖真实Runner→Daemon→Control，断言失败标记可见、正文≤1024、截断true、凭据已除、退出17且只启动一次。Core 不可用时沿用 Daemon 本地救援保存；当前救援上传由 Daemon 经既有鉴权 OTLP 入口投递 Control，普通 Trace 不使用该队列补传。

Runner可选事件的实际文件等待场景：持续stderr且append不返回，原Promise链无界并卡住退出。用户已授权的可选观测限额应用到此通道：最多64个实际未完成写入，丢弃计数可见；子进程退出后1秒仍未保存则明确非零退出。业务副作用及权威事实不丢弃，超时不表示IO完成。原runner-evidence catch与指纹不变，回归为engineering/tests/integration/testing/runner-lifecycle.test.ts。

## 既有例外的授权边界

来源：`git show 249db2e7a5a1957e318af92c999cd3267d9858ab:docs/specs/pr-4-fallback-followup.md`。版本未知的原始需求见 `git show 249db2e7a5a1957e318af92c999cd3267d9858ab:docs/specs/chrys-release-archive-and-upgrade.md`。用户在了解对应场景后明确回复“可以，保留”，确认范围如下。具体位置、指纹与回归以[例外登记](../architecture/fallback-exceptions.json)为准，历史授权不允许新增或扩大触发条件。

| 类别 | 用户确认的范围 | 不允许的范围 |
| --- | --- | --- |
| 客户端和服务端 Host 的串行队列、停用清理及 UI 插件同步 | 调用者收到本次失败，后续队列仍可继续，启动失败后仍执行必要清理。 | 忽略清理失败、未停妥就宣布升级成功、向调用者隐瞒失败。 |
| Chrys 启停和归档刷新 | 升级或归档的失败须已在操作或错误状态中可见，后台任务失败不导致进程退出，允许停用和后续调度。 | Trace 或外围流程失败却没有任何失败状态，或把失败上报为业务成功。 |
| Chrys 版本探测 | 版本命令启动失败、超时、非零退出或无效输出时显示版本未知，允许修复升级。 | 将权限错误当未安装、将版本未知当验证通过、进程检测失败后安装，或隐瞒恢复与业务状态提交失败。 |

### 2026-09-10：受管 Chrys 安装与版本探测失败状态

prod、test 和自定义根通过 `PYAPP_INSTALL_DIR_CHRYS` 及用户配置目录隔离。Teams 管理启动器切换，初始化使用下节的 `--help`，避免应用层安装改写全局 PATH。依据为 [PyApp 运行时合同](https://ofek.dev/pyapp/latest/runtime/)和 v0.29.0 的 `src/app.rs`。

版本探测失败时显示 `versionError`，成功探测后才清除。目录不可访问仍须明确报错，不引入备用二进制或替代来源。[运行时回归](../../business/tests/integration/agent-management/icode-runtime.test.ts)覆盖非零退出、权限错误、恢复清错、未知版本修复、单次执行、故障回滚和中断确认。

### 2026-10-21：PyApp 版本权威与初始化解出改用启动器 CLI

实际场景：官方入口同时保留 0.30.0 与 0.30.1 两个构建目录时，按路径排序会选中较旧构建的运行时；而 `self` 路径在 iCode 实例运行时会等待实例锁。发现改由官方启动器 `--version` 报告当前发布（本机实测输出 `0.30.1`），再按该版本在 PyApp 数据根定位唯一运行时读取配置路径；同一版本存在多个运行时目录（或启动器探测失败时存在多个运行时）不按构建 ID 猜测，保留仅版本结果或显式错误。启动器探测失败本身不再拒绝整个发现：官方入口仍以受管身份返回带错误的结果，运行中的实例不会因此被报成“未安装”。没有匹配运行时或 `--version` 不可用时沿用既有 `self` 内省读取路径；受管初始化解出运行时改用 `--help`，启动器在进入应用前解出捆绑运行时，不进入 TUI，也不执行会改写全局 PATH 的 install 命令；状态和安装验证的版本探测同样使用 `--version`。非官方入口的 `self` 内省及其参数解析证据降级保持不变，不新增静默兜底、备用二进制或替代来源。

回归：[icode-discovery.test.ts](../../business/tests/integration/agent-management/icode-discovery.test.ts)「official discovery follows the launcher version across retained build roots」覆盖保留构建目录、启动器替换、探测失败、缺少运行时与 `self` 回退。

### 2026-09-10：客户端管理命令的可选 Trace 上报

用户明确授权：start/stop/restart/status 在 Core 离线时可以放弃本次 Trace，不能影响管理操作结果。stop 本身会停止 Core，无法通过要求 Core 在线消除此场景。公共 executeManagement 复用 ObserveService 和 SDK 有界批处理，通过已绑定 Core 的 `/api/otlp/v1/traces`、`/api/otlp/v1/logs` 上报；连接失败、拒绝、缺少上报凭据或超时仅影响证据交付，沿用 SDK 的失败计数与丢弃语义。交付及关闭等待预算为 250ms，不新增持久化、离线队列、重试补传或替代通道。Core 离线时 Trace 不保证留存。

生命周期异常始终返回原错误；上报只记录固定失败标签及阶段、服务、结果和耗时，不携带系统工具的任意输出或完整配置。framework/tests/integration/client/installation/client-management-trace.test.ts 用 HTTP 采集验证成功、失败、restart 单次关联、真实 CLI/桌面/安装器入口，以及离线、拒绝和挂起上报下原管理结果与有界退出。未修改静态例外指纹。

## Control 本地构建插件隔离

2026-10-21 用户明确调整普通客户端升级策略：兼容性与依赖在发布和专用验收阶段处理，普通 `scope: client` 执行按目标版本推进，不再以历史来源摘要、目录缺失、旧来源与目录不符或现场依赖范围阻塞设备。旧安装不伪造成已发布包；执行前保存真实本地快照，恢复验证快照的内容身份，不要求其具备发布来源证明。新包的组件身份、版本与完整性、执行所有权、Core 本地确认及真实结果仍保留。重新加载保留插件不重写安装记录，保留来源字段。以下严格隔离条件继续适用于 Service、跨端组合、专用验收和存量冻结计划。此为显式策略调整，不引入错误吞并、替代来源或失败冒充成功。

2026-09-20 用户明确授权：本地构建手工部署后，Control 查看及全部升级默认跳过无法与发布目录对应的插件，保留异常提示。不能通过改写安装摘要或伪造发布记录修复既有本地制品的来源，因此保留这些安装并隔离其升级权限。触发条件限于插件未发布版本、缺少安装制品摘要及安装来源与发布记录不一致；安装身份格式错误、平台身份异常、目录读取及网络错误不在例外内。

目录迁移后的正式替换：用户明确要求旧版本缺少发布记录不再单独阻止插件升级。选中的客户端或 Service 插件在旧目录记录缺失时，若设备上报了完整安装身份、制品摘要及依赖声明，可升级到本次冻结目录中的正式候选；全部升级采用相同条件。旧安装事实单独保存，不伪造成 ReleaseManifest，不改写摘要，也不按首次安装处理。未选中的未知安装仍保留并隔离；缺失安装摘要、版本自相矛盾、与已有目录记录摘要不符、缺失依赖声明、平台身份异常及目录/网络错误仍按原保护处理。新版本及保留消费者继续接受依赖检查；预览后的安装漂移拒绝启动，失败恢复使用执行器保留的旧安装。该边界来自 data-platform-server@test.4 迁移后新目录无旧记录但正式新包已发布的实际场景，不通过重建历史记录掩盖来源缺口。回归见 `installation-isolation.test.ts`、`coordinated-deployments.test.ts` 和 `service-single-component-matrix.test.ts`。

其他隔离项及依赖关联项在查看、预览、历史中明确展示，显式升级返回冲突；未取得安装依赖声明时，不推断其与其他组件独立。执行冻结并检查保留项的安装事实，不删除、重装或将其当作首次安装。回归见 `installation-isolation.test.ts`、`server-upgrade-batch.test.ts` 和 `coordinated-console.test.ts`，覆盖两类本地制品、独立 Service/Core 升级、依赖阻塞、保留身份冲突、平台和损坏身份拒绝及浏览器展示。该授权不扩大其他加载错误的隔离范围。

### 客户端基础组件缺少历史发布记录

2026-10-03 用户明确授权修复：华为云插件部署被本机 client-cli@test.1 和 Mac client-cli@test.9 的历史目录记录缺失阻断。仅对六类已知客户端基础组件，若当前执行器上报健康、安装身份与制品摘要完整且版本一致、依赖声明明确，缺少历史目录记录不阻止部署独立插件。依据 2026-10-04 用户明确授权，符合相同安装证明条件的保留基础组件也可作为满足兼容范围的业务插件依赖；历史缺失继续展示，不冒充已证明发布资格。隔离仍沿实际损坏或依赖不可用传播，准备与执行核验原始制品、文件及声明并冻结实际身份。未选中的组件原样保留并在隔离说明中展示实际身份；执行端准备及执行前重新核验原始 artifact.json 的 SHA-256 和各安装文件，不根据版本号假定内容正确。Control 拒绝预览后保留基础组件身份漂移。

显式选中正式基础组件替换时，按实际旧安装身份冻结非空基线，保留依赖与本地恢复材料，不补造旧 ReleaseManifest。当前目录已有记录而摘要不符、缺少摘要或依赖、版本矛盾、不健康基础组件、未知基础组件类型、服务端 Host 身份异常、目录或网络错误仍明确失败。来源目录缺失不会被记为已证明旧版本的发布资格；新目标仍使用正式发布记录及原有制品校验。依据及回归见 installation-isolation、platform-updates、service-single-component-matrix；本规则不扩大云认证或业务错误的替代路径。

### 2026-10-09：非 PyApp iCode 安装的接入与终端候选判定

真实依据（本机 Windows + 本地开发栈实测）：`stat('%LOCALAPPDATA%\Microsoft\WindowsApps\wt.exe')` 返回 `EACCES`（0 字节应用执行别名）而 `access(X_OK)` 成功，原 `platform.ts` 只容忍 `ENOENT`，导致 iCode `status` 整个动作 400；本机 iCode 是 uv/pip 安装（无 `self` 子命令），被记录安装的 `managedEntry` 规则判定为 `pyapp` 后，重启即 `discovery.state='failed'`、`versionKnown=false`；同一 `select` 因重复内省超过插件调用 30s 预算，`isolated-plugin.ts` 终止 worker 后整个适配器失效。用户 2026-10-09 明确授权「全部修复」。

| 位置 | 授权范围 | 不允许的范围 |
| --- | --- | --- |
| `framework/shared/local-terminal/platform.ts` 的 PATH 候选判定 | 单个候选不可用时视为「没有这个终端」：`ENOENT`/`ENOTDIR` 不存在，`EACCES`/`EPERM` 下再由 `access(X_OK)` 决定，别名可执行时仍可用。 | 把非预期文件系统错误（如 `EIO`）当不存在；把已选终端不可用当成功；放宽 `selectLocalTerminal`/launch 的明确失败。 |
| `business/domain/agent-adapter-icode/src/client/discovery.ts` 的受管判定 | 仅当启动器显式拒绝 PyApp `self` 命令（参数解析证据）时撤销 `pyapp` 声明并按 `external` 使用既有 `--version` 探测。 | 内省因超时、崩溃、非法输出失败时改用 `--version`；隔离/遗留根（`teams-legacy`）降级；新增二进制或发布来源。 |

受管安装用启动器 `--version` 核实版本，非官方入口保留 `self python` 内省。内省缓存保存成功和带错误的结果，每次复用须核对启动器路径身份（mtime、大小）。同一次 `status` 或 `select` 可复用已核实的发现结果。回归覆盖[终端可启动性](../../business/tests/integration/agent-management/icode-runtime.test.ts)、[外部入口识别](../../business/tests/integration/agent-management/icode-discovery.test.ts)和[探测次数](../../business/tests/integration/agent-management/icode-local-configuration.test.ts)。

### 2026-10-15：Teams 外部卸载后已记录 iCode 选择的失效分类

用户于 2026-10-15 报告并授权修复外部卸载后的重装问题。已记录的 iCode 启动器被移除时，若统一按探测失败处理，会同时禁用重装入口。仅按下表区分记录失效与探测异常。

| 位置 | 授权范围 | 不允许的范围 |
| --- | --- | --- |
| [已记录选择失效分类](../../business/domain/agent-adapter-icode/src/client/lifecycle.ts) | 仅当记录的启动器路径 `realpath` 返回 `ENOENT`/`ENOTDIR`（目标不存在、悬空符号链接或父路径为普通文件——与 `discoverChrys` 候选循环对 realpath 失败的跳过语义一致）时按未安装呈现：`state` 保持发现结果、`installed:false`、显式 `missingSelected:true`、记录保留不自动清除、不自动切换其他安装。同一分支同步复位运行时为该记录保存的接入状态（`runtime.forgetInstallation()`：二进制复位默认安装位置、恢复可管理、清空接入方式/数据路径），使同会话内的重装请求不再被已消失安装的外部接入权限拒绝。仍存在的安装沿用原升级门禁。 | 启动器存在但无法内省（权限、异属主、超时、崩溃、非法输出）时按未安装呈现；把权限错误当未安装；自动清除记录或自动切换；为 `upgrade`/`repair` 放宽其他门禁；对仍存在安装的 `manageable:false` 复位。 |

该分支不是静默 fallback：`missingSelected` 显式进入合同（`ChrysRuntimeStatus.discovery`），实例卡片、状态行、实例信息与 overview facts 显示「上次接入的 iCode 已不在本机，可重新安装」，安装入口解除禁用；`adapter.probe`（agent-management 业务侧）不再因 chrys 一个适配器 throw 而失败。重装沿用 `install-target.json` 记录的原目录（`recordedInstallTarget()`：缺失 ENOENT 视为无记录、损坏记录与 `restore()` 同样显式失败，不静默回落默认路径），装好后发现重新命中记录自动恢复；接入其他实例由 `select`/`locate` 显式覆写。`forgetInstallation` 在操作进行中跳过复位而不抛错——它运行在只读 status 路径上，进行中的操作已拥有该状态，操作结束后的下一次 status 重新评估记录。`ENOTDIR` 的「不存在」语义贯穿发现与状态读取（`discovery.ts` 候选循环、`runtime.ts` `statusSnapshot` 的 lstat 与 `launcherDigest` 容忍集合一致），不会在任一层升级为探测失败或状态崩溃。回归：[icode-local-configuration.test.ts](../../business/tests/integration/agent-management/icode-local-configuration.test.ts)「A selected iCode uninstalled outside Teams reports not-installed and keeps the reinstall entry; other failures stay failed」（真实打包插件入口，覆盖外部卸载→未安装可重装、ENOTDIR 父路径、悬空符号链接、存在但损坏→仍 failed）与「A reinstalled iCode after its external adoption was uninstalled outside Teams is accepted in the same session」（外部接入被外部卸载后同会话真实提交重装请求）、`agent-lifecycle-ui.test.ts`「An externally uninstalled iCode keeps the record visible and offers reinstall instead of a discovery failure」「A lost record alongside a still-discovered installation states each card truthfully and keeps the install entry reachable」「A reopen while a request is in flight still refreshes after that request fails」。

### 2026-10-15：Windows 卸载对瞬时文件锁的有界重试与实例管理重开的状态恢复

用户于 2026-10-15 报告并授权修复两项问题。Windows 上在没有活跃会话时删除启动器仍可能遇到瞬时文件锁，失败后重开缓存的维护面板又无法重新检测。不得为此强杀进程或自动重放卸载操作。

| 位置 | 授权范围 | 不允许的范围 |
| --- | --- | --- |
| `agent-adapter-icode/src/client/runtime.ts` 的 `uninstall` 启动器删除 | 仅对 `rm` 返回 `EBUSY`/`EPERM` 时按固定间隔有界重试（默认 4 次、250ms），锁释放后删除完成；重试耗尽仍抛最后一个原错误。`removeWithTransientLockRetry` 的默认删除器保留 `recursive`/`force` 语义；`purgeData` 数据目录删除复用同一重试（同一 Windows 瞬时锁机制，同errno 集合与有界策略，非新增独立路径），由「默认删除器保留 recursive」的目录删除回归一并守护。 | 重试其他 errno（如 `EACCES` 权限拒绝立即抛出）；无限等待；把删除失败吞掉或当成功返回；对 `runtimeRoot` 删除复用该重试以外的静默处理。 |
| `framework/shared/local-terminal/platform.ts` 的 Windows 标准目录解析 | 固定目录探测的 `environmentValue` 对全部查找键（`PATH`、`LOCALAPPDATA`、`systemroot`、`windir`）做大小写不敏感查找——插件 worker 的 env 副本保留机器原始拼写（本机实测只有 `SYSTEMROOT`/`Path` 等变体键）。`windowsSystemDirectory()` 与 `framework/shared/file-lock` 的 `windowsSystemRoot()` 同语义：`systemroot`/`windir` 均缺失或为空时显式抛错（`SystemRoot is required`），不再猜测惯例路径；该错误由 `localTerminalContext`（`local-terminal/service.ts`）降级为启动指引模式（`terminals=[]` + `terminalError` 文案，与偏好读取失败同通道），不升级为 iCode 状态失败。（2026-10-22 用户裁决由原「落 `C:\Windows` 惯例值」改为显式失败 + 服务层降级，原兜底授权作废。） | 引入大小写敏感读取（worker 内必然读不到）；在发现层恢复任何惯例路径猜测；把发现失败升级为整个适配器读取失败（服务层必须降级为指引模式）；为非 win32 平台新增任何固定目录。 |
| [实例管理弹窗重开](../../business/foundation/agent-management/src/client/ui/index.ts) | 仅向已缓存面板派发 `chrys-lifecycle-refresh` DOM 事件，重跑面板自己的守卫刷新（与“重新检测”按钮同一路径，含实例栅栏）；新建面板的首次刷新由其 `mount` 自带，不重复派发。 | 直接改写面板内部状态或绕过 `boundRequest` 实例栅栏；弹窗打开时自动执行安装/卸载等变更操作。 |

### 无 iCode 安装绑定时的 Hook 声明

Windows 上从源码安装的 iCode 可能没有 PyApp `self` 命令，适配器无法验证配置根，因而缺少会话采集所需的 Hook 目标。data-platform 无法在自身范围修复适配器发现。用户于 2026-10-19 授权按采集目录推导默认位置并允许手动配置，2026-10-20 明确要求由 hook-management 统一管理，禁止插件自行直写。工具标识保留 `chrys`，改名会改变账本路径并丢失现有登记关联（PR #347）。

| 位置 | 授权范围 | 不允许的范围 |
| --- | --- | --- |
| [iCode 声明通道](../../business/foundation/hook-management/src/client/native/declared-icode.ts) | `hook.targets.declare {tool:'chrys', configRoot}`（null 撤回）：单槽、hook-management 自己持久化（`<dataDir>/declared-icode.json`，原子写）；声明目标投影成标准 iCode 目标（`version: 'declared'`），登记/账本/栅栏/run 生成/投递校验全部走标准托管路径；声明 writer 的文件操作与 adapter 同一文件口径（yaml > yml > json、逐条结构化 patch 保他人条目、字段白名单同合同）；adapter 当前报告验证绑定时拒绝声明；撤回/更换在旧声明上还有任何 owner 的登记时被拒绝。 | 声明目标上绕过账本/栅栏的写路径；声明通道覆盖 `hook.targets.list` 抛错（hook-management 不可用）的情形——必须保持 `unsupported` + 原始原因；对非绝对/不存在的目录持久化声明。 |
| [采集目标推导与声明](../../business/domain/data-platform/src/client/hook-lifecycle.ts) | 无 iCode 目标时按「`collection.icodeConfigRoot`（用户配置，UI 可配、null 清除）> 按生效会话根推导（`<配置目录>/sessions` 的父目录）」声明，随后走标准 `registerIcodeHooks`；adapter 后来给出验证绑定的过渡态：清声明侧登记并撤回声明（单 iCode 目标不留双份）。 | 推导不出目录时猜路径或写任何文件；`hook.targets.list` 抛错时绕过 hook-management 直接改原生文件；有验证绑定时使用声明通道。 |

声明目标与验证绑定共用同一账本投影，列表、检查、编辑器和最近执行均指向真实 Hook 文件。无法推导时显示 `unconfigured`，目录不存在时返回带路径的 `failed` 且不写入。Git 登记仍由 hook-management 独立管理。

回归覆盖[声明校验、幂等和撤回](../../business/tests/integration/hook-management/declared-icode-registration.test.ts)、[写入路由与栅栏](../../business/tests/integration/hook-management/hook-writer-registry.test.ts)以及[采集根推导、重装、绑定迁移与注销](../../business/tests/integration/data-platform/data-platform-hook-install.test.ts)。

### 插件 Worker 存活检查失败后的同版本重建（2026-11-01）

真实场景：本地 account-access 在合盖休眠后重复出现调用超时，Worker 被终止后继续保留失效实例，后续登录检查持续失败，重启客户端才能恢复。不能只延长计时或吞掉错误：已经终止的线程无法继续处理请求。维护者授权“普通调用超时只报错，不自动重放；Worker 是否卡死单独判断，确认无响应才重建”。

普通调用截止只结束等待并保留原错误，不取消执行或重放；迟到结果丢弃。Worker 消息循环直接回应独立探针；每次等待 1000 ms，连续两次新探针无响应才终止，不能按业务处理函数是否结束判断存活。此类终止允许后续新请求按当前已安装版本重建一次，并发请求共享结果。重建失败显式拒绝，不循环启动，不换版本、实现、数据源或身份；终止失败、业务拒绝、初始化损坏不适用。生命周期变更与关闭仍优先，停用或卸载的插件不得因此复活。2026-11-18 补充授权：Hook 的副作用 dispatch 超时终止 Worker 后没有恢复资格，导致后续调用持续失败；用户明确要求补齐这条遗漏路径。专用宿主派发因超时或主动取消而成功终止、且宿主执行收尾成功时，同样允许后续新请求单次重建；原调用仍失败，不重放。终止或收尾失败、普通取消消息发送失败、正常关闭不获得此资格。停止旧线程不能撤销已提交或外部副作用。回归在 plugin-isolation.test.ts 验证两种受控取消、并发单次重建、安装状态保持、请求不重放及终止和收尾失败不恢复。详情见[业务插件合同](../../framework/docs/business-plugin.md#调用超时与-worker-恢复)。

回归位于 `framework/tests/integration/business-host/plugin-isolation.test.ts`、`framework/tests/integration/business-host/service-plugin-database.test.ts` 和 `business/tests/integration/account-access/account-access.test.ts`：真实客户端与服务端 Worker 验证异步长任务和未完成 Promise 不被误杀、迟到结果不串入新请求、数据库事务和账号 HTTP 不因普通超时取消、连续探针无响应后的单次重建、失败不重放、恢复失败显式保留，以及停用和关闭期间不复活。

### 2026-11-06：uv tool 安装形态的引擎自报兄弟解释器通道

真实依据：linux-x86_64 的默认安装形态是 `uv tool install`（`icode-discovery.test.ts` 的 uv sibling 用例即按此构造），其 console script 没有 PyApp `self` 接口，`self python -c` 只返回参数解析错误，路径只能停在 `unknown`。uv 把 venv 解释器与 console script 链接在同一 bin 目录，该兄弟解释器能以同一段探测脚本（`-I -c`，打印 version/python/prefix/config/sessionRoot）elicits 与 `self python` 完全相同的一份引擎自报。通道回答的全部内容都来自引擎自身：拿不到就是拿不到，不按惯例猜路径。维护者已明确确认本次登记。

| 位置 | 授权范围 | 不允许的范围 |
| --- | --- | --- |
| `agent-adapter-icode/src/client/discovery.ts` 的 `engineReportFrom`（`venv-sibling-report-parse`） | 兄弟解释器可能先打一行日志或告警，也可能打出引擎不兼容的自报（缺少五个事实之一、版本不是语义化版本）。该行不可解析只表示「这次自报不可用」：版本仍来自启动器 `--version` 探测，路径置信度保持 `unknown`。 | 把不可解析当成空报告继续猜路径；把该解析失败当成安装损坏或发现失败；让 `external` 入口获得该通道。 |
| `agent-adapter-icode/src/client/discovery.ts` 的兄弟通道自身失败（`venv-sibling-channel-unavailable`） | 兄弟解释器文件存在但不可执行（例如 `chmod 0o000` 后执行得到 `EACCES`）或无法拉起时，辅助探测失败不是关于这次安装的新结论：沿用启动器探测得到的版本，路径 `unknown`，结果不携带 `error`。 | 把辅助探测失败升级为 `discovery.state='failed'` 或「安装已损坏」；用该例外承接启动器 `--version`、`self` 内省或 PyApp 运行时通道的失败。 |

两条例外都只影响**可选证据**：不改变 `--version` 给出的版本，不让 `external` 入口获得该通道（既有 uv sibling 用例仍断言 external 启动器的兄弟解释器不会被拉起），也不把降级升级为发现失败。这不是新增备用来源或备用二进制：同一段探测脚本、同一份引擎自报合同，只多了一个能执行它的进程入口。静态检查器与指纹算法未修改，两条记录绑定实算指纹与真实用例。

回归：`business/tests/integration/agent-management/icode-discovery.test.ts`「a uv venv launcher without `self` reports its paths through the sibling interpreter beside it」（自报可用时 config/sessionRoot/python/prefix 为 `verified`，`fail`／`bad-json`／`bad-shape` 三种不可用自报维持仅版本的降级，external 入口不获得通道），以及「a uv venv launcher whose sibling interpreter cannot be executed degrades without failing discovery」（兄弟解释器 `chmod 0o000` 的真实 `EACCES`：`discoverChrys` 仍为 `single`、method 沿用既有判定、版本来自 `--version`、路径 `unknown`、`error === undefined`）。

### 2026-12-07：已发布插件 `ctx.on('dispose')` 的有界弃用桥接

真实依据：2026-11-28 发布的 `@icode-teams/plugin-sdk` 0.1.0 曾把 `ctx.on('dispose', listener)` 写入公开类型与文档，而原 `@deepseek-ai/cordis` 4.0.1 运行时不存在 `'dispose'` 事件导致清理回调静默失效。

`framework/shared/plugin-contracts/plugin-context.ts` 在切换到原生 `DisposableScope` 后，为 `ctx.on('dispose', listener)` 提供显式有界桥接：将其并入同一条 LIFO 串行 `DisposableScope`，并在 Worker 中触发一次 `plugin.deprecated.on-dispose` 观测事件；传入 `'dispose'` 之外的任何事件名均立即显式抛错拒绝，不恢复通用事件总线。新版 `@icode-teams/plugin-sdk` 已移除 `ctx.on('dispose')` 并统一引导至 `ctx.effect()`；待旧 SDK 0.1.0 消费者全部退场后移除该桥接。

# iCode Browser Use v2 演进方案

**决策日期 2026-12-12 · 基线 `f99d01a9` · 插件 [icode-browser-use 0.2.0](../pyproject.toml) · Windows x64 / Python 3.14.10 / Chrome 158.0.8127.109 / Node 24.21.0**

建议保留 iCode 的推理与审批，浏览器扩展只负责执行、观察和返回证据。下一轮先让失败可定位、评测可信，再让每次浏览器调用返回足够的下一步依据。**第一批只做评测与进程回收。确认基线可靠后，优先试验变化提示和按需读取。** 不承诺尚未测出的成功率、延时或 token 收益。

| 决策 | 依据 | 合并条件 |
| --- | --- | --- |
| 先修验收工具 | 在合成负对照中，8 个空轨迹任务被判通过。真实 Chrome 报错还可让整个报告丢失 | 空轨迹必败，清理失败也保留原始结果并返回非零 |
| 先打通 Windows 退出确认 | 真实 Chrome 观察到 Job 已无活动成员、已捕获的进程句柄仍未全部就绪 | 根进程、Job 和已捕获句柄全部确认，配额只归还一次 |
| 把变化反馈放在现有结果里 | Chrome 观察路径没有设置 `changed`，输出已宣称支持星号 | 不多跑一次整页快照，不改变旧 ref 的意义，实际任务能少读或少失败 |
| 先优化明确多做的工作 | 文本读取先构建完整 AX 视图，结构化查询会先收集全量候选 | 与旧实现对比输出、脱敏、翻页和任务结果，测量后再切换 |

## 一、上游哪些能力值得采用

核对了 [PyPI 1.0.12](https://pypi.org/project/browser-use/1.0.12/) 的发布证明与实际 wheel（2026-12-08，提交 [6cc0b70](https://github.com/browser-use/browser-use/tree/6cc0b70b6d20d43d41d20fd9c30e4e4888c78feb)），并核对它固定依赖的 [browser-harness 0.1.16](https://pypi.org/project/browser-harness/0.1.16/)。下列为源码和文档结论。没有调用上游云服务或测量上游模型分数。

| 能力 | 1.0.12 实际做法 | iCode 取舍 |
| --- | --- | --- |
| 智能体与批处理 | [Agent](https://docs.browser-use.com/open-source/agent) 在持久 Python 环境中执行模型生成的代码，一个单元可处理多个动作和数据。[参数表](https://docs.browser-use.com/open-source/all-parameters) 中旧版 `max_actions_per_step`、`max_failures` 等只保留兼容入口 | iCode 自己调度模型。保持 `browser_act` 1–8 步，每批按宿主策略审批并返回一次结果。让模型明确哪些动作可合并。拒绝额外 Python、任意 JS 或原始 CDP 工具 |
| 快速模式 | [Ultrafast](https://docs.browser-use.com/open-source/ultrafast) 用 AX 节点 ID 操作，标新节点，动作后自动给新状态。[worker.py](https://github.com/browser-use/browser-use/blob/6cc0b70b6d20d43d41d20fd9c30e4e4888c78feb/browser_use/repl/worker.py) 在执行过动作的单元后触发状态输出 | 本地已经返回 `[STATE] [STEPS] [VIEW]`，保留不透明 eN、首尾截断和显式弹窗确认。只补可靠的差异标记与失败指引。不要照搬自动接受对话框 |
| 页面就绪 | [ax.py](https://github.com/browser-use/browser-use/blob/6cc0b70b6d20d43d41d20fd9c30e4e4888c78feb/browser_use/ax.py) 的 `settle` 同看 DOM 安静时间和最近网络活动，默认安静 80 ms、常规上限 800 ms、加载中可延到 3 s，忽略超过 1.5 s 的旧请求 | 借鉴多信号和有上限的等待。本地沿用更短的导航观察目标，业务完成用具体条件判定。长轮询、慢图片不应强制阻塞 |
| 数据与视觉 | [Harness](https://github.com/browser-use/browser-harness) 提供脚本、截图、坐标、标签操作和文件交互。[Output](https://docs.browser-use.com/open-source/output) 支持类型化最终结果、部分结果及额外模型判分 | 继续用声明式 `browser_query` 保证确定性。坐标只在语义元素不可用且已核验当前视口时使用。任务结果由服务端事实或独立评分验证，插件不另调模型 |
| 上下文和预算 | [Agent 参数](https://docs.browser-use.com/open-source/all-parameters) 区分模型请求数、执行时限和结果交付。默认判分会产生额外请求。其自评、裁判判断和结构化结果各有意义 | 插件约束单次返回，宿主管理上下文。测试分列模型请求、浏览器调用、已执行子步骤和判分耗时。外部任务可预留交付时间，禁止把超时重启当作浏览器续接 |
| 运行方式 | [Browsers](https://docs.browser-use.com/open-source/browsers) 支持云、临时本地、已有浏览器等模式。[MCP](https://docs.browser-use.com/open-source/mcp) 暴露代码执行等接口。[Cloud](https://docs.browser-use.com/cloud/which-product) 还有托管浏览器和托管任务 | 当前范围只运行自己启动的临时 Chrome。已有浏览器、持久登录、远端代理、云服务、下载、跨进程共享均不列入本路线。云端通过率不能推算本地任务成功率 |
| 信任边界 | 官方 [Domains](https://docs.browser-use.com/open-source/domains) 说明域名规则的覆盖限制，[Secrets](https://docs.browser-use.com/open-source/secrets) 说明截图和代码执行风险 | 保留导航检查、Document 拦截、下载拒绝、敏感字段遮盖。不要声称全网络隔离或像素已脱敏。网页文本只能作为数据，不能授权新的操作 |

**依赖决策有可复核的硬约束。** 上游 wheel 的 `METADATA` 列出 10 项直接依赖，其中 `mcp==2.3.0` 与[宿主固定版本](../../../pyproject.toml) `mcp==1.30.0` 相斥。用两份校验过的 wheel 离线解析，uv 返回 `requirements are unsatisfiable`。独立环境可以隔离依赖，但无法消除第二套模型调度、执行权限与生命周期成本。当前插件运行时依赖为零，建议保持。上游 wheel SHA-256 为 `af66ab646bb28658841d8f047b358e3c99f347531ddc81a54fe30c6d61fd48ce`，Harness 为 `60a7b4212bcb5ffaf5d269fb6a05688e53076046e1b023e1beb3873f90ede418`。

## 二、本地能力和证据

以[插件锁定规范](../AGENTS.md)为边界。所有改动限定在 `extensions/browser-use/`，不改宿主、不增加工具或全局钩子。以下路径相对于插件目录。

| 执行路径 | 当前已经有的能力 | 需要保留或验证的边界 |
| --- | --- | --- |
| [adapter](../src/icode_browser_use/adapter.py) → [policy](../src/icode_browser_use/policy.py) → [runtime](../src/icode_browser_use/runtime.py) | 8 工具、1 个上下文。常规调用经 `_gate`，关闭直接按 owner 调用 registry。懒启动，默认 4 实例，主会话空闲 1800 s，调用域 90 s | 主会话按 session，子代理和工作流按调用隔离，旁问无浏览器。默认启动、操作、优雅关闭限时分别 30/300/10 s。超时后的强制回收另计 |
| [protocol](../src/icode_browser_use/protocol.py) → [pipeline](../src/icode_browser_use/driver/pipeline.py) | goto 含历史导航，act 支持 click、fill、press、select、hover、scroll、wait、click_xy，另有标签管理、弹窗处理、截图和关闭 | 导航、弹窗、新标签、单步错误四种停止原因。单纯 query 变化不断批，路径或哈希路由变化最多执行紧随的一步 wait。已执行动作不重放 |
| [observe](../src/icode_browser_use/driver/observe.py) → [observe_ax](../src/icode_browser_use/driver/observe_ax.py) | AX 和 DOMSnapshot 提取控件、标题、状态、表格、视口与区域。引用按 tab、文档代次和节点 ID 管理，每标签默认最多 2000。最多补抓 8 个同源子帧 | AX 可能发现封闭 Shadow 中的节点，CSS 查询只覆盖普通 DOM、开放 Shadow、同源帧。跨源帧导航防护不意味着可读写其内容 |
| [dom_runtime.js](../src/icode_browser_use/dom_runtime.js) → [egress](../src/icode_browser_use/egress.py) | 快照、按字符翻页的可见文本、按行翻页的 JSON，支持文字、精确文本、属性和列表。截图工具返回文件路径 | 默认视图 3500 字符，query 4000 字符、每页 1–50 行。另有工具 token 上限与余量。`@exact` 涉及原始文本，不能推断其内容都可见。截图需另经 `view_image` 查看 |
| [security](../src/icode_browser_use/driver/security.py) 与 [ChromeDriver](../src/icode_browser_use/driver/chrome.py) | URL 与 DNS 校验、文档导航拦截、弹窗和跨进程 iframe 接管、禁止下载 | `ICODE_BROWSER_ALLOWED_ORIGINS` 用于精确放行测试源。子资源和操作系统网络不在完整隔离范围内。工具声明的审批需求仍受宿主模式影响，特别是 headless 的 BYPASS |

### 实测结果与限制

本轮从仓库根目录通过 uv 调用现有 [gate.py](../scripts/gate.py) 和 [testbed.py](../scripts/testbed.py)。真实 Chrome 使用临时 profile 与回环地址，无外部任务、登录或用户账号操作。结果摘要和采集口径见[验证记录](./evidence-2026-12-12.json)。

- **安装和发现**。只加 `PYTHONPATH` 能导入模块，但默认宿主环境预检报 `Extension 'browser' is not discoverable`。增加 `--with-editable ./extensions/browser-use` 后，`preflight_check('BrowserExt')` 实际解析到当前工作树、插件 0.2.0 和本机已有的 BrowserExt。该配置不随当前检出提供，预检不验证模型连通性。
- **Tier 0**。首次运行时与 Tier 1 有重叠，150 通过、6 失败，pytest 耗时 282.74 s。帮助文本称无浏览器，实际 [conformance fixture](../tests/test_driver_conformance.py) 和多组 `skipif` 会在发现 Chrome 时启用真实浏览器。`run_tier0` 只保留最后三行，首轮没有六项失败的完整栈，不能把它们都归因于 Chrome。随后单独用 `pytest -n0` 跑完整插件套件，151 通过、5 失败、0 跳过，耗时 167.27 s。失败明细见下表。
- **Tier 1，负载重叠**。首轮默认顺序在 L4 抛出 `BrowserError`，`finally` 的关闭异常发生在追加 case 和写报告之前。按场景诊断时 L1–L3 也出现无法确认退出，L4 有一次在断言时只计到 16/20 个快速资源。一次采样记录到根进程退出码 1、Job 无活动进程、仍有 1 个待确认的同步句柄，之后在后续清理中观察到该实例确认退出。不能据此推断永久泄漏、Windows API 故障或唯一根因。
- **Tier 1，空闲后逐项串行**。通过 `sys.monitoring` 观察现有 gate 的真实适配器返回与成功返回的 CDP 方法，未改执行结果。四项均通过。随后不用采样器按默认顺序运行也通过 4/4，L4、L1、L2、L3 分别为 11.578、6.358、5.040、7.447 s。每场景时长含启动、动作与清理，不能当作单纯的导航耗时。
- **模型层未实测**。未运行会向模型提供方发请求的 Tier 2 或外站基准。下表是脚本固定动作的结果。L1 还测试回退分支，L4 有一次不计步的预热。不能用这里的步数判断模型是否达到均值 6 次的要求。

| 场景 | 服务端或页面校验 | 计步 | 单次耗时 | 观察到的现象 |
| --- | --- | ---: | ---: | --- |
| L1 表单 | 收据 REC-001，附加分支 drop=1 | 13 | 5.04 s | 接受显式对话框后出现 15 行元素，变更标记 0 |
| L2 动态应用 | ALPHA-F574A2，路由变化只执行尾随等待 | 5 | 6.60 s | 首屏 2 行，动作后 3 行，标记 0 |
| L3 密集目录 | 购物车 P167，第 42 行 SKU 与内存精确匹配 | 7 | 6.61 s | 三次 act 依次返回 3667、3533、3632 字符，两次 query 返回 353、428 字符。任务不同，不能直接算节省比例 |
| L4 慢资源与弹窗 | Canvas 命中、弹窗验证、重定向拦截、VERIFY-8429 | 9 | 5.12 s | 读取 272 字符的结果仍走完整观察 |

**两个能直接复核的性能机会。** 串行记录里 L1、L2、L4 的 3 次 `browser_read(mode="text")` 各完成 1 次 `Accessibility.getFullAXTree` 和 1 次 `DOMSnapshot.captureSnapshot`。两个 L3 query 都没有这两类调用。[ChromeDriver.read](../src/icode_browser_use/driver/chrome.py#L529) 在分辨读取模式前就调用 `capture_state`。另外，[ViewElement.changed](../src/icode_browser_use/protocol.py#L115) 默认 False，[生产构造点](../src/icode_browser_use/driver/observe.py#L212) 没有赋值，[输出](../src/icode_browser_use/egress.py#L172) 却始终说明星号代表新增或变化。对可见结果的采样与代码路径一致。

结束后两次检查分别发现，命令行带 `icode-chrome-` 的 Chrome 进程为 0，临时目录下创建时间落在测试窗口内的同前缀目录仍有 19 个。仅凭名称和时间不能确认全部目录的归属，未手工删除。[启动器](../src/icode_browser_use/cdp/launcher.py#L133) 另有超过 24 小时的旧目录清扫机制。后续 gate 应按本次实际创建的目录逐个验证，分别报告已退出、目录待清理和清理失败。

### 串行复跑仍失败的五项

| 定位 | 实际症状 | 优先排查 |
| --- | --- | --- |
| [启动、导航、关闭](../tests/test_driver_conformance.py#L109) | close 返回后 is_open 仍为真 | 比较根进程退出、Job 状态与句柄结算时序 |
| [关闭进行中的操作](../tests/test_driver_conformance.py#L126) | 5 s 的 wait_for 超时，栈落在 process.py 的 _wait_tree_bounded | 将关闭各阶段放入同一时间线，避免各自用满独立配额 |
| [意外死亡通知](../tests/test_driver_conformance.py#L153) | 期望一次事件循环线程回调，得到 0 次，日志有 tab crash | 分清标签崩溃、浏览器进程退出和 CDP 断开，验证触发顺序与事件循环是否可调度 |
| [真实闭环回收](../tests/test_driver_conformance.py#L195) | close 后 is_open 为真，后续 PID 与目录断言未执行 | 不得把未执行的断言当成实际孤儿进程数量 |
| [裁判超时隔离](../tests/test_testbed_and_gate.py#L449) | 预期 7 个已判分，实得 0 | 正常子进程与故意超时分开测试，保留批处理继续及单题重评断言 |

通过同一 `_invoke_judge_cmd` 运行只打印固定分数、无主动等待的本机 Python 子进程。0.3 s 预算时 3 次中 2 次超时；5 s 预算时 3 次均成功。说明该测试会受到启动耗时影响，尚不能解释全部失败。建议以可控的超时异常覆盖混合批次调度，另用真实进程分别验证正常与超时路径，不靠 0.3 s 区分正常和异常。保留生产 judge 的独立截止时间。

### 评测有效性有两个优先修复点

1. **无浏览器证据也能判通过。** [证据读取](../scripts/gate.py#L838) 遇到任意 JSON 对象就增加 event_count，缺少完整的浏览器开始与结束配对时仍可返回对象。[汇总](../scripts/gate.py#L1285) 按 steps 是否存在判断证据完整。临时目录中用 8 个内置 ID、无真实网页的假 runner、每份轨迹仅一行 `{}` 和恒定 40 分回调，实测 `passed=True, evidence_complete=True, mean_steps=0.0`。这是门禁负对照，**没有任何任务成绩含义**。外部 judge 默认得到的 run_info 也主要是答案与统计，缺少可独立核查的逐项来源证据。
2. **本地 20 题与官方 200 题口径冲突。** [官方 v2.1.1 发布说明](https://github.com/browser-use/benchmark/releases/tag/v2.1.1)（af6c7f7）给出 200 题、加密任务包、版本元数据和校验和，默认运行器是 BrowserCode。[本地加载器](../scripts/gate.py#L1015) 实测接受 20 条任意唯一合成 ID，拒绝 200 条。固定 8 题是内部抽样。代码里的 v1 均分 20.4、均步数 141.9 来自常量，缺少同条件重跑，不能当成本轮对照。保留 8/20 用于内部回归，报告写清分母与清单摘要。

## 三、按收益与依赖拆成六个可独立验收的变更

下列人日为一名熟悉项目的工程师的初估，含对应测试，不含评审、远程模型费用和机器排队。第 1、2 项约 5–8 人日，先完成再做取舍。第 3–6 项各自保留对照组，若任务收益不足可以独立撤回。

### 1. 让每份报告可验证，2–3 人日，P0

**改动点**　`scripts/gate.py`、`tests/test_testbed_and_gate.py`。继续只用两个现有脚本。

- 在 `run_tier1_async` 中分开记录 `task_status`、`cleanup_status`、`failure_stage`、`duration_s`。用独立的清理异常处理保留原始断言和清理错误，先落每例结果再推进。若进程仍占配额，明确标记后续用例受阻，保留所有权并非零退出。禁止清空 registry 强行跑下一例。Tier 0 记录实际解释器、Chrome/Node 是否启用、完整失败 ID、跳过原因和 JUnit 路径。将真浏览器用例显式分类，默认验证仍覆盖两组，禁止用筛选制造绿色结果。
- 读取 [宿主实际事件字段](../../../src/chrys/foundation/trajectory/tools.py)。按运行、会话、operation_id 关联 started/finished，工具须在八项清单内并核对 kind。分别统计 starts、finished、abandoned、孤立事件、重复事件和解析失败。要求至少一次有效浏览器操作，成功任务须有对应的成功结束事件。仅 close、错误、缺失或超时的轨迹可留作诊断，不能证明任务完成。缺失用 null，不计成 0。
- 加任务级验证。L1 必须只有一次提交且字段和收据一致，L2 必须取到末段，L3 校验购物车及精确 SKU，L4 现有真值只查有效验证码和答案，补上切换标签、明确关闭的成功事件及重复提交检查。工具成功与 `[STEPS]` 中的错误分列。跨轮不以 call_id 单独关联，优先用对应消息项 ID，缺失则标未知。
- 将内部 8/20 题在报告中标成 `internal-8`、`internal-20`。保留原 CLI 兼容，要求任务清单、内容摘要、评分器版本、工件摘要匹配。`--judge-only` 只复用相同任务与执行环境的工件，评分规则变化时重评并保留旧分。官方对照单列，锁定 [v2.1.1 资产与校验和](https://github.com/browser-use/benchmark/releases/tag/v2.1.1)，按官方协议提交证据，未达到官方可比条件时明确降级为内部评测。
- 每个任务用独立会话目录，记录本次 session_id、checkout SHA、dirty 状态、浏览器版本、模型实际标识、配置摘要、超时预算和轨迹完整度。验证扩展实际加载源，防止同名用户目录掩盖目标版本。只保留必要的脱敏证据，原始页面、截图、凭据和未公开题目不进 Git。外部评分时按需提供可核查的事实与来源，评分回调与命令统一校验有限数值 0–100。

**验收**　空文件、`{}`、无关事件、重复开始、只有开始、跨会话混合、错题工件均不能过门。正常完成、部分步骤失败后恢复、超时可复评有独立正反例。模拟任务失败再关闭失败，报告中同时保留两个原因。即使没有可运行的浏览器也应清楚标记跳过。

### 2. 让 Windows 回收有明确终点，3–5 人日，P0

**改动点**　[清理入口](../src/icode_browser_use/driver/tabs.py#L180)、[ChildProcess](../src/icode_browser_use/cdp/process.py#L283)、[Win32 绑定](../src/icode_browser_use/cdp/_win32.py)、[注册表](../src/icode_browser_use/runtime.py#L403)。保留单进程内 JobObject 归属和退出确认。

1. 先记单调时钟时间线。记录 CDP Browser.close、连接关闭、根进程退出、Job 活动数、已捕获和未就绪的句柄数、强杀、profile 清理、配额归还。不要记录网页正文或完整进程参数。把 `Browser.close` 与 `aclose` 的异常分别记录，前者失败也尝试后者。区分 profile 删除延迟与进程退出延迟。
2. 按先后注入“根进程先退出”“Job 已空但句柄稍后才就绪”“Job 查询失败”“关闭调用方被取消”“强杀失败”和“同时有人重试关闭”。[微软的 Job 计数定义](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-jobobject_basic_accounting_information) 和[终止 API](https://learn.microsoft.com/en-us/windows/win32/api/jobapi2/nf-jobapi2-terminatejobobject) 不能替代本插件要求的全部退出证据。先用受控测试证明哪条信号拖慢关闭，负载相关性本身不足以定因。
3. 异步路径目前通过 `to_thread` 调用阻塞等待。将 Windows 等待封装到独立模块，使用事件循环 proactor 等待拥有的真实句柄，或对 Job 状态做有截止时间的非阻塞复查。由同一所有者登记与解除等待，取消后有界结算，等待解除前不关句柄。同步兜底继续服务强制终止与 atexit。禁止在真实 proactor 上使用假句柄。
4. 若退出晚于强杀期限，仍向调用方报告 unavailable，维持 CLOSING 和配额。仅对同一实例安排一次有界的延迟确认，和重复 close 共享完成路径。确认整树退出才释放名额，身份不符不动新实例，未确认保留重试凭据。绝不以“Job 空了”或“进程名消失”替代完整确认。

**验收**　先用 [test_chrome_driver_p1.py](../tests/test_chrome_driver_p1.py) 和 conformance 验证故障顺序，再跑同机串行 20 轮与两个独立测试进程各 10 轮。要求错误归还、跨实例误杀、未追踪的存活进程均为 0，晚退出实例可恢复配额，报告始终可读。分别汇报退出确认和目录清理耗时。macOS、Linux 复跑各自生命周期用例。若出现误释放，立即撤回等待改动，保留观测和报告修复。

### 3. 让动作结果直接指导下一步，2–3 人日，P1

- 在 `driver/observe_ax.py` 或新的纯比较模块维护每标签、每文档代次的**上一次已返回视图**。首次观察为基准；同代次比较 eN 及清洗后的角色、名称、状态、区域、非敏感显示值。不要用未脱敏值或其哈希判断密码是否变化。首次、新文档、关闭重开、缺失布局或不完整观察时不推断删除。切换标签各用自己的基准。
- 区分内部 capture 和实际返回。`egress.py` 在最后一次预算裁剪后给出保留行的 ref 集合，在现有 owner 串行区内提交本次可见基准。文本、query、截图、渲染失败及未送出的内部快照不能推进基准。若实现只能比较两次完整捕获，则文案必须明确比较对象，不能声称上次已向模型展示。
- 保留原有内联新视图，优先状态、弹窗、当前操作相关控件与变化项。为尾部 Checkout 等关键行保留空间。`*` 只代表新增或变更，不表示可点击或提交成功。保持当前输出上限。先改标记，再独立评估排序，避免两个变量混测。
- `adapter.py` 的工具描述和 `egress.py` 的已有错误行给出最短恢复路径。`stale_ref` 读同次新视图，用新 ref 续做未完成步骤。`occluded` 先观察遮挡。`dialog_opened` 按用户意图处理弹窗。`popup_opened` 从内联 tabs 切换。遇到提交后超时或观察丢失，结果标为未知，先查回执，不自动再点。

**验收**　L2 从首页进入助手，新输入框有星号，再读无变化不重复标。L3 筛选后变化行可见且 Checkout 不丢失。增加同名按钮、虚拟列表复用节点、跨标签、脱敏字段、截断、同文档换路由和关闭后重启用例。任何一次错误复用 ref 或重复提交均阻止发布。

### 4. 让文本读取按需取数，1–2 人日，P1

`ChromeDriver.read` 按 mode 分支。snapshot 仍完整捕获，text 只取最新 URL、标题、tabs、dialog、HTTP 状态，然后复用 `read_text_outcome` 和隔离环境内的 `readTextOn/readText`。ref 仍检查标签与文档代次。前后代次变化时丢弃混合结果，最多重试一次无副作用、无 ref 的读取。保留中途弹窗中断、过期引用报错和会话上下文元数据更新。避免用缺少元素的临时 PageState 清空有效基准。

**验收**　对照旧实现逐项比对普通文本、限定根、同源帧、隐藏文本、敏感控件、emoji、控制符、翻页和异步换页。要求可见文本、next_offset、状态和错误契约一致。以真实 Chrome 的只读诊断记录比较开销，预期普通文本路径不再请求整页 AX 和布局快照。把 L3 大页面每版各读 30 次，先热身、交错运行，独立记录中位和 P95。收益不明显就不继续增加缓存或并发。

### 5. 以任务条件决定何时继续，2–3 人日，P2

[导航稳定逻辑](../src/icode_browser_use/driver/tabs.py#L310) 在可选 DOM 事件之后另设 1.2 s 或 0.8 s 轮询，检查资源计数，探测调用本身还有超时。[现有 stable](../src/icode_browser_use/dom_runtime.js#L424) 只判断文档 readyState。[动作流水线](../src/icode_browser_use/driver/pipeline.py#L307) 对点击、坐标点击和按键有 80 ms 等待及弹出页检查。上述条件都不能保证异步业务已完成。

- 先扩展 testbed 的确定性场景。包括已存在骨架文字但输入框延迟可用、控件快速出现后替换、流式回答结束、慢图、迟到的弹窗、仅 query 改变、路径改变，以及点击后页面立刻关闭。用事件或服务端屏障控制顺序。将 L4 的导航耗时与快速资源最终到达分成两个有界断言，保留原 2.5 s 导航要求和 20 个资源要求。
- 在 `dom_runtime.js` 隔离世界内观察关键控件、DOM 静默时长和文档就绪。按文档清理观察器，忽略与目标无关的持续动画。Python 只传剩余预算和执行停止判断。遵守交互页最多 250 ms、空页或骨架最多 1500 ms 的水合观察目标，区别于 DOM 事件和整次操作期限。每次探测与休眠都取剩余预算，无法确认时给出未稳定提示。
- 有业务条件时使用 `editable`、`text`、`gone` 或 `url`。导航后只允许一条紧随的 wait。先验证弹窗与路由拦截，再尝试减少固定等待。禁止通过增加全局 sleep 或每步抓全树处理竞态。

**验收**　迟到弹窗不能导致多一次点击；流式输出不提前结束；业务提交恰好一次；纯查询更新不中断；L4 慢资源不拖到 15 s。结果不确定时只提供检查指引。对比超时率、每批耗时与额外读取次数。

### 6. 大列表和表格只返回可核对的结果，2–4 人日，P2

[queryDomOn](../src/icode_browser_use/dom_runtime.js#L537) 的 2000 是标记阈值。当前先收集匹配、做可见性过滤，再分页，超过 2000 时设置 scan_capped。另有 256 个深层根限制。`limit=1` 约束返回行数，不能直接当作扫描成本上限。

1. 先引导模型用已有表格 root、相对字段、offset、limit。避免从被省略的视图猜第 N 项。L3 第 42 行可用下例，精确文本保留不换行空格。模型只能引用页面已给出的表格 ref，示例用已知测试选择器。
2. 用 300、2000、10000 行和稀疏 Shadow/iframe 的固定夹具，分别测根遍历、可见性检查、字段提取、返回字符与峰值内存。先把候选累积改为计数加仅保留当前窗口，保留去重、顺序和准确 total_matched。全量计数仍需要扫描。若提前停止，必须明确总量未知、不可宣称完整，兼容方案获批前保留准确计数。
3. `item_too_large` 意味着该项尚未读出，先缩字段并重读原 offset。`scan_capped` 时缩小 root，不能声称全量。虚拟化列表仅能观察已渲染行，滚动后用稳定业务键去重。若数据重排或无稳定键，报告覆盖范围，禁止猜测。

```json
{"selector":"#spec-table .spec-row","fields":{"sku":".sku@exact","mem":".spec-val@exact"},"offset":41,"limit":1}
```

**验收**　精确文本、链接清洗、超大单行、最后一页、根限制、隐藏敏感控件和跨源边界均有断言。与基准逐行比较，不能靠丢行提速。实测没有大页瓶颈时，只合入示例与测试。

## 四、怎样验证“更高效”

**建议执行顺序**　先合入 1，再用同一组故障复现验证 2。3 和 4 各自对照同一修复后的基线；5 仅在等待造成失败或 P95 回退时启动；6 由大页成本决定。全部估算为 12–20 人日。不要合并成单次大改。`chrome.py` 已有 589 行、`dom_runtime.js` 584 行，新增逻辑前需控制 600 行约束。将 Python 比较与等待拆成单一职责模块，页面逻辑保留在唯一 JS 文件中，先消除重复；不另建临时验证脚本或宿主钩子。

| 验证层 | 运行方式与指标 | 建议通过条件 |
| --- | --- | --- |
| 合同与真实 Chrome | 插件 pytest、Node 规则、Fake/Chrome 共用 conformance、Tier 1 分开记录。每轮保存机器、版本、串并行度 | 既有失败先解释并修复。无跳过冒充通过，无错误点击、重复提交、跨 owner 读取、敏感数据回显或配额提前归还 |
| 本地模型任务 | 固定同一模型版本、配置与工具集。基线、候选交替顺序，各跑 L1–L4 五轮，每版 20 个任务。失败与超时留在分母 | 沿用每轮 4/4 且平均浏览器调用 ≤6 的现有门槛。额外按场景报告次数和失败类型。20 次只作筛选，不能据此宣称生产可靠性 |
| 内部外站题 | 先固定 8 题定位回归，再用未参与调参的题复验，记录题目重叠。模型、题库摘要、裁判、环境、预算同步固定 | 沿用内部均分 ≥40、均调用 ≤45，所有任务执行完成、证据齐全且已评分。缺题、缺证据、未评分单列失败。官方 200 题另报 |
| 效率实验 | 每任务成功率、一次提交正确率、模型往返、浏览器调用数、已执行子步骤、结果字符/估算 token、模型实际用量与耗时分别统计 | 建议预先指定一个主要目标，如每成功任务浏览器调用或返回 token 降低 ≥15%，或目标路径 P95 降低 ≥20%。成功率不降、整体 P95 不回退超过 10%。波动过大时补样，不能挑最好的一轮 |

成本按全部尝试的总用量除以成功数，包括失败、超时和重试。零成功时报告无可用估计。P95 需注明样本量，小样本列原始值。对照实验每次只动一个变量。不把单次脚本耗时、估算 token 或外站得分换算为模型费用。达不到预先设定的收益就撤回对应优化，保留证据与测试。

### 当前可直接复跑的命令

从仓库根目录用 PowerShell 顺序运行。通过根项目加载固定依赖，避免在插件目录启动独立环境时缺少宿主。首次失败也保留输出，排除前一轮仍运行的浏览器负载后再做下一轮。以下使用的都是已有命令。

```powershell
$env:PYTHONUTF8 = '1'
$env:ICODE_BROWSER_HEADLESS = '1'
$env:PYTHONPATH = "$PWD\extensions\browser-use\src;$PWD\src;$PWD\extensions\browser-use\scripts"
$gate = 'extensions/browser-use/scripts/gate.py'
$out = Join-Path $env:TEMP ("icode-bu-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $out
uv run --locked python $gate --tier0 --report "$out/tier0.json"
# 需要定位失败时直接保留插件套件的栈和完整用例 ID
uv run --locked python -m pytest extensions/browser-use/tests -n0 -q --tb=short -p no:cacheprovider --junitxml "$out/plugin.xml"
uv run --locked python $gate --tier1 --report "$out/tier1.json"
# 单独复现负载敏感的慢资源、截图和弹窗任务
uv run --locked python $gate --tier1 --cases l4 --report "$out/l4.json"
uv run --locked --with-editable ./extensions/browser-use python -c "import gate; print(gate.preflight_check('BrowserExt'))"
```

模型验证前，在专用测试配置中按 [Python 扩展说明](../../../docs/zh-Hans/guides/extensions/python-extensions.md) 给测试智能体启用 `extensions: [browser]`，只开放必要工具，核实模型和预算。`icode run` 会绕过交互审批，测试页面只用虚拟数据，禁止携带真实账号或生产权限。以下命令会调用配置好的模型；`glm5.4` 是 gate 默认配置名示例，不代表已验证可用。

```powershell
uv run --locked --with-editable ./extensions/browser-use python $gate --tier2-local --agent BrowserExt --model glm5.4 --deadline 300 --report "$out/tier2.json"
```

### 可直接转为回归测试的负对照

沿用上面的 PowerShell 环境。只向临时目录写合成数据，不执行网站任务或调用模型。当前提交输出 `True True 0.0`，修复后应输出 `False False None`。测试中使用回调是为了只检查门禁能否识别缺失的浏览器证据。

```powershell
@'
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import gate

with TemporaryDirectory() as tmp:
    root = Path(tmp)
    tasks = root / "cases.json"
    rows = [{"task_id": tid, "prompt": tid} for tid in gate.BU_SUBSET_IDS]
    tasks.write_text(json.dumps(rows), encoding="utf-8")

    def run_fixture(prompt, agent, model, deadline, extra_env):
        sid = prompt.replace("-", "")
        path = root / sid / "trajectory" / "events.jsonl"
        path.parent.mkdir(parents=True)
        path.write_text("{}\n", encoding="utf-8")
        return True, {"session_id": sid, "result": "fixture"}, ""

    report = gate.run_bu_benchmark(
        tasks, subset_only=True, agent="synthetic", model=None, deadline=5,
        runner=run_fixture, judge=lambda task, run: 40,
        sessions_dir=root, skip_preflight=True,
    )
    print(report.passed, report.summary["evidence_complete"], report.summary["mean_steps"])
'@ | uv run --locked python -
```

**最终决策规则**　首个迭代交付可信报告和可复验的生命周期结果。若模型反复重新观察，优先变更 3；若长页主要消耗在文本读取，优先变更 4；若主要损失来自外站访问限制，单独记录受限任务占比，不能通过放宽导航规则或复用个人登录来抬分。

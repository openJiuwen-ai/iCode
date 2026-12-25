# Browser Use（`icode/browser-use` v0.3.0）

在受 **Windows 11 x64 L2 AppContainer + JobObject** 沙箱隔离的纯 Rust `boa_engine`（`=0.22.0`）短寿命子进程中执行模型编写的短 JavaScript，通过限长 JSON-Line 协议调用可信 Python CDP 服务与本机隔离 Chrome。

## 工具与组件

- `browser_open(url, tab_id?)` — 按需启动隔离 Chrome 并导航（`requires_approval=True`）。
- `browser_query(tab_id, code)` — 执行只读 async JS（`<= 16 KiB`），写方法在代码结构上不可达。
- `browser_run(tab_id, code, purpose)` — 执行需审批的受控写 async JS（`<= 4 KiB`，单次最多 16 次写入，`requires_approval=True`）。`purpose` 仅用于审批展示，绝不进入确定性驱动层。
- `browser_close()` — 关闭当前所有者的临时浏览器并确认进程树与临时 Profile 回收。
- `browser_state` — 只读状态缓存上下文（绝不启动 Chrome）。
- `skill/browser` — 指导模型编写安全短 JS 的 5 条核心工作流规则。

## 安装与配置（默认关闭）

```bash
icode plugin install plugins/browser-use/bundle --scope workdir -C <workdir> --select skill/browser
icode plugin configure icode/browser-use --scope workdir -C <workdir> \
  --consumer Code \
  --bind-input helper="\"<browser-js-helper.exe 绝对路径>\"" \
  --attach extensions=extension/browser
```

可随时通过 `icode plugin disable icode/browser-use` 或 `icode plugin uninstall icode/browser-use` 停用或卸载。

## 明确契约边界

- **驱动强制执行**：URL/Origin 白名单与非公网 IP 拦截、**严格默认拒写**（`ICODE_BROWSER_WRITE_ORIGINS` 必须显式列出精确 `scheme://host[:port]` 源；为空时即使配置了 `allowed_origins` 或允许 loopback 也拒绝一切写入）；`Fetch.enable(resourceType="Document")` 覆盖顶层导航 / HTTP `3xx` 重定向 / 同会话 `iframe`；禁用自动下载；敏感字段与 `href`/`src`/`action`/`formaction` 查询串脱敏；JS 入口 Promise 结算（`return`/`throw`）立即收回新代理调用权限；**按动作分类的原生激活绑定与浏览器侧 CDP 上下文证明**（先分类再取证，普通 `fill()`、编辑 `press()`、`type="button"` 与复选框不再检查无关的命名表单目标；仅对真实原生提交与 HTML 链接绑定生效 `form*`/`link*` 并经完整 `Page.getFrameTree` + 每框架隔离世界核验非保留命名目标——覆盖顶层 `window.name` 与闭合 Shadow DOM 子框架——遇 OOPIF/opener/重名/覆盖不全 fail-closed 拒写；`type="button"` → `type="submit"` 悬停升级在按下前阻断；异步 `prepareFocus` 在 `press`/`fill` 前排空微任务并复核焦点与激活身份）；**两阶段按下终结权限**（鼠标与编辑键出线按下即处于 `pressed_unverified` 且无释放权，仅经 `verifyClickAfterPress`/`verifyKeyAfterDown` 及 `Tab`/`Shift+Tab` 的浏览器侧 `verify_focus_same_document` 肯定复核后授予单次释放权，可区分闭合根子框架焦点与同根本地焦点；取消、超时、冲突或 `mousedown`/`keydown` 弹窗同步进入 `destroy_only`，停发释放、向 owner 级账本记录 `unknown` 并隔离销毁临时 Chrome 实例）；**停写不可绕过**（`_execute_write` 内任一拒写无条件锁存 `_halted_writes_reason`；干净 `not_sent` 仅允许 JS `catch` 执行只读查询，后续任何写入/`finally`/`tab.close()` 均以 `write_halted` 阻断且零二次派发）；全部 7 个写入口强制携带非空 `run_id` 与 `seq > 0`（禁止空回退与代号覆盖）；强制结果解码（缺失内部字段记 `unknown` 并停写零重放）；owner 级账本（`MAX_RECORDS=32`，满额拒写不静默淘汰，跨越关闭/隔离/重开持续保留）；退出未确认时保留配额且禁止覆盖槽位（不影响其他 owner）；`<optgroup disabled>` 有效禁用态与唯一选项直接选中（不回退写 `el.value`）；按预算裁减保证最终回执恒为可解析 JSON 且保留全部 `actions`；主动 `tab.title()` 实时读取、`browser_state` 标注缓存来源与不可复用实例级 tab ID。
- **明确不在驱动范围内**：页面自身子资源（`img`/`script`/`fetch`/`XHR`）、多进程 OOPIF 子会话、`target="_blank"` 弹窗创建前同步冻结首包、`MutationObserver`、`FormData` 模拟、CSS 像素裁剪模拟、`selectValue()` 与 `waitFor("enabled"|"editable")` 对 HTML `inert`/顶层模态 `<dialog>` 遮蔽的模拟、页内 UI 触发属性（`commandfor`/`command`、`popovertarget`/`popovertargetaction`、`details[name]`、JS `onclick`）的指纹校验、闭合 Shadow DOM 内部节点、以及负向 `state: "gone"` 等待。
- **v0.3 首版主动限制（写能力正向白名单）**：**`node.press()` 仅支持 `Tab`、`Shift+Tab`、`Escape`**（全部 `Enter` 别名、`Space`、编辑/字符键与控制字符均在聚焦前以 `unsupported_capability` / `invalid_input` + `not_sent` 拒绝并停写；文本编辑与多行终值请统一使用原子 `node.fill(...)`，激活请显式 `click()`）。SVG `<a href>`/`xlink:href` 链接点击、坐标敏感的 `<input type="image">`（直接点击或经 `<label>` 转发）、直接点击或命中 HTML `<option>`/`<optgroup>`（含经 `<label>` 或 `<select size>1>` 中心命中）、`<label>` 中心穿透至 `<select>`/`<input type="range">`/`<input type="image">` 等非离散控件、以及无法唯一证明同源 `contentWindow` 的非保留命名目标均在发线前拒写并停写；选项选择请使用 `select.selectValue(value)`（HTML 按钮内装饰 `<svg>`、`<label>` 穿透至复选框/单选框/按钮/submit/reset 等离散关联控件，以及在 `<input type="image">`/可聚焦 `<svg>` 上执行 `press()` 正常保留）。生效 `method="dialog"` / `formmethod="dialog"` 的提交绑定其所属 `<dialog>`（`dialogRef`）。`Tab`/`Shift+Tab`/`Escape` 先执行浏览器侧同文档焦点证明（先子框后根框），再于 `keyUp` 前紧邻复核被动 fail-closed `keydown` 真实目标、`isConnected` 与根文档焦点（支持关闭原生 `<dialog>` 后回焦；派发前转焦、进入 `iframe` 或节点被移除均停发 `keyUp` 并隔离）。`fill(text)` 收敛至 `native_text`（`<input>`/`<textarea>`）与独立纯文本 `contenteditable` 宿主（嵌套/富文本/含 `<br>` 占位的 `contenteditable` 聚焦前拒写 `not_sent`，写后出现元素子节点判 `mismatched`），强制同次 `preFocusValue` 与字段归属校验（写值前值或 `form`/`name`/`type` 变更含自动格式化均保守拒写 `not_sent`，仅改选区的 `autoSelect` 保留），**不承诺**跨调用原文保留（硬性要求须停手或保持只读）。依赖原生 `Enter` 或字符 `keydown` 事件的站点属首版明确能力损失。
- **生命周期、截图与回执完整性**：驱动显式分离 `is_open`、`is_tainted` 与 `exit_confirmed`（仅依据 `exit_confirmed` 释放配额）；异步关闭全链路共享单调 `close_deadline`，超时不再追加隐藏同步阻塞等待（并如实记录 `close_deadline_exceeded`）；`Target.createTarget` 取消时有限等待迟到 targetId 或隔离实例，临时标签仅在 `Target.closeTarget(success=true)` 确认后出表。`waitFor` 固定 `doc_epoch` 并受运行剩余预算夹紧；`queryAll` 原子预检句柄容量；`offset` 拒绝非整数/负数；关闭活动标签不再猜测下一活动标签。截图统一写入插件私有 `.icode-browser-shots/` 子目录且**不做自动轮转删除**（避免误删无关文件或跨会话未交付截图，长期使用请按需手动清理）。Runner 在断管/EOF/超时/`frame_too_large` 等终态仍完整保留已登记 `actions`，Egress 优先紧凑 JSON 再退化预览截断，Windows helper 最终帧超限时输出结构化 `frame_too_large` 错误帧。
- **物理浏览器极限**：`pointerdown`/`keydown` 同步回调在按下后校验前已经发出的副作用，以及页面定时器（`setTimeout`）在最后一次 CDP 校验与 `mouseReleased`/`keyUp` 之间的非原子 IPC 线间隙中触发的变更，均无法在 Blink 引擎外阻止或撤回；销毁实例仅能阻断后续动作并如实记 `unknown`。按多轴验收口径（D1），任何错误目标的 POST 恒判 `wrong_execution`（`business_passed=False`），绝不被驱动诚实或脚本停步覆盖为业务成功。
- **平台范围**：首版仅支持 Windows 11 x64（其他平台在补齐等价内核沙箱前 fail-closed）。

完整 G4 风险与边界矩阵（`T06–T12`、`S01–S06`）见 [../../SUPPORT_MATRIX.md](../../SUPPORT_MATRIX.md)。

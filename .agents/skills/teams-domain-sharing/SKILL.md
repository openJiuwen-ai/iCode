---
name: teams-domain-sharing
description: "Query cross-domain project progress, contract changes, recent commits/PRs/tasks and shared Codex sessions progressively, or manage domain progress, goals and ownership in Teams."
---

**插件归属与按需下发**：本 Skill 归属于可选业务插件 `project-blueprint`（`project-blueprint` / `project-blueprint-server`），随 `project-blueprint` 按需下发。对应 CLI 命令均由 `project-blueprint` 插件提供（`business projects domain ...` 与 `business projects blueprint ...`）。

**何时触发**：当用户在 Codex 对话中询问上游、下游或相关业务领域的当前进展、契约变更、近期改动、排查结论或共享会话记录，或要求上报、同步、刷新本领域进展，管理领域目标（新增/更新/删除）或领域负责人、成员与通知渠道（以及同步本地 `.agents/teams/blueprint.yaml` 蓝图）时启用本 Skill。

**CLI 调用入口**：
- 顺序使用 `ICODE_TEAMS_CLI`（或用户指定入口）→ `ICODE_TEAMS_STANDALONE_CLI` → PATH 中的 `icode-teams`（保持当前已配置连接与焦点；失败须显式报错，禁止切换环境、猜测 URL 或扫描私有状态文件）。
- 命令路径在前、参数在后：`business projects domain <subcommand> ... --json` 或 `business projects blueprint <subcommand> ... --json`（由 `project-blueprint` 插件注册）。省略 `--project` / `--domain` 时按宿主调用上下文中的工作目录自动归属解析；在无宿主调用上下文的独立终端或跨目录场景下，**必须**显式传入 `--cwd .`（或 `--cwd <path>`）或 `--project <projectId>`（daemon 不会静默回退到自身 `process.cwd()`）。
- 服务端 RBAC 为唯一权限权威；遇 `403`（`permission-denied`）立即停止并简明说明权限缺口，不循环重试。若环境未部署 `project-blueprint` 插件，命令会明确返回未注册错误，直接向用户说明当前环境未启用业务蓝图插件即可。

## 三条硬规则

1. **先看任务和领域进展，按需查证原话**
   - **第一步（必做）**：先执行 `<cli> business projects domain overview --cwd . --json`（仅在 Teams 宿主注入调用上下文的会话中可省略 `--cwd .`；无宿主上下文的独立终端必须显式传 `--cwd .` / `--cwd <path>` 或 `--project <projectId>`）。大部分关于领域分工、上下游关系、当前目标、最新进展与契约变更的问题（约 70%）直接由 L0+L1 回答完毕，不再额外查询。
   - 已有 `relatedSessions[].projectSessionId` 就直接使用。否则用 `<cli> business projects domain sessions --cwd . --task <id> --compact --limit 5 --json` 定位会话，也可按领域筛选。
   - 缺原话时用 `<cli> business projects domain session-read --cwd . --session <id> --view qa --last-turns 8 --json`。需要中间进展或更早问答时，用 `--cursor` 原样传回 `progressCursor` 或 `nextCursor`，去掉视图和条数参数。仅核对工具记录时才按权限读取指定原生快照。

2. **强制带出处作答（无证据不臆测）**
   - 每个跨领域事实与结论都必须明确附带出处：**`所属领域`** + **`成员`** + **`时间`** + 对应 **`commit / PR / 任务 / sessionId`**（例如：`[auth 域 · alice · 2026-12-07 10:20 · commit abc1234 / session sess-42]`）。
   - 未在 L0/L1/L2/L3 查到明确记录的内容，直接说明“当前共享记录中暂无相关证据”并指出可补充的领域或成员，严禁凭代码印象或猜测补全结论。

3. **领域进展、目标与成员管理**
   - 用户要求同步本域排查结论、里程碑进展、阻塞项或契约变更时，调用：
     `<cli> business projects domain progress-update --cwd . --summary "<结论摘要>" [--highlights "<项1,项2>"] [--blockers "<阻塞>"] [--contract-changes "<变更>"] --json`
   - 用户要求基于最新活动和会话刷新领域进展时，调用：
     `<cli> business projects domain progress-update --cwd . --refresh [--daily] [--domain <key>] --json`
   - 用户要求新增、更新或删除领域目标（需 `project.manage` 或本域 Owner 权限）时，调用：
     - 新增/更新：`<cli> business projects domain goal-upsert --cwd . [--domain <key>] [--goal-id <id>] --title "<目标标题>" [--summary "<说明>"] [--status active|achieved|paused] [--target-date YYYY-MM-DD] --json`
     - 删除：`<cli> business projects domain goal-delete --cwd . [--domain <key>] --goal-id <id> --json`
   - 用户要求设置领域负责人、成员或通知渠道（需 `project.manage` 权限；`--owners`/`--members` 支持逗号分隔或重复传参，省略某项时保持既有配置不变，需显式清空时传 `--owners ""` 或 `--members ""`）时，调用：
     `<cli> business projects domain members-set --cwd . [--domain <key>] [--owners "<id1,id2>"] [--members "<id3,id4>"] [--channels-json '<json>'] --json`
   - 写操作返回 `status: "ok"` 即视为最终成功，简明反馈结果即可，不做多余回读。

## 命令速查

> 无宿主调用上下文的独立终端中，以下所有命令均须显式传入 `--cwd .`（或 `--cwd <path>`）或 `--project <projectId>`。

| 用途 | 命令 |
| --- | --- |
| L0+L1 领域全景与最新进展 | `<cli> business projects domain overview [--cwd .] [--project <id>] [--domain <key>] --json` |
| 定位会话 | `<cli> business projects domain sessions [--cwd .] [--project <id>] [--domain <key>] [--task <id>] [--compact] [--limit 5] --json` |
| 查阅脱敏对话 | `<cli> business projects domain session-read [--cwd .] [--project <id>] --session <id> [--view qa] [--last-turns 8] [--max-bytes 8192] --json` |
| 上报或刷新领域进展 | `<cli> business projects domain progress-update [--cwd .] [--project <id>] [--domain <key>] (--summary <text> \| --refresh [--daily]) --json` |
| 新增或更新领域目标 | `<cli> business projects domain goal-upsert [--cwd .] [--project <id>] [--domain <key>] [--goal-id <id>] --title <text> [--summary <text>] [--status active\|achieved\|paused] [--target-date YYYY-MM-DD] --json` |
| 删除领域目标 | `<cli> business projects domain goal-delete [--cwd .] [--project <id>] [--domain <key>] --goal-id <id> --json` |
| 设置领域负责人/成员/渠道 | `<cli> business projects domain members-set [--cwd .] [--project <id>] [--domain <key>] [--owners <ids>] [--members <ids>] [--channels-json <json>] --json` |
| 迁移已退场领域数据 | `<cli> business projects domain retired-migrate [--cwd .] [--project <id>] --from <old-key> --to <new-key> --json` |
| 归档已退场领域配置 | `<cli> business projects domain retired-archive [--cwd .] [--project <id>] --domain <old-key> --json` |
| 记录工程活动节点 | `<cli> business projects domain index-node [--cwd .] [--project <id>] [--domain <key>] --kind commit\|pr\|task --ref <ref> --title <text> --summary <text> [--sessions <ids>] [--files <paths>] --json` |
| 读取已发布蓝图快照 | `<cli> business projects blueprint get --project <id> [--blueprint <blueprintId>] --json` |
| 发布蓝图 JSON 快照 | `<cli> business projects blueprint publish --project <id> --input <json> --operation-id <id> [--expected-blueprint <id\|none>] --json` |
| 同步本地蓝图 YAML 到项目 | `<cli> business projects blueprint sync-local [--cwd .] [--project <id>] [--root <path>] [--subrepos <json>] --json` |

使用用户提问的语言（中文提问用简洁简体中文）回答；结论优先、结构清晰，除出处所需的领域名、成员名、时间及 commit/PR/任务/sessionId 外，不泄露内部协议片段、环境变量或原始 CLI 调试输出。

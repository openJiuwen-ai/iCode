// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Availability, DependencyEntry } from '../contract.js'


export type DependencySpec = Omit<DependencyEntry, 'availability' | 'detail'>

export const DEPENDENCY_CATALOG: readonly DependencySpec[] = [
  {
    id: 'core-bundle-host', name: 'Core BundleHost', category: 'framework', provider: 'src/client/core/bundle-host.ts',
    contract: '加载/卸载/升级、dataDir、callPlugin、5s/30s 时限、pluginScope/dependencies 校验', missingBehavior: 'Core 未运行则插件不存在；插件数据保留在 dataDir',
    required: true, designStatus: '已具备',
  },
  {
    id: 'client-ui-shell', name: '客户端 UI Shell', category: 'framework', provider: 'src/client/ui/app.tsx + Gateway',
    contract: 'navigation/page Slot 渲染 + mount(container) 契约 + POST /api/bundles/data-platform/call', missingBehavior: '页面不可用；插件后台采集不受影响',
    required: true, designStatus: '已具备',
  },
  {
    id: 'managed-flush', name: '受管后台调用能力（flush）', category: 'framework', provider: '框架（hostApi 5 的 config.dependencies.call）',
    contract: 'config.dependencies.call(target, input) 受管后台调用：插件 60s+抖动定时器经它驱动一轮 drain（采集 + 上行）', missingBehavior: '受管后台调用缺失 → 后台调度显式不可用（status.drain = trigger-only，依赖面板可见）；UI/命令面的手动上报不受影响',
    required: false, designStatus: '已具备',
  },
  {
    id: 'account-access', name: '身份与上行通道', category: 'plugin', provider: '平台插件 account-access（hostApi 5）',
    contract: "{action:'invoke', componentId, input}；令牌不出插件边界", missingBehavior: "callPlugin 失败 → auth:'plugin-missing'；未登录 → auth:'required'",
    required: true, designStatus: '已具备',
  },
  {
    id: 'data-server', name: '服务端对端', category: 'plugin', provider: '服务端组件 data-platform-server（02 文档）',
    contract: 'session.put / eventBatch.put / object.begin / object.verify / body.status 与查询命令', missingBehavior: "未加载或未成功响应 → 上行失败并保留队列；status 报 server:'unavailable'",
    required: true, designStatus: '已具备',
  },
  {
    id: 'obs-endpoint', name: '对象存储直传端点（OBS）', category: 'service', provider: '部署方（对象存储 endpoint，经服务端签发的上传票据给出）',
    contract: 'object.begin 签发的 UploadAccess 直传（POST 表单 / PUT raw），文件字节不经业务调用通道', missingBehavior: '不可达 → 正文直传路径显式 unavailable（blockedBy: obs-endpoint），索引上报不受影响，队列保留待重试',
    required: true, designStatus: '已具备',
  },
  {
    id: 'icode-sessions', name: 'iCode 会话目录', category: 'local-source', provider: 'iCode Runtime（外部产品，不在本仓库）',
    contract: 'sessions_root/<short_id>/session.json、trajectory/events.jsonl、mutations/<sha256>（只读，不取 writer 租约）', missingBehavior: "未配置 → collection:'unconfigured'，不猜测路径、不扫描用户主目录",
    required: true, designStatus: '待确认',
  },
  {
    id: 'icode-hooks', name: 'iCode Hook 配置', category: 'local-source', provider: 'iCode Runtime（<config_dir>/hooks）',
    contract: 'hooks.yaml 的 session_start/after_turn/session_end 条目', missingBehavior: '未探测到 iCode 安装绑定或 hook-management 不可用 → 不登记，自动会话触发不可用且显式可见',
    required: true, designStatus: '待确认',
  },
  {
    id: 'git', name: 'git 可执行文件', category: 'local-source', provider: '用户机器 / Git 安装',
    contract: '仓库身份由文件系统 `.git`/gitdir/commondir 解析，不依赖 git；git 只提供工作区状态采样所需的只读命令',
    missingBehavior: '缺失 → 工作区镜像等 git 派生事实显式不可用（GitUnavailableError/`git_unavailable`）；仓库发现、会话/事件与环境配置采集不受影响',
    required: true, designStatus: '待确认',
  },
  {
    id: 'filesystem', name: '文件系统语义', category: 'local-source', provider: 'OS',
    contract: '原子 rename、flush: true 落盘、fs.watch 事件（可能合并/丢失，需周期兜底）', missingBehavior: '不支持 flush → 显式失败，不静默降低持久化保证',
    required: true, designStatus: '已具备',
  },
  {
    id: 'kernel-lock', name: '内核锁可执行文件', category: 'local-source', provider: 'OS（Linux flock、macOS lockf、Windows PowerShell）',
    contract: '派生 helper 进程持有 OS 锁，随插件 dispose 终止', missingBehavior: '缺失 → 不降级为无锁运行：队列进入只读/停止 drain 的显式状态',
    required: false, designStatus: '已具备',
  },
  {
    id: 'business-origin', name: 'Hub / 业务站点 origin', category: 'service', provider: '部署方（businessUrl）',
    contract: '由 account-access 校验并持久化的 HTTPS origin', missingBehavior: "未配置 → auth:'not-configured'；不可达 → 退避重试并保留队列",
    required: true, designStatus: '已具备',
  },
  {
    id: 'queue-medium', name: '队列介质', category: 'build', provider: '插件自身（文件型队列，03 文档 §9.5）',
    contract: 'dataDir 内自实现：有界 + 原子写 + 显式丢弃；不引入 SQLite / 原生模块', missingBehavior: 'dataDir 不可创建 → 插件初始化显式失败',
    required: true, designStatus: '已决定',
  },
]

export function withAvailability(availability: Record<string, { availability: Availability; detail?: string }>): DependencyEntry[] {
  return DEPENDENCY_CATALOG.map(spec => {
    const actual = availability[spec.id] ?? { availability: 'unavailable' as const, detail: '本次运行未判定该依赖' }
    return { ...spec, ...actual }
  })
}

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { defineStatusPage, type StatusPageServices } from '@icode-teams/internal-data-tools/status-page'
import { ui } from '@icode-teams/plugin-sdk/ui'
import type {
  DataPlatformCommand, HookBindingState,
  HookEntryState, HookExecutionRow, HookStatus, LocalSessionRow, LocalSyncState,
  StatusProjection,
} from '../../contract.js'

export { CommandFailure, button, element, field, formatTime, section, formatSessionTime } from '@icode-teams/internal-data-tools/status-page'

export const ENDPOINT = '/api/bundles/data-platform/call'

export const COMPACT_LIMIT = 2
export const PAGE_SIZE = 10
export const STATUS_POLL_MS = 4_000
export const STATUS_IDLE_POLL_MS = 20_000

export const DIRECT_READ_ACTIONS: ReadonlySet<DataPlatformCommand['action']> = new Set([
  'status',
  'tasks.list',
  'queue.list',
])

export const AUTH_LABEL: Record<StatusProjection['auth'], string> = {
  ready: '已登录',
  required: '未登录',
  'plugin-missing': '身份插件未加载',
  'not-configured': '未配置业务站点',
}

export const SERVER_LABEL: Record<StatusProjection['server'], string> = {
  ready: '已连通',
  unavailable: '不可用',
  'plugin-missing': '服务端组件未加载',
}

export const HOOK_LABEL: Record<HookStatus['icode']['state'], string> = {
  installed: '已就绪', missing: '未安装', drifted: '内容被改动', disabled: '已停用', unconfigured: '未配置', unwritable: '无法写入', unsupported: '不支持',
}

export const HOOK_ENTRY_LABEL: Record<HookEntryState, string> = {
  installed: '正常', missing: '缺失', drifted: '内容被改动', conflict: '存在冲突', disabled: '已停用', unregistered: '未登记', stale: '已失效',
}

export const BINDING_LABEL: Record<HookBindingState, string> = {
  healthy: '正常', undeclared: '已取消接入', vanished: '路径已失效', unsupported: '安装点被旁路', unknown: '无法判断',
}

export const SYNC_LABEL: Record<LocalSyncState, string> = {
  unreported: '未上报', 'in-sync': '已同步', 'out-of-sync': '版本变化', unknown: '无法判定',
}

export const SYNC_CLASS: Record<LocalSyncState, string> = {
  'in-sync': `${ui.status} ${ui.statusSynced}`,
  'out-of-sync': ui.status,
  unreported: `${ui.status} ${ui.statusUnreported}`,
  unknown: `${ui.status} ${ui.statusUnknown}`,
}

export const START_LABEL: Record<LocalSessionRow['startedAtSource'], string> = {
  message: '首条消息时间', meta: 'meta.created_at', file: '文件 mtime（前两者缺失）',
}

export const UPDATE_LABEL: Record<LocalSessionRow['updatedAtSource'], string> = {
  meta: 'meta.updated_at', file: '文件 mtime',
}

export const EXECUTION_LABEL: Record<HookExecutionRow['state'], string> = {
  queued: '排队中', running: '执行中', completed: '已完成', failed: '失败', timeout: '超时', cancelled: '已取消',
}

export type PageServices = StatusPageServices<DataPlatformCommand, StatusProjection>

export const { createInvoke, createPageRoot } = defineStatusPage<DataPlatformCommand, StatusProjection>({
  endpoint: ENDPOINT,
  tracePrefix: 'data.platform',
  status: { action: 'status' },
  direct: command => DIRECT_READ_ACTIONS.has(command.action) ||
    ((command.action === 'local.sessions' || command.action === 'local.sources') && command.cached === true),
  intervalMs: STATUS_IDLE_POLL_MS,
  active: {
    intervalMs: STATUS_POLL_MS,
    test: projection => projection.sync.running
      || projection.queue.sending > 0
      || (projection.tasks?.categories.session.waiting ?? 0) > 0
      || (projection.tasks?.categories.session.queued ?? 0) > 0
      || (projection.tasks?.categories.session.running ?? 0) > 0,
  },
})

export const formatBytes = (value: number): string => (value < 1024 ? `${value} B` : value < 1024 * 1024 ? `${(value / 1024).toFixed(1)} KiB` : `${(value / 1024 / 1024).toFixed(1)} MiB`)

export const PRESENTATION_STYLE = `
#data-platform .ui-split-main,#data-platform .ui-split-side,#data-platform-settings .ui-list{min-width:0}
#data-platform .ui-section,#data-platform-settings .ui-section{display:flex;flex-direction:column;gap:var(--ui-space-inner)}
#data-platform .ui-section h4,#data-platform-settings .ui-section h3{margin:0}
#data-platform .ui-section p,#data-platform-settings .ui-section p{margin:0;line-height:1.6;overflow-wrap:anywhere}
#data-platform .ui-note,#data-platform-settings .ui-note{min-width:0;overflow-wrap:anywhere}
#data-platform .ui-actions,#data-platform-settings .ui-actions{flex-wrap:wrap;gap:var(--ui-space-1)}
#data-platform .ui-field,#data-platform-settings .ui-field{min-width:0}
#data-platform .ui-field>input,#data-platform-settings .ui-field>input{min-width:0;max-width:100%;box-sizing:border-box}
#data-platform .dp-info-tip{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;margin-left:4px;border-radius:999px;font-size:11px;font-style:normal;color:var(--ui-color-muted);background:var(--ui-color-fill);cursor:help;vertical-align:middle;flex:none}
#data-platform .dp-label-row{display:inline-flex;align-items:center;gap:4px}
#data-platform .dp-session-toolbar{align-items:flex-end}
#data-platform .dp-sync-auth-alert,#data-platform-settings .dp-sync-auth-alert{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:var(--ui-space-2);padding:var(--ui-space-2) var(--ui-space-3);border:1px solid var(--ui-color-danger);border-radius:var(--ui-radius);background:var(--ui-color-danger-soft);color:var(--ui-color-danger);font-size:var(--ui-font-size-caption);line-height:1.5}
#data-platform .dp-task-summary{display:flex;flex-direction:column;gap:2px;min-width:0;white-space:nowrap;font-size:var(--ui-font-size-caption)}
#data-platform .dp-task-subject{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--ui-font-size-caption);color:var(--ui-color-muted)}
`

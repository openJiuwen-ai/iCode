// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionOwner } from './native-session.js'
import type { WorkLaunchAuthority, WorkLaunchIntent } from './work-launch.js'

export type WorkReportSource = { sessionId: string; cwd: string; owner: SessionOwner; launch?: { requestId: string; componentId: string } }
export interface WorkReportScope { projectId: string; business: WorkLaunchIntent['business'] }
export interface ReportedWorkSession extends WorkReportScope {
  associationId: string
  subject: string
  native: SessionOwner & { sessionId: string; cwd: string }
  source: WorkReportSource
  reportedAt: string
  operationId: string
}
export interface WorkSessionReport extends WorkReportScope {
  action: 'work.session.report'
  expectedAuthority: WorkLaunchAuthority
  operationId: string
  source: WorkReportSource
}
const text = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 4096 && !/[\p{Cc}\p{Cs}]/u.test(v)
const ADAPTER_ID_PATTERN = /^[a-z][a-z0-9-]*$/
export function checkedWorkReportSource(value: unknown): WorkReportSource {
  const v = value as Record<string, unknown> | null
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid session source')
  const owner = v.owner as SessionOwner | undefined
  const launch = v.launch as { requestId: string; componentId: string } | undefined
  if (launch !== undefined && (!launch || Object.keys(launch).sort().join(',') !== 'componentId,requestId' || !text(launch.requestId) || !text(launch.componentId))) throw new Error('Invalid launch locator')
  if (Object.keys(v).filter(key => key !== 'launch').sort().join(',') === 'cwd,owner,sessionId' && text(v.sessionId) && text(v.cwd) && owner
    && Object.keys(owner).sort().join(',') === 'adapterId,environment,instanceId' && typeof owner.adapterId === 'string' && ADAPTER_ID_PATTERN.test(owner.adapterId) && owner.environment === 'local' && text(owner.instanceId)) return v as unknown as WorkReportSource
  throw new Error('Session must identify an exact native collaboration Agent session, directory and owner')
}
export const sessionReportOption = { name: 'session', type: 'string' as const, description: 'Optional native session association after a successful report (JSON). Use {sessionId,cwd,owner:{adapterId,instanceId,environment:"local"}}.' }

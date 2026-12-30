// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedClientRequestIdentity, type CallClientPlugin } from '../../../../../framework/shared/plugin-contracts/calls.js'
import type { PluginCliResult } from '../../../../../framework/shared/plugin-contracts/cli-contribution.js'
import { checkedWorkReportSource, type WorkReportScope } from './work-report.js'

export type ProgressScopeResolver = (command: unknown) => (WorkReportScope & { operationId: string }) | undefined

export async function withProgressSession<T extends { action: string; values: unknown }>(
  input: T, businessUrl: string | undefined, call: CallClientPlugin,
  execute: (input: T, observe: (command: unknown) => void) => Promise<PluginCliResult>,
  resolveScope: ProgressScopeResolver = progressScope,
): Promise<PluginCliResult> {
  const values = input.values as Record<string, unknown> | undefined
  if (!values || !Object.hasOwn(values, 'session')) return execute(input, () => {})
  let source, identity
  try {
    if (typeof values.session !== 'string' || values.session.length > 8192) throw new Error('Invalid --session JSON')
    source = checkedWorkReportSource(JSON.parse(values.session))
    if (!businessUrl) throw new Error('Business service binding unavailable')
    identity = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
  } catch (error) { return { status: 'rejected', error: { code: 'invalid-input', message: String(error) } } }
  const businessValues = { ...values }; delete businessValues.session
  let report: (WorkReportScope & { operationId: string }) | undefined
  const result = await execute({ ...input, values: businessValues }, command => {
    report = resolveScope(command)
    if (!report) throw Object.assign(new Error('--session is only supported on progress, question, conclusion or project continuation writes'), { status: 400 })
  })
  if (result.status !== 'ok' || !report) return result
  const businessResult = result.value as { state?: string } | null
  if (businessResult?.state && businessResult.state !== 'succeeded') return result
  try {
    const current = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
    if (current.subject !== identity.subject || current.serviceBindingId !== identity.serviceBindingId) throw new Error('Account changed after the business write; association was not attempted')
    const association = await call('agent-management', { action: 'work.session.report', ...report, source, expectedAuthority: { subject: identity.subject, serviceBinding: new URL(businessUrl!).href } })
    return { ...result, value: { ...(result.value && typeof result.value === 'object' ? result.value : { businessResult: result.value }), sessionAssociation: { status: 'saved', association } } }
  } catch (error) {
    return { ...result, value: { ...(result.value && typeof result.value === 'object' ? result.value : { businessResult: result.value }), sessionAssociation: { status: 'failed', message: error instanceof Error ? error.message : String(error), recovery: 'Business report saved. Retry the same operation and --session to retry association; do not create a second progress entry.' } } }
  }
}

export function progressScope(command: unknown): (WorkReportScope & { operationId: string }) | undefined {
  const c = command as Record<string, unknown>
  if (!c || typeof c.projectId !== 'string' || typeof c.operationId !== 'string') return undefined
  const componentId = 'team-collaboration'
  let purpose: string, objects: Array<{ type: string; id: string }>
  if (['progress.add', 'question.add', 'result.submit'].includes(String(c.action)) && typeof c.taskId === 'string' && typeof c.nodeId === 'string') {
    purpose = 'task-node'; objects = [{ type: 'task', id: c.taskId }, { type: 'node', id: c.nodeId }]
  } else if (['mission.progress.add', 'mission.resource.save'].includes(String(c.action)) && typeof c.missionId === 'string') {
    purpose = 'mission-work'; objects = [{ type: 'mission', id: c.missionId }, ...(typeof c.nodeId === 'string' ? [{ type: 'node', id: c.nodeId }] : [])]
  } else if (c.action === 'project.work.update' && typeof c.workId === 'string') {
    purpose = 'project-stage'; objects = [{ type: 'project-work', id: c.workId }]
  } else if (['release.plan', 'release.record', 'release.observe', 'release.evidence', 'release.issue', 'release.confirm'].includes(String(c.action)) && typeof c.versionId === 'string') {
    purpose = c.action === 'release.plan' ? 'plan-version' : c.action === 'release.confirm' ? 'verify-feature' : c.action === 'release.record' ? 'prepare-release' : 'track-release'
    objects = [{ type: 'version', id: c.versionId }, ...(typeof c.featureId === 'string' ? [{ type: 'feature', id: c.featureId }] : []), ...(typeof c.releaseId === 'string' ? [{ type: 'release', id: c.releaseId }] : [])]
  } else return undefined
  return { projectId: c.projectId, operationId: c.operationId, business: { componentId, purpose, objects } }
}

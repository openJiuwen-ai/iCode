// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { checkedClientRequestIdentity, type CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { forkMode, type ProjectSessionForkReceipt, type ProjectSessionTextPage } from '@icode-teams/internal-session-ui/session-sharing'
import type { ContextPackagePlan, ContextPackageReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import { withTaskConversation, withTaskSessionImportMapping } from './task-session-mapping.js'

const MAX_CONTEXT_PREPARE_STEPS = 16
const CONTEXT_PREPARE_BUDGET_MS = 20_000

const record = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid task fork value')
  return v as Record<string, unknown>
}
const canonical = (v: unknown): string => JSON.stringify(v, (_, x: unknown) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a],[b]) => a.localeCompare(b))) : x)

export async function taskSessionFork(input: Record<string, unknown>, call: CallClientPlugin, businessUrl: string, hasSessionManagement: () => boolean = () => true) {
  if (!hasSessionManagement()) {
    throw Object.assign(new Error('session-management plugin is not installed or unavailable'), { status: 503 })
  }
  const prepare = input.action === 'task.session.fork.prepare'
  const isGet = input.action === 'task.session.fork.get'
  const sortedKeys = Object.keys(input).filter(key => !prepare || !['snapshotId','mode','textVersion'].includes(key)).sort().join(',')
  if (prepare) forkMode(input)
  const validKeys = prepare ? sortedKeys === 'action,configuration,directory,owner,projectId,requestId,sessionId,targetScope' : sortedKeys === 'action,projectId,requestId'
  if (!validKeys || typeof input.requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.requestId)) {
    throw Object.assign(new Error('Invalid task fork request'), { status: 400 })
  }
  const identity = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' })), serviceBinding = new URL(businessUrl).href
  if (identity.serviceBindingId !== 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex')) throw new Error('Account service binding changed')
  const checkIdentity = async () => {
    if (canonical(checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))) !== canonical(identity)) throw new Error('Account changed')
  }
  const peer: CallClientPlugin = async (componentId, command) => {
    if (componentId === 'account-access' || componentId === 'session-management') return call(componentId, command)
    await checkIdentity()
    const value = await call(componentId, command)
    await checkIdentity()
    return value
  }
  const forward = (command: Record<string, unknown>) => call('account-access', { action: 'invoke-bound', expectedIdentity: identity, componentId: 'team-collaboration-server', input: command, timeoutMs: 25_000 })
  const { projectId, requestId } = input
  const authorize = () => forward({ action: 'task.session.fork.binding.get', projectId, requestId })


  const fixed = record(prepare ? await forward({ action: 'task.session.fork.bind', projectId, requestId, request: input }) : await authorize())
  const { targetScope, ...nativeInput } = fixed
  const scope = record(targetScope), authority = { subject: identity.subject, serviceBinding }
  const qa = fixed.mode === 'qa'
  const load = input.action === 'task.session.fork.load' || input.action === 'task.session.fork.open'
  let native: ProjectSessionForkReceipt | undefined
  if (!qa) {
    native = await peer('session-management', prepare
      ? { ...nativeInput, action: 'project-session.fork.prepare', expectedIdentity: identity }
      : { action: isGet ? 'project-session.fork.get' : 'project-session.fork.load', projectId, requestId, expectedIdentity: identity }) as ProjectSessionForkReceipt
    if (isGet || !native.historyLoaded || !native.native || !native.projectSessionId) return native
    if (!native.nativeImport) throw new Error('Native history has no import receipt')
  }
  const args = { requestId, expectedAuthority: authority }
  const sessionId = String(fixed.sessionId), version = String(fixed.textVersion)
  const result = (context: ContextPackageReceipt) => {
    if (native) return { ...native, taskContext: context }
    const loaded = !!context.native && context.context === 'loaded'
    const failed = context.context === 'failed' || context.context === 'unsupported' || context.preparation === 'failed' || context.start === 'failed'
    const stage = failed ? 'failed' : loaded ? context.start === 'started' ? 'opened' : 'loaded'
      : context.context === 'awaiting-read' || context.context === 'unknown' || context.start === 'unknown' ? 'load-unknown' : context.preparation
    return {
      requestId, projectId, forkMode: 'context-package', sourceText: { sessionId, version },
      directory: fixed.directory, owner: fixed.owner, configuration: fixed.configuration, historyLoaded: loaded,
      stage, native: context.native, handoff: context.handoff, diagnostic: context.diagnostic, taskContext: context,
    }
  }
  let context: ContextPackageReceipt | undefined
  let preparePlan: ContextPackagePlan | undefined
  if (qa && !prepare) context = await peer('agent-management', { action: 'context.get', ...args }) as ContextPackageReceipt | undefined
  if (isGet && !context) {
    throw new Error('Task context is not prepared')
  }
  if (!context || context.preparation === 'preparing' && !isGet) {
    const prepared = record(await forward({ action: 'task.continuation.prepare', scope, requestId, snapshotId: null, directory: fixed.directory, owner: fixed.owner, configuration: fixed.configuration }))
    const plan = prepared.plan as ContextPackagePlan
    let mapped: ContextPackagePlan
    if (native?.nativeImport) {
      mapped = withTaskSessionImportMapping(plan, native.nativeImport.mapping)
    } else {
      const page = await peer('session-management', { action: 'project-session.text.read', projectId, sessionId, view: 'qa', version, lastTurns: 16, maxBytes: 12288, expectedIdentity: identity }) as ProjectSessionTextPage
      if (plan.manifest.inlineContext.value.historySessionId !== sessionId) throw new Error('Task history source changed')
      mapped = withTaskConversation(plan, page)
    }
    preparePlan = mapped
    const command = { action: 'context.prepare', ...args, plan: mapped, ...(native ? { resume: native.native } : {}) }
    const deadline = Date.now() + CONTEXT_PREPARE_BUDGET_MS
    context = await peer('agent-management', command) as ContextPackageReceipt
    for (let step = 1; context.preparation === 'preparing' && step < MAX_CONTEXT_PREPARE_STEPS && Date.now() < deadline; step++) {
      context = await peer('agent-management', command) as ContextPackageReceipt
    }
  }
  if (context.association.status === 'linked' && qa && context.native) {
    const assignment = record(await peer('session-management', { action: 'project-session.assignment.get', sessionId: context.native.sessionId, nativeOwner: context.owner, expectedIdentity: identity }))
    return { ...result(context), projectSessionId: assignment.bindingId }
  }
  if (context.preparation !== 'prepared' || context.association.status === 'linked') return result(context)
  if (load && context.start !== 'started') {
    await forward({ action: 'task.continuation.get', projectId, requestId, requireCurrent: true })
    context = await peer('agent-management', { action: 'context.load', ...args }) as ContextPackageReceipt
  }
  if (native && context.native && canonical(context.native) !== canonical(native.native)) throw new Error('Task context native session changed')
  if (context.context === 'inherited') throw new Error('原生记录已恢复，尚未确认读取最新任务上下文。')
  if (!context.native || context.context !== 'loaded' || context.start !== 'started') return result(context)
  await authorize()
  const child = native ? { bindingId: native.projectSessionId } : record(await peer('session-management', {
    action: 'project-session.assign', projectId, sessionId: context.native.sessionId, nativeOwner: context.owner,
    continuedFromText: { sessionId, textVersion: version, requestId }, expectedIdentity: identity,
  }))
  const roundId = (preparePlan?.manifest ?? context.manifest).inlineContext.value.roundId ?? null
  await forward({ action: 'task.session.link', scope, sessionId: child.bindingId, roundId, operationId: 'fork-link:' + requestId })
  const linked = await peer('agent-management', { action: 'context.link', ...args, associationId: scope.linkId }) as ContextPackageReceipt
  return { ...result(linked), projectSessionId: child.bindingId }
}

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { checkTaskSessionDates } from '../../contracts/task-session-query.js'
import { queryMatch } from './task-session-query.js'
import type { CallClientPlugin, ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { checkedClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import type { ClientComponents } from '@icode-teams/plugin-sdk/host'
import type { ContextPackageReceipt, ContextPackagePlan, ContextResumeAvailability } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import { taskSessionFork } from './task-session-fork.js'

const openedReceiptOnError = new WeakMap<object, ContextPackageReceipt>()

export function openedReceiptFromError(error: unknown): ContextPackageReceipt | undefined {
  return error && typeof error === 'object' ? openedReceiptOnError.get(error) : undefined
}

export function hasSessionManagementPlugin(components?: ClientComponents): boolean {
  return components === undefined
    ? true
    : components.getSnapshot().components.some(component => component.id === 'session-management' && component.active)
}

export function hasDataPlatformPlugin(components?: ClientComponents): boolean {
  return components === undefined
    ? true
    : components.getSnapshot().components.some(component => component.id === 'data-platform' && component.active)
}

const object = (v: unknown): Record<string, unknown> => { if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid task context command'); return v as Record<string, unknown> }
const checkedOwner = (value: unknown) => {
  const owner = object(value)
  exact(owner, 'adapterId,instanceId,environment')
  if (typeof owner.adapterId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(owner.adapterId) || owner.environment !== 'local' || typeof owner.instanceId !== 'string' || !owner.instanceId) throw new Error('Select the exact local Agent source instance')
  return owner
}
const exact = (value: Record<string, unknown>, keys: string) => { if (Object.keys(value).sort().join(',') !== keys.split(',').sort().join(',')) throw new Error('Invalid task context fields') }
const stableJson = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
export const isTaskSessionAction = (input: unknown) => {
  const action = (input as { action?: unknown } | undefined)?.action
  if (action === 'task.context.get' && !!input && typeof input === 'object' && 'scope' in input) return false
  return typeof action === 'string' && (action.startsWith('task.session.') || action.startsWith('task.continuation.') || action.startsWith('task.context.') || action === 'context.authorize')
}

export interface TaskSessionPrefetchedContext {
  selectedDirectory?: { projectId: string; bindingId: string; revision: number; selectionRevision: number }
  preparedPlan?: { requestId: string; plan: ContextPackagePlan }
  onPreparedPlan?: (requestId: string, plan: ContextPackagePlan) => void
}

export async function taskSessionAction(raw: unknown, call: CallClientPlugin, businessUrl?: string, originalRequestId?: string, verifiedIdentity?: ClientRequestIdentity, prefetched?: TaskSessionPrefetchedContext, components?: ClientComponents): Promise<unknown> {
  const input = object(raw), action = String(input.action)
  const hasSessionManagement = () => hasSessionManagementPlugin(components)
  const hasDataPlatform = () => hasDataPlatformPlugin(components)
  if (originalRequestId !== undefined && (action !== 'task.context.resume.prepare' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(originalRequestId))) throw new Error('Invalid original task context request')
  if (!businessUrl) throw new Error('Business service binding is required')
  if (['task.session.fork.prepare','task.session.fork.get','task.session.fork.load','task.session.fork.open'].includes(action)) return taskSessionFork(input, call, businessUrl, hasSessionManagement)
  const identity = (action === 'context.authorize' || action === 'task.context.materials') && input.expectedIdentity !== undefined
    ? checkedClientRequestIdentity(input.expectedIdentity)
    : verifiedIdentity && ['task.context.initial.prepare', 'task.context.resume.prepare', 'task.context.load', 'task.context.get', 'task.context.reconcile', 'task.context.review'].includes(action)
      ? checkedClientRequestIdentity(verifiedIdentity)
      : checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
  const serviceBinding = new URL(businessUrl).href
  if (identity.serviceBindingId !== 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex')) throw new Error('Account service binding changed')
  const forward = (command: unknown) => call('account-access', { action: 'invoke-bound', expectedIdentity: identity, componentId: 'team-collaboration-server', input: command, timeoutMs: 25_000 })
  const checkIdentity = async () => {
    const current = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
    if (current.subject !== identity.subject || current.serviceBindingId !== identity.serviceBindingId) throw new Error('Account request identity changed')
  }
  const peer = (componentId: string, command: Record<string, unknown>) => call(componentId, command)
  const sessionManagement = (command: Record<string, unknown>) => {
    if (!hasSessionManagement()) throw Object.assign(new Error('session-management plugin is not installed or unavailable'), { status: 503 })
    return peer('session-management', { ...command, expectedIdentity: identity })
  }
  const data = (command: Record<string, unknown>) => {
    if (!hasDataPlatform()) throw Object.assign(new Error('data-platform plugin is not installed or unavailable'), { status: 503 })
    return peer('data-platform', { ...command, expectedIdentity: identity })
  }
  const checkTrialDirectory = (trialBasis: unknown, binding: { bindingId?: unknown; revision?: unknown } | undefined, selectionRevision: unknown) => {
    if (trialBasis === undefined || trialBasis === null) return
    const trial = object(trialBasis)
    if (trial.directory === null) throw new Error('本轮模板试运行未固定工作目录；请先设置目录并重新创建试运行。')
    const fixed = { ...object(trial.directory) }
    if (typeof fixed.repositoryId === 'string') delete fixed.repositoryId
    if (Object.keys(fixed).sort().join(',') !== 'bindingId,expectedRevision,selectionRevision' || typeof fixed.bindingId !== 'string' || !Number.isSafeInteger(fixed.expectedRevision) || !Number.isSafeInteger(fixed.selectionRevision)) throw new Error('模板试运行的固定目录依据无效。')
    if (!binding || binding.bindingId !== fixed.bindingId || binding.revision !== fixed.expectedRevision || selectionRevision !== fixed.selectionRevision) throw new Error('模板试运行的工作目录或选择已变化；请重新创建试运行。')
  }
  const selectedBinding = async (projectId: unknown, workspaceId?: unknown, trialBasis?: unknown) => {
    if (typeof projectId !== 'string' || !projectId) throw new Error('Project scope is required')
    const inventory = object(await peer('project-management', { action: 'binding.list', projectId, expectedIdentity: identity }))
    const selection = object(inventory.selection)
    if (inventory.contractVersion !== 1 || !Array.isArray(inventory.bindings)) throw new Error('Invalid directory inventory')
    const bindings = inventory.bindings.map(object)
    if (bindings.some(binding => binding.projectId !== projectId || typeof binding.bindingId !== 'string' || !binding.bindingId || !Number.isSafeInteger(binding.revision) || Number(binding.revision) < 1)) throw new Error('Directory inventory belongs to a different project')
    const selected = bindings.filter(binding => binding.bindingId === selection.bindingId)
    if (selected.length > 1) throw new Error('Ambiguous selected project directory')
    const binding = selected[0]
    if (workspaceId !== undefined && (!binding || workspaceId !== binding.bindingId)) throw new Error('workspaceId must be the currently selected project binding ID')
    checkTrialDirectory(trialBasis, binding, selection.revision)
    return binding
  }
  if (action === 'task.session.options' || action === 'task.session.resume' || action === 'task.context.resume.prepare') {
    exact(input, action === 'task.session.options' ? ['action','scope',...['cursor','query','from','before'].filter(key=>input[key]!==undefined)].join(',') : action === 'task.context.resume.prepare' ? 'action,scope,owner,sessionId,requestId' : 'action,scope,owner,sessionId')
    if (action === 'task.session.options') { checkTaskSessionDates(input); if(input.query!==undefined && (typeof input.query!=='string' || !input.query.trim() || input.query.length>240 || input.query.includes('\0'))) throw Object.assign(new Error('Invalid session title query'),{status:400}) }
    if (input.cursor !== undefined && (typeof input.cursor !== 'string' || input.cursor.length > 4096)) throw new Error('Invalid native session cursor')
    const scope = object(input.scope)
    const nodeContext = object(await forward({ contractVersion: 1, action: scope.nodeId === undefined ? 'task.context.get' : 'node.context.get', scope: { projectId: scope.projectId, taskId: scope.taskId, ...(scope.nodeId === undefined ? {} : { nodeId: scope.nodeId }) } }))
    let binding: Record<string, unknown> | undefined
    let resolved: Record<string, unknown>
    let nativeSource: Record<string, unknown> | undefined
    if (action === 'task.session.options') {
      binding = await selectedBinding(scope.projectId, undefined, nodeContext.trialBasis)
      if (!binding) return { directory: null, instances: [], sources: [], directoryStatus: 'not-configured' }
      resolved = object(await peer('project-management', { action: 'binding.resolve', projectId: scope.projectId, bindingId: binding.bindingId, expectedRevision: binding.revision, expectedIdentity: identity }))
    } else {
      const association = object(await forward({action:'task.session.get',scope}))
      if (typeof association.projectSessionId !== 'string') throw new Error('Task association has no project session')
      const bound = object(await sessionManagement({action:'project-session.get',projectId:scope.projectId,sessionId:association.projectSessionId}))
      if (bound.ownerId !== identity.subject) throw new Error('Only the original owner can resume this native session')
      const local = object(await data({ action: 'shared-session.queue.status' }))
      const source = Object.values(object(local.sources)).map(object).find(item => item.streamId === bound.streamId)
      nativeSource = source ? object(source.identity) : undefined
      if (!nativeSource || nativeSource.nativeSessionId !== input.sessionId) throw new Error('This original session is not available on this device')
      const originalOwner = checkedOwner(nativeSource.nativeOwner), supplied = checkedOwner(input.owner)
      if (['adapterId','instanceId','environment'].some(key => originalOwner[key] !== supplied[key])) throw new Error('source-owner-changed: original session belongs to another iCode instance')
      const original = object(await peer('agent-management', { action: 'work.native.directory', owner: originalOwner, sessionId: input.sessionId }))
      if (original.sessionId !== input.sessionId || typeof original.cwd !== 'string') throw new Error('The original native directory is unavailable')
      const inventory = object(await peer('project-management', { action: 'binding.list', projectId: scope.projectId, expectedIdentity: identity }))
      if (inventory.contractVersion !== 1 || !Array.isArray(inventory.bindings)) throw new Error('Invalid directory inventory')
      let originalDirectory: Record<string, unknown> | undefined
      if (originalRequestId !== undefined) {
        const saved = object(await forward({ action: 'task.continuation.get', projectId: scope.projectId, requestId: originalRequestId })), plan = object(saved.plan), inline = object(object(object(plan.manifest).inlineContext).value)
        if (saved.subject !== identity.subject || saved.requestId !== originalRequestId || plan.projectId !== scope.projectId || inline.taskId !== scope.taskId || inline.nodeId !== scope.nodeId || inline.linkId !== scope.linkId || stableJson(plan.owner) !== stableJson(originalOwner)) throw new Error('Original task context association changed')
        originalDirectory = object(plan.directory)
        if (typeof originalDirectory.bindingId !== 'string' || !originalDirectory.bindingId || !Number.isSafeInteger(originalDirectory.expectedRevision) || Number(originalDirectory.expectedRevision) < 1) throw new Error('Invalid original task directory binding')
      }
      const candidates = inventory.bindings.map(object).filter(item => item.projectId === scope.projectId && (originalDirectory ? item.bindingId === originalDirectory.bindingId : item.root === original.cwd))
      if (candidates.length > 1) throw new Error('The original native directory has ambiguous project bindings')
      binding = candidates[0]
      if (!binding) throw new Error('The original local directory binding is not available on this device')
      if (originalDirectory) binding = { ...binding, revision: originalDirectory.expectedRevision }
      const trial = nodeContext.trialBasis == null ? undefined : object(object(nodeContext.trialBasis).directory)
      if (trial && originalDirectory && (trial.bindingId !== originalDirectory.bindingId || trial.expectedRevision !== originalDirectory.expectedRevision)) throw new Error('Original task trial directory basis changed')
      if (trial) binding = { ...binding, revision: trial.expectedRevision }
      resolved = object(await peer('project-management', { action: 'binding.verify-snapshot', projectId: scope.projectId, bindingId: binding.bindingId, revision: binding.revision, root: original.cwd, expectedIdentity: identity }))
    }
    if (resolved.valid !== true || typeof resolved.root !== 'string') throw new Error(`Project directory is unavailable: ${String(resolved.diagnostic ?? resolved.reason)}`)
    const listing = object(await peer('agent-management', { action: 'work.instances' }))
    const instances = listing.instances as Array<{ owner: Record<string, unknown>; name: string; selected?: boolean; disabledReason?: string }>
    if (!Array.isArray(instances)) throw new Error('Invalid iCode instance inventory')
    const selected = action === 'task.session.options' ? instances.filter(item => item.selected) : instances.filter(item => ['adapterId','instanceId','environment'].every(key => object(item.owner)[key] === object(input.owner)[key]))
    if (selected.length !== 1 || selected[0].disabledReason) throw new Error('Select an available iCode instance in Agent management')
    const owner = checkedOwner(selected[0].owner)
    const directory = { bindingId: binding.bindingId, expectedRevision: binding.revision }
    if (action !== 'task.session.options') {
      const supplied = checkedOwner(input.owner)
      if (['adapterId','instanceId','environment'].some(key => owner[key] !== supplied[key])) throw new Error('The selected iCode instance changed')
      if (action === 'task.context.resume.prepare') {
        if (typeof input.requestId !== 'string' || !input.requestId || input.requestId.length > 256) throw new Error('Invalid continuation request identity')
        const original = object(await peer('agent-management', { action: 'work.native.configuration', returnToTerminal: true, owner, sessionId: input.sessionId, cwd: resolved.root }))
        if (original.status === 'already-open') {
          if (original.sessionId !== input.sessionId || original.cwd !== resolved.root) throw new Error('The occupied original session identity changed')
          if ((original.focus !== 'focused' && original.focus !== 'manual') || typeof original.message !== 'string' || !original.message) throw new Error('无法核验切换原终端的结果。')
          const availability: ContextResumeAvailability = { status: 'already-open', requestId: input.requestId, context: 'not-refreshed', native: { sessionId: original.sessionId as string, cwd: resolved.root }, focus: original.focus, message: original.message }
          return availability
        }
        const configuration = object(original.configuration)
        if (Object.keys(configuration).sort().join(',') !== 'model,role' || typeof configuration.role !== 'string' || !configuration.role || typeof configuration.model !== 'string' || !configuration.model) throw new Error('The original native configuration is unavailable')
        const fixed = object(await forward({ action: 'task.continuation.prepare', scope, requestId: input.requestId, snapshotId: null, owner, directory, configuration }))
        const plan = fixed.plan as ContextPackagePlan
        return peer('agent-management', { action: 'context.prepare', requestId: input.requestId, expectedAuthority: { subject: identity.subject, serviceBinding }, plan, resume: { sessionId: input.sessionId, cwd: resolved.root } })
      }
      await checkIdentity()
      return peer('agent-management', { action: 'work.native.resume', owner, sessionId: input.sessionId, cwd: resolved.root })
    }
    const defaults = object(await peer('agent-management', { action: 'work.defaults', owner }))
    const filter=createHash('sha256').update(stableJson([identity,scope,owner,resolved.root,input.query ?? null,input.from ?? null,input.before ?? null])).digest('hex')
    let cursor: string | undefined
    if(input.cursor!==undefined) {
      let saved: unknown
      try{saved=JSON.parse(Buffer.from(input.cursor as string,'base64url').toString('utf8'))}catch{throw Object.assign(new Error('Invalid session query cursor'),{status:400})}
      if(!Array.isArray(saved)||saved.length!==2||saved[0]!==filter||typeof saved[1]!=='string'||!saved[1])throw Object.assign(new Error('Session query scope or filter changed'),{status:409})
      cursor=saved[1]
    }
    const sessions = object(await peer('agent-management', { action: 'work.native.list', owner, cwd: resolved.root, ...(cursor === undefined ? {} : {cursor}) }))
    if (!Array.isArray(sessions.sessions) || sessions.sessions.length>100 || sessions.cursor!==undefined && (typeof sessions.cursor!=='string'||!sessions.cursor||sessions.cursor.length>2048)) throw new Error('Invalid native session inventory')
    let timeUnknownCount=0,titleUnknownCount=0
    const sources=sessions.sessions.map(object).filter(s=>{
      if(typeof s.id!=='string'||!s.id||typeof s.cwd!=='string'||s.cwd!==resolved.root||s.title!==undefined&&typeof s.title!=='string')throw new Error('Invalid native session candidate')
      if(input.query!==undefined){if(s.title===undefined){titleUnknownCount++;return false};if(!queryMatch(input.query as string,s.title as string))return false}
      if(input.from!==undefined||input.before!==undefined){if(typeof s.updatedAt!=='string'||!Number.isFinite(Date.parse(s.updatedAt))){timeUnknownCount++;return false};if(input.from!==undefined&&Date.parse(s.updatedAt)<Date.parse(input.from as string)||input.before!==undefined&&Date.parse(s.updatedAt)>=Date.parse(input.before as string))return false}
      return true
    }).map(s=>({sessionId:s.id,workspaceId:binding.bindingId,title:s.title,owner,...(s.updatedAt===undefined?{}:{updatedAt:s.updatedAt})}))
    await checkIdentity()
    return { directory, directoryStatus: 'ready', instances: [{ owner, name: selected[0].name, configuration: defaults.configuration }], sources,hasMore:!!sessions.cursor,timeUnknownCount,titleUnknownCount,...(sessions.cursor?{nextCursor:Buffer.from(JSON.stringify([filter,sessions.cursor])).toString('base64url')}:{}) }

  }
  if (action === 'context.authorize') {
    exact(input, input.expectedIdentity === undefined ? 'action,projectId,requestId' : 'action,expectedIdentity,projectId,requestId')
    const result = object(await forward({ action: 'task.continuation.get', projectId: input.projectId, requestId: input.requestId }))
    if (result.subject !== identity.subject) throw new Error('Task context account changed')
    return { subject: result.subject, serviceBinding }
  }
  if (action === 'task.context.materials') {
    exact(input, input.expectedIdentity === undefined ? 'action,projectId,taskId' : 'action,expectedIdentity,projectId,taskId')
    if (typeof input.projectId !== 'string' || !input.projectId || typeof input.taskId !== 'string' || !input.taskId) throw new Error('Task context materials scope is required')
    const page = object(await forward({ contractVersion: 1, action: 'task.material.list', scope: { projectId: input.projectId, taskId: input.taskId }, input: { limit: 50 } }))
    if (page.contractVersion !== 1 || !Array.isArray(page.materials)) throw new Error('Invalid task context materials response')
    const materials = page.materials
      .map(object)
      .filter(item => item.state === 'published' && item.removedAt === undefined)
      .map(item => {
        const file = item.file && typeof item.file === 'object' && !Array.isArray(item.file) ? item.file as Record<string, unknown> : undefined
        return {
          materialId: item.materialId,
          version: item.version,
          name: item.name,
          kind: item.kind,
          state: item.state,
          ...(typeof item.url === 'string' ? { url: item.url } : {}),
          ...(typeof item.sourcePath === 'string' ? { sourcePath: item.sourcePath } : {}),
          ...(file && typeof file.contentType === 'string' ? { contentType: file.contentType } : {}),
          ...(file && typeof file.sizeBytes === 'number' ? { sizeBytes: file.sizeBytes } : {}),
          ...(typeof item.createdAt === 'string' ? { createdAt: item.createdAt } : {}),
        }
      })
    const links = Array.isArray(page.links)
      ? page.links
          .map(object)
          .filter(link => link.current === true)
          .slice(0, 100)
          .map(link => ({
            linkId: link.linkId,
            materialId: link.materialId,
            version: link.version,
            nodeId: link.nodeId,
            roundId: link.roundId,
            current: link.current,
            ...(typeof link.resultId === 'string' ? { resultId: link.resultId } : {}),
            ...(typeof link.deliverableKey === 'string' ? { deliverableKey: link.deliverableKey } : {}),
          }))
      : []
    return { materials, links, hasMore: Boolean(page.hasMore) }
  }
  if (action === 'task.context.initial.prepare') {
    let request: Record<string, unknown> = { ...input, action: 'task.continuation.prepare' }
    if (action === 'task.context.initial.prepare') {
      exact(input, 'action,scope,requestId,directory,owner,configuration')
      const selected = object(input.scope); exact(selected, selected.nodeId === undefined ? 'projectId,taskId' : 'projectId,taskId,nodeId')
      const scope = { ...selected, linkId: 'initial-' + createHash('sha256').update(JSON.stringify([identity.subject, input.requestId])).digest('hex') }
      request = { ...request, scope, snapshotId: null }
    }
    const result = object(await forward(request))
    const fixed = object(object(object(result.plan).manifest).inlineContext)
    const trialBasis = object(fixed.value).trialBasis
    if (trialBasis !== undefined && trialBasis !== null) {
      const projectId = object(request.scope).projectId
      if (prefetched?.selectedDirectory && prefetched.selectedDirectory.projectId === projectId) {
        checkTrialDirectory(trialBasis, prefetched.selectedDirectory, prefetched.selectedDirectory.selectionRevision)
      } else {
        await selectedBinding(projectId, undefined, trialBasis)
      }
    }
    prefetched?.onPreparedPlan?.(String(input.requestId), result.plan as ContextPackagePlan)
    return peer('agent-management', { action: 'context.prepare', requestId: input.requestId, expectedAuthority: { subject: identity.subject, serviceBinding }, plan: result.plan })
  }
  if (['task.context.load','task.context.get','task.context.reconcile','task.context.review'].includes(action)) {
    exact(input, 'action,projectId,requestId')
    const pinnedPlan = object(await forward({ ...input, action: 'task.continuation.get', ...(action === 'task.context.load' ? { requireCurrent: true } : {}) })).plan as ContextPackagePlan
    const expectedAuthority = { subject: identity.subject, serviceBinding }
    const receipt = await peer('agent-management', { action: action === 'task.context.load' ? 'context.load' : 'context.get', requestId: input.requestId, expectedAuthority, ...(action === 'task.context.review' ? { review: true } : {}) }) as ContextPackageReceipt
    await checkIdentity()
    if (receipt.association.status === 'linked') return receipt
    const automaticallyOwned = (receipt.nativePreparation?.stage === 'opened' || receipt.nativeReview?.status === 'opened') && receipt.context === 'loaded' && receipt.start === 'started' && !!receipt.native
    if (action !== 'task.context.reconcile' && !automaticallyOwned) return receipt
    if (receipt.context !== 'loaded' || receipt.start !== 'started' || !receipt.native) throw new Error('The fixed context must be read and confirmed in its bound native session before linking')
    if (!hasSessionManagement()) {
      if (action === 'task.context.reconcile') throw Object.assign(new Error('session-management plugin is not installed or unavailable'), { status: 503 })
      return receipt
    }
    const plan = pinnedPlan
    const business = object(plan.manifest.inlineContext.value)
    const scope = { projectId: input.projectId, taskId: business.taskId, ...(business.nodeId === undefined ? {} : { nodeId: business.nodeId }), linkId: business.linkId }
    try {
      const project = object(await sessionManagement({action:'project-session.assign',projectId:input.projectId,sessionId:receipt.native.sessionId,nativeOwner:receipt.owner}))
      await forward({action:'task.session.link',scope,sessionId:project.bindingId,roundId:business.roundId ?? null,operationId:'context-link:'+String(input.requestId)})
      return await peer('agent-management', { action: 'context.link', requestId: input.requestId, expectedAuthority, associationId: scope.linkId })
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error))
      openedReceiptOnError.set(failure, receipt)
      throw failure
    }
  }
  if (['task.session.list','task.session.get','task.session.link','task.session.unlink','task.session.auto-link','task.session.batch-link','task.continuation.get','task.continuation.prepare'].includes(action)) return forward(input)
  throw new Error('Unsupported task context action')
}

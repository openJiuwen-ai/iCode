// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { projectExecutionEnvironment } from './project-environment.js'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireProcessLock } from '@icode-teams/plugin-sdk/host/async-control'
import { checkedClientRequestIdentity, type CallClientPlugin, type ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { ICodeEntryCommand, ICodeEntryResult, ICodeEntryScope, ICodeEntryPreview, ICodeEntryNewPreview, ICodeEntryRecentPreview, ICodeEntryOption, ICodeRecentSession } from '../../contracts/icode-entry.js'
import type { ProjectWork, ProjectWorkLaunchCommand } from '../../contracts/work.js'
import type { WorkLaunchPreview } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import type { WorkHistoryEntry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-history'
import { isHeadlessLinuxEnvironment } from '@icode-teams/plugin-sdk/foundation/agent-runtime/linux-guidance'
import { HEADLESS_LINUX_ICODE_GUIDANCE } from '@icode-teams/internal-collab-ui/configuration-session'
import { projectWorkLaunch } from './project-work.js'
import { hasSessionManagementPlugin, openedReceiptFromError, taskSessionAction, type TaskSessionPrefetchedContext } from './task-session.js'

const object = (v: unknown): Record<string, any> => { if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid iCode entry record'); return v as Record<string, any> }
const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v)
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const scopeKey = (scope: ICodeEntryScope) => [scope.projectId, scope.taskId ?? null]
const entryKey = (entry: WorkHistoryEntry) => JSON.stringify([entry.owner.adapterId, entry.owner.instanceId, entry.owner.environment, entry.native?.sessionId ?? entry.requestId])
const hasSavedAttempt = (work: ProjectWork, requestId: string) =>
  work.attempts.some(attempt => attempt.requestId === requestId && attempt.launch === 'confirmed' && attempt.association.status === 'saved' && attempt.association.id === work.workId)
interface Pending { operationId: string; source: WorkHistoryEntry; entry?: ICodeEntryCommand; originalRequestId?: string; prepare?: Record<string, unknown>; phase: 'prepare' | 'start' | 'check' | 'return'; diagnostic?: string; instanceName?: string }
interface State {
  schema: 1; partition: string; sequence: number
  uses: Record<string, { at: string; sequence: number }>
  operations: Record<string, { digest: string; result?: ICodeEntryResult }>
  pending?: Pending
  unresolved?: Pending[]
}
async function save(file: string, value: State) {
  const bytes = Buffer.from(JSON.stringify(value))
  if (bytes.length > 2 * 1024 * 1024) throw new Error('iCode 入口记录已满，请保留原请求并维护本机记录')
  const temp = file + '.' + randomUUID()
  try { const handle = await open(temp, 'wx', 0o600); try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }; await rename(temp, file) }
  finally { await rm(temp, { force: true }) }
}
async function readEntryState(dataDir: string, partition: string): Promise<State | undefined> {
  try {
    const file = join(dataDir, 'icode-entry', partition + '.json')
    if ((await lstat(file)).size > 2 * 1024 * 1024) throw new Error('iCode 入口记录超过容量上限')
    const state = JSON.parse(await readFile(file, 'utf8')) as State
    if (state?.schema !== 1 || state.partition !== partition || !state.uses || !Number.isSafeInteger(state.sequence)) throw new Error('iCode 入口记录损坏')
    for (const use of Object.values(state.uses)) if (!Number.isSafeInteger(use.sequence) || use.sequence < 1 || use.sequence > state.sequence || !Number.isFinite(Date.parse(use.at))) throw new Error('原会话成功使用记录损坏')
    return state
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return undefined }
}

const MAX_RECENT_SESSIONS = 4
const MAX_RECENT_SESSION_CANDIDATES = 20
const missingTaskContexts = new WeakMap<object, 'task' | 'node'>()

function missingTaskOrNodeKind(error: unknown, scope: ICodeEntryScope): 'task' | 'node' | undefined {
  if (!scope.taskId || !error || typeof error !== 'object') return undefined
  const { status, code, message } = error as { status?: unknown; code?: unknown; message?: unknown }
  if (status !== 404) return undefined
  if (code !== undefined && code !== 'not-found') return undefined
  if (typeof message !== 'string') return undefined
  const detail = message.replace(/^business request failed \(404\):\s*/i, '').trim().toLowerCase()
  if (detail === 'task not found') return 'task'
  if (scope.nodeId && detail === 'node not found') return 'node'
  return undefined
}

function takeMissingTaskContext(error: unknown): 'task' | 'node' | undefined {
  if (!error || typeof error !== 'object') return undefined
  const kind = missingTaskContexts.get(error)
  if (kind) missingTaskContexts.delete(error)
  return kind
}

function orderedRecentICodeSessions(entries: WorkHistoryEntry[], uses: State['uses']): WorkHistoryEntry[] {
  const bySession = new Map<string, WorkHistoryEntry>()
  for (const entry of entries.filter(item => item.ready && item.native)) {
    const key = entryKey(entry), previous = bySession.get(key)
    if (!previous || (entry.successfulAt ?? '') > (previous.successfulAt ?? '') || entry.successfulAt === previous.successfulAt && entry.requestId > previous.requestId) bySession.set(key, entry)
  }
  const ready = [...bySession.values()]
  if (ready.length > 1 && !ready.some(item => uses[entryKey(item)] || item.successfulAt)) throw new Error('已有多个原会话，但缺少可靠的成功使用顺序。请在会话管理中核对原会话，或明确新建会话。')
  return ready.sort((a, b) => {
    const ua = uses[entryKey(a)], ub = uses[entryKey(b)]
    const ta = ua?.at ?? a.successfulAt ?? '', tb = ub?.at ?? b.successfulAt ?? ''
    return tb.localeCompare(ta) || (ub?.sequence ?? 0) - (ua?.sequence ?? 0) || entryKey(a).localeCompare(entryKey(b))
  })
}

export function recentICodeSession(entries: WorkHistoryEntry[], uses: State['uses']): WorkHistoryEntry | undefined {
  return orderedRecentICodeSessions(entries, uses)[0]
}

export class ICodeEntryCoordinator {
  constructor(private readonly config: Pick<ClientPluginConfig, 'dataDir' | 'businessUrl' | 'device' | 'components'>) {}
  async environment(projectId: string, call: CallClientPlugin) {
    if (!id(projectId) || !this.config.businessUrl || !this.config.device?.nodeId || this.config.device.pending) throw new Error('项目执行环境需要已绑定的服务和设备')
    const identity = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
    if (identity.serviceBindingId !== 'sha256:' + createHash('sha256').update(new URL(this.config.businessUrl).href).digest('hex')) throw new Error('Account service binding changed')
    const result = await projectExecutionEnvironment(projectId, identity, call)
    if (JSON.stringify(checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))) !== JSON.stringify(identity)) throw new Error('Account request identity changed')
    return result
  }

  async recentSessions(projectId: string, call: CallClientPlugin) {
    if (!id(projectId) || !this.config.businessUrl || !this.config.device?.nodeId || this.config.device.pending) throw new Error('最近会话需要已绑定的服务和设备')
    const identity = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' })), serviceBinding = new URL(this.config.businessUrl).href
    if (identity.serviceBindingId !== 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex')) throw new Error('Account service binding changed')
    const history = await call('agent-management', { action: 'work.history', projectId, expectedAuthority: { subject: identity.subject, serviceBinding } }) as WorkHistoryEntry[]
    if (!Array.isArray(history) || history.some(entry => entry.projectId !== projectId || !id(entry.requestId))) throw new Error('原会话历史范围无效')
    const forward = (input: unknown) => call('account-access', { action: 'invoke-bound', expectedIdentity: identity, componentId: 'team-collaboration-server', input })
    const scopes = new Map<string, ICodeEntryScope>()
    for (const entry of history) if (entry.ready && entry.native) {
      if (entry.kind === 'context' && !id(entry.taskId) || entry.nodeId !== undefined && !id(entry.nodeId)) throw new Error('原会话任务范围无效')
      const scope = { projectId, ...(entry.kind === 'context' ? { taskId: entry.taskId } : {}) }
      scopes.set(JSON.stringify(scopeKey(scope)), scope)
    }
    interface Candidate {
      scope: ICodeEntryScope
      source: WorkHistoryEntry
      at?: string
      remaining?: WorkHistoryEntry[]
      uses?: State['uses']
    }
    const compareCandidates = (a: Candidate, b: Candidate) =>
      (b.at ?? '').localeCompare(a.at ?? '') || a.source.requestId.localeCompare(b.source.requestId)
    const toCandidate = (baseScope: ICodeEntryScope, ordered: WorkHistoryEntry[], uses: State['uses']): Candidate | undefined => {
      const [source, ...remaining] = ordered
      if (!source) return undefined
      return {
        scope: { ...baseScope, ...(source.nodeId ? { nodeId: source.nodeId } : {}) },
        source,
        at: uses[entryKey(source)]?.at ?? source.successfulAt,
        ...(baseScope.taskId && remaining.length ? { remaining, uses } : {}),
      }
    }
    const candidates: Candidate[] = []
    for (const scope of scopes.values()) {
      const state = await readEntryState(this.config.dataDir, hash([identity, this.config.device.nodeId, ...scopeKey(scope)]))
      const uses = state?.uses ?? {}
      const entries = scope.taskId ? history.filter(entry => entry.kind === 'context' && entry.taskId === scope.taskId) : await entryHistory(scope, identity.subject, serviceBinding, this.config.device.nodeId, call, forward)
      const candidate = toCandidate(scope, orderedRecentICodeSessions(entries, uses), uses)
      if (candidate) candidates.push(candidate)
    }
    candidates.sort(compareCandidates)
    const sessions: ICodeRecentSession[] = []
    let inspected = 0
    while (candidates.length > 0 && sessions.length < MAX_RECENT_SESSIONS && inspected < MAX_RECENT_SESSION_CANDIDATES) {
      const candidate = candidates.shift()!
      inspected++
      let preview: ICodeEntryRecentPreview
      try {
        preview = await this.preview(candidate.scope, call, 'recent', candidate.source.requestId)
      } catch (error) {
        const missingKind = takeMissingTaskContext(error)
        if (!missingKind) throw error
        if (missingKind === 'node' && candidate.remaining?.length) {
          const next = toCandidate(
            { projectId, taskId: candidate.scope.taskId },
            candidate.remaining.filter(entry => entry.nodeId !== candidate.scope.nodeId),
            candidate.uses ?? {},
          )
          if (next) {
            const insertAt = candidates.findIndex(item => compareCandidates(next, item) < 0)
            if (insertAt < 0) candidates.push(next)
            else candidates.splice(insertAt, 0, next)
          }
        }
        continue
      }
      const recent = preview.recent
      const available = recent.available && recent.sourceRequestId === candidate.source.requestId
      sessions.push({ scope: candidate.scope, requestId: candidate.source.requestId, title: recent.session?.title ?? '原会话待核对', ...(preview.taskTitle ? { taskTitle: preview.taskTitle } : {}), ...(preview.nodeTitle ? { nodeTitle: preview.nodeTitle } : {}), ...(candidate.at ? { successfulAt: candidate.at } : {}), available, ...(!available ? { reason: recent.reason ?? '最近会话已变化，请刷新后核对原会话。' } : {}) })
    }
    if (JSON.stringify(checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))) !== JSON.stringify(identity)) throw new Error('Account request identity changed')
    return { contractVersion: 1, subject: identity.subject, projectId, sessions }
  }
  async associatedSessions(scope: ICodeEntryScope, call: CallClientPlugin, offset = 0) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid associated session offset')
    if (!scope || Object.keys(scope).some(key => !['projectId','taskId','nodeId'].includes(key)) || !id(scope.projectId) || scope.taskId !== undefined && !id(scope.taskId) || scope.nodeId !== undefined && (!scope.taskId || !id(scope.nodeId))) throw new Error('Invalid iCode preview scope')
    if (!this.config.businessUrl || !this.config.device?.nodeId || this.config.device.pending || !this.config.dataDir) throw new Error('iCode 工作入口需要已绑定的本机服务身份')
    const identity = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
    const serviceBinding = new URL(this.config.businessUrl!).href
    const forward = (input: unknown) => call('account-access', { action: 'invoke-bound', expectedIdentity: identity, componentId: 'team-collaboration-server', input })
    if (identity.serviceBindingId !== 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex')) throw new Error('Account service binding changed')
    const project = object(await call('project-management', {action:'project.get',projectId:scope.projectId}))
    if (project.subject !== identity.subject || project.project?.projectId !== scope.projectId) throw new Error('项目身份已变化')
    const view = scope.taskId ? object(await forward({contractVersion:1,action:scope.nodeId ? 'node.context.get' : 'task.context.get',scope})) : {subject:identity.subject}
    if (view.subject !== identity.subject || scope.taskId && (view.task?.projectId !== scope.projectId || view.task?.taskId !== scope.taskId) || scope.nodeId && view.node?.nodeId !== scope.nodeId) throw new Error('任务身份已变化')
    const history = await entryHistory(scope, identity.subject, serviceBinding, this.config.device!.nodeId, call, forward)
    const state = await readEntryState(this.config.dataDir, hash([identity, this.config.device!.nodeId, ...scopeKey(scope)]))
    const unique = new Map<string, WorkHistoryEntry>()
    for (const entry of history.filter(item => item.ready && item.native)) {
      const previous = unique.get(entryKey(entry))
      if (!previous || (entry.successfulAt ?? '') > (previous.successfulAt ?? '')) unique.set(entryKey(entry), entry)
    }
    const at = (entry: WorkHistoryEntry) => state?.uses[entryKey(entry)]?.at ?? entry.successfulAt
    const entries = [...unique.values()].sort((a, b) => (at(b) ?? '').localeCompare(at(a) ?? '') || a.requestId.localeCompare(b.requestId))
    const slice = entries.slice(offset, offset + 20)
    const previews = slice.length
      ? await call('agent-management', { action: 'work.preview', items: slice.map(entry => ({ owner: entry.owner, native: entry.native })) }) as WorkLaunchPreview[]
      : []
    const sessions = slice.map((entry, idx) => {
      const preview = previews[idx]
      return { requestId: entry.requestId, title: preview.title || (preview.available === false ? '原会话不可用' : '未命名会话'), available: preview.available !== false, ...(at(entry) ? { successfulAt: at(entry) } : {}), ...(preview.available === false ? { reason: preview.reason } : {}) }
    })
    if (JSON.stringify(checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))) !== JSON.stringify(identity)) throw new Error('Account request identity changed')
    const hasMore = offset + 20 < entries.length
    return { sessions, hasMore, ...(hasMore ? { nextOffset: offset + 20 } : {}) }
  }
  async preview(scope: ICodeEntryScope, call: CallClientPlugin): Promise<ICodeEntryPreview>
  async preview(scope: ICodeEntryScope, call: CallClientPlugin, part: 'new', captureEnvironment?: (environment: Awaited<ReturnType<typeof projectExecutionEnvironment>>) => void): Promise<ICodeEntryNewPreview>
  async preview(scope: ICodeEntryScope, call: CallClientPlugin, part: 'recent', sourceRequestId?: string): Promise<ICodeEntryRecentPreview>
  async preview(scope: ICodeEntryScope, call: CallClientPlugin, part: 'new' | 'recent' | undefined, sourceRequestId?: string): Promise<ICodeEntryNewPreview | ICodeEntryRecentPreview | ICodeEntryPreview>
  async preview(scope: ICodeEntryScope, call: CallClientPlugin, part?: 'new' | 'recent', captureEnvironment?: ((environment: Awaited<ReturnType<typeof projectExecutionEnvironment>>) => void) | string): Promise<ICodeEntryNewPreview | ICodeEntryRecentPreview | ICodeEntryPreview> {
    return this.previewWithIdentity(scope, call, part, captureEnvironment)
  }
  private async previewWithIdentity(scope: ICodeEntryScope, call: CallClientPlugin, part?: 'new' | 'recent', captureEnvironment?: ((environment: Awaited<ReturnType<typeof projectExecutionEnvironment>>) => void) | string, verifiedIdentity?: ClientRequestIdentity, captureRecent?: (recent: { history: WorkHistoryEntry[]; savedContinuation?: { requestId: string; saved: Record<string, any> } }) => void): Promise<ICodeEntryNewPreview | ICodeEntryRecentPreview | ICodeEntryPreview> {
    const sourceRequestId = typeof captureEnvironment === 'string' ? captureEnvironment : undefined
    if (sourceRequestId !== undefined && (!id(sourceRequestId) || part !== 'recent')) throw new Error('Invalid associated session selection')
    if (!scope || Object.keys(scope).some(key => !['projectId','taskId','nodeId'].includes(key)) || !id(scope.projectId) || scope.taskId !== undefined && !id(scope.taskId) || scope.nodeId !== undefined && (!scope.taskId || !id(scope.nodeId))) throw new Error('Invalid iCode preview scope')
    if (!this.config.businessUrl || !this.config.device?.nodeId || this.config.device.pending || !this.config.dataDir) throw new Error('iCode 工作入口需要已绑定的本机服务身份')
    const identity = verifiedIdentity ?? checkedClientRequestIdentity(await call('account-access', {action:'request-identity'})), serviceBinding = new URL(this.config.businessUrl).href
    if (identity.serviceBindingId !== 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex')) throw new Error('Account service binding changed')
    const peer = call
    const forward = (command: unknown) => peer('account-access',{action:'invoke-bound',expectedIdentity:identity,componentId:'team-collaboration-server',input:command,timeoutMs:25_000})
    const prefetchedInstances = part !== 'recent'
      ? peer('agent-management', { action: 'work.instances' }).then(
          value => ({ ok: true as const, value }),
          error => ({ ok: false as const, error }),
        )
      : undefined
    const [directoryOrProjectResult, viewResult] = await Promise.allSettled([
      part === 'recent'
        ? peer('project-management', { action: 'project.get', projectId: scope.projectId })
        : peer('project-management', { action: 'binding.selected', projectId: scope.projectId, expectedIdentity: identity }),
      scope.taskId
        ? forward({ contractVersion: 1, action: scope.nodeId ? 'node.context.get' : 'task.context.get', scope })
        : Promise.resolve({ subject: identity.subject }),
    ])
    if (directoryOrProjectResult.status === 'rejected') throw directoryOrProjectResult.reason
    const directoryOrProject = object(directoryOrProjectResult.value)
    const selectedDirectory = part === 'recent' ? undefined : directoryOrProject
    const project = selectedDirectory ? { subject: selectedDirectory.subject, project: selectedDirectory.project } : directoryOrProject
    if (project.subject !== identity.subject || project.project?.projectId !== scope.projectId || typeof project.project.name !== 'string') throw new Error('项目身份已变化')
    if (viewResult.status === 'rejected') {
      if (part === 'recent') {
        const missingKind = missingTaskOrNodeKind(viewResult.reason, scope)
        if (missingKind && viewResult.reason && typeof viewResult.reason === 'object') {
          missingTaskContexts.set(viewResult.reason, missingKind)
        }
      }
      throw viewResult.reason
    }
    const view = object(viewResult.value)
    if (view.subject !== identity.subject || scope.taskId && (view.task?.projectId !== scope.projectId || view.task?.taskId !== scope.taskId) || scope.nodeId && view.node?.nodeId !== scope.nodeId) throw new Error('任务身份已变化')
    const basis = [identity, this.config.device.nodeId, scope, project.project.revision, view.task?.revision, view.node?.revision]
    const option = (data: Omit<ICodeEntryOption,'proof'>, privateBasis?: unknown): ICodeEntryOption => ({...data,proof:hash([basis,data,privateBasis])})
    let newSession: ICodeEntryOption | undefined
    if (part !== 'recent') {
    const verifiedDirectoryRoot = (): string | undefined => {
      if (!selectedDirectory || selectedDirectory.contractVersion !== 1 || selectedDirectory.valid !== true || selectedDirectory.subject !== identity.subject) return undefined
      const binding = selectedDirectory.binding as { projectId?: unknown; bindingId?: unknown; revision?: unknown; root?: unknown } | undefined
      const selection = selectedDirectory.selection as { bindingId?: unknown; revision?: unknown } | undefined
      if (!binding || typeof binding !== 'object' || binding.projectId !== scope.projectId || typeof selectedDirectory.root !== 'string' || !selectedDirectory.root || binding.root !== selectedDirectory.root || !Number.isSafeInteger(binding.revision) || (binding.revision as number) < 1 || !selection || typeof selection !== 'object' || selection.bindingId !== binding.bindingId || !Number.isSafeInteger(selection.revision) || (selection.revision as number) < 1) return undefined
      return selectedDirectory.root
    }
    try {
      let consumedPrefetchedInstances = false
      const environmentPeer: CallClientPlugin = async (component, command) => {
        if (prefetchedInstances && !consumedPrefetchedInstances && component === 'agent-management' && (command as { action?: unknown })?.action === 'work.instances') {
          consumedPrefetchedInstances = true
          const settled = await prefetchedInstances
          if (!settled.ok) throw settled.error
          return settled.value
        }
        return peer(component, command)
      }
      const environment = await projectExecutionEnvironment(scope.projectId, identity, environmentPeer, selectedDirectory)
      if (typeof captureEnvironment === 'function') captureEnvironment(environment)
      if (!environment.available) {
        newSession = option({
          available: false,
          setup: environment.setup,
          reason: environment.reason,
          ...(environment.setup === 'agent'
            ? { cwd: environment.root, ...(environment.instanceName ? { instanceName: environment.instanceName } : {}) }
            : {}),
        })
      }
      else {
        const {binding,root,instance,plan}=environment
        newSession = option({available:true,owner:instance.owner,bindingProof:hash([binding.bindingId,binding.revision,root,instance.owner,plan.configuration,plan.configurationRevision,plan.instanceRevision]),cwd:root,instanceName:plan.instanceName,roleName:plan.roleName,modelName:plan.modelName},[binding.bindingId,binding.revision,root,instance.owner,plan])
      }
    } catch {
      const cwd = verifiedDirectoryRoot()
      newSession = option({
        available: false,
        setup: 'agent',
        ...(cwd ? { cwd } : {}),
        reason: cwd ? '无法核对新建会话的 Agent 配置，请检查后重试。' : '无法核对新建会话的目录或 Agent 配置，请检查后重试。',
      })
    }
    }
    const partition = hash([identity,this.config.device.nodeId,...scopeKey(scope)])
    const state = await readEntryState(this.config.dataDir, partition)
    let recent: ICodeEntryPreview['recent'] | undefined
    if (part !== 'new') {
    const history=await entryHistory(scope,identity.subject,serviceBinding,this.config.device.nodeId,peer,forward)
    let savedContinuation: { requestId: string; saved: Record<string, any> } | undefined
    if (state?.pending) recent={...option({available:false,reason:state?.pending?.diagnostic ? '原请求的启动结果尚待核对，请先处理原请求。' : '已有准备请求尚未完成，请先核对原请求。'}),exists:true}
    else {
      let source: WorkHistoryEntry | undefined
      try { source=sourceRequestId ? history.find(item => item.requestId === sourceRequestId && item.ready && item.native) : recentICodeSession(history,state?.uses ?? {}) }
      catch { recent={...option({available:false,reason:'已有会话缺少可靠的最近使用顺序，请在会话管理中核对。'}),exists:true} }
      if (source) {
        const common={cwd:source.native!.cwd,sourceRequestId:source.requestId}
        let unavailableReason = '原会话的业务范围或关联已变化，请核对原请求。'
        try {
          if (source.kind === 'context') {
            const saved = object(await forward({action:'task.continuation.get',projectId:scope.projectId,requestId:source.requestId})), plan = object(saved.plan), inline = object(object(plan.manifest).inlineContext).value
            if (saved.subject !== identity.subject || inline.taskId !== source.taskId || inline.nodeId !== source.nodeId || plan.owner.adapterId !== source.owner.adapterId || plan.owner.instanceId !== source.owner.instanceId || plan.owner.environment !== source.owner.environment) throw new Error('Original task association changed')
            savedContinuation = { requestId: source.requestId, saved }
          } else {
            const saved = object(await forward({action:'project.work.get',projectId:scope.projectId,workId:source.workId}))
            if (saved.subject !== identity.subject || saved.work?.actorId !== identity.subject || !hasSavedAttempt(saved.work, source.requestId)) throw new Error('Original project association changed')
          }
          unavailableReason = '原会话的 Agent 实例或状态暂不可核验，请检查原实例。'
          const plan=await peer('agent-management',{action:'work.preview',owner:source.owner,native:source.native}) as WorkLaunchPreview
          if (plan.available === false) { recent={...option({...common,available:false,reason:plan.reason,...(plan.title ? {session:{title:plan.title,state:plan.state ?? 'unknown',...(state?.uses[entryKey(source)]?.at ?? source.successfulAt ? {successfulAt:state?.uses[entryKey(source)]?.at ?? source.successfulAt} : {})}} : {})},source),exists:true} } else {
          if (plan.cwd!==source.native!.cwd || !plan.state || !plan.title) throw new Error('原会话身份或状态不可核验')
          recent={...option({...common,available:true,sourceRequestId:source.requestId,instanceName:plan.instanceName,roleName:plan.roleName,modelName:plan.modelName,session:{title:plan.title,state:plan.state,...(state?.uses[entryKey(source)]?.at ?? source.successfulAt ? {successfulAt:state?.uses[entryKey(source)]?.at ?? source.successfulAt} : {})}},[source,plan,state?.uses[entryKey(source)]]),exists:true}
          }
        } catch { recent={...option({...common,available:false,reason:unavailableReason},source),exists:true} }
      } else if (!recent!) recent={...option({available:false,reason:sourceRequestId ? '所选会话已不属于当前范围或不可用，请重新选择。' : history.length ? '原会话启动或关联尚未确认，可在项目会话管理中查看已有记录。' : '当前范围暂无本人成功使用的会话。'}),exists:history.length>0}
    }
    captureRecent?.({ history, ...(savedContinuation ? { savedContinuation } : {}) })
    }
    const inScope = (entry: ICodeEntryCommand | undefined): entry is ICodeEntryCommand =>
      entry?.scope.projectId === scope.projectId && entry.scope.taskId === scope.taskId && entry.scope.nodeId === scope.nodeId
    const recoveryState = part === 'new' ? state : await readEntryState(this.config.dataDir, partition)
    const pending = recoveryState?.pending?.entry
    const unresolvedOperations = (recoveryState?.unresolved ?? []).map(item => item.entry).filter(inScope)
    if (!verifiedIdentity && JSON.stringify(checkedClientRequestIdentity(await call('account-access', {action:'request-identity'}))) !== JSON.stringify(identity)) throw new Error('Account request identity changed')
    const basisResult = {projectName:project.project.name,...(scope.taskId ? {taskTitle:view.task.title,taskKey:view.task.taskId,...(scope.nodeId ? {nodeTitle:view.node?.title} : {})} : {}),...(inScope(pending) ? {pendingOperation:pending} : {}),...(isHeadlessLinuxEnvironment(process.platform, process.env) ? {manualGuidance:HEADLESS_LINUX_ICODE_GUIDANCE} : {})}
    if (part === 'recent') return {...basisResult,recent:recent!}
    const newResult = {...basisResult,newSession:newSession!,...(unresolvedOperations.length ? {unresolvedOperations} : {})}
    return part === 'new' ? newResult : {...newResult,recent:recent!}
  }

  async isUnresolved(command: ICodeEntryCommand, identity: ClientRequestIdentity): Promise<boolean> {
    const partition = hash([identity, this.config.device?.nodeId, ...scopeKey(command.scope)])
    const state = await readEntryState(this.config.dataDir, partition)
    return state?.unresolved?.some(item => item.operationId === command.operationId) === true
  }

  async hasPendingOperation(command: ICodeEntryCommand, identity: ClientRequestIdentity): Promise<boolean> {
    const partition = hash([identity, this.config.device?.nodeId, ...scopeKey(command.scope)])
    const state = await readEntryState(this.config.dataDir, partition)
    return state?.pending?.operationId === command.operationId
      || state?.unresolved?.some(item => item.operationId === command.operationId) === true
  }

  async resume(command: ICodeEntryCommand, call: CallClientPlugin, replayOpen = false, verifiedIdentity?: ClientRequestIdentity): Promise<ICodeEntryResult> {
    return this.call({ ...command, action: 'icode.entry.check' }, call, replayOpen, verifiedIdentity)
  }

  async call(raw: unknown, call: CallClientPlugin, replayOpen = false, verifiedIdentity?: ClientRequestIdentity): Promise<ICodeEntryResult> {
    const c = object(raw) as ICodeEntryCommand
    const fields = ['action','mode','operationId','scope',...(c.previewProof === undefined ? [] : ['previewProof']),...(c.sourceRequestId === undefined ? [] : ['sourceRequestId'])]
    if (c.sourceRequestId !== undefined && (!id(c.sourceRequestId) || c.mode !== 'default') || Object.keys(c).sort().join(',') !== fields.sort().join(',') || c.previewProof !== undefined && !/^[a-f0-9]{64}$/.test(c.previewProof) || !['icode.entry.open', 'icode.entry.check'].includes(c.action) || !['default','new'].includes(c.mode) || !id(c.operationId)) throw new Error('Invalid iCode entry command')
    const scope = object(c.scope) as ICodeEntryScope
    if (Object.keys(scope).some(key => !['projectId','taskId','nodeId'].includes(key)) || !id(scope.projectId) || scope.taskId !== undefined && !id(scope.taskId) || scope.nodeId !== undefined && (!scope.taskId || !id(scope.nodeId))) throw new Error('Invalid iCode entry scope')
    if (!this.config.businessUrl || !this.config.device?.nodeId || this.config.device.pending || !this.config.dataDir) throw new Error('iCode 工作入口需要已绑定的本机服务身份')
    const identity = verifiedIdentity
      ? checkedClientRequestIdentity(verifiedIdentity)
      : checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
    const serviceBinding = new URL(this.config.businessUrl).href
    if (identity.serviceBindingId !== 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex')) throw new Error('Account service binding changed')
    const assertIdentity = async () => {
      const current = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
      if (JSON.stringify(current) !== JSON.stringify(identity)) throw new Error('Account request identity changed')
    }
    const peer = call
    const forward = (command: unknown) => call('account-access', { action: 'invoke-bound', expectedIdentity: identity, componentId: 'team-collaboration-server', input: command, timeoutMs: 25_000 })
    const authorize = async () => {
      if (scope.taskId) {
        const value = object(await forward({ contractVersion: 1, action: scope.nodeId ? 'node.context.get' : 'task.context.get', scope }))
        if (value.subject !== identity.subject || value.task?.projectId !== scope.projectId || value.task?.taskId !== scope.taskId || (scope.nodeId && value.node?.nodeId !== scope.nodeId)) throw new Error('任务范围或当前账号已变化')
      } else {
        const value = object(await peer('project-management', { action: 'project.get', projectId: scope.projectId }))
        if (value.subject !== identity.subject || value.project?.projectId !== scope.projectId) throw new Error('项目范围或当前账号已变化')
        await forward({ action: 'project.work.context', projectId: scope.projectId, selection: { stage: 'content', inputs: [], sourceIds: [] } })
      }
    }
    const partition = hash([identity, this.config.device.nodeId, ...scopeKey(scope)]), root = join(this.config.dataDir, 'icode-entry')
    let expectedEnvironment: Awaited<ReturnType<typeof projectExecutionEnvironment>> | undefined
    let expectedRecent: { history: WorkHistoryEntry[]; savedContinuation?: { requestId: string; saved: Record<string, any> } } | undefined
    let expectedOption: ICodeEntryOption | undefined
    const validatePreview = async (): Promise<ICodeEntryResult | undefined> => {
      const option = c.mode === 'new'
        ? (await this.previewWithIdentity(scope, call, 'new', environment => { expectedEnvironment = environment }, identity) as ICodeEntryNewPreview).newSession
        : (await this.previewWithIdentity(scope, call, 'recent', c.sourceRequestId, identity, recent => { expectedRecent = recent }) as ICodeEntryRecentPreview).recent
      if (!option.available || option.proof !== c.previewProof) return {status:'attention',reason:'preview-changed',disposition:'waiting_user',message:'会话、目录或配置已变化，请检查更新后的信息再启动。'}
      expectedOption = option
    }
    if (c.action === 'icode.entry.open' && c.previewProof !== undefined && !(await readEntryState(this.config.dataDir, partition))?.operations[c.operationId]) {
      const changed = await validatePreview()
      if (changed) return changed
    }
    await mkdir(root, { recursive: true, mode: 0o700 })
    const file = join(root, partition + '.json'), release = await acquireProcessLock(file + '.lock')
    try {
      let state: State
      try {
        if ((await lstat(file)).size > 2 * 1024 * 1024) throw new Error('iCode 入口记录超过容量上限')
        state = JSON.parse(await readFile(file, 'utf8')) as State
        if (state.schema !== 1 || state.partition !== partition || !Number.isSafeInteger(state.sequence) || !state.uses || !state.operations) throw new Error('iCode 入口记录损坏，请核对原请求')
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; state = { schema: 1, partition, sequence: 0, uses: {}, operations: {} } }
      if (state.pending && (state.pending.source.projectId !== scope.projectId || state.pending.source.taskId !== scope.taskId || !id(state.pending.source.requestId) || !state.operations[state.pending.operationId])) throw new Error('原会话请求范围记录损坏')
      for (const use of Object.values(state.uses)) if (!Number.isSafeInteger(use.sequence) || use.sequence < 1 || use.sequence > state.sequence || !Number.isFinite(Date.parse(use.at))) throw new Error('原会话成功使用记录损坏')
      const digest = hash(c.sourceRequestId ? [scope, c.mode, c.sourceRequestId] : [scope, c.mode]), existing = state.operations[c.operationId]
      if (existing && existing.digest !== digest) throw new Error('入口请求的工作范围已变化')
      if (existing?.result) {
        await authorize()
        return existing.result
      }
      const check = c.action === 'icode.entry.check'
      const archived = state.unresolved?.find(item => item.operationId === c.operationId)
      if (state.pending && state.pending.operationId !== c.operationId && (check || c.mode !== 'new')) {
        if (verifiedIdentity) await assertIdentity()
        return {status:'attention',requestId:state.pending.source.requestId,disposition:'waiting_user',message:'上次请求尚未完成，请先核对原请求。'}
      }
      if (archived && !check) {
        if (verifiedIdentity) await assertIdentity()
        return {status:'attention',requestId:archived.source.requestId,disposition:'waiting_user',message:'请核对原请求后继续。'}
      }
      let pending = state.pending?.operationId === c.operationId ? state.pending : archived
      if (pending && (!existing || pending.source.projectId !== scope.projectId || pending.source.taskId !== scope.taskId || !id(pending.source.requestId))) throw new Error('原会话请求范围记录损坏')
      if (check && !pending && !replayOpen) {
        if (verifiedIdentity) await assertIdentity()
        return {status:'attention',recovery:'retry-open',disposition:'failed',message:'创建请求未受理，请重试。'}
      }

      if (!pending && c.previewProof !== undefined && !expectedOption) {
        const changed = await validatePreview()
        if (changed) return changed
      }
      if (!expectedOption) await authorize()
      const persist = async (verifyIdentity = false) => { if (verifyIdentity) await assertIdentity(); await save(file, state) }
      if (!existing) {
        if (Object.keys(state.operations).length >= 2048) throw new Error('iCode 入口操作记录已达上限，请维护本机记录后继续')
        state.operations[c.operationId] = { digest }
      }
      const attention = (message: string, recovery: 'retry' | 'verify' = 'retry', disposition: 'waiting_user' | 'unknown' | 'failed' = recovery === 'verify' ? 'unknown' : 'failed', sessionId?: string): ICodeEntryResult =>
        ({ status: 'attention', message, recovery, disposition, ...(pending ? { requestId: pending.source.requestId } : {}), ...(sessionId ? { sessionId } : {}) })
      let verifiedDirectory: TaskSessionPrefetchedContext['selectedDirectory']
      let preparedPlan: TaskSessionPrefetchedContext['preparedPlan']
      const invoke = async (command: Record<string, unknown>, originalRequestId?: string) => command.action?.toString().startsWith('project.launch.')
        ? object(await projectWorkLaunch(command as unknown as ProjectWorkLaunchCommand, peer, forward, this.config))
        : object(await taskSessionAction(command, peer, serviceBinding, originalRequestId, identity, {
            ...(verifiedDirectory ? { selectedDirectory: verifiedDirectory } : {}),
            ...(preparedPlan ? { preparedPlan } : {}),
            onPreparedPlan: (requestId, plan) => { preparedPlan = { requestId, plan } },
          }, this.config.components))
      const observe = async (source: WorkHistoryEntry, action: 'get' | 'start' | 'reconcile' | 'abandon') => {
        return invoke(source.kind === 'context'
          ? { action: `task.context.${action === 'start' ? 'load' : action}`, projectId: scope.projectId, requestId: source.requestId }
          : { action: `project.launch.${action}`, projectId: scope.projectId, workId: source.workId, requestId: source.requestId })
      }
      const finish = async (result: ICodeEntryResult, verifyIdentity = true) => {
        state.operations[c.operationId].result = result
        if (archived) state.unresolved = state.unresolved!.filter(item => item !== archived)
        else delete state.pending
        await persist(verifyIdentity)
      }
      const success = async (source: WorkHistoryEntry, message: string, verifyIdentity = source.kind !== 'context', instanceName?: string) => {
        if (!source.native) throw new Error('启动回执缺少原生会话身份')
        const at = new Date(Math.max(Date.now(), ...Object.values(state.uses).map(use => Date.parse(use.at)))).toISOString()
        state.uses[entryKey(source)] = { at, sequence: ++state.sequence }
        const result: ICodeEntryResult = { status: 'opened', message, requestId: source.requestId, sessionId: source.native.sessionId, ...(instanceName ? { instanceName } : {}) }
        await finish(result, verifyIdentity)
        return result
      }
      const returnTo = async (source: WorkHistoryEntry) => {
        const observed = await observe(source, 'get'), receipt = source.kind === 'context' ? observed : object(observed.receipt)
        const native = receipt.native
        let contextReady = receipt.context === 'loaded'
        if (source.kind === 'context' && receipt.context === 'inherited' && source.native && hasSessionManagementPlugin(this.config.components)) {
          const fork = await peer('session-management', { action: 'project-session.fork.get', projectId: scope.projectId, requestId: source.requestId, expectedIdentity: identity }) as { requestId?: string; native?: { sessionId?: string; cwd?: string }; nativeImport?: { mapping?: unknown } } | undefined
          contextReady = fork?.requestId === source.requestId && fork.native?.sessionId === source.native.sessionId && fork.native?.cwd === source.native.cwd && Array.isArray(fork.nativeImport?.mapping) && fork.nativeImport.mapping.length > 0
        }
        if (source.kind === 'context' ? !contextReady || receipt.start !== 'started' || receipt.association?.status !== 'linked' : receipt.launch !== 'confirmed' || receipt.association?.status !== 'saved' || receipt.association.id !== source.workId || !hasSavedAttempt(observed.projectWork, source.requestId)) throw new Error('原会话状态尚未确认，请核对原请求；没有新建会话。')
        if (!source.native || native?.sessionId !== source.native.sessionId || native.cwd !== source.native.cwd || JSON.stringify(source.owner) !== JSON.stringify(source.kind === 'context' ? receipt.owner : receipt.intent.owner)) throw new Error('原会话身份已变化；没有新建会话。')
        if (source.kind === 'context') {
          const saved = expectedRecent?.savedContinuation?.requestId === source.requestId
            ? expectedRecent.savedContinuation.saved
            : object(await forward({ action: 'task.continuation.get', projectId: scope.projectId, requestId: source.requestId }))
          const inline = object(object(object(saved.plan).manifest).inlineContext).value
          if (saved.subject !== identity.subject || inline.taskId !== source.taskId || inline.nodeId !== source.nodeId || !id(inline.linkId)) throw new Error('原会话的任务关联已变化')
          const exactScope = { projectId: scope.projectId, taskId: source.taskId, ...(source.nodeId ? { nodeId: source.nodeId } : {}), linkId: inline.linkId }
          const association = object(await forward({ action: 'task.session.get', scope: exactScope }))
          if (typeof association.projectSessionId !== 'string') throw new Error('原会话的任务关联已变化')
          if (!pending) throw new Error('原会话恢复请求缺失')
          const requestId = randomUUID()
          pending.originalRequestId = source.requestId
          pending.prepare = { action: 'task.context.resume.prepare', scope: exactScope, requestId, owner: source.owner, sessionId: source.native.sessionId }
          pending.source = { ...source, requestId, ready: false }
          pending.phase = 'prepare'
          await persist(true)
          return
        }
        let result: Record<string, any>
        try { result = object(await peer('agent-management', { action: 'work.native.return', owner: source.owner, sessionId: source.native.sessionId, cwd: source.native.cwd })) }
        catch (error) { const message = `原会话恢复失败：${error instanceof Error ? error.message : String(error)}`; if (pending) pending.diagnostic = message; await persist(); return attention(message, 'verify') }
        if (result.status === 'manual-required') {
          const baseMessage = typeof result.message === 'string' && result.message
            ? result.message
            : '当前环境无法自动打开终端，请手动执行以下命令恢复会话。'
          const manualMessage = typeof result.instructions === 'string' && result.instructions
            ? `${baseMessage}\n${result.instructions}`
            : baseMessage
          const manualResult: ICodeEntryResult = {
            status: 'attention',
            message: manualMessage,
            requestId: source.requestId,
            sessionId: source.native.sessionId,
            reason: 'request-ended',
            disposition: 'waiting_user',
            manualRequired: true,
            waitingUser: true,
          }
          await finish(manualResult, true)
          return manualResult
        }
        if (!['already-open','resumed'].includes(result.status)) return attention(typeof result.message === 'string' ? result.message : '暂时无法确认原会话状态。', 'verify')
        return success(source, result.status === 'already-open' ? (typeof result.message === 'string' && result.message ? result.message : '已回到原会话。') : '已恢复原会话。', true, pending?.instanceName)
      }
      if (state.pending && !check && c.mode === 'new' && state.pending.operationId !== c.operationId) {
        if ((state.unresolved?.length ?? 0) >= 64) throw new Error('请先核对未完成的会话请求')
        state.unresolved = [...(state.unresolved ?? []), state.pending]
      }
      if (pending) {
        if (!check) return attention(pending.diagnostic ?? '上次会话请求尚未完成，请核对原请求后继续。', 'retry', 'waiting_user', pending.source.native?.sessionId)
      } else if (c.mode === 'default') {
        const scoped = expectedRecent?.history ?? await entryHistory(scope, identity.subject, serviceBinding, this.config.device.nodeId, peer, forward)
        const selected = c.sourceRequestId ? scoped.find(item => item.requestId === c.sourceRequestId && item.ready && item.native) : recentICodeSession(scoped, state.uses)
        if (c.sourceRequestId && !selected) return { status: 'attention', reason: 'preview-changed', disposition: 'waiting_user', message: '所选会话已不属于当前范围或不可用，请重新选择。' }
        if (selected) {
          if (expectedOption && expectedOption.sourceRequestId !== selected.requestId) return { status: 'attention', reason: 'preview-changed', disposition: 'waiting_user', message: '最近会话已变化，请重新检查后继续。' }
          pending = state.pending = { operationId: c.operationId, source: selected, entry: c, phase: 'return', ...(expectedOption?.instanceName ? { instanceName: expectedOption.instanceName } : {}) }
          await persist()
        } else if (scoped.length) {
          if (scoped.length !== 1) return attention('已有多个待核对的会话请求，请在会话管理中核对；没有新建会话。', 'retry', 'waiting_user')
          pending = state.pending = { operationId: c.operationId, source: scoped[0], entry:c, phase: 'check' }; await persist()
          return attention('已有会话准备请求，尚未确认启动。请核对并继续原请求。', 'retry', 'waiting_user')
        } else return attention('当前范围没有可继续的本机会话，请明确选择导入共享会话或新建会话。', 'retry', 'waiting_user')
      }
      if (!pending) {
        const environment = expectedOption ? expectedEnvironment! : await projectExecutionEnvironment(scope.projectId, identity, peer)
        if (!environment.available) return {status:'setup',setup:environment.setup,message:environment.reason}
        const {binding,root,instance,plan,selectionRevision}=environment
        if (expectedOption && expectedOption.bindingProof !== hash([binding.bindingId,binding.revision,root,instance.owner,plan.configuration,plan.configurationRevision,plan.instanceRevision])) return {status:'attention',reason:'preview-changed',disposition:'waiting_user',message:'目录或 iCode 配置已变化，请检查更新后的信息再启动。'}
        verifiedDirectory = { projectId: binding.projectId, bindingId: binding.bindingId, revision: binding.revision, selectionRevision }
        const requestId = randomUUID(), owner = instance.owner, directory = { bindingId: binding.bindingId, expectedRevision: binding.revision }, configuration = plan.configuration
        const source: WorkHistoryEntry = { kind: scope.taskId ? 'context' : 'work', projectId: scope.projectId, ...(scope.taskId ? { taskId: scope.taskId, ...(scope.nodeId ? { nodeId: scope.nodeId } : {}) } : { workId: randomUUID() }), requestId, owner, ready: false }
        const prepare = scope.taskId ? { action: 'task.context.initial.prepare', scope, requestId, owner, directory, configuration }
          : { action: 'project.launch.prepare', projectId: scope.projectId, workId: source.workId, requestId, expectedRevision: 0, selection: { stage: 'content', inputs: [], sourceIds: [], assistantScene: 'task-management' }, purpose: '查看项目任务进展、讨论需求、查找或创建任务', owner, directory, configuration, mode: { kind: 'new' } }
        pending = state.pending = { operationId: c.operationId, source, entry:c, prepare, phase: 'prepare', ...(plan.instanceName ? { instanceName: plan.instanceName } : {}) }; await persist()
      }
      if (pending.phase === 'return') {
        const result = await returnTo(pending.source)
        if (result) return result
      }
      const source = pending.source
      let observed: Record<string, any>
      if (pending.phase === 'prepare') {
        if (!pending.prepare) throw new Error('原会话准备命令缺失')
        try {
          observed = await invoke(pending.prepare, pending.originalRequestId)
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code
          if (source.kind === 'context' && error instanceof Error && (code === 'task-context-stale' || code === 'capacity-exceeded')) {
            const result = { ...attention(error.message), reason: 'request-ended' as const }
            await finish(result)
            return result
          }
          if (!pending.originalRequestId) throw error
          pending.diagnostic = `原会话恢复失败：${error instanceof Error ? error.message : String(error)}`
          await persist()
          return attention(pending.diagnostic, 'verify')
        }
        if (pending.originalRequestId && observed.status === 'already-open' && observed.context === 'not-refreshed') {
          const result: ICodeEntryResult = {
            status: 'attention', reason: 'request-ended', disposition: 'waiting_user', waitingUser: true,
            requestId: pending.originalRequestId, sessionId: source.native?.sessionId, context: 'not-refreshed',
            message: '原会话已打开，无法确认是否已加载最新任务进展',
          }
          await finish(result)
          return result
        }
        const receipt = source.kind === 'context' ? observed : object(observed.receipt)
        if (source.kind === 'work' && receipt.launch === 'failed') {
          const result = { ...attention(receipt.diagnostics?.at(-1)?.message ?? '原请求已结束。'), reason: 'request-ended' as const }
          await finish(result)
          return result
        }
        if (receipt.preparation !== (source.kind === 'context' ? 'prepared' : 'ready') && receipt.preparation !== 'verification-required') {
          return attention(receipt.diagnostic ?? receipt.diagnostics?.at(-1)?.message ?? '会话准备尚未完成，请核对原请求。')
        }
        pending.phase = 'start'; await persist()
      }
      const endObsoleteUnstartedRequest = async (error: unknown): Promise<ICodeEntryResult | undefined> => {
        if (source.kind === 'context' && error instanceof Error && (error as { code?: unknown }).code === 'task-context-stale') {
          const current = await observe(source, 'get')
          if (current.start !== 'not-started' || current.context !== 'not-loaded' || current.native) return undefined
          const result = { ...attention(error.message), reason: 'request-ended' as const }
          await finish(result)
          return result
        }
        if (source.kind !== 'work' || !(error instanceof Error) || ((error as { code?: unknown }).code !== 'basis-changed' && !/Skill selection changed/.test(error.message))) return undefined
        const current = await observe(source, 'get'), currentReceipt = object(current.receipt)
        if (currentReceipt.launch !== 'not-started' || currentReceipt.native || currentReceipt.nativePreparation || currentReceipt.diagnostics?.at(-1)?.code !== 'basis-changed') return undefined
        const abandoned = await observe(source, 'abandon'), abandonedReceipt = object(abandoned.receipt)
        if (abandonedReceipt.launch !== 'failed') return undefined
        const result = { ...attention('官方 Skill 版本已更新，原请求尚未创建会话并已结束；请重新新建会话。'), reason: 'request-ended' as const }
        await finish(result)
        return result
      }
      const openedAssociationFailure = async (error: unknown): Promise<ICodeEntryResult | undefined> => {
        const openedReceipt = openedReceiptFromError(error)
        if (!openedReceipt?.native?.sessionId) return undefined
        const detail = error instanceof Error ? error.message : String(error)
        const message = `会话已打开，但关联云端会话失败：${detail}`
        pending.source = { ...pending.source, native: { sessionId: openedReceipt.native.sessionId, cwd: openedReceipt.native.cwd } }
        pending.phase = 'check'
        pending.diagnostic = message
        await persist()
        return attention(message, 'retry', 'waiting_user', openedReceipt.native.sessionId)
      }
      const firstAction = pending.phase === 'start' && (!check || source.kind === 'context') ? 'start' : 'get'
      try { observed = await observe(source, firstAction) }
      catch (error) {
        const associationFailed = await openedAssociationFailure(error)
        if (associationFailed) return associationFailed
        if (firstAction === 'start') {
          const ended = await endObsoleteUnstartedRequest(error)
          if (ended) return ended
        }
        pending.diagnostic = `会话尚未启动或结果待核对：${error instanceof Error ? error.message : String(error)}`; await persist(); return attention(pending.diagnostic, 'verify')
      }
      let receipt = source.kind === 'context' ? observed : object(observed.receipt)
      if ((pending.phase === 'check' || check && source.kind === 'work') && (source.kind === 'context' ? receipt.preparation === 'prepared' && receipt.context === 'not-loaded' && receipt.start === 'not-started' : receipt.preparation !== 'blocked' && receipt.launch === 'not-started')) {
        pending.phase = 'start'; await persist();
        try { observed = await observe(source, 'start') }
        catch (error) {
          const associationFailed = await openedAssociationFailure(error)
          if (associationFailed) return associationFailed
          const ended = await endObsoleteUnstartedRequest(error)
          if (ended) return ended
          pending.diagnostic = error instanceof Error ? error.message : String(error); await persist(); return attention(pending.diagnostic, 'verify')
        }
        receipt = source.kind === 'context' ? observed : object(observed.receipt)
      }
      if (check && source.kind === 'work' && (receipt.launch === 'unknown' || receipt.launch === 'confirmed' && (
        receipt.association?.status !== 'saved' || !hasSavedAttempt(observed.projectWork, source.requestId)
      ))) {
        try { observed = await observe(source, 'reconcile') }
        catch (error) { pending.diagnostic = error instanceof Error ? error.message : String(error); await persist(); return attention(pending.diagnostic, 'verify') }
        receipt = object(observed.receipt)
      }
      const sessionManagementActive = hasSessionManagementPlugin(this.config.components)
      const openedWithoutSessionManagement = source.kind === 'context'
        && !sessionManagementActive
        && receipt.association?.status !== 'linked'
        && receipt.context === 'loaded'
        && receipt.start === 'started'
        && Boolean(receipt.native?.sessionId)
      const ready = source.kind === 'context'
        ? receipt.context === 'loaded' && receipt.start === 'started' && (receipt.association?.status === 'linked' || !sessionManagementActive)
        : observed.state !== 'partial' && receipt.launch === 'confirmed' && receipt.association?.status === 'saved' && hasSavedAttempt(observed.projectWork, source.requestId)
      if (ready && receipt.native?.sessionId) {
        if (pending.originalRequestId && (source.native?.sessionId !== receipt.native.sessionId || source.native?.cwd !== receipt.native.cwd)) throw new Error('原会话恢复身份已变化')
        const openedMessage = openedWithoutSessionManagement
          ? '会话已打开（当前未启用会话管理插件，暂不自动关联云端会话）'
          : pending.originalRequestId
            ? '已恢复原会话。'
            : '已打开协作会话。'
        return await success({ ...source, native: { sessionId: receipt.native.sessionId, cwd: receipt.native.cwd }, ready: true }, openedMessage, undefined, pending.instanceName)
      }
      const stage = receipt.nativePreparation?.stage
      const openedButUnlinked = Boolean(
        receipt.native?.sessionId
        && (
          (source.kind === 'context' && (stage === 'opened' || (receipt.context === 'loaded' && receipt.start === 'started')) && receipt.association?.status !== 'linked')
          || (source.kind === 'work' && receipt.launch === 'confirmed' && (observed.state === 'partial' || receipt.association?.status !== 'saved' || !hasSavedAttempt(observed.projectWork, source.requestId)))
        ),
      )
      const explicitDiagnostic =
        (typeof observed.diagnostic === 'string' && observed.diagnostic ? observed.diagnostic : undefined)
        ?? (typeof receipt.diagnostic === 'string' && receipt.diagnostic ? receipt.diagnostic : undefined)
        ?? receipt.diagnostics?.at(-1)?.message
      const handoff = receipt.handoff && typeof receipt.handoff === 'object' && !Array.isArray(receipt.handoff)
        ? receipt.handoff as Record<string, unknown>
        : undefined
      const handoffMessage = typeof handoff?.message === 'string' && handoff.message ? handoff.message : undefined
      const handoffInstructions = typeof handoff?.instructions === 'string' && handoff.instructions ? handoff.instructions : undefined
      const manualHandoff = handoff?.kind === 'manual-required' || Boolean(handoffInstructions)
      const attentionEnded = stage === 'attention' || (source.kind === 'context' && stage === 'prepared' && receipt.context !== 'loaded')
      const userWaiting = manualHandoff || attentionEnded
      const message = manualHandoff
        ? [handoffMessage ?? '当前环境无法自动打开终端，请手动执行以下命令启动会话。', handoffInstructions].filter(Boolean).join('\n')
        : openedButUnlinked
          ? (explicitDiagnostic
            ? `会话已打开，但关联未完成：${explicitDiagnostic}`
            : '会话已打开，但云端会话关联尚未完成，请核对状态或重新发起。')
          : (explicitDiagnostic ?? (handoff?.kind === 'terminal-requested' ? handoffMessage : undefined) ?? (stage === 'open-unknown' ? '原会话已准备，终端打开结果待核对。' : stage === 'send-unknown' ? '首轮准备结果待核对；不会重复发送。' : receipt.launch === 'failed' || receipt.start === 'failed' ? '原请求已结束。' : receipt.launch === 'not-started' || receipt.start === 'not-started' ? '会话已准备，尚未启动。请核对并继续原请求。' : '会话启动结果待核对；不会重复创建。'))
      pending.phase = source.kind === 'work' && pending.prepare && receipt.preparation === 'blocked' && receipt.launch === 'not-started' ? 'prepare' : 'check'
      if (openedButUnlinked) {
        pending.source = { ...pending.source, native: { sessionId: receipt.native.sessionId, cwd: receipt.native.cwd } }
        pending.diagnostic = message
      }
      await persist()
      const hasNativeSession = Boolean(receipt.native?.sessionId)
      const structuredBasisChanged =
        source.kind === 'context'
          ? receipt.diagnosticCode === 'basis-changed'
          : receipt.diagnostics?.at(-1)?.code === 'basis-changed'
      const basisDriftEnded = !hasNativeSession
        && structuredBasisChanged
        && (source.kind === 'context' && (receipt.context === 'unknown' || receipt.start === 'unknown')
          || source.kind === 'work' && observed.state !== 'partial' && receipt.launch === 'unknown')
      if (manualHandoff
        || basisDriftEnded
        || (source.kind === 'work' && observed.state !== 'partial' && (receipt.launch === 'failed' || attentionEnded))
        || (source.kind === 'context' && ((receipt.context === 'failed' && receipt.start === 'failed') || attentionEnded))) {
        const result = { ...attention(message, 'retry', userWaiting ? 'waiting_user' : 'failed', receipt.native?.sessionId), reason: 'request-ended' as const, ...(manualHandoff ? { manualRequired: true as const } : {}), ...(userWaiting ? { waitingUser: true as const } : {}) }
        await finish(result)
        return result
      }
      const uncertain = receipt.launch === 'unknown' || ['open-unknown', 'send-unknown'].includes(stage) || receipt.start === 'unknown' || receipt.context === 'unknown'
      return attention(message, uncertain ? 'verify' : 'retry', uncertain ? 'unknown' : 'waiting_user', receipt.native?.sessionId)
    } finally { release() }
  }
}


async function entryHistory(scope: ICodeEntryScope, subject: string, serviceBinding: string, deviceId: string, peer: CallClientPlugin, forward: (command: any) => Promise<unknown>) {
  const history=await peer('agent-management',{action:'work.history',projectId:scope.projectId,expectedAuthority:{subject,serviceBinding}}) as WorkHistoryEntry[]
  if (!Array.isArray(history) || history.some(item=>item.projectId!==scope.projectId || !id(item.requestId))) throw new Error('会话历史范围无效')
  if (scope.taskId) return history.filter(item=>item.kind==='context' && item.taskId===scope.taskId && (!scope.nodeId || item.nodeId===scope.nodeId))
  const works=new Map<string,ProjectWork>(),seen=new Set<string>();let after:string|undefined
  do {
    const page=object(await forward({action:'project.work.list',projectId:scope.projectId,limit:20,...(after ? {after} : {})}))
    if (page.subject!==subject || !Array.isArray(page.items)) throw new Error('项目会话主体已变化')
    for (const work of page.items as ProjectWork[]) {
      if (work.actorId!==subject || work.projectId!==scope.projectId) throw new Error('项目会话范围无效')
      if (work.bindingDigest===hash(serviceBinding) && work.clientNodeId===deviceId) works.set(work.workId,work)
    }
    after=page.nextAfter
    if (after!==undefined && (typeof after!=='string' || seen.has(after))) throw new Error('项目会话分页未推进')
    if (after) seen.add(after)
  } while(after)
  const projectWide=(work:ProjectWork)=>work.selection.stage==='content' && !work.selection.objects?.length && !work.selection.inputs.length && !work.selection.sourceIds.length
  return history.filter(item=>item.kind==='work' && works.has(item.workId!) && projectWide(works.get(item.workId!)!))
}

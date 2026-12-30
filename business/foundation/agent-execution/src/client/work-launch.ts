// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { OriginalInvocationSource, InvocationRebuildTarget } from './invocation-rebuild.js'
import type { WorkHistoryEntry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-history'
import { contextWorkHistory } from './context-package.js'
import { prepareBuiltinSkills } from './builtin-skills.js'
import { readSkillFile } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { skillFrontmatter } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import { checkedWorkCommand } from './work-validation.js'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, realpath, readdir, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { WorkLaunchPlan, PreparedWorkSkill, PrepareWorkSkillRequest } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { SessionInstance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { WorkLaunchCommand, WorkLaunchReceipt, WorkSkillRequirement, WorkSkillPreparation, WorkSharedSkillsCapability } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import type { WorkSkillPin } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import { AgentAdapterRegistry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter-registry'
import { checkedWorkReportSource, type ReportedWorkSession, type WorkSessionReport } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-report'
import { ReportedSessions } from './reported-sessions.js'
import { workPreparationContext, workPreparationPrompt } from './preparation-prompt.js'
import { preparationReader } from './preparation-reader.js'
import { builtinSkillBasis, requiredGuidance, verifyBuiltinSkillBasis, type BuiltinSkillBasis } from './builtin-skill-basis.js'
import { checkedWorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import { businessCliBinding } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import type { AgentExecutionPhase } from '@icode-teams/plugin-sdk/host'
import { ambiguousExternalError, bootstrapStageOutcome, currentAgentExecution, updateAgentExecutionIdentity, type AgentPhaseRunner } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { classifyAgentExecutionError } from '@icode-teams/plugin-sdk/host'

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')
const normalized = (v: unknown): unknown => v && typeof v === 'object'
  ? Array.isArray(v) ? v.map(item => item === undefined ? null : normalized(item))
    : Object.fromEntries(Object.keys(v).filter(key => (v as Record<string, unknown>)[key] !== undefined).sort().map(key => [key, normalized((v as Record<string, unknown>)[key])]))
  : v
const canonical = (v: unknown): string => {
  const value = JSON.stringify(normalized(v))
  if (value === undefined) throw new Error('Undefined work request value')
  return value
}
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b)
interface SavedWork {
  schemaVersion: 1
  legacyRepositoryId?: string
  subject: string
  serviceBinding: string
  businessComponentId: string
  receipt: WorkLaunchReceipt
  plan?: WorkLaunchPlan
  planDigest?: string
  builtinBasis?: BuiltinSkillBasis[]
}
class PreparationFailure extends Error {
  constructor(readonly code: import('@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch').WorkLaunchDiagnostic['code'], message: string) { super(message) }
}
const inside = (root: string, path: string) => { const rel = relative(root, path); return !isAbsolute(rel) && rel.split(sep)[0] !== '..' }
interface DirectoryResult {
  contractVersion: 1
  subject: string
  valid: boolean
  reason?: string
  diagnostic?: string
  root?: string
  bindingState?: 'unchanged' | 'changed' | 'missing'
  currentRevision?: number
  binding?: { bindingId: string; revision: number; root: string; projectId: string }
}
const identifier = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !v.includes('\0')
const ownerComponentId = (v: unknown): v is string => typeof v === 'string' && /^[a-z][a-z0-9-]{0,127}$/.test(v)
const workSkillPrepareTimeoutMs = 600_000

async function atomic(path: string, value: unknown) {
  const staged = path + '.' + randomUUID()
  try {
    const handle = await open(staged, 'wx', 0o600)
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync() } finally { await handle.close() }
    await rename(staged, path)
  } finally { await rm(staged, { force: true }) }
}
async function read(path: string): Promise<SavedWork | undefined> {
  let raw: string
  try { if ((await lstat(path)).size > 4 * 1024 * 1024) throw new Error('Work launch receipt is too large'); raw = await readFile(path, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  const value = JSON.parse(raw) as SavedWork
  if (value.schemaVersion !== 1 || !identifier(value.subject) || !value.receipt || value.receipt.contractVersion !== 1 || !identifier(value.receipt.requestId)) throw new Error('Corrupt work launch receipt')
  const legacy = value.receipt.intent.directory as typeof value.receipt.intent.directory & { repositoryId?: string }
  if (legacy.repositoryId !== undefined) {
    if (!identifier(legacy.repositoryId) || value.receipt.requestSha256 !== hash(canonical({ intent: value.receipt.intent, context: value.receipt.context }))) throw new Error('Corrupt legacy work launch receipt')
    value.legacyRepositoryId = legacy.repositoryId
    delete legacy.repositoryId
  }
  if (value.legacyRepositoryId !== undefined) {
    const originalIntent = { ...value.receipt.intent, directory: { ...legacy, repositoryId: value.legacyRepositoryId } }
    if (!identifier(value.legacyRepositoryId) || value.receipt.requestSha256 !== hash(canonical({ intent: originalIntent, context: value.receipt.context }))) throw new Error('Corrupt migrated work launch receipt')
  }
  if (value.legacyRepositoryId === undefined && value.receipt.requestSha256 !== hash(canonical({ intent: value.receipt.intent, context: value.receipt.context }))) throw new Error('Corrupt work launch request digest')
  if (value.receipt.directory) delete (value.receipt.directory as typeof value.receipt.directory & { repositoryIdentity?: string }).repositoryIdentity
  return value
}
async function repositoryPin(root: string, request: Extract<WorkSkillRequirement, { source: 'repository' }>): Promise<WorkSkillPin> {
  if (isAbsolute(request.relativePath)) throw new Error('Repository Skill path must be relative')
  const directory = await realpath(resolve(root, request.relativePath))
  if (!inside(root, directory)) throw new Error('Repository Skill leaves the selected checkout')
  const files: WorkSkillPin['files'] = []
  let bytes = 0
  const primary: { bytes?: Buffer } = {}
  const visit = async (dir: string, prefix: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name), name = prefix ? prefix + '/' + entry.name : entry.name
      if (entry.isSymbolicLink()) throw new Error('Pinned Skill contains a symbolic link')
      if (entry.isDirectory()) await visit(path, name)
      else if (entry.isFile()) {
        if (files.length >= 128) throw new Error('Pinned Skill exceeds package limits')
        const snapshot = await readSkillFile(path, 2 * 1024 * 1024 - bytes)
        bytes += snapshot.bytes.length
        if (name === 'SKILL.md') primary.bytes = snapshot.bytes
        files.push({ path: name, sha256: hash(snapshot.bytes), executable: snapshot.executable })
      } else throw new Error('Pinned Skill contains a non-regular file')
    }
  }
  await visit(directory, '')
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  if (hash(JSON.stringify(files)) !== request.sha256) throw new Error('Repository Skill package basis has changed')
  if (!primary.bytes) throw new Error('Pinned Skill has no SKILL.md')
  const content = primary.bytes.toString('utf8').replaceAll('\r\n', '\n').replaceAll('\r', '\n').replace(/^\uFEFF/, '')
  const metadata = skillFrontmatter(content)
  if (metadata.error || !metadata.name || request.name && metadata.name !== request.name) throw new Error('Repository Skill name differs from the selected material')
  const contentSha256 = hash(content)
  return { name: metadata.name, directory, contentSha256, required: request.required, source: 'repository', files,
    origin: { repositoryId: request.repositoryId, relativePath: request.relativePath } }
}

export class WorkLaunchCoordinator {
  constructor(
    private readonly config: ClientPluginConfig,
    private readonly registry: AgentAdapterRegistry,
    private readonly phase?: AgentPhaseRunner,
    private readonly resolveComponentId?: (adapterId: string, call?: CallClientPlugin) => Promise<string | undefined>,
  ) {}

  private async resolveAdapterComponentId(adapterId: string, call?: CallClientPlugin): Promise<string | undefined> {
    if (this.resolveComponentId) return this.resolveComponentId(adapterId, call)
    const entries = this.config.extensions?.list('agent.adapter', { version: 1 }) ?? []
    const directMatches = entries.filter(entry => entry.id === adapterId)
    if (directMatches.length > 1) {
      throw new Error(`Multiple active agent adapters claim extension id "${adapterId}": ${directMatches.map(entry => entry.componentId).join(', ')}`)
    }
    if (directMatches.length === 1) return directMatches[0]!.componentId
    if (call && entries.some(entry => !entry.id)) {
      const matched = (await this.registry.listAll(call)).filter(item => item.id === adapterId)
      if (matched.length > 1) {
        throw new Error(`Multiple active agent adapters claim id "${adapterId}": ${matched.map(item => item.uiBundleId).join(', ')}`)
      }
      if (matched.length === 1) return matched[0]!.uiBundleId
    }
    return undefined
  }

  private runPhase<T>(name: AgentExecutionPhase, work: () => Promise<T>, details?: Parameters<AgentPhaseRunner>[2]): Promise<T> {
    return this.phase ? this.phase(name, work, details) : work()
  }

  async invocationSources(targets: InvocationRebuildTarget[]): Promise<OriginalInvocationSource[]> {
    if (!this.config.businessUrl || !this.config.device?.nodeId) throw new Error('Original work authority is unavailable')
    const serviceBinding = new URL(this.config.businessUrl).href
    const current = await this.projectPort({ action: 'launch.authority' }) as { subject: string }
    const sources: OriginalInvocationSource[] = []
    const base = join(this.config.dataDir, 'work-launches')
    let partitions: string[]
    try { partitions = await readdir(base) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
    const baseInfo = await lstat(base)
    if (!baseInfo.isDirectory() || baseInfo.isSymbolicLink()) throw new Error('Original work partition root is unsafe')
    for (const partitionName of partitions.filter(name => /^[a-f0-9]{64}$/.test(name)).sort()) {
      const directory = join(base, partitionName)
      const directoryInfo = await lstat(directory)
      if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('Original work partition is unsafe')
      const files = await readdir(directory)
      if (files.length > 10000) throw new Error('Original work receipt inspection exceeds its limit')
      for (const name of files.filter(file => /^[a-f0-9]{64}\.json$/.test(file)).sort()) {
        const info = await lstat(join(directory, name))
        if (!info.isFile() || info.isSymbolicLink()) throw new Error('Original work receipt is unsafe')
        const saved = await read(join(directory, name))
        if (!saved || !ownerComponentId(saved.businessComponentId) || name !== hash(saved.receipt.requestId) + '.json') throw new Error('Original work receipt ownership differs')
        const expectedPartition = hash(canonical([saved.serviceBinding, saved.subject, saved.businessComponentId]))
        if (partitionName !== expectedPartition) throw new Error('Original work receipt ownership differs')
        if (saved.subject !== current.subject || saved.serviceBinding !== serviceBinding) continue
        const businessComponentId = saved.businessComponentId
        const r = saved.receipt, plan = saved.plan, native = r.native
        if (!native || !targets.some(item => item.sessionId === native.sessionId)) continue
        if (!plan || !plan.cliCommand || r.launch !== 'confirmed' || r.localReference.clientNodeId !== this.config.device.nodeId || native.cwd !== plan.cwd || !same(r.intent.owner, { adapterId: native.adapterId, instanceId: native.instanceId, environment: native.environment }) || !same(JSON.parse(plan.invocationContext), { requestId: r.requestId, componentId: businessComponentId })) throw new Error('Original work invocation is incomplete or corrupt')
        const context = checkedWorkInvocationContext({ contractVersion: 1, componentId: businessComponentId, scope: { projectId: r.intent.projectId }, authority: { subject: current.subject, serviceBindingId: 'sha256:' + hash(serviceBinding) }, source: { sessionId: native.sessionId, cwd: native.cwd, owner: r.intent.owner }, locator: JSON.parse(plan.invocationContext), ...(r.intent.business.objects.find(item => item.type === 'project-work') ? { workId: r.intent.business.objects.find(item => item.type === 'project-work')!.id } : {}) })
        sources.push({ context, cliCommand: plan.cliCommand, locatorKind: 'ICODE_TEAMS_WORK_CONTEXT', ...(r.context.cliCapability ? { capabilityBound: true as const } : {}), initial: r.intent.mode.kind === 'new' && plan.mode === 'new', ...(r.intent.mode.kind === 'continue' ? { continues: { sessionId: native.sessionId, cwd: native.cwd, requestId: r.intent.mode.receiptId } } : {}), reauthorize: async () => {
          const latest = await read(join(directory, name))
          if (!latest || latest.receipt.requestSha256 !== r.requestSha256 || !same(latest.receipt.native, native) || latest.plan?.invocationContext !== plan.invocationContext || latest.plan?.cwd !== plan.cwd) throw new Error('Original work receipt changed during invocation reconstruction')
          await this.assertAuthority(saved); await this.verifyDirectory(saved); await this.assertBusinessAuthority(saved)
        } })
      }
    }
    return sources
  }
  async history(businessComponentId: string, projectId: string, expectedAuthority: { subject: string; serviceBinding: string }): Promise<WorkHistoryEntry[]> {
    if (businessComponentId !== 'team-collaboration' || !identifier(projectId) || !this.config.businessUrl || (!this.config.device?.nodeId || this.config.device.pending)) throw new Error('Work history requires the bound Task owner and device')
    const serviceBinding = new URL(this.config.businessUrl).href
    const authorize = async () => {
      const current = await this.projectPort({ action: 'launch.authority' }) as { contractVersion: number; subject: string }
      if (current.contractVersion !== 1 || current.subject !== expectedAuthority.subject || serviceBinding !== expectedAuthority.serviceBinding) throw new Error('Work history authority changed')
    }
    await authorize()
    const directory = join(this.config.dataDir, 'work-launches', hash(canonical([serviceBinding, expectedAuthority.subject, businessComponentId])))
    let files: string[]
    try { files = await readdir(directory) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; files = [] }
    if (files.length > 10000) throw new Error('Work history exceeds the local inspection limit')
    const entries = await contextWorkHistory(this.config.dataDir, businessComponentId, { ...expectedAuthority, deviceId: this.config.device.nodeId }, projectId)
    for (const file of files.filter(file => /^[a-f0-9]{64}\.json$/.test(file)).sort()) {
      const saved = await read(join(directory, file))
      if (!saved || saved.subject !== expectedAuthority.subject || saved.serviceBinding !== serviceBinding || saved.businessComponentId !== businessComponentId) throw new Error('Work history ownership mismatch')
      const r = saved.receipt
      if (file !== hash(r.requestId) + '.json' || r.successfulAt !== undefined && !Number.isFinite(Date.parse(r.successfulAt))) throw new Error('Work history success evidence is invalid')
      if (r.intent.projectId !== projectId || r.intent.business.purpose !== 'project-stage' || r.localReference.clientNodeId !== this.config.device.nodeId) continue
      const workId = r.intent.business.objects.find(item => item.type === 'project-work')?.id
      if (!workId) throw new Error('Project history lacks its work identity')
      entries.push({ kind: 'work', projectId, workId, requestId: r.requestId, owner: r.intent.owner, native: r.native ? { sessionId: r.native.sessionId, cwd: r.native.cwd } : undefined, successfulAt: r.successfulAt, ready: r.launch === 'confirmed' && r.association.status === 'saved', ...(r.association.status === 'saved' ? { associationId: r.association.id } : {}) })
    }
    await authorize()
    return entries
  }

  async session(businessComponentId: string | undefined, request: Record<string, unknown>, instances: SessionInstance[], call: CallClientPlugin) {
    const reporting = request.action === 'work.session.report', resuming = request.action === 'work.session.resume'
    const keys = reporting ? ['action', 'projectId', 'business', 'operationId', 'source', 'expectedAuthority'] : resuming ? ['action', 'projectId', 'associationId', 'requestId'] : ['action', 'projectId']
    if (!['work.session.report', 'work.session.list', 'work.session.resume', 'work.session.cleanup'].includes(String(request.action)) || Object.keys(request).some(key => !keys.includes(key)) || !identifier(request.projectId)) throw new Error('Invalid reported session command')
    if (!this.config.dataDir || !this.config.businessUrl) throw new Error('Session storage is unavailable')
    const serviceBinding = new URL(this.config.businessUrl).href
    const authority = await this.projectPort({ action: 'launch.authority' }) as { subject: string }
    const authorize = async () => {
      const project = await this.projectPort({ action: 'launch.project', projectId: request.projectId }) as { subject: string; project: { projectId: string }; permissions: { read: boolean } }
      if (!identifier(authority.subject) || project.subject !== authority.subject || project.project?.projectId !== request.projectId || project.permissions?.read !== true) throw new Error('Reported session project authority changed')
    }
    await authorize()
    if (request.action === 'work.session.cleanup') {
      const selected = instances.filter(instance => instance.selected)
      if (selected.length !== 1 || selected[0].disabledReason) throw new Error('Select one available iCode instance before retiring its old launch Hooks')
      await this.retireLaunchHooks(selected[0], call)
      return { cleaned: true }
    }
    const store = new ReportedSessions(join(this.config.dataDir, 'reported-sessions')), partition = [serviceBinding, authority.subject, request.projectId]
    if (request.action === 'work.session.list') return { contractVersion: 1, subject: authority.subject, sessions: await store.list(partition) }
    const instanceFor = (native: ReportedWorkSession['native']) => {
      const instance = instances.find(item => same(item.owner, { adapterId: native.adapterId, instanceId: native.instanceId, environment: native.environment }))
      if (!instance || instance.disabledReason) throw new Error(instance?.disabledReason ?? 'Reported iCode instance is unavailable')
      return instance
    }
    if (reporting) {
      const command = request as unknown as WorkSessionReport
      if (!businessComponentId || command.business?.componentId !== businessComponentId || !ownerComponentId(businessComponentId)
        || !identifier(command.operationId) || !identifier(command.business.purpose) || !Array.isArray(command.business.objects) || !command.business.objects.length
        || command.business.objects.some(item => Object.keys(item).sort().join(',') !== 'id,type' || !identifier(item.id) || !identifier(item.type))
        || !same(command.expectedAuthority, { subject: authority.subject, serviceBinding })) throw new Error('Reported session business authority mismatch')
      const source = checkedWorkReportSource(command.source)
      const native: ReportedWorkSession['native'] = { ...source.owner, sessionId: source.sessionId, cwd: source.cwd }
      if (source.launch) {
        const receipt = await this.call(source.launch.componentId, { action: 'work.get', requestId: source.launch.requestId, expectedAuthority: command.expectedAuthority }, [], call)
        if (receipt.intent.projectId !== request.projectId || !same(receipt.intent.owner, source.owner) || receipt.directory?.root !== native.cwd || receipt.native && receipt.native.sessionId !== native.sessionId) throw new Error('Native report conflicts with its original launch scope')
      }
      const instance = instanceFor(native)
      const recovery = await this.adapter(call, instance, { action: 'work.recovery', plan: { contractVersion: 1, cwd: native.cwd, sessionId: native.sessionId, mode: 'resume', configuration: {}, invocationContext: '' } }) as { status: string }
      if (recovery.status !== 'available') throw new Error('The exact iCode session is not persisted; business progress is saved but session association is pending')
      await authorize()
      const association = await store.report(partition, command, native)
      return association
    }
    if (!identifier(request.associationId) || !identifier(request.requestId)) throw new Error('Exact association and resume request are required')
    const session = (await store.list(partition)).find(item => item.associationId === request.associationId)
    if (!session || session.subject !== authority.subject) throw new Error('Reported session was not found for this account and project')
    const instance = instanceFor(session.native)
    if (!this.config.dispatch) throw new Error('Business authorization unavailable')
    const authorized = await this.config.dispatch.call(session.business.componentId, { action: 'work.authorize', projectId: session.projectId, business: session.business }) as { subject: string; serviceBinding: string }
    if (authorized.subject !== authority.subject || authorized.serviceBinding !== serviceBinding) throw new Error('Resume business authority changed')
    return store.resume(partition, session.associationId, request.requestId, async () => {
      await authorize()
      const result = await this.adapter(call, instance, { action: 'work.session.resume', native: session.native }) as { status: 'requested' | 'already-open' | 'resumed' | 'manual-required'; reason?: string; message?: string; instructions?: string }
      if (!['requested', 'already-open', 'resumed', 'manual-required'].includes(result.status)) throw new Error(result.reason ?? 'iCode 恢复结果无效')
      return {
        status: result.status,
        ...(result.message ? { message: result.message } : {}),
        ...(typeof result.instructions === 'string' && result.instructions ? { instructions: result.instructions } : {}),
      }
    })
  }

  async call(businessComponentId: string, command: WorkLaunchCommand, instances: SessionInstance[], call: CallClientPlugin): Promise<WorkLaunchReceipt> {
    const tracked = (candidate: unknown) => {
      const action = (candidate as { action?: unknown } | null)?.action
      return action === 'work.prepare' || action === 'work.start' || action === 'work.reconcile'
    }
    const run = <T>(name: AgentExecutionPhase, work: () => Promise<T>, details?: Parameters<AgentPhaseRunner>[2]) =>
      tracked(command) ? this.runPhase(name, work, details) : work()
    const request = await run('request', async () => {
      const checked = checkedWorkCommand(command)
      if (!identifier(businessComponentId) || !checked || typeof checked !== 'object' || !checked.action?.startsWith('work.')) throw new Error('Invalid business work request')
      if (!this.config.dataDir || !this.config.businessUrl) throw new Error('Work launch storage and service binding are required')
      return { command: checked, dataDir: this.config.dataDir, businessUrl: this.config.businessUrl }
    })
    command = request.command
    const serviceBinding = new URL(request.businessUrl).href
    if (command.expectedAuthority.serviceBinding !== serviceBinding) throw new Error('Work service binding changed after business authorization')
    const authority = await run('authorize', async () => {
      const value = await this.projectPort({ action: 'launch.authority' }) as { contractVersion: number; subject: string }
      if (value.contractVersion !== 1 || !identifier(value.subject)) throw new Error('Project authority is unavailable')
      if (command.expectedAuthority.subject !== value.subject) throw new Error('Work authorization changed after business material authorization')
      return value
    })
    const subject = authority.subject
    const requestId = command.action === 'work.prepare' ? command.intent?.requestId : command.requestId
    if (!identifier(requestId)) throw new Error('Work launch request identity is required')
    const directory = join(request.dataDir, 'work-launches', hash(canonical([serviceBinding, subject, businessComponentId])))
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const file = join(directory, hash(requestId) + '.json')
    const readOwned = async () => {
      const saved = await read(file)
      if (saved && (saved.receipt.requestId !== requestId || saved.subject !== subject || saved.serviceBinding !== serviceBinding || saved.businessComponentId !== businessComponentId)) throw new Error('Work receipt ownership mismatch')
      return saved
    }
    if (command.action === 'work.get') {
      const saved = await readOwned()
      if (saved?.receipt.launch === 'confirmed') {
        if (saved.receipt.intent.contractVersion !== 1 || saved.receipt.intent.business?.componentId !== businessComponentId || !identifier(saved.receipt.intent.projectId)) throw new Error('Work business ownership is required')
        return this.authorizedReceipt(saved)
      }
    }
    const release = await acquireFileLock(file + '.lock')
    let saved: SavedWork | undefined, owned = false
    try {
      saved = await readOwned()
      const intent = command.action === 'work.prepare' ? command.intent : saved?.receipt.intent
      if (!intent || intent.contractVersion !== 1 || intent.business?.componentId !== businessComponentId || !identifier(intent.projectId)) throw new Error('Work business ownership is required')
      const inheritedOperationId = currentAgentExecution()?.inheritedOperationId
      const adapterComponentId = await this.resolveAdapterComponentId(intent.owner.adapterId, call)
      updateAgentExecutionIdentity({
        ...(inheritedOperationId ? { operationKey: createHash('sha256').update(JSON.stringify(['operation', intent.projectId, inheritedOperationId])).digest('hex') } : {}),
        ...(adapterComponentId ? { adapterComponentId } : {}),
      })
      const projectAuthorization = () => this.projectPort({ action: 'launch.project', projectId: intent.projectId }) as Promise<{ contractVersion: number; subject: string; project: { projectId: string }; permissions: { read: boolean } }>
      const projectPermission = await projectAuthorization()
      if (projectPermission.contractVersion !== 1 || projectPermission.subject !== subject || projectPermission.project?.projectId !== intent.projectId || projectPermission.permissions?.read !== true) throw new Error('Work authorization changed during the request')
      owned = true
      if (command.action === 'work.prepare') {
        const digest = hash(canonical({ intent, context: command.context }))
        if (saved) {
          if (hash(canonical({ intent: saved.receipt.intent, context: saved.receipt.context })) !== digest) throw new Error('request-conflict: launch request identity has different content')
          if (saved.receipt.preparation === 'blocked' && saved.receipt.launch === 'not-started') {
            saved.receipt.skills = []; saved.receipt.diagnostics = []; delete saved.plan; delete saved.planDigest
            try { await this.prepare(saved, instances, call, directory) }
            catch (error) {
              saved.receipt.diagnostics.push({ code: error instanceof PreparationFailure ? error.code : 'native-failed', message: error instanceof Error ? error.message : String(error) })
              const current = currentAgentExecution()
              if (!current?.phaseObserved) await this.runPhase(current?.currentPhase ?? 'build_context', async () => error, {
                resultOutcome: () => ({ outcome: 'failed', errorCategory: classifyAgentExecutionError(error) }),
              })
            }
            saved.receipt.updatedAt = new Date().toISOString(); await atomic(file, saved)
          }
          return await this.authorizedReceipt(saved)
        }
        const now = new Date().toISOString()
        saved = { schemaVersion: 1, subject, serviceBinding, businessComponentId, receipt: { contractVersion: 1, requestId, authority: { subject, serviceBinding }, localReference: { requestId, ...(this.config.device ? { clientNodeId: this.config.device.nodeId } : {}) }, intent, context: command.context,
          requestSha256: digest, createdAt: now, updatedAt: now, preparation: 'blocked', skills: [], launch: 'not-started', association: { status: 'not-recorded' },
          materials: { sha256: '', delivery: 'not-staged', submitted: 'unverified', read: 'unverified', adopted: 'unverified', composerCurrent: 'unverified' }, diagnostics: [] } }
        await atomic(file, saved)
        try { await this.prepare(saved, instances, call, directory) }
        catch (error) {
          saved.receipt.diagnostics.push({ code: error instanceof PreparationFailure ? error.code : 'native-failed', message: error instanceof Error ? error.message : String(error) })
          const current = currentAgentExecution()
          if (!current?.phaseObserved) await this.runPhase(current?.currentPhase ?? 'build_context', async () => error, {
            resultOutcome: () => ({ outcome: 'failed', errorCategory: classifyAgentExecutionError(error) }),
          })
        }
        saved.receipt.updatedAt = new Date().toISOString()
        await atomic(file, saved)
        return await this.authorizedReceipt(saved)
      }
      if (!saved) throw new Error('Work launch receipt was not found')
      const previouslyConfirmed = saved.receipt.launch === 'confirmed'
      if (command.action === 'work.get') return await this.authorizedReceipt(saved)
      const abandoned = saved.receipt.launch === 'failed' && saved.receipt.diagnostics.some(item => item.code === 'native-failed' && item.message === '用户已结束尚未启动的原请求；没有创建或打开会话。')
      if (saved.receipt.launch === 'failed' && (command.action === 'work.start' || command.action === 'work.reconcile')) {
        const receipt = await this.authorizedReceipt(saved)
        const current = currentAgentExecution()
        if (current && !current.phaseObserved) {
          await this.runPhase('session_open', async () => receipt, { resultOutcome: () => ({ outcome: 'failed' as const, errorCategory: 'session' as const }) })
        }
        return receipt
      }
      if (command.action === 'work.abandon') {
        if (abandoned) return await this.authorizedReceipt(saved)
        if (saved.receipt.launch !== 'not-started' || saved.receipt.native || saved.receipt.nativePreparation || saved.receipt.handoff || saved.receipt.association.status !== 'not-recorded') throw new Error('原请求可能已启动，不能作为未执行请求结束')
        await this.assertAuthority(saved)
        await this.assertBusinessAuthority(saved)
        saved.receipt.launch = 'failed'
        saved.receipt.diagnostics.push({ code: 'native-failed', message: '用户已结束尚未启动的原请求；没有创建或打开会话。' })
        saved.receipt.updatedAt = new Date().toISOString()
        await atomic(file, saved)
        return await this.authorizedReceipt(saved)
      }
      if (command.action === 'work.association') {
        const value = command.association
        if (!['not-recorded', 'saved', 'failed'].includes(value.status) || value.status === 'saved' && (!identifier(value.id) || !saved.receipt.native)) throw new Error('Invalid work association receipt')
        if (saved.receipt.association.status === 'saved' && !same(saved.receipt.association, value)) throw new Error('A saved business association cannot be rebound')
        saved.receipt.association = value
      } else {
        const instance = await this.runPhase('discover_instance', async () => {
          const found = instances.find(item => same(item.owner, saved!.receipt.intent.owner))
          if (!found || found.disabledReason || !saved!.receipt.instance || found.installation.entry !== saved!.receipt.instance.entry || found.installation.target !== saved!.receipt.instance.target || found.installation.configRoot !== saved!.receipt.instance.configRoot || found.installation.version !== saved!.receipt.instance.version || found.installation.runtimeBindingDigest !== saved!.receipt.instance.runtimeBindingDigest) throw new Error('Original iCode instance or configuration location is unavailable')
          return found
        })
        if (command.action === 'work.reconcile' && command.review && !saved.plan?.bootstrap) throw new Error('此请求没有可查看的未完成准备会话。')
        if (command.action === 'work.start' && saved.receipt.launch === 'not-started') {
          await this.runPhase('prepare_workspace', async () => {
            if (saved!.receipt.preparation === 'blocked' || !saved!.plan) throw new Error('Work preparation is blocked')
            await this.verifyDirectory(saved!)
          })
          if (saved.receipt.preparation === 'blocked' || !saved.plan) throw new Error('Work preparation is blocked')
          if (saved.plan.bootstrap) await this.assertBusinessAuthority(saved)
          const preflightPlan = saved.plan, preflightDigest = saved.planDigest
          const live = await this.runPhase<{ protocolVersion?: number; status: string; requestSha256?: string; code?: string; error?: string; recovery?: WorkLaunchReceipt['recovery'] }>('prepare_workspace', async () => (await this.adapter(call, instance, { action: 'work.preflight', plan: preflightPlan })) as { protocolVersion?: number; status: string; requestSha256?: string; code?: string; error?: string; recovery?: WorkLaunchReceipt['recovery'] }, {
            resultOutcome: value => {
              const result = value as { status: string; requestSha256?: string }
              return result.status !== 'ready' || result.requestSha256 !== preflightDigest ? { outcome: 'failed', errorCategory: 'workspace' } : undefined
            },
          })
          if (live.recovery) saved.receipt.recovery = live.recovery
          if (live.status !== 'ready' || live.requestSha256 !== saved.planDigest) {
            saved.receipt.preparation = 'blocked'
            saved.receipt.diagnostics.push({ code: live.code === 'configuration-unavailable' ? 'instance-unavailable' : live.code === 'session-unavailable' ? 'native-failed' : 'skill-unverified', message: live.error ?? 'Native preparation changed before launch' })
            saved.receipt.updatedAt = new Date().toISOString()
            await atomic(file, saved)
            return await this.authorizedReceipt(saved)
          }
          if (saved.plan.mode === 'new') {
            if (!saved.builtinBasis) throw new Error('Original request has no frozen official Skill selection')
            await this.assertAuthority(saved)
            if (saved.plan.bootstrap) await this.assertBusinessAuthority(saved)
            if (await this.builtinBasisChanged(saved)) {
              throw new PreparationFailure('basis-changed', 'Official Skill selection changed after the request was prepared')
            }
            const pins = await prepareBuiltinSkills(this.config, saved.businessComponentId, this.registry, instance, call, true, saved.builtinBasis)
            verifyBuiltinSkillBasis(saved.builtinBasis, pins)
            if (pins.length) {
              const pinnedPlan = { ...saved.plan, builtinSkills: pins }
              const pinned = await this.adapter(call, instance, { action: 'work.preflight', plan: pinnedPlan }) as { status: string; requestSha256?: string; configurationProof?: WorkLaunchPlan['configurationProof']; builtinSkills?: Array<{ componentId: string; version: string; sha256: string; contentSha256: string; discovery: string; reading: string }> }
              if (pinned.status !== 'ready' || !pinned.requestSha256 || !same(pinned.configurationProof ?? null, saved.plan.configurationProof ?? null) || !Array.isArray(pinned.builtinSkills) || pinned.builtinSkills.length !== pins.length || pins.some(pin => !pinned.builtinSkills!.some(item => item.componentId === pin.componentId && item.version === pin.version && item.sha256 === pin.sha256 && item.contentSha256 === pin.contentSha256 && item.discovery === 'verified' && item.reading === 'unverified'))) throw new Error('Official Skill discovery does not match the fixed launch')
              saved.plan = pinnedPlan; saved.planDigest = pinned.requestSha256
              saved.receipt.builtinSkills = pins.map(pin => ({ ...pin, discovery: 'verified' as const, reading: 'unverified' as const }))
              await atomic(file, saved)
            }
          }
          await this.assertAuthority(saved)
          if (saved.plan.bootstrap) {
            try {
              await this.bootstrap(saved, file, instance, call, true)
            } catch (error) {
              if (saved.receipt.launch === 'not-started') throw error
              const code = error instanceof Error && (error as { code?: unknown }).code === 'basis-changed' ? 'basis-changed' as const : 'result-unknown' as const
              saved.receipt.diagnostics.push({ code, message: error instanceof Error ? error.message : String(error) })
            }
          } else {
            saved.receipt.launch = 'unknown'
            await atomic(file, saved)
            try {
              const result = await this.runPhase('session_open', async () => await this.adapter(call, instance, { action: 'work.start', plan: saved!.plan }), {
                errorOutcome: ambiguousExternalError,
                resultOutcome: value => {
                  const outcome = value as { status?: string; terminalStatus?: string; instructions?: string; handoff?: { kind?: string } }
                  if (outcome.status === 'unsupported' || outcome.status === 'blocked') return { outcome: 'failed', errorCategory: 'session' }
                  if (outcome.status === 'requested' && (outcome.handoff?.kind === 'manual-required' || outcome.instructions)) return { outcome: 'waiting' }
                  if (outcome.status === 'requested' && outcome.terminalStatus !== 'already-open' && outcome.terminalStatus !== 'started') return { outcome: 'unknown' }
                  return undefined
                },
              }) as {
                status: string
                terminalStatus?: string
                reason?: string
                message?: string
                instructions?: string
                code?: string
                handoff?: { kind?: 'terminal-requested' | 'manual-required'; message?: string; instructions?: string }
                native?: { sessionId?: string; cwd?: string }
                recovery?: WorkLaunchReceipt['recovery']
              }
              if (result.recovery) saved.receipt.recovery = result.recovery
              if (result.native && typeof result.native.sessionId === 'string' && result.native.sessionId && typeof result.native.cwd === 'string' && result.native.cwd) {
                saved.receipt.native = { ...saved.receipt.intent.owner, sessionId: result.native.sessionId, cwd: result.native.cwd }
              }
              const handoffMessage = result.handoff?.message ?? result.message
              const handoffInstructions = result.handoff?.instructions ?? result.instructions
              const handoffKind = handoffInstructions ? 'manual-required' : (result.handoff?.kind ?? 'terminal-requested')
              if (result.status === 'requested' && handoffMessage) {
                saved.receipt.handoff = { kind: handoffKind, message: handoffMessage, ...(handoffInstructions ? { instructions: handoffInstructions } : {}) }
              }
              if (result.status === 'requested' && handoffKind !== 'manual-required' && (result.terminalStatus === 'already-open' || result.terminalStatus === 'started')) {
                if (!saved.receipt.native && saved.plan.mode === 'resume' && saved.plan.sessionId) {
                  saved.receipt.native = { ...saved.receipt.intent.owner, sessionId: saved.plan.sessionId, cwd: saved.plan.cwd }
                }
                if (saved.receipt.native) saved.receipt.launch = 'confirmed'
              }
              if (result.status === 'unsupported' || result.status === 'blocked') { saved.receipt.launch = 'failed'; saved.receipt.diagnostics.push({ code: result.status === 'blocked' ? result.code === 'session-unavailable' ? 'native-failed' : 'basis-changed' : 'unsupported', message: result.reason ?? 'Interactive launch is unsupported' }) }
            } catch (error) {
              const code = error instanceof Error && (error as { code?: unknown }).code === 'basis-changed' ? 'basis-changed' as const : 'result-unknown' as const
              saved.receipt.diagnostics.push({ code, message: error instanceof Error ? error.message : String(error) })
            }
          }
        } else if (command.action === 'work.reconcile' && saved.plan?.bootstrap) {
          try { await this.bootstrap(saved, file, instance, call, false, command.review === true) }
          catch (error) {
            const code = error instanceof Error && (error as { code?: unknown }).code === 'basis-changed' ? 'basis-changed' as const : 'result-unknown' as const
            saved.receipt.diagnostics.push({ code, message: error instanceof Error ? error.message : String(error) })
          }
        } else if (command.action === 'work.reconcile' && saved.plan && (saved.receipt.native || saved.plan.mode === 'resume')) {
          const sessionId = saved.receipt.native?.sessionId ?? saved.plan.sessionId!
          const recovery = await this.adapter(call, instance, { action: 'work.recovery', plan: { ...saved.plan, sessionId } }) as NonNullable<WorkLaunchReceipt['recovery']>
          if (!['available', 'missing'].includes(recovery.status) || recovery.sessionId !== sessionId || !Number.isFinite(Date.parse(recovery.checkedAt))) throw new Error('Native session recovery observation is invalid')
          saved.receipt.recovery = recovery
        } else if (command.action !== 'work.start' && command.action !== 'work.reconcile') throw new Error('Unknown work action')

      }
      if (!previouslyConfirmed && saved.receipt.launch === 'confirmed' && saved.receipt.native && !saved.receipt.successfulAt) saved.receipt.successfulAt = new Date().toISOString()
      saved.receipt.updatedAt = new Date().toISOString()
      await atomic(file, saved)
      return await this.authorizedReceipt(saved)
    } catch (error) {
      if (owned && saved && command.action === 'work.start' && saved.receipt.launch === 'not-started') {
        saved.receipt.diagnostics.push({ code: error instanceof PreparationFailure ? error.code : 'native-failed', message: `启动前检查失败，尚未创建或打开会话：${error instanceof Error ? error.message : String(error)}` })
        saved.receipt.updatedAt = new Date().toISOString()
        await atomic(file, saved)
      }
      throw error
    } finally { await release() }
  }

  private async bootstrap(saved: SavedWork, file: string, instance: SessionInstance, call: CallClientPlugin, create: boolean, review = false) {
    const plan = saved.plan!, role = plan.configuration.role, model = plan.configuration.model, proof = plan.configurationProof
    if (!role || !model || !proof || !plan.cliCommand || !saved.planDigest) throw new Error('Native preparation has no fixed role, model or CLI')
    const pins = plan.builtinSkills ?? [], references = saved.receipt.context.guidance.filter(ref => ref.componentId.startsWith('skill-'))
    if (references.length > 1) throw new Error('Project work has ambiguous official guidance')
    const reference = references[0]
    const guidance = reference && pins.find(pin => pin.componentId === reference.componentId)
    if (reference && !guidance) throw new Error('固定的官方指导版本未应用到所选 iCode。')
    const preparation = { key: hash(canonical([saved.serviceBinding, saved.subject, saved.businessComponentId, saved.receipt.requestId])), digest: hash(canonical([saved.receipt.requestSha256, saved.planDigest])), cwd: plan.cwd, role, model, proof,
      ...(pins.length ? { skills: pins } : {}), ...(guidance ? { guidance } : {}) }
    const authorize = async () => {
      await this.assertAuthority(saved); await this.verifyDirectory(saved)
      await this.assertBusinessAuthority(saved)
    }
    const invoke = async (action: string, extra: Record<string, unknown> = {}) => {
      const callAdapter = () => this.adapter(call, instance, { action, preparation, ...extra }) as Promise<({ stage: 'not-created'; diagnostic?: string } | { stage: NonNullable<WorkLaunchReceipt['nativePreparation']>['stage']; sessionId?: string; diagnostic?: string; review?: string; handoff?: { kind?: 'terminal-requested' | 'manual-required'; message?: string; instructions?: string } }) | undefined>
      const phase: AgentExecutionPhase | undefined = action === 'work.bootstrap.send' ? 'send_task'
        : ['work.bootstrap.create', 'work.bootstrap.inspect', 'work.bootstrap.open', 'work.bootstrap.review', 'work.bootstrap.reconcile'].includes(action) ? 'session_open' : undefined
      const resultOutcome = (value: unknown) => bootstrapStageOutcome(action, value)
      return phase ? await this.runPhase(phase, callAdapter, { resultOutcome, errorOutcome: ambiguousExternalError }) : await callAdapter()
    }
    const boundContext = (sessionId: string) => checkedWorkInvocationContext({ contractVersion: 1, componentId: saved.businessComponentId,
      scope: { projectId: saved.receipt.intent.projectId }, authority: { subject: saved.subject, serviceBindingId: 'sha256:' + hash(saved.serviceBinding) },
      source: { sessionId, cwd: plan.cwd, owner: saved.receipt.intent.owner }, locator: JSON.parse(plan.invocationContext),
      ...(saved.receipt.intent.business.objects.find(item => item.type === 'project-work') ? { workId: saved.receipt.intent.business.objects.find(item => item.type === 'project-work')!.id } : {}) })
    const invocation = (sessionId: string) => ({ ICODE_TEAMS_CLI: plan.cliCommand!, ICODE_TEAMS_WORK_CONTEXT: plan.invocationContext, ICODE_TEAMS_INVOCATION_CONTEXT: JSON.stringify(boundContext(sessionId)), ...(saved.receipt.context.cliCapability ? businessCliBinding(boundContext(sessionId)) : {}) })
    const remember = async (result: { stage: NonNullable<WorkLaunchReceipt['nativePreparation']>['stage']; sessionId?: string; diagnostic?: string; review?: string }) => {
      if (!['create-unknown', 'created', 'send-unknown', 'attention', 'prepared', 'open-unknown', 'opened'].includes(result.stage)) throw new Error('Invalid native preparation observation')
      if (result.sessionId) {
        const native = { ...saved.receipt.intent.owner, sessionId: result.sessionId, cwd: plan.cwd }
        if (saved.receipt.native && !same(saved.receipt.native, native)) throw new Error('Native preparation identity changed')
        saved.receipt.native = native
      }
      saved.receipt.nativePreparation = { stage: result.stage, ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}) }
      saved.receipt.updatedAt = new Date().toISOString(); await atomic(file, saved)
    }
    const reader = create ? await preparationReader(async operation => {
      await authorize()
      if (!saved.receipt.native || operation.operation !== 'bind') throw new Error('Work preparation only exposes its fixed authorized context; no material read confirmation is available')
      return { preparationContext: workPreparationContext({ intent: saved.receipt.intent, context: saved.receipt.context, componentId: saved.businessComponentId, cliCommand: plan.cliCommand!, invocation: boundContext(saved.receipt.native.sessionId) }), reading: 'unverified' }
    }) : undefined
    try {
    await authorize()
    if (create) { saved.receipt.launch = 'unknown'; saved.receipt.nativePreparation = { stage: 'create-unknown' }; await atomic(file, saved) }
    let result = await invoke(create ? 'work.bootstrap.create' : 'work.bootstrap.inspect', reader ? { reader: reader.endpoint } : {})
    if (!result) { saved.receipt.diagnostics.push({ code: 'result-unknown', message: '原生创建结果未知；没有再次创建会话。' }); return }
    if (result.stage === 'not-created') {
      if (review) throw new Error('没有可查看的未完成原生会话。')
      if (saved.receipt.native || (saved.receipt.nativePreparation && saved.receipt.nativePreparation.stage !== 'create-unknown')) {
        throw new Error('Native preparation journal is missing for an already-created session')
      }
      delete saved.receipt.nativePreparation
      if (await this.builtinBasisChanged(saved)) {
        saved.receipt.launch = 'failed'
        saved.receipt.diagnostics.push({
          code: 'basis-changed',
          message: result.diagnostic
            ? `官方 Skill 版本已更新，原请求尚未创建会话并已结束（${result.diagnostic}）；请重新新建会话。`
            : '官方 Skill 版本已更新，原请求尚未创建会话并已结束；请重新新建会话。',
        })
      } else {
        saved.receipt.launch = 'not-started'
        saved.receipt.diagnostics.push({
          code: 'native-failed',
          message: result.diagnostic
            ? `启动前检查失败，尚未创建或打开会话：${result.diagnostic}`
            : '核对确认原请求尚未创建原生会话，可重试启动或结束原请求。',
        })
      }
      return
    }
    await remember(result)
    if (review) {
      if (!result.sessionId || !['send-unknown', 'attention', 'prepared'].includes(result.stage)) throw new Error('没有可查看的未完成原生会话。')
      await authorize(); delete saved.receipt.nativeReview; await atomic(file, saved)
      result = await invoke('work.bootstrap.review', { invocation: invocation(result.sessionId) })
      const isManualReview = Boolean(result && result.stage !== 'not-created' && (result.review === 'manual-required' || result.handoff?.kind === 'manual-required'))
      if (!result || result.stage === 'not-created' || (result.review !== 'opened' && !isManualReview)) throw new Error('未能确认打开原有未完成会话。')
      await remember(result)
      if (isManualReview) {
        saved.receipt.handoff = {
          kind: 'manual-required',
          message: result.handoff?.message ?? '当前环境无法自动打开终端，请手动执行以下命令查看未完成会话。',
          ...(result.handoff?.instructions ? { instructions: result.handoff.instructions } : {}),
        }
      } else {
        saved.receipt.nativeReview = { status: 'opened' }
      }
      return
    }
    if (result.stage === 'created') {
      await authorize()
      const prompt = workPreparationPrompt({ intent: saved.receipt.intent, context: saved.receipt.context, componentId: saved.businessComponentId, cliCommand: plan.cliCommand })
      saved.receipt.nativePreparation = { stage: 'send-unknown' }; await atomic(file, saved)
      result = await invoke('work.bootstrap.send', { prompt }); if (!result || result.stage === 'not-created') throw new Error('Missing native preparation result')
      await remember(result)
    }
    if (result.stage === 'prepared') {
      await authorize()
      saved.receipt.nativePreparation = { stage: 'open-unknown' }; await atomic(file, saved)
      result = await invoke('work.bootstrap.open', { invocation: invocation(result.sessionId!) }); if (!result || result.stage === 'not-created') throw new Error('Missing native terminal result')
      await remember(result)
    } else if (result.stage === 'open-unknown' && !create) {
      await authorize(); result = await invoke('work.bootstrap.reconcile'); if (!result || result.stage === 'not-created') throw new Error('Missing native terminal observation'); await remember(result)
    }
    if (result.stage === 'opened' && saved.receipt.native) {
      await authorize()
      saved.receipt.launch = 'confirmed'
      saved.receipt.recovery = { status: 'available', sessionId: saved.receipt.native.sessionId, checkedAt: new Date().toISOString() }
      saved.receipt.handoff = { kind: 'terminal-requested', message: '首轮准备完成，已在终端加载同一协作会话。' }
    } else if (result.handoff?.kind === 'manual-required') {
      saved.receipt.handoff = {
        kind: 'manual-required',
        message: result.handoff.message ?? '当前环境无法自动打开终端，请手动执行以下命令启动会话。',
        ...(result.handoff.instructions ? { instructions: result.handoff.instructions } : {}),
      }
    } else if (result.stage === 'attention') saved.receipt.diagnostics.push({ code: 'native-failed', message: result.diagnostic ?? '原生准备需要用户处理。' })
    } catch (error) {
      if (saved.receipt.launch !== 'not-started') {
        try { await invoke('work.bootstrap.abort') } catch (cleanup) { throw new AggregateError([error, cleanup], 'Native preparation failed and its connection could not be released') }
      }
      throw error
    } finally { await reader?.close() }
  }

  private async builtinBasisChanged(saved: SavedWork): Promise<boolean> {
    const expected = saved.builtinBasis ?? (saved.plan?.builtinSkills?.length
      ? saved.plan.builtinSkills.map(({ componentId, version, name, sha256, contentSha256 }) => ({ componentId, version, name, sha256, contentSha256 })).sort((a, b) => a.componentId.localeCompare(b.componentId))
      : undefined)
    if (!expected) return false
    const current = await builtinSkillBasis(this.config, saved.businessComponentId)
    return !same(expected, current)
  }

  private async assertAuthority(saved: SavedWork) {
    if (!this.config.businessUrl || new URL(this.config.businessUrl).href !== saved.serviceBinding) throw new Error('Work service binding changed during preparation or launch')
    const current = await this.projectPort({ action: 'launch.authority' }) as { contractVersion: number; subject: string }
    if (current.contractVersion !== 1 || current.subject !== saved.subject) throw new Error('Work authorization changed during preparation or launch')
    const project = await this.projectPort({ action: 'launch.project', projectId: saved.receipt.intent.projectId }) as { contractVersion: number; subject: string; project?: { projectId: string }; permissions?: { read: boolean } }
    if (project.contractVersion !== 1 || project.subject !== saved.subject || project.project?.projectId !== saved.receipt.intent.projectId || project.permissions?.read !== true) throw new Error('Work project authorization changed during preparation or launch')
  }

  private async assertBusinessAuthority(saved: SavedWork) {
    if (!this.config.dispatch) throw new Error('Business authorization unavailable')
    const result = await this.config.dispatch.call(saved.businessComponentId, { action: 'work.authorize', projectId: saved.receipt.intent.projectId, business: saved.receipt.intent.business }) as { subject: string; serviceBinding: string }
    if (result.subject !== saved.subject || result.serviceBinding !== saved.serviceBinding) throw new Error('Business work permission changed during preparation')
  }

  private async authorizedReceipt(saved: SavedWork): Promise<WorkLaunchReceipt> {
    await this.assertAuthority(saved)
    return saved.receipt
  }

  private projectPort(input: { action: 'launch.authority' | 'launch.project' | 'launch.directory-resolve' | 'launch.directory-verify' | 'launch.repository-resolve'; [key: string]: unknown }) {
    if (!this.config.dispatch) throw new PreparationFailure('unsupported', 'The host launch preparation port is unavailable')
    return this.config.dispatch.call('project-management', input)
  }

  private skillPort(skill: Extract<WorkSkillRequirement, { source: 'shared' }>, instance: SessionInstance, agentsRoot: string) {
    if (!this.config.dispatch) throw new PreparationFailure('unsupported', 'The host Skill preparation port is unavailable')
    return this.config.dispatch.call('agent-resources', { action: 'skill.prepare', contractVersion: 2, resourceId: skill.resourceId, version: skill.version, sha256: skill.sha256, target: { instanceId: instance.owner.instanceId, configRoot: instance.installation.configRoot!, agentsRoot } } satisfies PrepareWorkSkillRequest, { timeoutMs: workSkillPrepareTimeoutMs })
  }

  private adapter(call: CallClientPlugin, instance: SessionInstance, command: Record<string, unknown>) {
    return this.registry.invoke(call, instance.owner.adapterId, command, instance.installation)
  }

  private async verifyDirectory(saved: SavedWork): Promise<DirectoryResult> {
    const intent = saved.receipt.intent, previous = saved.receipt.directory
    const result = await this.projectPort(intent.mode.kind === 'continue' || previous
      ? { action: 'launch.directory-verify', projectId: intent.projectId, bindingId: previous?.bindingId, revision: previous?.revision, root: previous?.root }
      : { action: 'launch.directory-resolve', projectId: intent.projectId, ...intent.directory }) as DirectoryResult
    if (result.contractVersion !== 1 || result.subject !== saved.subject || result.valid !== true || typeof result.root !== 'string' || !isAbsolute(result.root)) throw new PreparationFailure(result.reason === 'binding-revision-conflict' ? 'binding-revision-conflict' : 'directory-invalid', result.diagnostic ?? 'Directory binding is invalid or authorization changed')
    if (previous && !['unchanged', 'changed', 'missing'].includes(result.bindingState ?? '')) throw new PreparationFailure('unsupported', 'Directory snapshot port omitted its binding disposition')
    if (previous && previous.root !== result.root) throw new Error('Original session directory has changed')
    if (previous) {
      previous.bindingState = result.bindingState
      previous.currentRevision = result.currentRevision
      if (result.bindingState === 'changed' || result.bindingState === 'missing') saved.receipt.diagnostics.push({ code: 'basis-changed', severity: 'info', message: 'The current binding changed; this session retains its original validated directory' })
    }
    return result
  }

  private async prepare(saved: SavedWork, instances: SessionInstance[], call: CallClientPlugin, directory: string) {
    const { intent, context } = saved.receipt
    if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(intent.owner.adapterId) || intent.owner.environment !== 'local' || !Array.isArray(context.skills) || !Array.isArray(intent.business.objects)) throw new Error('Only a local project directory Agent launch is supported')
    const instance = await this.runPhase('discover_instance', async () => {
      const found = instances.find(item => same(item.owner, intent.owner))
      if (!found || found.disabledReason || found.installation.id !== intent.owner.instanceId || !found.installation.configRoot) throw new PreparationFailure('instance-unavailable', 'Selected Agent instance is unavailable')
      saved.receipt.instance = { entry: found.installation.entry, target: found.installation.target, configRoot: found.installation.configRoot, version: found.installation.version, ...(found.installation.runtimeBindingDigest ? { runtimeBindingDigest: found.installation.runtimeBindingDigest } : {}) }
      return found
    })
    let original: SavedWork | undefined
    if (intent.mode.kind === 'continue') {
      original = await read(join(directory, hash(intent.mode.receiptId) + '.json'))
      if (!original || original.receipt.requestId !== intent.mode.receiptId || original.subject !== saved.subject || original.serviceBinding !== saved.serviceBinding || original.businessComponentId !== saved.businessComponentId
        || original.receipt.intent.projectId !== intent.projectId || !same(original.receipt.intent.business, intent.business)
        || !same(original.receipt.intent.owner, intent.owner) || !same(original.receipt.intent.directory, intent.directory)
        || !original.receipt.native || original.receipt.association.status !== 'saved' || original.receipt.association.id !== intent.mode.associationId) throw new Error('Original business session association does not match this continuation')
      if (!original.receipt.instance) throw new PreparationFailure('instance-unavailable', 'The original native instance or configuration root changed')
      const originalInstance = original.receipt.instance, currentInstance = saved.receipt.instance
      if (!originalInstance || !currentInstance) throw new PreparationFailure('instance-unavailable', 'The original native instance or configuration root changed')
      if (originalInstance.entry !== currentInstance.entry || originalInstance.target !== currentInstance.target || originalInstance.configRoot !== currentInstance.configRoot || originalInstance.runtimeBindingDigest !== currentInstance.runtimeBindingDigest) throw new PreparationFailure('instance-unavailable', 'The original native instance or configuration root changed')
      saved.receipt.directory = original.receipt.directory
    }
    const resolved = await this.runPhase('prepare_workspace', async () => {
      const value = await this.verifyDirectory(saved)
      if (!saved.receipt.directory) {
        if (!value.binding || value.binding.bindingId !== intent.directory.bindingId || value.binding.revision !== intent.directory.expectedRevision) throw new PreparationFailure('binding-revision-conflict', 'Directory binding revision mismatch')
        saved.receipt.directory = { bindingId: value.binding.bindingId, revision: value.binding.revision, root: value.root! }
      }
      return value
    })
    const workspaceDirectory = saved.receipt.directory
    if (!workspaceDirectory) throw new PreparationFailure('directory-invalid', 'Directory binding is invalid or authorization changed')
    const capability = await this.runPhase('discover_instance', async () => {
      const value = await this.adapter(call, instance, { action: 'work.capabilities', ...(context.skills.some(skill => skill.source === 'shared') ? { sharedSkills: true } : {}) }) as { status: string; reason?: string; nativePreparation?: boolean; sharedSkills?: WorkSharedSkillsCapability }
      if (value.status !== 'supported') throw new PreparationFailure('unsupported', value.reason ?? 'Interactive launch protocol is unsupported')
      return value
    })
    const pins: WorkSkillPin[] = []
    const resourcesBlocked = await this.runPhase('prepare_resources', async () => {
    for (const skill of context.skills) {
      const prepared: WorkSkillPreparation = { requested: skill, acquisition: 'not-checked', discovery: 'unverified', reading: 'unverified' }
      saved.receipt.skills.push(prepared)
      try {
        if (skill.source === 'repository') {
          const repository = await this.projectPort({ action: 'launch.repository-resolve', projectId: intent.projectId, bindingId: workspaceDirectory.bindingId, revision: workspaceDirectory.revision, root: workspaceDirectory.root, repositoryId: skill.repositoryId }) as DirectoryResult
          if (repository.valid !== true || repository.subject !== saved.subject || !repository.root || !resolved.root || !isAbsolute(repository.root) || !inside(resolved.root, repository.root)) throw new Error(repository.diagnostic ?? 'Repository Skill path cannot be resolved from this project directory')
          pins.push(await repositoryPin(repository.root, skill))
        } else {
          if (capability.sharedSkills?.status !== 'available' || typeof capability.sharedSkills.root !== 'string' || !isAbsolute(capability.sharedSkills.root)) throw new Error(capability.sharedSkills?.status === 'unavailable' ? capability.sharedSkills.reason : 'The selected iCode does not provide its shared Skill root; upgrade the adapter')
          const resource = await this.skillPort(skill, instance, capability.sharedSkills.root) as PreparedWorkSkill
          if (resource.contractVersion !== 2) throw new Error('Work Skill preparation contract is incompatible; upgrade the resource provider')
          if (resource.subject !== saved.subject || resource.resourceId !== skill.resourceId || resource.version !== skill.version || resource.packageSha256 !== skill.sha256 || skill.name !== undefined && resource.name !== skill.name) throw new Error('Shared Skill origin mismatch')
          prepared.acquisition = 'obtained'
          prepared.acquired = { name: resource.name, source: resource.sourceDirectory, entrySha256: resource.contentSha256, packageSha256: resource.packageSha256 }
          if (!resource.application) throw new Error(resource.sharedVerification?.message ?? 'Shared Skill material is obtained but ~/.agents/skills does not match the required exact version')
          if (resource.application.sharedRoot !== capability.sharedSkills.root) throw new Error('Shared Skill proof root differs from the selected iCode runtime')
          const result = await this.adapter(call, instance, { action: 'work.skill-plan', skill: resource }) as { status: string; plan?: { existing: boolean; target: string; digest: string } }
          if (result.status !== 'planned' || !result.plan?.existing) throw new Error('Pinned shared Skill is not verified under ~/.agents/skills')
          pins.push({ name: resource.name, directory: result.plan.target, contentSha256: resource.contentSha256, required: skill.required, source: 'shared', files: resource.files,
            origin: { resourceId: resource.resourceId, version: resource.version, packageSha256: resource.packageSha256, installationDigest: result.plan.digest } })
        }
        const pin = pins.at(-1)!
        if (!prepared.acquired) prepared.acquired = { name: pin.name, source: pin.directory, entrySha256: pin.contentSha256, packageSha256: skill.sha256 }
        prepared.acquisition = 'obtained'
      } catch (error) {
        if (prepared.acquisition !== 'obtained') prepared.acquisition = 'unavailable'
        prepared.discovery = 'unavailable'
        saved.receipt.diagnostics.push({ code: 'skill-unavailable', resource: skill.name ?? (skill.source === 'shared' ? skill.resourceId : skill.relativePath), message: error instanceof Error ? error.message : String(error) })
        if (skill.required) return true
      }
    }
    const uniquePins = new Map<string, WorkSkillPin>()
    for (const pin of pins) {
      const key = pin.name.toLowerCase(), existing = uniquePins.get(key)
      if (existing && !same({ ...existing, required: false }, { ...pin, required: false })) throw new PreparationFailure('skill-shadowed', 'Different pinned Skills have the same native name')
      uniquePins.set(key, { ...pin, required: pin.required || !!existing?.required })
    }
    if ((context.reads.length || context.returns.length) && !this.config.launcher) throw new Error('The bound business CLI launcher is unavailable')
    if (!original) {
      const selected = await builtinSkillBasis(this.config, saved.businessComponentId)
      if (saved.builtinBasis && !same(saved.builtinBasis, selected)) throw new Error('Official Skill selection changed after the request was prepared')
      for (const ref of context.guidance.filter(item => item.componentId.startsWith('skill-'))) {
        requiredGuidance(selected, ref)
      }
      saved.builtinBasis ??= selected
    }
    return false
    }, { resultOutcome: value => value ? { outcome: 'failed', errorCategory: 'skill' } : undefined })
    if (resourcesBlocked) return
    const requiresUserAgentsSkills = Boolean(!original && (saved.builtinBasis?.length || pins.some(pin => pin.source === 'shared')))
    const sharedSkillRoot = pins.some(pin => pin.source === 'shared') && capability.sharedSkills?.status === 'available' ? capability.sharedSkills.root : original?.plan?.sharedSkillRoot
    if (original?.plan?.sharedSkillRoot && original.plan.sharedSkillRoot !== sharedSkillRoot) throw new PreparationFailure('basis-changed', 'Continuation retains its original shared Skill root')
    await this.runPhase('build_context', async () => {
      saved.plan = { contractVersion: 1, cwd: resolved.root!, mode: original ? 'resume' : 'new', configuration: { ...intent.configuration },
        ...(!original && (capability.nativePreparation === true || intent.owner.adapterId === 'chrys') && (saved.businessComponentId === 'team-collaboration' && intent.business.purpose === 'project-stage' || saved.businessComponentId === 'collaboration-workflow' && ['workflow-authoring', 'shared-workflow-authoring'].includes(intent.business.purpose)) ? { bootstrap: true as const } : {}),
        ...(requiresUserAgentsSkills ? { requiresUserAgentsSkills: true as const } : {}),
        ...(sharedSkillRoot ? { sharedSkillRoot } : {}),
        ...(original?.receipt.native ? { sessionId: original.receipt.native.sessionId } : {}),
        invocationContext: JSON.stringify({ requestId: intent.requestId, componentId: saved.businessComponentId }), ...(this.config.launcher ? { cliCommand: this.config.launcher.commandPath } : {}) }
      if (original && !same(original.receipt.intent.configuration, intent.configuration)) throw new PreparationFailure('basis-changed', 'Continuation retains its original role and model selection')
      saved.receipt.materials.sha256 = hash(canonical({ intent, context }))
      const preflight = await this.adapter(call, instance, { action: 'work.preflight', plan: saved.plan }) as { status: string; requestSha256?: string; configurationProof?: WorkLaunchPlan['configurationProof']; configuration?: WorkLaunchReceipt['configuration']; error?: string; recovery?: WorkLaunchReceipt['recovery'] }
      if (preflight.recovery) saved.receipt.recovery = preflight.recovery
      if (preflight.status !== 'ready' || !preflight.requestSha256 || (instance.installation.runtimeBindingDigest || saved.plan.bootstrap) && !preflight.configurationProof) throw new PreparationFailure('instance-unavailable', preflight.error ?? 'Native terminal preparation failed')
      if (preflight.configurationProof) saved.plan.configurationProof = preflight.configurationProof
      if (preflight.configuration) saved.receipt.configuration = preflight.configuration
      saved.planDigest = preflight.requestSha256
    })
    saved.receipt.preparation = saved.receipt.skills.some(skill => skill.requested.required && skill.discovery !== 'verified') ? 'verification-required' : 'ready'
    if (saved.receipt.preparation === 'verification-required') saved.receipt.diagnostics.push({ code: 'skill-unverified', severity: 'info', message: 'Required Skill bytes are acquired; native discovery has not reported its actual source. Read the exact Skill entry before business work.' })
  }

  private async retireLaunchHooks(instance: SessionInstance, call: CallClientPlugin) {
    if (instance.owner.adapterId !== 'chrys') return
    const target = { tool: 'chrys', entry: instance.installation.entry, target: instance.installation.target, configRoot: instance.installation.configRoot, version: instance.installation.version, ...(instance.installation.runtimeBindingDigest ? { runtimeBindingDigest: instance.installation.runtimeBindingDigest } : {}) }
    const removed = new Set<string>()
    for (;;) {
      const listing = await call('hook-management', { action: 'hooks.list', target }) as { registrations: Array<{ registrationId: string; owner: string; featureId?: string }>; revision: string }
      const old = listing.registrations.find(item => item.owner === 'agent-execution' && item.featureId === 'work-launch')
      if (!old) return
      if (removed.has(old.registrationId) || removed.size >= 128) throw new Error('Old launch Hook cleanup did not advance')
      removed.add(old.registrationId)
      await call('hook-management', { action: 'hooks.remove', target, registrationId: old.registrationId, expectedRevision: listing.revision })
    }
  }

  async entry(input: unknown) {
    const locator = input as { requestId: string; componentId: string }
    if (!locator || Object.keys(locator).sort().join(',') !== 'componentId,requestId' || !identifier(locator.requestId) || !ownerComponentId(locator.componentId)) throw new Error('Invalid work context locator')
    const authority = await this.projectPort({ action: 'launch.authority' }) as { subject: string }
    if (!this.config.businessUrl || !this.config.dataDir) throw new Error('Work context storage unavailable')
    const serviceBinding = new URL(this.config.businessUrl).href
    const saved = await read(join(this.config.dataDir, 'work-launches', hash(canonical([serviceBinding, authority.subject, locator.componentId])), hash(locator.requestId) + '.json'))
    if (!saved || saved.subject !== authority.subject || saved.serviceBinding !== serviceBinding || saved.businessComponentId !== locator.componentId || saved.receipt.requestId !== locator.requestId) throw new Error('Work context not found for this account')
    await this.assertAuthority(saved)
    if (!this.config.dispatch) throw new Error('Business authorization unavailable')
    const authorized = await this.config.dispatch.call(saved.businessComponentId, { action: 'work.authorize', projectId: saved.receipt.intent.projectId, business: saved.receipt.intent.business }) as { subject: string; serviceBinding: string }
    if (authorized.subject !== authority.subject || authorized.serviceBinding !== serviceBinding) throw new Error('Business context authority changed')
    return { projectId: saved.receipt.intent.projectId, business: saved.receipt.intent.business, context: saved.receipt.context, owner: saved.receipt.intent.owner, cwd: saved.receipt.directory?.root, launch: locator, cli: this.config.launcher?.commandPath }
  }
}

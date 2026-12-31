// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { AsyncResource } from 'node:async_hooks'
import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { checkedClientRequestIdentity, type CallClientPlugin, type ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import type { PluginCliContribution } from '@icode-teams/plugin-sdk/host'
import { contextPackageLimits, type ContextPackagePlan, type ContextPackageReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import { checkedPreparationPresentation, type WorkflowPreparationPresentation, type WorkflowOverviewMaterial } from '@icode-teams/plugin-sdk/foundation/agent-runtime/preparation-presentation'
import { checkedBusinessCliCapability, checkedBusinessInvocationContext, checkBusinessInvocationAuthority, isConfigurationInvocation, resolvedBusinessCliScope, type BusinessCliCapability, type ConfigurationInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import { isHeadlessLinuxEnvironment } from '@icode-teams/plugin-sdk/foundation/agent-runtime/linux-guidance'

export const HEADLESS_LINUX_ICODE_GUIDANCE =
  '当前 Linux 环境无桌面终端，暂不支持从 Teams 自动拉起 iCode 窗口。请主动在 Linux 上启动 iCode，直接用自然语言完成任务查询、创建、工作、状态同步及 Teams 配置管理。'

export function checkWorkflowPreparationPlan(plan: ContextPackagePlan, componentId: string): void {
  if (plan.manifest.preparationPresentation === undefined) return
  const presentation = checkedPreparationPresentation(plan.manifest.preparationPresentation)
  const context = plan.manifest.inlineContext.value.businessContext as { target?: { scene?: string; templateId?: string } } | undefined
  const target = context?.target, capability = plan.manifest.cliCapability
  const shared = target?.scene === 'shared-template'
  if (componentId !== 'collaboration-workflow' || !plan.businessContextId || !target?.templateId
    || !['shared-template', 'project-template'].includes(target.scene ?? '')
    || capability?.capability !== `collaboration-workflow.${shared ? 'shared' : 'project'}-authoring`
    || capability.guidance.skill !== 'teams-configuration' || !capability.guidance.topics.includes('workflow-authoring')
    || !capability.commands.some(command => command.componentId === componentId && command.commandId === (shared ? 'shared-authoring-read' : 'authoring-read'))
    || presentation.readOnly === capability.commands.some(command => command.componentId === componentId && command.commandId === (shared ? 'shared-draft-save' : 'draft-save'))) throw new Error('Workflow presentation differs from its authorized configuration scene')
  const matches = plan.manifest.materials.filter(material => material.id === presentation.materialId)
  const material = matches[0], reference = material?.reference
  if (matches.length !== 1 || !material.required || material.mediaType !== 'application/json'
    || !reference || Object.keys(reference).sort().join(',') !== 'businessContextId,kind,requestId,templateId'
    || reference.kind !== 'configuration-workflow-overview' || reference.businessContextId !== plan.businessContextId
    || reference.requestId !== plan.manifest.packageId || reference.templateId !== target.templateId) throw new Error('Workflow presentation material differs from its fixed request')
}

type Target = Readonly<Record<string, unknown>>
export interface ConfigurationSessionDefinition {
  preparationPresentation?: WorkflowPreparationPresentation
  title: string
  summary: string
  canView: boolean
  canLaunch: boolean
  canModify: boolean
  capability: BusinessCliCapability
  basis?: Record<string, unknown>
  requiresBasis?: true
  context?: Record<string, unknown>
}
interface Saved {
  schemaVersion: 1
  componentId: string
  requestId: string
  target: Target
  authority: ContextPackageReceipt['authority']
  definition: ConfigurationSessionDefinition
  plan: ContextPackagePlan
  createdAt: string
  requestSha256: string
  display?: { roleName?: string; modelName?: string }
  unresolved?: true
  abandoned?: true
  receipt?: ContextPackageReceipt
  data?: Record<string, unknown>
}
const canonical = (v: unknown): string => JSON.stringify(v, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
const hash = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex')
const storageRootName = 'cfg'
const storageKeyLength = 16
const storageKey = (v: unknown) => hash(v).slice(0, storageKeyLength)
const targetStorageKey = (targetId: string) => targetId.slice(0, storageKeyLength)
const recordFileName = (requestId: string) => storageKey(requestId) + '.json'
const workspaceDirName = (requestId: string) => storageKey(requestId) + '.ws'
const recordFilePattern = new RegExp(`^[a-f0-9]{${storageKeyLength}}\\.json$`)
const requestDigest = (saved: Omit<Saved, 'requestSha256'>) => hash({ componentId: saved.componentId, requestId: saved.requestId, target: saved.target, authority: saved.authority, definition: saved.definition, plan: saved.plan, createdAt: saved.createdAt })
const object = (value: unknown): Record<string, unknown> => { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid configuration session object'); return value as Record<string, unknown> }
function fail(message: string, status = 400): never { throw Object.assign(new Error(message), { status }) }
const fields = (value: Record<string, unknown>, required: string[], optional: string[] = []) => { if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => ![...required, ...optional].includes(key))) fail('Invalid configuration session fields') }
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
async function atomic(file: string, value: unknown) {
  const bytes = canonical(value)
  if (Buffer.byteLength(bytes) > 2 * 1024 * 1024) fail('Configuration session exceeds its storage limit', 413)
  const temporary = file + '.' + randomBytes(8).toString('hex')
  try { await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, flush: true }); await rename(temporary, file) }
  finally { await rm(temporary, { force: true }) }
}
async function read(file: string): Promise<Saved | undefined> {
  let handle
  try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error('Invalid configuration session record')
    const saved = JSON.parse(await handle.readFile('utf8')) as Saved
    if (saved.schemaVersion !== 1 || !uuid(saved.requestId) || !saved.authority || !saved.definition || !saved.plan?.businessContextId || saved.plan.manifest?.cliCapability?.capability !== saved.definition.capability?.capability || saved.requestSha256 !== requestDigest(saved)) throw new Error('Corrupt configuration session record')
    checkedBusinessCliCapability(saved.definition.capability)
    return saved
  } finally { await handle.close() }
}

export class ConfigurationSessions {
  private readonly starting = new Map<string, { requestId: string; authorityDigest: string; promise: Promise<void> }>()
  private readonly failures = new Map<string, { requestId: string; authorityDigest: string; diagnostic: string }>()
  private readonly stop = new AbortController()
  private readonly lifetime = new AsyncResource('configuration-session-start')
  constructor(private readonly componentId: string, private readonly config: ClientPluginConfig, private readonly authorize: (target: Target, call: CallClientPlugin, initial?: unknown, original?: ConfigurationSessionDefinition) => Promise<ConfigurationSessionDefinition>, private readonly commands: PluginCliContribution[], private readonly preparationMaterial?: (definition: ConfigurationSessionDefinition) => WorkflowOverviewMaterial) {}
  dispose() { this.stop.abort() }
  private async identity(call: CallClientPlugin) {
    if (!this.config.businessUrl || !this.config.device?.nodeId || this.config.device.pending) fail('Configuration sessions require a bound service and device', 403)
    const current = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' })), serviceBinding = new URL(this.config.businessUrl).href
    if (current.serviceBindingId !== 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex')) fail('Configuration service changed', 403)
    return { identity: current, authority: { subject: current.subject, serviceBinding, deviceId: this.config.device.nodeId } }
  }
  private async root(authority: Saved['authority']) {
    await mkdir(this.config.dataDir, { recursive: true, mode: 0o700 })
    const root = join(await realpath(this.config.dataDir), storageRootName, storageKey([this.componentId, authority]))
    await mkdir(root, { recursive: true, mode: 0o700 }); return root
  }
  private async locate(configurationId: unknown, authority: Saved['authority']) {
    if (typeof configurationId !== 'string' || !/^[a-f0-9]{64}\.[a-f0-9-]{36}$/i.test(configurationId)) fail('Invalid original configuration locator')
    const [targetId, requestId] = configurationId.split('.')
    const directory = join(await this.root(authority), targetStorageKey(targetId)), file = join(directory, recordFileName(requestId))
    return { configurationId, directory, file, requestId, targetId }
  }
  private check(saved: Saved | undefined, authority: Saved['authority'], requestId?: unknown, configurationId?: string): asserts saved is Saved {
    if (!saved || saved.componentId !== this.componentId || canonical(saved.authority) !== canonical(authority) || requestId !== undefined && requestId !== saved.requestId || saved.plan.businessContextId !== hash(saved.target) + '.' + saved.requestId || configurationId !== undefined && saved.plan.businessContextId !== configurationId) fail('Original configuration session was not found in this account', 404)
  }
  private async definition(target: Target, call: CallClientPlugin, launch = false, initial?: unknown, original?: ConfigurationSessionDefinition) {
    const value = await this.authorize(target, call, initial, original)
    if (!value.canView || launch && !value.canLaunch) fail('Current account cannot perform this configuration operation', 403)
    if (launch && value.requiresBasis && !value.basis) fail('Capture the original business source before preparing this configuration session', 422)
    if (value.context && Buffer.byteLength(canonical(value.context)) > 12_000) fail('Business configuration context exceeds its bounded entry limit', 413)
    if (value.preparationPresentation !== undefined) {
      const presentation = checkedPreparationPresentation(value.preparationPresentation)
      if (this.componentId !== 'collaboration-workflow' || !this.preparationMaterial || !value.basis || presentation.readOnly !== !value.canModify) fail('Invalid workflow preparation definition')
    }
    const capability = checkedBusinessCliCapability(value.capability)
    if (!capability.capability.startsWith(this.componentId + '.') || !value.title || !value.summary || Buffer.byteLength(value.summary) > 4000) fail('Invalid configuration business definition')
    return { ...value, capability }
  }
  private view(saved: Saved, overrides?: { starting?: boolean; diagnostic?: string }) {
    const receipt = saved.receipt
    const starting = overrides?.starting === true
    const abandoned = saved.abandoned === true
    const diagnostic = overrides?.diagnostic ?? receipt?.diagnostic
    const isStartedLoaded = !abandoned && !saved.unresolved && receipt?.start === 'started' && receipt?.context === 'loaded'
    const isUnresolved = !abandoned && (!receipt || saved.unresolved === true || receipt.start === 'unknown' || receipt.context === 'unknown')
    const canAbandon = !starting && !abandoned && !isStartedLoaded && (isUnresolved || receipt?.start === 'not-started' || receipt?.start === 'failed' || receipt?.preparation === 'failed')
    const rawDraft = saved.data?.draft
    const draft = rawDraft && typeof rawDraft === 'object' && !Array.isArray(rawDraft)
      && Number.isSafeInteger((rawDraft as Record<string, unknown>).revision)
      && Number((rawDraft as Record<string, unknown>).revision) >= 1
      && typeof (rawDraft as Record<string, unknown>).operationId === 'string'
      && typeof (rawDraft as Record<string, unknown>).savedAt === 'string'
      ? {
          revision: Number((rawDraft as Record<string, unknown>).revision),
          operationId: String((rawDraft as Record<string, unknown>).operationId),
          savedAt: String((rawDraft as Record<string, unknown>).savedAt),
        }
      : undefined
    return {
      requestId: saved.requestId,
      title: saved.definition.title,
      createdAt: saved.createdAt,
      preparation: receipt?.preparation ?? 'preparing',
      context: abandoned ? (receipt?.context === 'loaded' ? 'loaded' : 'failed') : receipt?.context ?? 'not-loaded',
      start: abandoned ? 'failed' : saved.unresolved ? 'unknown' : receipt?.start ?? 'not-started',
      ...(starting ? { starting: true } : {}),
      ...(abandoned ? { abandoned: true } : {}),
      ...(canAbandon ? { canAbandon: true } : {}),
      opened: !abandoned && receipt?.nativeReview?.status === 'opened',
      ...(receipt?.handoff ? { handoff: receipt.handoff } : {}),
      native: receipt?.native ? { sessionId: receipt.native.sessionId, ...(typeof receipt.native.cwd === 'string' ? { cwd: receipt.native.cwd } : {}) } : undefined,
      roleName: saved.display?.roleName ?? saved.plan.configuration.role,
      modelName: saved.display?.modelName ?? saved.plan.configuration.model,
      roleId: saved.plan.configuration.role,
      modelId: saved.plan.configuration.model,
      ...(draft ? { draft } : {}),
      diagnostic,
    }
  }
  private async remember(saved: Saved, file: string, receipt: ContextPackageReceipt) {
    if (receipt.contractVersion !== 1 || receipt.requestId !== saved.requestId || canonical(receipt.authority) !== canonical(saved.authority) || canonical(receipt.owner) !== canonical(saved.plan.owner) || canonical(receipt.manifest) !== canonical(saved.plan.manifest)) throw new Error('Configuration execution receipt differs from its original request')
    if (!['preparing', 'prepared', 'failed'].includes(receipt.preparation) || !['not-loaded', 'awaiting-read', 'unknown', 'loaded', 'failed', 'unsupported'].includes(receipt.context) || !['not-started', 'unknown', 'started', 'failed'].includes(receipt.start) || receipt.start === 'started' && (!receipt.native || receipt.context !== 'loaded') || receipt.native && (typeof receipt.native.sessionId !== 'string' || !receipt.native.sessionId || typeof receipt.native.cwd !== 'string')) throw new Error('Invalid configuration execution state')
    const release = await acquireFileLock(file + '.lock')
    try {
      const current = await read(file); this.check(current, saved.authority, saved.requestId)
      if (current.abandoned) throw new Error('Configuration request was already abandoned')
      if (current.receipt?.native && receipt.native && canonical(current.receipt.native) !== canonical(receipt.native) || current.receipt?.start === 'started' && receipt.start !== 'started' || current.receipt?.context === 'loaded' && receipt.context !== 'loaded') throw new Error('Late configuration receipt cannot replace the confirmed original result')
      const unresolved = receipt.start === 'unknown' || receipt.context === 'unknown' || current.unresolved && receipt.start === 'not-started' && !['failed', 'unsupported'].includes(receipt.context)
      if (unresolved) current.unresolved = true
      else delete current.unresolved
      current.receipt = receipt; await atomic(file, current); return this.view(current)
    }
    finally { await release() }
  }
  async handle(raw: unknown, call: CallClientPlugin): Promise<unknown> {
    const current = await this.identity(call), result = await this.handleBound(raw, call, current)
    if (canonical((await this.identity(call)).identity) !== canonical(current.identity)) fail('Configuration account changed before returning its result', 403)
    return result
  }
  private async handleBound(raw: unknown, call: CallClientPlugin, current: { identity: ClientRequestIdentity; authority: Saved['authority'] }): Promise<unknown> {
    const input = object(raw), action = String(input.action)
    if (action === 'context.material.read') {
      fields(input, ['action', 'businessContextId', 'requestId', 'materialId', 'offset', 'limit', 'expectedIdentity'])
      if (canonical(checkedClientRequestIdentity(input.expectedIdentity)) !== canonical(current.identity)) fail('Configuration material account changed', 403)
      const location = await this.locate(input.businessContextId, current.authority), saved = await read(location.file)
      this.check(saved, current.authority, input.requestId, location.configurationId)
      checkWorkflowPreparationPlan(saved.plan, this.componentId)
      if (!saved.definition.preparationPresentation || !this.preparationMaterial || input.materialId !== saved.definition.preparationPresentation.materialId) fail('Unknown fixed workflow material', 404)
      const latest = await this.definition(saved.target, call, false, undefined, saved.definition)
      if (latest.canModify !== saved.definition.canModify) fail('Workflow preparation permission changed; reopen from the template page', 409)
      const bytes = Buffer.from(canonical(this.preparationMaterial(saved.definition)))
      const pinned = saved.plan.manifest.materials.find(material => material.id === input.materialId)
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      if (!pinned || pinned.bytes !== bytes.length || pinned.sha256 !== sha256) fail('Fixed workflow material changed', 409)
      if (!Number.isSafeInteger(input.offset) || Number(input.offset) < 0 || Number(input.offset) > bytes.length
        || !Number.isSafeInteger(input.limit) || Number(input.limit) < 1 || Number(input.limit) > contextPackageLimits.maxChunkBytes) fail('Invalid workflow material chunk')
      const nextOffset = Math.min(bytes.length, Number(input.offset) + Number(input.limit))
      return { sha256, bytes: bytes.length, offset: input.offset, nextOffset, content: bytes.subarray(Number(input.offset), nextOffset).toString('base64') }
    }
    if (action === 'context.authorize' || action === 'context.directory.resolve') {
      fields(input, action === 'context.authorize' ? ['action', 'businessContextId', 'requestId'] : ['action', 'businessContextId', 'bindingId', 'expectedRevision', 'expectedIdentity'])
      const location = await this.locate(input.businessContextId, current.authority), saved = await read(location.file); this.check(saved, current.authority, input.requestId, location.configurationId)
      const currentDefinition = await this.definition(saved.target, call, saved.receipt?.start !== 'started' || saved.receipt.context !== 'loaded', undefined, saved.definition)
      if (saved.receipt?.start !== 'started' && saved.definition.preparationPresentation && currentDefinition.canModify !== saved.definition.canModify) fail('Workflow preparation permission changed; reopen from the template page', 409)
      if (action === 'context.authorize') return { subject: current.authority.subject, serviceBinding: current.authority.serviceBinding }
      if (canonical(checkedClientRequestIdentity(input.expectedIdentity)) !== canonical(current.identity) || input.bindingId !== saved.plan.directory.bindingId || input.expectedRevision !== 1) fail('Configuration directory binding changed', 409)
      const expected = join(location.directory, workspaceDirName(saved.requestId)), root = await realpath(expected), info = await lstat(root)
      if (!info.isDirectory() || info.isSymbolicLink() || root !== expected) fail('Configuration workspace changed', 409)
      return { contractVersion: 1, subject: current.authority.subject, valid: true, root, binding: { bindingId: input.bindingId, revision: 1 } }
    }
    if (action === 'assistant.cli.scope') {
      fields(input, ['action', 'reference']); const reference = object(input.reference); fields(reference, ['invocation'])
      const invocation = checkedBusinessInvocationContext(reference.invocation)
      if (!isConfigurationInvocation(invocation)) fail('Configuration CLI requires its original configuration scope', 403)
      return (await this.permission(invocation, call)).scope
    }
    if (!action.startsWith('assistant.session.')) fail('Unsupported configuration session action')
    const kind = action.slice('assistant.session.'.length)
    fields(input, ['action', 'target'], kind === 'prepare' ? ['requestId', 'initial'] : ['start', 'get', 'resume', 'abandon'].includes(kind) ? ['requestId'] : kind === 'list' ? ['offset'] : [])
    const target = object(input.target), targetId = hash(target), directory = join(await this.root(current.authority), targetStorageKey(targetId))
    let previous: Saved | undefined
    if (kind === 'prepare' && uuid(input.requestId)) { previous = await read(join(directory, recordFileName(input.requestId))); if (previous) this.check(previous, current.authority, input.requestId) }
    const definition = ['prepare', 'options', 'list'].includes(kind) ? await this.definition(target, call, kind === 'prepare', input.initial, previous?.definition) : undefined
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const authorityDigest = hash(current.authority)
    if (kind === 'list') {
      const names = (await readdir(directory)).filter(name => recordFilePattern.test(name))
      if (names.length > 256) fail('Configuration session directory requires explicit maintenance', 413)
      const records: Saved[] = []
      for (const name of names) { const saved = await read(join(directory, name)); this.check(saved, current.authority); if (canonical(saved.target) !== canonical(target)) throw new Error('Configuration history target differs'); records.push(saved) }
      records.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.requestId.localeCompare(a.requestId))
      const offset = input.offset ?? 0
      if (!Number.isSafeInteger(offset) || Number(offset) < 0 || Number(offset) > 256) fail('Invalid configuration session page')
      return {
        sessions: records.slice(Number(offset), Number(offset) + 20).map(saved => {
          const active = this.starting.get(join(directory, recordFileName(saved.requestId)))
          const isStarting = Boolean(active && active.requestId === saved.requestId && active.authorityDigest === authorityDigest)
          return this.view(saved, isStarting ? { starting: true } : undefined)
        }),
        hasMore: records.length > Number(offset) + 20,
        ...(records.length > Number(offset) + 20 ? { nextOffset: Number(offset) + 20 } : {}),
      }
    }
    if (kind === 'options') {
      if (!definition!.canLaunch) return { title: definition!.title, canLaunch: false, canModify: definition!.canModify }
      const guidance = isHeadlessLinuxEnvironment(process.platform, process.env) ? { manualGuidance: HEADLESS_LINUX_ICODE_GUIDANCE } : {}
      const instances = await call('agent-management', { action: 'work.instances' }) as { contractVersion: number; instances: Array<{ name?: string; selected?: boolean; disabledReason?: string; capability: { status: string }; owner: ContextPackagePlan['owner'] }> }
      const selected = instances.instances.filter(instance => instance.selected)
      if (instances.contractVersion !== 1 || selected.length !== 1 || selected[0].disabledReason || selected[0].capability?.status !== 'supported' || selected[0].owner.environment !== 'local') {
        return { title: definition!.title, canLaunch: true, canModify: definition!.canModify, ...guidance, environment: { available: false, reason: selected[0]?.disabledReason ?? '请先在 Agent 管理中选择可用的本机协作工具实例。' } }
      }
      const defaults = await call('agent-management', { action: 'work.defaults', owner: selected[0].owner }) as { contractVersion: number; owner: ContextPackagePlan['owner']; configuration?: { role?: string; model?: string; roleLabel?: string; modelLabel?: string } }
      if (defaults.contractVersion !== 1 || canonical(defaults.owner) !== canonical(selected[0].owner) || !defaults.configuration?.role || !defaults.configuration.model) {
        return { title: definition!.title, canLaunch: true, canModify: definition!.canModify, ...guidance, environment: { available: false, reason: '所选 iCode 实例缺少有效的默认角色或模型配置。' } }
      }
      return {
        title: definition!.title,
        canLaunch: true,
        canModify: definition!.canModify,
        ...guidance,
        environment: {
          available: true,
          instanceName: selected[0].name ?? 'iCode',
          roleName: defaults.configuration.roleLabel || defaults.configuration.role,
          modelName: defaults.configuration.modelLabel || defaults.configuration.model,
          roleId: defaults.configuration.role,
          modelId: defaults.configuration.model,
        },
      }
    }
    if (!['prepare', 'start', 'get', 'resume', 'abandon'].includes(kind) || !uuid(input.requestId)) fail('An exact original configuration request is required')
    const configurationId = targetId + '.' + input.requestId, file = join(directory, recordFileName(input.requestId))
    let createdNew = false
    if (kind === 'prepare') {
      const release = await acquireFileLock(join(directory, '.prepare.lock'))
      try {
        let saved = await read(file)
        if (saved) {
          this.check(saved, current.authority, input.requestId)
          if (saved.abandoned) fail('该配置请求已被放弃，请新建会话', 409)
          if (canonical(saved.target) !== canonical(target) || input.initial !== undefined && canonical(saved.definition.basis) !== canonical(definition!.basis)) fail('Configuration request target or captured basis changed', 409)
        }
        else {
          const previous = (await readdir(directory)).filter(name => recordFilePattern.test(name))
          if (previous.length >= 256) fail('Configuration session directory requires explicit maintenance', 413)
          for (const name of previous) {
            const prior = await read(join(directory, name)); this.check(prior, current.authority)
            if (canonical(prior.target) !== canonical(target)) throw new Error('Configuration history target differs')
            if (!prior.abandoned && (!prior.receipt || prior.unresolved || prior.receipt.start === 'unknown')) fail('An original configuration request is unresolved; inspect or retry that request before creating another', 409)
          }
          const instances = await call('agent-management', { action: 'work.instances' }) as { contractVersion: number; instances: Array<{ selected?: boolean; disabledReason?: string; capability: { status: string }; owner: ContextPackagePlan['owner'] }> }
          const selected = instances.instances.filter(instance => instance.selected)
          if (instances.contractVersion !== 1 || selected.length !== 1 || selected[0].disabledReason || selected[0].capability?.status !== 'supported' || selected[0].owner.environment !== 'local') fail('Select an available local Agent instance in Agent management', 422)
          const defaults = await call('agent-management', { action: 'work.defaults', owner: selected[0].owner }) as { contractVersion: number; owner: ContextPackagePlan['owner']; configuration: { role: string; model: string; roleLabel?: string; modelLabel?: string } }
          if (defaults.contractVersion !== 1 || canonical(defaults.owner) !== canonical(selected[0].owner) || !defaults.configuration?.role || !defaults.configuration.model || !this.config.resources) fail('The selected Agent configuration or user Skill is unavailable', 422)
          const configuration = defaults.configuration
          const skills = (await this.config.resources.skills(this.componentId)).filter(skill => skill.artifact.name === definition!.capability.guidance.skill)
          if (skills.length !== 1) fail('The business user Skill is missing or ambiguous', 422)
          const artifact = skills[0].artifact, primary = artifact.files.find(entry => entry.path === 'SKILL.md')
          if (!primary) throw new Error('The user Skill has no entry document')
          const guidanceReferences = definition!.capability.guidance.topics.map(topic => `references/${topic}.md`)
          const opening = definition!.summary
          const plan: ContextPackagePlan = {
            businessContextId: configurationId,
            directory: { kind: 'local', bindingId: configurationId, expectedRevision: 1 },
            owner: selected[0].owner,
            configuration: { role: configuration.role, model: configuration.model },
            manifest: {
              contractVersion: 1,
              packageId: input.requestId,
              version: hash([target, definition]),
              cliCapability: definition!.capability,
              inlineContext: {
                version: hash([target, definition]),
                value: {
                  opening,
                  ...(definition!.context ? { businessContext: definition!.context } : {}),
                  guidance: {
                    componentId: artifact.componentId,
                    id: artifact.name,
                    topics: definition!.capability.guidance.topics,
                    references: guidanceReferences,
                  },
                },
              },
              materials: [],
            },
          }
          if (definition!.preparationPresentation) {
            const bytes = Buffer.from(canonical(this.preparationMaterial!(definition!)))
            plan.manifest.preparationPresentation = definition!.preparationPresentation
            plan.manifest.materials.push({ id: definition!.preparationPresentation.materialId, version: plan.manifest.version, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, mediaType: 'application/json', required: true,
              reference: { kind: 'configuration-workflow-overview', businessContextId: configurationId, requestId: input.requestId, templateId: target.templateId } })
            checkWorkflowPreparationPlan(plan, this.componentId)
          }
          const display = configuration.roleLabel || configuration.modelLabel
            ? { ...(configuration.roleLabel ? { roleName: configuration.roleLabel } : {}), ...(configuration.modelLabel ? { modelName: configuration.modelLabel } : {}) }
            : undefined
          const basis = { schemaVersion: 1 as const, componentId: this.componentId, requestId: input.requestId, target, authority: current.authority, definition: definition!, plan, createdAt: new Date().toISOString() }
          saved = { ...basis, ...(display ? { display } : {}), requestSha256: requestDigest(basis) }; await atomic(file, saved)
          createdNew = true
        }
        await mkdir(join(directory, workspaceDirName(saved.requestId)), { recursive: true, mode: 0o700 })
      } finally { await release() }
    }
    const saved = await read(file); this.check(saved, current.authority, input.requestId)
    if (canonical(saved.target) !== canonical(target)) fail('Configuration request target differs from the original', 409)
    await this.definition(saved.target, call, ['start', 'resume', 'abandon'].includes(kind), undefined, saved.definition)
    if (kind === 'abandon') {
      const releaseAdmission = await acquireFileLock(join(directory, '.prepare.lock'))
      try {
        const release = await acquireFileLock(file + '.lock')
        try {
          const latest = await read(file); this.check(latest, current.authority, input.requestId)
          const activeStart = this.starting.get(file)
          if (activeStart && activeStart.requestId === latest.requestId && activeStart.authorityDigest === authorityDigest) {
            fail('该配置会话仍在后台启动中，请等待当前步骤结束后再放弃', 409)
          }
          if (!latest.abandoned && !latest.unresolved && latest.receipt?.start === 'started' && latest.receipt.context === 'loaded') {
            fail('该配置会话已启动完成，无需放弃', 409)
          }
          if (latest.abandoned) return this.view(latest)
          const diagnostic = '已由用户放弃该未决配置请求'
          latest.abandoned = true
          delete latest.unresolved
          if (!latest.receipt) {
            latest.receipt = {
              contractVersion: 1,
              requestId: latest.requestId,
              authority: latest.authority,
              manifestSha256: hash(latest.plan.manifest),
              manifest: latest.plan.manifest,
              preparation: 'failed',
              context: 'failed',
              start: 'failed',
              association: { status: 'not-linked' },
              directory: join(directory, workspaceDirName(latest.requestId)),
              owner: latest.plan.owner,
              updatedAt: new Date().toISOString(),
              diagnostic,
            }
          } else {
            latest.receipt = {
              ...latest.receipt,
              context: latest.receipt.context === 'loaded' ? 'loaded' : 'failed',
              start: 'failed',
              updatedAt: new Date().toISOString(),
              diagnostic,
            }
          }
          this.failures.delete(file)
          await atomic(file, latest)
          return this.view(latest)
        } finally { await release() }
      } finally { await releaseAdmission() }
    }
    if (saved.abandoned) {
      if (kind === 'get') return this.view(saved)
      fail('该配置请求已被放弃，请新建会话', 409)
    }
    if (kind === 'resume' && saved.receipt?.context === 'loaded' && saved.receipt.start === 'started' && saved.receipt.native) {
      await this.original({ contractVersion: 1, componentId: this.componentId, scope: { kind: 'configuration', configurationId }, authority: { subject: current.identity.subject, serviceBindingId: current.identity.serviceBindingId }, source: { ...saved.receipt.native, owner: saved.plan.owner }, locator: { componentId: this.componentId, requestId: saved.requestId } }, call)
    }
    const activeStart = this.starting.get(file)
    if (kind === 'get' && activeStart && activeStart.requestId === saved.requestId && activeStart.authorityDigest === authorityDigest) {
      return this.view(saved, { starting: true })
    }
    if (kind === 'start' && saved.receipt?.start === 'started' && saved.receipt.context === 'loaded') {
      return this.view(saved)
    }
    if (kind === 'start' && activeStart && activeStart.requestId === saved.requestId && activeStart.authorityDigest === authorityDigest) {
      return this.view(saved, { starting: true })
    }
    if (kind === 'start' && saved.receipt?.start !== 'started') {
      const releaseAdmission = await acquireFileLock(join(directory, '.prepare.lock'))
      try {
        for (const name of (await readdir(directory)).filter(name => recordFilePattern.test(name) && name !== recordFileName(saved.requestId))) {
          const other = await read(join(directory, name)); this.check(other, current.authority)
          if (canonical(other.target) !== canonical(target)) throw new Error('Configuration history target differs')
          if (!other.abandoned && (!other.receipt || other.unresolved || other.receipt.start === 'unknown')) fail('Another original configuration request remains unresolved', 409)
        }
        const release = await acquireFileLock(file + '.lock')
        try { const latest = await read(file); this.check(latest, current.authority, saved.requestId); latest.unresolved = true; await atomic(file, latest) }
        finally { await release() }
      } finally { await releaseAdmission() }
      if (this.config.dispatch && this.config.dependencies) {
        if (this.stop.signal.aborted) fail('Configuration session background runner has stopped', 503)
        this.failures.delete(file)
        const expectedIdentityDigest = canonical(current.identity)
        let task!: Promise<void>
        const runBackground = () => {
          task = (async () => {
            try {
              const receipt = await this.config.dispatch!.call('agent-management', { action: 'context.load', requestId: saved.requestId, expectedAuthority: current.authority }, { timeoutMs: 300_000, signal: this.stop.signal }) as ContextPackageReceipt
              const latestIdentity = checkedClientRequestIdentity(await this.config.dependencies!.call('account-access', { action: 'request-identity' }))
              if (canonical(latestIdentity) !== expectedIdentityDigest) throw new Error('Configuration account changed before committing its receipt')
              await this.remember(saved, file, receipt)
            } catch (error) {
              const diagnostic = error instanceof Error ? error.message.slice(0, 2000) : '配置会话启动失败，请核对原请求。'
              this.failures.set(file, { requestId: saved.requestId, authorityDigest, diagnostic })
              if (this.failures.size > 64) { const oldest = this.failures.keys().next().value; if (oldest !== undefined) this.failures.delete(oldest) }
            } finally {
              if (this.starting.get(file)?.promise === task) this.starting.delete(file)
            }
          })()
          this.starting.set(file, { requestId: saved.requestId, authorityDigest, promise: task })
        }
        this.lifetime.runInAsyncScope(runBackground)
        return this.view({ ...saved, unresolved: true }, { starting: true })
      }
    }
    let receipt: ContextPackageReceipt
    let result: ReturnType<ConfigurationSessions['view']>
    try {
      receipt = await call('agent-management', kind === 'prepare' ? { action: 'context.prepare', requestId: saved.requestId, expectedAuthority: current.authority, plan: saved.plan } : { action: kind === 'start' ? 'context.load' : 'context.get', requestId: saved.requestId, expectedAuthority: current.authority, ...(kind === 'resume' ? { review: true } : {}) }) as ContextPackageReceipt
      if (canonical(checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))) !== canonical(current.identity)) fail('Configuration account changed before committing its receipt', 403)
      result = await this.remember(saved, file, receipt)
    } catch (error) {
      if (kind === 'prepare' && createdNew) {
        const release = await acquireFileLock(join(directory, '.prepare.lock'))
        try {
          const latest = await read(file)
          if (latest && latest.requestId === saved.requestId && !latest.receipt && !latest.unresolved) {
            await rm(file, { force: true })
            await rm(join(directory, workspaceDirName(saved.requestId)), { recursive: true, force: true })
          }
        } finally { await release() }
      }
      throw error
    }
    const recordedFailure = kind === 'get' ? this.failures.get(file) : undefined
    if (recordedFailure && recordedFailure.requestId === saved.requestId && recordedFailure.authorityDigest === authorityDigest && result.start !== 'started' && !result.diagnostic) {
      return { ...result, diagnostic: recordedFailure.diagnostic }
    }
    if (result.start === 'started' && result.context === 'loaded') this.failures.delete(file)
    if (kind === 'resume' && !result.opened && !(!receipt.diagnostic && result.handoff?.instructions)) fail(receipt.diagnostic ?? 'The original configuration session has not been confirmed restored', 409)
    return result
  }
  private async verifyOriginal(invocation: ConfigurationInvocationContext, call: CallClientPlugin) {
    const current = await this.identity(call); checkBusinessInvocationAuthority(invocation, current.identity)
    if (invocation.componentId !== this.componentId) fail('Configuration invocation belongs to another business', 403)
    const location = await this.locate(invocation.scope.configurationId, current.authority), saved = await read(location.file); this.check(saved, current.authority, invocation.locator.requestId, location.configurationId)
    const receipt = saved.receipt
    if (saved.abandoned || saved.unresolved || !receipt?.native || receipt.start !== 'started' || receipt.context !== 'loaded' || canonical(receipt.native) !== canonical({ sessionId: invocation.source.sessionId, cwd: invocation.source.cwd }) || canonical(saved.plan.owner) !== canonical(invocation.source.owner)) fail('Configuration native receipt is unconfirmed or differs from this session', 409)
    const native = await call('agent-management', { action: 'context.get', requestId: saved.requestId, expectedAuthority: saved.authority }) as ContextPackageReceipt
    if (native.contractVersion !== 1 || native.requestId !== saved.requestId || native.start !== 'started' || native.context !== 'loaded' || canonical(native.authority) !== canonical(saved.authority) || canonical(native.owner) !== canonical(saved.plan.owner) || canonical(native.native) !== canonical(receipt.native) || canonical(native.manifest) !== canonical(saved.plan.manifest)) fail('The execution Owner no longer confirms the original configuration receipt', 409)
    return { location, saved }
  }
  async original(invocation: ConfigurationInvocationContext, call: CallClientPlugin) {
    const { saved } = await this.verifyOriginal(invocation, call)
    const currentDefinition = await this.definition(saved.target, call, false, undefined, saved.definition)
    checkBusinessInvocationAuthority(invocation, (await this.identity(call)).identity)
    return { ...saved, currentDefinition }
  }
  async permission(invocation: ConfigurationInvocationContext, call: CallClientPlugin) {
    const saved = await this.original(invocation, call), definition = saved.currentDefinition
    const capability = { ...saved.definition.capability, commands: saved.definition.capability.commands.flatMap(grant => {
      const allowed = definition.capability.commands.find(item => item.componentId === grant.componentId && item.commandId === grant.commandId)
      if (!allowed) return []
      const actions = grant.actions && allowed.actions ? grant.actions.filter(action => allowed.actions!.includes(action)) : grant.actions ?? allowed.actions
      return actions && !actions.length ? [] : [{ ...grant, ...(actions ? { actions } : {}) }]
    }) }
    const baseScope = resolvedBusinessCliScope(capability, hash(saved.plan.manifest), invocation, this.commands.map(command => ({ ...command, componentId: this.componentId })))
    const defaultValues: Record<string, string | number | boolean> = {}
    if (typeof saved.target.projectId === 'string' && saved.target.projectId) defaultValues.project = saved.target.projectId
    if (typeof saved.target.teamId === 'string' && saved.target.teamId) defaultValues.team = saved.target.teamId
    return {
      original: saved,
      scope: {
        ...baseScope,
        mode: 'default-context' as const,
        ...(Object.keys(defaultValues).length ? { defaultValues } : {}),
      },
    }
  }
  async transact<T>(invocation: ConfigurationInvocationContext, call: CallClientPlugin, mutate: (data: Record<string, unknown>, saved: Readonly<Saved>) => Promise<{ data: Record<string, unknown>; result: T }>): Promise<T> {
    const { location, saved: original } = await this.verifyOriginal(invocation, call), release = await acquireFileLock(location.file + '.lock')
    try {
      const saved = await read(location.file); this.check(saved, original.authority, original.requestId, location.configurationId)
      const before = await this.definition(saved.target, call, false, undefined, saved.definition)
      if (!saved.definition.canModify || !before.canModify) fail('Current account cannot modify this configuration', 403)
      const result = await mutate(saved.data ?? {}, saved); saved.data = result.data
      const after = await this.definition(saved.target, call, false, undefined, saved.definition)
      if (!after.canModify) fail('Current account cannot modify this configuration', 403)
      checkBusinessInvocationAuthority(invocation, (await this.identity(call)).identity)
      await atomic(location.file, saved); return result.result
    }
    finally { await release() }
  }
  async inspect(target: Target, requestId: string, call: CallClientPlugin) {
    if (!uuid(requestId)) fail('An exact original configuration request is required')
    const current = await this.identity(call), location = await this.locate(hash(target) + '.' + requestId, current.authority), saved = await read(location.file)
    this.check(saved, current.authority, requestId, location.configurationId)
    if (canonical(saved.target) !== canonical(target)) fail('Configuration history target changed', 409)
    const currentDefinition = await this.definition(saved.target, call, false, undefined, saved.definition)
    if (canonical((await this.identity(call)).identity) !== canonical(current.identity)) fail('Configuration account changed before returning history', 403)
    return { ...saved, currentDefinition }
  }
}

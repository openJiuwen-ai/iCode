// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { installationConfigurationParser, type NativeConfigurationParser } from './configuration/native-parser.js'
import { checkedPreparationPresentation, type WorkflowPreparationPresentation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/preparation-presentation'
import { createHash } from 'node:crypto'
import { readdir, realpath } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { isAbsolute, join } from 'node:path'
import type { BuiltinSkillPin } from '@icode-teams/plugin-sdk/host'
import type { ChrysInstallation } from './discovery.js'
import { chrysConfiguration } from './configuration/configuration.js'
import { ChrysConfigurationAcp, withReadonlyConfigAcp } from './configuration/acp.js'
import { availableNativeModels } from './configuration/native-model.js'
import { ChrysNativeSessions, type NativeStartupPhase } from './native-sessions.js'
import { checkedPreparationConfiguration, restrictedPreparationProfile } from './restricted-profile.js'
import { installationNativeProfileSource, type ConfigurationProfileSource } from './configuration/native-profiles.js'
import { prepareNativeSession, reconcileNativeTerminal, inspectNativePreparation, NativePreparationPreCreateError, type PreparationPorts } from './preparation-journal.js'
import { activeChrysSession, captureSessionLockStamp, confirmedChrysTerminal, resumeChrysTerminal, retireExitedSessionTerminal, sessionTerminalExited, type SessionLockStamp } from './session-terminal.js'
import { readSavedSession } from './saved-session-file.js'
import { userSharedAgentsRoot, verifyBuiltinSkillPin } from './builtin-skill-install.js'
import { readSkillFile } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { readonlyNativeSkillCatalog } from './readonly-skill-catalog.js'
import { skillPathStamp, skillsDirectoryStamp } from './skill-inventory-stamp.js'
import { verifyBuiltinGuidanceDirectory, verifyBuiltinSkillCatalog } from './builtin-skills.js'
import { savedPreparationHistory } from './preparation-history.js'
import { readSessionInvocation } from './session-invocation.js'
import { remoteTools } from '@icode-teams/plugin-sdk/node/local-terminal'
import { supportsVerifiedWorkVersion } from './version.js'
import { mergeEnvironment, WindowsNetworkEnvironmentTracker, type WindowsPersistedEnvironmentReader } from '@icode-teams/plugin-sdk/node/local-terminal'

interface Request {
  key: string; digest: string; cwd: string; role: string; model: string; sessionId?: string
  proof: { roleFingerprint: string; modelFingerprint: string }
  presentation?: WorkflowPreparationPresentation
  guidance?: BuiltinSkillPin
  skills?: BuiltinSkillPin[]
}
type PreparationPhase = NativeStartupPhase | 'configuration.verify' | 'model.environment.prepare' | 'profile.prepare' | 'native.create' | 'native.resume' | 'native.verify' | 'session.persisted.verify' | 'terminal.open'
interface PreparationPhaseMeasurement { phase: PreparationPhase; durationMs: number; outcome: 'completed' | 'failed' }
interface Active { binding: string; request: Request; preparationRole: string; connection: ChrysNativeSessions; sessionId: string; reader?: { url: string; token: string }; dispose(): Promise<void>; timer?: ReturnType<typeof setTimeout>; closing?: Promise<void> }
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
export function preparationConfigurationParser(parser: NativeConfigurationParser): NativeConfigurationParser {
  let model: { digest: string; result: ReturnType<NativeConfigurationParser['parse']> } | undefined
  return {
    resolve: (selector, models, signal) => parser.resolve(selector, models, signal),
    async parse(inputs, signal) {
      signal?.throwIfAborted()
      if (!inputs.length || inputs.some(input => input.kind !== 'model')) return parser.parse(inputs, signal)
      const digest = hash(JSON.stringify(inputs))
      if (model?.digest !== digest) model = { digest, result: parser.parse(inputs, signal) }
      const result = await model.result
      signal?.throwIfAborted()
      return structuredClone(result)
    },
  }
}

const basisChangedError = (message: string) => Object.assign(new Error(message), { code: 'basis-changed' as const })
const hex = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export const MAX_RESTRICTED_PREPARATION_APPROVAL_DENIALS = 4
const MAX_CONFIRMATION_FOLLOWUPS = 1
const NETWORK_ENV_KEY_PATTERN = /^(?:https?_proxy|all_proxy|no_proxy|ssl_cert_file|ssl_cert_dir|requests_ca_bundle|curl_ca_bundle|node_extra_ca_certs)$/i
const networkValues = (values: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(values).filter(([key]) => NETWORK_ENV_KEY_PATTERN.test(key)))
const CONFIRMATION_FOLLOWUP_PROMPT = '【系统核对提示】上一条回复尚未调用 read_fixed_context 完成本轮上下文确认。本轮仅做上下文核对，powershell、shell、CLI 与文件工具均暂不可用，唯一可用工具是 read_fixed_context。请立即调用一次 read_fixed_context({"operation":"bind"})；若返回 mode="inline"（已含 pages），不要调用 read，直接调用一次 read_fixed_context({"operation":"confirm","acknowledgements":{materialId:acknowledge}}) 完成确认后，立即停止工具调用并用面向用户的自然简短简体中文回复（不要提及受限准备轮、工具禁用或内部协议词）。'
const CONFIRMATION_ONLY_FOLLOWUP_PROMPT = '【系统核对提示】本轮已调用 read_fixed_context({"operation":"bind"}) 且必读材料已通过 inline pages 全部交付，但尚未完成 confirm 确认。不要再次调用 bind 或 read，请直接使用刚才 bind 返回的 acknowledge 令牌立即调用一次 read_fixed_context({"operation":"confirm","acknowledgements":{materialId:acknowledge}}) 完成确认（仅传 required=true 必读材料的 acknowledge），然后立即停止工具调用并用面向用户的自然简短简体中文回复（不要提及受限准备轮、工具禁用或内部协议词）。'
const PAGED_CONFIRMATION_FOLLOWUP_PROMPT = '【系统核对提示】本轮已调用 read_fixed_context({"operation":"bind"})（mode="paged"），但尚未完成全部必读材料的阅读与 confirm 确认。请按必读材料清单逐页调用 read_fixed_context({"operation":"read",...}) 读完后，再调用一次 read_fixed_context({"operation":"confirm","acknowledgements":{materialId:acknowledge}}) 完成确认，随后立即停止工具调用并用面向用户的自然简短简体中文回复（不要提及受限准备轮、工具禁用或内部协议词）。'
const explicitRejectDecisionIds = ['reject_once', 'reject', 'deny', 'reject_always'] as const

async function readPreparationReaderStatus(reader: { url: string; token: string }): Promise<{ requiresConfirmation: boolean; confirmed: boolean; bound?: boolean; inline?: boolean; requiredMaterialIds?: string[] }> {
  const endpoint = new URL(reader.url)
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 'status', method: 'teams/preparation_status' })
  const raw = await new Promise<string>((resolve, reject) => {
    const req = httpRequest({
      hostname: endpoint.hostname,
      port: endpoint.port,
      path: endpoint.pathname,
      method: 'POST',
      headers: {
        authorization: `Bearer ${reader.token}`,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
      },
      timeout: 5_000,
    }, res => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += buf.length
        if (size > 16_384) { req.destroy(new Error('Preparation reader status response exceeds limit')); return }
        chunks.push(buf)
      })
      res.on('end', () => {
        if (res.statusCode !== 200) { reject(new Error(`Preparation reader status failed (${res.statusCode})`)); return }
        resolve(Buffer.concat(chunks).toString('utf8'))
      })
    })
    req.on('timeout', () => req.destroy(new Error('Preparation reader status timed out')))
    req.on('error', reject)
    req.end(payload)
  })
  const reply = JSON.parse(raw) as { result?: { requiresConfirmation?: unknown; confirmed?: unknown; bound?: unknown; inline?: unknown; requiredMaterialIds?: unknown }; error?: { message?: string } }
  if (reply.error) throw new Error(reply.error.message ?? 'Preparation reader status rejected')
  if (!reply.result || typeof reply.result.requiresConfirmation !== 'boolean' || typeof reply.result.confirmed !== 'boolean') {
    throw new Error('Invalid preparation reader status response')
  }
  const requiredMaterialIds = Array.isArray(reply.result.requiredMaterialIds) && reply.result.requiredMaterialIds.every(item => typeof item === 'string')
    ? reply.result.requiredMaterialIds
    : undefined
  return {
    requiresConfirmation: reply.result.requiresConfirmation,
    confirmed: reply.result.confirmed,
    ...(typeof reply.result.bound === 'boolean' ? { bound: reply.result.bound } : {}),
    ...(typeof reply.result.inline === 'boolean' ? { inline: reply.result.inline } : {}),
    ...(requiredMaterialIds ? { requiredMaterialIds } : {}),
  }
}

export interface PreparationApprovalRequest {
  id: string
  kind: string
  title?: string
  decisions?: Array<{ id: string; label?: string; kind?: string }>
}
interface PreparationReadState {
  connection: string
  session: { status?: string }
  requests: PreparationApprovalRequest[]
  items: Array<{ kind: string; text: string }>
  error?: string
}

export function selectRestrictedPreparationRejectDecision(request: PreparationApprovalRequest): string | undefined {
  if (request.kind !== 'approval' || !Array.isArray(request.decisions) || request.decisions.length === 0) return undefined
  const isSafeRejectId = (id: string) => typeof id === 'string' && id.length > 0 && !/^(?:allow|approve)/i.test(id)
  const byKind =
    request.decisions.find(item => item.kind === 'reject_once' && isSafeRejectId(item.id)) ??
    request.decisions.find(item => item.kind === 'reject_always' && isSafeRejectId(item.id))
  if (byKind) return byKind.id
  for (const candidate of explicitRejectDecisionIds) {
    const match = request.decisions.find(item => item.kind === undefined && item.id === candidate)
    if (match) return match.id
  }
  return undefined
}

async function directoryEntriesStamp(directory: string): Promise<string> {
  let names: string[]
  try {
    names = (await readdir(directory)).sort()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'absent'
    throw error
  }
  const stamps = await Promise.all(names.map(async name => `${name}:${await skillPathStamp(join(directory, name))}`))
  return hash(JSON.stringify(stamps))
}

interface VerifiedConfigurationCacheEntry {
  cacheKey: string
  stamp: string
  skillStamp?: string
  verifiedSkillCatalog: boolean
  loadedGuidance: boolean
  config: {
    role: { resource: { builtin?: boolean }; content: string; revision: string }
    model: { content: string; revision: string }
    protectedBuiltin: boolean | undefined
    root: string
    python: string
    configRoot: string
    guidance?: string
  }
}

export class RestrictedPreparations {
  private readonly active = new Map<string, Active>()
  private readonly cleanupFailures = new Map<string, Error>()
  private readonly networkSnapshots = new Map<string, { at: number; set: Record<string, string>; unset: string[] }>()
  private readonly recentlyReleased = new Map<string, { at: number; sessionId: string; cwd: string; binding: string; lockStamp: SessionLockStamp }>()
  private readonly verifiedConfigCache = new Map<string, VerifiedConfigurationCacheEntry>()
  private readonly verifiedConfigsByKey = new Map<string, VerifiedConfigurationCacheEntry>()
  private readonly pendingProfileCleanups = new Set<Promise<void>>()
  private readonly profileCleanupErrors: unknown[] = []
  private readonly networkEnvironment: WindowsNetworkEnvironmentTracker
  private readonly hostPlatform: NodeJS.Platform
  private readonly startTerminal?: NonNullable<Parameters<typeof resumeChrysTerminal>[5]>['start']
  constructor(
    private readonly dataDir: string,
    private readonly terminalDataDir: string,
    options: { platform?: NodeJS.Platform; readWindowsEnvironment?: WindowsPersistedEnvironmentReader; startTerminal?: NonNullable<Parameters<typeof resumeChrysTerminal>[5]>['start'] } = {},
  ) {
    this.hostPlatform = options.platform ?? process.platform
    this.startTerminal = options.startTerminal
    this.networkEnvironment = new WindowsNetworkEnvironmentTracker({
      platform: this.hostPlatform,
      readWindows: options.readWindowsEnvironment,
    })
  }
  private binding(installation: ChrysInstallation) {
    return JSON.stringify([installation.entry, installation.target, installation.version, installation.runtimeBindingDigest, installation.paths.config, installation.paths.sessionRoot, installation.paths.python])
  }
  async verifySession(installation: ChrysInstallation, native: { sessionId: string; cwd: string }) {
    const current = [...this.active.values()].find(value => value.sessionId === native?.sessionId && value.request.cwd === native?.cwd && value.binding === this.binding(installation))
    if (!current || current.closing) throw new Error('The exact preparation session is not held by this adapter')
    await current.connection.verifyRestrictedPreparation(current.sessionId, current.preparationRole, current.request.model)
    const state = await current.connection.call({ action: 'native.read', sessionId: current.sessionId })
    if (state.connection !== 'connected' || !['active', 'idle'].includes(state.session.status)) throw new Error('The exact native preparation connection is unavailable')
    return { verified: true }
  }
  private check(request: Request) {
    const expected = ['cwd', 'digest', 'key', 'model', 'proof', 'role', ...(request?.sessionId ? ['sessionId'] : []), ...(request?.guidance ? ['guidance'] : []), ...(request?.skills ? ['skills'] : []), ...(request?.presentation ? ['presentation'] : [])].sort().join(',')
    if (!request || Object.keys(request).sort().join(',') !== expected || !hex(request.key) || !hex(request.digest) || !isAbsolute(request.cwd)
      || typeof request.role !== 'string' || typeof request.model !== 'string' || !request.proof || !hex(request.proof.roleFingerprint) || !hex(request.proof.modelFingerprint)) throw new Error('Invalid native preparation request')
    if (request.presentation !== undefined) {
      checkedPreparationPresentation(request.presentation)
      if (request.guidance?.componentId !== 'skill-teams-configuration' || request.guidance.name !== 'teams-configuration') throw new Error('Workflow presentation requires its pinned configuration guidance')
    }
    if (request.sessionId !== undefined && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(request.sessionId)) throw new Error('Invalid existing preparation session')
    if (request.skills !== undefined && (!Array.isArray(request.skills) || request.skills.length > 128) || request.guidance && !request.skills?.some(pin => pin.componentId === request.guidance?.componentId && pin.contentSha256 === request.guidance.contentSha256 && pin.sha256 === request.guidance.sha256)) throw new Error('Invalid official guidance selection')
  }
  private scheduleProfileDispose(disposeProfile: () => Promise<void>) {
    const task = Promise.resolve()
      .then(() => disposeProfile())
      .then(
        () => undefined,
        error => { this.profileCleanupErrors.push(error) },
      )
      .finally(() => { this.pendingProfileCleanups.delete(task) })
    this.pendingProfileCleanups.add(task)
  }
  private async configurationFingerprint(
    installation: ChrysInstallation,
    request: Request,
    source: ConfigurationProfileSource | undefined,
    includeSkills: boolean,
  ): Promise<{ baseStamp: string; skillStamp?: string }> {
    const configRoot = installation.paths.config!.path!
    const pythonPath = installation.paths.python!.path!
    const builtinDir = source && !('unavailable' in source) ? source.builtinDirectory : undefined
    const guidanceFiles = request.guidance
      ? [
          join(request.guidance.directory, 'SKILL.md'),
          ...(request.presentation ? [join(request.guidance.directory, 'references/workflow-authoring.md')] : []),
        ]
      : []
    const skillDirs = includeSkills && installation.environment
      ? [
          join(userSharedAgentsRoot(installation.environment), 'skills'),
          join(configRoot, 'skills'),
          join(request.cwd, '.agents', 'skills'),
          join(request.cwd, '.chrys', 'skills'),
        ]
      : []
    const [baseParts, skillParts] = await Promise.all([
      Promise.all([
        skillPathStamp(pythonPath),
        skillPathStamp(join(configRoot, 'settings.yaml')),
        skillPathStamp(join(request.cwd, '.chrys', 'settings.yaml')),
        directoryEntriesStamp(join(configRoot, 'agents')),
        directoryEntriesStamp(join(configRoot, 'models')),
        builtinDir ? directoryEntriesStamp(builtinDir) : Promise.resolve('none'),
        ...guidanceFiles.map(file => skillPathStamp(file)),
      ]),
      skillDirs.length
        ? Promise.all(skillDirs.map(dir => skillsDirectoryStamp(dir)))
        : Promise.resolve(undefined),
    ])
    return {
      baseStamp: hash(JSON.stringify(baseParts)),
      ...(skillParts ? { skillStamp: hash(JSON.stringify(skillParts)) } : {}),
    }
  }
  private configurationCacheKey(installation: ChrysInstallation, request: Request) {
    return hash(JSON.stringify([
      this.binding(installation),
      request.role,
      request.model,
      request.proof.roleFingerprint,
      request.proof.modelFingerprint,
      request.cwd,
      request.guidance ?? null,
      request.skills ?? null,
      request.presentation ?? null,
    ]))
  }
  private async configuration(installation: ChrysInstallation, request: Request, parser: NativeConfigurationParser | undefined, options?: { verifySkillCatalog?: boolean; loadGuidance?: boolean; allowKeyCache?: boolean }) {
    const config = installation.paths.config, root = installation.paths.sessionRoot, python = installation.paths.python
    if (!['darwin', 'linux', 'win32'].includes(process.platform) || !supportsVerifiedWorkVersion(installation.version) || !installation.environment || config?.confidence !== 'verified' || !config.path || root?.confidence !== 'verified' || !root.path || python?.confidence !== 'verified' || !python.path) throw new Error('Selected iCode does not have a verified restricted preparation runtime')
    const target = { entry: installation.entry, target: installation.target, configRoot: config.path, version: installation.version, ...(installation.runtimeBindingDigest ? { runtimeBindingDigest: installation.runtimeBindingDigest } : {}) }
    const source = await installationNativeProfileSource(installation)
    const hasFileProfileSource = Boolean(source && !('unavailable' in source))
    const willVerifySkillCatalog = Boolean(request.skills?.length && options?.verifySkillCatalog !== false)
    const willLoadGuidance = Boolean(request.guidance && options?.loadGuidance !== false)
    if (request.guidance) await verifyBuiltinGuidanceDirectory(installation.environment, request.guidance)
    const cacheKey = this.configurationCacheKey(installation, request)
    const cached = hasFileProfileSource
      ? this.verifiedConfigCache.get(cacheKey)
      : options?.allowKeyCache
        ? this.verifiedConfigsByKey.get(request.key)
        : undefined
    const beforeFingerprint = await this.configurationFingerprint(installation, request, source, willVerifySkillCatalog)
    if (
      cached
      && cached.cacheKey === cacheKey
      && cached.stamp === beforeFingerprint.baseStamp
      && (!willVerifySkillCatalog || (cached.verifiedSkillCatalog && cached.skillStamp === beforeFingerprint.skillStamp))
      && (!willLoadGuidance || cached.loadedGuidance)
    ) {
      if (request.guidance && !willVerifySkillCatalog) {
        await verifyBuiltinSkillPin(request.guidance)
      }
      return cached.config
    }
    const readRoleAndModel = (connection?: ChrysConfigurationAcp) => Promise.all([
      chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'agent', key: request.role }, installation.environment!, undefined, connection, source, parser),
      chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'model', key: request.model }, installation.environment!, undefined, connection, undefined, parser),
    ])
    const [role, model] = hasFileProfileSource
      ? await readRoleAndModel()
      : await withReadonlyConfigAcp(target.entry, target.configRoot, installation.environment, target.version, connection => readRoleAndModel(connection))
    if (!('document' in role) || !role.document || !('document' in model) || !model.document || role.document.revision !== request.proof.roleFingerprint || model.document.revision !== request.proof.modelFingerprint) throw basisChangedError('Selected iCode role or model changed during preparation')
    const protectedBuiltin = source && !('unavailable' in source) && source.protectedPrompts && role.document.resource.builtin === true
    checkedPreparationConfiguration({ role: request.role, roleContent: role.document.content, model: request.model, modelContent: model.document.content, protectedBuiltin })
    const loadGuidanceText = async (): Promise<string | undefined> => {
      if (!willLoadGuidance || !request.guidance) return undefined
      const bytes = (await readSkillFile(join(request.guidance.directory, 'SKILL.md'), 64 * 1024)).bytes
      if (hash(bytes) !== request.guidance.contentSha256) throw basisChangedError('Official guidance changed before preparation')
      let text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (request.presentation) {
        const reference = (await readSkillFile(join(request.guidance.directory, 'references/workflow-authoring.md'), 64 * 1024)).bytes
        if (hash(reference) !== request.guidance.files.find(file => file.path === 'references/workflow-authoring.md')?.sha256) throw basisChangedError('Workflow presentation guidance changed before preparation')
        text += '\n\n' + new TextDecoder('utf-8', { fatal: true }).decode(reference)
      }
      return text
    }
    const [skillsOutcome, guidanceOutcome] = await Promise.allSettled([
      willVerifySkillCatalog
        ? readonlyNativeSkillCatalog(join(this.dataDir, 'skill-catalog'), installation, request.cwd, { name: request.role, content: role.document.content })
          .then(catalog => verifyBuiltinSkillCatalog(catalog, request.skills!))
        : request.guidance
          ? verifyBuiltinSkillPin(request.guidance)
          : Promise.resolve(),
      loadGuidanceText(),
    ])
    if (skillsOutcome.status === 'rejected') throw skillsOutcome.reason
    if (guidanceOutcome.status === 'rejected') throw guidanceOutcome.reason
    const guidance = guidanceOutcome.value
    const verified = { role: role.document, model: model.document, protectedBuiltin, root: root.path, python: python.path, configRoot: config.path, guidance }
    const afterFingerprint = await this.configurationFingerprint(installation, request, source, willVerifySkillCatalog)
    if (afterFingerprint.baseStamp === beforeFingerprint.baseStamp && (!willVerifySkillCatalog || afterFingerprint.skillStamp === beforeFingerprint.skillStamp)) {
      const entry: VerifiedConfigurationCacheEntry = {
        cacheKey,
        stamp: beforeFingerprint.baseStamp,
        ...(beforeFingerprint.skillStamp ? { skillStamp: beforeFingerprint.skillStamp } : {}),
        verifiedSkillCatalog: willVerifySkillCatalog,
        loadedGuidance: willLoadGuidance,
        config: verified,
      }
      if (hasFileProfileSource) {
        if (this.verifiedConfigCache.size >= 32) this.verifiedConfigCache.clear()
        this.verifiedConfigCache.set(cacheKey, entry)
      }
      if (this.verifiedConfigsByKey.size >= 32) this.verifiedConfigsByKey.clear()
      this.verifiedConfigsByKey.set(request.key, entry)
    }
    return verified
  }
  async call(installation: ChrysInstallation, action: string, request: Request, options?: { prompt?: string; invocation?: Record<string, string>; reader?: { url: string; token: string }; runtimeEnv?: Record<string, string>; onPhase?: (measurement: PreparationPhaseMeasurement) => void }) {
    const measured = async <T>(phase: PreparationPhase, work: () => Promise<T>): Promise<T> => {
      const started = performance.now()
      let result: T
      try { result = await work() }
      catch (error) {
        try { options?.onPhase?.({ phase, durationMs: performance.now() - started, outcome: 'failed' }) }
        catch { throw error }
        throw error
      }
      options?.onPhase?.({ phase, durationMs: performance.now() - started, outcome: 'completed' })
      return result
    }
    this.check(request)
    const nativeParser = await installationConfigurationParser(installation)
    const parser = action === 'work.bootstrap.create' && nativeParser ? preparationConfigurationParser(nativeParser) : nativeParser
    const configuration = (verification?: { verifySkillCatalog?: boolean; loadGuidance?: boolean; allowKeyCache?: boolean }) =>
      measured('configuration.verify', () => this.configuration(installation, request, parser, verification))
    if (options?.reader && (!/^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/context$/.test(options.reader.url) || !/^[a-f0-9]{64}$/.test(options.reader.token) || Object.keys(options.reader).sort().join(',') !== 'token,url')) throw new Error('Invalid fixed preparation reader')
    const cleanupFailure = this.cleanupFailures.get(request.key)
    if (cleanupFailure && action !== 'work.bootstrap.abort') throw new Error(`The previous native preparation connection could not be released: ${cleanupFailure.message}`)
    if (!['work.bootstrap.create', 'work.bootstrap.send', 'work.bootstrap.open', 'work.bootstrap.direct-open', 'work.bootstrap.reconcile', 'work.bootstrap.inspect', 'work.bootstrap.review', 'work.bootstrap.abort'].includes(action)) throw new Error('Unknown native preparation action')
    const directory = join(this.dataDir, 'native-preparations')
    const existing = this.active.get(request.key)
    if (existing && JSON.stringify(existing.request) !== JSON.stringify(request)) throw new Error('Active native preparation identity changed')
    const dispose = async () => {
      const current = this.active.get(request.key)
      if (!current) return
      if (current.timer) { clearTimeout(current.timer); current.timer = undefined }
      if (!current.closing) current.closing = current.dispose()
      try { await current.closing; this.active.delete(request.key) } catch (error) { current.closing = undefined; throw error }
    }
    if (action === 'work.bootstrap.abort') { await dispose(); this.cleanupFailures.delete(request.key); this.networkSnapshots.delete(request.key); this.recentlyReleased.delete(request.key); this.verifiedConfigsByKey.delete(request.key); return { status: 'released' } }
    if (action === 'work.bootstrap.inspect') {
      const record = await inspectNativePreparation(directory, request.key, request.digest, async () => { await configuration() })
      return record ?? { stage: 'not-created' as const }
    }
    if (action === 'work.bootstrap.direct-open') {
      if (typeof request.sessionId !== 'string' || !request.sessionId) throw new Error('Direct open requires an exact existing native session')
      if (!options?.invocation) throw new Error('Direct open requires an exact session invocation context')
      await configuration({ verifySkillCatalog: false, loadGuidance: false })
      const native = { sessionId: request.sessionId, cwd: request.cwd }
      const result = await measured('terminal.open', () => resumeChrysTerminal(
        this.terminalDataDir,
        installation,
        native,
        options.invocation,
        { role: request.role, model: request.model },
        {
          validate: async () => {},
          ...(this.startTerminal ? { start: this.startTerminal } : {}),
          ...(options.runtimeEnv ? { runtimeEnv: options.runtimeEnv } : {}),
        },
      ))
      if (result.status === 'resumed' || result.status === 'already-open') {
        return { stage: 'opened' as const, sessionId: request.sessionId }
      }
      throw new Error('原生会话直接打开未确认；请核对原终端状态。')
    }
    if (action === 'work.bootstrap.review') {
      const original = await inspectNativePreparation(directory, request.key, request.digest, async () => { await configuration() })
      if (!original?.sessionId || !['send-unknown', 'attention', 'prepared'].includes(original.stage)) throw new Error('No exact incomplete native session is available for review')
      if (this.active.has(request.key) || await activeChrysSession(installation, original.sessionId)) throw new Error('原生准备会话仍被占用，请稍后核对；没有重复打开。')
      const native = { sessionId: original.sessionId, cwd: request.cwd }
      const result = await measured('terminal.open', () => resumeChrysTerminal(this.terminalDataDir, installation, native, options?.invocation, { role: request.role, model: request.model }, options?.runtimeEnv ? { runtimeEnv: options.runtimeEnv } : undefined))
      if (result.status !== 'resumed') throw new Error('原生会话占用状态发生变化，请核对原终端。')
      return { ...original, review: 'opened' as const }
    }
    if (action === 'work.bootstrap.reconcile') return reconcileNativeTerminal(directory, request.key, request.digest, {
      authorize: async () => { await configuration() },
      isOpen: async sessionId => confirmedChrysTerminal(this.terminalDataDir, installation, sessionId),
      reopenIfExited: async sessionId => {
        const root = installation.paths.sessionRoot
        if (!root?.path || root.confidence !== 'verified') throw new Error('无法核验原 iCode 会话的运行目录')
        if (!await sessionTerminalExited(join(this.terminalDataDir, 'session-terminals'), JSON.stringify([root.path, sessionId]))) return false
        await configuration()
        const native = { sessionId, cwd: request.cwd }, invocation = await readSessionInvocation(this.terminalDataDir, installation, native)
        if (!invocation) throw new Error('原会话的业务调用绑定缺失，无法恢复；没有新建会话。')
        await measured('terminal.open', () => resumeChrysTerminal(this.terminalDataDir, installation, native, invocation, { role: request.role, model: request.model }, options?.runtimeEnv ? { runtimeEnv: options.runtimeEnv } : undefined))
        return confirmedChrysTerminal(this.terminalDataDir, installation, sessionId)
      },
    })
    let newlyActive: Active | undefined
    const verifySkillCatalog = action === 'work.bootstrap.create' || !existing && action !== 'work.bootstrap.open'
    const loadGuidance = action === 'work.bootstrap.create'
    let pinnedConfiguration: Awaited<ReturnType<RestrictedPreparations['configuration']>> | undefined
    const verifyConfiguration = async () => {
      if (pinnedConfiguration) return pinnedConfiguration
      const allowKeyCache = action === 'work.bootstrap.open' && this.recentlyReleased.has(request.key)
      pinnedConfiguration = await configuration({ verifySkillCatalog, loadGuidance, allowKeyCache })
      return pinnedConfiguration
    }
    type PrefetchedModelEnv =
      | { ok: true; modelContent: string; fresh: Awaited<ReturnType<WindowsNetworkEnvironmentTracker['refresh']>> }
      | { ok: false; error: unknown }
    const modelAndEnvironment = (configRoot: string) => measured('model.environment.prepare', async () => {
      const selected = (await availableNativeModels(configRoot, parser)).filter(item => item.profile.id === request.model)
      if (selected.length !== 1) throw new Error('Selected native model file cannot be identified')
      if (hash(JSON.stringify([selected[0].path, selected[0].content, ...(selected[0].byteRevision ? [selected[0].byteRevision] : [])])) !== request.proof.modelFingerprint) throw basisChangedError('Selected model changed before restricted preparation')
      const modelContent = selected[0].content
      const references = new Set([...modelContent.matchAll(/\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g)].map(match => match[1]))
      const fresh = await this.networkEnvironment.refresh(references)
      return { modelContent, fresh }
    })
    let prefetchedModelEnv: Promise<PrefetchedModelEnv> | undefined
    const startModelAndNetworkPrefetch = () => {
      if (prefetchedModelEnv || action !== 'work.bootstrap.create' || this.hostPlatform !== 'win32') return
      const configPath = installation.paths.config?.confidence === 'verified' ? installation.paths.config.path : undefined
      if (!configPath) return
      prefetchedModelEnv = (async (): Promise<PrefetchedModelEnv> => {
        try {
          const { modelContent, fresh } = await modelAndEnvironment(configPath)
          return { ok: true, modelContent, fresh }
        } catch (error) {
          return { ok: false, error }
        }
      })()
    }
    startModelAndNetworkPrefetch()
    const ports: PreparationPorts = {
      authorize: async () => { await verifyConfiguration() },
      create: async () => {
        const pinned = await verifyConfiguration()
        let modelContent: string
        let fresh: Awaited<ReturnType<WindowsNetworkEnvironmentTracker['refresh']>>
        if (prefetchedModelEnv) {
          const prefetched = await prefetchedModelEnv
          if (!prefetched.ok) throw prefetched.error
          modelContent = prefetched.modelContent
          fresh = prefetched.fresh
        } else {
          const prepared = await modelAndEnvironment(pinned.configRoot)
          modelContent = prepared.modelContent
          fresh = prepared.fresh
        }
        const networkOnlySet = networkValues(fresh.set)
        const networkOnlyUnset = fresh.unset.filter(key => NETWORK_ENV_KEY_PATTERN.test(key))
        this.networkSnapshots.set(request.key, { at: Date.now(), set: networkOnlySet, unset: networkOnlyUnset })
        const remoteNetwork = networkValues(remoteTools()?.values ?? {})
        const baseHost = mergeEnvironment(process.env, { ...remoteNetwork, ...fresh.set }, { platform: this.hostPlatform, unset: fresh.unset })
        const inherited = mergeEnvironment(baseHost, installation.environment, { platform: this.hostPlatform })
        const profile = await measured('profile.prepare', () => restrictedPreparationProfile({
          directory: join(this.dataDir, 'restricted-profiles'),
          sessionRoot: pinned.root,
          verifiedConfigRoot: pinned.configRoot,
          role: request.role,
          roleContent: pinned.role.content,
          protectedBuiltin: pinned.protectedBuiltin,
          model: request.model,
          modelContent,
          modelEnvironment: {},
          systemEnvironment: inherited,
          unsetEnvironment: fresh.unset,
          guidance: pinned.guidance,
          presentation: request.presentation,
          resume: Boolean(request.sessionId),
        }))
        const connection = new ChrysNativeSessions({ entry: pinned.python, args: ['-I', '-B', profile.entry], acpArgs: ['--agent', profile.preparationRole, '--approval', 'manual'], version: installation.version!, environment: profile.environment, unsetEnvironment: fresh.unset, processCwd: request.cwd, preparationReader: options?.reader,
          inheritRemoteTools: false,
          measureStartup: measured,
          historyView: 'current-preparation', preparationHistory: (sessionId, cwd, prompt) => savedPreparationHistory(join(pinned.root, 'sessions', sessionId.replaceAll('-', '').slice(0, 12), 'session.json'), sessionId, cwd, prompt),
        })
        try {
          await verifyConfiguration()
          if (request.sessionId && !await activeChrysSession(installation, request.sessionId)) {
            await retireExitedSessionTerminal(join(this.terminalDataDir, 'session-terminals'), JSON.stringify([pinned.root, request.sessionId]))
          }
          const state = await measured(request.sessionId ? 'native.resume' : 'native.create', async () => {
            const state = await connection.call({
              action: request.sessionId ? 'native.resume' : 'native.create',
              ...(request.sessionId ? { sessionId: request.sessionId, parameters: { role: profile.preparationRole, model: request.model, approval: 'manual' } } : {}),
              cwd: request.cwd,
            }) as { session: { id: string } }
            if (request.sessionId && state.session.id !== request.sessionId) throw new Error('The original native session identity changed')
            return state
          })
          await measured('native.verify', () => connection.verifyRestrictedPreparation(state.session.id, profile.preparationRole, request.model, { ensureParameters: !request.sessionId }))
          const value: Active = { binding: this.binding(installation), request, preparationRole: profile.preparationRole, connection, sessionId: state.session.id, ...(options?.reader ? { reader: options.reader } : {}), dispose: async () => {
            try { if (profile.preparationRole !== request.role) await connection.restorePreparationRole(state.session.id, profile.preparationRole, request.role, request.model) }
            finally {
              try { await connection.dispose() }
              finally { this.scheduleProfileDispose(() => profile.dispose()) }
            }
          } }
          this.active.set(request.key, value); newlyActive = value
          return value.sessionId
        } catch (error) { try { await connection.dispose() } finally { await profile.dispose() }; throw error }
      },
      beforePrepare: async sessionId => {
        if (this.active.get(request.key)?.sessionId !== sessionId) throw new Error('The created preparation connection is unavailable; do not create another session')
      },
      prepare: async sessionId => {
        const current = this.active.get(request.key)
        if (!current || current.sessionId !== sessionId || !options?.prompt) throw new Error('The created preparation connection is unavailable; do not create another session')
        let activePrompt = options.prompt
        let confirmationFollowups = 0
        if (current.timer) { clearTimeout(current.timer); current.timer = undefined }
        try {
          await measured('native.verify', () => current.connection.verifyRestrictedPreparation(sessionId, current.preparationRole, request.model))
          await current.connection.call({ action: 'native.send', sessionId, message: activePrompt })
          const deadline = Date.now() + 300_000
          const deniedIds = new Set<string>()
          for (;;) {
            const state = await current.connection.call({ action: 'native.read', sessionId }) as PreparationReadState
            if (state.connection !== 'connected' || state.session.status === 'error') throw new Error('iCode preparation failed or its result is unknown')
            if (state.requests.length) {
              if (state.requests.some(item => item.kind === 'input')) {
                return { status: 'attention', diagnostic: '准备阶段请求用户输入；准备连接已释放。' }
              }
              if (state.requests.some(item => item.kind !== 'approval')) {
                return { status: 'attention', diagnostic: '准备阶段收到未识别的交互请求；准备连接已释放。' }
              }
              const pending = state.requests.filter(item => !deniedIds.has(item.id))
              if (pending.length) {
                const rejections: Array<{ requestId: string; decision: string }> = []
                for (const item of pending) {
                  const decision = selectRestrictedPreparationRejectDecision(item)
                  if (!decision) {
                    return { status: 'attention', diagnostic: '准备阶段请求审批且无安全拒绝选项；未自动批准，准备连接已释放。' }
                  }
                  rejections.push({ requestId: item.id, decision })
                }
                if (deniedIds.size + rejections.length > MAX_RESTRICTED_PREPARATION_APPROVAL_DENIALS) {
                  return { status: 'attention', diagnostic: `准备阶段请求审批超过上限（${MAX_RESTRICTED_PREPARATION_APPROVAL_DENIALS} 次）；未自动批准，准备连接已释放。` }
                }
                for (const rejection of rejections) {
                  deniedIds.add(rejection.requestId)
                  await current.connection.call({
                    action: 'native.respond',
                    sessionId,
                    requestId: rejection.requestId,
                    response: { decision: rejection.decision },
                  })
                }
                if (Date.now() < deadline) continue
              }
            }
            if (state.session.status === 'idle') {
              if (!state.items.some(item => item.kind === 'user' && item.text === activePrompt) || !state.items.some(item => item.kind === 'assistant' && item.text.trim())) throw new Error('准备会话没有保存完整首轮消息与确认；结果需要核对。')
              if (current.reader) {
                const readerStatus = await readPreparationReaderStatus(current.reader)
                if (readerStatus.requiresConfirmation && !readerStatus.confirmed) {
                  if (confirmationFollowups < MAX_CONFIRMATION_FOLLOWUPS && Date.now() < deadline) {
                    confirmationFollowups++
                    const requiredHint = readerStatus.requiredMaterialIds?.length ? `待确认必读材料 ID：${readerStatus.requiredMaterialIds.join(', ')}。` : ''
                    activePrompt = !readerStatus.bound
                      ? CONFIRMATION_FOLLOWUP_PROMPT
                      : readerStatus.inline === false
                        ? `${PAGED_CONFIRMATION_FOLLOWUP_PROMPT}${requiredHint}`
                        : `${CONFIRMATION_ONLY_FOLLOWUP_PROMPT}${requiredHint}`
                    await current.connection.call({ action: 'native.send', sessionId, message: activePrompt })
                    continue
                  }
                  return { status: 'attention', diagnostic: '模型在准备轮中未完成必读上下文确认（read_fixed_context confirm），连接已释放；请重试或新建会话。' }
                }
              }
              break
            }
            if (Date.now() >= deadline) throw new Error('等待模型初始回复已超过 5 分钟，请核对原会话；不会重复创建或发送。')
            await current.connection.waitForPreparationChange(sessionId, deadline)
          }
        } finally { await dispose() }
        await measured('session.persisted.verify', async () => {
          const [saved, activeOwner] = await Promise.all([
            readSavedSession(installation, sessionId),
            activeChrysSession(installation, sessionId),
          ])
          let cwdMatches = saved.cwd === request.cwd
          if (!cwdMatches) {
            try { cwdMatches = await realpath(saved.cwd) === await realpath(request.cwd) }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
          }
          if (!cwdMatches || activeOwner) throw new Error('Prepared native session is not saved and released')
          if (current.preparationRole !== request.role) {
            if (saved.configuration.role !== request.role || saved.configuration.model !== request.model) throw new Error('准备会话尚未恢复原角色和模型，不能交接终端')
          }
          const lockStamp = await captureSessionLockStamp(installation, sessionId)
          this.recentlyReleased.set(request.key, { at: Date.now(), sessionId, cwd: request.cwd, binding: this.binding(installation), lockStamp })
        })
        return { status: 'prepared' }
      },
      open: async sessionId => {
        const snapshot = this.networkSnapshots.get(request.key)
        this.networkSnapshots.delete(request.key)
        const networkEnvironment = snapshot && Date.now() - snapshot.at < 60_000
          ? { set: snapshot.set, unset: snapshot.unset }
          : undefined
        const released = this.recentlyReleased.get(request.key)
        this.recentlyReleased.delete(request.key)
        this.verifiedConfigsByKey.delete(request.key)
        const recentRelease = released && Date.now() - released.at < 15_000
          && released.sessionId === sessionId
          && released.cwd === request.cwd
          && released.binding === this.binding(installation)
          ? released.lockStamp
          : undefined
        await measured('terminal.open', () => resumeChrysTerminal(this.terminalDataDir, installation, { sessionId, cwd: request.cwd }, options?.invocation, { role: request.role, model: request.model }, {
          validate: async () => {},
          ...(this.startTerminal ? { start: this.startTerminal } : {}),
          ...(options?.runtimeEnv ? { runtimeEnv: options.runtimeEnv } : {}),
          ...(networkEnvironment ? { networkEnvironment } : {}),
          ...(recentRelease ? { recentRelease, skipPersistedCheck: true } : {}),
        }))
      },
    }
    if (action === 'work.bootstrap.send' && (!options?.prompt || Buffer.byteLength(options.prompt) > 262_144)) throw new Error('Invalid fixed initial preparation prompt')
    try {
      const result = await prepareNativeSession(directory, request.key, request.digest, ports, action === 'work.bootstrap.create' ? 'created' : action === 'work.bootstrap.send' ? 'prepared' : 'opened', options?.prompt ? hash(options.prompt) : undefined,
        { create: action === 'work.bootstrap.create', prepare: action === 'work.bootstrap.send' })
      if (newlyActive && result.stage === 'created') newlyActive.timer = setTimeout(() => { void dispose().catch(error => { this.cleanupFailures.set(request.key, error instanceof Error ? error : new Error('Native cleanup failed')) }) }, 60_000)
      return result
    } catch (error) {
      if (newlyActive) { try { await dispose() } catch (cleanup) { throw new AggregateError([error, cleanup], 'Native preparation failed and its connection could not be released') } }
      if (action === 'work.bootstrap.create' && error instanceof NativePreparationPreCreateError) {
        return { stage: 'not-created' as const, diagnostic: error.message }
      }
      throw error
    }
  }
  async dispose() {
    const outcomes = await Promise.allSettled([...this.active.values()].map(async current => { if (current.timer) clearTimeout(current.timer); await (current.closing ?? current.dispose()) }))
    const failures = outcomes.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    this.active.clear()
    this.networkSnapshots.clear()
    this.recentlyReleased.clear()
    this.verifiedConfigCache.clear()
    this.verifiedConfigsByKey.clear()
    if (this.pendingProfileCleanups.size) {
      await Promise.allSettled([...this.pendingProfileCleanups])
    }
    const allFailures = [...failures.map(result => result.reason), ...this.profileCleanupErrors.splice(0)]
    if (allFailures.length) throw new AggregateError(allFailures, 'Native preparation cleanup failed')
  }
}

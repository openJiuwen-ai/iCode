// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { BuiltinSkillPin, PreparedBuiltinSkill } from '@icode-teams/plugin-sdk/host'
import { checkedClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import type { SessionCommand, SessionSnapshot } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { checkWorkInvocationAuthority, checkedWorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import type { WorkLaunchPlan, WorkSharedSkillsCapability, WorkSkillApplication } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import { archiveSupersededSkills, inspectBuiltinSkill, installBuiltinSkill, userSharedAgentsRoot, verifyBuiltinSkillPin } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { canonicalSharedSkillRoot, physicalSharedSkillRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { isVerifiedOpenCodeVersion } from '../shared/verified-version.js'
import { readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import { startLocalTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { parseOpenCodeConfiguration } from './configuration-contract.js'
import { OpenCodeNativeSessions } from './native-sessions.js'
import {
  bindOpenCodeSessionInvocation,
  checkedOpenCodeSessionInvocation,
  readOpenCodeSessionBinding,
  type OpenCodeWorkInstallation,
} from './session-invocation.js'

export { startLocalTerminal }
export type StartTerminalFn = typeof startLocalTerminal

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const skillNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const openCodeSessionIdPattern = /^[^\s\p{Cc}/\\-][^\s\p{Cc}/\\]{0,127}$/u
const openCodeModelPattern = /^[^\s\p{Cc}/-][^\s\p{Cc}/]{0,63}\/[^\s\p{Cc}/][^\s\p{Cc}]{0,127}$/u

export function isOpenCodeSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && openCodeSessionIdPattern.test(value)
}

export function isOpenCodeModel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && openCodeModelPattern.test(value)
}

export type OpenCodeWorkPreviewResult =
  | { available: false; reason: string; cwd?: string; title?: string; state?: 'open' | 'restorable' }
  | {
      available: true
      configuration: { role: string; model: string }
      roleName: string
      modelName: string
      configurationRevision: string
      cwd?: string
      title?: string
      state?: 'open' | 'restorable'
    }

export interface OpenCodeConfigDefaults {
  role: string
  roleLabel: string
  model: string
  modelLabel: string
  configRevision: string
}

export interface OpenCodeWorkRuntimeOptions {
  runtimeEnv?: Record<string, string>
  unsetEnvironment?: string[]
  environment?: NodeJS.ProcessEnv
  getNative?: () => OpenCodeNativeSessions
  launchTerminal?: typeof startLocalTerminal
}

export async function readOpenCodeConfigDefaults(configRoot: string): Promise<OpenCodeConfigDefaults> {
  if (!isAbsolute(configRoot)) throw new Error('OpenCode configuration root must be absolute')
  const resolvedRoot = resolve(configRoot)
  const sources: Array<{ filename: string; raw: string; data: Record<string, unknown> }> = []
  for (const filename of ['opencode.json', 'opencode.jsonc']) {
    const raw = await readBoundedFile(join(resolvedRoot, filename))
    if (raw === undefined) continue
    sources.push({ filename, raw, data: parseOpenCodeConfiguration(raw) })
  }
  if (!sources.length) {
    throw new Error('请在 OpenCode 配置中设置默认模型（未找到 opencode.json 或 opencode.jsonc）')
  }
  let model: string | undefined
  let explicitRole: string | undefined
  const agentLabels = new Map<string, string>()
  for (const { data } of sources) {
    if (typeof data.model === 'string' && data.model.trim()) model = data.model.trim()
    if (typeof data.default_agent === 'string' && data.default_agent.trim()) explicitRole = data.default_agent.trim()
    for (const sectionKey of ['agents', 'agent'] as const) {
      const section = data[sectionKey]
      if (!record(section)) continue
      for (const [key, value] of Object.entries(section)) {
        if (record(value) && typeof value.name === 'string' && value.name.trim()) {
          agentLabels.set(key, value.name.trim())
        }
      }
    }
  }
  if (!model) {
    throw new Error('请在 OpenCode 配置（opencode.json / opencode.jsonc）中配置有效的默认 model')
  }
  const role = explicitRole ?? 'build'
  const roleLabel = agentLabels.get(role) ?? (explicitRole ? role : 'OpenCode')
  const configRevision = hash(sources.map(item => [item.filename, item.raw]))
  return { role, roleLabel, model, modelLabel: model, configRevision }
}

async function callOpenCodeNative<T>(
  installation: OpenCodeWorkInstallation,
  command: SessionCommand,
  options?: Pick<OpenCodeWorkRuntimeOptions, 'environment' | 'getNative'>,
): Promise<T> {
  if (options?.getNative) {
    return await options.getNative().call(command) as T
  }
  if (!installation.version) throw new Error('OpenCode version is unavailable')
  const service = new OpenCodeNativeSessions(
    installation.launchCommand ?? installation.entry,
    installation.version,
    installation.launchArgs ?? [],
    options?.environment ?? process.env,
  )
  try {
    return await service.call(command) as T
  } finally {
    await service.dispose()
  }
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const status = (error as { status?: unknown }).status
  if (status === 404) return true
  return error instanceof Error && error.message === 'OpenCode native request rejected (404)'
}

async function inspectOpenCodeSession(
  installation: OpenCodeWorkInstallation,
  sessionId: string,
  options?: Pick<OpenCodeWorkRuntimeOptions, 'environment' | 'getNative'>,
): Promise<SessionSnapshot | undefined> {
  if (!isOpenCodeSessionId(sessionId)) return undefined
  try {
    return await callOpenCodeNative<SessionSnapshot>(
      installation,
      { action: 'native.read', sessionId },
      options,
    )
  } catch (error) {
    if (isNotFoundError(error)) return undefined
    throw error
  }
}

async function checkOpenCodeSessionRecovery(
  installation: OpenCodeWorkInstallation,
  sessionId: string,
  cwd: string,
  options?: Pick<OpenCodeWorkRuntimeOptions, 'environment' | 'getNative'>,
) {
  if (!installation.configRoot || !isOpenCodeSessionId(sessionId)) {
    return { status: 'missing' as const, sessionId, checkedAt: new Date().toISOString() }
  }
  const snapshot = await inspectOpenCodeSession(installation, sessionId, options)
  if (!snapshot) {
    return { status: 'missing' as const, sessionId, checkedAt: new Date().toISOString() }
  }
  if (snapshot.session.cwd && snapshot.session.cwd !== cwd) {
    throw new Error('OpenCode 恢复会话的目录与原记录不一致')
  }
  return {
    status: 'available' as const,
    sessionId,
    checkedAt: new Date().toISOString(),
    snapshot,
  }
}

export async function previewOpenCodeWork(
  installation: OpenCodeWorkInstallation,
  native?: { sessionId: string; cwd: string },
  options?: Pick<OpenCodeWorkRuntimeOptions, 'environment' | 'getNative'>,
): Promise<OpenCodeWorkPreviewResult> {
  try {
    if (installation.kind && installation.kind !== 'cli' || !installation.configRoot) {
      return { available: false, reason: '需要受管的 OpenCode CLI 实例。', ...(native ? { cwd: native.cwd } : {}) }
    }
    if (installation.status && installation.status !== 'ready') {
      return { available: false, reason: 'OpenCode CLI 当前未就绪，请检查模型配置或安装状态。', ...(native ? { cwd: native.cwd } : {}) }
    }
    if (!isVerifiedOpenCodeVersion(installation.version)) {
      return {
        available: false,
        reason: `当前 OpenCode 版本（${installation.version ?? '未知'}）尚未验证协作启动能力。`,
        ...(native ? { cwd: native.cwd } : {}),
      }
    }
    const defaults = await readOpenCodeConfigDefaults(installation.configRoot)
    if (!native) {
      return {
        available: true,
        configuration: { role: defaults.role, model: defaults.model },
        roleName: defaults.roleLabel,
        modelName: defaults.modelLabel,
        configurationRevision: defaults.configRevision,
      }
    }
    if (!isOpenCodeSessionId(native.sessionId) || !isAbsolute(native.cwd)) {
      return { available: false, reason: '原 OpenCode 会话标识或工作目录无效。', cwd: native.cwd }
    }
    if (!(await stat(native.cwd)).isDirectory() || await realpath(native.cwd) !== native.cwd) {
      return { available: false, reason: '原会话工作目录已变化或不可访问。', cwd: native.cwd }
    }
    await access(native.cwd, constants.R_OK | constants.X_OK)
    const snapshot = await inspectOpenCodeSession(installation, native.sessionId, options)
    if (!snapshot) {
      return { available: false, reason: '原 OpenCode 会话不存在或已删除，无法恢复。', cwd: native.cwd }
    }
    if (snapshot.session.cwd && snapshot.session.cwd !== native.cwd) {
      return { available: false, reason: '原 OpenCode 会话目录与原记录不一致。', cwd: native.cwd }
    }
    return {
      available: true,
      configuration: { role: defaults.role, model: defaults.model },
      roleName: defaults.roleLabel,
      modelName: defaults.modelLabel,
      configurationRevision: hash([defaults.configRevision, defaults.role, defaults.model]),
      cwd: native.cwd,
      title: snapshot.session.title || '未命名会话',
      state: snapshot.session.status === 'active' ? 'open' : 'restorable',
    }
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : 'OpenCode 配置或原会话状态不可核验。',
      ...(native ? { cwd: native.cwd } : {}),
    }
  }
}

export async function previewOpenCodeWorkBatch(
  installation: OpenCodeWorkInstallation,
  natives: Array<{ sessionId: string; cwd: string }>,
  options?: Pick<OpenCodeWorkRuntimeOptions, 'environment' | 'getNative'>,
): Promise<OpenCodeWorkPreviewResult[]> {
  return Promise.all(natives.map(native => previewOpenCodeWork(installation, native, options)))
}

export async function openCodeSavedSessionDirectory(
  installation: OpenCodeWorkInstallation,
  sessionId: string,
  options?: Pick<OpenCodeWorkRuntimeOptions, 'environment' | 'getNative'>,
) {
  if (!installation.configRoot || !isOpenCodeSessionId(sessionId)) throw new Error('Invalid OpenCode session identity')
  const snapshot = await inspectOpenCodeSession(installation, sessionId, options)
  if (!snapshot) throw new Error('原 OpenCode 会话不存在')
  if (!snapshot.session.cwd) throw new Error('原 OpenCode 会话缺少工作目录记录')
  return { sessionId, cwd: snapshot.session.cwd }
}

export async function openCodeSavedSessionConfiguration(
  installation: OpenCodeWorkInstallation,
  native: { sessionId: string; cwd: string },
  options?: Pick<OpenCodeWorkRuntimeOptions, 'environment' | 'getNative'>,
) {
  if (!installation.configRoot) throw new Error('OpenCode configuration root is unavailable')
  if (!native || !isOpenCodeSessionId(native.sessionId) || !isAbsolute(native.cwd)) {
    throw new Error('Invalid OpenCode session identity')
  }
  const defaults = await readOpenCodeConfigDefaults(installation.configRoot)
  const snapshot = await inspectOpenCodeSession(installation, native.sessionId, options)
  if (!snapshot) throw new Error('原 OpenCode 会话不存在')
  if (snapshot.session.cwd && snapshot.session.cwd !== native.cwd) {
    throw new Error('OpenCode 恢复会话的目录与原记录不一致')
  }
  return {
    configuration: { role: defaults.role, model: defaults.model },
    roleName: defaults.roleLabel,
    modelName: defaults.modelLabel,
    configurationRevision: hash([defaults.configRevision, defaults.role, defaults.model]),
  }
}

export async function adoptOpenCodeOriginalInvocation(
  dataDir: string,
  installation: OpenCodeWorkInstallation,
  command: Record<string, unknown>,
  readIdentity: () => Promise<unknown>,
  options?: Pick<OpenCodeWorkRuntimeOptions, 'environment' | 'getNative'>,
) {
  if (Object.keys(command).sort().join(',') !== 'action,invocation,native' || command.action !== 'work.invocation.adopt') {
    throw new Error('Invalid OpenCode invocation adoption command')
  }
  const identity = checkedClientRequestIdentity(await readIdentity())
  const native = command.native as { sessionId?: unknown; cwd?: unknown } | undefined
  if (!native || Object.keys(native).sort().join(',') !== 'cwd,sessionId' || !isOpenCodeSessionId(native.sessionId) || typeof native.cwd !== 'string' || !isAbsolute(native.cwd)) {
    throw new Error('Invalid OpenCode invocation adoption target')
  }
  const requested = checkedOpenCodeSessionInvocation(command.invocation)
  if (!requested.ICODE_TEAMS_INVOCATION_CONTEXT) {
    throw new Error('OpenCode invocation adoption requires ICODE_TEAMS_INVOCATION_CONTEXT')
  }
  const context = checkedWorkInvocationContext(requested.ICODE_TEAMS_INVOCATION_CONTEXT)
  checkWorkInvocationAuthority(context, identity)
  const recovery = await checkOpenCodeSessionRecovery(installation, native.sessionId, native.cwd, options)
  if (recovery.status !== 'available') throw new Error('原 OpenCode 会话不存在')
  checkWorkInvocationAuthority(context, await readIdentity())
  const invocation = await bindOpenCodeSessionInvocation(
    dataDir,
    installation,
    { sessionId: native.sessionId, cwd: native.cwd },
    requested,
    true,
  )
  return { adopted: true, sessionId: native.sessionId, cwd: native.cwd, locator: context.locator, invocation }
}

async function verifyOpenCodeBuiltinSkills(
  sharedAgentsRoot: string,
  pins: BuiltinSkillPin[],
): Promise<Array<BuiltinSkillPin & { discovery: 'verified'; reading: 'unverified' }>> {
  const verified: Array<BuiltinSkillPin & { discovery: 'verified'; reading: 'unverified' }> = []
  for (const pin of pins) {
    if (!pin || typeof pin.name !== 'string' || !skillNamePattern.test(pin.name)) {
      throw new Error('内置 Skill 名称无效，无法校验共享目录')
    }
    const expectedDir = join(sharedAgentsRoot, 'skills', pin.name)
    const dirInfo = await lstat(expectedDir)
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) {
      throw new Error(`内置 Skill「${pin.name}」目录不是常规目录`)
    }
    const skillMd = join(expectedDir, 'SKILL.md')
    const mdInfo = await lstat(skillMd)
    if (!mdInfo.isFile() || mdInfo.isSymbolicLink()) {
      throw new Error(`内置 Skill「${pin.name}」缺少 SKILL.md`)
    }
    if (pin.directory && await realpath(pin.directory) !== await realpath(expectedDir)) {
      throw new Error(`内置 Skill「${pin.name}」目录与 ~/.agents/skills/${pin.name} 不一致`)
    }
    await verifyBuiltinSkillPin({ ...pin, directory: expectedDir })
    verified.push({ ...pin, discovery: 'verified' as const, reading: 'unverified' as const })
  }
  return verified
}

export async function openCodeWorkLaunch(
  dataDir: string,
  installation: OpenCodeWorkInstallation,
  command: Record<string, unknown>,
  options: OpenCodeWorkRuntimeOptions = {},
) {
  if (installation.kind && installation.kind !== 'cli') {
    throw new Error('OpenCode CLI configuration root is unavailable')
  }
  const action = String(command.action)
  const environment = options.environment ?? process.env
  const launchTerminal = options.launchTerminal ?? startLocalTerminal
  const launchCommand = installation.launchCommand ?? installation.entry
  const launchArgs = installation.launchArgs ?? []

  if (action === 'work.capabilities') {
    if (installation.status && installation.status !== 'ready') {
      return { status: 'unsupported' as const, reason: 'OpenCode CLI 当前未就绪，请检查模型配置或安装状态。' }
    }
    if (!installation.configRoot) {
      return { status: 'unsupported' as const, reason: 'OpenCode CLI 配置目录不可用，请重新检测安装。' }
    }
    if (!isVerifiedOpenCodeVersion(installation.version)) {
      return { status: 'unsupported' as const, reason: `OpenCode CLI ${installation.version ?? '未知'} 尚未在已验证版本基线内。` }
    }
    if (command.sharedSkills !== true) {
      return { status: 'supported' as const, nativePreparation: false as const }
    }
    let sharedSkills: WorkSharedSkillsCapability
    try {
      sharedSkills = { status: 'available', root: await canonicalSharedSkillRoot(userSharedAgentsRoot(environment)) }
    } catch (error) {
      sharedSkills = { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) }
    }
    return { status: 'supported' as const, nativePreparation: false as const, sharedSkills }
  }

  if (!installation.configRoot) {
    throw new Error('OpenCode CLI configuration root is unavailable')
  }

  if (action === 'work.defaults') {
    const defaults = await readOpenCodeConfigDefaults(installation.configRoot)
    return {
      role: defaults.role,
      model: defaults.model,
      roleLabel: defaults.roleLabel,
      modelLabel: defaults.modelLabel,
    }
  }

  if (action === 'work.verify-binding') {
    return { status: 'verified' as const }
  }

  if (action === 'work.builtin.inspect') {
    if (!Array.isArray(command.skills) || command.skills.length > 128) throw new Error('Invalid official Skill inspection')
    const sharedRoot = userSharedAgentsRoot(environment)
    return Promise.all((command.skills as PreparedBuiltinSkill[]).map(source => inspectBuiltinSkill(sharedRoot, source)))
  }

  if (action === 'work.builtin.install') {
    if (!Array.isArray(command.skills) || command.skills.length > 128) throw new Error('Invalid official Skill application request')
    const resourceDataDir = join(dirname(dirname(dataDir)), 'agent-resources', 'data')
    const sharedAgentsRoot = userSharedAgentsRoot(environment)
    const expectedRoot = await physicalSharedSkillRoot(sharedAgentsRoot)
    const serviceOrigin = typeof command.serviceOrigin === 'string' && command.serviceOrigin ? command.serviceOrigin : undefined
    const skills = command.skills as PreparedBuiltinSkill[]
    const pins: BuiltinSkillPin[] = []
    for (const source of skills) {
      pins.push(await installBuiltinSkill(resourceDataDir, sharedAgentsRoot, source, {
        ...(serviceOrigin ? { serviceOrigin } : {}),
        acquireLock: acquireFileLock, expectedRoot,
      }))
    }
    if (command.retireSuperseded === true) {
      await archiveSupersededSkills(resourceDataDir, sharedAgentsRoot, skills, { acquireLock: acquireFileLock, expectedRoot })
    }
    return pins
  }

  if (action === 'work.skill-plan') {
    const skill = command.skill as { contractVersion?: number; name?: string; application?: WorkSkillApplication } | undefined
    if (!skill || skill.contractVersion !== 2) throw new Error('Work Skill preparation contract is incompatible; prepare with the selected runtime shared root')
    const proof = skill.application
    const expectedSharedRoot = await canonicalSharedSkillRoot(userSharedAgentsRoot(environment))
    const expectedDirectory = typeof skill.name === 'string' && skillNamePattern.test(skill.name)
      ? join(expectedSharedRoot, 'skills', skill.name)
      : undefined
    if (!proof || proof.instanceId !== installation.id || proof.configRoot !== installation.configRoot
      || proof.sharedRoot !== expectedSharedRoot || !expectedDirectory || proof.directory !== expectedDirectory
      || !/^[a-f0-9]{64}$/.test(proof.installationDigest)) {
      throw new Error('Resource-owner Skill application proof does not match this OpenCode instance')
    }
    return { status: 'planned' as const, plan: { existing: true, target: proof.directory, digest: proof.installationDigest } }
  }

  if (action === 'context.capabilities') {
    return {
      contextPackage: true,
      mechanism: 'business-cli' as const,
      nativeImport: false,
      automaticLoading: false,
      confirmation: 'business-cli-read-confirmation' as const,
      nativePreparation: false,
    }
  }

  if (action === 'context.verify-session') {
    const native = command.native as { sessionId: string; cwd: string }
    if (!native || !isOpenCodeSessionId(native.sessionId) || !isAbsolute(native.cwd)) {
      throw new Error('Invalid OpenCode context native session')
    }
    const persisted = await checkOpenCodeSessionRecovery(installation, native.sessionId, native.cwd, options)
    if (persisted.status !== 'available') {
      throw new Error('Context reader requires the exact saved OpenCode session')
    }
    return { verified: true as const }
  }

  if (action === 'context.start') {
    const plan = { ...(command.plan as WorkLaunchPlan), contextPackage: true as const }
    if (plan?.mode !== 'new') {
      throw new Error('Context packages create a new OpenCode session; native recovery is a separate action')
    }
    const preflight = await openCodeWorkLaunch(dataDir, installation, { action: 'work.preflight', plan }, options) as {
      status: string
      error?: string
      configurationProof?: WorkLaunchPlan['configurationProof']
    }
    if (preflight.status !== 'ready') {
      throw new Error(preflight.error ?? 'OpenCode context launch preflight failed')
    }
    return openCodeWorkLaunch(dataDir, installation, {
      action: 'work.start',
      plan: { ...plan, ...(preflight.configurationProof ? { configurationProof: preflight.configurationProof } : {}) },
    }, options)
  }

  if (action === 'work.session.resume') {
    const native = command.native as { sessionId: string; cwd: string; instanceId: string; adapterId: string; environment: string }
    if (!native || native.instanceId !== installation.id || native.adapterId !== 'opencode' || native.environment !== 'local' || !isAbsolute(native.cwd) || !isOpenCodeSessionId(native.sessionId)) {
      throw new Error('Invalid reported OpenCode native session')
    }
    if (command.model !== undefined && !isOpenCodeModel(command.model)) {
      throw new Error('Invalid OpenCode model identifier')
    }
    const defaults = await readOpenCodeConfigDefaults(installation.configRoot)
    if (!isOpenCodeModel(defaults.model)) {
      throw new Error('Invalid OpenCode model identifier')
    }
    const recovery = await checkOpenCodeSessionRecovery(installation, native.sessionId, native.cwd, options)
    if (recovery.status !== 'available') {
      throw new Error('原 OpenCode 会话未保存或已删除，无法恢复')
    }
    const savedBinding = await readOpenCodeSessionBinding(dataDir, installation, native)
    const args = [...launchArgs, '--session', native.sessionId]
    const env: Record<string, string> = {
      OPENCODE_CONFIG_DIR: installation.configRoot,
      ...(options.runtimeEnv ?? {}),
      ...(savedBinding?.invocation ?? {}),
    }
    const terminalResult = await launchTerminal(
      {
        kind: 'cli',
        command: launchCommand,
        args,
        environment: env,
        ...(options.unsetEnvironment?.length ? { unsetEnvironment: options.unsetEnvironment } : {}),
      },
      { dataDir, cwd: native.cwd, toolName: 'OpenCode' },
    )
    const instructions = 'instructions' in terminalResult && typeof terminalResult.instructions === 'string' && terminalResult.instructions.length > 0
      ? terminalResult.instructions
      : undefined
    return {
      status: instructions ? ('manual-required' as const) : ('resumed' as const),
      message: terminalResult.message ?? '已在终端恢复原 OpenCode 会话。',
      ...(instructions ? { instructions } : {}),
    }
  }

  if (!['work.preflight', 'work.start', 'work.recovery'].includes(action)) {
    throw new Error(`Unknown OpenCode work launch action: ${action}`)
  }

  const plan = command.plan as WorkLaunchPlan
  if (!plan || plan.contractVersion !== 1 || !isAbsolute(plan.cwd) || typeof plan.invocationContext !== 'string' || plan.invocationContext.length > 4096 || !['new', 'resume'].includes(plan.mode)) {
    throw new Error('Invalid OpenCode work launch plan')
  }
  if (!(await stat(plan.cwd)).isDirectory()) throw new Error('Work directory is unavailable')

  const sharedAgentsRoot = userSharedAgentsRoot(environment)
  if (plan.sharedSkillRoot !== undefined) {
    const expectedRoot = await canonicalSharedSkillRoot(sharedAgentsRoot)
    if (plan.sharedSkillRoot !== expectedRoot) {
      const reason = 'The selected OpenCode shared Skill root changed after preparation; prepare a new request'
      return { status: action === 'work.start' ? 'blocked' : 'configuration-unavailable', code: 'configuration-unavailable', error: reason, reason }
    }
  }
  if (plan.mode === 'new' && plan.sessionId !== undefined) {
    throw new Error('New OpenCode work launch must not specify an existing sessionId')
  }
  if (plan.mode === 'resume' && !plan.sessionId) throw new Error('Expected OpenCode native session is required')
  if (plan.sessionId !== undefined && !isOpenCodeSessionId(plan.sessionId)) {
    throw new Error('Invalid OpenCode native session identity')
  }
  if (plan.configuration?.model !== undefined && plan.configuration.model !== '' && !isOpenCodeModel(plan.configuration.model)) {
    throw new Error('Invalid OpenCode model identifier')
  }

  if (action === 'work.recovery') {
    const result = await checkOpenCodeSessionRecovery(installation, plan.sessionId!, plan.cwd, options)
    return { status: result.status, sessionId: result.sessionId, checkedAt: result.checkedAt }
  }

  if (!isVerifiedOpenCodeVersion(installation.version)) {
    const reason = '当前 OpenCode CLI 版本未通过协作启动验证。'
    return { status: action === 'work.start' ? 'blocked' : 'configuration-unavailable', code: 'configuration-unavailable', error: reason, reason }
  }

  const defaults = await readOpenCodeConfigDefaults(installation.configRoot)
  const model = plan.configuration.model || defaults.model
  if (!isOpenCodeModel(model)) {
    throw new Error('Invalid OpenCode model identifier')
  }
  const role = plan.configuration.role || defaults.role
  const roleName = role === defaults.role ? defaults.roleLabel : role
  const roleFingerprint = hash(['opencode-role', defaults.configRevision, role])
  const modelFingerprint = hash(['opencode-model', defaults.configRevision, model])
  const configurationProof = { roleFingerprint, modelFingerprint }
  if (plan.configurationProof && JSON.stringify(plan.configurationProof) !== JSON.stringify(configurationProof)) {
    const reason = 'Native role or model changed after preparation'
    return { status: action === 'work.start' ? 'blocked' : 'configuration-unavailable', code: 'configuration-unavailable', error: reason, reason }
  }
  const configuration = {
    roleId: role,
    roleName,
    modelProfileId: model,
    roleFingerprint,
    modelFingerprint,
  }

  const recovery = plan.mode === 'resume'
    ? await checkOpenCodeSessionRecovery(installation, plan.sessionId!, plan.cwd, options)
    : undefined
  if (recovery?.status === 'missing') {
    const reason = '原 OpenCode 会话未保存或已删除，无法恢复；可明确新开会话处理当前业务。'
    return {
      status: action === 'work.start' ? 'blocked' : 'session-unavailable',
      code: 'session-unavailable',
      error: reason,
      reason,
      recovery: { status: recovery.status, sessionId: recovery.sessionId, checkedAt: recovery.checkedAt },
    }
  }

  let verifiedSkills: Array<BuiltinSkillPin & { discovery: 'verified'; reading: 'unverified' }> = []
  if (Array.isArray(plan.builtinSkills) && plan.builtinSkills.length > 0) {
    try {
      verifiedSkills = await verifyOpenCodeBuiltinSkills(sharedAgentsRoot, plan.builtinSkills)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const reason = `内置 Skill 未在共享目录（~/.agents/skills）中验证通过：${detail}`
      return {
        status: action === 'work.start' ? 'blocked' : 'skill-unavailable',
        code: 'skill-unavailable',
        error: reason,
        reason,
      }
    }
  }

  const requestSha256 = hash([
    installation.id,
    plan.cwd,
    plan.mode,
    plan.sessionId ?? null,
    role,
    model,
    configurationProof,
    verifiedSkills.map(s => s.sha256),
  ])

  if (action === 'work.preflight') {
    return {
      status: 'ready' as const,
      requestSha256,
      configurationProof,
      configuration,
      ...(recovery ? { recovery: { status: recovery.status, sessionId: recovery.sessionId, checkedAt: recovery.checkedAt } } : {}),
      ...(verifiedSkills.length ? { builtinSkills: verifiedSkills } : {}),
    }
  }

  let sessionId = plan.sessionId
  if (plan.mode === 'new' && !sessionId) {
    const created = await callOpenCodeNative<SessionSnapshot>(
      installation,
      {
        action: 'native.create',
        cwd: plan.cwd,
        parameters: {
          ...(model ? { model } : {}),
          ...(role ? { role } : {}),
        },
      },
      options,
    )
    if (!created?.session?.id || !isOpenCodeSessionId(created.session.id)) {
      throw new Error('OpenCode 未返回有效的原生会话 ID')
    }
    sessionId = created.session.id
  }

  const locatorKey = plan.contextPackage ? 'ICODE_TEAMS_CONTEXT_PACKAGE' : 'ICODE_TEAMS_WORK_CONTEXT'
  const invocationEnv: Record<string, string> = {
    ...(plan.cliCommand ? { ICODE_TEAMS_CLI: plan.cliCommand } : {}),
    ...(plan.invocationContext ? { [locatorKey]: plan.invocationContext } : {}),
  }
  let effectiveInvocationEnv = invocationEnv
  if (sessionId && plan.cliCommand && plan.invocationContext) {
    effectiveInvocationEnv = await bindOpenCodeSessionInvocation(dataDir, installation, { sessionId, cwd: plan.cwd }, invocationEnv)
  }

  const args = [...launchArgs, ...(sessionId ? ['--session', sessionId] : [])]
  const env: Record<string, string> = {
    OPENCODE_CONFIG_DIR: installation.configRoot,
    ...(options.runtimeEnv ?? {}),
    ...effectiveInvocationEnv,
  }

  const terminalResult = await launchTerminal(
    {
      kind: 'cli',
      command: launchCommand,
      args,
      environment: env,
      ...(options.unsetEnvironment?.length ? { unsetEnvironment: options.unsetEnvironment } : {}),
    },
    { dataDir, cwd: plan.cwd, toolName: 'OpenCode' },
  )
  const instructions = 'instructions' in terminalResult && typeof terminalResult.instructions === 'string' && terminalResult.instructions.length > 0
    ? terminalResult.instructions
    : undefined

  return {
    status: 'requested' as const,
    ...(instructions ? {} : { terminalStatus: 'started' as const }),
    handoff: instructions
      ? {
          kind: 'manual-required' as const,
          message: terminalResult.message,
          instructions,
        }
      : {
          kind: 'terminal-requested' as const,
          message: terminalResult.message ?? '已在终端启动 OpenCode 会话。',
        },
    ...(sessionId ? { native: { adapterId: 'opencode', instanceId: installation.id, environment: 'local' as const, sessionId, cwd: plan.cwd } } : {}),
    configuration,
    configurationProof,
    ...(verifiedSkills.length ? { builtinSkills: verifiedSkills } : {}),
  }
}

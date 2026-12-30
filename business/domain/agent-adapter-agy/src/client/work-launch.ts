// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, realpath, stat } from 'node:fs/promises'
import { hostname, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { BuiltinSkillPin, PreparedBuiltinSkill } from '@icode-teams/plugin-sdk/host'
import { checkedClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { headlessLinuxLaunchMessage } from '@icode-teams/plugin-sdk/foundation/agent-runtime/linux-guidance'
import type { NativeSession } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { checkWorkInvocationAuthority, checkedWorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import type { WorkLaunchPlan, WorkSharedSkillsCapability, WorkSkillApplication } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import { archiveSupersededSkills, inspectBuiltinSkill, installBuiltinSkill, userSharedAgentsRoot, verifyBuiltinSkillPin } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { canonicalSharedSkillRoot, physicalSharedSkillRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { isVerifiedAgyVersion } from '../shared/verified-version.js'
import { startLocalTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { getActiveRemoteDesktop } from '@icode-teams/plugin-sdk/host'
import { readAgySettingsDefaults } from './categories.js'
import type { AgySettingsDefaults } from './configuration-contract.js'
import { agyEnvironmentValue } from './launch.js'
import { AgyNativeSessions, isValidAgySessionId } from './native-sessions.js'
import { resolveAgyConfigArgs, resolveAgyConfigEnv, type AgyRuntimeInspection } from './runtime.js'
import {
  bindAgySessionInvocation,
  checkedAgySessionInvocation,
  readAgySessionBinding,
} from './session-invocation.js'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export type AgyWorkPreviewResult =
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

export type StartTerminalFn = typeof startLocalTerminal

const MAX_LIST_SESSION_PAGES = 20
const SAFE_AGY_MODEL_PATTERN = /^[^\s\p{Cc}-][^\s\p{Cc}]{0,127}$/u
const SENSITIVE_ENV_KEY_PATTERN = /(?:TOKEN|SECRET|PASSWORD|PASSWD|KEY|AUTH|COOKIE|CREDENTIAL)/i

export function isValidAgyModel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && SAFE_AGY_MODEL_PATTERN.test(value)
}

function resolveAgentManagementDataDir(dataDir: string): string {
  if (dataDir && basename(dataDir) === 'data' && basename(dirname(dataDir)) === 'agent-adapter-agy') {
    return join(dirname(dirname(dataDir)), 'agent-management', 'data')
  }
  return dataDir
}

function isHeadlessLinux(environment: NodeJS.ProcessEnv): boolean {
  if (getActiveRemoteDesktop()) return false
  if (process.platform !== 'linux') return false
  const display = agyEnvironmentValue(environment, 'DISPLAY', 'linux')?.trim()
  const wayland = agyEnvironmentValue(environment, 'WAYLAND_DISPLAY', 'linux')?.trim()
  return !display && !wayland
}

function buildSanitizedManualInstructions(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  unsetEnvironment?: string[],
): { message: string; instructions: string } {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  const visibleAssignments = Object.entries(env)
    .filter(([key]) => !SENSITIVE_ENV_KEY_PATTERN.test(key) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
    .map(([key, value]) => `${key}=${quote(value)}`)
  const unsetFlags = (unsetEnvironment ?? [])
    .filter(key => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
    .map(key => `-u ${key}`)
  const envPrefix = [...unsetFlags, ...visibleAssignments]
  const cmdLine = [command, ...args].map(quote).join(' ')
  const instructions = `cd ${quote(cwd)} && ${envPrefix.length ? `env ${envPrefix.join(' ')} ` : ''}${cmdLine}`
  return {
    message: headlessLinuxLaunchMessage(hostname(), userInfo().username, 'Antigravity CLI'),
    instructions,
  }
}

async function listAgySessions(
  runtime: AgyRuntimeInspection,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<NativeSession[]> {
  const native = new AgyNativeSessions(
    runtime.launch.command,
    runtime.version,
    runtime.root,
    runtime.launch.args,
    environment,
    runtime.launch.env ?? {},
  )
  try {
    const sessions: NativeSession[] = []
    const seenIds = new Set<string>()
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < MAX_LIST_SESSION_PAGES; page++) {
      const reply = await native.call({
        action: 'native.list',
        ...(cwd ? { cwd } : {}),
        ...(cursor ? { cursor } : {}),
      }) as { sessions?: NativeSession[]; cursor?: string }
      if (Array.isArray(reply?.sessions)) {
        for (const session of reply.sessions) {
          if (!seenIds.has(session.id)) {
            seenIds.add(session.id)
            sessions.push(session)
          }
        }
      }
      const nextCursor = typeof reply?.cursor === 'string' && reply.cursor ? reply.cursor : undefined
      if (!nextCursor || seenCursors.has(nextCursor)) break
      seenCursors.add(nextCursor)
      cursor = nextCursor
    }
    return sessions
  } finally {
    await native.dispose()
  }
}

async function checkAgySessionRecovery(
  runtime: AgyRuntimeInspection,
  environment: NodeJS.ProcessEnv,
  sessionId: string,
  cwd: string,
  prelistedSessions?: NativeSession[],
): Promise<{ status: 'available' | 'missing'; sessionId: string; checkedAt: string; title?: string }> {
  const checkedAt = new Date().toISOString()
  if (!isValidAgySessionId(sessionId)) {
    return { status: 'missing', sessionId, checkedAt }
  }
  const sessions = prelistedSessions ?? await listAgySessions(runtime, environment, cwd)
  const match = sessions.find(item => item.id === sessionId)
  if (!match) return { status: 'missing', sessionId, checkedAt }
  if (match.cwd && match.cwd !== cwd) {
    throw new Error('Antigravity CLI 恢复会话的目录与原记录不一致')
  }
  return { status: 'available', sessionId, checkedAt, ...(match.title ? { title: match.title } : {}) }
}

async function verifyRealBuiltinSkills(
  pins: BuiltinSkillPin[],
  environment: NodeJS.ProcessEnv,
): Promise<Array<BuiltinSkillPin & { discovery: 'verified'; reading: 'unverified' }>> {
  const expectedSharedRoot = await physicalSharedSkillRoot(userSharedAgentsRoot(environment))
  const expectedSkillsParent = join(expectedSharedRoot, 'skills')
  const verified: Array<BuiltinSkillPin & { discovery: 'verified'; reading: 'unverified' }> = []
  for (const pin of pins) {
    if (!pin || typeof pin.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(pin.name) || typeof pin.directory !== 'string' || !isAbsolute(pin.directory)) {
      throw new Error('Official Skill pin metadata is invalid')
    }
    const expectedDirectory = join(expectedSkillsParent, pin.name)
    const actualDirectory = await realpath(pin.directory)
    const rel = relative(expectedSkillsParent, actualDirectory)
    if (actualDirectory !== expectedDirectory || !rel || rel.startsWith('..') || rel.includes(sep) || isAbsolute(rel)) {
      throw new Error(`Official Skill「${pin.name}」未位于 ~/.agents/skills/${pin.name}`)
    }
    const skillMd = join(actualDirectory, 'SKILL.md')
    const info = await lstat(skillMd)
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`Official Skill「${pin.name}」的 SKILL.md 不是普通文件`)
    }
    await verifyBuiltinSkillPin(pin)
    verified.push({ ...pin, discovery: 'verified', reading: 'unverified' })
  }
  return verified
}

function mergeWorkEnvironment(
  base: Record<string, string>,
  configEnv: Record<string, string>,
  invocationEnv: Record<string, string>,
): Record<string, string> {
  if (process.platform !== 'win32') {
    return { ...base, ...configEnv, ...invocationEnv }
  }
  const overrides = { ...configEnv, ...invocationEnv }
  const overrideLower = new Set(Object.keys(overrides).map(key => key.toLowerCase()))
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (!overrideLower.has(key.toLowerCase())) merged[key] = value
  }
  return { ...merged, ...overrides }
}

function filterUnsetForOverrides(
  unsetEnvironment: string[] | undefined,
  overrides: Record<string, string>,
): string[] | undefined {
  if (!unsetEnvironment?.length) return undefined
  const overrideKeys = new Set(
    Object.keys(overrides).map(key => process.platform === 'win32' ? key.toLowerCase() : key),
  )
  const filtered = unsetEnvironment.filter(key =>
    !overrideKeys.has(process.platform === 'win32' ? key.toLowerCase() : key),
  )
  return filtered.length ? filtered : undefined
}

export async function previewAgyWork(
  runtime: AgyRuntimeInspection,
  environment: NodeJS.ProcessEnv,
  native?: { sessionId: string; cwd: string },
  preloaded?: { defaults?: AgySettingsDefaults; sessions?: NativeSession[] },
): Promise<AgyWorkPreviewResult> {
  try {
    if (!isVerifiedAgyVersion(runtime.version)) {
      return {
        available: false,
        reason: `当前 Antigravity CLI 版本（${runtime.version}）低于已验证基线 1.5.16。`,
        ...(native ? { cwd: native.cwd } : {}),
      }
    }
    const defaults = preloaded?.defaults ?? await readAgySettingsDefaults(runtime.root)
    if (!native) {
      return {
        available: true,
        configuration: { role: 'default', model: defaults.model },
        roleName: 'Antigravity CLI',
        modelName: defaults.model,
        configurationRevision: defaults.configRevision,
      }
    }
    const cwdInfo = await lstat(native.cwd)
    if (!isAbsolute(native.cwd) || cwdInfo.isSymbolicLink() || !cwdInfo.isDirectory()) {
      return { available: false, reason: '原会话工作目录已变化或不可访问。', cwd: native.cwd }
    }
    const canonicalCwd = await realpath(native.cwd)
    await access(canonicalCwd, constants.R_OK | constants.X_OK)
    const recovery = await checkAgySessionRecovery(runtime, environment, native.sessionId, canonicalCwd, preloaded?.sessions)
    if (recovery.status !== 'available') {
      return { available: false, reason: '原 Antigravity CLI 会话不存在或已删除，无法恢复。', cwd: native.cwd }
    }
    return {
      available: true,
      configuration: { role: 'default', model: defaults.model },
      roleName: 'Antigravity CLI',
      modelName: defaults.model,
      configurationRevision: hash([defaults.configRevision, defaults.model]),
      cwd: native.cwd,
      title: recovery.title || '未命名会话',
      state: 'restorable',
    }
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : 'Antigravity CLI 配置或原会话状态不可核验。',
      ...(native ? { cwd: native.cwd } : {}),
    }
  }
}

export async function previewAgyWorkBatch(
  runtime: AgyRuntimeInspection,
  environment: NodeJS.ProcessEnv,
  natives: Array<{ sessionId: string; cwd: string }>,
): Promise<AgyWorkPreviewResult[]> {
  if (natives.length === 0) return []
  if (!isVerifiedAgyVersion(runtime.version)) {
    return natives.map(native => ({
      available: false,
      reason: `当前 Antigravity CLI 版本（${runtime.version}）低于已验证基线 1.5.16。`,
      cwd: native.cwd,
    }))
  }
  let defaults: AgySettingsDefaults
  let sessions: NativeSession[]
  try {
    defaults = await readAgySettingsDefaults(runtime.root)
    sessions = await listAgySessions(runtime, environment)
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Antigravity CLI 配置或原会话状态不可核验。'
    return natives.map(native => ({ available: false, reason, cwd: native.cwd }))
  }
  return Promise.all(natives.map(native => previewAgyWork(runtime, environment, native, { defaults, sessions })))
}

export async function agySavedSessionDirectory(
  dataDir: string,
  runtime: AgyRuntimeInspection,
  environment: NodeJS.ProcessEnv,
  sessionId: string,
): Promise<{ sessionId: string; cwd: string }> {
  if (!isValidAgySessionId(sessionId)) throw new Error('Invalid Antigravity CLI session identity')
  if (dataDir) {
    const saved = await readAgySessionBinding(dataDir, runtime, { sessionId })
    if (saved) return { sessionId, cwd: saved.cwd }
  }
  const sessions = await listAgySessions(runtime, environment)
  const match = sessions.find(item => item.id === sessionId)
  if (!match) throw new Error('原 Antigravity CLI 会话不存在')
  if (!match.cwd || !isAbsolute(match.cwd)) throw new Error('原 Antigravity CLI 会话缺少工作目录记录')
  return { sessionId, cwd: match.cwd }
}

export async function agySavedSessionConfiguration(
  runtime: AgyRuntimeInspection,
  environment: NodeJS.ProcessEnv,
  native: { sessionId: string; cwd: string },
) {
  if (!isValidAgySessionId(native.sessionId) || !isAbsolute(native.cwd)) {
    throw new Error('Invalid Antigravity CLI saved session identity')
  }
  const recovery = await checkAgySessionRecovery(runtime, environment, native.sessionId, native.cwd)
  if (recovery.status !== 'available') throw new Error('原 Antigravity CLI 会话不存在')
  const defaults = await readAgySettingsDefaults(runtime.root)
  return {
    configuration: { role: 'default', model: defaults.model },
    roleName: 'Antigravity CLI',
    modelName: defaults.model,
    configurationRevision: hash([defaults.configRevision, defaults.model]),
  }
}

export async function adoptAgyOriginalInvocation(
  dataDir: string,
  runtime: AgyRuntimeInspection,
  environment: NodeJS.ProcessEnv,
  command: Record<string, unknown>,
  readIdentity: () => Promise<unknown>,
) {
  const identity = checkedClientRequestIdentity(await readIdentity())
  const native = command.native as { sessionId?: unknown; cwd?: unknown } | undefined
  if (!native || !isValidAgySessionId(native.sessionId) || typeof native.cwd !== 'string' || !isAbsolute(native.cwd)) {
    throw new Error('Invalid Antigravity CLI invocation adoption target')
  }
  const checkedInvocation = checkedAgySessionInvocation(command.invocation)
  if (!checkedInvocation.ICODE_TEAMS_INVOCATION_CONTEXT) {
    throw new Error('Antigravity CLI invocation adoption requires ICODE_TEAMS_INVOCATION_CONTEXT')
  }
  const context = checkedWorkInvocationContext(checkedInvocation.ICODE_TEAMS_INVOCATION_CONTEXT)
  checkWorkInvocationAuthority(context, identity)
  const recovery = await checkAgySessionRecovery(runtime, environment, native.sessionId, native.cwd)
  if (recovery.status !== 'available') throw new Error('原 Antigravity CLI 会话不存在')
  checkWorkInvocationAuthority(context, await readIdentity())
  const invocation = await bindAgySessionInvocation(
    dataDir,
    runtime,
    { sessionId: native.sessionId, cwd: native.cwd },
    checkedInvocation,
    true,
  )
  return { adopted: true, sessionId: native.sessionId, cwd: native.cwd, invocation }
}

export async function agyWorkLaunch(
  dataDir: string,
  runtime: AgyRuntimeInspection,
  command: Record<string, unknown>,
  environment: NodeJS.ProcessEnv = process.env,
  runtimeEnv?: Record<string, string>,
  startTerminal: StartTerminalFn = startLocalTerminal,
  unsetEnvironment?: string[],
) {
  const action = String(command.action)

  if (action === 'work.capabilities') {
    if (!runtime.root) {
      return { status: 'unsupported' as const, reason: 'Antigravity CLI 配置目录不可用，请重新检测安装。' }
    }
    if (!isVerifiedAgyVersion(runtime.version)) {
      return { status: 'unsupported' as const, reason: `Antigravity CLI ${runtime.version} 低于已验证基线 1.5.16。` }
    }
    if (command.sharedSkills !== true) {
      return { status: 'supported' as const, nativePreparation: false as const }
    }
    let sharedSkills: WorkSharedSkillsCapability
    try { sharedSkills = { status: 'available', root: await canonicalSharedSkillRoot(userSharedAgentsRoot(environment)) } }
    catch (error) { sharedSkills = { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) } }
    return { status: 'supported' as const, nativePreparation: false as const, sharedSkills }
  }

  if (action === 'work.defaults') {
    const defaults = await readAgySettingsDefaults(runtime.root)
    return { role: 'default', model: defaults.model, roleLabel: 'Antigravity CLI', modelLabel: defaults.model }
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
    if (!dataDir) throw new Error('Antigravity CLI plugin dataDir is unavailable')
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
    if (!skill || skill.contractVersion !== 2) {
      throw new Error('Work Skill preparation contract is incompatible; prepare with the selected runtime shared root')
    }
    const proof = skill.application
    const expectedSharedRoot = await canonicalSharedSkillRoot(userSharedAgentsRoot(environment))
    const expectedDirectory = typeof skill.name === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name)
      ? join(expectedSharedRoot, 'skills', skill.name)
      : undefined
    if (
      !proof
      || proof.instanceId !== 'agy'
      || proof.configRoot !== runtime.root
      || proof.sharedRoot !== expectedSharedRoot
      || !expectedDirectory
      || proof.directory !== expectedDirectory
      || !/^[a-f0-9]{64}$/.test(proof.installationDigest)
    ) {
      throw new Error('Resource-owner Skill application proof does not match this Antigravity CLI instance')
    }
    return { status: 'planned' as const, plan: { existing: true, target: proof.directory, digest: proof.installationDigest } }
  }

  if (action === 'context.capabilities') {
    return {
      contextPackage: true as const,
      mechanism: 'business-cli' as const,
      nativeImport: false as const,
      automaticLoading: false as const,
      confirmation: 'business-cli-read-confirmation' as const,
      nativePreparation: false as const,
    }
  }

  if (action === 'context.verify-session') {
    const native = command.native as { sessionId: string; cwd: string }
    if (!native || !isValidAgySessionId(native.sessionId) || !isAbsolute(native.cwd)) {
      throw new Error('Invalid Antigravity CLI context native session')
    }
    const persisted = await checkAgySessionRecovery(runtime, environment, native.sessionId, native.cwd)
    if (persisted.status !== 'available') throw new Error('Context reader requires the exact saved Antigravity CLI session')
    return { verified: true as const }
  }

  if (action === 'context.start') {
    const plan = { ...(command.plan as WorkLaunchPlan), contextPackage: true as const }
    if (plan?.mode !== 'new') throw new Error('Context packages create a new Antigravity CLI session; native recovery is a separate action')
    const preflight = await agyWorkLaunch(dataDir, runtime, { action: 'work.preflight', plan }, environment, runtimeEnv, startTerminal, unsetEnvironment) as {
      status: string
      error?: string
      configurationProof?: WorkLaunchPlan['configurationProof']
    }
    if (preflight.status !== 'ready') throw new Error(preflight.error ?? 'Antigravity CLI context launch preflight failed')
    return agyWorkLaunch(
      dataDir,
      runtime,
      {
        action: 'work.start',
        plan: { ...plan, ...(preflight.configurationProof ? { configurationProof: preflight.configurationProof } : {}) },
      },
      environment,
      runtimeEnv,
      startTerminal,
      unsetEnvironment,
    )
  }

  if (action === 'work.session.resume') {
    const native = command.native as { sessionId: string; cwd: string; instanceId: string; adapterId: string; environment: string }
    if (
      !native
      || native.instanceId !== 'agy'
      || native.adapterId !== 'agy'
      || native.environment !== 'local'
      || !isAbsolute(native.cwd)
      || !isValidAgySessionId(native.sessionId)
    ) {
      throw new Error('Invalid reported Antigravity CLI native session')
    }
    const recovery = await checkAgySessionRecovery(runtime, environment, native.sessionId, native.cwd)
    if (recovery.status !== 'available') throw new Error('原 Antigravity CLI 会话未保存或已删除，无法恢复')
    const savedBinding = dataDir ? await readAgySessionBinding(dataDir, runtime, native) : undefined
    const defaults = await readAgySettingsDefaults(runtime.root)
    if (!isValidAgyModel(defaults.model)) {
      throw new Error('Invalid Antigravity CLI model identifier')
    }
    const explicitModel = defaults.model !== 'auto' ? defaults.model : undefined
    const configArgs = resolveAgyConfigArgs(runtime.root, environment)
    const configEnv = resolveAgyConfigEnv(runtime.root, environment)
    const agyArgs = [...configArgs, '--resume', native.sessionId, ...(explicitModel ? ['--model', explicitModel] : [])]
    const env = mergeWorkEnvironment(
      { ...(runtime.launch.env ?? {}), ...(runtimeEnv ?? {}) },
      configEnv,
      savedBinding?.invocation ?? {},
    )
    const effectiveUnset = filterUnsetForOverrides(unsetEnvironment, env)
    const terminalResult = startTerminal === startLocalTerminal && isHeadlessLinux(environment)
      ? buildSanitizedManualInstructions(runtime.launch.command, [...runtime.launch.args, ...agyArgs], native.cwd, env, effectiveUnset)
      : await startTerminal(
          {
            kind: 'cli',
            command: runtime.launch.command,
            args: [...runtime.launch.args, ...agyArgs],
            environment: env,
            ...(effectiveUnset?.length ? { unsetEnvironment: effectiveUnset } : {}),
          },
          { dataDir: resolveAgentManagementDataDir(dataDir), cwd: native.cwd, toolName: 'Antigravity CLI' },
        )
    const instructions = 'instructions' in terminalResult ? terminalResult.instructions : undefined
    return {
      status: instructions ? ('manual-required' as const) : ('resumed' as const),
      message: terminalResult.message ?? '已在终端恢复原 Antigravity CLI 会话。',
      ...(instructions
        ? {
            instructions,
            handoff: {
              kind: 'manual-required' as const,
              message: terminalResult.message,
              instructions,
            },
          }
        : {}),
    }
  }

  const normalizedAction = action === 'work.launch' ? 'work.start' : action
  if (!['work.preflight', 'work.start', 'work.recovery'].includes(normalizedAction)) {
    throw new Error(`Unknown Antigravity CLI work launch action: ${action}`)
  }

  const plan = command.plan as WorkLaunchPlan
  if (
    !plan
    || plan.contractVersion !== 1
    || !isAbsolute(plan.cwd)
    || typeof plan.invocationContext !== 'string'
    || plan.invocationContext.length > 4096
    || !['new', 'resume'].includes(plan.mode)
  ) {
    throw new Error('Invalid Antigravity CLI work launch plan')
  }
  if (!(await stat(plan.cwd)).isDirectory()) throw new Error('Work directory is unavailable')
  if (plan.sharedSkillRoot !== undefined) {
    const expectedRoot = await canonicalSharedSkillRoot(userSharedAgentsRoot(environment))
    if (plan.sharedSkillRoot !== expectedRoot) {
      const reason = 'The selected Antigravity CLI shared Skill root changed after preparation; prepare a new request'
      return { status: normalizedAction === 'work.start' ? 'blocked' : 'configuration-unavailable', code: 'configuration-unavailable', error: reason, reason }
    }
  }
  if (plan.mode === 'resume' && !plan.sessionId) throw new Error('Expected Antigravity CLI native session is required')
  if (plan.sessionId !== undefined && !isValidAgySessionId(plan.sessionId)) {
    throw new Error('Invalid Antigravity CLI session identity')
  }
  if (plan.mode === 'new' && plan.sessionId !== undefined) {
    throw new Error('新建 Antigravity CLI 会话不允许指定已有 sessionId')
  }

  if (normalizedAction === 'work.recovery') {
    const recovery = await checkAgySessionRecovery(runtime, environment, plan.sessionId!, plan.cwd)
    return { status: recovery.status, sessionId: recovery.sessionId, checkedAt: recovery.checkedAt }
  }

  if (!isVerifiedAgyVersion(runtime.version)) {
    const reason = '当前 Antigravity CLI 版本低于已验证基线 1.5.16。'
    return { status: normalizedAction === 'work.start' ? 'blocked' : 'configuration-unavailable', code: 'configuration-unavailable', error: reason, reason }
  }

  const defaults = await readAgySettingsDefaults(runtime.root)
  const rawModel = plan.configuration?.model !== undefined && plan.configuration.model !== ''
    ? plan.configuration.model
    : defaults.model
  if (!isValidAgyModel(rawModel)) {
    throw new Error('Invalid Antigravity CLI model identifier')
  }
  const model = rawModel
  const role = plan.configuration?.role || 'default'
  const roleFingerprint = hash(['agy-role', role])
  const modelFingerprint = hash(['agy-model', defaults.configRevision, model])
  const configurationProof = { roleFingerprint, modelFingerprint }
  if (
    plan.configurationProof
    && (plan.configurationProof.roleFingerprint !== configurationProof.roleFingerprint
      || plan.configurationProof.modelFingerprint !== configurationProof.modelFingerprint)
  ) {
    const reason = 'Antigravity CLI 配置在准备后发生变化，请重新准备后再启动。'
    return { status: normalizedAction === 'work.start' ? 'blocked' : 'configuration-unavailable', code: 'configuration-unavailable', error: reason, reason }
  }
  const configuration = {
    roleId: role,
    roleName: 'Antigravity CLI',
    modelProfileId: model,
    roleFingerprint,
    modelFingerprint,
  }

  let verifiedSkills: Array<BuiltinSkillPin & { discovery: 'verified'; reading: 'unverified' }> = []
  if (Array.isArray(plan.builtinSkills) && plan.builtinSkills.length > 0) {
    try {
      verifiedSkills = await verifyRealBuiltinSkills(plan.builtinSkills, environment)
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Official Skill 校验失败'
      return { status: normalizedAction === 'work.start' ? 'blocked' : 'skill-unavailable', code: 'skill-unavailable', error: reason, reason }
    }
  }

  const recovery = plan.mode === 'resume'
    ? await checkAgySessionRecovery(runtime, environment, plan.sessionId!, plan.cwd)
    : undefined
  if (recovery?.status === 'missing') {
    const reason = '原 Antigravity CLI 会话未保存或已删除，无法恢复；可明确新开会话处理当前业务。'
    return { status: normalizedAction === 'work.start' ? 'blocked' : 'session-unavailable', code: 'session-unavailable', error: reason, reason, recovery }
  }

  const requestSha256 = hash(['agy', plan.cwd, plan.mode, plan.sessionId ?? null, role, model, verifiedSkills.map(s => s.sha256)])

  if (normalizedAction === 'work.preflight') {
    return {
      status: 'ready' as const,
      requestSha256,
      configurationProof,
      configuration,
      ...(verifiedSkills.length ? { builtinSkills: verifiedSkills } : {}),
    }
  }

  const explicitModel = model && model !== 'auto' ? model : undefined
  let sessionId = plan.sessionId
  if (plan.mode === 'new') {
    const native = new AgyNativeSessions(
      runtime.launch.command,
      runtime.version,
      runtime.root,
      runtime.launch.args,
      environment,
      runtime.launch.env ?? {},
    )
    try {
      const created = await native.call({
        action: 'native.create',
        cwd: plan.cwd,
        ...(explicitModel ? { parameters: { model: explicitModel } } : {}),
      }) as { session?: { id?: string } }
      if (!created?.session?.id || !isValidAgySessionId(created.session.id)) {
        throw new Error('Antigravity CLI ACP 未返回有效的会话标识')
      }
      sessionId = created.session.id
    } finally {
      await native.dispose()
    }
  }

  const locatorKey = plan.contextPackage ? 'ICODE_TEAMS_CONTEXT_PACKAGE' : 'ICODE_TEAMS_WORK_CONTEXT'
  const invocationEnv: Record<string, string> = {
    ...(plan.cliCommand ? { ICODE_TEAMS_CLI: plan.cliCommand } : {}),
    ...(plan.invocationContext ? { [locatorKey]: plan.invocationContext } : {}),
  }
  let effectiveInvocationEnv = invocationEnv
  if (dataDir && sessionId && plan.cliCommand && plan.invocationContext) {
    effectiveInvocationEnv = await bindAgySessionInvocation(dataDir, runtime, { sessionId, cwd: plan.cwd }, invocationEnv)
  }

  const configArgs = resolveAgyConfigArgs(runtime.root, environment)
  const configEnv = resolveAgyConfigEnv(runtime.root, environment)
  const agyArgs = [
    ...configArgs,
    ...(sessionId ? ['--resume', sessionId] : []),
    ...(explicitModel ? ['--model', explicitModel] : []),
  ]
  const env = mergeWorkEnvironment(
    { ...(runtime.launch.env ?? {}), ...(runtimeEnv ?? {}) },
    configEnv,
    effectiveInvocationEnv,
  )
  const effectiveUnset = filterUnsetForOverrides(unsetEnvironment, env)

  const terminalResult = startTerminal === startLocalTerminal && isHeadlessLinux(environment)
    ? buildSanitizedManualInstructions(runtime.launch.command, [...runtime.launch.args, ...agyArgs], plan.cwd, env, effectiveUnset)
    : await startTerminal(
        {
          kind: 'cli',
          command: runtime.launch.command,
          args: [...runtime.launch.args, ...agyArgs],
          environment: env,
          ...(effectiveUnset?.length ? { unsetEnvironment: effectiveUnset } : {}),
        },
        { dataDir: resolveAgentManagementDataDir(dataDir), cwd: plan.cwd, toolName: 'Antigravity CLI' },
      )
  const instructions = 'instructions' in terminalResult ? terminalResult.instructions : undefined

  return {
    status: 'requested' as const,
    ...(!instructions ? { terminalStatus: 'started' as const } : {}),
    handoff: {
      kind: instructions ? ('manual-required' as const) : ('terminal-requested' as const),
      message: terminalResult.message ?? '已在终端启动 Antigravity CLI 会话。',
      ...(instructions ? { instructions } : {}),
    },
    ...(sessionId ? { native: { adapterId: 'agy', instanceId: 'agy', environment: 'local' as const, sessionId, cwd: plan.cwd } } : {}),
    configuration,
    configurationProof,
    ...(verifiedSkills.length ? { builtinSkills: verifiedSkills } : {}),
  }
}

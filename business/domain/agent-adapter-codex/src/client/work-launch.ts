// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { BuiltinSkillPin, PreparedBuiltinSkill } from '@icode-teams/plugin-sdk/host'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { checkedClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { checkedBusinessInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import { checkWorkInvocationAuthority, checkedWorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import type { WorkLaunchPlan, WorkSharedSkillsCapability, WorkSkillApplication } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import { canonicalSharedSkillRoot, physicalSharedSkillRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { CodexInstallation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import { archiveSupersededSkills, inspectBuiltinSkill, installBuiltinSkill, userSharedAgentsRoot, verifyBuiltinSkillPin } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { isVerifiedCodexVersion } from '../shared/verified-version.js'
import { startLocalTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { CodexNativeSessions } from './native-sessions.js'
import {
  clearCodexTerminalReceipt,
  CodexPreparations,
  isCodexTerminalOpen,
  sameDirectoryPath,
} from './restricted-preparation.js'
import { codexSessionsRoot, inspectCodexRolloutFile, isCodexUuid, locateCodexRollout, readCodexConfigDefaults } from './rollout-locator.js'
import { bindCodexSessionInvocation, checkedCodexSessionInvocation, readCodexSessionBinding } from './session-invocation.js'

export { CodexPreparations }

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const CODEX_MODEL_PATTERN = /^[^\s\p{Cc}-][^\s\p{Cc}]{0,127}$/u

function assertValidCodexModel(model: unknown): string {
  if (typeof model !== 'string' || !CODEX_MODEL_PATTERN.test(model)) {
    throw new Error('Invalid Codex model identifier')
  }
  return model
}

async function readDisabledCodexSkillRules(configRoot: string): Promise<Array<{ name?: string; path?: string }>> {
  let raw: string
  try {
    raw = await readFile(join(resolve(configRoot), 'config.toml'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const parsed = parseToml(raw) as Record<string, unknown>
  const skills = parsed.skills
  if (!skills || typeof skills !== 'object' || Array.isArray(skills)) return []
  const config = (skills as Record<string, unknown>).config
  if (!Array.isArray(config)) return []
  const disabled: Array<{ name?: string; path?: string }> = []
  for (const entry of config) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rule = entry as Record<string, unknown>
    if (rule.enabled !== false) continue
    disabled.push({
      ...(typeof rule.name === 'string' && rule.name.trim() ? { name: rule.name.trim() } : {}),
      ...(typeof rule.path === 'string' && rule.path.trim() ? { path: rule.path.trim() } : {}),
    })
  }
  return disabled
}

async function normalizeSkillRulePath(rawPath: string, home: string, configRoot: string): Promise<string[]> {
  const expanded = rawPath === '~'
    ? home
    : rawPath.startsWith('~/') || rawPath.startsWith('~\\')
      ? join(home, rawPath.slice(2))
      : rawPath
  const resolved = resolve(configRoot, expanded)
  const paths = [resolved]
  try {
    const canonical = await realpath(resolved)
    if (canonical !== resolved) paths.push(canonical)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return paths
}

async function verifyCodexBuiltinSkills(
  configRoot: string,
  pins: BuiltinSkillPin[],
): Promise<{ ok: true; skills: Array<BuiltinSkillPin & { discovery: 'verified'; reading: 'unverified' }> } | { ok: false; error: string }> {
  const sharedRoot = userSharedAgentsRoot()
  const resolvedConfigRoot = resolve(configRoot)
  const disabledRules = await readDisabledCodexSkillRules(resolvedConfigRoot)
  const disabledNames = new Set(disabledRules.map(rule => rule.name).filter((value): value is string => Boolean(value)))
  const disabledPaths = new Set<string>()
  for (const rule of disabledRules) {
    if (!rule.path) continue
    for (const candidate of await normalizeSkillRulePath(rule.path, dirname(sharedRoot), resolvedConfigRoot)) {
      disabledPaths.add(process.platform === 'win32' ? candidate.toLowerCase() : candidate)
    }
  }
  const verified: Array<BuiltinSkillPin & { discovery: 'verified'; reading: 'unverified' }> = []
  for (const pin of pins) {
    if (typeof pin.name !== 'string' || !SKILL_NAME_PATTERN.test(pin.name)) {
      return { ok: false, error: `无效的内置 Skill 名称：${String(pin.name ?? '')}` }
    }
    const skillDir = join(sharedRoot, 'skills', pin.name)
    let dirInfo
    try {
      dirInfo = await lstat(skillDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: false, error: `未找到所需内置 Skill「${pin.name}」（缺少 ${skillDir}），请先同步官方 Skill 后重试。` }
      }
      throw error
    }
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      return { ok: false, error: `内置 Skill「${pin.name}」目录无效（${skillDir} 不能是符号链接且必须是常规目录）。` }
    }
    const skillFile = join(skillDir, 'SKILL.md')
    let info
    try {
      info = await lstat(skillFile)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: false, error: `未找到所需内置 Skill「${pin.name}」（缺少 ${skillFile}），请先同步官方 Skill 后重试。` }
      }
      throw error
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      return { ok: false, error: `内置 Skill「${pin.name}」入口无效（${skillFile} 不能是符号链接且必须是常规文件）。` }
    }
    if (pin.directory && await realpath(pin.directory) !== await realpath(skillDir)) {
      return { ok: false, error: `内置 Skill「${pin.name}」目录与共享目录 ${skillDir} 不一致。` }
    }
    try {
      await verifyBuiltinSkillPin({ ...pin, directory: skillDir })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return { ok: false, error: `内置 Skill「${pin.name}」完整性校验失败：${detail}` }
    }
    const canonicalFile = await realpath(skillFile)
    const canonicalDir = dirname(canonicalFile)
    const candidatePaths = [
      skillFile,
      canonicalFile,
      skillDir,
      canonicalDir,
      ...(pin.directory ? [resolve(pin.directory), join(resolve(pin.directory), 'SKILL.md')] : []),
    ].map(value => process.platform === 'win32' ? value.toLowerCase() : value)
    if (disabledNames.has(pin.name) || candidatePaths.some(candidate => disabledPaths.has(candidate))) {
      return { ok: false, error: `Codex 配置（config.toml）已停用所需内置 Skill「${pin.name}」，请启用后重试。` }
    }
    verified.push({ ...pin, discovery: 'verified' as const, reading: 'unverified' as const })
  }
  return { ok: true, skills: verified }
}

export type CodexWorkPreviewResult =
  | { available: false; reason: string; cwd?: string; title?: string; state?: 'open' | 'restorable' }
  | { available: true; configuration: { role: string; model: string }; roleName: string; modelName: string; configurationRevision: string; cwd?: string; title?: string; state?: 'open' | 'restorable' }

async function checkCodexRolloutRecovery(installation: CodexInstallation, sessionId: string, cwd: string) {
  if (!installation.configRoot || !isCodexUuid(sessionId)) {
    return { status: 'missing' as const, sessionId, checkedAt: new Date().toISOString() }
  }
  const rollout = await locateCodexRollout(codexSessionsRoot(installation.configRoot), sessionId)
  if (!rollout) return { status: 'missing' as const, sessionId, checkedAt: new Date().toISOString() }
  const summary = await inspectCodexRolloutFile(rollout, sessionId)
  if (summary.cwd && !await sameDirectoryPath(summary.cwd, cwd)) {
    throw new Error('Codex 恢复会话的目录与原记录不一致')
  }
  return { status: 'available' as const, sessionId, checkedAt: new Date().toISOString() }
}

export async function previewCodexWork(
  installation: CodexInstallation,
  native?: { sessionId: string; cwd: string },
  dataDir?: string,
): Promise<CodexWorkPreviewResult> {
  try {
    if (installation.kind !== 'cli' || !installation.configRoot) {
      return { available: false, reason: '需要受管的 Codex CLI 实例。', ...(native ? { cwd: native.cwd } : {}) }
    }
    if (installation.status !== 'ready') {
      return { available: false, reason: 'Codex CLI 当前未就绪，请检查模型配置或登录状态。', ...(native ? { cwd: native.cwd } : {}) }
    }
    if (!isVerifiedCodexVersion(installation.version)) {
      return { available: false, reason: `当前 Codex 版本（${installation.version ?? '未知'}）尚未验证协作启动能力。`, ...(native ? { cwd: native.cwd } : {}) }
    }
    const defaults = await readCodexConfigDefaults(installation.configRoot)
    if (!native) {
      return {
        available: true,
        configuration: { role: 'default', model: defaults.model },
        roleName: 'Codex',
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
    const rollout = await locateCodexRollout(codexSessionsRoot(installation.configRoot), native.sessionId)
    if (!rollout) {
      return { available: false, reason: '原 Codex 会话文件不存在或已删除，无法恢复。', cwd: native.cwd }
    }
    const summary = await inspectCodexRolloutFile(rollout, native.sessionId)
    if (summary.cwd && summary.cwd !== native.cwd && await realpath(summary.cwd) !== canonicalCwd) {
      return { available: false, reason: '原 Codex 会话工作目录与记录不一致。', cwd: native.cwd }
    }
    const model = summary.model || defaults.model
    const open = dataDir ? await isCodexTerminalOpen(dataDir, installation.configRoot, native.sessionId) : false
    return {
      available: true,
      configuration: { role: 'default', model },
      roleName: 'Codex',
      modelName: model,
      configurationRevision: hash([defaults.configRevision, model]),
      cwd: native.cwd,
      title: summary.title || '未命名会话',
      state: open ? 'open' : 'restorable',
    }
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : 'Codex 配置或原会话状态不可核验。',
      ...(native ? { cwd: native.cwd } : {}),
    }
  }
}

export async function previewCodexWorkBatch(
  installation: CodexInstallation,
  natives: Array<{ sessionId: string; cwd: string }>,
  dataDir?: string,
): Promise<CodexWorkPreviewResult[]> {
  return Promise.all(natives.map(native => previewCodexWork(installation, native, dataDir)))
}

export async function codexSavedSessionDirectory(installation: CodexInstallation, sessionId: string) {
  if (!installation.configRoot || !isCodexUuid(sessionId)) throw new Error('Invalid Codex session identity')
  const rollout = await locateCodexRollout(codexSessionsRoot(installation.configRoot), sessionId)
  if (!rollout) throw new Error('原 Codex 会话不存在')
  const summary = await inspectCodexRolloutFile(rollout, sessionId)
  if (!summary.cwd) throw new Error('原 Codex 会话缺少工作目录记录')
  return { sessionId, cwd: summary.cwd }
}

export async function codexSavedSessionConfiguration(
  installation: CodexInstallation,
  native: { sessionId: string; cwd: string },
  options: { dataDir?: string; returnToTerminal?: boolean } = {},
) {
  if (!installation.configRoot) throw new Error('Codex configuration root is unavailable')
  if (!native || !isCodexUuid(native.sessionId) || typeof native.cwd !== 'string' || !isAbsolute(native.cwd)) {
    throw new Error('Invalid Codex session configuration target')
  }
  const defaults = await readCodexConfigDefaults(installation.configRoot)
  const rollout = await locateCodexRollout(codexSessionsRoot(installation.configRoot), native.sessionId)
  if (!rollout) throw new Error('原 Codex 会话不存在')
  const summary = await inspectCodexRolloutFile(rollout, native.sessionId)
  if (summary.cwd && !await sameDirectoryPath(summary.cwd, native.cwd)) {
    throw new Error('Codex 恢复会话的目录与原记录不一致')
  }
  if (options.returnToTerminal && options.dataDir && await isCodexTerminalOpen(options.dataDir, installation.configRoot, native.sessionId)) {
    return {
      status: 'already-open' as const,
      sessionId: native.sessionId,
      cwd: native.cwd,
      focus: 'manual' as const,
      message: '原 Codex 会话终端仍在运行，请回到原终端继续，无需重复打开。',
    }
  }
  const model = summary.model || defaults.model
  return {
    configuration: { role: 'default', model },
    roleName: 'Codex',
    modelName: model,
    configurationRevision: hash([defaults.configRevision, model]),
  }
}

export async function adoptCodexOriginalInvocation(
  dataDir: string,
  installation: CodexInstallation,
  command: Record<string, unknown>,
  readIdentity: () => Promise<unknown>,
) {
  const identity = checkedClientRequestIdentity(await readIdentity())
  const native = command.native as { sessionId?: unknown; cwd?: unknown } | undefined
  if (!native || !isCodexUuid(native.sessionId) || typeof native.cwd !== 'string' || !isAbsolute(native.cwd)) {
    throw new Error('Invalid Codex invocation adoption target')
  }
  const checkedInvocation = checkedCodexSessionInvocation(command.invocation)
  if (!checkedInvocation.ICODE_TEAMS_INVOCATION_CONTEXT) {
    throw new Error('Codex invocation adoption requires ICODE_TEAMS_INVOCATION_CONTEXT')
  }
  const context = checkedWorkInvocationContext(checkedInvocation.ICODE_TEAMS_INVOCATION_CONTEXT)
  checkWorkInvocationAuthority(context, identity)
  if (!installation.configRoot) throw new Error('Codex configuration root is unavailable')
  const rollout = await locateCodexRollout(codexSessionsRoot(installation.configRoot), native.sessionId)
  if (!rollout) throw new Error('原 Codex 会话文件不存在')
  const summary = await inspectCodexRolloutFile(rollout, native.sessionId)
  if (summary.cwd && !await sameDirectoryPath(summary.cwd, native.cwd)) {
    throw new Error('Codex 恢复会话的目录与原记录不一致')
  }
  const invocation = await bindCodexSessionInvocation(
    dataDir,
    installation,
    { sessionId: native.sessionId, cwd: native.cwd },
    checkedInvocation,
    true,
  )
  return { adopted: true, sessionId: native.sessionId, cwd: native.cwd, invocation }
}

export async function codexWorkLaunch(
  dataDir: string,
  installation: CodexInstallation,
  command: Record<string, unknown>,
  runtimeEnv?: Record<string, string>,
  _callPlugin?: CallClientPlugin,
  preparations?: CodexPreparations,
  startTerminal: typeof startLocalTerminal = startLocalTerminal,
) {
  if (installation.kind !== 'cli') {
    throw new Error('Codex CLI configuration root is unavailable')
  }
  const action = String(command.action)

  if (action === 'work.capabilities') {
    if (installation.status !== 'ready') {
      return { status: 'unsupported' as const, reason: 'Codex CLI 当前未就绪，请检查模型配置或登录状态。' }
    }
    if (!installation.configRoot) {
      return { status: 'unsupported' as const, reason: 'Codex CLI 配置目录不可用，请重新检测安装。' }
    }
    if (!isVerifiedCodexVersion(installation.version)) {
      return { status: 'unsupported' as const, reason: `Codex CLI ${installation.version ?? '未知'} 尚未在已验证版本基线内。` }
    }
    if (command.sharedSkills !== true) return { status: 'supported' as const, nativePreparation: true }
    let sharedSkills: WorkSharedSkillsCapability
    try { sharedSkills = { status: 'available', root: await canonicalSharedSkillRoot(userSharedAgentsRoot()) } }
    catch (error) { sharedSkills = { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) } }
    return { status: 'supported' as const, nativePreparation: true, sharedSkills }
  }

  if (!installation.configRoot) {
    throw new Error('Codex CLI configuration root is unavailable')
  }

  if (action.startsWith('work.bootstrap.')) {
    if (!preparations) throw new Error('Codex restricted preparation storage is unavailable')
    return await preparations.call(installation, action, command, runtimeEnv, startTerminal)
  }

  if (action === 'work.defaults') {
    const defaults = await readCodexConfigDefaults(installation.configRoot)
    return { role: 'default', model: defaults.model, roleLabel: 'Codex', modelLabel: defaults.model }
  }

  if (action === 'work.verify-binding') {
    return { status: 'verified' }
  }

  if (action === 'work.builtin.inspect') {
    if (!Array.isArray(command.skills) || command.skills.length > 128) throw new Error('Invalid official Skill inspection')
    const sharedRoot = userSharedAgentsRoot()
    return Promise.all((command.skills as PreparedBuiltinSkill[]).map(source => inspectBuiltinSkill(sharedRoot, source)))
  }

  if (action === 'work.builtin.install') {
    if (!Array.isArray(command.skills) || command.skills.length > 128) throw new Error('Invalid official Skill application request')
    const resourceDataDir = join(dirname(dirname(dataDir)), 'agent-resources', 'data')
    const sharedAgentsRoot = userSharedAgentsRoot()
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
    const expectedSharedRoot = await canonicalSharedSkillRoot(userSharedAgentsRoot())
    const expectedDirectory = typeof skill.name === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name)
      ? join(expectedSharedRoot, 'skills', skill.name)
      : undefined
    if (!proof || proof.instanceId !== installation.id || proof.configRoot !== installation.configRoot
      || proof.sharedRoot !== expectedSharedRoot || !expectedDirectory || proof.directory !== expectedDirectory
      || !/^[a-f0-9]{64}$/.test(proof.installationDigest)) {
      throw new Error('Resource-owner Skill application proof does not match this Codex instance')
    }
    return { status: 'planned', plan: { existing: true, target: proof.directory, digest: proof.installationDigest } }
  }

  if (action === 'context.capabilities') {
    return {
      contextPackage: true,
      mechanism: 'business-cli',
      nativeImport: true,
      automaticLoading: false,
      confirmation: 'business-cli-read-confirmation',
      nativePreparation: true,
    }
  }

  if (action === 'context.verify-session' || action === 'context.verify-preparation-session') {
    const native = command.native as { sessionId: string; cwd: string }
    if (preparations) {
      return await preparations.verifySession(installation, native)
    }
    if (!native || !isCodexUuid(native.sessionId) || !isAbsolute(native.cwd)) throw new Error('Invalid Codex context native session')
    const persisted = await checkCodexRolloutRecovery(installation, native.sessionId, native.cwd)
    if (persisted.status !== 'available') throw new Error('Context reader requires the exact saved Codex session')
    return { verified: true }
  }

  if (action === 'context.start') {
    const plan = { ...(command.plan as WorkLaunchPlan), contextPackage: true as const }
    if (plan?.mode !== 'new') throw new Error('Context packages create a new Codex session; native recovery is a separate action')
    const preflight = await codexWorkLaunch(dataDir, installation, { action: 'work.preflight', plan }) as { status: string; error?: string; configurationProof?: WorkLaunchPlan['configurationProof'] }
    if (preflight.status !== 'ready') throw new Error(preflight.error ?? 'Codex context launch preflight failed')
    return codexWorkLaunch(dataDir, installation, {
      action: 'work.start',
      plan: { ...plan, ...(preflight.configurationProof ? { configurationProof: preflight.configurationProof } : {}) },
    }, runtimeEnv)
  }

  if (action === 'work.session.resume') {
    const native = command.native as { sessionId: string; cwd: string; instanceId: string; adapterId: string; environment: string }
    if (!native || native.instanceId !== installation.id || native.adapterId !== 'codex' || native.environment !== 'local' || !isAbsolute(native.cwd) || !isCodexUuid(native.sessionId)) {
      throw new Error('Invalid reported Codex native session')
    }
    const rollout = await locateCodexRollout(codexSessionsRoot(installation.configRoot), native.sessionId)
    if (!rollout) throw new Error('原 Codex 会话未保存或已删除，无法恢复')
    const summary = await inspectCodexRolloutFile(rollout, native.sessionId)
    if (summary.cwd && !await sameDirectoryPath(summary.cwd, native.cwd)) {
      throw new Error('Codex 恢复会话的目录与原记录不一致')
    }
    if (dataDir && await isCodexTerminalOpen(dataDir, installation.configRoot, native.sessionId)) {
      return {
        status: 'already-open' as const,
        sessionId: native.sessionId,
        cwd: native.cwd,
        focus: 'manual' as const,
        message: '原 Codex 会话终端仍在运行，请回到原终端继续，无需重复打开。',
      }
    }
    const savedBinding = await readCodexSessionBinding(dataDir, installation, native)
    const defaults = await readCodexConfigDefaults(installation.configRoot)
    const model = assertValidCodexModel(summary.model || defaults.model)
    const args = ['resume', native.sessionId, '-C', native.cwd, '-m', model]
    const env: Record<string, string> = {
      CODEX_HOME: installation.configRoot,
      ...(runtimeEnv ?? {}),
      ...(savedBinding?.invocation ?? {}),
    }
    const receiptPath = dataDir ? await clearCodexTerminalReceipt(dataDir, installation.configRoot, native.sessionId) : undefined
    const terminalResult = await startTerminal(
      { kind: 'cli', command: installation.entry, args, environment: env },
      { dataDir, cwd: native.cwd, toolName: 'Codex', ...(receiptPath ? { receiptPath } : {}) },
    )
    if ('instructions' in terminalResult && terminalResult.instructions) {
      return {
        status: 'manual-required' as const,
        message: terminalResult.message,
        instructions: terminalResult.instructions,
      }
    }
    return { status: 'resumed' as const, message: terminalResult.message ?? '已在终端恢复原 Codex 会话。' }
  }

  if (!['work.preflight', 'work.start', 'work.recovery'].includes(action)) {
    throw new Error(`Unknown Codex work launch action: ${action}`)
  }

  const plan = command.plan as WorkLaunchPlan
  if (!plan || plan.contractVersion !== 1 || !isAbsolute(plan.cwd) || typeof plan.invocationContext !== 'string' || plan.invocationContext.length > 4096 || !['new', 'resume'].includes(plan.mode)) {
    throw new Error('Invalid Codex work launch plan')
  }
  if (!(await stat(plan.cwd)).isDirectory()) throw new Error('Work directory is unavailable')
  if (plan.sharedSkillRoot !== undefined) {
    const expectedRoot = await canonicalSharedSkillRoot(userSharedAgentsRoot())
    if (plan.sharedSkillRoot !== expectedRoot) {
      const reason = 'The selected Codex shared Skill root changed after preparation; prepare a new request'
      return { status: action === 'work.start' ? 'blocked' : 'configuration-unavailable', code: 'configuration-unavailable', error: reason, reason }
    }
  }
  if (plan.mode === 'new' && plan.sessionId !== undefined) {
    throw new Error('New Codex work session cannot specify an existing sessionId')
  }
  if (plan.mode === 'resume' && !plan.sessionId) throw new Error('Expected Codex native session is required')
  if (plan.sessionId !== undefined && !isCodexUuid(plan.sessionId)) {
    throw new Error('Invalid Codex session identity')
  }

  if (action === 'work.recovery') {
    return checkCodexRolloutRecovery(installation, plan.sessionId!, plan.cwd)
  }

  if (!isVerifiedCodexVersion(installation.version)) {
    return { status: action === 'work.start' ? 'blocked' : 'configuration-unavailable', code: 'configuration-unavailable', error: '当前 Codex CLI 版本未通过协作启动验证。' }
  }

  const defaults = await readCodexConfigDefaults(installation.configRoot)
  if (!plan.configuration || typeof plan.configuration !== 'object' || Array.isArray(plan.configuration)) {
    throw new Error('Invalid Codex work launch configuration')
  }
  if (plan.configuration.model !== undefined && typeof plan.configuration.model !== 'string') {
    throw new Error('Invalid Codex model identifier')
  }
  const model = assertValidCodexModel(plan.configuration.model || defaults.model)
  const role = plan.configuration.role || 'default'
  const roleFingerprint = hash(['codex-role', role])
  const modelFingerprint = hash(['codex-model', defaults.configRevision, model])
  const configurationProof = { roleFingerprint, modelFingerprint }
  if (
    plan.configurationProof !== undefined
    && (
      !plan.configurationProof
      || typeof plan.configurationProof !== 'object'
      || plan.configurationProof.roleFingerprint !== configurationProof.roleFingerprint
      || plan.configurationProof.modelFingerprint !== configurationProof.modelFingerprint
    )
  ) {
    const reason = 'Codex 配置在准备后发生变化，请重新准备后再启动。'
    return { status: action === 'work.start' ? 'blocked' : 'configuration-unavailable', code: 'configuration-unavailable', error: reason, reason }
  }
  const configuration = {
    roleId: role,
    roleName: 'Codex',
    modelProfileId: model,
    roleFingerprint,
    modelFingerprint,
  }

  const recovery = plan.mode === 'resume' ? await checkCodexRolloutRecovery(installation, plan.sessionId!, plan.cwd) : undefined
  if (recovery?.status === 'missing') {
    const reason = '原 Codex 会话未保存或已删除，无法恢复；可明确新开会话处理当前业务。'
    return { status: action === 'work.start' ? 'blocked' : 'session-unavailable', code: 'session-unavailable', error: reason, reason, recovery }
  }

  let verifiedSkills: Array<BuiltinSkillPin & { discovery: 'verified'; reading: 'unverified' }> = []
  if (Array.isArray(plan.builtinSkills) && plan.builtinSkills.length) {
    const skillCheck = await verifyCodexBuiltinSkills(installation.configRoot, plan.builtinSkills)
    if (!skillCheck.ok) {
      return {
        status: action === 'work.start' ? 'blocked' : 'configuration-unavailable',
        code: 'skill-unavailable',
        error: skillCheck.error,
        reason: skillCheck.error,
      }
    }
    verifiedSkills = skillCheck.skills
  }
  const requestSha256 = hash([installation.id, plan.cwd, plan.mode, plan.sessionId ?? null, role, model, defaults.configRevision, verifiedSkills.map(s => s.sha256)])

  if (action === 'work.preflight') {
    return {
      status: 'ready' as const,
      requestSha256,
      configurationProof,
      configuration,
      ...(verifiedSkills.length ? { builtinSkills: verifiedSkills } : {}),
    }
  }

  let sessionId = plan.sessionId
  if (plan.mode === 'new' && !sessionId) {
    const native = new CodexNativeSessions({ entry: installation.entry, configRoot: installation.configRoot, version: installation.version })
    try {
      const created = await native.call({ action: 'native.create', cwd: plan.cwd, parameters: { model } }) as { session?: { id?: string } }
      if (created?.session?.id && isCodexUuid(created.session.id)) {
        sessionId = created.session.id
      }
    } finally {
      await native.dispose()
    }
  }

  const locatorKey = plan.contextPackage ? 'ICODE_TEAMS_CONTEXT_PACKAGE' : 'ICODE_TEAMS_WORK_CONTEXT'
  const invocationEnv: Record<string, string> = {
    ...(plan.cliCommand ? { ICODE_TEAMS_CLI: plan.cliCommand } : {}),
  }
  if (plan.invocationContext) {
    const parsedContext = JSON.parse(plan.invocationContext) as unknown
    if (
      parsedContext
      && typeof parsedContext === 'object'
      && !Array.isArray(parsedContext)
      && (parsedContext as Record<string, unknown>).contractVersion === 1
      && (parsedContext as Record<string, unknown>).locator
    ) {
      const checkedContext = checkedBusinessInvocationContext(parsedContext)
      invocationEnv[locatorKey] = JSON.stringify(checkedContext.locator)
      invocationEnv.ICODE_TEAMS_INVOCATION_CONTEXT = plan.invocationContext
    } else {
      invocationEnv[locatorKey] = plan.invocationContext
    }
  }
  let effectiveInvocationEnv = invocationEnv
  if (sessionId && plan.cliCommand && plan.invocationContext) {
    effectiveInvocationEnv = await bindCodexSessionInvocation(dataDir, installation, { sessionId, cwd: plan.cwd }, invocationEnv)
  }

  const args = sessionId
    ? ['resume', sessionId, '-C', plan.cwd, '-m', model]
    : ['-C', plan.cwd, '-m', model]
  const env: Record<string, string> = {
    CODEX_HOME: installation.configRoot,
    ...(runtimeEnv ?? {}),
    ...effectiveInvocationEnv,
  }

  const receiptPath = sessionId && dataDir
    ? await clearCodexTerminalReceipt(dataDir, installation.configRoot, sessionId)
    : undefined
  const terminalResult = await startTerminal(
    { kind: 'cli', command: installation.entry, args, environment: env },
    { dataDir, cwd: plan.cwd, toolName: 'Codex', ...(receiptPath ? { receiptPath } : {}) },
  )
  const manualInstructions = 'instructions' in terminalResult ? terminalResult.instructions : undefined

  return {
    status: 'requested' as const,
    ...(manualInstructions
      ? {
          handoff: {
            kind: 'manual-required' as const,
            message: terminalResult.message,
            instructions: manualInstructions,
          },
        }
      : {
          terminalStatus: 'started' as const,
          handoff: {
            kind: 'terminal-requested' as const,
            message: terminalResult.message ?? '已在终端启动 Codex 会话。',
          },
        }),
    ...(sessionId ? { native: { adapterId: 'codex', instanceId: installation.id, environment: 'local' as const, sessionId, cwd: plan.cwd } } : {}),
    configuration,
    configurationProof,
    ...(verifiedSkills.length ? { builtinSkills: verifiedSkills } : {}),
  }
}

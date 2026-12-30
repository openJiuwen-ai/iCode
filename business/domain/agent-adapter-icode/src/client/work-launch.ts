// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { installationConfigurationParser } from './configuration/native-parser.js'
import { chrysAvailability } from '../shared/chrys-availability.js'
import { readSessionInvocation } from './session-invocation.js'
import type { BuiltinSkillPin, PreparedBuiltinSkill } from '@icode-teams/plugin-sdk/host'
import { archiveSupersededSkills, inspectBuiltinSkill, installBuiltinSkill, retireLegacyChrysBuiltinSkills, userSharedAgentsRoot } from './builtin-skill-install.js'
import { verifyBuiltinSkillCatalog } from './builtin-skills.js'
import { readonlyNativeSkillCatalog } from './readonly-skill-catalog.js'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { canonicalSharedSkillRoot, physicalSharedSkillRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { builtinSkillsNeedRecovery } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { at, parseConfiguration } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-fields'
import type { ChrysInstallation } from './discovery.js'
import { startLocalTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { refreshWindowsNetworkEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import type { WorkLaunchPlan, WorkSharedSkillsCapability, WorkSkillApplication } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import { chrysConfiguration } from './configuration/configuration.js'
import { installationNativeProfileSource } from './configuration/native-profiles.js'
import { checkedPreparationConfiguration } from './restricted-profile.js'
import { ChrysConfigurationAcp, listReadonlySessions, withReadonlyConfigAcp } from './configuration/acp.js'
import { ChrysNativeSessions } from './native-sessions.js'
import { activeChrysSession, chrysSessionRestoreMode, readChrysCliCapabilities, resumeChrysTerminal } from './session-terminal.js'
import { supportsVerifiedWorkVersion } from './version.js'

export async function persistedWorkSession(read: (cursor?: string) => Promise<{ sessions: Array<{ id: string; cwd: string }>; cursor?: string }>, sessionId: string, cwd: string) {
  const cursors = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await read(cursor)
    const matches = page.sessions.filter(item => item.id === sessionId)
    if (matches.length > 1 || matches.some(item => item.cwd !== cwd)) throw new Error('iCode 恢复会话的身份或目录不匹配')
    if (matches.length) return { status: 'available' as const, sessionId, checkedAt: new Date().toISOString() }
    cursor = page.cursor
    if (cursor && (cursors.has(cursor) || cursors.size >= 100)) throw new Error('iCode 会话分页未完成，无法确认恢复状态')
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return { status: 'missing' as const, sessionId, checkedAt: new Date().toISOString() }
}

async function recoveryStatus(installation: ChrysInstallation, plan: WorkLaunchPlan) {
  if (installation.paths.config?.path && installation.environment && installation.version) {
    return persistedWorkSession(cursor => listReadonlySessions(installation, plan.cwd, cursor), plan.sessionId!, plan.cwd)
  }
  const native = new ChrysNativeSessions({ entry: installation.entry, version: installation.version!, environment: installation.environment })
  try {
    return await persistedWorkSession(async cursor => await native.call({ action: 'native.list', cwd: plan.cwd, ...(cursor ? { cursor } : {}) }) as { sessions: Array<{ id: string; cwd: string }>; cursor?: string }, plan.sessionId!, plan.cwd)
  } finally { await native.dispose() }
}

export class WorkConfigurationGuidanceError extends Error {}

export function resolveWorkConfiguration(agents: Record<string, unknown>[], models: Record<string, unknown>[], settings: Record<string, unknown>[], profile: Record<string, unknown>) {
  const setting = (key: string) => {
    const matches = settings.filter(item => item.key === key)
    if (matches.length !== 1 || typeof matches[0].baseValue !== 'string') throw new Error('iCode 默认配置响应无效')
    return matches[0].baseValue.trim()
  }
  const role = setting('default_agent'), selected = agents.filter(item => item.name === role)
  if (!role || selected.length !== 1 || profile.name !== role || profile.sub_agent_only === true || profile.acp) throw new WorkConfigurationGuidanceError('请在 Agent 管理中配置可启动的默认角色')
  const boundModel = profile.model as { profile_id?: unknown } | undefined
  if (boundModel !== undefined && (!boundModel || typeof boundModel !== 'object' || Array.isArray(boundModel) || typeof boundModel.profile_id !== 'string')) throw new Error('iCode 默认角色模型配置无效')
  const roleModel = boundModel?.profile_id
  const selector = typeof roleModel === 'string' && roleModel.trim() ? roleModel.trim() : setting('model_profile')
  const byId = models.filter(item => item.id === selector), matched = byId.length ? byId : models.filter(item => item.name === selector)
  if (!selector || matched.length !== 1 || typeof matched[0].id !== 'string' || !matched[0].id.trim()) throw new WorkConfigurationGuidanceError('请在 Agent 管理中配置有效的默认模型')
  return { role, model: matched[0].id, roleLabel: typeof selected[0].displayName === 'string' ? selected[0].displayName : role, modelLabel: typeof matched[0].name === 'string' ? matched[0].name : matched[0].id }
}

export async function readWorkDefaults(connection: ChrysConfigurationAcp) {
      const [agentReply, modelReply, settingReply] = await Promise.all([
        connection.request('_profiles/agents/list', {}), connection.request('_profiles/models/list', {}), connection.request('_settings/options', {})
      ]) as [{ agents: Record<string, unknown>[] }, { models: Record<string, unknown>[] }, { options: Record<string, unknown>[] }]
      if (!Array.isArray(agentReply.agents) || !Array.isArray(modelReply.models) || !Array.isArray(settingReply.options) || [...agentReply.agents, ...modelReply.models, ...settingReply.options].some(item => !item || typeof item !== 'object' || Array.isArray(item))) throw new Error('iCode 默认配置响应无效')
      const defaults = settingReply.options.filter(item => item.key === 'default_agent')
      if (defaults.length !== 1 || typeof defaults[0].baseValue !== 'string' || !defaults[0].baseValue.trim()) throw new WorkConfigurationGuidanceError('请在 Agent 管理中配置默认角色')
      const reply = await connection.request('_profiles/agents/read', { name: defaults[0].baseValue.trim() }) as { profile: Record<string, unknown> }
      if (!reply.profile || typeof reply.profile !== 'object' || Array.isArray(reply.profile)) throw new Error('iCode 默认角色响应无效')
      return resolveWorkConfiguration(agentReply.agents, modelReply.models, settingReply.options, reply.profile)
}

const sha256Hex = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const isMissingPath = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

async function readRegularFileBounded(path: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > maxBytes) throw new Error('Official Skill file exceeds bounds or is not a regular file')
    const bytes = await handle.readFile()
    if (bytes.byteLength !== info.size) throw new Error('Official Skill file changed while reading')
    return bytes
  } finally {
    await handle.close()
  }
}

async function verifiedInstalledBuiltinSkill(
  resourceDataDir: string,
  sharedAgentsRoot: string,
  source: PreparedBuiltinSkill,
  serviceOrigin?: string,
): Promise<BuiltinSkillPin | undefined> {
  if (!isAbsolute(resourceDataDir) || !isAbsolute(sharedAgentsRoot) || !source || !/^[a-f0-9]{64}$/.test(source.sha256) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(source.name)) return undefined
  const expectedSource = join(resourceDataDir, 'builtin', source.sha256)
  if (source.directory !== expectedSource) return undefined
  const [resolvedResourceDir, resolvedSource, resolvedExpected] = await Promise.all([
    realpath(resourceDataDir),
    realpath(source.directory),
    realpath(expectedSource),
  ])
  if (resolvedSource !== resolvedExpected) return undefined
  const artifactBytes = await readRegularFileBounded(join(source.directory, 'artifact.json'), 4 * 1024 * 1024)
  if (sha256Hex(artifactBytes) !== source.sha256) return undefined
  const parent = join(sharedAgentsRoot, 'skills')
  if (await builtinSkillsNeedRecovery(parent, [source])) return undefined
  const markerPath = join(parent, source.name, '.teams-builtin-skill.json')
  let marker: { owner?: unknown; serviceOrigin?: unknown; componentId?: unknown; version?: unknown; sha256?: unknown }
  try {
    marker = JSON.parse((await readRegularFileBounded(markerPath, 65_536)).toString('utf8')) as typeof marker
  } catch (error) {
    if (isMissingPath(error) || error instanceof SyntaxError) return undefined
    throw error
  }
  const expectedOwner = sha256Hex(resolvedResourceDir)
  const expectedOrigin = serviceOrigin && serviceOrigin.length > 0 && serviceOrigin.length <= 1024 && !serviceOrigin.includes('\0') ? serviceOrigin : 'local'
  if (marker?.owner !== expectedOwner || marker?.serviceOrigin !== expectedOrigin || marker?.componentId !== source.componentId || marker?.version !== source.version || marker?.sha256 !== source.sha256) {
    return undefined
  }
  try {
    return await inspectBuiltinSkill(sharedAgentsRoot, source)
  } catch (error) {
    if (error instanceof Error && /locally modified|not applied at the selected component version/.test(error.message)) {
      return undefined
    }
    throw error
  }
}

export async function workLaunch(dataDir: string, installation: ChrysInstallation, command: Record<string, unknown>, runtimeEnv?: Record<string, string>) {
  const availability = chrysAvailability(installation).work
  if (!availability.available || !installation.environment || !installation.paths.config.path) {
    if (command.action === 'work.capabilities') return { status: 'unavailable', reason: availability.reason }
    throw new Error(availability.reason)
  }
  if (command.action === 'work.builtin.install') {
    if (!Array.isArray(command.skills) || command.skills.length > 128 || command.retireSuperseded !== undefined && command.retireSuperseded !== true || command.serviceOrigin !== undefined && typeof command.serviceOrigin !== 'string') throw new Error('Invalid official Skill application request')
    const pins: BuiltinSkillPin[] = []
    const resourceDataDir = join(dirname(dirname(dataDir)), 'agent-resources', 'data')
    const sharedAgentsRoot = userSharedAgentsRoot(installation.environment)
    const expectedRoot = await physicalSharedSkillRoot(sharedAgentsRoot)
    const serviceOrigin = typeof command.serviceOrigin === 'string' && command.serviceOrigin ? command.serviceOrigin : undefined
    const skills = command.skills as PreparedBuiltinSkill[]
    const installAll = async () => {
      for (const source of skills) {
        const verified = await verifiedInstalledBuiltinSkill(resourceDataDir, expectedRoot, source, serviceOrigin)
        pins.push(verified ?? await installBuiltinSkill(resourceDataDir, sharedAgentsRoot, source, { expectedRoot, ...(serviceOrigin ? { serviceOrigin } : {}) }))
      }
      if (command.retireSuperseded === true) await archiveSupersededSkills(resourceDataDir, sharedAgentsRoot, skills, { expectedRoot })
    }
    const [installOutcome, legacyOutcome] = await Promise.allSettled([
      installAll(),
      retireLegacyChrysBuiltinSkills(installation.paths.config.path, undefined, { sharedAgentsRoot }),
    ])
    if (installOutcome.status === 'rejected') throw installOutcome.reason
    if (legacyOutcome.status === 'rejected') throw legacyOutcome.reason
    if (await physicalSharedSkillRoot(sharedAgentsRoot) !== expectedRoot) throw new Error('共享 Skill 目录指向已变化，请重新同步内置 Skill')
    return pins
  }
  if (command.action === 'context.capabilities') return { contextPackage: true, mechanism: 'business-cli', nativeImport: false, automaticLoading: false, confirmation: 'business-cli-read-confirmation', nativePreparation: supportsVerifiedWorkVersion(installation.version) }
  if (command.action === 'context.verify-session') {
    const native = command.native as { sessionId: string; cwd: string }
    if (!native || typeof native.sessionId !== 'string' || !isAbsolute(native.cwd)) throw new Error('Invalid context native session')
    const persisted = await recoveryStatus(installation, { contractVersion: 1, cwd: native.cwd, sessionId: native.sessionId, mode: 'resume', configuration: {}, invocationContext: '' })
    if (persisted.status !== 'available' || !await activeChrysSession(installation, native.sessionId)) throw new Error('Context reader requires the exact saved and currently open iCode session')
    return { verified: true }
  }
  if (command.action === 'context.start') {
    const plan = { ...(command.plan as WorkLaunchPlan), contextPackage: true as const }
    if (plan?.mode !== 'new') throw new Error('Context packages create a new session; native recovery is a separate action')
    const preflight = await workLaunch(dataDir, installation, { action: 'work.preflight', plan }) as { status: string; error?: string; configurationProof?: WorkLaunchPlan['configurationProof'] }
    if (preflight.status !== 'ready') throw new Error(preflight.error ?? 'Context launch preflight failed')
    return workLaunch(dataDir, installation, { action: 'work.start', plan: { ...plan, ...(preflight.configurationProof ? { configurationProof: preflight.configurationProof } : {}) } }, runtimeEnv)
  }
  if (command.action === 'work.session.resume') {
    const native = command.native as { sessionId: string; cwd: string; instanceId: string; adapterId: string; environment: string }
    if (!native || native.instanceId !== installation.entry || native.adapterId !== 'chrys' || native.environment !== 'local' || !isAbsolute(native.cwd) || !native.sessionId) throw new Error('Invalid reported native session')
    const invocation = await readSessionInvocation(dataDir, installation, native)
    if (!invocation) throw new Error('business-binding-required: rebuild the original receipt invocation before restoring this business session')
    return resumeChrysTerminal(dataDir, installation, native, undefined, undefined, runtimeEnv ? { runtimeEnv } : undefined)
  }
  if (command.action === 'work.defaults') {
    return await withReadonlyConfigAcp(installation.entry, installation.paths.config.path, installation.environment, installation.version!, connection => readWorkDefaults(connection))
  }
  if (command.action === 'work.verify-binding') return { status: 'verified' }
  if (command.action === 'work.capabilities') {
    const capabilities = await readChrysCliCapabilities(installation)
    if (capabilities.status !== 'supported' || command.sharedSkills !== true) return capabilities
    let sharedSkills: WorkSharedSkillsCapability
    try { sharedSkills = { status: 'available', root: await canonicalSharedSkillRoot(userSharedAgentsRoot(installation.environment)) } }
    catch (error) { sharedSkills = { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) } }
    return { ...capabilities, sharedSkills }
  }
  if (command.action === 'work.skill-plan') {
    const skill = command.skill as { contractVersion?: number; name?: string; application?: WorkSkillApplication } | undefined
    if (!skill || skill.contractVersion !== 2) throw new Error('Work Skill preparation contract is incompatible; prepare with the selected runtime shared root')
    const proof = skill.application
    const expectedSharedRoot = await canonicalSharedSkillRoot(userSharedAgentsRoot(installation.environment))
    const expectedDirectory = typeof skill.name === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name)
      ? join(expectedSharedRoot, 'skills', skill.name)
      : undefined
    if (!proof || proof.instanceId !== installation.entry || proof.configRoot !== installation.paths.config.path
      || proof.sharedRoot !== expectedSharedRoot || !expectedDirectory || proof.directory !== expectedDirectory
      || !/^[a-f0-9]{64}$/.test(proof.installationDigest)) {
      throw new Error('Resource-owner Skill application proof does not match this native instance')
    }
    return { status: 'planned', plan: { existing: true, target: proof.directory, digest: proof.installationDigest } }
  }
  if (!['work.preflight', 'work.start', 'work.recovery'].includes(String(command.action))) throw new Error('Unknown work launch action')
  const plan = command.plan as WorkLaunchPlan
  if (!plan || plan.contractVersion !== 1 || !isAbsolute(plan.cwd) || typeof plan.invocationContext !== 'string' || plan.invocationContext.length > 4096 || !['new', 'resume'].includes(plan.mode)) throw new Error('Invalid work launch plan')
  if (!(await stat(plan.cwd)).isDirectory()) throw new Error('Work directory is unavailable')
  if (plan.sharedSkillRoot !== undefined) {
    const expectedRoot = await canonicalSharedSkillRoot(userSharedAgentsRoot(installation.environment))
    if (plan.sharedSkillRoot !== expectedRoot) {
      const reason = 'The selected iCode shared Skill root changed after preparation; prepare a new request'
      return { status: command.action === 'work.start' ? 'blocked' : 'configuration-unavailable', code: 'configuration-unavailable', error: reason, reason }
    }
  }
  if (plan.mode === 'resume' && !plan.sessionId) throw new Error('Expected native session is required')
  if (plan.bootstrap && (!supportsVerifiedWorkVersion(installation.version) || installation.paths.config?.confidence !== 'verified' || installation.paths.sessionRoot?.confidence !== 'verified' || installation.paths.python?.confidence !== 'verified')) return { status: 'configuration-unavailable', code: 'configuration-unavailable', error: '所选 iCode 尚未验证受限首轮准备及会话恢复能力。' }
  if (plan.bootstrap || plan.mode === 'resume') {
    try { await chrysSessionRestoreMode(installation) }
    catch (error) { return { status: command.action === 'work.start' ? 'blocked' : 'configuration-unavailable', code: 'configuration-unavailable', error: error instanceof Error ? error.message : String(error) } }
  }
  if (command.action === 'work.recovery') {
    if (!plan.sessionId) throw new Error('Expected native session is required')
    return recoveryStatus(installation, plan)
  }
  let builtinSkills: Awaited<ReturnType<typeof verifyBuiltinSkillCatalog>> = []
  const recovery = plan.mode === 'resume' ? await recoveryStatus(installation, plan) : undefined
  if (recovery?.status === 'missing') {
    const reason = '原 iCode 会话未保存或已删除，无法恢复。空会话需发送首条消息后才会保存；可明确新开会话处理当前业务。'
    return { status: command.action === 'work.start' ? 'blocked' : 'session-unavailable', code: 'session-unavailable', error: reason, reason, recovery }
  }
  const args = ['-C', plan.cwd]
  if (plan.configuration.role) args.push('--agent', plan.configuration.role)
  if (plan.configuration.model) args.push('--model', plan.configuration.model)
  if (plan.mode === 'resume') args.push('--session', plan.sessionId!)
  let configurationProof: WorkLaunchPlan['configurationProof']
  let configuration: { roleId: string; roleName: string; modelProfileId: string; roleFingerprint: string; modelFingerprint: string } | undefined
  if (installation.runtimeBindingDigest || plan.bootstrap || plan.builtinSkills?.length || plan.mode === 'new' && plan.configuration.role && plan.configuration.model) {
    if (!plan.configuration.role || !plan.configuration.model) return { status: 'configuration-unavailable', code: 'configuration-unavailable', error: 'Select an explicit role and model from this bound iCode instance' }
    const target = { entry: installation.entry, target: installation.target, configRoot: installation.paths.config.path, version: installation.version!, runtimeBindingDigest: installation.runtimeBindingDigest }
    const roleKey = plan.configuration.role, modelKey = plan.configuration.model
    const source = await installationNativeProfileSource(installation)
    const parser = await installationConfigurationParser(installation)
    const readProfiles = (connection?: ChrysConfigurationAcp) => Promise.all([
      chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'agent', key: roleKey }, installation.environment, undefined, connection, source, parser),
      chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'model', key: modelKey }, installation.environment, undefined, connection, undefined, parser),
    ])
    const [role, model] = source && !('unavailable' in source)
      ? await readProfiles()
      : await withReadonlyConfigAcp(target.entry, target.configRoot, installation.environment, target.version, connection => readProfiles(connection))
    if (!('document' in role) || !role.document || !('document' in model) || !model.document) throw new Error('Selected native role or model could not be read')
    if (plan.bootstrap) checkedPreparationConfiguration({ role: roleKey, roleContent: role.document.content, model: modelKey, modelContent: model.document.content, protectedBuiltin: source?.protectedPrompts && role.document.resource.builtin === true })
    configurationProof = { roleFingerprint: role.document.revision, modelFingerprint: model.document.revision }
    if (plan.configurationProof && JSON.stringify(plan.configurationProof) !== JSON.stringify(configurationProof)) return { status: command.action === 'work.start' ? 'blocked' : 'configuration-unavailable', code: 'configuration-unavailable', error: 'Native role or model changed after preparation', reason: 'Native role or model changed after preparation' }
    configuration = { roleId: plan.configuration.role, roleName: role.document.resource.name, modelProfileId: plan.configuration.model, ...configurationProof }
    const roleData = parseConfiguration(role.document.content, role.document.format === 'yaml' ? 'yaml' : 'json')
    const sharedUserSkillsDisabled = at(roleData, ['skills', 'auto_load_user_agents_skills']) === false
    if (plan.mode === 'new' && sharedUserSkillsDisabled && (plan.builtinSkills?.length || plan.requiresUserAgentsSkills === true)) {
      const reason = `所选 iCode 角色「${role.document.resource.name}」已关闭 auto_load_user_agents_skills（加载用户共享 Skill），无法发现 ~/.agents/skills/ 中的 Teams 官方 Skill 或绑定共享 Skill。Teams 不会自动改写您的角色配置，请在 Agent 管理 → 角色配置 → Skills 中开启后重试。`
      return { status: command.action === 'work.start' ? 'blocked' : 'configuration-unavailable', code: 'configuration-unavailable', error: reason, reason }
    }
    if (plan.mode === 'new' && plan.builtinSkills?.length) {
      const catalog = await readonlyNativeSkillCatalog(join(dataDir, 'skill-catalog'), installation, plan.cwd, { name: plan.configuration.role, content: role.document.content })
      builtinSkills = await verifyBuiltinSkillCatalog(catalog, plan.builtinSkills)
    }
  }
  const basis = { ...plan }
  delete basis.configurationProof
  const digest = createHash('sha256').update(JSON.stringify({ ...basis, ...(configurationProof ? { configurationProof } : {}) })).digest('hex')
  if (command.action === 'work.preflight') return { status: 'ready', requestSha256: digest, builtinSkills, ...(recovery ? { recovery } : {}), ...(configurationProof ? { configurationProof, configuration } : {}) }
  if ((installation.runtimeBindingDigest || plan.bootstrap || plan.builtinSkills?.length) && !plan.configurationProof) return { status: 'blocked', reason: 'This iCode request has no pinned role and model; prepare a new request' }
  if (plan.bootstrap && plan.mode === 'new') return { status: 'blocked', reason: 'This request requires staged native preparation before opening its session' }
  if (plan.mode === 'resume') {
    const result = await resumeChrysTerminal(dataDir, installation, { sessionId: plan.sessionId!, cwd: plan.cwd }, undefined, undefined, { ...(runtimeEnv ? { runtimeEnv } : {}), skipPersistedCheck: true })
    return { ...result, status: 'requested', terminalStatus: result.status }
  }
  const network = await refreshWindowsNetworkEnvironment()
  const result = await startLocalTerminal({
    command: installation.entry,
    args,
    environment: { ...network.set, ...installation.environment, ...runtimeEnv, ...(plan.contextPackage ? { ICODE_TEAMS_CONTEXT_PACKAGE: plan.invocationContext } : { ICODE_TEAMS_WORK_CONTEXT: plan.invocationContext }), ...(plan.cliCommand ? { ICODE_TEAMS_CLI: plan.cliCommand } : {}) },
    ...(network.unset.length ? { unsetEnvironment: network.unset } : {}),
  }, { dataDir, cwd: plan.cwd })
  return { status: 'requested', ...result }
}

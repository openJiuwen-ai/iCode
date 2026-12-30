// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { lstat, mkdir, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { writeSessionJsonLine } from './session-file.js'
import type { SkillLockFn } from './managed-skill-install.js'
import type { BuiltinSkillPin, PreparedBuiltinSkill } from '../plugin-contracts/builtin-skills.js'
import type { AgentInstallation, AgentInvocation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import type { WorkLaunchPlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import { archiveSupersededSkills, inspectBuiltinSkill, installBuiltinSkill, userSharedAgentsRoot, verifyBuiltinSkillPin } from './builtin-skill-install.js'
import { canonicalSharedSkillRoot, physicalSharedSkillRoot } from './shared-skill-address.js'

interface TerminalServices {
  acquireFileLock: SkillLockFn
  readBoundedFile(path: string): Promise<string | undefined>
  startLocalTerminal(invocation: AgentInvocation, options: { dataDir: string; cwd: string; toolName: string }): Promise<{ message: string; instructions?: string }>
}

interface NativeTarget { sessionId: string; cwd: string }
interface TerminalRuntime {
  id: string
  name: string
  entry: string
  target: string
  version: string
  configRoot: string
  binding: string
  environment: NodeJS.ProcessEnv
  configFiles: string[]
  supported: boolean
  create(cwd: string): Promise<string>
  locate(sessionId: string): Promise<{ cwd: string; file: string } | undefined>
  terminal(sessionId: string, file: string): AgentInvocation
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const managementActions = new Set(['work.capabilities', 'work.defaults', 'work.preview', 'work.session.configuration', 'work.session.directory', 'work.session.resume'])

function checkedLocator(cli: string, context: string) {
  if (!isAbsolute(cli) || cli.includes('\0') || typeof context !== 'string' || context.length > 16384) throw new Error('Invalid project CLI binding')
  const locator = JSON.parse(context)
  if (!locator || Object.keys(locator).sort().join(',') !== 'componentId,requestId'
    || [locator.componentId, locator.requestId].some(key => typeof key !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(key))) throw new Error('Invalid project launch locator')
  return { ICODE_TEAMS_CLI: cli, ICODE_TEAMS_WORK_CONTEXT: context }
}

async function sessionEnvironment({ acquireFileLock, readBoundedFile }: TerminalServices, dataDir: string, runtime: TerminalRuntime, native: NativeTarget, plan?: WorkLaunchPlan) {
  const directory = join(dataDir, 'work-sessions')
  const key = hash([runtime.id, runtime.entry, runtime.target, runtime.configRoot, native.sessionId])
  const file = join(directory, key + '.json')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid project session directory')
  const release = await acquireFileLock(file + '.lock')
  try {
    const previous = await readBoundedFile(file)
    if (previous !== undefined) {
      const saved = JSON.parse(previous)
      if (saved.key !== key || saved.cwd !== native.cwd || plan?.mode === 'new') throw new Error('Project session binding conflict')
      return checkedLocator(saved.cli, saved.context)
    }
    if (!plan) return {}
    if (plan.mode !== 'new' || !plan.cliCommand) throw new Error('Missing original project session binding')
    const env = checkedLocator(plan.cliCommand, plan.invocationContext)
    await writeSessionJsonLine(file, { key, cwd: native.cwd, cli: plan.cliCommand, context: plan.invocationContext })
    return env
  } finally { await release() }
}

async function builtinSkills(acquireFileLock: SkillLockFn, command: Record<string, unknown>, dataDir: string, root: string) {
  if (!Array.isArray(command.skills) || command.skills.length > 128) throw new Error('Invalid official Skill list')
  const skills = command.skills as PreparedBuiltinSkill[]
  if (command.action === 'work.builtin.inspect') return Promise.all(skills.map(skill => inspectBuiltinSkill(root, skill)))
  const resources = join(dirname(dirname(dataDir)), 'agent-resources', 'data')
  const expectedRoot = await physicalSharedSkillRoot(root)
  const pins: BuiltinSkillPin[] = []
  for (const skill of skills) pins.push(await installBuiltinSkill(resources, root, skill, {
    acquireLock: acquireFileLock, expectedRoot, ...(typeof command.serviceOrigin === 'string' ? { serviceOrigin: command.serviceOrigin } : {}),
  }))
  if (command.retireSuperseded === true) await archiveSupersededSkills(resources, root, skills, { acquireLock: acquireFileLock, expectedRoot })
  return pins
}

async function verifyPins(plan: WorkLaunchPlan, root: string) {
  if (!plan.sharedSkillRoot && !plan.builtinSkills?.length) return []
  const shared = await physicalSharedSkillRoot(root)
  if (plan.sharedSkillRoot && plan.sharedSkillRoot !== await canonicalSharedSkillRoot(shared)) throw new Error('Shared Skill directory changed')
  return Promise.all((plan.builtinSkills ?? []).map(async pin => {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(pin.name) || await realpath(pin.directory) !== join(shared, 'skills', pin.name)
      || !(await lstat(join(pin.directory, 'SKILL.md'))).isFile()) throw new Error('Invalid official Skill location')
    await verifyBuiltinSkillPin(pin)
    return { ...pin, discovery: 'verified', reading: 'unverified' }
  }))
}

export async function terminalWork(
  command: Record<string, unknown>, caller: string | undefined, installation: unknown, dataDir: string | undefined,
  inspect: () => Promise<TerminalRuntime>, services: TerminalServices,
) {
  const action = String(command.action)
  if (caller !== 'agent-execution' && !(caller === 'agent-management' && managementActions.has(action))) throw new Error('Project launch requires the execution coordinator')
  const runtime = await inspect()
  const selected = installation as AgentInstallation
  if (!selected || selected.id !== runtime.id || selected.entry !== runtime.entry || selected.target !== runtime.target
    || selected.configRoot !== runtime.configRoot || selected.version !== runtime.version
    || selected.runtimeBindingDigest !== undefined && selected.runtimeBindingDigest !== runtime.binding) throw new Error('Agent installation changed')
  const root = userSharedAgentsRoot(runtime.environment)
  if (!runtime.supported) {
    const reason = `当前 ${runtime.name} 版本未支持按会话 ID 启动项目，请升级。`
    if (action === 'work.capabilities') return { status: 'unsupported', reason }
    throw new Error(reason)
  }
  if (action === 'work.capabilities') return {
    status: 'supported', nativePreparation: false,
    ...(command.sharedSkills === true ? { sharedSkills: { status: 'available', root: await canonicalSharedSkillRoot(root) } } : {}),
  }
  if (!dataDir) throw new Error('Missing Agent work directory')
  if (action === 'work.builtin.install' || action === 'work.builtin.inspect') return builtinSkills(services.acquireFileLock, command, dataDir, root)
  const defaults = { role: 'default', model: 'default', roleLabel: runtime.name, modelLabel: '原生默认模型' }
  if (action === 'work.defaults') return defaults
  const lookup = async (target: NativeTarget) => {
    if (!target || typeof target.sessionId !== 'string' || !target.sessionId || !isAbsolute(target.cwd)) throw new Error('Invalid native session target')
    const found = await runtime.locate(target.sessionId)
    if (found && found.cwd !== target.cwd) throw new Error('原会话工作目录不匹配')
    return found
  }
  if (action === 'work.session.directory') {
    if (typeof command.sessionId !== 'string') throw new Error('Invalid native session ID')
    const found = await runtime.locate(command.sessionId)
    if (!found) throw new Error('原会话不存在')
    return { sessionId: command.sessionId, cwd: found.cwd }
  }
  const open = async (target: NativeTarget, file: string, plan?: WorkLaunchPlan) => {
    const invocation = runtime.terminal(target.sessionId, file)
    const env = await sessionEnvironment(services, dataDir, runtime, target, plan)
    const result = await services.startLocalTerminal({ ...invocation, environment: { ...invocation.environment, ...env } }, {
      dataDir: join(dirname(dirname(dataDir)), 'agent-management', 'data'), cwd: target.cwd, toolName: runtime.name,
    })
    const manual = 'instructions' in result
    return {
      status: plan ? 'requested' : manual ? 'manual-required' : 'resumed', ...(!manual && { terminalStatus: 'started' }),
      handoff: { kind: manual ? 'manual-required' : 'terminal-requested', ...result },
      native: { adapterId: runtime.id, instanceId: runtime.id, environment: 'local', ...target }, ...result,
    }
  }
  if (action === 'work.session.resume') {
    const native = command.native as NativeTarget & { adapterId: string; instanceId: string; environment: string }
    if (native?.adapterId !== runtime.id || native.instanceId !== runtime.id || native.environment !== 'local') throw new Error('Invalid native session owner')
    const found = await lookup(native)
    if (!found) throw new Error('原会话不存在，未新建会话')
    return open({ sessionId: native.sessionId, cwd: native.cwd }, found.file)
  }
  const plan = command.plan as WorkLaunchPlan
  if (action === 'work.recovery') {
    if (!plan?.sessionId) throw new Error('Missing original session ID')
    const found = await lookup({ sessionId: plan.sessionId, cwd: plan.cwd })
    return { status: found ? 'available' : 'missing', sessionId: plan.sessionId, checkedAt: new Date().toISOString() }
  }
  const configurationProof = {
    roleFingerprint: hash([runtime.binding, defaults.role]),
    modelFingerprint: hash([runtime.configRoot, ...await Promise.all(runtime.configFiles.map(file => services.readBoundedFile(file)))]),
  }
  const preview = async (native?: NativeTarget) => {
    if (native && !await lookup(native)) return { available: false, reason: '原会话不存在' }
    return { available: true, configuration: { role: defaults.role, model: defaults.model }, roleName: defaults.roleLabel,
      modelName: defaults.modelLabel, configurationRevision: hash(configurationProof), ...(native && { cwd: native.cwd, state: 'restorable' }) }
  }
  if (action === 'work.preview' && command.natives !== undefined) {
    if (!Array.isArray(command.natives) || command.natives.length > 20) throw new Error('Invalid batch work preview')
    return Promise.all(command.natives.map(preview))
  }
  if (action === 'work.session.configuration') {
    const native = command.native as NativeTarget
    if (!native || !await lookup(native)) throw new Error('原会话不存在')
    return { configuration: { role: defaults.role, model: defaults.model }, roleName: defaults.roleLabel,
      modelName: defaults.modelLabel, configurationRevision: hash(configurationProof) }
  }
  if (action === 'work.preview') return preview(command.native as NativeTarget | undefined)
  if (action !== 'work.preflight' && action !== 'work.start') throw new Error('Unsupported project session action')
  if (!plan || plan.contractVersion !== 1 || !isAbsolute(plan.cwd) || !(await stat(plan.cwd)).isDirectory()
    || !plan.cliCommand || plan.contextPackage || plan.bootstrap || !['new', 'resume'].includes(plan.mode)
    || (plan.mode === 'new' ? plan.sessionId !== undefined : !plan.sessionId)) throw new Error('Invalid project launch plan')
  checkedLocator(plan.cliCommand, plan.invocationContext)
  if (plan.configuration.role !== defaults.role || plan.configuration.model !== defaults.model
    || (action === 'work.start' || plan.configurationProof) && (plan.configurationProof?.roleFingerprint !== configurationProof.roleFingerprint
      || plan.configurationProof.modelFingerprint !== configurationProof.modelFingerprint)) throw new Error('项目启动配置已变化，请重新准备')
  const original = plan.sessionId ? await lookup({ sessionId: plan.sessionId, cwd: plan.cwd }) : undefined
  if (plan.sessionId && !original) return { status: 'blocked', code: 'session-unavailable', error: '原会话不存在', reason: '原会话不存在' }
  const pins = await verifyPins(plan, root)
  if (action === 'work.preflight') return {
    status: 'ready', requestSha256: hash([plan.mode, plan.cwd, plan.sessionId, configurationProof, pins.map(pin => pin.sha256)]),
    configurationProof, builtinSkills: pins,
    configuration: { roleId: defaults.role, roleName: defaults.roleLabel, modelProfileId: defaults.model, ...configurationProof },
  }
  const target = { sessionId: plan.sessionId ?? await runtime.create(plan.cwd), cwd: plan.cwd }
  const session = original ?? await lookup(target)
  if (!session) throw new Error('新建的项目会话未保存')
  return open(target, session.file, plan)
}

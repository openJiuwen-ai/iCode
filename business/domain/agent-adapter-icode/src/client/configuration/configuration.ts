// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { physicalSharedSkillRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { builtinMcpFile, withMcpNativeWrite } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { configurationWrite, revisionConflict } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import type { IcodeConfigurationLease } from '../process-ownership.js'
import { isLegacyPreProjectTrustSwitchVersion, usesWorkdirSettingsApi } from '../version.js'
import { assertUnchangedManagedIcodeHooks } from '@icode-teams/internal-agent-domain/icode-hooks'
import { homedir } from 'node:os'
import { mkdir, rm, realpath } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { dirname, isAbsolute, join } from 'node:path'
import type { ChrysConfigurationCommand, ChrysConfigurationDocument, ChrysResource } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { dump } from 'js-yaml'
import { loadChrysYaml as load } from '@icode-teams/internal-agent-domain/chrys-yaml'
import { nativeAgents, readNativeAgent, saveNativeAgent } from './native-agent.js'
import { nativeModels, deleteNativeModel, readNativeModel, saveNativeModel } from './native-model.js'
import { readModelDefault, setModelDefault, settingValue } from './model-default.js'
import { ChrysConfigurationAcp, disposeReadonlyConfigAcps } from './acp.js'
import { validateProfile } from './validation.js'
import { checkedDirectory, isLinkedSkill, readBoundedFile, listFileResources, profileFilesRevision, readFileDocument, resourceFile, revision, saveFileDocument } from './files.js'
import { readSkillScope, skillRoleScope } from './skill-scope.js'
import { readNativeProfiles, saveBuiltinAgent, type ConfigurationProfileSource } from './native-profiles.js'
import { availableConfigurationParser, NativeConfigurationParserError, type NativeConfigurationParser } from './native-parser.js'
import type { ChrysConfigurationIssue } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { agentModelProfileId, assertProtectedAgentFields } from '../../shared/chrys-agent.js'
import { skillFrontmatter } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import { nativeSkillRootId, type NativeSkillReader, type NativeSkillCatalog } from './native-skills.js'
import { scanSkillFiles, skillFile, skillDiscoveryDepth } from './skill-files.js'
import { sameConfigurationPath } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const identity = (kind: 'agent' | 'model') => kind === 'agent' ? 'name' : 'id'
const namespace = (kind: 'agent' | 'model') => `_profiles/${kind === 'agent' ? 'agents' : 'models'}`
class ProfileIdentityError extends Error {}

export const isConfigurationRead = (command: ChrysConfigurationCommand) => ['chrys.configuration.list', 'chrys.configuration.read', 'chrys.configuration.mcp'].includes(command.action)

export async function chrysConfiguration(rawCommand: ChrysConfigurationCommand, environment: Record<string, string>, signal?: AbortSignal, previewConnection?: ChrysConfigurationAcp, nativeSource?: ConfigurationProfileSource, parser?: NativeConfigurationParser, skills?: NativeSkillReader, lease?: IcodeConfigurationLease) {
  signal?.throwIfAborted()
  const deadline = new AbortController()
  const operationSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
  const timer = setTimeout(() => deadline.abort(new Error('iCode 配置操作超时')), 60_000)
  let parserUnavailable = false
  const selectedParser = 'readMode' in rawCommand && rawCommand.readMode === 'file' ? undefined : parser
  const available = selectedParser && availableConfigurationParser(selectedParser, () => { parserUnavailable = true })
  const scopedParser: NativeConfigurationParser | undefined = available && {
    async parse(inputs) {
      operationSignal.throwIfAborted()
      const result = await available!.parse(inputs, operationSignal)
      operationSignal.throwIfAborted()
      return result
    },
    async resolve(selector, models) {
      operationSignal.throwIfAborted()
      const result = await available!.resolve(selector, models, operationSignal)
      operationSignal.throwIfAborted()
      return result
    },
  }
  try {
    const result = await executeConfiguration(rawCommand, environment, operationSignal, previewConnection, nativeSource, scopedParser, skills, lease)
    if (parserUnavailable) {
      const issue: ChrysConfigurationIssue = { kind: 'settings', path: rawCommand.target.configRoot, code: 'parser-unavailable', message: 'iCode 原生解析暂不可用，已使用 Teams 读取本地配置；显示结果可能与原生解析存在差异。' }
      if ('inventory' in result && result.inventory) result.inventory.issues = [...result.inventory.issues ?? [], issue]
      if ('document' in result && result.document) {
        result.document.issues = [...result.document.issues ?? [], issue]
        if ('saved' in result && result.saved) result.document.saveNotice ??= '已保存；使用 Teams 校验，尚未完成 iCode 原生复核。'
      }
      if ('agents' in result && result.agents) result.issues = [...result.issues ?? [], issue]
      if ('modelDefault' in result && result.modelDefault && 'saved' in result) result.modelDefault.notice ??= '已保存；使用 Teams 校验，尚未完成 iCode 原生复核。'
    }
    if (!('saved' in result && result.saved) && !('removed' in result && result.removed)) operationSignal.throwIfAborted()
    return result
  } finally { clearTimeout(timer) }
}

async function executeConfiguration(rawCommand: ChrysConfigurationCommand, environment: Record<string, string>, signal: AbortSignal, previewConnection?: ChrysConfigurationAcp, nativeSource?: ConfigurationProfileSource, parser?: NativeConfigurationParser, skills?: NativeSkillReader, lease?: IcodeConfigurationLease) {
  const perform = async (committing: () => void) => {
    signal?.throwIfAborted()
    const command = rawCommand as Extract<ChrysConfigurationCommand, { action: 'chrys.configuration.list' | 'chrys.configuration.mcp' | 'chrys.configuration.skill-open' | 'chrys.configuration.model-default' | 'chrys.configuration.read' | 'chrys.configuration.save' | 'chrys.configuration.delete' }>
    if (environment.HOME || environment.APPDATA) await mkdir(dirname(command.target.configRoot), { recursive: true, mode: 0o700 })
    await checkedDirectory(command.target.configRoot, true)
    if (previewConnection && command.action !== 'chrys.configuration.read') throw new Error('Shared preview connection is read-only')
    if (command.action === 'chrys.configuration.save' || command.action === 'chrys.configuration.delete' || command.action === 'chrys.configuration.model-default') await disposeReadonlyConfigAcps(command.target.configRoot)
    signal?.throwIfAborted()
    const connection = previewConnection ?? new ChrysConfigurationAcp(command.target.entry, command.target.configRoot, environment, lease)
    const cancel = () => connection.cancel()
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      let started: Promise<void> | undefined = previewConnection ? Promise.resolve() : undefined
      const request = async (method: string, params: unknown, beforeSend?: () => void) => {
        signal.throwIfAborted()
        await (started ??= connection.start(command.target.version))
        signal?.throwIfAborted()
        return connection.request(method, params, beforeSend)
      }
      const lists = new Map<string, Promise<ChrysResource[]>>()
      let agentFiles: ReturnType<typeof nativeAgents> | undefined
      let modelFiles: ReturnType<typeof nativeModels> | undefined
      let localProfiles: ReturnType<typeof readNativeProfiles> | undefined
      const localAgents = () => localProfiles ??= readNativeProfiles(command.target.configRoot, nativeSource!, parser, signal)
      const agentsOnDisk = () => agentFiles ??= nativeAgents(command.target.configRoot, join(command.target.configRoot, 'agents'), parser, true, signal)
      const modelsOnDisk = () => modelFiles ??= nativeModels(command.target.configRoot, parser, true, signal)
      const invalidate = () => { lists.clear(); agentFiles = undefined; modelFiles = undefined; localProfiles = undefined }
      const profiles = async (kind: 'agent' | 'model'): Promise<ChrysResource[]> => {
        if (kind === 'model') return (await modelsOnDisk()).map(row => ({ kind, key: row.profile.id as string, name: row.profile.name as string, path: row.path, readOnly: row.readOnly, selectable: row.selectable }))
        if (nativeSource) return (await localAgents()).map(document => document.resource)
        const pending = lists.get(kind)
        if (pending) return pending
        const reading = (async () => {
        const response = await request(`${namespace(kind)}/list`, {})
        const values = record(response) ? response[kind === 'agent' ? 'agents' : 'models'] : undefined
        if (!Array.isArray(values) || values.length > 500) throw new Error('iCode returned an invalid or oversized profile inventory')
        return values.map(value => {
          if (!record(value) || typeof value[identity(kind)] !== 'string' || typeof value.name !== 'string') throw new Error('iCode returned an invalid profile identity')
          return { kind, key: value[identity(kind)] as string, name: value.name, ...(kind === 'agent' ? { builtin: value.builtin === true, ...(typeof value.description === 'string' ? { description: value.description } : {}), ...(typeof value.subAgentOnly === 'boolean' ? { subAgentOnly: value.subAgentOnly } : {}) } : {}) }
        })
        })()
        lists.set(kind, reading)
        return reading
      }
      const readProfile = async (kind: 'agent' | 'model', key: string, listed?: ChrysResource): Promise<ChrysConfigurationDocument> => {
        const item = listed ?? (await profiles(kind)).find(item => item.key === key)
        if (!item) throw new Error('iCode profile no longer exists')
        if (kind === 'agent' && nativeSource) {
          const document=(await localAgents()).find(document=>document.resource.key===key)
          if(!document)throw new Error('iCode profile no longer exists')
          return document
        }
        if (kind === 'agent') {
          const native = await readNativeAgent(command.target.configRoot, item, await agentsOnDisk())
          if (native) return native
        }
        if (kind === 'model') return readNativeModel(command.target.configRoot, item, await modelsOnDisk())
        const response = await request(`${namespace(kind)}/read`, { [identity(kind)]: key })
        if (!record(response) || !record(response.profile) || response.profile[identity(kind)] !== key) throw new ProfileIdentityError('iCode returned a mismatched profile')
        const content = dump(response.profile, { noRefs: true, lineWidth: -1, sortKeys: false })
        const files = await profileFilesRevision(command.target.configRoot, kind)
        return { resource: item, content, revision: revision(JSON.stringify([content, files])), format: 'yaml', source: 'runtime-profile' }
      }
      const requestedCwd = 'cwd' in command ? command.cwd : undefined
      if (requestedCwd && !isAbsolute(requestedCwd)) throw new Error('Skill working directory must be absolute')
      const projectHook = 'kind' in command && command.kind==='hook' && command.key.startsWith('project_')
      const sharedHome = (process.platform === 'win32' ? environment.USERPROFILE : environment.HOME) ?? homedir()
      if (!isAbsolute(sharedHome)) throw new Error('iCode shared Skill home must be absolute')
      const sharedRoot = join(sharedHome, '.agents')
      const skillIssues: ChrysConfigurationIssue[] = []
      const skillContext = command.action === 'chrys.configuration.skill-open' || 'kind' in command && command.kind === 'skill' ||
        command.action === 'chrys.configuration.list' && (!command.category || command.category === 'skill')
      const listHooks = command.action === 'chrys.configuration.list' && command.category === 'hook' && usesWorkdirSettingsApi(command.target.version)
      let cwd: string | undefined, cwdIssue: ChrysConfigurationIssue | undefined
      let projectUsesSharedSkills = false
      if (requestedCwd && (skillContext || projectHook || listHooks)) {
        const kind = skillContext ? 'skill' : 'hook'
        const requiresCwd = 'key' in command && (command.key.startsWith('project_') || command.key.startsWith('source:'))
        try {
          if (await checkedDirectory(requestedCwd)) {
            if (skillContext) projectUsesSharedSkills = await sameConfigurationPath(join(requestedCwd, '.agents'), sharedRoot)
            cwd = requestedCwd
          } else {
            if (requiresCwd) throw new Error('Configuration working directory does not exist')
            cwdIssue = { kind, path: requestedCwd, code: 'read', message: `工作目录不存在，未读取项目配置与按目录发现结果：${requestedCwd}` }
          }
        } catch (error) {
          signal.throwIfAborted()
          if (requiresCwd) throw error
          cwdIssue = { kind, path: requestedCwd, code: 'read', message: '工作目录来源无法读取，其他配置来源仍可查看。' }
        }
      }
      const projectRoot = cwd ? join(cwd, projectHook ? '.chrys' : '.agents') : undefined
      let catalogs: Promise<Map<string, NativeSkillCatalog>> | undefined
      const nativeSkills = () => catalogs ??= (async () => {
        const result = new Map<string, NativeSkillCatalog>()
        if (!skills || !cwd) return result
        let roles: ChrysResource[]
        try { roles = await profiles('agent') }
        catch (error) {
          signal.throwIfAborted()
          skillIssues.push({kind:'skill',path:command.target.configRoot,code:'verification',message:'Agent 来源未能读取，Skill 本地正文仍可查看。'})
          return result
        }
        for (const role of roles) {
          signal.throwIfAborted()
          try {
            const document = await readProfile('agent', role.key, role)
            const profile = load(document.content)
            if (record(profile) && profile.acp !== undefined) continue
            const catalog = await skills(cwd, { name: role.key, content: document.content }, signal)
            signal.throwIfAborted()
            result.set(role.key, catalog)
            skillIssues.push(...catalog.warnings.map(message => ({ kind: 'skill' as const, path: document.path ?? command.target.configRoot, code: 'verification' as const, message: `${role.name}: ${message}` })))
          } catch (error) {
            signal.throwIfAborted()
            skillIssues.push({ kind: 'skill', path: command.target.configRoot, code: 'verification', message: `${role.name} Skill 原生发现失败：${error instanceof Error ? error.message : String(error)}` })
          }
        }
        return result
      })()
      const sourceKey = 'key' in command ? /^source:([a-f0-9]{64}):(.+)$/.exec(command.key) : null
      let extraRoot: string | undefined
      if (sourceKey) {
        if (command.action !== 'chrys.configuration.read' && command.action !== 'chrys.configuration.skill-open' || 'kind' in command && command.kind !== 'skill') throw new Error('Role Skill sources are read-only')
        for (const catalog of (await nativeSkills()).values()) for (const root of catalog.roots) if (await nativeSkillRootId(root) === sourceKey[1]) extraRoot = root
        if (!extraRoot) throw new Error('Skill source is no longer declared by the selected native roles; refresh the inventory')
      }
      const sharedKey = 'key' in command && command.key.startsWith('shared_') ? command.key.slice(7) : undefined
      if (sharedKey && (command.action !== 'chrys.configuration.read' && command.action !== 'chrys.configuration.skill-open' || 'kind' in command && command.kind !== 'skill')) throw new Error('Shared Skills require a read-only Skill command')
      const projectKey = 'key' in command && command.key.startsWith('project_') ? command.key.slice(8) : undefined
      if (projectKey && (!projectRoot || !('kind' in command && (command.kind === 'skill'||command.kind==='hook') || command.action === 'chrys.configuration.skill-open'))) throw new Error('Project Skill or Hook requires an explicit working directory and read-only command')
      if (projectKey && command.action !== 'chrys.configuration.read' && command.action !== 'chrys.configuration.skill-open') throw new Error('Project Skills and Hooks are read-only in Teams')
      const skillRoot = sharedKey || (projectKey && projectUsesSharedSkills) ? await physicalSharedSkillRoot(sharedRoot) : projectKey ? projectRoot! : command.target.configRoot
      const skillKey = sourceKey?.[2] ?? projectKey ?? sharedKey ?? ('key' in command ? command.key : '')
      const projectEnabled = async () => {
        if (isLegacyPreProjectTrustSwitchVersion(command.target.version)) return true
        const settings = load(await readBoundedFile(join(command.target.configRoot, 'settings.yaml')) ?? '{}')
        if (!record(settings) || settings.project !== undefined && !record(settings.project) || settings.workdir!==undefined&&!record(settings.workdir)) throw new Error('iCode project settings are malformed')
        const workdir=usesWorkdirSettingsApi(command.target.version)?settingValue(settings,'workdir.skills_enabled'):undefined
        const flag = workdir===undefined?settingValue(settings,'project.skills_enabled'):workdir
        if (flag !== undefined && typeof flag !== 'boolean') throw new Error('iCode project Skill switch must be boolean')
        return flag
      }
      if (command.action === 'chrys.configuration.list') {
        const category=command.category, includeSkills=!category||category==='skill'
        const issues: ChrysConfigurationIssue[] = cwdIssue ? [cwdIssue] : []
        let rawAgents: ChrysResource[] = []
        if (!category || category === 'agent') {
          try { rawAgents = await profiles('agent'); issues.push(...(nativeSource ? await localAgents() : await agentsOnDisk()).issues) }
          catch (error) {
            signal.throwIfAborted()
            if (!nativeSource || error instanceof NativeConfigurationParserError) throw error
            issues.push({ kind: 'agent', path: join(command.target.configRoot, 'agents'), code: 'read', message: 'agents：原生角色来源读取失败，请检查所选实例' })
          }
        }
        const agents = await Promise.all(rawAgents.map(async role => {
          try {
          const native = await readNativeAgent(command.target.configRoot, role, await agentsOnDisk())
          if (!native) return role
          const parsed = load(native.content)
          const skills = record(parsed) && record(parsed.skills) ? parsed.skills : undefined
          return skills?.auto_load_user_agents_skills === false ? { ...role, sharedUserSkillsDisabled: true as const } : role
          } catch (error) {
            signal.throwIfAborted()
            if (error instanceof NativeConfigurationParserError) throw error
            issues.push({ kind: 'agent', path: role.path ?? join(command.target.configRoot, 'agents'), code: 'read', message: `${role.name}：附加 Skill 设置信息未能读取` })
            return role
          }
        }))
        let models: ChrysResource[] = [], modelDefault: Awaited<ReturnType<typeof readModelDefault>> | undefined
        if (!category || category === 'model' || category === 'agent') {
          try { models = await profiles('model'); issues.push(...(await modelsOnDisk()).issues) }
          catch (error) { signal.throwIfAborted(); if (error instanceof NativeConfigurationParserError) throw error; issues.push({ kind: 'model', path: join(command.target.configRoot, 'models'), code: 'read', message: 'models：目录读取失败，请检查所选实例' }) }
          try { modelDefault = await readModelDefault(command.target.configRoot, await modelsOnDisk(), parser, signal) }
          catch (error) { signal.throwIfAborted(); if (error instanceof NativeConfigurationParserError) throw error; issues.push({ kind: 'settings', path: join(command.target.configRoot, 'settings.yaml'), code: 'invalid', message: 'settings.yaml：默认模型配置未能读取，其他配置仍可查看' }) }
        }
        const fileOptions = { version: command.target.version, issues }
        const files = !category||category==='skill'||category==='hook' ? (await listFileResources(command.target.configRoot,category==='skill',false,category==='hook',fileOptions)).filter(item=>!category||item.kind===category) : []
        if(cwd&&usesWorkdirSettingsApi(command.target.version)&&(!category||category==='hook')) files.push(...(await listFileResources(join(cwd,'.chrys'),false,false,true,fileOptions)).map(item=>({...item,key:`project_${item.key}`,scope:'project' as const})))
        const shared = includeSkills ? (await listFileResources(sharedRoot, true, true, false, { ...fileOptions, userShared: true })).map(item => ({ ...item, key: `shared_${item.key}`, scope: 'shared' as const })) : []
        const project = includeSkills && projectRoot && !projectUsesSharedSkills ? (await listFileResources(projectRoot, true, true, false, fileOptions)).map(item => ({ ...item, key: `project_${item.key}`, scope: 'project' as const })) : []
        const extra: ChrysResource[] = []
        if (includeSkills && command.readMode !== 'file' && skills && cwd) {
          const roots = new Set<string>()
          for (const root of [command.target.configRoot, sharedRoot, ...(projectRoot ? [projectRoot] : [])]) {
            try { roots.add(await nativeSkillRootId(join(root,'skills'))) }
            catch { issues.push({kind:'skill',path:root,code:'verification',message:'Skill 来源身份未能核验，其他来源仍可查看。'}) }
          }
          for (const catalog of (await nativeSkills()).values()) for (const root of catalog.roots) {
            try {
            const id = await nativeSkillRootId(root)
            if (roots.has(id)) continue
            roots.add(id)
              if (await checkedDirectory(root)) extra.push(...(await scanSkillFiles(root, skillDiscoveryDepth(command.target.version), issues)).map(item => ({ ...item, key: `source:${id}:${item.key}`, scope: 'role' as const, readOnly: true })))
            } catch (error) { issues.push({ kind: 'skill', path: root, code: 'read', message: `${root}: ${error instanceof Error ? error.message : String(error)}` }) }
          }
          issues.push(...skillIssues)
          const metadata = new Map<string, NativeSkillCatalog['skills'][number]>()
          for (const catalog of (await nativeSkills()).values()) for (const item of catalog.skills) {
            if (!isAbsolute(item.source)) continue
            try {
              const path = await realpath(join(item.source, 'SKILL.md'))
              metadata.set(process.platform === 'win32' ? path.toLowerCase() : path, item)
            } catch (error) { issues.push({ kind: 'skill', path: item.source, code: 'verification', message: `原生发现后 Skill 来源已变化：${error instanceof Error ? error.message : String(error)}` }) }
          }
          for (const item of [...files, ...shared, ...project, ...extra]) {
            const native = item.skill?.sourceId ? metadata.get(item.skill.sourceId) : undefined
            if (!native) continue
            item.name = native.name; item.description = native.description; item.skill = { ...item.skill!, key: native.name }
            delete item.skillError
            for (let i = issues.length - 1; i >= 0; i--) if (issues[i]!.code === 'invalid' && issues[i]!.path === item.path) issues.splice(i, 1)
          }
        }
        return { inventory: { target: command.target, resources: [...agents, ...models, ...files, ...shared, ...project, ...extra], modelDefault, issues, readAt: new Date().toISOString() } }
      }
      if (command.action === 'chrys.configuration.mcp') {
        const agents: ChrysConfigurationDocument[] = []
        const roles = await profiles('agent')
        const issues = [...(nativeSource ? await localAgents() : await agentsOnDisk()).issues]
        for (const role of roles) {
          try {
            const document = await readProfile('agent', role.key, role), profile = load(document.content)
            if (record(profile) && profile.acp !== undefined) {
              if (record(profile.tools) && profile.tools.mcp !== undefined && (!Array.isArray(profile.tools.mcp) || profile.tools.mcp.length > 0)) issues.push({ kind: 'agent', path: document.path ?? command.target.configRoot, code: 'verification', message: 'ACP 角色含独立 MCP 声明，尚不能确认其程序使用范围' })
              continue
            }
            agents.push(document)
          } catch (error) {
            signal.throwIfAborted()
            if (error instanceof NativeConfigurationParserError || error instanceof ProfileIdentityError) throw error
            issues.push({ kind: 'agent', path: role.path ?? command.target.configRoot, code: 'read', message: `${role.name}：MCP 来源未能读取` })
          }
        }
        return { agents, issues }
      }
      if (command.action === 'chrys.configuration.model-default') return { modelDefault: await setModelDefault(command.target.configRoot, command.key, command.expectedRevision, parser, signal), saved: true }
      if (command.action === 'chrys.configuration.skill-open') {
        const current = await readFileDocument(skillRoot, 'skill', skillKey, extraRoot)
        if (!current) throw new Error('Skill no longer exists')
        const directory = dirname(extraRoot ? await skillFile(extraRoot, skillKey) : await resourceFile(skillRoot, 'skill', skillKey, false))
        const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : process.platform === 'linux' ? 'xdg-open' : undefined
        if (!opener) throw new Error('This operating system does not support opening Skill directories')
        await new Promise<void>((resolveOpen, reject) => {
          const child = spawn(opener, [directory], { detached: true, stdio: 'ignore', windowsHide: false })
          child.once('error', reject)
          child.once('spawn', () => { child.unref(); resolveOpen() })
        })
        return { opened: directory }
      }
      if (command.kind === 'skill' || command.kind === 'hook') {
        const decorate = async (document: ChrysConfigurationDocument) => {
          if (document.resource.kind !== 'skill') return document
          const roles = []
          try {
            if(nativeSource && 'unavailable' in nativeSource)throw new Error('Optional Agent source unavailable')
            for (const role of await profiles('agent')) {
              try {
              const document = await readProfile('agent', role.key, role)
              roles.push(skillRoleScope(role, load(document.content)))
              } catch (error) {
                signal.throwIfAborted()
                document.issues = [...document.issues ?? [], { kind:'skill',path:role.path??skillRoot,code:'read',message:`${role.name}：Skill 关联信息未能读取` }]
              }
            }
          } catch {
            document.issues = [...document.issues ?? [], { kind: 'skill', path: document.path ?? skillRoot, code: 'read', message: 'Skill 内容可用，部分 Agent 关联信息暂未读取。' }]
            if (command.action === 'chrys.configuration.save') document.saveNotice = '已保存；部分 Agent 关联信息暂不可用。'
          }
          const path = extraRoot ? await skillFile(extraRoot, skillKey) : await resourceFile(skillRoot, 'skill', skillKey, false)
          let nativeMetadata: { name: string; description?: string } | undefined
          if (skills && cwd && !('readMode' in command && command.readMode === 'file')) {
            const catalogs = await nativeSkills()
            for (const role of roles) {
              const catalog = catalogs.get(role.key), observedAt = catalog?.readAt ?? new Date().toISOString()
              if (!catalog) { Object.assign(role, { discovery: 'unavailable', observedAt }); continue }
              const selected = catalog.skills.find(item => item.name === document.resource.name)
              const same = selected && isAbsolute(selected.source) && await sameConfigurationPath(selected.source, dirname(path))
              if (same) nativeMetadata = { name: selected.name, description: selected.description }
              Object.assign(role, { discovery: same ? 'selected' : selected ? 'shadowed' : 'absent', ...(selected ? { selectedSource: selected.source } : {}), observedAt })
            }
            document.issues = [...document.issues ?? [], ...skillIssues]
          }
          if (cwdIssue && command.action === 'chrys.configuration.read') {
            document.issues = [...document.issues ?? [], cwdIssue]
          }
          const linked = !extraRoot && await isLinkedSkill(skillRoot, skillKey)
          const scope = extraRoot ? 'role' as const : projectKey && !projectUsesSharedSkills ? 'project' as const : sharedKey || projectKey && projectUsesSharedSkills ? 'shared' as const : 'user' as const
          let enabled: boolean | undefined
          if (scope === 'project') {
            try { enabled = catalogs ? [...(await catalogs).values()][0]?.workdirEnabled : await projectEnabled() }
            catch (error) { signal.throwIfAborted(); document.issues = [...document.issues ?? [], {kind:'settings',path:join(command.target.configRoot,'settings.yaml'),code:'read',message:'项目 Skill 启用状态未能读取，当前状态未知。'}] }
          }
          const detailIssues: ChrysConfigurationIssue[] = []
          const detail = await readSkillScope(skillRoot, skillKey, roles, extraRoot, detailIssues)
          document.issues = [...document.issues ?? [], ...detailIssues]
          return { ...document, path, source: 'native-file' as const, readOnly: Boolean(extraRoot || projectKey || sharedKey) || linked || Boolean(nativeMetadata && skillFrontmatter(document.content).error),
            ...(sharedKey ? { sharedSkillRoot: sharedRoot } : {}),
            resource: { ...document.resource, key: sourceKey ? command.key : projectKey ? `project_${skillKey}` : sharedKey ? `shared_${skillKey}` : skillKey, ...(linked && !sharedKey && !projectKey ? { linked: true as const } : {}), scope },
            skill: { ...detail, scope, ...(nativeMetadata ? { nativeMetadata } : {}), ...(scope === 'project' ? { projectEnabled: enabled } : {}) } }

        }
        if (command.action === 'chrys.configuration.read') {
          const document = await readFileDocument(command.kind === 'skill' ? skillRoot : projectHook?projectRoot!:command.target.configRoot, command.kind, command.kind === 'skill'||projectHook ? skillKey : command.key, command.kind === 'skill' ? extraRoot : undefined)
          if (!document) throw new Error('iCode configuration file no longer exists')
          if(projectHook)return {document:{...document,resource:{...document.resource,key:command.key,scope:'project' as const},readOnly:true}}
          return { document: await decorate(document) }
        }
        if (command.action === 'chrys.configuration.save') {
          committing()
          const saved = await saveFileDocument(command.target.configRoot, command.kind, command.key, command.content, command.expectedRevision, signal)
          try { return { document: await decorate(saved), saved: true as const } }
          catch { saved.saveNotice ??= '已保存；附加信息暂不可用，请稍后重新读取。'; return { document: saved, saved: true as const } }
        }
        const current = await readFileDocument(command.target.configRoot, command.kind, command.key)
        if (!current || current.revision !== command.expectedRevision) throw new Error('Configuration changed; read it again before removing')
        if (command.kind === 'skill' && await isLinkedSkill(command.target.configRoot, command.key)) throw new Error('Linked Skill directories cannot be removed through Teams; remove the link in the native directory')
        if (command.kind === 'hook') {
          assertUnchangedManagedIcodeHooks(current.content, '', current.format === 'json' ? 'json' : 'yaml')
          for (const key of ['hooks-yaml', 'hooks-yml', 'hooks-json']) {
            if (key !== command.key && await readFileDocument(command.target.configRoot, 'hook', key)) throw new Error('Other Hook files exist; removing this file may activate a shadowed configuration. Resolve the source files before removing it')
          }
        }
        const path = await resourceFile(command.target.configRoot, command.kind, command.key)
        signal.throwIfAborted()
        await rm(path)
        return { removed: true }
      }
      if (command.action === 'chrys.configuration.read') return { document: await readProfile(command.kind, command.key) }
      const existing = (await profiles(command.kind)).find(item => item.key === command.key)
      const current = existing ? await readProfile(command.kind, command.key) : undefined
      if(current?.readOnly)throw new Error('This native Agent definition is read-only for the selected iCode version')
      if ((current?.revision ?? null) !== command.expectedRevision) {
        if (command.action === 'chrys.configuration.save' && command.kind === 'agent' && command.expectedRevision !== null
          && current?.source === 'native-file' && !current.resource.builtin)
          throw revisionConflict('配置文件已在别处修改，请核对最新内容。')
        throw new Error('Configuration changed; read it again before modifying')
      }
      if (command.action === 'chrys.configuration.delete') {
        if (nativeSource && 'unavailable' in nativeSource) throw new Error('Agent 来源暂不可核验，无法确认删除引用；查看和修改仍可继续')
        if ((nativeSource ? await localAgents() : await agentsOnDisk()).issues.length) throw new Error('部分 Agent 来源未完成核验，无法安全检查引用；请先处理读取问题')
        if (existing?.builtin) throw new Error('Built-in Agent profiles cannot be removed')
        if (command.kind === 'model') {
          if ((await profiles('model')).length <= 1) throw new Error('至少保留一份模型配置，请先添加另一份配置')
          if ((await readModelDefault(command.target.configRoot, await modelsOnDisk(), parser, signal)).key === command.key) throw new Error('此配置是用户默认模型；请先将另一份模型设为默认，再移除')
        }
        for (const agent of await profiles('agent')) {
          const document = nativeSource ? await readProfile('agent', agent.key) : undefined
          const response = document ? { profile: load(document.content) } : await request('_profiles/agents/read', { name: agent.key })
          if (!record(response) || !record(response.profile)) throw new Error('Agent dependency configuration could not be checked')
          const profile = response.profile
          const modelId = document && parser ? document.agent?.modelProfileId : agentModelProfileId(profile)
          if (typeof modelId !== 'string') throw new Error('原生 Agent 模型绑定解析结果缺失')
          const subAgents = profile.sub_agents as { agents?: Array<{ profile?: string }> } | undefined
          if (command.kind === 'model' && modelId === command.key
            || command.kind === 'agent' && agent.key !== command.key && subAgents?.agents?.some(item => item.profile === command.key)) throw new Error('This profile is referenced by an Agent; remove the binding before deleting it')
        }
        if (command.kind === 'model') { await deleteNativeModel(command.target.configRoot, existing!, command.expectedRevision, parser, signal); return { removed: true } }
        const remove = () => request(`${namespace('agent')}/delete`, { [identity('agent')]: command.key })
        const removed = current?.path ? await withMcpNativeWrite('icode', current.path, acquireFileLock, remove, '') : await remove()
        invalidate()
        if (!record(removed) || removed.deleted !== true) throw new Error('iCode profile removal could not be verified')
        return { removed: true }
      }
      if (command.kind === 'model') {
        committing()
        return { document: await saveNativeModel(command.target.configRoot, { kind: 'model', key: command.key, name: existing?.name ?? command.key }, command.content, command.expectedRevision, parser, signal), saved: true }
      }
      if (current?.protectedFields) assertProtectedAgentFields(current.content, command.content, current.protectedFields)
      if (Buffer.byteLength(command.content) > 256 * 1024) throw new Error('iCode profile exceeds the supported size')
      let profile: unknown
      let modelId: string | undefined
      let locallyValidated = !parser
      if (parser) {
        const native = (await parser.parse([{ path: current?.path ?? 'agent.yaml', content: command.content, kind: 'agent' }]))[0]
        if (!native.value) throw new Error(`Agent 配置 ${native.field ?? 'YAML'} 无效；草稿已保留`)
        profile = native.value
        locallyValidated = native.validation === 'local'
        if (!native.agent) throw new Error('原生 Agent 模型绑定解析结果缺失')
        modelId = native.agent.modelProfileId
      } else {
        try { profile = command.kind === 'agent' || current?.format === 'yaml' ? load(command.content) : JSON.parse(command.content) }
        catch { throw new Error('iCode profile configuration is malformed; check its declared format') }
      }
      if (!record(profile) || profile[identity(command.kind)] !== command.key) throw new Error('Profile identity must match the selected resource; create a new resource to change identity')
      if (locallyValidated) validateProfile(command.kind, profile, current ? Object.keys(current.format === 'yaml' ? load(current.content) as Record<string, unknown> : JSON.parse(current.content)) : [])
      modelId ??= agentModelProfileId(profile)
      if (modelId) {
        if (!(await profiles('model')).some(item => item.key === modelId)) throw new Error('Agent references a missing model profile; choose an existing model before saving')
      }
      if (current) {
        const before = (current.format === 'yaml' ? load(current.content) : JSON.parse(current.content)) as Record<string, unknown>
        if (before.id !== profile.id) throw new Error('Existing profile id cannot be changed')
      }
      if (current?.resource.builtin && nativeSource && !('unavailable' in nativeSource)) {
        committing()
        return await withMcpNativeWrite('icode', current.path ?? builtinMcpFile(command.target.configRoot, current.resource.key), acquireFileLock, async () => ({
          document: await saveBuiltinAgent(command.target.configRoot, current, command.content, nativeSource, parser, signal), saved: true as const,
        }), command.content)
      }
      if (command.kind === 'agent' && current?.source === 'native-file') {
        committing()
        if (!current.path) throw new Error('缺少可核验的 Agent 配置路径')
        return await withMcpNativeWrite('icode', current.path, acquireFileLock, async () => ({
          document: await saveNativeAgent(command.target.configRoot, current.resource, command.content, current.revision, parser, signal), saved: true as const,
        }), command.content)
      }
      const result = await request(`${namespace(command.kind)}/write`, { profile }, committing)
      if (!record(result) || !record(result.profile) || result.profile[identity(command.kind)] !== command.key) throw new Error('iCode profile write result is unknown; read the original resource')
      invalidate()
      try { return { document: await readProfile(command.kind, command.key), saved: true } }
      catch {
        return { document: { resource: existing ?? { kind: command.kind, key: command.key, name: command.key }, content: command.content, revision: revision(command.content), format: 'yaml' as const, source: 'runtime-profile' as const, saveNotice: '已保存；原生配置暂未回读，请重新读取后继续修改。' }, saved: true }
      }
    } finally { signal.removeEventListener('abort', cancel); if (!previewConnection) await connection.close() }
  }
  return rawCommand.action === 'chrys.configuration.save' ? configurationWrite(perform) : perform(() => {})
}

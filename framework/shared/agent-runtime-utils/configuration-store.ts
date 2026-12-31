// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { installationKey, checkCleanupEnvironment, deletionState, installationSlot, checkInstallations, checkProgram, checkRuntime, deleteProgram, discardOriginal, finishPromotion, installationDates, maintenanceRow, prepareOriginalRemoval, recoverProgramWrites, stageProgram, verifyRuntime } from './mcp-programs.js'
import { bundleDigest, checkMcpBinding, checkedMcpTargetIdentity, mcpContentStore, programUuid, type McpContentFile, type McpContentPin, type McpApplicationPin } from './mcp-content.js'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { lstat, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { acquireFileLock, tryAcquireFileLock, windowsSystemRoot } from '../file-lock/file-lock.js'
import { pluginStateError } from '../plugin-contracts/plugins.js'
import { USER_SHARED_SKILLS_TARGET, checkedConfigurationTarget, type McpTargetIdentity, type McpInstallation, type ConfigurationCatalog, type ConfigurationDefinition, type ConfigurationApplication, type SharedConfigurationResource, type StoredConfigurationDefinition } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { assertSkillRelocation, checkedSourceSkillManifest, prepareSourceSkill, prepareStoredSkill, removeSourceSkillManifest, storedSourceSkill, type SkillSourcePosition } from './configuration-skill.js'
import type { SkillSourceCheck, SkillFileEvidence } from './skill-source.js'
import { sameSkillLocation, storedSkillRoot } from './skill-location.js'
import { isSourceSkill } from './managed-skill-install.js'
import { parseSharedSkillAddress } from './shared-skill-address.js'
import { validateMcpPayload } from './mcp-validation.js'

type SkillSourceWrite =
  | { kind: 'add'; provenance?: SharedConfigurationResource['provenance'] }
  | { kind: 'update'; id: string; revision: string }
  | { kind: 'relocate'; id: string; revision: string; position: SkillSourcePosition }

export interface SkillCatalogCommit {
  beforeReplace(): Promise<void>
  assertHeld(): void
}

export class ConfigurationRevisionConflict extends Error {
  constructor() { super('资源目录已变化，请重新读取'); this.name = 'ConfigurationRevisionConflict' }
}

export class UnsupportedConfigurationCatalog extends Error {
  constructor(readonly path: string) {
    super(`本机资源库为旧格式，暂时无法使用。请使用 teams-resource-upgrade Skill 升级，原资源和应用关系已保留。文件位置：${path}`)
    this.name = 'UnsupportedConfigurationCatalog'
  }
}

export class ConfigurationCommitError extends Error {
  constructor(readonly catalog: ConfigurationCatalog, cause: unknown) {
    super('资源目录已保存，但提交回执或清理未完成', { cause }); this.name = 'ConfigurationCommitError'
  }
}

export class ConfigurationCommitUncertainError extends Error {
  constructor(cause: unknown) {
    super('资源目录提交结果未确认，本次内容目录已保留（含文件清单）；请刷新核实后再操作', { cause }); this.name = 'ConfigurationCommitUncertainError'
  }
}

const categories = ['agent','model','skill','mcp','hook','plugin']
const record = (v: unknown): v is Record<string,unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 4096 && !v.includes('\0')
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
export function mcpRemovalRevision(catalog: ConfigurationCatalog, id: string, completed: number | ReadonlySet<number> = 0) {
  const resource = catalog.resources.find(row => row.id === id)
  if (resource?.category !== 'mcp') throw new Error('MCP 资源已变化，请重新预览')
  const links = catalog.applications.filter(row => row.resourceId === id)
  return digest([resource, typeof completed === 'number' ? links.slice(completed) : links.filter((_, index) => !completed.has(index)),
    catalog.mcpInstallations?.filter(row => row.resourceId === id) ?? []])
}
export function checkedConfigurationAddress(value: unknown, message: string): { target: string; nativeId: string } {
  if (!record(value) || Object.keys(value).sort().join(',') !== 'nativeId,target' || !text(value.target) || !text(value.nativeId)) throw new Error(message)
  try {
    checkedConfigurationTarget(value.target)
  } catch (error) {
    throw new Error(message, { cause: error })
  }
  return { target: value.target, nativeId: value.nativeId }
}

export function checkedDefinition(value: unknown): ConfigurationDefinition {
  if (!record(value) || Object.keys(value).filter(k=>k!=='description').sort().join(',') !== 'category,name,payload,toolType'||value.description!==undefined&&(typeof value.description!=='string'||value.description.length>16384) || !categories.includes(String(value.category)) || !text(value.name) || value.toolType !== null && !text(value.toolType) || !record(value.payload)) throw new Error('无效的资源定义')
  const p=value.payload
  if(p.kind==='native') {
    if(!text(value.toolType) || Object.keys(p).sort().join(',')!=='content,format,kind' || !text(p.format) || typeof p.content!=='string' || Buffer.byteLength(p.content)>256*1024)throw new Error('原生资源必须保留工具类型、格式和内容')
  } else if(p.kind==='skill') {
    if(value.category!=='skill'||value.toolType!==null||Object.keys(p).sort().join(',')!=='content,directory,kind'||!text(p.directory)||!isAbsolute(p.directory)||typeof p.content!=='string'||Buffer.byteLength(p.content)>256*1024)throw new Error('Skill 资源需要本机安装目录和原始内容')
  } else if(p.kind==='mcp') {
    if(value.category!=='mcp'||value.toolType!==null||!['stdio','http'].includes(String(p.transport))||Object.keys(p).some(k=>!['kind','transport','command','args','env','url','headers','distribution'].includes(k)))throw new Error('无效的公共 MCP 连接')
    if(p.transport==='http' && (!text(p.url)||!URL.canParse(p.url)||!['http:','https:'].includes(new URL(p.url).protocol)||p.command!==undefined||p.args!==undefined||p.env!==undefined))throw new Error('HTTP MCP 需要有效服务地址')
    if(p.transport==='stdio' && (!text(p.command)||p.url!==undefined||p.headers!==undefined))throw new Error('stdio MCP 需要有效命令')
    if(p.args!==undefined&&(!Array.isArray(p.args)||p.args.some(v=>typeof v!=='string')))throw new Error('无效 MCP 参数')
    for(const key of ['env','headers'])if(p[key]!==undefined&&(!record(p[key])||Object.entries(p[key]).some(([k,v])=>!text(k)||typeof v!=='string')))throw new Error('无效 MCP 环境变量或请求头')
    validateMcpPayload(p as unknown as Extract<ConfigurationDefinition['payload'], { kind: 'mcp' }>)
  } else throw new Error('未知资源格式')
  return value as unknown as ConfigurationDefinition
}
export function checkedStoredDefinition(value: unknown): StoredConfigurationDefinition {
  if (!record(value) || !record(value.payload) || value.payload.kind !== 'skill') return checkedDefinition(value) as StoredConfigurationDefinition
  const p = value.payload
  if (Object.keys(p).sort().join(',') !== 'contentDigest,directory,kind,manifest' || !text(p.directory) || !isAbsolute(p.directory) || !text(p.manifest) || !isAbsolute(p.manifest) || typeof p.contentDigest !== 'string' || !/^[a-f0-9]{64}$/.test(p.contentDigest)) throw new Error('Skill 资源需要目录、内容摘要和文件清单')
  checkedDefinition({ ...value, payload: { kind: 'skill', directory: p.directory, content: '' } })
  return value as unknown as StoredConfigurationDefinition
}
export function checkedApplication(value: unknown): ConfigurationApplication {
  if(!record(value)||Object.keys(value).some(key=>!['resourceId','target','category','nativeId','appliedRevision','created','contentDigest','mcpTargetIdentity','mcpBinding','mcpInstallationId'].includes(key))||!categories.includes(String(value.category))||![value.resourceId,value.target,value.nativeId,value.appliedRevision].every(text)||value.created!==undefined&&value.created!==true||value.contentDigest!==undefined&&(value.category!=='mcp'||typeof value.contentDigest!=='string'||!/^[a-f0-9]{64}$/.test(value.contentDigest)))throw new Error('无效的应用关系')
  if (value.mcpBinding !== undefined) {
    if (value.category !== 'mcp') throw new Error('无效 MCP 接管记录')
    checkMcpBinding(value.mcpBinding)
  }
  if (value.mcpInstallationId !== undefined && (!value.mcpBinding || !text(value.mcpInstallationId) || !programUuid.test(value.mcpInstallationId) || !value.contentDigest)) throw new Error('无效 MCP 安装绑定')
  if (value.mcpTargetIdentity !== undefined) { if (value.category !== 'mcp' || !value.contentDigest) throw new Error('MCP 身份缺少内容摘要'); checkedMcpTargetIdentity(value.mcpTargetIdentity) }
  if (value.target === USER_SHARED_SKILLS_TARGET) {
    if (value.category !== 'skill') throw new Error('共享 Skill 目标不能登记其他类别')
    parseSharedSkillAddress(value.nativeId as string)
  }
  return value as unknown as ConfigurationApplication
}

export function validateConfigurationCatalog(data: unknown, version: 1 | 2 | 3 | 4): void {
  if (!record(data) || data.version !== version || !Array.isArray(data.resources) || !Array.isArray(data.applications)) throw new Error('资源目录损坏')
  if (Object.keys(data).some(key => !['version', 'resources', 'applications', 'mcpInstallations'].includes(key))) throw new Error('资源目录包含未知字段')
  if (data.resources.length > 500) throw new Error('资源数量超过限制')
  if (data.applications.length > 4000) throw new Error('资源应用数量超过限制')
  const installations = data.mcpInstallations === undefined ? [] : data.mcpInstallations
  if (version < 3 && data.mcpInstallations !== undefined) throw new Error('旧库包含未知安装索引')
  checkInstallations(installations)
  const originals = new Set<string>(), runs = new Set<string>(), owners = new Set<string>()
  const ids = new Set<string>()
  for (const r of data.resources) {
    if (!record(r) || !text(r.id) || ids.has(r.id)) throw new Error('资源标识损坏')
    ids.add(r.id)
    const definition = Object.fromEntries(Object.entries(r).filter(([key]) => !['id', 'revision', 'provenance', 'mcpProgram'].includes(key)))
    if (record(r.payload) && r.payload.kind === 'mcp' && r.payload.distribution !== undefined) {
      if (version < 3) throw new Error('旧库包含未发布的 MCP 分发数据，请核对原始数据')
      if (record(r.payload.distribution) && r.payload.distribution.type === 'bundle' && !r.mcpProgram) throw new Error('MCP 程序缺少独立原件')
    }
    if (r.mcpProgram !== undefined) {
      const resource = r as unknown as SharedConfigurationResource
      const program = resource.mcpProgram!
      checkProgram(program)
      const hash = bundleDigest(resource)
      const installed = installations.find(row => row.id === program.installationId)
      if (version < 3 || originals.has(program.originalId) || runs.has(program.installationId)
        || installed && (installed.resourceId !== resource.id || installed.generation !== program.generation || installed.digest !== hash)) throw new Error('MCP 原件或安装归属冲突')
      originals.add(program.originalId); runs.add(program.installationId)
    }
    if (version === 1) checkedDefinition(definition)
    else checkedStoredDefinition(definition)
    if (r.provenance !== undefined) checkedConfigurationAddress(r.provenance, '资源来源档案损坏')
    if (r.revision !== digest(definition)) throw new Error('资源版本损坏')
  }
  const bindings = new Set<string>()
  for (const a of data.applications) {
    const v = checkedApplication(a), physical = v.target === USER_SHARED_SKILLS_TARGET && !!parseSharedSkillAddress(v.nativeId)
    if (v.contentDigest && !v.mcpInstallationId) throw new Error('MCP 应用缺少安装身份')
    if (v.mcpBinding) {
      if (version < 3 || owners.has(v.mcpBinding.id)) throw new Error('MCP 绑定身份冲突')
      owners.add(v.mcpBinding.id)
    }
    if (v.mcpInstallationId && !installations.some(row => row.id === v.mcpInstallationId && row.resourceId === v.resourceId && row.digest === v.contentDigest && !row.deleting)) throw new Error('MCP 应用缺少匹配的运行安装')
    const key = v.mcpBinding ? JSON.stringify(['mcp', v.mcpBinding.entry]) : JSON.stringify([v.target, v.category, v.nativeId, v.category === 'skill' && !physical ? v.resourceId : ''])
    if (bindings.has(key) || !data.resources.some(r => r.id === v.resourceId && r.category === v.category)) throw new Error('资源应用关系损坏')
    bindings.add(key)
  }
}
export async function withConfigurationUpgradeLocks<T>(root: string, manager: string, work: (assertHeld: () => void) => Promise<T>, recheck?: () => Promise<void>): Promise<T> {
  const paths = [join(root, 'migration.lock'), join(manager, 'configuration-resources.lock'), join(root, 'configuration-resources.lock')]
  const deadline = Date.now() + 8_000
  const waited = Symbol()
  let busyPath: string
  async function enter(index: number, held: () => void): Promise<T | typeof waited> {
    if (index === paths.length) return work(held)
    const path = paths[index]!
    const lock = recheck ? await tryAcquireFileLock(path) : await acquireFileLock(path, { waitMs: 8_000 })
    if (!lock) {
      busyPath = path
      return waited
    }
    try { return await enter(index + 1, () => { held(); lock.assertHeld() }) }
    finally { await lock() }
  }
  for (;;) {
    const result = await enter(0, () => {})
    if (result !== waited) return result
    const remaining = deadline - Date.now()
    if (remaining < 1) throw new Error('等待资源库写入超时，请重新核对后重试')
    const release = await acquireFileLock(busyPath!, { waitMs: remaining })
    await release()
    await recheck!()
  }
}

export function configurationResourceStore(dataDir: string) {
  const programs = { dataDir, windowsSystemRoot }
  const file=join(dataDir,'configuration-resources.json')
  const content = mcpContentStore(dataDir, acquireFileLock)
  async function snapshot(): Promise<{ version: 2 | 3 | 4; catalog: ConfigurationCatalog }> {
    let size:number
    try{size=(await lstat(file)).size}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return {version:3,catalog:{resources:[],applications:[],revision:null}};throw e}
    if(size>4*1024*1024)throw pluginStateError('资源目录超过大小限制')
    const raw=await readFile(file,'utf8')
    try{
      if(Buffer.byteLength(raw)>4*1024*1024)throw new Error('资源目录超过大小限制')
      let data:unknown
      try{data=JSON.parse(raw)}catch(error){throw new Error(`资源目录损坏：${error instanceof Error ? error.message : String(error)}`)}
      if(record(data)&&data.version===1){validateConfigurationCatalog(data,1);throw new UnsupportedConfigurationCatalog(file)}
      if(!record(data))throw new Error('资源目录损坏')
      const version = data.version
      if (version !== 2 && version !== 3 && version !== 4) throw new Error('资源库版本无法识别，请升级配套组件后重试。' + file)
      validateConfigurationCatalog(data, version)
      const business = { version, resources: data.resources as SharedConfigurationResource[], applications: data.applications as ConfigurationApplication[] }
      return { version, catalog: { resources: business.resources, applications: business.applications, revision: digest(business),
        ...(data.mcpInstallations !== undefined ? { mcpInstallations: data.mcpInstallations as NonNullable<ConfigurationCatalog['mcpInstallations']> } : {}) } }
    }catch(error){
      if(error instanceof UnsupportedConfigurationCatalog)throw error
      throw pluginStateError(error instanceof Error ? error.message : String(error))
    }
  }
  async function writableSnapshot() {
    const { version, catalog } = await snapshot()
    if (version === 2) throw new UnsupportedConfigurationCatalog(file)
    return { version, catalog }
  }
  function withSourceSkillIds(catalog: ConfigurationCatalog): ConfigurationCatalog {
    const ids = catalog.resources.filter(resource => isSourceSkill(dataDir, resource)).map(resource => resource.id)
    return ids.length ? { ...catalog, sourceSkillIds: ids } : catalog
  }
  async function read(writing = false) {
    const { catalog } = writing ? await writableSnapshot() : await snapshot()
    return withSourceSkillIds(catalog)
  }
  function replacedByMcpWrites(writes: Pick<ConfigurationApplication, 'resourceId' | 'target' | 'nativeId' | 'mcpBinding'>[]) {
    const legacyKey = (row: Pick<ConfigurationApplication, 'resourceId' | 'target' | 'nativeId'>) => JSON.stringify([row.resourceId, row.target, row.nativeId])
    const entries = new Set(writes.map(row => row.mcpBinding!.entry))
    const legacy = new Set(writes.map(legacyKey))
    return (row: ConfigurationApplication) => row.category === 'mcp' && (row.mcpBinding ? entries.has(row.mcpBinding.entry) : legacy.has(legacyKey(row)))
  }
  function checkReservedCapacity(current: ConfigurationCatalog, pins: McpContentPin[], version: 3 | 4) {
    const pending = pins.flatMap(pin => {
      const app = pin.application
      if (pin.version === 3 && pin.action === 'remove' || !app?.binding || current.applications.some(row => row.mcpBinding?.generation === app.binding!.generation)) return []
      return [{ category: 'mcp', target: pin.target, nativeId: pin.nativeId, resourceId: app.resourceId,
        appliedRevision: app.resourceRevision, mcpBinding: app.binding, created: true,
        ...(app.installationId ? { contentDigest: pin.digest, mcpInstallationId: app.installationId, mcpTargetIdentity: pin.targetIdentity } : {}) }]
    })
    const replaced = replacedByMcpWrites(pending)
    const retained = current.applications.filter(row => !replaced(row))
    if (retained.length + pending.length > 4000) throw new Error('资源应用数量超过限制，包含待完成的 MCP 应用')
    const candidate = { version, resources: current.resources, applications: [...retained, ...pending], mcpInstallations: current.mcpInstallations }
    if (Buffer.byteLength(JSON.stringify(candidate)) > 4 * 1024 * 1024) throw new Error('资源目录空间不足，需保留 MCP 应用登记空间')
  }
  type RemovalCheck = (current: ConfigurationCatalog) => void
  function checkRemoval(id: string, revision: string): RemovalCheck {
    return current => {
      if (mcpRemovalRevision(current, id) !== revision) throw new Error('MCP 或关联已变化，请重新预览')
    }
  }
  async function acquireCatalogLock(recheck?: () => Promise<void>) {
    const path = join(dataDir, 'configuration-resources.lock')
    if (!recheck) return acquireFileLock(path, { waitMs: 8_000 })
    const deadline = Date.now() + 8_000
    for (;;) {
      const lock = await tryAcquireFileLock(path)
      if (lock) return lock
      const remaining = deadline - Date.now()
      if (remaining < 1) throw new Error('等待资源库写入超时，请重新核对后重试')
      const release = await acquireFileLock(path, { waitMs: remaining })
      await release()
      await recheck()
    }
  }
  async function update(expected: string | null | RemovalCheck, change: (current: ConfigurationCatalog) => void | Promise<void>, rollback?: () => Promise<void>, permit?: SkillCatalogCommit, recheck?: () => Promise<void>) {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const release = permit ? undefined : await acquireCatalogLock(recheck)
    const staged = file + '.part-' + randomUUID()
    let committed: ConfigurationCatalog | undefined, result: ConfigurationCatalog | undefined, failure: unknown
    let candidate: ConfigurationCatalog | undefined, uncertain = false
    let failed = false
    const captureFailure = (error: unknown) => { failure = failed ? new AggregateError([failure, error], '资源目录提交及清理未全部完成') : error; failed = true }
    try {
      permit?.assertHeld()
      const { version: originalVersion, catalog: current } = await writableSnapshot()
      const version = permit ? 4 : originalVersion
      const before = JSON.stringify(current.mcpInstallations)
      if (typeof expected === 'function') {
        expected(current)
        expected = current.revision
      } else if (current.revision !== expected) throw new ConfigurationRevisionConflict()
      await change(current)
      const business = { version, resources: current.resources, applications: current.applications }
      const data = { ...business, mcpInstallations: current.mcpInstallations }, raw = JSON.stringify(data)
      if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw new Error('资源目录超过大小限制')
      validateConfigurationCatalog(JSON.parse(raw), data.version)
      if (current.resources.some(row => row.category === 'mcp')) checkReservedCapacity(current, await content.readReservationSnapshot(), version)
      if (digest(business) === current.revision && before === JSON.stringify(current.mcpInstallations)) result = withSourceSkillIds(current)
      else {
        await writeFile(staged, raw, { flag: 'wx', mode: 0o600, flush: true })
        await permit?.beforeReplace()
        permit?.assertHeld()
        candidate = { ...current, revision: digest(business) }
        await rename(staged, file)
        committed = candidate
        result = await read()
      }
    } catch (error) { captureFailure(error) }
    if (failed && !committed && candidate) {
      try {
        const actual = await read()
        if (actual.revision === candidate.revision && JSON.stringify(actual.mcpInstallations) === JSON.stringify(candidate.mcpInstallations)) committed = actual
        else if (actual.revision !== expected) uncertain = true
      } catch (error) { uncertain = true; captureFailure(error) }
    }
    if (failed && !committed && !uncertain && rollback) {
      try { await rollback() } catch (error) { captureFailure(error) }
    }
    for (const close of [() => rm(staged, { force: true }), ...(release ? [release] : [])]) {
      try { await close() } catch (error) { captureFailure(error) }
    }
    if (failed) {
      if (committed) throw new ConfigurationCommitError(withSourceSkillIds(committed), failure)
      if (uncertain) throw new ConfigurationCommitUncertainError(failure)
      throw failure
    }
    return result!
  }
  const bindSharedSkill = (value: unknown, expected: string) => {
    const application = checkedApplication(value)
    const address = application.target === USER_SHARED_SKILLS_TARGET && application.category === 'skill' ? parseSharedSkillAddress(application.nativeId) : undefined
    if (!address) throw new Error('共享安装登记需要含物理根的地址')
    return update(expected, current => {
      if (!current.resources.some(resource => resource.id === application.resourceId && resource.category === 'skill' && resource.name === address.name && resource.revision === application.appliedRevision)) throw new Error('资源版本或共享 Skill 地址已变化，请重新应用')
      const replaced = current.applications.filter(row => row.target === application.target && row.category === 'skill' && row.nativeId === application.nativeId)
      current.applications = current.applications.filter(row => !replaced.includes(row))
      current.applications.push({ ...application, ...(application.created || replaced.some(row => row.created) ? { created: true as const } : {}) })
    })
  }
  async function stageInstallation(current: ConfigurationCatalog, card: SharedConfigurationResource, pins: McpContentPin[], version: 3 | 4) {
    const { installationId: id, generation } = card.mcpProgram!
    const installation = { id, identity: '0'.repeat(129), resourceId: card.id, generation, name: card.name, digest: bundleDigest(card) }
    checkReservedCapacity({ ...current, mcpInstallations: [...current.mcpInstallations ?? [], installation] }, pins, version)
    const files = await content.readOriginal(card)
    installation.identity = await stageProgram(programs, 'runs', card, files, current)
    return installation
  }
  async function checkMcpRuntime(localId: string, expectedInstallationId: string) {
    const current = await read()
    const card = current.resources.find(item => item.id === localId)
    const installation = current.mcpInstallations?.find(item => item.id === expectedInstallationId)
    if (!installation || card?.mcpProgram?.installationId !== expectedInstallationId) throw new ConfigurationRevisionConflict()
    return checkRuntime(dataDir, card, installation)
  }
  async function prepareMcpInstallation(resource: SharedConfigurationResource) {
    return content.withCatalogMutation(async guard => {
      const { version, catalog: current } = await writableSnapshot()
      const card = current.resources.find(row => row.id === resource.id)
      if (!card?.mcpProgram || resource.revision !== card.revision || resource.mcpProgram?.installationId !== card.mcpProgram.installationId) throw new Error('MCP 原件或安装计划已经变化，请重新确认')
      const id = card.mcpProgram.installationId
      const existing = current.mcpInstallations?.find(row => row.id === id)
      if (existing) {
        await verifyRuntime(dataDir, card, existing)
        return existing
      }
      const installation = await stageInstallation(current, card, await guard.pins(), version)
      const saved = await update(current.revision, async state => {
        await verifyRuntime(dataDir, card, installation)
        if (!state.resources.some(row => row.id === card.id && row.mcpProgram?.installationId === id)) throw new ConfigurationRevisionConflict()
        state.mcpInstallations = [...state.mcpInstallations ?? [], installation]
      }, () => deleteProgram(programs, 'runs', id, installation.identity, installation.digest))
      try { await finishPromotion(dataDir, 'runs', id) } catch (error) { throw new ConfigurationCommitError(saved, error) }
      return installation
    })
  }
  async function reserveMcpRemoval(link: ConfigurationApplication, application: McpApplicationPin) {
    return content.withCatalogMutation(async guard => {
      const release = await acquireFileLock(join(dataDir, 'configuration-resources.lock'), { waitMs: 8_000 })
      try {
        const current = await read(true)
        if (!link.mcpBinding || link.category !== 'mcp' || !current.applications.some(row => JSON.stringify(row) === JSON.stringify(link))
          || application.resourceId !== link.resourceId || application.resourceRevision !== link.appliedRevision
          || application.installationId !== link.mcpInstallationId || application.previousBinding?.generation !== link.mcpBinding.generation
          || application.binding.entry !== link.mcpBinding.entry || application.binding.id !== link.mcpBinding.id) throw new ConfigurationRevisionConflict()
        if ((await guard.pins()).some(pin => pin.application.binding.entry === application.binding.entry)) throw new Error('此 MCP 连接已有未完成的操作')
        return await guard.reserve(link.contentDigest ?? link.appliedRevision, link.target, link.nativeId, application, link.mcpTargetIdentity, true)
      } finally { await release() }
    })
  }
  async function reserveMcpApplication(resource: SharedConfigurationResource, target: string, nativeId: string, application: McpApplicationPin, targetIdentity?: McpTargetIdentity) {
    return content.withCatalogMutation(async guard => {
      const release = await acquireFileLock(join(dataDir, 'configuration-resources.lock'), { waitMs: 8_000 })
      try {
        const { version, catalog: current } = await writableSnapshot()
        const card = current.resources.find(row => row.id === resource.id)
        const run = current.mcpInstallations?.find(item => item.id === application.installationId)
        if (!card || card.category !== 'mcp' || card.mcpProgram?.installationId !== application.installationId || !application.binding || resource.revision !== card.revision || application.resourceId !== card.id || application.resourceRevision !== card.revision) throw new ConfigurationRevisionConflict()
        if (card.mcpProgram && !run) throw new ConfigurationRevisionConflict()
        if (run) await verifyRuntime(dataDir, card, run)
        const reservedDigest = run ? run.digest : card.revision
        const previous = current.applications.find(row => row.mcpBinding?.entry === application.binding!.entry)?.mcpBinding
        if (previous?.generation !== application.previousBinding?.generation || previous?.id !== application.previousBinding?.id) throw new Error('原绑定已变化，请重新预览')
        const pins = await guard.pins()
        if (pins.some(pin => pin.application?.binding?.entry === application.binding!.entry)) throw new Error('此 MCP 连接已有待核对的操作')
        checkReservedCapacity(current, [...pins, { version: 2, id: '', digest: reservedDigest, createdAt: '', nativeId, target, application, targetIdentity }], version)
        return await guard.reserve(reservedDigest, target, nativeId, application, targetIdentity)
      } finally { await release() }
    })
  }
  async function reinstallMcpProgram(localId: string, expectedRevision: string, expectedInstallationId: string) {
    const snapshot = await read(true)
    const card = snapshot.resources.find(row => row.id === localId)
    if (!card?.mcpProgram || card.mcpProgram.installationId !== expectedInstallationId || expectedRevision !== snapshot.revision) throw new ConfigurationRevisionConflict()
    const replacement = { ...card, mcpProgram: { ...card.mcpProgram, installationId: randomUUID() } }
    return content.withCatalogMutation(async guard => {
      const pins = await guard.pins()
      if (pins.some(pin => pin.application?.resourceId === localId)) throw new Error('原安装仍有待核对操作')
      const { version, catalog: current } = await writableSnapshot()
      if (current.revision !== expectedRevision) throw new ConfigurationRevisionConflict()
      const installation = await stageInstallation(current, replacement, pins, version)
      const saved = await update(expectedRevision, async current => {
        await verifyRuntime(dataDir, replacement, installation)
        const old = current.mcpInstallations?.find(row => row.id === expectedInstallationId)
        if (!old || old.deleting || old.resourceId !== localId) throw new Error('原安装不存在或清理未完成，请先核对')
        current.resources[current.resources.findIndex(row => row.id === localId)] = replacement
        current.mcpInstallations!.push(installation)
      }, () => deleteProgram(programs, 'runs', installation.id, installation.identity, installation.digest))
      try { await finishPromotion(dataDir, 'runs', installation.id) } catch (error) { throw new ConfigurationCommitError(saved, error) }
      return saved
    })
  }
  async function listMcpInstallations() {
    const current = await read()
    if (!current.mcpInstallations?.length) return []
    return mcpInstallationViews(current, await content.snapshot())
  }
  async function mcpInstallationViews(current: ConfigurationCatalog, { pins, maintenance }: Awaited<ReturnType<typeof content.snapshot>>) {
    return Promise.all((current.mcpInstallations ?? []).map(async item => {
      const row = maintenanceRow(dataDir, item, current, pins)
      if (item.deleting) {
        try {
          const state = await deletionState(dataDir, item)
          if (state === 'original') row.directory = join(installationSlot(dataDir, item.id), 'files')
          if (state === 'gone') row.reason = '程序文件已移除，待更新记录'
        } catch (error) {
          return { ...row, blocked: true, reason: error instanceof Error ? error.message : String(error) }
        }
      }
      return maintenance.length ? { ...row, blocked: true, reason: maintenance.join('；') } : row
    }))
  }
  function checkInstallation(id: string, key: string, pins: McpContentPin[]): RemovalCheck {
    return current => {
      const row = current.mcpInstallations?.find(entry => entry.id === id)
      if (!row) throw new Error('安装不存在')
      const view = maintenanceRow(dataDir, row, current, pins)
      if (view.blocked || view.expectedKey !== key) throw new Error('程序仍在使用或清理范围已变化，请重新核对')
    }
  }
  async function reconcileDeletion(item: McpInstallation, pins: McpContentPin[]) {
    const expected = { ...item, deleting: true as const }
    await update(checkInstallation(item.id, installationKey(expected), pins), async current => {
      const state = await deletionState(dataDir, expected)
      if (state === 'original') {
        delete current.mcpInstallations!.find(entry => entry.id === item.id)!.deleting
        return
      }
      const card = current.resources.find(entry => entry.mcpProgram?.installationId === item.id)
      if (card?.mcpProgram) card.mcpProgram.installationId = randomUUID()
      if (state === 'gone') current.mcpInstallations = current.mcpInstallations?.filter(row => row.id !== item.id)
    })
  }
  async function cleanupMcpInstallation(id: string, expectedKey: string) {
    await content.withCatalogMutation(async guard => {
      const pins = await guard.pins()
      const snapshot = await read(true)
      const item = snapshot.mcpInstallations?.find(row => row.id === id)
      if (!item) throw new Error('安装已经变化，请重新确认')
      checkCleanupEnvironment(programs)
      await update(checkInstallation(id, expectedKey, pins), current => {
        current.mcpInstallations!.find(entry => entry.id === id)!.deleting = true
      })
      try {
        await deleteProgram(programs, 'runs', id, item.identity, item.digest)
      } finally {
        await reconcileDeletion(item, pins)
      }
    })
  }
  async function saveResource(value:unknown,expected:string|null,id?:string,provenance?:{target:string;nativeId:string},options?:{
    create?: true; mcpFiles?: McpContentFile[]; originalId?: string; repair?: true
    nativeSkill?: { files: SkillFileEvidence[]; verify(): Promise<void>; recheck?: () => Promise<void> }
    managedSkill?: { digest: string; permit?: SkillCatalogCommit }
  }) {
    const input = checkedDefinition(value)
    if (provenance !== undefined) checkedConfigurationAddress(provenance, '无效资源来源档案')
    if (id !== undefined && provenance !== undefined) throw new Error('来源档案仅在创建资源时写入')
    const resourceId = id ?? randomUUID()
    let createdManifest: string | undefined, previous: SharedConfigurationResource | undefined
    const bundle = input.payload.kind === 'mcp' && input.payload.distribution?.type === 'bundle' ? input.payload.distribution : undefined
    let staged: SharedConfigurationResource | undefined
    if (options?.repair && (!id || !bundle || !options.mcpFiles)) throw new Error('修复需要当前卡片与确切原件')
    if (bundle && options?.mcpFiles) {
      const snapshot = await read(true)
      if (snapshot.revision !== expected) throw new ConfigurationRevisionConflict()
      const old = snapshot.resources.find(row => row.id === resourceId)
      if (!old && snapshot.resources.length >= 500) throw new Error('资源数量超过限制')
      const same = old?.payload.kind === 'mcp' && old.payload.distribution?.type === 'bundle' && old.payload.distribution.digest === bundle.digest
      if (options.repair && (!old || !same || digest(input) !== old.revision)) throw new Error('修复内容与当前程序或定义不符')
      if (input.payload.kind !== 'mcp') throw new Error('缺少程序定义')
      const previousProgram = same ? old.mcpProgram : undefined
      const originalId = options.originalId ?? randomUUID()
      if (!programUuid.test(originalId) || snapshot.resources.some(item => item.mcpProgram?.originalId === originalId)) throw new Error('原件标识无效或已使用')
      const mcpProgram = { generation: previousProgram?.generation ?? randomUUID(), originalId, installationId: previousProgram?.installationId ?? randomUUID() }
      staged = { ...input, payload: input.payload, id:resourceId, revision:digest(input), mcpProgram }
      await mkdir(dataDir, { recursive: true, mode: 0o700 })
      await stageProgram(programs, 'originals', staged, options.mcpFiles, snapshot)
    }
    const commit = () => update(expected, async current => {
        if (current.resources.length >= 500 && (!id || options?.create)) throw new Error('资源数量超过限制')
        previous = id === undefined ? undefined : current.resources.find(resource => resource.id === id)
        if (previous?.category === 'mcp' && (await content.readReservationSnapshot()).some(pin => pin.application?.resourceId === previous!.id)) throw new Error('MCP 正在应用或等待核对，不能更换原件')
        if (options?.create && (!id || previous)) throw new Error('创建标识已使用，未重复写入')
        if (id !== undefined && !previous && !options?.create) throw new Error('资源已不存在')
        if (previous && (previous.category !== input.category || previous.payload.kind !== input.payload.kind || previous.toolType !== input.toolType)) throw new Error('不能修改资源类别')
        const managed = options?.managedSkill
        if (managed && (input.payload.kind !== 'skill' || options?.nativeSkill || previous && isSourceSkill(dataDir, previous))) throw new Error('受管副本不能覆盖外部 Skill 来源')
        const prepared = await prepareStoredSkill(dataDir, input, resourceId, previous, options?.nativeSkill?.files,
          managed && { digest: managed.digest, extended: !!managed.permit })
        createdManifest = prepared.createdManifest
        const definition = prepared.definition
        const resource: SharedConfigurationResource = { ...definition, id: resourceId, revision: digest(definition), ...(previous?.provenance ? { provenance: previous.provenance } : provenance ? { provenance } : {}) }
        if (bundle) {
          if (staged) resource.mcpProgram = staged.mcpProgram
          else if (previous?.mcpProgram && bundleDigest(previous) === bundle.digest) resource.mcpProgram = previous.mcpProgram
          else throw new Error('创建或更换 MCP 程序需要已核实的原件')
        }
        if (previous?.mcpProgram && !resource.mcpProgram) await prepareOriginalRemoval(programs, previous)
        if (previous) current.resources[current.resources.indexOf(previous)] = resource
        else current.resources.push(resource)
        await options?.nativeSkill?.verify()
      }, async () => {
        if (createdManifest) await rm(createdManifest)
        if (staged) await discardOriginal(programs, staged)
      }, options?.managedSkill?.permit, options?.nativeSkill?.recheck)
    const saved = await commit()
    if (previous?.mcpProgram && previous.mcpProgram.originalId !== saved.resources.find(row => row.id === resourceId)?.mcpProgram?.originalId) {
      try { await discardOriginal(programs, previous) } catch (error) { throw new ConfigurationCommitError(saved, error) }
    }
    if (staged?.mcpProgram) {
      try { await finishPromotion(dataDir, 'originals', staged.mcpProgram.originalId) } catch (error) { throw new ConfigurationCommitError(saved, error) }
    }
    const savedPayload = saved.resources.find(resource => resource.id === resourceId)!.payload
    if (previous?.payload.kind === 'skill' && (savedPayload.kind !== 'skill' || previous.payload.manifest !== savedPayload.manifest)) {
      try { await removeSourceSkillManifest(dataDir, previous) } catch (error) { throw new ConfigurationCommitError(saved, error) }
    }
    return saved

  }
  async function saveSkillSource(check: SkillSourceCheck, expected: string | null, permit: SkillCatalogCommit, verify: () => Promise<void>, action: SkillSourceWrite) {
    let created: SharedConfigurationResource | undefined, previous: SharedConfigurationResource | undefined
    const saved = await update(expected, async current => {
      if (action.kind === 'add' && current.resources.length >= 500) throw new Error('资源数量超过限制')
      if (action.kind !== 'add') {
        previous = current.resources.find(row => row.id === action.id)
        if (!previous || previous.revision !== action.revision || previous.payload.kind !== 'skill') throw new ConfigurationRevisionConflict()
        const baseline = await storedSourceSkill(dataDir, previous)
        if (!baseline || previous.name !== check.name) throw new Error('来源类型或 Skill 名称不一致，未更改资源')
        const { entryRoot, realRoot, origin } = check.snapshot
        if (action.kind === 'update') {
          if (!sameSkillLocation(await storedSkillRoot(previous.payload.directory), realRoot) ||
              !sameSkillLocation(baseline.snapshot?.entryRoot ?? previous.payload.directory, entryRoot) ||
              baseline.snapshot && (!isDeepStrictEqual(baseline.snapshot.origin, origin) || !isDeepStrictEqual(baseline.snapshot.rootLinks, check.snapshot.rootLinks))) throw new Error('来源目录已改变，请重新指定来源')
        } else {
          await assertSkillRelocation(baseline.snapshot, previous.payload.directory, action.position)
        }
      }
      for (const row of current.resources) {
        if (row !== previous && row.payload.kind === 'skill' && sameSkillLocation(await storedSkillRoot(row.payload.directory), check.snapshot.realRoot)) throw new ConfigurationRevisionConflict()
      }
      const id = previous?.id ?? randomUUID()
      const definition = await prepareSourceSkill(dataDir, id, check)
      const provenance = action.kind === 'add' ? action.provenance : action.kind === 'update' ? previous?.provenance : undefined
      created = { ...definition, id, revision: digest(definition), ...(provenance ? { provenance } : {}) }
      if (previous) current.resources[current.resources.indexOf(previous)] = created
      else current.resources.push(created)
    }, async () => {
      if (created) await removeSourceSkillManifest(dataDir, created)
    }, {
      assertHeld: permit.assertHeld,
      async beforeReplace() {
        await permit.beforeReplace()
        await verify()
        if (previous) {
          const baseline = await storedSourceSkill(dataDir, previous)
          if (action.kind === 'relocate' && previous.payload.kind === 'skill') await assertSkillRelocation(baseline?.snapshot, previous.payload.directory, action.position)
        }
        await checkedSourceSkillManifest(dataDir, created!)
      },
    })
    if (previous) {
      try { await removeSourceSkillManifest(dataDir, previous) } catch (error) { throw new ConfigurationCommitError(saved, error) }
    }
    return saved
  }
  function saveNativeSkill(definition: ConfigurationDefinition, expected: string | null, files: SkillFileEvidence[], verify: () => Promise<void>, id?: string, provenance?: SharedConfigurationResource['provenance'], recheck?: () => Promise<void>) {
    if (definition.payload.kind !== 'skill') throw new Error('无效的原生 Skill 请求')
    return saveResource(definition, expected, id, provenance, { nativeSkill: { files, verify, recheck } })
  }
  return {read: () => read(), saveNativeSkill, saveSkillSource, bindSharedSkill, reinstallMcpProgram, checkMcpRuntime, prepareMcpInstallation, reserveMcpApplication, reserveMcpRemoval, mcpInstallationViews, listMcpInstallations, cleanupMcpInstallation,
    async recoverProgramWrites() {
      try { await lstat(join(dataDir, 'mcp-programs')) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
      return content.withCatalogMutation(async guard => {
        const snapshot = await read(true)
        const issues = await recoverProgramWrites(programs, snapshot, guard.pins)
        const pending = snapshot.mcpInstallations?.filter(item => item.deleting) ?? []
        if (pending.length) {
          const pins = await guard.pins()
          for (const item of pending) {
            try { await reconcileDeletion(item, pins) }
            catch (error) { issues.push('无法核实上次删除的程序文件。' + String(error)) }
          }
        }
        return issues
      })
    },
    async mcpInstallationDates() { return installationDates(dataDir, (await read()).mcpInstallations ?? []) },
    save(...args: Parameters<typeof saveResource>) {
      const save = () => saveResource(...args)
      return args[4]?.mcpFiles || (record(args[0]) && args[0].category === 'mcp') ? content.withCatalogMutation(save) : save()
    },
    bind(value: unknown, expected: string) {
    const application = checkedApplication(value)
    if (application.target === USER_SHARED_SKILLS_TARGET && parseSharedSkillAddress(application.nativeId)) return bindSharedSkill(application, expected)
    const commit = (guard?: Parameters<Parameters<ReturnType<typeof mcpContentStore>['withCatalogMutation']>[0]>[0]) => update(expected, async current => {
      const resource = current.resources.find(resource => resource.id === application.resourceId && resource.category === application.category && resource.revision === application.appliedRevision)
      if (!resource) throw new Error('资源版本已变化，请重新应用')
      const contentDigest = resource.payload.kind === 'mcp' && resource.payload.distribution?.type === 'bundle' ? resource.payload.distribution.digest : undefined
      if (application.contentDigest !== undefined && application.contentDigest !== contentDigest) throw new Error('应用内容摘要与本次资源版本不一致')
      if (resource.mcpProgram) {
        if (!application.mcpBinding) throw new Error('MCP 程序绑定需要真实写入端的接管记录')
        const installation = current.mcpInstallations?.find(row => row.id === resource.mcpProgram!.installationId)
        if (!installation || installation.deleting || application.mcpInstallationId && application.mcpInstallationId !== installation.id) throw new Error('MCP 程序安装已变化，请重新核对')
      }
      let mcpTargetIdentity: ConfigurationApplication['mcpTargetIdentity']
      if (application.mcpBinding) {
        const binding = application.mcpBinding
        const pending = (await guard!.pins()).find(pin => (pin.version === 2 || pin.action === 'save' && pin.phase === 'issued') && pin.application?.binding?.generation === binding.generation)
        const reserved = pending?.application
        if (!pending || !reserved?.binding || reserved.binding.id !== binding.id || reserved.binding.entry !== binding.entry
          || reserved.binding.fingerprint !== binding.fingerprint || reserved.installationId !== resource.mcpProgram?.installationId
          || reserved.resourceId !== resource.id || reserved.resourceRevision !== resource.revision
          || pending.digest !== (contentDigest ?? resource.revision) || pending.target !== application.target || pending.nativeId !== application.nativeId) {
          throw new Error('MCP 应用预留已过期或与写入结果不符，不能补登记')
        }
        if (contentDigest) mcpTargetIdentity = pending.targetIdentity
        const prior = current.applications.find(row => row.mcpBinding?.entry === binding.entry)?.mcpBinding
        if (prior?.generation !== reserved.previousBinding?.generation && prior?.generation !== binding.generation) throw new Error('原接管记录已变化，不能补登记')
      }
      const replaced = current.applications.filter(application.mcpBinding ? replacedByMcpWrites([application])
        : row => row.target === application.target && row.category === application.category && row.nativeId === application.nativeId && (application.category !== 'skill' || row.resourceId === application.resourceId))
      if (!application.mcpBinding && replaced.some(row => row.mcpBinding)) throw new Error('不能通过普通登记覆盖 MCP 受管关系')
      const program = resource.mcpProgram ? { mcpInstallationId: resource.mcpProgram.installationId } : {}
      current.applications = current.applications.filter(row => !replaced.includes(row))
      const input = { ...application }; delete input.mcpTargetIdentity
      current.applications.push({ ...input, ...program, ...(contentDigest ? { contentDigest } : {}), ...(mcpTargetIdentity ? { mcpTargetIdentity } : {}), ...(application.created || application.category !== 'mcp' && replaced.some(row => row.created) ? { created: true } : {}) })
    })
    return application.category === 'mcp' ? mcpContentStore(dataDir, acquireFileLock).withCatalogMutation(commit) : commit()
  },unbind(target:string,category:string,nativeId:string,resourceId:string,expected:string,mcpBindingId?:string,removalRevision?:string,receipt?:McpContentPin){
    if(![target,nativeId,resourceId].every(text)||!categories.includes(category))throw new Error('无效应用关系')
    const compare = removalRevision !== undefined && category === 'mcp' ? checkRemoval(resourceId, removalRevision) : expected
    const commit = (guard?: Parameters<Parameters<ReturnType<typeof mcpContentStore>['withCatalogMutation']>[0]>[0]) => update(compare, async current => {
      const removed = current.applications.filter(a => a.target === target && a.category === category && a.nativeId === nativeId && a.resourceId === resourceId && a.mcpBinding?.id === mcpBindingId)
      if (!removed.length && (mcpBindingId || category === 'mcp' && current.applications.some(row => row.resourceId === resourceId && row.mcpBinding && row.target === target && row.nativeId === nativeId))) throw new Error('MCP 绑定身份已变化，请重新核对')
      if (guard && removed.length) {
        const pins = await guard.pins()
        if (receipt && (receipt.version !== 3 || receipt.action !== 'remove' || receipt.phase !== 'issued' || !pins.some(pin => pin.id === receipt.id && JSON.stringify(pin) === JSON.stringify(receipt))
          || removed.length !== 1 || removed[0]!.mcpBinding?.generation !== receipt.application.previousBinding?.generation
          || removed[0]!.mcpBinding?.entry !== receipt.application.binding.entry || receipt.application.resourceId !== resourceId
          || receipt.target !== target || receipt.nativeId !== nativeId || receipt.application.previousBinding?.id !== mcpBindingId)) throw new ConfigurationRevisionConflict()
        if (removed.some(row => pins.some(pin => pin.id !== receipt?.id && (row.mcpBinding
          ? pin.application?.binding?.entry === row.mcpBinding.entry
          : pin.target === row.target && pin.nativeId === row.nativeId && pin.application?.resourceId === row.resourceId)))) {
          throw new Error('MCP 连接的写入结果尚待核对，请先完成核对再取消应用')
        }
      }
      current.applications = current.applications.filter(a => !removed.includes(a))
    })
    return category === 'mcp' ? mcpContentStore(dataDir, acquireFileLock).withCatalogMutation(commit) : commit()
  },async remove(id:string,expected:string|null,removalRevision?:string) {
    const remove = async () => removeResource(id, expected, removalRevision)
    return removalRevision !== undefined || (await read()).resources.some(row => row.id === id && row.category === 'mcp')
      ? content.withCatalogMutation(remove) : remove()
  }}
  async function removeResource(id:string,expected:string|null,removalRevision?:string) {
    if (!text(id)) throw new Error('无效资源标识')
    let previous: SharedConfigurationResource | undefined
    const saved = await update(removalRevision !== undefined ? checkRemoval(id, removalRevision) : expected, async current => {
      if (current.applications.some(a => a.resourceId === id)) throw new Error('资源仍应用于 Agent，请先逐个取消应用')
      previous = current.resources.find(resource => resource.id === id)
      if (!previous) throw new Error('资源不存在')
      if (previous.category === 'mcp' && (await content.readReservationSnapshot()).some(pin => pin.application?.resourceId === id)) throw new Error('MCP 正在应用或等待核对，不能移除')
      if (previous.mcpProgram) await prepareOriginalRemoval(programs, previous)
      await checkedSourceSkillManifest(dataDir, previous)
      current.resources = current.resources.filter(resource => resource.id !== id)
    })
    try {
      if (previous!.mcpProgram) await discardOriginal(programs, previous!)
      await removeSourceSkillManifest(dataDir, previous!)
    } catch (error) { throw new ConfigurationCommitError(saved, error) }
    return saved
  }
}

export async function isAcquiredResource(dataDir: string, id: string): Promise<boolean> {
  if (programUuid.test(id)) {
    try {
      await lstat(join(dataDir, 'mcp-acquisitions', id + '.json'))
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const file = join(dataDir, 'acquired.json')
  try { if ((await lstat(file)).size > 4 * 1024 * 1024) throw new Error('获取记录超过大小限制') } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
  const raw = await readFile(file, 'utf8')
  const value: unknown = JSON.parse(raw)
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  if (!Array.isArray(value) || value.some(item => !record(item) || !uuid.test(String(item.publicationId)) || !uuid.test(String(item.localId)) || !text(item.version) || !text(item.localRevision) || !/^[0-9a-f]{64}$/.test(String(item.sha256)) || !text(item.acquiredAt))) throw new Error('获取记录损坏')
  return value.some(item => item.localId === id)
}

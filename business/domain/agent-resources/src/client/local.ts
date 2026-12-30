// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { UnverifiedOriginal, verifyMcpRemovalDirectory } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { mcpContentStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { acquisitionRecords, publicationRecords, transferOwner, type McpAcquisition } from './mcp-transfer.js'
import type { ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { reclaimUncommittedResourceStages } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { createHash, randomUUID } from 'node:crypto'
import { checkedResourcePageQuery, resourcePage, matchesResourceQuery } from '../shared/pagination.js'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { dump as yamlDump } from 'js-yaml'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { readApplicationVersions, recordApplicationVersion, forgetResourceApplicationVersions } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { ConfigurationCommitError, ConfigurationCommitUncertainError, configurationResourceStore, mcpRemovalRevision } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { initializeConfigurationLibrary, withSkillCatalogCommit } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { digestSkillFiles } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { extendedSkillPaths } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-path'
import { checkedSourceSkillManifest, skillSourcePosition, storedSourceSkill } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { isSourceSkill, resourceApplyEligibility } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { inspectSkillContent, planSkillContentRemoval, removeSkillContent } from './skill-library-content.js'
import { sourceSkillRemoval } from './source-skill-removal.js'
import { prepareSkillCopy, projectPublishPackage, validateNativeCopy } from './package.js'
import { type PublishedResource, type ResourceFile, type ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import { validateModel, modelFormat, normalizeModelValues, patchModelFields } from '@icode-teams/internal-agent-domain/chrys-model'
import { parseChrysConfiguration } from '@icode-teams/internal-agent-domain/chrys-configuration-fields'
import { applicationFreshness, checkedConfigurationTarget, configurationApplicationKey, type ConfigurationDefinition, type LocalApplicationView } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { checkedPackage } from '../shared/validation.js'

import { acquisitionTarget, projectLocalCards, assertAcquisitionTarget, assertRestoreContentTarget, assertUpdateBasis, assertEditRevision, canEditLocalModel, resourceIdentity, publishingPolicy, restoreContentTarget } from './resource-policy.js'
import { copyNameError, type LocalCopyResult, type LocalContentCheck } from '../shared/local-resource-contract.js'
import type { Acquired, Derived, Published, Subscription, AppliedRecord, LocalInventory, LocalResourcePage, UpdateBasis, AcquisitionTarget } from '../shared/local-resource-contract.js'
export type { MarketSource, Subscription } from '../shared/local-resource-contract.js'
const hash = (input: string) => createHash('sha256').update(input).digest('hex')
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export class LocalAcquisitionCommitError extends Error {
  constructor(message: string, readonly localId: string | undefined, options?: ErrorOptions) { super(message, options) }
}
export type SkillWriterCheck = () => Promise<() => void>

export function localResourceLibrary(dataDir: string, checkWriters?: SkillWriterCheck) {
  const root = dataDir
  const catalog = configurationResourceStore(root)
  const saveManagedSkill = async (definition: ConfigurationDefinition, files: ResourceFile[], revision: string | null, id?: string) => {
    const digest = digestSkillFiles(files)
    if (!extendedSkillPaths(files)) return catalog.save(definition, revision, id, undefined, { managedSkill: { digest } })
    if (!checkWriters) throw new Error('新版 Skill 路径需要配套升级资源插件和 Agent 管理')
    return withSkillCatalogCommit(root, await checkWriters(), permit =>
      catalog.save(definition, revision, id, undefined, { managedSkill: { digest, permit } }))
  }
  const mcpContent = mcpContentStore(root, acquireFileLock)
  const incomplete = acquisitionRecords(root)
  const acquisitionsFile = join(root, 'acquired.json')
  const derivedFile = join(root, 'derived.json')
  const publishedFile = join(root, 'published.json')
  const subscriptionsFile = join(root, 'subscriptions.json')
  async function subscriptions(): Promise<Subscription[]> {
    try { if ((await lstat(subscriptionsFile)).size > 4 * 1024 * 1024) throw new Error('订阅记录超过大小限制') } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
    const value: unknown = JSON.parse(await readFile(subscriptionsFile, 'utf8'))
    if (!Array.isArray(value) || value.some(item => !item || item.source !== 'mcp-market' && item.source !== 'skill-market' || !uuid.test(item.localId) || !uuid.test(item.publicationId) || typeof item.remoteId !== 'string' || !item.remoteId || item.remoteId.length > 160 || (item.skillId !== undefined && (typeof item.skillId !== 'string' || !item.skillId || item.skillId.length > 160)) || (item.publisherId !== undefined && (typeof item.publisherId !== 'string' || !item.publisherId || item.publisherId.length > 64)) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(item.remoteVersion) || typeof item.subscribedAt !== 'string')) throw new Error('订阅记录损坏')
    return value as Subscription[]
  }
  async function publishedRecords(): Promise<Published[]> {
    try { if ((await lstat(publishedFile)).size > 4 * 1024 * 1024) throw new Error('发布记录超过大小限制') } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
    const raw = await readFile(publishedFile, 'utf8')
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value) || value.some(item => !item || !uuid.test(item.publicationId) || typeof item.version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(item.version) || !uuid.test(item.localId) || typeof item.localRevision !== 'string' || typeof item.sha256 !== 'string' || typeof item.publishedAt !== 'string')) throw new Error('发布记录损坏')
    return value as Published[]
  }
  async function published(): Promise<Published[]> {
    const records = await publishedRecords()
    const latestByLocal = new Map<string, Published>()
    for (const item of records) {
      const current = latestByLocal.get(item.localId)
      if (!current || Date.parse(item.publishedAt) > Date.parse(current.publishedAt)) latestByLocal.set(item.localId, item)
    }
    return records.filter(item => latestByLocal.get(item.localId) === item)
  }
  async function recordPublished(entry: { publicationId: string; version: string; localId: string }, snapshot?: { resourceRevision: string; sourceKey: string; packageSha256: string }) {
    if (!uuid.test(entry.publicationId) || !uuid.test(entry.localId) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(entry.version)) throw new Error('无效发布记录')
    await mkdir(root, { recursive: true, mode: 0o700 })
    const release = await acquireFileLock(join(root, 'acquired.lock'), { waitMs: 8_000 })
    try {
      const inventory = await lockedInventory(), source = resourceIdentity(inventory, entry.localId)
      if (source.acquired || source.subscription) throw new Error('获取/订阅来源的资源不能以原身份发布；请先另存本地副本')
      if (source.published && source.published.publicationId !== entry.publicationId) throw new Error('该资源已关联其他发布物；请先另存本地副本再发布')
      const policy = publishingPolicy(inventory, entry.localId, entry.publicationId)
      if (!policy.allowed) throw new Error(policy.reason)
      if (snapshot && (source.resource.revision !== snapshot.resourceRevision || source.key !== snapshot.sourceKey || !/^[a-f0-9]{64}$/.test(snapshot.packageSha256))) throw new Error('发布期间本机内容或来源已变化，本机关联未写入')
      const sha256 = snapshot?.packageSha256 ?? hash(JSON.stringify(await (await import('./package.js')).preparePackage(source.resource, root)))
      const records = [...inventory.published.filter(item => item.publicationId !== entry.publicationId), { ...entry, localRevision: snapshot?.resourceRevision ?? source.resource.revision, sha256, publishedAt: new Date().toISOString() }]
      const staged = publishedFile + '.part-' + randomUUID()
      try { await writeFile(staged, JSON.stringify(records), { flag: 'wx', mode: 0o600, flush: true }); await rename(staged, publishedFile) } finally { await rm(staged, { force: true }) }
    } finally { await release() }
  }
  async function saveSubscriptionRecord(entry: Subscription, updatingLocalId?: string) {
    if (updatingLocalId !== undefined && entry.localId !== updatingLocalId) throw new Error('订阅回写与更新对象不符')
    const records = [...(await subscriptions()).filter(item => updatingLocalId !== undefined ? item.localId !== updatingLocalId : !(item.source === entry.source && item.remoteId === entry.remoteId)), entry]
    const staged = subscriptionsFile + '.part-' + randomUUID()
    try { await writeFile(staged, JSON.stringify(records), { flag: 'wx', mode: 0o600, flush: true }); await rename(staged, subscriptionsFile) } finally { await rm(staged, { force: true }) }
  }
  async function recordSubscription(entry: Subscription, updatingLocalId?: string) {
    const release = await acquireFileLock(join(root,'acquired.lock'), { waitMs: 8_000 })
    try { await saveSubscriptionRecord(entry,updatingLocalId) } finally { await release() }
  }
  let recoveryIssues: string[] = []
  async function initialize() {
    const status = await initializeConfigurationLibrary(root)
    if (status.state === 'ready') {
      try { recoveryIssues = await catalog.recoverProgramWrites() }
      catch (error) { recoveryIssues = ['启动时未能核对 MCP 程序写入，请排查后重启。' + String(error)] }
      await retrySourceRemovals()
    }
    return status
  }
  async function acquired(): Promise<Acquired[]> {
    try { if ((await lstat(acquisitionsFile)).size > 4 * 1024 * 1024) throw new Error('获取记录超过大小限制') } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
    const raw = await readFile(acquisitionsFile, 'utf8')
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value) || value.some(item => !item || !uuid.test(item.publicationId) || typeof item.version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(item.version) || !uuid.test(item.localId) || typeof item.localRevision !== 'string' || typeof item.sha256 !== 'string')) throw new Error('获取记录损坏')
    return value as Acquired[]
  }
  async function derived(): Promise<Derived[]> {
    try { if ((await lstat(derivedFile)).size > 4 * 1024 * 1024) throw new Error('来源记录超过大小限制') } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
    const raw = await readFile(derivedFile, 'utf8')
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value) || value.some(item => !item || !uuid.test(item.localId) || !uuid.test(item.publicationId) || typeof item.version !== 'string')) throw new Error('来源记录损坏')
    return value as Derived[]
  }
  const applied = () => readApplicationVersions(root)
  const removals = sourceSkillRemoval(root, { acquired, derived, published: publishedRecords, subscriptions, applied })
  let skillRemovalIssues: string[] = []
  async function retrySourceRemovals() {
    try {
      if (!await removals.hasPending()) { skillRemovalIssues = []; return }
      const release = await acquireFileLock(join(root, 'acquired.lock'), { waitMs: 8_000 })
      try { skillRemovalIssues = await removals.recover(await catalog.read()) }
      finally { await release() }
    } catch (error) { skillRemovalIssues = ['无法核对来源 Skill 移除记录。' + String(error)] }
  }
  const recordApplied = (entry: AppliedRecord) => recordApplicationVersion(root, entry, acquireFileLock, async () => {
    const current = await catalog.read()
    if (current.revision !== entry.appliedRevision || !current.applications.some(link => link.resourceId === entry.localId && link.target === entry.target && link.nativeId === entry.nativeId && link.mcpBinding?.id === entry.mcpBindingId)) throw new Error('应用关系在版本补记前已变化，请重新读取；原生操作不会重放')
  })
  async function readInventory() {
    await retrySourceRemovals()
    return loadInventory(await catalog.read())
  }
  async function lockedInventory() {
    const current = await catalog.read()
    skillRemovalIssues = await removals.recover(current)
    return loadInventory(current)
  }
  async function loadInventory(current: Awaited<ReturnType<typeof catalog.read>>): Promise<LocalInventory> {
    const pending = (await incomplete.list()).filter(item => current.resources.some(resource => resource.id === item.next.localId))
    return { catalog: current, acquired: await acquired(), derived: await derived(), published: await published(), subscriptions: await subscriptions(),
      ...(pending.length ? { incompleteAcquisitions: pending.map(item => ({ localId: item.next.localId, operationId: item.operationId, first: !item.previous })) } : {}) }
  }
  async function capture(expectedTarget?: AcquisitionTarget): Promise<LocalInventory> {
    await mkdir(root, { recursive: true, mode: 0o700 })
    const release = await acquireFileLock(join(root, 'acquired.lock'), { waitMs: 8_000 })
    try { const inventory = await lockedInventory(); if (expectedTarget) assertAcquisitionTarget(inventory, expectedTarget); return inventory } finally { await release() }
  }
  async function list(): Promise<LocalResourcePage> { return inventoryView(await readInventory()) }
  async function inventoryView(value: LocalInventory, selectedIds?: ReadonlySet<string>): Promise<LocalResourcePage> {
    const missing: string[] = []
    const sourceProblems = new Map<string, string>()
    for (const resource of value.catalog.resources) {
      if (selectedIds && !selectedIds.has(resource.id)) continue
      const payload = resource.payload
      const bundled = payload.kind === 'mcp' && payload.distribution?.type === 'bundle'
      if (bundled && !resource.mcpProgram) { missing.push(resource.id); continue }
      const directory = payload.kind === 'skill' ? payload.directory : bundled ? mcpContent.originalDirectory(resource) : undefined
      if (!directory) continue
      try { await lstat(directory) } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT') { missing.push(resource.id); continue }
        if (!isSourceSkill(root, resource)) throw error
        sourceProblems.set(resource.id, '无法访问来源目录' + (code ? '（' + code + '）' : ''))
      }
    }
    const resources = new Map(value.catalog.resources.map(resource => [resource.id, resource]))
    const applicationView: LocalApplicationView = { resources: Object.fromEntries(value.catalog.resources.map(resource => [resource.id, resourceApplyEligibility(root, resource)])), applications: {} }
    for (const link of value.catalog.applications) {
      const resource = resources.get(link.resourceId)
      if (!resource) throw new Error('应用关系对应的资源不存在')
      applicationView.applications[configurationApplicationKey(link)] = applicationFreshness(resource, link)
    }
    const state = { ...value, missing, applied: await applied(), applicationView }
    const contentState = await mcpContent.snapshot()
    const pendingMcpApplications = contentState.pins.map(pin => ({
      pinId: pin.id, expectedKey: mcpContent.retentionKey(pin), digest: pin.digest, target: pin.target, nativeId: pin.nativeId,
      resourceId: pin.application.resourceId, operationId: pin.application.operationId,
      resourceName: resources.get(pin.application.resourceId)?.name,
      bindingId: pin.application.binding.id, targetRoot: pin.targetIdentity?.root,
      previousBindingId: pin.application.previousBinding?.id, removing: pin.version === 3 && pin.action === 'remove',
    }))
    const mcpInstallations = (await catalog.mcpInstallationViews(value.catalog, contentState)).map(item => {
      const owner = resources.get(item.resourceId)
      const current = owner?.mcpProgram?.installationId === item.id
      const agents = value.catalog.applications.filter(link => link.mcpInstallationId === item.id)
        .map(link => checkedConfigurationTarget(link.target)[0])
      return {
        ...item, name: owner?.name ?? item.name, agents,
        state: item.deleting ? 'deleting' as const : !owner ? 'retained' as const : current ? 'current' as const : 'history' as const,
        canReinstall: current && !item.deleting && !contentState.maintenance.length
          && !contentState.pins.some(pin => pin.application.resourceId === item.resourceId)
          && !value.incompleteAcquisitions?.some(record => record.localId === item.resourceId),
      }
    })
    const maintenance = { pendingMcpApplications, mcpInstallations, mcpMaintenance: [...contentState.maintenance, ...recoveryIssues],
      ...(skillRemovalIssues.length ? { skillRemovalIssues } : {}) }
    const cards = projectLocalCards(state, selectedIds)
    for (const id of value.catalog.sourceSkillIds ?? []) {
      const card = cards[id]
      if (!card) continue
      try {
        const resource = resources.get(id)!
        const source = await storedSourceSkill(root, resource)
        if (source?.snapshot) {
          const { entryRoot, realRoot, origin } = source.snapshot
          card.skillSource = { entryRoot, realRoot, origin }
        }
        if (sourceProblems.has(id)) card.sourceError = sourceProblems.get(id)
        else if (resource.payload.kind === 'skill') {
          try {
            const position = await skillSourcePosition(source?.snapshot, resource.payload.directory)
            if (position.state !== 'present') {
              card.sourceUnavailable = position.state
              const reason = position.state === 'redirected' ? '来源目录已改指，请重新指定目录' : '原目录不存在，请重新指定目录'
              for (const key of ['copy', 'publish'] as const) card.actions[key] = { visible: true, enabled: false, reason }
            }
          } catch (error) {
            card.sourceError = '无法核实来源位置'
            for (const key of ['copy', 'publish'] as const) card.actions[key] = { visible: true, enabled: false, reason: error instanceof Error ? error.message : card.sourceError }
          }
        }
      } catch (error) {
        card.sourceError = '来源清单无法核实'
        for (const key of ['copy', 'publish', 'remove'] as const) card.actions[key] = {
          visible: true, enabled: false, reason: error instanceof Error ? error.message : card.sourceError,
        }
      }
    }
    if (!selectedIds) return { ...state, ...maintenance, cards }
    const selected = <T extends { localId: string }>(entries: T[]) => entries.filter(entry => selectedIds.has(entry.localId))
    return { ...state, ...maintenance, catalog: { ...value.catalog, resources: value.catalog.resources.filter(resource => selectedIds.has(resource.id)), applications: value.catalog.applications.filter(link => selectedIds.has(link.resourceId)),
      ...(value.catalog.sourceSkillIds ? { sourceSkillIds: value.catalog.sourceSkillIds.filter(id => selectedIds.has(id)) } : {}) },
      acquired: selected(value.acquired), derived: selected(value.derived), published: selected(value.published), subscriptions: selected(value.subscriptions), applied: selected(state.applied), cards,
      applicationView: { resources: Object.fromEntries(Object.entries(applicationView.resources).filter(([id]) => selectedIds.has(id))), applications: Object.fromEntries(value.catalog.applications.filter(link => selectedIds.has(link.resourceId)).map(link => [configurationApplicationKey(link), applicationView.applications[configurationApplicationKey(link)]!])) } }
  }
  async function page(input: unknown, identity?: ClientRequestIdentity) {
    const query = checkedResourcePageQuery(input), inventory = await readInventory()
    const selected = resourcePage(inventory.catalog.resources.filter(resource => matchesResourceQuery(resource, query)).reverse(), query)
    const state = await inventoryView(inventory, new Set(selected.items.map(resource => resource.id)))
    if (identity) {
      const records = (await publicationRecords(root).list()).filter(row => row.owner === transferOwner(identity))
      if (records.length) state.pendingPublications = records.map(item => ({
        operationId: item.operationId, phase: item.phase, history: item.history, name: item.name, version: item.version,
        needsCopy: item.sourceId !== item.localId, hasCard: inventory.catalog.resources.some(row => row.id === item.localId),
      }))
    }
    return { ...state, catalog: { ...state.catalog, resources: selected.items }, pagination: selected.pagination,
      summary: { resourceCount: inventory.catalog.resources.length, hasAcquiredOrPublished: inventory.acquired.length > 0 || inventory.published.length > 0,
        names: inventory.catalog.resources.map(({ id, name, category }) => ({ id, name, category })) } }
  }
  async function detail(localId: string) {
    const inventory = await readInventory()
    if (!inventory.catalog.resources.some(resource => resource.id === localId)) throw new Error('资源已不存在')
    return inventoryView(inventory, new Set([localId]))
  }
  async function publicationVersions(publicationId: string) {
    const inventory = await readInventory()
    return [...new Set([...inventory.acquired, ...inventory.published].filter(entry => entry.publicationId === publicationId).map(entry => entry.version))]
  }
  const modelStringAdvancedFields = ['api_style', 'thinking_block_binding'] as const
  const modelNumberAdvancedFields = ['max_context_tokens', 'max_output_tokens', 'http_connect_timeout', 'http_read_timeout', 'http_max_retries'] as const
  const modelBooleanAdvancedFields = ['vision', 'stream', 'stream_requires_finish_reason', 'auto_interleaved_thinking'] as const
  const modelAllowedKeys = new Set<string>(['name', 'provider', 'modelId', 'baseUrl', 'apiKey', 'description', ...modelStringAdvancedFields, ...modelNumberAdvancedFields, ...modelBooleanAdvancedFields])
  function checkedModelInput(input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('无效的模型定义')
    const value = input as Record<string, unknown>
    if (Object.keys(value).some(key => !modelAllowedKeys.has(key))) throw new Error('无效的模型定义字段')
    for (const key of ['name', 'provider', 'modelId'] as const) if (typeof value[key] !== 'string' || !(value[key] as string).trim()) throw new Error('请填写模型名称、服务商和模型 ID')
    for (const key of ['baseUrl', 'apiKey', 'description'] as const) if (value[key] !== undefined && typeof value[key] !== 'string') throw new Error('无效的模型定义字段')
    if (value.apiKey === '***') throw new Error('密钥仍被遮蔽，请重新填写或保留凭据引用')
    const advanced: Record<string, string | number | boolean | null> = {}
    for (const key of modelStringAdvancedFields) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) continue
      const raw = value[key]
      if (raw === null) { advanced[key] = null; continue }
      if (typeof raw !== 'string') throw new Error('无效的模型定义字段')
      const trimmed = raw.trim()
      advanced[key] = trimmed ? trimmed : null
    }
    for (const key of modelNumberAdvancedFields) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) continue
      const raw = value[key]
      if (raw === null) { advanced[key] = null; continue }
      if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new Error('模型数值参数无效')
      advanced[key] = raw
    }
    for (const key of modelBooleanAdvancedFields) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) continue
      const raw = value[key]
      if (raw === null) { advanced[key] = null; continue }
      if (typeof raw !== 'boolean') throw new Error('模型开关参数无效')
      advanced[key] = raw
    }
    return { name: (value.name as string).trim(), provider: (value.provider as string).trim(), modelId: (value.modelId as string).trim(), baseUrl: (value.baseUrl as string | undefined)?.trim() ?? '', apiKey: (value.apiKey as string | undefined) ?? '', description: (value.description as string | undefined)?.trim() ?? '', advanced }
  }
  function modelDefinition(id: string, fields: ReturnType<typeof checkedModelInput>): ConfigurationDefinition {
    const profile: Record<string, unknown> = { id, name: fields.name, provider: fields.provider, model_id: fields.modelId }
    if (fields.baseUrl) profile.base_url = fields.baseUrl
    if (fields.apiKey) profile.api_key = fields.apiKey
    for (const [key, val] of Object.entries(fields.advanced)) if (val !== null) profile[key] = val
    validateModel(profile)
    return { category: 'model', name: fields.name, ...(fields.description ? { description: fields.description } : {}), toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: yamlDump(profile, { noRefs: true, lineWidth: -1 }) } }
  }
  async function createModel(input: unknown) {
    const fields = checkedModelInput(input)
    const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(fields.name) ? fields.name : `model-${randomUUID().slice(0, 8)}`
    const definition = modelDefinition(id, fields)
    const current = await catalog.read()
    const next = await catalog.save(definition, current.revision)
    return next.resources.at(-1)!
  }
  async function updateModel(localId: string, input: unknown, expectedResourceRevision?: string) {
    const fields = checkedModelInput(input)
    const current = await catalog.read()
    const existing = current.resources.find(item => item.id === localId)
    if (!existing || !canEditLocalModel(existing, await acquired()) || existing.payload.kind !== 'native') throw new Error('仅支持编辑本地创建的 iCode 模型资源')
    assertEditRevision(existing, expectedResourceRevision)
    const format = modelFormat(existing.payload.format)
    const previous = parseChrysConfiguration(existing.payload.content, format)
    if (typeof previous.id !== 'string' || !previous.id) throw new Error('模型内容缺少标识')
    const changed: Record<string, unknown> = { name: fields.name, provider: fields.provider, model_id: fields.modelId, base_url: fields.baseUrl || undefined, api_key: fields.apiKey || undefined }
    for (const [key, val] of Object.entries(fields.advanced)) changed[key] = val === null ? undefined : val
    const content = patchModelFields(existing.payload.content, format, changed)
    validateModel(normalizeModelValues(parseChrysConfiguration(content, format)))
    const next = await catalog.save({ category: 'model', name: fields.name, ...(fields.description ? { description: fields.description } : {}), toolType: 'icode', payload: { kind: 'native', format, content } }, current.revision, localId)
    return next.resources.find(item => item.id === localId)!
  }
  async function checkContent(localId: string, inventory?: LocalInventory): Promise<LocalContentCheck> {
    const snapshot = inventory ?? await capture(), source = resourceIdentity(snapshot, localId), resource = source.resource
    const state = await inspectSkillContent(root, resource, snapshot.catalog.resources)
    if (resource.payload.kind === 'skill' && !state) throw new Error('此 Skill 不在独立受管资源目录中，无法核验或恢复')
    let problem = state?.problem
    if (resource.payload.kind === 'mcp' && resource.payload.distribution?.type === 'bundle') {
      try { await mcpContent.readOriginal(resource) } catch (error) { problem = error instanceof Error ? error.message : String(error) }
    }
    if (resource.payload.kind === 'native') { try { validateNativeCopy(resource) } catch (error) { problem = error instanceof Error ? error.message : String(error) } }
    const target = restoreContentTarget(snapshot, localId)
    const contentKey = state?.key ?? hash(resource.mcpProgram ? JSON.stringify([resource.revision, resource.mcpProgram.originalId]) : resource.revision)
    return { localId, resourceRevision: resource.revision, contentKey, changed: !!state?.modified || !!problem || !!source.acquired && resource.revision !== source.acquired.localRevision,
      canCopy: !problem, ...(state?.actualDigest ? { actualDigest: state.actualDigest } : {}), ...(problem ? { problem, problemKind: state?.problemKind ?? 'invalid' } : {}),
      ...(target ? { recovery: { publicationId: target.publicationId, version: target.version, target, ...(source.subscription ? { subscription: source.subscription } : {}) } } : {}) }
  }
  async function assertContent(target: AcquisitionTarget, inventory: LocalInventory) {
    if (!target.localId) return undefined
    const state = await checkContent(target.localId, inventory)
    if (target.contentKey !== undefined && target.contentKey !== state.contentKey) throw new Error('确认后的本机文件已变化，请重新操作')
    return state
  }
  async function copy(localId: string, name: string, expectedTarget?: AcquisitionTarget): Promise<LocalCopyResult> {
    if (expectedTarget && expectedTarget.localId !== localId) throw new Error('副本与已确认的获取目标不符')
    const inventory = await capture(expectedTarget)
    const confirmed = expectedTarget ? await assertContent(expectedTarget, inventory) : undefined
    return commitCapturedCopy(await captureCopySnapshot(inventory, localId, name, { kind: 'full', expectedDigest: confirmed?.actualDigest }))
  }
  async function captureCopySnapshot(inventory: LocalInventory, localId: string, name: string, content:
    | { kind: 'full'; expectedDigest?: string }
    | { kind: 'selected'; files: ResourceFile[] }
    | { kind: 'publication'; bundle: ResourcePackage } = { kind: 'full' }) {
    if (inventory.incompleteAcquisitions?.some(item => item.localId === localId)) throw new Error('请先补全本机关联')
    const source = resourceIdentity(inventory, localId), original = source.resource
    const invalid = content.kind === 'publication' ? undefined : copyNameError(name, original.payload.kind === 'skill')
    if (invalid) throw new Error(invalid)
    if (inventory.catalog.resources.length >= 500) throw new Error('本机资源数量已达上限，无法创建维护副本')
    let definition: ConfigurationDefinition
    let files: ResourceFile[] = []
    if (original.payload.kind === 'skill') {
      const bundle = content.kind === 'publication' ? content.bundle : await prepareSkillCopy(original, name,
        content.kind === 'full' ? content.expectedDigest : undefined, content.kind === 'selected' ? content.files : undefined)
      definition = bundle.definition; files = bundle.files
    } else {
      validateNativeCopy(original)
      if (original.payload.kind === 'mcp' && original.payload.distribution?.type === 'bundle') files = await mcpContent.readOriginal(original)
      definition = { category: original.category, name, ...(original.description ? { description: original.description } : {}), toolType: original.toolType, payload: original.payload }
      if (original.category === 'mcp') definition = projectPublishPackage(definition, files).bundle.definition
    }
    const birth = source.acquired ? { publicationId: source.acquired.publicationId, version: source.acquired.version } : source.subscription ? { publicationId: source.subscription.publicationId, version: source.subscription.remoteVersion } : undefined
    return { definition, files, birth }
  }
  async function commitCapturedCopy(snapshot: Awaited<ReturnType<typeof captureCopySnapshot>>, fixedId?: string, expectedRevision?: string | null): Promise<LocalCopyResult> {
    let definition = snapshot.definition
    let directory: string | undefined, next: LocalResourcePage['catalog'] | undefined
    try {
      if (definition.payload.kind === 'skill') {
        directory = join(root, 'copies', randomUUID())
        const content = definition.payload.content, files = snapshot.files
        await mkdir(directory, { recursive: true, mode: 0o700 })
        for (const file of files) {
          const destination = join(directory, ...file.path.split('/'))
          await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
          await writeFile(destination, Buffer.from(file.content, 'base64'), { flag: 'wx', mode: file.executable ? 0o700 : 0o600, flush: true })
        }
        definition = { ...definition, payload: { kind: 'skill', directory, content } }
      }
      const current = await catalog.read()
      if (expectedRevision !== undefined && current.revision !== expectedRevision) throw new Error('本机资源已变化，请重新核对副本')
      const bundled = definition.payload.kind === 'mcp' && definition.payload.distribution?.type === 'bundle'
      const id = definition.category === 'mcp' ? fixedId ?? randomUUID() : undefined
      next = definition.payload.kind === 'skill'
        ? await saveManagedSkill(definition, snapshot.files, current.revision)
        : await catalog.save(definition, current.revision, id, undefined, id ? { create: true, ...(bundled ? { mcpFiles: snapshot.files } : {}) } : undefined)
    } catch (error) {
      if (error instanceof ConfigurationCommitError) {
        const resource = error.catalog.resources.at(-1)!
        return { state: 'partial', resource, catalog: error.catalog, warnings: [`副本「${resource.name}」已保存（${resource.id}），保存回执未完成：${error.message}`] }
      }
      if (error instanceof ConfigurationCommitUncertainError) throw error
      if (directory && !next) {
        let committed: LocalResourcePage['catalog']
        try { committed = await catalog.read() }
        catch (readError) { throw new AggregateError([error, readError], `副本保存结果未确认，本次目录已保留（${directory}）；请刷新核实后再操作`) }
        const resource = committed.resources.find(item => item.payload.kind === 'skill' && item.payload.directory === directory)
        if (resource) return { state: 'partial', resource, catalog: committed, warnings: [`副本「${resource.name}」已保存（${resource.id}），保存回执未完成：${error instanceof Error ? error.message : String(error)}`] }
        try { await rm(directory, { recursive: true, force: true }) } catch (cleanup) { throw new AggregateError([error, cleanup], '复制失败且本次目录清理失败') }
      }
      throw error
    }
    const resource = next.resources.at(-1)!
    try {
      const birth = snapshot.birth
      if (birth) {
        const release = await acquireFileLock(join(root, 'acquired.lock'), { waitMs: 8_000 })
        try {
          const records = [...await derived(), { localId: resource.id, ...birth }]
          const staged = derivedFile + '.part-' + randomUUID()
          try { await writeFile(staged, JSON.stringify(records), { flag: 'wx', mode: 0o600, flush: true }); await rename(staged, derivedFile) } finally { await rm(staged, { force: true }) }
        } finally { await release() }
      }
      return { state: 'completed', resource, catalog: next, warnings: [] }
    } catch (error) {
      return { state: 'partial', resource, catalog: next, warnings: [`副本「${resource.name}」已保存（${resource.id}），附属记录未完成：${error instanceof Error ? error.message : String(error)}`] }
    }
  }
  async function removalSources(localId: string, mcp: boolean) {
    const origin = (await acquired()).find(item => item.localId === localId)
    const subscription = (await subscriptions()).find(item => item.localId === localId)
    const publication = (await published()).find(item => item.localId === localId)
    const sourceKey = mcp ? hash(JSON.stringify([origin, subscription, publication,
      (await derived()).find(item => item.localId === localId), uuid.test(localId) ? await incomplete.get(localId) : undefined])) : undefined
    return { origin, subscription, publication, sourceKey }
  }
  async function checkRemovalSource(localId: string, sourceKey: string) {
    if ((await removalSources(localId, true)).sourceKey !== sourceKey) throw new Error('MCP 来源已变化，请重新预览')
  }
  async function removalPlan(localId: string) {
    if (uuid.test(localId) && (await incomplete.get(localId))?.previous) throw new Error('更新后请先补全本机关联，再移除卡片')
    const current = await catalog.read()
    const resource = current.resources.find(item => item.id === localId)
    if (!resource || !current.revision) throw new Error('资源不存在')
    await checkedSourceSkillManifest(root, resource)
    const applications = current.applications.filter(item => item.resourceId === localId)
    const sourceSkill = isSourceSkill(root, resource)
    const operation = sourceSkill && !applications.length ? 'unshare' as const : 'remove' as const
    const { origin, subscription, publication, sourceKey } = await removalSources(localId, resource.category === 'mcp')
    const hasRecoverableSource = !!origin || !!subscription
    const accountRecord = sourceSkill ? undefined : subscription ? { kind: 'market' as const, source: subscription.source, remoteId: subscription.remoteId }
      : origin ? { kind: 'shared' as const, publicationId: origin.publicationId }
        : publication ? { kind: 'published' as const, publicationId: publication.publicationId } : undefined
    const content = await inspectSkillContent(root, resource, current.resources)
    const removalInstallations = async () => {
      const after = { ...current, applications: current.applications.filter(row => row.resourceId !== localId) }
      const views = (await catalog.mcpInstallationViews(after, await mcpContent.snapshot())).filter(item => item.resourceId === localId)
      for (const item of views) {
        if (item.blocked) continue
        try { await verifyMcpRemovalDirectory(root, item) }
        catch (error) { item.blocked = true; item.reason = error instanceof Error ? error.message : String(error) }
      }
      return views
    }
    return { resourceId: localId, resourceName: resource.name, resourceRevision: resource.revision, revision: current.revision, operation, applications, hasRecoverableSource, accountRecord,
      ...(resource.category === 'mcp' ? {
        sourceKey, scopeAfter: (completed: number | ReadonlySet<number>) => mcpRemovalRevision(current, localId, completed),
        mcp: { hasOriginal: !!resource.mcpProgram, installations: await removalInstallations() },
      } : {}),
      ...(content ? { contentKey: content.key, contentModified: content.modified } : {}) }
  }
  async function remove(localId: string, expected?: { revision?: string; resourceRevision?: string; contentKey?: string; mcp?: { revision: string; sourceKey: string } }) {
    let committed: Awaited<ReturnType<typeof catalog.read>> | undefined
    let sourceSkill = false
    const warnings: string[] = []
    const release = await acquireFileLock(join(root, 'acquired.lock'), { waitMs: 8_000 })
    try {
      const current = await catalog.read()
      const resource = current.resources.find(item => item.id === localId)
      if (!resource) throw new Error('资源不存在')
      if (expected?.mcp) await checkRemovalSource(localId, expected.mcp.sourceKey)
      if ((!expected?.mcp && expected?.revision !== undefined && current.revision !== expected.revision) ||
        (expected?.resourceRevision !== undefined && resource.revision !== expected.resourceRevision)) throw new Error('资源目录已变化，请重新读取')
      const links = current.applications.filter(item => item.resourceId === localId)
      if (links.length) throw new Error(`资源仍应用于 ${links.map(item => item.target).join('、')}；请先逐个取消应用`)
      const contentRemoval = await planSkillContentRemoval(root, resource, current.resources, expected?.contentKey)
      sourceSkill = isSourceSkill(root, resource)
      if (sourceSkill) {
        await checkedSourceSkillManifest(root, resource)
        warnings.push(...await removals.prepare(localId))
      }
      try { committed = await catalog.remove(localId, current.revision, expected?.mcp?.revision) }
      catch (error) {
        if (!(error instanceof ConfigurationCommitError) || (!expected?.mcp && !sourceSkill)) throw error
        committed = error.catalog
        if (sourceSkill) warnings.push('来源 Skill 已移除，清单清理或提交回执未完成。\n' + String(error.cause))
        else warnings.push(error.cause instanceof UnverifiedOriginal
          ? '无法确认旧版安装原件的归属，已将文件保留在本机。\n' + error.cause.directory
          : 'MCP 已移除，安装原件清理或本地记录更新未完成。\n' + String(error.cause))
      }
      const records = [[acquisitionsFile, acquired], [derivedFile, derived], [publishedFile, published], [subscriptionsFile, subscriptions]] as const
      const removeReferences = async (file: string, items: { localId: string }[]) => {
        const value = items.filter(item => item.localId !== localId)
        const staged = file + '.part-' + randomUUID()
        try { await writeFile(staged, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true }); await rename(staged, file) } finally { await rm(staged, { force: true }) }
      }
      if (sourceSkill) {
        warnings.push(...await removals.recover(committed, localId))
      } else {
        const snapshots: [string, { localId: string }[]][] = []
        for (const [file, readRecords] of records) snapshots.push([file, await readRecords()])
        for (const [file, items] of snapshots) await removeReferences(file, items)
        await forgetResourceApplicationVersions(root, localId, acquireFileLock)
      }
      if (resource.category === 'mcp') await incomplete.clear(localId)
      if (contentRemoval) await removeSkillContent(root, resource, (await catalog.read()).resources, contentRemoval)
    } catch (error) {
      if ((!expected?.mcp && !sourceSkill) || !committed) throw error
      warnings.push((sourceSkill ? '来源 Skill' : 'MCP') + ' 已移除，本机来源或应用记录清理未完成。' + String(error))
    } finally {
      if ((expected?.mcp || sourceSkill) && committed) {
        await release().catch(error => { warnings.push((sourceSkill ? '来源 Skill' : 'MCP') + ' 已移除，释放记录锁失败。' + String(error)) })
      } else await release()
    }
    return { ...committed, ...(warnings.length ? { warnings } : {}) }
  }
  async function saveWithReceipt(warnings: string[], ...args: Parameters<typeof catalog.save>) {
    try { return await catalog.save(...args) }
    catch (error) {
      if (!(error instanceof ConfigurationCommitError) || !args[4]?.mcpFiles) throw error
      warnings.push('MCP 已保存，旧原件清理或提交回执未完成。' + String(error.cause))
      return error.catalog
    }
  }
  async function repairOriginal(target: AcquisitionTarget, resource: PublishedResource, bundle: ResourcePackage, version: string) {
    const release = await acquireFileLock(join(root, 'acquired.lock'), { waitMs: 8_000 })
    try {
      const inventory = await lockedInventory(), expected = assertRestoreContentTarget(inventory, target)
      const card = resourceIdentity(inventory, expected.localId).resource
      const source = resource.versions.find(item => item.version === version)
      if (resource.id !== expected.publicationId || version !== expected.version || resource.status !== 'published' ||
        !source || source.withdrawn || source.sha256 !== expected.sha256 || hash(JSON.stringify(bundle)) !== source.sha256 ||
        resource.category !== 'mcp' || bundle.definition.category !== 'mcp' || resource.name !== bundle.definition.name ||
        card.name !== resource.name || resource.toolType !== null || bundle.definition.toolType !== null) throw new Error('恢复包与已确认的卡片来源不符')
      const { payload } = checkedPackage(bundle).definition
      if (card.payload.kind !== 'mcp' || card.payload.distribution?.type !== 'bundle' || payload.kind !== 'mcp' ||
        payload.distribution?.type !== 'bundle' || payload.distribution.digest !== card.payload.distribution.digest) {
        throw new Error('当前程序与发布版本的文件清单不同，不能使用旧版本修复。请重新上传当前程序。')
      }
      await assertContent(expected, inventory)
      const { id, revision: _revision, provenance: _provenance, mcpProgram: _program, ...definition } = card
      const warnings: string[] = []
      const next = await saveWithReceipt(warnings, { ...definition, payload: card.payload }, inventory.catalog.revision, id, undefined, { mcpFiles: bundle.files, repair: true })
      return { ...inventory, catalog: next, warnings }
    } finally { await release() }
  }
  async function completeMcpAcquisition(localId: string, operationId: string, identity: ClientRequestIdentity) {
    const release = await acquireFileLock(join(root, 'acquired.lock'), { waitMs: 8_000 })
    try {
      const intent = await incomplete.get(localId)
      if (!intent || intent.operationId !== operationId || intent.owner && intent.owner !== transferOwner(identity)) throw new Error('获取待办已变化或不属于当前账号和服务')
      const inventory = await lockedInventory(), resource = inventory.catalog.resources.find(item => item.id === localId)
      if (resource?.category !== 'mcp' || inventory.published.some(row => row.localId === localId)) throw new Error('目标资源已不存在或关联已变化')
      if (resource.revision !== intent.next.localRevision || resource.mcpProgram?.originalId !== intent.originalId) {
        if (intent.previousRevision === resource.revision && intent.previousOriginalId === resource.mcpProgram?.originalId && inventory.acquired.some(row => JSON.stringify(row) === JSON.stringify(intent.previous))) {
          await incomplete.clear(localId)
          return { state: 'unchanged' as const }
        }
        throw new Error('目标内容已变化，不能补全获取记录')
      }
      const problem = resource.mcpProgram && (await checkContent(localId, inventory)).problem
      await finishAcquisition(intent, inventory)
      return { state: 'completed' as const, warnings: problem ? ['程序原件核验失败，请检查文件或从已关联的版本修复。' + problem] : [] }
    } finally { await release() }
  }
  async function finishAcquisition(intent: McpAcquisition, inventory: LocalInventory) {
    const { next, subscription } = intent
    const existing = inventory.acquired.filter(row => row.publicationId === next.publicationId || row.localId === next.localId)
    const subscriptions = inventory.subscriptions.filter(row => row.localId === next.localId || subscription && row.source === subscription.source && row.remoteId === subscription.remoteId)
    const matches = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
    if (existing.length > 1 || subscriptions.length > 1 || !matches(existing[0], intent.previous) && !matches(existing[0], next)
      || !matches(subscriptions[0], intent.previousSubscription) && !matches(subscriptions[0], subscription)) throw new Error('来源已被更改或关联到另一张卡，不能覆盖')
    if (!matches(existing[0], next)) {
      const records = [...inventory.acquired.filter(row => row.localId !== next.localId), next]
      const temp = acquisitionsFile + '.part-' + randomUUID()
      try { await writeFile(temp, JSON.stringify(records), { flag: 'wx', mode: 0o600, flush: true }); await rename(temp, acquisitionsFile) } finally { await rm(temp, { force: true }) }
    }
    if (subscription && !matches(subscriptions[0], subscription)) await saveSubscriptionRecord(subscription, next.localId)
    await incomplete.clear(next.localId)
  }
  async function obtain(resource: PublishedResource, bundle: ResourcePackage, version: string, options?: { identity?: ClientRequestIdentity; trustedContent?: boolean; force?: boolean; updateBasis?: UpdateBasis; expectedTarget?: AcquisitionTarget; subscription?: Pick<Subscription,'source'|'remoteId'|'skillId'|'publisherId'>; returnTarget?: boolean; dependency?: boolean }) {
    if (options?.force && !options.expectedTarget) throw new Error('覆盖操作缺少已确认的目标范围')
    checkedPackage(bundle, { trustedContent: options?.trustedContent })
    const metadata = resource.versions.find(item => item.version === version)
    const raw = JSON.stringify(bundle)
    if (!metadata || hash(raw) !== metadata.sha256 || Buffer.byteLength(raw) !== metadata.bytes) throw new Error('下载资源包摘要不匹配')
    if (bundle.definition.category !== resource.category || bundle.definition.toolType !== resource.toolType || bundle.definition.name !== resource.name) throw new Error('资源包元数据不匹配')
    await mkdir(root, { recursive: true, mode: 0o700 })
    const release = await acquireFileLock(join(root, 'acquired.lock'), { waitMs: 8_000 })
    const staged = join(root, 'packages', '.part-' + randomUUID())
    let installed = false
    let catalogCommitted = false
    let committedLocalId: string | undefined
    let directory: string | undefined
    let previousDirectory: string | undefined
    let pending: McpAcquisition | undefined
    try {
      await reclaimUncommittedResourceStages(join(root, 'packages'))
      const previous = await acquired()
      const current = await catalog.read()
      if (resource.category === 'mcp') for (const entry of await incomplete.list()) {
        if (entry.next.publicationId !== resource.id && !(options?.subscription && entry.subscription?.source === options.subscription.source && entry.subscription.remoteId === options.subscription.remoteId)) continue
        if (current.resources.some(item => item.id === entry.next.localId)) throw new Error('上次获取已写入卡片，请先在“我的资源”补全本机关联')
        await incomplete.clear(entry.next.localId)
      }
      const inventory = await loadInventory(current)
      if (options?.expectedTarget) {
        if (options.expectedTarget.publicationId !== resource.id || options.expectedTarget.version !== version) throw new Error('获取内容与已确认的目标不符')
        assertAcquisitionTarget(inventory, options.expectedTarget)
      }
      if (options?.updateBasis) {
        const source = assertUpdateBasis(inventory, options.updateBasis)
        const localResource = current.resources.find(item => item.id === options.updateBasis!.localId)!
        if (source.publicationId !== resource.id || version !== options.updateBasis.targetVersion || resource.category !== localResource.category || resource.toolType !== localResource.toolType) throw new Error('下载资源与已确认的更新对象不符')
      }
      let target = options?.expectedTarget ?? acquisitionTarget(inventory, resource.id, version)
      assertAcquisitionTarget(inventory, target)
      const restoring = target.purpose === 'restore-content'
      if (restoring && current.resources.some(item => item.id === target.localId && item.payload.kind === 'mcp' && item.payload.distribution?.type === 'bundle')) throw new Error('修复 MCP 原件必须使用单独的原件修复流程')
      if (restoring && target.sha256 !== metadata.sha256) throw new Error('恢复包与原来源摘要不符')
      const existing = target.localId ? previous.find(item => item.localId === target.localId && item.publicationId === resource.id) : undefined
      const publishedLink = restoring ? inventory.published.find(item => item.localId === target.localId && item.publicationId === resource.id) : undefined
      const link = existing ?? publishedLink
      const localResource = link ? current.resources.find(item => item.id === link.localId) : undefined
      if (link && !localResource) throw new Error('获取记录引用的本地资源不存在')
      if (!restoring && !options?.force && link && localResource?.revision !== link.localRevision) throw Object.assign(new Error('本地资源已修改，请先另存为本地资源，不能覆盖获取版本'), { code: 'local-modified' })
      const content = await assertContent(target, inventory)
      if (target.packageSha256 !== undefined && target.packageSha256 !== metadata.sha256) throw new Error('确认后的下载资源包已变化，未写入')
      const changed = !!content?.changed || !!link && localResource?.revision !== link.localRevision
      if (changed && (!options?.force || !target.contentKey)) throw Object.assign(new Error('本机资源内容已变化，请确认处理方式'), { code: 'local-modified' })
      if (content && target.contentKey === undefined) target = { ...target, contentKey: content.contentKey }
      if (!options?.force && link?.version === version && !changed && (!localResource?.mcpProgram || options?.dependency)) {
        if (options?.subscription) { try { await saveSubscriptionRecord({...options.subscription,localId:link.localId,publicationId:resource.id,remoteVersion:version,subscribedAt:new Date().toISOString()},options.updateBasis?.localId) } catch(error) { throw new LocalAcquisitionCommitError('本机内容已就绪，但订阅记录未完成：'+(error instanceof Error?error.message:String(error)),link.localId,{cause:error}) } }
        return { localId: link.localId, catalog: current, channel: publishedLink ? 'published' as const : 'shared' as const, ...(options?.returnTarget ? {target:acquisitionTarget(await lockedInventory(),resource.id,version)} : {}) }
      }
      const previousContent = localResource ? await planSkillContentRemoval(root, localResource, current.resources, options?.force ? target.contentKey : undefined) : undefined
      previousDirectory = previousContent?.directory
      let definition: ConfigurationDefinition = bundle.definition
      if (definition.payload.kind === 'skill') {
        directory = join(root, 'packages', resource.id, '.cards', randomUUID(), version)
        await mkdir(staged, { recursive: true, mode: 0o700 })
        for (const file of bundle.files) {
          const destination = join(staged, ...file.path.split('/'))
          await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
          await writeFile(destination, Buffer.from(file.content, 'base64'), { flag: 'wx', mode: file.executable ? 0o700 : 0o600, flush: true })
        }
        const skill = await readFile(join(staged, 'SKILL.md'), 'utf8')
        definition = { ...definition, payload: { kind: 'skill', directory, content: skill } }
        await mkdir(dirname(directory), { recursive: true, mode: 0o700 })
        await rename(staged, directory)
        installed = true
      }
      await assertContent(target, inventory)
      const bundled = definition.payload.kind === 'mcp' && definition.payload.distribution?.type === 'bundle'
      if (resource.category === 'mcp' && !publishedLink) {
        const localId = link?.localId ?? randomUUID(), time = new Date().toISOString()
        pending = { operationId: randomUUID(), ...(options?.identity ? { owner: transferOwner(options.identity) } : {}), previous: existing,
          previousRevision: localResource?.revision, previousSubscription: inventory.subscriptions.find(row => row.localId === localId),
          previousOriginalId: localResource?.mcpProgram?.originalId, originalId: bundled ? randomUUID() : undefined,
          next: { publicationId: resource.id, version, localId, localRevision: hash(JSON.stringify(definition)), sha256: metadata.sha256, acquiredAt: time },
          ...(options?.subscription ? { subscription: { ...options.subscription, localId, publicationId: resource.id, remoteVersion: version, subscribedAt: time } } : {}) }
        await incomplete.save(localId, pending)
      }
      const warnings: string[] = []
      const next = definition.payload.kind === 'skill'
        ? await saveManagedSkill(definition, bundle.files, current.revision, link?.localId)
        : await saveWithReceipt(warnings, definition, current.revision, pending?.next.localId ?? link?.localId, undefined, pending ? { ...(!link ? { create: true as const } : {}), ...(bundled ? { mcpFiles: bundle.files, originalId: pending.originalId } : {}) } : undefined)
      catalogCommitted = true
      const localId = link?.localId ?? next.resources.at(-1)!.id
      committedLocalId = localId
      const saved = next.resources.find(item => item.id === localId)!
      const localRevision = saved.revision
      if (pending) {
        if (pending.next.localId !== localId || pending.next.localRevision !== localRevision || pending.originalId !== saved.mcpProgram?.originalId) throw new Error('写入的 MCP 与确认目标不一致')
        await finishAcquisition(pending, inventory)
      } else if (!publishedLink) {
        const records = [...previous.filter(item => item.publicationId !== resource.id), { publicationId: resource.id, version, localId, localRevision, sha256: metadata.sha256, acquiredAt: new Date().toISOString() }]
        const temp = acquisitionsFile + '.part-' + randomUUID()
        try { await writeFile(temp, JSON.stringify(records), { flag: 'wx', mode: 0o600, flush: true }); await rename(temp, acquisitionsFile) } finally { await rm(temp, { force: true }) }
      } else {
        const records = inventory.published.map(item => item.localId === localId ? { ...item, localRevision } : item)
        const temp = publishedFile + '.part-' + randomUUID()
        try { await writeFile(temp, JSON.stringify(records), { flag: 'wx', mode: 0o600, flush: true }); await rename(temp, publishedFile) } finally { await rm(temp, { force: true }) }
      }
      if (!pending && options?.subscription) await saveSubscriptionRecord({...options.subscription,localId,publicationId:resource.id,remoteVersion:version,subscribedAt:new Date().toISOString()},options.updateBasis?.localId)
      if (previousContent && localResource) await removeSkillContent(root, localResource, (await catalog.read()).resources, previousContent)
      return { localId, catalog: next, ...(warnings.length ? { warnings } : {}), channel: publishedLink ? 'published' as const : 'shared' as const, ...(options?.returnTarget ? {target:acquisitionTarget(await lockedInventory(),resource.id,version)} : {}) }
    } catch (error) {
      if (error instanceof ConfigurationCommitUncertainError) throw error
      if (error instanceof ConfigurationCommitError) { catalogCommitted = true; committedLocalId = pending?.next.localId ?? options?.expectedTarget?.localId ?? error.catalog.resources.at(-1)?.id }
      if (pending && !catalogCommitted) await incomplete.clear(pending.next.localId)
      if (installed && !catalogCommitted && directory) {
        let checked: Awaited<ReturnType<typeof catalog.read>>
        try { checked = await catalog.read() } catch (readError) { throw new AggregateError([error, readError], `获取保存结果未确认，本次目录已保留（${directory}）；请刷新核实`) }
        const committed = checked.resources.find(item => item.payload.kind === 'skill' && item.payload.directory === directory)
        if (committed) { catalogCommitted = true; committedLocalId = committed.id }
        else try { await rm(directory, { recursive: true }) } catch (cleanup) { throw new AggregateError([error, cleanup], '获取 Skill 失败且暂存目录清理失败') }
      }
      if (catalogCommitted) throw new LocalAcquisitionCommitError(`本机资源内容已写入，但来源记录、安装清单或旧内容清理未完成：${error instanceof Error ? error.message : String(error)}${previousDirectory ? `；旧内容清理待核实：${previousDirectory}` : ''}；请刷新核实，不要直接重复更新`, committedLocalId, { cause: error })
      throw error
    } finally { if (!installed) await rm(staged, { recursive: true, force: true }); await release() }
  }
  return { initialize, capture, readInventory, list, page, detail, publicationVersions, checkContent, obtain, repairOriginal, completeMcpAcquisition, copy, captureCopySnapshot, commitCapturedCopy, removalPlan, checkRemovalSource, remove, createModel, updateModel, subscriptions, recordSubscription, recordApplied, published, recordPublished }
}

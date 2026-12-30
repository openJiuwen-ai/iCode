// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { discoveryScope } from './discovery-settings.js'
import type { skillFileOperations } from './skill-file-operations.js'
import { isSourceSkill } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { CallClientPlugin, ClientPluginRequestContext } from '@icode-teams/plugin-sdk/host'
import { checkedAccountRequestIdentity, type AccountRequestIdentity } from '@icode-teams/plugin-sdk/foundation/identity'
import { clientPackageMaximumBytes, isSharedResourceCategory, publishObjectKey, type PublishOptions, type PublishedResource, type ResourceCommand, type ResourcePackage, type ResourceUploadTicket, type ReviewedPublication } from '@icode-teams/internal-agent-domain/agent-resources'
import type { LocalPublishInput, PublishPrepareInput, PublishPreparation, PublishReceipt, PublishTarget, PublishSource } from '../shared/local-resource-contract.js'
import { publishPreviewChunkBytes, type PublishReviewPackage, isResourceVersion, isResourceId, checkedPublication, isReviewedPublishTarget, publishTargetKey, type ReviewedPublishTarget } from '../shared/local-resource-contract.js'
import { sha256 } from '../shared/validation.js'
import type { localResourceLibrary } from './local.js'
import { preparePublicationPackage, projectPublishPackage } from './package.js'
import { publicationBinding, publishingPolicy, resourceIdentity } from './resource-policy.js'
import { checkedUploadTicketTransport, putUploadTicket } from './upload-transport.js'
import { publicationRecords, transferOwner, type McpPublication } from './mcp-transfer.js'
import { checkedRestoreHistoryPage } from '@icode-teams/internal-agent-domain/agent-resources'
import { checkedPackage, needsSkillPathV2 } from '../shared/validation.js'

const operationBudgetMs = 600_000
class PublishResultUnconfirmed extends Error {
  readonly warnings: string[] = []
  constructor(readonly publicationId: string | undefined, cause: unknown) { super(`${publicationId ? '发布提交' : '发布目标创建请求'}已发出，结果尚未确认：${cause instanceof Error ? cause.message : String(cause)}。请先到我的发布核实，不要直接重复发布`, { cause }) }
}
const sameIdentity = (a: AccountRequestIdentity, b: AccountRequestIdentity) => a.subject === b.subject && a.serviceBindingId === b.serviceBindingId
const sameOwner = (a: PublishedResource['owner'], b: PublishedResource['owner']) => a.kind === 'personal' ? b.kind === 'personal' && a.subject === b.subject : b.kind === 'group' && a.groupId === b.groupId
const sameVisibility = (a: PublishedResource['visibility'], b: PublishedResource['visibility']) => a.kind === b.kind && (a.kind !== 'group' || b.kind === 'group' && a.groupId === b.groupId)
const samePublication = (a: ReviewedPublication, b: ReviewedPublication) => a.id === b.id && sameOwner(a.owner, b.owner) && sameVisibility(a.visibility, b.visibility)
const sourceView = (resource: PublishSource): PublishSource => ({ id: resource.id, name: resource.name, category: resource.category, toolType: resource.toolType, revision: resource.revision })
const sourceFingerprint = (source: ReturnType<typeof resourceIdentity>, target: ReviewedPublishTarget) => sha256(JSON.stringify([source.resource.id, source.resource.revision, source.key, source.resource.provenance ?? null, publishTargetKey(target)]))
const existingTarget = ({ id, owner, visibility }: PublishedResource): ReviewedPublishTarget => ({ kind: 'existing', id, owner, visibility })
const targetChanged = '发布目标、归属或共享范围已变化，请重新准备发布并核对'
const matches = (a: PublishSource, b: PublishedResource) => a.name === b.name && a.category === b.category && a.toolType === b.toolType
const sameContent = (a: ResourcePackage, b: ResourcePackage) => {
  const previous = new Map(b.files.map(file => [file.path, file]))
  return JSON.stringify(a.definition) === JSON.stringify(b.definition) && JSON.stringify(a.dependencies) === JSON.stringify(b.dependencies) && a.files.length === b.files.length && a.files.every(file => { const old = previous.get(file.path); return old?.sha256 === file.sha256 && !!old.executable === !!file.executable })
}
const reviewPackage = (bundle: ResourcePackage): PublishReviewPackage => ({ definition: bundle.definition, dependencies: bundle.dependencies, files: bundle.files.map(file => ({ path: file.path, sha256: file.sha256, bytes: Buffer.byteLength(file.content, 'base64'), ...(file.executable ? { executable: true } : {}) })) })
function checkedTarget(value: unknown): PublishTarget {
  const v = value as PublishTarget | undefined
  if (v?.kind === 'existing' && isResourceId(v.id) && (!('owner' in v || 'visibility' in v) || isReviewedPublishTarget(v))) return v
  if (v?.kind === 'new' && isReviewedPublishTarget(v)) return v
  throw new Error('请选择明确的发布目标')
}

export function localPublishing(options: {
  dataDir: string
  local: ReturnType<typeof localResourceLibrary>
  skillFiles: ReturnType<typeof skillFileOperations>
  call: CallClientPlugin
  request?: ClientPluginRequestContext
  download(id: string, version: string, sha256: string, bytes: number, identity: AccountRequestIdentity, timeoutMs: number): Promise<ResourcePackage>
  warn(message: string): void
}) {
  const { local, call, skillFiles } = options
  const viewSource = (resource: ReturnType<typeof resourceIdentity>['resource']) => ({
    ...sourceView(resource),
    ...(resource.payload.kind === 'skill' && isSourceSkill(options.dataDir, resource) && options.request?.browserLocation !== 'remote' ? { sourceDirectory: resource.payload.directory } : {}),
  })
  const pending = publicationRecords(options.dataDir)
  const pendingReason = '该发布目标尚有待核对结果或未完成的关联，请先在“我的资源”处理'
  const blockedByPending = (items: McpPublication[], identity: AccountRequestIdentity, name: string, target: ReviewedPublishTarget) =>
    items.some(item => item.phase !== 'linked' && item.service === sha256(identity.serviceBindingId) &&
      (item.target.kind === 'existing' && target.kind === 'existing' && item.target.id === target.id || item.name === name && sameOwner(item.target.owner, target.owner)))
  const identityFor = async (value?: unknown) => {
    const bound = options.request?.expectedIdentity && checkedAccountRequestIdentity(options.request.expectedIdentity)
    const supplied = value === undefined ? undefined : checkedAccountRequestIdentity(value)
    if (bound && supplied && !sameIdentity(bound, supplied)) throw new Error('账号或服务已切换，请重新准备发布')
    return bound ?? supplied ?? checkedAccountRequestIdentity(await call('account-access', { action: 'request-identity' }))
  }
  const remaining = (deadline: number, limit = operationBudgetMs) => {
    const ms = Math.min(limit, deadline - Date.now())
    if (ms < 1000) throw new Error('发布操作等待超时，结果尚未确认；请核实后再操作')
    return ms
  }
  const remote = async (identity: AccountRequestIdentity, deadline: number, input: ResourceCommand) => call('account-access', { action: 'invoke-bound', componentId: 'agent-resources-server', expectedIdentity: identity, input, timeoutMs: remaining(deadline, input.action === 'version.publish' ? operationBudgetMs : 25_000) })
  const publicOptions = async (identity: AccountRequestIdentity, deadline: number): Promise<PublishOptions> => {
    const value = await remote(identity, deadline, { action: 'publication.publish-options' }) as PublishOptions
    if (!value || !Array.isArray(value.publications) || !Array.isArray(value.owners) || !Array.isArray(value.groups) || value.owners.some(item => !item?.owner || !item.label || !Array.isArray(item.visibilities))) throw new Error('发布选项回复无效，请检查服务端组件版本')
    value.publications.forEach(checkedPublication)
    return value
  }
  const targetIn = (facts: PublishOptions, target: PublishTarget, source: PublishSource) => {
    if (target.kind === 'existing') {
      const targetMatches = facts.publications.filter(item => item.id === target.id)
      if (targetMatches.length !== 1 || !matches(source, targetMatches[0]!)) throw new Error('发布目标不可维护或与本机资源不匹配，请重新准备')
      if (targetMatches[0]!.status === 'withdrawn') throw new Error('该发布物已下架，请先到我的发布重新上架')
      const publication = targetMatches[0]!, reviewed = existingTarget(publication)
      if (isReviewedPublishTarget(target) && publishTargetKey(target) !== publishTargetKey(reviewed)) throw new Error(targetChanged)
      return { publication, reviewed }
    }
    const owner = facts.owners.find(item => sameOwner(item.owner, target.owner))
    if (!owner || !owner.visibilities.some(item => sameVisibility(item, target.visibility))) throw new Error('所选归属或共享范围不再允许发布')
    const existing = facts.publications.filter(item => matches(source, item) && sameOwner(item.owner, target.owner))
    if (existing.length > 1) throw new Error('所选归属存在重复同名发布物')
    if (existing[0]?.status === 'withdrawn') throw new Error('同名发布物已下架，请先重新上架')
    const publication = existing[0]
    if (publication && !sameVisibility(publication.visibility, target.visibility)) throw new Error(targetChanged)
    return { publication, reviewed: publication ? existingTarget(publication) : target }
  }
  async function preparedContent(inventory: Awaited<ReturnType<typeof local.capture>>, source: ReturnType<typeof resourceIdentity>, target: ReviewedPublishTarget, identity: AccountRequestIdentity, needsCopy: boolean, selection?: PublishPrepareInput['selection']) {
    const resource = source.resource
    if (resource.payload.kind === 'skill') {
      if (!selection || options.request?.browserLocation === 'remote') throw new Error('请先在本机选择并核对本次发布的 Skill 文件')
      const owner = discoveryScope(identity)
      const files = await skillFiles.capture(owner, resource.id, selection, sourceFingerprint(source, target))
      const primary = files.find(file => file.path === 'SKILL.md')
      if (!primary) throw new Error('Skill 缺少主文件')
      const content = Buffer.from(primary.content, 'base64').toString('utf8')
      const bundle = checkedPackage({ definition: { category: 'skill', name: resource.name, ...(resource.description ? { description: resource.description } : {}), toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content } }, files, dependencies: [] })
      const snapshot = needsCopy ? await local.captureCopySnapshot(inventory, resource.id, resource.name, { kind: 'publication', bundle }) : undefined
      return { bundle, snapshot, omittedFields: [], operation: skillFiles.publication(owner, selection) }
    }
    if (selection !== undefined) throw new Error('仅 Skill 支持发布文件选择')
    const snapshot = needsCopy ? await local.captureCopySnapshot(inventory, resource.id, resource.name) : undefined
    const result = snapshot ? projectPublishPackage(snapshot.definition, snapshot.files) : await preparePublicationPackage(resource, options.dataDir)
    return { ...result, snapshot, operation: undefined }
  }
  async function prepare(input: PublishPrepareInput): Promise<PublishPreparation> {
    if (!['options', 'selection', 'content', 'file'].includes(input.stage)) throw new Error('请指定发布准备阶段')
    if (input.stage === 'file' && (!['current', 'previous'].includes(input.fileSide ?? '') || typeof input.filePath !== 'string' || !input.filePath || !/^[a-f0-9]{64}$/.test(input.fileSha256 ?? '') || !/^[a-f0-9]{64}$/.test(input.reviewedPackageSha256 ?? '') || !Number.isSafeInteger(input.offset) || input.offset! < 0)) throw new Error('发布文件预览请求无效')
    const deadline = Date.now() + operationBudgetMs, identity = await identityFor(input.identity)
    const facts = await publicOptions(identity, deadline), inventory = await local.capture()
    let localId = input.localId
    if (input.publicationId) {
      const target = facts.publications.find(item => item.id === input.publicationId)
      if (!target) throw new Error('该发布物不存在或没有维护权限')
      const linked = publicationBinding(inventory, target.id)
      const candidates = inventory.catalog.resources.filter(item => matches(item, target))
      if (linked) {
        if (localId && localId !== linked) throw new Error('该发布物已关联另一张本机卡片，请从关联卡片发布')
        localId = linked
      } else if (localId) {
        if (!candidates.some(item => item.id === localId)) throw new Error('所选本机来源不属于该发布物候选')
      } else if (candidates.length === 1) localId = candidates[0]!.id
      else if (candidates.length) return { state: 'choose-source', publicationId: target.id, identity, sources: candidates.map(viewSource) }
      else throw new Error('没有匹配的本机资源，请先准备本机内容')
    }
    if (typeof localId !== 'string') throw new Error('请选择本机发布来源')
    const source = resourceIdentity(inventory, localId)
    if (source.resource.payload.kind === 'mcp' && source.resource.payload.distribution && facts.mcpDistributionVersion !== 1) throw new Error('资源服务尚不支持程序型 MCP，请升级资源服务后发布')
    if (!isSharedResourceCategory(source.resource.category)) throw new Error('该资源类别不支持发布')
    const candidates = facts.publications.filter(item => matches(source.resource, item))
    const incomplete = source.resource.category === 'mcp' ? await pending.list() : []
    if (input.stage === 'options') {
      const targets = candidates.map(publication => {
        const policy = publishingPolicy(inventory, localId!, publication.id)
        if (blockedByPending(incomplete, identity, source.resource.name, existingTarget(publication))) return { publication, ...policy, allowed: false, reason: pendingReason }
        return { publication, ...policy, ...(publication.status === 'withdrawn' ? { allowed: false, reason: '发布物已下架，请先到我的发布重新上架' } : {}) }
      })
      const owners = facts.owners.filter(owner => !candidates.some(item => sameOwner(item.owner, owner.owner)))
      const sourceNote = source.subscription ? `市场订阅 ${source.subscription.remoteVersion}` : source.acquired ? `广场获取 ${source.acquired.version}` : source.published ? `关联发布版本 ${source.published.version}` : inventory.derived.some(item => item.localId === localId) ? '本地副本' : ''
      return { state: 'options', source: viewSource(source.resource), identity, targets, owners, groups: facts.groups, sourceNote, newNeedsCopy: publishingPolicy(inventory, localId).needsCopy }
    }
    const { publication, reviewed } = targetIn(facts, checkedTarget(input.target), source.resource)
    if (blockedByPending(incomplete, identity, source.resource.name, reviewed)) throw new Error(pendingReason)
    const policy = publishingPolicy(inventory, localId, publication?.id)
    if (!policy.allowed) throw new Error(policy.reason)
    if (input.stage === 'selection') {
      if (source.resource.category !== 'skill' || options.request?.browserLocation === 'remote') throw new Error('请在本机为 Skill 选择发布文件')
      const prior = publication?.versions.at(-1)
      const previous = prior ? await options.download(publication!.id, prior.version, prior.sha256, prior.bytes, identity, remaining(deadline)) : undefined
      const view = await skillFiles.open(discoveryScope(identity), localId, source.resource.revision, {
        kind: 'publish', target: sourceFingerprint(source, reviewed),
        previous: previous && prior ? { version: prior.version, files: reviewPackage(previous).files } : null,
      })
      return { state: 'selection', identity, view }
    }
    const { bundle, omittedFields, operation } = await preparedContent(inventory, source, reviewed, identity, policy.needsCopy, input.selection)
    const serialized = JSON.stringify(bundle)
    if (needsSkillPathV2(bundle) && facts.skillPathVersion !== 2) throw new Error('所选文件需要新版 Skill 路径支持，请升级资源服务后再发布')
    if (Buffer.byteLength(serialized) > clientPackageMaximumBytes) throw new Error('发布包超过客户端大小上限')
    const latest = operation ? publication?.versions.find(item => item.version === operation.previous?.version) : publication?.versions.at(-1)
    if (operation?.previous && !latest) throw new Error('本次选择的对照版本不可用，请重新准备发布')
    const packageSha256 = sha256(serialized)
    if (input.stage === 'file') {
      operation?.requireReview(packageSha256)
      if (packageSha256 !== input.reviewedPackageSha256) throw new Error('发布来源已变化，请重新核对内容')
      if (input.fileSide === 'previous' && (!latest || latest.version !== input.previousVersion || latest.sha256 !== input.previousSha256)) throw new Error('对照版本已变化，请重新核对内容')
    }
    const previous = latest && (input.stage !== 'file' || input.fileSide === 'previous') ? await options.download(publication!.id, latest.version, latest.sha256, latest.bytes, identity, remaining(deadline)) : undefined
    if (input.stage === 'file') {
      const file = (input.fileSide === 'previous' ? previous : bundle)?.files.find(file => file.path === input.filePath)
      if (!file || file.sha256 !== input.fileSha256) throw new Error('预览文件已变化或不属于已核对的发布包')
      const totalBytes = Buffer.byteLength(file.content, 'base64'), offset = input.offset!
      if (offset > totalBytes) throw new Error('文件预览位置超出范围')
      const end = Math.min(totalBytes, offset + publishPreviewChunkBytes), aligned = Math.floor(offset / 3) * 3
      const bytes = Buffer.from(file.content.slice(aligned / 3 * 4, Math.ceil(end / 3) * 4), 'base64').subarray(offset - aligned, end - aligned)
      return { state: 'file', identity, packageSha256, side: input.fileSide!, path: file.path, sha256: file.sha256, offset, totalBytes, content: bytes.toString('base64') }
    }
    operation?.reviewed(packageSha256)
    return { state: 'content', ...(input.selection ? { selection: input.selection } : {}), source: sourceView(source.resource), identity, target: reviewed, review: reviewPackage(bundle), ...(omittedFields.length ? { omittedFields } : {}), packageSha256, sourceFingerprint: sourceFingerprint(source, reviewed), needsCopy: policy.needsCopy, comparison: { state: previous ? sameContent(bundle, previous) ? 'same' : 'different' : 'no-version', ...(latest ? { version: latest.version, sha256: latest.sha256, withdrawn: latest.withdrawn === true, previous: previous && reviewPackage(previous) } : {}) } }
  }

  async function upload(reviewedTarget: ReviewedPublication, version: string, bundle: ResourcePackage, identity: AccountRequestIdentity, deadline: number, note?: string, beforeCommit?: () => Promise<void>): Promise<PublishedResource> {
    const publicationId = reviewedTarget.id
    const serialized = JSON.stringify(bundle), packageSha = sha256(serialized), bytes = Buffer.from(serialized, 'utf8')
    const contentMd5Base64 = createHash('md5').update(bytes).digest('base64')
    const manifest = { definition: bundle.definition, files: bundle.files.map(({ path, sha256: fileSha, executable }) => ({ path, sha256: fileSha, ...(executable ? { executable } : {}) })), dependencies: bundle.dependencies, objectKey: publishObjectKey(packageSha, randomUUID().replaceAll('-', '')), packageSha256: packageSha, packageBytes: bytes.length }
    const ticket = await remote(identity, deadline, { action: 'version.publish.ticket', reviewedTarget, version, manifest, contentMd5Base64 }) as ResourceUploadTicket
    if (!ticket || typeof ticket.objectKey !== 'string') throw new Error('发布票据无效')
    const finalManifest = { ...manifest, objectKey: ticket.objectKey }
    let uploadToken: string | undefined
    try {
      if ('uploadMode' in ticket && ticket.uploadMode === 'direct') {
        uploadToken = ticket.uploadToken
        await putUploadTicket(checkedUploadTicketTransport(ticket.ticket), bytes, { signal: AbortSignal.timeout(remaining(deadline)) })
      } else if (!('uploadMode' in ticket) && 'uploadToken' in ticket && typeof ticket.uploadToken === 'string' && ticket.uploadToken) uploadToken = ticket.uploadToken
      else if (!('existingObject' in ticket) || ticket.existingObject !== true || 'uploadMode' in ticket) throw new Error('发布票据缺少有效上传方式')
      remaining(deadline)
      await beforeCommit?.()
      try {
        const published = checkedPublication(await remote(identity, deadline, { action: 'version.publish', reviewedTarget, version, manifest: finalManifest, ...(uploadToken ? { uploadToken } : {}), ...(note !== undefined ? { note } : {}) }))
        if (!samePublication(published, reviewedTarget) || !published.versions.some(item => item.version === version && item.sha256 === packageSha)) throw new Error('远端回复与本次发布目标或版本不符')
        return published
      } catch (error) { throw new PublishResultUnconfirmed(publicationId, error) }
    } catch (error) {
      const warnings: string[] = []
      if (uploadToken !== undefined) {
        try { await remote(identity, deadline, { action: 'version.publish.abort', id: publicationId, version, objectKey: ticket.objectKey, uploadToken }) }
        catch (cleanup) {
          const warning = `发布异常后撤销上传令牌未完成：${cleanup instanceof Error ? cleanup.message : String(cleanup)}`
          warnings.push(warning)
          try { options.warn(warning) } catch (logging) { warnings.push(`警告记录未完成：${logging instanceof Error ? logging.message : String(logging)}`) }
        }
      }
      if (error instanceof PublishResultUnconfirmed) error.warnings.push(...warnings)
      else if (warnings.length) throw new Error([error instanceof Error ? error.message : String(error), ...warnings].join('；'), { cause: error })
      throw error
    }
  }
  async function publish(input: LocalPublishInput): Promise<PublishReceipt> {
    if (!isResourceId(input.localId) || !isResourceVersion(input.version) || !/^[a-f0-9]{64}$/.test(input.reviewedPackageSha256) || !/^[a-f0-9]{64}$/.test(input.sourceFingerprint) || typeof input.createCopy !== 'boolean' || input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 2048)) throw new Error('发布请求缺少有效来源、版本、已核对包摘要或副本确认')
    if (input.identity === undefined) throw new Error('发布请求缺少本次账号与服务身份')
    const identity = await identityFor(input.identity), target = checkedTarget(input.target), deadline = Date.now() + operationBudgetMs
    const locks = join(options.dataDir, 'publish-locks'); await mkdir(locks, { recursive: true, mode: 0o700 })
    const release = await acquireFileLock(join(locks, `${input.localId}.lock`), { waitMs: 1 })
    let releaseTarget: (() => Promise<void>) | undefined
    let releaseIntent: (() => Promise<void>) | undefined
    let intent: McpPublication | undefined
    let createdTarget: PublishedResource | undefined
    let receipt: PublishReceipt | undefined
    let failure: unknown
    try {
      const inventory = await local.capture(), source = resourceIdentity(inventory, input.localId), facts = await publicOptions(identity, deadline)
      if (source.resource.payload.kind === 'mcp' && source.resource.payload.distribution && facts.mcpDistributionVersion !== 1) throw new Error('资源服务尚不支持程序型 MCP，请升级资源服务后发布')
      const { publication, reviewed } = targetIn(facts, target, source.resource)
      const policy = publishingPolicy(inventory, input.localId, publication?.id)
      if (!policy.allowed) throw new Error(policy.reason)
      if (policy.needsCopy !== input.createCopy || sourceFingerprint(source, reviewed) !== input.sourceFingerprint) throw new Error('发布目标、归属、共享范围或来源在核对后已变化，请重新准备发布并核对')
      if (publication?.versions.some(release => release.version === input.version)) throw new Error('版本号已存在，请返回修改版本号')
      const { snapshot, bundle, operation } = await preparedContent(inventory, source, reviewed, identity, policy.needsCopy, input.selection)
      const raw = JSON.stringify(bundle)
      operation?.requireReview(input.reviewedPackageSha256)
      if (needsSkillPathV2(bundle) && facts.skillPathVersion !== 2) throw new Error('所选文件需要新版 Skill 路径支持，请升级资源服务后再发布')
      if (Buffer.byteLength(raw) > clientPackageMaximumBytes) throw new Error('发布包超过客户端大小上限')
      if (sha256(raw) !== input.reviewedPackageSha256) throw new Error('资源内容在核对后已变化，请重新核对后再发布')
      if (source.resource.category === 'mcp') {
        const owner = transferOwner(identity)
        const destination = sha256(JSON.stringify([reviewed.owner.kind === 'personal' ? ['personal',reviewed.owner.subject] : ['group',reviewed.owner.groupId], source.resource.name]))
        releaseIntent = await acquireFileLock(join(locks, 'mcp-' + destination + '.lock'), { waitMs: 1 })
        if (blockedByPending(await pending.list(), identity, source.resource.name, reviewed)) throw new Error(pendingReason)
        intent = { operationId: randomUUID(), owner, service: sha256(identity.serviceBindingId), name: source.resource.name, target: reviewed, version: input.version,
          sha256: input.reviewedPackageSha256, sourceId: input.localId, sourceRevision: source.resource.revision, sourceKey: sha256(source.key),
          localId: snapshot ? randomUUID() : input.localId, localRevision: snapshot ? sha256(JSON.stringify(snapshot.definition)) : source.resource.revision,
          ...(snapshot?.birth ? { birth: snapshot.birth } : {}), phase: 'creating', history: 'pending' }
        if (reviewed.kind === 'new') await pending.save(intent.operationId, intent)
      }
      if (reviewed.kind === 'new') {
        remaining(deadline, 25_000)
        try { createdTarget = checkedPublication(await remote(identity, deadline, { action: 'resource.create', expectAbsent: true, owner: reviewed.owner, visibility: reviewed.visibility, name: source.resource.name, category: source.resource.category, toolType: source.resource.toolType })) }
        catch (error) { throw new PublishResultUnconfirmed(undefined, error) }
      }
      const actual = createdTarget ?? publication
      if (!actual || !matches(source.resource, actual)) throw new Error(targetChanged)
      const reviewedTarget = { id: reviewed.kind === 'existing' ? reviewed.id : actual.id, owner: reviewed.owner, visibility: reviewed.visibility }
      if (!samePublication(actual, reviewedTarget)) throw new Error(targetChanged)
      releaseTarget = await acquireFileLock(join(locks, `target-${actual.id}.lock`))
      const current = await local.capture(), fresh = resourceIdentity(current, input.localId), finalPolicy = publishingPolicy(current, input.localId, actual.id)
      if (!finalPolicy.allowed || finalPolicy.needsCopy !== input.createCopy || sourceFingerprint(fresh, reviewed) !== input.sourceFingerprint) throw new Error(finalPolicy.reason ?? '发布来源在提交前已变化，请重新准备')
      const published = await upload(reviewedTarget, input.version, bundle, identity, deadline, input.note, async () => {
        if (intent) {
          intent.target = existingTarget(actual)
          intent.phase = 'submitting'
          await pending.save(intent.operationId, intent)
        }
      })
      const warnings: string[] = []
      if (input.selection) skillFiles.close(input.selection.operationId)
      let localLink: 'recorded' | 'failed' = 'recorded', accountHistory: 'recorded' | 'failed' = 'recorded'
      let publishedLocalId: string | undefined, createdCopy: Extract<PublishReceipt, {state: 'published'}>['createdCopy']
      try {
        if (intent) {
          intent.phase = 'published'
          await pending.save(intent.operationId, intent)
          const latest = await local.capture(), current = resourceIdentity(latest, intent.sourceId)
          const policy = publishingPolicy(latest, intent.sourceId, published.id)
          if (!policy.allowed || policy.needsCopy !== input.createCopy || current.resource.revision !== intent.sourceRevision || sha256(current.key) !== intent.sourceKey) {
            throw new Error('发布期间原卡或维护关系已变化，未自动补建')
          }
        }
        let linked = source
        if (snapshot) {
          const copy = await local.commitCapturedCopy(snapshot, intent?.localId)
          if (intent) {
            if (copy.resource.id !== intent.localId || copy.resource.revision !== intent.localRevision) throw new Error('维护副本与确认的卡号或内容不匹配')
            intent.cardCommitted = true
            await pending.save(intent.operationId, intent)
          }
          createdCopy = { id: copy.resource.id, name: copy.resource.name, state: copy.state }; warnings.push(...copy.warnings)
          linked = resourceIdentity(await local.capture(), copy.resource.id)
          if (linked.resource.revision !== copy.resource.revision) throw new Error('维护副本在关联前已变化，请核实已发布内容')
        }
        await local.recordPublished({ publicationId: published.id, version: input.version, localId: linked.resource.id }, { resourceRevision: linked.resource.revision, sourceKey: linked.key, packageSha256: input.reviewedPackageSha256 })
        publishedLocalId = linked.resource.id
        if (intent) intent.phase = 'linked'
      }
      catch (error) { localLink = 'failed'; warnings.push(`线上已发布，本机关联未完成：${error instanceof Error ? error.message : String(error)}`) }
      try {
        const ack = await remote(identity, deadline, { action: 'acquisition.record', kind: 'published', publicationId: published.id, version: input.version, name: published.name, category: published.category })
        if (intent && (!ack || typeof ack !== 'object' || Array.isArray(ack) || Object.keys(ack).length)) throw new Error('账号历史登记结果未确认')
      }
      catch (error) { accountHistory = 'failed'; warnings.push(`线上已发布，账号历史登记未完成：${error instanceof Error ? error.message : String(error)}`) }
      if (intent) {
        intent.history = accountHistory
        try {
          if (localLink === 'recorded' && accountHistory === 'recorded') await pending.clear(intent.operationId)
          else await pending.save(intent.operationId, intent)
        } catch (error) { warnings.push('线上已发布，本机待办状态未能保存：' + (error instanceof Error ? error.message : String(error))) }
      }
      receipt = { state: 'published', publication: published, version: input.version, localId: input.localId, ...(publishedLocalId ? { publishedLocalId } : {}), ...(createdCopy ? { createdCopy } : {}), localLink, accountHistory, warnings }
    } catch (error) {
      if (error instanceof PublishResultUnconfirmed) {
        receipt = { state: 'unconfirmed', ...(error.publicationId ? { publicationId: error.publicationId } : {}), version: input.version, localId: input.localId, message: error.message, warnings: error.warnings }
      } else if (createdTarget) receipt = { state: 'draft-created', publicationId: createdTarget.id, version: input.version, localId: input.localId, message: `发布目标已创建或复用（${createdTarget.id}），本次版本未确认发布：${error instanceof Error ? error.message : String(error)}。请到我的发布核实并使用重试发布`, warnings: [] }
      else failure = error
    } finally {
      if (intent && receipt?.state !== 'unconfirmed' && receipt?.state !== 'published') {
        try { await pending.clear(intent.operationId) }
        catch (error) {
          if (receipt) receipt.warnings.push('未发布操作的本机待办清理失败，请核对后结束补建')
          else failure = new AggregateError([failure,error], '发布及待办清理未完成，请核实后操作')
        }
      }
      for (const unlock of [releaseTarget, releaseIntent, release]) {
        if (!unlock) continue
        try { await unlock() }
        catch (error) {
          const warning = `发布操作锁释放未完成：${error instanceof Error ? error.message : String(error)}`
          if (receipt) receipt.warnings.push(warning)
          else failure = new AggregateError([failure, error], `${failure instanceof Error ? failure.message : String(failure)}；${warning}`)
        }
      }
    }
    if (failure) throw failure
    return receipt!
  }
  async function reconcilePublication(operationId: string, abandon = false) {
    const identity = await identityFor(), deadline = Date.now() + operationBudgetMs
    const requireIntent = async () => {
      const item = await pending.get(operationId)
      if (!item || item.owner !== transferOwner(identity)) throw new Error('发布待办已变化或不属于当前账号和服务')
      return item
    }
    const initial = await requireIntent()
    const locks = join(options.dataDir, 'publish-locks')
    const unlock = await acquireFileLock(join(locks, initial.sourceId + '.lock'), { waitMs: 1 })
    let unlockTarget: (() => Promise<void>) | undefined
    try {
      const item = await requireIntent()
      if (abandon) {
        await pending.clear(operationId)
        return { message: '本机补建已结束，已有卡片和线上发布均保留。' }
      }
      const target = item.target
      if (target.kind === 'existing') unlockTarget = await acquireFileLock(join(locks, 'target-' + target.id + '.lock'), { waitMs: 1 })
      const facts = await publicOptions(identity, deadline)
      const publication = facts.publications.find(row => target.kind === 'existing' ? row.id === target.id
        : row.category === 'mcp' && row.name === item.name && sameOwner(row.owner, target.owner))
      if (!publication || publication.name !== item.name || publication.category !== 'mcp' || !sameOwner(publication.owner, target.owner)
        || !sameVisibility(publication.visibility, target.visibility)) throw new Error('发布目标不存在、归属已变化或当前账号已无维护权限')
      const version = publication.versions.find(entry => entry.version === item.version)
      if (item.phase === 'creating' || item.phase === 'submitting') {
        const result = !version ? publication.status === 'draft' ? '已查到草稿，未查到本次版本。' : '未查到本次版本。'
          : version.sha256 !== item.sha256 ? '线上已有同名版本，但包内容不同。' : '线上存在同版同包，但无法证明由本次请求提交。'
        return { message: result + '仍待核对，未补建卡片或关联，也未重新发布。' }
      }
      if (target.kind !== 'existing' || publication.status !== 'published' || !version || version.withdrawn || version.sha256 !== item.sha256) throw new Error('原发布版本已不可用或内容已变化，不能补建')
      const verifyAuthority = async () => {
        const latest = (await publicOptions(identity, deadline)).publications.find(row => row.id === target.id)
        if (!latest || !samePublication(latest, target) || latest.status !== 'published' || !latest.versions.some(row => !row.withdrawn && row.version === item.version && row.sha256 === item.sha256)) throw new Error('发布目标或维护权限已变化，请重新核实')
      }
      const inventory = await local.capture()
      const owner = publicationBinding(inventory, publication.id)
      if (owner && owner !== item.localId) throw new Error('另一张本机卡已维护该发布物，不能接管')
      const record = inventory.published.find(row => row.localId === item.localId)
      const linked = record?.publicationId === publication.id && record.version === item.version && record.sha256 === item.sha256 && record.localRevision === item.localRevision
      const existing = inventory.catalog.resources.find(card => card.id === item.localId)
      if (existing && (existing.revision !== item.localRevision || existing.name !== item.name || existing.category !== 'mcp')) throw new Error('维护卡已变化，停止补建')
      if (item.phase === 'linked' && (!linked || !existing)) throw new Error('发布关联已变化，不能重建')
      if (!linked) {
        const source = resourceIdentity(inventory, item.sourceId)
        if (source.resource.revision !== item.sourceRevision || sha256(source.key) !== item.sourceKey) throw new Error('原卡或其来源已变化，停止补建')
        if (item.localId !== item.sourceId && !existing) {
          if (item.cardCommitted) throw new Error('之前创建的维护卡已被移除，不能自动重建')
          const bundle = checkedPackage(await options.download(publication.id, item.version, item.sha256, version.bytes, identity, remaining(deadline)))
          if (sha256(JSON.stringify(bundle)) !== item.sha256 || sha256(JSON.stringify(bundle.definition)) !== item.localRevision ||
            bundle.definition.category !== 'mcp' || bundle.definition.name !== item.name) throw new Error('下载内容与确认的维护副本不一致')
          await verifyAuthority()
          const current = await local.capture(), latest = resourceIdentity(current, item.sourceId)
          if (latest.resource.revision !== item.sourceRevision || sha256(latest.key) !== item.sourceKey || publicationBinding(current, publication.id)) throw new Error('原卡或维护关系在核对期间发生变化，未创建副本')
          await local.commitCapturedCopy({ definition: bundle.definition, files: bundle.files, birth: item.birth }, item.localId)
          item.cardCommitted = true
          await pending.save(operationId, item)
        }
        const fresh = await local.capture(), check = resourceIdentity(fresh, item.sourceId), current = resourceIdentity(fresh, item.localId)
        if (check.resource.revision !== item.sourceRevision || sha256(check.key) !== item.sourceKey || current.resource.revision !== item.localRevision ||
          item.localId !== item.sourceId && (current.published || current.subscription || current.acquired)) throw new Error('本机来源、维护卡或关联已变化，未覆盖')
        await verifyAuthority()
        await local.recordPublished({ publicationId: publication.id, version: item.version, localId: item.localId },
          { resourceRevision: item.localRevision, sourceKey: current.key, packageSha256: item.sha256 })
      }
      item.phase = 'linked'
      await pending.save(operationId, item)
      if (item.history !== 'recorded') {
        const key = 'published:' + publication.id
        const history = checkedRestoreHistoryPage(await remote(identity, deadline, { action: 'acquisition.list', view: 'restore', key }))
        const previous = history.rows.find(row => row.key === key)
        if (previous && previous.record.version !== item.version) throw new Error('本机关联已完成，账号历史存在其他版本，未覆盖')
        if (!previous) {
          const ack = await remote(identity, deadline, { action: 'acquisition.record', kind: 'published', publicationId: publication.id, version: item.version, name: item.name, category: 'mcp' })
          if (!ack || typeof ack !== 'object' || Array.isArray(ack) || Object.keys(ack).length) throw new Error('本机关联已完成，账号历史登记结果未确认')
        }
        item.history = 'recorded'
        await pending.save(operationId, item)
      }
      await pending.clear(operationId)
      return { message: '本机发布关联和账号历史已核实。' }
    } finally {
      try { await unlockTarget?.() } finally { await unlock() }
    }
  }
  return { prepare, publish, reconcilePublication }
}

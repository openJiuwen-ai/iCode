// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { checkedResourcePageQuery, checkedResourcePageMeta, type CatalogPageQuery, type ResourcePage } from '../shared/pagination.js'
import type { ClientRequestIdentity, CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { checkedRestoreHistoryPage, type AcquisitionRemovalReceipt, type PublishedResource, type ResourceCommand, type ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import { checkedPackage, sha256 } from '../shared/validation.js'
import { checkedConflictResolution, checkedUpdateBasis, isResourceVersion, type RestoreContentTarget, type AcquisitionBasis, type AcquisitionTarget, type AcquisitionResult, type ConflictResolution, type MarketList, type RestoreResult, type UpdateBasis, type ResourceBrowseState } from '../shared/local-resource-contract.js'
import { acquisitionTarget, assertRestoreContentTarget, assertUpdateBasis, assertUpdateCommand, pendingApplicationCount, projectMarketAcquisition, projectSquareAcquisition, resourceInventoryIndex, resolveUpdateSource } from './resource-policy.js'
import { LocalAcquisitionCommitError, type localResourceLibrary } from './local.js'
import { requireMcpLifecycle } from './mcp-lifecycle.js'

type Entry = { resource: PublishedResource; bundle: ResourcePackage; version: string }
export type ObtainInput = { action: 'resource.inspect' | 'resource.obtain'; id: string; version: string; updateBasis?: UpdateBasis; restoreTarget?: RestoreContentTarget; conflictResolution?: ConflictResolution }
export type SubscribeInput = { action: 'resource.subscribe'; kind?: 'mcp' | 'skill'; remoteId: string; skillId?: string; publisherId?: string; version?: string; updateBasis?: UpdateBasis; restoreTarget?: RestoreContentTarget; conflictResolution?: ConflictResolution }
export interface RestoreInput { action: 'acquisition.restore'; key: string; expectedAcquisitionRevision: string; conflictResolution?: ConflictResolution }
const reason = (error: unknown) => error instanceof Error ? error.message : String(error)
const facts = () => ({ contractVersion: 1 as const, guard: 'acquisition-v1' as const, warnings: [] as string[], copies: [] as Array<{ id: string; name: string }> })
const marketSource = (kind: unknown) => { if (kind === undefined || kind === 'mcp') return 'mcp-market' as const; if (kind === 'skill') return 'skill-market' as const; throw new Error('无效的市场类别') }
const ack = (value: unknown) => { if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length) throw new Error('账号获取记录登记结果未确认') }

export function resourceAcquisition(port: ResourceBrowseState & {
  local: ReturnType<typeof localResourceLibrary>
  remote(command: ResourceCommand): Promise<unknown>
  peer: CallClientPlugin
  identity(): Promise<ClientRequestIdentity>
  download(id: string, version: string, sha256: string, bytes: number): Promise<ResourcePackage>
  hasMarketPlugin?(source: 'mcp-market' | 'skill-market'): boolean
}) {
  const { local, remote, libraryUpgrade } = port
  const inventoryForBrowse = async () => libraryUpgrade ? 'upgrade-required' as const : local.readInventory()
  const validate = (input: object) => { if (Object.hasOwn(input, 'force')) throw new Error('不再接受裸 force，请重新获取冲突范围并确认覆盖') }
  const squarePage = async () => {
    const items = await remote({ action: 'catalog.list' })
    if (!Array.isArray(items)) throw new Error('资源广场回复无效')
    return projectSquareAcquisition(items, await local.readInventory())
  }
  const squarePaged = async (input: CatalogPageQuery) => {
    const query = checkedResourcePageQuery(input, true)
    const result = await remote({ action: 'catalog.page', query }) as ResourcePage<PublishedResource>
    if (!result || !Array.isArray(result.items)) throw new Error('资源广场分页回复无效')
    const pagination = checkedResourcePageMeta(result.pagination, result.items.length)
    return { ...projectSquareAcquisition(result.items, await inventoryForBrowse()), pagination, libraryUpgrade }
  }
  const squareDetail = async (id: string) => {
    const item = await remote({ action: 'resource.detail', id }) as PublishedResource
    if (!item || item.id !== id || !Array.isArray(item.versions)) throw new Error('资源详情回复无效')
    return projectSquareAcquisition([item], await inventoryForBrowse())
  }
  const marketPage = async (command: { kind?: 'mcp' | 'skill'; keyword?: string; page?: number; pageSize?: number }) => {
    const source = marketSource(command.kind)
    if (port.hasMarketPlugin && !port.hasMarketPlugin(source)) {
      return { state: 'unavailable' as const, message: `市场插件 ${source} 未安装或未启用`, contractVersion: 1 as const, guard: 'acquisition-page-v1' as const, libraryUpgrade }
    }
    let reply: MarketList
    try { reply = await port.peer(source, { ...command, action: 'market.list' }) as MarketList }
    catch (error) { reply = { state: 'unavailable', message: reason(error) } }
    if (!reply || !['ok','unavailable','unauthenticated','not-configured'].includes(reply.state) || reply.state === 'ok' && !Array.isArray(reply.items) || reply.state !== 'ok' && typeof reply.message !== 'string') throw new Error('企业市场回复无效')
    if (reply.state !== 'ok') return { ...reply, contractVersion:1 as const, guard:'acquisition-page-v1' as const, libraryUpgrade }
    return { ...projectMarketAcquisition(reply, source, await inventoryForBrowse()), libraryUpgrade }
  }
  async function execute(entries: Entry[], identity: ClientRequestIdentity, channel: string, command: ObtainInput | SubscribeInput, subscription?: { source: 'mcp-market' | 'skill-market'; remoteId: string; skillId?: string; publisherId?: string }, credentials: string[] = [], warnings: string[] = []): Promise<AcquisitionResult> {
    if (entries.some(entry => entry.bundle.definition.payload.kind === 'mcp' && entry.bundle.definition.payload.distribution)) await requireMcpLifecycle(port.peer)
    const result = facts(); result.warnings.push(...warnings)
    const inventory = await local.capture(), index = resourceInventoryIndex(inventory)
    if (command.restoreTarget) {
      const target = assertRestoreContentTarget(inventory, command.restoreTarget)
      const card = index.resources.get(target.localId)
      const incoming = entries.at(-1)?.bundle.definition.payload
      if (card?.category === 'mcp' && card.payload.kind === 'mcp' && (card.payload.distribution?.type === 'bundle' || incoming?.kind === 'mcp' && incoming.distribution?.type === 'bundle')) {
        if (command.conflictResolution) throw new Error('修复 MCP 原件不覆盖卡片，不接受冲突处理请求')
        const entry = entries.at(-1)!
        const market = index.subscriptions.get(target.localId)?.[0]
        if (market?.source !== subscription?.source || market?.remoteId !== subscription?.remoteId || market?.publisherId !== subscription?.publisherId) throw new Error('修复来源与市场订阅不一致')
        const updated = await local.repairOriginal(target, entry.resource, entry.bundle, entry.version)
        result.warnings.push(...updated.warnings)
        return { ...result, state: 'ok', localId: target.localId, version: entry.version, acquired: [{ id: entry.resource.id, version: entry.version }], credentials: [],
          pendingSync: { state: 'known', count: pendingApplicationCount(updated, target.localId) },
          accountHistory: { state: 'unchanged', kind: market ? 'market' : index.published.has(target.localId) ? 'published' : 'shared' } }
      }
    }
    const targets = entries.map((entry,i) => {
      if (command.restoreTarget && i === entries.length - 1) {
        const target = assertRestoreContentTarget(inventory, command.restoreTarget)
        if (target.publicationId !== entry.resource.id || target.version !== entry.version || target.sha256 !== entry.resource.versions.find(item => item.version === entry.version)?.sha256) throw new Error('恢复包与已确认的卡片来源不符')
        return target
      }
      return acquisitionTarget(inventory, entry.resource.id, entry.version,index,subscription ? {source:subscription.source,remoteId:subscription.remoteId} : undefined)
    })
    const observations = new Map<string, Awaited<ReturnType<typeof local.checkContent>>>()
    for (const target of targets) if (target.localId && !observations.has(target.localId)) observations.set(target.localId, await local.checkContent(target.localId, inventory))
    for (const [i,target] of targets.entries()) {
      target.packageSha256 = entries[i]!.resource.versions.find(item => item.version === target.version)!.sha256
      if (target.localId) {
        const contentKey = observations.get(target.localId)!.contentKey
        if (target.contentKey !== undefined && target.contentKey !== contentKey) throw new Error('检查后的本机文件已变化，请重新操作')
        target.contentKey = contentKey
      }
    }
    const resolution = command.conflictResolution === undefined ? undefined : checkedConflictResolution(command.conflictResolution)
    const conflicts = [...new Map(entries.flatMap((entry,i) => {
      const target = targets[i]!, resource = target.localId ? index.resources.get(target.localId) : undefined
      const link = target.localId ? (index.acquired.get(target.localId)?.[0] ?? index.published.get(target.localId)?.[0]) : undefined
      const content = target.localId ? observations.get(target.localId) : undefined
      return link && resource && content && (content.changed || resource.revision !== link.localRevision) ? [[link.localId,{ id: subscription?.remoteId ?? entry.resource.id, name: entry.resource.name, category: entry.resource.category, localId:link.localId,version:link.version,nextVersion:entry.version,canCopy:content.canCopy,...(resource.payload.kind === 'mcp' && resource.payload.distribution?.type === 'bundle' ? { bundledMcp: true } : {}),...(content.problem ? {problem:content.problem,problemKind:content.problemKind} : {}) }] as const] : []
    })).values()]
    const basis: AcquisitionBasis = { channel, targets, conflicts }
    const targetKey = (target: AcquisitionTarget) => [target.publicationId,target.version,target.localId,target.sourceKey,target.market?.source ?? null,target.market?.remoteId ?? null,target.purpose ?? null,target.resourceRevision ?? null,target.sha256 ?? null,target.contentKey ?? null,target.packageSha256 ?? null]
    if (resolution && (resolution.basis.channel !== channel || JSON.stringify(resolution.basis.targets.map(targetKey)) !== JSON.stringify(targets.map(targetKey)) || JSON.stringify(resolution.basis.conflicts) !== JSON.stringify(conflicts))) throw new Error('确认后的本机文件、获取目标或资源包已变化，请重新核对')
    if (resolution?.choice === 'copy' && conflicts.some(conflict => !conflict.canCopy)) throw new Error('当前资源格式无法保存为副本；本次未恢复原文件')
    if (!resolution && conflicts.length) return { ...result,state:'conflict',basis,conflicts,conflict:subscription ? conflicts[0] : undefined,message:'本地资源已修改，请确认处理方式' }
    const written: Array<{id:string;version:string}> = []
    const advanced = new Map<string,AcquisitionTarget>()
    const remaining = new Map<string,number>()
    for (const entry of entries) remaining.set(entry.resource.id,(remaining.get(entry.resource.id) ?? 0)+1)
    let root: { localId: string; channel: 'shared' | 'published' } | undefined
    try {
      if (resolution?.choice === 'copy') for (const conflict of resolution.basis.conflicts) {
        const target = targets.find(item => item.localId === conflict.localId)
        if (!target) throw new Error('副本不在已确认的获取范围')
        const copied = await local.copy(conflict.localId, resolution.names?.[conflict.id] ?? `${conflict.name}-local`, target)
        result.copies.push({ id:copied.resource.id,name:copied.resource.name })
        if (copied.state !== 'completed') return { ...result,state:'partial',written,message:copied.warnings.join('；') }
      }
      for (const [i,entry] of entries.entries()) {
        remaining.set(entry.resource.id,remaining.get(entry.resource.id)!-1)
        try {
          const advancedTarget = advanced.get(entry.resource.id)
          const previous = targets[i]!.purpose === 'restore-content' && advancedTarget?.localId !== targets[i]!.localId ? undefined : advancedTarget
          const target = previous ? {...previous,version:entry.version,packageSha256:targets[i]!.packageSha256} : targets[i]!
          const force = !!resolution && !previous && conflicts.some(conflict => conflict.localId === target.localId)
          const saved = await local.obtain(entry.resource,entry.bundle,entry.version,{ identity, expectedTarget:target,force,dependency:i < entries.length-1,...(subscription?.source === 'mcp-market' ? {trustedContent:true} : {}),...(command.updateBasis && i === entries.length-1 && !previous ? {updateBasis:command.updateBasis} : {}),...(subscription ? {subscription} : {}),returnTarget:remaining.get(entry.resource.id)!>0 })
          if ('warnings' in saved && saved.warnings) result.warnings.push(...saved.warnings)
          if (saved.target) advanced.set(entry.resource.id,saved.target)
          written.push({id:entry.resource.id,version:entry.version})
          if (i === entries.length-1) root = saved
        } catch (error) {
          if (error instanceof LocalAcquisitionCommitError) { written.push({id:entry.resource.id,version:entry.version}); return {...result,state:'partial',written,message:reason(error)} }
          if (!written.length && !result.copies.length && (error as {code?:string}).code === 'local-modified') throw error
          return {...result,state:written.length || result.copies.length ? 'partial' : 'unconfirmed',written,message:`获取 ${entry.resource.name}@${entry.version} 未完成：${reason(error)}`}
        }
      }
      if (!root) throw new Error('获取结果缺少根资源')
      const entry = entries.at(-1)!
      const kind = subscription ? 'market' as const : root.channel
      let accountState: 'recorded' | 'unconfirmed' = 'recorded'
      try { ack(await remote(subscription ? {action:'acquisition.record',kind:'market',...subscription,version:entry.version,name:entry.resource.name,category:entry.resource.category} : {action:'acquisition.record',kind:root.channel,publicationId:entry.resource.id,version:entry.version,name:entry.resource.name,category:entry.resource.category})) }
      catch (error) { accountState = 'unconfirmed'; result.warnings.push(`账号获取记录登记结果未确认：${reason(error)}`) }
      let pendingSync: Extract<AcquisitionResult,{state:'ok'}>['pendingSync']
      try { pendingSync = {state:'known',count:pendingApplicationCount(await local.readInventory(),root.localId)} }
      catch (error) { pendingSync = {state:'unavailable',reason:reason(error)}; result.warnings.push(`已获取，待同步数量无法确认：${reason(error)}`) }
      return {...result,state:'ok',localId:root.localId,version:entry.version,acquired:written,credentials,pendingSync,accountHistory:{state:accountState,kind}}
    } catch (error) {
      if (result.copies.length || written.length) return {...result,state:'partial',written,message:reason(error)}
      if (resolution?.choice === 'copy') return {...result,state:'unconfirmed',written,message:reason(error)}
      throw error
    }
  }
  async function obtain(command: ObtainInput) {
    validate(command)
    if (typeof command.id !== 'string' || !command.id || !isResourceVersion(command.version)) throw new Error('请选择资源及版本')
    const updateBasis = command.updateBasis === undefined ? undefined : checkedUpdateBasis(command.updateBasis)
    if (command.restoreTarget) { if (updateBasis) throw new Error('内容恢复不能与检查更新混用'); assertRestoreContentTarget(await local.readInventory(), command.restoreTarget) }
    if (updateBasis) assertUpdateCommand(assertUpdateBasis(await local.readInventory(),updateBasis),updateBasis,command)
    const identity = await port.identity()
    const stack = new Set<string>(), resolved = new Map<string,Entry>()
    const visit = async (id: string, version: string, expectedTool?: string | null) => {
      const key = JSON.stringify([id,version])
      if (stack.has(key)) throw new Error('资源依赖存在循环')
      if (resolved.has(key)) return
      stack.add(key)
      const reply = await remote({action:'resource.get',id,version,contractVersion:2,mcpDistributionVersion:1,skillPathVersion:2}) as {resource:PublishedResource}
      if (!reply?.resource || reply.resource.id !== id || !Array.isArray(reply.resource.versions)) throw new Error('资源依赖响应无效')
      const release = reply.resource.versions.find(item => item.version === version)
      if (!release) throw new Error('资源依赖响应无效')
      if (reply.resource.status !== 'published' || release.withdrawn) throw new Error(`资源 ${reply.resource.name}@${version} 已下架或未上架，无法获取；请刷新后重新选择`)
      const bundle = await port.download(id,version,release.sha256,release.bytes)
      if (expectedTool && reply.resource.toolType && reply.resource.toolType !== expectedTool) throw new Error('资源依赖工具类型不兼容')
      if (!(command.restoreTarget && command.id === id && reply.resource.category === 'mcp')) {
        for (const dependency of bundle.dependencies) await visit(dependency.resourceId,dependency.version,reply.resource.toolType ?? expectedTool)
      }
      stack.delete(key); resolved.set(key,{resource:reply.resource,bundle,version})
    }
    await visit(command.id,command.version)
    const entries = [...resolved.values()]
    if (updateBasis) assertUpdateCommand(assertUpdateBasis(await local.readInventory(),updateBasis),updateBasis,command)
    if (command.action === 'resource.inspect') return entries.map(entry => ({resource:entry.resource,version:entry.version,files:entry.bundle.files.map(file => file.path),dependencies:entry.bundle.dependencies}))
    return execute(entries,identity,JSON.stringify(['square',command.id,command.version]),command)
  }
  async function subscribe(command: SubscribeInput): Promise<AcquisitionResult> {
    validate(command)
    if (!command.remoteId || typeof command.remoteId !== 'string') throw new Error('请选择市场条目')
    const source = marketSource(command.kind), category = source === 'skill-market' ? 'skill' as const : 'mcp' as const
    if (port.hasMarketPlugin && !port.hasMarketPlugin(source)) throw new Error(`市场插件 ${source} 未安装或未启用`)
    if (source === 'mcp-market' ? !command.publisherId || typeof command.publisherId !== 'string' || command.publisherId.length > 64 : !command.skillId || typeof command.skillId !== 'string' || command.skillId.length > 160) throw new Error(source === 'mcp-market' ? '市场条目缺少发布者信息，请刷新市场列表后重试' : '市场条目缺少 skillId，请刷新市场列表后重试')
    const updateBasis = command.updateBasis === undefined ? undefined : checkedUpdateBasis(command.updateBasis)
    if (command.restoreTarget) { if (updateBasis) throw new Error('内容恢复不能与检查更新混用'); assertRestoreContentTarget(await local.readInventory(), command.restoreTarget) }
    if (updateBasis) assertUpdateCommand(assertUpdateBasis(await local.readInventory(),updateBasis),updateBasis,command)
    const identity = await port.identity(), inventory = await local.capture(), index = resourceInventoryIndex(inventory)
    const matches = index.markets.get(JSON.stringify([source,command.remoteId])) ?? []
    if (matches.length > 1) throw new Error('市场来源关联了多个本机资源')
    const existing = matches[0]
    if (existing) {
      const policy = resolveUpdateSource(inventory,existing.localId,index)
      if (policy.state !== 'ready') throw new Error(policy.reason)
      if (existing.skillId !== command.skillId || existing.publisherId !== command.publisherId) throw new Error('市场来源地址已变化，请重新核对')
    }
    const fetched = await port.peer(source,{action:'package.fetch',id:source === 'skill-market' ? command.skillId : command.remoteId,...(source === 'mcp-market' ? {publisherId:command.publisherId} : {}),...(command.version !== undefined ? {version:command.version} : {})}) as {bundle:ResourcePackage;version:string}
    if (!fetched || !isResourceVersion(fetched.version) || command.version !== undefined && fetched.version !== command.version) throw new Error('市场返回版本与请求目标不符')
    const bundle = checkedPackage(fetched.bundle,source === 'mcp-market' ? {trustedContent:true} : undefined)
    if (bundle.definition.category !== category || bundle.definition.toolType !== null) throw new Error('市场资源包类型不匹配')
    const payload = bundle.definition.payload
    const credentials = payload.kind === 'mcp' ? [...new Set(Object.values({...payload.env,...payload.headers}).flatMap(value => /^\$\{credential:([\p{L}_][\p{L}\p{N}_]*)\}$/u.exec(value)?.[1] ?? []))] : []
    const warnings = payload.kind === 'mcp' ? Object.entries({...payload.env,...payload.headers}).filter(([name,value]) => !/^\$\{(?:credential|parameter):/.test(value) && /token|secret|key|password|passwd|credential|authorization|cookie|cert/i.test(name)).map(([name]) => `${name} 使用字面值且疑似为密钥，请确认来源可信`) : []
    const raw = JSON.stringify(bundle), resource: PublishedResource = {id:existing?.publicationId ?? randomUUID(),owner:{kind:'personal',subject:identity.subject},visibility:{kind:'private'},name:bundle.definition.name,category,toolType:null,status:'published',versions:[{version:fetched.version,sha256:sha256(raw),bytes:Buffer.byteLength(raw),credentialRefs:credentials,createdAt:new Date().toISOString()}],createdAt:new Date().toISOString()}
    if (updateBasis) assertUpdateCommand(assertUpdateBasis(await local.readInventory(),updateBasis),updateBasis,command)
    return execute([{resource,bundle,version:fetched.version}],identity,JSON.stringify([source,command.remoteId,command.skillId ?? null,command.publisherId ?? null,fetched.version]),command,{source,remoteId:command.remoteId,...(command.skillId ? {skillId:command.skillId} : {}),...(command.publisherId ? {publisherId:command.publisherId} : {})},credentials,warnings)
  }
  async function restore(command: RestoreInput): Promise<RestoreResult> {
    try {
      validate(command)
      if (typeof command.key !== 'string' || !command.key || !/^v1:[a-f0-9]{64}$/.test(command.expectedAcquisitionRevision)) throw new Error('恢复历史条件无效，请重新读取')
      const page = checkedRestoreHistoryPage(await remote({action:'acquisition.list',view:'restore',key:command.key}))
      const row = page.rows.find(item => item.key === command.key)
      if (!row || row.acquisitionRevision !== command.expectedAcquisitionRevision) throw new Error('获取历史已变化，请重新核对')
      if (!row.restore.enabled) throw new Error(row.restore.reason)
      const record = row.record, resolution = command.conflictResolution ? {conflictResolution:command.conflictResolution} : {}
      const result = record.kind === 'market' ? await subscribe({action:'resource.subscribe',kind:record.source === 'skill-market' ? 'skill' : 'mcp',remoteId:record.remoteId,skillId:record.skillId,publisherId:record.publisherId,version:record.version,...resolution}) : await obtain({action:'resource.obtain',id:record.publicationId,version:record.version,...resolution}) as AcquisitionResult
      if (result.state === 'ok' && record.kind === 'published' && result.accountHistory.kind === 'shared' && result.accountHistory.state === 'recorded') {
        try {
          const receipt = await remote({action:'acquisition.remove-if-current',key:row.key,expectedAcquisitionRevision:row.acquisitionRevision}) as AcquisitionRemovalReceipt
          if (!receipt || receipt.key !== row.key || !['removed','already-absent','changed'].includes(receipt.state)) throw new Error('历史清理结果未确认')
          if (receipt.state === 'changed') result.warnings.push('已恢复，原发布历史已有新记录，已保留')
        } catch (error) { result.warnings.push(`已恢复，历史整理结果未确认：${reason(error)}`) }
      }
      return result
    } catch (error) { return {state:'failed',message:reason(error)} }
  }
  return {squarePage,squarePaged,squareDetail,marketPage,obtain,subscribe,restore}
}

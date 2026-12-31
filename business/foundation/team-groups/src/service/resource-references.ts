// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { store } from './store.js'
import { createHash, randomUUID } from 'node:crypto'
import type { PluginCaller, PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import { groupResourceCatalogueEntry, type GroupResourceInitialization, type GroupResourceReference, type GroupResourceCommand } from '../contract.js'

const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
const reference = (input: unknown): GroupResourceReference => {
  const value = input as GroupResourceReference
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'groupId,kind,name,requiredMemberIds,resourceId,revision'
    || typeof value.resourceId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value.resourceId) || !uuid(value.groupId)
    || typeof value.kind !== 'string' || !value.kind.trim() || value.kind.length > 40 || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 200
    || !Number.isSafeInteger(value.revision) || value.revision < 1 || !Array.isArray(value.requiredMemberIds) || !value.requiredMemberIds.length || value.requiredMemberIds.length > 200
    || value.requiredMemberIds.some(id => !uuid(id)) || new Set(value.requiredMemberIds).size !== value.requiredMemberIds.length) return fail(400, 'invalid group resource reference')
  return { resourceId: value.resourceId, groupId: value.groupId, kind: value.kind, name: value.name, revision: value.revision, requiredMemberIds: [...value.requiredMemberIds].sort() }
}

export function resourceCatalogueDigest(references: GroupResourceReference[]): string {
  const hash = createHash('sha256')
  for (const value of [...references].sort((a, b) => a.resourceId < b.resourceId ? -1 : a.resourceId > b.resourceId ? 1 : 0)) hash.update(groupResourceCatalogueEntry(reference(value)))
  return hash.digest('hex')
}

export function groupResourceIndex(db: PluginDatabase) {
  const provider = (caller?: PluginCaller): string => {
    if (!caller || !/^[a-z][a-z0-9-]{0,127}$/.test(caller.componentId)) return fail(403, 'resource references require their host-resolved provider')
    return caller.componentId
  }
  const ready = async (tx: PluginDatabaseTransaction, id: string) => {
    if (!(await store(tx).query<{ ready: boolean }>('providerReady', [id])).rows[0]?.ready) return fail(503, '团队关联资源尚未完成核验，请稍后重试。')
  }
  const checkMembers = async (tx: PluginDatabaseTransaction, value: GroupResourceReference, subject?: string) => {
    const row = (await store(tx).query<{ owner_user_id: string; members: string[] }>('resourceMembers', [value.groupId])).rows[0]
    if (!row) return fail(409, `关联${value.kind}“${value.name}”的团队不存在，请联系管理员核查。`)
    const members = new Set([row.owner_user_id, ...row.members])
    if (subject && !members.has(subject)) return fail(403, 'current team membership is required')
    if (value.requiredMemberIds.some(id => !members.has(id))) return fail(409, `${value.kind}“${value.name}”的负责人已不在团队内，请联系管理员核查。`)
  }
  const protect = async (tx: PluginDatabaseTransaction, id: string, value: GroupResourceReference) => {
    const old = (await store(tx).query<{ group_id: string; protected_members: string[] }>('priorReference', [id, value.resourceId])).rows[0]
    if (old && old.group_id !== value.groupId) return fail(409, 'resource cannot move across teams')
    const fence = randomUUID()
    await store(tx).query('protect',
    [id, value.resourceId, value.groupId, JSON.stringify(value), [...new Set([...(old?.protected_members ?? []), ...value.requiredMemberIds])], fence])
    return { fence }
  }
  return {
    async expect(providers: string[], reset = false, signal?: AbortSignal) {
      if (!Array.isArray(providers) || providers.length > 200 || new Set(providers).size !== providers.length || providers.some(id => !/^[a-z][a-z0-9-]{0,127}$/.test(id))) return fail(400, 'invalid initialization provider set')
      await db.transaction(async tx => {
        await store(tx).query('readDirectory')
        for (const id of providers) await store(tx).query('expect', [id, randomUUID(), createHash('sha256').digest('hex'), reset])
      }, { signal })
    },
    async call(input: GroupResourceCommand, caller?: PluginCaller) {
      const id = provider(caller), value = reference(input.reference)
      if (Object.keys(input).sort().join(',') !== (input.action === 'resource.protect' ? 'action,reference' : 'action,fence,reference') || input.action === 'resource.confirm' && !uuid(input.fence)) return fail(400, 'invalid resource reference operation')
      return db.transaction(async tx => {
        await store(tx).query('lockProvider', [id])
        await ready(tx, id)
        await checkMembers(tx, value)
        if (input.action === 'resource.protect') return protect(tx, id, value)
        const result = await store(tx).query('confirm', [id, value.resourceId, input.fence, value.requiredMemberIds, JSON.stringify(value)])
        if (result.rowCount !== 1) return fail(409, 'resource reference protection changed; retry the original operation')
        return { confirmed: true }
      })
    },
    async initialize(input: GroupResourceInitialization, caller: PluginCaller, signal?: AbortSignal) {
      const id = provider(caller)
      if (!uuid(input.token)) return fail(400, 'invalid resource catalogue token')
      return db.transaction(async tx => {
        await store(tx).query('lockProvider', [id])
        if (input.action === 'resources.begin') {
          if (Object.keys(input).sort().join(',') !== 'action,count,digest,token' || !Number.isSafeInteger(input.count) || input.count < 0 || input.count > 100_000 || !/^[a-f0-9]{64}$/.test(input.digest)) return fail(400, 'invalid resource catalogue declaration')
          await store(tx).query('declare', [id, input.token, input.count, input.digest])
          await store(tx).query('clearCatalogue', [id])
          return { ready: false }
        }
        const declaration = (await store(tx).query<{ token: string; expected_count: number; expected_digest: string }>('declaration', [id])).rows[0]
        if (declaration?.token !== input.token) return fail(409, 'resource catalogue initialization changed')
        if (input.action === 'resources.page') {
          if (Object.keys(input).sort().join(',') !== 'action,references,token' || !Array.isArray(input.references) || input.references.length > 200) return fail(400, 'invalid resource catalogue page')
          for (const item of input.references) {
            const value = reference(item)
            await protect(tx, id, value)
            await store(tx).query('saveCatalogue', [id, value.resourceId, JSON.stringify(value)])
          }
          return { received: input.references.length }
        }
        if (input.action !== 'resources.complete' || Object.keys(input).sort().join(',') !== 'action,token') return fail(400, 'invalid resource catalogue completion')
        const catalogue = (await store(tx).query<{ document: GroupResourceReference }>('catalogue', [id])).rows.map(row => reference(row.document))
        if (catalogue.length !== declaration.expected_count || resourceCatalogueDigest(catalogue) !== declaration.expected_digest) return fail(409, 'resource catalogue is incomplete')
        for (const value of catalogue) {
          try { await checkMembers(tx, value) }
          catch (error) { throw new Error(`resource catalogue integrity failed: provider=${id} resource=${value.resourceId} group=${value.groupId}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }) }
        }
        const obsolete = (await store(tx).query('obsolete', [id])).rows[0]
        if (obsolete) return fail(409, 'resource catalogue omits a protected resource; explicit reconciliation is required')
        const discarded = await store(tx).query('discard', [id])
        await store(tx).query('synchronize', [id])
        await store(tx).query('activate', [id])
        return { ready: true, count: catalogue.length, discardedPreparations: discarded.rowCount }
      }, { signal })
    },
    async assertLifecycle(tx: PluginDatabaseTransaction, groupId: string, memberId?: string) {
      if ((await store(tx).query('unready')).rows.length) return fail(503, '团队关联资源尚未完成核验，暂不能删除团队或退出、移除成员。')
      const rows = (await store(tx).query<{ document: GroupResourceReference; pending: boolean }>('protectedResources', [groupId, memberId ?? null])).rows
      if (!rows.length) return
      const names = rows.slice(0, 5).map(row => { const value = reference(row.document); return `${value.kind}“${value.name}”` }).join('、') + (rows.length > 5 ? '等' : '')
      return fail(409, memberId ? `请先将负责的${names}移交给团队内其他成员，再退出或移除成员。` : `团队仍关联${names}，无法删除。`)
    },
  }
}

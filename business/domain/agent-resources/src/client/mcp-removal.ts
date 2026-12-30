// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { checkedRestoreHistoryPage, type AcquisitionRemovalReceipt, type ResourceCommand } from '@icode-teams/internal-agent-domain/agent-resources'
import type { ResourceRemovalPlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/application-outcome-contract'
import { ProgramBusyError } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { localResourceLibrary } from './local.js'
import { mcpDeletionNotice, type McpRemovalChoice } from '../shared/local-resource-contract.js'

type Removal = Awaited<ReturnType<ReturnType<typeof localResourceLibrary>['removalPlan']>>
type Account = NonNullable<NonNullable<ResourceRemovalPlan['mcp']>['account']>
type Remote = (input: ResourceCommand) => Promise<unknown>
const reason = (error: unknown) => error instanceof Error ? error.message : String(error)

async function accountSnapshot(record: NonNullable<Removal['accountRecord']>, remote?: Remote): Promise<Account> {
  const key = record.kind === 'market' ? `${record.source}:${record.remoteId}` : `${record.kind}:${record.publicationId}`
  if (!remote) return { key, unavailable: '未登录，保留账号记录' }
  try {
    const page = checkedRestoreHistoryPage(await remote({ action: 'acquisition.list', view: 'restore', key }))
    const row = page.rows.find(item => item.key === key)
    return row ? { key, revision: row.acquisitionRevision } : { key }
  } catch (error) { return { key, unavailable: '无法核对账号记录，本次保留。' + reason(error) } }
}

export function mcpRemovalPlans(dataDir: string) {
  const signingKey = randomBytes(32)
  const store = configurationResourceStore(dataDir)
  const sign = (identity: ClientRequestIdentity | undefined, facts: unknown, expires = Date.now() + 15 * 60_000) => {
    const message = JSON.stringify([expires, identity?.serviceBindingId, identity?.subject, facts])
    return expires + '.' + createHmac('sha256', signingKey).update(message).digest('hex')
  }
  const verify = (identity: ClientRequestIdentity | undefined, facts: unknown, key: string | undefined) => {
    const expires = typeof key === 'string' ? Number(key.split('.')[0]) : NaN
    if (!key || !/^\d{13}\.[a-f0-9]{64}$/.test(key) || expires <= Date.now() ||
      !timingSafeEqual(Buffer.from(key), Buffer.from(sign(identity, facts, expires)))) throw new Error('MCP 操作计划缺失、已过期或对象已变化，请重新预览')
  }
  const basis = (initial: Removal, previewRevision: string, account?: Account) => [
    'remove', initial.resourceId, initial.resourceRevision, previewRevision, initial.scopeAfter!(0), initial.sourceKey, initial.accountRecord,
    initial.mcp?.hasOriginal, initial.mcp?.installations.map(item => [item.id, item.expectedKey, item.directory, item.blocked]),
    account?.key, account?.revision, account?.unavailable,
  ]
  const installation = async (id: string) => {
    const item = (await store.listMcpInstallations()).find(item => item.id === id)
    if (!item) throw new Error('运行目录已变化，请刷新')
    if (item.blocked) throw new Error(item.reason)
    return item
  }
  return {
    async preview(initial: Removal, identity?: ClientRequestIdentity, remote?: Remote) {
      if (!initial.mcp) throw new Error('请选择 MCP 资源')
      const account = initial.accountRecord ? await accountSnapshot(initial.accountRecord, remote) : undefined
      return { ...initial.mcp, ...(account ? { account } : {}), key: sign(identity, basis(initial, initial.revision, account)), deletionNotice: mcpDeletionNotice }
    },
    verify(initial: Removal, previewRevision: string | undefined, choice: McpRemovalChoice | undefined, identity?: ClientRequestIdentity) {
      if (!initial.mcp) {
        if (choice !== undefined) throw new Error('仅 MCP 支持选择运行目录')
        return undefined
      }
      if (!previewRevision || typeof previewRevision !== 'string') throw new Error('缺少 MCP 移除预览，请重新预览')
      verify(identity, basis(initial, previewRevision, choice?.plan?.account), choice?.plan?.key)
      if (!choice || !Array.isArray(choice.deleteIds) || new Set(choice.deleteIds).size !== choice.deleteIds.length) throw new Error('请选择要删除的 MCP 运行目录，保留时请传空列表')
      const targets = choice.deleteIds.map(id => {
        const item = initial.mcp!.installations.find(item => item.id === id)
        if (!item) throw new Error('程序目录不属于本次移除计划')
        if (item.blocked) throw new Error('此程序目录不能清理。' + item.reason)
        return item
      })
      return { targets, account: choice.plan.account, expectedRevision: initial.revision,
        scopeAfter: initial.scopeAfter!, sourceKey: initial.sourceKey! }
    },
    async cleanAccount(account: Account, remote: Remote) {
      if (account.unavailable) throw new Error(account.unavailable)
      if (!account.revision) return
      const receipt = await remote({ action: 'acquisition.remove-if-current', key: account.key, expectedAcquisitionRevision: account.revision }) as AcquisitionRemovalReceipt
      if (receipt?.key !== account.key || !['removed', 'already-absent', 'changed'].includes(receipt.state)) throw new Error('账号清理结果尚未确认')
      if (receipt.state === 'changed') throw new Error('账号获取记录已有更新，已保留新记录')
    },
    async cleanupPlan(id: string, identity?: ClientRequestIdentity) {
      const item = await installation(id)
      return { ...item, deletionNotice: mcpDeletionNotice, key: sign(identity, ['cleanup', item.id, item.directory, item.expectedKey]) }
    },
    async cleanup(id: string, key: string, identity?: ClientRequestIdentity) {
      const item = await installation(id)
      verify(identity, ['cleanup', item.id, item.directory, item.expectedKey], key)
      try {
        await store.cleanupMcpInstallation(item.id, item.expectedKey)
        return { cleaned: true, id }
      } catch (error) {
        if (error instanceof ProgramBusyError) return { cleaned: false, id, state: 'busy', message: error.message }
        throw error
      }
    },
    async cleanupRemoved(targets: Array<{ id: string; directory: string; expectedKey: string }>) {
      const warnings: string[] = []
      for (const item of targets) {
        try { await store.cleanupMcpInstallation(item.id, item.expectedKey) }
        catch (error) {
          const detail = error instanceof ProgramBusyError ? error.message : '未能安全完成文件清理。'
          warnings.push(detail + '请在「管理 MCP 程序」中查看并重试。\n' + reason(error instanceof ProgramBusyError ? error.cause : error))
        }
      }
      return warnings
    },
  }
}

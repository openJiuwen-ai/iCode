// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { withMcpOperation } from './mcp-ownership.js'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { releaseMcpOwnership, settleUnusedMcpWrite, verifyMcpRemovalReceipt, verifyMcpReceipt } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { mcpContentStore, type McpContentPin } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { ConfigurationCatalogClient, ConfigurationDocument } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { checkedConfigurationTarget } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import type { ConfigurationOperationResult, ConfigurationOperations, ConfigurationSaveOperation } from './configuration-operations.js'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { AgentInstallation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import type { SessionInstance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { configurationPath } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

async function matchingOperation(pin: McpContentPin, operation: ConfigurationSaveOperation) {
  const [adapterId, instanceId] = checkedConfigurationTarget(pin.target)
  const resource = operation.read.resource as { id?: unknown } | undefined
  if (operation.operationId !== pin.application?.operationId || operation.adapterId !== adapterId || operation.target.instance !== instanceId || operation.category !== 'mcp' || operation.read.action !== 'configuration.application' || operation.read.operation !== 'read' || operation.read.category !== 'mcp' || resource?.id !== pin.nativeId) return false
  if (pin.targetIdentity) {
    const path = pin.targetIdentity.source === 'configRoot' ? operation.target.configRoot : pin.targetIdentity.source === 'mcpFile' ? operation.target.mcpFile : operation.target.entry
    if (!path || await configurationPath(path) !== pin.targetIdentity.root) return false
  }
  return true
}

export class McpReservationEnded extends Error {
  constructor() { super('MCP 应用预留已不存在，请刷新') }
}

type Content = ReturnType<typeof mcpContentStore>
async function withPending<T>(dataDir: string, pinId: string, work: (content: Content, pin: McpContentPin) => Promise<T>) {
  if (!/^[a-f0-9-]{36}$/.test(pinId)) throw new Error('无效 MCP 应用预留标识')
  const content = mcpContentStore(dataDir, acquireFileLock)
  const selected = await content.readPin(pinId)
  if (!selected) throw new McpReservationEnded()
  return withMcpOperation(dataDir, selected.application.operationId, async () => {
    const pin = await content.readPin(pinId)
    if (!pin) throw new McpReservationEnded()
    if (content.retentionKey(pin) !== content.retentionKey(selected)) throw new Error('MCP 应用预留已不存在或已变化，请刷新')
    return work(content, pin)
  })
}


async function finishCommitted(dataDir: string, content: Content, pin: McpContentPin) {
  const storage = configurationResourceStore(dataDir)
  const current = await storage.read()
  const app = pin.application
  const removing = pin.version === 3 && pin.action === 'remove'
  const expected = removing ? app.previousBinding! : app.binding
  const row = current.applications.find(link => link.mcpBinding?.entry === expected.entry && link.mcpBinding.generation === expected.generation)
  let revision = current.revision
  if (row && (row.mcpBinding?.id !== expected.id || row.mcpBinding.fingerprint !== expected.fingerprint
    || row.target !== pin.target || row.category !== 'mcp' || row.nativeId !== pin.nativeId
    || row.resourceId !== app.resourceId || row.appliedRevision !== app.resourceRevision
    || row.contentDigest !== (app.installationId ? pin.digest : undefined) || row.mcpInstallationId !== app.installationId)) {
    throw new Error('MCP 应用身份与操作记录不一致，无法自动处理')
  }
  if (!removing && !row) return
  if (removing && row) {
    if (!revision || !await verifyMcpRemovalReceipt(dataDir, { action: 'remove', binding: app.binding, operationId: app.operationId })) return
    const updated = await storage.unbind(pin.target, 'mcp', pin.nativeId, app.resourceId, revision, expected.id, undefined, pin)
    revision = updated.revision
  }
  await content.releasePin(pin)
  return { state: 'completed' as const, message: removing ? '原应用关系已解除' : '应用关系已登记', revision }
}

export async function abandonMcpApplication(dataDir: string, pinId: string, expectedKey: string, operations: ConfigurationOperations, keepConnection = false) {
  return withPending(dataDir, pinId, async (content, pin) => {
    if (!keepConnection) throw new Error('请确认结束管理并保留当前连接和程序目录')
    if (operations.isPending(pin.application.operationId)) throw new Error('原生写入仍在进行，不能结束核对；请等待原操作完成')
    if (content.retentionKey(pin) !== expectedKey) throw new Error('MCP 待核对记录已变化，请刷新')
    if (await finishCommitted(dataDir, content, pin)) return { completed: true }
    const original = pin.version === 2 || pin.action === 'save' ? await operations.get(pin.application.operationId) : undefined
    if (original && !await matchingOperation(pin, original)) throw new Error('MCP 预留与原操作目标不一致，保护记录继续保留')

    if (!await settleUnusedMcpWrite(dataDir, pin.application.binding, pin.application.operationId, acquireFileLock, pin.version === 3 && pin.phase === 'prepared', () => content.releasePin(pin))) {
      await releaseMcpOwnership(dataDir, pin.application.binding, pin.application.operationId, acquireFileLock)
      await content.releasePin(pin)
    }
    return { completed: true }
  })
}

export async function reconcileMcpApplication(dataDir: string, pinId: string, catalog: ConfigurationCatalogClient, operations: ConfigurationOperations, query: (adapterId: string, operationId: string) => Promise<ConfigurationOperationResult>) {
  return withPending(dataDir, pinId, async (content, pin) => {
    const application = pin.application, [adapterId] = checkedConfigurationTarget(pin.target)
    if (operations.isPending(application.operationId)) return { state: 'unconfirmed' as const, active: true, message: '原生写入仍在进行，请等待原操作完成' }
    const finished = await finishCommitted(dataDir, content, pin)
    if (finished) return finished
    const removing = pin.version === 3 && pin.action === 'remove'
    const original = removing ? undefined : await operations.get(application.operationId)
    if (original && !await matchingOperation(pin, original)) return { state: 'unconfirmed' as const, message: 'MCP 预留与原配置操作的地址或物理身份不一致，文件继续保留' }
    if (pin.version === 3 && original?.phase !== 'saved' && await settleUnusedMcpWrite(dataDir, application.binding, application.operationId, acquireFileLock, pin.phase === 'prepared', () => content.releasePin(pin))) {
      return { state: 'completed' as const, message: '本次操作未提交，已保留原有应用关系' }
    }
    if (removing) return { state: 'unconfirmed' as const, message: '无法确认连接是否已经删除，原应用关系已保留。' }
    if (!original) return { state: 'unconfirmed' as const, message: '原配置操作记录缺失，不能确认是否写入；文件继续保留' }
    if (original.phase === 'failed') {
      await releaseMcpOwnership(dataDir, application.binding, application.operationId, acquireFileLock)
      await content.releasePin(pin)
      return { state: 'completed' as const, message: '原生操作已明确未提交，文件保护记录已核对' }
    }
    if (!pin.targetIdentity) return { state: 'unconfirmed' as const, message: '缺少写入前的目标身份，不能自动补登；文件继续保留' }
    let result: ConfigurationOperationResult
    try { result = await query(adapterId, application.operationId) }
    catch (error) {
      return { state: 'unconfirmed' as const, message: '无法读取原配置，连接和程序文件已保留。' + (error instanceof Error ? error.message : String(error)) }
    }
    const document = (result.result?.document ?? result.current?.document) as ConfigurationDocument | undefined
    if (!document || typeof document.content !== 'string' || document.resource?.id !== pin.nativeId
      || !await verifyMcpReceipt(dataDir, original.target.tool, document, application.binding, application.operationId)) {
      return { state: 'unconfirmed' as const, message: '原生配置与原操作尚不能核对一致；文件继续保留，请核对该 Agent 的配置' }
    }
    const current = await catalog.read(), resource = current.resources.find(resource => resource.id === application.resourceId)
    if (!current.revision || resource?.revision !== application.resourceRevision || resource.category !== 'mcp'
      || (application.installationId ? resource.payload.kind !== 'mcp' || resource.payload.distribution?.type !== 'bundle' || resource.payload.distribution.digest !== pin.digest : resource.revision !== pin.digest)
      || resource.mcpProgram?.installationId !== application.installationId
      || current.applications.find(link => link.mcpBinding?.entry === application.binding?.entry)?.mcpBinding?.generation !== application.previousBinding?.generation) return { state: 'unconfirmed' as const, message: '资源或原应用关系已变化，不能补登原操作；程序文件继续保留' }
    const updated = await catalog.bind({ resourceId: resource.id, target: pin.target, category: 'mcp', nativeId: pin.nativeId, appliedRevision: resource.revision, ...(application.installationId ? { contentDigest: pin.digest } : {}), mcpBinding: application.binding, ...(application.created ? { created: true } : {}) }, current.revision)
    try { await content.releasePin(pin) } catch (error) { return { state: 'completed' as const, message: '已补齐应用关系，但预留收尾失败：' + (error instanceof Error ? error.message : String(error)), revision: updated.revision } }
    return { state: 'completed' as const, message: '已核对原生保存并补齐应用关系；运行状态仍以 Agent 实际加载证据为准', revision: updated.revision }
  })
}

export interface McpReferenceTarget {
  target(call: CallClientPlugin, adapterId: string, instanceId: string): Promise<SessionInstance>
  invoke(call: CallClientPlugin, adapterId: string, command: Record<string, unknown>, installation: AgentInstallation): Promise<unknown>
}

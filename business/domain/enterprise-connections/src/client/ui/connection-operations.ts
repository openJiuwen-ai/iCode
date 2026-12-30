// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useRef, useState } from 'react'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { contextIdentity, ownerCall, record } from '@icode-teams/plugin-sdk/ui/workspace'
import { checkedCommand, checkedConnection, isValidConnectorId, type EnterpriseCommand, type EnterpriseConnection, type EnterpriseProvider } from '../../contract.js'

type CommandInput<C = EnterpriseCommand> = C extends EnterpriseCommand ? Omit<C, 'contractVersion' | 'teamId'> : never
export function connectionTeamId(context: UiMountContext) {
  const teamId = context.teamId
  if (typeof teamId !== 'string' || !teamId) throw new Error('请先选择团队')
  return teamId
}
export const invokeConnection = (context: UiMountContext, command: CommandInput, signal = context.signal) => ownerCall(context, 'enterprise-connections', { ...command, contractVersion: 2, teamId: connectionTeamId(context) }, signal)
export { checkedConnection, checkedConnections } from '../../contract.js'
export type { ConnectionList, EnterpriseProvider } from '../../contract.js'
const PROVIDER_LABELS: Readonly<Record<string, string>> = { github: 'GitHub', codehub: 'CodeHub', gitcode: 'GitCode' }
export const providerLabel = (provider: EnterpriseProvider): string => PROVIDER_LABELS[provider] ?? provider
export interface ConnectionDraft { provider: EnterpriseProvider; instance: string; name: string; projectIds: string[] }
interface PendingConnection {
  version: 2; operationId: string; kind: 'connect' | 'disconnect'; expectedRevision: number; connectionId?: string; expectedInstance?: string; name?: string; projectIds?: string[]; provider?: EnterpriseProvider
}
const parseInstanceUrl = (raw: string): URL | undefined => {
  try { return new URL(raw) } catch (error) {
    if (error instanceof TypeError) return undefined
    throw error
  }
}
export const normalizeInstanceUrl = (raw: string): string | undefined => {
  const url = parseInstanceUrl(raw.trim())
  if (url === undefined || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !['', '/', '/api/v4', '/api/v4/'].includes(url.pathname)) return undefined
  return `${url.origin}/api/v4`
}
export const instanceHostAllowed = (instance: string, allowedHosts?: readonly string[]): boolean => {
  if (!allowedHosts?.length) return true
  const hostname = parseInstanceUrl(instance)?.hostname.toLowerCase()
  if (hostname === undefined) return false
  return allowedHosts.some(pattern => pattern.startsWith('*.')
    ? hostname.endsWith(pattern.slice(1).toLowerCase()) && hostname.length > pattern.slice(1).length
    : hostname === pattern.toLowerCase())
}
export const instanceHost = (instance: string): string => { try { return new URL(instance).host } catch { return instance } }
export const connectionTestFailure = (error: unknown): string => {
  const status = (error as { status?: number } | null)?.status
  const code = String(error instanceof Error ? error.message : '').split(':')[0]?.trim() ?? ''
  if (code === 'connection-system-unavailable') return '企业尚未启用该系统的连接能力。'
  if (code === 'team-member-required' || code === 'connection-project-owner-required' || code === 'connection-project-access-denied') return '仅团队管理员或项目 Owner 可以测试连接。'
  if (code === 'connection-instance-invalid' || status === 400) return '实例地址无效：须为 https 且路径为空或 /api/v4。'
  if (code === 'connection-instance-not-allowed') return '该域名不在企业允许的实例范围内。'
  if (code.endsWith('-access-denied') || status === 403) return 'Token 无效或没有该实例的访问权限。'
  if (code.endsWith('-rate-limited')) return '实例请求受限，请稍后再试。'
  if (code.endsWith('-unavailable') || status === 502) return '无法连接到实例，请确认地址与网络后重试。'
  if (status === 503) return '连接服务暂不可用，请稍后重试。'
  return '连接测试未完成，请稍后重试。'
}
const pendingEvent = 'enterprise-connection-operation-changed'
function readPending(key: string): PendingConnection | null {
  const raw = localStorage.getItem(key)
  if (raw === null) return null
  const row = record(JSON.parse(raw))
  if (Object.keys(row).some(field => !['version', 'operationId', 'kind', 'expectedRevision', 'connectionId', 'expectedInstance', 'name', 'projectIds', 'provider'].includes(field)) || row.version !== 2 || typeof row.operationId !== 'string' || !row.operationId || !['connect', 'disconnect'].includes(String(row.kind)) || !Number.isSafeInteger(row.expectedRevision) || Number(row.expectedRevision) < 0 || row.connectionId !== undefined && typeof row.connectionId !== 'string' || row.kind === 'disconnect' && (!row.connectionId || Number(row.expectedRevision) < 1) || row.kind === 'connect' && (typeof row.expectedInstance !== 'string' || !row.expectedInstance || row.expectedInstance.length > 2048 || !isValidConnectorId(row.provider) || typeof row.name !== 'string' || !Array.isArray(row.projectIds) || !row.projectIds.length || row.projectIds.some(id => typeof id !== 'string' || !id))) throw new Error('连接操作记录损坏，请核对原操作')
  return row as unknown as PendingConnection
}
const rejectionMessage = (code: string) => code.includes('-access-denied') ? '授权未通过，请检查 Token 的有效期和权限。'
  : code === 'connection-instance-not-allowed' ? '实例域名不在企业允许的范围内，请更换实例地址或联系管理员。'
  : code === 'connection-instance-invalid' ? '实例地址无效，请填写 https 地址且路径为空或 /api/v4。'
  : code === 'connection-name-conflict' ? '此系统下已有同名团队配置，请更换名称。'
  : code === 'connection-account-mismatch' ? '新 Token 的授权账号与此连接不同，请在此系统下添加其他团队配置。'
    : code === 'connection-instance-changed' ? '平台 API 地址已变更，请重新打开企业连接后操作。'
    : code === 'connection-revision-conflict' ? '连接已变更，请重新读取后操作。'
      : code === 'connection-not-found' ? '连接已移除，请重新读取。'
        : code.endsWith('-rate-limited') ? `${providerLabel(code.replace(/-.*$/, '') as EnterpriseProvider)} 请求受限，请稍后再试。` : '连接操作已被拒绝，请检查配置后重新操作。'

export function useConnectionOperations(context: UiMountContext, onCommitted: (connection?: EnterpriseConnection) => void) {
  const teamId = connectionTeamId(context)
  const key = `icode.enterprise-connection.operation.v2:${encodeURIComponent(JSON.stringify([contextIdentity(context), teamId]))}`
  const [pending, setPending] = useState(() => readPending(key)), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const running = useRef(false)
  useEffect(() => {
    const changed = () => { try { setPending(readPending(key)) } catch { setError('连接操作记录读取失败，请核对原操作') } }
    window.addEventListener(pendingEvent, changed); window.addEventListener('storage', changed)
    return () => { window.removeEventListener(pendingEvent, changed); window.removeEventListener('storage', changed) }
  }, [key])
  const accept = (value: unknown, original: PendingConnection) => {
    context.signal.throwIfAborted()
    const receipt = record(value)
    if (receipt.contractVersion !== 2 || receipt.teamId !== teamId || receipt.operationId !== original.operationId || !['committed', 'rejected'].includes(String(receipt.state))) throw new Error('连接回执格式无效')
    let connection: EnterpriseConnection | undefined
    if (receipt.state === 'committed') {
      if (original.kind === 'connect') {
        connection = checkedConnection(receipt.connection)
        if (connection.teamId !== teamId || connection.name !== original.name || JSON.stringify(connection.projectIds) !== JSON.stringify(original.projectIds) || connection.revision !== original.expectedRevision + 1 || connection.instance !== original.expectedInstance || original.connectionId && connection.connectionId !== original.connectionId) throw new Error('连接回执与原操作不一致')
      } else if (receipt.connectionId !== original.connectionId || receipt.disconnected !== true) throw new Error('断开回执与原操作不一致')
    } else if (typeof receipt.code !== 'string') throw new Error('连接拒绝回执格式无效')
    if (readPending(key)?.operationId !== original.operationId) throw new Error('待核对操作已变化')
    localStorage.removeItem(key); setPending(null); window.dispatchEvent(new Event(pendingEvent))
    if (receipt.state === 'rejected') { setError(rejectionMessage(String(receipt.code))); return }
    setError(''); onCommitted(connection)
  }
  const run = async (original: PendingConnection, mode: 'send' | 'verify', token?: string) => {
    if (running.current || context.signal.aborted) return
    running.current = true; setBusy(true); setError('')
    try {
      if (mode === 'verify') accept(await invokeConnection(context, { action: 'connection.operation.get', operationId: original.operationId }), original)
      else {
        let command: EnterpriseCommand
        if (original.kind === 'connect') {
          if (!token?.trim()) throw new Error('请输入原 Token')
          command = { contractVersion: 2, teamId, action: 'connection.connect-once', provider: original.provider!, name: original.name!, projectIds: original.projectIds!, operationId: original.operationId, expectedRevision: original.expectedRevision, expectedInstance: original.expectedInstance, ...(original.connectionId ? { connectionId: original.connectionId } : {}), token }
        } else command = { contractVersion: 2, teamId, action: 'connection.disconnect-once', operationId: original.operationId, expectedRevision: original.expectedRevision, connectionId: original.connectionId! }
        try { accept(await invokeConnection(context, command), original) }
        catch {
          context.signal.throwIfAborted()
          accept(await invokeConnection(context, { action: 'connection.operation.get', operationId: original.operationId }), original)
        }
      }
    } catch {
      if (!context.signal.aborted) setError('操作结果尚未确认，请核对原操作；暂无回执不代表未执行。')
    } finally {
      running.current = false
      if (!context.signal.aborted) {
        try { setPending(readPending(key)) } catch { setError('连接操作记录读取失败，请核对原操作') }
        setBusy(false)
      }
    }
  }
  const write = (kind: PendingConnection['kind'], connection?: EnterpriseConnection, token?: string, draft?: ConnectionDraft) => {
    if (running.current || context.signal.aborted) return
    if (kind === 'connect' && (!token?.trim() || token.length > 4096 || [...token].some(char => char.charCodeAt(0) < 32))) { setError(`请输入有效的${draft ? ` ${providerLabel(draft.provider)}` : ''} Token。`); return }
    try {
      if (readPending(key)) { setPending(readPending(key)); setError('请先核对原连接操作。'); return }
      const original: PendingConnection = { version: 2, operationId: crypto.randomUUID(), kind, expectedRevision: connection?.revision ?? 0, ...(connection ? { connectionId: connection.connectionId } : {}), ...(kind === 'connect' ? { expectedInstance: draft?.instance, provider: draft?.provider, name: draft?.name, projectIds: draft?.projectIds } : {}) }
      if (kind === 'connect' && !draft?.instance) throw new Error('缺少已确认的平台地址')
      checkedCommand({ contractVersion: 2, teamId, action: kind === 'connect' ? 'connection.connect-once' : 'connection.disconnect-once', operationId: original.operationId, expectedRevision: original.expectedRevision, ...(original.connectionId ? { connectionId: original.connectionId } : {}), ...(kind === 'connect' ? { token, expectedInstance: original.expectedInstance, provider: original.provider, name: original.name, projectIds: original.projectIds } : {}) })
      localStorage.setItem(key, JSON.stringify(original)); setPending(original); window.dispatchEvent(new Event(pendingEvent))
      void run(original, 'send', token)
    } catch { setError('无法保存操作核对信息，尚未发送。') }
  }
  return { busy, pending, error, write, verify: () => pending && void run(pending, 'verify'), retry: (token?: string) => pending && void run(pending, 'send', token) }
}

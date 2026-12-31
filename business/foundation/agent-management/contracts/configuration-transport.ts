// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isNotCommitted, revisionConflict, isConfigurationSaveCommand, type ConfigurationChange, type ConfigurationPort, type ConfigurationSaveCheck } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { ConfigurationSaveUnconfirmedError, ConfigurationSaveRejectedError, ConfigurationSaveBlockedError } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-issues'

type Call = <T>(request: Record<string, unknown>) => Promise<T>

export const CONFIGURATION_SAVE_NOT_WRITTEN_REASON = 'not-written'

export function isConfigurationSaveUnconfirmed(error: unknown): error is { code: string; message: string; operationId?: string } {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'configuration-save-unconfirmed' && 'message' in error && typeof error.message === 'string'
}

type OperationStatus = {
  operation: { operationId: string; phase: string; reason?: string }
  active?: boolean
  result?: { document?: { revision?: unknown; content?: unknown } }
  current?: { document?: { revision?: unknown; content?: unknown } }
}

function checkedStatus(status: OperationStatus, operationId: string): ConfigurationSaveCheck {
  if (status.operation?.operationId !== operationId) throw new Error('Configuration save check returned a different operation result')
  const { phase } = status.operation
  if (status.active === true || phase === 'writing') return { state: 'writing' }
  if (status.active !== undefined && status.active !== false) throw new Error('Configuration save check returned an invalid status')
  if (phase === 'failed' && status.result === undefined && status.current === undefined) {
    return status.operation.reason === 'revision-conflict' ? { state: 'failed', reason: 'revision-conflict' } : { state: 'failed' }
  }
  if (phase === 'unknown' && status.result === undefined && status.current === undefined) return { state: 'unknown' }
  if ((phase !== 'saved' && phase !== 'unknown') || (status.result !== undefined && (phase !== 'saved' || status.current !== undefined))) {
    throw new Error('Configuration save check returned an invalid status')
  }
  const document = (status.result ?? status.current)?.document
  if (typeof document?.revision !== 'string' || !document.revision || typeof document.content !== 'string') {
    throw new Error('Configuration save check did not return a complete document')
  }
  return { state: status.result ? 'saved' : 'changed', revision: document.revision, content: document.content }
}

export async function checkConfigurationSave(call: Call, operationId: string): Promise<ConfigurationSaveCheck> {
  const status = await call<OperationStatus>({ action: 'configuration.operation', operationId, reconcile: true })
  return checkedStatus(status, operationId)
}

export function configurationTransport(call: Call, adapterId: string) {
  type Pending = { id: string; scope: string[]; result?: unknown; error?: unknown }
  const pending = new Map<string, Pending>()
  const release = (key: string, entry: Pending) => {
    if (pending.get(key) === entry) pending.delete(key)
  }
  const reconcile = async (operationId: string) => {
    const status = await call<OperationStatus>({ action: 'configuration.operation', adapterId, operationId, reconcile: true })
    const check = checkedStatus(status, operationId)
    for (const [key, entry] of pending) {
      if (entry.id !== operationId) continue
      if (check.state === 'saved') entry.result = status.result
      else if (check.state === 'changed' || check.state === 'failed') release(key, entry)
    }
    return { status, check }
  }
  const request = async <T>(command: Record<string, unknown>, category?: string): Promise<T> => {
    if (command.action === 'configuration.operation' || command.action === 'configuration.operation.latest') {
      if (command.action === 'configuration.operation' && command.reconcile === true) {
        if (typeof command.operationId !== 'string' || !command.operationId) throw new Error('Invalid configuration operation id')
        return (await reconcile(command.operationId)).status as T
      }
      return call<T>({ ...command, adapterId })
    }
    if (!isConfigurationSaveCommand(command)) return call<T>({ action: 'adapter.call', adapterId, command })
    command = structuredClone(command)
    const key = JSON.stringify([category, command])
    const existing = pending.get(key)
    if (existing) {
      const result = await confirm(existing)
      release(key, existing)
      return result as T
    }
    const { scope } = await call<{ scope: string[] }>({ action: 'configuration.operation.target', adapterId, command })
    if (!Array.isArray(scope) || !scope.length || scope.some(value => typeof value !== 'string' || !value)) {
      throw new Error('Unable to resolve configuration save target; reload the configuration and try again.')
    }
    const other = [...pending.values()].find(value => value.result === undefined && value.scope.some(identity => scope.includes(identity)))
    if (other) {
      throw new ConfigurationSaveBlockedError(other.id, async () => {
        const { check } = await reconcile(other.id)
        if (check.state === 'changed' || check.state === 'saved') return check.state
        if (check.state === 'failed') return 'not-committed'
        throw new Error(check.state === 'writing'
          ? 'Previous configuration save is still in progress; check again later.'
          : 'Unable to confirm previous configuration save; check again later.')
      })
    }
    const entry: Pending = {
      id: Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join(''),
      scope,
    }
    pending.set(key, entry)
    try {
      const result = await call<T>({ action: 'adapter.call', adapterId, command, operationId: entry.id, ...(category ? { configurationCategory: category } : {}) })
      release(key, entry)
      return result
    } catch (error) {
      entry.error = error
      if (isNotCommitted(error)) {
        release(key, entry)
        throw new ConfigurationSaveRejectedError(error)
      }
      const result = await confirm(entry)
      release(key, entry)
      return result as T
    }
  }
  const confirm = async (entry: Pending): Promise<unknown> => {
    if (entry.result !== undefined) return entry.result
    let receipt: Awaited<ReturnType<typeof reconcile>>
    try {
      receipt = await reconcile(entry.id)
    } catch (error) {
      throw new ConfigurationSaveUnconfirmedError(entry.id, () => confirm(entry), error)
    }
    if (receipt.check.state === 'saved') return receipt.status.result
    if (receipt.check.state === 'failed' && receipt.check.reason === 'revision-conflict') {
      throw new ConfigurationSaveRejectedError(revisionConflict('Configuration file changed externally; review the latest content.'))
    }
    if (receipt.check.state === 'failed') {
      throw new ConfigurationSaveRejectedError(
        Object.assign(
          new Error('Confirmed that this save was not written; your draft is preserved.', { cause: entry.error }),
          { reason: CONFIGURATION_SAVE_NOT_WRITTEN_REASON },
        ),
      )
    }
    if (receipt.check.state === 'changed') {
      const changed = new ConfigurationSaveUnconfirmedError(entry.id, async () => { throw changed }, entry.error, true)
      throw changed
    }
    throw new ConfigurationSaveUnconfirmedError(entry.id, () => confirm(entry), entry.error)
  }
  return Object.assign(request, {
    configurationOperations: true,
    configurationSave: <T>(category: string, command: Record<string, unknown>) => request<T>(command, category),
  })
}

export function requestConfigurationSave<T>(request: Call, category: string, command: Record<string, unknown>): Promise<T> {
  const save = (request as Call & { configurationSave?: <T>(category: string, command: Record<string, unknown>) => Promise<T> }).configurationSave
  return save ? save<T>(category, command) : request<T>(command)
}

export function attachConfigurationOperations(port: ConfigurationPort, request: Call) {
  if (!(request as Call & { configurationOperations?: boolean }).configurationOperations) return port
  port.operation = async operationId => (await request<{ operation: { change?: ConfigurationChange } }>({ action: 'configuration.operation', operationId })).operation.change
  port.checkSave = operationId => checkConfigurationSave(request, operationId)
  port.latestOperation = async (path, revision, sourceId, sourceKind) => (
    await request<{ change?: ConfigurationChange }>({
      action: 'configuration.operation.latest',
      ...(path ? { path } : {}),
      ...(sourceId ? { sourceId } : {}),
      ...(sourceKind ? { sourceKind } : {}),
      revision,
      ...(port.context?.instance ? { instanceId: port.context.instance } : {}),
    })
  ).change
  return port
}

export function watchConfigurationOperation(
  read: (id: string) => Promise<ConfigurationChange | undefined>,
  initial: ConfigurationChange,
  signal: AbortSignal,
  updated: (change: ConfigurationChange) => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  const stop = () => {
    closed = true
    if (timer) clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
  signal.addEventListener('abort', stop, { once: true })
  const check = async () => {
    if (closed || signal.aborted) return
    try {
      const value = await read(initial.operationId)
      if (closed || signal.aborted) return
      if (!value) throw new Error('Configuration save operation not found')
      if (value.operationId !== initial.operationId || value.revision !== initial.revision) {
        throw new Error('Configuration save operation revision mismatch')
      }
      updated(value)
      if (value.phase === 'checking') timer = setTimeout(() => void check(), 500)
      else stop()
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      if (!closed && !signal.aborted) {
        updated({ ...initial, state: 'unconfirmed', phase: 'complete', reason: `Configuration saved; background status check failed: ${detail}` })
      }
      stop()
    }
  }
  if (initial.phase === 'checking') timer = setTimeout(() => void check(), 100)
  return stop
}

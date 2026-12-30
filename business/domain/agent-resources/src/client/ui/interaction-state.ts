// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { accountIdentityState, type AccountIdentitySnapshot, type AccountRequestIdentity } from '@icode-teams/plugin-sdk/foundation/identity'
import type { UiStateAccess, UiStateSnapshot } from '@icode-teams/plugin-sdk/ui/state'

export class StaleResourceInteraction extends Error {
  constructor() { super('账号或页面选择已变化，请重新操作') }
}
export interface InteractionScope {
  readonly identity: AccountRequestIdentity | null
  readonly signal: AbortSignal
  current(): boolean
  check(): void
}

export function resourceInteractionState(state: UiStateAccess, signal: AbortSignal) {
  let snapshot = state.read(accountIdentityState), epoch = 0, lifetime = new AbortController()
  const channels = new Map<string, number>(), listeners = new Set<() => void>()
  const pending = new Map<string, symbol>(), buttons = new Map<string, Map<HTMLButtonElement, boolean>>()
  let sweepQueued = false
  const identityKey = (value: UiStateSnapshot<AccountIdentitySnapshot>) => value.status === 'ready'
    ? JSON.stringify([value.status, value.value.identityRevision, value.value.identity]) : value.status
  const unsubscribe = state.subscribe(accountIdentityState, () => {
    const next = state.read(accountIdentityState)
    const changed = identityKey(next) !== identityKey(snapshot)
    snapshot = next
    if (!changed) return
    epoch++; lifetime.abort(); lifetime = new AbortController()
    for (const listener of listeners) listener()
  })
  const capture = (): InteractionScope => {
    const captured = epoch
    return { identity: snapshot.status === 'ready' ? snapshot.value.identity : null,
      signal: AbortSignal.any([signal, lifetime.signal]), current: () => !signal.aborted && captured === epoch,
      check() { if (!this.current()) throw new StaleResourceInteraction() } }
  }
  const account = (): InteractionScope & { identity: AccountRequestIdentity } => {
    if (snapshot.status !== 'ready') throw new Error(snapshot.status === 'pending' ? '正在读取账号身份' : snapshot.error ?? '账号身份不可用')
    if (!snapshot.value.identity) throw new Error('请先登录 Teams 账号')
    return capture() as InteractionScope & { identity: AccountRequestIdentity }
  }
  const repaint = (key: string) => {
    for (const [button, disabled] of buttons.get(key) ?? []) {
      if (!button.isConnected) { buttons.get(key)?.delete(button); continue }
      button.disabled = disabled || pending.has(key)
      if (button.classList.contains('resource-apply-entry')) button.setAttribute('aria-busy', String(pending.has(key)))
    }
  }
  signal.addEventListener('abort', () => { unsubscribe(); lifetime.abort(); listeners.clear(); buttons.clear(); pending.clear() }, { once: true })
  return {
    capture, account, snapshot: () => snapshot,
    invalidatePage() { epoch++; lifetime.abort(); lifetime = new AbortController() },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    read(channel: string) {
      const scope = capture(), generation = (channels.get(channel) ?? 0) + 1
      channels.set(channel, generation)
      const current = () => scope.current() && channels.get(channel) === generation
      return { scope, current, check() { if (!current()) throw new StaleResourceInteraction() } }
    },
    invalidate(channel: string) { channels.set(channel, (channels.get(channel) ?? 0) + 1) },
    bind(button: HTMLButtonElement, key: string) {
      queueMicrotask(() => { if (signal.aborted || !button.isConnected) return; const entries = buttons.get(key) ?? new Map(); entries.set(button, button.disabled); buttons.set(key, entries); repaint(key) })
      if (!sweepQueued) {
        sweepQueued = true
        queueMicrotask(() => {
          sweepQueued = false
          for (const [id, entries] of buttons) {
            for (const element of entries.keys()) if (!element.isConnected) entries.delete(element)
            if (!entries.size) buttons.delete(id)
          }
        })
      }
    },
    isBusy(key: string) { return pending.has(key) },
    async busy(key: string, work: () => Promise<void>) {
      if (pending.has(key)) return
      const token = Symbol(key); pending.set(key, token); repaint(key)
      try { await work() } finally { if (pending.get(key) === token) { pending.delete(key); repaint(key) } }
    },
  }
}

export async function refreshResourceResult(refresh: () => Promise<void>, failed: (cause: unknown) => Promise<void> | void) {
  try { await refresh() } catch (cause) { if (!(cause instanceof StaleResourceInteraction)) await failed(cause) }
}

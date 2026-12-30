// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiAttention, UiNotice, UiNotifications } from './contracts/notifications.js'

interface LedgerEntry { key: string; revision: string }
export interface OwnedAttention extends UiAttention { owner: string; key: string }
const storageKey = 'ui.notifications.receipts.v1'
const limit = 256

export class NotificationCenter {
  private ledger: LedgerEntry[]
  private attentions = new Map<string, OwnedAttention>()
  private listeners = new Set<() => void>()
  private notifyListeners = new Set<(notice: UiNotice & { key: string }) => void>()
  constructor(private storage: Pick<Storage, 'getItem' | 'setItem'>) {
    const saved = storage.getItem(storageKey)
    const entries: unknown = saved === null ? [] : JSON.parse(saved)
    if (!Array.isArray(entries) || entries.length > limit || entries.some(entry => !entry || typeof entry.key !== 'string' || entry.key.length > 300 || typeof entry.revision !== 'string' || entry.revision.length > 256)) throw new Error('Invalid notification presentation receipts')
    this.ledger = entries
  }
  subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  subscribeNotify(listener: (notice: UiNotice & { key: string }) => void) { this.notifyListeners.add(listener); return () => { this.notifyListeners.delete(listener) } }
  snapshot() { return [...this.attentions.values()].filter(item => !this.received(item.key, item.revision)) }
  private changed() { for (const listener of this.listeners) listener() }
  private received(key: string, revision: string) { return this.ledger.some(entry => entry.key === key && entry.revision === revision) }
  private record(key: string, revision: string) {
    const next = [...this.ledger.filter(entry => entry.key !== key), { key, revision }].slice(-limit)
    this.storage.setItem(storageKey, JSON.stringify(next))
    this.ledger = next
  }
  dismiss(key: string, revision: string) {
    const item = this.attentions.get(key)
    if (!item || item.revision !== revision) return
    this.record(key, item.revision); this.changed()
  }
  removeOwner(owner: string) {
    let removed = false
    for (const [key, item] of this.attentions) {
      if (item.owner === owner) {
        this.attentions.delete(key)
        removed = true
      }
    }
    if (removed) this.changed()
  }
  scope(owner: string, active: () => boolean): UiNotifications {
    const keyFor = (kind: string, id: string) => JSON.stringify([kind, owner, id])
    const checkId = (id: string) => { if (typeof id !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(id)) throw new Error('Invalid notification ID') }
    const validate = (notice: UiAttention) => {
      checkId(notice.id)
      if (typeof notice.revision !== 'string' || !notice.revision || notice.revision.length > 256 || typeof notice.title !== 'string' || !notice.title || notice.title.length > 160 || notice.message !== undefined && (typeof notice.message !== 'string' || notice.message.length > 1000) || !['info', 'success', 'warning', 'error'].includes(notice.level)) throw new Error('Invalid notification content')
      if (notice.action && (typeof notice.action.label !== 'string' || !notice.action.label || notice.action.label.length > 80 ||
        (notice.action.href !== undefined ? typeof notice.action.href !== 'string' || !notice.action.href.startsWith('#') || notice.action.href.length > 512 || notice.action.onInvoke !== undefined : typeof notice.action.onInvoke !== 'function'))) throw new Error('Notification actions require a local route or callback')
    }
    return {
      notify: notice => {
        if (!active()) return
        validate(notice)
        const key = keyFor('notify', notice.id)
        if (this.received(key, notice.revision)) return
        this.record(key, notice.revision)
        for (const listener of this.notifyListeners) listener({ ...notice, key })
      },
      attention: notice => {
        if (!active()) return
        validate(notice)
        const key = keyFor('attention', notice.id)
        if (!this.attentions.has(key) && ([...this.attentions.values()].filter(item => item.owner === owner).length >= 8 || this.attentions.size >= 64)) throw new Error('Notification attention capacity exceeded')
        const invoke = notice.action?.onInvoke
        const action: UiAttention['action'] = notice.action && (invoke ? { label: notice.action.label, onInvoke: () => {
          if (active() && !this.received(key, notice.revision) && this.attentions.get(key)?.action === action) return invoke()
        } } : { ...notice.action })
        this.attentions.set(key, { ...notice, action, owner, key }); this.changed()
      },
      resolveAttention: id => { if (!active()) return; checkId(id); if (this.attentions.delete(keyFor('attention', id))) this.changed() },
    }
  }
}

let center: NotificationCenter | undefined
export function clientNotifications() { return center ??= new NotificationCenter(localStorage) }

export function releaseClientNotifications(owner: string) { center?.removeOwner(owner) }

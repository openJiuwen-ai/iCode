// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

const SESSION_SELECTION_EVENT = 'teams-configuration-session-selection'

export function sessionSelectionKey(identity: { subject: string; serviceBindingId: string }, capability: string, target: unknown): string {
  return `teams-session-selection:${JSON.stringify([identity.serviceBindingId, identity.subject, capability, target])}`
}
export function readSessionSelection(key: string): string | undefined {
  const value = localStorage.getItem(key)
  if (value === null) return undefined
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) throw new Error('保存的会话选择无效，请重新选择会话')
  return value
}
export function rememberSessionSelection(key: string, requestId: string): void {
  localStorage.setItem(key, requestId)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SESSION_SELECTION_EVENT, { detail: { key, requestId } }))
  }
}
export function subscribeSessionSelection(key: string, listener: (requestId: string | undefined) => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const onCustom = (event: Event) => {
    const detail = (event as CustomEvent<{ key?: string; requestId?: string }>).detail
    if (detail?.key === key && typeof detail.requestId === 'string') listener(detail.requestId)
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key !== key) return
    if (event.newValue === null) { listener(undefined); return }
    if (/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(event.newValue)) listener(event.newValue)
  }
  window.addEventListener(SESSION_SELECTION_EVENT, onCustom)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(SESSION_SELECTION_EVENT, onCustom)
    window.removeEventListener('storage', onStorage)
  }
}

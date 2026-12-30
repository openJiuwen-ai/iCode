// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

const editors = new Map<symbol, { bundleId: string; identity: string; dirty: boolean; active: boolean; retire: () => void }>()
export function debugEditorStates(): Array<{ bundleId: string; dirty: boolean; active: boolean }> {
  return [...editors.values()].map(entry => ({ bundleId: entry.bundleId, dirty: entry.dirty, active: entry.active }))
}
export function acquireEditor(bundleId: string, identity: string, retire: () => void = () => {}) {
  const token = Symbol(identity)
  editors.set(token, { bundleId, identity, dirty: false, active: true, retire })
  return {
    setDirty(dirty: boolean) { const entry = editors.get(token); if (entry?.active) entry.dirty = dirty },
    release() { editors.delete(token) },
  }
}
export function hasDirtyEditors(bundleId?: string): boolean {
  return [...editors.values()].some(entry => entry.dirty && (bundleId === undefined || entry.bundleId === bundleId))
}

export function clearDirtyEditors(): void {
  for (const entry of editors.values()) {
    entry.dirty = false
  }
}

export function retireEditors(bundleId: string) {
  for (const entry of editors.values()) if (entry.bundleId === bundleId) { entry.active = false; entry.retire() }
}

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentType } from '../../../engineering/release/contracts/component-types.js'

const componentTypes: Record<ComponentType, true> = { platform: true, feature: true, managed: true, 'compat-host': true, infrastructure: true, skill: true }

export interface ClientComponentInfo {
  id: string
  type: ComponentType
  version: string
  active: boolean
  runtimeRevision?: number
  digest?: string
  capabilities?: string[]
}
export interface ClientComponentsSnapshot {
  contractVersion: 1
  revision: number
  ready: boolean
  components: ClientComponentInfo[]
}
export interface ClientComponents {
  getSnapshot(): ClientComponentsSnapshot
  subscribe(listener: () => void): () => void
}
export function checkedClientComponentsSnapshot(raw: unknown): ClientComponentsSnapshot {
  const object = (v: unknown): Record<string, unknown> => { if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid client component snapshot'); return v as Record<string, unknown> }
  const value = object(raw), text = (v: unknown, limit = 256): v is string => typeof v === 'string' && !!v && v.length <= limit && !v.includes('\0')
  if (Object.keys(value).sort().join(',') !== 'components,contractVersion,ready,revision' || value.contractVersion !== 1 || !Number.isSafeInteger(value.revision) || Number(value.revision) < 0 || typeof value.ready !== 'boolean' || !Array.isArray(value.components) || value.components.length > 2048) throw new Error('Invalid client component snapshot')
  const ids = new Set<string>()
  for (const rawComponent of value.components) {
    const component = object(rawComponent)
    if (Object.keys(component).some(key => !['id', 'type', 'version', 'active', 'runtimeRevision', 'digest', 'capabilities'].includes(key)) || !text(component.id, 128) || !/^[a-z][a-z0-9-]*$/.test(component.id) || ids.has(component.id) || typeof component.type !== 'string' || !Object.hasOwn(componentTypes, component.type) || !text(component.version) || typeof component.active !== 'boolean'
      || component.runtimeRevision !== undefined && (!Number.isSafeInteger(component.runtimeRevision) || Number(component.runtimeRevision) < 1) || component.digest !== undefined && !text(component.digest, 1024)
      || component.capabilities !== undefined && (!Array.isArray(component.capabilities) || !component.capabilities.length || component.capabilities.length > 16 || component.capabilities.some(item => typeof item !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(item)) || new Set(component.capabilities).size !== component.capabilities.length)) throw new Error('Invalid client component entry')
    ids.add(component.id)
  }
  return structuredClone(value) as unknown as ClientComponentsSnapshot
}

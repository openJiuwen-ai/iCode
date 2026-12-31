// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { RuntimeConfigValues } from '../../../framework/shared/plugin-contracts/configuration.js'
import type { ConfigDesired, ConfigReport } from "../contracts/operations.js";

const componentName = /^[a-z0-9][a-z0-9-]{0,127}$/
const configKey = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/
const secretKey = /(?:authorization|cookie|credential|password|passwd|private.?key|secret|token)/i

export function checkedRuntimeConfig(value: unknown): RuntimeConfigValues {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('runtime config values must be an object')
  const entries = Object.entries(value)
  if (entries.length > 64 || entries.some(([key, item]) => !configKey.test(key) || secretKey.test(key)
    || !['string', 'number', 'boolean'].includes(typeof item) || typeof item === 'number' && !Number.isFinite(item)
    || typeof item === 'string' && item.length > 4_096)) throw new Error('runtime config contains an invalid or sensitive value')
  return Object.fromEntries(entries) as RuntimeConfigValues
}

export function checkedConfigDesired(value: unknown, scope?: ConfigDesired['scope']): ConfigDesired {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid config Desired')
  const input = value as Partial<ConfigDesired>
  if (!['client', 'server'].includes(input.scope ?? '') || scope && input.scope !== scope || typeof input.componentId !== 'string' || !componentName.test(input.componentId)
    || !Number.isSafeInteger(input.revision) || input.revision! < 1) throw new Error('invalid config Desired')
  return { scope: input.scope!, componentId: input.componentId, revision: input.revision!, values: checkedRuntimeConfig(input.values) }
}

export function checkedConfigReports(value: unknown): ConfigReport[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 1_000) throw new Error('invalid config reports')
  const seen = new Set<string>()
  return value.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid config report')
    const input = raw as Partial<ConfigReport>
    if (typeof input.componentId !== 'string' || !componentName.test(input.componentId) || seen.has(input.componentId)
      || !Number.isSafeInteger(input.desiredRevision) || input.desiredRevision! < 1
      || input.appliedRevision !== undefined && (!Number.isSafeInteger(input.appliedRevision) || input.appliedRevision < 1 || input.appliedRevision > input.desiredRevision!)
      || input.error !== undefined && (typeof input.error !== 'string' || !input.error || input.error.length > 4_096)) throw new Error('invalid config report')
    seen.add(input.componentId)
    return { componentId: input.componentId, desiredRevision: input.desiredRevision!, ...(input.appliedRevision === undefined ? {} : { appliedRevision: input.appliedRevision }), ...(input.error === undefined ? {} : { error: input.error }) }
  })
}

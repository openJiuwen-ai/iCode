// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { load, JSON_SCHEMA } from 'js-yaml'
import { isDeepStrictEqual } from 'node:util'
import type { ServerRole } from './server-state.js'

const roles: ServerRole[] = ['control', 'business']
function projected(value: unknown, environment: Record<string, string>): unknown {
  if (typeof value === 'string') return value.replace(/\$\$|\$\{([A-Z][A-Z0-9_]*)(?:(:-|:\?)([^}]*))?\}/g, (match, key: string | undefined, operator: string | undefined, operand: string | undefined) => {
    if (match === '$$') return '$'
    const selected = environment[key!]
    if (operator === ':?' && !selected) throw new Error(`required Compose configuration is missing: ${key}`)
    return selected || (operator === ':-' ? operand! : '')
  })
  if (Array.isArray(value)) return value.map(item => projected(item, environment))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, projected(item, environment)]))
  return value
}
function compose(source: string) {
  const parsed = load(source, { schema: JSON_SCHEMA }) as { services?: Record<string, unknown> } | undefined
  if (!parsed || typeof parsed !== 'object' || !parsed.services || Object.keys(parsed.services).sort().join() !== 'business,control') throw new Error('server Compose must declare exactly the two owned Host services')
  return parsed
}

export function affectedServerRoles(input: { previousCompose?: string; nextCompose: string; previousValues?: Record<string, string>; nextValues: Record<string, string>; changedHosts: ServerRole[]; initialize: boolean }): ServerRole[] {
  const next = compose(input.nextCompose)
  if (!input.previousCompose || !input.previousValues) return [...roles]
  const previous = compose(input.previousCompose)
  const { services: previousServices, ...previousShared } = previous
  const { services: nextServices, ...nextShared } = next
  const sharedChanged = !isDeepStrictEqual(projected(previousShared, input.previousValues), projected(nextShared, input.nextValues))
    || input.previousValues.ICODE_SERVER_RUNTIME_SHA256 !== input.nextValues.ICODE_SERVER_RUNTIME_SHA256
  return roles.filter(role => sharedChanged || input.changedHosts.includes(role) || role === 'business' && input.initialize
    || !isDeepStrictEqual(projected(previousServices![role], input.previousValues!), projected(nextServices![role], input.nextValues)))
}

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginDatabaseIdentity as Identity } from './server-service.js'

export function physicalName(db: Identity, name: string) {
  if (![db.schema, name].every(id => typeof id === 'string' && /^[a-z][a-z0-9_]{0,62}$/.test(id))) throw new Error('Invalid database identifier')
  if (db.dialect === 'postgres') return name
  const target = db.schema + '__' + name
  if (db.schema.includes('__') || db.schema.endsWith('_') || target.length > 64) throw new Error('Ambiguous or oversized database identifier')
  return target
}

export function tableName(db: Identity, name: string) {
  const id = physicalName(db, name)
  switch (db.dialect) {
    case 'postgres': return '"' + db.schema + '"."' + id + '"'
    case 'mysql': return '`' + id + '`'
    case 'sqlite': return '"' + id + '"'
    default: throw new Error('Unknown plugin database dialect')
  }
}

export function bind(db: Identity, index: number) {
  if (!Number.isSafeInteger(index) || index < 1) throw new Error('Invalid parameter index')
  return db.dialect === 'postgres' ? '$' + index : '?'
}

export function params(db: Identity, text: string, values: unknown[] = []): [string, unknown[]] {
  if (db.dialect === 'postgres') return [text, values]
  const ordered: unknown[] = []
  const sql = text.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|--[^\n]*|\/\*[\s\S]*?\*\/|\$(\d+)/g, (token, key) => {
    if (!key) return token
    if (Number(key) < 1 || Number(key) > values.length) throw new Error('Missing query parameter')
    ordered.push(values[Number(key) - 1])
    return '?'
  })
  return [sql, ordered]
}

export function decodeJson<T = unknown>(db: Identity, value: unknown): T {
  return db.dialect !== 'postgres' && typeof value === 'string' ? JSON.parse(value) : value as T
}

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export class ReleaseError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message) }
}
export function reject(status: number, code: string, message: string): never { throw new ReleaseError(status, code, message) }
export type Check<T> = (input: unknown) => T
const invalid = (message: string): never => reject(400, 'invalid-input', message)
export const string = (max: number, empty = false): Check<string> => value => {
  if (typeof value !== 'string' || value.length > max || (!empty && !value.trim()) || value.includes(String.fromCharCode(0))) invalid('invalid string')
  return value as string
}
export const identifier: Check<string> = value => {
  const result = string(120)(value)
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:@/-]*$/.test(result)) invalid('invalid identifier')
  return result
}
export const integer = (min: number, max = Number.MAX_SAFE_INTEGER): Check<number> => value => {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) invalid('invalid integer')
  return value as number
}
export const enumeration = <T extends string>(...values: T[]): Check<T> => value => {
  if (typeof value !== 'string' || !values.includes(value as T)) invalid('invalid enum')
  return value as T
}
export const nullable = <T>(check: Check<T>): Check<T | null> => value => value === null ? null : check(value)
export const optional = <T>(check: Check<T>): Check<T | undefined> => value => value === undefined ? undefined : check(value)
export const array = <T>(check: Check<T>, max: number, min = 0): Check<T[]> => value => {
  if (!Array.isArray(value) || value.length > max || value.length < min) invalid('invalid array')
  return (value as unknown[]).map(check)
}
export const shape = <S extends Record<string, Check<unknown>>>(schema: S): Check<{ [K in keyof S]: ReturnType<S[K]> }> => value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('expected object')
  const record = value as Record<string, unknown>
  if (Object.keys(record).some(key => !Object.hasOwn(schema, key))) invalid('unknown field')
  return Object.fromEntries(Object.entries(schema).map(([key, check]) => [key, check(record[key])])) as { [K in keyof S]: ReturnType<S[K]> }
}
export const timestamp: Check<string> = value => {
  const result = string(40)(value)
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(result) || !Number.isFinite(Date.parse(result))) invalid('expected UTC timestamp')
  return result
}
export const url: Check<string> = value => {
  const result = string(2048)(value)
  let parsed: URL
  try { parsed = new URL(result) } catch { return invalid('invalid source URL') }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) invalid('source URL must be HTTPS without credentials/query/fragment')
  return result
}
export const digest: Check<string> = value => { const result = string(64)(value); if (!/^[0-9a-f]{64}$/.test(result)) invalid('invalid digest'); return result }
export function unique(values: string[], description: string): void {
  if (new Set(values).size !== values.length) reject(400, 'invalid-input', `duplicate ${description}`)
}

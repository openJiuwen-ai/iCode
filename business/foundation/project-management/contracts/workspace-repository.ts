// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const fail = (status: number, code: string, message: string): never => { throw Object.assign(new Error(`${code}: ${message}`), { status, code }) }
export const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(400, 'invalid-input', 'expected object')
  return value as Record<string, unknown>
}
export const keys = (value: Record<string, unknown>, allowed: string[]) => {
  if (Object.keys(value).some(key => !allowed.includes(key))) fail(400, 'invalid-input', 'unexpected field')
}
export const text = (value: unknown, max = 128): string => {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > max || value.includes('\0')) return fail(400, 'invalid-input', 'invalid string')
  return value
}
export const id = (value: unknown) => {
  const result = text(value)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(result)) return fail(400, 'invalid-input', 'invalid identifier')
  return result
}
export const revision = (value: unknown, minimum = 0): number => {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) return fail(400, 'invalid-input', 'invalid revision')
  return value as number
}
export function repositoryIdentity(value: unknown): string {
  const source = text(value, 2048)
  if (Array.from(source).some(c => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127)) return fail(400, 'invalid-repository', 'unexpected whitespace in remote URL')
  const hasScheme = source.includes('://')
  const scp = !hasScheme ? /^(?:([A-Za-z0-9._-]+)@)?([A-Za-z0-9.-]+):([^/].*)$/.exec(source) : null
  const address = scp
    ? (!scp[1] && /^\d+\//.test(scp[3]!)
      ? `https://${scp[2]}:${scp[3]}`
      : `ssh://${scp[1] ?? 'git'}@${scp[2]}/${scp[3]}`)
    : source
  if (!URL.canParse(address)) return fail(400, 'invalid-repository', 'invalid remote URL')
  const url = new URL(address)
  if (!['https:', 'ssh:'].includes(url.protocol) || url.password || url.search || url.hash
    || url.protocol === 'https:' && url.username || url.protocol === 'ssh:' && url.username && url.username !== 'git'
    || !url.hostname || /[\s%\\]/.test(url.pathname)) return fail(400, 'invalid-repository', 'expected credential-free HTTPS/SSH git remote')
  const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '')
  if (!path || path === '/' || path.includes('//')) return fail(400, 'invalid-repository', 'missing repository path')
  const port = url.port && !(url.protocol === 'ssh:' && url.port === '22') ? `:${url.port}` : ''
  return `${url.hostname.toLowerCase()}${port}${path}`
}
export function checkedBranch(value: unknown) {
  const branch = text(value, 200)
  if (branch.startsWith('-') || branch.endsWith('.') || branch.includes('..') || branch.includes('@{')
    || Array.from(branch).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || '~^:?*[\\'.includes(c)) || /\s/.test(branch) || branch.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock')))
    return fail(400, 'invalid-branch', 'invalid branch name')
  return branch
}

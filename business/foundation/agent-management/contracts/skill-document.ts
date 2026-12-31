// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function skillRelativePath(key: string): string {
  let value = key
  if (key.startsWith('path:')) {
    try { value = decodeURIComponent(key.slice(5)) } catch { throw new Error('Invalid Skill path encoding') }
    if (`path:${encodeURIComponent(value)}` !== key) throw new Error('Invalid Skill path encoding')
    if (value === '.') return value
  }
  const parts = value.split('/')
  if (value.length > 1024 || parts.length > 2 || parts.some(part => !part || part === '.' || part === '..' || /[\\<>:"|?*]/.test(part) || Array.from(part).some(char => char.charCodeAt(0) < 32) || /[. ]$/.test(part))) throw new Error('Invalid Skill relative path')
  if (!key.startsWith('path:') && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key)) throw new Error('Invalid Skill resource identity')
  return value
}

export function skillResourceKey(relativePath: string): string {
  const key = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(relativePath) ? relativePath : `path:${encodeURIComponent(relativePath)}`
  skillRelativePath(key)
  return key
}

export function checkedSkillResourceKey(key: unknown): asserts key is string {
  if (typeof key !== 'string') throw new Error('Invalid Skill resource identity')
  const source = /^source:([a-f0-9]{64}):(.+)$/.exec(key)
  const local = source ? source[2]! : key.startsWith('shared_') ? key.slice(7) : key.startsWith('project_') ? key.slice(8) : key
  skillRelativePath(local)
}

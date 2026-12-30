// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

function validSubpath(path: string): boolean {
  return path.startsWith('./') && !/[\\?#%:\s]/.test(path)
    && path.slice(2).split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== 'node_modules')
}

function sourcePath(path: string): boolean {
  return path.startsWith('./src/') && validSubpath(path) && /\.tsx?$/.test(path) && !path.endsWith('.d.ts')
}

export function matchWildcard(pattern: string, path: string): string | undefined {
  const star = pattern.indexOf('*')
  if (star < 0 || star !== pattern.lastIndexOf('*') || path.length < pattern.length - 1) return
  const suffix = pattern.slice(star + 1)
  if (path.startsWith(pattern.slice(0, star)) && path.endsWith(suffix)) return path.slice(star, path.length - suffix.length)
}

function outputPaths(source: string) {
  const stem = source.slice('./src/'.length).replace(/\.tsx?$/, '')
  return { types: `./types/packages/plugin-sdk/src/${stem}.d.ts`, default: `./dist/${stem}.js` }
}

export function inspectSdkExports(raw: unknown, sources: readonly string[]) {
  const errors: string[] = []
  const types: Record<string, string> = {}
  const runtime: Record<string, string> = {}
  const staged: Record<string, ReturnType<typeof outputPaths>> = {}
  const names = new Set<string>()
  const probes = new Set<string>()
  const outputs = new Map<string, string>()
  const plan = { errors, types, runtime, staged, names, probes, outputs }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.keys(raw).length) {
    errors.push('package.json exports: 请用非空对象声明 SDK 子路径。')
    return plan
  }
  const files = sources.filter(sourcePath)
  for (const [key, entry] of Object.entries(raw)) {
    const label = `package.json exports: ${key}`
    if (key !== '.' && !validSubpath(key)) {
      errors.push(`${label} 不是有效的 SDK 子路径。`)
      continue
    }
    const value = typeof entry === 'string' ? { types: entry, default: entry } : entry
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2
      || typeof value.types !== 'string' || typeof value.default !== 'string') {
      errors.push(`${label} 请使用字符串或仅含 types、default 的文件路径对象。`)
      continue
    }
    const target: string = value.default
    types[key] = value.types
    runtime[key] = target
    if (target !== value.types) {
      errors.push(`${label} 的 types (${value.types}) 和 default (${target}) 必须指向同一源码。`)
      continue
    }
    const wildcard = key.includes('*')
    if (!sourcePath(target) || wildcard !== target.includes('*') || key.indexOf('*') !== key.lastIndexOf('*')
      || target.indexOf('*') !== target.lastIndexOf('*')) {
      errors.push(`${label} -> ${target} 请使用 ./src/ 下的 .ts 或 .tsx 源码，键和目标同时使用一个星号或均不使用。`)
      continue
    }
    staged[key] = outputPaths(target)
    let matched = false
    for (const file of files) {
      const part = wildcard ? matchWildcard(target, file) : undefined
      if (wildcard ? part === undefined : file !== target) continue
      const name = key.replace('*', () => part ?? '')
      if (name !== '.' && !validSubpath(name)) continue
      if (part === '') {
        probes.add(name)
        continue
      }
      matched = true
      names.add(name)
      for (const path of Object.values(outputPaths(file))) outputs.set(path, name)
    }
    if (!matched) errors.push(`${label} -> ${target} 没有匹配的源码，星号必须匹配非空内容。`)
  }
  return plan
}

export function assertSdkOutputs(outputs: ReadonlyMap<string, string>, isFile: (path: string) => boolean) {
  for (const [path, name] of outputs) {
    if (!isFile(path)) throw new Error(`package.json exports: ${name} 缺少发布文件 ${path}。`)
  }
}

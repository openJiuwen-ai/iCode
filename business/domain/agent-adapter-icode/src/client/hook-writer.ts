// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { join } from 'node:path'
import { realpath } from 'node:fs/promises'
import type { HookWriterDescription, HookWriterEntriesRequest, HookWriterReading, HookWriterTarget } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-writer-contract'
import { hookAction, icodeHookEvents, parseIcodeHooks, patchIcodeHook, type HookRecord } from '@icode-teams/internal-agent-domain/icode-hooks'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'

export interface ChrysHookBinding { entry: string; target: string; configRoot: string; version: string; runtimeBindingDigest?: string }

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\0') ? value : undefined
const keyOf = (path: string) => path.split(/[\\/]/).at(-1)!
function validateDefinition(definition: Record<string, unknown>) {
  const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
  const keys = (value: Record<string, unknown>, allowed: string[], name: string) => { if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`${name} contains unsupported native fields`) }
  const optionalString = (value: unknown, name: string) => { if (value !== undefined && value !== null && typeof value !== 'string') throw new Error(`${name} must be a string`) }
  const strings = (value: unknown, name: string) => { if (value !== undefined && value !== null && (!Array.isArray(value) || value.some(item => typeof item !== 'string'))) throw new Error(`${name} must be a string array`) }
  keys(definition, ['event', 'enabled', 'description', 'run', 'execution', 'match'], 'Hook')
  optionalString(definition.description, 'description')
  if (!object(definition.run)) throw new Error('Hook run must be an object')
  keys(definition.run, ['type', 'path', 'argv', 'shell', 'args', 'env', 'cwd'], 'run')
  for (const field of ['path', 'shell', 'cwd']) optionalString(definition.run[field], `run.${field}`)
  strings(definition.run.args, 'run.args')
  strings(definition.run.argv, 'run.argv')
  if (definition.run.env !== undefined && definition.run.env !== null && (!object(definition.run.env) || Object.values(definition.run.env).some(value => typeof value !== 'string'))) throw new Error('run.env must be a string to string object')
  if (definition.execution !== undefined) {
    if (!object(definition.execution)) throw new Error('execution must be an object')
    const value = definition.execution
    keys(value, ['mode', 'detach', 'delivery', 'timeout_seconds', 'on_error'], 'execution')
    if (value.timeout_seconds !== undefined && (typeof value.timeout_seconds !== 'number' || !Number.isFinite(value.timeout_seconds) || value.timeout_seconds <= 0)) throw new Error('execution.timeout_seconds must be a positive finite number')
    if (value.detach !== undefined && typeof value.detach !== 'boolean') throw new Error('execution.detach must be boolean')
    if (value.delivery !== undefined && !['best_effort', 'durable'].includes(String(value.delivery))) throw new Error('Invalid execution.delivery')
    if (value.on_error !== undefined && !['block', 'warn', 'ignore'].includes(String(value.on_error))) throw new Error('Invalid execution.on_error')
  }
  if (definition.match !== undefined) {
    if (!object(definition.match)) throw new Error('match must be an object')
    const value = definition.match
    keys(value, ['profile', 'profiles', 'tool_kind', 'tool_name', 'args'], 'match')
    for (const field of ['profile', 'tool_kind', 'tool_name']) optionalString(value[field], `match.${field}`)
    strings(value.profiles, 'match.profiles')
    if (value.args !== undefined && value.args !== null) {
      if (!object(value.args)) throw new Error('match.args must be an object')
      for (const [name, arg] of Object.entries(value.args)) {
        if (!object(arg)) throw new Error(`match.args.${name} must be an object`)
        keys(arg, ['equals', 'contains', 'regex'], `match.args.${name}`)
        for (const field of ['equals', 'contains', 'regex']) optionalString(arg[field], `match.args.${name}.${field}`)
      }
    }
  }
}

function validateHookDocument(format: 'yaml' | 'json', content: string) {
  if (Buffer.byteLength(content) > 256 * 1024) throw new Error('Hook document exceeds the supported size')
  parseIcodeHooks(content, format)
}

function hookBindingFrom(raw: unknown): ChrysHookBinding | undefined {
  if (!record(raw) || raw.error) return undefined
  const paths = record(raw.paths) && record(raw.paths.config) ? raw.paths.config : undefined
  const configRoot = paths && paths.confidence === 'verified' ? text(paths.path) : undefined
  const entry = text(raw.entry), target = text(raw.target), version = text(raw.version)
  if (!configRoot || !entry || !target || !version) return undefined
  return { entry, target, configRoot, version, ...(raw.runtimeBindingDigest !== undefined ? { runtimeBindingDigest: text(raw.runtimeBindingDigest) } : {}) }
}

export function chrysHookBindings(status: unknown, isAttached?: (entry: string) => boolean): ChrysHookBinding[] {
  const discovery = record(status) && record(status.discovery) ? status.discovery : undefined
  if (!discovery || !Array.isArray(discovery.installations)) return []
  const selected = text(discovery.selected)
  const ordered = [...discovery.installations].sort((left, right) => {
    const leftSelected = record(left) && left.entry === selected ? 1 : 0
    const rightSelected = record(right) && right.entry === selected ? 1 : 0
    return rightSelected - leftSelected
  })
  const bindings: ChrysHookBinding[] = []
  const seenRoots = new Set<string>()
  for (const raw of ordered) {
    const binding = hookBindingFrom(raw)
    if (!binding) continue
    if (isAttached && !isAttached(binding.entry)) continue
    const rootKey = process.platform === 'win32' ? binding.configRoot.toLowerCase() : binding.configRoot
    if (seenRoots.has(rootKey)) continue
    seenRoots.add(rootKey)
    bindings.push(binding)
  }
  return bindings
}

export function selectedChrysHookBinding(status: unknown): ChrysHookBinding | undefined {
  const discovery = record(status) && record(status.discovery) ? status.discovery : undefined
  if (!discovery || !Array.isArray(discovery.installations)) return undefined
  const selected = text(discovery.selected)
  if (!selected) return chrysHookBindings(status)[0]
  for (const raw of discovery.installations) {
    if (!record(raw) || raw.entry !== selected) continue
    return hookBindingFrom(raw)
  }
  return undefined
}

const capabilities = (): HookWriterDescription['capabilities'] => ({
  list: true, register: true, update: true, setEnabled: true, remove: true, editable: true,
  kinds: ['hooks.yaml', 'hooks.yml', 'hooks.json'], events: [...icodeHookEvents],
  payload: 'iCode 原生 Hook 事件 JSON stdin；run/match/execution 保持原生定义，不执行 Hook 探测。',
})

const isAbsolutePath = (value: string): boolean => value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)
const isDeclaredBinding = (binding: ChrysHookBinding): boolean =>
  binding.version === 'declared' && binding.entry === binding.configRoot && binding.target === binding.configRoot && isAbsolutePath(binding.configRoot)
const preferredKindOf = (target: unknown): 'hooks.yaml' | 'hooks.yml' | 'hooks.json' | undefined =>
  record(target) && target.version === 'declared' && (target.kind === 'hooks.yaml' || target.kind === 'hooks.yml' || target.kind === 'hooks.json') ? target.kind : undefined

export function createChrysHookWriter(probe: () => Promise<ChrysHookBinding[] | ChrysHookBinding | undefined>) {
  const readBindings = async (): Promise<ChrysHookBinding[]> => {
    const value = await probe()
    if (!value) return []
    return Array.isArray(value) ? value : [value]
  }
  const description = (): HookWriterDescription => ({ tool: 'chrys', label: 'iCode', uiBundleId: 'agent-adapter-icode', capabilities: capabilities() })
  const bindingOf = (target: unknown): ChrysHookBinding => {
    if (!record(target) || target.tool !== 'chrys' || !record(target.binding)) throw new Error('The iCode Hook writer owns only the iCode target')
    const entry = text(target.binding.entry), targetPath = text(target.binding.target), configRoot = text(target.binding.configRoot)
    if (!entry || !targetPath || !configRoot) throw new Error('A complete iCode Hook installation binding is required')
    return { entry, target: targetPath, configRoot, version: text(target.version) ?? '', ...(target.binding.runtimeBindingDigest !== undefined ? { runtimeBindingDigest: text(target.binding.runtimeBindingDigest) } : {}) }
  }
  const fence = async (binding: ChrysHookBinding): Promise<void> => {
    const bindings = await readBindings()
    const matched = bindings.find(item => item.entry === binding.entry)
    if (!matched || matched.target !== binding.target || matched.configRoot !== binding.configRoot || matched.version !== binding.version || matched.runtimeBindingDigest !== binding.runtimeBindingDigest) throw new Error('iCode instance or configuration changed; inspect the selected installation again')
    if (await realpath(binding.entry) !== binding.target) throw new Error('iCode instance or configuration changed; inspect the selected installation again')
  }
  const ensureRoot = async (configRoot: string): Promise<void> => {
    if (!await checkedDirectory(configRoot)) throw new Error('iCode Hook configuration root is unavailable')
  }
  const fileOf = async (configRoot: string, preferredKind?: 'hooks.yaml' | 'hooks.yml' | 'hooks.json') => {
    await ensureRoot(configRoot)
    const directory = join(configRoot, 'hooks')
    let filename: 'hooks.yaml' | 'hooks.yml' | 'hooks.json' = preferredKind ?? 'hooks.yaml', content: string | undefined
    if (await checkedDirectory(directory)) {
      if (preferredKind) {
        content = await readBoundedFile(join(directory, preferredKind))
      } else {
        for (const name of ['hooks.yaml', 'hooks.yml', 'hooks.json'] as const) {
          const candidate = await readBoundedFile(join(directory, name))
          if (candidate !== undefined) { filename = name; content = candidate; break }
        }
      }
    }
    const format: 'yaml' | 'json' = filename.endsWith('.json') ? 'json' : 'yaml'
    const entries = (value: string) => parseIcodeHooks(value, format).hooks.map(hook => {
      const { id, ...definition } = hook
      return { id, definition, action: hookAction(hook) }
    })
    return { path: join(directory, filename), content, format, entries }
  }
  const targets = async (): Promise<HookWriterTarget[]> => {
    const bindings = await readBindings()
    const results: HookWriterTarget[] = []
    for (const item of bindings) {
      const file = await fileOf(item.configRoot)
      results.push({ tool: 'chrys', kind: keyOf(file.path), label: bindings.length > 1 ? `iCode · ${item.version}` : 'iCode', version: item.version, writable: true, binding: { entry: item.entry, target: item.target, configRoot: item.configRoot, ...(item.runtimeBindingDigest ? { runtimeBindingDigest: item.runtimeBindingDigest } : {}) } })
    }
    return results
  }
  const read = async (target: unknown): Promise<HookWriterReading> => {
    const binding = bindingOf(target)
    const file = await fileOf(binding.configRoot, preferredKindOf(target))
    return { path: file.path, ...(file.content === undefined ? {} : { content: file.content }), entries: file.content === undefined ? [] : file.entries(file.content) }
  }
  const patch = async (request: Record<string, unknown>): Promise<string> => {
    const binding = bindingOf(request.target)
    if (!isDeclaredBinding(binding)) await fence(binding)
    const file = await fileOf(binding.configRoot, preferredKindOf(request.target))
    const id = text(request.id)
    if (!id) throw new Error('A native Hook id is required')
    const definition = request.definition
    if (definition !== null && !record(definition)) throw new Error('Invalid iCode Hook definition')
    const content = request.content
    if (content !== undefined && (typeof content !== 'string' || content.includes('\0'))) throw new Error('Invalid iCode Hook file content')
    const base = content ?? 'version: 1\nhooks: []\n', hooks = parseIcodeHooks(base, file.format).hooks
    if (definition !== null) validateDefinition(definition)
    const next = definition === null ? null : { ...definition, id } as HookRecord
    const result = patchIcodeHook(base, file.format, hooks.some(hook => hook.id === id) ? id : null, next)
    validateHookDocument(file.format, result)
    return result
  }
  const entries = async (request: HookWriterEntriesRequest) => {
    const binding = bindingOf(request.target)
    if (!isDeclaredBinding(binding)) await fence(binding)
    if (typeof request.content !== 'string' || request.content.includes('\0')) throw new Error('Invalid iCode Hook content')
    const preferred = preferredKindOf(request.target)
    if (preferred) {
      await ensureRoot(binding.configRoot)
      const format: 'yaml' | 'json' = preferred.endsWith('.json') ? 'json' : 'yaml'
      return {
        entries: parseIcodeHooks(request.content, format).hooks.map(hook => {
          const { id, ...definition } = hook
          return { id, definition, action: hookAction(hook) }
        }),
      }
    }
    const file = await fileOf(binding.configRoot)
    return { entries: file.entries(request.content) }
  }
  const enabled = (definition: Record<string, unknown>, value: boolean) => ({ ...definition, enabled: value })
  return {
    describe: description,
    targets,
    read,
    patch,
    entries,
    enabled,
    async call(input: Record<string, unknown>): Promise<unknown> {
      const action = input.action
      if (action === 'hook-writer.describe') return description()
      if (action === 'hook-writer.targets') return { targets: await targets() }
      if (action === 'hook-writer.read') return await read(input.target)
      if (action === 'hook-writer.patch') return { content: await patch(input) }
      if (action === 'hook-writer.enabled') return { definition: enabled(record(input.definition) ? input.definition : {}, input.enabled === true) }
      if (action === 'hook-writer.entries') return await entries({ target: input.target as HookWriterTarget, content: input.content as string })
      throw new Error('The iCode Hook writer does not own this operation')
    },
  }
}

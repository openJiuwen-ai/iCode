// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { icodeHookEvents, parseIcodeHooks, patchIcodeHook, type HookRecord } from '@icode-teams/internal-agent-domain/icode-hooks'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import type { HookWriterDescription, HookWriterPatch, HookWriterReading, HookWriterTarget } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-writer-contract'
import type { HookWriter } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-writer-registry'
import type { NativeHookTarget } from '../../contract.js'
import { commitNativeHookFile, entryFingerprint, readOwnedScopes } from './owned-hooks.js'
import { sameConfigRoot } from './targets.js'


export interface DeclaredIcodeBinding {
  configRoot: string
  declaredAt: string
}

const DECLARED_ICODE_FILE = 'declared-icode.json'

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const isAbsoluteFile = (value: string): boolean => value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)

export async function readDeclaredIcode(dataDir: string): Promise<DeclaredIcodeBinding | undefined> {
  const raw = await readBoundedFile(join(dataDir, DECLARED_ICODE_FILE))
  if (raw === undefined) return undefined
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (error) {
    throw new Error(`声明的 iCode 配置目录状态无法解析（${join(dataDir, DECLARED_ICODE_FILE)}）：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!record(value) || Object.keys(value).sort().join(',') !== 'configRoot,declaredAt'
    || typeof value.configRoot !== 'string' || !isAbsoluteFile(value.configRoot)
    || typeof value.declaredAt !== 'string' || !value.declaredAt) {
    throw new Error(`声明的 iCode 配置目录状态非法（${join(dataDir, DECLARED_ICODE_FILE)}）`)
  }
  return { configRoot: value.configRoot, declaredAt: value.declaredAt }
}

async function writeDeclaredIcode(dataDir: string, binding: DeclaredIcodeBinding | null): Promise<void> {
  const file = join(dataDir, DECLARED_ICODE_FILE)
  if (binding === null) {
    await rm(file, { force: true })
    return
  }
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const staged = `${file}.tmp`
  await writeFile(staged, JSON.stringify(binding), { mode: 0o600, flush: true })
  await rename(staged, file)
}

export function declaredIcodeTarget(binding: DeclaredIcodeBinding): NativeHookTarget {
  return { tool: 'chrys', entry: binding.configRoot, target: binding.configRoot, configRoot: binding.configRoot, version: 'declared' }
}



export async function declaredIcodeAvailability(configRoot: string): Promise<{ state: 'healthy' | 'vanished' | 'unreadable'; reason?: string }> {
  const describe = (error: unknown): string => error instanceof Error ? error.message : String(error)
  let root: boolean
  try { root = await checkedDirectory(configRoot) } catch (error) { return { state: 'unreadable', reason: describe(error) } }
  if (!root) return { state: 'vanished', reason: `iCode Hook configuration root does not exist: ${configRoot}` }
  const directory = join(configRoot, 'hooks')
  let hooks: boolean
  try { hooks = await checkedDirectory(directory) } catch (error) { return { state: 'unreadable', reason: describe(error) } }
  if (!hooks) return { state: 'vanished', reason: `iCode Hook configuration directory does not exist: ${directory}` }
  try {
    for (const name of ['hooks.yaml', 'hooks.yml', 'hooks.json']) {
      if (await readBoundedFile(join(directory, name)) !== undefined) return { state: 'healthy' }
    }
  } catch (error) {
    return { state: 'unreadable', reason: describe(error) }
  }
  return { state: 'vanished', reason: `The iCode Hook configuration document is missing: ${join(directory, 'hooks.yaml')}` }
}

export async function retireDeclaredIcodeBlocks(configRoot: string, owned: Array<{ nativeId: string; fingerprint: string }>): Promise<string[]> {
  const directory = join(configRoot, 'hooks')
  if (!await checkedDirectory(configRoot)) return []
  if (!await checkedDirectory(directory)) return []
  const retired: string[] = []
  for (const name of ['hooks.yaml', 'hooks.yml', 'hooks.json']) {
    const path = join(directory, name)
    let content: string | undefined
    try {
      content = await readBoundedFile(path)
    } catch (error) {
      throw new Error(`iCode Hook 文档不可读，无法清理受管条目：${path}（${error instanceof Error ? error.message : String(error)}）`)
    }
    if (content === undefined) continue
    const format: 'yaml' | 'json' = name.endsWith('.json') ? 'json' : 'yaml'
    const doomed = parseIcodeHooks(content, format).hooks.filter(hook => {
      const item = owned.find(entry => entry.nativeId === hook.id)
      if (item === undefined) return false
      const { id, ...definition } = hook
      return entryFingerprint(definition as Record<string, unknown>) === item.fingerprint
    })
    if (!doomed.length) continue
    let next = content
    for (const hook of doomed) next = patchIcodeHook(next, format, String(hook.id), null)
    validateIcodeDocument(format, next)
    await commitNativeHookFile(path, next, content)
    retired.push(path)
  }
  return retired
}

function declaredIcodeWriterTarget(binding: DeclaredIcodeBinding): HookWriterTarget {
  return { tool: 'chrys', kind: 'hooks', label: 'iCode', version: 'declared', writable: true, binding: { entry: binding.configRoot, target: binding.configRoot, configRoot: binding.configRoot } }
}

const declaredDescription = (): HookWriterDescription => ({
  tool: 'chrys', label: 'iCode', uiBundleId: 'hook-management',
  capabilities: {
    list: true, register: true, update: true, setEnabled: true, remove: true,
    kinds: ['hooks.yaml', 'hooks.yml', 'hooks.json'], events: [...icodeHookEvents],
    payload: 'iCode 原生 Hook 事件 JSON stdin；run/match/execution 保持原生定义，不执行 Hook 探测。',
  },
})

function validateIcodeDefinition(definition: Record<string, unknown>): void {
  const keys = (value: Record<string, unknown>, allowed: string[], name: string) => {
    if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`${name} contains unsupported native fields`)
  }
  const optionalString = (value: unknown, name: string) => {
    if (value !== undefined && value !== null && typeof value !== 'string') throw new Error(`${name} must be a string`)
  }
  const strings = (value: unknown, name: string) => {
    if (value !== undefined && value !== null && (!Array.isArray(value) || value.some(item => typeof item !== 'string'))) throw new Error(`${name} must be a string array`)
  }
  keys(definition, ['event', 'enabled', 'description', 'run', 'execution', 'match'], 'Hook')
  optionalString(definition.description, 'description')
  if (!record(definition.run)) throw new Error('Hook run must be an object')
  keys(definition.run, ['type', 'path', 'argv', 'shell', 'args', 'env', 'cwd'], 'run')
  for (const field of ['path', 'shell', 'cwd']) optionalString(definition.run[field], `run.${field}`)
  strings(definition.run.args, 'run.args')
  strings(definition.run.argv, 'run.argv')
  if (definition.run.env !== undefined && definition.run.env !== null && (!record(definition.run.env) || Object.values(definition.run.env).some(value => typeof value !== 'string'))) throw new Error('run.env must be a string to string object')
  if (definition.execution !== undefined) {
    if (!record(definition.execution)) throw new Error('execution must be an object')
    const value = definition.execution
    keys(value, ['mode', 'detach', 'delivery', 'timeout_seconds', 'on_error'], 'execution')
    if (value.timeout_seconds !== undefined && (typeof value.timeout_seconds !== 'number' || !Number.isFinite(value.timeout_seconds) || value.timeout_seconds <= 0)) throw new Error('execution.timeout_seconds must be a positive finite number')
    if (value.detach !== undefined && typeof value.detach !== 'boolean') throw new Error('execution.detach must be boolean')
    if (value.delivery !== undefined && !['best_effort', 'durable'].includes(String(value.delivery))) throw new Error('Invalid execution.delivery')
    if (value.on_error !== undefined && !['block', 'warn', 'ignore'].includes(String(value.on_error))) throw new Error('Invalid execution.on_error')
  }
  if (definition.match !== undefined) {
    if (!record(definition.match)) throw new Error('match must be an object')
    const value = definition.match
    keys(value, ['profile', 'profiles', 'tool_kind', 'tool_name', 'args'], 'match')
    for (const field of ['profile', 'tool_kind', 'tool_name']) optionalString(value[field], `match.${field}`)
    strings(value.profiles, 'match.profiles')
    if (value.args !== undefined && value.args !== null) {
      if (!record(value.args)) throw new Error('match.args must be an object')
      for (const [name, arg] of Object.entries(value.args)) {
        if (!record(arg)) throw new Error(`match.args.${name} must be an object`)
        keys(arg, ['equals', 'contains', 'regex'], `match.args.${name}`)
        for (const field of ['equals', 'contains', 'regex']) optionalString(arg[field], `match.args.${name}.${field}`)
      }
    }
  }
}

function validateIcodeDocument(format: 'yaml' | 'json', content: string): void {
  if (Buffer.byteLength(content) > 256 * 1024) throw new Error('Hook document exceeds the supported size')
  parseIcodeHooks(content, format)
}

async function icodeFileOf(configRoot: string): Promise<{ path: string; content: string | undefined; format: 'yaml' | 'json' }> {
  if (!await checkedDirectory(configRoot)) throw new Error('iCode Hook configuration root is unavailable')
  const directory = join(configRoot, 'hooks')
  let filename = 'hooks.yaml', content: string | undefined
  if (await checkedDirectory(directory)) {
    for (const name of ['hooks.yaml', 'hooks.yml', 'hooks.json']) {
      const candidate = await readBoundedFile(join(directory, name))
      if (candidate !== undefined) { filename = name; content = candidate; break }
    }
  }
  const format: 'yaml' | 'json' = filename.endsWith('.json') ? 'json' : 'yaml'
  return { path: join(directory, filename), content, format }
}

async function declaredIcodeRead(binding: DeclaredIcodeBinding): Promise<HookWriterReading> {
  const file = await icodeFileOf(binding.configRoot)
  const entries = file.content === undefined ? [] : parseIcodeHooks(file.content, file.format).hooks.map(({ id, ...definition }) => ({ id, definition }))
  return { path: file.path, ...(file.content === undefined ? {} : { content: file.content }), entries }
}

export async function previewIcodeRotation(target: NativeHookTarget, dataDir: string): Promise<HookWriterReading | undefined> {
  if (target.tool !== 'chrys' || target.version !== 'declared') return undefined
  const binding = await readDeclaredIcode(dataDir)
  if (!binding || sameConfigRoot(binding.configRoot, target.configRoot)) return undefined
  if (target.entry !== target.configRoot || target.target !== target.configRoot || !isAbsoluteFile(target.configRoot)
    || !sameConfigRoot(await realpath(target.configRoot), target.configRoot)) throw new Error('Invalid iCode configuration root for rotation')
  return await declaredIcodeRead({ configRoot: target.configRoot, declaredAt: binding.declaredAt })
}

async function declaredIcodePatch(binding: DeclaredIcodeBinding, request: HookWriterPatch): Promise<string> {
  const file = await icodeFileOf(binding.configRoot)
  if (request.content !== undefined && (typeof request.content !== 'string' || request.content.includes('\0'))) throw new Error('Invalid iCode Hook file content')
  const base = request.content ?? 'version: 1\nhooks: []\n'
  const hooks = parseIcodeHooks(base, file.format).hooks
  if (request.definition !== null) validateIcodeDefinition(request.definition)
  const next = request.definition === null ? null : { ...request.definition, id: request.id } as HookRecord
  const result = patchIcodeHook(base, file.format, hooks.some(hook => hook.id === request.id) ? request.id : null, next)
  validateIcodeDocument(file.format, result)
  return result
}

async function declaredIcodeEntries(binding: DeclaredIcodeBinding, content: string): Promise<{ entries: Array<{ id: string; definition: Record<string, unknown> }> }> {
  if (typeof content !== 'string' || content.includes('\0')) throw new Error('Invalid iCode Hook content')
  const file = await icodeFileOf(binding.configRoot)
  return { entries: parseIcodeHooks(content, file.format).hooks.map(({ id, ...definition }) => ({ id, definition })) }
}

export function compositeIcodeWriter(remote: HookWriter, dataDir: string): HookWriter {
  const declaredFor = async (target: HookWriterTarget | undefined): Promise<DeclaredIcodeBinding | undefined> => {
    if (target === undefined || target.tool !== 'chrys') return undefined
    const binding = await readDeclaredIcode(dataDir)
    return binding !== undefined && sameConfigRoot(target.binding.configRoot, binding.configRoot) ? binding : undefined
  }
  return {
    async describe(target) {
      if (await declaredFor(target) !== undefined) return declaredDescription()
      return await remote.describe(target)
    },
    async targets() {
      const probed = await remote.targets()
      const binding = await readDeclaredIcode(dataDir)
      return [...probed, ...(binding === undefined ? [] : [declaredIcodeWriterTarget(binding)])]
    },
    async read(target) {
      const binding = await declaredFor(target)
      if (binding !== undefined) return await declaredIcodeRead(binding)
      return await remote.read(target)
    },
    async patch(request) {
      const binding = await declaredFor(request.target)
      if (binding !== undefined) return await declaredIcodePatch(binding, request)
      return await remote.patch(request)
    },
    async enabled(definition, enabled) {
      return { ...definition, enabled }
    },
    async entries(request) {
      const binding = await declaredFor(request.target)
      if (binding !== undefined) return await declaredIcodeEntries(binding, request.content)
      return await remote.entries(request)
    },
  }
}

async function declaredIcodeCondition(configRoot: string): Promise<{ usable: boolean; state: 'healthy' | 'vanished' | 'unreadable'; reason?: string }> {
  const describe = (error: unknown): string => error instanceof Error ? error.message : String(error)
  let root: boolean
  try { root = await checkedDirectory(configRoot) } catch (error) { return { usable: false, state: 'unreadable', reason: describe(error) } }
  if (!root) return { usable: false, state: 'vanished', reason: `iCode Hook configuration root does not exist: ${configRoot}` }
  const directory = join(configRoot, 'hooks')
  let hooks: boolean
  try { hooks = await checkedDirectory(directory) } catch (error) { return { usable: false, state: 'unreadable', reason: describe(error) } }
  if (!hooks) return { usable: true, state: 'healthy' }
  for (const name of ['hooks.yaml', 'hooks.yml', 'hooks.json']) {
    const path = join(directory, name)
    let content: string | undefined
    try { content = await readBoundedFile(path) } catch (error) { return { usable: false, state: 'unreadable', reason: `${path}：${describe(error)}` } }
    if (content === undefined) continue
    try { parseIcodeHooks(content, name.endsWith('.json') ? 'json' : 'yaml') }
    catch (error) { return { usable: false, state: 'unreadable', reason: `${path} 无法解析为 iCode Hook 文档：${describe(error)}` } }
    break
  }
  return { usable: true, state: 'healthy' }
}

export async function declaredIcodeUsability(configRoot: string): Promise<{ usable: true } | { usable: false; reason: string }> {
  const condition = await declaredIcodeCondition(configRoot)
  return condition.usable ? { usable: true } : { usable: false, reason: condition.reason ?? 'unavailable' }
}

export async function probeIcodeConfigRoot(configRoot: string): Promise<{ configRoot: string; usable: boolean; state: 'healthy' | 'vanished' | 'unreadable'; reason?: string }> {
  const condition = await declaredIcodeCondition(configRoot)
  return { configRoot, usable: condition.usable, state: condition.state, ...(condition.reason === undefined ? {} : { reason: condition.reason }) }
}

export async function declareIcodeConfigRoot(input: { configRoot: string | null }, dataDir: string, probedIcodeTargets: () => Promise<HookWriterTarget[]>): Promise<{ configRoot: string | null }> {
  const current = await readDeclaredIcode(dataDir)
  const hasRegistrations = async (binding: DeclaredIcodeBinding): Promise<boolean> =>
    (await readOwnedScopes(dataDir)).some(ledger =>
      ledger.target.tool === 'chrys' && sameConfigRoot(ledger.target.configRoot, binding.configRoot) && ledger.entries.length > 0)
  if (input.configRoot === null) {
    if (current !== undefined && await hasRegistrations(current)) {
      throw new Error('声明的 iCode 配置目录上还有登记：先移除这些登记，再撤回声明')
    }
    await writeDeclaredIcode(dataDir, null)
    return { configRoot: null }
  }
  const requested = resolve(input.configRoot)
  if (!await checkedDirectory(requested)) throw new Error(`声明的 iCode 配置目录不可用：${requested}`)
  const configRoot = await realpath(requested)
  const usable = await declaredIcodeUsability(configRoot)
  if (!usable.usable) throw new Error(`声明的 iCode 配置目录不可用：${configRoot}（${usable.reason}）`)
  const probed = await probedIcodeTargets()
  if (probed.length > 0) {
    throw new Error('已探测到 iCode 安装绑定（经 agent-adapter-icode）：请直接使用该安装，或先在实例管理中取消选择，再声明配置目录')
  }
  if (current !== undefined && !sameConfigRoot(current.configRoot, configRoot) && await hasRegistrations(current)) {
    throw new Error('当前声明的 iCode 配置目录上还有登记：先移除这些登记，再更换声明')
  }
  await writeDeclaredIcode(dataDir, { configRoot, declaredAt: new Date().toISOString() })
  return { configRoot }
}

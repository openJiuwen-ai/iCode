// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import type { HookWriterReading, HookWriterTarget } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-writer-contract'
import type { HookWriter } from './hook-writer-registry.js'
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

function declaredIcodeWriterTarget(binding: DeclaredIcodeBinding, kind = 'hooks'): HookWriterTarget {
  return { tool: 'chrys', kind, label: 'iCode', version: 'declared', writable: true, binding: { entry: binding.configRoot, target: binding.configRoot, configRoot: binding.configRoot } }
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

export async function retireDeclaredIcodeBlocks(
  configRoot: string,
  owned: Array<{ nativeId: string; fingerprint: string }>,
  writer: HookWriter,
): Promise<string[]> {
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
    const target = declaredIcodeWriterTarget({ configRoot, declaredAt: '' }, name)
    const parsed = await writer.entries({ target, content })
    const doomed = parsed.entries.filter(entry => {
      const item = owned.find(candidate => candidate.nativeId === entry.id)
      return item !== undefined && entryFingerprint(entry.definition) === item.fingerprint
    })
    if (!doomed.length) continue
    let next = content
    for (const entry of doomed) next = await writer.patch({ target, content: next, id: entry.id, definition: null })
    await writer.entries({ target, content: next })
    await commitNativeHookFile(path, next, content)
    retired.push(path)
  }
  return retired
}

export async function previewIcodeRotation(target: NativeHookTarget, dataDir: string, writer: HookWriter): Promise<HookWriterReading | undefined> {
  if (target.tool !== 'chrys' || target.version !== 'declared') return undefined
  const binding = await readDeclaredIcode(dataDir)
  if (!binding || sameConfigRoot(binding.configRoot, target.configRoot)) return undefined
  if (target.entry !== target.configRoot || target.target !== target.configRoot || !isAbsoluteFile(target.configRoot)
    || !sameConfigRoot(await realpath(target.configRoot), target.configRoot)) throw new Error('Invalid iCode configuration root for rotation')
  return await writer.read(declaredIcodeWriterTarget({ configRoot: target.configRoot, declaredAt: binding.declaredAt }))
}

export function compositeIcodeWriter(remote: HookWriter, dataDir: string): HookWriter {
  const declaredFor = async (target: HookWriterTarget | undefined): Promise<DeclaredIcodeBinding | undefined> => {
    if (target === undefined || target.tool !== 'chrys') return undefined
    const binding = await readDeclaredIcode(dataDir)
    return binding !== undefined && sameConfigRoot(target.binding.configRoot, binding.configRoot) ? binding : undefined
  }
  return {
    async describe(target) {
      return await remote.describe(target)
    },
    async targets() {
      const probed = await remote.targets()
      const binding = await readDeclaredIcode(dataDir)
      return [...probed, ...(binding === undefined ? [] : [declaredIcodeWriterTarget(binding)])]
    },
    async read(target) {
      const binding = await declaredFor(target)
      if (binding !== undefined) return await remote.read(declaredIcodeWriterTarget(binding, target.kind === 'hooks.yaml' || target.kind === 'hooks.yml' || target.kind === 'hooks.json' ? target.kind : 'hooks'))
      return await remote.read(target)
    },
    async patch(request) {
      const binding = await declaredFor(request.target)
      if (binding !== undefined) return await remote.patch({ ...request, target: declaredIcodeWriterTarget(binding, request.target.kind === 'hooks.yaml' || request.target.kind === 'hooks.yml' || request.target.kind === 'hooks.json' ? request.target.kind : 'hooks') })
      return await remote.patch(request)
    },
    async enabled(definition, enabled) {
      return remote.enabled ? await remote.enabled(definition, enabled) : { ...definition, enabled }
    },
    async entries(request) {
      const binding = await declaredFor(request.target)
      if (binding !== undefined) return await remote.entries({ ...request, target: declaredIcodeWriterTarget(binding, request.target.kind === 'hooks.yaml' || request.target.kind === 'hooks.yml' || request.target.kind === 'hooks.json' ? request.target.kind : 'hooks') })
      return await remote.entries(request)
    },
  }
}

async function declaredIcodeCondition(
  configRoot: string,
  writer: HookWriter,
): Promise<{ usable: boolean; state: 'healthy' | 'vanished' | 'unreadable'; reason?: string }> {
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
    try {
      await writer.entries({ target: declaredIcodeWriterTarget({ configRoot, declaredAt: '' }, name), content })
    } catch (error) {
      return { usable: false, state: 'unreadable', reason: `${path} 无法解析为 iCode Hook 文档：${describe(error)}` }
    }
    break
  }
  return { usable: true, state: 'healthy' }
}

export async function declaredIcodeUsability(configRoot: string, writer: HookWriter): Promise<{ usable: true } | { usable: false; reason: string }> {
  const condition = await declaredIcodeCondition(configRoot, writer)
  return condition.usable ? { usable: true } : { usable: false, reason: condition.reason ?? 'unavailable' }
}

export async function probeIcodeConfigRoot(
  configRoot: string,
  writer: HookWriter,
): Promise<{ configRoot: string; usable: boolean; state: 'healthy' | 'vanished' | 'unreadable'; reason?: string }> {
  const condition = await declaredIcodeCondition(configRoot, writer)
  return { configRoot, usable: condition.usable, state: condition.state, ...(condition.reason === undefined ? {} : { reason: condition.reason }) }
}

export async function declareIcodeConfigRoot(
  input: { configRoot: string | null },
  dataDir: string,
  writer: HookWriter,
): Promise<{ configRoot: string | null }> {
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
  const usable = await declaredIcodeUsability(configRoot, writer)
  if (!usable.usable) throw new Error(`声明的 iCode 配置目录不可用：${configRoot}（${usable.reason}）`)
  const probed = await writer.targets()
  if (probed.length > 0) {
    throw new Error('已探测到 iCode 安装绑定（经 agent-adapter-icode）：请直接使用该安装，或先在实例管理中取消选择，再声明配置目录')
  }
  if (current !== undefined && !sameConfigRoot(current.configRoot, configRoot) && await hasRegistrations(current)) {
    throw new Error('当前声明的 iCode 配置目录上还有登记：先移除这些登记，再更换声明')
  }
  await writeDeclaredIcode(dataDir, { configRoot, declaredAt: new Date().toISOString() })
  return { configRoot }
}

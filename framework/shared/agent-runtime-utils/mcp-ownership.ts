// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { parse as parseJsonc, type ParseError } from 'jsonc-parser'
import { parse as parseToml } from 'smol-toml'
import { parseDocument } from 'yaml'
import { configurationNotCommittedCode, isNotCommitted, type ConfigurationApplication, type ConfigurationDocument, type ConfigurationOperationLock, type McpBinding, type McpWrite } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { configurationPath } from './configuration-path.js'

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
function at(data: unknown, path: Array<string | number>): unknown {
  for (const key of path) {
    if (!data || typeof data !== 'object') return undefined
    data = (data as Record<string | number, unknown>)[key]
  }
  return data
}
function parseConfiguration(text: string, format: 'jsonc' | 'yaml' | 'toml'): Record<string, unknown> {
  let data: unknown
  if (format === 'toml') {
    try { data = parseToml(text) } catch (error) { const position = error as { line?: unknown; column?: unknown }; const location = typeof position.line === 'number' ? `（第 ${position.line} 行${typeof position.column === 'number' ? `，第 ${position.column} 列` : ''}）` : ''; throw new Error(`TOML 配置格式无效${location}，请检查原始配置文件。`) }
  } else if (format === 'yaml') {
    const document = parseDocument(text, { uniqueKeys: true })
    if (document.errors.length) throw new Error(document.errors[0].message)
    data = document.toJS()
  } else {
    const errors: ParseError[] = []
    data = parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false })
    if (errors.length) throw new Error('原生配置格式无效')
  }
  if (!object(data)) throw new Error('原生配置必须是对象')
  return data
}

type Terminal = { state: 'managed' | 'released'; owner: string; generation: string; operationId: string; revision?: string }
type Marker = Omit<Terminal, 'state'> & { state: 'writing' | Terminal['state']; previous?: string | null; prior?: Terminal | null; before?: string; cancelling?: boolean }
export interface McpObservation { proposal?: string; entry: string; generation: string | null; owned: boolean; fingerprint: string; state?: Marker['state']; operationId?: string; revision?: string }
export type { McpWrite } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const stable = (value: unknown) => JSON.stringify(value, (_, row) => object(row) ? Object.fromEntries(Object.keys(row).sort().map(k => [k, row[k]])) : row)
const mac = (key: string, value: unknown) => createHmac('sha256', key).update(stable(value)).digest('hex')
const uuid = (value: unknown) => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value)
const noEntry = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const stale = () => new Error('MCP 连接或接管代次已变化，请重新预览')
const pending = () => new Error('MCP 交接尚未核实，不能改写或移除该连接，请先核对原操作')
const notCommitted = (error: unknown) => {
  if (isNotCommitted(error)) return error
  return Object.assign(new Error(error instanceof Error ? error.message : String(error), { cause: error }), { code: configurationNotCommittedCode })
}
export const mcpLibraryIdentity = async (dataDir: string) => {
  const path = await configurationPath(dataDir), info = await stat(path, { bigint: true })
  if (!info.isDirectory() || !info.ino) throw new Error('资源库实例身份无法核实')
  return hash(JSON.stringify([path, String(info.dev), String(info.ino), String(info.birthtimeNs)]))
}

function entries(tool: string, content: string) {
  const rows = new Map<string, unknown>()
  const add = (name: unknown, row: unknown) => {
    if (typeof name !== 'string' || !name || rows.has(name) || !object(row)) throw new Error('MCP 连接名称重复或定义无效，无法唯一定位')
    rows.set(name, row)
  }
  if (!content.trim()) return rows
  if (tool === 'dsh') {
    const yaml = parseDocument(content, { uniqueKeys: true })
    if (yaml.errors.length) throw new Error('无法核实 DeepSeek Harness 补丁')
    const blocks: unknown = yaml.toJS()
    if (!Array.isArray(blocks)) throw new Error('DeepSeek Harness 补丁结构无效')
    for (const block of blocks) if (Array.isArray(block?.insert)) for (const row of block.insert) {
      if (row?.name === '@deepseek-ai/dsh-mcp-manager/server') add(row.config?.serverName, row)
    }
    return rows
  }
  const data = parseConfiguration(content, tool === 'codex' ? 'toml' : tool === 'icode' ? 'yaml' : 'jsonc')
  if (tool === 'icode') {
    const servers = at(data, ['tools', 'mcp']) ?? []
    if (!Array.isArray(servers)) throw new Error('iCode MCP 声明无效')
    for (const server of servers) add(server?.name, server)
    return rows
  }
  const map = tool === 'codex' ? data.mcp_servers : tool === 'claude-code' ? data.mcpServers : tool === 'opencode' ? at(data, ['mcp', 'servers']) ?? data.mcp : undefined
  if (map !== undefined && !object(map)) throw new Error('MCP 声明结构无效')
  for (const [name, row] of Object.entries(map ?? {})) add(name, row)
  return rows
}

export const builtinMcpFile = (root: string, role: string) => join(root, 'agents', 'teams-' + hash(role) + '.yaml')
export function mcpDocumentFile(tool: string, document: ConfigurationDocument) {
  if (document.path && isAbsolute(document.path)) return document.path
  if (tool === 'icode') {
    const native = document.native as { inventory?: { target?: { configRoot?: string } }; document?: { resource?: { key?: string; builtin?: boolean } } }
    const role = native.document?.resource, root = native.inventory?.target?.configRoot
    if (role?.builtin && role.key && root && isAbsolute(root)) return builtinMcpFile(root, role.key)
  }
  throw new Error('此 Agent 未提供可核对的 MCP 用户文件，请从原生配置入口管理')
}

async function address(file: string, name: string) {
  const path = await configurationPath(file)
  const root = join(dirname(path), '.teams-mcp-ownership')
  const entry = hash(JSON.stringify([path, name]))
  return { root, entry, marker: join(root, entry + '.json'), key: join(root, 'secret'), lock: join(root, hash(path) + '.lock') }
}

type Address = Awaited<ReturnType<typeof address>>
async function secureRoot(root: string, create = false) {
  if (create) await mkdir(root, { mode: 0o700, recursive: true })
  let info
  try { info = await lstat(root) } catch (error) { if (!create && noEntry(error)) return false; throw error }
  if (!info.isDirectory() || info.isSymbolicLink() || process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o077))) throw new Error('MCP 共享接管目录并非当前用户私有位置')
  return true
}

async function readPrivate(path: string) {
  let info
  try { info = await lstat(path) } catch (error) { if (noEntry(error)) return undefined; throw error }
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 8192) throw new Error('MCP 接管凭据类型无效')
  return readFile(path, 'utf8')
}
const put = (path: string, value: unknown) => putPrivate(path, JSON.stringify(value))
async function putPrivate(path: string, bytes: string) {
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temp, bytes, { flag: 'wx', mode: 0o600, flush: true })
    await rename(temp, path)
  } finally { await rm(temp, { force: true }) }
}
async function readMarker(loc: Address): Promise<Marker | undefined> {
  const raw = await readPrivate(loc.marker)
  if (raw === undefined) return undefined
  const marker = JSON.parse(raw)
  if (marker?.state === 'handover') {
    if (!/^[a-f0-9]{64}$/.test(marker.before) || marker.cancelling !== undefined && marker.cancelling !== true) throw new Error('MCP 交接凭据损坏')
    const prior = marker.prior
    if (prior === null ? marker.previous !== null : !prior || !['managed','released'].includes(prior.state)
      || !uuid(prior.generation) || prior.generation !== marker.previous || !/^[a-f0-9]{64}$/.test(prior.owner)
      || !/^[a-f0-9]{32}$/.test(prior.operationId) || prior.prior !== undefined) throw new Error('MCP 前次接管凭据损坏')
    marker.state = 'writing'
  }
  if (!marker || !['writing', 'managed', 'released'].includes(marker.state) || !uuid(marker.generation) || !/^[a-f0-9]{64}$/.test(marker.owner) || !/^[a-f0-9]{32}$/.test(marker.operationId)) throw new Error('MCP 接管标记损坏，不能确认删除权限')
  return marker
}
async function secret(loc: Address, create = false) {
  if (create && await readPrivate(loc.key) === undefined) {
    try { await writeFile(loc.key, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600, flush: true }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  const key = await readPrivate(loc.key)
  if (!key || !/^[a-f0-9]{64}$/.test(key)) throw new Error('MCP 接管密钥丢失或无效，请从原生配置入口核对')
  return key
}

const previewKey = randomBytes(32).toString('hex')
export async function inspectMcpOwnership(dataDir: string, tool: string, document: ConfigurationDocument): Promise<McpObservation> {
  if (!['icode','codex','claude-code','dsh','opencode'].includes(tool) || document.readOnly || document.resource.readOnly || tool === 'dsh' && !document.resource.id.includes('/mcp-row/')) throw new Error('此目标不支持安全接管 MCP 连接')
  const name = document.resource.name, loc = await address(mcpDocumentFile(tool, document), name)
  const marker = await secureRoot(loc.root) ? await readMarker(loc) : undefined
  const proposed = entries(tool, document.content).get(name)
  if (!proposed) throw new Error('未在实际文档中找到此 MCP 连接')
  const current = document.originalContent === undefined ? proposed : entries(tool, document.originalContent).get(name)
  const proposal = document.originalContent === undefined ? undefined : mac(previewKey, [current, proposed])
  if (!marker) return { entry: loc.entry, generation: null, owned: false, fingerprint: '', proposal }
  const key = await secret(loc)
  return { entry: loc.entry, generation: marker.generation, state: marker.state, operationId: marker.operationId, revision: marker.revision, proposal,
    owned: marker.state === 'managed' && marker.owner === await mcpLibraryIdentity(dataDir), fingerprint: current ? mac(key, current) : '' }
}

const permit = (loc: Address, operation: string) => {
  if (!/^[a-f0-9]{32}$/.test(operation)) throw new Error('无效 MCP 操作号')
  return join(loc.root, loc.entry + '.' + operation + '.pending')
}
export async function planMcpOwnership(dataDir: string, tool: string, document: ConfigurationDocument, operationId: string, previous?: ConfigurationApplication, expected?: McpObservation, removing = false): Promise<McpWrite> {
  const seen = await inspectMcpOwnership(dataDir, tool, document)
  if (seen.state === 'writing') throw pending()
  if (expected && (seen.entry !== expected.entry || seen.generation !== expected.generation || seen.owned !== expected.owned || seen.fingerprint !== expected.fingerprint || seen.proposal !== expected.proposal)) throw stale()
  const prior = previous?.mcpBinding
  if (removing && (!prior || !seen.owned || prior.entry !== seen.entry || prior.generation !== seen.generation)) throw stale()
  const name = document.resource.name, loc = await address(mcpDocumentFile(tool, document), name)
  if (loc.entry !== seen.entry) throw stale()
  await secureRoot(loc.root, true)
  const key = await secret(loc, true)
  const local = join(dataDir, 'mcp-bindings')
  await secureRoot(local, true)
  await put(join(local, seen.entry + '.json'), { path: await configurationPath(mcpDocumentFile(tool, document)), name })
  const binding = { entry: seen.entry, id: prior?.entry === seen.entry ? prior.id : randomUUID(), generation: randomUUID(), fingerprint: mac(key, entries(tool, document.content).get(name)) }
  const write: McpWrite = { owner: await mcpLibraryIdentity(dataDir), operationId, action: removing ? 'remove' : 'save', expectedGeneration: seen.generation, binding, name, revision: document.revision }
  return write
}

const cancelledPermit = (key: string, owner: string, binding: McpBinding, operationId: string) =>
  ({ cancelled: mac(key, [owner, binding.entry, binding.generation, operationId]) })

export async function issueMcpPermit(dataDir: string, write: McpWrite) {
  const loc = await savedAddress(dataDir, write.binding)
  const key = await secret(loc)
  if (write.owner !== await mcpLibraryIdentity(dataDir) || loc.name !== write.name) throw stale()
  const path = permit(loc, write.operationId)
  if (await readPrivate(path) !== undefined) throw stale()
  await putPrivate(path, mac(key, write))
}

export async function prepareMcpOwnership(...args: Parameters<typeof planMcpOwnership>) {
  const write = await planMcpOwnership(...args)
  await issueMcpPermit(args[0], write)
  return write
}

const application = new AsyncLocalStorage<{ intent: McpWrite; committed: boolean }>()
export async function authorizedMcpWrite<T>(intent: McpWrite, operation: 'save' | 'remove', document: ConfigurationDocument, run: () => Promise<T>) {
  if (intent.action !== operation || intent.name !== document.resource.name || intent.revision !== document.revision || !uuid(intent.binding?.generation)) throw notCommitted(stale())
  const state = { intent, committed: false }
  const result = await application.run(state, run)
  if (!state.committed) throw new Error('适配器未提供 MCP 写端回执，不能登记接管')
  return result
}

async function beforeContent(path: string) {
  try {
    if ((await stat(path)).size > 8 * 1024 * 1024) throw new Error('MCP 配置超过核对上限')
    return await readFile(path, 'utf8')
  } catch (error) { if (noEntry(error)) return ''; throw error }
}

export async function withMcpNativeWrite<T>(tool: string, file: string, lock: ConfigurationOperationLock, run: () => Promise<T>, proposed?: string): Promise<T> {
  const state = application.getStore(), intent = state?.intent
  const preCommitFailure = (error: unknown): never => { throw intent ? notCommitted(error) : error }
  const loc = await address(file, intent?.name ?? '').catch(preCommitFailure)
  if (!await secureRoot(loc.root).catch(preCommitFailure)) {
    if (intent) throw notCommitted(stale())
    return run()
  }
  const release = await lock(loc.lock, { waitMs: 8_000 }).catch(preCommitFailure)
  const assertHeld = () => (release as { assertHeld?: () => void }).assertHeld?.()
  try {
    assertHeld()
    if (!intent || !state) {
      const released: Array<{ path: string; value: Marker }> = []
      if (proposed !== undefined) {
        try {
          const old = entries(tool, await beforeContent(file)), next = entries(tool, proposed)
          for (const name of new Set([...old.keys(), ...next.keys()])) {
            const row = old.get(name), updated = next.get(name)
            if (stable(row) === stable(updated)) continue
            const target = await address(file, name), marker = await readMarker(target)
            if (marker?.state === 'writing') throw pending()
            const changedIdentity = !row || !updated || tool === 'dsh' && object(row) && object(updated) && row.id !== updated.id
            if (marker?.state === 'managed' && changedIdentity) released.push({ path: target.marker, value: { ...marker, state: 'released', generation: randomUUID() } })
          }
        } catch (error) { throw notCommitted(error) }
      }
      const result = await run()
      assertHeld()
      for (const item of released) await put(item.path, item.value)
      return result
    }
    let previous: Marker | undefined, writing!: Marker, key!: string, marked = false
    const permitPath = permit(loc, intent.operationId)
    try {
      key = await secret(loc)
      if (state.committed || loc.entry !== intent.binding.entry || await readPrivate(permitPath) !== mac(key, intent)) throw stale()
      previous = await readMarker(loc)
      if (previous?.state === 'writing') throw pending()
      if ((previous?.generation ?? null) !== intent.expectedGeneration || intent.action === 'remove' && (previous?.owner !== intent.owner || previous.state !== 'managed')) throw stale()
      if (proposed === undefined) throw new Error('MCP 写入缺少实际目标内容')
      const next = entries(tool, proposed).get(intent.name)
      if (intent.action === 'remove' ? next !== undefined : !next || mac(key, next) !== intent.binding.fingerprint) throw stale()
      writing = { state: 'writing', operationId: intent.operationId, generation: intent.binding.generation, owner: intent.owner, previous: intent.expectedGeneration }
      await put(loc.marker, { ...writing, state: 'handover', prior: previous ?? null, before: mac(key, await beforeContent(file)) })
      marked = true
      await rm(permitPath)
    } catch (error) {
      if (marked) {
        try { if (previous) await put(loc.marker, previous); else await rm(loc.marker, { force: true }) }
        catch (restore) { throw new AggregateError([error, restore], error instanceof Error ? error.message : String(error)) }
      }
      throw notCommitted(error)
    }
    let result: T
    try { assertHeld(); result = await run() }
    catch (error) {
      if (isNotCommitted(error)) {
        try {
          assertHeld()
          await put(permitPath, cancelledPermit(key, intent.owner, intent.binding, intent.operationId))
          if (previous) await put(loc.marker, previous)
          else await rm(loc.marker)
        } catch (restore) { throw new AggregateError([error, restore], error instanceof Error ? error.message : String(error)) }
      }
      throw error
    }
    const saved = (result as { document?: { revision?: string; content?: string; path?: string } }).document
    if (!saved?.revision || typeof saved.content !== 'string' || !saved.path || (await address(saved.path, intent.name)).entry !== loc.entry) throw pending()
    const actual = entries(tool, saved.content).get(intent.name)
    if (intent.action === 'remove' ? actual !== undefined : !actual || mac(key, actual) !== intent.binding.fingerprint) throw pending()
    assertHeld()
    if ((await readMarker(loc))?.generation !== writing.generation) throw pending()
    await put(loc.marker, { state: intent.action === 'remove' ? 'released' : 'managed', operationId: intent.operationId, generation: intent.binding.generation, owner: intent.owner, revision: saved.revision })
    state.committed = true
    return result
  } finally { await release() }
}

export async function verifyMcpReceipt(dataDir: string, tool: string, document: ConfigurationDocument, binding: McpBinding, operationId: string) {
  const seen = await inspectMcpOwnership(dataDir, tool, { ...document, originalContent: undefined })
  return seen.owned && seen.entry === binding.entry && seen.generation === binding.generation && seen.operationId === operationId && seen.revision === document.revision && seen.fingerprint === binding.fingerprint
}

async function savedAddress(dataDir: string, binding: McpBinding) {
  if (!/^[a-f0-9]{64}$/.test(binding.entry)) throw stale()
  const archive = await readPrivate(join(dataDir, 'mcp-bindings', binding.entry + '.json'))
  if (!archive) throw new Error('原 MCP 物理位置无法核对，无法更新共享接管标记')
  const { path, name } = JSON.parse(archive)
  const loc = await address(path, name)
  if (loc.entry !== binding.entry) throw stale()
  return { ...loc, path: String(path), name: String(name) }
}

export async function verifyMcpRemovalReceipt(dataDir: string, write: Pick<McpWrite, 'binding' | 'operationId' | 'action'>) {
  const loc = await savedAddress(dataDir, write.binding)
  const marker = await secureRoot(loc.root) ? await readMarker(loc) : undefined
  return write.action === 'remove' && marker?.state === 'released' && marker.owner === await mcpLibraryIdentity(dataDir)
    && marker.generation === write.binding.generation && marker.operationId === write.operationId && !!marker.revision
}

export async function mcpAbsentAtSavedAddress(dataDir: string, binding: McpBinding, tool: string) {
  const loc = await savedAddress(dataDir, binding)
  return !entries(tool, await beforeContent(loc.path)).has(loc.name)
}

export async function pendingMcpHandover(dataDir: string, binding: McpBinding) {
  const loc = await savedAddress(dataDir, binding)
  const marker = await secureRoot(loc.root) ? await readMarker(loc) : undefined
  if (marker?.state !== 'writing') return
  if (marker.previous !== binding.generation || marker.prior?.state !== 'managed' || marker.prior.owner !== await mcpLibraryIdentity(dataDir)) throw pending()
  return { generation: marker.generation, operationId: marker.operationId }
}

export async function checkMcpHandover(dataDir: string, binding: McpBinding, lock: ConfigurationOperationLock,
  expected?: { generation: string; operationId: string }) {
  const loc = await savedAddress(dataDir, binding)
  if (!await secureRoot(loc.root)) {
    if (expected) throw stale()
    return
  }
  const release = await lock(loc.lock)
  try {
    const actual = await readMarker(loc)
    if (!expected) {
      if (actual?.state === 'writing') throw pending()
      return
    }
    if (actual?.state !== 'writing' || actual.previous !== binding.generation ||
        actual.prior?.state !== 'managed' || actual.prior.owner !== await mcpLibraryIdentity(dataDir) ||
        actual.generation !== expected.generation || actual.operationId !== expected.operationId) throw stale()
    await rm(permit(loc, actual.operationId), { force: true })
    await put(loc.marker, { state: 'released', owner: actual.owner, operationId: actual.operationId, generation: randomUUID() })
  } finally { await release() }
}

export async function settleUnusedMcpWrite(dataDir: string, binding: McpBinding, operationId: string, lock: ConfigurationOperationLock,
  prepared = false, releasePin?: () => Promise<void>) {
  const loc = await savedAddress(dataDir, binding)
  if (!await secureRoot(loc.root)) return false
  const path = permit(loc, operationId)
  const release = await lock(loc.lock, { waitMs: 8_000 })
  try {
    const marker = await readMarker(loc)
    const raw = await readPrivate(path)
    const owner = await mcpLibraryIdentity(dataDir), key = await secret(loc)
    const receipt = cancelledPermit(key, owner, binding, operationId)
    const cancelled = raw === JSON.stringify(receipt)
    const restoring = marker?.generation === binding.generation
    if ((!prepared || restoring) && raw !== undefined && !cancelled && !/^[a-f0-9]{64}$/.test(raw)) throw new Error('MCP 写入许可损坏，不能确认提交状态')
    if (restoring) {
      if (marker.operationId !== operationId || marker.owner !== owner || marker.state !== 'writing'
        || !marker.before || marker.prior === undefined || !(raw || marker.cancelling)) return false
      if (mac(key, await beforeContent(loc.path)) !== marker.before) return false
    } else if (!prepared && !raw) return false
    if (!cancelled) await put(path, receipt)
    if (restoring) {
      if (marker.prior) await put(loc.marker, marker.prior)
      else await rm(loc.marker)
    }
  } finally { await release() }
  if (releasePin) {
    await releasePin()
    await rm(path, { force: true })
  }
  return true
}

export async function releaseMcpOwnership(dataDir: string, binding: McpBinding, operationId: string | undefined, lock: ConfigurationOperationLock) {
  const loc = await savedAddress(dataDir, binding)
  if (!await secureRoot(loc.root)) return
  const release = await lock(loc.lock, { waitMs: 8_000 })
  try {
    const marker = await readMarker(loc)
    if (operationId) await rm(permit(loc, operationId), { force: true })
    if (!marker || marker.generation !== binding.generation || marker.owner !== await mcpLibraryIdentity(dataDir) || marker.state === 'released') return
    if (marker.state === 'writing' && marker.operationId !== operationId) throw pending()
    await put(loc.marker, { state: 'released', owner: marker.owner, operationId: marker.operationId, generation: randomUUID() })
  } finally { await release() }
}

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { McpBinding, SharedConfigurationResource, ConfigurationOperationLock, McpTargetIdentity } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { checkedMcpFiles, slotManifest, type McpContentFile, type McpContentMetadata } from './mcp-manifest.js'
import { mcpLibraryIdentity } from './mcp-ownership.js'
import { readSkillFile } from './skill-file-snapshot.js'
import { mcpContentMaximumBytes } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-distribution'

export { checkedMcpFiles, mcpContentDigest, mcpFileMetadataMaximumBytes, slotManifest, type McpContentFile, type McpContentMetadata } from './mcp-manifest.js'

export interface McpApplicationPin { previousBinding?: McpBinding; installationId?: string; binding: McpBinding; operationId: string; resourceId: string; resourceRevision: string; created: boolean }
export type McpContentPin = ({ version: 2 } | { version: 3; libraryId: string; action: 'save' | 'remove'; phase: 'prepared' | 'issued' }) & { id: string; digest: string; target: string; nativeId: string; createdAt: string; application: McpApplicationPin; targetIdentity?: McpTargetIdentity }
export function checkMcpBinding(binding: unknown): asserts binding is McpBinding {
  const row = binding as McpBinding
  if (!row || Object.keys(row).sort().join(',') !== 'entry,fingerprint,generation,id'
    || ![row.id, row.generation].every(id => typeof id === 'string' && programUuid.test(id))
    || ![row.entry, row.fingerprint].every(hash => typeof hash === 'string' && digestPattern.test(hash))) throw new Error('无效 MCP 接管记录')
}
export function checkedMcpTargetIdentity(value: unknown): McpTargetIdentity {
  const v = value as McpTargetIdentity | null
  if (!v || Object.keys(v).sort().join(',') !== 'adapterId,instanceId,root,source' || ![v.adapterId, v.instanceId, v.root].every(item => typeof item === 'string' && item.length > 0 && item.length <= 4096 && !item.includes('\0')) || !['configRoot', 'entry', 'mcpFile'].includes(v.source)) throw new Error('MCP 目标物理身份损坏')
  return v
}

const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const digestPattern = /^[a-f0-9]{64}$/
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

export async function readMcpSlot(slot: string, digest: string): Promise<McpContentFile[]> {
  const location = join(slot, 'files')
  for (const dir of [slot, location]) {
    const stat = await lstat(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('MCP 目录身份无效')
  }
  if ((await readdir(slot)).sort().join(',') !== 'files,manifest.json') throw new Error('MCP 内容归属目录出现未登记文件，已保留原件')
  const value = await slotManifest(slot, digest)
  const metadataByPath = new Map<string, McpContentMetadata>(value.files.map((file: McpContentMetadata) => [file.path, file]))
  const directories = new Set<string>()
  for (const path of metadataByPath.keys()) { const parts = path.split('/'); for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join('/')) }
  const result: McpContentFile[] = [], expected = new Set(metadataByPath.keys())
  let bytes = 0
  async function visit(path: string, prefix: string) {
    for (const item of await readdir(path, { withFileTypes: true })) {
      const name = prefix + item.name, pathName = join(path, item.name), stat = await lstat(pathName)
      if (stat.isSymbolicLink()) throw new Error('MCP 文件不能包含链接')
      if (stat.isDirectory()) { if (!directories.has(name)) throw new Error('MCP 程序包出现未登记目录'); await visit(pathName, name + '/') }
      else if (stat.isFile()) {
        if (!expected.delete(name) || stat.nlink !== 1 || stat.size > mcpContentMaximumBytes - bytes) throw new Error('MCP 程序包已变化或超过大小限制')
        const { bytes: content } = await readSkillFile(pathName, mcpContentMaximumBytes - bytes); bytes += content.length
        if (bytes > mcpContentMaximumBytes) throw new Error('MCP 程序包超过大小限制')
        const metadata = metadataByPath.get(name)!
        if (hash(content) !== metadata.sha256) throw new Error('MCP 程序文件已修改，请重新导入；原文件已保留')
        result.push({ path: metadata.path, content: content.toString('base64'), sha256: metadata.sha256, ...(metadata.executable ? { executable: true } : {}) })
      } else throw new Error('MCP 包含不支持的文件类型')
    }
  }
  await visit(location, '')
  if (expected.size) throw new Error('MCP 程序文件缺失，请重新获取')
  return result.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}

export function mcpContentStore(dataDir: string, acquireLock: ConfigurationOperationLock) {
  const pins = join(dataDir, 'mcp-pins'), transactions = join(dataDir, 'mcp-transactions')
  const plainDirectory = async (path: string) => { const stat = await lstat(path); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('MCP 受管路径被替换，已停止操作') }
  const locked = async <T>(work: () => Promise<T>, maintenance?: string[]) => {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const release = await acquireLock(join(dataDir, 'mcp-content.lock'), { waitMs: 8000 })
    try {
      try { await clearTransactions() } catch (error) { if (!maintenance) throw error; maintenance.push('MCP 未提交事务核验失败：' + (error instanceof Error ? error.message : String(error))) }
      return await work()
    } finally { await release() }
  }
  async function clearTransactions() {
    try { await plainDirectory(transactions) } catch (error) { if (absent(error)) return; throw error }
    for (const name of await readdir(transactions)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) throw new Error('MCP 暂存归属损坏，已保留现场')
      const path = join(transactions, name), stat = await lstat(path)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('MCP 暂存路径被替换，已保留现场')
      await rm(path)
    }
  }
  async function atomic(path: string, value: unknown) {
    await mkdir(transactions, { recursive: true, mode: 0o700 }); await plainDirectory(transactions)
    const staged = join(transactions, randomUUID() + '.json')
    try { await writeFile(staged, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true }); await rename(staged, path) }
    finally { await rm(staged, { force: true }) }
  }
  async function reserveUnlocked(digest: string, target: string, nativeId: string, application: McpApplicationPin, targetIdentity?: McpTargetIdentity, removal = false) {
    const id = randomUUID(), path = join(pins, id + '.json')
    const pin: McpContentPin = { version: 3, libraryId: await mcpLibraryIdentity(dataDir), action: removal ? 'remove' : 'save', phase: 'prepared', id, digest, target, nativeId, application, targetIdentity, createdAt: new Date().toISOString() }
    checkPin(pin)
    await mkdir(pins, { recursive: true, mode: 0o700 }); await plainDirectory(pins)
    await atomic(path, pin)
    return {
      id, pin,
      async markIssued() {
        await locked(async () => {
          const current = await readOne(id)
          if (!current || current.version !== 3 || current.phase !== 'prepared' || JSON.stringify(current) !== JSON.stringify(pin)) throw new Error('MCP 应用预留已变化，未发出操作')
          await atomic(path, { ...current, phase: 'issued' })
          pin.phase = 'issued'
        })
      },
      release: () => releasePin(pin),
    }
  }
  function checkPin(value: McpContentPin) {
    if (!value || !(value.version === 2 || value.version === 3 && digestPattern.test(value.libraryId) && ['save', 'remove'].includes(value.action) && ['prepared', 'issued'].includes(value.phase)) || Object.keys(value).some(key => !(value.version === 3 && (key === 'libraryId' || key === 'action' || key === 'phase')) && !['version', 'id', 'digest', 'target', 'nativeId', 'createdAt', 'application', 'targetIdentity'].includes(key))
      || !programUuid.test(value.id) || !digestPattern.test(value.digest) || typeof value.target !== 'string' || !value.target || typeof value.nativeId !== 'string' || !value.nativeId || !Number.isFinite(Date.parse(value.createdAt))) throw new Error('MCP 应用预留记录损坏')
    const app = value.application
    if (!app || !/^[a-f0-9]{32}$/.test(app.operationId) || !programUuid.test(app.resourceId) || !digestPattern.test(app.resourceRevision) || typeof app.created !== 'boolean') throw new Error('MCP 应用预留记录损坏')
    if (app.installationId !== undefined && !programUuid.test(app.installationId)) throw new Error('MCP 安装预留身份损坏')
    if (!app.installationId && value.digest !== app.resourceRevision) throw new Error('MCP 连接预留版本不符')
    checkMcpBinding(app.binding)
    if (app.previousBinding !== undefined) {
      checkMcpBinding(app.previousBinding)
      if (app.previousBinding.entry !== app.binding.entry) throw new Error('原绑定与目标位置不一致')
    }
    if (value.version === 3 && value.action === 'remove' && (!app.previousBinding || app.previousBinding.id !== app.binding.id || app.previousBinding.generation === app.binding.generation)) throw new Error('MCP 取消预留身份损坏')
    if (value.targetIdentity !== undefined) checkedMcpTargetIdentity(value.targetIdentity)
  }
  async function readOne(id: string): Promise<McpContentPin | undefined> {
    if (!programUuid.test(id)) throw new Error('无效 MCP 应用预留标识')
    try {
      await plainDirectory(pins)
      const { bytes } = await readSkillFile(join(pins, id + '.json'), 16 * 1024)
      const value = JSON.parse(bytes.toString('utf8')) as McpContentPin
      checkPin(value)
      if (value.id !== id) throw new Error('MCP 应用预留文件名不符')
      return value
    } catch (error) { if (absent(error)) return undefined; throw error }
  }
  async function readPinsUnlocked(releasedMayDisappear = false): Promise<McpContentPin[]> {
    try { await plainDirectory(pins) } catch (error) { if (absent(error)) return []; throw error }
    const result: McpContentPin[] = []
    for (const name of await readdir(pins)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) throw new Error('MCP 应用预留文件名损坏')
      const value = await readOne(name.slice(0, -5))
      if (!value && releasedMayDisappear) continue
      if (!value) throw new Error('MCP 预留在读取过程中发生变化')
      result.push(value)
    }
    return result
  }
  async function readPins() { return locked(readPinsUnlocked) }
  async function releasePin(expected: McpContentPin) {
    return locked(async () => {
      const current = await readOne(expected.id)
      if (!current || JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('MCP 应用预留已变化，请重新核对')
      await rm(join(pins, current.id + '.json'))
    })
  }
  async function snapshot() {
    const maintenance: string[] = []
    try {
      const pending = await locked(readPinsUnlocked, maintenance)
      return { pins: pending, maintenance }
    } catch (error) {
      maintenance.push('MCP 预留核验失败，清理不可用：' + (error instanceof Error ? error.message : String(error)))
      return { pins: [] as McpContentPin[], maintenance }
    }
  }
  async function withCatalogMutation<T>(work: (guard: { pins: typeof readPinsUnlocked; reserve: typeof reserveUnlocked }) => Promise<T>) {
    return locked(() => work({ pins: readPinsUnlocked, reserve: reserveUnlocked }))
  }
  function originalDirectory(resource: SharedConfigurationResource) {
    return join(programSlot(dataDir, resource, 'originals'), 'files')
  }
  async function readOriginal(resource: SharedConfigurationResource) {
    const slot = programSlot(dataDir, resource, 'originals')
    await checkProgramParents(dataDir, 'originals')
    return readMcpSlot(slot, bundleDigest(resource))
  }
  function runtimeDirectory(resource: SharedConfigurationResource) {
    return join(programSlot(dataDir, resource, 'runs'), 'files')
  }
  function readPin(id: string) {
    return locked(async () => {
      const pin = await readOne(id)
      if (pin?.version === 3 && pin.libraryId !== await mcpLibraryIdentity(dataDir)) throw new Error('MCP 操作属于另一资源库，不能在此处理')
      return pin
    })
  }
  return { readPin, readReservationSnapshot: () => readPinsUnlocked(true), readOriginal, originalDirectory, runtimeDirectory, readPins, releasePin, snapshot, retentionKey: (value: unknown) => hash(JSON.stringify(value)), withCatalogMutation }
}


export function validateMcpBytes(files: McpContentFile[], digest: string) {
    checkedMcpFiles(files, digest)
    let bytes = 0
    for (const file of files) { const content = Buffer.from(file.content, 'base64'); bytes += content.length; if (content.toString('base64') !== file.content || hash(content) !== file.sha256 || bytes > mcpContentMaximumBytes) throw new Error('MCP 程序内容或大小不符合清单') }
}

export async function readPromotion(pending: string) {
  let raw: Buffer
  try { raw = (await readSkillFile(pending, 1024)).bytes }
  catch (error) { if (absent(error)) return; throw error }
  const record = JSON.parse(raw.toString('utf8'))
  if (!record || typeof record.id !== 'string' || !programUuid.test(record.id) || typeof record.resourceId !== 'string' || !record.resourceId || typeof record.hash !== 'string' || !/^[a-f0-9]{64}$/.test(record.hash)
    || !/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(record.identity)) throw new Error('MCP 程序提交凭据损坏，请核对')
  if (record.replaces !== undefined && (typeof record.replaces?.id !== 'string' || !programUuid.test(record.replaces.id) || record.replaces.id === record.id ||
    typeof record.replaces.hash !== 'string' || !digestPattern.test(record.replaces.hash))) throw new Error('MCP 旧原件凭据损坏，请核对')
  return record as { id: string; hash: string; identity: string; resourceId: string; replaces?: { id: string; hash: string } }
}

export async function writeMcpStage(staged: string, files: McpContentFile[], digest: string) {
  for (const file of files) { const path = join(staged, 'files', ...file.path.split('/')); await mkdir(dirname(path), { recursive: true, mode: 0o700 }); await writeFile(path, Buffer.from(file.content, 'base64'), { flag: 'wx', mode: file.executable ? 0o700 : 0o600, flush: true }) }
  await writeFile(join(staged, 'manifest.json'), JSON.stringify({ version: 2, historyComplete: true, digest, files: files.map(({ content: _content, ...metadata }) => metadata) }), { flag: 'wx', mode: 0o600, flush: true })
}

export const programUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
export function bundleDigest(resource: SharedConfigurationResource) {
  if (resource.payload.kind !== 'mcp' || resource.payload.distribution?.type !== 'bundle') throw new Error('资源不含 MCP 程序')
  return resource.payload.distribution.digest
}
export function programSlot(dataDir: string, resource: SharedConfigurationResource, kind: 'originals' | 'runs') {
  const id = kind === 'originals' ? resource.mcpProgram?.originalId : resource.mcpProgram?.installationId
  if (!id || !programUuid.test(id)) throw new Error('此 MCP 尚无独立原件，请重新上传或恢复确切发布版本')
  return join(dataDir, 'mcp-programs', kind, id)
}
export async function checkProgramParents(dataDir: string, kind: 'originals' | 'runs', create = false) {
  const root = join(dataDir, 'mcp-programs')
  const parent = await lstat(dataDir)
  if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error('MCP 数据根目录被替换')
  for (const dir of [root, join(root, kind)]) {
    if (create) {
      try { await mkdir(dir, { mode: 0o700 }) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    }
    const info = await lstat(dir)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('MCP 程序路径不是独立受管目录')
  }
}

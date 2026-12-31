// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, rename, rm, stat, unlink, rmdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import type { ConfigurationCatalog, McpInstallation, McpProgram, SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { bundleDigest, checkProgramParents, programSlot, programUuid, readPromotion, readMcpSlot, slotManifest, validateMcpBytes, writeMcpStage, type McpContentFile, type McpContentPin } from './mcp-content.js'
import { reclaimUncommittedResourceStages } from './resource-staging.js'
import { setTimeout as delay } from 'node:timers/promises'
import { removeWindowsProgram, windowsCleanupCommand, type RetiredEntry } from './mcp-programs-windows.js'
import { portableMcpPath } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-path'

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const directoryExists = async (path: string) => {
  try { await directoryKey(path); return true } catch (error) { if (absent(error)) return false; throw error }
}
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
export function checkProgram(program: McpProgram) {
  if (!program || Object.keys(program).sort().join(',') !== 'generation,installationId,originalId'
    || !Object.values(program).every(id => typeof id === 'string' && programUuid.test(id))) throw new Error('本机 MCP 原件归属损坏')
}
export function checkInstallations(value: unknown): asserts value is McpInstallation[] {
  if (!Array.isArray(value)) throw new Error('MCP 安装索引损坏')
  const ids = new Set<string>()
  for (const item of value as McpInstallation[]) {
    if (!item || Object.keys(item).some(k => !['id', 'name', 'generation', 'digest', 'resourceId', 'identity', 'deleting'].includes(k))
      || ![item.id, item.generation].every(id => typeof id === 'string' && programUuid.test(id))
      || ![item.resourceId, item.name].every(v => typeof v === 'string' && v.length > 0 && v.length <= 4096)
      || typeof item.digest !== 'string' || !/^[a-f0-9]{64}$/.test(item.digest)
      || typeof item.identity !== 'string' || !/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(item.identity)
      || item.deleting !== undefined && item.deleting !== true || ids.has(item.id)) throw new Error('MCP 安装归属损坏')
    ids.add(item.id)
  }
}

async function directoryKey(path: string) {
  const stat = await lstat(path, { bigint: true })
  if (stat.isSymbolicLink() || !stat.isDirectory() || !stat.ino) throw new Error('MCP 目录已替换或无法证明归属')
  return [String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]
}

async function directoryIdentity(slot: string, includeFiles: boolean) {
  const root = dirname(dirname(slot))
  const paths = [dirname(root), root, dirname(slot), slot]
  if (includeFiles) paths.push(join(slot, 'files'))
  const keys = await Promise.all(paths.map(directoryKey))
  if (new Set(keys.map(row => row[0])).size !== 1) throw new Error('MCP 目录跨卷，拒绝操作')
  return includeFiles ? digest(keys.slice(0, -1)) + ':' + digest(keys) : digest(keys)
}
const identity = (slot: string) => directoryIdentity(slot, true)
export function installationSlot(dataDir: string, id: string) {
  if (!programUuid.test(id)) throw new Error('无效 MCP 安装标识')
  return join(dataDir, 'mcp-programs', 'runs', id)
}

type ProgramStorage = { dataDir: string; windowsSystemRoot: () => string }
type ProgramKind = 'originals' | 'runs'
const originalReceipt = (slot: string) => join(dirname(slot), '.original-' + basename(slot) + '.json')
const removalReceipt = (slot: string) => join(dirname(slot), '.removing-' + basename(slot) + '.json')
const promotionReceipt = (slot: string) => join(dirname(slot), '.promotion-' + basename(slot) + '.json')

export async function finishPromotion(dataDir: string, kind: ProgramKind, id: string) {
  if (!programUuid.test(id)) throw new Error('MCP 程序标识无效')
  const slot = join(dataDir, 'mcp-programs', kind, id)
  if (kind === 'originals') await rename(promotionReceipt(slot), originalReceipt(slot))
  else await unlink(promotionReceipt(slot))
}

async function reconcilePromotion(storage: ProgramStorage, kind: ProgramKind, catalog: ConfigurationCatalog, id: string) {
  const { dataDir } = storage
  const slot = join(dataDir, 'mcp-programs', kind, id), pending = promotionReceipt(slot)
  const record = await readPromotion(pending)
  if (!record) return
  if (record.id !== id) throw new Error('MCP 提交凭据与目标不匹配')
  const card = kind === 'originals' && catalog.resources.find(row => row.mcpProgram?.originalId === id)
  const installation = kind === 'runs' && catalog.mcpInstallations?.find(row => row.id === id)
  if (card || installation) {
    if (card && (record.resourceId !== card.id || record.hash !== bundleDigest(card)) ||
        installation && (record.resourceId !== installation.resourceId || record.hash !== installation.digest || record.identity !== installation.identity)) {
      throw new Error('MCP 提交凭据与当前记录不符')
    }
    if (card && record.replaces) {
      const previous = record.replaces
      if (catalog.resources.some(row => row.mcpProgram?.originalId === previous.id)) throw new Error('旧原件仍有关联，未清理')
      await discardOriginalSlot(storage, card.id, previous.id, previous.hash)
    }
    return finishPromotion(dataDir, kind, id)
  }
  if (await directoryExists(slot)) {
    if (await identity(slot) !== record.identity) throw new Error('未完成的 MCP 程序目录已被替换')
    await readMcpSlot(slot, record.hash)
  } else {
    const retired = join(dirname(slot), '.deleting-' + id)
    if (await directoryExists(join(retired, 'files'))) {
      if (await identity(retired) !== record.identity) throw new Error('未完成的 MCP 隔离目录已被替换')
      await readMcpSlot(retired, record.hash)
    }
  }
  await deleteProgram(storage, kind, record.id, record.identity, record.hash)
  await unlink(pending)
}

export async function recoverProgramWrites(storage: ProgramStorage, catalog: ConfigurationCatalog, pins: () => Promise<McpContentPin[]>) {
  const { dataDir } = storage
  const issues: string[] = []
  const inspected = new Set<string>()
  for (const kind of ['originals', 'runs'] as const) {
    try {
      await checkProgramParents(dataDir, kind)
      for (const name of await readdir(join(dataDir, 'mcp-programs', kind))) {
        const removed = kind === 'originals' && /^(?:\.deleting-(.+)|\.removing-(.+)\.json)$/.exec(name)
        if (removed) {
          const originalId = removed[1] ?? removed[2]!
          if (!programUuid.test(originalId) || inspected.has(originalId)) continue
          inspected.add(originalId)
          const slot = join(dataDir, 'mcp-programs', kind, originalId)
          try {
            const intent = await readPromotion(removalReceipt(slot))
            const receipt = intent ?? (removed[1] && !await directoryExists(slot) ? await readPromotion(originalReceipt(slot)) : undefined)
            if (!receipt) continue
            if (receipt.id !== originalId || await readPromotion(promotionReceipt(slot))) throw new Error('原件写入和清理记录不一致，已保留文件')
            const owner = catalog.resources.find(card => card.mcpProgram?.originalId === originalId)
            if (owner) {
              if (!intent || owner.id !== receipt.resourceId || bundleDigest(owner) !== receipt.hash ||
                  await readPromotion(originalReceipt(slot)) || await identity(slot) !== receipt.identity) throw new Error('原件仍有关联且清理记录不符，已保留文件')
              await rename(removalReceipt(slot), originalReceipt(slot))
              continue
            }
            if ((await pins()).some(pin => pin.application?.resourceId === receipt.resourceId)) continue
            await discardOriginalSlot(storage, receipt.resourceId, originalId, receipt.hash)
          } catch (error) { issues.push('安装原件清理未完成。' + String(error)) }
          continue
        }
        const id = /^\.promotion-(.+)\.json$/.exec(name)?.[1]
        if (!id || !programUuid.test(id)) continue
        try { await reconcilePromotion(storage, kind, catalog, id) }
        catch (error) { issues.push('未完成的 MCP 写入需要核对 ' + join(dataDir, 'mcp-programs', kind, id) + '。' + String(error)) }
      }
    } catch (error) {
      if (!absent(error)) issues.push('MCP 写入记录无法核对。' + String(error))
    }
  }
  return issues
}

export async function stageProgram(storage: ProgramStorage, kind: 'originals' | 'runs', resource: SharedConfigurationResource, files: McpContentFile[], catalog: ConfigurationCatalog) {
  const { dataDir } = storage
  const hash = bundleDigest(resource), slot = programSlot(dataDir, resource, kind)
  validateMcpBytes(files, hash)
  await checkProgramParents(dataDir, kind, true)
  const pending = promotionReceipt(slot)
  if (kind === 'runs') await reconcilePromotion(storage, kind, catalog, basename(slot))
  else if (await readPromotion(pending) || await readPromotion(originalReceipt(slot)) || await readPromotion(removalReceipt(slot))) throw new Error('MCP 原件标识已被占用')
  await reclaimUncommittedResourceStages(dirname(slot))
  if (await directoryExists(slot)) throw new Error('目标 MCP 程序目录已存在，未覆盖')
  const staged = join(dirname(slot), '.part-' + randomUUID())
  await mkdir(staged, { mode: 0o700 })
  try {
    await mkdir(join(staged, 'files'), { mode: 0o700 })
    await writeMcpStage(staged, files, hash)
    await readMcpSlot(staged, hash)
    const expected = await identity(staged)
    const receipt = join(staged, '.promotion.json')
    const old = kind === 'originals' && catalog.resources.find(row => row.id === resource.id)
    const replaces = old && old.mcpProgram ? { id: old.mcpProgram.originalId, hash: bundleDigest(old) } : undefined
    await writeFile(receipt, JSON.stringify({ id: basename(slot), hash, identity: expected, resourceId: resource.id, replaces }), { flag: 'wx', mode: 0o600, flush: true })
    await rename(receipt, pending)
    await rename(staged, slot)
    return expected
  } catch (error) {
    await rm(staged, { recursive: true, force: true })
    throw error
  }
}

class McpRuntimeInvalid extends Error {}

export async function checkRuntime(dataDir: string, resource: SharedConfigurationResource, installation: McpInstallation) {
  try {
    await verifyRuntime(dataDir, resource, installation)
    return { state: 'ready' as const }
  } catch (error) {
    if (error instanceof McpRuntimeInvalid) return { state: 'invalid' as const, problem: error.message }
    const slot = installationSlot(dataDir, installation.id)
    const { code, path } = error as NodeJS.ErrnoException
    if ((code === 'ENOENT' || code === 'ENOTDIR') && (path === slot || path?.startsWith(join(slot, 'files') + sep) || path === join(slot, 'files'))) {
      return { state: 'invalid' as const, problem: '运行目录或程序入口缺失。' }
    }
    throw error
  }
}

export async function verifyRuntime(dataDir: string, resource: SharedConfigurationResource, installation: McpInstallation) {
  if (!resource.mcpProgram || resource.mcpProgram.installationId !== installation.id || installation.resourceId !== resource.id
    || installation.generation !== resource.mcpProgram.generation || installation.digest !== bundleDigest(resource) || installation.deleting) throw new Error('MCP 安装不可复用，请重新核对')
  const slot = installationSlot(dataDir, installation.id)
  await checkProgramParents(dataDir, 'runs')
  if (await identity(slot) !== installation.identity) throw new McpRuntimeInvalid('MCP 安装目录归属变化，请重新安装')
  if (resource.payload.kind !== 'mcp' || resource.payload.distribution?.type !== 'bundle') throw new Error('缺少程序入口')
  const entry = resource.payload.distribution.entry
  if (!portableMcpPath(entry)) throw new Error('程序入口不合法')
  let path = join(slot, 'files')
  for (const part of entry.split('/')) {
    path = join(path, part)
    const info = await lstat(path)
    if (info.isSymbolicLink() || (path === join(slot, 'files', entry) ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())) throw new McpRuntimeInvalid('MCP 入口不安全，请重新安装')
  }
  return (await slotManifest(slot, installation.digest)).files
}

export async function deletionState(dataDir: string, item: McpInstallation) {
  await checkProgramParents(dataDir, 'runs')
  const slot = installationSlot(dataDir, item.id), retired = join(dirname(slot), '.deleting-' + item.id)
  if (await directoryExists(retired)) {
    if (await directoryIdentity(retired, false) !== item.identity.split(':')[0] || await directoryExists(slot)) throw new Error('待清理目录身份变化，已停止清理')
    return 'retired'
  }
  if (!await directoryExists(slot)) return 'gone'
  if (await identity(slot) !== item.identity) throw new Error('MCP 目录身份变化，已保留')
  await slotManifest(slot, item.digest)
  return 'original'
}

function installationLocation(dataDir: string, item: McpInstallation) {
  const slot = installationSlot(dataDir, item.id)
  return item.deleting ? join(dirname(slot), '.deleting-' + item.id) : slot
}

export async function installationDates(dataDir: string, installations: McpInstallation[]) {
  const dates: Record<string, { createdAt: string } | { problem: string }> = {}
  if (!installations.length) return dates
  const runs = join(dataDir, 'mcp-programs', 'runs')
  const parents = []
  for (const path of [dataDir, dirname(runs), runs]) parents.push(await directoryKey(path))
  for (const item of installations) {
    try {
      const original = item.deleting && await deletionState(dataDir, item) === 'original'
      const slot = await directoryKey(original ? installationSlot(dataDir, item.id) : installationLocation(dataDir, item))
      if (digest([...parents, slot]) !== item.identity.split(':')[0]) throw new Error('安装目录归属已变化')
      const time = Number(BigInt(slot[2]!) / 1_000_000n)
      dates[item.id] = time > 0 ? { createdAt: new Date(time).toISOString() } : { problem: '文件系统没有记录创建时间' }
    } catch (error) {
      dates[item.id] = { problem: absent(error) ? '安装目录不存在' : error instanceof Error ? error.message : String(error) }
    }
  }
  return dates
}

export function installationKey(item: McpInstallation) {
  return digest([item.id, item.identity, item.resourceId, item.generation, item.digest, item.deleting])
}

export function maintenanceRow(dataDir: string, item: McpInstallation, catalog: ConfigurationCatalog, pins: McpContentPin[]) {
  const inUse = catalog.applications.some(a => a.mcpInstallationId === item.id)
  const pending = pins.some(pin => pin.application?.installationId === item.id)
  const reason = inUse ? '仍有 Agent 使用' : pending ? '写入结果待核对' : item.deleting ? '上次清理未完成，请确认后继续' : '请先停止正在使用该程序的会话'
  const location = installationLocation(dataDir, item)
  return { ...item, directory: join(location, 'files'), blocked: inUse || pending, reason, expectedKey: installationKey(item) }
}

async function withProgramNode<T>(path: string, visit: (base: string, mount?: string, held?: BigIntStats) => Promise<T>) {
  if (process.platform !== 'linux') return visit(path)
  const linuxPathOnly = 0o10000000
  const handle = await open(path, linuxPathOnly | constants.O_NOFOLLOW)
  try {
    const base = '/proc/self/fd/' + handle.fd
    const held = await handle.stat({ bigint: true })
    let info: string
    try {
      info = await readFile('/proc/self/fdinfo/' + handle.fd, 'utf8')
      if (held.isDirectory() && nodeKey(await stat(base, { bigint: true })) !== nodeKey(held)) throw new Error('目录描述符与原目录不符')
    } catch (error) { throw new Error('无法核对 MCP 目录，请检查 Linux /proc 访问权限后重试', { cause: error }) }
    const mount = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1]
    if (!mount) throw new Error('无法核对 MCP 目录挂载，已保留')
    return await visit(base, mount, held)
  } finally { await handle.close() }
}

const nodeKey = (stat: BigIntStats) => [stat.dev, stat.ino, stat.birthtimeNs, stat.isDirectory()].join(':')
async function removeProgramEntry(base: string, name: string, expected: BigIntStats, windows?: RetiredEntry[]) {
  const path = join(base, name)
  const actual = await lstat(path, { bigint: true })
  if (nodeKey(actual) !== nodeKey(expected) || actual.isSymbolicLink() || actual.isFile() && actual.nlink !== 1n) throw new Error('程序目录或文件已替换，已停止清理')
  if (windows) windows.push({ path, stat: actual })
  else if (actual.isDirectory()) await rmdir(path)
  else await unlink(path)
}
async function checkContents(slot: string, expected: string, remove = false, windows?: RetiredEntry[]) {
  const device = (await lstat(slot, { bigint: true })).dev
  const snapshot = new Map<string, string>()
  const changed = () => new Error('MCP 程序目录或文件身份变化，已停止清理')
  const verifyRoot = async () => { if (await identity(slot) !== expected) throw changed() }
  const mount = await withProgramNode(dirname(slot), async (_, id) => id)
  const inspect = async (path: string, deleting: boolean) => {
    const stat = await lstat(path, { bigint: true })
    if (stat.isSymbolicLink() || stat.dev !== device || stat.isFile() && stat.nlink !== 1n) throw new Error('目录中含链接或挂载，已停止清理，请核对后继续')
    if (!stat.ino || !stat.isFile() && !stat.isDirectory()) throw new Error('程序目录存在无法安全清理的特殊文件')
    if (stat.isFile() && mount !== undefined) {
      await withProgramNode(path, async (_, id, held) => {
        if (id !== mount) throw new Error('程序目录包含文件挂载，已停止清理')
        if (!held || nodeKey(held) !== nodeKey(stat)) throw changed()
      })
    }
    if (!deleting) snapshot.set(path, nodeKey(stat))
    else if (snapshot.get(path) !== nodeKey(stat)) throw changed()
    return stat
  }
  const walk = async (dir: string, deleting: boolean, verifyParent: () => Promise<void>): Promise<void> => {
    const directory = await inspect(dir, deleting)
    if (!directory.isDirectory()) throw changed()
    const verify = async () => {
      await verifyParent()
      await inspect(dir, true)
    }
    await withProgramNode(dir, async (base, id, held) => {
      if (id !== mount) throw new Error('程序目录包含挂载，已停止清理')
      if (held && nodeKey(held) !== nodeKey(directory)) throw changed()
      const names = await readdir(dir)
      await verify()
      for (const name of names) {
        const path = join(dir, name)
        const stat = await inspect(path, deleting)
        if (stat.isDirectory()) await walk(path, deleting, verify)
        if (!deleting) continue
        await verify()
        await removeProgramEntry(base, name, stat, windows)
      }
    })
  }
  const files = join(slot, 'files')
  await walk(files, false, verifyRoot)
  if (remove) await walk(files, true, verifyRoot)
}

export async function verifyMcpRemovalDirectory(dataDir: string, item: McpInstallation) {
  if (item.deleting) throw new Error('上次清理尚未完成，请从管理 MCP 程序中处理')
  await checkProgramParents(dataDir, 'runs')
  const slot = installationSlot(dataDir, item.id)
  if (await identity(slot) !== item.identity) throw new Error('MCP 目录身份变化，已保留')
  await slotManifest(slot, item.digest)
  if ((await readdir(slot)).some(name => name !== 'files' && name !== 'manifest.json')) throw new Error('程序目录存在未知元数据，已保留')
  await checkContents(slot, item.identity)
}

export class ProgramBusyError extends Error {
  constructor(cause: unknown) {
    super('请关闭正在浏览该目录的文件资源管理器窗口，以及正在使用该程序的 Agent 或其他应用，然后重试。', { cause })
  }
}

export function checkCleanupEnvironment(storage: ProgramStorage) {
  if (process.platform === 'win32') windowsCleanupCommand(storage.windowsSystemRoot())
}

export async function deleteProgram(storage: ProgramStorage, kind: 'originals' | 'runs', id: string, expected: string, hash: string) {
  const { dataDir } = storage
  if (!programUuid.test(id)) throw new Error('无效 MCP 安装标识')
  await checkProgramParents(dataDir, kind)
  const slot = join(dataDir, 'mcp-programs', kind, id), retired = join(dirname(slot), '.deleting-' + id)
  checkCleanupEnvironment(storage)
  if (process.platform === 'linux') await withProgramNode(dirname(slot), async (_, mount) => mount)
  for (let attempt = 0; await directoryExists(slot); attempt++) {
    const intact = kind === 'originals' && !await directoryExists(join(slot, 'files'))
      ? await directoryIdentity(slot, false) === expected.split(':')[0] : await identity(slot) === expected
    if (await directoryExists(retired) || !intact) throw new Error('MCP 目录身份变化，未删除')
    if (kind === 'runs') await slotManifest(slot, hash)
    try {
      await rename(slot, retired)
      break
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      if (attempt >= 2) throw new ProgramBusyError(error)
      await delay(100 * (attempt + 1))
    }
  }
  if (!await directoryExists(retired)) return
  const windows: RetiredEntry[] | undefined = process.platform === 'win32' ? [] : undefined
  const rootStat = await lstat(retired, { bigint: true })
  const envelope = expected.split(':')[0]
  if (await directoryIdentity(retired, false) !== envelope) throw new Error('待清理目录身份不匹配')
  const files = join(retired, 'files')
  if (await directoryExists(files)) {
    if (await identity(retired) !== expected) throw new Error('待清理运行目录已被替换')
    if (kind === 'runs') await slotManifest(retired, hash)
    if ((await readdir(retired)).some(name => name !== 'files' && name !== 'manifest.json')) throw new Error('程序目录存在未知元数据，已停止清理')
    const filesStat = await lstat(files, { bigint: true })
    await checkContents(retired, expected, true, windows)
    if (await identity(retired) !== expected) throw new Error('程序目录归属变化，已停止清理')
    if (windows) windows.push({ path: files, stat: filesStat })
    else await removeRetiredEntry('files', filesStat)
  }
  if (await directoryIdentity(retired, false) !== envelope) throw new Error('待清理目录身份变化')
  if ((await readdir(retired)).includes('manifest.json')) {
    const path = join(retired, 'manifest.json'), stat = await lstat(path, { bigint: true })
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) throw new Error('程序清单已替换，未删除')
    if (kind === 'runs') await slotManifest(retired, hash)
    if (windows) windows.push({ path, stat })
    else await removeRetiredEntry('manifest.json', stat)
  }
  if (windows) await removeWindowsProgram(retired, [...windows, { path: retired, stat: rootStat }], storage.windowsSystemRoot())
  else {
    if (await directoryIdentity(retired, false) !== envelope) throw new Error('待清理目录身份变化')
    await removeProgramEntry(dirname(retired), basename(retired), rootStat)
  }
  async function removeRetiredEntry(name: string, expectedEntry: BigIntStats) {
    await withProgramNode(retired, async (base, _mount, held) => {
      if (await directoryIdentity(retired, false) !== envelope || held && nodeKey(held) !== nodeKey(rootStat)) throw new Error('待清理目录身份变化')
      await removeProgramEntry(base, name, expectedEntry)
    })
  }
}

export async function discardOriginal(storage: ProgramStorage, resource: SharedConfigurationResource) {
  if (!resource.mcpProgram) return
  await discardOriginalSlot(storage, resource.id, resource.mcpProgram.originalId, bundleDigest(resource))
}

export class UnverifiedOriginal extends Error {
  constructor(readonly directory: string) { super('无法核实旧原件的创建记录，已保留目录 ' + directory) }
}

export async function prepareOriginalRemoval(storage: ProgramStorage, resource: SharedConfigurationResource) {
  if (resource.mcpProgram) await prepareOriginalSlot(storage, resource.id, resource.mcpProgram.originalId, bundleDigest(resource))
}

async function prepareOriginalSlot(storage: ProgramStorage, resourceId: string, id: string, hash: string) {
  const { dataDir } = storage
  if (!programUuid.test(id)) throw new Error('无效 MCP 原件标识')
  const slot = join(dataDir, 'mcp-programs', 'originals', id)
  await checkProgramParents(dataDir, 'originals')
  const pending = promotionReceipt(slot), intent = await readPromotion(pending)
  const removing = removalReceipt(slot)
  const prior = await readPromotion(removing)
  if (prior && (intent || await readPromotion(originalReceipt(slot)))) throw new Error('原件清理记录冲突，已保留文件')
  const path = intent ? pending : removing
  const receipt = intent ?? prior ?? await readPromotion(originalReceipt(slot))
  if (!receipt) return { slot, path, receipt }
  if (receipt.resourceId !== resourceId || receipt.id !== id || receipt.hash !== hash) {
    throw new Error('无法核实旧原件的创建记录，已保留目录 ' + slot)
  }
  if (!prior && !intent) await rename(originalReceipt(slot), removing)
  return { slot, path, receipt }
}

async function discardOriginalSlot(storage: ProgramStorage, resourceId: string, id: string, hash: string) {
  const { slot, path, receipt } = await prepareOriginalSlot(storage, resourceId, id, hash)
  if (!receipt && !await directoryExists(slot) && !await directoryExists(join(dirname(slot), '.deleting-' + id))) return
  if (!receipt) throw new UnverifiedOriginal(slot)
  await deleteProgram(storage, 'originals', receipt.id, receipt.identity, hash)
  await unlink(path)
}

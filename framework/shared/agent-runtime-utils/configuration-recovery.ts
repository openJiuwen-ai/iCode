// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { pluginStateError } from '../plugin-contracts/plugins.js'
import { ConfigurationLibraryUpgradeRequired, type ConfigurationCatalog, type ConfigurationLibraryStatus } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { ConfigurationCommitError, validateConfigurationCatalog, withConfigurationUpgradeLocks, type SkillCatalogCommit } from './configuration-store.js'
import type { ClientComponents } from '../plugin-contracts/client-components.js'

const maximumBytes = 4 * 1024 * 1024
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const writerCore = () => `${process.pid}/${performance.timeOrigin}`
export async function declareConfigurationWriter(dataDir: string, component: 'agent-resources' | 'agent-management'): Promise<void> {
  const record = { component, catalog: 3, lifecycle: 3, core: writerCore(), skillSource: 2, catalogWrite: 4 }
  const path = join(dataDir, 'resource-writer.json')
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const directory = await lstat(dataDir)
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error(`写端声明目录无效：${dataDir}`)
  await atomic(path, JSON.stringify(record))
}

async function atomic(path: string, bytes: string | Buffer, check?: () => void) {
  const staged = path + '.part-' + randomUUID()
  try {
    await writeFile(staged, bytes, { flag: 'wx', mode: 0o600, flush: true })
    check?.()
    await rename(staged, path)
  } finally { await rm(staged, { force: true }) }
}

async function readState(path: string, capture?: (bytes: Buffer) => void): Promise<unknown> {
  for (const parent of [dirname(dirname(dirname(path))), dirname(dirname(path)), dirname(path)]) {
    try {
      const info = await lstat(parent)
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`资源库路径不是普通目录：${parent}`)
    } catch (error) { if (!absent(error)) throw error }
  }
  let info
  try { info = await lstat(path) } catch (error) { if (absent(error)) return undefined; throw error }
  if (!info.isFile() || info.isSymbolicLink() || info.size > maximumBytes) throw new Error(`资源库文件不是普通文件或超过大小限制：${path}`)
  const file = await open(path, 'r')
  let bytes: Buffer
  try {
    const actual = await file.stat()
    if (actual.dev !== info.dev || actual.ino !== info.ino || actual.size > maximumBytes) throw new Error(`资源库文件在读取时已变化：${path}`)
    const buffer = Buffer.alloc(Math.min(maximumBytes, actual.size) + 1)
    let size = 0
    while (size < buffer.length) {
      const result = await file.read(buffer, size, buffer.length - size, size)
      if (!result.bytesRead) break
      size += result.bytesRead
    }
    if (size !== actual.size || size > maximumBytes) throw new Error(`资源库文件在读取时已变化或超过大小限制：${path}`)
    bytes = buffer.subarray(0, size)
  } finally { await file.close() }
  capture?.(bytes)
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
}
type CatalogSnapshot = { version: 1 | 2 | 3 | 4; bytes: Buffer; digest: string; value: Record<string, unknown> }
async function catalog(path: string): Promise<CatalogSnapshot | undefined> {
  let bytes!: Buffer
  const value = await readState(path, raw => { bytes = raw }) as Record<string, unknown> | undefined
  if (value === undefined) return undefined
  const version = value?.version
  if (version !== 1 && version !== 2 && version !== 3 && version !== 4) throw new Error(`资源库版本无法识别：${path}`)
  validateConfigurationCatalog(value, version)
  return { version, bytes, digest: createHash('sha256').update(bytes).digest('hex'), value }
}

function locations(dataDir: string) {
  const root = resolve(dataDir), manager = join(dirname(dirname(root)), 'agent-management', 'data')
  return { root, manager, source: join(manager, 'configuration-resources.json'), target: join(root, 'configuration-resources.json'),
    marker: join(root, 'configuration-migration-v1.json'), pending: join(root, 'resource-upgrade-pending.json') }
}
type Locations = ReturnType<typeof locations>
type Inspection = { status: ConfigurationLibraryStatus; automatic?: { snapshot: CatalogSnapshot; handoff?: 'copy' | 'mark' } }

async function inspect(p: Locations): Promise<Inspection> {
  const guard = 'resource-library-status-v1' as const
  const pending = await readState(p.pending) as { schema?: unknown; backupDir?: unknown } | undefined
  if (pending !== undefined) {
    if (!pending || pending.schema !== 1 || typeof pending.backupDir !== 'string' || dirname(pending.backupDir) !== join(p.root, 'upgrade-backups') || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(basename(pending.backupDir))) throw new Error(`资源库升级状态无效：${p.pending}`)
    return { status: { guard, state: 'legacy', paths: [p.pending], pendingBackup: pending.backupDir } }
  }
  const marker = await readState(p.marker) as {schemaVersion?: unknown; sourceDigest?: unknown} | undefined
  const source = await catalog(p.source), current = await catalog(p.target)
  if (marker !== undefined && (!marker || marker.schemaVersion !== 1 || !source || marker.sourceDigest !== source.digest || !current)) {
    throw new Error(`Agent 资源迁移来源已变化或目标缺失，请使用 teams-resource-upgrade 核对：${p.marker}`)
  }
  const previous = marker === undefined ? source : undefined
  const paths = [...(previous ? [p.source] : []), ...(current && current.version < 3 ? [p.target] : [])]
  if (!paths.length) return { status: { guard, state: 'ready' } }
  const status = { guard, state: 'legacy' as const, paths }
  if (previous?.version === 1 || current?.version === 1) return { status }
  if (previous && current && !previous.bytes.equals(current.bytes)) throw new Error('Agent 资源迁移冲突：新旧资源目录内容不同')
  const snapshot = current ?? previous
  if (snapshot?.version !== 2) throw new Error('Agent 管理目录存在未知来源的资源库，请核对原始数据')
  return { status, automatic: { snapshot, handoff: previous && (current ? 'mark' : 'copy') } }
}

async function writersReady(p: Locations, source = false) {
  for (const [directory, component] of [[p.root, 'agent-resources'], [p.manager, 'agent-management']] as const) {
    const record = await readState(join(directory, 'resource-writer.json')) as Record<string, unknown> | undefined
    if (record?.component !== component || record.catalog !== 3 || record.lifecycle !== 3 || record.core !== writerCore()) return false
    if (source && (record.skillSource !== 2 || record.catalogWrite !== 4)) return false
  }
  return true
}

const incompatible = () => new Error('资源与 Agent 管理组件未配套或已变化，请配套升级并重启客户端后重试')

export function skillWriterCapability() {
  return { contractVersion: 1, catalogWrite: 4, skillSource: 2, core: writerCore() }
}

export async function confirmSkillWriters(components: ClientComponents, queryPeer: () => Promise<unknown>) {
  function active() {
    const state = components.getSnapshot()
    if (!state.ready) throw incompatible()
    return ['agent-resources', 'agent-management'].map(id => {
      const item = state.components.find(component => component.id === id)
      if (!item?.active || !item.runtimeRevision || !item.version || !item.capabilities?.includes('resource-library-v4') || !item.capabilities.includes('skill-source-v2')) throw incompatible()
      return [id, item.version, item.runtimeRevision, item.digest]
    })
  }
  const start = JSON.stringify(active())
  const result = await queryPeer() as Partial<ReturnType<typeof skillWriterCapability>> | undefined
  if (!result || result.contractVersion !== 1 || result.catalogWrite !== 4 || result.skillSource !== 2 || result.core !== writerCore()) throw incompatible()
  const assertCurrent = () => {
    if (JSON.stringify(active()) !== start) throw incompatible()
  }
  assertCurrent()
  return assertCurrent
}

export async function withSkillCatalogCommit(dataDir: string, assertCurrent: () => void, write: (permit: SkillCatalogCommit) => Promise<ConfigurationCatalog>, recheck?: () => Promise<void>) {
  const p = locations(dataDir)
  assertCurrent()
  let committed: ConfigurationCatalog | undefined
  try {
    return await withConfigurationUpgradeLocks(p.root, p.manager, async held => {
      const assertHeld = () => { held(); assertCurrent() }
      const verify = async () => {
        assertHeld()
        if ((await inspect(p)).status.state !== 'ready' || !await writersReady(p, true)) throw incompatible()
        assertHeld()
      }
      await verify()
      const original = await catalog(p.target)
      const beforeReplace = async () => {
        await verify()
        if (original?.version === 3) {
          const folder = join(p.root, 'upgrade-backups')
          await mkdir(folder, { recursive: true, mode: 0o700 })
          const backup = join(folder, 'v3-' + original.digest + '.json')
          if (!await catalog(backup)) await atomic(backup, original.bytes, assertHeld)
          if ((await catalog(backup))?.digest !== original.digest) throw new Error('资源库备份与原始数据不符，未切换版本')
        }
        if ((await catalog(p.target))?.digest !== original?.digest) throw new Error('本机资源库在提交前已变化，请重新核对')
        await verify()
      }
      committed = await write({ assertHeld, beforeReplace })
      return committed
    }, recheck && (async () => {
      assertCurrent()
      await recheck()
      assertCurrent()
    }))
  } catch (error) {
    if (committed) throw new ConfigurationCommitError(committed, error)
    throw error
  }
}

async function upgrade(p: Locations): Promise<ConfigurationLibraryStatus> {
  return withConfigurationUpgradeLocks(p.root, p.manager, async held => {
    const { status, automatic } = await inspect(p)
    if (!automatic || !await writersReady(p)) return status
    const { snapshot, handoff } = automatic
    const candidate = { ...snapshot.value, version: 3 }
    const raw = JSON.stringify(candidate)
    if (Buffer.byteLength(raw) > maximumBytes) throw new Error('资源目录超过大小限制')
    validateConfigurationCatalog(JSON.parse(raw), 3)
    const folder = join(p.root, 'upgrade-backups')
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const backup = join(folder, 'v2-' + snapshot.digest + '.json')
    const existing = await catalog(backup)
    if (!existing) await atomic(backup, snapshot.bytes, held)
    if ((existing ?? await catalog(backup))?.digest !== snapshot.digest) throw new Error('资源库备份与原始数据不符，未切换版本')
    if (handoff === 'copy') await atomic(p.target, snapshot.bytes, held)
    if (handoff) await atomic(p.marker, JSON.stringify({ schemaVersion: 1, sourceDigest: snapshot.digest }), held)
    if (!await writersReady(p)) throw new Error('资源库写入组件已变化，请重新启动配套客户端')
    await atomic(p.target, raw, held)
    return (await inspect(p)).status
  })
}

async function library(dataDir: string, initialize: boolean, activatePeer?: () => Promise<unknown>): Promise<ConfigurationLibraryStatus> {
  try {
    const p = locations(dataDir)
    const { status, automatic } = await inspect(p)
    if (!initialize || !automatic) return status
    if (!await writersReady(p)) {
      if (!activatePeer) return status
      await activatePeer()
      if (!await writersReady(p)) throw new Error('请升级配套的资源与 Agent 管理组件后重启客户端')
    }
    return await upgrade(p)
  } catch (error) { throw pluginStateError(error instanceof Error ? error.message : String(error)) }
}

export function configurationLibraryStatus(dataDir: string) { return library(dataDir, false) }
export function initializeConfigurationLibrary(dataDir: string, activatePeer?: () => Promise<unknown>) {
  return library(dataDir, true, activatePeer)
}
export async function requireConfigurationLibrary(dataDir: string, activatePeer?: () => Promise<unknown>): Promise<void> {
  const status = await initializeConfigurationLibrary(dataDir, activatePeer)
  if (status.state === 'legacy') {
    throw new ConfigurationLibraryUpgradeRequired(
      status,
      `本机资源库为旧格式，暂时无法使用公共资源。请使用 teams-resource-upgrade Skill 升级，原资源和应用关系已保留。文件位置：${status.paths.join('、')}`,
    )
  }
}

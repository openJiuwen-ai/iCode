// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { assertWithinRoot, extractTarSafely } from '../../../../framework/shared/archive/safe-tar.js'
import type { ToolPayloadRef, ToolReceipt, CachedToolPayload, InstalledToolInventoryEntry, ToolInventory, ToolInventoryIssue } from '../../../../framework/shared/component-contracts/tool-inventory.js'
import type { ReleaseTool } from '../../../../engineering/release/contracts/releases.js'


export function hostToolPlatform(): string {
  return `${process.platform}-${process.arch}`
}

const toolName = /^@[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._-]*$|^[a-z0-9][a-z0-9._-]*$/

export function checkedToolPayload(value: { name?: unknown; version?: unknown; platform?: unknown; sha256?: unknown }): ToolPayloadRef {
  if (!value || typeof value !== 'object' || typeof value.name !== 'string' || !toolName.test(value.name) || value.name.includes('..')
    || typeof value.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(value.version)
    || typeof value.platform !== 'string' || !/^(darwin|linux|win32)-(arm64|x64)$/.test(value.platform)
    || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)) throw new Error('invalid tool payload identity')
  return { name: value.name, version: value.version, platform: value.platform, sha256: value.sha256 }
}

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

export function toolBlobFile(dataDir: string, sha256: string): string {
  return join(dataDir, 'server-components', 'tools', `${sha256}.tgz`)
}

export async function installToolBlob(dataDir: string, tool: ToolPayloadRef, bytes: Buffer): Promise<void> {
  if (digest(bytes) !== tool.sha256) throw new Error(`tool payload digest mismatch for ${tool.name}@${tool.version} ${tool.platform}`)
  const destination = toolBlobFile(dataDir, tool.sha256)
  try {
    const existing = await readFile(destination)
    if (!existing.equals(bytes)) throw new Error('stored tool payload was corrupted')
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  await mkdir(join(dataDir, 'server-components', 'tools'), { recursive: true })
  const temporary = `${destination}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, bytes, { mode: 0o600, flush: true })
    await rename(temporary, destination)
  } finally {
    await rm(temporary, { force: true })
  }
}

const receiptsFile = (directory: string) => join(directory, '.host', 'tools.json')

async function readReceipts(directory: string): Promise<ToolReceipt[]> {
  try {
    return JSON.parse(await readFile(receiptsFile(directory), 'utf8')) as ToolReceipt[]
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return []
  }
}

const toolSegments = (name: string) => name.split('/')

async function executableTree(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true })
  for (const entry of entries) {
    const current = join(root, entry.name)
    await chmod(current, 0o755)
    if (entry.isDirectory()) await executableTree(current)
  }
}

export async function installDeclaredTools(dataDir: string, directory: string, tools: ReleaseTool[], component: { componentId: string; componentVersion: string }): Promise<ToolReceipt[]> {
  const platform = hostToolPlatform()
  let receipts = await readReceipts(directory)
  for (const tool of tools) {
    const payload = tool.platforms[platform]
    if (!payload) throw new Error(`declared tool ${tool.name}@${tool.version} has no payload for host platform ${platform}`)
    const target = join(directory, 'node_modules', ...toolSegments(tool.name))
    const receipt = receipts.find(item => item.name === tool.name && item.platform === platform && item.sha256 === payload.sha256)
    if (receipt) {
      try { await stat(join(target, tool.entry)); continue } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    const blob = toolBlobFile(dataDir, payload.sha256)
    let bytes: Buffer
    try {
      bytes = await readFile(blob)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      throw new Error(`declared tool ${tool.name}@${tool.version} (${platform}, sha256 ${payload.sha256.slice(0, 12)}…) has not been pushed to this Service; push it via /components/apply-tool before applying this release`)
    }
    if (digest(bytes) !== payload.sha256) throw new Error(`stored tool payload digest mismatch for ${tool.name}@${tool.version} ${platform}`)
    const stage = join(directory, '.host', `tool-stage-${randomUUID()}`)
    try {
      await mkdir(stage, { recursive: true })
      await extractTarSafely({
        file: blob,
        cwd: stage,
        label: `declared tool ${tool.name}@${tool.version}`,
        allowedPrefixes: [`node_modules/${tool.name}`],
        maxEntries: 10_000,
        maxExtractedBytes: 256 * 1024 * 1024,
      })
      const stagedPackage = await assertWithinRoot(stage, join(stage, 'node_modules', ...toolSegments(tool.name)), `declared tool ${tool.name} package`)
      const stagedEntry = await assertWithinRoot(stagedPackage, join(stagedPackage, tool.entry), `declared tool ${tool.name} entry`)
      await stat(stagedEntry)
      await executableTree(stagedPackage)
      await mkdir(dirname(target), { recursive: true })
      await rm(target, { recursive: true, force: true })
      await rename(stagedPackage, target)
      receipts = [...receipts.filter(item => !(item.name === tool.name && item.platform === platform)),
        { name: tool.name, version: tool.version, platform, sha256: payload.sha256, entry: tool.entry, installedAt: new Date().toISOString(),
          componentId: component.componentId, componentVersion: component.componentVersion, host: 'service' as const }]
      const receiptsTarget = receiptsFile(directory)
      const temporary = `${receiptsTarget}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, JSON.stringify(receipts, null, 2), { mode: 0o600, flush: true })
        await rename(temporary, receiptsTarget)
      } finally {
        await rm(temporary, { force: true })
      }
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  }
  return receipts
}

export const reservedComponentRootEntries: ReadonlySet<string> = new Set(['tools', 'deployments', 'operations', 'active.json'])

const describeError = (error: unknown) => error instanceof Error ? error.message : String(error)

async function inventoryEntry(directory: string, componentId: string, version: string, receipt: ToolReceipt,
  isActiveVersion: (componentId: string, version: string) => boolean, issues: ToolInventoryIssue[]): Promise<InstalledToolInventoryEntry> {
  const entryFile = resolve(directory, 'node_modules', ...`${receipt.name}`.split('/'), `${receipt.entry}`)
  let entryPresent = false
  if (relative(resolve(directory), entryFile).startsWith('..')) {
    issues.push({ kind: 'entry-check-failed', componentId, componentVersion: version, message: `receipt entry path escapes the component version directory: ${receipt.name}/${receipt.entry}` })
  } else {
    try {
      entryPresent = (await stat(entryFile)).isFile()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') issues.push({ kind: 'entry-check-failed', componentId, componentVersion: version, message: `checking entry ${receipt.name}/${receipt.entry} failed: ${describeError(error)}` })
      else issues.push({ kind: 'entry-check-failed', componentId, componentVersion: version, message: `receipt entry is missing on disk: ${receipt.name}/${receipt.entry}` })
    }
  }
  return { componentId, componentVersion: version, host: 'service', active: isActiveVersion(componentId, version),
    name: receipt.name, version: receipt.version, platform: receipt.platform, sha256: receipt.sha256, entry: receipt.entry,
    installedAt: receipt.installedAt, checks: { entryPresent } }
}

async function scanToolStore(store: string, issues: ToolInventoryIssue[]): Promise<CachedToolPayload[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(store, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    issues.push({ kind: 'cache-unreadable', message: `reading the tool payload store failed: ${describeError(error)}` })
    return []
  }
  const payloads: CachedToolPayload[] = []
  for (const entry of entries) {
    const digest = /^([0-9a-f]{64})\.tgz$/.exec(entry.name)
    if (!entry.isFile() || !digest) continue
    try {
      const info = await stat(join(store, entry.name))
      payloads.push({ sha256: digest[1]!, sizeBytes: info.size, cachedAt: info.mtime.toISOString(), installedReferences: 0 })
    } catch (error) {
      issues.push({ kind: 'cache-unreadable', sha256: digest[1], message: `reading cached payload failed: ${describeError(error)}` })
    }
  }
  return payloads.sort((left, right) => left.sha256.localeCompare(right.sha256))
}

export async function scanToolInventory(dataDir: string, isActiveVersion: (componentId: string, version: string) => boolean): Promise<ToolInventory> {
  const installed: InstalledToolInventoryEntry[] = []
  const issues: ToolInventoryIssue[] = []
  const componentsRoot = join(dataDir, 'server-components')
  let componentEntries: Dirent[]
  try {
    componentEntries = await readdir(componentsRoot, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { checkScope: 'entry-presence', installed: [], cached: [], issues: [] }
    throw error
  }
  for (const componentEntry of componentEntries) {
    if (!componentEntry.isDirectory() || reservedComponentRootEntries.has(componentEntry.name)) continue
    const componentId = componentEntry.name
    let versionEntries: Dirent[]
    try {
      versionEntries = await readdir(join(componentsRoot, componentId), { withFileTypes: true })
    } catch (error) {
      issues.push({ kind: 'receipt-unreadable', componentId, message: `reading component versions failed: ${describeError(error)}` })
      continue
    }
    for (const versionEntry of versionEntries) {
      if (!versionEntry.isDirectory()) continue
      const version = versionEntry.name
      const directory = join(componentsRoot, componentId, version)
      let receipts: unknown
      try {
        receipts = JSON.parse(await readFile(receiptsFile(directory), 'utf8'))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        issues.push({ kind: 'receipt-unreadable', componentId, componentVersion: version, message: `reading tool receipts failed: ${describeError(error)}` })
        continue
      }
      if (!Array.isArray(receipts)) {
        issues.push({ kind: 'receipt-unreadable', componentId, componentVersion: version, message: 'tool receipts are not a list' })
        continue
      }
      for (const receipt of receipts as ToolReceipt[]) installed.push(await inventoryEntry(directory, componentId, version, receipt, isActiveVersion, issues))
    }
  }
  installed.sort((left, right) => `${left.componentId}@${left.componentVersion}/${left.name}/${left.platform}`.localeCompare(`${right.componentId}@${right.componentVersion}/${right.name}/${right.platform}`))
  const cached = await scanToolStore(join(componentsRoot, 'tools'), issues)
  for (const payload of cached) payload.installedReferences = installed.filter(entry => entry.sha256 === payload.sha256).length
  return { checkScope: 'entry-presence', installed, cached, issues }
}

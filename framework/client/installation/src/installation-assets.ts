// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readdir, readFile } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import {
  assertRealDirectoryOrMissing,
  atomicRemoveIfPresent,
  atomicRename,
  atomicWrite,
  cleanupStagingPath,
  retryWindowsTransientAccess,
  writeImmutableFile,
} from '../../../shared/atomic-file/atomic-file.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { activePlatformComponent } from './platform-component-store.js'

export const installationSelectors = ['platform-components.json', 'platform.json', 'native-inventory.json', 'builtin-skills/inventory.json', 'product-release.json'] as const
const caches = ['platform-artifacts', 'native-artifacts', 'native-release-artifacts', 'builtin-skills'] as const
const fullSelectors = [...installationSelectors, 'client.env', 'install-plan.json']
const uninstaller = process.platform === 'win32' ? 'uninstall.ps1' : 'uninstall.sh'
interface AssetOptions { full?: boolean; root?: string }
interface Selector { name: string; sha256: string | null }

function assetNames({ full, root }: AssetOptions) {
  const names = full ? fullSelectors : installationSelectors
  return root ? [...names, uninstaller] : names
}

export async function installationPathExists(path: string) {
  try { await lstat(path); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}
const CACHE_MATERIALIZE_CONCURRENCY = 8
const cacheCommitMarkerNames = new Set(['artifact.envelope.json', 'artifact.json', 'manifest.json'])
const atomicStagingFilePattern = /\.icode-(?:remove-)?[0-9a-f-]{36}$/i

async function runWithConcurrency<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>) {
  if (!items.length) return
  let next = 0
  let failed: unknown
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (failed === undefined) {
      const index = next++
      if (index >= items.length) return
      try { await work(items[index]!) }
      catch (error) {
        if (failed === undefined) failed = error
        return
      }
    }
  }))
  if (failed !== undefined) throw failed
}

async function replaceCacheFile(src: string, dst: string, mode: number, useHardlink: boolean) {
  if (useHardlink) {
    const temp = `${dst}.icode-${randomUUID()}`
    let primaryError: unknown
    try {
      await link(src, temp)
      await atomicRename(temp, dst)
    } catch (error) {
      primaryError = error
      throw error
    } finally {
      if (primaryError !== undefined) await cleanupStagingPath(temp, primaryError)
    }
    return
  }
  await atomicWrite(dst, await retryWindowsTransientAccess(() => readFile(src)), mode)
}

async function copyCache(source: string, destination: string, name: string) {
  const sourceDir = join(source, name)
  if (!await installationPathExists(sourceDir)) return
  const sourceRootInfo = await lstat(sourceDir, { bigint: true })
  if (sourceRootInfo.isSymbolicLink()) throw new Error('installation assets must not contain links')
  if (!sourceRootInfo.isDirectory()) throw new Error(`installation cache is not a directory: ${name}`)
  const destinationDir = join(destination, name)
  await assertRealDirectoryOrMissing(destinationDir, `installation cache (${name})`)
  await mkdir(destinationDir, { recursive: true, mode: 0o700 })
  const destRootInfo = await lstat(destinationDir, { bigint: true })
  if (destRootInfo.isSymbolicLink()) throw new Error('installation assets must not contain links')
  const useHardlink = sourceRootInfo.dev === destRootInfo.dev
  const dirsToCreate: string[] = []
  const payloadFiles: Array<{ src: string; dst: string }> = []
  const markerFiles: Array<{ src: string; dst: string }> = []
  const walk = async (srcDir: string, dstDir: string) => {
    const entries = await readdir(srcDir, { withFileTypes: true })
    for (const entry of entries) {
      if (atomicStagingFilePattern.test(entry.name)) continue
      const srcPath = join(srcDir, entry.name)
      const dstPath = join(dstDir, entry.name)
      if (entry.isSymbolicLink()) throw new Error('installation assets must not contain links')
      const rel = relative(source, srcPath).replaceAll('\\', '/')
      if (rel === 'builtin-skills/inventory.json') continue
      if (entry.isDirectory()) {
        dirsToCreate.push(dstPath)
        await walk(srcPath, dstPath)
      } else if (entry.isFile()) {
        if (cacheCommitMarkerNames.has(basename(entry.name))) markerFiles.push({ src: srcPath, dst: dstPath })
        else payloadFiles.push({ src: srcPath, dst: dstPath })
      } else {
        throw new Error(`unsupported installation cache entry: ${rel}`)
      }
    }
  }
  await walk(sourceDir, destinationDir)
  for (const dir of dirsToCreate) {
    await assertRealDirectoryOrMissing(dir, `installation cache directory (${name})`)
    await mkdir(dir, { recursive: true, mode: 0o700 })
  }
  const materialize = async ({ src, dst }: { src: string; dst: string }) => {
    const srcStat = await lstat(src, { bigint: true })
    if (srcStat.isSymbolicLink() || !srcStat.isFile()) throw new Error('installation assets must not contain links')
    let existing: import('node:fs').BigIntStats | undefined
    try {
      existing = await lstat(dst, { bigint: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (existing) {
      if (existing.isSymbolicLink()) throw new Error('installation assets must not contain links')
      if (!existing.isFile()) throw new Error(`installation cache target is not a file: ${relative(destination, dst)}`)
      if (existing.dev === srcStat.dev && existing.ino === srcStat.ino) return
      if (existing.size === srcStat.size) {
        const [srcBytes, dstBytes] = await Promise.all([
          retryWindowsTransientAccess(() => readFile(src)),
          retryWindowsTransientAccess(() => readFile(dst)),
        ])
        if (srcBytes.equals(dstBytes)) return
      }
      await replaceCacheFile(src, dst, Number(srcStat.mode & 0o777n), useHardlink)
      return
    }
    if (useHardlink) {
      try {
        await link(src, dst)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        const concurrent = await lstat(dst, { bigint: true })
        if (concurrent.isSymbolicLink()) throw new Error('installation assets must not contain links')
        if (!concurrent.isFile()) throw new Error(`installation cache target is not a file: ${relative(destination, dst)}`)
        if (concurrent.dev === srcStat.dev && concurrent.ino === srcStat.ino) return
        const [srcBytes, dstBytes] = await Promise.all([
          retryWindowsTransientAccess(() => readFile(src)),
          retryWindowsTransientAccess(() => readFile(dst)),
        ])
        if (srcBytes.equals(dstBytes)) return
        await replaceCacheFile(src, dst, Number(srcStat.mode & 0o777n), true)
      }
    } else {
      await writeImmutableFile(dst, await retryWindowsTransientAccess(() => readFile(src)), Number(srcStat.mode & 0o777n))
    }
  }
  await runWithConcurrency(payloadFiles, CACHE_MATERIALIZE_CONCURRENCY, materialize)
  await runWithConcurrency(markerFiles, CACHE_MATERIALIZE_CONCURRENCY, materialize)
}
export async function captureInstallationAssets(source: string, destination: string, options: AssetOptions = {}) {
  await mkdir(destination, { recursive: true, mode: 0o700 })
  const selectors: Selector[] = []
  for (const name of assetNames(options)) {
    const path = join(name === uninstaller && options.root ? options.root : source, name)
    if (!await installationPathExists(path)) { selectors.push({ name, sha256: null }); continue }
    const info = await lstat(path)
    if (!info.isFile()) throw new Error(`installation asset is not a file: ${name}`)
    const bytes = await readFile(path, 'utf8')
    await atomicWrite(join(destination, name), bytes, name === uninstaller ? info.mode & 0o777 : 0o600)
    selectors.push({ name, sha256: sha256(Buffer.from(bytes)) })
  }
  await Promise.all(caches.map(name => copyCache(source, destination, name)))
  await atomicWrite(join(destination, 'installation-assets.json'), JSON.stringify(selectors), 0o600)
}
export async function publishInstallationAssets(source: string, destination: string, options: AssetOptions & { restore?: boolean } = {}) {
  const { restore, root } = options
  await mkdir(destination, { recursive: true, mode: 0o700 })
  const expected = assetNames(options)
  const selectors = restore ? JSON.parse(await readFile(join(source, 'installation-assets.json'), 'utf8')) as Selector[]
    : expected.map(name => ({ name, sha256: undefined }))
  if (!Array.isArray(selectors) || selectors.some(item => !(expected as readonly string[]).includes(item.name) || item.sha256 !== undefined && item.sha256 !== null && !/^[a-f0-9]{64}$/.test(item.sha256))) throw new Error('invalid installation asset snapshot')
  if (restore && (selectors.length !== expected.length || new Set(selectors.map(item => item.name)).size !== expected.length || expected.some(name => !selectors.some(item => item.name === name)))) throw new Error('incomplete installation asset snapshot')
  if (restore) for (const selector of selectors) if (selector.sha256 !== null && sha256(await readFile(join(source, selector.name))) !== selector.sha256) throw new Error(`installation baseline changed: ${selector.name}`)
  const installer = root && !restore ? await activePlatformComponent(source, 'client-installer', `deploy/${uninstaller}`) : undefined
  await Promise.all(caches.map(name => copyCache(source, destination, name)))
  for (const { name, sha256: digest } of selectors) {
    const output = join(name === uninstaller && root ? root : destination, name)
    if (restore && digest === null) {
      await atomicRemoveIfPresent(output)
      continue
    }
    const input = name === uninstaller && installer ? join(installer.directory, 'deploy', name) : join(source, name)
    if (!restore && name !== uninstaller && !await installationPathExists(input)) continue
    const bytes = await readFile(input, 'utf8')
    if (restore && sha256(Buffer.from(bytes)) !== digest) throw new Error(`installation baseline changed: ${name}`)
    const mode = name === uninstaller ? (restore ? (await lstat(input)).mode & 0o777 : 0o700) : 0o600
    await atomicWrite(output, bytes, mode)
  }
}

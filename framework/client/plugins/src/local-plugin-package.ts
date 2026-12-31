// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { assertWithinRoot, extractTarSafely } from '../../../shared/archive/safe-tar.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'
import { findPluginInput } from '../../../shared/plugin-sideload/input-path.js'

const MAX_TARBALL_BYTES = 200 * 1024 * 1024
const MAX_EXTRACTED_BYTES = 512 * 1024 * 1024
const MAX_METADATA_BYTES = 2 * 1024 * 1024
const MAX_TARBALL_ENTRIES = 20_000
const versionPattern = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/

export interface LocalPluginPreparation {
  sourcePath: string
  bundleDirectory: string
  manifest: FeatureBundleManifest
  workspace?: string
}

export function checkedLocalPluginManifestPointer(value: unknown): { pointer: string; version?: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid local plugin package.json')
  const metadata = value as Record<string, unknown>
  let version: string | undefined
  if (metadata.version !== undefined) {
    if (typeof metadata.version !== 'string' || !versionPattern.test(metadata.version)) throw new Error('invalid local plugin package version')
    version = metadata.version
  }
  const icodeTeams = metadata.icodeTeams
  if (!icodeTeams || typeof icodeTeams !== 'object' || Array.isArray(icodeTeams)
    || typeof (icodeTeams as { manifest?: unknown }).manifest !== 'string') throw new Error('local plugin package.json requires icodeTeams.manifest')
  const pointer = (icodeTeams as { manifest: string }).manifest
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/.test(pointer) || pointer.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('invalid local plugin manifest path')
  }
  return { pointer, ...(version !== undefined ? { version } : {}) }
}

function checkedLocalNativeManifest(raw: unknown, expectedVersion?: string): FeatureBundleManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid local plugin manifest')
  const manifest = raw as FeatureBundleManifest
  if (manifest.hostApi !== '6' || manifest.sourceKind !== 'third-party') {
    throw new Error('local plugin requires Host API 6 and sourceKind third-party')
  }
  if (manifest.pluginScope && manifest.pluginScope.layer !== 'business') throw new Error('local plugin requires a business scope')
  if (expectedVersion !== undefined && manifest.version !== expectedVersion) {
    throw new Error('local plugin manifest version does not match package.json')
  }
  return manifest
}

async function readBoundedText(file: string, label: string): Promise<string> {
  const info = await lstat(file)
  if (!info.isFile()) throw new Error(`${label} must be a regular file`)
  if (info.size > MAX_METADATA_BYTES) throw new Error(`${label} exceeds ${MAX_METADATA_BYTES} bytes`)
  return readFile(file, 'utf8')
}

async function readManifestFromPackageRoot(packageRoot: string, requirePackageVersion: boolean): Promise<{ bundleDirectory: string; manifest: FeatureBundleManifest }> {
  const pkgFile = join(packageRoot, 'package.json')
  let pkgText: string
  try { pkgText = await readBoundedText(pkgFile, 'local plugin package.json') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(requirePackageVersion
        ? 'local plugin .tgz must contain package/package.json with icodeTeams.manifest'
        : 'local plugin directory must contain manifest.json or package.json with icodeTeams.manifest')
    }
    throw error
  }
  const { pointer, version } = checkedLocalPluginManifestPointer(JSON.parse(pkgText))
  if (requirePackageVersion && version === undefined) throw new Error('local plugin .tgz package.json must declare a valid version')
  const manifestPath = await findPluginInput(packageRoot, pointer)
  if (!manifestPath) throw new Error('missing local plugin manifest in package directory')
  const manifest = checkedLocalNativeManifest(JSON.parse(await readBoundedText(manifestPath, 'local plugin manifest.json')), version)
  return { bundleDirectory: dirname(manifestPath), manifest }
}

async function prepareLocalDirectory(resolved: string): Promise<LocalPluginPreparation> {
  const directManifest = await findPluginInput(resolved, 'manifest.json')
  if (directManifest) {
    const manifest = checkedLocalNativeManifest(JSON.parse(await readBoundedText(directManifest, 'local plugin manifest.json')))
    return { sourcePath: resolved, bundleDirectory: resolved, manifest }
  }
  const { bundleDirectory, manifest } = await readManifestFromPackageRoot(resolved, false)
  return { sourcePath: resolved, bundleDirectory, manifest }
}

async function prepareLocalTarball(resolved: string, size: number, root: string): Promise<LocalPluginPreparation> {
  if (!resolved.toLowerCase().endsWith('.tgz')) throw new Error('local plugin file must be a .tgz package or a directory')
  if (size < 1 || size > MAX_TARBALL_BYTES) throw new Error(`local plugin package size ${size} bytes exceeds allowed limit ${MAX_TARBALL_BYTES} bytes`)
  const staging = resolve(root, 'local-plugins-staging', randomUUID())
  await mkdir(staging, { recursive: true, mode: 0o700 })
  try {
    await extractTarSafely({
      file: resolved,
      cwd: staging,
      label: 'local plugin .tgz',
      allowedPrefixes: ['package'],
      maxEntries: MAX_TARBALL_ENTRIES,
      maxExtractedBytes: MAX_EXTRACTED_BYTES,
    })
    const packageDir = join(staging, 'package')
    const packageRoot = await assertWithinRoot(staging, packageDir, 'local plugin .tgz package root')
    const { bundleDirectory, manifest } = await readManifestFromPackageRoot(packageRoot, true)
    return { sourcePath: resolved, bundleDirectory, manifest, workspace: staging }
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
}

export async function prepareLocalPlugin(input: { sourcePath: string; root: string }): Promise<LocalPluginPreparation> {
  if (typeof input.sourcePath !== 'string' || !input.sourcePath.trim() || !isAbsolute(input.sourcePath) || input.sourcePath.includes('\0')) {
    throw new Error('local plugin path must be an absolute path')
  }
  const selected = resolve(input.sourcePath)
  const info = await lstat(selected)
  if (info.isSymbolicLink()) throw new Error('local plugin source must not be a symbolic link')
  const resolved = await realpath(selected)
  if (info.isDirectory()) return prepareLocalDirectory(resolved)
  if (info.isFile()) return prepareLocalTarball(resolved, info.size, input.root)
  throw new Error('local plugin source must be a directory or .tgz file')
}

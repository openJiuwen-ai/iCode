// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { retainMainRunEvidence } from '../../operations/applications/deployment/src/main-run-evidence.js'
import { mainTaskJournal } from '../../operations/applications/deployment/src/main-task-journal.js'
import { atomicWrite } from '../../framework/shared/atomic-file/atomic-file.js'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, readFile, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { confirmMainEvidence } from './src/main-confirmation.js'
import { checkedProductionConfirmation, productionPackageKey } from './src/production-archive.js'
import { fetchNpmReleaseCatalog } from './src/npm-release-catalog.js'
import { npmRegistryArguments } from './npm-registry-config.js'
import { downloadNpmTarball, checkedNpmArtifactRef } from './src/npm-artifacts.js'
import type { NpmArtifactRef } from './contracts/artifacts.js'
import type { ProductionConfirmation } from './contracts/production-confirmation.js'
import { setupTelemetry } from '../../observability/telemetry/src/telemetry.js'
import { acquireFileLock } from '../../framework/shared/file-lock/file-lock.js'
import { exportNpmArtifact, npmReleaseExportFile } from './src/npm-artifact-export.js'
import type { ReleaseManifest } from './contracts/releases.js'

const gh = (args: string[]) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 120_000 }).trim()

export function productionPackageReferences(confirmation: ProductionConfirmation): NpmArtifactRef[] {
  const refs = new Map<string, NpmArtifactRef>()
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return
    const v = value as Record<string, unknown>
    if (typeof v.registry === 'string' && typeof v.integrity === 'string' && typeof v.tarball === 'string') {
      const reference = v as unknown as NpmArtifactRef
      checkedNpmArtifactRef(reference)
      refs.set(productionPackageKey(reference), reference)
      return
    }
    for (const child of Object.values(v)) visit(child)
  }
  visit(confirmation.catalog)
  return [...refs.values()]
}

async function verifyTarballFile(file: string, integrity: string): Promise<{ size: number; sha256: string }> {
  const tokens = integrity.trim().split(/\s+/).filter(Boolean)
  if (!tokens.length) throw new Error('missing npm package integrity')
  const parsed = tokens.map(token => {
    const match = /^(sha256|sha384|sha512)-([A-Za-z0-9+/=]+)$/.exec(token)
    if (!match) throw new Error(`unsupported npm integrity algorithm: ${token}`)
    return { algorithm: match[1]!, expected: match[2]!, hash: createHash(match[1]!) }
  })
  const sha256 = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(file)) {
    const bytes = chunk as Buffer
    size += bytes.length
    sha256.update(bytes)
    for (const item of parsed) item.hash.update(bytes)
  }
  for (const item of parsed) {
    if (item.hash.digest('base64') !== item.expected) throw new Error(`corrupt production package bytes: ${file}`)
  }
  return { size, sha256: sha256.digest('hex') }
}

export async function archiveConfirmedMain(
  runId: number,
  directory: string,
  registryArgs: string[],
  recovery?: { runId: number; originalAttempt: number },
  options?: { packageCacheDir?: string },
) {
  if (!Number.isSafeInteger(runId) || runId <= 0) throw new Error('an exact MAIN run is required')
  const root = resolve(directory)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const info = await lstat(root)
  if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid!()) throw new Error('confirmation task must be private and operator-owned')
  let cacheRoot: string | undefined
  if (options?.packageCacheDir !== undefined) {
    if (!isAbsolute(options.packageCacheDir)) throw new Error('production package cache directory must be absolute')
    cacheRoot = resolve(options.packageCacheDir)
    await mkdir(cacheRoot, { recursive: true, mode: 0o700 })
    const cacheInfo = await lstat(cacheRoot)
    if (!cacheInfo.isDirectory() || cacheInfo.mode & 0o077 || cacheInfo.uid !== process.getuid!()) throw new Error('production package cache must be private and operator-owned')
  }
  const telemetry = setupTelemetry({ serviceName: 'main-production-confirmation' })
  const unlock = await acquireFileLock(join(root, '.confirmation.lock'))
  try {
    return await telemetry.observe.run('release.main.confirm-and-archive', { mainRunId: runId }, async operation => {
      const { registry, args } = await npmRegistryArguments(registryArgs, telemetry.observe)
      if (!registry || args.length || registry.productionArchive) throw new Error('confirmation requires the original MAIN registry')
      const actorId = process.env.GITHUB_ACTOR_ID ?? gh(['api', 'user', '--jq', '.id'])
      const request = join(root, 'confirmation.request.json')
      let retained: ProductionConfirmation | undefined
      try { retained = checkedProductionConfirmation(JSON.parse(await readFile(request, 'utf8'))) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (retained && retained.main.runId !== runId) throw new Error('confirmation task belongs to another MAIN run')
      const journal = await mainTaskJournal(join(root, 'main-evidence'))
      const evidence = await retainMainRunEvidence(runId, journal, undefined, recovery)
      const { releases, products } = evidence
      const retainedRefs = retained ? [...Object.entries(retained.catalog.releases).flatMap(([componentId, versions]) => Object.keys(versions).map(version => ({ componentId, version }))),
        ...Object.keys(retained.catalog.bootstrap).map(version => ({ componentId: 'bootstrap', version })), ...Object.keys(retained.catalog.platform).map(version => ({ componentId: 'platform', version }))] : []
      const source = await fetchNpmReleaseCatalog(registry, undefined, { ...(retained ? { includeCurrent: false } : {}),
        combinationIds: retained ? Object.keys(retained.catalog.combinations) : Object.values(products as Record<string, { id: string }>).map(item => item.id),
        releases: retained ? retainedRefs : releases.map(({ componentId, version }: { componentId: string; version: string }) => ({ componentId, version })) })
      if (!source) throw new Error('MAIN publication catalog is unavailable')
      if (retained) source.catalog.revision = retained.catalog.revision
      const confirmation = confirmMainEvidence(evidence, runId, source.catalog, actorId, retained?.confirmedAt ?? new Date().toISOString())
      if (retained && JSON.stringify(retained) !== JSON.stringify(confirmation)) throw new Error('original MAIN confirmation inputs or actor changed; retain this task for recovery')
      if (!retained) await atomicWrite(request, JSON.stringify(confirmation), 0o600)
      await atomicWrite(join(root, 'confirmation.evidence.json'), JSON.stringify({ confirmationId: confirmation.id, source: evidence.source, files: evidence.files }), 0o600)
      const count = await materializeConfirmation(root, registry, confirmation, cacheRoot)
      operation.result({ confirmationId: confirmation.id, components: releases.length, packages: count })
      return { confirmationId: confirmation.id, mainRunId: runId, directory: root, components: releases.length, packages: count }
    })
  } finally { await telemetry.shutdown(); await unlock() }
}

export async function materializeConfirmation(root: string, registry: import('./src/npm-artifacts.js').NpmArtifactRegistry, confirmation: ProductionConfirmation, cacheRoot?: string) {
  const packages = join(root, 'packages'); await mkdir(packages, { recursive: true, mode: 0o700 })
  const references = productionPackageReferences(confirmation)
  const inventory = new Array<{ name: string; size: number; sha256: string }>(references.length)
  let nextIndex = 0
  const materializePackage = async (reference: NpmArtifactRef, index: number) => {
    checkedNpmArtifactRef(reference, registry.registry)
    const name = `${productionPackageKey(reference)}.tgz`, file = join(packages, name)
    const existingInfo = await lstat(file).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    if (existingInfo) {
      if (!existingInfo.isFile() || existingInfo.uid !== process.getuid!()) throw new Error(`invalid retained production package: ${name}`)
      const verified = await verifyTarballFile(file, reference.integrity)
      inventory[index] = { name, ...verified }
      return
    }
    const pending = `${file}.${randomUUID()}.pending`
    try {
      if (cacheRoot) {
        const cached = join(cacheRoot, name)
        const cachedInfo = await lstat(cached).catch(error => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
          throw error
        })
        if (cachedInfo) {
          if (!cachedInfo.isFile() || cachedInfo.uid !== process.getuid!()) throw new Error(`invalid cached production package: ${name}`)
          await verifyTarballFile(cached, reference.integrity)
          await copyFile(cached, pending)
        } else {
          const cachePending = `${cached}.${randomUUID()}.pending`
          try {
            await downloadNpmTarball(registry, reference, cachePending)
            await chmod(cachePending, 0o600)
            await copyFile(cachePending, pending)
            await rename(cachePending, cached)
          } finally { await rm(cachePending, { force: true }) }
        }
      } else {
        await downloadNpmTarball(registry, reference, pending)
      }
      await chmod(pending, 0o644)
      await rename(pending, file)
    } finally { await rm(pending, { force: true }) }
    const verified = await verifyTarballFile(file, reference.integrity)
    inventory[index] = { name, ...verified }
  }
  await Promise.all(Array.from({ length: Math.min(4, references.length) }, async () => {
    while (nextIndex < references.length) {
      const index = nextIndex++
      await materializePackage(references[index]!, index)
    }
  }))
  const release = join(root, 'releases', confirmation.id); await mkdir(release, { recursive: true, mode: 0o755 })
  const installer = Object.values(confirmation.catalog.releases['client-installer'])[0] as ReleaseManifest
  const artifact = await exportNpmArtifact(registry, npmReleaseExportFile(installer), join(root, 'exports'))
  const platform = JSON.parse(await readFile(artifact, 'utf8')) as { files: Record<string, string> }
  for (const name of ['install.sh', 'install.ps1', 'uninstall.sh', 'uninstall.ps1']) {
    const source = platform.files[`deploy/${name}`]
    if (!source || Buffer.from(source, 'base64').toString('base64') !== source) throw new Error('confirmed client installer script is missing or invalid')
    await atomicWrite(join(release, name), Buffer.from(source, 'base64').toString('utf8'), 0o644)
  }
  await atomicWrite(join(release, 'confirmation.json'), JSON.stringify(confirmation), 0o644)
  await atomicWrite(join(root, 'inventory.json'), JSON.stringify(inventory), 0o600)
  return inventory.length
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [runId, task, confirmation, ...args] = process.argv.slice(2)
  if (!task || confirmation !== '--confirm') throw new Error('usage: confirm-main MAIN_RUN PRIVATE_TASK_DIRECTORY --confirm --registry-config PRIVATE_JSON [--package-cache PRIVATE_DIR] [--recovery-run RECOVERY_RUN ORIGINAL_ATTEMPT]')
  const recoveryIndex = args.indexOf('--recovery-run')
  let recovery: { runId: number; originalAttempt: number } | undefined
  if (recoveryIndex !== -1) {
    const values = args.splice(recoveryIndex, 3)
    if (values.length !== 3 || !values.slice(1).every(value => /^[1-9][0-9]*$/.test(value))) throw new Error('exact recovery run and original attempt required')
    recovery = { runId: Number(values[1]), originalAttempt: Number(values[2]) }
  }
  const cacheIndex = args.indexOf('--package-cache')
  let packageCacheDir: string | undefined
  if (cacheIndex !== -1) {
    const values = args.splice(cacheIndex, 2)
    if (values.length !== 2 || !values[1] || values[1].startsWith('--')) throw new Error('explicit private package cache directory required')
    packageCacheDir = values[1]
  }
  console.log(JSON.stringify(await archiveConfirmedMain(Number(runId), task, args, recovery, packageCacheDir ? { packageCacheDir } : undefined)))
}

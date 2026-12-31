// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { NpmExportFile, NpmToolExportFile } from '../contracts/artifact-delivery.js'
import type { ReleaseManifest } from '../contracts/releases.js'
import { releaseSnapshotBytes } from './release-combination.js'
import { sha256 } from './releases.js'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, constants } from 'node:fs'
import { chmod, copyFile, link, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { NpmArtifactRef } from '../contracts/artifacts.js'
import { checkedNpmArtifactRef, checkedNpmRegistry, fetchNpmArtifact, type NpmArtifactRegistry } from './npm-artifacts.js'


export function npmReleaseExportFile(release: ReleaseManifest): NpmExportFile {
  if (!release.npmArtifact) throw new Error('release is missing its npm artifact identity')
  const description = releaseSnapshotBytes(release)
  const descriptionSha256 = sha256(description)
  const descriptionSize = description.length
  if (release.npmArtifact.name.startsWith('@icode-teams/component-') && release.npmArtifact.description
    && (release.npmArtifact.description.sha256 !== descriptionSha256 || release.npmArtifact.description.size !== descriptionSize)) {
    throw new Error(`release snapshot differs from its frozen npm description: ${release.componentId}@${release.version}`)
  }
  return { npmArtifact: release.npmArtifact, filename: release.artifact, sha256: release.sha256, size: release.size!,
    ...(release.npmArtifact.name.startsWith('@icode-teams/component-') ? { descriptionSha256, descriptionSize } : {}) }
}

async function verifyDescription(file: string, digest: string, size: number): Promise<void> {
  const info = await lstat(file)
  if (!info.isFile() || info.size !== size || sha256(await readFile(file)) !== digest) throw new Error('npm release description differs from frozen catalog')
}

async function verify(file: string, proof: NpmExportFile): Promise<void> {
  const info = await lstat(file)
  if (!info.isFile() || info.size !== proof.size) throw new Error('npm export size mismatch')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  if (hash.digest('hex') !== proof.sha256) throw new Error('npm export sha256 mismatch')
}

const activeExports = new Map<string, Promise<{ target: string; verifiedFullHash: boolean }>>()
const activeToolExports = new Map<string, Promise<string>>()
const MAX_VERIFIED_EXPORT_ENTRIES = 2048

interface VerifiedExportStat {
  dev: number
  ino: number
  size: number
  mtimeMs: number
  descriptionDev?: number
  descriptionIno?: number
  descriptionSize?: number
  descriptionMtimeMs?: number
}

const verifiedExports = new Map<string, VerifiedExportStat>()

function rememberVerifiedExport(key: string, entry: VerifiedExportStat): void {
  verifiedExports.delete(key)
  verifiedExports.set(key, entry)
  while (verifiedExports.size > MAX_VERIFIED_EXPORT_ENTRIES) {
    const oldest = verifiedExports.keys().next().value
    if (oldest === undefined) break
    verifiedExports.delete(oldest)
  }
}

async function hasFreshVerifiedStat(
  cacheKey: string,
  target: string,
  descriptionTarget: string,
  requireDescription: boolean,
): Promise<boolean> {
  const cached = verifiedExports.get(cacheKey)
  if (!cached) return false
  try {
    const info = await lstat(target)
    if (!info.isFile() || info.dev !== cached.dev || info.ino !== cached.ino || info.size !== cached.size || info.mtimeMs !== cached.mtimeMs) {
      verifiedExports.delete(cacheKey)
      return false
    }
    if (requireDescription) {
      const descInfo = await lstat(descriptionTarget)
      if (!descInfo.isFile() || descInfo.dev !== cached.descriptionDev || descInfo.ino !== cached.descriptionIno
        || descInfo.size !== cached.descriptionSize || descInfo.mtimeMs !== cached.descriptionMtimeMs) {
        verifiedExports.delete(cacheKey)
        return false
      }
    }
    verifiedExports.delete(cacheKey)
    verifiedExports.set(cacheKey, cached)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      verifiedExports.delete(cacheKey)
      return false
    }
    throw error
  }
}

async function captureVerifiedStat(
  cacheKey: string,
  target: string,
  descriptionTarget: string,
  requireDescription: boolean,
): Promise<void> {
  const info = await lstat(target)
  const descInfo = requireDescription ? await lstat(descriptionTarget) : undefined
  rememberVerifiedExport(cacheKey, {
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    mtimeMs: info.mtimeMs,
    ...(descInfo ? {
      descriptionDev: descInfo.dev,
      descriptionIno: descInfo.ino,
      descriptionSize: descInfo.size,
      descriptionMtimeMs: descInfo.mtimeMs,
    } : {}),
  })
}

async function prepareExport(config: NpmArtifactRegistry, proof: NpmExportFile, directory: string): Promise<{ target: string; verifiedFullHash: boolean }> {
  const target = join(directory, proof.sha256)
  const descriptionTarget = `${target}.${proof.descriptionSha256}.release.json`
  const requireDescription = Boolean(proof.descriptionSha256)
  const statCacheKey = `${target}\0${proof.sha256}\0${proof.size}\0${proof.descriptionSha256 ?? ''}\0${proof.descriptionSize ?? ''}`
  if (await hasFreshVerifiedStat(statCacheKey, target, descriptionTarget, requireDescription)) {
    return { target, verifiedFullHash: false }
  }
  try {
    await verify(target, proof)
    if (requireDescription) await verifyDescription(descriptionTarget, proof.descriptionSha256!, proof.descriptionSize!)
    await captureVerifiedStat(statCacheKey, target, descriptionTarget, requireDescription)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await mkdir(directory, { recursive: true })
    const prepared = await fetchNpmArtifact(config, proof.npmArtifact, config.cache)
    const temporary = join(directory, `.npm-export-${randomUUID()}`)
    try {
      if (prepared.metadata.kind === 'installation' && prepared.metadata.filename !== proof.filename) throw new Error('npm installation export filename mismatch')
      const source = join(prepared.payload, proof.filename)
      await verify(source, proof)
      if (prepared.metadata.kind === 'component') {
        await verifyDescription(join(prepared.payload, 'release.json'), proof.descriptionSha256!, proof.descriptionSize!)
        if (prepared.metadata.publication?.metadataSha256 !== proof.descriptionSha256) throw new Error('npm publication description digest mismatch')
        await copyFile(join(prepared.payload, 'release.json'), `${temporary}.release.json`, constants.COPYFILE_EXCL)
        try { await link(`${temporary}.release.json`, descriptionTarget) }
        catch (failure) { if ((failure as NodeJS.ErrnoException).code !== 'EEXIST') throw failure }
        await verifyDescription(descriptionTarget, proof.descriptionSha256!, proof.descriptionSize!)
      }
      await copyFile(source, temporary, constants.COPYFILE_EXCL)
      await chmod(temporary, 0o644)
      try { await link(temporary, target) }
      catch (failure) { if ((failure as NodeJS.ErrnoException).code !== 'EEXIST') throw failure }
      await verify(target, proof)
      await captureVerifiedStat(statCacheKey, target, descriptionTarget, requireDescription)
    } finally {
      await rm(`${temporary}.release.json`, { force: true })
      await rm(temporary, { force: true })
      await rm(prepared.directory, { recursive: true, force: true })
    }
  }
  return { target, verifiedFullHash: true }
}

export async function exportNpmArtifact(config: NpmArtifactRegistry, input: NpmExportFile, directory: string): Promise<string> {
  return config.observe.run('artifact.npm.export', {}, async operation => {
    const proof = structuredClone(input), registry = checkedNpmRegistry(config.registry)
    checkedNpmArtifactRef(proof.npmArtifact, registry)
    if (!/^[a-f0-9]{64}$/.test(proof.sha256) || !Number.isSafeInteger(proof.size) || proof.size <= 0
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(proof.filename)) throw new Error('invalid npm export proof')
    if (proof.npmArtifact.name.startsWith('@icode-teams/component-') && (!/^[a-f0-9]{64}$/.test(proof.descriptionSha256 ?? '') || !Number.isSafeInteger(proof.descriptionSize) || proof.descriptionSize! <= 0)) throw new Error('component export requires a frozen release description')
    const ref = proof.npmArtifact, destination = resolve(directory)
    const key = createHash('sha256').update(JSON.stringify([destination, registry, config.productionArchive ?? null, resolve(config.cache), config.token ?? null, config.noProxy ?? null,
      ref.registry, ref.name, ref.version, ref.integrity, ref.tarball, proof.filename, proof.sha256, proof.size, proof.descriptionSha256, proof.descriptionSize])).digest('hex')
    let active = activeExports.get(key)
    if (!active) {
      active = prepareExport(config, proof, destination).finally(() => { activeExports.delete(key) })
      activeExports.set(key, active)
    }
    const { target, verifiedFullHash } = await active
    operation.event('artifact.npm.exported', { package: ref.name, version: ref.version, sha256: proof.sha256, size: proof.size, verifiedFullHash })
    return target
  })
}


async function prepareToolExport(config: NpmArtifactRegistry, proof: NpmToolExportFile, directory: string): Promise<string> {
  const target = join(directory, proof.sha256)
  try {
    if (!(await lstat(target)).isFile() || sha256(await readFile(target)) !== proof.sha256) throw new Error('npm tool export sha256 mismatch')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await mkdir(directory, { recursive: true })
    const prepared = await fetchNpmArtifact(config, proof.npmArtifact, config.cache)
    try {
      const bytes = await readFile(join(prepared.payload, 'tools', proof.tarball))
      if (sha256(bytes) !== proof.sha256) throw new Error(`npm tool payload differs from the declared digest: ${proof.tarball}`)
      const temporary = join(directory, `.npm-tool-export-${randomUUID()}`)
      try {
        await writeFile(temporary, bytes, { mode: 0o644 })
        try { await link(temporary, target) }
        catch (failure) { if ((failure as NodeJS.ErrnoException).code !== 'EEXIST') throw failure }
      } finally { await rm(temporary, { force: true }) }
    } finally { await rm(prepared.directory, { recursive: true, force: true }) }
  }
  return target
}

export async function exportNpmToolPayload(config: NpmArtifactRegistry, input: NpmToolExportFile, directory: string): Promise<string> {
  return config.observe.run('artifact.npm.tool-export', {}, async operation => {
    const proof = structuredClone(input), registry = checkedNpmRegistry(config.registry)
    checkedNpmArtifactRef(proof.npmArtifact, registry)
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(proof.tarball) || !/^[a-f0-9]{64}$/.test(proof.sha256)) throw new Error('invalid npm tool export proof')
    const ref = proof.npmArtifact, destination = resolve(directory)
    const key = createHash('sha256').update(JSON.stringify([destination, registry, resolve(config.cache), config.token ?? null, config.noProxy ?? null,
      ref.registry, ref.name, ref.version, ref.integrity, ref.tarball, proof.tarball, proof.sha256])).digest('hex')
    let active = activeToolExports.get(key)
    if (!active) {
      active = prepareToolExport(config, proof, destination).finally(() => { activeToolExports.delete(key) })
      activeToolExports.set(key, active)
    }
    const target = await active
    operation.event('artifact.npm.tool-exported', { package: ref.name, version: ref.version, tarball: proof.tarball, sha256: proof.sha256 })
    return target
  })
}

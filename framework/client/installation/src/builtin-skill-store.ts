// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { assertRealDirectoryChainOrMissing, atomicWrite, ensureRealDirectoryChain, serializeImmutablePath } from '../../../shared/atomic-file/atomic-file.js'
import type { InstalledBuiltinSkill } from '../../../shared/plugin-contracts/builtin-skills.js'
import type { ComponentState } from '../../../shared/component-contracts/component-state.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { checkedBuiltinSkill, skillDigest } from '../../../shared/plugin-validation/builtin-skills.js'
import { checkPluginReleaseDependencies } from '../../../../engineering/release/contracts/plugin-release-validation.js'
import { acquireFileLock } from '../../../shared/file-lock/file-lock.js'

import type { SkillComponentReference, PreparedSkillComponent } from '../../../shared/installation-contracts/builtin-skill.js'
export type { SkillComponentReference, PreparedSkillComponent } from '../../../shared/installation-contracts/builtin-skill.js'

async function readBounded(file: string, limit: number): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > limit) throw new Error('invalid or oversized Skill component file')
    const bytes = Buffer.alloc(info.size + 1)
    let used = 0
    while (used < bytes.length) {
      const part = await handle.read(bytes, used, Math.min(64 * 1024, bytes.length - used), used)
      if (!part.bytesRead) break
      used += part.bytesRead
    }
    if (used !== info.size) throw new Error('Skill component file changed while being read')
    return bytes.subarray(0, used)
  } finally { await handle.close() }
}

export class BuiltinSkillStore {
  constructor(private readonly dataDir: string) {}
  private directory() { return join(this.dataDir, 'builtin-skills') }
  private inventory() { return join(this.directory(), 'inventory.json') }
  private artifact(sha256: string) {
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('invalid Skill component digest')
    return join(this.directory(), sha256, 'artifact.json')
  }
  private checkRelease(release: ReleaseManifest) {
    if (!release || release.type !== 'skill' || release.hostApi !== 'skill-v1' || release.publisher !== 'icode-teams-official'
      || !/^skill-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(release.componentId) || release.tools?.length) throw new Error('invalid official Skill release')
  }
  async read(reference: SkillComponentReference): Promise<InstalledBuiltinSkill> {
    const release = reference.release
    this.checkRelease(release)
    const path = this.artifact(release.sha256), info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4 * 1024 * 1024) throw new Error('invalid cached Skill component')
    const bytes = await readBounded(path, 4 * 1024 * 1024)
    if (bytes.length !== release.size || skillDigest(bytes) !== release.sha256) throw new Error('cached Skill component changed')
    const artifact = checkedBuiltinSkill(JSON.parse(bytes.toString('utf8')))
    if (artifact.componentId !== release.componentId || artifact.version !== release.version) throw new Error('Skill component identity mismatch')
    checkPluginReleaseDependencies(artifact.dependencies, release)
    return { artifact, sha256: release.sha256 }
  }
  async snapshot(): Promise<SkillComponentReference[]> {
    let bytes: string
    try { bytes = (await readBounded(this.inventory(), 2 * 1024 * 1024)).toString('utf8') }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
    if (Buffer.byteLength(bytes) > 2 * 1024 * 1024) throw new Error('Skill inventory exceeds limit')
    const values = JSON.parse(bytes) as SkillComponentReference[]
    if (!Array.isArray(values) || values.length > 128 || values.some(item => !item || !item.release) || new Set(values.map(item => item.release?.componentId)).size !== values.length) throw new Error('invalid Skill component inventory')
    for (const value of values) await this.read(value)
    return values
  }
  async skills(): Promise<InstalledBuiltinSkill[]> { return Promise.all((await this.snapshot()).map(reference => this.read(reference))) }
  async components(): Promise<ComponentState[]> {
    return (await this.snapshot()).map(({ release }) => ({ id: release.componentId, type: 'skill', version: release.version, health: 'healthy', dependencies: release.dependencies,
      installation: { version: release.version, digest: release.sha256, artifactSha256: release.sha256, enabled: true } }))
  }
  async prepare(release: ReleaseManifest, bytes: Buffer): Promise<PreparedSkillComponent> {
    this.checkRelease(release)
    if (!bytes.length || bytes.length > 4 * 1024 * 1024 || bytes.length !== release.size || skillDigest(bytes) !== release.sha256) throw new Error('Skill download digest or size mismatch')
    const artifact = checkedBuiltinSkill(JSON.parse(bytes.toString('utf8')))
    if (artifact.componentId !== release.componentId || artifact.version !== release.version) throw new Error('Skill download identity mismatch')
    checkPluginReleaseDependencies(artifact.dependencies, release)
    const artifactFile = this.artifact(release.sha256), target = dirname(artifactFile)
    await serializeImmutablePath(target, async () => {
      await assertRealDirectoryChainOrMissing(this.dataDir, target, 'Skill cache')
      let committed = false
      try {
        if (!(await lstat(artifactFile)).isFile()) throw new Error('Skill cache artifact is not a file')
        committed = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (!committed) {
        await ensureRealDirectoryChain(this.dataDir, target, 'Skill cache', 0o700)
        await atomicWrite(artifactFile, bytes, 0o600)
      }
      await this.read({ release })
    })
    return { componentId: release.componentId, version: release.version, sha256: release.sha256 }
  }
  async verify(candidate: PreparedSkillComponent, release: ReleaseManifest) {
    if (!candidate || candidate.componentId !== release.componentId || candidate.version !== release.version || candidate.sha256 !== release.sha256) throw new Error('prepared Skill differs from frozen release')
    await this.read({ release })
  }
  private async commit(references: SkillComponentReference[]) {
    const bytes = JSON.stringify(references)
    if (Buffer.byteLength(bytes) > 2 * 1024 * 1024) throw new Error('Skill inventory exceeds limit')
    await atomicWrite(this.inventory(), bytes, 0o600)
  }
  async activate(candidate: PreparedSkillComponent, release: ReleaseManifest) {
    await this.activateBatch([{ candidate, release }])
  }
  async activateBatch(items: ReadonlyArray<{ candidate: PreparedSkillComponent; release: ReleaseManifest }>) {
    if (!items.length) return
    await Promise.all(items.map(({ candidate, release }) => this.verify(candidate, release)))
    await mkdir(this.directory(), { recursive: true, mode: 0o700 })
    const unlock = await acquireFileLock(this.inventory() + '.lock')
    try {
      const current = await this.snapshot()
      const replaced = new Set(items.map(({ release }) => release.componentId))
      await this.commit([...current.filter(item => !replaced.has(item.release.componentId)), ...items.map(({ release }) => ({ release }))])
    } finally { await unlock() }
  }
  async restore(baseline: SkillComponentReference[], ids: string[]) {
    await mkdir(this.directory(), { recursive: true, mode: 0o700 })
    const unlock = await acquireFileLock(this.inventory() + '.lock')
    try {
      const selected = baseline.filter(item => ids.includes(item.release.componentId))
      for (const reference of selected) await this.read(reference)
      await this.commit([...(await this.snapshot()).filter(item => !ids.includes(item.release.componentId)), ...selected])
    } finally { await unlock() }
  }
}

async function statOptional(path: string) {
  try { return await lstat(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}

export class RemoteComponentsBuiltinSkillStore {
  constructor(private readonly componentsDir: string) {
    if (!isAbsolute(componentsDir) || componentsDir.includes('\0')) throw new Error('invalid remote components directory')
  }
  async skills(): Promise<InstalledBuiltinSkill[]> {
    const entries = (await readdir(this.componentsDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    const result: InstalledBuiltinSkill[] = []
    const seen = new Set<string>()
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        if (entry.name.startsWith('skill-')) throw new Error(`invalid remote Skill component directory: ${entry.name}`)
        continue
      }
      if (!entry.isDirectory()) continue
      const componentDir = join(this.componentsDir, entry.name)
      const manifestInfo = await statOptional(join(componentDir, 'manifest.json'))
      const artifactPath = join(componentDir, 'artifact.json')
      const artifactInfo = await statOptional(artifactPath)
      if (manifestInfo) {
        if (artifactInfo) throw new Error(`ambiguous remote component directory contains both manifest.json and artifact.json: ${entry.name}`)
        continue
      }
      if (!artifactInfo) {
        if (entry.name.startsWith('skill-')) throw new Error(`missing remote Skill artifact.json: ${entry.name}`)
        continue
      }
      if (!artifactInfo.isFile() || artifactInfo.isSymbolicLink() || artifactInfo.size > 4 * 1024 * 1024) {
        throw new Error(`invalid remote Skill component: ${entry.name}`)
      }
      const bytes = await readBounded(artifactPath, 4 * 1024 * 1024)
      const artifact = checkedBuiltinSkill(JSON.parse(bytes.toString('utf8')))
      if (artifact.componentId !== entry.name) throw new Error(`remote Skill component identity mismatch: ${entry.name}`)
      const sha256 = skillDigest(bytes)
      if (skillDigest(Buffer.from(JSON.stringify(artifact))) !== sha256) throw new Error(`remote Skill artifact digest mismatch (non-canonical JSON): ${entry.name}`)
      if (seen.has(artifact.componentId)) throw new Error(`duplicate remote Skill component: ${artifact.componentId}`)
      seen.add(artifact.componentId)
      result.push({ artifact, sha256 })
      if (result.length > 128) throw new Error('remote Skill component inventory exceeds limit')
    }
    return result
  }
  async components(): Promise<ComponentState[]> {
    return (await this.skills()).map(({ artifact, sha256 }) => ({
      id: artifact.componentId,
      type: 'skill',
      version: artifact.version,
      health: 'healthy',
      dependencies: artifact.dependencies,
      installation: { version: artifact.version, digest: sha256, artifactSha256: sha256, enabled: true },
    }))
  }
}

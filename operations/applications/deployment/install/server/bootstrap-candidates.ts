// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { deploymentResources } from '../../src/deployment-resources.js'
import type { ObserveService } from '../../../../../framework/shared/plugin-contracts/observation.js'
import type { EnvironmentPlugins } from '../../contracts/environment-plugins.js'
import { assertEnvironmentComponentsAllowed } from '../../src/environment-plugins.js'
import { bootstrapComponentIds } from '../../contracts/server-bootstrap.js'
export { bootstrapComponentIds } from '../../contracts/server-bootstrap.js'
import { hostToolPlatform, installDeclaredTools, installToolBlob } from '../../src/service-tools.js'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { checkPluginReleaseMetadata } from '../../../../../engineering/release/contracts/plugin-release-validation.js'
import { validateReleaseSet } from '../../../../../engineering/release/validation/release-set.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { join } from 'node:path'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'

interface ServerArtifact extends Pick<ReleaseManifest, 'sourceKind' | 'runtimePlatform'> { componentId: string; version: string; hostApi: string; featureId: string; entry: string; contract: string; files: Record<string, string>; dependencies?: unknown }

export interface BootstrapReleasePolicy {
  admit(release: ReleaseManifest): void
  resolve(componentId: string): Promise<{ release: ReleaseManifest; bytes: Buffer }>
  prepareTools(release: ReleaseManifest, directory: string, dataDir: string): Promise<void>
}


export async function readBootstrapCandidates(payload: string, observe?: ObserveService) {
  const installation = JSON.parse(await readFile(join(payload, 'server-install.json'), 'utf8')) as { schemaVersion: number; initialization?: string[] }
  if (installation.schemaVersion !== 2 || !Array.isArray(installation.initialization)
    || new Set(installation.initialization).size !== installation.initialization.length
    || installation.initialization.some(id => !/^[a-z][a-z0-9-]{0,127}$/.test(id))
    || !['control-host', 'business-host', ...bootstrapComponentIds].every(id => installation.initialization!.includes(id))) throw new Error('server installation requires explicit v2 initialization inventory')
  const ids = installation.initialization.filter(id => !['control-host', 'business-host'].includes(id))
  const resources = deploymentResources(observe, 'install')
  try {
    const candidates = await Promise.all(ids.map(async componentId => {
      const path = join(payload, 'bootstrap', `${componentId}.json`)
      resources?.beginRead()
      const bytes = await readFile(path)
      resources?.read(bytes.length)
      const artifact = JSON.parse(bytes.toString('utf8')) as Partial<ServerArtifact>
      if (artifact.componentId !== componentId || typeof artifact.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(artifact.version) || !['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(artifact.hostApi ?? '')) throw new Error(`invalid server artifact: ${path}`)
      const release = JSON.parse(await readFile(join(payload, 'bootstrap', `${componentId}.release.json`), 'utf8')) as ReleaseManifest
      if (release.componentId !== componentId || release.version !== artifact.version || release.hostApi !== artifact.hostApi
        || release.type !== 'feature' || release.publisher !== 'icode-teams-official'
        || release.size !== bytes.length || release.sha256 !== sha256(bytes)) throw new Error('bootstrap release identity or integrity mismatch')
      checkArtifact(artifact, release)
      return { release, bytes, artifact: artifact as ServerArtifact }
    }))
    const ordered = dependencyOrder(candidates)
    resources?.finish()
    return ordered
  } catch (error) {
    resources?.finish('read-failed')
    throw error
  }
}

function bootstrapDependencies<T extends { release: ReleaseManifest }>(release: ReleaseManifest, providers: Map<string, T>): T[] {
  return (release.dependencies ?? []).flatMap(dependency => {
    const provider = providers.get(dependency.componentId)
    if (provider) return [provider]
    if (dependency.optional) return []
    throw new Error(`required bootstrap dependency is missing: ${dependency.componentId}`)
  })
}

export function requiredBootstrapCandidates<T extends { release: ReleaseManifest }>(available: T[]): T[] {
  const providers = new Map(available.map(item => [item.release.componentId, item]))
  const selected = new Set<string>()
  const visit = (id: string) => {
    if (selected.has(id)) return
    const candidate = providers.get(id)
    if (!candidate) throw new Error(`required bootstrap dependency is missing: ${id}`)
    selected.add(id)
    for (const provider of bootstrapDependencies(candidate.release, providers)) visit(provider.release.componentId)
  }
  for (const candidate of available) if ((bootstrapComponentIds as readonly string[]).includes(candidate.release.componentId)) visit(candidate.release.componentId)
  return available.filter(candidate => selected.has(candidate.release.componentId))
}

function checkArtifact(artifact: Partial<ServerArtifact>, release: ReleaseManifest) {
  const name = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
  if (artifact.componentId !== release.componentId || artifact.version !== release.version || artifact.hostApi !== release.hostApi || !['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(artifact.hostApi ?? '')
    || typeof artifact.featureId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(artifact.featureId)
    || !artifact.entry || !artifact.contract || !name.test(artifact.entry) || !name.test(artifact.contract)
    || !artifact.files || typeof artifact.files !== 'object' || Array.isArray(artifact.files)
    || !Object.hasOwn(artifact.files, artifact.entry) || !Object.hasOwn(artifact.files, artifact.contract)
    || Object.entries(artifact.files).some(([key, value]) => !name.test(key) || typeof value !== 'string')) throw new Error('invalid bootstrap server artifact')
  checkPluginReleaseMetadata(artifact, release)
}

function dependencyOrder<T extends { release: ReleaseManifest }>(candidates: T[]): T[] {
  validateReleaseSet(candidates.map(candidate => candidate.release))
  const providers = new Map(candidates.map(item => [item.release.componentId, item]))
  const ordered: T[] = [], selected = new Set<string>()
  const visit = (candidate: T) => {
    if (selected.has(candidate.release.componentId)) return
    for (const provider of bootstrapDependencies(candidate.release, providers)) visit(provider)
    selected.add(candidate.release.componentId); ordered.push(candidate)
  }
  for (const candidate of candidates) visit(candidate)
  return ordered
}

export async function prepareBootstrapCandidates(payload: string, dataDir: string, environmentPlugins: EnvironmentPlugins, policy?: BootstrapReleasePolicy, observe?: ObserveService) {
  assertEnvironmentComponentsAllowed([], environmentPlugins)
  let candidates = await readBootstrapCandidates(payload, observe)
  const bundledIdentities = new Set(candidates.map(item => `${item.release.componentId}/${item.release.version}/${item.release.sha256}`))
  const directory = join(dataDir, 'server-components'), file = join(directory, 'active.json')
  let inventory: Array<{ componentId: string; version?: string; previousVersion?: string; operation?: unknown }> = []
  try { inventory = JSON.parse(await readFile(file, 'utf8')) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const seen = new Set<string>(), targets = new Set<string>(candidates.map(item => item.release.componentId))
  if (!Array.isArray(inventory) || inventory.some(item => {
    if (!item || typeof item.componentId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(item.componentId) || seen.has(item.componentId)) return true
    seen.add(item.componentId); return false
  })) throw new Error('invalid server inventory replacement identity')
  {
    assertEnvironmentComponentsAllowed(inventory.filter(item => item.version !== undefined).map(item => item.componentId), environmentPlugins)
    candidates = requiredBootstrapCandidates(candidates)
    assertEnvironmentComponentsAllowed(candidates.map(item => item.release.componentId), environmentPlugins)
    targets.clear(); for (const candidate of candidates) targets.add(candidate.release.componentId)
  }
  const retained = inventory.filter(item => !targets.has(item.componentId))
  const extra = await Promise.all(retained.filter(item => item.version !== undefined).map(async item => {
    if (typeof item.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(item.version)) throw new Error('invalid retained server version')
    const host = join(directory, item.componentId, item.version, '.host')
    const release = JSON.parse(await readFile(join(host, 'release.json'), 'utf8')) as ReleaseManifest
    const bytes = await readFile(join(host, 'artifact.json'))
    if (release.componentId !== item.componentId || release.version !== item.version || release.sha256 !== sha256(bytes)) throw new Error('invalid retained server release')
    checkArtifact(JSON.parse(bytes.toString()), release)
    return { release }
  }))
  if (policy) {
    for (const { release } of candidates) policy.admit(release)
    const pending = extra.map(item => item.release.componentId)
    for (let index = 0; index < pending.length; index++) {
      const id = pending[index]!
      if (targets.has(id)) continue
      if (retained.some(item => item.componentId === id && item.version === undefined)) throw new Error(`promoted dependency is disabled: ${id}`)
      const { release, bytes } = await policy.resolve(id)
      if (release.componentId !== id || release.type !== 'feature' || release.publisher !== 'icode-teams-official'
        || release.size !== bytes.length || release.sha256 !== sha256(bytes)) throw new Error('promoted server release identity or integrity mismatch')
      policy.admit(release)
      const artifact = JSON.parse(bytes.toString('utf8')) as ServerArtifact
      checkArtifact(artifact, release)
      candidates.push({ release, bytes, artifact }); targets.add(id)
      for (const dependency of release.dependencies ?? []) if (!targets.has(dependency.componentId) && !pending.includes(dependency.componentId)) pending.push(dependency.componentId)
    }
  }
  const ordered = dependencyOrder([...candidates, ...extra.filter(item => !targets.has(item.release.componentId))])
  assertEnvironmentComponentsAllowed(ordered.map(item => item.release.componentId), environmentPlugins)
  for (const { release, bytes, artifact } of candidates) {
    const output = join(directory, release.componentId, release.version)
    try { if (!(await readFile(join(output, '.host/artifact.json'))).equals(bytes)) throw new Error('server release version already contains different bytes') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    await mkdir(join(output, '.host'), { recursive: true })
    await Promise.all([writeFile(join(output, '.host/release.json'), JSON.stringify(release)), writeFile(join(output, '.host/artifact.json'), bytes),
      ...Object.entries(artifact.files).map(([name, source]) => writeFile(join(output, name), source))])
    if (policy && !bundledIdentities.has(`${release.componentId}/${release.version}/${release.sha256}`)) {
      await policy.prepareTools(release, output, dataDir)
      continue
    }
    const platform = hostToolPlatform()
    for (const tool of release.tools ?? []) {
      const entry = tool.platforms[platform]
      if (!entry) throw new Error(`initialization tool platform is missing: ${tool.name}/${platform}`)
      const bytes = await readFile(join(payload, 'bootstrap', 'tools', release.componentId, entry.tarball))
      if (sha256(bytes) !== entry.sha256) throw new Error('initialization tool checksum mismatch')
      await installToolBlob(dataDir, { name: tool.name, version: tool.version, platform, sha256: entry.sha256 }, bytes)
    }
    await installDeclaredTools(dataDir, output, release.tools ?? [], { componentId: release.componentId, componentVersion: release.version })
  }
  const active = ordered.map(({ release }) => {
    const previous = retained.find(item => item.componentId === release.componentId)
    if (!targets.has(release.componentId) || previous?.version === release.version) return previous!
    return { componentId: release.componentId, version: release.version, ...(previous?.version ? { previousVersion: previous.version } : {}) }
  })
  const pendingFile = `${file}.pending`
  await writeFile(pendingFile, JSON.stringify([...active, ...retained.filter(item => item.version === undefined)]), { mode: 0o600, flush: true })
  await rename(pendingFile, file)
}

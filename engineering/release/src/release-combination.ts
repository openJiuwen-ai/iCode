// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CombinationMember, ReleaseCombination } from '../contracts/release-combination.js'
import { isDeepStrictEqual } from 'node:util'
import type { ReleaseManifest, ReleaseSource } from '../contracts/releases.js'
import { sha256 } from './releases.js'
import { compareReleaseVersions } from '../contracts/release-versions.js'
import { hasValidClientRuntimePlatforms } from '../contracts/client-install.js'
import { clientPlatformIds } from '../contracts/client-platform.js'
import { productMember } from '../contracts/product-release.js'
import { checkedCatalogDependencyDeclarations } from '../../../framework/shared/plugin-validation/declarations.js'
import { dependencySatisfied } from '../../../framework/shared/dependencies/dependencies.js'
import { releaseHost } from '../contracts/release-dependencies.js'
import { checkedNpmArtifactRef, checkedNpmRegistry } from './npm-artifact-ref.js'

export function releaseSnapshotBytes(release: ReleaseManifest): Buffer {
  const { npmArtifact: _, ...snapshot } = release
  return Buffer.from(JSON.stringify(snapshot))
}

export function releaseMetadataSha256(release: ReleaseManifest): string {
  return sha256(Buffer.from(JSON.stringify(release, null, 2)))
}

export function assertFrozenReleaseMember(release: ReleaseManifest, proof: CombinationMember, metadataSha256 = releaseMetadataSha256(release)): void {
  const expected: CombinationMember = { componentId: release.componentId, version: release.version, sha256: release.sha256, metadataSha256,
    source: release.source!, builtAt: release.builtAt!, hostApi: release.hostApi!, dependencies: release.dependencies ?? [],
    ...(release.npmArtifact ? { npmArtifact: release.npmArtifact } : {}) }
  const { publicationBatch: _batch, ...actual } = proof
  if (!isDeepStrictEqual(actual, expected)) throw new Error(`reused component differs from frozen plan: ${release.componentId}`)
}

const digest = /^[a-f0-9]{64}$/
const commit = /^[a-f0-9]{40}$/
const component = /^[a-z0-9][a-z0-9-]{0,127}$/

export function combinationId(value: Omit<ReleaseCombination, 'id'>): string {
  return sha256(Buffer.from(JSON.stringify(value)))
}

function checkLegacyLocks({ npmLocks, members }: ReleaseCombination) {
  if (npmLocks === undefined) return
  const hosts = new Set(members.map(member => releaseHost(member.hostApi)).filter(host => host === 'core' || host === 'service'))
  if (!Array.isArray(npmLocks) || npmLocks.length !== hosts.size) throw new Error('invalid historical host lock set')
  for (const lock of npmLocks) {
    if (!lock || lock.schemaVersion !== 1 || lock.pnpmVersion !== '11.19.0' || !hosts.delete(lock.host)
      || typeof lock.lockfile !== 'string' || !lock.lockfile || lock.lockfile.length > 16 * 1024 * 1024
      || sha256(Buffer.from(lock.lockfile)) !== lock.sha256 || !Array.isArray(lock.roots)) throw new Error('invalid historical host lock')
    const expected = members.filter(member => releaseHost(member.hostApi) === lock.host).map(member => member.npmArtifact)
    if (expected.length !== lock.roots.length || new Set(lock.roots.map(ref => ref.name)).size !== expected.length
      || lock.roots.some(ref => !expected.some(candidate => isDeepStrictEqual(candidate, ref)))) throw new Error('historical host roots differ from frozen members')
    const registry = checkedNpmRegistry(lock.roots[0]!.registry)
    for (const ref of lock.roots) checkedNpmArtifactRef(ref, registry)
  }
}

export function checkedReleaseCombination(value: unknown): ReleaseCombination {
  const combination = value as ReleaseCombination
  if (!combination || ![1, 2].includes(combination.schemaVersion) || !digest.test(combination.id)
    || (combination.schemaVersion === 1 ? !['test', 'prod'].includes(combination.channel!) : Object.hasOwn(combination, 'channel'))
    || typeof combination.source?.ref !== 'string' || !combination.source.ref || !commit.test(combination.source.commit)
    || combination.baselineId !== undefined && !digest.test(combination.baselineId)
    || combination.version !== undefined && typeof combination.version !== 'string'
    || typeof combination.scope !== 'string' || !combination.scope || !digest.test(combination.operationKey)
    || typeof combination.projectDefault !== 'boolean' || !Number.isFinite(Date.parse(combination.createdAt))
    || !Array.isArray(combination.members) || !combination.members.length
    || new Set(combination.members.map(member => member.componentId)).size !== combination.members.length
    || !Array.isArray(combination.runtimes) || combination.runtimes.length !== 0 && !hasValidClientRuntimePlatforms(combination.runtimes.map(runtime => String(runtime?.platform ?? '')))) throw new Error('invalid release combination')
  for (const runtime of combination.runtimes) {
    if (runtime.componentId !== 'chrys-engine' || !digest.test(runtime.sha256) || !Number.isSafeInteger(runtime.size) || runtime.size <= 0
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(runtime.fileName)) throw new Error('invalid combination runtime')
    compareReleaseVersions(runtime.version, runtime.version)
    if (combination.channel === 'prod' && runtime.version.includes('-')) throw new Error('prod combination contains a test runtime')
  }
  if (combination.version !== undefined) {
    compareReleaseVersions(combination.version, combination.version)
    if (combination.schemaVersion === 1 && (combination.channel === 'test') !== combination.version.includes('-')) throw new Error('combination version and channel conflict')
  }
  if (combination.product !== undefined) {
    const product = combination.product
    if (combination.schemaVersion !== 2 || !['client', 'server'].includes(product.role) || !combination.version
      || combination.scope !== `${product.role}-product` || combination.projectDefault
      || Object.keys(product).some(key => !['requiredComponentIds', 'role', 'materials', 'assemblyInputSha256'].includes(key))
      || product.assemblyInputSha256 !== undefined && !digest.test(product.assemblyInputSha256)
      || product.materials !== undefined && (!Array.isArray(product.materials) || product.materials.some(member => !(product.role === 'client' ? ['platform', 'bootstrap'] : ['server-runtime', 'server-install', 'server-deployment', 'control-cli']).includes(member.componentId) || !digest.test(member.sha256)))
      || !Array.isArray(product.requiredComponentIds) || !product.requiredComponentIds.length
      || JSON.stringify([...product.requiredComponentIds].sort()) !== JSON.stringify((product.role === 'client' ? [...clientPlatformIds] : ['control-host', 'business-host']).sort())
      || new Set(product.requiredComponentIds).size !== product.requiredComponentIds.length
      || product.requiredComponentIds.some(id => !combination.members.some(member => member.componentId === id))) throw new Error('invalid product release baseline')
    if (product.materials && new Set(product.materials.map(member => member.componentId)).size !== product.materials.length) throw new Error('duplicate application installation material')
    if (!combination.version.includes('-') && [...combination.members, ...(product.materials ?? [])].some(member => member.version.includes('-'))) throw new Error('stable product cannot contain test materials')
    if (combination.members.some(member => !productMember(product.role, member))) throw new Error('product contains a component owned by another end')
  }
  for (const member of [...combination.members, ...(combination.product?.materials ?? [])]) {
    if (!member || !component.test(member.componentId) || !digest.test(member.sha256)
      || !digest.test(member.metadataSha256) || typeof member.source?.ref !== 'string' || !member.source.ref
      || !commit.test(member.source.commit) || !Number.isFinite(Date.parse(member.builtAt)) || typeof member.hostApi !== 'string' || !member.hostApi
      || member.publicationBatch !== undefined && !digest.test(member.publicationBatch)
      || !Array.isArray(member.dependencies) || new Set(member.dependencies.map(dep => dep.componentId)).size !== member.dependencies.length) throw new Error(`invalid combination member: ${member?.componentId}`)
    compareReleaseVersions(member.version, member.version)
    if (combination.channel === 'prod' && member.version.includes('-')) throw new Error(`prod combination contains a test release: ${member.componentId}`)
    for (const dependency of checkedCatalogDependencyDeclarations(member.dependencies, member.componentId)) {
      if (!dependency || !component.test(dependency.componentId) || !['core', 'service', 'resource', undefined].includes(dependency.host)) throw new Error('invalid combination dependency')
      const target = [...combination.members, ...(combination.product?.materials ?? [])].find(item => item.componentId === dependency.componentId)
      if (!target && combination.product?.role === 'client' && dependency.host === 'service') continue
      if (!target && dependency.optional) continue
      if (!target || !dependencySatisfied(target.version, dependency.range)) throw new Error(`combination dependency missing or conflicting: ${dependency.componentId}@${dependency.range}`)
      const requiredHost = dependency.host ?? releaseHost(member.hostApi)
      if (requiredHost && requiredHost !== releaseHost(target.hostApi)) throw new Error(`combination dependency host mismatch: ${dependency.componentId}`)
    }
  }
  const visited = new Set<string>(), visiting = new Set<string>()
  const visit = (id: string) => {
    if (visiting.has(id)) throw new Error(`combination dependency cycle: ${id}`)
    if (visited.has(id)) return
    visiting.add(id)
    const member = combination.members.find(item => item.componentId === id)!
    for (const dependency of member.dependencies) if (combination.members.some(item => item.componentId === dependency.componentId)) visit(dependency.componentId)
    visiting.delete(id); visited.add(id)
  }
  for (const member of combination.members) visit(member.componentId)
  checkLegacyLocks(combination)
  const { id, ...content } = combination
  if (combinationId(content) !== id) throw new Error('release combination identity mismatch')
  return combination
}

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { publicationRepository } from '../registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { checkedPublicationEvidenceRef } from '../registry/plugins/verdaccio-teams-publish-guard/publication-evidence-ref.cjs'
import { assertCurrentMainCandidateContract } from '../registry/plugins/verdaccio-teams-publish-guard/current-main-candidate.cjs'
export { hasCurrentMainCandidateContract } from '../registry/plugins/verdaccio-teams-publish-guard/current-main-candidate.cjs'
import { assertServerInstallationSet, assertServerRuntimeSet } from './server-runtime.js'
import { assertServerDeploymentRelease } from './server-deployment.js'
import { checkedReleaseCombination, assertFrozenReleaseMember } from './release-combination.js'
import { isDeepStrictEqual } from 'node:util'
import type { MainCandidate } from '../contracts/main-candidate.js'
import type { ReleaseManifest } from '../contracts/releases.js'
import { sha256 } from './releases.js'
import { checkedNpmArtifactRef } from './npm-artifacts.js'
import { checkedFrozenRelease } from './release-format.js'
import { validateReleaseSet } from '../validation/release-set.js'
import { checkedPluginRetirements } from './plugin-retirement.js'

const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const commit = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
function fields(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw new Error('invalid main candidate fields')
}
export function mainCandidateId(value: Omit<MainCandidate, 'id'>): string {
  return sha256(Buffer.from(JSON.stringify(value)))
}
export function hasStableMainVersions(candidate: MainCandidate): boolean {
  const stable = (version: unknown) => typeof version === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
  return stable(candidate.combination.version) && candidate.combination.members.every(member => stable(member.version))
}
export function assertStableMainVersions(candidate: MainCandidate): void {
  if (!hasStableMainVersions(candidate)) throw new Error('main candidate requires a stable release version and stable member versions')
}
export function checkedMainCandidate(value: unknown): MainCandidate {
  fields(value, ['schemaVersion', 'id', 'sourceCommit', 'repository', 'createdAt', 'publication', 'checks', 'catalog', 'combination', 'components', 'retirements', 'versionSelection', 'evidence'])
  const c = value as unknown as MainCandidate
  fields(c.checks, ['runId', 'attempt', 'workflowSha'])
  fields(c.publication, ['runId', 'attempt', 'workflowSha', 'receiptSha256', 'planSha256'])
  fields(c.catalog, ['revision', 'reference'])
  if (c.schemaVersion !== 1 || !digest(c.id) || !commit(c.sourceCommit) || c.repository !== publicationRepository
    || !Number.isFinite(Date.parse(c.createdAt)) || !Number.isSafeInteger(c.publication.runId) || c.publication.runId <= 0
    || !Number.isSafeInteger(c.publication.attempt) || c.publication.attempt <= 0 || !commit(c.publication.workflowSha)
    || !Number.isSafeInteger(c.checks.runId) || c.checks.runId <= 0 || !Number.isSafeInteger(c.checks.attempt) || c.checks.attempt <= 0 || c.checks.workflowSha !== c.sourceCommit
    || !digest(c.publication.receiptSha256) || !digest(c.publication.planSha256) || !digest(c.catalog.revision)
    || !Array.isArray(c.components) || !c.components.length) throw new Error('invalid main candidate identity')
  checkedNpmArtifactRef(c.catalog.reference)
  if (c.evidence !== undefined) {
    checkedPublicationEvidenceRef(c.evidence, c.catalog.reference.registry)
    checkedNpmArtifactRef(c.evidence.reference, c.catalog.reference.registry)
  }
  if (c.versionSelection !== undefined) {
    fields(c.versionSelection, ['policy', 'components'])
    if (c.versionSelection.policy !== 'declared-versions-v1' || !c.versionSelection.components || typeof c.versionSelection.components !== 'object' || Array.isArray(c.versionSelection.components)) throw new Error('invalid main version selection')
    const expected = c.components.filter(item => item.release?.componentId !== 'server-install').map(item => item.release.componentId).sort()
    if (!isDeepStrictEqual(Object.keys(c.versionSelection.components).sort(), expected)) throw new Error('main version selection membership differs')
    for (const item of c.components.filter(item => item.release.componentId !== 'server-install')) if (c.versionSelection.components[item.release.componentId] !== item.release.version) throw new Error('main declared version differs from selected release')
  }
  const runtime = c.components.find(item => item.release.componentId === 'server-runtime')?.release
  if (runtime && (runtime.type !== 'infrastructure' || runtime.hostApi !== 'server-runtime-v1')) throw new Error('invalid infrastructure runtime release')
  const ids = new Set<string>()
  for (const item of c.components) {
    fields(item, ['release', 'status', 'inputs'])
    fields(item.inputs, ['target', 'original', 'rulesSha256'])
    const r = item.release
    if (!r || !/^[a-z][a-z0-9-]{0,127}$/.test(r.componentId) || ids.has(r.componentId) || !digest(r.sha256)
      || !commit(r.source?.commit) || !r.source?.ref || !r.npmArtifact || !['published', 'reused'].includes(item.status)
      || !digest(item.inputs.target) || !digest(item.inputs.original) || (['server-runtime', 'server-deployment'].includes(item.release.componentId) || item.status === 'published' || !c.versionSelection) && item.inputs.original !== item.inputs.target || !digest(item.inputs.rulesSha256)
      || item.status === 'published' && r.source.commit !== c.sourceCommit) throw new Error('unproved main candidate member')
    if (r.serverInstallation && r.serverInstallation.materialsSha256 !== item.inputs.original) throw new Error('unproved server installation material inputs')
    checkedNpmArtifactRef(r.npmArtifact, c.catalog.reference.registry)
    checkedFrozenRelease(r)
    ids.add(r.componentId)
  }
  if (c.retirements !== undefined) checkedPluginRetirements(c.retirements, ids)
  const combination = checkedReleaseCombination(c.combination)
  const members = combination.members.filter(member => !['platform', 'bootstrap'].includes(member.componentId))
  if (members.length !== c.components.length) throw new Error('candidate combination membership differs')
  for (const item of c.components) {
    const proof = members.find(member => member.componentId === item.release.componentId)
    if (!proof) throw new Error('candidate component has no publication proof')
    assertFrozenReleaseMember(item.release, proof)
  }
  validateReleaseSet(c.components.map(item => item.release))
  const materials = c.components.find(item => item.release.componentId === 'server-deployment')?.release
  if (materials) assertServerDeploymentRelease(materials)
  if (combination.scope === 'catalog') {
    if (!c.versionSelection || members.length !== combination.members.length || ids.has('server-install')) throw new Error('catalog candidate requires declared source components without installation products')
    assertServerRuntimeSet(c.components.map(item => item.release))
  } else if (runtime || c.components.some(item => item.release.serverInstallation)) assertServerInstallationSet(c.components.map(item => item.release))
  const { id, ...body } = c
  if (mainCandidateId(body) !== id) throw new Error('main candidate digest mismatch')
  return c
}

export function assertCurrentMainCandidate(candidate: MainCandidate): void {
  checkedMainCandidate(candidate)
  assertStableMainVersions(candidate)
  assertCurrentMainCandidateContract(candidate)
}

export function assertCandidateRelease(candidate: MainCandidate, release: ReleaseManifest): void {
  const selected = release && candidate.components.find(item => item.release.componentId === release.componentId)?.release
  if (!selected) throw new Error(`release is outside main candidate ${candidate.id}: ${release?.componentId ?? 'missing'}@${release?.version ?? 'missing'}`)
  if (!isDeepStrictEqual(selected, release)) throw new Error(`release is outside main candidate ${candidate.id}: ${release.componentId}@${release.version}`)
}

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict'

const { isDeepStrictEqual } = require('node:util')
const { createHash } = require('node:crypto')
const { checkedPublicationEvidenceRef } = require('./publication-evidence-ref.cjs')
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const hash = value => createHash('sha256').update(value).digest('hex')

exports.hasCurrentMainCandidateContract = candidate => ['all', 'catalog'].includes(candidate.combination?.scope)
  && !!candidate.versionSelection && !!candidate.evidence && candidate.components?.some(item => item.release?.componentId === 'server-deployment') === true

exports.assertCurrentMainCandidateContract = candidate => {
  if (!['all', 'catalog'].includes(candidate.combination?.scope)) throw new Error('current main candidate requires a complete all or catalog publication')
  if (!Array.isArray(candidate.components)) throw new Error('current main candidate requires complete publication members')
  const releases = candidate.components.map(item => item.release), selected = id => releases.find(item => item?.componentId === id)
  const runtime = selected('server-runtime'), materials = selected('server-deployment')
  if (!runtime) throw new Error('complete catalog requires an independent server runtime')
  if (runtime.type !== 'infrastructure' || runtime.hostApi !== 'server-runtime-v1' || runtime.artifact !== 'server-runtime.zip'
    || !/^[a-f0-9]{40}$/.test(runtime.source?.commit ?? '') || !digest(runtime.sha256)) throw new Error('unsupported infrastructure runtime release')
  for (const id of ['control-host', 'business-host']) {
    const host = selected(id)
    if (!host || host.hostApi !== 'server-host-v1' || host.serverRuntime !== 'server-runtime-v1') throw new Error(`incompatible server runtime requirement: ${id}`)
  }
  if (!materials) throw new Error('complete catalog requires independent server deployment materials')
  if (materials.type !== 'infrastructure' || materials.hostApi !== 'server-deployment-v1' || materials.serverRuntime !== 'server-runtime-v1'
    || materials.artifact !== 'server-deployment.zip' || !/^[a-f0-9]{40}$/.test(materials.source?.commit ?? '') || !digest(materials.sha256)) throw new Error('unsupported server deployment release')
  if (!candidate.versionSelection || !candidate.evidence) throw new Error('current main candidate requires declared versions and archived publication evidence; historical candidates are audit-only')
  const versions = candidate.versionSelection
  const declared = releases.filter(item => item.componentId !== 'server-install')
  if (versions.policy !== 'declared-versions-v1' || !record(versions.components)
    || !isDeepStrictEqual(Object.keys(versions.components).sort(), declared.map(item => item.componentId).sort())
    || declared.some(item => versions.components[item.componentId] !== item.version)) throw new Error('main declared version selection differs from publication members')
  if (candidate.combination.scope === 'catalog') {
    if (selected('server-install') || candidate.combination.members.some(item => ['platform', 'bootstrap'].includes(item.componentId))) throw new Error('catalog candidate requires declared source components without installation products')
  } else {
    const install = selected('server-install'), contract = install?.serverInstallation
    if (!contract || install.type !== 'infrastructure' || install.hostApi !== 'server-install-v1' || install.artifact !== 'server-install.zip'
      || contract.runtime?.version !== runtime.version || contract.runtime?.sha256 !== runtime.sha256 || !digest(contract.materialsSha256)
      || !record(contract.components)) throw new Error('server installation/runtime identity mismatch')
    const initialized = releases.filter(item => ['control-host', 'business-host'].includes(item.componentId) || ['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(item.hostApi))
    if (!isDeepStrictEqual(Object.keys(contract.components).sort(), initialized.map(item => item.componentId).sort())
      || initialized.some(item => contract.components[item.componentId] !== item.version)) throw new Error('offline initialization differs from selected server components')
  }
  const members = candidate.combination.members.filter(item => !['platform', 'bootstrap'].includes(item.componentId))
  if (members.length !== releases.length || new Set(releases.map(item => item.componentId)).size !== releases.length) throw new Error('candidate combination membership differs')
  for (const release of releases) {
    const member = members.find(item => item.componentId === release.componentId)
    const { publicationBatch: _batch, ...actual } = member ?? {}
    const expected = { componentId: release.componentId, version: release.version, sha256: release.sha256, metadataSha256: hash(JSON.stringify(release, null, 2)),
      source: release.source, builtAt: release.builtAt, hostApi: release.hostApi, dependencies: release.dependencies ?? [], ...(release.npmArtifact ? { npmArtifact: release.npmArtifact } : {}) }
    if (!isDeepStrictEqual(actual, expected)) throw new Error('candidate publication member differs')
  }
  const { id, ...body } = candidate
  if (id !== hash(JSON.stringify(body))) throw new Error('main candidate digest mismatch')
  checkedPublicationEvidenceRef(candidate.evidence, candidate.catalog?.reference?.registry)
}

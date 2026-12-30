// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertServerRuntimeSet } from './server-runtime.js'
import { assertServerDeploymentRelease } from './server-deployment.js'
import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import type { ReleaseManifest } from '../contracts/releases.js'
import type { ReleaseCatalogSnapshot } from '../contracts/catalog.js'
import { checkedCatalog } from './npm-release-catalog.js'
import { releaseComponentIds, derivedReleaseComponentIds } from './release-request.js'
import { latestComponentReleases, releaseHost } from '../contracts/release-dependencies.js'
import { compareReleaseVersions } from '../contracts/release-versions.js'

const infrastructure = new Set(['server-install', 'server-runtime', 'server-deployment', 'control-cli'])
export const isServerDeploymentRelease = (release: ReleaseManifest) => infrastructure.has(release.componentId)
  || release.hostApi === 'server-host-v1' || releaseHost(release.hostApi) === 'service'

export function serverInstallationReleases(releases: ReleaseManifest[], purpose?: string) {
  return purpose === 'dev' || purpose === 'prod' ? releases.filter(item => item.npmArtifact !== undefined) : releases
}

export function isSignedFeedPluginRelease(release: ReleaseManifest) {
  const { businessScope, source, hostApi, publisher } = release
  if (release.npmArtifact !== undefined || release.type !== 'feature' || release.sourceKind !== 'teams'
    || !businessScope?.id || [release.componentId, businessScope.id].some(id => releaseComponentIds.includes(id) || derivedReleaseComponentIds.includes(id))
    || !source || source.ref !== businessScope.owner || !/^[a-z0-9-]+\/[a-z0-9._-]+$/i.test(source.ref)
    || !publisher || !/^@teams-private-[a-z0-9][a-z0-9-]{0,63}\/plugins$/.test(publisher)
    || !/^[a-z][a-z0-9-]{0,127}$/.test(release.componentId) || !/^[a-z][a-z0-9-]{0,127}$/.test(businessScope.id)
    || !(businessScope.role === 'client' && /^[2-6]$/.test(hostApi) || businessScope.role === 'server' && releaseHost(hostApi) === 'service')
    || !/^[a-f0-9]{64}$/.test(release.sha256) || release.artifact !== 'artifact.json') return false
  compareReleaseVersions(release.version, release.version)
  return true
}

export function checkedServerReleases(value: unknown, allowFeeds = false): ReleaseManifest[] {
  if (!Array.isArray(value) || !value.length || value.some(item => !item || typeof item.componentId !== 'string')
    || new Set(value.map(item => item.componentId)).size !== value.length) throw new Error('unique archived server releases required')
  const releases = value as ReleaseManifest[]
  const npm = allowFeeds ? releases.filter(item => !isSignedFeedPluginRelease(item)) : releases
  const snapshot: ReleaseCatalogSnapshot = { schemaVersion: 2, revision: '0'.repeat(64), releases: Object.fromEntries(npm.map(item => [item.componentId, { [item.version]: item }])), platform: {}, bootstrap: {}, features: {}, combinations: {} }
  checkedCatalog(snapshot)
  for (const release of releases) {
    if (!(isServerDeploymentRelease(release) || ['core', 'resource'].includes(releaseHost(release.hostApi) ?? '')) || !release.source || !/^[a-f0-9]{40}$/.test(release.source.commit)
      || !Number.isSafeInteger(release.size) || release.size! <= 0) throw new Error(`invalid archived server release: ${release.componentId}`)
  }
  for (const id of ['control-host', 'business-host', 'control-cli', 'server-runtime']) if (!releases.some(item => item.componentId === id)) throw new Error(`required server release missing: ${id}`)
  assertServerRuntimeSet(releases)
  const materials = releases.find(item => item.componentId === 'server-deployment')
  if (materials) assertServerDeploymentRelease(materials)
  const installation = releases.find(item => item.componentId === 'server-install')
  const runtime = releases.find(item => item.componentId === 'server-runtime')!
  if (installation && (!installation.serverInstallation || installation.serverInstallation.runtime.version !== runtime.version || installation.serverInstallation.runtime.sha256 !== runtime.sha256)) throw new Error('archived initialization runtime differs from the selected runtime')
  if (!releases.some(item => ['server-deployment', 'server-install'].includes(item.componentId))) throw new Error('server deployment materials or bootstrap required')
  return releases
}

export function serverReleaseSelectionId(releases: ReleaseManifest[]) {
  return createHash('sha256').update(JSON.stringify(checkedServerReleases(releases, true))).digest('hex')
}

export function selectServerReleases(catalog: ReleaseCatalogSnapshot, input: { purpose: 'dev' | 'main'; componentIds: string[]; versions?: Record<string, string> }) {
  const ids = [...new Set(['control-host', 'business-host', 'control-cli', 'server-runtime', ...input.componentIds])].sort()
  const available = Object.values(catalog.releases).flatMap(versions => Object.values(versions)) as ReleaseManifest[]
  const eligible = available.filter(release => (isServerDeploymentRelease(release) || ['core', 'resource'].includes(releaseHost(release.hostApi) ?? '')) && (input.purpose !== 'main' || !release.version.includes('-')))
  const latest = latestComponentReleases(eligible, compareReleaseVersions)
  const selected = ids.map(componentId => {
    const version = input.versions?.[componentId]
    if (input.versions && !version) throw new Error(`explicit server version missing: ${componentId}`)
    const release = version ? eligible.find(item => item.componentId === componentId && item.version === version) : latest.find(item => item.componentId === componentId)
    if (!release || catalog.withdrawn?.some(item => item.componentId === componentId && item.version === release.version && item.channel === 'test')) throw new Error(`archived server release missing or withdrawn: ${componentId}`)
    return structuredClone(release)
  })
  return checkedServerReleases(selected)
}

export function assertArchivedServerReleases(selected: ReleaseManifest[], catalog: ReleaseCatalogSnapshot, allowFeeds = false) {
  checkedServerReleases(selected, allowFeeds)
  for (const release of selected) {
    const feedRelease = allowFeeds && isSignedFeedPluginRelease(release)
    if (!isDeepStrictEqual(release, catalog.releases[release.componentId]?.[release.version])
      || !feedRelease && catalog.productionConfirmation && catalog.productionConfirmation.versions[release.componentId] !== release.version
      || feedRelease && catalog.productionConfirmation && release.version.includes('-')
      || catalog.withdrawn?.some(item => (item.channel === 'test' || Boolean(catalog.productionConfirmation)) && item.componentId === release.componentId && item.version === release.version)) throw new Error(`archived server release changed, missing or withdrawn: ${release.componentId}`)
  }
}

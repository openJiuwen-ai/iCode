// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync, spawnSync } from 'node:child_process'
import { isPublicationSource } from './component-source-selection.js'
import type { ReleaseCatalogSnapshot } from './contracts/catalog.js'
import type { ReleaseManifest } from './contracts/releases.js'
import { sourceInputs } from './incremental-plan.js'

export const SHARED_CONTRACT_HOST_IDS = ['control-host', 'business-host', 'client-core', 'client-installer'] as const

export const SHARED_RELEASE_CONTRACT_PATHS = [
  'framework/shared/plugin-validation/',
  'framework/shared/plugin-contracts/',
  'engineering/release/contracts/',
  'engineering/release/src/npm-artifact-export.ts',
  'engineering/release/src/npm-artifacts.ts',
  'engineering/release/src/release-combination.ts',
  'engineering/release/src/release-format.ts',
  'engineering/release/src/npm-release-catalog.ts',
] as const

export function isSharedReleaseContractPath(path: string): boolean {
  if (!isPublicationSource(path)) return false
  return SHARED_RELEASE_CONTRACT_PATHS.some(entry => entry.endsWith('/') ? path.startsWith(entry) : path === entry)
}

export function changedSharedContractPaths(paths: readonly string[]): string[] {
  return [...new Set(paths.filter(isSharedReleaseContractPath))].sort()
}

type ReadInputs = typeof sourceInputs

export async function assertSharedContractHostsSelected(input: {
  sourceCommit: string
  selected: readonly string[]
  candidateHostIds?: readonly string[]
  unownedSources: readonly string[]
  ambiguousSources?: readonly string[]
  readInputs?: ReadInputs
  inputAnalysis?: { cacheDirectory?: string; onMetrics?: (text: string) => void }
}): Promise<void> {
  const changed = changedSharedContractPaths([...input.unownedSources, ...(input.ambiguousSources ?? [])])
  if (!changed.length) return
  const selectedSet = new Set(input.selected)
  const hosts = (input.candidateHostIds ?? SHARED_CONTRACT_HOST_IDS).filter(id => !selectedSet.has(id))
  if (!hosts.length) return
  const readInputs = input.readInputs ?? sourceInputs
  const inputs = await readInputs(input.sourceCommit, hosts, false, { ...input.inputAnalysis, prewarmAll: false })
  const changedSet = new Set(changed)
  const missing = hosts.filter(hostId => inputs[hostId]?.files.some(file => changedSet.has(file)))
  if (!missing.length) return
  const suggestedScope = [...new Set([...input.selected, ...missing])].sort().join(',')
  throw new Error(
    `release action required: shared contract changes (${changed.join(', ')}) affect runtime host(s) not included in this batch (${missing.join(', ')}); include them via --scope ${suggestedScope}`,
  )
}

function defaultGitDiffPaths(fromCommit: string, toCommit: string): string[] {
  const isCommit = (commit: string) => {
    const result = spawnSync('git', ['cat-file', '-t', commit], { encoding: 'utf8', timeout: 30_000 })
    if (result.error) throw result.error
    return result.status === 0 && result.stdout.trim() === 'commit'
  }
  for (const commit of [fromCommit, toCommit]) {
    if (!isCommit(commit) && process.env.ICODE_FETCH_RELEASE_SOURCE === '1') {
      execFileSync('git', ['fetch', '--no-tags', '--no-write-fetch-head', 'origin', commit], { encoding: 'utf8', timeout: 120_000 })
    }
    if (!isCommit(commit)) throw new Error(`shared contract guard requires source commit: ${commit}`)
  }
  const output = execFileSync(
    'git',
    ['diff', '--name-only', '--no-renames', '-z', fromCommit, toCommit, '--', ...SHARED_RELEASE_CONTRACT_PATHS],
    { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
  )
  return output.split('\0').filter(Boolean)
}

export async function assertReusedHostsMatchSharedContracts(input: {
  sourceCommit: string
  rebuiltIds: ReadonlySet<string>
  versions: Record<string, string>
  catalog: ReleaseCatalogSnapshot
  diffPaths?: (fromCommit: string, toCommit: string) => string[]
  readInputs?: ReadInputs
  inputAnalysis?: { cacheDirectory?: string; onMetrics?: (text: string) => void }
}): Promise<void> {
  const reusedHosts: Array<{ hostId: string; version: string; commit: string; changed: string[] }> = []
  const diffPaths = input.diffPaths ?? defaultGitDiffPaths
  const diffCache = new Map<string, string[]>()
  for (const hostId of SHARED_CONTRACT_HOST_IDS) {
    if (input.rebuiltIds.has(hostId)) continue
    const version = input.versions[hostId]
    if (!version) continue
    const release = input.catalog.releases[hostId]?.[version] as ReleaseManifest | undefined
    const reusedCommit = release?.source?.commit
    if (!reusedCommit || reusedCommit === input.sourceCommit) continue
    let changed = diffCache.get(reusedCommit)
    if (changed === undefined) {
      changed = changedSharedContractPaths(diffPaths(reusedCommit, input.sourceCommit))
      diffCache.set(reusedCommit, changed)
    }
    if (changed.length) reusedHosts.push({ hostId, version, commit: reusedCommit, changed })
  }
  if (!reusedHosts.length) return
  const readInputs = input.readInputs ?? sourceInputs
  const inputs = await readInputs(input.sourceCommit, reusedHosts.map(item => item.hostId), false, { ...input.inputAnalysis, prewarmAll: false })
  const stale = reusedHosts
    .map(item => {
      const files = new Set(inputs[item.hostId]?.files ?? [])
      const impacting = item.changed.filter(path => files.has(path))
      return { ...item, impacting }
    })
    .filter(item => item.impacting.length > 0)
  if (!stale.length) return
  const details = stale.map(item => `${item.hostId}@${item.version} (${item.commit.slice(0, 12)}: ${item.impacting.join(', ')})`).join('; ')
  const suggestedScope = [...new Set([...input.rebuiltIds, ...stale.map(item => item.hostId)])].sort().join(',')
  throw new Error(
    `release action required: reused host(s) predate shared contract changes at ${input.sourceCommit.slice(0, 12)}: ${details}; include them via --scope ${suggestedScope} or publish main first`,
  )
}

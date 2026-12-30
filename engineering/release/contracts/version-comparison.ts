// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type InstancePurpose = 'dev' | 'main' | 'prod'
import type { ReleaseSource } from './releases.js'

export interface SourceComponentComparison {
  componentId: string
  baseline: { version: string; commit: string; sha256: string }
  inputSha256: string
  baselineInputSha256: string
  status: 'same' | 'changed'
  changedFiles: string[]
}

export interface SourceComparisonSnapshot {
  schemaVersion: 1
  collectedAt: string
  branch: string
  commit: string
  components: SourceComponentComparison[]
  analyzerRulesSha256?: string
  catalogRevision?: string
  repositoryIdentity?: string
}

export interface VersionComparisonOptions {
  sourceFile?: string
  collector?: { url: string; tokenFile: string; branch: string; intervalMs: number }
  otherEnvironment?: { purpose: InstancePurpose; url: string; tokenFile: string }
}

export interface VersionSourceCollectionState {
  status: 'unconfigured' | 'idle' | 'running' | 'succeeded' | 'failed'
  automaticBranch?: string
  intervalMs?: number
  branch?: string
  startedAt?: string
  finishedAt?: string
  message?: string
}

export interface VersionComparisonReadState {
  status: 'ready' | 'unconfigured' | 'error'
  collectedAt: string
  message?: string
}

export interface ComparedRelease {
  version: string
  sha256: string
  source?: ReleaseSource
  builtAt?: string
}

export interface ComparedInstallation {
  componentId: string
  version?: string
  sha256?: string
  commit?: string
  identity: 'artifact-map' | 'version-map' | 'unknown' | 'development' | 'unreported'
  health?: 'healthy' | 'pending' | 'critical' | 'offline'
  message?: string
}

export interface ComparedClient {
  id: string
  hostname: string
  platform: string
  lastSeenAt: string
  health: 'healthy' | 'pending' | 'critical' | 'offline'
  components: ComparedInstallation[]
}

export interface ComparedEnvironment extends VersionComparisonReadState {
  server: VersionComparisonReadState & { components: ComparedInstallation[] }
  clients: VersionComparisonReadState & {
    available: Array<Omit<ComparedClient, 'components'>>
    selected: ComparedClient[]
    missingNodeIds: string[]
  }
}

export interface VersionComparisonSnapshot {
  schemaVersion: 2
  collectedAt: string
  branch: string
  currentEnvironment: 'test' | 'prod'
  currentPurpose: InstancePurpose
  selectedNodeIds: string[]
  catalog: VersionComparisonReadState & { revision?: string }
  source: VersionComparisonReadState & { snapshot?: SourceComparisonSnapshot }
  collection: VersionSourceCollectionState
  components: Array<{
    componentId: string
    name: string
    role: 'client' | 'server' | 'tool'
    latest?: ComparedRelease
    formal?: ComparedRelease
    comparison?: SourceComponentComparison
  }>
  environments: Record<InstancePurpose, ComparedEnvironment>
}

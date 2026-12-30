// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { NpmArtifactRef } from './artifacts.js'
import type { ReleaseCombination } from './release-combination.js'
import type { ReleaseManifest } from './releases.js'
import type { PluginRetirement } from './plugin-retirement.js'

export interface MainCandidate {
  schemaVersion: 1
  id: string
  sourceCommit: string
  versionSelection?: { policy: 'declared-versions-v1'; components: Record<string, string> }
  repository: 'example/teams'
  createdAt: string
  checks: { runId: number; attempt: number; workflowSha: string }
  publication: { runId: number; attempt: number; workflowSha: string; receiptSha256: string; planSha256: string }
  combination: ReleaseCombination
  evidence?: { sha256: string; reference: NpmArtifactRef }
  catalog: { revision: string; reference: NpmArtifactRef }
  retirements?: PluginRetirement[]
  components: Array<{
    release: ReleaseManifest
    status: 'published' | 'reused'
    inputs: { target: string; original: string; rulesSha256: string }
  }>
}

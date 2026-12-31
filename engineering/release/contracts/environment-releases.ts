// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { MainCandidate } from './main-candidate.js'

export type ReleaseEnvironment = 'dev' | 'main' | 'prod'
export interface ActionsEvidenceReference {
  repository: MainCandidate['repository']
  runId: number
  attempt: number
  workflowSha: string
  artifactId: number
  artifactName: string
  sha256: string
}
export interface ReleasePromotion {
  schemaVersion: 1
  candidateId: string
  combinationId: string
  target: 'prod'
  policy: 'main-and-cross-platform-v1'
  mainAcceptance: ActionsEvidenceReference
  releaseAcceptance: ActionsEvidenceReference
  deploymentId: string
  promotedAt: string
  execution: { runId: number; attempt: number; workflowSha: string; actorId: string }
}
export interface EnvironmentReleases {
  main: Record<string, MainCandidate>
  prod: Record<string, ReleasePromotion>
}

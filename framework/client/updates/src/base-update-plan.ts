// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { clientPlatformIds, isClientPlatformId } from '../../../../engineering/release/contracts/client-platform.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { isReleaseVersion } from '../../../../engineering/release/contracts/release-versions.js'
import { checkReleaseUiMetadata, checkUiHostCompatibility } from '../../../../engineering/release/contracts/ui-api.js'
import { checkClientHostContractCompatibility, checkReleaseClientHostContracts } from '../../../../engineering/release/contracts/client-host-contracts.js'
import { checkedArtifactDownloadUrl } from '../../../../engineering/release/src/artifact-archive.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { checkedCatalogDependencyDeclarations } from '../../../shared/plugin-validation/declarations.js'
import { dependencySatisfied } from '../../../shared/dependencies/dependencies.js'

export interface BaseUpdatePlan {
  schemaVersion: 1
  id: string
  nodeId: string
  candidateId: string
  catalogRevision: string
  releases: ReleaseManifest[]
}

export function baseUpdatePlanId(plan: Omit<BaseUpdatePlan, 'id'>): string {
  return sha256(Buffer.from(JSON.stringify({ ...plan, releases: plan.releases.map(({ artifact: _, ...release }) => release) })))
}

export function checkedBaseUpdatePlan(value: unknown, nodeId: string, origin: string): BaseUpdatePlan {
  const plan = value as BaseUpdatePlan
  if (!plan || plan.schemaVersion !== 1 || plan.nodeId !== nodeId || !/^[a-f0-9]{64}$/.test(plan.candidateId)
    || !/^[a-f0-9]{64}$/.test(plan.catalogRevision) || !Array.isArray(plan.releases)
    || plan.releases.length !== clientPlatformIds.length
    || clientPlatformIds.some(id => plan.releases.filter(release => release?.componentId === id).length !== 1)) throw new Error('invalid complete base update target')
  for (const release of plan.releases) {
    if (!isClientPlatformId(release.componentId) || !isReleaseVersion(release.version) || release.hostApi !== 'component-v1'
      || !/^[a-f0-9]{64}$/.test(release.sha256) || !Number.isSafeInteger(release.size) || release.size! < 1 || release.size! > 100 * 1024 * 1024
      || checkedArtifactDownloadUrl(release.artifact).origin !== new URL(origin).origin) throw new Error('invalid base update release identity')
    checkReleaseUiMetadata(release)
    checkReleaseClientHostContracts(release)
    for (const dependency of checkedCatalogDependencyDeclarations(release.dependencies, release.componentId)) {
      const provider = plan.releases.find(item => item.componentId === dependency.componentId)
      if (dependency.host === 'service' || !provider || !dependencySatisfied(provider.version, dependency.range)) throw new Error('base update must have a complete local dependency combination')
    }
  }
  checkUiHostCompatibility(plan.releases)
  checkClientHostContractCompatibility(plan.releases)
  const { id, ...body } = plan
  if (id !== baseUpdatePlanId(body)) throw new Error('base update target identity mismatch')
  return structuredClone(plan)
}

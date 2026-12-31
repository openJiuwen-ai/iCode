// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AdminActor } from '../../contracts/identity.js'
import type { ObservationRecordReader, TelemetryRecord } from '../../../observability/telemetry/contracts/evidence.js'
import type { ReleaseChangeSetState } from '../../../operations/applications/deployment/contracts/rollout-state.js'
import type { StoredChangeSet } from '../../../operations/applications/deployment/src/delivery/change-set.js'
import { releaseEvidence } from '../../../observability/diagnostics/src/observability/index.js'
import { json } from '../../../framework/shared/http/http.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'

interface ReleaseEvidenceCapabilities {
  sessionForAdmin(request: IncomingMessage): Promise<AdminActor>
  observation: ObservationRecordReader
  state: { readonly current: { featureRollouts: StoredChangeSet[] } }
  publicFeatureRollout(change: StoredChangeSet, records: readonly TelemetryRecord[]): ReleaseChangeSetState
  observationStorage: { startedAt: string; lastReceivedAt: string | null; lastSavedAt: string | null; restoreFailures: number; saveFailures: number; evidenceGap: boolean; queued: number; dropped: number; duplicates: number }
}

export function createReleaseEvidenceRoutes(capabilities: ReleaseEvidenceCapabilities) {
  const { sessionForAdmin, observation, state, publicFeatureRollout, observationStorage } = capabilities
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'GET' && url.pathname === '/api/release-change-sets') {
      const session = await sessionForAdmin(request)
      const evidence = await observation.readEvidence()
      return json(response, 200, state.current.featureRollouts.filter(item => item.createdBy === session.userId).map(change => publicFeatureRollout(change, evidence.available ? evidence.records : [])))
    }
    const featureDetails = url.pathname.match(/^\/api\/release-change-sets\/([0-9a-f-]+)$/)
    if (request.method === 'GET' && featureDetails) {
      const session = await sessionForAdmin(request)
      const feature = state.current.featureRollouts.find(item => item.id === featureDetails[1] && item.createdBy === session.userId)
      if (!feature) throw new HttpError(404, 'change set not found')
      const operationIds = new Set([feature.id, ...feature.targets.flatMap(target => [target.upgrade.operation.id, ...(target.restore ? [target.restore.operation.id] : [])])])
      const observed = await observation.readEvidence()
      const records = observed.available ? observed.records : []
      const evidence = releaseEvidence({ releaseId: feature.releaseId, createdAt: feature.createdAt, scopeId: feature.scopeId,
        components: feature.components.map(item => ({ release: { componentId: item.release.componentId,
          ...(item.release.businessScope?.id ? { businessScope: { id: item.release.businessScope.id } } : {}) } })),
        targets: feature.targets.map(target => ({ nodeId: target.nodeId, componentId: target.componentId,
          upgrade: { operation: { version: target.upgrade.operation.version } } })),
      }, operationIds, records)
      return json(response, 200, {
        release: publicFeatureRollout(feature, records),
        evidence: observed.available ? { available: true, records: evidence.slice(-100), total: evidence.length, truncated: evidence.length > 100, missing: evidence.length === 0 } : observed,
        observationStorage: { ...observationStorage, stored: observation.count },
      })
    }
    const acceptFeature = url.pathname.match(/^\/api\/release-change-sets\/([0-9a-f-]+)\/accept$/)
    if (request.method === 'POST' && acceptFeature) {
      await sessionForAdmin(request)
      throw new HttpError(410, 'Upgrade scheduling moved to /api/deployments; preview the frozen plan before starting it')
    }
  }
}

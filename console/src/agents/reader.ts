// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObservationRecordReader, TelemetryRecord } from '../../../observability/telemetry/contracts/evidence.js'
import type { AgentExecutionLifecycleQuery } from '../../contracts/agent-inventory.js'
import { executionHistory } from './history.js'
import { runtimeEvidence } from './executions.js'
import { AgentProjection, inventoryEvidence, retentionMs, type agentFleet } from './inventory.js'
import { deriveAgentExecutionLifecycles, lifecycleEvidence } from './lifecycle.js'

export const AGENT_OBSERVATION_SCAN_LIMIT = 5_000
export const AGENT_OBSERVATION_MAX_BYTES = 8 * 1024 * 1024

export function createAgentReader(observation: Pick<ObservationRecordReader, 'readWindow'>, now: () => number) {
  const projection = new AgentProjection()
  let recovery: Promise<void> | undefined
  function readWindow(
    start: number,
    end: number,
    match: (record: TelemetryRecord) => boolean,
    nodeIds?: readonly string[],
    limit = AGENT_OBSERVATION_SCAN_LIMIT,
    onTruncated?: (reason: 'count-limit' | 'byte-budget') => void,
  ) {
    return observation.readWindow({
      since: new Date(start).toISOString(), until: new Date(end + 1).toISOString(),
      ...(nodeIds ? { nodeIds } : {}),
      maxBytes: AGENT_OBSERVATION_MAX_BYTES,
      ...(onTruncated ? { onTruncated } : {}),
    }, match, limit)
  }
  async function restore() {
    const end = now()
    const records = await readWindow(end - retentionMs, end, inventoryEvidence, undefined, AGENT_OBSERVATION_SCAN_LIMIT)
    projection.accept(records, now())
  }
  return {
    accept(records: readonly TelemetryRecord[]) {
      projection.accept(records, now())
    },
    async history(nodeId: string, componentId: string) {
      const end = now()
      let byteTruncated = false
      const raw = await readWindow(end - retentionMs, end,
        record => record.nodeId === nodeId && record.componentId === componentId && runtimeEvidence(record),
        [nodeId], AGENT_OBSERVATION_SCAN_LIMIT + 1,
        reason => { if (reason === 'byte-budget') byteTruncated = true })
      const countTruncated = raw.length > AGENT_OBSERVATION_SCAN_LIMIT
      const evidenceTruncated = countTruncated || byteTruncated
      const records = countTruncated ? raw.slice(raw.length - AGENT_OBSERVATION_SCAN_LIMIT) : raw
      const result = executionHistory(records, nodeId, componentId, end)
      return evidenceTruncated ? { ...result, truncated: true } : result
    },
    async lifecycle(
      nodeOrQuery: string | (AgentExecutionLifecycleQuery & { visibleNodeIds?: readonly string[]; crossNode?: boolean; groupScoped?: boolean }),
      legacyComponentId?: string,
    ) {
      const query: AgentExecutionLifecycleQuery & { visibleNodeIds?: readonly string[]; crossNode?: boolean; groupScoped?: boolean } = typeof nodeOrQuery === 'string'
        ? { nodeId: nodeOrQuery, ...(legacyComponentId ? { componentId: legacyComponentId } : {}) }
        : nodeOrQuery
      const end = now()
      const sinceMs = query.since ? Date.parse(query.since) : end - retentionMs
      const untilMs = query.until ? Date.parse(query.until) : end
      const visibleSet = query.visibleNodeIds ? new Set(query.visibleNodeIds) : undefined
      if (!query.groupScoped) visibleSet?.add('server')
      const singleNodeOnly = Boolean(query.nodeId && !query.crossNode)
      const pushNodeIds = singleNodeOnly
        ? [query.nodeId!]
        : visibleSet ? [...visibleSet] : undefined
      let byteTruncated = false
      const raw = await readWindow(sinceMs, untilMs, record =>
        (!visibleSet || visibleSet.has(record.nodeId))
        && (!singleNodeOnly || record.nodeId === query.nodeId)
        && lifecycleEvidence(record), pushNodeIds, AGENT_OBSERVATION_SCAN_LIMIT + 1,
        reason => { if (reason === 'byte-budget') byteTruncated = true })
      const countTruncated = raw.length > AGENT_OBSERVATION_SCAN_LIMIT
      const evidenceTruncated = countTruncated || byteTruncated
      const records = countTruncated ? raw.slice(raw.length - AGENT_OBSERVATION_SCAN_LIMIT) : raw
      return deriveAgentExecutionLifecycles(records, query.nodeId, end, {
        ...(query.componentId ? { componentId: query.componentId } : {}),
        ...(query.executionId ? { executionId: query.executionId } : {}),
        ...(query.state ? { state: query.state } : {}),
        sinceMs,
        untilMs,
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.offset !== undefined ? { offset: query.offset } : {}),
        ...(query.stallMs !== undefined ? { stallMs: query.stallMs } : {}),
        ...(evidenceTruncated ? { evidenceTruncated: true } : {}),
      })
    },
    async read(fleet: ReturnType<typeof agentFleet>) {
      recovery ??= restore().catch(error => {
        recovery = undefined
        throw error
      })
      await recovery
      const at = now()
      return {
        activeNodes: fleet.activeNodes, observedAt: new Date(at).toISOString(), hosts: projection.hosts(fleet.hosts, at),
      }
    },
  }
}

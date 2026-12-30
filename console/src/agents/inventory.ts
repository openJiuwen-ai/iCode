// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ExecutionIndex, maxClockSkewMs, runtimeEvidence } from './executions.js'
import { agentInventoryEvent, inventorySampleLimit, isAgentSample, type AgentInstanceSample } from '../../../framework/shared/plugin-contracts/agent-inventory.js'
import type { TelemetryRecord } from '../../../observability/telemetry/contracts/evidence.js'
import type { NodeState } from '../../../operations/devices/contracts/device.js'
import type { AgentDiscovery, AgentHost, AgentRuntime } from '../../contracts/agent-inventory.js'

const freshnessMs = 15 * 60_000
export const retentionMs = 30 * 60_000
const managerId = 'agent-management'

export function inventoryEvidence(record: TelemetryRecord) {
  if (runtimeEvidence(record)) return true
  return record.componentId === managerId && (
    record.kind === 'event' && record.name === agentInventoryEvent && record.attributes?.['inventory.schema'] !== undefined
    || record.kind === 'span' && record.name === 'agent.management.call'
  )
}

function discovery(record: TelemetryRecord, now: number): AgentDiscovery {
  const data = record.attributes
  const at = Date.parse(record.startedAt)
  const count = data?.count
  const reported = data?.reported
  if (!data || data['inventory.schema'] !== 1 || data['evidence.truncated'] === true
    || record.status !== 'ok' || !Number.isFinite(at) || at > now + maxClockSkewMs || !/^[a-f0-9]{32}$/.test(record.traceId)
    || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0
    || typeof reported !== 'number' || !Number.isInteger(reported) || reported < 0 || reported > Math.min(count, inventorySampleLimit)) {
    return { state: 'invalid' }
  }
  const instances: AgentInstanceSample[] = []
  for (let index = 0; index < reported; index++) {
    const raw = data[`instance.${index}`]
    if (typeof raw !== 'string') return { state: 'invalid' }
    let sample: unknown
    try { sample = JSON.parse(raw) } catch { return { state: 'invalid' } }
    if (!isAgentSample(sample) || instances.some(item => item.key === sample.key)) return { state: 'invalid' }
    instances.push(sample)
  }
  return { state: 'observed', at: record.startedAt, traceId: record.traceId, count, instances }
}

const runtime = ({ id, version, health, enabled }: AgentRuntime): AgentRuntime => ({ id, version, health, enabled })

type InventoryNode = Omit<AgentHost, 'discovery' | 'lastCall' | 'executions'>

export function agentFleet(nodes: readonly NodeState[]) {
  let activeNodes = 0
  const hosts: InventoryNode[] = []
  for (const node of nodes) {
    if (node.lifecycle && node.lifecycle !== 'active') continue
    activeNodes++
    const component = node.components.find(item => item.id === managerId)
    const adapters = node.components.filter(item => item.id.startsWith('agent-adapter-')).map(runtime)
    if (!component && !adapters.length) continue
    hosts.push({
      nodeId: node.id, hostname: node.hostname, lastSeenAt: node.lastSeenAt, health: node.health,
      manager: component && runtime(component), adapters,
    })
  }
  return { activeNodes, hosts }
}

type Sample<T> = { at: number; id: string; value: T }

function put<T>(map: Map<string, Sample<T>>, nodeId: string, sample: Sample<T>) {
  const old = map.get(nodeId)
  if (!old || sample.at > old.at || (sample.at === old.at && sample.id > old.id)) map.set(nodeId, sample)
}

export class AgentProjection {
  private readonly calls = new Map<string, Sample<NonNullable<AgentHost['lastCall']>>>()
  private readonly probes = new Map<string, Sample<{ version: string; discovery: AgentDiscovery }>>()
  private readonly executions = new ExecutionIndex()
  private nextSweep = 0

  private expire(now: number) {
    const cutoff = now - retentionMs
    for (const map of [this.calls, this.probes]) {
      for (const [id, sample] of map) if (sample.at < cutoff) map.delete(id)
    }
    this.executions.expire(cutoff, now - freshnessMs)
    this.nextSweep = now + 60_000
  }

  accept(records: readonly TelemetryRecord[], now: number) {
    if (now >= this.nextSweep) this.expire(now)
    for (const record of records) {
      if (!inventoryEvidence(record)) continue
      const { nodeId, spanId: id, traceId, status, endedAt } = record
      const at = Date.parse(record.kind === 'span' ? endedAt : record.startedAt)
      if (!Number.isFinite(at) || at < now - retentionMs || at > now + maxClockSkewMs) continue
      if (runtimeEvidence(record)) this.executions.add(record, now)
      else if (record.kind === 'span') put(this.calls, nodeId, { at, id, value: { at: endedAt, traceId, status } })
      else put(this.probes, nodeId, { at, id, value: { version: record.version, discovery: discovery(record, now) } })
    }
  }

  hosts(nodes: readonly InventoryNode[], now: number): AgentHost[] {
    this.expire(now)
    const freshSince = now - freshnessMs
    return nodes.map(node => {
      const call = this.calls.get(node.nodeId)
      const probe = this.probes.get(node.nodeId)
      const sample = probe?.value.discovery
      const stale = probe && (probe.at < freshSince || node.manager?.version !== probe.value.version || node.manager?.enabled === false)
      return {
        ...node,
        executions: this.executions.forNode(node.nodeId, freshSince),
        ...(call && { lastCall: call.value }),
        discovery: sample && stale && 'instances' in sample ? { ...sample, state: 'stale' } : sample ?? { state: 'missing' },
      }
    })
  }
}

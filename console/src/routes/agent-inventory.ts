// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { agentExecutionStates, type AgentExecutionState } from '../../../framework/shared/plugin-contracts/agent-lifecycle.js'
import { json } from '../../../framework/shared/http/http.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'
import type { agentFleet } from '../agents/inventory.js'
import type { AgentExecutionLifecycleQuery, AgentExecutionLifecycleReport, AgentInventory, ExecutionHistory } from '../../contracts/agent-inventory.js'

const MAX_LIFECYCLE_WINDOW_MS = 24 * 60 * 60_000
const ALLOWED_LIFECYCLE_PARAMS = new Set(['nodeId', 'componentId', 'executionId', 'state', 'since', 'until', 'limit', 'offset', 'stallMs', 'crossNode'])

export function createAgentInventoryRoute(deps: {
  history(nodeId: string, componentId: string): Promise<ExecutionHistory>
  lifecycle(query: AgentExecutionLifecycleQuery & { visibleNodeIds?: readonly string[]; crossNode?: boolean; groupScoped?: boolean }): Promise<AgentExecutionLifecycleReport>
  adminFleet(request: IncomingMessage): Promise<ReturnType<typeof agentFleet> & { diagnosticNodeIds?: ReadonlySet<string> }>
  visibleNodeIds?(): readonly string[]
  read(fleet: ReturnType<typeof agentFleet>): Promise<AgentInventory>
}) {
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method !== 'GET' || !['/api/agents/inventory', '/api/agents/executions', '/api/agents/lifecycles'].includes(url.pathname)) return
    const fleet = await deps.adminFleet(request)
    if (url.pathname === '/api/agents/lifecycles') {
      const queryKeys = [...url.searchParams.keys()]
      if (queryKeys.some(key => !ALLOWED_LIFECYCLE_PARAMS.has(key))
        || queryKeys.some(key => url.searchParams.getAll(key).length !== 1)) {
        throw new HttpError(400, '执行生命周期查询参数无效')
      }
      const rawNodeId = url.searchParams.get('nodeId')
      if (rawNodeId !== null && !rawNodeId.trim()) throw new HttpError(400, '请选择一台设备')
      const nodeId = rawNodeId?.trim() || undefined
      const componentId = url.searchParams.get('componentId')?.trim() || undefined
      const executionId = url.searchParams.get('executionId')?.trim() || undefined
      const rawState = url.searchParams.get('state')?.trim() || undefined
      if (rawState && !(agentExecutionStates as readonly string[]).includes(rawState)) {
        throw new HttpError(400, '无效的执行状态筛选')
      }
      const state = rawState as AgentExecutionState | undefined
      const since = url.searchParams.get('since')?.trim() || undefined
      const until = url.searchParams.get('until')?.trim() || undefined
      if ((since && !until) || (!since && until)) {
        throw new HttpError(400, 'since 和 until 必须成对提供')
      }
      if (since && until) {
        const sinceMs = Date.parse(since)
        const untilMs = Date.parse(until)
        if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs) || untilMs <= sinceMs) {
          throw new HttpError(400, '无效的执行时间窗口')
        }
        if (untilMs - sinceMs > MAX_LIFECYCLE_WINDOW_MS) {
          throw new HttpError(400, '执行生命周期查询窗口最多为 24 小时')
        }
      }
      const rawLimit = url.searchParams.get('limit')
      const limit = rawLimit !== null ? Number(rawLimit) : undefined
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
        throw new HttpError(400, '无效的 limit 参数')
      }
      const rawOffset = url.searchParams.get('offset')
      const offset = rawOffset !== null ? Number(rawOffset) : undefined
      if (offset !== undefined && (!Number.isInteger(offset) || offset < 0 || offset > 10_000)) {
        throw new HttpError(400, '无效的 offset 参数')
      }
      const rawStallMs = url.searchParams.get('stallMs')
      const stallMs = rawStallMs !== null ? Number(rawStallMs) : undefined
      if (stallMs !== undefined && (!Number.isInteger(stallMs) || stallMs < 10_000 || stallMs > 3_600_000)) {
        throw new HttpError(400, '无效的停滞阈值参数')
      }
      const rawCrossNode = url.searchParams.get('crossNode')
      if (rawCrossNode !== null && rawCrossNode !== 'true' && rawCrossNode !== 'false') {
        throw new HttpError(400, '无效的 crossNode 参数')
      }
      if (!nodeId && !executionId && rawCrossNode !== 'true') {
        throw new HttpError(400, '请选择一台设备、指定 executionId 或启用跨节点查询（crossNode=true）')
      }
      const crossNode = rawCrossNode === 'true' || !nodeId || Boolean(executionId)

      const fleetNodeIds = fleet.hosts.map(host => host.nodeId)
      const visibleNodeIds = fleet.diagnosticNodeIds
        ? [...fleet.diagnosticNodeIds]
        : deps.visibleNodeIds ? [...new Set([...deps.visibleNodeIds(), ...fleetNodeIds])] : fleetNodeIds

      if (nodeId) {
        const host = fleet.hosts.find(item => item.nodeId === nodeId)
        if (!host && !visibleNodeIds.includes(nodeId)) throw new HttpError(404, '设备不可用')
        if (componentId && componentId !== 'team-collaboration' && componentId !== 'agent-execution' && !host?.adapters.some(item => item.id === componentId)) {
          throw new HttpError(404, '执行组件不可用')
        }
      }

      let report: AgentExecutionLifecycleReport
      try {
        report = await deps.lifecycle({
          ...(nodeId ? { nodeId } : {}),
          ...(componentId ? { componentId } : {}),
          ...(executionId ? { executionId } : {}),
          ...(state ? { state } : {}),
          ...(since && until ? { since, until } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(offset !== undefined ? { offset } : {}),
          ...(stallMs !== undefined ? { stallMs } : {}),
          visibleNodeIds,
          groupScoped: Boolean(fleet.diagnosticNodeIds),
          crossNode,
        })
      } catch (error) {
        if (error instanceof HttpError) throw error
        throw new HttpError(503, '执行生命周期不可用')
      }
      return json(response, 200, report)
    }
    if (url.pathname === '/api/agents/executions') {
      const nodeId = url.searchParams.get('nodeId')
      const componentId = url.searchParams.get('componentId')
      if (!nodeId || !componentId || url.searchParams.size !== 2) throw new HttpError(400, '请选择一台设备和一个执行组件')
      const host = fleet.hosts.find(item => item.nodeId === nodeId)
      if (!host || (componentId !== 'team-collaboration' && !host.adapters.some(item => item.id === componentId))) {
        throw new HttpError(404, '设备或执行组件不可用')
      }
      let history: ExecutionHistory
      try { history = await deps.history(nodeId, componentId) }
      catch (error) {
        if (error instanceof HttpError) throw error
        throw new HttpError(503, '执行历史不可用')
      }
      return json(response, 200, history)
    }
    if (url.search) throw new HttpError(400, 'Agent 资产查询不接受额外参数')
    let inventory: AgentInventory
    try {
      inventory = await deps.read(fleet)
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(503, 'Agent 探测记录不可用')
    }
    return json(response, 200, inventory)
  }
}

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import {
  checkedAccessListResponse, checkedDataAccessRequest, checkedDataProducts, checkedInsightsSummaryResponse, checkedItemsQueryResponse, checkedObjectGetResponse, checkedSharingSetResponse, checkedSyncRunResponse,
  checkedOptionsListResponse, checkedRecordGetResponse, checkedSessionTreeResponse, checkedStatsQueryResponse, type DataAccessResponse,
} from '../contract.js'
import { createDataAccessCliOperationCache, executeDataAccessCli } from './cli.js'

declare const BUNDLE_VERSION: string

export const version = BUNDLE_VERSION

export default function dataAccess(ctx: Context) {
  const cliOperations = createDataAccessCliOperationCache()
  const call = async (input: unknown, callPlugin?: CallClientPlugin): Promise<DataAccessResponse | Awaited<ReturnType<typeof executeDataAccessCli>>> => {
    if (input && typeof input === 'object' && !Array.isArray(input) && typeof (input as { action?: unknown }).action === 'string' && (input as { action: string }).action.startsWith('data-cli.')) {
      return executeDataAccessCli(input, request => call(request, callPlugin), cliOperations)
    }
    const request = checkedDataAccessRequest(input)
    const name = request.action === 'products.list' ? 'data-access.products' : `data-access.${request.action}`
    return ctx.observe.run(name, {
      componentId: 'data-access', version, 'feature.id': 'data-access',
      'feature.version': version, 'business.scope': 'data-access', 'release.id': `data-access@${version}`, 'component.role': 'client',
    }, async operation => {
      if (!callPlugin) throw new Error('data service channel is required')
      let result: unknown
      try {
        result = await callPlugin('account-access', { action: 'invoke', componentId: 'data-access-server', input: request })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message === 'business login is required' || /business request failed \(401\)/.test(message)) {
          operation.event('channel.auth-failed', { source: 'account-access' })
          throw new Error('登录已过期或未登录，请重新登录后重试')
        }
        throw error
      }
      if (request.action === 'access.list') return checkedAccessListResponse(result)
      if (request.action === 'sharing.set') {
        const written = checkedSharingSetResponse(result)
        operation.result({ outcome: 'committed', action: request.action, groupId: request.group_id, enabled: request.enabled })
        return written
      }
      if (request.action === 'products.list') {
        const products = checkedDataProducts((result as { products?: unknown })?.products)
        const notice = (result as { sync_notice?: unknown }).sync_notice
        if (notice !== undefined && (typeof notice !== 'string' || !notice)) throw new Error('invalid data-access result')
        operation.event('server.completed', { productCount: products.length })
        operation.event('validation.evaluated', { scenario: 'data-access.products', check: 'products-served', verdict: 'pass' })
        operation.result({ outcome: 'served', action: request.action, productCount: products.length })
        return { products, ...(notice !== undefined ? { sync_notice: notice } : {}) }
      }
      if (request.action === 'items.query') {
        const response = checkedItemsQueryResponse(result)
        operation.event('server.completed', { itemCount: response.items.length, stale: response.stale })
        operation.event('validation.evaluated', { scenario: 'data-access.items.query', check: 'items-served', verdict: 'pass' })
        operation.result({ outcome: 'served', action: request.action, returned: response.items.length })
        return response
      }
      if (request.action === 'items.get') {
        const record = checkedRecordGetResponse(result)
        operation.event('server.completed', { session: record.session_id, snapshot: record.snapshot_id })
        operation.event('validation.evaluated', { scenario: 'data-access.items.get', check: 'record-served', verdict: 'pass' })
        operation.result({ outcome: 'served', action: request.action, returned: 1 })
        return record
      }
      if (request.action === 'options.list') {
        const options = checkedOptionsListResponse(result)
        operation.event('server.completed', { teams: options.teams.length, users: options.users.length })
        operation.event('validation.evaluated', { scenario: 'data-access.options.list', check: 'options-served', verdict: 'pass' })
        operation.result({ outcome: 'served', action: request.action, teams: options.teams.length, users: options.users.length })
        return options
      }
      if (request.action === 'session.tree') {
        const tree = checkedSessionTreeResponse(result)
        operation.event('server.completed', { recordKey: tree.recordKey, truncated: tree.truncated })
        operation.event('validation.evaluated', { scenario: 'data-access.session.tree', check: 'tree-served', verdict: 'pass' })
        operation.result({ outcome: 'served', action: request.action, truncated: tree.truncated })
        return tree
      }
      if (request.action === 'sync.run') {
        const response = checkedSyncRunResponse(result)
        operation.event('server.completed', { ok: response.ok })
        operation.result({ outcome: 'served', action: request.action, ok: response.ok })
        return response
      }
      if (request.action === 'stats.query') {
        const response = checkedStatsQueryResponse(result)
        operation.event('server.completed', { records: response.records, stale: response.stale })
        operation.event('validation.evaluated', { scenario: 'data-access.stats.query', check: 'stats-served', verdict: 'pass' })
        operation.result({ outcome: 'served', action: request.action, records: response.records })
        return response
      }
      if (request.action === 'insights.summary') {
        const response = checkedInsightsSummaryResponse(result)
        operation.event('server.completed', { records: response.totals.records, sharingEnabled: response.sharing_enabled, stale: response.stale })
        operation.event('validation.evaluated', { scenario: 'data-access.insights.summary', check: 'insights-served', verdict: 'pass' })
        operation.result({ outcome: 'served', action: request.action, records: response.totals.records })
        return response
      }
      const object = checkedObjectGetResponse(result)
      operation.event('server.completed', { objectId: object.object_id, bytes: object.bytes })
      operation.event('validation.evaluated', { scenario: 'data-access.objects.get', check: 'object-served', verdict: 'pass' })
      operation.result({ outcome: 'served', action: request.action, bytes: object.bytes })
      return object
    })
  }
  ctx.provide('data-access', {
    version,
    health() {
      return true
    },
    call,
  })
}

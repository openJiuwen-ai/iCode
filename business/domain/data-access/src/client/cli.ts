// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { canonicalJson, OPAQUE_ID, type CliOperationCache } from '@icode-teams/plugin-sdk/host/cli-cache'
import type { PluginCliContribution, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import { checkedDataAccessRequest, STATS_DIMENSIONS, type DataAccessFilters } from '../contract.js'
import { checkedCliValues } from '@icode-teams/plugin-sdk/host'

export { createCliOperationCache as createDataAccessCliOperationCache } from '@icode-teams/plugin-sdk/host/cli-cache'
export type DataAccessCliOperationCache = CliOperationCache

const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

const errors = {
  'invalid-input': 'A CLI parameter or JSON payload is invalid.',
  'permission-denied': 'The current account is not authenticated or lacks access to this data.',
  'not-found': 'The requested data product, record, or object does not exist.',
  'revision-conflict': 'A state or operation-id conflict prevented completing the requested operation.',
  unsupported: 'The data-access service is unavailable.',
  'result-unknown': 'The request outcome could not be confirmed.',
}

const outputEnvelope = (description: string) => ({
  description,
  type: 'object',
  properties: {
    status: { enum: ['ok', 'rejected', 'unknown'] },
    value: {},
    error: { type: 'object' },
  },
  required: ['status'],
})

const flatFilterOptions = [
  { name: 'started-from', type: 'string' as const, description: 'ISO start time lower bound' },
  { name: 'started-before', type: 'string' as const, description: 'ISO start time upper bound' },
  { name: 'team-id', type: 'string' as const, repeatable: true, description: 'Filter by team ID (repeatable)' },
  { name: 'user-id', type: 'string' as const, repeatable: true, description: 'Filter by user ID (repeatable)' },
  { name: 'session-id', type: 'string' as const, repeatable: true, description: 'Filter by session ID (repeatable)' },
  { name: 'repository-identity', type: 'string' as const, repeatable: true, description: 'Filter by repository identity (repeatable)' },
  { name: 'group-id', type: 'string' as const, repeatable: true, description: 'Filter by sharing group UUID (repeatable)' },
]

export const dataAccessCliContributions: PluginCliContribution[] = [
  {
    id: 'data-products',
    action: 'data-cli.products.list',
    effect: 'read',
    inputContract: 'data-access.products.list.input.v1',
    outputContract: 'data-access.products.list.result.v1',
    definition: {
      path: ['data-access', 'products'],
      description: 'List visible data products',
      options: [],
    },
    output: { kind: 'table', path: 'products', columns: ['id', 'display_name', 'version', 'data_form'] },
    documentation: {
      summary: 'List visible data products and their schemas',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: outputEnvelope('An ok value contains { products: DataProduct[], sync_notice? }.'),
      examples: [{ description: 'List all visible data products', values: {} }],
      errors,
    },
  },
  {
    id: 'data-items-query',
    action: 'data-cli.items.query',
    effect: 'read',
    inputContract: 'data-access.items.query.input.v1',
    outputContract: 'data-access.items.query.result.v1',
    definition: {
      path: ['data-access', 'items-query'],
      description: 'Query records in a data product using flat filters or a JSON payload',
      options: [
        { name: 'product', type: 'string', description: 'Data product ID (required unless supplied in --input / --input-file)' },
        ...flatFilterOptions,
        { name: 'limit', type: 'integer', description: 'Maximum number of records to return' },
        { name: 'page-cursor', type: 'string', description: 'Pagination cursor from a previous query' },
        { name: 'input', type: 'string', description: 'Complete JSON query object { product, filters?, limit?, page_cursor?, group_ids? }' },
      ],
    },
    output: { kind: 'table', path: 'items', columns: ['session_id', 'user_id', 'team_id', 'started_at', 'checkpoint_reason'], metadata: ['next_page_cursor', 'data_fresh_through', 'projection_lag_seconds', 'stale'] },
    documentation: {
      summary: 'Query records in a data product with flat flags or full JSON input',
      inputSchema: {
        type: 'object',
        properties: {
          product: { type: 'string' },
          'started-from': { type: 'string' },
          'started-before': { type: 'string' },
          'team-id': { type: 'array', items: { type: 'string' } },
          'user-id': { type: 'array', items: { type: 'string' } },
          'session-id': { type: 'array', items: { type: 'string' } },
          'repository-identity': { type: 'array', items: { type: 'string' } },
          'group-id': { type: 'array', items: { type: 'string' } },
          limit: { type: 'integer', minimum: 1 },
          'page-cursor': { type: 'string' },
          input: { type: 'string' },
        },
        additionalProperties: false,
      },
      outputSchema: outputEnvelope('An ok value contains { items, next_page_cursor?, data_fresh_through, projection_lag_seconds, stale }.'),
      examples: [
        { description: 'Query recent sessions by team', values: { product: 'agent-session', 'team-id': ['team-1'], limit: 10 } },
      ],
      errors,
    },
  },
  {
    id: 'data-items-get',
    action: 'data-cli.items.get',
    effect: 'read',
    inputContract: 'data-access.items.get.input.v1',
    outputContract: 'data-access.items.get.result.v1',
    definition: {
      path: ['data-access', 'items-get'],
      description: 'Read one record from a data product by key',
      options: [
        { name: 'product', type: 'string', required: true, description: 'Data product ID' },
        { name: 'key', type: 'string', required: true, description: 'Record key' },
      ],
    },
    output: { kind: 'record', columns: ['session_id', 'snapshot_id', 'user_id', 'team_id', 'started_at', 'checkpoint_reason'] },
    documentation: {
      summary: 'Read one record from a data product',
      inputSchema: {
        type: 'object',
        properties: { product: { type: 'string' }, key: { type: 'string' } },
        required: ['product', 'key'],
        additionalProperties: false,
      },
      outputSchema: outputEnvelope('An ok value is the DataRecordBody object.'),
      examples: [{ description: 'Read a single session record', values: { product: 'agent-session', key: 'sess-1' } }],
      errors,
    },
  },
  {
    id: 'data-objects-get',
    action: 'data-cli.objects.get',
    effect: 'read',
    inputContract: 'data-access.objects.get.input.v1',
    outputContract: 'data-access.objects.get.result.v1',
    definition: {
      path: ['data-access', 'objects-get'],
      description: 'Read raw object content by object ID',
      options: [
        { name: 'object-id', type: 'string', required: true, description: 'Object ID' },
        { name: 'max-bytes', type: 'integer', description: 'Optional maximum byte budget' },
      ],
    },
    output: { kind: 'record', columns: ['object_id', 'sha256', 'bytes'] },
    documentation: {
      summary: 'Read a raw object by ID',
      inputSchema: {
        type: 'object',
        properties: { 'object-id': { type: 'string' }, 'max-bytes': { type: 'integer', minimum: 1 } },
        required: ['object-id'],
        additionalProperties: false,
      },
      outputSchema: outputEnvelope('An ok value contains { object_id, sha256, bytes, content }.'),
      examples: [{ description: 'Fetch an object by ID', values: { 'object-id': 'obj-1' } }],
      errors,
    },
  },
  ...([
    { action: 'access.list', path: 'access', summary: 'Read visible sharing groups and management permissions', options: [], output: { kind: 'table', path: 'groups', columns: ['id', 'name', 'ownerUserId', 'sharing', 'manageable'], metadata: ['revision', 'usernames'] }, description: 'revision, groups {id,name,ownerUserId,userIds,sharing,manageable} and optional usernames.', example: {} },
    { action: 'options.list', path: 'options', summary: 'Read authorized team and user filter options', options: [], output: { kind: 'record' }, description: 'teams and users available within the current data visibility.', example: {} },
    { action: 'session.tree', path: 'session-tree', summary: 'Read a session tree and its truncation and freshness evidence', options: [{ name: 'product', type: 'string', required: true, description: 'Data product ID' }, { name: 'key', type: 'string', required: true, description: 'Session record key' }], output: { kind: 'record' }, description: 'recordKey, summary, children (content references or recursive session nodes), truncated and data freshness. Content bytes require objects-get.', example: { product: 'agent-session', key: 'sess-1' } },
    { action: 'stats.query', path: 'stats', summary: 'Read statistics under the same visibility and filters as record queries', options: [{ name: 'product', type: 'string', description: 'Data product ID; required unless supplied in --input' }, ...flatFilterOptions, { name: 'dimension', type: 'string', repeatable: true, enum: [...STATS_DIMENSIONS], description: 'Aggregate dimension (repeatable)' }, { name: 'messages', type: 'boolean', description: 'Include message statistics' }, { name: 'input', type: 'string', description: 'JSON {product,filters?,dimensions?,messages?,group_ids?}; cannot be combined with flat flags' }], output: { kind: 'record' }, description: 'records, objects, users, teams, optional by_dimension and message counts, data_fresh_through, projection_lag_seconds and stale.', example: { product: 'agent-session', dimension: ['model'] } },
  ] satisfies Array<{ action: string; path: string; summary: string; options: NonNullable<PluginCliContribution['definition']['options']>; output: NonNullable<PluginCliContribution['output']>; description: string; example: Record<string, unknown> }>).map(spec => ({
    id: 'data-' + spec.action.replaceAll('.', '-'), action: 'data-cli.' + spec.action, effect: 'read' as const,
    inputContract: `data-access.${spec.action}.input.v1`, outputContract: `data-access.${spec.action}.result.v1`,
    definition: { path: ['data-access', spec.path], description: spec.summary, options: spec.options }, output: spec.output,
    documentation: {
      summary: spec.summary,
      inputSchema: { type: 'object', properties: Object.fromEntries(spec.options.map(option => [option.name, 'repeatable' in option && option.repeatable ? { type: 'array', items: { type: option.type, ...('enum' in option ? { enum: option.enum } : {}) } } : { type: option.type }])), required: spec.options.filter(option => 'required' in option && option.required).map(option => option.name), additionalProperties: false },
      outputSchema: outputEnvelope(spec.description), examples: [{ description: spec.summary, values: spec.example }], errors,
    },
  })),
  {
    id: 'data-sharing-set',
    action: 'data-cli.sharing.set',
    effect: 'write',
    inputContract: 'data-access.sharing.set.input.v1',
    outputContract: 'data-access.sharing.set.result.v1',
    definition: {
      path: ['data-access', 'sharing', 'set'],
      description: 'Enable or disable member data sharing for a group (requires group owner or admin role)',
      options: [
        { name: 'group', type: 'string', required: true, description: 'Sharing group UUID' },
        { name: 'enabled', type: 'boolean', required: true, description: 'Whether member data sharing is enabled (--enabled=true or --enabled=false)' },
        { name: 'operation-id', type: 'string', required: true, description: 'Stable write operation identity for idempotency tracking' },
      ],
    },
    output: { kind: 'record', columns: ['sharing'] },
    documentation: {
      summary: 'Enable or disable member data sharing for a group',
      inputSchema: {
        type: 'object',
        properties: {
          group: { type: 'string', pattern: UUID_PATTERN },
          enabled: { type: 'boolean' },
          'operation-id': { type: 'string', minLength: 1, maxLength: 128 },
        },
        required: ['group', 'enabled', 'operation-id'],
        additionalProperties: false,
      },
      outputSchema: outputEnvelope('An ok value contains { sharing: boolean }.'),
      examples: [{ description: 'Enable data sharing for a group', values: { group: '11111111-2222-3333-4444-555555555555', enabled: true, 'operation-id': 'sharing-op-1' } }],
      errors,
    },
  },
  {
    id: 'data-sync-run',
    action: 'data-cli.sync.run',
    effect: 'write',
    inputContract: 'data-access.sync.run.input.v1',
    outputContract: 'data-access.sync.run.result.v1',
    definition: {
      path: ['data-access', 'sync'],
      description: 'Trigger an immediate incremental data-access sync scan from data-platform',
      options: [
        { name: 'operation-id', type: 'string', required: true, description: 'Stable write operation identity for idempotency tracking' },
      ],
    },
    output: { kind: 'record', columns: ['action', 'ok', 'lastError'] },
    documentation: {
      summary: 'Trigger an immediate incremental data-access sync scan',
      inputSchema: {
        type: 'object',
        properties: {
          'operation-id': { type: 'string', minLength: 1, maxLength: 128 },
        },
        required: ['operation-id'],
        additionalProperties: false,
      },
      outputSchema: outputEnvelope('An ok value contains { action: "sync.run", ok: boolean, lastError? }.'),
      examples: [{ description: 'Trigger an incremental sync run', values: { 'operation-id': 'sync-op-1' } }],
      errors,
    },
  },
]

const flatFilterKeys = ['started-from', 'started-before', 'team-id', 'user-id', 'session-id', 'repository-identity', 'group-id']
const flatQueryKeys = ['product', ...flatFilterKeys, 'limit', 'page-cursor']
const flatStatsKeys = ['product', ...flatFilterKeys, 'dimension', 'messages']

function extractFlatFilters(values: Record<string, unknown>): { filters?: DataAccessFilters; group_ids?: string[] } {
  const filters: DataAccessFilters = {}
  if (values['started-from'] !== undefined) filters.started_from = String(values['started-from'])
  if (values['started-before'] !== undefined) filters.started_before = String(values['started-before'])
  if (values['team-id'] !== undefined) filters.team_id = values['team-id'] as string[]
  if (values['user-id'] !== undefined) filters.user_id = values['user-id'] as string[]
  if (values['session-id'] !== undefined) filters.session_id = values['session-id'] as string[]
  if (values['repository-identity'] !== undefined) filters.repository_identity = values['repository-identity'] as string[]
  return {
    ...(Object.keys(filters).length ? { filters } : {}),
    ...(values['group-id'] !== undefined ? { group_ids: values['group-id'] as string[] } : {}),
  }
}

export async function executeDataAccessCli(
  input: unknown,
  forward: (request: unknown) => Promise<unknown>,
  operations?: DataAccessCliOperationCache,
): Promise<PluginCliResult> {
  let request: Record<string, unknown>
  let actionName: string
  let operationId: string | undefined
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid data-access CLI request')
    const envelope = input as { action?: unknown; values?: unknown }
    if (Object.keys(envelope).sort().join(',') !== 'action,values' || !envelope.values || typeof envelope.values !== 'object' || Array.isArray(envelope.values)) {
      throw new Error('Invalid data-access CLI request')
    }
    const contribution = dataAccessCliContributions.find(item => item.action === envelope.action)
    if (!contribution) throw new Error('Unknown data-access CLI action')
    actionName = contribution.action
    const values = checkedCliValues(contribution.definition, envelope.values)
    if (contribution.effect === 'write') {
      const rawOperationId = values['operation-id']
      if (typeof rawOperationId !== 'string' || !OPAQUE_ID.test(rawOperationId)) {
        throw new Error('operation-id must be a valid opaque identifier')
      }
      operationId = rawOperationId
    }
    if (['data-cli.products.list', 'data-cli.access.list', 'data-cli.options.list', 'data-cli.sync.run'].includes(actionName)) {
      request = { action: actionName.slice('data-cli.'.length) }
    } else if (actionName === 'data-cli.sharing.set') {
      request = { action: 'sharing.set', group_id: values.group, enabled: values.enabled }
    } else if (actionName === 'data-cli.session.tree') {
      request = { action: 'session.tree', product: values.product, key: values.key }
    } else if (actionName === 'data-cli.stats.query') {
      if (values.input !== undefined) {
        if (flatStatsKeys.some(key => Object.hasOwn(values, key))) throw new Error('--input cannot be combined with flat query parameters')
        const parsed: unknown = JSON.parse(String(values.input))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('--input must be a JSON object')
        request = { ...parsed, action: 'stats.query' }
      } else {
        if (typeof values.product !== 'string' || !values.product) throw new Error('--product or --input is required')
        request = {
          action: 'stats.query',
          product: values.product,
          ...extractFlatFilters(values),
          ...(values.dimension !== undefined ? { dimensions: values.dimension } : {}),
          ...(values.messages !== undefined ? { messages: values.messages } : {}),
        }
      }
    } else if (actionName === 'data-cli.items.query') {
      if (values.input !== undefined) {
        if (flatQueryKeys.some(key => Object.hasOwn(values, key))) {
          throw new Error('--input cannot be combined with flat query parameters')
        }
        const parsed = JSON.parse(String(values.input)) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('--input must be a JSON object')
        request = { ...(parsed as Record<string, unknown>), action: 'items.query' }
      } else {
        if (typeof values.product !== 'string' || !values.product) throw new Error('--product or --input is required')
        request = {
          action: 'items.query',
          product: values.product,
          ...extractFlatFilters(values),
          ...(values.limit !== undefined ? { limit: values.limit as number } : {}),
          ...(values['page-cursor'] !== undefined ? { page_cursor: String(values['page-cursor']) } : {}),
        }
      }
    } else if (actionName === 'data-cli.items.get') {
      request = { action: 'items.get', product: values.product, key: values.key }
    } else if (actionName === 'data-cli.objects.get') {
      request = {
        action: 'objects.get',
        object_id: values['object-id'],
        ...(values['max-bytes'] !== undefined ? { max_bytes: values['max-bytes'] as number } : {}),
      }
    } else {
      throw new Error(`Unsupported data-access CLI action: ${actionName}`)
    }
    request = checkedDataAccessRequest(request) as unknown as Record<string, unknown>
  } catch (error) {
    return { status: 'rejected', error: { code: 'invalid-input', message: error instanceof Error ? error.message : 'Invalid input' } }
  }
  const fingerprint = operationId !== undefined ? canonicalJson({ action: actionName, request }) : undefined
  if (operationId !== undefined && fingerprint !== undefined && operations) {
    const existing = operations.get(operationId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return {
          status: 'rejected',
          error: { code: 'revision-conflict', message: `operation-id ${operationId} was already used with different action or parameters` },
        }
      }
      return { status: 'ok', value: structuredClone(existing.value) }
    }
  }
  try {
    const value = await forward(request)
    if (operationId !== undefined && fingerprint !== undefined && operations) {
      const syncFailed = actionName === 'data-cli.sync.run' && (value as { ok?: unknown } | null)?.ok === false
      if (!syncFailed) {
        operations.set(operationId, { fingerprint, value: structuredClone(value) })
      }
    }
    return { status: 'ok', value }
  } catch (error) {
    const status = (error as { status?: number } | null)?.status
    const message = error instanceof Error ? error.message : 'Data-access request failed'
    const code = status === 401 || status === 403 || /未登录|登录已过期/.test(message) ? 'permission-denied'
      : status === 404 ? 'not-found'
      : status === 409 ? 'revision-conflict'
      : status === 400 || status === 422 ? 'invalid-input'
      : status === 501 || status === 503 ? 'unsupported'
      : 'result-unknown'
    return { status: code === 'result-unknown' ? 'unknown' : 'rejected', error: { code, message } }
  }
}

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { PluginCliContribution, PluginCliOutput, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import type { CliParameter, CliValues } from '@icode-teams/plugin-sdk/host'
import { checkedCliValues } from '@icode-teams/plugin-sdk/host'
import { checkedConfigurationLibraryStatus, ConfigurationLibraryUpgradeRequired, USER_SHARED_SKILLS_OWNER, USER_SHARED_SKILLS_TARGET } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

const maxOperationCacheEntries = 256
const nonCommittedResourceStates = new Set([
  'legacy',
  'conflict',
  'partial',
  'unconfirmed',
  'draft-created',
  'failed',
  'plan-changed',
  'unreachable',
  'modified',
  'unapply-blocked',
  'partial-failure',
  'confirmation-required',
  'pending-confirmation',
])

function canonicalJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize)
    if (item && typeof item === 'object') {
      return Object.fromEntries(
        Object.entries(item as Record<string, unknown>)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, normalize(v)]),
      )
    }
    return item
  }
  return JSON.stringify(normalize(value))
}

function operationFingerprint(action: string, values: CliValues): string {
  const payload = Object.fromEntries(Object.entries(values).filter(([key]) => key !== 'operation-id'))
  return createHash('sha256').update(canonicalJson({ action, payload })).digest('hex')
}

function isCacheableCommittedResourceResult(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return true
  const record = value as Record<string, unknown>
  if (record.overwrite === true || record.needsConfirmation === true || record.removed === false) return false
  if (typeof record.state === 'string' && nonCommittedResourceStates.has(record.state)) return false
  if (typeof record.status === 'string' && nonCommittedResourceStates.has(record.status)) return false
  if (record.applicationRecord === 'failed') return false
  if (record.applicationRecord && typeof record.applicationRecord === 'object' && !Array.isArray(record.applicationRecord)
    && (record.applicationRecord as { status?: unknown }).status === 'failed') {
    return false
  }
  return true
}

export interface CliOperationCache {
  readonly committed: Map<string, { fingerprint: string; result: PluginCliResult }>
  readonly inflight: Map<string, { fingerprint: string; promise: Promise<PluginCliResult> }>
}

export function createCliOperationCache(): CliOperationCache {
  return { committed: new Map(), inflight: new Map() }
}

interface CliRoute {
  id: string
  path: string[]
  effect: 'read' | 'write'
  requiresRevision?: boolean
  summary: string
  options: CliParameter[]
  output: PluginCliOutput
  result: string
  schema: Record<string, unknown>
  example?: Record<string, unknown>
  build(values: CliValues): Record<string, unknown>
}

const operationIdOption: CliParameter = {
  name: 'operation-id',
  type: 'string',
  required: true,
  description: 'Caller-supplied operation identifier for write auditing',
}

const nonEmptyText = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string`)
  return value
}

const parseJsonObject = (raw: unknown, label: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(String(raw))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${label} must be a JSON object`)
  return parsed as Record<string, unknown>
}

const parseStringRecord = (raw: unknown, label: string): Record<string, string> => {
  const parsed = parseJsonObject(raw, label)
  for (const [key, value] of Object.entries(parsed)) {
    if (!key || typeof value !== 'string') throw new Error(`${label} must map non-empty keys to string values`)
  }
  return parsed as Record<string, string>
}

const rejectKeys = (obj: Record<string, unknown>, forbidden: string[], label: string): void => {
  for (const key of forbidden) if (Object.hasOwn(obj, key)) throw new Error(`${label} must not supply ${key}`)
}

const resolveApplicationTarget = (raw: unknown): { target: string; owner?: { adapterId: string; instanceId: string; environment: 'local' }; category?: string } => {
  const text = nonEmptyText(raw, 'target')
  if (text === 'user-shared-skills') return { target: text }
  const parsed: unknown = JSON.parse(text)
  if (Array.isArray(parsed) && parsed.length === 2 && parsed.every(item => typeof item === 'string' && item.length > 0)) {
    return { target: JSON.stringify(parsed) }
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>
    const category = typeof obj.category === 'string' && obj.category ? obj.category : undefined
    if (typeof obj.target === 'string' && obj.target) {
      return { target: obj.target, ...(category ? { category } : {}) }
    }
    const ownerSource = obj.owner && typeof obj.owner === 'object' && !Array.isArray(obj.owner)
      ? obj.owner as Record<string, unknown>
      : obj
    if (typeof ownerSource.adapterId === 'string' && ownerSource.adapterId && typeof ownerSource.instanceId === 'string' && ownerSource.instanceId) {
      if (ownerSource.environment !== undefined && ownerSource.environment !== 'local') throw new Error('target environment must be local')
      const owner = { adapterId: ownerSource.adapterId, instanceId: ownerSource.instanceId, environment: 'local' as const }
      const target = owner.adapterId === USER_SHARED_SKILLS_OWNER.adapterId && owner.instanceId === USER_SHARED_SKILLS_OWNER.instanceId
        ? USER_SHARED_SKILLS_TARGET
        : JSON.stringify([owner.adapterId, owner.instanceId])
      return { target, owner, ...(category ? { category } : {}) }
    }
  }
  throw new Error('target must be a valid target key or JSON {adapterId, instanceId}')
}

const routes: CliRoute[] = [
  {
    id: 'local-list',
    path: ['resources', 'local', 'list'],
    effect: 'read',
    summary: 'List the local resource library',
    options: [],
    output: { kind: 'table', path: 'catalog.resources', columns: ['id', 'name', 'category', 'revision'], metadata: ['catalog.revision'] },
    result: 'LocalState with catalog (revision, resources, applications), acquired, derived, published and subscriptions; JSON retains the full owner result.',
    schema: { type: 'object', properties: { catalog: { type: 'object', properties: { revision: { type: 'string' }, resources: { type: 'array', items: { type: 'object' } }, applications: { type: 'array', items: { type: 'object' } } } }, acquired: { type: 'array', items: { type: 'object' } }, derived: { type: 'array', items: { type: 'object' } }, published: { type: 'array', items: { type: 'object' } }, subscriptions: { type: 'array', items: { type: 'object' } }, applied: { type: 'array', items: { type: 'object' } } }, required: ['catalog'] },
    build: () => ({ action: 'local.list' }),
  },
  {
    id: 'catalog-list',
    path: ['resources', 'catalog', 'list'],
    effect: 'read',
    summary: 'Read the authorized shared resource acquisition page',
    options: [],
    output: { kind: 'table', path: 'items', columns: ['id', 'name', 'category', 'status', 'owner', 'visibility'], metadata: ['cards'] },
    result: 'SquareAcquisitionPage containing acquisition cards and their owner-provided availability and acquisition state.',
    schema: { type: 'object', properties: { contractVersion: { const: 1 }, guard: { const: 'acquisition-page-v1' }, items: { type: 'array', items: { type: 'object' } }, cards: { type: 'object' } }, required: ['contractVersion', 'guard', 'items', 'cards'] },
    build: () => ({ action: 'catalog.list', view: 'acquisition' }),
  },
  {
    id: 'catalog-get',
    path: ['resources', 'catalog', 'get'],
    effect: 'read',
    summary: 'Read one authorized shared resource with current version acquisition states',
    options: [{ name: 'resource', type: 'string', required: true, description: 'Exact published resource ID' }],
    output: { kind: 'table', path: 'items', columns: ['id', 'name', 'category', 'status', 'owner', 'visibility'], metadata: ['cards'] },
    result: 'SquareAcquisitionPage containing exactly the requested publication and its acquisition card.',
    schema: { type: 'object', properties: { contractVersion: { const: 1 }, guard: { const: 'acquisition-page-v1' }, items: { type: 'array', minItems: 1, maxItems: 1, items: { type: 'object' } }, cards: { type: 'object' } }, required: ['contractVersion', 'guard', 'items', 'cards'] },
    example: { resource: '11111111-1111-4111-8111-111111111111' },
    build: values => ({ action: 'resource.detail', id: nonEmptyText(values.resource, 'resource') }),
  },
  {
    id: 'market-list',
    path: ['resources', 'market', 'list'],
    effect: 'read',
    summary: 'Search the Skill or MCP market through resource acquisition',
    options: [
      { name: 'kind', type: 'string', description: 'Market kind: skill or mcp', required: true, enum: ['skill', 'mcp'] },
      { name: 'query', type: 'string', description: 'Search text' },
      { name: 'page', type: 'integer', description: 'Page number (defaults to 1)' },
      { name: 'limit', type: 'integer', description: 'Page size (defaults to 20)' },
    ],
    output: { kind: 'table', path: 'items', columns: ['id', 'name', 'version', 'acquisition.kind', 'acquisition.enabled', 'acquisition.reason'], metadata: ['state', 'message', 'page', 'pageSize', 'total'] },
    result: 'MarketAcquisitionPage with state, query, items and pagination; unavailable and unauthenticated remain explicit owner states.',
    schema: { type: 'object', properties: { contractVersion: { const: 1 }, guard: { const: 'acquisition-page-v1' }, state: { enum: ['ok', 'not-configured', 'unauthenticated', 'unavailable'] }, items: { type: 'array', items: { type: 'object' } }, page: { type: 'integer' }, pageSize: { type: 'integer' }, total: { type: 'integer' }, message: { type: 'string' } }, required: ['contractVersion', 'guard', 'state'] },
    example: { kind: 'skill' },
    build: values => {
      const page = values.page === undefined ? 1 : Number(values.page)
      const pageSize = values.limit === undefined ? 20 : Number(values.limit)
      if (!Number.isSafeInteger(page) || page < 1) throw new Error('page must be a positive integer')
      if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200) throw new Error('limit must be between 1 and 200')
      return {
        action: 'market.list',
        view: 'acquisition',
        kind: values.kind,
        ...(values.query !== undefined ? { keyword: values.query } : {}),
        page,
        pageSize,
      }
    },
  },
  {
    id: 'inspect',
    path: ['resources', 'inspect'],
    effect: 'read',
    summary: 'Inspect an exact published resource version and its dependencies',
    options: [
      { name: 'resource', type: 'string', description: 'Exact published resource ID', required: true },
      { name: 'version', type: 'string', description: 'Exact published version', required: true },
    ],
    output: { kind: 'table', columns: ['resource.id', 'resource.name', 'version', 'files'] },
    result: 'Array of exact resource dependency inspection entries; each entry includes resource, version and inspected files.',
    schema: { type: 'array', items: { type: 'object', properties: { resource: { type: 'object' }, version: { type: 'string' }, files: { type: 'array', items: { type: 'string' } } }, required: ['resource', 'version', 'files'] } },
    example: { resource: '11111111-1111-4111-8111-111111111111', version: '1.0.0' },
    build: values => ({
      action: 'resource.inspect',
      id: nonEmptyText(values.resource, 'resource'),
      version: nonEmptyText(values.version, 'version'),
    }),
  },
  {
    id: 'targets',
    path: ['resources', 'targets'],
    effect: 'read',
    summary: 'Read eligible application targets and conflicts for one local resource',
    options: [{ name: 'resource', type: 'string', description: 'Exact local resource ID', required: true }],
    output: { kind: 'table', path: 'targets', columns: ['owner.adapterId', 'owner.instanceId', 'name', 'disabledReason', 'rows'], metadata: ['catalogRevision', 'resourceRevision', 'eligibility'] },
    result: 'Owner-computed application target view, including revision, target ownership, required credentials/parameters and available row actions. This command does not apply a resource.',
    schema: { type: 'object', properties: { catalogRevision: { type: 'string' }, resourceRevision: { type: 'string' }, eligibility: { type: 'object' }, targets: { type: 'array', items: { type: 'object' } }, relations: { type: 'array', items: { type: 'object' } } }, required: ['catalogRevision', 'resourceRevision', 'eligibility', 'targets', 'relations'] },
    example: { resource: '11111111-1111-4111-8111-111111111111' },
    build: values => ({ action: 'local.apply-targets', localId: nonEmptyText(values.resource, 'resource') }),
  },
  {
    id: 'publications-list',
    path: ['resources', 'publications', 'list'],
    effect: 'read',
    summary: 'List manageable publications with their management revisions and available actions',
    options: [],
    output: { kind: 'table', path: 'cards', columns: ['publication.id', 'publication.name', 'publication.category', 'publication.status', 'managementRevision'] },
    result: 'PublicationManagementPage containing cards, managementRevision, per-version actions and owner/scope choices.',
    schema: { type: 'object', properties: { contractVersion: { const: 1 }, guard: { const: 'management-revision-v1' }, owners: { type: 'array' }, cards: { type: 'array' } }, required: ['contractVersion', 'guard', 'owners', 'cards'] },
    build: () => ({ action: 'publication.list', view: 'management' }),
  },
  {
    id: 'publications-options',
    path: ['resources', 'publications', 'options'],
    effect: 'read',
    summary: 'Read available publication owners, visibilities and groups for the current account',
    options: [],
    output: { kind: 'record' },
    result: 'PublishOptions with publications, owners and visible groups.',
    schema: { type: 'object', properties: { publications: { type: 'array' }, owners: { type: 'array' }, groups: { type: 'array' } }, required: ['publications', 'owners', 'groups'] },
    build: () => ({ action: 'publication.publish-options' }),
  },
  {
    id: 'get',
    path: ['resources', 'get'],
    effect: 'read',
    summary: 'Fetch one exact published resource version and its verified package bundle without installing locally',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact published resource ID' },
      { name: 'version', type: 'string', required: true, description: 'Exact published version' },
    ],
    output: { kind: 'record', path: 'resource' },
    result: 'Object containing published resource metadata and its verified ResourcePackage bundle.',
    schema: { type: 'object', properties: { resource: { type: 'object' }, bundle: { type: 'object' } }, required: ['resource', 'bundle'] },
    example: { resource: '11111111-1111-4111-8111-111111111111', version: '1.0.0' },
    build: values => ({
      action: 'resource.get',
      id: nonEmptyText(values.resource, 'resource'),
      version: nonEmptyText(values.version, 'version'),
    }),
  },
  {
    id: 'acquisitions-list',
    path: ['resources', 'acquisitions', 'list'],
    effect: 'read',
    summary: 'List account acquisition history with restore eligibility and acquisition revisions',
    options: [],
    output: { kind: 'table', path: 'rows', columns: ['key', 'record.name', 'record.category', 'record.version', 'record.status', 'restore.enabled', 'acquisitionRevision'] },
    result: 'RestoreHistoryPage with rows containing key, acquisitionRevision, record and restore eligibility.',
    schema: { type: 'object', properties: { contractVersion: { const: 1 }, guard: { const: 'acquisition-revision-v1' }, rows: { type: 'array' } }, required: ['contractVersion', 'guard', 'rows'] },
    build: () => ({ action: 'acquisition.list', view: 'restore' }),
  },
  {
    id: 'check-update',
    path: ['resources', 'check-update'],
    effect: 'read',
    summary: 'Check whether a newer remote version is available for a local acquired or subscribed resource',
    options: [{ name: 'resource', type: 'string', required: true, description: 'Exact local resource ID' }],
    output: { kind: 'record' },
    result: 'UpdateCheck describing state (same, available, unsupported, blocked, source-unavailable, no-version) and next updateBasis when available.',
    schema: { type: 'object', properties: { state: { type: 'string' }, recordedVersion: { type: 'string' }, targetVersion: { type: 'string' }, next: { type: 'object' }, message: { type: 'string' } }, required: ['state'] },
    example: { resource: '11111111-1111-4111-8111-111111111111' },
    build: values => ({ action: 'resource.check-update', localId: nonEmptyText(values.resource, 'resource') }),
  },
  {
    id: 'remove-plan',
    path: ['resources', 'remove-plan'],
    effect: 'read',
    summary: 'Inspect the removal plan, revisions and active applications before removing a local resource',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact local resource ID' },
      { name: 'account-cleanup', type: 'string', enum: ['current-account', 'skip'], description: 'Use the same account cleanup mode as remove or remove-cascade. Default: current-account.' },
    ],
    output: { kind: 'record' },
    result: 'ResourceRemovalPlan with revision, resourceRevision, operation, hasRecoverableSource and active application unapply plans.',
    schema: { type: 'object', properties: { resourceId: { type: 'string' }, resourceName: { type: 'string' }, resourceRevision: { type: 'string' }, revision: { type: 'string' }, operation: { enum: ['remove', 'unshare'] }, applications: { type: 'array' } }, required: ['resourceId', 'resourceRevision', 'revision', 'operation', 'applications'] },
    example: { resource: '11111111-1111-4111-8111-111111111111' },
    build: values => ({ action: 'local.remove-plan', localId: nonEmptyText(values.resource, 'resource'), accountCleanup: { mode: values['account-cleanup'] ?? 'current-account' } }),
  },
  {
    id: 'unapply-plan',
    path: ['resources', 'unapply-plan'],
    effect: 'read',
    summary: 'Compute the two-phase unapply plan and plan key for one resource application',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact local resource ID' },
      { name: 'target', type: 'string', required: true, description: 'Target key string or JSON {adapterId, instanceId}' },
      { name: 'native-id', type: 'string', required: true, description: 'Exact native entry ID from application relation' },
      { name: 'mcp-binding-id', type: 'string', description: 'MCP binding ID from the application relation' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Current catalog revision from resources local list' },
    ],
    output: { kind: 'record' },
    result: 'UnapplyPlan with policy, key (for --expected-plan-key) and optional unreachable diagnostic.',
    schema: { type: 'object', properties: { resourceId: { type: 'string' }, target: { type: 'string' }, nativeId: { type: 'string' }, revision: { type: 'string' }, key: { type: 'string' }, policy: { type: 'object' } }, required: ['resourceId', 'target', 'nativeId', 'revision', 'key', 'policy'] },
    example: { resource: '11111111-1111-4111-8111-111111111111', target: '["chrys","/opt/icode"]', 'native-id': 'default/mcp/demo', 'expected-revision': '0'.repeat(64) },
    build: values => {
      const resolved = resolveApplicationTarget(values.target)
      return {
        action: 'local.unapply-plan',
        ...(values['mcp-binding-id'] !== undefined ? { mcpBindingId: nonEmptyText(values['mcp-binding-id'], 'mcp-binding-id') } : {}),
        localId: nonEmptyText(values.resource, 'resource'),
        target: resolved.target,
        nativeId: nonEmptyText(values['native-id'], 'native-id'),
        expectedRevision: nonEmptyText(values['expected-revision'], 'expected-revision'),
      }
    },
  },
  {
    id: 'local-create-model',
    path: ['resources', 'local', 'create-model'],
    effect: 'write',
    summary: 'Create a local iCode model resource in the resource library',
    options: [
      { name: 'input', type: 'string', required: true, description: 'JSON {name, provider, modelId, baseUrl?, apiKey?, description?} (also supports --input-file)' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Created SharedConfigurationResource model entry.',
    schema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, category: { const: 'model' }, revision: { type: 'string' } }, required: ['id', 'name', 'category', 'revision'] },
    example: { input: '{"name":"my-model","provider":"openai","modelId":"gpt-4o"}', 'operation-id': 'create-model-1' },
    build: values => ({ action: 'local.create-model', model: parseJsonObject(values.input, 'input') }),
  },
  {
    id: 'local-update-model',
    path: ['resources', 'local', 'update-model'],
    effect: 'write',
    summary: 'Update a locally created iCode model resource',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact local model resource ID' },
      { name: 'input', type: 'string', required: true, description: 'JSON {name, provider, modelId, baseUrl?, apiKey?, description?} (also supports --input-file)' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Updated SharedConfigurationResource model entry.',
    schema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, category: { const: 'model' }, revision: { type: 'string' } }, required: ['id', 'name', 'category', 'revision'] },
    example: { resource: '11111111-1111-4111-8111-111111111111', input: '{"name":"my-model","provider":"openai","modelId":"gpt-4.1"}', 'operation-id': 'update-model-1' },
    build: values => ({
      action: 'local.update-model',
      localId: nonEmptyText(values.resource, 'resource'),
      model: parseJsonObject(values.input, 'input'),
    }),
  },
  {
    id: 'local-skill-files',
    path: ['resources', 'local', 'skill-files'],
    effect: 'write',
    summary: 'Choose local Skill files before copying or publishing',
    options: [
      { name: 'stage', type: 'string', required: true, enum: ['open', 'review', 'retry', 'preview', 'cancel'], description: 'Open a copy, review paths, retry a link, preview a segment or cancel' },
      { name: 'input', type: 'string', required: true, description: 'JSON for open {localId, revision}, review {operationId, paths}, retry {operationId, paths, path}, preview {operationId, path, offset} or cancel {operationId}' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'File choices, a review key and warnings, a refreshed listing, a preview segment or cancellation. For publishing start with resources publish prepare --stage selection.',
    schema: { type: 'object', properties: { operationId: { type: 'string' }, selected: { type: 'array' }, key: { type: 'string' }, risks: { type: 'array' } } },
    example: { stage: 'open', input: JSON.stringify({ localId: '11111111-1111-4111-8111-111111111111', revision: 'a'.repeat(64) }), 'operation-id': 'open-copy' },
    build: values => {
      const input = parseJsonObject(values.input, 'input')
      rejectKeys(input, ['action'], 'input')
      return { action: 'local.skill-files.' + values.stage, ...input }
    },
  },
  {
    id: 'local-skill-source',
    path: ['resources', 'local', 'skill-source'],
    effect: 'write',
    summary: 'Review and explicitly confirm changes to a Skill source before publication',
    options: [
      { name: 'stage', type: 'string', required: true, enum: ['review', 'confirm', 'cancel'], description: 'Review source changes, confirm the update or cancel' },
      { name: 'session', type: 'string', required: true, description: 'Unique 32-character lowercase hexadecimal ID for this review and confirmation' },
      { name: 'input', type: 'string', required: true, description: 'JSON {identity, localId, revision} for review or {identity, operationId} for confirm and cancel. Use the identity from publish options.' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Source changes, affected paths and local warnings, or the updated card identity. Confirmation never publishes.',
    schema: { type: 'object', properties: { state: { type: 'string' }, operationId: { type: 'string' }, localId: { type: 'string' }, revision: { type: 'string' } } },
    example: { stage: 'review', session: 'a'.repeat(32), input: JSON.stringify({ identity: null, localId: '11111111-1111-4111-8111-111111111111', revision: 'a'.repeat(64) }), 'operation-id': 'review-source' },
    build: values => {
      const input = parseJsonObject(values.input, 'input')
      const review = values.stage === 'review'
      if (Object.keys(input).sort().join() !== (review ? 'identity,localId,revision' : 'identity,operationId')) throw new Error('Invalid Skill source review fields')
      return { action: 'local.discovery.source.' + values.stage, discoveryIdentity: input.identity, discoveryPage: values.session,
        ...(review ? { localId: input.localId, revision: input.revision, relocate: false } : { operationId: input.operationId }) }
    },
  },
  {
    id: 'local-copy',
    path: ['resources', 'local', 'copy'],
    effect: 'write',
    summary: 'Create an editable local copy of an existing local resource',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact local resource ID to copy' },
      { name: 'name', type: 'string', required: true, description: 'Name for the new local copy' },
      { name: 'input', type: 'string', description: 'Reviewed Skill selection JSON {operationId, paths, key, confirmCredentials?} from resources local skill-files' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'LocalCopyResult with state (completed|partial), resource, catalog and warnings.',
    schema: { type: 'object', properties: { state: { enum: ['completed', 'partial'] }, resource: { type: 'object' }, warnings: { type: 'array' } }, required: ['state', 'resource', 'warnings'] },
    example: { resource: '11111111-1111-4111-8111-111111111111', name: 'my-copy', 'operation-id': 'copy-1' },
    build: values => ({
      action: 'local.copy',
      ...(values.input !== undefined ? { selection: parseJsonObject(values.input, 'input') } : {}),
      localId: nonEmptyText(values.resource, 'resource'),
      name: nonEmptyText(values.name, 'name'),
    }),
  },
  {
    id: 'apply',
    path: ['resources', 'apply'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Apply a local resource to a target Agent instance or shared Skills root with CAS revision check',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact local resource ID' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Catalog revision returned by resources targets or resources local list' },
      { name: 'target', type: 'string', description: 'JSON target {owner:{adapterId,instanceId,environment:"local"},category,applicationTarget?,applicationRecord?}' },
      { name: 'input', type: 'string', description: 'JSON apply payload {owner,category,applicationTarget?,applicationRecord?,credentials?,parameters?,expectedNativeId?,expectedTargetKey?,confirmedOverwrite?} (also supports --input-file)' },
      { name: 'expected-native-id', type: 'string', description: 'Expected existing native entry ID when synchronizing an existing application' },
      { name: 'expected-binding-id', type: 'string', description: 'Expected binding ID from the MCP synchronization row' },
      { name: 'expected-target-key', type: 'string', description: 'Required with --confirm-overwrite for every resource category; pass targetKey from the inspected overwrite receipt unchanged' },
      { name: 'confirm-overwrite', type: 'boolean', description: 'Confirm the inspected overwrite receipt with --expected-target-key; changed target content or location rejects the write and requires a fresh confirmation' },
      { name: 'credentials', type: 'string', description: 'JSON object mapping credential placeholder names to values' },
      { name: 'parameters', type: 'string', description: 'JSON object mapping local parameter placeholder names to values' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'LocalApplyResult: either {overwrite: true, nativeId, targetKey, conflict?} requiring confirmation with that targetKey, or {nativeId, appliedRevision, target, applicationRecord?}.',
    schema: { type: 'object' },
    example: { resource: '11111111-1111-4111-8111-111111111111', 'expected-revision': '0'.repeat(64), target: '{"owner":{"adapterId":"user-shared-skills","instanceId":"user-shared-skills","environment":"local"},"category":"skill"}', 'operation-id': 'apply-1' },
    build: values => {
      const fromInput = values.input !== undefined ? parseJsonObject(values.input, 'input') : {}
      const fromTarget = values.target !== undefined ? parseJsonObject(values.target, 'target') : {}
      rejectKeys(fromInput, ['action', 'localId', 'expectedRevision'], 'input')
      rejectKeys(fromTarget, ['action', 'localId', 'expectedRevision'], 'target')
      const merged = { ...fromInput, ...fromTarget }
      const rawOwner = (merged.owner && typeof merged.owner === 'object' && !Array.isArray(merged.owner))
        ? merged.owner as Record<string, unknown>
        : (typeof merged.adapterId === 'string' && typeof merged.instanceId === 'string')
          ? { adapterId: merged.adapterId, instanceId: merged.instanceId, environment: merged.environment ?? 'local' }
          : undefined
      if (!rawOwner || typeof rawOwner.adapterId !== 'string' || !rawOwner.adapterId || typeof rawOwner.instanceId !== 'string' || !rawOwner.instanceId || rawOwner.environment !== 'local') {
        throw new Error('Specify a valid owner {adapterId, instanceId, environment: "local"} via --target or --input')
      }
      const category = nonEmptyText(merged.category, 'category')
      const credentials = values.credentials !== undefined
        ? parseStringRecord(values.credentials, 'credentials')
        : fromInput.credentials !== undefined ? parseStringRecord(JSON.stringify(fromInput.credentials), 'input.credentials') : {}
      const parameters = values.parameters !== undefined
        ? parseStringRecord(values.parameters, 'parameters')
        : fromInput.parameters !== undefined ? parseStringRecord(JSON.stringify(fromInput.parameters), 'input.parameters') : {}
      const expectedNativeId = values['expected-native-id'] ?? fromInput.expectedNativeId
      const expectedBindingId = values['expected-binding-id'] ?? fromInput.expectedBindingId
      const expectedTargetKey = values['expected-target-key'] ?? fromInput.expectedTargetKey
      const applicationTarget = merged.applicationTarget
      const applicationRecord = merged.applicationRecord
      const confirmedOverwrite = values['confirm-overwrite'] === true || fromInput.confirmedOverwrite === true
      return {
        action: 'local.apply',
        localId: nonEmptyText(values.resource, 'resource'),
        owner: { adapterId: rawOwner.adapterId, instanceId: rawOwner.instanceId, environment: 'local' },
        category,
        credentials,
        parameters,
        expectedRevision: nonEmptyText(values['expected-revision'], 'expected-revision'),
        ...(applicationTarget !== undefined ? { applicationTarget } : {}),
        ...(expectedNativeId !== undefined ? { expectedNativeId } : {}),
        ...(expectedBindingId !== undefined ? { expectedBindingId: nonEmptyText(expectedBindingId, 'expected-binding-id') } : {}),
        ...(expectedTargetKey !== undefined ? { expectedTargetKey } : {}),
        ...(confirmedOverwrite ? { confirmedOverwrite: true } : {}),
        ...(applicationRecord !== undefined ? { applicationRecord } : {}),
      }
    },
  },
  {
    id: 'unapply',
    path: ['resources', 'unapply'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Execute a planned two-phase unapply of a resource from a target',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact local resource ID' },
      { name: 'target', type: 'string', required: true, description: 'Target key string or JSON {adapterId, instanceId}' },
      { name: 'native-id', type: 'string', required: true, description: 'Exact native entry ID' },
      { name: 'mcp-binding-id', type: 'string', description: 'MCP binding ID from the application relation' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Catalog revision returned by resources unapply-plan' },
      { name: 'expected-plan-key', type: 'string', description: 'Plan key returned by resources unapply-plan to guard against plan drift' },
      { name: 'allow-unreachable', type: 'boolean', description: 'Confirm record-only rescue when target is unreachable' },
      { name: 'confirm-handover', type: 'boolean', description: '确认结束预览中的本次 MCP 交接，保留连接' },
      { name: 'confirm-modified', type: 'boolean', description: 'Confirm removal of a modified managed MCP connection or Skill' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'UnapplyResult with status (completed|plan-changed|confirmation-required|failed), effects and binding state.',
    schema: { type: 'object', properties: { status: { enum: ['completed', 'plan-changed', 'confirmation-required', 'failed'] }, effects: { type: 'array' }, binding: { type: 'string' } }, required: ['status', 'effects', 'binding'] },
    example: { resource: '11111111-1111-4111-8111-111111111111', target: 'user-shared-skills', 'native-id': 'skill/demo', 'expected-revision': '0'.repeat(64), 'operation-id': 'unapply-1' },
    build: values => {
      const resolved = resolveApplicationTarget(values.target)
      return {
        action: 'local.unapply',
        ...(values['mcp-binding-id'] !== undefined ? { mcpBindingId: nonEmptyText(values['mcp-binding-id'], 'mcp-binding-id') } : {}),
        localId: nonEmptyText(values.resource, 'resource'),
        target: resolved.target,
        nativeId: nonEmptyText(values['native-id'], 'native-id'),
        expectedRevision: nonEmptyText(values['expected-revision'], 'expected-revision'),
        ...(resolved.owner ? { owner: resolved.owner } : {}),
        ...(values['expected-plan-key'] !== undefined ? { expectedPlanKey: nonEmptyText(values['expected-plan-key'], 'expected-plan-key') } : {}),
        ...(values['allow-unreachable'] === true ? { allowUnreachable: true } : {}),
        ...(values['confirm-handover'] === true ? { confirmHandover: true } : {}),
        ...(values['confirm-modified'] === true ? { confirmModified: true } : {}),
      }
    },
  },
  {
    id: 'unbind',
    path: ['resources', 'unbind'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Unbind a recorded application link without deleting native files',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact local resource ID' },
      { name: 'target', type: 'string', required: true, description: 'Target key string or JSON {target|adapterId/instanceId, category?}' },
      { name: 'native-id', type: 'string', required: true, description: 'Exact native entry ID' },
      { name: 'mcp-binding-id', type: 'string', description: 'MCP binding ID from the application relation' },
      { name: 'category', type: 'string', enum: ['agent', 'model', 'skill', 'mcp', 'hook', 'plugin'], description: 'Resource category (optional when provided inside --target JSON)' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Catalog revision returned by resources local list' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Updated ConfigurationCatalog after removing the application link.',
    schema: { type: 'object', properties: { revision: { type: 'string' }, resources: { type: 'array' }, applications: { type: 'array' } }, required: ['resources', 'applications'] },
    example: { resource: '11111111-1111-4111-8111-111111111111', target: '["chrys","/opt/icode"]', 'native-id': 'default/mcp/demo', category: 'mcp', 'expected-revision': '0'.repeat(64), 'operation-id': 'unbind-1' },
    build: values => {
      const resolved = resolveApplicationTarget(values.target)
      const category = nonEmptyText(values.category ?? resolved.category, 'category')
      return {
        action: 'local.unbind',
        ...(values['mcp-binding-id'] !== undefined ? { mcpBindingId: nonEmptyText(values['mcp-binding-id'], 'mcp-binding-id') } : {}),
        resourceId: nonEmptyText(values.resource, 'resource'),
        target: resolved.target,
        category,
        nativeId: nonEmptyText(values['native-id'], 'native-id'),
        expectedRevision: nonEmptyText(values['expected-revision'], 'expected-revision'),
      }
    },
  },
  {
    id: 'remove',
    path: ['resources', 'remove'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Remove a local resource from the library with catalog and resource revision checks',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact local resource ID' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Catalog revision returned by resources remove-plan' },
      { name: 'expected-resource-revision', type: 'string', required: true, description: 'Resource revision returned by resources remove-plan' },
      { name: 'expected-content-key', type: 'string', description: 'Content snapshot key returned by resources remove-plan; confirms removal of that exact snapshot' },
      { name: 'mcp-removal', type: 'string', description: 'MCP only: JSON {plan: <mcp from remove-plan>, deleteIds: []}. Only include installation IDs you explicitly intend to delete.' },
      { name: 'account-cleanup', type: 'string', enum: ['current-account', 'skip'], description: 'Account history cleanup mode: current-account (default) or skip' },
      { name: 'skip-reason', type: 'string', description: 'Explicit reason required when --account-cleanup skip is used' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Updated ConfigurationCatalog with optional account-history cleanup warnings.',
    schema: { type: 'object', properties: { revision: { type: 'string' }, resources: { type: 'array' }, applications: { type: 'array' }, warnings: { type: 'array' } }, required: ['resources', 'applications'] },
    example: { resource: '11111111-1111-4111-8111-111111111111', 'expected-revision': '0'.repeat(64), 'expected-resource-revision': '1'.repeat(64), 'account-cleanup': 'skip', 'skip-reason': 'retain account history', 'operation-id': 'remove-1' },
    build: values => {
      const mode = String(values['account-cleanup'] ?? 'current-account')
      if (mode === 'current-account' && values['skip-reason'] !== undefined) {
        throw new Error('--skip-reason is only valid with --account-cleanup skip')
      }
      const accountCleanup = mode === 'skip'
        ? { mode: 'skip', reason: nonEmptyText(values['skip-reason'], 'skip-reason') }
        : { mode: 'current-account' }
      return {
        action: 'local.remove',
        ...(values['mcp-removal'] !== undefined ? { mcpRemoval: parseJsonObject(values['mcp-removal'], 'mcp-removal') } : {}),
        localId: nonEmptyText(values.resource, 'resource'),
        expectedRevision: nonEmptyText(values['expected-revision'], 'expected-revision'),
        expectedResourceRevision: nonEmptyText(values['expected-resource-revision'], 'expected-resource-revision'),
        ...(values['expected-content-key'] !== undefined ? { expectedContentKey: nonEmptyText(values['expected-content-key'], 'expected-content-key') } : {}),
        accountCleanup,
      }
    },
  },
  {
    id: 'remove-cascade',
    path: ['resources', 'remove-cascade'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Unapply active resource applications in sequence and remove the local resource with CAS checks',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact local resource ID' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Catalog revision returned by resources remove-plan' },
      { name: 'expected-resource-revision', type: 'string', required: true, description: 'Resource revision returned by resources remove-plan' },
      { name: 'expected-content-key', type: 'string', description: 'Content snapshot key returned by resources remove-plan; confirms removal of that exact snapshot' },
      { name: 'mcp-removal', type: 'string', description: 'MCP only: JSON {plan: <mcp from remove-plan>, deleteIds: []}. Only include installation IDs you explicitly intend to delete.' },
      { name: 'applications', type: 'string', description: 'JSON array of {target, nativeId, mcpBindingId?, expectedPlanKey?, allowUnreachable?, confirmModified?, confirmHandover?} from resources remove-plan' },
      { name: 'input', type: 'string', description: 'Optional JSON {applications?, accountCleanup?, mcpRemoval?} (also supports --input-file)' },
      { name: 'account-cleanup', type: 'string', enum: ['current-account', 'skip'], description: 'Account history cleanup mode: current-account (default) or skip' },
      { name: 'skip-reason', type: 'string', description: 'Explicit reason required when --account-cleanup skip is used' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'RemoveCascadeResult: {removed: true, state: "removed", unapplied, currentRevision, catalog, warnings?} or explicit {removed: false, state: "unapply-blocked"|"partial-failure", unapplied, remaining, currentRevision, blocked|error}.',
    schema: { type: 'object', properties: { removed: { type: 'boolean' }, state: { enum: ['removed', 'unapply-blocked', 'partial-failure'] }, unapplied: { type: 'array' }, remaining: { type: 'array' }, currentRevision: { type: 'string' }, warnings: { type: 'array' } }, required: ['removed', 'state', 'unapplied', 'currentRevision'] },
    example: { resource: '11111111-1111-4111-8111-111111111111', 'expected-revision': '0'.repeat(64), 'expected-resource-revision': '1'.repeat(64), applications: '[{"target":"user-shared-skills","nativeId":"skill/demo","expectedPlanKey":"plan-1"}]', 'account-cleanup': 'skip', 'skip-reason': 'retain account history', 'operation-id': 'remove-cascade-1' },
    build: values => {
      const extra = values.input !== undefined ? parseJsonObject(values.input, 'input') : {}
      rejectKeys(extra, ['action', 'localId', 'expectedRevision', 'expectedResourceRevision'], 'input')
      const allowed = new Set(['applications', 'accountCleanup', 'mcpRemoval'])
      if (values['mcp-removal'] !== undefined && extra.mcpRemoval !== undefined) throw new Error('Specify mcpRemoval only once')
      const mcpRemoval = values['mcp-removal'] === undefined ? extra.mcpRemoval : parseJsonObject(values['mcp-removal'], 'mcp-removal')
      for (const key of Object.keys(extra)) if (!allowed.has(key)) throw new Error(`Unsupported remove-cascade input field: ${key}`)
      if (values.applications !== undefined && extra.applications !== undefined) {
        throw new Error('Specify applications via --applications or --input, not both')
      }
      const rawApplications: unknown = values.applications !== undefined ? JSON.parse(String(values.applications)) : extra.applications
      if (!Array.isArray(rawApplications)) throw new Error('applications must be a JSON array')
      const applications = rawApplications.map((item, index) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`applications[${index}] must be a JSON object`)
        const step = item as Record<string, unknown>
        const allowedStep = new Set(['target', 'nativeId', 'mcpBindingId', 'expectedPlanKey', 'owner', 'allowUnreachable', 'confirmModified', 'confirmHandover'])
        for (const key of Object.keys(step)) if (!allowedStep.has(key)) throw new Error(`Unsupported applications[${index}] field: ${key}`)
        const resolved = typeof step.target === 'string' && step.target.trim()
          ? resolveApplicationTarget(step.target)
          : step.owner !== undefined
            ? resolveApplicationTarget(JSON.stringify({ owner: step.owner }))
            : (() => { throw new Error(`applications[${index}].target must be a non-empty string`) })()
        const nativeId = nonEmptyText(step.nativeId, `applications[${index}].nativeId`)
        if (step.expectedPlanKey !== undefined) nonEmptyText(step.expectedPlanKey, `applications[${index}].expectedPlanKey`)
        if (step.allowUnreachable !== undefined && typeof step.allowUnreachable !== 'boolean') throw new Error(`applications[${index}].allowUnreachable must be boolean`)
        if (step.confirmHandover !== undefined && typeof step.confirmHandover !== 'boolean') throw new Error('confirmHandover must be boolean')
        if (step.confirmModified !== undefined && typeof step.confirmModified !== 'boolean') throw new Error(`applications[${index}].confirmModified must be boolean`)
        return {
          target: resolved.target,
          nativeId,
          ...(step.mcpBindingId !== undefined ? { mcpBindingId: nonEmptyText(step.mcpBindingId, 'mcpBindingId') } : {}),
          ...(resolved.owner ? { owner: resolved.owner } : {}),
          ...(step.expectedPlanKey !== undefined ? { expectedPlanKey: step.expectedPlanKey } : {}),
          ...(step.allowUnreachable === true ? { allowUnreachable: true } : {}),
          ...(step.confirmHandover === true ? { confirmHandover: true } : {}),
          ...(step.confirmModified === true ? { confirmModified: true } : {}),
        }
      })
      if (extra.accountCleanup !== undefined && (values['account-cleanup'] !== undefined || values['skip-reason'] !== undefined)) {
        throw new Error('Specify accountCleanup via flags or --input, not both')
      }
      let accountCleanup: Record<string, unknown>
      if (extra.accountCleanup !== undefined) {
        if (!extra.accountCleanup || typeof extra.accountCleanup !== 'object' || Array.isArray(extra.accountCleanup)) {
          throw new Error('input.accountCleanup must be a JSON object')
        }
        accountCleanup = extra.accountCleanup as Record<string, unknown>
      } else {
        const mode = String(values['account-cleanup'] ?? 'current-account')
        if (mode === 'current-account' && values['skip-reason'] !== undefined) {
          throw new Error('--skip-reason is only valid with --account-cleanup skip')
        }
        accountCleanup = mode === 'skip'
          ? { mode: 'skip', reason: nonEmptyText(values['skip-reason'], 'skip-reason') }
          : { mode: 'current-account' }
      }
      return {
        action: 'local.remove-cascade',
        ...(mcpRemoval !== undefined ? { mcpRemoval } : {}),
        localId: nonEmptyText(values.resource, 'resource'),
        expectedRevision: nonEmptyText(values['expected-revision'], 'expected-revision'),
        expectedResourceRevision: nonEmptyText(values['expected-resource-revision'], 'expected-resource-revision'),
        ...(values['expected-content-key'] !== undefined ? { expectedContentKey: nonEmptyText(values['expected-content-key'], 'expected-content-key') } : {}),
        applications,
        accountCleanup,
      }
    },
  },
  {
    id: 'skill-work-sync',
    path: ['resources', 'skill', 'work-sync'],
    effect: 'write',
    summary: 'Sync a verified work-pinned shared Skill into the shared user Agents directory',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact published Skill resource ID' },
      { name: 'version', type: 'string', required: true, description: 'Exact pinned Skill version' },
      { name: 'sha256', type: 'string', required: true, description: 'Expected 64-hex package SHA-256 digest' },
      { name: 'confirmed', type: 'boolean', required: true, description: 'Explicit user confirmation (must be true)' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Work Skill sync receipt for ~/.agents/skills.',
    schema: { type: 'object' },
    example: { resource: '11111111-1111-4111-8111-111111111111', version: '1.0.0', sha256: 'a'.repeat(64), confirmed: true, 'operation-id': 'work-sync-1' },
    build: values => {
      if (values.confirmed !== true) throw new Error('--confirmed must be true to sync a work-bound Skill')
      return {
        action: 'skill.work-sync',
        resourceId: nonEmptyText(values.resource, 'resource'),
        version: nonEmptyText(values.version, 'version'),
        sha256: nonEmptyText(values.sha256, 'sha256'),
        confirmed: true,
      }
    },
  },
  {
    id: 'obtain',
    path: ['resources', 'obtain'],
    effect: 'write',
    summary: 'Obtain a published resource version from the shared catalog into the local library',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact published resource ID' },
      { name: 'version', type: 'string', description: 'Target published version (optional if supplied by --input updateBasis.targetVersion)' },
      { name: 'input', type: 'string', description: 'Optional JSON {conflictResolution?, updateBasis?} for structured conflict resolution or updates (also supports --input-file)' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'AcquisitionResult with state (ok|conflict|partial|unconfirmed), copies, warnings and conflict basis when state is conflict.',
    schema: { type: 'object', properties: { contractVersion: { const: 1 }, guard: { const: 'acquisition-v1' }, state: { enum: ['ok', 'conflict', 'partial', 'unconfirmed'] } }, required: ['contractVersion', 'guard', 'state'] },
    example: { resource: '11111111-1111-4111-8111-111111111111', version: '1.0.0', 'operation-id': 'obtain-1' },
    build: values => {
      const extra = values.input !== undefined ? parseJsonObject(values.input, 'input') : {}
      if (Object.hasOwn(extra, 'force')) throw new Error('不再接受裸 force，请重新获取冲突范围并确认覆盖')
      rejectKeys(extra, ['action', 'id'], 'input')
      const allowed = new Set(['conflictResolution', 'updateBasis'])
      for (const key of Object.keys(extra)) if (!allowed.has(key)) throw new Error(`Unsupported obtain input field: ${key}`)
      const updateBasis = extra.updateBasis as { targetVersion?: unknown } | undefined
      const version = nonEmptyText(values.version ?? updateBasis?.targetVersion, 'version')
      return {
        action: 'resource.obtain',
        id: nonEmptyText(values.resource, 'resource'),
        version,
        ...(extra.conflictResolution !== undefined ? { conflictResolution: extra.conflictResolution } : {}),
        ...(extra.updateBasis !== undefined ? { updateBasis: extra.updateBasis } : {}),
      }
    },
  },
  {
    id: 'subscribe',
    path: ['resources', 'subscribe'],
    effect: 'write',
    summary: 'Subscribe to an enterprise Skill or MCP market entry into the local library',
    options: [
      { name: 'kind', type: 'string', required: true, enum: ['mcp', 'skill'], description: 'Market kind: mcp or skill' },
      { name: 'id', type: 'string', required: true, description: 'Market entry remoteId' },
      { name: 'skill-id', type: 'string', description: 'Skill package skillId from market list (for --kind skill)' },
      { name: 'publisher-id', type: 'string', description: 'MCP publisherId from market list (for --kind mcp)' },
      { name: 'version', type: 'string', description: 'Optional pinned market version' },
      { name: 'input', type: 'string', description: 'Optional JSON {skillId?, publisherId?, version?, conflictResolution?, updateBasis?} (also supports --input-file)' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'AcquisitionResult with state (ok|conflict|partial|unconfirmed), warnings and structured conflict basis when needed.',
    schema: { type: 'object', properties: { contractVersion: { const: 1 }, guard: { const: 'acquisition-v1' }, state: { enum: ['ok', 'conflict', 'partial', 'unconfirmed'] } }, required: ['contractVersion', 'guard', 'state'] },
    example: { kind: 'skill', id: 'remote-1', 'skill-id': 'skill-1', 'operation-id': 'sub-1' },
    build: values => {
      const extra = values.input !== undefined ? parseJsonObject(values.input, 'input') : {}
      if (Object.hasOwn(extra, 'force')) throw new Error('不再接受裸 force，请重新获取冲突范围并确认覆盖')
      rejectKeys(extra, ['action', 'kind', 'remoteId'], 'input')
      const allowed = new Set(['skillId', 'publisherId', 'version', 'conflictResolution', 'updateBasis'])
      for (const key of Object.keys(extra)) if (!allowed.has(key)) throw new Error(`Unsupported subscribe input field: ${key}`)
      const skillId = values['skill-id'] ?? extra.skillId
      const publisherId = values['publisher-id'] ?? extra.publisherId
      const version = values.version ?? extra.version
      return {
        action: 'resource.subscribe',
        kind: values.kind,
        remoteId: nonEmptyText(values.id, 'id'),
        ...(skillId !== undefined ? { skillId } : {}),
        ...(publisherId !== undefined ? { publisherId } : {}),
        ...(version !== undefined ? { version } : {}),
        ...(extra.conflictResolution !== undefined ? { conflictResolution: extra.conflictResolution } : {}),
        ...(extra.updateBasis !== undefined ? { updateBasis: extra.updateBasis } : {}),
      }
    },
  },
  {
    id: 'acquisitions-restore',
    path: ['resources', 'acquisitions', 'restore'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Restore a resource from account acquisition history with revision check',
    options: [
      { name: 'key', type: 'string', required: true, description: 'Exact acquisition history key from resources acquisitions list' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Exact acquisitionRevision from resources acquisitions list' },
      { name: 'input', type: 'string', description: 'Optional JSON {conflictResolution} for structured conflict resolution (also supports --input-file)' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'RestoreResult with state (ok|conflict|partial|unconfirmed|failed) and warnings.',
    schema: { type: 'object', properties: { state: { enum: ['ok', 'conflict', 'partial', 'unconfirmed', 'failed'] } }, required: ['state'] },
    example: { key: 'shared:11111111-1111-4111-8111-111111111111', 'expected-revision': 'v1:' + '0'.repeat(64), 'operation-id': 'restore-1' },
    build: values => {
      const extra = values.input !== undefined ? parseJsonObject(values.input, 'input') : {}
      if (Object.hasOwn(extra, 'force')) throw new Error('不再接受裸 force，请重新获取冲突范围并确认覆盖')
      rejectKeys(extra, ['action', 'key', 'expectedAcquisitionRevision'], 'input')
      const allowed = new Set(['conflictResolution'])
      for (const key of Object.keys(extra)) if (!allowed.has(key)) throw new Error(`Unsupported restore input field: ${key}`)
      return {
        action: 'acquisition.restore',
        key: nonEmptyText(values.key, 'key'),
        expectedAcquisitionRevision: nonEmptyText(values['expected-revision'], 'expected-revision'),
        ...(extra.conflictResolution !== undefined ? { conflictResolution: extra.conflictResolution } : {}),
      }
    },
  },
  {
    id: 'market-login',
    path: ['resources', 'market', 'login'],
    effect: 'write',
    summary: 'Authenticate to the enterprise MCP or Skill market',
    options: [
      { name: 'kind', type: 'string', required: true, enum: ['mcp', 'skill'], description: 'Market kind: mcp or skill' },
      { name: 'account', type: 'string', required: true, description: 'Market account name' },
      { name: 'password', type: 'string', required: true, secret: true, description: 'Market account password (must be passed via --password-env <ENV_VAR>)' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Market login result from the enterprise market provider.',
    schema: { type: 'object' },
    example: { kind: 'skill', account: 'alice', 'operation-id': 'login-1' },
    build: values => ({
      action: 'market.login',
      kind: values.kind,
      account: nonEmptyText(values.account, 'account'),
      password: nonEmptyText(values.password, 'password'),
    }),
  },
  {
    id: 'publish-prepare',
    path: ['resources', 'publish', 'prepare'],
    effect: 'write',
    summary: 'Prepare publishing options, file metadata or a bounded file preview for a local resource',
    options: [
      { name: 'resource', type: 'string', description: 'Exact local resource ID' },
      { name: 'stage', type: 'string', enum: ['options', 'selection', 'content', 'file'], description: 'Choose options, list Skill files with selection, review content or read a file segment' },
      { name: 'publication', type: 'string', description: 'Optional existing publication ID when republishing' },
      { name: 'input', type: 'string', description: 'JSON {stage?, target?, identity?, publicationId?, selection?}. For Skills pass the selection {operationId, paths, key} reviewed by resources local skill-files; file stage also needs {reviewedPackageSha256, fileSide, filePath, fileSha256, offset}, with {previousVersion, previousSha256} for previous files (supports --input-file)' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'PublishPreparation (choose-source, options, content metadata, or a bounded file segment). Review the content, target.owner and target.visibility before committing with the returned target, packageSha256, identity, sourceFingerprint and needsCopy.',
    schema: { type: 'object', properties: { state: { enum: ['choose-source', 'options', 'selection', 'content', 'file'] }, selection: { type: 'object' }, view: { type: 'object' }, identity: { type: 'object' }, target: { type: 'object' }, packageSha256: { type: 'string' }, sourceFingerprint: { type: 'string' }, needsCopy: { type: 'boolean' } }, required: ['state', 'identity'] },
    example: { resource: '11111111-1111-4111-8111-111111111111', stage: 'options', 'operation-id': 'prep-1' },
    build: values => {
      const extra = values.input !== undefined ? parseJsonObject(values.input, 'input') : {}
      rejectKeys(extra, ['action', 'localId'], 'input')
      const previewFields = ['selection', 'reviewedPackageSha256', 'fileSide', 'filePath', 'fileSha256', 'offset', 'previousVersion', 'previousSha256']
      const allowed = new Set(['stage', 'target', 'identity', 'publicationId', ...previewFields])
      for (const key of Object.keys(extra)) if (!allowed.has(key)) throw new Error(`Unsupported publish-prepare input field: ${key}`)
      const stage = String(values.stage ?? extra.stage ?? (extra.target !== undefined ? 'content' : 'options'))
      const publicationId = values.publication ?? extra.publicationId
      if (values.resource === undefined && publicationId === undefined) throw new Error('Specify --resource or --publication')
      return {
        action: 'publish.prepare',
        stage,
        ...(values.resource !== undefined ? { localId: nonEmptyText(values.resource, 'resource') } : {}),
        ...(publicationId !== undefined ? { publicationId } : {}),
        ...(extra.target !== undefined ? { target: extra.target } : {}),
        ...(extra.identity !== undefined ? { identity: extra.identity } : {}),
        ...Object.fromEntries(previewFields.filter(key => extra[key] !== undefined).map(key => [key, extra[key]])),
      }
    },
  },
  {
    id: 'publish-commit',
    path: ['resources', 'publish', 'commit'],
    effect: 'write',
    summary: 'Commit a reviewed resource package version to the shared publication catalog',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact local resource ID' },
      { name: 'version', type: 'string', required: true, description: 'New semantic version to publish' },
      { name: 'reviewed-sha256', type: 'string', required: true, description: 'Reviewed 64-hex packageSha256 returned by resources publish prepare --stage content' },
      { name: 'note', type: 'string', description: 'Optional release note' },
      { name: 'input', type: 'string', required: true, description: 'JSON {target, identity, createCopy: needsCopy, sourceFingerprint, selection?} from publish prepare content (also supports --input-file)' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'PublishReceipt (published|unconfirmed|draft-created), requested localId, optional publishedLocalId/createdCopy, localLink, accountHistory and warnings. Partial local work never replays the remote publish.',
    schema: { type: 'object', properties: { state: { enum: ['published', 'unconfirmed', 'draft-created'] }, version: { type: 'string' }, localId: { type: 'string' }, warnings: { type: 'array' } }, required: ['state', 'version', 'localId', 'warnings'] },
    example: { resource: '11111111-1111-4111-8111-111111111111', version: '1.0.0', 'reviewed-sha256': 'a'.repeat(64), input: JSON.stringify({target:{kind:'existing',id:'22222222-2222-4222-8222-222222222222',owner:{kind:'personal',subject:'alice'},visibility:{kind:'private'}},identity:{contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)},createCopy:false,sourceFingerprint:'b'.repeat(64)}), 'operation-id': 'pub-1' },
    build: values => {
      const payload = parseJsonObject(values.input, 'input')
      rejectKeys(payload, ['action', 'localId', 'version', 'reviewedPackageSha256', 'note'], 'input')
      if (!payload.target || !payload.identity || typeof payload.createCopy !== 'boolean' || typeof payload.sourceFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(payload.sourceFingerprint)) throw new Error('input must contain target, identity, createCopy and sourceFingerprint from publish prepare content')
      if (Object.keys(payload).some(key => !['target', 'identity', 'createCopy', 'sourceFingerprint', 'selection'].includes(key))) throw new Error('input contains unsupported publish fields')
      return {
        action: 'version.publish',
        localId: nonEmptyText(values.resource, 'resource'),
        version: nonEmptyText(values.version, 'version'),
        reviewedPackageSha256: nonEmptyText(values['reviewed-sha256'], 'reviewed-sha256'),
        target: payload.target,
        identity: payload.identity,
        createCopy: payload.createCopy,
        sourceFingerprint: payload.sourceFingerprint,
        ...(payload.selection !== undefined ? { selection: payload.selection } : {}),
        ...(values.note !== undefined ? { note: values.note } : {}),
      }
    },
  },
  {
    id: 'publications-withdraw',
    path: ['resources', 'publications', 'withdraw'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Withdraw an entire published resource with management revision CAS',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact published resource ID' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Current managementRevision from resources publications list' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Updated PublishedResource with status withdrawn.',
    schema: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string' } }, required: ['id', 'status'] },
    example: { resource: '11111111-1111-4111-8111-111111111111', 'expected-revision': 'v1:' + '0'.repeat(64), 'operation-id': 'withdraw-1' },
    build: values => ({
      action: 'resource.withdraw',
      id: nonEmptyText(values.resource, 'resource'),
      expectedManagementRevision: nonEmptyText(values['expected-revision'], 'expected-revision'),
    }),
  },
  {
    id: 'publications-relist',
    path: ['resources', 'publications', 'relist'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Relist a withdrawn published resource with management revision CAS',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact published resource ID' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Current managementRevision from resources publications list' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Updated PublishedResource after relisting.',
    schema: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string' } }, required: ['id', 'status'] },
    example: { resource: '11111111-1111-4111-8111-111111111111', 'expected-revision': 'v1:' + '0'.repeat(64), 'operation-id': 'relist-1' },
    build: values => ({
      action: 'resource.relist',
      id: nonEmptyText(values.resource, 'resource'),
      expectedManagementRevision: nonEmptyText(values['expected-revision'], 'expected-revision'),
    }),
  },
  {
    id: 'publications-version-withdraw',
    path: ['resources', 'publications', 'version-withdraw'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Withdraw one specific version of a published resource with management revision CAS',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact published resource ID' },
      { name: 'version', type: 'string', required: true, description: 'Exact version to withdraw' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Current managementRevision from resources publications list' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Updated PublishedResource after withdrawing the version.',
    schema: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string' }, versions: { type: 'array' } }, required: ['id', 'status', 'versions'] },
    example: { resource: '11111111-1111-4111-8111-111111111111', version: '1.0.0', 'expected-revision': 'v1:' + '0'.repeat(64), 'operation-id': 'ver-withdraw-1' },
    build: values => ({
      action: 'version.withdraw',
      id: nonEmptyText(values.resource, 'resource'),
      version: nonEmptyText(values.version, 'version'),
      expectedManagementRevision: nonEmptyText(values['expected-revision'], 'expected-revision'),
    }),
  },
  {
    id: 'publications-version-relist',
    path: ['resources', 'publications', 'version-relist'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Relist one withdrawn version of a published resource with management revision CAS',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact published resource ID' },
      { name: 'version', type: 'string', required: true, description: 'Exact version to relist' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Current managementRevision from resources publications list' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Updated PublishedResource after relisting the version.',
    schema: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string' }, versions: { type: 'array' } }, required: ['id', 'status', 'versions'] },
    example: { resource: '11111111-1111-4111-8111-111111111111', version: '1.0.0', 'expected-revision': 'v1:' + '0'.repeat(64), 'operation-id': 'ver-relist-1' },
    build: values => ({
      action: 'version.relist',
      id: nonEmptyText(values.resource, 'resource'),
      version: nonEmptyText(values.version, 'version'),
      expectedManagementRevision: nonEmptyText(values['expected-revision'], 'expected-revision'),
    }),
  },
  {
    id: 'publications-ownership',
    path: ['resources', 'publications', 'ownership'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Update owner and visibility scope of a published resource with management revision CAS',
    options: [
      { name: 'resource', type: 'string', required: true, description: 'Exact published resource ID' },
      { name: 'owner-type', type: 'string', required: true, enum: ['personal', 'group'], description: 'Owner kind: personal or group' },
      { name: 'owner-id', type: 'string', required: true, description: 'Subject ID (for personal) or group ID (for group)' },
      { name: 'visibility', type: 'string', required: true, enum: ['private', 'public', 'group'], description: 'Visibility scope: private, public or group' },
      { name: 'visibility-group-id', type: 'string', description: 'Target group ID when --visibility group is chosen' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Current managementRevision from resources publications list' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Updated PublishedResource with new owner and visibility.',
    schema: { type: 'object', properties: { id: { type: 'string' }, owner: { type: 'object' }, visibility: { type: 'object' } }, required: ['id', 'owner', 'visibility'] },
    example: { resource: '11111111-1111-4111-8111-111111111111', 'owner-type': 'personal', 'owner-id': 'alice', visibility: 'public', 'expected-revision': 'v1:' + '0'.repeat(64), 'operation-id': 'own-1' },
    build: values => {
      const ownerType = String(values['owner-type'])
      const ownerId = nonEmptyText(values['owner-id'], 'owner-id')
      const visibilityKind = String(values.visibility)
      if (visibilityKind !== 'group' && values['visibility-group-id'] !== undefined) {
        throw new Error('--visibility-group-id is only valid with --visibility group')
      }
      const owner = ownerType === 'personal' ? { kind: 'personal', subject: ownerId } : { kind: 'group', groupId: ownerId }
      const visibility = visibilityKind === 'group'
        ? { kind: 'group', groupId: nonEmptyText(values['visibility-group-id'], 'visibility-group-id') }
        : { kind: visibilityKind }
      return {
        action: 'resource.ownership',
        id: nonEmptyText(values.resource, 'resource'),
        owner,
        visibility,
        expectedManagementRevision: nonEmptyText(values['expected-revision'], 'expected-revision'),
      }
    },
  },
]

const optionSchema = (option: CliParameter): Record<string, unknown> => {
  const scalar: Record<string, unknown> = {
    type: option.type === 'integer' ? 'integer' : option.type === 'boolean' ? 'boolean' : 'string',
    ...(option.type === 'string' ? { minLength: 1 } : {}),
    ...(option.enum ? { enum: option.enum } : {}),
  }
  return option.repeatable
    ? { type: 'array', items: scalar, minItems: 1, maxItems: 64, description: option.description }
    : { ...scalar, description: option.description }
}

const prefix = 'agent-resources-cli.'
export const ownerCliContributions: PluginCliContribution[] = routes.map(route => ({
  id: `${route.effect}-${route.id}`,
  action: `${prefix}${route.id}`,
  effect: route.effect,
  ...(route.requiresRevision ? { requiresRevision: true } : {}),
  inputContract: `agent-resources.${route.id}.cli.input.v1`,
  outputContract: `agent-resources.${route.id}.cli.result.v1`,
  definition: { path: route.path, description: route.summary, options: route.options },
  output: route.output,
  documentation: {
    summary: route.summary,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(route.options.map(option => [option.name, optionSchema(option)])),
      required: route.options.filter(option => option.required).map(option => option.name),
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['status'],
      properties: {
        status: { enum: ['ok', 'rejected', 'unknown'] },
        value: { ...route.schema, description: route.result },
        error: { type: 'object', required: ['code', 'message'], properties: { code: { type: 'string' }, message: { type: 'string' } } },
      },
    },
    examples: [{ description: route.summary, values: route.example ?? {} }],
    errors: {
      'invalid-input': 'Invalid CLI parameters or resource payload.',
      'permission-denied': 'The existing owner denied access or account authentication is required.',
      'not-found': 'The selected local resource, publication or version does not exist.',
      'revision-conflict': 'The catalog, resource, publication or target state changed; read again.',
      'unsupported': 'The requested operation or target is unsupported for this resource.',
      'result-unknown': 'The owner did not return a confirmed result; do not interpret this as an empty result.',
    },
  },
}))

export function isOwnerCli(input: unknown): input is { action: string; values: unknown } {
  return !!input && typeof input === 'object' && 'action' in input && typeof input.action === 'string' && input.action.startsWith(prefix)
}

function classifyResourceError(error: unknown): PluginCliResult {
  const message = (error instanceof Error ? error.message : String(error)) || 'Agent resources request failed'
  const status = (error as { status?: unknown } | null)?.status
  if (status === 401 || status === 403) return { status: 'rejected', error: { code: 'permission-denied', message } }
  if (status === 400 || status === 422) return { status: 'rejected', error: { code: 'invalid-input', message } }
  if (status === 404) return { status: 'rejected', error: { code: 'not-found', message } }
  if (status === 409) return { status: 'rejected', error: { code: 'revision-conflict', message } }
  if (status === 501) return { status: 'rejected', error: { code: 'unsupported', message } }

  if (error instanceof Error && (error.name === 'ConfigurationCommitError' || error.name === 'LocalAcquisitionCommitError' || error.name === 'PublishResultUnconfirmed')) {
    return { status: 'unknown', error: { code: 'result-unknown', message } }
  }
  if (/损坏|结果尚未确认|结果未确认|尚未确认|超[过时].*未确认/.test(message)) {
    return { status: 'unknown', error: { code: 'result-unknown', message } }
  }
  if ((error instanceof Error && error.name === 'ConfigurationRevisionConflict') || (error as { code?: unknown } | null)?.code === 'local-modified') {
    return { status: 'rejected', error: { code: 'revision-conflict', message } }
  }
  if (/请先登录|需要已验证的登录身份|无权|没有维护权限|没有发布权限|没有目标归属|共享群组成员身份无效|不再允许发布|不可直接修改|账号或服务已切换|账号记录清理缺少固定身份|权限/.test(message)) {
    return { status: 'rejected', error: { code: 'permission-denied', message } }
  }
  if (/已变化|请重新读取|请重新核对|请重新准备|本地资源已修改|已发布，不可覆盖|已下架|未处于下架状态|同名资源|同名发布物|仍应用于|先逐个取消应用|已关联其他发布物|已关联另一张本机卡片|先另存副本|先另存本地副本|存在循环|不匹配|不符|冲突/.test(message)) {
    return { status: 'rejected', error: { code: 'revision-conflict', message } }
  }
  if (/资源不存在|资源已不存在|资源版本不存在|发布物不存在|对象不存在|不再受管理或未发现|无法定位指定的应用关系|原应用关系已不存在|没有匹配的本机资源/.test(message)) {
    return { status: 'rejected', error: { code: 'not-found', message } }
  }
  if (/不支持|不属于共享资源类型|仅支持|仅 iCode 支持|不适用于当前 Agent 工具|尚无可验证的共享投影|未支持的运行字段|未开放共享字段|仅显示部分配置|无法恢复的遮蔽凭据/.test(message)) {
    return { status: 'rejected', error: { code: 'unsupported', message } }
  }
  if (error instanceof SyntaxError
    || /无效|请选择|请填写|请指定|缺少|必须|超过客户端大小上限|不能修改资源类别|副本名称|不再接受裸 force|同步作业绑定 Skill 需要|包含未验证字段|不能共享的网络\/请求扩展|密钥仍被遮蔽|Invalid |is required|must be/i.test(message)) {
    return { status: 'rejected', error: { code: 'invalid-input', message } }
  }
  return { status: 'unknown', error: { code: 'result-unknown', message } }
}

export async function executeOwnerCli(
  input: { action: string; values: unknown },
  forward: (command: Record<string, unknown>) => Promise<unknown>,
  operationCache?: CliOperationCache,
): Promise<PluginCliResult> {
  let route: CliRoute
  let values: CliValues
  let command: Record<string, unknown>
  let operationId: string | undefined
  try {
    if (Object.keys(input).sort().join(',') !== 'action,values') throw new Error('Invalid CLI envelope')
    const found = routes.find(item => `${prefix}${item.id}` === input.action)
    if (!found) throw new Error('Unknown CLI command')
    route = found
    const contribution = ownerCliContributions.find(item => item.action === input.action)!
    values = checkedCliValues(contribution.definition, input.values)
    if (route.effect === 'write') operationId = nonEmptyText(values['operation-id'], 'operation-id')
    command = route.build(values)
  } catch (error) {
    return { status: 'rejected', error: { code: 'invalid-input', message: (error instanceof Error ? error.message : String(error)) || 'Invalid CLI parameters' } }
  }
  const runForward = async (): Promise<PluginCliResult> => {
    try {
      const value = await forward(command)
      if (value && typeof value === 'object' && (value as { guard?: unknown }).guard === 'resource-library-status-v1') {
        const status = checkedConfigurationLibraryStatus(value)
        if (status.state === 'legacy') {
          throw new ConfigurationLibraryUpgradeRequired(
            status,
            `本机资源库为旧格式，暂时无法使用公共资源。请使用 teams-resource-upgrade Skill 升级，原资源和应用关系已保留。文件位置：${status.paths.join('、')}`,
          )
        }
      }
      return { status: 'ok', value }
    } catch (error) {
      return classifyResourceError(error)
    }
  }
  if (!operationId || !operationCache) return runForward()
  const fingerprint = operationFingerprint(input.action, values)
  const pending = operationCache.inflight.get(operationId)
  if (pending) {
    if (pending.fingerprint !== fingerprint) {
      return { status: 'rejected', error: { code: 'revision-conflict', message: `operation-id "${operationId}" is already in progress with a different action or payload` } }
    }
    return structuredClone(await pending.promise)
  }
  const existing = operationCache.committed.get(operationId)
  if (existing) {
    if (existing.fingerprint !== fingerprint) {
      return { status: 'rejected', error: { code: 'revision-conflict', message: `operation-id "${operationId}" was already used with a different action or payload` } }
    }
    return structuredClone(existing.result)
  }
  const promise = (async () => {
    const result = await runForward()
    const transient = command.action === 'publish.prepare' || route.id === 'local-skill-files' || route.id === 'local-skill-source' && command.action !== 'local.discovery.source.confirm'
    if (!transient && result.status === 'ok' && isCacheableCommittedResourceResult(result.value)) {
      operationCache.committed.delete(operationId)
      operationCache.committed.set(operationId, { fingerprint, result: structuredClone(result) })
      while (operationCache.committed.size > maxOperationCacheEntries) {
        const oldest = operationCache.committed.keys().next().value
        if (oldest === undefined) break
        operationCache.committed.delete(oldest)
      }
    }
    return result
  })()
  operationCache.inflight.set(operationId, { fingerprint, promise })
  try {
    return structuredClone(await promise)
  } finally {
    if (operationCache.inflight.get(operationId)?.promise === promise) operationCache.inflight.delete(operationId)
  }
}

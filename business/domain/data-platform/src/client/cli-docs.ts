// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CliParameter } from '@icode-teams/plugin-sdk/host'
import type { BundleArtifact } from '@icode-teams/plugin-sdk/host'
import { MAX_FLUSH_BUDGET_MS, MAX_PAGE_LIMIT, UNIT_STATES } from '../contract.js'

export type DataPlatformCliContribution = NonNullable<BundleArtifact['manifest']['cliCommands']>[number]
export type DataPlatformCliOutput = NonNullable<DataPlatformCliContribution['output']>

const OPAQUE_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
const SESSION_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
const HOOK_REGISTRATION_PATTERN = '^[a-z0-9][a-z0-9-]{0,63}$'
const HOOK_REVISION_PATTERN = '^[a-f0-9]{64}$'
const HOOK_KIND_PATTERN = '^[a-z][a-z0-9-]{0,63}$'

const STANDARD_ERRORS: Record<string, string> = {
  'invalid-input': 'A CLI option, cursor, identifier, or JSON payload is invalid.',
  'permission-denied': 'The current account is unauthenticated, lacks project/session access, or collection consent is disabled.',
  'not-found': 'The requested session, snapshot, project contribution, repository, or operation was not found.',
  'revision-conflict': 'A revision, ownership, identity, or operation-id conflict occurred; inspect current state before retrying.',
  unsupported: 'A required plugin dependency, local source, or server capability is unavailable.',
  'result-unknown': 'The request outcome could not be confirmed; retain the original operation-id and inspect state.',
}

const OPERATION_ID_OPTION: CliParameter = {
  name: 'operation-id',
  type: 'string',
  required: true,
  description: 'Stable write operation identity for idempotency and audit tracking',
}

const INPUT_OPTION = (shape: string): CliParameter => ({
  name: 'input',
  type: 'string',
  description: `JSON payload ${shape} (supports --input-file <path|->; cannot be combined with flat parameter flags)`,
})

interface ActionDocSpec {
  summary: string
  inputSchema: Record<string, unknown>
  outputDescription: string
  examples: Array<{ description: string; values: Record<string, unknown> }>
}

interface CommandSpec {
  id: string
  action: string
  path: string[]
  effect: 'read' | 'write'
  requiresRevision?: boolean
  description: string
  summary: string
  options: CliParameter[]
  output: DataPlatformCliOutput
  outputDescription: string
  examples: Array<{ description: string; values: Record<string, unknown> }>
  propertySchemas?: Record<string, Record<string, unknown>>
  documentationActions?: Record<string, ActionDocSpec>
}

function outputEnvelope(description: string): Record<string, unknown> {
  return {
    description,
    type: 'object',
    properties: {
      status: { enum: ['ok', 'rejected', 'unknown'] },
      value: {},
      error: {
        type: 'object',
        properties: {
          code: { enum: ['permission-denied', 'invalid-input', 'not-found', 'revision-conflict', 'unsupported', 'result-unknown'] },
          message: { type: 'string', minLength: 1 },
        },
        required: ['code', 'message'],
        additionalProperties: false,
      },
    },
    required: ['status'],
    additionalProperties: false,
  }
}

function defaultOptionSchema(option: CliParameter): Record<string, unknown> {
  if (option.repeatable) {
    return {
      type: 'array',
      items: option.type === 'integer'
        ? { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
        : { type: 'string', minLength: 1, maxLength: 1024 },
      minItems: 1,
      maxItems: 64,
      description: option.description,
    }
  }
  if (option.type === 'boolean') {
    return { type: 'boolean', description: option.description }
  }
  if (option.type === 'integer') {
    return { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: option.description }
  }
  if (option.enum) {
    return { type: 'string', enum: [...option.enum], description: option.description }
  }
  if (option.name === 'operation-id' || option.name === 'binding-id') {
    return { type: 'string', pattern: OPAQUE_ID_PATTERN, description: option.description }
  }
  return { type: 'string', minLength: 1, maxLength: 128_000, description: option.description }
}

function buildContribution(spec: CommandSpec): DataPlatformCliContribution {
  const properties = Object.fromEntries(spec.options.map(option => [
    option.name,
    spec.propertySchemas?.[option.name] ?? defaultOptionSchema(option),
  ]))
  const required = spec.options.filter(option => option.required).map(option => option.name)
  return {
    id: spec.id,
    action: spec.action,
    effect: spec.effect,
    ...(spec.requiresRevision ? { requiresRevision: true } : {}),
    inputContract: `data-platform.${spec.action}.input.v1`,
    outputContract: `data-platform.${spec.action}.result.v1`,
    definition: {
      path: spec.path,
      description: spec.description,
      options: spec.options,
    },
    output: spec.output,
    documentation: {
      summary: spec.summary,
      inputSchema: {
        type: 'object',
        properties,
        required,
        additionalProperties: false,
      },
      outputSchema: outputEnvelope(spec.outputDescription),
      examples: spec.examples,
      errors: STANDARD_ERRORS,
      ...(spec.documentationActions ? {
        actions: Object.fromEntries(Object.entries(spec.documentationActions).map(([kind, actionDoc]) => [
          kind,
          {
            summary: actionDoc.summary,
            inputSchema: actionDoc.inputSchema,
            outputSchema: outputEnvelope(actionDoc.outputDescription),
            examples: actionDoc.examples,
            errors: STANDARD_ERRORS,
          },
        ])),
      } : {}),
    },
  }
}

const commandSpecs: CommandSpec[] = [
  {
    id: 'sessions-status',
    action: 'status',
    path: ['sessions', 'status'],
    effect: 'read',
    description: 'Inspect data-platform sync status, auth/server reachability, upload queues, hooks, and local collection stats',
    summary: 'Read the full data-platform status projection including auth, server reachability, upload queue counts, task queue status, consent, hooks, and local session statistics.',
    options: [],
    output: {
      kind: 'record',
      columns: ['componentId', 'version', 'capture', 'auth', 'server', 'drain', 'storage', 'consent.enabled', 'queue.prepared', 'queue.failed', 'sync.running'],
    },
    outputDescription: 'StatusProjection containing componentId, version, capture, collection, auth, server, drain, storage, lock, consent, queue, channels, tasks, hooks, cursor, sync, and dependencies.',
    examples: [{ description: 'Check current sync and connectivity status', values: {} }],
  },
  {
    id: 'sessions-diagnostics',
    action: 'diagnostics',
    path: ['sessions', 'diagnostics'],
    effect: 'read',
    description: 'Inspect data-platform local diagnostics, data directory, dependencies, and queue evidence',
    summary: 'Read detailed local diagnostic evidence for data-platform including dataDir, storage state, dependencies, hook status, and recent error counts.',
    options: [],
    output: {
      kind: 'record',
      columns: ['componentId', 'version', 'dataDir', 'storage', 'lock', 'queue.prepared', 'queue.failed', 'evidence.lastSuccessAt', 'evidence.lastError'],
    },
    outputDescription: 'DiagnosticsResult containing componentId, version, dataDir, dependencies, queue, storage, lock, journal, hooks, cursor, workspace, collection, and evidence.',
    examples: [{ description: 'Inspect local data-platform diagnostics', values: {} }],
  },
  {
    id: 'sessions-local-list',
    action: 'local.sessions',
    path: ['sessions', 'local', 'list'],
    effect: 'read',
    description: 'List local iCode sessions and their remote sync state with pagination and filtering',
    summary: 'Enumerate local sessions in reverse update-time order with remote verification status (in-sync, out-of-sync, unreported, unknown), cursor pagination, cache refresh, and optional text/state filtering.',
    options: [
      { name: 'root', type: 'string', resolvePath: 'cwd', description: 'Optional explicit local iCode sessions root directory' },
      { name: 'limit', type: 'integer', description: `Maximum local sessions to inspect in one page (1-${MAX_PAGE_LIMIT})` },
      { name: 'after-updated-ms', type: 'integer', description: 'Pagination cursor millisecond timestamp (must be paired with --after-directory)' },
      { name: 'after-directory', type: 'string', description: 'Pagination cursor session directory name (must be paired with --after-updated-ms)' },
      { name: 'refresh', type: 'boolean', description: 'Bypass worker memory cache and re-read local session.json files (cannot combine with cursor)' },
      { name: 'query', type: 'string', description: 'Filter returned page rows by session UUID fragment, directory, or title/excerpt keywords' },
      { name: 'sync-state', type: 'string', enum: ['unreported', 'in-sync', 'out-of-sync', 'unknown'], description: 'Filter returned page rows by sync state' },
      INPUT_OPTION('{ root?, limit?, after?: { updatedMs, directory }, refresh?, query?, syncState? }'),
    ],
    output: { kind: 'table', path: 'sessions', columns: ['sessionId', 'sync', 'turns', 'messages', 'updatedAt', 'excerpt'], metadata: ['complete', 'cursor', 'failures', 'progress', 'verification'] },
    outputDescription: 'LocalSessionsResult containing sessionsRoot, rootSource, probed, sessions[], failures[], complete, cursor?, progress, scannedAt, cached?, and verification.',
    examples: [
      { description: 'List the latest 20 local sessions', values: { limit: 20 } },
      { description: 'Force refresh and filter unreported sessions', values: { refresh: true, 'sync-state': 'unreported' } },
    ],
    propertySchemas: {
      limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE_LIMIT },
      'after-updated-ms': { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      'after-directory': { type: 'string', minLength: 1, maxLength: 128 },
      query: { type: 'string', minLength: 1, maxLength: 240 },
    },
  },
  {
    id: 'sessions-sync',
    action: 'local.sync',
    path: ['sessions', 'sync'],
    effect: 'write',
    description: 'Manually trigger local session sync, reporting, or upload queue flush',
    summary: 'Trigger manual local session synchronization (local.sync by default, or sync.trigger / flush via --mode) with stable --operation-id idempotency.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'mode', type: 'string', enum: ['local-sync', 'trigger', 'flush'], description: 'Sync execution mode: local-sync (default), trigger (sync.trigger), or flush (queue drain + scan)' },
      { name: 'layer', type: 'string', enum: ['native', 'text'], description: 'Sync only the native snapshot or the redacted conversation (local-sync mode)' },
      { name: 'session-id', type: 'string', repeatable: true, description: 'Target local session ID to sync (repeatable for local-sync; at most one for trigger)' },
      { name: 'root', type: 'string', resolvePath: 'cwd', description: 'Optional explicit local sessions root directory (local-sync mode)' },
      { name: 'budget-ms', type: 'integer', description: `Execution time budget in milliseconds (1-${MAX_FLUSH_BUDGET_MS}; local-sync and flush modes)` },
      { name: 'background', type: 'boolean', description: 'Queue batch into the background runner instead of waiting synchronously (local-sync mode)' },
      INPUT_OPTION('{ mode?, sessionIds?, sessionId?, root?, budgetMs?, background?, operationId? }'),
    ],
    output: { kind: 'record', columns: ['operationId', 'outcome', 'uploaded', 'pending', 'remaining', 'pendingUnits', 'lastError', 'blockedBy'] },
    outputDescription: 'Sync receipt containing operationId and the LocalSyncResult (attempted, synced, queued?, missing, failed, remaining, pendingUnits), SyncTriggerResult (uploaded, pending, running), or FlushResult (uploaded, pending, budgetMs).',
    examples: [
      { description: 'Sync specific local sessions', values: { 'operation-id': 'sync-op-1', 'session-id': ['aaaaaaaa-1111-2222-3333-444444444444'] } },
      { description: 'Flush pending upload queue', values: { 'operation-id': 'flush-op-1', mode: 'flush', 'budget-ms': 10000 } },
    ],
    propertySchemas: {
      'session-id': { type: 'array', items: { type: 'string', pattern: SESSION_ID_PATTERN }, minItems: 1, maxItems: 64 },
      'budget-ms': { type: 'integer', minimum: 1, maximum: MAX_FLUSH_BUDGET_MS },
    },
  },
  {
    id: 'sessions-capture',
    action: 'shared-session.capture',
    path: ['sessions', 'capture'],
    effect: 'write',
    description: 'Capture an immutable shared-session snapshot for a local native session',
    summary: 'Trigger explicit shared-session snapshot capture for a verified local iCode session with durable --operation-id idempotency.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'session-id', type: 'string', description: 'Native local session ID (required unless supplied in --input / --input-file)' },
      { name: 'session-space-id', type: 'string', description: 'Personal session space ID for scope.sessionSpaceId (required unless supplied in --input)' },
      { name: 'binding-id', type: 'string', description: 'Personal session binding ID (required unless supplied in --input)' },
      { name: 'scope-revision', type: 'integer', description: 'Positive integer scope revision (required unless supplied in --input)' },
      { name: 'workspace-id', type: 'string', description: 'Workspace identifier for source identity (required unless supplied in --input)' },
      { name: 'instance-id', type: 'string', description: 'Exact local iCode instanceId for nativeOwner (required unless supplied in --input)' },
      { name: 'expected-instance-id', type: 'string', description: 'Optional expected local installation instanceId assertion' },
      { name: 'expected-checkpoint', type: 'string', description: 'Optional expected native session checkpoint assertion' },
      { name: 'refresh', type: 'boolean', description: 'Force capturing a fresh snapshot even if checkpoint is unchanged' },
      INPUT_OPTION('{ scope: { kind: "personal-session", sessionSpaceId }, bindingId, scopeRevision, nativeOwner, sessionId, workspaceId, selection?: "entire-session", refresh?, expectedCheckpoint?, expectedInstanceId?, continuedFrom?, operationId? }'),
    ],
    output: { kind: 'record', columns: ['outcome', 'id', 'streamId', 'sourceRevision', 'checkpoint'] },
    outputDescription: 'Capture receipt from SharedSessionClient (outcome captured/capturing/unchanged, id, streamId, sourceRevision, checkpoint).',
    examples: [
      {
        description: 'Capture a local session snapshot into personal space',
        values: {
          'operation-id': 'capture-op-1',
          'session-id': 'aaaaaaaa-1111-2222-3333-444444444444',
          'session-space-id': 'personal-space-1',
          'binding-id': 'binding-1',
          'scope-revision': 1,
          'workspace-id': 'workspace-1',
          'instance-id': '/usr/local/bin/icode',
        },
      },
    ],
    propertySchemas: {
      'session-id': { type: 'string', pattern: OPAQUE_ID_PATTERN },
      'session-space-id': { type: 'string', pattern: OPAQUE_ID_PATTERN },
      'workspace-id': { type: 'string', pattern: OPAQUE_ID_PATTERN },
      'scope-revision': { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      'instance-id': { type: 'string', minLength: 1, maxLength: 8192 },
    },
  },
  {
    id: 'sessions-queue-list',
    action: 'queue.list',
    path: ['sessions', 'queue', 'list'],
    effect: 'read',
    description: 'List upload queue units and queue state counts',
    summary: 'Inspect prepared, sending, acknowledged, failed, conflict, or dropped upload units in the local reporting queue.',
    options: [
      { name: 'state', type: 'string', enum: [...UNIT_STATES], description: 'Optional unit state filter' },
      { name: 'limit', type: 'integer', description: `Maximum queue units to return (1-${MAX_PAGE_LIMIT})` },
      INPUT_OPTION('{ state?, limit? }'),
    ],
    output: { kind: 'table', path: 'items', columns: ['unitId', 'kind', 'state', 'sessionId', 'sequence', 'attempts', 'lastError'] },
    outputDescription: 'QueuePage containing items (UnitRow[]), counts (QueueCounts), limit, and lock state.',
    examples: [{ description: 'List failed upload units', values: { state: 'failed', limit: 20 } }],
    propertySchemas: { limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE_LIMIT } },
  },
  {
    id: 'sessions-queue-retry',
    action: 'queue.retry',
    path: ['sessions', 'queue', 'retry'],
    effect: 'write',
    description: 'Retry failed, conflicted, or dropped upload queue units',
    summary: 'Move specified upload units (or all retryable units when omitted) back to prepared state for re-upload.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'unit-id', type: 'string', repeatable: true, description: 'Specific unit ID to retry (repeatable; omit to retry all retryable units)' },
      INPUT_OPTION('{ unitIds?, operationId? }'),
    ],
    output: { kind: 'record', columns: ['changed', 'counts.prepared', 'counts.failed', 'missing'] },
    outputDescription: 'QueueMutationResult containing changed count, updated QueueCounts, and missing unitIds.',
    examples: [{ description: 'Retry all failed upload units', values: { 'operation-id': 'queue-retry-1' } }],
    propertySchemas: {
      'unit-id': { type: 'array', items: { type: 'string', pattern: SESSION_ID_PATTERN }, minItems: 1, maxItems: 64 },
    },
  },
  {
    id: 'sessions-queue-discard',
    action: 'queue.discard',
    path: ['sessions', 'queue', 'discard'],
    effect: 'write',
    description: 'Explicitly discard upload queue units with a recorded terminal reason',
    summary: 'Move specified upload units into terminal dropped state with an explicit reason preserved as evidence.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'unit-id', type: 'string', repeatable: true, description: 'Unit ID to discard (repeatable; required unless supplied in --input)' },
      { name: 'reason', type: 'string', description: 'Non-empty discard reason preserved in terminal evidence (required unless supplied in --input)' },
      INPUT_OPTION('{ unitIds, reason, operationId? }'),
    ],
    output: { kind: 'record', columns: ['changed', 'counts.dropped', 'missing'] },
    outputDescription: 'QueueMutationResult containing changed count, updated QueueCounts, and missing unitIds.',
    examples: [{ description: 'Discard one stuck unit', values: { 'operation-id': 'queue-discard-1', 'unit-id': ['unit-1'], reason: 'manual cleanup' } }],
    propertySchemas: {
      'unit-id': { type: 'array', items: { type: 'string', pattern: SESSION_ID_PATTERN }, minItems: 1, maxItems: 64 },
      reason: { type: 'string', minLength: 1, maxLength: 512 },
    },
  },
  {
    id: 'sessions-tasks-list',
    action: 'tasks.list',
    path: ['sessions', 'tasks', 'list'],
    effect: 'read',
    description: 'List local data-platform background tasks across session, workspace, and other queues',
    summary: 'Inspect queued, running, blocked, and failed local worker tasks along with queue status counters.',
    options: [
      { name: 'category', type: 'string', enum: ['session', 'other', 'workspace'], description: 'Optional task queue category filter' },
      { name: 'limit', type: 'integer', description: `Maximum tasks to return (1-${MAX_PAGE_LIMIT})` },
      INPUT_OPTION('{ category?, limit? }'),
    ],
    output: { kind: 'table', path: 'items', columns: ['id', 'category', 'subject', 'state', 'stage', 'blockedBy', 'lastFailure'] },
    outputDescription: 'TasksPage containing items (TaskView[]), limit, and status (TaskQueueStatus).',
    examples: [{ description: 'List session tasks', values: { category: 'session', limit: 20 } }],
    propertySchemas: { limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE_LIMIT } },
  },
  {
    id: 'sessions-tasks-retry',
    action: 'tasks.retry',
    path: ['sessions', 'tasks', 'retry'],
    effect: 'write',
    description: 'Retry failed local data-platform tasks by category or subject',
    summary: 'Re-enqueue failed local tasks for a given category and/or subject.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'category', type: 'string', enum: ['session', 'other', 'workspace'], description: 'Optional task category to retry' },
      { name: 'subject', type: 'string', description: 'Optional exact task subject to retry' },
      INPUT_OPTION('{ category?, subject?, operationId? }'),
    ],
    output: { kind: 'record', columns: ['changed', 'missing'] },
    outputDescription: 'TaskMutationResult containing changed count, updated TaskQueueStatus, and missing subjects.',
    examples: [{ description: 'Retry failed session tasks', values: { 'operation-id': 'tasks-retry-1', category: 'session' } }],
    propertySchemas: { subject: { type: 'string', minLength: 1, maxLength: 1024 } },
  },
  {
    id: 'sessions-shared-queue-status',
    action: 'shared-session.queue.status',
    path: ['sessions', 'shared-queue', 'status'],
    effect: 'read',
    description: 'Inspect the local shared-session upload queue, sources, captures, and disk usage',
    summary: 'Read the shared-session partition queue state including active jobs, tracked sources, in-flight captures, sourceIdentity, and byte counts.',
    options: [],
    output: { kind: 'record', columns: ['partition.subject', 'sourceIdentity.instanceId', 'logicalBytes', 'diskBytes'] },
    outputDescription: 'Shared-session queue status object containing partition, jobs[], sources, subscriptions[], captures, logicalBytes, diskBytes, and sourceIdentity.',
    examples: [{ description: 'Inspect shared-session upload queue', values: {} }],
  },
  {
    id: 'sessions-shared-queue-drain',
    action: 'shared-session.drain',
    path: ['sessions', 'shared-queue', 'drain'],
    effect: 'write',
    description: 'Drain pending shared-session captures and upload snapshot objects to data-platform-server',
    summary: 'Advance pending shared-session captures and publish ready objects to the server for the current account.',
    options: [OPERATION_ID_OPTION],
    output: { kind: 'record', columns: ['remaining'] },
    outputDescription: 'Drain report containing captures[], remaining count, and publication outcomes.',
    examples: [{ description: 'Drain shared-session queue', values: { 'operation-id': 'shared-drain-1' } }],
  },
  {
    id: 'sessions-consent-set',
    action: 'consent.set',
    path: ['sessions', 'consent', 'set'],
    effect: 'write',
    description: 'Enable or disable local session collection consent and synchronize hook registrations',
    summary: 'Persist the collection consent toggle (true/false) and drive paired iCode hook registration or removal.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'enabled', type: 'boolean', required: true, description: 'Whether collection consent is enabled (--enabled=true or --enabled=false)' },
    ],
    output: { kind: 'record', columns: ['consent.enabled', 'consent.decidedAt', 'consent.bindingState', 'hooks.outcome', 'hooks.error'] },
    outputDescription: 'ConsentResult containing persisted consent state and paired hooks outcome (registered/removed/failed).',
    examples: [{ description: 'Enable collection consent', values: { 'operation-id': 'consent-enable-1', enabled: true } }],
  },
  {
    id: 'sessions-collection-configure',
    action: 'collection.configure',
    path: ['sessions', 'collection', 'configure'],
    effect: 'write',
    description: 'Configure local session root, iCode config root, and repository registration',
    summary: 'Update persisted collection settings (sessionsRoot, icodeConfigRoot, repositoryPath) without guessing unconfigured paths.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'sessions-root', type: 'string', resolvePath: 'cwd', description: 'Set local iCode sessions root directory (mutually exclusive with --clear-sessions-root)' },
      { name: 'clear-sessions-root', type: 'boolean', description: 'Clear configured sessionsRoot (mutually exclusive with --sessions-root)' },
      { name: 'icode-config-root', type: 'string', resolvePath: 'cwd', description: 'Set declared iCode config directory (mutually exclusive with --clear-icode-config-root)' },
      { name: 'clear-icode-config-root', type: 'boolean', description: 'Clear configured icodeConfigRoot (mutually exclusive with --icode-config-root)' },
      { name: 'repository-path', type: 'string', resolvePath: 'cwd', description: 'Register an observed git repository path' },
      INPUT_OPTION('{ sessionsRoot?, icodeConfigRoot?, repositoryPath?, operationId? }'),
    ],
    output: { kind: 'record', columns: ['collection.sessionsRoot', 'collection.icodeConfigRoot', 'repositories'] },
    outputDescription: 'CollectionResult containing updated CollectionConfig and known repository roots.',
    examples: [{ description: 'Configure sessions root', values: { 'operation-id': 'cfg-1', 'sessions-root': '/home/user/.chrys/sessions' } }],
  },
  {
    id: 'sessions-hooks-inspect',
    action: 'hooks.inspect',
    path: ['sessions', 'hooks', 'inspect'],
    effect: 'read',
    description: 'Inspect data-platform iCode hook registrations and known repositories',
    summary: 'Perform a read-only inspection of expected versus registered iCode hooks through hook-management.',
    options: [],
    output: { kind: 'table', path: 'entries', columns: ['registrationId', 'tool', 'state', 'label', 'target', 'detail'] },
    outputDescription: 'HookInspection containing state (healthy/attention/disabled/unavailable), icodeBound, entries[], and repositories[].',
    examples: [{ description: 'Inspect current hook registrations', values: {} }],
  },
  {
    id: 'sessions-hooks-install',
    action: 'hooks.install',
    path: ['sessions', 'hooks', 'install'],
    effect: 'write',
    description: 'Install or reinstall data-platform iCode hooks (requires consent enabled)',
    summary: 'Idempotently declare and register data-platform iCode lifecycle hooks.',
    options: [OPERATION_ID_OPTION],
    output: { kind: 'record', columns: ['hooks.icode.state', 'hooks.icode.entries'] },
    outputDescription: 'HooksResult containing updated HookStatus for iCode.',
    examples: [{ description: 'Reinstall data-platform hooks', values: { 'operation-id': 'hooks-install-1' } }],
  },
  {
    id: 'sessions-hooks-remove',
    action: 'hooks.remove',
    path: ['sessions', 'hooks', 'remove'],
    effect: 'write',
    description: 'Remove data-platform iCode hook registrations',
    summary: 'Unregister all data-platform owned hooks and withdraw iCode target declarations.',
    options: [OPERATION_ID_OPTION],
    output: { kind: 'record', columns: ['hooks.icode.state'] },
    outputDescription: 'HooksResult containing updated HookStatus after removal.',
    examples: [{ description: 'Remove data-platform hooks', values: { 'operation-id': 'hooks-remove-1' } }],
  },
  {
    id: 'sessions-hooks-executions',
    action: 'hooks.executions',
    path: ['sessions', 'hooks', 'executions'],
    effect: 'read',
    description: 'List recent in-memory hook executions for data-platform',
    summary: 'Query recent hook execution records filtered to data-platform from hook-management runtime memory.',
    options: [],
    output: { kind: 'table', path: 'executions', columns: ['id', 'registrationId', 'event', 'state', 'startedAt', 'endedAt', 'detail'] },
    outputDescription: 'HookExecutionsResult containing executions[] and total.',
    examples: [{ description: 'List recent hook executions', values: {} }],
  },
  {
    id: 'sessions-hooks-repository-add',
    action: 'hooks.repository.add',
    path: ['sessions', 'hooks', 'repository', 'add'],
    effect: 'write',
    description: 'Add a git repository to data-platform observation',
    summary: 'Resolve a local git repository root and add it to the observed repository list.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'path', type: 'string', required: true, resolvePath: 'cwd', description: 'Local path inside a git repository' },
    ],
    output: { kind: 'record', columns: ['repository', 'repositories', 'hooks.state'] },
    outputDescription: 'RepositoryAddResult containing resolved repository root, updated repositories[], and refreshed HookInspection.',
    examples: [{ description: 'Add current git repository', values: { 'operation-id': 'repo-add-1', path: '/work/repo' } }],
  },
  {
    id: 'sessions-hooks-repository-remove',
    action: 'hooks.repository.remove',
    path: ['sessions', 'hooks', 'repository', 'remove'],
    effect: 'write',
    description: 'Remove a registered git repository from data-platform observation',
    summary: 'Remove a known repository root from the observed repository list.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'path', type: 'string', required: true, resolvePath: 'cwd', description: 'Exact known git repository root path' },
    ],
    output: { kind: 'record', columns: ['repository', 'removed', 'repositories', 'hooks.state'] },
    outputDescription: 'RepositoryRemoveResult containing removed repository root, removed hook count, remaining repositories[], and HookInspection.',
    examples: [{ description: 'Remove a known git repository', values: { 'operation-id': 'repo-remove-1', path: '/work/repo' } }],
  },
  {
    id: 'sessions-hooks-repair',
    action: 'hooks.repair',
    path: ['sessions', 'hooks', 'repair'],
    effect: 'write',
    requiresRevision: true,
    description: 'Repair one drifted native Hook projection using CAS expected-revision from hooks inspect',
    summary: 'Repair a single registered data-platform Hook projection in place using the opaque target and document revision returned by sessions hooks inspect.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'registration', type: 'string', required: true, description: 'Stable Hook registration ID from sessions hooks inspect' },
      { name: 'target', type: 'string', required: true, description: 'JSON NativeHookTarget binding object from sessions hooks inspect' },
      { name: 'expected-revision', type: 'string', required: true, description: '64-hex Hook document revision from sessions hooks inspect for CAS check' },
    ],
    output: { kind: 'record', columns: ['repaired', 'hooks.state', 'hooks.icodeBound'] },
    outputDescription: 'HookRepairResult containing repaired boolean and refreshed HookInspection.',
    examples: [{
      description: 'Repair a drifted iCode hook entry',
      values: {
        'operation-id': 'hook-repair-1',
        registration: 'session-start',
        target: '{"tool":"chrys","configRoot":"/home/user/.chrys"}',
        'expected-revision': '0'.repeat(64),
      },
    }],
    propertySchemas: {
      registration: { type: 'string', pattern: HOOK_REGISTRATION_PATTERN },
      target: { type: 'string', minLength: 2, maxLength: 8192 },
      'expected-revision': { type: 'string', pattern: HOOK_REVISION_PATTERN },
    },
  },
  {
    id: 'sessions-hooks-forget',
    action: 'hooks.forget',
    path: ['sessions', 'hooks', 'forget'],
    effect: 'write',
    requiresRevision: true,
    description: 'Remove one stale Hook registration using CAS expected-revision from hooks inspect',
    summary: 'Delete a stale data-platform Hook registration from a readable binding using the clear credential returned by sessions hooks inspect.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'registration', type: 'string', required: true, description: 'Stale Hook registration ID from sessions hooks inspect' },
      { name: 'target', type: 'string', required: true, description: 'JSON NativeHookTarget binding object from sessions hooks inspect clear credential' },
      { name: 'expected-revision', type: 'string', required: true, description: '64-hex Hook document revision from sessions hooks inspect for CAS check' },
    ],
    output: { kind: 'table', path: 'entries', columns: ['registrationId', 'tool', 'state', 'label', 'target', 'detail'], metadata: ['state', 'icodeBound'] },
    outputDescription: 'Refreshed HookInspection after removing the stale registration.',
    examples: [{
      description: 'Forget a stale git hook registration',
      values: {
        'operation-id': 'hook-forget-1',
        registration: 'git-0123456789abcdef-post-commit',
        target: '{"tool":"git","repo":"/work/repo","kind":"post-commit"}',
        'expected-revision': '0'.repeat(64),
      },
    }],
    propertySchemas: {
      registration: { type: 'string', pattern: HOOK_REGISTRATION_PATTERN },
      target: { type: 'string', minLength: 2, maxLength: 8192 },
      'expected-revision': { type: 'string', pattern: HOOK_REVISION_PATTERN },
    },
  },
  {
    id: 'sessions-hooks-discard',
    action: 'hooks.discard',
    path: ['sessions', 'hooks', 'discard'],
    effect: 'write',
    description: 'Discard ledger registrations for a vanished or undeclared Hook binding',
    summary: 'Discard data-platform ledger registrations for an unreachable declared iCode configRoot or vanished/undeclared git repo+kind binding.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'config-root', type: 'string', resolvePath: 'cwd', description: 'Declared iCode config root of a vanished binding (mutually exclusive with --repo and --kind)' },
      { name: 'repo', type: 'string', resolvePath: 'cwd', description: 'Git repository root of a vanished/undeclared binding (must be paired with --kind)' },
      { name: 'kind', type: 'string', description: 'Git hook kind identifier (must be paired with --repo)' },
    ],
    output: { kind: 'record', columns: ['discarded', 'retired', 'hooks.state'] },
    outputDescription: 'HookDiscardResult containing discarded registration IDs, retired native documents, and refreshed HookInspection.',
    examples: [
      { description: 'Discard vanished iCode binding', values: { 'operation-id': 'hook-discard-1', 'config-root': '/home/user/.chrys' } },
      { description: 'Discard vanished git binding', values: { 'operation-id': 'hook-discard-2', repo: '/work/deleted-repo', kind: 'post-commit' } },
    ],
    propertySchemas: {
      'config-root': { type: 'string', minLength: 1, maxLength: 1024 },
      repo: { type: 'string', minLength: 1, maxLength: 1024 },
      kind: { type: 'string', pattern: HOOK_KIND_PATTERN },
    },
  },
  {
    id: 'sessions-capture-status',
    action: 'shared-session.capture.operation',
    path: ['sessions', 'capture-status'],
    effect: 'read',
    description: 'Look up the durable receipt and state of a shared-session capture operation',
    summary: 'Inspect the durable SharedSessionQueue capture operation state (reserved, opening, capturing, completed, aborted) and receipt by operation ID.',
    options: [
      { name: 'operation-id', type: 'string', required: true, description: 'Capture operation ID previously passed to sessions capture' },
    ],
    output: { kind: 'record', columns: ['state', 'fingerprint', 'scope.kind', 'scope.sessionSpaceId'] },
    outputDescription: 'Durable CaptureOperation { fingerprint, scope, state, receipt? } or null if no capture operation exists for this account partition.',
    examples: [{ description: 'Check status of a capture operation', values: { 'operation-id': 'capture-op-1' } }],
  },
  {
    id: 'sessions-capture-abandon',
    action: 'shared-session.capture.abandon',
    path: ['sessions', 'capture-abandon'],
    effect: 'write',
    description: 'Abandon an uncertain opening shared-session capture operation',
    summary: 'Mark an uncertain opening capture operation as aborted so the caller can safely start a fresh capture without duplicating exports.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'target-operation-id', type: 'string', description: 'Opening capture operation ID to abandon (required unless supplied in --input / --input-file)' },
      { name: 'scope', type: 'string', description: 'JSON SessionStorageScope { kind: "personal-session", sessionSpaceId } or { kind: "project-session", projectId } (required unless supplied in --input)' },
      INPUT_OPTION('{ targetOperationId, scope, operationId? }'),
    ],
    output: { kind: 'record', columns: ['state'] },
    outputDescription: 'Abandon receipt { state: "aborted" }.',
    examples: [{
      description: 'Abandon an uncertain opening capture',
      values: {
        'operation-id': 'abandon-op-1',
        'target-operation-id': 'capture-op-1',
        scope: '{"kind":"personal-session","sessionSpaceId":"personal-space-1"}',
      },
    }],
    propertySchemas: {
      'target-operation-id': { type: 'string', pattern: OPAQUE_ID_PATTERN },
      scope: { type: 'string', minLength: 2, maxLength: 4096 },
    },
  },
  {
    id: 'sessions-capture-abort',
    action: 'shared-session.capture.abort',
    path: ['sessions', 'capture-abort'],
    effect: 'write',
    description: 'Abort an active in-progress shared-session capture and close its native export handle',
    summary: 'Discard an active in-progress shared-session capture stage for a local native session and close any open native export handle.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'session-id', type: 'string', description: 'Native local session ID whose active capture should be aborted (required unless supplied in --input / --input-file)' },
      { name: 'workspace-id', type: 'string', description: 'Workspace identifier of the active capture (required unless supplied in --input)' },
      { name: 'instance-id', type: 'string', description: 'Exact local iCode instanceId for nativeOwner (mutually exclusive with --native-owner)' },
      { name: 'native-owner', type: 'string', description: 'JSON SessionOwner { adapterId: "chrys", instanceId, environment: "local" } (alternative to --instance-id)' },
      { name: 'scope', type: 'string', description: 'Optional JSON SessionStorageScope to narrow which capture stage is aborted' },
      INPUT_OPTION('{ sessionId, workspaceId, nativeOwner, scope?, operationId? }'),
    ],
    output: { kind: 'record', columns: ['outcome', 'cleanupError'] },
    outputDescription: 'Abort receipt { outcome: "discarded", cleanupError? }.',
    examples: [{
      description: 'Abort an active local session capture',
      values: {
        'operation-id': 'abort-op-1',
        'session-id': 'aaaaaaaa-1111-2222-3333-444444444444',
        'workspace-id': 'workspace-1',
        'instance-id': '/usr/local/bin/icode',
      },
    }],
    propertySchemas: {
      'session-id': { type: 'string', pattern: OPAQUE_ID_PATTERN },
      'workspace-id': { type: 'string', pattern: OPAQUE_ID_PATTERN },
      'instance-id': { type: 'string', minLength: 1, maxLength: 8192 },
      'native-owner': { type: 'string', minLength: 2, maxLength: 8192 },
      scope: { type: 'string', minLength: 2, maxLength: 4096 },
    },
  },
  {
    id: 'sessions-report',
    action: 'report.query',
    path: ['sessions', 'report'],
    effect: 'read',
    description: 'Query reported sessions, events, aggregate stats, or body status from data-platform-server',
    summary: 'Multiplexed read query across reported sessions, events, stats, and body-status using --kind and either flat flags or --input.',
    options: [
      { name: 'kind', type: 'string', required: true, enum: ['sessions', 'events', 'stats', 'body-status'], description: 'Declared action: sessions, events, stats, body-status' },
      { name: 'session-id', type: 'string', description: 'Session ID (required for events and body-status)' },
      { name: 'event-type', type: 'string', description: 'Event type filter (events kind only)' },
      { name: 'from', type: 'string', description: 'Start date/timestamp (required for stats kind)' },
      { name: 'to', type: 'string', description: 'End date/timestamp (required for stats kind)' },
      { name: 'page-cursor', type: 'string', description: 'Pagination cursor (sessions and events kinds)' },
      { name: 'limit', type: 'integer', description: `Maximum rows per page (1-${MAX_PAGE_LIMIT}; sessions and events kinds)` },
      INPUT_OPTION('{ pageCursor?, limit?, sessionId?, eventType?, from?, to? }'),
    ],
    output: {
      kind: 'record',
      actions: {
        sessions: { kind: 'table', path: 'items', columns: ['sessionId', 'title', 'turns', 'messages', 'totalTokens', 'capture', 'bodyState', 'capturedAt'], metadata: ['nextCursor'] },
        events: { kind: 'table', path: 'items', columns: ['sessionId', 'sequence', 'eventType', 'turnId', 'toolName', 'durationMs', 'at', 'coverage'], metadata: ['nextCursor', 'truncated'] },
        stats: { kind: 'table', path: 'items', columns: ['bucket', 'sessions', 'turns', 'events', 'gaps', 'unparsed'], metadata: ['from', 'to'] },
        'body-status': { kind: 'record', columns: ['bodyState', 'partial', 'checked', 'total'] },
      },
    },
    outputDescription: 'Report result matching the selected --kind (SessionPage, EventPage, StatsPage, or BodyStatusResult).',
    examples: [
      { description: 'List reported sessions', values: { kind: 'sessions', limit: 20 } },
      { description: 'Query reported stats for a date range', values: { kind: 'stats', from: '2026-11-01', to: '2026-11-28' } },
      { description: 'Check session body integrity status', values: { kind: 'body-status', 'session-id': 'aaaaaaaa-1111-2222-3333-444444444444' } },
    ],
    propertySchemas: {
      'session-id': { type: 'string', minLength: 1, maxLength: 128 },
      'event-type': { type: 'string', minLength: 1, maxLength: 128 },
      from: { type: 'string', minLength: 1, maxLength: 64 },
      to: { type: 'string', minLength: 1, maxLength: 64 },
      'page-cursor': { type: 'string', minLength: 1, maxLength: 512 },
      limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE_LIMIT },
    },
    documentationActions: {
      sessions: {
        summary: 'List reported sessions with cursor pagination',
        inputSchema: { type: 'object', properties: { kind: { const: 'sessions' }, 'page-cursor': { type: 'string', maxLength: 512 }, limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE_LIMIT }, input: { type: 'string' } }, required: ['kind'], additionalProperties: false },
        outputDescription: 'SessionPage { items: SessionRow[], nextCursor? }.',
        examples: [{ description: 'List reported sessions', values: { kind: 'sessions', limit: 20 } }],
      },
      events: {
        summary: 'List reported events for one session',
        inputSchema: { type: 'object', properties: { kind: { const: 'events' }, 'session-id': { type: 'string', maxLength: 128 }, 'event-type': { type: 'string', maxLength: 128 }, 'page-cursor': { type: 'string', maxLength: 512 }, limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE_LIMIT }, input: { type: 'string' } }, required: ['kind'], additionalProperties: false },
        outputDescription: 'EventPage { items: EventRow[], nextCursor?, truncated }.',
        examples: [{ description: 'List events for one session', values: { kind: 'events', 'session-id': 'aaaaaaaa-1111-2222-3333-444444444444', limit: 50 } }],
      },
      stats: {
        summary: 'Read reported aggregate statistics over a time window',
        inputSchema: { type: 'object', properties: { kind: { const: 'stats' }, from: { type: 'string', maxLength: 64 }, to: { type: 'string', maxLength: 64 }, input: { type: 'string' } }, required: ['kind'], additionalProperties: false },
        outputDescription: 'StatsPage { items: StatsRow[], from, to }.',
        examples: [{ description: 'Read aggregate stats', values: { kind: 'stats', from: '2026-11-01', to: '2026-11-28' } }],
      },
      'body-status': {
        summary: 'Run three-way body integrity status check for a reported session',
        inputSchema: { type: 'object', properties: { kind: { const: 'body-status' }, 'session-id': { type: 'string', maxLength: 128 }, input: { type: 'string' } }, required: ['kind'], additionalProperties: false },
        outputDescription: 'BodyStatusResult { bodyState, partial?, checked, total, objects[] }.',
        examples: [{ description: 'Check session body status', values: { kind: 'body-status', 'session-id': 'aaaaaaaa-1111-2222-3333-444444444444' } }],
      },
    },
  },
]

export const dataPlatformCliContributions: DataPlatformCliContribution[] = commandSpecs.map(buildContribution)

export const dataPlatformCliContributionByAction: ReadonlyMap<string, DataPlatformCliContribution> = new Map(
  dataPlatformCliContributions.map(item => [item.action, item]),
)

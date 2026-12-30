// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BundleArtifact, CliParameter } from '@icode-teams/plugin-sdk/host'

export type SessionManagementCliContribution = NonNullable<BundleArtifact['manifest']['cliCommands']>[number]
export type SessionManagementCliOutput = NonNullable<SessionManagementCliContribution['output']>

const OPAQUE_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'

const STANDARD_ERRORS: Record<string, string> = {
  'invalid-input': 'A CLI option, cursor, identifier, or JSON payload is invalid.',
  'permission-denied': 'The current account is unauthenticated or lacks project/session access.',
  'not-found': 'The requested session, snapshot, project contribution, or operation was not found.',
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

interface CommandSpec {
  id: string
  action: string
  path: string[]
  effect: 'read' | 'write'
  requiresRevision?: boolean
  description: string
  summary: string
  options: CliParameter[]
  output: SessionManagementCliOutput
  outputDescription: string
  examples: Array<{ description: string; values: Record<string, unknown> }>
  propertySchemas?: Record<string, Record<string, unknown>>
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
  if (option.name === 'operation-id' || option.name === 'project' || option.name === 'binding-id' || option.name === 'request-id') {
    return { type: 'string', pattern: OPAQUE_ID_PATTERN, description: option.description }
  }
  return { type: 'string', minLength: 1, maxLength: 128_000, description: option.description }
}

function buildContribution(spec: CommandSpec): SessionManagementCliContribution {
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
    inputContract: `session-management.${spec.action}.input.v1`,
    outputContract: `session-management.${spec.action}.result.v1`,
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
    },
  }
}

const commandSpecs: CommandSpec[] = [
  {
    id: 'sessions-project-list',
    action: 'project-session.list',
    path: ['sessions', 'project', 'list'],
    effect: 'read',
    description: 'List shared sessions contributed to a project',
    summary: 'List active project shared sessions with pagination cursor and latest ready cloud snapshot metadata.',
    options: [
      { name: 'project', type: 'string', description: 'Project ID (required unless supplied in --input / --input-file)' },
      { name: 'limit', type: 'integer', description: 'Maximum project sessions per page (1-100)' },
      { name: 'after', type: 'string', description: 'Opaque cursor from previous page next field' },
      INPUT_OPTION('{ projectId, limit?, after? }'),
    ],
    output: {
      kind: 'table',
      path: 'sessions',
      columns: ['sessionId', 'title', 'ownerId', 'latestReadySnapshotRef.sourceRevision', 'syncedAt', 'claimedAt'],
      metadata: ['next'],
    },
    outputDescription: 'ProjectSessionPage containing sessions (ProjectSessionEntry[]) and optional next cursor.',
    examples: [{ description: 'List shared sessions in a project', values: { project: 'example-project', limit: 20 } }],
    propertySchemas: {
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      after: { type: 'string', pattern: OPAQUE_ID_PATTERN },
    },
  },
  {
    id: 'sessions-project-get',
    action: 'project-session.get',
    path: ['sessions', 'project', 'get'],
    effect: 'read',
    description: 'Get details of one project shared session',
    summary: 'Read authoritative metadata, source identity, and latest ready snapshot reference for one project shared session.',
    options: [
      { name: 'project', type: 'string', description: 'Project ID (required unless supplied in --input / --input-file)' },
      { name: 'session-id', type: 'string', description: 'Project shared session ID (required unless supplied in --input / --input-file)' },
      INPUT_OPTION('{ projectId, sessionId }'),
    ],
    output: {
      kind: 'record',
      columns: ['sessionId', 'title', 'ownerId', 'streamId', 'scopeRevision', 'latestReadySnapshotRef.snapshotId', 'latestReadySnapshotRef.sourceRevision', 'syncedAt', 'claimedAt'],
    },
    outputDescription: 'ProjectSessionEntry containing sessionId, scope, bindingId, scopeRevision, streamId, ownerId, selection, identity, title, claimedAt?, syncedAt?, and latestReadySnapshotRef?.',
    examples: [{ description: 'Inspect one project shared session', values: { project: 'example-project', 'session-id': 'session-abc123' } }],
    propertySchemas: { 'session-id': { type: 'string', pattern: OPAQUE_ID_PATTERN } },
  },
  {
    id: 'sessions-project-claim',
    action: 'project-session.claim',
    path: ['sessions', 'project', 'claim'],
    effect: 'write',
    description: 'Share a local session or claim an owned stream into a project',
    summary: 'Explicitly share a local native session to a project (via project-session.assign using --session-id and --instance-id/--native-owner) or claim an already registered owner stream (via project-session.claim using --stream-id).',
    options: [
      OPERATION_ID_OPTION,
      { name: 'project', type: 'string', description: 'Target project ID (required unless supplied in --input / --input-file)' },
      { name: 'session-id', type: 'string', description: 'Local native session ID to share into the project (mutually exclusive with --stream-id)' },
      { name: 'instance-id', type: 'string', description: 'Exact local iCode instanceId for nativeOwner (used with --session-id; mutually exclusive with --native-owner)' },
      { name: 'native-owner', type: 'string', description: 'JSON SessionOwner { adapterId: "chrys", instanceId, environment: "local" } (alternative to --instance-id)' },
      { name: 'stream-id', type: 'string', description: 'Registered owner stream ID to claim directly on session-management-server (mutually exclusive with --session-id)' },
      INPUT_OPTION('{ projectId, sessionId?, nativeOwner?, streamId?, operationId? }'),
    ],
    output: { kind: 'record', columns: ['sessionId', 'bindingId', 'projectId', 'scope.projectId', 'scopeRevision', 'streamId'] },
    outputDescription: 'ProjectSessionContext (when sharing a local session via project-session.assign) or server claim receipt (sessionId, projectId, scope, bindingId, scopeRevision, streamId, latestReadySnapshotRef?).',
    examples: [
      { description: 'Share a local session to a project', values: { 'operation-id': 'claim-op-1', project: 'example-project', 'session-id': 'aaaaaaaa-1111-2222-3333-444444444444', 'instance-id': '/usr/local/bin/icode' } },
      { description: 'Claim an owned registered stream directly', values: { 'operation-id': 'claim-op-2', project: 'example-project', 'stream-id': 'stream-1' } },
    ],
    propertySchemas: {
      'session-id': { type: 'string', pattern: OPAQUE_ID_PATTERN },
      'stream-id': { type: 'string', pattern: OPAQUE_ID_PATTERN },
      'instance-id': { type: 'string', minLength: 1, maxLength: 8192 },
    },
  },
  {
    id: 'sessions-project-assignment',
    action: 'project-session.assignment.get',
    path: ['sessions', 'project', 'assignment'],
    effect: 'read',
    description: 'Check whether a local native session is assigned to a project shared session',
    summary: 'Look up the persisted local project assignment context (ProjectSessionContext or null) for a local native session and iCode instance.',
    options: [
      { name: 'session-id', type: 'string', description: 'Local native session ID (required unless supplied in --input / --input-file)' },
      { name: 'instance-id', type: 'string', description: 'Exact local iCode instanceId for nativeOwner (mutually exclusive with --native-owner)' },
      { name: 'native-owner', type: 'string', description: 'JSON SessionOwner { adapterId: "chrys", instanceId, environment: "local" } (alternative to --instance-id)' },
      INPUT_OPTION('{ sessionId, nativeOwner }'),
    ],
    output: { kind: 'record', columns: ['scope.projectId', 'bindingId', 'scopeRevision'] },
    outputDescription: 'ProjectSessionContext { scope: { kind: "project-session", projectId }, bindingId, scopeRevision } or null if unassigned.',
    examples: [{
      description: 'Inspect local project assignment for a session',
      values: { 'session-id': 'aaaaaaaa-1111-2222-3333-444444444444', 'instance-id': '/usr/local/bin/icode' },
    }],
    propertySchemas: {
      'session-id': { type: 'string', pattern: OPAQUE_ID_PATTERN },
      'instance-id': { type: 'string', minLength: 1, maxLength: 8192 },
      'native-owner': { type: 'string', minLength: 2, maxLength: 8192 },
    },
  },
  {
    id: 'sessions-project-versions',
    action: 'project-session.versions.list',
    path: ['sessions', 'project', 'versions'],
    effect: 'read',
    description: 'List immutable historical snapshot versions of a project shared session',
    summary: 'List published snapshot versions for a project shared session in descending sourceRevision order.',
    options: [
      { name: 'project', type: 'string', description: 'Project ID (required unless supplied in --input / --input-file)' },
      { name: 'session-id', type: 'string', description: 'Project shared session ID (required unless supplied in --input / --input-file)' },
      { name: 'limit', type: 'integer', description: 'Maximum versions per page (1-100)' },
      { name: 'before', type: 'integer', description: 'Return versions with sourceRevision strictly less than this cursor (>= 1)' },
      INPUT_OPTION('{ projectId, sessionId, limit?, before? }'),
    ],
    output: { kind: 'table', path: 'versions', columns: ['snapshotRef.snapshotId', 'snapshotRef.sourceRevision', 'syncedAt'], metadata: ['next'] },
    outputDescription: 'Version page containing versions ([{ snapshotRef, syncedAt }]) and optional next sourceRevision cursor.',
    examples: [{ description: 'List snapshot versions of a project session', values: { project: 'example-project', 'session-id': 'session-abc123', limit: 20 } }],
    propertySchemas: {
      'session-id': { type: 'string', pattern: OPAQUE_ID_PATTERN },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      before: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    },
  },
  {
    id: 'sessions-project-lineage',
    action: 'project-session.children.get',
    path: ['sessions', 'project', 'lineage'],
    effect: 'read',
    description: 'Query derivation origin and derived child sessions for a project shared session',
    summary: 'Inspect upstream derivation origin (shared-session.lineage.origin.get) and/or downstream derived child sessions (project-session.children.get) for a project shared session.',
    options: [
      { name: 'project', type: 'string', description: 'Project ID (required unless supplied in --input / --input-file)' },
      { name: 'session-id', type: 'string', description: 'Project shared session ID (required unless supplied in --input / --input-file)' },
      { name: 'direction', type: 'string', enum: ['both', 'origin', 'children'], description: 'Lineage direction to query: both (default), origin, or children' },
      { name: 'limit', type: 'integer', description: 'Maximum derived children per page (1-100; applies when direction is both or children)' },
      { name: 'after', type: 'string', description: 'Opaque cursor for derived children pagination (cannot combine with --direction origin)' },
      INPUT_OPTION('{ projectId, sessionId, direction?, limit?, after? }'),
    ],
    output: { kind: 'record', columns: ['projectId', 'sessionId', 'origin.parent.sessionId', 'origin.parent.snapshotId', 'origin.parent.sourceRevision', 'next'] },
    outputDescription: 'Lineage projection containing projectId, sessionId, optional origin ({ child, parent, requestId?, origin?, recordedAt? }), optional children (SessionLineageChild[]), and optional next cursor.',
    examples: [
      { description: 'Query both origin and derived children', values: { project: 'example-project', 'session-id': 'session-abc123' } },
      { description: 'Query next page of derived children', values: { project: 'example-project', 'session-id': 'session-abc123', direction: 'children', limit: 20 } },
    ],
    propertySchemas: {
      'session-id': { type: 'string', pattern: OPAQUE_ID_PATTERN },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      after: { type: 'string', pattern: OPAQUE_ID_PATTERN },
    },
  },
  {
    id: 'sessions-project-references',
    action: 'project-session.references.get',
    path: ['sessions', 'project', 'references'],
    effect: 'read',
    description: 'Inspect derived sessions and task links referencing a project shared session',
    summary: 'Read the authoritative reference tree and revocable flag showing which derived sessions or task links protect a project shared session from revocation.',
    options: [
      { name: 'project', type: 'string', description: 'Project ID (required unless supplied in --input / --input-file)' },
      { name: 'session-id', type: 'string', description: 'Project shared session ID (required unless supplied in --input / --input-file)' },
      INPUT_OPTION('{ projectId, sessionId }'),
    ],
    output: { kind: 'record', columns: ['sessionId', 'title', 'revocable'] },
    outputDescription: 'ProjectSessionReferences containing sessionId, title?, references (recursive ProjectSessionReference tree), and revocable boolean.',
    examples: [{ description: 'Check references blocking revocation', values: { project: 'example-project', 'session-id': 'session-abc123' } }],
    propertySchemas: { 'session-id': { type: 'string', pattern: OPAQUE_ID_PATTERN } },
  },
  {
    id: 'sessions-project-revoke',
    action: 'project-session.revoke',
    path: ['sessions', 'project', 'revoke'],
    effect: 'write',
    description: 'Revoke a project shared session contribution (leaf-only; reports protection reasons when referenced)',
    summary: 'Request server-authoritative revocation of a project shared session. Returns { revoked: true, revokedAt, references } on success or { revoked: false, references } when protected by derived sessions or task references.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'project', type: 'string', description: 'Project ID (required unless supplied in --input / --input-file)' },
      { name: 'session-id', type: 'string', description: 'Project shared session ID to revoke (required unless supplied in --input / --input-file)' },
      INPUT_OPTION('{ projectId, sessionId, operationId? }'),
    ],
    output: { kind: 'record', columns: ['revoked', 'revokedAt', 'references.sessionId', 'references.revocable'] },
    outputDescription: 'Revocation outcome containing revoked (true/false), optional revokedAt timestamp, and authoritative references tree.',
    examples: [{ description: 'Revoke a shared project session', values: { 'operation-id': 'revoke-op-1', project: 'example-project', 'session-id': 'session-abc123' } }],
    propertySchemas: { 'session-id': { type: 'string', pattern: OPAQUE_ID_PATTERN } },
  },
  {
    id: 'sessions-project-read',
    action: 'project-session.read',
    path: ['sessions', 'project', 'read'],
    effect: 'read',
    description: 'Read paginated full conversation messages of a project shared session snapshot',
    summary: 'Materialize and read human-readable conversation messages from a project shared session snapshot using --offset cursor or 1-based --page pagination.',
    options: [
      { name: 'project', type: 'string', description: 'Project ID (required unless supplied in --input / --input-file)' },
      { name: 'session-id', type: 'string', description: 'Project shared session ID (required unless supplied in --input / --input-file)' },
      { name: 'snapshot-id', type: 'string', description: 'Optional immutable snapshot ID; omit to read the session latestReadySnapshotRef' },
      { name: 'offset', type: 'integer', description: '0-based message cursor offset (default 0; mutually exclusive with --page)' },
      { name: 'page', type: 'integer', description: '1-based page number computed as (page - 1) * limit (mutually exclusive with --offset)' },
      { name: 'limit', type: 'integer', description: 'Messages per page (1-100, default 30)' },
      INPUT_OPTION('{ projectId, sessionId, snapshotId?, offset?, page?, limit? }'),
    ],
    output: { kind: 'table', path: 'messages', columns: ['role', 'compressed', 'content'], metadata: ['state', 'projectId', 'sessionId', 'snapshotId', 'offset', 'limit', 'total', 'next'] },
    outputDescription: 'Reader page containing state (ready/preparing), projectId, sessionId, snapshotId, offset, limit, and when ready: messages ([{ role, content, compressed }]), total, and optional next offset cursor.',
    examples: [
      { description: 'Read the first 30 messages of the latest ready snapshot', values: { project: 'example-project', 'session-id': 'session-abc123', page: 1, limit: 30 } },
      { description: 'Read next page by offset cursor', values: { project: 'example-project', 'session-id': 'session-abc123', 'snapshot-id': 'snap-1', offset: 30, limit: 30 } },
    ],
    propertySchemas: {
      'session-id': { type: 'string', pattern: OPAQUE_ID_PATTERN },
      'snapshot-id': { type: 'string', pattern: OPAQUE_ID_PATTERN },
      offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      page: { type: 'integer', minimum: 1, maximum: 1_000_000 },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    },
  },
  {
    id: 'sessions-project-options',
    action: 'project-session.options',
    path: ['sessions', 'project', 'options'],
    effect: 'read',
    description: 'List local iCode instances, project directory bindings, and local native sessions available for project sharing or forking',
    summary: 'Inspect available local iCode instances, project directory bindings, active selection, and native local session candidates for a project.',
    options: [
      { name: 'project', type: 'string', description: 'Project ID (required unless supplied in --input / --input-file)' },
      { name: 'binding-id', type: 'string', description: 'Optional local project directory binding ID to inspect' },
      { name: 'cursor', type: 'string', description: 'Optional cursor for paging local native sessions' },
      INPUT_OPTION('{ projectId, bindingId?, cursor? }'),
    ],
    output: { kind: 'table', path: 'sources', columns: ['sessionId', 'title', 'workspaceId', 'owner.instanceId'], metadata: ['instances', 'bindings', 'selection', 'cursor'] },
    outputDescription: 'Project session options containing instances[], bindings[], selection, sources[], and optional cursor.',
    examples: [{ description: 'Inspect local sharing/fork options for a project', values: { project: 'example-project' } }],
  },
  {
    id: 'sessions-project-fork-prepare',
    action: 'project-session.fork.prepare',
    path: ['sessions', 'project', 'fork-prepare'],
    effect: 'write',
    description: 'Prepare an independent conversation or native session fork',
    summary: 'Use --mode qa for conversation history or --mode native with --snapshot-id. For linked tasks use task session fork prepare. Reuse --operation-id on retry.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'project', type: 'string', description: 'Project ID (required unless supplied in --input / --input-file)' },
      { name: 'session-id', type: 'string', description: 'Source project shared session ID (required unless supplied in --input)' },
      { name: 'mode', type: 'string', enum: ['qa', 'native'], description: 'qa for conversation, native for exact snapshot' },
      { name: 'text-version', type: 'string', description: 'Optional fixed conversation version for qa' },
      { name: 'snapshot-id', type: 'string', description: 'Required only for native' },
      { name: 'instance-id', type: 'string', description: 'Exact target local iCode instanceId (required unless supplied in --input)' },
      { name: 'binding-id', type: 'string', description: 'Target local project directory binding ID (required unless supplied in --input)' },
      { name: 'directory-revision', type: 'integer', description: 'Expected local project directory binding revision (>= 1; required unless supplied in --input)' },
      { name: 'role', type: 'string', description: 'Target iCode agent role (required unless supplied in --input)' },
      { name: 'model', type: 'string', description: 'Target iCode model identifier (required unless supplied in --input)' },
      INPUT_OPTION('{ projectId, sessionId, mode, textVersion?, snapshotId?, requestId?, owner, directory: { bindingId, expectedRevision }, configuration: { role, model } }'),
    ],
    output: { kind: 'record', columns: ['requestId', 'projectId', 'stage', 'historyLoaded', 'native.sessionId', 'projectSessionId'] },
    outputDescription: 'ProjectSessionForkReceipt containing requestId, projectId, sourceText or sourceSnapshot, directory, owner, configuration, stage, historyLoaded, and optional native/projectSessionId/derivation.',
    examples: [
      {
        description: 'Prepare a project session fork',
        values: {
          'operation-id': 'fork-req-1',
          project: 'example-project',
          'session-id': 'session-abc123',
          'snapshot-id': 'snap-1',
          'instance-id': '/usr/local/bin/icode',
          'binding-id': 'default',
          'directory-revision': 1,
          role: 'agent',
          model: 'deepseek',
        },
      },
    ],
    propertySchemas: {
      'session-id': { type: 'string', pattern: OPAQUE_ID_PATTERN },
      'snapshot-id': { type: 'string', pattern: OPAQUE_ID_PATTERN },
      'instance-id': { type: 'string', minLength: 1, maxLength: 8192 },
      'directory-revision': { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      role: { type: 'string', minLength: 1, maxLength: 4096 },
      model: { type: 'string', minLength: 1, maxLength: 4096 },
    },
  },
  {
    id: 'sessions-project-fork-get',
    action: 'project-session.fork.get',
    path: ['sessions', 'project', 'fork-get'],
    effect: 'read',
    description: 'Read current status of a prepared project session fork request',
    summary: 'Inspect the current stage and receipt of a previously prepared project session fork.',
    options: [
      { name: 'project', type: 'string', description: 'Project ID (required unless supplied in --input / --input-file)' },
      { name: 'request-id', type: 'string', description: 'Fork request ID from fork-prepare (required unless supplied in --input / --input-file)' },
      INPUT_OPTION('{ projectId, requestId }'),
    ],
    output: { kind: 'record', columns: ['requestId', 'projectId', 'stage', 'historyLoaded', 'native.sessionId', 'projectSessionId'] },
    outputDescription: 'ProjectSessionForkReceipt reflecting the current native import and fork completion state.',
    examples: [{ description: 'Check status of a prepared fork', values: { project: 'example-project', 'request-id': 'fork-req-1' } }],
  },
  {
    id: 'sessions-project-fork-load',
    action: 'project-session.fork.load',
    path: ['sessions', 'project', 'fork-load'],
    effect: 'write',
    description: 'Load immutable snapshot history into a prepared forked session and record derivation lineage',
    summary: 'Advance a prepared project session fork by loading history into the native instance and recording project assignment and derivation lineage.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'project', type: 'string', description: 'Project ID (required unless supplied in --input / --input-file)' },
      { name: 'request-id', type: 'string', description: 'Fork request ID from fork-prepare (required unless supplied in --input / --input-file)' },
      INPUT_OPTION('{ projectId, requestId, operationId? }'),
    ],
    output: { kind: 'record', columns: ['requestId', 'projectId', 'stage', 'historyLoaded', 'native.sessionId', 'projectSessionId'] },
    outputDescription: 'ProjectSessionForkReceipt with loaded native history, projectSessionId, context, and derivation.',
    examples: [{ description: 'Load history for a prepared fork', values: { 'operation-id': 'fork-load-1', project: 'example-project', 'request-id': 'fork-req-1' } }],
  },
  {
    id: 'sessions-project-fork-open',
    action: 'project-session.fork.open',
    path: ['sessions', 'project', 'fork-open'],
    effect: 'write',
    description: 'Open a loaded forked session in the local iCode instance',
    summary: 'Open a loaded project session fork in the target local iCode instance and confirm fork completion.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'project', type: 'string', description: 'Project ID (required unless supplied in --input / --input-file)' },
      { name: 'request-id', type: 'string', description: 'Fork request ID from fork-prepare (required unless supplied in --input / --input-file)' },
      INPUT_OPTION('{ projectId, requestId, operationId? }'),
    ],
    output: { kind: 'record', columns: ['requestId', 'projectId', 'stage', 'historyLoaded', 'native.sessionId', 'projectSessionId'] },
    outputDescription: 'ProjectSessionForkReceipt reflecting opened native session and recorded derivation.',
    examples: [{ description: 'Open a loaded forked session', values: { 'operation-id': 'fork-open-1', project: 'example-project', 'request-id': 'fork-req-1' } }],
  },
]

export const sessionManagementCliContributions: SessionManagementCliContribution[] = commandSpecs.map(buildContribution)

export const sessionManagementCliContributionByAction: ReadonlyMap<string, SessionManagementCliContribution> = new Map(
  sessionManagementCliContributions.map(item => [item.action, item]),
)

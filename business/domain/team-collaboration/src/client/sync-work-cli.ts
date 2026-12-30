// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginCliActionDocumentation, PluginCliContribution, PluginCliOutput, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import type { ICodeAssociatedSessionsCommand, ICodeEntryCommand, ICodeEntryPreviewCommand, ICodeRecentSessionsCommand } from '../../contracts/icode-entry.js'
import { checkedTaskSyncCommand, type TaskSyncCommand } from '../../contracts/task-sync.js'
import type { CollaborationWorkCommand, ProjectWorkLaunchCommand } from '../../contracts/work.js'

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const uuidExample = '11111111-1111-4111-8111-111111111111'
const digestExample = 'a'.repeat(64)

const syncReadKinds = ['connections', 'latest', 'status', 'source'] as const
const syncWriteKinds = ['start', 'cancel', 'retry'] as const
const icodeReadKinds = ['environment-preview', 'preview', 'sessions', 'recent', 'status'] as const
const icodeWriteKinds = ['open', 'check'] as const
const workLaunchReadKinds = ['project-instances', 'project-get', 'release-instances', 'release-get'] as const
const workLaunchWriteKinds = [
  'project-prepare', 'project-start', 'project-reconcile', 'project-review',
  'release-prepare', 'release-start', 'release-reconcile', 'release-attach', 'release-association-reconcile',
  'task-context-review', 'task-session-resume',
] as const

const commonErrors: Record<string, string> = {
  'invalid-input': 'Invalid CLI arguments or JSON payload.',
  'permission-denied': 'The current account lacks authority for the project or resource.',
  'not-found': 'The requested job, session, project work or release association was not found.',
  'revision-conflict': 'The revision, preview proof or operation identity conflicts.',
  unsupported: 'Required local or remote dependency is unavailable.',
  'result-unknown': 'The result is uncertain; retain the original operation identity and reconcile before changing it.',
}

const wrappedOutput = (description: string) => ({
  type: 'object',
  properties: {
    status: { enum: ['ok', 'rejected', 'unknown'] },
    value: { description },
    error: { type: 'object', description: 'Error code and message.' },
  },
  required: ['status'],
})

function actionDoc(kind: string, summary: string, inputDescription: string, outputDescription: string, exampleInput: Record<string, unknown>, write = false): PluginCliActionDocumentation {
  const properties: Record<string, unknown> = {
    kind: { const: kind },
    input: { type: 'string', description: inputDescription },
    ...(write ? { 'operation-id': { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' } } : {}),
  }
  return {
    summary,
    inputSchema: { type: 'object', properties, required: write ? ['kind', 'input', 'operation-id'] : ['kind', 'input'], additionalProperties: false },
    outputSchema: wrappedOutput(outputDescription),
    examples: [{ description: summary, values: { kind, input: JSON.stringify(exampleInput), ...(write ? { 'operation-id': 'sync-work-op-1' } : {}) } }],
    errors: commonErrors,
  }
}

const syncReadDocs: Record<(typeof syncReadKinds)[number], PluginCliActionDocumentation> = {
  connections: actionDoc('connections', 'List authorized GitHub/CodeHub/GitCode connections available for manual project task synchronization.', 'JSON object {scope:{projectId}}.', 'Array of TaskSyncConnection records.', { scope: { projectId: 'project-1' } }),
  latest: actionDoc('latest', 'Read the latest manual task synchronization job status for a project.', 'JSON object {scope:{projectId}}.', 'Latest TaskSyncStatus or null.', { scope: { projectId: 'project-1' } }),
  status: actionDoc('status', 'Inspect the status of a specific task synchronization job.', 'JSON object {scope:{projectId}, input:{jobId}}.', 'TaskSyncStatus record.', { scope: { projectId: 'project-1' }, input: { jobId: 'sync-job-1' } }),
  source: actionDoc('source', 'Read the external synchronization source record for a synchronized task.', 'JSON object {scope:{projectId,taskId}, input:{includeBody}}.', 'Synchronized external task source details.', { scope: { projectId: 'project-1', taskId: 'task-1' }, input: { includeBody: false } }),
}

const syncWriteDocs: Record<(typeof syncWriteKinds)[number], PluginCliActionDocumentation> = {
  start: actionDoc('start', 'Start a manual project task synchronization job; --operation-id supplies jobId.', 'JSON object {scope:{projectId}, input:{connectionId,connectionRevision,projectRepositoryId?}}.', 'TaskSyncStatus for the started job.', { scope: { projectId: 'project-1' }, input: { connectionId: 'conn-1', connectionRevision: 1 } }, true),
  cancel: actionDoc('cancel', 'Cancel a running task synchronization job; --operation-id supplies jobId.', 'JSON object {scope:{projectId}} (or {scope:{projectId}, input:{jobId}} matching --operation-id).', 'Cancelled TaskSyncStatus.', { scope: { projectId: 'project-1' } }, true),
  retry: actionDoc('retry', 'Retry a failed or cancelled task synchronization job; --operation-id supplies jobId.', 'JSON object {scope:{projectId}} (or {scope:{projectId}, input:{jobId}} matching --operation-id).', 'Retried TaskSyncStatus.', { scope: { projectId: 'project-1' } }, true),
}

const icodeReadDocs: Record<(typeof icodeReadKinds)[number], PluginCliActionDocumentation> = {
  'environment-preview': actionDoc('environment-preview', 'Preview local directory and managed iCode environment readiness for a project.', 'JSON object {projectId}.', 'Project local execution environment preview.', { projectId: 'project-1' }),
  preview: actionDoc('preview', 'Preview available new and recent iCode entry options and proofs for a project, task or node scope.', 'JSON object {scope:{projectId,taskId?,nodeId?}, part?:"new"|"recent", sourceRequestId?}.', 'ICodeEntryPreview with proofs and optional pendingOperation.', { scope: { projectId: 'project-1' } }),
  sessions: actionDoc('sessions', 'List associated iCode sessions for a project, task or node scope.', 'JSON object {scope:{projectId,taskId?,nodeId?}, offset?}.', 'ICodeAssociatedSessions {sessions,hasMore,nextOffset?}.', { scope: { projectId: 'project-1' } }),
  recent: actionDoc('recent', 'List recent iCode sessions across a project.', 'JSON object {projectId}.', 'Array of ICodeRecentSession entries.', { projectId: 'project-1' }),
  status: actionDoc('status', 'Poll the status of a local background iCode entry job without mutating local state.', 'JSON object {scope:{projectId,taskId?,nodeId?}, operationId, mode:"default"|"new", previewProof?, sourceRequestId?}.', 'ICodeEntryResult {status,message,requestId?,sessionId?,recovery?}.', { scope: { projectId: 'project-1' }, operationId: 'icode-op-1', mode: 'new' }),
}

const icodeWriteDocs: Record<(typeof icodeWriteKinds)[number], PluginCliActionDocumentation> = {
  open: actionDoc('open', 'Queue opening a new or recent managed iCode session for a project, task or node scope.', 'JSON object {scope:{projectId,taskId?,nodeId?}, mode:"default"|"new", previewProof?, sourceRequestId?}.', 'ICodeEntryResult {status,message,requestId?,sessionId?,recovery?}.', { scope: { projectId: 'project-1' }, mode: 'new', previewProof: digestExample }, true),
  check: actionDoc('check', 'Reconcile or verify an existing local iCode entry operation using its original --operation-id.', 'JSON object {scope:{projectId,taskId?,nodeId?}, mode:"default"|"new", previewProof?, sourceRequestId?}.', 'ICodeEntryResult {status,message,requestId?,sessionId?,recovery?}.', { scope: { projectId: 'project-1' }, mode: 'new', previewProof: digestExample }, true),
}

const workLaunchReadDocs: Record<(typeof workLaunchReadKinds)[number], PluginCliActionDocumentation> = {
  'project-instances': actionDoc('project-instances', 'List managed Agent instances available for launching project-stage work.', 'JSON object {projectId, selection:{stage,inputs,sourceIds,objects?,assistantScene?}}.', 'Managed Agent instances inventory.', { projectId: 'project-1', selection: { stage: 'content', inputs: [], sourceIds: [] } }),
  'project-get': actionDoc('project-get', 'Inspect an indexed project-stage work launch receipt and projectWork record.', 'JSON object {projectId, workId, requestId}.', '{receipt, projectWork, state}.', { projectId: 'project-1', workId: uuidExample, requestId: 'req-1' }),
  'release-instances': actionDoc('release-instances', 'List managed Agent instances available for a release tracking work selection.', 'JSON object {selection:{kind:"release", projectId, versionId, jobKind, featureId?, releaseId?}}.', 'Managed Agent instances inventory.', { selection: { kind: 'release', projectId: 'project-1', versionId: 'v1', jobKind: 'plan-version' } }),
  'release-get': actionDoc('release-get', 'Inspect a prepared release work launch receipt and its durable association.', 'JSON object {selection:{kind:"release", projectId, versionId, jobKind, featureId?, releaseId?}, requestId, associationId}.', '{state, receipt, association}.', { selection: { kind: 'release', projectId: 'project-1', versionId: 'v1', jobKind: 'plan-version' }, requestId: 'req-1', associationId: 'assoc-1' }),
}

const exampleOwner = { adapterId: 'chrys', instanceId: 'local', environment: 'local' }
const exampleDirectory = { bindingId: 'default', expectedRevision: 1 }
const exampleReleaseSelection = { kind: 'release', projectId: 'project-1', versionId: 'v1', jobKind: 'plan-version' }

const workLaunchWriteDocs: Record<(typeof workLaunchWriteKinds)[number], PluginCliActionDocumentation> = {
  'project-prepare': actionDoc('project-prepare', 'Reserve and prepare a managed local Agent launch for project-stage work; --operation-id supplies requestId.', 'JSON object {projectId, workId, selection, purpose, expectedRevision, owner, directory, configuration, mode}.', '{receipt, projectWork, state}.', { projectId: 'project-1', workId: uuidExample, selection: { stage: 'content', inputs: [], sourceIds: [] }, purpose: 'Review project work', expectedRevision: 0, owner: exampleOwner, directory: exampleDirectory, configuration: {}, mode: { kind: 'new' } }, true),
  'project-start': actionDoc('project-start', 'Start a prepared project-stage work launch; --operation-id supplies requestId.', 'JSON object {projectId, workId}.', '{receipt, projectWork, state}.', { projectId: 'project-1', workId: uuidExample }, true),
  'project-reconcile': actionDoc('project-reconcile', 'Reconcile an uncertain project-stage work launch; --operation-id supplies requestId.', 'JSON object {projectId, workId}.', '{receipt, projectWork, state}.', { projectId: 'project-1', workId: uuidExample }, true),
  'project-review': actionDoc('project-review', 'Reconcile and open native review for a project-stage work launch; --operation-id supplies requestId.', 'JSON object {projectId, workId}.', '{receipt, projectWork, state}.', { projectId: 'project-1', workId: uuidExample }, true),
  'release-prepare': actionDoc('release-prepare', 'Prepare a managed local Agent launch for release tracking; --operation-id supplies requestId.', 'JSON object {selection:{kind:"release",...}, directory, owner, configuration, mode, association:{associationId,expectedRevision}, supplement?}.', 'Release work preparation result {state, receipt, association}.', { selection: exampleReleaseSelection, directory: exampleDirectory, owner: exampleOwner, configuration: {}, mode: { kind: 'new' }, association: { associationId: 'assoc-1', expectedRevision: 0 } }, true),
  'release-start': actionDoc('release-start', 'Start a prepared release tracking Agent launch; --operation-id supplies requestId.', 'JSON object {selection:{kind:"release",...}, associationId}.', 'Release work launch result {state, receipt, association}.', { selection: exampleReleaseSelection, associationId: 'assoc-1' }, true),
  'release-reconcile': actionDoc('release-reconcile', 'Reconcile an uncertain release tracking Agent launch; --operation-id supplies requestId.', 'JSON object {selection:{kind:"release",...}, associationId}.', 'Release work reconcile result {state, receipt, association}.', { selection: exampleReleaseSelection, associationId: 'assoc-1' }, true),
  'release-attach': actionDoc('release-attach', 'Persist a release tracking launch association; --operation-id supplies operationId.', 'JSON object {selection:{kind:"release",...}, requestId, associationId, expectedRevision}.', 'Attached release association result.', { selection: exampleReleaseSelection, requestId: 'req-1', associationId: 'assoc-1', expectedRevision: 0 }, true),
  'release-association-reconcile': actionDoc('release-association-reconcile', 'Reconcile a release tracking association report; --operation-id supplies operationId.', 'JSON object {selection:{kind:"release",...}, requestId, associationId, expectedRevision, reportId?}.', 'Reconciled release association result.', { selection: exampleReleaseSelection, requestId: 'req-1', associationId: 'assoc-1', expectedRevision: 1 }, true),
  'task-context-review': actionDoc('task-context-review', 'Review and reconcile a prepared task context package in its bound native session; --operation-id supplies requestId.', 'JSON object {projectId}.', 'ContextPackageReceipt.', { projectId: 'project-1' }, true),
  'task-session-resume': actionDoc('task-session-resume', 'Resume an existing associated native iCode session for a task or node.', 'JSON object {scope:{projectId,taskId,nodeId?,linkId}, owner:{adapterId,instanceId,environment}, sessionId}.', 'Native session resume result.', { scope: { projectId: 'project-1', taskId: 'task-1', linkId: 'link-1' }, owner: exampleOwner, sessionId: 'session-1' }, true),
}

function multiplexedCommand(spec: {
  id: string
  action: SyncWorkCliAction
  path: string[]
  description: string
  effect: 'read' | 'write'
  kinds: readonly string[]
  actions: Record<string, PluginCliActionDocumentation>
  output: PluginCliOutput
  inputContract: string
  outputContract: string
}): PluginCliContribution {
  const write = spec.effect === 'write'
  return {
    id: spec.id,
    action: spec.action,
    effect: spec.effect,
    inputContract: spec.inputContract,
    outputContract: spec.outputContract,
    output: spec.output,
    definition: {
      path: ['collaboration', ...spec.path],
      description: spec.description,
      options: [
        { name: 'kind', type: 'string', required: true, enum: [...spec.kinds], description: `Declared action: ${spec.kinds.join(', ')}` },
        { name: 'input', type: 'string', required: true, description: 'Action JSON without action or contractVersion (supports --input-file <path|->); see --kind <action> --help --json' },
        ...(write ? [{ name: 'operation-id', type: 'string' as const, required: true, description: 'Stable operation / request / job identity; reuse to reconcile' }] : []),
      ],
    },
    documentation: {
      summary: spec.description,
      inputSchema: {
        type: 'object',
        properties: {
          kind: { enum: [...spec.kinds] },
          input: { type: 'string', description: 'Action JSON payload; select --kind with --help --json for exact fields.' },
          ...(write ? { 'operation-id': { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' } } : {}),
        },
        required: write ? ['kind', 'input', 'operation-id'] : ['kind', 'input'],
        additionalProperties: false,
      },
      outputSchema: wrappedOutput(`Result of ${spec.path.join(' ')}.`),
      examples: [spec.actions[spec.kinds[0]!]!.examples[0]!],
      errors: commonErrors,
      actions: spec.actions,
    },
  }
}

export type SyncWorkCliAction =
  | 'sync-work.cli.sync-read'
  | 'sync-work.cli.sync-write'
  | 'sync-work.cli.icode-read'
  | 'sync-work.cli.icode-write'
  | 'sync-work.cli.work-launch-read'
  | 'sync-work.cli.work-launch-write'

export const syncWorkCliContributions: PluginCliContribution[] = [
  multiplexedCommand({
    id: 'collaboration-sync-read',
    action: 'sync-work.cli.sync-read',
    path: ['sync', 'read'],
    description: 'Read manual project task synchronization connections, job status or synchronized task source',
    effect: 'read',
    kinds: syncReadKinds,
    actions: syncReadDocs,
    output: { kind: 'record', actions: { connections: { kind: 'table', columns: ['connectionId', 'name', 'login', 'instance', 'revision'] } } },
    inputContract: 'team-collaboration.task-sync.command.v1',
    outputContract: 'team-collaboration.task-sync.result.v1',
  }),
  multiplexedCommand({
    id: 'collaboration-sync-write',
    action: 'sync-work.cli.sync-write',
    path: ['sync', 'write'],
    description: 'Start, cancel or retry a manual project task synchronization job',
    effect: 'write',
    kinds: syncWriteKinds,
    actions: syncWriteDocs,
    output: { kind: 'record', columns: ['jobId', 'projectId', 'state', 'page', 'created', 'updated', 'unchanged'] },
    inputContract: 'team-collaboration.task-sync.command.v1',
    outputContract: 'team-collaboration.task-sync.result.v1',
  }),
  multiplexedCommand({
    id: 'collaboration-icode-read',
    action: 'sync-work.cli.icode-read',
    path: ['icode', 'read'],
    description: 'Preview local iCode environment/options, list sessions or poll background iCode entry status',
    effect: 'read',
    kinds: icodeReadKinds,
    actions: icodeReadDocs,
    output: {
      kind: 'record',
      actions: {
        sessions: { kind: 'table', path: 'sessions', columns: ['requestId', 'title', 'available', 'successfulAt', 'reason'], metadata: ['hasMore', 'nextOffset'] },
        recent: { kind: 'table', columns: ['requestId', 'title', 'taskTitle', 'nodeTitle', 'available', 'successfulAt'] },
      },
    },
    inputContract: 'team-collaboration.icode-entry.command.v1',
    outputContract: 'team-collaboration.icode-entry.result.v1',
  }),
  multiplexedCommand({
    id: 'collaboration-icode-write',
    action: 'sync-work.cli.icode-write',
    path: ['icode', 'write'],
    description: 'Open or reconcile a managed local iCode entry session',
    effect: 'write',
    kinds: icodeWriteKinds,
    actions: icodeWriteDocs,
    output: { kind: 'record', columns: ['status', 'message', 'requestId', 'sessionId', 'recovery', 'reason'] },
    inputContract: 'team-collaboration.icode-entry.command.v1',
    outputContract: 'team-collaboration.icode-entry.result.v1',
  }),
  multiplexedCommand({
    id: 'collaboration-work-launch-read',
    action: 'sync-work.cli.work-launch-read',
    path: ['work-launch', 'read'],
    description: 'Inspect available Agent instances or prepared launch receipts for project-stage and release work',
    effect: 'read',
    kinds: workLaunchReadKinds,
    actions: workLaunchReadDocs,
    output: { kind: 'record' },
    inputContract: 'team-collaboration.work-launch.command.v1',
    outputContract: 'team-collaboration.work-launch.result.v1',
  }),
  multiplexedCommand({
    id: 'collaboration-work-launch-write',
    action: 'sync-work.cli.work-launch-write',
    path: ['work-launch', 'write'],
    description: 'Prepare, start, reconcile, review or resume managed local Agent sessions for project, release or task work',
    effect: 'write',
    kinds: workLaunchWriteKinds,
    actions: workLaunchWriteDocs,
    output: { kind: 'record' },
    inputContract: 'team-collaboration.work-launch.command.v1',
    outputContract: 'team-collaboration.work-launch.result.v1',
  }),
]

export type SyncWorkCliInput = { action: SyncWorkCliAction; values: Record<string, unknown> }
export type SyncWorkParsedCommand =
  | { channel: 'sync'; command: TaskSyncCommand }
  | { channel: 'icode'; command: { action: 'icode.environment.preview'; projectId: string } | ICodeEntryPreviewCommand | ICodeAssociatedSessionsCommand | ICodeRecentSessionsCommand | ICodeEntryCommand }
  | { channel: 'project-launch'; command: ProjectWorkLaunchCommand }
  | { channel: 'release-launch'; command: CollaborationWorkCommand }
  | { channel: 'task-session'; command: Record<string, unknown> }

const syncWorkActions = new Set<string>(syncWorkCliContributions.map(item => item.action))
export function isSyncWorkCli(input: unknown): input is SyncWorkCliInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const value = input as Record<string, unknown>
  return Object.keys(value).sort().join(',') === 'action,values' && typeof value.action === 'string' && syncWorkActions.has(value.action)
}

function parseBody(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim() || Buffer.byteLength(raw) > 128_000) throw new Error('CLI --input must be non-empty JSON within 128 KiB')
  const parsed: unknown = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('CLI --input must be a JSON object')
  const body = parsed as Record<string, unknown>
  if (Object.hasOwn(body, 'action') || Object.hasOwn(body, 'contractVersion')) throw new Error('CLI --input cannot override action or contractVersion')
  return { ...body }
}

function requireReleaseSelection(body: Record<string, unknown>): void {
  const selection = body.selection
  if (!selection || typeof selection !== 'object' || Array.isArray(selection) || (selection as { kind?: unknown }).kind !== 'release') {
    throw new Error('Release work-launch actions require selection.kind === "release"')
  }
}

export function syncWorkCliCommand(input: SyncWorkCliInput): SyncWorkParsedCommand {
  const contribution = syncWorkCliContributions.find(item => item.action === input.action)
  if (!contribution) throw new Error('unknown sync/work CLI action')
  const write = contribution.effect === 'write'
  const values = input.values
  const expectedKeys = write ? ['input', 'kind', 'operation-id'] : ['input', 'kind']
  if (!values || typeof values !== 'object' || Array.isArray(values) || Object.keys(values).sort().join(',') !== expectedKeys.join(',')) {
    throw new Error('invalid sync/work CLI arguments')
  }
  const kind = values.kind
  if (typeof kind !== 'string') throw new Error('invalid --kind')
  const operationId = write ? values['operation-id'] : undefined
  if (write && (typeof operationId !== 'string' || !idPattern.test(operationId))) throw new Error('write actions require a valid --operation-id')
  const body = parseBody(values.input)

  if (input.action === 'sync-work.cli.sync-read') {
    if (!(syncReadKinds as readonly string[]).includes(kind)) throw new Error('unsupported sync read kind')
    const action = kind === 'source' ? 'task.sync-source.get' : `task.sync.${kind}`
    const payload = kind === 'connections' || kind === 'latest'
      ? { ...body, input: body.input ?? {} }
      : body
    return { channel: 'sync', command: checkedTaskSyncCommand({ ...payload, contractVersion: 1, action }) }
  }

  if (input.action === 'sync-work.cli.sync-write') {
    if (!(syncWriteKinds as readonly string[]).includes(kind)) throw new Error('unsupported sync write kind')
    const inner = body.input === undefined ? {} : body.input
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) throw new Error('sync write --input.input must be an object')
    const innerObj = { ...(inner as Record<string, unknown>) }
    if (innerObj.jobId !== undefined && innerObj.jobId !== operationId) throw new Error('sync write input.jobId must match --operation-id')
    innerObj.jobId = operationId
    return { channel: 'sync', command: checkedTaskSyncCommand({ ...body, contractVersion: 1, action: `task.sync.${kind}`, input: innerObj }) }
  }

  if (input.action === 'sync-work.cli.icode-read') {
    if (!(icodeReadKinds as readonly string[]).includes(kind)) throw new Error('unsupported icode read kind')
    const action = kind === 'environment-preview' ? 'icode.environment.preview' : `icode.entry.${kind}`
    return { channel: 'icode', command: { ...body, action } as Extract<SyncWorkParsedCommand, { channel: 'icode' }>['command'] }
  }

  if (input.action === 'sync-work.cli.icode-write') {
    if (!(icodeWriteKinds as readonly string[]).includes(kind)) throw new Error('unsupported icode write kind')
    if (body.operationId !== undefined && body.operationId !== operationId) throw new Error('icode write operationId must match --operation-id')
    return { channel: 'icode', command: { ...body, action: `icode.entry.${kind}`, operationId } as ICodeEntryCommand }
  }

  if (input.action === 'sync-work.cli.work-launch-read') {
    if (!(workLaunchReadKinds as readonly string[]).includes(kind)) throw new Error('unsupported work-launch read kind')
    if (kind === 'project-instances') return { channel: 'project-launch', command: { ...body, action: 'project.launch.instances' } as ProjectWorkLaunchCommand }
    if (kind === 'project-get') return { channel: 'project-launch', command: { ...body, action: 'project.launch.get' } as ProjectWorkLaunchCommand }
    requireReleaseSelection(body)
    if (kind === 'release-instances') return { channel: 'release-launch', command: { ...body, action: 'collaboration.work.instances' } as CollaborationWorkCommand }
    return { channel: 'release-launch', command: { ...body, action: 'collaboration.work.get' } as CollaborationWorkCommand }
  }

  if (input.action === 'sync-work.cli.work-launch-write') {
    if (!(workLaunchWriteKinds as readonly string[]).includes(kind)) throw new Error('unsupported work-launch write kind')
    if (kind.startsWith('project-')) {
      if (body.requestId !== undefined && body.requestId !== operationId) throw new Error('project launch requestId must match --operation-id')
      return { channel: 'project-launch', command: { ...body, action: `project.launch.${kind.slice('project-'.length)}`, requestId: operationId } as ProjectWorkLaunchCommand }
    }
    if (kind === 'release-prepare' || kind === 'release-start' || kind === 'release-reconcile') {
      requireReleaseSelection(body)
      if (body.requestId !== undefined && body.requestId !== operationId) throw new Error('release launch requestId must match --operation-id')
      return { channel: 'release-launch', command: { ...body, action: `collaboration.work.${kind.slice('release-'.length)}`, requestId: operationId } as CollaborationWorkCommand }
    }
    if (kind === 'release-attach' || kind === 'release-association-reconcile') {
      requireReleaseSelection(body)
      if (body.operationId !== undefined && body.operationId !== operationId) throw new Error('release association operationId must match --operation-id')
      return { channel: 'release-launch', command: { ...body, action: `collaboration.work.${kind.slice('release-'.length)}`, operationId } as CollaborationWorkCommand }
    }
    if (kind === 'task-context-review') {
      if (body.requestId !== undefined && body.requestId !== operationId) throw new Error('task context review requestId must match --operation-id')
      return { channel: 'task-session', command: { ...body, action: 'task.context.review', requestId: operationId } }
    }
    if (kind === 'task-session-resume') {
      if (Object.hasOwn(body, 'operationId')) throw new Error('task-session-resume --input cannot include operationId')
      return { channel: 'task-session', command: { ...body, action: 'task.session.resume' } }
    }
  }
  throw new Error('unknown sync/work CLI action')
}

export interface SyncWorkCliDispatch {
  sync(command: TaskSyncCommand): Promise<unknown>
  icode(command: Extract<SyncWorkParsedCommand, { channel: 'icode' }>['command']): Promise<unknown>
  projectLaunch(command: ProjectWorkLaunchCommand): Promise<unknown>
  releaseLaunch(command: CollaborationWorkCommand): Promise<unknown>
  taskSession(command: Record<string, unknown>): Promise<unknown>
}

export async function executeSyncWorkCli(input: SyncWorkCliInput, dispatch: SyncWorkCliDispatch): Promise<PluginCliResult> {
  let parsed: SyncWorkParsedCommand
  try { parsed = syncWorkCliCommand(input) } catch (error) {
    return { status: 'rejected', error: { code: 'invalid-input', message: error instanceof Error ? error.message : 'Invalid sync/work CLI command.' } }
  }
  try {
    let value: unknown
    if (parsed.channel === 'sync') value = await dispatch.sync(parsed.command)
    else if (parsed.channel === 'icode') value = await dispatch.icode(parsed.command)
    else if (parsed.channel === 'project-launch') value = await dispatch.projectLaunch(parsed.command)
    else if (parsed.channel === 'release-launch') value = await dispatch.releaseLaunch(parsed.command)
    else value = await dispatch.taskSession(parsed.command)
    return { status: 'ok', value }
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status
    const codes: Record<number, 'invalid-input' | 'permission-denied' | 'not-found' | 'revision-conflict' | 'unsupported'> = {
      400: 'invalid-input', 401: 'permission-denied', 403: 'permission-denied', 404: 'not-found', 409: 'revision-conflict', 422: 'invalid-input', 503: 'unsupported',
    }
    const message = error instanceof Error && error.message.trim() ? error.message.trim() : 'Operation failed.'
    if (typeof status === 'number' && codes[status]) return { status: 'rejected', error: { code: codes[status], message } }
    return { status: 'unknown', error: { code: 'result-unknown', message } }
  }
}

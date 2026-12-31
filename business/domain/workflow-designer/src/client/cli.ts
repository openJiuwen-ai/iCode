// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { PluginCliContribution, PluginCliOutput, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import { checkedCliValues, type CliParameter, type CliValues } from '@icode-teams/plugin-sdk/host'
import { checkedRequest, contractError } from '../contract.js'
import { scriptKeyOf } from './scripts-store.js'

interface DesignerCliRoute {
  id: string
  effect: 'read' | 'write'
  path: string[]
  target: string
  summary: string
  options: CliParameter[]
  output: PluginCliOutput
  example: Record<string, string | number | boolean>
  result: string
  schema: Record<string, unknown>
  build(values: CliValues): Record<string, unknown>
}

const sampleKey = '0123456789abcdef'
const sampleOperationId = '00000000-0000-4000-8000-000000000001'
const sampleScriptPath = '/work/repo/.chrys/workflows/sample_flow.py'

const scriptEntrySchema = {
  type: 'object',
  properties: {
    key: { type: 'string' },
    source: { enum: ['global', 'project', 'builtin', 'draft'] },
    workflowId: { type: 'string' },
    title: { type: 'string' },
    path: { type: 'string' },
    entered: { type: 'boolean' },
    unsavedChanges: { type: 'boolean' },
    targetMissing: { type: 'boolean' },
    copyProblem: { type: 'string' },
    metaState: { enum: ['valid', 'absent', 'stale'] },
  },
  required: ['key', 'source', 'workflowId', 'title', 'entered'],
}

const scriptViewSchema = {
  type: 'object',
  properties: {
    key: { type: 'string' },
    title: { type: 'string' },
    workflowId: { type: 'string' },
    scriptScope: { enum: ['global', 'project'] },
    scriptPath: { type: 'string' },
    sessionScriptPath: { type: 'string' },
    workingDigest: { type: 'string' },
    unsavedChanges: { type: 'boolean' },
    metaState: { enum: ['valid', 'absent', 'stale'] },
    state: { enum: ['parsed', 'unparsed'] },
    diagnostics: { type: 'array', items: { type: 'object' } },
    errors: { type: 'array', items: { type: 'object' } },
    warnings: { type: 'array', items: { type: 'object' } },
  },
  required: ['key', 'title', 'workflowId', 'unsavedChanges', 'state'],
}

function checkedOperationId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 128) {
    throw contractError(400, 'operation-id must be a non-empty string up to 128 characters')
  }
  return value.trim()
}

function parseJsonObject(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw contractError(400, `invalid JSON for ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const routes: DesignerCliRoute[] = [
  {
    id: 'status',
    effect: 'read',
    path: ['designer', 'status'],
    target: 'status',
    summary: 'Read workflow designer storage status',
    options: [],
    output: { kind: 'record' },
    example: {},
    result: 'WorkflowDesignerStatus: componentId, version, storageReady.',
    schema: { type: 'object', properties: { componentId: { type: 'string' }, version: { type: 'string' }, storageReady: { type: 'boolean' } }, required: ['componentId', 'version', 'storageReady'] },
    build: () => ({ action: 'status' }),
  },
  {
    id: 'engine-status',
    effect: 'read',
    path: ['designer', 'engine', 'status'],
    target: 'engine.status',
    summary: 'Inspect workflow engine availability',
    options: [],
    output: { kind: 'record' },
    example: {},
    result: 'Existing engine status with availability and diagnostics; engine failures remain explicit.',
    schema: { type: 'object', properties: { state: { enum: ['ready', 'missing', 'unsupported', 'probe-failed'] }, path: { type: 'string' }, source: { type: 'string' }, version: { type: 'string' }, problem: { type: 'string' }, notes: { type: 'array', items: { type: 'string' } } }, required: ['state'] },
    build: () => ({ action: 'engine.status' }),
  },
  {
    id: 'scripts',
    effect: 'read',
    path: ['designer', 'scripts'],
    target: 'scripts.overview',
    summary: 'List script working copies and discovered workflows',
    options: [{ name: 'directory', type: 'string', description: 'Optional project directory; relative paths resolve from cwd', resolvePath: 'cwd' }],
    output: { kind: 'table', path: 'entries', columns: ['key', 'title', 'source', 'path', 'entered', 'unsavedChanges', 'targetMissing', 'copyProblem'], metadata: ['engine.available', 'engine.reason', 'globalWorkflowsDirectory'] },
    example: {},
    result: 'Scripts overview containing registered working copies, discovered workflows and explicit engine availability/diagnostics.',
    schema: { type: 'object', properties: { engine: { type: 'object', properties: { available: { type: 'boolean' }, reason: { type: 'string' } }, required: ['available'] }, globalWorkflowsDirectory: { type: 'string' }, entries: { type: 'array', items: scriptEntrySchema } }, required: ['engine', 'globalWorkflowsDirectory', 'entries'] },
    build: values => ({ action: 'scripts.overview', ...(Object.hasOwn(values, 'directory') ? { directory: values.directory } : {}) }),
  },
  {
    id: 'workflows',
    effect: 'read',
    path: ['designer', 'workflows'],
    target: 'workflow.list',
    summary: 'List workflow scripts discovered directly by the engine',
    options: [{ name: 'directory', type: 'string', description: 'Optional project directory; relative paths resolve from cwd', resolvePath: 'cwd' }],
    output: { kind: 'table', path: 'workflows', columns: ['id', 'title', 'source', 'path'] },
    example: {},
    result: 'WorkflowListResult containing workflow entries discovered directly by the engine.',
    schema: {
      type: 'object',
      properties: {
        workflows: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              source: { type: 'string' },
              title: { type: 'string' },
              path: { type: 'string' },
            },
            required: ['id', 'source', 'title', 'path'],
          },
        },
      },
      required: ['workflows'],
    },
    build: values => ({ action: 'workflow.list', ...(Object.hasOwn(values, 'directory') ? { directory: values.directory } : {}) }),
  },
  {
    id: 'read',
    effect: 'read',
    path: ['designer', 'read'],
    target: 'script.read',
    summary: 'Read the exact registered script and its working state',
    options: [{ name: 'key', type: 'string', description: 'Exact 16-hex script key returned by designer scripts', required: true }],
    output: { kind: 'record' },
    example: { key: sampleKey },
    result: 'Script read result from the registered script store, including source and current working state.',
    schema: scriptViewSchema,
    build: values => ({ action: 'script.read', key: values.key }),
  },
  {
    id: 'preview',
    effect: 'read',
    path: ['designer', 'preview'],
    target: 'script.preview',
    summary: 'Preview the workflow topology via the engine SDK or explicit static fallback',
    options: [{ name: 'key', type: 'string', description: 'Exact 16-hex script key returned by designer scripts', required: true }],
    output: { kind: 'record', columns: ['key', 'origin', 'digest', 'reconcileState', 'cached', 'failure', 'reconcile'] },
    example: { key: sampleKey },
    result: 'ScriptPreview containing topology origin, digest, optional manifest, explicit failure diagnostics, and reconciliation state.',
    schema: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        digest: { type: 'string' },
        origin: { enum: ['engine-sdk', 'static'] },
        manifest: { type: 'object' },
        failure: { type: 'object' },
        reconcile: { type: 'array', items: { type: 'string' } },
        reconcileState: { enum: ['compared', 'no-static-model', 'no-engine-graph'] },
        cached: { type: 'boolean' },
      },
      required: ['key', 'digest', 'origin', 'reconcile', 'reconcileState', 'cached'],
    },
    build: values => ({ action: 'script.preview', key: values.key }),
  },
  {
    id: 'enter',
    effect: 'write',
    path: ['designer', 'enter'],
    target: 'scripts.enter',
    summary: 'Enter an existing discovered workflow script into the designer registry idempotently',
    options: [
      { name: 'script-path', type: 'string', required: true, resolvePath: 'cwd', description: 'Path to an existing workflow .py script inside a discovery root; relative paths resolve from cwd' },
      { name: 'workflow-id', type: 'string', required: true, description: 'Workflow identifier reported by discovery' },
      { name: 'title', type: 'string', required: true, description: 'Observed workflow title (may be empty string if unconfirmed)' },
      { name: 'source', type: 'string', required: true, enum: ['global', 'project'], description: 'Workflow discovery scope (global or project)' },
      { name: 'operation-id', type: 'string', required: true, description: 'Client operation identifier for this write request' },
    ],
    output: { kind: 'record', columns: ['key', 'title', 'workflowId', 'source', 'path', 'entered', 'unsavedChanges', 'metaState'] },
    example: { 'script-path': sampleScriptPath, 'workflow-id': 'sample_flow', title: 'Sample Flow', source: 'project', 'operation-id': sampleOperationId },
    result: 'Registered ScriptEntry (reuses existing working copy if already entered).',
    schema: scriptEntrySchema,
    build(values) {
      checkedOperationId(values['operation-id'])
      return {
        action: 'scripts.enter',
        scriptPath: values['script-path'],
        workflowId: values['workflow-id'],
        title: values.title,
        source: values.source,
      }
    },
  },
  {
    id: 'create',
    effect: 'write',
    path: ['designer', 'create'],
    target: 'script.create',
    summary: 'Create a new workflow script at a discoverable path (2-phase confirmation if target is occupied)',
    options: [
      { name: 'title', type: 'string', required: true, description: 'Display title for the new workflow (1-120 characters)' },
      { name: 'workflow-id', type: 'string', required: true, description: 'Strict workflow identifier matching ^[a-z][a-z0-9_]{0,63}$' },
      { name: 'script-path', type: 'string', required: true, resolvePath: 'cwd', description: 'Target .py path under the global or project .chrys/workflows directory; relative paths resolve from cwd' },
      { name: 'source-path', type: 'string', resolvePath: 'cwd', description: 'Optional seed workflow .py file path to copy as initial content; relative paths resolve from cwd' },
      { name: 'confirm-overwrite', type: 'boolean', description: 'Confirm overwriting an occupied target after reviewing needsConfirmation' },
      { name: 'operation-id', type: 'string', required: true, description: 'Client operation identifier for this write request' },
    ],
    output: { kind: 'record', columns: ['created', 'entry.key', 'entry.title', 'entry.workflowId', 'entry.path', 'needsConfirmation.message'] },
    example: { title: 'Sample Flow', 'workflow-id': 'sample_flow', 'script-path': sampleScriptPath, 'operation-id': sampleOperationId },
    result: 'ScriptCreateResult: either { created: true, entry } or { created: false, needsConfirmation: { message } }.',
    schema: {
      type: 'object',
      properties: {
        created: { type: 'boolean' },
        entry: scriptEntrySchema,
        needsConfirmation: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
      },
      required: ['created'],
    },
    build(values) {
      checkedOperationId(values['operation-id'])
      return {
        action: 'script.create',
        title: values.title,
        workflowId: values['workflow-id'],
        scriptPath: values['script-path'],
        ...(Object.hasOwn(values, 'source-path') ? { sourcePath: values['source-path'] } : {}),
        ...(Object.hasOwn(values, 'confirm-overwrite') ? { confirmOverwrite: values['confirm-overwrite'] } : {}),
      }
    },
  },
  {
    id: 'edit',
    effect: 'write',
    path: ['designer', 'edit'],
    target: 'script.edit',
    summary: 'Apply a structured node, loop, or predicate edit to the script working copy',
    options: [
      { name: 'key', type: 'string', required: true, description: 'Exact 16-hex script key returned by designer scripts' },
      { name: 'input', type: 'string', required: true, description: 'JSON ScriptEdit payload (kind: agent | python | loop | predicate); supports --input-file' },
      { name: 'expected-digest', type: 'string', description: 'Optional 64-hex SHA-256 workingDigest from designer read for optimistic concurrency fencing' },
      { name: 'operation-id', type: 'string', required: true, description: 'Client operation identifier for this write request' },
    ],
    output: { kind: 'record', columns: ['key', 'title', 'workflowId', 'workingDigest', 'unsavedChanges', 'metaState', 'state', 'errors', 'warnings'] },
    example: { key: sampleKey, input: '{"kind":"python","nodeId":"start","timeoutSeconds":60,"retry":{"maxAttempts":2,"backoff":1}}', 'operation-id': sampleOperationId },
    result: 'Updated ScriptView after rewriting only the targeted marked region.',
    schema: scriptViewSchema,
    build(values) {
      checkedOperationId(values['operation-id'])
      return {
        action: 'script.edit',
        key: values.key,
        edit: parseJsonObject(String(values.input), '--input'),
        ...(Object.hasOwn(values, 'expected-digest') ? { expectedDigest: values['expected-digest'] } : {}),
      }
    },
  },
  {
    id: 'refresh',
    effect: 'write',
    path: ['designer', 'refresh'],
    target: 'script.refresh',
    summary: 'Refresh the @icode-teams:meta annotation in the working copy without modifying the target file',
    options: [
      { name: 'key', type: 'string', required: true, description: 'Exact 16-hex script key returned by designer scripts' },
      { name: 'operation-id', type: 'string', required: true, description: 'Client operation identifier for this write request' },
    ],
    output: { kind: 'record', columns: ['key', 'title', 'workflowId', 'unsavedChanges', 'metaState', 'state'] },
    example: { key: sampleKey, 'operation-id': sampleOperationId },
    result: 'Updated ScriptView reflecting refreshed metadata state.',
    schema: scriptViewSchema,
    build(values) {
      checkedOperationId(values['operation-id'])
      return { action: 'script.refresh', key: values.key }
    },
  },
  {
    id: 'save',
    effect: 'write',
    path: ['designer', 'save'],
    target: 'script.save',
    summary: 'Save the working copy back to its target file (2-phase confirmation if modified externally)',
    options: [
      { name: 'key', type: 'string', required: true, description: 'Exact 16-hex script key returned by designer scripts' },
      { name: 'confirm-overwrite', type: 'boolean', description: 'Confirm overwriting an externally modified target after reviewing needsConfirmation' },
      { name: 'operation-id', type: 'string', required: true, description: 'Client operation identifier for this write request' },
    ],
    output: { kind: 'record', columns: ['saved', 'path', 'replaced', 'bytes', 'needsConfirmation.message', 'view.unsavedChanges'] },
    example: { key: sampleKey, 'operation-id': sampleOperationId },
    result: 'ScriptSaveResult: either { saved: true, path, replaced, bytes, view } or { saved: false, needsConfirmation: { message }, view }.',
    schema: {
      type: 'object',
      properties: {
        saved: { type: 'boolean' },
        path: { type: 'string' },
        replaced: { type: 'boolean' },
        bytes: { type: 'integer' },
        needsConfirmation: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
        view: scriptViewSchema,
      },
      required: ['saved', 'view'],
    },
    build(values) {
      checkedOperationId(values['operation-id'])
      return {
        action: 'script.save',
        key: values.key,
        ...(Object.hasOwn(values, 'confirm-overwrite') ? { confirmOverwrite: values['confirm-overwrite'] } : {}),
      }
    },
  },
  {
    id: 'delete',
    effect: 'write',
    path: ['designer', 'delete'],
    target: 'script.delete',
    summary: 'Delete a registered workflow script or an un-entered discovered workflow file',
    options: [
      { name: 'key', type: 'string', description: 'Exact 16-hex script key of a registered workflow (mutually exclusive with --script-path and --source)' },
      { name: 'script-path', type: 'string', resolvePath: 'cwd', description: 'Path to an un-entered discovered .py workflow file (requires --source; mutually exclusive with --key)' },
      { name: 'source', type: 'string', enum: ['global', 'project'], description: 'Discovery scope for --script-path (global or project; requires --script-path)' },
      { name: 'operation-id', type: 'string', required: true, description: 'Client operation identifier for this write request' },
    ],
    output: { kind: 'record', columns: ['deleted'] },
    example: { key: sampleKey, 'operation-id': sampleOperationId },
    result: 'Deletion receipt { deleted: true }.',
    schema: { type: 'object', properties: { deleted: { type: 'boolean' } }, required: ['deleted'] },
    build(values) {
      checkedOperationId(values['operation-id'])
      const hasKey = Object.hasOwn(values, 'key')
      const hasPath = Object.hasOwn(values, 'script-path')
      const hasSource = Object.hasOwn(values, 'source')
      if (hasKey && (hasPath || hasSource)) {
        throw contractError(400, 'specify either --key or (--script-path and --source), not both')
      }
      if (hasKey) {
        return { action: 'script.delete', key: values.key }
      }
      if (!hasPath || !hasSource) {
        throw contractError(400, 'specify either --key, or both --script-path and --source')
      }
      const scriptPath = String(values['script-path'])
      return {
        action: 'script.delete',
        key: scriptKeyOf(scriptPath),
        discovered: { scriptPath, source: values.source },
      }
    },
  },
]

const prefix = 'workflow-designer-cli.'

const readErrors = {
  'invalid-input': 'Invalid CLI parameters.',
  'permission-denied': 'The existing owner denied access.',
  'not-found': 'The selected script no longer exists.',
  'revision-conflict': 'The owner basis changed; read again.',
  unsupported: 'The requested capability is unavailable.',
  'result-unknown': 'The owner did not return a confirmed result; do not interpret this as an empty result.',
}

const writeErrors = {
  'invalid-input': 'Invalid CLI parameters or script state.',
  'permission-denied': 'The existing owner denied this write operation.',
  'not-found': 'The selected script, node, or seed file was not found.',
  'revision-conflict': 'An active orchestration chat turn or exclusive operation blocked this write; retry after it completes.',
  unsupported: 'The requested capability is unavailable.',
  'result-unknown': 'The owner did not return a confirmed result; inspect designer scripts or read before retrying.',
}

function optionSchema(option: CliParameter, routeId: string): Record<string, unknown> {
  if (option.type === 'boolean') return { type: 'boolean', description: option.description }
  if (option.type === 'integer') return { type: 'integer', description: option.description }
  const allowEmpty = routeId === 'enter' && option.name === 'title'
  return {
    type: 'string',
    ...(allowEmpty ? {} : { minLength: 1 }),
    ...(option.enum ? { enum: option.enum } : {}),
    description: option.description,
  }
}

export const ownerCliContributions: PluginCliContribution[] = routes.map(route => {
  const errors = route.effect === 'read' ? readErrors : writeErrors
  return {
    id: `${route.effect}-${route.id}`,
    action: `${prefix}${route.id}`,
    effect: route.effect,
    inputContract: `workflow-designer.${route.id}.cli.input.v1`,
    outputContract: `workflow-designer.${route.id}.cli.result.v1`,
    definition: { path: route.path, description: route.summary, options: route.options },
    output: route.output,
    documentation: {
      summary: route.summary,
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(route.options.map(option => [option.name, optionSchema(option, route.id)])),
        required: route.options.filter(option => option.required).map(option => option.name),
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        required: ['status'],
        properties: {
          status: { enum: ['ok', 'rejected', 'unknown'] },
          value: { ...route.schema, description: route.result },
          error: { type: 'object', required: ['code', 'message'], properties: { code: { enum: Object.keys(errors) }, message: { type: 'string' } } },
        },
      },
      examples: [{ description: route.summary, values: route.example }],
      errors,
    },
  }
})

export function isOwnerCli(input: unknown): input is { action: string; values: unknown } {
  return !!input && typeof input === 'object' && 'action' in input && typeof input.action === 'string' && input.action.startsWith(prefix)
}

const MAX_OPERATION_CACHE_ENTRIES = 512

export interface OwnerCliOperationCache {
  committed: Map<string, { fingerprint: string; result: PluginCliResult }>
  inFlight: Map<string, { fingerprint: string; promise: Promise<PluginCliResult> }>
}

export function createOwnerCliOperationCache(): OwnerCliOperationCache {
  return { committed: new Map(), inFlight: new Map() }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key]
      if (entry !== undefined) sorted[key] = canonicalize(entry)
    }
    return sorted
  }
  return value
}

function operationFingerprint(action: string, payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize({ action, payload }))).digest('hex')
}

function isCacheableDesignerCommit(routeId: string, value: unknown): boolean {
  if (!value || typeof value !== 'object') return true
  const record = value as Record<string, unknown>
  if (routeId === 'create') return record.created === true && record.needsConfirmation === undefined
  if (routeId === 'save') return record.saved === true && record.needsConfirmation === undefined
  return true
}

function mapDesignerCliError(error: unknown): PluginCliResult {
  const status = (error as { status?: unknown } | null)?.status
  const code = status === 401 || status === 403 ? 'permission-denied' : status === 400 || status === 422 ? 'invalid-input' : status === 404 ? 'not-found' : status === 409 ? 'revision-conflict' : status === 501 || status === 503 ? 'unsupported' : 'result-unknown'
  return { status: code === 'result-unknown' ? 'unknown' : 'rejected', error: { code, message: error instanceof Error ? error.message : String(error) } }
}

export async function executeOwnerCli(
  input: { action: string; values: unknown },
  forward: (command: Record<string, unknown>) => Promise<unknown>,
  operationCache?: OwnerCliOperationCache,
): Promise<PluginCliResult> {
  let command: Record<string, unknown>
  let route: DesignerCliRoute
  let operationId: string | undefined
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).sort().join(',') !== 'action,values') throw new Error('Invalid CLI envelope')
    const found = routes.find(item => `${prefix}${item.id}` === input.action)
    if (!found) throw new Error('Unknown CLI command')
    route = found
    const contribution = ownerCliContributions.find(item => item.action === input.action)!
    const values = checkedCliValues(contribution.definition, input.values)
    command = checkedRequest(route.build(values)) as unknown as Record<string, unknown>
    if (route.effect === 'write') operationId = checkedOperationId(values['operation-id'])
  } catch (error) {
    return { status: 'rejected', error: { code: 'invalid-input', message: error instanceof Error ? error.message : String(error) } }
  }
  if (route.effect === 'write' && operationCache && operationId !== undefined) {
    const fingerprint = operationFingerprint(`${prefix}${route.id}`, command)
    const committed = operationCache.committed.get(operationId)
    if (committed) {
      if (committed.fingerprint !== fingerprint) {
        return { status: 'rejected', error: { code: 'revision-conflict', message: `operation-id "${operationId}" was already used with a different action or payload` } }
      }
      operationCache.committed.delete(operationId)
      operationCache.committed.set(operationId, committed)
      return structuredClone(committed.result)
    }
    const pending = operationCache.inFlight.get(operationId)
    if (pending) {
      if (pending.fingerprint !== fingerprint) {
        return { status: 'rejected', error: { code: 'revision-conflict', message: `operation-id "${operationId}" is already in progress with a different action or payload` } }
      }
      return structuredClone(await pending.promise)
    }
    const run = (async (): Promise<PluginCliResult> => {
      try {
        const value = await forward(command)
        const result: PluginCliResult = { status: 'ok', value }
        if (isCacheableDesignerCommit(route.id, value)) {
          if (operationCache.committed.size >= MAX_OPERATION_CACHE_ENTRIES) {
            const oldest = operationCache.committed.keys().next().value
            if (oldest !== undefined) operationCache.committed.delete(oldest)
          }
          operationCache.committed.set(operationId, { fingerprint, result: structuredClone(result) })
        }
        return result
      } catch (error) {
        return mapDesignerCliError(error)
      } finally {
        operationCache.inFlight.delete(operationId)
      }
    })()
    operationCache.inFlight.set(operationId, { fingerprint, promise: run })
    return structuredClone(await run)
  }
  try { return { status: 'ok', value: await forward(command) } } catch (error) {
    return mapDesignerCliError(error)
  }
}

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { PluginCliContribution, PluginCliOutput, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import type { CliParameter, CliValues } from '@icode-teams/plugin-sdk/host'
import { checkedCliValues } from '@icode-teams/plugin-sdk/host'

const maxOperationCacheEntries = 256
const nonCommittedHookStates = new Set([
  'pending-confirmation',
  'confirmation-required',
  'needs-confirmation',
  'plan-changed',
  'unreachable',
  'modified',
  'conflict',
  'partial-failure',
  'unconfirmed',
  'failed',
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

function isCacheableCommittedHookResult(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return true
  const record = value as Record<string, unknown>
  if (record.needsConfirmation === true || record.overwrite === true) return false
  if (typeof record.state === 'string' && nonCommittedHookStates.has(record.state)) return false
  if (typeof record.status === 'string' && nonCommittedHookStates.has(record.status)) return false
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

const parseJsonObject = (raw: unknown, label: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(String(raw))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${label} must be a JSON object`)
  return parsed as Record<string, unknown>
}

const nonEmptyText = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string`)
  return value
}

const routes: CliRoute[] = [
  {
    id: 'targets',
    path: ['hook-management', 'targets'],
    effect: 'read',
    summary: 'List declared Hook targets and writer capabilities',
    options: [],
    output: { kind: 'table', path: 'targets', columns: ['label', 'key', 'writable', 'target.tool', 'target.target', 'target.configRoot', 'target.repo', 'target.kind'] },
    result: 'Object with targets: {target,label,writable,key?}. Preserve exact target and key when reading; writable is an owner capability, not a CLI permission grant.',
    schema: { type: 'object', properties: { targets: { type: 'array', items: { type: 'object' } } }, required: ['targets'] },
    build: () => ({ action: 'hook.targets.list' }),
  },
  {
    id: 'read',
    path: ['hook-management', 'read'],
    effect: 'read',
    summary: 'Read native Hook entries for an exact discovered target',
    options: [
      { name: 'target', type: 'string', description: 'JSON NativeHookTarget copied from hook-management targets', required: true },
      { name: 'key', type: 'string', description: 'Native Hook file key copied from hook-management targets (e.g. hooks, hooks.yaml, hooks.json, pre-commit)', required: true },
    ],
    output: { kind: 'record' },
    result: 'NativeHookEditorView with writer-owned entries, content, revision, diagnostics and ownership. Unverified writers remain read-only.',
    schema: { type: 'object', required: ['tool', 'writable', 'key', 'entries', 'owners', 'diagnostics'], properties: { tool: { enum: ['chrys', 'codex', 'opencode', 'pi', 'dsh', 'claude-code', 'agy', 'git'] }, writable: { type: 'boolean' }, key: { type: 'string' }, entries: { type: 'array', items: { type: 'object' } }, owners: { type: 'object' }, diagnostics: { type: 'array', items: { type: 'string' } }, content: { type: 'string' }, revision: { type: 'string' } } },
    example: { target: '{"tool":"git","repo":"/work/repo","kind":"pre-commit"}', key: 'pre-commit' },
    build: values => ({
      action: 'hook.native.read',
      target: parseJsonObject(values.target, 'target'),
      key: nonEmptyText(values.key, 'key'),
    }),
  },
  {
    id: 'executions',
    path: ['hook-management', 'executions'],
    effect: 'read',
    summary: 'Read Hook execution diagnostics available to the current caller',
    options: [],
    output: { kind: 'table', path: 'executions', columns: ['id', 'registrationId', 'event', 'state', 'startedAt', 'endedAt', 'result'] },
    result: 'Object with executions; the existing runtime applies caller ownership filtering.',
    schema: { type: 'object', properties: { executions: { type: 'array', items: { type: 'object' } } }, required: ['executions'] },
    build: () => ({ action: 'hooks.executions' }),
  },
  {
    id: 'check',
    path: ['hook-management', 'check'],
    effect: 'read',
    summary: 'Check health, drift and conflict status across managed Hooks',
    options: [
      { name: 'feature', type: 'string', description: 'Optional business feature ID filter' },
    ],
    output: { kind: 'table', path: 'registrations', columns: ['registrationId', 'nativeId', 'owner', 'featureId', 'state', 'enabled', 'conflict', 'reasonCode'], metadata: ['healthy', 'orphans'] },
    result: 'Object with registrations, unaccounted teams.* orphans (for diagnostic callers), and healthy boolean across observed ledgers.',
    schema: { type: 'object', properties: { registrations: { type: 'array', items: { type: 'object' } }, orphans: { type: 'array', items: { type: 'object' } }, healthy: { type: 'boolean' } }, required: ['registrations', 'healthy'] },
    build: values => ({
      action: 'hooks.check',
      ...(values.feature !== undefined ? { featureId: nonEmptyText(values.feature, 'feature') } : {}),
    }),
  },
  {
    id: 'probe',
    path: ['hook-management', 'probe'],
    effect: 'read',
    summary: 'Probe whether a candidate iCode configuration root can be managed for Hooks',
    options: [
      { name: 'config-root', type: 'string', required: true, resolvePath: 'cwd', description: 'Candidate iCode configuration root directory' },
    ],
    output: { kind: 'record' },
    result: 'Read-only usability and reachability judgement: {configRoot,usable,state,reason?}.',
    schema: { type: 'object', required: ['configRoot', 'usable', 'state'], properties: { configRoot: { type: 'string' }, usable: { type: 'boolean' }, state: { enum: ['healthy', 'vanished', 'unreadable'] }, reason: { type: 'string' } } },
    example: { 'config-root': '/work/.icode' },
    build: values => ({
      action: 'hook.targets.probe',
      tool: 'chrys',
      configRoot: nonEmptyText(values['config-root'], 'config-root'),
    }),
  },
  {
    id: 'cancel',
    path: ['hook-management', 'cancel'],
    effect: 'write',
    summary: 'Cancel a queued or running Hook execution',
    options: [
      { name: 'execution', type: 'string', required: true, description: 'Execution ID copied from hook-management executions' },
      operationIdOption,
    ],
    output: { kind: 'record', path: 'execution' },
    result: 'Object containing the updated execution record after cancellation.',
    schema: { type: 'object', properties: { execution: { type: 'object' } } },
    example: { execution: 'execution-id', 'operation-id': 'cancel-1' },
    build: values => ({
      action: 'hooks.cancel',
      executionId: nonEmptyText(values.execution, 'execution'),
    }),
  },
  {
    id: 'save',
    path: ['hook-management', 'save'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Save a native iCode Hook document with compare-and-swap revision check',
    options: [
      { name: 'target', type: 'string', required: true, description: 'JSON NativeHookTarget copied from hook-management targets' },
      { name: 'key', type: 'string', required: true, description: 'Exact file key returned by hook-management read (e.g. hooks.yaml)' },
      { name: 'content', type: 'string', description: 'Complete native Hook document content (mutually exclusive with --input/--input-file)' },
      { name: 'input', type: 'string', description: 'Complete native Hook document content or file via --input-file (mutually exclusive with --content)' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Current file revision SHA-256 returned by hook-management read' },
      operationIdOption,
    ],
    output: { kind: 'record', columns: ['tool', 'writable', 'key', 'revision', 'diagnostics'] },
    result: 'Updated NativeHookEditorView after atomic compare-and-swap commit; managed entries owned by plugins cannot be altered.',
    schema: { type: 'object', required: ['tool', 'writable', 'key', 'entries', 'owners', 'diagnostics'], properties: { tool: { type: 'string' }, writable: { type: 'boolean' }, key: { type: 'string' }, entries: { type: 'array', items: { type: 'object' } }, owners: { type: 'object' }, diagnostics: { type: 'array', items: { type: 'string' } }, content: { type: 'string' }, revision: { type: 'string' } } },
    example: { target: '{"tool":"chrys","entry":"/opt/icode","target":"/opt/icode","configRoot":"/work/.icode","version":"0.28.0"}', key: 'hooks.yaml', content: 'version: 1\nhooks: []\n', 'expected-revision': '0'.repeat(64), 'operation-id': 'save-1' },
    build: values => {
      const hasContent = values.content !== undefined
      const hasInput = values.input !== undefined
      if (hasContent === hasInput) throw new Error('Specify exactly one of --content or --input/--input-file')
      return {
        action: 'hook.native.save',
        target: parseJsonObject(values.target, 'target'),
        key: nonEmptyText(values.key, 'key'),
        content: String(hasContent ? values.content : values.input),
        expectedRevision: nonEmptyText(values['expected-revision'], 'expected-revision'),
      }
    },
  },
  {
    id: 'remove',
    path: ['hook-management', 'remove'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Remove a native iCode Hook document with compare-and-swap revision check',
    options: [
      { name: 'target', type: 'string', required: true, description: 'JSON NativeHookTarget copied from hook-management targets' },
      { name: 'key', type: 'string', required: true, description: 'Exact file key returned by hook-management read (e.g. hooks.yaml)' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Current file revision SHA-256 returned by hook-management read' },
      operationIdOption,
    ],
    output: { kind: 'record', columns: ['tool', 'writable', 'key', 'revision', 'diagnostics'] },
    result: 'Empty NativeHookEditorView with updated absent-file revision; blocked if any plugin-owned registrations remain.',
    schema: { type: 'object', required: ['tool', 'writable', 'key', 'entries', 'owners', 'diagnostics'], properties: { tool: { type: 'string' }, writable: { type: 'boolean' }, key: { type: 'string' }, entries: { type: 'array', items: { type: 'object' } }, owners: { type: 'object' }, diagnostics: { type: 'array', items: { type: 'string' } }, content: { type: 'string' }, revision: { type: 'string' } } },
    example: { target: '{"tool":"chrys","entry":"/opt/icode","target":"/opt/icode","configRoot":"/work/.icode","version":"0.28.0"}', key: 'hooks.yaml', 'expected-revision': '0'.repeat(64), 'operation-id': 'remove-1' },
    build: values => ({
      action: 'hook.native.remove',
      target: parseJsonObject(values.target, 'target'),
      key: nonEmptyText(values.key, 'key'),
      expectedRevision: nonEmptyText(values['expected-revision'], 'expected-revision'),
    }),
  },
  {
    id: 'orphan-remove',
    path: ['hook-management', 'orphan', 'remove'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Remove one unaccounted teams.* orphan Hook entry after backing up the native document',
    options: [
      { name: 'target', type: 'string', required: true, description: 'JSON NativeHookTarget copied from hook-management check or targets' },
      { name: 'key', type: 'string', required: true, description: 'Exact file key returned by hook-management check or read (e.g. hooks.yaml, post-commit)' },
      { name: 'native-id', type: 'string', required: true, description: 'Exact unaccounted teams.<owner>.<id> entry ID to remove' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Current file revision SHA-256 returned by hook-management check or read' },
      operationIdOption,
    ],
    output: { kind: 'record', columns: ['removed', 'source', 'backupPath', 'revision'] },
    result: 'OrphanHookRemoveResult with removed nativeId, native file path, backupPath, and updated revision; refuses owned or non-teams.* entries.',
    schema: { type: 'object', required: ['removed', 'source', 'backupPath', 'revision'], properties: { removed: { type: 'string' }, source: { type: 'string' }, backupPath: { type: 'string' }, revision: { type: 'string' } } },
    example: { target: '{"tool":"chrys","entry":"/opt/icode","target":"/opt/icode","configRoot":"/work/.icode","version":"0.28.0"}', key: 'hooks.yaml', 'native-id': 'teams.data-platform.session-start', 'expected-revision': '0'.repeat(64), 'operation-id': 'orphan-rm-1' },
    build: values => ({
      action: 'hook.orphan.remove',
      target: parseJsonObject(values.target, 'target'),
      key: nonEmptyText(values.key, 'key'),
      nativeId: nonEmptyText(values['native-id'], 'native-id'),
      expectedRevision: nonEmptyText(values['expected-revision'], 'expected-revision'),
    }),
  },
  {
    id: 'declare',
    path: ['hook-management', 'declare'],
    effect: 'write',
    summary: 'Declare managed git Hook repositories or a declared iCode configuration root',
    options: [
      { name: 'tool', type: 'string', required: true, enum: ['git', 'chrys'], description: 'Target provider tool: git or chrys' },
      { name: 'repository', type: 'string', repeatable: true, resolvePath: 'cwd', description: 'Git repository directory to declare (repeatable; for --tool git)' },
      { name: 'config-root', type: 'string', resolvePath: 'cwd', description: 'iCode configuration root directory to declare (for --tool chrys)' },
      { name: 'clear-config-root', type: 'boolean', description: 'Clear the declared iCode configuration root (for --tool chrys)' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Declared repositories for git ({repositories}) or declared configRoot for chrys ({configRoot}).',
    schema: { type: 'object', properties: { repositories: { type: 'array', items: { type: 'string' } }, configRoot: { type: ['string', 'null'] } } },
    example: { tool: 'git', repository: ['/work/repo'], 'operation-id': 'declare-1' },
    build: values => {
      if (values.tool === 'git') {
        if (values['config-root'] !== undefined || values['clear-config-root'] !== undefined) {
          throw new Error('--config-root and --clear-config-root are only valid with --tool chrys')
        }
        const repositories = values.repository === undefined ? [] : (values.repository as string[])
        return { action: 'hook.targets.declare', tool: 'git', repositories }
      }
      if (values.repository !== undefined) throw new Error('--repository is only valid with --tool git')
      const clear = values['clear-config-root'] === true
      const hasRoot = values['config-root'] !== undefined
      if (clear && hasRoot) throw new Error('Specify either --config-root or --clear-config-root, not both')
      if (!clear && !hasRoot) throw new Error('Specify --config-root or --clear-config-root for --tool chrys')
      return {
        action: 'hook.targets.declare',
        tool: 'chrys',
        configRoot: clear ? null : nonEmptyText(values['config-root'], 'config-root'),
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

const prefix = 'hook-management-cli.'
export const ownerCliContributions: PluginCliContribution[] = routes.map(route => ({
  id: `${route.effect}-${route.id}`,
  action: `${prefix}${route.id}`,
  effect: route.effect,
  ...(route.requiresRevision ? { requiresRevision: true } : {}),
  inputContract: `hook-management.${route.id}.cli.input.v1`,
  outputContract: `hook-management.${route.id}.cli.result.v1`,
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
      'invalid-input': 'Invalid CLI parameters or Hook document payload.',
      'permission-denied': 'The existing owner denied access or a managed Hook belongs to another plugin.',
      'not-found': 'The selected target, file, provider or execution does not exist.',
      'revision-conflict': 'The Hook file, target binding or ledger changed; read again before retrying.',
      'unsupported': 'The selected Hook target or writer is read-only or unsupported.',
      'result-unknown': 'The owner did not return a confirmed result; do not interpret this as an empty result.',
    },
  },
}))

export function isOwnerCli(input: unknown): input is { action: string; values: unknown } {
  return !!input && typeof input === 'object' && 'action' in input && typeof input.action === 'string' && input.action.startsWith(prefix)
}

function classifyHookError(error: unknown): PluginCliResult {
  const message = (error instanceof Error ? error.message : String(error)) || 'Hook management request failed'
  const status = (error as { status?: unknown } | null)?.status
  if (status === 401 || status === 403) return { status: 'rejected', error: { code: 'permission-denied', message } }
  if (status === 400 || status === 422) return { status: 'rejected', error: { code: 'invalid-input', message } }
  if (status === 404) return { status: 'rejected', error: { code: 'not-found', message } }
  if (status === 409) return { status: 'rejected', error: { code: 'revision-conflict', message } }
  if (status === 501) return { status: 'rejected', error: { code: 'unsupported', message } }

  if (/belongs to|does not belong|requires its owning business|requires a verified immediate calling plugin|explicit diagnostic action/i.test(message)) {
    return { status: 'rejected', error: { code: 'permission-denied', message } }
  }
  if (/Only iCode native Hook files are editable|read-only|has no repository declaration channel|does not support/i.test(message)) {
    return { status: 'rejected', error: { code: 'unsupported', message } }
  }
  if (/revision conflict|Hook file changed|changed during|instance or configuration changed|target changed|projection changed|还有登记|已探测到 iCode 安装绑定|interrupted Hook transaction|collides with|duplicated/i.test(message)) {
    return { status: 'rejected', error: { code: 'revision-conflict', message } }
  }
  if (/is already absent|not declared by the hook-writer-git|not registered in this installation|does not exist|not found|was not found/i.test(message)) {
    return { status: 'rejected', error: { code: 'not-found', message } }
  }
  if (error instanceof SyntaxError
    || /Invalid |is required|requires a valid|must be|takes only|takes exactly|Only git Hook repositories|unknown request fields|exceeds the supported size|exceeds the size limit|contains unsupported native fields|Hook ownership is supplied by the host|无法解析|唯一 id|布尔|声明的 iCode 配置目录不可用/i.test(message)) {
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
      return { status: 'ok', value: await forward(command) }
    } catch (error) {
      return classifyHookError(error)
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
    if (result.status === 'ok' && isCacheableCommittedHookResult(result.value)) {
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

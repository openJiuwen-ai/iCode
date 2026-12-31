// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { PluginCliActionDocumentation, PluginCliContribution, PluginCliOutput, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import type { CliParameter, CliValues } from '@icode-teams/plugin-sdk/host'
import { checkedCliValues } from '@icode-teams/plugin-sdk/host'

const maxOperationCacheEntries = 256
const nonCommittedAgentStates = new Set([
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

function isNonCommittedObject(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (record.needsConfirmation === true || record.overwrite === true) return true
  for (const field of ['state', 'status', 'phase'] as const) {
    if (typeof record[field] === 'string' && nonCommittedAgentStates.has(record[field])) return true
  }
  return false
}

function isCacheableCommittedAgentResult(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return true
  const record = value as Record<string, unknown>
  if (isNonCommittedObject(record)) return false
  if (record.operation !== undefined && isNonCommittedObject(record.operation)) return false
  return true
}

export interface CliOperationCache {
  readonly committed: Map<string, { fingerprint: string; result: PluginCliResult }>
  readonly inflight: Map<string, { fingerprint: string; promise: Promise<PluginCliResult> }>
}

export function createCliOperationCache(): CliOperationCache {
  return { committed: new Map(), inflight: new Map() }
}

const declaredKindDescription = (actions: Record<string, PluginCliActionDocumentation>): string =>
  `Declared action: ${Object.keys(actions).sort().join(', ')}`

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
  actions?: Record<string, PluginCliActionDocumentation>
  execute(values: CliValues, forward: (command: Record<string, unknown>) => Promise<unknown>): Promise<unknown>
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

const rejectKeys = (obj: Record<string, unknown>, forbidden: string[], label: string): void => {
  for (const key of forbidden) if (Object.hasOwn(obj, key)) throw new Error(`${label} must not supply ${key}`)
}

async function resolveChrysTarget(
  instanceId: string,
  forward: (command: Record<string, unknown>) => Promise<unknown>,
  explicitTarget?: unknown,
): Promise<Record<string, unknown>> {
  if (explicitTarget !== undefined) {
    if (!explicitTarget || typeof explicitTarget !== 'object' || Array.isArray(explicitTarget)) throw new Error('target must be a JSON object')
    return explicitTarget as Record<string, unknown>
  }
  const listed = await forward({ action: 'session.instances' }) as {
    instances?: Array<{
      owner?: { adapterId?: string; instanceId?: string }
      disabledReason?: string
      installation?: { entry?: string; target?: string; configRoot?: string; version?: string; runtimeBindingDigest?: string }
    }>
  }
  const match = listed?.instances?.find(item => item?.owner?.adapterId === 'chrys' && item?.owner?.instanceId === instanceId)
  if (!match) throw Object.assign(new Error('Selected iCode instance is not managed or discovered'), { status: 404 })
  if (match.disabledReason) throw Object.assign(new Error(match.disabledReason), { status: 409 })
  const inst = match.installation
  if (!inst?.entry || !inst?.target || !inst?.configRoot || !inst?.version) {
    throw Object.assign(new Error('iCode installation information is incomplete; run discovery again'), { status: 409 })
  }
  return {
    entry: inst.entry,
    target: inst.target,
    configRoot: inst.configRoot,
    version: inst.version,
    ...(inst.runtimeBindingDigest ? { runtimeBindingDigest: inst.runtimeBindingDigest } : {}),
  }
}

const simpleActionDoc = (summary: string, props: Record<string, unknown>, required: string[], example: Record<string, unknown>): PluginCliActionDocumentation => ({
  summary,
  inputSchema: { type: 'object', properties: props, required, additionalProperties: false },
  outputSchema: { type: 'object', required: ['status'], properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: { type: 'object' }, error: { type: 'object' } } },
  examples: [{ description: summary, values: example }],
  errors: {
    'invalid-input': 'Invalid CLI parameters or JSON payload.',
    'permission-denied': 'The existing owner denied access.',
    'not-found': 'The requested instance or record was not found.',
    'revision-conflict': 'The underlying state or binding changed; read again.',
    'unsupported': 'The requested capability is read-only or unsupported by this adapter/version.',
    'result-unknown': 'The owner did not return a confirmed result.',
  },
})

const icodeReadActions: Record<string, PluginCliActionDocumentation> = {
  status: simpleActionDoc('Read current iCode discovery, selection, maintenance and operation status', { kind: { const: 'status' } }, ['kind'], { kind: 'status' }),
  catalog: simpleActionDoc('Read available offline iCode release catalog', { kind: { const: 'catalog' } }, ['kind'], { kind: 'catalog' }),
  'check-update': simpleActionDoc('Check for available iCode updates and return updated status', { kind: { const: 'check-update' } }, ['kind'], { kind: 'check-update' }),
  inspect: simpleActionDoc('Inspect a candidate iCode executable path without adopting it', { kind: { const: 'inspect' }, path: { type: 'string', minLength: 1 } }, ['kind', 'path'], { kind: 'inspect', path: '/opt/icode/bin/icode' }),
  operation: simpleActionDoc('Read status of an asynchronous iCode upgrade or repair operation', { kind: { const: 'operation' }, 'operation-id': { type: 'string', minLength: 1 } }, ['kind', 'operation-id'], { kind: 'operation', 'operation-id': 'op-1' }),
  'launch-instructions': simpleActionDoc('Generate launch command and environment instructions for the selected iCode installation', { kind: { const: 'launch-instructions' }, path: { type: 'string', minLength: 1 } }, ['kind'], { kind: 'launch-instructions' }),
}

const icodeWriteActions: Record<string, PluginCliActionDocumentation> = {
  select: simpleActionDoc('Select a discovered iCode installation', { kind: { const: 'select' }, path: { type: 'string' }, instance: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'operation-id'], { kind: 'select', path: '/opt/icode/bin/icode', 'operation-id': 'op-1' }),
  locate: simpleActionDoc('Locate and adopt a custom iCode installation path', { kind: { const: 'locate' }, path: { type: 'string' }, instance: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'path', 'operation-id'], { kind: 'locate', path: '/custom/icode', 'operation-id': 'op-1' }),
  upgrade: simpleActionDoc('Start an asynchronous offline iCode upgrade to a catalog version', { kind: { const: 'upgrade' }, version: { type: 'string' }, instance: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'version', 'operation-id'], { kind: 'upgrade', version: '0.30.0', 'operation-id': 'op-1' }),
  repair: simpleActionDoc('Start an asynchronous repair of the selected Teams-managed iCode installation', { kind: { const: 'repair' }, instance: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'operation-id'], { kind: 'repair', 'operation-id': 'op-1' }),
  uninstall: simpleActionDoc('Uninstall the selected Teams-managed iCode installation with explicit purgeData choice', { kind: { const: 'uninstall' }, instance: { type: 'string' }, input: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'input', 'operation-id'], { kind: 'uninstall', input: '{"purgeData":false}', 'operation-id': 'op-1' }),
  'configure-environment': simpleActionDoc('Configure shell command environment for the selected iCode installation', { kind: { const: 'configure-environment' }, instance: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'operation-id'], { kind: 'configure-environment', 'operation-id': 'op-1' }),
  'bind-runtime': simpleActionDoc('Bind a local managed iCode runtime artifact set', { kind: { const: 'bind-runtime' }, input: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'input', 'operation-id'], { kind: 'bind-runtime', input: '{"operationId":"bind-1","expectedRevision":1}', 'operation-id': 'op-1' }),
}

const codexReadActions: Record<string, PluginCliActionDocumentation> = {
  discover: simpleActionDoc('Discover local Codex CLI and desktop app candidates', { kind: { const: 'discover' } }, ['kind'], { kind: 'discover' }),
  inspect: simpleActionDoc('Inspect one Codex candidate path before adoption', { kind: { const: 'inspect' }, path: { type: 'string' }, 'entry-kind': { enum: ['cli', 'app'] } }, ['kind', 'path'], { kind: 'inspect', path: '/usr/local/bin/codex' }),
  config: simpleActionDoc('Read full Codex configuration summary for a managed installation', { kind: { const: 'config' }, instance: { type: 'string' } }, ['kind', 'instance'], { kind: 'config', instance: '11111111-1111-4111-8111-111111111111' }),
  'config-category': simpleActionDoc('Read one Codex configuration category (model, skill, mcp, hook)', { kind: { const: 'config-category' }, instance: { type: 'string' }, category: { enum: ['model', 'skill', 'mcp', 'hook'] }, path: { type: 'string' } }, ['kind', 'instance', 'category'], { kind: 'config-category', instance: '11111111-1111-4111-8111-111111111111', category: 'skill' }),
}

const nativeReadActions: Record<string, PluginCliActionDocumentation> = {
  capabilities: simpleActionDoc('Read native session capabilities for one Agent instance', { kind: { const: 'capabilities' }, adapter: { type: 'string' }, instance: { type: 'string' } }, ['kind', 'adapter', 'instance'], { kind: 'capabilities', adapter: 'chrys', instance: '/opt/icode/bin/icode' }),
  changes: simpleActionDoc('Read native session file changes', { kind: { const: 'changes' }, adapter: { type: 'string' }, instance: { type: 'string' }, input: { type: 'string' } }, ['kind', 'adapter', 'instance', 'input'], { kind: 'changes', adapter: 'chrys', instance: '/opt/icode/bin/icode', input: '{"sessionId":"sess-1"}' }),
  history: simpleActionDoc('Read native session transcript history', { kind: { const: 'history' }, adapter: { type: 'string' }, instance: { type: 'string' }, input: { type: 'string' } }, ['kind', 'adapter', 'instance', 'input'], { kind: 'history', adapter: 'chrys', instance: '/opt/icode/bin/icode', input: '{"sessionId":"sess-1"}' }),
  list: simpleActionDoc('List native sessions for one Agent instance', { kind: { const: 'list' }, adapter: { type: 'string' }, instance: { type: 'string' }, input: { type: 'string' } }, ['kind', 'adapter', 'instance'], { kind: 'list', adapter: 'chrys', instance: '/opt/icode/bin/icode', input: '{"cwd":"/work/project"}' }),
  options: simpleActionDoc('Read native session options (models, roles, approvals)', { kind: { const: 'options' }, adapter: { type: 'string' }, instance: { type: 'string' }, input: { type: 'string' } }, ['kind', 'adapter', 'instance'], { kind: 'options', adapter: 'chrys', instance: '/opt/icode/bin/icode' }),
  read: simpleActionDoc('Read current native session snapshot', { kind: { const: 'read' }, adapter: { type: 'string' }, instance: { type: 'string' }, input: { type: 'string' } }, ['kind', 'adapter', 'instance', 'input'], { kind: 'read', adapter: 'chrys', instance: '/opt/icode/bin/icode', input: '{"sessionId":"sess-1"}' }),
}

const nativeWriteActions: Record<string, PluginCliActionDocumentation> = {
  cancel: simpleActionDoc('Cancel an active turn in a native Agent session', { kind: { const: 'cancel' }, adapter: { type: 'string' }, instance: { type: 'string' }, input: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'adapter', 'instance', 'input', 'operation-id'], { kind: 'cancel', adapter: 'chrys', instance: '/opt/icode/bin/icode', input: '{"sessionId":"sess-1"}', 'operation-id': 'native-cancel-1' }),
  resume: simpleActionDoc('Resume a native Agent session', { kind: { const: 'resume' }, adapter: { type: 'string' }, instance: { type: 'string' }, input: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'adapter', 'instance', 'input', 'operation-id'], { kind: 'resume', adapter: 'chrys', instance: '/opt/icode/bin/icode', input: '{"sessionId":"sess-1","cwd":"/work/project"}', 'operation-id': 'native-resume-1' }),
  send: simpleActionDoc('Send a prompt message to a native Agent session', { kind: { const: 'send' }, adapter: { type: 'string' }, instance: { type: 'string' }, input: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'adapter', 'instance', 'input', 'operation-id'], { kind: 'send', adapter: 'chrys', instance: '/opt/icode/bin/icode', input: '{"sessionId":"sess-1","message":"Summarize changes"}', 'operation-id': 'native-send-1' }),
}

const chatReadActions: Record<string, PluginCliActionDocumentation> = {
  'codex-status': simpleActionDoc('Read Codex managed chat session status', { kind: { const: 'codex-status' }, instance: { type: 'string' } }, ['kind', 'instance'], { kind: 'codex-status', instance: '11111111-1111-4111-8111-111111111111' }),
  'pi-status': simpleActionDoc('Read Pi managed chat session status', { kind: { const: 'pi-status' }, instance: { type: 'string' } }, ['kind'], { kind: 'pi-status' }),
}

const chatWriteActions: Record<string, PluginCliActionDocumentation> = {
  'codex-reset': simpleActionDoc('Reset a Codex managed chat session', { kind: { const: 'codex-reset' }, instance: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'instance', 'operation-id'], { kind: 'codex-reset', instance: '11111111-1111-4111-8111-111111111111', 'operation-id': 'chat-reset-1' }),
  'codex-send': simpleActionDoc('Send a message to a Codex managed chat session', { kind: { const: 'codex-send' }, instance: { type: 'string' }, message: { type: 'string' }, input: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'instance', 'operation-id'], { kind: 'codex-send', instance: '11111111-1111-4111-8111-111111111111', message: 'Hello Codex', 'operation-id': 'chat-send-1' }),
  'codex-stop': simpleActionDoc('Stop an active Codex managed chat session', { kind: { const: 'codex-stop' }, instance: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'instance', 'operation-id'], { kind: 'codex-stop', instance: '11111111-1111-4111-8111-111111111111', 'operation-id': 'chat-stop-1' }),
  'pi-reset': simpleActionDoc('Reset the Pi managed chat session', { kind: { const: 'pi-reset' }, instance: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'operation-id'], { kind: 'pi-reset', 'operation-id': 'pi-reset-1' }),
  'pi-send': simpleActionDoc('Send a message to the Pi managed chat session', { kind: { const: 'pi-send' }, instance: { type: 'string' }, message: { type: 'string' }, input: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'operation-id'], { kind: 'pi-send', message: 'Hello Pi', 'operation-id': 'pi-send-1' }),
  'pi-stop': simpleActionDoc('Stop the active Pi managed chat session', { kind: { const: 'pi-stop' }, instance: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'operation-id'], { kind: 'pi-stop', 'operation-id': 'pi-stop-1' }),
}

const workSessionsWriteActions: Record<string, PluginCliActionDocumentation> = {
  cleanup: simpleActionDoc('Retire legacy work-launch Hooks on the selected iCode instance', { kind: { const: 'cleanup' }, input: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'input', 'operation-id'], { kind: 'cleanup', input: '{"projectId":"project-1"}', 'operation-id': 'ws-cleanup-1' }),
  resume: simpleActionDoc('Resume a reported work session by exact project and association identity', { kind: { const: 'resume' }, input: { type: 'string' }, 'operation-id': { type: 'string' } }, ['kind', 'input', 'operation-id'], { kind: 'resume', input: '{"projectId":"project-1","associationId":"assoc-1","requestId":"ws-resume-1"}', 'operation-id': 'ws-resume-1' }),
}

const ADAPTER_ID_SYNTAX = /^[a-z][a-z0-9-]*$/

interface CliAdapterDescriptor {
  id: string
  toolType?: string
  actions: string[]
  recordActions?: { inspect: string; discover: string }
}

async function resolveCliAdapter(
  adapterId: string,
  forward: (command: Record<string, unknown>) => Promise<unknown>,
): Promise<CliAdapterDescriptor> {
  if (!ADAPTER_ID_SYNTAX.test(adapterId)) {
    throw Object.assign(new Error(`Invalid adapter ID: ${adapterId}`), { status: 400 })
  }
  const listed = await forward({ action: 'adapter.list' }) as { adapters?: CliAdapterDescriptor[] }
  const match = (listed?.adapters ?? []).find(item => item.id === adapterId)
  if (!match) {
    throw Object.assign(new Error(`Adapter ${adapterId} is not registered in this installation`), { status: 404 })
  }
  return match
}

const routes: CliRoute[] = [
  {
    id: 'instances',
    path: ['agents', 'instances'],
    effect: 'read',
    summary: 'List managed and discovered Agent instances with their selected state',
    options: [],
    output: { kind: 'table', path: 'instances', columns: ['owner.adapterId', 'owner.instanceId', 'name', 'selected', 'disabledReason'] },
    result: 'Object with instances; each instance includes owner (adapterId, instanceId, environment), name, selected state and optional disabledReason.',
    schema: { type: 'object', properties: { instances: { type: 'array', items: { type: 'object' } } }, required: ['instances'] },
    execute: (_values, forward) => forward({ action: 'session.instances' }),
  },
  {
    id: 'work-capabilities',
    path: ['agents', 'work-capabilities'],
    effect: 'read',
    summary: 'Inspect current Agent work-launch capabilities without starting work',
    options: [],
    output: { kind: 'table', path: 'instances', columns: ['owner.adapterId', 'owner.instanceId', 'name', 'selected', 'capability.status', 'capability.reason', 'disabledReason'] },
    result: 'WorkLaunchInstances: contractVersion and instances with owner, name, selected, version, disabledReason and capability {status,reason?}. Unsupported is not an empty inventory.',
    schema: { type: 'object', properties: { instances: { type: 'array', items: { type: 'object' } } }, required: ['instances'] },
    execute: (_values, forward) => forward({ action: 'work.instances' }),
  },
  {
    id: 'adapters',
    path: ['agents', 'adapters'],
    effect: 'read',
    summary: 'List registered Agent adapters and their declared capabilities',
    options: [],
    output: { kind: 'table', path: 'adapters', columns: ['id', 'name', 'toolType', 'nativeSessions'] },
    result: 'Object with adapters array describing each installed Agent adapter.',
    schema: { type: 'object', properties: { adapters: { type: 'array', items: { type: 'object' } } }, required: ['adapters'] },
    execute: (_values, forward) => forward({ action: 'adapter.list' }),
  },
  {
    id: 'attachments',
    path: ['agents', 'attachments'],
    effect: 'read',
    summary: 'List Teams attachment state for one Agent adapter',
    options: [{ name: 'adapter', type: 'string', required: true, description: 'Adapter ID (e.g. chrys, codex, opencode, pi, dsh, claude-code, agy)' }],
    output: { kind: 'record' },
    result: 'AgentAttachmentState: {removed, legacyRemoved?, attached}.',
    schema: { type: 'object', properties: { removed: { type: 'array' }, attached: { type: 'array' }, legacyRemoved: { type: 'boolean' } } },
    example: { adapter: 'codex' },
    execute: (values, forward) => forward({ action: 'adapter.call', adapterId: nonEmptyText(values.adapter, 'adapter'), command: { action: 'attachment.list' } }),
  },
  {
    id: 'attach',
    path: ['agents', 'attach'],
    effect: 'write',
    summary: 'Attach a managed or discovered Agent instance to Teams',
    options: [
      { name: 'adapter', type: 'string', required: true, description: 'Adapter ID' },
      { name: 'instance', type: 'string', required: true, description: 'Exact instance ID from discovery or instances' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Attachment confirmation {id, attached: true}.',
    schema: { type: 'object', properties: { id: { type: 'string' }, attached: { type: 'boolean' } }, required: ['id', 'attached'] },
    example: { adapter: 'pi', instance: 'pi', 'operation-id': 'attach-1' },
    execute: (values, forward) => forward({
      action: 'adapter.call',
      adapterId: nonEmptyText(values.adapter, 'adapter'),
      command: { action: 'attachment.add', id: nonEmptyText(values.instance, 'instance') },
    }),
  },
  {
    id: 'detach',
    path: ['agents', 'detach'],
    effect: 'write',
    summary: 'Detach a managed Agent instance from Teams without deleting the installation',
    options: [
      { name: 'adapter', type: 'string', required: true, description: 'Adapter ID' },
      { name: 'instance', type: 'string', required: true, description: 'Exact instance ID' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Detachment confirmation {id, attached: false}.',
    schema: { type: 'object', properties: { id: { type: 'string' }, attached: { type: 'boolean' } }, required: ['id', 'attached'] },
    example: { adapter: 'pi', instance: 'pi', 'operation-id': 'detach-1' },
    execute: (values, forward) => forward({
      action: 'adapter.call',
      adapterId: nonEmptyText(values.adapter, 'adapter'),
      command: { action: 'attachment.remove', id: nonEmptyText(values.instance, 'instance') },
    }),
  },
  {
    id: 'adopt',
    path: ['agents', 'adopt'],
    effect: 'write',
    summary: 'Adopt an inspected Agent candidate (such as Codex) into Teams management',
    options: [
      { name: 'adapter', type: 'string', required: true, description: 'Adapter ID supporting instance adoption (e.g. codex)' },
      { name: 'entry', type: 'string', required: true, resolvePath: 'cwd', description: 'Candidate executable or app entry path' },
      { name: 'kind', type: 'string', required: true, description: 'Candidate installation kind (e.g. cli or app)' },
      { name: 'expected-target', type: 'string', required: true, description: 'Expected resolved target path verified during inspection' },
      { name: 'expected-version', type: 'string', description: 'Optional expected version verified during inspection' },
      operationIdOption,
    ],
    output: { kind: 'record', path: 'installation' },
    result: 'Adopted AgentInstallation record.',
    schema: { type: 'object', properties: { installation: { type: 'object' } }, required: ['installation'] },
    example: { adapter: 'codex', entry: '/usr/local/bin/codex', kind: 'cli', 'expected-target': '/usr/local/bin/codex', 'operation-id': 'adopt-1' },
    execute: (values, forward) => forward({
      action: 'adapter.call',
      adapterId: nonEmptyText(values.adapter, 'adapter'),
      command: {
        action: 'instance.adopt',
        entry: nonEmptyText(values.entry, 'entry'),
        kind: nonEmptyText(values.kind, 'kind'),
        expectedTarget: nonEmptyText(values['expected-target'], 'expected-target'),
        ...(values['expected-version'] !== undefined ? { expectedVersion: nonEmptyText(values['expected-version'], 'expected-version') } : {}),
      },
    }),
  },
  {
    id: 'probe',
    path: ['agents', 'probe'],
    effect: 'write',
    summary: 'Probe one Agent adapter and optionally refresh its process environment',
    options: [
      { name: 'adapter', type: 'string', required: true, description: 'Adapter ID (e.g. chrys, codex, opencode, pi, dsh, claude-code, agy)' },
      { name: 'refresh-environment', type: 'boolean', description: 'Refresh shell environment snapshot when supported by the adapter (opencode/pi/dsh/claude-code/agy)' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Adapter-specific probe state (provider health, candidates, or iCode runtime status).',
    schema: { type: 'object' },
    example: { adapter: 'opencode', 'refresh-environment': true, 'operation-id': 'probe-1' },
    execute: (values, forward) => forward({
      action: 'adapter.call',
      adapterId: nonEmptyText(values.adapter, 'adapter'),
      command: {
        action: 'adapter.probe',
        ...(values['refresh-environment'] !== undefined ? { refreshEnvironment: Boolean(values['refresh-environment']) } : {}),
      },
    }),
  },
  {
    id: 'working-directories',
    path: ['agents', 'working-directories'],
    effect: 'read',
    summary: 'List saved default and recent working directories per Agent instance',
    options: [],
    output: { kind: 'record' },
    result: 'Object containing directories map and recentDirectories map.',
    schema: { type: 'object', properties: { directories: { type: 'object' }, recentDirectories: { type: 'object' } }, required: ['directories', 'recentDirectories'] },
    execute: (_values, forward) => forward({ action: 'working-directory.list' }),
  },
  {
    id: 'working-directory-set',
    path: ['agents', 'working-directory', 'set'],
    effect: 'write',
    summary: 'Set the saved working directory for an Agent instance',
    options: [
      { name: 'adapter', type: 'string', required: true, description: 'Adapter ID' },
      { name: 'instance', type: 'string', required: true, description: 'Instance ID' },
      { name: 'directory', type: 'string', required: true, resolvePath: 'cwd', description: 'Existing local working directory path' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Updated working directory preferences {saved: true, directories, recentDirectories}.',
    schema: { type: 'object', properties: { saved: { type: 'boolean' }, directories: { type: 'object' }, recentDirectories: { type: 'object' } }, required: ['saved', 'directories', 'recentDirectories'] },
    example: { adapter: 'chrys', instance: '/opt/icode/bin/icode', directory: '/work/project', 'operation-id': 'cwd-1' },
    execute: (values, forward) => forward({
      action: 'working-directory.set',
      adapterId: nonEmptyText(values.adapter, 'adapter'),
      instanceId: nonEmptyText(values.instance, 'instance'),
      cwd: nonEmptyText(values.directory, 'directory'),
    }),
  },
  {
    id: 'terminals',
    path: ['agents', 'terminals'],
    effect: 'read',
    summary: 'List available local terminal applications and current selection',
    options: [],
    output: { kind: 'record', path: 'context' },
    result: 'Local terminal context including available terminals and selectedTerminal.',
    schema: { type: 'object', properties: { context: { type: 'object' } }, required: ['context'] },
    execute: (_values, forward) => forward({ action: 'terminal.list' }),
  },
  {
    id: 'terminal-select',
    path: ['agents', 'terminal', 'select'],
    effect: 'write',
    summary: 'Select the preferred local terminal application',
    options: [
      { name: 'terminal', type: 'string', required: true, description: 'Terminal ID from agents terminals' },
      operationIdOption,
    ],
    output: { kind: 'record', path: 'context' },
    result: 'Updated local terminal context.',
    schema: { type: 'object', properties: { context: { type: 'object' } }, required: ['context'] },
    example: { terminal: 'default', 'operation-id': 'term-1' },
    execute: (values, forward) => forward({ action: 'terminal.select', terminal: nonEmptyText(values.terminal, 'terminal') }),
  },
  {
    id: 'builtin-skills-sync',
    path: ['agents', 'builtin-skills', 'sync'],
    effect: 'write',
    summary: 'Synchronize official builtin Skills to the shared user Agents directory',
    options: [operationIdOption],
    output: { kind: 'record' },
    result: 'Builtin Skill synchronization receipt including status, target, skills and optional migration warnings.',
    schema: { type: 'object', properties: { status: { type: 'string' }, target: { type: 'string' }, skills: { type: 'array' } }, required: ['status'] },
    example: { 'operation-id': 'sync-1' },
    execute: (_values, forward) => forward({ action: 'builtin.sync' }),
  },
  {
    id: 'icode-read',
    path: ['agents', 'icode', 'read'],
    effect: 'read',
    summary: 'Read iCode runtime status, release catalog, update state, inspection, operation or launch instructions',
    options: [
      { name: 'kind', type: 'string', required: true, enum: ['catalog', 'check-update', 'inspect', 'launch-instructions', 'operation', 'status'], description: declaredKindDescription(icodeReadActions) },
      { name: 'instance', type: 'string', description: 'Optional target iCode executable entry path (for check-update or launch-instructions)' },
      { name: 'path', type: 'string', resolvePath: 'cwd', description: 'iCode executable path (for inspect) or working directory (for launch-instructions)' },
      { name: 'operation-id', type: 'string', description: 'Asynchronous iCode upgrade/repair operation ID (for operation)' },
    ],
    output: {
      kind: 'record',
      actions: {
        status: { kind: 'record', path: 'status' },
        catalog: { kind: 'table', path: 'releases', columns: ['version', 'publishedAt'] },
        'check-update': { kind: 'record', path: 'status' },
        inspect: { kind: 'record', path: 'installation' },
        operation: { kind: 'record', path: 'operation' },
        'launch-instructions': { kind: 'record', path: 'instructions' },
      },
    },
    result: 'iCode adapter read response for the selected --kind.',
    schema: { type: 'object' },
    example: { kind: 'status' },
    actions: icodeReadActions,
    execute: (values, forward) => {
      const kind = String(values.kind)
      if (['status', 'catalog'].includes(kind)) {
        if (values.path !== undefined || values['operation-id'] !== undefined || values.instance !== undefined) throw new Error(`--path, --instance and --operation-id are not supported for --kind ${kind}`)
        return forward({ action: 'adapter.call', adapterId: 'chrys', command: { action: kind } })
      }
      if (kind === 'check-update') {
        if (values.path !== undefined || values['operation-id'] !== undefined) throw new Error('--path and --operation-id are not supported for --kind check-update')
        const entry = values.instance !== undefined ? nonEmptyText(values.instance, 'instance') : undefined
        return forward({ action: 'adapter.call', adapterId: 'chrys', command: { action: 'check-update', ...(entry ? { entry, expectedEntry: entry } : {}) } })
      }
      if (kind === 'inspect') {
        if (values['operation-id'] !== undefined || values.instance !== undefined) throw new Error('--instance and --operation-id are not supported for --kind inspect')
        return forward({ action: 'adapter.call', adapterId: 'chrys', command: { action: 'inspect', entry: nonEmptyText(values.path, 'path') } })
      }
      if (kind === 'operation') {
        if (values.path !== undefined || values.instance !== undefined) throw new Error('--path and --instance are not supported for --kind operation')
        return forward({ action: 'adapter.call', adapterId: 'chrys', command: { action: 'operation', operationId: nonEmptyText(values['operation-id'], 'operation-id') } })
      }
      if (values['operation-id'] !== undefined) throw new Error('--operation-id is not supported for --kind launch-instructions')
      const entry = values.instance !== undefined ? nonEmptyText(values.instance, 'instance') : undefined
      return forward({
        action: 'adapter.call',
        adapterId: 'chrys',
        command: { action: 'launch-instructions', ...(entry ? { entry, expectedEntry: entry } : {}), ...(values.path !== undefined ? { cwd: nonEmptyText(values.path, 'path') } : {}) },
      })
    },
  },
  {
    id: 'icode-write',
    path: ['agents', 'icode', 'write'],
    effect: 'write',
    summary: 'Execute an iCode lifecycle write (select, locate, upgrade, repair, uninstall, configure-environment, bind-runtime)',
    options: [
      { name: 'kind', type: 'string', required: true, enum: ['bind-runtime', 'configure-environment', 'locate', 'repair', 'select', 'uninstall', 'upgrade'], description: declaredKindDescription(icodeWriteActions) },
      { name: 'instance', type: 'string', description: 'Expected currently selected iCode entry for fencing (expectedEntry), or target entry for select' },
      { name: 'path', type: 'string', resolvePath: 'cwd', description: 'iCode executable entry path for select or locate' },
      { name: 'version', type: 'string', description: 'Target iCode release version for upgrade' },
      { name: 'target-operation-id', type: 'string', description: 'Existing asynchronous iCode operation ID' },
      { name: 'input', type: 'string', description: 'JSON payload for uninstall ({purgeData}), or bind-runtime (also supports --input-file)' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'iCode lifecycle write result, including asynchronous operationId or updated runtime status.',
    schema: { type: 'object' },
    example: { kind: 'configure-environment', 'operation-id': 'icode-env-1' },
    actions: icodeWriteActions,
    execute: (values, forward) => {
      const kind = String(values.kind)
      const parsedInput = values.input !== undefined ? parseJsonObject(values.input, 'input') : undefined
      if (parsedInput) rejectKeys(parsedInput, ['action'], 'input')
      const expectedEntry = values.instance !== undefined ? values.instance : parsedInput?.expectedEntry
      let command: Record<string, unknown>
      if (kind === 'select') {
        const entry = values.path !== undefined ? nonEmptyText(values.path, 'path') : nonEmptyText(values.instance, 'path or instance')
        const fence = values.path !== undefined && values.instance !== undefined ? values.instance : parsedInput?.expectedEntry
        command = { action: 'select', entry, ...(fence !== undefined ? { expectedEntry: fence } : {}) }
      } else if (kind === 'locate') {
        command = { action: 'locate', entry: nonEmptyText(values.path, 'path'), ...(expectedEntry !== undefined ? { expectedEntry } : {}) }
      } else if (kind === 'upgrade') {
        command = { action: 'upgrade', version: nonEmptyText(values.version, 'version'), ...(expectedEntry !== undefined ? { expectedEntry } : {}) }
      } else if (kind === 'repair') {
        command = { action: 'repair', ...(expectedEntry !== undefined ? { expectedEntry } : {}) }
      } else if (kind === 'uninstall') {
        if (!parsedInput || typeof parsedInput.purgeData !== 'boolean') {
          throw new Error('uninstall requires --input JSON with explicit boolean purgeData (e.g. {"purgeData":false})')
        }
        command = { action: 'uninstall', purgeData: parsedInput.purgeData, ...(expectedEntry !== undefined ? { expectedEntry } : {}) }
      } else if (kind === 'configure-environment') {
        command = { action: 'configure-environment', ...(expectedEntry !== undefined ? { expectedEntry } : {}) }
      } else {
        if (!parsedInput) throw new Error('bind-runtime requires --input JSON with runtime binding fields')
        command = { action: 'bind-runtime', ...parsedInput }
      }
      return forward({ action: 'adapter.call', adapterId: 'chrys', command })
    },
  },
  {
    id: 'codex-read',
    path: ['agents', 'codex', 'read'],
    effect: 'read',
    summary: 'Discover, inspect or read configuration summaries for Codex installations',
    options: [
      { name: 'kind', type: 'string', required: true, enum: ['config', 'config-category', 'discover', 'inspect'], description: declaredKindDescription(codexReadActions) },
      { name: 'path', type: 'string', resolvePath: 'cwd', description: 'Codex executable/app path (for inspect) or working directory (for config-category)' },
      { name: 'instance', type: 'string', description: 'Managed Codex installation ID (for config and config-category)' },
      { name: 'category', type: 'string', enum: ['model', 'skill', 'mcp', 'hook'], description: 'Configuration category (for config-category)' },
      { name: 'entry-kind', type: 'string', enum: ['cli', 'app'], description: 'Candidate kind for inspect (defaults to cli)' },
    ],
    output: {
      kind: 'record',
      actions: {
        discover: { kind: 'table', path: 'candidates', columns: ['kind', 'entry', 'target'] },
        inspect: { kind: 'record', path: 'inspection' },
        config: { kind: 'record', path: 'configuration' },
        'config-category': { kind: 'record', path: 'configuration' },
      },
    },
    result: 'Codex adapter read result for the selected --kind.',
    schema: { type: 'object' },
    example: { kind: 'discover' },
    actions: codexReadActions,
    execute: (values, forward) => {
      const kind = String(values.kind)
      if (kind === 'discover') {
        return forward({ action: 'adapter.call', adapterId: 'codex', command: { action: 'codex.discover' } })
      }
      if (kind === 'inspect') {
        return forward({
          action: 'adapter.call',
          adapterId: 'codex',
          command: { action: 'codex.inspect', kind: values['entry-kind'] ?? 'cli', entry: nonEmptyText(values.path, 'path') },
        })
      }
      if (kind === 'config') {
        return forward({
          action: 'adapter.call',
          adapterId: 'codex',
          command: { action: 'codex.config', id: nonEmptyText(values.instance, 'instance') },
        })
      }
      return forward({
        action: 'adapter.call',
        adapterId: 'codex',
        command: {
          action: 'codex.config.category',
          id: nonEmptyText(values.instance, 'instance'),
          category: nonEmptyText(values.category, 'category'),
          ...(values.path !== undefined ? { cwd: nonEmptyText(values.path, 'path') } : {}),
        },
      })
    },
  },
  {
    id: 'config-list',
    path: ['agents', 'config', 'list'],
    effect: 'read',
    summary: 'List native configuration resources, agent files or MCP entries for an Agent instance',
    options: [
      { name: 'adapter', type: 'string', required: true, description: 'Adapter ID from agents adapters list' },
      { name: 'instance', type: 'string', description: 'Managed instance ID (required for multi-instance adapters)' },
      { name: 'kind', type: 'string', enum: ['config', 'files', 'mcp'], description: 'Inventory kind: config (default), files, or mcp' },
      { name: 'category', type: 'string', description: 'Optional adapter-specific category filter' },
      { name: 'directory', type: 'string', resolvePath: 'cwd', description: 'Optional working directory context for reads' },
    ],
    output: { kind: 'record' },
    result: 'Adapter-native configuration inventory, including document keys and binding/revision metadata.',
    schema: { type: 'object' },
    example: { adapter: 'pi', kind: 'config' },
    execute: async (values, forward) => {
      const adapter = String(values.adapter)
      const kind = String(values.kind ?? 'config')
      const descriptor = await resolveCliAdapter(adapter, forward)
      const actions = descriptor.actions
      if (actions.includes('chrys.configuration.*')) {
        const instanceId = nonEmptyText(values.instance, 'instance')
        if (kind === 'files') throw Object.assign(new Error(`${adapter} uses --kind config or --kind mcp`), { status: 501 })
        const target = await resolveChrysTarget(instanceId, forward)
        if (kind === 'mcp') return forward({ action: 'adapter.call', adapterId: adapter, command: { action: 'chrys.configuration.mcp', target } })
        return forward({
          action: 'adapter.call',
          adapterId: adapter,
          command: {
            action: 'chrys.configuration.list',
            target,
            ...(values.category !== undefined ? { category: values.category } : {}),
            ...(values.directory !== undefined ? { cwd: values.directory } : {}),
          },
        })
      }
      if (kind === 'mcp') throw Object.assign(new Error(`Adapter ${adapter} does not support --kind mcp listing`), { status: 501 })
      if (kind === 'files') {
        if (!actions.includes('agent.files.list')) throw Object.assign(new Error(`${adapter} uses --kind config`), { status: 501 })
        const target: Record<string, unknown> = { tool: descriptor.toolType ?? adapter }
        if (descriptor.recordActions) target.id = nonEmptyText(values.instance, 'instance')
        return forward({
          action: 'adapter.call',
          adapterId: adapter,
          command: { action: 'agent.files.list', target, ...(values.directory !== undefined ? { cwd: values.directory } : {}) },
        })
      }
      if (actions.includes('configuration.list')) {
        return forward({
          action: 'adapter.call',
          adapterId: adapter,
          command: { action: 'configuration.list', ...(values.category !== undefined ? { category: values.category } : {}) },
        })
      }
      if (values.category !== undefined && actions.includes('pi.config')) {
        return forward({ action: 'adapter.call', adapterId: adapter, command: { action: 'pi.config', category: values.category } })
      }
      if (actions.includes('config.native.list')) {
        return forward({
          action: 'adapter.call',
          adapterId: adapter,
          command: {
            action: 'config.native.list',
            ...(descriptor.recordActions ? { id: nonEmptyText(values.instance, 'instance') } : {}),
          },
        })
      }
      throw Object.assign(new Error(`Adapter ${adapter} does not support native configuration listing`), { status: 501 })
    },
  },
  {
    id: 'config-read',
    path: ['agents', 'config', 'read'],
    effect: 'read',
    summary: 'Read one native configuration document with its content and compare-and-swap revision',
    options: [
      { name: 'adapter', type: 'string', required: true, description: 'Adapter ID from agents adapters list' },
      { name: 'instance', type: 'string', description: 'Managed instance ID (required for multi-instance adapters)' },
      { name: 'id', type: 'string', description: 'Native document key returned by agents config list' },
      { name: 'path', type: 'string', description: 'Working directory (cwd) or document key fallback when --id is omitted' },
      { name: 'kind', type: 'string', enum: ['config', 'files'], description: 'Document kind: config (default) or files' },
      { name: 'category', type: 'string', description: 'Resource category (when supported by the adapter)' },
      { name: 'binding', type: 'string', description: 'Configuration binding token returned by agents config list' },
      { name: 'input', type: 'string', description: 'Optional JSON payload overriding {key, kind, category, binding, cwd, target} (also supports --input-file)' },
    ],
    output: { kind: 'record' },
    result: 'Native configuration document with content, format, revision and readOnly metadata.',
    schema: { type: 'object' },
    example: { adapter: 'pi', id: 'settings' },
    execute: async (values, forward) => {
      const adapter = String(values.adapter)
      const descriptor = await resolveCliAdapter(adapter, forward)
      const actions = descriptor.actions
      const extra = values.input !== undefined ? parseJsonObject(values.input, 'input') : {}
      rejectKeys(extra, ['action'], 'input')
      const kind = String(values.kind ?? extra.kind ?? 'config')
      const key = nonEmptyText(values.id ?? extra.key ?? values.path, 'id')
      const cwd = values.id !== undefined && values.path !== undefined ? nonEmptyText(values.path, 'path') : typeof extra.cwd === 'string' ? extra.cwd : undefined
      const category = values.category !== undefined ? String(values.category) : typeof extra.category === 'string' ? extra.category : undefined
      const binding = values.binding !== undefined ? String(values.binding) : typeof extra.binding === 'string' ? extra.binding : undefined
      if (actions.includes('chrys.configuration.*')) {
        const instanceId = nonEmptyText(values.instance, 'instance')
        const chrysKind = nonEmptyText(category, 'category')
        const target = await resolveChrysTarget(instanceId, forward, extra.target)
        return forward({
          action: 'adapter.call',
          adapterId: adapter,
          command: { action: 'chrys.configuration.read', target, kind: chrysKind, key, ...(cwd ? { cwd } : {}) },
        })
      }
      if (kind === 'files') {
        if (!actions.includes('agent.files.read')) throw Object.assign(new Error(`${adapter} uses --kind config`), { status: 501 })
        const target: Record<string, unknown> = { tool: descriptor.toolType ?? adapter }
        if (descriptor.recordActions) target.id = nonEmptyText(values.instance, 'instance')
        return forward({
          action: 'adapter.call',
          adapterId: adapter,
          command: { action: 'agent.files.read', target, key, ...(cwd ? { cwd } : {}) },
        })
      }
      if (actions.includes('configuration.read')) {
        return forward({
          action: 'adapter.call',
          adapterId: adapter,
          command: { action: 'configuration.read', binding: nonEmptyText(binding, 'binding'), key, ...(category ? { category } : {}) },
        })
      }
      if (actions.includes('config.native.read')) {
        return forward({
          action: 'adapter.call',
          adapterId: adapter,
          command: {
            action: 'config.native.read',
            ...(descriptor.recordActions ? { id: nonEmptyText(values.instance, 'instance') } : {}),
            key,
            ...(cwd ? { cwd } : {}),
          },
        })
      }
      throw Object.assign(new Error(`Adapter ${adapter} does not support native configuration reading`), { status: 501 })
    },
  },
  {
    id: 'config-save',
    path: ['agents', 'config', 'save'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Save a native Agent configuration document with verified version gates and revision CAS',
    options: [
      { name: 'adapter', type: 'string', required: true, description: 'Adapter ID from agents adapters list' },
      { name: 'instance', type: 'string', description: 'Managed instance ID (required for multi-instance adapters)' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Current revision SHA-256 from agents config read (or literal "null" when creating a new resource)' },
      { name: 'input', type: 'string', required: true, description: 'JSON {key, content, category?, kind?, binding?, target?} (also supports --input-file)' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Saved native configuration document with new revision.',
    schema: { type: 'object' },
    example: { adapter: 'pi', 'expected-revision': '0'.repeat(64), input: '{"key":"settings","content":"{}"}', 'operation-id': 'cfg-save-1' },
    execute: async (values, forward) => {
      const adapter = String(values.adapter)
      const descriptor = await resolveCliAdapter(adapter, forward)
      const actions = descriptor.actions
      const payload = parseJsonObject(values.input, 'input')
      rejectKeys(payload, ['action', 'expectedRevision'], 'input')
      const key = nonEmptyText(payload.key, 'input.key')
      if (typeof payload.content !== 'string') throw new Error('input.content must be a string')
      const content = payload.content
      const rawRevision = nonEmptyText(values['expected-revision'], 'expected-revision')
      const kind = String(payload.kind ?? 'config')
      if (actions.includes('chrys.configuration.*')) {
        const instanceId = nonEmptyText(values.instance, 'instance')
        const chrysKind = nonEmptyText(payload.category ?? payload.kind, 'input.category')
        const target = await resolveChrysTarget(instanceId, forward, payload.target)
        return forward({
          action: 'adapter.call',
          adapterId: adapter,
          command: {
            action: 'chrys.configuration.save',
            target,
            kind: chrysKind,
            key,
            content,
            expectedRevision: rawRevision === 'null' ? null : rawRevision,
          },
        })
      }
      if (kind === 'files') {
        if (!actions.includes('agent.files.save')) throw Object.assign(new Error(`${adapter} uses --kind config`), { status: 501 })
        const target: Record<string, unknown> = { tool: descriptor.toolType ?? adapter }
        if (descriptor.recordActions) target.id = nonEmptyText(values.instance, 'instance')
        return forward({
          action: 'adapter.call',
          adapterId: adapter,
          command: { action: 'agent.files.save', target, key, content, expectedRevision: rawRevision },
        })
      }
      if (actions.includes('configuration.save')) {
        const category = typeof payload.category === 'string' ? payload.category : undefined
        return forward({
          action: 'adapter.call',
          adapterId: adapter,
          command: {
            action: 'configuration.save',
            binding: nonEmptyText(payload.binding, 'input.binding'),
            key,
            content,
            expectedRevision: rawRevision,
            ...(category ? { category } : {}),
          },
        })
      }
      if (actions.includes('config.native.save')) {
        return forward({
          action: 'adapter.call',
          adapterId: adapter,
          command: {
            action: 'config.native.save',
            ...(descriptor.recordActions ? { id: nonEmptyText(values.instance, 'instance') } : {}),
            key,
            content,
            expectedRevision: rawRevision,
          },
        })
      }
      throw Object.assign(new Error(`Adapter ${adapter} does not support native configuration saving`), { status: 501 })
    },
  },
  {
    id: 'config-delete',
    path: ['agents', 'config', 'delete'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Delete a native iCode configuration entry with compare-and-swap revision check',
    options: [
      { name: 'adapter', type: 'string', required: true, enum: ['chrys'], description: 'Adapter ID (only chrys supports native config deletion)' },
      { name: 'instance', type: 'string', required: true, description: 'Managed iCode instance ID' },
      { name: 'id', type: 'string', description: 'Native resource key to delete' },
      { name: 'category', type: 'string', enum: ['agent', 'model', 'skill', 'hook'], description: 'iCode resource category' },
      { name: 'input', type: 'string', description: 'Optional JSON {key?, category?, kind?, target?} (also supports --input-file)' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Current revision SHA-256 returned by agents config read' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Deletion receipt from the iCode configuration adapter.',
    schema: { type: 'object' },
    example: { adapter: 'chrys', instance: '/opt/icode/bin/icode', id: 'my-model', category: 'model', 'expected-revision': '0'.repeat(64), 'operation-id': 'cfg-del-1' },
    execute: async (values, forward) => {
      const extra = values.input !== undefined ? parseJsonObject(values.input, 'input') : {}
      rejectKeys(extra, ['action', 'expectedRevision'], 'input')
      const instanceId = nonEmptyText(values.instance, 'instance')
      const key = nonEmptyText(values.id ?? extra.key, 'id')
      const kind = nonEmptyText(values.category ?? extra.category ?? extra.kind, 'category')
      const expectedRevision = nonEmptyText(values['expected-revision'], 'expected-revision')
      const target = await resolveChrysTarget(instanceId, forward, extra.target)
      return forward({
        action: 'adapter.call',
        adapterId: 'chrys',
        command: { action: 'chrys.configuration.delete', target, kind, key, expectedRevision },
      })
    },
  },
  {
    id: 'config-model-default',
    path: ['agents', 'config', 'model-default'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Set the default model for a managed iCode instance with revision CAS',
    options: [
      { name: 'instance', type: 'string', required: true, description: 'Managed iCode instance ID' },
      { name: 'model', type: 'string', required: true, description: 'Target model key' },
      { name: 'expected-revision', type: 'string', required: true, description: 'Current modelDefault revision SHA-256 from agents config list (or literal "null" when unset)' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Updated iCode default model selection and revision.',
    schema: { type: 'object' },
    example: { instance: '/opt/icode/bin/icode', model: 'default-model', 'expected-revision': 'null', 'operation-id': 'model-def-1' },
    execute: async (values, forward) => {
      const instanceId = nonEmptyText(values.instance, 'instance')
      const key = nonEmptyText(values.model, 'model')
      const rawRevision = nonEmptyText(values['expected-revision'], 'expected-revision')
      const target = await resolveChrysTarget(instanceId, forward)
      return forward({
        action: 'adapter.call',
        adapterId: 'chrys',
        command: {
          action: 'chrys.configuration.model-default',
          target,
          key,
          expectedRevision: rawRevision === 'null' ? null : rawRevision,
        },
      })
    },
  },
  {
    id: 'native-read',
    path: ['agents', 'native', 'read'],
    effect: 'read',
    summary: 'Read native session capabilities, inventory, transcript history, snapshot, options or file changes',
    options: [
      { name: 'kind', type: 'string', required: true, enum: ['capabilities', 'changes', 'history', 'list', 'options', 'read'], description: declaredKindDescription(nativeReadActions) },
      { name: 'adapter', type: 'string', required: true, description: 'Adapter ID (e.g. chrys, codex, opencode, pi, dsh)' },
      { name: 'instance', type: 'string', required: true, description: 'Managed or discovered instance ID' },
      { name: 'input', type: 'string', description: 'Optional JSON {sessionId?, cwd?, cursor?, query?} (also supports --input-file)' },
    ],
    output: { kind: 'record' },
    result: 'Native session read response from the selected Agent adapter and instance.',
    schema: { type: 'object' },
    example: { kind: 'capabilities', adapter: 'chrys', instance: '/opt/icode/bin/icode' },
    actions: nativeReadActions,
    execute: (values, forward) => {
      const kind = String(values.kind)
      const extra = values.input !== undefined ? parseJsonObject(values.input, 'input') : {}
      rejectKeys(extra, ['action'], 'input')
      return forward({
        action: 'native.call',
        owner: {
          adapterId: nonEmptyText(values.adapter, 'adapter'),
          instanceId: nonEmptyText(values.instance, 'instance'),
          environment: 'local',
        },
        command: { action: `native.${kind}`, ...extra },
      })
    },
  },
  {
    id: 'native-write',
    path: ['agents', 'native', 'write'],
    effect: 'write',
    summary: 'Send a prompt, resume or cancel an active turn on a native Agent session',
    options: [
      { name: 'kind', type: 'string', required: true, enum: ['cancel', 'resume', 'send'], description: declaredKindDescription(nativeWriteActions) },
      { name: 'adapter', type: 'string', required: true, description: 'Adapter ID (e.g. chrys, codex, opencode, pi, dsh)' },
      { name: 'instance', type: 'string', required: true, description: 'Managed or discovered instance ID' },
      { name: 'input', type: 'string', required: true, description: 'JSON {sessionId, cwd?, message?, parameters?} (also supports --input-file)' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Native session write response from the selected Agent adapter and instance.',
    schema: { type: 'object' },
    example: { kind: 'send', adapter: 'chrys', instance: '/opt/icode/bin/icode', input: '{"sessionId":"sess-1","message":"Summarize changes"}', 'operation-id': 'native-send-1' },
    actions: nativeWriteActions,
    execute: (values, forward) => {
      const kind = String(values.kind)
      const extra = parseJsonObject(values.input, 'input')
      rejectKeys(extra, ['action'], 'input')
      return forward({
        action: 'native.call',
        owner: {
          adapterId: nonEmptyText(values.adapter, 'adapter'),
          instanceId: nonEmptyText(values.instance, 'instance'),
          environment: 'local',
        },
        command: { action: `native.${kind}`, ...extra },
      })
    },
  },
  {
    id: 'chat-read',
    path: ['agents', 'chat', 'read'],
    effect: 'read',
    summary: 'Read managed chat session status for Codex or Pi',
    options: [
      { name: 'kind', type: 'string', required: true, enum: ['codex-status', 'pi-status'], description: declaredKindDescription(chatReadActions) },
      { name: 'instance', type: 'string', description: 'Managed Codex installation ID (required for codex-status)' },
    ],
    output: { kind: 'record', path: 'chat' },
    result: 'Object containing managed chat session snapshot {chat}.',
    schema: { type: 'object', properties: { chat: { type: 'object' } }, required: ['chat'] },
    example: { kind: 'pi-status' },
    actions: chatReadActions,
    execute: (values, forward) => {
      const kind = String(values.kind)
      if (kind === 'codex-status') {
        return forward({
          action: 'adapter.call',
          adapterId: 'codex',
          command: { action: 'codex.session.status', id: nonEmptyText(values.instance, 'instance') },
        })
      }
      if (values.instance !== undefined && values.instance !== 'pi') {
        throw new Error('pi-status does not accept a custom --instance other than pi')
      }
      return forward({
        action: 'adapter.call',
        adapterId: 'pi',
        command: { action: 'chat.status', providerId: 'pi' },
      })
    },
  },
  {
    id: 'chat-write',
    path: ['agents', 'chat', 'write'],
    effect: 'write',
    summary: 'Send a message, stop or reset a managed chat session for Codex or Pi',
    options: [
      { name: 'kind', type: 'string', required: true, enum: ['codex-reset', 'codex-send', 'codex-stop', 'pi-reset', 'pi-send', 'pi-stop'], description: declaredKindDescription(chatWriteActions) },
      { name: 'instance', type: 'string', description: 'Managed Codex installation ID (required for codex-* actions)' },
      { name: 'message', type: 'string', description: 'Prompt message for codex-send or pi-send' },
      { name: 'input', type: 'string', description: 'Optional JSON {message} for codex-send or pi-send (also supports --input-file)' },
      operationIdOption,
    ],
    output: { kind: 'record', path: 'chat' },
    result: 'Object containing updated managed chat session snapshot {chat}.',
    schema: { type: 'object', properties: { chat: { type: 'object' } }, required: ['chat'] },
    example: { kind: 'pi-send', message: 'Hello Pi', 'operation-id': 'pi-send-1' },
    actions: chatWriteActions,
    execute: (values, forward) => {
      const kind = String(values.kind)
      const extra = values.input !== undefined ? parseJsonObject(values.input, 'input') : {}
      rejectKeys(extra, ['action', 'id', 'providerId'], 'input')
      const isSend = kind === 'codex-send' || kind === 'pi-send'
      if (!isSend && (values.message !== undefined || values.input !== undefined)) {
        throw new Error('--message and --input are only valid for codex-send or pi-send')
      }
      if (isSend && values.message !== undefined && values.input !== undefined) {
        throw new Error('Specify either --message or --input, not both')
      }
      if (kind.startsWith('codex-')) {
        const id = nonEmptyText(values.instance, 'instance')
        const action = `codex.session.${kind.slice('codex-'.length)}`
        const message = isSend ? nonEmptyText(values.message ?? extra.message, 'message') : undefined
        return forward({
          action: 'adapter.call',
          adapterId: 'codex',
          command: { action, id, ...(message !== undefined ? { message } : {}) },
        })
      }
      if (values.instance !== undefined && values.instance !== 'pi') {
        throw new Error('pi chat commands do not accept a custom --instance other than pi')
      }
      const action = `chat.${kind.slice('pi-'.length)}`
      const message = isSend ? nonEmptyText(values.message ?? extra.message, 'message') : undefined
      return forward({
        action: 'adapter.call',
        adapterId: 'pi',
        command: { action, providerId: 'pi', ...(message !== undefined ? { message } : {}) },
      })
    },
  },
  {
    id: 'work-sessions-read',
    path: ['agents', 'work-sessions', 'read'],
    effect: 'read',
    summary: 'List reported work sessions for an authorized project',
    options: [
      { name: 'input', type: 'string', description: 'Optional JSON {projectId} (also supports --input-file)' },
    ],
    output: { kind: 'table', path: 'sessions', columns: ['associationId', 'projectId', 'subject', 'native.sessionId', 'native.cwd'] },
    result: 'Reported work sessions list {contractVersion, subject, sessions}.',
    schema: { type: 'object', properties: { contractVersion: { type: 'integer' }, subject: { type: 'string' }, sessions: { type: 'array', items: { type: 'object' } } }, required: ['sessions'] },
    example: { input: '{"projectId":"project-1"}' },
    execute: (values, forward) => {
      const extra = values.input !== undefined ? parseJsonObject(values.input, 'input') : {}
      rejectKeys(extra, ['action'], 'input')
      return forward({ action: 'work.session.list', ...extra })
    },
  },
  {
    id: 'work-sessions-write',
    path: ['agents', 'work-sessions', 'write'],
    effect: 'write',
    summary: 'Resume a reported work session or clean up legacy work-launch Hooks',
    options: [
      { name: 'kind', type: 'string', required: true, enum: ['cleanup', 'resume'], description: declaredKindDescription(workSessionsWriteActions) },
      { name: 'input', type: 'string', required: true, description: 'JSON {projectId, associationId?, requestId?} (also supports --input-file)' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Work session resume receipt or legacy Hook cleanup confirmation.',
    schema: { type: 'object' },
    example: { kind: 'cleanup', input: '{"projectId":"project-1"}', 'operation-id': 'ws-cleanup-1' },
    actions: workSessionsWriteActions,
    execute: (values, forward) => {
      const kind = String(values.kind)
      const extra = parseJsonObject(values.input, 'input')
      rejectKeys(extra, ['action'], 'input')
      if (kind === 'resume') {
        const requestId = extra.requestId !== undefined ? extra.requestId : values['operation-id']
        return forward({ action: 'work.session.resume', ...extra, requestId })
      }
      return forward({ action: 'work.session.cleanup', ...extra })
    },
  },
  {
    id: 'terminal-launch',
    path: ['agents', 'terminal', 'launch'],
    effect: 'write',
    summary: 'Launch an attached Agent instance in a local terminal or desktop application',
    options: [
      { name: 'adapter', type: 'string', required: true, description: 'Adapter ID (e.g. chrys, codex, opencode, pi, dsh)' },
      { name: 'instance', type: 'string', required: true, description: 'Attached Agent instance ID' },
      { name: 'directory', type: 'string', resolvePath: 'cwd', description: 'Optional working directory for terminal launch' },
      { name: 'terminal', type: 'string', description: 'Optional terminal application ID from agents terminals' },
      operationIdOption,
    ],
    output: { kind: 'record' },
    result: 'Local terminal launch receipt or desktop app launch message.',
    schema: { type: 'object' },
    example: { adapter: 'chrys', instance: '/opt/icode/bin/icode', directory: '/work/project', 'operation-id': 'term-launch-1' },
    execute: (values, forward) => forward({
      action: 'terminal.launch',
      adapterId: nonEmptyText(values.adapter, 'adapter'),
      instanceId: nonEmptyText(values.instance, 'instance'),
      ...(values.directory !== undefined ? { cwd: nonEmptyText(values.directory, 'directory') } : {}),
      ...(values.terminal !== undefined ? { terminal: nonEmptyText(values.terminal, 'terminal') } : {}),
    }),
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

const prefix = 'agent-management-cli.'
export const ownerCliContributions: PluginCliContribution[] = routes.map(route => ({
  id: `${route.effect}-${route.id}`,
  action: `${prefix}${route.id}`,
  effect: route.effect,
  ...(route.requiresRevision ? { requiresRevision: true } : {}),
  inputContract: `agent-management.${route.id}.cli.input.v1`,
  outputContract: `agent-management.${route.id}.cli.result.v1`,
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
      'invalid-input': 'Invalid CLI parameters or payload.',
      'permission-denied': 'The existing owner denied access or caller authority changed.',
      'not-found': 'The selected adapter, instance, operation or document does not exist.',
      'revision-conflict': 'The configuration revision, binding or installation state changed; read again.',
      'unsupported': 'The adapter or unverified CLI version is read-only or does not support this operation.',
      'result-unknown': 'The owner did not return a confirmed result; do not interpret this as an empty result.',
    },
    ...(route.actions ? { actions: route.actions } : {}),
  },
}))

export function isOwnerCli(input: unknown): input is { action: string; values: unknown } {
  return !!input && typeof input === 'object' && 'action' in input && typeof input.action === 'string' && input.action.startsWith(prefix)
}

export function classifyAgentManagementError(error: unknown, defaultCode?: 'invalid-input'): PluginCliResult {
  const message = (error instanceof Error ? error.message : String(error)) || 'Agent management request failed'
  const status = (error as { status?: unknown } | null)?.status
  if (defaultCode === 'invalid-input') return { status: 'rejected', error: { code: 'invalid-input', message } }
  if (status === 401 || status === 403) return { status: 'rejected', error: { code: 'permission-denied', message } }
  if (status === 400 || status === 422) return { status: 'rejected', error: { code: 'invalid-input', message } }
  if (status === 404) return { status: 'rejected', error: { code: 'not-found', message } }
  if (status === 409) return { status: 'rejected', error: { code: 'revision-conflict', message } }
  if (status === 501) return { status: 'rejected', error: { code: 'unsupported', message } }

  if (error instanceof Error && error.name === 'ConfigurationRevisionConflict') {
    return { status: 'rejected', error: { code: 'revision-conflict', message } }
  }
  if (/requires its|business owner is required|authority changed|authorization changed|service binding changed|not authorized|permission|cannot be uninstalled|ownership|owner entry|coordinated by this client/i.test(message)) {
    return { status: 'rejected', error: { code: 'permission-denied', message } }
  }
  if (/read-only|not supported|unsupported|not declared|does not own this operation|does not expose|requires macOS|requires verified version|不支持|已移除/i.test(message)) {
    return { status: 'rejected', error: { code: 'unsupported', message } }
  }
  if (/revision conflict|changed before|changed during|changed;|binding changed|instance changed|target or version changed|installation changed|invocation changed|already has a different confirmation|already at or above|still active|only the current pending operation|background maintenance is active|observed version does not match|Resolve the original|Resolve iCode discovery|Select one available iCode instance|not ready for a Teams session|已变化|请重新读取|请重新检查|请重新核对|请重新查找|接入回读与请求目标不一致|conflict/i.test(message)) {
    return { status: 'rejected', error: { code: 'revision-conflict', message } }
  }
  if (/not found|no longer managed|no longer discovered|not registered|was not discovered|No iCode installation|No stable iCode release|no active|is not active|no recorded|does not exist|不存在|已从 Teams 移除|is no longer in the native inventory/i.test(message)) {
    return { status: 'rejected', error: { code: 'not-found', message } }
  }
  if (error instanceof SyntaxError
    || /Invalid |Unknown native session|Message is empty|Working directory is required|Exact association and resume request are required|is required|must be|missing|unknown iCode path|exceeds the supported size|invalid agent management|invalid iCode|invalid working directory|invalid terminal|data deletion choice is required|Specify |无效|必须是/i.test(message)) {
    return { status: 'rejected', error: { code: 'invalid-input', message } }
  }
  return { status: 'unknown', error: { code: 'result-unknown', message } }
}

export async function executeOwnerCli(
  input: { action: string; values: unknown },
  forward: (command: Record<string, unknown>) => Promise<unknown>,
  operationCache?: CliOperationCache,
): Promise<PluginCliResult> {
  if (input.action === `${prefix}icode-write` && input.values && typeof input.values === 'object' && 'kind' in input.values && input.values.kind === 'confirm-operation')
    return { status: 'rejected', error: { code: 'invalid-input', message: '人工确认安装结果已停用，请升级或刷新客户端，使用检查安装状态或恢复安装。' } }
  let route: CliRoute
  let values: CliValues
  let operationId: string | undefined
  try {
    if (Object.keys(input).sort().join(',') !== 'action,values') throw new Error('Invalid CLI envelope')
    const found = routes.find(item => `${prefix}${item.id}` === input.action)
    if (!found) throw new Error('Unknown CLI command')
    route = found
    const contribution = ownerCliContributions.find(item => item.action === input.action)!
    values = checkedCliValues(contribution.definition, input.values)
    if (route.effect === 'write') operationId = nonEmptyText(values['operation-id'], 'operation-id')
  } catch (error) {
    return classifyAgentManagementError(error, 'invalid-input')
  }
  const runExecute = async (): Promise<PluginCliResult> => {
    try {
      return { status: 'ok', value: await route.execute(values, forward) }
    } catch (error) {
      return classifyAgentManagementError(error)
    }
  }
  if (!operationId || !operationCache) return runExecute()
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
    const result = await runExecute()
    if (result.status === 'ok' && isCacheableCommittedAgentResult(result.value)) {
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

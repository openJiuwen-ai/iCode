// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginCliContribution, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import { checkedTaskSourceCommand, type TaskSourceCommand } from '../../contracts/task-sources.js'
const actions = ['attach','detach','get','list','current'] as const
const writes = new Set<string>(['task.source.attach','task.source.detach'])
const id = { type: 'string', maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]*$' }
const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
const ref = obj({ provider: { enum: ['github', 'codehub', 'gitcode'] }, instance: { type: 'string', minLength: 1, maxLength: 2048 }, repositoryId: { type: 'string', pattern: '^[1-9][0-9]*$' }, kind: { enum: ['issue', 'pull-request'] }, number: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } })
const link = { linkId: id }, detail = { type: 'string', minLength: 1, description: 'Nonblank UTF-8 text.' }
const fields = {
  attach: obj({ ...link, connectionId: id, sourceRef: ref, shareScope: { const: 'project-members' }, adoptedScope: { ...detail, description: 'Nonblank; at most 8192 UTF-8 bytes.' }, reason: { ...detail, description: 'Nonblank; at most 4096 UTF-8 bytes.' } }),
  detach: obj({ ...link, reason: { ...detail, description: 'Nonblank; at most 4096 UTF-8 bytes.' } }), get: obj(link), current: obj({ ...link, connectionId: id }),
  list: obj({ limit: { type: 'integer', minimum: 1, maximum: 100 }, cursor: { type: 'string', maxLength: 1024, pattern: '^[A-Za-z0-9_-]+$' } }, ['limit']),
}
const examples = { attach: { linkId: 'source-1', connectionId: 'connection-1', sourceRef: { provider: 'github', instance: 'https://api.github.com', repositoryId: '123', kind: 'issue', number: 1 }, shareScope: 'project-members', adoptedScope: 'Background', reason: 'Explicitly shared' }, detach: { linkId: 'source-1', reason: 'No longer relevant' }, get: { linkId: 'source-1' }, current: { linkId: 'source-1', connectionId: 'connection-1' }, list: { limit: 20 } }
const errors = { 'invalid-input': 'Input or sharing selection is invalid.', 'permission-denied': 'Current task membership or source access is required.', 'not-found': 'The fixed source or connection does not exist.', 'revision-conflict': 'The source, operation identity or current authorization changed.', unsupported: 'A required provider is unavailable.', 'result-unknown': 'Query the original operation before retrying its identical payload.' }
export const taskSourceCli: PluginCliContribution[] = actions.map(action => ({
  output: action === 'list' ? { kind: 'table', path: 'sources', columns: ['linkId', 'state', 'adoptedScope', 'requirementRevision', 'adoptedBy', 'adoptedAt'], metadata: ['hasMore', 'nextCursor'] } : { kind: 'record' },
  id: `task-source-${action}`, action: `task.source.${action}`, effect: writes.has(`task.source.${action}`) ? 'write' : 'read',
  inputContract: 'task.source.command.v1', outputContract: 'task.source.result.v1',
  documentation: { summary: `${action} a fixed Task source; current never replaces the adopted evidence`, inputSchema: obj({ scope: obj({ projectId: id, taskId: id }), input: fields[action] }),
    outputSchema: { type: 'object', required: ['status'], properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: { type: 'object', description: action === 'list' ? 'contractVersion, sources, hasMore and nextCursor; source summaries omit the full evidence text.' : action === 'get' ? 'contractVersion and source, including its fixed observation and evidence.' : action === 'current' ? 'contractVersion, linkId, adoptedDigest and current observation; it does not change the adopted source.' : 'contractVersion, operationId, state=committed, linkId, effect and changeSequence.' }, error: { type: 'object', description: 'code and message' } } },
    examples: [{ description: `${action} the selected source`, values: { input: JSON.stringify({ scope: { projectId: 'project-1', taskId: 'task-1' }, input: examples[action] }), ...(writes.has(`task.source.${action}`) ? { 'operation-id': 'source-op-1' } : {}) } }], errors },
  definition: { path: ['task','source',action], description: `${action} a fixed adopted source; current reads never replace adopted evidence`, options: [
    { name: 'input', type: 'string', required: true, description: 'JSON {scope:{projectId,taskId},input:{...}}; attach requires explicit shareScope:project-members, adoptedScope and reason' },
    ...(writes.has(`task.source.${action}`) ? [{ name: 'operation-id', type: 'string' as const, required: true, description: 'Stable operation identity; reuse only for the exact original request' }] : []),
  ] },
}))
export async function taskSourceCliCall(raw: unknown, forward: (command: TaskSourceCommand) => Promise<unknown>): Promise<PluginCliResult> {
  let command: TaskSourceCommand
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).sort().join(',') !== 'action,values') throw new Error('Invalid source CLI envelope')
    const {action,values} = raw as { action: string; values: Record<string, unknown> }, write = writes.has(action)
    if (!actions.some(item => action === `task.source.${item}`) || !values || typeof values !== 'object' || Array.isArray(values) || Object.keys(values).some(key => !['input', ...(write ? ['operation-id'] : [])].includes(key)) || typeof values.input !== 'string' || new TextEncoder().encode(values.input).length > 24576) throw new Error('Invalid source CLI values')
    const body: unknown = JSON.parse(values.input)
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['scope','input'].includes(key))) throw new Error('Invalid source CLI body')
    command = checkedTaskSourceCommand({ ...body, contractVersion: 1, action, ...(write ? {operationId: values['operation-id']} : {}) })
  } catch { return {status:'rejected',error:{code:'invalid-input',message:'Invalid Task source arguments.'}} }
  try { return {status:'ok',value:await forward(command)} }
  catch (error) {
    const status = (error as {status?:unknown}|null)?.status
    const codes: Record<number,'permission-denied'|'invalid-input'|'not-found'|'revision-conflict'|'unsupported'> = {400:'invalid-input',401:'permission-denied',403:'permission-denied',404:'not-found',409:'revision-conflict',422:'invalid-input',503:'unsupported'}
    return typeof status === 'number' && codes[status] ? {status:'rejected',error:{code:codes[status],message:error instanceof Error?error.message:'Task source request rejected.'}} : {status:'unknown',error:{code:'result-unknown',message:'Task source outcome is unknown; reconcile the original operation ID.'}}
  }
}

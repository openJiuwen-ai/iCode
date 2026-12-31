// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginCliContribution, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import { taskExtensionDocumentation } from './task-extension-cli-docs.js'

const actions = ['task.session.list', 'task.session.get', 'task.session.options', 'task.session.link', 'task.session.unlink', 'task.session.batch-link', 'task.session.fork.prepare', 'task.session.fork.load', 'task.session.fork.get', 'task.session.fork.open', 'task.context.initial.prepare', 'task.context.resume.prepare', 'task.context.load', 'task.context.get', 'task.context.reconcile', 'task.relation.add', 'task.relation.remove', 'task.relation.list'] as const
const reads = new Set(['task.session.list', 'task.session.get', 'task.session.options', 'task.session.fork.get', 'task.context.get', 'task.relation.list'])
export const taskExtensionCli: PluginCliContribution[] = actions.map(action => ({
  output: { kind: 'record' },
  id: action.replaceAll('.', '-'), action: `task-extension.cli.${action}`,
  definition: { path: action.split('.'), description: `Use ${action} with an explicit Task scope`, options: [{ name: 'input', type: 'string', required: true, description: 'Complete action JSON (supports --input-file <path|->; prefer --input-file on Windows PowerShell); retain requestId/operationId when reconciling an uncertain result' }, ...reads.has(action) ? [] : [{ name: 'operation-id', type: 'string' as const, required: true, description: 'Fixed requestId for context operations, or operationId for relationship mutations' }]] },
  effect: reads.has(action) ? 'read' : 'write', inputContract: 'task.extension.command.v1', outputContract: 'task.extension.result.v1',
  documentation: taskExtensionDocumentation(action, !reads.has(action)),
}))
export async function executeTaskExtensionCli(raw: unknown, call: (input: Record<string, unknown>) => Promise<unknown>): Promise<PluginCliResult> {
  const envelope = raw as { action?: unknown; values?: { input?: unknown; 'operation-id'?: unknown } }
  let command: Record<string, unknown>
  try {
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || Object.keys(envelope).sort().join(',') !== 'action,values' || !envelope.values || typeof envelope.values !== 'object' || Array.isArray(envelope.values)) {
      throw new Error('Invalid Task extension CLI envelope: expected { action, values }')
    }
    const unexpected = Object.keys(envelope.values).filter(key => !['input', 'operation-id'].includes(key))
    if (unexpected.length) {
      throw new Error(`Invalid Task extension CLI options: unexpected option(s) ${unexpected.join(', ')}. Allowed: input, operation-id`)
    }
    if (typeof envelope.values.input !== 'string' || !envelope.values.input.trim()) {
      throw new Error('Invalid Task extension CLI options: --input (or --input-file <path|->) is required')
    }
    if (Buffer.byteLength(envelope.values.input) > 60 * 1024) {
      throw new Error('Invalid Task extension CLI options: --input payload exceeds 60 KiB limit')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(envelope.values.input)
    } catch (syntaxError) {
      const detail = syntaxError instanceof Error ? syntaxError.message : 'malformed JSON'
      throw new Error(`Invalid Task extension command JSON: failed to parse --input (${detail}). On Windows PowerShell, avoid inline --input '{...}' quote mangling by passing --input-file <utf8-json-path>.`)
    }
    const expectedAction = typeof envelope.action === 'string' && envelope.action.startsWith('task-extension.cli.')
      ? envelope.action.slice('task-extension.cli.'.length)
      : undefined
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid Task extension command JSON: expected a JSON object${expectedAction ? ` with "action":"${expectedAction}"` : ''}`)
    }
    command = parsed as Record<string, unknown>
    if (!(actions as readonly unknown[]).includes(command.action) || envelope.action !== `task-extension.cli.${String(command.action)}`) {
      const got = command.action === undefined ? 'missing "action" field' : `got ${JSON.stringify(command.action)}`
      throw new Error(`Invalid Task extension action: expected "action":"${expectedAction ?? '<declared-action>'}" in --input JSON (${got})`)
    }
    if (!reads.has(String(command.action))) {
      const operationId = envelope.values['operation-id']
      if (typeof operationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(operationId)) {
        throw new Error('Task CLI writes require a valid --operation-id (alphanumeric start, up to 128 chars of A-Za-z0-9._:-)')
      }
      const field = String(command.action).startsWith('task.context.') || String(command.action).startsWith('task.session.fork.') ? 'requestId' : 'operationId'
      if (command[field] !== undefined && command[field] !== operationId) {
        throw new Error(`Task CLI operation identity mismatch: JSON "${field}" must match --operation-id or be omitted`)
      }
      command[field] = operationId
    } else if (envelope.values['operation-id'] !== undefined) {
      throw new Error(`Unexpected --operation-id on read command "${String(command.action)}"`)
    }
  } catch (error) {
    return { status: 'rejected', error: { code: 'invalid-input', message: error instanceof Error && error.message ? error.message : 'Invalid Task extension command JSON.' } }
  }
  try { return { status: 'ok', value: await call(command) } }
  catch (cause) {
    const status = (cause as { status?: number })?.status
    if (status && [400, 401, 403, 404, 409, 422].includes(status)) return { status: 'rejected', error: { code: status === 401 || status === 403 ? 'permission-denied' : status === 409 ? 'revision-conflict' : status === 404 ? 'not-found' : 'invalid-input', message: cause instanceof Error ? cause.message : 'Task command rejected.' } }
    return { status: 'unknown', error: { code: 'result-unknown', message: 'Check the original requestId/operationId before retrying this Task operation.' } }
  }
}

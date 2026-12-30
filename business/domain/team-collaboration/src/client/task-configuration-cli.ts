// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginCliContribution, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import { checkedTaskConfigurationCommand, checkedTaskConfigurationEffective } from '../../contracts/task-configuration.js'
import { configurationDocumentation } from './task-configuration-cli-docs.js'
import { checkedBusinessInvocationContext, isConfigurationInvocation, type BusinessInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'

const readActions = ['task.configuration.effective', 'task.configuration.application.get'] as const
const writeActions = ['task.configuration.project.adopt'] as const
export const taskConfigurationCli: PluginCliContribution[] = (['read', 'write'] as const).map(effect => ({
  output: effect === 'read' ? { kind: 'record', actions: {
    'task.configuration.effective': { kind: 'table', path: 'entries', columns: ['typeId', 'name', 'template.id', 'template.version'], metadata: ['projectId', 'teamId', 'model', 'defaultTemplateId', 'migrationRequired', 'legacyRevision', 'catalogDigest', 'permissions.manage'] },
  } } : { kind: 'record' },
  id: `task-configuration-${effect}`, action: `task-configuration.cli.${effect}`, effect,
  inputContract: 'team-collaboration.task-configuration.command.v1', outputContract: 'team-collaboration.task-configuration.result.v1',
  documentation: configurationDocumentation(effect),
  definition: { path: ['collaboration', 'configuration', effect], description: effect === 'read' ? 'Read project templates, defaults or archived application' : 'Explicitly adopt the reviewed project template directory', options: [
    { name: 'kind', type: 'string', required: true, description: `Declared action: ${(effect === 'read' ? readActions : writeActions).join(', ')}` },
    { name: 'input', type: 'string', required: true, description: 'JSON command fields excluding contractVersion, action and operationId; effective requires projectId; shared definitions use an empty scope; project applications require teamId and projectId.' },
    { name: 'context', type: 'string', description: 'ICODE_TEAMS_INVOCATION_CONTEXT from this native session; asserts the original business object and account/service binding. Task effective reads may omit projectId when bound.' },
    ...(effect === 'write' ? [{ name: 'operation-id', type: 'string' as const, required: true, description: 'Stable operation ID for retries' }] : []),
  ] },
}))

export type TaskConfigurationCliInput = { action: 'task-configuration.cli.read' | 'task-configuration.cli.write'; values: Record<string, unknown> }
export function isTaskConfigurationCli(input: unknown): input is TaskConfigurationCliInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const value = input as Record<string, unknown>
  return Object.keys(value).sort().join(',') === 'action,values' && (value.action === 'task-configuration.cli.read' || value.action === 'task-configuration.cli.write')
}

export function configurationCliCommand(input: TaskConfigurationCliInput): unknown {
  const write = input.action === 'task-configuration.cli.write', values = input.values
  const fields = write ? ['input', 'kind', 'operation-id'] : ['input', 'kind']
  if (values && Object.hasOwn(values, 'context')) fields.push('context')
  if (!values || typeof values !== 'object' || Array.isArray(values) || Object.keys(values).sort().join(',') !== fields.slice().sort().join(',') || typeof values.kind !== 'string' || !(write ? writeActions as readonly string[] : readActions as readonly string[]).includes(values.kind) || typeof values.input !== 'string' || new TextEncoder().encode(values.input).length > 60000 || write && typeof values['operation-id'] !== 'string') throw new Error('invalid configuration CLI arguments')
  const payload: unknown = JSON.parse(values.input)
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(key => ['action', 'contractVersion', 'operationId'].includes(key))) throw new Error('invalid configuration CLI payload')
  const context = values.context === undefined ? undefined : checkedBusinessInvocationContext(values.context)
  const selected = payload as Record<string, unknown>
  if (context && !isConfigurationInvocation(context)) {
    if (values.kind === 'task.configuration.effective') selected.projectId ??= context.scope.projectId
  }
  const command = { ...selected, contractVersion: 1, action: values.kind, ...(write ? { operationId: values['operation-id'] } : {}) }
  return values.kind === 'task.configuration.effective' ? checkedTaskConfigurationEffective(command) : checkedTaskConfigurationCommand(command)
}

export async function executeConfigurationCli(input: TaskConfigurationCliInput, forward: (command: unknown, context?: BusinessInvocationContext) => Promise<unknown>): Promise<PluginCliResult> {
  let command: unknown
  let context: BusinessInvocationContext | undefined
  try { command = configurationCliCommand(input); context = input.values.context === undefined ? undefined : checkedBusinessInvocationContext(input.values.context) } catch { return { status: 'rejected', error: { code: 'invalid-input', message: 'Invalid task configuration command or session binding.' } } }
  try { return { status: 'ok', value: await forward(command, context) } } catch (error) {
    const status = (error as { status?: unknown } | null)?.status
    const codes: Record<number, 'invalid-input' | 'permission-denied' | 'not-found' | 'revision-conflict' | 'unsupported'> = { 400: 'invalid-input', 401: 'permission-denied', 403: 'permission-denied', 404: 'not-found', 409: 'revision-conflict', 422: 'invalid-input', 503: 'unsupported' }
    if (typeof status === 'number' && codes[status]) return { status: 'rejected', error: { code: codes[status], message: error instanceof Error ? error.message : 'Configuration command rejected.' } }
    return { status: 'unknown', error: { code: 'result-unknown', message: 'Configuration outcome is unknown; retain the original operation ID and exact request.' } }
  }
}

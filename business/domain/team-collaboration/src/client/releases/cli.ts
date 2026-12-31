// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedWorkInvocationContext, checkWorkInvocationAuthority } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import { releaseCliDocumentation } from './cli-docs.js'
import { sessionReportOption } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-report'
import type { CliCommandDefinition, CliValues } from '@icode-teams/plugin-sdk/host'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { PluginCliContribution, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import type { ReleaseCommand } from '../../shared/releases/contract.js'
import { RELEASE_ACTIONS } from '../../shared/releases/contract.js'
import { checkedReleaseCommand, reject } from '../../shared/releases/validation.js'

interface BusinessCliRegistry { register(command: { definition: CliCommandDefinition; execute(values: CliValues): Promise<{ exitCode: number; value: unknown }> }): void }
const writes: ReadonlySet<string> = new Set(['release.create', 'release.plan', 'release.record', 'release.observe', 'release.evidence', 'release.confirm', 'release.issue', 'release.association.record', 'release.association.reconcile'])
export const releaseCliContributions: PluginCliContribution[] = RELEASE_ACTIONS.map<PluginCliContribution>(action => ({
  output: action === 'release.list' ? { kind: 'table', path: 'versions', columns: ['versionId', 'revision', 'plan.label', 'plan.goal', 'plan.ownerId', 'plan.targetAt'], metadata: ['total', 'offset', 'limit'] } : { kind: 'record' },
  id: `release-${action.slice('release.'.length).replaceAll('.', '-')}`,
  action: `release-cli.${action.slice('release.'.length)}`,
  effect: writes.has(action) ? 'write' : 'read', requiresRevision: writes.has(action),
  inputContract: 'team-collaboration.release.cli-input.v1', outputContract: 'team-collaboration.release.cli-result.v1',
  documentation: releaseCliDocumentation(action, writes.has(action)),
  definition: { path: ['teams', 'releases', ...action.slice('release.'.length).split('.')], description: `Version planning and release tracking: ${action}`,
    options: [...(['release.list', 'release.get'].includes(action) ? [{ name: 'context', type: 'string' as const, description: 'ICODE_TEAMS_INVOCATION_CONTEXT; supply original project and account/service binding' }] : []), ...(['release.plan', 'release.record', 'release.observe', 'release.evidence', 'release.issue', 'release.confirm'].includes(action) ? [sessionReportOption] : []), { name: 'input', type: 'string', required: true, description: 'Business JSON without action, identity or mutation receipt fields' },
      ...(writes.has(action) ? [{ name: 'operation-id', type: 'string' as const, required: true, description: 'Stable business operation identity' }, { name: 'expected-revision', type: 'integer' as const, required: true, description: action.startsWith('release.association.') ? 'Association revision; 0 for a new job' : 'Version revision; 0 for create' }] : [])] },
}))
function checkedReleaseCliValues(definition: CliCommandDefinition, input: unknown): CliValues {
  if (!input || typeof input !== 'object' || Array.isArray(input)) reject(400, 'invalid-input', 'expected release CLI values')
  const fields = definition.options ?? []
  for (const [name, value] of Object.entries(input)) {
    const field = fields.find(field => field.name === name)
    if (!field || typeof value !== (field.type === 'integer' ? 'number' : field.type) || typeof value === 'number' && !Number.isSafeInteger(value)) reject(400, 'invalid-input', 'undeclared or invalid release CLI value')
  }
  for (const field of fields) if (field.required && !Object.hasOwn(input, field.name)) reject(400, 'invalid-input', 'missing required release CLI value')
  return input as CliValues
}
function commandFromValues(action: string, definition: CliCommandDefinition, input: unknown): ReleaseCommand {
  let values: CliValues, parsed: unknown
  try { values = checkedReleaseCliValues(definition, input); parsed = JSON.parse(String(values.input)) }
  catch { return reject(400, 'invalid-input', 'invalid release CLI parameters or JSON') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || ['action', 'actor', 'userId', 'principal', 'operationId', 'expectedRevision'].some(key => Object.hasOwn(parsed as object, key))) reject(400, 'invalid-input', 'JSON input contains reserved routing, identity or receipt fields')
  let context: ReturnType<typeof checkedWorkInvocationContext> | undefined
  try { context = values.context === undefined ? undefined : checkedWorkInvocationContext(values.context) } catch { return reject(400, 'invalid-input', 'invalid bound release context') }
  return checkedReleaseCommand({ ...(context ? { projectId: context.scope.projectId } : {}), ...parsed, action, ...(writes.has(action) ? { operationId: values['operation-id'], expectedRevision: values['expected-revision'] } : {}) })
}
export function registerReleaseCommands(registry: BusinessCliRegistry, dispatch: (command: ReleaseCommand) => Promise<unknown>): void {
  for (const contribution of releaseCliContributions) registry.register({ definition: contribution.definition,
    async execute(values) { return { exitCode: 0, value: await dispatch(commandFromValues(contribution.action.replace('release-cli.', 'release.'), contribution.definition, values)) } },
  })
}
export const isReleaseCliCommand = (input: unknown): boolean => Boolean(input && typeof input === 'object' && typeof (input as { action?: unknown }).action === 'string' && (input as { action: string }).action.startsWith('release-cli.'))
export async function executeReleaseCli(input: unknown, callPlugin: CallClientPlugin, observe: (command: ReleaseCommand) => void = () => {}): Promise<PluginCliResult> {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['action', 'values'].includes(key))) reject(400, 'invalid-input', 'invalid release CLI envelope')
    const value = input as { action?: unknown; values?: unknown }
    const contribution = releaseCliContributions.find(command => command.action === value.action) ?? reject(400, 'invalid-input', 'unknown release CLI route')
    const command = commandFromValues(contribution.action.replace('release-cli.', 'release.'), contribution.definition, value.values)
    observe(command)
    const values = value.values as Record<string, unknown>
    const context = values.context === undefined ? undefined : checkedWorkInvocationContext(values.context)
    const expectedIdentity = context ? checkWorkInvocationAuthority(context, await callPlugin('account-access', { action: 'request-identity' })) : undefined
    return { status: 'ok', value: await callPlugin('account-access', { action: expectedIdentity ? 'invoke-bound' : 'invoke', ...(expectedIdentity ? { expectedIdentity } : {}), componentId: 'team-collaboration-server', input: command }) }
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status
    const detail = error instanceof Error && error.message.trim() ? error.message.trim() : undefined
    if (status === 401 || status === 403) return { status: 'rejected', error: { code: 'permission-denied', message: detail ?? 'Release action is not authorized for the current account and responsibility.' } }
    if (status === 400 || status === 422) return { status: 'rejected', error: { code: 'invalid-input', message: detail ?? 'Release action input or evidence is invalid.' } }
    if (status === 404) return { status: 'rejected', error: { code: 'not-found', message: detail ?? 'Release object or adopted reference was not found in this project.' } }
    if (status === 409) return { status: 'rejected', error: { code: 'revision-conflict', message: detail ?? 'Version revision, operation identity or confirmation basis conflicts; read the original version before retrying.' } }
    return { status: 'unknown', error: { code: 'result-unknown', message: detail ?? 'The authenticated release request result is unknown; query or repeat the identical operation identity before changing it.' } }
  }
}

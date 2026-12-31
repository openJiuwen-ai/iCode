// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { PluginCliContribution, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import { checkedTaskKernelCommand, checkedTaskReadTarget, isTaskWriteNotStarted, type TaskKernelCommand } from '../../contracts/task-kernel.js'
import { taskKernelDocumentation } from './task-kernel-cli-docs.js'
import { checkedWorkInvocationContext, resolveWorkScope, type WorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import type { TaskCliTransitionGuard } from './task-transition-guard.js'

import { taskReadActions as reads, taskWriteActions as writes } from '../shared/task-cli-actions.js'

export const taskKernelCliContributions: PluginCliContribution[] = (['read', 'write'] as const).map(effect => ({
  id: `unified-task-${effect}`,
  action: `unified-task.cli.${effect}`,
  effect,
  inputContract: 'team-collaboration.task.command.v1',
  outputContract: 'team-collaboration.task.result.v1',
  output: effect === 'read' ? { kind: 'record', actions: {
    'task.list': { kind: 'table', path: 'tasks', columns: ['taskId', 'title', 'status', 'primaryDomain', 'ownerId', 'revision', 'descriptionSummary', 'summary', 'personalWork'], metadata: ['hasMore', 'nextCursor'] },
    'node.list': { kind: 'table', path: 'nodes', columns: ['nodeId', 'title', 'ownerId', 'round.state', 'revision', 'descriptionSummary'], metadata: ['task.revision', 'hasMore', 'nextCursor'] },
    'task.parts.get': { kind: 'table', path: 'nodes', columns: ['nodeId', 'title', 'ownerId', 'round.state', 'revision'], metadata: ['task.revision', 'readSequence'] },
    'task.requests.list': { kind: 'table', path: 'items', columns: ['id', 'kind', 'nodeId', 'actorId', 'status', 'summary', 'summaryTruncated'], metadata: ['hasMore', 'nextCursor'] },
    'task.decisions.list': { kind: 'table', path: 'items', columns: ['id', 'kind', 'nodeId', 'actorId', 'active', 'summary', 'summaryTruncated'], metadata: ['hasMore', 'nextCursor'] },
    'content.list': { kind: 'table', path: 'content', columns: ['id', 'kind', 'nodeId', 'actorId', 'summary', 'summaryTruncated'], metadata: ['hasMore', 'nextCursor'] },
  } } : { kind: 'record' },
  documentation: taskKernelDocumentation(effect, effect === 'read' ? reads : writes),
  definition: {
    path: ['collaboration', 'task', effect],
    description: effect === 'read' ? 'Read an authorized task projection or bounded change page' : 'Submit a task command with its original operation ID',
    options: [
      { name: 'kind', type: 'string', required: true, description: `Declared action: ${[...(effect === 'read' ? reads : writes)].join(', ')}` },
      { name: 'input', type: 'string', description: 'JSON {scope?,input?,expected?}; scope may come from --context or --project/--task/--node. Supports --input-file <path|-> (prefer --input-file on Windows PowerShell). Omit action, contractVersion and operationId. Creation adopts the effective template; append/result/request IDs may be omitted and are stable for the original operation ID. Flow/requirements changes require every expectedNodes basis and the complete flow.' },
      { name: 'context', type: 'string', description: 'Exact ICODE_TEAMS_INVOCATION_CONTEXT; supplies scope and constrains the current account/service. Never grants permission.' },
      { name: 'project', type: 'string', description: 'Explicit target project ID; overrides the launch focus (or provides standalone project scope with optional --task/--node).' },
      { name: 'task', type: 'string', description: 'Explicit target task ID; overrides the launch focus. A different task requires its own target node for node actions.' },
      { name: 'node', type: 'string', description: 'Explicit node ID; overrides the launch node focus and must belong to the selected task.' },
      ...(effect === 'read' ? [
        { name: 'query', type: 'string' as const, description: 'task.list/node.list only: business keywords; do not repeat input.query in --input' },
        { name: 'limit', type: 'integer' as const, description: 'task.list/node.list only: page size 1–200; do not repeat input.limit in --input' },
        { name: 'cursor', type: 'string' as const, description: 'task.list/node.list only: unchanged nextCursor from the same query; do not repeat input.cursor in --input' },
        { name: 'query-target', type: 'string' as const, description: 'JSON {taskId,nodeId?} returned by authorized same-project discovery. Read target override of launch focus; preserves the original session, cwd, account and service. Requires --context; cannot combine with --task/--node or any explicit JSON scope.' }] : []),
      ...(effect === 'write' ? [
        { name: 'operation-id', type: 'string' as const, required: true, description: 'Stable operation ID for safe retries and outcome lookup' },
        { name: 'confirm-transition', type: 'boolean' as const, description: 'Explicitly confirm cross-node state transitions (starting/completing another node after a node completion, or closing a task right after reopening) when authorized by the user' },
      ] : []),
    ],
  },
}))

export type TaskKernelCliInput = { action: 'unified-task.cli.read' | 'unified-task.cli.write'; values: Record<string, unknown> }
export function isTaskKernelCli(input: unknown): input is TaskKernelCliInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const value = input as Record<string, unknown>
  return Object.keys(value).sort().join(',') === 'action,values' && (value.action === 'unified-task.cli.read' || value.action === 'unified-task.cli.write')
}
const taskNoInputActions = new Set(['task.view.get', 'task.summary.get', 'task.context.get', 'task.template.get', 'node.context.get'])
const taskOptionalInputReads = new Set(['node.get', 'task.flow.get', 'task.requirements.get'])
const taskProjectScopeActions = new Set(['task.list', 'operation.get'])
const taskNodeScopeActions = new Set(['node.get', 'node.context.get', 'node.assign', 'node.start', 'node.reopen', 'node.complete', 'node.applicability.decide', 'progress.append', 'result.submit', 'node.action.request', 'node.action.decide'])
const taskNodeExpectedActions = new Set(['node.assign', 'node.start', 'node.reopen', 'node.complete', 'node.applicability.decide', 'node.action.request', 'node.action.decide'])
const taskExpectedActions = new Set(['task.attributes.update', 'task.owner.transfer', 'task.nodes.assign', 'task.cancel', 'task.reopen', 'task.action.request', 'task.action.decide', 'task.requirements.apply', 'task.requirements.propose', 'task.flow.apply', 'task.flow.propose', 'task.change.decide', 'task.type.change', 'task.type.propose'])
const taskInputShapes: Record<string, { required: readonly string[]; optional?: readonly string[] }> = {
  'task.list': { required: ['limit'], optional: ['cursor', 'purpose', 'templateId', 'query', 'status', 'ownerId', 'participantId', 'includePersonalWork', 'domainKeys'] },
  'node.list': { required: ['limit'], optional: ['cursor', 'query', 'ownerId', 'state'] },
  'task.requests.list': { required: ['limit'], optional: ['cursor', 'query', 'actorId', 'nodeId', 'createdFrom', 'createdBefore', 'order', 'kind', 'status'] },
  'task.decisions.list': { required: ['limit'], optional: ['cursor', 'query', 'actorId', 'nodeId', 'createdFrom', 'createdBefore', 'order', 'kind', 'active'] },
  'task.request.get': { required: ['requestId'] },
  'task.decision.get': { required: ['decisionId'] },
  'operation.get': { required: ['operationId'] },
  'task.flow.get': { required: [], optional: ['revision'] },
  'task.requirements.get': { required: [], optional: ['revision'] },
  'task.type.preview': { required: ['typeKey'] },
  'task.type.change': { required: ['typeKey', 'reason'], optional: ['configuration', 'defaultTemplate'] },
  'task.type.propose': { required: ['typeKey', 'reason', 'proposalId'], optional: ['configuration', 'defaultTemplate'] },
  'node.get': { required: [], optional: ['roundId'] },
  'task.parts.get': { required: ['nodeIds'] },
  'task.changes.list': { required: ['cursor', 'limit'] },
  'content.list': { required: ['kind', 'limit'], optional: ['cursor', 'query', 'actorId', 'nodeId', 'createdFrom', 'createdBefore', 'order'] },
  'content.get': { required: ['kind', 'id'], optional: ['version'] },
  'task.create': { required: ['title', 'goal', 'completionCriteria'], optional: ['scope', 'purpose', 'typeKey', 'templateId', 'templateRef', 'trialBasis', 'flow', 'nodeId', 'nodeTitle', 'ownerId', 'priority', 'deliveryDate', 'labels', 'primaryDomain', 'relatedDomains'] },
  'task.attributes.update': { required: [], optional: ['priority', 'deliveryDate', 'labels', 'primaryDomain', 'relatedDomains'] },
  'task.owner.transfer': { required: ['ownerId', 'reason'] },
  'task.nodes.assign': { required: ['ownerId', 'reason', 'expectedNodes'] },
  'node.assign': { required: ['ownerId', 'reason'] },
  'node.start': { required: [] },
  'node.reopen': { required: ['reason'] },
  'node.complete': { required: ['resultRefs', 'reason'], optional: ['taskGoalAchieved', 'analysisConfirmation'] },
  'node.applicability.decide': { required: ['decisionId', 'verdict', 'reason', 'prerequisites', 'assessments'], optional: ['taskGoalAchieved'] },
  'progress.append': { required: ['entryId', 'roundId', 'text', 'requirementRevision', 'flowRevision'] },
  'result.submit': { required: ['resultId', 'roundId', 'text', 'requirementRevision', 'flowRevision'] },
  'node.action.request': { required: ['requestId', 'kind', 'reason'], optional: ['resultRefs', 'taskGoalAchieved', 'analysisConfirmation'] },
  'node.action.decide': { required: ['requestId', 'decision', 'reason'], optional: ['taskGoalAchieved', 'analysisConfirmation'] },
  'task.cancel': { required: ['reason'] },
  'task.reopen': { required: ['reason', 'nodeIds'] },
  'task.action.request': { required: ['requestId', 'kind', 'reason'], optional: ['nodeIds'] },
  'task.action.decide': { required: ['requestId', 'decision', 'reason'] },
  'task.requirements.apply': { required: ['goal', 'completionCriteria', 'reason', 'expectedNodes'], optional: ['scope', 'impacts'] },
  'task.requirements.propose': { required: ['goal', 'completionCriteria', 'reason', 'expectedNodes', 'proposalId'], optional: ['scope', 'impacts'] },
  'task.flow.apply': { required: ['nodes', 'edges', 'reason', 'expectedNodes'], optional: ['taskGoalAchieved'] },
  'task.flow.propose': { required: ['nodes', 'edges', 'reason', 'expectedNodes', 'proposalId'] },
  'task.change.decide': { required: ['proposalId', 'decision', 'reason'], optional: ['taskGoalAchieved'] },
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const isValidId = (value: unknown): boolean => typeof value === 'string' && value.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)

function diagnoseTaskKernelCommand(candidate: Record<string, unknown>, write: boolean): string {
  const action = String(candidate.action ?? '')
  if (write && !isValidId(candidate.operationId)) {
    return `invalid task command (${action}): --operation-id must start with an alphanumeric character and contain only A-Za-z0-9._:- (max 128 chars)`
  }
  const requiredScope = taskProjectScopeActions.has(action)
    ? ['projectId']
    : taskNodeScopeActions.has(action)
      ? ['projectId', 'taskId', 'nodeId']
      : ['projectId', 'taskId']
  if (!isRecord(candidate.scope)) {
    return `invalid task command (${action}): missing scope object { ${requiredScope.join(', ')} }. Provide "scope" in --input JSON (standalone mode) or run within a bound session.`
  }
  const missingScope = requiredScope.filter(key => !Object.hasOwn(candidate.scope as Record<string, unknown>, key))
  if (missingScope.length) {
    const hint = missingScope.includes('nodeId')
      ? ' (pass --node <nodeId> or scope.nodeId from task.context.get / node.list)'
      : missingScope.includes('taskId')
        ? ' (pass --task <taskId> or scope.taskId)'
        : ''
    return `invalid task command (${action}): missing required scope field(s): ${missingScope.join(', ')}${hint}`
  }
  const extraScope = Object.keys(candidate.scope).filter(key => !requiredScope.includes(key))
  if (extraScope.length) {
    return `invalid task command (${action}): unexpected scope field(s): ${extraScope.join(', ')}. Expected only: ${requiredScope.join(', ')}`
  }
  const badScope = requiredScope.filter(key => !isValidId((candidate.scope as Record<string, unknown>)[key]))
  if (badScope.length) {
    return `invalid task command (${action}): invalid identifier in scope.${badScope.join(', scope.')}`
  }
  const needsNodeExpected = taskNodeExpectedActions.has(action)
  const needsTaskExpected = taskExpectedActions.has(action)
  if (needsNodeExpected || needsTaskExpected) {
    const requiredExpected = needsNodeExpected ? ['taskRevision', 'nodeRevision', 'roundId'] : ['taskRevision']
    if (!isRecord(candidate.expected)) {
      return `invalid task command (${action}): missing required "expected" object { ${requiredExpected.join(', ')} }`
    }
    const missingExpected = requiredExpected.filter(key => !Object.hasOwn(candidate.expected as Record<string, unknown>, key))
    if (missingExpected.length) {
      return `invalid task command (${action}): missing required expected field(s): ${missingExpected.join(', ')}`
    }
    const extraExpected = Object.keys(candidate.expected).filter(key => !requiredExpected.includes(key))
    if (extraExpected.length) {
      return `invalid task command (${action}): unexpected expected field(s): ${extraExpected.join(', ')}`
    }
    const exp = candidate.expected
    if (!Number.isSafeInteger(exp.taskRevision) || (exp.taskRevision as number) < 1) {
      return `invalid task command (${action}): invalid field expected.taskRevision (positive integer required)`
    }
    if (needsNodeExpected) {
      if (!Number.isSafeInteger(exp.nodeRevision) || (exp.nodeRevision as number) < 1) {
        return `invalid task command (${action}): invalid field expected.nodeRevision (positive integer required)`
      }
      if (!isValidId(exp.roundId)) {
        return `invalid task command (${action}): invalid field expected.roundId`
      }
    }
  } else if (Object.hasOwn(candidate, 'expected') && candidate.expected !== undefined) {
    return `invalid task command (${action}): "expected" is not allowed for this action`
  }
  if (taskNoInputActions.has(action)) {
    if (Object.hasOwn(candidate, 'input') && candidate.input !== undefined) {
      const extraKeys = isRecord(candidate.input) ? Object.keys(candidate.input) : []
      return extraKeys.length
        ? `invalid task command (${action}): unexpected input field(s): ${extraKeys.join(', ')} ("input" takes no fields for this read action)`
        : `invalid task command (${action}): "input" is not allowed for this read action (omit "input" or pass {})`
    }
  } else {
    const spec = taskInputShapes[action]
    if (!isRecord(candidate.input)) {
      const hint = spec?.required.length ? ` with required field(s): ${spec.required.join(', ')}` : ''
      return `invalid task command (${action}): missing required "input" object${hint}`
    }
    if (spec) {
      const missing = spec.required.filter(key => !Object.hasOwn(candidate.input as Record<string, unknown>, key))
      if (missing.length) {
        return `invalid task command (${action}): missing required input field(s): ${missing.join(', ')}`
      }
      const allowed = new Set([...spec.required, ...(spec.optional ?? [])])
      const extra = Object.keys(candidate.input).filter(key => !allowed.has(key))
      if (extra.length) {
        return `invalid task command (${action}): unexpected input field(s): ${extra.join(', ')}. Allowed: ${[...allowed].join(', ')}`
      }
    }
    const payload = candidate.input
    const badFields: string[] = []
    if (Object.hasOwn(payload, 'limit') && (!Number.isSafeInteger(payload.limit) || (payload.limit as number) < 1 || (payload.limit as number) > 200)) badFields.push('input.limit')
    if (Object.hasOwn(payload, 'cursor') && (typeof payload.cursor !== 'string' || !payload.cursor || payload.cursor.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(payload.cursor))) badFields.push('input.cursor')
    if (Object.hasOwn(payload, 'query') && (typeof payload.query !== 'string' || !payload.query.trim() || payload.query.length > 240 || payload.query.includes('\0'))) badFields.push('input.query')
    if (action === 'task.list') {
      if (Object.hasOwn(payload, 'status') && !['not-started', 'in-progress', 'completed', 'cancelled'].includes(String(payload.status))) badFields.push('input.status')
      if (Object.hasOwn(payload, 'purpose') && !['ordinary', 'template-trial'].includes(String(payload.purpose))) badFields.push('input.purpose')
      if (Object.hasOwn(payload, 'templateId') && (typeof payload.templateId !== 'string' || !payload.templateId.trim() || payload.purpose !== 'template-trial')) badFields.push('input.templateId')
      if (Object.hasOwn(payload, 'includePersonalWork') && (payload.includePersonalWork !== true || Number(payload.limit) > 20 || payload.participantId === undefined)) badFields.push('input.includePersonalWork')
    }
    if (action === 'node.list' && Object.hasOwn(payload, 'state') && !['pending', 'in-progress', 'recheck', 'completed', 'not-applicable'].includes(String(payload.state))) badFields.push('input.state')
    for (const idField of ['entryId', 'resultId', 'requestId', 'decisionId', 'proposalId', 'roundId', 'operationId', 'typeKey', 'participantId', 'actorId', 'nodeId'] as const) {
      if (Object.hasOwn(payload, idField) && !isValidId(payload[idField])) badFields.push(`input.${idField}`)
    }
    if (Object.hasOwn(payload, 'ownerId') && payload.ownerId !== null && !isValidId(payload.ownerId)) badFields.push('input.ownerId')
    if (Object.hasOwn(payload, 'primaryDomain') && payload.primaryDomain !== null && !isValidId(payload.primaryDomain)) badFields.push('input.primaryDomain')
    if (Object.hasOwn(payload, 'relatedDomains') && (!Array.isArray(payload.relatedDomains) || payload.relatedDomains.length > 16 || new Set(payload.relatedDomains).size !== payload.relatedDomains.length || payload.relatedDomains.some(item => !isValidId(item)))) badFields.push('input.relatedDomains')
    if (Object.hasOwn(payload, 'domainKeys') && (!Array.isArray(payload.domainKeys) || !payload.domainKeys.length || payload.domainKeys.length > 32 || new Set(payload.domainKeys).size !== payload.domainKeys.length || payload.domainKeys.some(item => !isValidId(item)))) badFields.push('input.domainKeys')
    if (Object.hasOwn(payload, 'priority') && payload.priority !== null && !['p0', 'p1', 'p2', 'p3'].includes(String(payload.priority))) badFields.push('input.priority')
    if (Object.hasOwn(payload, 'deliveryDate') && payload.deliveryDate !== null && (typeof payload.deliveryDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(payload.deliveryDate))) badFields.push('input.deliveryDate')
    if (Object.hasOwn(payload, 'labels') && (!Array.isArray(payload.labels) || payload.labels.length > 20 || payload.labels.some(item => typeof item !== 'string' || !item.trim() || item !== item.trim() || item.length > 40))) badFields.push('input.labels')
    for (const revField of ['requirementRevision', 'flowRevision', 'revision'] as const) {
      if (Object.hasOwn(payload, revField) && (!Number.isSafeInteger(payload[revField]) || (payload[revField] as number) < 1)) badFields.push(`input.${revField}`)
    }
    for (const textField of ['title', 'goal', 'completionCriteria', 'text', 'reason'] as const) {
      if (Object.hasOwn(payload, textField) && (typeof payload[textField] !== 'string' || !payload[textField].trim() || payload[textField].includes('\0'))) badFields.push(`input.${textField}`)
    }
    if (Object.hasOwn(payload, 'resultRefs') && (!Array.isArray(payload.resultRefs) || !payload.resultRefs.length)) badFields.push('input.resultRefs')
    if (Object.hasOwn(payload, 'nodeIds') && (!Array.isArray(payload.nodeIds) || !payload.nodeIds.length)) badFields.push('input.nodeIds')
    if (Object.hasOwn(payload, 'expectedNodes') && (!Array.isArray(payload.expectedNodes) || !payload.expectedNodes.length)) badFields.push('input.expectedNodes')
    if (Object.hasOwn(payload, 'defaultTemplate') && payload.configuration === undefined) badFields.push('input.configuration')
    if (badFields.length) {
      return `invalid task command (${action}): invalid value for field(s): ${badFields.join(', ')}. Run \`--kind ${action} --help --json\` for the exact field schema.`
    }
  }
  return `invalid task command (${action}): one or more field values failed contract validation. Run \`--kind ${action} --help --json\` for the exact field schema.`
}

export function taskKernelCliCommand(input: TaskKernelCliInput): TaskKernelCommand {
  const write = input.action === 'unified-task.cli.write'
  const fields = write ? ['kind', 'input', 'context', 'project', 'task', 'node', 'operation-id', 'confirm-transition'] : ['kind', 'input', 'context', 'project', 'task', 'node', 'query-target', 'query', 'limit', 'cursor']
  const values = input.values
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error('invalid task CLI arguments: values must be an object')
  }
  const unexpectedOptions = Object.keys(values).filter(key => !fields.includes(key))
  if (unexpectedOptions.length) {
    throw new Error(`invalid task CLI arguments: unexpected option(s): ${unexpectedOptions.join(', ')}. Allowed: ${fields.join(', ')}`)
  }
  if (values['confirm-transition'] !== undefined && typeof values['confirm-transition'] !== 'boolean') {
    throw new Error('invalid task CLI arguments: --confirm-transition must be a boolean')
  }
  if (typeof values.kind !== 'string' || !values.kind) {
    throw new Error('invalid task CLI arguments: --kind is required')
  }
  const admitted = write ? writes : reads
  if (!admitted.has(values.kind)) {
    const other = write ? reads : writes
    if (other.has(values.kind)) {
      throw new Error(`invalid task CLI arguments: kind "${values.kind}" is a ${write ? 'read' : 'write'} action; use "collaboration task ${write ? 'read' : 'write'}" instead`)
    }
    throw new Error(`invalid task CLI arguments: unknown ${write ? 'write' : 'read'} kind "${values.kind}"`)
  }
  if (values.input === undefined && values.context === undefined && values.project === undefined) {
    throw new Error('invalid task CLI arguments: specify --input (or --input-file <path|->) with scope, pass --project/--task/--node, or run within a bound session context')
  }
  if (values.input !== undefined && (typeof values.input !== 'string' || new TextEncoder().encode(values.input).length > 60 * 1024)) {
    throw new Error('invalid task CLI arguments: --input must be a UTF-8 JSON string under 60 KiB')
  }
  if (values.context !== undefined && typeof values.context !== 'string') {
    throw new Error('invalid task CLI arguments: --context must be a JSON string')
  }
  for (const key of ['project', 'task', 'node'] as const) {
    if (values[key] !== undefined && typeof values[key] !== 'string') {
      throw new Error(`invalid task CLI arguments: --${key} must be a string`)
    }
  }
  if (write && typeof values['operation-id'] !== 'string') {
    throw new Error('invalid task CLI arguments: --operation-id is required for write actions')
  }
  let body: unknown = {}
  if (values.input !== undefined) {
    try {
      body = JSON.parse(values.input as string)
    } catch (syntaxError) {
      const detail = syntaxError instanceof Error ? syntaxError.message : 'malformed JSON'
      throw new Error(`invalid task CLI input: failed to parse --input JSON (${detail}). On Windows PowerShell, avoid inline --input '{...}' quote mangling by passing --input-file <utf8-json-path>.`)
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('invalid task CLI input: --input JSON must be an object { scope?, input?, expected? }')
  }
  const unexpectedBodyKeys = Object.keys(body).filter(key => !['scope', 'input', 'expected'].includes(key))
  if (unexpectedBodyKeys.length) {
    const reserved = unexpectedBodyKeys.some(key => ['action', 'contractVersion', 'operationId'].includes(key))
    throw new Error(
      reserved
        ? `invalid task CLI input: unexpected top-level field(s): ${unexpectedBodyKeys.join(', ')}. Omit action/contractVersion/operationId from --input JSON (pass --kind and --operation-id as CLI flags); allowed top-level keys are scope, input, expected.`
        : `invalid task CLI input: unexpected top-level field(s): ${unexpectedBodyKeys.join(', ')}. Allowed top-level keys are scope, input, expected (wrap action fields inside {"input":{...}}).`,
    )
  }
  const envelope = body as { scope?: Record<string, unknown>; input?: Record<string, unknown> }
  const flatFields = ['query', 'limit', 'cursor'].filter(key => Object.hasOwn(values, key))
  if (flatFields.length) {
    if (write || !['task.list', 'node.list'].includes(values.kind)) throw new Error('--query, --limit and --cursor apply only to task.list or node.list')
    if (envelope.input !== undefined && !isRecord(envelope.input)) throw new Error('Task list input must be an object')
    for (const field of flatFields) {
      if (envelope.input && Object.hasOwn(envelope.input, field)) throw new Error(`Specify ${field} either as an option or in --input.input`)
      envelope.input = { ...envelope.input, [field]: values[field] }
    }
  }
  let target: ReturnType<typeof checkedTaskReadTarget> | undefined
  if (values['query-target'] !== undefined) {
    if (typeof values['query-target'] !== 'string' || values['query-target'].length > 512) {
      throw new Error('Invalid read target: --query-target must be a JSON string under 512 chars')
    }
    let parsedTarget: unknown
    try {
      parsedTarget = JSON.parse(values['query-target'])
    } catch (syntaxError) {
      const detail = syntaxError instanceof Error ? syntaxError.message : 'malformed JSON'
      throw new Error(`Invalid read target: failed to parse --query-target JSON (${detail}). Expected {"taskId":"...","nodeId"?: "..."}.`)
    }
    target = checkedTaskReadTarget(parsedTarget)
  }
  if (target && (values.context === undefined || values.project !== undefined || values.task !== undefined || values.node !== undefined || envelope.scope !== undefined)) throw new Error('Read target requires one original context and no other explicit scope')
  for (const [option,key] of [['project','projectId'],['task','taskId'],['node','nodeId']]) {
    if(values[option]===undefined)continue
    if(envelope.scope!==undefined&&(!envelope.scope||typeof envelope.scope!=='object'||Array.isArray(envelope.scope)||envelope.scope[key]!==undefined&&envelope.scope[key]!==values[option]))throw new Error('Task target conflicts with its explicit scope')
    envelope.scope={...envelope.scope,[key]:values[option]}
  }
  if (values.context !== undefined) {
    const context = checkedWorkInvocationContext(values.context)
    if (context.componentId !== 'team-collaboration') throw new Error('Task CLI requires its collaboration work context')
    const projectOnly = ['task.list', 'task.create', 'operation.get'].includes(values.kind)
    const nodeAction = ['node.get', 'node.context.get', 'node.assign', 'node.start', 'node.reopen', 'node.complete', 'node.applicability.decide', 'progress.append', 'result.submit', 'node.action.request', 'node.action.decide'].includes(values.kind)
    if (target && (projectOnly || target.nodeId !== undefined && !nodeAction || nodeAction && target.nodeId === undefined)) throw new Error('Read target must select the action task/node exactly')
    if (envelope.scope !== undefined && !isRecord(envelope.scope)) throw new Error('Invalid task scope')
    const focus = { projectId: context.scope.projectId, ...(!projectOnly && context.scope.taskId ? { taskId: context.scope.taskId } : {}), ...(nodeAction && context.scope.nodeId ? { nodeId: context.scope.nodeId } : {}) }
    envelope.scope = resolveWorkScope(focus, target ? {...target} : envelope.scope ?? {})
  }
  if (write && values.kind === 'task.create') {
    if (envelope.scope && typeof envelope.scope.projectId === 'string' && envelope.input) {
      const identity = (kind: string) => kind + '-' + createHash('sha256').update(JSON.stringify([envelope.scope!.projectId, values['operation-id'], kind])).digest('hex').slice(0, 32)
      if (envelope.scope.taskId === undefined) envelope.scope.taskId = identity('task')
    }
  }
  const identityField = ({ 'progress.append': 'entryId', 'result.submit': 'resultId', 'node.action.request': 'requestId', 'task.action.request': 'requestId' } as Record<string, string>)[values.kind]
  if (write && identityField && envelope.scope && envelope.input && envelope.input[identityField] === undefined) envelope.input[identityField] = identityField + '-' + createHash('sha256').update(JSON.stringify([envelope.scope.projectId, envelope.scope.taskId ?? null, envelope.scope.nodeId ?? null, values.kind, values['operation-id']])).digest('hex').slice(0, 32)
  if (!write && ['task.list', 'node.list'].includes(values.kind)) {
    if (envelope.input === undefined) {
      envelope.input = { limit: 20 }
    } else if (isRecord(envelope.input) && !Object.hasOwn(envelope.input, 'limit')) {
      envelope.input = { ...envelope.input, limit: 20 }
    }
  }
  if (!write && taskOptionalInputReads.has(values.kind) && envelope.input === undefined) {
    envelope.input = {}
  }
  if (!write && taskNoInputActions.has(values.kind) && isRecord(envelope.input) && Object.keys(envelope.input).length === 0) {
    delete envelope.input
  }
  if (!write && values.kind === 'task.list' && isRecord(envelope.input) && envelope.input.query === '') {
    delete envelope.input.query
  }
  const assembled = { contractVersion: 1, action: values.kind, ...body, ...(write ? { operationId: values['operation-id'] } : {}) }
  try {
    return checkedTaskKernelCommand(assembled)
  } catch {
    throw new Error(diagnoseTaskKernelCommand(assembled as Record<string, unknown>, write))
  }
}
export async function executeTaskKernelCli(
  input: TaskKernelCliInput,
  forward: (command: TaskKernelCommand, context?: WorkInvocationContext) => Promise<unknown>,
  options?: { guard?: TaskCliTransitionGuard; turnId?: string },
): Promise<PluginCliResult> {
  let command: TaskKernelCommand
  let context: WorkInvocationContext | undefined
  try { command = taskKernelCliCommand(input); if (input.values.context !== undefined) context = checkedWorkInvocationContext(input.values.context) }
  catch (error) { return { status: 'rejected', error: { code: 'invalid-input', message: error instanceof Error && error.message ? error.message : 'Invalid task command arguments.' } } }
  const guard = options?.guard
  const guardOptions = {
    confirmTransition: input.values['confirm-transition'] === true,
    turnId: options?.turnId,
    scopeKey: context ? `${context.authority.serviceBindingId}|${context.authority.subject}|${context.source.sessionId}` : undefined,
  }
  if (guard && input.action === 'unified-task.cli.write') {
    const blocked = guard.checkBeforeWrite(command, guardOptions)
    if (blocked) return { status: 'rejected', error: { code: 'invalid-input', message: blocked } }
  }
  try {
    const rawReceipt = await forward(command, context)
    const value = guard && input.action === 'unified-task.cli.write'
      ? guard.recordAndAdvise(command, rawReceipt, guardOptions)
      : rawReceipt
    return { status: 'ok', value }
  }
  catch (error) {
    if (isTaskWriteNotStarted(error)) {
      try {
        const receipt = await forward({contractVersion:1,action:'operation.get',scope:{projectId:command.scope.projectId},input:{operationId:'operationId' in command ? command.operationId : ''}},context)
        return {status:'ok',value:receipt}
      } catch (lookup) {
        if ((lookup as {status?:unknown})?.status===404) return { status: 'rejected', error: { code: 'unsupported', message: 'Task write capacity is temporarily unavailable; this request has not started and no operation receipt exists. Retry explicitly when ready.' } }
        return {status:'unknown',error:{code:'result-unknown',message:'Task admission was refused, but the original operation receipt could not be checked. Keep the operation ID and reconcile before retrying.'}}
      }
    }
    const status = (error as { status?: unknown } | null)?.status
    const codes: Record<number, 'invalid-input' | 'permission-denied' | 'not-found' | 'revision-conflict' | 'unsupported'> = { 400: 'invalid-input', 401: 'permission-denied', 403: 'permission-denied', 404: 'not-found', 409: 'revision-conflict', 422: 'invalid-input', 503: 'unsupported' }
    if (typeof status === 'number' && codes[status]) return { status: 'rejected', error: { code: codes[status], message: error instanceof Error ? error.message : 'Task command rejected.' } }
    return { status: 'unknown', error: { code: 'result-unknown', message: input.action === 'unified-task.cli.read' ? 'Task query did not complete; no result was established.' : 'Task outcome is unknown; check the original operation ID before retrying.' } }
  }
}

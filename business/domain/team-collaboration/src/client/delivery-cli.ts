// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { sessionReportOption } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-report'
import { constants } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { checkedClientRequestIdentity, type CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { PluginCliContribution, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import { checkedDeliveryArtifactReference, checkedDeliveryCommand, type DeliveryArtifactContentReference, type DeliveryCommand } from '../../contracts/commands.js'
import type { DeliveryArtifact, OperationReceipt, UploadedArtifact } from '../../contracts/contract.js'

type Parameter = { name: string; field: string; type: 'string' | 'integer'; json?: boolean; required?: boolean }
interface Route { action: string; path: string[]; scope: 'project' | 'task' | 'node'; write?: boolean; revision?: boolean; revisionField?: string; fields?: Parameter[] }
const json = (name: string, field: string, required = true): Parameter => ({ name, field, type: 'string', json: true, required })
const str = (name: string, field: string, required = true): Parameter => ({ name, field, type: 'string', required })
const int = (name: string, field: string): Parameter => ({ name, field, type: 'integer', required: true })
const routes: Route[] = [
  { action: 'delivery.repository.options', path: ['repository', 'options'], scope: 'project' },
  { action: 'delivery.repository.bind', path: ['repository', 'bind'], scope: 'project', write: true, revision: true, fields: [str('repository', 'repositoryId'), str('workspace', 'workspaceId'), str('expected-generation', 'expectedGeneration')] },
  { action: 'artifact.reference.resolve', path: ['artifact', 'resolve'], scope: 'project', fields: [str('kind', 'kind'), str('id', 'id'), str('version', 'version', false)] },
  { action: 'delivery.task.form', path: ['task', 'form'], scope: 'project', write: true, revision: true, revisionField: 'expectedCandidateRevision', fields: [str('candidate', 'candidateId'), int('conclusion-version', 'conclusionVersion'), json('responsibility', 'responsibility'), json('publication', 'publication')] },
  { action: 'delivery.legacy.import', path: ['legacy', 'import'], scope: 'project', write: true, revision: true, revisionField: 'expectedStatusVersion', fields: [str('legacy-task', 'legacyTaskId'), json('agreement', 'agreement'), json('publication', 'publication')] },
  { action: 'delivery.origin.get', path: ['origin', 'get'], scope: 'task' },
  { action: 'delivery.task.create', path: ['task', 'create'], scope: 'project', write: true, fields: [json('agreement', 'agreement'), json('publication', 'publication'), json('inputs', 'inputs'), str('mission', 'missionId', false), { name: 'expected-mission-revision', field: 'expectedMissionRevision', type: 'integer', required: false }] },
  { action: 'delivery.task.list', path: ['task', 'list'], scope: 'project' },
  { action: 'delivery.task.get', path: ['task', 'get'], scope: 'task' },
  { action: 'delivery.session.list', path: ['session', 'list'], scope: 'task' },
  { action: 'delivery.work.get', path: ['work', 'get'], scope: 'node' },
  { action: 'context.get', path: ['context', 'get'], scope: 'node', fields: [json('prior-basis', 'priorBasis', false)] },
  { action: 'inputs.adopt', path: ['inputs', 'adopt'], scope: 'node', write: true, revision: true, fields: [json('basis', 'basis')] },
  ...(['progress', 'question'] as const).map(kind => ({ action: `${kind}.add`, path: [kind, 'add'], scope: 'node' as const, write: true, fields: [str('adoption', 'adoptionId'), str('text', 'text'), json('results', 'resultIds')] })),
  { action: 'artifact.upload', path: ['artifact', 'upload'], scope: 'node', write: true, fields: [str('file', 'file'), str('content-type', 'contentType')] },
  { action: 'artifact.reference', path: ['artifact', 'reference'], scope: 'node', write: true, fields: [json('reference', 'reference')] },
  { action: 'artifact.complete', path: ['artifact', 'complete'], scope: 'node', write: true, fields: [str('artifact', 'artifactId')] },
  { action: 'artifact.get', path: ['artifact', 'get'], scope: 'node', fields: [str('artifact', 'artifactId')] },
  { action: 'result.validate', path: ['result', 'validate'], scope: 'node', fields: [str('adoption', 'adoptionId'), json('result', 'draft')] },
  { action: 'result.submit', path: ['result', 'submit'], scope: 'node', write: true, revision: true, fields: [str('adoption', 'adoptionId'), json('result', 'draft')] },
  { action: 'result.get', path: ['result', 'get'], scope: 'task', fields: [str('result', 'resultId')] },
  ...(['confirm', 'request-changes'] as const).map(outcome => ({ action: `result.${outcome}`, path: ['result', outcome], scope: 'node' as const, write: true, revision: true, fields: [str('result', 'resultId'), int('result-version', 'resultVersion'), int('expected-result-revision', 'expectedResultRevision'), str('comment', 'comment')] })),
  { action: 'operation.get', path: ['operation', 'get'], scope: 'project', fields: [str('operation-id', 'operationId')] },
  { action: 'delivery.agreement.update', path: ['agreement', 'update'], scope: 'task', write: true, revision: true, fields: [json('agreement', 'agreement'), str('reason', 'reason')] },
  { action: 'delivery.inputs.update', path: ['inputs', 'update'], scope: 'task', write: true, revision: true, fields: [json('inputs', 'inputs'), str('reason', 'reason')] },
  { action: 'delivery.workflow.revise', path: ['workflow', 'revise'], scope: 'task', write: true, revision: true, fields: [json('publication', 'publication'), str('reason', 'reason')] },
  { action: 'delivery.workflow.edit', path: ['workflow', 'edit'], scope: 'task', write: true, revision: true, fields: [str('source', 'source'), str('reason', 'reason')] },
  { action: 'delivery.node.assign', path: ['node', 'assign'], scope: 'node', write: true, revision: true, fields: [json('participants', 'participantIds'), json('confirmers', 'confirmerIds')] },
  { action: 'delivery.node.reopen', path: ['node', 'reopen'], scope: 'node', write: true, revision: true, fields: [str('reason', 'reason')] },
]
const parameters = (route: Route): Parameter[] => [str('project', 'projectId'), ...(route.scope === 'project' ? [] : [str('task', 'taskId')]), ...(route.scope === 'node' ? [str('node', 'nodeId')] : []), ...(route.write ? [str('operation-id', 'operationId')] : []), ...(route.revision ? [int('expected-revision', route.revisionField ?? 'expectedRevision')] : []), ...(route.fields ?? [])]
const publicationExample = { provider: 'collaboration-workflow', kind: 'template', id: 'template-1', version: '1.0.0', digest: '0'.repeat(64) }
const agreementExample = { title: 'Delivery task', taskType: 'delivery', goal: 'Deliver the agreed work', scope: 'The agreed scope', acceptanceCriteria: ['Reviewed'], ownerId: 'member-1', participantIds: ['member-1'], confirmerIds: ['member-2'] }
const fieldExamples: Record<string, unknown> = {
  project: 'project-1', task: '00000000-0000-4000-8000-000000000001', node: 'node-1', 'operation-id': 'operation-1', 'expected-revision': 1,
  repository: 'repo-1', workspace: 'workspace-1', 'expected-generation': 'generation-1', kind: 'commit', id: 'reference-1', candidate: 'candidate-1', 'conclusion-version': 1,
  responsibility: { ownerId: 'member-1', participantIds: ['member-1'], confirmerIds: ['member-2'] }, agreement: agreementExample, publication: publicationExample, inputs: [],
  'legacy-task': 'legacy-1', 'prior-basis': { agreementRevision: 1, workflowRevision: 1, specification: publicationExample, inputs: [] }, basis: { agreementRevision: 1, workflowRevision: 1, specification: publicationExample, inputs: [] },
  adoption: 'adoption-1', text: 'Progress', results: [], file: '/work/artifact.txt', 'content-type': 'text/plain', reference: publicationExample, artifact: 'artifact-1',
  result: { summary: 'Result', fields: {}, artifactIds: [], remainingIssues: [] }, 'result-version': 1, 'expected-result-revision': 1, comment: 'Reviewed', reason: 'Reviewed', source: 'export default {}', participants: ['member-1'], confirmers: ['member-2'],
}
const jsonFields: Record<string, string> = {
  responsibility: '{ownerId,participantIds,confirmerIds,dueAt?}; both member arrays must be nonempty and unique.',
  agreement: '{title,taskType,goal,scope,acceptanceCriteria,ownerId,participantIds,confirmerIds,dueAt?}; acceptance and both member arrays must be nonempty.',
  publication: '{provider,kind,id,version,digest}, the exact fixed published reference; digest is lowercase SHA-256.',
  inputs: 'Array (at most 128) of {provider,kind,id,revision,digest,scope?:{sourceId}}; reserved graph result references cannot be task inputs.',
  'prior-basis': '{agreementRevision,workflowRevision,specification,inputs}; specification is an exact published reference and inputs are exact input references.',
  basis: '{agreementRevision,workflowRevision,specification,inputs}; specification is an exact published reference and inputs are exact input references.',
  results: 'Array of unique result IDs, at most 128.', reference: '{provider,kind,id,version,digest}, the exact fixed published reference.',
  result: '{summary,fields,artifactIds,remainingIssues,resources?}; fields is a bounded JSON object and resources map names to {resourceId,version,digest}.',
  participants: 'Array of unique member IDs; node assignment requires at least one.', confirmers: 'Array of unique member IDs; node assignment requires at least one.',
}
const readOutputs: Record<string, string> = {
  'delivery.repository.options': 'The repository options returned by the configured project repository provider.', 'artifact.reference.resolve': 'The fixed reference returned by the configured artifact reference provider.',
  'delivery.origin.get': 'origin and snapshot.', 'delivery.task.list': 'contractVersion and tasks array.', 'delivery.task.get': 'task.',
  'delivery.session.list': 'sessions, states, completion and needsReconciliationCount.', 'delivery.work.get': 'material: contractVersion, authority, guidance, projectId, taskId, nodeId, summary, contextAction, agreementRevision, workflowRevision, currentBasis, adoptedBasis and resultActions.',
  'context.get': 'The node context view and guidance.', 'artifact.get': 'artifact and either resolved reference or verified contentStream download receipt.', 'result.validate': 'Validation result from validateResult, including submittable.', 'result.get': 'result and inputReference.',
  'operation.get': 'Original OperationReceipt: contractVersion, operationId, action, projectId, optional taskId, state, result, createdAt.',
}
const writeOutputs: Record<string, string> = {
  'delivery.repository.bind': 'the provider binding result', 'delivery.task.form': 'task formation result; state may be outcome-unknown', 'delivery.legacy.import': 'the imported task result', 'delivery.task.create': '{task,missionId}',
  'inputs.adopt': '{adoption}', 'progress.add': '{contribution,node}', 'question.add': '{contribution,node}', 'artifact.reference': '{artifact}', 'artifact.complete': '{artifact}',
  'result.submit': '{result,node}', 'result.confirm': '{result,node}', 'result.request-changes': '{result,node}', 'delivery.agreement.update': '{agreement}',
  'delivery.inputs.update': '{inputs,inputRevision,affectedNodeIds}', 'delivery.workflow.revise': '{workflow,affectedNodeIds}', 'delivery.workflow.edit': '{workflow,affectedNodeIds}',
  'delivery.node.assign': '{node}', 'delivery.node.reopen': '{node,reason}',
}
function deliveryDocumentation(route: Route) {
  const params = parameters(route)
  const properties = Object.fromEntries(params.map(p => [p.name, p.type === 'integer' ? { type: 'integer', minimum: p.name === 'expected-revision' && ['delivery.repository.bind','inputs.adopt'].includes(route.action) ? 0 : 1, maximum: Number.MAX_SAFE_INTEGER } : { type: 'string', minLength: 1, maxLength: 128000, description: p.json ? `JSON: ${jsonFields[p.name]}` : `${p.field}; task IDs are lowercase UUIDs; identity fields use 1–128 letters, digits, . _ : -; text, file paths and content types follow their specific business validation.` }]))
  const values = Object.fromEntries(params.filter(p => p.required).map(p => [p.name, p.json ? JSON.stringify(fieldExamples[p.name]) : fieldExamples[p.name]]))
  if (route.action === 'result.get' || route.action === 'result.confirm' || route.action === 'result.request-changes') values.result = 'result-1'
  const output = route.action === 'artifact.upload' ? 'Normal completion returns {uploadOperationId,completionOperationId,completion}; an already uploaded replay returns {artifact,operationId}.' : route.write ? 'OperationReceipt: contractVersion, operationId, action, projectId, optional taskId, state, result (' + writeOutputs[route.action] + '), createdAt.' : readOutputs[route.action]
  return { summary: route.action, inputSchema: { type: 'object', properties, required: params.filter(p => p.required).map(p => p.name), additionalProperties: false, description: 'CLI option values; JSON options are encoded JSON strings. mission and expected-mission-revision must be supplied together. Local artifact files must be regular files no larger than 20 MiB.' },
    outputSchema: { type: 'object', required: ['status'], properties: { status: { enum: ['ok','rejected','unknown'] }, value: { description: output }, error: { type: 'object', description: 'code and message' } } }, examples: [{ description: route.action, values }],
    errors: { 'invalid-input': 'Arguments, JSON, fixed references or local artifact are invalid.', 'permission-denied': 'The current actor lacks required authority.', 'not-found': 'The task, fixed object or original operation was not found.', 'revision-conflict': 'The expected revision or operation identity conflicts.', unsupported: 'A required provider is unavailable.', 'result-unknown': 'Query the original operation before retrying the unchanged request.' } }
}
export const deliveryCliContributions: PluginCliContribution[] = routes.map(route => ({
  documentation: deliveryDocumentation(route),
  id: `delivery-${route.path.join('-')}`, definition: { path: ['collaboration', ...route.path], description: route.action,
    options: [...(['progress.add', 'question.add', 'result.submit'].includes(route.action) ? [sessionReportOption] : []), ...parameters(route).map(parameter => ({ name: parameter.name, description: parameter.json ? `${parameter.field} (JSON)` : parameter.field, type: parameter.type, required: parameter.required }))] },
  action: route.action, effect: route.write ? 'write' : 'read', ...(route.revision ? { requiresRevision: true } : {}),
  inputContract: `team-collaboration.${route.action}.input.v1`, outputContract: `team-collaboration.${route.action}.output.v1`,
}))
export type DeliveryCliInput = { action: DeliveryCommand['action']; values: unknown }
export function isDeliveryCliCommand(input: unknown): input is DeliveryCliInput {
  return !!input && typeof input === 'object' && Object.keys(input).sort().join(',') === 'action,values'
    && routes.some(route => route.action === (input as { action?: unknown }).action)
}
export function mapDeliveryCli(action: string, values: unknown): Record<string, unknown> {
  const route = routes.find(item => item.action === action)
  if (!route) throw new Error('unregistered collaboration CLI command')
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('invalid collaboration values')
  const fields = parameters(route)
  const checked = values as Record<string, string | number | boolean>
  for (const [name, value] of Object.entries(checked)) {
    const parameter = fields.find(field => field.name === name)
    if (!parameter || typeof value !== (parameter.type === 'integer' ? 'number' : parameter.type) || typeof value === 'number' && !Number.isSafeInteger(value) || typeof value === 'string' && value.length > 128000) throw new Error('undeclared or invalid collaboration value')
  }
  for (const field of fields) if (field.required && !Object.hasOwn(checked, field.name)) throw new Error('missing collaboration argument')
  const command: Record<string, unknown> = { action }
  for (const parameter of parameters(route)) if (checked[parameter.name] !== undefined) command[parameter.field] = parameter.json ? JSON.parse(String(checked[parameter.name])) : checked[parameter.name]
  return command
}
async function inspectArtifactFile(path: string): Promise<{ handle: FileHandle; sizeBytes: number; mtimeMs: number; digest: string }> {
  if (!isAbsolute(path)) throw new Error('artifact file path must be absolute')
  const before = await lstat(path)
  if (!before.isFile() || before.isSymbolicLink() || before.size > 20 * 1024 * 1024) throw new Error('artifact must be a regular file of at most 20 MiB')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.size !== before.size || process.getuid && info.uid !== process.getuid()) throw new Error('artifact file identity or ownership changed')
    const hash = createHash('sha256')
    let offset = 0
    while (offset < info.size) {
      const chunk = Buffer.alloc(Math.min(262144, info.size - offset))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset)
      if (bytesRead !== chunk.length) throw new Error('artifact file changed while being read')
      offset += bytesRead
      hash.update(chunk)
    }
    return { handle, sizeBytes: info.size, mtimeMs: info.mtimeMs, digest: hash.digest('hex') }
  } catch (error) {
    await handle.close()
    throw error
  }
}
export async function executeDeliveryCli(ctx: Context, input: { action: string; values: unknown }, forward: (command: DeliveryCommand) => Promise<unknown>, callPlugin: CallClientPlugin): Promise<PluginCliResult> {
  let command: Record<string, unknown>
  try { command = mapDeliveryCli(input.action, input.values) }
  catch { return { status: 'rejected', error: { code: 'invalid-input', message: 'Invalid collaboration command arguments.' } } }
  const validate = (value: unknown): DeliveryCommand => { try { return checkedDeliveryCommand(value) } catch { throw Object.assign(new Error('Invalid collaboration business input.'), { status: 400 }) } }
  try {
    if (input.action === 'artifact.upload') {
      const filePath = String(command.file)
      const inspected = await inspectArtifactFile(filePath).catch(() => { throw Object.assign(new Error('Cannot read the selected artifact file within the upload limit.'), { status: 400 }) })
      try {
        const name = basename(filePath); delete command.file
        const uploadCommand = validate({ ...command, name, sizeBytes: inspected.sizeBytes, digest: inspected.digest })
        const fileDigest = inspected.digest
        const validReceipt = (receipt: OperationReceipt | undefined, action: string, operationId: unknown) => receipt?.contractVersion === 1 && receipt.state === 'succeeded'
          && receipt.action === action && receipt.operationId === operationId && receipt.projectId === command.projectId && receipt.taskId === command.taskId
        const validArtifact = (artifact: UploadedArtifact | undefined, completed: boolean, artifactId?: string) => artifact?.kind === 'upload'
          && typeof artifact.artifactId === 'string' && !!artifact.artifactId && artifact.artifactId.length <= 128 && !/[\p{Cc}\p{Cs}]/u.test(artifact.artifactId)
          && (artifactId === undefined || artifact.artifactId === artifactId) && artifact.nodeId === command.nodeId
          && (artifact.uploadCondition === 'create-only' || artifact.uploadCondition === 'content-stream') && artifact.sizeBytes === inspected.sizeBytes && artifact.digest === fileDigest
          && artifact.contentType === command.contentType && artifact.name === name && artifact.digestSource === 'uploader'
          && (completed ? artifact.state === 'uploaded' && typeof artifact.changeTag === 'string' && !!artifact.changeTag
            && Buffer.byteLength(artifact.changeTag) <= 1024 && !/[\p{Cc}\p{Cs}]/u.test(artifact.changeTag) : ['uploaded', 'upload-pending'].includes(artifact.state))
        const prepared = await forward(uploadCommand) as { receipt: OperationReceipt; artifact: UploadedArtifact }
        if (!validReceipt(prepared?.receipt, 'artifact.upload', command.operationId) || !validArtifact(prepared?.artifact, false)) throw new Error('invalid upload preparation response')
        if (prepared.artifact.state === 'uploaded') {
          if (!validArtifact(prepared.artifact, true)) throw new Error('completed artifact replay is unverified; reconcile the original operation')
          return { status: 'ok', value: { artifact: prepared.artifact, operationId: command.operationId } }
        }
        await ctx.observe.run('collab.artifact.transfer', { componentId: 'team-collaboration', action: 'artifact.upload' }, async operation => {
          const expectedIdentity = checkedClientRequestIdentity(await callPlugin('account-access', { action: 'request-identity' }))
          const reference: DeliveryArtifactContentReference = { kind: 'delivery-artifact', projectId: String(command.projectId), taskId: String(command.taskId), nodeId: String(command.nodeId), artifactId: prepared.artifact.artifactId }
          let outcome: 'transferred' | 'reconcile-existing'
          try {
            const uploaded = await callPlugin('account-access', { action: 'content.transfer.upload', expectedIdentity, componentId: 'team-collaboration-server', reference, path: filePath, sizeBytes: inspected.sizeBytes, sha256: fileDigest, timeoutMs: 120_000 }) as { uploaded?: unknown; sizeBytes?: unknown; sha256?: unknown }
            if (!uploaded || uploaded.uploaded !== true || uploaded.sizeBytes !== inspected.sizeBytes || uploaded.sha256 !== fileDigest) throw new Error('shared artifact upload receipt mismatch')
            outcome = 'transferred'
          } catch (error) {
            if ((error as { status?: unknown; code?: unknown })?.status === 409 && (error as { code?: unknown })?.code === 'object-exists') outcome = 'reconcile-existing'
            else throw error
          }
          const after = await inspected.handle.stat()
          if (after.size !== inspected.sizeBytes || after.mtimeMs !== inspected.mtimeMs) throw new Error('artifact file changed during upload; reconcile the original operation')
          operation.result({ outcome, sizeBytes: inspected.sizeBytes })
        })
        const completionOperationId = `complete-${createHash('sha256').update(String(command.operationId)).digest('hex')}`
        const completion = await forward(validate({ action: 'artifact.complete', projectId: command.projectId, taskId: command.taskId, nodeId: command.nodeId, artifactId: prepared.artifact.artifactId, operationId: completionOperationId })) as OperationReceipt
        const completedArtifact = (completion?.result as { artifact?: UploadedArtifact } | undefined)?.artifact
        if (!validReceipt(completion, 'artifact.complete', completionOperationId) || !validArtifact(completedArtifact, true, prepared.artifact.artifactId)) throw new Error('artifact completion outcome is unknown; reconcile the original completion operation')
        return { status: 'ok', value: { uploadOperationId: command.operationId, completionOperationId, completion } }
      } finally { await inspected.handle.close() }
    }
    if (input.action === 'artifact.get') {
      const checked = validate(command) as Extract<DeliveryCommand, { action: 'artifact.get' }>
      const result = await forward(checked) as { artifact?: DeliveryArtifact; resolved?: unknown; contentReference?: unknown }
      if (!result?.artifact || result.artifact.artifactId !== checked.artifactId || result.artifact.nodeId !== checked.nodeId) throw new Error('invalid artifact response')
      if (result.artifact.kind === 'reference') return { status: 'ok', value: result }
      const artifact = result.artifact
      if (artifact.state !== 'uploaded' || typeof artifact.changeTag !== 'string' || !artifact.changeTag) throw new Error('artifact is not ready for download')
      const contentReference = checkedDeliveryArtifactReference(result.contentReference)
      if (contentReference.projectId !== checked.projectId || contentReference.taskId !== checked.taskId || contentReference.nodeId !== checked.nodeId || contentReference.artifactId !== checked.artifactId) throw new Error('artifact content reference mismatch')
      const downloaded = await ctx.observe.run('collab.artifact.download', { componentId: 'team-collaboration', action: 'artifact.get' }, async operation => {
        const expectedIdentity = checkedClientRequestIdentity(await callPlugin('account-access', { action: 'request-identity' }))
        const receipt = await callPlugin('account-access', { action: 'content.transfer.download', expectedIdentity, componentId: 'team-collaboration-server', reference: contentReference, sha256: artifact.digest, sizeBytes: artifact.sizeBytes, timeoutMs: 120_000 }) as { downloadId?: unknown; path?: unknown; sizeBytes?: unknown; sha256?: unknown }
        if (typeof receipt?.downloadId !== 'string' || typeof receipt.path !== 'string' || receipt.sizeBytes !== artifact.sizeBytes || receipt.sha256 !== artifact.digest) throw new Error('artifact download receipt mismatch')
        operation.result({ outcome: 'downloaded', sizeBytes: artifact.sizeBytes })
        return { downloadId: receipt.downloadId, path: receipt.path, sizeBytes: receipt.sizeBytes, sha256: receipt.sha256 }
      })
      return { status: 'ok', value: { artifact, contentReference, download: downloaded } }
    }
    const result = await forward(validate(command))
    if (result && typeof result === 'object' && (result as { state?: string }).state === 'outcome-unknown') return { status: 'unknown', error: { code: 'result-unknown', message: `Query operation ${String(command.operationId)} and retry its original payload to reconcile task formation.` } }
    return { status: 'ok', value: result }
  } catch (error) {
    const status = (error as { status?: number })?.status
    const rejected: Record<number, 'permission-denied' | 'invalid-input' | 'not-found' | 'revision-conflict' | 'unsupported'> = { 400: 'invalid-input', 401: 'permission-denied', 403: 'permission-denied', 404: 'not-found', 409: 'revision-conflict', 422: 'invalid-input', 503: 'unsupported' }
    if (status !== undefined && rejected[status]) return { status: 'rejected', error: { code: rejected[status], message: error instanceof Error ? error.message : 'Collaboration request rejected.' } }
    return { status: 'unknown', error: { code: 'result-unknown', message: `The request outcome is unknown. Query the original operation${command.operationId ? ` ${command.operationId}` : ''} before retrying.` } }
  }
}

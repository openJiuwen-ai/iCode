// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedSharedAuthoringCommand, type SharedAuthoringCommand, type SharedAuthoringWorkCommand } from '../../contracts/authoring.js'
import { checkedBusinessInvocationContext, isConfigurationInvocation, type BusinessInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import type { CliValues } from '@icode-teams/plugin-sdk/host'
import type { PluginCliActionDocumentation, PluginCliContribution, PluginCliOutput, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import { checkedAuthoringCommand, type WorkflowAuthoringCommand, type WorkflowAuthoringWorkCommand } from '../../contracts/authoring.js'
import { checkedCommand, type WorkflowClientCommand, type WorkflowManifest } from '../contract.js'
import { checkedSharedTemplateCommand, type SharedTemplateCommand } from '../../contracts/shared-templates.js'
import { sharedWorkflowDocumentation } from './shared-cli-docs.js'
import { canonical } from '../shared/source.js'
import { validatePinnedSource } from '../shared/validate.js'
const text = (name: string, description: string, required = true) => ({ name, description, type: 'string' as const, required })
const integer = (name: string, description: string) => ({ name, description, type: 'integer' as const, required: true })
const source = { ...text('source-file', 'Local collaboration-ts-v1 source file; relative paths resolve from the CLI working directory'), resolvePath: 'cwd' as const }
const file = { ...text('file', 'Local template file (JSON or collaboration-ts-v1); relative paths resolve from the CLI working directory'), resolvePath: 'cwd' as const }
const receipt = { name: 'receipt', type: 'boolean' as const, description: 'Return complete JSON validation/commit evidence without repeating the source and full manifest' }
const summary = { name: 'summary', type: 'boolean' as const, description: 'Return business details for viewing/comparison without source or full manifest; editing uses the original authoring read' }
const sharedFlag = { name: 'shared', type: 'boolean' as const, description: 'Target shared template authoring instead of project template authoring' }
const project = text('project', 'Project ID'), request = text('request', 'Fixed authoring request ID')
const team = text('team', 'Team ID'), template = text('template', 'Template ID'), version = text('version', 'Fixed published template version')
const directoryOptions = [text('query', 'Name or standard purpose substring, at most 240 characters', false), { name: 'offset', type: 'integer' as const, description: 'Page offset; reuse the same filters' }, { name: 'limit', type: 'integer' as const, description: 'Page size 1–50; supplying any directory option enables bounded pages' }, text('versions', 'current (default for pages) or all; fixed historical reads remain available', false), text('task-type', 'Exact applicable task type key from the manifest', false)]
const binding = text('context', 'ICODE_TEAMS_INVOCATION_CONTEXT; asserts original business object/account/service', false)
const results: Record<string, string> = {
  'shared-authoring-read':'authoring with an explicit shared basis, exact source/manifest and current draft; editing supplies source rules and exact shared validate/save argv.',
  'shared-draft-save':'contractVersion, requestId, committed immutable draft revision/source/manifest and replayed; never a publication.',
  'trial-snapshot-create': 'DraftTrialSnapshot: contractVersion, projectId, teamId, snapshotId, operationId, source, manifest, createdBy and createdAt.',
  'trial-snapshot-read': 'The immutable saved trial source, manifest and snapshot identity.',
  'authoring-read': 'authoring contains the fixed request/basis and current draft. editing contains sourceFile, draftRevision, exact validate.argv and save.argv; append only the required operation-id when saving.',
  'authoring-access': 'Template authoring eligibility for the current account on the specified project or shared template.',
  'authoring-list': 'contractVersion and requests array [{requestId,createdAt,instruction,draftRevision}] for the caller and template.',
  'authoring-work-read': 'Authoring launch options ({contractVersion,directory,root,instance,configuration}) or fixed request + managed launch receipt ({authoring,receipt}).',
  'authoring-work-write': 'WorkflowAuthoringWorkResult {authoring,receipt} after preparing, starting or reconciling the authoring session.',
  'draft-save': 'contractVersion, requestId, draft and replayed; this saves an unpublished draft.',
  validate: 'valid, diagnostics and manifest when valid; diagnostics are validation results tied to the source.',
  layout: 'Validated definition and neutral layout coordinates; no project state is changed.',
  edit: 'Stable-node edits computed against the supplied baseline and base revision; no project state is changed.',
  templates: 'contractVersion and templates array; each entry has teamId, template, revision, seriesRevision, title, sourceSha256 and optional projectId and builtin.',
  'template-read': 'The exact immutable template version and its source/manifest; --summary returns its title, task types, actual node requirements/bindings and edges without source or full manifest.',
  'standard-read': 'The exact standard version and its immutable source template.',
  operation: 'The original publication operation receipt.',
  'proposal-submit': 'WorkflowProposal: contractVersion, projectId, teamId, proposalId, createdBy, createdAt, template, expectedRevision, basisSha256, source and manifest.',
  'proposal-list': 'contractVersion, proposals summary array and optional nextCursor.',
  'proposal-read': 'WorkflowProposal: the exact submitted template proposal including source and manifest.',
  'project-list': 'contractVersion, projectId and templates summary array (id, title, category, isDefault, latestRevision, deletedAt, updatedBy, updatedAt).',
  'project-read': 'ProjectTemplateRevision: contractVersion, projectId, id, title, category, isDefault, revision, deletedAt, source, manifest, digest, publishedBy and publishedAt.',
  'project-publish': 'ProjectTemplateRevision: the committed project template revision snapshot.',
  'project-delete': 'ProjectTemplateSummary: the soft-deleted project template summary with deletedAt set.',
  'project-set-default': 'ProjectTemplateSummary: the updated project template summary with isDefault true.',
}
const sample: Record<string, string | number> = { project: 'project-1', team: 'team-1', request: 'request-1', snapshot: 'snapshot-1', proposal: 'proposal-1', template: 'template-1', version: '1.0.0', 'basis-sha256': 'a'.repeat(64), standard: 'standard-1', 'standard-version': '1.0.0', 'source-file': '/work/definition.ts', file: '/work/template.json', 'baseline-file': '/work/baseline.json', 'operation-id': 'workflow-op-1', 'expected-revision': 0, 'base-revision': 1, revision: 1 }
const workflowOutputs: Record<string, PluginCliOutput> = {
  templates: { kind: 'table', path: 'templates', columns: ['template.id', 'template.version', 'title', 'revision', 'seriesRevision', 'isCurrent', 'builtin'], metadata: ['hasMore', 'nextOffset'] },
  'shared-templates': { kind: 'table', path: 'templates', columns: ['template.id', 'template.version', 'title', 'revision', 'seriesRevision', 'isCurrent'], metadata: ['hasMore', 'nextOffset'] },
  'proposal-list': { kind: 'table', path: 'proposals', columns: ['proposalId', 'title', 'template.id', 'template.version', 'createdBy', 'createdAt'], metadata: ['hasMore', 'nextCursor'] },
  'authoring-list': { kind: 'table', path: 'requests', columns: ['requestId', 'draftRevision', 'createdAt', 'instruction'] },
  'project-list': { kind: 'table', path: 'templates', columns: ['id', 'title', 'category', 'isDefault', 'latestRevision', 'deletedAt'] },
}
const workflowErrors: Record<string, string> = { 'invalid-input': 'The source, arguments or fixed manifest fail validation.', 'permission-denied': 'The current account lacks the required team or project authority.', 'not-found': 'The named source, draft, template or operation was not found.', 'revision-conflict': 'The fixed basis, operation identity or expected revision changed.', 'result-unknown': 'Query the same operation before retrying the identical request.' }
const authoringWorkReadActions: Record<string, PluginCliActionDocumentation> = {
  options: {
    summary: 'Inspect the selected local project directory and managed local iCode defaults required before authoring.work.prepare.',
    inputSchema: { type: 'object', properties: { kind: { const: 'options' }, shared: { type: 'boolean' }, team: { type: 'string', minLength: 1 }, project: { type: 'string', minLength: 1 }, context: { type: 'string' } }, required: ['kind', 'team'], additionalProperties: false },
    outputSchema: { type: 'object', required: ['status'], properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: { type: 'object', description: 'contractVersion, directory {bindingId,expectedRevision}, root, instance and configuration {role,model}.' }, error: { type: 'object' } } },
    examples: [{ description: 'Read project authoring work options', values: { kind: 'options', team: 'team-1', project: 'project-1' } }],
    errors: workflowErrors,
  },
  get: {
    summary: 'Read a prepared authoring request and its managed native launch receipt.',
    inputSchema: { type: 'object', properties: { kind: { const: 'get' }, shared: { type: 'boolean' }, team: { type: 'string', minLength: 1 }, project: { type: 'string', minLength: 1 }, request: { type: 'string', minLength: 1 }, input: { type: 'string', description: 'JSON object {requestId}; alternative to --request.' }, context: { type: 'string' } }, required: ['kind', 'team'], additionalProperties: false },
    outputSchema: { type: 'object', required: ['status'], properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: { type: 'object', description: 'WorkflowAuthoringWorkResult {authoring, receipt}.' }, error: { type: 'object' } } },
    examples: [{ description: 'Read a prepared authoring work receipt', values: { kind: 'get', team: 'team-1', project: 'project-1', request: 'request-1' } }],
    errors: workflowErrors,
  },
}
const authoringWorkWriteActions: Record<string, PluginCliActionDocumentation> = {
  prepare: {
    summary: 'Reserve an immutable authoring basis on the service and prepare a managed local iCode authoring session.',
    inputSchema: { type: 'object', properties: { kind: { const: 'prepare' }, shared: { type: 'boolean' }, team: { type: 'string', minLength: 1 }, project: { type: 'string', minLength: 1 }, 'operation-id': { type: 'string', minLength: 1, description: 'Stable authoring request ID (maps to requestId).' }, input: { type: 'string', description: 'JSON object {instruction, basis, directory, owner, configuration}; for --shared, basis must include kind:"shared".' }, context: { type: 'string' } }, required: ['kind', 'team', 'input', 'operation-id'], additionalProperties: false },
    outputSchema: { type: 'object', required: ['status'], properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: { type: 'object', description: 'WorkflowAuthoringWorkResult {authoring, receipt}.' }, error: { type: 'object' } } },
    examples: [{ description: 'Prepare a project authoring session', values: { kind: 'prepare', team: 'team-1', project: 'project-1', 'operation-id': 'request-1', input: JSON.stringify({ instruction: 'Update review steps', basis: { source: 'export default defineWorkflow({})', manifest: { id: 'template-1' }, expectedRevision: 0 }, directory: { bindingId: 'default', expectedRevision: 1 }, owner: { adapterId: 'chrys', instanceId: 'local', environment: 'local' }, configuration: { role: 'default', model: 'default' } }) } }],
    errors: workflowErrors,
  },
  start: {
    summary: 'Start a previously prepared managed local authoring session.',
    inputSchema: { type: 'object', properties: { kind: { const: 'start' }, shared: { type: 'boolean' }, team: { type: 'string', minLength: 1 }, project: { type: 'string', minLength: 1 }, 'operation-id': { type: 'string', minLength: 1, description: 'Original prepared request ID.' }, input: { type: 'string', description: 'Optional empty JSON object or {requestId} matching --operation-id.' }, context: { type: 'string' } }, required: ['kind', 'team', 'operation-id'], additionalProperties: false },
    outputSchema: { type: 'object', required: ['status'], properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: { type: 'object', description: 'WorkflowAuthoringWorkResult {authoring, receipt}.' }, error: { type: 'object' } } },
    examples: [{ description: 'Start a prepared authoring session', values: { kind: 'start', team: 'team-1', project: 'project-1', 'operation-id': 'request-1' } }],
    errors: workflowErrors,
  },
  reconcile: {
    summary: 'Reconcile an uncertain managed authoring launch using the original request ID.',
    inputSchema: { type: 'object', properties: { kind: { const: 'reconcile' }, shared: { type: 'boolean' }, team: { type: 'string', minLength: 1 }, project: { type: 'string', minLength: 1 }, 'operation-id': { type: 'string', minLength: 1, description: 'Original prepared request ID.' }, input: { type: 'string', description: 'Optional empty JSON object or {requestId} matching --operation-id.' }, context: { type: 'string' } }, required: ['kind', 'team', 'operation-id'], additionalProperties: false },
    outputSchema: { type: 'object', required: ['status'], properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: { type: 'object', description: 'WorkflowAuthoringWorkResult {authoring, receipt}.' }, error: { type: 'object' } } },
    examples: [{ description: 'Reconcile an authoring launch', values: { kind: 'reconcile', team: 'team-1', project: 'project-1', 'operation-id': 'request-1' } }],
    errors: workflowErrors,
  },
}
const command = (id: string, path: string[], description: string, options: PluginCliContribution['definition']['options'], write = false, requiresRevision = write, actions?: Record<string, PluginCliActionDocumentation>): PluginCliContribution => {
  const sharedDoc = sharedWorkflowDocumentation(id)
  const documentation = sharedDoc && id === 'validate'
    ? {
        ...sharedDoc,
        inputSchema: {
          ...sharedDoc.inputSchema,
          properties: {
            ...(sharedDoc.inputSchema.properties as Record<string, unknown>),
            file: { type: 'string', minLength: 1, maxLength: 8192, description: file.description },
          },
          required: [],
        },
      }
    : sharedDoc ?? { summary: description,
      inputSchema: { type: 'object', properties: Object.fromEntries((options ?? []).map(option => [option.name, option.type === 'integer' ? { type: 'integer', minimum: option.name === 'base-revision' || option.name === 'revision' ? 1 : 0, maximum: Number.MAX_SAFE_INTEGER, description: option.description } : option.type === 'boolean' ? { type: 'boolean', description: option.description } : { type: 'string', minLength: 1, maxLength: option.name === 'input' ? 128000 : 8192, ...(option.enum ? { enum: option.enum } : {}), description: option.description }])), required: (options ?? []).filter(option => option.required).map(option => option.name), additionalProperties: false },
      outputSchema: { type: 'object', required: ['status'], properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: { description: results[id] }, error: { type: 'object', description: 'code and message; unknown means the operation may have committed.' } } },
      examples: actions ? Object.values(actions).flatMap(item => item.examples).slice(0, 1) : [{ description, values: id === 'authoring-access' ? { team: 'team-1', project: 'project-1', template: 'template-1' } : id === 'authoring-list' ? { team: 'team-1', project: 'project-1', template: 'template-1' } : Object.fromEntries((options ?? []).filter(option => option.required).map(option => [option.name, sample[option.name]])) }],
      errors: workflowErrors,
      ...(actions ? { actions } : {}) }
  return {
    output: workflowOutputs[id] ?? { kind: 'record' },
    id, definition: { path: ['workflow', ...path], description, options }, action: `cli.${id}`, effect: write ? 'write' : 'read', ...(requiresRevision ? { requiresRevision: true } : {}), inputContract: `collaboration-workflow.${id}.input.v1`, outputContract: 'collaboration-workflow.result.v1',
    documentation,
  }
}
export const collaborationCommands: PluginCliContribution[] = [
  command('shared-authoring-read',['shared','authoring','read'],'Read the exact shared authoring source and current draft revision',[{...project,required:false},{...team,required:false},{...request,required:false},binding]),
  command('shared-draft-save',['shared','draft','save'],'Save a shared template draft with its fixed basis revision',[{...project,required:false},{...team,required:false},{...request,required:false},binding,source,text('operation-id','Stable shared draft operation ID'),integer('expected-revision','Current returned draft revision; 0 before the first draft'),receipt],true),
  command('shared-templates', ['shared', 'list'], 'Find shared templates by business name; distinguish current heads from fixed history', [...directoryOptions, binding]),
  command('shared-template-read', ['shared', 'read'], 'Read a fixed shared template version', [template, version, summary, binding]),
  command('shared-template-publish', ['shared', 'publish'], 'Publish an immutable shared template version', [source, version, text('operation-id', 'Stable publication operation ID'), integer('expected-revision', 'Current shared template revision; 0 for a new definition'), binding], true),
  command('trial-snapshot-create', ['trial', 'snapshot', 'create'], 'Freeze an unpublished definition for a template trial', [project, team, text('snapshot', 'Stable draft snapshot ID'), source, text('operation-id', 'Stable snapshot creation ID'), binding], true, false),
  command('trial-snapshot-read', ['trial', 'snapshot', 'read'], 'Read an exact immutable draft trial snapshot', [project, team, text('snapshot', 'Fixed draft snapshot ID'), binding]),
  command('authoring-access', ['authoring-access'], 'Check whether the current account may author a project or shared workflow template', [sharedFlag, { ...team, required: false }, { ...project, required: false }, template, binding]),
  command('authoring-list', ['authoring', 'list'], 'List AI authoring requests created by the current account for a project or shared template', [sharedFlag, team, { ...project, required: false }, template, binding]),
  command('authoring-work-read', ['authoring', 'work', 'read'], 'Inspect AI authoring launch options or read a prepared authoring launch receipt', [{ name: 'kind', type: 'string', required: true, enum: ['options', 'get'], description: 'Declared action: options, get' }, sharedFlag, team, { ...project, required: false }, { ...request, required: false }, text('input', 'Optional JSON payload for get ({requestId}; supports --input-file <path|->)', false), binding], false, false, authoringWorkReadActions),
  command('authoring-work-write', ['authoring', 'work', 'write'], 'Prepare, start or reconcile an AI authoring session for a project or shared template', [{ name: 'kind', type: 'string', required: true, enum: ['prepare', 'start', 'reconcile'], description: 'Declared action: prepare, start, reconcile' }, sharedFlag, team, { ...project, required: false }, text('input', 'Action JSON without action/projectId/teamId (required for prepare; supports --input-file <path|->)', false), text('operation-id', 'Stable authoring request ID (maps to requestId); reuse to reconcile'), binding], true, false, authoringWorkWriteActions),
  command('authoring-read', ['authoring', 'read'], 'Read exact authoring source, fixed basis and returned draft', [{ ...project, required: false }, { ...team, required: false }, { ...request, required: false }, binding]),
  command('draft-save', ['draft', 'save'], 'Save a project template draft with its fixed basis revision', [{ ...project, required: false }, { ...team, required: false }, { ...request, required: false }, binding, source, text('operation-id', 'Stable draft operation ID'), integer('expected-revision', 'Current draft revision; 0 before the first returned draft'), receipt], true),
  command('proposal-submit', ['proposal', 'submit'], 'Submit a project template change proposal against a fixed published basis', [project, team, template, version, text('basis-sha256', 'Exact manifestSha256 of the base published template version'), source, text('operation-id', 'Stable proposal operation ID (also used as proposalId)'), integer('expected-revision', 'Current template revision'), binding], true),
  command('proposal-list', ['proposal', 'list'], 'List submitted proposals for a project template', [project, team, template, text('cursor', 'Optional pagination cursor', false), binding]),
  command('proposal-read', ['proposal', 'read'], 'Read a submitted project template proposal', [project, team, text('proposal', 'Proposal ID'), binding]),
  command('project-list', ['list'], 'List project templates (seeds reference templates on first access)', [project, { ...team, required: false }, { name: 'include-deleted', type: 'boolean', description: 'Include soft-deleted project templates' }, text('query', 'Optional ID, title or category substring filter', false), binding]),
  command('project-read', ['read'], 'Read a project template revision (defaults to latest)', [project, template, { ...team, required: false }, { name: 'revision', type: 'integer', description: 'Optional integer revision to read; defaults to latest' }, binding]),
  command('project-publish', ['publish'], 'Create or directly publish a new project template revision', [project, file, { ...team, required: false }, { name: 'expected-revision', type: 'integer', description: 'Optional expected current revision for concurrency protection; 0 for new' }, text('operation-id', 'Optional stable publication operation ID for idempotency', false), { name: 'set-default', type: 'boolean', description: 'Set this template as the project default' }, text('category', 'Optional template category label', false), binding], true, false),
  command('project-delete', ['delete'], 'Soft-delete a project template while preserving revision history', [project, template, text('operation-id','Optional stable operation ID',false), { ...team, required: false }, { name: 'expected-revision', type: 'integer', description: 'Optional expected current revision for concurrency protection' }, { name: 'clear-default', type: 'boolean', description: 'Allow deleting the current default template' }, binding], true, false),
  command('project-set-default', ['set-default'], 'Set the default template for new tasks in a project', [project, template, text('operation-id','Optional stable operation ID',false), { ...team, required: false }, binding], true, false),
  command('validate', ['validate'], 'Validate source (JSON or collaboration-ts-v1) and produce a source-bound manifest', [{ ...source, required: false }, { ...file, required: false }, receipt, binding]),
  command('layout', ['layout'], 'Validate source (JSON or collaboration-ts-v1) and return neutral diagram coordinates', [{ ...source, required: false }, { ...file, required: false }, binding]),
  command('edit', ['edit'], 'Return stable-node changes against a task baseline without saving task facts', [source, { ...text('baseline-file', 'Local saved baseline manifest JSON; relative paths resolve from the CLI working directory'), resolvePath: 'cwd' }, integer('base-revision', 'Task workflow revision being edited'), binding]),
  command('templates', ['templates'], 'Find team/project template versions and current heads', [team, text('project', 'Optional exact project ID from the current context', false), ...directoryOptions, binding]),
  command('template-read', ['template', 'read'], 'Read an immutable template version', [team, text('project', 'Optional exact project ID', false), template, version, summary, binding]),
  command('standard-read', ['standard', 'read'], 'Read a fixed node standard in a template version', [team, template, version, text('standard', 'Standard ID'), text('standard-version', 'Fixed standard version'), binding]),
  command('operation', ['operation'], 'Reconcile a publication operation without publishing again', [team, text('operation-id', 'Original publication operation ID'), binding]),
]
const rejected = (code: 'invalid-input' | 'unsupported' | 'not-found' | 'permission-denied' | 'revision-conflict', message: string): PluginCliResult => ({ status: 'rejected', error: { code, message } })
export type ConfigurationAuthoringCommand = { action: 'configuration.authoring.read'; requestId: string } | { action: 'configuration.draft.save'; requestId: string; source: string; manifest: WorkflowManifest; expectedDraftRevision: number; operationId: string }
type CliCommand = ConfigurationAuthoringCommand | WorkflowClientCommand | WorkflowAuthoringCommand | WorkflowAuthoringWorkCommand | SharedTemplateCommand | SharedAuthoringCommand | SharedAuthoringWorkCommand | {action:'shared.authoring.read';projectId:string;teamId:string;requestId:string} | { action: 'authoring.read'; projectId: string; teamId: string; requestId: string }
interface CliIO {
  source(path: string): Promise<{ source: string; validation: { valid: boolean; diagnostics: unknown[]; manifest?: WorkflowManifest } }>
  json(path: string): Promise<unknown>
  call(command: CliCommand, context?: BusinessInvocationContext, commandId?: string): Promise<unknown>
}
export function checkedConfigurationBrowse(commandId: string, input: Record<string, unknown>) {
  const action = ({ 'shared-templates': 'shared.template.list', 'shared-template-read': 'shared.template.read', templates: 'template.list', 'template-read': 'template.read' } as Record<string, string>)[commandId]
  if (!action) return undefined
  if (input.action !== action) throw Object.assign(new Error('Template query differs from the authorized command'), { status: 403 })
  return commandId.startsWith('shared-') ? checkedSharedTemplateCommand(input) : checkedCommand(input)
}
export async function executeWorkflowCli(action: string, input: unknown, io: CliIO): Promise<PluginCliResult> {
  const metadata = collaborationCommands.find(c => c.action === action)
  if (!metadata) return rejected('unsupported', 'unknown collaboration CLI command')
  let values: CliValues, command: CliCommand
  let context: BusinessInvocationContext | undefined
  let loadedSource: Awaited<ReturnType<CliIO['source']>> | undefined
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('CLI values must be an object')
    const fields = metadata.definition.options ?? []
    for (const [key, value] of Object.entries(input)) {
      const field = fields.find(f => f.name === key)
      if (!field || typeof value !== (field.type === 'integer' ? 'number' : field.type) || typeof value === 'number' && !Number.isSafeInteger(value) || typeof value === 'string' && (!value || value.length > (key === 'input' ? 128000 : key === 'context' ? 16384 : 8192)) || field.enum && (typeof value !== 'string' || !field.enum.includes(value))) throw new Error(`invalid CLI parameter ${key}`)
    }
    for (const field of fields) if (field.required && !Object.hasOwn(input, field.name)) throw new Error(`missing CLI parameter ${field.name}`)
    values = input as CliValues
    context = values.context === undefined ? undefined : checkedBusinessInvocationContext(values.context)
    const configuration = context && isConfigurationInvocation(context) ? context : undefined
    if (['authoring-read', 'shared-authoring-read', 'draft-save', 'shared-draft-save'].includes(metadata.id)) {
      if (configuration ? values.project !== undefined || values.team !== undefined || values.request !== undefined && values.request !== configuration.locator.requestId : !values.project || !values.team || !values.request) throw new Error('Authoring requires the original configuration context or exact project/team/request')
    }
    const directory = Object.fromEntries(['query', 'offset', 'limit', 'versions', 'task-type'].filter(key => values[key] !== undefined).map(key => [key === 'task-type' ? 'taskType' : key, values[key]]))
    if (configuration && ['shared-templates', 'templates'].includes(metadata.id)) { directory.limit ??= 20; directory.versions ??= 'current' }
    const fixed = { id: String(values.template), version: String(values.version) }
    if (['validate', 'layout', 'edit', 'shared-template-publish', 'draft-save', 'shared-draft-save', 'trial-snapshot-create', 'proposal-submit', 'project-publish'].includes(metadata.id)) {
      const sourcePath = metadata.id === 'project-publish'
        ? values.file
        : (metadata.id === 'validate' || metadata.id === 'layout' ? (values.file ?? values['source-file']) : values['source-file'])
      if (typeof sourcePath !== 'string' || !sourcePath) throw new Error('missing CLI parameter file or source-file')
      const loaded = await io.source(sourcePath)
      loadedSource = loaded
      if (!loaded.validation.valid || !loaded.validation.manifest) return rejected('invalid-input', JSON.stringify(loaded.validation.diagnostics))
      if (metadata.id === 'validate') return { status: 'ok', value: values.receipt === true ? { valid: true, diagnostics: loaded.validation.diagnostics, sourceSha256: loaded.validation.manifest.source.sha256, manifestSha256: loaded.validation.manifest.manifestSha256, nodeCount: loaded.validation.manifest.nodes.length, standardCount: loaded.validation.manifest.standards.length, edgeCount: loaded.validation.manifest.edges.length } : loaded.validation }
      if (metadata.id === 'project-publish') command = {
        action: 'project.template.publish',
        projectId: String(values.project),
        ...(values.team !== undefined ? { teamId: String(values.team) } : {}),
        source: loaded.source,
        ...(values['expected-revision'] !== undefined ? { expectedRevision: Number(values['expected-revision']) } : {}),
        ...(values['operation-id'] !== undefined ? { operationId: String(values['operation-id']) } : {}),
        ...(values['set-default'] !== undefined ? { setDefault: Boolean(values['set-default']) } : {}),
        ...(values.category !== undefined ? { category: String(values.category) } : {}),
      }
      else if (metadata.id === 'trial-snapshot-create') command = { action: 'trial.snapshot.create', projectId: String(values.project), teamId: String(values.team), snapshotId: String(values.snapshot), operationId: String(values['operation-id']), source: loaded.source, manifest: loaded.validation.manifest }
      else if (metadata.id === 'proposal-submit') command = { action: 'proposal.submit', projectId: String(values.project), teamId: String(values.team), proposalId: String(values['operation-id']), operationId: String(values['operation-id']), template: fixed, expectedRevision: Number(values['expected-revision']), basisSha256: String(values['basis-sha256']), source: loaded.source, manifest: loaded.validation.manifest }
      else if (configuration && (metadata.id === 'draft-save' || metadata.id === 'shared-draft-save')) command = { action: 'configuration.draft.save', requestId: configuration.locator.requestId, expectedDraftRevision: Number(values['expected-revision']), operationId: String(values['operation-id']), source: loaded.source, manifest: loaded.validation.manifest }
      else if (metadata.id === 'draft-save' || metadata.id === 'shared-draft-save') command = { action: metadata.id==='shared-draft-save'?'shared.draft.save':'draft.save', projectId: String(values.project), teamId: String(values.team), requestId: String(values.request), expectedDraftRevision: Number(values['expected-revision']), operationId: String(values['operation-id']), source: loaded.source, manifest: loaded.validation.manifest }
      else if (metadata.id === 'layout') command = { action: 'definition.layout', source: loaded.source }
      else if (metadata.id === 'edit') command = { action: 'definition.edit', source: loaded.source, before: await io.json(String(values['baseline-file'])) as WorkflowManifest, baseRevision: Number(values['base-revision']) }
      else if (metadata.id === 'shared-template-publish') command = { action: 'shared.template.publish', scope: {}, template: { id: loaded.validation.manifest.id, version: String(values.version) }, source: loaded.source, manifest: loaded.validation.manifest, operationId: String(values['operation-id']), expectedRevision: Number(values['expected-revision']) }
      else return rejected('unsupported', 'use the declared shared template publication command')
    } else if (metadata.id === 'project-list') command = {
      action: 'project.template.list',
      projectId: String(values.project),
      ...(values.team !== undefined ? { teamId: String(values.team) } : {}),
      ...(values['include-deleted'] !== undefined ? { includeDeleted: Boolean(values['include-deleted']) } : {}),
      ...(values.query !== undefined ? { query: String(values.query) } : {}),
    }
    else if (metadata.id === 'project-read') command = {
      action: 'project.template.read',
      projectId: String(values.project),
      templateId: String(values.template),
      ...(values.team !== undefined ? { teamId: String(values.team) } : {}),
      ...(values.revision !== undefined ? { revision: Number(values.revision) } : {}),
    }
    else if (metadata.id === 'project-delete') command = {
      ...(values['operation-id'] !== undefined ? {operationId:String(values['operation-id'])} : {}),
      action: 'project.template.delete',
      projectId: String(values.project),
      templateId: String(values.template),
      ...(values.team !== undefined ? { teamId: String(values.team) } : {}),
      ...(values['expected-revision'] !== undefined ? { expectedRevision: Number(values['expected-revision']) } : {}),
      ...(values['clear-default'] !== undefined ? { clearDefault: Boolean(values['clear-default']) } : {}),
    }
    else if (metadata.id === 'project-set-default') command = {
      ...(values['operation-id'] !== undefined ? {operationId:String(values['operation-id'])} : {}),
      action: 'project.template.set-default',
      projectId: String(values.project),
      templateId: String(values.template),
      ...(values.team !== undefined ? { teamId: String(values.team) } : {}),
    }
    else if (metadata.id === 'authoring-access') {
      if (values.shared === true) {
        if (values.team !== undefined || values.project !== undefined) throw new Error('Shared template authoring access does not accept --team or --project')
        command = { action: 'shared.template.authoring-access', scope: {}, templateId: String(values.template) }
      } else {
        const projectId = values.project ?? (context && !isConfigurationInvocation(context) ? context.scope.projectId : undefined)
        if (!values.team || !projectId) throw new Error('Project template authoring access requires --team and --project')
        command = { action: 'template.authoring-access', teamId: String(values.team), projectId: String(projectId), templateId: String(values.template) }
      }
    } else if (metadata.id === 'authoring-list') {
      const projectId = values.project ?? (context && !isConfigurationInvocation(context) ? context.scope.projectId : undefined)
      if (!projectId) throw new Error('Authoring list requires --project (or bound --context)')
      command = { action: values.shared === true ? 'shared.authoring.list' : 'authoring.list', projectId: String(projectId), teamId: String(values.team), templateId: String(values.template) }
    } else if (metadata.id === 'authoring-work-read') {
      const projectId = values.project ?? (context && !isConfigurationInvocation(context) ? context.scope.projectId : undefined)
      if (!projectId) throw new Error('Authoring work read requires --project (or bound --context)')
      const prefix = values.shared === true ? 'shared.authoring.work.' : 'authoring.work.'
      if (values.kind === 'options') {
        if (values.request !== undefined || values.input !== undefined) throw new Error('Authoring work options does not accept --request or --input')
        command = { action: `${prefix}options`, projectId: String(projectId), teamId: String(values.team) } as WorkflowAuthoringWorkCommand | SharedAuthoringWorkCommand
      } else if (values.kind === 'get') {
        if (values.request !== undefined && values.input !== undefined) throw new Error('Specify at most one of --request or --input')
        let requestId: unknown = values.request
        if (values.input !== undefined) {
          const parsed = JSON.parse(String(values.input)) as Record<string, unknown>
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).sort().join(',') !== 'requestId') throw new Error('Authoring work get --input must contain only requestId')
          requestId = parsed.requestId
        }
        if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId)) throw new Error('Authoring work get requires a valid --request or --input requestId')
        command = { action: `${prefix}get`, projectId: String(projectId), teamId: String(values.team), requestId } as WorkflowAuthoringWorkCommand | SharedAuthoringWorkCommand
      } else throw new Error('Unsupported authoring work read kind')
    } else if (metadata.id === 'authoring-work-write') {
      const projectId = values.project ?? (context && !isConfigurationInvocation(context) ? context.scope.projectId : undefined)
      if (!projectId) throw new Error('Authoring work write requires --project (or bound --context)')
      const prefix = values.shared === true ? 'shared.authoring.work.' : 'authoring.work.'
      const requestId = String(values['operation-id'])
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId)) throw new Error('Invalid --operation-id')
      const body: Record<string, unknown> = values.input === undefined ? {} : JSON.parse(String(values.input)) as Record<string, unknown>
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Authoring work write --input must be a JSON object')
      if (['action', 'projectId', 'teamId', 'operationId'].some(key => Object.hasOwn(body, key))) throw new Error('Authoring work write --input cannot override action, scope or operation identity')
      if (body.requestId !== undefined && body.requestId !== requestId) throw new Error('Authoring work write --input requestId must match --operation-id')
      if (values.kind === 'prepare') {
        const rest = Object.keys(body).filter(key => key !== 'requestId').sort().join(',')
        if (rest !== 'basis,configuration,directory,instruction,owner') throw new Error('Authoring work prepare --input requires exactly instruction, basis, directory, owner and configuration')
        command = { action: `${prefix}prepare`, projectId: String(projectId), teamId: String(values.team), requestId, instruction: body.instruction, basis: body.basis, directory: body.directory, owner: body.owner, configuration: body.configuration } as WorkflowAuthoringWorkCommand | SharedAuthoringWorkCommand
      } else if (values.kind === 'start' || values.kind === 'reconcile') {
        if (Object.keys(body).some(key => key !== 'requestId')) throw new Error(`Authoring work ${values.kind} does not accept additional --input fields`)
        command = { action: `${prefix}${values.kind}`, projectId: String(projectId), teamId: String(values.team), requestId } as WorkflowAuthoringWorkCommand | SharedAuthoringWorkCommand
      } else throw new Error('Unsupported authoring work write kind')
    } else if (metadata.id === 'trial-snapshot-read') command = { action: 'trial.snapshot.read', projectId: String(values.project), teamId: String(values.team), snapshotId: String(values.snapshot) }
    else if (metadata.id === 'proposal-list') command = { action: 'proposal.list', projectId: String(values.project), teamId: String(values.team), templateId: String(values.template), ...(values.cursor !== undefined ? { cursor: String(values.cursor) } : {}) }
    else if (metadata.id === 'proposal-read') command = { action: 'proposal.read', projectId: String(values.project), teamId: String(values.team), proposalId: String(values.proposal) }
    else if (configuration && (metadata.id === 'authoring-read' || metadata.id === 'shared-authoring-read')) command = { action: 'configuration.authoring.read', requestId: configuration.locator.requestId }
    else if (metadata.id === 'authoring-read' || metadata.id === 'shared-authoring-read') command = { action: metadata.id==='shared-authoring-read'?'shared.authoring.read':'authoring.read', projectId: String(values.project), teamId: String(values.team), requestId: String(values.request) }
    else if (metadata.id === 'templates') command = { action: 'template.list', teamId: String(values.team), ...(values.project !== undefined || context && !isConfigurationInvocation(context) ? { projectId: String(values.project ?? (context && !isConfigurationInvocation(context) ? context.scope.projectId : undefined)) } : {}), ...directory }
    else if (metadata.id === 'shared-templates') command = { action: 'shared.template.list', scope: {}, ...directory }
    else if (metadata.id === 'shared-template-read') command = { action: 'shared.template.read', scope: {}, template: fixed }
    else if (metadata.id === 'template-read') command = { action: 'template.read', teamId: String(values.team), ...(values.project !== undefined || context && !isConfigurationInvocation(context) ? { projectId: String(values.project ?? (context && !isConfigurationInvocation(context) ? context.scope.projectId : undefined)) } : {}), template: fixed }
    else if (metadata.id === 'standard-read') command = { action: 'standard.read', teamId: String(values.team), template: fixed, standard: { id: String(values.standard), version: String(values['standard-version']) } }
    else if (metadata.id === 'operation') command = { action: 'operation.get', teamId: String(values.team), operationId: String(values['operation-id']) }
    else return rejected('unsupported', 'collaboration CLI command has no handler')
    if (command.action === 'shared.draft.save' || command.action === 'shared.authoring.list') checkedSharedAuthoringCommand(command)
    else if (command.action === 'draft.save' || command.action === 'authoring.list') checkedAuthoringCommand(command)
    else if (command.action.startsWith('shared.template.')) checkedSharedTemplateCommand(command)
    else if (!command.action.startsWith('configuration.') && !command.action.startsWith('authoring.work.') && !command.action.startsWith('shared.authoring.work.') && command.action !== 'definition.layout' && command.action !== 'authoring.read' && command.action !== 'shared.authoring.read') checkedCommand(command)
  } catch (error) {
    const value = error as Error & { code?: string }
    return rejected(value.code === 'ENOENT' ? 'not-found' : value.code === 'EACCES' ? 'permission-denied' : 'invalid-input', value.message)
  }
  try {
    const result = await io.call(command, context, metadata.id)
    const validation = (result as { validation?: { valid: boolean; diagnostics: unknown[] } })?.validation
    if (validation && !validation.valid) return rejected('invalid-input', JSON.stringify(validation.diagnostics))
    if ((metadata.id === 'draft-save' || metadata.id === 'shared-draft-save') && values.receipt === true) {
      const saved = result as { contractVersion?: unknown; requestId?: unknown; replayed?: unknown; draft?: { revision?: unknown; operationId?: unknown; source?: unknown; savedAt?: unknown; manifest?: WorkflowManifest } } | null
      const draft = saved?.draft, manifest = draft?.manifest, expected = loadedSource?.validation.manifest
      if (!saved || saved.contractVersion !== 1 || saved.requestId !== (context && isConfigurationInvocation(context) ? context.locator.requestId : values.request) || typeof saved.replayed !== 'boolean'
        || !draft || draft.revision !== Number(values['expected-revision']) + 1 || draft.operationId !== values['operation-id'] || draft.source !== loadedSource?.source || typeof draft.savedAt !== 'string' || !draft.savedAt
        || !manifest || !expected || canonical(manifest) !== canonical(expected)) throw new Error('Committed draft response does not match the exact request; retain the original operation ID and payload.')
      return { status: 'ok', value: { contractVersion: 1, requestId: saved.requestId, replayed: saved.replayed, draft: { revision: draft.revision, operationId: draft.operationId, savedAt: draft.savedAt, sourceSha256: manifest.source.sha256, manifestSha256: manifest.manifestSha256 } } }
    }
    if (['shared-template-read', 'template-read'].includes(metadata.id) && values.summary === true) {
      const record = result as { contractVersion: number; template: { id: string; version: string }; source: string; manifest: WorkflowManifest; revision: number; seriesRevision?: number }
      if (record?.contractVersion !== 1 || record.template?.id !== values.template || record.template.version !== values.version || !Number.isSafeInteger(record.revision) || record.revision < 1 || record.seriesRevision !== undefined && (!Number.isSafeInteger(record.seriesRevision) || record.seriesRevision < record.revision)) throw new Error('Template details do not match the requested fixed version')
      const validation = validatePinnedSource(record.source, record.manifest)
      if (!validation.valid) throw new Error('Template details contain an invalid fixed definition')
      const manifest = validation.manifest
      return { status: 'ok', value: { contractVersion: 1, template: record.template, revision: record.revision, ...(record.seriesRevision === undefined ? {} : { seriesRevision: record.seriesRevision }), title: manifest.title, taskTypes: manifest.taskTypes,
        nodes: manifest.nodes.map(node => {
          const standard = manifest.standards.find(value => value.id === node.standard.id && value.version === node.standard.version)!
          return { id: node.id, title: node.title, join: node.join, purpose: standard.purpose, roles: standard.roles, inputs: standard.inputs, outputs: standard.outputs, configuration: standard.configuration, inputBindings: node.inputs, configurationValues: node.configuration, guidance: standard.guidance, completion: standard.completion, confirmation: standard.confirmation }
        }), edges: manifest.edges } }
    }
    return { status: 'ok', value: result }
  } catch (error) {
    const value = error as Error & { status?: number }
    if (value.status === 400 || value.status === 422) return rejected('invalid-input', value.message)
    if (value.status === 401 || value.status === 403) return rejected('permission-denied', value.message)
    if (value.status === 404) return rejected('not-found', value.message)
    if (value.status === 409) return rejected('revision-conflict', value.message)
    return { status: 'unknown', error: { code: 'result-unknown', message: value.message } }
  }
}

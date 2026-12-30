// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface TemplateDirectoryQuery { query?: string; offset?: number; limit?: number; versions?: 'current' | 'all'; taskType?: string }
export function checkedTemplateDirectoryQuery(value: TemplateDirectoryQuery): void {
  if (value.query !== undefined && (typeof value.query !== 'string' || !value.query.trim() || value.query !== value.query.trim() || value.query.length > 240 || value.query.includes('\0'))
    || value.taskType !== undefined && (typeof value.taskType !== 'string' || !value.taskType.trim() || value.taskType.length > 128 || value.taskType.includes('\0'))
    || value.offset !== undefined && (!Number.isSafeInteger(value.offset) || value.offset < 0)
    || value.limit !== undefined && (!Number.isSafeInteger(value.limit) || value.limit < 1 || value.limit > 50)
    || value.versions !== undefined && !['current', 'all'].includes(value.versions)) throw new Error('invalid template directory query')
}
export const hasTemplateDirectoryQuery = (value: TemplateDirectoryQuery): boolean => ['query', 'offset', 'limit', 'versions', 'taskType'].some(key => Object.hasOwn(value, key))

export const COLLABORATION_WORKFLOW_CONTRACT = 1 as const
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export interface VersionRef { id: string; version: string }
export interface FieldSpec { type: 'string' | 'number' | 'boolean' | 'object' | 'array'; required: boolean; description: string; resourceType?: { id: string; version: string; digest: string } }
export interface NodeDeliverableSpec {
  key: string
  name: string
  kind: 'material'
  required: boolean
  waivable?: boolean
  description: string
}
export interface NodeStandard extends VersionRef {
  nodeType?: 'task-analysis'
  purpose: string
  roles: { responsible: string[]; participants: string[]; confirmers: string[] }
  inputs: Record<string, FieldSpec>
  outputs: Record<string, FieldSpec>
  deliverables?: NodeDeliverableSpec[]
  configuration: Record<string, FieldSpec>
  guidance: string[]
  completion: string[]
  confirmation: string[]
  display: { icon: string; fields: string[] }
}
export interface WorkflowNode {
  id: string
  title: string
  standard: VersionRef
  configuration: Record<string, Json>
  join: 'all' | 'any'
  inputs: Record<string, { kind: 'task'; field: string } | { kind: 'node'; nodeId: string; output: string } | { kind: 'resource'; resourceId: string; version: number; digest: string; type: {id:string;version:string;digest:string}; sections: string[] }>
}
export interface WorkflowEdge {
  id: string
  from: string
  to: string
  kind: 'dependency' | 'information' | 'conditional' | 'rework'
  condition?: { nodeId: string; output: string; equals: Json }
  label: string
}
export interface WorkflowDefinition {
  schemaVersion: 1
  id: string
  title: string
  taskTypes: string[]
  standards: NodeStandard[]
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
}
export interface FlatWorkflowNode {
  id: string
  title: string
  nodeType?: 'task-analysis'
  purpose?: string
  join?: 'all' | 'any'
  roles?: { responsible?: string[]; participants?: string[]; confirmers?: string[] }
  inputs?: Record<string, FieldSpec>
  outputs?: Record<string, FieldSpec>
  deliverables?: NodeDeliverableSpec[]
  configuration?: Record<string, FieldSpec>
  guidance?: string[]
  completion?: string[]
  confirmation?: string[]
  display?: { icon?: string; fields?: string[] }
}
export interface FlatWorkflowDefinition {
  schemaVersion?: 1 | 2
  id: string
  title: string
  category?: string
  taskTypes?: string[]
  nodes: FlatWorkflowNode[]
  edges: WorkflowEdge[]
}
export interface ProjectTemplateFlowSummary {
  nodes: Array<{ id: string; title: string }>
  edges: Array<{ from: string; to: string; kind: WorkflowEdge['kind']; label?: string }>
}
export interface ProjectTemplateSummary {
  projectId: string
  id: string
  title: string
  category?: string
  isDefault: boolean
  latestRevision: number
  manifestSha256?: string
  flow?: ProjectTemplateFlowSummary
  deletedAt: string | null
  updatedBy: string
  updatedAt: string
}
export interface ProjectTemplateRevision {
  contractVersion: 1
  projectId: string
  id: string
  title: string
  category?: string
  isDefault: boolean
  revision: number
  deletedAt: string | null
  source: string
  manifest: WorkflowManifest
  digest: string
  publishedBy: string
  publishedAt: string
}
export interface Diagnostic { code: string; path: string; message: string; nodeId?: string; line?: number; column?: number }
export interface WorkflowManifest extends WorkflowDefinition { source: { language: 'collaboration-ts-v1'; sha256: string }; manifestSha256: string }
export type ValidationResult = { valid: true; diagnostics: []; manifest: WorkflowManifest } | { valid: false; diagnostics: Diagnostic[] }
export interface EditResult {
  contractVersion: 1
  baseRevision: number
  validation: ValidationResult
  changes: { retained: string[]; added: string[]; removed: string[]; replaced: Array<{ nodeId: string; before: VersionRef; after: VersionRef }>; changed: string[]; relationshipsChanged: boolean; standardsChanged: VersionRef[] }
}
export interface PublishedTemplate {
  contractVersion: 1
  teamId: string
  projectId?: string
  template: VersionRef
  revision: number
  source: string
  manifest: WorkflowManifest
  builtin?: boolean
  publishedBy: string
  publishedAt: string
}
export interface DraftTrialSnapshot {
  contractVersion: 1; projectId: string; teamId: string; snapshotId: string; operationId: string
  source: string; manifest: WorkflowManifest; createdBy: string; createdAt: string
}
export interface WorkflowProposal {
  contractVersion: 1; projectId: string; teamId: string; proposalId: string; createdBy: string; createdAt: string
  template: VersionRef; expectedRevision: number; basisSha256: string; source: string; manifest: WorkflowManifest
}
export type WorkflowCommand =
  | { action: 'proposal.submit'; projectId: string; teamId: string; proposalId: string; operationId: string; template: VersionRef; expectedRevision: number; basisSha256: string; source: string; manifest: WorkflowManifest }
  | { action: 'proposal.list'; projectId: string; teamId: string; templateId: string; cursor?: string }
  | { action: 'proposal.read'; projectId: string; teamId: string; proposalId: string }
  | { action: 'trial.snapshot.create'; projectId: string; teamId: string; snapshotId: string; operationId: string; source: string; manifest: WorkflowManifest }
  | { action: 'trial.snapshot.read'; projectId: string; teamId: string; snapshotId: string }
  | { action: 'definition.validate'; source: string; manifest?: WorkflowManifest }
  | { action: 'definition.edit'; baseRevision: number; before: WorkflowManifest; source: string }
  | ({ action: 'template.list'; teamId: string; projectId?: string } & TemplateDirectoryQuery)
  | { action: 'operation.get'; teamId: string; projectId?: string; operationId: string }
  | { action: 'template.authoring-access'; teamId: string; projectId: string; templateId: string }
  | { action: 'template.read'; teamId: string; projectId?: string; template: VersionRef }
  | { action: 'standard.read'; teamId: string; projectId?: string; template: VersionRef; standard: VersionRef }
  | { action: 'template.publish'; teamId: string; projectId?: string; template: VersionRef; expectedRevision: number; operationId: string; source: string; manifest: WorkflowManifest }
  | { action: 'project.template.list'; projectId: string; teamId?: string; includeDeleted?: boolean; query?: string }
  | { action: 'project.template.read'; projectId: string; teamId?: string; templateId: string; revision?: number }
  | { action: 'project.template.publish'; projectId: string; teamId?: string; source: string; expectedRevision?: number; operationId?: string; setDefault?: boolean; category?: string }
  | { action: 'project.template.delete'; projectId: string; teamId?: string; templateId: string; expectedRevision?: number; clearDefault?: boolean; operationId?: string }
  | { action: 'project.template.set-default'; projectId: string; teamId?: string; templateId: string; operationId?: string }

export function checkedCommand(value: unknown): WorkflowCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('workflow command must be an object')
  const v = value as Record<string, unknown>
  if ('projectId' in v && v.projectId !== undefined && (typeof v.projectId !== 'string' || !v.projectId || v.projectId.length > 128)) throw new Error('invalid projectId')
  const text = (key: string) => { if (typeof v[key] !== 'string' || !v[key] || (v[key] as string).length > (key === 'source' ? 262144 : 128)) throw new Error(`invalid ${key}`) }
  const optText = (key: string, max = 128) => { if (v[key] !== undefined && (typeof v[key] !== 'string' || !v[key] || (v[key] as string).length > max)) throw new Error(`invalid ${key}`) }
  const optBool = (key: string) => { if (v[key] !== undefined && typeof v[key] !== 'boolean') throw new Error(`invalid ${key}`) }
  const ref = (key: string) => { const r = v[key] as VersionRef; if (!r || typeof r.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(r.id) || typeof r.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(r.version)) throw new Error(`invalid ${key}`) }
  const rev = (key: string) => { if (!Number.isSafeInteger(v[key]) || (v[key] as number) < 0) throw new Error(`invalid ${key}`) }
  const optRev = (key: string, min = 0) => { if (v[key] !== undefined && (!Number.isSafeInteger(v[key]) || (v[key] as number) < min)) throw new Error(`invalid ${key}`) }
  switch (v.action) {
    case 'proposal.submit': text('projectId'); text('teamId'); text('proposalId'); text('operationId'); if (v.proposalId !== v.operationId) throw new Error('proposal operation must use the same identity'); ref('template'); rev('expectedRevision'); text('source'); if (typeof v.basisSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(v.basisSha256) || !v.manifest) throw new Error('invalid proposal basis'); break
    case 'proposal.list': text('projectId'); text('teamId'); text('templateId'); if (v.cursor !== undefined) text('cursor'); break
    case 'proposal.read': text('projectId'); text('teamId'); text('proposalId'); break
    case 'definition.validate': text('source'); break
    case 'definition.edit': text('source'); rev('baseRevision'); if (!v.before) throw new Error('before is required'); break
    case 'trial.snapshot.create': text('projectId'); text('teamId'); text('snapshotId'); text('operationId'); text('source'); if (!v.manifest) throw new Error('manifest is required'); break
    case 'trial.snapshot.read': text('projectId'); text('teamId'); text('snapshotId'); break
    case 'template.list': text('teamId'); checkedTemplateDirectoryQuery(v); break
    case 'operation.get': text('teamId'); text('operationId'); break
    case 'standard.read': ref('standard'); ref('template'); text('teamId'); break
    case 'template.authoring-access': text('projectId'); text('teamId'); text('templateId'); break
    case 'template.read': ref('template'); text('teamId'); break
    case 'template.publish': text('teamId'); text('operationId'); text('source'); ref('template'); rev('expectedRevision'); if (!v.manifest) throw new Error('manifest is required'); break
    case 'project.template.list': text('projectId'); optText('teamId'); optBool('includeDeleted'); optText('query', 240); break
    case 'project.template.read': text('projectId'); optText('teamId'); text('templateId'); optRev('revision', 1); break
    case 'project.template.publish': text('projectId'); optText('teamId'); text('source'); optRev('expectedRevision', 0); optText('operationId'); optBool('setDefault'); optText('category', 128); break
    case 'project.template.delete': text('projectId'); optText('teamId'); text('templateId'); optRev('expectedRevision', 1); optBool('clearDefault'); optText('operationId'); break
    case 'project.template.set-default': text('projectId'); optText('teamId'); text('templateId'); optText('operationId'); break
    default: throw new Error('unsupported collaboration workflow action')
  }
  const allowed: Record<string, string[]> = {
    'template.authoring-access': ['action', 'teamId', 'projectId', 'templateId'],
    'proposal.submit': ['action', 'projectId', 'teamId', 'proposalId', 'operationId', 'template', 'expectedRevision', 'basisSha256', 'source', 'manifest'],
    'proposal.list': ['action', 'projectId', 'teamId', 'templateId', 'cursor'],
    'proposal.read': ['action', 'projectId', 'teamId', 'proposalId'],
    'trial.snapshot.create': ['action', 'projectId', 'teamId', 'snapshotId', 'operationId', 'source', 'manifest'],
    'trial.snapshot.read': ['action', 'projectId', 'teamId', 'snapshotId'],
    'definition.validate': ['action', 'source', 'manifest'],
    'definition.edit': ['action', 'baseRevision', 'before', 'source'],
    'template.list': ['action', 'teamId', 'query', 'offset', 'limit', 'versions', 'taskType'],
    'operation.get': ['action', 'teamId', 'operationId'],
    'template.read': ['action', 'teamId', 'template'],
    'standard.read': ['action', 'teamId', 'template', 'standard'],
    'template.publish': ['action', 'teamId', 'template', 'expectedRevision', 'operationId', 'source', 'manifest'],
    'project.template.list': ['action', 'projectId', 'teamId', 'includeDeleted', 'query'],
    'project.template.read': ['action', 'projectId', 'teamId', 'templateId', 'revision'],
    'project.template.publish': ['action', 'projectId', 'teamId', 'source', 'expectedRevision', 'operationId', 'setDefault', 'category'],
    'project.template.delete': ['action', 'projectId', 'teamId', 'templateId', 'expectedRevision', 'clearDefault', 'operationId'],
    'project.template.set-default': ['action', 'projectId', 'teamId', 'templateId', 'operationId'],
  }
  for (const key of Object.keys(v)) if (!(key === 'projectId' && ['template.list', 'operation.get', 'template.read', 'standard.read', 'template.publish'].includes(String(v.action))) && !allowed[String(v.action)].includes(key)) throw new Error(`unknown command field ${key}`)
  return v as unknown as WorkflowCommand
}

export type WorkflowClientCommand = WorkflowCommand
  | { action: 'authoring.read'; projectId: string; teamId: string; requestId: string }
  | { action: 'source.load'; path: string }
  | { action: 'definition.layout'; source: string; manifest?: WorkflowManifest }
export interface WorkflowDiagram { positions: Record<string, { x: number; y: number }>; width: number; height: number }

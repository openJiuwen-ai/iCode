// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ExternalRecordSummary, ExternalSourceFacet, ExternalSourceFacetTone } from '../../../../../framework/shared/plugin-contracts/external-records.js';
import type { UiRequestIdentity } from './contract.js';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
interface SourceSelection {
  connectionId: string;
  sourceRef: { provider: 'github' | 'codehub' | 'gitcode'; instance: string; repositoryId: string; kind: 'issue' | 'pull-request'; number: number };
}
interface NodeDeliverableSpec {
  key: string;
  name: string;
  kind: 'material';
  required: boolean;
  waivable?: boolean;
  description: string;
}
interface ExperienceFieldSpec {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';
  required: boolean;
  description: string;
  resourceType?: { id: string; version: string; digest: string };
}
interface WorkflowNodeStandardShape {
  id: string;
  version: string;
  nodeType?: 'task-analysis';
  purpose: string;
  roles: { responsible: string[]; participants: string[]; confirmers: string[] };
  inputs: Record<string, ExperienceFieldSpec>;
  outputs: Record<string, ExperienceFieldSpec>;
  deliverables?: NodeDeliverableSpec[];
  configuration: Record<string, ExperienceFieldSpec>;
  guidance: string[];
  completion: string[];
  confirmation: string[];
  display: { icon: string; fields: string[] };
}
interface WorkflowManifest {
  schemaVersion: 1;
  id: string;
  title: string;
  taskTypes: string[];
  standards: WorkflowNodeStandardShape[];
  nodes: Array<{
    id: string;
    title: string;
    standard: { id: string; version: string };
    configuration: Record<string, Json>;
    join: 'all' | 'any';
    inputs: Record<string, { kind: 'task'; field: string } | { kind: 'node'; nodeId: string; output: string } | { kind: 'resource'; resourceId: string; version: number; digest: string; type: { id: string; version: string; digest: string }; sections: string[] }>;
  }>;
  edges: Array<{
    id: string;
    from: string;
    to: string;
    kind: 'dependency' | 'information' | 'conditional' | 'rework';
    condition?: { nodeId: string; output: string; equals: Json };
    label: string;
  }>;
  source: { language: 'collaboration-ts-v1'; sha256: string };
  manifestSha256: string;
}
type TaskDeliveryDateState = 'overdue' | 'today' | 'this-week' | 'unscheduled';
interface TaskProjection {
  status: 'not-started' | 'in-progress' | 'completed' | 'cancelled';
}
interface TaskExternalSourceProjection {
  providerId: string;
  providerName: string;
  kind: string;
  externalKey: string;
  identityKey: string;
  url: string;
  externalState?: string;
  externalStateTone?: ExternalSourceFacetTone;
  facets: ExternalSourceFacet[];
  observedAt: string;
}
interface SourceMappingHints {
  priority?: 'p0' | 'p1' | 'p2' | 'p3';
  deliveryDate?: string;
  labels?: string[];
  typeKey?: string;
}
type TaskTemplateRef = { id: string; manifestSha256: string; nodeMapping: Array<{ templateNodeId: string; nodeId: string }> } & (
  | { kind?: never; version: string }
  | { kind: 'shared'; version: string }
  | { kind: 'project'; version: string }
  | { kind: 'draft-snapshot'; snapshotId: string }
);
export interface TaskTrialRestart {
  sourceTaskId: string;
  sourceNodeId: string;
  sourceFlowRevision: number;
  sourceRequirementRevision: number;
  adoptedInputs: string[];
  adoptedResults: Array<{ nodeId: string; resultId: string; version: 1 }>;
}
export interface TaskTrialFile {
  reference: { kind: 'task-material'; scope: { projectId: string; taskId: string }; materialId: string; version: number };
  name: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
}
export interface TaskTrialBasis {
  restart?: TaskTrialRestart;
  participantIds: string[];
  materials: string[];
  materialFiles?: TaskTrialFile[];
  files?: TaskTrialFile[];
  directory: { bindingId: string; expectedRevision: number; selectionRevision: number } | null;
}

export type ExperienceOverviewCardId = 'my-work' | 'task-summary' | 'quality' | 'environments' | 'domains' | 'ai-guide';
export interface ExperienceOverviewConfig {
  cards?: Array<{ id: ExperienceOverviewCardId; enabled: boolean }>;
  checklistDismissed?: boolean;
}
export type WorkflowNodeStandard = WorkflowManifest['standards'][number];
export type ExperiencePage = "testing" | "environments" | 'overview' | 'ai-guide' | 'blueprint' | 'architecture' | 'tasks' | 'workspace' | 'sessions' | 'templates' | 'settings';
export type ExperienceAccess = 'owner' | 'member' | 'public';
export type ExperienceScene = 'normal' | 'empty' | 'loading' | 'error' | 'conflict' | 'session-unavailable';
export interface ExperienceMember { id: string; name: string; username?: string; employeeNumber?: string; department?: string }
export interface ExperienceProject {
  id: string; name: string; description: string; teamId: string; teamName: string;
  repositories?: Array<{ repositoryId: string; identity: string; remoteUrl?: string }>; repository: string; repositoryUrl: string; ownerId: string; isPublic: boolean; localPath: string;
}
export type ICodeScope = { kind: 'project' } | { kind: 'task'; taskId: string } | { kind: 'node'; taskId: string; nodeId: string };
export interface ExperienceBlueprintFlowStep {
  key: string;
  title: string;
  summary?: string;
  domains: Array<{ key: string; title: string }>;
}
export interface ExperienceBlueprintFlow {
  key: string;
  title: string;
  summary?: string;
  steps: ExperienceBlueprintFlowStep[];
}
export interface ExperienceAiReadinessItem {
  key: 'workflow' | 'blueprint' | 'quality' | 'environments' | 'sessions';
  label: string;
  status: 'ready' | 'pending';
  detail: string;
  targetPage: ExperiencePage;
}
export interface ExperienceTaskFilter {
  preset?: 'active' | 'mine' | 'triage' | 'done';
  statuses?: Array<TaskProjection['status']>;
  deliveryDateState?: TaskDeliveryDateState;
  ownerIds?: Array<string | 'unassigned'>;
  domainKeys?: string[];
}
export interface ProjectOverviewConfigState {
  projectId?: string;
  saving?: boolean;
  error?: string;
  savedAt?: number;
}
export interface ProjectExperienceInput {
  requestIdentity?: UiRequestIdentity;
  schema: 'project-experience-v1'; project: ExperienceProject; actor: ExperienceMember;
  members: ExperienceMember[]; access: ExperienceAccess; page: ExperiencePage; scene: ExperienceScene;
  taskId?: string; nodeId?: string;
  blueprintFlows?: ExperienceBlueprintFlow[];
  aiReadiness?: ExperienceAiReadinessItem[];
  capabilities?: string[];
  primaryRepositoryId?: string;
  hasBlueprint?: boolean;
  overviewConfig?: ExperienceOverviewConfig;
  overviewConfigState?: ProjectOverviewConfigState;
  localPathDiagnostic?: string;
  taskFilterRequest?: { id: number; projectId: string; filter: ExperienceTaskFilter };
  templateTrial?: boolean;
  command?: { id: number; type: 'icode'; scope: ICodeScope; mode?: 'default' | 'new' } | { id: number; type: 'sessions' | 'create-task' };
}
export type ProjectExperienceIntent =
  | { type: 'experience.navigate'; page: ExperiencePage; taskId?: string; nodeId?: string; templateId?: string; templateVersion?: string; taskFilter?: ExperienceTaskFilter; domain?: string; guideQuery?: string }
  | { type: 'experience.selection'; taskId: string; nodeId?: string; title: string }
  | { type: 'experience.configure-path'; mode?: 'new'; purpose?: 'launch-icode' | 'configure-only' }
  | { type: 'experience.overview-config'; config: ExperienceOverviewConfig }
  | { type: 'experience.overview-config-clear-error' };

export interface ExperienceSource {
  synchronized?: { externalVersion: string; digest: string };
  enterprise?: SourceSelection;
  adopted?: { linkId: string; externalVersion: string; digest: string; scope: string; reason: string };
  id: string; provider: string; kind: string; title: string; state: string; url: string; body: string;
}
export interface SourcePickerInput {
  repositories?: ExperienceProject['repositories'];
  requestIdentity?: UiRequestIdentity;
  schema: 'project-source-picker-v1'; projectId: string; teamId: string; readonly: boolean;
  taskRefs: Array<{ sourceId: string; taskId: string; title: string }>;
}
export type SourcePickerIntent = { type: 'source.selected'; sources: ExperienceSource[] }
  | { type: 'source.open-task'; taskId: string };

export interface TaskLinkMaterial {
  materialId: string;
  title: string;
  url: string;
  author: string;
  at: string;
  removable?: boolean;
}

export interface TaskExternalLinkCandidate {
  title: string;
  url: string;
}

export interface TaskExternalRecordsInput {
  schema: 'task-external-records-v1';
  requestIdentity?: UiRequestIdentity;
  projectId: string;
  teamId: string;
  taskId: string;
  readonly: boolean;
  links: TaskLinkMaterial[];
  mode?: 'task-materials' | 'project-import';
  existingSources?: Array<{ identityKey: string; taskId: string; title: string }>;
}

export interface TaskExternalImportCandidate {
  title: string;
  externalSource: TaskExternalSourceProjection;
  mappingHints?: SourceMappingHints;
}

export type TaskExternalRecordsIntent =
  | {
      type: 'task.materials.link';
      items: TaskExternalLinkCandidate[];
    }
  | {
      type: 'task.materials.unlink';
      materialIds: string[];
    }
  | {
      type: 'task.external.import';
      items: TaskExternalImportCandidate[];
    }
  | {
      type: 'task.external.open';
      taskId: string;
    };

export function normalizeTaskMaterialLinkUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !URL.canParse(trimmed)) return null;
  const parsed = new URL(trimmed);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
  return parsed.href;
}

export function sanitizeTaskMaterialTitle(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[\p{Cc}\p{Cs}]/gu, ' ').replace(/\s+/g, ' ').trim();
  const base = cleaned || fallback.trim();
  return base.length <= 255 ? base : `${base.slice(0, 254)}…`;
}

export function buildTaskExternalSourceProjection(input: {
  providerId: string;
  providerName: string;
  sourceKey: string;
  kind?: string;
  item: ExternalRecordSummary;
  observedAt?: string;
}): TaskExternalSourceProjection {
  const facets: ExternalSourceFacet[] = input.item.facets ? [...input.item.facets] : [];
  if (!facets.length && input.item.badge?.text) {
    facets.push({
      key: 'badge',
      label: '标记',
      kind: 'badge',
      value: input.item.badge.text,
      tone: input.item.badge.tone,
      showInList: true,
      filterable: true,
    });
  }
  const safeUrl = normalizeTaskMaterialLinkUrl(input.item.url);
  if (!safeUrl) throw new Error('外部记录链接无效');
  return {
    providerId: input.providerId.trim(),
    providerName: input.providerName.trim(),
    kind: (input.kind ?? 'record').trim(),
    externalKey: input.item.key.trim(),
    identityKey: JSON.stringify([input.providerId.trim(), input.sourceKey.trim(), input.item.key.trim()]),
    url: safeUrl,
    ...(input.item.status?.trim() ? { externalState: input.item.status.trim() } : {}),
    ...(input.item.badge?.tone ? { externalStateTone: input.item.badge.tone } : {}),
    facets,
    observedAt: input.observedAt ?? new Date().toISOString(),
  };
}

export interface ExperienceWorkflowNode {
  nodeType?: 'task-analysis';
  id: string; title: string; instructions: string; role: string; join?: 'all' | 'any';
  inputs?: string; outputs?: string; deliverables?: NodeDeliverableSpec[]; completion?: string; confirmation?: string;
}
export interface ExperienceWorkflowEdge { id?: string; label?: string; from: string; to: string; kind: 'dependency' | 'information' | 'conditional' | 'rework'; condition?: { nodeId: string; output: string; equals: Json } }
export interface ExperienceWorkflow {
  id: string; version: string; title: string; taskTypes: string[];
  description: string; nodes: ExperienceWorkflowNode[]; edges: ExperienceWorkflowEdge[];
}
export interface WorkflowLibraryInput {
  requestIdentity?: UiRequestIdentity;
  schema: 'project-workflow-library-v1'; projectId: string; teamId: string;
  access: ExperienceAccess; actor: ExperienceMember; purpose: 'manage' | 'select' | 'edit-instance';
  taskId?: string; nodeId?: string; templateId?: string; templateVersion?: string;
  project?: ExperienceProject; members?: ExperienceMember[]; scene?: ExperienceScene;
  current?: ExperienceWorkflow;
}
export type WorkflowLibraryIntent =
  | { type: 'workflow.apply'; workflow: ExperienceWorkflow; template?: TaskTemplateRef; manifest?: WorkflowManifest }
  | { type: 'workflow.propose'; workflow: ExperienceWorkflow }
  | { type: 'workflow.icode'; title: string };

export function projectExperienceInput(value: unknown): ProjectExperienceInput {
  if (!value || typeof value !== 'object' || (value as ProjectExperienceInput).schema !== 'project-experience-v1') throw new Error('项目 UX 上下文无效');
  const input = value as ProjectExperienceInput;
  if (!input.project?.id || !input.actor?.id || !Array.isArray(input.members) || !['owner', 'member', 'public'].includes(input.access) || !['overview', 'tasks', 'workspace', 'templates', 'settings'].includes(input.page)) throw new Error('项目 UX 上下文不完整');
  return input;
}

export interface WorkflowTrialInput {
  schema: 'project-workflow-trial-v1'; project: ExperienceProject; access: ExperienceAccess;
  actor: ExperienceMember; members: ExperienceMember[]; scene: ExperienceScene;
  workflow: ExperienceWorkflow; trialId: string; templateId: string; basis: string;
  requirement: string; materials: string[]; participantIds: string[]; localPath: string;
  restart?: { nodeId: string; sourceTrialId: string; adoptedInputs: string[]; adoptedResults: Array<{nodeId: string; resultId: string}> };
}
export type WorkflowTrialIntent =
  | { type: 'trial.selected'; trialId: string }
  | { type: 'trial.changed'; trialId: string; status: string; workflow: ExperienceWorkflow }
  | { type: 'trial.adopt'; trialId: string; workflow: ExperienceWorkflow }
  | { type: 'trial.rerun'; trialId: string; nodeId?: string; workflow: ExperienceWorkflow; adoptedInputs: string[]; adoptedResults: Array<{nodeId: string; resultId: string}> }
  | { type: 'experience.configure-path' };

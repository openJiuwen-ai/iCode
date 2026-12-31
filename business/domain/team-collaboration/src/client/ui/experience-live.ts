// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { applicabilityBasis, applicabilityProjection, conditionAssessments, type ApplicabilityBasis } from "./experience-applicability-model.js";
import { ExperienceMaterials } from "./experience-materials.js";
import { openExperienceEditing, type ExperienceEditing } from './experience-edit-session.js';
import { createVisibilityAwarePoller, isDocumentHidden, type UiMountContext, type VisibilityAwarePoller, type VisibilityDocumentLike } from '@icode-teams/plugin-sdk/ui';
import { contextIdentity, ownerCall, ProjectRequestError, KnownWriteFailure, record } from '@icode-teams/plugin-sdk/ui/workspace';
import type { ExperienceWorkflow, ProjectExperienceInput } from '@icode-teams/plugin-sdk/ui/workspace';
import { checkedTaskFlow, checkedTaskKernelCommand, isTaskWriteNotStarted, type DeliverableWaiver, type TaskAttributesUpdateInput, type TaskExternalImportInput, type TaskFacetsSummary, type TaskImpact, type TaskImpactSelection, type TaskListFilterInput, type TaskView, type TaskProjection, type TaskListItem, type TaskListSummary, type TaskTypePreview, type TaskChangesPage } from '../../../contracts/task-kernel.js';
import { TaskReplica } from '../../../contracts/task-replica.js';
import { publishTaskSessionChanges } from './experience-events.js';
import { validateWorkflow, type ExperienceState, type PreviewDraft, type PreviewTask, type Material, type WorkStatus, type ExperienceController } from './experience-model.js';

export type ExperienceCall = (command: Record<string, unknown>) => Promise<unknown>;
type RichView = TaskView;
type Request = { requestId: string; kind: string; nodeId: string | null; roundId?: string | null; actorId: string; status: string; body: Record<string, unknown>; createdAt: string };
const text = (value: unknown) => typeof value === 'string' ? value : '';
const canonicalResultRefs = (value: unknown): string | null => {
  if (!Array.isArray(value)) return null;
  const refs: string[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const entry = item as { resultId?: unknown; version?: unknown };
    if (typeof entry.resultId !== 'string' || !entry.resultId) return null;
    if (typeof entry.version !== 'number' || !Number.isSafeInteger(entry.version) || entry.version < 1) return null;
    refs.push(`${entry.resultId}@${entry.version}`);
  }
  return refs.sort().join('\0');
};
const peopleMap = (value: unknown): Record<string, string> => {
  if (!Array.isArray(value)) return {};
  const map: Record<string, string> = {};
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as { id?: unknown; username?: unknown; displayName?: unknown };
    if (typeof entry.id !== 'string' || !entry.id) continue;
    const name = [entry.displayName, entry.username].find((field): field is string => typeof field === 'string' && field.trim() !== '');
    if (name) map[entry.id] = name.trim();
  }
  return map;
};
const impactSelections = (value: unknown): TaskImpactSelection[] => {
  if (!Array.isArray(value)) return [];
  const items: TaskImpactSelection[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as { nodeId?: unknown; impact?: unknown };
    if (typeof entry.nodeId === 'string' && (entry.impact === 'keep' || entry.impact === 'recheck' || entry.impact === 'new-round')) {
      items.push({ nodeId: entry.nodeId, impact: entry.impact });
    }
  }
  return items;
};
const array = (value: unknown): Record<string, unknown>[] => { if (!Array.isArray(value)) throw new Error('业务响应缺少列表'); return value.map(record); };
export function orderActiveFlowNodes(view: RichView): RichView['nodes'] {
  const active = view.nodes.filter(n => n.active);
  if (active.length <= 1) return active;
  const activeIds = new Set(active.map(n => n.nodeId));
  const flowIndex = new Map(view.flow.nodes.map((n, index) => [n.nodeId, index]));
  const originalIndex = new Map(active.map((n, index) => [n.nodeId, index]));
  const rank = new Map(active.map(n => [n.nodeId, 0]));
  const validEdges = (view.flow.edges ?? []).filter(
    edge => activeIds.has(edge.from) && activeIds.has(edge.to) && (edge.kind === 'dependency' || edge.kind === 'conditional'),
  );
  const indegree = new Map(active.map(n => [n.nodeId, 0]));
  for (const edge of validEdges) indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  const queue = active
    .filter(n => (indegree.get(n.nodeId) ?? 0) === 0)
    .sort((a, b) => (flowIndex.get(a.nodeId) ?? Number.MAX_SAFE_INTEGER) - (flowIndex.get(b.nodeId) ?? Number.MAX_SAFE_INTEGER) || (originalIndex.get(a.nodeId)! - originalIndex.get(b.nodeId)!))
    .map(n => n.nodeId);
  for (let i = 0; i < queue.length; i++) {
    const currentId = queue[i]!;
    for (const edge of validEdges) {
      if (edge.from !== currentId) continue;
      rank.set(edge.to, Math.max(rank.get(edge.to) ?? 0, (rank.get(currentId) ?? 0) + 1));
      const nextDeg = (indegree.get(edge.to) ?? 1) - 1;
      indegree.set(edge.to, nextDeg);
      if (nextDeg === 0) queue.push(edge.to);
    }
  }
  return [...active].sort((a, b) =>
    (rank.get(a.nodeId) ?? 0) - (rank.get(b.nodeId) ?? 0)
    || (flowIndex.get(a.nodeId) ?? Number.MAX_SAFE_INTEGER) - (flowIndex.get(b.nodeId) ?? Number.MAX_SAFE_INTEGER)
    || (originalIndex.get(a.nodeId)! - originalIndex.get(b.nodeId)!),
  );
}
const id = () => crypto.randomUUID();
const status = (value: string): WorkStatus => value === 'not-applicable' ? '不适用' : value === 'completed' ? '已完成' : value === 'in-progress' || value === 'recheck' ? '进行中' : '待开始';
const taskTypeName = (task: TaskProjection) => { if (typeof task.typeName !== 'string' || !task.typeName.trim()) throw new Error('任务缺少已采用的类型名称'); if (task.displayTypeName !== undefined && (typeof task.displayTypeName !== 'string' || !task.displayTypeName.trim())) throw new Error('任务当前模板名称无效'); return task.displayTypeName ?? task.typeName; };
const emptyTask = (task: TaskProjection & { activeNodeOwnerIds?: string[] }): PreviewTask => ({ id: task.taskId, displayKey: task.displayKey, revision: task.revision, sourceHistory: task.sourceHistory, serverStatus: status(task.status), purpose: task.purpose, title: task.title, type: taskTypeName(task), typeKey: task.typeKey, owner: task.ownerId ?? '', ...(task.activeNodeOwnerIds?.length ? { activeNodeOwnerIds: task.activeNodeOwnerIds } : {}), priority: task.priority ?? null, deliveryDate: task.deliveryDate ?? null, labels: task.labels ?? [], primaryDomain: task.primaryDomain ?? null, relatedDomains: task.relatedDomains ?? [], ...(task.externalSource ? { externalSource: task.externalSource } : {}), updatedAt: task.updatedAt, createdAt: task.createdAt, lifecycle: task.status === 'cancelled' ? 'cancelled' : 'active', requirements: [], workflow: { id: task.taskId, version: String(task.flowRevision), title: '任务流程', description: '', taskTypes: [], nodes: [], edges: [] }, nodes: [], sources: [], materials: [], events: [], ...(task.status === 'completed' ? { completedAt: task.updatedAt } : {}) });
const readSequence = (value: unknown): number => { if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error('任务统计读取序号无效'); return Number(value); };
const checkedSummary = (raw: unknown): TaskListSummary => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('任务缺少服务端统计');
  const summary = record(raw);
  for (const key of ['activeRequiredNodeCount', 'completedRequiredNodeCount', 'notApplicableRequiredNodeCount', 'resultCount'] as const) {
    if (!Number.isSafeInteger(summary[key]) || Number(summary[key]) < 0) throw new Error('任务统计格式无效');
  }
  if (Number(summary.completedRequiredNodeCount) + Number(summary.notApplicableRequiredNodeCount) > Number(summary.activeRequiredNodeCount)) throw new Error('任务节点统计不一致');
  return summary as unknown as TaskListSummary;
};
const checkedListItem = (raw: Record<string, unknown>): TaskListItem => {
  checkedSummary(raw.summary);
  readSequence(raw.readSequence);
  return raw as unknown as TaskListItem;
};

const SNAPSHOT_REQUIRED_PATTERN = /snapshot-required|obtain a new snapshot|cursor scope or authorization changed|invalid (?:sequence |page |content )?cursor|cursor is ahead of task/i;

export function isSnapshotRequiredResponse(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && (value as Record<string, unknown>).contractVersion === 1
    && (value as Record<string, unknown>).snapshotRequired === true;
}

export function isSnapshotRequiredError(cause: unknown): boolean {
  if (!(cause instanceof ProjectRequestError)) return false;
  if (cause.status !== 409) return false;
  if (cause.code === 'snapshot-required') return true;
  return SNAPSHOT_REQUIRED_PATTERN.test(cause.message);
}

export function formatExperienceError(cause: unknown): string {
  return failureMessage(cause, experienceReason(cause));
}
function experienceReason(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : String(cause);
  const wrapped = raw.match(/^business request failed \((\d{3})\)(?::\s*(.*))?$/s);
  const status = cause instanceof ProjectRequestError ? cause.status : wrapped ? Number(wrapped[1]) : undefined;
  const detail = (wrapped ? wrapped[2] ?? '' : raw).trim();
  if (detail && /[\u4e00-\u9fff]/.test(detail)) return detail;
  if (cause instanceof ProjectRequestError && status === 400 && detail === 'fetch failed') {
    return '请求未能完成，请重新读取最新状态';
  }
  if (isSnapshotRequiredError(cause) || (status === 409 && SNAPSHOT_REQUIRED_PATTERN.test(detail))) {
    return '任务范围或权限已变化，请重新读取最新状态';
  }
  if (/business login is required|invalid business session/i.test(detail)) {
    return '登录状态已失效，请重新登录';
  }
  if (/permission-denied|project is not visible|membership is required|(?:task owner or )?business owner is required|node owner(?:, task owner)? or business owner is required/i.test(detail)) {
    return '当前账号无权访问该内容或执行此操作';
  }
  if (/^(?:task|node|content|request|decision|version) not found$/i.test(detail)) {
    return '任务、节点或相关内容不存在，可能已被移除';
  }
  if (/account-request-identity-changed/i.test(detail)) {
    return '当前登录账号或服务已切换，请重新读取';
  }
  if (/explicitly reopen/i.test(detail)) {
    return '任务已完结或已取消，需先重开后再修改';
  }
  if (/task or node has changed/i.test(detail)) {
    return '任务或节点已被更新，请重新读取后再试';
  }
  if (/any-join requires at least one active completed prerequisite/i.test(detail)) {
    return '任一汇聚（any-join）节点至少需要一个已完成的活跃前置节点';
  }
  if (/mixed all-join conditions require explicit flow rearrangement/i.test(detail)) {
    return '全汇聚（all-join）节点存在未满足或不适用的前置分支，请先显式调整任务流程';
  }
  if (/every possible incoming branch must be explicitly inactive/i.test(detail)) {
    return '所有前置分支均须明确处于不适用或未命中状态，才可判定本节点不适用';
  }
  if (/conditional applicability requires a new assessment after requirements or flow changes/i.test(detail)) {
    return '含条件适用性判断的节点在要求或流程变更后需重新核对或返工，不能直接保持原结论';
  }
  if (/(?:completed|decided) downstream nodes require explicit impact or reopening/i.test(detail)) {
    return '已完成的下游节点受本次变更影响，请同时为其选择影响策略或重新打开';
  }
  if (/completed node needs an explicit new prerequisite assessment/i.test(detail)) {
    return '已完成节点的前置依赖已变化，需要重新核对';
  }
  if (/impact is required for every (?:completed|decided) current node/i.test(detail)) {
    return '请为所有已完成或已判定的节点选择影响策略';
  }
  if (/at least one dependency node must be completed first/i.test(detail)) {
    return '至少需要先完成一个前置依赖节点';
  }
  if (/dependency nodes must be completed first/i.test(detail)) {
    return '请先完成所有前置依赖节点';
  }
  if (/confirm the whole task goal is achieved before completing the final required node/i.test(detail)) {
    return '完成最后一个必需节点前，请确认整个任务目标已达成；否则请先展开后续节点';
  }
  if (/an explicit (?:(?:task owner or )?business owner )?applicability decision is required/i.test(detail)) {
    return '当前节点存在条件前置，需先由任务负责人或业务 Owner 完成适用性判断';
  }
  if (/applicability decision is no longer current/i.test(detail)) {
    return '节点适用性判断已失效，请重新核对相关节点后再提交';
  }
  if (/node was explicitly determined not applicable|node is not applicable/i.test(detail)) {
    return '该节点已被判定为不适用';
  }
  if (/result does not belong to this node and round/i.test(detail)) {
    return '所选成果不属于当前节点及轮次';
  }
  if (/flow must (?:contain|have) at least one required node|flow must have a required node/i.test(detail)) {
    return '任务流程至少需要保留一个必需节点';
  }
  if (/source output already has a conflicting declared value/i.test(detail)) {
    return '来源节点的该输出字段已有不一致的声明值';
  }
  if (/conditional source is not yet decided/i.test(detail)) {
    return '条件来源节点尚未完成或判定';
  }
  if (/analysis confirmation is required/i.test(detail)) {
    return '完成该分析节点前，请先确认任务分解与后续流程方案';
  }
  if (/node is already completed/i.test(detail)) {
    return '该节点已完成';
  }
  if (wrapped) {
    if (status === 401) return '登录状态已失效，请重新登录';
    if (status === 403) return '当前账号无权访问该内容或执行此操作';
    if (status === 404) return '任务、节点或相关内容不存在，可能已被移除';
    if (status === 409) return /changed|conflict/i.test(detail) ? '任务或节点已被更新，请重新读取后再试' : '当前数据状态已变化，请重新读取后再试';
    if (status === 429) return '当前请求繁忙，请稍后重试';
    if (status !== undefined && status >= 500) return '服务暂时不可用，请稍后重试';
    return detail ? `业务请求失败（${status}）：${detail}` : `业务请求失败（${status}）`;
  }
  return raw;
}

export class LiveExperienceController {
  private state: ExperienceState = { tasks: [], selectedTask: '', selectedNode: '', tab: 'requirements', drafts: {}, lastCommand: 0, revision: 0, live: true, loading: true };
  private listeners = new Set<() => void>();
  private views = new Map<string, RichView>();
  private replicas = new Map<string, TaskReplica>();
  private summaries = new Map<string, { summary: TaskListSummary; readSequence: number }>();
  private cursors = new Map<string, string>();
  private requests = new Map<string, Request[]>();
  private inFlight = new Map<string, Promise<void>>();
  private pending?: Record<string, unknown>;
  private creation?: { taskId: string; command: Record<string, unknown>; draft: PreviewDraft; workflow: ExperienceWorkflow; committed: boolean; relationOperationId: string; sourceOperations?: Record<string, { linkId: string; operationId: string }> };
  private stopped = false;
  private accessEpoch = 0;
  private taskPageStack: Array<string | undefined> = [undefined];
  private nextTaskPage?: string;
  private listQuery: TaskListFilterInput = {};
  private listQueryRevision = 0;
  readonly live = true;
  constructor(public input: ProjectExperienceInput, readonly call: ExperienceCall, readonly materials?: ExperienceMaterials, private readonly pendingStore?: { get(): Record<string, unknown> | undefined; set(value?: Record<string, unknown>): void; getCreation?(): LiveExperienceController["creation"]; setCreation?(value: LiveExperienceController["creation"]): void }, readonly editing?: ExperienceEditing) { if (editing && !input.taskId) this.state.drafts = editing.drafts(); this.pending = pendingStore?.get(); if (this.pending) this.state.pendingOperation = text(this.pending.operationId); this.creation = pendingStore?.getCreation?.(); if (this.creation) this.state.pendingCreation = this.creation.taskId; }
  updateInput(input: ProjectExperienceInput) {
    if (input.project.id !== this.input.project.id || input.actor.id !== this.input.actor.id || input.access !== this.input.access) throw new Error('任务读取范围已变化，需要新的控制器');
    const leavingTasks = this.input.page === 'tasks' && input.page !== 'tasks';
    this.input = input;
    if (leavingTasks && Object.keys(this.listQuery).length > 0) this.listQueryRevision++;
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  getSnapshot = () => this.state;
  change = (update: (state: ExperienceState) => void) => { const next = structuredClone(this.state); update(next); next.revision++; this.state = next; for (const listener of this.listeners) listener(); };
  draft(key: string, patch: PreviewDraft, scope?: { taskId: string; nodeId: string }) { this.editing?.draft(key, patch, scope ? scope.taskId : this.input.taskId || this.state.selectedTask || undefined, scope ? scope.nodeId : this.input.nodeId || this.state.selectedNode || undefined); this.change(state => { state.drafts[key] = { ...state.drafts[key], ...patch }; }); }
  clearDraft(key: string) { this.editing?.clearDraft(key); this.change(state => { delete state.drafts[key]; }); }
  private command(action: string, taskId?: string, input?: Record<string, unknown>, nodeId?: string) { return { contractVersion: 1, action, scope: { projectId: this.input.project.id, ...(taskId ? { taskId } : {}), ...(nodeId ? { nodeId } : {}) }, ...(input ? { input } : {}) }; }
  private async read(action: string, taskId?: string, input?: Record<string, unknown>) { return record(await this.call(this.command(action, taskId, input))); }
  private async exclusive(key: string, work: () => Promise<void>) { const running = this.inFlight.get(key); if (running) return running; const promise = work().finally(() => this.inFlight.delete(key)); this.inFlight.set(key, promise); return promise; }
  private rememberSummary(taskId: string, sequence: number, summary: TaskListSummary) {
    const cached = this.summaries.get(taskId);
    if (cached && cached.readSequence > sequence) return cached;
    const current = { summary: structuredClone(summary), readSequence: sequence };
    this.summaries.set(taskId, current); return current;
  }
  private async pages(action: string, taskId: string | undefined, key: string, input: Record<string, unknown> = {}) {
    for (let restart = 0; restart < 3; restart++) {
      const items: Record<string, unknown>[] = []; let cursor: string | undefined;
      let restarted = false;
      for (let page = 0; page < 32; page++) {
        let result: Record<string, unknown>;
        try { result = await this.read(action, taskId, { ...input, limit: 100, ...(cursor ? { cursor } : {}) }); }
        catch (cause) {
          if (cursor && restart < 2 && isSnapshotRequiredError(cause)) { restarted = true; break; }
          throw cause;
        }
        items.push(...array(result[key]));
        if (!result.hasMore) return items;
        if (typeof result.nextCursor !== 'string' || !result.nextCursor || result.nextCursor === cursor) throw new Error('分页游标无效');
        cursor = result.nextCursor;
      }
      if (!restarted) throw new Error('任务记录超出本页读取范围，请缩小任务范围');
    }
    throw new Error('任务记录在分页读取期间持续变化，请稍后重新读取');
  }
  async setListQuery(nextQuery: TaskListFilterInput) {
    const cleaned = Object.fromEntries(Object.entries(nextQuery).filter(([, v]) => v !== undefined && (!Array.isArray(v) || v.length > 0))) as TaskListFilterInput;
    if (this.input.page !== 'tasks' && Object.keys(cleaned).length > 0) return;
    if (JSON.stringify(cleaned) === JSON.stringify(this.listQuery)) return;
    this.listQuery = cleaned;
    this.listQueryRevision++;
    this.taskPageStack = [undefined];
    this.nextTaskPage = undefined;
    const revision = this.listQueryRevision;
    this.change(state => {
      state.listQuery = structuredClone(cleaned);
      if (!state.tasks.length) state.loading = true;
    });
    try { await this.list(); }
    catch (error) {
      if (!this.stopped && revision === this.listQueryRevision) {
        this.change(state => { state.loading = false; state.listError = formatExperienceError(error); });
      }
      throw error;
    }
  }
  async list() {
    while (!this.stopped) {
      const targetRevision = this.listQueryRevision;
      await this.exclusive('list', async () => {
        const accessEpoch = this.accessEpoch;
        const startedRevision = this.listQueryRevision;
        const configuration = record(await this.call({ contractVersion: 1, action: 'task.configuration.effective', projectId: this.input.project.id }));
        if (configuration.contractVersion !== 1 || configuration.model !== 'project-templates' || configuration.projectId !== this.input.project.id || !Array.isArray(configuration.entries)) throw new Error('任务配置响应无效');
        const configurationTypes = configuration.entries.map(raw => { const entry = record(raw), template = record(entry.template); if (typeof entry.typeId !== 'string' || typeof entry.name !== 'string' || typeof template.version !== 'string' || entry.templateTitle !== undefined && typeof entry.templateTitle !== 'string') throw new Error('任务类型配置无效'); return { id: entry.typeId, name: entry.name, templateVersion: template.version, ...(typeof entry.templateTitle === 'string' ? { templateTitle: entry.templateTitle } : {}) }; });
        let tasks: Record<string, unknown>[] = [], next: string | undefined;
        let listedPeople: Record<string, string> = {};
        let facetsSummary: TaskFacetsSummary | undefined;
        const querySnapshot = this.input.page === 'tasks' ? structuredClone(this.listQuery) : {};
        for (let restart = 0; restart < 2; restart++) {
          tasks = []; next = undefined;
          listedPeople = {};
          facetsSummary = undefined;
          let cursor = this.taskPageStack.at(-1), restarted = false;
          for (let page = 0; page < 5; page++) {
            let result: Record<string, unknown>;
            try { result = await this.read('task.list', undefined, { purpose: 'ordinary', sortBy: 'default', ...querySnapshot, limit: 100, ...(cursor ? { cursor } : { includeFacets: true }) }); }
            catch (cause) {
              if (cursor && restart < 1 && isSnapshotRequiredError(cause)) { this.taskPageStack = [undefined]; restarted = true; break; }
              throw cause;
            }
            if (result.contractVersion !== 1) throw new Error('任务列表响应无效');
            if (page === 0 && result.facetsSummary && typeof result.facetsSummary === 'object') {
              facetsSummary = result.facetsSummary as TaskFacetsSummary;
            }
            tasks.push(...array(result.tasks));
            Object.assign(listedPeople, peopleMap(result.people));
            if (!result.hasMore) { next = undefined; break; }
            if (typeof result.nextCursor !== 'string' || !result.nextCursor || result.nextCursor === cursor) throw new Error('任务分页游标无效');
            next = result.nextCursor; cursor = next;
          }
          if (!restarted) break;
        }
        if (this.stopped || accessEpoch !== this.accessEpoch || startedRevision !== this.listQueryRevision) return;
        const listedTasks = tasks.map(raw => {
          if (raw.projectId !== this.input.project.id || typeof raw.taskId !== 'string' || !raw.taskId) throw new Error('任务列表范围无效');
          return checkedListItem(raw);
        });
        this.nextTaskPage = next;
        this.change(state => {
          if (Object.keys(listedPeople).length) state.people = { ...state.people, ...listedPeople };
          state.configurationTypes = configurationTypes;
          state.defaultTemplateId = typeof configuration.defaultTemplateId === 'string' ? configuration.defaultTemplateId : null;
          if (facetsSummary) state.facetsSummary = facetsSummary;
          const selected = this.input.page === 'workspace' ? state.tasks.find(value => value.id === (this.input.taskId || state.selectedTask)) : undefined;
          state.tasks = listedTasks.map(listed => {
            const cached = this.views.get(listed.taskId), task = cached && (cached.task.revision > listed.revision || cached.readSequence > listed.readSequence) ? cached.task : listed;
            const loaded = this.views.has(task.taskId) ? state.tasks.find(value => value.id === task.taskId) : undefined;
            const activeNodeOwnerIds = cached && (cached.task.revision > listed.revision || cached.readSequence > listed.readSequence)
              ? [...new Set(cached.nodes.filter(n => n.active && n.round.state !== 'completed' && n.round.state !== 'not-applicable' && n.ownerId).map(n => n.ownerId!))]
              : listed.activeNodeOwnerIds;
            const projection = loaded ? { ...loaded, revision: task.revision, title: task.title, type: taskTypeName(task), typeKey: task.typeKey, sourceHistory: task.sourceHistory, owner: task.ownerId ?? '', ...(activeNodeOwnerIds?.length ? { activeNodeOwnerIds } : { activeNodeOwnerIds: undefined }), priority: task.priority ?? null, deliveryDate: task.deliveryDate ?? null, labels: task.labels ?? [], primaryDomain: task.primaryDomain ?? null, relatedDomains: task.relatedDomains ?? [], ...(task.externalSource ? { externalSource: task.externalSource } : {}), updatedAt: task.updatedAt, createdAt: task.createdAt, lifecycle: task.status === 'cancelled' ? 'cancelled' as const : 'active' as const, serverStatus: status(task.status) } : emptyTask({ ...task, ...(activeNodeOwnerIds?.length ? { activeNodeOwnerIds } : {}) });
            return { ...projection, ...this.rememberSummary(task.taskId, listed.readSequence, listed.summary) };
          });
          if (selected && !state.tasks.some(task => task.id === selected.id)) state.tasks.push(selected);
          const selectedTrial = this.input.taskId ? this.views.get(this.input.taskId) : undefined;
          if (selectedTrial?.task.purpose === 'template-trial' && !state.tasks.some(task => task.id === selectedTrial.task.taskId)) { const current = this.state.tasks.find(t => t.id === selectedTrial.task.taskId); if (current) state.tasks.push(current); }
          const retained = new Set(state.tasks.map(task => task.id));
          for (const [id, read] of Object.entries(state.taskReads ?? {})) {
            if (read === 'ready' && !retained.has(id)) delete state.taskReads![id];
          }
          state.listError = undefined; state.taskPage = { hasPrevious: this.taskPageStack.length > 1, hasMore: !!next }; state.loading = false;
        });
      });
      if (this.listQueryRevision === targetRevision) return;
    }
  }
  async taskPage(direction: 'previous' | 'next') {
    await this.exclusive('task-page', async () => {
      await this.inFlight.get('list');
      const before = [...this.taskPageStack];
      if (direction === 'next') { if (!this.nextTaskPage) return; this.taskPageStack.push(this.nextTaskPage); }
      else { if (this.taskPageStack.length < 2) return; this.taskPageStack.pop(); }
      try { await this.list(); } catch (error) { this.taskPageStack = before; throw error; }
    });
  }
  async select(taskId: string, nodeId?: string) {
    const recovering = Boolean(this.state.error);
    const nodeOnly = !recovering && this.state.selectedTask === taskId && !!nodeId && this.state.taskReads?.[taskId] === 'ready' && this.views.get(taskId)?.nodes.some(node => node.active && node.nodeId === nodeId);
    this.change(state => { state.selectedTask = taskId; state.selectedNode = nodeId ?? ''; });
    if (nodeOnly) {
      const drafts = this.views.get(taskId)?.access === (this.input.access === 'public' ? 'public' : 'member') ? this.editing?.drafts(taskId, nodeId!) : undefined;
      if (drafts) this.change(state => { state.drafts = { ...state.drafts, ...drafts }; });
      return;
    }
    if (recovering) { this.cursors.delete(taskId); this.replicas.delete(taskId); }
    await this.refresh(taskId);
    this.change(state => {
      if (state.selectedTask === taskId && (!state.selectedNode || !state.tasks.find(t => t.id === taskId)?.nodes.some(n => n.id === state.selectedNode))) {
        state.selectedNode = this.firstActiveNodeId(taskId) ?? '';
      }
    });
  }
  firstActiveNodeId(taskId: string): string | undefined {
    const view = this.views.get(taskId);
    return view ? orderActiveFlowNodes(view)[0]?.nodeId : undefined;
  }
  async refresh(taskId: string) { await this.exclusive(`view:${taskId}`, async () => {
    if (this.state.taskReads?.[taskId] !== 'ready') this.change(state => { (state.taskReads ??= {})[taskId] = 'loading'; });
    try { await this.readTask(taskId); }
    catch (cause) {
      if (!this.stopped) this.change(state => { (state.taskReads ??= {})[taskId] = 'error'; });
      throw cause;
    }
  }); }
  private async readTask(taskId: string) {
    const accessEpoch = this.accessEpoch;
    const view = await this.read('task.view.get', taskId) as unknown as RichView;
    if (view.contractVersion !== 1 || view.task.taskId !== taskId || !Array.isArray(view.nodes) || typeof view.snapshotCursor !== 'string') throw new Error('任务快照格式无效');
    if (view.subject !== this.input.actor.id || view.task.projectId !== this.input.project.id) throw new Error('任务快照与当前账号或项目不一致');
    const sequence = readSequence(view.readSequence), summary = checkedSummary(view.summary);
    const projection = emptyTask(view.task);
    const viewPeople = view.access === 'member' ? peopleMap(view.people) : {};
    if (Object.keys(viewPeople).length) projection.people = viewPeople;
    projection.requirements = [{ version: view.requirement.revision, goal: text(view.requirement.goal), scope: text(view.requirement.scope), criteria: text(view.requirement.completionCriteria), ...(text(view.requirement.reason) ? { reason: text(view.requirement.reason) } : {}), author: view.task.createdBy, at: view.task.updatedAt }];
    projection.workflow = { ...projection.workflow, nodes: view.flow.nodes.map(n => ({ id: n.nodeId, title: n.title, nodeType: n.nodeType, join:n.join, role: '负责人', instructions: n.instructions ?? '', inputs: n.inputs, outputs: n.outputs, ...(n.deliverables ? { deliverables: n.deliverables } : {}), completion: n.completion, confirmation: n.confirmation })), edges: view.flow.edges ?? [] };
    projection.nodes = orderActiveFlowNodes(view).map(n => ({ id: n.nodeId, roundId: n.round.roundId, round: n.round.roundNo, title: n.title, instructions: projection.workflow.nodes.find(d => d.id === n.nodeId)?.instructions ?? '', owner: n.ownerId ?? '', status: status(n.round.state), sessions: [], submissions: [] }));
    const activeNodeOwnerIds = [...new Set(view.nodes.filter(n => n.active && n.round.state !== 'completed' && n.round.state !== 'not-applicable' && n.ownerId).map(n => n.ownerId!))];
    if (activeNodeOwnerIds.length) projection.activeNodeOwnerIds = activeNodeOwnerIds;
    const canReadSources = this.input.access !== 'public' && view.access !== 'public';
    const [contents, requests, decisions, materials, relations, sources, synchronized] = await Promise.all([
      Promise.all((['result', 'progress'] as const).map(async kind => {
        const values: Record<string, unknown>[] = [];
        for (const item of await this.pages('content.list', taskId, 'content', { kind, order: 'oldest' })) values.push(record((await this.read('content.get', taskId, { kind, id: item.id, version: 1 })).content));
        return { kind, values };
      })),
      (async () => {
        const values: Request[] = [];
        for (const item of await this.pages('task.requests.list', taskId, 'items', { order: 'oldest' })) values.push(record((await this.read('task.request.get', taskId, { requestId: item.id })).request) as unknown as Request);
        return values;
      })(),
      (async () => {
        const values = new Map<string, Record<string, unknown>>();
        for (const node of view.nodes) for (const decisionId of [node.round.decisionId, ...(node.active ? [node.round.applicabilityDecisionId] : [])]) {
          if (decisionId && !values.has(decisionId)) values.set(decisionId, record((await this.read('task.decision.get', taskId, { decisionId })).decision));
        }
        return values;
      })(),
      this.materials?.list(taskId),
      this.materials ? this.pages('task.relation.list', taskId, 'relations') : undefined,
      canReadSources ? this.pages('task.source.list', taskId, 'sources') : undefined,
      view.task.hasSynchronizedSource && canReadSources ? this.read('task.sync-source.get', taskId, { includeBody: false }) : undefined,
    ]);
    for (const { kind, values } of contents) {
      for (const content of values) {
        const node = projection.nodes.find(n => n.id === content.nodeId);
        if (kind === 'result' && node) node.submissions.unshift({ id: text(content.id), text: text(record(content.body).text), author: text(content.actorId), at: text(content.createdAt), basis: Number(content.requirementRevision), sessionId: '', kind: '成员', ...(typeof content.roundId === 'string' ? { roundId: content.roundId } : {}) });
        else projection.events.unshift({ id: text(content.id), kind: kind === 'progress' ? '进展' : '成果提交', title: text(record(content.body).title), text: text(record(content.body).text), author: text(content.actorId), at: text(content.createdAt), nodeId: text(content.nodeId), ...(typeof content.roundId === 'string' ? { roundId: content.roundId } : {}) });
      }
    }
    for (const request of requests.filter(r => r.status === 'pending')) {
      const node = projection.nodes.find(n => n.id === request.nodeId);
      if (node && request.kind.startsWith('node-')) node.requested = { author: request.actorId, status: request.kind === 'node-complete' ? '已完成' : request.kind === 'node-start' ? '进行中' : '待开始', resultId: Array.isArray(request.body.resultRefs) ? text(record(request.body.resultRefs[0]).resultId) : undefined };
      if (request.kind === 'task-cancel' || request.kind === 'task-reopen') projection.taskAction = { requestId: request.requestId, kind: request.kind === 'task-cancel' ? 'cancel' : 'reopen', author: request.actorId };
      if (request.kind === 'requirements') {
        const proposalImpacts = impactSelections(request.body.impacts);
        projection.requirementProposal = {
          requestId: request.requestId,
          version: view.requirement.revision + 1,
          goal: text(request.body.goal),
          scope: text(request.body.scope),
          criteria: text(request.body.completionCriteria),
          ...(text(request.body.reason) ? { reason: text(request.body.reason) } : {}),
          ...(proposalImpacts.length ? { impacts: proposalImpacts } : {}),
          author: request.actorId,
          at: request.createdAt,
        };
      }
      if (request.kind === 'flow') projection.workflowProposal = { ...projection.workflow, requestId: request.requestId, nodes: array(request.body.nodes).map(n => ({ id: text(n.nodeId), title: text(n.title), role: '负责人', instructions: text(n.instructions), inputs: text(n.inputs), outputs: text(n.outputs), completion: text(n.completion), confirmation: text(n.confirmation) })), edges: (request.body.edges ?? []) as ExperienceWorkflow['edges'] };
      if (request.kind === 'type') {
        const configuration = record(request.body.typeConfiguration), type = record(configuration.type);
        if (typeof type.name !== 'string' || !type.name.trim()) throw new Error('类型变更缺少已固定的名称');
        projection.typeProposal = { requestId: request.requestId, typeName: type.name, reason: text(request.body.reason), ...(request.body.defaultTemplate ? { flow: checkedTaskFlow(request.body.flow, 'change') } : {}) };
      }
    }
    for (const n of view.nodes) {
      if (!n.round.decisionId) continue;
      const decision = decisions.get(n.round.decisionId)!;
      const body = record(decision.body), node = projection.nodes.find(item => item.id === n.nodeId);
      if (node && Array.isArray(body.resultRefs)) {
        const waivedDeliverables = Array.isArray(body.waivedDeliverables)
          ? body.waivedDeliverables.map(record).filter(item => typeof item.key === 'string' && typeof item.reason === 'string').map(item => ({ key: text(item.key), reason: text(item.reason) }))
          : [];
        const completions = body.resultRefs.map(ref => ({ resultId: text(record(ref).resultId), basis: Number(body.requirementRevision), confirmedBy: text(decision.actorId), at: text(decision.createdAt), ...(Array.isArray(body.adoptedMaterials) ? { materials: body.adoptedMaterials.map(record).filter(item => item.resultId === record(ref).resultId).map(item => ({ materialId: text(item.materialId), version: Number(item.version) })) } : {}), ...(waivedDeliverables.length ? { waivedDeliverables } : {}) }));
        node.completions = completions;
        node.adopted = completions[0]?.resultId;
      }
    }
    for (const current of view.nodes.filter(node => node.active)) {
      const decision = current.round.applicabilityDecisionId ? decisions.get(current.round.applicabilityDecisionId)! : undefined;
      const node = projection.nodes.find(item => item.id === current.nodeId)!;
      const previous = this.state.tasks.find(task => task.id === taskId)?.nodes.find(item => item.id === current.nodeId)?.applicability;
      node.applicability = applicabilityProjection(view, current.nodeId, decision, previous);
    }
    if (materials && relations) { projection.materials = materials; projection.relations = relations.map(relation => ({ taskId: text(relation.relatedTaskId), title: text(relation.title), status: text(relation.status) })); }
    if (sources) projection.sources = sources.filter(source => source.state === 'attached').map(source => {
      const observation = record(source.observation), evidence = record(observation.evidence), ref = record(observation.sourceRef);
      return { id: JSON.stringify([ref.provider, ref.instance, ref.repositoryId, ref.kind, ref.number]), provider: text(ref.provider), kind: text(ref.kind), title: text(evidence.title), state: text(evidence.state), url: text(evidence.url), body: text(source.adoptedScope), adopted: { linkId: text(source.linkId), externalVersion: text(observation.externalVersion), digest: text(observation.digest), scope: text(source.adoptedScope), reason: text(source.reason) } };
    });
    if (synchronized) {
      const result = synchronized;
      if (result.source !== null) {
        const source = record(result.source), evidence = record(source.evidence), ref = record(source.sourceRef);
        if (ref.kind !== 'issue' || typeof ref.number !== 'number' || typeof source.digest !== 'string') throw new Error('同步来源格式无效');
        projection.sources.unshift({ id: JSON.stringify([ref.provider, ref.instance, ref.repositoryId, ref.kind, ref.number]), provider: text(ref.provider), kind: `issue #${ref.number}`, title: text(evidence.title), state: text(evidence.state), url: text(evidence.url), body: '', synchronized: { externalVersion: text(source.externalVersion), digest: source.digest } });
      }
    }
    if (this.stopped || accessEpoch !== this.accessEpoch) return;
    let replica = this.replicas.get(taskId);
    if (replica && replica.state.view.access !== view.access) { this.accessEpoch++; this.summaries.clear(); this.replicas.delete(taskId); this.cursors.delete(taskId); replica = undefined; }
    if (replica ? !replica.applyCurrentView(view) : false) return;
    if (!replica) this.replicas.set(taskId, new TaskReplica(view));
    Object.assign(projection, this.rememberSummary(taskId, sequence, summary));
    this.views.set(taskId, view); this.requests.set(taskId, requests);
    if (!this.cursors.has(taskId)) this.cursors.set(taskId, view.snapshotCursor);
    const selectedNode = this.input.taskId === taskId ? this.input.nodeId || this.state.selectedNode || projection.nodes[0]?.id : this.state.selectedTask === taskId ? this.state.selectedNode || projection.nodes[0]?.id : undefined;
    const drafts = this.editing && view.access === (this.input.access === 'public' ? 'public' : 'member') && selectedNode && projection.nodes.some(node => node.id === selectedNode) ? this.editing.drafts(taskId, selectedNode) : undefined;
    this.change(state => {
      if (Object.keys(viewPeople).length) state.people = { ...state.people, ...viewPeople };
      const index = state.tasks.findIndex(task => task.id === taskId);
      if (index < 0) state.tasks.push(projection); else state.tasks[index] = projection;
      if (drafts) state.drafts = { ...state.drafts, ...drafts };
      (state.taskReads ??= {})[taskId] = 'ready';
      if (state.selectedTask === taskId) {
        if (!state.selectedNode || !projection.nodes.some(node => node.id === state.selectedNode)) {
          state.selectedNode = projection.nodes[0]?.id ?? '';
        }
        state.access = view.access;
        state.error = undefined;
      }
    });
  }
  async poll(taskId = this.state.selectedTask) { if (!taskId) return; await this.exclusive(`poll:${taskId}`, async () => {
    if (!this.cursors.has(taskId)) { await this.refresh(taskId); return; }
    for (let batch = 0; batch < 8 && !this.stopped; batch++) {
      const cursor = this.cursors.get(taskId);
      if (!cursor) { await this.refresh(taskId); return; }
      let rawPage: Record<string, unknown>;
      try { rawPage = await this.read('task.changes.list', taskId, { cursor, limit: 200 }); }
      catch (cause) {
        if (isSnapshotRequiredError(cause)) {
          this.cursors.delete(taskId); this.replicas.delete(taskId);
          await this.refresh(taskId);
          return;
        }
        throw cause;
      }
      if (isSnapshotRequiredResponse(rawPage)) {
        this.cursors.delete(taskId); this.replicas.delete(taskId);
        await this.refresh(taskId);
        return;
      }
      if (this.stopped || this.cursors.get(taskId) !== cursor) return;
      const page = rawPage as unknown as TaskChangesPage;
      const changes = array(page.changes), replica = this.replicas.get(taskId);
      if (!replica) { await this.refresh(taskId); return; }
      let current: TaskView | undefined;
      let consumed = false;
      if (changes.length) {
        const incremental = changes.every(change => ['progress.append', 'result.submit', 'session.attached', 'session.snapshot-ready', 'session.publication-pending', 'session.revoked'].includes(text(change.kind)));
        if (incremental) {
          current = await this.read('task.view.get', taskId) as unknown as TaskView;
          const prior = this.view(taskId);
          if (JSON.stringify([current.task.revision,current.task.status,current.nodes,current.requirement,current.flow,current.policy]) !== JSON.stringify([prior.task.revision,prior.task.status,prior.nodes,prior.requirement,prior.flow,prior.policy])) {
            await this.refresh(taskId); current = this.view(taskId);
          } else {
            const content: Array<{ kind: string; value: Record<string, unknown> }> = [];
            for (const change of changes) {
              if (!['progress.append','result.submit'].includes(text(change.kind))) continue;
              const reference = record(change.reference), kind = reference.kind;
              if (!['progress','result'].includes(text(kind)) || typeof reference.id !== 'string' || reference.version !== 1) throw new Error('变更内容引用无效');
              const result = await this.read('content.get', taskId, { kind, id: reference.id, version: 1 }), value = record(result.content);
              if (value.id !== reference.id || value.kind !== kind || readSequence(result.readSequence) < Number(change.sequence)) throw new Error('变更内容尚未提交或范围不符');
              content.push({ kind: text(kind), value });
            }
            if (this.stopped) return;
            if (!replica.consumePage(cursor, page, current)) return;
            consumed = true;
            this.views.set(taskId, current);
            this.change(state => {
              const task = state.tasks.find(item => item.id === taskId);
              if (!task) throw new Error('当前任务尚未读取');
              task.sourceHistory = current!.task.sourceHistory;
              for (const { kind, value } of content) {
                const node = task.nodes.find(item => item.id === value.nodeId);
                if (kind === 'result' && node) {
                  if (!node.submissions.some(item => item.id === value.id)) node.submissions.unshift({ id: text(value.id), text: text(record(value.body).text), author: text(value.actorId), at: text(value.createdAt), basis: Number(value.requirementRevision), sessionId: '', kind: '成员', ...(typeof value.roundId === 'string' ? { roundId: value.roundId } : {}) });
                } else if (!task.events.some(item => item.id === value.id)) task.events.unshift({ id: text(value.id), kind: kind === 'progress' ? '进展' : '成果提交', title: text(record(value.body).title), text: text(record(value.body).text), author: text(value.actorId), at: text(value.createdAt), nodeId: text(value.nodeId), ...(typeof value.roundId === 'string' ? { roundId: value.roundId } : {}) });
              }
              Object.assign(task, this.rememberSummary(taskId, current!.readSequence, checkedSummary(current!.summary)));
              if (state.selectedTask === taskId) state.error = undefined;
            });
          }
        } else {
          const existing = this.inFlight.get(`view:${taskId}`);
          await (existing ?? this.refresh(taskId));
          if (this.stopped || this.replicas.get(taskId) !== replica) return;
          const requiredSequence = readSequence(changes.at(-1)!.sequence);
          if (existing && this.view(taskId).readSequence < requiredSequence) await this.refresh(taskId);
          current = this.view(taskId);
        }
      }
      if (this.stopped) return;
      if (this.replicas.get(taskId) !== replica) return;
      if (!consumed && !replica.consumePage(cursor, page, current)) return;
      if (changes.length) replica.acknowledgeChanges(Number(changes.at(-1)!.sequence));
      this.cursors.set(taskId, page.nextCursor);
      if (changes.some(change=>text(change.kind).startsWith('session.'))) publishTaskSessionChanges(this.input.requestIdentity, this.input.project.id, taskId);
      if (!page.hasMore) return;
    }
  }); }
  start(environment: { hidden(): boolean; listen(wake: () => void): () => void } = { hidden: () => isDocumentHidden(), listen: wake => { document.addEventListener('visibilitychange', wake); window.addEventListener('focus', wake); return () => { document.removeEventListener('visibilitychange', wake); window.removeEventListener('focus', wake); }; } }) {
    this.stopped = false;
    this.editing?.resume();
    let active: VisibilityAwarePoller | undefined;
    let list: VisibilityAwarePoller | undefined;
    const visibilityDocument: VisibilityDocumentLike = {
      get hidden() { return environment.hidden(); },
      get visibilityState() { return environment.hidden() ? 'hidden' : 'visible'; },
    };
    const stopTimers = () => {
      active?.stop(); active = undefined;
      list?.stop(); list = undefined;
    };
    const guarded = async (read: () => Promise<void>, field: 'listError' | 'error') => {
      if (this.stopped || environment.hidden()) return false;
      const selectedTask = this.state.selectedTask;
      try { await read(); return !this.stopped; }
      catch (cause) {
        if (!this.stopped && (field !== 'error' || this.state.selectedTask === selectedTask)) this.change(state => {
          state[field] = formatExperienceError(cause);
          if (field === 'listError') state.loading = false;
        });
        return false;
      }
    };
    const readList = () => guarded(() => this.list(), 'listError');
    const startTimers = () => {
      if (this.stopped || environment.hidden()) return;
      if (active === undefined) {
        active = createVisibilityAwarePoller({
          intervalMs: 3000,
          document: visibilityDocument,
          tick: async () => {
            if (environment.hidden()) { stopTimers(); return; }
            if (this.state.taskReads?.[this.state.selectedTask] === 'ready') await guarded(() => this.poll(), 'error');
          },
        });
      }
      if (list === undefined) {
        list = createVisibilityAwarePoller({
          intervalMs: 30000,
          document: visibilityDocument,
          tick: async () => {
            if (environment.hidden()) { stopTimers(); return; }
            if (this.input.page !== 'workspace') await readList();
          },
        });
      }
    };
    const wake = async () => {
      if (this.stopped) return;
      if (environment.hidden()) {
        stopTimers();
        return;
      }
      startTimers();
      if (this.input.page !== 'workspace' || !this.state.taskPage || this.state.listError) {
        if (!await readList()) return;
      } else {
        void readList();
      }
      const selected = this.input.taskId || this.state.selectedTask;
      if (selected) await guarded(async () => { if (!this.views.has(selected)) await this.select(selected, this.input.nodeId || this.state.selectedNode); await this.poll(selected); }, 'error');
    };
    const unlisten = environment.listen(wake);
    startTimers();
    if (!this.state.taskPage || this.state.listError) void readList();
    return () => { this.stopped = true; this.editing?.pause(); stopTimers(); unlisten(); };
  }
  view(taskId: string) { const view = this.views.get(taskId); if (!view) throw new Error('请先读取当前任务'); return view; }
  private expected(taskId: string, nodeId?: string) { const view = this.view(taskId); const node = nodeId ? view.nodes.find(n => n.nodeId === nodeId) : undefined; if (nodeId && !node) throw new Error('节点不存在'); return { taskRevision: view.task.revision, ...(node ? { nodeRevision: node.revision, roundId: node.round.roundId } : {}) }; }
  private async write(command: Record<string, unknown>) {
    if ((this.input.access === 'public' || this.state.access === 'public')) throw new Error('公开访问只读');
    if (this.pending) throw new Error('上次操作结果尚未确认，请先核对原操作');
    checkedTaskKernelCommand(command);
    this.pendingStore?.set(command); this.pending = command; this.change(state => { state.busy = true; });
    try { const result = record(await this.call(command)); this.receipt(result, command); this.pending = undefined; }
    catch (cause) {
      if (isTaskWriteNotStarted(cause)) {
        try { const receipt = await this.read('operation.get', undefined, {operationId:command.operationId}); this.receipt(receipt,command); this.pending = undefined; }
        catch (lookup) {
          if (lookup instanceof ProjectRequestError && lookup.status === 404) { this.pending = undefined; throw new KnownWriteFailure('任务写入繁忙，本次请求尚未开始，请稍后重试。', 429, true); }
          throw new Error('任务写入繁忙，原操作回执尚未核对，请保留草稿并核对原操作。');
        }
      } else {
        if (cause instanceof ProjectRequestError && cause.status >= 400 && cause.status < 500 && ![408,429].includes(cause.status)) this.pending = undefined;
        throw cause;
      }
    }
    finally { this.change(state => { state.busy = false; state.pendingOperation = this.pending ? text(this.pending.operationId) : undefined; }); this.pendingStore?.set(this.pending); }
    const scope = record(command.scope); await this.refresh(text(scope.taskId)); await this.poll(text(scope.taskId));
  }
  private receipt(result: Record<string, unknown>, command: Record<string, unknown>) { if (result.contractVersion !== 1 || result.state !== 'committed' || result.operationId !== command.operationId) throw new Error('操作回执尚未确认，请核对原操作'); if (this.creation && this.creation.command.operationId === command.operationId) { this.creation.committed = true; this.pendingStore?.setCreation?.(this.creation); } }
  async reconcile() {
    if (!this.pending) return; const command = this.pending;
    const receipt = await this.read('operation.get', undefined, { operationId: command.operationId }); this.receipt(receipt, command); this.pending = undefined; this.pendingStore?.set(undefined);
    this.change(state => { state.pendingOperation = undefined; }); await this.refresh(text(record(command.scope).taskId));
  }
  async retryOriginal() {
    if (!this.pending) return; const original = this.pending;
    const receipt = record(await this.call(original)); this.receipt(receipt, original); this.pending = undefined; this.pendingStore?.set(undefined);
    this.change(state => { state.pendingOperation = undefined; }); await this.refresh(text(record(original.scope).taskId)); await this.poll(text(record(original.scope).taskId));
  }
  decideTaskAction(taskId: string, approve: boolean) { const request = this.requests.get(taskId)?.find(r => r.status === 'pending' && (r.kind === 'task-cancel' || r.kind === 'task-reopen')); if (!request) throw new Error('没有待确认任务请求'); return this.mutate('task.action.decide', taskId, { requestId: request.requestId, decision: approve ? 'accept' : 'reject', reason: approve ? '已核对并确认' : '退回修改' }); }
  private mutate(action: string, taskId: string, input: Record<string, unknown>, nodeId?: string, expected = true) { return this.write({ ...this.command(action, taskId, input, nodeId), operationId: id(), ...(expected ? { expected: this.expected(taskId, nodeId) } : {}) }); }
  async create(_input: ProjectExperienceInput, draft: PreviewDraft, workflow: ExperienceWorkflow) {
    validateWorkflow(workflow); if (!draft.title?.trim() || !draft.goal?.trim() || !draft.criteria?.trim()) throw new Error('请填写标题、目标与完成标准');
    if (draft.sources?.some(source => source.enterprise) && draft.shareSources !== true) throw new Error('请确认将所选来源固定并共享给项目成员');
    if (!this.creation) {
      const templateId = draft.templateId ?? draft.typeKey ?? this.state.defaultTemplateId;
      if (!templateId || !this.state.configurationTypes?.some(item => item.id === templateId)) throw new Error('请选择本项目的任务模板');
      const taskId = id();
      const primaryDomain = draft.primaryDomain ?? undefined;
      const relatedDomains = draft.relatedDomains?.length
        ? [...new Set(draft.relatedDomains.filter(key => key && key !== primaryDomain))].slice(0, 16)
        : undefined;
      const command = { ...this.command('task.create', taskId, { title: draft.title, goal: draft.goal, scope: draft.scope ?? '', completionCriteria: draft.criteria, purpose: 'ordinary', templateId, ownerId: draft.owner ?? this.input.actor.id, ...(primaryDomain ? { primaryDomain } : {}), ...(relatedDomains?.length ? { relatedDomains } : {}) }), operationId: id() };
      checkedTaskKernelCommand(command);
      this.creation = { taskId, command, draft: structuredClone(draft), workflow: structuredClone(workflow), committed: false, relationOperationId: id() };
      this.pendingStore?.setCreation?.(this.creation);
    }
    const creation = this.creation;
    try {
      if (!creation.committed) await this.write(creation.command);
    } catch (cause) {
      if (!creation.committed && this.pending?.operationId !== creation.command.operationId) {
        this.creation = undefined;
        this.pendingStore?.setCreation?.(undefined);
        this.change(state => { state.pendingCreation = undefined; });
      } else {
        this.change(state => { state.pendingCreation = creation.taskId; });
      }
      throw cause;
    }
    try {
      for (const source of creation.draft.sources ?? []) {
        if (source.enterprise) {
          creation.sourceOperations ??= {};
          creation.sourceOperations[source.id] ??= { linkId: id(), operationId: id() };
          this.pendingStore?.setCreation?.(creation);
          const operation = creation.sourceOperations[source.id];
          const result = record(await this.call({ contractVersion: 1, action: 'task.source.attach', scope: { projectId: this.input.project.id, taskId: creation.taskId }, operationId: operation.operationId, input: { ...source.enterprise, linkId: operation.linkId, shareScope: 'project-members', adoptedScope: creation.draft.scope || creation.draft.goal, reason: '创建任务时明确采用所选来源' } }));
          if (result.contractVersion !== 1 || result.state !== 'committed' || result.operationId !== operation.operationId || result.linkId !== operation.linkId) throw new Error('来源采纳回执尚未确认');
          continue;
        }
        if (!this.materials) throw new Error('材料服务不可用');
        await this.materials.save(creation.taskId, { title: source.title, url: new URL(source.url, window.location.href).href, kind: '链接' });
      }
      if (creation.draft.related) {
        const result = record(await this.call({ contractVersion: 1, action: 'task.relation.add', scope: { projectId: this.input.project.id, taskId: creation.taskId }, operationId: creation.relationOperationId, input: { relatedTaskId: creation.draft.related } }));
        if (result.operationId !== creation.relationOperationId) throw new Error('关联回执尚未确认');
      }
    } catch (cause) {
      this.change(state => { state.pendingCreation = creation.taskId; });
      throw new Error(`任务 ${creation.taskId} 已创建，来源或关联待补办：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
    this.creation = undefined; this.pendingStore?.setCreation?.(undefined); this.change(state => { state.pendingCreation = undefined; });
    await this.select(creation.taskId);
    return creation.taskId;
  }
  async sourceEvidence(taskId: string, linkId: string) {
    if (this.input.access === 'public' || this.state.access === 'public') throw new Error('公开访问不能读取成员来源');
    const result = record(await this.read('task.source.get', taskId, { linkId })), source = record(result.source), observation = record(source.observation), evidence = record(observation.evidence);
    if (source.linkId !== linkId || record(source.scope).taskId !== taskId || record(source.scope).projectId !== this.input.project.id) throw new Error('来源依据范围不一致');
    return { title: text(evidence.title), text: text(evidence.text), version: text(observation.externalVersion), digest: text(observation.digest), scope: text(source.adoptedScope), reason: text(source.reason) };
  }
  async synchronizedSource(taskId: string) {
    if (this.input.access === 'public' || this.state.access === 'public') throw new Error('公开访问不能读取成员来源');
    const result = await this.read('task.sync-source.get', taskId, { includeBody: true });
    const source = record(result.source), evidence = record(source.evidence);
    return { title: text(evidence.title), text: text(evidence.text), version: text(source.externalVersion), digest: text(source.digest), scope: '', reason: '', synchronized: true };
  }
  discardCreation() { if (this.pending || this.creation?.committed) throw new Error('任务可能已创建，请先核对并补办原请求'); this.creation = undefined; this.pendingStore?.setCreation?.(undefined); this.change(state => { state.pendingCreation = undefined; }); }
  completeCreation() { if (!this.creation) return Promise.resolve(''); return this.create(this.input, this.creation.draft, this.creation.workflow); }

  private canManageTask(taskId: string): boolean {
    const view = this.view(taskId);
    if (this.input.access === 'public' || this.state.access === 'public' || view.access === 'public') return false;
    return this.input.access === 'owner' || (Boolean(view.task.ownerId) && view.task.ownerId === this.input.actor.id);
  }
  applicabilityBasis(taskId: string, nodeId: string) { return applicabilityBasis(this.view(taskId), nodeId); }
  async decideApplicability(basis: ApplicabilityBasis, verdict: 'applicable' | 'not-applicable', declared: Record<string, string>, reason: string, taskGoalAchieved = false) {
    if (!this.canManageTask(basis.taskId)) throw new Error('只有任务负责人或业务Owner可判断节点适用性');
    if (this.applicabilityBasis(basis.taskId, basis.nodeId).fingerprint !== basis.fingerprint) throw new Error('判断依据已变更，请重新读取并人工核对');
    if (!reason.trim()) throw new Error('请填写判断理由');
    return this.write({ ...this.command('node.applicability.decide', basis.taskId, { decisionId: id(), verdict, reason: reason.trim(), prerequisites: basis.prerequisites, assessments: conditionAssessments(basis, declared), ...(taskGoalAchieved ? { taskGoalAchieved: true } : {}) }, basis.nodeId), operationId: id(), expected: basis.expected });
  }
  private flowNodes(flow: ExperienceWorkflow, taskId?: string) { return flow.nodes.map(n => ({ nodeId: n.id, title: n.title, ...(n.nodeType ? {nodeType:n.nodeType} : {}), required: true, ownerId: taskId ? this.view(taskId).nodes.find(old => old.nodeId === n.id)?.ownerId ?? null : this.input.actor.id, impact: taskId && this.view(taskId).nodes.find(old => old.nodeId === n.id)?.round.applicabilityDecisionId ? 'recheck' : 'keep', join: taskId ? this.view(taskId).flow.nodes.find(old => old.nodeId === n.id)?.join ?? 'all' : 'all', instructions: n.instructions, inputs: n.inputs ?? '', outputs: n.outputs ?? '', ...(n.deliverables !== undefined ? { deliverables: n.deliverables } : {}), completion: n.completion ?? '', confirmation: n.confirmation ?? '' })); }
  private nodes(taskId: string) { return this.view(taskId).nodes.filter(n => n.active).map(n => ({ nodeId: n.nodeId, nodeRevision: n.revision, roundId: n.round.roundId })); }
  requirements(_input: ProjectExperienceInput, taskId: string, draft: PreviewDraft) {
    const view = this.view(taskId); if (draft.baseVersion !== undefined && draft.baseVersion !== view.requirement.revision) throw new Error('要求已有新版本，草稿已保留，请核对后重新提交');
    const direct = this.canManageTask(taskId);
    const decided = view.nodes.filter(n => n.active && (n.round.state === 'completed' || n.round.state === 'not-applicable'));
    const impacts: TaskImpactSelection[] = decided.map(n => {
      const chosen: TaskImpact = draft.impacts?.[n.nodeId] ?? (n.round.applicabilityDecisionId ? 'recheck' : 'keep');
      if (n.round.applicabilityDecisionId && chosen === 'keep') throw new Error(`节点「${n.title}」含条件适用性判断，要求变更后需选择「重新核对」或「新开一轮返工」`);
      return { nodeId: n.nodeId, impact: chosen };
    });
    return this.mutate(`task.requirements.${direct ? 'apply' : 'propose'}`, taskId, { goal: draft.goal, scope: draft.scope ?? '', completionCriteria: draft.criteria, reason: draft.reason?.trim() || '更新任务要求', expectedNodes: this.nodes(taskId), impacts, ...(!direct ? { proposalId: id() } : {}) });
  }
  workflow(_input: ProjectExperienceInput, taskId: string, flow: ExperienceWorkflow, proposal = false, taskGoalAchieved = false) { validateWorkflow(flow); const direct = this.canManageTask(taskId) && !proposal; return this.mutate(`task.flow.${direct ? 'apply' : 'propose'}`, taskId, { nodes: this.flowNodes(flow, taskId), edges: flow.edges, reason: '调整任务流程', expectedNodes: this.nodes(taskId), ...(!direct ? { proposalId: id() } : taskGoalAchieved ? { taskGoalAchieved: true } : {}) }); }
  async previewTypeChange(taskId: string, typeKey: string): Promise<TaskTypePreview> {
    const preview = await this.read('task.type.preview', taskId, { typeKey }) as unknown as TaskTypePreview;
    if (preview.contractVersion !== 1 || preview.subject !== this.input.actor.id || preview.taskId !== taskId || preview.typeKey !== typeKey || !Array.isArray(preview.retiringNodes) || !preview.defaultTemplate || !Array.isArray(preview.flow?.nodes) || !preview.configuration) throw new Error('类型变更预览无效，请重新读取');
    return preview;
  }
  changeType(taskId: string, typeKey: string, preview?: TaskTypePreview, confirmRetirement = false) {
    const direct = this.canManageTask(taskId);
    if (preview && (preview.taskId !== taskId || preview.typeKey !== typeKey)) throw new Error('类型选择已变化，请重新预览');
    return this.write({ ...this.command(`task.type.${direct ? 'change' : 'propose'}`, taskId, { typeKey, reason: '修改任务类型', ...(preview ? { configuration: preview.configuration, defaultTemplate: { ...preview.defaultTemplate, ...(confirmRetirement ? { confirmRetirement: true } : {}) } } : {}), ...(!direct ? { proposalId: id() } : {}) }), operationId: id(), expected: preview ? { taskRevision: preview.taskRevision } : this.expected(taskId) });
  }
  confirmType(taskId: string, approve: boolean, requestId: string) { return this.decide(taskId, 'type', approve, undefined, requestId); }
  private decide(taskId: string, kind: string, approve: boolean, nodeId?: string, expectedRequestId?: string, taskGoalAchieved?: boolean, analysisConfirmation?: {flowRevision:number}, waivedDeliverables?: DeliverableWaiver[], rejectReason = '退回修改') {
    const currentRoundId = nodeId ? this.views.get(taskId)?.nodes.find(n => n.nodeId === nodeId)?.round.roundId : undefined;
    const request = this.requests.get(taskId)?.findLast(r => r.status === 'pending' && (nodeId ? r.nodeId === nodeId && (!kind || r.kind === kind) && (!r.roundId || !currentRoundId || r.roundId === currentRoundId) : r.kind === kind));
    if (!request) throw new Error('没有待确认请求');
    if (expectedRequestId && request.requestId !== expectedRequestId) throw new Error('待决定内容已变化，请重新打开详情');
    return this.mutate(nodeId ? 'node.action.decide' : 'task.change.decide', taskId, { [nodeId ? 'requestId' : 'proposalId']: request.requestId, decision: approve ? 'accept' : 'reject', reason: approve ? '已核对并确认' : rejectReason, ...(analysisConfirmation ? {analysisConfirmation} : {}), ...(waivedDeliverables?.length ? { waivedDeliverables } : {}), ...(taskGoalAchieved ? { taskGoalAchieved: true } : {}) }, nodeId);
  }
  confirmRequirements(_input: ProjectExperienceInput, taskId: string, approve: boolean, requestId?: string) { return this.decide(taskId, 'requirements', approve, undefined, requestId); }
  confirmWorkflow(_input: ProjectExperienceInput, taskId: string, approve: boolean, requestId?: string, taskGoalAchieved?: boolean) { return this.decide(taskId, 'flow', approve, undefined, requestId, taskGoalAchieved); }
  rejectRequest(_input: ProjectExperienceInput, taskId: string, nodeId: string) { return this.decide(taskId, '', false, nodeId); }
  rejectCompletion(_input: ProjectExperienceInput, taskId: string, nodeId: string, reason: string) { if (!reason.trim()) throw new Error('请填写退回原因'); return this.decide(taskId, 'node-complete', false, nodeId, undefined, undefined, undefined, undefined, reason.trim()); }
  async submit(input: ProjectExperienceInput, taskId: string, nodeId: string, draft: PreviewDraft) {
    if (!draft.text?.trim()) throw new Error('请填写成果'); const view = this.view(taskId), node = view.nodes.find(n => n.nodeId === nodeId)!; const resultId = id();
    await this.mutate('result.submit', taskId, { resultId, roundId: node.round.roundId, text: draft.text, requirementRevision: draft.basis ?? view.task.requirementRevision, flowRevision: view.task.flowRevision }, nodeId, false);
    if (draft.status === '已完成') await this.complete(input, taskId, nodeId, resultId, draft.taskGoalAchieved, draft.analysisConfirmation, draft.waivedDeliverables);
    else if (draft.status && draft.status !== status(node.round.state)) await this.status(input, taskId, nodeId, draft.status);
  }
  complete(input: ProjectExperienceInput, taskId: string, nodeId: string, resultId: string, taskGoalAchieved?: boolean, analysisConfirmation?: {flowRevision:number}, waivedDeliverables?: DeliverableWaiver[]) { if (!resultId) throw new Error('请选择本次完成对应成果'); return this.nodeAction(input, taskId, nodeId, 'complete', { resultRefs: [{ resultId, version: 1 }], ...(analysisConfirmation ? {analysisConfirmation} : {}), ...(waivedDeliverables?.length ? { waivedDeliverables } : {}), ...(taskGoalAchieved ? { taskGoalAchieved: true } : {}) }); }
  private nodeAction(input: ProjectExperienceInput, taskId: string, nodeId: string, action: 'start' | 'complete' | 'reopen', extra: Record<string, unknown> = {}) {
    const currentNode = this.view(taskId).nodes.find(n => n.nodeId === nodeId);
    const pending = this.requests.get(taskId)?.findLast(r => r.nodeId === nodeId && r.status === 'pending' && r.kind === `node-${action}` && (!r.roundId || !currentNode?.round.roundId || r.roundId === currentNode.round.roundId));
    const direct = this.canManageTask(taskId) || (this.input.access !== 'public' && this.state.access !== 'public' && currentNode?.ownerId === input.actor.id);
    if (pending && direct) {
      if (action === 'complete') {
        const expectedRefs = canonicalResultRefs(pending.body.resultRefs);
        const chosenRefs = canonicalResultRefs(extra.resultRefs);
        if (expectedRefs === null || chosenRefs === null || expectedRefs !== chosenRefs) {
          throw new Error('所选成果与待确认请求不同，请先退回原请求');
        }
      }
      return this.decide(taskId, `node-${action}`, true, nodeId, pending.requestId, extra.taskGoalAchieved === true, extra.analysisConfirmation as {flowRevision:number} | undefined, extra.waivedDeliverables as DeliverableWaiver[] | undefined);
    }
    const requestExtra = direct ? extra : Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'waivedDeliverables'));
    return this.mutate(direct ? `node.${action}` : 'node.action.request', taskId, { ...(direct ? {} : { requestId: id(), kind: action }), ...requestExtra, ...(action === 'start' && direct ? {} : { reason: '任务界面状态调整' }) }, nodeId);
  }
  status(input: ProjectExperienceInput, taskId: string, nodeId: string, value: WorkStatus, approve = false) { if (value === '不适用') throw new Error('不适用状态需要任务负责人或业务Owner的正式判断'); if (approve) return this.decide(taskId, '', true, nodeId); if (value === '阻塞') return this.progress(input, taskId, nodeId, '报告阻塞，请补充原因和下一步'); if (value === '已完成') throw new Error('请核对成果后完成节点'); return this.nodeAction(input, taskId, nodeId, value === '进行中' ? 'start' : 'reopen'); }
  progress(_input: ProjectExperienceInput, taskId: string, nodeId: string, message: string) { const view = this.view(taskId), node = view.nodes.find(n => n.nodeId === nodeId)!; return this.mutate('progress.append', taskId, { entryId: id(), roundId: node.round.roundId, text: message, requirementRevision: view.task.requirementRevision, flowRevision: view.task.flowRevision }, nodeId, false); }
  transferTaskOwner(taskId: string, taskRevision: number, ownerId: string, reason: string) {
    return this.write({ ...this.command('task.owner.transfer', taskId, { ownerId, reason }), operationId: id(), expected: { taskRevision } });
  }
  async updateTaskAttributes(taskId: string, patch: TaskAttributesUpdateInput, expectedRevision?: number) {
    const rev = expectedRevision ?? this.views.get(taskId)?.task.revision ?? this.state.tasks.find(item => item.id === taskId)?.revision;
    if (!rev) throw new Error('任务版本尚未读取，请刷新任务列表后重试');
    const command = { ...this.command('task.attributes.update', taskId, patch as Record<string, unknown>), operationId: id(), expected: { taskRevision: rev } };
    checkedTaskKernelCommand(command);
    const result = record(await this.call(command));
    this.receipt(result, command);
    const updatedTask = record(record(result.data).task) as unknown as TaskProjection;
    const cachedView = this.views.get(taskId);
    if (cachedView) {
      this.views.set(taskId, { ...cachedView, task: updatedTask });
    }
    this.change(state => {
      const target = state.tasks.find(item => item.id === taskId);
      if (target) {
        target.revision = updatedTask.revision;
        target.priority = updatedTask.priority ?? null;
        target.deliveryDate = updatedTask.deliveryDate ?? null;
        target.labels = updatedTask.labels ?? [];
        target.primaryDomain = updatedTask.primaryDomain ?? null;
        target.relatedDomains = updatedTask.relatedDomains ?? [];
        target.updatedAt = updatedTask.updatedAt;
      }
    });
    return updatedTask;
  }
  async importExternalTask(input: TaskExternalImportInput): Promise<{ taskId: string; effect: 'created' | 'existing' }> {
    const command = { ...this.command('task.external.import', undefined, input as unknown as Record<string, unknown>), operationId: id() };
    checkedTaskKernelCommand(command);
    const result = record(await this.call(command));
    this.receipt(result, command);
    const data = record(result.data);
    const ref = record(data.reference);
    const taskId = text(ref.taskId);
    const effect = ref.effect === 'existing' ? 'existing' : 'created';
    await this.list();
    return { taskId, effect };
  }
  assign(_input: ProjectExperienceInput, taskId: string, nodeId: string, owner: string, handoff: { delivered: string; unresolved: string; next: string }) { return this.mutate('node.assign', taskId, { ownerId: owner || null, reason: `已交付：${handoff.delivered}\n未决问题：${handoff.unresolved}\n下一步：${handoff.next}` }, nodeId); }
  lifecycle(_input: ProjectExperienceInput, taskId: string, action: 'cancel' | 'reopen', details: { reason: string; nodeIds?: string[] }) {
    const reason = details.reason.trim(), view = this.view(taskId), direct = this.canManageTask(taskId);
    if (!reason) throw new Error('请填写原因');
    const stopped = view.task.status === 'cancelled' || view.task.status === 'completed';
    if (action === 'reopen' ? !stopped : stopped) throw new Error('任务状态已变化，请重新核对取消或重开操作');
    const nodeIds = details.nodeIds ?? [];
    if (action === 'reopen' && (!nodeIds.length || new Set(nodeIds).size !== nodeIds.length || nodeIds.some(id => !view.nodes.some(node => node.active && node.nodeId === id)))) throw new Error('请选择当前有效的继续节点');
    return this.mutate(direct ? `task.${action}` : 'task.action.request', taskId, { reason, ...(action === 'reopen' ? { nodeIds } : {}), ...(!direct ? { requestId: id(), kind: action } : {}) });
  }
  async material(_input: ProjectExperienceInput, taskId: string, material: Omit<Material, 'id' | 'author' | 'at'>, file?: File) {
    if (!this.materials || (this.input.access === 'public' || this.state.access === 'public')) throw new Error('材料写入不可用');
    await this.materials.save(taskId, material, material.nodeId ? this.view(taskId).nodes.find(node => node.nodeId === material.nodeId)?.round.roundId : undefined, file);
    await this.refresh(taskId);
  }
  async removeMaterial(taskId: string, targets: Array<{ materialId: string; version: number }>) {
    if (!this.materials || (this.input.access === 'public' || this.state.access === 'public')) throw new Error('材料写入不可用');
    const unique = new Map<string, { materialId: string; version: number }>();
    for (const target of targets) {
      if (!target.materialId) continue;
      const version = Number.isSafeInteger(target.version) && target.version > 0 ? target.version : 1;
      unique.set(`${target.materialId}:${version}`, { materialId: target.materialId, version });
    }
    if (!unique.size) return 0;
    let removed = 0;
    try {
      for (const target of unique.values()) {
        await this.materials.remove(taskId, target.materialId, target.version);
        removed++;
      }
    } finally {
      if (removed > 0) await this.refresh(taskId);
    }
    return removed;
  }
  async removeRelation(taskId: string, relatedTaskId: string) { const operationId = id(); const result = record(await this.call({ contractVersion: 1, action: 'task.relation.remove', scope: { projectId: this.input.project.id, taskId }, operationId, input: { relatedTaskId } })); if (result.operationId !== operationId || result.state !== 'committed') throw new Error('关联移除回执尚未确认'); await this.refresh(taskId); }
  previewMaterial(taskId: string, material: Material, groups: Material[][], adopted?: { materialId: string; version: number }[]) {
    if (!this.materials) throw new Error('材料预览不可用');
    this.materials.preview(taskId, material, groups, adopted);
  }
  download(taskId: string, material: Material) { if (!this.materials) throw new Error('材料下载不可用'); return this.materials.download(taskId, material); }
  session(): string { throw new Error('请使用会话列表中的正式接续入口'); }
  trialPrerequisites: ExperienceController['trialPrerequisites'] = () => { throw new Error('请从模板试运行入口操作'); };
  validateTrialRestart: ExperienceController['validateTrialRestart'] = () => { throw new Error('请从模板试运行入口操作'); };
}
export type ProjectExperienceController = ExperienceController | LiveExperienceController;
export function liveExperienceController(context: UiMountContext, input: ProjectExperienceInput) { const key = `task-write:${JSON.stringify([contextIdentity(context), input.project.id])}`; return new LiveExperienceController(input, command => ownerCall(context, 'team-collaboration', command, context.signal), new ExperienceMaterials(context, input.project.id), { get() { const raw = sessionStorage.getItem(key); return raw === null ? undefined : record(JSON.parse(raw)); }, set(value) { if (value) sessionStorage.setItem(key, JSON.stringify(value)); else sessionStorage.removeItem(key); }, getCreation() { const raw = sessionStorage.getItem(`${key}:creation`); return raw === null ? undefined : record(JSON.parse(raw)) as unknown as LiveExperienceController['creation']; }, setCreation(value) { if (value) sessionStorage.setItem(`${key}:creation`, JSON.stringify(value)); else sessionStorage.removeItem(`${key}:creation`); } }, openExperienceEditing(context, input)); }

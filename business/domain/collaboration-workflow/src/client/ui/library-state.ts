// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ExperienceWorkflow, WorkflowLibraryInput, WorkflowTrialInput } from '@icode-teams/plugin-sdk/ui/workspace'

export const copyWorkflow = (value: ExperienceWorkflow): ExperienceWorkflow => structuredClone(value)
export interface WorkflowProposal { id: string; actor: string; workflow: ExperienceWorkflow }
export interface WorkflowTrialRecord { input: WorkflowTrialInput; status: string; definitionKey: string; createdAt: string }
export interface LibraryState {
  trials: WorkflowTrialRecord[];
  versions: ExperienceWorkflow[]; proposals: WorkflowProposal[]; drafts: Record<string, ExperienceWorkflow>;
  revision: number; listeners: Set<() => void>;
}
const libraries = new Map<string, LibraryState>()
export function libraryFor(teamId: string): LibraryState {
  const found = libraries.get(teamId)
  if (found) return found
  const sample = (id: string, title: string, nodeId: string, nodeTitle: string, guidance: string): ExperienceWorkflow => ({
    id: `${teamId}:${id}`, version: 'v1', title, taskTypes: ['default'], description: '模拟模板',
    nodes: [{ id: nodeId, title: nodeTitle, role: '任务负责人', instructions: guidance, inputs: '', outputs: '', completion: '提交可核对的成果', confirmation: '' }], edges: [],
  })
  const state: LibraryState = { trials: [], versions: [
    sample('direct', '直接处理', 'work', '处理任务', '直接完成需求，必要时依据实际工作追加节点和依赖。'),
    sample('staged', '分步推进', 'analysis', '分析与拆解', '先分析需求与输入，按分析结果拆分有先后依赖的工作步骤；明确每一步的输入、成果和完成条件，不按人数拆分。'),
    sample('parallel', '并行协作', 'analysis', '分析与拆解', '先分析需求与输入，按可独立交付的成果划分并行分支；明确分支依赖和汇合验证，避免按人数拆分。'),
  ], proposals: [], drafts: {}, revision: 0, listeners: new Set() }
  libraries.set(teamId, state)
  return state
}
export function updateLibrary(state: LibraryState) { state.revision++; state.listeners.forEach(listener => listener()) }
export function draftKey(input: WorkflowLibraryInput) { return JSON.stringify([input.actor.id, input.projectId, input.taskId, input.purpose, input.current?.id, input.current?.version]) }
export function validateWorkflow(workflow: ExperienceWorkflow): string[] {
  const errors: string[] = []
  if (!workflow.title.trim()) errors.push('请填写模板名称。')
  if (!workflow.taskTypes.length) errors.push('请填写至少一种适用任务类型。')
  if (!workflow.nodes.length) errors.push('至少保留一个节点。')
  const ids = new Set<string>()
  for (const node of workflow.nodes) {
    if (!node.id.trim() || !node.title.trim() || !node.role.trim() || !node.instructions.trim()) errors.push(`节点 ${node.id || '（编号缺失）'}：编号、名称、角色和作业要求均需填写。`)
    if (ids.has(node.id)) errors.push(`节点编号重复：${node.id}`)
    ids.add(node.id)
  }
  const edges = new Set<string>()
  for (const edge of workflow.edges) {
    if (edge.from === edge.to) errors.push(`关系不能指向自身：${edge.from}`)
    if (!ids.has(edge.from) || !ids.has(edge.to)) errors.push(`关系引用了不存在的节点：${edge.from} → ${edge.to}`)
    if (['conditional', 'rework'].includes(edge.kind) && (!edge.condition || edge.condition.nodeId !== edge.from || !edge.condition.output.trim())) errors.push(`关系 ${edge.from} → ${edge.to} 需要来源输出条件。`)
    const key = `${edge.from}:${edge.to}:${edge.kind}`
    if (edges.has(key)) errors.push(`关系重复：${edge.from} → ${edge.to}`)
    edges.add(key)
  }
  const active = new Set<string>(), visited = new Set<string>()
  const visit = (id: string): boolean => {
    if (active.has(id)) return true
    if (visited.has(id)) return false
    active.add(id)
    if (workflow.edges.filter(edge => (edge.kind === 'dependency' || edge.kind === 'conditional') && edge.from === id).some(edge => visit(edge.to))) return true
    active.delete(id); visited.add(id); return false
  }
  if ([...ids].some(visit)) errors.push(`硬依赖存在循环：${[...active].join(' → ')}，请调整完成条件。`)
  return [...new Set(errors)]
}

export function saveLibraryDraft(state: LibraryState, key: string, value: ExperienceWorkflow) {
  state.drafts[key] = copyWorkflow(value); updateLibrary(state)
}
export function clearLibraryDraft(state: LibraryState, key: string) {
  delete state.drafts[key]; updateLibrary(state)
}
export function publishLibraryDraft(state: LibraryState, draft: ExperienceWorkflow, proposalId: string | null): ExperienceWorkflow {
  const version = `v${state.versions.filter(item => item.id === draft.id).length + 1}`
  const published = { ...copyWorkflow(draft), version }
  state.versions.push(published)
  if (proposalId) state.proposals = state.proposals.filter(item => item.id !== proposalId)
  updateLibrary(state)
  return copyWorkflow(published)
}
export function proposeLibraryDraft(state: LibraryState, draft: ExperienceWorkflow, actor: string) {
  state.proposals.push({ id: `proposal-${Date.now()}`, actor, workflow: copyWorkflow(draft) }); updateLibrary(state)
}

export function definitionKey(workflow: ExperienceWorkflow): string {
  return JSON.stringify({ ...workflow, version: '' });
}
export function simulateWorkflowChange(workflow: ExperienceWorkflow, request: string, kind: 'expand' | 'revise' | 'remove'): ExperienceWorkflow {
  const result = copyWorkflow(workflow);
  if (kind === 'remove') {
    const removed = result.nodes.at(-1);
    if (removed) { result.nodes = result.nodes.filter(node => node.id !== removed.id); result.edges = result.edges.filter(edge => edge.from !== removed.id && edge.to !== removed.id); }
  } else if (kind === 'revise') {
    result.nodes = result.nodes.map((node, index) => index === 0 ? { ...node, instructions: `${node.instructions}\n调整：${request}`, completion: `${node.completion ?? ''}\n核对本次修改要求。` } : node);
  } else {
    const source = result.nodes[0];
    const first = `work-${crypto.randomUUID().slice(0, 8)}`, second = `work-${crypto.randomUUID().slice(0, 8)}`, join = `join-${crypto.randomUUID().slice(0, 8)}`;
    result.nodes.push(...[{ id: first, title: '并行工作 A' }, { id: second, title: '并行工作 B' }, { id: join, title: '成果汇合' }].map(node => ({ ...node, role: '任务负责人', instructions: request, inputs: '当前需求与明确采用的前置成果', outputs: '结论及可核对的成果引用', completion: '完成要求逐项有依据', confirmation: '节点或业务 Owner 确认' })));
    if (source) { source.instructions += `\n展开依据：${request}`; result.edges.push({ from: source.id, to: first, kind: 'dependency' }, { from: source.id, to: second, kind: 'dependency' }); }
    result.edges.push({ from: first, to: join, kind: 'dependency' }, { from: second, to: join, kind: 'dependency' });
  }
  return result;
}

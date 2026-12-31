// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TaskView, TaskConditionAssessment, TaskPrerequisiteBasis, TaskJson } from '../../../contracts/task-kernel.js';

export interface ApplicabilityProjection { state: 'required' | 'current' | 'stale'; decisionId?: string; verdict?: 'applicable' | 'not-applicable'; reason?: string; actor?: string }
export interface ApplicabilityBasis {
  taskId: string; nodeId: string; fingerprint: string; join: 'all' | 'any'; requirementRevision: number; flowRevision: number; policyRevision: number;
  expected: { taskRevision: number; nodeRevision: number; roundId: string };
  prerequisites: TaskPrerequisiteBasis[];
  incoming: Array<{ edgeId: string; nodeId: string; title: string; kind: 'dependency' | 'conditional'; state: string; roundId: string; revision: number; decisionId: string | null; output?: string; equals?: TaskJson }>;
}
const decisionOf = (node: TaskView['nodes'][number]) => node.round.state === 'not-applicable' ? node.round.applicabilityDecisionId : node.round.decisionId;
export function applicabilityBasis(view: TaskView, nodeId: string): ApplicabilityBasis {
  const node = view.nodes.find(item => item.nodeId === nodeId && item.active), definition = view.flow.nodes.find(item => item.nodeId === nodeId);
  if (!node || !definition) throw new Error('节点判断依据不可用');
  const incoming = view.flow.edges.filter(edge => edge.to === nodeId && (edge.kind === 'dependency' || edge.kind === 'conditional')).map(edge => {
    const source = view.nodes.find(item => item.nodeId === edge.from && item.active);
    if (!source || !edge.id) throw new Error('依赖来源或稳定关系编号缺失');
    return { edgeId: edge.id, nodeId: source.nodeId, title: source.title, kind: edge.kind as 'dependency' | 'conditional', state: source.round.state, roundId: source.round.roundId, revision: source.revision, decisionId: decisionOf(source), ...(edge.kind === 'conditional' ? { output: edge.condition.output, equals: edge.condition.equals } : {}) };
  });
  const value = { taskId: view.task.taskId, nodeId, join: definition.join, requirementRevision: view.requirement.revision, flowRevision: view.flow.revision, policyRevision: view.task.policyRevision, expected: { taskRevision: view.task.revision, nodeRevision: node.revision, roundId: node.round.roundId }, prerequisites: incoming.map(source => ({ edgeId: source.edgeId, roundId: source.roundId, nodeRevision: source.revision, decisionId: source.decisionId })), incoming };
  return { ...value, fingerprint: JSON.stringify(value) };
}
export function applicabilityProjection(view: TaskView, nodeId: string, decision: Record<string, unknown> | undefined, previous?: ApplicabilityProjection): ApplicabilityProjection | undefined {
  const basis = applicabilityBasis(view, nodeId), node = view.nodes.find(item => item.nodeId === nodeId)!;
  const required = basis.incoming.some(edge => edge.kind === 'conditional' || edge.state === 'not-applicable');
  if (!node.round.applicabilityDecisionId) return required ? previous?.decisionId ? { ...previous, state: 'stale' } : { state: 'required' } : undefined;
  if (!decision || !decision.body || typeof decision.body !== 'object') throw new Error('适用性判断回执缺失');
  const body = decision.body as { verification?: string; verdict?: string; reason?: string; requirementRevision?: number; flowRevision?: number; policyRevision?: number; sources?: Array<{ predecessor: { nodeId: string; roundId: string; nodeRevision: number; state: string; decisionId: string | null }; conditionSource?: { nodeId: string; roundId: string; nodeRevision: number; state: string; decisionId: string | null } }> };
  if (body.verification !== 'owner-attested' || !['applicable', 'not-applicable'].includes(body.verdict ?? '') || !Array.isArray(body.sources)) throw new Error('适用性判断格式无效');
  const changed = decision.active === false || body.requirementRevision !== basis.requirementRevision || body.flowRevision !== basis.flowRevision || body.policyRevision !== basis.policyRevision || body.sources.some(source => [source.predecessor, source.conditionSource].some(fact => {
    if (!fact || fact.state === 'pending') return false;
    const current = view.nodes.find(item => item.nodeId === fact.nodeId && item.active);
    return !current || current.round.roundId !== fact.roundId || current.revision !== fact.nodeRevision || current.round.state !== fact.state || decisionOf(current) !== fact.decisionId;
  }));
  return { state: changed ? 'stale' : 'current', decisionId: node.round.applicabilityDecisionId, verdict: body.verdict as 'applicable' | 'not-applicable', reason: body.reason, actor: typeof decision.actorId === 'string' ? decision.actorId : undefined };
}
export function conditionAssessments(basis: ApplicabilityBasis, declared: Record<string, string>): TaskConditionAssessment[] {
  return basis.incoming.filter(edge => edge.kind === 'conditional').map(edge => {
    if (!['completed', 'not-applicable'].includes(edge.state) || !edge.decisionId) throw new Error(`${edge.title} 尚未形成有效判断依据`);
    const fixed = { edgeId: edge.edgeId, sourceRoundId: edge.roundId, sourceNodeRevision: edge.revision, sourceDecisionId: edge.decisionId };
    if (edge.state === 'not-applicable') return fixed;
    const value = declared[edge.edgeId];
    if (!value?.trim()) throw new Error(`请人工声明 ${edge.title} 的 ${edge.output} 值`);
    try { return { ...fixed, declaredValue: JSON.parse(value) as TaskJson }; } catch { throw new Error(`${edge.title} 的声明值必须是合法 JSON`); }
  });
}

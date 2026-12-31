// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginCliActionDocumentation } from '@icode-teams/plugin-sdk/host'
import { sessionReportOption } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-report'
const location = { projectId: 'project-1', versionId: 'version-1' }
const at = '2026-01-01T00:00:00Z', digest = 'a'.repeat(64)
const association = { ...location, associationId: 'association-1' }
const examples: Record<string, object> = {
  'release.list': { projectId: location.projectId }, 'release.get': location, 'release.context': location,
  'release.task-versions': { projectId: location.projectId, taskId: 'task-1' }, 'release.history': location,
  'release.create': { ...location, plan: { label: 'Release', goal: 'Deliver', targetAt: null, ownerId: 'owner-1', readiness: 'draft', preparation: '', features: [] } },
  'release.plan': { ...location, plan: { label: 'Release', goal: 'Deliver', targetAt: null, ownerId: 'owner-1', readiness: 'draft', preparation: '', features: [] } },
  'release.record': { ...location, releaseId: 'release-1', fact: { provider: 'engineering', recordId: 'record-1', url: 'https://example.com/release', environment: 'test', releasedAt: at, components: [{ componentId: 'component-1', version: '1.0.0' }] } },
  'release.observe': { ...location, observation: { observationId: 'observation-1', releaseId: 'release-1', featureIds: ['feature-1'], metric: 'component-version-snapshot', mapping: { componentId: 'component-1', version: '1.0.0', nodeIds: ['node-1'] }, source: { kind: 'control-cli', context: 'context-1', environment: 'test', cliVersion: '1.0.0', catalogRevision: digest, serverFingerprint: null, command: 'clients list', digest: null }, startedAt: at, collectedAt: at, window: { from: at, to: at }, state: 'no-data', completeness: 'none', counts: null, diagnostic: null } },
  'release.evidence': { ...location, evidence: { evidenceId: 'evidence-1', releaseId: 'release-1', featureId: 'feature-1', kind: 'manual-verification', dimension: 'behavior', statement: 'Verified', performedAt: at, target: { description: 'Example', componentId: 'component-1', version: '1.0.0' }, references: [] } },
  'release.confirm': { ...location, confirmation: { confirmationId: 'confirmation-1', releaseId: 'release-1', featureId: 'feature-1', observationId: null, dimension: 'behavior', evidenceRefs: [], conclusion: 'inconclusive', note: 'Evidence pending' } },
  'release.issue': { ...location, issue: { issueId: 'issue-1', releaseId: 'release-1', featureId: 'feature-1', observationId: null, evidenceRefs: [], source: { provider: 'example', id: 'issue-1', url: 'https://example.com/issue' }, note: 'Investigate', followUp: null } },
  'release.association.get': association, 'release.association.list': location,
  'release.association.record': { ...association, target: { jobKind: 'plan-version' }, receipt: { receiptSubject: 'owner-1', requestId: 'request-1', requestDigest: digest, materialsDigest: digest, localReference: { requestId: 'request-1' }, mode: { kind: 'new' }, context: { versionRevision: 1, guidance: { id: 'teams-collaboration', componentId: 'skill-teams-collaboration' }, sha256: digest }, launch: 'not-started' } },
  'release.association.reconcile': { ...association, report: { reportId: 'report-1', requestId: 'request-1', requestDigest: digest, materialsDigest: digest, launch: 'not-started' } },
  'release.control-tool': { ...location, expectedVersionRevision: 1, observationId: 'observation-1', releaseId: 'release-1', featureId: 'feature-1', context: 'context-1', componentId: 'component-1', componentVersion: '1.0.0', nodeIds: ['node-1'], window: { from: at, to: at } },
}
const descriptions: Record<string, string> = {
  'release.list': 'projectId; optional query (name, goal or version substring, max 240), offset and limit (1–50).', 'release.get': 'projectId and versionId.',
  'release.context': 'projectId and versionId; optional featureId, releaseId, expectedVersionRevision and required guidance {id, componentId}.',
  'release.task-versions': 'projectId and taskId; optional offset and limit (1–50).', 'release.history': 'projectId and versionId; optional offset and limit (1–50).',
  'release.create': 'projectId, versionId and plan. Plan requires label, goal, targetAt (timestamp or null), ownerId, readiness (draft or ready), preparation and features; participantIds is optional.',
  'release.plan': 'projectId, versionId and the complete replacement plan, with the same fields as create.',
  'release.record': 'projectId, versionId, releaseId and fact {provider, recordId, url, environment, releasedAt, components [{componentId, version}]}.',
  'release.observe': 'projectId, versionId and observation containing identifiers, featureIds, metric, mapping, control-cli source, times, window, state, completeness, counts and diagnostic; see the complete example.',
  'release.evidence': 'projectId, versionId and evidence {evidenceId, releaseId, featureId, kind, dimension, statement, performedAt, target, references}; see the complete example.',
  'release.confirm': 'projectId, versionId and confirmation {confirmationId, releaseId, featureId, observationId, dimension, evidenceRefs, conclusion, note}. Owner confirmation is a distinct decision.',
  'release.issue': 'projectId, versionId and issue {issueId, releaseId, featureId, observationId, evidenceRefs, source, note, followUp}; see the complete example.',
  'release.association.record': 'projectId, versionId, associationId, target and receipt; see the complete fixed-context receipt example.',
  'release.association.get': 'projectId, versionId and associationId.', 'release.association.list': 'projectId and versionId; optional offset and limit (1–50).',
  'release.association.reconcile': 'projectId, versionId, associationId and report {reportId, requestId, requestDigest, materialsDigest, launch}.',
  'release.control-tool': 'projectId, versionId, expectedVersionRevision, observationId, releaseId, featureId, context, componentId, componentVersion, nodeIds and window {from, to}.',
}
const outputs: Record<string, string> = {
  'release.list': 'contractVersion, versions, total, offset and limit.',
  'release.get': 'ReleaseView: contractVersion, version, taskSummaries, staleTasks and featureTracking.',
  'release.context': 'ReleaseView plus principal {subject}, guidance, workMaterial, purpose, selection, guidanceDelivery and nativeSkill.',
  'release.task-versions': 'contractVersion, taskId, total, offset, limit and versions; each version summary includes planned and publishedIn.',
  'release.history': 'contractVersion, events, total, offset and limit; each event contains revision, action, actorId, operationId, body and at.',
  'release.create': 'ReleaseView: contractVersion, version, taskSummaries, staleTasks and featureTracking.',
  'release.plan': 'ReleaseView: contractVersion, version, taskSummaries, staleTasks and featureTracking.',
  'release.record': 'ReleaseView: contractVersion, version, taskSummaries, staleTasks and featureTracking; a recorded release is an actor-reported reference.',
  'release.observe': 'ReleaseView: contractVersion, version, taskSummaries, staleTasks and featureTracking; an observation does not confirm a feature.',
  'release.evidence': 'ReleaseView: contractVersion, version, taskSummaries, staleTasks and featureTracking.',
  'release.confirm': 'ReleaseView: contractVersion, version, taskSummaries, staleTasks and featureTracking; confirmation is recorded in version.confirmations.',
  'release.issue': 'ReleaseView: contractVersion, version, taskSummaries, staleTasks and featureTracking.',
  'release.association.get': 'ReleaseSessionAssociation and principal {subject}; attempts and reports are client-reported.',
  'release.association.list': 'contractVersion, total, offset, limit, associations and principal {subject}; associations are bounded metadata.',
  'release.association.record': 'ReleaseSessionAssociation and principal {subject}; its verification remains unverified.',
  'release.association.reconcile': 'ReleaseSessionAssociation and principal {subject}, including the original attempts and reports.',
  'release.control-tool': 'contractVersion, principal, tool, verification, input and saveAction; this is a tool capsule, not a recorded observation.',
}
export function releaseCliDocumentation(action: string, write: boolean): PluginCliActionDocumentation {
  const bound = ['release.list', 'release.get'].includes(action)
  const session = ['release.plan', 'release.record', 'release.observe', 'release.evidence', 'release.issue', 'release.confirm'].includes(action)
  if (!examples[action] || !descriptions[action] || !outputs[action]) throw new Error(`Missing release CLI documentation: ${action}`)
  return {
    summary: `Version planning and release tracking: ${action}`,
    inputSchema: { type: 'object', properties: { ...(bound ? { context: { type: 'string', description: 'Original native invocation; projectId defaults to launch focus and explicit projectId overrides it. Account/service identity remains checked.' } } : {}), input: { type: 'string', description: `JSON object: ${descriptions[action]} Do not include action, operationId or expectedRevision.` }, ...(write ? { 'operation-id': { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' }, 'expected-revision': { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } } : {}), ...(session ? { session: { type: 'string', description: sessionReportOption.description } } : {}) }, required: ['input', ...(write ? ['operation-id', 'expected-revision'] : [])], additionalProperties: false },
    outputSchema: { type: 'object', properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: { description: outputs[action] }, error: { type: 'object', description: 'Error code and message.' } }, required: ['status'] },
    examples: [{ description: 'Example action values', values: { input: JSON.stringify(examples[action]), ...(write ? { 'operation-id': 'release-op-1', 'expected-revision': action === 'release.create' || action === 'release.association.record' ? 0 : 1 } : {}) } }],
    errors: { 'invalid-input': 'The action data or evidence is invalid.', 'permission-denied': 'The current account lacks the required responsibility.', 'not-found': 'The selected release object or reference was not found.', 'revision-conflict': 'The revision, operation identity or confirmation basis conflicts.', 'result-unknown': 'Read the original version or repeat the identical operation identity before changing it.' },
  }
}

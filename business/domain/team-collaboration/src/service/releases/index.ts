// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, taskInVersion, mutationLock, clockSql, tableName, jsonField } from '../portable.js'
import type { Context } from '@deepseek-ai/cordis'
import type { BusinessPrincipal, PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { ControlObservation, FeatureEvidenceRef, ReleaseGuidance, ReleaseCommand, ReleaseVersionCommand, ReleaseVersion, ReleaseView, ReleaseWorkMaterial, TaskReleaseSummary, VersionPlan, ReleaseControlCapsule, ReleaseFeature } from '../../shared/releases/contract.js'
import { callReleaseAssociation } from './associations.js'
import { isReleaseAssociationCommand } from '../../shared/releases/association-validation.js'
import { checkedReleaseGuidance } from './guidance.js'
import { checkedReleaseCommand, reject, unique } from '../../shared/releases/validation.js'

export interface ReleaseDependencies {
  guidance: ReleaseGuidance
  taskSummaries(projectId: string, taskIds: string[], subject: string, callPlugin: CallBusinessPlugin): Promise<TaskReleaseSummary[]>
}
type WriteCommand = Extract<ReleaseVersionCommand, { operationId: string }>
const now = () => new Date().toISOString()
const tasksIn = (plan: VersionPlan) => plan.features.flatMap(feature => feature.tasks)
const taskIdsIn = (version: ReleaseVersion) => [...new Set([...tasksIn(version.plan), ...version.releases.flatMap(release => tasksIn(release.plan))].map(task => task.taskId))]
const summary = (version: ReleaseVersion) => ({ projectId: version.projectId, versionId: version.versionId, revision: version.revision,
  label: version.plan.label, goal: version.plan.goal, targetAt: version.plan.targetAt, ownerId: version.plan.ownerId,
  readiness: version.plan.readiness, featureCount: version.plan.features.length, releaseCount: version.releases.length, updatedAt: version.updatedAt })
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).filter(key => (value as Record<string, unknown>)[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`
  return JSON.stringify(value) ?? reject(400, 'invalid-json', 'release data must be JSON')
}
async function load(db: PluginDatabaseTransaction, projectId: string, versionId: string): Promise<ReleaseVersion> {
  const rows = await runSql<{ body: ReleaseVersion }>(db, `SELECT body FROM ${tableName(db,'release_versions')} WHERE project_id=$1 AND version_id=$2`, [projectId, versionId])
  return rows.rows[0]?.body ?? reject(404, 'version-not-found', 'release version not found in project')
}
export function registerReleaseModule(ctx: Context, database: PluginDatabase, dependencies: ReleaseDependencies) {
  const guidance = checkedReleaseGuidance(dependencies.guidance)
  const guidanceRef = { id: guidance.id, componentId: guidance.componentId }
  async function authorize(command: ReleaseCommand, subject: string, callPlugin: CallBusinessPlugin): Promise<boolean> {
    const result = await callPlugin('project-management-server', { action: 'project.get', projectId: command.projectId }) as {
      contractVersion?: number; project?: { projectId?: string }; permissions?: { read?: boolean; write?: boolean }
    }
    if (result?.contractVersion !== 1 || result.project?.projectId !== command.projectId || result.permissions?.read !== true) reject(403, 'project-access-denied', 'project read access required')
    if (!subject) reject(401, 'identity-required', 'business identity required')
    return result.permissions.write === true
  }
  async function summaries(version: ReleaseVersion, subject: string, callPlugin: CallBusinessPlugin): Promise<TaskReleaseSummary[]> {
    return checkedSummaries(version.projectId, taskIdsIn(version), subject, callPlugin)
  }
  async function checkedSummaries(projectId: string, taskIds: string[], subject: string, callPlugin: CallBusinessPlugin) {
    if (!taskIds.length) return []
    const values = await dependencies.taskSummaries(projectId, taskIds, subject, callPlugin)
    unique(values.map(task => task.taskId), 'task summary')
    if (values.length !== taskIds.length || values.some(task => task.projectId !== projectId || !taskIds.includes(task.taskId) || !Number.isSafeInteger(task.revision) || task.revision < 1)) reject(503, 'task-contract-invalid', 'task provider returned incomplete or foreign summaries')
    return values
  }
  async function view(version: ReleaseVersion, subject: string, callPlugin: CallBusinessPlugin): Promise<ReleaseView> {
    const taskSummaries = await summaries(version, subject, callPlugin)
    const references = [{ scope: 'plan', plan: version.plan }, ...version.releases.map(release => ({ scope: release.releaseId, plan: release.plan }))]
    const staleTasks = references.flatMap(({ scope, plan }) => tasksIn(plan).flatMap(task => {
      const current = taskSummaries.find(value => value.taskId === task.taskId)!
      return current.revision === task.revision ? [] : [{ taskId: task.taskId, adoptedRevision: task.revision, currentRevision: current.revision, scope }]
    }))
    const featureTracking = version.releases.flatMap(release => release.plan.features.map(feature => ({ releaseId: release.releaseId, featureId: feature.featureId,
      upgradeObservationIds: version.observations.filter(observation => observation.releaseId === release.releaseId && observation.featureIds.includes(feature.featureId)).map(observation => observation.observationId),
      manualEvidenceRefs: version.evidence.filter(evidence => evidence.releaseId === release.releaseId && evidence.featureId === feature.featureId).map(evidence => ({ evidenceId: evidence.evidenceId, version: evidence.version })),
      featureUsageMetric: { state: 'unsupported' as const, reason: 'No verified feature-level usage metric is connected; component upgrade snapshots and manual verification remain separate.' } })))
    return { contractVersion: 1, version, taskSummaries, staleTasks, featureTracking }
  }
  async function validatePlan(projectId: string, plan: VersionPlan, subject: string, callPlugin: CallBusinessPlugin) {
    unique(plan.features.map(feature => feature.featureId), 'feature ID')
    if (plan.readiness === 'ready' && !plan.preparation.trim()) reject(400, 'release-preparation-required', 'ready versions require an explicit preparation note')
    const refs = tasksIn(plan)
    for (const feature of plan.features) unique(feature.tasks.map(task => task.taskId), 'task in feature')
    for (const ref of refs) if (refs.some(other => other.taskId === ref.taskId && other.revision !== ref.revision)) reject(400, 'task-basis-inconsistent', 'task revisions disagree across features')
    unique(plan.participantIds ?? [], 'version participant')
    for (const feature of plan.features) unique(feature.participantIds ?? [], 'feature participant')
    const owners = [...new Set([plan.ownerId, ...(plan.participantIds ?? []), ...plan.features.flatMap(feature => [feature.ownerId, ...(feature.participantIds ?? [])])])]
    if (owners.length > 200) reject(400, 'participant-capacity', 'at most 200 unique Owners and designated participants per version')
    const membership = await callPlugin('project-management-server', { action: 'project.membership', projectId, subjects: owners }) as {
      contractVersion?: number; projectId?: string; policy?: string; subjects?: Array<{ subject: string; eligible: boolean }>
    }
    if (membership?.contractVersion !== 1 || membership.projectId !== projectId || membership.policy !== 'team-members' || !Array.isArray(membership.subjects) || membership.subjects.length !== owners.length || new Set(membership.subjects.map(value => value.subject)).size !== owners.length || membership.subjects.some(value => !owners.includes(value.subject) || typeof value.eligible !== 'boolean')) reject(503, 'membership-contract-invalid', 'project membership provider returned invalid results')
    if (membership.subjects.some(value => !value.eligible)) reject(403, 'owner-not-member', 'version and feature Owners must be project members')
    const values = await checkedSummaries(projectId, [...new Set(refs.map(task => task.taskId))], subject, callPlugin)
    if (refs.some(ref => values.find(task => task.taskId === ref.taskId)!.revision !== ref.revision)) reject(409, 'task-revision-conflict', 'task scope uses an outdated revision')
  }
  function authorizeWork(plan: VersionPlan, feature: ReleaseFeature | null, subject: string) {
    if (plan.ownerId !== subject && !plan.participantIds?.includes(subject) && feature?.ownerId !== subject && !feature?.participantIds?.includes(subject)) reject(403, 'work-responsibility-required', 'release work requires version or feature Owner or designated participant')
  }
  function published(version: ReleaseVersion, releaseId: string) {
    return version.releases.find(release => release.releaseId === releaseId) ?? reject(404, 'release-not-found', 'published release not found')
  }
  function featureIn(version: ReleaseVersion, releaseId: string, featureId: string) {
    const release = published(version, releaseId)
    const feature = release.plan.features.find(feature => feature.featureId === featureId) ?? reject(404, 'feature-not-found', 'feature not in published scope')
    return { release, feature }
  }
  function basis(version: ReleaseVersion, releaseId: string, featureId: string, observationId: string | null) {
    const { feature } = featureIn(version, releaseId, featureId)
    const observation = observationId === null ? null : version.observations.find(value => value.observationId === observationId && value.releaseId === releaseId && value.featureIds.includes(featureId)) ?? reject(404, 'observation-not-found', 'upgrade observation does not belong to the published feature scope')
    return { feature, observation }
  }
  function evidenceBasis(version: ReleaseVersion, releaseId: string, featureId: string, refs: FeatureEvidenceRef[]) {
    unique(refs.map(ref => ref.evidenceId), 'evidence reference')
    return refs.map(ref => version.evidence.find(evidence => evidence.evidenceId === ref.evidenceId && evidence.version === ref.version && evidence.releaseId === releaseId && evidence.featureId === featureId) ?? reject(404, 'evidence-not-found', 'manual evidence does not belong to the published feature or version'))
  }
  function authorizeMutation(command: WriteCommand, version: ReleaseVersion | null, subject: string, projectWrite: boolean) {
    if (command.action === 'release.create') {
      if (!projectWrite) reject(403, 'project-write-denied', 'project management authorization required to create a version')
      return
    }
    if (!version) reject(404, 'version-not-found', 'version not found')
    if (command.action === 'release.plan' || command.action === 'release.record') {
      if (!projectWrite && version.plan.ownerId !== subject) reject(403, 'version-owner-required', 'only the version Owner or project manager may change a plan or record a release')
      return
    }
    if (command.action === 'release.observe') {
      const release = published(version, command.observation.releaseId)
      const features = command.observation.featureIds.map(id => featureIn(version, release.releaseId, id).feature)
      if (release.plan.ownerId !== subject && features.some(feature => feature.ownerId !== subject)) reject(403, 'tracking-responsibility-required', 'upgrade observation requires responsibility for every selected feature')
      return
    }
    const target = command.action === 'release.evidence' ? command.evidence : command.action === 'release.confirm' ? command.confirmation : command.issue
    const { release, feature } = featureIn(version, target.releaseId, target.featureId)
    if (command.action === 'release.confirm') {
      if (feature.ownerId !== subject) reject(403, 'feature-owner-required', 'only the published feature Owner may confirm a dimension')
    } else if (feature.ownerId !== subject && release.plan.ownerId !== subject) reject(403, 'tracking-responsibility-required', 'tracking requires published version or feature responsibility')
  }
  function validateObservation(version: ReleaseVersion, observation: ControlObservation) {
    const release = published(version, observation.releaseId)
    const mapping = observation.mapping
    unique(observation.featureIds, 'observation feature')
    for (const featureId of observation.featureIds) featureIn(version, observation.releaseId, featureId)
    unique(mapping.nodeIds, 'selected client')
    if (observation.source.environment !== release.fact.environment || !release.fact.components.some(item => item.componentId === mapping.componentId && item.version === mapping.version)) reject(400, 'observation-mapping-invalid', 'observation must map to the published environment and component version')
    if (version.observations.some(value => value.observationId === observation.observationId)) reject(409, 'observation-exists', 'observation ID already recorded')
    const start = Date.parse(observation.startedAt), end = Date.parse(observation.collectedAt)
    if (start < Date.parse(release.fact.releasedAt) || Date.parse(observation.window.from) < Date.parse(release.fact.releasedAt) || start > end || end > Date.now() + 60_000 || Date.parse(observation.window.from) > Date.parse(observation.window.to) || Date.parse(observation.window.to) > end) reject(400, 'observation-time-invalid', 'invalid query/heartbeat window')
    if (observation.state === 'available' || observation.state === 'no-data') {
      const counts = observation.counts
      if (!counts || counts.total !== mapping.nodeIds.length || counts.matched + counts.different + counts.unknown + counts.missing !== counts.total || !observation.source.digest || !observation.source.serverFingerprint) reject(400, 'observation-counts-invalid', 'snapshot counts/digest are incomplete')
      const withData = counts.matched + counts.different
      if ((observation.state === 'available') !== (withData > 0)) reject(400, 'observation-state-invalid', 'data state must agree with observed versions')
      if (observation.completeness !== (counts.missing + counts.unknown > 0 ? 'partial' : 'selected-clients-snapshot')) reject(400, 'observation-completeness-invalid', 'snapshot completeness must reflect unknown/missing clients')
    } else if (observation.counts !== null || observation.source.digest !== null || observation.source.serverFingerprint !== null || observation.completeness !== 'none' || !observation.diagnostic) reject(400, 'observation-failure-invalid', 'failed/unsupported queries require explicit diagnostics and no counts')
  }
  async function mutate(command: WriteCommand, subject: string, callPlugin: CallBusinessPlugin, projectWrite: boolean): Promise<ReleaseView> {
    return database.transaction(async tx => {
      await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtext($1), 18743)', [command.projectId])
      const current = command.action === 'release.create' ? null : await load(tx, command.projectId, command.versionId)
      authorizeMutation(command, current, subject, projectWrite)
      const existing = await runSql<{ request: unknown; result: ReleaseView }>(tx, `SELECT request,result FROM ${tableName(tx,'release_operations')} WHERE project_id=$1 AND actor_id=$2 AND operation_id=$3`, [command.projectId, subject, command.operationId])
      if (existing.rowCount) {
        if (canonical(existing.rows[0].request) !== canonical(command)) reject(409, 'operation-content-conflict', 'operation ID already used for another request')
        return existing.rows[0].result
      }
      let version: ReleaseVersion
      if (command.action === 'release.create') {
        if (command.expectedRevision !== 0) reject(409, 'revision-conflict', 'creation requires expectedRevision 0')
        const exists = await runSql(tx, `SELECT 1 FROM ${tableName(tx,'release_versions')} WHERE project_id=$1 AND version_id=$2`, [command.projectId, command.versionId])
        if (exists.rowCount) reject(409, 'version-exists', 'version ID already exists')
        await validatePlan(command.projectId, command.plan, subject, callPlugin)
        const at = now()
        version = { contractVersion: 1, projectId: command.projectId, versionId: command.versionId, revision: 1, plan: command.plan,
          releases: [], observations: [], evidence: [], confirmations: [], issues: [], createdAt: at, updatedAt: at, createdBy: subject }
      } else {
        version = current ?? reject(404, 'version-not-found', 'version not found')
        if (version.revision !== command.expectedRevision) reject(409, 'revision-conflict', 'version revision has changed')
        switch (command.action) {
          case 'release.plan': await validatePlan(command.projectId, command.plan, subject, callPlugin); version.plan = command.plan; break
          case 'release.record': {
            if (version.plan.readiness !== 'ready') reject(409, 'release-not-ready', 'complete release preparation before recording a release')
            if (version.releases.some(release => release.releaseId === command.releaseId || release.fact.provider === command.fact.provider && release.fact.recordId === command.fact.recordId && release.fact.environment === command.fact.environment)) reject(409, 'release-exists', 'release fact already recorded')
            if (Date.parse(command.fact.releasedAt) > Date.now() + 60_000) reject(400, 'release-time-invalid', 'actual release cannot be in the future')
            unique(command.fact.components.map(item => item.componentId), 'component')
            await validatePlan(command.projectId, version.plan, subject, callPlugin)
            const selected=new Set(tasksIn(version.plan).map(task=>task.taskId))
            const deliveries=(await summaries(version,subject,callPlugin)).filter(task=>selected.has(task.taskId))
            if(deliveries.some(task=>!Array.isArray(task.confirmedResultIds)))reject(503,'mission-pinning-unavailable','delivery provider did not supply exact confirmed submission identities')
            version.releases.push({ missions:deliveries.filter(task=>Array.isArray(task.confirmedResultIds)).map(task=>({missionId:task.taskId,taskRevision:task.revision,submissionIds:task.confirmedResultIds!,acceptance:task.status==='confirmed'?'confirmed' as const:'not-confirmed' as const,evidence:'fixed-delivery-revision' as const})),missionPinning:'fixed', releaseId: command.releaseId, planRevision: version.revision, plan: structuredClone(version.plan), fact: command.fact, recordedBy: subject, recordedAt: now(), verification: 'actor-reported-reference' })
            break
          }
          case 'release.observe': validateObservation(version, command.observation); version.observations.push({ ...command.observation, recordedBy: subject, recordedAt: now(), verification: 'actor-submitted-cli-observation' }); break
          case 'release.evidence': {
            const { release } = featureIn(version, command.evidence.releaseId, command.evidence.featureId)
            if (version.evidence.some(evidence => evidence.evidenceId === command.evidence.evidenceId)) reject(409, 'evidence-exists', 'manual evidence is immutable; submit a new evidence identity')
            if (!release.fact.components.some(component => component.componentId === command.evidence.target.componentId && component.version === command.evidence.target.version)) reject(400, 'evidence-target-invalid', 'manual verification must identify an exact released component')
            if (Date.parse(command.evidence.performedAt) < Date.parse(release.fact.releasedAt) || Date.parse(command.evidence.performedAt) > Date.now() + 60_000) reject(400, 'evidence-time-invalid', 'manual verification must occur after the release and before now')
            version.evidence.push({ ...command.evidence, version: 1, recordedBy: subject, recordedAt: now() }); break
          }
          case 'release.confirm': {
            const confirmation = command.confirmation
            const { observation } = basis(version, confirmation.releaseId, confirmation.featureId, confirmation.observationId)
            const evidence = evidenceBasis(version, confirmation.releaseId, confirmation.featureId, confirmation.evidenceRefs)
            if (version.confirmations.some(value => value.confirmationId === confirmation.confirmationId)) reject(409, 'confirmation-exists', 'confirmation ID already recorded')
            if (confirmation.conclusion === 'confirmed') {
              if (confirmation.dimension === 'upgrade') {
                if (!observation || observation.state !== 'available' || !observation.counts || observation.counts.matched < 1) reject(409, 'observation-unavailable', 'upgrade confirmation requires an available exact-version snapshot')
              } else if (!evidence.some(value => value.dimension === confirmation.dimension)) reject(409, 'feature-evidence-required', 'behavior or usage confirmation requires explicit manual verification evidence for that dimension')
            }
            version.confirmations.push({ ...confirmation, ownerId: subject, at: now() }); break
          }
          case 'release.issue': {
            basis(version, command.issue.releaseId, command.issue.featureId, command.issue.observationId)
            evidenceBasis(version, command.issue.releaseId, command.issue.featureId, command.issue.evidenceRefs)
            if (version.issues.some(issue => issue.issueId === command.issue.issueId)) reject(409, 'issue-exists', 'issue ID already recorded')
            if (command.issue.followUp) {
              const values = await checkedSummaries(command.projectId, [command.issue.followUp.taskId], subject, callPlugin)
              if (values[0].revision !== command.issue.followUp.revision) reject(409, 'task-revision-conflict', 'follow-up task revision changed')
            }
            version.issues.push({ ...command.issue, recordedBy: subject, at: now() }); break
          }
        }
        version.revision++; version.updatedAt = now()
      }
      if ([version.releases, version.observations, version.evidence, version.confirmations, version.issues].some(items => items.length > 100) || Buffer.byteLength(JSON.stringify(version)) > 750_000) reject(409, 'version-capacity', 'version history capacity reached')
      const result = await view(version, subject, callPlugin)
      await runSql(tx, `INSERT INTO ${tableName(tx,'release_versions')} (project_id,version_id,revision,body) VALUES ($1,$2,$3,$4) ${tx.dialect==='mysql' ? 'ON DUPLICATE KEY UPDATE' : 'ON CONFLICT(project_id,version_id) DO UPDATE SET'} revision=${tx.dialect==='mysql' ? 'VALUES(revision)' : 'EXCLUDED.revision'},body=${tx.dialect==='mysql' ? 'VALUES(body)' : 'EXCLUDED.body'},updated_at=${clockSql(tx)}`, [version.projectId, version.versionId, version.revision, JSON.stringify(version)])
      await runSql(tx, `INSERT INTO ${tableName(tx,'release_events')} (project_id,version_id,revision,action,actor_id,operation_id,body) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [version.projectId, version.versionId, version.revision, command.action, subject, command.operationId, JSON.stringify(command)])
      await runSql(tx, `INSERT INTO ${tableName(tx,'release_operations')} (project_id,actor_id,operation_id,request,result) VALUES ($1,$2,$3,$4,$5)`, [command.projectId, subject, command.operationId, JSON.stringify(command), JSON.stringify(result)])
      return JSON.parse(JSON.stringify(result)) as ReleaseView
    })
  }
  return {
    async call(value: unknown, principal?: BusinessPrincipal, callPlugin?: CallBusinessPlugin): Promise<unknown> {
      const command = checkedReleaseCommand(value)
      const subject = principal?.subject ?? reject(401, 'identity-required', 'business identity required')
      const peer = callPlugin ?? reject(503, 'project-provider-unavailable', 'project provider is not available')
      return ctx.observe.run(`collab.${command.action}`, { componentId: 'team-collaboration-server', action: command.action, 'business.scope': 'team-collaboration' }, async operation => {
        const projectWrite = await authorize(command, subject, peer)
        if (isReleaseAssociationCommand(command)) {
          const result = await callReleaseAssociation(database, command, subject)
          operation.result({ outcome: 'operationId' in command ? 'committed' : 'read', projectId: command.projectId })
          return { ...(result as Record<string, unknown>), principal: { subject } }
        }
        let result: unknown
        if ('operationId' in command) result = await mutate(command, subject, peer, projectWrite)
        else switch (command.action) {
          case 'release.control-tool': {
            const version = await load(database, command.projectId, command.versionId)
            if (version.revision !== command.expectedVersionRevision) reject(409, 'version-basis-changed', 'read the current version before selecting an upgrade query')
            const { release, feature } = featureIn(version, command.releaseId, command.featureId)
            authorizeWork(release.plan, feature, subject)
            if (!release.fact.components.some(item => item.componentId === command.componentId && item.version === command.componentVersion)) reject(400, 'observation-mapping-invalid', 'query component must exactly match the published component version')
            unique(command.nodeIds, 'selected client')
            const from = Date.parse(command.window.from), to = Date.parse(command.window.to)
            if (from < Date.parse(release.fact.releasedAt) || from > to || to > Date.now()) reject(400, 'observation-time-invalid', 'query heartbeat window must follow publication and end before collection')
            const capsule: ReleaseControlCapsule = { contractVersion: 1, principal: { subject }, tool: guidance.controlTool, verification: 'client-reported',
              input: { contractVersion: 1, projectId: command.projectId, versionId: command.versionId, versionRevision: version.revision,
                query: { observationId: command.observationId, releaseId: release.releaseId, featureIds: [feature.featureId], context: command.context,
                  environment: release.fact.environment, mapping: { componentId: command.componentId, version: command.componentVersion, nodeIds: command.nodeIds }, window: command.window } },
              saveAction: { action: 'release.observe', projectId: command.projectId, versionId: command.versionId } }
            result = capsule
            break
          }
          case 'release.get': case 'release.context': {
            const value = await view(await load(database, command.projectId, command.versionId), subject, peer)
            if (command.action === 'release.context') {
              if (command.expectedVersionRevision !== undefined && command.expectedVersionRevision !== value.version.revision) reject(409, 'version-basis-changed', 'version context changed since preparation')
              if (command.guidance && (command.guidance.id !== guidance.id || command.guidance.componentId !== guidance.componentId)) reject(409, 'guidance-basis-changed', 'requested release guidance is not in this installed artifact')
              const release = command.releaseId ? published(value.version, command.releaseId) : undefined
              const selectedPlan = release?.plan ?? value.version.plan
              const feature = command.featureId ? selectedPlan.features.find(feature => feature.featureId === command.featureId) ?? reject(404, 'feature-not-found', 'feature not in selected version scope') : null
              authorizeWork(selectedPlan, feature, subject)
              const workMaterial: ReleaseWorkMaterial = { contractVersion: 1, projectId: command.projectId, versionId: command.versionId, revision: value.version.revision,
                ...(command.featureId ? { featureId: command.featureId } : {}), ...(command.releaseId ? { releaseId: command.releaseId } : {}),
                summary: `${selectedPlan.label}: ${feature?.title ?? selectedPlan.goal}`, guidance: guidanceRef,
                contextAction: { action: 'release.context', projectId: command.projectId, versionId: command.versionId, expectedVersionRevision: value.version.revision, guidance: guidanceRef, ...(command.featureId ? { featureId: command.featureId } : {}), ...(command.releaseId ? { releaseId: command.releaseId } : {}) },
                returnActions: ['release.plan', 'release.record', 'release.observe', 'release.evidence', 'release.confirm', 'release.issue'] }
              result = { ...value, principal: { subject }, guidance, workMaterial, purpose: 'release-tracking', selection: { versionId: command.versionId, revision: value.version.revision, releaseId: release?.releaseId ?? null, feature },
                guidanceDelivery: 'business-guidance', nativeSkill: guidance.nativeSkill }
            } else result = value
            break
          }
          case 'release.list': {
            const offset = command.offset ?? 0, limit = command.limit ?? 20
            const total = await runSql<{ total: number }>(database, `SELECT count(*)${database.dialect==='postgres' ? '::int' : ''} AS total FROM ${tableName(database,'release_versions')} WHERE project_id=$1 AND ($2${database.dialect==='postgres' ? '::text' : ''} IS NULL OR ${database.dialect==='postgres'?'strpos':'instr'}(lower(${jsonField(database,'body','plan.label')}),lower($2))>0 OR ${database.dialect==='postgres'?'strpos':'instr'}(lower(${jsonField(database,'body','plan.goal')}),lower($2))>0 OR ${database.dialect==='postgres'?'strpos':'instr'}(lower(version_id),lower($2))>0)`, [command.projectId, command.query ?? null])
            const rows = await runSql<{ body: ReleaseVersion }>(database, `SELECT body FROM ${tableName(database,'release_versions')} WHERE project_id=$1 AND ($2${database.dialect==='postgres' ? '::text' : ''} IS NULL OR ${database.dialect==='postgres'?'strpos':'instr'}(lower(${jsonField(database,'body','plan.label')}),lower($2))>0 OR ${database.dialect==='postgres'?'strpos':'instr'}(lower(${jsonField(database,'body','plan.goal')}),lower($2))>0 OR ${database.dialect==='postgres'?'strpos':'instr'}(lower(version_id),lower($2))>0) ORDER BY updated_at DESC,version_id LIMIT $3 OFFSET $4`, [command.projectId, command.query ?? null, limit, offset])
            result = { contractVersion: 1, versions: rows.rows.map(row => summary(row.body)), total: total.rows[0].total, offset, limit }; break
          }
          case 'release.task-versions': {
            await checkedSummaries(command.projectId, [command.taskId], subject, peer)
            const offset = command.offset ?? 0, limit = command.limit ?? 20
            const where = `project_id=$1 AND ${taskInVersion(database,'body','$2')}`
            const total = await runSql<{ total: number }>(database, `SELECT count(*)${database.dialect==='postgres' ? '::int' : ''} AS total FROM ${tableName(database,'release_versions')} WHERE ${where}`, [command.projectId, command.taskId])
            const rows = await runSql<{ body: ReleaseVersion }>(database, `SELECT body FROM ${tableName(database,'release_versions')} WHERE ${where} ORDER BY updated_at DESC,version_id LIMIT $3 OFFSET $4`, [command.projectId, command.taskId, limit, offset])
            result = { contractVersion: 1, taskId: command.taskId, total: total.rows[0].total, offset, limit, versions: rows.rows.map(({ body }) => ({ ...summary(body), planned: tasksIn(body.plan).some(task => task.taskId === command.taskId), publishedIn: body.releases.filter(release => tasksIn(release.plan).some(task => task.taskId === command.taskId)).map(release => release.releaseId) })) }; break
          }
          case 'release.history': {
            await load(database, command.projectId, command.versionId)
            const offset = command.offset ?? 0, limit = command.limit ?? 20
            const total = await runSql<{ total: number }>(database, `SELECT count(*)${database.dialect==='postgres' ? '::int' : ''} AS total FROM ${tableName(database,'release_events')} WHERE project_id=$1 AND version_id=$2`, [command.projectId, command.versionId])
            const rows = await runSql(database, `SELECT revision,action,actor_id AS "actorId",operation_id AS "operationId",body,at FROM ${tableName(database,'release_events')} WHERE project_id=$1 AND version_id=$2 ORDER BY revision DESC LIMIT $3 OFFSET $4`, [command.projectId, command.versionId, limit, offset])
            result = { contractVersion: 1, events: rows.rows, total: total.rows[0].total, offset, limit }; break
          }
        }
        operation.result({ outcome: 'operationId' in command ? 'committed' : 'read', projectId: command.projectId })
        return result
      })
    },
  }
}

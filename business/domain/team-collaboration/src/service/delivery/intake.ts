// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { ConclusionRecord, FormationRecord, InputRecord, IntakeReceipt, LegacyMigrationRecord } from '@icode-teams/plugin-sdk/foundation/intake-collaboration'
import type { InputReference } from '../../../contracts/contract.js'
import { digestOf } from './model.js'
import { fail } from '../store.js'

export class DeliveryIntakeProvider {
  constructor(
    private readonly call: CallBusinessPlugin,
    private readonly actorId: string,
    private readonly hasPeerPlugin?: (componentId: string) => boolean,
  ) {}
  private callIntake(input: unknown): Promise<unknown> {
    if (this.hasPeerPlugin && !this.hasPeerPlugin('requirement-intake-server')) fail(503, 'requirement-intake-server is not available')
    return this.call('requirement-intake-server', input)
  }
  async authorizeCandidate(projectId: string, candidateId: string): Promise<void> {
    await this.callIntake({ contractVersion: 1, action: 'collaboration.formation.get', projectId, candidateId })
  }
  async reserveCandidate(projectId: string, candidateId: string, expectedRevision: number, conclusionVersion: number, operationId: string): Promise<FormationRecord> {
    const receipt = await this.callIntake({ contractVersion: 1, action: 'collaboration.formation.reserve', projectId, candidateId, expectedRevision, conclusionVersion, operationId }) as IntakeReceipt<FormationRecord>
    const formation = receipt?.result
    if (receipt?.contractVersion !== 1 || receipt.operationId !== operationId || !formation || formation.operationId !== operationId || formation.reservedBy !== this.actorId
      || formation.candidate?.candidateId !== candidateId || formation.candidate.revision !== expectedRevision || formation.conclusion?.candidateId !== candidateId || formation.conclusion.version !== conclusionVersion
      || !Array.isArray(formation.inputs) || !['reserved', 'linked'].includes(formation.state)) fail(502, 'invalid candidate reservation receipt')
    return formation
  }
  async readConclusion(projectId: string, candidateId: string, version: number): Promise<ConclusionRecord> {
    const result = await this.callIntake({ contractVersion: 1, action: 'collaboration.conclusion.get', projectId, conclusion: { candidateId, version } }) as ConclusionRecord
    if (result?.projectId !== projectId || result.ref?.candidateId !== candidateId || result.ref.version !== version || !result.body || !Array.isArray(result.inputs)) fail(502, 'invalid candidate conclusion response')
    return result
  }
  async inputReferences(projectId: string, conclusion: ConclusionRecord): Promise<InputReference[]> {
    const references: InputReference[] = []
    for (let offset = 0; offset < conclusion.inputs.length; offset += 4) {
      const outcomes = await Promise.allSettled(conclusion.inputs.slice(offset, offset + 4).map(async input => {
        const record = await this.callIntake({ contractVersion: 1, action: 'collaboration.input.get', projectId, input }) as InputRecord
        if (record?.projectId !== projectId || record.ref?.inputId !== input.inputId || record.ref.sourceId !== input.sourceId || record.ref.digest !== input.digest || typeof record.externalVersion !== 'string') fail(409, 'formation input no longer matches its fixed source identity')
        return { provider: 'requirement-intake', kind: 'input', id: input.inputId, revision: record.externalVersion, digest: input.digest, scope: { sourceId: input.sourceId } }
      }))
      for (const outcome of outcomes) { if (outcome.status === 'rejected') throw outcome.reason; references.push(outcome.value) }
    }
    return references
  }

  async linkCandidate(projectId: string, candidateId: string, conclusionVersion: number, operationId: string, taskId: string): Promise<void> {
    const receipt = await this.callIntake({ contractVersion: 1, action: 'collaboration.formation.link', projectId, candidateId, conclusionVersion, expectedRevision: 1, operationId, task: { componentId: 'team-collaboration-server', projectId, taskId } }) as IntakeReceipt<FormationRecord>
    if (receipt?.contractVersion !== 1 || receipt.operationId !== operationId || receipt.result?.state !== 'linked' || receipt.result.task?.taskId !== taskId || receipt.result.task.projectId !== projectId) fail(502, 'candidate task linkage was not confirmed')
  }
  async authorizeLegacy(projectId: string, legacyTaskId: string): Promise<void> {
    await this.callIntake({ contractVersion: 1, action: 'collaboration.legacy.get', projectId, legacyTaskId })
  }
  async reserveLegacy(projectId: string, legacyTaskId: string, expectedStatusVersion: number, operationId: string): Promise<LegacyMigrationRecord> {
    const receipt = await this.callIntake({ contractVersion: 1, action: 'collaboration.legacy.reserve', projectId, legacyTaskId, expectedStatusVersion, operationId }) as IntakeReceipt<LegacyMigrationRecord>
    const migration = receipt?.result
    if (receipt?.contractVersion !== 1 || receipt.operationId !== operationId || !migration || migration.projectId !== projectId || migration.legacyTaskId !== legacyTaskId
      || migration.operationId !== operationId || migration.reservedBy !== this.actorId || migration.snapshot?.provider !== 'requirement-intake-server' || migration.snapshot.task?.taskId !== legacyTaskId
      || migration.snapshot.task.statusVersion !== expectedStatusVersion || migration.snapshot.authority?.subject !== this.actorId || migration.snapshot.authority.policy !== 'legacy-team-member-and-source-confirmer'
      || !/^[a-f0-9]{64}$/.test(migration.snapshotDigest) || digestOf(migration.snapshot) !== migration.snapshotDigest) fail(502, 'invalid legacy migration reservation')
    return migration
  }
  async linkLegacy(projectId: string, migration: LegacyMigrationRecord, taskId: string): Promise<void> {
    const receipt = await this.callIntake({ contractVersion: 1, action: 'collaboration.legacy.link', projectId, operationId: migration.operationId, legacyTaskId: migration.legacyTaskId,
      expectedMigrationRevision: 1, snapshotDigest: migration.snapshotDigest, task: { componentId: 'team-collaboration-server', projectId, taskId } }) as IntakeReceipt<LegacyMigrationRecord>
    if (receipt?.contractVersion !== 1 || receipt.operationId !== migration.operationId || receipt.result?.state !== 'linked' || receipt.result.task?.taskId !== taskId || receipt.result.task.projectId !== projectId || receipt.result.snapshotDigest !== migration.snapshotDigest) fail(502, 'legacy task linkage was not confirmed')
  }
}

export type DeliveryIntakePort = Pick<DeliveryIntakeProvider, 'authorizeCandidate' | 'reserveCandidate' | 'readConclusion' | 'inputReferences' | 'linkCandidate' | 'authorizeLegacy' | 'reserveLegacy' | 'linkLegacy'>

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SharedTemplateVersion } from '../../../contracts/shared-templates.js'
import type { WorkflowDraft } from '../../../contracts/authoring.js'
import type { WorkflowDefinition } from '../../../contracts/contract.js'
import type { ExperienceWorkflow } from '@icode-teams/plugin-sdk/ui/workspace'

export interface SyncedDraftRef {
  requestId: string
  revision: number
  operationId: string
}

export type DraftSyncDisposition =
  | 'apply-from-basis'
  | 'apply-next-revision'
  | 'already-synced'
  | 'stale-revision'
  | 'conflict'

export function isValidDraftRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
}

export function classifyDraftSync(input: {
  requestId: string
  basisSource: string
  basisManifestSha256: string
  incomingDraft: Pick<WorkflowDraft, 'revision' | 'operationId' | 'source' | 'manifest'>
  currentSource: string
  currentManifestSha256: string
  returnedRequestId?: string
  returnedDraft?: Pick<WorkflowDraft, 'revision' | 'operationId' | 'source' | 'manifest'>
}): DraftSyncDisposition {
  const { requestId, basisSource, basisManifestSha256, incomingDraft, currentSource, currentManifestSha256, returnedRequestId, returnedDraft } = input
  if (returnedRequestId === requestId && returnedDraft
    && returnedDraft.source === currentSource
    && returnedDraft.manifest.manifestSha256 === currentManifestSha256) {
    if (incomingDraft.revision > returnedDraft.revision) return 'apply-next-revision'
    if (incomingDraft.revision === returnedDraft.revision
      && incomingDraft.operationId === returnedDraft.operationId
      && incomingDraft.source === returnedDraft.source
      && incomingDraft.manifest.manifestSha256 === returnedDraft.manifest.manifestSha256) {
      return 'already-synced'
    }
    return 'stale-revision'
  }
  if (basisSource === currentSource && basisManifestSha256 === currentManifestSha256) {
    return 'apply-from-basis'
  }
  return 'conflict'
}

export interface SharedWorkflowDraft { schema: 1; subject: string; binding: string; teamId: string; base: WorkflowDefinition; value: ExperienceWorkflow; published?: SharedTemplateVersion; seriesRevision: number; returnedDraft?: WorkflowDraft; returnedRequestId?: string }
export const sharedDraftPrefix = (binding: string, subject: string, teamId: string) => `shared-workflow-draft:${binding}:${subject}:${teamId}:`
export const sharedDraftKey = (binding: string, subject: string, teamId: string, id: string) => `${sharedDraftPrefix(binding, subject, teamId)}${id}`
export function readSharedDraft(binding: string, subject: string, teamId: string, id: string): SharedWorkflowDraft {
  const raw = localStorage.getItem(sharedDraftKey(binding, subject, teamId, id))
  if (raw === null) throw new Error('共享模板草稿不存在')
  const draft = JSON.parse(raw) as SharedWorkflowDraft
  if (draft.schema !== 1 || draft.subject !== subject || draft.binding !== binding || draft.teamId !== teamId || draft.base?.id !== id || draft.value?.id !== id || !Number.isSafeInteger(draft.seriesRevision) || draft.seriesRevision < 0 || draft.published && (draft.published.template.id !== id || (draft.published.ownerId !== subject && draft.published.ownerId !== 'builtin'))) throw new Error('共享模板草稿身份或依据无效')
  if (draft.returnedDraft && (typeof draft.returnedDraft.source !== 'string' || draft.returnedDraft.manifest?.id !== id || !Number.isSafeInteger(draft.returnedDraft.revision) || draft.returnedDraft.revision < 1 || typeof draft.returnedDraft.operationId !== 'string')) throw new Error('共享模板返回稿身份或修订无效')
  if (draft.returnedRequestId !== undefined && (!isValidDraftRequestId(draft.returnedRequestId) || !draft.returnedDraft)) throw new Error('共享模板返回稿会话标识无效')
  return draft
}

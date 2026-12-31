// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import type { DeploymentSelection, StoredDeploymentPreview } from '../contracts/deployment-records.js'
import type { mainTaskJournal } from './main-task-journal.js'
import { join } from 'node:path'
import { acquireFileLock } from '../../../../framework/shared/file-lock/file-lock.js'

interface MainPreviewRequest {
  candidateId: string; key: string; name: string; args: string[]; selection: DeploymentSelection
  requestIdentity: boolean; journal: Awaited<ReturnType<typeof mainTaskJournal>>
  command(args: string[]): Promise<any>
}

export async function mainPreviewRequest(input: MainPreviewRequest): Promise<StoredDeploymentPreview> {
  if (!input.requestIdentity) throw new Error('installed Control must support requestIdentity before deployment')
  return retainedPreviewRequest(input)
}

export async function recoverMainPreviewRequest(input: MainPreviewRequest & { recoverId: string }): Promise<StoredDeploymentPreview> {
  if (!/^[a-f0-9]{64}$/.test(input.recoverId)) throw new Error('recovery requires the exact original preview ID')
  return retainedPreviewRequest(input, input.recoverId)
}

async function retainedPreviewRequest(input: MainPreviewRequest, recoverId?: string): Promise<StoredDeploymentPreview> {
  const { journal, name } = input
  const unlock = await acquireFileLock(join(journal.directory, '.preview.lock'))
  try {
  type Intent = { candidateId: string; selection: DeploymentSelection; requestIdentity: boolean; requestKey?: string; requestExpiresAt: string; preview?: StoredDeploymentPreview }
  const previous = await journal.read<Intent>(name)
  if (previous && (previous.candidateId !== input.candidateId || !isDeepStrictEqual(previous.selection, input.selection))) throw new Error('original MAIN preview target or candidate differs')
  if (!/^[a-f0-9]{64}$/.test(input.key) || previous?.requestKey !== undefined && previous.requestKey !== input.key) throw new Error('original MAIN request key differs or is invalid')
  if (previous?.preview) {
    if (recoverId && recoverId !== previous.preview.id) throw new Error('recovery cannot replace the retained MAIN preview')
    return previous.preview
  }
  const intent: Intent = previous ?? { candidateId: input.candidateId, selection: input.selection, requestIdentity: true, requestKey: input.key, requestExpiresAt: new Date(Date.now() + 3_600_000).toISOString() }
  let preview: StoredDeploymentPreview
  if (recoverId !== undefined) {
    if (!previous || !/^[a-f0-9]{64}$/.test(recoverId)) throw new Error('recovery requires an existing preview intent and exact original ID')
    preview = (await input.command(['deployments', 'show', '--id', recoverId])).preview
    const actual = preview?.requestSelection ?? preview?.selection
    if (!preview || preview.id !== recoverId || preview.candidateId !== intent.candidateId || !actual
      || Object.entries(intent.selection).some(([key, value]) => (key !== 'targets' || !intent.selection.pluginIds) && !isDeepStrictEqual(actual[key as keyof DeploymentSelection], value))) throw new Error('original preview does not match the journal candidate and authorization')
  } else {
    if (previous && (!previous.requestIdentity || !previous.requestKey)) throw new Error(`MAIN ${name} preview outcome is unknown; query deployments list/show and resume with its original ID`)
    if (!previous) await journal.save(name, intent)
    preview = await input.command(['deployments', 'preview', ...input.args, '--request-key', input.key, '--request-expires-at', intent.requestExpiresAt])
  }
  if (!preview || !/^[a-f0-9]{64}$/.test(preview.id) || preview.candidateId !== input.candidateId) throw new Error('Control returned a different MAIN preview identity')
  await journal.save(name, { ...intent, preview })
  return preview
  } finally { await unlock() }
}

export async function readMainControlHold(capabilities: { requestIdentity?: boolean } | undefined, command: MainPreviewRequest['command']) {
  if (!capabilities?.requestIdentity) throw new Error('installed Control must support requestIdentity and main-hold-status before deployment')
  const status = await command(['deployments', 'main-hold-status'])
  if (!status || !Object.hasOwn(status, 'hold') || !Array.isArray(status.deployments)
    || status.hold !== null && (!/^[a-f0-9]{64}$/.test(status.hold?.candidateId ?? '') || typeof status.hold?.createdBy !== 'string' || !Number.isFinite(Date.parse(status.hold?.createdAt)))) throw new Error('installed Control returned an unsupported main hold status')
  return status
}

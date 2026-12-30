// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { contextIdentity, ownerCall } from '@icode-teams/plugin-sdk/ui/workspace'
const jobs = new Map<string, { pending: boolean; error?: string }>()
const events = new EventTarget()
const key = (context: UiMountContext, projectId: string) => JSON.stringify([contextIdentity(context), projectId])
export function initialization(context: UiMountContext, projectId: string) {
  const id = key(context, projectId)
  return {
    state: () => jobs.get(id),
    subscribe: (fn: () => void) => {
      events.addEventListener(id, fn)
      return () => events.removeEventListener(id, fn)
    },
  }
}
export function initializeArchitecture(context: UiMountContext, projectId: string, revision: number) {
  const id = key(context, projectId)
  if (jobs.get(id)?.pending) return
  jobs.set(id, { pending: true })
  const background = { ...context, signal: AbortSignal.timeout(240000) }
  void ownerCall(
    background,
    'project-architecture',
    {
      action: 'architecture.initialize',
      projectId,
      expectedRevision: revision,
      expectedIdentity: contextIdentity(context),
    },
    background.signal,
    { timeoutMs: 240000 },
  )
    .then(
      () => {
        jobs.delete(id)
      },
      (error) => {
        jobs.set(id, { pending: false, error: error instanceof Error ? error.message : String(error) })
      },
    )
    .finally(() => events.dispatchEvent(new Event(id)))
}

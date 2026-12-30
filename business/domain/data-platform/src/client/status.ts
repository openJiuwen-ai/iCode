// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AuthState, DependencyEntry, HookStatus, LockState, ServerState, StatusProjection, SyncStatus, TaskQueueStatus } from '../contract.js'
import type { CapturePipeline } from './capture.js'
import type { LocalStore } from './store.js'

const LOCK_STATE: LockState = 'unsupported'

export interface StatusInputs {
  componentId: string
  version: string
  store: LocalStore
  capture: CapturePipeline
  auth: { state: AuthState; detail?: string }
  server: ServerState
  hooks: HookStatus
  dependencies: DependencyEntry[]
  sync: SyncStatus
  tasks?: TaskQueueStatus
  drain: 'trigger-only' | 'scheduled'
  businessUrl?: string
}

export function remoteEndpoint(businessUrl: string | undefined): string | undefined {
  if (businessUrl === undefined) return undefined
  let url: URL
  try {
    url = new URL(businessUrl)
  } catch (error) {
    throw new Error(`businessUrl 不是合法的 origin：${error instanceof Error ? error.message : String(error)}`)
  }
  return url.port === '' ? url.origin : `${url.protocol}//${url.hostname}:${url.port}`
}

export function projectStatus(inputs: StatusInputs): StatusProjection {
  const { store, capture } = inputs
  const local = store.state()
  const collection = store.collectionConfig()
  const evidence = capture.evidence()
  return {
    componentId: inputs.componentId,
    version: inputs.version,
    capture: collection.sessionsRoot ? 'ready' : 'unconfigured',
    collection: {
      ...collection,
      observedSessions: evidence.observedSessions,
      observedRepositories: evidence.observedRepositories,
      captureFailures: evidence.captureFailures,
    },
    auth: inputs.auth.state,
    server: inputs.server,
    ...(remoteEndpoint(inputs.businessUrl) === undefined ? {} : { remoteEndpoint: remoteEndpoint(inputs.businessUrl)! }),
    drain: inputs.drain,
    storage: local.storage,
    ...(local.corruption === undefined ? {} : { corruption: local.corruption }),
    lock: LOCK_STATE,
    consent: store.consentState(),
    queue: store.counts(),
    channels: store.channelCounts(),
    overflow: local.overflow,
    journal: capture.journalState(),
    hooks: inputs.hooks,
    cursor: capture.cursorStatus(),
    workspace: capture.workspaceStats(),
    sync: inputs.sync,
    ...(inputs.tasks === undefined ? {} : { tasks: inputs.tasks }),
    ...(local.lastSuccessAt === undefined ? {} : { lastSuccessAt: local.lastSuccessAt }),
    ...(local.lastError === undefined ? {} : { lastError: local.lastError }),
    ...(local.backoff === undefined ? {} : { backoff: local.backoff }),
    dependencies: inputs.dependencies,
  }
}

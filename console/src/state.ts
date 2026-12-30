// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { evictDeploymentArchives } from '../../operations/applications/deployment/src/delivery/deployment-archive.js'
import { randomUUID } from 'node:crypto'

import { sha256 } from '../../engineering/release/src/releases.js'
import { pendingOperationsByNode } from '../../operations/applications/src/operations/index.js'
import type { Store } from './types.js'
import type { FleetNode as StoredNode } from '../../operations/devices/src/fleet/index.js'
import type { StoredChangeSet as StoredFeatureRollout } from '../../operations/applications/deployment/src/delivery/change-set.js'
import type { ObserveMetricsRecorder } from '../../observability/telemetry/src/metrics/recorder.js'

import { bindFileSnapshotReader, prepareDeploymentArchives, prepareReleaseSnapshotFiles, splitDeploymentState, writeSnapshot, type DeploymentReference } from './persistence.js'
import { createHeartbeatWriter, prepareArrayCheckpoint, restoreHeartbeatNodes, type CommittedHeartbeatNodes, type HeartbeatWriterOptions } from './heartbeat-snapshot.js'
export { applyHeartbeatNodes } from './heartbeat-snapshot.js'
export { writeSnapshot } from './persistence.js'

export interface OperationReference { sha256: string }

export interface LoadedOperationSnapshot {
  reference: OperationReference & { slot: 0 | 1 }
  bytes: Buffer
}

export function parseOperationHistory(json: string): Store['operations'] {
  const operations: Store['operations'] = JSON.parse(json)
  if (!Array.isArray(operations) || operations.length < 1024) return operations
  const strings = new Map<string, string>()
  const share = (value: string) => {
    const existing = strings.get(value)
    if (existing !== undefined) return existing
    if (strings.size < 8192) strings.set(value, value)
    return value
  }
  let previous: Store['operations'][number] | undefined
  for (const operation of operations) {
    if (!operation || typeof operation !== 'object') continue
    if (typeof operation.nodeId === 'string') operation.nodeId = share(operation.nodeId)
    if (typeof operation.createdBy === 'string') operation.createdBy = share(operation.createdBy)
    if (previous) {
      if (typeof operation.kind === 'string' && operation.kind === previous.kind) operation.kind = previous.kind
      if (typeof operation.status === 'string' && operation.status === previous.status) operation.status = previous.status
      if (typeof operation.createdAt === 'string' && operation.createdAt === previous.createdAt) operation.createdAt = previous.createdAt
    }
    if (typeof operation.completedAt === 'string' && operation.completedAt === operation.createdAt) operation.completedAt = operation.createdAt
    previous = operation
  }
  return operations
}

export interface ControlStateCommit {
  store: Store
  operationsChanged: boolean
  scope?: 'identity' | 'current'
  changed?: { nodes: StoredNode[]; releases: StoredFeatureRollout[]; deferNodes?: boolean; deferClientUpdates?: boolean }
}

export interface ControlStateCommitOutcome {
  committed: string
  committedOperations: string | Buffer
  committedNodes: CommittedHeartbeatNodes
  committedClientUpdates?: string
  committedDeployment?: Buffer
}

export interface ClientUpdateProgressEntry {
  requestId: string
  nodeId: string
  targetId: string
  revision: number
  phase?: import('../../operations/applications/deployment/contracts/client-update.js').ClientUpdatePhase
  preparedAt?: string
  appliedAt?: string
  error?: string
  staleReport?: import('../../operations/applications/deployment/contracts/client-update.js').ClientUpdateStaleReport
}

export interface ClientUpdateProgressSnapshot {
  progressRevision: string
  entries: ClientUpdateProgressEntry[]
}

export function extractClientUpdateProgress(store: Store): ClientUpdateProgressSnapshot {
  const entries: ClientUpdateProgressEntry[] = []
  for (const row of store.clientUpdates ?? []) {
    if (!row.authorizedAt) continue
    for (const device of row.devices) {
      if (!device.targetId || device.revision === undefined) continue
      if (device.phase === undefined && device.preparedAt === undefined && device.appliedAt === undefined && device.error === undefined && device.staleReport === undefined) continue
      entries.push({
        requestId: row.id,
        nodeId: device.nodeId,
        targetId: device.targetId,
        revision: device.revision,
        ...(device.phase !== undefined ? { phase: device.phase } : {}),
        ...(device.preparedAt !== undefined ? { preparedAt: device.preparedAt } : {}),
        ...(device.appliedAt !== undefined ? { appliedAt: device.appliedAt } : {}),
        ...(device.error !== undefined ? { error: device.error } : {}),
        ...(device.staleReport !== undefined ? { staleReport: structuredClone(device.staleReport) } : {}),
      })
    }
  }
  return { progressRevision: store.clientUpdateProgressRevision ?? '', entries }
}

export function applyClientUpdateProgress(store: Store, saved: ClientUpdateProgressSnapshot): void {
  if (!saved || typeof saved.progressRevision !== 'string' || !Array.isArray(saved.entries)) {
    throw new Error('invalid client update progress snapshot')
  }
  if (!store.clientUpdateProgressRevision || saved.progressRevision !== store.clientUpdateProgressRevision) return
  const byRequest = new Map((store.clientUpdates ?? []).map(row => [row.id, row]))
  for (const entry of saved.entries) {
    const row = byRequest.get(entry.requestId)
    if (!row?.authorizedAt) continue
    const device = row.devices.find(item => item.nodeId === entry.nodeId)
    if (!device || device.targetId !== entry.targetId || device.revision !== entry.revision) continue
    if (entry.phase !== undefined) device.phase = entry.phase
    if (entry.preparedAt !== undefined) device.preparedAt = entry.preparedAt
    if (entry.appliedAt !== undefined) device.appliedAt = entry.appliedAt
    if (entry.error !== undefined) device.error = entry.error
    else delete device.error
    if (entry.staleReport !== undefined) device.staleReport = structuredClone(entry.staleReport)
  }
}

export interface ControlStateCommitter {
  readonly initialSnapshot: ControlStateCommitOutcome
  readonly reference: OperationReference | undefined
  commit(change: ControlStateCommit): Promise<ControlStateCommitOutcome>
  flushNodes?(store: Store): Promise<ControlStateCommitOutcome | undefined>
  hasPendingNodeFlush?(): boolean
  flushClientUpdates?(store: Store): Promise<ControlStateCommitOutcome | undefined>
  hasPendingClientUpdateFlush?(): boolean
  restored(store: Store): void
  close(): Promise<void>
}

export function createFileCommitter(dataFile: string, initial: LoadedOperationSnapshot | undefined, initialStore: Store, initialDeployment?: DeploymentReference, heartbeatOptions: HeartbeatWriterOptions = {}): ControlStateCommitter {
  let slotReference = initial?.reference
  let deploymentReference = initialDeployment
  const first = splitDeploymentState(initialStore)
  const initialRoot = { ...first.hot, operations: undefined, ...(slotReference ? { operationSnapshot: slotReference } : {}), ...(initialDeployment ? { deploymentSnapshot: initialDeployment } : {}) }
  let committedSnapshot = JSON.stringify(initialRoot)
  let checkpoint = prepareArrayCheckpoint(initialRoot, heartbeatOptions.oldestHeartbeatReader)
  let committedDeployment = Buffer.from(JSON.stringify({ ...first.history, ...(initialStore.deploymentReleaseSnapshots?.length ? { deploymentReleaseSnapshots: initialStore.deploymentReleaseSnapshots } : {}) }))
  let committedOperations = initial?.bytes ?? Buffer.from(JSON.stringify(initialStore.operations))
  let committedNodes: ControlStateCommitOutcome['committedNodes'] = { segments: [], recent: new Map() }
  let heartbeat = createHeartbeatWriter(dataFile, initialStore.nodes, heartbeatOptions)
  let committedClientUpdates = JSON.stringify(extractClientUpdateProgress(initialStore))
  let clientUpdatesDirty = false
  let pendingDeferredStore: Store | undefined
  const nodeCheckpoint = (store: Store, build: NonNullable<typeof checkpoint>) => ({
    rootChars: committedSnapshot.length,
    async publish(rows: StoredNode[], indexOf: (node: StoredNode) => number) {
      const revision = randomUUID()
      const next = build(rows, indexOf, revision)
      await writeSnapshot(dataFile, next.snapshot)
      next.committed()
      committedSnapshot = next.snapshot
      for (const node of store.nodes) node.heartbeatRevision = revision
    },
  })
  const flushNodes = async (store: Store): Promise<ControlStateCommitOutcome | undefined> => {
    if (!heartbeat.pending || !slotReference || !deploymentReference) return undefined
    committedNodes = await heartbeat.write(store.nodes, [])
    if (!clientUpdatesDirty) pendingDeferredStore = undefined
    return { committed: committedSnapshot, committedOperations, committedNodes, committedClientUpdates, committedDeployment }
  }
  const flushClientUpdates = async (store: Store): Promise<ControlStateCommitOutcome | undefined> => {
    if (!clientUpdatesDirty || !slotReference || !deploymentReference || !store.clientUpdateProgressRevision) return undefined
    const progress = JSON.stringify(extractClientUpdateProgress(store))
    await writeSnapshot(`${dataFile}.client-updates.json`, progress)
    committedClientUpdates = progress
    clientUpdatesDirty = false
    if (!heartbeat.pending) pendingDeferredStore = undefined
    return { committed: committedSnapshot, committedOperations, committedNodes, committedClientUpdates, committedDeployment }
  }
  return {
    get initialSnapshot() { return { committed: committedSnapshot, committedOperations, committedNodes, committedClientUpdates, committedDeployment } },
    get reference() { return slotReference && { sha256: slotReference.sha256 } },
    hasPendingNodeFlush() { return heartbeat.pending },
    flushNodes,
    hasPendingClientUpdateFlush() { return clientUpdatesDirty },
    flushClientUpdates,
    async commit({ store, operationsChanged, changed, scope }: ControlStateCommit): Promise<ControlStateCommitOutcome> {
      const deferredSidecarOnly = Boolean(slotReference && deploymentReference && !changed?.releases.length && !operationsChanged
        && (changed?.nodes.length || changed?.deferClientUpdates))
      if (deferredSidecarOnly && (!changed?.deferClientUpdates || Boolean(store.clientUpdateProgressRevision))) {
        if (changed?.nodes.length) {
          if (changed.deferNodes) heartbeat.defer(changed.nodes)
          else committedNodes = await heartbeat.write(store.nodes, changed.nodes, checkpoint && nodeCheckpoint(store, checkpoint))
        }
        if (changed?.deferClientUpdates) {
          clientUpdatesDirty = true
          committedClientUpdates = JSON.stringify(extractClientUpdateProgress(store))
        }
        pendingDeferredStore = heartbeat.pending || clientUpdatesDirty ? store : undefined
        return { committed: committedSnapshot, committedOperations, committedNodes, committedClientUpdates, committedDeployment }
      }
      const operations = operationsChanged ? Buffer.from(JSON.stringify(store.operations)) : committedOperations
      let reference = slotReference
      if (operationsChanged || !reference) {
        const slot = reference?.slot === 0 ? 1 : 0
        reference = { slot, sha256: sha256(operations) }
        await writeSnapshot(`${dataFile}.operations.${slot}.json`, operations)
      }
      let history = committedDeployment
      let historyReference = deploymentReference
      let files = store.deploymentReleaseSnapshotFiles ?? []
      let archiveEntries = store.deploymentArchives ?? []
      if (!scope || !historyReference) {
        files = await prepareReleaseSnapshotFiles(dataFile, store)
        const archived = await prepareDeploymentArchives(dataFile, store)
        archiveEntries = archived.archives
        history = Buffer.from(JSON.stringify(splitDeploymentState({ ...store, deploymentPreviews: archived.previews, deployments: archived.executions, deploymentArchives: archiveEntries, deploymentReleaseSnapshotFiles: files }).history))
        const digest = sha256(history)
        if (!historyReference || digest !== historyReference.sha256) {
          const slot = historyReference?.slot === 0 ? 1 : 0
          historyReference = { slot, sha256: digest }
          await writeSnapshot(`${dataFile}.deployments.${slot}.json`, history)
        }
      }
      const heartbeatRevision = randomUUID()
      const clientUpdateProgressRevision = randomUUID()
      const nodes = store.nodes.map(node => ({ ...node, heartbeatRevision }))
      const hot = splitDeploymentState(store).hot
      const root = { ...hot, clientUpdateProgressRevision, operations: undefined, nodes, operationSnapshot: reference, deploymentSnapshot: historyReference }
      const snapshot = JSON.stringify(root)
      const nextCheckpoint = prepareArrayCheckpoint(root, heartbeatOptions.oldestHeartbeatReader)
      await writeSnapshot(dataFile, snapshot)
      for (const node of store.nodes) node.heartbeatRevision = heartbeatRevision
      store.clientUpdateProgressRevision = clientUpdateProgressRevision
      store.deploymentArchives = archiveEntries
      store.deploymentReleaseSnapshotFiles = files
      store.deploymentReleaseSnapshots = []
      bindFileSnapshotReader(dataFile, store)
      committedSnapshot = snapshot
      committedDeployment = history
      committedOperations = operations
      committedNodes = { segments: [], recent: new Map() }
      checkpoint = nextCheckpoint
      committedClientUpdates = JSON.stringify(extractClientUpdateProgress(store))
      heartbeat = createHeartbeatWriter(dataFile, nodes, { oldestHeartbeatReader: heartbeatOptions.oldestHeartbeatReader })
      clientUpdatesDirty = false
      pendingDeferredStore = undefined
      slotReference = reference
      deploymentReference = historyReference
      return { committed: snapshot, committedOperations: operations, committedNodes, committedClientUpdates, committedDeployment }
    },
    restored(store) {
      bindFileSnapshotReader(dataFile, store)
      if (heartbeat.pending || clientUpdatesDirty) pendingDeferredStore = store
    },
    async close() {
      if (heartbeat.pending && pendingDeferredStore) await flushNodes(pendingDeferredStore)
      if (clientUpdatesDirty && pendingDeferredStore) await flushClientUpdates(pendingDeferredStore)
    },
  }
}

export function createControlState(initial: Store, committer: ControlStateCommitter, onRestore: (error: unknown, store: Store) => void, options: {
  heartbeatFlushMs?: number
  clientUpdateFlushMs?: number
  onFlushError?: (error: unknown, target?: 'nodes' | 'client-updates') => void
  queueMetrics?: Pick<ObserveMetricsRecorder, 'histogram'>
} = {}) {
  let store = initial
  let { committed, committedOperations, committedNodes, committedDeployment } = committer.initialSnapshot
  let committedClientUpdates = committer.initialSnapshot.committedClientUpdates ?? JSON.stringify(extractClientUpdateProgress(initial))
  let nodesByCredential = new Map(store.nodes.map(node => [node.credentialHash, node]))
  let operationsByNode = pendingOperationsByNode(store.operations)
  const deferredLastSeen = new Map<string, string>()
  const heartbeatFlushMs = options.heartbeatFlushMs ?? 30_000
  const clientUpdateFlushMs = options.clientUpdateFlushMs ?? 500
  let flushTimer: NodeJS.Timeout | undefined
  let clientUpdateFlushTimer: NodeJS.Timeout | undefined
  let closed = false
  const cancelFlushTimer = () => {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = undefined
    }
  }
  const cancelClientUpdateFlushTimer = () => {
    if (clientUpdateFlushTimer) {
      clearTimeout(clientUpdateFlushTimer)
      clientUpdateFlushTimer = undefined
    }
  }
  const rebuildStoreIndexes = () => {
    nodesByCredential = new Map(store.nodes.map(node => [node.credentialHash, node]))
    operationsByNode = pendingOperationsByNode(store.operations)
  }
  let pending = Promise.resolve()
  let queueDepth = 0
  let active = false
  const accessStore = async <T>(work: () => Promise<T>, restoreOnFailure: boolean): Promise<T> => {
    const operation = restoreOnFailure ? 'write' : 'read'
    const queuedAt = performance.now()
    const previous = pending
    let release!: () => void
    pending = new Promise<void>(resolve => { release = resolve })
    queueDepth++
    await previous
    queueDepth--
    active = true
    const acquiredAt = performance.now()
    let outcome = 'ok'
    try {
      options.queueMetrics?.histogram('icode_control_store_queue_wait_seconds', { operation }, (acquiredAt - queuedAt) / 1000)
      return await work()
    } catch (error) {
      outcome = 'error'
      if (!restoreOnFailure) throw error
      const { operationSnapshot: _, deploymentSnapshot: _deployment, ...snapshot } = JSON.parse(committed)
      store = { ...snapshot, ...(committedDeployment ? JSON.parse(committedDeployment.toString('utf8')) : {}), operations: parseOperationHistory(committedOperations.toString()) } as Store
      store.deploymentReleaseSnapshots ??= []
      restoreHeartbeatNodes(store.nodes, committedNodes)
      applyClientUpdateProgress(store, JSON.parse(committedClientUpdates))
      for (const node of store.nodes) {
        const seen = deferredLastSeen.get(node.id)
        if (seen !== undefined) node.lastSeenAt = seen
      }
      rebuildStoreIndexes()
      committer.restored(store)
      onRestore(error, store)
      throw error
    } finally {
      try {
        evictDeploymentArchives(store)
      } finally {
        active = false
        release()
        options.queueMetrics?.histogram('icode_control_store_hold_seconds', { operation, outcome }, (performance.now() - acquiredAt) / 1000)
      }
    }
  }
  const withStore = <T>(work: () => Promise<T>) => accessStore(work, true)
  const readStore = <T>(work: () => Promise<T>) => accessStore(work, false)
  const scheduleNodeFlush = () => {
    if (closed || flushTimer || !committer.flushNodes) return
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      if (closed || !committer.hasPendingNodeFlush?.()) return
      void readStore(async () => {
        const outcome = await committer.flushNodes!(store)
        if (outcome) {
          committedNodes = outcome.committedNodes
          deferredLastSeen.clear()
        }
      }).catch(error => {
        options.onFlushError?.(error, 'nodes')
        if (!closed && committer.hasPendingNodeFlush?.()) scheduleNodeFlush()
      })
    }, heartbeatFlushMs)
    flushTimer.unref()
  }
  const scheduleClientUpdateFlush = () => {
    if (closed || clientUpdateFlushTimer || !committer.flushClientUpdates) return
    clientUpdateFlushTimer = setTimeout(() => {
      clientUpdateFlushTimer = undefined
      if (closed || !committer.hasPendingClientUpdateFlush?.()) return
      void readStore(async () => {
        const outcome = await committer.flushClientUpdates!(store)
        if (outcome && outcome.committedClientUpdates !== undefined) {
          committedClientUpdates = outcome.committedClientUpdates
        }
      }).catch(error => {
        options.onFlushError?.(error, 'client-updates')
        if (!closed && committer.hasPendingClientUpdateFlush?.()) scheduleClientUpdateFlush()
      })
    }, clientUpdateFlushMs)
    clientUpdateFlushTimer.unref()
  }
  const save = async (operationsChanged = false, changed?: { nodes: StoredNode[]; releases: StoredFeatureRollout[]; deferNodes?: boolean; deferClientUpdates?: boolean }, scope?: 'identity' | 'current') => {
    const outcome = await committer.commit({ store, operationsChanged, changed, scope })
    committed = outcome.committed
    committedOperations = outcome.committedOperations
    committedNodes = outcome.committedNodes
    if (outcome.committedClientUpdates !== undefined) committedClientUpdates = outcome.committedClientUpdates
    committedDeployment = outcome.committedDeployment
    if (operationsChanged) operationsByNode = pendingOperationsByNode(store.operations)
    if (changed?.deferNodes && committer.hasPendingNodeFlush?.()) {
      for (const node of changed.nodes) deferredLastSeen.set(node.id, node.lastSeenAt)
    }
    if (committer.hasPendingNodeFlush?.()) {
      scheduleNodeFlush()
    } else {
      deferredLastSeen.clear()
      cancelFlushTimer()
    }
    if (committer.hasPendingClientUpdateFlush?.()) {
      scheduleClientUpdateFlush()
    } else {
      cancelClientUpdateFlushTimer()
    }
  }
  const flushNodes = async () => {
    cancelFlushTimer()
    if (!committer.flushNodes || !committer.hasPendingNodeFlush?.()) return
    await readStore(async () => {
      const outcome = await committer.flushNodes!(store)
      if (outcome) {
        committedNodes = outcome.committedNodes
        deferredLastSeen.clear()
      }
    })
  }
  const flushClientUpdates = async () => {
    cancelClientUpdateFlushTimer()
    if (!committer.flushClientUpdates || !committer.hasPendingClientUpdateFlush?.()) return
    await readStore(async () => {
      const outcome = await committer.flushClientUpdates!(store)
      if (outcome && outcome.committedClientUpdates !== undefined) {
        committedClientUpdates = outcome.committedClientUpdates
      }
    })
  }
  const close = async () => {
    closed = true
    await flushNodes()
    await flushClientUpdates()
    await pending
  }
  return {
    get current() { return store },
    get operationSnapshot() { return committer.reference },
    get nodesByCredential() { return nodesByCredential },
    get operationsByNode() { return operationsByNode },
    get queueDepth() { return queueDepth },
    get active() { return active },
    get idle() { return pending },
    withStore, readStore, save, flushNodes, flushClientUpdates, close,
  }
}

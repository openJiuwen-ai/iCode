// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { atomicReadUtf8, atomicWrite } from '../../../framework/shared/atomic-file/atomic-file.js'
import type { AlertDeliveryStatus, AlertDeliveryHealth, ObservabilityAlert, ObservabilityAlertEnvelope } from '../contracts/alerts-and-tools.js'

const SCHEMA_VERSION = 1
const MAX_PENDING_ENVELOPES = 64
const MAX_PENDING_RESOLUTIONS = 500
const MAX_DELIVERED_RECORDS = 2_000
const DELIVERY_TIMEOUT_MS = 5_000
const MAX_ATTEMPTS = 3
const ZERO_TIME = '0001-01-01T00:00:00Z'

export interface AlertNotificationItem {
  status: 'firing' | 'resolved'
  labels: Record<string, string>
  annotations: Record<string, string>
  startsAt: string
  endsAt: string
  generatorURL: string
  fingerprint: string
}

export interface AlertNotificationPayload {
  version: '4'
  groupKey: string
  truncatedAlerts: number
  status: 'firing' | 'resolved'
  receiver: string
  groupLabels: Record<string, string>
  commonLabels: Record<string, string>
  commonAnnotations: Record<string, string>
  externalURL: string
  alerts: AlertNotificationItem[]
}

interface DeliveredRecord {
  status: 'firing' | 'resolved'
  cycle: number
  fingerprint: string
  startsAt: string
  notifiedAt: string
}

interface DeliveryStateFile {
  schemaVersion: 1
  delivered: Record<string, DeliveredRecord>
  pendingResolutions?: AlertNotificationItem[]
}

export function checkedAlertWebhookUrl(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === '') return undefined
  let url: URL
  try { url = new URL(value) } catch { throw new Error('invalid alert webhook url') }
  if (url.username || url.password) throw new Error('invalid alert webhook url')
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]' || url.hostname === '::1'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new Error('alert webhook url must use https')
  return url.href
}

export function checkedAlertWebhookToken(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined
  if (!/^[\x21-\x7E]{1,512}$/.test(value)) throw new Error('invalid alert webhook token')
  return value
}

const fingerprintFor = (dedupKey: string, cycle: number) =>
  createHash('sha256').update(`${dedupKey}\0${cycle}`).digest('hex').slice(0, 16)

const alertLabels = (alert: ObservabilityAlert): Record<string, string> => ({
  alertname: alert.rule,
  severity: alert.severity,
  rule: alert.rule,
  ...(alert.evidence.featureId ? { feature: alert.evidence.featureId } : {}),
  ...(alert.evidence.componentId ? { component: alert.evidence.componentId } : {}),
  ...(alert.evidence.version ? { version: alert.evidence.version } : {}),
})

const alertAnnotations = (alert: ObservabilityAlert) => ({
  summary: alert.title.slice(0, 512),
  detail: alert.detail.slice(0, 1024),
  ...(alert.evidence.traceId ? { traceId: alert.evidence.traceId.slice(0, 64) } : {}),
  ...(alert.evidence.fingerprint ? { problemFingerprint: alert.evidence.fingerprint.slice(0, 128) } : {}),
  ...(alert.evidence.nodeIds?.length ? { nodes: (alert.evidence.affectedNodeIds ?? alert.evidence.nodeIds).slice(0, 8).join(',') } : {}),
  ...(alert.evidence.sampleVersion ? { sampleVersion: alert.evidence.sampleVersion.slice(0, 128) } : {}),
  ...(alert.evidence.affectedIntents !== undefined ? { affectedIntents: String(alert.evidence.affectedIntents) } : {}),
})

export function buildAlertNotificationPayloads(
  envelope: ObservabilityAlertEnvelope,
  delivered: Readonly<Record<string, DeliveredRecord>>,
  fallbackInstant: string,
  pendingResolutions: readonly AlertNotificationItem[] = [],
): Array<{ payload: AlertNotificationPayload; updates: Record<string, DeliveredRecord> }> {
  const firing: AlertNotificationItem[] = []
  const resolved = new Map(pendingResolutions.map(item => [item.fingerprint, item]))
  const firingUpdates: Record<string, DeliveredRecord> = {}
  const resolvedUpdates: Record<string, DeliveredRecord> = {}
  for (const alert of envelope.alerts) {
    const previous = delivered[alert.dedupKey]
    if (alert.status === 'firing') {
      if (alert.cycle ? previous?.fingerprint === alert.cycle.id : previous?.status === 'firing') continue
      const cycle = previous === undefined ? 1 : previous.cycle + 1
      const fingerprint = alert.cycle?.id ?? fingerprintFor(alert.dedupKey, cycle)
      const startsAt = alert.cycle?.startedAt ?? (cycle === 1 ? alert.firstTriggeredAt : alert.lastTriggeredAt)
      const item: AlertNotificationItem = {
        status: 'firing',
        labels: alertLabels(alert),
        annotations: alertAnnotations(alert),
        startsAt,
        endsAt: ZERO_TIME,
        generatorURL: '',
        fingerprint,
      }
      firing.push(item)
      firingUpdates[alert.dedupKey] = { status: 'firing', cycle, fingerprint, startsAt, notifiedAt: envelope.observedAt }
      continue
    }
    if (previous?.status !== 'firing' || resolved.has(previous.fingerprint)
      || (alert.cycle && previous.fingerprint !== alert.cycle.id)) continue
    resolved.set(previous.fingerprint, {
      status: 'resolved',
      labels: alertLabels(alert),
      annotations: alertAnnotations(alert),
      startsAt: previous.startsAt,
      endsAt: alert.resolvedAt ?? fallbackInstant,
      generatorURL: '',
      fingerprint: previous.fingerprint,
    })
  }
  const dropped = Math.max(0, resolved.size - MAX_PENDING_RESOLUTIONS)
  for (let i = 0; i < dropped; i++) resolved.delete(resolved.keys().next().value!)
  for (const [key, previous] of Object.entries(delivered)) {
    if (previous.status === 'firing' && resolved.has(previous.fingerprint)) {
      resolvedUpdates[key] = { ...previous, status: 'resolved', notifiedAt: envelope.observedAt }
    }
  }
  const payloads: Array<{ payload: AlertNotificationPayload; updates: Record<string, DeliveredRecord> }> = []
  for (const [status, items, updates] of [['firing', firing, firingUpdates], ['resolved', Array.from(resolved.values()), resolvedUpdates]] as const) {
    if (!items.length) continue
    payloads.push({
      payload: {
        version: '4',
        groupKey: `icode-teams-control:${status}`,
        truncatedAlerts: status === 'resolved' ? dropped : 0,
        status,
        receiver: 'icode-teams-control',
        groupLabels: { alertname: 'icode-teams-control' },
        commonLabels: { source: 'icode-teams-control' },
        commonAnnotations: {},
        externalURL: '',
        alerts: items,
      },
      updates,
    })
  }
  return payloads
}

const isoInstant = (value: unknown): value is string =>
  typeof value === 'string'
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  && Number.isFinite(Date.parse(value))

const stringFields = (value: unknown): value is Record<string, string> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(item => typeof item === 'string')

function parseDeliveryState(raw: unknown): DeliveryStateFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid alert delivery state')
  const file = raw as Partial<DeliveryStateFile>
  if (file.schemaVersion !== SCHEMA_VERSION || !file.delivered || typeof file.delivered !== 'object' || Array.isArray(file.delivered)) {
    throw new Error('invalid alert delivery state')
  }
  const delivered: Record<string, DeliveredRecord> = {}
  for (const [dedupKey, value] of Object.entries(file.delivered)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid alert delivery record')
    const record = value as unknown as Record<string, unknown>
    if (record.status !== 'firing' && record.status !== 'resolved') throw new Error('invalid alert delivery record')
    if (typeof record.cycle !== 'number' || !Number.isSafeInteger(record.cycle) || record.cycle < 1) throw new Error('invalid alert delivery record')
    if (typeof record.fingerprint !== 'string' || !/^[a-f0-9]{16}$/.test(record.fingerprint)) throw new Error('invalid alert delivery record')
    if (!isoInstant(record.startsAt) || !isoInstant(record.notifiedAt)) throw new Error('invalid alert delivery record')
    delivered[dedupKey] = {
      status: record.status,
      cycle: record.cycle,
      fingerprint: record.fingerprint,
      startsAt: record.startsAt,
      notifiedAt: record.notifiedAt,
    }
  }
  const pending = file.pendingResolutions
  if (pending !== undefined) {
    if (!Array.isArray(pending) || pending.length > MAX_PENDING_RESOLUTIONS) throw new Error('invalid pending resolutions')
    const seen = new Set<string>()
    for (const item of pending) {
      if (!item || item.status !== 'resolved' || item.generatorURL !== ''
        || !isoInstant(item.startsAt) || !isoInstant(item.endsAt)
        || !stringFields(item.labels) || !item.labels.alertname || !stringFields(item.annotations) || !item.annotations.summary
        || typeof item.fingerprint !== 'string' || !/^[a-f0-9]{16}$/.test(item.fingerprint) || seen.has(item.fingerprint)) {
        throw new Error('invalid pending resolution')
      }
      seen.add(item.fingerprint)
    }
  }
  return { schemaVersion: SCHEMA_VERSION, delivered, pendingResolutions: pending }
}

const delay = (ms: number) => new Promise<void>(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.() })

export function createAlertDelivery(options: {
  filePath: string
  url?: string
  token?: string
  now?: () => number
  timeoutMs?: number
  request?: typeof fetch
}) {
  const url = checkedAlertWebhookUrl(options.url)
  const token = checkedAlertWebhookToken(options.token)
  if (token !== undefined && url === undefined) throw new Error('alert webhook token requires alert webhook url')
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? DELIVERY_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new Error('invalid alert delivery timeout')
  const request = options.request ?? fetch
  const health: AlertDeliveryHealth = { enabled: url !== undefined, delivered: 0, failed: 0, dropped: 0, lastError: null, lastAttemptAt: null, lastDeliveredAt: null }
  let delivered: Record<string, DeliveredRecord> = {}
  let pendingResolutions: AlertNotificationItem[] = []
  const failures = new Map<string, string>()
  const phase = (alert: ObservabilityAlert) => [alert.cycle?.id ?? alert.firstTriggeredAt, alert.status].join('/')
  const markFailed = (alerts: ObservabilityAlert[]) => {
    for (const alert of alerts) {
      failures.set(alert.dedupKey, phase(alert))
      if (failures.size > MAX_DELIVERED_RECORDS) failures.delete(failures.keys().next().value!)
    }
  }
  let processing: ObservabilityAlertEnvelope | undefined
  let loaded = false
  const queue: ObservabilityAlertEnvelope[] = []
  let running = false
  let closing: Promise<void> | undefined
  let idle: Promise<void> = Promise.resolve()

  const ensureLoaded = async () => {
    if (loaded) return
    try {
      const state = parseDeliveryState(JSON.parse(await atomicReadUtf8(options.filePath)))
      delivered = state.delivered
      pendingResolutions = state.pendingResolutions ?? []
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      delivered = {}
    }
    loaded = true
  }

  const persist = async (next: Readonly<Record<string, DeliveredRecord>>, pending: AlertNotificationItem[]) => {
    const entries = Object.entries(next)
      .sort((left, right) => Date.parse(right[1].notifiedAt) - Date.parse(left[1].notifiedAt))
      .slice(0, MAX_DELIVERED_RECORDS)
    const payload: DeliveryStateFile = {
      schemaVersion: SCHEMA_VERSION,
      delivered: Object.fromEntries(entries),
      ...(pending.length ? { pendingResolutions: pending } : {}),
    }
    await atomicWrite(options.filePath, JSON.stringify(payload, null, 2), 0o600)
    delivered = payload.delivered
    pendingResolutions = pending
  }

  const post = async (payload: AlertNotificationPayload): Promise<void> => {
    let failure = 'alert webhook request failed'
    for (let attempt = 0; attempt < MAX_ATTEMPTS && !closing; attempt++) {
      health.lastAttemptAt = new Date(now()).toISOString()
      try {
        const response = await request(url!, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
          body: JSON.stringify(payload),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        })
        await response.body?.cancel()
        if (response.ok) return
        failure = `alert webhook responded ${response.status}`
        if (response.status < 500 && response.status !== 429) throw Object.assign(new Error(failure), { terminal: true })
      } catch (error) {
        if ((error as { terminal?: boolean }).terminal) break
        failure = `alert webhook ${error instanceof Error && error.name !== 'Error' ? error.name.slice(0, 64) : 'request failed'}`
      }
      if (attempt + 1 < MAX_ATTEMPTS && !closing) await delay(500 * 2 ** attempt)
    }
    throw new Error(failure)
  }

  const processEnvelope = async (envelope: ObservabilityAlertEnvelope) => {
    try {
      await ensureLoaded()
    } catch {
      markFailed(envelope.alerts)
      health.failed += envelope.alerts.length
      health.lastError = 'alert delivery state is unreadable'
      return
    }
    const batches = buildAlertNotificationPayloads(envelope, delivered, envelope.observedAt, pendingResolutions)
    const resolutions = batches.find(batch => batch.payload.status === 'resolved')?.payload
    if (resolutions && (resolutions.truncatedAlerts || resolutions.alerts.length > pendingResolutions.length)) {
      try {
        await persist(delivered, resolutions.alerts)
        health.dropped += resolutions.truncatedAlerts
      } catch {
        markFailed(envelope.alerts.filter(alert => alert.status === 'resolved'))
        health.failed += resolutions.alerts.length
        health.lastError = 'pending alert resolutions could not be saved'
        return
      }
    }
    for (const { payload, updates } of batches) {
      const attempted = envelope.alerts.filter(alert => {
        const update = updates[alert.dedupKey]
        return update && alert.status === payload.status && (!alert.cycle || alert.cycle.id === update.fingerprint)
      })
      const count = payload.alerts.length
      if (closing) {
        if (payload.status === 'firing') health.dropped += count
        continue
      }
      try {
        await post(payload)
        try {
          const next = { ...delivered }
          for (const [key, update] of Object.entries(updates)) {
            if (update.status === 'firing' || next[key]?.fingerprint === update.fingerprint) next[key] = update
          }
          await persist(next, payload.status === 'resolved' ? [] : pendingResolutions)
        } catch {
          markFailed(attempted)
          health.failed += count
          health.lastError = 'alert delivery state could not be saved'
          continue
        }
        for (const alert of attempted) failures.delete(alert.dedupKey)
        health.delivered += count
        health.lastError = null
        health.lastDeliveredAt = new Date(now()).toISOString()
      } catch (error) {
        markFailed(attempted)
        health.failed += count
        health.lastError = error instanceof Error ? error.message.slice(0, 256) : 'alert webhook delivery failed'
      }
    }
  }

  const run = () => {
    running = true
    idle = (async () => {
      while (queue.length && !closing) {
        processing = queue.shift()!
        try { await processEnvelope(processing) }
        catch (error) {
          markFailed(processing.alerts)
          health.failed++
          health.lastError = error instanceof Error ? error.message.slice(0, 256) : 'alert webhook delivery failed'
        } finally {
          processing = undefined
        }
      }
    })().finally(() => {
      running = false
      if (queue.length && !closing) run()
    })
  }

  const saveQueuedResolutions = async () => {
    await idle
    if (!queue.length) return
    try {
      await ensureLoaded()
      let pending = pendingResolutions
      let truncated = 0
      for (const envelope of queue.splice(0)) {
        for (const { payload } of buildAlertNotificationPayloads(envelope, delivered, envelope.observedAt, pending)) {
          if (payload.status === 'firing') {
            health.dropped += payload.alerts.length
          } else {
            pending = payload.alerts
            truncated += payload.truncatedAlerts
          }
        }
      }
      if (truncated || pending.length > pendingResolutions.length) await persist(delivered, pending)
      health.dropped += truncated
    } catch (error) {
      health.failed++
      health.lastError = 'queued alert resolutions could not be saved'
      throw new Error(health.lastError, { cause: error })
    }
  }

  return {
    enabled: url !== undefined,
    state: (): AlertDeliveryHealth => ({ ...health }),
    status(alert: ObservabilityAlert): AlertDeliveryStatus {
      if (!url) return 'disabled'
      const record = delivered[alert.dedupKey]
      if (record?.status === alert.status && (alert.cycle ? alert.cycle.id === record.fingerprint : record.startsAt === alert.firstTriggeredAt)) return 'delivered'
      if (failures.get(alert.dedupKey) === phase(alert)) return 'failed'
      const matches = (item: ObservabilityAlert) => item.dedupKey === alert.dedupKey && phase(item) === phase(alert)
      if (processing?.alerts.some(matches) || queue.some(item => item.alerts.some(matches))) return 'pending'
      return 'unknown'
    },
    deliver(envelope: ObservabilityAlertEnvelope) {
      if (url === undefined || closing || (!envelope.alerts.length && loaded && !pendingResolutions.length)) return
      if (queue.length >= MAX_PENDING_ENVELOPES) {
        queue.shift()
        health.dropped++
      }
      queue.push(envelope)
      if (!running) run()
    },
    async flush() {
      while (running) await idle
      await closing
    },
    close() {
      closing ??= saveQueuedResolutions()
      return closing
    },
  }
}

export type AlertDelivery = ReturnType<typeof createAlertDelivery>

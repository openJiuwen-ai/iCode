// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import {
  openObservabilityReplay, replayBaseMs, replayMinute, replayIso,
  type AgentLaunchOutcome, type AgentLaunchSample,
} from '../../support/observability-replay.js'

const launchBatch = (prefix: string, atMs: number, version: string, outcomes: readonly AgentLaunchOutcome[]): AgentLaunchSample[] =>
  outcomes.map((outcome, index) => ({
    id: `${prefix}-${index}`,
    atMs: atMs + index * 1_000,
    version,
    outcome,
    nodeId: `node-${(index % 2) + 1}`,
    durationMs: 400,
  }))

const repeat = (outcome: AgentLaunchOutcome, count: number) => Array<AgentLaunchOutcome>(count).fill(outcome)

caseTest('evolution replay: normal traffic stays comparable without alerts, notifications or health issues', {
  category: 'unit',
  reason: 'Healthy traffic across two versions must be comparable with zero alerts, notifications and observation health issues.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-evolution-normal-'))
  const replay = await openObservabilityReplay({ root, nodes: ['node-1', 'node-2'] })
  try {
    replay.ingest(launchBatch('a', replayBaseMs, '1.0.0', repeat('completed', 60)))
    const baselineTick = await replay.tick(replayBaseMs + 5 * replayMinute)
    assert.equal(baselineTick.envelope.activeCount, 0)

    replay.ingest(launchBatch('b', replayBaseMs + 5 * replayMinute, '1.1.0', repeat('completed', 60)))
    const tick = await replay.tick(replayBaseMs + 10 * replayMinute)

    assert.equal(tick.envelope.activeCount, 0)
    assert.equal(tick.envelope.completeness.history.complete, true)
    assert.equal(tick.comparisons.length, 1)
    const comparison = tick.comparisons[0]!
    assert.equal(comparison.completeness.gaps.length, 0)
    assert.equal(comparison.rows.length, 1)
    assert.equal(comparison.rows[0]!.comparable, true)
    assert.equal(comparison.rows[0]!.completionRateDelta, 0)
    assert.deepEqual(comparison.rows[0]!.warnings, [])
    assert.equal(tick.notifications.length, 0)
    assert.equal(tick.delivery.delivered, 0)
    assert.equal(tick.health.history.gaps.length, 0)
    assert.equal(tick.health.businessConfirmation.available, true)
    if (tick.health.businessConfirmation.available) {
      assert.equal(tick.health.businessConfirmation.observed, 120)
      assert.equal(tick.health.businessConfirmation.confirmationRate, 1)
    }
    assert.deepEqual(tick.health.issues, [])

    const quiet = await replay.tick(replayBaseMs + 120 * replayMinute)
    assert.equal(quiet.history15m.rows.length, 0)
    assert.equal(quiet.history15m.completeness.gaps.length, 0)
    assert.equal(quiet.health.history.gaps.length, 0)
    assert.equal(quiet.envelope.completeness.history.complete, true)
    assert.equal(quiet.envelope.activeCount, 0)
    assert.equal(quiet.notifications.length, 0)
    assert.deepEqual(quiet.health.issues, [])
  } finally {
    await replay.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('evolution replay: low traffic reports insufficient samples instead of a regression', {
  category: 'unit',
  reason: 'Below the sample floor the chain must refuse to call a bad-looking candidate a regression and must not alert.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-evolution-low-traffic-'))
  const replay = await openObservabilityReplay({ root, nodes: ['node-1', 'node-2'] })
  try {
    replay.ingest(launchBatch('a', replayBaseMs, '1.0.0', repeat('completed', 20)))
    await replay.tick(replayBaseMs + 5 * replayMinute)
    const candidate = [...repeat('completed', 5), ...repeat('failed', 15)]
    replay.ingest(launchBatch('b', replayBaseMs + 5 * replayMinute, '1.1.0', candidate))
    const tick = await replay.tick(replayBaseMs + 10 * replayMinute)

    assert.equal(tick.envelope.activeCount, 0, 'below minSamples=50 the feature and version rules must stay silent')
    assert.equal(tick.envelope.completeness.history.complete, true)
    assert.equal(tick.comparisons.length, 0, 'alert evidence collection skips the comparison while both sides are below minSamples')
    assert.equal(tick.notifications.length, 0)

    const comparison = await replay.compareVersions('1.0.0', '1.1.0')
    assert.equal(comparison.rows.length, 1)
    const row = comparison.rows[0]!
    assert.equal(row.comparable, false, 'the comparison tool and version card must show "insufficient samples" instead of a regression')
    assert.ok(row.warnings.includes('baseline-sample-insufficient'))
    assert.ok(row.warnings.includes('candidate-sample-insufficient'))
    assert.ok(row.completionRateDelta !== null && row.completionRateDelta < -0.05, 'the raw difference exists but is not treated as a conclusion')

    const failed = tick.history15m.rows.reduce((sum, item) => sum + item.outcomes.failed, 0)
    assert.equal(failed, 15, 'the observed failures are still recorded once, just not escalated into a regression alert')
    assert.equal(tick.health.issues.some(issue => issue.code === 'low-confirmation'), false)
    assert.deepEqual(tick.health.issues, [])
  } finally {
    await replay.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('evolution replay: a real regression fires the version rule and delivers exactly one firing notification', {
  category: 'unit',
  reason: 'A comparable completion-rate drop must fire release_regression with the candidate version and notify once.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-evolution-regression-'))
  const replay = await openObservabilityReplay({ root, nodes: ['node-1', 'node-2'] })
  try {
    replay.ingest(launchBatch('a', replayBaseMs, '1.0.0', repeat('completed', 60)))
    await replay.tick(replayBaseMs + 5 * replayMinute)
    replay.ingest(launchBatch('b', replayBaseMs + 5 * replayMinute, '1.1.0', [...repeat('completed', 56), ...repeat('rejected', 2), ...repeat('failed', 2)]))
    const tick = await replay.tick(replayBaseMs + 10 * replayMinute)

    assert.equal(tick.envelope.completeness.history.complete, true)
    assert.equal(tick.envelope.alerts.length, 1)
    const regression = tick.envelope.alerts[0]!
    assert.equal(regression.rule, 'release_regression')
    assert.equal(regression.status, 'firing')
    assert.equal(regression.severity, 'warning')
    assert.equal(regression.evidence.featureId, 'agent-work-launch')
    assert.equal(regression.evidence.componentId, 'agent-execution')
    assert.equal(regression.evidence.version, '1.1.0')
    assert.equal(regression.occurrences, 1)

    assert.equal(tick.notifications.length, 1)
    const payload = tick.notifications[0]!
    assert.equal(payload.version, '4')
    assert.equal(payload.status, 'firing')
    assert.equal(payload.receiver, 'icode-teams-control')
    assert.equal(payload.alerts.length, 1)
    const item = payload.alerts[0]!
    assert.equal(item.labels.alertname, 'release_regression')
    assert.equal(item.labels.feature, 'agent-work-launch')
    assert.equal(item.labels.component, 'agent-execution')
    assert.equal(item.labels.version, '1.1.0')
    assert.equal(item.labels.severity, 'warning')
    assert.match(item.fingerprint, /^[a-f0-9]{16}$/)
    assert.equal(tick.delivery.delivered, 1)
    assert.equal(tick.delivery.failed, 0)
    const candidateRows = tick.history15m.rows.filter(row => row.version === '1.1.0')
    assert.equal(candidateRows.reduce((sum, row) => sum + row.observed, 0), 60)
    assert.equal(candidateRows.reduce((sum, row) => sum + row.outcomes.completed, 0), 56)
    assert.equal(candidateRows.reduce((sum, row) => sum + row.outcomes.failed, 0), 4, 'a rejected launch (terminal=ok, agent.work.rejected) counts as a failed user result')
    assert.equal(candidateRows.reduce((sum, row) => sum + row.outcomes.unmatched, 0), 0)
    assert.deepEqual(tick.health.issues, [])
  } finally {
    await replay.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('evolution replay: data interruption keeps the gap explicit, holds alerts and clears after recovery without double counting', {
  category: 'unit',
  reason: 'Unreadable raw evidence must surface as explicit history gaps, hold existing alerts instead of resolving them, and recover without losing or duplicating counts.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-evolution-interruption-'))
  const replay = await openObservabilityReplay({ root, nodes: ['node-1', 'node-2'] })
  try {
    replay.ingest(launchBatch('a', replayBaseMs, '1.0.0', repeat('completed', 60)))
    await replay.tick(replayBaseMs + 5 * replayMinute)
    replay.ingest(launchBatch('b', replayBaseMs + 5 * replayMinute, '1.1.0', [...repeat('completed', 56), ...repeat('failed', 4)]))
    const firing = await replay.tick(replayBaseMs + 10 * replayMinute)
    const regression = firing.envelope.alerts.find(alert => alert.rule === 'release_regression')
    assert.ok(regression)
    assert.equal(regression.status, 'firing')
    assert.equal(firing.notifications.length, 1)

    replay.setRawEvidenceFault((_sinceMs, untilMs) => untilMs > replayBaseMs + 10 * replayMinute)
    replay.ingest(launchBatch('c', replayBaseMs + 12 * replayMinute, '1.1.0', repeat('completed', 25)))
    const interrupted = await replay.tick(replayBaseMs + 15 * replayMinute)

    assert.equal(interrupted.envelope.completeness.history.complete, false)
    assert.ok(interrupted.envelope.completeness.history.reasons.some(reason => reason.startsWith('history-gap:')))
    assert.ok(interrupted.history15m.completeness.gaps.some(gap => gap.reason === 'observation-unavailable'))
    assert.equal(interrupted.envelope.activeCount, 1, 'incomplete history must neither fabricate nor resolve alerts')
    assert.equal(interrupted.envelope.resolvedCount, 0)
    const held = interrupted.envelope.alerts.find(alert => alert.rule === 'release_regression')!
    assert.equal(held.status, 'firing')
    assert.equal(held.resolvedAt, undefined)
    assert.equal(interrupted.notifications.length, 0, 'no notification is sent while the domain is held by incomplete evidence')
    assert.ok(interrupted.health.issues.some(issue => issue.code === 'history-gaps'))
    const preserved = interrupted.history15m.rows.filter(row => row.version === '1.1.0')
    assert.equal(preserved.reduce((sum, row) => sum + row.outcomes.completed, 0), 56, 'persisted rows before the gap stay intact')

    replay.setRawEvidenceFault(undefined)
    const recovered = await replay.tick(replayBaseMs + 20 * replayMinute)

    assert.equal(recovered.history15m.completeness.gaps.length, 0, 'the gap clears only after the interval is read again')
    assert.equal(recovered.envelope.completeness.history.complete, true)
    const candidateRows = recovered.history15m.rows.filter(row => row.version === '1.1.0')
    assert.equal(candidateRows.reduce((sum, row) => sum + row.observed, 0), 85, 'recovered counts include the previously unreadable 25 samples exactly once')
    assert.equal(candidateRows.reduce((sum, row) => sum + row.outcomes.completed, 0), 81)
    assert.equal(candidateRows.reduce((sum, row) => sum + row.outcomes.failed, 0), 4)
    assert.deepEqual(recovered.health.issues, [])
    const resolved = recovered.envelope.alerts.find(alert => alert.rule === 'release_regression')!
    assert.equal(resolved.status, 'resolved')
    assert.equal(resolved.resolvedAt, replayIso(replayBaseMs + 20 * replayMinute))
    assert.equal(recovered.notifications.length, 1)
    assert.equal(recovered.notifications[0]!.status, 'resolved')
    assert.equal(recovered.notifications[0]!.alerts[0]!.fingerprint, firing.notifications[0]!.alerts[0]!.fingerprint)
  } finally {
    await replay.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('evolution replay: recurrence after recovery opens a new incident cycle with a new notification fingerprint', {
  category: 'unit',
  reason: 'Continuous firing must not renotify, a resolved alert notifies once, and a new breach opens a new cycle with a distinct fingerprint.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-evolution-recurrence-'))
  const replay = await openObservabilityReplay({ root, nodes: ['node-1', 'node-2'] })
  try {
    replay.ingest(launchBatch('a', replayBaseMs, '1.0.0', repeat('completed', 60)))
    await replay.tick(replayBaseMs + 5 * replayMinute)
    replay.ingest(launchBatch('b', replayBaseMs + 5 * replayMinute, '1.1.0', [...repeat('completed', 56), ...repeat('failed', 4)]))
    const firing = await replay.tick(replayBaseMs + 10 * replayMinute)
    assert.equal(firing.notifications.length, 1)
    const firstNotification = firing.notifications[0]!.alerts[0]!
    assert.equal(firstNotification.labels.alertname, 'release_regression')

    const repeated = await replay.tick(replayBaseMs + 10 * replayMinute + 30_000)
    assert.equal(repeated.envelope.alerts.find(alert => alert.rule === 'release_regression')?.status, 'firing')
    assert.equal(repeated.notifications.length, 0, 'continuous firing updates occurrences without a new notification')

    replay.ingest(launchBatch('c', replayBaseMs + 15 * replayMinute, '1.1.0', repeat('completed', 25)))
    const recovered = await replay.tick(replayBaseMs + 20 * replayMinute)
    assert.equal(recovered.envelope.alerts.find(alert => alert.rule === 'release_regression')?.status, 'resolved')
    assert.equal(recovered.notifications.length, 1)
    const resolved = recovered.notifications[0]!
    assert.equal(resolved.status, 'resolved')
    assert.equal(resolved.alerts[0]!.fingerprint, firstNotification.fingerprint)

    replay.ingest(launchBatch('d', replayBaseMs + 25 * replayMinute, '1.1.0', [...repeat('completed', 50), ...repeat('failed', 10)]))
    const recurrence = await replay.tick(replayBaseMs + 30 * replayMinute)
    const reopened = recurrence.envelope.alerts.find(alert => alert.rule === 'release_regression')!
    assert.equal(reopened.status, 'firing')
    assert.equal(reopened.occurrences, 2)
    assert.equal(reopened.resolvedAt, undefined)
    assert.equal(recurrence.notifications.length, 1)
    const refiredPayload = recurrence.notifications[0]!
    assert.equal(refiredPayload.status, 'firing')
    const refired = refiredPayload.alerts.find(item => item.labels.alertname === 'release_regression')!
    assert.notEqual(refired.fingerprint, firstNotification.fingerprint, 'a new incident cycle gets a new fingerprint')
    assert.equal(refired.startsAt, replayIso(replayBaseMs + 30 * replayMinute))
    assert.equal(refired.labels.version, '1.1.0')
  } finally {
    await replay.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('evolution replay: the version sample floor is the exact boundary between insufficient evidence and a concluded regression', {
  category: 'unit',
  reason: 'One sample below minSamples must not conclude a version regression, and the very next sample must trigger the regression.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-evolution-sample-floor-'))
  const replay = await openObservabilityReplay({ root, nodes: ['node-1', 'node-2'] })
  try {
    replay.ingest(launchBatch('a', replayBaseMs, '1.0.0', repeat('completed', 50)))
    await replay.tick(replayBaseMs + 5 * replayMinute)
    replay.ingest(launchBatch('b', replayBaseMs + 5 * replayMinute, '1.1.0', [...repeat('completed', 34), ...repeat('failed', 15)]))
    const below = await replay.tick(replayBaseMs + 10 * replayMinute)

    assert.equal(below.envelope.alerts.some(alert => alert.rule === 'release_regression'), false, '49 confirmed candidate samples stay below minSamples=50')
    assert.equal(below.comparisons.length, 0)
    const insufficient = await replay.compareVersions('1.0.0', '1.1.0')
    assert.equal(insufficient.rows[0]!.comparable, false)
    assert.ok(insufficient.rows[0]!.warnings.includes('candidate-sample-insufficient'))

    replay.ingest(launchBatch('c', replayBaseMs + 10 * replayMinute, '1.1.0', repeat('failed', 1)))
    const atFloor = await replay.tick(replayBaseMs + 15 * replayMinute)

    const concluded = atFloor.envelope.alerts.find(alert => alert.rule === 'release_regression')
    assert.ok(concluded, 'the 50th confirmed candidate sample crosses the floor and concludes the regression')
    assert.equal(concluded.status, 'firing')
    assert.equal(concluded.severity, 'critical')
    assert.equal(concluded.evidence.version, '1.1.0')
    assert.equal(atFloor.comparisons.length, 1)
    assert.equal(atFloor.comparisons[0]!.rows[0]!.comparable, true)
  } finally {
    await replay.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('evolution replay: a stalled history projection holds alerts instead of resolving them until evidence resumes', {
  category: 'unit',
  reason: 'When the projection stops refreshing, alert evidence must mark history stale, keep firing alerts unresolved, send no notification, and conclude only after the projection catches up.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-evolution-stall-'))
  const replay = await openObservabilityReplay({ root, nodes: ['node-1', 'node-2'] })
  try {
    replay.ingest(launchBatch('a', replayBaseMs, '1.0.0', repeat('completed', 60)))
    await replay.tick(replayBaseMs + 5 * replayMinute)
    replay.ingest(launchBatch('b', replayBaseMs + 5 * replayMinute, '1.1.0', [...repeat('completed', 57), ...repeat('failed', 3)]))
    const firing = await replay.tick(replayBaseMs + 10 * replayMinute)
    assert.equal(firing.envelope.alerts.find(alert => alert.rule === 'release_regression')?.status, 'firing')
    assert.equal(firing.notifications.length, 1)

    replay.ingest(launchBatch('c', replayBaseMs + 12 * replayMinute, '1.1.0', repeat('completed', 25)))
    const stalled = await replay.tick(replayBaseMs + 20 * replayMinute, { refresh: false })

    assert.equal(stalled.envelope.completeness.history.complete, false)
    assert.ok(stalled.envelope.completeness.history.reasons.some(reason => reason.startsWith('history-stale:')))
    assert.equal(stalled.envelope.activeCount, 1)
    assert.equal(stalled.envelope.resolvedCount, 0)
    assert.equal(stalled.envelope.alerts.find(alert => alert.rule === 'release_regression')?.status, 'firing')
    assert.equal(stalled.notifications.length, 0)

    const caughtUp = await replay.tick(replayBaseMs + 20 * replayMinute)

    assert.equal(caughtUp.envelope.completeness.history.complete, true)
    const resolved = caughtUp.envelope.alerts.find(alert => alert.rule === 'release_regression')!
    assert.equal(resolved.status, 'resolved')
    assert.equal(caughtUp.notifications.length, 1)
    assert.equal(caughtUp.notifications[0]!.status, 'resolved')
    assert.equal(caughtUp.notifications[0]!.alerts[0]!.fingerprint, firing.notifications[0]!.alerts[0]!.fingerprint)
  } finally {
    await replay.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('evolution replay: a partial history breach cannot create an incident before the missing bucket arrives', {
  category: 'unit',
  reason: 'A gap can hide successes while the retained confirmed count still exceeds the alert floor.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-evolution-partial-'))
  const replay = await openObservabilityReplay({ root, nodes: ['node-1', 'node-2'] })
  try {
    replay.ingest(launchBatch('healthy', replayBaseMs, '1.0.0', repeat('completed', 100)))
    replay.ingest(launchBatch('partial', replayBaseMs + 10 * replayMinute, '1.0.0', [...repeat('completed', 50), ...repeat('rejected', 5)]))
    const healthy = await replay.tick(replayBaseMs + 15 * replayMinute)
    assert.equal(healthy.envelope.activeCount, 0)

    replay.ingest(launchBatch('delayed', replayBaseMs + 15 * replayMinute, '1.0.0', repeat('completed', 45)))
    const atMs = replayBaseMs + 20 * replayMinute
    const stalled = await replay.tick(atMs, { refresh: false })
    assert.equal(stalled.envelope.completeness.history.complete, false)
    assert.equal(stalled.envelope.activeCount, 0)
    assert.equal(stalled.notifications.length, 0)
    replay.setRawEvidenceFault((_since, until) => until > replayBaseMs + 15 * replayMinute)
    const incomplete = await replay.tick(atMs)
    assert.equal(incomplete.history15m.rows.reduce((n, row) => n + row.confirmed, 0), 55)
    assert.equal(incomplete.history15m.rows.reduce((n, row) => n + row.outcomes.completed, 0), 50)
    assert.equal(incomplete.envelope.completeness.history.complete, false)
    assert.equal(incomplete.envelope.completeness.release.complete, false)
    assert.equal(incomplete.envelope.alerts.length, 0)
    assert.equal(incomplete.notifications.length, 0)

    replay.setRawEvidenceFault(undefined)
    const complete = await replay.tick(atMs)
    assert.equal(complete.history15m.rows.reduce((n, row) => n + row.confirmed, 0), 100)
    assert.equal(complete.history15m.rows.reduce((n, row) => n + row.outcomes.completed, 0), 95)
    assert.equal(complete.envelope.completeness.history.complete, true)
    assert.equal(complete.envelope.alerts.length, 0)
    assert.equal(complete.delivery.delivered, 0)
  } finally {
    await replay.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('evolution replay: only three closed buckets count, and neither silence nor 49 healthy samples resolves a breach', {
  category: 'unit',
  reason: 'Unaligned evaluations must neither pull the open bucket into a completed window nor turn absent evidence into recovery.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-evolution-closed-buckets-'))
  const replay = await openObservabilityReplay({ root, nodes: ['node-1', 'node-2'], alertConfig: { cooldownMs: 0 } })
  try {
    replay.ingest(launchBatch('before', replayBaseMs, '1.0.0', repeat('completed', 50)))
    replay.ingest(launchBatch('open', replayBaseMs + 15 * replayMinute, '1.0.0', repeat('rejected', 50)))
    const partial = await replay.tick(replayBaseMs + 19 * replayMinute)
    assert.equal(partial.history15m.windowStart, replayIso(replayBaseMs))
    assert.equal(partial.history15m.windowEnd, replayIso(replayBaseMs + 15 * replayMinute))
    assert.equal(partial.history15m.rows.reduce((n, row) => n + row.observed, 0), 50)
    assert.equal(partial.envelope.activeCount, 0)
    const fired = await replay.tick(replayBaseMs + 20 * replayMinute)
    assert.equal(fired.envelope.alerts[0]?.rule, 'feature_completion_drop')
    assert.equal(fired.notifications.length, 1)
    const repeated = await replay.tick(replayBaseMs + 24 * replayMinute)
    assert.equal(repeated.envelope.alerts[0]?.occurrences, 1)
    assert.equal(repeated.notifications.length, 0)
    const quiet = await replay.tick(replayBaseMs + 36 * replayMinute)
    assert.equal(quiet.history15m.rows.length, 0)
    assert.equal(quiet.envelope.completeness.history.complete, true)
    assert.equal(quiet.envelope.activeCount, 1)
    assert.equal(quiet.notifications.length, 0)
    replay.ingest(launchBatch('below', replayBaseMs + 36 * replayMinute, '1.0.0', repeat('completed', 49)))
    const below = await replay.tick(replayBaseMs + 40 * replayMinute)
    assert.equal(below.envelope.activeCount, 1)
    assert.equal(below.notifications.length, 0)
    replay.ingest(launchBatch('mixed', replayBaseMs + 40 * replayMinute, '1.0.0', ['completed', ...repeat('pending', 50)]))
    const mixed = await replay.tick(replayBaseMs + 45 * replayMinute)
    assert.equal(mixed.history15m.rows.reduce((n, row) => n + row.outcomes.completed, 0), 50)
    assert.equal(mixed.history15m.rows.reduce((n, row) => n + row.outcomes.pending, 0), 50)
    assert.equal(mixed.envelope.activeCount, 1)
    assert.equal(mixed.notifications.length, 0)
    replay.ingest(launchBatch('floor', replayBaseMs + 45 * replayMinute, '1.0.0', repeat('completed', 50)))
    const boundary = replayBaseMs + 60 * replayMinute
    replay.collection.evidenceGap = true
    replay.collection.evidenceGapSince = replayIso(boundary + 1_000)
    replay.collection.evidenceGapLastAt = replayIso(boundary + 1_000)
    const delayedLoss = await replay.tick(boundary + 30_000)
    assert.equal(delayedLoss.envelope.completeness.history.complete, false)
    assert.equal(delayedLoss.envelope.activeCount, 1)
    assert.equal(delayedLoss.notifications.length, 0)
    replay.collection.evidenceGap = false
    replay.collection.evidenceGapSince = null
    replay.collection.evidenceGapLastAt = null
    const resolved = await replay.tick(boundary + 31_000)
    assert.equal(resolved.envelope.activeCount, 0)
    assert.equal(resolved.notifications[0]?.status, 'resolved')
    assert.equal(resolved.notifications[0]?.alerts[0]?.fingerprint, fired.notifications[0]?.alerts[0]?.fingerprint)
  } finally {
    await replay.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('evolution replay: repeated evaluations and a restart count one closed window, a skipped window breaks the streak', {
  category: 'unit',
  reason: 'The low-confirmation rule needs consecutive five-minute endpoints, independently of the evaluation frequency and process lifetime.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-evolution-confirmation-'))
  const options = { root, nodes: ['node-1', 'node-2'] }
  let replay = await openObservabilityReplay(options)
  try {
    const pending = launchBatch('pending', replayBaseMs, '1.0.0', repeat('pending', 60))
    replay.ingest(pending)
    for (const minute of [5, 6, 7, 10]) {
      const tick = await replay.tick(replayBaseMs + minute * replayMinute)
      assert.equal(tick.history15m.rows.reduce((n, row) => n + row.outcomes.pending, 0), 60)
      assert.equal(tick.envelope.activeCount, 0)
    }
    await replay.close()
    replay = await openObservabilityReplay(options)
    replay.ingest(pending)
    const repeated = await replay.tick(replayBaseMs + 11 * replayMinute)
    assert.equal(repeated.envelope.activeCount, 0)
    const fired = await replay.tick(replayBaseMs + 15 * replayMinute)
    assert.equal(fired.envelope.alerts[0]?.rule, 'incomplete_evidence')
    assert.equal(fired.notifications.length, 1)
    replay.ingest(launchBatch('confirmed', replayBaseMs + 15 * replayMinute, '1.0.0', repeat('completed', 50)))
    const resolved = await replay.tick(replayBaseMs + 20 * replayMinute)
    assert.equal(resolved.notifications[0]?.status, 'resolved')
    replay.ingest(launchBatch('again', replayBaseMs + 20 * replayMinute, '1.0.0', repeat('pending', 60)))
    replay.ingest(launchBatch('later', replayBaseMs + 35 * replayMinute, '1.0.0', repeat('pending', 60)))
    for (const minute of [25, 30, 35, 40, 45]) {
      const tick = await replay.tick(replayBaseMs + minute * replayMinute, { refresh: minute !== 35 })
      assert.equal(tick.envelope.completeness.history.complete, minute !== 35)
      assert.equal(tick.envelope.activeCount, 0)
      assert.equal(tick.notifications.length, 0)
    }
    const refired = await replay.tick(replayBaseMs + 50 * replayMinute)
    assert.equal(refired.envelope.activeCount, 1)
    assert.equal(refired.notifications[0]?.status, 'firing')
  } finally {
    await replay.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('evolution replay: each rule holds only for gaps in its own evidence interval', {
  category: 'unit',
  reason: 'An old storage incident must not block healthy new windows, and a gap outside the feature window may still invalidate its release comparison.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-evolution-gap-scope-'))
  const replay = await openObservabilityReplay({ root, nodes: ['node-1', 'node-2'] })
  try {
    replay.ingest(launchBatch('baseline', replayBaseMs, '1.0.0', repeat('completed', 60)))
    replay.ingest(launchBatch('candidate', replayBaseMs + 5 * replayMinute, '1.1.0', [...repeat('completed', 45), ...repeat('rejected', 15)]))
    replay.collection.evidenceGap = true
    replay.collection.evidenceGapSince = replayIso(replayBaseMs + replayMinute)
    replay.collection.evidenceGapLastAt = replayIso(replayBaseMs + 2 * replayMinute)
    const blocked = await replay.tick(replayBaseMs + 10 * replayMinute)
    assert.equal(blocked.comparisons.length, 1)
    assert.equal(blocked.envelope.completeness.release.complete, false)
    assert.equal(blocked.envelope.completeness.history.complete, false)
    assert.equal(blocked.envelope.activeCount, 0)
    assert.equal(blocked.notifications.length, 0)

    const shortWindow = await replay.tick(replayBaseMs + 20 * replayMinute)
    assert.equal(shortWindow.envelope.completeness.history.complete, true)
    assert.deepEqual(shortWindow.envelope.completeness.release.reasons, ['observation-storage-gap'])
    assert.deepEqual(shortWindow.envelope.alerts.map(item => item.rule), ['feature_completion_drop'])
    replay.collection.evidenceGap = false
    replay.collection.evidenceGapSince = null
    replay.collection.evidenceGapLastAt = null
    const released = await replay.tick(replayBaseMs + 21 * replayMinute)
    assert.equal(released.envelope.completeness.release.complete, true)
    assert.ok(released.envelope.alerts.some(item => item.rule === 'release_regression' && item.status === 'firing'))
    assert.equal(released.notifications.length, 1)
  } finally {
    await replay.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('evolution replay: a five point drop pins the version pair even when an earlier snapshot lacks its baseline', {
  category: 'unit',
  reason: 'An exact threshold requires count-based comparison. A new breach during cooldown can establish the missing baseline, a healthy result alone cannot.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-evolution-version-floor-'))
  const options = { root, nodes: ['node-1', 'node-2'], alertConfig: { featureCompletionThreshold: 0.8 } }
  let replay = await openObservabilityReplay(options)
  const hundred = (successes: number) => [...repeat('completed', successes), ...repeat('rejected', 100 - successes)]
  try {
    const initial = [
      ...launchBatch('baseline', replayBaseMs, '1.0.0', hundred(95)),
      ...launchBatch('candidate', replayBaseMs + 5 * replayMinute, '1.1.0', hundred(90)),
    ]
    replay.ingest(initial)
    const fired = await replay.tick(replayBaseMs + 10 * replayMinute)
    assert.equal(fired.envelope.alerts[0]?.rule, 'release_regression')
    assert.equal(fired.envelope.alerts[0]?.severity, 'warning')
    await replay.close()
    const file = join(root, 'alerts.json')
    const snapshot = JSON.parse(await readFile(file, 'utf8'))
    delete snapshot.alerts[0].evidence.baselineVersion
    delete snapshot.alerts[0].cycle
    await writeFile(file, JSON.stringify(snapshot))
    replay = await openObservabilityReplay(options)
    replay.ingest(initial)
    replay.ingest(launchBatch('improving', replayBaseMs + 10 * replayMinute, '1.1.0', hundred(92)))
    const unknown = await replay.tick(replayBaseMs + 15 * replayMinute)
    assert.equal(unknown.comparisons[0]?.rows[0]?.candidate?.completionRate, 0.91)
    assert.equal(unknown.envelope.alerts[0]?.status, 'firing')
    assert.equal(unknown.envelope.alerts[0]?.evidence.baselineVersion, undefined)
    replay.ingest(launchBatch('relapse', replayBaseMs + 15 * replayMinute, '1.1.0', hundred(88)))
    const confirmed = await replay.tick(replayBaseMs + 20 * replayMinute)
    assert.equal(confirmed.envelope.alerts[0]?.evidence.baselineVersion, '1.0.0')
    assert.equal(confirmed.envelope.alerts[0]?.occurrences, 1)
    replay.ingest(launchBatch('healthy', replayBaseMs + 20 * replayMinute, '1.1.0', hundred(94)))
    const recovered = await replay.tick(replayBaseMs + 25 * replayMinute)
    assert.equal(recovered.envelope.alerts[0]?.status, 'resolved')
  } finally {
    await replay.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('evolution replay: a new version cannot resolve an existing regression without comparable recovery on the original pair', {
  category: 'unit',
  reason: 'A rollout can replace either side of the latest comparison while the original regression still needs its own recovery evidence.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-evolution-pinned-versions-'))
  const replay = await openObservabilityReplay({ root, nodes: ['node-1', 'node-2'] })
  try {
    replay.ingest(launchBatch('baseline', replayBaseMs, '1.0.0', repeat('completed', 60)))
    replay.ingest(launchBatch('candidate', replayBaseMs + 5 * replayMinute, '1.2.0', [...repeat('completed', 56), ...repeat('rejected', 4)]))
    const fired = await replay.tick(replayBaseMs + 10 * replayMinute)
    assert.equal(fired.envelope.alerts[0]?.rule, 'release_regression')
    assert.equal(fired.envelope.alerts[0]?.evidence.baselineVersion, '1.0.0')
    assert.equal(fired.envelope.alerts[0]?.evidence.version, '1.2.0')

    replay.ingest(launchBatch('intermediate', replayBaseMs + 10 * replayMinute, '1.1.0', [...repeat('completed', 57), ...repeat('rejected', 3)]))
    const switchedBaseline = await replay.tick(replayBaseMs + 15 * replayMinute)
    assert.equal(switchedBaseline.comparisons[0]?.baselineVersion, '1.1.0')
    assert.equal(switchedBaseline.envelope.alerts.find(item => item.rule === 'release_regression')?.status, 'firing')
    assert.equal(switchedBaseline.notifications.length, 0)

    replay.ingest(launchBatch('canary', replayBaseMs + 15 * replayMinute, '1.3.0', ['completed']))
    const insufficient = await replay.tick(replayBaseMs + 20 * replayMinute)
    assert.equal(insufficient.comparisons.length, 0)
    assert.equal(insufficient.envelope.alerts.find(item => item.rule === 'release_regression')?.status, 'firing')
    assert.equal(insufficient.notifications.flatMap(payload => payload.alerts).some(item => item.labels.rule === 'release_regression'), false)

    replay.ingest(launchBatch('rollout', replayBaseMs + 20 * replayMinute, '1.3.0', repeat('completed', 59)))
    const switchedCandidate = await replay.tick(replayBaseMs + 25 * replayMinute)
    assert.equal(switchedCandidate.comparisons[0]?.candidateVersion, '1.3.0')
    assert.equal(switchedCandidate.envelope.alerts.find(item => item.rule === 'release_regression')?.status, 'firing')
    replay.ingest(launchBatch('recovered', replayBaseMs + 25 * replayMinute, '1.2.0', repeat('completed', 25)))
    const recovered = await replay.tick(replayBaseMs + 30 * replayMinute)
    const regression = recovered.envelope.alerts.find(item => item.rule === 'release_regression')
    assert.equal(regression?.status, 'resolved')
    assert.equal(regression?.evidence.baselineVersion, '1.0.0')
    assert.equal(regression?.evidence.version, '1.2.0')
    const notification = recovered.notifications.flatMap(payload => payload.alerts).find(item => item.labels.rule === 'release_regression')
    assert.equal(notification?.status, 'resolved')
    assert.equal(notification?.fingerprint, fired.notifications[0]?.alerts[0]?.fingerprint)
  } finally {
    await replay.close()
    await rm(root, { recursive: true, force: true })
  }
})

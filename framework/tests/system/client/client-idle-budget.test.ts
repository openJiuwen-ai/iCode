// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { gunzipSync } from 'node:zlib'
import { openTestPage } from '../../../../engineering/testing/browser.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { resolveIdleTarget } from '../../support/client/run-idle-budget-temp-env.js'

void resolveIdleTarget

interface IdleOtlpPost {
  signal: 'traces' | 'logs'
  atMs: number
  bytes: number
  recordCount: number
  names: string[]
}

interface IdleObserverResult {
  commits: number[]
  mutations: number
  hookInstalled: boolean
  reactInjected: boolean
}

const IDLE_THRESHOLDS = {
  daemonStateRequestsMax: 3,
  accountPollingRequestsMax: 0,
  teamPollingRequestsMax: 0,
  projectPollingRequestsMax: 0,
  idleReactCommitsMax: 0,
  steadyStateProbeTracesMax: 0,
  otlpSignalPostsMax: 6,
  otlpMergeWindowMinIntervalMs: 5_000,
}

function decodePostBody(buffer: Buffer | null, fallbackText: string | null): string | null {
  if (buffer && buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
    try { return gunzipSync(buffer).toString('utf8') } catch { }
  }
  if (buffer && buffer.length) return buffer.toString('utf8')
  return fallbackText
}

function parseOtlpPayload(signal: 'traces' | 'logs', raw: string | null): { recordCount: number; names: string[] } {
  if (!raw) return { recordCount: 0, names: [] }
  try {
    const body = JSON.parse(raw) as Record<string, unknown>
    const names: string[] = []
    if (signal === 'traces') {
      const resourceSpans = (body.resourceSpans ?? []) as Array<{ scopeSpans?: Array<{ spans?: Array<{ name?: string }> }> }>
      for (const r of resourceSpans) {
        for (const sc of r.scopeSpans ?? []) {
          for (const span of sc.spans ?? []) {
            if (span.name) names.push(span.name)
          }
        }
      }
      return { recordCount: names.length, names }
    }
    const resourceLogs = (body.resourceLogs ?? []) as Array<{ scopeLogs?: Array<{ logRecords?: Array<{ body?: { stringValue?: string } }> }> }>
    for (const r of resourceLogs) {
      for (const sc of r.scopeLogs ?? []) {
        for (const log of sc.logRecords ?? []) {
          names.push(log.body?.stringValue ?? 'log')
        }
      }
    }
    return { recordCount: names.length, names }
  } catch {
    return { recordCount: 0, names: [] }
  }
}

function median(values: number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

caseTest('real logged-in client page obeys 60s idle budget for daemon-state, business polling, React renders, probe traces and OTLP batching', {
  category: 'harness',
  timeout: 180_000,
  reason: 'Connects headless Chromium to a real logged-in Teams client page in a leased temporary environment and enforces strict 60s steady-state idle budgets across HTTP requests, React fiber commits, liveness traces, and OTLP batch windows.',
}, async () => {
  const clientUrl = process.env.ICODE_IDLE_BUDGET_URL?.replace(/\/$/, '')
  assert.ok(clientUrl, 'ICODE_IDLE_BUDGET_URL is required (point to the leased temporary environment logged-in client gateway URL)')
  const idleMs = Number(process.env.ICODE_IDLE_BUDGET_MS ?? 60_000)
  const warmupMs = Number(process.env.ICODE_IDLE_BUDGET_WARMUP_MS ?? 6_000)
  assert.ok(Number.isFinite(idleMs) && idleMs >= 10_000, `invalid ICODE_IDLE_BUDGET_MS: ${idleMs}`)

  const accountStatusResp = await fetch(`${clientUrl}/api/bundles/account-access/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'status' }),
    signal: AbortSignal.timeout(10_000),
  })
  assert.equal(accountStatusResp.status, 200, `client account-access status failed (${accountStatusResp.status})`)
  const accountStatus = await accountStatusResp.json() as { result?: { account?: { username?: string } | null } }
  assert.ok(accountStatus.result?.account?.username, `client at ${clientUrl} is not logged in: ${JSON.stringify(accountStatus)}`)
  const loggedInUser = accountStatus.result.account.username

  const handle = await openTestPage({ viewport: { width: 1280, height: 800 } })
  const { page } = handle
  try {
    await page.addInitScript(() => {
      const state = {
        commits: [] as number[],
        mutations: 0,
        recording: false,
        reactInjected: false,
      }
      ;(globalThis as Record<string, unknown>).__icodeIdleObserver = state
      const existing = (globalThis as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__ as Record<string, unknown> | undefined
      if (!existing) {
        const renderers = new Map<number, unknown>()
        ;(globalThis as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
          supportsFiber: true,
          renderers,
          checkDCE() {},
          inject(renderer: unknown) {
            state.reactInjected = true
            const id = 1
            renderers.set(id, renderer)
            return id
          },
          onCommitFiberRoot() {
            if (state.recording) state.commits.push(Date.now())
          },
          onCommitFiberUnmount() {},
          onPostCommitFiberRoot() {},
        }
      }
    })

    let recording = false
    let daemonStateRequests = 0
    let accountPollingRequests = 0
    let teamPollingRequests = 0
    let projectPollingRequests = 0
    const pollingBreakdown: Record<string, number> = {}
    const otlpPosts: IdleOtlpPost[] = []
    let otherApiRequests = 0

    page.on('request', request => {
      if (!recording) return
      let url: URL
      try { url = new URL(request.url()) } catch { return }
      const pathname = url.pathname
      const now = Date.now()
      if (pathname === '/api/daemon-state') {
        daemonStateRequests++
        return
      }
      if (pathname === '/api/bundles/account-access/call' || pathname === '/api/bundles/account-access/call-bound') {
        accountPollingRequests++
        const raw = request.postData() ?? ''
        let action = 'unknown'
        try { action = String((JSON.parse(raw) as { action?: string }).action ?? 'unknown') } catch { }
        pollingBreakdown[`account-access:${action}`] = (pollingBreakdown[`account-access:${action}`] ?? 0) + 1
        return
      }
      if (pathname === '/api/bundles/team-groups/call' || pathname === '/api/bundles/team-groups/call-bound') {
        teamPollingRequests++
        const raw = request.postData() ?? ''
        let action = 'unknown'
        try { action = String((JSON.parse(raw) as { action?: string }).action ?? 'unknown') } catch { }
        pollingBreakdown[`team-groups:${action}`] = (pollingBreakdown[`team-groups:${action}`] ?? 0) + 1
        return
      }
      if (pathname === '/api/bundles/project-management/call' || pathname === '/api/bundles/project-management/call-bound') {
        projectPollingRequests++
        const raw = request.postData() ?? ''
        let action = 'unknown'
        try {
          const parsed = JSON.parse(raw) as { action?: string; method?: string }
          action = String(parsed.action ?? parsed.method ?? 'unknown')
        } catch { }
        pollingBreakdown[`project-management:${action}`] = (pollingBreakdown[`project-management:${action}`] ?? 0) + 1
        return
      }
      if (pathname === '/api/otlp/v1/traces' || pathname === '/api/otlp/v1/logs') {
        const signal = pathname.endsWith('/traces') ? 'traces' : 'logs'
        const raw = decodePostBody(request.postDataBuffer(), request.postData())
        const parsed = parseOtlpPayload(signal, raw)
        otlpPosts.push({
          signal,
          atMs: now,
          bytes: raw ? Buffer.byteLength(raw) : 0,
          recordCount: parsed.recordCount,
          names: parsed.names,
        })
        return
      }
      if (pathname.startsWith('/api/')) {
        otherApiRequests++
      }
    })

    await page.goto(`${clientUrl}/`, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    await page.waitForFunction(() => {
      const root = document.getElementById('root')
      const state = (globalThis as Record<string, unknown>).__icodeIdleObserver as { reactInjected?: boolean } | undefined
      return Boolean(root && root.childElementCount > 0 && state?.reactInjected)
    }, { timeout: 30_000 })

    await new Promise(resolveWait => setTimeout(resolveWait, warmupMs))

    const windowStartedAt = new Date().toISOString()
    await page.evaluate(() => {
      const state = (globalThis as Record<string, unknown>).__icodeIdleObserver as {
        commits: number[]
        mutations: number
        recording: boolean
      }
      state.commits = []
      state.mutations = 0
      state.recording = true
      const root = document.getElementById('root')
      if (root) {
        const observer = new MutationObserver(records => {
          if (state.recording) state.mutations += records.length
        })
        observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true })
        ;(globalThis as Record<string, unknown>).__icodeIdleMutationObserver = observer
      }
    })
    recording = true
    await new Promise(resolveWait => setTimeout(resolveWait, idleMs))
    recording = false
    const windowEndedAt = new Date().toISOString()

    const observerResult = await page.evaluate((): IdleObserverResult => {
      const state = (globalThis as Record<string, unknown>).__icodeIdleObserver as {
        commits: number[]
        mutations: number
        recording: boolean
        reactInjected: boolean
      }
      state.recording = false
      const mo = (globalThis as Record<string, unknown>).__icodeIdleMutationObserver as MutationObserver | undefined
      mo?.disconnect()
      return {
        commits: state.commits,
        mutations: state.mutations,
        hookInstalled: Boolean((globalThis as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__),
        reactInjected: state.reactInjected,
      }
    })

    const tracePosts = otlpPosts.filter(item => item.signal === 'traces')
    const logPosts = otlpPosts.filter(item => item.signal === 'logs')
    const probeTraceNames = new Set([
      'ui.refresh.daemon',
      'gateway.http.request',
      'account-access.identity',
      'account-access.bound-ui-call',
      'project.selection.read',
    ])
    const allBrowserTraceNames = tracePosts.flatMap(post => post.names)
    const browserProbeTraces = allBrowserTraceNames.filter(name => probeTraceNames.has(name) || /daemon|refresh|identity|bound-ui-call|health|liveness/i.test(name))

    let controlProbeRecordsCount = 0
    const controlUrl = process.env.ICODE_IDLE_BUDGET_CONTROL_URL?.replace(/\/$/, '')
    const controlToken = process.env.ICODE_IDLE_BUDGET_CONTROL_TOKEN
    const nodeId = process.env.ICODE_IDLE_BUDGET_NODE_ID
    if (controlUrl && controlToken && nodeId) {
      const query = new URLSearchParams({ nodeId, since: windowStartedAt, until: windowEndedAt, limit: '500' })
      const resp = await fetch(`${controlUrl}/api/observations?${query.toString()}`, {
        headers: { authorization: `Bearer ${controlToken}` },
        signal: AbortSignal.timeout(10_000),
      }).catch(() => undefined)
      if (resp?.ok) {
        const data = await resp.json() as { records?: Array<{ kind?: string; name?: string; attributes?: Record<string, unknown> }> }
        const matched = (data.records ?? []).filter(record =>
          record.kind === 'span' && (
            record.name === 'ui.refresh.daemon'
            || (record.name === 'gateway.http.request' && ['/api/daemon-state', '/api/remote-endpoints/attached-summaries'].includes(String(record.attributes?.['http.path'] ?? record.attributes?.path ?? '')))
          ),
        )
        controlProbeRecordsCount = matched.length
      }
    }

    const traceIntervalsMs = tracePosts.slice(1).map((item, index) => item.atMs - tracePosts[index]!.atMs)
    const logIntervalsMs = logPosts.slice(1).map((item, index) => item.atMs - logPosts[index]!.atMs)
    const traceMedianIntervalMs = Number(median(traceIntervalsMs).toFixed(1))
    const logMedianIntervalMs = Number(median(logIntervalsMs).toFixed(1))

    const idleReactCommits = observerResult.commits.length
    const steadyStateProbeTraces = browserProbeTraces.length + controlProbeRecordsCount
    const otlpMergeWindowOk = tracePosts.length <= IDLE_THRESHOLDS.otlpSignalPostsMax
      && logPosts.length <= IDLE_THRESHOLDS.otlpSignalPostsMax
      && (tracePosts.length < 2 || traceMedianIntervalMs >= IDLE_THRESHOLDS.otlpMergeWindowMinIntervalMs)
      && (logPosts.length < 2 || logMedianIntervalMs >= IDLE_THRESHOLDS.otlpMergeWindowMinIntervalMs)

    const violations: string[] = []
    if (daemonStateRequests > IDLE_THRESHOLDS.daemonStateRequestsMax) {
      violations.push(`daemonStateRequests=${daemonStateRequests} > ${IDLE_THRESHOLDS.daemonStateRequestsMax}`)
    }
    if (accountPollingRequests > IDLE_THRESHOLDS.accountPollingRequestsMax) {
      violations.push(`accountPollingRequests=${accountPollingRequests} > ${IDLE_THRESHOLDS.accountPollingRequestsMax}`)
    }
    if (teamPollingRequests > IDLE_THRESHOLDS.teamPollingRequestsMax) {
      violations.push(`teamPollingRequests=${teamPollingRequests} > ${IDLE_THRESHOLDS.teamPollingRequestsMax}`)
    }
    if (projectPollingRequests > IDLE_THRESHOLDS.projectPollingRequestsMax) {
      violations.push(`projectPollingRequests=${projectPollingRequests} > ${IDLE_THRESHOLDS.projectPollingRequestsMax}`)
    }
    if (idleReactCommits > IDLE_THRESHOLDS.idleReactCommitsMax) {
      violations.push(`idleReactCommits=${idleReactCommits} > ${IDLE_THRESHOLDS.idleReactCommitsMax}`)
    }
    if (steadyStateProbeTraces > IDLE_THRESHOLDS.steadyStateProbeTracesMax) {
      violations.push(`steadyStateProbeTraces=${steadyStateProbeTraces} (browser=${browserProbeTraces.length}, control=${controlProbeRecordsCount}) > ${IDLE_THRESHOLDS.steadyStateProbeTracesMax}`)
    }
    if (!otlpMergeWindowOk) {
      violations.push(`otlpMergeWindow violated: tracePosts=${tracePosts.length} (medianIntervalMs=${traceMedianIntervalMs}), logPosts=${logPosts.length} (medianIntervalMs=${logMedianIntervalMs})`)
    }

    const report = {
      targetUrl: clientUrl,
      loggedInUser,
      windowStartedAt,
      windowEndedAt,
      idleMs,
      warmupMs,
      thresholds: IDLE_THRESHOLDS,
      metrics: {
        daemonStateRequests,
        accountPollingRequests,
        teamPollingRequests,
        projectPollingRequests,
        pollingBreakdown,
        otherApiRequests,
        idleReactCommits,
        domMutations: observerResult.mutations,
        reactHookInjected: observerResult.reactInjected,
        browserProbeTracesCount: browserProbeTraces.length,
        browserProbeTraceSample: browserProbeTraces.slice(0, 10),
        controlProbeRecordsCount,
        steadyStateProbeTraces,
        otlpTracePostsCount: tracePosts.length,
        otlpLogPostsCount: logPosts.length,
        traceMedianIntervalMs,
        logMedianIntervalMs,
        otlpMergeWindowOk,
      },
      passed: violations.length === 0,
      violations,
    }
    console.info('[CLIENT_IDLE_BUDGET_METRICS]', JSON.stringify(report, null, 2))
    if (idleMs === 60_000 && (process.env.ICODE_TEST_EVIDENCE_DIR || process.env.ICODE_IDLE_BUDGET_TESTING_CONTEXT)) {
      const { idleSummary } = await import('../../../../engineering/testing/project-testing/dfx-results.js')
      const { reportIdleBudget } = await import('../../../../engineering/testing/project-testing/io.js')
      await reportIdleBudget(idleSummary(report))
    }
    assert.equal(violations.length, 0, `client 60s idle budget guard failed (${violations.length} violations):\n- ${violations.join('\n- ')}`)
  } finally {
    await handle.close()
  }
})

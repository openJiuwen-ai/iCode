// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createObservationStore } from '../../../../observability/telemetry/src/observation-store.js'
import { executionHistory } from '../../../src/agents/history.js'
import { createAgentReader } from '../../../src/agents/reader.js'
import { agentFleet, AgentProjection, retentionMs } from '../../../src/agents/inventory.js'
import { readAgentInventory, readAgentLifecycle } from '../../../src/ui/data/agent-inventory.js'
import { deriveAgentExecutionLifecycles } from '../../../src/agents/lifecycle.js'
import { createAgentInventoryRoute } from '../../../src/routes/agent-inventory.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { theme as antdTheme } from 'antd'
import { runInNewContext, Script } from 'node:vm'
import { createServer, type IncomingMessage } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { adminHtml } from '../../../src/ui/admin.js'

const shellScript = await readFile(new URL('../../../src/ui/shell-script.js', import.meta.url), 'utf8')
const themeScript = await readFile(new URL('../../../src/ui/theme-bootstrap.js', import.meta.url), 'utf8')
const shippedShell = `${adminHtml}\n${themeScript}\n${shellScript}`
import { controlConsoleCss } from '../../../src/ui/styles.js'
const controlAppCss = await readFile(new URL('../../../src/ui/app.css', import.meta.url), 'utf8')
import { previewChangeReasons } from '../../../../operations/applications/deployment/src/delivery/deployment-controller.js'
import { designSystemCss } from '../../../../framework/client/ui/src/design-system.js'
import { createCatalogRoutes } from '../../../../operations/applications/deployment/src/routes/catalog.js'
import { buildControlBrowserAssets } from '../../../../engineering/release/build/browser.js'
import { buildNodeArtifact } from '../../../../engineering/release/build/node-artifact.js'
import { createControlAssets, loadControlAssets } from '../../../src/ui-assets.js'
import { createTeamsServer } from '../../../src/server.js'
import { createServerLogsApi } from '../../../src/ui/data/server-logs.js'
import { failedDeltaWindow, fullLogWindow, mergeDeltaWindow, prependEarlierWindow } from '../../../src/ui/pages/diagnostics/log-window.js'
import type { ServerLogEntry, ServerLogQueryResult } from '../../../../observability/telemetry/contracts/server-logs.js'
import { diagnosisId, globalDiagnosisId, observedFailures } from '../../../src/ui/pages/diagnostics/diagnosis-model.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { parseControlAssetManifest } from '../../../../engineering/release/contracts/ui-assets.js'
import { ControlRequestError, createSessionController, type ControlSession } from '../../../src/ui/shell/session.js'
import { createNavigationController } from '../../../src/ui/shell/navigation.js'
import { controlAntdTheme, createThemeController, readControlThemeTokens } from '../../../src/ui/shell/theme.js'
import { controlPage, controlPages } from '../../../src/ui/shell/pages.js'
import { createPageLease } from '../../../src/ui/shell/page-lifecycle.js'
import { loadControlInstance } from '../../../src/ui/data/instance.js'
import { createClientDataApi } from '../../../src/ui/data/clients.js'
import { createClientUpdatesApi, newClientUpdateRequest } from '../../../src/ui/data/client-updates.js'
import { createOperationsApi, newOperationRequestId } from '../../../src/ui/data/operations.js'
import { createEvidenceApi, readProblemReport } from '../../../src/ui/data/evidence.js'
import { createHealthApi } from '../../../src/ui/data/health.js'
import { batchRows, diagnosticFields, operationCounts, operationCountsText, operationHistory, operationKindLabels, operationProgress } from '../../../src/ui/pages/clients/operations-model.js'
import { evidenceScopeLabel, mergeEvidenceTotals, mergeProblems, mergeProblemTotals } from '../../../src/ui/pages/clients/evidence-model.js'
import { groupTraces, mergeTelemetry, spanRows, telemetryExportFile } from '../../../src/ui/pages/diagnostics/evidence-model.js'
import { createServerPageApi } from '../../../src/ui/data/server.js'
import { createReleasesApi } from '../../../src/ui/data/releases.js'
import { businessRows, filterBusinessRows, withdrawAvailability, withdrawBlockReason, withdrawRequest } from '../../../src/ui/pages/business/model.js'
import { commitsFailureText, commitsReducer, commitsView, initialCommitsState } from '../../../src/ui/pages/business/commits-model.js'
import { createCommittedOperationsApi, type CommittedOperationsDetail } from '../../../src/ui/data/committed-operations.js'
import { createDependenciesApi } from '../../../src/ui/data/dependencies.js'
import {
  dependencyDetails, dependencyEdgePath, dependencyEdgeRows, dependencyFocusIds, dependencyList, dependencyMetadataLabel,
  dependencyOverviewLayout, dependencySatisfactionLabel, dependencyScc, dependencySourceKindLabel, dependencyTypeLabel,
  dependencyVisibleGraph, emptyDependencyQuery,
} from '../../../src/ui/pages/dependencies/model.js'
import type { DependencyGraphEdge, DependencyGraphNode, DependencyGraphSnapshot } from '../../../../operations/applications/src/dependency-graph.js'
import {
  aggregateSummary, bucketRows, deploymentOutcomeLabel, deploymentTaskCounts, initialServerVersions, observationStorageAlert,
  serverBucketAllowed, serverBucketOptions, serverEvidenceContext, serverMetricsView, serverRangeOptions, serverRows, serverSummary,
  serverWindow, serverWindowLabel, allServerPreviewAvailability, serverHealthView, serverPreviewView,
} from '../../../src/ui/pages/server/model.js'
import type { StoredDeploymentPreview } from '../../../../operations/applications/deployment/contracts/deployment-records.js'
import type { DeploymentStatus } from '../../../../operations/applications/deployment/contracts/deployment-history.js'
import { classifyStartError, decodeStartAttempt, deploymentDetailId, encodeStartAttempt, reconcileDeployment, startRetryAvailability, validateStartResult } from '../../../src/ui/pages/server/deployment-flow.js'
import { defaultServerLocation, mergeServerLocation, parseServerLocation, sameServerLocation } from '../../../src/ui/pages/server/navigation.js'
import { clientContext, clientPage, clientSelectionSummary, filterClients, sortClients, type ClientQuery } from '../../../src/ui/pages/clients/model.js'
import { clientUpdateProgress, clientUpdateSummary, staleReportText } from '../../../src/ui/pages/clients/push-model.js'
import type { EvidenceEnvelope, EvidenceScope, TelemetryAggregateResult, TelemetryExportResult } from '../../../../observability/telemetry/contracts/evidence.js'
import type { ReleaseComponent, ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'

const evidenceEnvelope = <T>(items: T[], overrides: Partial<EvidenceEnvelope<T>> & { scope?: EvidenceScope } = {}): EvidenceEnvelope<T> => ({
  items, total: items.length, truncated: false, observedAt: '2026-01-01T00:00:00.000Z', scope: { fleet: false, nodeId: 'n1' }, ...overrides,
})

const serverLogEntry = (seq: number): ServerLogEntry => ({
  seq, at: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, seq)).toISOString(), level: 'info', process: 'service',
  componentId: 'fixture', pid: 42, message: `message ${seq}`, traceId: 'a'.repeat(32), spanId: seq.toString(16).padStart(16, '0'),
})

const serverLogResult = (items: ServerLogEntry[], total: number, latestSeq: number, truncated = false): ServerLogQueryResult => ({
  items, total, latestSeq, truncated, components: ['fixture'], observedAt: '2026-01-01T00:00:00.000Z', retained: total,
  completeness: { status: 'retained-logs-only', reason: 'Only recorded messages still retained by the server are available.' },
  health: { startedAt: '2026-01-01T00:00:00.000Z', lastReceivedAt: null, lastSavedAt: null, retained: total,
    queued: 0, dropped: 0, evicted: 2, saveFailures: 0, restoreFailures: 0, gap: true },
})

const serverLogEntries = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, index) => serverLogEntry(first + index))

caseTest('Control diagnosis keeps the concrete failed span when each wrapper also emits failure events', {
  category: 'unit', reason: 'A real shared-session failure produced an operation.failed event for every failed span; those events must not replace the producer or erase separate failures.',
}, () => {
  const traceId = 'a'.repeat(32)
  const at = '2026-12-11T03:17:50.573Z'
  const error = { type: 'SharedSessionError', message: 'publication-pending: report source snapshot is not ready' }
  const span = (spanId: string, name: string, componentId: string, parentSpanId?: string): TelemetryRecord => ({
    kind: 'span', traceId, spanId, name, startedAt: at, endedAt: at, status: 'error', error,
    nodeId: 'server', componentId, version: '1.0.0', ...(parentSpanId ? { parentSpanId } : {}),
  })
  const host = span('1', 'service.http.request', 'teams-business-host')
  const request = span('2', 'business.request', 'data-platform-server', '1')
  const producer = span('3', 'data.server.session.archive.put', 'data-platform-server', '2')
  const annotation = (parent: TelemetryRecord): TelemetryRecord => ({
    ...parent, spanId: parent.spanId + '0', parentSpanId: parent.spanId, kind: 'event', name: 'operation.failed',
  })
  const missingParent: TelemetryRecord = { ...annotation(producer), spanId: '40', parentSpanId: 'not retained' }
  const distinct: TelemetryRecord = { ...annotation(producer), spanId: '31', error: { type: 'Error', message: 'cleanup failed' } }
  const independent = span('5', 'another.failed.step', 'other-component', '1')
  assert.deepEqual(observedFailures([host, producer, annotation(producer), annotation(host), request, annotation(request),
    missingParent, distinct, independent]), [producer, independent, missingParent, distinct])
  const requestId = '2886d6e2-81b2-4f32-8029-1d14655614f6'
  assert.equal(globalDiagnosisId(' ' + requestId.toUpperCase() + ' '), requestId)
  assert.equal(globalDiagnosisId('请求标识：' + requestId), requestId)
  assert.equal(globalDiagnosisId('诊断 ID：' + traceId), traceId)
  assert.equal(globalDiagnosisId('请求标识：' + requestId + ' 诊断 ID：' + traceId), undefined)
  assert.equal(globalDiagnosisId(requestId.slice(1)), undefined)
  assert.equal(diagnosisId(`请求失败（诊断 ID：${traceId.toUpperCase()}）`), traceId)
  assert.equal(diagnosisId(`诊断 ID：${traceId}；诊断 ID：${'b'.repeat(32)}`), undefined)
})

caseTest('Control log window keeps forward cursors lossless across filtered, paged and anomalous deltas', {
  category: 'unit', reason: 'Pure cursor regression: filtered seq gaps and delta pages must not skip records, while an invalid empty page must stop follow without moving the cursor.',
}, () => {
  let window = fullLogWindow(serverLogResult([serverLogEntry(10)], 1, 50))
  assert.equal(window.afterSeq, 50, 'full initializes from the global latest seq, including non-matching records before it')
  assert.equal(window.cumulativeMatches, 1)
  assert.equal(window.hasEarlier, false)

  window = fullLogWindow(serverLogResult([], 0, 0))
  window = mergeDeltaWindow(window, serverLogResult(serverLogEntries(1, 200), 401, 450, true), true).state
  assert.equal(window.afterSeq, 200, 'the first 200-item page must not jump to latestSeq')
  assert.equal(window.cumulativeMatches, 200)
  const failedPage = failedDeltaWindow(window, 'second page failed')
  assert.strictEqual(failedPage.state, window, 'a failed second page keeps the entire window and cursor unchanged')
  assert.equal(failedPage.state.afterSeq, 200)
  assert.equal(failedPage.stopFollowing, false, 'an ordinary transport failure leaves follow enabled for retry')
  assert.equal(failedPage.error, 'second page failed')
  window = mergeDeltaWindow(failedPage.state, serverLogResult(serverLogEntries(201, 401), 201, 450), true).state
  assert.equal(window.afterSeq, 401, 'the second 201-item page advances to its actual last item')
  assert.equal(window.cumulativeMatches, 401)

  window = mergeDeltaWindow(window, serverLogResult([], 0, 500), true).state
  assert.equal(window.afterSeq, 500, 'an empty successful delta advances over non-matching seq values')
  const anomaly = mergeDeltaWindow(window, serverLogResult([], 2, 600), true)
  assert.equal(anomaly.state.afterSeq, 500, 'an empty response with a non-zero total preserves the retry cursor')
  assert.equal(anomaly.state.cumulativeMatches, 401)
  assert.equal(anomaly.stopFollowing, true)
  assert.match(anomaly.error ?? '', /异常/)
})

caseTest('Control log window keeps forward cursors monotonic for out-of-order and stale deltas', {
  category: 'unit', reason: 'Pure cursor regression: non-empty out-of-order pages must advance to their greatest seq, and replayed or expired items must not inflate match or pending counts.',
}, () => {
  const reading = fullLogWindow(serverLogResult(serverLogEntries(1, 64), 64, 64))
  const outOfOrder = mergeDeltaWindow(reading, serverLogResult([serverLogEntry(65), serverLogEntry(63)], 2, 65), false)
  assert.equal(outOfOrder.state.afterSeq, 65, 'a stale trailing item must not move the cursor backwards')
  assert.equal(outOfOrder.state.cumulativeMatches, 65)
  assert.equal(outOfOrder.state.pendingCount, 1)
  assert.equal(outOfOrder.newUniqueCount, 1)

  const stale = mergeDeltaWindow(outOfOrder.state, serverLogResult([serverLogEntry(65), serverLogEntry(64), serverLogEntry(63)], 3, 65), false)
  assert.equal(stale.state.afterSeq, 65)
  assert.equal(stale.state.cumulativeMatches, 65, 'replayed and expired seq values do not inflate the match count')
  assert.equal(stale.state.pendingCount, 1, 'replayed and expired seq values do not inflate the pending count')
  assert.equal(stale.newUniqueCount, 0)

  const reversed = mergeDeltaWindow(stale.state, serverLogResult([serverLogEntry(66), serverLogEntry(65)], 2, 66), false)
  assert.equal(reversed.state.afterSeq, 66)
  assert.equal(reversed.state.cumulativeMatches, 66)
  assert.equal(reversed.state.pendingCount, 2)
  assert.equal(reversed.newUniqueCount, 1)
})

caseTest('Control log window tracks unique matches and requires full resync after prepend drops the tail', {
  category: 'unit', reason: 'Pure window regression: before never inflates totals or moves the forward cursor; local retention and duplicate deltas must preserve continuity signals.',
}, () => {
  let reading = fullLogWindow(serverLogResult(serverLogEntries(1, 2), 2, 2))
  reading = mergeDeltaWindow(reading, serverLogResult([serverLogEntry(2), serverLogEntry(3), serverLogEntry(3)], 3, 4), false).state
  assert.equal(reading.afterSeq, 3)
  assert.equal(reading.cumulativeMatches, 3, 'only one new unique seq joins the full baseline')
  assert.equal(reading.pendingCount, 1, 'a reader above the bottom gets a count but no pending payload')
  assert.deepEqual(reading.entries.map(item => item.seq), [1, 2])
  reading = mergeDeltaWindow(reading, serverLogResult([serverLogEntry(3), serverLogEntry(4)], 2, 5), false).state
  assert.equal(reading.cumulativeMatches, 4, 'replayed and duplicate seq values do not inflate the count')
  assert.equal(reading.pendingCount, 2)

  const before = prependEarlierWindow(reading, serverLogResult([serverLogEntry(1)], 1, 5))
  assert.equal(before.cumulativeMatches, 4)
  assert.equal(before.afterSeq, 4, 'loading older records never changes the forward cursor')
  assert.equal(before.pendingCount, 2)

  let bounded = fullLogWindow(serverLogResult(serverLogEntries(101, 1100), 1100, 1100))
  bounded = prependEarlierWindow(bounded, serverLogResult(serverLogEntries(1, 100), 200, 1100, true))
  assert.equal(bounded.entries.length, 1000)
  assert.equal(bounded.entries[0]!.seq, 1)
  assert.equal(bounded.entries.at(-1)!.seq, 1000, 'prepend overflow keeps the oldest 1000 and discards the newer tail')
  assert.equal(bounded.pendingCount, 0)
  assert.equal(bounded.needsFullResync, true, 'a discarded newer tail requires resync even with no unread delta')
  assert.equal(bounded.afterSeq, 1100)
  assert.equal(bounded.cumulativeMatches, 1100)
  assert.equal(bounded.hasEarlier, true, 'before.truncated describes only the older direction')

  let followed = fullLogWindow(serverLogResult(serverLogEntries(1, 1000), 1000, 1000))
  followed = mergeDeltaWindow(followed, serverLogResult([serverLogEntry(1001)], 1, 1002), true).state
  assert.deepEqual([followed.entries[0]!.seq, followed.entries.at(-1)!.seq], [2, 1001])
  assert.equal(followed.hasEarlier, true, 'local old-entry eviction makes the older direction available')
  assert.equal(followed.cumulativeMatches, 1001, 'local eviction does not reduce the cumulative baseline')
  followed = mergeDeltaWindow(followed, serverLogResult([serverLogEntry(1001), serverLogEntry(1001)], 2, 1002), true).state
  assert.equal(followed.cumulativeMatches, 1001)
  assert.equal(followed.pendingCount, 0)
  assert.equal(followed.entries.length, 1000)
  assert.equal('processedSeqs' in followed, false, 'retention is bounded by the monotonic cursor, not an unbounded lifetime Set')
})

caseTest('Control HTML is not cached across deployments', {
  category: 'unit', reason: 'The browser must retrieve the current HTML shell when a Control artifact changes.',
}, async test => {
  const routes = createCatalogRoutes({
    adminHtml: '<!doctype html><title>Control</title>',
    withStore: async (work: () => Promise<unknown>) => work(),
  } as unknown as Parameters<typeof createCatalogRoutes>[0])
  const server = createServer((request, response) => {
    void routes(request, response, new URL(request.url!, 'http://localhost'))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  test.after(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() }))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const response = await fetch(`http://127.0.0.1:${address.port}/`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  const csp = response.headers.get('content-security-policy') ?? ''
  assert.match(csp, /script-src 'self'(?:;|$)/, 'shipped pages carry no inline script, so the policy must not allow unsafe-inline scripts')
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/)
  assert.match(csp, /style-src 'self' 'unsafe-inline'/)
  assert.match(csp, /form-action 'self'/)
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/)
  assert.match(await response.text(), /<title>Control<\/title>/)
})

caseTest('Control browser entry builds into a content-addressed manifest without Node dependencies', {
  category: 'unit', reason: 'B1 build seam: the browser artifact must be content-addressed and must not pull server-only modules into the page.',
}, async () => {
  const built = await buildControlBrowserAssets()
  assert.equal(built.manifest.schemaVersion, 1)
  assert.match(built.manifest.revision, /^[a-f0-9]{64}$/)
  assert.deepEqual(built.manifest.assets.map(asset => asset.file).sort(), ['app.js', 'shell.js', 'style.css', 'theme.js'])
  const referenced = [...adminHtml.matchAll(/\/ui\/__CONTROL_UI_REVISION__\/([a-z0-9.-]+)/g)].map(match => match[1]!)
  assert.deepEqual([...new Set(referenced)].sort(), ['app.js', 'shell.js', 'style.css', 'theme.js'])
  for (const file of referenced) assert.ok(built.files.has(file), `the page references an unbuilt Control asset: ${file}`)
  for (const asset of built.manifest.assets) {
    assert.equal(asset.path, `/ui/${built.manifest.revision}/${asset.file}`)
    assert.match(asset.sha256, /^[a-f0-9]{64}$/)
  }
  const javascript = built.files.get('app.js')!
  const stylesheet = built.files.get('style.css')!.toString()
  assert.doesNotMatch(javascript.toString(), /from\s+["']node:|require\(["']node:|from\s+["']pg["']/)
  assert.match(stylesheet, /--ui-color-primary:/, 'standalone shell CSS must carry the authoritative Control tokens')
  assert.match(stylesheet, /:root\[data-theme='dark'\]/, 'standalone shell CSS must carry both themes')
  assert.ok(Object.keys(built.metafile.inputs).some(path => path.endsWith('console/src/ui/app.tsx')))
  assert.ok(!Object.keys(built.metafile.inputs).some(path => path.startsWith('node:') || /(^|\/)node_modules\/(?:pg|node:fs)\//.test(path)))
})

caseTest('Control browser assets reject tampered files and paths outside the manifest', {
  category: 'unit', reason: 'B1/B3 fail closed: a static asset is served only when its manifest path and content digest both match.',
}, async () => {
  const built = await buildControlBrowserAssets()
  const assets = createControlAssets(built.manifest, built.files)
  const app = built.manifest.assets.find(asset => asset.file === 'app.js')!
  assert.equal(Buffer.from(assets.get(app.path)!.body).toString(), built.files.get('app.js')!.toString())
  assert.equal(assets.get(`/ui/${'0'.repeat(64)}/app.js`), undefined)
  assert.throws(() => createControlAssets(built.manifest, new Map([...built.files, ['app.js', Buffer.from('tampered')]])), /digest/)
  assert.throws(() => parseControlAssetManifest({
    ...built.manifest,
    assets: [{ ...app, path: `/ui/${built.manifest.revision}/../app.js` }, ...built.manifest.assets.filter(asset => asset.file !== 'app.js')],
  }), /path/)
  const theme = built.manifest.assets.find(asset => asset.file === 'theme.js')!
  assert.throws(() => parseControlAssetManifest({
    ...built.manifest,
    assets: built.manifest.assets.map(asset => asset.file === 'theme.js' ? { ...theme, contentType: 'text/css; charset=utf-8' } : asset),
  }), /content type/, 'each page asset must declare the type of its extension')
  assert.throws(() => parseControlAssetManifest({
    ...built.manifest,
    assets: built.manifest.assets.filter(asset => asset.file !== 'shell.js'),
  }), /must contain shell\.js/, 'a manifest without the shell script would serve a page that cannot run')
  assert.throws(() => parseControlAssetManifest({
    ...built.manifest,
    assets: [...built.manifest.assets, { ...theme, file: 'extra.js', path: `/ui/${built.manifest.revision}/extra.js` }],
  }), /exactly/, 'only the page assets may be served')
})

caseTest('Control loads only the installed browser asset manifest', {
  category: 'unit', reason: 'B2/B3 production startup must read the written manifest and fail explicitly when installed resources are absent.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'control-ui-assets-'))
  test.after(() => rm(root, { recursive: true, force: true }))
  const built = await buildControlBrowserAssets({ outdir: join(root, 'ui'), write: true })
  const loaded = await loadControlAssets(join(root, 'ui'))
  assert.equal(loaded.revision, built.manifest.revision)
  const app = built.manifest.assets.find(asset => asset.file === 'app.js')!
  assert.equal(Buffer.from(loaded.get(app.path)!.body).toString(), built.files.get('app.js')!.toString())
  await assert.rejects(() => loadControlAssets(join(root, 'missing')), /missing/)
})

caseTest('Control serves verified browser assets without acquiring the store', {
  category: 'unit', reason: 'B3/B9 static route: page assets must come from the verified manifest and must not hold the Control state lock.',
}, async test => {
  const built = await buildControlBrowserAssets()
  const assets = createControlAssets(built.manifest, built.files)
  let storeReads = 0
  const routes = createCatalogRoutes({
    adminHtml: '<html><head><meta name="control-ui-revision" content="__CONTROL_UI_REVISION__"><link rel="stylesheet" href="/ui/__CONTROL_UI_REVISION__/style.css"><script type="module" src="/ui/__CONTROL_UI_REVISION__/app.js"></script></head></html>',
    withStore: async (work: () => Promise<unknown>) => { storeReads++; return work() },
    controlAssets: assets,
    bootstrapPath: /$a/,
    releasePath: /$a/,
  } as unknown as Parameters<typeof createCatalogRoutes>[0])
  const server = createServer((request, response) => {
    void routes(request, response, new URL(request.url!, 'http://localhost')).then(() => {
      if (!response.headersSent) response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}')
    })
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  test.after(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections()
    server.close(error => error ? reject(error) : resolve())
  }))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  const app = built.manifest.assets.find(asset => asset.file === 'app.js')!

  const asset = await fetch(base + app.path, { signal: AbortSignal.timeout(5_000) })
  assert.equal(asset.status, 200)
  assert.equal(asset.headers.get('content-type'), app.contentType)
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable')
  assert.equal(asset.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(Buffer.from(await asset.arrayBuffer()).toString(), built.files.get('app.js')!.toString())
  assert.equal(storeReads, 0, 'static assets must not acquire the store')

  const page = await fetch(base + '/', { signal: AbortSignal.timeout(5_000) })
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, new RegExp(`name="control-ui-revision" content="${built.manifest.revision}"`))
  assert.match(html, new RegExp(`/ui/${built.manifest.revision}/style\\.css`))
  assert.match(html, new RegExp(`/ui/${built.manifest.revision}/app\\.js`))
  assert.doesNotMatch(html, /__CONTROL_UI_REVISION__/)
  assert.equal(storeReads, 1)

  const missing = await fetch(base + `/ui/${'0'.repeat(64)}/app.js`, { signal: AbortSignal.timeout(5_000) })
  assert.equal(missing.status, 404)
  assert.equal(storeReads, 1, 'unknown asset paths must not acquire the store')
})

caseTest('Control packaged Node entry keeps esbuild out of top-level imports', {
  category: 'unit', reason: 'Packaged control-host has no node_modules; a top-level esbuild import would stop Control before createTeamsServer in the installed artifact.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-node-bundle-'))
  try {
    await buildNodeArtifact({ 'server/index': 'console/src/index.ts' }, root, 'test')
    const source = await readFile(join(root, 'server/index.js'), 'utf8')
    assert.doesNotMatch(source, /^import\s+.*from\s+["']esbuild["'];?$/m)
    assert.match(source, /await import\(["']esbuild["']\)/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Control production page mounts the migrated server view from the browser entry', {
  category: 'unit', reason: 'Spec 5.1/7.1.4: the legacy shell keeps session and navigation while the server page has one React renderer and no old markup.',
}, async () => {
  assert.match(adminHtml, /<link rel="stylesheet" href="\/ui\/__CONTROL_UI_REVISION__\/style\.css">/)
  assert.match(adminHtml, /<script type="module" src="\/ui\/__CONTROL_UI_REVISION__\/app\.js"><\/script>/)
  assert.match(adminHtml, /<div id="control-server-root"><\/div>/)
  assert.match(shellScript, /window\.__controlServerPage=/)
  assert.doesNotMatch(adminHtml, /id="server-components"/)
  assert.doesNotMatch(adminHtml, /id="server-version-summary"/)
  assert.doesNotMatch(adminHtml, /id="server-upgrade-all"/)
  assert.doesNotMatch(adminHtml, /id="server-batch"/)
  assert.doesNotMatch(adminHtml, /id="refresh-deployments"/)
  const built = await buildControlBrowserAssets()
  const javascript = built.files.get('app.js')!.toString()
  assert.match(javascript, /control-server-root/)
  assert.match(javascript, /__controlServerPage/)
  assert.match(javascript, /control-client-toolbar/)
  assert.match(javascript, /previousSha256/)
  assert.match(javascript, /rollback/)
  assert.doesNotMatch(shippedShell, /function nodeName\(/, 'a classic-script nodeName global shadows window.nodeName used by React DOM')
  for (const legacy of ['newestRelease', 'deploymentPhase', 'serverVersionSelect', 'renderServerComponents', 'deploymentSummary', 'renderServerBatch', 'loadDeploymentDetail', 'withdrawDeploymentTask']) {
    assert.doesNotMatch(shippedShell, new RegExp(`function ${legacy}\\(`), `migrated server helper still shipped: ${legacy}`)
  }
})

caseTest('Control production page mounts the migrated client view behind the legacy session shell', {
  category: 'unit', reason: 'D5: the shipped shell must provide one React client renderer and bridge its session/navigation without a second shell.',
}, async () => {
  assert.match(adminHtml, /<div id="control-clients-root"><\/div>/)
  const clientsSection = adminHtml.match(/<section id="page-clients"[\s\S]*?<\/section>/)?.[0] ?? ''
  assert.ok(clientsSection.indexOf('class="titlebar"') > -1 && clientsSection.indexOf('class="titlebar"') < clientsSection.indexOf('id="control-clients-root"'),
    'the clients page heading must precede its React root so keyboard focus lands at the top')
  for (const legacy of ['id="fleet-rows"', 'id="bulkbar"', 'id="select-visible"', 'function renderFleet(', 'function renderBulk(']) {
    assert.ok(!shippedShell.includes(legacy), `legacy client list still shipped: ${legacy}`)
  }
  assert.match(shellScript, /window\.__controlClientsPage=/)
  assert.match(shellScript, /setClientsPageActive\(/)
  assert.match(shellScript, /syncClientsUrl\(/)
  const built = await buildControlBrowserAssets()
  const javascript = built.files.get('app.js')!.toString()
  assert.match(javascript, /control-clients-root/)
  assert.match(javascript, /__controlClientsPage/)
  assert.match(javascript, /Control clients page host is missing/)
  assert.match(javascript, /login-error/, 'a missing host must surface the failure on the login form, not only in the console')
})

caseTest('Control production page mounts the migrated business view without legacy publication DOM', {
  category: 'unit', reason: 'E1: the release catalog page has one React renderer; the legacy scope table, withdrawal form and their scripts must be removed from the shell.',
}, async () => {
  assert.match(adminHtml, /<section id="page-business" class="console-page hidden"><div class="titlebar">[\s\S]*?<div id="control-business-root"><\/div>/)
  assert.match(shellScript, /window\.__controlBusinessPage=/)
  assert.match(shellScript, /setBusinessPageActive\(/)
  assert.match(adminHtml, /id="control-business-root"/)
  for (const moved of ['id="business-commits"', 'id="refresh-business-commits"', 'id="committed-component"',
    'function loadCommittedOperations(', 'function renderCommittedOperations(', '/api/agent/operations?source=committed']) {
    assert.ok(!shippedShell.includes(moved), `committed operations moved to the React business page: ${moved}`)
  }
  for (const legacy of ['id="plugin-kind-filter"', 'id="business-scopes"', 'id="release-withdrawal"', 'id="withdraw-form"',
    'function renderBusinessScopes(', 'function renderWithdrawal(', '/api/releases/withdraw']) {
    assert.ok(!shippedShell.includes(legacy), `legacy publication surface still shipped: ${legacy}`)
  }
  const built = await buildControlBrowserAssets()
  const javascript = built.files.get('app.js')!.toString()
  assert.match(javascript, /control-business-root/)
  assert.match(javascript, /__controlBusinessPage/)
  assert.match(javascript, /catalogRevision/)
  assert.match(javascript, /business-commits/)
  assert.match(javascript, /\/api\/agent\/operations/)
  assert.match(javascript, /Control business page host is missing/)
})

caseTest('Control production page mounts the migrated dependency view without legacy graph DOM or scripts', {
  category: 'unit', reason: 'E1 §3.4/§7: the dependency page has one React renderer; the legacy graph markup, its script and its refresh path must leave the shell.',
}, async () => {
  assert.match(adminHtml, /<section id="page-dependencies" class="console-page hidden">[\s\S]*?<div id="control-dependencies-root"><\/div>/)
  assert.match(shellScript, /window\.__controlDependenciesPage=/)
  assert.match(shellScript, /setDependenciesPageActive\(/)
  for (const legacy of ['id="dependency-svg"', 'id="dependency-source"', 'id="dependency-node-list"', 'id="dependency-note"',
    'id="dependency-clear"', 'id="dependency-fit"', 'function dependencyRender(', 'function dependencyVisibleGraph(',
    'dependencyGraphScript', 'refreshDependencyGraph', '/api/dependency-graph?view=sources']) {
    assert.ok(!shippedShell.includes(legacy), `legacy dependency surface still shipped: ${legacy}`)
  }
  const built = await buildControlBrowserAssets()
  const javascript = built.files.get('app.js')!.toString()
  const stylesheet = built.files.get('style.css')!.toString()
  assert.match(javascript, /control-dependencies-root/)
  assert.match(javascript, /__controlDependenciesPage/)
  assert.match(javascript, /Control dependencies page host is missing/)
  assert.match(stylesheet, /\.control-dependency-canvas\{/)
  assert.match(stylesheet, /\.control-dependency-node\.dimmed/)
})

caseTest('Control production page mounts the migrated version comparison view without the legacy page script', {
  category: 'unit', reason: 'E1 §3.4/§7: the version comparison page has one React renderer; the legacy markup, script, bindings and refresh path must leave the shell.',
}, async () => {
  assert.match(adminHtml, /<section id="page-versions" class="console-page hidden"[^>]*>[\s\S]*?<div id="control-versions-root"><\/div><\/section>/)
  assert.match(shellScript, /window\.__controlVersionsPage=/)
  assert.match(shellScript, /setVersionsPageActive\(/)
  for (const legacy of ['id="versions-branch-form"', 'id="versions-branch"', 'id="versions-content"', 'id="versions-collect"',
    'id="versions-collection"', 'id="versions-errors"', 'id="versions-times"', 'data-versions-side', 'data-versions-apply',
    'versionComparisonConsole', 'versionComparisonPage', '/api/version-comparison']) {
    assert.ok(!shippedShell.includes(legacy), `legacy version comparison surface still shipped: ${legacy}`)
  }
  const built = await buildControlBrowserAssets()
  const javascript = built.files.get('app.js')!.toString()
  const stylesheet = built.files.get('style.css')!.toString()
  assert.match(javascript, /control-versions-root/)
  assert.match(javascript, /__controlVersionsPage/)
  assert.match(javascript, /Control versions page host is missing/)
  assert.match(javascript, /\/api\/version-comparison/)
  assert.match(stylesheet, /\.control-versions-devices\{/)
  assert.match(stylesheet, /\.control-versions-tool\{/)
})

caseTest('Control shell assembles one React root per owner page and ships no legacy drawer or form fragments', {
  category: 'unit', reason: 'Checks the shipped standalone HTML assembly: each page section hosts exactly one React root, the removed drawer/tab/form markup and owner fragment modules are gone, and the inline shell script still compiles.',
}, () => {
  for (const page of ['clients', 'server', 'diagnostics', 'agents', 'business', 'dependencies', 'versions']) {
    const section = adminHtml.match(new RegExp(`<section id="page-${page}" class="console-page[^"]*"[^>]*>([\\s\\S]*?)</section>`))
    assert.ok(section, `missing page section: ${page}`)
    assert.match(section[1]!, new RegExp(`<div id="control-${page}-root"></div>`), `React root missing from its section: ${page}`)
    assert.equal(adminHtml.match(new RegExp(`id="control-${page}-root"`, 'g'))?.length, 1, `duplicate React root: ${page}`)
  }
  for (const legacy of ['id="drawer-backdrop"', 'class="drawer-backdrop"', 'tab-overview', 'tab-components', 'tab-release', 'tab-evidence', 'tab-traces', 'tab-operations',
    'deployment-preview', 'rollout-form', 'operation-form', 'trace-form', 'group-target-form', 'release-mode',
    'deploymentConsole', 'diagnosticConsole', 'operationsConsole']) {
    assert.ok(!shippedShell.includes(legacy), `legacy shell fragment still shipped: ${legacy}`)
  }
  const script = shellScript
  assert.doesNotThrow(() => new Script(script))
  assert.doesNotThrow(() => new Script(themeScript))
  assert.match(script, /Promise\.race\(\[globalThis\.__controlObservationReady/, 'a bundle that never loads must not hang the shell forever')
  assert.match(script, /,30000\)/, 'the wait for the browser entry is bounded at 30 seconds')
  assert.match(script, /页面脚本未加载完成，请刷新页面/)
  assert.doesNotMatch(adminHtml, /<script(?![^>]*\bsrc=)/, 'every shipped script must be an external content-addressed asset')
  assert.match(adminHtml, /<script src="\/ui\/__CONTROL_UI_REVISION__\/theme\.js"><\/script>/)
  assert.match(adminHtml, /<script src="\/ui\/__CONTROL_UI_REVISION__\/shell\.js"><\/script>/)
  assert.ok(adminHtml.indexOf('/shell.js') > adminHtml.indexOf('</main>'), 'the shell script must run after the page markup')
})

caseTest('control console keeps its visual tokens aligned with the client', { category: 'unit', reason: 'The standalone Control page must use the same visible design values without a cross-host import.' }, () => {
  const tokensIn = (block: string) => new Map([...block.matchAll(/(--ui-[a-z0-9-]+):([^;\n}]+)/g)].map(([, name, value]) => [name, value.trim()]))
  const blockOf = (source: string, selector: string) => source.match(new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\{([\\s\\S]*?)\\}'))?.[1] ?? ''
  for (const selector of [':root', ":root[data-theme='dark']"]) {
    const controlTokens = tokensIn(blockOf(controlConsoleCss, selector))
    const clientTokens = tokensIn(blockOf(designSystemCss, selector))
    assert.ok(controlTokens.size > 0, selector)
    for (const [name, value] of controlTokens) assert.equal(value, clientTokens.get(name), `${selector} ${name}`)
  }
  assert.match(adminHtml, /<style>[\s\S]*--ui-color-primary:#7855ae/)
})

caseTest('control console text and status tokens keep 4.5:1 contrast in both themes', {
  category: 'unit', reason: 'F2 §6.3/§8: body, secondary and status text must stay readable in both themes, including 12px tag labels.',
}, () => {
  const linear = (channel: number) => {
    const value = channel / 255
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  const parseColor = (color: string) => {
    if (color.startsWith('#')) {
      const hex = color.length === 4 ? `${color[1]}${color[1]}${color[2]}${color[2]}${color[3]}${color[3]}` : color.slice(1)
      const value = Number.parseInt(hex, 16)
      return [value >> 16 & 0xff, value >> 8 & 0xff, value & 0xff, 1] as const
    }
    const match = color.match(/rgba?\(([^)]+)\)/)
    if (!match) throw new Error(`unsupported color: ${color}`)
    const parts = match[1]!.split(/[ ,/]+/).filter(Boolean).map(Number)
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1] as const
  }
  const luminance = (color: string) => {
    const [red, green, blue, alpha] = parseColor(color)
    const channels = [red * alpha + 255 * (1 - alpha), green * alpha + 255 * (1 - alpha), blue * alpha + 255 * (1 - alpha)]
    return 0.2126 * linear(channels[0]!) + 0.7152 * linear(channels[1]!) + 0.0722 * linear(channels[2]!)
  }
  const contrast = (left: string, right: string) => {
    const values = [luminance(left), luminance(right)]
    return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05)
  }
  const tokensIn = (selector: string) => {
    const block = controlConsoleCss.match(new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\{([\\s\\S]*?)\\}'))?.[1] ?? ''
    return new Map([...block.matchAll(/(--ui-color-[a-z0-9-]+):(#(?:[0-9a-f]{6}|[0-9a-f]{3}))(?![0-9a-f])/g)].map(([, name, value]) => [name!, value!]))
  }
  const dimensions: Record<string, string> = {
    '--ui-radius': '9px',
    '--ui-font-size-body': '14px',
    '--ui-font-size-note': '13px',
    '--ui-control-height': '34px',
  }
  for (const selector of [':root', ":root[data-theme='dark']"]) {
    const tokens = tokensIn(selector)
    const backgrounds = [
      ['surface', tokens.get('--ui-color-surface')!],
      ['surface-sunken', tokens.get('--ui-color-surface-sunken')!],
      ['background', tokens.get('--ui-color-bg')!],
    ] as const
    for (const name of ['--ui-color-text', '--ui-color-text-secondary', '--ui-color-primary', '--ui-color-danger', '--ui-color-success', '--ui-color-warning']) {
      for (const [surface, value] of backgrounds) {
        assert.ok(contrast(tokens.get(name)!, value) >= 4.5, `${selector} ${name} on ${surface}`)
      }
    }
    assert.ok(contrast(tokens.get('--ui-color-muted')!, tokens.get('--ui-color-surface')!) >= 4.5, `${selector} muted text on surface`)
    const themeTokens = readControlThemeTokens(name => dimensions[name] ?? tokens.get(name) ?? '')
    const config = controlAntdTheme(selector === ':root' ? 'light' : 'dark', themeTokens)
    const resolved = antdTheme.getDesignToken(config)
    const buttonText = config.components?.Button?.primaryColor
    const dangerText = config.components?.Button?.dangerColor
    assert.ok(buttonText && contrast(buttonText, resolved.colorPrimary) >= 4.5, `${selector} solid-button text on primary`)
    assert.ok(dangerText && contrast(dangerText, resolved.colorError) >= 4.5, `${selector} danger-button text on danger`)
    assert.ok(contrast(resolved.colorPrimaryBorder, resolved.colorBgContainer) >= 3, `${selector} antd focus outline on its container`)
    assert.ok(contrast(resolved.colorTextPlaceholder, resolved.colorBgContainer) >= 4.5, `${selector} antd placeholder on its container`)
    assert.ok(contrast(resolved.colorWarning, resolved.colorBgContainer) >= 4.5, `${selector} antd warning text on its container`)
    assert.ok(contrast(resolved.colorSuccess, resolved.colorBgContainer) >= 4.5, `${selector} antd success text on its container`)
    assert.ok(contrast(resolved.colorError, resolved.colorBgContainer) >= 4.5, `${selector} antd error text on its container`)
    assert.ok(contrast(resolved.colorTextLightSolid, resolved.colorBgSpotlight) >= 4.5, `${selector} tooltip text on its surface`)
    for (const [name, background] of [
      ['success', resolved.colorSuccessBg], ['warning', resolved.colorWarningBg],
      ['error', resolved.colorErrorBg], ['info', resolved.colorInfoBg],
    ] as const) {
      assert.ok(contrast(resolved.colorText, background) >= 4.5, `${selector} status-tag text on ${name}`)
    }
  }
  assert.match(controlConsoleCss, /input::placeholder\{color:var\(--ui-color-muted\)\}/)
  assert.match(controlConsoleCss, /th\{[^}]*color:var\(--ui-color-text-secondary\)/)
  assert.match(controlAppCss, /\.control-dependency-list-meta\s*\{[^}]*color:\s*var\(--ui-color-text-secondary\)/)
  assert.match(controlAppCss, /\.control-dependency-node \.sub\s*\{[^}]*fill:\s*var\(--ui-color-text-secondary\)/)
  assert.match(controlAppCss, /\.control-dependency-node:focus rect\s*\{[^}]*stroke:\s*var\(--ui-color-text\)[^}]*transition:\s*none/)
  for (const color of ['success', 'error', 'warning', 'processing', 'orange']) {
    assert.match(controlAppCss, new RegExp(`:root:root \\.ant-tag\\.ant-tag-${color}[^{]*:not\\(\\.ant-tag-solid\\)[\\s\\S]*?color:\\s*var\\(--ui-color-text\\)`))
  }
})

caseTest('control console ships a persisted dark theme applied before first paint', { category: 'unit', reason: 'Dark mode must bootstrap before styles paint, persist across reloads and restyle the hard-coded console surfaces.' }, () => {
  const bootstrap = themeScript
  assert.doesNotThrow(() => new Script(bootstrap))
  assert.match(bootstrap, /localStorage\.getItem\('ui\.theme'\)/)
  assert.match(bootstrap, /stored==='dark'\|\|stored==='light'/)
  assert.match(bootstrap, /prefers-color-scheme: dark/)
  assert.match(bootstrap, /dataset\.theme=/)
  assert.ok(adminHtml.includes('/theme.js'), 'the page must reference the external theme bootstrap')
  assert.ok(adminHtml.indexOf('/theme.js') < adminHtml.indexOf('rel="stylesheet"'), 'theme bootstrap must run before styles paint')
  assert.match(adminHtml, /<form class="login-card" id="login-form" method="post">/, 'without script the form must not put credentials in the URL')
  assert.match(adminHtml, /id="theme-toggle"/)
  assert.match(shellScript, /localStorage\.setItem\('ui\.theme'/)
  assert.match(adminHtml, /<svg viewBox="64 64 896 896"/)
  assert.doesNotMatch(shippedShell, /🌙|☀️|☀|🌞/, 'theme toggle uses the client outline icons, not emoji')
  assert.match(shellScript, /\(dark\?moonIcon:sunIcon\)/, 'icon reflects the current theme like the client sidebar')
  assert.match(shellScript, /title=dark\?'切换到浅色模式':'切换到深色模式'/, 'hover tooltip names the switch action')
  assert.match(adminHtml, /id="theme-toggle"[^>]*title="切换到深色模式"/, 'the server-rendered toggle starts with the light-mode tooltip')
  assert.match(controlConsoleCss, /:root\[data-theme='dark'\]\{[^}]*color-scheme:dark[^}]*--ui-color-bg:#131218/)
})

const browserFunction = (name: string) => shellScript.match(new RegExp('^(?:async )?function ' + name + '\\([\\s\\S]*?(?=^(?:async )?function |^let |^const |^\\$)', 'm'))?.[0] ?? (() => { throw new Error('missing browser function: ' + name) })()

caseTest('environment identity comes from Control and ignores a superseded response', { category: 'unit', reason: 'The shell must not present a fixed environment or let an old response overwrite a newer result.' }, async () => {
  let resolveOld!: (value: unknown) => void
  const old = new Promise(resolve => { resolveOld = resolve })
  let reads = 0
  const status: { textContent?: string } = {}
  const scope = { state: { session: {} }, $: () => status, api: () => ++reads === 1 ? old : Promise.resolve({ purpose: 'prod', channel: 'prod' }) }
  const load = runInNewContext('let instanceRequest=0;'+browserFunction('loadInstance')+';loadInstance', scope) as () => Promise<void>
  const first = load()
  await load()
  resolveOld({ purpose: 'main', channel: 'test' })
  await first
  assert.equal(status.textContent, '环境：PROD · prod')
})

caseTest('Control shell moves focus to the new heading only for page-driven view changes', {
  category: 'unit', reason: 'F3 §6.3: a row action that navigates away must not drop focus to body, while sidebar activation keeps focus on the menu entry.',
}, () => {
  interface FakeSection { id: string; hidden: boolean; heading: { focused: boolean; focus(): void }; contains(element: unknown): boolean; classList: { toggle(name: string, hidden: boolean): void } }
  const heading = () => ({ focused: false, focus() { this.focused = true } })
  const businessHeading = heading(), serverHeading = heading(), clientsHeading = heading()
  const businessControl = { id: 'business-row-action' }, serverControl = { id: 'server-control' }
  const section = (id: string, pageHeading: ReturnType<typeof heading>, contains: (element: unknown) => boolean): FakeSection => {
    const value: FakeSection = { id, hidden: id !== 'page-business', heading: pageHeading, contains, classList: { toggle() {} } }
    value.classList = { toggle: (_name: string, hidden: boolean) => { value.hidden = hidden } }
    return value
  }
  const sections = [
    section('page-business', businessHeading, element => element === businessControl),
    section('page-server', serverHeading, element => element === serverControl),
    section('page-clients', clientsHeading, () => false),
  ]
  const buttons = ['business', 'server', 'clients'].map(page => ({
    dataset: { page }, classList: { toggle() {} }, setAttribute() {}, removeAttribute() {},
  }))
  const visible = () => sections.find(item => !item.hidden)
  const document = {
    activeElement: businessControl,
    querySelector: (selector: string) => selector === '.console-page:not(.hidden)' ? visible() ?? null
      : selector === '.console-page:not(.hidden) h1' ? visible()?.heading ?? null : null,
    querySelectorAll: (selector: string) => selector === '.console-page' ? sections : selector === '[data-page]' ? buttons : [],
  }
  const scope = {
    document, state: { pageView: 'business', session: {}, selected: new Set<string>() }, notifyReadPages() {},
    setServerPageActive() {}, setClientsPageActive() {}, setBusinessPageActive() {},
    setDependenciesPageActive() {}, setVersionsPageActive() {}, syncUrl() {},
  }
  const showPage = runInNewContext(`${browserFunction('showPage')};showPage`, scope) as (page: string, reload?: boolean) => void
  showPage('server', false)
  assert.equal(serverHeading.focused, true, 'page-driven navigation moves focus to the new heading')
  assert.equal(businessHeading.focused, false, 'the outgoing heading never keeps focus')
  serverHeading.focused = false
  document.activeElement = serverControl
  showPage('server', false)
  assert.equal(serverHeading.focused, false, 'same-page activation does not move focus')
  document.activeElement = { id: 'sidebar-entry' }
  showPage('clients', false)
  assert.equal(clientsHeading.focused, false, 'sidebar activation leaves focus on the menu entry')
})

caseTest('committed business results remain authoritative when evidence is absent and failed reads clear stale content', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const base: CommittedOperationsDetail = {
    componentId: 'team-groups-server',
    commits: { total: 1, records: [{ id: 'receipt', operationId: 'operation', groupId: 'deleted-group', actorId: 'actor', action: 'delete', version: '1.0.0', committedAt: '2026-01-01T00:00:00.000Z' }] },
    evidence: { available: true, records: [], total: 0, missing: true, truncated: false },
    observationStorage: { queued: 4, dropped: 9, saveFailures: 2, restoreFailures: 0, evidenceGap: true },
    observedAt: '2026-01-01T00:00:00.000Z',
  }
  const view = commitsView(base)
  const commit = view.commits[0]!
  assert.equal(commit.actionLabel, '删除群组')
  assert.equal(commit.targetLabel, '影响群组')
  assert.equal(commit.target, 'deleted-group')
  assert.match(commit.evidenceNote, /执行过程证据不足/)
  assert.match(commit.evidenceNote, /不要仅因缺少 Trace 重复执行/)
  assert.match(view.notices.map(notice => notice.text).join('\n'), /丢弃 9/)
  const unavailable = commitsView({ ...base, evidence: { available: false, reason: 'storage-unavailable', records: [] } })
  assert.equal(unavailable.notices[0]?.key, 'evidence-unavailable')
  assert.match(unavailable.notices[0]?.text ?? '', /观测存储不可用/)
  assert.match(unavailable.commits[0]!.evidenceNote, /执行过程证据不足/, 'the business receipt stays authoritative')
  const related = commitsView({
    ...base,
    evidence: { available: true, total: 2, missing: false, truncated: true, records: [
      { traceId: 'trace-unrelated', name: 'unrelated', status: 'ok', componentId: 'groups', version: '1.0.0', endedAt: base.observedAt, operationId: 'other' },
      { traceId: 'trace', name: 'operation.failed', status: 'error', componentId: 'groups', version: '1.0.0', endedAt: base.observedAt, operationId: 'operation', error: { message: '<script>unsafe</script>' } },
    ] },
  })
  assert.deepEqual(related.commits[0]!.evidence.map(entry => entry.traceId), ['trace'], 'only evidence for the same operation belongs to the receipt')
  assert.equal(related.commits[0]!.evidence[0]?.error, '<script>unsafe</script>', 'the model keeps raw text; the React shell escapes it')
  assert.match(related.commits[0]!.evidenceNote, /观测记录不改变已提交结果/)
  assert.match(related.commits[0]!.evidenceNote, /窗口已截断/)
  assert.match(commitsView({ ...base, commits: null }).missingHistory ?? '', /未记录提交历史/)
  const account = commitsView({
    ...base, componentId: 'account-access-server',
    commits: { total: 1, records: [{ id: 'receipt-2', operationId: 'operation-2', actorId: 'actor', targetUserId: 'user', action: 'logout', version: '1.0.0', committedAt: base.observedAt }] },
  })
  assert.equal(account.commits[0]!.actionLabel, '撤销会话')
  assert.equal(account.commits[0]!.targetLabel, '影响账号')
  assert.equal(account.commits[0]!.target, 'user')
  assert.match(commitsFailureText('Service unavailable'), /Service unavailable.*当前结果未知/)
  const loaded = commitsReducer(initialCommitsState, { type: 'loaded', detail: base })
  assert.equal(loaded.status, 'ready')
  assert.equal(commitsReducer(loaded, { type: 'read' }).detail, undefined, 'a new read must not show the previous receipt')
  assert.equal(commitsReducer(loaded, { type: 'failed', error: 'Service unavailable' }).detail, undefined, 'a failed read must clear the previous receipt')
  assert.equal(commitsReducer(loaded, { type: 'switch' }).status, 'idle')
  const panel = await readFile(new URL('../../../src/ui/pages/business/commits.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(panel, /dangerouslySetInnerHTML/, 'business text is rendered as text, never as markup')
})

caseTest('committed operations adapter reads the frozen route shape while observation storage has no time yet', { category: 'unit', reason: 'console/src/routes/overview.ts sends null lastReceivedAt/lastSavedAt until the observation store records its first write; a nullable field must not turn a readable receipt into a failed read.' }, async () => {
  const payload = {
    componentId: 'team-groups-server',
    commits: { total: 1, records: [{ id: 'receipt', operationId: 'operation', actorId: 'actor', action: 'delete', version: '1.0.0', committedAt: '2026-01-01T00:00:00.000Z' }] },
    evidence: { available: false, reason: 'storage-unavailable', records: [] },
    observationStorage: {
      startedAt: '2026-01-01T00:00:00.000Z', lastReceivedAt: null, lastSavedAt: null,
      restoreFailures: 1, saveFailures: 0, evidenceGap: true, queued: 2, dropped: 0, duplicates: 0, stored: 1,
    },
    observedAt: '2026-01-01T00:00:00.000Z',
  }
  const reads: string[] = []
  const request = async <T>(path: string) => { reads.push(path); return payload as T }
  const detail = await createCommittedOperationsApi({ request }).read('team-groups-server')
  assert.deepEqual(reads, ['/api/agent/operations?source=committed&componentId=team-groups-server'])
  assert.equal(detail.commits?.total, 1, 'the receipt stays readable while observation storage has no time')
  assert.equal(detail.observationStorage.lastSavedAt, null)
  const written = { ...payload, observationStorage: { ...payload.observationStorage, lastReceivedAt: '2026-01-01T00:00:00.000Z', lastSavedAt: '2026-01-01T00:00:00.000Z' } }
  assert.equal((await createCommittedOperationsApi({ request: async <T>() => written as T }).read('team-groups-server')).observationStorage.lastSavedAt, '2026-01-01T00:00:00.000Z')
  for (const lastSavedAt of [0, true, {}]) {
    const malformed = { ...payload, observationStorage: { ...payload.observationStorage, lastSavedAt } }
    await assert.rejects(createCommittedOperationsApi({ request: async <T>() => malformed as T }).read('team-groups-server'), /invalid committed operations/)
  }
})

caseTest('console shares one in-flight session refresh across concurrent expired requests', { category: 'unit', reason: 'Exercises the actual console api refresh path under a concurrent 401 race; a refresh storm must not invalidate the session that just succeeded.' }, async () => {
  const declaration = shellScript.match(/^let sessionRefreshing.*$/m)![0]
  const apiFn = shellScript.match(/^async function api\(.*$/m)![0]
  let refreshCalls = 0
  let loggedOut = 0
  let saved: unknown
  let releaseRefresh!: () => void
  const gate = new Promise<void>(resolve => { releaseRefresh = resolve })
  const state: { session: { accessToken: string; refreshToken: string; userId?: string } | null } = { session: { accessToken: 'expired', refreshToken: 'refresh-token' } }
  const fetchMock = async (path: string) => {
    if (path === '/api/auth/refresh') { refreshCalls++; await gate; return { ok: true, json: async () => ({ accessToken: 'fresh', refreshToken: 'refresh-2', userId: 'admin' }) } }
    const fresh = state.session?.accessToken === 'fresh'
    return { status: fresh ? 200 : 401, ok: fresh, json: async () => fresh ? { items: ['release'] } : { error: 'unauthorized' } }
  }
  const scope = { state, fetch: fetchMock, __controlObservation: { tracedFetch: (_name: string, input: RequestInfo | URL) => fetchMock(String(input)) }, saveSession: (value: unknown) => { saved = value; state.session = value as typeof state.session }, logout: () => { loggedOut++ } }
  const pending = runInNewContext(`${declaration};${apiFn};Promise.all([api('/api/releases'),api('/api/releases'),api('/api/releases')])`, scope) as Promise<Array<{ items: string[] }>>
  await new Promise(resolve => setTimeout(resolve, 20))
  releaseRefresh()
  const results = await pending
  assert.equal(refreshCalls, 1)
  assert.deepEqual((saved as { accessToken: string }).accessToken, 'fresh')
  assert.ok(results.every(result => result.items?.[0] === 'release'))
  assert.equal(loggedOut, 0)
})

caseTest('console clears a rejected shared refresh so the next call retries instead of wedging', { category: 'unit', reason: 'Exercises the actual console api refresh path when the archive of sessions rejects; failure must surface to every waiter and never be cached.' }, async () => {
  const declaration = shellScript.match(/^let sessionRefreshing.*$/m)![0]
  const apiFn = shellScript.match(/^async function api\(.*$/m)![0]
  let refreshCalls = 0
  let loggedOut = 0
  let releaseRefresh!: () => void
  const gate = new Promise<void>(resolve => { releaseRefresh = resolve })
  const state: { session: { accessToken: string; refreshToken: string } | null } = { session: { accessToken: 'expired', refreshToken: 'refresh-token' } }
  const fetchMock = async (path: string) => {
    if (path === '/api/auth/refresh') { refreshCalls++; await gate; return { ok: false, json: async () => ({ error: 'invalid refresh token' }) } }
    return { status: 401, ok: false, json: async () => ({ error: 'unauthorized' }) }
  }
  const scope = { state, fetch: fetchMock, __controlObservation: { tracedFetch: (_name: string, input: RequestInfo | URL) => fetchMock(String(input)) }, saveSession: (value: unknown) => { state.session = value as typeof state.session }, logout: () => { loggedOut++ } }
  const pending = runInNewContext(`${declaration};${apiFn};Promise.allSettled([api('/api/releases'),api('/api/releases'),api('/api/releases')])`, scope) as Promise<PromiseSettledResult<unknown>[]>
  await new Promise(resolve => setTimeout(resolve, 20))
  releaseRefresh()
  const results = await pending
  assert.equal(refreshCalls, 1)
  assert.ok(results.every(result => result.status === 'rejected' && /登录已过期/.test((result as PromiseRejectedResult).reason.message)))
  assert.equal(loggedOut, 3)
  await assert.rejects(runInNewContext(`api('/api/releases')`, scope) as Promise<unknown>, /登录已过期/)
  assert.equal(refreshCalls, 2)
})

caseTest('a late refresh cannot restore a logged-out session or clear a newer refresh', { category: 'unit', reason: 'The session owner changes while old and new refresh requests are in flight.' }, async () => {
  const declaration = shellScript.match(/^let sessionRefreshing.*$/m)![0]
  const apiFn = shellScript.match(/^async function api\(.*$/m)![0]
  let resolveOld!: (value: unknown) => void, resolveNew!: (value: unknown) => void, refreshCalls = 0, logouts = 0
  const oldRefresh = new Promise(resolve => { resolveOld = resolve }), newRefresh = new Promise(resolve => { resolveNew = resolve })
  const state: { session: { accessToken: string; refreshToken: string } | null } = { session: { accessToken: 'old-expired', refreshToken: 'old-refresh' } }
  const fetchMock = async (path: string, options: { headers: Record<string, string>; body?: string }) => {
    if (path === '/api/auth/refresh') { refreshCalls++; return JSON.parse(options.body!).refreshToken === 'old-refresh' ? oldRefresh : newRefresh }
    const fresh = options.headers.authorization === 'Bearer new-fresh'
    return { status: fresh ? 200 : 401, ok: fresh, json: async () => fresh ? { value: 'current' } : { error: 'unauthorized' } }
  }
  const scope = { state, fetch: fetchMock, __controlObservation: { tracedFetch: (_name: string, input: RequestInfo | URL, init?: RequestInit) => fetchMock(String(input), init as { headers: Record<string, string>; body?: string }) }, saveSession: (value: unknown) => { state.session = value as typeof state.session }, logout: () => { logouts++ } }
  const old = runInNewContext(`${declaration};${apiFn};api('/api/nodes')`, scope) as Promise<unknown>
  await new Promise(resolve => setImmediate(resolve))
  runInNewContext('sessionEpoch++;sessionRefreshing=null', scope)
  state.session = { accessToken: 'new-expired', refreshToken: 'new-refresh' }
  const current = runInNewContext("api('/api/nodes')", scope) as Promise<unknown>
  await new Promise(resolve => setImmediate(resolve))
  resolveOld({ ok: true, json: async () => ({ accessToken: 'old-fresh', refreshToken: 'old-2' }) })
  await assert.rejects(old, /会话已更改/)
  assert.equal(state.session?.accessToken, 'new-expired')
  const joined = runInNewContext("api('/api/nodes')", scope) as Promise<unknown>
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(refreshCalls, 2)
  resolveNew({ ok: true, json: async () => ({ accessToken: 'new-fresh', refreshToken: 'new-2' }) })
  assert.deepEqual(JSON.parse(JSON.stringify(await Promise.all([current, joined]))), [{ value: 'current' }, { value: 'current' }])
  assert.equal(logouts, 0)
})

caseTest('preview reasons cite actual old and target dependency declarations', { category: 'unit', reason: 'Explains reverse compatibility and provider upgrades from captured manifests, not guessed labels.' }, () => {
  const oldService = { componentId: 'service', version: '1.0.0', dependencies: [] }
  const newService = { ...oldService, version: '2.0.0' }
  const oldClient = { componentId: 'client', version: '1.0.0', dependencies: [{ host: 'service', componentId: 'service', range: '>=1.0.0 <2.0.0-0' }] }
  const newClient = { ...oldClient, version: '2.0.0', dependencies: [{ host: 'service', componentId: 'service', range: '>=2.0.0 <3.0.0-0' }] }
  const installation = (version: string) => ({ version })
  const baselines = [
    { nodeId: 'server', role: 'server', components: [{ release: oldService, installation: installation('1.0.0') }] },
    { nodeId: 'device', role: 'client', components: [{ release: oldClient, installation: installation('1.0.0') }] },
  ]
  const hosts = [
    { nodeId: 'server', role: 'server', components: [{ release: newService, baseline: installation('1.0.0'), change: true }] },
    { nodeId: 'device', role: 'client', components: [{ release: newClient, baseline: installation('1.0.0'), enabled: true, change: true }] },
  ]
  const reasons = previewChangeReasons({ hosts } as any, baselines as any)
  assert.match(reasons.find(reason => reason.componentId === 'client')?.description ?? '', /旧版本声明不接受 service@2.0.0/)
  assert.match(reasons.find(reason => reason.componentId === 'service')?.description ?? '', /目标版本声明接受 service >=2.0.0 <3.0.0-0/)
})

const shellPages = ['clients', 'server', 'diagnostics', 'agents', 'business', 'dependencies', 'versions'] as const
type ShellPage = typeof shellPages[number]
type ShellHost = { active: boolean; location?: () => unknown }
type ShellServerLocation = { tab: string; componentId?: string; targetVersion?: string; deploymentId?: string; traceId?: string }
type ShellServerHost = {
  active: boolean
  location: ShellServerLocation
  target?: unknown
  navigate(patch: Partial<ShellServerLocation>, mode?: 'push' | 'replace'): ShellServerLocation
  subscribe(listener: () => void): () => void
}
type ShellBusinessHost = ShellHost & { showView(view: ShellPage, target?: { componentId: string; version: string }): void }

const shellElement = (id: string, attributes: Record<string, string> = {}) => {
  const classes = new Set((attributes.class ?? '').split(' ').filter(Boolean))
  const stored = new Map(Object.entries(attributes))
  return {
    id, dataset: (attributes['data-page'] ? { page: attributes['data-page'] } : {}) as Record<string, string>,
    textContent: '', innerHTML: '', title: '', disabled: false,
    onclick: null as (() => unknown) | null, onsubmit: null as ((event: unknown) => unknown) | null,
    classList: {
      add: (name: string) => { classes.add(name) }, remove: (name: string) => { classes.delete(name) }, contains: (name: string) => classes.has(name),
      toggle: (name: string, force?: boolean) => { const on = force ?? !classes.has(name); if (on) classes.add(name); else classes.delete(name); return on },
    },
    setAttribute: (name: string, value: string) => { stored.set(name, value) },
    removeAttribute: (name: string) => { stored.delete(name) },
    getAttribute: (name: string) => stored.get(name) ?? null,
    hidden: () => classes.has('hidden'),
  }
}

const bootShell = (search: string) => {
  const elements = new Map<string, ReturnType<typeof shellElement>>()
  for (const id of ['toast', 'instance-status', 'login', 'app', 'theme-toggle', 'login-form', 'login-error', 'logout', 'refresh']) elements.set('#' + id, shellElement(id))
  const sections = shellPages.map(page => shellElement('page-' + page, { class: page === 'clients' ? 'console-page' : 'console-page hidden' }))
  const buttons = shellPages.map(page => shellElement('', { 'data-page': page, ...(page === 'clients' ? { class: 'active' } : {}) }))
  for (const section of sections) elements.set('#' + section.id, section)
  const location = { pathname: '/', search, reloads: 0, reload() { this.reloads++ } }
  const writes: Array<{ mode: 'push' | 'replace'; url: string }> = []
  const write = (mode: 'push' | 'replace') => (_state: unknown, _title: string, url: string) => {
    writes.push({ mode, url })
    const [pathname, query] = url.split('?')
    location.pathname = pathname!
    location.search = query ? '?' + query : ''
  }
  const requests: string[] = []
  const listeners = new Map<string, Array<() => void>>()
  const sandbox: Record<string, unknown> = {
    document: {
      querySelector: (selector: string) => elements.get(selector) ?? null,
      querySelectorAll: (selector: string) => selector === '.console-page' ? sections : selector === '[data-page]' ? buttons : [],
      documentElement: { dataset: { theme: 'light' }, classList: { add() {}, remove() {} } },
    },
    location, history: { pushState: write('push'), replaceState: write('replace') },
    sessionStorage: { getItem: () => JSON.stringify({ accessToken: 'token', refreshToken: 'refresh', userId: 'admin' }), setItem() {}, removeItem() {} },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: () => 0, clearTimeout() {}, URLSearchParams,
    __controlObservation: { tracedFetch: async (_name: string, input: string) => { requests.push(input); return { ok: true, status: 200, json: async () => ({ purpose: 'main', channel: 'test' }) } } },
    addEventListener: (type: string, listener: () => void) => { listeners.set(type, [...(listeners.get(type) ?? []), listener]) },
  }
  sandbox.window = sandbox
  runInNewContext(shellScript, sandbox)
  const settle = () => new Promise(resolve => setImmediate(resolve))
  return {
    writes, requests, location,
    page: (name: ShellPage) => elements.get('#page-' + name)!,
    button: (name: ShellPage) => buttons.find(button => button.dataset.page === name)!,
    element: (id: string) => elements.get('#' + id)!,
    host: (name: 'Clients' | 'Server' | 'Diagnostics' | 'Agents' | 'Business' | 'Dependencies' | 'Versions') => sandbox[`__control${name}Page`] as ShellHost,
    serverHost: () => sandbox.__controlServerPage as ShellServerHost,
    businessHost: () => sandbox.__controlBusinessPage as ShellBusinessHost,
    serverLocation: () => JSON.parse(JSON.stringify((sandbox.__controlServerPage as ShellServerHost).location)) as ShellServerLocation,
    clientsLocation: () => JSON.parse(JSON.stringify((sandbox.__controlClientsPage as Required<ShellHost>).location())) as unknown,
    selected: () => JSON.parse(runInNewContext('JSON.stringify([...state.selected].sort())', sandbox) as string) as string[],
    visible: () => shellPages.filter(page => !elements.get('#page-' + page)!.hidden()),
    async ready() { (sandbox.__resolveControlObservation as () => void)(); await settle() },
    async popstate() { for (const listener of listeners.get('popstate') ?? []) listener(); await settle() },
  }
}

caseTest('Control shell routes a node deep link into the clients workspace regardless of the requested view', {
  category: 'unit', reason: 'A node parameter identifies a client workspace; the shell must open the React clients page and normalize the URL to node/tab without a competing view key.',
}, async () => {
  const shell = bootShell('?view=server&node=node-1&tab=traces')
  await shell.ready()
  assert.deepEqual(shell.clientsLocation(), { view: 'clients', workspace: { node: 'node-1', nodes: [], tab: 'traces' } })
  assert.deepEqual(shell.visible(), ['clients'])
  assert.equal(shell.page('server').hidden(), true)
  assert.equal(shell.host('Clients').active, true)
  assert.equal(shell.host('Server').active, false)
  assert.equal(shell.button('clients').classList.contains('active'), true)
  assert.equal(shell.button('clients').getAttribute('aria-current'), 'page')
  assert.equal(shell.button('server').getAttribute('aria-current'), null)
  assert.deepEqual(shell.writes, [{ mode: 'replace', url: '/?node=node-1&tab=traces' }])
  assert.equal(shell.location.search, '?node=node-1&tab=traces')
})

caseTest('Control shell routes a group deep link into the clients workspace and drops the stale view key', {
  category: 'unit', reason: 'A group parameter identifies a client workspace; a business view in the same URL must not win or survive the normalization.',
}, async () => {
  const shell = bootShell('?view=business&group=group-1')
  await shell.ready()
  assert.deepEqual(shell.clientsLocation(), { view: 'clients', workspace: { group: 'group-1', nodes: [] } })
  assert.deepEqual(shell.visible(), ['clients'])
  assert.equal(shell.host('Business').active, false)
  assert.equal(shell.host('Clients').active, true)
  assert.deepEqual(shell.writes, [{ mode: 'replace', url: '/?group=group-1' }])
})

caseTest('Control shell keeps a non-client view with a nodes selection and leaves the clients host without a workspace', {
  category: 'unit', reason: 'A plain nodes selection is shareable state for every page; it must not pull the user into the clients page or rewrite the URL.',
}, async () => {
  const shell = bootShell('?view=server&nodes=b,a')
  await shell.ready()
  assert.equal(shell.host('Server').active, true)
  assert.equal(shell.host('Clients').active, false)
  assert.deepEqual(shell.visible(), ['server'])
  assert.deepEqual(shell.clientsLocation(), { view: 'clients' })
  assert.deepEqual(shell.selected(), ['a', 'b'])
  assert.deepEqual(shell.writes, [])
  assert.equal(shell.location.search, '?view=server&nodes=b,a')
})

caseTest('Control shell ignores a tab on non-client views and does not rewrite their URL', {
  category: 'unit', reason: 'Tabs belong to the clients workspace; a stray tab on the versions page must neither open a workspace nor trigger a URL write.',
}, async () => {
  const shell = bootShell('?view=versions&tab=traces')
  await shell.ready()
  assert.equal(shell.host('Versions').active, true)
  assert.deepEqual(shell.visible(), ['versions'])
  assert.deepEqual(shell.clientsLocation(), { view: 'clients' })
  assert.deepEqual(shell.writes, [])
  assert.equal(shell.location.search, '?view=versions&tab=traces')
})

caseTest('Control shell activates exactly one React owner host per deep-linked view and issues no page reads itself', {
  category: 'unit', reason: 'The React pages own their catalog, dependency, version and server reads; the shell only reads the environment and flips host activity.',
}, async () => {
  const hosts = ['Clients', 'Server', 'Diagnostics', 'Agents', 'Business', 'Dependencies', 'Versions'] as const
  for (const [index, view] of shellPages.entries()) {
    const shell = bootShell(`?view=${view}`)
    await shell.ready()
    assert.deepEqual(hosts.map(host => shell.host(host).active), hosts.map((_, position) => position === index), view)
    assert.deepEqual(shell.visible(), [view])
    assert.deepEqual(shell.requests, ['/api/instance'], `${view}: the shell must not read page data`)
    assert.deepEqual(shell.writes, [], `${view}: a canonical view URL is not rewritten`)
  }
})

caseTest('Control shell sidebar writes view and selection to history and popstate restores the previous page', {
  category: 'unit', reason: 'Page switches are user navigation: they push one history entry carrying the shared selection, and the browser back button must restore the page from that entry.',
}, async () => {
  const shell = bootShell('?nodes=b,a')
  await shell.ready()
  assert.deepEqual(shell.clientsLocation(), { view: 'clients', workspace: { nodes: ['a', 'b'] } })
  assert.deepEqual(shell.writes, [])
  shell.button('server').onclick!()
  assert.deepEqual(shell.writes, [{ mode: 'push', url: '/?view=server&nodes=a%2Cb' }])
  assert.deepEqual(shell.visible(), ['server'])
  assert.equal(shell.host('Server').active, true)
  assert.equal(shell.host('Clients').active, false)
  assert.equal(shell.button('server').getAttribute('aria-current'), 'page')
  shell.button('clients').onclick!()
  assert.deepEqual(shell.writes.at(-1), { mode: 'push', url: '/?nodes=a%2Cb' })
  assert.deepEqual(shell.clientsLocation(), { view: 'clients', workspace: { nodes: ['a', 'b'] } })
  assert.equal(shell.host('Clients').active, true)
  shell.location.search = '?view=server&nodes=a%2Cb'
  await shell.popstate()
  assert.deepEqual(shell.visible(), ['server'])
  assert.deepEqual(shell.selected(), ['a', 'b'])
  assert.equal(shell.writes.length, 2, 'restoring a canonical history entry does not write again')

  const empty = bootShell('')
  await empty.ready()
  empty.button('business').onclick!()
  assert.deepEqual(empty.writes, [{ mode: 'push', url: '/?view=business' }])
  empty.button('clients').onclick!()
  assert.deepEqual(empty.writes.at(-1), { mode: 'push', url: '/' })
  assert.deepEqual(empty.clientsLocation(), { view: 'clients' })
})

caseTest('Control shell server location survives same-view navigation without duplicate history', {
  category: 'unit', reason: 'The production host owns one immutable server location; navigation, same-page activation and popstate must publish it without pushing semantic no-ops.',
}, async () => {
  const shell = bootShell('?view=server&tab=components&componentId=service-a&targetVersion=1.2.3')
  await shell.ready()
  const host = shell.serverHost()
  assert.deepEqual(shell.serverLocation(), { tab: 'components', componentId: 'service-a', targetVersion: '1.2.3' })
  assert.equal(Object.isFrozen(host.location), true)
  assert.deepEqual(shell.writes, [])

  const initial = host.location
  host.navigate({ tab: 'components', componentId: 'service-a', targetVersion: '1.2.3' })
  assert.strictEqual(host.location, initial, 'a semantic no-op keeps the stable snapshot')
  assert.deepEqual(shell.writes, [])

  let notifications = 0
  host.subscribe(() => { notifications++ })
  const traceId = 'a'.repeat(32)
  host.navigate({ tab: 'traces', traceId })
  assert.deepEqual(shell.serverLocation(), { tab: 'traces', traceId })
  assert.equal(host.location.componentId, undefined, 'changing tabs clears component context')
  assert.equal(host.location.targetVersion, undefined, 'changing tabs clears the target version')
  assert.deepEqual(shell.writes, [{ mode: 'push', url: `/?view=server&tab=traces&traceId=${traceId}` }])
  assert.equal(notifications, 1)

  const traces = host.location
  host.navigate({ tab: 'traces', traceId })
  assert.strictEqual(host.location, traces)
  assert.equal(shell.writes.length, 1, 'a repeated server navigation adds no history entry')

  shell.button('server').onclick!()
  assert.equal(notifications, 2, 'showPage notifies even when the page is unchanged')
  assert.equal(shell.writes.length, 1)

  shell.location.search = '?view=server&tab=logs'
  await shell.popstate()
  assert.deepEqual(shell.serverLocation(), { tab: 'logs' })
  assert.equal(notifications, 3, 'popstate notifies when the active view stays server')
  assert.equal(shell.writes.length, 1, 'a valid popstate does not rewrite history')

  shell.location.search = '?view=server&tab=deployment&deploymentId=bad&q=not-restorable'
  await shell.popstate()
  assert.deepEqual(shell.serverLocation(), { tab: 'deployment' })
  assert.equal(notifications, 4, 'an invalid same-view popstate still notifies')
  assert.deepEqual(shell.writes.at(-1), { mode: 'replace', url: '/?view=server&tab=deployment' })
  assert.equal(shell.location.search, '?view=server&tab=deployment')
})

caseTest('Control shell replaces invalid and non-canonical server deep links during initial sync', {
  category: 'unit', reason: 'Only whitelisted restorable server state belongs in the URL; the default overview tab is represented by its omission.',
}, async () => {
  const shell = bootShell('?view=server&tab=components&targetVersion=1.2.3&q=not-restorable')
  await shell.ready()
  assert.deepEqual(shell.serverLocation(), { tab: 'components' })
  assert.deepEqual(shell.writes, [{ mode: 'replace', url: '/?view=server&tab=components' }])

  let notifications = 0
  shell.serverHost().subscribe(() => { notifications++ })
  shell.location.search = '?view=server&tab=overview'
  await shell.popstate()
  assert.deepEqual(shell.serverLocation(), { tab: 'overview' })
  assert.equal(notifications, 1)
  assert.deepEqual(shell.writes.at(-1), { mode: 'replace', url: '/?view=server' })

  const deploymentId = 'd'.repeat(64)
  shell.serverHost().navigate({ tab: 'deployment', deploymentId })
  assert.deepEqual(shell.serverLocation(), { tab: 'deployment', deploymentId })
  assert.deepEqual(shell.writes.at(-1), { mode: 'push', url: `/?view=server&tab=deployment&deploymentId=${deploymentId}` })
})

caseTest('Control shell business targets write the server location and other views clear it', {
  category: 'unit', reason: 'Catalog navigation must have one business-target source of truth, with no separate legacy target that can disagree with the URL snapshot.',
}, async () => {
  const shell = bootShell('?view=business')
  await shell.ready()
  shell.businessHost().showView('server', { componentId: 'service-a', version: '2.0.0' })
  assert.deepEqual(shell.visible(), ['server'])
  assert.deepEqual(shell.serverLocation(), { tab: 'components', componentId: 'service-a', targetVersion: '2.0.0' })
  assert.equal('target' in shell.serverHost(), false, 'the legacy target field is removed')
  assert.deepEqual(shell.writes, [{ mode: 'push', url: '/?view=server&tab=components&componentId=service-a&targetVersion=2.0.0' }])

  shell.businessHost().showView('versions')
  assert.deepEqual(shell.serverLocation(), { tab: 'overview' })
  assert.deepEqual(shell.writes.at(-1), { mode: 'push', url: '/?view=versions' })
})

caseTest('Control shell refresh reloads the document on every page', {
  category: 'unit', reason: 'The shell no longer owns page data; refresh is a full document reload rather than a legacy per-page read.',
}, async () => {
  for (const view of ['clients', 'server', 'versions'] as const) {
    const shell = bootShell(`?view=${view}`)
    await shell.ready()
    shell.element('refresh').onclick!()
    assert.equal(shell.location.reloads, 1, view)
    assert.deepEqual(shell.requests, ['/api/instance'], `${view}: refresh does not issue shell reads`)
  }
})

caseTest('authenticated login opens the console when initial page data fails', {
  category: 'unit', reason: 'Auxiliary reads must not turn a successful authentication into an inaccessible console.',
}, async () => {
  const elements: Record<string, any> = { '#login-form': {}, '#login-error': {} }
  const button = { disabled: false }, form = { querySelector: () => button, elements: { password: { value: 'password' } } }
  const state: any = { session: null }
  let visible = false, message = ''
  const source = shellScript.slice(shellScript.indexOf("$('#login-form').onsubmit="), shellScript.indexOf(";$('#logout').onclick="))
  runInNewContext(source, { state, $: (id: string) => elements[id], sessionEpoch: 0, sessionRefreshing: null,
    FormData: class { get(key: string) { return key } }, api: async () => ({ accessToken: 'authenticated' }),
    saveSession: (session: unknown) => { state.session = session }, loginView: (show: boolean) => { visible = !show },
    restoreLocation: async () => { assert.equal(visible, true); throw Error('operations unavailable') }, toast: (value: string) => { message = value },
  })
  await elements['#login-form'].onsubmit({ preventDefault() {}, currentTarget: form })
  assert.equal(visible, true)
  assert.equal(state.session.accessToken, 'authenticated')
  assert.equal(form.elements.password.value, '')
  assert.equal(button.disabled, false)
  assert.match(message, /operations unavailable/)
  assert.equal(elements['#login-error'].textContent, '')
})

const controlSession = (token: string): ControlSession => ({ accessToken: token, refreshToken: `refresh-${token}`, userId: 'admin' })
const controlResponse = (status: number, body: unknown) => ({
  status, ok: status >= 200 && status < 300, json: async () => body,
}) as Response

caseTest('Control session sends login, refresh and API requests through injected browser observation', {
  category: 'unit', reason: 'B5: every Control browser request must be traceable through the host-provided observation transport, including session recovery.',
}, async () => {
  const storage = { value: undefined as ControlSession | undefined, read() { return this.value }, write(value?: ControlSession) { this.value = value } }
  const traced: Array<{ name: string; path: string }> = []
  let nodeCalls = 0
  const fetchImpl = (async (path: string) => {
    if (path === '/api/auth/login') return controlResponse(200, controlSession('old'))
    if (path === '/api/auth/refresh') return controlResponse(200, controlSession('new'))
    if (path === '/api/nodes') return ++nodeCalls === 1 ? controlResponse(401, { error: 'expired' }) : controlResponse(200, { ok: true })
    throw new Error(`unexpected request ${path}`)
  }) as typeof fetch
  const controller = createSessionController({
    storage,
    fetch: fetchImpl,
    observation: {
      tracedFetch: async (name, input, init) => {
        traced.push({ name, path: String(input) })
        return fetchImpl(input, init)
      },
    },
  })
  await controller.login('owner', 'owner-password')
  assert.deepEqual(await controller.request('/api/nodes'), { ok: true })
  assert.deepEqual(traced, [
    { name: 'control.session.login', path: '/api/auth/login' },
    { name: 'control.api.request', path: '/api/nodes' },
    { name: 'control.session.refresh', path: '/api/auth/refresh' },
    { name: 'control.api.request', path: '/api/nodes' },
  ])
})

caseTest('Control React session reports a corrupted saved login instead of silently discarding it', {
  category: 'unit', reason: 'A corrupted browser session is an explicit authentication failure, not an ordinary anonymous first visit.',
}, () => {
  let written: unknown = 'unchanged'
  const controller = createSessionController({
    fetch: async () => new Response('{}'),
    storage: { read() { throw new Error('invalid JSON') }, write(value) { written = value } },
  })
  const state = controller.restore()
  assert.equal(state.status, 'anonymous')
  assert.match(state.status === 'anonymous' ? state.error ?? '' : '', /保存的登录状态无效/)
  assert.equal(written, undefined)
  assert.deepEqual(controller.snapshot(), state)
})

caseTest('Control React session refresh is single-flight and retries every expired request once', {
  category: 'unit', reason: 'B4: concurrent 401 responses must share one refresh and both retries must use the new token.',
}, async () => {
  const storage = { value: controlSession('old') as ControlSession | undefined, read() { return this.value }, write(value?: ControlSession) { this.value = value } }
  const calls: Array<{ path: string; authorization: string | null }> = []
  let refreshCalls = 0
  let nodeCalls = 0
  const controller = createSessionController({
    storage,
    fetch: (async (path: string, init?: RequestInit) => {
      calls.push({ path, authorization: new Headers(init?.headers).get('authorization') })
      if (path === '/api/auth/refresh') {
        refreshCalls++
        return controlResponse(200, controlSession('new'))
      }
      if (path === '/api/nodes') {
        nodeCalls++
        return nodeCalls <= 2 ? controlResponse(401, { error: 'expired' }) : controlResponse(200, { ok: true })
      }
      throw new Error(`unexpected request ${path}`)
    }) as typeof fetch,
  })
  controller.restore()
  const [first, second] = await Promise.all([controller.request<{ ok: boolean }>('/api/nodes'), controller.request<{ ok: boolean }>('/api/nodes')])
  assert.deepEqual(first, { ok: true })
  assert.deepEqual(second, { ok: true })
  assert.equal(refreshCalls, 1, 'one refresh serves both 401 responses')
  assert.equal(nodeCalls, 4, 'each original request retries exactly once')
  assert.deepEqual(calls.filter(call => call.path === '/api/nodes').slice(-2).map(call => call.authorization), ['Bearer new', 'Bearer new'])
  assert.deepEqual(storage.value, controlSession('new'))
})

caseTest('Control React session does not refresh forbidden requests', {
  category: 'unit', reason: 'B4: a 403 is an authorization result, not an expired session, and must keep the current session.',
}, async () => {
  const storage = { value: controlSession('old') as ControlSession | undefined, read() { return this.value }, write(value?: ControlSession) { this.value = value } }
  let refreshCalls = 0
  const controller = createSessionController({
    storage,
    fetch: (async (path: string) => {
      if (path === '/api/auth/refresh') { refreshCalls++; return controlResponse(200, controlSession('new')) }
      return controlResponse(403, { error: 'forbidden' })
    }) as typeof fetch,
  })
  controller.restore()
  await assert.rejects(() => controller.request('/api/admin'), (error: unknown) =>
    error instanceof ControlRequestError && error.status === 403 && error.message === 'forbidden')
  assert.equal(refreshCalls, 0)
  assert.deepEqual(controller.snapshot(), { status: 'authenticated', session: controlSession('old') })
})

caseTest('Control React logout invalidates an in-flight refresh and never restores the session', {
  category: 'unit', reason: 'B4: logout and login races must make late refresh responses inert.',
}, async () => {
  const storage = { value: controlSession('old') as ControlSession | undefined, read() { return this.value }, write(value?: ControlSession) { this.value = value } }
  let releaseRefresh!: (response: Response) => void
  const refreshResponse = new Promise<Response>(resolve => { releaseRefresh = resolve })
  let markStarted!: () => void
  const started = new Promise<void>(resolve => { markStarted = resolve })
  const controller = createSessionController({
    storage,
    fetch: (async (path: string) => {
      if (path === '/api/auth/refresh') { markStarted(); return refreshResponse }
      return controlResponse(401, { error: 'expired' })
    }) as typeof fetch,
  })
  controller.restore()
  const pending = controller.request('/api/nodes')
  await started
  controller.logout()
  releaseRefresh(controlResponse(200, controlSession('late')))
  await assert.rejects(() => pending, /session|登录/)
  assert.deepEqual(controller.snapshot(), { status: 'anonymous' })
  assert.equal(storage.value, undefined)
})

caseTest('Control React navigation owns deep links, popstate and URL writes', {
  category: 'unit', reason: 'B4: one navigation controller must parse existing query keys and prevent competing page handlers.',
}, () => {
  const listeners = new Set<() => void>()
  let written = ''
  const environment = {
    location: { pathname: '/control', search: '?view=server&node=node-1&tab=traces' },
    history: {
      pushState(_data: unknown, _unused: string, url?: string) { written = url ?? '' },
      replaceState(_data: unknown, _unused: string, url?: string) { written = url ?? '' },
    },
    addEventListener(_type: 'popstate', listener: () => void) { listeners.add(listener) },
    removeEventListener(_type: 'popstate', listener: () => void) { listeners.delete(listener) },
  }
  const navigation = createNavigationController(environment)
  assert.deepEqual(navigation.snapshot(), { view: 'clients', workspace: { node: 'node-1', nodes: [], tab: 'traces' } })
  const dispose = navigation.start()
  assert.equal(listeners.size, 1)
  environment.location.search = '?view=clients&nodes=node-2,node-2,node-3'
  for (const listener of listeners) listener()
  assert.deepEqual(navigation.snapshot(), { view: 'clients', workspace: { nodes: ['node-2', 'node-3'] } })
  environment.location.search = '?view=clients&group=group-1&nodes=node-2,node-2,node-3&tab=release'
  for (const listener of listeners) listener()
  assert.deepEqual(navigation.snapshot(), { view: 'clients', workspace: { group: 'group-1', nodes: [], tab: 'release' } })
  navigation.openWorkspace({ nodes: ['node-a', 'node-a', 'node-b'], tab: 'components' })
  assert.deepEqual(navigation.snapshot(), { view: 'clients', workspace: { nodes: ['node-a', 'node-b'], tab: 'components' } })
  assert.match(written, /nodes=node-a%2Cnode-b/)
  navigation.closeWorkspace()
  assert.deepEqual(navigation.snapshot(), { view: 'clients', workspace: { nodes: ['node-a', 'node-b'] } }, 'closing the workspace preserves the shareable selection')
  navigation.setSelection(['node-c', 'node-c'])
  assert.deepEqual(navigation.snapshot(), { view: 'clients', workspace: { nodes: ['node-c'] } })
  assert.doesNotMatch(written, /tab=/)
  navigation.setView('server')
  assert.deepEqual(navigation.snapshot(), { view: 'server', server: { tab: 'overview' }, workspace: { nodes: ['node-c'] } })
  assert.match(written, /view=server/)
  navigation.setTab('traces')
  assert.deepEqual(navigation.snapshot(), { view: 'server', server: { tab: 'overview' }, workspace: { nodes: ['node-c'] } }, 'client tab changes do not create or mutate a server location')
  dispose()
  assert.equal(listeners.size, 0)
})

caseTest('Control React navigation preserves shared nodes without overriding server tabs', {
  category: 'unit', reason: 'Legacy nodes selection may accompany a non-client view, while node/group deep links always route to the clients workspace.',
}, () => {
  const navigation = createNavigationController({
    location: { pathname: '/control', search: '?view=server&tab=logs&nodes=node-2,node-1' },
    history: { pushState() {}, replaceState() {} }, addEventListener() {}, removeEventListener() {},
  })
  assert.deepEqual(navigation.snapshot(), {
    view: 'server', server: { tab: 'logs' }, workspace: { nodes: ['node-2', 'node-1'] },
  })
  navigation.openServer({ tab: 'traces', traceId: 'a'.repeat(32) })
  assert.deepEqual(navigation.snapshot(), {
    view: 'server', server: { tab: 'traces', traceId: 'a'.repeat(32) }, workspace: { nodes: ['node-2', 'node-1'] },
  })
})

caseTest('Control React navigation rejects unknown views and normalizes empty targets', {
  category: 'unit', reason: 'B4: URL parsing must be deterministic without inventing a workspace target.',
}, () => {
  const navigation = createNavigationController({
    location: { pathname: '/control', search: '?view=unknown&node=&nodes=,,&group=&tab=unknown' },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
  })
  assert.deepEqual(navigation.snapshot(), { view: 'clients' })
  navigation.openWorkspace({ node: 'node-1', nodes: ['node-2'], tab: 'overview' })
  assert.deepEqual(navigation.snapshot(), { view: 'clients', workspace: { node: 'node-1', nodes: [], tab: 'overview' } })
  navigation.openWorkspace({ group: 'group-1', node: 'node-1', tab: 'overview' })
  assert.deepEqual(navigation.snapshot(), { view: 'clients', workspace: { group: 'group-1', nodes: [], tab: 'overview' } })
})

caseTest('Control React navigation owns an immutable server snapshot and semantic history', {
  category: 'unit', reason: 'Server workflow state is independent of client workspaces; openServer merges patches, clears stale tab context and suppresses semantic no-op history entries.',
}, () => {
  const listeners = new Set<() => void>()
  const writes: Array<{ mode: 'push' | 'replace'; url: string }> = []
  const environment = {
    location: { pathname: '/control', search: '?view=server&tab=components&componentId=service-a&targetVersion=1.2.3' },
    history: {
      pushState(_data: unknown, _unused: string, url?: string) { writes.push({ mode: 'push', url: url ?? '' }) },
      replaceState(_data: unknown, _unused: string, url?: string) { writes.push({ mode: 'replace', url: url ?? '' }) },
    },
    addEventListener(_type: 'popstate', listener: () => void) { listeners.add(listener) },
    removeEventListener(_type: 'popstate', listener: () => void) { listeners.delete(listener) },
  }
  const navigation = createNavigationController(environment)
  assert.deepEqual(navigation.snapshot(), { view: 'server', server: { tab: 'components', componentId: 'service-a', targetVersion: '1.2.3' } })
  assert.equal(navigation.snapshot().view === 'server' && Object.isFrozen(navigation.snapshot().server), true)
  const dispose = navigation.start()
  assert.deepEqual(writes, [])

  const initial = navigation.snapshot()
  navigation.openServer({ tab: 'components', componentId: 'service-a', targetVersion: '1.2.3' })
  assert.strictEqual(navigation.snapshot(), initial)
  assert.deepEqual(writes, [], 'a semantic no-op adds no history')

  const traceId = 'a'.repeat(32)
  navigation.openServer({ tab: 'traces', traceId })
  assert.deepEqual(navigation.snapshot(), { view: 'server', server: { tab: 'traces', traceId } })
  assert.deepEqual(writes, [{ mode: 'push', url: `/control?view=server&tab=traces&traceId=${traceId}` }])

  const observed: unknown[] = []
  navigation.subscribe(location => { observed.push(location) })
  environment.location.search = '?view=server&tab=logs'
  for (const listener of listeners) listener()
  assert.deepEqual(navigation.snapshot(), { view: 'server', server: { tab: 'logs' } })
  assert.equal(observed.length, 1, 'popstate notifies even when the active view stays server')
  assert.equal(writes.length, 1)

  const deploymentId = 'd'.repeat(64)
  navigation.openServer({ tab: 'deployment', deploymentId }, 'replace')
  assert.deepEqual(navigation.snapshot(), { view: 'server', server: { tab: 'deployment', deploymentId } })
  assert.deepEqual(writes.at(-1), { mode: 'replace', url: `/control?view=server&tab=deployment&deploymentId=${deploymentId}` })

  navigation.setView('business')
  assert.deepEqual(navigation.snapshot(), { view: 'business' }, 'leaving server clears its location snapshot')
  navigation.setView('server')
  assert.deepEqual(navigation.snapshot(), { view: 'server', server: { tab: 'overview' } })
  assert.deepEqual(writes.at(-1), { mode: 'push', url: '/control?view=server' }, 'the default overview tab is omitted')
  dispose()
})

caseTest('Control React navigation replaces invalid server syntax on initial sync and popstate', {
  category: 'unit', reason: 'Invalid IDs, dangling context and non-whitelisted query state are normalized through replaceState without suppressing same-view notifications.',
}, () => {
  const listeners = new Set<() => void>()
  const writes: Array<{ mode: 'push' | 'replace'; url: string }> = []
  const environment = {
    location: { pathname: '/control', search: '?view=server&tab=components&targetVersion=1.2.3&q=not-restorable' },
    history: {
      pushState(_data: unknown, _unused: string, url?: string) { writes.push({ mode: 'push', url: url ?? '' }) },
      replaceState(_data: unknown, _unused: string, url?: string) { writes.push({ mode: 'replace', url: url ?? '' }) },
    },
    addEventListener(_type: 'popstate', listener: () => void) { listeners.add(listener) },
    removeEventListener(_type: 'popstate', listener: () => void) { listeners.delete(listener) },
  }
  const navigation = createNavigationController(environment)
  const observed: unknown[] = []
  navigation.subscribe(location => { observed.push(location) })
  const dispose = navigation.start()
  assert.deepEqual(navigation.snapshot(), { view: 'server', server: { tab: 'components' } })
  assert.deepEqual(writes, [{ mode: 'replace', url: '/control?view=server&tab=components' }])
  assert.equal(observed.length, 1)

  environment.location.search = '?view=server&tab=overview'
  for (const listener of listeners) listener()
  assert.deepEqual(navigation.snapshot(), { view: 'server', server: { tab: 'overview' } })
  assert.deepEqual(writes.at(-1), { mode: 'replace', url: '/control?view=server' })
  assert.equal(observed.length, 2)

  environment.location.search = '?view=server&tab=traces&traceId=bad'
  for (const listener of listeners) listener()
  assert.deepEqual(navigation.snapshot(), { view: 'server', server: { tab: 'traces' } })
  assert.deepEqual(writes.at(-1), { mode: 'replace', url: '/control?view=server&tab=traces' })
  assert.equal(observed.length, 3, 'every same-view popstate is published')
  dispose()
})

caseTest('Control React theme initializes before render and persists one controlled preference', {
  category: 'unit', reason: 'B4: the root token set and antd theme must share the same explicit light/dark controller.',
}, () => {
  const values = new Map<string, string>()
  const root = { dataset: {} as Record<string, string> }
  const controller = createThemeController({
    root,
    storage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value) } },
    matchMedia: () => ({ matches: true }),
  })
  assert.equal(controller.initialize(), 'dark')
  assert.equal(root.dataset.theme, 'dark')
  controller.set('light')
  assert.equal(root.dataset.theme, 'light')
  assert.equal(values.get('ui.theme'), 'light')
  assert.equal(controller.toggle(), 'dark')
  assert.equal(root.dataset.theme, 'dark')
  assert.equal(values.get('ui.theme'), 'dark')
})

caseTest('Control React theme maps the same semantic tokens into antd for both modes', {
  category: 'unit', reason: 'B4: antd ConfigProvider must consume Control CSS tokens rather than a second palette.',
}, () => {
  const values: Record<string, string> = {
    '--ui-color-primary': 'rgb(120, 85, 174)',
    '--ui-color-primary-hover': 'rgb(104, 69, 158)',
    '--ui-color-text': 'rgb(40, 42, 53)',
    '--ui-color-text-secondary': 'rgb(83, 85, 99)',
    '--ui-color-muted': 'rgb(115, 117, 128)',
    '--ui-color-bg': 'rgb(247, 247, 250)',
    '--ui-color-surface': 'rgb(255, 255, 255)',
    '--ui-color-border': 'rgb(229, 229, 237)',
    '--ui-color-danger': 'rgb(161, 38, 34)',
    '--ui-color-success': 'rgb(8, 120, 62)',
    '--ui-color-warning': 'rgb(180, 83, 9)',
    '--ui-radius': '9px',
    '--ui-font-size-body': '14px',
    '--ui-font-size-note': '13px',
    '--ui-control-height': '34px',
  }
  const tokens = readControlThemeTokens(name => values[name] ?? '')
  assert.equal(tokens.primary, values['--ui-color-primary'])
  assert.equal(tokens.radius, 9)
  const light = controlAntdTheme('light', tokens)
  const dark = controlAntdTheme('dark', tokens)
  assert.equal(light.token?.colorPrimary, tokens.primary)
  assert.equal(light.token?.colorLink, tokens.primary)
  assert.equal(light.token?.colorTextSecondary, values['--ui-color-text-secondary'])
  assert.equal(light.token?.colorTextDescription, values['--ui-color-text-secondary'])
  assert.equal(light.token?.colorTextPlaceholder, values['--ui-color-muted'])
  assert.equal(light.token?.colorWarning, values['--ui-color-warning'])
  assert.equal(light.token?.colorPrimaryBorder, tokens.primary)
  assert.equal(light.components?.Button?.primaryColor, tokens.background)
  assert.equal(light.components?.Button?.dangerColor, tokens.background)
  assert.equal(light.token?.borderRadius, 9)
  assert.equal(light.token?.fontSize, 14)
  for (const theme of [light, dark]) {
    assert.equal(theme.token?.controlHeight, 34)
    assert.equal(theme.components?.Input?.inputFontSize, 13)
    assert.equal(theme.components?.Select?.optionFontSize, 13)
    assert.equal(theme.components?.Button?.contentFontSize, 13)
  }
  assert.notEqual(light.algorithm, dark.algorithm)
})

caseTest('Control React page registry covers every navigation view exactly once', {
  category: 'unit', reason: 'B4: the shell needs one explicit renderer owner per page and no duplicate navigation targets.',
}, () => {
  assert.deepEqual(controlPages.map(page => page.view), ['clients', 'server', 'diagnostics', 'agents', 'business', 'dependencies', 'versions'])
  assert.equal(new Set(controlPages.map(page => page.view)).size, controlPages.length)
  for (const page of controlPages) {
    assert.equal(controlPage(page.view), page)
    assert.ok(page.label.length > 0)
    assert.ok(page.renderer === 'legacy' || page.renderer === 'react')
  }
  assert.equal(controlPage('server').renderer, 'react', 'Stage C flips the server page to React')
  assert.equal(controlPage('clients').renderer, 'react', 'Stage D flips the client page to React')
  assert.equal(controlPage('business').renderer, 'react', 'Stage E1 flips the release catalog page to React')
  assert.equal(controlPage('dependencies').renderer, 'react', 'Stage E1 flips the dependency page to React')
  assert.equal(controlPage('versions').renderer, 'react', 'Stage E1 flips the version comparison page to React')
})

caseTest('Control React page lease aborts pending work when the page unmounts', {
  category: 'unit', reason: 'B4: leaving a page must release polling and cancellable requests instead of leaving stale work active.',
}, () => {
  const lease = createPageLease()
  assert.equal(lease.active(), true)
  assert.equal(lease.signal().aborted, false)
  lease.dispose()
  assert.equal(lease.active(), false)
  assert.equal(lease.signal().aborted, true)
  lease.dispose()
  assert.equal(lease.signal().aborted, true)
})

caseTest('Control React instance adapter validates the server-owned environment and forwards cancellation', {
  category: 'unit', reason: 'B4: pages consume a typed environment adapter rather than parsing /api/instance independently.',
}, async () => {
  const controller = new AbortController()
  let observed: RequestInit | undefined
  const adapter = { request: async <T>(path: string, init?: RequestInit) => {
    observed = init
    assert.equal(path, '/api/instance')
    return { purpose: 'main', channel: 'prod', origin: 'https://control.example' } as T
  } }
  assert.deepEqual(await loadControlInstance(adapter, controller.signal), { purpose: 'main', channel: 'prod', origin: 'https://control.example' })
  assert.equal(observed?.signal, controller.signal)
  await assert.rejects(() => loadControlInstance({ request: async <T>() => ({ purpose: 'unknown', channel: 'prod' }) as T }), /invalid Control environment/)
  await assert.rejects(() => loadControlInstance({ request: async <T>() => ({ purpose: 'main', channel: 'staging' }) as T }), /invalid Control environment/)
})

caseTest('Control server page API keeps independent reads and exact write bodies', {
  category: 'unit', reason: 'C: the migrated server page must use the existing independent reads and preserve preview/start/withdraw request shapes.',
}, async () => {
  const calls: Array<{ path: string; init?: RequestInit }> = []
  const id = 'a'.repeat(64)
  const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
    calls.push({ path, init })
    if (path === '/api/server-overview?view=current') return { components: [] } as T
    if (path === '/api/releases/catalog') return { revision: id, releases: [], canWithdraw: false } as T
    if (path === '/api/deployments/server-options') return [] as T
    if (path === '/api/deployments/overview?page=2&activePage=3&q=a+b&outcome=running') return { active: [], activePage: 1, activeCount: 0, recent: null, history: { total: 0, page: 1, pageSize: 20, items: [] } } as T
    if (path === '/api/deployments/preview') return serverPreview({ id }) as T
    if (path === `/api/deployments/${id}/start`) return serverPreview({ id }) as T
    if (path === `/api/deployments/${id}/withdraw`) return { withdrawnAt: 'now' } as T
    if (path === `/api/deployments/${id}/switch`) return serverPreview({ id }) as T
    if (path === `/api/deployments/${id}/detail?page=2&status=attention&q=node&warningPage=3&nodeId=node-1`) return { summary: { id }, device: { nodeId: 'node-1', name: 'node', phase: 'failed', components: [], warnings: [] } } as T
    if (path === `/api/deployments/${id}/warnings?key=${'c'.repeat(64)}&page=2`) return { total: 0, page: 1, pageSize: 20, items: [] } as T
    if (path === `/api/deployments/${id}/status`) return { preview: { id, createdBy: 'owner', createdAt: '2026-01-01T00:00:00.000Z', authorizedAt: '2026-01-01T00:01:00.000Z' }, execution: null } as T
    if (path === `/api/deployments/${id}/record`) return { preview: serverPreview({ id }), execution: null } as T
    if (path === '/api/deployments/isolation') return [] as T
    throw new Error(`unexpected request ${path}`)
  }
  const api = createServerPageApi({ request })
  await api.current()
  await api.catalog()
  await api.options()
  await api.overview({ page: 2, activePage: 3, q: 'a b', outcome: 'running' })
  await api.detail(id, { page: 2, status: 'attention', query: 'node', warningPage: 3, nodeId: 'node-1' })
  await api.warningDevices(id, 'c'.repeat(64), 2)
  await api.isolation()
  await api.status(id)
  await api.record(id)
  await api.preview({ scope: 'server', allLatest: true, targets: [], nodeIds: [] })
  await api.start(id, 'manual')
  await api.withdraw(id)
  await api.switchNow(id)
  assert.deepEqual(calls.map(call => call.path), [
    '/api/server-overview?view=current', '/api/releases/catalog', '/api/deployments/server-options',
    '/api/deployments/overview?page=2&activePage=3&q=a+b&outcome=running',
    `/api/deployments/${id}/detail?page=2&status=attention&q=node&warningPage=3&nodeId=node-1`,
    `/api/deployments/${id}/warnings?key=${'c'.repeat(64)}&page=2`, '/api/deployments/isolation',
    `/api/deployments/${id}/status`, `/api/deployments/${id}/record`,
    '/api/deployments/preview', `/api/deployments/${id}/start`, `/api/deployments/${id}/withdraw`, `/api/deployments/${id}/switch`,
  ])
  assert.deepEqual(JSON.parse(calls[9]!.init!.body as string), { scope: 'server', allLatest: true, targets: [], nodeIds: [] })
  assert.deepEqual(JSON.parse(calls[10]!.init!.body as string), { policy: 'manual' })
  assert.equal(calls[11]!.init!.body, '{}')
  assert.equal(calls[12]!.init!.body, '{}')
})

caseTest('Control server page rejects malformed independent reads instead of rendering invented facts', {
  category: 'unit', reason: 'C: a successful HTTP response with an invalid shape must not become an empty or healthy page.',
}, async () => {
  await assert.rejects(() => createServerPageApi({ request: async <T>() => ({ components: {} }) as T }).current(), /invalid server components/)
  await assert.rejects(() => createServerPageApi({ request: async <T>() => ({ revision: 'bad', releases: [], canWithdraw: false }) as T }).catalog(), /invalid release catalog/)
  await assert.rejects(() => createServerPageApi({ request: async <T>() => ({ active: [] }) as T }).overview({ page: 1, activePage: 1, q: '', outcome: '' }), /invalid deployment overview/)
  await assert.rejects(() => createServerPageApi({ request: async <T>() => ({}) as T }).detail('a'.repeat(64), { page: 1, status: '', query: '' }), /invalid deployment detail/)
  await assert.rejects(() => createServerPageApi({ request: async <T>() => ({ items: [] }) as T }).warningDevices('a'.repeat(64), 'b'.repeat(64), 1), /invalid deployment warning devices/)
  await assert.rejects(() => createServerPageApi({ request: async <T>() => ({}) as T }).isolation(), /invalid deployment isolation/)
  await assert.rejects(() => createServerPageApi({ request: async <T>() => ({ preview: {}, execution: null }) as T }).status('a'.repeat(64)), /invalid deployment status/)
  await assert.rejects(() => createServerPageApi({ request: async <T>() => ({ preview: {}, execution: null }) as T }).record('a'.repeat(64)), /invalid deployment record/)
  await assert.rejects(() => createServerPageApi({ request: async <T>() => ({ preview: { id: 'a'.repeat(64), createdBy: 'owner', createdAt: '2026-01-01T00:00:00.000Z', childPlanId: 'bad' }, execution: null }) as T }).status('a'.repeat(64)), /invalid deployment status/)
  await assert.rejects(() => createServerPageApi({ request: async <T>() => ({ preview: null, execution: { requestId: 'a'.repeat(64), plan: { id: 'bad' }, hosts: [] } }) as T }).status('a'.repeat(64)), /invalid deployment status/)
  await assert.rejects(() => createServerPageApi({ request: async <T>() => ({ id: 'a'.repeat(64) }) as T }).start('a'.repeat(64), 'manual'), /invalid deployment start/)
  await assert.rejects(() => createServerPageApi({ request: async <T>() => serverPreview({ plan: { hosts: [{}] } as never }) as T }).record('a'.repeat(64)), /invalid deployment record/)
})

const businessManifests: ReleaseManifest[] = [
  { componentId: 'client-ui', version: '1.0.0', hostApi: '2', artifact: 'a.tgz', sha256: 'a'.repeat(64), publisher: 'fixture', sourceKind: 'teams', runtimePlatform: 'linux',
    source: { ref: 'main', commit: 'c0ffee' }, builtAt: '2026-01-02T03:04:05.000Z' },
  { componentId: 'client-ui', version: '2.0.0', hostApi: '2', artifact: 'b.tgz', sha256: 'b'.repeat(64), publisher: 'fixture', sourceKind: 'teams', runtimePlatform: 'darwin' },
  { componentId: 'third-party-plugin', version: '0.1.0', hostApi: '2', artifact: 'c.tgz', sha256: 'c'.repeat(64), publisher: 'npm-market', sourceKind: 'third-party' },
  { componentId: 'legacy-tool', version: '0.0.1', hostApi: '2', artifact: 'e.tgz', sha256: 'e'.repeat(64), publisher: 'fixture' },
  { componentId: 'control-host', version: '3.0.0', hostApi: 'server-v3', artifact: 'd.tgz', sha256: 'd'.repeat(64), publisher: 'fixture', sourceKind: 'teams', runtimePlatform: 'linux' },
]
const businessComponents: ReleaseComponent[] = [
  { componentId: 'client-ui', role: 'client', versions: ['1.0.0', '2.0.0'] },
  { componentId: 'third-party-plugin', role: 'client', versions: ['0.1.0'] },
  { componentId: 'legacy-tool', role: 'client', versions: ['0.0.1'] },
  { componentId: 'control-host', role: 'server', versions: ['3.0.0'] },
]

caseTest('Control release adapters use the session request contract for catalog, directory and withdrawal', {
  category: 'unit', reason: 'E1: the business page reads published facts through the host bridge and submits the exact withdrawal contract instead of raw fetch.',
}, async () => {
  const revision = 'a'.repeat(64), nextRevision = 'b'.repeat(64), signal = new AbortController().signal
  const calls: Array<{ path: string; init?: RequestInit }> = []
  const request = async <T>(path: string, init?: RequestInit) => {
    calls.push({ path, ...(init ? { init } : {}) })
    if (path === '/api/releases/catalog') return { revision, releases: businessManifests, canWithdraw: true } as T
    if (path === '/api/release-components?view=directory') return { components: businessComponents, manifests: businessManifests } as T
    if (path === '/api/nodes') return [{ id: 'n1', userId: 'u1', hostname: 'n1', platform: 'linux', lastSeenAt: '2026-01-01T00:00:00.000Z', health: 'healthy', components: [] }] as T
    if (path === '/api/server-overview?view=current') return { components: [{ id: 'control-host', version: '3.0.0' }] } as T
    if (path === '/api/releases/withdraw') return { catalogRevision: nextRevision, withdrawn: [{ componentId: 'client-ui', version: '1.0.0', channel: 'test', reason: 'contract changed', at: '2026-01-02T00:00:00.000Z' }] } as T
    throw new Error(`unexpected request ${path}`)
  }
  const api = createReleasesApi({ request })
  const catalog = await api.catalog(signal)
  assert.deepEqual(catalog, { revision, releases: businessManifests, canWithdraw: true })
  assert.deepEqual(await api.directory(signal), { components: businessComponents, manifests: businessManifests })
  assert.equal((await api.nodes(signal)).length, 1)
  assert.deepEqual(await api.serverCurrent(signal), [{ id: 'control-host', version: '3.0.0' }])
  const target = { componentId: 'client-ui', version: '1.0.0' }
  const result = await api.withdraw({ catalogRevision: revision, targets: [target], reason: 'contract changed' }, signal)
  assert.deepEqual(result, { catalogRevision: nextRevision, withdrawn: [{ componentId: 'client-ui', version: '1.0.0', channel: 'test', reason: 'contract changed', at: '2026-01-02T00:00:00.000Z' }] })
  assert.deepEqual(calls.map(call => call.path), [
    '/api/releases/catalog', '/api/release-components?view=directory', '/api/nodes', '/api/server-overview?view=current', '/api/releases/withdraw',
  ])
  assert.equal(calls[4]!.init!.method, 'POST')
  assert.deepEqual(JSON.parse(calls[4]!.init!.body as string), { catalogRevision: revision, targets: [target], reason: 'contract changed' })
  assert.ok(calls.every(call => call.init?.signal === signal), 'every read and the withdrawal forward the page abort signal')
})

caseTest('Control release adapters reject malformed catalog, component and withdrawal responses', {
  category: 'unit', reason: 'E1: a successful but invalid response must fail the source instead of rendering invented release facts.',
}, async () => {
  await assert.rejects(() => createReleasesApi({ request: async <T>() => ({ revision: 'bad', releases: [], canWithdraw: true }) as T }).catalog(), /invalid release catalog/)
  await assert.rejects(() => createReleasesApi({ request: async <T>() => ({ revision: 'a'.repeat(64), releases: [], canWithdraw: 'yes' }) as T }).catalog(), /invalid release catalog/)
  await assert.rejects(() => createReleasesApi({ request: async <T>() => ({ revision: 'a'.repeat(64), releases: [{}], canWithdraw: true }) as T }).catalog(), /invalid release catalog/)
  await assert.rejects(() => createReleasesApi({ request: async <T>() => ({ components: [], manifests: [{}] }) as T }).directory(), /invalid release directory/)
  await assert.rejects(() => createReleasesApi({ request: async <T>() => ({ components: [{ componentId: 'x', role: 'platform', versions: ['1.0.0'] }], manifests: [] }) as T }).directory(), /invalid release directory/)
  await assert.rejects(() => createReleasesApi({ request: async <T>() => ({ components: {} }) as T }).serverCurrent(), /invalid server components/)
  await assert.rejects(() => createReleasesApi({ request: async <T>() => ({ components: [{}] }) as T }).serverCurrent(), /invalid server components/)
  await assert.rejects(() => createReleasesApi({ request: async <T>() => ({ catalogRevision: 'a'.repeat(64), withdrawn: 'none' }) as T }).withdraw({ catalogRevision: 'a'.repeat(64), targets: [], reason: 'x' }), /invalid withdrawal/)
})

caseTest('business catalog keeps installed facts apart from directory versions and hides third-party plugins', {
  category: 'unit', reason: 'E1 §3.4/§6.1: third-party plugins belong to the npm market, and the catalog must not present directory availability as installed state.',
}, () => {
  const rows = businessRows({
    components: businessComponents, manifests: businessManifests, available: businessManifests,
    nodes: [
      { components: [{ id: 'client-ui', version: '1.0.0' }, { id: 'legacy-tool', version: '0.0.1' }] },
      { components: [{ id: 'client-ui', version: '2.0.0' }] },
    ],
    server: [{ id: 'control-host', version: '3.0.0' }],
  })
  assert.deepEqual(rows.map(row => row.componentId), ['client-ui', 'legacy-tool', 'control-host'])
  const client = rows[0]!
  assert.deepEqual(Object.keys(client).sort(), ['artifacts', 'availableVersions', 'componentId', 'current', 'platforms', 'role', 'source', 'sourceLabel', 'status', 'versions'])
  assert.equal(client.sourceLabel, 'Teams 自带')
  assert.equal(client.current, '1.0.0 · 1 台、2.0.0 · 1 台')
  assert.deepEqual(client.versions, ['1.0.0', '2.0.0'])
  assert.deepEqual(client.availableVersions, ['1.0.0', '2.0.0'])
  assert.deepEqual(client.platforms, ['darwin', 'linux'])
  assert.equal(client.status, 'available')
  assert.deepEqual(client.artifacts.map(item => [item.version, item.sha256, item.status, item.sourceCommit ?? '', item.builtAt ?? '']), [
    ['1.0.0', 'a'.repeat(64), 'available', 'c0ffee', '2026-01-02T03:04:05.000Z'],
    ['2.0.0', 'b'.repeat(64), 'available', '', ''],
  ])
  assert.equal(rows[1]!.sourceLabel, '历史未标注')
  assert.equal(rows[1]!.current, '0.0.1 · 1 台')
  assert.equal(rows[1]!.status, 'available')
  assert.equal(rows[2]!.role, 'server')
  assert.equal(rows[2]!.current, '3.0.0')
  assert.deepEqual(rows[2]!.versions, ['3.0.0'])
  assert.equal(rows[2]!.sourceLabel, 'Teams 自带')
  assert.deepEqual(rows[2]!.platforms, ['linux'])
  const withdrawn = businessRows({ components: businessComponents, manifests: businessManifests, available: [businessManifests[0]!] })
  assert.deepEqual(withdrawn[0]!.availableVersions, ['1.0.0'])
  assert.equal(withdrawn[0]!.status, 'available')
  assert.equal(withdrawn[0]!.artifacts[1]!.status, 'unavailable')
  const unknown = businessRows({ components: businessComponents, manifests: businessManifests })
  assert.equal(unknown[0]!.status, 'unknown')
  assert.deepEqual(unknown[0]!.availableVersions, [])
  const unavailable = businessRows({ components: [businessComponents[0]!], manifests: businessManifests, available: [] })
  assert.equal(unavailable[0]!.status, 'unavailable')
  assert.deepEqual(unavailable[0]!.availableVersions, [])
})

caseTest('business catalog explains unavailable client and server facts without inventing versions', {
  category: 'unit', reason: 'E1: a failed source read keeps directory versions visible and states that installed versions are unknown.',
}, () => {
  const rows = businessRows({ components: businessComponents, manifests: businessManifests })
  const client = rows.find(row => row.componentId === 'client-ui')!
  assert.equal(client.current, '客户端数据不可用')
  assert.deepEqual(client.versions, ['1.0.0', '2.0.0'])
  assert.equal(rows.find(row => row.componentId === 'control-host')!.current, '服务端数据不可用')
  const absent = businessRows({ components: [businessComponents[0]!], manifests: businessManifests, nodes: [{ components: [] }], server: [] })
  assert.equal(absent[0]!.current, '未安装')
  const unavailable = businessRows({ components: [businessComponents[3]!], manifests: businessManifests, server: [{ id: 'control-host', version: 'unavailable', lastError: 'host identity read failed' }] })
  assert.equal(unavailable[0]!.current, '身份不可读 · host identity read failed')
})

caseTest('business filters update the visible count and withdrawal availability follows the read catalog', {
  category: 'unit', reason: 'E1: search covers component ids and versions, role/source filters stay independent, and withdrawal requires the displayed revision, a real target and a reason.',
}, () => {
  const rows = businessRows({ components: businessComponents, manifests: businessManifests, available: businessManifests, nodes: [], server: [] })
  const ids = (query: Parameters<typeof filterBusinessRows>[1]) => filterBusinessRows(rows, query).map(row => row.componentId)
  assert.deepEqual(ids({ q: '', role: '', source: '', platform: '', status: '' }), ['client-ui', 'legacy-tool', 'control-host'])
  assert.deepEqual(ids({ q: '2.0.0', role: '', source: '', platform: '', status: '' }), ['client-ui'])
  assert.deepEqual(ids({ q: 'control', role: 'server', source: '', platform: '', status: '' }), ['control-host'])
  assert.deepEqual(ids({ q: '', role: 'client', source: 'legacy', platform: '', status: '' }), ['legacy-tool'])
  assert.deepEqual(ids({ q: '', role: '', source: 'teams', platform: '', status: '' }), ['client-ui', 'control-host'])
  assert.deepEqual(ids({ q: '', role: '', source: '', platform: 'darwin', status: '' }), ['client-ui'])
  assert.deepEqual(ids({ q: '', role: '', source: '', platform: '', status: 'available' }), ['client-ui', 'legacy-tool', 'control-host'])
  assert.deepEqual(ids({ q: '', role: '', source: '', platform: '', status: 'unavailable' }), [])
  assert.deepEqual(ids({ q: 'missing', role: '', source: '', platform: '', status: '' }), [])
  const target = { componentId: 'client-ui', version: '2.0.0' }, versions = ['1.0.0', '2.0.0']
  assert.deepEqual(withdrawAvailability({ catalogReady: true, canWithdraw: true, reason: 'contract changed', target, versions }), { enabled: true, reason: '' })
  assert.equal(withdrawBlockReason({ catalogReady: false, canWithdraw: true }), '发布目录未就绪，暂不可撤回')
  assert.equal(withdrawBlockReason({ catalogReady: true, canWithdraw: false }), '当前环境未开放撤回能力')
  assert.equal(withdrawAvailability({ catalogReady: true, canWithdraw: true, reason: '  ', target, versions }).reason, '请填写撤回原因')
  assert.equal(withdrawAvailability({ catalogReady: true, canWithdraw: true, reason: 'x', target: { componentId: 'client-ui', version: '9.0.0' }, versions }).reason, '请选择目录中的撤回版本')
  assert.equal(withdrawAvailability({ catalogReady: true, canWithdraw: true, reason: 'x', target: undefined, versions }).enabled, false)
  assert.equal(withdrawAvailability({ catalogReady: true, canWithdraw: true, reason: 'x', versions: [] }).reason, '目录中没有可撤回的版本')
  assert.deepEqual(withdrawRequest('a'.repeat(64), rows[0]!, target.version, '  contract changed  '),
    { catalogRevision: 'a'.repeat(64), targets: [target], reason: 'contract changed' })
})

const dependencyNode = (overrides: Partial<DependencyGraphNode> & Pick<DependencyGraphNode, 'id' | 'componentId'>): DependencyGraphNode => ({
  name: overrides.componentId, version: '1.0.0', type: 'feature', host: 'core', status: '已发布', installed: false,
  dependencyMetadata: 'catalog', ...overrides,
})
const dependencyEdge = (id: string, source: string, target: string, overrides: Partial<DependencyGraphEdge> = {}): DependencyGraphEdge => ({
  id, source, target, componentId: target.slice(target.indexOf(':') + 1), range: '>=1.0.0 <2.0.0-0', host: 'core', sourceKind: 'catalog', ...overrides,
})
const dependencySnapshot: DependencyGraphSnapshot = {
  view: 'catalog', title: '发布组件全景', observedAt: '2026-01-01T00:00:00.000Z', catalogRevision: 'a'.repeat(64),
  scopeNote: '发布全景说明',
  nodes: [
    dependencyNode({ id: 'core:ui', componentId: 'client-ui', version: '2.0.0' }),
    dependencyNode({ id: 'core:ui-old', componentId: 'client-ui', version: '1.5.0' }),
    dependencyNode({ id: 'core:core', componentId: 'client-core', version: '2.0.0', type: 'platform', installed: true }),
    dependencyNode({ id: 'service:api', componentId: 'server-api', host: 'service', type: 'reference', dependencyMetadata: 'missing' }),
  ],
  edges: [
    dependencyEdge('edge:0', 'core:ui', 'core:core', { range: '>=2.0.0 <3.0.0-0', satisfied: true }),
    dependencyEdge('edge:1', 'service:api', 'core:core', { host: 'service', satisfied: false }),
  ],
}

caseTest('Control dependency adapters read the panorama and one installation snapshot through the session bridge', {
  category: 'unit', reason: 'E1: the dependency page must consume the existing catalog/server/client graph contract without a second catalog read or raw fetch.',
}, async () => {
  const signal = new AbortController().signal
  const calls: Array<{ path: string; init?: RequestInit }> = []
  const sources = {
    observedAt: '2026-01-01T00:00:00.000Z', catalogRevision: 'a'.repeat(64),
    clients: [{ id: 'node-1', name: 'Browser device', status: 'healthy', lastSeenAt: '2026-01-01T00:00:00.000Z' }],
    catalogGraph: dependencySnapshot,
  }
  const serverGraph: DependencyGraphSnapshot = { ...dependencySnapshot, view: 'server', title: '服务端当前安装组合', edges: [] }
  const clientGraph: DependencyGraphSnapshot = { ...dependencySnapshot, view: 'client', title: 'Browser device · 当前安装组合', edges: [] }
  const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
    calls.push({ path, ...(init ? { init } : {}) })
    if (path === '/api/dependency-graph?view=sources') return sources as T
    if (path === '/api/dependency-graph?view=server') return serverGraph as T
    if (path === '/api/dependency-graph?view=client&nodeId=node%201') return clientGraph as T
    throw new Error(`unexpected request ${path}`)
  }
  const api = createDependenciesApi({ request })
  assert.deepEqual(await api.sources(signal), sources)
  assert.deepEqual(await api.snapshot('server', undefined, signal), serverGraph)
  assert.deepEqual(await api.snapshot('client', 'node 1', signal), clientGraph)
  assert.deepEqual(calls.map(call => call.path), [
    '/api/dependency-graph?view=sources', '/api/dependency-graph?view=server', '/api/dependency-graph?view=client&nodeId=node%201',
  ])
  assert.ok(calls.every(call => call.init?.signal === signal), 'every dependency read forwards the page abort signal')
})

caseTest('Control dependency adapters reject malformed sources and snapshots', {
  category: 'unit', reason: 'E1 §3.4: a successful but invalid graph response must fail the source instead of rendering an empty graph as success.',
}, async () => {
  const sources = {
    observedAt: '2026-01-01T00:00:00.000Z', catalogRevision: 'a'.repeat(64),
    clients: [{ id: 'node-1', name: 'Browser device', status: 'healthy', lastSeenAt: '2026-01-01T00:00:00.000Z' }],
    catalogGraph: dependencySnapshot,
  }
  const apiWith = (value: unknown) => createDependenciesApi({ request: async <T>() => value as T })
  await assert.rejects(() => apiWith({ ...sources, clients: [{ id: 'node-1' }] }).sources(), /invalid dependency sources/)
  await assert.rejects(() => apiWith({ ...sources, observedAt: undefined }).sources(), /invalid dependency sources/)
  await assert.rejects(() => apiWith({ ...sources, catalogRevision: 1 }).sources(), /invalid dependency sources/)
  await assert.rejects(() => apiWith({ ...sources, catalogGraph: { ...dependencySnapshot, nodes: {} } }).sources(), /invalid dependency sources/)
  await assert.rejects(() => apiWith(null).sources(), /invalid dependency sources/)
  await assert.rejects(() => apiWith({ ...dependencySnapshot, edges: [{ id: 'edge' }] }).snapshot('server'), /invalid dependency snapshot/)
  await assert.rejects(() => apiWith({ ...dependencySnapshot, nodes: [{ ...dependencySnapshot.nodes[0], host: 'browser' }] }).snapshot('server'), /invalid dependency snapshot/)
  await assert.rejects(() => apiWith({ ...dependencySnapshot, nodes: [{ ...dependencySnapshot.nodes[0], dependencyMetadata: 'guessed' }] }).snapshot('server'), /invalid dependency snapshot/)
  await assert.rejects(() => apiWith({ ...dependencySnapshot, edges: [{ ...dependencySnapshot.edges[0], satisfied: 'yes' }] }).snapshot('server'), /invalid dependency snapshot/)
  await assert.rejects(() => apiWith({ ...dependencySnapshot, scopeNote: '' }).snapshot('server'), /invalid dependency snapshot/)
  await assert.rejects(() => apiWith({ ...dependencySnapshot, view: 'fleet' }).snapshot('server'), /invalid dependency snapshot/)
})

caseTest('dependency model keeps the graph, focus, list and details on one filtered snapshot', {
  category: 'unit', reason: 'E1 §3.4/§6.1: filters drive graph and list together, selection dims without pruning or reading, and details never fall back to a first item.',
}, () => {
  const sccNodes = [dependencyNode({ id: 'core:a', componentId: 'a' }), dependencyNode({ id: 'core:b', componentId: 'b' }), dependencyNode({ id: 'core:c', componentId: 'c' })]
  const sccEdges = [dependencyEdge('e1', 'core:a', 'core:b'), dependencyEdge('e2', 'core:b', 'core:a'), dependencyEdge('e3', 'core:b', 'core:c')]
  assert.deepEqual(dependencyScc(sccNodes, sccEdges), [['core:c'], ['core:a', 'core:b']])
  const positions = dependencyOverviewLayout(sccNodes, sccEdges)
  assert.deepEqual(positions.get('core:a'), { x: 120, y: 100 })
  assert.deepEqual(positions.get('core:b'), { x: 120, y: 205 })
  assert.deepEqual(positions.get('core:c'), { x: 380, y: 100 })
  assert.deepEqual([...dependencyFocusIds('core:b', sccEdges, 'in', 'one')].sort(), ['core:a', 'core:b'])
  assert.deepEqual([...dependencyFocusIds('core:b', sccEdges, 'out', 'one')].sort(), ['core:a', 'core:b', 'core:c'])
  assert.deepEqual([...dependencyFocusIds('core:c', sccEdges, 'in', 'all')].sort(), ['core:a', 'core:b', 'core:c'])

  const ids = (query: Partial<typeof emptyDependencyQuery>) => dependencyVisibleGraph(dependencySnapshot, { ...emptyDependencyQuery, ...query }, '').nodes.map(node => node.id)
  assert.deepEqual(ids({}), ['core:ui', 'core:ui-old', 'core:core', 'service:api'])
  assert.deepEqual(ids({ search: 'client-ui @ 2.0.0' }), ['core:ui'])
  assert.deepEqual(ids({ search: '2.0.0' }), ['core:ui', 'core:core'])
  assert.deepEqual(ids({ type: 'platform' }), ['core:core'])
  assert.deepEqual(ids({ host: 'service' }), ['service:api'])
  const single = dependencyVisibleGraph(dependencySnapshot, { ...emptyDependencyQuery, search: 'client-ui @ 2.0.0' }, '')
  assert.equal(single.edges.length, 0, 'an edge is drawn only when both endpoints stay visible')
  assert.equal(dependencyVisibleGraph(dependencySnapshot, emptyDependencyQuery, '').edges.length, 2)

  const unfocused = dependencyVisibleGraph(dependencySnapshot, emptyDependencyQuery, '')
  const focused = dependencyVisibleGraph(dependencySnapshot, emptyDependencyQuery, 'core:ui')
  assert.deepEqual(focused.nodes.map(node => node.id), unfocused.nodes.map(node => node.id), 'focus relates and dims but never prunes the graph')
  assert.deepEqual([...focused.related].sort(), ['core:core', 'core:ui'])
  assert.deepEqual([...focused.positions], [...unfocused.positions], 'positions stay stable when the selection changes')
  const filteredSelection = dependencyVisibleGraph(dependencySnapshot, { ...emptyDependencyQuery, host: 'service' }, 'core:ui')
  assert.equal(filteredSelection.related.size, 0, 'a selection outside the filtered snapshot relates to nothing')
  assert.deepEqual(filteredSelection.positions, dependencyVisibleGraph(dependencySnapshot, { ...emptyDependencyQuery, host: 'service' }, '').positions)

  assert.deepEqual(dependencyList(unfocused.nodes).map(node => `${node.componentId}@${node.version}`), [
    'client-core@2.0.0', 'client-ui@1.5.0', 'client-ui@2.0.0', 'server-api@1.0.0',
  ])
  assert.deepEqual(dependencyList(filteredSelection.nodes).map(node => node.id), ['service:api'])
  assert.deepEqual(dependencyEdgeRows(unfocused).map(row => [row.source, row.target, row.range, row.host, row.sourceKind, row.satisfaction]), [
    ['client-ui 2.0.0', 'client-core 2.0.0', '>=2.0.0 <3.0.0-0', '客户端', '发布目录', '满足'],
    ['server-api 1.0.0', 'client-core 2.0.0', '>=1.0.0 <2.0.0-0', '服务端', '发布目录', '不满足'],
  ], 'the edge table carries range, host, source kind and satisfaction for every visible edge')
  assert.deepEqual(dependencyEdgeRows(single), [], 'the edge table follows the same visibility rule as the graph')
  assert.equal(dependencyDetails(filteredSelection, 'core:ui'), undefined, 'a filtered-out selection has no details')
  assert.deepEqual(dependencyDetails(filteredSelection, 'service:api')?.direct, [], 'details never read edges outside the visible graph')

  assert.equal(dependencyDetails(dependencySnapshot, ''), undefined, 'no selection shows no details')
  assert.equal(dependencyDetails(dependencySnapshot, 'core:missing'), undefined, 'an unknown selection has no first-item fallback')
  const direct = dependencyDetails(dependencySnapshot, 'service:api')!
  assert.equal(direct.node.id, 'service:api')
  assert.deepEqual(direct.direct.map(relation => relation.id), ['core:core'])
  assert.deepEqual(direct.reverse, [])
  const reverse = dependencyDetails(dependencySnapshot, 'core:core')!
  assert.deepEqual(reverse.direct, [])
  assert.deepEqual(reverse.reverse.map(relation => relation.id), ['core:ui', 'service:api'])
  assert.equal(dependencyMetadataLabel('reported'), '运行时上报')
  assert.equal(dependencyMetadataLabel('catalog'), '发布目录补充')
  assert.match(dependencyMetadataLabel('missing'), /没有可验证的声明/)
  assert.equal(dependencySatisfactionLabel(true), '满足')
  assert.equal(dependencySatisfactionLabel(false), '不满足')
  assert.equal(dependencySatisfactionLabel(undefined), '未验证')
  assert.equal(dependencySourceKindLabel('reported'), '运行时上报')
  assert.equal(dependencySourceKindLabel('catalog'), '发布目录')
  assert.equal(dependencyTypeLabel('platform'), '平台')
  assert.equal(dependencyTypeLabel('feature'), '功能')
  assert.equal(dependencyTypeLabel('skill'), '技能')
  assert.equal(direct.direct[0]!.satisfaction, '不满足', 'a conflict stays visible in text')

  const balancedNodes = [
    dependencyNode({ id: 'core:a', componentId: 'a' }),
    dependencyNode({ id: 'core:b', componentId: 'b' }),
    dependencyNode({ id: 'core:c', componentId: 'c' }),
    dependencyNode({ id: 'core:root-deep', componentId: 'root-deep' }),
    dependencyNode({ id: 'core:solo-1', componentId: 'solo-1' }),
    dependencyNode({ id: 'core:solo-2', componentId: 'solo-2' }),
  ]
  const balancedEdges = [
    dependencyEdge('b1', 'core:a', 'core:b'),
    dependencyEdge('b2', 'core:b', 'core:c'),
    dependencyEdge('b3', 'core:root-deep', 'core:c'),
  ]
  const balancedPos = dependencyOverviewLayout(balancedNodes, balancedEdges)
  assert.equal(balancedPos.get('core:root-deep')!.x, balancedPos.get('core:b')!.x, 'root nodes targeting deep layers pull right next to their target column')
  assert.ok(balancedPos.get('core:solo-1')!.y > balancedPos.get('core:a')!.y, 'isolated nodes sit in a separate band below the connected graph')
  assert.equal(balancedPos.get('core:solo-1')!.y, balancedPos.get('core:solo-2')!.y, 'isolated nodes arrange horizontally instead of inflating column 0')
  assert.equal(balancedPos.get('core:solo-2')!.x, balancedPos.get('core:solo-1')!.x + 260)

  const sameRowSkip = dependencyEdgePath({ x: 120, y: 100 }, { x: 640, y: 100 }, 98, 60)
  assert.match(sameRowSkip, /^M 218 100 C \d+(\.\d+)? 52,/, 'multi-column same-row edges arch around intermediate nodes')
  const sameColumn = dependencyEdgePath({ x: 120, y: 100 }, { x: 120, y: 205 }, 98, 60)
  assert.match(sameColumn, /^M 218 100 C /, 'same-column edges curve cleanly along the right side')
})

const serverPreview = (patch: Partial<StoredDeploymentPreview> = {}): StoredDeploymentPreview => ({
  id: 'a'.repeat(64), createdBy: 'owner', createdAt: '2026-01-01T00:00:00.000Z',
  catalogRevision: 'b'.repeat(64), releaseSnapshotId: 'c'.repeat(64),
  selection: { scope: 'server', targets: [], nodeIds: [] }, hostTargets: [], desiredTargets: [], predecessorIds: [], predecessorHosts: [], ...patch,
})

caseTest('Control server health never turns missing or failed component reads into a healthy empty fleet', {
  category: 'unit', reason: 'The health summary must distinguish initial loading, real empty data, failed reads and explicitly labelled stale snapshots.',
}, () => {
  assert.equal(serverHealthView([], { status: 'loading', hasSnapshot: false }).kind, 'loading')
  assert.equal(serverHealthView([], { status: 'ready', hasSnapshot: true }).kind, 'empty')
  const unknown = serverHealthView([], { status: 'failed', hasSnapshot: false })
  assert.equal(unknown.kind, 'unknown')
  assert.equal(unknown.current, false)
  assert.notEqual(unknown.tone, 'is-healthy')

  const rows = serverRows([
    { id: 'one', version: '1.0.0', health: 'healthy', dependents: [], deployments: [] },
    { id: 'two', version: '2.0.0', health: 'critical', lastError: 'health probe failed', dependents: [], deployments: [] },
  ], [], [], { catalogReady: true, optionsStatus: 'ready' })
  assert.equal(rows[1]!.healthError, 'health probe failed', 'a known version must not hide its health-check error')
  const unhealthy = serverHealthView(rows, { status: 'ready', hasSnapshot: true })
  assert.equal(unhealthy.kind, 'unhealthy')
  assert.equal(unhealthy.unhealthy, 1)
  const stale = serverHealthView(rows, { status: 'failed', hasSnapshot: true, lastSuccessAt: '2026-01-01T00:00:00.000Z' })
  assert.equal(stale.kind, 'stale')
  assert.equal(stale.current, false)
  assert.equal(stale.lastSuccessAt, '2026-01-01T00:00:00.000Z')
  assert.notEqual(stale.tone, 'is-healthy')
})

caseTest('Control server preview separates blocked, queued, accepted and incomplete plans', {
  category: 'unit', reason: 'A missing plan or impact is unknown, not zero change; terminal and authorized records must not expose another start action.',
}, () => {
  const blocked = serverPreviewView(serverPreview({ blockingReasons: ['dependency unavailable'] }))
  assert.equal(blocked.kind, 'blocked')
  assert.equal(blocked.canStart, false)
  assert.equal(blocked.versionChanges, undefined)
  assert.equal(blocked.impactKnown, false)

  const queuedIntent = serverPreviewView(serverPreview({ predecessorIds: ['d'.repeat(64)] }))
  assert.equal(queuedIntent.kind, 'queued-intent')
  assert.equal(queuedIntent.canStart, true)
  assert.equal(queuedIntent.versionChanges, undefined)

  assert.equal(serverPreviewView(serverPreview()).kind, 'incomplete')
  assert.equal(serverPreviewView(serverPreview()).canStart, false)
  assert.equal(serverPreviewView(serverPreview({ error: 'not eligible' })).kind, 'error')
  assert.equal(serverPreviewView(serverPreview({ supersededBy: 'd'.repeat(64) })).canStart, false)

  const accepted = serverPreviewView(serverPreview({ authorizedAt: '2026-01-01T00:00:00.000Z' }))
  assert.equal(accepted.kind, 'accepted')
  assert.equal(accepted.childPlanId, undefined)
  assert.equal(accepted.canStart, false)

  const ready = serverPreviewView(serverPreview({ impact: { server: { selected: [], actual: [], blocked: [] }, clients: { upgradeable: 0, unavailable: 0, unaffected: 0, devices: [] } },
    plan: { hosts: [{ components: [{ change: true }, { change: false }], retirement: { installations: { old: null } } }] } as unknown as StoredDeploymentPreview['plan'] }))
  assert.equal(ready.kind, 'ready')
  assert.equal(ready.canStart, true)
  assert.equal(ready.versionChanges, 1)
  assert.equal(ready.hasOtherChanges, true)
  assert.equal(ready.impactKnown, true)
})

caseTest('Control deployment start classifies transport ambiguity and validates accepted responses', {
  category: 'unit', reason: 'A lost or malformed start response requires reconciliation; only an explicit authorized response with the frozen policy can be announced as accepted.',
}, () => {
  assert.equal(classifyStartError(new ControlRequestError(400, 'bad request')), 'rejected')
  assert.equal(classifyStartError(new ControlRequestError(401, 'expired')), 'authentication')
  assert.equal(classifyStartError({ status: 409, message: 'legacy conflict' }), 'conflict')
  assert.equal(classifyStartError(new ControlRequestError(500, 'disconnect')), 'unknown')
  assert.equal(classifyStartError(new TypeError('fetch failed')), 'unknown')

  const attempt = { requestId: 'a'.repeat(64), policy: 'manual' as const, createdBy: 'owner', catalogRevision: 'b'.repeat(64), expectedPlanId: 'd'.repeat(64) }
  const accepted = validateStartResult(serverPreview({ authorizedAt: '2026-01-01T00:00:00.000Z', switchPolicy: 'manual', childPlanId: 'd'.repeat(64) }), attempt)
  assert.deepEqual(accepted, { accepted: true, childPlanId: 'd'.repeat(64) })
  assert.equal(validateStartResult(serverPreview({ switchPolicy: 'manual' }), attempt).accepted, false)
  assert.equal(validateStartResult(serverPreview({ authorizedAt: '2026-01-01T00:00:00.000Z', switchPolicy: 'independent' }), attempt).accepted, false)
  assert.equal(validateStartResult(serverPreview({ id: 'e'.repeat(64), authorizedAt: '2026-01-01T00:00:00.000Z', switchPolicy: 'manual' }), attempt).accepted, false)
  assert.equal(validateStartResult(serverPreview({ authorizedAt: '2026-01-01T00:00:00.000Z', switchPolicy: 'manual', error: 'became ineligible' }), attempt).accepted, false)
  assert.equal(validateStartResult(serverPreview({ createdBy: 'other', authorizedAt: '2026-01-01T00:00:00.000Z', switchPolicy: 'manual', childPlanId: 'd'.repeat(64) }), attempt).accepted, false)
  assert.equal(validateStartResult(serverPreview({ catalogRevision: 'e'.repeat(64), authorizedAt: '2026-01-01T00:00:00.000Z', switchPolicy: 'manual', childPlanId: 'd'.repeat(64) }), attempt).accepted, false)
  assert.equal(validateStartResult(serverPreview({ authorizedAt: '2026-01-01T00:00:00.000Z', switchPolicy: 'manual', childPlanId: 'e'.repeat(64) }), attempt).accepted, false)
  assert.equal(validateStartResult({ id: attempt.requestId, createdBy: 'owner', catalogRevision: attempt.catalogRevision,
    authorizedAt: '2026-01-01T00:00:00.000Z', switchPolicy: 'manual' } as StoredDeploymentPreview, attempt).accepted, false)
})

caseTest('Control deployment recovery validates its durable identity and resolves execution detail IDs', {
  category: 'unit', reason: 'Only a complete owner-scoped request identity may survive reload; request and execution IDs are related but not interchangeable.',
}, () => {
  const attempt = { requestId: 'a'.repeat(64), policy: 'manual' as const, createdBy: 'owner', catalogRevision: 'b'.repeat(64), expectedPlanId: 'd'.repeat(64) }
  assert.deepEqual(decodeStartAttempt(encodeStartAttempt(attempt)), { attempt })
  assert.deepEqual(decodeStartAttempt(encodeStartAttempt(attempt, 'catalog changed')), { attempt, conflict: 'catalog changed' })
  assert.throws(() => decodeStartAttempt('{broken'), /不是有效 JSON/)
  assert.throws(() => decodeStartAttempt(JSON.stringify({ attempt: { ...attempt, requestId: 'other' } })), /请求身份/)
  assert.throws(() => decodeStartAttempt(JSON.stringify({ attempt: { ...attempt, createdBy: '' } })), /创建人/)
  assert.throws(() => decodeStartAttempt(JSON.stringify({ attempt: { ...attempt, policy: 'automatic' } })), /执行方式/)
  assert.equal(deploymentDetailId(attempt.requestId, { preview: serverPreview({ childPlanId: 'd'.repeat(64) }), execution: null }), 'd'.repeat(64))
  assert.equal(deploymentDetailId(attempt.requestId, { preview: null, execution: null }), attempt.requestId)
  assert.equal(deploymentDetailId(attempt.requestId, {
    preview: serverPreview({ childPlanId: 'd'.repeat(64) }),
    execution: { requestId: attempt.requestId, plan: { id: 'e'.repeat(64) } } as never,
  }), 'e'.repeat(64))
})

caseTest('Control deployment retry requires a consistent owner-scoped status and record reconciliation', {
  category: 'unit', reason: 'A manual same-ID retry is available only after both read contracts prove that no authorization, execution, terminal state or blocker exists.',
}, () => {
  const requestId = 'a'.repeat(64)
  const attempt = { requestId, policy: 'manual' as const, createdBy: 'owner', catalogRevision: 'b'.repeat(64) }
  const status: DeploymentStatus = { preview: { id: requestId, createdBy: 'owner', createdAt: '2026-01-01T00:00:00.000Z' }, execution: null }
  const record = { preview: serverPreview({ id: requestId }), execution: null }
  assert.deepEqual(startRetryAvailability(attempt, status, record, 'owner'), { enabled: true })
  assert.equal(startRetryAvailability(attempt, status, record, 'other').enabled, false)
  assert.equal(startRetryAvailability(attempt, status, { preview: serverPreview({ id: requestId, error: 'ineligible' }), execution: null }, 'owner').enabled, false)
  assert.equal(startRetryAvailability(attempt, status, { preview: serverPreview({ id: requestId, blockingReasons: ['blocked'] }), execution: null }, 'owner').enabled, false)
  assert.equal(startRetryAvailability(attempt, { ...status, preview: { ...status.preview!, authorizedAt: '2026-01-01T00:01:00.000Z' } }, record, 'owner').enabled, false)
  assert.equal(startRetryAvailability(attempt, status, { preview: serverPreview({ id: requestId }), execution: { requestId, plan: { id: 'd'.repeat(64) } } as never }, 'owner').enabled, false)
  assert.equal(startRetryAvailability(attempt, { ...status, preview: { ...status.preview!, id: 'e'.repeat(64) } }, record, 'owner').enabled, false)
  assert.equal(startRetryAvailability(attempt, status, { preview: serverPreview({ id: 'e'.repeat(64) }), execution: null }, 'owner').enabled, false)

  assert.equal(reconcileDeployment(attempt, status, record).kind, 'unresolved')
  assert.deepEqual(reconcileDeployment(attempt, {
    preview: { ...status.preview!, authorizedAt: '2026-01-01T00:01:00.000Z' }, execution: null,
  }, { ...record, preview: serverPreview({ authorizedAt: '2026-01-01T00:01:00.000Z' }) }), { kind: 'accepted', detailId: requestId })
  assert.equal(reconcileDeployment(attempt, {
    preview: { ...status.preview!, childPlanId: 'not-a-plan' }, execution: null,
  } as DeploymentStatus, record).kind, 'invalid', 'an isolated child id is not acceptance evidence')
  assert.equal(reconcileDeployment(attempt, {
    preview: { ...status.preview!, authorizedAt: '2026-01-01T00:01:00.000Z' }, execution: null,
  }, { preview: serverPreview({ id: 'e'.repeat(64), authorizedAt: '2026-01-01T00:01:00.000Z' }), execution: null }).kind, 'invalid')
  assert.equal(reconcileDeployment(attempt, status, {
    preview: record.preview, execution: { requestId: 'e'.repeat(64), plan: { id: 'd'.repeat(64) } } as never,
  }).kind, 'invalid')
  assert.deepEqual(reconcileDeployment(attempt, {
    preview: { ...status.preview!, authorizedAt: '2026-01-01T00:01:00.000Z', childPlanId: 'd'.repeat(64) },
    execution: { requestId, plan: { id: 'd'.repeat(64), createdBy: 'owner' } },
  } as DeploymentStatus, {
    preview: serverPreview({ authorizedAt: '2026-01-01T00:01:00.000Z', childPlanId: 'd'.repeat(64) }),
    execution: { requestId, plan: { id: 'd'.repeat(64), createdBy: 'owner', catalogRevision: 'b'.repeat(64) } } as never,
  }), { kind: 'accepted', detailId: 'd'.repeat(64) })
  assert.deepEqual(reconcileDeployment({ ...attempt, expectedPlanId: 'd'.repeat(64) }, {
    preview: { ...status.preview!, authorizedAt: '2026-01-01T00:01:00.000Z', childPlanId: 'e'.repeat(64) },
    execution: { requestId, plan: { id: 'e'.repeat(64), createdBy: 'owner' } },
  } as DeploymentStatus, {
    preview: serverPreview({ authorizedAt: '2026-01-01T00:01:00.000Z', childPlanId: 'e'.repeat(64) }),
    execution: { requestId, plan: { id: 'e'.repeat(64), createdBy: 'owner', catalogRevision: 'b'.repeat(64) } } as never,
  }), { kind: 'accepted', detailId: 'e'.repeat(64) }, 'a queued request may legally freeze a new plan after its predecessor completes')
})

caseTest('Control server navigation keeps only restorable workflow state', {
  category: 'unit', reason: 'Server deep links use a whitelist and invalid syntax is normalized without silently selecting another business target.',
}, () => {
  assert.deepEqual(parseServerLocation('?view=server&tab=logs'), { location: { tab: 'logs' }, valid: true })
  assert.deepEqual(parseServerLocation('?view=server&tab=components&componentId=service-a&targetVersion=1.2.3'), {
    location: { tab: 'components', componentId: 'service-a', targetVersion: '1.2.3' }, valid: true,
  })
  assert.deepEqual(parseServerLocation('?view=server&tab=traces&traceId=' + 'a'.repeat(32)), {
    location: { tab: 'traces', traceId: 'a'.repeat(32) }, valid: true,
  })
  assert.deepEqual(parseServerLocation('?view=server&tab=traces&traceId=' + 'A'.repeat(32)), {
    location: { tab: 'traces', traceId: 'a'.repeat(32) }, valid: false,
  })
  assert.deepEqual(parseServerLocation('?view=server&tab=invalid&deploymentId=bad'), { location: defaultServerLocation, valid: false })
  assert.deepEqual(parseServerLocation('?view=server&tab=deployment&deploymentId=bad'), { location: { tab: 'deployment' }, valid: false })

  const task = { tab: 'deployment' as const, deploymentId: 'd'.repeat(64) }
  assert.deepEqual(mergeServerLocation(task, { tab: 'traces', traceId: 'a'.repeat(32) }), { tab: 'traces', traceId: 'a'.repeat(32) })
  assert.deepEqual(mergeServerLocation(task, { deploymentId: undefined }), { tab: 'deployment' })
  assert.equal(sameServerLocation(task, { ...task }), true)
  assert.equal(sameServerLocation(task, defaultServerLocation), false)
})

caseTest('Control server page preserves a catalog version selected on another page', {
  category: 'unit', reason: 'E1 release rows must carry their component version into the server page without inventing a frozen preview.',
}, () => {
  assert.deepEqual(initialServerVersions(), {})
  assert.deepEqual(initialServerVersions({ componentId: 'control-host', version: '1.2.3' }), { 'control-host': '1.2.3' })
})

caseTest('Control server page derives target selection, blocked previews and same-version changes', {
  category: 'unit', reason: 'C: the row model must preserve older-version selection and permit a same-version artifact change without inventing a target.',
}, () => {
  const components = [
    { id: 'control-host', version: '1.0.0', health: 'healthy', dependents: [], deployments: [{ status: 'ready', parentPhase: 'revoked' }] },
    { id: 'same-version', version: '2.0.0', health: 'healthy', dependents: [], deployments: [] },
    { id: 'blocked-host', version: '3.0.0', health: 'healthy', dependents: [], deployments: [] },
    { id: 'missing-host', version: 'unavailable', health: 'critical', lastError: 'identity failed', dependents: [], deployments: [] },
  ]
  const releases = [
    { componentId: 'control-host', version: '2.0.0' }, { componentId: 'control-host', version: '1.0.0' },
    { componentId: 'same-version', version: '2.0.0' }, { componentId: 'blocked-host', version: '4.0.0' },
  ]
  const options = [
    { componentId: 'control-host', currentVersion: '1.0.0', targetVersion: '2.0.0', status: 'available' as const },
    { componentId: 'same-version', currentVersion: '2.0.0', targetVersion: '2.0.0', status: 'available' as const },
    { componentId: 'blocked-host', currentVersion: '3.0.0', targetVersion: '4.0.0', status: 'blocked' as const, reason: 'blocked by dependency', blockers: [{ nodeName: 'node-a', reason: 'range' }] },
    { componentId: 'missing-host', currentVersion: 'unavailable', status: 'unavailable' as const, reason: '发布目录没有可用目标版本' },
  ]
  const rows = serverRows(components, releases, options, { catalogReady: true, optionsStatus: 'ready' })
  const control = rows.find(row => row.id === 'control-host')!
  assert.deepEqual(control.versions, ['2.0.0', '1.0.0'])
  assert.equal(control.selectedTarget, '2.0.0')
  assert.equal(control.canPreview, true)
  assert.equal(control.statusLabel, '可升级')
  assert.equal(control.stageLabel, '已撤回 · Host 取消中')
  assert.equal(rows.find(row => row.id === 'same-version')!.sameVersionChange, true)
  const blocked = rows.find(row => row.id === 'blocked-host')!
  assert.equal(blocked.canPreview, true)
  assert.equal(blocked.previewLabel, '查看阻塞预览')
  assert.match(blocked.statusLabel, /blocked by dependency/)
  const missing = rows.find(row => row.id === 'missing-host')!
  assert.equal(missing.unavailableReason, 'identity failed')
  assert.equal(missing.canPreview, false)
  assert.equal(missing.selectedTarget, '')
})

caseTest('Control server page preserves catalog failure, missing checks, older targets and same-version changes', {
  category: 'unit', reason: 'C/D: replacing the legacy renderer must retain the four protections for failed catalogs, partial option reads, older published targets and artifact-only changes.',
}, () => {
  const failed = serverRows([{ id: 'control-host', version: '1.0.0', health: 'healthy', dependents: [], deployments: [] }], [], [], { catalogReady: false, optionsStatus: 'failed' })
  assert.equal(failed[0]!.statusLabel, '升级条件检查失败')
  assert.equal(failed[0]!.versions.length, 0)
  assert.equal(failed[0]!.canPreview, false)
  assert.deepEqual(serverSummary(failed, 'failed'), { total: 1, upgradable: 0, blocked: 0, state: 'failed' })

  const partial = serverRows([
    { id: 'one', version: '1.0.0', health: 'healthy', dependents: [], deployments: [] },
    { id: 'two', version: '1.0.0', health: 'healthy', dependents: [], deployments: [] },
  ], [{ componentId: 'one', version: '2.0.0' }], [{ componentId: 'one', targetVersion: '2.0.0', status: 'available' }], { catalogReady: true, optionsStatus: 'ready' })
  assert.equal(partial.find(row => row.id === 'two')!.hasOption, false)
  assert.deepEqual(serverSummary(partial, 'ready'), { total: 2, upgradable: 1, blocked: 0, state: 'partial' })

  const older = serverRows([{ id: 'control-host', version: '2.0.0', health: 'healthy', dependents: [], deployments: [] }],
    [{ componentId: 'control-host', version: '2.0.0' }, { componentId: 'control-host', version: '1.0.0' }],
    [{ componentId: 'control-host', targetVersion: '1.0.0', status: 'available' }], { catalogReady: true, optionsStatus: 'ready' })
  assert.equal(older[0]!.selectedTarget, '1.0.0')
  assert.equal(older[0]!.canPreview, true)

  const same = serverRows([{ id: 'same-version', version: '2.0.0', health: 'healthy', dependents: [], deployments: [] }],
    [{ componentId: 'same-version', version: '2.0.0' }],
    [{ componentId: 'same-version', targetVersion: '2.0.0', status: 'available' }], { catalogReady: true, optionsStatus: 'ready' })
  assert.equal(same[0]!.sameVersionChange, true)
  assert.equal(same[0]!.canPreview, true)
})

caseTest('Control server page summarizes unknown checks and counts server targets in task totals', {
  category: 'unit', reason: 'C: partial option data must remain visibly unknown and task counts must not use the client-only denominator.',
}, () => {
  const rows = serverRows([
    { id: 'one', version: '1.0.0', health: 'healthy', dependents: [], deployments: [] },
    { id: 'two', version: '1.0.0', health: 'healthy', dependents: [], deployments: [] },
  ], [{ componentId: 'one', version: '2.0.0' }], [{ componentId: 'one', targetVersion: '2.0.0', status: 'available' }], { catalogReady: true, optionsStatus: 'ready' })
  assert.deepEqual(serverSummary(rows, 'ready'), { total: 2, upgradable: 1, blocked: 0, state: 'partial' })
  assert.deepEqual(serverSummary(rows, 'loading'), { total: 2, upgradable: 0, blocked: 0, state: 'loading' })
  const summary = { outcome: 'running', active: true, server: { phase: 'completed' }, clients: { total: 4, counts: { completed: 2, preparing: 2 } } }
  assert.deepEqual(deploymentTaskCounts(summary), { total: 5, completed: 3, pendingConfirmation: 0, running: 2, failed: 0, rolledBack: 0, cancelled: 0, notStarted: 0 })
  assert.deepEqual(deploymentTaskCounts({ ...summary, targets: { total: 9, completed: 8, pendingConfirmation: 1, running: 0, failed: 0, rolledBack: 0, cancelled: 0, notStarted: 0 } }),
    { total: 9, completed: 8, pendingConfirmation: 1, running: 0, failed: 0, rolledBack: 0, cancelled: 0, notStarted: 0 })
  assert.equal(deploymentOutcomeLabel('running'), '进行中')
  assert.equal(deploymentOutcomeLabel('partial'), '部分完成')
})

caseTest('Control server page exposes rollback only for a matching catalog archive', {
  category: 'unit', reason: 'C: a previous version label alone must not become a rollback action without its exact archive digest.',
}, () => {
  const rows = serverRows([
    { id: 'service-a', type: 'feature', version: '2.0.0', health: 'healthy', previousVersion: '1.0.0', previousSha256: 'b'.repeat(64), dependents: [], deployments: [] },
    { id: 'service-b', type: 'feature', version: '2.0.0', health: 'healthy', previousVersion: '1.0.0', previousSha256: 'c'.repeat(64), dependents: [], deployments: [] },
    { id: 'service-c', type: 'feature', version: '2.0.0', health: 'healthy', previousVersion: '1.0.0', dependents: [], deployments: [] },
    { id: 'business-host', type: 'platform', version: '2.0.0', health: 'healthy', previousVersion: '1.0.0', previousSha256: 'd'.repeat(64), dependents: [], deployments: [] },
  ], [
    { componentId: 'service-a', version: '1.0.0', sha256: 'b'.repeat(64) },
    { componentId: 'service-b', version: '1.0.0', sha256: 'e'.repeat(64) },
    { componentId: 'business-host', version: '1.0.0', sha256: 'd'.repeat(64) },
  ], [], { catalogReady: true, optionsStatus: 'ready' })
  assert.deepEqual(rows.find(row => row.id === 'service-a')!.rollback, { version: '1.0.0', sha256: 'b'.repeat(64), enabled: true })
  assert.equal(rows.find(row => row.id === 'service-b')!.rollback?.enabled, false)
  assert.equal(rows.find(row => row.id === 'service-b')!.rollback?.reason, '目录中缺少可恢复版本')
  assert.equal(rows.find(row => row.id === 'service-c')!.rollback?.reason, '未报告归档摘要')
  assert.equal(rows.find(row => row.id === 'business-host')!.rollback?.reason, '平台 Host 不支持此处恢复')
  assert.equal(deploymentOutcomeLabel('rolled-back'), '已回退到原版本')
  assert.equal(deploymentOutcomeLabel('recovered'), '升级失败，已回退到原版本')
})

caseTest('Control server page disables per-component preview when the current identity is unavailable', {
  category: 'unit', reason: 'C: a catalog target must not make an unavailable platform Host look previewable.',
}, () => {
  const rows = serverRows([
    { id: 'control-host', type: 'platform', version: 'unavailable', health: 'critical', lastError: 'identity unavailable', dependents: [], deployments: [] },
  ], [{ componentId: 'control-host', version: '1.2.0' }], [
    { componentId: 'control-host', targetVersion: '1.2.0', status: 'unavailable', reason: 'Host identity unavailable' },
  ], { catalogReady: true, optionsStatus: 'ready' })
  assert.equal(rows[0].canPreview, false)
  assert.equal(rows[0].previewDisabledReason, 'identity unavailable')
})

caseTest('Control server page disables all-server preview when platform Host identity is unavailable', {
  category: 'unit', reason: 'C: an unavailable Control or Business Host must not expose an all-server preview action that can only fail.',
}, () => {
  const rows = serverRows([
    { id: 'control-host', type: 'platform', version: 'unavailable', health: 'critical', lastError: 'identity unavailable', dependents: [], deployments: [] },
    { id: 'service-a', type: 'feature', version: '1.0.0', health: 'healthy', dependents: [], deployments: [] },
  ], [], [], { catalogReady: true, optionsStatus: 'ready' })
  assert.deepEqual(allServerPreviewAvailability(rows, true), { enabled: false, reason: '平台 Host 身份不可用：control-host' })
  assert.deepEqual(allServerPreviewAvailability([rows[1]!], true), { enabled: true })
  assert.deepEqual(allServerPreviewAvailability([rows[1]!], false), { enabled: false, reason: '发布目录未就绪' })
})

const clientNode = (id: string, hostname: string, options: { productVersion?: string; health?: string; platform?: string; lastSeenAt?: string; accountUsername?: string; components?: Array<{ id: string; version: string }> } = {}) => ({
  ...(options.productVersion ? { productVersion: { version: options.productVersion, status: 'verified', differences: [] } } : {}),
  id, userId: `user-${id}`, hostname, platform: options.platform ?? 'linux', lastSeenAt: options.lastSeenAt ?? '2026-01-01T00:00:00.000Z',
  health: options.health ?? 'healthy', ...(options.accountUsername ? { accountUsername: options.accountUsername } : {}),
  components: (options.components ?? [{ id: 'client-core', version: '1.0.0' }]).map(component => ({ ...component, type: 'platform', health: 'healthy' })),
}) as never

const clientNodes = [
  clientNode('n1', 'Alpha', { productVersion: '3.9.0', accountUsername: 'alice', lastSeenAt: '2026-01-03T00:00:00.000Z', components: [{ id: 'client-core', version: '1.10.0' }, { id: 'plugin-a', version: '2.0.0' }] }),
  clientNode('n2', 'beta', { lastSeenAt: '2026-01-02T00:00:00.000Z', components: [{ id: 'client-core', version: '1.9.0' }] }),
  clientNode('n3', 'Gamma', { productVersion: '3.10.0', health: 'offline', platform: 'darwin', accountUsername: 'carol', lastSeenAt: '2026-01-01T00:00:00.000Z', components: [{ id: 'client-core', version: '2.0.0' }] }),
]

const clientQuery = (patch: Partial<ClientQuery> = {}): ClientQuery => ({
  q: '', health: '', platform: '', version: '', page: 1, pageSize: 20, sortKey: 'hostname', sortDirection: 'asc', ...patch,
})

caseTest('Control client data adapter validates fleet and group projections and forwards cancellation', {
  category: 'unit', reason: 'D: the React client page must not render invented fleet or group facts from malformed responses.',
}, async () => {
  const signal = new AbortController().signal
  const calls: Array<{ path: string; init?: RequestInit }> = []
  const api = createClientDataApi({
    async request<T>(path: string, init?: RequestInit) {
      calls.push({ path, init })
      if (path === '/api/nodes') return clientNodes as T
      if (path === '/api/groups') return [{ id: 'g1', name: 'Group', ownerUserId: 'u1', createdAt: '2026-01-01T00:00:00.000Z', memberCount: 1, clientCount: 1, onlineClientCount: 1, offlineClientCount: 0, unboundMemberCount: 0, nodeIds: ['n1'] }] as T
      if (path === '/api/nodes/n1/revoke') return undefined as T
      throw new Error(`unexpected ${path}`)
    },
  })
  assert.equal((await api.nodes(signal)).length, 3)
  assert.equal((await api.groups(signal))[0]!.nodeIds![0], 'n1')
  await api.revoke('n1', signal)
  assert.equal(calls[0]!.init?.signal, signal)
  assert.equal(calls[1]!.path, '/api/groups')
  assert.equal(calls[2]!.init?.method, 'POST')
  const malformed = createClientDataApi({ async request<T>() { return [{ id: 'missing-fields' }] as T } })
  await assert.rejects(() => malformed.nodes(), /invalid client nodes/)
  await assert.rejects(() => malformed.groups(), /invalid client groups/)
})

caseTest('Control client list filters by fleet, account, component and version without inventing matches', {
  category: 'unit', reason: 'D: list filters must share one query across name, ID, account, components and version.',
}, () => {
  assert.deepEqual(filterClients(clientNodes, clientQuery({ q: 'alice' })).map(row => row.node.id), ['n1'])
  assert.deepEqual(filterClients(clientNodes, clientQuery({ q: 'plugin-a' })).map(row => row.node.id), ['n1'])
  assert.deepEqual(filterClients(clientNodes, clientQuery({ q: '2.0.0' })).map(row => row.node.id), ['n1', 'n3'])
  assert.deepEqual(filterClients(clientNodes, clientQuery({ health: 'offline' })).map(row => row.node.id), ['n3'])
  assert.deepEqual(filterClients(clientNodes, clientQuery({ platform: 'darwin' })).map(row => row.node.id), ['n3'])
  assert.deepEqual(filterClients(clientNodes, clientQuery({ version: '1.10.0' })).map(row => row.node.id), ['n1'])
})

caseTest('Control client list sorts versions with release precedence and keeps unknown values last', {
  category: 'unit', reason: 'D: fleet sorting must not use lexical version order or move missing accounts/versions to the front.',
}, () => {
  const rows = filterClients(clientNodes, clientQuery())
  assert.deepEqual(filterClients(clientNodes, clientQuery({ version: '3.10.0' })).map(row => row.node.id), ['n3'])
  assert.equal(rows[1]!.productVersion, '', 'Core version does not establish application identity')
  assert.deepEqual(sortClients(rows, 'productVersion', 'desc').map(row => row.node.id), ['n3', 'n1', 'n2'])
  assert.deepEqual(sortClients(rows, 'accountUsername', 'asc').map(row => row.node.id), ['n1', 'n3', 'n2'])
  assert.deepEqual(sortClients(rows, 'lastSeenAt', 'desc').map(row => row.node.id), ['n1', 'n2', 'n3'])
  assert.deepEqual(sortClients(rows, 'hostname', 'desc').map(row => row.node.id), ['n3', 'n2', 'n1'])
})

caseTest('Control client page clamps pagination and reports page, other-page and hidden selections separately', {
  category: 'unit', reason: 'D: selection counts must not silently widen a page selection or discard filtered-out IDs.',
}, () => {
  const page = clientPage(clientNodes, clientQuery({ page: 99, pageSize: 2 }))
  assert.equal(page.page, 2)
  assert.equal(page.pageCount, 2)
  assert.deepEqual(page.items.map(row => row.node.id), ['n3'])
  const summary = clientSelectionSummary(new Set(['n1', 'n3']), page.items.length ? filterClients(clientNodes, clientQuery()) : [], [page.items[0]!])
  assert.deepEqual(summary, { page: 1, otherPages: 1, hidden: 0, total: 2 })
  assert.deepEqual(clientSelectionSummary(new Set(['n1', 'missing']), filterClients(clientNodes, clientQuery({ health: 'healthy' })), []),
    { page: 0, otherPages: 1, hidden: 1, total: 2 })
})

caseTest('Control client workspace resolves node, batch and group context without falling back to the first client', {
  category: 'unit', reason: 'D: invalid node/group links must stay unavailable and a group must expose missing members explicitly.',
}, () => {
  const groups = [{ id: 'g1', name: 'Group', ownerUserId: 'u1', createdAt: '2026-01-01T00:00:00.000Z', memberCount: 2, clientCount: 2, onlineClientCount: 1, offlineClientCount: 1, unboundMemberCount: 0, nodeIds: ['n1', 'missing'] }]
  const group = clientContext(clientNodes as never, groups, { nodes: [], group: 'g1', tab: 'overview' })
  assert.equal(group.kind, 'ready')
  assert.deepEqual(group.nodes.map(node => node.id), ['n1'])
  assert.deepEqual(group.missing, ['missing'])
  assert.equal(group.group?.name, 'Group')
  assert.equal(clientContext(clientNodes as never, groups, { nodes: [], node: 'missing', tab: 'overview' }).kind, 'unavailable')
  assert.equal(clientContext(clientNodes as never, groups, { nodes: [], node: 'n2', tab: 'overview' }).nodes[0]!.hostname, 'beta')
  assert.deepEqual(clientContext(clientNodes as never, groups, { nodes: ['n1', 'n3'], tab: 'overview' }).nodes.map(node => node.id), ['n1', 'n3'])
  assert.equal(clientContext(clientNodes as never, groups, { nodes: [], tab: 'overview' }).kind, 'empty')
})

caseTest('Control client update API keeps selection, preview, authorization and record queries on the frozen identity', {
  category: 'unit', reason: 'D: the React push flow must not resend group identity after selection, invent owner fields or accept malformed task rows.',
}, async () => {
  const signal = new AbortController().signal
  const result = {
    id: 'a'.repeat(64), ownerUserId: 'u1', createdAt: '2026-01-01T00:00:00.000Z', releaseSnapshotId: 'b'.repeat(64), catalogRevision: 'c'.repeat(64),
    selection: { requestKey: 'd'.repeat(64), requestExpiresAt: '2026-01-01T01:00:00.000Z', nodeIds: ['n1'], targets: [] },
    releases: [], outcome: 'preview', devices: [{ nodeId: 'n1', status: 'preview' }],
  }
  const calls: Array<{ path: string; body?: Record<string, unknown>; method?: string; signal?: AbortSignal | null }> = []
  const api = createClientUpdatesApi({
    async request<T>(path: string, init?: RequestInit) {
      calls.push({ path, method: init?.method, signal: init?.signal, ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}) })
      if (path === '/api/deployments/client-update-selection') return { nodeIds: ['n1'], targets: [], installedOnly: true } as T
      if (path === '/api/deployments/client-updates') return [result] as T
      if (path === '/api/deployments/client-update-preview') return result as T
      if (path === '/api/deployments/client-update') return { ...result, authorizedAt: '2026-01-01T00:00:00.000Z', outcome: 'pending' } as T
      throw new Error(`unexpected ${path}`)
    },
  })
  const frozen = await api.select({ groupId: 'g1', targets: [], allLatest: true }, signal)
  assert.deepEqual(frozen, { nodeIds: ['n1'], targets: [], installedOnly: true })
  const input = newClientUpdateRequest(frozen)
  assert.match(input.requestKey, /^[a-f0-9]{64}$/)
  assert.ok(Date.parse(input.requestExpiresAt) > Date.now())
  assert.equal((await api.preview(input, signal)).ownerUserId, 'u1')
  assert.equal((await api.run(result.id, true, signal)).outcome, 'pending')
  assert.equal((await api.list(signal))[0]!.id, result.id)
  assert.deepEqual(calls[0]!.body, { groupId: 'g1', targets: [], allLatest: true })
  assert.deepEqual(calls[1]!.body, { ...frozen, requestKey: input.requestKey, requestExpiresAt: input.requestExpiresAt })
  assert.equal(calls[2]!.body?.start, true)
  assert.equal(calls[2]!.path, '/api/deployments/client-update')
  assert.equal(calls[0]!.signal, signal)
  await assert.rejects(createClientUpdatesApi({ async request<T>() { return [{ id: 'bad' }] as T } }).list(), /invalid client update/)
})

caseTest('Control client push summary counts projected device status and labels late reports separately', {
  category: 'unit', reason: 'D: a superseded device that prepared earlier must not be counted as awaiting restart, and its late report must stay a separate receipt instead of current progress.',
}, () => {
  const devices = [
    { nodeId: 'n1', status: 'superseded' as const, preparedAt: '2026-01-01T00:01:00.000Z', staleReport: { phase: 'applied' as const, receivedAt: '2026-01-01T00:05:00.000Z' } },
    { nodeId: 'n2', status: 'prepared' as const, preparedAt: '2026-01-01T00:02:00.000Z' },
    { nodeId: 'n3', status: 'applied' as const, preparedAt: '2026-01-01T00:03:00.000Z', appliedAt: '2026-01-01T00:04:00.000Z' },
    { nodeId: 'n4', status: 'failed' as const, error: 'installation failed' },
    { nodeId: 'n5', status: 'rejected' as const, error: 'download budget' },
  ]
  assert.deepEqual(clientUpdateSummary({ devices }), { devices: 5, waiting: 0, awaitingRestart: 1, applying: 0, applied: 1, alreadyTarget: 0, superseded: 1, failed: 2 })
  assert.deepEqual(clientUpdateSummary({ devices: [{ nodeId: 'applying', status: 'applying' as const }] }), { devices: 1, waiting: 0, awaitingRestart: 0, applying: 1, applied: 0, alreadyTarget: 0, superseded: 0, failed: 0 })
  assert.match(staleReportText(devices[0]!.staleReport!), /^已被新目标替换后的迟到报告：已生效 · .+\d$/)
  assert.match(staleReportText({ phase: 'rolled-back', receivedAt: '2026-01-01T00:05:00.000Z' }), /^已被新目标替换后的迟到报告：已回退到原版本 · /)
})

caseTest('Control client push and operation progress announce compact counts without volatile fields', {
  category: 'unit', reason: 'F: live regions must announce one compact count change, never timestamps, device identifiers or an entire table on each poll.',
}, () => {
  const devices = [
    { nodeId: 'n1', status: 'preview' as const },
    { nodeId: 'n2', status: 'pending' as const },
    { nodeId: 'n3', status: 'preparing' as const },
    { nodeId: 'n4', status: 'applying' as const },
    { nodeId: 'n5', status: 'prepared' as const, preparedAt: '2026-01-01T00:02:00.000Z' },
    { nodeId: 'n6', status: 'applied' as const, preparedAt: '2026-01-01T00:03:00.000Z', appliedAt: '2026-01-01T00:04:00.000Z' },
    { nodeId: 'n7', status: 'already-target' as const },
    { nodeId: 'n8', status: 'failed' as const, error: 'installation failed' },
    { nodeId: 'n9', status: 'superseded' as const, preparedAt: '2026-01-01T00:01:00.000Z' },
    { nodeId: 'n10', status: 'rejected' as const, error: 'download budget' },
  ]
  assert.equal(clientUpdateProgress({ devices }),
    '推送进度：共 10 台，待处理 3 台，已推送待重启 1 台，重启生效中 1 台，已生效 1 台，已是目标版本 1 台，已被新目标替换 1 台，失败、回退、取消或不可推送 2 台。')
  assert.equal(clientUpdateProgress({ devices: devices.map(device => ({
    ...device, preparedAt: '2026-12-31T23:59:59.000Z', appliedAt: '2026-12-31T23:59:59.000Z',
  })) }), clientUpdateProgress({ devices }), 'volatile timestamps must not change the announcement')
  const batch = { id: 'b1', createdAt: '2026-01-01T00:00:00.000Z', kind: 'diagnose' as const,
    accepted: [{ nodeId: 'n1', operationId: 'op1' }, { nodeId: 'n2', operationId: 'op2' }],
    rejected: [{ nodeId: 'n3', reason: 'client-revoked' }] }
  const operations = [
    { id: 'op1', nodeId: 'n1', kind: 'diagnose' as const, createdAt: '2026-01-01T00:00:00.000Z', status: 'succeeded' as const,
      completedAt: '2026-01-01T00:01:00.000Z', result: { pid: 42 } },
    { id: 'op2', nodeId: 'n2', kind: 'diagnose' as const, createdAt: '2026-01-01T00:00:00.000Z', status: 'pending' as const },
  ]
  const secondBatch = { id: 'b2', createdAt: '2026-01-01T00:02:00.000Z', kind: 'refresh-state' as const,
    accepted: [{ nodeId: 'n4', operationId: 'op4' }, { nodeId: 'n5', operationId: 'op5' }, { nodeId: 'n6', operationId: 'op6' }],
    rejected: [{ nodeId: 'n7', reason: 'offline' }] }
  const secondOperations = [
    { id: 'op4', nodeId: 'n4', kind: 'refresh-state' as const, createdAt: '2026-01-01T00:02:00.000Z', status: 'succeeded' as const,
      completedAt: '2026-01-01T00:03:00.000Z' },
    { id: 'op5', nodeId: 'n5', kind: 'refresh-state' as const, createdAt: '2026-01-01T00:02:00.000Z', status: 'failed' as const,
      completedAt: '2026-01-01T00:03:00.000Z', error: 'timeout' },
    { id: 'op6', nodeId: 'n6', kind: 'refresh-state' as const, createdAt: '2026-01-01T00:02:00.000Z', status: 'indeterminate' as const,
      completedAt: '2026-01-01T00:03:00.000Z' },
  ]
  const history = operationHistory([batch, secondBatch], [...operations, ...secondOperations])
  assert.equal(operationCountsText(history[0]!.counts), '受理 3 · 成功 1 · 失败 1 · 结果未知 1 · 未接受 1')
  assert.equal(operationProgress(history), '操作进度（全部批次）：受理 5 个，待处理 1 个，成功 2 个，失败 1 个，结果未知 1 个，未接受 2 个。')
  const acceptedOnly = operationHistory([{ ...batch, id: 'b3', accepted: [{ nodeId: 'n8', operationId: 'op8' }], rejected: [] }], [])
  assert.equal(operationCountsText(acceptedOnly[0]!.counts), '受理 1 · 待处理 1')
  assert.equal(operationProgress(acceptedOnly), '操作进度（全部批次）：受理 1 个，待处理 1 个。')
  assert.equal(operationProgress([]), '操作进度（全部批次）：暂无操作。')
  assert.equal(operationProgress(operationHistory([{ ...batch, id: 'b4', accepted: [], rejected: [] }], [])), '操作进度（全部批次）：暂无操作。')
})

caseTest('operation history indexes each operation once per refresh across batches', {
  category: 'unit', reason: 'Counts identity reads independently of CPU speed and verifies fresh results, rejected nodes and pending batch receipts.',
}, () => {
  let reads = 0
  const createdAt = '2026-01-01T00:00:00.000Z'
  const operations = Array.from({ length: 32 }, (_, index) => ({
    get id() { reads++; return `op-${index}` },
    nodeId: `node-${index}`, kind: 'diagnose' as const, createdAt, status: 'pending' as const,
  }))
  const batches = operations.map((operation, index) => ({
    id: `batch-${index}`, kind: operation.kind, createdAt,
    accepted: [{ nodeId: operation.nodeId, operationId: `op-${index}` }, { nodeId: 'other', operationId: 'awaiting' }],
    rejected: [{ nodeId: 'offline', reason: 'offline' }],
  }))
  const history = operationHistory(batches, operations)
  assert.equal(reads, operations.length)
  assert.equal(history.length, batches.length)
  for (const entry of history) assert.deepEqual(entry.rows.map(row => row.status), ['pending', 'accepted', 'rejected'])
  const updated = operationHistory(batches, [{ ...operations[0]!, status: 'succeeded' }])
  assert.equal(updated[0]!.counts.succeeded, 1)
  assert.equal(updated[1]!.counts.accepted, 2)
  assert.equal(history[0]!.counts.pending, 1)
})

caseTest('Control operations API and model keep accepted receipts separate from final node outcomes', {
  category: 'unit', reason: 'D5: a batch acceptance is not execution completion; rejected targets and diagnostic result fields must remain visible.',
}, async () => {
  const operation = { id: 'op1', nodeId: 'n1', kind: 'diagnose' as const, createdAt: '2026-01-01T00:00:00.000Z', status: 'succeeded' as const,
    completedAt: '2026-01-01T00:01:00.000Z', result: { pid: 42, platform: 'linux' } }
  const remoteLogOp = { id: 'op2', nodeId: 'n1', kind: 'collect-remote-logs' as const, endpointId: 'remote-dev-1', status: 'succeeded' as const, createdAt: '2026-01-01T00:02:00.000Z',
    completedAt: '2026-01-01T00:02:05.000Z', result: { endpointId: 'remote-dev-1', objectKey: 'logs/op2.jsonl.gz', sizeBytes: 128, sha256: 'a'.repeat(64) } }
  const batch = { id: 'b1', createdAt: '2026-01-01T00:00:00.000Z', kind: 'diagnose' as const,
    accepted: [{ nodeId: 'n1', operationId: 'op1' }], rejected: [{ nodeId: 'n2', reason: 'client-revoked' }] }
  const calls: Array<{ path: string; body?: Record<string, unknown> }> = []
  const api = createOperationsApi({
    async request<T>(path: string, init?: RequestInit) {
      calls.push({ path, ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}) })
      if (path === '/api/operations') return [operation, remoteLogOp] as T
      if (path === '/api/operation-batches' && !init?.method) return [batch] as T
      if (path === '/api/operation-batches') return batch as T
      if (path === '/api/operations/op1/log-download-url') return { operationId: 'op1', nodeId: 'n1', downloadUrl: 'https://obs.example/logs.jsonl.gz', expiresAt: '2026-01-01T00:05:00.000Z', contentType: 'application/gzip', sizeBytes: 128, sha256: 'a'.repeat(64) } as T
      throw new Error(`unexpected ${path}`)
    },
  })
  assert.deepEqual(await api.list(), [operation, remoteLogOp])
  assert.deepEqual(await api.batches(), [batch])
  const requestId = newOperationRequestId()
  assert.match(requestId, /^[0-9a-f-]{36}$/)
  assert.deepEqual(await api.create({ requestId, selection: { nodeIds: ['n1', 'n2'] }, kind: 'diagnose' }), batch)
  assert.deepEqual(calls[2]!.body, { requestId, selection: { nodeIds: ['n1', 'n2'] }, kind: 'diagnose' })
  const downloadUrl = await api.logDownloadUrl('op1')
  assert.equal(downloadUrl.downloadUrl, 'https://obs.example/logs.jsonl.gz')
  assert.equal(operationKindLabels['collect-logs'], '拉取本地日志')
  assert.equal(operationKindLabels['collect-remote-logs'], '拉取无头设备日志')
  const rows = batchRows(batch, [operation, remoteLogOp])
  assert.deepEqual(rows.map(row => row.status), ['succeeded', 'rejected'])
  assert.deepEqual(operationCounts(rows), { accepted: 0, pending: 0, succeeded: 1, failed: 0, indeterminate: 0, rejected: 1 })
  assert.deepEqual(diagnosticFields(operation.result), [{ key: 'pid', value: 42 }, { key: 'platform', value: 'linux' }])
  assert.equal(operationHistory([batch], [operation, remoteLogOp])[0]!.counts.succeeded, 1)
  await assert.rejects(createOperationsApi({ async request<T>() { return [{ id: 'bad' }] as T } }).list(), /invalid operations/)
  await assert.rejects(createOperationsApi({ async request<T>() { return [{ ...batch, kind: 'collect-remote-logs' }] as T } }).batches(), /invalid operation batches/)
})

caseTest('Control evidence and Trace models merge node-scoped gaps without inventing totals or complete spans', {
  category: 'unit', reason: 'D5: node fan-out evidence must preserve truncation/unknown completeness and orphan spans explicitly.',
}, async () => {
  const problem = (nodeId: string, status: 'open' | 'recovered', lastSeenAt: string, count: number) => ({
    fingerprint: 'fp1', name: 'boot.failed', componentId: 'client-core', error: 'failed', count, nodeIds: [nodeId], versions: ['1.0.0'],
    firstSeenAt: '2026-01-01T00:00:00.000Z', lastSeenAt, latestOperationId: `op-${nodeId}`, latestTraceId: `trace-${nodeId}`, status,
    lifecycle: status === 'recovered' ? 'recovered' as const : 'new' as const,
    impact: { affectedBusinessInstances: 1, affectedNodes: 1, participatingNodes: 1, nodeRatio: 1,
      features: [], versions: [], recurrenceCount: 0 },
  })
  const record = (spanId: string, parentSpanId: string | undefined, status: 'ok' | 'error' = 'ok') => ({
    traceId: 'trace1', spanId, ...(parentSpanId ? { parentSpanId } : {}), name: `span-${spanId}`, startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:01.000Z', status, nodeId: 'n1', componentId: 'client-core', version: '1.0.0',
  })
  const calls: string[] = []
  const api = createEvidenceApi({
    async request<T>(path: string) {
      calls.push(path)
      if (path.includes('/problems')) return evidenceEnvelope([problem('n1', 'open', '2026-01-01T01:00:00.000Z', 2)]) as T
      if (path.includes('/operations')) return evidenceEnvelope<unknown>([], { scope: { fleet: false, nodeId: 'n1' } }) as T
      return { records: [record('a', undefined), record('b', 'a'), record('c', 'missing', 'error')], limit: 50, truncated: true,
        observedAt: '2026-01-01T02:00:00.000Z', completeness: 'unknown' } as T
    },
  })
  const problems = await api.problems('n1')
  assert.equal(problems.items[0]!.fingerprint, 'fp1')
  assert.equal(problems.total, 1)
  assert.equal(problems.truncated, false)
  assert.deepEqual(problems.scope, { fleet: false, nodeId: 'n1' })
  assert.equal((await api.operations('n1')).items.length, 0)
  assert.equal((await api.telemetry({ nodeId: 'n1', limit: 50 })).truncated, true)
  assert.equal(calls[2], '/api/telemetry/query?nodeId=n1&limit=50')

  const totals = mergeEvidenceTotals([
    evidenceEnvelope([problem('n1', 'open', '2026-01-01T01:00:00.000Z', 2)], { observedAt: '2026-01-01T02:00:00.000Z' }),
    evidenceEnvelope([problem('n2', 'recovered', '2026-01-01T03:00:00.000Z', 1)], { observedAt: '2026-01-01T01:00:00.000Z', total: 2, truncated: true, scope: { fleet: false, nodeId: 'n2' } }),
  ])
  assert.equal(totals!.total, 3, 'operation totals keep summing per-node totals')
  assert.equal(totals!.reportedTotal, 3)
  assert.equal(totals!.truncated, true)
  assert.equal(totals!.observedAt, '2026-01-01T01:00:00.000Z')
  assert.deepEqual(totals!.scopes, [{ fleet: false, nodeId: 'n1' }, { fleet: false, nodeId: 'n2' }])
  assert.equal(mergeEvidenceTotals([]), undefined, 'no successful envelope means no integrity claim')
  assert.equal(mergeProblemTotals([], 0), undefined)
  assert.equal(evidenceScopeLabel({ fleet: false, nodeId: 'n1', status: 'failed' }), '节点 n1 · 状态 failed')
  assert.equal(evidenceScopeLabel({ fleet: true }), '全部可见节点')

  const duplicateProblems = mergeProblems([[problem('n1', 'open', '2026-01-01T01:00:00.000Z', 2)], [problem('n2', 'recovered', '2026-01-01T03:00:00.000Z', 1)]])
  const problemTotals = mergeProblemTotals([
    evidenceEnvelope([problem('n1', 'open', '2026-01-01T01:00:00.000Z', 2)]),
    evidenceEnvelope([problem('n2', 'recovered', '2026-01-01T03:00:00.000Z', 1)], { scope: { fleet: false, nodeId: 'n2' } }),
  ], duplicateProblems.length)
  assert.equal(duplicateProblems.length, 1)
  assert.equal(problemTotals!.total, 1, 'a shared fingerprint is one displayed problem, not the summed per-node total')
  assert.equal(problemTotals!.reportedTotal, 2, 'server per-node totals stay available without driving the display total')
  assert.equal(problemTotals!.truncated, false)
  const truncatedProblems = mergeProblemTotals([
    evidenceEnvelope([problem('n1', 'open', '2026-01-01T01:00:00.000Z', 2)], { total: 2, truncated: true }),
  ], 1)
  assert.equal(truncatedProblems!.total, 1)
  assert.equal(truncatedProblems!.truncated, true, 'any envelope truncation still marks the merged problem list truncated')

  const merged = mergeProblems([[problem('n1', 'open', '2026-01-01T01:00:00.000Z', 2)], [problem('n2', 'recovered', '2026-01-01T03:00:00.000Z', 1)]])
  assert.equal(merged[0]!.count, 3)
  assert.equal(merged[0]!.latestTraceId, 'trace-n2')
  assert.deepEqual(merged[0]!.nodeIds, ['n1', 'n2'])
  assert.equal(merged[0]!.status, 'open')
  assert.equal(merged[0]!.latestOperationId, 'op-n2')
  const telemetry = mergeTelemetry([
    { records: [record('a', undefined)], limit: 50, truncated: false, observedAt: '2026-01-01T02:00:00.000Z', completeness: 'unknown' },
    { records: [record('a', undefined), record('b', 'a'), record('c', 'missing', 'error')], limit: 100, truncated: true, observedAt: '2026-01-01T01:00:00.000Z', completeness: 'unknown' },
  ])
  assert.equal(telemetry.records.length, 3)
  const sameSpan = record('a', undefined)
  const event = { ...sameSpan, kind: 'event' as const, name: 'diagnostic.event' }
  const distinct = mergeTelemetry([{ records: [sameSpan, event, event, { ...sameSpan, nodeId: 'other' }],
    limit: 50, truncated: false, observedAt: sameSpan.endedAt, completeness: 'unknown' }])
  assert.equal(distinct.records.length, 3, 'fan-out deduplicates identical evidence only, preserving events and distinct emitters')
  assert.equal(telemetry.truncated, true)
  assert.equal(telemetry.observedAt, '2026-01-01T01:00:00.000Z')
  const groups = groupTraces(telemetry.records)
  assert.equal(groups[0]!.spans.length, 3)
  assert.equal(groups[0]!.orphan, true)
  assert.deepEqual(spanRows(groups[0]!).map(row => [row.span.spanId, row.depth, row.orphan]), [['a', 0, false], ['b', 1, false], ['c', 0, true]])
  await assert.rejects(createEvidenceApi({ async request<T>() { return [{ bad: true }] as T } }).problems('n1'), /invalid evidence problems/)
  await assert.rejects(createEvidenceApi({ async request<T>() { return evidenceEnvelope([problem('n1', 'open', '2026-01-01T01:00:00.000Z', 2)], { scope: undefined as never }) as T } }).problems('n1'),
    /invalid evidence problems/, 'a missing scope cannot be read as the whole fleet')
  await assert.rejects(createEvidenceApi({ async request<T>() { return { items: [problem('n1', 'open', '2026-01-01T01:00:00.000Z', 2)], total: 1, truncated: false, observedAt: '2026-01-01T01:00:00.000Z' } as T } }).operations('n1'),
    /invalid operation evidence/, 'an envelope without a scope is rejected instead of falling back')
  await assert.rejects(createEvidenceApi({ async request<T>() { return evidenceEnvelope([{ bad: true }]) as T } }).operations('n1'), /invalid operation evidence/)
  await assert.rejects(createEvidenceApi({ async request<T>() { return evidenceEnvelope([problem('n1', 'open', '2026-01-01T01:00:00.000Z', 2)], { total: 5 }) as T } }).problems('n1'),
    /invalid evidence problems/, 'total must match truncated so a consumer cannot claim hidden items it never saw')
  await assert.rejects(createEvidenceApi({ async request<T>() { return evidenceEnvelope([problem('n1', 'open', '2026-01-01T01:00:00.000Z', 2)], { observedAt: 'not-a-time' }) as T } }).problems('n1'),
    /invalid evidence problems/)
  await assert.rejects(createEvidenceApi({ async request<T>() { return evidenceEnvelope([problem('n1', 'open', '2026-01-01T01:00:00.000Z', 2)], { scope: { fleet: true } }) as T } }).problems('n1'),
    /invalid evidence problems/, 'a single-node request rejects a fleet-scoped envelope')
  await assert.rejects(createEvidenceApi({ async request<T>() { return evidenceEnvelope([problem('n1', 'open', '2026-01-01T01:00:00.000Z', 2)], { scope: { fleet: false, nodeId: 'n2' } }) as T } }).problems('n1'),
    /invalid evidence problems/, 'the scope node must match the node the adapter requested')
  await assert.rejects(createEvidenceApi({ async request<T>() { return evidenceEnvelope([problem('n1', 'open', '2026-01-01T01:00:00.000Z', 2)], { scope: { fleet: false, nodeId: 'n1', status: 'pending-confirmation' } as never }) as T } }).problems('n1'),
    /invalid evidence problems/, 'scope status stays within the server filter union')

  const aggregateResult = {
    windowStart: '2026-01-01T00:00:00.000Z', windowEnd: '2026-01-01T00:02:00.000Z', bucketWidthMs: 60_000,
    generatedAt: '2026-01-01T02:00:00.000Z', dataCutoff: '2026-01-01T00:01:00.000Z', scope: { nodeId: 'n1' },
    retainedRecords: 10, scannedRecords: 6, total: 2, errors: 1, errorRate: 0.5, denominator: 'records',
    buckets: [
      { start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T00:01:00.000Z', count: 2, errors: 1, durationMs: { p50: 500, p95: 1_000, max: 1_000 } },
      { start: '2026-01-01T00:01:00.000Z', end: '2026-01-01T00:02:00.000Z', count: 0, errors: 0 },
    ],
    completeness: { status: 'retained-records-only', reason: 'only retained records are counted' },
  }
  const exportResult = {
    windowStart: '2026-01-01T00:00:00.000Z', windowEnd: '2026-01-01T00:02:00.000Z', generatedAt: '2026-01-01T02:00:00.000Z',
    timezone: 'UTC', scope: { componentId: 'client-core' }, limit: 1_000, total: 1, truncated: false,
    records: [record('a', undefined)], completeness: { status: 'retained-records-only', reason: 'only retained records are counted' },
  }
  const window = { since: '2026-01-01T00:00:00.000Z', until: '2026-01-01T00:02:00.000Z' }
  const aggregateApi = createEvidenceApi({ async request<T>(path: string) { calls.push(path); return aggregateResult as T } })
  assert.equal((await aggregateApi.aggregate({ ...window, nodeId: 'n1', bucketMs: 60_000 })).total, 2)
  const aggregateCall = new URL(calls.at(-1)!, 'http://localhost')
  assert.equal(aggregateCall.pathname, '/api/telemetry/aggregate')
  assert.equal(aggregateCall.searchParams.get('since'), window.since)
  assert.equal(aggregateCall.searchParams.get('bucketMs'), '60000')
  const exportApi = createEvidenceApi({ async request<T>(path: string) { calls.push(path); return exportResult as T } })
  assert.equal((await exportApi.export({ ...window, limit: 10 })).total, 1)
  assert.equal(new URL(calls.at(-1)!, 'http://localhost').pathname, '/api/telemetry/export')
  await assert.rejects(createEvidenceApi({ async request<T>() { return { ...aggregateResult, buckets: [{ ...aggregateResult.buckets[0], count: 3 }, aggregateResult.buckets[1]] } as T } }).aggregate(window),
    /invalid telemetry aggregate/, 'bucket counts must add up to the reported total')
  await assert.rejects(createEvidenceApi({ async request<T>() { return { ...aggregateResult, completeness: { status: 'unknown' } } as T } }).aggregate(window),
    /invalid telemetry aggregate/, 'a window read cannot claim completeness without retained-record scope')
  await assert.rejects(createEvidenceApi({ async request<T>() { return { ...exportResult, timezone: 'local' } as T } }).export(window),
    /invalid telemetry export/, 'the export timezone is a server contract, not a client choice')
})

caseTest('Control observation storage health distinguishes queue, drop and failure counters', {
  category: 'unit', reason: 'E3: the overview intake panel must show the store-reported counters, not infer health from an empty window.',
}, async () => {
  const api = createHealthApi({ request: async <T>() => ({
    ok: true,
    observationStorage: {
      startedAt: '2026-01-01T00:00:00.000Z', lastReceivedAt: null, lastSavedAt: '2026-01-01T00:01:00.000Z',
      restoreFailures: 1, saveFailures: 2, cleanupFailures: 3, evidenceGap: true, queued: 4, dropped: 5, duplicates: 6,
    },
  }) as T })
  assert.deepEqual(await api.observationStorage(), {
    startedAt: '2026-01-01T00:00:00.000Z', lastReceivedAt: null, lastSavedAt: '2026-01-01T00:01:00.000Z',
    restoreFailures: 1, saveFailures: 2, cleanupFailures: 3, evidenceGap: true, queued: 4, dropped: 5, duplicates: 6,
  })
  const withRetention = await createHealthApi({ request: async <T>() => ({
    ok: true,
    observationStorage: {
      startedAt: '2026-01-01T00:00:00.000Z', lastReceivedAt: '2026-01-01T00:01:00.000Z', lastSavedAt: '2026-01-01T00:01:00.000Z',
      restoreFailures: 0, saveFailures: 0, cleanupFailures: 0, evidenceGap: false, queued: 2, dropped: 0, evicted: 79018, evictedImportant: 0, duplicates: 22, stored: 10000,
    },
  }) as T }).observationStorage()
  assert.equal(withRetention.evicted, 79018)
  assert.equal(withRetention.evictedImportant, 0)
  assert.equal(withRetention.stored, 10000)
  assert.equal(observationStorageAlert(withRetention), undefined, 'ordinary ring-buffer eviction must not raise an overview alert')
  assert.deepEqual(observationStorageAlert({ ...withRetention, evidenceGap: true, evictedImportant: 15, queued: 0 }), {
    cause: 'retention', title: '重要观测证据被覆盖', meta: '热存储达到保留上限，可按报错时间查归档', value: '15', unit: '重要记录覆盖', tone: 'is-warning',
  })
  assert.deepEqual(observationStorageAlert({ ...withRetention, evidenceGap: true, dropped: 12 }), {
    title: '观测上报积压丢弃', meta: '当前排队 2', value: '12', unit: '异常丢弃', tone: 'is-warning',
  })
  assert.deepEqual(observationStorageAlert({ ...withRetention, evidenceGap: true, saveFailures: 2, restoreFailures: 1, queued: 0 }), {
    title: '观测存储写入异常', meta: '保存失败 2 · 恢复失败 1', value: '3', unit: '存储失败', tone: 'is-danger',
  })
  assert.deepEqual(observationStorageAlert({ ...withRetention, evidenceGap: true, readFailures: 2, queued: 0 }), {
    title: '观测存储读取异常', meta: '读取失败 2', value: '2', unit: '存储失败', tone: 'is-danger',
  })
  await assert.rejects(() => createHealthApi({ request: async <T>() => ({ observationStorage: { evidenceGap: 'no' } }) as T }).observationStorage(), /invalid observation storage health/)
})

caseTest('Control telemetry adapters forward the selected window and only the filters the user chose', {
  category: 'unit', reason: 'E3: the server Trace read and export must send since/until and drop empty filters; forwarding a blank filter or omitting the window would silently change the read.',
}, async () => {
  const calls: string[] = []
  const telemetryResult = { records: [], limit: 50, truncated: false, observedAt: '2026-01-01T02:00:00.000Z', completeness: 'unknown' }
  const window = { since: '2026-01-01T00:00:00.000Z', until: '2026-01-01T00:15:00.000Z' }
  const telemetryApi = createEvidenceApi({ async request<T>(path: string) { calls.push(path); return telemetryResult as T } })
  await telemetryApi.telemetry({ nodeId: 'server', ...window, componentId: 'control-host', action: '', extensionType: '', limit: 50 })
  const query = new URL(calls.at(-1)!, 'http://localhost')
  assert.equal(query.pathname, '/api/telemetry/query')
  assert.deepEqual([...query.searchParams.keys()], ['nodeId', 'since', 'until', 'componentId', 'limit'],
    'empty filters stay out of the request and the window is forwarded verbatim')
  assert.equal(query.searchParams.get('since'), window.since)
  assert.equal(query.searchParams.get('until'), window.until)

  const aggregateResult = {
    windowStart: window.since, windowEnd: window.until, bucketWidthMs: 60_000, generatedAt: '2026-01-01T02:00:00.000Z',
    dataCutoff: window.since, scope: { nodeId: 'server', componentId: 'control-host' }, retainedRecords: 0, scannedRecords: 0,
    total: 0, errors: 0, errorRate: null, denominator: 'records', buckets: [],
    completeness: { status: 'retained-records-only', reason: 'only retained records are counted' },
  }
  const aggregateApi = createEvidenceApi({ async request<T>(path: string) { calls.push(path); return aggregateResult as T } })
  await aggregateApi.aggregate({ nodeId: 'server', ...window, bucketMs: 300_000, componentId: 'control-host', version: '1.0.0', traceId: 't1', action: 'deploy', extensionType: 'native' })
  const aggregateQuery = new URL(calls.at(-1)!, 'http://localhost')
  assert.equal(aggregateQuery.pathname, '/api/telemetry/aggregate')
  assert.deepEqual([...aggregateQuery.searchParams.keys()],
    ['nodeId', 'since', 'until', 'bucketMs', 'componentId', 'version', 'traceId', 'action', 'extensionType'],
    'the aggregate read carries the window, bucket width and every user filter exactly once')
  assert.equal(aggregateQuery.searchParams.get('since'), window.since)
  assert.equal(aggregateQuery.searchParams.get('until'), window.until)
  assert.equal(aggregateQuery.searchParams.get('bucketMs'), '300000')
  assert.equal(aggregateQuery.searchParams.get('traceId'), 't1')

  const exportResult = {
    windowStart: window.since, windowEnd: window.until, generatedAt: '2026-01-01T02:00:00.000Z', timezone: 'UTC',
    scope: { nodeId: 'server' }, limit: 100, total: 0, truncated: false, records: [],
    completeness: { status: 'retained-records-only', reason: 'only retained records are counted' },
  }
  const exportApi = createEvidenceApi({ async request<T>(path: string) { calls.push(path); return exportResult as T } })
  await exportApi.export({ nodeId: 'server', ...window, limit: 100 })
  const exportQuery = new URL(calls.at(-1)!, 'http://localhost')
  assert.equal(exportQuery.pathname, '/api/telemetry/export')
  assert.deepEqual([...exportQuery.searchParams.keys()], ['nodeId', 'since', 'until', 'limit'],
    'the export read keeps the same window and limit contract')
  assert.equal(exportQuery.searchParams.get('since'), window.since)
  assert.equal(exportQuery.searchParams.get('until'), window.until)
})

const aggregateFixture: TelemetryAggregateResult = {
  windowStart: '2026-01-01T00:00:00.000Z', windowEnd: '2026-01-01T00:02:00.000Z', bucketWidthMs: 60_000,
  generatedAt: '2026-01-01T02:00:00.000Z', dataCutoff: '2026-01-01T00:01:00.000Z', scope: { nodeId: 'server' },
  retainedRecords: 10, scannedRecords: 6, total: 2, errors: 1, errorRate: 0.5, denominator: 'records',
  buckets: [
    { start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T00:01:00.000Z', count: 2, errors: 1, durationMs: { p50: 500, p95: 1_000, max: 1_000 } },
    { start: '2026-01-01T00:01:00.000Z', end: '2026-01-01T00:02:00.000Z', count: 0, errors: 0 },
  ],
  completeness: { status: 'retained-records-only', reason: 'only retained records are counted' },
}

caseTest('server diagnostics window helpers, bucket rows and completeness labels stay explicit', {
  category: 'unit', reason: 'E3-B: the overview metric card must derive its window, labels and rows from the server aggregate without inventing a percentile or a success rate.',
}, () => {
  const now = new Date('2026-01-01T12:00:00.000Z')
  assert.deepEqual(serverWindow('15m', now), { since: '2026-01-01T11:45:00.000Z', until: '2026-01-01T12:00:00.000Z' })
  assert.deepEqual(serverWindow('1h', now), { since: '2026-01-01T11:00:00.000Z', until: '2026-01-01T12:00:00.000Z' })
  assert.deepEqual(serverWindow('6h', now), { since: '2026-01-01T06:00:00.000Z', until: '2026-01-01T12:00:00.000Z' })
  assert.deepEqual(serverWindow('24h', now), { since: '2025-12-31T12:00:00.000Z', until: '2026-01-01T12:00:00.000Z' })
  assert.deepEqual(serverRangeOptions.map(option => option.value), ['15m', '1h', '6h', '24h'])
  assert.deepEqual(serverBucketOptions.map(option => option.value), ['1m', '5m', '15m'])
  assert.equal(serverBucketAllowed('15m', '1m'), true)
  assert.equal(serverBucketAllowed('6h', '1m'), true, '6h at one minute stays under the server bucket ceiling')
  assert.equal(serverBucketAllowed('24h', '1m'), false, '24h at one minute exceeds the server bucket ceiling')
  assert.equal(serverBucketAllowed('24h', '5m'), true)
  assert.equal(serverWindowLabel({ since: '2026-01-01T00:00:00.000Z', until: '2026-01-01T00:15:00.000Z' }),
    '2026-01-01T00:00:00Z → 2026-01-01T00:15:00Z（UTC）')

  const summary = aggregateSummary(aggregateFixture)
  assert.equal(summary.empty, false)
  assert.equal(summary.records, 2)
  assert.equal(summary.errors, 1)
  assert.equal(summary.errorRate, '50%')
  assert.equal(summary.window, '2026-01-01T00:00:00Z → 2026-01-01T00:02:00Z（UTC）')
  assert.equal(summary.completeness.tag, '仅保留记录')
  assert.equal(summary.completeness.reason, 'only retained records are counted')
  assert.deepEqual(summary.retention, { retained: 10, scanned: 6, text: '本次范围扫描 6 条；存储共保留 10 条' })
  assert.equal(summary.generatedAt, '2026-01-01T02:00:00Z')
  assert.equal(summary.dataCutoff, '2026-01-01T00:01:00Z')
  assert.deepEqual(summary.peak, { bucketStart: '2026-01-01T00:00:00Z', p50: '500 ms', p95: '1000 ms', max: '1000 ms' },
    'the card reports the bucket with the highest p95 instead of inventing a window percentile')

  assert.deepEqual(bucketRows(aggregateFixture).map(row => [row.start, row.end, row.count, row.errors, row.p50, row.p95, row.max]), [
    ['2026-01-01T00:00:00Z', '2026-01-01T00:01:00Z', 2, 1, '500 ms', '1000 ms', '1000 ms'],
    ['2026-01-01T00:01:00Z', '2026-01-01T00:02:00Z', 0, 0, '—', '—', '—'],
  ], 'a zero bucket stays visible with explicit missing durations')

  const emptyFixture: TelemetryAggregateResult = {
    ...aggregateFixture, total: 0, errors: 0, errorRate: null,
    buckets: aggregateFixture.buckets.map(bucket => ({ start: bucket.start, end: bucket.end, count: 0, errors: 0 })),
  }
  const emptySummary = aggregateSummary(emptyFixture)
  assert.equal(emptySummary.empty, true)
  assert.equal(emptySummary.errorRate, undefined, 'an empty window has no denominator, so it reports no rate at all')
  assert.equal(emptySummary.peak, undefined)
  assert.equal(serverMetricsView({ loading: false, result: emptyFixture }).kind, 'empty')
  assert.equal(serverMetricsView({ loading: false, result: aggregateFixture }).kind, 'ready')
  assert.equal(serverMetricsView({ loading: true }).kind, 'loading')
  assert.equal(serverMetricsView({ loading: false, error: 'aggregate unavailable' }).kind, 'failed')

  const failedView = serverMetricsView({ loading: false, result: aggregateFixture, error: 'aggregate unavailable', lastSuccessAt: '2026-01-01T02:05:00.000Z' })
  assert.equal(failedView.kind, 'failed')
  assert.equal(failedView.kind === 'failed' ? failedView.stale?.summary.records : undefined, 2,
    'a failed read keeps the previous successful metrics instead of clearing them to zero')
  assert.equal(failedView.kind === 'failed' ? failedView.stale?.lastSuccessAt : undefined, '2026-01-01T02:05:00.000Z')
  assert.equal(serverMetricsView({ loading: false, error: 'aggregate unavailable' }).kind === 'failed'
    ? (serverMetricsView({ loading: false, error: 'aggregate unavailable' }) as { stale?: unknown }).stale : undefined, undefined,
    'a failure without a previous success has no metrics to show')

  const exportResult: TelemetryExportResult = {
    windowStart: '2026-01-01T00:00:00.000Z', windowEnd: '2026-01-01T00:02:00.000Z', generatedAt: '2026-01-01T02:00:00.000Z',
    timezone: 'UTC', scope: { nodeId: 'server' }, limit: 100, total: 0, truncated: false, records: [],
    completeness: { status: 'retained-records-only', reason: 'only retained records are counted' },
  }
  const file = telemetryExportFile(exportResult)
  assert.equal(file.fileName, 'telemetry-server-20260101T000000Z-20260101T000200Z.json')
  assert.deepEqual(JSON.parse(file.content), exportResult, 'the download carries the validated server envelope, not the rendered table')
  assert.equal(telemetryExportFile({ ...exportResult, total: 5, truncated: true }).fileName,
    'telemetry-server-20260101T000000Z-20260101T000200Z-truncated.json', 'the file name labels truncation')
  assert.equal(telemetryExportFile({ ...exportResult, scope: { traceId: 'a'.repeat(32) } }).fileName,
    `telemetry-${'a'.repeat(32)}-20260101T000000Z-20260101T000200Z.json`, 'a Trace export names its Trace scope')
  assert.equal(telemetryExportFile({ ...exportResult, scope: {} }).fileName,
    'telemetry-fleet-20260101T000000Z-20260101T000200Z.json', 'a fleet export is labelled instead of pretending to be one node')

  assert.deepEqual(serverEvidenceContext, { kind: 'ready', nodes: [{ id: 'server', hostname: '服务端' }], missing: [] })
})

caseTest('Control production server bundle ships five diagnostics tabs with server logs query and export contracts', {
  category: 'unit', reason: 'The shipped browser entry must expose the five server tabs and wire the real server logs query, follow cursor, and export contracts.',
}, async () => {
  const built = await buildControlBrowserAssets()
  const javascript = built.files.get('app.js')!.toString()
  const decoded = javascript.replace(/\\u([0-9A-Fa-f]{4})/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
  for (const label of ['概览', '组件', '部署任务', 'Trace', '日志']) assert.ok(decoded.includes(label), `server tab label missing: ${label}`)
  for (const text of ['服务端指标（窗口聚合）', '时间范围', '聚合粒度', '仅保留记录', '窗口内无记录', '各 bucket 记录与延迟',
    '搜索服务端日志', '实时跟随', '导出 JSONL', '导出当前窗口']) {
    assert.ok(decoded.includes(text), `server diagnostics text missing from the production bundle: ${text}`)
  }
  assert.ok(javascript.includes('/api/telemetry/aggregate?'), 'the overview reads the aggregate contract')
  assert.ok(javascript.includes('/api/telemetry/export?'), 'the Trace tab exports through the validated contract')
  assert.ok(javascript.includes('/api/server-logs/query'), 'the Logs tab queries the server logs contract')
  assert.ok(javascript.includes('/api/server-logs/export'), 'the Logs tab exports through the server logs contract')
})

caseTest('Control ingests Business Host server logs, enforces auth, filters by level/component/trace/afterSeq and exports', {
  category: 'trace-contract', reason: 'Verify end-to-end server log ingestion, dual-segment store isolation, admin auth, incremental afterSeq follow polling, and export formats.',
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'icode-server-logs-'))
  const businessToken = 'biz-log-secret-token-12345'
  const server = await createTeamsServer({
    dataFile: join(dir, 'control.json'),
    initialAdmin: { username: 'admin', password: 'password-123456' },
    businessToken,
  })
  try {
    const unauthQuery = await fetch(`${server.url}/api/server-logs/query`)
    assert.equal(unauthQuery.status, 401)
    const unauthIngest = await fetch(`${server.url}/api/internal/business/server-logs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entries: [] }),
    })
    assert.equal(unauthIngest.status, 401)

    const loginRes = await fetch(`${server.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'password-123456' }),
    })
    assert.equal(loginRes.status, 200)
    const { accessToken } = await loginRes.json() as { accessToken: string }
    const adminHeaders = { authorization: `Bearer ${accessToken}` }

    const initialRes = await fetch(`${server.url}/api/server-logs/query`, { headers: adminHeaders })
    assert.equal(initialRes.status, 200)
    const initial = await initialRes.json() as {
      items: Array<{ seq: number; process: string; componentId: string; message: string }>
      latestSeq: number
      components: string[]
      completeness: { status: string }
    }
    assert.equal(initial.completeness.status, 'retained-logs-only')
    assert.ok(initial.items.some(item => item.process === 'control' && item.message.includes('control.listening')))
    const cursorSeq = initial.latestSeq

    const traceA = 'a'.repeat(32)
    const traceB = 'b'.repeat(32)
    const ingestRes = await fetch(`${server.url}/api/internal/business/server-logs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${businessToken}` },
      body: JSON.stringify({
        entries: [
          { at: '2026-11-22T10:00:00.000Z', level: 'info', process: 'service', componentId: 'team-groups-server', pid: 4321, message: 'group sync started', traceId: traceA },
          { at: '2026-11-22T10:00:01.000Z', level: 'error', process: 'service', componentId: 'team-groups-server', pid: 4321, message: 'group write latency exceeded threshold', traceId: traceA },
          { at: '2026-11-22T10:00:02.000Z', level: 'warn', process: 'service', componentId: 'account-access-server', pid: 4321, message: 'token cache miss', traceId: traceB },
        ],
      }),
    })
    assert.equal(ingestRes.status, 200)
    assert.deepEqual(await ingestRes.json(), { accepted: 3, dropped: 0 })

    const followRes = await fetch(`${server.url}/api/server-logs/query?afterSeq=${cursorSeq}`, { headers: adminHeaders })
    assert.equal(followRes.status, 200)
    const follow = await followRes.json() as { items: Array<{ seq: number; level: string; componentId: string; traceId?: string }>; total: number; latestSeq: number }
    assert.equal(follow.total, 3)
    assert.equal(follow.items.length, 3)
    assert.ok(follow.items[0]!.seq > cursorSeq && follow.items[0]!.seq < follow.items[1]!.seq)

    const filteredRes = await fetch(`${server.url}/api/server-logs/query?level=error&componentId=team-groups-server&traceId=${traceA}&q=latency`, { headers: adminHeaders })
    assert.equal(filteredRes.status, 200)
    const filtered = await filteredRes.json() as { items: Array<{ message: string; traceId?: string }>; total: number }
    assert.equal(filtered.total, 1)
    assert.equal(filtered.items[0]!.traceId, traceA)
    assert.ok(filtered.items[0]!.message.includes('latency'))

    assert.equal((await fetch(`${server.url}/api/server-logs/query?unknown=1`, { headers: adminHeaders })).status, 400)
    assert.equal((await fetch(`${server.url}/api/server-logs/query?traceId=not-hex`, { headers: adminHeaders })).status, 400)

    const exportTextRes = await fetch(`${server.url}/api/server-logs/export?format=text&traceId=${traceA}`, { headers: adminHeaders })
    assert.equal(exportTextRes.status, 200)
    assert.equal(exportTextRes.headers.get('x-server-logs-total'), '2')
    const exportText = await exportTextRes.text()
    assert.ok(exportText.includes('[ERROR] [team-groups-server]'))
    assert.ok(exportText.includes(`[trace=${traceA}]`))

    const exportJsonRes = await fetch(`${server.url}/api/server-logs/export?format=json&level=warn`, { headers: adminHeaders })
    assert.equal(exportJsonRes.status, 200)
    const exportJson = await exportJsonRes.json() as { items: Array<{ componentId: string }>; total: number }
    assert.equal(exportJson.total, 1)
    assert.equal(exportJson.items[0]!.componentId, 'account-access-server')

    const logsApi = createServerLogsApi({
      request: async <T,>(path: string, init?: RequestInit) => {
        const res = await fetch(`${server.url}${path}`, { ...init, headers: { ...adminHeaders, ...(init?.headers ?? {}) } })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return await res.json() as T
      },
    })
    const adapterResult = await logsApi.query({ level: 'error', traceId: traceA })
    assert.equal(adapterResult.total, 1)
    assert.equal(adapterResult.items[0]!.componentId, 'team-groups-server')
    const adapterExport = await logsApi.exportJson({ level: 'warn' })
    assert.equal(adapterExport.total, 1)
    const badApi = createServerLogsApi({ request: async <T,>() => ({ items: 'bad' }) as T })
    await assert.rejects(badApi.query({}), /服务端日志查询响应格式异常/)
  } finally {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('exact diagnosis waits only for index construction and cancels when the page changes', {
  category: 'unit', reason: 'An indexing response must not render as empty or resubmit after a new diagnosis starts.',
}, async test => {
  test.mock.timers.enable({ apis: ['setTimeout'] })
  const query = { diagnosisId: 'cafebabe-03cd-4455-9999-0123456789ab' }
  const report = { evidence: { status: 'not-found' }, items: [], executions: [], total: 0, truncated: false, observedAt: '2026-01-01T00:00:00Z',
    scope: { fleet: true, ...query }, completeness: { status: 'retained-records-only', reason: 'retained' } }
  const indexing = { status: 'indexing', pendingChunks: 18 }
  let calls = 0
  const lookup = { async request<T>(_path: string, init?: RequestInit) {
    assert.equal(new Headers(init?.headers).get('Prefer'), 'respond-async')
    calls++
    return (calls === 1 ? indexing : report) as T
  } }
  const progress: number[] = []
  const result = readProblemReport(lookup, query, undefined, count => progress.push(count))
  await Promise.resolve()
  assert.deepEqual(progress, [18])
  test.mock.timers.tick(2999)
  assert.equal(calls, 1)
  test.mock.timers.tick(1)
  assert.deepEqual(await result, report)
  assert.equal(calls, 2)
  calls = 0
  const abort = new AbortController()
  const cancelled = readProblemReport(lookup, query, abort.signal)
  await Promise.resolve()
  abort.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  test.mock.timers.tick(3000)
  assert.equal(calls, 1)
  await assert.rejects(readProblemReport({ async request<T>() { return { ...indexing, pendingChunks: -1 } as T } }, query), /无效/)
  await assert.rejects(readProblemReport({ async request<T>(): Promise<T> { throw new Error('archive failure') } }, query), /archive failure/)
})

caseTest('problem report rejects partial results and scope drift before rendering an empty state', {
  category: 'unit', reason: 'The fleet report must not represent a different window, one node or missing records as a clean read.',
}, async () => {
  const window = { since: '2026-01-01T00:00:00Z', until: '2026-01-01T00:15:00Z' }
  const report = { items: [], total: 0, truncated: false, observedAt: window.until, scope: { fleet: true, ...window },
    completeness: { status: 'retained-records-only', reason: 'retained' } }
  const read = (value: unknown) => readProblemReport({ async request<T>() { return value as T } }, window)
  assert.deepEqual(await read(report), report)
  for (const diagnosisId of ['cafebabe-03cd-4455-9999-0123456789ab', 'b'.repeat(32)]) {
    const exact = { ...report, evidence: { status: 'not-found' }, scope: { fleet: true, diagnosisId }, ...(diagnosisId.length === 36 ? { executions: [] } : {}) }
    const byId = (value: unknown) => readProblemReport({ async request<T>(path: string) {
      assert.equal(path, '/api/evidence/problem-report?diagnosisId=' + diagnosisId)
      return value as T
    } }, { diagnosisId: ' ' + diagnosisId.toUpperCase() + ' ' })
    assert.deepEqual(await byId(exact), exact)
    await assert.rejects(byId({ ...exact, evidence: { status: 'errors' } }), /问题报告/)
    await assert.rejects(byId({ ...exact, evidence: { status: 'evicted' } }), /问题报告/)
    await assert.rejects(byId({ ...exact, executions: [{ nodeId: 'server', steps: [{ status: 'error' }] }] }), /问题报告/)
    if (diagnosisId.length === 36) await assert.rejects(byId({ ...exact, executions: undefined }), /问题报告/)
    await assert.rejects(byId(report), /问题报告/)
    await assert.rejects(byId({ ...exact, scope: { fleet: true, diagnosisId: 'a'.repeat(32) } }), /问题报告/)
    await assert.rejects(byId({ ...exact, scope: { ...exact.scope, ...window } }), /问题报告/)
    await assert.rejects(read(exact), /问题报告/)
  }
  await assert.rejects(readProblemReport({ async request<T>(): Promise<T> { throw new Error('unexpected request') } },
    { diagnosisId: 'invalid' }), /请输入完整/)
  for (const patch of [{ scope: { ...report.scope, nodeId: 'other' } }, { scope: { ...report.scope, until: window.since } },
    { total: 1 }, { truncated: true }, { completeness: undefined }, { items: [{}], total: 1 }]) {
    await assert.rejects(read({ ...report, ...patch }), /问题报告/)
  }
})

caseTest('agent inventory isolates nodes, keeps the latest complete probe and never infers a running process', {
  category: 'unit', reason: 'Heartbeats and collaboration capability observations have independent freshness and identities.',
}, async () => {
  const now = Date.parse('2026-01-01T01:00:00Z')
  const at = (seconds: number) => new Date(now + seconds * 1000).toISOString()
  const host = {
    id: 'one', hostname: 'device', platform: 'linux' as const, userId: 'user-private', lastSeenAt: at(-5), health: 'offline' as const,
    components: [{ id: 'agent-management', type: 'feature' as const, health: 'healthy' as const, version: '1', lastError: 'secret' },
      { id: 'agent-adapter-codex', type: 'feature' as const, health: 'critical' as const, version: '2', enabled: false }],
  }
  const probe = {
    kind: 'event' as const, nodeId: 'one', name: 'agent.work.instances', componentId: 'agent-management', version: '1',
    startedAt: at(-80), endedAt: at(-80), traceId: '1'.repeat(32), spanId: '2'.repeat(16), status: 'ok' as const,
    attributes: { 'inventory.schema': 1, count: 2, reported: 1, 'instance.0': JSON.stringify({
      key: 'a'.repeat(64), adapter: 'codex', capability: 'supported', selected: true,
    }) },
  }
  const { hosts: nodes, activeNodes } = agentFleet([
    host, { ...host, id: 'two' }, { ...host, id: 'other', components: [] },
    { ...host, id: 'removed', lifecycle: 'uninstalled' }, { ...host, id: 'blocked', lifecycle: 'revoked' },
  ])
  assert.equal(activeNodes, 3)
  assert.deepEqual(nodes.map(node => node.nodeId), ['one', 'two'])
  const call = { ...probe, kind: 'span' as const, name: 'agent.management.call', status: 'error' as const,
    endedAt: at(-1), traceId: 'e'.repeat(32) }
  const agentHosts = (fleet: typeof nodes, records: readonly TelemetryRecord[], time: number) => {
    const projection = new AgentProjection()
    projection.accept(records, time)
    return projection.hosts(fleet, time)
  }
  const hosts = agentHosts(nodes, [call, probe, { ...call, status: 'ok', endedAt: at(-3) }], now)
  assert.deepEqual(hosts[0].lastCall, { at: at(-1), status: 'error', traceId: call.traceId })
  assert.equal(hosts[1].lastCall, undefined)
  assert.equal(hosts.length, 2)
  assert.equal(hosts[0].health, 'offline')
  assert.equal(hosts[0].adapters[0].enabled, false)
  assert.equal(hosts[1].discovery.state, 'missing')
  assert.deepEqual(hosts[1].executions, [])
  const run = { runId: 'a'.repeat(32), sequence: 4, process: 'exited', turn: 'completed', elapsedMs: 713, totalTokens: 0, exitCode: 0 }
  const sample = (snapshot: unknown, startedAt = at(-5)) => ({ ...probe, startedAt,
    componentId: 'team-collaboration', name: 'agent.runtime.snapshot',
    attributes: { 'runtime.schema': 1, snapshot: JSON.stringify(snapshot) },
  })
  const previous = sample({ ...run, sequence: 3, process: 'spawned', exitCode: undefined })
  for (const events of [[sample(run), previous], [previous, sample(run), sample(run)]]) {
    const result = agentHosts(nodes, events, now)
    assert.deepEqual(result[0].executions[0].latest, { state: 'observed', at: at(-5), run })
    assert.deepEqual(result[1].executions, [])
  }
  assert.equal(agentHosts(nodes, [sample(run, at(-901))], now)[0].executions[0].latest.state, 'stale')
  const error = { ...run, turn: 'unobserved', exitCode: 7 }
  const native = { ...sample(error), componentId: 'agent-adapter-codex' }
  const history = (records: TelemetryRecord[]) => executionHistory(records, probe.nodeId, 'team-collaboration', now)
  const points = Array.from({ length: 35 }, (_, sequence) => sample({
    ...run, sequence, process: 'spawned', turn: 'running', exitCode: undefined,
    resources: { state: 'sampled', cpuMs: sequence, rssBytes: 2048 },
  }, at(-60 + sequence)))
  const failure = { ...sample({ ...error, sequence: 36 }), traceId: '9'.repeat(32) }
  const records = [native, failure, ...points, ...points, sample({ ...run, sequence: 37 }, at(-1)),
    { ...failure, nodeId: 'another' }, sample({ ...run, prompt: 'sensitive' }), sample(run, at(-1801))]
  const timeline = history(records)
  assert.deepEqual(timeline, history(records.reverse()))
  assert.equal(timeline.invalid, 1)
  assert.equal(timeline.runs[0].first.run.sequence, 0)
  assert.equal(timeline.runs[0].observations, 37)
  assert.equal(timeline.runs[0].missingSequences, 1)
  const bound = { runId: run.runId, sequence: 1, elapsedMs: 0, process: 'unobserved', turn: 'unobserved',
    entry: { taskKey: '1'.repeat(64), stepKey: 'a'.repeat(64), operationKey: 'b'.repeat(64), status: 'running' } }
  assert.deepEqual(history([sample(bound)]).runs[0].latest.run, bound)
  assert.deepEqual(history([sample(bound), sample({ ...bound, sequence: 5, entry: { ...bound.entry, operationKey: 'c'.repeat(64) } })]).runs, [])
  assert.equal(history([sample({ ...bound, entry: { ...bound.entry, prompt: 'secret' } })]).invalid, 1)
  assert.equal(timeline.runs.length, 1)
  assert.equal(timeline.runs[0].latest.run.sequence, 37)
  assert.equal(timeline.runs[0].failure?.traceId, failure.traceId)
  assert.equal(timeline.runs[0].samples.length, 32)
  assert.equal(timeline.runs[0].samples[0].run.sequence, 3)
  assert.equal(timeline.runs[0].truncated, true)
  assert.ok(!JSON.stringify(timeline).includes('sensitive'))
  const many = history(Array.from({ length: 21 }, (_, index) => sample({ ...run, runId: index.toString(16).padStart(32, '0') }, at(-index))))
  assert.equal(many.runs.length, 20)
  assert.equal(many.truncated, true)
  const aggregate = agentHosts(nodes, [
    native, native, sample(error), sample({ ...error, runId: 'b'.repeat(32), requested: true }),
    sample({ ...error, runId: 'c'.repeat(32) }, at(-901)), sample({ ...error, runId: 'd'.repeat(32) }),
  ], now)[0].executions
  assert.deepEqual(aggregate.map(item => [item.componentId, item.failures]), [['team-collaboration', 2], ['agent-adapter-codex', 1]])
  for (const invalid of [{ prompt: 'secret' }, { signal: 'SIGTERM' }, { totalTokens: -1 }]) {
    assert.equal(agentHosts(nodes, [previous, sample({ ...run, ...invalid }, at(-1))], now)[0].executions[0].latest.state, 'invalid')
  }
  assert.doesNotMatch(JSON.stringify(hosts), /secret|user-private/)
  const read = (value: unknown) => readAgentInventory({ async request<T>() { return value as T } }, new AbortController().signal)
  const report = { hosts, observedAt: at(0), activeNodes: 3 }
  assert.deepEqual(await read(report), report)
  await assert.rejects(read({ ...report, activeNodes: 0 }), /格式异常/)
  await assert.rejects(read({ ...report, hosts: [hosts[0], hosts[0]] }), /格式异常/)
  const empty = { ...probe, startedAt: at(-10), attributes: { 'inventory.schema': 1, count: 0, reported: 0 } }
  assert.deepEqual(agentHosts(nodes, [empty, probe], now)[0].discovery,
    { state: 'observed', count: 0, instances: [], traceId: empty.traceId, at: empty.startedAt })
  assert.equal(agentHosts(nodes, [{ ...probe, startedAt: at(-901) }], now)[0].discovery.state, 'stale')
  assert.equal(agentHosts(nodes, [{ ...probe, version: '0' }], now)[0].discovery.state, 'stale')
  for (const raw of ['{broken', JSON.stringify({ ...JSON.parse(probe.attributes['instance.0']), path: 'secret' })]) {
    const invalid = { ...probe, startedAt: at(-1), attributes: { ...probe.attributes, 'instance.0': raw } }
    assert.equal(agentHosts(nodes, [probe, invalid], now)[0].discovery.state, 'invalid')
  }
})

caseTest('agent projection survives hot eviction and cold restart, expires by event time and isolates failures', {
  category: 'unit', reason: 'Real retention and archive files reproduce TEST volume without a live client or database.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-projection-'))
  const start = Date.now()
  let now = start
  const observe = { event() {} } as never
  const open = () => createObservationStore({ dataFile: join(root, 'control.json'), legacy: { present: false, value: undefined },
    startup: observe, observe: () => observe, waitForBusiness: async () => {}, now: () => now })
  let store = await open()
  try {
    const at = new Date(start).toISOString()
    const fleet = { activeNodes: 1, hosts: [{ nodeId: 'node', hostname: 'host', health: 'healthy' as const, lastSeenAt: at,
      manager: { id: 'agent-management', version: '1', health: 'healthy' as const }, adapters: [] }] }
    const probe: TelemetryRecord = { kind: 'event', nodeId: 'node', traceId: 'a'.repeat(32), spanId: '1'.repeat(16),
      componentId: 'agent-management', name: 'agent.work.instances', version: '1', startedAt: at, endedAt: at, status: 'ok',
      attributes: { 'inventory.schema': 1, reported: 0, count: 0 } }
    const runtime: TelemetryRecord = { ...probe, componentId: 'agent-adapter-codex', name: 'agent.runtime.snapshot',
      spanId: '2'.repeat(16), attributes: { 'runtime.schema': 1, snapshot: JSON.stringify({
        runId: 'f'.repeat(32), sequence: 1, process: 'spawn-failed', turn: 'unobserved', elapsedMs: 3,
      }) } }
    const reader = createAgentReader(store, () => now)
    const batch = [probe, runtime]
    let attempts = 0
    const recovering = createAgentReader({ async readWindow() {
      if (++attempts === 1) throw new Error('archive unavailable')
      return [{ ...probe, startedAt: new Date(start - 1).toISOString(), attributes: {} }]
    } }, () => now)
    await assert.rejects(recovering.read(fleet), /archive unavailable/)
    const concurrent = Promise.all([recovering.read(fleet), recovering.read(fleet)])
    recovering.accept(batch)
    const [first, second] = await concurrent
    assert.equal(attempts, 2)
    assert.deepEqual(first, second)
    assert.equal(first.hosts[0].discovery.state, 'observed')

    await store.append(batch)
    reader.accept(batch)
    await store.flush()
    await store.flushArchive()
    const initial = await reader.read(fleet)
    assert.equal(initial.hosts[0].discovery.state, 'observed')
    assert.equal(initial.hosts[0].executions[0].failures, 1)
    const flood = Array.from({ length: 10001 }, (_, id) => ({ ...probe, name: 'noise', traceId: (id + 1).toString(16).padStart(32, '0') }))
    await store.append(flood)
    reader.accept(flood)
    await store.flush()
    assert.equal((await store.readRecords(record => record.name !== 'noise')).length, 0)
    assert.deepEqual(await reader.read(fleet), initial)
    await store.close()
    store = await open()
    const restarted = createAgentReader(store, () => now)
    assert.deepEqual(await restarted.read(fleet), initial)
    const history = await restarted.history('node', runtime.componentId)
    assert.equal(history.runs[0].failure?.traceId, runtime.traceId)
    assert.equal((await restarted.history('other', runtime.componentId)).runs.length, 0)
    now += 15 * 60_000 + 1
    const stale = (await restarted.read(fleet)).hosts[0]
    assert.equal(stale.discovery.state, 'stale')
    assert.equal(stale.executions[0].latest.state, 'stale')
    assert.equal(stale.executions[0].failures, 0)
    now = start + retentionMs + 1
    const expired = (await restarted.read(fleet)).hosts[0]
    assert.deepEqual(expired.executions, [])
    assert.equal(expired.discovery.state, 'missing')
  } finally {
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('batch nodeIds queries, bounded clock skew tolerance, and health/diagnostics adapters enforce strict contracts', {
  category: 'unit',
  reason: 'Verifies batch nodeIds query contracts on evidence/telemetry APIs, +60s clock-skew tolerance in agent projection/history, and createHealthApi snapshot/serverDiagnostics parsing.',
}, async () => {
  const { createDiagnosticQueryRoutes } = await import('../../../../observability/diagnostics/src/routes/queries.js')
  const { generatedFeatureCatalog } = await import('../../../../observability/diagnostics/src/feature-catalog.generated.js')
  const { createServer } = await import('node:http')

  const sampleRecords: TelemetryRecord[] = [
    { kind: 'span', traceId: '1'.repeat(32), spanId: 'a'.repeat(16), name: 'op.one', startedAt: '2026-10-10T00:00:00.000Z', endedAt: '2026-10-10T00:00:01.000Z', status: 'error', nodeId: 'n1', componentId: 'c1', version: '1.0.0', operationId: 'op-1', error: { type: 'Error', message: 'boom-1' } },
    { kind: 'span', traceId: '2'.repeat(32), spanId: 'b'.repeat(16), name: 'op.two', startedAt: '2026-10-10T00:00:02.000Z', endedAt: '2026-10-10T00:00:03.000Z', status: 'ok', nodeId: 'n2', componentId: 'c1', version: '1.0.0', operationId: 'op-2' },
    { kind: 'span', traceId: '3'.repeat(32), spanId: 'c'.repeat(16), name: 'op.three', startedAt: '2026-10-10T00:00:04.000Z', endedAt: '2026-10-10T00:00:05.000Z', status: 'error', nodeId: 'n3', componentId: 'c1', version: '1.0.0', operationId: 'op-3', error: { type: 'Error', message: 'boom-3' } },
  ]
  const routes = createDiagnosticQueryRoutes({
    sessionForAdmin: async () => ({ userId: 'u1', username: 'admin', role: 'admin' }) as never,
    authorizeAgentRead: async () => {},
    visibleNodeIds: () => ['n1', 'n2', 'n3'],
    observation: {
      count: sampleRecords.length,
      readRecords: async (pred = () => true) => sampleRecords.filter(pred),
      readWindow: async (w: { status?: string }, pred: (record: TelemetryRecord) => boolean = () => true) => sampleRecords.filter(r => (!w.status || r.status === w.status) && pred(r)),
      readEvidence: async () => ({ available: true, records: sampleRecords }),
    },
    requestTelemetry: { observe: { event() {} } as never },
    featureCatalog: generatedFeatureCatalog,
    now: () => Date.parse('2026-10-10T00:01:00.000Z'),
  })
  const server = createServer(async (req, res) => {
    try { await routes(req, res, new URL(req.url!, 'http://127.0.0.1')) }
    catch (err: unknown) {
      const status = (err as { statusCode?: number; status?: number })?.statusCode ?? (err as { status?: number })?.status ?? 500
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (err as Error).message }))
    }
  }).listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const api = createEvidenceApi({
      async request<T>(path: string) {
        const res = await fetch(`${baseUrl}${path}`)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return await res.json() as T
      },
    })
    const problems = await api.problemsBatch(['n1', 'n2'])
    assert.deepEqual(problems.scope, { fleet: false, nodeIds: ['n1', 'n2'] })
    assert.equal(problems.items.length, 1)
    assert.deepEqual(problems.items[0]?.nodeIds, ['n1'])

    const operations = await api.operationsBatch(['n1', 'n2'])
    assert.deepEqual(operations.scope, { fleet: false, nodeIds: ['n1', 'n2'] })
    assert.equal(operations.items.length, 2)

    const originalCount = sampleRecords.length
    sampleRecords.push(...Array<TelemetryRecord>(10_001 - originalCount).fill(sampleRecords[0]))
    for (const path of ['features', 'businesses']) {
      const url = baseUrl + '/api/feature-analysis/' + path
      assert.equal((await fetch(url)).status, 422)
      assert.equal((await fetch(url + '?since=2026-10-10T00:00:00Z&until=2026-10-10T01:00:00Z')).status, 422)
    }
    sampleRecords.length = originalCount

    const statusFiltered = await api.telemetry({ nodeIds: ['n1', 'n2'], status: 'error' })
    assert.equal(statusFiltered.records.length, 1)
    assert.equal(statusFiltered.records[0]?.nodeId, 'n1')

    await assert.rejects(api.telemetry({ nodeId: 'n1', nodeIds: ['n2'] }), /HTTP 400/)
    await assert.rejects(api.telemetry({ nodeIds: ['n1', 'hidden'] }), /HTTP 403/)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }

  const skewNow = Date.parse('2026-10-10T00:00:00.000Z')
  const makeRuntime = (offsetMs: number): TelemetryRecord => ({
    kind: 'event', nodeId: 'n1', traceId: 'a'.repeat(32), spanId: 'b'.repeat(16),
    componentId: 'team-collaboration', version: '1.0.0', name: 'agent.runtime.snapshot', status: 'ok',
    startedAt: new Date(skewNow + offsetMs).toISOString(), endedAt: new Date(skewNow + offsetMs).toISOString(),
    attributes: { 'runtime.schema': 1, snapshot: JSON.stringify({ runId: 'd'.repeat(32), sequence: 1, process: 'spawned', turn: 'running', elapsedMs: 10 }) },
  })
  assert.equal(executionHistory([makeRuntime(30_000)], 'n1', 'team-collaboration', skewNow).runs.length, 1)
  assert.equal(executionHistory([makeRuntime(120_000)], 'n1', 'team-collaboration', skewNow).runs.length, 0)

  const snap = await createHealthApi({
    request: async <T>(path: string) => (path === '/health' ? {
      ok: true,
      observationStorage: { startedAt: '2026-01-01T00:00:00.000Z', lastReceivedAt: null, lastSavedAt: null, restoreFailures: 0, saveFailures: 0, cleanupFailures: 0, evidenceGap: false, queued: 0, dropped: 0, duplicates: 0 },
      observationArchive: { enabled: true, maxBytes: 1024, retentionHours: 72, errorsRetentionHours: 168, compressedBytes: 128, chunkCount: 1, errorChunkCount: 0, bufferedRecords: 0, bufferedBytes: 0, archivedRecords: 1, droppedRecords: 0, prunedChunks: 0, prunedBytes: 0, flushFailures: 0, readFailures: 0, oldestAt: null, newestAt: null, lastFlushedAt: null, lastError: null },
    } : {
      configured: true, observedAt: '2026-01-01T00:00:00.000Z',
      diagnostics: { dropped: 0, writeFailures: 0, lastError: null, pluginDatabase: { pools: 1, total: 2, idle: 1, waiting: 0, sessions: 1, inFlight: 0, maxConnectionsPerPool: 10, maxInFlightPerSession: 4 } },
    }) as T,
  }).snapshot()
  assert.equal(snap.observationArchive?.compressedBytes, 128)
})

caseTest('Control P1 UI adapters validate RED span denominator, exemplars, scoped problem reports, runtime health and operationId logs', {
  category: 'unit',
  reason: 'Verifies P1 Console UI data adapters strictly validate denominator=spans + exemplarTraceId, nodeId/componentId problem reports, ProcessRuntimeHealth + DB slow counters, and operationId server logs.',
}, async () => {
  const window = { since: '2026-01-01T00:00:00.000Z', until: '2026-01-01T00:02:00.000Z' }
  const calls: string[] = []
  const exemplarTrace = 'e'.repeat(32)
  const spansAggregate: TelemetryAggregateResult = {
    windowStart: window.since, windowEnd: window.until, bucketWidthMs: 60_000, generatedAt: '2026-01-01T00:05:00.000Z',
    dataCutoff: '2026-01-01T00:01:00.000Z', scope: { nodeId: 'server' }, retainedRecords: 10, scannedRecords: 6,
    total: 2, errors: 1, errorRate: 0.5, denominator: 'spans',
    buckets: [
      { start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T00:01:00.000Z', count: 2, errors: 1, durationMs: { p50: 100, p95: 250, max: 250 }, exemplarTraceId: exemplarTrace },
      { start: '2026-01-01T00:01:00.000Z', end: '2026-01-01T00:02:00.000Z', count: 0, errors: 0 },
    ],
    completeness: { status: 'retained-records-only', reason: 'retained' },
  }
  const evApi = createEvidenceApi({ async request<T>(path: string) { calls.push(path); return spansAggregate as T } })
  const agg = await evApi.aggregate({ ...window, nodeId: 'server', bucketMs: 60_000, denominator: 'spans' })
  assert.equal(agg.denominator, 'spans')
  assert.equal(new URL(calls.at(-1)!, 'http://localhost').searchParams.get('denominator'), 'spans')
  const rows = bucketRows(agg)
  assert.equal(rows[0]?.exemplarTraceId, exemplarTrace)
  assert.equal(rows[0]?.p95Ms, 250)
  assert.equal(rows[0]?.rawStart, '2026-01-01T00:00:00.000Z')
  assert.equal(rows[1]?.exemplarTraceId, undefined)

  const scopedReport = {
    items: [], total: 0, truncated: false, observedAt: window.until,
    scope: { fleet: false, ...window, nodeId: 'server', componentId: 'control-host' },
    completeness: { status: 'retained-records-only', reason: 'retained' },
  }
  const reportResult = await readProblemReport({
    async request<T>(path: string) { calls.push(path); return scopedReport as T },
  }, { ...window, nodeId: 'server', componentId: 'control-host' })
  assert.ok('since' in reportResult.scope)
  assert.equal(reportResult.scope.fleet, false)
  assert.equal(reportResult.scope.nodeId, 'server')
  assert.equal(reportResult.scope.componentId, 'control-host')
  const reportUrl = new URL(calls.at(-1)!, 'http://localhost')
  assert.equal(reportUrl.searchParams.get('nodeId'), 'server')
  assert.equal(reportUrl.searchParams.get('componentId'), 'control-host')
  await assert.rejects(readProblemReport({
    async request<T>() { return { ...scopedReport, scope: { ...scopedReport.scope, fleet: true } } as T },
  }, { ...window, nodeId: 'server', componentId: 'control-host' }), /问题报告/)

  const runtime = { uptimeSec: 120, rssBytes: 40_000_000, heapUsedBytes: 20_000_000, heapTotalBytes: 30_000_000, eventLoopP99Ms: 3.2 }
  const healthApi = createHealthApi({
    async request<T>(path: string) {
      if (path === '/health') {
        return {
          ok: true,
          observationStorage: { startedAt: '2026-01-01T00:00:00.000Z', lastReceivedAt: null, lastSavedAt: null, restoreFailures: 0, saveFailures: 0, cleanupFailures: 0, evidenceGap: false, queued: 0, dropped: 0, duplicates: 0 },
          runtime,
        } as T
      }
      return {
        configured: true, observedAt: '2026-01-01T00:00:00.000Z',
        diagnostics: {
          dropped: 0, writeFailures: 0, lastError: null, runtime,
          pluginDatabase: { pools: 1, total: 2, idle: 1, waiting: 0, sessions: 1, inFlight: 0, maxConnectionsPerPool: 2, maxInFlightPerSession: 16, slowQueries: 4, queryErrors: 1, slotRejections: 2, maxQueryMs: 910 },
        },
      } as T
    },
  })
  assert.equal((await healthApi.snapshot()).runtime?.eventLoopP99Ms, 3.2)
  const serverDiag = await healthApi.serverDiagnostics()
  assert.equal(serverDiag.diagnostics?.runtime?.uptimeSec, 120)
  assert.equal(serverDiag.diagnostics?.pluginDatabase?.slowQueries, 4)
  assert.equal(serverDiag.diagnostics?.pluginDatabase?.slotRejections, 2)
  await assert.rejects(() => createHealthApi({
    async request<T>() {
      return {
        ok: true,
        observationStorage: { startedAt: '2026-01-01T00:00:00.000Z', lastReceivedAt: null, lastSavedAt: null, restoreFailures: 0, saveFailures: 0, cleanupFailures: 0, evidenceGap: false, queued: 0, dropped: 0, duplicates: 0 },
        runtime: { uptimeSec: -1 },
      } as T
    },
  }).snapshot(), /invalid process runtime health/)

  const logApi = createServerLogsApi({
    async request<T>(path: string) {
      calls.push(path)
      return {
        items: [{ seq: 1, at: '2026-01-01T00:00:00.000Z', level: 'info', process: 'service', componentId: 'team-groups-server', pid: 10, message: 'ok', operationId: 'op-77' }],
        total: 1, truncated: false, latestSeq: 1, components: ['team-groups-server'],
        observedAt: '2026-01-01T00:00:01.000Z', retained: 1,
        completeness: { status: 'retained-logs-only', reason: 'retained' },
        health: { startedAt: '2026-01-01T00:00:00.000Z', lastReceivedAt: null, lastSavedAt: null, retained: 1, queued: 0, dropped: 0, evicted: 0, saveFailures: 0, restoreFailures: 0, gap: false },
      } as T
    },
  })
  const logs = await logApi.query({ operationId: 'op-77' })
  assert.equal(new URL(calls.at(-1)!, 'http://localhost').searchParams.get('operationId'), 'op-77')
  assert.equal(logs.items[0]?.operationId, 'op-77')
})

const lifecycleNow = Date.parse('2026-01-01T01:00:00.000Z')
const lifecycleAt = (seconds: number) => new Date(lifecycleNow + seconds * 1000).toISOString()
let lifecycleSpan = 0
const phaseRecord = (phase: string, status: 'completed' | 'failed' | 'waiting', startSeconds: number, endSeconds: number,
  options: { operationId?: string; componentId?: string; version?: string; errorCategory?: string; attributes?: Record<string, string | number | boolean> } = {}): TelemetryRecord => ({
  kind: 'span', nodeId: 'node-1', componentId: options.componentId ?? 'agent-execution', version: options.version ?? '1.0.0',
  name: 'agent.execution.phase', operationId: options.operationId ?? 'exec-1',
  traceId: (++lifecycleSpan).toString(16).padStart(32, '0'), spanId: lifecycleSpan.toString(16).padStart(16, '0'),
  startedAt: lifecycleAt(startSeconds), endedAt: lifecycleAt(endSeconds),
  status: status === 'failed' ? 'error' : 'ok',
  attributes: {
    'execution.phase': phase,
    ...(status === 'waiting' ? { 'result.outcome': 'waiting' } : status === 'failed' ? { 'result.outcome': 'failed', 'result.errorCategory': options.errorCategory ?? 'unknown' } : {}),
    ...(options.attributes ?? {}),
  },
})
const runtimeRecord = (seconds: number, run: Record<string, unknown>, options: { operationId?: string; componentId?: string; traceId?: string } = {}): TelemetryRecord => ({
  kind: 'event', nodeId: 'node-1', componentId: options.componentId ?? 'agent-adapter-codex', version: '1.0.0',
  name: 'agent.runtime.snapshot', operationId: options.operationId ?? 'exec-1',
  traceId: options.traceId ?? 'e'.repeat(32), spanId: (++lifecycleSpan).toString(16).padStart(16, '0'),
  startedAt: lifecycleAt(seconds), endedAt: lifecycleAt(seconds), status: 'ok',
  attributes: { 'runtime.schema': 1, snapshot: JSON.stringify(run) },
})

caseTest('Agent execution lifecycle distinguishes stalled, waiting user, failed stages and unconfirmed business results', {
  category: 'unit', reason: 'Process liveness, missing output and session creation must never be treated as task completion or failure.',
}, () => {
  const stallMs = 60_000, retentionMs = 2 * 60 * 60_000
  const running = { runId: 'a'.repeat(32), sequence: 1, process: 'spawned', turn: 'running', elapsedMs: 1000 }
  const stalled = deriveAgentExecutionLifecycles([
    phaseRecord('session_open', 'completed', -200, -199),
    phaseRecord('send_task', 'completed', -199, -198),
    runtimeRecord(-190, running),
    runtimeRecord(-100, { ...running, sequence: 2, elapsedMs: 91_000, resources: { state: 'sampled', rssBytes: 1024, cpuMs: 5 } }),
  ], 'node-1', lifecycleNow, { stallMs, retentionMs })
  assert.equal(stalled.executions.length, 1)
  assert.equal(stalled.executions[0]!.state, 'suspected_stalled')
  assert.equal(stalled.executions[0]!.stalled, true)
  assert.ok((stalled.executions[0]!.stalledMs ?? 0) >= 190_000, 'resource samples do not count as task progress')

  const waiting = deriveAgentExecutionLifecycles([
    runtimeRecord(-1860, { runId: 'b'.repeat(32), sequence: 1, process: 'unobserved', turn: 'unobserved', elapsedMs: 100,
      entry: { operationKey: 'c'.repeat(64), status: 'attention' } }, { componentId: 'team-collaboration' }),
  ], 'node-1', lifecycleNow, { stallMs, retentionMs })
  assert.equal(waiting.executions[0]!.state, 'waiting_user')
  assert.equal(waiting.executions[0]!.stalled, false)
  assert.ok(waiting.executions[0]!.phases.some(phase => phase.name === 'session_open' && phase.status === 'waiting'))

  const sendFailed = deriveAgentExecutionLifecycles([
    phaseRecord('session_open', 'completed', -20, -18),
    phaseRecord('send_task', 'failed', -18, -17, { errorCategory: 'send' }),
  ], 'node-1', lifecycleNow, { stallMs, retentionMs })
  assert.equal(sendFailed.executions[0]!.state, 'failed')
  assert.equal(sendFailed.executions[0]!.phases.find(phase => phase.name === 'send_task')?.errorCategory, 'send')

  const submitFailed = deriveAgentExecutionLifecycles([
    phaseRecord('session_open', 'completed', -30, -29),
    phaseRecord('send_task', 'completed', -29, -28),
    runtimeRecord(-25, { runId: 'd'.repeat(32), sequence: 1, process: 'spawned', turn: 'running', elapsedMs: 100 }),
    runtimeRecord(-10, { runId: 'd'.repeat(32), sequence: 2, process: 'exited', turn: 'completed', exitCode: 0, elapsedMs: 15_000 }),
    phaseRecord('submit_result', 'failed', -9, -8, { errorCategory: 'submit' }),
  ], 'node-1', lifecycleNow, { stallMs, retentionMs })
  assert.equal(submitFailed.executions[0]!.state, 'failed')
  assert.notEqual(submitFailed.executions[0]!.state, 'completed')
  assert.equal(submitFailed.executions[0]!.phases.find(phase => phase.name === 'agent_run')?.status, 'completed')

  const unconfirmed = deriveAgentExecutionLifecycles([
    phaseRecord('session_open', 'completed', -30, -29),
    phaseRecord('send_task', 'completed', -29, -28),
    runtimeRecord(-10, { runId: 'f'.repeat(32), sequence: 1, process: 'exited', turn: 'completed', exitCode: 0, elapsedMs: 15_000 }),
  ], 'node-1', lifecycleNow, { stallMs, retentionMs })
  assert.equal(unconfirmed.executions[0]!.state, 'unknown')
  assert.ok(unconfirmed.executions[0]!.evidence.missingEvidence.includes('缺少业务完成回执'))
})

caseTest('Agent execution lifecycle lets retry and confirmation supersede an earlier entry failure, and keeps continuations separate', {
  category: 'unit', reason: 'Latest entry evidence and authoritative confirmation must not be overridden by stale failures or continuation metadata.',
}, () => {
  const retentionMs = 2 * 60 * 60_000, stallMs = 60_000
  const recovered = deriveAgentExecutionLifecycles([
    runtimeRecord(-30, { runId: 'a'.repeat(32), sequence: 1, process: 'unobserved', turn: 'unobserved', elapsedMs: 1,
      entry: { operationKey: 'e'.repeat(64), status: 'failed' } }, { componentId: 'team-collaboration' }),
    runtimeRecord(-20, { runId: 'b'.repeat(32), sequence: 1, process: 'unobserved', turn: 'unobserved', elapsedMs: 1,
      entry: { operationKey: 'e'.repeat(64), status: 'opened' } }, { componentId: 'team-collaboration' }),
    phaseRecord('request', 'completed', -25, -24, { operationId: 'entry-op', componentId: 'team-collaboration', attributes: { 'execution.operationKey': 'e'.repeat(64) } }),
    phaseRecord('confirm_business', 'completed', -15, -14, { operationId: 'entry-op', componentId: 'team-collaboration', attributes: { 'execution.operationKey': 'e'.repeat(64) } }),
  ], 'node-1', lifecycleNow, { retentionMs, stallMs })
  assert.equal(recovered.executions.length, 1)
  assert.equal(recovered.executions[0]!.state, 'recovered')

  const continuation = deriveAgentExecutionLifecycles([
    phaseRecord('confirm_business', 'completed', -30, -29, { operationId: 'old', attributes: { 'execution.request.id': 'request-old' } }),
    phaseRecord('request', 'completed', -10, -9, { operationId: 'new', attributes: { 'execution.request.id': 'request-new' } }),
    phaseRecord('session_open', 'completed', -9, -8, { operationId: 'new', attributes: { 'execution.request.id': 'request-new' } }),
  ], 'node-1', lifecycleNow, { retentionMs, stallMs })
  assert.equal(continuation.executions.length, 2)
  assert.deepEqual(continuation.executions.map(execution => [execution.executionId, execution.state]).sort(),
    [['request-new', 'preparing'], ['request-old', 'completed']])

  const laterFailure = deriveAgentExecutionLifecycles([
    phaseRecord('request', 'completed', -40, -39, { operationId: 'late', attributes: { 'execution.request.id': 'late-request' } }),
    phaseRecord('confirm_business', 'completed', -30, -29, { operationId: 'late', attributes: { 'execution.request.id': 'late-request' } }),
    phaseRecord('submit_result', 'failed', -20, -19, { operationId: 'late', errorCategory: 'submit', attributes: { 'execution.request.id': 'late-request' } }),
  ], 'node-1', lifecycleNow, { retentionMs, stallMs })
  assert.equal(laterFailure.executions[0]!.state, 'failed')

  const terminalRunning = deriveAgentExecutionLifecycles([
    phaseRecord('session_open', 'completed', -20, -18),
    phaseRecord('send_task', 'completed', -18, -17),
  ], 'node-1', lifecycleNow, { retentionMs, stallMs })
  assert.equal(terminalRunning.executions[0]!.state, 'running')

  const unobservedProcess = deriveAgentExecutionLifecycles([
    phaseRecord('session_open', 'completed', -400, -399),
    phaseRecord('send_task', 'completed', -399, -398),
    runtimeRecord(-390, { runId: 'e'.repeat(32), sequence: 1, process: 'spawned', turn: 'unobserved', elapsedMs: 1000,
      resources: { state: 'sampled', rssBytes: 1024, cpuMs: 5 } }),
  ], 'node-1', lifecycleNow, { retentionMs, stallMs })
  assert.equal(unobservedProcess.executions[0]!.state, 'suspected_stalled')
  assert.equal(unobservedProcess.executions[0]!.stalled, true)
  assert.ok((unobservedProcess.executions[0]!.stalledMs ?? 0) >= 390_000, 'resource sampling alone is not progress')
})

caseTest('Agent execution lifecycle treats an explicit unknown phase outcome as unknown even on an error span', {
  category: 'unit', reason: 'Timeout or uncertain delivery evidence written on an error span must not become a confirmed failure.',
}, () => {
  const unknown = { ...phaseRecord('session_open', 'completed', -20, -19), status: 'error' as const,
    attributes: { ...phaseRecord('session_open', 'completed', -20, -19).attributes, 'result.outcome': 'unknown' } }
  const report = deriveAgentExecutionLifecycles([unknown], 'node-1', lifecycleNow, { retentionMs: 2 * 60 * 60_000, stallMs: 60_000 })
  assert.equal(report.executions[0]?.state, 'unknown')
  assert.equal(report.metrics.failures, 0)
})

caseTest('Agent execution lifecycle keeps verification-unknown entry results unknown and does not merge executions by task summary', {
  category: 'unit', reason: 'Unconfirmed entry results are not user waiting, and separate requests on one task node stay separate.',
}, () => {
  const retentionMs = 2 * 60 * 60_000, stallMs = 60_000
  const report = deriveAgentExecutionLifecycles([
    phaseRecord('request', 'completed', -20, -19, { operationId: 'entry-op', componentId: 'team-collaboration',
      attributes: { 'execution.operationKey': 'a'.repeat(64), 'result.outcome': 'unknown' } }),
    runtimeRecord(-19, { runId: 'b'.repeat(32), sequence: 1, process: 'unobserved', turn: 'unobserved', elapsedMs: 5,
      entry: { operationKey: 'a'.repeat(64), taskKey: 'c'.repeat(64), stepKey: 'd'.repeat(64), status: 'attention' } },
    { operationId: 'entry-op', componentId: 'team-collaboration' }),
  ], 'node-1', lifecycleNow, { retentionMs, stallMs })
  assert.equal(report.executions.length, 1)
  assert.equal(report.executions[0]!.state, 'unknown')
  assert.equal(report.executions[0]!.phases.some(phase => phase.status === 'waiting'), false)

  const separate = deriveAgentExecutionLifecycles([
    phaseRecord('request', 'completed', -60, -59, { operationId: 'first-op', attributes: { 'execution.request.id': 'request-A', 'execution.taskKey': 't'.repeat(64), 'execution.stepKey': 's'.repeat(64) } }),
    phaseRecord('request', 'completed', -30, -29, { operationId: 'second-op', attributes: { 'execution.request.id': 'request-B', 'execution.taskKey': 't'.repeat(64), 'execution.stepKey': 's'.repeat(64) } }),
    phaseRecord('confirm_business', 'completed', -28, -27, { operationId: 'first-confirm', componentId: 'team-collaboration', attributes: { 'execution.request.id': 'request-A' } }),
  ], 'node-1', lifecycleNow, { retentionMs, stallMs })
  assert.equal(separate.executions.length, 2)
  assert.deepEqual(separate.executions.map(execution => execution.executionId).sort(), ['request-A', 'request-B'])
})

caseTest('Agent execution lifecycle joins entry, work and client task phases into one business execution', {
  category: 'unit', reason: 'Task writes with their original work request identity must complete the execution that started the session.',
}, () => {
  const retentionMs = 2 * 60 * 60_000, stallMs = 60_000
  const taskKey = 'b'.repeat(64), stepKey = 'c'.repeat(64), operationKey = 'd'.repeat(64)
  const report = deriveAgentExecutionLifecycles([
    phaseRecord('request', 'completed', -60, -59, { operationId: 'entry-op', componentId: 'team-collaboration',
      attributes: { 'execution.operationKey': operationKey, 'execution.taskKey': taskKey, 'execution.stepKey': stepKey } }),
    runtimeRecord(-58, { runId: 'a'.repeat(32), sequence: 1, process: 'unobserved', turn: 'unobserved', elapsedMs: 10,
      entry: { operationKey, taskKey, stepKey, status: 'opened' } }, { operationId: 'entry-op', componentId: 'agent-adapter-icode' }),
    phaseRecord('request', 'completed', -57, -56, { operationId: 'work-op', attributes: { 'execution.request.id': 'request-R', 'execution.operationKey': operationKey } }),
    phaseRecord('session_open', 'completed', -56, -55, { operationId: 'work-op', attributes: { 'execution.request.id': 'request-R', 'execution.operationKey': operationKey } }),
    phaseRecord('submit_result', 'completed', -54, -53, { operationId: 'submit-op', componentId: 'team-collaboration', attributes: { 'execution.request.id': 'request-R' } }),
    phaseRecord('confirm_business', 'completed', -52, -51, { operationId: 'confirm-op', componentId: 'team-collaboration', attributes: { 'execution.request.id': 'request-R' } }),
  ], 'node-1', lifecycleNow, { retentionMs, stallMs })
  assert.equal(report.executions.length, 1)
  const execution = report.executions[0]!
  assert.equal(execution.state, 'completed')
  assert.equal(execution.executionId, 'request-R')
  assert.ok(execution.phases.some(phase => phase.name === 'submit_result'))
  assert.ok(execution.phases.some(phase => phase.name === 'confirm_business'))
  assert.equal(execution.evidence.missingEvidence.includes('缺少业务完成回执'), false)
})

caseTest('Agent execution lifecycle metrics cover the whole window while executions stay bounded', {
  category: 'unit', reason: 'A truncated execution list must not silently understate failures in the retention window.',
}, async () => {
  const retentionMs = 2 * 60 * 60_000, stallMs = 60_000
  const records = Array.from({ length: 21 }, (_, index) => phaseRecord('confirm_business', 'failed', -120 + index, -119 + index, {
    operationId: `exec-${index}`, errorCategory: 'confirm',
  }))
  const report = deriveAgentExecutionLifecycles(records, 'node-1', lifecycleNow, { retentionMs, stallMs, limit: 20 })
  assert.equal(report.truncated, true)
  assert.equal(report.executions.length, 20)
  assert.equal(report.metrics.total, 21)
  assert.equal(report.metrics.failures, 21)
  const parsed = await readAgentLifecycle({ async request<T>(path: string) {
    assert.equal(path, '/api/agents/lifecycles?nodeId=node-1')
    return report as T
  } }, 'node-1', undefined, new AbortController().signal)
  assert.equal(parsed.metrics.total, 21)
  await assert.rejects(readAgentLifecycle({ async request<T>() {
    return { ...report, truncated: true, metrics: { ...report.metrics, total: 20 } } as T
  } }, 'node-1', undefined, new AbortController().signal), /格式异常/)
})

caseTest('Agent execution lifecycle counts recovered retries once and preserves original business identity across transport changes', {
  category: 'unit', reason: 'Retries and a local-to-remote handoff must remain one execution with recoverable evidence and metrics.',
}, () => {
  const retentionMs = 2 * 60 * 60_000, stallMs = 60_000
  const recovered = deriveAgentExecutionLifecycles([
    phaseRecord('session_open', 'failed', -50, -49, { errorCategory: 'session', operationId: 'request-recover' }),
    phaseRecord('session_open', 'completed', -48, -47, { operationId: 'request-recover' }),
    phaseRecord('send_task', 'completed', -47, -46, { operationId: 'request-recover' }),
    runtimeRecord(-30, { runId: '9'.repeat(32), sequence: 1, process: 'spawned', turn: 'running', elapsedMs: 100 }, { operationId: 'request-recover' }),
    runtimeRecord(-20, { runId: '9'.repeat(32), sequence: 2, process: 'exited', turn: 'completed', exitCode: 0, elapsedMs: 10_000 }, { operationId: 'request-recover' }),
    phaseRecord('submit_result', 'completed', -19, -18, { operationId: 'request-recover' }),
    phaseRecord('confirm_business', 'completed', -17, -16, { operationId: 'request-recover' }),
  ], 'node-1', lifecycleNow, { stallMs, retentionMs })
  assert.equal(recovered.executions.length, 1)
  const execution = recovered.executions[0]!
  assert.equal(execution.state, 'recovered')
  assert.equal(execution.phases.filter(phase => phase.name === 'session_open').length, 2)
  assert.equal(execution.phases.filter(phase => phase.name === 'session_open')[1]?.retries, 1)
  assert.equal(execution.evidence.taskExecutionMs, 10_000)
  assert.equal(recovered.metrics.total, 1)
  assert.equal(recovered.metrics.recoveries, 1)
  assert.equal(recovered.metrics.failures, 0)
  assert.equal(recovered.metrics.stageDurationMs.agent_run?.p50, 10_000)

  const handoff = deriveAgentExecutionLifecycles([
    phaseRecord('session_open', 'completed', -20, -19, { operationId: 'original-request' }),
    phaseRecord('agent_run', 'completed', -18, -17, { componentId: 'agent-adapter-remote', version: '9.1.0', operationId: 'remote-operation',
      attributes: { 'execution.operation.id': 'original-request' } }),
  ], 'node-1', lifecycleNow, { stallMs, retentionMs })
  assert.equal(handoff.executions.length, 1)
  assert.equal(handoff.executions[0]!.executionId, 'original-request')
  assert.deepEqual(handoff.executions[0]!.componentIds, ['agent-adapter-remote', 'agent-execution'])
  assert.ok(handoff.executions[0]!.identities.operationIds.includes('remote-operation'))
})

caseTest('Agent lifecycle API validates node scope, component filters and response integrity', {
  category: 'unit', reason: 'Control must not import an unverified lifecycle report or accept a different node scope.',
}, async () => {
  const report = deriveAgentExecutionLifecycles([
    phaseRecord('session_open', 'completed', -20, -19, { operationId: 'request-api' }),
    phaseRecord('confirm_business', 'completed', -10, -9, { operationId: 'request-api' }),
  ], 'node-1', lifecycleNow, { retentionMs: 2 * 60 * 60_000 })
  const session = { async request<T>(path: string) {
    assert.equal(path, '/api/agents/lifecycles?nodeId=node-1')
    return report as T
  } }
  assert.equal((await readAgentLifecycle(session, 'node-1', undefined, new AbortController().signal)).executions.length, 1)
  await assert.rejects(readAgentLifecycle({ async request<T>() { return { ...report, nodeId: 'other' } as T } }, 'node-1', undefined, new AbortController().signal), /格式异常/)
  await assert.rejects(readAgentLifecycle({ async request<T>() { return { ...report, metrics: { ...report.metrics, total: 2 } } as T } }, 'node-1', undefined, new AbortController().signal), /格式异常/)
  const host = { nodeId: 'node-1', hostname: 'host', lastSeenAt: lifecycleAt(0), health: 'healthy', manager: { id: 'agent-management', version: '1', health: 'healthy' },
    adapters: [{ id: 'agent-adapter-codex', version: '1', health: 'healthy' }], discovery: { state: 'missing' as const }, executions: [] }
  const route = createAgentInventoryRoute({
    adminFleet: async (request: IncomingMessage) => {
      if (request.headers.authorization !== 'Bearer ok') { const { HttpError } = await import('../../../../framework/shared/http/request-contract.js'); throw new HttpError(401, 'unauthorized') }
      return { activeNodes: 1, hosts: [host] }
    },
    lifecycle: async (query: { nodeId?: string; componentId?: string; crossNode?: boolean }) => ({
      ...report,
      ...(query.nodeId ? { nodeId: query.nodeId } : { nodeId: undefined }),
      ...(query.componentId ? { componentId: query.componentId } : {}),
    }),
    history: async () => { throw new Error('not used') },
    read: async () => ({ activeNodes: 1, hosts: [] , observedAt: lifecycleAt(0) }),
  } as unknown as Parameters<typeof createAgentInventoryRoute>[0])
  const server = createServer((request, response) => {
    void route(request, response, new URL(request.url!, 'http://localhost')).catch(error => {
      const status = typeof error === 'object' && error && 'status' in error ? Number((error as { status: number }).status) : 500
      response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'failed' }))
    })
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    assert.equal((await fetch(`${base}/api/agents/lifecycles?nodeId=node-1`)).status, 401)
    const headers = { authorization: 'Bearer ok' }
    assert.equal((await fetch(`${base}/api/agents/lifecycles`, { headers })).status, 400)
    assert.equal((await fetch(`${base}/api/agents/lifecycles?nodeId=missing`, { headers })).status, 404)
    assert.equal((await fetch(`${base}/api/agents/lifecycles?nodeId=node-1&componentId=missing`, { headers })).status, 404)
    const ok = await fetch(`${base}/api/agents/lifecycles?nodeId=node-1&componentId=agent-adapter-codex`, { headers })
    assert.equal(ok.status, 200)
    assert.equal((await ok.json() as { componentId: string }).componentId, 'agent-adapter-codex')
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }

  const seenWindows: Array<{ nodeIds?: readonly string[] }> = []
  const reader = createAgentReader({
    async readWindow(window, match) {
      seenWindows.push({ nodeIds: window.nodeIds })
      const items = [phaseRecord('session_open', 'completed', -20, -19, { operationId: 'request-pushdown' })]
      return match ? items.filter(match) : items
    },
  }, () => lifecycleNow)
  const pushed = await reader.lifecycle('node-1')
  assert.equal(pushed.executions.length, 1)
  await reader.history('node-1', 'agent-adapter-codex')
  assert.deepEqual(seenWindows, [{ nodeIds: ['node-1'] }, { nodeIds: ['node-1'] }])
})

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { build } from 'esbuild'
import type { Page } from 'playwright'
import { addModuleScript, type TestBrowser } from '../../../../engineering/testing/browser.js'
import type { AttributionStatusProjection } from '../../../domain/code-attribution/src/contract.js'
import type { DataRecordSummary } from '../../../domain/data-access/src/contract.js'
import type { StatusProjection } from '../../../domain/data-platform/src/contract.js'

export const BUNDLE_VERSION_TEST = '1.0.0-test'
export const ORIGIN = 'http://boundary-ui.test'
export const BUSINESS_URL = 'https://teams.example.test'
export const SERVICE_BINDING_ID = `sha256:${createHash('sha256').update(new URL(BUSINESS_URL).href).digest('hex')}`
export const TEST_IDENTITY = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: SERVICE_BINDING_ID }
export const LOCAL_SESSION_UUID = '11111111-2222-4333-8444-555555555555'
export const CLOUD_SESSION_UUID = '22222222-3333-4444-8555-666666666666'
export const GROUP_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

interface BuiltUiBundles {
  dataPlatformUi: string
  sessionManagementUi: string
  dataAccessUi: string
  codeAttributionUi: string
}

let cachedUiBundles: Promise<BuiltUiBundles> | undefined

export function loadUiBundles(): Promise<BuiltUiBundles> {
  const options = {
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    legalComments: 'none',
    define: {
      BUNDLE_VERSION: JSON.stringify(BUNDLE_VERSION_TEST),
      'process.env.NODE_ENV': '"production"',
    },
  } as const
  cachedUiBundles ??= Promise.all([
    build({ ...options, entryPoints: ['business/domain/data-platform/src/client/ui/index.ts'] }),
    build({ ...options, entryPoints: ['business/domain/session-management/src/client/ui/index.ts'] }),
    build({ ...options, entryPoints: ['business/domain/data-access/src/client/ui/index.ts'] }),
    build({ ...options, entryPoints: ['business/domain/code-attribution/src/client/ui/index.ts'] }),
  ]).then(([dp, sm, da, ca]) => ({
    dataPlatformUi: dp.outputFiles[0]!.text,
    sessionManagementUi: sm.outputFiles[0]!.text,
    dataAccessUi: da.outputFiles[0]!.text,
    codeAttributionUi: ca.outputFiles[0]!.text,
  }))
  return cachedUiBundles
}

export function makeStatusProjection(overrides: Partial<StatusProjection> = {}): StatusProjection {
  return {
    componentId: 'data-platform',
    version: BUNDLE_VERSION_TEST,
    capture: 'ready',
    collection: {
      sessionsRoot: '/home/alice/.chrys/sessions',
      observedSessions: 2,
      observedRepositories: 1,
      captureFailures: 0,
    },
    auth: 'ready',
    server: 'ready',
    remoteEndpoint: BUSINESS_URL,
    drain: 'scheduled',
    storage: 'ok',
    lock: 'unsupported',
    consent: {
      enabled: true,
      decidedAt: '2026-11-01T00:00:00.000Z',
      noticeAcknowledgedAt: '2026-11-01T00:00:00.000Z',
      bindingState: 'bound',
    },
    queue: { prepared: 0, sending: 0, acknowledged: 4, failed: 0, conflict: 0, dropped: 0, pendingBytes: 0 },
    overflow: 0,
    journal: { state: 'counted', inbox: 0, claimed: 0, failed: 0, overflow: 0, unsupportedKinds: 0 },
    hooks: {
      icode: { state: 'installed' },
    },
    cursor: { sessions: 2, lastSequence: 10, gaps: 0, unparsed: 0, resets: 0 },
    workspace: { captured: 0, omitted: 0, failures: 0 },
    sync: { running: false, pendingSessions: 1, lastSyncedAt: '2026-11-20T09:00:00.000Z' },
    dependencies: [],
    ...overrides,
  }
}

export function makeCodeAttributionStatusProjection(overrides: Partial<AttributionStatusProjection> = {}): AttributionStatusProjection {
  return {
    auth: 'ready',
    server: 'ready',
    storage: 'ok',
    consentEnabled: true,
    attributionMode: 'teams',
    adoption: { state: 'ready', candidates: 0, matchedFiles: 0, adoptedLines: 0, unmatchedStagedFiles: 0, deferred: 0 },
    repositories: 1,
    ...overrides,
  }
}

export function makeDataAccessRecord(overrides: Partial<DataRecordSummary> & { session_id: string }): DataRecordSummary {
  return {
    snapshot_id: `snap_${overrides.session_id}`,
    checkpoint_reason: 'upstream_ingest',
    started_at: '2026-11-20T06:00:00.000Z',
    user_id: 'user-alice',
    user_name: '张工',
    team_id: 'team-platform',
    team_path: ['team-platform'],
    repository_identities: ['github.com/acme/repo'],
    index: {
      agent_profile: 'icode',
      model: 'deepseek-reasoner',
      tools: ['read_file'],
      skills: [],
      mcps: [],
      sub_agents: [],
      commits: [],
      pull_requests: [],
      diffs: [],
    },
    object: { ref: `obj_${overrides.session_id}`, sha256: 'a'.repeat(64), bytes: 256, format_version: 2 },
    preview: '默认会话标题',
    ...overrides,
  }
}

export interface RouteHandlers {
  onDataPlatform?: (command: Record<string, unknown>, meta: { bound: boolean; expectedIdentity?: unknown }) => unknown | Promise<unknown>
  onSessionManagement?: (command: Record<string, unknown>, meta: { bound: boolean; expectedIdentity?: unknown }) => unknown | Promise<unknown>
  onCodeAttribution?: (command: Record<string, unknown>, meta: { bound: boolean; expectedIdentity?: unknown }) => unknown | Promise<unknown>
  onDataAccess?: (command: Record<string, unknown>) => unknown | Promise<unknown>
  onProjectBlueprint?: (command: Record<string, unknown>) => unknown | Promise<unknown>
  onAccountAccess?: (command: Record<string, unknown>) => unknown | Promise<unknown>
}

export async function openBoundaryPage(
  browser: TestBrowser,
  handlers: RouteHandlers,
  hash = '',
): Promise<{ page: Page; pageErrors: string[] }> {
  const bundles = await loadUiBundles()
  const page = await browser.newPage({ timezoneId: 'Asia/Shanghai', viewport: { width: 1280, height: 900 } })
  const pageErrors: string[] = []
  page.on('pageerror', error => pageErrors.push(error.message))

  let opSequence = 0
  const pendingResults = new Map<string, { ok: true; value: unknown } | { ok: false; status: number; message: string }>()

  await page.route(`${ORIGIN}/**`, async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.resourceType() === 'document') {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html><head><meta charset="utf-8"></head><body><main id="root"></main></body></html>',
      })
      return
    }
    if (url.pathname === '/bundles/data-platform-ui.js') {
      await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body: bundles.dataPlatformUi })
      return
    }
    if (url.pathname === '/bundles/session-management-ui.js') {
      await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body: bundles.sessionManagementUi })
      return
    }
    if (url.pathname === '/bundles/data-access-ui.js') {
      await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body: bundles.dataAccessUi })
      return
    }
    if (url.pathname === '/bundles/code-attribution-ui.js') {
      await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body: bundles.codeAttributionUi })
      return
    }
    if (url.pathname.startsWith('/api/otlp/')) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
      return
    }
    const payload = request.postDataJSON() as Record<string, unknown>
    try {
      if (url.pathname === '/api/bundles/account-access/call') {
        const result = handlers.onAccountAccess
          ? await handlers.onAccountAccess(payload)
          : payload.action === 'request-identity'
            ? TEST_IDENTITY
            : { account: { userId: 'alice', username: 'alice' } }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result }) })
        return
      }
      if (url.pathname === '/api/bundles/data-access/call') {
        if (!handlers.onDataAccess) throw Object.assign(new Error(`Unexpected data-access call ${String(payload.action)}`), { status: 400 })
        const result = await handlers.onDataAccess(payload)
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result }) })
        return
      }
      if (url.pathname === '/api/bundles/project-blueprint/call-bound') {
        if (!handlers.onProjectBlueprint) throw Object.assign(new Error(`Unexpected project-blueprint call ${String(payload.action)}`), { status: 400 })
        const result = await handlers.onProjectBlueprint(payload)
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result }) })
        return
      }
      if (url.pathname === '/api/bundles/code-attribution/call' || url.pathname === '/api/bundles/code-attribution/call-bound') {
        const bound = url.pathname.endsWith('/call-bound')
        const rawHeader = request.headers()['x-icode-expected-identity']
        const expectedIdentity = rawHeader ? JSON.parse(rawHeader) : undefined
        if (payload.action === 'ui.submit') {
          const id = `op-${++opSequence}`
          const inner = payload.command as Record<string, unknown>
          try {
            if (!handlers.onCodeAttribution) throw Object.assign(new Error(`Unexpected code-attribution command ${String(inner.action)}`), { status: 400 })
            const value = await handlers.onCodeAttribution(inner, { bound, expectedIdentity })
            pendingResults.set(id, { ok: true, value })
          } catch (error) {
            const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 400
            pendingResults.set(id, { ok: false, status, message: error instanceof Error ? error.message : String(error) })
          }
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: { state: 'accepted', id } }) })
          return
        }
        if (payload.action === 'ui.result') {
          const id = String(payload.id)
          const entry = pendingResults.get(id)
          if (!entry) {
            await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: `unknown operation ${id}` }) })
            return
          }
          pendingResults.delete(id)
          if (!entry.ok) {
            await route.fulfill({ status: entry.status, contentType: 'application/json', body: JSON.stringify({ error: entry.message }) })
            return
          }
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: { state: 'completed', result: entry.value } }) })
          return
        }
        if (!handlers.onCodeAttribution) throw Object.assign(new Error(`Unexpected code-attribution command ${String(payload.action)}`), { status: 400 })
        const result = await handlers.onCodeAttribution(payload, { bound, expectedIdentity })
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result }) })
        return
      }
      if (url.pathname === '/api/bundles/session-management/call' || url.pathname === '/api/bundles/session-management/call-bound') {
        const bound = url.pathname.endsWith('/call-bound')
        const rawHeader = request.headers()['x-icode-expected-identity']
        const expectedIdentity = rawHeader ? JSON.parse(rawHeader) : undefined
        if (payload.action === 'ui.submit') {
          const id = `op-${++opSequence}`
          const inner = payload.command as Record<string, unknown>
          try {
            if (!handlers.onSessionManagement) throw Object.assign(new Error(`Unexpected session-management command ${String(inner.action)}`), { status: 400 })
            const value = await handlers.onSessionManagement(inner, { bound, expectedIdentity })
            pendingResults.set(id, { ok: true, value })
          } catch (error) {
            const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 400
            pendingResults.set(id, { ok: false, status, message: error instanceof Error ? error.message : String(error) })
          }
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: { state: 'accepted', id } }) })
          return
        }
        if (payload.action === 'ui.result') {
          const id = String(payload.id)
          const entry = pendingResults.get(id)
          if (!entry) {
            await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: `unknown operation ${id}` }) })
            return
          }
          pendingResults.delete(id)
          if (!entry.ok) {
            await route.fulfill({ status: entry.status, contentType: 'application/json', body: JSON.stringify({ error: entry.message }) })
            return
          }
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: { state: 'completed', result: entry.value } }) })
          return
        }
        if (!handlers.onSessionManagement) throw Object.assign(new Error(`Unexpected session-management command ${String(payload.action)}`), { status: 400 })
        const result = await handlers.onSessionManagement(payload, { bound, expectedIdentity })
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result }) })
        return
      }
      if (url.pathname === '/api/bundles/data-platform/call' || url.pathname === '/api/bundles/data-platform/call-bound') {
        const bound = url.pathname.endsWith('/call-bound')
        const rawHeader = request.headers()['x-icode-expected-identity']
        const expectedIdentity = rawHeader ? JSON.parse(rawHeader) : undefined
        if (payload.action === 'ui.submit') {
          const id = `op-${++opSequence}`
          const inner = payload.command as Record<string, unknown>
          try {
            if (!handlers.onDataPlatform) throw Object.assign(new Error(`Unexpected data-platform command ${String(inner.action)}`), { status: 400 })
            const value = await handlers.onDataPlatform(inner, { bound, expectedIdentity })
            pendingResults.set(id, { ok: true, value })
          } catch (error) {
            const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 400
            pendingResults.set(id, { ok: false, status, message: error instanceof Error ? error.message : String(error) })
          }
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: { state: 'accepted', id } }) })
          return
        }
        if (payload.action === 'ui.result') {
          const id = String(payload.id)
          const entry = pendingResults.get(id)
          if (!entry) {
            await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: `unknown operation ${id}` }) })
            return
          }
          pendingResults.delete(id)
          if (!entry.ok) {
            await route.fulfill({ status: entry.status, contentType: 'application/json', body: JSON.stringify({ error: entry.message }) })
            return
          }
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: { state: 'completed', result: entry.value } }) })
          return
        }
        if (!handlers.onDataPlatform) throw Object.assign(new Error(`Unexpected data-platform command ${String(payload.action)}`), { status: 400 })
        const result = await handlers.onDataPlatform(payload, { bound, expectedIdentity })
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result }) })
        return
      }
      await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: `Unhandled route ${url.pathname}` }) })
    } catch (error) {
      const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 400
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) })
    }
  })

  await page.goto(`${ORIGIN}/${hash}`)
  await addModuleScript(
    page,
    `import * as dpUi from '/bundles/data-platform-ui.js';
import * as smUi from '/bundles/session-management-ui.js';
import * as daUi from '/bundles/data-access-ui.js';
import * as caUi from '/bundles/code-attribution-ui.js';
globalThis.__dpUi = dpUi;
globalThis.__smUi = smUi;
globalThis.__daUi = daUi;
globalThis.__caUi = caUi;
globalThis.__makeObservation = () => ({
  observeBrowserOperation(_name, _attrs, body) {
    return body({ event() {} });
  },
  tracedFetch(_name, input, init) {
    return fetch(input, init);
  },
  async tracedJson(_name, input, init) {
    const response = await fetch(input, init);
    const value = await response.json();
    return { response, value };
  },
});
globalThis.__makeShellContext = (contributionId, extras = {}) => {
  const controller = new AbortController();
  return {
    controller,
    context: {
      device: 'local',
      preview: false,
      contributionId,
      signal: controller.signal,
      observation: globalThis.__makeObservation(),
      appearance: { mode: () => 'light', subscribe: () => () => {} },
      navigation: {
        go(nextHash) {
          location.hash = nextHash;
          return Promise.resolve(true);
        },
        current: () => undefined,
        subscribe: () => () => {},
      },
      setDirty() {},
      reportError(error) {
        throw error instanceof Error ? error : new Error(String(error));
      },
      ...extras,
    },
  };
};
globalThis.__mountSessionRecords = () => {
  const { context } = globalThis.__makeShellContext('session-records');
  globalThis.__smUi.mount(document.querySelector('#root'), context);
};
globalThis.__mountProjectSessions = identity => {
  const regions = {
    has: target => target === 'project.blueprint',
    observe: target => ({ read: () => target === 'project.blueprint', subscribe: () => () => {} }),
    subscribe: () => () => {},
    mount: () => () => {},
  };
  const { context } = globalThis.__makeShellContext('project-sessions', {
    regions,
    regionInput: {
      projectId: 'project-alpha',
      members: [{ id: 'author-1', name: '张工' }],
      requestIdentity: identity,
    },
  });
  globalThis.__smUi.mount(document.querySelector('#root'), context);
};`,
  )
  return { page, pageErrors }
}

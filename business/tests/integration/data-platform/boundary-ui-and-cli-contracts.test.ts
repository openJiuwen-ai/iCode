// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { assertLocatorAttribute, assertLocatorChecked, assertLocatorCount, assertLocatorText, assertLocatorTextContains, assertLocatorVisible, launchTestBrowser } from '../../../../engineering/testing/browser.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import type { AttributionDetailResult, AttributionListResult, GitAiInspection } from '../../../domain/code-attribution/src/contract.js'
import type { DataPlatformService } from '../../../domain/data-platform/src/client/index.js'
import type { HookInspection, LocalSessionsResult } from '../../../domain/data-platform/src/contract.js'

import { BUNDLE_VERSION_TEST, BUSINESS_URL, TEST_IDENTITY, LOCAL_SESSION_UUID, makeStatusProjection, makeCodeAttributionStatusProjection, openBoundaryPage, type RouteHandlers } from '../../support/data-platform/boundary-ui.js'

caseTest('all 11 declared UI contributions match all four manifests with unique host region targets and action links mount cleanly from bundled entrypoints', {
  category: 'unit',
  reason: 'Black-box outer-boundary guard verifying manifest.json contributions align 1:1 with esbuild-bundled data-platform, session-management, data-access, and code-attribution UI entrypoints in real Chromium.',
}, async () => {
  const [dpManifestRaw, smManifestRaw, daManifestRaw, caManifestRaw] = await Promise.all([
    readFile(resolve('business/domain/data-platform/manifest.json'), 'utf8'),
    readFile(resolve('business/domain/session-management/manifest.json'), 'utf8'),
    readFile(resolve('business/domain/data-access/manifest.json'), 'utf8'),
    readFile(resolve('business/domain/code-attribution/manifest.json'), 'utf8'),
  ])
  const dpManifest = JSON.parse(dpManifestRaw).client as { uiApi: string; contributions: Array<Record<string, unknown>> }
  const smManifest = JSON.parse(smManifestRaw).client as { uiApi: string; contributions: Array<Record<string, unknown>> }
  const daManifest = JSON.parse(daManifestRaw).client as { uiApi: string; contributions: Array<Record<string, unknown>> }
  const caManifest = JSON.parse(caManifestRaw).client as { uiApi: string; contributions: Array<Record<string, unknown>> }

  const browser = await launchTestBrowser()
  try {
    const { page, pageErrors } = await openBoundaryPage(browser, {})
    const exported = await page.evaluate(() => {
      const host = globalThis as unknown as {
        __dpUi: { version: string; uiApi: string; contributions: Array<Record<string, unknown>>; mount: unknown }
        __smUi: { version: string; uiApi: string; contributions: Array<Record<string, unknown>>; mount: unknown }
        __daUi: { version: string; uiApi: string; contributions: Array<Record<string, unknown>>; mount: unknown }
        __caUi: { version: string; uiApi: string; contributions: Array<Record<string, unknown>>; mount: unknown }
      }
      return {
        dp: {
          version: host.__dpUi.version,
          uiApi: host.__dpUi.uiApi,
          contributions: host.__dpUi.contributions,
          hasMount: typeof host.__dpUi.mount === 'function',
        },
        sm: {
          version: host.__smUi.version,
          uiApi: host.__smUi.uiApi,
          contributions: host.__smUi.contributions,
          hasMount: typeof host.__smUi.mount === 'function',
        },
        da: {
          version: host.__daUi.version,
          uiApi: host.__daUi.uiApi,
          contributions: host.__daUi.contributions,
          hasMount: typeof host.__daUi.mount === 'function',
        },
        ca: {
          version: host.__caUi.version,
          uiApi: host.__caUi.uiApi,
          contributions: host.__caUi.contributions,
          hasMount: typeof host.__caUi.mount === 'function',
        },
      }
    })

    checkpoint.equal(exported.dp.version, BUNDLE_VERSION_TEST)
    checkpoint.equal(exported.dp.uiApi, dpManifest.uiApi)
    checkpoint.equal(exported.dp.hasMount, true)
    checkpoint.deepEqual(exported.dp.contributions, dpManifest.contributions)
    checkpoint.deepEqual(
      exported.dp.contributions.map(item => item.id),
      [
        'data-platform-page',
        'data-platform-settings',
        'session-sync',
        'session-actions',
        'consent-notice',
      ],
    )

    checkpoint.equal(exported.sm.version, BUNDLE_VERSION_TEST)
    checkpoint.equal(exported.sm.uiApi, smManifest.uiApi)
    checkpoint.equal(exported.sm.hasMount, true)
    checkpoint.deepEqual(exported.sm.contributions, smManifest.contributions)
    checkpoint.deepEqual(
      exported.sm.contributions.map(item => item.id),
      ['project-sessions', 'session-records'],
    )
    const sessionRecordsContribution = exported.sm.contributions.find(item => item.id === 'session-records')
    checkpoint.equal(sessionRecordsContribution?.routeLifecycle, 'retained')
    checkpoint.equal(sessionRecordsContribution?.hostPage, 'agent-sessions')
    checkpoint.equal(sessionRecordsContribution?.hostTab, 'records')

    checkpoint.equal(exported.da.version, BUNDLE_VERSION_TEST)
    checkpoint.equal(exported.da.uiApi, daManifest.uiApi)
    checkpoint.equal(exported.da.hasMount, true)
    checkpoint.deepEqual(exported.da.contributions, daManifest.contributions)
    checkpoint.deepEqual(
      exported.da.contributions.map(item => item.id),
      ['data-access-page', 'data-access-settings'],
    )

    checkpoint.equal(exported.ca.version, BUNDLE_VERSION_TEST)
    checkpoint.equal(exported.ca.uiApi, caManifest.uiApi)
    checkpoint.equal(exported.ca.hasMount, true)
    checkpoint.deepEqual(exported.ca.contributions, caManifest.contributions)
    checkpoint.deepEqual(
      exported.ca.contributions.map(item => item.id),
      ['code-attribution-page', 'code-attribution-settings'],
    )

    const allContributionIds = [
      ...exported.dp.contributions,
      ...exported.sm.contributions,
      ...exported.da.contributions,
      ...exported.ca.contributions,
    ].map(item => item.id)
    checkpoint.equal(allContributionIds.length, 11)
    checkpoint.equal(allContributionIds.includes('personal-session-continue'), false)
    const regionTargets = [
      ...exported.dp.contributions,
      ...exported.sm.contributions,
      ...exported.da.contributions,
      ...exported.ca.contributions,
    ].filter(item => item.slot === 'region' && typeof item.target === 'string').map(item => item.target)
    checkpoint.equal(regionTargets.filter(target => target === 'page.agent-sessions.actions').length, 1)

    await page.evaluate(() => {
      const host = globalThis as unknown as {
        __dpUi: { mount(container: HTMLElement, context: Record<string, unknown>): () => void }
        __makeShellContext(id: string): { context: Record<string, unknown> }
        __unmountAction?: () => void
      }
      const { context } = host.__makeShellContext('session-actions')
      host.__unmountAction = host.__dpUi.mount(document.querySelector('#root')!, context)
    })
    const settingsLink = page.getByRole('link', { name: '采集设置', exact: true })
    await assertLocatorVisible(settingsLink)
    await assertLocatorAttribute(settingsLink, 'href', '#extension/data-platform/data-platform-settings')
    await page.evaluate(() => {
      const host = globalThis as unknown as { __unmountAction?: () => void }
      host.__unmountAction?.()
    })
    await assertLocatorCount(settingsLink, 0)
    checkpoint.deepEqual(pageErrors, [])
  } finally {
    await browser.close()
  }
})

caseTest('data-platform consent-notice, session-sync, data-platform-settings, and hidden data-platform-page mount and complete primary UI interactions', {
  category: 'unit',
  timeout: 60_000,
  reason: 'Verifies all remaining non-project data-platform UI contributions mount cleanly from the real browser bundle and complete their core workflows.',
}, async () => {
  const browser = await launchTestBrowser()
  try {
    let consentAcknowledged = false
    const consentStatus = makeStatusProjection({
      consent: { enabled: true, bindingState: 'bound' },
    })
    const { page: noticePage, pageErrors: noticeErrors } = await openBoundaryPage(browser, {
      onDataPlatform(command) {
        if (command.action === 'status') return consentStatus
        if (command.action === 'consent.acknowledgeNotice') {
          consentAcknowledged = true
          return { consent: { enabled: true, noticeAcknowledgedAt: '2026-11-20T10:00:00.000Z', bindingState: 'bound' } }
        }
        throw Object.assign(new Error(`Unexpected consent-notice command ${String(command.action)}`), { status: 400 })
      },
    })
    await noticePage.evaluate(() => {
      const host = globalThis as unknown as {
        __dpUi: { mount(container: HTMLElement, context: Record<string, unknown>): () => void }
        __makeShellContext(id: string): { context: Record<string, unknown> }
      }
      const { context } = host.__makeShellContext('consent-notice')
      host.__dpUi.mount(document.querySelector('#root')!, context)
    })
    const noticeRegion = noticePage.getByRole('status', { name: '会话与数据上报已默认开启' })
    await assertLocatorVisible(noticeRegion)
    await assertLocatorTextContains(noticeRegion, `上报目标：${BUSINESS_URL}`)
    await noticePage.getByRole('button', { name: '我知道了', exact: true }).click()
    await assertLocatorCount(noticeRegion, 0)
    checkpoint.equal(consentAcknowledged, true)
    checkpoint.deepEqual(noticeErrors, [])

    let inventoryRefreshes = 0
    const localSessionsResult: LocalSessionsResult = {
      sessionsRoot: '/home/alice/.chrys/sessions',
      rootSource: 'configured',
      probed: ['/home/alice/.chrys/sessions'],
      sessions: [{
        sessionId: LOCAL_SESSION_UUID,
        directory: '11111111',
        startedAt: '2026-11-20T06:00:00.000Z',
        startedAtSource: 'meta',
        updatedAt: '2026-11-20T08:00:00.000Z',
        updatedAtSource: 'meta',
        fileModifiedAt: '2026-11-20T08:00:00.000Z',
        turns: 3,
        messages: 8,
        totalTokens: 3200,
        sizeBytes: 2048,
        contentHash: 'a'.repeat(64),
        excerpt: '同步管理列表验证会话',
        excerptSource: 'title',
        sync: 'out-of-sync',
        textSync: 'in-sync',
      }],
      failures: [],
      complete: true,
      progress: { delivered: 1, total: 1 },
      scannedAt: '2026-11-20T09:00:00.000Z',
      verification: { state: 'ready' },
    }
    const attributionList: AttributionListResult = {
      items: [{
        repositoryKey: 'github.com/acme/repo',
        number: 42,
        verdict: 'caused',
        attributedAddedLines: 18,
        totalAddedLines: 20,
        bySource: { commit: 18, local_session: 0 },
        sourceOfTruth: 'commit',
        lineCompleteness: 'complete',
        coverageState: 'complete',
        reasons: [],
        title: '实现外边界契约守护',
        webUrl: 'https://github.com/acme/repo/pull/42',
        headRef: 'feat/boundary',
        baseRef: 'main',
        headSha: '0123456789abcdef0123456789abcdef01234567',
        updatedAt: '2026-11-20T09:00:00.000Z',
        sessionCount: 1,
        attributedFiles: 1,
        totalFiles: 1,
        excludedFiles: 0,
        hasCommitClaim: true,
      }],
      repositoryAuthority: ['github.com/acme/repo'],
    }
    const attributionDetail: AttributionDetailResult = {
      pullRequest: {
        repositoryKey: 'github.com/acme/repo',
        number: 42,
        title: '实现外边界契约守护',
        state: 'open',
        webUrl: 'https://github.com/acme/repo/pull/42',
        headRef: 'feat/boundary',
        baseRef: 'main',
        headSha: '0123456789abcdef0123456789abcdef01234567',
        updatedAt: '2026-11-20T09:00:00.000Z',
        diffState: 'ready',
      },
      run: {
        verdict: 'caused',
        attributedAddedLines: 18,
        totalAddedLines: 20,
        bySource: { commit: 18, local_session: 0 },
        sourceOfTruth: 'commit',
        lineCompleteness: 'complete',
        coverageState: 'complete',
        actorState: 'matched',
        reasons: [],
      },
      files: [{
        path: 'src/index.ts',
        changeKind: 'modify',
        additions: 20,
        deletions: 2,
        attributedLines: 18,
        binary: false,
        addedRanges: [[1, 20]],
      }],
      sessions: {
        mine: [{
          sessionId: LOCAL_SESSION_UUID,
          title: '同步管理列表验证会话',
          source: 'commit',
          lines: 18,
          files: 1,
        }],
        others: { declarations: 0, lines: 0 },
      },
      similarityPolicy: { state: 'calibrated', algorithmVersion: 1 },
      precondition: { hasCommitClaim: true, verdict: 'caused', coverageState: 'complete', eligible: false },
      candidateLocalIdentities: [],
    }
    const syncHandlers: RouteHandlers = {
      onDataPlatform(command) {
        if (command.action === 'status') return makeStatusProjection()
        if (command.action === 'local.sources') return []
        if (command.action === 'local.sessions') return localSessionsResult
        if (command.action === 'tasks.list') {
          return {
            items: [],
            limit: 0,
            status: {
              running: 0,
              queued: 0,
              waiting: 0,
              blocked: 0,
              failed: 0,
              categories: {
                session: { running: 0, queued: 0, waiting: 0, blocked: 0, failed: 0 },
                workspace: { running: 0, queued: 0, waiting: 0, blocked: 0, failed: 0 },
                other: { running: 0, queued: 0, waiting: 0, blocked: 0, failed: 0 },
              },
            },
          }
        }
        if (command.action === 'local.inventory.sync') {
          inventoryRefreshes += 1
          return { sources: 1, sessions: 1, queued: 0, failures: [], verification: { state: 'ready' } }
        }
        throw Object.assign(new Error(`Unexpected sync/page command ${String(command.action)}`), { status: 400 })
      },
      onCodeAttribution(command) {
        if (command.action === 'status') return makeCodeAttributionStatusProjection()
        if (command.action === 'attribution.list') return attributionList
        if (command.action === 'attribution.get') return attributionDetail
        throw Object.assign(new Error(`Unexpected code-attribution command ${String(command.action)}`), { status: 400 })
      },
    }

    const { page: syncPage, pageErrors: syncErrors } = await openBoundaryPage(browser, syncHandlers, '#agent-sessions?tab=sync')
    await syncPage.evaluate(() => {
      const host = globalThis as unknown as {
        __dpUi: { mount(container: HTMLElement, context: Record<string, unknown>): () => void }
        __makeShellContext(id: string): { context: Record<string, unknown> }
      }
      const { context } = host.__makeShellContext('session-sync')
      host.__dpUi.mount(document.querySelector('#root')!, context)
    })
    await assertLocatorVisible(syncPage.getByText('同步管理列表验证会话', { exact: true }))
    await assertLocatorCount(syncPage.locator('.ui-panel-head').getByRole('link', { name: '采集设置', exact: true }), 0)
    await syncPage.getByRole('button', { name: '刷新列表', exact: true }).click()
    await assertLocatorTextContains(syncPage.locator('[data-legacy-status]'), '已刷新本地缓存：1 个会话')
    checkpoint.equal(inventoryRefreshes, 1)
    checkpoint.deepEqual(syncErrors, [])

    const { page: hiddenPage, pageErrors: hiddenErrors } = await openBoundaryPage(browser, syncHandlers, '#extension/data-platform/data-platform-page')
    await hiddenPage.evaluate(() => {
      const host = globalThis as unknown as {
        __dpUi: { mount(container: HTMLElement, context: Record<string, unknown>): () => void }
        __makeShellContext(id: string): { context: Record<string, unknown> }
      }
      const { context } = host.__makeShellContext('data-platform-page')
      host.__dpUi.mount(document.querySelector('#root')!, context)
    })
    await assertLocatorVisible(hiddenPage.getByText('同步管理列表验证会话', { exact: true }))
    await assertLocatorVisible(hiddenPage.locator('.ui-panel-head').getByRole('link', { name: '采集设置', exact: true }))
    await assertLocatorCount(hiddenPage.getByRole('button', { name: '代码归因', exact: true }), 0)
    checkpoint.deepEqual(hiddenErrors, [])

    const { page: attrPage, pageErrors: attrErrors } = await openBoundaryPage(browser, syncHandlers, '#extension/code-attribution/code-attribution-page')
    await attrPage.evaluate(() => {
      const host = globalThis as unknown as {
        __caUi: { mount(container: HTMLElement, context: Record<string, unknown>): () => void }
        __makeShellContext(id: string): { context: Record<string, unknown> }
      }
      const { context } = host.__makeShellContext('code-attribution-page')
      host.__caUi.mount(document.querySelector('#root')!, context)
    })
    await assertLocatorVisible(attrPage.getByText('github.com/acme/repo !42 实现外边界契约守护', { exact: true }))
    await assertLocatorText(attrPage.locator('#code-attribution-workspace .ui-verdict-caused'), '归因成立')
    await attrPage.locator('#code-attribution-workspace').getByRole('button', { name: '查看详情', exact: true }).click()
    await assertLocatorTextContains(attrPage.locator('#code-attribution-workspace'), 'src/index.ts')
    checkpoint.deepEqual(attrErrors, [])

    let caMode: 'teams' | 'git-ai' = 'teams'
    const gitAiInspection: GitAiInspection = {
      state: 'missing',
      detail: '未找到 git-ai 可执行文件',
      install: { profile: 'external', available: true, scriptUrl: 'https://usegitai.com/install.sh' },
      hooks: { state: 'unconfigured', detail: '未探测到 iCode 登记目标', entries: [] },
    }
    const { page: caSettingsPage, pageErrors: caSettingsErrors } = await openBoundaryPage(browser, {
      onCodeAttribution(command) {
        if (command.action === 'status') {
          return makeCodeAttributionStatusProjection({ attributionMode: caMode })
        }
        if (command.action === 'config.set') {
          if (command.attributionMode === 'teams' || command.attributionMode === 'git-ai') {
            caMode = command.attributionMode
          }
          return { config: { attributionMode: caMode } }
        }
        if (command.action === 'gitAi.inspect') return gitAiInspection
        throw Object.assign(new Error(`Unexpected code-attribution settings command ${String(command.action)}`), { status: 400 })
      },
    }, '#extension/code-attribution/code-attribution-settings')
    await caSettingsPage.evaluate(() => {
      const host = globalThis as unknown as {
        __caUi: { mount(container: HTMLElement, context: Record<string, unknown>): () => void }
        __makeShellContext(id: string): { context: Record<string, unknown> }
      }
      const { context } = host.__makeShellContext('code-attribution-settings')
      host.__caUi.mount(document.querySelector('#root')!, context)
    })
    const teamsRadio = caSettingsPage.getByRole('radio', { name: 'iCode Teams 原生归因' })
    const gitAiRadio = caSettingsPage.getByRole('radio', { name: '本机 Git AI' })
    await assertLocatorVisible(teamsRadio)
    await assertLocatorChecked(teamsRadio, true)
    await assertLocatorVisible(caSettingsPage.getByRole('switch', { name: 'Git notes 回写' }))
    await gitAiRadio.click()
    await assertLocatorChecked(gitAiRadio, true)
    await assertLocatorVisible(caSettingsPage.getByRole('button', { name: '重新检测 Git AI', exact: true }))
    checkpoint.equal(caMode, 'git-ai')
    checkpoint.deepEqual(caSettingsErrors, [])

    let consentEnabled = true
    const hookInspection: HookInspection = {
      state: 'healthy',
      icodeBound: true,
      entries: [],
      repositories: [],
    }
    const { page: settingsPage, pageErrors: settingsErrors } = await openBoundaryPage(browser, {
      onDataPlatform(command) {
        if (command.action === 'status') {
          return makeStatusProjection({
            consent: { enabled: consentEnabled, decidedAt: '2026-11-01T00:00:00.000Z', noticeAcknowledgedAt: '2026-11-01T00:00:00.000Z', bindingState: 'bound' },
          })
        }
        if (command.action === 'hooks.inspect') return hookInspection
        if (command.action === 'collection.detect') {
          return { sessionsRoot: '/home/alice/.chrys/sessions', rootSource: 'configured', notes: [], probed: ['/home/alice/.chrys/sessions'] }
        }
        if (command.action === 'local.sources') return []
        if (command.action === 'consent.set') {
          consentEnabled = Boolean(command.enabled)
          return {
            consent: { enabled: consentEnabled, decidedAt: '2026-11-20T10:00:00.000Z', bindingState: 'bound' },
            hooks: { outcome: consentEnabled ? 'registered' : 'removed', status: { icode: { state: consentEnabled ? 'installed' : 'disabled' } } },
          }
        }
        throw Object.assign(new Error(`Unexpected settings command ${String(command.action)}`), { status: 400 })
      },
    })
    await settingsPage.evaluate(() => {
      const host = globalThis as unknown as {
        __dpUi: { mount(container: HTMLElement, context: Record<string, unknown>): () => void }
        __makeShellContext(id: string): { context: Record<string, unknown> }
      }
      const { context } = host.__makeShellContext('data-platform-settings')
      host.__dpUi.mount(document.querySelector('#root')!, context)
    })
    const consentSwitch = settingsPage.getByRole('switch', { name: '采集授权' })
    await assertLocatorVisible(consentSwitch)
    await assertLocatorAttribute(consentSwitch, 'aria-checked', 'true')
    const folds = settingsPage.locator('details.dp-settings-fold')
    await assertLocatorCount(folds, 2)
    const openStates = await folds.evaluateAll(nodes => nodes.map(node => (node as HTMLDetailsElement).open))
    checkpoint.deepEqual(openStates, [false, false])
    await consentSwitch.click()
    await assertLocatorAttribute(consentSwitch, 'aria-checked', 'false')
    await assertLocatorText(consentSwitch, '开启授权')
    checkpoint.equal(consentEnabled, false)
    checkpoint.deepEqual(settingsErrors, [])
  } finally {
    await browser.close()
  }
})

caseTest('real dataPlatformClient dispatches CLI envelopes across collection, sync, queue, report, and hook commands while rejecting split project-session and attribution commands', {
  category: 'unit',
  reason: 'Exercises the real data-platform client public entrypoint exclusively through outer CLI envelopes across core/sync/queue/report and config/hooks commands and verifies split project-session and attribution commands are rejected.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'dp-boundary-cli-'))
  const dataDir = join(root, 'data')
  const sessionsRoot = join(root, 'sessions')
  await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(sessionsRoot, { recursive: true })])

  const observed = observedTestContext('dp-boundary-cli')
  const globalRef = globalThis as { BUNDLE_VERSION?: string }
  const previousBundleVersion = globalRef.BUNDLE_VERSION
  globalRef.BUNDLE_VERSION = BUNDLE_VERSION_TEST
  test.after(async () => {
    if (previousBundleVersion === undefined) delete globalRef.BUNDLE_VERSION
    else globalRef.BUNDLE_VERSION = previousBundleVersion
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })

  const { default: dataPlatformClient } = await import('../../../domain/data-platform/src/client/index.js')
  await dataPlatformClient(observed.context as unknown as Parameters<typeof dataPlatformClient>[0], {
    dataDir,
    businessUrl: BUSINESS_URL,
    lifecycle: 'installation-validation',
  })

  const service = observed.context.get('data-platform') as DataPlatformService
  checkpoint.ok(service)

  const peerCalls: Array<{ pluginId: string; input: Record<string, unknown> }> = []
  let hookRegisterCalls = 0
  const fakeCallPlugin = async (pluginId: string, rawInput: unknown): Promise<unknown> => {
    const input = rawInput as Record<string, unknown>
    peerCalls.push({ pluginId, input })
    if (pluginId === 'account-access') {
      if (input.action === 'status') return { account: { userId: 'alice', username: 'alice' } }
      if (input.action === 'request-identity') return TEST_IDENTITY
      if (input.action === 'invoke' || input.action === 'invoke-bound') {
        const inner = input.input as Record<string, unknown>
        switch (inner.action) {
          case 'sessions.list':
            return { items: [{ sessionId: LOCAL_SESSION_UUID, turns: 2, messages: 4, totalTokens: 800, capturedAt: '2026-11-20T09:00:00.000Z', capture: 'ok' }] }
          case 'stats.capabilities':
            return { items: [{ bucket: '2026-11-20', sessions: 1, turns: 2, events: 4, gaps: 0, unparsed: 0 }] }
          case 'sessions.verify':
            return { items: [] }
          default:
            throw Object.assign(new Error(`Unexpected server action ${String(inner.action)}`), { status: 400 })
        }
      }
    }
    if (pluginId === 'hook-management') {
      if (input.action === 'hooks.register' || input.action === 'hooks.commit-deliveries' || input.action === 'hooks.remove') hookRegisterCalls += 1
      if (input.action === 'hooks.list' || input.action === 'hooks.check') return { hooks: [], entries: [] }
      if (input.action === 'hooks.bindings') return { bindings: [] }
      if (input.action === 'hook.targets.list' || input.action === 'hook.targets.probe') return { targets: [] }
      return { ok: true, hooks: [], targets: [] }
    }
    throw Object.assign(new Error(`Unexpected peer call ${pluginId}:${String(input.action)}`), { status: 400 })
  }

  type CliEnvelopeResult = { status: 'ok'; value: Record<string, unknown> } | { status: 'rejected' | 'unknown'; error: { code: string; message: string } }

  const statusRes = await service.call({ action: 'status', values: {} }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(statusRes.status, 'ok')
  if (statusRes.status === 'ok') {
    checkpoint.equal(statusRes.value.componentId, 'data-platform')
    checkpoint.equal(statusRes.value.auth, 'ready')
  }

  const diagRes = await service.call({ action: 'diagnostics', values: {} }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(diagRes.status, 'ok')
  if (diagRes.status === 'ok') {
    checkpoint.equal(diagRes.value.dataDir, dataDir)
    checkpoint.ok(Array.isArray(diagRes.value.dependencies))
  }

  const localRes = await service.call({ action: 'local.sessions', values: { limit: 10 } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(localRes.status, 'ok')
  if (localRes.status === 'ok') checkpoint.ok(Array.isArray(localRes.value.sessions))

  const queueRes = await service.call({ action: 'queue.list', values: { limit: 20 } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(queueRes.status, 'ok')
  if (queueRes.status === 'ok') checkpoint.ok(Array.isArray(queueRes.value.items))

  const tasksRes = await service.call({ action: 'tasks.list', values: { limit: 20 } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(tasksRes.status, 'ok')
  if (tasksRes.status === 'ok') checkpoint.ok(Array.isArray(tasksRes.value.items))

  const sharedQueueRes = await service.call({ action: 'shared-session.queue.status', values: {} }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(sharedQueueRes.status, 'ok')
  if (sharedQueueRes.status === 'ok') checkpoint.ok(Array.isArray(sharedQueueRes.value.jobs))

  const reportSessionsRes = await service.call({ action: 'report.query', values: { kind: 'sessions', limit: 10 } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(reportSessionsRes.status, 'ok')
  if (reportSessionsRes.status === 'ok') checkpoint.equal((reportSessionsRes.value.items as unknown[]).length, 1)

  const reportStatsRes = await service.call({ action: 'report.query', values: { kind: 'stats', from: '2026-11-01', to: '2026-11-30' } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(reportStatsRes.status, 'ok')
  if (reportStatsRes.status === 'ok') checkpoint.equal((reportStatsRes.value.items as unknown[]).length, 1)

  const consentRes = await service.call({ action: 'consent.set', values: { enabled: true, 'operation-id': 'op-consent-1' } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(consentRes.status, 'ok')
  if (consentRes.status === 'ok') checkpoint.equal((consentRes.value.consent as { enabled: boolean }).enabled, true)

  const callsAfterConsent = peerCalls.length
  const hooksAfterConsent = hookRegisterCalls
  const consentReplay = await service.call({ action: 'consent.set', values: { enabled: true, 'operation-id': 'op-consent-1' } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.deepEqual(consentReplay, consentRes)
  checkpoint.equal(peerCalls.length, callsAfterConsent)
  checkpoint.equal(hookRegisterCalls, hooksAfterConsent)

  const consentConflict = await service.call({ action: 'consent.set', values: { enabled: false, 'operation-id': 'op-consent-1' } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(consentConflict.status, 'rejected')
  checkpoint.equal(consentConflict.error.code, 'revision-conflict')

  const crossActionConflict = await service.call({
    action: 'collection.configure',
    values: { 'sessions-root': sessionsRoot, 'operation-id': 'op-consent-1' },
  }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(crossActionConflict.status, 'rejected')
  checkpoint.equal(crossActionConflict.error.code, 'revision-conflict')

  const configRes = await service.call({
    action: 'collection.configure',
    values: { 'sessions-root': sessionsRoot, 'operation-id': 'op-cfg-1' },
  }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(configRes.status, 'ok')
  if (configRes.status === 'ok') {
    const collection = configRes.value.collection as { sessionsRoot?: string }
    checkpoint.equal(collection.sessionsRoot, sessionsRoot)
  }

  const hooksRes = await service.call({ action: 'hooks.inspect', values: {} }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(hooksRes.status, 'ok')
  if (hooksRes.status === 'ok') checkpoint.ok(Array.isArray(hooksRes.value.entries))

  await checkpoint.rejects(
    () => service.call({ action: 'project-session.list', values: { project: 'proj-1', limit: 10 } }, fakeCallPlugin),
    /unknown action project-session\.list/,
  )
  await checkpoint.rejects(
    () => service.call({ action: 'project-session.get', values: { project: 'proj-1', 'session-id': 'ps-boundary-1' } }, fakeCallPlugin),
    /unknown action project-session\.get/,
  )
  await checkpoint.rejects(
    () => service.call({ action: 'attribution.list', values: { limit: 10 } }, fakeCallPlugin),
    /unknown action attribution\.list/,
  )
  await checkpoint.rejects(
    () => service.call({ action: 'attribution.locate', values: { url: 'https://github.com/acme/repo/pull/42' } }, fakeCallPlugin),
    /unknown action attribution\.locate/,
  )

  const peerCallsBeforeInvalid = peerCalls.length
  for (const invalidEnvelope of [
    { action: 'status', values: { bogus: true } },
    { action: 'consent.set', values: { enabled: true } },
    { action: 'consent.set', values: { enabled: true, 'operation-id': 'bad id with space' } },
    { action: 'local.sessions', values: { 'after-updated-ms': 100 } },
    { action: 'report.query', values: { kind: 'sessions', from: '2026-11-01' } },
  ]) {
    const rejected = await service.call(invalidEnvelope, fakeCallPlugin) as CliEnvelopeResult
    checkpoint.equal(rejected.status, 'rejected')
    checkpoint.equal(rejected.error.code, 'invalid-input')
  }
  checkpoint.equal(peerCalls.length, peerCallsBeforeInvalid)

  await checkpoint.rejects(
    () => service.call({ action: 'unknown.cli.action', values: {} }, fakeCallPlugin),
    /unknown action unknown\.cli\.action/,
  )
})

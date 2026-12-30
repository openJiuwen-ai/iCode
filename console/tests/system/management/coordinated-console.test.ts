// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, caseTest, checkpoint as assert, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { contrastRatio, measuredContrast } from '../../support/contrast.js'
import { observeBrowserReads, launchTestBrowser, assertLocatorCount, assertLocatorInnerText, assertLocatorText, openAntdSelectDropdown } from '../../../../engineering/testing/browser.js'
import { buildControlBrowserAssets } from '../../../../engineering/release/build/browser.js'
import { createTeamsServer } from '../../../src/server.js'
import { createControlAssets } from '../../../src/ui-assets.js'

const { manifest, files } = await buildControlBrowserAssets()
const controlAssets = createControlAssets(manifest, files)

flowTest('browser authorizes the frozen server task created from the preview contract and withdraws its pending task', { category: 'business', timeout: 60000 }, async flow => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { readControlSnapshot } = await import('../../support/control-snapshot.js')
  const { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const { createArtifactArchive } = await import('../../../../engineering/tests/support/release/artifact-archive.js')
  const { traceHeaders } = await import('../../../../observability/telemetry/src/telemetry.js')
  const { sha256 } = await import('../../../../engineering/release/src/releases.js')
  const root = await mkdtemp(join(tmpdir(), 'console-frozen-browser-')), releases = join(root, 'releases')
  const archive = await createArtifactArchive(join(root, 'archive'))
  const records: import('../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined, browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    const installed: import('../../../../framework/shared/component-contracts/component-state.js').ComponentState[] = []
    for (const componentId of ['client-core', 'client-ui']) for (const version of ['1.0.0', '2.0.0']) {
      const bytes = Buffer.from(JSON.stringify({ componentId, version })), digest = sha256(bytes), directory = join(releases, componentId, version)
      await mkdir(directory, { recursive: true }); await writeFile(join(directory, 'artifact.json'), bytes)
      await writeFile(join(directory, 'manifest.json'), JSON.stringify({ componentId, version, hostApi: 'component-v1', artifact: 'artifact.json', sha256: digest, publisher: 'fixture',
        dependencies: componentId === 'client-ui' && version === '1.0.0' ? [{ componentId: 'client-core', range: '>=1.0.0 <2.0.0-0' }] : [] }))
      if (version === '1.0.0') installed.push({ id: componentId, type: 'platform', version, health: 'healthy', installation: { version, digest, artifactSha256: digest, enabled: true } })
    }
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), releaseDir: releases, baselineComponents: [], recordTelemetry: record => records.push(record), controlAssets, ...archive.options })
    const post = async (path: string, body: unknown, credential = '') => {
      const response = await fetch(control!.url+path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer '+credential }, body: JSON.stringify(body) })
      if (!response.ok) throw Error(await response.text()); return response.json()
    }
    const session = await post('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' })
    const node = await post('/api/nodes/register', { hostname: 'Browser device', platform: process.platform }, session.accessToken)
    installed.push({ id: 'local-plugin', type: 'feature', version: '0.0.0-dev.1', health: 'healthy', dependencies: [], installation: { version: '0.0.0-dev.1', digest: 'b'.repeat(64), artifactSha256: 'b'.repeat(64), enabled: true } })
    await post('/api/node/heartbeat', { nodeId: node.nodeId, hostname: 'Browser device', platform: process.platform, components: installed }, node.credential)
    browser = await launchTestBrowser()
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: 'light' }), errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(control.url)
    await page.locator('[name=username]').fill('owner'); await page.locator('[name=password]').fill('owner-password')
    await Promise.all([
      page.waitForResponse(response => response.url() === control!.url + '/api/otlp/v1/traces' && response.ok(), { timeout: 15_000 }),
      page.locator('#login-form button').click(),
    ])
    await page.locator('#control-clients-root').waitFor()
    await page.getByLabel('选择 Browser device').check()
    await page.waitForFunction(nodeId => new URL(location.href).searchParams.get('nodes') === nodeId, node.nodeId)
    let browserObservationRecords: Array<{ componentId: string; nodeId: string }> = []
    for (let attempt = 0; attempt < 20 && !browserObservationRecords.length; attempt++) {
      const response = await fetch(control!.url + '/api/telemetry/query?nodeId=control-ui', { headers: { authorization: `Bearer ${session.accessToken}` } })
      if (response.ok) browserObservationRecords = (await response.json() as { records: Array<{ componentId: string; nodeId: string }> }).records
      if (!browserObservationRecords.length) await new Promise(resolve => setTimeout(resolve, 250))
    }
    await flow.precondition('browser telemetry, navigation and responsive theme are ready before deployment', async (assert: Assertions) => {
      assert.ok(browserObservationRecords.some(record => record.componentId === 'control-ui' && record.nodeId === 'control-ui'),
        'browser requests must export a queryable control-ui trace')
      await page.locator('#instance-status').filter({ hasText: '环境：DEV · test' }).waitFor()
      assert.equal(await page.locator('[data-page=clients]').getAttribute('aria-current'), 'page')
      await page.locator('#theme-toggle').click()
      assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark')
      assert.equal(await page.locator('#theme-toggle').getAttribute('aria-pressed'), 'true')
      await page.setViewportSize({ width: 390, height: 844 })
      assert.equal(await page.locator('#instance-status').isVisible(), true, 'environment identity remains visible on a narrow screen')
      const identityBounds = await page.locator('#instance-status').boundingBox()
      assert.ok(identityBounds && identityBounds.x >= 0 && identityBounds.x + identityBounds.width <= 390, 'environment identity fits in the viewport')
    })
    await page.setViewportSize({ width: 1440, height: 1000 })
    await flow.precondition('sidebar keyboard navigation is ready', async (assert: Assertions) => {
      await page.locator('#user-menu-button').focus()
      await page.keyboard.press('Tab')
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-page')), 'clients', 'Tab enters the sidebar')
      const menuFocus = await page.evaluate(() => {
        const style = getComputedStyle(document.activeElement!)
        return { outline: style.outlineStyle, width: Number.parseFloat(style.outlineWidth), color: style.outlineColor }
      })
      assert.equal(menuFocus.outline, 'solid', 'keyboard focus on the sidebar is visible')
      assert.ok(menuFocus.width >= 2, 'keyboard focus on the sidebar is at least 2px')
      const primaryColor = await page.evaluate(() => {
        const probe = document.createElement('span')
        probe.style.color = 'var(--ui-color-primary)'
        document.body.append(probe)
        const color = getComputedStyle(probe).color
        probe.remove()
        return color
      })
      assert.equal(menuFocus.color, primaryColor, 'sidebar focus ring uses the primary token')
      const sidebarBackground = await page.evaluate(() => getComputedStyle(document.querySelector('.sidebar')!).backgroundColor)
      assert.ok(contrastRatio(menuFocus.color, sidebarBackground) >= 3, 'sidebar focus ring meets 3:1')
      await page.keyboard.press('ArrowDown')
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-page')), 'server', 'ArrowDown moves focus in the sidebar')
      await page.keyboard.press('ArrowUp')
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-page')), 'clients', 'ArrowUp moves focus in the sidebar')
      await page.keyboard.press('End')
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-page')), 'versions', 'End moves to the last sidebar entry')
      await page.keyboard.press('Home')
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-page')), 'clients', 'Home moves to the first sidebar entry')
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Enter')
      await page.locator('#control-server-root').waitFor()
      assert.equal(await page.locator('[data-page=server]').getAttribute('aria-current'), 'page')
      assert.equal(await page.locator('[data-page=clients]').getAttribute('aria-current'), null)
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-page')), 'server', 'activation keeps focus on the sidebar entry')
      await page.keyboard.press('Enter')
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-page')), 'server', 're-activating the same view keeps focus on the sidebar entry')
      await page.keyboard.press('Escape')
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'H1', 'Escape moves focus from the sidebar to the page heading')
      assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('#page-server'))), true)
      const headingFocus = await page.evaluate(() => {
        const style = getComputedStyle(document.activeElement!)
        return { outline: style.outlineStyle, width: Number.parseFloat(style.outlineWidth), color: style.outlineColor }
      })
      assert.equal(headingFocus.outline, 'solid', 'the page heading focus ring is visible')
      assert.ok(headingFocus.width >= 2, 'the page heading focus ring is at least 2px')
      assert.equal(headingFocus.color, primaryColor, 'the page heading focus ring uses the primary token')
      const bodyBackground = await page.evaluate(() => getComputedStyle(document.body).backgroundColor)
      assert.ok(contrastRatio(headingFocus.color, bodyBackground) >= 3, 'the page heading focus ring meets 3:1')
      await page.evaluate(() => (window as unknown as { showPage(page: string): void }).showPage('clients'))
      await page.locator('#control-clients-root').waitFor()
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'H1', 'a page-driven view change focuses the new heading')
      assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('#page-clients'))), true)
      assert.equal(await page.locator('[data-page=clients]').getAttribute('aria-current'), 'page')
      await page.locator('[data-page=server]').focus()
      await page.keyboard.press(' ')
      await page.locator('#control-server-root').waitFor()
      assert.equal(await page.locator('[data-page=server]').getAttribute('aria-current'), 'page')
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-page')), 'server', 'Space activates the sidebar entry')
      await page.locator('[data-page=clients]').focus()
      await page.keyboard.press('Enter')
      await page.locator('#control-clients-root').waitFor()
      assert.equal(await page.locator('[data-page=clients]').getAttribute('aria-current'), 'page')
    })
    const headers: Record<string, string> = {}; traceHeaders(headers)
    const start = async (path: string, body: unknown) => {
      const response = await fetch(control!.url + path, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}`, ...headers }, body: JSON.stringify(body),
      })
      if (!response.ok) throw Error(await response.text())
      return response.json() as Promise<{ id: string }>
    }
    const preview = await start('/api/deployments/preview', { allLatest: true, scope: 'all', targets: [], nodeIds: [node.nodeId] })
    const committed = () => records.find(record => record.kind === 'event' && record.name === 'control.deployment.started'
      && record.attributes?.planId === preview.id)
    const rollout = flow.operation({ name: 'control.http.request', componentId: 'teams-server', terminal: 'ok',
      operationId: () => committed()?.operationId,
      read: () => { const traceId = committed()?.traceId; return traceId ? records.filter(record => record.traceId === traceId) : records },
      checkpoints: { committed: { event: 'control.deployment.started' } },
    })
    await rollout.checkpoint('committed', async (assert: Assertions) => {
      const before = await readControlSnapshot(join(root, 'control.json'), assert)
      assert.equal(before.deployments.length, 0, 'creating a preview has no deployment effects')
      const planId = preview.id
      await start(`/api/deployments/${planId}/start`, { policy: 'manual' })
      await control!.flushTrace()
      const after = await readControlSnapshot(join(root, 'control.json'), assert)
      assert.equal(after.deployments[0].plan.id, planId)
      assert.equal(after.deploymentPreviews.at(-1).isolated[0].componentId, 'local-plugin')
      assert.equal(after.deployments[0].switchPolicy, 'manual')
      assert.equal(after.deployments[0].switchAuthorizedAt, undefined)
      assert.equal(after.deployments[0].hosts.find((host: { nodeId: string }) => host.nodeId === node.nodeId).phase, 'preparing')
      await page.locator('[data-page=server]').click()
      const serverRoot = page.locator('#control-server-root')
      const serverTablist = serverRoot.getByRole('tablist')
      await page.waitForFunction(() => document.querySelectorAll('#control-server-root [role=tab][aria-controls]').length === 5, undefined, { timeout: 5000 })
      const serverTabItems = await serverTablist.getByRole('tab').all()
      assert.equal(serverTabItems.length, 5, 'the server page exposes five tabs')
      for (const item of serverTabItems) {
        const label = (await item.textContent())?.trim()
        const panelId = await item.getAttribute('aria-controls')
        assert.ok(panelId && await page.locator(`#${panelId}[role=tabpanel]`).count() === 1, `every server tab owns an existing tab panel: ${label}`)
        assert.equal(await page.locator(`#${panelId}`).getAttribute('aria-labelledby'), await item.getAttribute('id'), `every server panel is labelled by its tab: ${label}`)
        assert.equal(await page.locator(`#${panelId}`).isVisible(), await item.getAttribute('aria-selected') === 'true', `every server panel visibility follows its tab: ${label}`)
      }
      await serverRoot.getByRole('tab', { name: '部署任务' }).click()
      const deploymentTab = serverTablist.getByRole('tab', { name: '部署任务' })
      assert.equal(await deploymentTab.getAttribute('aria-selected'), 'true', 'the active server tab is marked selected')
      const deploymentPanel = await deploymentTab.getAttribute('aria-controls')
      assert.ok(deploymentPanel && await page.locator(`#${deploymentPanel}[role=tabpanel]`).count() === 1, 'the deployment tab owns an existing tab panel')
      assert.equal(await page.locator(`#${deploymentPanel}`).getAttribute('aria-labelledby'), await deploymentTab.getAttribute('id'), 'the deployment panel is labelled by its tab')
      await deploymentTab.focus()
      await page.keyboard.press('ArrowRight')
      await page.waitForFunction(() => document.activeElement?.id.endsWith('-tab-traces'), undefined, { timeout: 5000 })
      assert.equal(await deploymentTab.getAttribute('aria-selected'), 'true', 'arrow keys move focus without activating the tab')
      await page.keyboard.press('Enter')
      await page.waitForFunction(() => document.querySelector('#control-server-root [role="tab"][aria-selected="true"]')?.textContent?.includes('Trace'), undefined, { timeout: 5000 })
      const tracePanelId = await serverTablist.getByRole('tab', { name: 'Trace' }).getAttribute('aria-controls')
      assert.ok(tracePanelId, 'the activated Trace tab keeps its panel identity')
      await page.locator(`#${tracePanelId}`).getByRole('radiogroup', { name: '时间范围' }).waitFor()
      await page.keyboard.press('ArrowLeft')
      await page.waitForFunction(() => document.activeElement?.id.endsWith('-tab-deployment'), undefined, { timeout: 5000 })
      await page.keyboard.press('Enter')
      await page.waitForFunction(() => document.querySelector('#control-server-root [role="tab"][aria-selected="true"]')?.textContent?.includes('部署任务'), undefined, { timeout: 5000 })
      const currentCard = page.locator('.ant-card').filter({ hasText: '当前部署与最近结果' })
      await currentCard.getByRole('button', { name: '查看详情' }).first().waitFor()
      await currentCard.getByRole('button', { name: '查看详情' }).first().click()
      const detailModal = page.locator('.ant-modal').last()
      await detailModal.waitFor()
      await detailModal.getByText('兼容性告警与隔离项').waitFor()
      await assertLocatorInnerText(detailModal, /local-plugin|未发布版本|安装核验限制/)
      await detailModal.getByRole('button', { name: /查看设备/ }).first().click()
      await detailModal.getByRole('button', { name: '返回设备列表' }).waitFor()
      await detailModal.getByText('需要确认').waitFor()
      await assertLocatorInnerText(detailModal, /准备中/)
      await assertLocatorInnerText(detailModal, /兼容性告警 1 条/)
      await assertLocatorInnerText(detailModal, /local-plugin/)
      await detailModal.getByRole('button', { name: /关\s*闭/ }).click()
      await currentCard.getByRole('button', { name: '确认切换' }).waitFor()
      const switchResponse = page.waitForResponse(response => response.url().endsWith('/api/deployments/'+planId+'/switch') && response.request().method() === 'POST')
      await currentCard.getByRole('button', { name: '确认切换' }).click()
      await page.locator('.ant-modal-confirm').getByRole('button', { name: '确认切换' }).click()
      assert.equal((await switchResponse).status(), 200)
      const switched = await readControlSnapshot(join(root, 'control.json'), assert)
      assert.ok(switched.deployments[0].switchAuthorizedAt, 'manual authorization persists before unfinished client preparation')
      assert.equal(await page.locator('#operation-kind option[value="rollback-component"]').count(), 0)
      assert.equal(await page.locator('#operation-component').count(), 0)
      assert.deepEqual(errors, [])
      await page.screenshot({ path: join(root, 'console-frozen-progress.png'), fullPage: true })
      const withdrawalResponse = page.waitForResponse(response => response.url().endsWith('/api/deployments/'+planId+'/withdraw') && response.request().method() === 'POST')
      await currentCard.getByRole('button', { name: '撤回任务' }).click()
      await page.locator('.ant-modal-confirm').getByRole('button', { name: /撤\s*回/ }).click()
      assert.equal((await withdrawalResponse).status(), 200)
      await currentCard.getByText('已撤回', { exact: true }).waitFor()
      const withdrawn = await readControlSnapshot(join(root, 'control.json'), assert)
      assert.ok(withdrawn.deployments[0].withdrawnAt)
      assert.equal(withdrawn.deployments[0].hosts.find((host: { nodeId: string }) => host.nodeId === node.nodeId).phase, 'revoked')
      assert.equal(await currentCard.getByRole('button', { name: '撤回任务' }).count(), 0)
      assert.deepEqual(errors, [])
      await page.locator('[data-page=business]').click()
      const business = page.locator('#control-business-root')
      await business.getByRole('tab', { name: '组件目录' }).waitFor()
      const catalogTab = business.getByRole('tab', { name: '组件目录' })
      assert.equal(await catalogTab.getAttribute('aria-selected'), 'true', 'the business tab marks its active panel')
      const catalogPanel = await catalogTab.getAttribute('aria-controls')
      assert.ok(catalogPanel && await page.locator(`#${catalogPanel}[role=tabpanel]`).count() === 1, 'the business tab owns an existing tab panel')
      assert.equal(await page.locator(`#${catalogPanel}`).getAttribute('aria-labelledby'), await catalogTab.getAttribute('id'), 'the business panel is labelled by its tab')
      await business.getByText('当前环境未开放撤回能力').waitFor()
      assert.equal(await business.getByText(/组件目录读取失败/).count(), 0)
      assert.equal(await page.locator('#withdraw-form').count(), 0, 'the legacy withdrawal form is not shipped')
      await business.getByRole('tab', { name: '发布记录' }).click()
      await business.getByText('发布记录合同未接入').waitFor()
      const commits = business.locator('#business-commits')
      const committedReads: string[] = []
      await page.route('**/api/agent/operations**', route => {
        const url = new URL(route.request().url())
        committedReads.push(url.search)
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
          componentId: url.searchParams.get('componentId'),
          commits: { total: 1, records: [{ id: 'receipt', operationId: 'operation-1', actorId: 'admin', action: 'delete', groupId: 'group-1', version: '1.0.0', committedAt: '2026-01-01T00:00:00.000Z' }] },
          evidence: { available: false, reason: 'storage-unavailable', records: [] },
          observationStorage: { startedAt: '2026-01-01T00:00:00.000Z', lastReceivedAt: null, lastSavedAt: null, restoreFailures: 1, saveFailures: 0, evidenceGap: true, queued: 0, dropped: 0, duplicates: 0, stored: 0 },
          observedAt: '2026-01-01T00:00:00.000Z',
        }) })
      })
      await business.getByRole('button', { name: '读取提交记录' }).click()
      await commits.getByText(/最近 1 条 \/ 共 1 条已提交操作/).waitFor()
      await commits.getByText(/观测存储不可用/).waitFor()
      assert.deepEqual(committedReads, ['?source=committed&componentId=team-groups-server'], 'the panel reads the committed source for the selected business')
      assert.equal(await commits.getByText(/提交记录读取失败/).count(), 0, 'a readable receipt must not degrade to the failure notice')
      await commits.getByText('删除群组').click()
      await commits.getByText(/执行过程证据不足/).waitFor()
      assert.equal(await commits.getByText('读取服务端已保存的业务结果，查看执行人、影响目标和相关证据。').count(), 0, 'the panel shows the read outcome instead of the idle hint')
      assert.deepEqual(await measuredContrast(page), [], 'business receipt tags and hints must keep readable contrast')
      let serverIsolationReads = 0
      await page.route('**/api/deployments/isolation', route => { serverIsolationReads++; return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'unrelated old client cannot be verified' }) }) })
      await page.locator('[data-page=server]').click()
      await serverRoot.getByRole('tab', { name: '组件' }).click()
      const serverCard = page.locator('.ant-card').filter({ hasText: '服务端组件' })
      await serverCard.locator('table').waitFor()
      assert.ok(serverIsolationReads >= 1, 'the React server page reports its installation isolation read')
      await page.getByText('隔离项读取失败').waitFor()
      assert.deepEqual(await measuredContrast(page), [], 'server status tags and hints must keep readable contrast')
      await assertLocatorInnerText(page.locator('#control-server-root'), /unrelated old client cannot be verified/)
      assert.doesNotMatch(await page.locator('#control-server-root').innerText(), /发布目录读取失败/)
      await serverRoot.getByRole('tab', { name: '部署任务' }).click()
      const historyCard = page.locator('.ant-card').filter({ hasText: '历史任务' })
      await historyCard.getByRole('button', { name: '查看详情' }).first().waitFor()
      const historySearch = page.getByPlaceholder('标题、组件或任务 ID')
      await historySearch.fill('client-core')
      const readHistory = await observeBrowserReads(page, { path: '/api/deployments/overview' })
      const filteredHistory = page.waitForResponse(response => response.url().includes('/api/deployments/overview?') && response.url().includes('q=client-core'))
      await historySearch.press('Enter')
      assert.equal((await filteredHistory).status(), 200)
      await readHistory()
      const ids = (await (await filteredHistory).json()).history.items.map((item: { id: string }) => item.id) as string[]
      assert.ok(ids.length > 0)
      await page.waitForFunction(expected => {
        const table = document.querySelector('.control-history-toolbar')?.closest('.ant-card')
        const rows = Array.from(table?.querySelectorAll('tr[data-row-key]') ?? [])
        return rows.length === expected.length && rows.every((row, index) => row.getAttribute('data-row-key') === expected[index])
      }, ids)
      const historyDetail = page.waitForResponse(response => response.url().includes('/api/deployments/') && response.url().includes('/detail?'))
      const historyTrigger = historyCard.getByRole('button', { name: '查看详情' }).first()
      await historyTrigger.focus()
      await page.keyboard.press('Enter')
      assert.equal((await historyDetail).status(), 200)
      const historyModal = page.locator('.ant-modal').last()
      await historyModal.waitFor()
      const deviceSearch = historyModal.getByPlaceholder('设备名称或节点 ID')
      await deviceSearch.fill('Browser device')
      await deviceSearch.press('Enter')
      await historyModal.getByRole('button', { name: /查看设备/ }).first().waitFor()
      assert.equal(await deviceSearch.inputValue(), 'Browser device')
      await historyModal.getByRole('button', { name: /查看设备/ }).first().click()
      await historyModal.getByRole('button', { name: '返回设备列表' }).waitFor()
      await assertLocatorInnerText(historyModal, /client-core/)
      await historyModal.getByRole('button', { name: /关\s*闭/ }).click()
      await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '查看详情')
      assert.equal(await historyTrigger.evaluate(element => document.activeElement === element), true, 'closing the detail modal restores focus to the row action')
      let overviewReads = 0
      page.on('request', request => { if (request.url().includes('/api/server-overview?view=current')) overviewReads++ })
      const progressResponse = page.waitForResponse(response => response.url().includes('/api/deployments/overview?'))
      await currentCard.getByRole('button', { name: '刷新进度' }).click()
      assert.equal((await progressResponse).status(), 200)
      assert.equal(overviewReads, 0, 'progress refresh does not reload server versions')
      assert.equal(await serverCard.locator('table').count(), 1, 'the component table stays mounted while the task tab is active')
      assert.equal(await serverCard.locator('table').isVisible(), false, 'the component table is hidden while the task tab is active')
      assert.equal(await historySearch.inputValue(), 'client-core')
      assert.deepEqual(errors, [])
      let dependencyReads = 0
      page.on('request', request => { if (request.url().includes('/api/dependency-graph?')) dependencyReads++ })
      const dependencySources = page.waitForResponse(response => response.url().includes('/api/dependency-graph?view=sources'))
      await page.locator('[data-page=dependencies]').click()
      assert.equal((await dependencySources).status(), 200)
      const dependencyRoot = page.locator('#control-dependencies-root')
      const dependencyNodes = dependencyRoot.locator('g[data-dependency-node]')
      await dependencyNodes.first().waitFor()
      assert.equal(dependencyReads, 1, 'initial panorama and sources share one catalog read')
      assert.equal(await dependencyNodes.count(), 2, 'all published components remain on the canvas')
      await assertLocatorInnerText(dependencyRoot.locator('[data-dependency-note]'), /最新可用的精确版本/)
      await assertLocatorText(dependencyRoot.locator('[data-dependency-node="core:client-ui"]'), /2\.0\.0/)
      assert.equal(await dependencyRoot.locator('.control-dependency-edge').count(), 0, 'an older version dependency is not merged into the latest declaration')
      const sourceDropdown = await openAntdSelectDropdown(page, dependencyRoot.locator('[data-dependency-source]'))
      const clientSourceOption = sourceDropdown.locator('.ant-select-item-option').filter({ hasText: '客户端 · Browser device' })
      await assertLocatorCount(clientSourceOption, 1)
      const clientGraph = page.waitForResponse(response => response.url().includes('/api/dependency-graph?view=client'))
      await clientSourceOption.click()
      assert.equal((await clientGraph).status(), 200)
      await page.waitForFunction(() => document.querySelectorAll('#control-dependencies-root g[data-dependency-node]').length === 3)
      assert.deepEqual(await measuredContrast(page), [], 'dependency legend, graph labels and hints must keep readable contrast')
      await assertLocatorInnerText(dependencyRoot.locator('[data-dependency-note]'), /所选客户端最后一次上报的安装组合/)
      assert.equal(await dependencyNodes.count(), 3, 'one client source contains only that client reported installation set')
      const originalPositions = await dependencyNodes.evaluateAll(nodes => nodes.map(node => [node.getAttribute('data-dependency-node'), node.getAttribute('transform')]))
      const readsBeforeSelect = dependencyReads
      await dependencyRoot.locator('[data-dependency-node="core:client-ui"]').click()
      assert.equal(await dependencyNodes.count(), 3, 'selection keeps the complete graph')
      assert.equal(await dependencyRoot.locator('[data-dependency-node].dimmed').count(), 1)
      assert.equal(await dependencyRoot.locator('[data-dependency-node].related').count(), 1)
      assert.deepEqual(await dependencyNodes.evaluateAll(nodes => nodes.map(node => [node.getAttribute('data-dependency-node'), node.getAttribute('transform')])), originalPositions)
      assert.equal(dependencyReads, readsBeforeSelect, 'selection reads no catalog or installation data')
      await assertLocatorInnerText(dependencyRoot.locator('[data-dependency-details]'), /我依赖谁[\s\S]*client-core/)
      await assertLocatorInnerText(dependencyRoot.locator('[data-dependency-details] .control-dependency-relation-status').first(), /^满足$/)
      await assertLocatorInnerText(dependencyRoot.locator('.control-dependency-legend'), /点线依赖为声明未满足/)
      await assertLocatorInnerText(dependencyRoot.locator('.control-dependency-legend'), /紫框节点为已安装或与所选相关/)
      assert.match(await dependencyRoot.locator('[data-dependency-node="core:client-ui"]').getAttribute('aria-label') ?? '', /已安装/)
      assert.match(await dependencyRoot.locator('[data-dependency-node="core:client-core"]').getAttribute('aria-label') ?? '', /与所选直接相关/)
      const graphEdgeCount = await dependencyRoot.locator('.control-dependency-edge').count()
      assert.ok(graphEdgeCount > 0)
      await dependencyRoot.getByRole('tab', { name: '依赖清单' }).click()
      await dependencyRoot.getByRole('tabpanel', { name: '依赖清单' }).waitFor()
      const edgeEquivalent = dependencyRoot.locator('[data-dependency-edge-table]')
      assert.equal(await edgeEquivalent.locator('.ant-table-row').count(), graphEdgeCount,
        'the edge table has one row per visible graph edge')
      assert.deepEqual(await edgeEquivalent.locator('.ant-table-row').first().locator('td').allTextContents(),
        ['client-ui 1.0.0', 'client-core 1.0.0', '>=1.0.0 <2.0.0-0', '客户端', '发布目录', '满足'],
        'the text row carries the same source, target, range, host, source kind and satisfaction')
      assert.deepEqual(await measuredContrast(page), [], 'dependency list metadata must keep readable contrast')
      await dependencyRoot.getByRole('tab', { name: '拓扑' }).click()
      const selectedStroke = await dependencyRoot.locator('[data-dependency-node="core:client-ui"] rect').evaluate(rect => getComputedStyle(rect).stroke)
      await dependencyRoot.locator('[data-dependency-node="core:client-ui"]').focus()
      assert.equal(await dependencyRoot.locator('[data-dependency-node="core:client-ui"]').evaluate(element => document.activeElement === element), true)
      const focusedStroke = await dependencyRoot.locator('[data-dependency-node="core:client-ui"] rect').evaluate(rect => getComputedStyle(rect).stroke)
      assert.notEqual(focusedStroke, selectedStroke, 'focus changes the ring colour, not only its width')
      assert.deepEqual(await measuredContrast(page), [], 'the focused graph node ring must keep 3:1 against its fill')
      await page.screenshot({ path: join(root, 'dependency-graph-focus.png'), fullPage: true })
      const dependencySearch = dependencyRoot.getByLabel('搜索组件')
      await dependencySearch.fill('client-ui')
      await dependencyRoot.locator('[data-dependency-node="core:client-ui"][aria-pressed="true"]').waitFor()
      await dependencyRoot.getByText('当前筛选内没有依赖声明').waitFor()
      await dependencySearch.fill('no-such-component')
      await dependencyRoot.locator('.control-dependency-empty').waitFor()
      await dependencyRoot.getByText('选择组件').waitFor()
      await dependencySearch.fill('')
      await dependencyRoot.locator('[data-dependency-node]').first().waitFor()
      assert.equal(await dependencyRoot.locator('[data-dependency-node][aria-pressed="true"]').count(), 0,
        'a node filtered out of the graph is also cleared from the selection')
      await dependencyRoot.getByText('选择组件').waitFor()
      await dependencyRoot.locator('[data-dependency-node="core:client-ui"]').click()
      assert.equal(await dependencyRoot.locator('[data-dependency-node].dimmed').count(), 1, 'reset has a selection to clear')
      await dependencyRoot.getByRole('button', { name: '恢复全景' }).click()
      assert.equal(await dependencyRoot.locator('[data-dependency-node].dimmed').count(), 0)
      await page.route('**/api/dependency-graph?view=sources', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        observedAt: '2026-01-01T00:00:00.000Z', clients: [], catalogGraph: {
          view: 'catalog', title: '依赖范围检查', observedAt: '2026-01-01T00:00:00.000Z', scopeNote: '检查依赖范围不满足时的文字等价',
          nodes: [
            { id: 'ui', componentId: 'client-ui', name: 'client-ui', version: '1.0.0', type: 'platform', host: 'core', status: 'healthy', installed: true, dependencyMetadata: 'reported' },
            { id: 'core', componentId: 'client-core', name: 'client-core', version: '1.0.0', type: 'platform', host: 'core', status: 'healthy', installed: true, dependencyMetadata: 'reported' },
            { id: 'other', componentId: 'other-plugin', name: 'other-plugin', version: '1.0.0', type: 'feature', host: 'core', status: 'healthy', installed: true, dependencyMetadata: 'reported' },
          ],
          edges: [
            { id: 'failed', source: 'ui', target: 'core', componentId: 'client-core', range: '>=2.0.0', host: 'core', sourceKind: 'reported', satisfied: false },
            { id: 'satisfied', source: 'core', target: 'ui', componentId: 'client-ui', range: '*', host: 'core', sourceKind: 'catalog', satisfied: true },
            { id: 'failed-other', source: 'other', target: 'ui', componentId: 'client-ui', range: '>=9.0.0', host: 'core', sourceKind: 'reported', satisfied: false },
          ],
        },
      }) }))
      await dependencyRoot.getByRole('button', { name: /刷\s*新/ }).click()
      await dependencyRoot.locator('[data-dependency-failed]').waitFor()
      await assertLocatorInnerText(dependencyRoot.locator('[data-dependency-failed]'), '当前视图 2 条依赖声明未满足')
      assert.equal(await dependencyRoot.locator('.control-dependency-edge.failed').count(), 2)
      assert.deepEqual(await measuredContrast(page), [], 'the failed-edge summary and status tags must keep readable contrast')
      const edgeDashes = await dependencyRoot.locator('.control-dependency-edge').evaluateAll(edges => edges.map(edge => ({
        failed: edge.classList.contains('failed'), dash: getComputedStyle(edge).strokeDasharray,
      })))
      assert.equal(edgeDashes.find(edge => edge.failed)!.dash, '2px, 4px', 'a failed edge uses the dotted pattern')
      assert.notEqual(edgeDashes.find(edge => edge.failed)!.dash, edgeDashes.find(edge => !edge.failed)!.dash, 'a failed edge differs by shape, not only by colour')
      await dependencyRoot.getByRole('tab', { name: '依赖清单' }).click()
      await dependencyRoot.getByRole('tabpanel', { name: '依赖清单' }).waitFor()
      const failedEdgeTable = dependencyRoot.locator('[data-dependency-edge-table]')
      await failedEdgeTable.getByText('>=9.0.0').waitFor()
      assert.equal(await dependencyRoot.locator('.control-dependency-edge').count(), 3, 'all three fixture edges stay in the graph')
      assert.equal(await failedEdgeTable.locator('.ant-table-row').count(), 3, 'every visible edge stays enumerable in text')
      assert.equal(await failedEdgeTable.getByText('不满足', { exact: true }).count(), 2, 'the text table labels both unsatisfied edges')
      assert.equal(await failedEdgeTable.getByText('运行时上报', { exact: true }).count(), 2, 'reported edges keep the reported label')
      assert.equal(await failedEdgeTable.getByText('发布目录', { exact: true }).count(), 1, 'catalog edges keep the catalog label')
      assert.deepEqual(await measuredContrast(page), [], 'the visible edge table must keep readable contrast')
      await dependencySearch.fill('client')
      await failedEdgeTable.getByText('>=9.0.0').waitFor({ state: 'detached' })
      assert.equal(await dependencyRoot.locator('.control-dependency-edge').count(), 2, 'the graph drops the filtered-out edge')
      assert.equal(await failedEdgeTable.locator('.ant-table-row').count(), 2, 'the text table follows the same filter')
      assert.equal(await failedEdgeTable.getByText('不满足', { exact: true }).count(), 1)
      await dependencySearch.fill('')
      await dependencyRoot.getByRole('tab', { name: '拓扑' }).click()
      await dependencyRoot.locator('[data-dependency-node="core"]').click()
      assert.equal(await dependencyRoot.locator('.control-dependency-edge.failed.dimmed').count(), 0, 'a failed edge stays visible when another node is selected')
      assert.deepEqual(await measuredContrast(page), [], 'the dimmed node text must keep readable contrast')
      await page.unroute('**/api/dependency-graph?view=sources')
      assert.deepEqual(errors, [])
      let versionReads = 0
      page.on('request', request => { if (request.url().includes('/api/version-comparison?')) versionReads++ })
      const versionSnapshot = page.waitForResponse(response => response.url().includes('/api/version-comparison?'))
      await page.locator('[data-page=versions]').click()
      assert.equal((await versionSnapshot).status(), 200)
      const versionsRoot = page.locator('#control-versions-root')
      await versionsRoot.getByRole('tab', { name: '客户端' }).waitFor()
      assert.equal(await page.locator('#versions-content').count(), 0, 'the legacy version table is not shipped')
      await versionsRoot.getByRole('tab', { name: '服务端' }).click()
      assert.equal(new URL(page.url()).searchParams.get('view'), 'versions')
      await versionsRoot.getByLabel('服务端目标分支').waitFor()
      await versionsRoot.getByRole('tabpanel', { name: '服务端' }).getByText(/当前实例/).waitFor()
      await versionsRoot.getByRole('tabpanel', { name: '服务端' }).getByText('运行质量 · 最近 24 小时', { exact: true }).waitFor()
      await versionsRoot.getByRole('tabpanel', { name: '服务端' }).getByText('该窗口没有业务运行质量样本', { exact: true }).waitFor()
     assert.deepEqual(await measuredContrast(page), [], 'version status tags and hints must keep readable contrast')
      assert.ok(versionReads >= 2, 'the React versions page reads each side snapshot')
      assert.deepEqual(errors, [])
      await page.locator('[data-page=clients]').click()
      await page.locator('#control-clients-root').waitFor()
      const browserDevice = page.getByRole('button', { name: '打开 Browser device 工作区' })
      await browserDevice.waitFor()
      await browserDevice.click()
      await page.locator('.ant-drawer-open').waitFor()
      await page.getByRole('tab', { name: '组件' }).click()
      await page.locator('.ant-tabs-tab-active').filter({ hasText: '组件' }).waitFor()
      assert.equal(new URL(page.url()).searchParams.get('tab'), 'components')
      assert.equal(new URL(page.url()).searchParams.get('node'), node.nodeId)
      await page.goBack()
      await page.locator('.ant-tabs-tab-active').filter({ hasText: '概览' }).waitFor()
      assert.equal(new URL(page.url()).searchParams.get('tab'), 'overview', 'history back returns to the client overview')
      await page.goForward()
      await page.locator('.ant-tabs-tab-active').filter({ hasText: '组件' }).waitFor()
      assert.equal(new URL(page.url()).searchParams.get('tab'), 'components', 'history forward returns to the component tab')
      await page.reload()
      await page.locator('#control-clients-root').waitFor()
      await page.locator('.ant-tabs-tab-active').filter({ hasText: '组件' }).waitFor()
      assert.equal(new URL(page.url()).searchParams.get('tab'), 'components', 'the component tab survives reload')
      assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark', 'the selected theme survives reload')
      await page.locator('.ant-drawer-close').click()
      await page.waitForFunction(() => !document.querySelector('.ant-drawer-open'))
      assert.equal(new URL(page.url()).searchParams.has('node'), false)
      assert.deepEqual(errors, [])
    })
  } finally { await browser?.close(); await control?.close(); await archive.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Control server logs preserve cursor, reading position and accessible DOM in Chromium', {
  category: 'harness', reason: 'Real-browser regression for native log disclosure controls, delta retry and pending behavior, frozen before windows, export limits and responsive themes.', timeout: 60000,
}, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'control-server-log-browser-'))
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  let releaseDelta: (() => void) | undefined
  let releaseBefore: (() => void) | undefined
  try {
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'teams.json'),
      controlAssets, baselineComponents: [] })
    const bootstrap = await fetch(`${control.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'fixture-admin-pass' }) })
    assert.equal(bootstrap.status, 201)
    browser = await launchTestBrowser()
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, colorScheme: 'light' })
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(control.url)
    await page.locator('[name=username]').fill('admin')
    await page.locator('[name=password]').fill('fixture-admin-pass')
    await page.locator('#login-form button').click()
    await page.locator('[data-page=server]').waitFor()

    const entry = (seq: number) => ({
      seq, at: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, seq)).toISOString(), level: 'info', process: 'service',
      componentId: 'fixture', pid: 42, message: `recorded message ${seq}`, traceId: 'a'.repeat(32), spanId: seq.toString(16).padStart(16, '0'),
    })
    const entries = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, index) => entry(first + index))
    const payload = (items: ReturnType<typeof entry>[], total: number, latestSeq: number, truncated = false) => ({
      items, total, latestSeq, truncated, components: ['fixture'], observedAt: '2026-01-01T00:00:00.000Z', retained: items.length,
      completeness: { status: 'retained-logs-only', reason: '仅查询当前保留的已脱敏日志。滚动驱逐 2 条；结果不代表完整历史。' },
      health: { startedAt: '2026-01-01T00:00:00.000Z', lastReceivedAt: null, lastSavedAt: null,
        retained: items.length, queued: 0, dropped: 0, evicted: 2, saveFailures: 0, restoreFailures: 0, gap: true },
    })
    const fullQueries: URL[] = [], deltaQueries: URL[] = [], beforeQueries: URL[] = []
    let failFull = true, deferNextFull = false, failNextDelta = false, anomalousDelta = false, deferNextDelta = false, deferNextBefore = false, fullVersion = 0
    let releaseDeferred: (() => void) | undefined
    let deferredSeenResolve!: () => void, deltaSeenResolve!: () => void, beforeSeenResolve!: () => void
    const deferredSeen = new Promise<void>(resolve => { deferredSeenResolve = resolve })
    const deltaSeen = new Promise<void>(resolve => { deltaSeenResolve = resolve })
    const beforeSeen = new Promise<void>(resolve => { beforeSeenResolve = resolve })
    await page.route('**/api/server-logs/query**', async route => {
      const url = new URL(route.request().url())
      const afterSeq = url.searchParams.get('afterSeq'), beforeSeq = url.searchParams.get('beforeSeq')
      const fail = (status: number, error: string) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error }) })
      if (beforeSeq !== null) {
        beforeQueries.push(url)
        if (deferNextBefore) {
          deferNextBefore = false
          beforeSeenResolve()
          await new Promise<void>(resolve => { releaseBefore = resolve })
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload(entries(21, 40), 80, 80, true)) }).catch(() => undefined)
        }
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload(entries(41, 60), 80, 80, true)) })
      }
      if (afterSeq !== null) {
        deltaQueries.push(url)
        if (failNextDelta) { failNextDelta = false; return fail(500, 'second page failed') }
        if (anomalousDelta) { anomalousDelta = false; return route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload([], 1, 90)) }) }
        if (deferNextDelta) {
          deferNextDelta = false
          deltaSeenResolve()
          await new Promise<void>(resolve => { releaseDelta = resolve })
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload([], 0, 64)) }).catch(() => undefined)
        }
        const cursor = Number(afterSeq)
        const response = cursor === 60 ? payload(entries(61, 62), 2, 65)
          : cursor === 62 ? payload(entries(63, 63), 1, 66)
            : cursor === 63 ? payload([entry(63), entry(64)], 2, 67)
              : payload([], 0, Math.max(cursor, 80))
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(response) })
      }
      fullQueries.push(url)
      if (failFull) return fail(500, 'full query failed')
      if (deferNextFull) {
        deferNextFull = false
        const gate = new Promise<void>(resolve => { releaseDeferred = resolve })
        deferredSeenResolve()
        await gate
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload(entries(1, 2), 2, 2)) })
      }
      const response = fullVersion === 0 ? payload(entries(31, 60), 80, 60, true) : payload(entries(61, 80), 100, 80, true)
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(response) })
    })
    await page.locator('[data-page=server]').click()
    const serverRoot = page.locator('#control-server-root')
    const failedFull = page.waitForResponse(response => response.url().includes('/api/server-logs/query') && response.status() === 500)
    await serverRoot.getByRole('tab', { name: '日志', exact: true }).click()
    const logs = serverRoot.locator('.control-logs')
    assert.equal((await failedFull).status(), 500)
    await logs.getByText(/日志读取失败/).waitFor()
    assert.equal(await logs.locator('.ant-empty').count(), 0, 'an error must not be accompanied by a fabricated empty result')

    failFull = false
    deferNextFull = true
    const readStaleLogs = await observeBrowserReads(page, { path: '/api/server-logs/query', allowAbort: true })
    await logs.getByRole('button', { name: /刷\s*新/ }).click()
    await deferredSeen
    const currentFull = page.waitForResponse(response => response.url().includes('/api/server-logs/query') && response.url().includes('q=current-filter'))
    await logs.getByPlaceholder('搜索日志正文或 32 位 Trace ID').fill('current-filter')
    await logs.getByPlaceholder('搜索日志正文或 32 位 Trace ID').press('Enter')
    assert.equal((await currentFull).status(), 200)
    await logs.locator('[data-log-seq="60"]').waitFor()
    const staleResponse = page.waitForResponse(response => response.url().includes('/api/server-logs/query') && !response.url().includes('afterSeq=') && !response.url().includes('q=current-filter'))
    assert.ok(releaseDeferred)
    releaseDeferred()
    assert.equal((await staleResponse).status(), 200)
    await readStaleLogs()
    assert.equal(await logs.locator('[data-log-seq="1"]').count(), 0, 'a stale full response cannot overwrite the current filter generation')

    const firstRow = logs.locator('[data-log-seq="31"]')
    const expand = firstRow.locator('[data-log-expand]')
    assert.equal(await expand.evaluate(element => element.tagName), 'BUTTON')
    assert.equal(await expand.locator('button').count(), 0, 'the disclosure trigger contains no nested button')
    assert.equal(await firstRow.locator('.control-log-row-summary > .control-log-trace').evaluate(element => element.tagName), 'BUTTON')
    await expand.focus()
    await page.keyboard.press('Enter')
    assert.equal(await expand.getAttribute('aria-expanded'), 'true')
    const detailId = await expand.getAttribute('aria-controls')
    assert.ok(detailId)
    const detail = logs.locator(`[id="${detailId}"]`)
    await detail.waitFor()
    await detail.getByText(`spanId ${entry(31).spanId}`, { exact: true }).waitFor()
    await page.keyboard.press('Space')
    assert.equal(await expand.getAttribute('aria-expanded'), 'false')
    await page.keyboard.press('Enter')
    assert.equal(await expand.getAttribute('aria-expanded'), 'true')

    const follow = logs.getByRole('switch', { name: '实时跟随日志' })
    const stream = logs.locator('.control-log-stream')
    assert.equal(await stream.getAttribute('tabindex'), '0')
    await stream.evaluate(element => { element.scrollTop = element.scrollHeight; element.dispatchEvent(new Event('scroll', { bubbles: true })) })
    const firstDelta = page.waitForResponse(response => response.url().includes('afterSeq=60'))
    await follow.click()
    assert.equal((await firstDelta).status(), 200)
    await logs.locator('[data-log-seq="62"]').waitFor()
    await assertLocatorInnerText(logs.locator('.control-panel-title .is-info'), /已加载 \d+ 条/)
    assert.ok(await stream.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight <= 2), 'bottom-following merge scrolls to the new tail')
    await expand.focus()
    await stream.evaluate(element => { element.scrollTop = 0; element.dispatchEvent(new Event('scroll', { bubbles: true })) })
    failNextDelta = true
    const failedDelta = page.waitForResponse(response => response.url().includes('afterSeq=62') && response.status() === 500)
    assert.equal((await failedDelta).status(), 500)
    await logs.getByText(/second page failed/).waitFor()
    assert.equal(await logs.locator('.ant-empty').count(), 0)
    assert.equal(await expand.evaluate(element => document.activeElement === element), true, 'metadata and error updates preserve the focused disclosure')
    const retryDelta = page.waitForResponse(response => response.url().includes('afterSeq=62') && response.status() === 200)
    assert.equal((await retryDelta).status(), 200, 'the failed page is retried from the same cursor')
    await logs.getByText('1 条新日志待读').waitFor()
    assert.equal(await logs.locator('[data-log-seq="63"]').count(), 0, 'upward reading does not merge or retain pending entries')
    assert.equal(await logs.locator('[data-log-seq="62"]').count(), 1)
    assert.equal(await expand.evaluate(element => document.activeElement === element), true)
    const duplicateDelta = page.waitForResponse(response => response.url().includes('afterSeq=63') && response.status() === 200)
    assert.equal((await duplicateDelta).status(), 200)
    await logs.getByText('2 条新日志待读').waitFor()
    await assertLocatorInnerText(logs.locator('.control-panel-title .is-info'), /已加载 \d+ 条/)
    assert.equal(await logs.locator('[data-log-seq="64"]').count(), 0)

    await logs.getByRole('switch', { name: '实时跟随日志', checked: true }).waitFor()
    await follow.click()
    deferNextDelta = true
    const hungDelta = page.waitForRequest(request => request.url().includes('afterSeq=64'))
    await follow.click()
    await hungDelta; await deltaSeen
    fullVersion = 1
    const latestFull = page.waitForResponse(response => response.url().includes('/api/server-logs/query') && response.url().includes('q=current-filter') && !response.url().includes('afterSeq='))
    await logs.getByRole('button', { name: '回到最新', exact: true }).click()
    assert.equal((await latestFull).status(), 200)
    await logs.locator('[data-log-seq="80"]').waitFor()
    await assertLocatorInnerText(logs.locator('.control-panel-title .is-info'), /已加载 \d+ 条/)
    const resumedDeltaPromise = page.waitForRequest(request => request.url().includes('afterSeq=80'), { timeout: 3000 }).catch(() => undefined)
    const resumedDelta = await resumedDeltaPromise
    releaseDelta?.(); releaseDelta = undefined
    assert.ok(resumedDelta, 'a full refresh aborts the obsolete delta and immediately permits follow from the new cursor')
    assert.equal(await logs.getByText(/条新日志待读/).count(), 0)
    assert.ok(await stream.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight <= 2))
    await follow.click()
    assert.equal(await follow.getAttribute('aria-checked'), 'false')
    assert.equal(await logs.locator('[data-log-seq="80"]').count(), 1, 'turning follow off only stops polling')

    await stream.evaluate(element => { element.scrollTop = 180; element.dispatchEvent(new Event('scroll', { bubbles: true })) })
    const anchorBefore = await stream.evaluate(element => {
      const bounds = element.getBoundingClientRect()
      const row = [...element.querySelectorAll<HTMLElement>('[data-log-seq]')].find(candidate => candidate.getBoundingClientRect().bottom > bounds.top)
      if (!row) return null
      return { seq: row.dataset.logSeq, top: row.getBoundingClientRect().top - bounds.top }
    })
    assert.ok(anchorBefore)
    const earlierResponse = page.waitForResponse(response => response.url().includes('beforeSeq=61'))
    await logs.getByRole('button', { name: /加载更早/ }).click()
    assert.equal((await earlierResponse).status(), 200)
    await logs.locator('[data-log-seq="41"]').waitFor()
    const anchorAfter = await stream.evaluate((element, seq) => {
      const row = element.querySelector<HTMLElement>(`[data-log-seq="${seq}"]`)
      return row ? row.getBoundingClientRect().top - element.getBoundingClientRect().top : null
    }, anchorBefore.seq)
    assert.ok(anchorAfter !== null)
    assert.ok(Math.abs(anchorAfter - anchorBefore.top) <= 2, 'prepend preserves the visible seq anchor')
    const frozenFull = fullQueries.at(-1)!, frozenBefore = beforeQueries.at(-1)!
    assert.equal(frozenBefore.searchParams.get('since'), frozenFull.searchParams.get('since'))
    assert.equal(frozenBefore.searchParams.get('until'), frozenFull.searchParams.get('until'))
    assert.ok(deltaQueries.every(url => !url.searchParams.has('since') && !url.searchParams.has('until')), 'follow never inherits the frozen window')

    deferNextBefore = true
    const hungBefore = page.waitForRequest(request => request.url().includes('beforeSeq=41'))
    await logs.getByRole('button', { name: /加载更早/ }).click()
    await hungBefore; await beforeSeen
    const refreshedFull = page.waitForResponse(response => response.url().includes('/api/server-logs/query')
      && !response.url().includes('beforeSeq=') && !response.url().includes('afterSeq=') && response.status() === 200)
    await logs.getByRole('button', { name: /刷\s*新/ }).click()
    assert.equal((await refreshedFull).status(), 200)
    await logs.locator('[data-log-seq="80"]').waitFor()
    const earlierAfterRefresh = logs.getByRole('button', { name: /加载更早/ })
    assert.equal(await earlierAfterRefresh.isEnabled(), true, 'full refresh releases a hung earlier-page lock')
    const nextEarlier = page.waitForResponse(response => response.url().includes('beforeSeq=61') && response.status() === 200)
    await earlierAfterRefresh.click()
    assert.equal((await nextEarlier).status(), 200, 'a new earlier query starts without waiting for the obsolete request')
    releaseBefore?.(); releaseBefore = undefined

    const currentExpand = logs.locator('[data-log-seq="61"] [data-log-expand]')
    await currentExpand.focus()
    await page.keyboard.press('Enter')
    const currentDetail = logs.locator(`[id="${await currentExpand.getAttribute('aria-controls')}"]`)
    await currentDetail.waitFor()
    for (const width of [390, 768]) {
      await page.setViewportSize({ width, height: 720 })
      await page.waitForFunction(() => {
        const trigger = document.querySelector<HTMLElement>('.control-log-row-expand')
        if (!trigger) return false
        const message = trigger.querySelector<HTMLElement>('.control-log-message')!
        const time = trigger.querySelector<HTMLElement>('.control-log-time')!
        const component = trigger.querySelector<HTMLElement>('.control-log-component')!
        return getComputedStyle(trigger).gridTemplateAreas.includes('message')
          && message.getBoundingClientRect().top >= Math.max(time.getBoundingClientRect().bottom, component.getBoundingClientRect().bottom) - 1
      })
      assert.ok(await stream.evaluate(element => element.scrollWidth <= element.clientWidth + 1), `log stream fits ${width}px`)
      assert.ok(await currentDetail.evaluate(element => element.scrollWidth <= element.clientWidth + 1), `detail wraps at ${width}px`)
    }
    const themeBefore = await page.locator('html').getAttribute('data-theme')
    const surfaceBefore = await currentDetail.evaluate(element => getComputedStyle(element).backgroundColor)
    assert.deepEqual(await measuredContrast(page), [])
    await page.locator('#theme-toggle').click()
    assert.notEqual(await page.locator('html').getAttribute('data-theme'), themeBefore)
    assert.notEqual(await currentDetail.evaluate(element => getComputedStyle(element).backgroundColor), surfaceBefore)
    assert.deepEqual(await measuredContrast(page), [])

    let exportQuery: URL | undefined
    await page.route('**/api/server-logs/export**', route => {
      exportQuery = new URL(route.request().url())
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload([entry(901), entry(902)], 10, 902, true)) })
    })
    const downloadEvent = page.waitForEvent('download')
    await logs.getByRole('button', { name: /导出当前筛选 JSONL/ }).click()
    const download = await downloadEvent
    assert.ok(exportQuery)
    assert.equal(exportQuery.searchParams.get('limit'), '5000')
    assert.equal(exportQuery.searchParams.get('q'), 'current-filter')
    assert.equal(exportQuery.searchParams.has('afterSeq'), false)
    assert.match(download.suggestedFilename(), /truncated/)
    await logs.getByText(/已按当前筛选导出 2 条 · 最多 5000 条 · UTC ISO · 结果已截断，并非全量/).waitFor()
    const downloaded = await import('node:fs/promises').then(async ({ readFile }) => readFile((await download.path())!, 'utf8'))
    assert.match(downloaded, /"at":"2026-01-01T00:00:00.901Z"/)
    await logs.getByText('日志采集存在缺口', { exact: true }).waitFor()
    await logs.getByLabel('日志保留范围').hover()
    const retention = page.getByRole('tooltip')
    await retention.getByText(/滚动驱逐 2 条/).waitFor()
    await assertLocatorInnerText(retention, /长消息可能在采集时截断/)

    anomalousDelta = true
    const anomalousResponse = page.waitForResponse(response => response.url().includes('afterSeq=80'))
    await follow.click()
    assert.equal((await anomalousResponse).status(), 200)
    await logs.getByText(/增量响应异常.*已停止实时跟随/).waitFor()
    assert.equal(await follow.getAttribute('aria-checked'), 'false')
    assert.equal(await logs.locator('.ant-empty').count(), 0)
    await currentExpand.focus()
    await page.keyboard.press('Space')
    assert.equal(await currentExpand.getAttribute('aria-expanded'), 'false')
    assert.deepEqual(errors, [])
  } finally {
    releaseDelta?.()
    releaseBefore?.()
    await browser?.close()
    await control?.close()
    await rm(root, { recursive: true, force: true })
  }
})

function serverReleaseFixture(componentId: string, version: string) {
  return { componentId, version, hostApi: 'component-v1', artifact: 'artifact.json', sha256: 'f'.repeat(64), publisher: 'fixture', dependencies: [] }
}

caseTest('Control component directory renders before runtime reads and only refreshes on request', {
  category: 'harness', reason: 'Exercises the production page bridge with a delayed runtime read, sidebar navigation, and a manual refresh of the existing rows.', timeout: 60000,
}, async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const { createTeamsServer } = await import('../../../src/server.js'), { buildControlBrowserAssets } = await import('../../../../engineering/release/build/browser.js')
  const { createControlAssets } = await import('../../../src/ui-assets.js')
  const { createArtifactArchive } = await import('../../../../engineering/tests/support/release/artifact-archive.js')
  const { sha256 } = await import('../../../../engineering/release/src/releases.js')
  const root = await mkdtemp(join(tmpdir(), 'control-component-directory-browser-'))
  let resumeRuntime!: () => void, resumeRefresh!: () => void
  const runtimeReady = new Promise<void>(resolve => { resumeRuntime = resolve })
  const manualRefreshReady = new Promise<void>(resolve => { resumeRefresh = resolve })
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined, browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  let archive: Awaited<ReturnType<typeof createArtifactArchive>> | undefined
  try {
    const releaseDir = join(root, 'releases')
    const publish = async (version: string) => {
      const artifact = Buffer.from(version), directory = join(releaseDir, 'service-a', version)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'artifact.json'), artifact)
      await writeFile(join(directory, 'manifest.json'), JSON.stringify({
        ...serverReleaseFixture('service-a', version), hostApi: 'server-v2', sourceKind: 'teams', sha256: sha256(artifact),
      }))
    }
    await publish('2.0.0')
    archive = await createArtifactArchive(join(root, 'archive'))
    const built = await buildControlBrowserAssets()
    control = await createTeamsServer({
      environmentPlugins: { defaults: [], disabled: [], config: {} },
      dataFile: join(root, 'teams.json'), releaseDir, baselineComponents: [],
      controlAssets: createControlAssets(built.manifest, built.files), ...archive.options,
    })
    const bootstrap = await fetch(control.url + '/api/admin/bootstrap', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'fixture-admin-pass' }),
    })
    assert.equal(bootstrap.status, 201)
    browser = await launchTestBrowser()
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    let directoryReads = 0, runtimeReads = 0
    const redundantReads: string[] = []
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.pathname === '/api/releases' || (url.pathname === '/api/release-components' && !url.search)) redundantReads.push(url.pathname)
    })
    await page.route('**/api/server-overview?view=current', async route => {
      runtimeReads++
      await runtimeReady
      await route.fulfill({ json: serverCurrentFixture() })
    })
    await page.route('**/api/release-components?view=directory', async route => {
      directoryReads++
      if (directoryReads === 2) await manualRefreshReady
      await route.continue()
    })
    await page.goto(control.url + '/?view=business')
    const login = async () => {
      await page.locator('[name=username]').fill('admin')
      await page.locator('[name=password]').fill('fixture-admin-pass')
      await page.locator('#login-form button').click()
    }
    await login()

    const business = page.locator('#control-business-root')
    const row = business.getByRole('row', { name: /service-a/ })
    await row.getByText('2.0.0', { exact: true }).waitFor()
    await row.getByText('读取中…', { exact: true }).waitFor()
    assert.equal(directoryReads, 1)
    assert.equal(runtimeReads, 1)
    await page.locator('[data-page=clients]').click()
    await row.waitFor({ state: 'hidden' })
    await page.locator('[data-page=business]').click()
    await row.getByText('2.0.0', { exact: true }).waitFor()
    resumeRuntime()
    await row.getByText('1.0.0', { exact: true }).waitFor()
    assert.equal(directoryReads, 1, 'the directory snapshot is reused after navigating away')
    assert.equal(runtimeReads, 1, 'navigation does not cancel or restart the installed-version read')

    await publish('3.0.0')
    const refresh = business.getByRole('button', { name: /^刷\s*新$/ })
    await business.getByText('当前环境未开放撤回能力').waitFor()
    await refresh.and(business.locator('button:not(.ant-btn-loading)')).waitFor()
    const refreshRead = page.waitForRequest(request => request.url().endsWith('/api/release-components?view=directory'))
    await refresh.click()
    await refreshRead
    assert.equal(await row.getByText('2.0.0', { exact: true }).isVisible(), true, 'the last directory remains visible during refresh')
    resumeRefresh()
    await row.getByText(/3\.0\.0/).waitFor()
    assert.equal(directoryReads, 2)
    assert.deepEqual(redundantReads, [], 'the page uses one directory request for components and manifests')

    await page.locator('#user-menu-button').click()
    const loggedOutPage = page.waitForEvent('domcontentloaded')
    await page.locator('#logout').click()
    await loggedOutPage
    await page.locator('#login-form').waitFor()
    await login()
    await row.getByText(/3\.0\.0/).waitFor()
    assert.equal(directoryReads, 3, 'a new authenticated session fetches its own directory')
    assert.deepEqual(errors, [])
  } finally {
    resumeRuntime()
    resumeRefresh()
    await browser?.close()
    await control?.close()
    await archive?.close()
    await rm(root, { recursive: true, force: true })
  }
})

function serverCurrentFixture() {
  return { components: [{ id: 'service-a', type: 'feature', version: '1.0.0', health: 'healthy' }], productVersion: { version: '1.0.0', status: 'current' } }
}

function serverCatalogFixture() {
  return { revision: 'b'.repeat(64), releases: ['1.0.0', '2.0.0', '3.0.0'].map(version => serverReleaseFixture('service-a', version)), canWithdraw: false }
}

function serverOptionsFixture() {
  return [{ componentId: 'service-a', currentVersion: '1.0.0', targetVersion: '3.0.0', status: 'available' }]
}

function serverPreviewFixture(id: string) {
  const changedRelease = serverReleaseFixture('service-a', '2.0.0'), enabledRelease = serverReleaseFixture('service-b', '1.0.0')
  const baseline = (version: string, enabled: boolean) => ({ version, digest: 'e'.repeat(64), artifactSha256: 'e'.repeat(64), enabled })
  return {
    id, createdBy: 'fixture-owner', createdAt: '2026-01-01T00:00:00.000Z', catalogRevision: 'b'.repeat(64), releaseSnapshotId: 'c'.repeat(64),
    selection: { scope: 'server', targets: [{ componentId: 'service-a', version: '2.0.0' }], nodeIds: [] },
    hostTargets: [{ nodeId: 'server', targets: [{ componentId: 'service-a', version: '2.0.0' }] }],
    desiredTargets: [{ nodeId: 'server', targets: [{ componentId: 'service-a', version: '2.0.0' }] }], predecessorIds: [], predecessorHosts: [],
    plan: {
      schemaVersion: 1, id: 'd'.repeat(64), catalogRevision: 'b'.repeat(64), createdBy: 'fixture-owner',
      createdAt: '2026-01-01T00:00:00.000Z', prepareDeadline: '2027-01-01T00:00:00.000Z', hosts: [{
        nodeId: 'server', role: 'server', requiresConfirmation: false, components: [
          { release: changedRelease, baseline: baseline('1.0.0', true), enabled: true, change: true },
          { release: enabledRelease, baseline: baseline('1.0.0', false), enabled: true, change: false },
        ],
      }],
    },
    impact: {
      server: {
        selected: [{ componentId: 'service-a', fromVersion: '1.0.0', targetVersion: '2.0.0' }],
        actual: [{ componentId: 'service-a', fromVersion: '1.0.0', targetVersion: '2.0.0', selected: true }], blocked: [],
      },
      clients: { upgradeable: 0, unavailable: 0, unaffected: 0, devices: [] },
    },
  }
}

function serverTaskFixture(index: number) {
  const id = index.toString(16).padStart(64, '0'), currentError = index === 21 ? 'current fixture failure' : undefined
  return {
    id, requestId: id, kind: 'execution' as const, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    title: `活动任务 ${String(index).padStart(2, '0')}`, outcome: 'running', active: true, ...(currentError ? { currentError } : {}),
    ...(index === 21 ? { errorHistory: [
      { targetNodeId: 'server', message: 'current fixture failure', observedAt: '2026-01-01T00:02:00.000Z' },
      { targetNodeId: 'server', message: 'older fixture failure', observedAt: '2026-01-01T00:01:00.000Z', resolvedAt: '2026-01-01T00:03:00.000Z',
        resolution: { kind: 'verified-receipt', preparationId: 'preparation-21', reason: 'receipt verified' } },
    ] } : {}),
    server: { phase: 'preparing', changed: true }, clients: { total: 0, counts: {} }, warningCount: 0,
    targets: { total: 1, completed: 0, pendingConfirmation: 0, running: 1, failed: 0, rolledBack: 0, cancelled: 0, notStarted: 0 },
  }
}

caseTest('Control server browser marks current-read failures unknown and restores stale preview gates', {
  category: 'harness', reason: 'A failed current read must not render green health or permit writes from a stale component snapshot.', timeout: 60000,
}, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'control-server-health-browser-'))
  let releaseCatalog!: () => void
  const catalogGate = new Promise<void>(resolve => { releaseCatalog = resolve })
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined, browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'teams.json'), controlAssets, baselineComponents: [] })
    const bootstrap = await fetch(`${control.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'fixture-admin-pass' }) })
    assert.equal(bootstrap.status, 201)
    browser = await launchTestBrowser()
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }), errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    let currentMode: 'initial-failure' | 'ready' | 'stale-failure' = 'initial-failure'
    await page.route('**/api/server-overview?view=current', route => currentMode === 'ready'
      ? route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverCurrentFixture()) })
      : route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: currentMode === 'initial-failure' ? 'initial current read failed' : 'stale current read failed' }) }))
    await page.route('**/api/releases/catalog', async route => {
      await catalogGate
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverCatalogFixture()) })
    })
    await page.route('**/api/deployments/server-options', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverOptionsFixture()) }))
    await page.goto(control.url)
    await page.locator('[name=username]').fill('admin'); await page.locator('[name=password]').fill('fixture-admin-pass'); await page.locator('#login-form button').click()
    await page.locator('[data-page=server]').waitFor(); await page.locator('[data-page=server]').click()
    const serverRoot = page.locator('#control-server-root'), heading = serverRoot.locator('.control-page-heading')
    const health = heading.locator('.control-status-badge'), previewAll = serverRoot.locator('[role=tabpanel]').getByRole('button', { name: '预览全部服务端目标', exact: true })
    await serverRoot.getByText('服务端组件查询失败：initial current read failed', { exact: true }).waitFor()
    await health.filter({ hasText: '健康状态未知' }).waitFor()
    assert.match(await health.getAttribute('class') ?? '', /is-warning/)
    assert.equal(await heading.locator('.is-healthy').count(), 0, 'an initial 500 has no green header health')
    await assertLocatorInnerText(serverRoot.locator('.control-kpi-card').first().locator('.control-kpi-value'), '—', { trim: true, message: 'an initial 500 has no fabricated zero KPI' })
    assert.equal(await heading.getByRole('button', { name: '预览全部服务端目标' }).count(), 0)
    await serverRoot.getByRole('tab', { name: '部署任务' }).click()
    assert.equal(await previewAll.isDisabled(), true)
    await serverRoot.getByRole('tab', { name: '概览' }).click()

    currentMode = 'ready'
    const refresh = heading.getByRole('button', { name: /刷\s*新/ })
    const firstSuccess = page.waitForResponse(response => new URL(response.url()).pathname === '/api/server-overview' && new URL(response.url()).searchParams.get('view') === 'current')
    await refresh.click(); assert.equal((await firstSuccess).status(), 200)
    await health.filter({ hasText: '全部运行健康' }).waitFor()
    await assertLocatorInnerText(health, /1\/1 · 全部运行健康/)
    await serverRoot.getByRole('tab', { name: '部署任务' }).click()
    assert.equal(await previewAll.isDisabled(), true, 'health renders before the held catalog, while preview remains gated')
    releaseCatalog()
    await previewAll.and(page.locator('button:enabled')).waitFor()
    assert.equal(await previewAll.isEnabled(), true)
    await serverRoot.getByRole('tab', { name: '组件', exact: true }).click()
    const componentCard = serverRoot.locator('.ant-card').filter({ hasText: '服务端组件' }).last()
    const rowPreview = componentCard.getByRole('button', { name: 'service-a 预览版本变更', exact: true })
    await rowPreview.waitFor(); assert.equal(await rowPreview.isEnabled(), true)

    currentMode = 'stale-failure'
    const failedRefresh = page.waitForResponse(response => new URL(response.url()).pathname === '/api/server-overview' && new URL(response.url()).searchParams.get('view') === 'current')
    await heading.getByRole('button', { name: /刷\s*新/ }).click(); assert.equal((await failedRefresh).status(), 500)
    await health.filter({ hasText: '当前健康状态未知' }).waitFor()
    await serverRoot.getByText('服务端组件查询失败：stale current read failed', { exact: true }).waitFor()
    assert.match(await health.getAttribute('class') ?? '', /is-warning/)
    assert.equal(await heading.locator('.is-healthy').count(), 0, 'a stale snapshot is not current green health')
    await componentCard.getByText('service-a', { exact: true }).waitFor()
    await componentCard.getByText('1.0.0', { exact: true }).first().waitFor()
    const recentHealth = serverRoot.locator('.control-kpi-card').filter({ hasText: '最近读取健康' })
    await assertLocatorInnerText(recentHealth.locator('.control-kpi-value'), '1', { trim: true, message: 'the last snapshot remains visible and explicitly labelled' })
    assert.doesNotMatch(await recentHealth.locator('.control-kpi-value').getAttribute('class') ?? '', /is-success/)
    const staleRowDisabled = await rowPreview.isDisabled()
    await serverRoot.getByRole('tab', { name: '部署任务' }).click()
    const stalePreviewDisabled = { all: await previewAll.isDisabled(), row: staleRowDisabled }
    await serverRoot.getByRole('tab', { name: '组件' }).click()

    currentMode = 'ready'
    const recovered = page.waitForResponse(response => new URL(response.url()).pathname === '/api/server-overview' && new URL(response.url()).searchParams.get('view') === 'current')
    await heading.getByRole('button', { name: /刷\s*新/ }).click(); assert.equal((await recovered).status(), 200)
    await health.filter({ hasText: '全部运行健康' }).waitFor()
    await rowPreview.and(page.locator('button:enabled')).waitFor()
    assert.equal(await rowPreview.isEnabled(), true, 'a successful current read restores the row preview')
    await serverRoot.getByRole('tab', { name: '部署任务' }).click()
    assert.equal(await previewAll.isEnabled(), true, 'a successful current read restores the all-target preview')
    assert.equal(stalePreviewDisabled.all, true, 'the all-target preview is disabled while the snapshot is stale')
    assert.equal(stalePreviewDisabled.row, true, 'the row preview POST is also disabled while the snapshot is stale')
    assert.deepEqual(errors, [])
  } finally { releaseCatalog(); await browser?.close(); await control?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Control server browser keeps blocked and incomplete previews read-only without inventing changes', {
  category: 'harness', reason: 'The preview DOM must distinguish blocked, missing and real plan/impact data instead of treating unknowns as zero.', timeout: 60000,
}, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const { selectAntdOption } = await import('../../../../engineering/testing/browser.js')
  const root = await mkdtemp(join(tmpdir(), 'control-server-preview-browser-'))
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined, browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'teams.json'), controlAssets, baselineComponents: [] })
    const bootstrap = await fetch(`${control.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'fixture-admin-pass' }) })
    assert.equal(bootstrap.status, 201)
    browser = await launchTestBrowser(); const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }), errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/api/server-overview?view=current', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverCurrentFixture()) }))
    await page.route('**/api/releases/catalog', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverCatalogFixture()) }))
    await page.route('**/api/deployments/server-options', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverOptionsFixture()) }))
    let variant: 'blocked' | 'missing' | 'normal' = 'blocked', previewId = 'a'.repeat(64)
    const previewBodies: Array<{ targets: Array<{ componentId: string; version: string }> }> = []
    await page.route('**/api/deployments/preview', route => {
      previewBodies.push(route.request().postDataJSON())
      const preview = serverPreviewFixture(previewId)
      const body = variant === 'blocked' ? { ...preview, blockingReasons: ['dependency offline'] }
        : variant === 'missing' ? { ...preview, plan: undefined, impact: undefined } : {
          ...preview, impact: { ...preview.impact, clients: { ...preview.impact.clients, unavailable: 1, devices: [
            { nodeId: 'test-device', status: 'blocked', changes: [], reasons: ['consumer 依赖 service-a@1.x，目标版本 2.0.0'] },
          ] } },
        }
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) })
    })
    await page.goto(control.url)
    await page.locator('[name=username]').fill('admin'); await page.locator('[name=password]').fill('fixture-admin-pass'); await page.locator('#login-form button').click()
    await page.locator('[data-page=server]').click(); const serverRoot = page.locator('#control-server-root')
    await serverRoot.getByRole('tab', { name: '组件', exact: true }).click()
    await selectAntdOption(page, 'service-a 升级目标版本', '2.0.0')
    const rowPreview = serverRoot.getByRole('button', { name: 'service-a 预览版本变更', exact: true })
    await rowPreview.click(); const dialog = page.locator('.ant-modal').last()
    await dialog.getByText('存在阻塞原因，只能查看预览', { exact: true }).waitFor()
    await dialog.getByText('dependency offline', { exact: true }).waitFor()
    assert.equal(await dialog.getByRole('button', { name: '开始升级', exact: true }).isDisabled(), true)
    assert.equal(await dialog.getByRole('radio', { name: '独立执行', exact: true }).isDisabled(), true)
    await dialog.getByRole('button', { name: /关\s*闭/ }).click()

    variant = 'missing'; previewId = '1'.repeat(64); await rowPreview.click()
    await dialog.getByText('尚未形成可执行计划，且没有前置排队信息', { exact: true }).waitFor()
    await dialog.getByText('影响未知', { exact: true }).waitFor()
    const missingText = await dialog.innerText()
    assert.match(missingText, /—\s*版本变更/)
    assert.doesNotMatch(missingText, /0\s*版本变更/, 'a missing plan is unknown, not zero version changes')
    assert.match(missingText, /服务端未提供影响信息，不能按零变更处理/)
    assert.equal(await dialog.getByRole('button', { name: '开始升级', exact: true }).isDisabled(), true)
    await dialog.getByRole('button', { name: /关\s*闭/ }).click()

    variant = 'normal'; previewId = '2'.repeat(64); await rowPreview.click()
    await dialog.locator('.control-version-flow-list').getByText('1.0.0 → 2.0.0', { exact: true }).waitFor()
    await dialog.getByText('查看受影响插件', { exact: true }).click()
    await assertLocatorInnerText(dialog, /在线 1 台，离线 0 台/)
    await assertLocatorInnerText(dialog, /consumer 依赖 service-a@1.x/)
    await page.setViewportSize({ width: 390, height: 844 })
    assert.ok(await dialog.locator('details').evaluate(element => element.scrollWidth <= element.clientWidth))
    await page.setViewportSize({ width: 1280, height: 900 })
    const normalText = await dialog.innerText()
    assert.match(normalText, /1\s*版本变更/, 'the count comes from changed entries in the frozen plan')
    assert.match(normalText, /含退役或启停变化/, 'the non-version enable change remains visible')
    assert.doesNotMatch(normalText, /影响未知/)
    assert.equal(await dialog.getByRole('button', { name: '开始升级', exact: true }).isEnabled(), true)
    assert.equal(await dialog.getByRole('radio', { name: '独立执行', exact: true }).isEnabled(), true)
    assert.deepEqual(previewBodies.map(body => body.targets), [[{ componentId: 'service-a', version: '2.0.0' }], [{ componentId: 'service-a', version: '2.0.0' }], [{ componentId: 'service-a', version: '2.0.0' }]])
    assert.deepEqual(errors, [])
  } finally { await browser?.close(); await control?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Control server browser reconciles an accepted start after a disconnected response', {
  category: 'harness', reason: 'An ambiguous start response must reconcile the same request exactly once and link to the accepted task.', timeout: 60000,
}, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const { selectAntdOption } = await import('../../../../engineering/testing/browser.js')
  const { fixtureRelease } = await import('../../../../engineering/tests/support/release/main-candidate.js')
  const { businessRuntimeIdentity } = await import('../../../../engineering/tests/support/release/business-runtime-identity.js')
  const { sha256 } = await import('../../../../engineering/release/src/releases.js')
  const { createArtifactArchive } = await import('../../../../engineering/tests/support/release/artifact-archive.js')
  const root = await mkdtemp(join(tmpdir(), 'control-server-start-browser-')), archive = await createArtifactArchive(join(root, 'archive'))
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined, browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    const artifact = Buffer.from('fixture service artifact')
    const release = fixtureRelease('service-a', '2.0.0', [], { sha256: sha256(artifact), size: artifact.length })
    const catalog = { schemaVersion: 2 as const, revision: 'f'.repeat(64), releases: { [release.componentId]: { [release.version]: release } }, combinations: {}, bootstrap: {}, platform: {}, features: {} }
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'teams.json'), controlAssets, baselineComponents: [],
      businessRuntime: businessRuntimeIdentity('1.0.0', 'b'.repeat(64)), localReleaseSource: { catalog: async () => catalog, artifact: async () => artifact }, deploymentPrepareTimeoutMs: 0, ...archive.options })
    const bootstrap = await fetch(`${control.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'fixture-admin-pass' }) })
    assert.equal(bootstrap.status, 201)
    browser = await launchTestBrowser(); const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }), errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/api/server-overview?view=current', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverCurrentFixture()) }))
    await page.route('**/api/releases/catalog', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverCatalogFixture()) }))
    await page.route('**/api/deployments/server-options', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverOptionsFixture()) }))
    let startPosts = 0, startBody: { policy?: string } | undefined, startRequestId = '', upstreamStatus = 0, upstreamBody = ''
    let upstreamDoneResolve!: () => void
    const upstreamDone = new Promise<void>(resolve => { upstreamDoneResolve = resolve })
    const reconciliationPaths: string[] = [], reconciliationStatuses: number[] = []
    page.on('response', response => { if (/^\/api\/deployments\/[a-f0-9]{64}\/(status|record)$/.test(new URL(response.url()).pathname)) reconciliationStatuses.push(response.status()) })
    await page.route('**/api/deployments/*/start', async route => {
      startPosts++; startBody = route.request().postDataJSON(); startRequestId = new URL(route.request().url()).pathname.split('/')[3]!
      try {
        const upstream = await route.fetch(); upstreamStatus = upstream.status(); upstreamBody = await upstream.text()
      } finally {
        try { await route.abort('connectionreset') } finally { upstreamDoneResolve() }
      }
    })
    await page.route('**/api/deployments/*/status', route => {
      reconciliationPaths.push(new URL(route.request().url()).pathname)
      return route.continue()
    })
    await page.route('**/api/deployments/*/record', route => {
      reconciliationPaths.push(new URL(route.request().url()).pathname)
      return route.continue()
    })
    await page.goto(control.url)
    await page.locator('[name=username]').fill('admin'); await page.locator('[name=password]').fill('fixture-admin-pass'); await page.locator('#login-form button').click()
    await page.locator('[data-page=server]').click(); const serverRoot = page.locator('#control-server-root')
    await serverRoot.getByRole('tab', { name: '组件', exact: true }).click(); await selectAntdOption(page, 'service-a 升级目标版本', '2.0.0')
    const previewResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/deployments/preview' && response.request().method() === 'POST')
    await serverRoot.getByRole('button', { name: 'service-a 预览版本变更', exact: true }).click()
    const createdPreview = await previewResponse, createdBody = await createdPreview.json() as { plan?: unknown; blockingReasons?: string[] }
    assert.equal(createdPreview.status(), 201, JSON.stringify(createdBody))
    assert.ok(createdBody.plan, `the real preview must be executable: ${JSON.stringify(createdBody)}`)
    assert.equal(createdBody.blockingReasons?.length ?? 0, 0, JSON.stringify(createdBody.blockingReasons))
    const dialog = page.locator('.ant-modal').last(); await dialog.getByRole('button', { name: '开始升级', exact: true }).waitFor()
    await dialog.getByRole('button', { name: '开始升级', exact: true }).click()
    await upstreamDone
    assert.equal(upstreamStatus, 200, `the real Control start response was ${upstreamStatus}: ${upstreamBody}`)
    await dialog.getByText(/部署请求已受理，任务 ID：/).waitFor()
    assert.match(startRequestId, /^[a-f0-9]{64}$/)
    assert.deepEqual(reconciliationStatuses.sort(), [200, 200])
    assert.deepEqual(reconciliationPaths.sort(), [`/api/deployments/${startRequestId}/record`, `/api/deployments/${startRequestId}/status`])
    assert.equal(startPosts, 1, 'the disconnected start is never automatically posted again')
    assert.deepEqual(startBody, { policy: 'independent' })
    assert.equal(await dialog.getByRole('button', { name: '开始升级', exact: true }).isDisabled(), true)
    const detailResponse = page.waitForResponse(response => /^\/api\/deployments\/[a-f0-9]{64}\/detail$/.test(new URL(response.url()).pathname))
    await dialog.getByRole('button', { name: '查看本次任务', exact: true }).click()
    const acceptedDetail = await detailResponse; assert.equal(acceptedDetail.status(), 200)
    const detailBody = await acceptedDetail.json() as { summary: { id: string; requestId: string } }
    const detail = page.locator('.ant-modal').last(); await detail.locator('.control-task-detail').waitFor()
    const location = new URL(page.url())
    assert.equal(location.searchParams.get('view'), 'server'); assert.equal(location.searchParams.get('tab'), 'deployment')
    assert.equal(detailBody.summary.requestId, startRequestId)
    assert.equal(location.searchParams.get('deploymentId'), detailBody.summary.id)
    assert.equal(startPosts, 1, 'opening the accepted task does not retry the start POST')
    assert.deepEqual(errors, [])
  } finally { await browser?.close(); await control?.close(); await archive.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Control server browser rejects malformed and conflicting start responses without retrying', {
  category: 'harness', reason: 'Malformed 2xx and conflict responses must not be rendered as accepted or trigger a direct second POST.', timeout: 60000,
}, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const { selectAntdOption } = await import('../../../../engineering/testing/browser.js')
  const root = await mkdtemp(join(tmpdir(), 'control-server-start-errors-browser-'))
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined, browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'teams.json'), controlAssets, baselineComponents: [] })
    const bootstrap = await fetch(`${control.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'fixture-admin-pass' }) })
    assert.equal(bootstrap.status, 201)
    browser = await launchTestBrowser(); const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }), errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/api/server-overview?view=current', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverCurrentFixture()) }))
    await page.route('**/api/releases/catalog', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverCatalogFixture()) }))
    await page.route('**/api/deployments/server-options', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverOptionsFixture()) }))
    const malformedId = '1'.repeat(64), conflictId = '2'.repeat(64), uncertainConflictId = '4'.repeat(64); let activeId = malformedId
    let malformedPosts = 0, conflictPosts = 0, uncertainConflictPosts = 0, malformedAuthorized = false
    const previewRequests: string[] = []
    await page.route('**/api/deployments/preview', route => {
      previewRequests.push(activeId)
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverPreviewFixture(activeId)) })
    })
    await page.route('**/api/deployments/*/start', route => {
      const id = new URL(route.request().url()).pathname.split('/')[3]
      if (id === malformedId) { malformedPosts++; return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(serverPreviewFixture(malformedId)) }) }
      if (id === conflictId) { conflictPosts++; return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: '部署请求冲突：catalog revision changed' }) }) }
      if (id === uncertainConflictId) { uncertainConflictPosts++; return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: '部署请求已按另一执行方式授权' }) }) }
      return route.abort('failed')
    })
    await page.route('**/api/deployments/*/status', route => {
      const id = new URL(route.request().url()).pathname.split('/')[3]!
      if (id === uncertainConflictId) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'status temporarily unavailable' }) })
      const preview = serverPreviewFixture(id), authorized = id === malformedId && malformedAuthorized
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ preview: { id, createdBy: preview.createdBy, createdAt: preview.createdAt,
        ...(authorized ? { authorizedAt: '2026-01-01T00:01:00.000Z', childPlanId: preview.plan.id } : {}) }, execution: null }) })
    })
    await page.route('**/api/deployments/*/record', route => {
      const id = new URL(route.request().url()).pathname.split('/')[3]!, authorized = id === malformedId && malformedAuthorized || id === uncertainConflictId
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ preview: { ...serverPreviewFixture(id),
        ...(authorized ? { authorizedAt: '2026-01-01T00:01:00.000Z', childPlanId: serverPreviewFixture(id).plan.id } : {}) }, execution: null }) })
    })
    await page.goto(control.url)
    await page.locator('[name=username]').fill('admin'); await page.locator('[name=password]').fill('fixture-admin-pass'); await page.locator('#login-form button').click()
    await page.locator('[data-page=server]').click(); const serverRoot = page.locator('#control-server-root')
    await serverRoot.getByRole('tab', { name: '组件', exact: true }).click(); await selectAntdOption(page, 'service-a 升级目标版本', '2.0.0')
    const rowPreview = serverRoot.getByRole('button', { name: 'service-a 预览版本变更', exact: true }), dialog = page.locator('.ant-modal').last()
    await rowPreview.click(); await dialog.getByRole('button', { name: '开始升级', exact: true }).click()
    await dialog.getByText(/对账尚未发现授权或执行任务/).waitFor()
    assert.doesNotMatch(await dialog.innerText(), /部署请求已受理/, 'a 2xx without authorization is not success')
    assert.equal(malformedPosts, 1, 'an invalid 2xx is reconciled without an automatic retry')
    assert.equal(conflictPosts, 0)
    await dialog.getByRole('button', { name: /关\s*闭/ }).click()
    malformedAuthorized = true
    const recovered = serverRoot.locator('.ant-alert').filter({ hasText: '有尚未确认结果的部署请求' })
    await recovered.getByRole('button', { name: '查询原请求', exact: true }).click()
    await dialog.getByText(/部署请求已受理，任务 ID：/).waitFor()
    await dialog.getByRole('button', { name: /关\s*闭/ }).click()
    assert.equal(malformedPosts, 1, 'recovering the malformed request uses reads rather than another start')

    await page.locator('[data-page=clients]').click(); await page.locator('#control-clients-root').waitFor()
    await page.locator('[data-page=server]').click(); await serverRoot.getByRole('tab', { name: '组件', exact: true }).click()
    await selectAntdOption(page, 'service-a 升级目标版本', '2.0.0')
    activeId = conflictId; await rowPreview.click(); await dialog.getByRole('button', { name: '开始升级', exact: true }).click()
    await dialog.getByText(/对账尚未发现授权或执行任务/).waitFor()
    assert.equal(conflictPosts, 1, 'a 409 is not directly retried')
    assert.equal(malformedPosts, 1)
    await assertLocatorInnerText(dialog, /部署请求冲突|catalog revision changed/, 'the final reconciliation UI retains the conflict reason')
    assert.doesNotMatch(await dialog.innerText(), /部署请求已受理/)
    await dialog.getByRole('button', { name: /关\s*闭/ }).click()
    await page.reload()
    const conflictRecovery = serverRoot.locator('.ant-alert').filter({ hasText: '有尚未确认结果的部署请求' })
    await conflictRecovery.getByRole('button', { name: '查询原请求', exact: true }).click()
    await dialog.getByText(/部署请求冲突：catalog revision changed|部署请求冲突：部署请求冲突：catalog revision changed/).first().waitFor()
    await dialog.getByRole('button', { name: /关\s*闭/ }).click()
    await serverRoot.getByRole('tab', { name: '组件', exact: true }).click()
    await selectAntdOption(page, 'service-a 升级目标版本', '2.0.0')
    await rowPreview.click()
    await dialog.getByRole('button', { name: '开始升级', exact: true }).waitFor()
    assert.equal(conflictPosts, 1, 'a restored conflict permits a fresh preview without reposting the original request')
    assert.equal(malformedPosts, 1)

    await dialog.getByRole('button', { name: /关\s*闭/ }).click()
    activeId = uncertainConflictId
    await rowPreview.click(); await dialog.getByRole('button', { name: '开始升级', exact: true }).click()
    await dialog.getByText(/结果仍待确认：/).waitFor()
    assert.equal(uncertainConflictPosts, 1)
    await dialog.getByRole('button', { name: /关\s*闭/ }).click()
    const previewsBeforeBlockedAttempt = previewRequests.length
    await rowPreview.click()
    const persistedRequestId = await page.evaluate(() => {
      for (let index = 0; index < sessionStorage.length; index++) {
        const key = sessionStorage.key(index)
        if (!key?.startsWith('icode-control:server-start:')) continue
        const value = sessionStorage.getItem(key)
        return value ? (JSON.parse(value) as { attempt: { requestId: string } }).attempt.requestId : undefined
      }
      return undefined
    })
    assert.equal(persistedRequestId, uncertainConflictId, 'failed reconciliation must not clear the durable start fence')
    await page.locator('.ant-message').getByText('上一个部署请求仍在确认结果，请先完成状态查询', { exact: true }).waitFor()
    assert.equal(previewRequests.length, previewsBeforeBlockedAttempt, 'an unresolved conflict cannot open another preview')
    assert.equal(uncertainConflictPosts, 1, 'the possibly authorized request is never reposted')
    assert.deepEqual(errors, [])
  } finally { await browser?.close(); await control?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Control server browser restores exact component targets and tab history', {
  category: 'harness', reason: 'Server deep links own their tab and context in the real URL, including browser history and session restore.', timeout: 60000,
}, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'control-server-navigation-browser-'))
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined, browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'teams.json'), controlAssets, baselineComponents: [] })
    const bootstrap = await fetch(`${control.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'fixture-admin-pass' }) })
    assert.equal(bootstrap.status, 201)
    browser = await launchTestBrowser(); const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }), errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/api/server-overview?view=current', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverCurrentFixture()) }))
    await page.route('**/api/releases/catalog', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverCatalogFixture()) }))
    await page.route('**/api/deployments/server-options', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverOptionsFixture()) }))
    await page.goto(`${control.url}/?view=server&tab=components&componentId=service-a&targetVersion=2.0.0`)
    await page.locator('[name=username]').fill('admin'); await page.locator('[name=password]').fill('fixture-admin-pass'); await page.locator('#login-form button').click()
    const serverRoot = page.locator('#control-server-root'); await serverRoot.waitFor()
    const waitForLocation = async (tab: string, target = false) => {
      await page.waitForFunction(({ tab, target }) => {
        const query = new URL(location.href).searchParams
        const selected = document.querySelector('#control-server-root [role=tab][aria-selected=true]')?.getAttribute('id')
        return query.get('view') === 'server' && query.get('tab') === tab && selected?.endsWith(`-tab-${tab}`)
          && query.get('componentId') === (target ? 'service-a' : null) && query.get('targetVersion') === (target ? '2.0.0' : null)
          && !query.has('traceId') && !query.has('deploymentId')
      }, { tab, target })
    }
    await waitForLocation('components', true)
    await serverRoot.getByText('已定位 service-a@2.0.0', { exact: true }).waitFor()
    const targetValue = serverRoot.locator('.ant-select-content[title="2.0.0"]')
    await targetValue.waitFor()
    await assertLocatorInnerText(targetValue, '2.0.0', { trim: true, message: 'the deep link selects 2.0.0 instead of the available default 3.0.0' })
    const focusedRow = serverRoot.locator('tr.control-component-row-focused')
    assert.equal(await focusedRow.count(), 1); await assertLocatorInnerText(focusedRow, /service-a/)

    for (const [name, tab] of [['日志', 'logs'], ['Trace', 'traces'], ['部署任务', 'deployment']] as const) {
      await serverRoot.getByRole('tab', { name, exact: true }).click(); await waitForLocation(tab)
    }
    await page.goBack(); await waitForLocation('traces')
    await page.goBack(); await waitForLocation('logs')
    await page.goBack(); await waitForLocation('components', true)
    await assertLocatorInnerText(targetValue, '2.0.0', { trim: true, message: 'back restores both the component tab and exact target selection' })
    await page.goForward(); await waitForLocation('logs')
    await page.goForward(); await waitForLocation('traces')
    await page.goForward(); await waitForLocation('deployment')
    assert.deepEqual(errors, [])
  } finally { await browser?.close(); await control?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Control server browser paginates 45 active tasks and exposes durable errors', {
  category: 'harness', reason: 'Server-side active pagination and durable task diagnostics must survive the real overview/detail DOM path.', timeout: 60000,
}, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'control-server-tasks-browser-'))
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined, browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'teams.json'), controlAssets, baselineComponents: [] })
    const bootstrap = await fetch(`${control.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'fixture-admin-pass' }) })
    assert.equal(bootstrap.status, 201)
    browser = await launchTestBrowser(); const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }), errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    const activeQueries: URL[] = []
    await page.route('**/api/deployments/overview?**', route => {
      const url = new URL(route.request().url()), activePage = Number(url.searchParams.get('activePage') ?? '1'); activeQueries.push(url)
      const first = (activePage - 1) * 20 + 1, count = Math.max(0, Math.min(20, 45 - first + 1))
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        active: Array.from({ length: count }, (_, index) => serverTaskFixture(first + index)), activePage, activeCount: 45, recent: null,
        history: { total: 0, page: 1, pageSize: 20, items: [] },
      }) })
    })
    const task = serverTaskFixture(21)
    await page.route(`**/api/deployments/${task.id}/detail?**`, route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      summary: task, warnings: [], warningTotal: 0, devices: { total: 0, page: 1, pageSize: 20, items: [] },
    }) }))
    await page.goto(control.url)
    await page.locator('[name=username]').fill('admin'); await page.locator('[name=password]').fill('fixture-admin-pass'); await page.locator('#login-form button').click()
    await page.locator('[data-page=server]').click(); const serverRoot = page.locator('#control-server-root')
    await serverRoot.getByRole('tab', { name: '部署任务', exact: true }).click()
    const current = serverRoot.locator('.ant-card').filter({ hasText: '当前部署与最近结果' })
    await current.getByText('活动任务 01', { exact: true }).waitFor(); await current.getByText('共 45 个活动任务', { exact: true }).waitFor()
    assert.equal(await current.locator('.control-task-list .ant-card').count(), 20)
    assert.equal(await current.getByText('活动任务 21', { exact: true }).count(), 0)
    const secondPage = page.waitForResponse(response => response.url().includes('/api/deployments/overview?') && new URL(response.url()).searchParams.get('activePage') === '2')
    await current.locator('.ant-pagination-item[title="2"]').click(); assert.equal((await secondPage).status(), 200)
    await current.getByText('活动任务 21', { exact: true }).waitFor(); await current.getByText('活动任务 40', { exact: true }).waitFor()
    assert.equal(await current.locator('.control-task-list .ant-card').count(), 20)
    assert.equal(await current.getByText('活动任务 01', { exact: true }).count(), 0)
    await current.getByText('共 45 个活动任务', { exact: true }).waitFor()
    assert.equal(activeQueries.filter(url => url.searchParams.get('activePage') === '2').length, 1, 'one pagination action issues exactly one server request')

    await current.getByRole('button', { name: '活动任务 21 查看详情', exact: true }).click()
    const detail = page.locator('.ant-modal').last(); await detail.getByText('活动任务 21', { exact: true }).waitFor()
    await detail.locator('.control-task-detail .ant-alert').filter({ hasText: 'current fixture failure' }).waitFor()
    const history = detail.locator('.control-task-errors'); await history.getByText('older fixture failure', { exact: true }).waitFor()
    await assertLocatorInnerText(history, /未解决[\s\S]*current fixture failure/)
    await assertLocatorInnerText(history, /已解决[\s\S]*older fixture failure[\s\S]*receipt verified/)
    assert.deepEqual(errors, [])
  } finally { await browser?.close(); await control?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Control server browser reopens an unresolved start from its persistent page alert', {
  category: 'harness', reason: 'Reloading an unresolved start must retain owner-scoped recovery, block a second preview, refetch after acceptance and canonicalize a different execution ID.', timeout: 60000,
}, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const { selectAntdOption } = await import('../../../../engineering/testing/browser.js')
  const root = await mkdtemp(join(tmpdir(), 'control-server-unresolved-recovery-browser-'))
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined, browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  let releaseOverview: (() => void) | undefined
  try {
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'teams.json'), controlAssets, baselineComponents: [] })
    const bootstrap = await fetch(`${control.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'fixture-admin-pass' }) })
    assert.equal(bootstrap.status, 201)
    browser = await launchTestBrowser(); const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }), errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/api/server-overview?view=current', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverCurrentFixture()) }))
    await page.route('**/api/releases/catalog', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverCatalogFixture()) }))
    await page.route('**/api/deployments/server-options', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverOptionsFixture()) }))
    const previewId = '3'.repeat(64), planId = 'd'.repeat(64)
    let startPosts = 0, previewPosts = 0, statusReads = 0, recordReads = 0, authorized = false
    let holdOverview = false, observeInitialOverview = false
    let oldOverviewSeenResolve!: () => void, initialOverviewSeenResolve!: () => void
    const oldOverviewSeen = new Promise<void>(resolve => { oldOverviewSeenResolve = resolve })
    const initialOverviewSeen = new Promise<void>(resolve => { initialOverviewSeenResolve = resolve })
    await page.route('**/api/deployments/preview', route => {
      previewPosts++
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverPreviewFixture(previewId)) })
    })
    await page.route(`**/api/deployments/${previewId}/start`, route => {
      startPosts++
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(serverPreviewFixture(previewId)) })
    })
    const currentRecord = () => {
      const preview = serverPreviewFixture(previewId)
      return { ...preview, ...(authorized ? { authorizedAt: '2026-01-01T00:01:00.000Z', childPlanId: planId, switchPolicy: 'independent' } : {}) }
    }
    await page.route(`**/api/deployments/${previewId}/status`, route => {
      statusReads++
      const preview = currentRecord()
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        preview: { id: preview.id, createdBy: preview.createdBy, createdAt: preview.createdAt,
          ...(authorized ? { authorizedAt: preview.authorizedAt, childPlanId: preview.childPlanId } : {}) }, execution: null,
      }) })
    })
    await page.route(`**/api/deployments/${previewId}/record`, route => {
      recordReads++
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ preview: currentRecord(), execution: null }) })
    })
    const activeTask = { ...serverTaskFixture(31), id: planId, requestId: previewId, title: '原部署请求' }
    await page.route('**/api/deployments/overview?**', async route => {
      if (holdOverview) {
        holdOverview = false
        oldOverviewSeenResolve()
        await new Promise<void>(resolve => { releaseOverview = resolve })
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
          active: [], activePage: 1, activeCount: 0, recent: null, history: { total: 0, page: 1, pageSize: 20, items: [] },
        }) })
      }
      const response = { contentType: 'application/json', body: JSON.stringify({
        active: authorized ? [activeTask] : [], activePage: 1, activeCount: authorized ? 1 : 0, recent: null,
        history: { total: 0, page: 1, pageSize: 20, items: [] },
      }) }
      if (observeInitialOverview) {
        observeInitialOverview = false
        await route.fulfill(response)
        initialOverviewSeenResolve()
        return
      }
      return route.fulfill(response)
    })
    const detailIds: string[] = []
    await page.route('**/api/deployments/*/detail?**', route => {
      detailIds.push(new URL(route.request().url()).pathname.split('/')[3]!)
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        summary: activeTask, warnings: [], warningTotal: 0, devices: { total: 0, page: 1, pageSize: 20, items: [] },
      }) })
    })
    await page.goto(control.url)
    await page.locator('[name=username]').fill('admin'); await page.locator('[name=password]').fill('fixture-admin-pass'); await page.locator('#login-form button').click()
    await page.locator('[data-page=server]').click(); const serverRoot = page.locator('#control-server-root')
    await serverRoot.getByRole('tab', { name: '组件', exact: true }).click(); await selectAntdOption(page, 'service-a 升级目标版本', '2.0.0')
    await serverRoot.getByRole('button', { name: 'service-a 预览版本变更', exact: true }).click()
    const dialog = page.locator('.ant-modal').filter({ hasText: '部署预览' })
    await dialog.getByRole('button', { name: '开始升级', exact: true }).click()
    await dialog.getByText(/对账尚未发现授权或执行任务/).waitFor()
    assert.equal(startPosts, 1)
    assert.equal(statusReads, 1); assert.equal(recordReads, 1, 'even an invalid 2xx is reconciled through status and record')

    await dialog.getByRole('button', { name: /关\s*闭/ }).click(); await dialog.waitFor({ state: 'hidden' })
    let pendingAlert = serverRoot.locator('.ant-alert').filter({ hasText: '有尚未确认结果的部署请求' })
    await pendingAlert.waitFor(); await pendingAlert.getByRole('button', { name: '查询原请求', exact: true }).waitFor()
    assert.equal(new URL(page.url()).searchParams.get('view'), 'server', 'closing the modal does not leave the server page')
    assert.equal(startPosts, 1)

    observeInitialOverview = true
    await page.reload()
    await initialOverviewSeen
    pendingAlert = serverRoot.locator('.ant-alert').filter({ hasText: '有尚未确认结果的部署请求' })
    await pendingAlert.getByRole('button', { name: '查询原请求', exact: true }).waitFor()
    await serverRoot.getByRole('tab', { name: '组件', exact: true }).click()
    await serverRoot.getByRole('button', { name: 'service-a 预览版本变更', exact: true }).click()
    await page.locator('.ant-message').getByText('上一个部署请求仍在确认结果，请先完成状态查询', { exact: true }).waitFor()
    assert.equal(previewPosts, 1, 'a reload retains the unresolved fence and does not create a second preview')
    assert.equal(startPosts, 1)

    holdOverview = true
    await serverRoot.locator('.control-page-heading').getByRole('button', { name: '刷新状态', exact: true }).click()
    await oldOverviewSeen
    authorized = true
    await pendingAlert.getByRole('button', { name: '查询原请求', exact: true }).click()
    await dialog.getByText(`部署请求已受理，任务 ID：${planId}；执行结果以任务详情为准`, { exact: true }).waitFor()
    assert.equal(statusReads, 2); assert.equal(recordReads, 2, 'the restored page action reconciles both reads')
    assert.equal(startPosts, 1, 'recovering the unresolved request never sends a second start POST')
    assert.equal(new URL(page.url()).searchParams.get('tab'), 'deployment')
    const replayedOverview = page.waitForRequest(request => new URL(request.url()).pathname === '/api/deployments/overview', { timeout: 3000 }).catch(() => undefined)
    releaseOverview?.(); releaseOverview = undefined
    assert.ok(await replayedOverview, 'acceptance queues a fresh overview read behind the stale in-flight snapshot')
    await serverRoot.getByRole('tabpanel', { name: '部署任务' }).getByText('原部署请求', { exact: true }).waitFor()

    await page.reload()
    await page.locator('.ant-modal').last().locator('.control-task-detail').waitFor()
    assert.deepEqual(detailIds, [planId], 'a requestId deep link resolves details through the actual execution plan ID')
    assert.equal(new URL(page.url()).searchParams.get('deploymentId'), planId)
    assert.equal(startPosts, 1)
    assert.deepEqual(errors, [])
  } finally { releaseOverview?.(); await browser?.close(); await control?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Control server browser clears a Trace deep link without reusing its previous trace', {
  category: 'harness', reason: 'Same-tab removal of a traceId must query the node window instead of issuing another request for the stale initial Trace.', timeout: 60000,
}, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'control-server-trace-clear-browser-'))
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined, browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'teams.json'), controlAssets, baselineComponents: [] })
    const bootstrap = await fetch(`${control.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'fixture-admin-pass' }) })
    assert.equal(bootstrap.status, 201)
    browser = await launchTestBrowser(); const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }), errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    const traceA = 'A'.repeat(32), normalizedA = traceA.toLowerCase(), telemetryQueries: URL[] = []
    const traceB = 'B'.repeat(32), normalizedB = traceB.toLowerCase()
    const at = '2026-01-01T00:00:00.000Z'
    const exactLogs: string[] = []
    await page.route('**/health', route => route.fulfill({ json: { observationStorage: {
      evidenceGap: true, dropped: 0, queued: 0, duplicates: 0, evictedImportant: 12,
      saveFailures: 0, restoreFailures: 0, cleanupFailures: 0, readFailures: 0,
    } } }))
    await page.route('**/api/server-logs/query?**', route => {
      const traceId = new URL(route.request().url()).searchParams.get('traceId') ?? ''
      exactLogs.push(traceId)
      return route.fulfill({ json: {
        items: [{ seq: 1, at, level: 'error', process: 'service', componentId: 'project-management-server',
          pid: 25, message: '关联日志：项目工作区不可用', traceId }],
        total: 1, retained: 1, truncated: false, latestSeq: 1, observedAt: at, components: ['project-management-server'],
        completeness: { status: 'retained-logs-only', reason: 'retained logs' },
        health: { startedAt: at, lastReceivedAt: at, lastSavedAt: at, retained: 1, queued: 0, dropped: 0, evicted: 0,
          saveFailures: 0, restoreFailures: 0, gap: false },
      } })
    })
    let captureClear = false, clearResolve!: (url: URL) => void
    const clearRequest = new Promise<URL>(resolve => { clearResolve = resolve })
    await page.route('**/api/telemetry/query?**', route => {
      const url = new URL(route.request().url()); telemetryQueries.push(url)
      if (captureClear) { captureClear = false; clearResolve(url) }
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        records: url.searchParams.get('traceId') === normalizedB ? [
          { traceId: normalizedB, spanId: 'a'.repeat(16), name: 'generic failure', nodeId: 'server', componentId: 'business-host',
            version: '2.0.0', startedAt: at, endedAt: at, status: 'error', error: { type: 'Error', message: '包装层失败' } },
          { traceId: normalizedB, spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16), name: 'project.open', nodeId: 'server',
            componentId: 'project-management-server', version: '1.2.3', startedAt: at, endedAt: at, status: 'error',
            error: { type: 'WORKSPACE_UNAVAILABLE', message: '项目工作区不可用' } },
        ] : [], limit: Number(url.searchParams.get('limit') ?? 100), truncated: false,
        observedAt: '2026-01-01T00:00:00.000Z', completeness: 'unknown',
      }) })
    })
    const initialResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/telemetry/query')
    await page.goto(`${control.url}/?view=server&tab=traces&traceId=${traceA}`)
    await page.locator('[name=username]').fill('admin'); await page.locator('[name=password]').fill('fixture-admin-pass'); await page.locator('#login-form button').click()
    const initial = await initialResponse, serverRoot = page.locator('#control-server-root')
    await serverRoot.getByRole('textbox', { name: '诊断 ID', exact: true }).waitFor()
    await serverRoot.getByText('已找到日志，热存储未找到匹配的 Trace', { exact: true }).waitFor()
    await serverRoot.getByText('环境热存储已轮换 12 条重要记录，可按报错时间查归档', { exact: true }).waitFor()
    await serverRoot.getByRole('button', { name: '按日志时间查询归档' }).click()
    await serverRoot.getByText('所选时段的热存储和归档均未找到匹配的 Trace', { exact: true }).waitFor()
    assert.deepEqual(exactLogs, [normalizedA])
    assert.equal(new URL(initial.url()).searchParams.get('traceId'), normalizedA, `uppercase deep link must be normalized: ${new URL(initial.url()).pathname}${new URL(initial.url()).search}`)
    assert.equal(new URL(page.url()).searchParams.get('traceId'), normalizedA)

    captureClear = true
    await page.evaluate(() => {
      const next = new URL(location.href); next.searchParams.delete('traceId')
      history.pushState(null, '', `${next.pathname}${next.search}`)
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    const last = await clearRequest
    assert.equal(last.searchParams.get('traceId'), null, `the last telemetry request after clearing A must not reuse it; actual request: ${last.pathname}${last.search}`)
    assert.equal(last.searchParams.get('nodeId'), 'server', `the cleared deep link falls back to the server node: ${last.pathname}${last.search}`)
    assert.ok(last.searchParams.has('since') && last.searchParams.has('until'), `the node query restores its selected window: ${last.pathname}${last.search}`)
    assert.equal(new URL(page.url()).searchParams.has('traceId'), false)
    assert.equal(new URL(page.url()).searchParams.get('tab'), 'traces')
    assert.ok(telemetryQueries.length >= 2)

    await serverRoot.getByRole('textbox', { name: '诊断 ID', exact: true }).fill(`打开失败（诊断 ID：${traceB}）`)
    await serverRoot.getByRole('button', { name: /查\s*找\s*证\s*据/ }).click()
    const summary = serverRoot.locator('.ant-card').filter({ has: page.getByText('诊断结果', { exact: true }) })
    await summary.getByText('项目工作区不可用', { exact: true }).waitFor()
    await summary.getByText(/project-management-server@1.2.3.*WORKSPACE_UNAVAILABLE/).waitFor()
    await serverRoot.getByText('关联日志：项目工作区不可用', { exact: true }).waitFor()
    assert.equal(await summary.getByText('包装层失败', { exact: true }).count(), 0, 'a wrapper is not promoted to the observed source')
    assert.equal(new URL(page.url()).searchParams.get('traceId'), normalizedB)
    assert.deepEqual(exactLogs, [normalizedA, normalizedB])
    assert.deepEqual(errors, [])
  } finally { await browser?.close(); await control?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Control server browser restores an unauthorized preview as read-only and closes it with navigation', {
  category: 'harness', reason: 'A preview-only deploymentId deep link must restore the complete record without inventing execution authorization or surviving URL removal.', timeout: 60000,
}, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'control-server-preview-deep-link-browser-'))
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined, browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'teams.json'), controlAssets, baselineComponents: [] })
    const bootstrap = await fetch(`${control.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'fixture-admin-pass' }) })
    assert.equal(bootstrap.status, 201)
    browser = await launchTestBrowser(); const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }), errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/api/server-overview?view=current', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverCurrentFixture()) }))
    await page.route('**/api/releases/catalog', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverCatalogFixture()) }))
    await page.route('**/api/deployments/server-options', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverOptionsFixture()) }))
    const previewId = '4'.repeat(64); let startPosts = 0, recordReads = 0
    await page.route(`**/api/deployments/${previewId}/record`, route => {
      recordReads++
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ preview: serverPreviewFixture(previewId), execution: null }) })
    })
    await page.route(`**/api/deployments/${previewId}/start`, route => { startPosts++; return route.abort('failed') })
    await page.goto(`${control.url}/?view=server&tab=deployment&deploymentId=${previewId}`)
    await page.locator('[name=username]').fill('admin'); await page.locator('[name=password]').fill('fixture-admin-pass'); await page.locator('#login-form button').click()
    const dialog = page.locator('.ant-modal').filter({ hasText: '部署预览' })
    await dialog.getByText('历史预览只读恢复；原执行策略不可推断，请重新生成预览以部署', { exact: true }).waitFor()
    await dialog.locator('.control-version-flow-list').getByText('1.0.0 → 2.0.0', { exact: true }).waitFor()
    assert.equal(await dialog.getByRole('button', { name: '开始升级', exact: true }).isDisabled(), true)
    assert.equal(await dialog.getByRole('radio', { name: '独立执行', exact: true }).isDisabled(), true)
    assert.equal(await dialog.getByRole('radio', { name: '手动确认切换', exact: true }).isDisabled(), true)
    assert.equal(recordReads, 1)

    await page.evaluate(() => {
      const next = new URL(location.href); next.searchParams.delete('deploymentId')
      history.pushState(null, '', `${next.pathname}${next.search}`)
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(new URL(page.url()).searchParams.has('deploymentId'), false)

    const restoredRecord = page.waitForResponse(response => new URL(response.url()).pathname === `/api/deployments/${previewId}/record`)
    await page.goBack(); assert.equal((await restoredRecord).status(), 200)
    await dialog.getByText('历史预览只读恢复；原执行策略不可推断，请重新生成预览以部署', { exact: true }).waitFor()
    await page.evaluate(() => {
      const next = new URL(location.href); next.searchParams.set('tab', 'components'); next.searchParams.delete('deploymentId')
      history.pushState(null, '', `${next.pathname}${next.search}`)
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(new URL(page.url()).searchParams.get('tab'), 'components')
    assert.equal(new URL(page.url()).searchParams.has('deploymentId'), false)
    assert.equal(startPosts, 0, 'restoring a historical preview cannot authorize a start')
    assert.deepEqual(errors, [])
  } finally { await browser?.close(); await control?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Control server browser keeps recent tasks honest during health failures and focuses alert targets', {
  category: 'harness', reason: 'A recent task beside an unknown health state must not claim no anomalies, and alert navigation must retain only the clicked component target.', timeout: 60000,
}, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'control-server-anomaly-focus-browser-'))
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined, browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'teams.json'), controlAssets, baselineComponents: [] })
    const bootstrap = await fetch(`${control.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'fixture-admin-pass' }) })
    assert.equal(bootstrap.status, 201)
    browser = await launchTestBrowser(); const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }), errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    let currentFailed = true
    await page.route('**/api/server-overview?view=current', route => currentFailed
      ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'current components unavailable' }) })
      : route.fulfill({ contentType: 'application/json', body: JSON.stringify({ components: [
        { id: 'service-a', type: 'feature', version: '1.0.0', health: 'critical', lastError: 'service-a failed' },
        { id: 'service-b', type: 'feature', version: '1.0.0', health: 'healthy' },
      ] }) }))
    const catalog = serverCatalogFixture()
    catalog.releases.push(serverReleaseFixture('service-b', '1.0.0'), serverReleaseFixture('service-b', '2.0.0'))
    await page.route('**/api/releases/catalog', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(catalog) }))
    await page.route('**/api/deployments/server-options', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify([
      ...serverOptionsFixture(), { componentId: 'service-b', currentVersion: '1.0.0', targetVersion: '2.0.0', status: 'blocked', reason: 'blocked fixture' },
    ]) }))
    const recentBase = serverTaskFixture(1), recent = {
      ...recentBase, title: '最近失败任务', active: false, outcome: 'failed', server: { phase: 'failed', changed: true },
      targets: { ...recentBase.targets, running: 0, failed: 1 },
    }
    await page.route('**/api/deployments/overview?**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      active: [], activePage: 1, activeCount: 0, recent, history: { total: 0, page: 1, pageSize: 20, items: [] },
    }) }))
    await page.goto(`${control.url}/?view=server`)
    await page.locator('[name=username]').fill('admin'); await page.locator('[name=password]').fill('fixture-admin-pass'); await page.locator('#login-form button').click()
    const serverRoot = page.locator('#control-server-root'); await serverRoot.waitFor()
    const anomalyPanel = serverRoot.locator('.control-panel').filter({ hasText: '活动异常与变更' })
    await anomalyPanel.getByText('最近失败任务', { exact: true }).waitFor()
    await anomalyPanel.getByText('异常状态未知或部分数据未更新', { exact: true }).waitFor()
    assert.equal(await anomalyPanel.getByText('当前无活动异常', { exact: true }).count(), 0)

    currentFailed = false
    const currentResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/server-overview' && new URL(response.url()).searchParams.get('view') === 'current')
    await serverRoot.locator('.control-page-heading').getByRole('button', { name: /刷\s*新/ }).click()
    assert.equal((await currentResponse).status(), 200)
    await anomalyPanel.getByRole('button', { name: '组件运行异常：查看异常组件', exact: true }).click()
    const componentRows = serverRoot.locator('.ant-card').filter({ hasText: '服务端组件' }).last().locator('.ant-table-row')
    await componentRows.first().waitFor()
    assert.equal(await componentRows.count(), 1, 'the unhealthy alert shows only its own component')
    await assertLocatorInnerText(componentRows.first(), /service-a/); assert.doesNotMatch(await componentRows.first().innerText(), /service-b/)

    await serverRoot.getByRole('tab', { name: '概览', exact: true }).click()
    await anomalyPanel.getByRole('button', { name: '升级目标受阻：查看异常组件', exact: true }).click()
    await componentRows.first().waitFor()
    assert.equal(await componentRows.count(), 1, 'the blocked alert replaces rather than broadens the previous target')
    await assertLocatorInnerText(componentRows.first(), /service-b/); assert.doesNotMatch(await componentRows.first().innerText(), /service-a/)
    assert.deepEqual(errors, [])
  } finally { await browser?.close(); await control?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('diagnostic evidence distinguishes an unknown ID from a retained failure in the shipped Control UI', {
  category: 'trace-contract', reason: 'Exercise production HTTP recording, authenticated lookup and browser rendering without fabricated events.', timeout: 60000,
}, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'control-evidence-'))
  const unexpected = async (): Promise<never> => { throw new Error('Business Host disconnected') }
  const app = await createTeamsServer({
    dataFile: join(root, 'state.json'), controlAssets, environmentPlugins: { defaults: [], disabled: [], config: {} },
    businessRuntime: {
      identity: async () => ({ componentId: 'business-host', version: '1.0.0', sha256: 'a'.repeat(64) }),
      tools: unexpected, components: () => [], revision: unexpected, operation: unexpected, executeOperation: unexpected,
      apply: unexpected, rollback: unexpected, disable: unexpected, close: async () => {},
    },
  })
  let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    const credentials = { username: 'evidence-owner', password: 'correct-horse-password' }
    const session = await (await fetch(app.url + '/api/admin/bootstrap', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials),
    })).json()
    const headers = { authorization: 'Bearer ' + session.accessToken }
    const id = crypto.randomUUID().replaceAll('-', '')
    const failed = await fetch(app.url + '/api/server-tools', { headers: { ...headers, traceparent: '00-' + id + '-1111111111111111-01' } })
    assert.equal(failed.status, 500)
    await failed.text()
    await app.flushTrace()
    const lookup = app.url + '/api/evidence/problem-report?diagnosisId='
    assert.equal((await fetch(lookup + id)).status, 401)
    const unknown = crypto.randomUUID()
    const missing = await (await fetch(lookup + unknown, { headers })).json()
    assert.equal(missing.evidence.status, 'not-found')
    const report = await (await fetch(lookup + id, { headers })).json()
    assert.equal(report.evidence.status, 'errors')
    assert.equal(report.evidence.firstFailure.name, 'control.http.request')
    assert.equal(report.evidence.firstFailure.traceId, id)
    browser = await launchTestBrowser()
    const page = await browser.newPage({ viewport: { width: 390, height: 850 } })
    await page.goto(app.url)
    await page.locator('[name=username]').fill(credentials.username)
    await page.locator('[name=password]').fill(credentials.password)
    await page.locator('#login-form button').click()
    await page.locator('[data-page=diagnostics]').click()
    const input = page.getByLabel('按诊断 ID 查询')
    await page.getByRole('button', { name: '功能完成率' }).click()
    await page.getByText('账号登录', { exact: true }).first().waitFor()
    await page.getByText('暂无样本', { exact: true }).first().waitFor()
    await page.getByRole('button', { name: '观测健康' }).click()
    await page.getByText('未发现观测链路异常', { exact: true }).waitFor()
    await page.getByText('业务结果确认率', { exact: true }).waitFor()
    await page.getByRole('button', { name: '历史趋势' }).click()
    await page.getByText('该窗口没有功能历史样本', { exact: true }).waitFor()
    await page.screenshot({ path: 'coverage/features-390.png', fullPage: true })
    await input.fill(unknown)
    await page.getByText('未找到该 ID 的留存证据', { exact: false }).first().waitFor()
    await input.fill('操作失败（诊断 ID：' + id + '）')
    await page.getByText('首个失败步骤', { exact: false }).first().waitFor()
    const failure = page.getByText('control.http.request · HTTP 500', { exact: true }).first()
    await failure.waitFor()
    assert.ok(await failure.evaluate(element => element.scrollWidth <= element.clientWidth + 1))
    await page.screenshot({ path: 'coverage/evidence-390.png', fullPage: true })
    await page.setViewportSize({ width: 1440, height: 950 })
    await input.clear()
    await page.getByText('账号登录', { exact: true }).first().waitFor()
    await page.screenshot({ path: 'coverage/features-desktop.png', fullPage: true })
  } finally { await browser?.close(); await app.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('version quality keeps its comparison selectors when the same version is picked on both sides', {
  category: 'trace-contract', reason: 'The version comparison must warn about an identical pair instead of unmounting the whole block.', timeout: 60000,
}, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const { openAntdSelectDropdown, waitForAntdSelectDropdownHidden } = await import('../../../../engineering/testing/browser.js')
  const root = await mkdtemp(join(tmpdir(), 'control-version-quality-'))
  const unexpected = async (): Promise<never> => { throw new Error('Business Host disconnected') }
  const app = await createTeamsServer({
    dataFile: join(root, 'state.json'), controlAssets, environmentPlugins: { defaults: [], disabled: [], config: {} },
    businessRuntime: {
      identity: async () => ({ componentId: 'business-host', version: '1.0.0', sha256: 'a'.repeat(64) }),
      tools: unexpected, components: () => [], revision: unexpected, operation: unexpected, executeOperation: unexpected,
      apply: unexpected, rollback: unexpected, disable: unexpected, close: async () => {},
    },
  })
  let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    const credentials = { username: 'quality-owner', password: 'correct-horse-password' }
    const session = await (await fetch(app.url + '/api/admin/bootstrap', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials),
    })).json()
    browser = await launchTestBrowser()
    const page = await browser.newPage({ viewport: { width: 1440, height: 950 } })
    const since = new Date(Date.now() - 24 * 3600_000).toISOString(), until = new Date().toISOString()
    const version = (value: string, observed: number, completed: number) => ({
      featureId: 'feature-x', componentId: 'client-core', version: value, firstObservedAt: since, lastObservedAt: until,
      observed, confirmed: observed, outcomes: { completed, failed: observed - completed, recovered: 0, pending: 0, unmatched: 0 },
      completionRate: completed / observed, confirmationRate: 1, durationMs: null, evidence: 'retained',
    })
    await page.route('**/api/diagnostics/version-quality?**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      resolution: '1h', bucketWidthMs: 3600000, windowStart: since, windowEnd: until, generatedAt: until, scope: {},
      versions: [version('1.0.0', 10, 9), version('1.1.0', 10, 8), version('1.2.0', 10, 10)],
      evidence: { rawOldestAt: since, rawNewestAt: until }, completeness: { status: 'projected-history', reason: 'projected', gaps: [] },
    }) }))
    await page.route('**/api/diagnostics/version-comparison?**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      resolution: '1h', bucketWidthMs: 3600000, windowStart: since, windowEnd: until, generatedAt: until, scope: {},
      baselineVersion: '1.1.0', candidateVersion: '1.2.0', comparable: true, thresholds: { minSample: 50, confirmationRate: 0.95 },
      rows: [], evidence: { rawOldestAt: since, rawNewestAt: until },
      completeness: { status: 'projected-history', reason: 'projected', gaps: [] },
    }) }))
    await page.goto(app.url)
    await page.locator('[name=username]').fill(credentials.username)
    await page.locator('[name=password]').fill(credentials.password)
    await page.locator('#login-form button').click()
    await page.locator('[data-page=versions]').click()
    const versionsRoot = page.locator('#control-versions-root')
    await versionsRoot.getByRole('tab', { name: '客户端' }).waitFor()
    await versionsRoot.getByRole('tab', { name: '服务端' }).click()
    const panel = versionsRoot.getByRole('tabpanel', { name: '服务端' })
    await panel.getByText('运行质量 · 最近 24 小时', { exact: true }).waitFor()
    await panel.getByText('30 次业务观测', { exact: true }).waitFor()
    await panel.getByLabel('旧版本', { exact: true }).waitFor()
    await panel.getByLabel('新版本', { exact: true }).waitFor()
    const pick = async (label: string, option: string) => {
      const dropdown = await openAntdSelectDropdown(page, panel.getByLabel(label, { exact: true }))
      await dropdown.getByText(option, { exact: true }).filter({ visible: true }).first().click()
      await waitForAntdSelectDropdownHidden(page)
    }
    await pick('新版本', '1.1.0')
    await panel.getByText('请选择两个不同版本进行对比', { exact: true }).waitFor()
    await assertLocatorCount(panel.getByLabel('旧版本', { exact: true }), 1, 'picking the same version keeps the selectors instead of unmounting the block')
    await assertLocatorCount(panel.getByLabel('新版本', { exact: true }), 1)
    await pick('旧版本', '1.0.0')
    await panel.getByText('请选择两个不同版本进行对比', { exact: true }).waitFor({ state: 'hidden' })
    await assertLocatorCount(panel.getByLabel('旧版本', { exact: true }), 1)
    await panel.getByText('所选版本没有可对比的功能样本', { exact: true }).waitFor()
  } finally { await browser?.close(); await app.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('diagnostic evidence bounds feature analysis and leaves management available after rejected queries', {
  category: 'trace-contract', reason: 'Exercise authenticated window limits and deployed feature coverage through the production Control router.', timeout: 90000,
}, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'control-feature-window-'))
  const app = await createTeamsServer({ dataFile: join(root, 'state.json'), controlAssets, businessToken: 'business-evidence',
    environmentPlugins: { defaults: [], disabled: [], config: {} } })
  try {
    const session = await (await fetch(app.url + '/api/admin/bootstrap', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'window-owner', password: 'correct-horse-password' }),
    })).json()
    const headers = { authorization: 'Bearer ' + session.accessToken }
    const base = app.url + '/api/feature-analysis/'
    for (const route of ['features', 'businesses']) {
      const endpoint = base + route + '?since=2026-01-01T00:00:00Z'
      assert.equal((await fetch(endpoint, { headers })).status, 400)
      assert.equal((await fetch(endpoint + '&until=2026-01-03T00:00:00Z', { headers })).status, 400)
      const empty = await (await fetch(endpoint + '&until=2026-01-01T01:00:00Z', { headers })).json()
      if (route === 'features') assert.deepEqual(empty, [])
      else {
        assert.deepEqual(empty.items, [])
        assert.equal(empty.total, 0)
        assert.equal(empty.limit, 50)
        assert.equal(empty.offset, 0)
        assert.equal(empty.truncated, false)
      }
    }
    assert.equal((await fetch(app.url + '/health')).status, 200)
    assert.equal((await fetch(base + 'features?includeUnobserved=true')).status, 401)
    const rows = await (await fetch(base + 'features?includeUnobserved=true', { headers })).json()
    const { createBusinessHost } = await import('../../../../framework/service/business-host/src/runtime/server.js')
    const { resetPluginStores, testPgOptions } = await import('../../../../engineering/testing/service-pg.js')
    const { packAccountService } = await import('../../../../business/foundation/account-access/src/service/pack.js')
    const { describePlugin } = await import('../../../../engineering/release/plugin-release.js')
    await resetPluginStores()
    const host = await createBusinessHost({ dataDir: join(root, 'business'), pg: testPgOptions(), token: 'business-evidence',
      callToken: 'calls', controlUrl: app.url, authorizerComponentId: 'account-access-server' })
    const invoke = (path: string, body: unknown, extra: Record<string, string>) => fetch(host.url + path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body: JSON.stringify(body),
    })
    const ids = [crypto.randomUUID().replaceAll('-', ''), crypto.randomUUID().replaceAll('-', '')]
    try {
      const artifact = await packAccountService('1.0.0', join(root, 'account.json'))
      const bytes = Buffer.from(JSON.stringify({ ...artifact, sourceKind: 'teams', runtimePlatform: process.platform + '-' + process.arch }))
      const release = describePlugin(bytes, { artifact: 'account.json', publisher: 'icode-teams-official' })
      const installed = await invoke('/components/apply', { release, artifact: bytes.toString('base64') }, { authorization: 'Bearer business-evidence' })
      assert.ok(installed.ok, await installed.text())
      const auth = (action: string, password: string, traceId: string) => invoke('/business/account-access-server/call',
        { input: { action, username: 'observed-user', password } }, { traceparent: '00-' + traceId + '-1111111111111111-01' })
      assert.ok((await auth('register', 'account-password-1', crypto.randomUUID().replaceAll('-', ''))).ok)
      assert.ok((await auth('login', 'account-password-1', ids[0])).ok)
      assert.equal((await auth('login', 'wrong-password-1', ids[1])).status, 401)
    } finally { await host.close() }
    const summaries = await (await fetch(base + 'features?featureId=account-login', { headers })).json()
    assert.equal(summaries.length, 1)
    assert.equal(summaries[0].observed, 2)
    assert.equal(summaries[0].confirmed, 2)
    assert.equal(summaries[0].confirmationRate, 1)
    assert.equal(summaries[0].completionRate, 0.5)
    assert.ok(summaries[0].failureStages.length)
    const browser = await launchTestBrowser()
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 850 } })
      await page.goto(app.url)
      await page.locator('[name=username]').fill('window-owner')
      await page.locator('[name=password]').fill('correct-horse-password')
      await page.locator('#login-form button').click()
      await page.locator('[data-page=diagnostics]').click()
      await page.getByRole('button', { name: '功能完成率' }).click()
      const login = page.getByRole('row').filter({ hasText: '账号登录' })
      await login.getByText('50.0%', { exact: true }).waitFor()
      await login.getByRole('button').click()
      await page.getByText('已完成 1 · 失败 1', { exact: false }).waitFor()
      await page.getByText(summaries[0].failureStages[0].name, { exact: false }).first().waitFor()
      await page.screenshot({ path: 'coverage/login-390.png', fullPage: true })
      await page.getByLabel('按诊断 ID 查询').fill(ids[0])
      await page.getByText('已找到关联记录，未见错误', { exact: false }).first().waitFor()
    } finally { await browser.close() }
    for (const [index, id] of ids.entries()) {
      const report = await (await fetch(app.url + '/api/evidence/problem-report?diagnosisId=' + id, { headers })).json()
      assert.equal(report.evidence.status, index ? 'errors' : 'no-errors')
      assert.doesNotMatch(JSON.stringify(report), /account-password-1|wrong-password-1/)
    }
    assert.ok(!rows.some((row: { featureId: string }) => row.featureId === 'component-deployment'))
    for (const id of ['account-login', 'agent-work-launch', 'collaboration-task-create', 'agent-resource-install', 'chrys-upgrade']) {
      const row = rows.find((item: { featureId: string }) => item.featureId === id)
      assert.equal(row?.observed, 0, id)
      assert.equal(row.confirmed, 0)
      assert.equal(row.confirmationRate, null)
      assert.equal(row.completionRate, null)
    }
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})

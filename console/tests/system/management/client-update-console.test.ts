// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Locator } from 'playwright'
import { observeBrowserReads, launchTestBrowser, assertLocatorInnerText, openAntdSelectDropdown } from '../../../../engineering/testing/browser.js'
import { createTeamsServer } from '../../../src/server.js'
import { buildControlBrowserAssets } from '../../../../engineering/release/build/browser.js'
import { createControlAssets } from '../../../src/ui-assets.js'
import { createArtifactArchive } from '../../../../engineering/tests/support/release/artifact-archive.js'
import { measuredContrast } from '../../support/contrast.js'
import { sendNodeOtlp } from '../../../../engineering/testing/otlp-fixture.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import type { HeartbeatResponse } from '../../../../operations/devices/contracts/device.js'

async function assertFilterLayout(toolbar: Locator, width: number, theme: string) {
  await toolbar.waitFor()
  const layout = await toolbar.evaluate(element => {
    const bar = element.getBoundingClientRect()
    const controls = Array.from(element.children, child => {
      const bounds = child.getBoundingClientRect()
      return { height: bounds.height, top: bounds.top, left: bounds.left, right: bounds.right, width: bounds.width }
    })
    const searchParts = Array.from(element.querySelectorAll('.ant-input-search .ant-input-affix-wrapper, .ant-input-search .ant-btn'),
      child => child.getBoundingClientRect().height)
    const fields = Array.from(element.querySelectorAll('.ant-input-affix-wrapper, .ant-select'), child => getComputedStyle(child).backgroundColor)
    return { controls, searchParts, fields, width: bar.width, left: bar.left, right: bar.right }
  })
  const context = `${await toolbar.getAttribute('class')} at ${width}px in ${theme}`
  assert.ok(layout.controls.length >= 3, context)
  for (const control of layout.controls) {
    assert.ok(Math.abs(control.height - 34) <= 0.5, `${context} control height: ${control.height}px`)
    assert.ok(control.left >= layout.left - 0.5 && control.right <= layout.right + 0.5, `${context} control fits its toolbar`)
  }
  for (const height of layout.searchParts) {
    assert.ok(Math.abs(height - 34) <= 0.5, `${context} search button and field match: ${height}px`)
  }
  assert.ok(layout.fields.length >= 2 && layout.fields.every(color => color === layout.fields[0]), `${context} text fields and selects share a surface`)
  if (width <= 900) {
    const searchWidth = layout.controls[0]!.width
    assert.ok(Math.abs(searchWidth - layout.width) <= 0.5, `${context} search fills the first row (${searchWidth}px of ${layout.width}px)`)
  } else {
    assert.ok(layout.controls.every(control => Math.abs(control.top - layout.controls[0]!.top) <= 0.5), `${context} filters align in one row`)
  }
}

caseTest('production React client workspace lists, pushes, recovers and revokes through the legacy shell', {
  category: 'harness', timeout: 120_000, reason: 'Runs the shipped legacy shell with the React client page against a real Control store and Chromium, including batch context, operations, evidence, traces, client-update, the degraded fleet read that must keep the last successful rows and their read time, the four-viewport two-theme layout matrix, and the tab, sort and drawer keyboard semantics.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'react-client-workspace-')), releases = join(root, 'releases')
  const archive = await createArtifactArchive(join(root, 'archive'))
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined, browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    const manifests: Array<{ version: string; sha256: string }> = []
    for (const version of ['1.0.0', '2.0.0']) {
      const capability = version === '2.0.0' ? { clientUpdateProtocol: 1 as const } : {}
      const bytes = Buffer.from(JSON.stringify({ componentId: 'client-core', version, ...capability })), digest = sha256(bytes), directory = join(releases, 'client-core', version)
      await mkdir(directory, { recursive: true }); await writeFile(join(directory, 'artifact.json'), bytes)
      const manifest = { componentId: 'client-core', version, ...capability, hostApi: 'component-v1', type: 'platform', dependencies: [], artifact: 'artifact.json', sha256: digest, size: bytes.length, publisher: 'fixture' }
      manifests.push(manifest); await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
    }
    const built = await buildControlBrowserAssets()
    const assets = createControlAssets(built.manifest, built.files)
    control = await createTeamsServer({
      environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), releaseDir: releases,
      baselineComponents: [], controlAssets: assets, ...archive.options,
    })
    const post = async <T>(path: string, body: unknown, credential = ''): Promise<T> => {
      const response = await fetch(control!.url + path, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body),
      })
      if (!response.ok) throw Error(await response.text())
      return response.json() as Promise<T>
    }
    const session = await post<{ accessToken: string; refreshToken: string; userId: string }>('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' })
    const register = (hostname: string, platform: string) => post<{ nodeId: string; credential: string }>('/api/nodes/register', { hostname, platform }, session.accessToken)
    const alpha = await register('Alpha', 'linux'), beta = await register('Beta', 'darwin')
    const heartbeat = (node: { nodeId: string; credential: string }, hostname: string, platform: string, version: string,
      report?: { targetId: string; revision: number; phase: string }) => {
      const digest = manifests.find(manifest => manifest.version === version)!.sha256
      return post<HeartbeatResponse>('/api/node/heartbeat', {
        nodeId: node.nodeId, hostname, platform, clientUpdateProtocol: 1, components: [{
          id: 'client-core', type: 'platform', version, health: 'healthy',
          installation: { version, digest, artifactSha256: digest, enabled: true },
        }], ...(report ? { clientUpdateReport: report } : {}),
      }, node.credential)
    }
    await heartbeat(alpha, 'Alpha', 'linux', '2.0.0')
    await heartbeat(beta, 'Beta', 'darwin', '1.0.0')
    const exportTraceId = 'a'.repeat(32), exportSpanId = 'b'.repeat(16)
    await sendNodeOtlp(control.url, alpha.credential, [{
      traceId: exportTraceId, spanId: exportSpanId, name: 'trace-export-alpha',
      startedAt: new Date(Date.now() - 300_000).toISOString(), endedAt: new Date(Date.now() - 240_000).toISOString(),
      status: 'ok', nodeId: alpha.nodeId, componentId: 'client-core', version: '2.0.0',
    }])
    await sendNodeOtlp(control.url, beta.credential, [{
      traceId: exportTraceId, spanId: 'c'.repeat(16), name: 'trace-export-beta',
      startedAt: new Date(Date.now() - 290_000).toISOString(), endedAt: new Date(Date.now() - 250_000).toISOString(),
      status: 'ok', nodeId: beta.nodeId, componentId: 'client-core', version: '1.0.0',
    }])

    browser = await launchTestBrowser()
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
    await context.addInitScript(value => sessionStorage.setItem('icode-session', value), JSON.stringify(session))
    const page = await context.newPage(), errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => { if (message.type() === 'error' && !message.text().includes('503')) errors.push(message.text()) })
    page.on('response', response => { if (response.status() >= 500 && !response.url().endsWith('/api/groups')) errors.push(`${response.status()} ${response.url()}`) })
    await page.goto(control.url)
    await page.locator('#control-clients-root').waitFor()
    await page.getByRole('button', { name: '打开 Alpha 工作区' }).waitFor()
    await page.getByText(/群组读取失败/).waitFor()
    const clientToolbar = page.locator('#control-clients-root .control-client-toolbar')
    await clientToolbar.waitFor()
    assert.equal(await clientToolbar.locator('.ant-input-search-button').count(), 0, 'the search field uses an inline icon, not a separate search button')
    assert.equal(await clientToolbar.locator('.control-filter-search').count(), 1)
    assert.equal(await page.locator('#control-clients-root .control-fleet-metrics .ant-statistic').count(), 4, 'the fleet metrics sit above the filter panel')
    const evidence = (name: string) => join(process.env.ICODE_TEST_EVIDENCE_DIR || root, name)
    const viewports = [[1440, 900], [1280, 800], [768, 1024], [390, 844]] as const
    const navViews = ['clients', 'server', 'diagnostics', 'agents', 'business', 'dependencies', 'versions'] as const
    const themeToken = () => page.evaluate(() => {
      const style = getComputedStyle(document.documentElement)
      return {
        theme: document.documentElement.dataset.theme ?? '',
        background: style.getPropertyValue('--ui-color-bg').trim(),
        text: style.getPropertyValue('--ui-color-text').trim(),
      }
    })
    const light = await themeToken()
    assert.equal(light.theme, 'light')
    for (const theme of ['light', 'dark'] as const) {
      if (theme === 'dark') {
        await page.setViewportSize({ width: 1440, height: 900 })
        await page.locator('#theme-toggle').click()
        await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
        const dark = await themeToken()
        assert.notEqual(dark.background, light.background, 'both themes must resolve their own background token')
        assert.notEqual(dark.text, light.text, 'both themes must resolve their own text token')
      }
      for (const [width, height] of viewports) {
        await page.setViewportSize({ width, height })
        for (const view of navViews) {
          await page.locator(`[data-page=${view}]`).click()
          await page.locator(`#control-${view}-root`).waitFor()
          const layout = await page.evaluate(id => {
            const box = document.getElementById(id)?.getBoundingClientRect()
            return {
              rendered: Boolean(box && box.width > 0 && box.height > 0),
              overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
            }
          }, `control-${view}-root`)
          assert.ok(layout.rendered, `${view} root must render at ${width}px`)
          assert.equal(layout.overflow, false, `${view} must not overflow horizontally at ${width}px in the ${theme} theme`)
          if (width === 390) {
            assert.ok((await page.locator('.sidebar').boundingBox())!.height <= 60, `${view} sidebar stays compact while content loads`)
          }
          if (view === 'clients') await assertFilterLayout(clientToolbar.locator('.control-filter-bar'), width, theme)
          if (view === 'server') {
            const server = page.locator('#control-server-root')
            await server.getByRole('tab', { name: '组件', exact: true }).click()
            await assertFilterLayout(server.getByRole('tabpanel', { name: '组件' }).locator('.control-filter-bar'), width, theme)
            await server.getByRole('tab', { name: '部署任务', exact: true }).click()
            await assertFilterLayout(server.getByRole('tabpanel', { name: '部署任务' }).locator('.control-filter-bar'), width, theme)
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), true,
              `server history must not overflow at ${width}px in the ${theme} theme`)
            await server.getByRole('tab', { name: '概览', exact: true }).click()
          }
          if (view === 'dependencies') {
            await page.locator('#control-dependencies-root .control-dependency-legend').waitFor({ state: 'visible' })
            const legendFits = await page.evaluate(() => {
              const canvas = document.querySelector('#control-dependencies-root .control-dependency-canvas')
              const legend = document.querySelector('#control-dependencies-root .control-dependency-legend')
              if (!canvas || !legend) return false
              const outer = canvas.getBoundingClientRect(), inner = legend.getBoundingClientRect()
              return inner.left >= outer.left - 1 && inner.right <= outer.right + 1 && inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1
            })
            assert.equal(legendFits, true, `dependency legend must stay inside its canvas at ${width}px`)
            await page.locator('#control-dependencies-root').getByRole('tab', { name: '依赖清单' }).click()
            await page.getByRole('tabpanel', { name: '依赖清单' }).waitFor()
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), true,
              `dependency list must not overflow the page at ${width}px`)
          }
          if (width === 1440) {
            assert.deepEqual(await measuredContrast(page), [], `${view} visible text must keep 4.5:1 contrast at ${width}px in the ${theme} theme`)
          }
        }
        await page.locator('[data-page=clients]').click()
        await page.locator('#control-clients-root').waitFor()
        const name = width === 1440 && theme === 'light' ? 'react-client-list.png'
          : width === 1440 && theme === 'dark' ? 'react-client-dark.png'
            : width === 390 && theme === 'light' ? 'react-client-mobile.png' : `matrix-${width}-${theme}.png`
        await page.screenshot({ path: evidence(name), fullPage: true })
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.locator('#theme-toggle').click()
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('[data-page=clients]').click()
    await page.locator('#control-clients-root').getByRole('button', { name: /刷\s*新/ }).waitFor()
    const clientsRoot = page.locator('#control-clients-root')
    const narrowRow = clientsRoot.locator('.ant-table-tbody .ant-table-row').first()
    await narrowRow.getByRole('button', { name: '打开 Alpha 工作区' }).waitFor()
    await narrowRow.locator('.ant-tag').first().waitFor()
    await page.getByRole('button', { name: '推送记录' }).click()
    const narrowRecords = page.locator('.ant-modal:visible').filter({ hasText: '推送记录' })
    await narrowRecords.waitFor()
    const narrowViewport = page.viewportSize()!
    const narrowBox = await narrowRecords.boundingBox()
    assert.ok(narrowBox && narrowBox.x >= 0 && narrowBox.x + narrowBox.width <= narrowViewport.width + 1
      && narrowBox.y >= 0 && narrowBox.y < narrowViewport.height, 'a narrow viewport must not clip the records dialog')
    await narrowRecords.getByRole('button', { name: /关\s*闭/ }).click()
    await page.locator('.ant-modal:visible').waitFor({ state: 'hidden' })
    await page.setViewportSize({ width: 1440, height: 1000 })
    await page.locator('[data-page=clients]').click()

    for (const view of ['server', 'business', 'dependencies', 'versions'] as const) {
      const expectedTabs = { server: 5, business: 2, dependencies: 2, versions: 2 }[view]
      await page.locator(`[data-page=${view}]`).click()
      const tab = page.locator(`#control-${view}-root`).getByRole('tab', { selected: true })
      await page.waitForFunction(root => Boolean(document.querySelector(`${root} [role=tab][aria-selected=true]`)?.id), `#control-${view}-root`, { timeout: 5000 })
      await page.waitForFunction(({ root, count }) => document.querySelectorAll(`${root} [role=tab][aria-controls]`).length === count,
        { root: `#control-${view}-root`, count: expectedTabs }, { timeout: 5000 })
      const tabId = await tab.getAttribute('id')
      const viewTabs = await page.locator(`#control-${view}-root`).getByRole('tab').all()
      assert.equal(viewTabs.length, expectedTabs, `the ${view} page exposes ${expectedTabs} tabs`)
      for (const item of viewTabs) {
        const label = (await item.textContent())?.trim()
        const controls = await item.getAttribute('aria-controls')
        assert.ok(controls && await page.locator(`#${controls}[role=tabpanel]`).count() === 1, `${view} tab owns an existing tab panel: ${label}`)
        assert.equal(await page.locator(`#${controls}`).getAttribute('aria-labelledby'), await item.getAttribute('id'), `${view} panel is labelled by its tab: ${label}`)
        assert.equal(await page.locator(`#${controls}`).isVisible(), await item.getAttribute('aria-selected') === 'true', `${view} panel visibility follows its tab: ${label}`)
      }
      const panel = await tab.getAttribute('aria-controls')
      assert.ok(tabId, `${view} tab has an id`)
      assert.ok(panel && await page.locator(`#${panel}[role=tabpanel]`).count() === 1, `the ${view} tab owns an existing tab panel`)
      assert.equal(await page.locator(`#${panel}`).getAttribute('aria-labelledby'), tabId, `the ${view} panel is labelled by its tab`)
    }
    await page.locator('[data-page=clients]').click()

    const hostColumn = clientsRoot.locator('th[aria-sort]').first()
    assert.equal(await hostColumn.getAttribute('aria-sort'), 'ascending', 'the default sort marks the object column')
    await hostColumn.getByRole('button', { name: '客户端' }).focus()
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.querySelector('#control-clients-root th[aria-sort]')?.getAttribute('aria-sort') === 'descending', undefined, { timeout: 5000 })
    assert.equal(await page.evaluate(() => Boolean(document.activeElement?.classList.contains('control-sort')) && Boolean(document.activeElement?.textContent?.startsWith('客户端'))), true, 'sorting keeps focus on the object header button')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.querySelector('#control-clients-root th[aria-sort]')?.getAttribute('aria-sort') === 'ascending', undefined, { timeout: 5000 })

    const rowAction = clientsRoot.getByRole('button', { name: '打开 Alpha 工作区' })
    await rowAction.focus()
    await page.keyboard.press('Enter')
    await page.locator('.ant-drawer-open').waitFor()
    await page.waitForFunction(() => {
      const tabs = [...document.querySelectorAll('.ant-drawer-open [role=tab]')]
      return tabs.length === 7 && tabs.every(tab => tab.id && tab.getAttribute('aria-controls'))
    }, undefined, { timeout: 5000 })
    const drawerTabs = await page.locator('.ant-drawer-open').getByRole('tab').all()
    assert.equal(drawerTabs.length, 7, 'the single-device drawer includes the diagnosis tab')
    for (const item of drawerTabs) {
      const label = (await item.textContent())?.trim()
      const controls = await item.getAttribute('aria-controls')
      assert.ok(controls && await page.locator(`#${controls}[role=tabpanel]`).count() === 1, `drawer tab owns an existing tab panel: ${label}`)
      assert.equal(await page.locator(`#${controls}`).getAttribute('aria-labelledby'), await item.getAttribute('id'), `drawer panel is labelled by its tab: ${label}`)
    }
    const unvisitedOperations = await page.locator('.ant-drawer-open').getByRole('tab', { name: '操作与审计' }).getAttribute('aria-controls')
    assert.ok(unvisitedOperations)
    await assertLocatorInnerText(page.locator(`#${unvisitedOperations}`), '', { trim: true, message: 'an unvisited operations tab must not mount its panel content' })
    const openLink = new URL(page.url())
    assert.equal(openLink.searchParams.get('node'), alpha.nodeId, 'opening the row writes the client deep link')
    assert.equal(openLink.searchParams.get('tab'), 'overview')
    await page.waitForFunction(() => Boolean(document.activeElement?.closest('.ant-drawer-open')), undefined, { timeout: 5000 })
    const activeTab = page.locator('.ant-drawer-open').getByRole('tab', { selected: true })
    const activeTabId = await activeTab.getAttribute('id')
    assert.ok(activeTabId, 'the active drawer tab has an id')
    const activePanel = await activeTab.getAttribute('aria-controls')
    assert.ok(activePanel && await page.locator(`#${activePanel}[role=tabpanel]`).count() === 1, 'the active drawer tab owns an existing tab panel')
    assert.equal(await page.locator(`#${activePanel}`).getAttribute('aria-labelledby'), activeTabId, 'the drawer panel is labelled by its tab')
    await activeTab.focus()
    await page.keyboard.press('ArrowRight')
    await page.waitForFunction(() => document.activeElement?.id.endsWith('-tab-components'), undefined, { timeout: 5000 })
    assert.equal(await activeTab.getAttribute('aria-selected'), 'true', 'arrow keys move focus without activating the drawer tab')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.querySelector('.ant-drawer-open [role="tab"][aria-selected="true"]')?.textContent?.includes('组件'), undefined, { timeout: 5000 })
    const switchedTab = page.locator('.ant-drawer-open').getByRole('tab', { selected: true })
    const switchedPanel = await switchedTab.getAttribute('aria-controls')
    assert.ok(switchedPanel && await page.locator(`#${switchedPanel}[role=tabpanel]`).count() === 1, 'the activated drawer tab owns an existing tab panel')
    assert.equal(await page.locator(`#${switchedPanel}`).getAttribute('aria-labelledby'), await switchedTab.getAttribute('id'), 'the activated drawer panel is labelled by its tab')
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('.ant-drawer-open'), undefined, { timeout: 5000 })
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '打开 Alpha 工作区', undefined, { timeout: 5000 })
    assert.equal(new URL(page.url()).searchParams.has('node'), false, 'closing the drawer clears the deep link')
    await page.getByRole('button', { name: '打开 Beta 工作区' }).focus()
    await page.keyboard.press(' ')
    await page.locator('.ant-drawer-open').waitFor()
    await page.waitForFunction(() => Boolean(document.activeElement?.closest('.ant-drawer-open')), undefined, { timeout: 5000 })
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('.ant-drawer-open'))
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '打开 Beta 工作区', undefined, { timeout: 5000 })
    assert.equal(new URL(page.url()).searchParams.has('node'), false, 'Space activates the row action and Escape returns focus')

    await page.goto(control.url + `/?node=${alpha.nodeId}&tab=operations`)
    await page.locator('.ant-drawer-open').waitFor()
    await page.locator('.ant-drawer-open').getByText('操作与批次记录仅当前管理员可见').waitFor()
    assert.equal(await page.locator('.ant-drawer-open').getByRole('tab', { name: '操作与审计' }).getAttribute('aria-selected'), 'true', 'the deep link activates the reviewed tab')
    assert.equal(new URL(page.url()).searchParams.get('tab'), 'operations', 'the deep link keeps the tab in the URL')
    await page.locator('.ant-drawer-close').click()
    await page.waitForFunction(() => !document.querySelector('.ant-drawer-open'))

    await page.getByLabel('搜索客户端').fill('Alpha')
    await page.getByText('Alpha', { exact: true }).waitFor()
    assert.equal(await page.getByText('Beta', { exact: true }).count(), 0)
    await page.getByRole('button', { name: '清除筛选' }).click()
    await page.getByRole('button', { name: /客户端版本/ }).click()
    await page.locator('th[aria-sort="ascending"]').filter({ hasText: '客户端版本' }).waitFor()
    await page.getByRole('button', { name: /客户端版本/ }).click()
    await page.locator('th[aria-sort="descending"]').filter({ hasText: '客户端版本' }).waitFor()
    assert.equal(await page.locator('.ant-table-tbody').getByText('整体版本未确认', { exact: true }).count(), 2)
    assert.doesNotMatch(await page.locator('.ant-table-tbody').innerText(), /2\.0\.0/, 'Core version must not be presented as the application version')

    await page.getByLabel('选择 Beta').focus()
    await page.keyboard.press(' ')
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('input[aria-label="选择 Beta"]')?.checked === true)
    assert.equal(await page.getByLabel('选择 Beta').isChecked(), true, 'Space toggles the row checkbox')
    await page.keyboard.press(' ')
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('input[aria-label="选择 Beta"]')?.checked === false)
    assert.equal(await page.getByLabel('选择 Beta').isChecked(), false, 'Space toggles the row checkbox back')
    await page.getByLabel('选择 Beta').check()
    await page.getByText(/已选 1/).waitFor()
    await page.getByLabel('选择 Alpha').check()
    await page.getByText(/已选 2/).waitFor()
    await page.getByRole('button', { name: '查看上下文' }).click()
    await page.locator('.ant-drawer-open').waitFor()
    await page.getByText('2 个客户端').first().waitFor()
    let batchUrl = new URL(page.url())
    assert.equal(batchUrl.searchParams.get('nodes'), [alpha.nodeId, beta.nodeId].sort().join(','))
    assert.equal(batchUrl.searchParams.get('tab'), 'overview')
    const batchQuery = page.waitForResponse(response => {
      if (response.status() !== 200 || !response.url().includes('/api/telemetry/query')) return false
      const nodeIds = new URL(response.url()).searchParams.get('nodeIds')?.split(',') ?? []
      return nodeIds.includes(alpha.nodeId) && nodeIds.includes(beta.nodeId)
    })
    await page.locator('.ant-drawer-open').getByRole('tab', { name: 'Trace' }).click()
    await batchQuery
    await page.getByText(/记录 2 · 每节点上限 100/).waitFor()
    await page.getByText('跨节点批量 Trace 导出未提供').waitFor()
    assert.equal(await page.locator('.ant-drawer-open').getByRole('button', { name: '导出当前窗口' }).count(), 0,
      'a multi-node workspace must not offer an unscoped batch export')
    await page.locator('.ant-drawer-open').getByLabel('Trace ID').fill(exportTraceId)
    const batchTraceQuery = page.waitForResponse(response => response.status() === 200
      && response.url().includes('/api/telemetry/query') && response.url().includes(`traceId=${exportTraceId}`)
      && !response.url().includes('nodeId='))
    await page.locator('.ant-drawer-open').getByRole('button', { name: '查询 Trace' }).click()
    await batchTraceQuery
    await page.locator('.ant-drawer-open').getByText(`范围 Trace ${exportTraceId}`).waitFor()
    const batchExportResponse = page.waitForResponse(response => response.status() === 200 && response.url().includes('/api/telemetry/export'))
    const batchDownloadPromise = page.waitForEvent('download')
    await page.locator('.ant-drawer-open').getByRole('button', { name: '导出当前窗口' }).click()
    const [batchExport, batchDownload] = await Promise.all([batchExportResponse, batchDownloadPromise])
    const batchExportUrl = new URL(batchExport.url())
    assert.equal(batchExportUrl.searchParams.get('traceId'), exportTraceId)
    assert.equal(batchExportUrl.searchParams.get('nodeId'), null, 'a multi-node Trace export is not narrowed to one node')
    const batchEnvelope = await batchExport.json() as { scope: { traceId?: string }; records: Array<{ nodeId: string }> }
    assert.equal(batchEnvelope.scope.traceId, exportTraceId)
    assert.ok(batchEnvelope.records.some(record => record.nodeId === alpha.nodeId))
    assert.ok(batchEnvelope.records.some(record => record.nodeId === beta.nodeId), 'a multi-node Trace export keeps both visible clients')
    assert.ok(batchDownload.suggestedFilename().startsWith(`telemetry-${exportTraceId}-`))
    await page.locator('.ant-drawer-close').click()
    await page.waitForFunction(() => !document.querySelector('.ant-drawer-open'))
    batchUrl = new URL(page.url())
    assert.equal(batchUrl.searchParams.get('nodes'), [alpha.nodeId, beta.nodeId].sort().join(','))
    assert.equal(batchUrl.searchParams.has('tab'), false)
    await page.reload()
    await page.locator('#control-clients-root').waitFor()
    assert.equal(await page.getByLabel('选择 Alpha').isChecked(), true)
    assert.equal(await page.getByLabel('选择 Beta').isChecked(), true)
    await page.getByLabel('选择 Alpha').uncheck()
    await page.waitForFunction(nodeId => new URL(location.href).searchParams.get('nodes') === nodeId, beta.nodeId)
    const alphaTrigger = page.getByRole('button', { name: '打开 Alpha 工作区' })
    await alphaTrigger.evaluate(element => element.setAttribute('data-audit-trigger', 'alpha'))
    await alphaTrigger.click()
    await page.locator('.ant-drawer-open').waitFor()
    await page.waitForFunction(() => Boolean(document.activeElement?.closest('.ant-drawer')), undefined, { timeout: 5000 })
    for (let index = 0; index < 20; index++) await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('.ant-drawer'))), true, 'drawer keeps focus')
    await page.getByRole('tab', { name: '组件' }).click()
    await page.getByText('client-core', { exact: true }).first().waitFor()
    await page.screenshot({ path: join(process.env.ICODE_TEST_EVIDENCE_DIR || root, 'react-client-workspace.png'), fullPage: true })
    await page.locator('.ant-drawer').getByRole('tab', { name: '推送与生效' }).click()
    await page.locator('.ant-drawer').getByText('推送预览会冻结当前客户端与目标版本').waitFor()
    assert.equal(await page.locator('.ant-drawer').getByText(/尚未迁移/).count(), 0)
    await page.getByRole('tab', { name: '操作与审计' }).click()
    await page.getByText(/操作范围/).waitFor()
    const operationsProgress = page.locator('[data-client-operations-progress]')
    await operationsProgress.waitFor()
    assert.equal(await operationsProgress.getAttribute('role'), 'status')
    assert.equal(await operationsProgress.getAttribute('aria-live'), 'polite')
    assert.equal(await operationsProgress.getAttribute('aria-atomic'), 'true')
    await page.waitForFunction(() => document.querySelector('[data-client-operations-progress]')?.textContent?.includes('暂无操作'), undefined, { timeout: 5000 })
    await assertLocatorInnerText(operationsProgress, '操作进度（全部批次）：暂无操作。')
    await page.getByRole('button', { name: '下发操作' }).click()
    await page.getByText(/已下发：受理 1/).waitFor()
    await page.waitForFunction(() => document.querySelector('[data-client-operations-progress]')?.textContent?.includes('待处理 1 个'))
    await assertLocatorInnerText(operationsProgress, '操作进度（全部批次）：受理 1 个，待处理 1 个。')
    const readOperations = await observeBrowserReads(page, { path: '/api/operations' }, { path: '/api/operation-batches' })
    const operationsPoll = page.waitForResponse(response => response.request().method() === 'GET'
      && response.url().endsWith('/api/operations') && response.status() === 200, { timeout: 10000 })
    await page.evaluate(() => {
      const state = window as unknown as { __operationsProgressMutations?: number; __operationsProgressNode?: Element }
      state.__operationsProgressMutations = 0
      state.__operationsProgressNode = document.querySelector('[data-client-operations-progress]')!
      new MutationObserver(records => { state.__operationsProgressMutations = (state.__operationsProgressMutations ?? 0) + records.length })
        .observe(state.__operationsProgressNode, { childList: true, characterData: true, subtree: true })
    })
    const stableOperationsProgress = await operationsProgress.innerText()
    await operationsPoll
    await readOperations()
    assert.equal(await page.evaluate(() => {
      const state = window as unknown as { __operationsProgressNode?: Element }
      return state.__operationsProgressNode === document.querySelector('[data-client-operations-progress]')
    }), true, 'the operations live region must stay mounted across a poll')
    assert.equal(await page.evaluate(() => (window as unknown as { __operationsProgressMutations?: number }).__operationsProgressMutations), 0,
      'an unchanged operations poll must not mutate the live region')
    await assertLocatorInnerText(operationsProgress, stableOperationsProgress)
    const batches = await (await fetch(control.url + '/api/operation-batches', { headers: { authorization: `Bearer ${session.accessToken}` } })).json() as Array<{
      accepted: Array<{ nodeId: string; operationId: string }>
    }>
    const operationId = batches.flatMap(batch => batch.accepted).find(item => item.nodeId === alpha.nodeId)!.operationId
    await post(`/api/node/operations/${operationId}/result`, { status: 'succeeded', result: { pid: 123, componentsTotal: 1 } }, alpha.credential)
    const drawer = page.locator('.ant-drawer')
    await drawer.getByRole('button', { name: /刷\s*新/ }).click()
    await drawer.getByText('成功', { exact: true }).waitFor()
    await page.waitForFunction(() => document.querySelector('[data-client-operations-progress]')?.textContent?.includes('成功 1 个'))
    await assertLocatorInnerText(operationsProgress, '操作进度（全部批次）：受理 1 个，成功 1 个。')
    assert.deepEqual(await measuredContrast(page), [], 'light operations status tags and buttons must keep readable contrast')
    await drawer.locator('.ant-table-row-expand-icon').first().click()
    await drawer.getByText(/pid/).waitFor()
    await page.getByRole('tab', { name: '问题证据' }).click()
    await drawer.getByText('没有返回问题证据；这不等于没有错误').waitFor()
    assert.deepEqual(await measuredContrast(page), [], 'light evidence alerts and hints must keep readable contrast')
    await page.getByRole('tab', { name: 'Trace' }).click()
    await drawer.getByText('trace-export-alpha').waitFor()
    const nodeQueryResponse = page.waitForResponse(response => response.status() === 200
      && response.url().includes('/api/telemetry/query') && response.url().includes(`nodeId=${alpha.nodeId}`)
      && !response.url().includes('traceId='))
    await drawer.getByRole('button', { name: '查询 Trace' }).click()
    const nodeQueryUrl = new URL((await nodeQueryResponse).url())
    await drawer.getByText(/记录 1 · 每节点上限 100/).waitFor()
    const nodeExportResponse = page.waitForResponse(response => response.status() === 200 && response.url().includes('/api/telemetry/export'))
    const downloadPromise = page.waitForEvent('download')
    await drawer.getByRole('button', { name: '导出当前窗口' }).click()
    const [download, nodeExport] = await Promise.all([downloadPromise, nodeExportResponse])
    const nodeExportUrl = new URL(nodeExport.url())
    assert.equal(nodeExportUrl.searchParams.get('nodeId'), alpha.nodeId, 'the node export keeps the queried node')
    assert.equal(nodeExportUrl.searchParams.get('since'), nodeQueryUrl.searchParams.get('since'))
    assert.equal(nodeExportUrl.searchParams.get('until'), nodeQueryUrl.searchParams.get('until'))
    assert.ok(download.suggestedFilename().startsWith(`telemetry-${alpha.nodeId}-`), 'the export file names the node scope')
    const downloadPath = await download.path()
    assert.ok(downloadPath)
    const exported = JSON.parse(await readFile(downloadPath, 'utf8')) as {
      scope: { nodeId?: string }; timezone: string; records: Array<{ traceId: string; name: string; nodeId: string }>
      windowStart: string; windowEnd: string
    }
    assert.deepEqual(exported, await nodeExport.json(), 'the download is the server export envelope, not the rendered table')
    assert.equal(exported.scope.nodeId, alpha.nodeId, 'a single-node Trace export keeps the node scope')
    assert.equal(exported.timezone, 'UTC')
    assert.ok(exported.records.some(record => record.traceId === exportTraceId && record.name === 'trace-export-alpha'))
    assert.equal(exported.records.some(record => record.nodeId === beta.nodeId), false, 'the node export excludes other client nodes')
    assert.equal(exported.records.some(record => record.nodeId === 'control-ui'), false, 'the node export excludes browser spans')
    assert.equal(Date.parse(exported.windowStart), Date.parse(nodeQueryUrl.searchParams.get('since')!), 'the export reuses the frozen query window')
    assert.equal(Date.parse(exported.windowEnd), Date.parse(nodeQueryUrl.searchParams.get('until')!))

    await page.waitForFunction(previousUntil => Date.now() > previousUntil, Date.parse(nodeQueryUrl.searchParams.get('until')!))
    const refreshedQueryResponse = page.waitForResponse(response => response.status() === 200
      && response.url().includes('/api/telemetry/query') && response.url().includes(`nodeId=${alpha.nodeId}`)
      && !response.url().includes('traceId='))
    await drawer.getByRole('button', { name: '更新窗口' }).click()
    await drawer.getByRole('button', { name: '查询 Trace' }).click()
    const refreshedQueryUrl = new URL((await refreshedQueryResponse).url())
    assert.ok(Date.parse(refreshedQueryUrl.searchParams.get('until')!) > Date.parse(nodeQueryUrl.searchParams.get('until')!),
      '更新窗口 advances the frozen end before the next query')

    await drawer.getByLabel('Trace ID').fill(exportTraceId)
    const traceQueryResponse = page.waitForResponse(response => response.status() === 200
      && response.url().includes('/api/telemetry/query') && response.url().includes(`traceId=${exportTraceId}`)
      && !response.url().includes('nodeId='))
    await drawer.getByRole('button', { name: '查询 Trace' }).click()
    const traceQueryUrl = new URL((await traceQueryResponse).url())
    await drawer.getByText(`范围 Trace ${exportTraceId}`).waitFor()
    await drawer.getByText(/记录 2 · 每节点上限 100/).waitFor()
    const traceExportResponse = page.waitForResponse(response => response.status() === 200 && response.url().includes('/api/telemetry/export'))
    const traceDownloadPromise = page.waitForEvent('download')
    await drawer.getByRole('button', { name: '导出当前窗口' }).click()
    const [traceDownload, traceExport] = await Promise.all([traceDownloadPromise, traceExportResponse])
    const traceExportUrl = new URL(traceExport.url())
    assert.equal(traceExportUrl.searchParams.get('traceId'), exportTraceId, 'a Trace export is scoped by Trace ID')
    assert.equal(traceExportUrl.searchParams.get('nodeId'), null, 'a Trace export is not narrowed to one node')
    assert.equal(traceExportUrl.searchParams.get('since'), traceQueryUrl.searchParams.get('since'))
    assert.equal(traceExportUrl.searchParams.get('until'), traceQueryUrl.searchParams.get('until'))
    assert.ok(traceDownload.suggestedFilename().startsWith(`telemetry-${exportTraceId}-`))
    const traceEnvelope = await traceExport.json() as {
      scope: { traceId?: string }; records: Array<{ traceId: string; name: string; nodeId: string }>
      windowStart: string; windowEnd: string
    }
    const tracePath = await traceDownload.path()
    assert.ok(tracePath)
    assert.deepEqual(JSON.parse(await readFile(tracePath, 'utf8')), traceEnvelope, 'the Trace download is the server envelope')
    assert.equal(traceEnvelope.scope.traceId, exportTraceId)
    assert.equal(Date.parse(traceEnvelope.windowStart), Date.parse(traceQueryUrl.searchParams.get('since')!))
    assert.equal(Date.parse(traceEnvelope.windowEnd), Date.parse(traceQueryUrl.searchParams.get('until')!))
    assert.ok(traceEnvelope.records.some(record => record.traceId === exportTraceId && record.name === 'trace-export-alpha'))
    assert.ok(traceEnvelope.records.some(record => record.traceId === exportTraceId && record.name === 'trace-export-beta'),
      'a Trace export keeps the same Trace across visible client nodes')
    assert.equal(traceEnvelope.records.some(record => record.nodeId === 'control-ui'), false, 'browser spans stay out of the server export')

    const missingTrace = 'f'.repeat(32)
    await drawer.getByLabel('Trace ID').fill(missingTrace)
    const missingQuery = page.waitForResponse(response => response.status() === 200
      && response.url().includes('/api/telemetry/query') && response.url().includes(`traceId=${missingTrace}`))
    await drawer.getByRole('button', { name: '查询 Trace' }).click()
    await missingQuery
    await drawer.getByText(/所选窗口.*内没有匹配的 Trace 记录/).waitFor()

    const nodeUrl = new URL(page.url())
    assert.equal(nodeUrl.searchParams.get('node'), alpha.nodeId)
    assert.equal(nodeUrl.searchParams.get('tab'), 'traces')

    await page.locator('.ant-drawer-close').click()
    await page.waitForFunction(() => !document.querySelector('.ant-drawer-open'))
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-audit-trigger') === 'alpha')
    assert.equal(new URL(page.url()).searchParams.has('node'), false)

    await page.getByRole('button', { name: '推送所选' }).click()
    await page.getByText('推送所选客户端').waitFor()
    await page.getByText('client-core · 2.0.0').waitFor()
    const pushProgress = page.locator('[data-client-push-progress]')
    await pushProgress.waitFor()
    await page.waitForFunction(() => document.querySelector('[data-client-push-progress]')?.textContent?.includes('待处理 1 台'))
    assert.equal(await pushProgress.getAttribute('role'), 'status')
    assert.equal(await pushProgress.getAttribute('aria-live'), 'polite')
    assert.equal(await pushProgress.getAttribute('aria-atomic'), 'true')
    await assertLocatorInnerText(pushProgress, '推送进度：共 1 台，待处理 1 台。')
    await page.screenshot({ path: join(process.env.ICODE_TEST_EVIDENCE_DIR || root, 'react-client-push-preview.png'), fullPage: true })
    await page.getByRole('button', { name: '授权推送' }).click()
    await page.getByText(/已授权|推送已完成/).first().waitFor()
    const target = (await heartbeat(beta, 'Beta', 'darwin', '1.0.0')).clientUpdateTarget
    assert.ok(target)
    await heartbeat(beta, 'Beta', 'darwin', '1.0.0', { targetId: target.id, revision: target.revision, phase: 'prepared' })
    await page.waitForFunction(() => document.querySelector('[data-client-push-progress]')?.textContent?.includes('已推送待重启 1 台'), undefined, { timeout: 10000 })
    await assertLocatorInnerText(pushProgress, '推送进度：共 1 台，已推送待重启 1 台。')
    const readProgress = await observeBrowserReads(page, { path: '/api/deployments/client-update' })
    const progressPoll = page.waitForResponse(response => {
      if (response.request().method() !== 'POST' || !response.url().endsWith('/api/deployments/client-update')) return false
      try { return JSON.parse(response.request().postData() || '{}').start === false } catch { return false }
    }, { timeout: 10000 })
    await page.evaluate(() => {
      const state = window as unknown as { __pushProgressMutations?: number; __pushProgressNode?: Element }
      state.__pushProgressMutations = 0
      state.__pushProgressNode = document.querySelector('[data-client-push-progress]')!
      new MutationObserver(records => { state.__pushProgressMutations = (state.__pushProgressMutations ?? 0) + records.length })
        .observe(state.__pushProgressNode, { childList: true, characterData: true, subtree: true })
    })
    const stableProgress = await pushProgress.innerText()
    assert.equal((await progressPoll).status(), 200, 'the open push dialog must complete a progress poll')
    await readProgress()
    assert.equal(await page.evaluate(() => {
      const state = window as unknown as { __pushProgressNode?: Element }
      return state.__pushProgressNode === document.querySelector('[data-client-push-progress]')
    }), true, 'the live region must stay mounted across a poll')
    assert.equal(await page.evaluate(() => (window as unknown as { __pushProgressMutations?: number }).__pushProgressMutations), 0,
      'an unchanged poll must not mutate the live region')
    await assertLocatorInnerText(pushProgress, stableProgress)
    await page.getByText(/已准备|待本地重启/).first().waitFor()
    await heartbeat(beta, 'Beta', 'darwin', '2.0.0', { targetId: target.id, revision: target.revision, phase: 'applied' })
    await page.getByRole('button', { name: '刷新状态' }).click()
    await page.getByText('已生效').first().waitFor()
    await page.waitForFunction(() => document.querySelector('[data-client-push-progress]')?.textContent?.includes('已生效 1 台'))
    await assertLocatorInnerText(pushProgress, '推送进度：共 1 台，已生效 1 台。')
    await page.screenshot({ path: join(process.env.ICODE_TEST_EVIDENCE_DIR || root, 'react-client-push-applied.png'), fullPage: true })
    const pushModal = page.locator('.ant-modal:visible').last()
    await pushModal.getByRole('button', { name: /关\s*闭/ }).click()
    await pushModal.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: '推送记录' }).click()
    const recordsModal = page.locator('.ant-modal:visible').filter({ hasText: '推送记录' })
    await recordsModal.waitFor()
    await recordsModal.getByRole('button', { name: /查\s*看/ }).first().click()
    await page.getByText('冻结目标与版本').waitFor()
    const recordView = page.locator('.ant-modal:visible').filter({ hasText: '冻结目标与版本' })
    await recordView.getByText('已生效').first().waitFor()
    await recordView.getByRole('button', { name: /关\s*闭/ }).click()

    await page.goto(control.url + '/?node=' + beta.nodeId + '&tab=diagnosis')
    const betaDiagnosis = page.getByRole('tabpanel', { name: '定位问题' })
    await betaDiagnosis.getByRole('button', { name: '最近 1 小时' }).click()
    const updateEvent = betaDiagnosis.getByRole('list', { name: '按时间排列的诊断证据' })
      .getByRole('listitem').filter({ hasText: '同期版本变更' })
    await updateEvent.getByText('client-core@2.0.0', { exact: true }).waitFor()
    await betaDiagnosis.getByText('未观察到问题', { exact: true }).waitFor()
    const appliedAt = await updateEvent.locator('time').getAttribute('datetime')
    assert.ok(appliedAt)
    const applied = async (nodeId: string, since: string, until: string, componentId = 'client-core') => {
      const query = new URLSearchParams({ nodeId, since, until, componentId })
      const response = await fetch(control!.url + '/api/deployments/client-update-applied?' + query,
        { headers: { authorization: 'Bearer ' + session.accessToken } })
      assert.equal(response.status, 200)
      return response.json() as Promise<import('../../../../operations/applications/deployment/contracts/client-update.js').AppliedClientUpdates>
    }
    const before = new Date(Date.parse(appliedAt) - 1000).toISOString()
    const after = new Date(Date.parse(appliedAt) + 1000).toISOString()
    assert.equal((await applied(beta.nodeId, appliedAt, after)).items.length, 1)
    assert.equal((await applied(beta.nodeId, before, appliedAt)).items.length, 0)
    assert.equal((await applied(alpha.nodeId, before, after)).items.length, 0)
    assert.equal((await applied(beta.nodeId, before, after, 'other-component')).items.length, 0)

    await page.goto(control.url + '/?node=missing')
    await page.getByText('对象不可访问或已不存在').first().waitFor()
    await page.locator('.ant-drawer-close').click()
    await page.waitForFunction(() => !document.querySelector('.ant-drawer-open'))
    await page.getByRole('button', { name: '打开 Alpha 工作区' }).click()
    await page.getByRole('button', { name: '撤销设备' }).click()
    await page.locator('.ant-modal-confirm').getByRole('button', { name: /撤\s*销/ }).click()
    await page.getByRole('button', { name: '打开 Alpha 工作区' }).waitFor({ state: 'hidden' })
    assert.equal(new URL(page.url()).searchParams.has('node'), false)
    assert.deepEqual(errors, [])
    const hygiene = errors.length
    const failNodes = (route: import('playwright').Route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'device read unavailable' }) })
    const pageRefresh = page.locator('#control-clients-root').getByRole('button', { name: /刷\s*新/ })
    await page.route('**/api/nodes', failNodes)
    await pageRefresh.click()
    await page.getByText(/^上次读取 \d{4}\/\d{1,2}\/\d{1,2} .+ · 1 个结果/).waitFor()
    assert.equal(await page.getByRole('button', { name: '打开 Beta 工作区' }).count(), 1, 'a failed refresh keeps the last successful rows')
    await page.getByText(/客户端读取失败/).waitFor()
    await page.reload()
    await page.locator('#control-clients-root').waitFor()
    await page.getByText(/客户端读取失败/).waitFor()
    await page.getByText('未取得客户端数据').waitFor()
    assert.equal(await page.getByText(/\d+ 个结果/).count(), 0, 'a failed first read must not present zero as a confirmed count')
    assert.equal(await page.getByRole('button', { name: '打开 Beta 工作区' }).count(), 0, 'a failed first read keeps no stale rows either')
    await page.unroute('**/api/nodes')
    await pageRefresh.click()
    await page.getByText('1 个结果', { exact: true }).waitFor()
    await page.getByText(/客户端读取失败/).waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: '打开 Beta 工作区' }).click()
    await page.getByRole('button', { name: '撤销设备' }).click()
    await page.locator('.ant-modal-confirm').getByRole('button', { name: /撤\s*销/ }).click()
    await page.getByText('0 个结果', { exact: true }).waitFor()
    await page.route('**/api/nodes', failNodes)
    await pageRefresh.click()
    await page.getByText(/^上次读取 \d{4}\/\d{1,2}\/\d{1,2} .+ · 0 个结果/).waitFor()
    await page.unroute('**/api/nodes')
    let releaseLateFailure!: () => void
    const lateFailureGate = new Promise<void>(resolve => { releaseLateFailure = resolve })
    let raceReads = 0
    await page.route('**/api/nodes', async route => {
      raceReads++
      if (raceReads === 1) {
        await lateFailureGate
        return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'device read unavailable' }) })
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
    })
    const newerRead = page.waitForResponse(response => response.url().endsWith('/api/nodes') && response.status() === 200)
    const readLateFailure = await observeBrowserReads(page, { path: '/api/nodes', allowAbort: true })
    await pageRefresh.click()
    await page.getByText(/刷新中 · 上次读取 \d{4}\/\d{1,2}\/\d{1,2} .+ · 0 个结果/).waitFor()
    await pageRefresh.click()
    await newerRead
    await page.getByText('0 个结果', { exact: true }).waitFor()
    const lateFailure = page.waitForResponse(response => response.url().endsWith('/api/nodes') && response.status() === 503)
    releaseLateFailure()
    await lateFailure
    await readLateFailure()
    assert.equal(await page.getByText(/客户端读取失败/).count(), 0, 'a late failure must not overwrite the newer read')
    assert.equal(await page.getByText('0 个结果', { exact: true }).count(), 1, 'the newer read stays the visible result')
    assert.deepEqual(errors.slice(hygiene).filter((entry: string) => !/^50\d .*\/api\/nodes$/.test(entry)), [], 'only the injected node read failures may surface')
    await page.unroute('**/api/nodes')
  } finally { await browser?.close(); await control?.close(); await archive.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('client diagnosis keeps the device and window across evidence, Trace, logs and refresh', {
  category: 'harness', timeout: 90_000,
  reason: 'Exercises the shipped Control browser shell and real reads rather than validating links in isolation.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-diagnosis-'))
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    const { manifest, files } = await buildControlBrowserAssets()
    control = await createTeamsServer({
      environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'),
      baselineComponents: [], controlAssets: createControlAssets(manifest, files),
    })
    const origin = control.url
    const post = async <T>(path: string, body: unknown, credential?: string): Promise<T> => {
      const response = await fetch(origin + path, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(credential && { authorization: `Bearer ${credential}` }) },
        body: JSON.stringify(body),
      })
      assert.ok(response.ok, await response.clone().text())
      return response.json() as Promise<T>
    }
    const session = await post<{ accessToken: string }>('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' })
    const node = await post<{ nodeId: string; credential: string }>('/api/nodes/register', { hostname: 'Diagnosis Client', platform: 'linux' }, session.accessToken)
    await post('/api/node/heartbeat', {
      nodeId: node.nodeId, hostname: 'Diagnosis Client', platform: 'linux',
      components: [
        { id: 'client-ui', type: 'platform', version: '2.0.0', health: 'critical', lastError: 'ui unavailable' },
        { id: 'agent-management', type: 'feature', version: '2.0.0', health: 'healthy' },
        { id: 'agent-adapter-codex', type: 'feature', version: '2.1.0', health: 'healthy' },
        { id: 'client-core', type: 'platform', version: '2.0.0', health: 'critical', lastError: 'dependency unavailable' },
        { id: 'client-daemon', type: 'platform', version: '2.0.0', health: 'critical', lastError: 'dependency unavailable' },
      ],
    }, node.credential)
    const traceId = 'a'.repeat(32)
    const at = new Date(Date.now() - 30_000).toISOString()
    const later = new Date(Date.parse(at) + 400).toISOString()
    const requestId = '2886d6e2-81b2-4f32-8029-1d14655614f6'
    const prepareTrace = 'cc01cc01'.repeat(4)
    const beforeWindow = new Date(Date.parse(at) - 86_400_000).toISOString()
    await sendNodeOtlp(origin, node.credential, [{
      traceId: prepareTrace, operationId: requestId, spanId: '7'.repeat(16), name: 'ui.prepare', startedAt: beforeWindow, endedAt: beforeWindow,
      status: 'ok', nodeId: node.nodeId, componentId: 'client-ui', version: '2.0.0',
    }, {
      traceId: 'dd02dd02'.repeat(4), operationId: requestId, spanId: '8'.repeat(16), name: 'ui.bootstrap', startedAt: beforeWindow, endedAt: beforeWindow,
      status: 'error', nodeId: node.nodeId, componentId: 'client-ui', version: '2.0.0',
      error: { type: 'Error', message: 'bootstrap failed' },
    }, {
      traceId, spanId: 'b'.repeat(16), name: 'ui.render', startedAt: at, endedAt: at,
      status: 'error', nodeId: node.nodeId, componentId: 'client-ui', version: '2.0.0',
      error: { type: 'Error', message: 'ui unavailable' },
    }, {
      traceId, spanId: 'c'.repeat(16), parentSpanId: 'e'.repeat(16), name: 'ui.load', startedAt: at, endedAt: later,
      status: 'ok', nodeId: node.nodeId, componentId: 'client-ui', version: '2.0.0',
    }, {
      traceId, spanId: 'd'.repeat(16), parentSpanId: 'b'.repeat(16), name: 'ui.child',
      startedAt: new Date(Date.parse(at) - 100).toISOString(), endedAt: at,
      status: 'ok', nodeId: node.nodeId, componentId: 'client-ui', version: '2.0.0',
    }, {
      traceId: '1'.repeat(32), spanId: '2'.repeat(16), name: 'daemon.poll',
      startedAt: at, endedAt: new Date(Date.parse(later) + 1000).toISOString(), status: 'ok',
      nodeId: node.nodeId, componentId: 'client-daemon', version: '2.0.0',
    }, ...Array.from({ length: 101 }, (_, index) => ({
      traceId: (100 + index).toString(16).padStart(32, '0'), spanId: (100 + index).toString(16).padStart(16, '0'),
      name: 'core.poll', startedAt: at, endedAt: new Date(Date.parse(later) + index + 1).toISOString(),
      status: 'ok' as const, nodeId: node.nodeId, componentId: 'client-core', version: '2.0.0',
    }))])
    browser = await launchTestBrowser()
    const context = await browser.newContext({ viewport: { width: 900, height: 750 } })
    await context.addInitScript(value => sessionStorage.setItem('icode-session', value), JSON.stringify(session))
    const page = await context.newPage()
    await page.goto(origin)
    const inventoryUrl = origin + '/api/agents/inventory'
    assert.equal((await context.request.get(inventoryUrl)).status(), 401)
    const historyUrl = origin + '/api/agents/executions'
    assert.equal((await context.request.get(historyUrl)).status(), 401)
    const lifecycleUrl = origin + '/api/agents/lifecycles?nodeId=node-1'
    assert.equal((await context.request.get(lifecycleUrl)).status(), 401)
    const assetPage = page.locator('#control-agents-root')
    await page.locator('[data-page=agents]').click()
    await assetPage.getByText('暂无探测', { exact: true }).waitFor()
    const probeId = '3'.repeat(32)
    const callId = '5'.repeat(32)
    await sendNodeOtlp(origin, node.credential, [{
      kind: 'event', name: 'agent.runtime.snapshot', nodeId: node.nodeId, componentId: 'agent-adapter-codex',
      version: '2.0.0', traceId: '2'.repeat(32), spanId: '9'.repeat(16), startedAt: at, endedAt: at, status: 'ok',
      attributes: { 'runtime.schema': 1, snapshot: JSON.stringify({
        runId: 'b'.repeat(32), sequence: 2, process: 'spawned', turn: 'unobserved', elapsedMs: 6100,
        resources: { state: 'sampled', rssBytes: 10485760, cpuMs: 900 },
      }) },
    }, {
      kind: 'event', name: 'agent.runtime.snapshot', nodeId: node.nodeId, componentId: 'team-collaboration',
      version: '2.0.0', traceId: '7'.repeat(32), spanId: '8'.repeat(16), startedAt: at, endedAt: at, status: 'ok',
      attributes: { 'runtime.schema': 1, snapshot: JSON.stringify({
        runId: 'f'.repeat(32), sequence: 2, process: 'unobserved', turn: 'unobserved', elapsedMs: 610,
        entry: { taskKey: 'a'.repeat(64), stepKey: 'c'.repeat(64), operationKey: 'd'.repeat(64), status: 'attention' },
      }) },
    }, {
      kind: 'span', name: 'agent.management.call', nodeId: node.nodeId, componentId: 'agent-management',
      version: '2.0.0', traceId: callId, spanId: '6'.repeat(16), startedAt: at, endedAt: later, status: 'ok',
    }, {
      kind: 'event', name: 'agent.work.instances', nodeId: node.nodeId, componentId: 'agent-management',
      version: '2.0.0', traceId: probeId, spanId: '4'.repeat(16), startedAt: at, endedAt: at, status: 'ok',
      attributes: { 'inventory.schema': 1, count: 1, reported: 1, 'instance.0': JSON.stringify({
        key: 'd'.repeat(64), adapter: 'codex', selected: true, capability: 'supported', version: '1.2.3',
      }) },
    }])
    await assetPage.getByRole('button', { name: '刷新资产' }).click()
    await assetPage.getByText('最近探测 · 1', { exact: true }).click()
    await assetPage.getByText('驻留内存 10.0 MiB', { exact: true }).waitFor()
    await assetPage.getByText('会话准备 · 需处理', { exact: true }).waitFor()
    await assetPage.getByText('支持协作', { exact: true }).waitFor()
    const historyButtons = assetPage.getByRole('button', { name: '执行历史' })
    await historyButtons.last().click()
    const historyDrawer = page.getByRole('dialog')
    await historyDrawer.getByText('资源趋势', { exact: true }).waitFor()
    await historyDrawer.getByText('10.0', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await historyDrawer.waitFor({ state: 'hidden' })
    await historyButtons.first().click()
    await historyDrawer.getByRole('switch', { name: '只看异常' }).click()
    await historyDrawer.getByText('会话准备 · 需处理').waitFor()
    await historyDrawer.getByLabel('筛选执行历史').fill('a'.repeat(64))
    await historyDrawer.getByRole('button', { name: '异常 Trace' }).click()
    await page.getByText('诊断结果', { exact: true }).waitFor()
    assert.equal(new URL(page.url()).searchParams.get('traceId'), '7'.repeat(32))
    await page.goBack()
    await assetPage.getByText('最近探测 · 1', { exact: true }).click()
    await assetPage.getByRole('button', { name: '查看调用 Trace' }).click()
    await page.getByText('诊断结果', { exact: true }).waitFor()
    assert.equal(new URL(page.url()).searchParams.get('traceId'), callId)
    await page.goBack()
    await assetPage.getByText('最近探测 · 1', { exact: true }).click()
    await assetPage.getByRole('button', { name: '查看探测 Trace' }).click()
    await page.getByText('诊断结果', { exact: true }).waitFor()
    assert.equal(new URL(page.url()).searchParams.get('traceId'), probeId)
    await page.goBack()
    await assetPage.getByText('最近探测 · 1', { exact: true }).waitFor()
    await page.goBack()
    const center = page.locator('#control-diagnostics-root')
    await page.locator('[data-page=diagnostics]').click()
    await center.getByText('ui.render · Error', { exact: true }).click()
    await center.getByText('结果待确认', { exact: true }).first().waitFor()
    await center.getByRole('button', { name: '查看样本 Trace' }).click()
    await page.getByText('诊断结果', { exact: true }).waitFor()
    assert.equal(new URL(page.url()).searchParams.get('traceId'), traceId)
    await page.goBack()
    await center.getByText('ui.render · Error', { exact: true }).waitFor()
    assert.equal(new URL(page.url()).searchParams.get('view'), 'diagnostics')
    await page.goBack()
    await page.getByRole('button', { name: '问题诊断', exact: true }).click()
    const search = page.getByRole('dialog', { name: '问题诊断' })
    await search.getByLabel('诊断 ID').fill('invalid')
    await search.getByRole('button', { name: '定位问题' }).click()
    await search.getByText('请输入完整诊断 ID（UUID 或 32 位 Trace ID）').waitFor()
    const report = page.waitForResponse(response => response.status() === 200
      && new URL(response.url()).pathname === '/api/evidence/problem-report'
      && new URL(response.url()).searchParams.get('diagnosisId') === requestId)
    await search.getByLabel('诊断 ID').fill(`打开失败（诊断 ID：${requestId}）`)
    await search.getByRole('button', { name: '定位问题' }).click()
    await report
    assert.equal(new URL(page.url()).searchParams.get('view'), 'diagnostics')
    assert.equal(await page.getByLabel('按诊断 ID 查询').inputValue(), requestId)
    await search.waitFor({ state: 'hidden' })
    await center.getByText('操作链 · 2 条 Trace · 2 条记录').waitFor()
    await page.setViewportSize({ width: 390, height: 844 })
    await center.getByText('结束时间', { exact: true }).waitFor({ state: 'hidden' })
    assert.equal(await center.evaluate(element => element.scrollWidth <= element.clientWidth), true)
    await page.setViewportSize({ width: 900, height: 750 })
    await center.getByRole('row').filter({ hasText: 'ui.bootstrap' }).filter({ hasText: 'dd02dd02…' }).getByText('bootstrap failed', { exact: true }).waitFor()
    await center.getByRole('button', { name: 'cc01cc01…' }).click()
    await page.getByText('诊断结果', { exact: true }).waitFor()
    assert.equal(new URL(page.url()).searchParams.get('traceId'), prepareTrace)
    await page.goBack()
    await center.getByLabel('按诊断 ID 查询').waitFor()
    await page.goBack()
    await page.getByRole('button', { name: '问题诊断', exact: true }).click()
    const globalQuery = page.waitForResponse(response => response.status() === 200
      && new URL(response.url()).pathname === '/api/telemetry/query'
      && new URL(response.url()).searchParams.get('traceId') === traceId)
    const globalLogs = page.waitForResponse(response => response.status() === 200
      && new URL(response.url()).pathname === '/api/server-logs/query'
      && new URL(response.url()).searchParams.get('traceId') === traceId)
    await search.getByLabel('诊断 ID').fill(traceId.toUpperCase())
    await search.getByRole('button', { name: '定位问题' }).click()
    for (const response of await Promise.all([globalQuery, globalLogs])) {
      const params = new URL(response.url()).searchParams
      assert.equal(params.has('nodeId') || params.has('since') || params.has('until'), false)
    }
    await page.getByText('诊断结果', { exact: true }).waitFor()
    assert.equal(new URL(page.url()).searchParams.get('traceId'), traceId)
    await page.goBack()
    await page.getByRole('button', { name: '打开 Diagnosis Client 工作区' }).click()
    const drawer = page.getByRole('dialog')
    await drawer.getByRole('tab', { name: '定位问题' }).click()
    const diagnosis = drawer.getByRole('tabpanel', { name: '定位问题' })
    await diagnosis.getByText('当前异常组件 · 3').waitFor()
    await diagnosis.getByText('2 个组件缺少问题证据', { exact: true }).waitFor()
    const sharedIssue = diagnosis.getByRole('button', { name: /dependency unavailable/ })
    assert.equal(await sharedIssue.count(), 1)
    await sharedIssue.click()
    await diagnosis.getByRole('button', { name: '查看 client-core 的证据', exact: true }).waitFor()
    await diagnosis.getByRole('button', { name: '查看 client-daemon 的证据', exact: true }).waitFor()
    await diagnosis.getByText('操作证据已截断', { exact: true }).waitFor()
    await diagnosis.getByText('操作失败', { exact: true }).waitFor()
    await diagnosis.getByRole('button', { name: '查看这组证据' }).first().click()
    await diagnosis.getByText('当前异常组 · 2 个组件').waitFor()
    const routine = diagnosis.getByRole('button', { name: /\d+ 条常规操作/ })
    await routine.waitFor()
    assert.equal(await diagnosis.getByText('daemon.poll', { exact: true }).count(), 0)
    await routine.click()
    await diagnosis.getByText('daemon.poll', { exact: true }).waitFor()
    assert.equal(await diagnosis.getByText('ui.render', { exact: true }).count(), 0)
    await page.reload()
    await diagnosis.getByText('当前异常组 · 2 个组件').waitFor()
    await diagnosis.getByRole('button', { name: /ui unavailable/ }).click()
    const evidence = page.waitForResponse(response => response.status() === 200
      && new URL(response.url()).pathname === '/api/evidence/problems'
      && new URL(response.url()).searchParams.get('componentId') === 'client-ui')
    await diagnosis.getByRole('button', { name: '查看 client-ui 的证据' }).click()
    const { scope } = await (await evidence).json()
    assert.equal(scope.nodeId, node.nodeId)
    assert.equal(scope.componentId, 'client-ui')
    const trace = page.waitForResponse(response => response.status() === 200
      && new URL(response.url()).pathname === '/api/telemetry/query'
      && new URL(response.url()).searchParams.get('traceId') === traceId)
    await diagnosis.getByRole('button', { name: '打开关联 Trace' }).click()
    const traceQuery = new URL((await trace).url()).searchParams
    assert.equal(traceQuery.get('nodeId'), node.nodeId)
    assert.equal(traceQuery.get('since'), scope.since)
    assert.equal(traceQuery.get('until'), scope.until)
    await diagnosis.getByText('Trace 瀑布图', { exact: true }).waitFor()
    await diagnosis.getByRole('row').filter({ hasText: 'ui.render' }).getByText('最早开始的失败').waitFor()
    const slowest = diagnosis.getByRole('row').filter({ hasText: 'ui.load' })
    await slowest.getByText('最慢 Span').waitFor()
    await slowest.getByText('+100 ms · 400 ms', { exact: true }).waitFor()
    await diagnosis.getByText('检测到时序偏差').waitFor()
    await diagnosis.getByText('采集覆盖未知', { exact: true }).waitFor()
    await slowest.getByText('父子链不完整', { exact: true }).waitFor()
    const logRequest = () => page.waitForResponse(response => response.status() === 200
      && new URL(response.url()).pathname === '/api/server-logs/query')
    const logs = logRequest()
    await diagnosis.getByRole('button', { name: '查看关联服务端日志' }).click()
    const logQuery = new URL((await logs).url()).searchParams
    assert.equal(logQuery.get('traceId'), traceId)
    assert.equal(logQuery.get('since'), scope.since)
    assert.equal(logQuery.get('until'), scope.until)
    const exactUrl = page.url()
    const refreshedLogs = logRequest()
    await page.reload()
    await refreshedLogs
    assert.equal(page.url(), exactUrl)
    await page.goBack()
    await diagnosis.getByRole('button', { name: '查看关联服务端日志' }).waitFor()
    assert.equal(new URL(page.url()).searchParams.get('node'), node.nodeId)
    const problemRoute = '**/api/evidence/problems?*'
    await page.route(problemRoute, async route => { await route.fulfill({ status: 503, body: 'test: problem query unavailable' }) })
    await diagnosis.getByRole('button', { name: '问题证据', exact: true }).click()
    await diagnosis.getByRole('button', { name: '刷新证据' }).click()
    await diagnosis.getByRole('group', { name: '证据来源' }).getByText('问题证据查询失败', { exact: true }).waitFor()
    await diagnosis.getByText('操作失败', { exact: true }).waitFor()
    assert.equal(await diagnosis.getByText('1 个组件缺少问题证据', { exact: true }).count(), 0)
    await page.unroute(problemRoute)
    await diagnosis.getByRole('button', { name: '刷新证据' }).click()
    await diagnosis.getByRole('button', { name: '打开关联 Trace', exact: true }).waitFor()
  } finally {
    await browser?.close()
    await control?.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Control UI pulls and downloads sanitized client logs via Daemon + FsStorage even when Core is stopped', {
  category: 'harness',
  timeout: 90_000,
  reason: 'Real-browser E2E for PR #1436 on-demand client local log pull (Control UI -> FsStorage presigned upload -> Daemon fallback while Core is stopped -> signed download -> redaction & audit verification).',
}, async () => {
  const { createHash } = await import('node:crypto')
  const { createServer } = await import('node:http')
  const { gunzipSync } = await import('node:zlib')
  const { CONTROL_CLIENT_LOGS_STORAGE_BINDING } = await import('../../../src/client-log-storage.js')
  const { startDaemon } = await import('../../../../framework/client/daemon/src/runtime.js')

  const root = await mkdtemp(join(tmpdir(), 'control-collect-logs-e2e-'))
  const storageRoot = join(root, 'object-store')
  const daemonDataDir = join(root, 'daemon-node')
  const daemonLogDir = join(daemonDataDir, 'logs')
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    const built = await buildControlBrowserAssets()
    const assets = createControlAssets(built.manifest, built.files)
    control = await createTeamsServer({
      environmentPlugins: { defaults: [], disabled: [], config: {} },
      dataFile: join(root, 'control.json'),
      baselineComponents: [],
      controlAssets: assets,
      objectStorage: {
        schemaVersion: 1,
        stores: {
          'local-logs': { provider: 'fs', root: storageRoot, basePrefix: 'test/logs/' },
        },
        bindings: {
          [CONTROL_CLIENT_LOGS_STORAGE_BINDING]: {
            store: 'local-logs',
            permissions: ['upload', 'download'],
            maxUploadBytes: 5 * 1024 * 1024,
            maxAccessTtlSeconds: 300,
          },
        },
      },
    })
    const post = async <T>(path: string, body: unknown, credential = ''): Promise<T> => {
      const response = await fetch(control!.url + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) },
        body: JSON.stringify(body),
      })
      if (!response.ok) throw Error(`HTTP ${response.status} ${path}: ${await response.text()}`)
      return response.json() as Promise<T>
    }
    const session = await post<{ accessToken: string; refreshToken: string; userId: string }>(
      '/api/admin/bootstrap',
      { username: 'log-owner', password: 'owner-password' },
    )
    const node = await post<{ nodeId: string; credential: string }>(
      '/api/nodes/register',
      { hostname: 'CoreStoppedClient', platform: process.platform },
      session.accessToken,
    )

    await mkdir(join(daemonLogDir, 'client-core'), { recursive: true })
    await mkdir(join(daemonLogDir, 'runner-client-core'), { recursive: true })
    await writeFile(
      join(daemonLogDir, 'client-core/current.jsonl'),
      `${JSON.stringify({ at: '2026-12-16T10:00:00Z', process: 'client-core', message: `core-stopped-diagnostic ${node.credential}` })}\n`,
    )
    await writeFile(
      join(daemonLogDir, 'runner-client-core/current.jsonl'),
      `${JSON.stringify({ at: '2026-12-16T10:00:01Z', process: 'runner-client-core', message: 'runner-stopped-marker' })}\n`,
    )

    const probe = createServer()
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
    const stoppedCorePort = (probe.address() as { port: number }).port
    await new Promise<void>(resolve => probe.close(() => resolve()))

    daemon = await startDaemon({
      port: 0,
      corePort: stoppedCorePort,
      gatewayPort: 1,
      credential: 'daemon-local-secret',
      dataDir: daemonDataDir,
      serverUrl: control.url,
      nodeId: node.nodeId,
      nodeCredential: node.credential,
      heartbeatMs: 50,
    })

    const onlineDeadline = Date.now() + 10_000
    while (Date.now() < onlineDeadline) {
      const nodesRes = await fetch(`${control.url}/api/nodes`, { headers: { authorization: `Bearer ${session.accessToken}` } })
      const nodes = await nodesRes.json() as Array<{ id: string; health?: string }>
      if (nodes.some(item => item.id === node.nodeId && item.health !== 'offline')) break
      await new Promise(resolve => setTimeout(resolve, 100))
    }

    browser = await launchTestBrowser()
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
    await context.addInitScript(value => sessionStorage.setItem('icode-session', value), JSON.stringify(session))
    const page = await context.newPage()
    const pageErrors: string[] = []
    page.on('pageerror', error => pageErrors.push(error.message))

    await page.goto(`${control.url}/?view=clients&node=${encodeURIComponent(node.nodeId)}&tab=operations`)
    const drawer = page.locator('.ant-drawer-open')
    await drawer.waitFor({ timeout: 20_000 })
    await drawer.getByText('操作与批次记录仅当前管理员可见').waitFor({ timeout: 15_000 })

    const actionTypeDropdown = await openAntdSelectDropdown(page, drawer.getByRole('combobox', { name: '操作类型' }))
    await actionTypeDropdown.locator('.ant-select-item-option')
      .filter({ hasText: '拉取本地日志' })
      .click()
    await drawer.getByRole('button', { name: '下发操作' }).click()

    const downloadButton = drawer.getByRole('button', { name: '下载日志' }).first()
    await downloadButton.waitFor({ timeout: 20_000 })
    await drawer.getByText('已上传', { exact: true }).first().waitFor({ timeout: 10_000 })

    const downloadUrlResponsePromise = page.waitForResponse(
      response => response.request().method() === 'POST'
        && /\/api\/operations\/[0-9a-f-]+\/log-download-url$/.test(new URL(response.url()).pathname),
    )
    await downloadButton.click()
    const downloadUrlResponse = await downloadUrlResponsePromise
    assert.equal(downloadUrlResponse.status(), 200)
    const issued = await downloadUrlResponse.json() as {
      operationId: string
      nodeId: string
      downloadUrl: string
      contentType: string
      sizeBytes: number
      sha256: string
      sources?: string
    }
    assert.equal(issued.nodeId, node.nodeId)
    assert.equal(issued.contentType, 'application/gzip')
    assert.ok(issued.downloadUrl.includes('/storage/transfer?'), `unexpected downloadUrl: ${issued.downloadUrl}`)

    const downloadedRes = await fetch(issued.downloadUrl)
    assert.equal(downloadedRes.status, 200)
    const gzipped = Buffer.from(await downloadedRes.arrayBuffer())
    assert.equal(gzipped.length, issued.sizeBytes)
    assert.equal(createHash('sha256').update(gzipped).digest('hex'), issued.sha256)
    const decompressed = gunzipSync(gzipped).toString('utf8')
    assert.ok(decompressed.includes('core-stopped-diagnostic [REDACTED]'), `missing redacted core log: ${decompressed}`)
    assert.ok(decompressed.includes('runner-stopped-marker'), `missing runner log: ${decompressed}`)
    assert.equal(decompressed.includes(node.credential), false, 'raw node credential must be redacted from collected logs')

    const auditRes = await fetch(`${control.url}/api/audit/events?category=diagnostics-export`, {
      headers: { authorization: `Bearer ${session.accessToken}` },
    })
    assert.equal(auditRes.status, 200)
    const audit = await auditRes.json() as { items: Array<{ action: string; target?: Record<string, unknown> }> }
    assert.ok(
      audit.items.some(item => item.action === 'POST /api/operations/log-download-url' && item.target?.operationId === issued.operationId),
      'diagnostics-export audit entry missing for collect-logs download',
    )
    assert.deepEqual(pageErrors, [])
  } finally {
    await browser?.close()
    await daemon?.close()
    await control?.close()
    await rm(root, { recursive: true, force: true })
  }
})

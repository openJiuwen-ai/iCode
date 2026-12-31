// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { assertLocatorChecked, addModuleScript, launchTestBrowser, type TestBrowser, assertLocatorInnerText, assertLocatorText } from '../../../../engineering/testing/browser.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { packDataAccess } from '../../../domain/data-access/pack.js'
import { listFreshnessText } from '../../../domain/data-access/src/client/ui/list-state.js'
import type { DataRecordSummary, ItemsQueryResponse, MessageStats, SessionTreeChild } from '../../../../business/domain/data-access/src/contract.js'

const PRODUCT = {
  id: 'agent-session', version: 1, display_name: 'Agent 会话数据', description: '开发会话清单',
  filters: ['started_at'], schema_ref: 'docs/specs/data-opening.md',
  data_form: 'session-tree', data_origin: 'data-platform',
  stats: { records: 1, objects: 1 },
}

const recordBody = (key: string, parent?: string, messageStats?: MessageStats): DataRecordSummary => ({
  session_id: key, snapshot_id: `snap_${key}`, checkpoint_reason: 'session_end',
  started_at: '2026-08-12T14:00:00.000Z', user_id: 'u_li', team_id: 'team_hw', team_path: ['team_hw'],
  ...(parent ? { lineage: { parent_session_id: parent } } : {}),
  repository_identities: ['github.com/org/repo-b'],
  index: {
    agent_profile: 'chnode-pro', model: 'chrys-max', tools: ['edit_file'], skills: [], mcps: [],
    sub_agents: [], commits: [], pull_requests: [], diffs: [],
  },
  object: { ref: `obj_demo_${key}`, sha256: 'a'.repeat(64), bytes: 128, format_version: 2 },
  ...(messageStats ? { message_stats: messageStats } : {}),
  preview: '示例首次输入',
})

interface MockReply { status?: number; body: unknown }

interface CapturedRequest { action: string; key?: string; object_id?: string; max_bytes?: number; filters?: Record<string, unknown>; dimensions?: string[]; messages?: boolean; group_id?: string; group_ids?: string[]; enabled?: boolean; page_cursor?: string; mine?: boolean }

let cachedDataAccessArtifact: ReturnType<typeof packDataAccess> | undefined
const getDataAccessArtifact = (root: string) =>
  cachedDataAccessArtifact ??= packDataAccess('1.0.0', join(root, 'data-access.json'))

const mountTreePage = async (browser: TestBrowser, root: string, respond: (input: CapturedRequest) => MockReply | Promise<MockReply>, origin = 'http://data-access.test', hash = '', contributionId = 'data-access-page') => {
  const artifact = await getDataAccessArtifact(root)
  const page: Page = await browser.newPage({ timezoneId: 'Asia/Shanghai' })
  const requests: CapturedRequest[] = []
  await page.route(`${origin}/**`, async route => {
    if (route.request().resourceType() === 'document') {
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<main id="root"></main>' })
      return
    }
    const input = route.request().postDataJSON() as CapturedRequest
    requests.push(input)
    const reply = await respond(input)
    await route.fulfill({ status: reply.status ?? 200, contentType: 'application/json', body: JSON.stringify(reply.body) })
  })
  await page.goto(`${origin}${hash}`)
  await addModuleScript(page, `import { mount } from 'data:text/javascript;base64,${Buffer.from(artifact.files['ui.js']!).toString('base64')}';\nglobalThis.__mountDataAccess = mount;`)
  await page.evaluate(contributionId => (globalThis as unknown as { __mountDataAccess(root: HTMLElement, context: { contributionId: string; observation: unknown }): void }).__mountDataAccess(document.querySelector('#root')!, { contributionId, observation: { tracedFetch(_name: string, url: string, init: RequestInit) { return fetch(url, init) } } }), contributionId)
  return { page, requests }
}

const baseRespond = (
  items: DataRecordSummary[],
  tree: (key: string) => MockReply,
  objects?: (objectId: string) => MockReply | Promise<MockReply>,
) => (input: { action: string; key?: string; object_id?: string }): MockReply | Promise<MockReply> => {
  if (input.action === 'products.list') return { body: { result: { products: [PRODUCT] } } }
  if (input.action === 'options.list') {
    return { body: { result: { teams: [], users: [] } } }
  }
  if (input.action === 'items.query') return { body: { result: { items, data_fresh_through: '2026-09-17T00:00:00.000Z', projection_lag_seconds: 0, stale: false } } }
  if (input.action === 'session.tree') return tree(input.key ?? '')
  if (input.action === 'objects.get') return objects?.(input.object_id ?? '') ?? { status: 404, body: { error: 'object not found' } }
  return { status: 400, body: { error: `unsupported data-access action: ${input.action}` } }
}

const listSyncButton = (page: Page) =>
  page.getByRole('button', { name: '刷新', exact: true }).and(page.locator('.ui-button-secondary'))

caseTest('data-access page mount expands the first product and loads its records', { category: 'unit', reason: 'A real browser mount proves the initial product query is not dropped by the page loading lock.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-'))
  const browser = await launchTestBrowser()
  try {
    const artifact = await packDataAccess('1.0.0', join(root, 'data-access.json'))
    const page = await browser.newPage()
    const actions: string[] = []
    await page.route('http://data-access.test/**', async route => {
      if (route.request().resourceType() === 'document') {
        await route.fulfill({ status: 200, contentType: 'text/html', body: '<main id="root"></main>' })
        return
      }
      const input = route.request().postDataJSON() as { action: string }
      actions.push(input.action)
      const result = input.action === 'products.list' ? {
        products: [{
          id: 'agent-session', version: 1, display_name: 'Agent 会话数据', description: '开发会话清单',
          filters: ['started_at'], schema_ref: 'docs/specs/data-opening.md',
          data_form: 'session-tree', data_origin: 'data-platform',
          stats: { records: 0, objects: 0 },
        }],
      } : input.action === 'access.list' ? {
        revision: 1, groups: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: '数据团队', ownerUserId: '11111111-1111-4111-8111-111111111111', userIds: ['11111111-1111-4111-8111-111111111111'], sharing: true, manageable: true }],
      } : {
        items: [], data_fresh_through: '2026-09-17T00:00:00.000Z', projection_lag_seconds: 0, stale: false,
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result }) })
    })
    await page.goto('http://data-access.test')
    await addModuleScript(page, `import { mount } from 'data:text/javascript;base64,${Buffer.from(artifact.files['ui.js']!).toString('base64')}';\nglobalThis.__mountDataAccess = mount;`)
    await page.evaluate(() => (globalThis as unknown as { __mountDataAccess(root: HTMLElement, context: { contributionId: string; observation: unknown }): void }).__mountDataAccess(document.querySelector('#root')!, { contributionId: 'data-access-page', observation: { tracedFetch(_name: string, url: string, init: RequestInit) { return fetch(url, init) } } }))
    await page.getByText('当前筛选条件下暂无记录。').waitFor()
    assert.deepEqual(actions, ['options.list', 'access.list', 'products.list', 'items.query'])
    assert.equal(await page.locator('input[aria-label="群组"]').count(), 1, '群组筛选候选独立于记录来源团队维度')
    assert.equal(await page.getByRole('button', { name: '筛选' }).getAttribute('aria-expanded'), 'false')
    assert.ok(await page.evaluate(() => !!document.querySelector('#data-access-list-styles')?.textContent?.includes('.da-page .ui-section')),
      'list stylesheet must survive the mount-time container reset')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('list stats follow filter changes: stats.query fires on apply, the two-part stats line and filtered total pages render, reset restores the authorized totals', { category: 'unit', reason: 'P1 筛选统计（§筛选统计）：统计行与总页数跟随筛选走 stats.query；重置恢复 products.list 口径且不再发统计请求；统计到达只原地更新两个 span，不重绘筛选表单。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-stats-'))
  const browser = await launchTestBrowser()
  try {
    const product = { ...PRODUCT, stats: { records: 1523, objects: 890 } }
    const { page, requests } = await mountTreePage(browser, root, input => {
      if (input.action === 'products.list') return { body: { result: { products: [product], can_manage: false } } }
      if (input.action === 'options.list') return { body: { result: { teams: [], users: [] } } }
      if (input.action === 'items.query') return { body: { result: { items: [recordBody('sess_a')], data_fresh_through: '2026-09-17T00:00:00.000Z', projection_lag_seconds: 0, stale: false } } }
      if (input.action === 'stats.query') return { body: { result: { records: 86, objects: 61, users: 12, data_fresh_through: '2026-09-17T00:00:00.000Z', projection_lag_seconds: 0, stale: false } } }
      return { status: 400, body: { error: `unsupported data-access action: ${input.action}` } }
    })
    await page.getByText('1523 条记录 · 890 个资源').waitFor()
    assert.ok(!requests.some(request => request.action === 'stats.query'), 'stats.query must not fire before any filter is applied')
    const pagerText = () => page.locator('.da-pager span').first().innerText()
    assert.match(await pagerText(), /共 77 页/, '未筛选时总页数由 products.list 统计推算')

    await page.getByRole('button', { name: '筛选' }).click()
    await page.getByRole('textbox', { name: '会话ID' }).fill('sess_x')
    await page.getByRole('button', { name: '应用筛选' }).click()
    await page.getByText('授权 1523 条 · 筛选命中 86 条记录 · 61 个资源').waitFor()
    await page.waitForFunction(() => document.querySelector('.da-pager span')?.textContent?.includes('共 5 页'))
    const statsRequests = requests.filter(request => request.action === 'stats.query')
    assert.equal(statsRequests.length, 1, '筛选变化恰好发起一次 stats.query')
    assert.deepEqual(statsRequests[0].filters, { session_id: ['sess_x'] }, '统计请求携带与列表相同的筛选')

    await page.getByRole('button', { name: '重置' }).click()
    await page.getByText('1523 条记录 · 890 个资源').waitFor()
    await page.waitForFunction(() => document.querySelector('.da-pager span')?.textContent?.includes('共 77 页'))
    assert.equal(requests.filter(request => request.action === 'stats.query').length, 1, '重置回未筛选恢复 products.list 口径，不再发 stats.query')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('stats panel opens on demand with seven dimensions, window chips refetch list and stats together, and reopening refetches', { category: 'unit', reason: 'P2 列表统计面板：默认收起、打开才发带七维度（含 user_detail）+ messages:true 的 stats.query（挂载/未打开不发——列表路径不为聚合买单）；口径行/时间窗 chips/四张指标卡/消息合计行（富化进度如实呈现）/六维度 TopN 渲染（team/user 桶 ID 经候选名映射，空维度显式暂无数据）；时间窗 chip 写回 startedFrom 日期输入并同路重取 items.query+stats.query；收起再打开重新取数。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-panel-'))
  const browser = await launchTestBrowser()
  try {
    const product = { ...PRODUCT, stats: { records: 1523, objects: 890 } }
    const statsResult = {
      records: 86, objects: 61, users: 12, teams: 3,
      by_dimension: {
        model: [{ value: 'chrys-max', records: 86 }],
        team: [{ value: 'team_hw', records: 86 }],
        user: [{ value: 'u_li', records: 86 }],
        tool: [{ value: 'edit_file', records: 80 }, { value: 'run_tests', records: 45 }],
        skill: [], mcp: [],
        user_detail: [{ value: 'u_li', records: 86, last_active: '2026-09-16T10:00:00.000Z', top_model: 'chrys-max' }],
      },
      messages: { total: 900, input: 100, thinking: 120, output: 300, tool_call: 150, tool_result: 160, other: 70, turns: 100, enriched_records: 80 },
      data_fresh_through: '2026-09-17T00:00:00.000Z', projection_lag_seconds: 0, stale: false,
    }
    const { page, requests } = await mountTreePage(browser, root, input => {
      if (input.action === 'products.list') return { body: { result: { products: [product], can_manage: false } } }
      if (input.action === 'options.list') {
        return { body: { result: { teams: [{ id: 'team_hw', name: '硬件组' }], users: [{ id: 'u_li', username: 'li-wei' }] } } }
      }
      if (input.action === 'items.query') return { body: { result: { items: [recordBody('sess_a')], data_fresh_through: '2026-09-17T00:00:00.000Z', projection_lag_seconds: 0, stale: false } } }
      if (input.action === 'stats.query') return { body: { result: statsResult } }
      return { status: 400, body: { error: `unsupported data-access action: ${input.action}` } }
    })
    const panelButton = page.getByRole('button', { name: '打开或收起 Agent 会话数据 统计面板' })
    await page.getByText('sess_a').waitFor()
    assert.ok(!requests.some(request => request.action === 'stats.query'), '挂载与首屏加载不发 stats.query（面板默认收起）')
    assert.equal(await panelButton.getAttribute('aria-expanded'), 'false')

    await panelButton.click()
    await page.waitForFunction(() => document.querySelectorAll('.da-stats-panel .da-stat-card').length === 4)
    assert.equal(await panelButton.getAttribute('aria-expanded'), 'true')
    await assertLocatorInnerText(page.locator('.da-stats-panel > p').first(), /^当前口径：授权范围全量 · 数据同步至 2026-09-17 08:00/, '无筛选口径行 = 授权全量 + freshSpan 同文')
    assert.deepEqual(await page.locator('.da-stats-panel .da-stat-value').allInnerTexts(), ['86', '61', '12', '3'], '指标卡：记录/资源/活跃用户/活跃团队')
    assert.deepEqual(await page.locator('.da-stats-panel .da-stat-label').allInnerTexts(), ['记录', '资源', '活跃用户', '活跃团队'])
    await page.getByText('chrys-max · 86 条 (100%)').waitFor()
    await page.getByText('edit_file · 80 条 (93%)').waitFor()
    await page.getByText('run_tests · 45 条 (52%)').waitFor()
    assert.ok(await page.getByText('硬件组 · 86 条 (100%)').count(), 'team 桶 ID 经候选映射为团队名')
    assert.ok(await page.getByText('li-wei · 86 条 (100%)').count(), 'user 桶 ID 经候选映射为用户名')
    assert.equal(await page.getByText('暂无数据').count(), 2, 'skill/mcp 空维度显示暂无数据')
    await page.getByText('消息合计：输入 100 · 思考 120 · 输出 300 · 工具调用 150 · 工具结果 160 · 其他 70 · 轮次 100（富化中：已覆盖 80/86 条）').waitFor()
    assert.equal(await page.getByRole('button', { name: '全部', exact: true }).getAttribute('aria-pressed'), 'true', 'startedFrom 为空时命中「全部」')
    const statsRequests = requests.filter(request => request.action === 'stats.query')
    assert.equal(statsRequests.length, 1, '打开面板恰好发起一次 stats.query')
    assert.deepEqual(statsRequests[0].dimensions, ['model', 'team', 'user', 'tool', 'skill', 'mcp', 'user_detail'], '面板统计请求携带全部七个维度')
    assert.equal(statsRequests[0].messages, true, '面板统计请求携带 messages:true（消息合计）')
    assert.equal(statsRequests[0].filters, undefined, '无筛选时统计请求不携带 filters')

    const expectedFrom = await page.evaluate(() => {
      const date = new Date()
      date.setDate(date.getDate() - 7)
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    })
    await page.getByRole('button', { name: '近7天' }).click()
    await page.waitForFunction(() => document.querySelector('.da-stats-windows [aria-pressed="true"]')?.textContent === '近7天')
    await page.waitForFunction(() => document.querySelector('.da-stats-panel')?.textContent?.includes('当前口径：筛选命中 86 条'))
    assert.equal(await page.locator('input[aria-label="开始时间 ≥"]').inputValue(), expectedFrom, 'chip 写回 startedFrom 日期输入')
    const datedStats = requests.filter(request => request.action === 'stats.query' && request.dimensions)
    assert.equal(datedStats.length, 2, '时间窗变化重取面板统计')
    assert.deepEqual(datedStats[1].filters, { started_from: expectedFrom }, '统计请求携带 started_from 筛选')
    const datedItems = requests.filter(request => request.action === 'items.query' && request.filters)
    assert.equal(datedItems.length, 1, '时间窗变化同路重取列表')
    assert.deepEqual(datedItems[0].filters, { started_from: expectedFrom })

    await panelButton.click()
    await page.waitForFunction(() => (document.querySelector('.da-stats-panel') as HTMLElement | null)?.hidden === true)
    assert.equal(requests.filter(request => request.action === 'stats.query').length, 2, '收起面板不触发统计请求')
    await panelButton.click()
    await page.waitForFunction(() => {
      const panel = document.querySelector('.da-stats-panel') as HTMLElement | null
      return !!panel && !panel.hidden && !!panel.textContent?.includes('chrys-max')
    })
    const finalStats = requests.filter(request => request.action === 'stats.query')
    assert.equal(finalStats.length, 3, '收起再打开重新取数')
    assert.deepEqual(finalStats[2].filters, { started_from: expectedFrom }, '重开沿用当前筛选口径')
    assert.deepEqual(finalStats[2].dimensions, ['model', 'team', 'user', 'tool', 'skill', 'mcp', 'user_detail'])
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('stats panel message totals omit the progress hint at full coverage and show an enriching note when messages are absent', { category: 'unit', reason: 'P4 面板消息合计边界：enriched_records = records（富化全覆盖）时合计行不追加进度提示（全量口径不制造焦虑）；messages 缺席 = 富化未开始，显「消息统计富化中…」而非空白或 0（缺席 ≠ 0）。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-panel-msgs-'))
  const browser = await launchTestBrowser()
  try {
    let statsCalls = 0
    const { page } = await mountTreePage(browser, root, input => {
      if (input.action === 'products.list') return { body: { result: { products: [PRODUCT], can_manage: false } } }
      if (input.action === 'options.list') return { body: { result: { teams: [], users: [] } } }
      if (input.action === 'items.query') return { body: { result: { items: [recordBody('sess_a')], data_fresh_through: '2026-09-17T00:00:00.000Z', projection_lag_seconds: 0, stale: false } } }
      if (input.action === 'stats.query') {
        statsCalls++
        const messages = statsCalls === 1
          ? { messages: { total: 40, input: 10, thinking: 8, output: 12, tool_call: 4, tool_result: 4, other: 2, turns: 10, enriched_records: 2 } }
          : {}
        return { body: { result: { records: 2, objects: 2, users: 1, teams: 1, ...messages, data_fresh_through: '2026-09-17T00:00:00.000Z', projection_lag_seconds: 0, stale: false } } }
      }
      return { status: 400, body: { error: `unsupported data-access action: ${input.action}` } }
    })
    const panelButton = page.getByRole('button', { name: '打开或收起 Agent 会话数据 统计面板' })
    await page.getByText('sess_a').waitFor()
    await panelButton.click()
    await page.getByText('消息合计：输入 10 · 思考 8 · 输出 12 · 工具调用 4 · 工具结果 4 · 其他 2 · 轮次 10', { exact: true }).waitFor()
    assert.equal(await page.getByText('富化中：已覆盖', { exact: false }).count(), 0, 'enriched_records = records 时不追加富化进度')
    await panelButton.click()
    await page.waitForFunction(() => (document.querySelector('.da-stats-panel') as HTMLElement | null)?.hidden === true)
    await panelButton.click()
    await page.getByText('消息统计富化中…', { exact: true }).waitFor()
    assert.equal(await page.getByText('消息合计：', { exact: false }).count(), 0, 'messages 缺席时不渲染合计行')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('user activity table renders from user_detail buckets as a plain read-only table', { category: 'unit', reason: 'P3 用户活跃明细：user_detail 不进分布小节循环，单独渲染「用户活跃」表（用户=候选映射展示名/未命中原 ID、会话数、最后活跃本地时区、主要模型缺席显 —）；下钻交互已移除——用户列是纯文本，不含任何可点按钮。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-userdrill-'))
  const browser = await launchTestBrowser()
  try {
    const product = { ...PRODUCT, stats: { records: 1523, objects: 890 } }
    const statsResult = {
      records: 86, objects: 61, users: 2, teams: 1,
      by_dimension: {
        user_detail: [
          { value: 'u_li', records: 60, last_active: '2026-09-16T10:00:00.000Z', top_model: 'chrys-max' },
          { value: 'u_wang', records: 26, last_active: '2026-09-15T02:30:00.000Z' },
        ],
      },
      data_fresh_through: '2026-09-17T00:00:00.000Z', projection_lag_seconds: 0, stale: false,
    }
    const { page, requests } = await mountTreePage(browser, root, input => {
      if (input.action === 'products.list') return { body: { result: { products: [product], can_manage: false } } }
      if (input.action === 'options.list') {
        return { body: { result: { teams: [], users: [{ id: 'u_li', username: 'li-wei' }, { id: 'u_wang', username: 'wang-fang' }] } } }
      }
      if (input.action === 'items.query') return { body: { result: { items: [recordBody('sess_a')], data_fresh_through: '2026-09-17T00:00:00.000Z', projection_lag_seconds: 0, stale: false } } }
      if (input.action === 'stats.query') return { body: { result: statsResult } }
      return { status: 400, body: { error: `unsupported data-access action: ${input.action}` } }
    })
    await page.getByText('sess_a').waitFor()
    await page.getByRole('button', { name: '打开或收起 Agent 会话数据 统计面板' }).click()
    await page.waitForFunction(() => document.querySelectorAll('.da-stats-user-table tbody tr').length === 2)

    assert.deepEqual(await page.locator('.da-stats-user-table th').allInnerTexts(), ['用户', '会话数', '最后活跃', '主要模型'])
    const rows = page.locator('.da-stats-user-table tbody tr')
    await assertLocatorInnerText(rows.nth(0), /li-wei\t60\t2026-09-16 18:00\tchrys-max/)
    await assertLocatorInnerText(rows.nth(1), /wang-fang\t26\t2026-09-15 10:30\t—/, 'top_model 缺席显示 —')
    assert.equal(await page.locator('.da-stats-user-table button').count(), 0, '用户活跃表纯展示，不含按钮')
    assert.equal(requests.filter(request => request.action === 'items.query' && request.filters).length, 0, '无下钻即无筛选重取')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('list rows expose preview and account names with team/user filter candidates from options.list', { category: 'unit', reason: '列表可读性（§demo）：首次输入列 + 账号名列（title 保留原始 ID）+ 团队/用户下拉候选（options.list：团队=本人可见群组、用户=账号目录）；筛选提交恒为 ID。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-options-'))
  const browser = await launchTestBrowser()
  const TEAM_ID = '11111111-1111-4111-8111-111111111111'
  const USER_ID = '22222222-2222-4222-8222-222222222222'
  try {
    const item = { ...recordBody('sess_opt'), preview: '帮我看下构建失败原因', user_name: 'li-wei', total_tokens: 12450 }
    const { page, requests } = await mountTreePage(browser, root, input => {
      if (input.action === 'products.list') return { body: { result: { products: [PRODUCT] } } }
      if (input.action === 'options.list') {
        return { body: { result: { teams: [{ id: TEAM_ID, name: '数据团队' }], users: [{ id: USER_ID, username: 'admin' }] } } }
      }
      if (input.action === 'items.query') return { body: { result: { items: [item], data_fresh_through: '2026-09-17T00:00:00.000Z', projection_lag_seconds: 0, stale: false } } }
      return { status: 400, body: { error: `unsupported data-access action: ${input.action}` } }
    })
    await page.getByText('帮我看下构建失败原因').waitFor()
    assert.deepEqual(await page.locator('thead th').allTextContents(), ['', '会话', '用户', '团队', 'Tokens', '开始时间', '状态'])
    const nameCell = page.locator('tbody tr td').nth(2)
    await assertLocatorText(nameCell, 'li-wei')
    assert.equal(await nameCell.getAttribute('title'), 'u_li')
    const tokensCell = page.locator('tbody tr td').nth(4)
    await assertLocatorText(tokensCell, '12.4k')
    const primarySearch = page.getByRole('searchbox', { name: '搜索会话' })
    await primarySearch.fill('构建失败')
    const queryDone = page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON()?.action === 'items.query')
    await page.getByRole('button', { name: '搜索', exact: true }).click()
    await queryDone
    await page.waitForFunction(() => document.querySelector('.da-pager span')?.textContent?.includes('搜索 构建失败'))
    assert.deepEqual(requests.filter(request => request.action === 'items.query').at(-1)?.filters, { query: '构建失败' })
    await primarySearch.fill('')
    await primarySearch.press('Enter')
    await page.waitForFunction(() => document.querySelector('.da-pager span')?.textContent?.includes('未筛选'))
    await page.getByRole('button', { name: '筛选' }).click()
    const teamInput = page.getByRole('textbox', { name: '团队' })
    await teamInput.click()
    const teamPanel = page.getByRole('listbox', { name: '团队候选' })
    await teamPanel.getByText('数据团队', { exact: true }).click()
    const teamChip = page.locator('span').filter({ hasText: '数据团队×' })
    await assertLocatorText(teamChip, '数据团队×')
    const userInput = page.getByRole('textbox', { name: '用户' })
    await userInput.fill('adm')
    const userPanel = page.getByRole('listbox', { name: '用户候选' })
    await userPanel.getByText('admin', { exact: true }).click()
    const userChip = page.locator('span').filter({ hasText: 'admin×' })
    await assertLocatorText(userChip, 'admin×')
    await page.getByRole('textbox', { name: '会话ID' }).fill('sess_manual_1')
    await page.getByRole('button', { name: '应用筛选' }).click()
    let filtered = requests.find(request => request.action === 'items.query' && request.filters && 'team_id' in request.filters)
    for (let attempt = 0; !filtered && attempt < 50; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 100))
      filtered = requests.find(request => request.action === 'items.query' && request.filters && 'team_id' in request.filters)
    }
    assert.ok(filtered, '应用筛选后应发出带 filters 的 items.query')
    assert.deepEqual(filtered.filters, { team_id: [TEAM_ID], user_id: [USER_ID], session_id: ['sess_manual_1'] })
    assert.ok(requests.some(request => request.action === 'options.list'), '页面加载应拉取团队/用户候选')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('combobox re-filters candidates on every input while the panel stays open', { category: 'unit', reason: '组合框「输入即过滤候选」：面板已打开时输入事件必须按当前输入重渲染候选（此前 openPanel 对已打开面板一律 return，输入被静默忽略）；fixture 放 ≥2 个候选——单候选下「过滤/未过滤」断言都过，正是该缺陷此前漏检的原因；按 label 与 value 片段均可过滤，未命中给显式提示，清空恢复全量。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-combo-filter-'))
  const browser = await launchTestBrowser()
  const TEAM_A = '11111111-1111-4111-8111-111111111111'
  const TEAM_B = '33333333-3333-4333-8333-333333333333'
  try {
    const item = { ...recordBody('sess_combo'), team_id: TEAM_A }
    const { page } = await mountTreePage(browser, root, input => {
      if (input.action === 'products.list') return { body: { result: { products: [PRODUCT] } } }
      if (input.action === 'options.list') {
        return { body: { result: { teams: [{ id: TEAM_A, name: '数据团队' }, { id: TEAM_B, name: '平台团队' }], users: [] } } }
      }
      if (input.action === 'items.query') return { body: { result: { items: [item], data_fresh_through: '2026-09-17T00:00:00.000Z', projection_lag_seconds: 0, stale: false } } }
      return { status: 400, body: { error: `unsupported data-access action: ${input.action}` } }
    })
    await page.getByText('sess_combo', { exact: true }).waitFor()
    await page.getByRole('button', { name: '筛选' }).click()
    const teamInput = page.getByRole('textbox', { name: '团队' })
    await teamInput.click()
    const teamPanel = page.getByRole('listbox', { name: '团队候选' })
    await teamPanel.getByText('数据团队', { exact: true }).waitFor()
    assert.ok(await teamPanel.getByText('平台团队', { exact: true }).isVisible(), '面板初始呈现全部候选（2 个）')
    await teamInput.fill('平台')
    await teamPanel.getByText('数据团队', { exact: true }).waitFor({ state: 'detached' })
    assert.ok(await teamPanel.getByText('平台团队', { exact: true }).isVisible(), '输入即过滤：仅剩命中候选')
    await teamInput.fill('33333333')
    await teamPanel.getByText('数据团队', { exact: true }).waitFor({ state: 'detached' })
    assert.ok(await teamPanel.getByText('平台团队', { exact: true }).isVisible(), '候选 value 参与匹配')
    await teamInput.fill('不存在组')
    await teamPanel.getByText('无匹配候选，回车按原值加入', { exact: true }).waitFor()
    await teamInput.fill('')
    await teamPanel.getByText('数据团队', { exact: true }).waitFor()
    assert.ok(await teamPanel.getByText('平台团队', { exact: true }).isVisible(), '清空恢复全部候选')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('csv export neutralizes formula-bearing cells so spreadsheets cannot execute them', { category: 'unit', reason: 'Values beginning with = + - @ or Tab would be evaluated as formulas when the export opens in Excel; the escape function is exercised through the packed ui bundle exactly as shipped.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-csv-'))
  const browser = await launchTestBrowser()
  try {
    const artifact = await packDataAccess('1.0.0', join(root, 'data-access.json'))
    const page = await browser.newPage()
    await page.route('http://data-access.test/**', async route => {
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<main id="root"></main>' })
    })
    await page.goto('http://data-access.test')
    await addModuleScript(page, `import { csvEscape } from 'data:text/javascript;base64,${Buffer.from(artifact.files['ui.js']!).toString('base64')}';\nglobalThis.__csvEscape = csvEscape;`)
    const cells = await page.evaluate(() => {
      const escape = (globalThis as unknown as { __csvEscape: (value: string) => string }).__csvEscape
      return [escape('=1+1'), escape('+8613800000000'), escape('-2'), escape('@SUM(A1)'), escape('\tcmd'), escape('plain'), escape('say "hi"'), escape('2026-09-01T08:00:00.000Z'), escape('=with "quotes"')]
    })
    assert.deepEqual(cells, [
      `'"=1+1"`, `'"+8613800000000"`, `'"-2"`, `'"@SUM(A1)"`, `'"\tcmd"`,
      `"plain"`, `"say ""hi"""`, `"2026-09-01T08:00:00.000Z"`, `'"=with ""quotes"""`,
    ])
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('list header sync button triggers sync.run, refetches the list on ok and surfaces lastError on failure', { category: 'unit', reason: '手动刷新（§sync.run，2026-10-20 重设计：全员可见、无资格门控）消费面：列表头部「刷新」按钮点击后发出 sync.run 请求，ok 时清页缓存重拉当前列表页（requests 数组校验 sync.run 后紧跟 items.query）；ok=false 时在独立提示行显式呈现 lastError 且不触发重拉（显式失败优于静默兜底）；完成后按钮恢复可再触发。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-sync-'))
  const browser = await launchTestBrowser()
  const waitUntil = async (probe: () => Promise<boolean>, label: string) => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (await probe()) return
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.ok(false, `condition not met in time: ${label}`)
  }
  try {
    const item = recordBody('sess_sync')
    let syncFail = false
    const { page, requests } = await mountTreePage(browser, root, input => {
      if (input.action === 'sync.run') {
        return syncFail
          ? { body: { result: { action: 'sync.run', ok: false, lastError: 'data-platform sessions.scan failed: status 502' } } }
          : { body: { result: { action: 'sync.run', ok: true } } }
      }
      return baseRespond([item], () => ({ body: { result: { recordKey: 'sess_sync', summary: item, children: [], truncated: false } } }))(input)
    })
    await page.getByText('sess_sync', { exact: true }).waitFor()
    const syncButton = listSyncButton(page)
    const queriesBefore = requests.filter(request => request.action === 'items.query').length

    await syncButton.click()
    await waitUntil(async () => {
      const syncIndex = requests.findIndex(request => request.action === 'sync.run')
      return syncIndex >= 0 && requests.slice(syncIndex + 1).some(request => request.action === 'items.query')
    }, 'sync.run must be followed by a list refetch')
    assert.equal(requests.filter(request => request.action === 'items.query').length, queriesBefore + 1, '成功路径恰好多拉一页列表')
    assert.ok(requests.every(request => request.action !== 'session.tree'), '列表页同步不得触发详情取数')
    await waitUntil(async () => (await syncButton.textContent()) === '刷新' && !(await syncButton.isDisabled()), 'the sync button must be restored after success')

    await page.getByText(/已刷新 .*记录数未变化/).waitFor()
    syncFail = true
    await syncButton.click()
    await page.getByText('刷新异常：data-platform sessions.scan failed: status 502', { exact: true }).waitFor()
    const lastSyncIndex = requests.map(request => request.action).lastIndexOf('sync.run')
    assert.ok(!requests.slice(lastSyncIndex + 1).some(request => request.action === 'items.query'), '同步异常不得触发列表重拉')
    await waitUntil(async () => !(await syncButton.isDisabled()), 'the sync button must be restored after failure')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('successful sync refreshes authorized totals without losing the cursor, pending filters or cleared notice', { category: 'unit', reason: 'The observed 154/155 mismatch requires a new authorized product count after sync; records retain the current cursor, unapplied inputs stay editable and an old server notice must not resurrect.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-sync-totals-'))
  const browser = await launchTestBrowser()
  try {
    let synced = false
    const { page, requests } = await mountTreePage(browser, root, input => {
      if (input.action === 'products.list') return { body: { result: { products: [{ ...PRODUCT, stats: { records: synced ? 155 : 154, objects: synced ? 155 : 154 } }], sync_notice: '本轮同步前的旧告警' } } }
      if (input.action === 'sync.run') { synced = true; return { body: { result: { ok: true } } } }
      if (input.action === 'stats.query') return { body: { result: { records: 1, objects: 1, users: 1, stale: false } } }
      if (input.action === 'items.query') return { body: { result: { items: [recordBody('sess_refresh')], next_page_cursor: 'page-two', stale: false } } }
      if (input.action === 'options.list') return { body: { result: { teams: [], users: [] } } }
      return { status: 400, body: { error: `unsupported ${input.action}` } }
    })
    await page.getByText('sess_refresh', { exact: true }).waitFor()
    await page.getByRole('button', { name: '下一页', exact: true }).click()
    await page.waitForFunction(() => document.querySelector('.da-pager span')?.textContent?.includes('第 2 页'))
    await page.getByRole('button', { name: '筛选' }).click()
    const group = page.getByRole('textbox', { name: '群组', exact: true })
    await group.fill('unapplied-group')
    await page.getByRole('textbox', { name: '会话ID', exact: true }).fill('unapplied-session')
    await page.getByLabel('开始时间 ≥', { exact: true }).fill('2026-09-01')
    await group.evaluate(element => { (globalThis as unknown as { pendingFilter: Element }).pendingFilter = element })
    const badge = page.getByRole('button', { name: '同步存在告警，悬停查看详情' })
    await listSyncButton(page).click()
    await page.waitForFunction(() => document.querySelector('.ui-button-secondary')?.textContent === '刷新')
    assert.equal(requests.filter(input => input.action === 'products.list').length, 2, 'successful sync must refresh authorized totals')
    await page.getByText('155 条记录 · 155 个资源', { exact: true }).waitFor()
    await page.getByText(/已刷新 .*可见记录净增 1 条/).waitFor()
    await assertLocatorInnerText(page.locator('.da-pager span').first(), /第 2 页/)
    assert.equal(requests.filter(input => input.action === 'items.query').at(-1)?.page_cursor, 'page-two')
    assert.equal(await group.inputValue(), 'unapplied-group')
    assert.equal(await group.evaluate(element => element === (globalThis as unknown as { pendingFilter: Element }).pendingFilter), true, 'preserve the live form and its pending-commit closures')
    assert.equal(await page.getByLabel('开始时间 ≥', { exact: true }).inputValue(), '2026-09-01')
    assert.equal(await badge.count(), 0, 'a totals read must not resurrect the notice cleared by successful sync')
    await page.getByRole('button', { name: '应用筛选', exact: true }).click()
    await page.waitForFunction(() => document.querySelector('.da-pager span')?.textContent?.includes('第 1 页'))
    const filtered = requests.filter(input => input.action === 'items.query').at(-1)!
    assert.deepEqual(filtered.group_ids, ['unapplied-group'])
    assert.deepEqual(filtered.filters, { session_id: ['unapplied-session'], started_from: '2026-09-01' })
  } finally { await browser.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('sync alert badge surfaces sync_notice and manual sync failures via hover tooltip and clears on next success', { category: 'unit', reason: '同步告警 ⚠ 角标（取代常驻红色横幅）：products.list 的 sync_notice 与最近一次手动 sync.run 失败（ok:false lastError）都点亮角标，完整告警文本走 title 原生 tooltip（悬停即读，aria-label 标注），手动失败替换服务端 notice；下一次同步成功即清除，干净轮次不渲染；即时错误行保留不受影响。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-sync-alert-'))
  const browser = await launchTestBrowser()
  try {
    const item = recordBody('sess_alert')
    let syncFail = false
    let notice: string | undefined = '测试告警文本'
    const { page } = await mountTreePage(browser, root, input => {
      if (input.action === 'sync.run') {
        return syncFail
          ? { body: { result: { action: 'sync.run', ok: false, lastError: '同步炸了' } } }
          : { body: { result: { action: 'sync.run', ok: true } } }
      }
      if (input.action === 'products.list') {
        return { body: { result: { products: [PRODUCT], ...(notice ? { sync_notice: notice } : {}) } } }
      }
      return baseRespond([item], () => ({ body: { result: { recordKey: 'sess_alert', summary: item, children: [], truncated: false } } }))(input)
    })
    await page.getByText('sess_alert', { exact: true }).waitFor()
    const badge = page.getByRole('button', { name: '同步存在告警，悬停查看详情' })
    await assertLocatorText(badge, '⚠ 同步告警')
    assert.equal(await badge.getAttribute('title'), '测试告警文本')
    syncFail = true
    await listSyncButton(page).click()
    await page.getByText('刷新异常：同步炸了', { exact: true }).waitFor()
    assert.match(await badge.getAttribute('title') ?? '', /同步炸了/)
    syncFail = false
    notice = undefined
    await listSyncButton(page).click()
    await badge.waitFor({ state: 'detached' })
    assert.ok(await page.getByText('刷新异常：同步炸了').isHidden(), '新一轮同步开始时清空旧错误行')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a products.list without sync_notice is an explicit clean signal and a manual failure badge stands alone', { category: 'unit', reason: '同步告警角标双来源：products.list 不含 sync_notice 是显式「无服务端告警」，不点亮角标（此前缺席被当「维持现状」，服务端清账后旧角标只能靠手动同步成功或重挂消除）；手动 sync.run 失败的角标独立点亮与清除，服务端无 notice 时角标完全由手动失败驱动，服务端干净轮次不掩盖手动失败。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-sync-clean-'))
  const browser = await launchTestBrowser()
  try {
    const item = recordBody('sess_clean')
    let syncFail = false
    const { page } = await mountTreePage(browser, root, input => {
      if (input.action === 'sync.run') {
        return syncFail
          ? { body: { result: { action: 'sync.run', ok: false, lastError: '手动同步失败原因' } } }
          : { body: { result: { action: 'sync.run', ok: true } } }
      }
      if (input.action === 'products.list') {
        return { body: { result: { products: [PRODUCT] } } }
      }
      return baseRespond([item], () => ({ body: { result: { recordKey: 'sess_clean', summary: item, children: [], truncated: false } } }))(input)
    })
    await page.getByText('sess_clean', { exact: true }).waitFor()
    const badge = page.getByRole('button', { name: '同步存在告警，悬停查看详情' })
    assert.equal(await badge.count(), 0, '无 sync_notice 的应答不点亮角标')
    syncFail = true
    await listSyncButton(page).click()
    await page.getByText('刷新异常：手动同步失败原因', { exact: true }).waitFor()
    assert.equal(await badge.count(), 1, '手动失败角标独立点亮')
    assert.equal(await badge.getAttribute('title'), '手动同步失败原因')
    syncFail = false
    await listSyncButton(page).click()
    await badge.waitFor({ state: 'detached' })
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('tree view renders the root summary, content child and recursive session child via the public contract only', { category: 'unit', reason: 'V5 批次⑤验收消费者主链路：记录行点击进入详情（树形默认展示）→ session.tree（product+key）→ 会话详情 v2 双栏（左列 aside 对象开关/条目列表/子会话入口，右栏 viewer 承载正文）与递归子会话渲染；全程仅 products.list/options.list/items.query/items.get/session.tree/objects.get/sync.run 公开动作。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-tree-'))
  const browser = await launchTestBrowser()
  try {
    const tree = {
      recordKey: 'sess_root',
      summary: { ...recordBody('sess_root'), snapshot_id: 'snap_sess_root_20260812T140000Z_checkpoint_full' },
      children: [
        { kind: 'content', sha256: 'a'.repeat(64), bytes: 96, producer: 'data-platform', channel: 'session-transcript' } satisfies SessionTreeChild,
        { kind: 'content', sha256: 'b'.repeat(64), bytes: 64, producer: 'data-platform', channel: 'session' } satisfies SessionTreeChild,
        { kind: 'session', node: { recordKey: 'sess_child', summary: recordBody('sess_child', 'sess_root'), children: [] } } satisfies SessionTreeChild,
      ],
      truncated: false,
    }
    const { page, requests } = await mountTreePage(browser, root, baseRespond(
      [{ ...recordBody('sess_root'), snapshot_id: 'snap_sess_root_20260812T140000Z_checkpoint_full' }, recordBody('sess_child', 'sess_root')],
      () => ({ body: { result: tree } }),
    ))
    await page.getByText('sess_root', { exact: true }).click()
    await page.locator('strong[title="sess_root"]').filter({ hasText: /^会话详情：/ }).waitFor()
    assert.ok(await page.locator('div.da-detail-split > aside.da-detail-aside').count(), '详情为双栏：左列 aside 承载条目列表')
    assert.ok(await page.locator('div.da-detail-split > div.da-detail-viewer').count(), '右栏 viewer 承载正文')
    assert.ok(await page.locator('.da-overview-title').filter({ hasText: '概要' }).count(), '概要块行头存在')
    assert.equal(await page.locator('.da-stat-grid').count(), 1, '统计行恒在 DOM')
    await page.locator('.da-stat-grid').getByText('消息统计富化中…', { exact: true }).waitFor()
    assert.equal(await page.locator('.da-stat-grid .da-stat-card').count(), 0, 'message_stats 缺席时不渲染统计卡')
    const metaGrid = page.locator('.da-meta-grid')
    await metaGrid.waitFor({ state: 'attached' })
    assert.deepEqual(await metaGrid.locator('.da-meta-caption').allTextContents(), ['会话', '索引', '对象'], '元数据块平铺会话/索引/对象三组 caption')
    assert.equal(await page.locator('details.ui-field-group').count(), 0, '不再存在 details.ui-field-group /「详细信息」分组')
    const copyRows = metaGrid.locator('.da-meta-row').filter({ has: page.locator('.da-copy') })
    assert.ok(await copyRows.count(), '值长度超过 32 的元数据行（快照）附「复制」钮')
    await assertLocatorText(copyRows.first().locator('.da-copy'), '复制')
    const metaTitles = await metaGrid.locator('.da-meta-value').evaluateAll(els => els.map(el => el.getAttribute('title') ?? ''))
    assert.ok(metaTitles.length > 0 && metaTitles.every(title => title.length > 0), '元数据值 span 的 title 属性均为全文')
    const metaCollapse = page.locator('.da-block').filter({ hasText: '元数据' }).locator('.da-collapse')
    assert.equal(await metaCollapse.getAttribute('aria-expanded'), 'false', '元数据默认收起，让会话正文先可见')
    assert.equal(await metaGrid.isVisible(), false, '默认保留元数据但不占据正文高度')
    await metaCollapse.click()
    assert.ok(await metaGrid.isVisible(), '显式展开仍可查看全部元数据')
    await metaCollapse.click()
    assert.equal(await metaGrid.isVisible(), false)
    await metaCollapse.click()
    assert.ok(await metaGrid.locator('.da-meta-row').filter({ hasText: '用户' }).locator('.da-copy').count(), '用户行（内嵌截断 id）附「复制」钮')
    const objSwitch = page.locator('.da-obj-switch')
    await objSwitch.waitFor()
    assert.equal(await objSwitch.getByRole('button', { name: '主·session-transcript' }).getAttribute('aria-pressed'), 'true', '主对象开关默认选中')
    assert.equal(await objSwitch.getByRole('button', { name: 'session', exact: true }).getAttribute('aria-pressed'), 'false', '非主内容开关未选中')
    const detailTitle = page.locator('.da-detail-title')
    await detailTitle.waitFor()
    await assertLocatorText(detailTitle, 'session-transcript · aaaaaaaaaaaaaaaa…', '行头标题 = <channel> · <sha256 前16>…')
    await page.getByText('请求的数据不存在，可能已被删除或尚未同步。').waitFor()
    const subHead = page.locator('.da-sub-head')
    await subHead.waitFor()
    await assertLocatorText(subHead, '子会话', { trim: true, message: '左列子会话分组标题' })
    await page.locator('aside.da-detail-aside').getByRole('button', { name: '打开子会话 sess_child' }).waitFor()
    assert.equal(await page.getByText('树已截断', { exact: false }).count(), 0, 'truncated=false 时不出现截断提示')
    assert.ok(requests.some(request => request.action === 'session.tree' && request.key === 'sess_root'), 'the tree view must fetch via session.tree with the record key')
    assert.ok(requests.every(request => ['products.list', 'options.list', 'access.list', 'items.query', 'items.get', 'session.tree', 'objects.get', 'sync.run'].includes(request.action)),
      `every fetch must use a public contract action: ${JSON.stringify(requests)}`)
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('tree content child loads the full object body without a preview budget and renders it whole', { category: 'unit', reason: 'P1.5 长会话完整加载：objects.get 不携带 max_bytes（截断预算不再由 UI 触发，合同字段保留）；原始 JSON 全文渲染（滚动承载，不做 64KB UI 截断）+ 下载全文恒可用（主对象下载命名为 {session_id}.json）。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-tree-preview-'))
  const browser = await launchTestBrowser()
  try {
    const content = { pad: 'x'.repeat(70 * 1024) }
    const tree = {
      recordKey: 'sess_root', summary: recordBody('sess_root'),
      children: [{ kind: 'content', sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, producer: 'data-platform', channel: 'session-transcript' } satisfies SessionTreeChild],
      truncated: false,
    }
    const { page, requests } = await mountTreePage(browser, root, baseRespond(
      [recordBody('sess_root')],
      () => ({ body: { result: tree } }),
      objectId => ({ body: { result: { object_id: objectId, sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, content } } }),
    ))
    await page.getByText('sess_root', { exact: true }).click()
    await page.getByRole('button', { name: '下载全文' }).waitFor()
    const bodyLength = await page.evaluate(() => {
      const views = [...document.querySelectorAll('*')].filter(el => el.textContent?.includes('"pad"'))
      return views.at(-1)?.textContent?.length ?? 0
    })
    assert.equal(bodyLength, JSON.stringify(content, null, 1).length, '原始 JSON 必须全文渲染（视图 1 空格缩进口径），不做 UI 侧 64KB 截断')
    assert.equal(await page.getByText('预览已截断至 64KB', { exact: false }).count(), 0, '不再出现 64KB 预览截断提示')
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: '下载全文' }).click(),
    ])
    assert.equal(download.suggestedFilename(), 'sess_root.json', '主对象下载命名为 {session_id}.json')
    const objectGet = requests.find(request => request.action === 'objects.get')
    assert.equal(objectGet?.object_id, 'obj_demo_sess_root', '内容引用命中主对象 sha256 时 object_id 用记录的 object_ref')
    assert.equal(objectGet?.max_bytes, undefined, '全量拉取不得携带 max_bytes 预算')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('objects.get requests never carry a client budget and an anomalous truncated body renders as prefix text without download', { category: 'unit', reason: 'P1.5：UI 不再触发 max_bytes 预算（请求不得携带该字段）；合同保留的异常 truncated=true 响应（content 为原始前缀字符串，可能不构成合法 JSON）仍按文本呈现且不提供下载全文入口，异常不提供下载、也不被当作完整正文掩盖。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-tree-truncated-'))
  const browser = await launchTestBrowser()
  try {
    const prefix = '{"state":{"messages":['
    const tree = {
      recordKey: 'sess_root', summary: recordBody('sess_root'),
      children: [{ kind: 'content', sha256: 'a'.repeat(64), bytes: 4096, producer: 'data-platform', channel: 'session-transcript' } satisfies SessionTreeChild],
      truncated: false,
    }
    const { page, requests } = await mountTreePage(browser, root, baseRespond(
      [recordBody('sess_root')],
      () => ({ body: { result: tree } }),
      objectId => ({ body: { result: { object_id: objectId, sha256: 'a'.repeat(64), bytes: 4096, truncated: true, content: prefix } } }),
    ))
    await page.getByText('sess_root', { exact: true }).click()
    await page.getByText(prefix, { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '下载全文' }).count(), 0, 'truncated 响应不渲染下载全文按钮')
    assert.equal(await page.getByText('预览已截断至 64KB', { exact: false }).count(), 0, '不再叠加 64KB 预览截断提示')
    const objectGet = requests.find(request => request.action === 'objects.get')
    assert.equal(objectGet?.object_id, 'obj_demo_sess_root', 'object_id 用记录的 object_ref')
    assert.equal(objectGet?.max_bytes, undefined, '全量拉取请求不得携带 max_bytes 预算')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('long session timelines render in batches and the entry list jumps to and expands the target entry', { category: 'unit', reason: 'P1.5 长会话完整加载：消息时间线首批只上屏 TIMELINE_BATCH(60) 行，「显示更多」按批补齐；左列条目列表按全量序号定位——目标行扩批上屏、自动展开，并恢复被筛掉的目标类型；定位条 dot 覆盖全量条目且 title 标 {类型} · {i}/{n}。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-messages-long-'))
  const browser = await launchTestBrowser()
  try {
    const messages = Array.from({ length: 130 }, (_, i) => ({
      type: 'message', role: i % 2 === 0 ? 'user' : 'assistant',
      contents: [{ type: 'text', text: `第 ${Math.floor(i / 2) + 1} 轮 ${i % 2 === 0 ? '输入' : '回复'}` }],
    }))
    const content = { state: { messages } }
    const tree = {
      recordKey: 'sess_root', summary: recordBody('sess_root'),
      children: [{ kind: 'content', sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, producer: 'data-platform', channel: 'session' } satisfies SessionTreeChild],
      truncated: false,
    }
    const { page } = await mountTreePage(browser, root, baseRespond(
      [recordBody('sess_root')],
      () => ({ body: { result: tree } }),
      objectId => ({ body: { result: { object_id: objectId, sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, content } } }),
    ))
    await page.getByText('sess_root', { exact: true }).click()
    await page.getByText('共 130 条', { exact: true }).waitFor()
    const dots = page.locator('.da-scrub-dot')
    assert.equal(await dots.count(), 130, '定位条覆盖全量条目')
    assert.equal(await dots.nth(0).getAttribute('title'), '输入 · 1/130', '定位点 title 为 {类型} · {i}/{n}')
    assert.equal(await page.locator('.da-msg-row').count(), 60, '首批只上屏 60 行')
    await page.getByRole('button', { name: '✓ 输入 65' }).click()
    assert.equal(await page.locator('.da-msg-row').count(), 60, '筛选后仍受批次上限约束')
    await page.getByRole('button', { name: '显示更多（还有 5 条）' }).waitFor()
    const target = page.getByRole('button', { name: '第121条 输入' })
    await target.waitFor()
    assert.ok((await target.getAttribute('class'))?.includes('da-entry-item-off'), '被筛掉类型的条目带 off 标记')
    await target.click()
    const targetRow = page.locator('.da-msg-row[data-at="120"]')
    await targetRow.waitFor()
    assert.ok(await targetRow.evaluate(el => el.classList.contains('da-msg-row-focus')), '条目定位使目标行获得聚焦样式')
    await assertLocatorText(targetRow.locator('.ui-msg-body'), '第 61 轮 输入', '跳转定位到第 61 轮的用户输入')
    assert.ok(await target.getAttribute('aria-current'), '条目列表标当前行')
    await page.getByRole('button', { name: '✓ 输入 65' }).waitFor()
    assert.equal(await page.getByRole('button', { name: '✓ 输入 65' }).getAttribute('aria-pressed'), 'true', '被筛掉类型随定位恢复开启')
    const onDot = page.locator('.da-scrub-dot-on')
    assert.equal(await onDot.count(), 1, '定位条当前点唯一')
    assert.equal(await onDot.getAttribute('title'), '输入 · 121/130', '定位条当前点随定位移动')
    await page.getByRole('button', { name: '显示更多（还有 9 条）' }).waitFor()
    await page.getByRole('button', { name: '显示更多（还有 9 条）' }).click()
    assert.equal(await page.locator('.da-msg-row').count(), 130, '补齐剩余批次后全部条目上屏')
    assert.equal(await page.getByText('显示更多', { exact: false }).count(), 0, '条目全部上屏后按钮消失')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('content loading surfaces progress, supports cancel, and offers retry without reporting an error', { category: 'unit', reason: 'P1.5 大对象加载体验：进度显式（标注全量正文字节数）、随本次加载的 AbortController 可取消；取消呈现「已取消加载」+ 重试入口而不当作失败报错；重试后正常加载。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-tree-cancel-'))
  const browser = await launchTestBrowser()
  try {
    const content = { state: { messages: [{ type: 'message', role: 'user', contents: [{ type: 'text', text: '你好' }] }] } }
    const tree = {
      recordKey: 'sess_root', summary: recordBody('sess_root'),
      children: [{ kind: 'content', sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, producer: 'data-platform', channel: 'session' } satisfies SessionTreeChild],
      truncated: false,
    }
    let slow = true
    const { page } = await mountTreePage(browser, root, baseRespond(
      [recordBody('sess_root')],
      () => ({ body: { result: tree } }),
      objectId => {
        const body = { result: { object_id: objectId, sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, content } }
        return slow ? new Promise<MockReply>(() => {}) : { body }
      },
    ))
    await page.getByText('sess_root', { exact: true }).click()
    await page.getByText('内容加载中…', { exact: false }).waitFor()
    await page.getByRole('button', { name: '取消' }).click()
    await page.getByText('已取消加载。', { exact: true }).waitFor()
    assert.equal(await page.getByText('条目加载中…', { exact: true }).count(), 0)
    assert.equal(await page.getByText('条目加载已取消。', { exact: true }).count(), 1)
    assert.equal(await page.getByText('请求已取消', { exact: false }).count(), 0, '取消走显式提示，不复用错误文案')
    slow = false
    await page.getByRole('button', { name: '重试' }).click()
    await page.locator('.da-msg-row .ui-msg-body').getByText('你好', { exact: true }).waitFor()
    await page.locator('.da-detail-exports summary').click()
    await page.getByRole('button', { name: '下载全文' }).waitFor()
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('object transport failure ends the entry loading state and retries the same object', { category: 'unit', reason: 'A real browser failed object read must stop both loading panels, preserve the error and retry only the original object identity.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-object-failure-'))
  const browser = await launchTestBrowser()
  try {
    const content = { state: { messages: [{ type: 'message', role: 'user', contents: [{ type: 'text', text: '恢复后的原会话' }] }] } }
    const tree = { recordKey: 'sess_root', summary: recordBody('sess_root'), children: [{ kind: 'content', sha256: 'a'.repeat(64), bytes: 128, producer: 'data-platform', channel: 'session' } satisfies SessionTreeChild], truncated: false }
    let failed = true
    const { page, requests } = await mountTreePage(browser, root, baseRespond([recordBody('sess_root')], () => ({ body: { result: tree } }), objectId => failed
      ? { status: 500, body: { error: 'data-platform object ticket transport failed' } }
      : { body: { result: { object_id: objectId, sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, content } } }))
    await page.getByText('sess_root', { exact: true }).click()
    await page.getByText('数据服务暂时不可用（500），请稍后重试。', { exact: true }).waitFor()
    assert.equal(await page.getByText('条目加载中…', { exact: true }).count(), 0)
    assert.equal(await page.getByText('条目读取失败。', { exact: true }).count(), 1)
    failed = false
    await page.getByRole('button', { name: '重试', exact: true }).click()
    await page.locator('.da-msg-row .ui-msg-body').getByText('恢复后的原会话', { exact: true }).waitFor()
    assert.deepEqual(requests.filter(request => request.action === 'objects.get').map(request => request.object_id), ['obj_demo_sess_root', 'obj_demo_sess_root'])
    assert.equal(await page.getByText('条目读取失败。', { exact: true }).count(), 0)
  } finally { await browser.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('tree content child renders session bodies as a tone row timeline with pairing and collapse', { category: 'unit', reason: '会话形态正文按消息条目行式时间线呈现：tone 节点 + 行式布局（kind 行 = 类型/标题/预览/时间戳/复制）+ call_id 工具配对块（参数/结果两段）+ 未识别部件原样呈现（不猜测归类）+ 计数筛选 chips（恒全量口径）+ 长条目首 240 字符折叠 + 全部展开/收缩 + 分批渐进上屏 + 轮次分隔行 + 消息级时间戳（缺席整片隐藏）；div3 行头标题/操作条 + 概要块 meta chips + 统计行（.da-collapse 可收起，空白条目不渲染）+ 左列条目列表（全量序号）。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-messages-'))
  const browser = await launchTestBrowser()
  try {
    const sessionContent = {
      meta: { schema_version: 1 },
      state: {
        messages: [
          { type: 'message', role: 'user', additional_properties: { _chrys_created_at: '2026-08-12T14:00:00.000Z' }, contents: [{ type: 'text', text: '研究这个项目' }] },
          { type: 'message', role: 'assistant', additional_properties: { _chrys_created_at: '2026-08-12T14:05:00.000Z' }, contents: [
            { type: 'text_reasoning', protected_data: '"先看一下目录结构"' },
            { type: 'text', text: '我先列目录。' },
            { type: 'function_call', call_id: 'c1', name: 'glob', arguments: '{"pattern":"*"}' },
          ] },
          { type: 'message', role: 'tool', contents: [
            { type: 'function_result', call_id: 'c1', result: 'src/\napp/\ntests/\nconfig/\nscripts/\nbin/\nlib/\ndocs/', items: [{ type: 'text', text: 'src/\napp/\ntests/\nconfig/\nscripts/\nbin/\nlib/\ndocs/' }] },
          ] },
          { type: 'message', role: 'assistant', contents: [
            { type: 'function_call', call_id: 'c2', name: 'read_file', arguments: '{"path":"README.md"}' },
            { type: 'tool_usage', payload: { raw: true } },
          ] },
          { type: 'message', role: 'tool', contents: [
            { type: 'function_result', call_id: 'c2', result: 'README 内容', items: [{ type: 'text', text: 'README 内容' }] },
            { type: 'function_result', call_id: 'c8', result: '孤儿结果', items: [{ type: 'text', text: '孤儿结果' }] },
          ] },
          { type: 'message', role: 'assistant', contents: [{ type: 'text', text: '  \n\t ' }] },
        ],
      },
    }
    const tree = {
      recordKey: 'sess_root', summary: recordBody('sess_root'),
      children: [{ kind: 'content', sha256: 'a'.repeat(64), bytes: 96, producer: 'data-platform', channel: 'session-archive' } satisfies SessionTreeChild],
      truncated: false,
    }
    const okStats: MessageStats = { total: 9, input: 1, thinking: 1, output: 1, tool_call: 2, tool_result: 3, other: 1, turns: 1 }
    const { page } = await mountTreePage(browser, root, baseRespond(
      [recordBody('sess_root', undefined, okStats)],
      () => ({ body: { result: tree } }),
      objectId => ({ body: { result: { object_id: objectId, sha256: 'a'.repeat(64), bytes: JSON.stringify(sessionContent).length, content: sessionContent } } }),
    ))
    await page.getByText('sess_root', { exact: true }).click()
    await page.getByText('共 9 条').waitFor()
    await page.getByRole('button', { name: '✓ 输入 1' }).waitFor()
    await page.getByRole('button', { name: '✓ 思考 1' }).waitFor()
    await page.getByRole('button', { name: '✓ 输出 1' }).waitFor()
    await page.getByRole('button', { name: '✓ 工具调用 2' }).waitFor()
    await page.getByRole('button', { name: '✓ 工具结果 3' }).waitFor()
    await page.getByRole('button', { name: '✓ 其他 1' }).waitFor()
    await page.getByRole('button', { name: '全部展开' }).waitFor()
    assert.equal(await page.getByText('显示更多', { exact: false }).count(), 0, '小会话一次性全量上屏，不出现分批按钮')
    const detailTitle = page.locator('.da-detail-title')
    await assertLocatorText(detailTitle, /session-archive · /, '行头标题为 channel · sha16…（主对象 channel 形如 session-archive）')
    const ops = page.locator('.da-detail-ops')
    assert.deepEqual(await ops.locator('button').allTextContents(),
      ['全部展开', '全部收缩', '查看原文', '导出 Markdown', '下载全文'], '操作条按钮齐备且顺序固定')
    const filters = page.locator('.da-detail-filters')
    assert.ok(await filters.isVisible(), '会话形态筛选行可见（hidden=false）')
    assert.ok(await filters.locator('.da-viewer-bar').count(), '筛选行内承载 .da-viewer-bar 筛选条')
    assert.ok(await filters.getByRole('searchbox', { name: '搜索消息' }).count(), '筛选条含搜索框')
    await page.getByText('第 1 轮', { exact: true }).waitFor()
    assert.deepEqual(await page.locator('.da-msg-time').allTextContents(),
      ['2026-08-12 22:00', '2026-08-12 22:05', '2026-08-12 22:05', '2026-08-12 22:05'],
      '消息级时间戳按条目序出现、按本地时区呈现且缺席者整片隐藏')
    const metaStrip = page.locator('.da-meta-strip')
    await metaStrip.waitFor()
    const chipText = async (label: string): Promise<string> => (await metaStrip.locator('.da-meta-chip').filter({ hasText: label }).textContent()) ?? ''
    assert.match(await chipText('日期'), /2026-08-12/, '日期 chip 取 started_at 前 10 位')
    assert.match(await chipText('工具种类'), /1/, '工具 chip 为索引工具数量')
    assert.match(await chipText('对象'), /128\s*字节/, '对象 chip 为人性化字节')
    const statGrid = page.locator('.da-stat-grid')
    await statGrid.waitFor()
    assert.deepEqual(await statGrid.locator('.da-stat-label').allTextContents(),
      ['消息总数', '输入', '思考', '输出', '工具调用', '工具结果', '其他', '轮次'], '统计行 8 张卡且标签顺序固定')
    assert.deepEqual(await statGrid.locator('.da-stat-value').allTextContents(),
      ['9', '1', '1', '1', '2', '3', '1', '1'], '统计卡数值 = 记录体 message_stats 八字段直给')
    for (const width of [1600, 800]) {
      await page.setViewportSize({ width, height: 900 })
      const markers = await statGrid.locator('.da-stat-label > .da-stat-dot').evaluateAll(dots => dots.map(dot => {
        const caption = dot.parentElement!
        const card = caption.parentElement!
        const value = card.querySelector('.da-stat-value')!.getBoundingClientRect()
        const marker = dot.getBoundingClientRect()
        const text = document.createRange()
        text.selectNodeContents(caption.firstChild!)
        const label = text.getBoundingClientRect()
        return {
          label: caption.textContent,
          gap: marker.left - label.right,
          centered: Math.abs(marker.top + marker.height / 2 - label.top - label.height / 2) <= 1,
          contained: marker.width > 0 && marker.right <= card.getBoundingClientRect().right && marker.top >= value.bottom,
        }
      }))
      assert.deepEqual(markers.map(marker => marker.label), ['输入', '思考', '输出', '工具调用', '工具结果', '其他'])
      for (const marker of markers) {
        assert.ok(marker.gap > 0 && marker.gap <= 6 && marker.centered && marker.contained,
          `${width}px 下色点紧邻同列标签居中且不遮挡数值：${JSON.stringify(marker)}`)
      }
    }
    const collapse = page.locator('.da-block').filter({ hasText: '概要' }).locator('.da-collapse')
    assert.equal(await collapse.getAttribute('aria-expanded'), 'true', '统计行默认展开')
    await collapse.click()
    assert.equal(await statGrid.isVisible(), false, '收起后统计行 hidden')
    await assertLocatorText(collapse, '展开统计', '收起后按钮文本「展开统计」')
    assert.equal(await collapse.getAttribute('aria-expanded'), 'false', '收起后 aria-expanded=false')
    await collapse.click()
    assert.ok(await statGrid.isVisible(), '再点恢复统计行')
    assert.equal(await statGrid.locator('.da-stat-card').count(), 8, '恢复后统计卡齐全')
    assert.equal(await page.locator('.da-entry-item').count(), 9, '目录只含非空条目（空白条目不渲染）')
    const entryLabels = await page.evaluate(() => [...document.querySelectorAll('.da-entry-item')].map(el => el.getAttribute('aria-label')))
    assert.deepEqual(entryLabels, [
      '第1条 输入', '第2条 思考', '第3条 输出', '第4条 工具调用', '第5条 工具结果',
      '第6条 工具调用', '第7条 其他', '第8条 工具结果', '第9条 工具结果',
    ], '条目编号从 1 连续且类型为中文标签')
    assert.equal(await page.locator('.da-msg-row').count(), 7, '每 unit 一行：9 条目中 2 对工具配对各合并为一行')
    const inputRow = page.locator('.da-msg-row').filter({ has: page.locator('.da-msg-dot.ui-node-input') })
    await assertLocatorText(inputRow.locator('.ui-msg-kind'), '输入', '行首类型标签')
    assert.ok(await inputRow.locator('.da-msg-title').count() > 0, 'kind 行带条目标题（da-msg-title，CSS 省略号截断）')
    assert.ok(await inputRow.locator('.ui-msg-copy').count() > 0, 'kind 行带复制按钮')
    const toolTitle = page.locator('.da-msg-row').filter({ has: page.locator('.da-msg-dot.ui-node-tool') }).first().locator('.da-msg-title')
    assert.equal(await toolTitle.getAttribute('title'), await toolTitle.textContent(), '标题 span 的 title 属性 = 完整标题')
    const thinkingRow = page.locator('.da-msg-row').filter({ has: page.locator('.da-msg-dot.ui-node-thinking') })
    await assertLocatorText(thinkingRow.locator('.ui-msg-body'), '先看一下目录结构', '思考正文解开 protected_data JSON 引号')
    const resultRow = page.locator('.da-msg-row').filter({ hasText: 'src/' })
    assert.equal(await resultRow.locator('.ui-msg-body').filter({ hasText: 'docs/' }).count(), 1, '短条目正文全文呈现')
    assert.equal(await page.locator('.da-tool-block').count(), 2, 'call_id 配对的调用+结果各合并为一个工具块')
    const firstBlock = page.locator('.da-tool-block').first()
    assert.ok(await firstBlock.getByText('参数', { exact: true }).count() > 0, '工具块第一段标注参数')
    assert.ok(await firstBlock.getByText('结果', { exact: true }).count() > 0, '工具块第二段标注结果')
    assert.ok(await page.locator('.da-msg-row').filter({ hasText: '孤儿结果' }).count() > 0, '孤儿结果独立成行')
    const unknownRow = page.locator('.da-msg-row').filter({ has: page.locator('.da-msg-dot.ui-node-unknown') })
    await assertLocatorText(unknownRow.locator('.ui-msg-kind'), '其他', '未识别部件归类为「其他」')
    await page.getByRole('button', { name: '✓ 思考 1' }).click()
    await page.getByRole('button', { name: '✗ 思考 1' }).waitFor()
    await page.locator('.da-msg-row').filter({ has: page.locator('.da-msg-dot.ui-node-thinking') }).waitFor({ state: 'detached' })
    await ops.getByRole('button', { name: '查看原文' }).click()
    await page.getByText('"schema_version"', { exact: false }).waitFor()
    assert.match(await page.locator('.da-detail-viewer > .ui-section').getAttribute('style') ?? '', /overflow-wrap/, 'raw 视图根元素 style 含 overflow-wrap')
    await ops.getByRole('button', { name: '格式化视图' }).click()
    await page.getByRole('button', { name: '✓ 输入 1' }).waitFor()
    await ops.locator('.da-detail-exports:not([open]) summary').click()
    await ops.getByRole('button', { name: '下载全文' }).waitFor()
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('detail stats cards render from record message_stats regardless of object content, with explicit failure and enriching notes', { category: 'unit', reason: 'P4 详情统计卡服务端直给（§消息统计富化）：8 卡口径 = 记录体 message_stats——对象正文非会话形态（原文视图）也不影响统计卡；message_stats_error 显「消息统计富化失败：<原因>」（ui.note error）；两者缺席显「消息统计富化中…」（缺席 ≠ 0），均不静默兜底。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-msgstats-'))
  const browser = await launchTestBrowser()
  try {
    const okStats: MessageStats = { total: 23, input: 5, thinking: 4, output: 6, tool_call: 3, tool_result: 3, other: 2, turns: 5 }
    const items = [
      recordBody('sess_ok', undefined, okStats),
      { ...recordBody('sess_err'), message_stats_error: '对象正文解析失败' },
      recordBody('sess_pending'),
    ]
    const { page } = await mountTreePage(browser, root, baseRespond(
      items,
      key => ({
        body: {
          result: {
            recordKey: key, summary: items.find(item => item.session_id === key),
            children: key === 'sess_ok'
              ? [{ kind: 'content', sha256: 'a'.repeat(64), bytes: 32, producer: 'data-platform', channel: 'session-archive' } satisfies SessionTreeChild]
              : [],
            truncated: false,
          },
        },
      }),
      objectId => ({ body: { result: { object_id: objectId, sha256: 'a'.repeat(64), bytes: 24, content: { greeting: 'hello' } } } }),
    ))
    const view = page.locator('#data-access > div:visible')
    const statGrid = view.locator('.da-stat-grid')
    await page.getByText('sess_ok', { exact: true }).click()
    await view.locator('strong[title="sess_ok"]').filter({ hasText: /^会话详情：/ }).waitFor()
    assert.deepEqual(await statGrid.locator('.da-stat-label').allTextContents(),
      ['消息总数', '输入', '思考', '输出', '工具调用', '工具结果', '其他', '轮次'], '统计行 8 张卡且标签顺序固定')
    assert.deepEqual(await statGrid.locator('.da-stat-value').allTextContents(),
      ['23', '5', '4', '6', '3', '3', '2', '5'], '统计卡数值 = 记录体 message_stats 八字段直给')
    await view.getByText('"greeting"', { exact: false }).waitFor()
    assert.equal(await statGrid.locator('.da-stat-card').count(), 8, '对象正文非会话形态（原文视图）时统计卡仍在')
    await view.getByRole('button', { name: '返回列表' }).click()
    await page.getByText('sess_err', { exact: true }).click()
    await view.locator('strong[title="sess_err"]').filter({ hasText: /^会话详情：/ }).waitFor()
    const errorNote = statGrid.locator('.error')
    await errorNote.waitFor()
    await assertLocatorText(errorNote, '消息统计富化失败：对象正文解析失败', '富化失败原因显式呈现')
    assert.equal(await statGrid.locator('.da-stat-card').count(), 0, '富化失败时不渲染统计卡')
    await view.getByRole('button', { name: '返回列表' }).click()
    await page.getByText('sess_pending', { exact: true }).click()
    await view.locator('strong[title="sess_pending"]').filter({ hasText: /^会话详情：/ }).waitFor()
    await statGrid.getByText('消息统计富化中…', { exact: true }).waitFor()
    assert.equal(await statGrid.locator('.da-stat-card').count(), 0, '富化未完成时不渲染统计卡')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('detail scroll container fits the viewport dynamically and back-to-top scrolls the inner body', { category: 'unit', reason: '详情区是唯一滚动容器：高度动态贴合视口（宿主页头高度不定，静态 calc 曾让页面总高超出视口——展开时外层窗口滚动条出现、收缩时消失，造成宽度抖动与双滚动条）；「回到顶部」滚动详情区内部（bodyBox.scrollTo 0），取代只作用于窗口的 root.scrollIntoView（窗口不滚时是空操作）。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-scroll-'))
  const browser = await launchTestBrowser()
  try {
    const sessionContent = {
      meta: { schema_version: 1 },
      state: { messages: [
        { type: 'message', role: 'user', additional_properties: { _chrys_created_at: '2026-08-12T14:00:00.000Z' }, contents: [{ type: 'text', text: '第一条输入' }] },
        { type: 'message', role: 'assistant', additional_properties: { _chrys_created_at: '2026-08-12T14:05:00.000Z' }, contents: [{ type: 'text', text: '第二条输出' }] },
      ] },
    }
    const tree = {
      recordKey: 'sess_root', summary: recordBody('sess_root'),
      children: [{ kind: 'content', sha256: 'a'.repeat(64), bytes: 96, producer: 'data-platform', channel: 'session-archive' } satisfies SessionTreeChild],
      truncated: false,
    }
    const { page } = await mountTreePage(browser, root, baseRespond(
      [recordBody('sess_root')],
      () => ({ body: { result: tree } }),
      objectId => ({ body: { result: { object_id: objectId, sha256: 'a'.repeat(64), bytes: JSON.stringify(sessionContent).length, content: sessionContent } } }),
    ))
    await page.getByText('sess_root', { exact: true }).click()
    const bodyBox = page.locator('.da-detail-body')
    await bodyBox.getByText('共 2 条').waitFor()
    await page.getByRole('button', { name: '展开明细', exact: true }).click()
    const initialMax = await bodyBox.evaluate(el => el.style.maxHeight)
    assert.match(initialMax, /^\d+(\.\d+)?px$/, '详情区高度为 JS 动态写入的 px（贴合视口）')
    assert.ok(parseFloat(initialMax) <= 720, '默认 720px 视口下 max-height 不超过视口（外层页面放得下，无窗口滚动条）')
    assert.ok(await bodyBox.evaluate(el => el.scrollWidth <= el.clientWidth + 1), '详情区无横向溢出（定位条不再越界撑出左右滚动条）')
    await page.setViewportSize({ width: 1000, height: 400 })
    await page.waitForFunction(() => {
      const el = document.querySelector('.da-detail-body')
      return el ? parseFloat((el as HTMLElement).style.maxHeight) < window.innerHeight : false
    }, null, { timeout: 5000 })
    const shrunkMax = await bodyBox.evaluate(el => el.style.maxHeight)
    assert.ok(parseFloat(shrunkMax) < parseFloat(initialMax), `视口变矮后 max-height 跟随收缩（initial=${initialMax} shrunk=${shrunkMax}）`)
    const ratio = await page.evaluate(() => {
      const flow = document.querySelector('.da-msg-flow')?.getBoundingClientRect().width ?? 0
      const viewer = document.querySelector('.da-detail-viewer')?.getBoundingClientRect().width ?? 0
      return viewer ? flow / viewer : 0
    })
    assert.ok(ratio > 0.85 && ratio < 0.95, `消息流宽度 ≈ 右栏宽度的 90%（实测 ${(ratio * 100).toFixed(1)}%）`)
    await bodyBox.evaluate(el => { el.scrollTop = el.scrollHeight })
    assert.ok(await bodyBox.evaluate(el => el.scrollTop > 0), '内容可滚动（先决条件成立）')
    await page.getByRole('button', { name: '回到详情顶部' }).click()
    await page.waitForFunction(() => (document.querySelector('.da-detail-body') as HTMLElement | null)?.scrollTop === 0)
    await page.waitForFunction(() => document.documentElement.scrollHeight <= window.innerHeight + 1, null, { timeout: 5000 })
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('message timeline search filters entries case-insensitively with safe hit highlighting and hit navigation', { category: 'unit', reason: 'P2 搜索：时间线头部搜索框输入即同步过滤（仓库惯例无防抖），大小写不敏感 substring、正文+标题参与匹配；命中以 span 拆文本节点高亮（textContent 安全，先例 agent-files.ts）；头部计数显示命中数；query 非空出现命中导航 ‹ n/m ›，›/‹ 循环切换聚焦行（聚焦行样式、命中高亮 focus 与定位条当前点随动）；清空恢复全量。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-messages-search-'))
  const browser = await launchTestBrowser()
  try {
    const content = { state: { messages: [
      { type: 'message', role: 'user', contents: [{ type: 'text', text: 'Hello 世界' }] },
      { type: 'message', role: 'assistant', contents: [{ type: 'text', text: '说 hello 也行' }] },
      { type: 'message', role: 'assistant', contents: [{ type: 'function_call', call_id: 'c1', name: 'glob', arguments: '{"pattern":"*"}' }] },
      { type: 'message', role: 'tool', contents: [{ type: 'function_result', call_id: 'c1', result: '没有匹配词', items: [{ type: 'text', text: '没有匹配词' }] }] },
    ] } }
    const tree = {
      recordKey: 'sess_root', summary: recordBody('sess_root'),
      children: [{ kind: 'content', sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, producer: 'data-platform', channel: 'session' } satisfies SessionTreeChild],
      truncated: false,
    }
    const { page } = await mountTreePage(browser, root, baseRespond(
      [recordBody('sess_root')],
      () => ({ body: { result: tree } }),
      objectId => ({ body: { result: { object_id: objectId, sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, content } } }),
    ))
    await page.getByText('sess_root', { exact: true }).click()
    await page.getByText('共 4 条', { exact: true }).waitFor()
    assert.equal(await page.locator('.da-hit-nav').isVisible(), false, '搜索词为空时无命中导航')
    const search = page.getByLabel('搜索消息')
    await search.fill('HEL')
    await page.getByText('共 4 条 · 命中 2 条', { exact: true }).waitFor()
    assert.equal(await page.locator('.da-msg-row').count(), 2, '大小写不敏感：过滤后仅剩命中条目行')
    assert.ok((await page.locator('.ui-mark').count()) >= 2, '命中片段高亮')
    const hitNav = page.locator('.da-hit-nav')
    await hitNav.waitFor()
    await assertLocatorText(hitNav.locator('span'), '1/2', '命中导航显示 n/m')
    const next = hitNav.getByRole('button', { name: '下一个命中' })
    const prev = hitNav.getByRole('button', { name: '上一个命中' })
    assert.equal(await page.locator('.da-scrub-dot').count(), 2, '定位条跟随筛选视图（点与可见行一一对应）')
    await next.click()
    await assertLocatorText(hitNav.locator('span'), '2/2', '› 前进到下一命中')
    assert.ok(await page.locator('.da-msg-row.da-msg-row-focus').filter({ hasText: '说 hello 也行' }).count(), '聚焦行随 › 移动到第二命中')
    assert.equal(await page.locator('.da-mark-focus').count(), 1, '聚焦行内命中高亮追加 focus 样式')
    assert.equal(await page.locator('.da-scrub-dot-on').count(), 1, '定位条当前点唯一')
    assert.match(await page.locator('.da-scrub-dot-on').getAttribute('title') ?? '', /^输出 · 2\/2$/, '定位条当前点随聚焦行移动')
    await next.click()
    await assertLocatorText(hitNav.locator('span'), '1/2', '末尾 › 循环回到第一个命中')
    await prev.click()
    await assertLocatorText(hitNav.locator('span'), '2/2', '‹ 反向切换')
    await prev.click()
    await assertLocatorText(hitNav.locator('span'), '1/2', '‹ 反向循环回到第一个命中')
    await search.fill('glob')
    await page.getByText('共 4 条 · 命中 1 条', { exact: true }).waitFor()
    assert.equal(await page.locator('.da-msg-row').count(), 1, '工具调用标题参与匹配')
    await search.fill('不存在词')
    await page.getByText('当前筛选下没有消息', { exact: true }).waitFor()
    await search.fill('')
    await page.getByText('共 4 条', { exact: true }).waitFor()
    assert.equal(await page.locator('.da-msg-row').count(), 3, '清空搜索恢复全量（4 条目中一对配对合并为 1 行，共 3 行）')
    assert.equal(await page.locator('.da-hit-nav').isVisible(), false, '清空后命中导航消失')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('markdown export generates the full transcript with safe fencing and explicit overlong truncation', { category: 'unit', reason: 'P2 导出：客户端生成 Markdown（恒全量口径，与搜索/类型筛选无关），文件名 {session_id}.md；fence 长度=正文内最长反引号串+1（CommonMark），含 ``` 的正文改用四反引号围栏；超长条目截断后闭合 fence 并显式标注原文长度；正文只进代码围栏原样保留（无注入面）；页面上长条目正文折叠为首 240 字符 + rest，按钮标注全文字符数。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-messages-export-'))
  const browser = await launchTestBrowser()
  try {
    const content = { state: { messages: [
      { type: 'message', role: 'user', additional_properties: { _chrys_created_at: '2026-08-12T14:00:00.000Z' }, contents: [{ type: 'text', text: '你好 <script>alert(1)</script>' }] },
      { type: 'message', role: 'assistant', contents: [{ type: 'text', text: '代码：\n```\ninline\n```\n完毕' }] },
      { type: 'message', role: 'user', contents: [{ type: 'text', text: '继续' }] },
      { type: 'message', role: 'assistant', contents: [{ type: 'text', text: 'x'.repeat(70_001) }] },
    ] } }
    const tree = {
      recordKey: 'sess_root', summary: recordBody('sess_root'),
      children: [{ kind: 'content', sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, producer: 'data-platform', channel: 'session' } satisfies SessionTreeChild],
      truncated: false,
    }
    const { page } = await mountTreePage(browser, root, baseRespond(
      [recordBody('sess_root')],
      () => ({ body: { result: tree } }),
      objectId => ({ body: { result: { object_id: objectId, sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, content } } }),
    ))
    await page.getByText('sess_root', { exact: true }).click()
    await page.getByText('共 4 条', { exact: true }).waitFor()
    await page.locator('.da-detail-exports summary').click()
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: '导出 Markdown' }).click(),
    ])
    assert.equal(download.suggestedFilename(), 'sess_root.md')
    const markdown = await readFile(await download.path(), 'utf8')
    assert.ok(markdown.startsWith('# 会话消息导出'), '导出以标题开头')
    assert.ok(markdown.includes('## 第 1 轮') && markdown.includes('## 第 2 轮'), '轮次分节')
    assert.ok(markdown.includes('### 输入 · 用户 · 2026-08-12 22:00'), '条目头带类型/标题/时间戳（本地时区呈现）')
    assert.ok(markdown.includes('<script>alert(1)</script>'), '正文原样保留，无注入改写')
    assert.ok(markdown.includes('````\n代码：\n```\ninline\n```\n完毕\n````'), '含 ``` 的正文改用四反引号围栏闭合')
    assert.ok(markdown.includes('…（超长截断：原文共 70001 字符）'), '超长条目截断并显式标注')
    assert.ok(markdown.trimEnd().endsWith('```'), '截断后 fence 闭合')
    const longRow = page.locator('.da-msg-row').last()
    await longRow.locator('.da-msg-kind-row').click()
    await assertLocatorText(longRow.locator('.ui-msg-body'), 'x'.repeat(240), '长条目正文只呈现首 240 字符')
    assert.equal(await longRow.locator('.ui-msg-body').evaluate(element => Reflect.has(element, Symbol.for('teams.ui.text-copy'))), false)
    const copied = await longRow.locator('.da-msg-kind-row').evaluate(element => {
      const result: Record<string, string> = {}
      const source = Reflect.get(element, Symbol.for('teams.ui.text-copy'))
      for (const action of source.actions) {
        result[action.label] = typeof action.copy === 'function' ? action.copy() : action.copy
      }
      return result
    })
    assert.equal(copied['复制消息'], 'x'.repeat(70_001))
    assert.ok(copied['复制完整会话'].includes('继续'))
    assert.ok(copied['复制完整会话'].endsWith('x'.repeat(70_001)))
    const toggle = longRow.locator('.da-body-toggle')
    await assertLocatorText(toggle, '展开全部（70001 字符）', '折叠按钮标注全文字符数')
    await toggle.click()
    assert.ok(await longRow.locator('.da-msg-rest.is-open').count(), '展开后 rest 获得 is-open')
    const restBodyEl = longRow.locator('.da-msg-rest-body').first()
    assert.equal(await restBodyEl.evaluate(el => getComputedStyle(el).overflowWrap), 'anywhere', '展开全文块任意字符处折行')
    assert.equal(await restBodyEl.evaluate(el => getComputedStyle(el).maxHeight), '280px', '展开全文块限高 280px 滚动')
    const flowBodyEl = page.locator('.da-msg-flow .ui-msg-body').first()
    assert.equal(await flowBodyEl.evaluate(el => getComputedStyle(el).overflowWrap), 'anywhere', '正文头段块任意字符处折行')
    assert.equal(await flowBodyEl.evaluate(el => getComputedStyle(el).maxHeight), '280px', '正文头段块限高 280px 滚动')
    await assertLocatorText(toggle, '收起', '展开后按钮变为收起')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('entry copy button writes the entry text to the clipboard and reports success explicitly', { category: 'unit', reason: 'P2 复制：单条正文一键复制（navigator.clipboard.writeText，先例 agent-adapter-icode lifecycle.ts），成功反馈「已复制」、失败显式提示不静默兜底。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-messages-copy-'))
  const browser = await launchTestBrowser()
  try {
    const content = { state: { messages: [{ type: 'message', role: 'user', contents: [{ type: 'text', text: '你好' }] }] } }
    const tree = {
      recordKey: 'sess_root', summary: recordBody('sess_root'),
      children: [{ kind: 'content', sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, producer: 'data-platform', channel: 'session' } satisfies SessionTreeChild],
      truncated: false,
    }
    const { page } = await mountTreePage(browser, root, baseRespond(
      [recordBody('sess_root')],
      () => ({ body: { result: tree } }),
      objectId => ({ body: { result: { object_id: objectId, sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, content } } }),
    ), 'http://localhost')
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.getByText('sess_root', { exact: true }).click()
    await page.getByText('共 1 条', { exact: true }).waitFor()
    await page.locator('.ui-msg-copy').first().click()
    await page.waitForFunction(() => {
      const label = document.querySelector('.ui-msg-copy')?.textContent
      return label === '已复制' || label === '复制失败'
    })
    const outcome = await page.evaluate(async () => ({
      label: document.querySelector('.ui-msg-copy')?.textContent,
      focused: document.hasFocus(),
      clipboard: await navigator.clipboard.readText(),
    }))
    assert.deepEqual(outcome, { label: '已复制', focused: true, clipboard: '你好' })
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('tree view shows an explicit placeholder when the server returns no children', { category: 'unit', reason: '零数据态：session.tree 返回空 children 时呈现「无内容对象」占位说明而非报错。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-tree-empty-'))
  const browser = await launchTestBrowser()
  try {
    const tree = { recordKey: 'sess_root', summary: recordBody('sess_root'), children: [], truncated: false }
    const { page } = await mountTreePage(browser, root, baseRespond([recordBody('sess_root')], () => ({ body: { result: tree } })))
    await page.getByText('sess_root', { exact: true }).click()
    await page.getByText('无内容对象').waitFor()
    assert.equal(await page.getByText('error', { exact: false }).count(), 0, '空 children 不是错误态')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('tree view surfaces 403 and 404 as readable messages without swallowing errors', { category: 'unit', reason: '错误呈现：拒绝访问 403 与不存在/不可见 404 各有简洁可读提示（沿用 describeError 映射惯例；同组可见性模型下不可见与不存在同为 404），并提供重试入口，不吞错。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-tree-error-'))
  const browser = await launchTestBrowser()
  try {
    const { page } = await mountTreePage(browser, root, baseRespond(
      [recordBody('sess_denied'), recordBody('sess_missing')],
      key => key === 'sess_denied'
        ? { status: 403, body: { error: 'forbidden: data access requires the platform channel' } }
        : { status: 404, body: { error: 'record not found' } },
    ))
    await page.getByText('sess_denied', { exact: true }).click()
    await page.getByText('当前账号没有执行此操作的权限', { exact: false }).waitFor()
    await page.getByRole('button', { name: '重试' }).waitFor()
    await page.getByRole('button', { name: '返回列表' }).click()
    await page.getByText('sess_missing', { exact: true }).click()
    await page.getByText('请求的数据不存在', { exact: false }).waitFor()
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

const ORIGIN = 'http://data-access.test'

const activeView = (page: Page) => page.locator('#data-access > div:visible')

caseTest('tree subsession jump opens the child record via items.get and foreign hashes stay ignored', { category: 'unit', reason: 'P3 导航：左列条目区子会话入口（.da-sub-item）经 items.get {product, key} 命中子会话行并构建详情（items.get 响应为记录体+新鲜度，返回按钮按 lineage 判定为「返回上级会话」）；非本插件路由的 hash 一律不响应。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-nav-'))
  const browser = await launchTestBrowser()
  try {
    const content = { note: 'raw object' }
    const subTree = { recordKey: 'sess_sub', summary: recordBody('sess_sub', 'sess_root'), children: [], truncated: false }
    const tree = {
      recordKey: 'sess_root', summary: recordBody('sess_root'),
      children: [
        { kind: 'content', sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, producer: 'data-platform', channel: 'session' } satisfies SessionTreeChild,
        { kind: 'session', node: subTree } satisfies SessionTreeChild,
      ],
      truncated: false,
    }
    const subRecord = { ...recordBody('sess_sub', 'sess_root'), data_fresh_through: '2026-09-17T00:00:00.000Z', projection_lag_seconds: 0, stale: false }
    const inner = baseRespond(
      [recordBody('sess_root')],
      key => (key === 'sess_root' ? { body: { result: tree } } : { body: { result: subTree } }),
      objectId => ({ body: { result: { object_id: objectId, sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, content } } }),
    )
    const { page, requests } = await mountTreePage(browser, root, input => {
      if (input.action === 'items.get') return { body: { result: subRecord } }
      return inner(input)
    })
    await page.getByText('sess_root', { exact: true }).click()
    const openSub = page.locator('aside.da-detail-aside').getByRole('button', { name: '打开子会话 sess_sub' })
    await openSub.waitFor()
    await openSub.click()
    const active = activeView(page)
    await active.locator('strong[title="sess_sub"]').filter({ hasText: /^会话详情：/ }).waitFor()
    assert.ok(await active.locator('.da-overview-title').filter({ hasText: '概要' }).count(), '概要块行头存在')
    assert.deepEqual(await active.locator('.da-meta-grid .da-meta-caption').allTextContents(), ['会话', '索引', '对象'], '元数据块平铺会话/索引/对象三组 caption')
    assert.equal(await active.locator('details.ui-field-group').count(), 0, '不再存在 details.ui-field-group /「详细信息」分组')
    assert.deepEqual(requests.filter(item => item.action === 'items.get'),
      [{ action: 'items.get', product: 'agent-session', key: 'sess_sub' }], '跳转按 items.get {product, key} 命中子会话行')
    await active.getByText('数据同步至 2026-09-17 08:00', { exact: false }).waitFor()
    assert.equal(await active.getByRole('button', { name: '返回上级会话' }).count(), 1, '子会话详情返回按钮为「返回上级会话」')
    assert.ok(requests.some(item => item.action === 'session.tree' && item.key === 'sess_sub'), '子会话详情取自己的会话树')
    await page.evaluate(() => new Promise<void>(resolve => {
      window.addEventListener('hashchange', () => resolve(), { once: true })
      location.hash = '#other-plugin'
    }))
    assert.equal(await activeView(page).count(), 1, '外部 hash 不触发视图切换')
    await active.locator('strong[title="sess_sub"]').filter({ hasText: /^会话详情：/ }).waitFor()
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('subsession back keeps parent message view state and tree expansion', { category: 'unit', reason: 'P3 返回栈：详情 → 子会话 → 返回上级会话，父详情以缓存页呈现——搜索词、类型筛选（含 hash 回写 q/k）、正文展开状态与左列子会话条目全部保留。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-back-'))
  const browser = await launchTestBrowser()
  try {
    const content = { state: { messages: [
      { type: 'message', role: 'user', contents: [{ type: 'text', text: '请梳理部署流水线的失败原因' }] },
      { type: 'message', role: 'assistant', contents: [{ type: 'text', text: '部署失败的根因是配置漂移' }] },
    ] } }
    const subTree = { recordKey: 'sess_sub', summary: recordBody('sess_sub', 'sess_root'), children: [], truncated: false }
    const tree = {
      recordKey: 'sess_root', summary: recordBody('sess_root'),
      children: [
        { kind: 'content', sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, producer: 'data-platform', channel: 'session' } satisfies SessionTreeChild,
        { kind: 'session', node: subTree } satisfies SessionTreeChild,
      ],
      truncated: false,
    }
    const inner = baseRespond(
      [recordBody('sess_root')],
      key => (key === 'sess_root' ? { body: { result: tree } } : { body: { result: subTree } }),
      objectId => ({ body: { result: { object_id: objectId, sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, content } } }),
    )
    const { page } = await mountTreePage(browser, root, input => {
      if (input.action === 'items.get') return { body: { result: { ...recordBody('sess_sub', 'sess_root') } } }
      return inner(input)
    })
    await page.getByText('sess_root', { exact: true }).click()
    await page.getByText('共 2 条', { exact: true }).waitFor()
    const active = activeView(page)
    assert.equal(await active.locator('.ui-msg-body').count(), 2, '短条目默认展开')
    await active.getByRole('button', { name: '全部收缩' }).click()
    assert.equal(await active.locator('.ui-msg-body').count(), 0, '全部收缩收起所有正文')
    await active.getByRole('button', { name: '全部展开' }).click()
    assert.equal(await active.locator('.ui-msg-body').count(), 2, '全部展开还原所有正文')
    await page.getByRole('searchbox', { name: '搜索消息' }).fill('部署')
    await page.getByText('共 2 条 · 命中 2 条').waitFor()
    await page.getByRole('button', { name: '✓ 输出 1' }).click()
    await page.getByText('共 2 条 · 命中 1 条').waitFor()
    const parentUrl = await page.url()
    assert.ok(parentUrl.includes('q='), '搜索词写入 hash')
    assert.ok(parentUrl.includes('k=input'), '可见类别写入 hash')
    const openSub = page.locator('aside.da-detail-aside').getByRole('button', { name: '打开子会话 sess_sub' })
    await openSub.click()
    const subActive = activeView(page)
    await subActive.locator('strong[title="sess_sub"]').filter({ hasText: /^会话详情：/ }).waitFor()
    await page.getByRole('button', { name: '返回上级会话' }).click()
    await active.locator('strong[title="sess_root"]').filter({ hasText: /^会话详情：/ }).waitFor()
    const search = active.getByRole('searchbox', { name: '搜索消息' })
    assert.equal(await search.inputValue(), '部署', '返回后搜索词保留')
    await active.getByText('共 2 条 · 命中 1 条').waitFor()
    assert.equal(await active.getByRole('button', { name: '✗ 输出 1' }).getAttribute('aria-pressed'), 'false', '返回后类型筛选保留')
    assert.ok(await active.locator('aside.da-detail-aside').getByRole('button', { name: '打开子会话 sess_sub' }).count(), '返回后左列子会话条目保留')
    assert.ok((await page.url()).includes('q=') && (await page.url()).includes('k=input'), '返回后 hash 仍为父详情的筛选态')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('share link with product key and filter state restores the detail view on a fresh mount', { category: 'unit', reason: 'P3 URL 状态：携带 hash 直达（分享/刷新等效）在新挂载中经 items.get 恢复同一详情，类型筛选与搜索词按 k/q 恢复。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-hash-'))
  const browser = await launchTestBrowser()
  try {
    const content = { state: { messages: [
      { type: 'message', role: 'user', contents: [{ type: 'text', text: '请梳理部署流水线的失败原因' }] },
      { type: 'message', role: 'assistant', contents: [{ type: 'text', text: '部署失败的根因是配置漂移' }] },
    ] } }
    const tree = {
      recordKey: 'sess_root', summary: recordBody('sess_root'),
      children: [{ kind: 'content', sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, producer: 'data-platform', channel: 'session' } satisfies SessionTreeChild],
      truncated: false,
    }
    const respond = (input: { action: string; key?: string; object_id?: string }) => {
      if (input.action === 'items.get') return { body: { result: { ...recordBody('sess_root') } } }
      return baseRespond(
        [recordBody('sess_root')],
        () => ({ body: { result: tree } }),
        objectId => ({ body: { result: { object_id: objectId, sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, content } } }),
      )(input)
    }
    const first = await mountTreePage(browser, root, respond)
    await first.page.getByText('sess_root', { exact: true }).click()
    await first.page.getByText('共 2 条', { exact: true }).waitFor()
    await first.page.getByRole('searchbox', { name: '搜索消息' }).fill('部署')
    await first.page.getByRole('button', { name: '✓ 输出 1' }).click()
    await first.page.getByText('共 2 条 · 命中 1 条').waitFor()
    const shareHash = (await first.page.url()).slice(ORIGIN.length)
    await first.page.close()

    const second = await mountTreePage(browser, root, respond, ORIGIN, shareHash)
    const active = activeView(second.page)
    await active.locator('strong[title="sess_root"]').filter({ hasText: /^会话详情：/ }).waitFor()
    assert.deepEqual(second.requests.filter(item => item.action === 'items.get'),
      [{ action: 'items.get', product: 'agent-session', key: 'sess_root' }], '直达路径经 items.get 恢复记录体')
    assert.equal(await active.getByRole('searchbox', { name: '搜索消息' }).inputValue(), '部署', '搜索词按 hash 恢复')
    await active.getByText('共 2 条 · 命中 1 条').waitFor()
    assert.equal(await active.getByRole('button', { name: '✓ 输入 1' }).getAttribute('aria-pressed'), 'true')
    assert.equal(await active.getByRole('button', { name: '✗ 输出 1' }).getAttribute('aria-pressed'), 'false', '类型筛选按 hash 恢复')
    await active.getByRole('button', { name: '返回列表' }).click()
    await activeView(second.page).getByText('sess_root', { exact: true }).waitFor()
    assert.equal(await second.page.evaluate(() => location.hash), '#extension/data-access/data-access-page', '直达后返回落回贡献页路由本体（列表 = 空 query）')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('cold-start deep link on the contribution route opens detail directly and malformed s lands on the list view with a visible note', { category: 'unit', reason: 'P3 hash 对齐平台贡献页路由（extension/<bundle>/<page>）：详情深链冷启动（#extension/data-access/data-access-page?s=<product>/<key>）直接打开详情视图（items.get 恢复记录体）；s 畸形（缺失/形状不对/解码失败）显式落列表视图并提示，不再静默不响应——对应 fallback-policy 未登记静默 fallback 的守卫回归；有效 hash 重新解析时提示清除，他人路由仍不响应。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-route-'))
  const browser = await launchTestBrowser()
  try {
    const content = { state: { messages: [{ type: 'message', role: 'user', contents: [{ type: 'text', text: '请梳理部署流水线的失败原因' }] }] } }
    const tree = {
      recordKey: 'sess_root', summary: recordBody('sess_root'),
      children: [{ kind: 'content', sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, producer: 'data-platform', channel: 'session' } satisfies SessionTreeChild],
      truncated: false,
    }
    const respond = (input: { action: string; key?: string; object_id?: string }) => {
      if (input.action === 'items.get') return { body: { result: recordBody('sess_root') } }
      return baseRespond(
        [recordBody('sess_root')],
        () => ({ body: { result: tree } }),
        objectId => ({ body: { result: { object_id: objectId, sha256: 'a'.repeat(64), bytes: JSON.stringify(content).length, content } } }),
      )(input)
    }
    const deep = await mountTreePage(browser, root, respond, ORIGIN, '#extension/data-access/data-access-page?s=agent-session/sess_root')
    const deepActive = activeView(deep.page)
    await deepActive.locator('strong[title="sess_root"]').filter({ hasText: /^会话详情：/ }).waitFor()
    assert.deepEqual(deep.requests.filter(item => item.action === 'items.get'),
      [{ action: 'items.get', product: 'agent-session', key: 'sess_root' }], '冷启动深链经 items.get 恢复记录体')
    await deepActive.getByRole('button', { name: '返回列表' }).click()
    await activeView(deep.page).getByText('sess_root', { exact: true }).waitFor()
    assert.equal(await deep.page.evaluate(() => location.hash), '#extension/data-access/data-access-page', '冷启动直达后返回落回贡献页路由本体')
    await deep.page.close()

    const malformedCases = [
      { query: 's=noslash', note: '详情链接缺少有效的 s 参数，已按列表视图打开。' },
      { query: 's=', note: '详情链接缺少有效的 s 参数，已按列表视图打开。' },
      { query: 's=p/%E4%BD', note: /详情链接无法解码/ },
    ]
    for (const { query, note } of malformedCases) {
      const broken = await mountTreePage(browser, root, respond, ORIGIN, `#extension/data-access/data-access-page?${query}`)
      const active = activeView(broken.page)
      await active.getByText('sess_root', { exact: true }).waitFor()
      await active.getByText(note).waitFor()
      assert.equal(await broken.page.getByText('会话详情：', { exact: false }).count(), 0, `畸形 s（${query}）不打开详情视图`)
      assert.ok(broken.requests.every(item => item.action !== 'items.get'), `畸形 s（${query}）不发起详情取数`)
      await broken.page.close()
    }

    const recovery = await mountTreePage(browser, root, respond, ORIGIN, '#extension/data-access/data-access-page?s=noslash')
    const recActive = activeView(recovery.page)
    await recActive.getByText('详情链接缺少有效的 s 参数，已按列表视图打开。').waitFor()
    await recovery.page.evaluate(() => new Promise<void>(resolve => {
      window.addEventListener('hashchange', () => resolve(), { once: true })
      location.hash = '#extension/other-bundle/other-page?s=x'
    }))
    assert.equal(await activeView(recovery.page).count(), 1, '他人路由不触发视图切换')
    assert.equal(await recovery.page.getByText('详情链接缺少有效的 s 参数', { exact: false }).count(), 1, '他人路由不清除本插件提示')
    await recovery.page.evaluate(() => { location.hash = '#extension/data-access/data-access-page' })
    await recovery.page.getByText('详情链接缺少有效的 s 参数', { exact: false }).waitFor({ state: 'detached' })
    assert.equal(await recovery.page.getByText('详情链接缺少有效的 s 参数', { exact: false }).count(), 0, '有效 hash 重新解析时畸形提示清除')
    await recovery.page.close()
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('IME composition Enter never commits filters or advances search hits', { category: 'unit', reason: 'IME 组合确认（keydown key=Enter 且 isComposing=true，三浏览器一致形态；Safari 形态为 composition 边界 keyCode=229 且 isComposing=false）是普通输入不是快捷键：筛选组合框不得把组词预编辑串提前成 chip/发出垃圾查询，搜索框命中导航不得跳行视口跳动；非组合 Enter 行为不变。第 2 轮盲审 P1 回归 + Safari 229 形态回归（真实打包产物 + 两种事件形态复现）。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-ime-'))
  const browser = await launchTestBrowser()
  const TEAM_A = '11111111-1111-4111-8111-111111111111'
  try {
    const item = { ...recordBody('sess_ime'), team_id: TEAM_A }
    const queries: Array<{ action: string; filters?: unknown }> = []
    const { page } = await mountTreePage(browser, root, input => {
      if (input.action === 'products.list') return { body: { result: { products: [PRODUCT] } } }
      if (input.action === 'options.list') return { body: { result: { teams: [{ id: TEAM_A, name: '数据团队' }], users: [] } } }
      if (input.action === 'items.query') {
        queries.push({ action: 'items.query', filters: (input as { filters?: unknown }).filters })
        return { body: { result: { items: [item], data_fresh_through: '2026-09-17T00:00:00.000Z', projection_lag_seconds: 0, stale: false } } }
      }
      return { status: 400, body: { error: `unsupported data-access action: ${input.action}` } }
    })
    await page.getByText('sess_ime', { exact: true }).waitFor()
    const queriesBeforeIme = queries.length

    await page.getByRole('button', { name: '筛选' }).click()
    const teamInput = page.getByRole('textbox', { name: '团队' })
    await teamInput.click()
    await teamInput.pressSequentially('shurufa')
    await page.getByRole('listbox', { name: '团队候选' }).getByText('无匹配候选，回车按原值加入', { exact: true }).waitFor()
    await teamInput.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })
    await teamInput.dispatchEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true })
    assert.equal(await page.locator(`span[title="${TEAM_A}"]`).count(), 0, 'IME 组合 Enter 不得提交筛选 chip（chip 的 title=原值 ID）')
    assert.equal(queries.filter(q => q.filters !== undefined && Object.keys(q.filters as object).length).length, 0,
      'IME 组合 Enter 不得发出带 filters 的查询')
    assert.equal(await teamInput.inputValue(), 'shurufa', '组词预编辑串必须保留在输入框中')

    const filteredQueryResponse = page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON()?.action === 'items.query')
    await teamInput.dispatchEvent('keydown', { key: 'Enter', bubbles: true })
    await page.locator('span[title="shurufa"]').waitFor()
    await filteredQueryResponse
    assert.ok(queries.length > queriesBeforeIme, 'non-composing Enter must commit the filter and issue a filtered query')
    assert.equal(queries.filter(q => q.filters !== undefined && Object.keys(q.filters as object).length).length, 1, 'only the final Enter submitted a filtered query')
    const filtered = queries.slice(queriesBeforeIme).find(q => q.filters !== undefined && Object.keys(q.filters as object).length)
    assert.ok(filtered, 'non-composing Enter must issue a filtered items.query')
    assert.equal(await page.locator('span[title="shurufa"]').count(), 1, 'non-composing Enter commits the raw-value chip exactly once')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('settings host the mutual-read scope with the group sharing switch and no retired grant controls', { category: 'unit', reason: '2026-10-20 重设计 + 2026-10-31 群级总闸 + 设置页承载（授权属配置）：「互读范围」按 access.list 响应呈现本人所属群组（群组名/群主/成员数/成员/数据共享；账号名以 usernames 为权威来源——目录例外（服务端省略 usernames）时回退 options.list 候选目录、再回退原始 UUID，title 保留原始 ID）；无授予/撤销控件、不发出 access.grant / access.revoke；manageable 群显示共享开关并经 sharing.set 切换、切换后面板重读、无写权群只读；设置页不加载数据列表（products.list/items.query 皆不发出）；空群组给显式占位，读取失败给重试入口不吞错。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-scope-ui-'))
  const browser = await launchTestBrowser()
  const OWNER = '00000000-0000-0000-0000-000000000001'
  const MEMBER = '00000000-0000-0000-0000-000000000002'
  const GROUP = '00000000-0000-0000-0000-000000000004'
  const OTHER_GROUP = '00000000-0000-0000-0000-000000000005'
  const accessReply = (groups: unknown, usernames?: Record<string, string>): MockReply => ({ body: { result: { revision: 7, groups, ...(usernames ? { usernames } : {}) } } })
  try {
    let sharing = true
    const { page, requests } = await mountTreePage(browser, root, input => {
      if (input.action === 'access.list') return accessReply([
        { id: GROUP, name: '分析群', ownerUserId: OWNER, userIds: [OWNER, MEMBER], sharing, manageable: true },
        { id: OTHER_GROUP, name: '只读群', ownerUserId: OWNER, userIds: [OWNER], sharing: false, manageable: false },
      ], { [OWNER]: 'group-owner', [MEMBER]: 'li-wei' })
      if (input.action === 'options.list') return { body: { result: { teams: [], users: [] } } }
      if (input.action === 'sharing.set') {
        sharing = input.enabled as boolean
        return { body: { result: { sharing } } }
      }
      return baseRespond([], () => ({ status: 404, body: { error: 'missing' } }))(input)
    }, 'http://data-access.test', '', 'data-access-settings')
    await page.getByText('互读范围', { exact: true }).click()
    await page.getByRole('cell', { name: '分析群', exact: true }).waitFor()
    assert.deepEqual(await page.locator('thead th').allTextContents(), ['群组名', '群主', '成员数', '成员', '数据共享'])
    const sharingRow = page.getByRole('row', { name: /分析群/ })
    assert.equal(await sharingRow.getByRole('cell', { name: 'group-owner（00000000…）', exact: true }).getAttribute('title'), OWNER, '群主列给账号名、title 保留原始 UUID')
    await assertLocatorText(sharingRow.getByRole('cell', { name: '2', exact: true }), '2', '成员数列呈现成员数量')
    assert.equal(await sharingRow.getByRole('cell', { name: 'group-owner、li-wei', exact: true }).getAttribute('title'), `${OWNER}、${MEMBER}`, '成员列携带互读成员集（含群主），title 保留原始 ID')
    assert.ok(requests.some(request => request.action === 'access.list'), '打开面板经公开合同 access.list 取数')
    const accessQueriesBefore = requests.filter(request => request.action === 'access.list').length
    assert.ok(await sharingRow.getByText('已开启', { exact: true }).isVisible(), '共享中的群显示已开启')
    await page.getByRole('button', { name: '关闭数据共享', exact: true }).click()
    const sharingSwitch = requests.filter(request => request.action === 'sharing.set').at(-1) as unknown as Record<string, unknown>
    assert.deepEqual(sharingSwitch, { action: 'sharing.set', group_id: GROUP, enabled: false }, '开关经 sharing.set 合同写入')
    await page.getByRole('button', { name: '开启数据共享', exact: true }).waitFor()
    assert.ok(await sharingRow.getByText('已关闭', { exact: true }).isVisible(), '关闭后状态实时翻转')
    assert.ok(requests.filter(request => request.action === 'access.list').length > accessQueriesBefore, '开关切换后本面板重读互读事实')
    const readonlyRow = page.getByRole('row', { name: /只读群/ })
    assert.ok(await readonlyRow.getByText('已关闭', { exact: true }).isVisible(), '无写权群只读展示状态')
    assert.equal(await readonlyRow.getByRole('button').count(), 0, '无写权群不显示开关控件')
    assert.equal(await page.getByRole('button', { name: '授予读取权限' }).count(), 0, '授予表单已退役')
    assert.equal(await page.getByRole('button', { name: '撤销授权' }).count(), 0, '撤销按钮已退役')
    assert.ok(requests.every(request => request.action !== 'access.grant' && request.action !== 'access.revoke'), '不再发出授予/撤销请求')
    assert.ok(requests.every(request => request.action !== 'items.query' && request.action !== 'products.list'), '设置页不加载数据列表：数据浏览留在数据页')
    await page.close()

    const legacy = await mountTreePage(browser, root, input => {
      if (input.action === 'access.list') return accessReply([{ id: GROUP, name: '分析群', ownerUserId: OWNER, userIds: [OWNER, MEMBER], sharing: true, manageable: false }])
      if (input.action === 'options.list') return { body: { result: { teams: [], users: [{ id: OWNER, username: 'group-owner' }, { id: MEMBER, username: 'li-wei' }] } } }
      return baseRespond([], () => ({ status: 404, body: { error: 'missing' } }))(input)
    }, 'http://data-access.test', '', 'data-access-settings')
    await legacy.page.getByText('互读范围', { exact: true }).click()
    await legacy.page.getByRole('cell', { name: 'group-owner、li-wei', exact: true }).waitFor()
    await legacy.page.close()

    const empty = await mountTreePage(browser, root, input => {
      if (input.action === 'access.list') return accessReply([])
      return baseRespond([], () => ({ status: 404, body: { error: 'missing' } }))(input)
    }, 'http://data-access.test', '', 'data-access-settings')
    await empty.page.getByText('互读范围', { exact: true }).click()
    await empty.page.getByText('尚未加入任何群组：当前只有本人可读自己的数据。').waitFor()
    assert.equal(await empty.page.locator('table').count(), 0, '空群组不渲染群组表格')
    await empty.page.close()

    let failing = true
    const broken = await mountTreePage(browser, root, input => {
      if (input.action === 'access.list') return failing ? { status: 500, body: { error: 'audit unavailable' } } : accessReply([])
      return baseRespond([], () => ({ status: 404, body: { error: 'missing' } }))(input)
    }, 'http://data-access.test', '', 'data-access-settings')
    await broken.page.getByText('互读范围', { exact: true }).click()
    await broken.page.getByRole('button', { name: '重新读取', exact: true }).waitFor()
    assert.ok(await broken.page.getByText('数据服务暂时不可用（500），请稍后重试。').first().isVisible(), '面板错误文案与重试入口同现')
    failing = false
    await broken.page.getByRole('button', { name: '重新读取', exact: true }).click()
    await broken.page.getByText('尚未加入任何群组：当前只有本人可读自己的数据。').waitFor()
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('mutual-read scope paginates large group lists, supports search by name/member/ID, and preserves the filter across sharing toggle reload', { category: 'unit', reason: '回归：企业实机账号拥有数百群组时，互读范围将全量群组平铺渲染进单表会导致 DOM 失控。面板需按每页 20 条分页、支持按群组名/成员/ID 大小写不敏感搜索（空结果显式提示），且在切换数据共享触发 reload 后保留当前搜索词并立即显示更新后的共享状态。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-scope-paging-'))
  const browser = await launchTestBrowser()
  try {
    const ownerId = '11111111-1111-4111-8111-111111111111'
    const specialMemberId = '22222222-2222-4222-8222-222222222222'
    const groups = Array.from({ length: 25 }, (_, index) => {
      const no = index + 1
      const id = `00000000-0000-4000-8000-${String(no).padStart(12, '0')}`
      return {
        id,
        name: no === 23 ? 'Alpha-Target 群组' : `业务群组-${String(no).padStart(2, '0')}`,
        ownerUserId: ownerId,
        userIds: no === 23 ? [ownerId, specialMemberId] : [ownerId],
        sharing: false,
        manageable: true,
      }
    })
    const usernames = { [ownerId]: 'admin-owner', [specialMemberId]: 'zhao-special' }
    const { page, requests } = await mountTreePage(browser, root, input => {
      if (input.action === 'access.list') return { body: { result: { revision: 12, groups: groups.map(group => ({ ...group })), usernames } } }
      if (input.action === 'options.list') return { body: { result: { teams: [], users: [] } } }
      if (input.action === 'sharing.set') {
        const target = groups.find(group => group.id === input.group_id)
        if (!target) return { status: 404, body: { error: 'group not found' } }
        target.sharing = Boolean(input.enabled)
        return { body: { result: { sharing: target.sharing } } }
      }
      return baseRespond([], () => ({ status: 404, body: { error: 'missing' } }))(input)
    }, 'http://data-access.test', '', 'data-access-settings')

    await page.getByText('互读范围', { exact: true }).click()
    await page.getByRole('cell', { name: '业务群组-01', exact: true }).waitFor()
    assert.equal(await page.locator('.da-access-scope tbody tr').count(), 20, '首页仅渲染 20 条群组')
    assert.equal(await page.getByText('第 1 / 2 页 · 共 25 个群组', { exact: true }).isVisible(), true)
    assert.equal(await page.getByRole('button', { name: '上一页', exact: true }).isDisabled(), true)
    assert.equal(await page.getByRole('button', { name: '下一页', exact: true }).isDisabled(), false)

    await page.getByRole('button', { name: '下一页', exact: true }).click()
    await page.getByRole('cell', { name: 'Alpha-Target 群组', exact: true }).waitFor()
    assert.equal(await page.locator('.da-access-scope tbody tr').count(), 5, '第 2 页渲染剩余 5 条群组')
    assert.equal(await page.getByText('第 2 / 2 页 · 共 25 个群组', { exact: true }).isVisible(), true)
    assert.equal(await page.getByRole('button', { name: '下一页', exact: true }).isDisabled(), true)

    await page.getByRole('button', { name: '上一页', exact: true }).click()
    await page.getByRole('cell', { name: '业务群组-01', exact: true }).waitFor()
    const search = page.getByRole('searchbox', { name: '搜索群组', exact: true })
    await search.fill('ZHAO-SPECIAL')
    await page.getByRole('cell', { name: 'Alpha-Target 群组', exact: true }).waitFor()
    assert.equal(await page.locator('.da-access-scope tbody tr').count(), 1, '按成员名匹配单条群组')
    assert.equal(await page.getByRole('button', { name: '下一页', exact: true }).count(), 0, '单页结果不显示分页条')

    await search.fill('000000000023')
    assert.equal(await page.locator('.da-access-scope tbody tr').count(), 1)
    assert.equal(await page.getByRole('cell', { name: 'Alpha-Target 群组', exact: true }).isVisible(), true)

    await search.fill('no-such-group-xyz')
    await page.getByText('没有匹配的群组', { exact: true }).waitFor()
    assert.equal(await page.locator('.da-access-scope table').count(), 0)

    await search.fill('alpha-target')
    await page.getByRole('cell', { name: 'Alpha-Target 群组', exact: true }).waitFor()
    await page.getByRole('button', { name: '开启数据共享', exact: true }).click()
    await page.getByRole('button', { name: '关闭数据共享', exact: true }).waitFor()
    assert.equal(await page.getByRole('searchbox', { name: '搜索群组', exact: true }).inputValue(), 'alpha-target', 'reload 后保留当前搜索词')
    assert.equal(await page.locator('.da-access-scope tbody tr').count(), 1, 'reload 后仍按搜索词收窄到目标群组')
    assert.equal(await page.getByRole('row', { name: /Alpha-Target 群组/ }).getByText('已开启', { exact: true }).isVisible(), true)
    assert.deepEqual(
      requests.filter(request => request.action === 'sharing.set').at(-1),
      { action: 'sharing.set', group_id: '00000000-0000-4000-8000-000000000023', enabled: true },
    )
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})


const freshnessFixture = (overrides: Partial<ItemsQueryResponse> = {}): ItemsQueryResponse => ({
  items: [], data_fresh_through: null, projection_lag_seconds: null, stale: false, ...overrides,
})

caseTest('data-access list freshness labels an empty projection as awaiting data', { category: 'unit', reason: 'An empty visible set has no freshness timestamp or lag.' }, () => {
  const message = listFreshnessText(freshnessFixture(), value => value)
  assert.match(message, /暂无已同步数据/)
  assert.doesNotMatch(message, /1970|1792680000|滞后/)
})

caseTest('data-access list freshness preserves a genuinely stale dated empty result', { category: 'unit', reason: 'A filtered empty result still has a valid product watermark; its lag must not be hidden as a first-run state.' }, () => {
  assert.equal(listFreshnessText(freshnessFixture({ data_fresh_through: '2026-10-21T10:00:00.000Z', projection_lag_seconds: 900, stale: true }), value => value),
    '数据同步至 2026-10-21T10:00:00.000Z · 延迟 900 秒（滞后）')
})

caseTest('data-access list freshness preserves populated epoch anomalies and invalid timestamps', { category: 'unit', reason: 'Only the documented empty sentinel is special; conflicting populated or malformed freshness stays explicit.' }, () => {
  assert.match(listFreshnessText(freshnessFixture({ items: [recordBody('epoch-row')], data_fresh_through: '1970-01-01T00:00:00.000Z', projection_lag_seconds: 1_792_680_000, stale: true }), value => value), /1970.*1792680000.*滞后/)
  assert.match(listFreshnessText(freshnessFixture({ data_fresh_through: 'invalid-time', stale: true }), value => value), /invalid-time.*滞后/)
})

caseTest('data-access list freshness preserves a healthy dated projection', { category: 'unit', reason: 'The compact first-run presentation must not change established healthy freshness facts.' }, () => {
  const message = listFreshnessText(freshnessFixture({ data_fresh_through: '2026-10-22T10:00:00.000Z', projection_lag_seconds: 3, stale: false }), value => value)
  assert.equal(message, '数据同步至 2026-10-22T10:00:00.000Z · 延迟 3 秒')
})

caseTest('data-access empty projection retains original pagination and controls while preserving sync failures and stale facts', { category: 'unit', reason: 'Browser rendering verifies honest empty freshness and grouped dates without changing original empty pagination, reload controls, product identity, or error visibility.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-empty-state-'))
  const browser = await launchTestBrowser()
  try {
    let failed = true
    let response = freshnessFixture()
    const { page } = await mountTreePage(browser, root, input => {
      if (input.action === 'products.list') return { body: { result: { products: [{ ...PRODUCT, stats: { records: 0, objects: 0 } }] } } }
      if (input.action === 'options.list') return { body: { result: { teams: [], users: [] } } }
      if (input.action === 'access.list') return { body: { result: { revision: 1, groups: [] } } }
      if (input.action === 'items.query') return { body: { result: response } }
      return { body: { result: failed ? { ok: false, lastError: '真实同步失败' } : { ok: true } } }
    })
    await page.getByText('暂无已同步数据', { exact: false }).waitFor()
    assert.doesNotMatch(await page.locator('#data-access').innerText(), /1970|1792680000/)
    assert.equal(await page.locator('.da-pager').count(), 1)
    assert.equal(await page.locator('.da-pager').getByRole('button', { name: '刷新', exact: true }).count(), 0)
    assert.equal(await page.getByText('Agent 会话数据', { exact: true }).isVisible(), true)
    assert.match(await page.getByRole('img', { name: 'agent-session 版本 1' }).getAttribute('title') ?? '', /agent-session · v1/)
    await page.getByRole('button', { name: '筛选' }).click()
    assert.equal(await page.getByRole('group', { name: '会话开始时间范围' }).locator('input[type="date"]').count(), 2)
    await listSyncButton(page).click()
    await page.getByText('刷新异常：真实同步失败').waitFor()
    assert.equal(await page.getByRole('button', { name: '同步存在告警，悬停查看详情' }).getAttribute('title'), '真实同步失败')
    failed = false
    response = freshnessFixture({ data_fresh_through: '2026-10-21T10:00:00.000Z', projection_lag_seconds: 900, stale: true })
    await listSyncButton(page).click()
    await page.getByText('延迟 900 秒（滞后）', { exact: false }).waitFor()
    assert.equal(await page.getByText('暂无已同步数据', { exact: false }).count(), 0)
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('data-access settings carry mechanism notes, version info and the mutual-read scope only', { category: 'unit', reason: '设置槽与页面槽共用 bundle 入口但分流渲染：设置页只承载机制说明、插件/UI 版本与互读范围（授权属配置），不发起 products.list/items.query 等数据浏览请求。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-settings-'))
  const browser = await launchTestBrowser()
  try {
    const { page, requests } = await mountTreePage(browser, root, input => {
      if (input.action === 'access.list') return { body: { result: { revision: 1, groups: [] } } }
      if (input.action === 'options.list') return { body: { result: { teams: [], users: [] } } }
      if (input.action === 'products.list') return { body: { result: { products: [PRODUCT] } } }
      return { body: { result: freshnessFixture() } }
    }, 'http://data-access.test', '', 'data-access-settings')
    await page.getByRole('img', { name: /群内成员可互读彼此已上报的数据/ }).waitFor()
    assert.equal(await page.locator('.da-access-scope').count(), 1, '互读范围承载在设置页')
    assert.equal(await page.locator('.da-pager').count(), 0, '设置页无数据分页')
    assert.equal(await page.locator('.da-product-disclosure').count(), 0, '设置页无产品折叠')
    await page.getByText('尚未加入任何群组：当前只有本人可读自己的数据。').waitFor()
    assert.equal(await page.getByText('插件版本', { exact: true }).isVisible(), false)
    await page.getByText('版本信息', { exact: true }).click()
    assert.equal(await page.getByText('插件版本', { exact: true }).isVisible(), true)
    assert.equal(await page.getByText('UI 接口版本', { exact: true }).isVisible(), true)
    await page.getByText('尚未加入任何群组：当前只有本人可读自己的数据。').waitFor()
    assert.deepEqual(requests.map(request => request.action), ['options.list', 'access.list'], '设置页只取候选目录与可见性事实，不取产品与记录')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('data-access list freshness rejects missing timestamps without formatting epoch or hiding the stale flag', { category: 'unit', reason: 'Malformed or missing wire timestamps are explicit invalid data, not a never-synced sentinel or a fabricated epoch time.' }, () => {
  for (const value of [null, undefined, '', 'not-a-timestamp']) {
    const response = freshnessFixture({ data_fresh_through: value as unknown as string, stale: true })
    const message = listFreshnessText(response, () => { throw new Error('invalid timestamp must not be formatted') })
    assert.match(message, /同步时间无效/)
    assert.match(message, /服务标记为滞后/)
    assert.doesNotMatch(message, /1970|暂无已同步数据|1792680000/)
  }
  assert.match(listFreshnessText(freshnessFixture({ data_fresh_through: '1969-12-31T23:59:59.000Z', stale: true }), value => value), /1969.*滞后/)
})

caseTest('session records load before candidates and late candidates preserve filter input', { category: 'unit', reason: 'A blocked candidate response must not block records; late options update in place and failure remains visible without clearing typed filters.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-candidates-'))
  const browser = await launchTestBrowser()
  let release!: () => void
  try {
    for (const fail of [false, true]) {
      const pending = new Promise<void>(resolve => { release = resolve })
      const { page, requests } = await mountTreePage(browser, root, async input => {
        if (input.action === 'options.list' || input.action === 'access.list') {
          await pending
          if (fail) return { status: 503, body: { error: 'candidate unavailable' } }
          return { body: { result: input.action === 'options.list' ? { teams: [], users: [] } : { groups: [{ id: 'group-late', name: '迟到群组' }] } } }
        }
        if (input.action === 'products.list') return { body: { result: { products: [PRODUCT] } } }
        if (input.action === 'items.query') return { body: { result: { items: [], stale: false } } }
        if (input.action === 'stats.query') return { body: { result: { records:0, objects:0, users:0, stale:false } } }
        return { status: 400, body: { error: 'unexpected ' + input.action } }
      })
      page.setDefaultTimeout(5000)
      await page.getByText('当前筛选条件下暂无记录。').waitFor()
      assert.equal(requests.filter(input => input.action === 'items.query').length, 1)
      await page.getByRole('button', { name: '筛选' }).click()
      const filter = page.getByRole('textbox', { name: '群组', exact: true })
      await filter.fill(fail ? 'manual-id' : '迟到')
      release()
      if (fail) {
        await page.getByText(/群组候选加载失败：.*503/).waitFor()
        assert.equal(await filter.inputValue(), 'manual-id')
      } else {
        await page.getByRole('listbox', { name: '群组候选' }).getByText('迟到群组', { exact: true }).waitFor()
        assert.equal(await filter.inputValue(), '迟到')
        await page.getByRole('listbox', { name: '群组候选' }).getByRole('checkbox').check()
        await page.getByRole('button', { name: '应用筛选', exact: true }).click()
        await page.waitForFunction(() => document.querySelector('main')?.textContent?.includes('当前筛选条件下暂无记录。'))
        assert.deepEqual(requests.filter(input => input.action === 'items.query').at(-1)?.group_ids, ['group-late'])
      }
      await page.close()
    }
  } finally {
    release?.()
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('codex rollout content renders user, reasoning, paired tool calls and assistant messages in the session detail timeline', {
  category: 'unit',
  reason: 'Verifies that codex-rollout-jsonl/v1 content returned by objects.get renders as a structured message timeline (skipping developer prompts, pairing call_id tool calls/outputs) and that wrapped 500 JSON parse errors render clean Chinese user-facing messages.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-codex-'))
  const browser = await launchTestBrowser()
  try {
    const codexContent = {
      format: 'codex-rollout-jsonl/v1',
      events: [
        { timestamp: '2026-12-01T08:00:00.000Z', type: 'session_meta', payload: { id: '11111111-1111-4111-8111-111111111111' } },
        { timestamp: '2026-12-01T08:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'HIDDEN_DEV_INSTRUCTIONS' }] } },
        { timestamp: '2026-12-01T08:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '请帮我修复 Codex 会话详情展示' }] } },
        { timestamp: '2026-12-01T08:00:03.000Z', type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: '先检查解析器与 UI 时间线' }] } },
        { timestamp: '2026-12-01T08:00:04.000Z', type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'call_codex_1', name: 'apply_patch', input: '*** Begin Patch\n+fixed\n*** End Patch' } },
        { timestamp: '2026-12-01T08:00:05.000Z', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_codex_1', output: 'Success. Updated 1 file.' } },
        { timestamp: '2026-12-01T08:00:06.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已完成 Codex JSONL 会话时间线适配。' }] } },
      ],
    }
    const codexRecord = {
      ...recordBody('sess_dp_codex_ui', undefined, { total: 5, input: 1, thinking: 1, output: 1, tool_call: 1, tool_result: 1, other: 0, turns: 1 }),
      agent_tool: 'codex',
      source_format: 'codex-rollout-jsonl/v1',
      preview: '请帮我修复 Codex 会话详情',
    }
    const brokenRecord = recordBody('sess_dp_broken_ui')
    const { page } = await mountTreePage(browser, root, baseRespond(
      [codexRecord, brokenRecord],
      key => ({
        body: {
          result: {
            recordKey: key,
            summary: key === 'sess_dp_codex_ui' ? codexRecord : brokenRecord,
            children: [{ kind: 'content', sha256: 'a'.repeat(64), bytes: 512, producer: 'data-platform', channel: 'session' } satisfies SessionTreeChild],
            truncated: false,
          },
        },
      }),
      objectId => objectId === codexRecord.object.ref
        ? { body: { result: { object_id: objectId, sha256: 'a'.repeat(64), bytes: JSON.stringify(codexContent).length, content: codexContent } } }
        : { status: 400, body: { error: 'business request failed (500): Unexpected non-whitespace character after JSON at position 10' } },
    ))
    await page.getByText('sess_dp_codex_ui', { exact: true }).click()
    await page.locator('.da-msg-row .ui-msg-body').getByText('请帮我修复 Codex 会话详情展示', { exact: true }).waitFor()
    await page.locator('.da-msg-row .ui-msg-body').getByText('先检查解析器与 UI 时间线', { exact: true }).waitFor()
    await page.locator('.da-msg-row .ui-msg-body').getByText('Success. Updated 1 file.', { exact: true }).waitFor()
    await page.locator('.da-msg-row .ui-msg-body').getByText('已完成 Codex JSONL 会话时间线适配。', { exact: true }).waitFor()
    assert.equal(await page.getByText('HIDDEN_DEV_INSTRUCTIONS').count(), 0, 'developer instructions must not appear in timeline')
    assert.equal(await page.locator('.da-msg-row').count(), 4)
    await page.getByRole('button', { name: '返回列表' }).click()
    await page.getByText('sess_dp_broken_ui', { exact: true }).click()
    await page.getByText('数据服务暂时不可用（500），请稍后重试。', { exact: true }).waitFor()
    assert.equal(await page.getByText('Unexpected non-whitespace', { exact: false }).count(), 0)
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('session row context export keeps the batch selection and targets only that record', {
  category: 'unit', reason: 'The packed records plugin must keep right-click export independent of the batch toolbar.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-session-context-'))
  const browser = await launchTestBrowser()
  try {
    const { page } = await mountTreePage(browser, root, baseRespond(
      [recordBody('selected'), recordBody('target')], () => { throw new Error('Unexpected detail read') },
    ), 'http://data-access.test', '#extension/data-access/data-access-page', 'data-access-page')
    const selected = page.getByRole('checkbox', { name: '选择 selected' })
    await selected.check()
    await page.evaluate(() => {
      document.addEventListener('teams-ui-context-menu', event => {
        const { actions } = (event as CustomEvent).detail
        event.preventDefault()
        actions.find((item: { key: string }) => item.key === 'json').onClick()
      }, { once: true })
    })
    const download = page.waitForEvent('download')
    await page.getByText('target', { exact: true }).click({ button: 'right' })
    const items = JSON.parse(await readFile(await (await download).path(), 'utf8'))
    assert.deepEqual(items, [recordBody('target')])
    await assertLocatorChecked(selected)
    await assertLocatorChecked(page.getByRole('checkbox', { name: '选择 target' }), false)
  } finally { await browser.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('packed data-access UI exports only data-access-page and data-access-settings contributions', {
  category: 'unit',
  reason: 'Verifies that after moving session-records to session-management, data-access UI bundle and manifest expose strictly data-access-page and data-access-settings.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ui-contribs-'))
  const browser = await launchTestBrowser()
  try {
    const artifact = await getDataAccessArtifact(root)
    assert.deepEqual(artifact.manifest.contributions?.map(item => item.id), ['data-access-page', 'data-access-settings'])
    const page = await browser.newPage()
    await page.route('http://data-access.test/**', async route => {
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<main id="root"></main>' })
    })
    await page.goto('http://data-access.test')
    await addModuleScript(page, `import { contributions } from 'data:text/javascript;base64,${Buffer.from(artifact.files['ui.js']!).toString('base64')}';\nglobalThis.__dataAccessContributions = contributions;`)
    const exportedIds = await page.evaluate(() =>
      ((globalThis as unknown as { __dataAccessContributions: Array<{ id: string }> }).__dataAccessContributions).map(item => item.id),
    )
    assert.deepEqual(exportedIds, ['data-access-page', 'data-access-settings'])
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

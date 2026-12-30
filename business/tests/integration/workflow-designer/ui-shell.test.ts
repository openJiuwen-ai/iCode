// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { addModuleScript, launchTestBrowser, type TestBrowser, assertLocatorText } from '../../../../engineering/testing/browser.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { parseRoute, registeredPages, resolveComposition } from '../../../../framework/client/ui/src/page-registry.js'
import { packWorkflowDesigner } from '../../../domain/workflow-designer/pack.js'

const ROUTE = 'extension/workflow-designer/workflow-designer-page'
const KEY = '0123456789abcdef'
const AGENT_WORKFLOW_HASH = '#agent?workflow=open'

type Answer = { status?: number; body: unknown }
type Handler = (action: string, body: Record<string, unknown>) => Answer | Promise<Answer>

const emptyOverview = { engine: { available: true }, entries: [] }
const GLOBAL_SCRIPT_PATH = '/global/.chrys/workflows/requirement_review.py'
const overviewWithEntry = {
  engine: { available: true },
  entries: [{ key: KEY, source: 'global', entered: true, title: '需求评审', workflowId: 'requirement_review', path: GLOBAL_SCRIPT_PATH }],
}

function designerMock(overrides: Partial<Record<string, (body: Record<string, unknown>) => Answer>> = {}): Handler {
  return (action, body) => {
    const override = overrides[action]
    if (override) return override(body)
    switch (action) {
      case 'scripts.overview': return { body: emptyOverview }
      case 'scripts.enter': return { body: overviewWithEntry.entries[0] }
      case 'script.read':
      case 'script.refresh': return {
        body: {
          key: String(body.key), title: '需求评审', workflowId: 'requirement_review', scriptScope: 'global',
          scriptPath: GLOBAL_SCRIPT_PATH, sessionScriptPath: '/data/scripts/requirement_review.py',
          unsavedChanges: false, metaState: 'valid', state: 'parsed', diagnostics: [], manifest: null,
          errors: [], warnings: [], regions: [], notes: [], predicates: {},
        },
      }
      case 'script.preview': return { body: { key: String(body.key), digest: 'digest-1', manifest: null, origin: 'static', reconcile: [], reconcileState: 'no-static-model', cached: false } }
      case 'session.prepare': return { body: { state: 'ready', session: { sessionId: 'a1b2c3d4e5f6', resumed: false } } }
      case 'session.read': return { body: { events: [], cursor: 0, truncated: false, streaming: false, unknownUpdates: 0, permissions: [], inputs: [], preparation: { state: 'ready', session: { sessionId: 'a1b2c3d4e5f6', resumed: false } } } }
      case 'session.release': return { body: { released: true } }
      default: throw new Error(`unexpected designer action: ${action}`)
    }
  }
}

async function mountDesigner(browser: TestBrowser, handler: Handler, hash = '') {
  const page = await browser.newPage()
  await page.addInitScript('globalThis.__name = (value) => value')
  const calls: Array<Record<string, unknown>> = []
  await page.route('http://workflow-designer.test/**', async route => {
    if (route.request().resourceType() === 'document') {
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<main id="root"></main>' })
      return
    }
    const input = route.request().postDataJSON() as Record<string, unknown>
    calls.push(input)
    const outcome = await handler(String(input.action), input)
    if (outcome.status && outcome.status >= 400) {
      await route.fulfill({ status: outcome.status, contentType: 'application/json', body: JSON.stringify(outcome.body) })
      return
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: outcome.body }) })
  })
  await page.goto(`http://workflow-designer.test${hash}`)
  return { page, calls }
}

const inject = async (page: Page, files: Record<string, string>) => {
  await addModuleScript(page, `import { mount, uiApi, contributions } from 'data:text/javascript;base64,${Buffer.from(files['ui.js']!).toString('base64')}';\nglobalThis.__mountDesigner = mount;\nglobalThis.__designerExports = { uiApi, contributions };`)
}

const mount = (page: Page, contributionId = 'workflow-designer-page') => page.evaluate(id => {
  const host = globalThis as unknown as {
    __controller?: AbortController
    __dispose?: () => void
    __errors?: string[]
    __observedActions?: string[]
    __mountDesigner(container: HTMLElement, context: unknown): () => void
  }
  const controller = new AbortController()
  host.__controller = controller
  host.__errors = []
  host.__observedActions = []
  host.__dispose = host.__mountDesigner(document.querySelector('#root')!, {
    contributionId: id, device: 'local', preview: false, signal: controller.signal,
    setDirty() {}, reportError(error: unknown) { (host.__errors ??= []).push(String(error)) },
    observation: {
      observeBrowserOperation: async (_name: string, _attributes: unknown, work: (operation: unknown) => Promise<unknown>) =>
        await work({ event: () => {} }),
      tracedJson: async (_name: string, url: RequestInfo | URL, init?: RequestInit) => {
        const body = init?.body === undefined ? undefined : JSON.parse(String(init.body)) as { action?: string }
        if (body?.action) (host.__observedActions ??= []).push(body.action)
        const response = await fetch(url, init)
        return { response, value: await response.json() }
      },
    },
  })
}, contributionId)

const observedActions = (page: Page) => page.evaluate(() => (globalThis as unknown as { __observedActions?: string[] }).__observedActions)

caseTest('the designer registers a hidden-navigation page that keeps its route but stays out of the sidebar and search', {
  category: 'unit',
  reason: 'The designer is dual-form (§5): only the orchestrator is a page — reachable by route from the Agent 管理工作流弹窗 or a ?key= deep link — so that contribution must resolve for the shell (route, single main entry, no cards) while navigation:"hidden" keeps it out of the navigation groups and the topbar search, both of which filter on navigation:"hidden". The workflow-entry region must not register as a page: it has no route of its own and lives inside agent-management\'s dialog.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-workflow-designer-ui-'))
  try {
    const artifact = await packWorkflowDesigner('1.0.0', join(root, 'workflow-designer.json'))
    const slots = (artifact.manifest.contributions ?? []).map(item => ({ bundleId: artifact.manifest.id, ...item }))
    const context = { preview: false, device: 'local' } as const
    const pages = registeredPages(slots, context)
    const page = pages.find(item => item.id === 'workflow-designer:workflow-designer-page')
    assert.ok(page, 'the packed contribution must register as its own page')
    assert.equal(page.title, '工作流编排')
    assert.equal(page.route, ROUTE)
    assert.equal(page.navigation, 'hidden', 'the page keeps a direct route without advertising an independent page')
    assert.equal(
      pages.some(item => item.id === 'workflow-designer:workflow-entry'),
      false,
      'the entry region is not a page — it never registers a route of its own',
    )
    assert.equal(
      pages.filter(item => item.navigation !== 'hidden').some(item => item.id === 'workflow-designer:workflow-designer-page'),
      false,
      'the sidebar and the topbar search both filter navigation:"hidden" — the page must not appear there',
    )

    const composition = resolveComposition(page, parseRoute(`#${ROUTE}`), slots, context)
    assert.equal(composition.issue, undefined)
    assert.deepEqual(composition.entries.map(entry => entry.item.id), ['workflow-designer-page'])
    assert.equal(composition.ownsHeading, false, 'the page name stays with the shell chrome')
    assert.equal(composition.fullWorkspace, false)
    assert.equal(composition.cards.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the entry region form mounts only the entry view and reaches its call surface through the host observation channel', {
  category: 'unit',
  reason: 'The workflow-entry region (mounted by agent-management inside its workflow dialog) must mount only the entry view — the orchestrator DOM belongs to the hidden page, so the two forms never share a document — and every request must run through the host-injected observation (tracedJson inside observeBrowserOperation, UI API 7) instead of a bare fetch, so the shell can trace each plugin action. The packed module must export uiApi 7 and exactly the two contributions.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-workflow-designer-ui-'))
  const browser = await launchTestBrowser()
  try {
    const artifact = await packWorkflowDesigner('1.0.0', join(root, 'workflow-designer.json'))
    const { page, calls } = await mountDesigner(browser, designerMock())
    await inject(page, artifact.files)

    const exports = await page.evaluate(() => (globalThis as unknown as { __designerExports?: { uiApi: string; contributions: unknown[] } }).__designerExports)
    assert.equal(exports?.uiApi, '7', 'the packed UI module declares UI API 7')
    assert.deepEqual(exports?.contributions, [
      { id: 'workflow-entry', slot: 'region', target: 'agent.workflow', title: '工作流' },
      { id: 'workflow-designer-page', slot: 'page', title: '工作流编排', navigation: 'hidden' },
    ])

    await mount(page, 'workflow-entry')
    const entry = page.locator("[data-workflow-designer] [data-view='entry']")
    const orchestrator = page.locator("[data-workflow-designer] [data-view='orchestrator']")
    await entry.waitFor()
    assert.equal(await orchestrator.count(), 0, 'the region form does not mount the orchestrator DOM — that view belongs to the hidden page')
    assert.equal(await entry.isVisible(), true)
    await page.locator('[data-entry-list] .wd-empty', { hasText: '还没有可编排的工作流' }).waitFor()

    assert.deepEqual(await observedActions(page), ['scripts.overview'], 'every request must be routed through the host observation channel')
    assert.deepEqual(calls, [{ action: 'scripts.overview' }])
    assert.equal(await page.evaluate(() => location.hash), '', 'the entry region writes no route — opening a script hands over to the page form deep link')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('clicking an entry in the region form posts scripts.enter and jumps to the orchestrator page deep link', {
  category: 'unit',
  reason: 'The entry key of an unentered script is only path-derived: scripts.enter is the idempotent hand-over that registers the working copy and answers with the registry key, and only that key may drive the orchestrator page deep link (#extension/workflow-designer/workflow-designer-page?key=…). The region itself must not try to mount the orchestrator — it issues no script or session action after the jump.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-workflow-designer-ui-'))
  const browser = await launchTestBrowser()
  try {
    const artifact = await packWorkflowDesigner('1.0.0', join(root, 'workflow-designer.json'))
    const { page, calls } = await mountDesigner(browser, designerMock({ 'scripts.overview': () => ({ body: overviewWithEntry }) }))
    await inject(page, artifact.files)
    await mount(page, 'workflow-entry')

    await page.locator(`[data-entry-key="${KEY}"] .wd-entry-main`).click()
    await page.waitForFunction(expected => location.hash === expected, `#${ROUTE}?key=${KEY}`)
    const enter = calls.find(entry => entry.action === 'scripts.enter')!
    assert.deepEqual(
      { scriptPath: enter.scriptPath, workflowId: enter.workflowId, title: enter.title, source: enter.source },
      { scriptPath: GLOBAL_SCRIPT_PATH, workflowId: 'requirement_review', title: '需求评审', source: 'global' },
      'the hand-over carries the row facts so business can register the working copy idempotently',
    )
    assert.deepEqual(calls.map(entry => entry.action), ['scripts.overview', 'scripts.enter'], 'the region form loads the overview and hands the row over — the page form loads the script itself')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a deep link with a valid key opens the orchestrator and keeps the key in the route', {
  category: 'unit',
  reason: 'The orchestrator writes the current script key into ?key= so a refresh or a shared link reopens the same script: at mount a key matching SCRIPT_KEY_PATTERN must enter the orchestrator view, keep the key in the hash, and address the follow-up calls (script.read, session.prepare) by that key. The page form mounts no entry DOM — the entry list lives in the agent-management region.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-workflow-designer-ui-'))
  const browser = await launchTestBrowser()
  try {
    const artifact = await packWorkflowDesigner('1.0.0', join(root, 'workflow-designer.json'))
    const { page, calls } = await mountDesigner(browser, designerMock(), `#${ROUTE}?key=${KEY}`)
    await inject(page, artifact.files)
    await mount(page)

    await page.locator("[data-workflow-designer] [data-view='orchestrator']").waitFor()
    assert.equal(await page.locator("[data-workflow-designer] [data-view='entry']").count(), 0, 'the page form mounts no entry DOM')
    assert.equal(await page.evaluate(() => location.hash), `#${ROUTE}?key=${KEY}`)
    const read = calls.find(entry => entry.action === 'script.read')
    assert.ok(read, 'entering the orchestrator must read the script')
    assert.equal(read!.key, KEY)
    const prepare = calls.find(entry => entry.action === 'session.prepare')
    assert.ok(prepare, 'entering the orchestrator must prepare the chat session')
    assert.equal(prepare!.key, KEY)
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a deep link with an invalid key bounces straight back to the Agent 管理页 workflow dialog', {
  category: 'unit',
  reason: 'The orchestrator page no longer carries the entry view (§5): a stale or hand-edited ?key= that fails SCRIPT_KEY_PATTERN has no registry entry behind it, so the page must not render anything for it. It jumps to #agent?workflow=open — the explicit contract agent-management consumes to reopen the workflow dialog — and issues no designer action for the dead key.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-workflow-designer-ui-'))
  const browser = await launchTestBrowser()
  try {
    const artifact = await packWorkflowDesigner('1.0.0', join(root, 'workflow-designer.json'))
    const { page, calls } = await mountDesigner(browser, designerMock(), `#${ROUTE}?key=definitely-not-a-key`)
    await inject(page, artifact.files)
    await mount(page)

    await page.waitForFunction(expected => location.hash === expected, AGENT_WORKFLOW_HASH)
    assert.equal(await page.locator("[data-workflow-designer] [data-view='entry']").count(), 0, 'the page form mounts no entry DOM to fall back to')
    assert.deepEqual(calls, [], 'no designer action may be issued for an invalid key')
    assert.deepEqual(await observedActions(page), [], 'nothing goes through the observation channel either')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a deep link without any key parameter bounces back to the Agent 管理页 workflow dialog the same way', {
  category: 'unit',
  reason: 'The mount-time else branch is shared by every unusable deep link, not just an invalid one: a hash with no ?key= query at all — a hand-stripped or stale orchestration URL — reads a null key and must behave exactly like an invalid key, because only a key matching SCRIPT_KEY_PATTERN may enter the orchestrator. The page renders nothing, issues no designer action and no observation, and jumps to #agent?workflow=open so the Agent 管理工作流弹窗 reopens.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-workflow-designer-ui-'))
  const browser = await launchTestBrowser()
  try {
    const artifact = await packWorkflowDesigner('1.0.0', join(root, 'workflow-designer.json'))
    const { page, calls } = await mountDesigner(browser, designerMock(), `#${ROUTE}`)
    await inject(page, artifact.files)
    await mount(page)

    await page.waitForFunction(expected => location.hash === expected, AGENT_WORKFLOW_HASH)
    assert.equal(await page.locator("[data-workflow-designer] [data-view='entry']").count(), 0, 'the page form mounts no entry DOM to fall back to')
    assert.deepEqual(calls, [], 'no designer action may be issued without a key')
    assert.deepEqual(await observedActions(page), [], 'nothing goes through the observation channel either')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a failing overview read is reported to the host and shown in the entry view', {
  category: 'unit',
  reason: 'Storage failures must be visible: the entry view (region form) shows the error text and hands the failure to the shell instead of rendering an empty success state.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-workflow-designer-ui-'))
  const browser = await launchTestBrowser()
  try {
    const artifact = await packWorkflowDesigner('1.0.0', join(root, 'workflow-designer.json'))
    const { page, calls } = await mountDesigner(browser, () => ({ status: 500, body: { error: 'workflow designer storage is unavailable' } }))
    await inject(page, artifact.files)
    await mount(page, 'workflow-entry')
    const failure = page.locator('[data-entry-error]')
    await failure.waitFor()
    await assertLocatorText(failure, /workflow designer storage is unavailable/)
    assert.deepEqual(await page.evaluate(() => (globalThis as unknown as { __errors?: string[] }).__errors), ['Error: workflow designer storage is unavailable'])
    assert.equal(calls.length, 1)
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('unmounting the designer page removes the mount and its local styles', {
  category: 'unit',
  reason: 'A page contribution must release both its DOM and the style element it appended, so switching sections leaves nothing behind.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-workflow-designer-ui-'))
  const browser = await launchTestBrowser()
  try {
    const artifact = await packWorkflowDesigner('1.0.0', join(root, 'workflow-designer.json'))
    const { page } = await mountDesigner(browser, designerMock(), `#${ROUTE}?key=${KEY}`)
    await inject(page, artifact.files)
    await mount(page)
    await page.locator('[data-workflow-designer]').waitFor()
    assert.equal(await page.locator('#root style').count(), 1, 'the local style sheet belongs to the mount')
    await page.evaluate(() => (globalThis as unknown as { __dispose(): void }).__dispose())
    assert.equal(await page.locator('#root > *').count(), 0, 'unmount must remove the mount and its styles')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

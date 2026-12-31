// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { addModuleScript, launchTestBrowser, type TestBrowser, assertLocatorText, assertLocatorTextContains } from '../../../../engineering/testing/browser.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { uiCss } from '../../../../framework/client/gateway/src/server.js'
import { packWorkflowDesigner } from '../../../domain/workflow-designer/pack.js'
import type {
  ChatEvent, ChatPreparation, ChatRead, ChatSession, EngineManifest, ScriptPreview, ScriptView,
} from '../../../domain/workflow-designer/src/contract.js'


const CHAT_SESSION = 'a1b2c3d4e5f6'
const REQUEST_KEY = '11111111-1111-1111-1111-111111111111'
const KEY = '0123456789abcdef'
const KEY2 = '89abcdef01234567'
const DRAFT_KEY = 'draft-01234567-89ab-cdef-0123-456789abcdef'
const PROJECT_SAVE_PATH = '/repo/.chrys/workflows/requirement_review.py'
const GLOBAL_SCRIPT_PATH = '/global/.chrys/workflows/requirement_review.py'
const ROUTE = 'extension/workflow-designer/workflow-designer-page'

type Answer = { status?: number; body: unknown }
type Handler = (action: string, body: Record<string, unknown>) => Answer | Promise<Answer>
type Override = (body: Record<string, unknown>) => Answer | Promise<Answer>

const manifest: EngineManifest = {
  schema_version: 1, title: '需求评审', description: null, start: 'start', outputs: ['report'],
  nodes: [
    { id: 'start', kind: 'python', parent_loop: null, timeout: 60, retry: { max_attempts: 1, backoff: 0 }, agent: null, callable: { name: 'read_input', arity: 2, async: false }, loop: null },
    { id: 'review', kind: 'agent', parent_loop: null, timeout: null, retry: { max_attempts: 3, backoff: 0 }, agent: { profile: 'Reviewer', model: null, instructions_suffix: null }, callable: null, loop: null },
    { id: 'gate', kind: 'python', parent_loop: null, timeout: null, retry: { max_attempts: 1, backoff: 0 }, agent: null, callable: { name: 'gate', arity: 1, async: false }, loop: null },
    { id: 'report', kind: 'python', parent_loop: null, timeout: null, retry: { max_attempts: 1, backoff: 0 }, agent: null, callable: { name: 'report', arity: 1, async: false }, loop: null },
  ],
  edges: [
    { id: 'start->review', src: 'start', dst: 'review', conditional: false, predicate: null, switch: null },
    { id: 'review->gate', src: 'review', dst: 'gate', conditional: true, predicate: 'needs_revision', switch: null },
    { id: 'gate->report', src: 'gate', dst: 'report', conditional: false, predicate: null, switch: null },
  ],
  warnings: [],
}

const wideManifest: EngineManifest = (() => {
  const nodes = Array.from({ length: 20 }, (_, index) => ({
    id: `n${index}`, kind: 'python' as const, parent_loop: null, timeout: null,
    retry: { max_attempts: 1, backoff: 0 }, agent: null, callable: { name: `step${index}`, arity: 1, async: false }, loop: null,
  }))
  const edges = Array.from({ length: 19 }, (_, index) => ({
    id: `n${index}->n${index + 1}`, src: `n${index}`, dst: `n${index + 1}`, conditional: false, predicate: null, switch: null,
  }))
  return { schema_version: 1, title: '宽图', description: null, start: 'n0', outputs: ['n19'], nodes, edges, warnings: [] }
})()

const tallManifest: EngineManifest = (() => {
  const node = (id: string, callable: string) => ({
    id, kind: 'python' as const, parent_loop: null, timeout: null, retry: { max_attempts: 1, backoff: 0 }, agent: null, callable: { name: callable, arity: 1, async: false }, loop: null,
  })
  const parallel = Array.from({ length: 8 }, (_, index) => node(`p${index}`, `step${index}`))
  const edge = (src: string, dst: string) => ({ id: `${src}->${dst}`, src, dst, conditional: false, predicate: null, switch: null })
  return {
    schema_version: 1, title: '高图', description: null, start: 'start', outputs: ['done'],
    nodes: [node('start', 'read_input'), ...parallel, node('done', 'finish')],
    edges: [...parallel.map(entry => edge('start', entry.id)), ...parallel.map(entry => edge(entry.id, 'done'))],
    warnings: [],
  }
})()

const loopedManifest: EngineManifest = (() => {
  const node = (id: string, over: Partial<EngineManifest['nodes'][number]> = {}) => ({
    id, kind: 'python' as const, parent_loop: null, timeout: 300, retry: { max_attempts: 1, backoff: 0 },
    agent: null, callable: { name: id, arity: 1, async: false }, loop: null, ...over,
  })
  const edge = (src: string, dst: string) => ({ id: `${src}->${dst}`, src, dst, conditional: false, predicate: null, switch: null })
  return {
    schema_version: 1, title: '循环样例', description: null, start: 'prep', outputs: ['done'],
    nodes: [
      node('prep'), node('mid'),
      node('open_round', { parent_loop: 'refine' }), node('review', { parent_loop: 'refine', timeout: null }),
      node('refine', { kind: 'loop', timeout: null, callable: null, loop: { entry: 'open_round', exit: 'review', body: ['open_round', 'review'], until: 'settled', max_iterations: 3, on_exhausted: 'continue' } }),
      node('done'),
    ],
    edges: [edge('prep', 'mid'), edge('mid', 'refine'), edge('refine', 'done'), edge('open_round', 'review')],
    warnings: [],
  }
})()

function scriptView(key: string, over: Partial<ScriptView> = {}): ScriptView {
  const base: ScriptView = {
    key, title: '需求评审', workflowId: 'requirement_review', scriptScope: 'global',
    scriptPath: GLOBAL_SCRIPT_PATH,
    sessionScriptPath: `/data/scripts/${key}/requirement_review.py`,
    unsavedChanges: false,
    metaState: 'valid', state: 'parsed', diagnostics: [], manifest, errors: [], warnings: [],
    regions: ['wiring', 'helpers', 'node:start', 'node:gate'],
    notes: [],
    predicates: { needs_revision: { kind: 'always', value: true } },
  }
  return { ...base, ...over }
}

const readySession = (over: Partial<ChatSession> = {}): ChatSession => ({ sessionId: CHAT_SESSION, resumed: false, ...over })

const emptyRead = (over: Partial<ChatRead> = {}): ChatRead => ({
  events: [], cursor: 0, truncated: false, streaming: false, unknownUpdates: 0, permissions: [], inputs: [],
  preparation: { state: 'ready', session: readySession() }, ...over,
})

const PREVIEW_DIGEST = 'preview-digest-1'

function previewOf(over: Partial<ScriptPreview> = {}): ScriptPreview {
  return { key: KEY, digest: PREVIEW_DIGEST, manifest, origin: 'engine-sdk', reconcile: [], reconcileState: 'compared', cached: false, ...over }
}

function unexpected(action: string): never {
  throw new Error(`unexpected designer action: ${action}`)
}

function designerMock(config: {
  script: ScriptView | ((body: Record<string, unknown>) => ScriptView)
  overrides?: Partial<Record<string, Override>>
}): Handler {
  const scriptOf = (body: Record<string, unknown>) => (typeof config.script === 'function' ? config.script(body) : config.script)
  return (action, body) => {
    const override = config.overrides?.[action]
    if (override) return override(body)
    switch (action) {
      case 'script.read':
      case 'script.refresh':
      case 'script.edit': return { body: scriptOf(body) }
      case 'script.preview': return { body: previewOf() }
      case 'script.save':
        return { body: { saved: true, path: PROJECT_SAVE_PATH, replaced: false, bytes: 2048, view: scriptOf(body) } }
      case 'session.prepare': return { body: { state: 'ready', session: readySession() } }
      case 'session.read': return { body: emptyRead() }
      case 'session.send': return { body: { accepted: true } }
      case 'session.stop': return { body: { stopped: true } }
      case 'session.answer': return { body: { answered: true } }
      case 'session.answerInput': return { body: { answered: true } }
      case 'session.mode': return { body: {} }
      case 'session.release': return { body: { released: true } }
      case 'directory.list':
        return { body: { path: String(body.path ?? '/home'), parent: null, directories: [], truncated: false } }
      default: return unexpected(action)
    }
  }
}

async function withDesigner(
  handler: Handler,
  run: (page: Page, actions: Array<Record<string, unknown>>) => Promise<void>,
  { hostHtml = '<main id="root"></main>', hash = `#${ROUTE}?key=${KEY}` }: { hostHtml?: string; hash?: string } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'icode-workflow-orchestrator-'))
  const browser: TestBrowser = await launchTestBrowser()
  try {
    const artifact = await packWorkflowDesigner('1.0.0', join(root, 'workflow-designer.json'))
    const page = await browser.newPage()
    await page.addInitScript('globalThis.__name = (value) => value')
    page.setDefaultTimeout(10_000)
    const actions: Array<Record<string, unknown>> = []
    await page.route('http://workflow-designer.test/**', async route => {
      if (route.request().resourceType() === 'document') {
        await route.fulfill({ status: 200, contentType: 'text/html', body: hostHtml })
        return
      }
      const body = route.request().postDataJSON() as Record<string, unknown>
      actions.push(body)
      const answer = await handler(String(body.action), body)
      if (answer.status && answer.status >= 400) {
        await route.fulfill({ status: answer.status, contentType: 'application/json', body: JSON.stringify(answer.body) })
        return
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: answer.body }) })
    })
    await page.goto(`http://workflow-designer.test${hash}`)
    await addModuleScript(page, `import { mount } from 'data:text/javascript;base64,${Buffer.from(artifact.files['ui.js']!).toString('base64')}';\nglobalThis.__mountDesigner = mount;`)
    await mountPage(page)
    await page.locator('[data-workflow-designer]').waitFor()
    await run(page, actions)
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
}

const mountPage = (page: Page) => page.evaluate(() => {
  const host = globalThis as unknown as {
    __controller?: AbortController
    __dispose?: () => void
    __errors?: string[]
    __mountDesigner(container: HTMLElement, context: unknown): () => void
  }
  const controller = new AbortController()
  host.__controller = controller
  host.__errors = []
  host.__dispose = host.__mountDesigner(document.querySelector('#root')!, {
    contributionId: 'workflow-designer-page', device: 'local', preview: false, signal: controller.signal,
    setDirty() {}, reportError(error: unknown) { (host.__errors ??= []).push(String(error)) },
    observation: {
      observeBrowserOperation: async (_name: string, _attributes: unknown, work: (operation: unknown) => Promise<unknown>) =>
        await work({ event: () => {} }),
      tracedJson: async (_name: string, url: RequestInfo | URL, init?: RequestInit) => {
        const response = await fetch(url, init)
        return { response, value: await response.json() }
      },
    },
  })
})

async function remountDesigner(page: Page, hash: string): Promise<void> {
  await page.evaluate(() => { (globalThis as unknown as { __dispose?: () => void }).__dispose?.() })
  await page.evaluate(next => { location.hash = next }, hash)
  await mountPage(page)
}

async function waitForAction(actions: Array<Record<string, unknown>>, name: string, count = 1): Promise<void> {
  const deadline = Date.now() + 8_000
  while (actions.filter(entry => entry.action === name).length < count) {
    if (Date.now() > deadline) throw new Error(`designer action ${name} was not observed ${count} time(s)`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function waitForSendGate(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-orch-send]') as HTMLButtonElement | null
    return !!button && button.getAttribute('aria-label') === '发送' && button.title === ''
  })
}

async function sendGate(page: Page): Promise<{ label: string | null; title: string }> {
  return page.evaluate(() => {
    const button = document.querySelector('[data-orch-send]')
    return { label: button?.getAttribute('aria-label') ?? null, title: (button as HTMLButtonElement | null)?.title ?? '' }
  })
}

async function waitForState(page: Page, text: string): Promise<void> {
  await page.waitForFunction(expected => document.querySelector('[data-orch-state]')?.textContent === expected, text)
}

async function waitForNotice(page: Page, text: string): Promise<void> {
  await page.waitForFunction(expected => [...document.querySelectorAll('[data-orch-session-notice], [data-orch-save-notice]')].some(element => element.textContent?.includes(expected)), text)
}

async function waitForOrchestrator(page: Page): Promise<void> {
  await page.locator('[data-view="orchestrator"] [data-orch-bar]').waitFor()
}


caseTest('entering the orchestrator starts the chat preparation with only the key and locks the composer until the session is ready', {
  category: 'unit',
  reason: 'D14 makes session preparation the gate for the whole conversation: the page must post session.prepare { key } exactly (business derives the working directory from the registry, and the resume identity is read from the registry too, so no cwd and no sessionId may be sent), keep input+send disabled while preparing — otherwise the user speaks into a half-loaded session — and put the key into the ?key= route. Preparation no longer runs inside that call (D63), so the page must also start polling session.read right away and take "ready" from the read.',
}, async () => {
  let releaseRead!: () => void
  const gate = new Promise<void>(resolve => { releaseRead = resolve })
  let firstRead = true
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.prepare': () => ({ body: { state: 'preparing' } }),
      'session.read': async () => {
        if (firstRead) { firstRead = false; await gate }
        return { body: emptyRead() }
      },
    },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await waitForState(page, '正在准备')
    assert.equal(await page.locator('[data-orch-input]').isDisabled(), true)
    assert.equal(await page.locator('[data-orch-send]').isDisabled(), true)
    assert.equal(await page.evaluate(() => location.hash), `#${ROUTE}?key=${KEY}`, 'the orchestrator writes its key into the route')

    await waitForAction(actions, 'session.prepare')
    const prepare = actions.find(entry => entry.action === 'session.prepare')!
    assert.deepEqual(prepare, { action: 'session.prepare', key: KEY }, 'the working directory and the resume identity are derived by business from the registry; the UI sends only the key')
    await waitForAction(actions, 'session.read')

    releaseRead()
    await waitForState(page, '空闲')
    assert.equal(await page.locator('[data-orch-input]').isDisabled(), false)

    await page.locator('[data-action="orch-back"]').click()
    await waitForAction(actions, 'session.release')
    assert.equal(actions.find(entry => entry.action === 'session.release')!.key, KEY)
    await page.waitForFunction(expected => location.hash === expected, '#agent?workflow=open')

    await remountDesigner(page, `#${ROUTE}?key=${KEY}`)
    await waitForAction(actions, 'session.prepare', 2)
    const reopened = actions.filter(entry => entry.action === 'session.prepare')[1]!
    assert.deepEqual(reopened, { action: 'session.prepare', key: KEY })
  })
})


caseTest('a failed session preparation is an error, keeps the composer locked and retries under the same key', {
  category: 'unit',
  reason: 'D14 forbids treating a failed resume as "no history": the page must drop into 出错 with input still disabled and a visible 重试恢复 that re-sends session.prepare under the same script key (the resume identity stays in the registry), so an earlier conversation is never silently thrown away. The failure now arrives as a preparation state (D63), so the retry has to work off that state rather than off a rejected call.',
}, async () => {
  let calls = 0
  let preparation: ChatPreparation = { state: 'preparing' }
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.prepare': () => {
        calls += 1
        preparation = calls === 1
          ? { state: 'failed', problem: '无法恢复会话：会话存储不可用' }
          : { state: 'ready', session: readySession({ resumed: true }) }
        return { body: preparation }
      },
      'session.read': () => ({ body: emptyRead({ preparation }) }),
    },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await waitForState(page, '出错')
    assert.equal(await page.locator('[data-orch-input]').isDisabled(), true)
    assert.equal(await page.locator('[data-orch-send]').isDisabled(), true)
    assert.equal(await page.locator('[data-orch-retry]').isVisible(), true)
    await assertLocatorText(page.locator('[data-orch-session-notice]'), /会话出错/)

    await page.locator('[data-orch-retry]').click()
    await waitForAction(actions, 'session.prepare', 2)
    const prepares = actions.filter(entry => entry.action === 'session.prepare')
    assert.deepEqual(prepares.map(entry => entry.key), [KEY, KEY])

    await waitForState(page, '空闲')
    assert.equal(await page.locator('[data-orch-input]').isDisabled(), false)
    assert.equal(await page.locator('[data-orch-retry]').isVisible(), false)
    assert.deepEqual(await page.evaluate(() => (globalThis as unknown as { __errors?: string[] }).__errors), [])
  })
})

caseTest('a rejected session.prepare stays local to the chat panel and renderOrchestrator re-measures --wd-fill when layout shifts', {
  category: 'unit',
  reason: 'Session preparation rejections are recoverable through the left panel retry button and must not leave a permanent host error banner via context.reportError; additionally, renderOrchestrator must recompute --wd-fill after DOM/status updates so the bottom status bar is never clipped when the top offset changes.',
}, async () => {
  let prepareCalls = 0
  let previewCalls = 0
  const hostHtml = '<div id="host" style="height:420px;box-sizing:border-box;overflow:auto;padding:16px 24px"><div id="prefix" style="height:60px"></div><main id="root"></main></div>'
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.prepare': () => {
        prepareCalls += 1
        return prepareCalls === 1
          ? { status: 500, body: { error: '引擎不可用：临时失败' } }
          : { body: { state: 'ready', session: readySession() } }
      },
      'script.preview': () => {
        previewCalls += 1
        return { body: previewOf({ digest: `preview-fill-${previewCalls}` }) }
      },
    },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await waitForState(page, '出错')
    await assertLocatorText(page.locator('[data-orch-session-notice]'), /引擎不可用：临时失败/)
    assert.deepEqual(await page.evaluate(() => (globalThis as unknown as { __errors?: string[] }).__errors), [], 'rejected session.prepare must not invoke context.reportError')

    await page.evaluate(() => {
      const prefix = document.querySelector('#prefix') as HTMLElement
      prefix.style.height = '100px'
    })
    await page.locator('[data-orch-retry]').click()
    await waitForState(page, '空闲')
    await page.waitForFunction(() => (document.querySelector('[data-workflow-designer]') as HTMLElement).style.getPropertyValue('--wd-fill') === '288px')
    const measured = await page.evaluate(() => {
      const host = document.querySelector('#host') as HTMLElement
      const status = document.querySelector('[data-orch-status]') as HTMLElement
      return {
        hostBottom: host.getBoundingClientRect().bottom,
        statusBottom: status.getBoundingClientRect().bottom,
        hostScrollHeight: host.scrollHeight,
        hostClientHeight: host.clientHeight,
      }
    })
    assert.ok(measured.statusBottom <= measured.hostBottom + 1, `bottom statusbar must not be clipped below host: ${JSON.stringify(measured)}`)
    assert.ok(measured.hostScrollHeight <= measured.hostClientHeight + 1, `host must not overflow after layout shift: ${JSON.stringify(measured)}`)
    assert.deepEqual(await page.evaluate(() => (globalThis as unknown as { __errors?: string[] }).__errors), [])
  }, { hostHtml })
})


caseTest('restored history renders role bubbles, completed tool rows and an unlabelled divider', {
  category: 'unit',
  reason: '§8.1 requires the restored conversation to be replayed by role (user/agent/tool) and separated from the current turn by a divider that carries no text, so a user cannot mistake an old conclusion for this session\'s result.',
}, async () => {
  const history: ChatEvent[] = [
    { kind: 'message', role: 'user', text: '把 gate 改成用 QA 档案' },
    { kind: 'message', role: 'agent', text: '好的，我来改。' },
    { kind: 'tool', toolCallId: 'call_1', title: 'edit_file', toolKind: 'edit', status: 'completed' },
    { kind: 'restored', sessionId: CHAT_SESSION },
  ]
  let reads = 0
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.read': () => {
        reads += 1
        return reads === 1
          ? { body: emptyRead({ events: history, cursor: history.length }) }
          : { body: emptyRead({ cursor: history.length }) }
      },
    },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-messages] .wd-msg[data-role="user"]').first().waitFor()
    await assertLocatorText(page.locator('[data-orch-messages] .wd-msg[data-role="user"]').first(), /把 gate 改成用 QA 档案/)
    await assertLocatorText(page.locator('[data-orch-messages] .wd-msg[data-role="agent"]').first(), /好的，我来改。/)
    await assertLocatorText(page.locator('[data-orch-messages] .wd-msg[data-role="tool"]').first(), /✓/)
    await assertLocatorText(page.locator('[data-orch-messages] .wd-msg[data-role="tool"]').first(), /edit_file/)

    const divider = page.locator('[data-orch-divider]')
    assert.equal(await divider.count(), 1)
    await assertLocatorText(divider, '', { trim: true, message: 'the restored/current divider must carry no text' })
    assert.equal(await page.locator('[data-orch-messages] > *').last().getAttribute('data-orch-divider'), '')
  })
})

async function waitForMessageRows(page: Page, role: string, count: number): Promise<void> {
  await page.waitForFunction(
    ({ role, count }) => document.querySelectorAll(`[data-orch-messages] .wd-msg[data-role="${role}"]`).length === count,
    { role, count },
  )
}

caseTest('message ids group bubbles, a tool call ends one, and retracted text leaves the conversation', {
  category: 'unit',
  reason: 'The engine withdraws text it decided not to keep: showing it would attribute to the agent words the engine no longer holds, and grouping purely by role would merge two distinct messages across a tool call. The panel groups by messageId, drops exactly the retracted bubbles and says why.',
}, async () => {
  const streamed: ChatEvent[] = [
    { kind: 'message', role: 'agent', text: '第一段', messageId: 'm1' },
    { kind: 'message', role: 'agent', text: '续写同一条', messageId: 'm1' },
    { kind: 'tool', toolCallId: 'call_1', title: 'edit_file', toolKind: 'edit', status: 'completed' },
    { kind: 'message', role: 'agent', text: '工具之后是新消息', messageId: 'm2' },
  ]
  const retraction: ChatEvent[] = [{ kind: 'retracted', messageIds: ['m1'] }]
  const interleaved: ChatEvent[] = [
    { kind: 'message', role: 'agent', text: '半截', messageId: 'm3' },
    { kind: 'thought', text: '想一下' },
    { kind: 'message', role: 'agent', text: '继续', messageId: 'm3' },
  ]
  const splitRetraction: ChatEvent[] = [{ kind: 'retracted', messageIds: ['m3'] }]
  const cursor = streamed.length + retraction.length + interleaved.length + splitRetraction.length
  let deliveredStage = 0
  let allowedStage = 1
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.read': () => {
        if (deliveredStage < 1 && allowedStage >= 1) {
          deliveredStage = 1
          return { body: emptyRead({ events: streamed, cursor: streamed.length }) }
        }
        if (deliveredStage < 2 && allowedStage >= 2) {
          deliveredStage = 2
          return { body: emptyRead({ events: retraction, cursor: streamed.length + retraction.length }) }
        }
        if (deliveredStage < 3 && allowedStage >= 3) {
          deliveredStage = 3
          return { body: emptyRead({ events: interleaved, cursor: streamed.length + retraction.length + interleaved.length }) }
        }
        if (deliveredStage < 4 && allowedStage >= 4) {
          deliveredStage = 4
          return { body: emptyRead({ events: splitRetraction, cursor }) }
        }
        const currentCursor = deliveredStage === 1 ? streamed.length
          : deliveredStage === 2 ? streamed.length + retraction.length
          : deliveredStage === 3 ? streamed.length + retraction.length + interleaved.length
          : cursor
        return { body: emptyRead({ cursor: currentCursor }) }
      },
    },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await waitForMessageRows(page, 'agent', 2)
    const bubbles = page.locator('[data-orch-messages] .wd-msg[data-role="agent"]')
    await assertLocatorText(bubbles.first(), /第一段[\s\S]*续写同一条/, 'chunks of one message id stay one bubble')
    await assertLocatorText(bubbles.last(), /工具之后是新消息/, 'a tool call ends the message: the next id starts its own bubble')
    assert.equal(await page.locator('[data-orch-messages] .wd-msg[data-role="tool"]').count(), 1)

    allowedStage = 2
    await waitForMessageRows(page, 'agent', 1)
    const kept = String(await page.locator('[data-orch-messages] .wd-msg[data-role="agent"]').first().textContent())
    assert.match(kept, /工具之后是新消息/)
    assert.equal(/第一段/.test(kept), false, 'retracted text must not survive in the conversation')
    const info = await page.locator('[data-orch-messages] .wd-msg[data-role="info"]').allTextContents()
    assert.ok(info.some(text => /撤回/.test(text)), `the panel must say why text disappeared (got: ${JSON.stringify(info)})`)

    allowedStage = 3
    await waitForMessageRows(page, 'agent', 3)
    const split = await page.locator('[data-orch-messages] .wd-msg[data-role="agent"]').allTextContents()
    assert.ok(split.some(text => /半截/.test(text)) && split.some(text => /继续/.test(text)), `both chunks of the interrupted message must render (got: ${JSON.stringify(split)})`)
    allowedStage = 4
    await waitForMessageRows(page, 'agent', 1)
    const afterSplit = await page.locator('[data-orch-messages] .wd-msg[data-role="agent"]').allTextContents()
    assert.deepEqual(afterSplit.map(text => /工具之后是新消息/.test(text)), [true], `only the untouched message survives (got: ${JSON.stringify(afterSplit)})`)
  })
})

caseTest('a retried turn is marked with a divider, its retry progress and the turn number it ended on', {
  category: 'unit',
  reason: 'A retry continues the same logical turn, so its text arrives twice under the same turn id; without the divider and the retry line the panel would show two unrelated answers, and the ordinal must stay display-only because a failed or cancelled turn can reuse it.',
}, async () => {
  const events: ChatEvent[] = [
    { kind: 'turnStarted', turnId: 't1', turnNumber: 2, isRetry: true },
    { kind: 'retry', scope: 'connection', attempt: 1, maxAttempts: 2, delaySeconds: 3, message: '连接中断' },
    { kind: 'turn', stopReason: 'cancelled', turnNumber: 2 },
  ]
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.read': (() => {
        let reads = 0
        return () => {
          reads += 1
          return reads === 1 ? { body: emptyRead({ events, cursor: events.length }) } : { body: emptyRead({ cursor: events.length }) }
        }
      })(),
    },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-messages] .wd-msg[data-role="info"]').first().waitFor()
    assert.equal(await page.locator('[data-orch-divider]').count(), 1, 'a retry continues the same turn and must be marked')
    const info = await page.locator('[data-orch-messages] .wd-msg[data-role="info"]').allTextContents()
    assert.ok(info.some(text => /引擎重试（第 1\/2 次）·连接：连接中断，3s 后继续/.test(text)), `the retry progress must be stated (got: ${JSON.stringify(info)})`)
    assert.ok(info.some(text => /已停止本轮（第 2 回合）/.test(text)), `the ordinal is display-only but must be shown (got: ${JSON.stringify(info)})`)
  })
})

caseTest('thought segments fold into one-line rows grouped by id, expand on click, and re-entry folds them again', {
  category: 'unit',
  reason: 'Long reasoning would otherwise grow a bubble without bound and push the conversation out of the panel, so each segment renders folded by default with its opening preview and the full text stays reachable by clicking the row head; the expanded state must not survive leaving the page because replayed history always renders folded.',
}, async () => {
  const events: ChatEvent[] = [
    { kind: 'thought', text: '先想', messageId: 'th1', channel: 'reasoning' },
    { kind: 'thought', text: '再想', messageId: 'th1', channel: 'reasoning' },
    { kind: 'thought', text: '一句话结论', messageId: 'th2', channel: 'reasoning_summary' },
    { kind: 'thought', text: '裸的旧引擎思考甲' },
    { kind: 'thought', text: '裸的旧引擎思考乙' },
    { kind: 'tool', toolCallId: 'call_1', title: 'edit_file', toolKind: 'edit', status: 'completed' },
  ]
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.read': body => (body.cursor === 0
        ? { body: emptyRead({ events, cursor: events.length }) }
        : { body: emptyRead({ cursor: events.length }) }),
    },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await waitForMessageRows(page, 'thought', 3)
    const rows = page.locator('[data-orch-messages] .wd-msg[data-role="thought"]')
    assert.equal(await page.locator('[data-orch-messages] [data-thought-body]').count(), 0, 'thoughts render folded by default')
    const bubbles = await rows.allTextContents()
    assert.match(bubbles[0]!, /^▸思考先想再想$/, 'chunks of one thought id stay one folded row')
    assert.match(bubbles[1]!, /^▸思考摘要一句话结论$/, 'the summary channel is its own segment and says so')
    assert.match(bubbles[2]!, /^▸思考裸的旧引擎思考甲裸的旧引擎思考乙$/, 'id-less chunks (engines before 0.31.0) keep adjacent grouping')

    await rows.first().locator('.wd-thought-head').click()
    assert.equal(await rows.first().getAttribute('data-open'), 'true', 'clicking the head opens the row')
    await assertLocatorText(rows.first().locator('[data-thought-body]'), '先想再想', 'the expanded body shows the full text')
    assert.equal(await rows.first().locator('.wd-thought-head').getAttribute('aria-expanded'), 'true')
    const cap = await rows.first().locator('[data-thought-body]').evaluate(el => getComputedStyle(el).maxHeight)
    assert.ok(cap !== 'none' && parseFloat(cap) > 0, `the expanded body must be height-capped (got ${cap})`)
    await rows.first().locator('.wd-thought-head').click()
    assert.equal(await rows.first().getAttribute('data-open'), 'false', 'clicking again folds it back')
    assert.equal(await page.locator('[data-orch-messages] [data-thought-body]').count(), 0)
    const staticTail = await rows.first().locator('.wd-thought-tail > span').evaluate(el => `${getComputedStyle(el).display}/${getComputedStyle(el).textOverflow}`)
    assert.equal(staticTail, 'block/ellipsis', 'a settled row previews via single-line ellipsis')
    const caps = await page.evaluate(() => ({
      thought: getComputedStyle(document.querySelector('[data-orch-messages] .wd-msg[data-role="thought"]')!).maxWidth,
      tool: getComputedStyle(document.querySelector('[data-orch-messages] .wd-msg[data-role="tool"]')!).maxWidth,
    }))
    assert.equal(caps.thought, caps.tool, 'thought rows share the width cap with tool rows')
    assert.notEqual(caps.thought, 'none', 'thought rows keep the base width cap instead of going full-width')

    await rows.nth(1).locator('.wd-thought-head').click()
    await page.locator('[data-action="orch-back"]').click()
    await waitForAction(actions, 'session.release')
    await page.waitForFunction(expected => location.hash === expected, '#agent?workflow=open')
    await remountDesigner(page, `#${ROUTE}?key=${KEY}`)
    await waitForMessageRows(page, 'thought', 3)
    assert.equal(await page.locator('[data-orch-messages] .wd-msg[data-role="thought"][data-open="true"]').count(), 0, 'replayed thoughts always render folded')
    assert.equal(await page.locator('[data-orch-messages] [data-thought-body]').count(), 0, 'no expanded body survives a re-entry')
  })
})

caseTest('a streaming thought runs its newest text along the folded row and settles once the answer starts', {
  category: 'unit',
  reason: 'A folded row must keep showing the newest reasoning text while the model works (otherwise the user cannot tell thinking from a stalled panel), and it must settle to its opening preview as soon as the answer follows; the tail belongs to the folded state only — an expanded row already shows the full text in its body, so a head preview there would duplicate the content.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.read': body => {
        if (body.cursor === 0) return { body: emptyRead({ events: [{ kind: 'thought', text: '第一行结论甲\n', messageId: 'th1', channel: 'reasoning' }], cursor: 1, streaming: true }) }
        if (body.cursor === 1) return { body: emptyRead({ events: [{ kind: 'thought', text: '第二行最新内容', messageId: 'th1', channel: 'reasoning' }], cursor: 2, streaming: true }) }
        if (body.cursor === 2) return { body: emptyRead({ events: [{ kind: 'message', role: 'agent', text: '好了', messageId: 'm1' }], cursor: 3, streaming: false }) }
        return { body: emptyRead({ cursor: 3, streaming: false }) }
      },
    },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    const row = page.locator('[data-orch-messages] .wd-msg[data-role="thought"]')
    await row.waitFor()
    await page.waitForFunction(() => {
      const liveRow = document.querySelector('[data-orch-messages] .wd-msg[data-role="thought"]')
      const tail = liveRow?.querySelector<HTMLElement>('.wd-thought-tail > span')
      return liveRow?.getAttribute('data-live') === 'true' && tail?.textContent === '第一行结论甲\n第二行最新内容'
    })
    const tailStyle = await row.locator('.wd-thought-tail').evaluate(el => `${getComputedStyle(el).display}/${getComputedStyle(el).justifyContent}`)
    assert.equal(tailStyle, 'flex/flex-end', 'the streaming tail is right-anchored')
    assert.equal(await row.locator('.wd-thought-tail > span').evaluate(el => getComputedStyle(el).whiteSpace), 'nowrap', 'the streaming tail never wraps')
    await row.locator('.wd-thought-head').click()
    assert.equal(await row.getAttribute('data-open'), 'true', 'a streaming thought can be opened mid-stream')
    await assertLocatorText(row.locator('[data-thought-body]'), '第一行结论甲\n第二行最新内容')
    assert.equal(await row.locator('.wd-thought-tail').count(), 0, 'an expanded live row drops the head tail: the body already carries the content')
    await page.waitForFunction(() => document.querySelector('[data-orch-messages] .wd-msg[data-role="thought"]')?.getAttribute('data-live') === 'false')
    assert.equal(await row.getAttribute('data-open'), 'true', 'an explicitly opened row keeps the user choice after the segment settles')
    assert.equal(await row.locator('.wd-thought-tail').count(), 0, 'a settled expanded row shows no preview in the head')
    await row.locator('.wd-thought-head').click()
    assert.equal(await row.getAttribute('data-open'), 'false', 'clicking again folds it back')
    await assertLocatorText(row.locator('.wd-thought-tail > span'), '第一行结论甲', 'the folded row previews its opening line instead of the newest text')
    assert.equal(await page.locator('[data-orch-messages] .wd-msg[data-role="agent"]').count(), 1, 'the answer itself is untouched by the thought folding')
  })
})

caseTest('an expanded thought keeps its scroll position and keyboard focus across the 700ms rebuild', {
  category: 'unit',
  reason: 'renderMessages rebuilds the whole message list whenever the conversation changes (every poll tick while content streams), so the expanded body and its focused head are new DOM nodes each time; without capturing and restoring per key, the body jumps back to the top and keyboard focus is dropped, which makes the expanded view unreadable.',
}, async () => {
  const long = Array.from({ length: 80 }, (_, index) => `第${index}行`).join('\n')
  const events: ChatEvent[] = [{ kind: 'thought', text: long, messageId: 'th9', channel: 'reasoning' }]
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.read': (() => {
        let reads = 0
        return () => {
          reads += 1
          if (reads === 1) return { body: emptyRead({ events, cursor: events.length }) }
          return { body: emptyRead({ events: [{ kind: 'message', role: 'agent', text: `第 ${reads} 拍补充。`, messageId: `m${reads}` }], cursor: reads }) }
        }
      })(),
    },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    const row = page.locator('[data-orch-messages] .wd-msg[data-role="thought"]')
    await row.waitFor()
    await row.locator('.wd-thought-head').click()
    const body = row.locator('[data-thought-body]')
    await body.waitFor()
    const overflow = await body.evaluate(el => el.scrollHeight - el.clientHeight)
    assert.ok(overflow > 100, `the expanded body must be capped and scrollable (got ${overflow}px of overflow)`)
    await body.evaluate(el => { el.scrollTop = Math.floor(el.scrollHeight / 2) })
    const expected = await body.evaluate(el => el.scrollTop)
    await body.evaluate(el => { el.dataset.probe = 'scroll' })
    await page.waitForFunction(() => !document.querySelector('[data-orch-messages] [data-thought-body][data-probe="scroll"]'))
    assert.equal(await page.locator('[data-orch-messages] [data-thought-body]').evaluate(el => el.scrollTop), expected,
      'the scroll position survives the rebuild')
    await row.locator('.wd-thought-head').focus()
    await row.locator('.wd-thought-head').evaluate(el => { el.dataset.probe = 'focus' })
    await page.waitForFunction(() => !document.querySelector('[data-orch-messages] .wd-thought-head[data-probe="focus"]'))
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.thought ?? null), 'th9-1',
      'keyboard focus returns to the same thought head after the rebuild')
  })
})

caseTest('idle polls keep the message DOM in place, so a scrolled code block keeps its position', {
  category: 'unit',
  reason: 'The panel polls session.read every 700ms and renderMessages used to rebuild the whole list unconditionally: a code block the user had scrolled horizontally snapped back to its start on every tick even when nothing changed. The change gate must skip the rebuild entirely while the rendered inputs are unchanged.',
}, async () => {
  const wide = `脚本：\n\`\`\`python\n${'x'.repeat(400)}\n\`\`\``
  const events: ChatEvent[] = [{ kind: 'message', role: 'agent', text: wide, messageId: 'm1' }]
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.read': body => (body.cursor === 0
        ? { body: emptyRead({ events, cursor: events.length }) }
        : { body: emptyRead({ cursor: events.length }) }),
    },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    const pre = page.locator('[data-orch-messages] .wd-md-pre')
    await pre.waitFor()
    await pre.evaluate(el => { el.scrollLeft = 300 })
    const keep = await pre.evaluateHandle(el => el)
    await waitForAction(actions, 'session.read', 5)
    assert.equal(await keep.evaluate(el => el.isConnected), true, 'an unchanged poll must not rebuild the message DOM')
    assert.equal(await page.locator('[data-orch-messages] .wd-md-pre').evaluate(el => el.scrollLeft), 300,
      'the code block keeps its horizontal scroll across idle polls')
  })
})

caseTest('a poll that changes the conversation rebuilds the list but restores code-block scroll', {
  category: 'unit',
  reason: 'While content streams the signature changes every tick, so the rebuild still happens; the code-block scroll must survive it via capture-and-restore, otherwise the user cannot keep reading a wide block where they left off while the agent keeps talking.',
}, async () => {
  const wide = `脚本：\n\`\`\`python\n${'x'.repeat(400)}\n\`\`\``
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.read': (() => {
        let reads = 0
        return () => {
          reads += 1
          if (reads === 1) return { body: emptyRead({ events: [{ kind: 'message', role: 'agent', text: wide, messageId: 'm1' }], cursor: 1 }) }
          if (reads >= 4) return { body: emptyRead({ events: [{ kind: 'message', role: 'agent', text: `第 ${reads} 拍补充。`, messageId: `m${reads}` }], cursor: reads - 2 }) }
          return { body: emptyRead({ cursor: 1 }) }
        }
      })(),
    },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    const pre = page.locator('[data-orch-messages] .wd-md-pre')
    await pre.waitFor()
    await waitForAction(actions, 'session.read', 3)
    await pre.evaluate(el => { el.scrollLeft = 300 })
    await pre.evaluate(el => { el.dataset.probe = 'md' })
    await page.waitForFunction(() => !document.querySelector('[data-orch-messages] .wd-md-pre[data-probe="md"]'))
    assert.equal(await page.locator('[data-orch-messages] .wd-md-pre').evaluate(el => el.scrollLeft), 300,
      'the rebuilt code block resumes its horizontal scroll position')
    assert.equal(await page.locator('[data-orch-messages] .wd-md-pre').count(), 1,
      'only the first message carries a code block; the restore must not land on anything else')
  })
})

caseTest('retry scope names map to readable labels and unknown scopes fall back to the raw name', {
  category: 'unit',
  reason: 'The scope arrives as an engine-internal lane name (wire/turn/run/compaction/connection); showing it raw reads like a protocol leak to users. Known names must map to readable labels — including turn, because a user-selected engine may predate 0.31.0 — while an unknown future value must show as-is rather than be hidden or guessed.',
}, async () => {
  const events: ChatEvent[] = [
    { kind: 'retry', scope: 'wire', attempt: 1, maxAttempts: 3, message: '请求中断' },
    { kind: 'retry', scope: 'turn', attempt: 1, maxAttempts: 3, message: '请求中断' },
    { kind: 'retry', scope: 'probe', attempt: 1, maxAttempts: 3, message: '未知通道' },
  ]
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.read': (() => {
        let reads = 0
        return () => {
          reads += 1
          return reads === 1 ? { body: emptyRead({ events, cursor: events.length }) } : { body: emptyRead({ cursor: events.length }) }
        }
      })(),
    },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await waitForMessageRows(page, 'info', 3)
    const info = await page.locator('[data-orch-messages] .wd-msg[data-role="info"]').allTextContents()
    assert.ok(info.some(text => /·模型请求线路：请求中断/.test(text)), `wire must map to a readable label (got: ${JSON.stringify(info)})`)
    assert.ok(info.filter(text => /·模型请求线路：请求中断/.test(text)).length === 2, `the pre-0.31.0 name turn must map to the same label (got: ${JSON.stringify(info)})`)
    assert.ok(info.some(text => /·probe：未知通道/.test(text)), `an unknown scope must show the raw name instead of vanishing (got: ${JSON.stringify(info)})`)
  })
})

caseTest('message bodies render markdown and the two roles sit on opposite sides', {
  category: 'unit',
  reason: 'The engine writes markdown (lists, fenced code, links) and the panel used to print it as flat text; the two roles were also painted identically, so a user could not tell their own message from the agent reply.',
}, async () => {
  const history: ChatEvent[] = [
    { kind: 'message', role: 'user', text: '把 `gate` 改成 QA 档案' },
    { kind: 'message', role: 'agent', text: '好的，两点：\n\n- 改 `gate`\n- 跑一遍\n\n```python\nx = 1\n```\n\n见 [文档](https://example.test/doc)' },
    { kind: 'restored', sessionId: CHAT_SESSION },
  ]
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.read': () => ({ body: emptyRead({ events: history, cursor: history.length }) }),
    },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    const userRow = page.locator('[data-orch-messages] .wd-msg[data-role="user"]').first()
    const agentRow = page.locator('[data-orch-messages] .wd-msg[data-role="agent"]').first()
    await userRow.waitFor()

    await assertLocatorText(userRow.locator('[data-msg-role]'), '你')
    await assertLocatorText(agentRow.locator('[data-msg-role]'), 'Agent')

    await assertLocatorText(userRow.locator('[data-msg-body] .wd-md-code').first(), 'gate')
    assert.equal(await agentRow.locator('[data-msg-body] .wd-md-list .wd-md-li').count(), 2)
    await assertLocatorText(agentRow.locator('[data-msg-body] .wd-md-pre code'), 'x = 1')
    assert.equal(await agentRow.locator('[data-msg-body] .wd-md-link').getAttribute('href'), 'https://example.test/doc')

    assert.equal(await userRow.evaluate(node => getComputedStyle(node).justifySelf), 'end')
    assert.equal(await agentRow.evaluate(node => getComputedStyle(node).justifySelf), 'start')
  })
})

caseTest('an empty plan from the engine paints no row while a plan with entries paints one joined row', {
  category: 'unit',
  reason: 'A real-device run showed a bare 「计划：」 row with nothing after the colon: the engine pushes an empty plan when a session starts, so joining its empty entries yields just the prefix. An empty plan has nothing to say and must paint no row, while a plan that does carry entries keeps rendering as exactly one info row with its entries joined.',
}, async () => {
  const events: ChatEvent[] = [
    { kind: 'plan', entries: [] },
    { kind: 'plan', entries: [{ content: '读一遍脚本' }, { content: '改节点超时' }] },
    { kind: 'plan', entries: [] },
  ]
  let reads = 0
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.read': () => {
        reads += 1
        return reads === 1
          ? { body: emptyRead({ events, cursor: events.length }) }
          : { body: emptyRead({ cursor: events.length }) }
      },
    },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-messages] .wd-msg[data-role="info"]', { hasText: '改节点超时' }).waitFor()
    const plans = page.locator('[data-orch-messages] .wd-msg[data-role="info"]')
    assert.equal(await plans.count(), 1, 'the two empty plans must paint no row')
    await assertLocatorText(plans.first(), '计划：读一遍脚本；改节点超时')
  })
})


caseTest('a pending permission renders the approval card with allow/reject and answers with the decision under the script key', {
  category: 'unit',
  reason: 'D19 puts agent-initiated approval in the left rail: the card must show the tool, both protocol options (allow once / reject once) and the fact that the engine sets no answer deadline by default, and answer with session.answer { key, requestKey, decision } so the engine is released instead of hanging until the turn is cancelled.',
}, async () => {
  const permission = {
    requestKey: REQUEST_KEY,
    toolCall: { toolCallId: 'call_9', title: 'edit_file', toolKind: 'edit', rawInput: { path: '/repo/x.py' } },
    options: [{ optionId: 'allow', name: '允许一次' }, { optionId: 'reject', name: '拒绝一次' }],
  }
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: { 'session.read': () => ({ body: emptyRead({ permissions: [permission] }) }) },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    const card = page.locator(`[data-orch-approval="${REQUEST_KEY}"]`)
    await card.waitFor()
    await assertLocatorText(card, /edit_file/)
    await assertLocatorText(card, /允许一次/)
    await assertLocatorText(card, /拒绝一次/)
    await assertLocatorText(card, /不设作答上限/)

    await card.locator('[data-action="orch-allow"]').click()
    await waitForAction(actions, 'session.answer')
    const allow = actions.find(entry => entry.action === 'session.answer')!
    assert.deepEqual({ key: allow.key, requestKey: allow.requestKey, decision: allow.decision }, { key: KEY, requestKey: REQUEST_KEY, decision: 'allow' })

    await card.locator('[data-action="orch-reject"]').click()
    await waitForAction(actions, 'session.answer', 2)
    const reject = actions.filter(entry => entry.action === 'session.answer')[1]!
    assert.deepEqual({ key: reject.key, requestKey: reject.requestKey, decision: reject.decision }, { key: KEY, requestKey: REQUEST_KEY, decision: 'reject' })
  })
})


const INPUT_REQUEST = '22222222-2222-2222-2222-222222222222'
const INPUT_QUESTION = {
  requestKey: INPUT_REQUEST,
  requestId: 'q1',
  callerName: 'Code',
  questions: [
    { question: '用哪个重试库？', header: 'Library', multiSelect: false, options: [{ label: 'tenacity', description: '既有依赖' }, { label: 'backoff' }] },
    { question: '还有什么约束？', multiSelect: false, options: [] },
  ],
}

caseTest('a pending ask_user question renders a card and submits positional answers under the script key', {
  category: 'unit',
  reason: '§8.6 lets the user answer an agent ask_user question from the left rail: the card must show the caller, each question with its options and a free-text field, and submit session.answerInput with the script key and answers positionally aligned to the questions.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: { 'session.read': () => ({ body: emptyRead({ inputs: [INPUT_QUESTION] }) }) },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    const card = page.locator(`[data-orch-input-card="${INPUT_REQUEST}"]`)
    await card.waitFor()
    await assertLocatorText(card, /用哪个重试库？/)
    await assertLocatorText(card, /Code/)

    await card.locator('[data-orch-input-pick][value="tenacity"]').check()
    await card.locator('[data-orch-input-free]').fill('保持传输无关')
    await card.locator('[data-action="orch-input-submit"]').click()

    await waitForAction(actions, 'session.answerInput')
    const answer = actions.find(entry => entry.action === 'session.answerInput')!
    assert.equal(answer.key, KEY)
    assert.equal(answer.requestKey, INPUT_REQUEST)
    assert.deepEqual(answer.answers, [{ values: ['tenacity'] }, { values: ['保持传输无关'] }])
  })
})

caseTest('the give-up action answers an ask_user question as cancelled', {
  category: 'unit',
  reason: 'A user who cannot answer must be able to release the engine explicitly: the card posts session.answerInput with answers:null, which the engine reads as "user did not respond" instead of hanging the turn.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: { 'session.read': () => ({ body: emptyRead({ inputs: [INPUT_QUESTION] }) }) },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    const card = page.locator(`[data-orch-input-card="${INPUT_REQUEST}"]`)
    await card.waitFor()
    await card.locator('[data-action="orch-input-cancel"]').click()
    await waitForAction(actions, 'session.answerInput')
    const answer = actions.find(entry => entry.action === 'session.answerInput')!
    assert.deepEqual({ key: answer.key, requestKey: answer.requestKey, answers: answer.answers }, { key: KEY, requestKey: INPUT_REQUEST, answers: null })
  })
})


caseTest('the unified card rail caps its height, keeps every card fully expanded and pads the clip edge', {
  category: 'unit',
  reason: '§8.1: the rail is a bounded column — only the message list may absorb height. Approval cards used to live inside the message grid: as a scroll container its min-content contribution collapses, so once messages piled up the grid track squeezed the card to a few pixels and its inner scrollbar became unusable (真机复现). Question-card borders were clipped at the scroll edge because the rail had no block padding. Both cards now share one rail that caps and scrolls as a whole, keeps each card at its natural height and pads the clip edge so borders stay visible.',
}, async () => {
  const bigPermission = {
    requestKey: REQUEST_KEY,
    toolCall: {
      toolCallId: 'call_big', title: 'apply_patch', toolKind: 'edit',
      rawInput: { patch: 'x'.repeat(2000) },
    },
    options: [{ optionId: 'allow', name: '允许一次' }, { optionId: 'reject', name: '拒绝一次' }],
  }
  const bigInput = {
    requestKey: INPUT_REQUEST,
    requestId: 'q-big',
    callerName: 'Code',
    questions: Array.from({ length: 5 }, (_question, index) => ({
      header: `Q${index}`,
      question: `第 ${index} 题：请选一个方案（题干较长，用于把卡片撑高）。`.repeat(3),
      multiSelect: false,
      options: Array.from({ length: 8 }, (_option, option) => ({
        label: `option-${index}-${option}`,
        description: '一个较长的选项说明'.repeat(2),
      })),
    })),
  }
  const crowded: ChatEvent[] = Array.from({ length: 40 }, (_value, index): ChatEvent => ({
    kind: 'message', role: index % 2 ? 'agent' : 'user',
    text: `第 ${index} 条消息：内容足够长，用于把消息区撑出滚动。`,
    messageId: `m-${index}`,
  }))
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: { 'session.read': () => ({ body: emptyRead({ events: crowded, permissions: [bigPermission], inputs: [bigInput] }) }) },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await page.locator(`[data-orch-input-card="${INPUT_REQUEST}"]`).waitFor()
    const measured = await page.evaluate(() => {
      const cards = document.querySelector<HTMLElement>('[data-orch-cards]')
      const options = document.querySelector<HTMLElement>('.wd-input-options')
      const approval = document.querySelector<HTMLElement>('[data-orch-approval]')
      const code = document.querySelector<HTMLElement>('[data-orch-approval] code')
      const messages = document.querySelector<HTMLElement>('[data-orch-messages]')
      const session = document.querySelector<HTMLElement>('.wd-session')
      const composer = document.querySelector<HTMLElement>('.wd-composer')
      return {
        caps: {
          rail: Math.min(0.30 * window.innerHeight, 240),
          options: Math.min(0.16 * window.innerHeight, 132),
          code: 140,
        },
        cards: cards && {
          clientHeight: cards.clientHeight, scrollHeight: cards.scrollHeight,
          paddingBlock: Math.min(parseFloat(getComputedStyle(cards).paddingTop), parseFloat(getComputedStyle(cards).paddingBottom)),
        },
        options: options && { clientHeight: options.clientHeight, scrollHeight: options.scrollHeight },
        approval: approval && { clientHeight: approval.clientHeight, scrollHeight: approval.scrollHeight },
        approvalCode: code && { clientHeight: code.clientHeight, scrollHeight: code.scrollHeight },
        messages: messages && { clientHeight: messages.clientHeight, scrollHeight: messages.scrollHeight },
        session: session && { clientHeight: session.clientHeight, scrollHeight: session.scrollHeight },
        composerInside: session !== null && composer !== null
          ? composer.getBoundingClientRect().bottom <= session.getBoundingClientRect().bottom + 1
          : null,
      }
    })
    assert.ok(measured.cards && measured.approval && measured.session && measured.messages, `卡片区与两类卡片都要在：${JSON.stringify(measured)}`)

    assert.ok(measured.cards!.clientHeight <= measured.caps.rail + 1, `卡片区限高：${JSON.stringify({ cards: measured.cards, caps: measured.caps })}`)
    assert.ok(measured.cards!.scrollHeight > measured.cards!.clientHeight, '两卡内容超出上限时卡片区整体可以滚')
    assert.ok(measured.cards!.paddingBlock >= 2, `滚动裁剪线与卡片之间要有上下缓冲（边框不被切）：${JSON.stringify(measured.cards)}`)
    assert.ok(measured.messages!.clientHeight > 0, `消息区不能被压成 0：${JSON.stringify(measured.messages)}`)
    assert.ok(measured.session!.scrollHeight <= measured.session!.clientHeight + 1, `左栏内容不得溢出面板：${JSON.stringify(measured.session)}`)
    assert.equal(measured.composerInside, true, '输入框与发送键仍留在左栏里')

    assert.ok(measured.approval!.scrollHeight <= measured.approval!.clientHeight + 1, `审批卡必须完整展开不被轨道压扁：${JSON.stringify(measured.approval)}`)
    assert.ok(measured.approval!.clientHeight > 60, `审批卡要有可用的高度（标题与按钮可见）：${JSON.stringify(measured.approval)}`)

    assert.ok(measured.options && measured.options.clientHeight <= measured.caps.options + 1, `选项列表限高：${JSON.stringify({ options: measured.options, caps: measured.caps })}`)
    assert.ok(measured.approvalCode && measured.approvalCode.clientHeight <= measured.caps.code + 1, `审批卡的原始输入限高：${JSON.stringify(measured.approvalCode)}`)
    assert.ok(measured.approvalCode!.scrollHeight > measured.approvalCode!.clientHeight, '超长的工具输入要能滚')
  })
})


caseTest('cards voided by a finished turn disappear with a notice while the history keeps growing', {
  category: 'unit',
  reason: 'When a turn ends the chat layer voids its parked requests without any engine revocation, so the next read simply stops returning them: the panel must turn that read-to-read change into vanished cards plus an honest notice, and never lose or replay the messages it already has.',
}, async () => {
  const permission = {
    requestKey: REQUEST_KEY,
    toolCall: { toolCallId: 'c1', title: 'apply_patch', toolKind: 'edit', rawInput: { path: 'a.ts' } },
    options: [{ optionId: 'allow', name: '允许一次' }, { optionId: 'reject', name: '拒绝一次' }],
  }
  const question = { requestKey: INPUT_REQUEST, requestId: 'q-end', questions: [{ question: '继续吗？', multiSelect: false, options: [] }] }
  let phase: 'cards' | 'ended' = 'cards'
  let delivered = false
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.read': () => ({
        body: phase === 'cards'
          ? emptyRead({ permissions: [permission], inputs: [question] })
          : delivered
            ? emptyRead()
            : (delivered = true, emptyRead({ events: [{ kind: 'message', role: 'agent', text: '回合收场后的新消息', messageId: 'm-after' }] })),
      }),
    },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await page.locator(`[data-orch-approval="${REQUEST_KEY}"]`).waitFor()
    await page.locator(`[data-orch-input-card="${INPUT_REQUEST}"]`).waitFor()

    phase = 'ended'
    await page.waitForFunction(
      () => !document.querySelector('[data-orch-approval]') && !document.querySelector('[data-orch-input-card]'),
    )
    const text = await page.locator('[data-orch-messages]').innerText()
    assert.ok(text.includes('未经作答就消失了'), `卡片消失要配一条如实的 notice：${text}`)
    assert.ok(text.includes('回合收场后的新消息'), `历史消息一条不能丢：${text}`)
    assert.ok(!text.includes('回合收场后的新消息\n回合收场后的新消息'), `增量消息不得重复 append：${text}`)
  })
})


caseTest('truncation and unknown-update counts stay out of the session notice', {
  category: 'unit',
  reason: 'Both facts are developer-facing signals the user cannot act on: the dropped events were already consumed by the panel (nothing visibly missing — the buffer only sheds what the UI has already read), and unknown-update counts are protocol-drift diagnostics for engine/adapter mismatch. The chat layer keeps counting and the read contract keeps reporting them for troubleshooting; the session notice must not surface either.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: { 'session.read': () => ({ body: emptyRead({ truncated: true, unknownUpdates: 3 }) }) },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await page.waitForFunction(() => document.querySelector('[data-orch-input]') instanceof HTMLTextAreaElement)
    const notice = await page.locator('[data-orch-session-notice]').evaluate(el => ({ hidden: (el as HTMLElement).hidden, text: el.textContent ?? '' }))
    assert.equal(notice.hidden, true, '没有其它事实时提示条不该出现')
    assert.ok(!notice.text.includes('缓冲已达上限') && !notice.text.includes('看不懂'), `两条开发者向信号不得进入用户界面：${notice.text}`)
  })
})


caseTest('the shared send/stop button posts session.send under the key, becomes stop while streaming and also sends on Ctrl+Enter', {
  category: 'unit',
  reason: '§8.1 makes one button both send and stop: it must post session.send { key, text } when idle, flip to a stop control (aria-label) while a turn is streaming and post session.stop { key }, and Ctrl/⌘+Enter in the textarea must send too — all three are the only ways a user drives the conversation.',
}, async () => {
  let streaming = true
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: { 'session.read': () => ({ body: emptyRead({ streaming }) }) },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await page.waitForFunction(() => document.querySelector('[data-orch-send]')?.getAttribute('aria-label') === '停止本轮')
    await assertLocatorText(page.locator('[data-orch-send]'), '■')
    await page.locator('[data-orch-send]').click()
    await waitForAction(actions, 'session.stop')
    assert.equal(actions.find(entry => entry.action === 'session.stop')!.key, KEY)

    streaming = false
    await waitForSendGate(page)
    await page.locator('[data-orch-input]').fill('把 gate 改成用 QA 档案')
    assert.equal(await page.locator('[data-orch-send]').isEnabled(), true)
    await page.locator('[data-orch-send]').click()
    await waitForAction(actions, 'session.send')

    await waitForSendGate(page)
    await page.locator('[data-orch-input]').fill('再改一次')
    await page.waitForFunction(() => (document.querySelector('[data-orch-input]') as HTMLInputElement)?.value === '再改一次')
    await page.locator('[data-orch-input]').press('Control+Enter')
    await waitForAction(actions, 'session.send', 2)
    assert.deepEqual(
      actions.filter(entry => entry.action === 'session.send').map(entry => ({ key: entry.key, text: entry.text })),
      [{ key: KEY, text: '把 gate 改成用 QA 档案' }, { key: KEY, text: '再改一次' }],
    )
  })
})

caseTest('typing while a send is in flight is not wiped when the response lands', {
  category: 'unit',
  reason: '`session.send` costs a round trip, so clearing the composer only after the response arrives deletes whatever the user typed in the meantime: they see their text vanish and the message that was sent is not the one on screen. In CI this surfaced as a shortcut that silently did nothing.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.send': async () => {
        await new Promise(resolve => setTimeout(resolve, 400))
        return { body: { accepted: true } }
      },
    },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await waitForSendGate(page)
    await page.locator('[data-orch-input]').fill('第一条')
    await page.locator('[data-orch-send]').click()
    await page.locator('[data-orch-input]').fill('第二条')
    await waitForAction(actions, 'session.send')
    assert.equal(actions.find(entry => entry.action === 'session.send')?.text, '第一条', '发出去的仍是点下去那一刻的文本')
    await page.waitForFunction(() => document.querySelector('[data-orch-send]')?.getAttribute('aria-label') === '停止本轮')
    assert.equal(await page.locator('[data-orch-input]').inputValue(), '第二条', '等待期间打的字不能被响应抹掉')
  })
})

caseTest('a send shuts the composer the moment it leaves, not when the answer comes back', {
  category: 'unit',
  reason: '`chatSendable()` is the only outward signal for "you may send now" (the button label and title are both derived from it). `submitChat` switched to "editing" only **after** `session.send` resolved, so the whole round trip still advertised itself as sendable: the button said 发送 with an empty title, and a send pressed inside that window was silently dropped by that same guard — on CI the button send landed while the Ctrl+Enter right behind it vanished (`session.send was not observed 2 time(s)`).',
}, async () => {
  let inFlight = 0
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.send': async () => {
        inFlight += 1
        await new Promise(resolve => setTimeout(resolve, 600))
        inFlight -= 1
        return { body: { accepted: true } }
      },
      'session.read': () => ({ body: emptyRead({ streaming: inFlight > 0 }) }),
    },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await waitForSendGate(page)
    await page.locator('[data-orch-input]').fill('第一条')
    await page.locator('[data-orch-send]').click()
    assert.deepEqual(await sendGate(page), { label: '停止本轮', title: '停止本轮' }, '提交那一刻门禁就该关上')
    await page.locator('[data-orch-input]').fill('插队的第二条')
    await page.locator('[data-orch-input]').press('Control+Enter')
    assert.equal(actions.filter(entry => entry.action === 'session.send').length, 1, '在飞的那一趟不许再发一笔')

    await waitForSendGate(page)
    assert.equal(await page.locator('[data-orch-input]').inputValue(), '插队的第二条', '被门禁挡下不该动用户的文本')
    await page.locator('[data-orch-input]').fill('第二条')
    await page.locator('[data-orch-input]').press('Control+Enter')
    await waitForAction(actions, 'session.send', 2)
    assert.deepEqual(
      actions.filter(entry => entry.action === 'session.send').map(entry => entry.text),
      ['第一条', '第二条'],
    )
  })
})


caseTest('the approval-mode select reflects engine modes and disappears when the engine reports none', {
  category: 'unit',
  reason: '§8.6 forbids inventing a default: the mode select must be visible with the engine\'s current mode and post session.mode { key, modeId } on change, but stay hidden when session.prepare returned no modes. Leaving to another script goes through the back chain (release then #agent?workflow=open), so the second script is entered the way the host would after that jump: a fresh deep-link mount under its own key.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.prepare': body => String(body.key) === KEY
        ? { body: { state: 'ready', session: readySession({ modes: { available: [{ id: 'manual', name: '手动' }, { id: 'auto', name: '自动' }, { id: 'bypass', name: '跳过' }], current: 'auto' } }) } }
        : { body: { state: 'ready', session: readySession() } },
    },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    const mode = page.locator('[data-orch-mode]')
    await mode.waitFor()
    assert.equal(await mode.isVisible(), true)
    assert.equal(await mode.inputValue(), 'auto')

    await mode.selectOption('manual')
    await waitForAction(actions, 'session.mode')
    const change = actions.find(entry => entry.action === 'session.mode')!
    assert.deepEqual({ key: change.key, modeId: change.modeId }, { key: KEY, modeId: 'manual' })
    assert.equal(await mode.inputValue(), 'manual')

    await page.locator('[data-action="orch-back"]').click()
    await waitForAction(actions, 'session.release')
    await page.waitForFunction(expected => location.hash === expected, '#agent?workflow=open')
    await remountDesigner(page, `#${ROUTE}?key=${KEY2}`)
    await waitForState(page, '空闲')
    assert.equal(await page.locator('[data-orch-mode]').isVisible(), false)
  })
})


caseTest('clicking a node opens its editor and applies a python or agent edit with the real knobs only', {
  category: 'unit',
  reason: '§8.4 exposes only the knobs Chrys really has: a python node shows its read-only "做什么" and posts script.edit { key, kind: python, nodeId, timeoutSeconds, retry }, while an agent node posts the agent profile/model/instructions/timeout/retry — no invented preset actions.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-graph] [data-action="graph-node"]').first().waitFor()

    await page.locator('[data-action="graph-node"][data-node="gate"]').click()
    const dialog = page.locator('[data-dialog="node-edit"]')
    await dialog.waitFor()
    await assertLocatorText(dialog.locator('[data-node-edit-body]'), /做什么/)
    await assertLocatorText(dialog.locator('[data-node-edit-body]'), /gate/)
    assert.equal(await dialog.locator('[data-node-edit-body] .ui-field', { hasText: '做什么' }).locator('input, textarea, select').count(), 0, 'python "做什么" is read-only')
    assert.equal(await dialog.locator('[data-node-edit-apply]').isEnabled(), true)
    await dialog.locator('[data-node-edit-apply]').click()
    await waitForAction(actions, 'script.edit')
    await dialog.waitFor({ state: 'hidden' })
    const pythonEdit = actions.find(entry => entry.action === 'script.edit')!
    assert.deepEqual({ key: pythonEdit.key, edit: pythonEdit.edit }, { key: KEY, edit: { kind: 'python', nodeId: 'gate', timeoutSeconds: null, retry: { maxAttempts: 1, backoff: 0 } } })

    await page.locator('[data-action="graph-node"][data-node="review"]').click()
    await dialog.waitFor()
    assert.equal(await dialog.locator('[data-node-edit-apply]').isEnabled(), true)
    await dialog.locator('[data-node-edit-apply]').click()
    await waitForAction(actions, 'script.edit', 2)
    const agentEdit = actions.filter(entry => entry.action === 'script.edit')[1]!
    assert.deepEqual({ key: agentEdit.key, edit: agentEdit.edit }, {
      key: KEY,
      edit: {
        kind: 'agent', nodeId: 'review', profile: 'Reviewer', model: null, instructionsSuffix: null,
        timeoutSeconds: null, retry: { maxAttempts: 3, backoff: 0 },
      },
    })
  })
})


caseTest('a script without marker regions disables the node editor and sends no script.edit', {
  category: 'unit',
  reason: 'D21/§4.4: when the working copy has no marker region (a hand-written script) the plugin must not rewrite it — the node dialog disables 应用, states the reason, and fires no script.edit instead of quietly editing nothing. The dialog must also say the changes can still be saved (§8.5), so "read-only" is never read as "nothing can be changed".',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key), { metaState: 'absent', regions: [] }),
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-graph] [data-action="graph-node"]').first().waitFor()
    await page.locator('[data-action="graph-node"][data-node="gate"]').click()
    const dialog = page.locator('[data-dialog="node-edit"]')
    await dialog.waitFor()
    assert.equal(await dialog.locator('[data-node-edit-apply]').isDisabled(), true)
    const body = String(await dialog.locator('[data-node-edit-body]').textContent())
    assert.match(body, /这份脚本不是插件生成的/)
    assert.match(body, /「保存定义」写回/, '弹窗要说清改动仍可以用保存写回')
    assert.doesNotMatch(body, /整份只读/, '「只读」只能修饰弹窗这面，不能用来概括整份脚本')
    assert.equal(actions.some(entry => entry.action === 'script.edit'), false)
  })
})


caseTest('a conditional edge edits its predicate by function name while a plain edge stays read-only', {
  category: 'unit',
  reason: '§8.4: a conditional edge\'s predicate editor covers only the expressible subset and posts script.edit { kind: predicate, name, form }; a plain edge has no predicate, so its editor must disable 应用 and say there is nothing to edit.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-graph] [data-action="graph-edge"]').first().waitFor({ state: 'attached' })

    await page.locator('[data-action="graph-edge"][data-edge-src="review"][data-edge-dst="gate"]').dispatchEvent('click')
    const dialog = page.locator('[data-dialog="edge-edit"]')
    await dialog.waitFor()
    const body = dialog.locator('[data-edge-edit-body]')
    await assertLocatorText(body, /条件边/)
    await body.locator('.ui-field', { hasText: '判断方式' }).locator('select').selectOption('compare')
    await body.locator('.ui-field', { hasText: '取值对象' }).locator('select').selectOption('data')
    await body.locator('.ui-field', { hasText: '比较值类型' }).locator('select').selectOption('boolean')
    await body.locator('.ui-field', { hasText: '比较值' }).locator('input').fill('true')
    await dialog.locator('[data-edge-edit-apply]').click()
    await waitForAction(actions, 'script.edit')
    await dialog.waitFor({ state: 'hidden' })
    const predicateEdit = actions.find(entry => entry.action === 'script.edit')!
    assert.deepEqual(predicateEdit.edit, {
      kind: 'predicate', name: 'needs_revision',
      form: { kind: 'compare', source: 'data', path: [], operator: '==', literal: { kind: 'boolean', value: true } },
    })

    await page.locator('[data-action="graph-edge"][data-edge-src="start"][data-edge-dst="review"]').dispatchEvent('click')
    await dialog.waitFor()
    assert.equal(await dialog.locator('[data-edge-edit-apply]').isDisabled(), true)
    await assertLocatorText(dialog.locator('[data-edge-edit-body]'), /普通边没有可编辑的项/)
    assert.equal(actions.filter(entry => entry.action === 'script.edit').length, 1)
  })
})


caseTest('the save of a definition created with a path is one key press: no scope dialog, the same key, a 已保存到 notice', {
  category: 'unit',
  reason: 'D79 fixes the save path at creation, so 保存定义 is a single key press: the save-scope dialog is gone from the product and must not appear, the request is exactly script.save { key } — no scope and no projectDirectory ride along, and no confirmOverwrite is fabricated — while the outcome stays visible: 已保存到 with the written path in the notice, the path chip showing the target and the dirty marker cleared.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key), { scriptPath: PROJECT_SAVE_PATH, unsavedChanges: true }),
    overrides: {
      'script.save': () => ({
        body: { saved: true, path: PROJECT_SAVE_PATH, replaced: false, bytes: 2048, view: scriptView(KEY, { scriptPath: PROJECT_SAVE_PATH, unsavedChanges: false }) },
      }),
    },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-dirty]').waitFor({ state: 'visible' })
    await page.locator('[data-orch-path]').filter({ hasText: PROJECT_SAVE_PATH }).waitFor()

    await page.locator('[data-orch-save]').click()
    await waitForAction(actions, 'script.save')
    const save = actions.find(entry => entry.action === 'script.save')!
    assert.deepEqual(save, { action: 'script.save', key: KEY }, '保存只带 key：路径创建时已彻底确定（D79）——没有作用域、没有目录、没有伪造的覆盖确认')
    assert.equal(await page.locator('[data-dialog="save-scope"]').count(), 0, '保存作用域弹窗已随 D79 删除，DOM 里不得再出现')

    await waitForNotice(page, '已保存到')
    const notice = page.locator('[data-orch-save-notice]')
    await notice.waitFor();assert.ok((await notice.getAttribute('title') ?? '').includes(`已保存到 ${PROJECT_SAVE_PATH}`), 'save feedback retains the exact written path near its toolbar')
    assert.doesNotMatch(await page.locator('[data-orch-session-notice]').textContent() ?? '', /已保存到/, 'a toolbar save result is not a session diagnostic')
    assert.equal(
      await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-dialog]')].every(dialog => dialog.hidden)),
      true,
      '一键保存不弹任何确认框',
    )
    assert.equal(await page.locator('[data-orch-dirty]').evaluate(node => (node as HTMLElement).hidden), true, '保存成功后未保存标记清掉')
    assert.equal(await page.evaluate(() => location.hash), `#${ROUTE}?key=${KEY}`, '路由 ?key= 不变（保存不换键）')
  })
})


caseTest('saving keeps the orchestrator on the same key and route, and the next action still addresses that key', {
  category: 'unit',
  reason: 'The registry key is the path digest fixed at creation (D79), so a save rekeys nothing: the ?key= route must stay put (it is the deep-link identity), and the next user-driven action must carry the same key. The old draft-first-save used to migrate the entry and rewrite the route mid-session; that migration is gone with the scope dialog, and an action still addressed to some migrated key would land on a dead registry entry.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key), { unsavedChanges: true }),
    overrides: {
      'script.save': () => ({
        body: { saved: true, path: GLOBAL_SCRIPT_PATH, replaced: false, bytes: 2048, view: scriptView(KEY, { unsavedChanges: false }) },
      }),
    },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    assert.equal(await page.evaluate(() => location.hash), `#${ROUTE}?key=${KEY}`)

    await page.locator('[data-orch-save]').click()
    await waitForAction(actions, 'script.save')
    assert.equal(actions.find(entry => entry.action === 'script.save')!.key, KEY, 'the save request is addressed to the orchestrator key')
    await waitForNotice(page, '已保存到')
    await page.locator('[data-orch-dirty]').waitFor({ state: 'hidden' })
    assert.equal(await page.evaluate(() => location.hash), `#${ROUTE}?key=${KEY}`, 'the route keeps the same ?key= — a save no longer rekeys the orchestrator')

    await waitForSendGate(page)
    await page.locator('[data-orch-input]').fill('保存之后再改一处')
    await page.locator('[data-orch-send]').click()
    await waitForAction(actions, 'session.send')
    assert.equal(actions.find(entry => entry.action === 'session.send')!.key, KEY, 'the next chat message is sent under the same key')
  })
})


caseTest('a legacy draft entry without a save path opens with the path bar saying 无保存路径（旧版草稿条目，只能读）', {
  category: 'unit',
  reason: 'Entries created before D79 can still sit in the registry with no target path, and they can no longer be saved (the path is fixed at creation now, so there is nothing to write back to). Opening one must state that honestly on the path bar instead of showing a blank or a stale path, so the user knows this entry is read-only and new work must go into a newly created workflow.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key), { scriptPath: undefined, unsavedChanges: true }),
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-path]').filter({ hasText: '无保存路径' }).waitFor()
    await assertLocatorText(page.locator('[data-orch-path]'), '无保存路径（旧版草稿条目，只能读）')
  }, { hash: `#${ROUTE}?key=${DRAFT_KEY}` })
})


caseTest('an overwrite confirmation round-trips through the overwrite dialog with confirmOverwrite', {
  category: 'unit',
  reason: '§8.5: when the target script was changed externally the save must not silently overwrite — it returns needsConfirmation, the dialog shows the engine message, and 继续保存 re-sends script.save { key, confirmOverwrite: true }.',
}, async () => {
  const message = '目标脚本在插件上次写回之后被外部改过，继续保存会覆盖这些改动。'
  let saves = 0
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'script.save': () => {
        saves += 1
        return saves === 1
          ? { body: { saved: false, needsConfirmation: { message }, view: scriptView(KEY) } }
          : { body: { saved: true, path: PROJECT_SAVE_PATH, replaced: true, bytes: 2048, view: scriptView(KEY, { scriptScope: 'project', scriptPath: PROJECT_SAVE_PATH }) } }
      },
    },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-save]').click()
    const dialog = page.locator('[data-dialog="overwrite"]')
    await dialog.waitFor()
    await assertLocatorText(dialog.locator('[data-overwrite-message]'), message)
    assert.equal('confirmOverwrite' in actions.find(entry => entry.action === 'script.save')!, false)

    await dialog.locator('[data-overwrite-submit]').click()
    await waitForAction(actions, 'script.save', 2)
    const retry = actions.filter(entry => entry.action === 'script.save')[1]!
    assert.deepEqual({ key: retry.key, confirmOverwrite: retry.confirmOverwrite }, { key: KEY, confirmOverwrite: true })
    await page.locator('[data-dialog="overwrite"]').waitFor({ state: 'hidden' })
    await waitForNotice(page, '已保存到')
    await assertLocatorText(page.locator('[data-orch-save-notice]'), /覆盖了原有脚本/)
  })
})


caseTest('with unsaved changes going back keeps the user on the page and 不保存返回 releases the chat before jumping to the Agent 管理页', {
  category: 'unit',
  reason: '§8.5: unsaved changes must not be dropped silently — the back button consults ScriptView.unsavedChanges and 返回 stays on the orchestrator with the confirm dialog while changes exist. 不保存返回 is the release-then-jump chain: session.release must resolve first (the jump unloads the page and aborts in-flight requests, so a fire-and-forget release would never reach the plugin) and only then may location.hash become #agent?workflow=open, which agent-management consumes to reopen the workflow dialog. No script.save may happen on the way out.',
}, async () => {
  let releaseGate!: () => void
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  const handler = designerMock({
    script: body => scriptView(String(body.key), { unsavedChanges: true }),
    overrides: {
      'session.release': async () => { await gate; return { body: { released: true } } },
    },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-dirty]').waitFor({ state: 'visible' })
    await page.locator('[data-action="orch-back"]').click()
    const dialog = page.locator('[data-dialog="back-confirm"]')
    await dialog.waitFor()
    assert.equal(await page.locator("[data-view='orchestrator']").isVisible(), true)

    await page.locator('[data-back-discard]').click()
    await waitForAction(actions, 'session.release')
    assert.equal(actions.find(entry => entry.action === 'session.release')!.key, KEY, 'leaving collapses the chat process under the same script key')
    assert.equal(actions.some(entry => entry.action === 'script.save'), false)
    assert.equal(await page.evaluate(() => location.hash), `#${ROUTE}?key=${KEY}`, 'the route may only jump after session.release resolves')
    releaseGate()
    await page.waitForFunction(expected => location.hash === expected, '#agent?workflow=open')
  })
})

caseTest('保存并返回 saves the definition first, releases the chat and only then jumps to the Agent 管理页', {
  category: 'unit',
  reason: '§8.5: 保存并返回 must run the save flow first and leave only after it succeeds — the return leg is the same release-then-jump chain as 不保存返回 (session.release under the key, then #agent?workflow=open), so the user never leaves believing an unsaved definition was written out.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key), { unsavedChanges: true }),
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-dirty]').waitFor({ state: 'visible' })
    await page.locator('[data-action="orch-back"]').click()
    await page.locator('[data-dialog="back-confirm"]').waitFor()
    await page.locator('[data-action="back-save-and-back"]').click()
    await waitForAction(actions, 'script.save')
    assert.equal(actions.find(entry => entry.action === 'script.save')!.key, KEY)
    await waitForAction(actions, 'session.release')
    assert.equal(actions.find(entry => entry.action === 'session.release')!.key, KEY)
    const order = actions.map(entry => entry.action)
    assert.ok(order.indexOf('script.save') < order.indexOf('session.release'), 'the save must complete before the chat process is collapsed')
    await page.waitForFunction(expected => location.hash === expected, '#agent?workflow=open')
    assert.equal(actions.filter(entry => entry.action === 'script.save').length, 1)
  })
})

caseTest('the save button and every save entry refuse while the orchestrator session is mid-turn, then save once the turn ends', {
  category: 'unit',
  reason: 'P2-3 option A: save is a read-modify-write of the working copy the agent edits mid-turn, so a save during a turn writes back the stale text it read and silently reverts the agent\'s latest edit while the UI reports 已保存 — the same turn guard delete and overwrite-create already carry. The button must be disabled with the reason as its title, the back-dialog 保存并返回 path must be stopped at the choke point (stay on the page, honest error, no script.save posted), and after the turn ends a normal save must go through.',
}, async () => {
  let midTurn = true
  const handler = designerMock({
    script: body => scriptView(String(body.key), { unsavedChanges: true }),
    overrides: {
      'session.read': () => ({ body: emptyRead({ streaming: midTurn }) }),
    },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-dirty]').waitFor({ state: 'visible' })
    const save = page.locator('[data-orch-save]')
    await save.waitFor()
    await page.waitForFunction(() => (document.querySelector('[data-orch-save]') as HTMLButtonElement).disabled)
    assert.equal(await save.getAttribute('title'), '编排会话正在执行回合：请等回合结束后再保存', '禁用原因挂在 title 上')
    await page.locator('[data-action="orch-back"]').click()
    await page.locator('[data-dialog="back-confirm"]').waitFor()
    await page.locator('[data-action="back-save-and-back"]').click()
    await page.locator('[data-orch-error]').filter({ hasText: '编排会话正在执行回合' }).waitFor()
    assert.equal(actions.filter(entry => entry.action === 'script.save').length, 0, '回合中不得发出 script.save')
    assert.equal(actions.filter(entry => entry.action === 'session.release').length, 0, '保存被挡下：不进入返回链')
    const hashAfterBlockedSave = await page.evaluate(() => location.hash)
    assert.ok(hashAfterBlockedSave.startsWith('#extension/workflow-designer/'), `保存被挡下后留在编排页（got ${hashAfterBlockedSave}）`)
    await assertLocatorTextContains(page.locator('[data-orch-error]'), '编排会话正在执行回合', '错误如实显示')
    midTurn = false
    await page.waitForFunction(() => !(document.querySelector('[data-orch-save]') as HTMLButtonElement).disabled)
    const plainSaveResponse = page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON()?.action === 'script.save')
    await save.click()
    await waitForAction(actions, 'script.save')
    await plainSaveResponse
    assert.equal(actions.find(entry => entry.action === 'script.save')!.key, KEY)
    await waitForNotice(page, '已保存到')
    const hashAfterPlainSave = await page.evaluate(() => location.hash)
    assert.ok(hashAfterPlainSave.startsWith('#extension/workflow-designer/'), `普通保存不被残留意图带走（got ${hashAfterPlainSave}）`)
    assert.equal(actions.filter(entry => entry.action === 'session.release').length, 0, '普通保存后不进入返回链')
  })
})


caseTest('zoom controls move the readout and clamp between 40% and 150% even on a wide graph', {
  category: 'unit',
  reason: '§9.3 pins the zoom to CSS transform with 10% steps in a 40%–150% range: the readout must track −/＋/适应 and never leave the range, otherwise a wide graph could scale into an unusable size.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key), { manifest: wideManifest, title: '宽图', workflowId: 'wide_graph' }),
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-graph] [data-action="graph-node"]').first().waitFor()
    const zoom = page.locator('[data-orch-zoom]')
    await assertLocatorText(zoom, '100%')

    await page.locator('[data-action="orch-zoom-out"]').click()
    await assertLocatorText(zoom, '90%')
    for (let index = 0; index < 8; index++) await page.locator('[data-action="orch-zoom-out"]').click()
    await assertLocatorText(zoom, '40%', 'zoom-out clamps at the 40% floor')
    for (let index = 0; index < 12; index++) await page.locator('[data-action="orch-zoom-in"]').click()
    await assertLocatorText(zoom, '150%', 'zoom-in clamps at the 150% ceiling')

    await page.locator('[data-action="orch-zoom-fit"]').click()
    const fitted = Number(String(await zoom.textContent()).replace('%', ''))
    assert.ok(fitted >= 40 && fitted <= 100, `fit zoom ${fitted}% must stay within the 40%–100% band`)
  })
})

caseTest('the graph canvas scrolls inside itself and never widens the host page', {
  category: 'unit',
  reason: '§9.3/§3.4: the canvas is the only scroll container. The graph content carries an inline width, so every wrapper above it must be shrinkable (min-width:0 plus an explicit minmax(0,1fr) column) — otherwise the grid column is stretched to the graph width, the canvas never gets a viewport narrower than its content, and the overflow escapes as a page-level horizontal scrollbar.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key), { manifest: wideManifest, title: '宽图', workflowId: 'wide_graph' }),
    overrides: { 'script.preview': () => ({ body: previewOf({ manifest: wideManifest }) }) },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-graph] [data-action="graph-node"]').first().waitFor()
    const metrics = await page.evaluate(() => {
      const wrapper = document.querySelector('[data-orch-graph]') as HTMLElement
      const canvas = wrapper.querySelector('.wd-canvas') as HTMLElement
      return {
        wrapperMinWidth: getComputedStyle(wrapper).minWidth,
        wrapperWidth: Math.round(wrapper.getBoundingClientRect().width),
        canvasClient: canvas.clientWidth, canvasScroll: canvas.scrollWidth,
        hostClient: document.documentElement.clientWidth, hostScroll: document.documentElement.scrollWidth,
      }
    })
    assert.equal(metrics.wrapperMinWidth, '0px', '承载画布的那层必须是可收缩子项')
    assert.ok(metrics.canvasScroll > metrics.canvasClient, `画布内容要比画布宽：${JSON.stringify(metrics)}`)
    assert.ok(metrics.hostScroll <= metrics.hostClient, `页面级不许出现横向滚动条：${JSON.stringify(metrics)}`)

    const scrolled = await page.evaluate(() => {
      const canvas = document.querySelector('[data-orch-graph] .wd-canvas') as HTMLElement
      canvas.scrollLeft = 100000
      return { left: canvas.scrollLeft, max: canvas.scrollWidth - canvas.clientWidth }
    })
    assert.ok(scrolled.left > 0 && Math.abs(scrolled.left - scrolled.max) <= 1, `画布内能横向滚到底：${JSON.stringify(scrolled)}`)

    await page.setViewportSize({ width: 900, height: 700 })
    const narrow = await page.waitForFunction(() => window.innerWidth === 900 && ({
      hostClient: document.documentElement.clientWidth, hostScroll: document.documentElement.scrollWidth,
    })).then(handle => handle.jsonValue())
    assert.ok(narrow && narrow.hostScroll <= narrow.hostClient, `窄视口下宿主仍不许横滚：${JSON.stringify(narrow)}`)
  })
})

caseTest('a tall graph scrolls vertically inside the canvas', {
  category: 'unit',
  reason: '§9.3: the canvas carries both scroll axes — a graph taller than the panel must scroll inside it rather than pushing the page taller than the plugin view.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key), { manifest: tallManifest, title: '高图', workflowId: 'tall_graph' }),
    overrides: { 'script.preview': () => ({ body: previewOf({ manifest: tallManifest }) }) },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-graph] [data-action="graph-node"]').first().waitFor()
    const metrics = await page.evaluate(() => {
      const canvas = document.querySelector('[data-orch-graph] .wd-canvas') as HTMLElement
      return {
        clientHeight: canvas.clientHeight, scrollHeight: canvas.scrollHeight,
        overflowY: getComputedStyle(canvas).overflowY,
      }
    })
    assert.equal(metrics.overflowY, 'auto')
    assert.ok(metrics.scrollHeight > metrics.clientHeight, `画布内容要比画布高：${JSON.stringify(metrics)}`)
    const scrolled = await page.evaluate(() => {
      const canvas = document.querySelector('[data-orch-graph] .wd-canvas') as HTMLElement
      canvas.scrollTop = 100000
      return { top: canvas.scrollTop, max: canvas.scrollHeight - canvas.clientHeight }
    })
    assert.ok(scrolled.top > 0, `画布内能纵向滚动：${JSON.stringify(scrolled)}`)
  })
})


caseTest('the orchestrator grid pins the authored two-column track listing with the session panel left of the graph', {
  category: 'unit',
  reason: '§8 fixes the layout as 左会话右图: the .wd-orchestrator grid must declare grid-template-columns:minmax(360px,500px) minmax(0,1fr) (the session panel is 360–500px wide, the graph takes the rest) and the session panel must be the first grid child with the graph panel second. Chromium resolves the computed grid-template-columns to used track sizes, so the lock is asserted on both levels: the authored rule read from the plugin stylesheet, and the resolved tracks on a wide viewport — where the first track must clamp to its 500px maximum while the second absorbs the remainder.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-graph] [data-action="graph-node"]').first().waitFor()
    const layout = await page.evaluate(() => {
      const grid = document.querySelector('.wd-orchestrator') as HTMLElement
      const session = document.querySelector('.wd-session') as HTMLElement
      const graph = document.querySelector('.wd-graph-panel') as HTMLElement
      const authored = [...document.styleSheets]
        .flatMap(sheet => [...sheet.cssRules])
        .filter(rule => String((rule as CSSStyleRule).selectorText ?? '').includes('.wd-orchestrator'))
        .map(rule => (rule as CSSStyleRule).style?.gridTemplateColumns)
        .filter(Boolean)
      return {
        specified: authored,
        computed: getComputedStyle(grid).gridTemplateColumns,
        children: [...grid.children].map(child => child.className),
        sessionRect: session.getBoundingClientRect().toJSON(),
        graphRect: graph.getBoundingClientRect().toJSON(),
      }
    })
    assert.ok(
      layout.specified.includes('minmax(360px, 500px) minmax(0px, 1fr)'),
      `the authored rule must pin the track listing minmax(360px,500px) minmax(0,1fr) (got ${JSON.stringify(layout.specified)})`,
    )
    const tracks = layout.computed.split(' ')
    assert.equal(tracks.length, 2, `the resolved grid must keep exactly two columns (got ${layout.computed})`)
    assert.equal(tracks[0], '500px', `the session track clamps to its 500px maximum on a wide viewport (got ${layout.computed})`)
    assert.deepEqual(layout.children, ['wd-session', 'wd-graph-panel'], 'the session panel must be the first grid child and the graph panel the second')
    assert.ok(
      layout.sessionRect.left < layout.graphRect.left && layout.sessionRect.right <= layout.graphRect.left + 1,
      `the session panel sits left of the graph panel (session ${JSON.stringify(layout.sessionRect)}, graph ${JSON.stringify(layout.graphRect)})`,
    )
    assert.ok(Math.abs(layout.sessionRect.width - 500) <= 1, `the session panel is 500px wide (got ${layout.sessionRect.width})`)
  })
})

caseTest('an engine graph with no static model to compare is not reported as a reconcile pass', {
  category: 'unit',
  reason: 'D16 revised: reconcile has three states. A script the reader does not model has nothing to compare against, so an empty diff must not read as 对账通过 — the status bar has to say the graph comes straight from the engine.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key), { state: 'unparsed', manifest: null, regions: [], predicates: {}, diagnostics: [{ code: 'syntax', message: '读不懂第 4 行', line: 4 }] }),
    overrides: {
      'script.preview': () => ({ body: previewOf({ reconcile: [], reconcileState: 'no-static-model' }) }),
    },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-graph] [data-action="graph-node"]').first().waitFor()
    const status = String(await page.locator('[data-orch-status]').textContent())
    assert.match(status, /图来自引擎/, '没有静态模型可比时必须说清，不能默默当成"一致"')
    assert.doesNotMatch(status, /处不一致/, '空对账不是"有差异"，更不是"通过"')
    assert.match(status, /节点 4 · 边 3/, '图的大小来自引擎给的图')
  })
})

caseTest('a material problem reported by session prep is shown instead of being swallowed', {
  category: 'unit',
  reason: 'D38: the guidance result carries what went wrong with the materials (no SDK snapshot, an example that could not be copied). Dropping it on the floor would leave the agent — and the user — believing the materials are complete.',
}, async () => {
  const problem = '引导材料有需要你知道的问题：读不到示例 demo-workflow（/x/y.py）：ENOENT'
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.prepare': () => ({ body: { state: 'ready', session: readySession({ notice: problem }) } }),
      'session.read': () => ({ body: emptyRead({ preparation: { state: 'ready', session: readySession({ notice: problem }) } }) }),
    },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    const notice = page.locator('[data-orch-session-notice]')
    await notice.waitFor()
    assert.equal(await notice.isVisible(), true, '材料的问题要看得见')
    await assertLocatorText(notice, /引导材料有需要你知道的问题/)
    await assertLocatorText(notice, /读不到示例 demo-workflow/)
  })
})


caseTest('dragging a node moves it with its edges and a plain click still opens the node panel', {
  category: 'unit',
  reason: '§9.2: positions are free but the node/edge relationships are not — so a drag must move the node and keep every edge attached to it, a click without movement must still open the node panel, and the drag itself must not fire that panel.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key), { manifest: loopedManifest, title: '循环样例', workflowId: 'loop_sample' }),
    overrides: { 'script.preview': () => ({ body: previewOf({ manifest: loopedManifest }) }) },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    const node = page.locator('[data-orch-graph] .wd-node[data-node-id="mid"]')
    await node.waitFor()
    const edge = page.locator('[data-orch-graph] .wd-edges path[data-edge="mid->refine"]')
    const before = await node.evaluate(element => ({ left: element.style.left, top: element.style.top }))
    const edgeBefore = await edge.getAttribute('d')

    const box = (await node.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 160, box.y + box.height / 2 + 80, { steps: 6 })
    await page.mouse.up()

    const after = await node.evaluate(element => ({ left: element.style.left, top: element.style.top }))
    assert.ok(Number.parseFloat(after.left) - Number.parseFloat(before.left) > 140, `节点必须跟着指针走：${JSON.stringify({ before, after })}`)
    assert.ok(Number.parseFloat(after.top) - Number.parseFloat(before.top) > 60, `纵向也要跟着走：${JSON.stringify({ before, after })}`)
    const edgeAfter = await edge.getAttribute('d')
    assert.notEqual(edgeAfter, edgeBefore, '连线必须跟着节点重新画')
    assert.equal(await page.locator('[data-dialog="node-edit"]').isVisible(), false, '拖动那一下不该弹出节点面板')

    await node.click()
    await page.locator('[data-dialog="node-edit"]').waitFor()
    await assertLocatorText(page.locator('[data-node-edit-body]'), /mid/)
    await page.locator('[data-dialog="node-edit"] [data-action="dialog-close"]').click()
  })
})

caseTest('dragging the loop container moves its whole body and body nodes stay inside it', {
  category: 'unit',
  reason: '§9.1/§9.2: the container owns its body, so dragging it must translate every member with it; a member dragged on its own is clamped to the container content area so the container never needs to grow.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key), { manifest: loopedManifest, title: '循环样例', workflowId: 'loop_sample' }),
    overrides: { 'script.preview': () => ({ body: previewOf({ manifest: loopedManifest }) }) },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    const container = page.locator('[data-orch-graph] [data-loop="refine"]')
    const member = page.locator('[data-orch-graph] .wd-node[data-node-id="open_round"]')
    await container.waitFor()
    const box = (await container.boundingBox())!
    const memberBefore = await member.evaluate(element => ({ left: element.style.left, top: element.style.top }))

    await page.mouse.move(box.x + 20, box.y + 8)
    await page.mouse.down()
    await page.mouse.move(box.x + 20 + 120, box.y + 8 + 60, { steps: 6 })
    await page.mouse.up()

    const memberAfter = await member.evaluate(element => ({ left: element.style.left, top: element.style.top }))
    assert.ok(Number.parseFloat(memberAfter.left) - Number.parseFloat(memberBefore.left) > 100, `容器拖动要带上体节点：${JSON.stringify({ memberBefore, memberAfter })}`)
    assert.ok(Number.parseFloat(memberAfter.top) - Number.parseFloat(memberBefore.top) > 40, `体节点纵向也要跟着走：${JSON.stringify({ memberBefore, memberAfter })}`)

    const memberBox = (await member.boundingBox())!
    await page.mouse.move(memberBox.x + memberBox.width / 2, memberBox.y + memberBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(memberBox.x + memberBox.width / 2 - 2000, memberBox.y + memberBox.height / 2 - 2000, { steps: 8 })
    await page.mouse.up()
    const clamped = await page.evaluate(() => {
      const containerBox = document.querySelector('[data-orch-graph] [data-loop="refine"]') as HTMLElement
      const memberBox = document.querySelector('[data-orch-graph] .wd-node[data-node-id="open_round"]') as HTMLElement
      return {
        containerLeft: Number.parseFloat(containerBox.style.left), containerTop: Number.parseFloat(containerBox.style.top),
        memberLeft: Number.parseFloat(memberBox.style.left), memberTop: Number.parseFloat(memberBox.style.top),
        memberRight: Number.parseFloat(memberBox.style.left) + Number.parseFloat(getComputedStyle(memberBox).width),
        containerRight: Number.parseFloat(containerBox.style.left) + Number.parseFloat(getComputedStyle(containerBox).width),
      }
    })
    assert.ok(clamped.memberLeft >= clamped.containerLeft, `体节点不许拖出容器左边界：${JSON.stringify(clamped)}`)
    assert.ok(clamped.memberTop >= clamped.containerTop, `体节点不许拖出容器上边界：${JSON.stringify(clamped)}`)
    assert.ok(clamped.memberRight <= clamped.containerRight, `体节点不许拖出容器右边界：${JSON.stringify(clamped)}`)
  })
})

caseTest('dragging a node far outside the graph grows the scroll range so it stays reachable', {
  category: 'unit',
  reason: '§9.3: the scroll range has to cover the graph that is actually drawn, otherwise a node dragged past the automatic content box can never be scrolled to again — it is lost off-canvas with no way back. The range therefore grows with the content (body members stay clamped inside their container, which is the one place a drag must not escape).',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    const node = page.locator('[data-orch-graph] .wd-node[data-node-id="review"]')
    await node.waitFor()
    const box = (await node.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 4000, box.y + box.height / 2 + 4000, { steps: 8 })
    await page.mouse.up()
    const result = await page.evaluate(() => {
      const node = document.querySelector('[data-orch-graph] .wd-node[data-node-id="review"]') as HTMLElement
      const graph = document.querySelector('[data-orch-graph] .wd-graph') as HTMLElement
      const scale = document.querySelector('[data-orch-graph] .wd-scale') as HTMLElement
      return {
        left: Number.parseFloat(node.style.left), top: Number.parseFloat(node.style.top),
        width: Number.parseFloat(graph.style.width), height: Number.parseFloat(graph.style.height),
        scrollWidth: Number.parseFloat(scale.style.width), scrollHeight: Number.parseFloat(scale.style.height),
        nodeWidth: Number.parseFloat(getComputedStyle(node).width), nodeHeight: Number.parseFloat(getComputedStyle(node).height),
      }
    })
    assert.ok(result.left > result.width - result.nodeWidth - 1, `节点可以拖到自动布局的内容框之外：${JSON.stringify(result)}`)
    assert.ok(result.top > 0, '纵向也要真的跟着走（单行图的内容框只有一行高）')
    assert.ok(result.scrollWidth >= result.left + result.nodeWidth && result.scrollHeight >= result.top + result.nodeHeight, `滚动范围必须覆盖被拖走的节点：${JSON.stringify(result)}`)
    const reachable = await page.evaluate(() => {
      const canvas = document.querySelector('[data-orch-graph] .wd-canvas') as HTMLElement
      canvas.scrollLeft = 100000
      canvas.scrollTop = 100000
      return { right: canvas.scrollLeft + canvas.clientWidth, bottom: canvas.scrollTop + canvas.clientHeight }
    })
    assert.ok(reachable.right >= result.left + result.nodeWidth && reachable.bottom >= result.top + result.nodeHeight, `节点必须仍然滚得到：${JSON.stringify({ result, reachable })}`)
  })
})

caseTest('reset layout drops the manual positions and restores the automatic one', {
  category: 'unit',
  reason: 'A manual layout has to be reversible: 重置布局 must put every node back where the layout put it, so a user cannot get stuck with an unusable arrangement.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key), { manifest: loopedManifest, title: '循环样例', workflowId: 'loop_sample' }),
    overrides: { 'script.preview': () => ({ body: previewOf({ manifest: loopedManifest }) }) },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    const node = page.locator('[data-orch-graph] .wd-node[data-node-id="mid"]')
    await node.waitFor()
    const before = await node.evaluate(element => element.style.left)
    const box = (await node.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 150, box.y + box.height / 2, { steps: 5 })
    await page.mouse.up()
    assert.notEqual(await node.evaluate(element => element.style.left), before)

    await page.locator('[data-action="orch-reset-layout"]').click()
    assert.equal(await node.evaluate(element => element.style.left), before, '重置布局必须回到自动布局那一版')
  })
})


caseTest('an unparsable script disables 保存定义 and sends no script.save', {
  category: 'unit',
  reason: '§8.5: 保存定义 needs a parseable working copy (validation and the annotation refresh both need the model); the server rejects it otherwise via requireParsedScript. The button must be disabled, explain why in its title, and fire no script.save.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key), { state: 'unparsed', manifest: null, regions: [], predicates: {}, diagnostics: [{ code: 'unparseable', message: '无法解析第 3 行', line: 3 }] }),
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await page.waitForFunction(() => (document.querySelector('[data-orch-save]')?.getAttribute('title') ?? '').includes('无法解析'))
    const save = page.locator('[data-orch-save]')
    assert.equal(await save.isDisabled(), true)
    assert.match(String(await save.getAttribute('title')), /无法解析/, '无法解析的脚本：保存禁用并说明原因')
    await save.dispatchEvent('click')
    assert.equal(actions.some(entry => entry.action === 'script.save'), false)
    await page.waitForFunction(() => (document.querySelector('[data-orch-status]')?.textContent ?? '').includes('弹窗不可调整'))
    assert.doesNotMatch(String(await page.locator('[data-orch-status]').textContent()), /「保存定义」写回/, '保存被禁时不许提保存')
  })
})

caseTest('a script without marker regions keeps 保存定义 enabled and sends script.save', {
  category: 'unit',
  reason: '§8.5/D21: 保存定义 is not "rewriting the user\'s script" — it writes the working copy out, so a hand-written script without marker regions must stay savable (that is how session edits land on disk). The status bar must say the dialogs are what is unavailable and must never call the whole script read-only.',
}, async () => {
  const handler = designerMock({
    script: body => scriptView(String(body.key), { metaState: 'absent', regions: [] }),
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await page.waitForFunction(() => (document.querySelector('[data-orch-status]')?.textContent ?? '').includes('弹窗不可调整'))
    const status = String(await page.locator('[data-orch-status]').textContent())
    assert.match(status, /弹窗不可调整/)
    assert.match(status, /「保存定义」写回/, '状态条要说清改动可以用保存写回')
    assert.doesNotMatch(status, /整份只读/, '「只读」只能修饰弹窗这面，不能用来概括整份脚本')

    const save = page.locator('[data-orch-save]')
    assert.equal(await save.isDisabled(), false, '没有标记区不再挡保存')
    assert.equal(String(await save.getAttribute('title') ?? ''), '', '保存没有阻塞原因')
    await save.dispatchEvent('click')
    await waitForAction(actions, 'script.save')
  })
})


caseTest('cancelling the overwrite dialog drops the 保存并返回 intent so a later plain save stays on the page', {
  category: 'unit',
  reason: '§8.5 says a cancelled confirmation stops on the orchestrator. The residual backAfterSave bug made the next plain save return the user to the entry view; every path leaving the 保存并返回 intent (enter, cancel, failure) must reset it. With the scope dialog gone (D79), the overwrite confirmation is the only dialog on the save path — cancelling it is now the cancel path that has to drop the intent.',
}, async () => {
  const message = '目标脚本在插件上次写回之后被外部改过，继续保存会覆盖这些改动。'
  let saves = 0
  const handler = designerMock({
    script: body => scriptView(String(body.key), { unsavedChanges: true }),
    overrides: {
      'script.save': () => {
        saves += 1
        return saves === 1
          ? { body: { saved: false, needsConfirmation: { message }, view: scriptView(KEY) } }
          : { body: { saved: true, path: GLOBAL_SCRIPT_PATH, replaced: true, bytes: 2048, view: scriptView(KEY, { unsavedChanges: false }) } }
      },
    },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-dirty]').waitFor({ state: 'visible' })

    await page.locator('[data-action="orch-back"]').click()
    await page.locator('[data-dialog="back-confirm"]').waitFor()
    await page.locator('[data-action="back-save-and-back"]').click()
    const overwrite = page.locator('[data-dialog="overwrite"]')
    await overwrite.waitFor()
    await overwrite.locator('[data-action="dialog-close"]').click()
    await overwrite.waitFor({ state: 'hidden' })
    assert.equal(await page.locator("[data-view='orchestrator']").isVisible(), true, '取消覆盖确认后停在编排页')

    await page.locator('[data-orch-save]').click()
    await waitForAction(actions, 'script.save', 2)
    await waitForNotice(page, '已保存到')
    assert.equal(await page.locator("[data-view='orchestrator']").isVisible(), true, '普通保存成功后仍停在编排页')
    assert.equal(await page.evaluate(() => location.hash), `#${ROUTE}?key=${KEY}`, '路由不动（保存并返回的意图在取消时已清掉）')
  })
})


caseTest('保存并返回 through an overwrite confirmation keeps the return intent and the retry posts confirmOverwrite', {
  category: 'unit',
  reason: 'The overwrite retry (继续保存) posts script.save { key, confirmOverwrite: true } with no scope to carry any more (D79 fixed the path at creation). The return leg must survive the confirmation: only the cancel path drops the backAfterSave intent, so after the retried save succeeds the page still releases the chat and jumps to #agent?workflow=open instead of stranding the user on a saved orchestrator.',
}, async () => {
  const message = '目标脚本在插件上次写回之后被外部改过，继续保存会覆盖这些改动。'
  let saves = 0
  const handler = designerMock({
    script: body => scriptView(String(body.key), { unsavedChanges: true }),
    overrides: {
      'script.save': () => {
        saves += 1
        return saves === 1
          ? { body: { saved: false, needsConfirmation: { message }, view: scriptView(KEY) } }
          : { body: { saved: true, path: GLOBAL_SCRIPT_PATH, replaced: true, bytes: 2048, view: scriptView(KEY, { unsavedChanges: false }) } }
      },
    },
  })
  await withDesigner(handler, async (page, actions) => {
    await waitForOrchestrator(page)
    await page.locator('[data-action="orch-back"]').click()
    await page.locator('[data-dialog="back-confirm"]').waitFor()
    await page.locator('[data-action="back-save-and-back"]').click()
    const overwrite = page.locator('[data-dialog="overwrite"]')
    await overwrite.waitFor()
    await assertLocatorText(overwrite.locator('[data-overwrite-message]'), message)

    await overwrite.locator('[data-overwrite-submit]').click()
    await waitForAction(actions, 'script.save', 2)
    const retry = actions.filter(entry => entry.action === 'script.save')[1]!
    assert.deepEqual({ key: retry.key, confirmOverwrite: retry.confirmOverwrite }, { key: KEY, confirmOverwrite: true }, '重试只补 confirmOverwrite（作用域已随 D79 消失）')
    await waitForAction(actions, 'session.release')
    assert.equal(actions.find(entry => entry.action === 'session.release')!.key, KEY)
    await page.waitForFunction(expected => location.hash === expected, '#agent?workflow=open')
  })
})


caseTest('the 700ms message rebuild only auto-scrolls when the reader was already at the bottom', {
  category: 'unit',
  reason: 'The message area is rebuilt every poll; scrolling the reader back to the bottom every time would make earlier turns impossible to read. Auto-scroll must only happen when the reader was pinned to the bottom.',
}, async () => {
  const history: ChatEvent[] = Array.from({ length: 40 }, (_, index) => ({ kind: 'message', role: index % 2 === 0 ? 'user' : 'agent', text: `历史消息 ${index}` }))
  let reads = 0
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.read': () => {
        reads += 1
        return reads === 1
          ? { body: emptyRead({ events: history, cursor: history.length }) }
          : { body: emptyRead({ cursor: history.length }) }
      },
    },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await page.waitForFunction(() => document.querySelectorAll('[data-orch-messages] .wd-msg').length >= 40)
    const overflow = await page.evaluate(() => {
      const host = document.querySelector('[data-orch-messages]') as HTMLElement
      return host.scrollHeight - host.clientHeight
    })
    assert.ok(overflow > 50, '夹具要有足够多的消息让会话区可滚动')
    await page.evaluate(() => { (document.querySelector('[data-orch-messages]') as HTMLElement).scrollTop = 0 })
    await page.locator('[data-action="orch-zoom-in"]').click()
    const scrollTop = await page.evaluate(() => (document.querySelector('[data-orch-messages]') as HTMLElement).scrollTop)
    assert.ok(scrollTop < 20, `上滚阅读时重渲染不应打回底部（scrollTop=${scrollTop}）`)
  })
})


caseTest('the orchestrator measures --wd-fill from the host scroll container so the host never scrolls and the session messages scroll inside', {
  category: 'unit',
  reason: 'The host puts the plugin page inside its own overflow:auto content region, so the plugin has no definite height to fill. fillViewport must measure the nearest scroll container (clientHeight - vertical padding - the view offset within the content box, floored at 240px) instead of falling back to window.innerHeight: with a 420px host whose content area holds a 60px prefix above the view, --wd-fill is 420-16-16-60=328 (a viewport fallback would give ~712). With the fill exact, the orchestrator fits the host (no host scroll) while the message list keeps its own inner scroll, and a window resize must re-run the measurement.',
}, async () => {
  const crowded: ChatEvent[] = Array.from({ length: 40 }, (_value, index): ChatEvent => ({
    kind: 'message', role: index % 2 ? 'agent' : 'user',
    text: `第 ${index} 条消息：内容足够长，用于把会话区撑出滚动。`,
    messageId: `m-${index}`,
  }))
  const hostHtml = '<div id="host" style="height:420px;box-sizing:border-box;overflow:auto;padding:16px 24px"><div id="prefix" style="height:60px"></div><main id="root"></main></div>'
  const handler = designerMock({
    script: body => scriptView(String(body.key)),
    overrides: { 'session.read': () => ({ body: emptyRead({ events: crowded, cursor: crowded.length }) }) },
  })
  await withDesigner(handler, async page => {
    await waitForOrchestrator(page)
    await page.waitForFunction(() => document.querySelectorAll('[data-orch-messages] .wd-msg').length >= 40)
    const measure = () => page.evaluate(() => {
      const designer = document.querySelector('[data-workflow-designer]') as HTMLElement
      const view = document.querySelector("[data-view='orchestrator']") as HTMLElement
      const host = document.querySelector('#host') as HTMLElement
      const messages = document.querySelector('[data-orch-messages]') as HTMLElement
      return {
        fill: designer.style.getPropertyValue('--wd-fill'),
        viewHeight: view.getBoundingClientRect().height,
        hostClientHeight: host.clientHeight,
        hostScrollHeight: host.scrollHeight,
        messagesClientHeight: messages.clientHeight,
        messagesScrollHeight: messages.scrollHeight,
      }
    })

    const first = await measure()
    assert.equal(first.fill, '328px', `--wd-fill must be measured from the scroll container, not the window (host clientHeight=${first.hostClientHeight})`)
    const fillPixels = Number.parseFloat(first.fill)
    assert.ok(Math.abs(first.viewHeight - fillPixels) <= 1,
      `orchestrator height ${first.viewHeight} must match --wd-fill ${first.fill}`)
    assert.ok(first.hostScrollHeight <= first.hostClientHeight + 1,
      `host must not scroll: scrollHeight ${first.hostScrollHeight} <= clientHeight ${first.hostClientHeight} + 1`)
    assert.ok(first.messagesScrollHeight > first.messagesClientHeight,
      `the session messages must scroll inside: scrollHeight ${first.messagesScrollHeight} > clientHeight ${first.messagesClientHeight}`)

    await page.evaluate(() => {
      (document.querySelector('[data-workflow-designer]') as HTMLElement).style.setProperty('--wd-fill', '123px')
    })
    await page.setViewportSize({ width: 1280, height: 560 })
    await page.waitForFunction(() => (document.querySelector('[data-workflow-designer]') as HTMLElement).style.getPropertyValue('--wd-fill') === '328px')
    const resized = await measure()
    assert.equal(resized.fill, '328px', 'a window resize must re-measure the scroll container, not track the window')
    assert.ok(resized.hostScrollHeight <= resized.hostClientHeight + 1, 'the host still must not scroll after the resize')
  }, { hostHtml })
})

const TOKENED_HOST = `<style>${uiCss}</style><main id="root"></main>`
caseTest('both view forms share one vertical-rhythm rule and the orchestrator measures it between the toolbar row and the grid', {
  category: 'unit',
  reason: 'Real-device sizing showed the toolbar-to-content gap differed per view when each view carried its own layout rule (the orchestrator used --ui-space-3, 16px, judged too large, while a view without a rule stacked as plain blocks with no gap). The fix gives every data-view one flex column rhythm. The two views now never mount together (entry region vs orchestrator page), so the sharing is pinned on the authored declaration — one rule covering both [data-view=\'entry\'] and [data-view=\'orchestrator\'] with one non-zero gap token — while the runtime measurement on the orchestrator (the form that mounts here) must equal that gap.',
}, async () => {
  const handler = designerMock({ script: body => scriptView(String(body.key)) })
  await withDesigner(handler, async page => {
    const shared = await page.evaluate(() => {
      const gaps = [...document.styleSheets]
        .flatMap(sheet => [...sheet.cssRules])
        .filter(rule => {
          const selector = String((rule as CSSStyleRule).selectorText ?? '').replaceAll("'", '"')
          return selector.includes('[data-view="entry"]') && selector.includes('[data-view="orchestrator"]')
        })
        .map(rule => (rule as CSSStyleRule).style?.gap)
      return gaps
    })
    assert.ok(shared.length > 0 && shared.every(gap => gap === shared[0] && gap !== ''), `one rule must carry the shared rhythm for both views (got ${JSON.stringify(shared)})`)

    await waitForOrchestrator(page)
    const measured = await page.evaluate(() => {
      const view = document.querySelector("[data-view='orchestrator']") as HTMLElement
      const bar = view.querySelector('[data-orch-bar]') as HTMLElement
      const grid = view.querySelector('.wd-orchestrator') as HTMLElement
      return { gap: Number.parseFloat(getComputedStyle(view).rowGap), between: grid.getBoundingClientRect().top - bar.getBoundingClientRect().bottom }
    })
    assert.ok(measured.gap > 0 && Math.abs(measured.between - measured.gap) <= 1,
      `the orchestrator toolbar row must sit ${measured.gap}px above the grid, measured ${measured.between}px`)
  }, { hostHtml: TOKENED_HOST })
})

caseTest('the unsaved marker is shown only while the working copy differs from the saved script', {
  category: 'unit',
  reason: 'A real-device run showed the marker permanently even after saving. The dirty flag itself was right; an equal-specificity display rule of the plugin overrode the [hidden] rule, so the marker stayed painted. Asserting computed visibility (not the attribute) pins the fix, and saving must clear the marker through the refreshed ScriptView returned by the save.',
}, async () => {
  let dirty = true
  await withDesigner(designerMock({
    script: () => scriptView(KEY, { unsavedChanges: dirty }),
    overrides: {
      'script.save': () => {
        dirty = false
        return { body: { saved: true, path: GLOBAL_SCRIPT_PATH, replaced: false, bytes: 2048, view: scriptView(KEY, { unsavedChanges: false }) } }
      },
    },
  }), async page => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-dirty]').waitFor({ state: 'visible' })
    await page.locator('[data-orch-save]').click()
    await waitForNotice(page, '已保存到')
    await page.locator('[data-orch-dirty]').waitFor({ state: 'hidden' })
  })
})


const engineOnlyManifest: EngineManifest = {
  ...manifest,
  nodes: [
    ...manifest.nodes,
    { id: 'audit', kind: 'python', parent_loop: null, timeout: null, retry: { max_attempts: 1, backoff: 0 }, agent: null, callable: { name: 'audit', arity: 1, async: false }, loop: null },
  ],
  edges: [...manifest.edges, { id: 'report->audit', src: 'report', dst: 'audit', conditional: false, predicate: null, switch: null }],
}

caseTest('the canvas paints the graph the engine returned and labels its source', {
  category: 'unit',
  reason: 'D31 makes the engine preview the first source: when the preview carries a manifest the canvas must draw exactly that graph (not our static projection) and name the origin, so a script our parser reads only partially is still shown as the engine sees it.',
}, async () => {
  await withDesigner(designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'script.preview': () => ({
        body: previewOf({
          manifest: engineOnlyManifest,
          interpreter: { path: '/opt/engines/python3', source: 'pyapp' },
          sdkDigest: 'abcdef0123456789',
          cached: true,
        }),
      }),
    },
  }), async page => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-graph] [data-action="graph-node"][data-node="audit"]').waitFor()
    const origin = page.locator('[data-orch-topology]')
    await origin.waitFor()
    await assertLocatorText(origin, '引擎拓扑', { trim: true })
    assert.equal(await origin.getAttribute('data-tone'), 'ok')
    const title = String(await origin.getAttribute('title'))
    assert.match(title, /\/opt\/engines\/python3/)
    assert.match(title, /pyapp/)
    assert.match(title, /abcdef01/)
    assert.match(title, /命中缓存/)
  })
})

caseTest('a preview that could not reach the engine degrades visibly: static graph plus the reason', {
  category: 'unit',
  reason: 'Falling back to the static projection is allowed (D31) only when it is disclosed: the canvas must keep drawing the script projection while both the header tag and the status bar say the engine topology was unavailable and why.',
}, async () => {
  await withDesigner(designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'script.preview': () => ({
        body: previewOf({ origin: 'static', failure: { code: 'no-sdk', message: '没有找到引擎物化好的工作流 SDK：~/.chrys/workflows/sdk' } }),
      }),
    },
  }), async page => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-graph] [data-action="graph-node"][data-node="start"]').waitFor()
    const origin = page.locator('[data-orch-topology]')
    await origin.waitFor()
    await assertLocatorText(origin, '按脚本解析显示', { trim: true })
    assert.equal(await origin.getAttribute('data-tone'), 'warn')
    await assertLocatorText(page.locator('[data-orch-status]'), /未能读取引擎拓扑：没有找到引擎物化好的工作流 SDK/)
  })
})

caseTest('a reconciled diff between the engine graph and our own parse is reported, not hidden', {
  category: 'unit',
  reason: 'D16 promised runtime reconciliation: when the engine manifest and our projection disagree the canvas must say how many places differ, which is also the signal that this script sits outside the editable subset.',
}, async () => {
  await withDesigner(designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'script.preview': () => ({ body: previewOf({ reconcile: ['节点 audit 缺失（引擎有、插件没有）'] }) }),
    },
  }), async page => {
    await waitForOrchestrator(page)
    await page.waitForFunction(() => (document.querySelector('[data-orch-status]')?.textContent ?? '').includes('不一致'))
    await assertLocatorText(page.locator('[data-orch-status]'), /超出可编辑范围/)
    await assertLocatorText(page.locator('[data-orch-status]'), /节点 audit 缺失/)
  })
})

caseTest('an agent file edit makes the page re-read the script and re-take the engine topology', {
  category: 'unit',
  reason: 'The whole point of the preview is that the canvas follows the agent: a completed file-write tool call must trigger a script refresh plus a new preview without waiting for the user to leave and re-enter the orchestrator.',
}, async () => {
  let reads = 0
  let previews = 0
  await withDesigner(designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'session.read': () => {
        reads += 1
        if (reads === 1) {
          return {
            body: emptyRead({
              cursor: 1, streaming: true,
              events: [{ kind: 'tool', toolCallId: 't1', title: 'write_file', status: 'completed', toolKind: 'edit' }],
            }),
          }
        }
        return { body: emptyRead({ cursor: 1 }) }
      },
      'script.preview': () => {
        previews += 1
        return { body: previews === 1 ? previewOf() : previewOf({ digest: 'preview-digest-2', manifest: engineOnlyManifest }) }
      },
    },
  }), async (page, actions) => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-graph] [data-action="graph-node"][data-node="audit"]').waitFor()
    await waitForAction(actions, 'script.refresh')
    assert.ok(actions.filter(entry => entry.action === 'script.preview').length >= 2, 'the edit must trigger a second preview')
  })
})

caseTest('the page checks the engine actually loaded the plugin rules and says so when it did not', {
  category: 'unit',
  reason: 'The engine silently skips a missing memory file, so a session whose AGENTS.md was not read would leave the agent unaware of the plugin rules: the runtime update carries the files it loaded and the page must warn when AGENTS.md is not among them (and stay quiet when it is).',
}, async () => {
  const readOnce = (memoryFiles: string[]) => {
    let calls = 0
    return () => {
      calls += 1
      if (calls === 1) return { body: emptyRead({ cursor: 1, events: [{ kind: 'runtime', memoryFiles }] }) }
      return { body: emptyRead({ cursor: 1 }) }
    }
  }
  await withDesigner(designerMock({
    script: body => scriptView(String(body.key)),
    overrides: { 'session.read': readOnce([`/data/scripts/${KEY}/AGENTS.md`]) },
  }), async (page, actions) => {
    await waitForOrchestrator(page)
    await waitForAction(actions, 'session.read', 2)
    assert.equal(await page.locator('[data-orch-messages] [data-role="notice"]').count(), 0)
  })
  await withDesigner(designerMock({
    script: body => scriptView(String(body.key)),
    overrides: { 'session.read': readOnce([]) },
  }), async page => {
    await waitForOrchestrator(page)
    const notice = page.locator('[data-orch-messages] [data-role="notice"]')
    await notice.first().waitFor()
    await assertLocatorText(notice.first(), /AGENTS\.md/)
  })
})

caseTest('editing a node in the dialog re-takes the engine topology', {
  category: 'unit',
  reason: 'Every field the dialog edits (profile, model, timeout, retry, iterations, predicates) lives in the engine manifest, so a canvas labelled 引擎拓扑 must be refreshed after a successful script.edit — otherwise it keeps drawing the pre-edit graph while still claiming it is the engine\u2019s.',
}, async () => {
  let previews = 0
  await withDesigner(designerMock({
    script: body => scriptView(String(body.key)),
    overrides: {
      'script.preview': () => {
        previews += 1
        const edited: EngineManifest = {
          ...manifest,
          nodes: manifest.nodes.map(node => node.id === 'gate' ? { ...node, timeout: 120, retry: { max_attempts: 4, backoff: 0.5 } } : node),
        }
        return { body: previewOf(previews === 1 ? {} : { digest: 'preview-digest-2', manifest: edited }) }
      },
      'script.edit': () => ({ body: scriptView(KEY) }),
    },
  }), async (page, actions) => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-graph] [data-action="graph-node"]').first().waitFor()
    await page.locator('[data-action="graph-node"][data-node="gate"]').click()
    const dialog = page.locator('[data-dialog="node-edit"]')
    await dialog.waitFor()
    await dialog.locator('[data-node-edit-apply]').click()
    await waitForAction(actions, 'script.edit')
    await waitForAction(actions, 'script.preview', 2)
    await page.waitForFunction(() => (document.querySelector('[data-orch-graph]')?.getAttribute('data-signature') ?? '').includes('preview-digest-2'))
  })
})

caseTest('a node that only the engine graph carries is reported as read-only instead of as a race', {
  category: 'unit',
  reason: 'D29/D31 let the canvas draw the engine graph for a script our own parser cannot read; clicking such a node must say the plugin has no safe place to rewrite it (read-only) rather than claiming the script was just changed and asking the user to reopen the page.',
}, async () => {
  await withDesigner(designerMock({
    script: body => scriptView(String(body.key), {
      state: 'unparsed', manifest: null, regions: [],
      diagnostics: [{ code: 'outside-subset', message: '顶层只允许 import / def / 常量赋值 / 装配调用', line: 3 }],
    }),
    overrides: { 'script.preview': () => ({ body: previewOf({ manifest: engineOnlyManifest }) }) },
  }), async (page, actions) => {
    await waitForOrchestrator(page)
    await page.locator('[data-orch-graph] [data-action="graph-node"][data-node="audit"]').waitFor()
    await page.locator('[data-action="graph-node"][data-node="audit"]').click()
    const dialog = page.locator('[data-dialog="node-edit"]')
    await dialog.waitFor()
    await assertLocatorText(dialog.locator('[data-node-edit-body]'), /超出插件的可解析范围/)
    assert.equal(await dialog.locator('[data-node-edit-apply]').isDisabled(), true)
    assert.equal(actions.some(entry => entry.action === 'script.edit'), false)
  })
})


caseTest('node editor clears corrected local validation while a rejected write stays visible without an automatic retry', {
  category:'unit',reason:'The real node collector distinguishes an obsolete retry-count validation from a server rejection; typing valid input clears only the former and never submits an edit by itself.',
},async()=>{
  await withDesigner(designerMock({script:scriptView(KEY),overrides:{'script.edit':()=>({status:409,body:{error:'本次配置写入被拒绝'}})}}),async(page,actions)=>{
    await waitForOrchestrator(page);await page.locator('[data-action="graph-node"][data-node="gate"]').click()
    const dialog=page.locator('[data-dialog="node-edit"]'),attempts=dialog.locator('.ui-field',{hasText:'重试次数'}).locator('input')
    await attempts.fill('0');await dialog.locator('[data-node-edit-apply]').click()
    await dialog.locator('[data-node-edit-error]').waitFor();await assertLocatorText(dialog.locator('[data-node-edit-error]'), /重试次数/)
    assert.equal(actions.filter(action=>action.action==='script.edit').length,0)
    await attempts.fill('2');assert.equal(await dialog.locator('[data-node-edit-error]').isVisible(),false)
    await dialog.locator('[data-node-edit-apply]').click();await waitForAction(actions,'script.edit')
    await dialog.locator('[data-node-edit-error]').filter({hasText:'本次配置写入被拒绝'}).waitFor()
    await attempts.fill('3');assert.equal(await dialog.locator('[data-node-edit-error]').isVisible(),true)
    await assertLocatorText(dialog.locator('[data-node-edit-error]'), '本次配置写入被拒绝')
    assert.equal(actions.filter(action=>action.action==='script.edit').length,1)
  })
})

caseTest('long save targets keep toolbar actions aligned and save feedback stays beside its owner', {
  category:'unit',reason:'The real tokened wide viewport truncates long target paths to a single line with full path in tooltip, keeps 保存定义 beside zoom when the dirty marker changes, avoids misleading overwrite wording on normal saves, and moves graph edit guidance into an info tooltip.',
},async t=>{
  const path=String.raw`C:\icode-e2e-daemon\work\lease-20261129T010849468Z-b3c748d4-uc-wf-01-workflow-designer\协作验收 Golden Repo\.chrys\workflows\e2e_wf_20261129t010849468z_b3c748d4.py`
  let dirty=true
  const view=()=>scriptView(KEY,{title:'E2E工作流 20261129T010849468Z-b3c748d4',workflowId:'e2e_wf_20261129t010849468z_b3c748d4',scriptPath:path,unsavedChanges:dirty})
  await withDesigner(designerMock({script:view,overrides:{'script.save':()=>{dirty=false;return{body:{saved:true,path,replaced:true,bytes:2048,view:view()}}}}}),async(page,actions)=>{
    await page.setViewportSize({width:1600,height:1000});await page.locator('#root').evaluate(element=>{element.style.cssText='width:1332px;margin-left:244px'})
    await waitForOrchestrator(page);await page.locator('[data-orch-dirty]').waitFor({state:'visible'})
    const measure=()=>page.locator('[data-orch-bar]').evaluate(element=>({saveTop:element.querySelector('[data-orch-save]')!.getBoundingClientRect().top,saveBottom:element.querySelector('[data-orch-save]')!.getBoundingClientRect().bottom,zoomTop:element.querySelector('[aria-label="缩放"]')!.getBoundingClientRect().top,barBottom:element.getBoundingClientRect().bottom,overflow:element.scrollWidth>element.clientWidth}))
    const before=await measure();t.diagnostic(JSON.stringify({phase:'dirty-long-save-target',...before}));assert.ok(Math.abs(before.saveTop-before.zoomTop)<=1,JSON.stringify(before));assert.equal(before.overflow,false)
    const displayedPath=await page.locator('[data-orch-path]').textContent() ?? ''
    assert.ok(displayedPath.includes('…')&&displayedPath.length<path.length,'long absolute path should be middle-ellipsized in toolbar')
    assert.ok((await page.locator('[data-orch-path]').getAttribute('title') ?? '').includes(path),'full path remains available in tooltip')
    assert.equal(await page.locator('[data-orch-graph-help]').count(),1,'graph editing hint is tucked into an info tooltip trigger')
    assert.equal(await page.getByText('点节点或连线配置；改动写进工作副本', { exact: true }).count(),0)
    assert.equal(await page.getByText('可在弹窗里调整配置', { exact: true }).count(),0)
    await page.locator('[data-orch-save]').click();await waitForAction(actions,'script.save');await waitForNotice(page,'已保存到')
    const notice=page.locator('[data-orch-save-notice]');await notice.waitFor();assert.doesNotMatch(await notice.textContent() ?? '',/覆盖了原有脚本/,'normal save must not warn about overwriting an existing script');assert.ok((await notice.getAttribute('title') ?? '').includes(path))
    const after=await measure(),feedback=await notice.boundingBox();assert.ok(feedback&&feedback.y>=after.saveBottom&&feedback.y-after.saveBottom<=24)
    assert.ok(Math.abs(before.saveTop-after.saveTop)<=1,'the save action stays on its toolbar row when 未保存 disappears')
    assert.doesNotMatch(await page.locator('[data-orch-session-notice]').textContent() ?? '',/已保存到/)
    assert.deepEqual(actions.find(action=>action.action==='script.save'),{action:'script.save',key:KEY})
  },{hostHtml:`<style>${uiCss}</style><main id="root"></main>`})
})


caseTest('a saved response without its target path reports the incomplete receipt instead of inventing a successful location', {
  category:'unit',reason:'A malformed save response must remain an explicit local failure; the UI may not substitute the old target or publish a success status without the actual result path.',
},async()=>{
  await withDesigner(designerMock({script:scriptView(KEY),overrides:{'script.save':()=>({body:{saved:true,replaced:false,bytes:2048,view:scriptView(KEY)}})}}),async(page,actions)=>{
    await waitForOrchestrator(page);await page.locator('[data-orch-save]').click();await waitForAction(actions,'script.save')
    await page.locator('[data-orch-error]').filter({hasText:'保存回执缺少目标路径'}).waitFor()
    assert.equal(await page.locator('[data-orch-save-notice]').isVisible(),false)
    assert.doesNotMatch(await page.locator('[data-orch-session-notice]').textContent() ?? '',/已保存到/)
    assert.equal(actions.filter(action=>action.action==='script.save').length,1)
  })
})

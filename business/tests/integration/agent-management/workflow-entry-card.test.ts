// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { build } from 'esbuild'
import type { Page } from 'playwright'
import { launchTestBrowser, assertLocatorInnerText, assertLocatorText } from '../../../../engineering/testing/browser.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { uiCss } from '../../../../framework/client/gateway/src/server.js'

type Catalogue = 'region' | 'page' | 'absent'
type RegionRegistry = {
  mounts: Array<{ element: HTMLElement; target: string; context: { contributionId?: string } | undefined; unmounted: boolean }>
  unmounts: Array<{ target: string }>
}

let appSource: Promise<string> | undefined
const compileApp = () => appSource ??= build({ stdin: { contents: "import {mount} from './business/foundation/agent-management/src/client/ui/index.ts';import {browserObservation} from './observability/telemetry/src/adapters/browser/telemetry.ts';mount(document.querySelector('main'),{observation:browserObservation,contributionId:'test',device:'local',preview:false,signal:new AbortController().signal,setDirty(dirty){document.body.dataset.dirty=String(dirty)},reportError(error){throw error},regions:{mount(element,request){const registry=globalThis.__workflowRegions;const record={element:element,target:request.target,context:request.context,unmounted:false};registry.mounts.push(record);const stub=document.createElement('p');stub.dataset.regionStub='';stub.textContent='workflow region stub';element.append(stub);return()=>{record.unmounted=true;registry.unmounts.push({target:record.target});stub.remove()}}}})", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"fixture"' } }).then(result => result.outputFiles[0].text)

async function fixture(catalogue: Catalogue, hash = '#agent', chrysProbe: 'ready' | 'unprobed' | 'inventory-error' = 'ready') {
  const adapters = [
    { id: 'chrys', name: 'iCode', uiBundleId: 'agent-adapter-icode', workflowEntry: true },
    { id: 'codex', name: 'Codex', uiBundleId: 'agent-adapter-codex' },
  ]
  const probe = { failed: chrysProbe === 'unprobed' }
  const extension = (id: string, name: string) => {
    const chrys = id === 'chrys'
    const readProbe = chrys ? `const {failed}=await ctx.call({action:'probe.state'});` : ''
    const state = chrys ? `(failed?'探测失败':'Ready')` : `'Ready'`
    const unavailable = !chrys ? '' : chrysProbe === 'inventory-error'
      ? `,...(category==='plugin'?{unavailableReason:'当前 iCode 接口尚未提供 Plugin 管理能力'}:{unavailableReason:'配置读取失败：Skill working directory does not exist'})`
      : `,...(failed?{unavailableReason:'请先接入实例并确认原生配置目录'}:{})`
    const port = !chrys ? '' : chrysProbe === 'inventory-error' ? `,configurationPort:{}` : `,...(failed?{}:{configurationPort:{}})`
    return `export const version='fixture';export const agentUiApi=1;
export function createAgentUi(ctx){return {async loadInstances(){${readProbe}return [{id:'primary',name:${JSON.stringify(name)},kind:'native',state:${state},version:'1.0',path:'/fixture/${id}',identity:'fixture-device · fixture-user',facts:[]${port},categories:['agent','model','skill','mcp','hook','plugin'].map(category=>({category,label:category==='mcp'?'MCP':category[0].toUpperCase()+category.slice(1),description:'Native '+category,count:1${unavailable}})),startup:{cwd:'/fixture/work',terminals:[{id:'terminal',name:'Terminal'}],selectedTerminal:'terminal',launchLabel:'Start',hint:'Open the fixture terminal',async chooseDirectory(){return{cancelled:true}},async selectTerminal(){},async launch(){return{message:'Native launch requested'}}},mountConfiguration(container){return{activate(){},selectCategory(){},hasDrafts:()=>false,isBusy:()=>false,getTargetLabel:()=>'/fixture/${id}',dispose(){container.replaceChildren()}}},mountMaintenance(container){container.textContent='maintenance';return()=>{}}}]},mountAdoption(container){container.textContent='adoption';return()=>{}},dispose(){}}}`
  }
  const source = await compileApp()
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/app.js') { res.setHeader('content-type', 'text/javascript'); res.end(source); return }
    if (req.url?.startsWith('/extensions/')) {
      const id = req.url.slice('/extensions/'.length).replace(/\.js.*$/, '')
      const adapter = adapters.find(item => item.id === id)!
      res.setHeader('content-type', 'text/javascript'); res.end(extension(adapter.id, adapter.name)); return
    }
    if (req.url === '/api/bundles/contributions') {
      const bundles: Array<{ id: string; version: string; module: string; contributions?: Array<Record<string, unknown>> }> = adapters.map(adapter => ({ id: adapter.uiBundleId, version: 'fixture', module: `/extensions/${adapter.id}.js` }))
      if (catalogue !== 'absent') bundles.push({
        id: 'workflow-designer', version: 'fixture', module: '/extensions/workflow-designer.js',
        contributions: catalogue === 'region'
          ? [{ id: 'workflow-entry', slot: 'region', target: 'agent.workflow' }]
          : [{ id: 'workflow-designer-page', slot: 'page', title: '工作流编排', navigation: 'hidden' }],
      })
      res.end(JSON.stringify({ bundles })); return
    }
    if (req.url?.startsWith('/api/otlp/')) { res.end('{}'); return }
    if (req.method !== 'POST') { res.setHeader('content-type', 'text/html'); res.end(`<style>${uiCss}</style><main class="framework-root"></main><script type="module" src="/app.js"></script>`); return }
    let raw = ''; for await (const chunk of req) raw += chunk
    const command = JSON.parse(raw) as Record<string, unknown>
    if (command.action === 'adapter.list') res.end(JSON.stringify({ result: { adapters } }))
    else if (command.action === 'working-directory.list') res.end(JSON.stringify({ result: { directories: {}, recentDirectories: {} } }))
    else if (command.action === 'work.default.get') res.end(JSON.stringify({ result: { contractVersion: 1, owner: null, effectiveOwner: null } }))
    else if (command.action === 'work.default.set') res.end(JSON.stringify({ result: { contractVersion: 1, owner: command.owner ?? null, effectiveOwner: command.owner ?? null } }))
    else if (command.action === 'adapter.call' && (command.command as { action?: string })?.action === 'probe.state') res.end(JSON.stringify({ result: { failed: probe.failed } }))
    else { res.statusCode = 400; res.end(JSON.stringify({ error: `unexpected action ${String(command.action)}` })) }
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const browser = await launchTestBrowser()
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  await page.addInitScript(() => {
    const host = globalThis as unknown as { __name?: (value: unknown) => unknown; __workflowRegions?: RegionRegistry }
    host.__name = value => value
    host.__workflowRegions = { mounts: [], unmounts: [] }
  })
  page.setDefaultTimeout(10_000)
  await page.goto(`${origin}/${hash}`)
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-refresh]')!.disabled && !document.querySelector('[data-status]')!.textContent)
  return { page, origin, probe, close: async () => { await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())) } }
}

const waitForWorkflowWindow = (page: Page, mounts = 1) => page.waitForFunction(expected => {
  const dialog = document.querySelector<HTMLDialogElement>('[data-workflow-dialog]')!
  const registry = (globalThis as unknown as { __workflowRegions?: RegionRegistry }).__workflowRegions
  return dialog.open && dialog.matches(':modal') && !!registry && registry.mounts.length === expected && !!document.querySelector('[data-workflow-body] [data-region-stub]')
}, mounts)

const waitForWorkflowClosed = (page: Page) => page.waitForFunction(() => {
  const dialog = document.querySelector<HTMLDialogElement>('[data-workflow-dialog]')!
  const registry = (globalThis as unknown as { __workflowRegions?: RegionRegistry }).__workflowRegions
  return !dialog.open && !dialog.matches(':modal')
    && !!registry && registry.unmounts.length === 1 && registry.unmounts[0]?.target === 'agent.workflow'
    && !document.querySelector('[data-workflow-body] [data-region-stub]')
    && document.activeElement?.matches('[data-config-entry="workflow"]') === true
})

const regionRecord = (page: Page) => page.evaluate(() => {
  const registry = (globalThis as unknown as { __workflowRegions?: RegionRegistry }).__workflowRegions
  const record = registry?.mounts[0]
  return record ? { target: record.target, inWorkflowBody: record.element === document.querySelector('[data-workflow-body]'), contextContribution: record.context?.contributionId } : undefined
})

caseTest('the chrys configuration bar appends the seventh workflow entry card when the catalogue reports the agent.workflow region', {
  category: 'unit',
  reason: 'The windowed workflow entry is derived from the real plugin catalogue, not hardcoded: only a workflow-designer bundle whose contributions declare a region slot for agent.workflow may add a seventh card to the chrys configuration bar, with the same card anatomy as the six category cards, while the workflow dialog shell sits closed and empty until it is opened — and closed must also mean invisible: the shell computes to display:none instead of painting an empty box, because an unguarded display rule would override the UA dialog:not([open]) hiding.',
  timeout: 60_000,
}, async () => {
  const f = await fixture('region')
  try {
    await assertLocatorInnerText(f.page.locator('[data-title]'), 'iCode 1.0', 'the chrys instance is selected by default')
    const card = f.page.locator('[data-config-entry="workflow"]')
    await card.waitFor()
    assert.equal(await card.getAttribute('aria-label'), '编排工作流')
    await assertLocatorInnerText(card.locator('strong'), 'Workflow')
    await assertLocatorInnerText(card.locator('small'), '编排与管理工作流脚本')
    await assertLocatorInnerText(card.locator('span').last(), '进入 →')
    assert.equal(await card.isEnabled(), true)
    assert.deepEqual(await f.page.locator('[data-config-entry]').evaluateAll(items => items.map(item => item.getAttribute('data-config-entry'))), ['agent', 'model', 'skill', 'mcp', 'hook', 'plugin', 'workflow'])
    assert.equal(await f.page.locator('[data-workflow-dialog]').getAttribute('aria-label'), 'iCode 工作流')
    await assertLocatorText(f.page.locator('[data-workflow-dialog] h2'), 'iCode 工作流')
    assert.equal(await f.page.locator('[data-workflow-close]').getAttribute('aria-label'), '关闭 iCode 工作流')
    assert.deepEqual(await f.page.evaluate(() => {
      const dialog = document.querySelector<HTMLDialogElement>('[data-workflow-dialog]')!
      return { open: dialog.open, modal: dialog.matches(':modal'), display: getComputedStyle(dialog).display, emptyBody: dialog.querySelector('[data-workflow-body]')!.childElementCount === 0, mounts: (globalThis as unknown as { __workflowRegions?: RegionRegistry }).__workflowRegions?.mounts.length }
    }), { open: false, modal: false, display: 'none', emptyBody: true, mounts: 0 })
    assert.equal(await f.page.locator('[data-workflow-dialog]').isHidden(), true, 'the closed workflow dialog is not painted: its display rule must stay behind the [open] guard so the UA dialog hiding wins')
    const sizing = await f.page.evaluate(() => {
      const rule = [...document.styleSheets]
        .flatMap(sheet => [...sheet.cssRules])
        .find(candidate => String((candidate as CSSStyleRule).selectorText ?? '') === '#agent-management [data-workflow-dialog]') as CSSStyleRule | undefined
      return { height: rule?.style.height ?? '', maxHeight: rule?.style.maxHeight ?? '' }
    })
    assert.ok(sizing.height.includes('min(840px') && sizing.height.includes('100dvh'), `fixed height like the configuration dialog (got ${JSON.stringify(sizing)})`)
    assert.equal(sizing.maxHeight, '', `no adaptive max-height that would shrink the window (got ${JSON.stringify(sizing)})`)
  } finally { await f.close() }
})

caseTest('clicking the workflow entry card opens the modal workflow window with the region mounted into its body', {
  category: 'unit',
  reason: 'The card opens a windowed entry instead of navigating: the host region channel must be asked to mount the workflow-designer entry region with target agent.workflow into the dialog body, the dialog must become a native modal via showModal that actually paints (computed visibility, not just the open attribute), and the generic configuration dialog must stay closed, because the entry selector lives inside the window body rather than in the page.',
  timeout: 60_000,
}, async () => {
  const f = await fixture('region')
  try {
    await f.page.locator('[data-config-entry="workflow"]').click()
    await waitForWorkflowWindow(f.page)
    assert.equal(await f.page.locator('[data-workflow-dialog]').isVisible(), true, 'the opened workflow dialog paints as the windowed entry')
    assert.deepEqual(await regionRecord(f.page), { target: 'agent.workflow', inWorkflowBody: true, contextContribution: 'test' })
    await assertLocatorInnerText(f.page.locator('[data-workflow-body] [data-region-stub]'), 'workflow region stub', 'the region marker node renders inside the dialog body')
    assert.equal(await f.page.evaluate(() => document.querySelector<HTMLDialogElement>('[data-config-dialog]')!.open), false, 'the workflow window never opens the generic configuration dialog')
  } finally { await f.close() }
})

caseTest('closing the workflow window with the × button unmounts the region and restores focus to the entry card', {
  category: 'unit',
  reason: 'Closing the window must tear the region down through the host channel instead of leaving the designer mounted in the background: the × button unmounts it and removes its marker from the dialog body, closes the native dialog and stops painting it (computed visibility — without [open] the display rule stops matching and the UA dialog hiding wins again), returns focus to the card that opened it, and reopening afterwards mounts a fresh region again.',
  timeout: 60_000,
}, async () => {
  const f = await fixture('region')
  try {
    const card = f.page.locator('[data-config-entry="workflow"]')
    await card.waitFor()
    await card.click()
    await waitForWorkflowWindow(f.page)
    await f.page.locator('[data-workflow-close]').click()
    await waitForWorkflowClosed(f.page)
    assert.deepEqual(await f.page.evaluate(() => (globalThis as unknown as { __workflowRegions?: RegionRegistry }).__workflowRegions?.unmounts), [{ target: 'agent.workflow' }])
    assert.equal(await f.page.locator('[data-workflow-dialog]').isHidden(), true, 'the closed-again workflow dialog stops painting')
    await card.click()
    await waitForWorkflowWindow(f.page, 2)
    assert.deepEqual(await f.page.evaluate(() => {
      const registry = (globalThis as unknown as { __workflowRegions?: RegionRegistry }).__workflowRegions
      return { unmounts: registry?.unmounts.length ?? 0, secondMountFresh: registry?.mounts[1]?.unmounted === false }
    }), { unmounts: 1, secondMountFresh: true })
  } finally { await f.close() }
})

caseTest('pressing Escape cancels the workflow window the same way: unmount, close and focus restore', {
  category: 'unit',
  reason: 'The native dialog cancel request (Escape) follows the same close path as the × button: the cancel default is prevented and routed through the shared teardown, so the region is unmounted, its marker leaves the dialog body, the dialog closes and focus is restored to the entry card — no divergent close path can leave the region mounted or the window stuck open.',
  timeout: 60_000,
}, async () => {
  const f = await fixture('region')
  try {
    await f.page.locator('[data-config-entry="workflow"]').click()
    await waitForWorkflowWindow(f.page)
    await f.page.keyboard.press('Escape')
    await waitForWorkflowClosed(f.page)
    assert.deepEqual(await f.page.evaluate(() => (globalThis as unknown as { __workflowRegions?: RegionRegistry }).__workflowRegions?.unmounts), [{ target: 'agent.workflow' }])
  } finally { await f.close() }
})

caseTest('a non-chrys instance keeps the six category cards without the workflow entry', {
  category: 'unit',
  reason: 'The entry is scoped to iCode instances because workflow scripts run on chrys: switching the selection to a codex instance must drop the card while the six category cards remain and the region channel is never asked to mount anything, so the affordance follows the selected adapter instead of lingering.',
  timeout: 60_000,
}, async () => {
  const f = await fixture('region')
  try {
    await f.page.locator('[data-config-entry="workflow"]').waitFor()
    await f.page.locator('[data-all]').click()
    await f.page.locator('[data-results] button').filter({ hasText: 'Codex 1.0 · 可用' }).click()
    await f.page.waitForFunction(() => document.querySelector('[data-title]')?.textContent === 'Codex 1.0')
    assert.equal(await f.page.locator('[data-config-entry="workflow"]').count(), 0, 'the workflow card leaves with the non-chrys selection')
    assert.equal(await f.page.locator('[data-config-entry]').count(), 6)
    assert.equal(await f.page.evaluate(() => (globalThis as unknown as { __workflowRegions?: RegionRegistry }).__workflowRegions?.mounts.length), 0, 'the region channel is never asked to mount without the card')
  } finally { await f.close() }
})

caseTest('without the agent.workflow region contribution the entry card stays absent even for the chrys instance', {
  category: 'unit',
  reason: 'A missing or mis-shaped contribution must not leave a dead or disabled entry: a workflow-designer bundle that reports only its hidden page contribution, or no workflow-designer bundle at all, renders no seventh card for the selected chrys instance — the windowed entry requires the agent.workflow region declaration, not mere plugin presence.',
  timeout: 60_000,
}, async () => {
  for (const catalogue of ['page', 'absent'] as const) {
    const f = await fixture(catalogue)
    try {
      await assertLocatorInnerText(f.page.locator('[data-title]'), 'iCode 1.0')
      assert.equal(await f.page.locator('[data-config-entry="workflow"]').count(), 0, `no workflow card when the catalogue reports ${catalogue}`)
      assert.equal(await f.page.locator('[data-config-entry]').count(), 6)
    } finally { await f.close() }
  }
})

caseTest('the workflow entry card follows the chrys probe outcome like the six category cards', {
  category: 'unit',
  reason: 'The seventh card must not outrun the six category cards: its enterability follows the probe-layer fact the adapter mounts as configurationPort exactly when the probed configuration target exists — no second detection path and no chrys-native interpretation — so an unprobed chrys instance (no port, every category carrying the probe reason) disables the workflow card with the same probe text, a native click on the disabled card opens no window and asks the region channel for nothing, and a successful re-probe through the shared refresh (检查状态) mounts the port again and restores the windowed open behavior.',
  timeout: 60_000,
}, async () => {
  const f = await fixture('region', '#agent', 'unprobed')
  try {
    await assertLocatorInnerText(f.page.locator('[data-title]'), 'iCode 1.0')
    for (const entry of ['agent', 'model', 'skill', 'mcp', 'hook', 'plugin', 'workflow']) {
      assert.equal(await f.page.locator(`[data-config-entry="${entry}"]`).isDisabled(), true, `the ${entry} card is disabled while the chrys instance is unprobed`)
    }
    const card = f.page.locator('[data-config-entry="workflow"]')
    await assertLocatorInnerText(card.locator('small'), '请先接入实例并确认原生配置目录', 'the disabled card shows the adapter-declared reason verbatim')
    await assertLocatorInnerText(card.locator('span').last(), '暂不可用')
    await card.evaluate(element => (element as HTMLButtonElement).click())
    assert.equal(await f.page.evaluate(() => document.querySelector<HTMLDialogElement>('[data-workflow-dialog]')!.open), false)
    assert.equal(await f.page.evaluate(() => (globalThis as unknown as { __workflowRegions?: RegionRegistry }).__workflowRegions?.mounts.length), 0, 'the disabled card never asks the region channel to mount')
    f.probe.failed = false
    await f.page.getByRole('button', { name: '检查状态', exact: true }).click()
    await f.page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-config-entry="workflow"]')!.disabled)
    await assertLocatorInnerText(card.locator('small'), '编排与管理工作流脚本')
    await card.click()
    await waitForWorkflowWindow(f.page)
    assert.deepEqual(await regionRecord(f.page), { target: 'agent.workflow', inWorkflowBody: true, contextContribution: 'test' })
  } finally { await f.close() }
})

caseTest('the workflow entry card stays enterable when a probed instance fails its configuration inventory read', {
  category: 'unit',
  reason: 'unavailableReason carries two different facts: probe failure and a later configuration inventory read failure; orchestration locates the engine itself and never reads the inventory, so a probed instance whose inventory read deterministically fails — e.g. the saved working directory no longer exists — must keep the workflow card enterable with its own description and open the windowed entry, while the six category cards honestly show the read failure and stay disabled.',
  timeout: 60_000,
}, async () => {
  const f = await fixture('region', '#agent', 'inventory-error')
  try {
    for (const entry of ['agent', 'model', 'skill', 'mcp', 'hook', 'plugin']) {
      assert.equal(await f.page.locator(`[data-config-entry="${entry}"]`).isDisabled(), true, `the ${entry} card stays disabled while the inventory read fails`)
    }
    await assertLocatorInnerText(f.page.locator('[data-config-entry="agent"] small'), '配置读取失败：Skill working directory does not exist')
    const card = f.page.locator('[data-config-entry="workflow"]')
    assert.equal(await card.isDisabled(), false, 'the workflow entry is not gated on the inventory read outcome')
    await assertLocatorInnerText(card.locator('small'), '编排与管理工作流脚本')
    await assertLocatorInnerText(card.locator('span').last(), '进入 →')
    await card.click()
    await waitForWorkflowWindow(f.page)
    assert.deepEqual(await regionRecord(f.page), { target: 'agent.workflow', inWorkflowBody: true, contextContribution: 'test' })
  } finally { await f.close() }
})

caseTest('the #agent?workflow=open address parameter auto-opens the window on mount and is consumed from the address', {
  category: 'unit',
  reason: 'The orchestration page\'s back target is an explicit cross-plugin contract: #agent?workflow=open must open the entry window on page mount without any card interaction — the mount context carries no route field (the host\'s local hostPage projection shape), so the window must open from the address bar query alone — the region is mounted into the dialog body, the dialog becomes a native modal, and the parameter is consumed by replaceState back to #agent while other query parameters survive.',
  timeout: 60_000,
}, async () => {
  const f = await fixture('region', '#agent?workflow=open')
  try {
    await waitForWorkflowWindow(f.page)
    await f.page.waitForFunction(() => location.hash === '#agent')
    assert.deepEqual(await regionRecord(f.page), { target: 'agent.workflow', inWorkflowBody: true, contextContribution: 'test' })
    assert.equal(await f.page.evaluate(() => location.hash), '#agent', 'the consumed workflow parameter is cleared from the address')
    await f.page.goto(`${f.origin}/?reload=1#agent?workflow=open&keep=1`)
    await waitForWorkflowWindow(f.page)
    await f.page.waitForFunction(() => location.hash === '#agent?keep=1')
    assert.equal(await f.page.evaluate(() => location.hash), '#agent?keep=1', 'unrelated query parameters survive the consumption')
  } finally { await f.close() }
})

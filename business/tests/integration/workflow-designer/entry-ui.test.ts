// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import type { Page } from 'playwright'
import { observeBrowserReads, addModuleScript, launchTestBrowser, type TestBrowser, assertLocatorText, assertLocatorTextContains } from '../../../../engineering/testing/browser.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { uiCss } from '../../../../framework/client/gateway/src/server.js'
import { packWorkflowDesigner } from '../../../domain/workflow-designer/pack.js'
import type { DirectoryListing, ScriptEntry, ScriptsOverview } from '../../../domain/workflow-designer/src/contract.js'


const KEY = '0123456789abcdef'
const KEY2 = '89abcdef01234567'
const CREATED_KEY = 'fedcba9876543210'
const GLOBAL_SCRIPT_PATH = '/global/.chrys/workflows/requirement_review.py'
const GLOBAL_DISCOVERY_DIR = dirname(GLOBAL_SCRIPT_PATH)
const MISSING_SCRIPT_PATH = '/global/.chrys/workflows/deleted_script.py'
const PROJECT_SCRIPT_PATH = '/repo/.chrys/workflows/project_tour.py'
const BUILTIN_SCRIPT_PATH = '/builtin/demo_workflow.py'
const UNENTERED_KEY = '5555555555555555'
const UNENTERED_SCRIPT_PATH = '/repo/.chrys/workflows/unentered_tour.py'
const ORCH_ROUTE = 'extension/workflow-designer/workflow-designer-page'
const TOKENED_HOST = `<style>${uiCss}</style><main id="root"></main>`

type Answer = { status?: number; body: unknown }
type Handler = (action: string, body: Record<string, unknown>) => Answer | Promise<Answer>
type Override = (body: Record<string, unknown>) => Answer | Promise<Answer>

function entryOf(over: Partial<ScriptEntry> & Pick<ScriptEntry, 'key' | 'workflowId' | 'title'>): ScriptEntry {
  return { source: 'global', entered: true, ...over }
}

function fullOverview(): ScriptsOverview {
  return {
    engine: { available: true },
    globalWorkflowsDirectory: GLOBAL_DISCOVERY_DIR,
    entries: [
      entryOf({ key: KEY, title: '需求评审', workflowId: 'requirement_review', path: GLOBAL_SCRIPT_PATH, unsavedChanges: true }),
      entryOf({ key: '1111111111111111', title: '被外部删掉的脚本', workflowId: 'deleted_script', path: MISSING_SCRIPT_PATH, targetMissing: true }),
      entryOf({ key: '2222222222222222', source: 'project', title: '项目导览', workflowId: 'project_tour', path: PROJECT_SCRIPT_PATH }),
      entryOf({ key: '3333333333333333', source: 'builtin', title: '内置示例', workflowId: 'demo_workflow', path: BUILTIN_SCRIPT_PATH, entered: false }),
    ],
  }
}


const discoveryRefusalMessage = (scriptPath: string): string =>
  `引擎发现不了 ${dirname(scriptPath)} 下的工作流：保存位置必须在 ${GLOBAL_DISCOVERY_DIR} 或 <项目目录>${sep}.chrys${sep}workflows 之下（workflow list 与 TUI 只认这两处），否则无法被运行。请另选位置。`

const discoverableSavePath = (resolvedScriptPath: string): boolean => {
  if (resolvedScriptPath === GLOBAL_DISCOVERY_DIR || resolvedScriptPath.startsWith(`${GLOBAL_DISCOVERY_DIR}${sep}`)) return true
  const parts = dirname(resolvedScriptPath).split(sep)
  return parts.some((part, index) => part === '.chrys' && parts[index + 1] === 'workflows')
}

function designerMock(config: {
  overview: ScriptsOverview | (() => ScriptsOverview)
  overrides?: Partial<Record<string, Override>>
  simulateDiscoveryRefusal?: boolean
}): Handler {
  const overviewOf = () => (typeof config.overview === 'function' ? config.overview() : config.overview)
  return (action, body) => {
    const override = config.overrides?.[action]
    if (override) return override(body)
    switch (action) {
      case 'scripts.overview': return { body: overviewOf() }
      case 'scripts.enter': return { body: overviewOf().entries.find(entry => entry.path === body.scriptPath) ?? overviewOf().entries[0] }
      case 'script.create': {
        if (typeof body.scriptPath !== 'string' || !body.scriptPath) throw new Error(`script.create requires the save path (D79): ${JSON.stringify(body)}`)
        if (config.simulateDiscoveryRefusal === true) {
          const resolved = resolve(body.scriptPath)
          if (!discoverableSavePath(resolved)) {
            return { status: 409, body: { error: discoveryRefusalMessage(resolved) } }
          }
        }
        return {
          body: {
            created: true,
            entry: entryOf({ key: CREATED_KEY, title: String(body.title), workflowId: String(body.workflowId), path: body.scriptPath }),
          },
        }
      }
      case 'script.delete': return { body: { deleted: true } }
      case 'directory.list': return { body: { path: String(body.path ?? '/home'), parent: null, directories: [], truncated: false } }
      default: throw new Error(`unexpected designer action: ${action}`)
    }
  }
}

async function withDesigner(
  handler: Handler,
  run: (page: Page, actions: Array<Record<string, unknown>>) => Promise<void>,
  { hostHtml = '<main id="root"></main>' }: { hostHtml?: string } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'icode-workflow-entry-'))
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
    await page.goto('http://workflow-designer.test')
    await addModuleScript(page, `import { mount } from 'data:text/javascript;base64,${Buffer.from(artifact.files['ui.js']!).toString('base64')}';\nglobalThis.__mountDesigner = mount;`)
    await page.evaluate(() => {
      const host = globalThis as unknown as {
        __controller?: AbortController
        __errors?: string[]
        __mountDesigner(container: HTMLElement, context: unknown): void
      }
      const controller = new AbortController()
      host.__controller = controller
      host.__errors = []
      host.__mountDesigner(document.querySelector('#root')!, {
        contributionId: 'workflow-entry', device: 'local', preview: false, signal: controller.signal,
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
    await page.locator('[data-workflow-designer]').waitFor()
    await run(page, actions)
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
}

async function waitForAction(actions: Array<Record<string, unknown>>, name: string, count = 1): Promise<void> {
  const deadline = Date.now() + 8_000
  while (actions.filter(entry => entry.action === name).length < count) {
    if (Date.now() > deadline) throw new Error(`designer action ${name} was not observed ${count} time(s)`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function waitForOrchRoute(page: Page, key: string): Promise<void> {
  await page.waitForFunction(expected => location.hash === expected, `#${ORCH_ROUTE}?key=${key}`)
}


caseTest('the entry view renders the overview in the global/project/builtin groups with per-entry badges and delete buttons', {
  category: 'unit',
  reason: '§5/D79 fix the entry shape: no draft group any more (the save path is fixed at creation, so the overview carries only pathed entries) and the order is global → project → builtin (built-in examples last, only as a save-as seed). The badges state the registry facts: an un-synced working copy is labelled 未保存, a deleted target 目标脚本不存在; the first row carries only the identity badge (workflowId) with the status badges on the second meta row next to the path, so every column renders entries of the same two-row height. D80 adds a delete button to every non-builtin row (built-ins are the engine’s own files and offer no delete), and the engine availability stays its own tag next to the toolbar.',
}, async () => {
  await withDesigner(designerMock({ overview: fullOverview() }), async page => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()
    assert.deepEqual(
      await page.locator('[data-entry-group]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-entry-group'))),
      ['global', 'project', 'builtin'],
      'groups render in the fixed order global → project → builtin; empty groups are skipped (no draft group since D79)',
    )
    assert.deepEqual(
      await page.locator('[data-entry-group] > header h3').allTextContents(),
      ['全局', '项目', '内置示例 · 以它为起点新建后可编辑'],
    )
    assert.deepEqual(
      await page.locator('[data-entry-group] > header .wd-entry-count').allTextContents(),
      ['2', '1', '1'],
      'each group header counts its entries',
    )

    const engine = page.locator('[data-entry-engine]')
    await assertLocatorText(engine, '引擎可用')
    assert.equal(await engine.getAttribute('data-tone'), 'ok')

    const globalRow = page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`)
    assert.deepEqual(await globalRow.locator('.wd-tag').allTextContents(), ['requirement_review', '未保存'])
    await assertLocatorText(globalRow.locator('small'), GLOBAL_SCRIPT_PATH)
    await assertLocatorText(globalRow.locator('.wd-entry-meta small'), GLOBAL_SCRIPT_PATH, '路径小字在第二行（元信息行）内')
    await assertLocatorText(globalRow.locator('.wd-entry-badges .wd-tag'), 'requirement_review', '第一行只放身份徽章')

    const missingRow = page.locator('.wd-entry-item[data-entry-key="1111111111111111"]')
    assert.deepEqual(await missingRow.locator('.wd-tag').allTextContents(), ['deleted_script', '目标脚本不存在'])
    assert.equal(await missingRow.locator('.wd-tag[data-tone="danger"]').count(), 1)

    const builtinRow = page.locator('.wd-entry-item[data-entry-key="3333333333333333"]')
    assert.deepEqual(await builtinRow.locator('.wd-tag').allTextContents(), ['demo_workflow'], '内置栏不挂额外徽章（栏标题已说明），条目只有身份徽章')

    assert.deepEqual(
      await page.locator('.wd-entry-list .wd-entry-delete').evaluateAll(nodes => nodes.map(node => ({
        action: node.dataset.action ?? '', key: node.dataset.entryKey ?? '', text: node.textContent ?? '',
      }))),
      [
        { action: 'entry-delete', key: KEY, text: '删除' },
        { action: 'entry-delete', key: '1111111111111111', text: '删除' },
        { action: 'entry-delete', key: '2222222222222222', text: '删除' },
      ],
      'every non-builtin row carries a delete button addressed to its key; builtin rows carry none',
    )
    assert.equal(await builtinRow.locator('.wd-entry-delete').count(), 0, '内置行不渲染删除按钮')
  })
})

caseTest('the builtin group keeps one heading string while 另存为后可编辑 renders as a smaller muted annotation', {
  category: 'unit',
  reason: 'The save-as note rides along in the builtin group heading (one text node, so screen readers and the plain textContent still read 内置示例 · 以它为起点新建后可编辑), but typographically it must be a smaller, muted annotation — at the heading’s own size and color it reads as part of the group name instead of the caveat it is.',
}, async () => {
  await withDesigner(designerMock({ overview: fullOverview() }), async page => {
    await page.locator('.wd-entry-item[data-entry-key="3333333333333333"]').waitFor()
    const heading = page.locator('[data-entry-group="builtin"] > header h3')
    await assertLocatorText(heading, '内置示例 · 以它为起点新建后可编辑', '拼接后的完整标题文本不变')
    assert.equal(await heading.locator('small.wd-entry-note').count(), 1, '标注是 h3 内嵌的 small.wd-entry-note')
    const typography = await page.evaluate(() => {
      const h3 = document.querySelector('[data-entry-group="builtin"] > header h3') as HTMLElement
      const note = h3.querySelector('small.wd-entry-note') as HTMLElement
      return {
        heading: Number.parseFloat(getComputedStyle(h3).fontSize),
        note: Number.parseFloat(getComputedStyle(note).fontSize),
        headingColor: getComputedStyle(h3).color,
        noteColor: getComputedStyle(note).color,
      }
    })
    assert.ok(typography.note < typography.heading, `标注字号必须小于标题自身（note=${typography.note}, heading=${typography.heading}）`)
    assert.notEqual(typography.noteColor, typography.headingColor, '标注用弱化色，与标题拉开层级')
  }, { hostHtml: TOKENED_HOST })
})

caseTest('an unavailable engine is reported on the tag while the registry entries still render', {
  category: 'unit',
  reason: 'scripts.overview is the join of engine discovery with the plugin registry; when the engine probe fails the registry entries are local facts that must not be swallowed: the tag says 引擎不可用 with the reason in its title, and every registry entry still renders with its badges.',
}, async () => {
  const reason = '没有找到 iCode：显式覆盖与引擎管理通道都没有给出可执行文件'
  const registryOnly = {
    engine: { available: false, reason },
    globalWorkflowsDirectory: GLOBAL_DISCOVERY_DIR,
    entries: [entryOf({ key: KEY, title: '需求评审', workflowId: 'requirement_review', path: GLOBAL_SCRIPT_PATH, unsavedChanges: true })],
  }
  await withDesigner(designerMock({ overview: registryOnly }), async page => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()
    const engine = page.locator('[data-entry-engine]')
    await assertLocatorText(engine, '引擎不可用')
    assert.equal(await engine.getAttribute('data-tone'), 'warn')
    assert.equal(await engine.getAttribute('title'), reason)
    const row = page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`)
    await assertLocatorText(row.locator('.wd-entry-title'), '需求评审')
    assert.deepEqual(await row.locator('.wd-tag').allTextContents(), ['requirement_review', '未保存'])
  })
})

caseTest('the entry toolbar puts refresh first with the engine tag beside it and the directory/new actions to the right', {
  category: 'unit',
  reason: '刷新是入口最高频的动作（§5 工具栏顺序）：刷新在最左，引擎状态随其后（不可用时 title 给原因），spacer 之后右侧是「选择项目目录」与「＋新建」——把刷新埋到右端会让每次核对引擎状态都多一次扫视。',
}, async () => {
  await withDesigner(designerMock({ overview: fullOverview() }), async page => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()
    const toolbar = page.locator("[data-view='entry'] .wd-toolbar")
    assert.equal(await toolbar.locator('button').first().getAttribute('data-action'), 'entry-refresh', '刷新是工具栏第一个按钮')
    assert.deepEqual(
      await toolbar.locator('button').evaluateAll(nodes => nodes.map(node => node.dataset.action)),
      ['entry-refresh', 'entry-pick-directory', 'entry-new'],
      '按钮顺序固定：刷新 → spacer 之后的选择项目目录 → ＋新建',
    )
    const order = await page.evaluate(() => ({
      afterEngine: (document.querySelector('[data-entry-engine]')!.previousElementSibling as HTMLElement).dataset.action,
      afterSpacer: (document.querySelector("[data-view='entry'] .wd-spacer")!.nextElementSibling as HTMLElement).dataset.action,
    }))
    assert.equal(order.afterEngine, 'entry-refresh', '引擎状态紧跟刷新之后')
    assert.equal(order.afterSpacer, 'entry-pick-directory', 'spacer 右侧第一位是选择项目目录')
    assert.equal(
      await page.locator('[data-entry-directory]').evaluate(node => (node as HTMLElement).hidden),
      true,
      '未选目录时目录标签隐藏（占位不占屏）',
    )
  })
})

caseTest('the entry list gives every non-empty group exactly one column, all side by side', {
  category: 'unit',
  reason: '§5 的入口列表是分栏网格：每个非空分组恰好一栏、全部并排不折行（竖向分栏、栏内条目纵向排列）——列数＝非空分组数，由渲染层按组数内联 repeat(n,minmax(0,1fr))；不用 auto-fill（它按容器宽度定列数，窄弹窗会把分组折成 2×2）；样式表不得再声明列模板（永远被内联覆盖，留着就是误导维护的死配置）。',
}, async () => {
  await withDesigner(designerMock({ overview: fullOverview() }), async page => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()
    const columns = await page.evaluate(() => {
      const authored = [...document.styleSheets]
        .flatMap(sheet => [...sheet.cssRules])
        .filter(rule => String((rule as CSSStyleRule).selectorText ?? '').includes('.wd-entry-list'))
        .map(rule => (rule as CSSStyleRule).style?.gridTemplateColumns)
      const list = document.querySelector('[data-entry-list]') as HTMLElement
      return {
        authored,
        inline: list.style.gridTemplateColumns,
        children: [...list.children].map(child => (child as HTMLElement).className),
        resolvedTracks: getComputedStyle(list).gridTemplateColumns.split(' ').length,
        tops: [...list.querySelectorAll<HTMLElement>('.wd-entry-group')].map(section => Math.round(section.getBoundingClientRect().top)),
      }
    })
    assert.ok(columns.authored.every(value => !value), `样式表不得残留列模板（列数由渲染层按组数内联；got ${JSON.stringify(columns.authored)}）`)
    assert.equal(columns.inline, 'repeat(3, minmax(0px, 1fr))', `列数＝非空分组数（三个组各占一列；got ${JSON.stringify(columns.inline)}）`)
    assert.deepEqual(columns.children, ['wd-entry-group', 'wd-entry-group', 'wd-entry-group'], '每个非空分组是列表的一栏（直接子项）')
    assert.equal(columns.resolvedTracks, 3, `解析后的轨道数＝分组数（got ${JSON.stringify(columns)}）`)
    assert.ok(new Set(columns.tops).size === 1, `三个分组同行并排、不折行（tops=${JSON.stringify(columns.tops)}）`)
  })
})

caseTest('the columned entry list separates groups with divider lines and scrolls each column on its own', {
  category: 'unit',
  reason: '分栏视图的栏结构要看得见（§5.6）：栏间分割线只画在相邻分组之间（相邻组合器——首栏无线、busy 提示行插在最前时第一栏也不会误加线）；弹窗固定高度后列表撑满剩余、各栏独立竖向滚动（一栏过多自己滚、不拖着别的栏，工具栏与错误行固定在列表区外），列表自身不再整体滚动。',
}, async () => {
  await withDesigner(designerMock({ overview: fullOverview() }), async page => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()
    const columns = await page.evaluate(() => {
      const root = document.querySelector('[data-workflow-designer]') as HTMLElement
      const list = document.querySelector('[data-entry-list]') as HTMLElement
      const groups = [...list.querySelectorAll<HTMLElement>('.wd-entry-group')]
      const adjacentDivider = [...document.styleSheets]
        .flatMap(sheet => [...sheet.cssRules])
        .map(rule => String((rule as CSSStyleRule).cssText ?? ''))
        .filter(text => /\.wd-entry-group\s*\+\s*\.wd-entry-group/.test(text))
      return {
        rootMarker: root.dataset.workflowDesigner,
        adjacentDivider,
        matched: document.querySelectorAll('[data-workflow-designer] .wd-entry-list>.wd-entry-group+.wd-entry-group').length,
        listOverflowY: getComputedStyle(list).overflowY,
        groupOverflowY: groups.map(group => getComputedStyle(group).overflowY),
        borders: groups.map(group => getComputedStyle(group).borderLeftStyle),
      }
    })
    assert.equal(columns.rootMarker, 'entry', '入口 region 形态的根标记（撑满弹窗的高度链选择器）')
    assert.ok(columns.adjacentDivider.length >= 1, `分割线规则存在（${JSON.stringify(columns.adjacentDivider)}）`)
    assert.ok(columns.adjacentDivider.every(text => text.includes('border-left:1px solid var(--ui-color-divider)') || text.includes('border-left: 1px solid var(--ui-color-divider)')), `分割线规则带边框声明（${JSON.stringify(columns.adjacentDivider)}）`)
    assert.equal(columns.listOverflowY, 'visible', '列表自身不再整体滚动（滚动下放到各栏）')
    assert.deepEqual(columns.groupOverflowY, ['auto', 'auto', 'auto'], '每个分组栏独立竖向滚动')
    assert.equal(columns.borders[0], 'none', '首栏不带分割线')
    assert.equal(columns.matched, 2, '相邻分组组合器恰好命中第二到第三栏')
    assert.deepEqual(columns.borders.slice(1), ['solid', 'solid'], '相邻分组之间有栏间分割线')
  }, { hostHtml: TOKENED_HOST })
})

caseTest('entry rows keep their natural height instead of sharing the stretched column space', {
  category: 'unit',
  reason: '分栏撑满弹窗后（栏 stretch 才能独立滚动），栏内的隐式 auto 行必须按自然高度排布（align-content:start）：grid 的 align-content 默认 stretch 会把栏内剩余高度平分给每一行——标题与条目行都被撑大（单条目栏最严重：标题和唯一条目对半分整栏，条目行变成几十像素高的巨块）。断言跨栏条目行高度彼此接近、标题行保持紧凑。',
}, async () => {
  await withDesigner(designerMock({ overview: fullOverview() }), async page => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()
    const rows = await page.evaluate(() => {
      const groups = [...document.querySelectorAll<HTMLElement>('.wd-entry-group')]
      return {
        alignContent: groups.map(group => getComputedStyle(group).alignContent),
        headers: groups.map(group => Math.round(group.querySelector('header')!.getBoundingClientRect().height)),
        firstItems: groups.map(group => Math.round(group.querySelector('.wd-entry-item')!.getBoundingClientRect().height)),
      }
    })
    assert.deepEqual(rows.alignContent, ['start', 'start', 'start'], '各栏行按自然高度从顶排布（不随栏高拉伸）')
    assert.ok(Math.max(...rows.headers) < 60, `分组标题保持紧凑（headers=${JSON.stringify(rows.headers)}）`)
    assert.ok(Math.max(...rows.firstItems) - Math.min(...rows.firstItems) < 40, `跨栏条目行高度彼此接近（单条目栏不被撑大：items=${JSON.stringify(rows.firstItems)}）`)
  }, { hostHtml: TOKENED_HOST })
})


caseTest('opening an engine-discovered entry posts scripts.enter with the row facts and hands the route to the orchestrator page', {
  category: 'unit',
  reason: 'The entry key of an unentered script is only path-derived; scripts.enter is the idempotent hand-over that registers the working copy and answers with the registry key, and only that key may drive the orchestrator page deep link (#extension/workflow-designer/workflow-designer-page?key=…). The region form itself does no orchestrating: after the jump it issues no script or session action — the page form loads the script itself.',
}, async () => {
  await withDesigner(designerMock({ overview: fullOverview() }), async (page, actions) => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).click()
    await waitForAction(actions, 'scripts.enter')
    const enter = actions.find(entry => entry.action === 'scripts.enter')!
    assert.deepEqual(
      { scriptPath: enter.scriptPath, workflowId: enter.workflowId, title: enter.title, source: enter.source },
      { scriptPath: GLOBAL_SCRIPT_PATH, workflowId: 'requirement_review', title: '需求评审', source: 'global' },
    )
    await waitForOrchRoute(page, KEY)
    assert.deepEqual(
      actions.map(entry => entry.action),
      ['scripts.overview', 'scripts.enter'],
      'the region form hands over and stops: script.read/session.* belong to the orchestrator page',
    )
  })
})

caseTest('an engine-unconfirmed row with an empty engine title still opens through scripts.enter', {
  category: 'unit',
  reason: 'The engine list reports only previously confirmed metadata, so a freshly discovered .py row legitimately carries an empty title; the row must stay clickable and scripts.enter must go out with the empty observed title (the business side derives the registry name from the file) — surfacing "title is required" at the entry surface would make every unconfirmed workflow unopenable from this product.',
}, async () => {
  const UNCONFIRMED = '/repo/.chrys/workflows/unconfirmed_flow.py'
  const overview: ScriptsOverview = {
    engine: { available: true },
    globalWorkflowsDirectory: GLOBAL_DISCOVERY_DIR,
    entries: [entryOf({ key: '4444444444444444', source: 'project', title: '', workflowId: 'unconfirmed_flow', path: UNCONFIRMED, entered: false })],
  }
  await withDesigner(designerMock({
    overview,
    overrides: {
      'scripts.enter': body => ({ body: entryOf({ key: '4444444444444444', title: '权威前的文件名', workflowId: String(body.workflowId), path: String(body.scriptPath) }) }),
    },
  }), async (page, actions) => {
    await page.locator('.wd-entry-item[data-entry-key="4444444444444444"]').waitFor()
    await page.locator('.wd-entry-item[data-entry-key="4444444444444444"]').click()
    await waitForAction(actions, 'scripts.enter')
    const enter = actions.find(entry => entry.action === 'scripts.enter')!
    assert.deepEqual(
      { scriptPath: enter.scriptPath, workflowId: enter.workflowId, title: enter.title, source: enter.source },
      { scriptPath: UNCONFIRMED, workflowId: 'unconfirmed_flow', title: '', source: 'project' },
      '空观察标题原样交给 business 派生登记名，入口不再被合同挡下',
    )
    await waitForOrchRoute(page, '4444444444444444')
    assert.equal(await page.locator('[data-entry-error]').isVisible(), false, '入口不出现 "title is required"（旧合同行为）')
  })
})

caseTest('a builtin row opens the save-as dialog seeded with the example and creates your own workflow at the globally composed save location', {
  category: 'unit',
  reason: 'A built-in example cannot be orchestrated in place (§5): the row must open the new-workflow dialog in save-as mode — the seed note says the example is only the starting point, the title is prefilled, the id must be the user\'s own. No project directory is chosen, so the default scope is 全局: the submit needs zero path input and posts script.create with sourcePath plus the scriptPath composed under the overview\'s engine-global workflows directory, so the draft starts from the example content where the engine discovers it instead of silently falling back to the default skeleton. The created key then hands the route to the orchestrator page.',
}, async () => {
  await withDesigner(designerMock({ overview: fullOverview() }), async (page, actions) => {
    await page.locator('.wd-entry-item[data-entry-key="3333333333333333"]').click()
    const dialog = page.locator('[data-dialog="new-workflow"]')
    await dialog.waitFor()
    const seed = dialog.locator('[data-new-seed]')
    assert.equal(await seed.isVisible(), true)
    await assertLocatorText(seed, '以内置示例「内置示例」为起点：选定保存位置后创建你自己的工作流，创建后即可编排。', '种子说明按 D79 改写：先定保存位置、创建后即可编排')
    assert.equal(await dialog.locator('[data-new-title]').inputValue(), '内置示例')
    assert.equal(await dialog.locator('[data-new-id]').inputValue(), '', 'the example file name is a discovery shape, not a prefilled id')

    await dialog.locator('[data-new-id]').fill('my_review')
    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create')
    const create = actions.find(entry => entry.action === 'script.create')!
    assert.deepEqual(
      { title: create.title, workflowId: create.workflowId, sourcePath: create.sourcePath, scriptPath: create.scriptPath },
      { title: '内置示例', workflowId: 'my_review', sourcePath: BUILTIN_SCRIPT_PATH, scriptPath: `${GLOBAL_DISCOVERY_DIR}/my_review.py` },
      'save-as must seed the draft with the example content at the globally composed save path (D79)',
    )
    await waitForOrchRoute(page, CREATED_KEY)
  })
})

caseTest('新建工作流 validates the fields per scope and posts script.create with the composed scriptPath', {
  category: 'unit',
  reason: 'The plain new-workflow dialog must refuse an empty name with a readable message and no request. The default global scope needs no path input at all: a complete submission posts script.create with zero path input and the scriptPath composed under the overview\'s engine-global workflows directory (no sourcePath — a plain workflow starts from the plugin skeleton; no confirmOverwrite — nothing is occupied yet) and hands the route to the orchestrator page under the created key. The project scope composes the engine discovery suffix onto the typed directory, so /repo/flows/ creates at /repo/flows/.chrys/workflows/new_flow.py — the suffix is the engine\'s layout convention, not something the user should have to remember. An empty project path stays empty through composition and is client-rejected with 目标项目路径不能为空 — composing it onto /.chrys/workflows would fake a legal segment past the backend gate and surface as a write error instead of a readable message.',
}, async () => {
  await withDesigner(designerMock({ overview: fullOverview() }), async (page, actions) => {
    await page.locator('[data-action="entry-new"]').click()
    const dialog = page.locator('[data-dialog="new-workflow"]')
    await dialog.waitFor()
    assert.equal(await dialog.locator('[data-new-seed]').isVisible(), false, 'a plain create carries no seed note')
    assert.equal(await dialog.locator('[data-action="new-scope-global"]').getAttribute('aria-pressed'), 'true', '未选项目目录时默认作用域＝全局')
    assert.equal(await dialog.locator('[data-new-global-note]').isVisible(), true, '全局作用域展示去向提示')
    assert.equal(await dialog.locator('[data-new-path]').isVisible(), false, '全局作用域路径行收起（无需选路径）')
    assert.equal(await dialog.locator('[data-new-confirm]').isVisible(), false)
    await assertLocatorText(dialog.locator('[data-new-submit]'), '创建')

    await dialog.locator('[data-new-submit]').click()
    assert.equal(await dialog.locator('[data-new-error]').isVisible(), true)
    await assertLocatorText(dialog.locator('[data-new-error]'), /工作流名称不能为空/)
    assert.equal(actions.some(entry => entry.action === 'script.create'), false)

    await dialog.locator('[data-new-title]').fill('新流程')
    await dialog.locator('[data-new-id]').fill('new_flow')
    assert.equal(await dialog.locator('[data-new-error]').isVisible(), false, 'correcting local validation input clears the obsolete local error before another submission')
    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create')
    const global = actions.find(entry => entry.action === 'script.create')!
    assert.deepEqual(
      { title: global.title, workflowId: global.workflowId, scriptPath: global.scriptPath },
      { title: '新流程', workflowId: 'new_flow', scriptPath: `${GLOBAL_DISCOVERY_DIR}/new_flow.py` },
      '全局作用域零路径输入：scriptPath 由引擎全局 workflows 目录组装（D79）',
    )
    assert.equal('sourcePath' in global, false, 'a plain create has no seed path')
    assert.equal('confirmOverwrite' in global, false, 'nothing is occupied: the first create carries no confirmOverwrite')
    await page.evaluate(() => { location.hash = '#agent?workflow=open' })
    await page.locator('[data-action="entry-new"]').waitFor({ state: 'visible' })

    await page.locator('[data-action="entry-new"]').click()
    await dialog.waitFor()
    await dialog.locator('[data-new-title]').fill('新流程')
    await dialog.locator('[data-new-id]').fill('new_flow')
    await dialog.locator('[data-action="new-scope-project"]').click()
    assert.equal(await dialog.locator('[data-action="new-scope-project"]').getAttribute('aria-pressed'), 'true', '点按后项目级选中')
    assert.equal(await dialog.locator('[data-new-path]').isVisible(), true, '项目级作用域路径行展开')
    assert.equal(await dialog.locator('[data-new-global-note]').isVisible(), false, '项目级作用域去向提示收起')
    await dialog.locator('[data-new-submit]').click()
    assert.equal(await dialog.locator('[data-new-error]').isVisible(), true)
    await assertLocatorText(dialog.locator('[data-new-error]'), /目标项目路径不能为空/, '空项目路径被作用域校验拒绝')
    assert.equal(actions.filter(entry => entry.action === 'script.create').length, 1, '校验不过不发第二次请求')
    await dialog.locator('[data-action="dialog-close"]').click()
    await dialog.waitFor({ state: 'hidden' })

    await page.locator('[data-action="entry-new"]').click()
    await dialog.waitFor()
    await dialog.locator('[data-new-title]').fill('新流程')
    await dialog.locator('[data-new-id]').fill('new_flow')
    await dialog.locator('[data-action="new-scope-project"]').click()
    await dialog.locator('[data-new-path]').fill('/repo/flows/')
    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create', 2)
    const project = actions.filter(entry => entry.action === 'script.create')[1]!
    assert.equal(project.scriptPath, '/repo/flows/.chrys/workflows/new_flow.py', '项目级目录由 composeProjectDirectory 补 `.chrys/workflows` 后缀（去尾斜杠后拼段）')
    await waitForOrchRoute(page, CREATED_KEY)
  })
})

caseTest('the new-workflow dialog offers the scope choice, defaulting to global without a picked directory and to project with one, and composes the save path per scope', {
  category: 'unit',
  reason: 'Scope choice (product decision): 全局 must ask for no path — the save path is composed under the overview\'s engine-global workflows directory and the destination is shown honestly (middleEllipsised to fit the dialog, full path on hover), while 项目级 must ask only for the project directory (its row expands as the global note collapses). The default follows the entry\'s picked project directory: picked means 项目级 prefilled with it verbatim; none means 全局 with an empty path, so the shortest path to a workflow is name + id + submit with zero path input, and that submission must carry no confirmOverwrite (nothing is occupied) and compose exactly <globalWorkflowsDirectory>/<id>.py.',
}, async () => {
  const longGlobalDirectory = '/home/user/workspaces/teams-client-monorepo/packages/engine-home/.chrys/workflows'
  const listings = new Map<string, DirectoryListing>([
    ['/home', { path: '/home', parent: null, directories: [{ name: 'repo', path: '/repo' }], truncated: false }],
    ['/repo', { path: '/repo', parent: '/home', directories: [], truncated: false }],
  ])
  await withDesigner(designerMock({
    overview: {
      engine: { available: true },
      globalWorkflowsDirectory: longGlobalDirectory,
      entries: [entryOf({ key: KEY, title: '需求评审', workflowId: 'requirement_review', path: GLOBAL_SCRIPT_PATH })],
    },
    overrides: {
      'directory.list': body => ({ body: listings.get(String(body.path ?? '/home'))! }),
    },
  }), async (page, actions) => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()

    await page.locator('[data-action="entry-new"]').click()
    const dialog = page.locator('[data-dialog="new-workflow"]')
    await dialog.waitFor()
    assert.equal(await dialog.locator('[data-action="new-scope-global"]').getAttribute('aria-pressed'), 'true', '未选项目目录：默认作用域＝全局')
    assert.equal(await dialog.locator('[data-action="new-scope-project"]').getAttribute('aria-pressed'), 'false')
    const note = dialog.locator('[data-new-global-note]')
    assert.equal(await note.isVisible(), true, '全局作用域展示去向提示')
    const label = String(await note.textContent())
    assert.ok(label.startsWith(`保存到 ${longGlobalDirectory.slice(0, 38)}`), `去向提示保留首段目录层次（got ${label}）`)
    assert.ok(label.includes('…'), `长目录的去向提示中间省略（got ${label}）`)
    assert.ok(label.endsWith(longGlobalDirectory.slice(-25)), `去向提示保留尾段（got ${label}）`)
    assert.ok(label.length <= '保存到 '.length + 64, `省略后的长度有界（got ${label.length}）`)
    assert.equal(await note.getAttribute('title'), longGlobalDirectory, 'title 保留完整目录（悬停兜底）')
    assert.equal(await dialog.locator('[data-new-path]').isVisible(), false, '全局作用域路径行收起（免选路径）')

    await dialog.locator('[data-new-title]').fill('作用域探针')
    await dialog.locator('[data-new-id]').fill('scope_flow')
    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create')
    const create = actions.find(entry => entry.action === 'script.create')!
    assert.equal(create.scriptPath, `${longGlobalDirectory}/scope_flow.py`, '全局作用域的 scriptPath＝<globalWorkflowsDirectory>/<id>.py')
    assert.equal('confirmOverwrite' in create, false, '首次创建不带 confirmOverwrite')
    assert.equal('sourcePath' in create, false, '普通新建不带种子路径')
    await waitForOrchRoute(page, CREATED_KEY)

    await page.locator('[data-action="entry-pick-directory"]').click()
    const picker = page.locator('[data-dialog="directory"]')
    await picker.waitFor()
    await page.waitForFunction(() => document.querySelector('[data-directory-path]')?.getAttribute('data-directory-path') === '/home')
    await page.locator('[data-action="directory-enter"][data-path="/repo"]').click()
    await page.waitForFunction(() => document.querySelector('[data-directory-path]')?.getAttribute('data-directory-path') === '/repo')
    await picker.locator('[data-directory-confirm]').click()
    await picker.waitFor({ state: 'hidden' })

    await page.locator('[data-action="entry-new"]').click()
    await dialog.waitFor()
    assert.equal(await dialog.locator('[data-action="new-scope-project"]').getAttribute('aria-pressed'), 'true', '选了项目目录：默认作用域＝项目级')
    assert.equal(await dialog.locator('[data-new-global-note]').isVisible(), false, '项目级作用域去向提示收起')
    assert.equal(await dialog.locator('[data-new-path]').isVisible(), true, '项目级作用域路径行展开')
    assert.equal(await dialog.locator('[data-new-path]').inputValue(), '/repo', '项目路径预填＝所选目录原样（后缀由组装补）')

    await dialog.locator('[data-action="new-scope-global"]').click()
    assert.equal(await dialog.locator('[data-new-path]').isVisible(), false, '切回全局：路径行收起')
    assert.equal(await dialog.locator('[data-new-global-note]').isVisible(), true, '切回全局：去向提示显示')
    await dialog.locator('[data-action="new-scope-project"]').click()
    assert.equal(await dialog.locator('[data-new-path]').isVisible(), true, '再切项目级：路径行展开')
    assert.equal(await dialog.locator('[data-new-global-note]').isVisible(), false, '再切项目级：去向提示收起')
  })
})

caseTest('the new-workflow dialog prefills the project scope with the chosen directory verbatim and its picker fills it in place', {
  category: 'unit',
  reason: 'The 项目级 scope asks only for the project directory — the engine discovery suffix is composed at submit and stays out of the input (the .chrys/workflows layout is the engine\'s implementation convention, not user knowledge), so the prefill must echo the chosen directory verbatim and the default scope must follow it: a picked directory means 项目级 prefilled with it, no directory means 全局 with an empty path. The in-dialog picker stays a nested dialog whose confirm closes only itself and writes the picked directory into the project-path input verbatim — closing the originator too would leave the callback writing into a hidden dialog and the location could never be completed. The backfilled project path then composes the save location at submit.',
}, async () => {
  const listings = new Map<string, DirectoryListing>([
    ['/home', { path: '/home', parent: null, directories: [{ name: 'repo', path: '/repo' }], truncated: false }],
    ['/repo', { path: '/repo', parent: '/home', directories: [], truncated: false }],
  ])
  await withDesigner(designerMock({
    overview: fullOverview(),
    overrides: {
      'directory.list': body => ({ body: listings.get(String(body.path ?? '/home'))! }),
    },
  }), async (page, actions) => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()

    await page.locator('[data-action="entry-new"]').click()
    const dialog = page.locator('[data-dialog="new-workflow"]')
    await dialog.waitFor()
    assert.equal(await dialog.locator('[data-new-path]').inputValue(), '')
    assert.equal(await dialog.locator('[data-action="new-scope-global"]').getAttribute('aria-pressed'), 'true', '未选项目目录：默认作用域＝全局')
    await dialog.locator('[data-action="dialog-close"]').click()
    await dialog.waitFor({ state: 'hidden' })

    await page.locator('[data-action="entry-pick-directory"]').click()
    const picker = page.locator('[data-dialog="directory"]')
    await picker.waitFor()
    await page.waitForFunction(() => document.querySelector('[data-directory-path]')?.getAttribute('data-directory-path') === '/home')
    await page.locator('[data-action="directory-enter"][data-path="/repo"]').click()
    await page.waitForFunction(() => document.querySelector('[data-directory-path]')?.getAttribute('data-directory-path') === '/repo')
    await picker.locator('[data-directory-confirm]').click()
    await picker.waitFor({ state: 'hidden' })

    await page.locator('[data-action="entry-new"]').click()
    await dialog.waitFor()
    assert.equal(await dialog.locator('[data-new-path]').inputValue(), '/repo', 'openNewDialog 预填所选项目目录**原样**（.chrys/workflows 后缀由组装补、不进输入框）')
    assert.equal(await dialog.locator('[data-action="new-scope-project"]').getAttribute('aria-pressed'), 'true', '选了项目目录：默认作用域＝项目级')
    assert.equal(await dialog.locator('[data-new-global-note]').isVisible(), false, '项目级作用域不展示全局去向提示')

    await dialog.locator('[data-action="new-path-pick"]').click()
    await picker.waitFor()
    await page.waitForFunction(() => document.querySelector('[data-directory-path]')?.getAttribute('data-directory-path') === '/repo')
    await picker.locator('[data-directory-confirm]').click()
    await picker.waitFor({ state: 'hidden' })
    assert.equal(await dialog.isVisible(), true, '确认目录只关选择器自己，发起它的新建弹窗留在原处')
    assert.equal(await dialog.locator('[data-new-path]').inputValue(), '/repo')

    await dialog.locator('[data-new-title]').fill('新流程')
    await dialog.locator('[data-new-id]').fill('new_flow')
    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create')
    const create = actions.find(entry => entry.action === 'script.create')!
    assert.equal(create.scriptPath, '/repo/.chrys/workflows/new_flow.py')
    await waitForOrchRoute(page, CREATED_KEY)
  })
})

caseTest('the composed save location keeps a picked directory that already contains .chrys/workflows and strips a trailing slash before appending the suffix', {
  category: 'unit',
  reason: 'Review P1: the compose must be idempotent about the discovery suffix — a project path that already contains the .chrys/workflows segment (picked here as the project directory) must be kept as-is when assembling the save location (appending again creates an undiscoverable double-segment directory the gate would have to catch), and a trailing slash must be stripped before the suffix is joined (the picker hands back arbitrary path strings, and /repo//.chrys/workflows is a different directory). The placeholder names a plain project path as the example since the suffix is the engine\'s convention, not user knowledge.',
}, async () => {
  const listings = new Map<string, DirectoryListing>([
    ['/home', { path: '/home', parent: null, directories: [{ name: 'workflows', path: '/repo/.chrys/workflows' }], truncated: false }],
    ['/repo/.chrys/workflows', { path: '/repo/.chrys/workflows', parent: '/repo/.chrys', directories: [], truncated: false }],
    ['/repo/', { path: '/repo/', parent: '/home', directories: [], truncated: false }],
  ])
  await withDesigner(designerMock({
    overview: fullOverview(),
    overrides: {
      'directory.list': body => ({ body: listings.get(String(body.path ?? '/home'))! }),
    },
  }), async (page, actions) => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()

    await page.locator('[data-action="entry-pick-directory"]').click()
    const picker = page.locator('[data-dialog="directory"]')
    await picker.waitFor()
    await page.waitForFunction(() => document.querySelector('[data-directory-path]')?.getAttribute('data-directory-path') === '/home')
    await page.locator('[data-action="directory-enter"][data-path="/repo/.chrys/workflows"]').click()
    await page.waitForFunction(() => document.querySelector('[data-directory-path]')?.getAttribute('data-directory-path') === '/repo/.chrys/workflows')
    await picker.locator('[data-directory-confirm]').click()
    await picker.waitFor({ state: 'hidden' })

    await page.locator('[data-action="entry-new"]').click()
    const dialog = page.locator('[data-dialog="new-workflow"]')
    await dialog.waitFor()
    assert.equal(await dialog.locator('[data-new-path]').inputValue(), '/repo/.chrys/workflows', '已含段的目录预填原样（后缀由组装补、不预拼）')
    assert.equal(await dialog.locator('[data-new-path]').getAttribute('placeholder'), '例如：/Users/you/project', '占位符示例是普通项目路径（.chrys/workflows 是引擎布局的实现惯例，不是用户要记的知识）')
    await dialog.locator('[data-new-title]').fill('已含段目录')
    await dialog.locator('[data-new-id]').fill('prefill_flow')
    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create')
    assert.equal(
      (actions.find(entry => entry.action === 'script.create') ?? {}).scriptPath,
      '/repo/.chrys/workflows/prefill_flow.py',
      '含段即原样：组装不重复补段',
    )
    await dialog.waitFor({ state: 'hidden' })
    await waitForOrchRoute(page, CREATED_KEY)

    await page.locator('[data-action="entry-pick-directory"]').click()
    await picker.waitFor()
    await page.waitForFunction(() => document.querySelector('[data-directory-path]')?.getAttribute('data-directory-path') === '/repo/.chrys/workflows')
    await picker.locator('[data-directory-input]').fill('/repo/')
    await picker.locator('[data-action="directory-go"]').click()
    await page.waitForFunction(() => document.querySelector('[data-directory-path]')?.getAttribute('data-directory-path') === '/repo/')
    await picker.locator('[data-directory-confirm]').click()
    await picker.waitFor({ state: 'hidden' })

    await page.locator('[data-action="entry-new"]').click()
    await dialog.waitFor()
    assert.equal(await dialog.locator('[data-new-path]').inputValue(), '/repo/', '尾斜杠目录预填原样（去尾斜杠发生在组装时）')
    await dialog.locator('[data-new-title]').fill('尾斜杠目录')
    await dialog.locator('[data-new-id]').fill('prefill_flow')
    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create', 2)
    assert.equal(
      actions.filter(entry => entry.action === 'script.create')[1]!.scriptPath,
      '/repo/.chrys/workflows/prefill_flow.py',
      '组装去尾斜杠后补段，不产生 /repo//.chrys/workflows',
    )
  })
})

caseTest('the project save path appends .chrys/workflows only when the typed directory lacks the segment, keeping the exact segment and its deep subdirectories as-is', {
  category: 'unit',
  reason: 'Anti-nesting (product decision): a plain project directory gets the discovery suffix appended (/repo → /repo/.chrys/workflows/x.py), but a directory that already contains the adjacent .chrys/workflows segment must be kept verbatim — both the exact segment (/repo/.chrys/workflows) and a deep subdirectory under it (/repo/.chrys/workflows/sub), because an endsWith check only recognises the segment at the end and would re-append onto the subdirectory form, creating an undiscoverable double-segment directory. Each state is submitted for real so the composed scriptPath is asserted from the request, not from the input box.',
}, async () => {
  await withDesigner(designerMock({ overview: fullOverview() }), async (page, actions) => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()
    const states = [
      ['/repo', '/repo/.chrys/workflows/anti_nest.py'],
      ['/repo/.chrys/workflows', '/repo/.chrys/workflows/anti_nest.py'],
      ['/repo/.chrys/workflows/sub', '/repo/.chrys/workflows/sub/anti_nest.py'],
    ] as const
    for (const [index, [typed, expected]] of states.entries()) {
      await page.locator('[data-action="entry-new"]').click()
      const dialog = page.locator('[data-dialog="new-workflow"]')
      await dialog.waitFor()
      await dialog.locator('[data-new-title]').fill('防嵌套探针')
      await dialog.locator('[data-new-id]').fill('anti_nest')
      await dialog.locator('[data-action="new-scope-project"]').click()
      await dialog.locator('[data-new-path]').fill(typed)
      await dialog.locator('[data-new-submit]').click()
      await waitForAction(actions, 'script.create', index + 1)
      assert.equal(
        actions.filter(entry => entry.action === 'script.create')[index]!.scriptPath,
        expected,
        `项目级输入 ${typed} 的组装结果必须是 ${expected}（防嵌套：含段即原样）`,
      )
      await dialog.waitFor({ state: 'hidden' })
    }
    assert.equal(actions.filter(entry => entry.action === 'script.create').length, 3, '三态各发一次创建请求')
  })
})

caseTest('a project path whose written segment resolves outside the discovery roots is refused with the engine discovery message and no confirmation, then a legal project directory creates', {
  category: 'unit',
  reason: 'Hard gate (product decision): the compose keeps the segment as written (WYSIWYG — 含段即原样), but the gate normalises first, so a typed project path that contains .chrys/workflows yet resolves outside it (a traversal form) still lands where workflow list and the TUI can never see the file. The first submit must come back rejected and the dialog shows the exact refusal (引擎发现不了 → 两个合法位置 → 请另选位置) as a plain error — the confirmation flow is reserved for overwrite, so the confirm note must not appear, the submit stays 创建 and no second click is offered; the dialog stays open so the location can be fixed. Changing to a plain project directory then composes onto the discovery root, creates silently (no confirmOverwrite) and hands the route to the orchestrator page.',
}, async () => {
  await withDesigner(designerMock({ overview: fullOverview(), simulateDiscoveryRefusal: true }), async (page, actions) => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()
    await page.locator('[data-action="entry-new"]').click()
    const dialog = page.locator('[data-dialog="new-workflow"]')
    await dialog.waitFor()
    await dialog.locator('[data-new-title]').fill('隐蔽位置')
    await dialog.locator('[data-new-id]').fill('hidden_flow')
    await dialog.locator('[data-action="new-scope-project"]').click()
    await dialog.locator('[data-new-path]').fill('/repo/.chrys/workflows/../../app')

    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create')
    const first = actions.find(entry => entry.action === 'script.create')!
    assert.equal(first.scriptPath, '/repo/.chrys/workflows/../../app/hidden_flow.py')
    assert.equal('confirmOverwrite' in first, false, '首次提交不带确认标记（穿越形态永远不会有）')
    await dialog.locator('[data-new-error]').waitFor()
    const error = String(await dialog.locator('[data-new-error]').textContent())
    assert.ok(error.startsWith('引擎发现不了'), `失败消息带「引擎发现不了」的口径（got ${error}）`)
    assert.ok(error.includes(`${GLOBAL_DISCOVERY_DIR} 或 <项目目录>${sep}.chrys${sep}workflows`), `两个合法位置都入文（got ${error}）`)
    assert.ok(error.endsWith('请另选位置。'), `以「请另选位置」收尾（got ${error}）`)
    assert.equal(await dialog.locator('[data-new-confirm]').isVisible(), false, '硬拒绝不进确认流：confirmNote 不出现')
    await assertLocatorText(dialog.locator('[data-new-submit]'), '创建', '按钮保持「创建」（确认态只属于覆盖）')
    assert.equal(await dialog.isVisible(), true, '弹窗保留：改位置后还能继续')

    await dialog.locator('[data-new-path]').fill('/repo')
    await assertLocatorText(dialog.locator('[data-new-error]'), error, 'typing a different target must retain a real backend refusal until it is explicitly submitted again')
    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create', 2)
    const second = actions.filter(entry => entry.action === 'script.create')[1]!
    assert.equal('confirmOverwrite' in second, false, '合法位置无需任何确认')
    assert.equal(second.scriptPath, '/repo/.chrys/workflows/hidden_flow.py')
    await waitForOrchRoute(page, CREATED_KEY)
  })
})

caseTest('an occupied save location asks for a second 覆盖创建 click and any input change resets the confirmation', {
  category: 'unit',
  reason: 'D79 forbids silently overwriting an occupied save location: the first create returns needsConfirmation with the consequences, the dialog shows them plus 确认请再点一次「覆盖创建」 and renames the submit button, and only the second click may carry confirmOverwrite:true. The confirmation is about one exact target, so any input change (title/id/project directory) must void it — the next submit is a new target and goes out without confirmOverwrite to be confirmed anew.',
}, async () => {
  const occupiedMessage = '目标文件已存在（/repo/flows/.chrys/workflows/new_flow.py）：它不在插件的注册表里（可能是手写脚本或残留文件），继续创建将覆盖其内容。'
  let creates = 0
  await withDesigner(designerMock({
    overview: fullOverview(),
    overrides: {
      'script.create': body => {
        creates += 1
        if (body.confirmOverwrite === true) {
          return {
            body: {
              created: true,
              entry: entryOf({ key: CREATED_KEY, title: String(body.title), workflowId: String(body.workflowId), path: String(body.scriptPath) }),
            },
          }
        }
        return { body: { created: false, needsConfirmation: { message: occupiedMessage } } }
      },
    },
  }), async (page, actions) => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()
    await page.locator('[data-action="entry-new"]').click()
    const dialog = page.locator('[data-dialog="new-workflow"]')
    await dialog.waitFor()
    await dialog.locator('[data-new-title]').fill('新流程')
    await dialog.locator('[data-new-id]').fill('new_flow')
    await dialog.locator('[data-action="new-scope-project"]').click()
    await dialog.locator('[data-new-path]').fill('/repo/flows')

    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create')
    assert.equal(creates, 1)
    assert.equal('confirmOverwrite' in (actions.find(entry => entry.action === 'script.create') ?? {}), false)
    await dialog.locator('[data-new-confirm]').waitFor()
    assert.equal(await dialog.locator('[data-new-confirm]').isVisible(), true, '后果说明随 needsConfirmation 显示')
    const confirmNote = String(await dialog.locator('[data-new-confirm]').textContent())
    assert.ok(confirmNote.includes(occupiedMessage), `确认说明带 business 的后果原文（got ${confirmNote}）`)
    assert.match(confirmNote, /确认请再点一次「覆盖创建」。/)
    await assertLocatorText(dialog.locator('[data-new-submit]'), '覆盖创建', '提交按钮进入覆盖确认态')
    assert.equal(await dialog.isVisible(), true, '未确认前弹窗不关')

    await dialog.locator('[data-new-id]').fill('other_flow')
    await dialog.locator('[data-new-confirm]').waitFor({ state: 'hidden' })
    assert.equal(await dialog.locator('[data-new-confirm]').isVisible(), false, '确认后改输入：confirmNote 隐藏')
    await assertLocatorText(dialog.locator('[data-new-submit]'), '创建', '按钮回到「创建」')

    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create', 2)
    const second = actions.filter(entry => entry.action === 'script.create')[1]!
    assert.equal(second.confirmOverwrite, undefined, '重置后的提交不得沿用旧确认')
    assert.equal(second.workflowId, 'other_flow', '新提交指向改过的 id')
    assert.equal(second.scriptPath, '/repo/flows/.chrys/workflows/other_flow.py', '项目级目录组装含 `.chrys/workflows` 后缀')
    await dialog.locator('[data-new-confirm]').waitFor()
    await assertLocatorText(dialog.locator('[data-new-submit]'), '覆盖创建')

    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create', 3)
    const confirmed = actions.filter(entry => entry.action === 'script.create')[2]!
    assert.equal(confirmed.confirmOverwrite, true, '第二次点「覆盖创建」才带 confirmOverwrite')
    assert.equal(confirmed.workflowId, 'other_flow')
    await waitForOrchRoute(page, CREATED_KEY)
  })
})

caseTest('a late needsConfirmation response for a re-typed target is dropped instead of arming the overwrite button', {
  category: 'unit',
  reason: 'Review P1: the occupancy confirmation must bind to the target that was submitted, not to the dialog state at response time. Gate the first create answer, re-type the save location while it is in flight, then release it: the stale needsConfirmation for the old target must be silently dropped (no confirm note, the button stays 创建) so the next submit against the new target carries no confirmOverwrite and its occupancy is checked anew.',
}, async () => {
  let creates = 0
  let releaseFirst!: (body: Record<string, unknown>) => void
  const gate = new Promise<Record<string, unknown>>(resolve => { releaseFirst = resolve })
  await withDesigner(designerMock({
    overview: fullOverview(),
    overrides: {
      'script.create': async body => {
        creates += 1
        if (creates === 1) {
          const answered = await gate
          return { body: { created: false, needsConfirmation: { message: String(answered.message) } } }
        }
        return {
          body: {
            created: true,
            entry: entryOf({ key: CREATED_KEY, title: String(body.title), workflowId: String(body.workflowId), path: String(body.scriptPath) }),
          },
        }
      },
    },
  }), async (page, actions) => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()
    await page.locator('[data-action="entry-new"]').click()
    const dialog = page.locator('[data-dialog="new-workflow"]')
    await dialog.waitFor()
    await dialog.locator('[data-new-title]').fill('迟到响应')
    await dialog.locator('[data-new-id]').fill('late_flow')
    await dialog.locator('[data-action="new-scope-project"]').click()
    await dialog.locator('[data-new-path]').fill('/repo/dir-a')

    const createRead = await observeBrowserReads(page, { action: 'script.create' })
    const staleCreate = page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON()?.action === 'script.create')
    await dialog.locator('[data-new-submit]').click()
    await dialog.locator('[data-new-path]').fill('/repo/dir-b')

    releaseFirst({ message: '该路径已是工作流「占位甲」的保存位置（/repo/dir-a/.chrys/workflows/late_flow.py）：继续创建将取代它。' })
    await waitForAction(actions, 'script.create')
    await staleCreate
    await dialog.locator('[data-new-confirm]').waitFor({ state: 'hidden' })
    await createRead()
    await dialog.locator('[data-new-submit]:enabled').waitFor()
    assert.equal(await dialog.locator('[data-new-confirm]').isVisible(), false, '迟到响应不写确认态')
    await assertLocatorText(dialog.locator('[data-new-submit]'), '创建', '按钮不进入覆盖确认态')

    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create', 2)
    const second = actions.filter(entry => entry.action === 'script.create')[1]!
    assert.equal(second.confirmOverwrite, undefined, '对改选后目标的提交不得携带旧确认')
    assert.equal(second.scriptPath, '/repo/dir-b/.chrys/workflows/late_flow.py')
    await waitForOrchRoute(page, CREATED_KEY)
  })
})

caseTest('re-picking the save location through the directory picker resets the overwrite confirmation (a programmatic fill fires no input event)', {
  category: 'unit',
  reason: 'Review P1: the directory-picker backfill writes pathInput.value programmatically, and programmatic assignment dispatches no input event — the typed-input reset case cannot cover it. Without an explicit reset the confirmation earned for directory A rides along to the re-picked directory B, the create goes out with confirmOverwrite and the backend skips its occupancy check, silently overwriting whatever lives under B. The assertion chain mirrors the review path: the first create against A answers needsConfirmation and the dialog shows the confirm note with the button renamed 覆盖创建; picking B through the picker must hide the note and restore the 创建 button; the next submit then targets B/<id>.py without confirmOverwrite (occupancy is re-checked for the new target) and a created answer hands the route to the orchestrator page.',
}, async () => {
  const DIR_A = '/home/dir-a'
  const DIR_B = '/home/dir-b'
  const occupiedA = '该路径已是工作流「占位甲」的保存位置（/home/dir-a/.chrys/workflows/new_flow.py）：继续创建将取代它。'
  const listings = new Map<string, DirectoryListing>([
    ['/home', { path: '/home', parent: null, directories: [{ name: 'dir-a', path: DIR_A }, { name: 'dir-b', path: DIR_B }], truncated: false }],
    [DIR_A, { path: DIR_A, parent: '/home', directories: [], truncated: false }],
    [DIR_B, { path: DIR_B, parent: '/home', directories: [], truncated: false }],
  ])
  let creates = 0
  await withDesigner(designerMock({
    overview: fullOverview(),
    overrides: {
      'directory.list': body => ({ body: listings.get(String(body.path ?? '/home'))! }),
      'script.create': body => {
        creates += 1
        if (creates === 1) return { body: { created: false, needsConfirmation: { message: occupiedA } } }
        return {
          body: {
            created: true,
            entry: entryOf({ key: CREATED_KEY, title: String(body.title), workflowId: String(body.workflowId), path: String(body.scriptPath) }),
          },
        }
      },
    },
  }), async (page, actions) => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()
    await page.locator('[data-action="entry-new"]').click()
    const dialog = page.locator('[data-dialog="new-workflow"]')
    await dialog.waitFor()
    await dialog.locator('[data-new-title]').fill('新流程')
    await dialog.locator('[data-new-id]').fill('new_flow')
    await dialog.locator('[data-action="new-scope-project"]').click()
    await dialog.locator('[data-new-path]').fill(DIR_A)

    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create')
    assert.equal(creates, 1)
    assert.equal('confirmOverwrite' in (actions.find(entry => entry.action === 'script.create') ?? {}), false)
    await dialog.locator('[data-new-confirm]').waitFor()
    assert.equal(await dialog.locator('[data-new-confirm]').isVisible(), true, '对目录 A 的占用确认显示出来')
    await assertLocatorTextContains(dialog.locator('[data-new-confirm]'), occupiedA, '确认说明带 A 的占用后果')
    await assertLocatorText(dialog.locator('[data-new-submit]'), '覆盖创建')

    await dialog.locator('[data-action="new-path-pick"]').click()
    const picker = page.locator('[data-dialog="directory"]')
    await picker.waitFor()
    await page.waitForFunction(path => document.querySelector('[data-directory-path]')?.getAttribute('data-directory-path') === path, DIR_A)
    await page.locator('[data-action="directory-up"]').click()
    await page.waitForFunction(path => document.querySelector('[data-directory-path]')?.getAttribute('data-directory-path') === path, '/home')
    await page.locator(`[data-action="directory-enter"][data-path="${DIR_B}"]`).click()
    await page.waitForFunction(path => document.querySelector('[data-directory-path]')?.getAttribute('data-directory-path') === path, DIR_B)
    await picker.locator('[data-directory-confirm]').click()
    await picker.waitFor({ state: 'hidden' })

    assert.equal(await dialog.locator('[data-new-path]').inputValue(), DIR_B)
    await dialog.locator('[data-new-confirm]').waitFor({ state: 'hidden' })
    assert.equal(await dialog.locator('[data-new-confirm]').isVisible(), false, '改选目录（程序赋值回填）后 confirmNote 重新隐藏')
    await assertLocatorText(dialog.locator('[data-new-submit]'), '创建', '按钮文本回到「创建」')

    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create', 2)
    const second = actions.filter(entry => entry.action === 'script.create')[1]!
    assert.equal(second.scriptPath, `${DIR_B}/.chrys/workflows/new_flow.py`)
    assert.equal('confirmOverwrite' in second, false, '对目录 B 的提交不得沿用对 A 的覆盖确认')
    await waitForOrchRoute(page, CREATED_KEY)
  })
})

caseTest('switching the scope resets an armed overwrite confirmation so the next submit carries no confirmOverwrite', {
  category: 'unit',
  reason: 'The occupancy confirmation binds to one exact target, and the scope is part of the target (it selects which directory the path is composed from): switching 全局 ↔ 项目级 must therefore void the confirmation just like re-typing an input — the confirm note hides, the button returns to 创建, and the next submit goes out without confirmOverwrite so the new target\'s occupancy is checked anew. The chain here arms the confirmation in the global scope (zero path input), switches to 项目级, then submits against a project path: the second create must carry no confirmOverwrite and compose the composed project path, and the fresh needsConfirmation that comes back must name the new target.',
}, async () => {
  let creates = 0
  await withDesigner(designerMock({
    overview: fullOverview(),
    overrides: {
      'script.create': body => {
        creates += 1
        if (body.confirmOverwrite === true) {
          return {
            body: {
              created: true,
              entry: entryOf({ key: CREATED_KEY, title: String(body.title), workflowId: String(body.workflowId), path: String(body.scriptPath) }),
            },
          }
        }
        return { body: { created: false, needsConfirmation: { message: `目标文件已存在（${String(body.scriptPath)}）：继续创建将覆盖其内容。` } } }
      },
    },
  }), async (page, actions) => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()
    await page.locator('[data-action="entry-new"]').click()
    const dialog = page.locator('[data-dialog="new-workflow"]')
    await dialog.waitFor()
    await dialog.locator('[data-new-title]').fill('作用域切换')
    await dialog.locator('[data-new-id]').fill('scope_reset')

    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create')
    assert.equal(creates, 1)
    const first = actions.find(entry => entry.action === 'script.create')!
    assert.equal(first.scriptPath, `${GLOBAL_DISCOVERY_DIR}/scope_reset.py`, '确认前的目标在全局作用域组装')
    assert.equal('confirmOverwrite' in first, false)
    await dialog.locator('[data-new-confirm]').waitFor()
    assert.equal(await dialog.locator('[data-new-confirm]').isVisible(), true, '对全局目标的占用确认显示出来')
    await assertLocatorTextContains(dialog.locator('[data-new-confirm]'), `${GLOBAL_DISCOVERY_DIR}/scope_reset.py`, '确认说明点名全局路径')
    await assertLocatorText(dialog.locator('[data-new-submit]'), '覆盖创建')

    await dialog.locator('[data-action="new-scope-project"]').click()
    await dialog.locator('[data-new-confirm]').waitFor({ state: 'hidden' })
    assert.equal(await dialog.locator('[data-new-confirm]').isVisible(), false, '切换作用域后 confirmNote 隐藏')
    await assertLocatorText(dialog.locator('[data-new-submit]'), '创建', '按钮回到「创建」')

    await dialog.locator('[data-new-path]').fill('/repo')
    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create', 2)
    const second = actions.filter(entry => entry.action === 'script.create')[1]!
    assert.equal('confirmOverwrite' in second, false, '切作用域后的提交不得沿用旧确认')
    assert.equal(second.scriptPath, '/repo/.chrys/workflows/scope_reset.py', '新目标按项目级组装')

    await dialog.locator('[data-new-confirm]').waitFor()
    await assertLocatorTextContains(dialog.locator('[data-new-confirm]'), '/repo/.chrys/workflows/scope_reset.py', '重新确认的后果点名新作用域的目标')
    await assertLocatorText(dialog.locator('[data-new-submit]'), '覆盖创建')
  })
})

caseTest('a refreshed overview that changes the global directory voids an armed overwrite confirmation', {
  category: 'unit',
  reason: 'Review P1 (overview variant): scripts.overview re-resolves the engine per request, so a refresh sent before the dialog opened can land after the occupancy confirmation was armed, carrying a different globalWorkflowsDirectory (the engine instance was redirected). The armed confirmation belongs to the old directory\'s target: it must be voided like any input change (confirm note hidden, button back to 创建) and the 保存到 destination note must re-render from the fresh overview, so the dialog never offers the old directory\'s confirmation for the new directory\'s target.',
}, async () => {
  const REDIRECTED_DIR = '/engine-homes/one/.chrys/workflows'
  let overviews = 0
  let releaseRedirect!: (overview: ScriptsOverview) => void
  const redirected = new Promise<ScriptsOverview>(resolve => { releaseRedirect = resolve })
  await withDesigner(designerMock({
    overview: fullOverview(),
    overrides: {
      'scripts.overview': async () => {
        overviews += 1
        return { body: overviews === 1 ? fullOverview() : await redirected }
      },
      'script.create': body => {
        if (body.confirmOverwrite === true) {
          return { body: { created: true, entry: entryOf({ key: CREATED_KEY, title: String(body.title), workflowId: String(body.workflowId), path: String(body.scriptPath) }) } }
        }
        return { body: { created: false, needsConfirmation: { message: `目标文件已存在（${String(body.scriptPath)}）：继续创建将覆盖其内容。` } } }
      },
    },
  }), async (page, actions) => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()
    await page.locator('[data-action="entry-refresh"]').click()
    await page.locator('[data-action="entry-new"]').click()
    const dialog = page.locator('[data-dialog="new-workflow"]')
    await dialog.waitFor()
    await dialog.locator('[data-new-title]').fill('总览换目录')
    await dialog.locator('[data-new-id]').fill('redirected_flow')

    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create')
    await dialog.locator('[data-new-confirm]').waitFor()
    await assertLocatorTextContains(dialog.locator('[data-new-confirm]'), `${GLOBAL_DISCOVERY_DIR}/redirected_flow.py`, '确认说明点名 A 的路径')
    await assertLocatorText(dialog.locator('[data-new-submit]'), '覆盖创建')
    await assertLocatorTextContains(dialog.locator('[data-new-global-note]'), GLOBAL_DISCOVERY_DIR, '去向提示显示 A')

    releaseRedirect({ ...fullOverview(), globalWorkflowsDirectory: REDIRECTED_DIR })
    await page.locator('[data-entry-busy]').waitFor({ state: 'hidden' })
    await dialog.locator('[data-new-confirm]').waitFor({ state: 'hidden' })
    await assertLocatorText(dialog.locator('[data-new-submit]'), '创建', '目录已换：对 A 的确认作废，按钮回「创建」')
    const note = String(await dialog.locator('[data-new-global-note]').textContent())
    assert.ok(note.includes(REDIRECTED_DIR), `去向提示按新总览刷新为 B（got ${note}）`)
  })
})

caseTest('an overwrite confirmation earned for the old global directory is never carried onto the redirected one', {
  category: 'unit',
  reason: 'Review P1 (hard request contract): the second click of 覆盖创建 re-composes the save path from the CURRENT overview, so a refreshed overview that changed globalWorkflowsDirectory after the confirmation was armed would send the new directory\'s path with the old directory\'s confirmOverwrite — the store then skips both occupancy checks and overwrites whatever lives under the new directory. The confirmation must bind to the target fingerprint: a changed directory is a new target, its create goes out without confirmOverwrite (occupancy checked anew), and only the confirmation re-earned for the new directory may carry confirmOverwrite:true.',
}, async () => {
  const REDIRECTED_DIR = '/engine-homes/one/.chrys/workflows'
  let overviews = 0
  let releaseRedirect!: (overview: ScriptsOverview) => void
  const redirected = new Promise<ScriptsOverview>(resolve => { releaseRedirect = resolve })
  await withDesigner(designerMock({
    overview: fullOverview(),
    overrides: {
      'scripts.overview': async () => {
        overviews += 1
        return { body: overviews === 1 ? fullOverview() : await redirected }
      },
      'script.create': body => {
        if (body.confirmOverwrite === true) {
          return { body: { created: true, entry: entryOf({ key: CREATED_KEY, title: String(body.title), workflowId: String(body.workflowId), path: String(body.scriptPath) }) } }
        }
        return { body: { created: false, needsConfirmation: { message: `目标文件已存在（${String(body.scriptPath)}）：继续创建将覆盖其内容。` } } }
      },
    },
  }), async (page, actions) => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()
    await page.locator('[data-action="entry-refresh"]').click()
    await page.locator('[data-action="entry-new"]').click()
    const dialog = page.locator('[data-dialog="new-workflow"]')
    await dialog.waitFor()
    await dialog.locator('[data-new-title]').fill('跨目录确认')
    await dialog.locator('[data-new-id]').fill('cross_dir_flow')

    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create')
    await dialog.locator('[data-new-confirm]').waitFor()
    await assertLocatorText(dialog.locator('[data-new-submit]'), '覆盖创建')

    releaseRedirect({ ...fullOverview(), globalWorkflowsDirectory: REDIRECTED_DIR })
    await page.locator('[data-entry-busy]').waitFor({ state: 'hidden' })
    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create', 2)
    const second = actions.filter(entry => entry.action === 'script.create')[1]!
    assert.equal(second.scriptPath, `${REDIRECTED_DIR}/cross_dir_flow.py`, '提交指向最新总览的目录 B')
    assert.equal(second.confirmOverwrite, undefined, '对 B 的提交不得携带对 A 的覆盖确认（B 的占用检测要重新走）')

    await dialog.locator('[data-new-confirm]').waitFor()
    await assertLocatorTextContains(dialog.locator('[data-new-confirm]'), `${REDIRECTED_DIR}/cross_dir_flow.py`, '重新确认的后果点名 B 的路径')
    await dialog.locator('[data-new-submit]').click()
    await waitForAction(actions, 'script.create', 3)
    const third = actions.filter(entry => entry.action === 'script.create')[2]!
    assert.equal(third.scriptPath, `${REDIRECTED_DIR}/cross_dir_flow.py`)
    assert.equal(third.confirmOverwrite, true, '对 B 重新确认后才携带 confirmOverwrite')
    await waitForOrchRoute(page, CREATED_KEY)
  })
})


caseTest('the delete dialog states the consequences and cancelling keeps the entry without a request', {
  category: 'unit',
  reason: 'D80 deletion destroys the registry entry, the target file and the working copy for good, so it must never fire on a stray click: the row button opens a confirmation whose message names the exact victim (title and save path) plus what gets destroyed (working copy and the plugin-side session reference — the engine-side conversation records stay under the engine session root and are the engine\'s to manage, not this plugin\'s, 不可恢复), calls out unsaved orchestration changes when they exist, and 取消 closes the dialog with the entry intact and no script.delete sent.',
}, async () => {
  await withDesigner(designerMock({ overview: fullOverview() }), async (page, actions) => {
    const row = page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`)
    await row.waitFor()
    await row.locator('.wd-entry-delete').click()
    const dialog = page.locator('[data-dialog="delete-workflow"]')
    await dialog.waitFor()
    const message = String(await dialog.locator('[data-delete-message]').textContent())
    assert.ok(message.includes('「需求评审」'), `message names the victim title (got ${message})`)
    assert.ok(message.includes(GLOBAL_SCRIPT_PATH), `message carries the save path (got ${message})`)
    assert.ok(message.includes('插件对编排会话的引用'), `message states the plugin-side scope honestly (got ${message})`)
    assert.ok(message.includes('引擎侧的会话记录不归本插件管理'), `message says the engine-side records are out of scope (got ${message})`)
    assert.ok(message.includes('不可恢复'), `message states the irreversibility (got ${message})`)
    assert.ok(!message.includes('编排对话历史'), `message must not over-promise clearing the engine-side conversation history (got ${message})`)
    assert.equal(await dialog.locator('[data-delete-unsaved]').isVisible(), true, '这条目有未保存改动：特别警告可见')

    await dialog.locator('[data-action="delete-cancel"]').click()
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(await row.isVisible(), true, '取消后条目还在')
    assert.equal(await page.locator('.wd-entry-item').count(), 4, '没有条目被删掉')
    assert.equal(actions.some(entry => entry.action === 'script.delete'), false, '取消不发 script.delete')
  })
})

caseTest('confirming the deletion posts script.delete under the key, refetches the overview and the row disappears', {
  category: 'unit',
  reason: 'D80 makes deletion real: the confirm button must send script.delete { key } exactly (business refuses a streaming session and clears the entry, the target file and the chat directory), and the panel must not fake the removal locally — it refetches scripts.overview (forced) and lets the refreshed snapshot drop the row, so a stale local list can never keep a deleted workflow on screen as a ghost. A clean entry shows no unsaved-changes warning in the dialog.',
}, async () => {
  let overview = fullOverview()
  await withDesigner(designerMock({
    overview: () => overview,
    overrides: {
      'script.delete': body => {
        overview = { engine: { available: true }, globalWorkflowsDirectory: GLOBAL_DISCOVERY_DIR, entries: overview.entries.filter(entry => entry.key !== body.key) }
        return { body: { deleted: true } }
      },
    },
  }), async (page, actions) => {
    const row = page.locator('.wd-entry-item[data-entry-key="2222222222222222"]')
    await row.waitFor()
    await row.locator('.wd-entry-delete').click()
    const dialog = page.locator('[data-dialog="delete-workflow"]')
    await dialog.waitFor()
    const message = String(await dialog.locator('[data-delete-message]').textContent())
    assert.ok(message.includes('「项目导览」') && message.includes(PROJECT_SCRIPT_PATH), `message names this victim (got ${message})`)
    assert.equal(await dialog.locator('[data-delete-unsaved]').isVisible(), false, '没有未保存改动时不显示特别警告')

    await dialog.locator('[data-action="delete-confirm"]').click()
    await waitForAction(actions, 'script.delete')
    assert.deepEqual(actions.find(entry => entry.action === 'script.delete'), { action: 'script.delete', key: '2222222222222222' })
    await waitForAction(actions, 'scripts.overview', 2)
    await dialog.waitFor({ state: 'hidden' })
    await row.waitFor({ state: 'detached' })
    assert.equal(await page.locator('.wd-entry-item').count(), 3, '刷新后的总览里被删条目消失，其余条目照常渲染')
  })
})

caseTest('the delete request for a discovered-but-unentered row carries the discovery facts and the confirmed delete removes it', {
  category: 'unit',
  reason: 'B1: an engine-discovered but never-entered row (entered:false — no registry record, the key is only the path digest) still offers a delete, and the row itself is the only source of the facts that make the delete possible: the request must be script.delete { key, discovered: { scriptPath, source } } taken from the very row the user clicked, so business can verify the path digest against the key and remove the target file directly. The entered-row case right above asserts the bare { action, key } shape, so together they pin the two request forms. The mock answers deleted:true and drops the row from the refreshed overview, so the confirmed delete must leave the list without it.',
}, async () => {
  const unenteredOverview = (): ScriptsOverview => ({
    engine: { available: true },
    globalWorkflowsDirectory: GLOBAL_DISCOVERY_DIR,
    entries: [
      entryOf({ key: KEY, title: '需求评审', workflowId: 'requirement_review', path: GLOBAL_SCRIPT_PATH }),
      entryOf({ key: UNENTERED_KEY, source: 'project', title: '未进入的项目脚本', workflowId: 'unentered_tour', path: UNENTERED_SCRIPT_PATH, entered: false }),
    ],
  })
  let overview = unenteredOverview()
  await withDesigner(designerMock({
    overview: () => overview,
    overrides: {
      'script.delete': body => {
        overview = { engine: { available: true }, globalWorkflowsDirectory: GLOBAL_DISCOVERY_DIR, entries: overview.entries.filter(entry => entry.key !== body.key) }
        return { body: { deleted: true } }
      },
    },
  }), async (page, actions) => {
    const row = page.locator(`.wd-entry-item[data-entry-key="${UNENTERED_KEY}"]`)
    await row.waitFor()
    assert.equal(await row.locator('.wd-entry-delete').count(), 1, '未进入的非内置行同样渲染删除按钮')
    await row.locator('.wd-entry-delete').click()
    const dialog = page.locator('[data-dialog="delete-workflow"]')
    await dialog.waitFor()
    const message = String(await dialog.locator('[data-delete-message]').textContent())
    assert.ok(message.includes('「未进入的项目脚本」') && message.includes(UNENTERED_SCRIPT_PATH), `message names the discovered victim (got ${message})`)

    await dialog.locator('[data-action="delete-confirm"]').click()
    await waitForAction(actions, 'script.delete')
    assert.deepEqual(
      actions.find(entry => entry.action === 'script.delete'),
      { action: 'script.delete', key: UNENTERED_KEY, discovered: { scriptPath: UNENTERED_SCRIPT_PATH, source: 'project' } },
      '未进入行的删除请求携带发现事实（business 靠它校验路径摘要＝键并直接删目标文件）',
    )
    await waitForAction(actions, 'scripts.overview', 2)
    await dialog.waitFor({ state: 'hidden' })
    await row.waitFor({ state: 'detached' })
    assert.equal(await page.locator('.wd-entry-item').count(), 1, '刷新后的总览里未进入条目消失，已进入条目照常渲染')
  })
})

caseTest('a failed deletion keeps the dialog open with the reason', {
  category: 'unit',
  reason: 'script.delete can fail for an honest reason (business refuses while the orchestration session is streaming a turn). The panel must neither pretend the deletion happened nor strand the user: the dialog comes back with the exact reason on [data-delete-error], and the entry stays in the list — the user sees the workflow is still there and why it could not be removed.',
}, async () => {
  const handler = designerMock({
    overview: fullOverview(),
    overrides: {
      'script.delete': () => ({ status: 409, body: { error: '这个工作流的编排会话正在执行回合：请等回合结束后再删除。' } }),
    },
  })
  await withDesigner(handler, async (page, actions) => {
    const row = page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`)
    await row.waitFor()
    await row.locator('.wd-entry-delete').click()
    const dialog = page.locator('[data-dialog="delete-workflow"]')
    await dialog.waitFor()
    await dialog.locator('[data-action="delete-confirm"]').click()
    await waitForAction(actions, 'script.delete')
    await dialog.locator('[data-delete-error]').waitFor()
    assert.equal(await dialog.isVisible(), true, '删除失败弹窗保留')
    await assertLocatorText(dialog.locator('[data-delete-error]'), /正在执行回合/)
    assert.equal(await row.isVisible(), true, '条目还在列表里')
  })
})


caseTest('选择项目目录 lists directories, refetches the overview with the directory and names the project group', {
  category: 'unit',
  reason: 'Project scripts are discovered per repository: picking a directory must list it through directory.list (the first listing has no path — the business picks the start), and confirming the choice must refetch scripts.overview with directory so the project group is scoped. The chosen repository itself now lives on the toolbar directory tag (§5.6) — the group header keeps the fixed 项目 label instead of repeating the path, and the tag shows the path in full for a short directory.',
}, async () => {
  const listings = new Map<string, DirectoryListing>([
    ['/home', { path: '/home', parent: null, directories: [{ name: 'repo', path: '/repo' }], truncated: false }],
    ['/repo', { path: '/repo', parent: '/home', directories: [], truncated: false }],
  ])
  await withDesigner(designerMock({
    overview: fullOverview(),
    overrides: {
      'directory.list': body => ({ body: listings.get(String(body.path ?? '/home'))! }),
      'scripts.overview': body => ({
        body: {
          engine: { available: true },
          globalWorkflowsDirectory: GLOBAL_DISCOVERY_DIR,
          entries: [
            entryOf({ key: KEY, title: '需求评审', workflowId: 'requirement_review', path: GLOBAL_SCRIPT_PATH }),
            ...(body.directory === undefined ? [] : [entryOf({ key: KEY2, source: 'project', title: '项目导览', workflowId: 'project_tour', path: PROJECT_SCRIPT_PATH })]),
          ],
        },
      }),
    },
  }), async (page, actions) => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()
    await page.locator('[data-action="entry-pick-directory"]').click()
    const picker = page.locator('[data-dialog="directory"]')
    await picker.waitFor()
    await page.waitForFunction(() => document.querySelector('[data-directory-path]')?.getAttribute('data-directory-path') === '/home')

    await page.locator('[data-action="directory-enter"][data-path="/repo"]').click()
    await page.waitForFunction(() => document.querySelector('[data-directory-path]')?.getAttribute('data-directory-path') === '/repo')
    await picker.locator('[data-directory-confirm]').click()
    await picker.waitFor({ state: 'hidden' })

    await page.locator(`.wd-entry-item[data-entry-key="${KEY2}"]`).waitFor()
    const overviews = actions.filter(entry => entry.action === 'scripts.overview')
    assert.deepEqual(
      overviews.map(entry => entry.directory),
      [undefined, '/repo'],
      'the first overview lists global+builtin only; the confirmed pick refetches with the directory',
    )
    const projectHeader = page.locator("[data-entry-group='project'] > header h3")
    await assertLocatorText(projectHeader, '项目', '分组标题保持固定文案；所选目录由工具栏标签展示')
    const directory = page.locator('[data-entry-directory]')
    assert.equal(await directory.evaluate(node => (node as HTMLElement).hidden), false, '选了目录后目录标签可见')
    await assertLocatorText(directory, '当前项目目录：/repo', '字段名前缀 + 短路径原样展示（不省略）')
    assert.equal(await directory.getAttribute('title'), '/repo')
    assert.deepEqual(
      await page.evaluate(() => ({
        afterBusy: document.querySelector('[data-entry-directory]')!.previousElementSibling === document.querySelector('[data-entry-busy]'),
        busyAfterEngine: document.querySelector('[data-entry-busy]')!.previousElementSibling === document.querySelector('[data-entry-engine]'),
        beforeSpacer: document.querySelector('[data-entry-directory]')!.nextElementSibling === document.querySelector("[data-view='entry'] .wd-spacer"),
      })),
      { afterBusy: true, busyAfterEngine: true, beforeSpacer: true },
      '工具栏徽章顺序：引擎 → 正在刷新（busy） → 项目目录，目录标签之后是 spacer',
    )
  })
})

caseTest('the directory tag middle-ellipsizes a long path while the title keeps it in full', {
  category: 'unit',
  reason: 'CSS can only ellipsize the tail, but a directory path carries meaning at both ends (leading hierarchy, trailing repo name): a too-long path must be folded in the middle (head kept, … inserted, tail kept) within a bounded length, and the full path must remain available on the title so the elided middle is one hover away.',
}, async () => {
  const longDirectory = '/home/user/workspaces/teams-client-monorepo/packages/entry-view/repo'
  const listings = new Map<string, DirectoryListing>([
    ['/home', { path: '/home', parent: null, directories: [{ name: 'repo', path: longDirectory }], truncated: false }],
    [longDirectory, { path: longDirectory, parent: '/home', directories: [], truncated: false }],
  ])
  await withDesigner(designerMock({
    overview: fullOverview(),
    overrides: {
      'directory.list': body => ({ body: listings.get(String(body.path ?? '/home'))! }),
      'scripts.overview': body => ({
        body: {
          engine: { available: true },
          globalWorkflowsDirectory: GLOBAL_DISCOVERY_DIR,
          entries: [
            entryOf({ key: KEY, title: '需求评审', workflowId: 'requirement_review', path: GLOBAL_SCRIPT_PATH }),
            ...(body.directory === undefined ? [] : [entryOf({ key: '4444444444444444', source: 'project', title: '项目导览', workflowId: 'project_tour', path: join(longDirectory, '.chrys', 'workflows', 'project_tour.py') })]),
          ],
        },
      }),
    },
  }), async (page, actions) => {
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()
    await page.locator('[data-action="entry-pick-directory"]').click()
    const picker = page.locator('[data-dialog="directory"]')
    await picker.waitFor()
    await page.waitForFunction(() => document.querySelector('[data-directory-path]')?.getAttribute('data-directory-path') === '/home')

    await page.locator(`[data-action="directory-enter"][data-path="${longDirectory}"]`).click()
    await page.waitForFunction(path => document.querySelector('[data-directory-path]')?.getAttribute('data-directory-path') === path, longDirectory)
    await picker.locator('[data-directory-confirm]').click()
    await picker.waitFor({ state: 'hidden' })

    await page.locator('.wd-entry-item[data-entry-key="4444444444444444"]').waitFor()
    const overviews = actions.filter(entry => entry.action === 'scripts.overview')
    assert.deepEqual(
      overviews.map(entry => entry.directory),
      [undefined, longDirectory],
      'the confirmed pick refetches the overview with the long directory',
    )
    const directory = page.locator('[data-entry-directory]')
    const label = String(await directory.textContent())
    assert.ok(label.includes('…'), `长路径的目录标签必须中间省略（got ${label}）`)
    assert.ok(label.startsWith(`当前项目目录：${longDirectory.slice(0, 29)}`), `字段名前缀后接首段目录层次（got ${label}）`)
    assert.ok(label.endsWith(longDirectory.slice(-18)), `尾段仓库名必须保留（got ${label}）`)
    assert.ok(label.length <= 49 + 7, `省略后的长度有界（前缀+路径；got ${label.length}）`)
    assert.equal(await directory.getAttribute('title'), longDirectory, 'title 保留完整路径')
  })
})


caseTest('a late scripts.overview response cannot clobber a newer snapshot', {
  category: 'unit',
  reason: 'Two forced overview fetches can overlap (every refresh re-fetches, and a deletion forces one too); the older response must be ignored so the newest snapshot wins, not whichever request happens to resolve last.',
}, async () => {
  let reads = 0
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
  const snapshot = (title: string): ScriptsOverview => ({
    engine: { available: true },
    globalWorkflowsDirectory: GLOBAL_DISCOVERY_DIR,
    entries: [entryOf({ key: KEY, title, workflowId: 'requirement_review', path: GLOBAL_SCRIPT_PATH })],
  })
  const handler = designerMock({
    overview: snapshot('新快照'),
    overrides: {
      'scripts.overview': () => {
        reads += 1
        if (reads === 1) return { body: snapshot('初始') }
        if (reads === 2) return (async () => { await firstGate; return { body: snapshot('旧快照') } })()
        return { body: snapshot('新快照') }
      },
    },
  })
  await withDesigner(handler, async page => {
    await page.locator(`[data-entry-key="${KEY}"] .wd-entry-title`).filter({ hasText: '初始' }).waitFor()

    const previousOverview = await observeBrowserReads(page, { action: 'scripts.overview' })
    const staleOverview = page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON()?.action === 'scripts.overview' && res.status() === 200)
    await page.locator('[data-action="entry-refresh"]').click()
    const deadline = Date.now() + 8_000
    while (reads < 2) {
      if (Date.now() > deadline) throw new Error('designer action scripts.overview was not observed a 2nd time')
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await page.locator('[data-action="entry-refresh"]').click()
    await page.locator(`[data-entry-key="${KEY}"] .wd-entry-title`).filter({ hasText: '新快照' }).waitFor()

    const staleResponse = page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON()?.action === 'scripts.overview')
    releaseFirst()
    await Promise.all([staleOverview, staleResponse])
    await previousOverview()
    await assertLocatorText(page.locator(`[data-entry-key="${KEY}"] .wd-entry-title`), '新快照', 'the stale response must not overwrite the newer snapshot')
    assert.equal(reads, 3)
  })
})


caseTest('a busy refresh shows a toolbar tag while the columns keep their layout', {
  category: 'unit',
  reason: 'busy 提示绝不作为跨全列的行插进分栏网格——它会与分栏行争抢隐式轨道、把各栏挤成底部小条（列表盒子大部分变成空白提示区）；刷新进行中改为工具栏引擎徽章后的 wd-tag 徽章，旧条目照常渲染不闪断，刷新完成徽章自己隐藏；初载（还没有 overview）只有列表空态「正在读取工作流…」，徽章不出现——「正在刷新」与「正在读取」语义不重叠。',
}, async () => {
  let reads = 0
  let releaseFirst!: () => void
  let releaseSecond!: () => void
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
  const secondGate = new Promise<void>(resolve => { releaseSecond = resolve })
  const handler = designerMock({
    overview: fullOverview(),
    overrides: {
      'scripts.overview': () => {
        reads += 1
        if (reads === 1) return (async () => { await firstGate; return { body: fullOverview() } })()
        if (reads === 2) return (async () => { await secondGate; return { body: fullOverview() } })()
        return { body: fullOverview() }
      },
    },
  })
  await withDesigner(handler, async page => {
    await page.waitForFunction(() => document.querySelector('[data-entry-list]')?.textContent === '正在读取工作流…')
    assert.equal(await page.evaluate(() => (document.querySelector('[data-entry-busy]') as HTMLElement | null)?.hidden), true, '初载（还没有 overview）不显示「正在刷新」徽章')
    releaseFirst()
    await page.locator(`.wd-entry-item[data-entry-key="${KEY}"]`).waitFor()

    await page.locator('[data-action="entry-refresh"]').click()
    await page.waitForFunction(() => !(document.querySelector('[data-entry-busy]') as HTMLElement | null)?.hidden)
    const busy = await page.evaluate(() => {
      const tag = document.querySelector('[data-entry-busy]') as HTMLElement
      const list = document.querySelector('[data-entry-list]') as HTMLElement
      return {
        text: tag.textContent,
        afterEngine: tag.previousElementSibling?.hasAttribute('data-entry-engine') ?? false,
        emptyRows: [...list.children].filter(child => child.classList.contains('wd-empty')).length,
        groups: list.querySelectorAll('.wd-entry-group').length,
      }
    })
    assert.equal(busy.text, '正在刷新…', '刷新进行中的提示是工具栏徽章')
    assert.ok(busy.afterEngine, '徽章跟在引擎徽章之后')
    assert.equal(busy.emptyRows, 0, 'busy 期间列表里没有跨全列的提示行（不再与分栏争抢轨道）')
    assert.equal(busy.groups, 3, '旧的三个分组照常渲染（刷新不闪断）')

    releaseSecond()
    await page.waitForFunction(() => (document.querySelector('[data-entry-busy]') as HTMLElement | null)?.hidden)
    assert.ok(true, '刷新完成后徽章自动隐藏')
  })
})


caseTest('long workflow identity badges retain room for entry titles and expose the exact identity', {
  category:'unit',reason:'Real column geometry keeps a distinguishable workflow name beside a long exact identity, while title/path and script key remain available without changing entry or delete behavior.',
}, async () => {
  const overview=fullOverview(), project=overview.entries.find(entry=>entry.source==='project')!
  project.title='E2E工作流 关键审批与交付核对';project.workflowId='e2e_wf_20261129t010849468z_b3c748d4_enterprise_review'
  await withDesigner(designerMock({overview}),async page=>{
    await page.setViewportSize({width:1200,height:800});await page.locator('#root').evaluate(element=>{element.style.width='1000px'})
    const row=page.locator(`.wd-entry-item[data-entry-key="${project.key}"]`),title=row.locator('.wd-entry-title'),badge=row.locator('.wd-entry-badges .wd-tag')
    await row.waitFor();assert.equal(await title.getAttribute('title'),project.title);assert.equal(await badge.getAttribute('title'),project.workflowId)
    const geometry=await row.evaluate(element=>({title:element.querySelector('.wd-entry-title')!.getBoundingClientRect().width,identity:element.querySelector('.wd-entry-badges')!.getBoundingClientRect().width,overflow:element.scrollWidth>element.clientWidth}))
    assert.ok(geometry.title>geometry.identity,JSON.stringify(geometry));assert.equal(geometry.overflow,false)
    assert.ok(project.path);await assertLocatorText(badge, project.workflowId);await assertLocatorText(row.locator('.wd-entry-meta small'), project.path)
  },{hostHtml:TOKENED_HOST})
})

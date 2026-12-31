// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../testing/flow-test.js'
import {
  _activeSharedBrowserForTest,
  addModuleScript,
  assertAntdOptions,
  waitForScrollEnd,
  observeBrowserReads,
  measureFrameInterval,
  closeAntdSelectDropdown,
  closeSharedBrowser,
  launchTestBrowser,
  openAntdSelectDropdown,
  openTestPage,
  selectAntdOption,
  selectAntdPopoverOption,
  visibleAntdDrawer,
  waitForAntdOverlayHidden,
  assertLocatorAttribute,
  assertLocatorChecked,
  assertLocatorCount,
  assertLocatorDisabled,
  assertLocatorEnabled,
  assertLocatorHidden,
  assertLocatorInnerText,
  assertLocatorInnerTextContains,
  assertLocatorText,
  assertLocatorTextContains,
  assertLocatorValue,
  assertLocatorVisible,
} from '../../../testing/browser.js'
import { inspectFlowSource } from '../../../testing/flow-tests.js'

caseTest('launchTestBrowser reuses one Chromium process across sessions while isolating BrowserContext state', {
  category: 'unit',
  reason: 'UI tests must share one Chromium process per test file for CI speed without leaking storage or cookies across test cases.',
  timeout: 30000,
}, async () => {
  const first = await launchTestBrowser()
  const browserA = await _activeSharedBrowserForTest()
  assert.ok(browserA && browserA.isConnected(), 'shared Chromium process must be connected after first launch')
  try {
    const page1 = await first.newPage()
    await page1.route('http://shared-browser.test/**', route => {
      assert.equal(route.request().url(), 'http://shared-browser.test/')
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<main>one</main>' })
    })
    await page1.goto('http://shared-browser.test/')
    await page1.evaluate(() => {
      localStorage.setItem('marker', 'from-session-1')
      document.cookie = 'session=one'
    })
    assert.equal(await page1.evaluate(() => localStorage.getItem('marker')), 'from-session-1')
    await page1.close()
  } finally {
    await first.close()
  }

  assert.equal(browserA.isConnected(), true, 'closing a session must not terminate the shared Chromium process')

  const second = await openTestPage({ viewport: { width: 1280, height: 720 } })
  const browserB = await _activeSharedBrowserForTest()
  assert.equal(browserB, browserA, 'subsequent sessions in the same file must reuse the exact same Browser instance')
  try {
    await second.page.route('http://shared-browser.test/**', route => {
      assert.equal(route.request().url(), 'http://shared-browser.test/')
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<main>two</main>' })
    })
    await second.page.goto('http://shared-browser.test/')
    assert.equal(await second.page.evaluate(() => localStorage.getItem('marker')), null, 'localStorage must be isolated per BrowserContext')
    assert.equal(await second.page.evaluate(() => document.cookie), '', 'cookies must be isolated per BrowserContext')
  } finally {
    await second.close()
  }

  await closeSharedBrowser()
  assert.equal(_activeSharedBrowserForTest(), undefined, 'closeSharedBrowser must clear the shared handle')
  assert.equal(browserA.isConnected(), false, 'closeSharedBrowser must terminate the shared Chromium process')
})

caseTest('shared browser route callbacks bind to the active categorized case across consecutive tests', {
  category: 'unit',
  reason: 'A second caseTest reusing the shared browser must execute page.route() callbacks in its own AsyncLocalStorage case scope.',
  timeout: 30000,
}, async () => {
  const session = await launchTestBrowser()
  try {
    const page = await session.newPage()
    await page.route('http://second-case.test/**', route => {
      assert.equal(route.request().url(), 'http://second-case.test/')
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<main>second-case</main>' })
    })
    await page.goto('http://second-case.test/')
    await assertLocatorText(page.locator('main'), 'second-case')
  } finally {
    await session.close()
  }
})

caseTest('flow-tests static guard rejects direct playwright browser launches while allowing type-only imports', {
  category: 'unit',
  reason: 'The contract check prevents new tests from reintroducing per-test chromium.launch() cold starts.',
}, () => {
  const pkg = 'playwright'
  const directImport = [
    `import { chromium, type Page } from '${pkg}'`,
    `import { caseTest } from '../../../testing/flow-test.js'`,
    `caseTest('x', { category: 'unit', reason: 'r' }, async () => { void chromium })`,
  ].join('\n')
  const directErrors = inspectFlowSource('engineering/tests/unit/sample.test.ts', directImport)
  assert.ok(directErrors.some(msg => msg.includes('engineering/testing/browser.ts')), `expected browser guard error, got: ${directErrors}`)

  const dynamicImport = [
    `import { caseTest } from '../../../testing/flow-test.js'`,
    `caseTest('x', { category: 'unit', reason: 'r' }, async () => { await import('${pkg}') })`,
  ].join('\n')
  const dynamicErrors = inspectFlowSource('engineering/tests/unit/sample.test.ts', dynamicImport)
  assert.ok(dynamicErrors.some(msg => msg.includes('engineering/testing/browser.ts')), `expected dynamic playwright guard error, got: ${dynamicErrors}`)

  const typeOnlyImport = [
    `import type { Page, Route } from '${pkg}'`,
    `import { launchTestBrowser } from '../../../testing/browser.js'`,
    `import { caseTest } from '../../../testing/flow-test.js'`,
    `caseTest('x', { category: 'unit', reason: 'r' }, async () => { void launchTestBrowser })`,
  ].join('\n')
  const typeOnlyErrors = inspectFlowSource('engineering/tests/unit/sample.test.ts', typeOnlyImport)
  assert.deepEqual(typeOnlyErrors, [])
})

caseTest('addModuleScript waits for async top-level module evaluation, cleans up its marker, and surfaces module errors immediately', {
  category: 'unit',
  reason: 'Inline <script type="module"> executes asynchronously; addModuleScript must prevent globalThis race conditions and fail fast on module evaluation errors.',
  timeout: 30000,
}, async () => {
  const session = await launchTestBrowser()
  try {
    const page = await session.newPage()
    await page.route('http://module-script.test/**', route =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<main id="root"></main>' }))
    await page.goto('http://module-script.test/')
    await addModuleScript(page, [
      'await new Promise(resolve => setTimeout(resolve, 60));',
      'globalThis.__asyncModuleReady = () => "ok";',
      '// trailing comment without newline',
    ].join('\n'))
    const result = await page.evaluate(() => ({
      value: (globalThis as unknown as { __asyncModuleReady(): string }).__asyncModuleReady(),
      leftoverMarkers: Object.keys(globalThis).filter(key => key.startsWith('__icodeModuleReady_')),
    }))
    assert.deepEqual(result, { value: 'ok', leftoverMarkers: [] })

    const errorPage = await session.newPage()
    await errorPage.route('http://module-script-error.test/**', route =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<main id="root"></main>' }))
    await errorPage.goto('http://module-script-error.test/')
    await assert.rejects(
      () => addModuleScript(errorPage, 'throw new Error("module-boom")'),
      /module-boom/,
    )
  } finally {
    await session.close()
  }
})

caseTest('flow-tests static guard rejects inline addScriptTag({ type: "module" }) while allowing classic scripts and external module URLs', {
  category: 'unit',
  reason: 'The contract check prevents new UI tests from reintroducing inline ES module injection races.',
}, () => {
  const inlineModule = [
    `import { caseTest } from '../../../testing/flow-test.js'`,
    `caseTest('x', { category: 'unit', reason: 'r' }, async () => {`,
    `  await page.addScriptTag({ type: 'module', content: 'globalThis.__x = 1;' })`,
    `})`,
  ].join('\n')
  const inlineErrors = inspectFlowSource('business/tests/integration/sample.test.ts', inlineModule)
  assert.ok(inlineErrors.some(msg => msg.includes('addModuleScript')), `expected addModuleScript guard error, got: ${inlineErrors}`)

  const allowedVariants = [
    `import { addModuleScript } from '../../../testing/browser.js'`,
    `import { caseTest } from '../../../testing/flow-test.js'`,
    `caseTest('x', { category: 'unit', reason: 'r' }, async () => {`,
    `  await addModuleScript(page, 'globalThis.__x = 1;')`,
    `  await page.addScriptTag({ content: 'window.__classic = 1;' })`,
    `  await page.addScriptTag({ type: 'module', url: '/app.js' })`,
    `})`,
  ].join('\n')
  assert.deepEqual(inspectFlowSource('business/tests/integration/sample.test.ts', allowedVariants), [])
})

caseTest('launchTestBrowser and openTestPage default to reducedMotion reduce and honor explicit no-preference override', {
  category: 'unit',
  reason: 'UI tests should disable CSS/antd motion transitions by default to avoid animation races while allowing explicit animation tests to opt out.',
  timeout: 30000,
}, async () => {
  const reducedMotionMatches = (page: Awaited<ReturnType<Awaited<ReturnType<typeof launchTestBrowser>>['newPage']>>) =>
    page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)

  const session = await launchTestBrowser()
  try {
    const defaultContext = await session.newContext()
    const defaultContextPage = await defaultContext.newPage()
    assert.equal(await reducedMotionMatches(defaultContextPage), true, 'newContext() must default to prefers-reduced-motion: reduce')

    const defaultPage = await session.newPage()
    assert.equal(await reducedMotionMatches(defaultPage), true, 'newPage() must default to prefers-reduced-motion: reduce')

    const optOutContext = await session.newContext({ reducedMotion: 'no-preference' })
    const optOutContextPage = await optOutContext.newPage()
    assert.equal(await reducedMotionMatches(optOutContextPage), false, 'newContext({ reducedMotion: "no-preference" }) must override default')

    const optOutPage = await session.newPage({ reducedMotion: 'no-preference' })
    assert.equal(await reducedMotionMatches(optOutPage), false, 'newPage({ reducedMotion: "no-preference" }) must override default')
  } finally {
    await session.close()
  }

  const defaultHandle = await openTestPage()
  try {
    assert.equal(await reducedMotionMatches(defaultHandle.page), true, 'openTestPage() must default to prefers-reduced-motion: reduce')
  } finally {
    await defaultHandle.close()
  }

  const optOutHandle = await openTestPage({ reducedMotion: 'no-preference' })
  try {
    assert.equal(await reducedMotionMatches(optOutHandle.page), false, 'openTestPage({ reducedMotion: "no-preference" }) must override default')
  } finally {
    await optOutHandle.close()
  }
})

caseTest('browser reads require matching body consumption or an explicitly allowed cancellation', {
  category: 'unit', reason: 'Response headers and unrelated requests must not release stale-response assertions.',
}, async t => {
  const handle = await openTestPage()
  t.after(() => handle.close())
  const { page } = handle
  await page.route('https://fixture.test/**', route => route.fulfill({ json: { value: 42 } }))
  await page.goto('https://fixture.test/')
  await page.evaluate(() => { (window as any).originalFetch = window.fetch })
  const unread = await observeBrowserReads(page, { action: 'held' })
  await page.evaluate(async () => {
    await (await fetch('/call', { method: 'POST', body: JSON.stringify({ action: 'other' }) })).json()
    await fetch('/call', { method: 'POST', body: JSON.stringify({ action: 'held' }) })
  })
  page.setDefaultTimeout(300)
  await assert.rejects(unread(), /Timeout/)
  page.setDefaultTimeout(5000)
  const consumed = await observeBrowserReads(page, { path: '/old', allowAbort: true }, { action: 'current' })
  const result = await page.evaluate(async () => {
    const controller = new AbortController()
    await fetch('/old', { signal: controller.signal })
    const current = await fetch('/call', { method: 'POST', body: JSON.stringify({ action: 'current' }) })
    controller.abort()
    return current.json()
  })
  await consumed()
  assert.deepEqual(result, { value: 42 })
  assert.equal(await page.evaluate(() => window.fetch === (window as any).originalFetch), true)
  assert.ok(await measureFrameInterval(page) > 0)
})

caseTest('scroll completion belongs to the armed viewport and direction, including instant jumps', {
  category: 'unit', reason: 'A child event, an opposite movement or an action failure must not satisfy a later scroll wait.',
}, async t => {
  const handle = await openTestPage()
  t.after(() => handle.close())
  const { page } = handle
  await page.setContent('<section style="height:100px;overflow:auto"><div style="height:1000px"></div></section>')
  const owner = page.locator('section')
  await waitForScrollEnd(owner, () => owner.evaluate(el => { el.scrollTop = 400 }), 'down')
  await assert.rejects(waitForScrollEnd(owner, () => owner.evaluate(el => {
    el.scrollTop = 500
    el.firstElementChild!.dispatchEvent(new Event('scrollend', { bubbles: true }))
    el.scrollTop = 300
  }), 'down', 500), /Timeout/)
  await assert.rejects(waitForScrollEnd(owner, async () => { throw new Error('action failed') }, 'up'), /action failed/)
  await waitForScrollEnd(owner, () => owner.evaluate(el => el.scrollTo({ top: 0, behavior: 'smooth' })), 'up')
  assert.equal(await owner.evaluate(el => el.scrollTop), 0)
})

caseTest('option assertions compare complete scoped lists, preserving order and duplicates', {
  category: 'unit', reason: 'Filtered entries can replace the initial dropdown content after input.',
}, async t => {
  const handle = await openTestPage()
  t.after(() => handle.close())
  const { page } = handle
  await page.setContent('<div class="ant-select-item-option">outside</div><section></section>')
  const dropdown = page.locator('section')
  const options = ['a', 'b', 'b']
  const pending = assertAntdOptions(dropdown, options, { unordered: true })
  await dropdown.evaluate(el => { el.innerHTML = ['b', 'a', 'b'].map(label => '<div class="ant-select-item-option"> ' + label + ' </div>').join('') })
  await pending
  await assert.rejects(assertAntdOptions(dropdown, options, { timeout: 100 }), /deep-equal/)
  await assert.rejects(assertAntdOptions(dropdown, ['b', 'a'], { timeout: 100 }), /deep-equal/)
})

caseTest('selectAntdOption targets the active non-transitioning dropdown and waits for close while ignoring stale overlays', {
  category: 'unit',
  reason: 'Real Chromium DOM transitions with stale hidden, leaving, and entering select popups verify selectAntdOption avoids antd overlay click races.',
  timeout: 30000,
}, async () => {
  const handle = await openTestPage()
  try {
    const { page } = handle
    await page.setContent(`
      <style>
        .ant-select-dropdown-hidden { display: none; }
      </style>
      <section id="scope-ignored">
        <label for="select-ignored">选择可管理团队</label>
        <button id="select-ignored" type="button">Ignored</button>
      </section>
      <section id="scope-target">
        <label for="select-target">选择可管理团队</label>
        <button id="select-target" type="button">Target</button>
        <button id="select-locator" type="button">Locator Trigger</button>
      </section>
      <div id="stale-hidden" class="ant-select-dropdown ant-select-dropdown-hidden">
        <div class="ant-select-item-option-content">Fixture Team</div>
      </div>
      <div id="stale-leaving" class="ant-select-dropdown ant-slide-up-leave">
        <div class="ant-select-item-option-content">Fixture Team</div>
      </div>
      <script>
        window.__events = [];
        document.getElementById('stale-hidden').addEventListener('click', () => window.__events.push('clicked-stale-hidden'));
        document.getElementById('stale-leaving').addEventListener('click', () => window.__events.push('clicked-stale-leaving'));
        document.getElementById('select-ignored').addEventListener('click', () => window.__events.push('clicked-ignored-trigger'));

        function mountSelectDropdown(triggerId, optionLabel) {
          document.getElementById(triggerId).addEventListener('click', () => {
            window.__events.push('open:' + triggerId);
            const dropdown = document.createElement('div');
            dropdown.className = 'ant-select-dropdown ant-slide-up-enter';
            const option = document.createElement('div');
            option.className = 'ant-select-item-option-content';
            option.textContent = optionLabel;
            option.addEventListener('click', () => {
              if (dropdown.classList.contains('ant-slide-up-enter')) {
                window.__events.push('clicked-while-entering');
              }
              window.__events.push('selected:' + triggerId + ':' + optionLabel);
              dropdown.classList.add('ant-slide-up-leave');
              setTimeout(() => {
                dropdown.classList.remove('ant-slide-up-leave');
                dropdown.classList.add('ant-select-dropdown-hidden');
                const staleLeaving = document.getElementById('stale-leaving');
                if (staleLeaving) {
                  staleLeaving.classList.remove('ant-slide-up-leave');
                  staleLeaving.classList.add('ant-select-dropdown-hidden');
                }
                window.__events.push('closed:' + triggerId);
              }, 40);
            });
            dropdown.appendChild(option);
            document.body.appendChild(dropdown);
            setTimeout(() => {
              dropdown.classList.remove('ant-slide-up-enter');
              window.__events.push('settled:' + triggerId);
            }, 40);
          });
        }
        mountSelectDropdown('select-target', 'Fixture Team');
        mountSelectDropdown('select-locator', 'Second Team');
      </script>
    `)

    await selectAntdOption(page, '选择可管理团队', 'Fixture Team', { scope: page.locator('#scope-target') })
    const afterScoped = await page.evaluate(() => [...(window as unknown as { __events: string[] }).__events])
    assert.deepEqual(afterScoped, [
      'open:select-target',
      'settled:select-target',
      'selected:select-target:Fixture Team',
      'closed:select-target',
    ])

    await selectAntdOption(page, page.locator('#select-locator'), 'Second Team')
    const afterLocator = await page.evaluate(() => [...(window as unknown as { __events: string[] }).__events])
    assert.deepEqual(afterLocator, [
      'open:select-target',
      'settled:select-target',
      'selected:select-target:Fixture Team',
      'closed:select-target',
      'open:select-locator',
      'settled:select-locator',
      'selected:select-locator:Second Team',
      'closed:select-locator',
    ])
  } finally {
    await handle.close()
  }
})

caseTest('visibleAntdDrawer and waitForAntdOverlayHidden match exact open drawers and wait until all visible overlays close', {
  category: 'unit',
  reason: 'Real Chromium DOM states verify drawer exact-title scoping and multi-overlay hide waiting without silent fallbacks.',
  timeout: 30000,
}, async () => {
  const handle = await openTestPage()
  try {
    const { page } = handle
    await page.setContent(`
      <div class="ant-drawer" id="closed-drawer">
        <div class="ant-drawer-title">配置抽屉</div>
        <div class="ant-drawer-body">closed body</div>
      </div>
      <div class="ant-drawer ant-drawer-open" id="exact-drawer">
        <div class="ant-drawer-title">配置抽屉</div>
        <div class="ant-drawer-body">exact body</div>
      </div>
      <div class="ant-drawer ant-drawer-open" id="prefix-drawer">
        <div class="ant-drawer-title"><span>配置抽屉详情</span></div>
        <div class="ant-drawer-body">prefix body</div>
      </div>
      <div class="ant-modal" id="active-modal">modal content</div>
      <div class="ant-popover" id="active-popover">popover content</div>
    `)

    assert.equal(await visibleAntdDrawer(page).count(), 2)
    const exactDrawer = visibleAntdDrawer(page, '配置抽屉')
    assert.equal(await exactDrawer.count(), 1)
    await assertLocatorText(exactDrawer.locator('.ant-drawer-body'), 'exact body')

    const prefixDrawer = visibleAntdDrawer(page, '配置抽屉详情')
    assert.equal(await prefixDrawer.count(), 1)
    await assertLocatorText(prefixDrawer.locator('.ant-drawer-body'), 'prefix body')

    await page.evaluate(() => {
      ;(window as unknown as { __closed: string[] }).__closed = []
      setTimeout(() => {
        document.getElementById('exact-drawer')!.classList.remove('ant-drawer-open')
        ;(window as unknown as { __closed: string[] }).__closed.push('exact-drawer')
      }, 30)
      setTimeout(() => {
        document.getElementById('prefix-drawer')!.classList.remove('ant-drawer-open')
        ;(window as unknown as { __closed: string[] }).__closed.push('prefix-drawer')
      }, 70)
    })
    await waitForAntdOverlayHidden(page, '.ant-drawer-open')
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as { __closed: string[] }).__closed),
      ['exact-drawer', 'prefix-drawer'],
      'waitForAntdOverlayHidden must wait until every matching drawer closes',
    )

    await page.evaluate(() => {
      ;(window as unknown as { __overlayClosed: string[] }).__overlayClosed = []
      setTimeout(() => {
        document.getElementById('active-modal')!.style.display = 'none'
        ;(window as unknown as { __overlayClosed: string[] }).__overlayClosed.push('modal')
      }, 30)
      setTimeout(() => {
        document.getElementById('active-popover')!.classList.add('ant-popover-hidden')
        ;(window as unknown as { __overlayClosed: string[] }).__overlayClosed.push('popover')
      }, 70)
    })
    await waitForAntdOverlayHidden(page)
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as { __overlayClosed: string[] }).__overlayClosed),
      ['modal', 'popover'],
      'default waitForAntdOverlayHidden must wait for all remaining default antd overlays',
    )
  } finally {
    await handle.close()
  }
})

caseTest('waitForAntdOverlayHidden waits through zero-sized antd enter states before a closing dropdown finishes hiding', {
  category: 'unit',
  reason: 'antd enter keyframes scale popups to zero; treating that transient zero-sized box as hidden lets callers open another dropdown while the previous one is still leaving.',
  timeout: 30000,
}, async () => {
  const handle = await openTestPage()
  try {
    const { page } = handle
    await page.setContent(`
      <style>
        .ant-select-dropdown-hidden { display: none; }
        .ant-slide-up-enter-start { transform: scale(0); transform-origin: 0% 0%; }
      </style>
      <div id="dropdown" class="ant-select-dropdown ant-slide-up-enter ant-slide-up-enter-start">
        <div class="ant-select-item-option-content">其他</div>
      </div>
      <script>
        window.__closed = false;
        setTimeout(() => {
          document.getElementById('dropdown').className = 'ant-select-dropdown ant-slide-up-leave ant-slide-up-leave-active';
        }, 60);
        setTimeout(() => {
          document.getElementById('dropdown').className = 'ant-select-dropdown ant-select-dropdown-hidden';
          window.__closed = true;
        }, 120);
      </script>
    `)
    await waitForAntdOverlayHidden(page, '.ant-select-dropdown:not(.ant-select-dropdown-hidden)')
    assert.equal(
      await page.evaluate(() => (window as unknown as { __closed: boolean }).__closed),
      true,
      'waitForAntdOverlayHidden must wait until the dropdown reaches its hidden state',
    )
  } finally {
    await handle.close()
  }
})

caseTest('Web-first locator text helpers wait for async DOM mutations and node replacement, preserve trim/regex semantics, and fail with actual diff on timeout', {
  category: 'unit',
  reason: 'Verifies assertLocatorText / assertLocatorInnerText / Contains helpers handle fast-path reads, async text updates, subtree replacement, and crisp timeout failures.',
  timeout: 30000,
}, async () => {
  const handle = await openTestPage()
  try {
    const { page } = handle
    await page.setContent(`
      <div id="owner">发布者 ID：5611f0cc…e731</div>
      <div id="box"><span>  initial  </span></div>
      <div id="sub">pending</div>
    `)
    await assertLocatorText(page.locator('#owner'), '发布者 ID：5611f0cc…e731')
    await assertLocatorInnerText(page.locator('#box'), 'initial', { trim: true })

    await page.evaluate(() => {
      setTimeout(() => {
        document.getElementById('owner')!.textContent = '发布者 ID：5611f0cc…e731（名称解析失败：账号目录服务不可用）'
      }, 40)
    })
    await assertLocatorText(page.locator('#owner'), '发布者 ID：5611f0cc…e731（名称解析失败：账号目录服务不可用）')

    await page.evaluate(() => {
      setTimeout(() => {
        const next = document.createElement('div')
        next.id = 'box'
        next.textContent = '  re-rendered value 42  '
        document.getElementById('box')!.replaceWith(next)
      }, 40)
    })
    await assertLocatorInnerText(page.locator('#box'), /re-rendered value \d+/g, { trim: true })

    await page.evaluate(() => {
      setTimeout(() => {
        document.getElementById('sub')!.textContent = 'loaded /repo/.chrys/workflows/demo.py ok'
      }, 40)
    })
    await assertLocatorTextContains(page.locator('#sub'), '/repo/.chrys/workflows/demo.py')
    await assertLocatorInnerTextContains(page.locator('#sub'), 'demo.py')

    await assert.rejects(
      assertLocatorText(page.locator('#sub'), 'never-appears', { timeout: 120, message: 'custom mismatch' }),
      (error: unknown) => error instanceof Error && error.message.includes('custom mismatch'),
    )
    await assert.rejects(
      assertLocatorInnerTextContains(page.locator('#sub'), 'missing-token', { timeout: 120 }),
      (error: unknown) => error instanceof Error && error.message.includes('missing-token'),
    )
  } finally {
    await handle.close()
  }
})

caseTest('selectAntdPopoverOption waits for leaving popovers to close, targets the settled overlay, and waits for hide', {
  category: 'unit',
  reason: 'Real Chromium DOM transitions with leaving, entering, and hidden popovers verify consecutive antd Popover selections cannot drop clicks during zoom motion.',
  timeout: 30000,
}, async () => {
  const handle = await openTestPage()
  try {
    const { page } = handle
    await page.setContent(`
      <style>
        .ant-popover-hidden { display: none; }
      </style>
      <section id="popover-scope">
        <button id="layout-trigger" type="button" aria-label="布局预设">布局预设</button>
      </section>
      <div id="stale-hidden-popover" class="ant-popover ant-popover-hidden">
        <button type="button" role="menuitemradio">底部横排支撑</button>
      </div>
      <div id="prior-leaving-popover" class="ant-popover ant-zoom-big-leave">
        <button type="button" role="menuitemradio">底部横排支撑</button>
      </div>
      <script>
        window.__events = [];
        document.getElementById('stale-hidden-popover').addEventListener('click', () => window.__events.push('clicked-stale-hidden'));
        document.getElementById('prior-leaving-popover').addEventListener('click', () => window.__events.push('clicked-prior-leaving'));

        setTimeout(() => {
          const prior = document.getElementById('prior-leaving-popover');
          prior.classList.remove('ant-zoom-big-leave');
          prior.classList.add('ant-popover-hidden');
          window.__events.push('prior-closed');
        }, 40);

        let openCount = 0;
        document.getElementById('layout-trigger').addEventListener('click', () => {
          const seq = ++openCount;
          window.__events.push('open:' + seq);
          const popover = document.createElement('div');
          popover.className = 'ant-popover ant-zoom-big-enter ant-zoom-big-enter-prepare';
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.setAttribute('role', 'menuitemradio');
          btn.textContent = seq === 1 ? '左右双侧护翼' : '底部横排支撑';
          btn.addEventListener('click', () => {
            if (popover.classList.contains('ant-zoom-big-enter')) {
              window.__events.push('clicked-while-entering:' + seq);
            }
            window.__events.push('selected:' + seq + ':' + btn.textContent);
            if (seq === 1) {
              popover.classList.add('ant-zoom-big-leave');
              setTimeout(() => {
                popover.classList.remove('ant-zoom-big-leave');
                popover.classList.add('ant-popover-hidden');
                window.__events.push('closed:' + seq);
              }, 40);
            }
          });
          popover.appendChild(btn);
          document.body.appendChild(popover);
          setTimeout(() => {
            popover.classList.remove('ant-zoom-big-enter', 'ant-zoom-big-enter-prepare');
            window.__events.push('settled:' + seq);
          }, 40);
        });
      </script>
    `)

    await selectAntdPopoverOption(page, '布局预设', /左右双侧护翼/, {
      scope: page.locator('#popover-scope'),
      role: 'menuitemradio',
    })
    assert.deepEqual(
      await page.evaluate(() => [...(window as unknown as { __events: string[] }).__events]),
      [
        'prior-closed',
        'open:1',
        'settled:1',
        'selected:1:左右双侧护翼',
        'closed:1',
      ],
    )

    await selectAntdPopoverOption(page, page.locator('#layout-trigger'), '底部横排支撑', {
      waitForHidden: false,
    })
    assert.deepEqual(
      await page.evaluate(() => [...(window as unknown as { __events: string[] }).__events]),
      [
        'prior-closed',
        'open:1',
        'settled:1',
        'selected:1:左右双侧护翼',
        'closed:1',
        'open:2',
        'settled:2',
        'selected:2:底部横排支撑',
      ],
    )
  } finally {
    await handle.close()
  }
})

caseTest('waitForAntdOverlayHidden is not fooled by single-frame scale(0) CSSMotion states', {
  category: 'unit',
  reason: 'Verifies waitForAntdOverlayHidden waits until motion classes clear and CSS actually hides the overlay instead of returning early on transform: scale(0).',
  timeout: 30000,
}, async () => {
  const handle = await openTestPage()
  try {
    const { page } = handle
    await page.setContent(`
      <style>
        .ant-select-dropdown-hidden { display: none; }
        .ant-slide-up-appear { transform: scaleY(0); }
        .ant-zoom-big-fast-appear { transform: scale(0); }
      </style>
      <div id="entering-select" class="ant-select-dropdown ant-slide-up-appear">Option</div>
      <script>
        window.__hidden = false;
        setTimeout(() => {
          const el = document.getElementById('entering-select');
          el.classList.remove('ant-slide-up-appear');
          el.classList.add('ant-select-dropdown-hidden');
          window.__hidden = true;
        }, 60);
      </script>
    `)
    await waitForAntdOverlayHidden(page, '.ant-select-dropdown:not(.ant-select-dropdown-hidden)')
    assert.equal(await page.evaluate(() => (window as unknown as { __hidden: boolean }).__hidden), true)
  } finally {
    await handle.close()
  }
})

caseTest('openAntdSelectDropdown isolates by aria-controls listbox id and closeAntdSelectDropdown waits for hide', {
  category: 'unit',
  reason: 'Prevents cross-Select dropdown bleed when another ant-select-dropdown remains in the DOM.',
  timeout: 30000,
}, async () => {
  const handle = await openTestPage()
  try {
    const { page } = handle
    await page.setContent(`
      <style>
        .ant-select-dropdown-hidden { display: none; }
      </style>
      <div id="stale-open" class="ant-select-dropdown">
        <div id="other_select_list" role="listbox">
          <div class="ant-select-item-option">其他</div>
        </div>
      </div>
      <div class="ant-select">
        <input id="target_select" role="combobox" aria-label="关联域" />
      </div>
      <script>
        const input = document.getElementById('target_select');
        let targetDropdown = null;
        input.addEventListener('click', () => {
          input.setAttribute('aria-controls', 'target_select_list');
          if (!targetDropdown) {
            targetDropdown = document.createElement('div');
            targetDropdown.className = 'ant-select-dropdown ant-slide-up-appear';
            targetDropdown.innerHTML = '<div id="target_select_list" role="listbox"><div class="ant-select-item-option">平台底座</div></div>';
            document.body.appendChild(targetDropdown);
          } else {
            targetDropdown.classList.remove('ant-select-dropdown-hidden');
            targetDropdown.classList.add('ant-slide-up-appear');
          }
          setTimeout(() => targetDropdown.classList.remove('ant-slide-up-appear'), 40);
        });
        document.addEventListener('keydown', event => {
          if (event.key === 'Escape') {
            document.getElementById('stale-open')?.classList.add('ant-select-dropdown-hidden');
            if (targetDropdown) {
              targetDropdown.classList.add('ant-slide-up-leave');
              setTimeout(() => {
                targetDropdown.classList.remove('ant-slide-up-leave');
                targetDropdown.classList.add('ant-select-dropdown-hidden');
              }, 40);
            }
          }
        });
      </script>
    `)
    const dropdown = await openAntdSelectDropdown(page, '关联域')
    await assertLocatorCount(dropdown.getByText('平台底座', { exact: true }), 1)
    await assertLocatorCount(dropdown.getByText('其他', { exact: true }), 0)
    await closeAntdSelectDropdown(page)
    await assertLocatorHidden(dropdown)
  } finally {
    await handle.close()
  }
})

caseTest('Web-first locator state assertions wait for async DOM and property mutations and fail cleanly on timeout', {
  category: 'unit',
  reason: 'Verifies assertLocatorVisible/Hidden/Count/Attribute/Value/Checked/Disabled/Enabled converge on async updates without blind sleeps.',
  timeout: 30000,
}, async () => {
  const handle = await openTestPage()
  try {
    const { page } = handle
    await page.setContent(`
      <div id="panel" style="display:none" data-state="idle">hidden</div>
      <ul id="items"><li>one</li></ul>
      <input id="field" value="before" />
      <input id="agree" type="checkbox" />
      <button id="submit" type="button" disabled>Submit</button>
    `)
    await assertLocatorHidden(page.locator('#panel'))
    await assertLocatorCount(page.locator('#items li'), 1)
    await assertLocatorAttribute(page.locator('#panel'), 'data-state', 'idle')
    await assertLocatorValue(page.locator('#field'), 'before')
    await assertLocatorChecked(page.locator('#agree'), false)
    await assertLocatorDisabled(page.locator('#submit'), true)

    await page.evaluate(() => {
      setTimeout(() => {
        const panel = document.getElementById('panel')!
        panel.style.display = 'block'
        panel.setAttribute('data-state', 'ready-42')
        const li = document.createElement('li')
        li.textContent = 'two'
        document.getElementById('items')!.appendChild(li)
        ;(document.getElementById('field') as HTMLInputElement).value = 'after-99'
        ;(document.getElementById('agree') as HTMLInputElement).checked = true
        ;(document.getElementById('submit') as HTMLButtonElement).disabled = false
      }, 40)
    })

    await assertLocatorVisible(page.locator('#panel'))
    await assertLocatorCount(page.locator('#items li'), 2)
    await assertLocatorAttribute(page.locator('#panel'), 'data-state', /^ready-\d+$/g)
    await assertLocatorValue(page.locator('#field'), /^after-\d+$/g)
    await assertLocatorChecked(page.locator('#agree'), true)
    await assertLocatorEnabled(page.locator('#submit'))
    await assertLocatorDisabled(page.locator('#submit'), false)

    await assert.rejects(
      assertLocatorCount(page.locator('#items li'), 99, { timeout: 120, message: 'count mismatch' }),
      (error: unknown) => error instanceof Error && error.message.includes('count mismatch'),
    )
    await assert.rejects(
      assertLocatorHidden(page.locator('#panel'), { timeout: 120, message: 'still visible' }),
      (error: unknown) => error instanceof Error && error.message.includes('still visible'),
    )
    await assert.rejects(
      assertLocatorValue(page.locator('#field'), 'never', { timeout: 120, message: 'value mismatch' }),
      (error: unknown) => error instanceof Error && error.message.includes('value mismatch'),
    )
  } finally {
    await handle.close()
  }
})

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../testing/flow-test.js'
import { openTestPage } from '../../../testing/browser.js'
import {
  VisualAuditError,
  assertPageVisuals,
  assertVisualMatrix,
  auditPageVisuals,
  auditVisualMatrix,
  contrastRatio,
  waitForVisualStability,
} from '../../../testing/ui-visual-audit.js'

caseTest('visual capture waits for prepared motion and finite transitions while ignoring continuous activity', {
  category: 'unit', reason: 'Reading before a transition starts or waiting forever for a spinner makes screenshot timing unreliable.',
}, async t => {
  const handle = await openTestPage({ reducedMotion: 'no-preference' })
  t.after(() => handle.close())
  const { page } = handle
  await page.setContent(`<style>
    @keyframes spin { to { transform: rotate(360deg) } }
    span { display: block; animation: spin 1s infinite }
    section { width: 10px; transition: width 300ms }
  </style><section class="panel-enter-prepare"></section><span></span>`)
  await assert.rejects(waitForVisualStability(page, 300), /Timeout/)
  await page.locator('section').evaluate(element => {
    element.removeAttribute('class')
    element.style.width = '200px'
  })
  await waitForVisualStability(page)
  assert.equal(await page.locator('section').evaluate(element => element.getBoundingClientRect().width), 200)
})

const HEALTHY_HTML = `<!doctype html>
<html data-theme="light">
<head>
  <meta charset="utf-8" />
  <style>
    :root {
      --surface: rgb(255, 255, 255);
      --panel: rgb(245, 247, 250);
      --ink: rgb(17, 24, 39);
      --accent: rgb(15, 76, 129);
      --focus: rgb(15, 76, 129);
    }
    :root[data-theme="dark"] {
      --surface: rgb(17, 24, 39);
      --panel: rgb(31, 41, 55);
      --ink: rgb(243, 244, 246);
      --accent: rgb(147, 197, 253);
      --focus: rgb(147, 197, 253);
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--surface);
      color: var(--ink);
      font-family: sans-serif;
    }
    .shell {
      max-width: 100%;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      background: var(--panel);
      padding: 12px;
    }
    .ant-btn, .ant-tag {
      background: var(--surface);
      color: var(--ink);
      border: 1px solid var(--accent);
      padding: 6px 12px;
      font-size: 14px;
    }
    .ant-btn:focus {
      outline: 2px solid var(--focus);
      outline-offset: 2px;
    }
    .search-input {
      background: var(--surface);
      color: var(--ink);
      border: 1px solid var(--accent);
      padding: 6px 10px;
    }
    .search-input::placeholder {
      color: var(--ink);
      opacity: 1;
    }
  </style>
</head>
<body>
  <main class="shell">
    <div class="toolbar" id="toolbar">
      <button class="ant-btn" id="primary-action" type="button">Primary</button>
      <span class="ant-tag" id="status-tag">Ready</span>
      <input class="search-input" id="search" placeholder="Search items" />
    </div>
  </main>
</body>
</html>`

caseTest('contrastRatio calculates WCAG contrast for hex and rgba colors', {
  category: 'unit',
  reason: 'Verifies pure WCAG contrast math and explicit rejection of unsupported color formats.',
}, () => {
  assert.ok(contrastRatio('#000000', '#ffffff') > 20.9)
  assert.ok(contrastRatio('#fff', '#fff') === 1)
  assert.ok(contrastRatio('rgba(0, 0, 0, 0.5)', 'rgb(255, 255, 255)') > 3.9)
  assert.throws(() => contrastRatio('not-a-color', '#ffffff'), /unsupported color/)
})

caseTest('auditVisualMatrix and assertVisualMatrix pass across dual themes and wide/narrow viewports', {
  category: 'unit',
  reason: 'Verifies that a well-styled dual-theme responsive page passes contrast, focus ring, overflow, bounds, and non-overlap checks across the full matrix.',
  timeout: 30000,
}, async () => {
  const handle = await openTestPage({ viewport: { width: 1280, height: 800 } })
  try {
    await handle.page.setContent(HEALTHY_HTML)
    const result = await assertVisualMatrix(handle.page, {
      themes: ['light', 'dark'],
      viewports: [
        { width: 1440, height: 1000, label: 'desktop' },
        { width: 390, height: 844, label: 'mobile' },
      ],
      beforeAudit: async page => {
        await page.locator('#primary-action').focus()
      },
      layout: {
        withinViewport: ['#toolbar'],
        withinContainer: [{ selector: '#primary-action, #status-tag', container: '#toolbar' }],
        noOverlap: [{ selector: '#primary-action, #status-tag, #search', container: '#toolbar' }],
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.runs.length, 4)
    assert.deepEqual(result.violations, [])
    assert.ok(result.runs.every(run => run.samples >= 4))
    assert.deepEqual(handle.page.viewportSize(), { width: 1280, height: 800 }, 'matrix audit restores original viewport')
  } finally {
    await handle.close()
  }
})

caseTest('auditPageVisuals detects low text contrast, low focus ring contrast, horizontal overflow, out-of-bounds, and overlap', {
  category: 'unit',
  reason: 'Verifies each visual and geometry violation class returns structured type, element, boundingBox, and measured values, and assertPageVisuals throws VisualAuditError.',
  timeout: 30000,
}, async () => {
  const handle = await openTestPage({ viewport: { width: 800, height: 600 } })
  try {
    await handle.page.setContent(`<!doctype html>
      <html data-theme="light">
      <head>
        <meta charset="utf-8" />
        <style>
          * { box-sizing: border-box; }
          html, body { margin: 0; padding: 0; background: rgb(255, 255, 255); }
          .ant-tag.low-contrast { color: rgb(210, 210, 210); background: rgb(255, 255, 255); padding: 4px 8px; display: inline-block; }
          .ant-tag.ignored-low { color: rgb(210, 210, 210); background: rgb(255, 255, 255); padding: 4px 8px; display: inline-block; }
          .ant-btn.bad-focus {
            color: rgb(17, 24, 39);
            background: rgb(255, 255, 255);
            border: 1px solid rgb(17, 24, 39);
            padding: 6px 12px;
          }
          .ant-btn.bad-focus:focus {
            outline: 2px solid rgb(225, 225, 225);
            outline-offset: 2px;
          }
          .overflow-strip { width: 1100px; height: 24px; background: rgb(240, 240, 240); }
          .card { position: relative; width: 200px; height: 80px; border: 1px solid rgb(0, 0, 0); }
          .escaped-badge { position: absolute; left: 180px; top: 10px; width: 60px; height: 24px; background: rgb(0, 0, 0); color: rgb(255, 255, 255); }
          .overlap-row { position: relative; width: 300px; height: 60px; }
          .overlap-btn { position: absolute; top: 8px; width: 100px; height: 32px; color: rgb(17, 24, 39); background: rgb(255, 255, 255); }
          #overlap-a { left: 0; }
          #overlap-b { left: 70px; }
        </style>
      </head>
      <body>
        <span class="ant-tag low-contrast" id="bad-tag">Faint label</span>
        <span class="ant-tag ignored-low" id="excluded-tag">Excluded faint</span>
        <button class="ant-btn bad-focus" id="bad-focus-btn" type="button">Focus me</button>
        <div class="overflow-strip" id="wide-strip"></div>
        <div class="card" id="card-box">
          <div class="escaped-badge" id="escaped">Out</div>
        </div>
        <div class="overlap-row" id="overlap-group">
          <button class="overlap-btn" id="overlap-a" type="button">A</button>
          <button class="overlap-btn" id="overlap-b" type="button">B</button>
        </div>
      </body>
      </html>`)

    await handle.page.locator('#bad-focus-btn').focus()

    const options = {
      excludeSelectors: ['#excluded-tag'],
      layout: {
        withinViewport: ['#wide-strip'],
        withinContainer: [{ selector: '#escaped', container: '#card-box' }],
        noOverlap: [{ selector: '.overlap-btn', container: '#overlap-group' }],
      },
    }

    const result = await auditPageVisuals(handle.page, options)
    assert.equal(result.ok, false)
    assert.equal(result.theme, 'light')
    assert.deepEqual(result.viewport, { width: 800, height: 600 })

    assert.equal(result.violations.some(v => v.element.includes('#excluded-tag')), false)

    const lowText = result.violations.find(v => v.type === 'contrast' && v.element.includes('#bad-tag'))
    assert.ok(lowText, 'expected low-contrast text violation')
    assert.ok(typeof lowText.measured === 'number' && lowText.measured < 4.5)
    assert.equal(lowText.threshold, 4.5)
    assert.equal(lowText.unit, 'ratio')
    assert.ok(lowText.boundingBox && lowText.boundingBox.width > 0 && lowText.boundingBox.height > 0)

    const lowFocus = result.violations.find(v => v.type === 'focus-contrast' && v.element.includes('#bad-focus-btn'))
    assert.ok(lowFocus, 'expected low-contrast focus ring violation')
    assert.ok(typeof lowFocus.measured === 'number' && lowFocus.measured < 3)
    assert.equal(lowFocus.threshold, 3)
    assert.equal(lowFocus.unit, 'ratio')
    assert.ok(lowFocus.boundingBox && lowFocus.boundingBox.width > 0)

    const overflow = result.violations.find(v => v.type === 'horizontal-overflow')
    assert.ok(overflow, 'expected horizontal overflow violation')
    assert.ok(typeof overflow.measured === 'number' && overflow.measured >= 299)
    assert.equal(overflow.unit, 'px')

    const viewportBounds = result.violations.find(v => v.type === 'out-of-bounds' && v.element.includes('#wide-strip'))
    assert.ok(viewportBounds, 'expected viewport out-of-bounds violation')
    assert.ok(typeof viewportBounds.measured === 'number' && viewportBounds.measured >= 299)
    assert.ok(viewportBounds.boundingBox && viewportBounds.boundingBox.width === 1100)

    const containerBounds = result.violations.find(v => v.type === 'out-of-bounds' && v.element.includes('#escaped'))
    assert.ok(containerBounds, 'expected container out-of-bounds violation')
    assert.ok(typeof containerBounds.measured === 'number' && containerBounds.measured >= 38)

    const overlap = result.violations.find(v => v.type === 'overlap')
    assert.ok(overlap, 'expected overlapping controls violation')
    assert.ok(typeof overlap.measured === 'number' && overlap.measured >= 29)
    assert.equal(overlap.unit, 'px')
    assert.ok(overlap.boundingBox && overlap.boundingBox.width === 100)

    await assert.rejects(
      () => assertPageVisuals(handle.page, options, 'Fixture audit failed'),
      (error: unknown) => error instanceof VisualAuditError
        && error.violations.length === result.violations.length
        && error.message.includes('Fixture audit failed')
        && error.message.includes('[contrast]')
        && error.message.includes('[focus-contrast]')
        && error.message.includes('[horizontal-overflow]')
        && error.message.includes('[out-of-bounds]')
        && error.message.includes('[overlap]'),
    )
  } finally {
    await handle.close()
  }
})

caseTest('auditVisualMatrix reports theme-specific regressions with theme and viewport metadata', {
  category: 'unit',
  reason: 'Ensures dark-theme-only contrast regressions are pinpointed to the failing theme and viewport cell.',
  timeout: 30000,
}, async () => {
  const handle = await openTestPage()
  try {
    await handle.page.setContent(`<!doctype html>
      <html data-theme="light">
      <head>
        <meta charset="utf-8" />
        <style>
          html, body { margin: 0; padding: 16px; background: rgb(255, 255, 255); }
          html[data-theme="dark"], html[data-theme="dark"] body { background: rgb(18, 18, 18); }
          .ant-tag { color: rgb(20, 20, 20); background: transparent; display: inline-block; }
        </style>
      </head>
      <body>
        <span class="ant-tag" id="dark-broken-tag">Status</span>
      </body>
      </html>`)

    const result = await auditVisualMatrix(handle.page, {
      themes: ['light', 'dark'],
      viewports: [{ width: 1440, height: 900, label: 'desktop' }],
    })
    assert.equal(result.ok, false)
    assert.equal(result.runs.length, 2)
    assert.equal(result.runs[0]!.ok, true, 'light theme passes')
    assert.equal(result.runs[1]!.ok, false, 'dark theme fails')
    assert.equal(result.violations.length, 1)
    assert.equal(result.violations[0]!.theme, 'dark')
    assert.equal(result.violations[0]!.viewport.label, 'desktop')
    assert.equal(result.violations[0]!.type, 'contrast')
  } finally {
    await handle.close()
  }
})

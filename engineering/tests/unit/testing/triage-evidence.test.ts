// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { caseTest } from '../../../testing/flow-test.js'
import { openTestPage } from '../../../testing/browser.js'
import { readEvidence } from '../../../testing/evidence.js'
import {
  assertOutsideRepository,
  captureBrowserTriageEvidence,
  openTriageTestPage,
  readTriageSummary,
  runWithTriageEvidence,
  summarizeTriageDirectory,
  type TriageTelemetryRecord,
} from '../../../testing/triage-evidence.js'

const repoRoot = resolve(import.meta.dirname, '../../../..')

caseTest('triage failure hook writes zero files when ICODE_TEST_EVIDENCE_DIR is unset', {
  category: 'unit',
  reason: 'Default test runs without an evidence directory must incur zero filesystem writes.',
  timeout: 30000,
}, async () => {
  const handle = await openTriageTestPage({ env: {} })
  try {
    await handle.page.route('http://triage-noop.test/**', route =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<main><button id="go">Go</button></main>' }))
    await handle.page.goto('http://triage-noop.test/')

    assert.equal(handle.triage.outputDir, undefined)
    assert.equal(await handle.triage.captureKeyframe('before'), false)
    assert.equal(handle.triage.getKeyframeCount(), 0)

    let capturedCalled = false
    await assert.rejects(
      runWithTriageEvidence(
        {
          scenario: 'noop-failure',
          page: handle.page,
          env: {},
          onCaptured: () => { capturedCalled = true },
        },
        async () => { throw new Error('expected failure without evidence dir') },
      ),
      /expected failure without evidence dir/,
    )
    assert.equal(capturedCalled, false, 'onCaptured must not run when evidence dir is disabled')

    const direct = await handle.triage.captureFailure({
      scenario: 'noop-direct',
      error: new Error('direct failure'),
    })
    assert.equal(direct, undefined)
  } finally {
    await handle.close()
  }
})

caseTest('triage evidence captures screenshots, red-box highlight, keyframes, page diagnostics, OTLP link and optional video', {
  category: 'unit',
  reason: 'Verifies unified frontend+backend failure triage bundle generation, DOM cleanup, secret redaction and video retention.',
  timeout: 60000,
}, async () => {
  const evidenceDir = await mkdtemp(join(tmpdir(), 'icode-triage-evidence-'))
  const env: NodeJS.ProcessEnv = {
    ICODE_TEST_EVIDENCE_DIR: evidenceDir,
    ICODE_TEST_TRIAGE_VIDEO: '1',
    ICODE_TEST_INVOCATION: 'triage-unit-run',
  }

  try {
    const handle = await openTriageTestPage({
      env,
      contextOptions: { viewport: { width: 1024, height: 640 } },
      maxKeyframes: 3,
    })

    let capturedSummaryPath = ''
    try {
      await handle.page.route('http://triage-capture.test/**', route =>
        route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: `<!doctype html>
            <html data-theme="dark">
              <body style="margin:0;padding:24px;background:#111;color:#fff">
                <h1 id="title">Triage Fixture</h1>
                <button id="submit-btn" style="padding:12px 24px">Submit</button>
              </body>
            </html>`,
        }))
      await handle.page.goto('http://triage-capture.test/')

      assert.equal(await handle.triage.captureKeyframe('init'), true)
      assert.equal(await handle.triage.captureKeyframe('before'), true)
      assert.equal(await handle.triage.captureKeyframe('action'), true)
      assert.equal(await handle.triage.captureKeyframe('after'), true)
      assert.equal(handle.triage.getKeyframeCount(), 3)

      const consoleError = handle.page.waitForEvent('console', message => message.type() === 'error')
      const pageError = handle.page.waitForEvent('pageerror')
      await handle.page.evaluate(() => {
        console.error('API request failed with Bearer secret-token-123')
        setTimeout(() => { throw new Error('uncaught page boom token=secret-456') }, 0)
      })
      await Promise.all([consoleError, pageError])

      const startedAt = new Date().toISOString()
      const traceId = 'a'.repeat(32)
      const record: TriageTelemetryRecord = {
        traceId,
        spanId: 'b'.repeat(16),
        operationId: 'op-triage-1',
        kind: 'span',
        name: 'ui.submit',
        status: 'error',
        nodeId: 'client-node',
        componentId: 'client-ui',
        version: '1.0.0',
        startedAt,
        endedAt: startedAt,
        attributes: { token: 'must-redact', route: '/api/submit' },
        error: { type: 'HttpError', message: 'authorization=must-redact' },
      }

      const failureError = Object.assign(new Error('Submit button remained disabled Bearer top-secret'), {
        code: 'E_SUBMIT_DISABLED',
      })

      const result = await handle.triage.captureFailure({
        scenario: 'submit form failure',
        error: failureError,
        highlight: { locator: handle.page.locator('#submit-btn'), label: 'disabled target' },
        expected: 'button enabled after validation',
        actual: 'button stayed disabled',
        reproduction: {
          cliCommand: 'npm run test:focus -- engineering/tests/unit/testing/triage-evidence.test.ts',
          notes: 'Inspect disabled state on dark theme',
        },
        telemetry: {
          records: [record],
          logs: ['Bearer log-secret'],
          traceIds: [traceId],
          operationIds: ['op-triage-1'],
          startedAt,
        },
      })

      assert.ok(result, 'expected triage capture result')
      capturedSummaryPath = result.summaryPath

      const remainingOverlays = await handle.page.locator('[data-icode-triage-highlight="true"]').count()
      assert.equal(remainingOverlays, 0, 'temporary red-box highlight overlay must be removed from DOM')

      assert.ok(result.summary.browser?.screenshots.fullPage)
      assert.ok((await stat(result.summary.browser!.screenshots.fullPage!)).size > 0)
      assert.ok(result.summary.browser?.screenshots.highlighted)
      assert.ok((await stat(result.summary.browser!.screenshots.highlighted!)).size > 0)
      assert.ok(result.summary.browser?.screenshots.highlightedCrop)
      assert.ok((await stat(result.summary.browser!.screenshots.highlightedCrop!)).size > 0)
      assert.equal(result.summary.browser?.screenshots.keyframes.length, 3)
      assert.deepEqual(
        result.summary.browser?.screenshots.keyframes.map(frame => frame.stage),
        ['before', 'action', 'after'],
      )
      for (const frame of result.summary.browser!.screenshots.keyframes) {
        assert.ok((await stat(frame.path)).size > 0)
      }

      assert.equal(result.summary.browser?.url, 'http://triage-capture.test/')
      assert.deepEqual(result.summary.browser?.viewport, { width: 1024, height: 640 })
      assert.equal(result.summary.browser?.theme.detected, 'dark')
      assert.equal(result.summary.browser?.theme.dataTheme, 'dark')
      assert.equal(result.summary.browser?.consoleErrors.length, 1)
      assert.doesNotMatch(result.summary.browser!.consoleErrors[0]!.text, /secret-token-123/)
      assert.equal(result.summary.browser?.pageErrors.length, 1)
      assert.doesNotMatch(result.summary.browser!.pageErrors[0]!.message, /secret-456/)

      assert.equal(result.summary.failure.errorCode, 'E_SUBMIT_DISABLED')
      assert.doesNotMatch(result.summary.failure.message, /top-secret/)
      assert.equal(result.summary.failure.expected, 'button enabled after validation')
      assert.equal(result.summary.failure.actual, 'button stayed disabled')
      assert.equal(
        result.summary.reproduction?.cliCommand,
        'npm run test:focus -- engineering/tests/unit/testing/triage-evidence.test.ts',
      )

      assert.ok(result.summary.telemetry?.evidencePath)
      const otlp = await readEvidence(result.summary.telemetry!.evidencePath)
      assert.equal(otlp.exact.length, 1)
      assert.equal(otlp.operations[0]?.operationId, 'op-triage-1')
      assert.equal(result.summary.telemetry?.firstFailure?.name, 'ui.submit')
      assert.doesNotMatch(await readFile(result.summary.telemetry!.evidencePath, 'utf8'), /must-redact/)
    } finally {
      await handle.close()
    }

    const finalized = await readTriageSummary(capturedSummaryPath)
    assert.ok(finalized.browser?.videoPath, 'failure video path should be recorded after context close')
    assert.ok(existsSync(finalized.browser!.videoPath!), 'finalized video file should exist on disk')
    assert.ok((await stat(finalized.browser!.videoPath!)).size > 0)
    assert.equal(existsSync(join(evidenceDir, '.triage-video-staging')), true)
    assert.deepEqual(await readdir(join(evidenceDir, '.triage-video-staging')), [], 'video staging dir should be cleaned up')

    const passingDir = await mkdtemp(join(tmpdir(), 'icode-triage-pass-'))
    try {
      const passHandle = await openTriageTestPage({
        outputDir: passingDir,
        recordVideo: true,
      })
      try {
        await passHandle.page.route('http://triage-pass.test/**', route =>
          route.fulfill({ status: 200, contentType: 'text/html', body: '<main>ok</main>' }))
        await passHandle.page.goto('http://triage-pass.test/')
        await passHandle.triage.captureKeyframe('before')
      } finally {
        await passHandle.close()
      }
      const report = await summarizeTriageDirectory(passingDir)
      assert.equal(report.totalFailures, 0)
      assert.equal(report.uniqueRootCauses, 0)
    } finally {
      await rm(passingDir, { recursive: true, force: true })
    }
  } finally {
    await rm(evidenceDir, { recursive: true, force: true })
  }
})

caseTest('summarizeTriageDirectory deduplicates failures by root-cause signature and reports invalid files explicitly', {
  category: 'unit',
  reason: 'Ensures repeated failures collapse into actionable root-cause groups without silently hiding corrupt JSON.',
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'icode-triage-summary-'))
  try {
    const sharedErr1 = Object.assign(new Error('Request failed for id 12345'), { code: 'E_TIMEOUT' })
    const sharedErr2 = Object.assign(new Error('Request failed for id 67890'), { code: 'E_TIMEOUT' })
    const distinctErr = Object.assign(new TypeError('Cannot read properties of undefined'), { code: 'E_RENDER' })

    const c1 = await captureBrowserTriageEvidence({
      outputDir: dir,
      scenario: 'scenario-alpha',
      error: sharedErr1,
      location: 'framework/client/ui/src/app.tsx:42',
      expected: 'HTTP 200',
      actual: 'timeout after 5000ms',
      reproduction: { cliCommand: 'npm run test:focus -- alpha.test.ts' },
    })
    const c2 = await captureBrowserTriageEvidence({
      outputDir: dir,
      scenario: 'scenario-beta',
      error: sharedErr2,
      location: 'framework/client/ui/src/app.tsx:42',
      reproduction: { cliCommand: 'npm run test:focus -- beta.test.ts' },
    })
    const c3 = await captureBrowserTriageEvidence({
      outputDir: dir,
      scenario: 'scenario-gamma',
      error: distinctErr,
      location: 'framework/client/ui/src/panel.tsx:19',
    })
    assert.ok(c1 && c2 && c3)

    const corruptPath = join(dir, 'corrupt-bundle', 'triage-summary.json')
    await mkdir(join(dir, 'corrupt-bundle'), { recursive: true })
    await writeFile(corruptPath, '{not-valid-json', 'utf8')

    const report = await summarizeTriageDirectory(dir)
    assert.equal(report.totalFailures, 3)
    assert.equal(report.uniqueRootCauses, 2)
    assert.equal(report.invalidFiles.length, 1)
    assert.equal(report.invalidFiles[0]!.path, corruptPath)

    assert.equal(report.groups[0]!.signature, 'E_TIMEOUT@framework/client/ui/src/app.tsx:42')
    assert.equal(report.groups[0]!.count, 2)
    assert.deepEqual(report.groups[0]!.scenarios, ['scenario-alpha', 'scenario-beta'])
    assert.deepEqual(report.groups[0]!.reproductionCommands, [
      'npm run test:focus -- alpha.test.ts',
      'npm run test:focus -- beta.test.ts',
    ])
    assert.equal(report.groups[0]!.expected, 'HTTP 200')
    assert.equal(report.groups[0]!.actual, 'timeout after 5000ms')

    assert.equal(report.groups[1]!.signature, 'E_RENDER@framework/client/ui/src/panel.tsx:19')
    assert.equal(report.groups[1]!.count, 1)
    assert.deepEqual(report.groups[1]!.scenarios, ['scenario-gamma'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('triage evidence explicitly rejects output directories inside the repository root including symlinks', {
  category: 'unit',
  reason: 'Enforces AGENTS.md rule prohibiting writing process screenshots, logs or triage artifacts inside the repository.',
}, async () => {
  assert.throws(
    () => assertOutsideRepository(repoRoot, repoRoot),
    /must be outside repository root/,
  )
  assert.throws(
    () => assertOutsideRepository(join(repoRoot, 'engineering', 'tmp-evidence'), repoRoot),
    /must be outside repository root/,
  )

  await assert.rejects(
    captureBrowserTriageEvidence({
      scenario: 'repo-path-rejected',
      error: new Error('boom'),
      outputDir: join(repoRoot, '.tmp-triage-should-not-exist'),
    }),
    /must be outside repository root/,
  )
  assert.equal(existsSync(join(repoRoot, '.tmp-triage-should-not-exist')), false)

  const externalDir = await mkdtemp(join(tmpdir(), 'icode-triage-symlink-'))
  try {
    const linkToRepo = join(externalDir, 'repo-link')
    await symlink(join(repoRoot, 'engineering'), linkToRepo)
    assert.throws(
      () => assertOutsideRepository(join(linkToRepo, 'nested-evidence'), repoRoot),
      /must be outside repository root/,
    )
  } finally {
    await rm(externalDir, { recursive: true, force: true })
  }

  const pageHandle = await openTestPage({ viewport: { width: 800, height: 600 } })
  const outDir = await mkdtemp(join(tmpdir(), 'icode-triage-rect-'))
  try {
    await pageHandle.page.route('http://triage-rect.test/**', route =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<div style="width:100px;height:50px">box</div>' }))
    await pageHandle.page.goto('http://triage-rect.test/')
    const captured = await captureBrowserTriageEvidence({
      scenario: 'rect-highlight',
      error: new Error('rect check'),
      page: pageHandle.page,
      outputDir: outDir,
      highlight: { rect: { x: 10, y: 10, width: 100, height: 50 }, label: 'box' },
    })
    assert.ok(captured?.summary.browser?.screenshots.highlighted)
    assert.deepEqual(captured?.summary.browser?.highlightRect, { x: 10, y: 10, width: 100, height: 50 })
  } finally {
    await pageHandle.close()
    await rm(outDir, { recursive: true, force: true })
  }
})

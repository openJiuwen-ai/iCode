// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import type { Browser } from 'playwright'
import { openSync, writeSync, fsyncSync, closeSync } from 'node:fs'
import { componentCheckpoint, memoryDiagnosis } from './component-memory.js'
import { measure, timed, distribution, slope, atomicJson } from './metrics.js'

export function browserDriver() {
  const child = fork(new URL(import.meta.url), ['--browser-driver'], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
  let pending: { resolve(value: any): void; reject(error: Error): void } | undefined
  let exited = false
  const exit = new Promise<void>(resolve => child.once('exit', (code, signal) => {
    exited = true
    pending?.reject(new Error(`browser driver exited: code=${code}; signal=${signal}`)); pending = undefined
    resolve()
  }))
  child.on('error', error => { pending?.reject(error); pending = undefined })
  child.on('message', (message: any) => {
    const current = pending; pending = undefined
    if (!current) return
    if (message.error) current.reject(new Error(message.error)); else current.resolve(message.value)
  })
  const call = (command: string, input?: unknown): Promise<any> => {
    if (exited) return Promise.reject(new Error('browser driver already exited'))
    if (pending) return Promise.reject(new Error('browser driver commands must be sequential'))
    return new Promise((resolve, reject) => {
      pending = { resolve, reject }
      child.send({ command, input }, error => { if (error) { pending = undefined; reject(error) } })
    })
  }
  return {
    pid: child.pid,
    call,
    async close() {
      try { if (!exited) await call('close') }
      finally { if (child.connected) child.disconnect(); await exit }
    },
  }
}

if (process.argv[2] === '--browser-driver') {
  let browser: Browser | undefined
  const browserErrors: string[] = []
  const execute = async (command: string, input: unknown) => {
    if (command === 'start') {
      const { chromium } = await import('playwright')
      browser = await chromium.launch({ headless: true })
      const page = await browser.newPage()
      await page.addInitScript(() => {
        const state = window as any, NativeSocket = WebSocket
        state.performanceSockets = new Set<WebSocket>(); state.performanceSocketCount = 0
        window.WebSocket = class extends NativeSocket {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols); state.performanceSockets.add(this); state.performanceSocketCount++
            this.addEventListener('close', () => state.performanceSockets.delete(this), { once: true })
          }
        }
      })
      page.on('pageerror', error => { browserErrors.push(error.message); if (browserErrors.length > 100) browserErrors.shift() })
      page.on('console', message => { if (message.type() === 'error') { browserErrors.push(message.text()); if (browserErrors.length > 100) browserErrors.shift() } })
      const origin = String(input)
      await page.goto(origin + '/#extension/performance-client/performance-page')
      await page.locator('[data-performance-probe=ready]').waitFor()
      return { ready: true, endpoint: 'Core + Gateway + real Chromium + mounted mechanism slot', browser: browser.version() }
    }
    if (command === 'slots') {
      const configuredSoakMs = Number(input)
      return measure('P13-browser-driver', async () => {
        const page = browser!.contexts()[0]!.pages()[0]!, session = await page.context().newCDPSession(page)
        const counts: Array<Record<string, number>> = [], times: number[] = []
        await page.evaluate(() => { location.hash = 'home' })
        await page.locator('[data-performance-probe]').waitFor({ state: 'detached' })
        const began = performance.now(); let cycles = 0, nextCheckpoint = 600_000
        const checkpoint = async (stage: string) => {
          await componentCheckpoint('test-driver', stage, { playwrightBrowser: browser, samples: counts, latencySamples: times }, { cycles })
          if (!memoryDiagnosis()) return
          const { targetInfo } = await session.send('Target.getTargetInfo')
          await atomicJson(join(process.env.ICODE_TEST_EVIDENCE_DIR!, 'components', `ui-${stage}.json`), { component: 'ui', pid: process.pid, targetId: targetInfo.targetId, cycles, scope: 'Chromium renderer heap, not driver heap; pid is controller identity, targetId identifies the renderer target', mode: 'diagnostic-snapshot' })
          const fd = openSync(join(process.env.ICODE_TEST_EVIDENCE_DIR!, 'components', `ui-${stage}.heapsnapshot`), 'wx', 0o600)
          const chunk = ({ chunk }: { chunk: string }) => {
            const bytes = Buffer.from(chunk); let offset = 0
            while (offset < bytes.length) { const written = writeSync(fd, bytes, offset); if (!written) throw new Error('heap snapshot write made no progress'); offset += written }
          }
          session.on('HeapProfiler.addHeapSnapshotChunk', chunk)
          try { await session.send('HeapProfiler.takeHeapSnapshot'); fsyncSync(fd) }
          finally { session.off('HeapProfiler.addHeapSnapshotChunk', chunk); closeSync(fd) }
        }
        const raw = await open(join(process.env.ICODE_TEST_EVIDENCE_DIR!, 'P13-browser.samples.ndjson'), 'wx', 0o600)
        try {
          await checkpoint('slots-start')
          do {
            await page.evaluate(() => { location.hash = 'extension/performance-client/performance-page' })
            const button = page.locator('[data-performance-probe=ready]'); await button.waitFor()
            await timed(times, async () => { await button.click(); await page.locator('[data-sequence="1"]').waitFor() })
            assert.equal(await page.locator('[data-error]').count(), 0)
            await page.evaluate(() => { location.hash = 'home' })
            await page.locator('[data-performance-probe]').waitFor({ state: 'detached' })
            assert.equal(await page.locator('[data-performance-probe]').count(), 0)
            const previousSockets = await page.evaluate(() => {
              const state = window as any, before = state.performanceSocketCount
              for (const socket of state.performanceSockets as Set<WebSocket>) socket.close()
              return before as number
            })
            assert.ok(previousSockets > 0, 'real Gateway event WebSocket must have connected')
            const reconnected = await page.waitForFunction(before => {
              const state = window as any
              return state.performanceSocketCount > before && [...state.performanceSockets as Set<WebSocket>].some(socket => socket.readyState === WebSocket.OPEN)
            }, previousSockets, { timeout: 10_000 })
            await reconnected.dispose()
            const sample = { cycle: cycles + 1, at: performance.now(), ...await session.send('Memory.getDOMCounters'), ...await session.send('Runtime.getHeapUsage') }
            counts.push(sample)
            await raw.writeFile(JSON.stringify(sample) + '\n')
            if (counts.length > 240) counts.shift()
            if (times.length > 240) times.shift()
            cycles++
            if (performance.now() - began >= nextCheckpoint) { await checkpoint(`slots-minute-${nextCheckpoint / 60_000}`); nextCheckpoint += 600_000 }
          } while (cycles < 30 || (configuredSoakMs >= 3_600_000 && performance.now() - began < configuredSoakMs / 3))
          await checkpoint('slots-end')
        } finally { try { await raw.sync() } finally { await raw.close(); await session.detach() } }
        const settled = counts.slice(5)
        const browserSlopes = Object.fromEntries(['nodes', 'jsEventListeners', 'usedSize'].map(key => [key, slope(settled.map(value => ({ seconds: value.at! / 1000, value: value[key]! })))]))
        return { driverProcessId: process.pid, browserRawSamples: 'P13-browser.samples.ndjson', browserSlopesPerSecond: browserSlopes, gcPolicy: memoryDiagnosis() ? 'diagnostic snapshots perturb GC; not a natural-GC baseline' : 'natural GC; short positive slopes alone do not prove a leak', cycles, elapsedMs: performance.now() - began, sampleWindow: 'last 240 settled cycles', latencyMs: distribution(times), domCounters: counts, coverage: 'same-document slot mounting/disposal and Gateway event WebSocket reconnection' }
      })
    }
    if (command === 'click') {
      const page = browser!.contexts()[0]!.pages()[0]!
      await page.locator('[data-performance-probe=ready]').click()
      await page.locator(`[data-sequence="${Number(input)}"]`).waitFor()
      return
    }
    if (command === 'diagnostics') {
      const page = browser?.contexts()[0]?.pages()[0]
      return page ? { url: page.url(), text: await page.locator('body').innerText(), errors: browserErrors } : { errors: browserErrors }
    }
    if (command === 'close') { if (browser) { await browser.close(); browser = undefined; await componentCheckpoint('test-driver', 'browser-closed') } return }
    throw new Error(`unknown browser driver command: ${command}`)
  }
  process.on('message', (message: { command: string; input: unknown }) => {
    void execute(message.command, message.input).then(
      value => process.send?.({ value }),
      error => process.send?.({ error: error instanceof Error ? error.stack : String(error) }),
    )
  })
  process.once('disconnect', () => { void browser?.close().finally(() => process.exit()) })
}

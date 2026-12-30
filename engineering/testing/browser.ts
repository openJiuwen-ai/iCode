// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { strict as strictAssert } from 'node:assert'
import { AsyncLocalStorage } from 'node:async_hooks'
import { after } from 'node:test'
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Locator, type Page } from 'playwright'
import { noteFileScopedResource, type Assertions } from './flow-test.js'

const rootAsyncContext = AsyncLocalStorage.snapshot()

const ANTD_OPEN_SELECT_DROPDOWN = [
  '.ant-select-dropdown',
  ':not(.ant-select-dropdown-hidden)',
  ':not(.ant-slide-up-appear)',
  ':not(.ant-slide-up-enter)',
  ':not(.ant-slide-up-leave)',
  ':not(.ant-slide-down-appear)',
  ':not(.ant-slide-down-enter)',
  ':not(.ant-slide-down-leave)',
].join('')
const ANTD_ACTIVE_SELECT_DROPDOWN = '.ant-select-dropdown:not(.ant-select-dropdown-hidden)'
const ANTD_ACTIVE_POPOVER = '.ant-popover:not(.ant-popover-hidden)'
const ANTD_OPEN_POPOVER =
  '.ant-popover:not(.ant-popover-hidden):not(.ant-zoom-big-appear):not(.ant-zoom-big-enter):not(.ant-zoom-big-leave):not(.ant-zoom-big-fast-appear):not(.ant-zoom-big-fast-enter):not(.ant-zoom-big-fast-leave)'
const ANTD_MOTION_CLASS_PATTERN = '\\bant-(?:slide|zoom|fade|move)-[a-z0-9-]+-(?:appear|enter|leave)\\b'
const DEFAULT_ANTD_OVERLAY_SELECTOR = [
  ANTD_ACTIVE_SELECT_DROPDOWN,
  '.ant-dropdown:not(.ant-dropdown-hidden)',
  ANTD_ACTIVE_POPOVER,
  '.ant-modal',
  '.ant-drawer-open',
].join(', ')

function withDefaultContextOptions(options?: BrowserContextOptions): BrowserContextOptions {
  return {
    ...options,
    reducedMotion: options?.reducedMotion ?? 'reduce',
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function bindAsyncCallbacks<T extends { route: (...args: any[]) => any; on: (...args: any[]) => any; once: (...args: any[]) => any }>(target: T): T {
  const originalRoute = target.route.bind(target)
  target.route = ((url: any, handler: any, options?: any) => {
    if (typeof handler !== 'function') return originalRoute(url, handler, options)
    const runInCallerContext = AsyncLocalStorage.snapshot()
    return originalRoute(url, (...args: any[]) => runInCallerContext(() => handler(...args)), options)
  }) as T['route']
  return target
}

function bindContext(context: BrowserContext): BrowserContext {
  bindAsyncCallbacks(context)
  const originalNewPage = context.newPage.bind(context)
  context.newPage = (async (...args: Parameters<BrowserContext['newPage']>) => {
    const page = await originalNewPage(...args)
    return bindAsyncCallbacks(page)
  }) as BrowserContext['newPage']
  return context
}

export interface TestBrowser {
  newContext(options?: BrowserContextOptions): Promise<BrowserContext>
  newPage(options?: BrowserContextOptions): Promise<Page>
  close(): Promise<void>
}

export interface TestPageHandle {
  context: BrowserContext
  page: Page
  close: () => Promise<void>
}

let sharedBrowserPromise: Promise<Browser> | undefined
let sharedBrowserAccounted = false
let moduleScriptSequence = 0

export async function addModuleScript(page: Page, content: string): Promise<void> {
  const token = `__icodeModuleReady_${++moduleScriptSequence}_${Math.random().toString(36).slice(2)}`
  const key = JSON.stringify(token)
  let settled = false
  let failOnPageError: ((error: Error) => void) | undefined
  const onPageError = (error: Error) => {
    if (!settled) failOnPageError?.(error)
  }
  page.on('pageerror', onPageError)
  try {
    await page.addScriptTag({
      type: 'module',
      content: `${content}\n;globalThis[${key}] = true;\n`,
    })
    await new Promise<void>((resolve, reject) => {
      failOnPageError = error => {
        settled = true
        reject(error)
      }
      page.waitForFunction((readyKey: string) => {
        const host = globalThis as Record<string, unknown>
        if (!host[readyKey]) return false
        delete host[readyKey]
        return true
      }, token).then(
        () => {
          if (settled) return
          settled = true
          resolve()
        },
        error => {
          if (settled) return
          settled = true
          reject(error)
        },
      )
    })
  } finally {
    settled = true
    page.off('pageerror', onPageError)
  }
}

async function acquireSharedBrowser(): Promise<Browser> {
  if (!sharedBrowserPromise) {
    sharedBrowserPromise = rootAsyncContext(() => chromium.launch({ headless: true })).catch(error => {
      sharedBrowserPromise = undefined
      throw error
    })
  }
  const browser = await sharedBrowserPromise
  if (!browser.isConnected()) {
    sharedBrowserPromise = undefined
    if (sharedBrowserAccounted) {
      sharedBrowserAccounted = false
      noteFileScopedResource('ProcessWrap', -1)
    }
    throw new Error('shared test Chromium browser disconnected unexpectedly')
  }
  if (!sharedBrowserAccounted) {
    sharedBrowserAccounted = true
    noteFileScopedResource('ProcessWrap', 1)
  }
  return browser
}

export async function launchTestBrowser(): Promise<TestBrowser> {
  const browser = await acquireSharedBrowser()
  const contexts = new Set<BrowserContext>()
  let closed = false

  const track = (context: BrowserContext): BrowserContext => {
    bindContext(context)
    contexts.add(context)
    context.once('close', () => contexts.delete(context))
    return context
  }

  return {
    async newContext(options?: BrowserContextOptions): Promise<BrowserContext> {
      if (closed) throw new Error('test browser session is already closed')
      return track(await browser.newContext(withDefaultContextOptions(options)))
    },
    async newPage(options?: BrowserContextOptions): Promise<Page> {
      if (closed) throw new Error('test browser session is already closed')
      const context = track(await browser.newContext(withDefaultContextOptions(options)))
      try {
        return await context.newPage()
      } catch (error) {
        await context.close()
        throw error
      }
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      const pending = [...contexts]
      contexts.clear()
      const failures: unknown[] = []
      for (const context of pending) {
        try {
          await context.close()
        } catch (error) {
          failures.push(error)
        }
      }
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, 'failed to close test browser contexts')
    },
  }
}

export async function openTestPage(options?: BrowserContextOptions): Promise<TestPageHandle> {
  const session = await launchTestBrowser()
  try {
    const context = await session.newContext(options)
    const page = await context.newPage()
    return { context, page, close: () => session.close() }
  } catch (error) {
    await session.close()
    throw error
  }
}

export async function waitForAntdOverlayHidden(
  page: Page,
  selector = DEFAULT_ANTD_OVERLAY_SELECTOR,
): Promise<void> {
  await page.waitForFunction(
    ({ sel, motionPattern }: { sel: string; motionPattern: string }) => {
      const motionRe = new RegExp(motionPattern)
      const matches = [...document.querySelectorAll<HTMLElement>(sel)]
      return matches.every(el => {
        if (motionRe.test(el.className)) return false
        for (let cur: HTMLElement | null = el; cur; cur = cur.parentElement) {
          if (cur.hidden) return true
          const style = getComputedStyle(cur)
          if (style.display === 'none' || style.visibility === 'hidden') return true
        }
        return false
      })
    },
    { sel: selector, motionPattern: ANTD_MOTION_CLASS_PATTERN },
  )
}

export async function measureFrameInterval(page: Page): Promise<number> {
  return page.evaluate(() => new Promise<number>((resolve, reject) => {
    let frame = requestAnimationFrame(first => {
      frame = requestAnimationFrame(second => {
        clearTimeout(deadline)
        resolve(second - first)
      })
    })
    const deadline = setTimeout(() => {
      cancelAnimationFrame(frame)
      reject(new Error('No frame interval available for performance measurement'))
    }, 5000)
  }))
}

export async function observeBrowserReads(page: Page, ...expected: {
  path?: string
  action?: string
  allowAbort?: boolean
}[]) {
  strictAssert.ok(expected.length && expected.every(match => match.path || match.action), 'specify a path or action for each browser read')
  const state = await page.evaluateHandle(matches => {
    const original = window.fetch
    const slots = matches.map(match => ({ match, started: false, done: false, signal: null as AbortSignal | null }))
    const tracker = {
      slots,
      restore() { if (window.fetch === tracker.observe) window.fetch = original },
      observe(input: RequestInfo | URL, init?: RequestInit) {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href)
        const slot = slots.find(({ match, started }) => {
          if (started || (match.path && url.pathname !== match.path)) return false
          if (!match.action) return true
          const body = init?.body
          return typeof body === 'string' && body.startsWith('{') && JSON.parse(body).action === match.action
        })
        if (!slot) return original.call(window, input, init)
        slot.started = true
        if (slots.every(entry => entry.started)) tracker.restore()
        if (slot.match.allowAbort) slot.signal = init?.signal ?? (input instanceof Request ? input.signal : null)
        return original.call(window, input, init).then(response => {
          for (const method of ['text', 'json'] as const) {
            const read = response[method].bind(response)
            response[method] = () => read().then(value => {
              slot.done = true
              return value
            })
          }
          return response
        })
      },
    }
    window.fetch = tracker.observe
    return tracker
  }, expected)
  return async () => {
    try {
      await page.waitForFunction(tracker => tracker.slots.every(entry => entry.done || entry.signal?.aborted), state)
    } finally {
      await state.evaluate(tracker => tracker.restore())
      await state.dispose()
    }
  }
}

export async function waitForScrollEnd(
  viewport: Locator,
  action: () => Promise<unknown>,
  direction: 'up' | 'down',
  timeout?: number,
): Promise<void> {
  const element = await viewport.elementHandle({ timeout })
  try {
    const frame = await element.ownerFrame()
    if (!frame) throw new Error('Scroll owner has no frame')
    const state = await element.evaluateHandle((owner, direction) => {
      const initial = owner.scrollTop
      const controller = new AbortController()
      const observation = { done: false, controller }
      owner.addEventListener('scrollend', event => {
        if (event.target === owner && (direction === 'down' ? owner.scrollTop > initial : owner.scrollTop < initial)) {
          observation.done = true
        }
      }, { signal: controller.signal })
      return observation
    }, direction)
    try {
      await action()
      await frame.waitForFunction(observation => observation.done, state, { timeout })
    } finally {
      await state.evaluate(observation => observation.controller.abort())
      await state.dispose()
    }
  } finally {
    await element.dispose()
  }
}

export async function openAntdSelectDropdown(
  page: Page,
  trigger: Locator | string,
  options?: { scope?: Locator },
): Promise<Locator> {
  const triggerLocator = typeof trigger === 'string'
    ? (options?.scope ?? page).getByLabel(trigger, { exact: true })
    : trigger
  await triggerLocator.click()
  const controlsId = await triggerLocator.evaluate(el => {
    const combobox = el.matches('[role="combobox"]')
      ? el
      : el.querySelector('[role="combobox"]') ?? el.closest('.ant-select')?.querySelector('[role="combobox"]')
    return combobox?.getAttribute('aria-controls') ?? el.getAttribute('aria-controls') ?? null
  })
  const dropdown = controlsId
    ? page.locator(ANTD_OPEN_SELECT_DROPDOWN).filter({
        has: page.locator(`[id="${controlsId.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"]`),
      }).filter({ visible: true })
    : page.locator(ANTD_OPEN_SELECT_DROPDOWN).filter({ visible: true })
  await dropdown.waitFor({ state: 'visible' })
  return dropdown
}

export async function waitForAntdSelectDropdownHidden(page: Page): Promise<void> {
  await waitForAntdOverlayHidden(page, ANTD_ACTIVE_SELECT_DROPDOWN)
}

export async function closeAntdSelectDropdown(page: Page): Promise<void> {
  await page.keyboard.press('Escape')
  await waitForAntdSelectDropdownHidden(page)
}

export async function selectAntdOption(
  page: Page,
  trigger: Locator | string,
  optionText: string,
  options?: { scope?: Locator },
): Promise<void> {
  const dropdown = await openAntdSelectDropdown(page, trigger, options)
  await dropdown.getByText(optionText, { exact: true }).click()
  await waitForAntdOverlayHidden(page, ANTD_ACTIVE_SELECT_DROPDOWN)
}

export interface SelectAntdPopoverOptionOptions {
  scope?: Locator
  role?: Parameters<Locator['getByRole']>[0]
  waitForHidden?: boolean
}

export async function selectAntdPopoverOption(
  page: Page,
  trigger: Locator | string,
  optionName: string | RegExp,
  options?: SelectAntdPopoverOptionOptions,
): Promise<void> {
  await waitForAntdOverlayHidden(page, ANTD_ACTIVE_POPOVER)
  const triggerLocator = typeof trigger === 'string'
    ? (options?.scope ?? page).getByLabel(trigger, { exact: true })
    : trigger
  await triggerLocator.click()
  const popover = page.locator(ANTD_OPEN_POPOVER).filter({ visible: true })
  await popover.waitFor({ state: 'visible' })
  const option = options?.role
    ? popover.getByRole(options.role, { name: optionName })
    : popover.getByText(optionName, { exact: typeof optionName === 'string' })
  await option.click()
  if (options?.waitForHidden ?? true) {
    await waitForAntdOverlayHidden(page, ANTD_ACTIVE_POPOVER)
  }
}

export function visibleAntdDrawer(page: Page, title?: string): Locator {
  const drawer = page.locator('.ant-drawer-open').filter({ visible: true })
  if (title === undefined) return drawer
  return drawer.filter({
    has: page.locator('.ant-drawer-title', {
      hasText: new RegExp(`^\\s*${escapeRegExp(title)}\\s*$`),
    }),
  })
}

const DEFAULT_LOCATOR_TEXT_TIMEOUT_MS = 5_000
const DOM_MUTATION_FALLBACK_TICK_MS = 50

export interface LocatorAssertionOptions {
  timeout?: number
  message?: string
  assertions?: Assertions
}

export type LocatorAssertionArg = string | LocatorAssertionOptions

export interface LocatorTextAssertionOptions extends LocatorAssertionOptions {
  trim?: boolean
}

export type LocatorTextAssertionArg = string | LocatorTextAssertionOptions

function normalizeAssertionOptions(arg?: LocatorAssertionArg): LocatorAssertionOptions {
  return typeof arg === 'string' ? { message: arg } : (arg ?? {})
}

function normalizeTextAssertionOptions(arg?: LocatorTextAssertionArg): LocatorTextAssertionOptions {
  return typeof arg === 'string' ? { message: arg } : (arg ?? {})
}

async function waitForDomMutation(page: Page, maxWaitMs: number): Promise<void> {
  if (maxWaitMs <= 0 || page.isClosed()) return
  const budget = Math.min(maxWaitMs, DOM_MUTATION_FALLBACK_TICK_MS)
  await page.evaluate((ms: number) => new Promise<void>(resolve => {
    const root = document.documentElement
    if (!root) {
      setTimeout(resolve, ms)
      return
    }
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      observer.disconnect()
      clearTimeout(timer)
      resolve()
    }
    const observer = new MutationObserver(finish)
    observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    })
    const timer = setTimeout(finish, ms)
  }), budget)
}

async function waitForLocatorValue<T>(
  locator: Locator,
  read: (timeoutMs: number) => Promise<T>,
  options: LocatorAssertionOptions,
  predicate: (value: T) => boolean,
): Promise<{ hasValue: boolean; value: T | undefined }> {
  const timeout = options.timeout ?? DEFAULT_LOCATOR_TEXT_TIMEOUT_MS
  const deadline = Date.now() + timeout
  const page = locator.page()
  let lastValue: T | undefined
  let hasValue = false
  let lastError: unknown

  for (;;) {
    const remaining = deadline - Date.now()
    try {
      const value = await read(Math.max(remaining, 1))
      lastValue = value
      hasValue = true
      lastError = undefined
      if (predicate(value)) return { hasValue: true, value }
    } catch (error) {
      lastError = error
      if (page.isClosed() || Date.now() >= deadline) {
        if (hasValue) return { hasValue: true, value: lastValue }
        throw error
      }
    }

    const waitBudget = deadline - Date.now()
    if (waitBudget <= 0) {
      if (hasValue) return { hasValue: true, value: lastValue }
      if (lastError !== undefined) throw lastError
      return { hasValue: false, value: undefined }
    }

    try {
      await waitForDomMutation(page, waitBudget)
    } catch (error) {
      if (page.isClosed() || Date.now() >= deadline) {
        if (hasValue) return { hasValue: true, value: lastValue }
        throw error
      }
    }
  }
}

async function readLocatorText(locator: Locator, mode: 'textContent' | 'innerText', timeoutMs: number): Promise<string | null> {
  const timeout = Math.max(1, timeoutMs)
  return mode === 'innerText' ? locator.innerText({ timeout }) : locator.textContent({ timeout })
}

async function waitForLocatorTextValue(
  locator: Locator,
  mode: 'textContent' | 'innerText',
  options: LocatorTextAssertionOptions,
  predicate: (value: string | null) => boolean,
): Promise<string | null> {
  const timeout = options.timeout ?? DEFAULT_LOCATOR_TEXT_TIMEOUT_MS
  const deadline = Date.now() + timeout
  const page = locator.page()
  let lastValue: string | null = null
  let hasValue = false
  let lastError: unknown

  for (;;) {
    const remaining = deadline - Date.now()
    try {
      const raw = await readLocatorText(locator, mode, Math.max(remaining, 1))
      const value = options.trim ? (raw ?? '').trim() : raw
      lastValue = value
      hasValue = true
      lastError = undefined
      if (predicate(value)) return value
    } catch (error) {
      lastError = error
      if (page.isClosed() || Date.now() >= deadline) {
        if (hasValue) return lastValue
        throw error
      }
    }

    const waitBudget = deadline - Date.now()
    if (waitBudget <= 0) {
      if (hasValue) return lastValue
      if (lastError !== undefined) throw lastError
      return lastValue
    }

    try {
      await waitForDomMutation(page, waitBudget)
    } catch (error) {
      if (page.isClosed() || Date.now() >= deadline) {
        if (hasValue) return lastValue
        throw error
      }
    }
  }
}

async function assertLocatorTextWithMode(
  locator: Locator,
  mode: 'textContent' | 'innerText',
  expected: string | RegExp,
  arg?: LocatorTextAssertionArg,
): Promise<void> {
  const options = normalizeTextAssertionOptions(arg)
  const check: Assertions = options.assertions ?? strictAssert
  if (expected instanceof RegExp) {
    const actual = await waitForLocatorTextValue(locator, mode, options, value => {
      if (expected.global || expected.sticky) expected.lastIndex = 0
      return expected.test(value ?? '')
    })
    if (expected.global || expected.sticky) expected.lastIndex = 0
    check.match(actual ?? '', expected, options.message)
    return
  }
  const actual = await waitForLocatorTextValue(locator, mode, options, value => value === expected)
  check.equal(actual, expected, options.message)
}

async function assertLocatorContainsWithMode(
  locator: Locator,
  mode: 'textContent' | 'innerText',
  expected: string,
  arg?: LocatorTextAssertionArg,
): Promise<void> {
  const options = normalizeTextAssertionOptions(arg)
  const check: Assertions = options.assertions ?? strictAssert
  const actual = await waitForLocatorTextValue(locator, mode, options, value => (value ?? '').includes(expected))
  if ((actual ?? '').includes(expected)) {
    check.ok(true, options.message)
    return
  }
  check.match(actual ?? '', new RegExp(escapeRegExp(expected)), options.message)
}

export async function assertAntdOptions(
  dropdown: Locator,
  expected: readonly string[],
  options: LocatorAssertionOptions & { unordered?: boolean } = {},
): Promise<void> {
  const normalize = (items: readonly string[]) => options.unordered ? [...items].sort() : items
  const target = normalize(expected)
  const { value } = await waitForLocatorValue(dropdown, timeout => dropdown.evaluate(
    root => Array.from(root.querySelectorAll('.ant-select-item-option'), item => item.textContent!.trim()),
    undefined, { timeout },
  ), options, rows => rows.length === target.length && normalize(rows).every((text, i) => text === target[i]))
  const check: Assertions = options.assertions ?? strictAssert
  check.deepEqual(value && normalize(value), target, options.message)
}

export async function assertLocatorText(
  locator: Locator,
  expected: string | RegExp,
  options?: LocatorTextAssertionArg,
): Promise<void> {
  await assertLocatorTextWithMode(locator, 'textContent', expected, options)
}

export async function assertLocatorInnerText(
  locator: Locator,
  expected: string | RegExp,
  options?: LocatorTextAssertionArg,
): Promise<void> {
  await assertLocatorTextWithMode(locator, 'innerText', expected, options)
}

export async function assertLocatorTextContains(
  locator: Locator,
  expected: string,
  options?: LocatorTextAssertionArg,
): Promise<void> {
  await assertLocatorContainsWithMode(locator, 'textContent', expected, options)
}

export async function assertLocatorInnerTextContains(
  locator: Locator,
  expected: string,
  options?: LocatorTextAssertionArg,
): Promise<void> {
  await assertLocatorContainsWithMode(locator, 'innerText', expected, options)
}

export async function assertLocatorVisible(
  locator: Locator,
  arg?: LocatorAssertionArg,
): Promise<void> {
  const options = normalizeAssertionOptions(arg)
  const check: Assertions = options.assertions ?? strictAssert
  const { value } = await waitForLocatorValue(locator, () => locator.isVisible(), options, visible => visible === true)
  check.equal(value, true, options.message)
}

export async function assertLocatorHidden(
  locator: Locator,
  arg?: LocatorAssertionArg,
): Promise<void> {
  const options = normalizeAssertionOptions(arg)
  const check: Assertions = options.assertions ?? strictAssert
  const { value } = await waitForLocatorValue(locator, () => locator.isVisible(), options, visible => visible === false)
  check.equal(value, false, options.message)
}

export async function assertLocatorCount(
  locator: Locator,
  expected: number,
  arg?: LocatorAssertionArg,
): Promise<void> {
  const options = normalizeAssertionOptions(arg)
  const check: Assertions = options.assertions ?? strictAssert
  const { value } = await waitForLocatorValue(locator, () => locator.count(), options, count => count === expected)
  check.equal(value, expected, options.message)
}

export async function assertLocatorAttribute(
  locator: Locator,
  name: string,
  expected: string | RegExp | null,
  arg?: LocatorAssertionArg,
): Promise<void> {
  const options = normalizeAssertionOptions(arg)
  const check: Assertions = options.assertions ?? strictAssert
  if (expected instanceof RegExp) {
    const { value } = await waitForLocatorValue(
      locator,
      timeout => locator.getAttribute(name, { timeout }),
      options,
      actual => {
        if (expected.global || expected.sticky) expected.lastIndex = 0
        return actual !== null && expected.test(actual)
      },
    )
    if (expected.global || expected.sticky) expected.lastIndex = 0
    check.match(value ?? '', expected, options.message)
    return
  }
  const { value } = await waitForLocatorValue(
    locator,
    timeout => locator.getAttribute(name, { timeout }),
    options,
    actual => actual === expected,
  )
  check.equal(value, expected, options.message)
}

export async function assertLocatorValue(
  locator: Locator,
  expected: string | RegExp,
  arg?: LocatorAssertionArg,
): Promise<void> {
  const options = normalizeAssertionOptions(arg)
  const check: Assertions = options.assertions ?? strictAssert
  if (expected instanceof RegExp) {
    const { value } = await waitForLocatorValue(
      locator,
      timeout => locator.inputValue({ timeout }),
      options,
      actual => {
        if (expected.global || expected.sticky) expected.lastIndex = 0
        return expected.test(actual)
      },
    )
    if (expected.global || expected.sticky) expected.lastIndex = 0
    check.match(value ?? '', expected, options.message)
    return
  }
  const { value } = await waitForLocatorValue(
    locator,
    timeout => locator.inputValue({ timeout }),
    options,
    actual => actual === expected,
  )
  check.equal(value, expected, options.message)
}

export async function assertLocatorChecked(
  locator: Locator,
  expected = true,
  arg?: LocatorAssertionArg,
): Promise<void> {
  const options = normalizeAssertionOptions(arg)
  const check: Assertions = options.assertions ?? strictAssert
  const { value } = await waitForLocatorValue(
    locator,
    timeout => locator.isChecked({ timeout }),
    options,
    actual => actual === expected,
  )
  check.equal(value, expected, options.message)
}

export async function assertLocatorDisabled(
  locator: Locator,
  expected = true,
  arg?: LocatorAssertionArg,
): Promise<void> {
  const options = normalizeAssertionOptions(arg)
  const check: Assertions = options.assertions ?? strictAssert
  const { value } = await waitForLocatorValue(
    locator,
    timeout => locator.isDisabled({ timeout }),
    options,
    actual => actual === expected,
  )
  check.equal(value, expected, options.message)
}

export async function assertLocatorEnabled(
  locator: Locator,
  arg?: LocatorAssertionArg,
): Promise<void> {
  const options = normalizeAssertionOptions(arg)
  const check: Assertions = options.assertions ?? strictAssert
  const { value } = await waitForLocatorValue(
    locator,
    timeout => locator.isEnabled({ timeout }),
    options,
    actual => actual === true,
  )
  check.equal(value, true, options.message)
}

export async function closeSharedBrowser(): Promise<void> {
  const pending = sharedBrowserPromise
  sharedBrowserPromise = undefined
  if (!pending) return
  try {
    const browser = await pending
    if (browser.isConnected()) await browser.close()
  } finally {
    if (sharedBrowserAccounted) {
      sharedBrowserAccounted = false
      noteFileScopedResource('ProcessWrap', -1)
    }
  }
}

export function _activeSharedBrowserForTest(): Promise<Browser> | undefined {
  return sharedBrowserPromise
}

after(() => closeSharedBrowser())

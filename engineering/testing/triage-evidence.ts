// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserContext, BrowserContextOptions, Locator, Page } from 'playwright'
import { openTestPage, type TestPageHandle } from './browser.js'
import { archiveEvidence, readEvidence } from './evidence.js'

export type TriageTelemetryRecord = Parameters<typeof archiveEvidence>[2][number]

export interface TriageRect {
  x: number
  y: number
  width: number
  height: number
}

export type TriageHighlightTarget =
  | { locator: Locator; label?: string }
  | { selector: string; label?: string }
  | { rect: TriageRect; label?: string }

export interface TriageConsoleError {
  type: string
  text: string
  location?: { url?: string; lineNumber?: number; columnNumber?: number }
  timestamp: string
}

export interface TriagePageError {
  name: string
  message: string
  stack?: string
  timestamp: string
}

export interface TriageThemeInfo {
  detected: 'dark' | 'light' | 'unknown'
  dataTheme?: string
  colorScheme?: string
}

export interface TriageKeyframeRecord {
  stage: string
  path: string
  capturedAt: string
}

export interface BufferedTriageKeyframe {
  stage: string
  capturedAt: string
  buffer: Buffer
}

export interface TriageBrowserEvidence {
  url: string
  viewport: { width: number; height: number } | null
  theme: TriageThemeInfo
  screenshots: {
    fullPage?: string
    highlighted?: string
    highlightedCrop?: string
    keyframes: TriageKeyframeRecord[]
  }
  highlightRect?: TriageRect
  videoPath?: string
  consoleErrors: TriageConsoleError[]
  pageErrors: TriagePageError[]
  captureErrors?: string[]
}

export interface TriageTelemetryLink {
  evidencePath: string
  traceIds: string[]
  operationIds: string[]
  exactCount?: number
  surroundingCount?: number
  firstFailure?: {
    name: string
    componentId: string
    error?: { type: string; message: string }
  }
}

export interface TriageFailureInfo {
  signature: string
  errorType: string
  errorCode?: string
  message: string
  location?: string
  expected?: string
  actual?: string
}

export interface TriageReproductionInfo {
  cliCommand?: string
  notes?: string
}

export interface TriageSummary {
  schema: 1
  id: string
  createdAt: string
  scenario: string
  run: {
    runId: string
    attempt: string
    invocation: string
  }
  failure: TriageFailureInfo
  reproduction?: TriageReproductionInfo
  browser?: TriageBrowserEvidence
  telemetry?: TriageTelemetryLink
}

export interface TriageCaptureResult {
  bundleDir: string
  summaryPath: string
  summary: TriageSummary
}

export type TriageTelemetryInput =
  | {
      evidencePath: string
      traceIds?: string[]
      operationIds?: string[]
    }
  | {
      records: TriageTelemetryRecord[]
      logs?: string[]
      traceIds?: string[]
      operationIds?: string[]
      startedAt?: string
    }

export interface CaptureTriageEvidenceOptions {
  scenario: string
  error: unknown
  page?: Page
  outputDir?: string
  env?: NodeJS.ProcessEnv
  repoRoot?: string
  highlight?: TriageHighlightTarget
  keyframes?: readonly BufferedTriageKeyframe[]
  consoleErrors?: readonly TriageConsoleError[]
  pageErrors?: readonly TriagePageError[]
  videoPath?: string
  expected?: string
  actual?: string
  errorCode?: string
  location?: string
  signature?: string
  reproduction?: TriageReproductionInfo
  telemetry?: TriageTelemetryInput
  run?: {
    runId?: string
    attempt?: string
    invocation?: string
  }
}

export interface BrowserTriageRecorderOptions {
  outputDir?: string
  env?: NodeJS.ProcessEnv
  repoRoot?: string
  maxKeyframes?: number
}

export interface BrowserTriageRecorder {
  readonly outputDir: string | undefined
  captureKeyframe(stage: string, options?: { fullPage?: boolean }): Promise<boolean>
  captureFailure(options: Omit<CaptureTriageEvidenceOptions, 'page' | 'outputDir' | 'env' | 'repoRoot' | 'keyframes' | 'consoleErrors' | 'pageErrors'>): Promise<TriageCaptureResult | undefined>
  getConsoleErrors(): TriageConsoleError[]
  getPageErrors(): TriagePageError[]
  getKeyframeCount(): number
  dispose(): void
}

export interface OpenTriageTestPageOptions {
  contextOptions?: BrowserContextOptions
  outputDir?: string
  env?: NodeJS.ProcessEnv
  repoRoot?: string
  maxKeyframes?: number
  recordVideo?: boolean
}

export interface TriageTestPageHandle extends TestPageHandle {
  triage: BrowserTriageRecorder
  close(): Promise<void>
}

export interface TriageRootCauseGroup {
  signature: string
  errorType: string
  errorCode?: string
  location?: string
  count: number
  scenarios: string[]
  sampleMessage: string
  expected?: string
  actual?: string
  reproductionCommands: string[]
  summaryPaths: string[]
  screenshots: string[]
  telemetryEvidencePaths: string[]
  firstSeenAt: string
  lastSeenAt: string
}

export interface TriageDirectoryReport {
  directory: string
  generatedAt: string
  totalFailures: number
  uniqueRootCauses: number
  groups: TriageRootCauseGroup[]
  invalidFiles: Array<{ path: string; error: string }>
}

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, '../..')
const HIGHLIGHT_OVERLAY_ID = '__icode_triage_highlight_overlay__'
const SUMMARY_FILE_NAME = 'triage-summary.json'
const MAX_SUMMARY_BYTES = 1024 * 1024
const DEFAULT_MAX_KEYFRAMES = 3

function canonicalizePath(targetPath: string): string {
  const absolute = resolve(targetPath)
  const tail: string[] = []
  let current = absolute
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    tail.unshift(current.slice(parent.length).replace(/^[/\\]+/, ''))
    current = parent
  }
  const base = existsSync(current) ? realpathSync(current) : current
  return tail.length ? join(base, ...tail) : base
}

export function assertOutsideRepository(targetPath: string, repoRoot: string = DEFAULT_REPO_ROOT): string {
  const resolvedTarget = resolve(targetPath)
  const canonicalRepo = canonicalizePath(repoRoot)
  const canonicalTarget = canonicalizePath(resolvedTarget)
  const rel = relative(canonicalRepo, canonicalTarget)
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
    throw new Error(`triage evidence directory must be outside repository root (${canonicalRepo}): ${resolvedTarget}`)
  }
  return resolvedTarget
}

export function resolveTriageOutputDir(
  explicitOutputDir?: string,
  options?: { env?: NodeJS.ProcessEnv; repoRoot?: string },
): string | undefined {
  const raw = (explicitOutputDir ?? (options?.env ?? process.env).ICODE_TEST_EVIDENCE_DIR)?.trim()
  if (!raw) return undefined
  return assertOutsideRepository(raw, options?.repoRoot)
}

export function isTriageVideoEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.ICODE_TEST_TRIAGE_VIDEO?.trim().toLowerCase()
  return flag === '1' || flag === 'true' || flag === 'yes'
}

export function redactTriageText(text: string, maxLength = 2048): string {
  const redacted = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(authorization|token|password|secret|api[_-]?key)\s*([=:])\s*([^\s,;'"`]+)/gi, '$1$2[REDACTED]')
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength - 3)}...` : redacted
}

async function atomicWriteText(filePath: string, contents: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.tmp-${randomUUID()}`
  const handle = await open(tempPath, 'wx', 0o644)
  try {
    try {
      await handle.writeFile(contents, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    const deadline = Date.now() + 1000
    for (;;) {
      try {
        await rename(tempPath, filePath)
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(code ?? '') || Date.now() >= deadline) {
          throw error
        }
        await delay(50)
      }
    }
  } catch (error) {
    await rm(tempPath, { force: true })
    throw error
  }
}

function slugifySegment(value: string, maxLength = 40): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return (cleaned || 'failure').slice(0, maxLength)
}

function stringifyPreview(value: unknown, maxLength = 512): string {
  if (typeof value === 'string') return redactTriageText(value, maxLength)
  try {
    return redactTriageText(JSON.stringify(value), maxLength)
  } catch (error) {
    return redactTriageText(`${String(value)} (unserializable: ${String(error)})`, maxLength)
  }
}

function normalizeStackLocation(stack: string | undefined, repoRoot: string): string | undefined {
  if (!stack) return undefined
  const canonicalRepo = canonicalizePath(repoRoot)
  const lines = stack.split('\n').slice(1)
  for (const line of lines) {
    const match = line.match(/(?:file:\/\/)?([^\s()]+?\.(?:[cm]?[jt]sx?)):(\d+):\d+/)
    if (!match) continue
    const rawFile = match[1]!
    const lineNum = match[2]!
    if (rawFile.startsWith('node:') || rawFile.includes(`${sep}node_modules${sep}`) || rawFile.includes('/node_modules/')) {
      continue
    }
    const normalizedFile = rawFile.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rawFile)
      ? (() => {
          const rel = relative(canonicalRepo, canonicalizePath(rawFile))
          return !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep).join('/') : rawFile.split(sep).join('/')
        })()
      : rawFile.split(sep).join('/')
    return `${normalizedFile}:${lineNum}`
  }
  return undefined
}

function normalizeSignatureMessage(message: string): string {
  return message
    .split('\n')[0]!
    .trim()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g, '<iso-time>')
    .replace(/\b\d+\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .slice(0, 120)
}

export function computeFailureSignature(info: {
  errorType: string
  errorCode?: string
  location?: string
  message: string
}): string {
  const head = info.errorCode?.trim() || info.errorType.trim() || 'Error'
  const detail = info.location?.trim() || normalizeSignatureMessage(info.message) || 'unknown'
  return `${head}@${detail}`
}

export function extractFailureInfo(
  error: unknown,
  overrides?: {
    expected?: string
    actual?: string
    errorCode?: string
    location?: string
    signature?: string
    repoRoot?: string
  },
): TriageFailureInfo {
  const isError = error instanceof Error
  const record = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>
  const errorType = isError ? (error.name || 'Error') : typeof error
  const errorCode = overrides?.errorCode ?? (typeof record.code === 'string' && record.code.trim() ? record.code.trim() : undefined)
  const message = redactTriageText(isError ? error.message : String(error), 2048)
  const location = overrides?.location ?? normalizeStackLocation(isError ? error.stack : undefined, overrides?.repoRoot ?? DEFAULT_REPO_ROOT)
  const expected = overrides?.expected ?? (record.expected !== undefined ? stringifyPreview(record.expected) : undefined)
  const actual = overrides?.actual ?? (record.actual !== undefined ? stringifyPreview(record.actual) : undefined)
  const signature = overrides?.signature ?? computeFailureSignature({ errorType, errorCode, location, message })
  return {
    signature,
    errorType,
    ...(errorCode ? { errorCode } : {}),
    message,
    ...(location ? { location } : {}),
    ...(expected !== undefined ? { expected: redactTriageText(expected, 1024) } : {}),
    ...(actual !== undefined ? { actual: redactTriageText(actual, 1024) } : {}),
  }
}

async function detectPageTheme(page: Page): Promise<TriageThemeInfo> {
  return page.evaluate(() => {
    const root = document.documentElement
    const body = document.body
    const dataTheme = root.getAttribute('data-theme') ?? body?.getAttribute('data-theme') ?? undefined
    const colorScheme = getComputedStyle(root).colorScheme || undefined
    const prefersDark = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false
    const classDark = root.classList.contains('dark') || Boolean(body?.classList.contains('dark'))
    const classLight = root.classList.contains('light') || Boolean(body?.classList.contains('light'))
    let detected: 'dark' | 'light' | 'unknown' = 'unknown'
    if (dataTheme === 'dark' || classDark || colorScheme === 'dark') {
      detected = 'dark'
    } else if (dataTheme === 'light' || classLight || colorScheme === 'light') {
      detected = 'light'
    } else if (prefersDark) {
      detected = 'dark'
    } else {
      detected = 'light'
    }
    return {
      detected,
      ...(dataTheme ? { dataTheme } : {}),
      ...(colorScheme ? { colorScheme } : {}),
    }
  })
}

async function resolveHighlightRect(page: Page, target: TriageHighlightTarget): Promise<TriageRect | null> {
  if ('rect' in target) return target.rect
  if ('locator' in target) return target.locator.boundingBox()
  return page.locator(target.selector).first().boundingBox()
}

async function captureHighlightedScreenshot(
  page: Page,
  target: TriageHighlightTarget,
  outputPath: string,
  cropOutputPath?: string,
): Promise<{ captured: boolean; cropCaptured?: boolean; rect?: TriageRect; error?: string }> {
  const rect = await resolveHighlightRect(page, target)
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    return { captured: false, error: 'highlight target bounding box unavailable or empty' }
  }
  const docMetrics = await page.evaluate(({ overlayId, box, label }) => {
    document.getElementById(overlayId)?.remove()
    const pad = 6
    const overlay = document.createElement('div')
    overlay.id = overlayId
    overlay.setAttribute('data-icode-triage-highlight', 'true')
    overlay.style.position = 'absolute'
    overlay.style.left = `${Math.max(0, box.x + window.scrollX - pad)}px`
    overlay.style.top = `${Math.max(0, box.y + window.scrollY - pad)}px`
    overlay.style.width = `${box.width + pad * 2}px`
    overlay.style.height = `${box.height + pad * 2}px`
    overlay.style.border = '3px solid rgb(239, 68, 68)'
    overlay.style.borderRadius = '6px'
    overlay.style.background = 'transparent'
    overlay.style.boxShadow = '0 0 0 2px rgba(239, 68, 68, 0.25)'
    overlay.style.boxSizing = 'border-box'
    overlay.style.pointerEvents = 'none'
    overlay.style.zIndex = '2147483647'
    if (label) {
      const tag = document.createElement('div')
      tag.textContent = label
      tag.style.position = 'absolute'
      tag.style.left = '-3px'
      tag.style.top = box.y < 36 ? 'calc(100% + 6px)' : '-28px'
      tag.style.padding = '2px 8px'
      tag.style.borderRadius = '4px'
      tag.style.background = 'rgb(220, 38, 38)'
      tag.style.color = 'rgb(255, 255, 255)'
      tag.style.font = '600 12px/1.3 monospace'
      tag.style.whiteSpace = 'nowrap'
      overlay.appendChild(tag)
    }
    document.documentElement.appendChild(overlay)
    return {
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      docWidth: Math.max(document.documentElement.scrollWidth, window.innerWidth),
      docHeight: Math.max(document.documentElement.scrollHeight, window.innerHeight),
    }
  }, { overlayId: HIGHLIGHT_OVERLAY_ID, box: rect, label: target.label })
  let cropCaptured = false
  try {
    await page.screenshot({ path: outputPath, fullPage: true })
    if (cropOutputPath) {
      const margin = 140
      const absX = rect.x + docMetrics.scrollX
      const absY = rect.y + docMetrics.scrollY
      const clipX = Math.max(0, Math.floor(absX - margin))
      const clipY = Math.max(0, Math.floor(absY - margin))
      const clipWidth = Math.max(1, Math.min(docMetrics.docWidth - clipX, Math.ceil(rect.width + margin * 2)))
      const clipHeight = Math.max(1, Math.min(docMetrics.docHeight - clipY, Math.ceil(rect.height + margin * 2)))
      await page.screenshot({
        path: cropOutputPath,
        fullPage: true,
        clip: { x: clipX, y: clipY, width: clipWidth, height: clipHeight },
      })
      cropCaptured = true
    }
  } finally {
    await page.evaluate((overlayId) => {
      document.getElementById(overlayId)?.remove()
    }, HIGHLIGHT_OVERLAY_ID)
  }
  return { captured: true, cropCaptured, rect }
}

interface ParsedEvidenceOperation {
  firstFailure?: {
    name: string
    componentId: string
    error?: { type: string; message: string }
  }
}

async function linkTelemetryEvidence(
  bundleDir: string,
  scenario: string,
  run: TriageSummary['run'],
  telemetry: TriageTelemetryInput,
): Promise<TriageTelemetryLink> {
  if ('evidencePath' in telemetry) {
    const parsed = await readEvidence(telemetry.evidencePath)
    const operations = Array.isArray(parsed.operations) ? (parsed.operations as ParsedEvidenceOperation[]) : []
    const firstFailedOp = operations.find(op => Boolean(op.firstFailure))
    return {
      evidencePath: telemetry.evidencePath,
      traceIds: [...new Set([...(telemetry.traceIds ?? []), ...parsed.context.traceIds])],
      operationIds: [...new Set([...(telemetry.operationIds ?? []), ...parsed.context.operationIds])],
      exactCount: parsed.exact.length,
      surroundingCount: parsed.surrounding.length,
      ...(firstFailedOp?.firstFailure
        ? {
            firstFailure: {
              name: firstFailedOp.firstFailure.name,
              componentId: firstFailedOp.firstFailure.componentId,
              ...(firstFailedOp.firstFailure.error ? { error: firstFailedOp.firstFailure.error } : {}),
            },
          }
        : {}),
    }
  }

  const otlpDir = join(bundleDir, 'otlp')
  const traceIds = [...new Set(telemetry.traceIds ?? [])]
  const operationIds = [...new Set(telemetry.operationIds ?? [])]
  const evidencePath = await archiveEvidence(
    otlpDir,
    {
      run: run.runId,
      attempt: run.attempt,
      invocation: run.invocation,
      scenario,
      traceIds,
      operationIds,
      startedAt: telemetry.startedAt ?? new Date().toISOString(),
    },
    telemetry.records,
    telemetry.logs ?? [],
  )
  const parsed = await readEvidence(evidencePath)
  const operations = Array.isArray(parsed.operations) ? (parsed.operations as ParsedEvidenceOperation[]) : []
  const firstFailedOp = operations.find(op => Boolean(op.firstFailure))
  return {
    evidencePath,
    traceIds,
    operationIds,
    exactCount: parsed.exact.length,
    surroundingCount: parsed.surrounding.length,
    ...(firstFailedOp?.firstFailure
      ? {
          firstFailure: {
            name: firstFailedOp.firstFailure.name,
            componentId: firstFailedOp.firstFailure.componentId,
            ...(firstFailedOp.firstFailure.error ? { error: firstFailedOp.firstFailure.error } : {}),
          },
        }
      : {}),
  }
}

export async function captureBrowserTriageEvidence(
  options: CaptureTriageEvidenceOptions,
): Promise<TriageCaptureResult | undefined> {
  const outputDir = resolveTriageOutputDir(options.outputDir, {
    env: options.env,
    repoRoot: options.repoRoot,
  })
  if (!outputDir) return undefined

  const createdAt = new Date().toISOString()
  const id = randomUUID()
  const bundleName = `triage-${createdAt.replace(/[:.]/g, '-')}-${slugifySegment(options.scenario)}-${id.slice(0, 8)}`
  const bundleDir = join(outputDir, bundleName)
  await mkdir(bundleDir, { recursive: true })

  const env = options.env ?? process.env
  const run = {
    runId: options.run?.runId ?? env.GITHUB_RUN_ID ?? 'local',
    attempt: options.run?.attempt ?? env.GITHUB_RUN_ATTEMPT ?? '1',
    invocation: options.run?.invocation ?? env.ICODE_TEST_INVOCATION ?? `local-${process.pid}`,
  }

  const failure = extractFailureInfo(options.error, {
    expected: options.expected,
    actual: options.actual,
    errorCode: options.errorCode,
    location: options.location,
    signature: options.signature,
    repoRoot: options.repoRoot,
  })

  let browserEvidence: TriageBrowserEvidence | undefined
  if (options.page) {
    const captureErrors: string[] = []
    const fullPagePath = join(bundleDir, 'full-page.png')
    let capturedFullPage: string | undefined
    try {
      await options.page.screenshot({ path: fullPagePath, fullPage: true })
      capturedFullPage = fullPagePath
    } catch (error) {
      captureErrors.push(`full-page screenshot failed: ${error instanceof Error ? error.message : String(error)}`)
    }

    let highlightedPath: string | undefined
    let highlightedCropPath: string | undefined
    let highlightRect: TriageRect | undefined
    if (options.highlight) {
      const targetPath = join(bundleDir, 'highlighted.png')
      const cropPath = join(bundleDir, 'highlighted-crop.png')
      try {
        const result = await captureHighlightedScreenshot(options.page, options.highlight, targetPath, cropPath)
        if (result.captured) {
          highlightedPath = targetPath
          if (result.cropCaptured) highlightedCropPath = cropPath
          highlightRect = result.rect
        } else if (result.error) {
          captureErrors.push(result.error)
        }
      } catch (error) {
        captureErrors.push(`highlighted screenshot failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    const writtenKeyframes: TriageKeyframeRecord[] = []
    if (options.keyframes && options.keyframes.length > 0) {
      const keyframesDir = join(bundleDir, 'keyframes')
      await mkdir(keyframesDir, { recursive: true })
      for (let i = 0; i < options.keyframes.length; i++) {
        const frame = options.keyframes[i]!
        const indexLabel = String(i + 1).padStart(2, '0')
        const framePath = join(keyframesDir, `${indexLabel}-${slugifySegment(frame.stage, 24)}.png`)
        const handle = await open(framePath, 'wx', 0o644)
        try {
          await handle.writeFile(frame.buffer)
          await handle.sync()
        } finally {
          await handle.close()
        }
        writtenKeyframes.push({ stage: frame.stage, path: framePath, capturedAt: frame.capturedAt })
      }
    }

    let theme: TriageThemeInfo = { detected: 'unknown' }
    try {
      theme = await detectPageTheme(options.page)
    } catch (error) {
      captureErrors.push(`theme detection failed: ${error instanceof Error ? error.message : String(error)}`)
    }

    browserEvidence = {
      url: options.page.url(),
      viewport: options.page.viewportSize(),
      theme,
      screenshots: {
        ...(capturedFullPage ? { fullPage: capturedFullPage } : {}),
        ...(highlightedPath ? { highlighted: highlightedPath } : {}),
        ...(highlightedCropPath ? { highlightedCrop: highlightedCropPath } : {}),
        keyframes: writtenKeyframes,
      },
      ...(highlightRect ? { highlightRect } : {}),
      ...(options.videoPath ? { videoPath: options.videoPath } : {}),
      consoleErrors: [...(options.consoleErrors ?? [])],
      pageErrors: [...(options.pageErrors ?? [])],
      ...(captureErrors.length > 0 ? { captureErrors } : {}),
    }
  }

  const telemetryLink = options.telemetry
    ? await linkTelemetryEvidence(bundleDir, options.scenario, run, options.telemetry)
    : undefined

  const summary: TriageSummary = {
    schema: 1,
    id,
    createdAt,
    scenario: options.scenario,
    run,
    failure,
    ...(options.reproduction ? { reproduction: options.reproduction } : {}),
    ...(browserEvidence ? { browser: browserEvidence } : {}),
    ...(telemetryLink ? { telemetry: telemetryLink } : {}),
  }

  const summaryPath = join(bundleDir, SUMMARY_FILE_NAME)
  await atomicWriteText(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)
  return { bundleDir, summaryPath, summary }
}

export function createBrowserTriageRecorder(
  page: Page,
  options?: BrowserTriageRecorderOptions,
): BrowserTriageRecorder {
  const outputDir = resolveTriageOutputDir(options?.outputDir, {
    env: options?.env,
    repoRoot: options?.repoRoot,
  })
  const maxKeyframes = Math.max(1, options?.maxKeyframes ?? DEFAULT_MAX_KEYFRAMES)
  const consoleErrors: TriageConsoleError[] = []
  const pageErrors: TriagePageError[] = []
  const keyframes: BufferedTriageKeyframe[] = []

  const onConsole = (message: { type(): string; text(): string; location(): { url: string; lineNumber: number; columnNumber: number } }) => {
    if (message.type() !== 'error') return
    const loc = message.location()
    consoleErrors.push({
      type: message.type(),
      text: redactTriageText(message.text(), 1024),
      ...(loc.url ? { location: { url: loc.url, lineNumber: loc.lineNumber, columnNumber: loc.columnNumber } } : {}),
      timestamp: new Date().toISOString(),
    })
  }

  const onPageError = (error: Error) => {
    pageErrors.push({
      name: error.name || 'Error',
      message: redactTriageText(error.message, 1024),
      ...(error.stack ? { stack: redactTriageText(error.stack, 2048) } : {}),
      timestamp: new Date().toISOString(),
    })
  }

  page.on('console', onConsole)
  page.on('pageerror', onPageError)

  return {
    outputDir,
    async captureKeyframe(stage: string, frameOptions?: { fullPage?: boolean }): Promise<boolean> {
      if (!outputDir) return false
      const buffer = await page.screenshot({ fullPage: frameOptions?.fullPage ?? false })
      keyframes.push({ stage, capturedAt: new Date().toISOString(), buffer })
      while (keyframes.length > maxKeyframes) keyframes.shift()
      return true
    },
    async captureFailure(captureOptions) {
      return captureBrowserTriageEvidence({
        ...captureOptions,
        page,
        outputDir,
        env: options?.env,
        repoRoot: options?.repoRoot,
        keyframes,
        consoleErrors,
        pageErrors,
      })
    },
    getConsoleErrors: () => [...consoleErrors],
    getPageErrors: () => [...pageErrors],
    getKeyframeCount: () => keyframes.length,
    dispose() {
      page.off('console', onConsole)
      page.off('pageerror', onPageError)
    },
  }
}

export async function openTriageTestPage(options?: OpenTriageTestPageOptions): Promise<TriageTestPageHandle> {
  const env = options?.env ?? process.env
  const outputDir = resolveTriageOutputDir(options?.outputDir, {
    env,
    repoRoot: options?.repoRoot,
  })
  const recordVideo = Boolean(outputDir) && (options?.recordVideo ?? isTriageVideoEnabled(env))
  const videoStagingDir = recordVideo && outputDir
    ? join(outputDir, '.triage-video-staging', randomUUID())
    : undefined

  const contextOptions: BrowserContextOptions | undefined = videoStagingDir
    ? { ...options?.contextOptions, recordVideo: { dir: videoStagingDir, ...options?.contextOptions?.recordVideo } }
    : options?.contextOptions

  const handle = await openTestPage(contextOptions)
  const baseRecorder = createBrowserTriageRecorder(handle.page, {
    outputDir,
    env,
    repoRoot: options?.repoRoot,
    maxKeyframes: options?.maxKeyframes,
  })

  let lastCapture: TriageCaptureResult | undefined
  let closed = false

  const triage: BrowserTriageRecorder = {
    get outputDir() { return baseRecorder.outputDir },
    captureKeyframe: (stage, frameOptions) => baseRecorder.captureKeyframe(stage, frameOptions),
    async captureFailure(captureOptions) {
      const result = await baseRecorder.captureFailure(captureOptions)
      if (result) lastCapture = result
      return result
    },
    getConsoleErrors: () => baseRecorder.getConsoleErrors(),
    getPageErrors: () => baseRecorder.getPageErrors(),
    getKeyframeCount: () => baseRecorder.getKeyframeCount(),
    dispose: () => baseRecorder.dispose(),
  }

  return {
    context: handle.context as BrowserContext,
    page: handle.page,
    triage,
    async close(): Promise<void> {
      if (closed) return
      closed = true
      baseRecorder.dispose()
      const video = recordVideo ? handle.page.video() : null
      try {
        await handle.close()
        if (video && lastCapture) {
          const recordedPath = await video.path()
          if (existsSync(recordedPath)) {
            const targetVideoPath = join(lastCapture.bundleDir, 'failure-video.webm')
            await rename(recordedPath, targetVideoPath)
            const updated: TriageSummary = {
              ...lastCapture.summary,
              browser: lastCapture.summary.browser
                ? { ...lastCapture.summary.browser, videoPath: targetVideoPath }
                : undefined,
            }
            await atomicWriteText(lastCapture.summaryPath, `${JSON.stringify(updated, null, 2)}\n`)
            lastCapture.summary = updated
          }
        }
      } finally {
        if (videoStagingDir) {
          await rm(videoStagingDir, { recursive: true, force: true })
        }
      }
    },
  }
}

export async function runWithTriageEvidence<T>(
  options: Omit<CaptureTriageEvidenceOptions, 'error'> & {
    onCaptured?: (result: TriageCaptureResult) => void
  },
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    const result = await captureBrowserTriageEvidence({ ...options, error })
    if (result && options.onCaptured) options.onCaptured(result)
    throw error
  }
}

export async function readTriageSummary(summaryPath: string): Promise<TriageSummary> {
  const info = await stat(summaryPath)
  if (info.size > MAX_SUMMARY_BYTES) {
    throw new Error(`triage summary exceeds max size (${MAX_SUMMARY_BYTES} bytes): ${summaryPath}`)
  }
  const parsed = JSON.parse(await readFile(summaryPath, 'utf8')) as Partial<TriageSummary>
  if (
    parsed.schema !== 1
    || typeof parsed.id !== 'string'
    || typeof parsed.createdAt !== 'string'
    || typeof parsed.scenario !== 'string'
    || !parsed.failure
    || typeof parsed.failure.signature !== 'string'
    || typeof parsed.failure.errorType !== 'string'
    || typeof parsed.failure.message !== 'string'
  ) {
    throw new Error(`invalid triage summary schema: ${summaryPath}`)
  }
  return parsed as TriageSummary
}

async function collectSummaryPaths(directory: string): Promise<string[]> {
  const info = await stat(directory)
  if (!info.isDirectory()) {
    throw new Error(`triage directory is not a directory: ${directory}`)
  }
  const found: string[] = []
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const fullPath = join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath)
      } else if (entry.isFile() && entry.name === SUMMARY_FILE_NAME) {
        found.push(fullPath)
      }
    }
  }
  await walk(directory)
  return found
}

export async function summarizeTriageDirectory(directory: string): Promise<TriageDirectoryReport> {
  const resolvedDir = resolve(directory)
  const summaryPaths = await collectSummaryPaths(resolvedDir)
  const groupsMap = new Map<string, {
    signature: string
    errorType: string
    errorCode?: string
    location?: string
    count: number
    scenarios: Set<string>
    sampleMessage: string
    expected?: string
    actual?: string
    reproductionCommands: Set<string>
    summaryPaths: string[]
    screenshots: Set<string>
    telemetryEvidencePaths: Set<string>
    firstSeenAt: string
    lastSeenAt: string
  }>()
  const invalidFiles: Array<{ path: string; error: string }> = []
  let totalFailures = 0

  for (const summaryPath of summaryPaths) {
    let summary: TriageSummary
    try {
      summary = await readTriageSummary(summaryPath)
    } catch (error) {
      invalidFiles.push({
        path: summaryPath,
        error: error instanceof Error ? error.message : String(error),
      })
      continue
    }

    totalFailures++
    const { failure } = summary
    let group = groupsMap.get(failure.signature)
    if (!group) {
      group = {
        signature: failure.signature,
        errorType: failure.errorType,
        ...(failure.errorCode ? { errorCode: failure.errorCode } : {}),
        ...(failure.location ? { location: failure.location } : {}),
        count: 0,
        scenarios: new Set<string>(),
        sampleMessage: failure.message,
        ...(failure.expected !== undefined ? { expected: failure.expected } : {}),
        ...(failure.actual !== undefined ? { actual: failure.actual } : {}),
        reproductionCommands: new Set<string>(),
        summaryPaths: [],
        screenshots: new Set<string>(),
        telemetryEvidencePaths: new Set<string>(),
        firstSeenAt: summary.createdAt,
        lastSeenAt: summary.createdAt,
      }
      groupsMap.set(failure.signature, group)
    }

    group.count++
    group.scenarios.add(summary.scenario)
    group.summaryPaths.push(summaryPath)
    if (summary.reproduction?.cliCommand) group.reproductionCommands.add(summary.reproduction.cliCommand)
    if (summary.browser?.screenshots.highlighted) group.screenshots.add(summary.browser.screenshots.highlighted)
    if (summary.browser?.screenshots.fullPage) group.screenshots.add(summary.browser.screenshots.fullPage)
    if (summary.telemetry?.evidencePath) group.telemetryEvidencePaths.add(summary.telemetry.evidencePath)
    if (summary.createdAt < group.firstSeenAt) group.firstSeenAt = summary.createdAt
    if (summary.createdAt > group.lastSeenAt) group.lastSeenAt = summary.createdAt
  }

  const groups: TriageRootCauseGroup[] = [...groupsMap.values()]
    .map(group => ({
      signature: group.signature,
      errorType: group.errorType,
      ...(group.errorCode ? { errorCode: group.errorCode } : {}),
      ...(group.location ? { location: group.location } : {}),
      count: group.count,
      scenarios: [...group.scenarios].sort(),
      sampleMessage: group.sampleMessage,
      ...(group.expected !== undefined ? { expected: group.expected } : {}),
      ...(group.actual !== undefined ? { actual: group.actual } : {}),
      reproductionCommands: [...group.reproductionCommands].sort(),
      summaryPaths: group.summaryPaths,
      screenshots: [...group.screenshots].sort(),
      telemetryEvidencePaths: [...group.telemetryEvidencePaths].sort(),
      firstSeenAt: group.firstSeenAt,
      lastSeenAt: group.lastSeenAt,
    }))
    .sort((a, b) => (b.count - a.count) || a.signature.localeCompare(b.signature))

  return {
    directory: resolvedDir,
    generatedAt: new Date().toISOString(),
    totalFailures,
    uniqueRootCauses: groups.length,
    groups,
    invalidFiles,
  }
}

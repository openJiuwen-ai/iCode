// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, stat, mkdtemp, rm } from 'node:fs/promises'
import { extname, resolve, isAbsolute, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { atomicWrite } from '../../../framework/shared/atomic-file/atomic-file.js'
import { checkedProjectBlueprint, type ProjectBlueprintInput } from '@icode-teams/plugin-sdk/foundation/workspace'
import type {
  DeliveryRelease,
  DeliveryReleaseStatus,
  QualityMapInput,
  RunBrief,
  RunEvidenceFrameRef,
  TestingPage,
} from './contracts/index.js'
import { canonical, checkedCatalog, checkedEvidenceObjectKey, checkedMap, record } from './contracts/index.js'
import {
  businessE2eTestingBundle,
  checkedTestingBundle,
  codexE2eTestingBundle,
  platformAcceptanceTestingBundle,
  type PlatformAcceptanceSummary,
  type BusinessSummary,
  type CodexRunnerSummary,
  type ImportContext,
  type TestingBundle,
} from './adapters.js'
import { dfxRun, launchOutcome, type DfxOutcome } from './dfx-results.js'
import { computeReleaseReadinessForRange, type RepositoryRunReference } from './releases.js'

const exec = promisify(execFile)
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,127}$/
const HTTP_TIMEOUT_MS = 120_000
export const HTTP_TRANSIENT_RETRY_DELAYS_MS = [2_000, 5_000, 15_000] as const
const RETRYABLE_HTTP_STATUSES = new Set([502, 503, 504])
const RETRYABLE_TRANSPORT_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  'ECONNREFUSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
])

function transientHttpFailureLabel(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const err = error as { status?: unknown; name?: unknown; code?: unknown; cause?: unknown }
  if (typeof err.status === 'number') {
    return RETRYABLE_HTTP_STATUSES.has(err.status) ? `HTTP ${err.status}` : null
  }
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return String(err.name)
  const code = typeof err.code === 'string'
    ? err.code
    : (err.cause && typeof err.cause === 'object' && typeof (err.cause as { code?: unknown }).code === 'string'
        ? (err.cause as { code: string }).code
        : undefined)
  if (code && RETRYABLE_TRANSPORT_CODES.has(code)) return code
  return null
}

async function retryTransientHttp<T>(
  operation: () => Promise<T>,
  label: string,
  delaysMs: readonly number[] = HTTP_TRANSIENT_RETRY_DELAYS_MS,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      const reason = transientHttpFailureLabel(error)
      if (!reason || attempt >= delaysMs.length) throw error
      const delayMs = delaysMs[attempt]!
      process.stderr.write(`${label} transient ${reason}, retry ${attempt + 1}/${delaysMs.length} in ${(delayMs / 1000).toFixed(1)}s\n`)
      await sleep(delayMs)
    }
  }
}

export const DEFAULT_API_TOKEN_ENV = 'TEAMS_API_TOKEN'
export const DEFAULT_SERVICE_URL_ENV = 'TEAMS_SERVICE_URL'

export interface TestingTransportOptions {
  client?: string
  serviceUrl?: string
  tokenEnv?: string
  projectId: string
  env?: NodeJS.ProcessEnv
  retryDelaysMs?: readonly number[]
}

export interface SubmitTestingOptions extends TestingTransportOptions {
  activate: boolean
  map?: QualityMapInput
  blueprint?: ProjectBlueprintInput
}

export interface SubmitTestingResult {
  blueprintId?: string
  blueprintSkipped?: boolean
  catalogId?: string
  catalogSkipped?: boolean
  mapId?: string
  mapSkipped?: boolean
  runs: number
  prImpacts?: number
  readiness?: number
  releases?: number
}

export async function readTestingJson(path: string): Promise<unknown> {
  if ((await stat(path)).size > 64 * 1024 * 1024) throw new Error('Quality input exceeds 64 MiB')
  return JSON.parse(await readFile(path, 'utf8'))
}
export async function writeTestingJson(path: string, value: unknown): Promise<void> { await atomicWrite(resolve(path), JSON.stringify(value, null, 2) + '\n', 0o600) }
export async function writeTestingText(path: string, value: string): Promise<void> { await atomicWrite(resolve(path), value, 0o600) }

export function checkedServiceOrigin(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('Invalid service URL; expected an HTTPS origin or local loopback HTTP origin')
  }
  if (
    parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
    || (parsed.pathname !== '/' && parsed.pathname !== '')
    || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname)))
  ) {
    throw new Error('Service URL must be an HTTPS origin or local loopback HTTP origin without path, query, or credentials')
  }
  return parsed.origin
}

function checkedTokenEnvName(value: string): string {
  if (!ENV_NAME_RE.test(value)) {
    throw new Error(`Invalid API token environment variable name: ${value}`)
  }
  return value
}

function readApiTokenFromEnv(tokenEnv: string, env: NodeJS.ProcessEnv): string {
  const name = checkedTokenEnvName(tokenEnv)
  const token = env[name]?.trim()
  if (!token) {
    throw new Error(`API token environment variable ${name} is required for HTTP Token submission`)
  }
  if (!token.startsWith('ict_')) {
    throw new Error(`API token in ${name} must be a scoped API token with prefix ict_`)
  }
  return token
}

interface ResolvedTransport {
  mode: 'client' | 'http'
  client?: string
  serviceOrigin?: string
  token?: string
}

function resolveTransport(options: { client?: string; serviceUrl?: string; tokenEnv?: string; env?: NodeJS.ProcessEnv }): ResolvedTransport {
  const env = options.env ?? process.env
  const hasClient = Boolean(options.client)
  const hasHttp = Boolean(options.serviceUrl) || Boolean(options.tokenEnv)
  if (hasClient && hasHttp) {
    throw new Error('Submission modes are mutually exclusive: choose either --client or --service-url/TEAMS_API_TOKEN, not both')
  }
  if (hasClient) {
    if (!isAbsolute(options.client!)) {
      throw new Error('Submit requires an explicit absolute client executable path')
    }
    return { mode: 'client', client: options.client! }
  }
  if (options.serviceUrl) {
    const serviceOrigin = checkedServiceOrigin(options.serviceUrl)
    const token = readApiTokenFromEnv(options.tokenEnv ?? DEFAULT_API_TOKEN_ENV, env)
    return { mode: 'http', serviceOrigin, token }
  }
  throw new Error('Submit requires either --service-url (or TEAMS_SERVICE_URL + TEAMS_API_TOKEN) or --client')
}

async function callBusinessHttp(
  serviceOrigin: string,
  token: string,
  componentId: string,
  input: unknown,
  operationId?: string,
  retryDelaysMs?: readonly number[],
): Promise<unknown> {
  const url = new URL(`/business/${componentId}/call`, serviceOrigin)
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
    ...(operationId ? { 'x-icode-operation-id': operationId } : {}),
  }
  const body = JSON.stringify({ input })
  return retryTransientHttp(async () => {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      redirect: 'error',
    })
    const raw = await response.text()
    let parsed: unknown
    try {
      parsed = raw ? JSON.parse(raw) : undefined
    } catch {
      parsed = undefined
    }
    if (!response.ok) {
      const detail = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof (parsed as { error?: unknown }).error === 'string'
        ? `: ${(parsed as { error: string }).error}`
        : ''
      const code = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof (parsed as { code?: unknown }).code === 'string'
        ? (parsed as { code: string }).code
        : undefined
      throw Object.assign(
        new Error(`HTTP business call to ${componentId} failed (${response.status})${detail}`),
        { status: response.status, ...(code ? { code } : {}) },
      )
    }
    return parsed
  }, `project-testing HTTP (${componentId})`, retryDelaysMs)
}

async function invokeClientCli(client: string, projectId: string, args: string[]): Promise<unknown> {
  const { stdout } = await exec(client, ['business', ...args, '--project', projectId, '--json'], {
    maxBuffer: 8 * 1024 * 1024,
    timeout: HTTP_TIMEOUT_MS,
    killSignal: 'SIGTERM',
  })
  const result = JSON.parse(stdout) as { status: string; value?: unknown; error?: { message: string } }
  if (result.status !== 'ok') throw new Error(result.error?.message ?? 'Quality request did not complete')
  return result.value
}

export async function publishedTelemetryIds(
  options: TestingTransportOptions, sourceId: string, deployment: string, since: string,
): Promise<Set<string>> {
  const transport = resolveTransport(options)
  const ids = new Set<string>()
  let offset = 0
  while (true) {
    const page = transport.mode === 'http'
      ? await callBusinessHttp(transport.serviceOrigin!, transport.token!, 'project-testing-server', {
          action: 'quality.run.list', projectId: options.projectId, sourceId, targetIdentity: deployment,
          telemetryOnly: true, limit: 100, offset,
        }) as TestingPage<RunBrief>
      : await invokeClientCli(transport.client!, options.projectId, [
          'quality', 'run', 'list', '--source', sourceId, '--target', deployment,
          '--telemetry-only', '--limit', '100', '--offset', String(offset),
        ]) as TestingPage<RunBrief>
    if (!Array.isArray(page?.items) || typeof page.hasMore !== 'boolean') throw new Error('Invalid telemetry history')
    for (const item of page.items) {
      if (Date.parse(item.finishedAt!) <= Date.parse(since)) return ids
      ids.add(item.external.runId)
    }
    if (!page.hasMore) return ids
    if (page.nextOffset === null || !(page.nextOffset > offset)) throw new Error('Invalid telemetry pagination')
    offset = page.nextOffset
  }
}

export async function fetchProjectTestingRuns(
  options: TestingTransportOptions & { sourceId?: string; limit?: number; hasCaseOutcomes?: boolean },
): Promise<RepositoryRunReference[]> {
  if (!options.projectId) throw new Error('Fetching project testing runs requires an explicit project ID')
  const transport = resolveTransport(options)
  const maxRuns = Math.max(1, Math.min(options.limit ?? 200, 500))
  const hasCaseOutcomes = options.hasCaseOutcomes !== false
  const items: RepositoryRunReference[] = []
  let offset = 0
  while (items.length < maxRuns) {
    const pageLimit = Math.min(100, maxRuns - items.length)
    const page = transport.mode === 'http'
      ? await callBusinessHttp(transport.serviceOrigin!, transport.token!, 'project-testing-server', {
          action: 'quality.run.list',
          projectId: options.projectId,
          ...(options.sourceId ? { sourceId: options.sourceId } : {}),
          includeOutcomes: true,
          ...(hasCaseOutcomes ? { hasCaseOutcomes: true } : {}),
          offset,
          limit: pageLimit,
        }) as TestingPage<RunBrief>
      : await invokeClientCli(transport.client!, options.projectId, [
          'quality', 'run', 'list',
          ...(options.sourceId ? ['--source', options.sourceId] : []),
          '--include-outcomes',
          ...(hasCaseOutcomes ? ['--has-case-outcomes'] : []),
          '--offset', String(offset),
          '--limit', String(pageLimit),
        ]) as TestingPage<RunBrief>
    const batch = Array.isArray(page?.items) ? page.items : []
    for (const brief of batch) {
      if (!brief.report) continue
      items.push({
        runId: brief.runId,
        sourceId: brief.sourceId,
        target: brief.target,
        profile: brief.profile,
        outcome: brief.outcome,
        report: brief.report,
        ...(brief.caseOutcomes ? { caseOutcomes: brief.caseOutcomes } : {}),
        ...(brief.startedAt ? { startedAt: brief.startedAt } : {}),
        ...(brief.finishedAt ? { finishedAt: brief.finishedAt } : {}),
        ...(brief.importedAt ? { importedAt: brief.importedAt } : {}),
      })
    }
    if (!page?.hasMore || page.nextOffset === null || !batch.length) break
    offset = page.nextOffset
  }
  return items
}

export async function fetchProjectTestingReleases(
  options: TestingTransportOptions & { sourceId?: string; status?: DeliveryReleaseStatus; limit?: number },
): Promise<DeliveryRelease[]> {
  if (!options.projectId) throw new Error('Fetching delivery releases requires an explicit project ID')
  const transport = resolveTransport(options)
  const limit = Math.max(1, Math.min(options.limit ?? 50, 100))
  const page = transport.mode === 'http'
    ? await callBusinessHttp(transport.serviceOrigin!, transport.token!, 'project-testing-server', {
        action: 'quality.release.list',
        projectId: options.projectId,
        ...(options.sourceId ? { sourceId: options.sourceId } : {}),
        ...(options.status ? { status: options.status } : {}),
        limit,
      }) as TestingPage<DeliveryRelease>
    : await invokeClientCli(transport.client!, options.projectId, [
        'quality', 'release', 'list',
        ...(options.sourceId ? ['--source', options.sourceId] : []),
        ...(options.status ? ['--status', options.status] : []),
        '--limit', String(limit),
      ]) as TestingPage<DeliveryRelease>
  return Array.isArray(page?.items) ? page.items : []
}

export async function fetchProjectTestingRelease(
  options: TestingTransportOptions & { sourceId: string; releaseKey: string },
): Promise<DeliveryRelease | null> {
  if (!options.projectId) throw new Error('Fetching delivery release requires an explicit project ID')
  const transport = resolveTransport(options)
  try {
    const result = transport.mode === 'http'
      ? await callBusinessHttp(transport.serviceOrigin!, transport.token!, 'project-testing-server', {
          action: 'quality.release.get',
          projectId: options.projectId,
          sourceId: options.sourceId,
          releaseKey: options.releaseKey,
        }) as DeliveryRelease | null
      : await invokeClientCli(transport.client!, options.projectId, [
          'quality', 'release', 'get',
          '--source', options.sourceId,
          '--release-key', options.releaseKey,
        ]) as DeliveryRelease | null
    return result ?? null
  } catch (error) {
    const status = (error as { status?: number }).status
    const message = error instanceof Error ? error.message : ''
    if (status === 404 || /not found/i.test(message)) return null
    throw error
  }
}

export async function submitTestingBundle(raw: unknown | undefined, options: SubmitTestingOptions): Promise<SubmitTestingResult> {
  if (!options.projectId) throw new Error('Submit requires an explicit project ID')
  const transport = resolveTransport(options)
  const bundle: TestingBundle | undefined = raw === undefined ? undefined : checkedTestingBundle(raw)
  const map: QualityMapInput | undefined = options.map === undefined ? undefined : checkedMap(options.map)
  const blueprint: ProjectBlueprintInput | undefined = options.blueprint === undefined ? undefined : checkedProjectBlueprint(options.blueprint)
  if (!bundle && !map && !blueprint) {
    throw new Error('Submit requires at least one of bundle, map, or blueprint')
  }

  const operation = (input: unknown) => `quality:${createHash('sha256').update(canonical(input)).digest('hex')}`
  const directory = transport.mode === 'client' ? await mkdtemp(join(tmpdir(), 'teams-quality-import-')) : undefined

  const invokeCli = async (args: string[]) => {
    const { stdout } = await exec(transport.client!, ['business', ...args, '--project', options.projectId, '--json'], {
      maxBuffer: 4 * 1024 * 1024,
      timeout: HTTP_TIMEOUT_MS,
      killSignal: 'SIGTERM',
    })
    const result = JSON.parse(stdout) as { status: string; value?: unknown; error?: { message: string } }
    if (result.status !== 'ok') throw new Error(result.error?.message ?? 'Quality ingestion did not complete')
    return result.value
  }

  const callTesting = async (payload: Record<string, unknown>, operationId?: string) =>
    callBusinessHttp(transport.serviceOrigin!, transport.token!, 'project-testing-server', { projectId: options.projectId, ...payload }, operationId, options.retryDelaysMs)

  const callProjectBlueprint = async (payload: Record<string, unknown>, operationId?: string) =>
    callBusinessHttp(transport.serviceOrigin!, transport.token!, 'project-blueprint-server', { projectId: options.projectId, ...payload }, operationId, options.retryDelaysMs)

  try {
    let blueprintId: string | undefined
    let blueprintSkipped = false
    if (blueprint) {
      blueprintId = createHash('sha256').update(canonical(blueprint)).digest('hex')
      const current = transport.mode === 'http'
        ? await callProjectBlueprint({ action: 'project.blueprint.get' }) as { blueprint: { blueprintId: string } | null }
        : await invokeCli(['projects', 'blueprint', 'get']) as { blueprint: { blueprintId: string } | null }
      const expectedBlueprintId = current?.blueprint?.blueprintId ?? null
      if (expectedBlueprintId === blueprintId) {
        blueprintSkipped = true
      } else {
        const opId = operation({ blueprint, expectedBlueprintId })
        const published = transport.mode === 'http'
          ? await callProjectBlueprint({ action: 'project.blueprint.publish', operationId: opId, expectedBlueprintId, blueprint }, opId) as { blueprint: { blueprintId: string } | null }
          : await (async () => {
              const path = join(directory!, 'blueprint.json')
              await writeTestingJson(path, blueprint)
              return await invokeCli(['projects', 'blueprint', 'publish', '--operation-id', opId, '--expected-blueprint', expectedBlueprintId ?? 'none', '--input-file', path]) as { blueprint: { blueprintId: string } | null }
            })()
        if (published?.blueprint?.blueprintId !== blueprintId) throw new Error('Published blueprint identity mismatch')
      }
    }

    let catalogId: string | undefined
    let catalogSkipped = false
    let mapId: string | undefined
    let mapSkipped = false
    const runs = bundle?.runs ?? []
    const prImpacts = bundle?.prImpacts ?? []
    const readinessItems = [
      ...(bundle?.readiness ? [bundle.readiness] : []),
      ...(bundle?.readinessList ?? []),
    ]
    const releases = bundle?.releases ?? []

    const hasQualityPayload = Boolean(bundle?.catalog || map || runs.length || prImpacts.length || readinessItems.length || releases.length)
    if (hasQualityPayload) {
      const targetSourceId = bundle?.catalog?.sourceId ?? map?.sourceId ?? runs[0]?.sourceId ?? prImpacts[0]?.sourceId ?? readinessItems[0]?.sourceId ?? releases[0]?.sourceId
      const sources = transport.mode === 'http'
        ? await callTesting({ action: 'quality.source.list' }) as { items: Array<{ sourceId: string; revision: number; currentCatalogId?: string }> }
        : await invokeCli(['quality', 'source', 'list']) as { items: Array<{ sourceId: string; revision: number; currentCatalogId?: string }> }
      const source = sources.items.find(x => x.sourceId === targetSourceId)
      if (!source) throw new Error('Register the quality source and reporting subjects before submitting')

      if (bundle?.catalog) {
        catalogId = createHash('sha256').update(canonical(bundle.catalog)).digest('hex')
        if (source.currentCatalogId === catalogId) {
          catalogSkipped = true
        } else {
          const activate = options.activate
          const opId = operation({ catalog: bundle.catalog, activate, revision: source.revision })
          const published = transport.mode === 'http'
            ? await callTesting({ action: 'quality.catalog.publish', catalog: bundle.catalog, activate, expectedRevision: source.revision, operationId: opId }, opId) as { catalogId: string }
            : await (async () => {
                const path = join(directory!, 'catalog.json')
                await writeTestingJson(path, bundle.catalog)
                return await invokeCli(['quality', 'catalog', 'publish', '--expected-revision', String(source.revision), '--operation-id', opId, '--input-file', path, ...(activate ? ['--activate'] : [])]) as { catalogId: string }
              })()
          if (published.catalogId !== catalogId) throw new Error('Published catalog identity mismatch')
        }
      }

      if (map) {
        mapId = createHash('sha256').update(canonical(map)).digest('hex')
        const currentMap = transport.mode === 'http'
          ? await callTesting({ action: 'quality.map.get' }) as { mapId?: string } | null
          : await invokeCli(['quality', 'map', 'get']) as { mapId?: string } | null
        const expectedMapId = currentMap?.mapId ?? null
        if (expectedMapId === mapId) {
          mapSkipped = true
        } else {
          const opId = operation({ map, expectedMapId })
          const published = transport.mode === 'http'
            ? await callTesting({ action: 'quality.map.publish', map, expectedMapId, operationId: opId }, opId) as { mapId: string }
            : await (async () => {
                const path = join(directory!, 'map.json')
                await writeTestingJson(path, map)
                return await invokeCli(['quality', 'map', 'publish', '--operation-id', opId, '--input-file', path, ...(expectedMapId ? ['--expected-map', expectedMapId] : [])]) as { mapId: string }
              })()
          if (published.mapId !== mapId) throw new Error('Published map identity mismatch')
        }
      }

      for (let i = 0; i < runs.length; i++) {
        const run = runs[i]!
        const opId = operation(run)
        if (transport.mode === 'http') {
          await callTesting({ action: 'quality.run.import', run, operationId: opId }, opId)
        } else {
          const path = join(directory!, `run-${i}.json`)
          await writeTestingJson(path, run)
          await invokeCli(['quality', 'run', 'import', '--operation-id', opId, '--input-file', path])
        }
      }

      for (let i = 0; i < prImpacts.length; i++) {
        const impact = prImpacts[i]!
        const opId = operation(impact)
        if (transport.mode === 'http') {
          await callTesting({ action: 'quality.pr-impact.import', impact, operationId: opId }, opId)
        } else {
          const path = join(directory!, `pr-impact-${i}.json`)
          await writeTestingJson(path, impact)
          await invokeCli(['quality', 'pr-impact', 'import', '--operation-id', opId, '--input-file', path])
        }
      }

      for (let i = 0; i < readinessItems.length; i++) {
        const readinessItem = readinessItems[i]!
        const opId = operation(readinessItem)
        if (transport.mode === 'http') {
          await callTesting({ action: 'quality.readiness.publish', readiness: readinessItem, operationId: opId }, opId)
        } else {
          const path = join(directory!, `readiness-${i}.json`)
          await writeTestingJson(path, readinessItem)
          await invokeCli(['quality', 'readiness', 'publish', '--operation-id', opId, '--input-file', path])
        }
      }

      for (let i = 0; i < releases.length; i++) {
        const release = releases[i]!
        const opId = operation(release)
        if (transport.mode === 'http') {
          await callTesting({ action: 'quality.release.publish', release, operationId: opId }, opId)
        } else {
          const path = join(directory!, `release-${i}.json`)
          await writeTestingJson(path, release)
          await invokeCli(['quality', 'release', 'publish', '--operation-id', opId, '--input-file', path])
        }
      }
    }

    return {
      ...(blueprintId ? { blueprintId, ...(blueprintSkipped ? { blueprintSkipped: true } : {}) } : {}),
      ...(catalogId ? { catalogId, ...(catalogSkipped ? { catalogSkipped: true } : {}) } : {}),
      ...(mapId ? { mapId, ...(mapSkipped ? { mapSkipped: true } : {}) } : {}),
      runs: runs.length,
      ...(prImpacts.length ? { prImpacts: prImpacts.length } : {}),
      ...(readinessItems.length ? { readiness: readinessItems.length } : {}),
      ...(releases.length ? { releases: releases.length } : {}),
    }
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true })
  }
}

interface ReadinessRecomputeTarget {
  fromCommit: string
  toCommit: string
  targetVersion: string
  fromLabel?: string
  root?: string
  noGraph?: boolean
}

interface TestingConnectionConfig {
  catalogFile?: string
  context: Record<string, unknown>
  projectId: string
  activate: boolean
  client?: string
  serviceUrl?: string
  tokenEnv?: string
  readinessTarget?: ReadinessRecomputeTarget
}

async function readTestingConnection(path: string, requireCatalog: boolean, env: NodeJS.ProcessEnv): Promise<TestingConnectionConfig> {
  const connection = record(await readTestingJson(path))
  const allowedKeys = ['schemaVersion', 'catalogFile', 'context', 'client', 'serviceUrl', 'tokenEnv', 'projectId', 'activate', 'readinessTarget']
  if (
    connection.schemaVersion !== 2
    || Object.keys(connection).some(k => !allowedKeys.includes(k))
    || typeof connection.projectId !== 'string'
    || !connection.projectId
    || typeof connection.activate !== 'boolean'
  ) {
    throw new Error('Invalid business quality connection')
  }
  if (requireCatalog && (typeof connection.catalogFile !== 'string' || !isAbsolute(connection.catalogFile))) {
    throw new Error('Invalid business quality connection')
  }
  if (connection.catalogFile !== undefined && (typeof connection.catalogFile !== 'string' || !isAbsolute(connection.catalogFile))) {
    throw new Error('Invalid business quality connection')
  }
  const hasClient = connection.client !== undefined
  const hasHttp = connection.serviceUrl !== undefined || connection.tokenEnv !== undefined
  if (hasClient === hasHttp) {
    throw new Error('Invalid business quality connection: configure either client or serviceUrl/tokenEnv')
  }
  if (hasClient && (typeof connection.client !== 'string' || !isAbsolute(connection.client))) {
    throw new Error('Invalid business quality connection')
  }
  if (hasHttp) {
    if (typeof connection.serviceUrl !== 'string') throw new Error('Invalid business quality connection')
    if (connection.tokenEnv !== undefined && typeof connection.tokenEnv !== 'string') throw new Error('Invalid business quality connection')
    resolveTransport({
      serviceUrl: connection.serviceUrl,
      tokenEnv: (connection.tokenEnv as string | undefined) ?? DEFAULT_API_TOKEN_ENV,
      env,
    })
  }
  let readinessTarget: ReadinessRecomputeTarget | undefined
  if (connection.readinessTarget !== undefined) {
    const rt = record(connection.readinessTarget)
    const rtAllowed = ['fromCommit', 'toCommit', 'targetVersion', 'fromLabel', 'root', 'noGraph']
    if (
      Object.keys(rt).some(k => !rtAllowed.includes(k))
      || typeof rt.fromCommit !== 'string' || !rt.fromCommit
      || typeof rt.toCommit !== 'string' || !rt.toCommit
      || typeof rt.targetVersion !== 'string' || !rt.targetVersion
      || (rt.fromLabel !== undefined && typeof rt.fromLabel !== 'string')
      || (rt.root !== undefined && typeof rt.root !== 'string')
      || (rt.noGraph !== undefined && typeof rt.noGraph !== 'boolean')
    ) {
      throw new Error('Invalid business quality connection: invalid readinessTarget')
    }
    readinessTarget = {
      fromCommit: rt.fromCommit,
      toCommit: rt.toCommit,
      targetVersion: rt.targetVersion,
      ...(rt.fromLabel !== undefined ? { fromLabel: rt.fromLabel } : {}),
      ...(rt.root !== undefined ? { root: rt.root } : {}),
      ...(rt.noGraph !== undefined ? { noGraph: rt.noGraph } : {}),
    }
  }
  const rawContext = record(connection.context)
  return {
    ...(connection.catalogFile !== undefined ? { catalogFile: connection.catalogFile as string } : {}),
    context: rawContext,
    projectId: connection.projectId,
    activate: connection.activate,
    ...(hasClient ? { client: connection.client as string } : {}),
    ...(hasHttp ? { serviceUrl: connection.serviceUrl as string, tokenEnv: (connection.tokenEnv as string | undefined) ?? DEFAULT_API_TOKEN_ENV } : {}),
    ...(readinessTarget ? { readinessTarget } : {}),
  }
}

async function publishRefreshedReadiness(
  connection: TestingConnectionConfig,
  sourceId: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (!connection.readinessTarget) return
  const transportOpts: TestingTransportOptions = {
    ...(connection.client ? { client: connection.client } : { serviceUrl: connection.serviceUrl, tokenEnv: connection.tokenEnv }),
    projectId: connection.projectId,
    env,
  }
  const runs = await fetchProjectTestingRuns({ ...transportOpts, sourceId })
  const { readiness } = await computeReleaseReadinessForRange({
    root: connection.readinessTarget.root,
    sourceId,
    fromCommit: connection.readinessTarget.fromCommit,
    toCommit: connection.readinessTarget.toCommit,
    fromLabel: connection.readinessTarget.fromLabel,
    targetVersion: connection.readinessTarget.targetVersion,
    runs,
    noGraph: connection.readinessTarget.noGraph,
  })
  await submitTestingBundle({ schemaVersion: 2, runs: [], readiness }, { ...transportOpts, activate: false })
}

export interface UploadEvidenceContentOptions {
  serviceUrl: string
  tokenEnv?: string
  projectId: string
  sourceId: string
  objectKey: string
  bytes: Uint8Array
  contentType: string
  env?: NodeJS.ProcessEnv
  retryDelaysMs?: readonly number[]
}

export interface UploadedEvidenceContent {
  objectKey: string
  sha256: string
  sizeBytes: number
  contentType: string
}

export async function uploadQualityEvidenceContent(options: UploadEvidenceContentOptions): Promise<UploadedEvidenceContent> {
  const serviceOrigin = checkedServiceOrigin(options.serviceUrl)
  const token = readApiTokenFromEnv(options.tokenEnv ?? DEFAULT_API_TOKEN_ENV, options.env ?? process.env)
  const objectKey = checkedEvidenceObjectKey(options.objectKey)
  const buffer = Buffer.from(options.bytes.buffer, options.bytes.byteOffset, options.bytes.byteLength)
  if (!buffer.length) throw new Error('Quality evidence upload payload must be non-empty')
  const sha256 = createHash('sha256').update(buffer).digest('hex')
  const contentMd5Base64 = createHash('md5').update(buffer).digest('base64')
  const reference = {
    projectId: options.projectId,
    sourceId: options.sourceId,
    objectKey,
    sha256,
    sizeBytes: buffer.length,
    contentType: options.contentType,
    contentMd5Base64,
  }
  const encodedRef = Buffer.from(JSON.stringify(reference), 'utf8').toString('base64url')
  const url = new URL('/business/project-testing-server/content-upload', serviceOrigin)
  await retryTransientHttp(async () => {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/octet-stream',
        'content-length': String(buffer.length),
        'x-icode-content-reference': encodedRef,
      },
      body: new Uint8Array(buffer),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      redirect: 'error',
    })
    if (!response.ok) {
      const raw = await response.text()
      throw Object.assign(
        new Error(`HTTP quality evidence upload failed (${response.status}): ${raw.slice(0, 200)}`),
        { status: response.status },
      )
    }
  }, 'project-testing evidence upload', options.retryDelaysMs)
  return {
    objectKey,
    sha256,
    sizeBytes: buffer.length,
    contentType: options.contentType,
  }
}

function frameContentTypeFromPath(filePath: string, explicit?: 'image/webp' | 'image/png' | 'image/jpeg'): 'image/webp' | 'image/png' | 'image/jpeg' {
  if (explicit) return explicit
  const ext = extname(filePath).toLowerCase()
  if (ext === '.webp') return 'image/webp'
  if (ext === '.png') return 'image/png'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  throw new Error(`Unsupported quality evidence frame extension: ${filePath}`)
}

function safePathSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'item'
}

export async function uploadBusinessSummaryEvidence(
  summary: BusinessSummary,
  options: {
    runDir?: string
    serviceUrl: string
    tokenEnv?: string
    projectId: string
    sourceId: string
    env?: NodeJS.ProcessEnv
  },
): Promise<BusinessSummary> {
  const runSeg = safePathSegment(summary.runId)
  const enrichedUseCases: BusinessSummary['useCases'] = []
  for (const uc of summary.useCases) {
    if (!uc.stepOutcomes?.length) {
      enrichedUseCases.push(uc)
      continue
    }
    const caseSeg = safePathSegment(uc.id)
    const nextSteps = []
    for (const step of uc.stepOutcomes) {
      const uploadedFrames: RunEvidenceFrameRef[] = [...(step.frames ?? [])]
      if (step.localFrames?.length) {
        const stageSeg = safePathSegment(step.stageId)
        const stepSeg = safePathSegment(step.stepId)
        for (let idx = 0; idx < step.localFrames.length; idx++) {
          const local = step.localFrames[idx]!
          const absPath = isAbsolute(local.localPath)
            ? local.localPath
            : options.runDir
              ? resolve(options.runDir, local.localPath)
              : resolve(local.localPath)
          const contentType = frameContentTypeFromPath(absPath, local.contentType)
          const ext = contentType === 'image/webp' ? '.webp' : contentType === 'image/png' ? '.png' : '.jpg'
          const bytes = await readFile(absPath)
          const objectKey = `evidence/${runSeg}/${caseSeg}/${stageSeg}-${stepSeg}-${idx}${ext}`
          const uploaded = await uploadQualityEvidenceContent({
            serviceUrl: options.serviceUrl,
            tokenEnv: options.tokenEnv,
            projectId: options.projectId,
            sourceId: options.sourceId,
            objectKey,
            bytes,
            contentType,
            env: options.env,
          })
          uploadedFrames.push({
            label: local.label,
            objectKey: uploaded.objectKey,
            sha256: uploaded.sha256,
            sizeBytes: uploaded.sizeBytes,
            contentType,
            ...(local.targetBox ? { targetBox: local.targetBox } : {}),
          })
        }
      }
      const { localFrames: _discarded, ...rest } = step
      nextSteps.push({
        ...rest,
        ...(uploadedFrames.length ? { frames: uploadedFrames } : {}),
      })
    }
    enrichedUseCases.push({ ...uc, stepOutcomes: nextSteps })
  }
  return { ...summary, useCases: enrichedUseCases }
}

export async function reportIdleBudget(summary: PlatformAcceptanceSummary, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (env.ICODE_TEST_EVIDENCE_DIR) {
    await writeTestingJson(join(env.ICODE_TEST_EVIDENCE_DIR, 'client-idle-budget.json'), summary)
  }
  const path = env.ICODE_IDLE_BUDGET_TESTING_CONTEXT
  if (!path) return
  const connection = await readTestingConnection(path, false, env)
  const catalog = connection.catalogFile ? checkedCatalog(await readTestingJson(connection.catalogFile)) : undefined
  const context = connection.context as unknown as ImportContext
  const bundle = platformAcceptanceTestingBundle(catalog, summary, { ...context, profile: 'dfx' })
  await submitTestingBundle(bundle, {
    ...(connection.client ? { client: connection.client } : { serviceUrl: connection.serviceUrl, tokenEnv: connection.tokenEnv }),
    projectId: connection.projectId, activate: connection.activate, env,
  })
}

export async function appendDfxResult(bundle: TestingBundle, row: DfxOutcome | undefined, output?: string, submit?: SubmitTestingOptions) {
  if (!row) return
  const derived = dfxRun(bundle.runs[0]!, row)
  bundle.runs.push(derived)
  if (output) await writeTestingJson(output, bundle)
  if (submit) await submitTestingBundle({ ...bundle, runs: [derived] }, { ...submit, activate: false })
}

export async function prepareBusinessTesting(
  path: string,
  useCases: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<(summary: BusinessSummary, output: string, options?: { runDir?: string }) => Promise<void>> {
  const connection = await readTestingConnection(path, true, env)
  const catalog = checkedCatalog(await readTestingJson(connection.catalogFile!))
  if (connection.context.sourceId !== catalog.sourceId || !useCases.length) {
    throw new Error('Invalid business quality source or selection')
  }
  const context = { ...connection.context, requiredItemKeys: useCases.map(id => `e2e:${id}`) } as unknown as ImportContext
  return async (summary, output, runOptions) => {
    const effectiveSummary = connection.serviceUrl && summary.useCases.some(uc => uc.stepOutcomes?.some(s => s.localFrames?.length))
      ? await uploadBusinessSummaryEvidence(summary, {
          runDir: runOptions?.runDir,
          serviceUrl: connection.serviceUrl,
          tokenEnv: connection.tokenEnv,
          projectId: connection.projectId,
          sourceId: context.sourceId,
          env,
        })
      : summary
    const bundle = businessE2eTestingBundle(catalog, effectiveSummary, context)
    await writeTestingJson(output, bundle)
    const submit = {
      ...(connection.client ? { client: connection.client } : { serviceUrl: connection.serviceUrl, tokenEnv: connection.tokenEnv }),
      projectId: connection.projectId,
      activate: connection.activate,
      env,
    }
    await submitTestingBundle(bundle, submit)
    await publishRefreshedReadiness(connection, context.sourceId, env)
    const performance = effectiveSummary.tracks?.performance
    if (performance) await appendDfxResult(bundle, launchOutcome(performance), output, submit)
  }
}

export async function prepareCodexTesting(
  path: string,
  useCases: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<(summary: CodexRunnerSummary, output: string) => Promise<void>> {
  const connection = await readTestingConnection(path, false, env)
  const catalog = connection.catalogFile ? checkedCatalog(await readTestingJson(connection.catalogFile)) : undefined
  if ((catalog && connection.context.sourceId !== catalog.sourceId) || !useCases.length) {
    throw new Error('Invalid Codex quality source or selection')
  }
  const context = { ...connection.context, requiredItemKeys: useCases.map(id => `e2e:${id}`) } as unknown as ImportContext
  return async (summary, output) => {
    const bundle = codexE2eTestingBundle(catalog, summary, context)
    await writeTestingJson(output, bundle)
    await submitTestingBundle(bundle, {
      ...(connection.client ? { client: connection.client } : { serviceUrl: connection.serviceUrl, tokenEnv: connection.tokenEnv }),
      projectId: connection.projectId,
      activate: connection.activate,
      env,
    })
    await publishRefreshedReadiness(connection, context.sourceId, env)
  }
}

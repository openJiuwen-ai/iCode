// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { RuntimeConfigValues, ServerPluginConfig } from '@icode-teams/plugin-sdk/host'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ChrysCatalogRequest, ChrysCatalogStatus } from '../../shared/chrys.js'
import { checkedChrysArchiveOrigin } from '../../shared/chrys.js'
import { RemoteChrysReleaseCatalog, type ChrysArchiveTokenSource } from './remote.js'
import { StaticChrysReleaseCatalog } from './static-catalog.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION

const ALLOWED_RUNTIME_KEYS = new Set([
  'catalogUrl',
  'chrysCatalogUrl',
  'archiveOrigin',
  'chrysArchiveOrigin',
  'archiveSigningKeyFile',
  'chrysArchiveSigningKeyFile',
  'archiveServiceTokenFile',
  'chrysArchiveServiceTokenFile',
  'archiveCacheDir',
  'chrysArchiveCacheDir',
  'archiveSyncEnabled',
  'chrysArchiveSyncEnabled',
  'syncIntervalMs',
  'chrysSyncIntervalMs',
])

const nonEmpty = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const parsePositiveInteger = (value: unknown, label: string): number => {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isSafeInteger(num) || num < 1) throw new Error(`${label} must be a positive integer`)
  return num
}

const parseBoolean = (value: unknown, label: string): boolean => {
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  throw new Error(`${label} must be true or false`)
}

const signedArtifactUrl = (origin: string, key: string, path: string) => {
  const expires = Math.floor(Date.now() / 1000) + 5 * 60
  const md5 = createHash('md5').update(`${expires}${path}${key}`).digest('base64url')
  const url = new URL(path, origin)
  url.searchParams.set('expires', String(expires))
  url.searchParams.set('md5', md5)
  return url.href
}

function loadPersistedRuntimeConfig(dataDir: string | undefined): Record<string, unknown> {
  if (!dataDir) return {}
  let source: string
  try {
    source = readFileSync(join(dataDir, 'runtime-configuration.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  const parsed = JSON.parse(source) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid persisted chrys-release-catalog runtime configuration')
  }
  return parsed as Record<string, unknown>
}

async function persistRuntimeConfig(dataDir: string | undefined, values: RuntimeConfigValues): Promise<void> {
  if (!dataDir) return
  await mkdir(dataDir, { recursive: true })
  const file = join(dataDir, 'runtime-configuration.json')
  const temp = `${file}.${randomUUID()}`
  try {
    await writeFile(temp, JSON.stringify(values), { mode: 0o600, flag: 'wx' })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}

interface ResolvedCatalogRuntime {
  staticCatalog?: StaticChrysReleaseCatalog
  archive?: { origin: string; key: string; cacheDir?: string }
  catalog?: RemoteChrysReleaseCatalog
  syncEnabled: boolean
  syncIntervalMs?: number
}

function resolveCatalogRuntime(
  sources: Record<string, unknown>,
  secrets: Readonly<Record<string, string>>,
): ResolvedCatalogRuntime {
  const pickConfig = (...keys: string[]): unknown => {
    for (const key of keys) {
      if (sources[key] !== undefined && sources[key] !== '') return sources[key]
    }
    return undefined
  }
  const pickString = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const val = nonEmpty(sources[key])
      if (val !== undefined) return val
    }
    return undefined
  }
  const pickSecret = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const val = nonEmpty(secrets[key])
      if (val !== undefined) return val
    }
    return undefined
  }

  const staticCatalogUrl = pickString('chrysCatalogUrl', 'catalogUrl') ?? nonEmpty(process.env.ICODE_CHRYS_CATALOG_URL)
  const staticCatalog = staticCatalogUrl ? new StaticChrysReleaseCatalog(staticCatalogUrl) : undefined

  const syncRaw = pickConfig('chrysArchiveSyncEnabled', 'archiveSyncEnabled') ?? process.env.ICODE_CHRYS_ARCHIVE_SYNC_ENABLED
  const syncEnabled = syncRaw === undefined ? false : parseBoolean(syncRaw, 'ICODE_CHRYS_ARCHIVE_SYNC_ENABLED')
  if (staticCatalog && syncEnabled) {
    throw new Error('iCode Archive release synchronization cannot be enabled when ICODE_CHRYS_CATALOG_URL is configured')
  }

  const originRaw = pickString('chrysArchiveOrigin', 'archiveOrigin') ?? nonEmpty(process.env.ICODE_CHRYS_ARCHIVE_ORIGIN)
  const signingKeyInline = pickSecret('chrysArchiveSigningKey', 'signingKey')
  const signingKeyFile = pickString('chrysArchiveSigningKeyFile', 'archiveSigningKeyFile') ?? pickSecret('chrysArchiveSigningKeyFile', 'archiveSigningKeyFile') ?? nonEmpty(process.env.ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE)
  const serviceTokenInline = pickSecret('chrysArchiveToken', 'serviceToken')
  const serviceTokenFile = pickString('chrysArchiveServiceTokenFile', 'archiveServiceTokenFile') ?? pickSecret('chrysArchiveServiceTokenFile', 'archiveServiceTokenFile') ?? nonEmpty(process.env.ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE)
  const cacheDir = pickString('chrysArchiveCacheDir', 'archiveCacheDir') ?? nonEmpty(process.env.ICODE_CHRYS_ARCHIVE_CACHE_DIR)

  const archiveConfigured = !staticCatalog && Boolean(
    originRaw !== undefined
    || signingKeyInline !== undefined
    || signingKeyFile !== undefined
    || serviceTokenInline !== undefined
    || serviceTokenFile !== undefined
    || ['ICODE_CHRYS_ARCHIVE_ORIGIN', 'ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE', 'ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE'].some(name => process.env[name] !== undefined),
  )

  let archive: { origin: string; key: string; cacheDir?: string } | undefined
  let catalog: RemoteChrysReleaseCatalog | undefined

  if (archiveConfigured) {
    if (!originRaw) throw new Error('ICODE_CHRYS_ARCHIVE_ORIGIN is required')
    const origin = checkedChrysArchiveOrigin(originRaw)
    const rawKey = signingKeyInline ?? (signingKeyFile ? readFileSync(signingKeyFile, 'utf8').trim() : undefined)
    if (!rawKey) throw new Error('ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE is required')
    if (!/^[A-Za-z0-9_-]{43,}$/.test(rawKey)) {
      throw new Error('iCode archive signing key must be base64url and at least 256 bits')
    }
    const tokenSource: ChrysArchiveTokenSource | undefined = serviceTokenInline
      ? { token: serviceTokenInline }
      : serviceTokenFile
        ? { tokenFile: serviceTokenFile }
        : undefined
    if (!tokenSource) throw new Error('ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE is required')
    archive = { origin, key: rawKey, ...(cacheDir ? { cacheDir } : {}) }
    catalog = new RemoteChrysReleaseCatalog(origin, tokenSource)
  }

  if (syncEnabled && !archive) {
    throw new Error('iCode Archive must be configured when release synchronization is enabled')
  }

  const syncIntervalRaw = pickConfig('chrysSyncIntervalMs', 'syncIntervalMs') ?? process.env.ICODE_CHRYS_SYNC_INTERVAL_MS
  const syncIntervalMs = syncEnabled
    ? parsePositiveInteger(syncIntervalRaw ?? (() => { throw new Error('ICODE_CHRYS_SYNC_INTERVAL_MS is required') })(), 'ICODE_CHRYS_SYNC_INTERVAL_MS')
    : undefined

  return {
    ...(staticCatalog ? { staticCatalog } : {}),
    ...(archive ? { archive } : {}),
    ...(catalog ? { catalog } : {}),
    syncEnabled,
    ...(syncIntervalMs !== undefined ? { syncIntervalMs } : {}),
  }
}

export default function chrysReleaseCatalogServer(ctx: Context, config?: ServerPluginConfig) {
  const rawConfigRecord = (config ?? {}) as unknown as Record<string, unknown>
  const nestedConfig = rawConfigRecord.config && typeof rawConfigRecord.config === 'object' && !Array.isArray(rawConfigRecord.config)
    ? rawConfigRecord.config as Record<string, unknown>
    : {}
  const initialConfig: Record<string, unknown> = { ...nestedConfig, ...rawConfigRecord }
  const secrets = config?.secrets ?? {}

  let runtime = resolveCatalogRuntime({ ...initialConfig, ...loadPersistedRuntimeConfig(config?.dataDir) }, secrets)

  const sync = () => ctx.observe.run('chrys.release.sync', { componentId: 'chrys-release-catalog-server', version, 'business.scope': 'agent-management' }, async operation => {
    if (!runtime.archive || !runtime.catalog) throw new Error('iCode Archive is not configured; offline release synchronization is unavailable')
    const releasesAdded = await runtime.catalog.sync()
    operation.result({ outcome: 'synced', releasesAdded })
    return releasesAdded
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let running: Promise<unknown> | undefined
  let syncError: string | undefined
  let lastStatus: ChrysCatalogStatus = { state: 'idle' }
  const status = () => runtime.staticCatalog ? runtime.staticCatalog.status() : syncError !== undefined ? { ...lastStatus, state: 'failed' as const, error: syncError } : lastStatus
  const refreshStatus = async () => {
    if (runtime.staticCatalog) return runtime.staticCatalog.status()
    if (!runtime.catalog) return status()
    try { lastStatus = await runtime.catalog.status() } catch (error) {
      syncError = error instanceof Error ? error.message : String(error)
    }
    return status()
  }
  const schedule = (interval: number) => {
    if (disposed) return
    running ??= Promise.resolve().then(sync).then(async () => { syncError = undefined; lastStatus = await runtime.catalog!.status() }).catch(error => {
      syncError = error instanceof Error ? error.message : String(error)
    }).finally(() => {
      running = undefined
      if (!disposed && runtime.syncEnabled && runtime.syncIntervalMs !== undefined) {
        timer = setTimeout(() => schedule(runtime.syncIntervalMs!), interval)
        timer.unref()
      }
    })
  }
  const stop = async () => { disposed = true; if (timer) clearTimeout(timer); await running }
  ctx.effect(() => stop)
  if (runtime.syncEnabled && runtime.syncIntervalMs !== undefined) {
    schedule(runtime.syncIntervalMs)
  }
  ctx.provide('chrys-release-catalog-server', {
    version,
    health() { return status().state !== 'failed' },
    async configure(values: RuntimeConfigValues) {
      if (!values || typeof values !== 'object' || Array.isArray(values)) {
        throw Object.assign(new Error('invalid chrys-release-catalog runtime configuration object'), { status: 400 })
      }
      const unknown = Object.keys(values).filter(key => !ALLOWED_RUNTIME_KEYS.has(key))
      if (unknown.length > 0) {
        throw Object.assign(new Error(`unknown chrys-release-catalog configuration keys: ${unknown.join(', ')}`), { status: 400 })
      }
      const nextRuntime = resolveCatalogRuntime({ ...initialConfig, ...values }, secrets)
      await persistRuntimeConfig(config?.dataDir, values)
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      runtime = nextRuntime
      syncError = undefined
      if (runtime.syncEnabled && runtime.syncIntervalMs !== undefined) {
        schedule(runtime.syncIntervalMs)
      }
      return { ok: true }
    },
    async call(input: ChrysCatalogRequest) {
      if (!input || (input.action !== 'catalog' && input.action !== 'status')) throw new Error('invalid iCode catalog request')
      if (input.action === 'catalog' && 'method' in input) throw new Error('iCode release catalog only supports offline packages; install method selection is not supported')
      return ctx.observe.run('chrys.release.catalog', { componentId: 'chrys-release-catalog-server', version, action: input.action, 'business.scope': 'agent-management' }, async operation => {
        if (input.action === 'status') return { status: await refreshStatus() }
        if (runtime.staticCatalog) {
          const releases = await runtime.staticCatalog.releases()
          operation.result({ outcome: 'listed', releases: releases.length })
          return { archiveOrigin: runtime.staticCatalog.origin, releases }
        }
        if (!runtime.archive || !runtime.catalog) throw new Error('iCode release catalog is unavailable because Archive is not configured')
        const activeArchive = runtime.archive
        const releases = (await runtime.catalog.releases()).map(release => ({ ...release, artifacts: release.artifacts.map(artifact => ({
          ...artifact, url: signedArtifactUrl(activeArchive.origin, activeArchive.key, `/releases/${release.version}/${artifact.fileName}`),
        })) }))
        operation.result({ outcome: 'listed', releases: releases.length })
        return { archiveOrigin: activeArchive.origin, releases }
      })
    },
  })
}

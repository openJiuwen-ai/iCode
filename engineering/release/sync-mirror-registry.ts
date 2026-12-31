#!/usr/bin/env tsx
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { githubOidcTokenProvider } from './npm-registry-config.js'
import { syncMirrorRegistry, type MirrorSyncFeedSpec, type MirrorSyncOptions } from './src/registry-mirror-sync.js'

export interface CliArguments {
  upstreamRegistry?: string
  targetRegistry?: string
  targetRegistryConfig?: string
  tokenFile?: string
  tokenEnv?: string
  proxy?: string
  noProxy?: string
  cacheDir?: string
  logDir?: string
  logFile?: string
  packages: string[]
  feedConfig?: string
  incremental: boolean
  concurrency?: number
  skipCatalog: boolean
  dryRun: boolean
  json: boolean
  githubOidc: boolean
}

interface TargetRegistryConfig {
  registry?: string
  tokenFile?: string
  cache?: string
  noProxy?: string
}

function usage(): string {
  return [
    'Usage: tsx engineering/release/sync-mirror-registry.ts [options]',
    '',
    'Options:',
    '  --upstream-registry <url>        Upstream Verdaccio registry URL (env: UPSTREAM_REGISTRY)',
    '  --target-registry <url>          Target mirror Verdaccio registry URL (env: TARGET_REGISTRY)',
    '  --target-registry-config <path>  Path to target registry JSON config ({ registry, tokenFile, cache, noProxy })',
    '  --token-file <path>              Path to target registry auth token file (env: TARGET_NPM_TOKEN_FILE)',
    '  --token-env <name>               Env var name containing target auth token (default env: TARGET_NPM_TOKEN)',
    '  --github-oidc                    Attach GitHub Actions OIDC token (x-teams-github-oidc) on target writes',
    '  --proxy <url>                    HTTP(S) proxy URL for upstream requests via child env (env: SYNC_PROXY)',
    '  --no-proxy <hosts>               NO_PROXY list for target registry requests (env: TARGET_NO_PROXY)',
    '  --cache-dir <dir>                Cache directory for tarballs & catalog records (env: SYNC_CACHE_DIR)',
    '  --log-dir <dir>                  Directory for timestamped JSON sync reports (env: SYNC_LOG_DIR)',
    '  --log-file <path>                Exact output path for JSON sync report (env: SYNC_LOG_FILE)',
    '  --package <name>                 Sync only the specified package (repeatable)',
    '  --feed-config <path>             JSON config describing external plugin feeds and auth credentials to sync',
    '  --incremental                    Sync only artifacts referenced by the current upstream bounded catalog',
    '  --concurrency <n>                Max concurrent packages to sync (1-16, default 6)',
    '  --skip-catalog                   Skip Step 2 catalog synchronization',
    '  --dry-run                        Plan actions without writing to target registry',
    '  --json                           Print structured JSON report to stdout',
    '  -h, --help                       Show this help message',
  ].join('\n')
}

export function parseMirrorSyncArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliArguments {
  const parsed: CliArguments = {
    upstreamRegistry: env.UPSTREAM_REGISTRY,
    targetRegistry: env.TARGET_REGISTRY,
    tokenFile: env.TARGET_NPM_TOKEN_FILE,
    proxy: env.SYNC_PROXY,
    noProxy: env.TARGET_NO_PROXY,
    cacheDir: env.SYNC_CACHE_DIR,
    logDir: env.SYNC_LOG_DIR,
    logFile: env.SYNC_LOG_FILE,
    packages: [],
    incremental: false,
    skipCatalog: false,
    dryRun: false,
    json: false,
    githubOidc: false,
  }
  const nextValue = (flag: string, index: number): string => {
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`)
    return value
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--dry-run') parsed.dryRun = true
    else if (arg === '--json') parsed.json = true
    else if (arg === '--incremental') parsed.incremental = true
    else if (arg === '--skip-catalog') parsed.skipCatalog = true
    else if (arg === '--github-oidc') parsed.githubOidc = true
    else if (arg === '--concurrency') {
      const raw = nextValue(arg, i++)
      if (!/^[1-9]\d*$/.test(raw)) throw new Error(`invalid --concurrency value: ${raw}`)
      const count = Number(raw)
      if (!Number.isSafeInteger(count) || count < 1 || count > 16) {
        throw new Error(`--concurrency must be an integer between 1 and 16: ${raw}`)
      }
      parsed.concurrency = count
    }
    else if (arg === '--upstream-registry') parsed.upstreamRegistry = nextValue(arg, i++)
    else if (arg === '--target-registry') parsed.targetRegistry = nextValue(arg, i++)
    else if (arg === '--target-registry-config') parsed.targetRegistryConfig = nextValue(arg, i++)
    else if (arg === '--token-file') parsed.tokenFile = nextValue(arg, i++)
    else if (arg === '--token-env') parsed.tokenEnv = nextValue(arg, i++)
    else if (arg === '--proxy') parsed.proxy = nextValue(arg, i++)
    else if (arg === '--no-proxy') parsed.noProxy = nextValue(arg, i++)
    else if (arg === '--cache-dir') parsed.cacheDir = nextValue(arg, i++)
    else if (arg === '--log-dir') parsed.logDir = nextValue(arg, i++)
    else if (arg === '--log-file') parsed.logFile = nextValue(arg, i++)
    else if (arg === '--package') parsed.packages.push(nextValue(arg, i++))
    else if (arg === '--feed-config') parsed.feedConfig = nextValue(arg, i++)
    else if (arg === '--help' || arg === '-h') {
      console.log(usage())
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return parsed
}

async function readTargetRegistryConfig(filePath: string): Promise<TargetRegistryConfig> {
  const spec = JSON.parse(await readFile(resolve(filePath), 'utf8'))
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('invalid target npm registry configuration')
  }
  if (Object.hasOwn(spec, 'productionArchive')) {
    throw new Error('target npm registry configuration cannot include productionArchive')
  }
  if (
    Object.keys(spec).some(key => !['registry', 'cache', 'tokenFile', 'noProxy'].includes(key)) ||
    Object.values(spec).some(value => typeof value !== 'string')
  ) {
    throw new Error('invalid target npm registry configuration')
  }
  return spec as TargetRegistryConfig
}

async function resolveToken(parsed: Pick<CliArguments, 'tokenFile' | 'tokenEnv'>, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (parsed.tokenFile) {
    const token = (await readFile(resolve(parsed.tokenFile), 'utf8')).trim()
    if (!token || /[\r\n]/.test(token)) throw new Error('invalid target npm token file')
    return token
  }
  const envName = parsed.tokenEnv ?? 'TARGET_NPM_TOKEN'
  const token = env[envName]?.trim()
  if (parsed.tokenEnv && !token) throw new Error(`missing target npm token in env var ${envName}`)
  if (token && /[\r\n]/.test(token)) throw new Error(`invalid target npm token in env var ${envName}`)
  return token || undefined
}

function loadMirrorFeedConfigFile(configPath: string): MirrorSyncFeedSpec[] {
  const resolvedPath = resolve(configPath)
  const baseDir = dirname(resolvedPath)
  const raw = JSON.parse(readFileSync(resolvedPath, 'utf8')) as unknown
  const items = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { feeds?: unknown }).feeds)
      ? (raw as { feeds: unknown[] }).feeds
      : raw && typeof raw === 'object'
        ? [raw]
        : null
  if (!items || !items.length) throw new Error(`invalid --feed-config file: ${resolvedPath}`)
  return items.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`invalid feed entry in --feed-config: ${resolvedPath}`)
    }
    const spec = entry as MirrorSyncFeedSpec
    return {
      ...spec,
      ...(spec.upstreamTokenFile ? { upstreamTokenFile: resolve(baseDir, spec.upstreamTokenFile) } : {}),
      ...(spec.targetTokenFile ? { targetTokenFile: resolve(baseDir, spec.targetTokenFile) } : {}),
      ...(spec.targetPluginsTokenFile ? { targetPluginsTokenFile: resolve(baseDir, spec.targetPluginsTokenFile) } : {}),
      ...(spec.targetPromotionsTokenFile ? { targetPromotionsTokenFile: resolve(baseDir, spec.targetPromotionsTokenFile) } : {}),
    }
  })
}

export async function resolveMirrorSyncOptions(
  parsed: CliArguments,
  initialEnv: NodeJS.ProcessEnv = process.env,
): Promise<MirrorSyncOptions> {
  const targetConfig = parsed.targetRegistryConfig
    ? await readTargetRegistryConfig(parsed.targetRegistryConfig)
    : undefined

  const upstreamRegistry = parsed.upstreamRegistry
  const targetRegistry = parsed.targetRegistry ?? targetConfig?.registry
  const tokenFile = parsed.tokenFile ?? targetConfig?.tokenFile
  const noProxy = parsed.noProxy ?? targetConfig?.noProxy
  const cacheDir = parsed.cacheDir ?? targetConfig?.cache

  if (!upstreamRegistry) throw new Error('missing --upstream-registry (or UPSTREAM_REGISTRY)')
  if (!targetRegistry) throw new Error('missing --target-registry (or --target-registry-config / TARGET_REGISTRY)')
  const token = await resolveToken({ tokenFile, tokenEnv: parsed.tokenEnv }, initialEnv)
  const feeds = parsed.feedConfig ? loadMirrorFeedConfigFile(parsed.feedConfig) : undefined

  let githubOidcToken: (() => Promise<string>) | undefined
  if (parsed.githubOidc) {
    githubOidcToken = githubOidcTokenProvider(initialEnv)
    if (!githubOidcToken) {
      throw new Error('missing GitHub Actions OIDC environment: ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN are required with --github-oidc')
    }
  }

  return {
    upstreamRegistry,
    targetRegistry,
    ...(token ? { token } : {}),
    ...(githubOidcToken ? { githubOidcToken } : {}),
    ...(parsed.proxy ? { proxy: parsed.proxy } : {}),
    ...(noProxy ? { noProxy } : {}),
    ...(cacheDir ? { cacheDir: resolve(cacheDir) } : {}),
    ...(parsed.logDir ? { logDir: resolve(parsed.logDir) } : {}),
    ...(parsed.logFile ? { logFile: resolve(parsed.logFile) } : {}),
    ...(parsed.packages.length ? { packages: parsed.packages } : {}),
    ...(feeds?.length ? { feeds } : {}),
    ...(parsed.incremental ? { incremental: true } : {}),
    ...(parsed.concurrency !== undefined ? { concurrency: parsed.concurrency } : {}),
    skipCatalog: parsed.skipCatalog,
    dryRun: parsed.dryRun,
  }
}

async function main(): Promise<number> {
  const initialEnv = { ...process.env }
  const parsed = parseMirrorSyncArgs(process.argv.slice(2), initialEnv)

  for (const key of Object.keys(process.env)) {
    if (/proxy/i.test(key)) delete process.env[key]
  }

  const options: MirrorSyncOptions = {
    ...(await resolveMirrorSyncOptions(parsed, initialEnv)),
    onLog: message => {
      if (!parsed.json) console.log(`[${new Date().toISOString()}] ${message}`)
    },
  }

  const report = await syncMirrorRegistry(options)
  if (parsed.json) {
    console.log(JSON.stringify(report, null, 2))
  }
  return report.step1.failuresCount > 0 || Boolean(report.step2.error) ? 1 : 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    code => process.exit(code),
    err => {
      console.error(String((err as Error)?.stack ?? err))
      process.exit(1)
    },
  )
}

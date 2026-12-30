#!/usr/bin/env tsx
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  exportOfflineReleaseBundle,
  type ExportOfflineReleaseBundleFeedSpec,
  type ExportOfflineReleaseBundleOptions,
} from './src/offline-release-bundle.js'

export interface ExportReleaseBundleCliArgs {
  upstreamRegistry?: string
  output?: string
  checksums?: string
  releaseVersion?: string
  clientVersion?: string
  serverVersion?: string
  sdkTarball?: string
  packSdk: boolean
  full: boolean
  packages: string[]
  feedConfig?: string
  proxy?: string
  cacheDir?: string
  concurrency?: number
  json: boolean
}

function usage(): string {
  return [
    'Usage: tsx engineering/release/export-release-bundle.ts [options]',
    '',
    'Options:',
    '  --upstream-registry <url>  Upstream Verdaccio registry URL (env: UPSTREAM_REGISTRY)',
    '  --output <path>            Output bundle .tar.gz path (required)',
    '  --checksums <path>         Output SHA256SUMS.txt path (default: sibling SHA256SUMS.txt)',
    '  --release-version <ver>    Release version label, e.g. 0.3.0 or 0.3.0-corp.1 (required)',
    '  --client-version <ver>     Pin exact client product release version (optional, incremental mode only)',
    '  --server-version <ver>     Pin exact server product release version (optional, incremental mode only)',
    '  --sdk-tarball <path>       Path to pre-packed @icode-teams/plugin-sdk .tgz',
    '  --pack-sdk                 Build and pack @icode-teams/plugin-sdk into the bundle',
    '  --full                     Export all upstream package versions instead of current catalog only',
    '  --package <name>           Restrict export to specific package name (repeatable)',
    '  --feed-config <path>       JSON config describing external plugin feeds and public keys to bundle',
    '  --proxy <url>              HTTP(S) proxy URL for upstream requests (env: SYNC_PROXY)',
    '  --cache-dir <dir>          Cache directory for downloaded tarballs and catalog records (env: SYNC_CACHE_DIR)',
    '  --concurrency <n>          Max concurrent package fetches (1-16, default 6)',
    '  --json                     Print structured JSON export report to stdout',
    '  -h, --help                 Show this help message',
  ].join('\n')
}

export function parseExportReleaseBundleArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): ExportReleaseBundleCliArgs {
  const parsed: ExportReleaseBundleCliArgs = {
    upstreamRegistry: env.UPSTREAM_REGISTRY,
    proxy: env.SYNC_PROXY,
    cacheDir: env.SYNC_CACHE_DIR,
    packSdk: false,
    full: false,
    packages: [],
    json: false,
  }
  const nextValue = (flag: string, index: number): string => {
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`)
    return value
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--pack-sdk') parsed.packSdk = true
    else if (arg === '--full') parsed.full = true
    else if (arg === '--json') parsed.json = true
    else if (arg === '--upstream-registry') parsed.upstreamRegistry = nextValue(arg, i++)
    else if (arg === '--output') parsed.output = nextValue(arg, i++)
    else if (arg === '--checksums') parsed.checksums = nextValue(arg, i++)
    else if (arg === '--release-version') parsed.releaseVersion = nextValue(arg, i++)
    else if (arg === '--client-version') parsed.clientVersion = nextValue(arg, i++)
    else if (arg === '--server-version') parsed.serverVersion = nextValue(arg, i++)
    else if (arg === '--sdk-tarball') parsed.sdkTarball = nextValue(arg, i++)
    else if (arg === '--package') parsed.packages.push(nextValue(arg, i++))
    else if (arg === '--feed-config') parsed.feedConfig = nextValue(arg, i++)
    else if (arg === '--proxy') parsed.proxy = nextValue(arg, i++)
    else if (arg === '--cache-dir') parsed.cacheDir = nextValue(arg, i++)
    else if (arg === '--concurrency') {
      const raw = nextValue(arg, i++)
      if (!/^[1-9]\d*$/.test(raw)) throw new Error(`invalid --concurrency value: ${raw}`)
      const count = Number(raw)
      if (!Number.isSafeInteger(count) || count < 1 || count > 16) {
        throw new Error(`--concurrency must be an integer between 1 and 16: ${raw}`)
      }
      parsed.concurrency = count
    } else if (arg === '--help' || arg === '-h') {
      console.log(usage())
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return parsed
}

function loadFeedConfigFile(configPath: string): ExportOfflineReleaseBundleFeedSpec[] {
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
    const spec = entry as ExportOfflineReleaseBundleFeedSpec
    return {
      ...spec,
      ...(spec.publisherKeyFile ? { publisherKeyFile: resolve(baseDir, spec.publisherKeyFile) } : {}),
      ...(spec.promotionKeyFile ? { promotionKeyFile: resolve(baseDir, spec.promotionKeyFile) } : {}),
      ...(spec.tokenFile ? { tokenFile: resolve(baseDir, spec.tokenFile) } : {}),
    }
  })
}

export function resolveExportReleaseBundleOptions(
  parsed: ExportReleaseBundleCliArgs,
): ExportOfflineReleaseBundleOptions {
  if (!parsed.upstreamRegistry) throw new Error('missing --upstream-registry (or UPSTREAM_REGISTRY)')
  if (!parsed.output) throw new Error('missing --output')
  if (!parsed.releaseVersion) throw new Error('missing --release-version')
  if (parsed.sdkTarball && parsed.packSdk) {
    throw new Error('specify either --sdk-tarball or --pack-sdk, not both')
  }
  if (parsed.full && (parsed.clientVersion || parsed.serverVersion)) {
    throw new Error('--client-version and --server-version cannot be combined with --full')
  }
  const feeds = parsed.feedConfig ? loadFeedConfigFile(parsed.feedConfig) : undefined
  return {
    upstreamRegistry: parsed.upstreamRegistry,
    outputFile: resolve(parsed.output),
    releaseVersion: parsed.releaseVersion,
    ...(parsed.clientVersion ? { clientVersion: parsed.clientVersion } : {}),
    ...(parsed.serverVersion ? { serverVersion: parsed.serverVersion } : {}),
    incremental: !parsed.full,
    ...(parsed.checksums ? { checksumsFile: resolve(parsed.checksums) } : {}),
    ...(parsed.sdkTarball ? { sdkTarball: resolve(parsed.sdkTarball) } : {}),
    ...(parsed.packSdk ? { packSdk: true } : {}),
    ...(parsed.packages.length ? { packages: parsed.packages } : {}),
    ...(feeds?.length ? { feeds } : {}),
    ...(parsed.proxy ? { proxy: parsed.proxy } : {}),
    ...(parsed.cacheDir ? { cacheDir: resolve(parsed.cacheDir) } : {}),
    ...(parsed.concurrency !== undefined ? { concurrency: parsed.concurrency } : {}),
  }
}

async function main(): Promise<number> {
  const initialEnv = { ...process.env }
  const parsed = parseExportReleaseBundleArgs(process.argv.slice(2), initialEnv)
  const options: ExportOfflineReleaseBundleOptions = {
    ...resolveExportReleaseBundleOptions(parsed),
    onLog: message => {
      if (!parsed.json) console.log(`[${new Date().toISOString()}] ${message}`)
    },
  }
  const report = await exportOfflineReleaseBundle(options)
  if (parsed.json) {
    console.log(JSON.stringify(report, null, 2))
  }
  return 0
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

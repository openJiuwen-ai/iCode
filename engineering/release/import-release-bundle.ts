#!/usr/bin/env tsx
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  OfflineBundleImportError,
  importOfflineReleaseBundle,
  type ImportOfflineReleaseBundleFeedAuthSpec,
  type ImportOfflineReleaseBundleOptions,
} from './src/offline-release-bundle.js'

export interface ImportReleaseBundleCliArgs {
  bundle?: string
  checksums?: string
  targetRegistry?: string
  tokenFile?: string
  tokenEnv?: string
  noProxy?: string
  feedKeysDir?: string
  feedAuthConfig?: string
  skipCatalog: boolean
  dryRun: boolean
  concurrency?: number
  json: boolean
}

function usage(): string {
  return [
    'Usage: tsx engineering/release/import-release-bundle.ts [options]',
    '',
    'Options:',
    '  --bundle <path>            Path to offline release bundle .tar.gz (required)',
    '  --checksums <path>         Path to SHA256SUMS.txt (default: sibling SHA256SUMS.txt if present)',
    '  --target-registry <url>    Target air-gapped Verdaccio registry URL (env: TARGET_REGISTRY)',
    '  --token-file <path>        Path to target registry auth token file (env: TARGET_NPM_TOKEN_FILE)',
    '  --token-env <name>         Env var name containing target auth token (default env: TARGET_NPM_TOKEN)',
    '  --no-proxy <hosts>         NO_PROXY list for target registry requests (env: TARGET_NO_PROXY)',
    '  --feed-keys-dir <dir>      Directory where verified external feed public keys will be written',
    '  --feed-auth-config <path>  JSON config providing per-scope/per-role auth credentials for external plugin feeds',
    '  --skip-catalog             Skip Step 2 catalog merge and commit',
    '  --dry-run                  Verify bundle and plan import without writing to target registry',
    '  --concurrency <n>          Max concurrent package uploads (1-16, default 6)',
    '  --json                     Print structured JSON import report to stdout',
    '  -h, --help                 Show this help message',
  ].join('\n')
}

export function parseImportReleaseBundleArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): ImportReleaseBundleCliArgs {
  const parsed: ImportReleaseBundleCliArgs = {
    targetRegistry: env.TARGET_REGISTRY,
    tokenFile: env.TARGET_NPM_TOKEN_FILE,
    noProxy: env.TARGET_NO_PROXY,
    skipCatalog: false,
    dryRun: false,
    json: false,
  }
  const nextValue = (flag: string, index: number): string => {
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`)
    return value
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--skip-catalog') parsed.skipCatalog = true
    else if (arg === '--dry-run') parsed.dryRun = true
    else if (arg === '--json') parsed.json = true
    else if (arg === '--bundle') parsed.bundle = nextValue(arg, i++)
    else if (arg === '--checksums') parsed.checksums = nextValue(arg, i++)
    else if (arg === '--target-registry') parsed.targetRegistry = nextValue(arg, i++)
    else if (arg === '--token-file') parsed.tokenFile = nextValue(arg, i++)
    else if (arg === '--token-env') parsed.tokenEnv = nextValue(arg, i++)
    else if (arg === '--no-proxy') parsed.noProxy = nextValue(arg, i++)
    else if (arg === '--feed-keys-dir') parsed.feedKeysDir = nextValue(arg, i++)
    else if (arg === '--feed-auth-config') parsed.feedAuthConfig = nextValue(arg, i++)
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

async function resolveToken(
  parsed: Pick<ImportReleaseBundleCliArgs, 'tokenFile' | 'tokenEnv'>,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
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

function loadImportFeedAuthConfigFile(configPath: string): ImportOfflineReleaseBundleFeedAuthSpec[] {
  const resolvedPath = resolve(configPath)
  const baseDir = dirname(resolvedPath)
  const raw = JSON.parse(readFileSync(resolvedPath, 'utf8')) as unknown
  const items = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { feedAuth?: unknown }).feedAuth)
      ? (raw as { feedAuth: unknown[] }).feedAuth
      : raw && typeof raw === 'object' && Array.isArray((raw as { feeds?: unknown }).feeds)
        ? (raw as { feeds: unknown[] }).feeds
        : raw && typeof raw === 'object'
          ? [raw]
          : null
  if (!items || !items.length) throw new Error(`invalid --feed-auth-config file: ${resolvedPath}`)
  return items.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`invalid feed auth entry in --feed-auth-config: ${resolvedPath}`)
    }
    const spec = entry as ImportOfflineReleaseBundleFeedAuthSpec
    return {
      ...spec,
      ...(spec.tokenFile ? { tokenFile: resolve(baseDir, spec.tokenFile) } : {}),
      ...(spec.pluginsTokenFile ? { pluginsTokenFile: resolve(baseDir, spec.pluginsTokenFile) } : {}),
      ...(spec.promotionsTokenFile ? { promotionsTokenFile: resolve(baseDir, spec.promotionsTokenFile) } : {}),
    }
  })
}

export async function resolveImportReleaseBundleOptions(
  parsed: ImportReleaseBundleCliArgs,
  initialEnv: NodeJS.ProcessEnv = process.env,
): Promise<ImportOfflineReleaseBundleOptions> {
  if (!parsed.bundle) throw new Error('missing --bundle')
  if (!parsed.targetRegistry) throw new Error('missing --target-registry (or TARGET_REGISTRY)')
  const token = await resolveToken({ tokenFile: parsed.tokenFile, tokenEnv: parsed.tokenEnv }, initialEnv)
  const feedAuth = parsed.feedAuthConfig ? loadImportFeedAuthConfigFile(parsed.feedAuthConfig) : undefined
  return {
    bundleFile: resolve(parsed.bundle),
    targetRegistry: parsed.targetRegistry,
    ...(parsed.checksums ? { checksumsFile: resolve(parsed.checksums) } : {}),
    ...(token ? { token } : {}),
    ...(parsed.noProxy ? { noProxy: parsed.noProxy } : {}),
    ...(parsed.feedKeysDir ? { feedKeysDir: resolve(parsed.feedKeysDir) } : {}),
    ...(feedAuth?.length ? { feedAuth } : {}),
    ...(parsed.concurrency !== undefined ? { concurrency: parsed.concurrency } : {}),
    skipCatalog: parsed.skipCatalog,
    dryRun: parsed.dryRun,
  }
}

async function main(): Promise<number> {
  const initialEnv = { ...process.env }
  const parsed = parseImportReleaseBundleArgs(process.argv.slice(2), initialEnv)

  for (const key of Object.keys(process.env)) {
    if (/proxy/i.test(key)) delete process.env[key]
  }

  const options: ImportOfflineReleaseBundleOptions = {
    ...(await resolveImportReleaseBundleOptions(parsed, initialEnv)),
    onLog: message => {
      if (!parsed.json) console.log(`[${new Date().toISOString()}] ${message}`)
    },
  }

  try {
    const report = await importOfflineReleaseBundle(options)
    if (parsed.json) {
      console.log(JSON.stringify(report, null, 2))
    }
    return 0
  } catch (err) {
    if (err instanceof OfflineBundleImportError) {
      if (parsed.json) {
        console.log(JSON.stringify(err.report, null, 2))
      } else {
        console.error(err.message)
      }
      return 1
    }
    throw err
  }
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

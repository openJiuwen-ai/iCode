// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { dump, JSON_SCHEMA, load } from 'js-yaml'
import { pluginCatalog } from '../../../../../engineering/release/contracts/plugin-catalog.generated.js'
import { stackValues } from './env-file.js'
import { businessEnvironmentKeys } from './runtime-inputs.js'
import { checkedArtifactFeeds, legacyDomainComponent, parseBusinessYaml, parseConfigurationForMigration, type DeploymentPluginFeed } from './yaml-config.js'

export interface LegacyConversionOptions {
  legacyEnv?: Record<string, string>
  legacyEnvFile?: string
  cleanedRuntimeEnvFile?: string
  legacyPluginFeed?: unknown
  legacyPluginFeedFile?: string
}

function writePrivateFileAtomicSync(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const pending = `${file}.${randomBytes(8).toString('hex')}.tmp`
  try {
    writeFileSync(pending, content, { flag: 'wx', mode: 0o600 })
    renameSync(pending, file)
  } finally {
    rmSync(pending, { force: true })
  }
}

interface LegacyEnvTarget {
  section: 'config' | 'secrets'
  pluginId: string
  field: string
  parse?: (raw: string) => string | number | boolean
}

const integerValue = (raw: string): number | string => (/^\d+$/.test(raw) ? Number(raw) : raw)
const booleanValue = (raw: string): boolean | string => (raw === 'true' ? true : raw === 'false' ? false : raw)

const LEGACY_ENV_MAP: Readonly<Record<string, LegacyEnvTarget>> = {
  ICODE_GITHUB_TOKEN_KEY: { section: 'secrets', pluginId: 'scm-platform', field: 'githubTokenKey' },
  ICODE_GITHUB_WEBHOOK_SECRET: { section: 'secrets', pluginId: 'scm-platform', field: 'githubWebhookSecret' },
  ICODE_GITHUB_ALLOWED_HOSTS: { section: 'config', pluginId: 'scm-platform', field: 'githubAllowedHosts' },
  ICODE_GITHUB_API_BASE: { section: 'config', pluginId: 'scm-platform', field: 'githubApiBase' },
  ICODE_GITHUB_PROXY_URL: { section: 'config', pluginId: 'scm-platform', field: 'githubProxyUrl' },
  ICODE_CODEHUB_TOKEN_KEY: { section: 'secrets', pluginId: 'scm-platform', field: 'codehubTokenKey' },
  ICODE_CODEHUB_ALLOWED_HOSTS: { section: 'config', pluginId: 'scm-platform', field: 'codehubAllowedHosts' },
  ICODE_CODEHUB_API_BASE: { section: 'config', pluginId: 'scm-platform', field: 'codehubApiBase' },
  ICODE_GITCODE_TOKEN_KEY: { section: 'secrets', pluginId: 'scm-platform', field: 'gitcodeTokenKey' },
  ICODE_GITCODE_ALLOWED_HOSTS: { section: 'config', pluginId: 'scm-platform', field: 'gitcodeAllowedHosts' },
  ICODE_GITCODE_API_BASE: { section: 'config', pluginId: 'scm-platform', field: 'gitcodeApiBase' },
  ICODE_SCM_VERIFY_TIMEOUT_MS: { section: 'config', pluginId: 'scm-platform', field: 'verifyTimeoutMs', parse: integerValue },
  ICODE_FEISHU_APP_ID: { section: 'secrets', pluginId: 'requirement-intake', field: 'feishuAppId' },
  ICODE_FEISHU_APP_SECRET: { section: 'secrets', pluginId: 'requirement-intake', field: 'feishuAppSecret' },
  ICODE_FEISHU_API_TOKEN: { section: 'secrets', pluginId: 'requirement-intake', field: 'feishuApiToken' },
  ICODE_FEISHU_BASE_URL: { section: 'config', pluginId: 'requirement-intake', field: 'feishuBaseUrl' },
  ICODE_FEISHU_CA_BUNDLE_FILE: { section: 'config', pluginId: 'requirement-intake', field: 'feishuCaBundleFile' },
  ICODE_LARK_CLI_BIN: { section: 'config', pluginId: 'requirement-intake', field: 'larkCliBin' },
  ICODE_LARK_CLI_CONFIG_DIR: { section: 'config', pluginId: 'requirement-intake', field: 'larkCliConfigDir' },
  ICODE_INTAKE_SYNC_INTERVAL_MS: { section: 'config', pluginId: 'requirement-intake', field: 'intakeSyncIntervalMs', parse: integerValue },
  ICODE_INTAKE_DAILY_AT: { section: 'config', pluginId: 'requirement-intake', field: 'dailyAt' },
  ICODE_INTAKE_DAILY_TZ: { section: 'config', pluginId: 'requirement-intake', field: 'dailyTz' },
  ICODE_INTAKE_BACKFILL_DAYS: { section: 'config', pluginId: 'requirement-intake', field: 'backfillDays', parse: integerValue },
  ICODE_INTAKE_STALLED_ALARM_HOURS: { section: 'config', pluginId: 'requirement-intake', field: 'stalledAlarmHours', parse: integerValue },
  ICODE_DATA_PLATFORM_INTERNAL_CALLERS: { section: 'config', pluginId: 'data-platform', field: 'internalCallers' },
  ICODE_DATA_PLATFORM_GIT_AI_INSTALL_PROFILE: { section: 'config', pluginId: 'data-platform', field: 'gitAiInstallProfile' },
  ICODE_DATA_PLATFORM_GIT_AI_INSTALL_SCRIPT_URL_DARWIN: { section: 'config', pluginId: 'data-platform', field: 'gitAiInstallScriptUrlDarwin' },
  ICODE_DATA_PLATFORM_GIT_AI_INSTALL_SCRIPT_URL_LINUX: { section: 'config', pluginId: 'data-platform', field: 'gitAiInstallScriptUrlLinux' },
  ICODE_DATA_PLATFORM_GIT_AI_INSTALL_SCRIPT_URL_WIN32: { section: 'config', pluginId: 'data-platform', field: 'gitAiInstallScriptUrlWin32' },
  ICODE_DATA_PLATFORM_OBJECT_ROOT: { section: 'config', pluginId: 'data-platform', field: 'objectRoot' },
  ICODE_DATA_PLATFORM_TENANT: { section: 'config', pluginId: 'data-platform', field: 'tenant' },
  ICODE_DATA_PLATFORM_TRUSTED_SUBJECT: { section: 'config', pluginId: 'data-platform', field: 'trustedSubject' },
  ICODE_DATA_PLATFORM_STATEMENT_TIMEOUT_MS: { section: 'config', pluginId: 'data-platform', field: 'statementTimeoutMs', parse: integerValue },
  ICODE_DATA_PLATFORM_SCM_CONNECTIONS_FILE: { section: 'config', pluginId: 'data-platform', field: 'scmConnectionsFile' },
  ICODE_DATA_PLATFORM_SIMILARITY_THRESHOLDS: { section: 'config', pluginId: 'data-platform', field: 'similarityThresholdsFile' },
  ICODE_DATA_PLATFORM_API_TOKEN: { section: 'secrets', pluginId: 'data-platform', field: 'apiToken' },
  ICODE_CHRYS_ARCHIVE_ORIGIN: { section: 'config', pluginId: 'agent-adapter-icode', field: 'chrysArchiveOrigin' },
  ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE: { section: 'config', pluginId: 'agent-adapter-icode', field: 'chrysArchiveSigningKeyFile' },
  ICODE_CHRYS_ARCHIVE_CACHE_DIR: { section: 'config', pluginId: 'agent-adapter-icode', field: 'chrysArchiveCacheDir' },
  ICODE_CHRYS_ARCHIVE_SYNC_ENABLED: { section: 'config', pluginId: 'agent-adapter-icode', field: 'chrysArchiveSyncEnabled', parse: booleanValue },
  ICODE_CHRYS_SYNC_INTERVAL_MS: { section: 'config', pluginId: 'agent-adapter-icode', field: 'chrysSyncIntervalMs', parse: integerValue },
  ICODE_CHRYS_CATALOG_URL: { section: 'config', pluginId: 'agent-adapter-icode', field: 'chrysCatalogUrl' },
  ICODE_CHRYS_ARCHIVE_TOKEN: { section: 'secrets', pluginId: 'agent-adapter-icode', field: 'chrysArchiveToken' },
  ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN: { section: 'secrets', pluginId: 'agent-adapter-icode', field: 'chrysArchiveToken' },
  ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE: { section: 'secrets', pluginId: 'agent-adapter-icode', field: 'chrysArchiveServiceTokenFile' },
}

function normalizeLegacyFeedInput(raw: unknown): DeploymentPluginFeed[] {
  if (raw === undefined) return []
  const items = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { feeds?: unknown }).feeds)
      ? (raw as { feeds: unknown[] }).feeds
      : [raw]
  const normalized = items.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('invalid legacy plugin feed entry')
    const entry = item as Record<string, unknown>
    return {
      sourceKind: entry.sourceKind ?? 'teams',
      ...entry,
    }
  })
  return checkedArtifactFeeds(normalized)
}

export function convertLegacyBusinessYaml(
  source: string,
  environment: NodeJS.ProcessEnv = process.env,
  options: LegacyConversionOptions = {},
): string {
  const checked = parseConfigurationForMigration(source, environment, true)
  const raw = load(source, { schema: JSON_SCHEMA }) as Record<string, unknown>
  let defaults: string[]
  let disabled: string[]
  let config: Record<string, Record<string, unknown>>
  let secrets: Record<string, Record<string, string>>

  if (raw.domains !== undefined) {
    const input = raw.domains as Record<string, { features?: Record<string, boolean>; config?: Record<string, unknown> }>
    defaults = []
    disabled = []
    config = {}
    secrets = {}
    for (const [name, settings] of Object.entries(checked.domains)) {
      const componentId = legacyDomainComponent(name)
      const plugin = pluginCatalog.find(plugin => plugin.service === componentId)
      const pluginId = plugin?.id ?? (Object.values(LEGACY_ENV_MAP).some(target => `${target.pluginId}-server` === componentId) ? componentId.slice(0, -'-server'.length) : undefined)
      if (!pluginId) throw new Error(`legacy domain has no declared plugin mapping: ${name}/${componentId}`)
      ;(settings.enabled ? defaults : disabled).push(pluginId)
      if (settings.managedConfig) {
        config[pluginId] = {
          ...input[name].config,
          ...(input[name].features === undefined ? {} : { features: input[name].features }),
        }
      }
    }
  } else {
    const rawPlugins = (raw.plugins ?? {}) as {
      defaults?: string[]
      disabled?: string[]
      config?: Record<string, Record<string, unknown>>
      secrets?: Record<string, Record<string, string>>
    }
    defaults = [...(rawPlugins.defaults ?? [])]
    disabled = [...(rawPlugins.disabled ?? [])]
    config = structuredClone(rawPlugins.config ?? {})
    secrets = structuredClone(rawPlugins.secrets ?? {})
  }

  if (raw.chrysArchive !== undefined) {
    const rawChrys = raw.chrysArchive as { signingKey: string; serviceToken: string }
    if (disabled.includes('agent-adapter-icode') || disabled.includes('chrys-release-catalog-server')) {
      throw new Error('disabled plugin agent-adapter-icode cannot receive converted chrysArchive secrets')
    }
    secrets['agent-adapter-icode'] = {
      ...(secrets['agent-adapter-icode'] ?? {}),
      chrysArchiveSigningKey: rawChrys.signingKey,
      chrysArchiveToken: rawChrys.serviceToken,
    }
  }

  const runtimeEnvPath = checked.runtime?.environmentFile
  const runtimeEnvEntries = runtimeEnvPath ? stackValues(readFileSync(runtimeEnvPath, 'utf8')) : undefined
  const legacyEnv: Record<string, string> = {
    ...(runtimeEnvEntries ?? {}),
    ...(options.legacyEnvFile ? stackValues(readFileSync(options.legacyEnvFile, 'utf8')) : {}),
    ...(options.legacyEnv ?? {}),
  }
  for (const [key, value] of Object.entries(legacyEnv)) {
    if (!value) continue
    if ((businessEnvironmentKeys as readonly string[]).includes(key)) continue
    const target = LEGACY_ENV_MAP[key]
    if (!target) throw new Error(`unsupported legacy environment variable for conversion: ${key}`)
    if (disabled.includes(target.pluginId)) {
      throw new Error(`disabled plugin ${target.pluginId} cannot receive converted legacy variable ${key}`)
    }
    if (target.section === 'secrets') {
      secrets[target.pluginId] = { ...(secrets[target.pluginId] ?? {}), [target.field]: value }
    } else {
      const parsedValue = target.parse ? target.parse(value) : value
      config[target.pluginId] = { ...(config[target.pluginId] ?? {}), [target.field]: parsedValue }
    }
  }

  const rawFeed = options.legacyPluginFeed !== undefined
    ? options.legacyPluginFeed
    : options.legacyPluginFeedFile !== undefined
      ? JSON.parse(readFileSync(options.legacyPluginFeedFile, 'utf8'))
      : undefined
  const convertedFeeds = normalizeLegacyFeedInput(rawFeed)

  const { domains: _domains, chrysArchive: _chrysArchive, ...rest } = raw
  if (runtimeEnvPath && runtimeEnvEntries) {
    const remainingRuntimeEntries = Object.entries(runtimeEnvEntries).filter(
      ([key, value]) => Boolean(value) && (businessEnvironmentKeys as readonly string[]).includes(key),
    )
    const strippedLegacyKeys = Object.entries(runtimeEnvEntries).some(
      ([key, value]) => Boolean(value) && !(businessEnvironmentKeys as readonly string[]).includes(key),
    )
    const nextRuntime = rest.runtime && typeof rest.runtime === 'object' && !Array.isArray(rest.runtime)
      ? structuredClone(rest.runtime as Record<string, unknown>)
      : {}
    if (remainingRuntimeEntries.length === 0) {
      delete nextRuntime.environmentFile
      if (Object.keys(nextRuntime).length === 0) delete rest.runtime
      else rest.runtime = nextRuntime
    } else if (strippedLegacyKeys) {
      const cleanedPath = options.cleanedRuntimeEnvFile ?? `${runtimeEnvPath}.converted`
      const cleanedContent = `${remainingRuntimeEntries.map(([key, value]) => `${key}=${value}`).join('\n')}\n`
      writePrivateFileAtomicSync(cleanedPath, cleanedContent)
      nextRuntime.environmentFile = cleanedPath
      rest.runtime = nextRuntime
    }
  }
  const artifacts = structuredClone((rest.artifacts ?? {}) as Record<string, unknown>)
  if (convertedFeeds.length) {
    const existingFeeds = Array.isArray(artifacts.feeds) ? artifacts.feeds as DeploymentPluginFeed[] : []
    const merged = [...existingFeeds]
    for (const feed of convertedFeeds) {
      if (!merged.some(item => item.scope === feed.scope)) merged.push(feed)
    }
    artifacts.feeds = merged
  }

  const plugins: Record<string, unknown> = {
    defaults,
    disabled,
    config,
    ...(Object.keys(secrets).length ? { secrets } : {}),
  }

  const converted = dump({ ...rest, artifacts, plugins })
  parseBusinessYaml(converted, environment)
  return converted
}

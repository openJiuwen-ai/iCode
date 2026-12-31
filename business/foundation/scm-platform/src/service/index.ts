// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { isValidVaultKeyId, type ConnectorId, type ConnectorSpiCommand } from '@icode-teams/plugin-sdk/foundation/connection-vault'
import { ConnectorRegistry } from './connector-registry.js'
import type {
  BusinessPrincipal,
  CallBusinessPlugin,
  PluginCaller,
  PluginExtensionRegistry,
  RuntimeConfigValues,
  ServerPluginConfig,
  ServerPluginScm,
} from '@icode-teams/plugin-sdk/host'
import { CodehubScmProvider } from '@icode-teams/plugin-sdk/node/scm'
import { GitCodeScmProvider } from '@icode-teams/plugin-sdk/node/scm'
import { GitHubScmProvider } from '@icode-teams/plugin-sdk/node/scm'
import { ScmTransport } from '@icode-teams/plugin-sdk/node/scm'
import { scmCapabilityProbe, type ScmProvider, type ScmProviderObject } from '@icode-teams/plugin-sdk/host/scm'
import type { ScmProviderCapabilities, ScmStatus, ScmSystem } from '../contract.js'
import { handleScmOperation, isBuiltInScmProvider } from './operations.js'
import { DEFAULT_LEGACY_KEY_ID, legacyConnectorKeyId, type ScmTokenKeyConfig } from './pat-crypto.js'
import { allProviderPolicies, providerPolicyOf } from './provider-policy.js'
import { createConnectionVaultService, createScmConnectorDriver, type ConnectorExtensionCaller } from './vault.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION

const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }

const providers: ScmProviderObject[] = [new GitHubScmProvider(), new CodehubScmProvider(), new GitCodeScmProvider()]
const transport = new ScmTransport()

const providerById = (id: ScmProvider): ScmProviderObject =>
  providers.find(provider => provider.id === id) ?? fail(500, `no provider registered for ${id}`)

const DIAGNOSTIC_ACTIONS = new Set(['scm.providers', 'scm.status'])
const CUSTODY_CALLER = 'enterprise-connections-server'
const CUSTODY_ACTIONS = new Set([
  'scm.systems', 'scm.operation-digest',
  'scm.credential.verify', 'scm.credential.store', 'scm.credential.adopt', 'scm.credential.delete', 'scm.credential.check',
  'scm.repositories.list', 'scm.repository.resolve', 'scm.repository.assert',
  'scm.sources.list', 'scm.sources.sync-list', 'scm.source.get',
])
const ALLOWED_RUNTIME_CONFIG_KEYS = new Set([
  'githubAllowedHosts',
  'githubApiBase',
  'githubProxyUrl',
  'codehubAllowedHosts',
  'codehubApiBase',
  'gitcodeAllowedHosts',
  'gitcodeApiBase',
  'verifyTimeoutMs',
])

const builtInCapabilities = (): ScmProviderCapabilities[] =>
  providers.map(provider => ({ id: provider.id, ...scmCapabilityProbe(provider) }))

const toScmCapabilities = (vaultCapabilities: readonly ReturnType<ConnectorRegistry['list']>[number][]): ScmProviderCapabilities[] => {
  const ordered: ScmProviderCapabilities[] = builtInCapabilities()
  const seen = new Set<string>(ordered.map(item => item.id))
  for (const cap of vaultCapabilities) {
    if (seen.has(cap.id)) continue
    seen.add(cap.id)
    ordered.push({
      id: cap.id,
      listIssues: cap.listSources === true,
      getIssue: cap.getSource === true,
      addIssueComment: cap.addIssueComment === true,
      getCommit: cap.getCommit === true,
      getChecksRollup: cap.getChecksRollup === true,
      verifyWebhook: cap.verifyWebhook === true,
      normalizeWebhookEvent: cap.normalizeWebhookEvent === true,
      getRepositoryById: cap.resolveRepository === true,
      listRepositories: cap.listRepositories === true,
    })
  }
  return ordered
}

const nonEmpty = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const camelCaseId = (connectorId: string): string =>
  connectorId.replace(/-([a-z0-9])/g, (_, char: string) => char.toUpperCase())

const secretKeyId = (keyName: string): string => {
  const normalized = keyName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+/, '')
  const candidate = `secret:scm-platform:${normalized || 'key'}`.slice(0, 128)
  return isValidVaultKeyId(candidate) ? candidate : DEFAULT_LEGACY_KEY_ID
}

const parseHostList = (value: unknown): string[] | undefined => {
  if (Array.isArray(value)) {
    const items = value.map(item => nonEmpty(item)).filter((item): item is string => item !== undefined)
    return items.length > 0 ? items : undefined
  }
  const text = nonEmpty(value)
  if (!text) return undefined
  if (text.startsWith('[')) {
    const parsed = JSON.parse(text) as unknown
    if (!Array.isArray(parsed)) return fail(400, 'allowedHosts must be a string list')
    const items = (parsed as unknown[]).map(item => nonEmpty(item)).filter((item): item is string => item !== undefined)
    return items.length > 0 ? items : undefined
  }
  const items = text.split(',').map(part => part.trim()).filter(Boolean)
  return items.length > 0 ? items : undefined
}

const parsePositiveTimeout = (value: unknown): number | undefined => {
  if (value === undefined || value === '') return undefined
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 100 || parsed > 120_000) {
    fail(400, 'verifyTimeoutMs must be an integer between 100 and 120000')
  }
  return parsed
}

interface ScmRuntimeSettings {
  githubAllowedHosts?: string[]
  githubApiBase?: string
  codehubAllowedHosts?: string[]
  codehubApiBase?: string
  gitcodeAllowedHosts?: string[]
  gitcodeApiBase?: string
  verifyTimeoutMs?: number
}

const extractSettings = (raw: Record<string, unknown>, strict: boolean): ScmRuntimeSettings => {
  if (strict) {
    const unknownKeys = Object.keys(raw).filter(key => !ALLOWED_RUNTIME_CONFIG_KEYS.has(key))
    if (unknownKeys.length > 0) fail(400, `unknown scm-platform configuration keys: ${unknownKeys.join(', ')}`)
  }
  const githubAllowedHosts = parseHostList(raw.githubAllowedHosts)
  const githubApiBase = nonEmpty(raw.githubApiBase)
  const codehubAllowedHosts = parseHostList(raw.codehubAllowedHosts)
  const codehubApiBase = nonEmpty(raw.codehubApiBase)
  const gitcodeAllowedHosts = parseHostList(raw.gitcodeAllowedHosts)
  const gitcodeApiBase = nonEmpty(raw.gitcodeApiBase)
  const verifyTimeoutMs = parsePositiveTimeout(raw.verifyTimeoutMs)
  return {
    ...(githubAllowedHosts ? { githubAllowedHosts } : {}),
    ...(githubApiBase ? { githubApiBase } : {}),
    ...(codehubAllowedHosts ? { codehubAllowedHosts } : {}),
    ...(codehubApiBase ? { codehubApiBase } : {}),
    ...(gitcodeAllowedHosts ? { gitcodeAllowedHosts } : {}),
    ...(gitcodeApiBase ? { gitcodeApiBase } : {}),
    ...(verifyTimeoutMs !== undefined ? { verifyTimeoutMs } : {}),
  }
}

async function loadPersistedSettings(dataDir: string | undefined): Promise<ScmRuntimeSettings> {
  if (!dataDir) return {}
  let source: string
  try {
    source = await readFile(join(dataDir, 'runtime-configuration.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  const parsed = JSON.parse(source) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid persisted scm-platform runtime configuration')
  }
  return extractSettings(parsed as Record<string, unknown>, true)
}

async function persistSettings(dataDir: string | undefined, values: RuntimeConfigValues): Promise<void> {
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

export default async function scmPlatform(ctx: Context, config: ServerPluginConfig) {
  const db = config.database
  if (!db) throw new Error('scm-platform requires the host plugin database')

  const rawConfigRecord = config as unknown as Record<string, unknown>
  const nestedConfig = rawConfigRecord.config && typeof rawConfigRecord.config === 'object' && !Array.isArray(rawConfigRecord.config)
    ? rawConfigRecord.config as Record<string, unknown>
    : {}
  const initialSettings = extractSettings({ ...nestedConfig, ...rawConfigRecord }, false)
  let runtimeSettings: ScmRuntimeSettings = {
    ...initialSettings,
    ...(await loadPersistedSettings(config.dataDir)),
  }

  const secrets = config.secrets ?? {}
  const rotationSuffixPattern = /^[A-Za-z0-9_-]+$/

  const collectConnectorKeys = (primaryNames: readonly string[]): {
    primary?: { name: string; value: string }
    keysById: Record<string, string>
  } => {
    const keysById: Record<string, string> = {}
    let primary: { name: string; value: string } | undefined
    for (const name of primaryNames) {
      const value = nonEmpty(secrets[name])
      if (!value) continue
      keysById[secretKeyId(name)] = value
      if (!primary) primary = { name, value }
    }
    for (const [name, rawSecret] of Object.entries(secrets)) {
      const value = nonEmpty(rawSecret)
      if (!value) continue
      const matchedPrefix = primaryNames.some(prefix => {
        const expected = `${prefix}_`
        return name.startsWith(expected) && rotationSuffixPattern.test(name.slice(expected.length))
      })
      if (matchedPrefix) {
        keysById[secretKeyId(name)] = value
      }
    }
    return { primary, keysById }
  }

  const effectiveScm = (): ServerPluginScm | undefined => {
    const githubKey = nonEmpty(config.scm?.github?.tokenEncryptionKey) ?? nonEmpty(secrets.githubTokenKey)
    const githubApiBase = nonEmpty(config.scm?.github?.apiBase) ?? runtimeSettings.githubApiBase
    const githubWebhookSecret = nonEmpty(config.scm?.github?.webhookSecret) ?? nonEmpty(secrets.githubWebhookSecret)
    const github = githubKey || githubApiBase || githubWebhookSecret
      ? {
          ...(githubKey ? { tokenEncryptionKey: githubKey } : {}),
          ...(githubApiBase ? { apiBase: githubApiBase } : {}),
          ...(githubWebhookSecret ? { webhookSecret: githubWebhookSecret } : {}),
        }
      : undefined

    const codehubKey = nonEmpty(config.scm?.codehub?.tokenEncryptionKey) ?? nonEmpty(secrets.codehubTokenKey)
    const codehubAllowedHosts = config.scm?.codehub?.allowedHosts ?? runtimeSettings.codehubAllowedHosts
    const codehub = codehubKey || codehubAllowedHosts
      ? {
          ...(codehubKey ? { tokenEncryptionKey: codehubKey } : {}),
          ...(codehubAllowedHosts ? { allowedHosts: codehubAllowedHosts } : {}),
          ...(config.scm?.codehub?.allowLoopbackInstance !== undefined ? { allowLoopbackInstance: config.scm.codehub.allowLoopbackInstance } : {}),
        }
      : undefined

    const gitcodeKey = nonEmpty(config.scm?.gitcode?.tokenEncryptionKey) ?? nonEmpty(secrets.gitcodeTokenKey)
    const gitcodeApiBase = nonEmpty(config.scm?.gitcode?.apiBase) ?? runtimeSettings.gitcodeApiBase
    const gitcode = gitcodeKey || gitcodeApiBase
      ? {
          ...(gitcodeKey ? { tokenEncryptionKey: gitcodeKey } : {}),
          ...(gitcodeApiBase ? { apiBase: gitcodeApiBase } : {}),
        }
      : undefined

    return github || codehub || gitcode
      ? { ...(github ? { github } : {}), ...(codehub ? { codehub } : {}), ...(gitcode ? { gitcode } : {}) }
      : undefined
  }

  const resolveKeyConfig = (connectorId: ConnectorId): ScmTokenKeyConfig | undefined => {
    if (isBuiltInScmProvider(connectorId)) {
      const legacyKey = nonEmpty(config.scm?.[connectorId]?.tokenEncryptionKey)
      const secretName = `${connectorId}TokenKey`
      const { primary, keysById } = collectConnectorKeys([secretName])
      if (legacyKey) {
        return {
          tokenEncryptionKey: legacyKey,
          keyId: legacyConnectorKeyId(connectorId),
          keysById: {
            ...keysById,
            [legacyConnectorKeyId(connectorId)]: legacyKey,
            [DEFAULT_LEGACY_KEY_ID]: legacyKey,
          },
        }
      }
      if (primary) {
        const keyId = secretKeyId(primary.name)
        return {
          tokenEncryptionKey: primary.value,
          keyId,
          keysById: {
            ...keysById,
            [keyId]: primary.value,
            [legacyConnectorKeyId(connectorId)]: primary.value,
            [DEFAULT_LEGACY_KEY_ID]: primary.value,
          },
        }
      }
      return undefined
    }
    const camel = camelCaseId(connectorId)
    const { primary, keysById } = collectConnectorKeys([
      `${connectorId}TokenKey`,
      `${camel}TokenKey`,
      `${connectorId}EncryptionKey`,
      `${camel}EncryptionKey`,
      `${connectorId}VaultKey`,
      `${camel}VaultKey`,
    ])
    if (!primary) return undefined
    const keyId = secretKeyId(primary.name)
    return {
      tokenEncryptionKey: primary.value,
      keyId,
      keysById: {
        ...keysById,
        [keyId]: primary.value,
      },
    }
  }

  const registry = new ConnectorRegistry()
  for (const policy of allProviderPolicies()) {
    registry.register(createScmConnectorDriver(providerById(policy.id), policy, transport, effectiveScm, db))
  }

  const extensions = config.extensions ?? (ctx as unknown as { extensions?: PluginExtensionRegistry }).extensions
  const builtInOrder = allProviderPolicies().map(policy => policy.id)

  const vault = await createConnectionVaultService({
    database: db,
    registry,
    extensions,
    resolveKeyConfig,
    resolveSystem: (connectorId, capabilities) => {
      if (isBuiltInScmProvider(connectorId)) {
        const descriptor = providerPolicyOf(connectorId).systemDescriptor(effectiveScm())
        return descriptor ? { ...descriptor, componentId: 'scm-platform-server', capabilities } : undefined
      }
      return {
        provider: connectorId,
        componentId: 'scm-platform-server',
        name: capabilities.name,
        instance: capabilities.userConfigurableInstance ? '' : (capabilities.defaultInstance ?? ''),
        ...(capabilities.userConfigurableInstance ? { userConfigurableInstance: true } : {}),
        ...(capabilities.allowedHosts ? { allowedHosts: [...capabilities.allowedHosts] } : {}),
        capabilities,
      }
    },
    resolveProviderStatus: (connectorId) => {
      if (isBuiltInScmProvider(connectorId)) {
        const scm = effectiveScm()
        const raw = providerPolicyOf(connectorId).rawConfig(scm)
        return { id: connectorId, configured: raw !== undefined, patEncryption: raw?.tokenEncryptionKey !== undefined }
      }
      const hasKey = resolveKeyConfig(connectorId) !== undefined
      return { id: connectorId, configured: hasKey, patEncryption: hasKey }
    },
  })

  const orderedStatus = async (): Promise<ScmStatus> => {
    const summary = await vault.status()
    const statusById = new Map(summary.providers.map(item => [item.id, item]))
    const orderedProviders = [
      ...builtInOrder.map(id => statusById.get(id)).filter((item): item is NonNullable<typeof item> => item !== undefined),
      ...summary.providers.filter(item => !builtInOrder.includes(item.id as ScmProvider)),
    ]
    return {
      providers: orderedProviders,
      credentials: summary.credentials,
      byKeyId: summary.byKeyId,
    }
  }

  const orderedSystems = (): { systems: ScmSystem[] } => {
    const scm = effectiveScm()
    const builtInSystems = allProviderPolicies()
      .map(policy => policy.systemDescriptor(scm))
      .filter((item): item is ScmSystem => item !== undefined)
    const seen = new Set<string>(builtInSystems.map(item => item.provider))
    const externalSystems: ScmSystem[] = vault.listSystems()
      .filter(item => !seen.has(item.provider))
      .map(item => ({
        provider: item.provider,
        name: item.name,
        instance: item.instance,
        ...(item.userConfigurableInstance ? { userConfigurableInstance: true } : {}),
        ...(item.allowedHosts ? { allowedHosts: [...item.allowedHosts] } : {}),
      }))
    return { systems: [...builtInSystems, ...externalSystems] }
  }

  ctx.provide('scm-platform-server', {
    version,
    health: () => true,
    async configure(values: RuntimeConfigValues) {
      if (!values || typeof values !== 'object' || Array.isArray(values)) {
        return fail(400, 'invalid scm-platform runtime configuration object')
      }
      const next = extractSettings(values as Record<string, unknown>, true)
      await persistSettings(config.dataDir, values)
      runtimeSettings = { ...initialSettings, ...next }
      return { ok: true }
    },
    async managementSnapshot() {
      const summary = await orderedStatus()
      return { providers: toScmCapabilities(vault.listDrivers()), credentials: summary.credentials }
    },
    async call(value: unknown, principal?: BusinessPrincipal, callPlugin?: CallBusinessPlugin, caller?: PluginCaller) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(400, 'invalid scm command')
      const action = String((value as Record<string, unknown>).action)
      if (!DIAGNOSTIC_ACTIONS.has(action) && !CUSTODY_ACTIONS.has(action)) return fail(400, 'unsupported scm command')
      if (CUSTODY_ACTIONS.has(action)) {
        if (!principal?.subject) fail(401, 'business identity is required')
        if (caller?.componentId !== CUSTODY_CALLER) fail(403, `scm credential custody requires an authorized caller (expected ${CUSTODY_CALLER})`)
      }
      return await ctx.observe.run(action, { componentId: 'scm-platform-server', version, 'business.scope': 'scm-platform' }, async operation => {
        const command = value as Record<string, unknown>
        if (CUSTODY_ACTIONS.has(action)) {
          const extensionCaller: ConnectorExtensionCaller | undefined = callPlugin
            ? (targetId: string, spiCommand: ConnectorSpiCommand) => callPlugin(targetId, spiCommand)
            : undefined
          const result = action === 'scm.systems'
            ? orderedSystems()
            : isBuiltInScmProvider(command.provider)
              ? await handleScmOperation({
                  scm: effectiveScm(),
                  providerOf: providerById,
                  transport,
                  database: db,
                  resolveKeyConfig: provider => resolveKeyConfig(provider),
                  ...(runtimeSettings.verifyTimeoutMs !== undefined ? { verifyTimeoutMs: runtimeSettings.verifyTimeoutMs } : {}),
                }, command, principal!.subject)
              : typeof command.provider === 'string' && vault.hasDriver(command.provider)
                ? await vault.handleCommand(command, principal!.subject, extensionCaller)
                : fail(400, 'provider must be a registered connector')
          operation.result({ outcome: action.slice('scm.'.length), caller: caller!.componentId })
          return result
        }
        if (action === 'scm.providers') {
          const result = { providers: toScmCapabilities(vault.listDrivers()) }
          operation.result({ outcome: 'providers', providers: result.providers.length })
          return result
        }
        const result = await orderedStatus()
        operation.result({ outcome: 'status', credentials: result.credentials.total, ...result.credentials.byProvider })
        return result
      })
    },
  })
}

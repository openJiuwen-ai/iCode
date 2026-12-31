// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  CONNECTION_CONNECTOR_EXTENSION_POINT,
  CONNECTION_CONNECTOR_SPI_VERSION,
  isValidConnectorId,
  isValidVaultKeyId,
  type ConnectorAccessibleRepository,
  type ConnectorCapabilities,
  type ConnectorCheckResult,
  type ConnectorConfiguredRepository,
  type ConnectorCurrentSource,
  type ConnectorDriver,
  type ConnectorId,
  type ConnectorPage,
  type ConnectorSourceRef,
  type ConnectorSourceSummary,
  type ConnectorSpiCommand,
  type ConnectorSystemDescriptor,
  type VaultCredentialRecord,
} from '@icode-teams/plugin-sdk/foundation/connection-vault'
import { ConnectorRegistry } from './connector-registry.js'
import { params, tableName } from '@icode-teams/plugin-sdk/host'
import type { ExtensionProviderEntry, PluginExtensionRegistry } from '@icode-teams/plugin-sdk/host'
import type { PluginDatabase, PluginDatabaseTransaction, ServerPluginScm } from '@icode-teams/plugin-sdk/host'
import { scmCapabilityProbe, type ScmProviderObject } from '@icode-teams/plugin-sdk/host/scm'
import type { ScmTransport } from '@icode-teams/plugin-sdk/node/scm'
import type { ScmProviderStatus, ScmStatus } from '../contract.js'
import { ddl } from './ddl.js'
import { ensureInitialTables } from './initial-tables.js'
import { handleScmOperation } from './operations.js'
import {
  DEFAULT_LEGACY_KEY_ID,
  decryptPat,
  encryptPatWithKeyId,
  hmacDigest,
  legacyConnectorKeyId,
  type ScmTokenKeyConfig,
} from './pat-crypto.js'
import type { ScmProviderPolicy } from './provider-policy.js'

function fail(status: number, message: string): never {
  throw Object.assign(new Error(message), { status })
}

export type ConnectorExtensionCaller = (componentId: string, command: ConnectorSpiCommand) => Promise<unknown>

export interface VaultKeyRing {
  readonly defaultKeyId?: string
  readonly tokenEncryptionKey?: string
  readonly keysById?: Readonly<Record<string, string>>
}

export interface ConnectionVaultOptions {
  readonly database: PluginDatabase
  readonly registry?: ConnectorRegistry
  readonly drivers?: readonly ConnectorDriver[]
  readonly extensions?: PluginExtensionRegistry
  readonly callExtension?: ConnectorExtensionCaller
  readonly resolveKeyConfig?: (connectorId: ConnectorId) => ScmTokenKeyConfig | undefined
  readonly keyRing?: VaultKeyRing
  readonly allowLoopbackInstance?: boolean
  readonly resolveInstance?: (connectorId: ConnectorId, instance: unknown, options?: { allowUndefined?: boolean; allowChanged?: boolean }) => string
  readonly resolveSystem?: (connectorId: ConnectorId, capabilities: ConnectorCapabilities) => ConnectorSystemDescriptor | undefined
  readonly resolveProviderStatus?: (connectorId: ConnectorId, capabilities: ConnectorCapabilities) => ScmProviderStatus
  readonly componentId?: string
  readonly ensureSchema?: boolean
}

export interface VaultStoreCredentialInput {
  readonly connectionId: string
  readonly credentialId?: string
  readonly connectorId: ConnectorId
  readonly instance: string
  readonly token: string
  readonly maintainedBy: string
  readonly keyId?: string
  readonly actor?: string
}

export interface VaultAdoptCredentialInput {
  readonly connectionId: string
  readonly credentialId?: string
  readonly connectorId: ConnectorId
  readonly instance: string
  readonly ciphertext: string
  readonly maintainedBy: string
  readonly keyId?: string
  readonly actor?: string
}

export interface VaultDeleteCredentialInput {
  readonly connectionId: string
  readonly credentialId?: string
  readonly connectorId: ConnectorId
  readonly maintainedBy: string
  readonly actor?: string
}

export interface VaultCheckCredentialInput {
  readonly connectionId: string
  readonly credentialId?: string
  readonly connectorId: ConnectorId
  readonly instance: string
  readonly expectedAccountId: string
  readonly actor: string
}

export interface ConnectionVaultStatus extends ScmStatus {
  readonly byKeyId: Record<string, number>
}

export interface ConnectionVaultService {
  readonly registry: ConnectorRegistry
  hasDriver(connectorId: ConnectorId): boolean
  listDrivers(): ConnectorCapabilities[]
  listSystems(): ConnectorSystemDescriptor[]
  status(): Promise<ConnectionVaultStatus>
  operationDigest(connectorId: ConnectorId, payload: string): { digest: string }
  verifyCredential(input: { connectorId: ConnectorId; instance?: string; token: string }, callExtension?: ConnectorExtensionCaller): Promise<{ instance: string; accountId: string; login: string; checkedAt: string }>
  storeCredential(input: VaultStoreCredentialInput, callExtension?: ConnectorExtensionCaller): Promise<VaultCredentialRecord>
  adoptCredential(input: VaultAdoptCredentialInput): Promise<{ adopted: boolean; credentialId: string; keyId: string }>
  deleteCredential(input: VaultDeleteCredentialInput): Promise<{ ok: true }>
  getCredentialRecord(credentialId: string): Promise<VaultCredentialRecord | undefined>
  listCredentialRecords(filter?: { connectionId?: string; connectorId?: ConnectorId }): Promise<VaultCredentialRecord[]>
  checkCredential(input: VaultCheckCredentialInput, callExtension?: ConnectorExtensionCaller): Promise<ConnectorCheckResult>
  listRepositories(input: { connectionId: string; credentialId?: string; connectorId: ConnectorId; instance: string; page: number }, callExtension?: ConnectorExtensionCaller): Promise<ConnectorPage<ConnectorAccessibleRepository>>
  resolveRepository(input: { connectionId: string; credentialId?: string; connectorId: ConnectorId; instance: string; configured: ConnectorConfiguredRepository }, callExtension?: ConnectorExtensionCaller): Promise<ConnectorAccessibleRepository>
  assertRepository(input: { connectionId: string; credentialId?: string; connectorId: ConnectorId; instance: string; repositoryId: string; repositories: readonly ConnectorConfiguredRepository[] }, callExtension?: ConnectorExtensionCaller): Promise<{ ok: true }>
  listSources(input: { connectionId: string; credentialId?: string; connectorId: ConnectorId; instance: string; repositoryId: string; page: number; repositoryPath?: string }, callExtension?: ConnectorExtensionCaller): Promise<ConnectorPage<ConnectorSourceSummary>>
  getSource(input: { connectionId: string; credentialId?: string; connectorId: ConnectorId; instance: string; sourceRef: ConnectorSourceRef; repositoryPath?: string }, callExtension?: ConnectorExtensionCaller): Promise<ConnectorCurrentSource>
  handleCommand(command: Record<string, unknown>, actor: string, callExtension?: ConnectorExtensionCaller): Promise<unknown>
}

interface StoredCredentialRow {
  credential_id: string
  connection_id: string
  provider: string
  instance: string
  ciphertext: string
  key_id: string
  maintained_by: string
  updated_at: string | Date
}

function query<Row>(client: PluginDatabaseTransaction, sql: string, values: unknown[]) {
  return client.query<Row>(...params(client, sql, values))
}

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const IPV4_LITERAL = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const IPV6_MAPPED_HEX = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/
const IPV6_MAPPED_DOTTED = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

const isPrivateIpv4 = (a: number, b: number, c: number, d: number): boolean => {
  if ([a, b, c, d].some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255)) return true
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

const isPrivateOrLoopbackHost = (rawHost: string): boolean => {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true
  const ipv4 = IPV4_LITERAL.exec(host)
  if (ipv4) {
    return isPrivateIpv4(Number(ipv4[1]), Number(ipv4[2]), Number(ipv4[3]), Number(ipv4[4]))
  }
  if (host.includes(':')) {
    if (host === '::' || host === '::1') return true
    const mappedHex = IPV6_MAPPED_HEX.exec(host)
    if (mappedHex) {
      const high = Number.parseInt(mappedHex[1]!, 16)
      const low = Number.parseInt(mappedHex[2]!, 16)
      return isPrivateIpv4((high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff)
    }
    const mappedDotted = IPV6_MAPPED_DOTTED.exec(host)
    if (mappedDotted) {
      return isPrivateIpv4(Number(mappedDotted[1]), Number(mappedDotted[2]), Number(mappedDotted[3]), Number(mappedDotted[4]))
    }
    const firstGroup = host.split(':', 1)[0] ?? ''
    if (/^[0-9a-f]{1,4}$/.test(firstGroup)) {
      const value = Number.parseInt(firstGroup, 16)
      if ((value & 0xfe00) === 0xfc00) return true
      if ((value & 0xffc0) === 0xfe80) return true
    }
    if (host.startsWith('0:0:0:0:0:0:0:')) {
      const tail = host.slice('0:0:0:0:0:0:0:'.length)
      if (tail === '0' || tail === '1') return true
    }
    return false
  }
  return false
}

const isValidAllowedHostEntry = (entry: string): boolean => {
  const normalized = entry.trim().toLowerCase()
  if (!normalized || normalized !== entry.toLowerCase()) return false
  const body = normalized.startsWith('*.') ? normalized.slice(2) : normalized
  if (!body) return false
  if (body === '127.0.0.1') return true
  if (body === 'localhost' || body.includes(':') || body.startsWith('[') || IPV4_LITERAL.test(body)) return false
  return body.split('.').every(label => HOST_LABEL.test(label))
}

const isHostAllowed = (host: string, allowedHosts: readonly string[]): boolean => {
  const hostname = host.toLowerCase()
  return allowedHosts.some(rawEntry => {
    if (!isValidAllowedHostEntry(rawEntry)) return false
    const entry = rawEntry.toLowerCase()
    if (!entry.startsWith('*.')) return entry === hostname
    const suffix = entry.slice(1)
    const prefix = hostname.slice(0, -suffix.length)
    return hostname.endsWith(suffix) && prefix.length > 0 && prefix.split('.').every(label => HOST_LABEL.test(label))
  })
}

const validateUserConfigurableInstance = (
  value: unknown,
  allowedHosts: readonly string[] | undefined,
  options: { allowChanged?: boolean; allowLoopback?: boolean } = {},
): string => {
  const rejectInvalid = (): never =>
    options.allowChanged ? fail(409, 'connection-instance-changed') : fail(400, 'connection-instance-invalid')
  const rejectDisallowed = (): never =>
    options.allowChanged ? fail(409, 'connection-instance-changed') : fail(403, 'connection-instance-not-allowed')
  if (typeof value !== 'string' || !value || value.length > 2048 || value !== value.trim() || /[\s\\]/.test(value)) {
    return rejectInvalid()
  }
  const url = URL.parse(value)
  if (!url) return rejectInvalid()
  const host = url.hostname.toLowerCase()
  const loopback = options.allowLoopback === true && host === '127.0.0.1'
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) return rejectInvalid()
  if (url.username || url.password || url.search || url.hash) return rejectInvalid()
  if (!loopback && isPrivateOrLoopbackHost(host)) return rejectInvalid()
  if (!Array.isArray(allowedHosts) || allowedHosts.length === 0 || !isHostAllowed(host, allowedHosts)) {
    return rejectDisallowed()
  }
  const normalizedPath = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${normalizedPath}`
}

const checkedNonEmptyString = (value: unknown, label: string, max: number): string =>
  typeof value === 'string' && value.length > 0 && value.length <= max
    ? value
    : fail(400, `${label} must be a non-empty string of at most ${max} characters`)

const checkedConnector = (value: unknown): ConnectorId =>
  isValidConnectorId(value) ? value : fail(400, 'invalid connector id')

const checkedOptionalKeyId = (value: unknown): string | undefined => {
  if (value === undefined) return undefined
  return isValidVaultKeyId(value) ? value : fail(400, 'invalid vault key id')
}

const isoTimestamp = (value: string | Date): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString()

const toRecord = (row: StoredCredentialRow): VaultCredentialRecord => {
  const updatedAt = isoTimestamp(row.updated_at)
  return {
    credentialId: row.credential_id,
    connectionId: row.connection_id,
    connectorId: row.provider,
    instance: row.instance,
    keyId: row.key_id,
    maintainedBy: row.maintained_by,
    createdAt: updatedAt,
    updatedAt,
  }
}

async function insertAuditEvent(
  client: PluginDatabaseTransaction,
  connectorId: ConnectorId,
  connectionId: string,
  instance: string,
  event: 'connected' | 'reauthorized' | 'auth_failed' | 'removed',
  actor: string,
): Promise<void> {
  await query(
    client,
    `INSERT INTO ${tableName(client, 'scm_credential_events')} (connection_id, provider, repo_full_path, event, actor, occurred_at)
     VALUES (NULL, $1, $2, $3, $4, ${client.dialect === 'postgres' ? 'now()' : '$5'})`,
    [connectorId, `connection:${connectionId}@${instance}`, event, actor, ...(client.dialect === 'postgres' ? [] : [Date.now()])],
  )
}

export function createScmConnectorDriver(
  providerObject: ScmProviderObject,
  policy: ScmProviderPolicy,
  transport: ScmTransport,
  getScmConfig: () => ServerPluginScm | undefined,
  database: PluginDatabase,
): ConnectorDriver {
  const probe = scmCapabilityProbe(providerObject)
  const deps = () => ({
    scm: getScmConfig(),
    providerOf: () => providerObject,
    transport,
    database,
  })
  return {
    id: policy.id,
    describe(): ConnectorCapabilities {
      const descriptor = policy.systemDescriptor(getScmConfig())
      return {
        id: policy.id,
        name: policy.displayName,
        ...(descriptor?.userConfigurableInstance ? { userConfigurableInstance: true } : {}),
        ...(descriptor?.allowedHosts ? { allowedHosts: descriptor.allowedHosts } : {}),
        ...(descriptor?.instance ? { defaultInstance: descriptor.instance } : {}),
        listRepositories: probe.listRepositories,
        resolveRepository: true,
        listSources: probe.listIssues,
        syncSources: probe.listIssues,
        getSource: probe.getIssue,
        addIssueComment: probe.addIssueComment,
        getCommit: probe.getCommit,
        getChecksRollup: probe.getChecksRollup,
        verifyWebhook: probe.verifyWebhook,
        normalizeWebhookEvent: probe.normalizeWebhookEvent,
      }
    },
    async verifyCredential(input) {
      const result = await handleScmOperation(deps(), {
        action: 'scm.credential.verify',
        provider: policy.id,
        ...(input.instance === undefined ? {} : { instance: input.instance }),
        token: input.token,
      }, 'vault') as { instance: string; accountId: string; login: string }
      return {
        ...result,
        checkedAt: new Date().toISOString(),
      }
    },
  }
}

export function createRemoteExtensionConnectorDriver(
  entry: ExtensionProviderEntry,
  callExtension: ConnectorExtensionCaller,
): ConnectorDriver {
  const id = entry.id && isValidConnectorId(entry.id) ? entry.id : fail(500, `invalid extension connector id on ${entry.componentId}`)
  const metadata = entry.metadata ?? {}
  const capabilitySet = new Set(entry.capabilities ?? [])
  const toKebab = (key: string): string => key.replace(/[A-Z]/g, char => `-${char.toLowerCase()}`)
  const readBool = (key: string): boolean | undefined =>
    typeof metadata[key] === 'boolean' ? metadata[key] as boolean : (capabilitySet.has(key) || capabilitySet.has(toKebab(key))) ? true : undefined
  const allowedHosts = Array.isArray(metadata.allowedHosts) && metadata.allowedHosts.every(item => typeof item === 'string')
    ? [...(metadata.allowedHosts as string[])]
    : undefined
  const describe = (): ConnectorCapabilities => ({
    id,
    name: typeof metadata.name === 'string' && metadata.name ? metadata.name : id,
    ...(typeof metadata.userConfigurableInstance === 'boolean' ? { userConfigurableInstance: metadata.userConfigurableInstance } : {}),
    ...(allowedHosts ? { allowedHosts } : {}),
    ...(typeof metadata.defaultInstance === 'string' ? { defaultInstance: metadata.defaultInstance } : {}),
    ...(readBool('listRepositories') !== undefined ? { listRepositories: readBool('listRepositories') } : {}),
    ...(readBool('resolveRepository') !== undefined ? { resolveRepository: readBool('resolveRepository') } : {}),
    ...(readBool('listSources') !== undefined ? { listSources: readBool('listSources') } : {}),
    ...(readBool('syncSources') !== undefined ? { syncSources: readBool('syncSources') } : {}),
    ...(readBool('getSource') !== undefined ? { getSource: readBool('getSource') } : {}),
    ...(readBool('addIssueComment') !== undefined ? { addIssueComment: readBool('addIssueComment') } : {}),
    ...(readBool('getCommit') !== undefined ? { getCommit: readBool('getCommit') } : {}),
    ...(readBool('getChecksRollup') !== undefined ? { getChecksRollup: readBool('getChecksRollup') } : {}),
    ...(readBool('verifyWebhook') !== undefined ? { verifyWebhook: readBool('verifyWebhook') } : {}),
    ...(readBool('normalizeWebhookEvent') !== undefined ? { normalizeWebhookEvent: readBool('normalizeWebhookEvent') } : {}),
  })
  return {
    id,
    describe,
    verifyCredential: input =>
      callExtension(entry.componentId, { action: 'connector.verify', ...(input.instance === undefined ? {} : { instance: input.instance }), token: input.token }) as Promise<{ instance: string; accountId: string; login: string; checkedAt: string }>,
    listRepositories: input =>
      callExtension(entry.componentId, { action: 'connector.repositories.list', ...input }) as Promise<ConnectorPage<ConnectorAccessibleRepository>>,
    resolveRepository: input =>
      callExtension(entry.componentId, { action: 'connector.repository.resolve', ...input }) as Promise<ConnectorAccessibleRepository>,
    listSources: input =>
      callExtension(entry.componentId, { action: 'connector.sources.list', ...input }) as Promise<ConnectorPage<ConnectorSourceSummary>>,
    getSource: input =>
      callExtension(entry.componentId, { action: 'connector.source.get', ...input }) as Promise<ConnectorCurrentSource>,
  }
}

export async function createConnectionVaultService(options: ConnectionVaultOptions): Promise<ConnectionVaultService> {
  const db = options.database
  if (options.ensureSchema !== false) {
    if (db.dialect === 'postgres') {
      for (const statement of ddl) {
        await db.query(statement)
      }
    } else {
      await ensureInitialTables(db)
    }
  }
  const registry = options.registry ?? new ConnectorRegistry()
  for (const driver of options.drivers ?? []) {
    if (!registry.get(driver.id)) registry.register(driver)
  }
  const componentId = options.componentId ?? 'scm-platform-server'

  const activeExtensionEntries = (): readonly ExtensionProviderEntry[] =>
    options.extensions
      ? options.extensions.list(CONNECTION_CONNECTOR_EXTENSION_POINT, { version: CONNECTION_CONNECTOR_SPI_VERSION })
      : []

  const resolveDriver = (connectorId: ConnectorId, callExtension?: ConnectorExtensionCaller): ConnectorDriver => {
    const local = registry.get(connectorId)
    const matches = activeExtensionEntries().filter(item => item.id === connectorId)
    if (matches.length > 1 || (local && matches.length > 0)) {
      return fail(409, `duplicate connector extension id: ${connectorId}`)
    }
    if (local) return local
    const entry = matches[0]
    if (entry) {
      const invoker = callExtension ?? options.callExtension
      if (!invoker) return fail(503, 'connector-extension-caller-unavailable')
      return createRemoteExtensionConnectorDriver(entry, invoker)
    }
    return registry.require(connectorId)
  }

  const allCapabilities = (): Array<{ capabilities: ConnectorCapabilities; componentId: string }> => {
    const map = new Map<ConnectorId, { capabilities: ConnectorCapabilities; componentId: string }>()
    for (const cap of registry.list()) {
      map.set(cap.id, { capabilities: cap, componentId })
    }
    for (const entry of activeExtensionEntries()) {
      if (!entry.id || !isValidConnectorId(entry.id)) continue
      if (map.has(entry.id)) {
        return fail(409, `duplicate connector extension id: ${entry.id}`)
      }
      const driver = createRemoteExtensionConnectorDriver(entry, async () => fail(503, 'connector-extension-caller-unavailable'))
      map.set(entry.id, { capabilities: driver.describe(), componentId: entry.componentId })
    }
    return [...map.values()].sort((a, b) => a.capabilities.id.localeCompare(b.capabilities.id))
  }

  const keyConfigOf = (connectorId: ConnectorId): ScmTokenKeyConfig | undefined => {
    const resolved = options.resolveKeyConfig?.(connectorId)
    if (resolved) return resolved
    if (!options.keyRing) return undefined
    const hasKeys = Boolean(options.keyRing.tokenEncryptionKey || (options.keyRing.keysById && Object.keys(options.keyRing.keysById).length > 0))
    if (!hasKeys) return undefined
    return {
      ...(options.keyRing.tokenEncryptionKey !== undefined ? { tokenEncryptionKey: options.keyRing.tokenEncryptionKey } : {}),
      keyId: options.keyRing.defaultKeyId ?? legacyConnectorKeyId(connectorId),
      ...(options.keyRing.keysById !== undefined ? { keysById: options.keyRing.keysById } : {}),
    }
  }

  const requireKeyConfig = (connectorId: ConnectorId): ScmTokenKeyConfig => {
    const config = keyConfigOf(connectorId)
    if (!config || (!config.tokenEncryptionKey && !(config.keysById && Object.keys(config.keysById).length > 0))) {
      return fail(503, 'connection-system-unavailable')
    }
    return config
  }

  const resolveInstance = (
    connectorId: ConnectorId,
    value: unknown,
    capabilities: ConnectorCapabilities,
    instanceOptions: { allowUndefined?: boolean; allowChanged?: boolean } = {},
  ): string => {
    if (options.resolveInstance) return options.resolveInstance(connectorId, value, instanceOptions)
    if (capabilities.userConfigurableInstance) {
      return validateUserConfigurableInstance(value, capabilities.allowedHosts, {
        allowChanged: instanceOptions.allowChanged,
        allowLoopback: options.allowLoopbackInstance,
      })
    }
    const fixed = capabilities.defaultInstance
    if (fixed !== undefined) {
      if (instanceOptions.allowUndefined && value === undefined) return fixed
      return value === fixed ? fixed : fail(409, 'connection-instance-changed')
    }
    return checkedNonEmptyString(value, 'instance', 2048)
  }

  const loadStoredCredential = async (
    connectionId: string,
    credentialId: string,
    connectorId: ConnectorId,
    instance: string,
  ): Promise<StoredCredentialRow> => {
    const row = (await query<StoredCredentialRow>(
      db,
      `SELECT credential_id, connection_id, provider, instance, ciphertext, key_id, maintained_by, updated_at
       FROM ${tableName(db, 'scm_managed_credentials')}
       WHERE credential_id = $1`,
      [credentialId],
    )).rows[0]
    if (!row || row.connection_id !== connectionId || row.provider !== connectorId) {
      fail(503, `${connectorId}-credential-corrupt`)
    }
    if (row.instance !== instance) fail(409, 'connection-instance-changed')
    return row
  }

  const decryptStoredToken = (connectorId: ConnectorId, row: StoredCredentialRow): string => {
    const keyConfig = requireKeyConfig(connectorId)
    try {
      return decryptPat(keyConfig, row.ciphertext, row.key_id)
    } catch {
      return fail(503, `${connectorId}-credential-corrupt`)
    }
  }

  const mapConnectorCheckFailure = (connectorId: ConnectorId, error: unknown): string | undefined => {
    const message = error instanceof Error ? error.message : ''
    const status = (error as { status?: number } | null)?.status
    const prefix = `${connectorId}-`
    if (message.startsWith(prefix)) {
      const suffix = message.slice(prefix.length).split(':', 1)[0] ?? ''
      if (['access-denied', 'rate-limited', 'unavailable', 'account-mismatch', 'credential-corrupt'].includes(suffix)) {
        return `${connectorId}-${suffix}`
      }
    }
    if (status === 401 || status === 403 || status === 404) return `${connectorId}-access-denied`
    if (status === 429) return `${connectorId}-rate-limited`
    if (status === 502 || status === 503 || status === 504) return `${connectorId}-unavailable`
    return undefined
  }

  const service: ConnectionVaultService = {
    registry,

    hasDriver(connectorId: ConnectorId): boolean {
      if (!isValidConnectorId(connectorId)) return false
      if (registry.get(connectorId)) return true
      return activeExtensionEntries().some(entry => entry.id === connectorId)
    },

    listDrivers(): ConnectorCapabilities[] {
      return allCapabilities().map(item => item.capabilities)
    },

    listSystems(): ConnectorSystemDescriptor[] {
      const systems: ConnectorSystemDescriptor[] = []
      for (const { capabilities, componentId: ownerComponentId } of allCapabilities()) {
        if (options.resolveSystem) {
          const custom = options.resolveSystem(capabilities.id, capabilities)
          if (custom) systems.push(custom)
          continue
        }
        if (!keyConfigOf(capabilities.id)) continue
        systems.push({
          provider: capabilities.id,
          componentId: ownerComponentId,
          name: capabilities.name,
          instance: capabilities.userConfigurableInstance ? '' : (capabilities.defaultInstance ?? ''),
          ...(capabilities.userConfigurableInstance ? { userConfigurableInstance: true } : {}),
          ...(capabilities.allowedHosts ? { allowedHosts: [...capabilities.allowedHosts] } : {}),
          capabilities,
        })
      }
      return systems
    },

    async status(): Promise<ConnectionVaultStatus> {
      const rowsResult = await db.query<{ provider: string; key_id: string; count: number }>(
        `SELECT provider, key_id, count(*) AS count FROM ${tableName(db, 'scm_managed_credentials')} GROUP BY provider, key_id`,
      )
      const byProvider: Record<string, number> = {}
      const byKeyId: Record<string, number> = {}
      const providers: ScmProviderStatus[] = []
      for (const { capabilities } of allCapabilities()) {
        byProvider[capabilities.id] = 0
        if (options.resolveProviderStatus) {
          providers.push(options.resolveProviderStatus(capabilities.id, capabilities))
        } else {
          const cfg = keyConfigOf(capabilities.id)
          const hasKey = Boolean(cfg && (cfg.tokenEncryptionKey || (cfg.keysById && Object.keys(cfg.keysById).length > 0)))
          providers.push({ id: capabilities.id, configured: hasKey, patEncryption: hasKey })
        }
      }
      let total = 0
      for (const row of rowsResult.rows) {
        const count = Number(row.count)
        total += count
        byProvider[row.provider] = (byProvider[row.provider] ?? 0) + count
        const keyLabel = row.key_id || DEFAULT_LEGACY_KEY_ID
        byKeyId[keyLabel] = (byKeyId[keyLabel] ?? 0) + count
      }
      return {
        providers,
        credentials: { total, byProvider },
        byKeyId,
      }
    },

    operationDigest(connectorId: ConnectorId, payload: string): { digest: string } {
      const id = checkedConnector(connectorId)
      const text = checkedNonEmptyString(payload, 'payload', 65536)
      return { digest: hmacDigest(requireKeyConfig(id), text) }
    },

    async verifyCredential(input, callExtension) {
      const id = checkedConnector(input.connectorId)
      const driver = resolveDriver(id, callExtension)
      requireKeyConfig(id)
      const token = checkedNonEmptyString(input.token, 'token', 4096)
      const instance = resolveInstance(id, input.instance, driver.describe(), { allowUndefined: true })
      const verified = await driver.verifyCredential({ instance, token })
      return {
        instance: verified.instance,
        accountId: verified.accountId,
        login: verified.login,
        checkedAt: verified.checkedAt || new Date().toISOString(),
      }
    },

    async storeCredential(input, callExtension) {
      const id = checkedConnector(input.connectorId)
      const driver = resolveDriver(id, callExtension)
      const connectionId = checkedNonEmptyString(input.connectionId, 'connectionId', 200)
      const credentialId = input.credentialId === undefined ? connectionId : checkedNonEmptyString(input.credentialId, 'credentialId', 200)
      const instance = resolveInstance(id, input.instance, driver.describe())
      const token = checkedNonEmptyString(input.token, 'token', 4096)
      const maintainedBy = checkedNonEmptyString(input.maintainedBy, 'maintainedBy', 256)
      const actor = input.actor ?? maintainedBy
      const requestedKeyId = checkedOptionalKeyId(input.keyId)
      const keyConfig = requireKeyConfig(id)
      const { ciphertext, keyId } = encryptPatWithKeyId(keyConfig, token, requestedKeyId)
      await db.transaction(async client => {
        const existing = await query<{ credential_id: string; connection_id: string }>(
          client,
          `SELECT credential_id, connection_id FROM ${tableName(client, 'scm_managed_credentials')} WHERE credential_id = $1 ${client.dialect === 'sqlite' ? '' : 'FOR UPDATE'}`,
          [credentialId],
        )
        if (existing.rowCount) {
          if (existing.rows[0].connection_id !== connectionId) fail(409, 'credential-connection-mismatch')
          await query(
            client,
            `UPDATE ${tableName(client, 'scm_managed_credentials')}
             SET provider = $2, instance = $3, ciphertext = $4, key_id = $5, maintained_by = $6, updated_at = CURRENT_TIMESTAMP
             WHERE credential_id = $1`,
            [credentialId, id, instance, ciphertext, keyId, maintainedBy],
          )
          await insertAuditEvent(client, id, connectionId, instance, 'reauthorized', actor)
        } else {
          const prior = await query<{ credential_id: string }>(
            client,
            `SELECT credential_id FROM ${tableName(client, 'scm_managed_credentials')} WHERE connection_id = $1 LIMIT 1`,
            [connectionId],
          )
          await query(
            client,
            `INSERT INTO ${tableName(client, 'scm_managed_credentials')} (credential_id, connection_id, provider, instance, ciphertext, key_id, maintained_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [credentialId, connectionId, id, instance, ciphertext, keyId, maintainedBy],
          )
          await insertAuditEvent(client, id, connectionId, instance, prior.rowCount ? 'reauthorized' : 'connected', actor)
        }
      })
      const stored = await service.getCredentialRecord(credentialId)
      if (!stored) return fail(500, 'credential-storage-missing')
      return stored
    },

    async adoptCredential(input) {
      const id = checkedConnector(input.connectorId)
      const connectionId = checkedNonEmptyString(input.connectionId, 'connectionId', 200)
      const credentialId = input.credentialId === undefined ? connectionId : checkedNonEmptyString(input.credentialId, 'credentialId', 200)
      const instance = checkedNonEmptyString(input.instance, 'instance', 2048)
      const maintainedBy = checkedNonEmptyString(input.maintainedBy, 'maintainedBy', 256)
      const actor = input.actor ?? maintainedBy
      const keyId = checkedOptionalKeyId(input.keyId) ?? keyConfigOf(id)?.keyId ?? legacyConnectorKeyId(id)
      const parts = typeof input.ciphertext === 'string' && input.ciphertext.length <= 8192 ? input.ciphertext.split(':') : []
      if (parts.length !== 3 || parts.some(part => !part || !/^[A-Za-z0-9_-]+$/.test(part))) {
        fail(400, 'connection-credential-invalid')
      }
      const ciphertext = parts.join(':')
      let adopted = false
      await db.transaction(async client => {
        try {
          const inserted = await query(
            client,
            `INSERT INTO ${tableName(client, 'scm_managed_credentials')} (credential_id, connection_id, provider, instance, ciphertext, key_id, maintained_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7) ${client.dialect === 'mysql' ? '' : 'ON CONFLICT (credential_id) DO NOTHING'}`,
            [credentialId, connectionId, id, instance, ciphertext, keyId, maintainedBy],
          )
          adopted = inserted.rowCount === 1
        } catch (error) {
          if (client.dialect !== 'mysql' || (error as { code?: string }).code !== 'ER_DUP_ENTRY') throw error
        }
        if (adopted) await insertAuditEvent(client, id, connectionId, instance, 'connected', actor)
      })
      return { adopted, credentialId, keyId }
    },

    async deleteCredential(input) {
      const id = checkedConnector(input.connectorId)
      const connectionId = checkedNonEmptyString(input.connectionId, 'connectionId', 200)
      const credentialId = input.credentialId === undefined ? undefined : checkedNonEmptyString(input.credentialId, 'credentialId', 200)
      const maintainedBy = checkedNonEmptyString(input.maintainedBy, 'maintainedBy', 256)
      const actor = input.actor ?? maintainedBy
      await db.transaction(async client => {
        const table = tableName(client, 'scm_managed_credentials')
        const where = credentialId !== undefined ? 'credential_id = $1 AND connection_id = $2' : 'connection_id = $1'
        const values = credentialId !== undefined ? [credentialId, connectionId] : [connectionId]
        const deleted = client.dialect === 'mysql'
          ? await query<{ instance: string }>(client, `SELECT instance FROM ${table} WHERE ${where} FOR UPDATE`, values)
          : await query<{ instance: string }>(client, `DELETE FROM ${table} WHERE ${where} RETURNING instance`, values)
        if (client.dialect === 'mysql') await query(client, `DELETE FROM ${table} WHERE ${where}`, values)
        for (const row of deleted.rows) await insertAuditEvent(client, id, connectionId, row.instance, 'removed', actor)
      })
      return { ok: true }
    },

    async getCredentialRecord(credentialId: string): Promise<VaultCredentialRecord | undefined> {
      const id = checkedNonEmptyString(credentialId, 'credentialId', 200)
      const row = (await query<StoredCredentialRow>(
        db,
        `SELECT credential_id, connection_id, provider, instance, ciphertext, key_id, maintained_by, updated_at
         FROM ${tableName(db, 'scm_managed_credentials')}
         WHERE credential_id = $1`,
        [id],
      )).rows[0]
      return row ? toRecord(row) : undefined
    },

    async listCredentialRecords(filter?: { connectionId?: string; connectorId?: ConnectorId }): Promise<VaultCredentialRecord[]> {
      const clauses: string[] = []
      const values: unknown[] = []
      if (filter?.connectionId !== undefined) {
        values.push(checkedNonEmptyString(filter.connectionId, 'connectionId', 200))
        clauses.push(`connection_id = $${values.length}`)
      }
      if (filter?.connectorId !== undefined) {
        values.push(checkedConnector(filter.connectorId))
        clauses.push(`provider = $${values.length}`)
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      const result = await query<StoredCredentialRow>(
        db,
        `SELECT credential_id, connection_id, provider, instance, ciphertext, key_id, maintained_by, updated_at
         FROM ${tableName(db, 'scm_managed_credentials')}
         ${where}
         ORDER BY provider, connection_id, credential_id`,
        values,
      )
      return result.rows.map(toRecord)
    },

    async checkCredential(input, callExtension): Promise<ConnectorCheckResult> {
      const id = checkedConnector(input.connectorId)
      const driver = resolveDriver(id, callExtension)
      requireKeyConfig(id)
      const connectionId = checkedNonEmptyString(input.connectionId, 'connectionId', 200)
      const credentialId = input.credentialId === undefined ? connectionId : checkedNonEmptyString(input.credentialId, 'credentialId', 200)
      const instance = resolveInstance(id, input.instance, driver.describe(), { allowChanged: true })
      const expectedAccountId = checkedNonEmptyString(input.expectedAccountId, 'expectedAccountId', 256)
      let token: string
      try {
        token = decryptStoredToken(id, await loadStoredCredential(connectionId, credentialId, id, instance))
      } catch (error) {
        if (error instanceof Error && error.message === `${id}-credential-corrupt`) {
          return { checkedAt: new Date().toISOString(), outcome: 'failed', code: `${id}-credential-corrupt` }
        }
        throw error
      }
      let identity: { accountId: string; login: string; checkedAt: string }
      try {
        identity = await driver.verifyCredential({ instance, token })
      } catch (error) {
        const mapped = mapConnectorCheckFailure(id, error)
        if (!mapped) throw error
        if (mapped === `${id}-access-denied`) {
          await db.transaction(async client => insertAuditEvent(client, id, connectionId, instance, 'auth_failed', input.actor))
        }
        return { checkedAt: new Date().toISOString(), outcome: 'failed', code: mapped }
      }
      return identity.accountId === expectedAccountId
        ? { checkedAt: identity.checkedAt || new Date().toISOString(), outcome: 'passed' }
        : { checkedAt: identity.checkedAt || new Date().toISOString(), outcome: 'failed', code: `${id}-account-mismatch` }
    },

    async listRepositories(input, callExtension) {
      const id = checkedConnector(input.connectorId)
      const driver = resolveDriver(id, callExtension)
      const listRepos = driver.listRepositories
      if (!listRepos) return fail(503, `connector ${id} cannot list repositories`)
      const connectionId = checkedNonEmptyString(input.connectionId, 'connectionId', 200)
      const credentialId = input.credentialId === undefined ? connectionId : checkedNonEmptyString(input.credentialId, 'credentialId', 200)
      const instance = resolveInstance(id, input.instance, driver.describe())
      if (!Number.isSafeInteger(input.page) || input.page < 1) return fail(400, 'page must be a positive integer')
      const token = decryptStoredToken(id, await loadStoredCredential(connectionId, credentialId, id, instance))
      return listRepos.call(driver, { instance, token, page: input.page })
    },

    async resolveRepository(input, callExtension) {
      const id = checkedConnector(input.connectorId)
      const driver = resolveDriver(id, callExtension)
      const resolveRepo = driver.resolveRepository
      if (!resolveRepo) return fail(503, `connector ${id} cannot resolve repositories`)
      const connectionId = checkedNonEmptyString(input.connectionId, 'connectionId', 200)
      const credentialId = input.credentialId === undefined ? connectionId : checkedNonEmptyString(input.credentialId, 'credentialId', 200)
      const instance = resolveInstance(id, input.instance, driver.describe())
      const token = decryptStoredToken(id, await loadStoredCredential(connectionId, credentialId, id, instance))
      return resolveRepo.call(driver, { instance, token, configured: input.configured })
    },

    async assertRepository(input, callExtension) {
      const id = checkedConnector(input.connectorId)
      const driver = resolveDriver(id, callExtension)
      const connectionId = checkedNonEmptyString(input.connectionId, 'connectionId', 200)
      const credentialId = input.credentialId === undefined ? connectionId : checkedNonEmptyString(input.credentialId, 'credentialId', 200)
      const instance = resolveInstance(id, input.instance, driver.describe())
      const repositoryId = checkedNonEmptyString(input.repositoryId, 'repositoryId', 64)
      if (!Array.isArray(input.repositories) || input.repositories.length === 0) {
        return fail(403, 'connection-project-repository-not-authorized')
      }
      const configured: ConnectorConfiguredRepository[] = input.repositories.map(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) fail(400, 'configured must be an object')
        const row = item as unknown as Record<string, unknown>
        const externalRaw = row.external
        let external: ConnectorConfiguredRepository['external']
        if (externalRaw !== undefined) {
          if (!externalRaw || typeof externalRaw !== 'object' || Array.isArray(externalRaw)) fail(400, 'configured.external must be an object')
          const ext = externalRaw as Record<string, unknown>
          external = {
            provider: checkedConnector(ext.provider),
            instance: checkedNonEmptyString(ext.instance, 'configured.external.instance', 2048),
            repositoryId: checkedNonEmptyString(ext.repositoryId, 'configured.external.repositoryId', 64),
          }
        }
        return {
          repositoryId: checkedNonEmptyString(row.repositoryId, 'configured.repositoryId', 200),
          identity: checkedNonEmptyString(row.identity, 'configured.identity', 512),
          ...(external ? { external } : {}),
        }
      })
      const exactMatches = configured.filter(
        item => item.external?.provider === id && item.external?.instance === instance && item.external?.repositoryId === repositoryId,
      )
      const identityMatches = configured.filter(item => !item.external)
      const candidates = [...exactMatches, ...identityMatches]
      if (candidates.length === 0) {
        return fail(403, 'connection-project-repository-not-authorized')
      }
      if (!driver.resolveRepository) {
        if (exactMatches.length > 0) {
          decryptStoredToken(id, await loadStoredCredential(connectionId, credentialId, id, instance))
          return { ok: true }
        }
        return fail(503, `connector ${id} cannot resolve repositories`)
      }
      for (const candidate of candidates) {
        try {
          const resolved = await service.resolveRepository({
            connectionId,
            credentialId,
            connectorId: id,
            instance,
            configured: candidate,
          }, callExtension)
          if (resolved.repositoryId === repositoryId) return { ok: true }
        } catch (error) {
          const status = (error as { status?: unknown } | null)?.status
          if (status === 404 || status === 422) continue
          throw error
        }
      }
      return fail(403, 'connection-project-repository-not-authorized')
    },

    async listSources(input, callExtension) {
      const id = checkedConnector(input.connectorId)
      const driver = resolveDriver(id, callExtension)
      const listSourcesFn = driver.listSources
      if (!listSourcesFn) return fail(503, `connector ${id} cannot list sources`)
      const connectionId = checkedNonEmptyString(input.connectionId, 'connectionId', 200)
      const credentialId = input.credentialId === undefined ? connectionId : checkedNonEmptyString(input.credentialId, 'credentialId', 200)
      const instance = resolveInstance(id, input.instance, driver.describe())
      if (!Number.isSafeInteger(input.page) || input.page < 1) return fail(400, 'page must be a positive integer')
      const repositoryId = checkedNonEmptyString(input.repositoryId, 'repositoryId', 64)
      const token = decryptStoredToken(id, await loadStoredCredential(connectionId, credentialId, id, instance))
      return listSourcesFn.call(driver, {
        instance,
        token,
        repositoryId,
        page: input.page,
        ...(input.repositoryPath === undefined ? {} : { repositoryPath: input.repositoryPath }),
      })
    },

    async getSource(input, callExtension) {
      const id = checkedConnector(input.connectorId)
      const driver = resolveDriver(id, callExtension)
      const getSourceFn = driver.getSource
      if (!getSourceFn) return fail(503, `connector ${id} cannot read sources`)
      const connectionId = checkedNonEmptyString(input.connectionId, 'connectionId', 200)
      const credentialId = input.credentialId === undefined ? connectionId : checkedNonEmptyString(input.credentialId, 'credentialId', 200)
      const instance = resolveInstance(id, input.instance, driver.describe())
      if (input.sourceRef.provider !== id) return fail(400, 'sourceRef.provider must match the connection provider')
      if (input.sourceRef.instance !== instance) return fail(409, `${id}-instance-mismatch`)
      const token = decryptStoredToken(id, await loadStoredCredential(connectionId, credentialId, id, instance))
      return getSourceFn.call(driver, {
        instance,
        token,
        sourceRef: input.sourceRef,
        ...(input.repositoryPath === undefined ? {} : { repositoryPath: input.repositoryPath }),
      })
    },

    async handleCommand(command, actor, callExtension) {
      const action = String(command.action)
      const connectorId = checkedConnector(command.provider)
      if (action === 'scm.operation-digest') {
        return service.operationDigest(connectorId, String(command.payload ?? ''))
      }
      if (action === 'scm.credential.verify') {
        const verified = await service.verifyCredential({
          connectorId,
          ...(command.instance === undefined ? {} : { instance: String(command.instance) }),
          token: String(command.token ?? ''),
        }, callExtension)
        return { instance: verified.instance, accountId: verified.accountId, login: verified.login }
      }
      if (action === 'scm.credential.store') {
        await service.storeCredential({
          connectionId: String(command.connectionId ?? ''),
          ...(command.credentialId === undefined ? {} : { credentialId: String(command.credentialId) }),
          connectorId,
          instance: String(command.instance ?? ''),
          token: String(command.token ?? ''),
          maintainedBy: String(command.maintainedBy ?? ''),
          ...(command.keyId === undefined ? {} : { keyId: String(command.keyId) }),
          actor,
        }, callExtension)
        return { ok: true }
      }
      if (action === 'scm.credential.adopt') {
        const adopted = await service.adoptCredential({
          connectionId: String(command.connectionId ?? ''),
          ...(command.credentialId === undefined ? {} : { credentialId: String(command.credentialId) }),
          connectorId,
          instance: String(command.instance ?? ''),
          ciphertext: String(command.ciphertext ?? ''),
          maintainedBy: String(command.maintainedBy ?? ''),
          ...(command.keyId === undefined ? {} : { keyId: String(command.keyId) }),
          actor,
        })
        return { adopted: adopted.adopted }
      }
      if (action === 'scm.credential.delete') {
        return service.deleteCredential({
          connectionId: String(command.connectionId ?? ''),
          ...(command.credentialId === undefined ? {} : { credentialId: String(command.credentialId) }),
          connectorId,
          maintainedBy: String(command.maintainedBy ?? ''),
          actor,
        })
      }
      if (action === 'scm.credential.check') {
        return service.checkCredential({
          connectionId: String(command.connectionId ?? ''),
          ...(command.credentialId === undefined ? {} : { credentialId: String(command.credentialId) }),
          connectorId,
          instance: String(command.instance ?? ''),
          expectedAccountId: String(command.expectedAccountId ?? ''),
          actor,
        }, callExtension)
      }
      if (action === 'scm.repositories.list') {
        return service.listRepositories({
          connectionId: String(command.connectionId ?? ''),
          ...(command.credentialId === undefined ? {} : { credentialId: String(command.credentialId) }),
          connectorId,
          instance: String(command.instance ?? ''),
          page: Number(command.page),
        }, callExtension)
      }
      if (action === 'scm.repository.resolve') {
        return service.resolveRepository({
          connectionId: String(command.connectionId ?? ''),
          ...(command.credentialId === undefined ? {} : { credentialId: String(command.credentialId) }),
          connectorId,
          instance: String(command.instance ?? ''),
          configured: command.configured as ConnectorConfiguredRepository,
        }, callExtension)
      }
      if (action === 'scm.repository.assert') {
        return service.assertRepository({
          connectionId: String(command.connectionId ?? ''),
          ...(command.credentialId === undefined ? {} : { credentialId: String(command.credentialId) }),
          connectorId,
          instance: String(command.instance ?? ''),
          repositoryId: String(command.repositoryId ?? ''),
          repositories: Array.isArray(command.repositories) ? command.repositories as ConnectorConfiguredRepository[] : [],
        }, callExtension)
      }
      if (action === 'scm.sources.list' || action === 'scm.sources.sync-list') {
        return service.listSources({
          connectionId: String(command.connectionId ?? ''),
          ...(command.credentialId === undefined ? {} : { credentialId: String(command.credentialId) }),
          connectorId,
          instance: String(command.instance ?? ''),
          repositoryId: String(command.repositoryId ?? ''),
          page: Number(command.page),
          ...(command.repositoryPath === undefined ? {} : { repositoryPath: String(command.repositoryPath) }),
        }, callExtension)
      }
      if (action === 'scm.source.get') {
        return service.getSource({
          connectionId: String(command.connectionId ?? ''),
          ...(command.credentialId === undefined ? {} : { credentialId: String(command.credentialId) }),
          connectorId,
          instance: String(command.instance ?? ''),
          sourceRef: command.sourceRef as ConnectorSourceRef,
          ...(command.repositoryPath === undefined ? {} : { repositoryPath: String(command.repositoryPath) }),
        }, callExtension)
      }
      return fail(400, 'unsupported scm command')
    },
  }

  return service
}

export const connectionVault = createConnectionVaultService

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isValidIsoCalendarDate } from '../../../../framework/shared/plugin-contracts/external-records.js'

export const CONNECTION_CONNECTOR_EXTENSION_POINT = 'connection.connector' as const
export const CONNECTION_CONNECTOR_SPI_VERSION = 1 as const
export const enterpriseConnectionContractVersion = 2 as const

export type ConnectorId = string
export type EnterpriseProvider = ConnectorId
export type ProviderCheckCode = string

const CONNECTOR_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/
const CHECK_CODE_PATTERN = /^[a-z][a-z0-9-]{0,127}$/
const KEY_ID_PATTERN = /^[a-z0-9][a-z0-9:._-]{0,127}$/

export function isValidConnectorId(value: unknown): value is ConnectorId {
  return typeof value === 'string' && CONNECTOR_ID_PATTERN.test(value)
}

export function isValidConnectorCheckCode(value: unknown): value is string {
  return typeof value === 'string' && CHECK_CODE_PATTERN.test(value)
}

export function isValidVaultKeyId(value: unknown): value is string {
  return typeof value === 'string' && KEY_ID_PATTERN.test(value)
}

export interface ConnectorCapabilities {
  readonly id: ConnectorId
  readonly name: string
  readonly userConfigurableInstance?: boolean
  readonly allowedHosts?: readonly string[]
  readonly defaultInstance?: string
  readonly listRepositories?: boolean
  readonly resolveRepository?: boolean
  readonly listSources?: boolean
  readonly syncSources?: boolean
  readonly getSource?: boolean
  readonly addIssueComment?: boolean
  readonly getCommit?: boolean
  readonly getChecksRollup?: boolean
  readonly verifyWebhook?: boolean
  readonly normalizeWebhookEvent?: boolean
}

export interface ConnectorSystemDescriptor {
  readonly provider: ConnectorId
  readonly componentId: string
  readonly name: string
  readonly instance: string
  readonly userConfigurableInstance?: boolean
  readonly allowedHosts?: readonly string[]
  readonly capabilities?: ConnectorCapabilities
}

export interface VaultCredentialRecord {
  readonly credentialId: string
  readonly connectionId: string
  readonly connectorId: ConnectorId
  readonly instance: string
  readonly keyId: string
  readonly maintainedBy: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ConnectorCheckResult {
  readonly checkedAt: string
  readonly outcome: 'passed' | 'failed'
  readonly code?: string
}

export interface ConnectorSourceRef {
  readonly provider: ConnectorId
  readonly instance: string
  readonly repositoryId: string
  readonly kind: 'issue' | 'pull-request'
  readonly number: number
}

export interface ConnectorSourceMilestone {
  readonly title: string
  readonly dueOn?: string
}

export interface ConnectorSourceEvidence {
  readonly title: string
  readonly text: string
  readonly url: string
  readonly state: 'open' | 'closed'
  readonly capture: 'issue-body'
  readonly labels?: readonly string[]
  readonly milestone?: ConnectorSourceMilestone
  readonly assignees?: readonly string[]
  readonly author?: string
  readonly createdAt?: string
}

export interface ConnectorCurrentSource {
  readonly sourceRef: ConnectorSourceRef
  readonly externalVersion: string
  readonly checkedAt: string
  readonly evidence: ConnectorSourceEvidence
}

export type ConnectorSourceSummary = Omit<ConnectorCurrentSource, 'evidence'> & {
  readonly evidence: Omit<ConnectorSourceEvidence, 'text'>
}

export interface ConnectorAccessibleRepository {
  readonly repositoryId: string
  readonly instance: string
  readonly fullName: string
  readonly url: string
  readonly private: boolean
}

export interface ConnectorConfiguredRepository {
  readonly repositoryId: string
  readonly identity: string
  readonly external?: { readonly provider: ConnectorId; readonly instance: string; readonly repositoryId: string }
}

export interface ConnectorPage<T> {
  readonly items: readonly T[]
  readonly nextPage?: number
}

export interface ConnectorDriver {
  readonly id: ConnectorId
  describe(): ConnectorCapabilities
  verifyCredential(input: { instance?: string; token: string }): Promise<{ instance: string; accountId: string; login: string; checkedAt: string }>
  listRepositories?(input: { instance: string; token: string; page: number }): Promise<ConnectorPage<ConnectorAccessibleRepository>>
  resolveRepository?(input: { instance: string; token: string; configured: ConnectorConfiguredRepository }): Promise<ConnectorAccessibleRepository>
  listSources?(input: { instance: string; token: string; repositoryId: string; page: number; repositoryPath?: string }): Promise<ConnectorPage<ConnectorSourceSummary>>
  getSource?(input: { instance: string; token: string; sourceRef: ConnectorSourceRef; repositoryPath?: string }): Promise<ConnectorCurrentSource>
}

export type ConnectorSpiCommand =
  | { action: 'connector.describe' }
  | { action: 'connector.verify'; instance?: string; token: string }
  | { action: 'connector.repositories.list'; instance: string; token: string; page: number }
  | { action: 'connector.repository.resolve'; instance: string; token: string; configured: ConnectorConfiguredRepository }
  | { action: 'connector.sources.list'; instance: string; token: string; repositoryId: string; page: number; repositoryPath?: string }
  | { action: 'connector.source.get'; instance: string; token: string; sourceRef: ConnectorSourceRef; repositoryPath?: string }

export class ConnectorRegistry {
  private readonly drivers = new Map<ConnectorId, ConnectorDriver>()

  register(driver: ConnectorDriver): void {
    if (!isValidConnectorId(driver.id)) throw new Error(`invalid connector id: ${String(driver.id)}`)
    if (this.drivers.has(driver.id)) throw new Error(`duplicate connector id: ${driver.id}`)
    this.drivers.set(driver.id, driver)
  }

  get(id: ConnectorId): ConnectorDriver | undefined {
    return this.drivers.get(id)
  }

  require(id: ConnectorId): ConnectorDriver {
    const driver = this.drivers.get(id)
    if (!driver) throw Object.assign(new Error(`unknown connector: ${id}`), { status: 404, code: 'connector-unavailable' })
    return driver
  }

  list(): ConnectorCapabilities[] {
    return [...this.drivers.values()]
      .map(driver => driver.describe())
      .sort((a, b) => a.id.localeCompare(b.id))
  }
}

export interface EnterpriseSystem {
  provider: ConnectorId
  componentId: string
  name: string
  instance: string
  userConfigurableInstance?: boolean
  allowedHosts?: string[]
}

export interface ConnectionProject {
  projectId: string
  name: string
  canManage: boolean
}

export interface ConnectionCheck {
  checkedAt: string
  outcome: 'passed' | 'failed'
  code?: ProviderCheckCode
}

export interface EnterpriseConnection {
  connectionId: string
  teamId: string
  name: string
  projectIds: string[]
  maintainedBy: string
  updatedAt: string
  canManage: boolean
  provider: ConnectorId
  instance: string
  accountId: string
  login: string
  revision: number
  lastCheck?: ConnectionCheck
}

export interface ConnectionList {
  contractVersion: 2
  teamId: string
  systems: EnterpriseSystem[]
  connections: EnterpriseConnection[]
  projects: ConnectionProject[]
  canManage: boolean
  hasMore?: boolean
  nextOffset?: number
}

export interface SourceRef {
  provider: ConnectorId
  instance: string
  repositoryId: string
  kind: 'issue' | 'pull-request'
  number: number
}

export interface ConnectionTestResult {
  contractVersion: 2
  provider: ConnectorId
  instance: string
  accountId: string
  login: string
  checkedAt: string
}

export type ConnectionOperationReceipt = { contractVersion: 2; teamId: string; operationId: string } & (
  | { state: 'pending' }
  | { state: 'committed'; connection: EnterpriseConnection }
  | { state: 'committed'; connectionId: string; disconnected: true }
  | { state: 'rejected'; code: string }
)

export interface AccessibleRepository {
  repositoryId: string
  instance: string
  fullName: string
  url: string
  private: boolean
}

export interface SourceMilestone {
  title: string
  dueOn?: string
}

export interface SourceEvidence {
  title: string
  text: string
  url: string
  state: 'open' | 'closed'
  capture: 'issue-body'
  labels?: string[]
  milestone?: SourceMilestone
  assignees?: string[]
  author?: string
  createdAt?: string
}

export interface CurrentSource {
  sourceRef: SourceRef
  externalVersion: string
  checkedAt: string
  evidence: SourceEvidence
}

export type SourceSummary = Omit<CurrentSource, 'evidence'> & { evidence: Omit<SourceEvidence, 'text'> }

export interface SourceObservation extends CurrentSource {
  observationId: string
  digest: string
  observedAt: string
  sharing: { projectId: string; scope: 'project-members'; authorizedBy: string }
}

export interface SourceSelection {
  connectionId: string
  sourceRef: SourceRef
}

export interface Page<T> {
  items: T[]
  nextPage?: number
}

export type EnterpriseCommand = { contractVersion: 2; teamId: string } & (
  | { action: 'connection.list'; provider?: ConnectorId; projectId?: string; query?: string; offset?: number; limit?: number }
  | { action: 'connection.connect-once'; provider: ConnectorId; name: string; projectIds: string[]; token: string; operationId: string; expectedRevision: number; connectionId?: string; expectedInstance?: string }
  | { action: 'connection.disconnect-once'; connectionId: string; operationId: string; expectedRevision: number }
  | { action: 'connection.check'; connectionId: string; expectedRevision: number }
  | { action: 'connection.operation.get'; operationId: string }
  | { action: 'connection.test'; provider: ConnectorId; instance?: string; token: string }
  | { action: 'repository.list'; projectId: string; connectionId: string; page: number }
  | { action: 'repository.resolve'; projectRepositoryId?: string; projectId: string; connectionId: string }
  | { action: 'source.list'; projectId: string; connectionId: string; repositoryId: string; page: number }
  | { action: 'source.sync-list'; projectRepositoryId?: string; projectId: string; connectionId: string; connectionRevision: number; repositoryId: string; page: number }
  | { action: 'source.current'; projectId: string; connectionId: string; sourceRef: SourceRef }
  | { action: 'source.observe'; projectId: string; connectionId: string; sourceRef: SourceRef; operationId: string; shareScope: 'project-members' }
  | { action: 'source.sync-observe'; projectRepositoryId?: string; projectId: string; connectionId: string; connectionRevision: number; sourceRef: SourceRef; operationId: string; shareScope: 'project-members' }
  | { action: 'source.observation.get'; projectId: string; observationId: string }
)

const fail = (message: string): never => { throw Object.assign(new Error(`invalid-input: ${message}`), { status: 400 }) }

export const asRecord = (value: unknown): Record<string, unknown> =>
  !value || typeof value !== 'object' || Array.isArray(value) ? fail('object required') : value as Record<string, unknown>

const checkedString = (value: unknown, name: string, limit = 256): string =>
  typeof value !== 'string' || !value || value.length > limit || [...value].some(char => char.charCodeAt(0) < 32) ? fail(name) : value

const exact = (value: Record<string, unknown>, keys: string[]) => {
  if (Object.keys(value).some(key => !keys.includes(key))) fail('unknown fields')
}

export function checkedConnection(value: unknown): EnterpriseConnection {
  const row = asRecord(value)
  for (const field of ['connectionId', 'teamId', 'name', 'maintainedBy', 'updatedAt', 'instance', 'accountId', 'login']) {
    checkedString(row[field], field, field === 'instance' ? 2048 : 256)
  }
  if (!isValidConnectorId(row.provider) || typeof row.canManage !== 'boolean' || !Number.isSafeInteger(row.revision) || Number(row.revision) < 1 || !Array.isArray(row.projectIds) || !row.projectIds.length || row.projectIds.some(id => typeof id !== 'string' || !id)) {
    fail('connection response')
  }
  if (row.lastCheck !== undefined) {
    const check = asRecord(row.lastCheck)
    if (typeof check.checkedAt !== 'string' || !Number.isFinite(Date.parse(check.checkedAt)) || !['passed', 'failed'].includes(String(check.outcome)) || (check.code !== undefined && !isValidConnectorCheckCode(check.code))) {
      fail('connection check response')
    }
  }
  return row as unknown as EnterpriseConnection
}

export function checkedConnections(value: unknown, teamId?: string): ConnectionList {
  const row = asRecord(value)
  if (row.contractVersion !== 2 || typeof row.teamId !== 'string' || !row.teamId || (teamId !== undefined && row.teamId !== teamId) || typeof row.canManage !== 'boolean' || !Array.isArray(row.systems) || !Array.isArray(row.projects) || !Array.isArray(row.connections) || (row.hasMore !== undefined && typeof row.hasMore !== 'boolean') || (row.hasMore === true && (!Number.isSafeInteger(row.nextOffset) || Number(row.nextOffset) < 1))) {
    fail('connection list response')
  }
  for (const raw of row.systems as unknown[]) {
    const system = asRecord(raw)
    if (!isValidConnectorId(system.provider)) fail('system provider')
    for (const key of ['componentId', 'name']) checkedString(system[key], key, 2048)
    if (system.userConfigurableInstance === true) {
      if (typeof system.instance !== 'string' || system.instance.length > 2048 || [...system.instance].some(char => char.charCodeAt(0) < 32)) fail('instance')
    } else checkedString(system.instance, 'instance', 2048)
    if (system.userConfigurableInstance !== undefined && typeof system.userConfigurableInstance !== 'boolean') fail('system instance')
    if (system.allowedHosts !== undefined && (!Array.isArray(system.allowedHosts) || system.allowedHosts.some(host => typeof host !== 'string' || !host))) fail('system allowed hosts')
  }
  for (const raw of row.projects as unknown[]) {
    const project = asRecord(raw)
    checkedString(project.projectId, 'projectId')
    checkedString(project.name, 'project name')
    if (typeof project.canManage !== 'boolean') fail('project permission')
  }
  for (const raw of row.connections as unknown[]) if (checkedConnection(raw).teamId !== row.teamId) fail('connection team')
  return row as unknown as ConnectionList
}

export function checkedConnectionTest(value: unknown): ConnectionTestResult {
  const row = asRecord(value)
  if (row.contractVersion !== 2 || !isValidConnectorId(row.provider)) fail('connection test response')
  for (const key of ['instance', 'accountId', 'login', 'checkedAt']) checkedString(row[key], key, key === 'instance' ? 2048 : 256)
  if (!Number.isFinite(Date.parse(String(row.checkedAt)))) fail('checkedAt')
  return row as unknown as ConnectionTestResult
}

export function checkedSourceRef(value: unknown): SourceRef {
  const ref = asRecord(value)
  exact(ref, ['provider', 'instance', 'repositoryId', 'kind', 'number'])
  if (!isValidConnectorId(ref.provider) || !['issue', 'pull-request'].includes(String(ref.kind)) || !Number.isSafeInteger(ref.number) || Number(ref.number) < 1 || typeof ref.repositoryId !== 'string' || !/^[1-9][0-9]*$/.test(String(ref.repositoryId))) {
    fail('source identity')
  }
  checkedString(ref.instance, 'instance', 2048)
  return ref as unknown as SourceRef
}

export function checkedCommand(
  value: unknown,
  systems?: readonly Pick<ConnectorSystemDescriptor, 'provider' | 'userConfigurableInstance'>[],
): EnterpriseCommand {
  const c = asRecord(value)
  if (c.contractVersion !== 2) fail('contractVersion')
  const fields: Record<string, string[]> = {
    'connection.list': [],
    'connection.connect-once': ['provider', 'name', 'projectIds', 'token', 'operationId', 'expectedRevision'],
    'connection.disconnect-once': ['connectionId', 'operationId', 'expectedRevision'],
    'connection.check': ['connectionId', 'expectedRevision'],
    'connection.test': ['provider', 'token'],
    'connection.operation.get': ['operationId'],
    'repository.list': ['projectId', 'connectionId', 'page'],
    'repository.resolve': ['projectId', 'connectionId'],
    'source.list': ['projectId', 'connectionId', 'repositoryId', 'page'],
    'source.sync-list': ['projectId', 'connectionId', 'connectionRevision', 'repositoryId', 'page'],
    'source.current': ['projectId', 'connectionId', 'sourceRef'],
    'source.observe': ['projectId', 'connectionId', 'sourceRef', 'operationId', 'shareScope'],
    'source.sync-observe': ['projectId', 'connectionId', 'connectionRevision', 'sourceRef', 'operationId', 'shareScope'],
    'source.observation.get': ['projectId', 'observationId'],
  }
  if (c.action === 'connection.connect-once' && Object.hasOwn(c, 'connectionId')) {
    fields[c.action].push('connectionId')
    if (!Number.isSafeInteger(c.expectedRevision) || Number(c.expectedRevision) < 1) fail('expectedRevision')
  }
  if (c.action === 'connection.connect-once' && !Object.hasOwn(c, 'connectionId') && c.expectedRevision !== 0) fail('expectedRevision')
  if (c.action === 'connection.connect-once' && Object.hasOwn(c, 'expectedInstance')) fields[c.action].push('expectedInstance')
  if (c.action === 'connection.test' && Object.hasOwn(c, 'instance')) fields['connection.test'].push('instance')
  if (typeof c.action !== 'string' || !Object.hasOwn(fields, c.action)) fail('action')
  if (['repository.resolve', 'source.sync-list', 'source.sync-observe'].includes(String(c.action)) && Object.hasOwn(c, 'projectRepositoryId')) {
    fields[c.action as string].push('projectRepositoryId')
  }
  if (c.action === 'connection.list') {
    exact(c, ['contractVersion', 'teamId', 'action', ...['provider', 'projectId', 'query', 'offset', 'limit'].filter(key => Object.hasOwn(c, key))])
    if ((c.query !== undefined && (typeof c.query !== 'string' || !c.query.trim() || c.query !== c.query.trim() || c.query.length > 240 || c.query.includes('\0')))
      || (c.offset !== undefined && (!Number.isSafeInteger(c.offset) || Number(c.offset) < 0))
      || (c.limit !== undefined && (!Number.isSafeInteger(c.limit) || Number(c.limit) < 1 || Number(c.limit) > 50))) {
      fail('connection query')
    }
  } else exact(c, ['contractVersion', 'teamId', 'action', ...fields[c.action as string]])
  checkedString(c.teamId, 'teamId', 128)
  if (c.action === 'connection.list' && c.provider !== undefined && !isValidConnectorId(c.provider)) fail('provider')
  if (c.action === 'connection.list' && c.projectId !== undefined) checkedString(c.projectId, 'projectId')
  for (const key of fields[c.action as string]) {
    if (key === 'provider') {
      if (!isValidConnectorId(c.provider)) fail('provider')
    } else if (key === 'name') {
      const name = checkedString(c.name, 'name', 120)
      if (name.trim() !== name) fail('name')
    } else if (key === 'projectIds') {
      if (!Array.isArray(c.projectIds) || !c.projectIds.length || c.projectIds.length > 50 || new Set(c.projectIds).size !== c.projectIds.length) fail('projectIds')
      for (const id of c.projectIds as unknown[]) checkedString(id, 'projectId')
    } else if (key === 'sourceRef') checkedSourceRef(c[key])
    else if (key === 'page') {
      const maximum = c.action === 'source.sync-list' ? 2147483647 : 10000
      if (!Number.isSafeInteger(c[key]) || Number(c[key]) < 1 || Number(c[key]) > maximum) fail('page')
    } else if (key === 'connectionRevision') {
      if (!Number.isSafeInteger(c[key]) || Number(c[key]) < 1) fail(key)
    } else if (key === 'expectedRevision') {
      if (!Number.isSafeInteger(c[key]) || Number(c[key]) < (c.action === 'connection.connect-once' ? 0 : 1)) fail(key)
    } else {
      checkedString(c[key], key, key === 'token' ? 4096 : key === 'expectedInstance' || key === 'instance' ? 2048 : 256)
    }
  }
  if (systems && (c.action === 'connection.test' || c.action === 'connection.connect-once')) {
    const descriptor = systems.find(item => item.provider === c.provider)
    if (descriptor?.userConfigurableInstance === true) {
      if (c.action === 'connection.test' && c.instance === undefined) fail('instance')
      if (c.action === 'connection.connect-once' && !Object.hasOwn(c, 'connectionId') && c.expectedInstance === undefined) fail('expectedInstance')
    }
  }
  if ((c.action === 'source.observe' || c.action === 'source.sync-observe') && c.shareScope !== 'project-members') fail('shareScope')
  if (c.action === 'source.sync-observe' && checkedSourceRef(c.sourceRef).kind !== 'issue') fail('source identity')
  if ('repositoryId' in c && !/^[1-9][0-9]*$/.test(String(c.repositoryId))) fail('repositoryId')
  return c as unknown as EnterpriseCommand
}

export function observationDigestPayload(value: Pick<SourceObservation, 'sourceRef' | 'externalVersion' | 'evidence'>): string {
  const canonical = (input: unknown): string => Array.isArray(input)
    ? `[${input.map(canonical).join(',')}]`
    : input && typeof input === 'object'
      ? `{${Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
      : JSON.stringify(input)
  return canonical({ sourceRef: value.sourceRef, externalVersion: value.externalVersion, evidence: value.evidence })
}

const EVIDENCE_FIELDS = ['title', 'text', 'url', 'state', 'capture', 'labels', 'milestone', 'assignees', 'author', 'createdAt']

function checkedEvidenceExtras(evidence: Record<string, unknown>) {
  if (evidence.labels !== undefined) {
    if (!Array.isArray(evidence.labels) || evidence.labels.length > 50 || evidence.labels.some(item => typeof item !== 'string' || !item.trim() || item.length > 64)) fail('source labels')
  }
  if (evidence.milestone !== undefined) {
    const ms = asRecord(evidence.milestone)
    exact(ms, ['title', 'dueOn'])
    checkedString(ms.title, 'milestone.title', 256)
    if (ms.dueOn !== undefined && (typeof ms.dueOn !== 'string' || !isValidIsoCalendarDate(ms.dueOn))) fail('milestone.dueOn')
  }
  if (evidence.assignees !== undefined) {
    if (!Array.isArray(evidence.assignees) || evidence.assignees.length > 50 || evidence.assignees.some(item => typeof item !== 'string' || !item.trim() || item.length > 128)) fail('source assignees')
  }
  if (evidence.author !== undefined) checkedString(evidence.author, 'author', 128)
  if (evidence.createdAt !== undefined && (typeof evidence.createdAt !== 'string' || !Number.isFinite(Date.parse(evidence.createdAt)))) fail('createdAt')
}

export function checkedCurrentSource(value: unknown): CurrentSource {
  const row = asRecord(value)
  const evidence = asRecord(row.evidence)
  checkedSourceRef(row.sourceRef)
  checkedString(row.externalVersion, 'externalVersion')
  checkedString(row.checkedAt, 'checkedAt')
  if (!Number.isFinite(Date.parse(String(row.checkedAt)))) fail('checkedAt')
  exact(evidence, EVIDENCE_FIELDS)
  if (evidence.capture !== 'issue-body' || !['open', 'closed'].includes(String(evidence.state)) || typeof evidence.title !== 'string' || evidence.title.length > 4096 || typeof evidence.text !== 'string' || new TextEncoder().encode(evidence.text).length > 1048576) {
    fail('source content')
  }
  checkedEvidenceExtras(evidence)
  const url = new URL(checkedString(evidence.url, 'url', 4096))
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) fail('url')
  return row as unknown as CurrentSource
}

export function checkedObservation(value: unknown): SourceObservation {
  checkedCurrentSource(value)
  const row = asRecord(value)
  const evidence = asRecord(row.evidence)
  const sharing = asRecord(row.sharing)
  exact(row, ['sourceRef', 'externalVersion', 'checkedAt', 'evidence', 'observationId', 'digest', 'observedAt', 'sharing'])
  exact(evidence, EVIDENCE_FIELDS)
  exact(sharing, ['projectId', 'scope', 'authorizedBy'])
  checkedSourceRef(row.sourceRef)
  for (const key of ['observationId', 'externalVersion', 'checkedAt', 'observedAt']) checkedString(row[key], key)
  for (const key of ['checkedAt', 'observedAt']) if (!Number.isFinite(Date.parse(String(row[key])))) fail(key)
  if (typeof row.digest !== 'string' || !/^[a-f0-9]{64}$/.test(row.digest) || evidence.capture !== 'issue-body' || !['open', 'closed'].includes(String(evidence.state)) || typeof evidence.title !== 'string' || evidence.title.length > 4096 || typeof evidence.text !== 'string' || new TextEncoder().encode(evidence.text).length > 1048576) {
    fail('observation content')
  }
  checkedEvidenceExtras(evidence)
  const url = new URL(checkedString(evidence.url, 'url', 4096))
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) fail('url')
  checkedString(sharing.projectId, 'projectId')
  checkedString(sharing.authorizedBy, 'authorizedBy')
  if (sharing.scope !== 'project-members') fail('shareScope')
  return row as unknown as SourceObservation
}

export const sourceIdentityKey = (source: SourceRef): string =>
  JSON.stringify([source.provider, source.instance, source.repositoryId, source.kind, source.number])

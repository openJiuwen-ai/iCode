// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { checkedCliValues, type CliParameter } from '@icode-teams/plugin-sdk/host'
import type { PluginCliContribution, PluginCliOutput, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import { checkedCommand, checkedConnectionTest, type AccessibleRepository, type ConnectorSystemDescriptor, type EnterpriseCommand, type Page, type SourceSummary } from '../contract.js'
import { checkedBusinessInvocationContext, isConfigurationInvocation, type ConfigurationInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'

const connection = { type: 'object', properties: { connectionId: { type: 'string' }, teamId: { type: 'string' }, name: { type: 'string' }, projectIds: { type: 'array', items: { type: 'string' } }, maintainedBy: { type: 'string' }, updatedAt: { type: 'string' }, canManage: { type: 'boolean' }, provider: { enum: ['github', 'codehub', 'gitcode'] }, instance: { type: 'string' }, accountId: { type: 'string' }, login: { type: 'string' }, revision: { type: 'integer' }, lastCheck: { type: 'object', required: ['checkedAt', 'outcome'], properties: { checkedAt: { type: 'string' }, outcome: { enum: ['passed', 'failed'] }, code: { type: 'string' } }, additionalProperties: false } }, required: ['connectionId', 'teamId', 'name', 'projectIds', 'maintainedBy', 'updatedAt', 'canManage', 'provider', 'instance', 'accountId', 'login', 'revision'], additionalProperties: false }
const errors = { 'invalid-input': 'The request has invalid parameters or an invalid token file.', 'permission-denied': 'The signed-in account is not authorized.', 'not-found': 'The connection, repository, source, or committed operation was not found for this team and actor.', 'revision-conflict': 'The connection revision, name, account, instance, or operation identity conflicts.', unsupported: 'The connection provider is not configured.', 'result-unknown': 'The outcome is unknown; read actions carry the stable failure reason in the message, writes must query the original operation ID before replaying the identical request.' }
const output = { type: 'object', required: ['status'], properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: { type: 'object', description: 'Read actions return deployed systems, team configurations, repositories, sources, observations, or exact operation receipts. Writes return committed connection receipts or immutable source observations.' }, error: { type: 'object', required: ['code', 'message'], properties: { code: { enum: Object.keys(errors) }, message: { type: 'string' } }, additionalProperties: false } } }
const op: CliParameter = { name: 'operation-id', type: 'string', required: true, description: 'Stable operation identity; use the same ID and input after an unknown result' }
const revision: CliParameter = { name: 'expected-revision', type: 'integer', required: true, description: 'Current connection revision; 0 when creating a connection' }
const contextOption: CliParameter = { name: 'context', type: 'string', description: 'Original native configuration invocation; fixes the signed-in account and declared connection scope.' }
const team: CliParameter = { name: 'team', type: 'string', required: true, description: 'Exact team from the original business scope' }
const projectRequired: CliParameter = { name: 'project', type: 'string', required: true, description: 'Project ID within the team authorized to use the connection' }
const connectionRequired: CliParameter = { name: 'connection', type: 'string', required: true, description: 'Exact connection ID from connections list' }
const sourceRefOption: CliParameter = { name: 'source', type: 'string', required: true, description: 'JSON SourceRef { provider: "github"|"codehub"|"gitcode", instance, repositoryId, kind: "issue"|"pull-request", number }' }
const providerOption: CliParameter = { name: 'provider', type: 'string', enum: ['github', 'codehub', 'gitcode'], required: true, description: 'Deployed provider: github, codehub, or gitcode' }
const tokenFileOption: CliParameter = { name: 'token-file', type: 'string', required: true, resolvePath: 'cwd', description: 'Path to a regular file containing the personal token (resolved against cwd); token bytes are never CLI arguments' }

interface EnterpriseCliSpec {
  id: string
  action: string
  path: string[]
  write: boolean
  requiresRevision?: boolean
  options: CliParameter[]
  summary: string
  example: Record<string, unknown>
  output: PluginCliOutput
}

const specs: EnterpriseCliSpec[] = [
  {
    id: 'connection-list', action: 'connection-list', path: ['connections', 'list'], write: false,
    options: [
      { name: 'provider', type: 'string', enum: ['github', 'codehub', 'gitcode'], required: false, description: 'Deployed provider: github, codehub, or gitcode' },
      { name: 'project', type: 'string', required: false, description: 'Filter to configurations authorized for this project' },
      { name: 'query', type: 'string', required: false, description: 'Login, provider or instance substring, at most 240 characters' },
      { name: 'offset', type: 'integer', required: false, description: 'Page offset with identical filters' },
      { name: 'limit', type: 'integer', required: false, description: 'Bounded page size 1–50' },
    ],
    summary: 'List deployed systems and team authorization configurations by name, login or instance; never returns credentials',
    example: { query: 'github', limit: 10 },
    output: { kind: 'table', path: 'connections', columns: ['connectionId', 'name', 'provider', 'login', 'projectIds', 'revision', 'canManage', 'lastCheck.outcome'], metadata: ['teamId', 'systems', 'projects', 'canManage', 'hasMore', 'nextOffset'] },
  },
  {
    id: 'connection-operation', action: 'connection-operation', path: ['connections', 'operation'], write: false,
    options: [op],
    summary: 'Read the original pending, committed or rejected connection operation receipt',
    example: { 'operation-id': 'connection-op-1' },
    output: { kind: 'record' },
  },
  {
    id: 'connection-test', action: 'connection-test', path: ['connections', 'test'], write: false,
    options: [
      { ...providerOption, description: 'Deployed provider to verify: github, codehub, or gitcode' },
      { name: 'instance', type: 'string', required: false, description: 'CodeHub instance address, for example https://codehub-dev.corp.example (required for provider codehub; normalized to /api/v4 server-side)' },
      tokenFileOption,
    ],
    summary: 'Verify an instance address and token read-only against the deployed provider; never stores credentials, writes a connection, or creates an operation receipt',
    example: { provider: 'codehub', instance: 'https://codehub-dev.corp.example', 'token-file': '/absolute/private/token.txt' },
    output: { kind: 'record', columns: ['provider', 'instance', 'accountId', 'login', 'checkedAt'] },
  },
  {
    id: 'connection-check', action: 'connection-check', path: ['connections', 'check'], write: false,
    options: [{ name: 'connection', type: 'string', required: true, description: 'Exact owned connection returned by a scoped list' }, revision],
    summary: 'Revalidate the connection identity without enumerating repositories; records a lastCheck observation, never changes credentials',
    example: { connection: 'connection-id', 'expected-revision': 1 },
    output: { kind: 'record' },
  },
  {
    id: 'connection-connect', action: 'connection-connect', path: ['connections', 'connect'], write: true, requiresRevision: true,
    options: [
      providerOption,
      { name: 'name', type: 'string', required: true, description: 'Team configuration name, at most 120 characters' },
      { name: 'projects', type: 'string', required: false, description: 'JSON array of 1–50 exact project IDs within the team (mutually exclusive with --project)' },
      { name: 'project', type: 'string', required: false, repeatable: true, description: 'Project ID within the team to authorize (repeatable; mutually exclusive with --projects)' },
      { name: 'connection', type: 'string', required: false, description: 'Exact existing configuration when updating credentials' },
      { name: 'expected-instance', type: 'string', required: false, description: 'Expected instance URL; required when creating a codehub configuration (normalized to /api/v4 server-side), and must equal the existing configuration instance when updating' },
      tokenFileOption,
      op, revision,
    ],
    summary: 'Add or update a team authorization configuration under a deployed system with a stable operation and expected revision',
    example: { provider: 'github', name: 'Development', projects: '["project-id"]', 'token-file': '/absolute/private/token.txt', 'operation-id': 'connection-op-1', 'expected-revision': 0 },
    output: { kind: 'record' },
  },
  {
    id: 'connection-disconnect', action: 'connection-disconnect', path: ['connections', 'disconnect'], write: true, requiresRevision: true,
    options: [connectionRequired, op, revision],
    summary: 'Remove an authorized team configuration with a stable operation and current revision',
    example: { connection: 'connection-id', 'operation-id': 'disconnect-op-1', 'expected-revision': 1 },
    output: { kind: 'record' },
  },
  {
    id: 'repository-list', action: 'repository-list', path: ['connections', 'repositories', 'list'], write: false,
    options: [
      projectRequired,
      connectionRequired,
      { name: 'page', type: 'integer', required: false, description: '1-based provider page number (1–10000, default 1)' },
      { name: 'query', type: 'string', required: false, description: 'Optional case-insensitive substring filter applied to returned page items' },
      { name: 'limit', type: 'integer', required: false, description: 'Optional maximum number of items to return from the page (1–50)' },
    ],
    summary: 'List repositories accessible to an authorized team connection for a managed project',
    example: { project: 'project-id', connection: 'connection-id', page: 1 },
    output: { kind: 'table', path: 'items', columns: ['repositoryId', 'fullName', 'private', 'url'], metadata: ['nextPage'] },
  },
  {
    id: 'repository-resolve', action: 'repository-resolve', path: ['connections', 'repositories', 'resolve'], write: false,
    options: [
      projectRequired,
      connectionRequired,
      { name: 'repository', type: 'string', required: false, description: 'Configured project repository ID (omit when project has a single repository)' },
    ],
    summary: 'Resolve a configured project repository against the authorized team connection',
    example: { project: 'project-id', connection: 'connection-id', repository: 'project-repo' },
    output: { kind: 'record', columns: ['repositoryId', 'fullName', 'instance', 'private', 'url'] },
  },
  {
    id: 'source-list', action: 'source-list', path: ['connections', 'sources', 'list'], write: false,
    options: [
      projectRequired,
      connectionRequired,
      { name: 'repository', type: 'string', required: true, description: 'Numeric external repository ID authorized for the project' },
      { name: 'page', type: 'integer', required: false, description: '1-based provider page number (1–10000, default 1)' },
      { name: 'query', type: 'string', required: false, description: 'Optional case-insensitive substring filter applied to returned page titles and numbers' },
      { name: 'limit', type: 'integer', required: false, description: 'Optional maximum number of items to return from the page (1–50)' },
    ],
    summary: 'List external issues and pull requests for an authorized project repository',
    example: { project: 'project-id', connection: 'connection-id', repository: '123', page: 1 },
    output: { kind: 'table', path: 'items', columns: ['sourceRef.kind', 'sourceRef.number', 'evidence.state', 'evidence.title', 'externalVersion', 'evidence.url'], metadata: ['nextPage'] },
  },
  {
    id: 'source-current', action: 'source-current', path: ['connections', 'sources', 'get'], write: false,
    options: [projectRequired, connectionRequired, sourceRefOption],
    summary: 'Read the live current state and body of an external source through an authorized connection',
    example: { project: 'project-id', connection: 'connection-id', source: '{"provider":"github","instance":"https://api.github.com","repositoryId":"123","kind":"issue","number":7}' },
    output: { kind: 'record', columns: ['sourceRef.kind', 'sourceRef.number', 'externalVersion', 'checkedAt', 'evidence.state', 'evidence.title', 'evidence.url'] },
  },
  {
    id: 'source-observe', action: 'source-observe', path: ['connections', 'sources', 'observe'], write: true,
    options: [projectRequired, connectionRequired, sourceRefOption, op],
    summary: 'Capture an immutable project-scoped observation of an external source with durable operation-id idempotency',
    example: { project: 'project-id', connection: 'connection-id', source: '{"provider":"github","instance":"https://api.github.com","repositoryId":"123","kind":"issue","number":7}', 'operation-id': 'observe-op-1' },
    output: { kind: 'record', columns: ['observationId', 'digest', 'observedAt', 'externalVersion', 'evidence.state', 'evidence.title', 'sharing.projectId'] },
  },
  {
    id: 'source-observation', action: 'source-observation', path: ['connections', 'sources', 'observation'], write: false,
    options: [
      projectRequired,
      { name: 'observation', type: 'string', required: true, description: 'Saved observation ID from connections sources observe' },
    ],
    summary: 'Read a saved immutable external source observation by observation ID',
    example: { project: 'project-id', observation: 'observation-id' },
    output: { kind: 'record', columns: ['observationId', 'digest', 'observedAt', 'externalVersion', 'evidence.state', 'evidence.title', 'sharing.projectId'] },
  },
]

const commands = specs.map(spec => ({ ...spec, options: [team, ...spec.options], example: { team: 'team-id', ...spec.example } }))

function optionSchema(spec: EnterpriseCliSpec, option: CliParameter): Record<string, unknown> {
  if (option.repeatable) {
    return { type: 'array', items: { type: 'string', minLength: 1, maxLength: 256 }, minItems: 1, maxItems: 50, description: option.description }
  }
  if (option.type === 'integer') {
    const minimum = option.name === 'offset' || (option.name === 'expected-revision' && spec.action === 'connection-connect') ? 0 : 1
    const maximum = option.name === 'limit' ? 50 : option.name === 'page' ? 10000 : Number.MAX_SAFE_INTEGER
    return { type: 'integer', minimum, maximum, description: option.description }
  }
  if (option.enum) return { type: 'string', enum: [...option.enum], description: option.description }
  const maxLength = option.name === 'token-file' || option.name === 'source' ? 4096
    : option.name === 'projects' ? 16384
      : option.name === 'expected-instance' || option.name === 'instance' ? 2048
        : option.name === 'query' ? 240
          : 256
  return { type: 'string', minLength: 1, maxLength, description: option.description }
}

export const enterpriseCliContributions: PluginCliContribution[] = commands.map(spec => ({
  id: spec.id, action: `enterprise-cli.${spec.action}`, effect: spec.write ? 'write' : 'read', ...(spec.requiresRevision ? { requiresRevision: true } : {}), inputContract: `enterprise-connections.${spec.action}.input.v2`, outputContract: 'enterprise-connections.cli.result.v2',
  definition: { path: spec.path, description: spec.summary, options: [...spec.options, contextOption] },
  output: spec.output,
  documentation: {
    summary: spec.summary,
    inputSchema: {
      type: 'object',
      properties: {
        ...Object.fromEntries(spec.options.map(option => [option.name, optionSchema(spec, option)])),
        context: { type: 'string', maxLength: 16384, description: contextOption.description },
      },
      required: spec.options.filter(option => option.required).map(option => option.name),
      additionalProperties: false,
    },
    outputSchema: spec.action === 'connection-check'
      ? { type: 'object', properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: { ...connection, description: 'Current connection plus lastCheck {checkedAt,outcome,code?}; a failed observation is not a passed check.' }, error: { type: 'object' } }, required: ['status'] }
      : output,
    examples: [{ description: spec.summary, values: spec.example }],
    errors,
  },
}))

async function tokenFile(path: unknown): Promise<string> {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Select an absolute token file')
  const before = await lstat(path)
  if (!before.isFile() || before.isSymbolicLink() || before.size > 4098) throw new Error('Token file must be a regular file of at most 4098 bytes')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.size !== before.size || process.getuid && info.uid !== process.getuid()) throw new Error('Token file identity or ownership changed')
    const bytes = Buffer.alloc(4099), { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead > 4098 || bytesRead !== info.size) throw new Error('Token file changed while reading')
    const value = bytes.subarray(0, bytesRead).toString('utf8').replace(/\r?\n$/, '')
    bytes.fill(0)
    if (!value || Buffer.byteLength(value, 'utf8') > 4096 || value.includes('\uFFFD')) throw new Error('Invalid token file')
    return value
  } finally { await file.close() }
}

function safeErrorMessage(error: unknown, fallback: string, secretToken?: string): string {
  const raw = error instanceof Error ? error.message.trim() : ''
  if (!raw || (secretToken && raw.includes(secretToken))) return fallback
  const sanitized = [...raw].filter(ch => ch.charCodeAt(0) >= 32).join('').slice(0, 512).trim()
  if (!sanitized || (secretToken && sanitized.includes(secretToken))) return fallback
  return sanitized
}

function parsePageFilterOptions(values: Record<string, unknown>): { query?: string; limit?: number } {
  let query: string | undefined
  let limit: number | undefined
  if (values.query !== undefined) {
    const trimmed = String(values.query).trim()
    if (!trimmed || trimmed.length > 240) throw new Error('query must be a non-empty string of at most 240 characters')
    query = trimmed
  }
  if (values.limit !== undefined) {
    const n = Number(values.limit)
    if (!Number.isSafeInteger(n) || n < 1 || n > 50) throw new Error('limit must be an integer between 1 and 50')
    limit = n
  }
  return { ...(query === undefined ? {} : { query }), ...(limit === undefined ? {} : { limit }) }
}

function filterPage<T>(
  page: unknown,
  filter: { query?: string; limit?: number },
  matches: (item: T, needle: string) => boolean,
): unknown {
  if (filter.query === undefined && filter.limit === undefined) return page
  if (!page || typeof page !== 'object' || Array.isArray(page) || !Array.isArray((page as Page<T>).items)) return page
  const typed = page as Page<T>
  let items = typed.items
  if (filter.query !== undefined) {
    const needle = filter.query.toLowerCase()
    items = items.filter(item => matches(item, needle))
  }
  if (filter.limit !== undefined) {
    items = items.slice(0, filter.limit)
  }
  return { ...typed, items }
}

export async function executeEnterpriseCli(
  input: unknown,
  forward: (command: EnterpriseCommand, invocation?: ConfigurationInvocationContext, commandId?: string) => Promise<unknown>,
  systems?: readonly Pick<ConnectorSystemDescriptor, 'provider' | 'userConfigurableInstance'>[],
): Promise<PluginCliResult> {
  let command: EnterpriseCommand
  let invocation: ConfigurationInvocationContext | undefined
  let commandId: string
  let secretToken: string | undefined
  let pageFilter: { query?: string; limit?: number } = {}
  try {
    const value = input as { action?: unknown; values?: unknown }
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'action,values' || !value.values || typeof value.values !== 'object' || Array.isArray(value.values)) throw new Error('Invalid connection CLI request')
    const spec = commands.find(item => `enterprise-cli.${item.action}` === value.action)
    if (!spec) throw new Error('Unknown connection CLI action')
    const contribution = enterpriseCliContributions.find(item => item.id === spec.id)!
    const values = checkedCliValues(contribution.definition, value.values) as Record<string, unknown>
    if (Object.hasOwn(values, 'context')) {
      const parsed = checkedBusinessInvocationContext(values.context)
      if (!isConfigurationInvocation(parsed) || parsed.componentId !== 'enterprise-connections') throw new Error('Connection CLI requires its own configuration invocation')
      invocation = parsed
      delete values.context
    }
    commandId = spec.id
    const teamId = values.team
    delete values.team
    if (spec.action === 'connection-list') {
      command = checkedCommand({ contractVersion: 2, teamId, action: 'connection.list', ...(values.query === undefined ? {} : { query: values.query }), ...(values.provider === undefined ? {} : { provider: values.provider }), ...(values.project === undefined ? {} : { projectId: values.project }), ...(values.offset === undefined ? {} : { offset: values.offset }), ...(values.limit === undefined ? {} : { limit: values.limit }) })
    } else if (spec.action === 'connection-operation') {
      command = checkedCommand({ contractVersion: 2, teamId, action: 'connection.operation.get', operationId: values['operation-id'] })
    } else if (spec.action === 'connection-connect') {
      if (values.projects !== undefined && values.project !== undefined) throw new Error('Specify either --projects or --project, not both')
      if (values.projects === undefined && values.project === undefined) throw new Error('Either --projects or --project is required')
      const projectIds = values.project !== undefined ? values.project : JSON.parse(String(values.projects))
      secretToken = await tokenFile(values['token-file'])
      command = checkedCommand({
        contractVersion: 2,
        teamId,
        action: 'connection.connect-once',
        provider: values.provider,
        name: values.name,
        projectIds,
        ...(values.connection === undefined ? {} : { connectionId: values.connection }),
        ...(values['expected-instance'] === undefined ? {} : { expectedInstance: values['expected-instance'] }),
        token: secretToken,
        operationId: values['operation-id'],
        expectedRevision: values['expected-revision'],
      }, systems)
    } else if (spec.action === 'connection-test') {
      secretToken = await tokenFile(values['token-file'])
      command = checkedCommand({ contractVersion: 2, teamId, action: 'connection.test', provider: values.provider, ...(values.instance === undefined ? {} : { instance: values.instance }), token: secretToken }, systems)
    } else if (spec.action === 'connection-check') {
      command = checkedCommand({ contractVersion: 2, teamId, action: 'connection.check', connectionId: values.connection, expectedRevision: values['expected-revision'] })
    } else if (spec.action === 'connection-disconnect') {
      command = checkedCommand({ contractVersion: 2, teamId, action: 'connection.disconnect-once', connectionId: values.connection, operationId: values['operation-id'], expectedRevision: values['expected-revision'] })
    } else if (spec.action === 'repository-list') {
      pageFilter = parsePageFilterOptions(values)
      command = checkedCommand({ contractVersion: 2, teamId, action: 'repository.list', projectId: values.project, connectionId: values.connection, page: (values.page as number | undefined) ?? 1 })
    } else if (spec.action === 'repository-resolve') {
      command = checkedCommand({ contractVersion: 2, teamId, action: 'repository.resolve', projectId: values.project, connectionId: values.connection, ...(values.repository === undefined ? {} : { projectRepositoryId: values.repository }) })
    } else if (spec.action === 'source-list') {
      pageFilter = parsePageFilterOptions(values)
      command = checkedCommand({ contractVersion: 2, teamId, action: 'source.list', projectId: values.project, connectionId: values.connection, repositoryId: values.repository, page: (values.page as number | undefined) ?? 1 })
    } else if (spec.action === 'source-current') {
      command = checkedCommand({ contractVersion: 2, teamId, action: 'source.current', projectId: values.project, connectionId: values.connection, sourceRef: JSON.parse(String(values.source)) })
    } else if (spec.action === 'source-observe') {
      command = checkedCommand({ contractVersion: 2, teamId, action: 'source.observe', projectId: values.project, connectionId: values.connection, sourceRef: JSON.parse(String(values.source)), operationId: values['operation-id'], shareScope: 'project-members' })
    } else if (spec.action === 'source-observation') {
      command = checkedCommand({ contractVersion: 2, teamId, action: 'source.observation.get', projectId: values.project, observationId: values.observation })
    } else {
      throw new Error('Unknown connection CLI action')
    }
  } catch (error) {
    return { status: 'rejected', error: { code: 'invalid-input', message: safeErrorMessage(error, 'Invalid connection CLI parameters or token file.', secretToken) } }
  }
  try {
    const raw = await forward(command, invocation, commandId)
    if (command.action === 'connection.test') return { status: 'ok', value: checkedConnectionTest(raw) }
    if (command.action === 'repository.list') {
      return {
        status: 'ok',
        value: filterPage<AccessibleRepository>(raw, pageFilter, (item, needle) =>
          item.fullName.toLowerCase().includes(needle) || item.repositoryId.toLowerCase().includes(needle) || item.url.toLowerCase().includes(needle)),
      }
    }
    if (command.action === 'source.list') {
      return {
        status: 'ok',
        value: filterPage<SourceSummary>(raw, pageFilter, (item, needle) =>
          item.evidence.title.toLowerCase().includes(needle) || String(item.sourceRef.number).includes(needle) || item.evidence.url.toLowerCase().includes(needle)),
      }
    }
    return { status: 'ok', value: raw }
  } catch (error) {
    if (command.action === 'connection.test') {
      const status = (error as { status?: number } | null)?.status
      const code = status === 400 || status === 422 ? 'invalid-input'
        : status === 401 || status === 403 ? 'permission-denied'
          : status === 404 ? 'not-found'
            : status === 503 ? 'unsupported'
              : 'result-unknown'
      return { status: 'rejected', error: { code, message: safeErrorMessage(error, 'Connection test failed; inspect its code and reason.', secretToken) } }
    }
    const status = (error as { status?: number } | null)?.status
    const code = status === 401 || status === 403 ? 'permission-denied'
      : status === 404 ? 'not-found'
        : status === 409 ? 'revision-conflict'
          : status === 400 || status === 422 ? 'invalid-input'
            : status === 503 ? 'unsupported'
              : 'result-unknown'
    return {
      status: code === 'result-unknown' ? 'unknown' : 'rejected',
      error: {
        code,
        message: code === 'result-unknown'
          ? 'Connection outcome is unknown; query the original operation ID before retrying.'
          : safeErrorMessage(error, 'Connection request was rejected; inspect its code and current state.', secretToken),
      },
    }
  }
}

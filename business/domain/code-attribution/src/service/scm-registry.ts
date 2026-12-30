// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { ScmError, normalizeRemote, type RemoteIdentity, type ScmConnectionConfig, type ScmProvider } from '@icode-teams/plugin-sdk/host/scm'

const globToRegExp = (pattern: string): RegExp => {
  const escaped = pattern.toLowerCase().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^.]*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

export interface ScmProviderUrlStrategy {
  readonly id: ScmProvider
  readonly pullRequestMarkers: readonly string[]
  readonly invalidMarkerMessage: string
  readonly requiresRepositoryLookup: boolean
  repositoryKey(connection: ScmConnectionConfig, canonicalHost: string, normalizedPath: string): string
}

const DEFAULT_PROVIDER_STRATEGIES: readonly ScmProviderUrlStrategy[] = [
  {
    id: 'codehub',
    pullRequestMarkers: ['merge_requests'],
    invalidMarkerMessage: 'CodeHub 连接的 URL 必须使用 merge_requests',
    requiresRepositoryLookup: true,
    repositoryKey: (connection, _canonicalHost, path) => `${connection.provider}/${connection.id}/${path}`,
  },
  {
    id: 'github',
    pullRequestMarkers: ['pull', 'pulls'],
    invalidMarkerMessage: 'GitHub 连接的 URL 必须使用 pull/pulls',
    requiresRepositoryLookup: false,
    repositoryKey: (_connection, canonicalHost, path) => `${canonicalHost}/${path}`,
  },
]

const defaultStrategiesById: ReadonlyMap<string, ScmProviderUrlStrategy> = new Map(
  DEFAULT_PROVIDER_STRATEGIES.map(strategy => [strategy.id, strategy]),
)

export class ScmRegistry {
  private readonly connections: ScmConnectionConfig[]
  private readonly strategies: ReadonlyMap<string, ScmProviderUrlStrategy>

  constructor(
    connections: ScmConnectionConfig[],
    strategies: ReadonlyMap<string, ScmProviderUrlStrategy> = defaultStrategiesById,
  ) {
    this.connections = connections
    this.strategies = strategies
  }

  get size(): number {
    return this.connections.length
  }

  get connectionIds(): string[] {
    return this.connections.map(connection => connection.id)
  }

  byId(id: string): ScmConnectionConfig | undefined {
    return this.connections.find(connection => connection.id === id)
  }

  strategyFor(connection: ScmConnectionConfig): ScmProviderUrlStrategy | undefined {
    return this.strategies.get(connection.provider)
  }

  route(host: string): ScmConnectionConfig {
    const normalized = host.toLowerCase().replace(/\.$/, '')
    const matched = this.connections.filter(connection => connection.repositoryHosts.some(pattern => globToRegExp(pattern).test(normalized)))
    if (!matched.length) throw new ScmError('repository_unmapped', `没有连接匹配仓库 host：${normalized}（命中 0 个）`)
    if (matched.length > 1) throw new ScmError('ambiguous_connection', `仓库 host ${normalized} 命中多个连接：${matched.map(item => item.id).join(', ')}`)
    return matched[0]!
  }

  canonicalHost(connection: ScmConnectionConfig): string {
    const literal = connection.repositoryHosts.find(pattern => !pattern.includes('*') && !pattern.includes('?'))
    return (literal ?? connection.repositoryHosts[0] ?? '').toLowerCase().replace(/\.$/, '')
  }

  repositoryKey(connection: ScmConnectionConfig, remote: RemoteIdentity): string {
    const path = remote.path.toLowerCase()
    const host = this.canonicalHost(connection)
    const strategy = this.strategyFor(connection)
    return strategy ? strategy.repositoryKey(connection, host, path) : `${host}/${path}`
  }
}

export interface ScmConnectionFileEntry {
  id?: unknown
  provider?: unknown
  api_url?: unknown
  token?: unknown
  repository_hosts?: unknown
  requests_per_second?: unknown
  sync_window_days?: unknown
  ca_cert_path?: unknown
  verify_tls?: unknown
  proxy_url?: unknown
}

export function checkConnections(
  value: unknown,
  strategies: ReadonlyMap<string, ScmProviderUrlStrategy> = defaultStrategiesById,
): ScmConnectionConfig[] {
  if (!Array.isArray(value)) throw new Error('SCM 连接文件必须是 JSON 数组')
  return value.map((entry, index) => {
    const record = (entry ?? {}) as ScmConnectionFileEntry
    const id = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : failConfig(`connections[${index}].id is required`)
    const strategy = typeof record.provider === 'string' ? strategies.get(record.provider) : undefined
    if (!strategy) failConfig(`connections[${index}].provider must be ${[...strategies.keys()].join(' or ')}`)
    const apiUrl = typeof record.api_url === 'string' && record.api_url.trim()
      ? record.api_url.trim().replace(/\/+$/, '')
      : failConfig(`connections[${index}].api_url is required`)
    const token = typeof record.token === 'string' && record.token.trim() ? record.token : failConfig(`connections[${index}].token is required`)
    const hosts = Array.isArray(record.repository_hosts)
      ? record.repository_hosts.filter((item): item is string => typeof item === 'string' && !!item.trim())
      : []
    if (!hosts.length) failConfig(`connections[${index}].repository_hosts must contain at least one host pattern`)
    if (record.ca_cert_path !== undefined) {
      failConfig(`connections[${index}].ca_cert_path 不受支持：运行期 fetch 无法自定义 CA，配了会静默失效，因此显式拒绝`)
    }
    if (record.verify_tls === false) {
      failConfig(`connections[${index}].verify_tls=false 不受支持：运行期 fetch 无法关闭校验，显式拒绝而不是假装生效`)
    }
    if (record.proxy_url !== undefined) {
      failConfig(`connections[${index}].proxy_url 不受支持：运行期 fetch 无代理调度器，显式拒绝而不是直连冒充代理`)
    }
    const rps = typeof record.requests_per_second === 'number' && record.requests_per_second > 0 ? record.requests_per_second : 5
    const windowDays = typeof record.sync_window_days === 'number' && record.sync_window_days > 0 ? Math.trunc(record.sync_window_days) : 90
    return {
      id,
      provider: strategy.id,
      apiUrl,
      token,
      repositoryHosts: hosts.map(host => host.toLowerCase()),
      requestsPerSecond: rps,
      syncWindowDays: windowDays,
    }
  })
}

function failConfig(message: string): never {
  throw new ScmError('scm_config_unsupported', message)
}

export async function loadConnections(path: string | undefined): Promise<ScmConnectionConfig[]> {
  if (!path) return []
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    throw new Error(`无法读取 ICODE_CODE_ATTRIBUTION_SCM_CONNECTIONS_FILE（${path}）：${error instanceof Error ? error.message : String(error)}`)
  }
  return checkConnections(JSON.parse(raw))
}

export interface ParsedPullRequestUrl {
  host: string
  path: string
  number: number
  connection: ScmConnectionConfig
  repositoryKey: string
}

export function parsePullRequestUrl(raw: string, registry: ScmRegistry): ParsedPullRequestUrl {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ScmError('pull_request_url_invalid', `不是合法的 URL：${raw}`)
  }
  const segments = url.pathname.split('/').filter(segment => segment.length > 0)
  if (segments.some(segment => segment === '.' || segment === '..')) throw new ScmError('pull_request_url_invalid', 'URL 路径包含相对段')
  const markerIndex = segments.findIndex(segment => segment === 'pull' || segment === 'pulls' || segment === 'merge_requests')
  if (markerIndex < 2) throw new ScmError('pull_request_url_invalid', 'URL 必须形如 host/<repo path>/{pull|pulls|merge_requests}/<number>')
  const marker = segments[markerIndex]!
  const numberText = segments[markerIndex + 1]
  if (markerIndex + 1 !== segments.length - 1 || !numberText || !/^[1-9]\d*$/.test(numberText)) {
    throw new ScmError('pull_request_url_invalid', 'URL 末尾必须是正整数编号')
  }
  const identity = normalizeRemote(`${url.protocol}//${url.host}/${segments.slice(0, markerIndex).join('/')}`)
  if (!identity) throw new ScmError('pull_request_url_invalid', 'URL 无法归一到仓库 host/path')
  const connection = registry.route(identity.host)
  const strategy = registry.strategyFor(connection)
  if (strategy && !strategy.pullRequestMarkers.includes(marker)) {
    throw new ScmError('pull_request_url_invalid', strategy.invalidMarkerMessage)
  }
  return {
    host: identity.host,
    path: identity.path,
    number: Number(numberText),
    connection,
    repositoryKey: registry.repositoryKey(connection, identity),
  }
}

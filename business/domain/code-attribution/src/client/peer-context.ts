// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin, ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { AccountCommand } from '@icode-teams/plugin-sdk/foundation/identity'
import type { AuthState } from '../contract.js'
import type { ManagedCall } from '@icode-teams/internal-data-tools/call-channel'
import type { RepositoryIdentity } from '@icode-teams/internal-data-tools/repository-discovery'
import { deriveIcodeConfigRoot } from '@icode-teams/internal-data-tools/icode-session'
import type { LocalStore, StoreLogger } from './store.js'

export interface PeerCollectionContext {
  available: boolean
  reason?: string
  consentEnabled: boolean
  sessionsRoot?: string
  icodeConfigRoot?: string
  repositories: RepositoryIdentity[]
}

export interface EffectiveCollectionContext {
  peerAvailable: boolean
  consentEnabled: boolean
  sessionsRoot?: string
  icodeConfigRoot?: string
  repositories: RepositoryIdentity[]
}

export interface AuthProbe {
  state: AuthState
  detail?: string
}

const DATA_PLATFORM_PLUGIN_ID = 'data-platform'

function isValidRepositoryIdentity(value: unknown): value is RepositoryIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.root === 'string' && record.root.length > 0
    && typeof record.commonDir === 'string' && record.commonDir.length > 0
    && typeof record.identity === 'string' && record.identity.length > 0
}

function parsePeerCollectionContext(raw: unknown): PeerCollectionContext {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('data-platform collection.context.get 返回的响应不是对象')
  }
  const record = raw as Record<string, unknown>
  const consentEnabled = record.consentEnabled === true
  const sessionsRoot = typeof record.sessionsRoot === 'string' && record.sessionsRoot ? record.sessionsRoot : undefined
  const icodeConfigRoot = typeof record.icodeConfigRoot === 'string' && record.icodeConfigRoot ? record.icodeConfigRoot : undefined
  const repositories = Array.isArray(record.repositories)
    ? record.repositories.filter(isValidRepositoryIdentity)
    : []
  return {
    available: true,
    consentEnabled,
    ...(sessionsRoot === undefined ? {} : { sessionsRoot }),
    ...(icodeConfigRoot === undefined ? {} : { icodeConfigRoot }),
    repositories,
  }
}

export function isDataPlatformActive(config: Pick<ClientPluginConfig, 'components'>): boolean | undefined {
  if (config.components === undefined) return undefined
  return config.components.getSnapshot().components.some(component => {
    if (component.id !== DATA_PLATFORM_PLUGIN_ID) return false
    const runtimeRevision = (component as { runtimeRevision?: unknown }).runtimeRevision
    return component.active || runtimeRevision !== undefined
  })
}

export async function queryPeerCollectionContext(
  callPlugin: CallClientPlugin | ManagedCall | undefined,
  config: Pick<ClientPluginConfig, 'components'>,
  logger: StoreLogger,
): Promise<PeerCollectionContext> {
  const active = isDataPlatformActive(config)
  if (active === false) {
    return { available: false, reason: 'data-platform-inactive', consentEnabled: true, repositories: [] }
  }
  if (!callPlugin) {
    return { available: false, reason: 'call-plugin-missing', consentEnabled: active !== true, repositories: [] }
  }
  try {
    const response = await callPlugin(DATA_PLATFORM_PLUGIN_ID, { action: 'collection.context.get' })
    return parsePeerCollectionContext(response)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    logger.warn('code-attribution.peer.data-platform-unavailable', { reason })
    return { available: false, reason, consentEnabled: active !== true, repositories: [] }
  }
}

export async function resolveEffectiveContext(
  callPlugin: CallClientPlugin | ManagedCall | undefined,
  config: Pick<ClientPluginConfig, 'components'>,
  store: LocalStore,
  logger: StoreLogger,
): Promise<EffectiveCollectionContext> {
  const [peer, localRepos] = await Promise.all([
    queryPeerCollectionContext(callPlugin, config, logger),
    store.knownRepositories(),
  ])
  const localConfig = store.config()
  const sessionsRoot = localConfig.sessionsRoot ?? peer.sessionsRoot
  const derivedIcodeRoot = sessionsRoot === undefined ? undefined : await deriveIcodeConfigRoot(sessionsRoot)
  const icodeConfigRoot = localConfig.icodeConfigRoot ?? peer.icodeConfigRoot ?? derivedIcodeRoot
  const byRoot = new Map<string, RepositoryIdentity>()
  for (const repo of peer.repositories) byRoot.set(repo.root, repo)
  for (const repo of localRepos) if (!byRoot.has(repo.root)) byRoot.set(repo.root, repo)
  return {
    peerAvailable: peer.available,
    consentEnabled: peer.consentEnabled,
    ...(sessionsRoot === undefined ? {} : { sessionsRoot }),
    ...(icodeConfigRoot === undefined ? {} : { icodeConfigRoot }),
    repositories: [...byRoot.values()],
  }
}

export async function probeAuth(
  call: CallClientPlugin | ManagedCall | undefined,
  businessUrl: string | undefined,
): Promise<AuthProbe> {
  if (!call) return { state: 'plugin-missing', detail: '宿主未提供 callPlugin（需要 hostApi 5）' }
  if (!businessUrl) return { state: 'not-configured', detail: 'businessUrl 未配置，上行通道不可用' }
  const command: AccountCommand = { action: 'status' }
  try {
    const result = await call('account-access', command) as { account?: unknown } | undefined
    return result?.account ? { state: 'ready' } : { state: 'required', detail: 'account-access 未登录' }
  } catch (error) {
    return { state: 'plugin-missing', detail: error instanceof Error ? error.message : String(error) }
  }
}

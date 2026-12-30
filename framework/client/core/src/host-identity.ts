// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedClientRequestIdentity, type ClientPluginRequestContext, type ClientRequestIdentity } from '../../../shared/plugin-contracts/calls.js'
import type { FeatureBundleManifest, HostIdentityBroadcastReason, HostIdentityDeclaration, RemoteDelegationChannel, RemoteDelegationDeclaration } from '../../../shared/plugin-contracts/declarations.js'
import { PluginError } from '../../../shared/plugin-contracts/plugins.js'
import { checkedHostIdentity, checkedHostOnlyActions, checkedRemoteDelegatedActions, checkedRemoteDelegation } from '../../../shared/plugin-validation/declarations.js'

export interface HostIdentityAccessOptions {
  manifests: () => readonly FeatureBundleManifest[]
  installedManifests?: () => readonly FeatureBundleManifest[]
  manifest: (id: string) => FeatureBundleManifest | undefined
  call: (pluginId: string, input: unknown, execution?: { signal?: AbortSignal; requestContext?: ClientPluginRequestContext }) => Promise<unknown>
  identityChanged: () => void
}

export interface RemoteDelegatedCallRule {
  hostOperation?: 'remote-content-plan'
}

export interface ResolvedHostIdentityProvider {
  id: string
  declaration: HostIdentityDeclaration
}

export interface ResolvedRemoteDelegationProvider {
  id: string
  declaration: RemoteDelegationDeclaration
  remoteDelegatedActions: string[]
}

export interface HostIdentityAccess {
  requestInput(pluginId: string, input: unknown, context?: ClientPluginRequestContext): unknown
  requestContext(header: unknown): ClientPluginRequestContext | undefined
  contentCredential(expectedIdentity: ClientRequestIdentity, signal: AbortSignal): Promise<{ businessUrl: string; accessToken: string; identity: ClientRequestIdentity }>
  status(): Promise<unknown>
  marketCredential(): Promise<unknown>
  browserCallError(pluginId: string, input: { action?: unknown } | undefined): string | undefined
  remoteDelegationCallError(pluginId: string, input: { action?: unknown } | undefined): string | undefined
  allowsRemoteDelegatedCall(pluginId: string, input: { action?: unknown } | undefined): RemoteDelegatedCallRule | undefined
  remoteDelegationProvider(channel: RemoteDelegationChannel): ResolvedRemoteDelegationProvider | undefined
  excludedStandaloneMigrationPlugins(): string[]
  didCall(pluginId: string, input: { action?: unknown } | undefined): HostIdentityBroadcastReason | undefined
}

const REQUIRED_REMOTE_DELEGATION_CHANNELS: readonly RemoteDelegationChannel[] = ['account', 'auth']

function isOfficialPlatformManifest(manifest: FeatureBundleManifest | undefined): manifest is FeatureBundleManifest {
  return Boolean(manifest && manifest.sourceKind === 'teams' && manifest.pluginScope?.layer === 'platform')
}

function resolveHostIdentityProvider(manifests: readonly FeatureBundleManifest[]): ResolvedHostIdentityProvider | undefined {
  let provider: ResolvedHostIdentityProvider | undefined
  for (const manifest of manifests) {
    if (manifest.hostIdentity === undefined) continue
    const hostOnlyActions = checkedHostOnlyActions(manifest.hostOnlyActions)
    const declaration = checkedHostIdentity(manifest.hostIdentity, {
      sourceKind: manifest.sourceKind,
      pluginScope: manifest.pluginScope,
      hostOnlyActions,
    })
    if (!declaration) continue
    if (provider) {
      throw new PluginError('DUPLICATE_HOST_IDENTITY', `hostIdentity already declared by plugin ${provider.id}; conflicting plugin ${manifest.id}`)
    }
    provider = { id: manifest.id, declaration }
  }
  return provider
}

function resolveRemoteDelegationProvider(
  manifests: readonly FeatureBundleManifest[],
  channel: RemoteDelegationChannel,
): ResolvedRemoteDelegationProvider | undefined {
  let provider: ResolvedRemoteDelegationProvider | undefined
  for (const manifest of manifests) {
    if (manifest.remoteDelegation === undefined) continue
    const declaration = checkedRemoteDelegation(manifest.remoteDelegation, {
      sourceKind: manifest.sourceKind,
      pluginScope: manifest.pluginScope,
    })
    if (!declaration || declaration.channel !== channel) continue
    if (provider) {
      throw new PluginError('DUPLICATE_REMOTE_DELEGATION', `remoteDelegation channel ${channel} already declared by plugin ${provider.id}; conflicting plugin ${manifest.id}`)
    }
    const remoteDelegatedActions = checkedRemoteDelegatedActions(manifest.remoteDelegatedActions, {
      sourceKind: manifest.sourceKind,
      pluginScope: manifest.pluginScope,
    })
    provider = { id: manifest.id, declaration, remoteDelegatedActions }
  }
  return provider
}

export function createHostIdentityAccess(options: HostIdentityAccessOptions): HostIdentityAccess {
  const requireIdentityProvider = (status: number, message: string): ResolvedHostIdentityProvider => {
    const provider = resolveHostIdentityProvider(options.manifests())
    if (!provider) {
      throw Object.assign(new Error(message), { status, code: 'host-identity-unavailable' })
    }
    return provider
  }

  const checkBrowserCallError = (pluginId: string, input: { action?: unknown } | undefined): string | undefined => {
    const action = input?.action
    if (typeof action !== 'string') return undefined
    const manifest = options.manifest(pluginId)
    if (!manifest) return undefined
    if (manifest.hostOnlyActions?.includes(action)) {
      return 'credentials are reserved for Core operations'
    }
    if (
      isOfficialPlatformManifest(manifest)
      && manifest.hostIdentity
      && (action === manifest.hostIdentity.contentCredentialAction || action === manifest.hostIdentity.marketCredentialAction)
    ) {
      return 'credentials are reserved for Core operations'
    }
    return undefined
  }

  return {
    requestInput(pluginId: string, input: unknown, context?: ClientPluginRequestContext): unknown {
      if (!context?.expectedIdentity || !input || typeof input !== 'object' || Array.isArray(input)) return input
      const provider = resolveHostIdentityProvider(options.manifests())
      if (!provider || provider.id !== pluginId || !provider.declaration.boundInvokeAction) return input
      if ((input as { action?: unknown }).action !== provider.declaration.boundInvokeAction.from) return input
      return { ...input, action: provider.declaration.boundInvokeAction.to }
    },

    requestContext(header: unknown): ClientPluginRequestContext | undefined {
      if (header === undefined) return undefined
      if (typeof header !== 'string' || header.length > 1024) throw new Error('invalid account request identity header')
      return { expectedIdentity: checkedClientRequestIdentity(JSON.parse(header)) }
    },

    async contentCredential(expectedIdentity: ClientRequestIdentity, signal: AbortSignal): Promise<{ businessUrl: string; accessToken: string; identity: ClientRequestIdentity }> {
      const expected = checkedClientRequestIdentity(expectedIdentity)
      const provider = requireIdentityProvider(403, 'content authorization unavailable')
      const value = await options.call(
        provider.id,
        { action: provider.declaration.contentCredentialAction },
        { signal, requestContext: { expectedIdentity: expected, hostOperation: 'content-credential' } },
      ) as { businessUrl?: unknown; accessToken?: unknown; identity?: unknown }
      if (!value || typeof value.businessUrl !== 'string' || typeof value.accessToken !== 'string' || !value.accessToken) {
        throw Object.assign(new Error('content authorization unavailable'), { status: 403 })
      }
      const identity = checkedClientRequestIdentity(value.identity)
      if (identity.subject !== expected.subject || identity.serviceBindingId !== expected.serviceBindingId) {
        throw Object.assign(new Error('content identity changed'), { status: 403 })
      }
      const origin = new URL(value.businessUrl)
      if (
        origin.username
        || origin.password
        || origin.search
        || origin.hash
        || origin.pathname !== '/'
        || origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname))
      ) {
        throw Object.assign(new Error('content service binding unavailable'), { status: 403 })
      }
      return { businessUrl: origin.origin, accessToken: value.accessToken, identity }
    },

    status: async () => {
      const provider = requireIdentityProvider(503, 'host identity provider is unavailable')
      return options.call(provider.id, { action: provider.declaration.statusAction })
    },

    marketCredential: async () => {
      const provider = requireIdentityProvider(403, 'host identity provider is unavailable')
      return options.call(
        provider.id,
        { action: provider.declaration.marketCredentialAction },
        { requestContext: { hostOperation: 'market-credential' } },
      )
    },

    browserCallError: checkBrowserCallError,

    remoteDelegationCallError(pluginId: string, input: { action?: unknown } | undefined): string | undefined {
      const browserError = checkBrowserCallError(pluginId, input)
      if (browserError) return browserError
      const rawAction = typeof input?.action === 'string' ? input.action : ''
      if (!rawAction) return undefined
      const manifest = options.manifest(pluginId)
      if (!isOfficialPlatformManifest(manifest) || manifest.hostIdentity === undefined) return undefined
      const declaration = checkedHostIdentity(manifest.hostIdentity, {
        sourceKind: manifest.sourceKind,
        pluginScope: manifest.pluginScope,
        hostOnlyActions: checkedHostOnlyActions(manifest.hostOnlyActions),
      })
      if (!declaration) return undefined
      const prefix = declaration.identityMutationCliPrefix
      const normalized = prefix && rawAction.startsWith(prefix) ? rawAction.slice(prefix.length) : rawAction
      if (declaration.identityMutationActions.includes(normalized)) {
        return 'identity mutation actions are not allowed via remote delegation'
      }
      return undefined
    },

    allowsRemoteDelegatedCall(pluginId: string, input: { action?: unknown } | undefined): RemoteDelegatedCallRule | undefined {
      const action = input?.action
      if (typeof action !== 'string') return undefined
      const manifest = options.manifest(pluginId)
      if (!isOfficialPlatformManifest(manifest)) return undefined
      const allowed = checkedRemoteDelegatedActions(manifest.remoteDelegatedActions, {
        sourceKind: manifest.sourceKind,
        pluginScope: manifest.pluginScope,
      })
      if (!allowed.includes(action)) return undefined
      const delegation = checkedRemoteDelegation(manifest.remoteDelegation, {
        sourceKind: manifest.sourceKind,
        pluginScope: manifest.pluginScope,
      })
      return delegation?.delegatedHostOperation
        ? { hostOperation: delegation.delegatedHostOperation }
        : {}
    },

    remoteDelegationProvider(channel: RemoteDelegationChannel): ResolvedRemoteDelegationProvider | undefined {
      return resolveRemoteDelegationProvider(options.manifests(), channel)
    },

    excludedStandaloneMigrationPlugins(): string[] {
      const manifests = (options.installedManifests ?? options.manifests)()
      const ids: string[] = []
      for (const channel of REQUIRED_REMOTE_DELEGATION_CHANNELS) {
        const provider = resolveRemoteDelegationProvider(manifests, channel)
        if (!provider) {
          throw Object.assign(
            new Error(`remote delegation channel ${channel} declaration is unavailable; refusing standalone migration policy`),
            { status: 503, code: 'remote-delegation-policy-unavailable' },
          )
        }
        if (provider.declaration.excludeFromStandaloneMigration === true) {
          ids.push(provider.id)
        }
      }
      if (!ids.length) {
        throw Object.assign(
          new Error('no standalone migration excluded platform plugins declared; refusing standalone migration policy'),
          { status: 503, code: 'remote-delegation-policy-unavailable' },
        )
      }
      return [...new Set(ids)].sort()
    },

    didCall(pluginId: string, input: { action?: unknown } | undefined): HostIdentityBroadcastReason | undefined {
      const provider = resolveHostIdentityProvider(options.manifests())
      if (!provider || provider.id !== pluginId) return undefined
      const rawAction = typeof input?.action === 'string' ? input.action : ''
      if (!rawAction) return undefined
      const prefix = provider.declaration.identityMutationCliPrefix
      const normalized = prefix && rawAction.startsWith(prefix) ? rawAction.slice(prefix.length) : rawAction
      if (!provider.declaration.identityMutationActions.includes(normalized)) return undefined
      options.identityChanged()
      return provider.declaration.identityChangeBroadcast?.[normalized]
    },
  }
}

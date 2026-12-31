// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createPublicKey, verify } from 'node:crypto'
import { valid } from 'semver'
import { checkedApiTokenScopeDeclarations } from '../../../framework/shared/plugin-contracts/api-tokens.js'
import { checkedPluginExtensionsDeclaration, checkThirdPartyExtensionsDeclaration, isPlatformOrFoundationExtensionPoint } from '../../../framework/shared/plugin-contracts/extensions.js'
import { checkedDependencyDeclarations } from '../../../framework/shared/plugin-validation/declarations.js'
import { checkedClientInstallPolicy } from '../contracts/client-install.js'
import { pluginCatalog } from '../contracts/plugin-catalog.generated.js'
import { checkPluginReleaseMetadata } from '../contracts/plugin-release-validation.js'
import type { ReleaseManifest } from '../contracts/releases.js'
import { releaseComponentIds, derivedReleaseComponentIds, excludedReleaseComponentIds } from './release-request.js'
import { sha256 } from './releases.js'

export { isPlatformOrFoundationExtensionPoint }

export type PluginSourceKind = 'teams' | 'third-party'
export interface PluginPublisher {
  id?: string
  repository: string
  scope: string
  sourceKind?: PluginSourceKind
  prefix?: string
  ownershipHandoff?: string[]
}
export interface PluginFeed extends PluginPublisher { promotionPublicKeyFile?: string; registry: string; signedRegistry?: string; publicKeyFile: string; tokenFile: string; authScheme?: 'Basic' | 'Bearer' }
export interface PluginPublication { payload: string; signature: string }
export const pluginLimit = 16 * 1024 * 1024
const catalogPluginIds = new Set(pluginCatalog.flatMap(item => [item.id, item.client, item.service].filter((entry): entry is string => Boolean(entry))))
const nonHandoffableReserved = new Set<string>([
  'bootstrap',
  'platform',
  'constructor',
  'control',
  'control-host',
  'business-host',
  'control-cli',
  'server-runtime',
  'server-install',
  'server-deployment',
  'client-core',
  'client-daemon',
  'client-gateway',
  'client-web-gateway',
  'client-ui',
  'client-installer',
  'client-cli',
  'account-access',
  'account-access-server',
  'auth-management',
  'auth-management-server',
  'team-groups',
  'team-groups-server',
  'agent-management',
  'agent-execution',
  'hook-management',
  'scm-platform',
  'scm-platform-server',
  'client-configuration',
  'workspace-container',
  'project-management',
  'project-management-server',
  'connection-vault',
  ...derivedReleaseComponentIds,
  ...excludedReleaseComponentIds,
  ...releaseComponentIds.filter(id => !catalogPluginIds.has(id)),
])
const reserved = new Set([...releaseComponentIds, ...derivedReleaseComponentIds, ...excludedReleaseComponentIds,
  ...catalogPluginIds, ...nonHandoffableReserved])
const privilegedThirdPartyFields = [
  'hostOnlyActions',
  'hostIdentity',
  'remoteDelegation',
  'remoteDelegatedActions',
  'tools',
  'apiTokenDelegations',
  'github',
  'scm',
  'hostDispatch',
  'credentialIdentity',
  'backgroundJobs',
  'initializationActions',
  'cliScopeResolver',
  'objectStorage',
  'contentStream',
  'clientInstall',
] as const

function hasForbiddenThirdPartyDatabaseSchema(manifest: Record<string, unknown>, prefix?: string): boolean {
  if (manifest.database === undefined) return false
  if (!prefix || !manifest.database || typeof manifest.database !== 'object' || Array.isArray(manifest.database)) return true
  const schema = (manifest.database as { schema?: unknown }).schema
  if (typeof schema !== 'string') return true
  const schemaPrefix = prefix.replace(/-/g, '_')
  return !schema.startsWith(schemaPrefix) || schema.length <= schemaPrefix.length
}

function assertThirdPartyManifestAllowed(
  manifest: Record<string, unknown>,
  prefix?: string,
  componentId?: string,
  scopeId?: string,
): void {
  for (const field of privilegedThirdPartyFields) {
    if (manifest[field] !== undefined) throw new Error(`unauthorized private plugin identity or contract: forbidden third-party field ${field}`)
  }
  if (hasForbiddenThirdPartyDatabaseSchema(manifest, prefix)) {
    throw new Error('unauthorized private plugin identity or contract: third-party database schema must start with prefix')
  }
  if (manifest.apiTokenScopes !== undefined) {
    try {
      checkedApiTokenScopeDeclarations(manifest.apiTokenScopes, {
        sourceKind: 'third-party',
        prefix,
        componentId,
        scopeId,
      })
    } catch (error) {
      throw new Error(`unauthorized private plugin identity or contract: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
  }
  if (manifest.extensions !== undefined) {
    try {
      const parsed = checkedPluginExtensionsDeclaration(manifest.extensions)
      checkThirdPartyExtensionsDeclaration(parsed, { prefix, componentId, scopeId })
    } catch (error) {
      throw new Error(`unauthorized private plugin identity or contract: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
  }
}

export function isFeedOwnershipHandedOff(owner: PluginPublisher, componentId: string, scopeId?: string): boolean {
  if ((owner.sourceKind ?? 'teams') !== 'teams') return false
  if (!Array.isArray(owner.ownershipHandoff) || !owner.ownershipHandoff.includes(componentId)) return false
  if (nonHandoffableReserved.has(componentId)) return false
  if (scopeId !== undefined && nonHandoffableReserved.has(scopeId)) return false
  return true
}

export function pluginPackageName(owner: PluginPublisher) {
  if (!owner || typeof owner !== 'object' || Array.isArray(owner)) throw new Error('invalid private plugin publisher')
  const sourceKind = owner.sourceKind ?? 'teams'
  if (sourceKind !== 'teams' && sourceKind !== 'third-party') throw new Error('invalid private plugin publisher')
  if (owner.id !== undefined && (typeof owner.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(owner.id))) throw new Error('invalid private plugin publisher')
  if (typeof owner.repository !== 'string' || !/^[a-z0-9-]+\/[a-zA-Z0-9._-]+$/i.test(owner.repository)
    || typeof owner.scope !== 'string' || !/^teams-private-[a-z0-9][a-z0-9-]{0,63}$/.test(owner.scope)) throw new Error('invalid private plugin publisher')
  if (sourceKind === 'third-party') {
    if (typeof owner.prefix !== 'string' || !/^[a-z][a-z0-9-]{0,62}-$/.test(owner.prefix)) throw new Error('invalid private plugin publisher')
    if (owner.ownershipHandoff !== undefined) throw new Error('invalid private plugin publisher')
  } else {
    if (owner.prefix !== undefined && (typeof owner.prefix !== 'string' || !/^[a-z][a-z0-9-]{0,62}-$/.test(owner.prefix))) throw new Error('invalid private plugin publisher')
    if (owner.ownershipHandoff !== undefined) {
      if (!Array.isArray(owner.ownershipHandoff)
        || new Set(owner.ownershipHandoff).size !== owner.ownershipHandoff.length
        || !owner.ownershipHandoff.every(entry => typeof entry === 'string' && /^[a-z][a-z0-9-]{0,127}$/.test(entry) && !nonHandoffableReserved.has(entry))) {
        throw new Error('invalid private plugin publisher')
      }
    }
  }
  return '@' + owner.scope + '/plugins'
}

export function checkedPluginFeed(value: unknown): PluginFeed {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid private plugin feed configuration')
  const raw = value as Record<string, unknown>
  if (typeof raw.registry !== 'string' || !raw.registry.trim()
    || raw.signedRegistry !== undefined && (typeof raw.signedRegistry !== 'string' || !raw.signedRegistry.trim())
    || typeof raw.publicKeyFile !== 'string' || !raw.publicKeyFile.trim()
    || typeof raw.tokenFile !== 'string' || !raw.tokenFile.trim()
    || raw.promotionPublicKeyFile !== undefined && (typeof raw.promotionPublicKeyFile !== 'string' || !raw.promotionPublicKeyFile.trim())
    || raw.authScheme !== undefined && raw.authScheme !== 'Basic' && raw.authScheme !== 'Bearer') {
    throw new Error('invalid private plugin feed configuration')
  }
  try {
    pluginPackageName(raw as unknown as PluginPublisher)
  } catch (error) {
    throw new Error('invalid private plugin feed configuration: ' + (error instanceof Error ? error.message : String(error)))
  }
  return raw as unknown as PluginFeed
}

export function normalizePluginFeeds(input: PluginFeed | PluginFeed[] | undefined): PluginFeed[] {
  if (input === undefined) return []
  return Array.isArray(input) ? input.map(entry => checkedPluginFeed(entry)) : [checkedPluginFeed(input)]
}

export function pluginPackageVersion(componentId: string, version: string) {
  return '0.0.0-r' + sha256(Buffer.from(componentId + '@' + version))
}

export function pluginRelease(owner: PluginPublisher, commit: string, bytes: Buffer): ReleaseManifest {
  const publisher = pluginPackageName(owner)
  const expectedSourceKind: PluginSourceKind = owner.sourceKind ?? 'teams'
  if (!/^[a-f0-9]{40}$/.test(commit) || bytes.length > pluginLimit) throw new Error('invalid private plugin source or size')
  const artifact = JSON.parse(bytes.toString('utf8'))
  const client = artifact.manifest !== undefined
  const manifest = client ? artifact.manifest : artifact
  const componentId = client ? manifest.id : manifest.componentId
  const id = manifest.pluginScope?.id
  const handedOff = typeof componentId === 'string' && typeof id === 'string' && isFeedOwnershipHandedOff(owner, componentId, id)
  const componentAllowed = typeof componentId === 'string' && (!reserved.has(componentId) || handedOff)
  const catalogEntryForScope = typeof id === 'string' ? pluginCatalog.find(entry => entry.id === id) : undefined
  const componentMatchesCatalogScope = catalogEntryForScope !== undefined
    && (catalogEntryForScope.client === componentId || catalogEntryForScope.service === componentId)
  const scopeAllowed = typeof id === 'string' && (
    !reserved.has(id)
    || handedOff && !nonHandoffableReserved.has(id)
      && (owner.ownershipHandoff!.includes(id) || componentId === id || componentId === `${id}-server` || componentMatchesCatalogScope)
  )
  if (manifest.pluginScope?.layer !== 'business' || manifest.sourceKind !== expectedSourceKind || !client && manifest.featureId !== id
    || ![componentId, id].every(key => typeof key === 'string' && (!owner.prefix || key.startsWith(owner.prefix)) && /^[a-z][a-z0-9-]{0,127}$/.test(key))
    || !componentAllowed || !scopeAllowed
    || !(client ? /^[2-6]$/ : /^server-v[1-5]$/).test(manifest.hostApi) || typeof manifest.hostApi !== 'string'
    || typeof manifest.version !== 'string' || valid(manifest.version) !== manifest.version || manifest.version.includes('+')
    || manifest.startup === 'required' || manifest.tools !== undefined
    || !client && manifest.clientInstall !== undefined) throw new Error('unauthorized private plugin identity or contract')
  if (expectedSourceKind === 'third-party') {
    assertThirdPartyManifestAllowed(manifest, owner.prefix, componentId, id)
  }
  const release: ReleaseManifest = {
    componentId, version: manifest.version, type: 'feature', hostApi: manifest.hostApi, sourceKind: expectedSourceKind,
    businessScope: { id, role: client ? 'client' : 'server', owner: owner.repository },
    dependencies: checkedDependencyDeclarations(manifest.dependencies, componentId),
    ...(manifest.uiApi === undefined ? {} : { uiApi: manifest.uiApi }),
    ...(manifest.startup === undefined ? {} : { startup: manifest.startup }),
    ...(manifest.runtimePlatform === undefined ? {} : { runtimePlatform: manifest.runtimePlatform }),
    ...(client && expectedSourceKind === 'teams' && manifest.clientInstall !== undefined ? { clientInstall: checkedClientInstallPolicy(manifest.clientInstall) } : {}),
    source: { ref: owner.repository, commit }, publisher, artifact: 'artifact.json', sha256: sha256(bytes), size: bytes.length,
  }
  checkPluginReleaseMetadata(manifest, release)
  return release
}

export function pluginPayload(owner: PluginPublisher, commit: string, release: ReleaseManifest, mainRegistry?: string) {
  return JSON.stringify({ schemaVersion: 1, repository: owner.repository, name: pluginPackageName(owner), commit,
    version: pluginPackageVersion(release.componentId, release.version), sha256: release.sha256, ...(mainRegistry ? { channel: 'main', registry: mainRegistry } : {}) })
}

function verifiedClaim(publicKey: string, record: PluginPublication) {
  const key = createPublicKey(publicKey)
  if (key.asymmetricKeyType !== 'ed25519' || typeof record?.payload !== 'string' || typeof record.signature !== 'string'
    || !verify(null, Buffer.from(record.payload), key, Buffer.from(record.signature, 'base64'))) throw new Error('invalid private plugin publication signature')
  return JSON.parse(record.payload)
}

export function verifyPluginPromotion(publicKey: string, record: PluginPublication, publication: string) {
  const claim = verifiedClaim(publicKey, record)
  const evidence = typeof claim.evidence === 'string' && URL.parse(claim.evidence)
  if (claim.schemaVersion !== 1 || claim.channel !== 'prod' || claim.publication !== publication
    || !/^[a-f0-9]{64}$/.test(claim.deploymentId) || !/^[a-f0-9]{64}$/.test(claim.planId)
    || !/^[1-9][0-9]*$/.test(claim.runId) || !/^[1-9][0-9]*$/.test(claim.confirmedBy)
    || !Number.isFinite(Date.parse(claim.confirmedAt)) || !evidence || evidence.protocol !== 'https:' || evidence.username || evidence.password) {
    throw new Error('invalid private plugin MAIN confirmation')
  }
}

export function verifyPluginPublication(owner: PluginPublisher, publicKey: string, version: string, record: PluginPublication, mainRegistry?: string) {
  const claim = verifiedClaim(publicKey, record)
  if (claim.schemaVersion !== 1 || claim.name !== pluginPackageName(owner) || claim.repository !== owner.repository || claim.version !== version
    || claim.channel !== (mainRegistry ? 'main' : undefined) || claim.registry !== mainRegistry
    || !/^[a-f0-9]{40}$/.test(claim.commit) || !/^[a-f0-9]{64}$/.test(claim.sha256)) throw new Error('private plugin publication identity mismatch')
  return { commit: String(claim.commit), digest: String(claim.sha256) }
}

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { checkPluginReleaseMetadata } from '../../../../../engineering/release/contracts/plugin-release-validation.js'
import type { ServerArtifact } from '../../contracts/server-artifact.js'
import { checkedObjectStorageDeclaration } from '../../../../../framework/shared/plugin-validation/object-storage.js'
import { checkedDependencyInitialization } from '../../../../../framework/shared/plugin-validation/dependency-initialization.js'
import { checkedApiTokenDelegationDeclarations, checkedApiTokenScopeDeclarations } from '../../../../../framework/shared/plugin-contracts/api-tokens.js'
import { checkedPluginExtensionsDeclaration, checkThirdPartyExtensionsDeclaration } from '../../../../../framework/shared/plugin-contracts/extensions.js'
import { isDeepStrictEqual } from 'node:util'

const name = /^[a-z0-9][a-z0-9-]{0,127}$/
const file = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const THIRD_PARTY_PRIVILEGED_FIELDS = [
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

function thirdPartySchemaPrefix(componentId: string, scopeId?: string): string | undefined {
  const candidates = [scopeId, componentId].filter((value): value is string => typeof value === 'string' && value.length > 0)
  let resolved: string | undefined
  for (const candidate of candidates) {
    const dash = candidate.indexOf('-')
    if (dash <= 0) return undefined
    const prefix = `${candidate.slice(0, dash)}_`
    if (resolved !== undefined && resolved !== prefix) return undefined
    resolved = prefix
  }
  return resolved
}

export function canonicalServerReleaseMetadata(release: ReleaseManifest): ReleaseManifest {
  return JSON.parse(JSON.stringify({ ...release,
    type: release.type === undefined ? 'feature' : release.type,
    dependencies: release.dependencies === undefined ? [] : release.dependencies,
  })) as ReleaseManifest
}

function checkedArtifact(bytes: Buffer, release: ReleaseManifest): ServerArtifact {
  if (!name.test(release.componentId) || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(release.version)) throw new Error('invalid server release identity')
  if (sha256(bytes) !== release.sha256.toLowerCase()) throw new Error('server artifact sha256 mismatch')
  const artifact = JSON.parse(bytes.toString('utf8')) as ServerArtifact
  if (!artifact || artifact.componentId !== release.componentId || artifact.version !== release.version || !['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(artifact.hostApi) || artifact.hostApi !== release.hostApi
    || !name.test(artifact.featureId) || !file.test(artifact.entry) || !file.test(artifact.contract)
    || !artifact.files || typeof artifact.files !== 'object' || Array.isArray(artifact.files)
    || !Object.hasOwn(artifact.files, artifact.entry) || !Object.hasOwn(artifact.files, artifact.contract)
    || Object.entries(artifact.files).some(([key, value]) => !file.test(key) || typeof value !== 'string')) throw new Error('invalid server bundle artifact')
  return artifact
}

function archivedDependencies(value: unknown): unknown {
  if (value === undefined) return []
  if (!Array.isArray(value)) return value
  return value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    return { ...item,
      ...(Array.isArray(item.actions) ? { actions: item.actions.toSorted() } : {}),
      ...(Array.isArray(item.initializationActions) ? { initializationActions: item.initializationActions.toSorted() } : {}),
    }
  }).toSorted((a, b) => String(a?.componentId).localeCompare(String(b?.componentId)))
}

export function checkedServerArchive(release: ReleaseManifest, bytes: Buffer): ServerArtifact {
  const artifact = checkedArtifact(bytes, release), metadata = artifact as ServerArtifact & { uiApi?: unknown; startup?: unknown; runtimePlatform?: unknown }
  if (!isDeepStrictEqual(archivedDependencies(artifact.dependencies), archivedDependencies(release.dependencies))) throw new Error('server archive dependencies differ from release metadata')
  for (const field of ['sourceKind', 'runtimePlatform', 'startup'] as const) {
    if (!isDeepStrictEqual(metadata[field], release[field])) throw new Error(`server archive ${field} differs from release metadata`)
  }
  if ((release.uiApi !== undefined || Number(metadata.uiApi) >= 5) && metadata.uiApi !== release.uiApi) throw new Error('server archive UI API differs from release metadata')
  if (!isDeepStrictEqual(artifact.tools ?? [], release.tools ?? [])) throw new Error('server archive tools differ from release metadata')
  return artifact
}

export function checkedServerRelease(release: ReleaseManifest, bytes: Buffer, checkedPluginSchema: (schema: string) => unknown): ServerArtifact {
  const artifact = checkedArtifact(bytes, release)
  const isThirdParty = artifact.sourceKind === 'third-party' || release.sourceKind === 'third-party'
  if (isThirdParty) {
    const raw = artifact as unknown as Record<string, unknown>
    if (raw.startup === 'required' || release.startup === 'required') {
      throw new Error('third-party server plugin must not declare startup: required')
    }
    for (const field of THIRD_PARTY_PRIVILEGED_FIELDS) {
      if (raw[field] !== undefined) {
        throw new Error(`third-party server plugin must not declare privileged field '${field}'`)
      }
    }
  }
  if (artifact.database !== undefined) {
    if (!['server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(artifact.hostApi) || !artifact.database || typeof artifact.database.schema !== 'string') throw new Error('invalid server bundle artifact database declaration')
    checkedPluginSchema(artifact.database.schema)
    if (isThirdParty) {
      const schemaPrefix = thirdPartySchemaPrefix(artifact.componentId, artifact.pluginScope?.id)
      if (!schemaPrefix || !artifact.database.schema.startsWith(schemaPrefix) || artifact.database.schema.length <= schemaPrefix.length) {
        throw new Error(`third-party server plugin database.schema '${artifact.database.schema}' must carry its vendor prefix`)
      }
    }
  }
  if (artifact.objectStorage !== undefined) {
    if (!['server-v3', 'server-v4', 'server-v5'].includes(artifact.hostApi)) throw new Error('object storage requires server-v3')
    checkedObjectStorageDeclaration(artifact.objectStorage)
  }
  if (artifact.backgroundJobs !== undefined) {
    const declaration = artifact.backgroundJobs
    if (artifact.hostApi !== 'server-v5' || !declaration || typeof declaration !== 'object' || Array.isArray(declaration) || Object.keys(declaration).sort().join(',') !== 'cancelAction,retryAction,startAction,statusAction' || [declaration.startAction, declaration.statusAction, declaration.cancelAction, declaration.retryAction].some(action => typeof action !== 'string' || !/^[a-z][a-z0-9.-]{0,127}$/.test(action)) || new Set(Object.values(declaration)).size !== 4) throw new Error('invalid background job declaration')
  }
  if (artifact.github !== undefined) {
    const github = artifact.github as { webhook?: unknown; patEncryption?: unknown; optional?: unknown }
    if (!['server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(artifact.hostApi)) throw new Error('invalid server bundle artifact github declaration')
    if (!github || typeof github !== 'object' || Array.isArray(github) || Object.keys(github).some(key => !['webhook', 'patEncryption', 'optional'].includes(key))
      || typeof github.webhook !== 'boolean' || typeof github.patEncryption !== 'boolean' || (!github.webhook && !github.patEncryption)
      || github.optional !== undefined && github.optional !== true) {
      throw new Error('invalid server bundle artifact github declaration')
    }
  }
  if (artifact.scm !== undefined) {
    if (artifact.hostApi !== 'server-v5') throw new Error('invalid server bundle artifact scm declaration')
    const scm = artifact.scm as { providers?: unknown }
    if (!scm || typeof scm !== 'object' || Array.isArray(scm) || Object.keys(scm).some(key => key !== 'providers')
      || !scm.providers || typeof scm.providers !== 'object' || Array.isArray(scm.providers)
      || Object.keys(scm.providers).length === 0) throw new Error('invalid server bundle artifact scm declaration')
    for (const [provider, declaration] of Object.entries(scm.providers as Record<string, unknown>)) {
      const entry = declaration as { webhook?: unknown; patEncryption?: unknown; optional?: unknown } | null
      if (!['github', 'codehub', 'gitcode'].includes(provider) || !entry || typeof entry !== 'object' || Array.isArray(entry)
        || Object.keys(entry).some(key => !['webhook', 'patEncryption', 'optional'].includes(key))
        || typeof entry.webhook !== 'boolean' || typeof entry.patEncryption !== 'boolean' || (!entry.webhook && !entry.patEncryption)
        || entry.optional !== undefined && entry.optional !== true) {
        throw new Error('invalid server bundle artifact scm declaration')
      }
    }
  }
  if (artifact.apiTokenScopes !== undefined) {
    if (!['server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(artifact.hostApi)) throw new Error('invalid server bundle artifact apiTokenScopes declaration')
    checkedApiTokenScopeDeclarations(
      artifact.apiTokenScopes,
      isThirdParty ? { sourceKind: 'third-party', componentId: artifact.componentId, scopeId: artifact.pluginScope?.id } : undefined,
    )
  }
  if (artifact.apiTokenDelegations !== undefined) {
    if (!['server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(artifact.hostApi)) throw new Error('invalid server bundle artifact apiTokenDelegations declaration')
    const delegations = checkedApiTokenDelegationDeclarations(artifact.apiTokenDelegations)
    if (isThirdParty && delegations.length > 0) {
      throw new Error('third-party plugin must not declare apiTokenDelegations')
    }
  }
  if (artifact.extensions !== undefined) {
    const extensions = checkedPluginExtensionsDeclaration(artifact.extensions)
    if (isThirdParty) {
      checkThirdPartyExtensionsDeclaration(extensions, {
        componentId: artifact.componentId,
        scopeId: artifact.pluginScope?.id,
      })
    }
  }
  checkPluginReleaseMetadata(artifact, release)
  checkedDependencyInitialization(artifact)
  return artifact
}

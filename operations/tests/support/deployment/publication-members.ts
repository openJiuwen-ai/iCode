// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import type { ReleaseCatalogSnapshot } from '../../../../engineering/release/contracts/catalog.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { assertFrozenReleaseMember, checkedReleaseCombination } from '../../../../engineering/release/src/release-combination.js'

export function frozenPublicationRelease(catalog: ReleaseCatalogSnapshot, combinationId: string, componentId: string): ReleaseManifest {
  const combination = checkedReleaseCombination(catalog.combinations[combinationId])
  if (combination.id !== combinationId) throw new Error('acceptance combination identity differs from its catalog key')
  const member = combination.members.find(item => item.componentId === componentId)
  if (!member) throw new Error(`acceptance combination has no ${componentId} member`)
  const release = catalog.releases[componentId]?.[member.version] as ReleaseManifest | undefined
  if (!release?.npmArtifact) throw new Error(`acceptance combination release is unavailable: ${componentId}@${member.version}`)
  assertFrozenReleaseMember(release, member)
  return release
}

export function assertServerInstallationIdentity(release: ReleaseManifest, input: unknown): void {
  const metadata = input as { schemaVersion?: number; version?: string; materialsSha256?: string;
    runtime?: { version: string; sha256: string }; initialization?: string[]; hosts?: Record<string, { version?: string }> } | null
  const installation = release.serverInstallation
  if (release.componentId !== 'server-install' || !installation || !metadata || metadata.schemaVersion !== 2
    || metadata.version !== release.version || metadata.materialsSha256 !== installation.materialsSha256
    || !isDeepStrictEqual(metadata.runtime, installation.runtime) || !Array.isArray(metadata.initialization)
    || !isDeepStrictEqual([...metadata.initialization].sort(), Object.keys(installation.components).sort())
    || ['control', 'business'].some(role => !installation.components[`${role}-host`]
      || metadata.hosts?.[role]?.version !== installation.components[`${role}-host`])) {
    throw new Error('server installation payload differs from its frozen publication member')
  }
}

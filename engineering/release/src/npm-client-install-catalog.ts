// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseCatalogSnapshot } from '../contracts/catalog.js'
import type { ClientInstallCatalog } from '../contracts/client-install-catalog.js'
import type { ReleaseManifest } from '../contracts/releases.js'
import type { NpmArtifactRef } from '../contracts/artifacts.js'
import { checkedNpmArtifactRef } from './npm-artifacts.js'
import { isClientInstallMaterial } from '../contracts/client-platform.js'

const isTrustedTeamsFeedRelease = (release: ReleaseManifest): boolean =>
  release.sourceKind === 'teams'
  && typeof release.publisher === 'string'
  && /^@teams-private-[a-z0-9][a-z0-9-]{0,63}\/plugins$/.test(release.publisher)

export function npmClientInstallCatalog(snapshot: ReleaseCatalogSnapshot): ClientInstallCatalog {
  const artifacts: ClientInstallCatalog['artifacts'] = {}
  const include = (raw: unknown, allowVerifiedFeed = false) => {
    const value = raw as { sha256?: string; size?: number; npmArtifact?: NpmArtifactRef }
    if (!value || (!allowVerifiedFeed && !value.npmArtifact) || !/^[a-f0-9]{64}$/.test(value.sha256 ?? '') || !Number.isSafeInteger(value.size) || value.size! <= 0) throw new Error('invalid npm installation proof')
    if (value.npmArtifact) checkedNpmArtifactRef(value.npmArtifact)
    const digest = value.sha256!
    if (artifacts[digest] && artifacts[digest].size !== value.size) throw new Error('inconsistent npm installation artifact size')
    artifacts[digest] = { size: value.size! }
  }
  for (const versions of Object.values(snapshot.releases)) for (const raw of Object.values(versions)) {
    const release = raw as ReleaseManifest
    const trustedTeamsFeed = isTrustedTeamsFeedRelease(release)
    if ((release.publisher === 'icode-teams-official' || trustedTeamsFeed) && isClientInstallMaterial(release)) include(release, trustedTeamsFeed)
  }
  for (const raw of Object.values(snapshot.bootstrap)) {
    const bootstrap = raw as { platforms: Record<string, { files: Record<string, unknown> }> }
    if (!bootstrap || !bootstrap.platforms) throw new Error('invalid npm bootstrap platforms')
    for (const platform of Object.values(bootstrap.platforms)) for (const file of Object.values(platform.files)) include(file)
  }
  return { artifacts, runtimes: [] }
}

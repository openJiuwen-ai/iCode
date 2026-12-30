// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { clientUpdateProtocolComponentIds,type ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'

export const clientUpdateDownloadBudget = Object.freeze({ maximumArtifactBytes: 100 * 1024 * 1024, maximumTargetBytes: 512 * 1024 * 1024, maximumReleases: 1000 })

export function clientUpdateReleaseBudgetError(releases: readonly ReleaseManifest[]): string | undefined {
  if (!Array.isArray(releases) || !releases.length || releases.length > clientUpdateDownloadBudget.maximumReleases) return 'client update release count exceeds the supported budget or is empty'
  let total = 0
  for (const release of releases) {
    if (!release || !Number.isSafeInteger(release.size) || release.size! < 1) return 'client update artifact requires a positive safe-integer size'
    if (release.size! > clientUpdateDownloadBudget.maximumArtifactBytes) return 'client update artifact exceeds the 100 MiB download budget'
    total += release.size!
    if (total > clientUpdateDownloadBudget.maximumTargetBytes) return 'client update target exceeds the 512 MiB download budget'
  }
}

export function clientUpdateReleaseError(releases: readonly ReleaseManifest[]): string | undefined {
  const budgetError = clientUpdateReleaseBudgetError(releases)
  if (budgetError) return budgetError
  const unsupported = releases.find(release => clientUpdateProtocolComponentIds.some(id => id === release.componentId) && release.clientUpdateProtocol !== 1)
  if (unsupported) return `target ${unsupported.componentId} does not support client update protocol 1 handoff and restart; bootstrap or select a capable release`
}

export class ClientDownloadInterruptedError extends Error {
  readonly code = 'CLIENT_DOWNLOAD_INTERRUPTED'
}

export class ClientDownloadCapabilityError extends Error {
  readonly code = 'CLIENT_DOWNLOAD_CAPABILITY_EXPIRED'
}

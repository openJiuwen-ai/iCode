// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseManifest } from '../contracts/releases.js'
import { releaseSnapshotBytes } from './release-combination.js'
import { sha256 } from './releases.js'

export function checkedFrozenRelease(release: ReleaseManifest): void {
  const identity = `${release.componentId}@${release.version}`
  const reference = release.npmArtifact
  if (reference?.releaseFormat !== 2) throw new Error(`release action required: ${identity} is not frozen release format 2; publish a complete baseline in an empty format-2 registry`)
  if (['server-install', 'server-runtime', 'server-deployment'].includes(release.componentId)) return
  const description = releaseSnapshotBytes(release)
  if (reference.description?.sha256 !== sha256(description) || reference.description.size !== description.length) {
    throw new Error(`release action required: ${identity} has no matching frozen release.json digest and size`)
  }
}

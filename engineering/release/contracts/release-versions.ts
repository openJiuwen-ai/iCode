// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { compareReleaseVersions } from '../registry/plugins/verdaccio-teams-publish-guard/contracts/release-versions.cjs'
export { compareReleaseVersions }

export function isReleaseVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)
}

export function releaseVersionsBrowserScript(): string {
  return `const compareReleaseVersions=${compareReleaseVersions.toString()};`
}

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { InstallArtifact, ReinstallComponent } from '../contracts/install-plan.js'
export type { InstallArtifact, ClientInstallPlan, ReinstallComponent } from '../contracts/install-plan.js'
import { checkedCatalogDependencyDeclarations } from '../../../shared/plugin-validation/declarations.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { clientInstallSupportsPlatform } from '../../../../engineering/release/contracts/client-install.js'
import { checkedArtifactDownloadUrl } from '../../../../engineering/release/src/artifact-archive.js'
import { compareReleaseVersions } from '../../../../engineering/release/contracts/release-versions.js'
import { checkReleaseUiMetadata } from '../../../../engineering/release/contracts/ui-api.js'
import { checkReleaseClientHostContracts } from '../../../../engineering/release/contracts/client-host-contracts.js'

export function releaseInstallArtifact(release: ReleaseManifest): InstallArtifact {
  if (!['platform', 'feature', 'skill'].includes(release.type ?? '') || !release.publisher || !release.hostApi) throw new Error('invalid install release')
  const { artifact, ...metadata } = release
  return checkedInstallArtifact({ ...metadata, type: release.type as 'platform' | 'feature' | 'skill',
    dependencies: release.dependencies ?? [], url: artifact, size: release.size! })
}

export function installArtifactRelease(artifact: InstallArtifact): ReleaseManifest {
  checkedInstallArtifact(artifact)
  if (artifact.type === 'runtime' || !artifact.publisher || !artifact.hostApi) throw new Error('install artifact has no release metadata')
  const { url, ...metadata } = artifact
  return { ...metadata, type: artifact.type, publisher: artifact.publisher, hostApi: artifact.hostApi, artifact: url }
}
export function checkedInstallArtifact(artifact: InstallArtifact): InstallArtifact {
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(artifact.componentId) || !['platform', 'feature', 'skill', 'runtime'].includes(artifact.type)
    || !Number.isSafeInteger(artifact.size) || artifact.size <= 0 || !/^[a-f0-9]{64}$/.test(artifact.sha256)
    || !Array.isArray(artifact.dependencies)
    || artifact.sourceKind !== undefined && !['teams', 'third-party'].includes(artifact.sourceKind)
    || artifact.runtimePlatform !== undefined && (typeof artifact.runtimePlatform !== 'string' || !/^(darwin|linux|win32)-(arm64|x64)$/.test(artifact.runtimePlatform))) throw new Error('invalid install artifact')
  if (artifact.type === 'skill' && (artifact.hostApi !== 'skill-v1' || artifact.publisher !== 'icode-teams-official')) throw new Error('invalid install Skill release')
  if (artifact.type === 'feature' && (typeof artifact.publisher !== 'string' || !artifact.publisher || typeof artifact.hostApi !== 'string' || !artifact.hostApi)) throw new Error('install artifact has no release metadata')
  if (artifact.hostApi === '6' && artifact.sourceKind === undefined) throw new Error('host API 6 requires plugin source kind')
  checkedCatalogDependencyDeclarations(artifact.dependencies, artifact.componentId)
  checkReleaseUiMetadata(artifact)
  checkReleaseClientHostContracts(artifact)
  compareReleaseVersions(artifact.version, artifact.version)
  checkedArtifactDownloadUrl(artifact.url)
  return artifact
}

export function checkedReinstallComponents(installed: ReinstallComponent[]): ReinstallComponent[] {
  if (!Array.isArray(installed) || installed.length > 256) throw new Error('invalid reinstall inventory')
  if (new Set(installed.map(item => item?.componentId)).size !== installed.length) throw new Error('duplicate reinstall component')
  for (const item of installed) {
    if (!item || !/^[a-z0-9][a-z0-9-]*$/.test(item.componentId) || typeof item.enabled !== 'boolean' || !Array.isArray(item.dependencies)) throw new Error('invalid reinstall component')
    compareReleaseVersions(item.version, item.version)
    checkedCatalogDependencyDeclarations(item.dependencies, item.componentId)
    checkReleaseUiMetadata(item)
  }
  return installed
}

export function clientReleaseSupportsPlatform(release: ReleaseManifest, platform: string): boolean {
  if (release.runtimePlatform && release.runtimePlatform !== platform && !release.runtimePlatform.startsWith(`${platform}-`)) return false
  return release.clientInstall === undefined || clientInstallSupportsPlatform(release.clientInstall, platform)
}

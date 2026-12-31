// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BundleManifest } from '../../../shared/plugin-contracts/bundle-manifest.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'
import type { ComponentInstallation } from '../../../shared/component-contracts/component-state.js'
import type { ComponentOperationIntent, ComponentOperationRecord } from '../../../shared/installation-contracts/installation-state.js'
import type { InstalledBundle, PreparedBundleRelease } from '../../../shared/installation-contracts/bundle-installation.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'

type ManifestValidator = (value: FeatureBundleManifest) => BundleManifest
type ConfirmedRelease = Pick<ReleaseManifest, 'componentId' | 'version' | 'hostApi' | 'dependencies' | 'sha256'>

export interface NativeBundleArchive {
  directory(digest: string): string
  sourceArtifact(sha: string): string
  readArtifactFile(file: string, limit: number): Promise<Buffer>
  archive(manifest: BundleManifest, path: string, market?: boolean): Promise<string>
  verifyPreparedRelease(revision: PreparedBundleRelease, release: ConfirmedRelease, checkedManifest: ManifestValidator): Promise<void>
}

export interface NativeInventoryRestoration {
  artifactRoot: string
  archive: NativeBundleArchive
  checkedManifest: ManifestValidator
  migrated(snapshot: ReadonlyMap<string, InstalledBundle>): void
}

export interface NativeBundleInventory {
  readonly inventory: ReadonlyMap<string, InstalledBundle>
  readonly operations: ReadonlyMap<string, ComponentOperationRecord>
  waitForCommits(): Promise<void>
  readRestoration(input: NativeInventoryRestoration, legacyFile?: string): Promise<{ snapshot: Map<string, InstalledBundle>; operations: Map<string, ComponentOperationRecord> } | undefined>
  adoptRestored(inventory: Map<string, InstalledBundle>, operations: Map<string, ComponentOperationRecord>): void
  replaceSnapshot(snapshot: Map<string, InstalledBundle>): Promise<void>
  commit(id: string, candidate: InstalledBundle | undefined, operation?: ComponentOperationRecord): Promise<void>
  installationOf(entry: InstalledBundle | undefined): ComponentInstallation | null
  saveOperation(operation: ComponentOperationRecord): Promise<void>
}

export interface NativeReleasePreparation {
  checkedSource(release: ReleaseManifest, artifactBytes?: Buffer): { url: URL; supplied?: Buffer }
  prepare(release: ReleaseManifest, url: URL, supplied: Buffer | undefined, signal: AbortSignal | undefined, event: (phase: string) => void): Promise<PreparedBundleRelease>
}

export interface ClientInstallationServices {
  readonly artifactRoot?: string
  readonly inventoryFile?: string
  readonly inventory: NativeBundleInventory
  readonly archive: NativeBundleArchive
  releasePreparation(checkedManifest: ManifestValidator): NativeReleasePreparation
  rejected(message: string): Error
  operations: {
    check(intent: ComponentOperationIntent): void
    same(left: ComponentOperationIntent, right: ComponentOperationIntent): boolean
    restoration(intent: ComponentOperationIntent, original: ComponentOperationRecord | undefined, current: ComponentInstallation | null): void
    sameInstallation(left: ComponentInstallation | null, right: ComponentInstallation | null): boolean
  }
}

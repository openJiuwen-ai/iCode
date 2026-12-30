// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ExtensionContributions, ExtensionManifest } from '../../shared/extension-contracts/extension-manifest.js'
import type { BundleManifest } from '../../../shared/plugin-contracts/bundle-manifest.js'
import type { ExtensionState } from './extension-state.js'

export interface InstalledExtension {
  manifest: ExtensionManifest
  source: string
  entry?: string
  origin: string
  enabled: boolean
  health: ExtensionState['health']
  lastError?: string
  lifecycle?: 'installed' | 'active' | 'shown' | 'hidden' | 'unloaded'
  files?: Record<string, string>
  artifact?: { path: string, sha256: string }
  native?: { manifest: BundleManifest, artifactPath: string }
}

export interface ExtensionView extends ExtensionState {
  entry?: string
  uiApi?: ExtensionManifest['uiApi']
  contributions: ExtensionContributions
  lifecycle?: InstalledExtension['lifecycle']
}

export interface CustomExtensionRuntime {
  refresh(): void
  view(id: string): ExtensionView
  readonly nativePersistent: boolean
  nativeLoaded(id: string): boolean
  enableNative(id: string): Promise<unknown>
  applyNative(manifest: BundleManifest, artifactPath: string): Promise<unknown>
  disableNative(id: string): Promise<unknown>
}

export interface CustomExtensionInstallation {
  restore(): Promise<void>
  read(id: string): Readonly<InstalledExtension> | undefined
  entries(): Iterable<readonly [string, Readonly<InstalledExtension>]>
  values(): Iterable<Readonly<InstalledExtension>>
  projectNative(id: string, entry: InstalledExtension): void
  dropNative(id: string): void
  install(input: unknown): Promise<ExtensionView>
  enable(id: string): Promise<ExtensionView>
  disable(id: string): Promise<ExtensionView>
  setLifecycle(id: string, lifecycle: 'shown' | 'hidden'): Promise<ExtensionView>
  checkUpdate(id: string): Promise<{ extension: ExtensionView; update: { available: boolean; version?: string } }>
  update(id: string): Promise<ExtensionView>
}

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { NpmArtifactRef } from './artifacts.js'

export interface NpmExportFile { npmArtifact: NpmArtifactRef; filename: string; sha256: string; size: number; descriptionSha256?: string; descriptionSize?: number }
export interface NpmToolExportFile { npmArtifact: NpmArtifactRef; tarball: string; sha256: string }

export interface ArtifactDelivery {
  readonly signedDownloadsAvailable: boolean
  readonly toolArchiveConfigured: boolean
  signArtifactUrl(digest: string): string
  npmExport(proof: NpmExportFile): Promise<{ file: string; url: string; digest: string }>
  npmDownload(digest: string, publicOnly: boolean): Promise<{ file: string; url: string; digest: string }>
  archiveArtifact(source: string, expectedDigest?: string): Promise<{ file?: string; url: string; digest: string }>
  exportTool(proof: NpmToolExportFile): Promise<string>
}

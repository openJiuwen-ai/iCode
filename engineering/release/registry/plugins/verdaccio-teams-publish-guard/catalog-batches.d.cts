// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { NpmArtifactRef } from '../../../contracts/artifacts.js'
import type { ReleaseCatalogSnapshot } from '../../../contracts/catalog.js'
import type { CatalogTreeOptions, CatalogTreePointer } from './catalog-tree.cjs'
export interface CatalogFact { path: string[]; value: unknown }
export interface CatalogCommitPointer { id: string; generation: number; reference: NpmArtifactRef }
export interface CatalogCommit {
  schemaVersion: 4
  generation: number
  combinationCount: number
  migration?: { version: string; revision: string }
  previous: CatalogCommitPointer | null
  root: CatalogTreePointer | null
  current: Record<string, string[]>
  changes: Array<{ path: string[]; valueSha256: string }>
}
export function catalogFactKey(path: string[]): string
export function catalogFacts(catalog: ReleaseCatalogSnapshot): CatalogFact[]
export function checkedCatalogCommitPointer(pointer: unknown): CatalogCommitPointer
export function checkedCatalogCommit(pointer: CatalogCommitPointer, bytes: Buffer): CatalogCommit
export function readCatalogProjection(commit: CatalogCommit, revision: string,
  load: (id: string, reference: NpmArtifactRef) => Promise<Buffer>, requested?: string[][], options?: CatalogTreeOptions): Promise<ReleaseCatalogSnapshot>

export function readComponentHistoryPage(commit: CatalogCommit, revision: string, componentId: string,
  load: (id: string, reference: NpmArtifactRef) => Promise<Buffer>, options: { limit: number; before?: number }):
  Promise<{ catalog: ReleaseCatalogSnapshot; nextBefore?: number }>

export function readCatalogSelection(revision: string, read: (path: string[]) => Promise<unknown>,
  current?: string[][], requested?: string[][]): Promise<ReleaseCatalogSnapshot>

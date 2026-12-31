// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { NpmArtifactRef } from '../../../contracts/artifacts.js'
import type { CatalogCommit, CatalogCommitPointer, CatalogFact } from './catalog-batches.cjs'
import type { CatalogTreePointer } from './catalog-tree.cjs'
export function transitionCatalog(input: {
  previous?: CatalogCommit; pointer?: CatalogCommitPointer; changes: CatalogFact[]
  load: (id: string, reference: NpmArtifactRef) => Promise<Buffer>
  save: (id: string, bytes: Buffer) => Promise<NpmArtifactRef>
}): Promise<{ root: CatalogTreePointer | null; current: Record<string, string[]>; changes: CatalogFact[]; combinationCount: number }>

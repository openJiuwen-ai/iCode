// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface CatalogTreePointer { id: string; reference: import('../../../contracts/artifacts.js').NpmArtifactRef }
export interface CatalogTreeOptions { maxActiveLoads?: number }
export function catalogTree(load: (id: string, reference: CatalogTreePointer['reference']) => Promise<Buffer>,
  save?: (id: string, bytes: Buffer) => Promise<CatalogTreePointer['reference']>,
  options?: CatalogTreeOptions): {
    get(root: CatalogTreePointer | null, key: string): Promise<unknown | undefined>
    putMany(root: CatalogTreePointer | null, entries: Array<{ key: string; value: unknown }>, options?: { replaceKeys: Set<string> }): Promise<CatalogTreePointer | null>
    put(root: CatalogTreePointer | null, key: string, value: unknown): Promise<CatalogTreePointer>
  }
export function catalogTreeKey(path: string[]): string

export function catalogArchiveReader(load: (id: string, reference: CatalogTreePointer['reference']) => Promise<Buffer>):
  (id: string, reference: CatalogTreePointer['reference']) => Promise<Buffer>

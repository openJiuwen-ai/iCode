// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CatalogCommitPointer } from './catalog-batches.cjs'
export function catalogResponse(response: Response): Promise<unknown>
export function discoverCatalogHead(registry: string, token?: string, options?: { contractVerified?: boolean }): Promise<CatalogCommitPointer | undefined>
export function inspectCatalogStorage(registry: string, token?: string, options?: { contractVerified?: boolean }): Promise<{ schemaVersion: 1; storage: 'legacy' | 'batches-v1'; head: CatalogCommitPointer | null }>

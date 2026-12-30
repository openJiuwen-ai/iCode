// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface CatalogRecordIndex {
  schemaVersion: 3
  generation: number
  previousRevision?: string
  catalog: any
  archives: Record<string, any>
}
export function hydrateCatalogRecords(payload: CatalogRecordIndex, load: (id: string, reference: any) => Promise<Buffer>): Promise<any>
export function checkedCatalogRecordIndex(payload: CatalogRecordIndex): unknown

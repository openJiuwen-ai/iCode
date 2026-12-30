// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface InstalledToolState {
  name: string
  version: string
  platform: string
  sha256: string
  entry: string
  installedAt: string
}

export interface ToolInventory {
  checkScope: 'entry-presence'
  installed: InstalledToolInventoryEntry[]
  cached: CachedToolPayload[]
  issues: ToolInventoryIssue[]
}

export interface InstalledToolInventoryEntry {
  componentId: string
  componentVersion: string
  host: 'service'
  active: boolean
  name: string
  version: string
  platform: string
  sha256: string
  entry: string
  installedAt: string
  checks: { entryPresent: boolean }
}

export interface CachedToolPayload {
  sha256: string
  sizeBytes: number
  cachedAt: string
  installedReferences: number
}

export interface ToolInventoryIssue {
  kind: 'receipt-unreadable' | 'entry-check-failed' | 'cache-unreadable'
  componentId?: string
  componentVersion?: string
  sha256?: string
  message: string
}

export interface ServerToolInventoryReport extends ToolInventory {
  service: { componentId: 'business-host'; version: string; sha256: string }
}

export interface ToolPayloadRef {
  name: string
  version: string
  platform: string
  sha256: string
}

export interface ToolReceipt {
  name: string
  version: string
  platform: string
  sha256: string
  entry: string
  installedAt: string
  componentId?: string
  componentVersion?: string
  host?: 'service'
}

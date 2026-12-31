// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface UpgradeInspection {
  state: 'ready' | 'upgrade' | 'pending'
  stage?: 'v1-v2' | 'handoff' | 'v2-v3'
  dataDir: string
  planKey?: string
  backupDir?: string
  cards?: number
  applications?: number
  sampled?: Array<{ id: string; name: string; directory: string; files: number }>
  files?: string[]
}
export interface UpgradeOptions {
  stopped?: boolean
  acquireLock?: (path: string) => Promise<() => Promise<void>>
  afterWrite?: (path: string) => void | Promise<void>
}
export interface UpgradeResult { state: 'ready' | 'upgraded' | 'rolled-back'; dataDir: string; backupDir?: string }
export function inspectUpgrade(dataDir: string): Promise<UpgradeInspection>
export function applyUpgrade(dataDir: string, planKey: string | undefined, options?: UpgradeOptions): Promise<UpgradeResult>
export function recoverUpgrade(backupDir: string, rollback: boolean, options?: UpgradeOptions): Promise<UpgradeResult>

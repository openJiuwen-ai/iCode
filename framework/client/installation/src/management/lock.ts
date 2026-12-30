// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { acquireFileLock } from '../../../../shared/file-lock/file-lock.js'
import { observeLocal } from '../../../../../observability/telemetry/src/observe-local.js'

export async function acquireManagementLock(root: string, waitMs?: number): Promise<() => Promise<void>> {
  const attributes = { 'lease.id': randomUUID() }
  const release = await observeLocal(root, 'client.management.lock.acquire', attributes,
    () => acquireFileLock(join(root, 'client-management.lock'), { waitMs }))
  return () => observeLocal(root, 'client.management.lock.release', attributes, release)
}

export async function acquireStartupCommandLock(root: string) {
  return acquireFileLock(join(root, 'client-startup.lock'), { waitMs: 60_000 })
}

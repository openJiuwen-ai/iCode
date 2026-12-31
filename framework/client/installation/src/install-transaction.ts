// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { installationOwner } from '../../updates/src/installation-state.js'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'

export async function installTransactionActive(root?: string): Promise<boolean> {
  if (!root) return false
  try {
    if (!(await lstat(join(root, 'base-install.pending'))).isFile()) throw new Error('invalid client installation transaction marker')
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Boolean(await installationOwner(root))
    throw error
  }
}

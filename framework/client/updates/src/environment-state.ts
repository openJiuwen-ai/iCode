// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ClientEnvironmentStateOwner } from '../../application/contracts/environment-state.js'
async function present(path: string) {
  try { await lstat(path); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}
export const updateEnvironmentState: ClientEnvironmentStateOwner = {
  files: ['platform-updates.json', 'update-results', 'core-operations.json', 'recovery-operations.json'],
  async assertIdle(dataDir) {
  const updates = join(dataDir, 'platform-updates.json')
  if (await present(updates)) {
    const state = JSON.parse(await readFile(updates, 'utf8')) as { items: Array<{ phase: string }> }
    if (!state || !Array.isArray(state.items) || state.items.some(item => !['completed', 'cancelled', 'rolled-back'].includes(item.phase))) throw new Error('请先完成、取消或修复组件更新，再切换环境')
  }
  },
}

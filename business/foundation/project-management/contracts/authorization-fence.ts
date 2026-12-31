// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'

const WORKSPACE_AUTH_READ_FENCE = "SELECT pg_advisory_xact_lock_shared(hashtext('project-management-authorization'))"

export async function acquireWorkspaceAuthorizationReadFence(tx: PluginDatabaseTransaction): Promise<void> {
  if (tx.dialect === 'postgres') await tx.query(WORKSPACE_AUTH_READ_FENCE)
  if (tx.dialect === 'mysql') {
    const lock = await tx.query('SELECT id FROM project_management__authorization_lock WHERE id=1 FOR SHARE')
    if (lock.rows.length !== 1) throw new Error('Missing project authorization lock')
  }
}

export const acquireProjectAuthorizationReadFence = acquireWorkspaceAuthorizationReadFence

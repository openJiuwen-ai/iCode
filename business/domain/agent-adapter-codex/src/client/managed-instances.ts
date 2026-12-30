// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CodexInstallation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'

export async function readManagedCodexInstances(agentManagementDataDir: string): Promise<CodexInstallation[]> {
  try {
    const raw = JSON.parse(await readFile(join(agentManagementDataDir, 'agent-instances.json'), 'utf8')) as Array<{ adapterId?: unknown; installation?: CodexInstallation }>
    if (!Array.isArray(raw)) return []
    return raw
      .filter(entry => entry?.adapterId === 'codex' && (entry.installation?.kind === 'cli' || entry.installation?.kind === 'app'))
      .map(entry => entry.installation!)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export function selectExportCodexInstance(
  managed: readonly CodexInstallation[],
  expectedInstanceId?: string,
): CodexInstallation | undefined {
  if (expectedInstanceId !== undefined) {
    return managed.find(entry => entry.id === expectedInstanceId)
  }
  const withConfigRoot = managed.filter(entry => typeof entry.configRoot === 'string' && entry.configRoot.length > 0)
  return withConfigRoot.find(entry => entry.kind === 'cli' && entry.status === 'ready')
    ?? withConfigRoot.find(entry => entry.kind === 'cli')
    ?? withConfigRoot.find(entry => entry.kind === 'app')
    ?? managed.find(entry => entry.kind === 'app')
}

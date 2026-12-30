// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { checkedSessionImportProvenance, sessionImportProvenanceFile, sessionImportProvenanceMaxBytes } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-provenance'
import { readImportRecord } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

export async function readSessionImportProvenance(sessionDirectory: string, nativeSessionId: string) {
  const value = await readImportRecord(join(sessionDirectory, sessionImportProvenanceFile), sessionImportProvenanceMaxBytes)
  if (value !== undefined) return checkedSessionImportProvenance(value, nativeSessionId)
  try { await lstat(join(sessionDirectory, 'teams-import.json')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  throw new Error('Imported session provenance is missing')
}

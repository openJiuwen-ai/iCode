// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isChrysProfileId } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { ChrysInstallation } from './discovery.js'
import { readSavedSession } from './saved-session-file.js'

export async function savedSessionDirectory(installation: ChrysInstallation, sessionId: string) {
  const { cwd } = await readSavedSession(installation, sessionId)
  if (!(await stat(cwd)).isDirectory() || await realpath(cwd) !== cwd) throw new Error('The original native directory changed')
  await access(cwd, constants.R_OK | constants.X_OK)
  return { sessionId, cwd }
}

export async function savedSessionSelectors(installation: ChrysInstallation, native: { sessionId: string; cwd: string }) {
  const saved = await readSavedSession(installation, native.sessionId)
  if (saved.cwd !== native.cwd) throw new Error('The original native directory is unavailable; current defaults were not substituted')
  const { role, model } = saved.configuration
  if (typeof role !== 'string' || !role || role.length > 128 || /[\\/\0]/.test(role) || typeof model !== 'string' || !isChrysProfileId(model)) throw new Error('The original native role or model is unavailable; current defaults were not substituted')
  return { configuration: { role, model } }
}

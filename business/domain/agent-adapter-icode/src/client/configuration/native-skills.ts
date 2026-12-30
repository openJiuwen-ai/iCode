// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { configurationPath } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

export interface NativeSkillCatalog {
  readAt: string
  roots: string[]
  skills: Array<{ name: string; source: string; description?: string }>
  warnings: string[]
  workdirEnabled: boolean
}
export type NativeSkillReader = (cwd: string, role: { name: string; content: string }, signal: AbortSignal) => Promise<NativeSkillCatalog>

export function nativeSkillCatalog(value: Record<string, unknown>): NativeSkillCatalog {
  if (typeof value.readAt !== 'string' || !Number.isFinite(Date.parse(value.readAt)) || !Array.isArray(value.discoveryRoots) || value.discoveryRoots.length > 500 || !value.discoveryRoots.every(root => typeof root === 'string' && isAbsolute(root))
    || !Array.isArray(value.skillDetails) || value.skillDetails.length > 500 || !value.skillDetails.every(row => row && typeof row === 'object' && typeof row.name === 'string' && typeof row.source === 'string')
    || !Array.isArray(value.warnings) || !value.warnings.every(row => row && typeof row.message === 'string') || typeof value.skillsEnabled !== 'boolean') throw new Error('Invalid native Skill catalog')
  return { readAt: value.readAt, roots: value.discoveryRoots, skills: value.skillDetails.map(row => ({ name: row.name, source: row.source, ...(typeof row.description === 'string' ? { description: row.description } : {}) })), warnings: value.warnings.map(row => row.message), workdirEnabled: value.skillsEnabled }
}

export const nativeSkillRootId = async (root: string) => createHash('sha256').update(await configurationPath(root)).digest('hex')

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseTool } from './releases.js'
import { PluginError } from '../../../framework/shared/plugin-contracts/plugins.js'

const toolName = /^@[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._-]*$|^[a-z0-9][a-z0-9._-]*$/
const toolVersion = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/
const toolPlatform = /^(darwin|linux|win32)-(arm64|x64)$/
const toolFile = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const toolEntry = /^(?:[A-Za-z0-9@._-]+\/)*[A-Za-z0-9@._-]+\.[A-Za-z0-9]+$/

export function checkedReleaseTools(value: unknown): ReleaseTool[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 8) throw new PluginError('INVALID_DEPENDENCY', 'tools must be an array of at most 8 entries')
  return value.map(item => {
    const tool = item as { name?: unknown; version?: unknown; entry?: unknown; platforms?: unknown }
    if (!item || typeof item !== 'object' || typeof tool.name !== 'string' || !toolName.test(tool.name) || tool.name.includes('..')
      || toolVersion.test(tool.name) || typeof tool.version !== 'string' || !toolVersion.test(tool.version)
      || typeof tool.entry !== 'string' || !toolEntry.test(tool.entry) || tool.entry.includes('..')
      || !tool.platforms || typeof tool.platforms !== 'object' || Array.isArray(tool.platforms) || Object.keys(tool.platforms).length === 0) throw new PluginError('INVALID_DEPENDENCY', 'invalid declared tool')
    return { name: tool.name, version: tool.version, entry: tool.entry,
      platforms: Object.fromEntries(Object.entries(tool.platforms as Record<string, unknown>).map(([platform, payload]) => {
        const declared = payload as { tarball?: unknown; sha256?: unknown }
        if (!toolPlatform.test(platform) || !declared || typeof declared !== 'object'
          || typeof declared.tarball !== 'string' || !toolFile.test(declared.tarball)
          || typeof declared.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(declared.sha256)) throw new PluginError('INVALID_DEPENDENCY', `invalid declared tool payload for ${platform}`)
        return [platform, { tarball: declared.tarball, sha256: declared.sha256 }]
      })) } as ReleaseTool
  })
}

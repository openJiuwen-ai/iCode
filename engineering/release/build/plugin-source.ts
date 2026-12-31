// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { realpath } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'

const root = resolve(import.meta.dirname, '../../..')

export async function pluginSourceKind(modulePath: string): Promise<'teams' | 'third-party'> {
  const path = await realpath(modulePath)
  const parts = relative(root, path).split(sep)
  if (parts.length < 4 || parts.some(part => !part || part === '..')) throw new Error('plugin build input is outside a registered source root')
  if (parts[0] === 'business' && ['domain', 'foundation'].includes(parts[1]) && parts[2]
    && (parts.length === 4 && parts[3] === 'pack.ts' || parts[3] === 'src' && parts.length >= 5)) return 'teams'
  if (parts[0] === 'business' && parts[1] === 'third-party' && parts[2] && parts.length >= 4) return 'third-party'
  throw new Error('plugin build input is outside a registered source root')
}

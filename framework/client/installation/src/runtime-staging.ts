// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { cp } from 'node:fs/promises'
import { relative } from 'node:path'

const win32ExcludedFiles = new Set([
  'npm', 'npm.cmd', 'npm.ps1',
  'npx', 'npx.cmd', 'npx.ps1',
  'corepack', 'corepack.cmd', 'corepack.ps1',
])

const posixExcludedFiles = new Set([
  'bin/npm', 'bin/npx', 'bin/corepack',
])

export function isExcludedClientRuntimePath(relativePosixPath: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!relativePosixPath) return false
  if (platform === 'win32') {
    const folded = relativePosixPath.toLowerCase()
    return win32ExcludedFiles.has(folded)
      || folded === 'node_modules/npm' || folded.startsWith('node_modules/npm/')
      || folded === 'node_modules/corepack' || folded.startsWith('node_modules/corepack/')
  }
  return posixExcludedFiles.has(relativePosixPath)
    || relativePosixPath === 'lib/node_modules/npm' || relativePosixPath.startsWith('lib/node_modules/npm/')
    || relativePosixPath === 'lib/node_modules/corepack' || relativePosixPath.startsWith('lib/node_modules/corepack/')
    || relativePosixPath === 'include' || relativePosixPath.startsWith('include/')
    || relativePosixPath === 'share' || relativePosixPath.startsWith('share/')
}

export async function stageClientRuntime(
  sourceRuntime: string,
  destinationRuntime: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  await cp(sourceRuntime, destinationRuntime, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: candidate => {
      const rel = relative(sourceRuntime, candidate).replaceAll('\\', '/')
      return !isExcludedClientRuntimePath(rel, platform)
    },
  })
}

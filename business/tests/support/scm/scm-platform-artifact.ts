// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { packScmPlatformService } from '../../../foundation/scm-platform/pack.js'

const packedScmPlatformCache = new Map<string, Promise<Buffer>>()

export function packedScmPlatformArtifact(version = '0.2.8'): Promise<Buffer> {
  packedScmPlatformCache.set(version, packedScmPlatformCache.get(version) ?? (async () => {
    const root = await mkdtemp(join(realpathSync(tmpdir()), 'icode-scm-platform-fixture-'))
    try {
      const artifact = await packScmPlatformService(version, join(root, 'scm-platform.json'))
      return Buffer.from(JSON.stringify(artifact))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })())
  return packedScmPlatformCache.get(version)!
}

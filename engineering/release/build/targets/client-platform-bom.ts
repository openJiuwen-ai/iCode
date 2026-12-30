// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, writeFile } from 'node:fs/promises'
import { clientBootstrapContract } from '../../contracts/client-install.js'
import { clientPlatformIds } from '../../contracts/client-platform.js'
import type { PackageBuildContext } from '../context.js'

export async function buildClientPlatformBom(context: PackageBuildContext): Promise<void> {
  if (!context.has('platform')) return
  await mkdir('dist/platform', { recursive: true })
  await writeFile('dist/platform/bom.json', JSON.stringify({
    product: 'icode-teams-client',
    version: context.plan?.deliveryVersion ?? context.version,
    bootstrap: clientBootstrapContract,
    components: clientPlatformIds.map(componentId => ({
      componentId,
      version: context.finalVersions.get(componentId) ?? context.version,
    })),
  }, null, 2))
}

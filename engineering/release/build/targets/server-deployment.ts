// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PackageBuildContext } from '../context.js'
import { buildNodeArtifact } from '../node-artifact.js'

const entries = {
  'server-deployment/server-updater': 'operations/applications/deployment/install/server/server-updater.ts',
  'server-deployment/install-server': 'operations/applications/deployment/install/server/install-server.ts',
  'server-deployment/install-updater': 'operations/applications/deployment/install/server/install-updater.ts',
} as const

export async function buildServerDeployment(context: PackageBuildContext): Promise<void> {
  if (!context.has('server-deployment')) return
  await buildNodeArtifact(entries, 'dist', context.componentVersion('server-deployment'))
}

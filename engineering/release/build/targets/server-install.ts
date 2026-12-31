// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PackageBuildContext } from '../context.js'
import { buildNodeArtifact } from '../node-artifact.js'

const entries = {
  'deploy/server-updater': 'operations/applications/deployment/install/server/server-updater.ts',
  'deploy/install-server': 'operations/applications/deployment/install/server/install-server.ts',
  'deploy/install-updater': 'operations/applications/deployment/install/server/install-updater.ts',
  'deploy/bootstrap-business-plugins': 'operations/applications/deployment/install/server/bootstrap-business-plugins.ts',
} as const

export async function buildServerInstall(context: PackageBuildContext): Promise<void> {
  if (!context.has('server-install')) return
  await buildNodeArtifact(entries, 'dist', context.componentVersion('server-install'))
}

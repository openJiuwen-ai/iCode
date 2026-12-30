// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { WINDOWS_ENV_HELPER_PROTOCOL } from '../../contracts/client-host-contracts.js'
import { writeComponentArtifact } from '../component-artifact.js'
import type { PackageBuildContext } from '../context.js'
import { buildNodeArtifact } from '../node-artifact.js'

const entries = {
  'daemon/index': 'framework/client/daemon/src/entry/client-daemon.ts',
} as const

export async function buildClientDaemon(context: PackageBuildContext): Promise<void> {
  if (!context.has('client-daemon')) return
  const version = context.componentVersion('client-daemon')
  await buildNodeArtifact(entries, 'dist', version)
  await writeComponentArtifact('client-daemon', version, ['daemon/index.js'], {
    clientUpdateProtocol: 1,
    requiresWindowsEnvHelperProtocol: WINDOWS_ENV_HELPER_PROTOCOL,
  })
}

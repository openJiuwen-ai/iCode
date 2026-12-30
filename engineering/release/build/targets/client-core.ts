// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { cp } from 'node:fs/promises'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { CLIENT_HOST_CONTRACT_VERSION, WINDOWS_ENV_HELPER_PROTOCOL } from '../../contracts/client-host-contracts.js'
import { clientPlatformFiles } from '../../contracts/client-platform.js'
import { writeComponentArtifact } from '../component-artifact.js'
import type { PackageBuildContext } from '../context.js'
import { buildNodeArtifact } from '../node-artifact.js'
import { goRuntimeNotice } from '../package-licenses.js'
import { pnpmNotices } from '../pnpm-notices.js'

const entries = {
  'core/index': 'framework/client/core/src/entry/client-core.ts',
  'core/plugin-worker': 'framework/shared/plugin-isolation/plugin-worker.ts',
} as const

export async function buildClientCore(context: PackageBuildContext): Promise<void> {
  if (!context.has('client-core')) return
  const version = context.componentVersion('client-core')
  await buildNodeArtifact(entries, 'dist', version, {}, {
    notices: { 'dist/core/index.js': [await goRuntimeNotice(), await pnpmNotices()] },
  })
  await cp('node_modules/pnpm/dist/pnpm.mjs', 'dist/core/pnpm.mjs')
  await writeComponentArtifact('client-core', version, clientPlatformFiles['client-core'], {
    clientUpdateProtocol: 1,
    clientHostContractVersion: CLIENT_HOST_CONTRACT_VERSION,
    requiresWindowsEnvHelperProtocol: WINDOWS_ENV_HELPER_PROTOCOL,
    supportedUiApis: [...SUPPORTED_UI_API_VERSIONS],
  })
}

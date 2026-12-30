// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeComponentArtifact } from '../component-artifact.js'
import type { PackageBuildContext } from '../context.js'
import { buildNodeArtifact } from '../node-artifact.js'
import { CLIENT_HOST_CONTRACT_VERSION } from '../../contracts/client-host-contracts.js'
import { UI_BUNDLE_UPLOAD_API_VERSION, UI_PATH_PICKER_API_VERSION } from '../../../../framework/client/ui/src/contracts/ui.js'

const entries = {
  'ui/server': 'framework/client/gateway/src/server.ts',
} as const

export async function buildClientWebGateway(context: PackageBuildContext): Promise<void> {
  if (!context.has('client-web-gateway')) return
  const version = context.componentVersion('client-web-gateway')
  await buildNodeArtifact(entries, 'dist', version)
  await writeComponentArtifact('client-web-gateway', version, ['ui/server.js'], {
    clientUpdateProtocol: 1,
    clientHostContractVersion: CLIENT_HOST_CONTRACT_VERSION,
    supportedUiApis: [UI_BUNDLE_UPLOAD_API_VERSION, UI_PATH_PICKER_API_VERSION],
  })
}

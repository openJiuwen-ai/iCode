// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { uiCapabilityArtifact } from '../../../../framework/tests/support/client/ui-capability-artifact.js'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { packPlatformFixture } from '../../../../framework/tests/fixtures/client/platform-plugin/pack.js'
import { packPlatformServiceFixture } from '../../../../framework/tests/fixtures/service/platform-plugin/pack.js'
import { produceClientPublication } from './client-publication.js'

await produceClientPublication(process.argv[2], 'platform', async root => {
  const clientFile = join(root, 'platform-client.json'), serviceFile = join(root, 'platform-service.json')
  const client = await packPlatformFixture('1.0.0', clientFile)
  const service = await packPlatformServiceFixture('1.0.0', serviceFile)
  const capability = await uiCapabilityArtifact(root)
  return [
    { componentId: capability.manifest.id, version: capability.manifest.version, bytes: Buffer.from(JSON.stringify(capability)) },
    { componentId: client.manifest.id, version: client.manifest.version, bytes: await readFile(clientFile) },
    { componentId: service.componentId, version: service.version, bytes: await readFile(serviceFile) },
  ]
})

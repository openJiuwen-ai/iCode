// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { clientPlatformIds } from '../../../../engineering/release/contracts/client-platform.js'

export async function readClientPlatformArtifacts(workspace: string) {
  return Promise.all(clientPlatformIds.map(async componentId => ({
    componentId,
    bytes: await readFile(join(workspace, 'dist/components', componentId, 'artifact.json')),
  })))
}

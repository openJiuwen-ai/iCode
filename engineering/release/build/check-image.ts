// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { deliveryPolicy } from '../../security/delivery-dependencies.js'

type Docker = (args: readonly string[]) => Promise<void>

export async function checkDeliveryImage(role: 'runtime' | 'registry', image: string, docker: Docker) {
  const container = 'teams-dependencies-' + randomUUID()
  const scratch = await mkdtemp(join(tmpdir(), 'teams-image-dependencies-'))
  try {
    const policy = deliveryPolicy(resolve(import.meta.dirname, '../../..'))
    await docker(['create', '--pull=never', '--network=none', '--name', container, image])
    try {
      const local = join(scratch, 'local')
      const app = join(scratch, 'app')
      await docker(['cp', container + ':/usr/local', local])
      await docker(['cp', container + ':/opt/icode-teams', app])
      policy.checkInstalled(local, [])
      if (role === 'registry') policy.checkRegistry(join(app, 'registry'))
      else policy.checkInstalled(app, [])
    } finally {
      await docker(['rm', '-v', container])
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const image = process.argv[2]
  if (!image) throw new Error('Missing runtime image')
  await checkDeliveryImage('runtime', image, async args => {
    await promisify(execFile)('docker', args)
  })
}

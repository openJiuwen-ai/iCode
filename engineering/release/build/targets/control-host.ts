// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkDeliveryInputs } from '../delivery-check.js'
import { cp, mkdir } from 'node:fs/promises'
import { buildControlBrowserAssets } from '../browser.js'
import { writeComponentArtifact } from '../component-artifact.js'
import type { PackageBuildContext } from '../context.js'
import { buildNodeArtifact } from '../node-artifact.js'

const entries = {
  'server/index': 'console/src/index.ts',
} as const

const artifactFiles = [
  'server/index.js',
  'server/ui/app.js',
  'server/ui/style.css',
  'server/ui/theme.js',
  'server/ui/shell.js',
  'server/ui/manifest.json',
  'deploy/install.sh',
  'deploy/install.ps1',
  'deploy/uninstall.sh',
  'deploy/uninstall.ps1',
] as const

export async function buildControlHost(context: PackageBuildContext): Promise<void> {
  if (!context.has('control-host')) return
  const version = context.componentVersion('control-host')
  await buildNodeArtifact(entries, 'dist', version)
  const browser = await buildControlBrowserAssets({ write: true })
  await checkDeliveryInputs([browser.metafile])
  await mkdir('dist/deploy', { recursive: true })
  for (const name of ['install.sh', 'install.ps1', 'uninstall.sh', 'uninstall.ps1']) {
    await cp(`framework/client/installation/src/${name}`, `dist/deploy/${name}`)
  }
  await writeComponentArtifact('control-host', version, artifactFiles, {
    serverRuntime: 'server-runtime-v1',
    productionConfirmation: 1,
  })
}

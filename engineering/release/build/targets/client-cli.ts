// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkDeliveryInputs } from '../delivery-check.js'
import { build } from 'esbuild'
import { UI_DISCOVERY_API_VERSION } from '../../../../framework/client/ui/src/contracts/ui.js'
import { writeComponentArtifact } from '../component-artifact.js'
import type { PackageBuildContext } from '../context.js'
import { buildNodeArtifact } from '../node-artifact.js'

const entries = {
  'cli/index': 'framework/client/cli/src/index.ts',
} as const

export async function buildClientCli(context: PackageBuildContext): Promise<void> {
  if (!context.has('client-cli')) return
  const version = context.componentVersion('client-cli')
  const worker = await build({
    metafile: true,
    entryPoints: ['framework/shared/plugin-isolation/plugin-worker.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    write: false,
    minify: true,
    keepNames: true,
  })
  await checkDeliveryInputs([worker.metafile])
  const cliWorkerSource = worker.outputFiles[0]?.text
  if (!cliWorkerSource) throw new Error('client CLI plugin worker build produced no source')
  await buildNodeArtifact(entries, 'dist', version, {
    __ICODE_PLUGIN_WORKER_SOURCE__: JSON.stringify(cliWorkerSource),
  })
  await writeComponentArtifact('client-cli', version, ['cli/index.js'], {
    supportedUiApis: [UI_DISCOVERY_API_VERSION],
  })
}

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeComponentArtifact } from '../component-artifact.js'
import type { PackageBuildContext } from '../context.js'
import { buildNodeArtifact } from '../node-artifact.js'

const entries = {
  'control-cli/index': 'console/src/cli/index.ts',
} as const

export async function buildControlCli(context: PackageBuildContext): Promise<void> {
  if (!context.has('control-cli')) return
  const version = context.componentVersion('control-cli')
  await buildNodeArtifact(entries, 'dist', version)
  await writeComponentArtifact('control-cli', version, ['control-cli/index.js'])
}

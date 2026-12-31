// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { cp } from 'node:fs/promises'
import type { PackageBuildContext } from '../context.js'
import { buildNodeArtifact } from '../node-artifact.js'

const entries = {
  'extensions/sample-source': 'framework/client/core/examples/extensions/sample-source.ts',
} as const

export async function buildDevSamples(context: PackageBuildContext): Promise<void> {
  if (context.plan) return
  await buildNodeArtifact(entries, 'dist', context.version)
  await cp('framework/client/core/examples/extensions/samples', 'dist/extensions/samples', { recursive: true })
}

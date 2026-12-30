// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeComponentArtifact } from '../component-artifact.js'
import type { PackageBuildContext } from '../context.js'
import { buildNodeArtifact } from '../node-artifact.js'

const entries = {
  'business/index': 'framework/service/business-host/src/runtime/index.ts',
  'business/plugin-worker': 'framework/shared/plugin-isolation/plugin-worker.ts',
} as const

export async function buildBusinessHost(context: PackageBuildContext): Promise<void> {
  if (!context.has('business-host')) return
  const version = context.componentVersion('business-host')
  await buildNodeArtifact(entries, 'dist', version)
  await writeComponentArtifact('business-host', version, ['business/index.js', 'business/plugin-worker.js'], {
    serverRuntime: 'server-runtime-v1',
  })
}

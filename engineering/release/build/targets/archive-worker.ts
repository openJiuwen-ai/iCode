// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PackageBuildContext } from '../context.js'
import { buildNodeArtifact } from '../node-artifact.js'

const entries = {
  'archive/chrys-archive-worker': 'engineering/release/archive/chrys-archive-worker.ts',
} as const

const fullAssemblyScopes = new Set(['all', 'catalog', 'client-full', 'server-full'])

export async function buildArchiveWorker(context: PackageBuildContext): Promise<void> {
  if (context.plan && !fullAssemblyScopes.has(context.plan.request?.scope ?? '')) return
  await buildNodeArtifact(entries, 'dist', context.plan?.deliveryVersion ?? context.version)
}

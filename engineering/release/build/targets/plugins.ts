// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import pluginTargets from '../plugin-targets.json' with { type: 'json' }
import type { PackageBuildContext } from '../context.js'
import { packBuiltinPluginArtifact } from '../plugin-pack-runner.js'

interface PluginTargetSpec {
  source: string
  directory: string
  output: string
  exportName: string
  defaultVersion: string
  envVersionKey?: string
}

const targets = pluginTargets.plugins as Record<string, PluginTargetSpec>

export async function buildBuiltinPlugins(context: PackageBuildContext): Promise<void> {
  for (const [id, spec] of Object.entries(targets)) {
    await packBuiltinPluginArtifact(context, id, spec.source, spec.directory, async () => {
      const module = await import(`../../../../business/${spec.source}/pack.js`)
      const packFn = module[spec.exportName]
      if (typeof packFn !== 'function') throw new Error(`plugin ${id} pack export is not a function: ${spec.exportName}`)
      const version = context.plan
        ? context.componentVersion(id)
        : (spec.envVersionKey ? process.env[spec.envVersionKey] : undefined) ?? spec.defaultVersion
      await packFn(version, `${spec.directory}/${spec.output}`)
    })
  }
}

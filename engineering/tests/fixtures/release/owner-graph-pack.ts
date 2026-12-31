// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { ComponentDependency } from '../../../../framework/shared/plugin-contracts/declarations.js'

export interface AcceptanceOwnerComponent {
  componentId: string
  version: string
  role: 'client' | 'server'
  dependencies: ComponentDependency[]
}

export async function packAcceptanceOwnerComponent(input: AcceptanceOwnerComponent, output: string) {
  const source = fileURLToPath(new URL('./owner-graph-plugin.ts', import.meta.url))
  const contract = fileURLToPath(new URL('./owner-graph-contract.ts', import.meta.url))
  const result = await build({ entryPoints: { business: source, contract }, outdir: 'bundle', bundle: true, write: false,
    platform: 'node', format: 'esm', define: {
      ACCEPTANCE_COMPONENT_ID: JSON.stringify(input.componentId),
      ACCEPTANCE_COMPONENT_VERSION: JSON.stringify(input.version),
    } })
  const files = Object.fromEntries(result.outputFiles.map(file => [basename(file.path), file.text]))
  const common = { version: input.version, publisher: 'Acceptance Owner', pluginScope: { layer: 'business', id: input.componentId }, dependencies: input.dependencies }
  const artifact = input.role === 'client'
    ? { manifest: { ...common, id: input.componentId, hostApi: '4', business: 'business.js', contract: 'contract.js' }, files }
    : { ...common, componentId: input.componentId, featureId: input.componentId, hostApi: 'server-v1', entry: 'business.js', contract: 'contract.js', files }
  await writeFile(output, JSON.stringify(artifact))
}

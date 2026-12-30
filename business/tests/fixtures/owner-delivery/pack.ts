// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

async function pack(version: string, output: string, role: 'client' | 'server') {
  const componentId = role === 'client' ? 'owner-delivery-client' : 'owner-delivery-service'
  const sourceDir = dirname(fileURLToPath(import.meta.url))
  const result = await build({ entryPoints: { business: `${sourceDir}/business.ts`, contract: `${sourceDir}/contract.ts` }, outdir: 'bundle', bundle: true, write: false, platform: 'node', format: 'esm',
    define: { OWNER_VERSION: JSON.stringify(version), OWNER_COMPONENT: JSON.stringify(componentId), OWNER_ROLE: JSON.stringify(role) } })
  const common = { version, publisher: 'Ordinary Owner', pluginScope: { layer: 'business', id: 'owner-delivery' }, dependencies: [] }
  const files = Object.fromEntries(result.outputFiles.map(file => [basename(file.path), file.text]))
  await writeFile(output, JSON.stringify(role === 'client'
    ? { manifest: { ...common, id: componentId, hostApi: '4', business: 'business.js', contract: 'contract.js' }, files }
    : { ...common, componentId, featureId: 'owner-delivery', hostApi: 'server-v1', entry: 'business.js', contract: 'contract.js', files }))
}

export const packOwnerClient = (version: string, output: string) => pack(version, output, 'client')
export const packOwnerService = (version: string, output: string) => pack(version, output, 'server')

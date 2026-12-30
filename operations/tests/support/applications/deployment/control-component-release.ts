// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'

export async function release(root: string, componentId: string, version: string, role: 'client' | 'server' = 'server') {
  const files = {
    'business.mjs': `export const version = ${JSON.stringify(version)}; export default ctx => { process.getBuiltinModule('fs').appendFileSync(${JSON.stringify(join(root, 'starts'))}, ${JSON.stringify(`${componentId}@${version}\n`)}); ctx.provide(${JSON.stringify(componentId)}, { version: ${JSON.stringify(version)}, health: () => true, call: async () => ${JSON.stringify(version)} }) }`,
    'contract.json': '{}',
  }
  const bytes = Buffer.from(JSON.stringify(role === 'client' ? { manifest: { id: componentId, version, hostApi: '2', business: 'business.mjs', contract: 'contract.json' }, files }
    : { componentId, version, featureId: componentId, hostApi: 'server-v1', entry: 'business.mjs', contract: 'contract.json', files }))
  const manifest: ReleaseManifest = { componentId, version, hostApi: role === 'client' ? '2' : 'server-v1', artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'test' }
  const directory = join(root, 'releases', componentId, version)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'artifact.json'), bytes)
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
  return { manifest, bytes }
}

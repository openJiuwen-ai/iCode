// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { generateKeyPairSync } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTarArchive as tarCreate } from '../../framework/shared/archive/safe-tar.js'

import { sha256, signRelease } from '../release/src/releases.js'

export const inventoryKeys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
export const inventoryPlatform = `${process.platform}-${process.arch}`

export const buildToolTarball = async (root: string, name: string, version: string, marker: string) => {
  const stage = join(root, 'stage', `${name.replace('/', '_')}-${version}`)
  const packageDirectory = join(stage, 'node_modules', ...name.split('/'))
  await mkdir(join(packageDirectory, 'scripts'), { recursive: true })
  await writeFile(join(packageDirectory, 'package.json'), JSON.stringify({ name, version, type: 'module' }))
  await writeFile(join(packageDirectory, 'scripts', 'run.js'), `export default () => ${JSON.stringify(marker)}\n`)
  const file = join(root, 'toolballs', `${name.replace('/', '_')}-${version}.tgz`)
  await mkdir(join(root, 'toolballs'), { recursive: true })
  await tarCreate({ file, cwd: stage, gzip: true, portable: true, mtime: new Date(0) }, ['node_modules'])
  const bytes = await readFile(file)
  return { bytes, sha: sha256(bytes), declare: [{ name, version, entry: 'scripts/run.js', platforms: { [inventoryPlatform]: { tarball: 'tool.tgz', sha256: sha256(bytes) } } }] }
}

export const syntheticArtifact = (componentId: string, version: string, tools?: unknown) => {
  const bytes = Buffer.from(JSON.stringify({
    componentId, featureId: componentId, version, type: 'feature', hostApi: 'server-v2',
    entry: 'server.js', contract: 'contract.js',
    files: {
      'server.js': `export const version = ${JSON.stringify(version)}\nexport default ctx => ctx.provide(${JSON.stringify(componentId)}, { version, health: () => true, call: async () => ({ version }) })\n`,
      'contract.js': 'export {}\n',
    },
    ...(tools ? { tools } : {}),
  }))
  return { bytes, release: { ...JSON.parse(bytes.toString('utf8')), artifact: 'artifact.json', publisher: 'fixture', sha256: sha256(bytes), signature: signRelease(inventoryKeys.privateKey, componentId, version, sha256(bytes)) } }
}

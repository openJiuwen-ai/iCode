// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { batchBytes, batchRevision, type PublicationBatch } from '../../../../../engineering/release/src/publication-batch.js'
import { combinationId } from '../../../../../engineering/release/src/release-combination.js'
import type { CombinationMember, ReleaseCombination } from '../../../../../engineering/release/contracts/release-combination.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'

const commit = 'a'.repeat(40)
const source = { ref: 'main', commit }
const builtAt = '2026-09-13T00:00:00Z'

export async function publishHostCombination(root: string, deliveryVersion: string,
  versions: { control: string; business: string }, previous?: ReleaseCombination,
  dependencies: Partial<Record<'control' | 'business', Array<{ componentId: string; range: string }>>> = {},
  hostApis: Partial<Record<'control' | 'business', string>> = {}) {
  const members: CombinationMember[] = []
  const files: PublicationBatch['files'] = []
  const components: string[] = []
  await mkdir(join(root, 'batches'), { recursive: true })
  await mkdir(join(root, 'sha256'), { recursive: true })
  for (const role of ['control', 'business'] as const) {
    const componentId = `${role}-host`
    const version = versions[role]
    const reused = previous?.members.find(item => item.componentId === componentId && item.version === version)
    if (reused) {
      const records = await Promise.all((await readdir(join(root, 'batches'))).map(async name => ({ name, batch: JSON.parse(await readFile(join(root, 'batches', name), 'utf8')) as PublicationBatch })))
      const proof = records.find(record => record.batch.components.includes(componentId)
        && (record.batch.componentVersions?.[componentId] ?? record.batch.version) === version)
      if (!proof) throw new Error(`missing historical Host proof: ${componentId}@${version}`)
      members.push({ ...reused, publicationBatch: proof.name.slice(0, -5) }); continue
    }
    const artifact = Buffer.from(JSON.stringify({ componentId, version,
      files: { [`${role === 'control' ? 'server' : 'business'}/index.js`]: Buffer.from(`${role}@${version}`).toString('base64') } }))
    const digest = sha256(artifact)
    const manifest = Buffer.from(JSON.stringify({ componentId, version, artifact: 'artifact.json', sha256: digest, size: artifact.length,
      publisher: 'test', hostApi: hostApis[role] ?? 'server-host-v1', source, builtAt, dependencies: dependencies[role] ?? [] }))
    const directory = join(root, 'releases', componentId, version)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'artifact.json'), artifact)
    await writeFile(join(directory, 'manifest.json'), manifest)
    await writeFile(join(root, 'sha256', digest), artifact)
    files.push({ path: `releases/${componentId}/${version}/artifact.json`, size: artifact.length, sha256: digest },
      { path: `releases/${componentId}/${version}/manifest.json`, size: manifest.length, sha256: sha256(manifest) })
    components.push(componentId)
    members.push({ componentId, version, sha256: digest, metadataSha256: sha256(manifest), source, builtAt,
      hostApi: hostApis[role] ?? 'server-host-v1', dependencies: dependencies[role] ?? [] })
  }
  const content: Omit<ReleaseCombination, 'id'> = { schemaVersion: 1, channel: deliveryVersion.includes('-') ? 'test' : 'prod', source,
    version: deliveryVersion, scope: 'server-full', operationKey: sha256(Buffer.from(deliveryVersion)), projectDefault: !previous,
    createdAt: previous ? '2026-09-13T00:00:01Z' : builtAt, ...(previous ? { baselineId: previous.id } : {}),
    members: members.sort((a, b) => a.componentId.localeCompare(b.componentId)),
    runtimes: ['darwin-arm64', 'linux-x64', 'win32-x64'].map(platform => ({ componentId: 'chrys-engine' as const,
      platform: platform as 'darwin-arm64' | 'linux-x64' | 'win32-x64', version: '1.0.0', fileName: 'runtime.tar.gz', size: 1, sha256: 'c'.repeat(64) })) }
  const combination: ReleaseCombination = { ...content, id: combinationId(content) }
  const batch: PublicationBatch = { schemaVersion: 1, scope: 'server-full', version: deliveryVersion, sourceCommit: commit,
    components, componentVersions: Object.fromEntries(components.map(id => [id, versions[id === 'control-host' ? 'control' : 'business']])),
    combination, files: files.sort((a, b) => a.path.localeCompare(b.path)) }
  const revision = batchRevision(batch)
  await writeFile(join(root, 'batches', `${revision}.json`), batchBytes(batch))
  return { combination, releases: Object.fromEntries(await Promise.all(['control', 'business'].map(async role => {
    const id = `${role}-host`, version = versions[role as 'control' | 'business']
    return [role, JSON.parse(await readFile(join(root, 'releases', id, version, 'manifest.json'), 'utf8'))]
  }))) }
}

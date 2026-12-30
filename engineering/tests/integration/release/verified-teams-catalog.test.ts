// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../testing/flow-test.js'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { batchBytes, batchRevision, type PublicationBatch } from '../../../release/src/publication-batch.js'
import { combinationId } from '../../../release/src/release-combination.js'
import type { ReleaseCombination } from '../../../release/contracts/release-combination.js'
import { sha256 } from '../../../release/src/releases.js'
import { createVerifiedTeamsCatalogReader } from '../../../release/archive/verified-teams-catalog.js'
import { writeCommittedCatalogFixture } from '../../support/release/committed-catalog.js'

caseTest('verified catalog coalesces readers, invalidates changed files and publications, and never serves stale data on failure', { category: 'unit', reason: 'Exercises filesystem verification and cache invalidation using committed metadata fixtures.' }, async () => {
  const root = await mkdtemp(join(tmpdir(),'icode-verified-catalog-'))
  const releases = join(root,'releases'), journalDirectory=join(root,'journals')
  const add = async (version: string) => {
    const directory=join(releases,'client-core',version)
    await mkdir(directory,{recursive:true})
    const bytes=JSON.stringify({componentId:'client-core',version})
    await writeFile(join(directory,'manifest.json'),bytes)
    await writeCommittedCatalogFixture(releases,version,['client-core'])
    return bytes
  }
  const builds = async () => (await Promise.all((await readdir(journalDirectory)).map(name=>readFile(join(journalDirectory,name),'utf8')))).join('\n').split('\n').filter(line=>line && JSON.parse(line).name==='operation.started').length
  try {
    const bytes=await add('1.0.0')
    const reader=createVerifiedTeamsCatalogReader(releases,{journalDirectory})
    const snapshots=await Promise.all(Array.from({length:8},()=>reader.read()))
    assert.equal(await builds(),1)
    assert.ok(snapshots.every(s=>s.revision===snapshots[0].revision))
    ;(snapshots[0].releases['client-core']['1.0.0'] as any).version='tampered-by-caller'
    assert.equal(((await reader.read()).releases['client-core']['1.0.0'] as any).version,'1.0.0')
    assert.equal(await builds(),1)
    const manifest=join(releases,'client-core','1.0.0','manifest.json')
    await writeFile(manifest,bytes.replace('1.0.0','9.0.0'))
    await utimes(manifest,new Date(0),new Date(0))
    await assert.rejects(reader.read(),/committed release metadata checksum mismatch/)
    await assert.rejects(reader.read(),/committed release metadata checksum mismatch/)
    await writeFile(manifest,bytes)
    const restored=await reader.read()
    assert.equal(restored.revision,snapshots[1].revision)
    await add('2.0.0')
    const next=await reader.read()
    assert.notEqual(next.revision,restored.revision)
    assert.equal((next.releases['client-core']['2.0.0'] as any).version,'2.0.0')
    await rm(manifest)
    await assert.rejects(reader.read(),/ENOENT/)
    await writeFile(manifest,bytes)
    assert.equal((await reader.read()).revision,next.revision)
  } finally { await rm(root,{recursive:true,force:true}) }
})

caseTest('cached historical artifact verification still rejects modified package bytes and content-addressed blobs', { category: 'unit', reason: 'Real publication proofs verify package and blob integrity after a warm catalog cache.' }, async () => {
  const root=await mkdtemp(join(tmpdir(),'icode-verified-history-'))
  const releases=join(root,'releases'), directory=join(releases,'sample-server','1.0.0')
  const bytes=Buffer.from('original-package'),digest=sha256(bytes)
  const source={ref:'main',commit:'a'.repeat(40)},builtAt='2026-09-15T00:00:00Z'
  const metadata=Buffer.from(JSON.stringify({componentId:'sample-server',version:'1.0.0',artifact:'artifact.json',sha256:digest,source,builtAt,hostApi:'server-v1',dependencies:[]}))
  const original: PublicationBatch={schemaVersion:1,scope:'migration',version:'1.0.0',sourceCommit:source.commit,components:['sample-server'],files:[
    {path:'releases/sample-server/1.0.0/manifest.json',size:metadata.length,sha256:sha256(metadata)},
    {path:'releases/sample-server/1.0.0/artifact.json',size:bytes.length,sha256:digest},
  ]}
  const content: Omit<ReleaseCombination,'id'>={schemaVersion:1,channel:'prod',source:{ref:'main',commit:'b'.repeat(40)},version:'1.0.1',scope:'components',operationKey:'c'.repeat(64),projectDefault:false,createdAt:builtAt,runtimes:[],members:[
    {componentId:'sample-server',version:'1.0.0',sha256:digest,metadataSha256:sha256(metadata),source,builtAt,hostApi:'server-v1',dependencies:[],publicationBatch:batchRevision(original)},
  ]}
  const batch: PublicationBatch={schemaVersion:1,scope:'components',version:'1.0.1',sourceCommit:content.source.commit,components:[],files:[],combination:{...content,id:combinationId(content)}}
  try {
    await mkdir(directory,{recursive:true});await mkdir(join(root,'sha256'));await mkdir(join(root,'batches'))
    await writeFile(join(directory,'manifest.json'),metadata)
    await writeFile(join(directory,'artifact.json'),bytes);await writeFile(join(root,'sha256',digest),bytes)
    for(const value of [original,batch])await writeFile(join(root,'batches',batchRevision(value)+'.json'),batchBytes(value))
    const reader=createVerifiedTeamsCatalogReader(releases)
    await reader.read();await reader.read()
    for(const path of [join(directory,'artifact.json'),join(root,'sha256',digest)]){
      await writeFile(path,Buffer.alloc(bytes.length,120))
      await assert.rejects(reader.read(),/historical (artifact|blob) checksum mismatch/)
      await writeFile(path,bytes)
      assert.equal(Object.keys((await reader.read()).combinations).length,1)
    }
  } finally {await rm(root,{recursive:true,force:true})}
})

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, request } from 'node:http'
import { Pool } from 'pg'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import type { PluginDatabase, PluginDatabaseTransaction } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { PluginObjectStorage, UploadAccess } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import type { CallBusinessPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { TaskKernelService } from '../../../domain/team-collaboration/src/service/task-kernel.js'
import { taskKernelMigration } from '../../../domain/team-collaboration/src/service/task-kernel-migration.js'
import { TaskMaterialsService, taskMaterialsCurrentMigration, taskMaterialsMigration } from '../../../domain/team-collaboration/src/service/task-materials.js'
import { canonicalTrialBasis, TrialBasisContent, trialBasisDigest } from '../../../domain/team-collaboration/src/service/trial-basis-content.js'
import { downloadTaskMaterial, uploadTaskMaterial } from '../../../domain/team-collaboration/src/client/task-materials.js'
import { observeTaskMaterialSource } from '../../../domain/team-collaboration/src/client/task-material-source.js'
import { checkedTaskMaterialCommand, taskMaterialMaxBytes, type TaskMaterial, type TaskMaterialCommand, type TaskMaterialList, type TaskMaterialReceipt } from '../../../domain/team-collaboration/contracts/task-materials.js'

import { fixture, sha } from '../../support/team-collaboration/task-materials-fixture.js'
const code=(value:string)=>(error:unknown)=>!!error&&typeof error==='object'&&'code'in error&&error.code===value

caseTest('one material has one current submission while retries, conflicts and immutable history remain distinct', {category:'unit',reason:'Uses real PostgreSQL material transactions to verify natural association identity, compare-and-swap, authorization and rollback without claiming installed TEST acceptance.'}, async () => {
  const f=await fixture()
  try {
    const base={materialId:'prd',name:'prd.md',kind:'url',url:'https://example.org/prd'}
    for (const version of [1,2,3]) {
      await f.call('task.material.reference',{...base,version})
      await f.call('task.material.publish',{materialId:base.materialId,version})
    }
    const context={materialId:'prd',nodeId:f.node.nodeId,roundId:f.node.round.roundId,deliverableKey:'prd'}
    const first=await f.call('task.material.link',{...context,version:1,linkId:'v1'},'member','first') as TaskMaterialReceipt
    const duplicate=await f.call('task.material.link',{...context,version:1,linkId:'another-id'},'member','duplicate') as TaskMaterialReceipt
    assert.equal(duplicate.link?.linkId,first.link?.linkId)
    await assert.rejects(f.call('task.material.link',{...context,version:2,linkId:'v2'}),code('revision-conflict'))
    await assert.rejects(f.call('task.material.link',{...context,version:2,linkId:'v2',expectedLinkId:'v1'},'other'),code('permission-denied'))
    f.failReceipt('replace-fail')
    await assert.rejects(f.call('task.material.link',{...context,version:2,linkId:'v2',expectedLinkId:'v1'},'member','replace-fail'),/injected receipt/)
    f.failReceipt()
    const races=await Promise.allSettled([2,3].map(version=>f.call('task.material.link',{...context,version,linkId:'v'+version,expectedLinkId:'v1'})))
    assert.equal(races.filter(item=>item.status==='fulfilled').length,1)
    assert.equal(races.filter(item=>item.status==='rejected' && item.reason.code==='revision-conflict').length,1)
    await f.call('task.material.link',{...context,version:1,linkId:'v1'},'member','first')
    const listed=await f.call('task.material.list',{limit:10}) as TaskMaterialList
    assert.equal(listed.materials.length,3)
    assert.equal(listed.links.length,2)
    assert.equal(listed.links.filter(item=>item.current).length,1)
    assert.notEqual(listed.links.find(item=>item.current)?.version,1,'old operation replay cannot move the pointer backwards')
    await f.call('task.material.reference',{...base,version:2},'member','same-version-new-operation')
    await assert.rejects(f.call('task.material.reference',{...base,version:2,url:'https://example.org/different'}),code('revision-conflict'))
    await f.call('task.material.reference',{...base,materialId:'independent',version:1})
    await f.call('task.material.publish',{materialId:'independent',version:1})
    assert.equal((await f.call('task.material.list',{limit:10}) as TaskMaterialList).materials.length,4,'same name and bytes/URL do not merge different document identities')
  } finally { await f.close() }
})

caseTest('temporary files omit repository claims and explicit worktree or historical Git sources must match real bytes', {category:'unit',reason:'Runs local Git and the real upload helper, checking provenance before any remote mutation and distinguishing working bytes from a pinned historical blob.'}, async () => {
  const f=await fixture()
  try {
    const path=join(f.root,'prd.md'),bytes=Buffer.from('original PRD')
    await writeFile(path,bytes)
    let forwarded=0
    const forward=async(command:TaskMaterialCommand)=>{forwarded++;return f.service.call(command,'member',f.peer('member'))}
    const input={scope:f.scope,materialId:'temporary',version:1,operationId:'temporary',path,contentType:'text/markdown'}
    const uploaded=await uploadTaskMaterial(f.carrier.context,input,forward,f.contentPlugin())
    assert.equal(uploaded.material.sourcePath,undefined)
    assert.equal(uploaded.material.source,undefined)
    const before=forwarded
    await assert.rejects(uploadTaskMaterial(f.carrier.context,{...input,sourcePath:'docs/invented.md'},forward,f.contentPlugin()),/repositoryRoot/)
    assert.equal(forwarded,before)
    const root=join(f.root,'repo');await mkdir(root)
    const git=(...args:string[])=>execFileSync('git',['-C',root,...args],{encoding:'utf8'})
    git('init','-q');git('remote','add','origin','https://example.org/real-repository.git')
    const actual=join(root,'prd.md');await writeFile(actual,bytes)
    git('add','prd.md');git('-c','user.name=Material Test','-c','user.email=material@example.org','commit','-qm','source')
    const commit=git('rev-parse','HEAD').trim()
    await writeFile(actual,'uncommitted PRD')
    const working=await observeTaskMaterialSource({repositoryRoot:root},actual,sha(await readFile(actual)))
    assert.equal(working?.path,'prd.md');assert.equal(working?.kind,'git-worktree');assert.equal(working?.commit,commit);assert.equal(working?.verification,'client-observed')
    await assert.rejects(observeTaskMaterialSource({repositoryRoot:root,sourcePath:'invented.md'},actual,sha(bytes)),/does not identify/)
    await assert.rejects(observeTaskMaterialSource({repositoryRoot:root},path,sha(bytes)),/outside repositoryRoot/)
    git('rm','-f','prd.md');git('-c','user.name=Material Test','-c','user.email=material@example.org','commit','-qm','remove')
    const historical=await observeTaskMaterialSource({repositoryRoot:root,sourcePath:'prd.md',sourceCommit:commit},path,sha(bytes))
    assert.equal(historical?.kind,'git-commit');assert.equal(historical?.sha256,sha(bytes))
    await assert.rejects(observeTaskMaterialSource({repositoryRoot:root,sourcePath:'prd.md',sourceCommit:commit},path,sha(Buffer.from('wrong'))),/do not match/)
    await assert.rejects(observeTaskMaterialSource({repositoryRoot:root,sourcePath:'missing.md',sourceCommit:commit},path,sha(bytes)))
    const proven=await uploadTaskMaterial(f.carrier.context,{...input,materialId:'historical',operationId:'historical',repositoryRoot:root,sourcePath:'prd.md',sourceCommit:commit},forward,f.contentPlugin())
    assert.equal(proven.material.source?.kind,'git-commit')
    assert.ok(!JSON.stringify(proven.material).includes(root),'absolute local repository path is not published')
    assert.throws(()=>checkedTaskMaterialCommand({contractVersion:1,action:'task.material.prepare',scope:f.scope,operationId:'bare',input:{materialId:'bare',version:1,name:'prd.md',contentType:'text/markdown',sizeBytes:bytes.length,sha256:sha(bytes),sourcePath:'docs/fake.md'}}),/checked repository source/)
  } finally { await f.close() }
})

caseTest('legacy current-link migration preserves ambiguous versions and frozen completion evidence', {category:'unit',reason:'Replays only the new migration over an isolated legacy-shaped PostgreSQL fixture; ambiguity must remain explicit and stored decisions must retain their exact JSON.'}, async () => {
  const f=await fixture()
  try {
    await f.kernel.call({contractVersion:1,action:'result.submit',scope:{...f.scope,nodeId:f.node.nodeId},operationId:'legacy-result',input:{resultId:'legacy-result',roundId:f.node.round.roundId,text:'PRD',requirementRevision:1,flowRevision:1}},'member',f.peer('member'))
    for (const version of [1,2]) {
      await f.call('task.material.reference',{materialId:'legacy-prd',version,name:'prd.md',kind:'url',url:'https://example.org/prd'})
      await f.call('task.material.publish',{materialId:'legacy-prd',version})
      await f.call('task.material.link',{materialId:'legacy-prd',version,linkId:'legacy-'+version,nodeId:f.node.nodeId,roundId:f.node.round.roundId,resultId:'legacy-result',resultVersion:1,deliverableKey:'prd',...(version===2?{expectedLinkId:'legacy-1'}:{})})
    }
    const view=await f.kernel.call({contractVersion:1,action:'task.view.get',scope:f.scope},'member',f.peer('member')) as any
    await f.kernel.call({contractVersion:1,action:'node.complete',scope:{...f.scope,nodeId:f.node.nodeId},operationId:'legacy-complete',expected:{taskRevision:view.task.revision,nodeRevision:view.nodes[0].revision,roundId:f.node.round.roundId},input:{resultRefs:[{resultId:'legacy-result',version:1}],reason:'done',taskGoalAchieved:true}},'member',f.peer('member'))
    const before=await f.database.query<{body:unknown}>("SELECT body FROM task_kernel_decisions WHERE task_id=$1 AND kind='node-complete'",[f.scope.taskId])
    await f.database.query('DROP INDEX task_kernel_material_current_unique')
    await f.database.query('ALTER TABLE task_kernel_material_links DROP COLUMN is_current')
    await f.database.query("INSERT INTO task_kernel_material_links(task_id,link_id,material_id,version,node_id,round_id,created_by) VALUES($1,'unambiguous','legacy-prd',1,$2,$3,'member')",[f.scope.taskId,f.node.nodeId,f.node.round.roundId])
    for (const sql of taskMaterialsCurrentMigration.statements) await f.database.query(sql)
    const links=await f.call('task.material.list',{limit:10}) as TaskMaterialList
    assert.equal(links.links.filter(item=>item.resultId==='legacy-result' && item.current).length,0,'neither legacy version is silently selected')
    assert.equal(links.links.find(item=>item.linkId==='unambiguous')?.current,true)
    const after=await f.database.query<{body:unknown}>("SELECT body FROM task_kernel_decisions WHERE task_id=$1 AND kind='node-complete'",[f.scope.taskId])
    assert.deepEqual(after.rows,before.rows)
    assert.equal(links.links.length,3)
  } finally { await f.close() }
})

caseTest('material stat verification, ownership, post-stat membership and client download SHA-256 failures cannot leak or publish bad bytes',{category:'unit',reason:'Exercises real TaskKernel and material SQL transactions in an isolated PostgreSQL schema, with a loopback object-provider fixture; proves stat-based completion rejects missing/wrong-size/changed-etag objects with zero server re-reads while client download still verifies SHA-256.'},async()=>{
  const f=await fixture()
  try{
    const bytes=Buffer.from('real bytes'),prepared=await f.prepare('bad',bytes);assert.equal('upload' in prepared,false)
    await assert.rejects(f.call('task.material.complete',{materialId:'bad',version:1}),code('content-missing'))
    const badDescriptor=await f.uploadViaHost('bad',1,Buffer.from('short'));assert.equal(badDescriptor.status,201)
    await assert.rejects(f.call('task.material.complete',{materialId:'bad',version:1}),code('content-missing'))
    assert.equal(f.stats().reads,0)
    await assert.rejects(f.call('task.material.publish',{materialId:'bad',version:1}),code('content-missing'))
    await assert.rejects(f.call('task.material.get',{materialId:'bad',version:1},'visitor'),code('not-found'))
    await assert.rejects(f.call('task.material.complete',{materialId:'bad',version:1},'other'),code('permission-denied'))
    assert.equal((await f.call('task.material.list',{limit:10},'visitor') as TaskMaterialList).materials.length,0)
    await f.prepare('revoked',bytes);await f.uploadViaHost('revoked',1,bytes)
    f.onStat(()=>f.members.delete('member'))
    await assert.rejects(f.call('task.material.complete',{materialId:'revoked',version:1}),code('permission-denied'))
    assert.equal((await f.database.query<{state:string}>('SELECT state FROM task_kernel_material_versions WHERE material_id=$1',['revoked'])).rows[0].state,'upload-pending')
    f.onStat();f.members.add('member')
    await f.prepare('changed',bytes);const changedUpload=await f.uploadViaHost('changed',1,bytes)
    await f.call('task.material.complete',{materialId:'changed',version:1})
    assert.equal(f.stats().reads,0,'complete verifies via stat with zero server body re-reads')
    f.objects.get(changedUpload.descriptor.key)!.tag='replacement'
    await assert.rejects(f.call('task.material.complete',{materialId:'changed',version:1}),code('content-changed'))
    await assert.rejects(f.call('task.material.publish',{materialId:'changed',version:1}),code('content-changed'))
    const textBytes=Buffer.from('authentic text'),forward=(command:TaskMaterialCommand)=>f.service.call(command,'member',f.peer('member'))
    await f.call('task.material.prepare',{materialId:'download-check',version:1,name:'check.txt',contentType:'text/plain',sizeBytes:textBytes.length,sha256:sha(textBytes)})
    const dlUpload=await f.uploadViaHost('download-check',1,textBytes)
    await f.call('task.material.complete',{materialId:'download-check',version:1})
    await f.call('task.material.publish',{materialId:'download-check',version:1})
    const okDownload=await downloadTaskMaterial(f.carrier.context,{scope:f.scope,materialId:'download-check',version:1},forward,f.contentPlugin('member'))
    assert.equal(okDownload.text,'authentic text')
    assert.equal(okDownload.sha256,sha(textBytes))
    f.objects.get(dlUpload.descriptor.key)!.bytes=Buffer.from('tampered! text')
    await assert.rejects(downloadTaskMaterial(f.carrier.context,{scope:f.scope,materialId:'download-check',version:1},forward,f.contentPlugin('member')),/does not match|digest mismatch/)
    await assert.rejects(f.call('task.material.reference',{materialId:'guest',version:1,name:'Guest',kind:'url',url:'https://example.org/private'},'visitor'),code('permission-denied'))
  }finally{await f.close()}
})

caseTest('immutable material versions, scoped links and URL references preserve source permission boundaries',{category:'unit',reason:'Exercises real TaskKernel and material SQL transactions in an isolated PostgreSQL schema, with a loopback object-provider fixture; no cloud-provider or installed-host acceptance is claimed.'},async()=>{
  const f=await fixture()
  try{
    const base={materialId:'url',version:1,name:'External source',kind:'url',url:'https://example.org/private'}
    const ready=await f.call('task.material.reference',base,'member','reference-once')
    assert.deepEqual(await f.call('task.material.reference',base,'member','reference-once'),ready)
    await assert.rejects(f.call('task.material.reference',{...base,url:'https://example.org/different'},'member','reference-once'),code('operation-conflict'))
    await f.call('task.material.publish',{materialId:'url',version:1})
    await assert.rejects(f.service.resolve({kind:'task-material',scope:f.scope,materialId:'url',version:1},'visitor',f.peer('visitor')),code('unsupported-capability'))
    assert.equal(f.stats().reads,0)
    const association={materialId:'url',version:1,linkId:'link',nodeId:f.node.nodeId,roundId:f.node.round.roundId}
    await assert.rejects(f.call('task.material.link',{...association,roundId:'foreign'}),code('scope-mismatch'))
    await assert.rejects(f.call('task.material.link',{...association,resultId:'foreign-result',resultVersion:1}),code('scope-mismatch'))
    await f.kernel.call({contractVersion:1,action:'result.submit',scope:{...f.scope,nodeId:f.node.nodeId},operationId:'result',input:{resultId:'result',roundId:f.node.round.roundId,text:'Immutable result',requirementRevision:1,flowRevision:1}},'member',f.peer('member'))
    Object.assign(association,{resultId:'result',resultVersion:1})
    const linked=await f.call('task.material.link',association,'member','link-once') as TaskMaterialReceipt
    assert.equal(linked.link?.resultId,'result');assert.equal(linked.link?.resultVersion,1)
    assert.deepEqual(await f.call('task.material.link',association,'member','link-once'),linked)
    await assert.rejects(f.call('task.material.reference',{...base,version:2},'other'),code('permission-denied'))
    await f.call('task.material.reference',{...base,version:2,url:'https://example.org/new'},'owner')
    await f.call('task.material.publish',{materialId:'url',version:2},'owner')
    const page=await f.call('task.material.list',{limit:1},'visitor') as TaskMaterialList
    assert.equal(page.hasMore,true);assert.equal(page.links[0].version,1)
    const next=await f.call('task.material.list',{limit:1,cursor:page.nextCursor},'visitor') as TaskMaterialList
    assert.equal(next.materials[0].version,2);assert.equal(next.links.length,0)
    const reference={kind:'task-material',scope:f.scope,materialId:'url',version:1}
    await f.call('task.material.reference',{materialId:'copy',version:1,name:'Pinned source',kind:'reference',reference})
    await f.call('task.material.publish',{materialId:'copy',version:1})
    await assert.rejects(f.call('task.material.reference',{materialId:'outside',version:1,name:'No cross project',kind:'reference',reference:{...reference,scope:{...f.scope,projectId:'other-project'}}}),code('scope-mismatch'))
    assert.equal((await f.call('task.material.list',{limit:10,nodeId:f.node.nodeId},'visitor') as TaskMaterialList).materials.length,1)
  }finally{await f.close()}
})

caseTest('publication receipt failure rolls back material state and sequence; concurrent retries publish once',{category:'unit',reason:'Exercises real TaskKernel and material SQL transactions in an isolated PostgreSQL schema, with a loopback object-provider fixture; no cloud-provider or installed-host acceptance is claimed.'},async()=>{
  const f=await fixture()
  try{
    await f.call('task.material.reference',{materialId:'atomic',version:1,name:'Evidence',kind:'url',url:'https://example.org/evidence'})
    const input={materialId:'atomic',version:1};f.failReceipt('publish-atomic')
    await assert.rejects(f.call('task.material.publish',input,'member','publish-atomic'),/injected receipt/)
    const before=await f.call('task.material.get',input) as {material:TaskMaterial};assert.equal(before.material.state,'ready')
    assert.equal(Number((await f.database.query<{sequence:string}>('SELECT sequence FROM task_kernel_change_heads WHERE task_id=$1',[f.scope.taskId])).rows[0].sequence),1)
    f.failReceipt()
    const [a,b]=await Promise.all([f.call('task.material.publish',input,'member','publish-atomic'),f.call('task.material.publish',input,'member','publish-atomic')])
    assert.deepEqual(a,b)
    assert.equal(Number((await f.database.query<{count:string}>("SELECT count(*) FROM task_kernel_changes WHERE task_id=$1 AND kind='material-published'",[f.scope.taskId])).rows[0].count),1)
  }finally{await f.close()}
})

caseTest('material contract rejects role and path metadata and local helper rejects symlink and oversized file',{category:'unit',reason:'Exercises real TaskKernel and material SQL transactions in an isolated PostgreSQL schema, with a loopback object-provider fixture; no cloud-provider or installed-host acceptance is claimed.'},async()=>{
  const f=await fixture()
  try{
    assert.throws(()=>checkedTaskMaterialCommand({contractVersion:1,action:'task.material.prepare',scope:f.scope,operationId:'x',input:{materialId:'x',version:1,name:'x',contentType:'text/plain',sizeBytes:taskMaterialMaxBytes+1,sha256:'0'.repeat(64)}}),/20 MiB/)
    assert.throws(()=>checkedTaskMaterialCommand({contractVersion:1,action:'task.material.get',scope:f.scope,role:'owner',input:{materialId:'x',version:1}}),/Invalid/)
    assert.throws(()=>checkedTaskMaterialCommand({contractVersion:1,action:'task.material.prepare',scope:f.scope,operationId:'x',input:{materialId:'x',version:1,name:'x',path:'/private',contentType:'text/plain',sizeBytes:1,sha256:'0'.repeat(64)}}),/safe name/)
    const real=join(f.root,'real'),alias=join(f.root,'alias');await writeFile(real,'a');await symlink(real,alias)
    const input={scope:f.scope,materialId:'x',version:1,operationId:'local',path:alias,contentType:'text/plain'}
    let calls=0;const forward=async()=>{calls++;throw new Error('Unexpected RPC')}
    const contentPlugin=f.contentPlugin('member')
    await assert.rejects(uploadTaskMaterial(f.carrier.context,input,forward,contentPlugin),/regular file/)
    const big=join(f.root,'big');await writeFile(big,Buffer.alloc(taskMaterialMaxBytes+1))
    await assert.rejects(uploadTaskMaterial(f.carrier.context,{...input,path:big},forward,contentPlugin),/20 MiB/);assert.equal(calls,0)
  }finally{await f.close()}
})

caseTest('a pending upload retry handles early create-only rejection and still requires completion verification',{category:'unit',reason:'Exercises real TaskKernel and material SQL transactions in an isolated PostgreSQL schema, with a loopback object-provider fixture; no cloud-provider or installed-host acceptance is claimed.'},async()=>{
  const f=await fixture()
  try{
    const bytes=Buffer.alloc(2*1024*1024,23),path=join(f.root,'retry.bin');await writeFile(path,bytes)
    const input={scope:f.scope,materialId:'retry',version:1,operationId:'retry',path,contentType:'application/octet-stream'}
    const forward=(command:TaskMaterialCommand)=>f.service.call(command,'member',f.peer('member'))
    const contentPlugin=f.contentPlugin('member')
    const first=await uploadTaskMaterial(f.carrier.context,input,forward,contentPlugin);assert.equal(first.transfer,'uploaded')
    const retry=await uploadTaskMaterial(f.carrier.context,input,forward,contentPlugin);assert.equal(retry.transfer,'already-present');assert.equal(retry.material.state,'upload-pending')
    const identityChangedPlugin: typeof contentPlugin = async (componentId, raw) => {
      if ((raw as { action?: string }).action === 'content.transfer.upload') throw Object.assign(new Error('account-request-identity-changed'), { status: 409 })
      return contentPlugin(componentId, raw)
    }
    await assert.rejects(uploadTaskMaterial(f.carrier.context, input, forward, identityChangedPlugin), /account-request-identity-changed/)
    assert.equal(f.stats().reads,0)
    const completed=await f.call('task.material.complete',{materialId:'retry',version:1}) as TaskMaterialReceipt
    assert.equal(completed.material.state,'ready')
    assert.equal(f.stats().reads,0,'stat-based completion performs zero server body re-reads')
  }finally{await f.close()}
})

caseTest('host upload descriptor is pinned to a pending version and freshly authorized author or Task owner',{category:'unit',reason:'Exercises real TaskKernel and material SQL transactions in an isolated PostgreSQL schema, with a loopback object-provider fixture; no cloud-provider or installed-host acceptance is claimed.'},async()=>{
  const f=await fixture()
  try{
    const bytes=Buffer.from('host relay'),prepared=await f.prepare('relay',bytes)
    assert.equal('upload' in prepared,false)
    const reference={kind:'task-material',scope:f.scope,materialId:'relay',version:1}
    const descriptor=await f.service.uploadDescriptor(reference,'member',f.peer('member'))
    assert.equal(descriptor.kind,'upload');assert.equal(descriptor.condition,'create-only');assert.equal(descriptor.sizeBytes,bytes.length);assert.equal(descriptor.sha256,sha(bytes));assert.equal(descriptor.contentType,'application/octet-stream')
    assert.match(descriptor.key,/^task-materials\/[a-f0-9]{64}-[a-f0-9-]{36}$/)
    assert.deepEqual(await f.service.uploadDescriptor(reference,'owner',f.peer('owner')),descriptor)
    await assert.rejects(f.service.uploadDescriptor(reference,'other',f.peer('other')),code('permission-denied'))
    await assert.rejects(f.service.uploadDescriptor(reference,'visitor',f.peer('visitor')),code('permission-denied'))
    await assert.rejects(f.service.uploadDescriptor({...reference,key:'foreign-object'},'member',f.peer('member')),code('invalid-input'))
    await assert.rejects(f.service.uploadDescriptor({...reference,version:2},'member',f.peer('member')),code('not-found'))
    await f.uploadViaHost('relay',1,bytes);await f.call('task.material.complete',{materialId:'relay',version:1})
    await assert.rejects(f.service.uploadDescriptor(reference,'member',f.peer('member')),code('revision-conflict'))
    f.members.delete('member')
    await assert.rejects(f.service.uploadDescriptor(reference,'member',f.peer('member')),code('permission-denied'))
  }finally{await f.close()}
})

caseTest('material discovery filters names and literal URL keywords before bounded version pagination',{category:'unit',reason:'Real material service SQL and current Task authorization must locate published versions without downloading source bytes or broadening a changed cursor.'},async()=>{
  const f=await fixture()
  try {
    for(const [materialId,name] of [['a','接口变更说明'],['b','接口变更说明'],['c','部署指南']]){
      await f.call('task.material.reference',{materialId,version:1,name,kind:'url',url:`https://example.org/${materialId}?tag=100%_literal`})
      await f.call('task.material.publish',{materialId,version:1})
    }
    const page=await f.call('task.material.list',{query:'接口 说明',kind:'url',createdBy:'member',limit:1},'visitor') as TaskMaterialList
    assert.equal(page.materials[0].materialId,'a');assert.equal(page.hasMore,true);assert.equal(f.stats().reads,0)
    const next=await f.call('task.material.list',{query:'接口 说明',kind:'url',createdBy:'member',limit:1,cursor:page.nextCursor},'visitor') as TaskMaterialList
    assert.equal(next.materials[0].materialId,'b');assert.equal(next.hasMore,false)
    await assert.rejects(f.call('task.material.list',{query:'指南',kind:'url',createdBy:'member',limit:1,cursor:page.nextCursor},'visitor'),code('invalid-input'))
    const literal=await f.call('task.material.list',{query:'100%_literal',limit:5},'visitor') as TaskMaterialList
    assert.equal(literal.materials.length,3)
    assert.deepEqual((await f.call('task.material.list',{query:'不存在',limit:5},'visitor') as TaskMaterialList).materials,[])
  }finally{await f.close()}
})

caseTest('materials upload, verify and publish without createOnlyUpload using server-side state fence and unique keys',{category:'unit',reason:'Verifies TaskMaterialsService works on stores with createOnlyUpload: false and matchChangeTagDownload: true, returns condition: none, reuses persisted unique keys on retry, and blocks post-complete overwrites with 409.'},async()=>{
  const f=await fixture({createOnlyUpload:false,matchChangeTagDownload:true})
  try{
    const bytes=Buffer.from('no-create-only-bytes'),path=join(f.root,'plain.bin');await writeFile(path,bytes)
    const input={scope:f.scope,materialId:'plain',version:1,operationId:'plain-op',path,contentType:'application/octet-stream'}
    const forward=(command:TaskMaterialCommand)=>f.service.call(command,'member',f.peer('member'))
    const prepared=await forward({contractVersion:1,action:'task.material.prepare',scope:f.scope,operationId:'plain-op',input:{materialId:'plain',version:1,name:'plain.bin',contentType:'application/octet-stream',sizeBytes:bytes.length,sha256:sha(bytes)}})
    assert.equal('upload' in (prepared as Record<string,unknown>),false)
    const reference={kind:'task-material',scope:f.scope,materialId:'plain',version:1}
    const firstDescriptor=await f.service.uploadDescriptor(reference,'member',f.peer('member'))
    assert.equal(firstDescriptor.condition,'none')
    assert.match(firstDescriptor.key,/^task-materials\/[a-f0-9]{64}-[a-f0-9-]{36}$/)
    await forward({contractVersion:1,action:'task.material.prepare',scope:f.scope,operationId:'plain-op',input:{materialId:'plain',version:1,name:'plain.bin',contentType:'application/octet-stream',sizeBytes:bytes.length,sha256:sha(bytes)}})
    assert.deepEqual(await f.service.uploadDescriptor(reference,'member',f.peer('member')),firstDescriptor)
    const uploaded=await uploadTaskMaterial(f.carrier.context,input,forward,f.contentPlugin('member'))
    assert.equal(uploaded.transfer,'uploaded');assert.equal(uploaded.material.state,'upload-pending')
    await f.call('task.material.complete',{materialId:'plain',version:1})
    await assert.rejects(f.service.uploadDescriptor(reference,'member',f.peer('member')),error=>code('revision-conflict')(error)&&(error as {status?:number}).status===409)
    const published=await f.call('task.material.publish',{materialId:'plain',version:1}) as TaskMaterialReceipt
    assert.equal(published.material.state,'published')
    await assert.rejects(f.service.uploadDescriptor(reference,'member',f.peer('member')),error=>code('revision-conflict')(error)&&(error as {status?:number}).status===409)
    const resolved=await f.service.resolve(reference,'visitor',f.peer('visitor'))
    assert.equal(resolved.kind,'object');assert.equal(resolved.condition,undefined);assert.ok(resolved.changeTag);assert.equal(resolved.sha256,sha(bytes))
    await f.prepare('tampered',bytes)
    const tamperedUpload=await f.uploadViaHost('tampered',1,Buffer.from('wrong-size'))
    assert.equal(tamperedUpload.descriptor.condition,'none');assert.equal(tamperedUpload.status,201)
    assert.notEqual(tamperedUpload.descriptor.key,firstDescriptor.key)
    await assert.rejects(f.call('task.material.complete',{materialId:'tampered',version:1}),code('content-missing'))
    assert.equal(f.stats().reads,0)
  }finally{await f.close()}
})

caseTest('materials fail closed when matchChangeTagDownload is unsupported',{category:'unit',reason:'Proves TaskMaterialsService still requires conditional download capability (matchChangeTagDownload: true) even after removing createOnlyUpload requirement.'},async()=>{
  const f=await fixture({createOnlyUpload:true,matchChangeTagDownload:false})
  try{
    const bytes=Buffer.from('no-conditional-download')
    await assert.rejects(f.prepare('blocked',bytes),error=>code('unsupported-capability')(error)&&(error as {status?:number}).status===422)
  }finally{await f.close()}
})

caseTest('TrialBasisContent prepares with Content-MD5 and stat verification without createOnlyUpload while requiring matchChangeTagDownload',{category:'unit',reason:'Verifies TrialBasisContent uploads with Content-MD5 unconditionally when createOnlyUpload is false, preserves create-only uploads when createOnlyUpload is true, verifies via stat with zero server body re-reads, and fails closed with 422 when matchChangeTagDownload is false.'},async()=>{
  const basis={participantIds:['owner'],materials:['fixed-basis'],directory:{bindingId:'b1',expectedRevision:1,selectionRevision:2}}
  const expectedSha=trialBasisDigest(basis)
  const expectedMd5=createHash('md5').update(Buffer.from(canonicalTrialBasis(basis),'utf8')).digest('base64')
  const plain=await fixture({createOnlyUpload:false,matchChangeTagDownload:true})
  try{
    const seenUploadInputs:Array<{condition:unknown;contentMd5Base64:unknown}>=[]
    const wrappedStorage:PluginObjectStorage={
      ...plain.storage,
      async createUploadAccess(input){seenUploadInputs.push({condition:input.condition,contentMd5Base64:input.contentMd5Base64});return plain.storage.createUploadAccess(input)},
    }
    const content=new TrialBasisContent(wrappedStorage)
    const first=await content.prepare('project','task-1',basis)
    assert.equal(first.sha256,expectedSha)
    assert.deepEqual(seenUploadInputs,[{condition:undefined,contentMd5Base64:expectedMd5}])
    assert.equal(plain.stats().writes,1)
    assert.equal(plain.stats().reads,0,'prepare verifies via stat with zero server body re-reads')
    const second=await content.prepare('project','task-1',basis)
    assert.deepEqual(second,first)
    assert.equal(plain.stats().writes,1,'existing content-addressed basis is not re-uploaded')
    assert.equal(plain.stats().reads,0,'existing basis is verified via stat without re-downloading')
    const resolved=await content.resolve('project','task-1',basis,expectedSha)
    assert.deepEqual(resolved,{kind:'object',key:first.key,changeTag:first.changeTag,sizeBytes:first.sizeBytes,sha256:expectedSha,contentType:'application/json',fileName:'trial-basis.json'})
    plain.objects.get(first.key)!.bytes=Buffer.from('{"short":true}')
    await assert.rejects(content.prepare('project','task-1',basis),error=>(error as {status?:number}).status===409)
  }finally{await plain.close()}

  const strict=await fixture({createOnlyUpload:true,matchChangeTagDownload:true})
  try{
    const seenUploadInputs:Array<{condition:unknown;contentMd5Base64:unknown}>=[]
    const wrappedStorage:PluginObjectStorage={
      ...strict.storage,
      async createUploadAccess(input){seenUploadInputs.push({condition:input.condition,contentMd5Base64:input.contentMd5Base64});return strict.storage.createUploadAccess(input)},
    }
    const content=new TrialBasisContent(wrappedStorage)
    const prepared=await content.prepare('project','task-2',basis)
    assert.equal(prepared.sha256,expectedSha)
    assert.deepEqual(seenUploadInputs,[{condition:{kind:'create-only'},contentMd5Base64:expectedMd5}])
    assert.equal(strict.stats().reads,0)
  }finally{await strict.close()}

  const unsupported=await fixture({createOnlyUpload:true,matchChangeTagDownload:false})
  try{
    const content=new TrialBasisContent(unsupported.storage)
    await assert.rejects(content.prepare('project','task-3',basis),error=>(error as {status?:number}).status===422&&/固定版本/.test(String(error)))
    await assert.rejects(content.resolve('project','task-3',basis,expectedSha),error=>(error as {status?:number}).status===422&&/固定版本/.test(String(error)))
  }finally{await unsupported.close()}
})

caseTest('TrialBasisContent distinguishes ordinary task context basis errors from template trial basis errors',{category:'unit',reason:'Verifies ordinary task context snapshot failures report 任务上下文依据 instead of misleadingly referencing 试运行依据, while preserving the object key namespace for existing plans.'},async()=>{
  const unsupported = await fixture({ createOnlyUpload: true, matchChangeTagDownload: false })
  try {
    const content = new TrialBasisContent(unsupported.storage)
    await assert.rejects(
      content.prepare('project-1', 'task-1', { task: { taskId: 'task-1' } }, 'task-context-basis'),
      error => (error as { status?: number }).status === 422 && (error as Error).message === '任务上下文依据需要支持固定版本的对象存储',
    )
    await assert.rejects(
      content.prepare('project-1', 'task-1', { directory: null }, 'trial-basis'),
      error => (error as { status?: number }).status === 422 && (error as Error).message === '试运行依据需要支持固定版本的对象存储',
    )
    await assert.rejects(
      content.prepare('project-1', 'task-1', { directory: null }),
      error => (error as { status?: number }).status === 422 && (error as Error).message === '试运行依据需要支持固定版本的对象存储',
    )
    await assert.rejects(
      content.resolve('project-1', 'task-1', { task: { taskId: 'task-1' } }, trialBasisDigest({ task: { taskId: 'task-1' } }), 'task-context-basis'),
      error => (error as { status?: number }).status === 422 && (error as Error).message === '任务上下文依据需要支持固定版本的对象存储',
    )
  } finally { await unsupported.close() }

  const capable = await fixture({ createOnlyUpload: false, matchChangeTagDownload: true })
  try {
    const content = new TrialBasisContent(capable.storage)
    const basis = { task: { taskId: 'task-1' }, readSequence: 1 }
    const prepared = await content.prepare('project-1', 'task-1', basis, 'task-context-basis')
    assert.ok(prepared.key.startsWith('trial-basis/'), 'persisted key namespace stays unchanged for compatibility')
    const resolved = await content.resolve('project-1', 'task-1', basis, prepared.sha256, 'task-context-basis')
    assert.equal(resolved.fileName, 'task-context-basis.json')
    assert.equal(resolved.key, prepared.key)
    await assert.rejects(
      content.resolve('project-1', 'task-1', basis, trialBasisDigest({ changed: true }), 'task-context-basis'),
      error => (error as { status?: number }).status === 409 && (error as Error).message === '任务上下文固定依据已变化',
    )
  } finally { await capable.close() }
})

caseTest('task.material.remove soft-removes unlinked task-level file and URL materials with authorization, status, idempotency and evidence guards', {
  category: 'unit',
  reason: 'Exercises real PostgreSQL task.material.remove transactions covering file/url/reference task-level materials, author/task-owner/business-owner permissions, rollback, idempotency, closed task rejection, node links, cross-task references, and template-trial pinned files.',
}, async () => {
  const f = await fixture()
  try {
    const { taskSourcesMigration } = await import('../../../domain/team-collaboration/src/service/task-sources.js')
    for (const sql of taskSourcesMigration.statements) await f.database.query(sql)

    const fileBytes = Buffer.from('wrongly uploaded task file')
    await f.prepare('file-mistake', fileBytes)
    await f.uploadViaHost('file-mistake', 1, fileBytes)
    await f.call('task.material.complete', { materialId: 'file-mistake', version: 1 }, 'member')
    await f.call('task.material.publish', { materialId: 'file-mistake', version: 1 }, 'member')

    await assert.rejects(f.call('task.material.remove', { materialId: 'file-mistake', version: 1 }, 'visitor'), code('permission-denied'))
    await assert.rejects(f.call('task.material.remove', { materialId: 'file-mistake', version: 1 }, 'other'), code('permission-denied'))

    const seqBefore = Number((await f.database.query<{ sequence: string }>('SELECT sequence FROM task_kernel_change_heads WHERE task_id=$1', [f.scope.taskId])).rows[0]!.sequence)
    f.failReceipt('remove-file-rollback')
    await assert.rejects(f.call('task.material.remove', { materialId: 'file-mistake', version: 1 }, 'member', 'remove-file-rollback'), /injected receipt/)
    f.failReceipt()
    assert.equal((await f.call('task.material.list', { limit: 10 }) as TaskMaterialList).materials.length, 1)
    assert.equal(Number((await f.database.query<{ sequence: string }>('SELECT sequence FROM task_kernel_change_heads WHERE task_id=$1', [f.scope.taskId])).rows[0]!.sequence), seqBefore)

    const removedFile = await f.call('task.material.remove', { materialId: 'file-mistake', version: 1 }, 'member', 'remove-file-1') as TaskMaterialReceipt
    assert.equal(removedFile.material.materialId, 'file-mistake')
    assert.equal(removedFile.material.removedBy, 'member')
    assert.ok(removedFile.material.removedAt)
    assert.equal(removedFile.changeSequence, seqBefore + 1)

    assert.deepEqual(await f.call('task.material.remove', { materialId: 'file-mistake', version: 1 }, 'member', 'remove-file-1'), removedFile)
    await assert.rejects(f.call('task.material.remove', { materialId: 'file-mistake', version: 2 }, 'member', 'remove-file-1'), code('operation-conflict'))

    const secondRemove = await f.call('task.material.remove', { materialId: 'file-mistake', version: 1 }, 'owner', 'remove-file-again') as TaskMaterialReceipt
    assert.equal(secondRemove.material.removedBy, 'member')
    assert.equal(secondRemove.changeSequence, undefined)
    assert.equal(Number((await f.database.query<{ sequence: string }>('SELECT sequence FROM task_kernel_change_heads WHERE task_id=$1', [f.scope.taskId])).rows[0]!.sequence), seqBefore + 1)

    assert.equal((await f.call('task.material.list', { limit: 10 }) as TaskMaterialList).materials.length, 0)
    await assert.rejects(f.call('task.material.get', { materialId: 'file-mistake', version: 1 }), code('not-found'))
    await assert.rejects(f.service.resolve({ kind: 'task-material', scope: f.scope, materialId: 'file-mistake', version: 1 }, 'member', f.peer('member')), code('not-found'))
    const contextView = await f.kernel.call({ contractVersion: 1, action: 'task.context.get', scope: f.scope }, 'member', f.peer('member')) as { work: { materials: Array<{ materialId: string }> } }
    assert.equal(contextView.work.materials.some(item => item.materialId === 'file-mistake'), false)
    await assert.rejects(f.call('task.material.link', { materialId: 'file-mistake', version: 1, linkId: 'late-link', nodeId: f.node.nodeId, roundId: f.node.round.roundId }), code('revision-conflict'))
    await assert.rejects(f.prepare('file-mistake', fileBytes), code('revision-conflict'))
    await assert.rejects(f.call('task.material.reference', { materialId: 'ref-removed', version: 1, name: 'Ref', kind: 'reference', reference: { kind: 'task-material', scope: f.scope, materialId: 'file-mistake', version: 1 } }), code('not-found'))

    const removedChanges = await f.database.query<{ kind: string; visibility: string }>(`SELECT kind,visibility FROM task_kernel_changes WHERE task_id=$1 AND kind='material-removed'`, [f.scope.taskId])
    assert.equal(removedChanges.rowCount, 1)
    assert.equal(removedChanges.rows[0]!.visibility, 'public')

    await f.call('task.material.reference', { materialId: 'url-mistake', version: 1, name: 'Wrong link', kind: 'url', url: 'https://example.org/wrong' }, 'other')
    await f.call('task.material.publish', { materialId: 'url-mistake', version: 1 }, 'other')
    await assert.rejects(f.call('task.material.remove', { materialId: 'url-mistake', version: 1 }, 'member'), code('permission-denied'))

    const beforeTransfer = await f.kernel.call({ contractVersion: 1, action: 'task.view.get', scope: f.scope }, 'owner', f.peer('owner')) as { task: { revision: number } }
    await f.kernel.call({ contractVersion: 1, action: 'task.owner.transfer', scope: f.scope, operationId: randomUUID(), expected: { taskRevision: beforeTransfer.task.revision }, input: { ownerId: 'member', reason: 'Transfer task owner' } }, 'owner', f.peer('owner'))

    const removedUrl = await f.call('task.material.remove', { materialId: 'url-mistake', version: 1 }, 'owner') as TaskMaterialReceipt
    assert.equal(removedUrl.material.removedBy, 'owner')
    assert.equal((await f.call('task.material.list', { limit: 10 }) as TaskMaterialList).materials.length, 0)

    await f.call('task.material.reference', { materialId: 'url-by-other', version: 1, name: 'Other link', kind: 'url', url: 'https://example.org/other' }, 'other')
    await f.call('task.material.publish', { materialId: 'url-by-other', version: 1 }, 'other')
    const removedByTaskOwner = await f.call('task.material.remove', { materialId: 'url-by-other', version: 1 }, 'member') as TaskMaterialReceipt
    assert.equal(removedByTaskOwner.material.removedBy, 'member')

    await f.call('task.material.reference', { materialId: 'draft-url', version: 1, name: 'Draft', kind: 'url', url: 'https://example.org/draft' }, 'member')
    await assert.rejects(f.call('task.material.remove', { materialId: 'draft-url', version: 1 }, 'member'), code('revision-conflict'))
    await f.prepare('draft-file', Buffer.from('draft'))
    await assert.rejects(f.call('task.material.remove', { materialId: 'draft-file', version: 1 }, 'member'), code('revision-conflict'))

    const linkedBytes = Buffer.from('node deliverable')
    await f.prepare('linked-file', linkedBytes)
    await f.uploadViaHost('linked-file', 1, linkedBytes)
    await f.call('task.material.complete', { materialId: 'linked-file', version: 1 }, 'member')
    await f.call('task.material.publish', { materialId: 'linked-file', version: 1 }, 'member')
    await f.call('task.material.link', { materialId: 'linked-file', version: 1, linkId: 'node-link-1', nodeId: f.node.nodeId, roundId: f.node.round.roundId }, 'member')
    await assert.rejects(f.call('task.material.remove', { materialId: 'linked-file', version: 1 }, 'member'), code('revision-conflict'))

    await f.call('task.material.reference', { materialId: 'referenced-url', version: 1, name: 'Referenced', kind: 'url', url: 'https://example.org/referenced' }, 'member')
    await f.call('task.material.publish', { materialId: 'referenced-url', version: 1 }, 'member')
    await f.call('task.material.reference', { materialId: 'ref-copy', version: 1, name: 'Copy', kind: 'reference', reference: { kind: 'task-material', scope: f.scope, materialId: 'referenced-url', version: 1 } }, 'member')
    await f.call('task.material.publish', { materialId: 'ref-copy', version: 1 }, 'member')
    await assert.rejects(f.call('task.material.remove', { materialId: 'referenced-url', version: 1 }, 'member'), code('revision-conflict'))
    const removedRef = await f.call('task.material.remove', { materialId: 'ref-copy', version: 1 }, 'member') as TaskMaterialReceipt
    assert.equal(removedRef.material.removedBy, 'member')
    const removedTarget = await f.call('task.material.remove', { materialId: 'referenced-url', version: 1 }, 'member') as TaskMaterialReceipt
    assert.equal(removedTarget.material.removedBy, 'member')

    const trialBytes = Buffer.from('pinned trial file')
    await f.prepare('trial-pinned', trialBytes)
    await f.uploadViaHost('trial-pinned', 1, trialBytes)
    await f.call('task.material.complete', { materialId: 'trial-pinned', version: 1 }, 'member')
    await f.call('task.material.publish', { materialId: 'trial-pinned', version: 1 }, 'member')
    const trialTaskId = randomUUID()
    await f.database.query(
      `INSERT INTO task_kernel_tasks(id,project_id,title,owner_id,purpose,type_key,type_name,template_ref,revision,requirement_revision,flow_revision,cycle,status,started,created_by)
       VALUES($1,$2,'Trial','owner','template-trial','default','试运行','{"kind":"draft-snapshot","id":"tpl-1","revision":1}'::jsonb,1,1,1,1,'not-started',false,'owner')`,
      [trialTaskId, f.scope.projectId],
    )
    await f.database.query(
      `INSERT INTO task_kernel_versions(task_id,kind,revision,body,actor_id) VALUES($1,'template',1,$2::jsonb,'owner')`,
      [trialTaskId, JSON.stringify({ trialBasis: { files: [{ name: 'trial-pinned.bin', contentType: 'application/octet-stream', sizeBytes: trialBytes.length, sha256: sha(trialBytes), reference: { kind: 'task-material', scope: f.scope, materialId: 'trial-pinned', version: 1 } }] } })],
    )
    await assert.rejects(f.call('task.material.remove', { materialId: 'trial-pinned', version: 1 }, 'owner'), code('revision-conflict'))

    await f.call('task.material.reference', { materialId: 'closed-task-url', version: 1, name: 'Closed', kind: 'url', url: 'https://example.org/closed' }, 'member')
    await f.call('task.material.publish', { materialId: 'closed-task-url', version: 1 }, 'member')
    const currentView = await f.kernel.call({ contractVersion: 1, action: 'task.view.get', scope: f.scope }, 'owner', f.peer('owner')) as { task: { revision: number } }
    await f.kernel.call({ contractVersion: 1, action: 'task.cancel', scope: f.scope, operationId: randomUUID(), expected: { taskRevision: currentView.task.revision }, input: { reason: 'Close task' } }, 'owner', f.peer('owner'))
    await assert.rejects(f.call('task.material.remove', { materialId: 'closed-task-url', version: 1 }, 'owner'), code('revision-conflict'))

    await assert.rejects(f.call('task.material.remove', { materialId: 'missing', version: 1 }, 'owner'), code('not-found'))
  } finally { await f.close() }
})

caseTest('cross-task material reference and task.material.remove serialize without deadlock or broken references', {
  category: 'unit',
  reason: 'Exercises real PostgreSQL concurrent transactions across two tasks in the same project, proving canonical task locking prevents AB-BA deadlocks and closes the cross-task race between published() checks, reference inserts, and soft removal.',
}, async () => {
  const f = await fixture()
  try {
    const taskBId = randomUUID()
    const scopeA = f.scope
    const scopeB = { projectId: scopeA.projectId, taskId: taskBId }
    await f.kernel.call({
      contractVersion: 1,
      action: 'task.create',
      scope: scopeB,
      operationId: randomUUID(),
      input: f.configuration.prepare(scopeB.taskId, {
        title: 'Task B',
        goal: 'Cross-task material references',
        completionCriteria: 'Verified',
        nodeId: 'node-b',
        nodeTitle: 'Work B',
        ownerId: 'member',
      }),
    }, 'owner', f.peer('owner'))

    const callScope = (service: TaskMaterialsService, scope: typeof scopeA, action: string, input: object, subject = 'member', operationId = randomUUID()) =>
      service.call({ contractVersion: 1, action, scope, input, ...(['task.material.list', 'task.material.get'].includes(action) ? {} : { operationId }) }, subject, f.peer(subject))

    const publishUrl = async (scope: typeof scopeA, materialId: string) => {
      await callScope(f.service, scope, 'task.material.reference', { materialId, version: 1, name: `${materialId}.url`, kind: 'url', url: `https://tracker.example.internal/item/${materialId}` })
      await callScope(f.service, scope, 'task.material.publish', { materialId, version: 1 })
    }

    await publishUrl(scopeA, 'race-pre-tx')
    let hitPreTxBarrier!: () => void
    const preTxReached = new Promise<void>(resolve => { hitPreTxBarrier = resolve })
    let releasePreTxBarrier!: () => void
    const preTxContinue = new Promise<void>(resolve => { releasePreTxBarrier = resolve })
    const pausedPreTxDb: PluginDatabase = { dialect: 'postgres', schema: 'team_collaboration',
      query: <Row>(sql: string, params?: unknown[]) => f.database.query<Row>(sql, params),
      async transaction(body) {
        hitPreTxBarrier()
        await preTxContinue
        return f.database.transaction(body)
      },
    }
    const pausedRefService = new TaskMaterialsService(pausedPreTxDb, f.storage, f.kernel)
    const refPromise1 = assert.rejects(
      callScope(pausedRefService, scopeB, 'task.material.reference', {
        materialId: 'ref-race-1',
        version: 1,
        name: 'Ref 1',
        kind: 'reference',
        reference: { kind: 'task-material', scope: scopeA, materialId: 'race-pre-tx', version: 1 },
      }),
      code('not-found'),
    )
    await preTxReached
    await callScope(f.service, scopeA, 'task.material.remove', { materialId: 'race-pre-tx', version: 1 })
    releasePreTxBarrier()
    await refPromise1

    await publishUrl(scopeA, 'race-remove-first')
    let removeLocked!: () => void
    const removeLockHeld = new Promise<void>(resolve => { removeLocked = resolve })
    let releaseRemove!: () => void
    const allowRemoveFinish = new Promise<void>(resolve => { releaseRemove = resolve })
    const removeHoldDb: PluginDatabase = { dialect: 'postgres', schema: 'team_collaboration',
      query: <Row>(sql: string, params?: unknown[]) => f.database.query<Row>(sql, params),
      transaction: body => f.database.transaction(tx => body({ dialect: 'postgres', schema: 'team_collaboration',
        async query<Row>(sql: string, params?: unknown[]) {
          const res = await tx.query<Row>(sql, params)
          if (sql.includes('FROM task_kernel_tasks') && sql.includes('FOR UPDATE')) {
            removeLocked()
            await allowRemoveFinish
          }
          return res
        },
      })),
    }
    const holdingRemoveService = new TaskMaterialsService(removeHoldDb, f.storage, f.kernel)
    const removeFirstPromise = callScope(holdingRemoveService, scopeA, 'task.material.remove', { materialId: 'race-remove-first', version: 1 })
    await removeLockHeld
    const refSecondPromise = assert.rejects(
      callScope(f.service, scopeB, 'task.material.reference', {
        materialId: 'ref-race-2',
        version: 1,
        name: 'Ref 2',
        kind: 'reference',
        reference: { kind: 'task-material', scope: scopeA, materialId: 'race-remove-first', version: 1 },
      }),
      code('not-found'),
    )
    await new Promise(resolve => setTimeout(resolve, 40))
    releaseRemove()
    await Promise.all([removeFirstPromise, refSecondPromise])

    await publishUrl(scopeA, 'race-ref-first')
    let refLocked!: () => void
    const refLockHeld = new Promise<void>(resolve => { refLocked = resolve })
    let releaseRef!: () => void
    const allowRefFinish = new Promise<void>(resolve => { releaseRef = resolve })
    const refHoldDb: PluginDatabase = { dialect: 'postgres', schema: 'team_collaboration',
      query: <Row>(sql: string, params?: unknown[]) => f.database.query<Row>(sql, params),
      transaction: body => f.database.transaction(tx => body({ dialect: 'postgres', schema: 'team_collaboration',
        async query<Row>(sql: string, params?: unknown[]) {
          const res = await tx.query<Row>(sql, params)
          if (sql.includes('FROM task_kernel_tasks') && sql.includes('FOR UPDATE')) {
            refLocked()
            await allowRefFinish
          }
          return res
        },
      })),
    }
    const holdingRefService = new TaskMaterialsService(refHoldDb, f.storage, f.kernel)
    const refFirstPromise = callScope(holdingRefService, scopeB, 'task.material.reference', {
      materialId: 'ref-race-3',
      version: 1,
      name: 'Ref 3',
      kind: 'reference',
      reference: { kind: 'task-material', scope: scopeA, materialId: 'race-ref-first', version: 1 },
    })
    await refLockHeld
    const removeSecondPromise = assert.rejects(
      callScope(f.service, scopeA, 'task.material.remove', { materialId: 'race-ref-first', version: 1 }),
      code('revision-conflict'),
    )
    await new Promise(resolve => setTimeout(resolve, 40))
    releaseRef()
    await Promise.all([refFirstPromise, removeSecondPromise])
    await callScope(f.service, scopeB, 'task.material.publish', { materialId: 'ref-race-3', version: 1 })
    const stillVisible = await callScope(f.service, scopeA, 'task.material.get', { materialId: 'race-ref-first', version: 1 }) as { material: TaskMaterial }
    assert.equal(stillVisible.material.materialId, 'race-ref-first')

    await publishUrl(scopeA, 'bidir-a')
    await publishUrl(scopeB, 'bidir-b')
    await Promise.all([
      callScope(f.service, scopeA, 'task.material.reference', {
        materialId: 'ref-from-a',
        version: 1,
        name: 'A -> B',
        kind: 'reference',
        reference: { kind: 'task-material', scope: scopeB, materialId: 'bidir-b', version: 1 },
      }),
      callScope(f.service, scopeB, 'task.material.reference', {
        materialId: 'ref-from-b',
        version: 1,
        name: 'B -> A',
        kind: 'reference',
        reference: { kind: 'task-material', scope: scopeA, materialId: 'bidir-a', version: 1 },
      }),
    ])
  } finally { await f.close() }
})

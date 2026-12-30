// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, request } from 'node:http'
import { Pool } from 'pg'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import type { PluginDatabase, PluginDatabaseTransaction } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { PluginObjectStorage, UploadAccess } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import type { CallBusinessPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { TaskKernelService } from '../../../domain/team-collaboration/src/service/task-kernel.js'
import { taskKernelMigration } from '../../../domain/team-collaboration/src/service/task-kernel-migration.js'
import { TaskMaterialsService, taskMaterialsMigration } from '../../../domain/team-collaboration/src/service/task-materials.js'
import { deliverTaskMaterial, uploadTaskMaterial, taskMaterialCli, taskMaterialCliCall } from '../../../domain/team-collaboration/src/client/task-materials.js'
import { resolvedBusinessCliScope } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import { checkWorkInvocationAuthority } from '@icode-teams/plugin-sdk/foundation/agent-runtime'
import { scopedPluginCliValues } from '../../../../framework/shared/plugin-validation/cli-scope.js'
import { taskAssistantSessionScope } from '../../../domain/team-collaboration/src/shared/assistant-scope.js'
import type { TaskView } from '../../../domain/team-collaboration/contracts/task-kernel.js'
import { checkedTaskMaterialCommand, taskMaterialMaxBytes, type TaskMaterial, type TaskMaterialCommand, type TaskMaterialList, type TaskMaterialReceipt } from '../../../domain/team-collaboration/contracts/task-materials.js'

import { fixture, sha } from '../../support/team-collaboration/task-materials-fixture.js'

flowTest('one-step PRD delivery keeps identical-byte revisions in one current association and freezes the adopted version', {category:'business',timeout:30000}, async flow => {
  const f=await fixture()
  try {
    const bytes=Buffer.from('one PRD, immutable history'),path=join(f.root,'prd.md');await writeFile(path,bytes)
    const forward=(command:TaskMaterialCommand)=>f.service.call(command,'member',f.peer('member'))
    const input={scope:f.scope,materialId:'prd',version:1,operationId:'deliver-v1',path,contentType:'text/markdown',nodeId:f.node.nodeId,roundId:f.node.round.roundId,linkId:'prd-v1',resultId:'prd-result',resultVersion:1 as const,deliverableKey:'prd'}
    await f.kernel.call({contractVersion:1,action:'result.submit',scope:{...f.scope,nodeId:f.node.nodeId},operationId:'prd-result',input:{resultId:'prd-result',roundId:f.node.round.roundId,text:'PRD conclusion',requirementRevision:1,flowRevision:1}},'member',f.peer('member'))
    await observedOperation(flow,()=>f.carrier.records,{name:'collab.task.material.transfer',componentId:'team-collaboration',terminal:'ok',event:'collab.task.material.bytes'},async (check:Assertions)=>{
      const receipt=await deliverTaskMaterial(f.carrier.context,input,forward,f.contentPlugin())
      check.equal(receipt.stage,'linked');check.equal(receipt.material.sourcePath,undefined)
    })
    await observedOperation(flow,()=>f.carrier.records,{name:'collab.task.material.transfer',componentId:'team-collaboration',terminal:'ok',event:'collab.task.material.bytes'},async (check:Assertions)=>{
      const v2={...input,version:2,operationId:'deliver-v2',linkId:'prd-v2',expectedLinkId:'prd-v1'}
      const receipt=await deliverTaskMaterial(f.carrier.context,v2,forward,f.contentPlugin())
      check.equal(receipt.material.file?.sha256,sha(bytes))
      await deliverTaskMaterial(f.carrier.context,{...v2,operationId:'deliver-v2-again',linkId:'another-link'},forward,f.contentPlugin())
      const list=await f.call('task.material.list',{limit:10}) as TaskMaterialList
      check.equal(list.materials.length,2);check.equal(list.links.length,2)
      check.deepEqual(list.links.filter(item=>item.current).map(item=>item.version),[2])
      const view=await f.kernel.call({contractVersion:1,action:'task.view.get',scope:f.scope},'member',f.peer('member')) as any
      await f.kernel.call({contractVersion:1,action:'node.complete',scope:{...f.scope,nodeId:f.node.nodeId},operationId:'prd-complete',expected:{taskRevision:view.task.revision,nodeRevision:view.nodes[0].revision,roundId:f.node.round.roundId},input:{resultRefs:[{resultId:'prd-result',version:1}],reason:'adopt PRD',taskGoalAchieved:true}},'member',f.peer('member'))
      const saved=await f.database.query<{body:{adoptedMaterials:Array<{version:number}>}}>("SELECT body FROM task_kernel_decisions WHERE task_id=$1 AND kind='node-complete'",[f.scope.taskId])
      check.deepEqual(saved.rows[0].body.adoptedMaterials.map(item=>item.version),[2])
    })
  } finally { await f.close() }
})

flowTest('node launch material delivery selects another node and preserves service permission and identity fences', {category:'business',timeout:30000},async flow=>{
  const f=await fixture()
  try {
    const view=await f.kernel.call({contractVersion:1,action:'task.view.get',scope:f.scope},'owner',f.peer('owner')) as TaskView
    await f.kernel.call({contractVersion:1,action:'task.flow.apply',scope:f.scope,operationId:randomUUID(),expected:{taskRevision:view.task.revision},input:{
      nodes:[{...view.flow.nodes[0],impact:'keep'},{nodeId:'design',title:'方案设计',required:true,ownerId:'member',impact:'keep'}],
      edges:[{id:'analysis-design',from:f.node.nodeId,to:'design',kind:'dependency'}],reason:'Test node launch continuation',
      expectedNodes:view.nodes.map(n=>({nodeId:n.nodeId,nodeRevision:n.revision,roundId:n.round.roundId})),
    }},'owner',f.peer('owner'))
    const next=await f.kernel.call({contractVersion:1,action:'node.get',scope:{...f.scope,nodeId:'design'},input:{}},'member',f.peer('member')) as {node:{round:{roundId:string}}}
    const identity={contractVersion:1 as const,subject:'member',serviceBindingId:'sha256:'+'a'.repeat(64)}
    const invocation={contractVersion:1 as const,componentId:'team-collaboration',scope:{...f.scope,nodeId:f.node.nodeId},authority:{subject:identity.subject,serviceBindingId:identity.serviceBindingId},source:{sessionId:'original-node-session',cwd:f.root,owner:{adapterId:'chrys',instanceId:'/icode',environment:'local' as const}},locator:{requestId:'node-launch',componentId:'team-collaboration'}}
    const command=taskMaterialCli.find(c=>c.id==='task-material-deliver')!
    const scope=resolvedBusinessCliScope(taskAssistantSessionScope(invocation.scope),'test',invocation,taskMaterialCli.map(c=>({...c,componentId:'team-collaboration'})))
    const path=join(f.root,'design.md'),bytes=Buffer.from('# Design\nSelected node evidence\n');await writeFile(path,bytes)
    const payload={materialId:'design-doc',version:1,path,contentType:'text/markdown',nodeId:'design',roundId:next.node.round.roundId}
    const run=(materialId:string,current=identity)=>taskMaterialCliCall(f.carrier.context,{action:command.action,values:scopedPluginCliValues(scope,'team-collaboration',command.id,{'operation-id':'deliver-'+materialId,input:JSON.stringify({...payload,materialId})},{...command,componentId:'team-collaboration',componentVersion:'1.0.0'})},async(c,original)=>{
      if(!original)throw new Error('Original invocation must be retained')
      checkWorkInvocationAuthority(original,current)
      return f.service.call(c,'member',f.peer('member'))
    },f.contentPlugin())
    await observedOperation(flow,()=>f.carrier.records,{name:'collab.task.material.transfer',componentId:'team-collaboration',terminal:'ok',event:'collab.task.material.bytes'},async (check:Assertions)=>{
      const delivered=await run('design-doc');check.equal(delivered.status,'ok')
      const listed=await f.call('task.material.list',{nodeId:'design',limit:20}) as TaskMaterialList
      check.equal(listed.materials[0].file?.sha256,sha(bytes));check.equal(listed.links[0].nodeId,'design')
      const original=await f.call('task.material.list',{nodeId:f.node.nodeId,limit:20}) as TaskMaterialList
      check.equal(original.links.length,0);check.equal(invocation.scope.nodeId,f.node.nodeId)
      const before=f.stats().writes
      const changed=await run('changed-account',{...identity,subject:'other'});check.equal(changed.status,'rejected')
      f.members.delete('member')
      const denied=await run('denied');check.equal(denied.status,'rejected')
      if(denied.status==='rejected')check.equal(denied.error.code,'permission-denied')
      check.equal(f.stats().writes,before)
      const pending=await f.database.query('SELECT material_id FROM task_kernel_material_versions WHERE material_id=$1',['denied'])
      check.equal(pending.rowCount,0)
    })
  } finally {await f.close()}
})

flowTest('Task material explicit file upload publishes verified bytes and retries preserve one public Task change', {category:'business',timeout:30000},async flow=>{
  const f=await fixture()
  try{
    const bytes=Buffer.alloc(2*1024*1024+3,61),path=join(f.root,'evidence.bin');await writeFile(path,bytes)
    const input={scope:f.scope,materialId:'evidence',version:1,operationId:'upload-once',path,contentType:'application/octet-stream'}
    const calls:TaskMaterialCommand[]=[]
    const forward=async(command:TaskMaterialCommand)=>{calls.push(command);return f.service.call(command,'member',f.peer('member'))}
    const contentPlugin=f.contentPlugin('member')
    await observedOperation(flow,()=>f.carrier.records,{name:'collab.task.material.transfer',componentId:'team-collaboration',terminal:'ok',event:'collab.task.material.bytes'},async (check:Assertions)=>{
      const uploaded=await uploadTaskMaterial(f.carrier.context,input,forward,contentPlugin)
      check.equal(uploaded.material.state,'upload-pending');check.equal(uploaded.transfer,'uploaded')
      await f.call('task.material.complete',{materialId:'evidence',version:1},'member','complete-once')
      const receipt=await f.call('task.material.publish',{materialId:'evidence',version:1},'member','publish-once') as TaskMaterialReceipt
      check.equal(receipt.material.state,'published');check.equal(receipt.changeSequence,2)
      const replay=await uploadTaskMaterial(f.carrier.context,input,forward,contentPlugin)
      check.equal(replay.material.state,'published');check.equal(replay.transfer,'already-verified')
      check.deepEqual(f.stats(),{reads:0,writes:1});check.ok(!JSON.stringify(calls).includes(f.root))
      const descriptor=await f.service.resolve({kind:'task-material',scope:f.scope,materialId:'evidence',version:1},'visitor',f.peer('visitor'))
      check.equal(descriptor.sha256,sha(bytes));check.equal(descriptor.sizeBytes,bytes.length)
      const page=await f.call('task.material.list',{limit:10},'visitor') as TaskMaterialList
      check.equal(page.materials.length,1);check.equal(page.materials[0].file?.sha256,sha(bytes))
      const changes=await f.database.query<{kind:string;visibility:string}>('SELECT kind,visibility FROM task_kernel_changes WHERE task_id=$1 ORDER BY sequence',[f.scope.taskId])
      check.deepEqual(changes.rows.map(x=>x.kind),['task.create','material-published']);check.equal(changes.rows[1].visibility,'public')
      await f.call('task.material.reference',{materialId:'pinned',version:1,name:'Pinned file',kind:'reference',reference:{kind:'task-material',scope:f.scope,materialId:'evidence',version:1}})
      await f.call('task.material.publish',{materialId:'pinned',version:1})
      check.deepEqual(await f.service.resolve({kind:'task-material',scope:f.scope,materialId:'pinned',version:1},'visitor',f.peer('visitor')),descriptor)
    })
  }finally{await f.close()}
})

flowTest('Task material file upload, completion, publication and download succeed when createOnlyUpload is false and matchChangeTagDownload is true', {category:'business',timeout:30000},async flow=>{
  const f=await fixture({createOnlyUpload:false,matchChangeTagDownload:true})
  try{
    const bytes=Buffer.alloc(512*1024+7,42),path=join(f.root,'plain-evidence.bin');await writeFile(path,bytes)
    const input={scope:f.scope,materialId:'plain-evidence',version:1,operationId:'plain-upload-once',path,contentType:'application/octet-stream'}
    const forward=(command:TaskMaterialCommand)=>f.service.call(command,'member',f.peer('member'))
    const contentPlugin=f.contentPlugin('member')
    await observedOperation(flow,()=>f.carrier.records,{name:'collab.task.material.transfer',componentId:'team-collaboration',terminal:'ok',event:'collab.task.material.bytes'},async (check:Assertions)=>{
      const uploaded=await uploadTaskMaterial(f.carrier.context,input,forward,contentPlugin)
      check.equal(uploaded.material.state,'upload-pending');check.equal(uploaded.transfer,'uploaded')
      const pendingDescriptor=await f.service.uploadDescriptor({kind:'task-material',scope:f.scope,materialId:'plain-evidence',version:1},'member',f.peer('member'))
      check.equal(pendingDescriptor.condition,'none')
      await f.call('task.material.complete',{materialId:'plain-evidence',version:1},'member','plain-complete-once')
      await check.rejects(f.service.uploadDescriptor({kind:'task-material',scope:f.scope,materialId:'plain-evidence',version:1},'member',f.peer('member')),/pending file version/)
      const receipt=await f.call('task.material.publish',{materialId:'plain-evidence',version:1},'member','plain-publish-once') as TaskMaterialReceipt
      check.equal(receipt.material.state,'published');check.equal(receipt.changeSequence,2)
      const replay=await uploadTaskMaterial(f.carrier.context,input,forward,contentPlugin)
      check.equal(replay.material.state,'published');check.equal(replay.transfer,'already-verified')
      const descriptor=await f.service.resolve({kind:'task-material',scope:f.scope,materialId:'plain-evidence',version:1},'visitor',f.peer('visitor'))
      check.equal(descriptor.sha256,sha(bytes));check.equal(descriptor.sizeBytes,bytes.length);check.ok(descriptor.changeTag)
    })
  }finally{await f.close()}
})

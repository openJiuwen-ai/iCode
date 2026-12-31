// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { configureGroupAdministrators, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { packProjectManagementService } from '../../../foundation/project-management/src/service/pack.js'
import { packDataPlatformServer } from '../../../domain/data-platform/src/service/pack.js'
import { packSessionManagementServer } from '../../../domain/session-management/src/service/pack.js'
import { packEnterpriseConnectionsService } from '../../../domain/enterprise-connections/src/service/pack.js'
import { packCollaborationWorkflowService } from '../../../domain/collaboration-workflow/src/service/pack.js'
import { packTeamCollaborationService } from '../../../domain/team-collaboration/src/service/pack.js'
import { packedScmPlatformArtifact } from '../../support/scm/scm-platform-artifact.js'
import { observationDigestPayload } from '@icode-teams/plugin-sdk/foundation/connection-vault'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'

flowTest('authenticated Task source adoption fixes provider evidence and keeps current state and private sharing separate through host restart', {category:'business',timeout:120000}, async flow=>{
  const root=await mkdtemp(join(realpathSync(tmpdir()),'task-sources-host-')),databaseName='sources_'+randomUUID().replaceAll('-',''),admin=new Pool({connectionString:testPgOptions().url,max:1}),records:TelemetryRecord[]=[]
  let app:Awaited<ReturnType<typeof createBusinessHost>>|undefined,created=false,tokenAllowed=true,failSecondPage=false
  let external={number:7,title:'Observed source',body:'固定的外部材料🙂',state:'open',updated_at:'2026-11-01T00:00:00Z',html_url:'https://github.example/team/repo/issues/7'}
  let extraIssue:typeof external|undefined
  const historical={number:8,title:'Historical issue',body:null,state:'closed',updated_at:'2026-11-01T00:00:00Z',html_url:'https://github.example/team/repo/issues/8'}
  const github=createServer((req,res)=>{
    if(!tokenAllowed||req.headers.authorization!=='Bearer isolated-member-pat'){res.writeHead(403);res.end('{}');return}
    const repo={id:321,full_name:'team/repo',html_url:'https://github.example/team/repo',private:true}
    const second=req.url?.includes('&page=2')
    if(req.url?.startsWith('/repos/team/repo/issues?')&&second&&failSecondPage){res.writeHead(502);res.end('{}');return}
    if(req.url?.startsWith('/repos/team/repo/issues?')&&!second)res.setHeader('link',`<${apiBase}/repos/team/repo/issues?page=2>; rel="next"`)
    const body=req.url==='/user'?{id:77,login:'member'}:req.url?.startsWith('/user/repos?')?[repo]:req.url==='/repositories/321'||req.url==='/repos/team/repo'?repo:req.url==='/repos/team/repo/issues/7'?external:req.url==='/repos/team/repo/issues/8'?historical:extraIssue&&req.url===`/repos/team/repo/issues/${extraIssue.number}`?extraIssue:req.url?.startsWith('/repos/team/repo/issues?')?(second?[historical]:[extraIssue??external,{...external,number:9,pull_request:{url:'https://github.example/pulls/9'}}]):undefined
    res.writeHead(body?200:404,{'content-type':'application/json'});res.end(JSON.stringify(body??{}))
  })
  github.listen(0,'127.0.0.1');await once(github,'listening')
  const apiBase=`http://127.0.0.1:${(github.address() as {port:number}).port}`
  const witness=bindObservedOperation(flow,()=>records,{name:'service.http.request',componentId:'teams-business-host',terminal:'ok',checkpoints:{adopted:{event:'http.request.result',attributes:{'http.response.status_code':200}}}})
  try{
    await witness.checkpoint('adopted',async(a:Assertions)=>{
      await admin.query(`CREATE DATABASE "${databaseName}"`);created=true
      const pgUrl=new URL(testPgOptions().url);pgUrl.pathname='/'+databaseName
      const keys=generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}})
      const options={dataDir:root,token:'management',callToken:'service',publicKey:keys.publicKey,authorizerComponentId:'account-access-server',pg:{url:pgUrl.href,maxConnections:8},backgroundJobs:{batchTimeoutMs:8_000,leaseMs:16_000,pollIntervalMs:100},recordTelemetry:(record:TelemetryRecord)=>records.push(record),githubApp:{apiBase,tokenEncryptionKey:'isolated-host-encryption-key'},objectStorage:{schemaVersion:1 as const,stores:{local:{provider:'fs' as const,root:join(root,'objects'),basePrefix:'task-sources/'}},bindings:{'account-access-server':{store:'local',permissions:['upload','download','stat','delete'] as ('upload'|'download'|'stat'|'delete')[],maxUploadBytes:2*1024*1024,maxAccessTtlSeconds:60},'team-collaboration-server':{store:'local',permissions:['upload','download','stat'] as ('upload'|'download'|'stat')[],maxUploadBytes:20*1024*1024,maxAccessTtlSeconds:60},'data-platform-server':{store:'local',permissions:['upload','download','stat'] as ('upload'|'download'|'stat')[],maxUploadBytes:256*1024*1024,maxAccessTtlSeconds:300}}}}
      app=await createBusinessHost(options)
      const call=async(component:string,input:unknown,token?:string)=>{const headers={'content-type':'application/json',...(token?{authorization:`Bearer ${token}`}:{})};traceHeaders(headers);const r=await fetch(`${app!.url}/business/${component}/call`,{method:'POST',headers,body:JSON.stringify({input})});return {status:r.status,body:await r.json() as any}}
      const ok=async(component:string,input:unknown,token?:string)=>{const r=await call(component,input,token);a.equal(r.status,200,JSON.stringify(r.body));return r.body}
      const applyArtifact=async(id:string,version:string,bytes:Buffer)=>{
        const artifact=JSON.parse(bytes.toString())as{dependencies?:unknown;hostApi:string}
        const release={componentId:id,version,dependencies:artifact.dependencies,hostApi:artifact.hostApi,publisher:'test',type:'feature',artifact:'artifact.json',sha256:sha256(bytes),signature:signRelease(keys.privateKey,id,version,sha256(bytes))}
        const r:Response=await fetch(app!.url+'/components/apply',{method:'POST',headers:{authorization:'Bearer management','content-type':'application/json'},body:JSON.stringify({release,artifact:bytes.toString('base64')})});a.equal(r.status,200,`${id}: ${await r.text()}`)
      }
      await applyArtifact('scm-platform-server','0.2.8',await packedScmPlatformArtifact('0.2.8'))
      for(const [id,pack] of [['account-access-server',packAccountService],['team-groups-server',packTeamGroupsService],['project-management-server',packProjectManagementService],['data-platform-server',packDataPlatformServer],['session-management-server',packSessionManagementServer],['enterprise-connections-server',packEnterpriseConnectionsService],['collaboration-workflow-server',packCollaborationWorkflowService],['team-collaboration-server',packTeamCollaborationService]] as const){
        const version=id==='account-access-server'?'4.0.15':id==='team-groups-server'?'2.0.4':id==='enterprise-connections-server'?'2.0.4':'1.2.0',file=join(root,id+'.json');await pack(version,file)
        await applyArtifact(id,version,await readFile(file))
      }
      const register=(username:string)=>ok('account-access-server',{action:'register',username,password:username+'-password'})
      const owner=await register('source-owner'),member=await register('source-member'),publicViewer=await register('source-public')
      await configureGroupAdministrators(app.url,'management',[owner.userId])
      const team=await ok('team-groups-server',{action:'create',name:'Source team'},owner.accessToken)
      await ok('team-groups-server',{action:'add-member',groupId:team.id,userId:member.userId},owner.accessToken)
      const projectId=randomUUID(),taskId=randomUUID(),scope={projectId,taskId}
      await ok('project-management-server',{action:'project.create',operationId:'project',projectId,teamId:team.id,definition:{name:'Sources',description:'',businessOwnerId:owner.userId,visibility:'public',repository:{repositoryId:'primary',remoteUrl:'https://github.com/team/repo.git',identity:'github.com/team/repo',external:{provider:'github',instance:apiBase,repositoryId:'321'}},resources:[]}},owner.accessToken)
      const task=(input:unknown,token=member.accessToken)=>ok('team-collaboration-server',input,token)
      await task({contractVersion:1,action:'task.create',scope,operationId:'create',input:{title:'Use fixed evidence',goal:'Original goal',completionCriteria:'Original acceptance'}})
      const list={contractVersion:1,action:'task.source.list',scope,input:{limit:10}}
      a.deepEqual((await task(list)).sources,[])
      const {connection}=await ok('enterprise-connections-server',{contractVersion:2,teamId:team.id,action:'connection.connect-once',provider:'github',name:'Source authorization',projectIds:[projectId],operationId:'authorize-source',expectedRevision:0,token:'isolated-member-pat'},owner.accessToken)
      a.equal(JSON.stringify(connection).includes('isolated-member-pat'),false)
      const checked=await ok('enterprise-connections-server',{contractVersion:2,teamId:team.id,action:'connection.check',connectionId:connection.connectionId,expectedRevision:connection.revision},owner.accessToken) as {lastCheck:{outcome:string}}
      a.equal(checked.lastCheck.outcome,'passed')
      const repositories=await ok('enterprise-connections-server',{contractVersion:2,teamId:team.id,action:'repository.list',projectId,connectionId:connection.connectionId,page:1},owner.accessToken) as {items:Array<{repositoryId:string;fullName:string;instance:string;private:boolean}>}
      a.deepEqual(repositories.items.map(item=>[item.repositoryId,item.fullName,item.instance,item.private]),[['321','team/repo',apiBase,true]])
      const resolved=await ok('enterprise-connections-server',{contractVersion:2,teamId:team.id,action:'repository.resolve',projectId,projectRepositoryId:'primary',connectionId:connection.connectionId},owner.accessToken) as {repositoryId:string;instance:string}
      a.equal(resolved.repositoryId,'321');a.equal(resolved.instance,apiBase)
      const sources=await ok('enterprise-connections-server',{contractVersion:2,teamId:team.id,action:'source.list',projectId,connectionId:connection.connectionId,repositoryId:'321',page:1},owner.accessToken) as {items:Array<{sourceRef:{provider:string;instance:string;repositoryId:string;kind:string;number:number}}>}
      a.deepEqual(sources.items.find(item=>item.sourceRef.number===7)?.sourceRef,{provider:'github',instance:apiBase,repositoryId:'321',kind:'issue',number:7})
      const currentSource=await ok('enterprise-connections-server',{contractVersion:2,teamId:team.id,action:'source.current',projectId,connectionId:connection.connectionId,sourceRef:{provider:'github',instance:apiBase,repositoryId:'321',kind:'issue',number:7}},owner.accessToken) as {evidence:{title:string;state:string}}
      a.equal(currentSource.evidence.title,external.title);a.equal(currentSource.evidence.state,'open')
      const attach={contractVersion:1,action:'task.source.attach',scope,operationId:'attach',input:{linkId:'source',connectionId:connection.connectionId,sourceRef:{provider:'github',instance:apiBase,repositoryId:'321',kind:'issue',number:7},shareScope:'project-members',adoptedScope:'Observed issue body supports this Task',reason:'Source holder explicitly shares the observation'}}
      const receipt=await witness.run(()=>task(attach));a.equal(receipt.effect,'attached')
      const get={contractVersion:1,action:'task.source.get',scope,input:{linkId:'source'}},fixed=(await task(get)).source
      a.equal(fixed.observation.evidence.text,external.body);a.equal(fixed.observation.digest,createHash('sha256').update(observationDigestPayload(fixed.observation)).digest('hex'))
      a.equal(Object.hasOwn((await task(list)).sources[0].observation.evidence,'text'),false)
      a.equal((await call('team-collaboration-server',get,publicViewer.accessToken)).status,403)
      a.equal((await call('team-collaboration-server',list,publicViewer.accessToken)).status,403)
      a.equal((await call('team-collaboration-server',{...attach,input:{...attach.input,evidence:{text:'forged'}}},member.accessToken)).status,400)
      const sync=(action:string,input:Record<string,unknown>)=>task({contractVersion:1,action,scope:{projectId},input})
      const waitSync=async(jobId:string)=>{
        for(let attempt=0;attempt<120;attempt++){
          const state=await sync('task.sync.status',{jobId})
          if(state.background.state==='complete')return state
          if(state.background.state==='failed')throw new Error(`background sync failed: ${state.background.failure}`)
          await new Promise(resolve=>setTimeout(resolve,100))
        }
        throw new Error('background sync timed out')
      }
      const runSync=async(jobId:string)=>{await sync('task.sync.start',{jobId,connectionId:connection.connectionId,connectionRevision:connection.revision});return waitSync(jobId)}
      await sync('task.sync.start',{jobId:'sync-first',connectionId:connection.connectionId,connectionRevision:connection.revision})
      let partial:any
      for(let attempt=0;attempt<120;attempt++){partial=await sync('task.sync.status',{jobId:'sync-first'});if(partial.created===1)break;await new Promise(resolve=>setTimeout(resolve,100))}
      a.equal(partial.created,1);a.equal(partial.background.state==='complete',false)
      const restartPort=Number(new URL(app.url).port);await app.close();app=await createBusinessHost({...options,port:restartPort})
      const firstSync=await waitSync('sync-first');a.equal(firstSync.created,2);a.equal(firstSync.updated,0)
      const synced=await task({contractVersion:1,action:'task.list',scope:{projectId},input:{limit:100}})
      a.equal(synced.tasks.length,3);const syncedOpen=synced.tasks.find((item:any)=>item.title==='Observed source'),syncedHistory=synced.tasks.find((item:any)=>item.title==='Historical issue')
      a.ok(syncedOpen);a.ok(syncedHistory);a.equal(syncedOpen.ownerId,null);a.equal(syncedHistory.sourceHistory,true);a.equal(syncedHistory.status,'not-started')
      const syncSource={contractVersion:1,action:'task.sync-source.get',scope:{projectId,taskId:syncedOpen.taskId},input:{includeBody:true}}
      a.equal((await task(syncSource)).source.evidence.text,external.body);a.equal((await call('team-collaboration-server',syncSource,publicViewer.accessToken)).status,403)
      a.equal((await call('team-collaboration-server',{contractVersion:1,action:'task.view.get',scope:{projectId,taskId:syncedOpen.taskId}},publicViewer.accessToken)).status,200)
      const again=await runSync('sync-again');a.equal(again.created,0);a.equal(again.unchanged,2)
      failSecondPage=true;await sync('task.sync.start',{jobId:'sync-failure',connectionId:connection.connectionId,connectionRevision:connection.revision})
      let failed:any
      for(let attempt=0;attempt<120;attempt++){failed=await sync('task.sync.status',{jobId:'sync-failure'});if(failed.background.state==='failed')break;await new Promise(resolve=>setTimeout(resolve,100))}
      a.equal(failed.background.state,'failed');a.equal(failed.background.failure,'source-unavailable');a.equal(failed.unchanged,1)
      failSecondPage=false;await sync('task.sync.retry',{jobId:'sync-failure'});const retried=await waitSync('sync-failure');a.equal(retried.created,0);a.equal(retried.unchanged,2)
      const faults=new Pool({connectionString:pgUrl.href,max:1})
      try{
        extraIssue={...external,number:10,title:'Recovery issue',html_url:'https://github.example/team/repo/issues/10'}
        const progressGate=await faults.connect(),progressGateKey=parseInt(randomUUID().replaceAll('-','').slice(0,12),16)
        let progressGateHeld=false
        try{
          await progressGate.query('SELECT pg_advisory_lock($1)',[progressGateKey]);progressGateHeld=true
          await progressGate.query(`CREATE FUNCTION team_collaboration.delay_sync_progress() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.job_id='sync-progress-gap' AND NEW.item_index>OLD.item_index THEN PERFORM pg_advisory_xact_lock(${progressGateKey}); END IF; RETURN NEW; END $$`)
          await progressGate.query('CREATE TRIGGER slow_sync_progress BEFORE UPDATE OF item_index ON team_collaboration.task_sync_jobs FOR EACH ROW EXECUTE FUNCTION team_collaboration.delay_sync_progress()')
          await sync('task.sync.start',{jobId:'sync-progress-gap',connectionId:connection.connectionId,connectionRevision:connection.revision})
          let gap:any
          for(let attempt=0;attempt<200;attempt++){gap=await sync('task.sync.status',{jobId:'sync-progress-gap'});if(gap.background.state==='failed')break;await new Promise(resolve=>setTimeout(resolve,100))}
          a.equal(gap.background.state,'failed');a.equal(gap.background.failure,'batch-timeout');a.equal(gap.created,1)
          a.equal((await progressGate.query("SELECT item_index FROM team_collaboration.task_sync_jobs WHERE job_id='sync-progress-gap'")).rows[0].item_index,0)
          a.equal((await progressGate.query("SELECT count(*)::int AS count FROM team_collaboration.task_sync_job_items WHERE job_id='sync-progress-gap'")).rows[0].count,1)
          a.equal((await progressGate.query("SELECT count(*)::int AS count FROM team_collaboration.task_kernel_tasks WHERE title='Recovery issue'")).rows[0].count,1)
        }finally{
          if(progressGateHeld)await progressGate.query('SELECT pg_advisory_unlock($1)',[progressGateKey])
          progressGate.release()
        }
        await faults.query('DROP TRIGGER slow_sync_progress ON team_collaboration.task_sync_jobs');await faults.query('DROP FUNCTION team_collaboration.delay_sync_progress()')
        await sync('task.sync.retry',{jobId:'sync-progress-gap'});const recovered=await waitSync('sync-progress-gap')
        a.equal(recovered.created,1);a.equal(recovered.unchanged,1)
        a.equal((await faults.query("SELECT count(*)::int AS count FROM team_collaboration.task_kernel_tasks WHERE title='Recovery issue'")).rows[0].count,1,'replaying committed item receipt does not create another Task')

        extraIssue={...external,number:11,title:'Cancelled commit issue',html_url:'https://github.example/team/repo/issues/11'}
        const commitGate=await faults.connect(),gateKey=parseInt(randomUUID().replaceAll('-','').slice(0,12),16)
        let gateHeld=false
        try{
          const gatePid=(await commitGate.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
          await commitGate.query('SELECT pg_advisory_lock($1)',[gateKey]);gateHeld=true
          await commitGate.query(`CREATE FUNCTION team_collaboration.delay_sync_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.job_id='sync-cancel-commit' THEN PERFORM pg_advisory_xact_lock(${gateKey}); END IF; RETURN NEW; END $$`)
          await commitGate.query('CREATE CONSTRAINT TRIGGER slow_sync_commit AFTER INSERT ON team_collaboration.task_sync_job_items DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION team_collaboration.delay_sync_commit()')
          await sync('task.sync.start',{jobId:'sync-cancel-commit',connectionId:connection.connectionId,connectionRevision:connection.revision})
          let committingPid:number|undefined
          for(let attempt=0;attempt<400;attempt++){committingPid=(await commitGate.query("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name='icode-plugin-team-collaboration-server' AND state='active' AND query='COMMIT' AND $1=ANY(pg_blocking_pids(pid))",[gatePid])).rows[0]?.pid;if(committingPid)break;await new Promise(resolve=>setTimeout(resolve,25))}
          a.ok(committingPid,'the target item COMMIT is blocked by this test, not an unrelated read')
          const cancelling=sync('task.sync.cancel',{jobId:'sync-cancel-commit'}).then(value=>({value}),error=>({error}))
          try{
            let cancellationWaiting=false
            for(let attempt=0;attempt<400;attempt++){cancellationWaiting=!!(await commitGate.query("SELECT 1 FROM pg_stat_activity WHERE application_name='icode-plugin-team-collaboration-server' AND query LIKE 'UPDATE task_sync_jobs SET state=''cancelled''%' AND $1=ANY(pg_blocking_pids(pid))",[committingPid])).rowCount;if(cancellationWaiting)break;await new Promise(resolve=>setTimeout(resolve,25))}
            a.equal(cancellationWaiting,true,'authenticated cancellation waits for the target item transaction')
          }finally{await commitGate.query('SELECT pg_advisory_unlock($1)',[gateKey]);gateHeld=false}
          const receipt=await cancelling
          if('error' in receipt)throw receipt.error
          const cancelled=receipt.value
          a.equal(cancelled.state,'cancelled');a.equal(cancelled.background.state,'cancelled');a.equal(cancelled.created,1)
        }finally{
          if(gateHeld)await commitGate.query('SELECT pg_advisory_unlock($1)',[gateKey])
          commitGate.release()
        }
        a.equal((await faults.query("SELECT count(*)::int AS count FROM team_collaboration.task_kernel_tasks WHERE title='Cancelled commit issue'")).rows[0].count,1,'cancel reports the committed Task without claiming it was undone')
        a.equal((await call('team-collaboration-server',{contractVersion:1,action:'task.sync.retry',scope:{projectId},input:{jobId:'sync-cancel-commit'}},member.accessToken)).status,409)
      }finally{
        extraIssue=undefined
        await faults.query('DROP TRIGGER IF EXISTS slow_sync_progress ON team_collaboration.task_sync_jobs');await faults.query('DROP FUNCTION IF EXISTS team_collaboration.delay_sync_progress()')
        await faults.query('DROP TRIGGER IF EXISTS slow_sync_commit ON team_collaboration.task_sync_job_items');await faults.query('DROP FUNCTION IF EXISTS team_collaboration.delay_sync_commit()');await faults.end()
      }
      const syncScope={projectId,taskId:syncedOpen.taskId},initialView=await task({contractVersion:1,action:'task.view.get',scope:syncScope},owner.accessToken),initialNode=initialView.nodes.find((node:any)=>!initialView.flow.edges.some((edge:any)=>edge.kind==='dependency'&&edge.to===node.nodeId))??initialView.nodes[0]
      await task({contractVersion:1,action:'node.start',scope:{...syncScope,nodeId:initialNode.nodeId},operationId:'sync-work-start',expected:{taskRevision:initialView.task.revision,nodeRevision:initialNode.revision,roundId:initialNode.round.roundId},input:{}},owner.accessToken)
      await task({contractVersion:1,action:'progress.append',scope:{...syncScope,nodeId:initialNode.nodeId},operationId:'sync-work-progress',input:{entryId:'work-progress',roundId:initialNode.round.roundId,text:'Actual work is underway',requirementRevision:1,flowRevision:1}})
      external={...external,body:'Later source contents',state:'closed',updated_at:'2026-11-04T00:00:00Z'}
      const updated=await runSync('sync-updated');a.equal(updated.created,0);a.equal(updated.updated,1)
      a.equal((await task(syncSource)).source.evidence.text,'Later source contents')
      const preserved=await task({contractVersion:1,action:'task.view.get',scope:syncScope});a.equal(preserved.task.status,'in-progress');a.equal(preserved.task.sourceHistory,false)
      a.equal((await task({contractVersion:1,action:'content.list',scope:syncScope,input:{kind:'progress',limit:10}})).content.length,1)
      const current={contractVersion:1,action:'task.source.current',scope,input:{linkId:'source',connectionId:connection.connectionId}}
      a.equal((await task(current)).current.evidence.state,'closed');a.deepEqual((await task(get)).source.observation,fixed.observation)
      await sync('task.sync.start',{jobId:'sync-pat-revoke',connectionId:connection.connectionId,connectionRevision:connection.revision})
      let revoked:any
      for(let attempt=0;attempt<120;attempt++){revoked=await sync('task.sync.status',{jobId:'sync-pat-revoke'});if(revoked.unchanged===1)break;await new Promise(resolve=>setTimeout(resolve,100))}
      a.equal(revoked.unchanged,1)
      tokenAllowed=false
      for(let attempt=0;attempt<120;attempt++){revoked=await sync('task.sync.status',{jobId:'sync-pat-revoke'});if(revoked.background.state==='failed')break;await new Promise(resolve=>setTimeout(resolve,100))}
      a.equal(revoked.background.state,'failed');a.equal(revoked.background.failure,'authorization-revoked');a.equal(revoked.unchanged,1)
      a.equal((await call('team-collaboration-server',current,member.accessToken)).status,403)
      a.deepEqual(await task(attach),receipt,'an existing Task receipt does not require continued source credentials')
      a.deepEqual(await task({contractVersion:1,action:'operation.get',scope:{projectId},input:{operationId:'attach'}}),receipt)
      a.deepEqual((await task(get,owner.accessToken)).source.observation,fixed.observation)
      const port=Number(new URL(app.url).port);await app.close();app=await createBusinessHost({...options,port})
      a.deepEqual((await task(get)).source.observation,fixed.observation,'host restart retains the fixed source copy')
      await ok('team-groups-server',{action:'remove-member',groupId:team.id,userId:member.userId},owner.accessToken)
      a.equal((await call('team-collaboration-server',get,member.accessToken)).status,403)
      a.equal((await call('team-collaboration-server',attach,member.accessToken)).status,403)
      a.deepEqual((await task(get,owner.accessToken)).source.observation,fixed.observation,'previous sharing remains available to current project members')
      const stored=new Pool({connectionString:pgUrl.href,max:1})
      try{
        const rows=JSON.stringify((await stored.query('SELECT document FROM team_collaboration.task_kernel_source_links')).rows);a.equal(rows.includes('isolated-member-pat'),false);a.equal(rows.includes(connection.connectionId),false)
        const synchronized=JSON.stringify((await stored.query('SELECT observation FROM team_collaboration.task_kernel_sync_versions')).rows);a.equal(synchronized.includes('isolated-member-pat'),false);a.equal(synchronized.includes(member.accessToken),false)
        const jobs=(await stored.query<{credential:string|null}>('SELECT credential FROM service_host.service_background_jobs')).rows;a.ok(jobs.length>0);a.equal(jobs.every(row=>row.credential===null),true)
      }finally{await stored.end()}
    })
  }finally{
    await app?.close();github.closeAllConnections();await new Promise<void>((resolve,reject)=>github.close(error=>error?reject(error):resolve()))
    if(created)await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);await admin.end();await rm(root,{recursive:true,force:true})
  }
})

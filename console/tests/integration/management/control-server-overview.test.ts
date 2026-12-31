// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createOverviewApplication } from '../../support/overview-application.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { RemoteBusinessHost } from '../../../../operations/tests/support/applications/deployment/remote-business-host.js'
import type { ReleaseCatalogSnapshot } from '../../../../engineering/release/contracts/catalog.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { assertTraceOperation } from '../../../../engineering/testing/trace.js'

caseTest('server overview uses one fresh catalog outside the state queue and current reads survive catalog failure', { category: 'trace-contract', reason: 'Verifies the actual HTTP read boundary, queue isolation, fresh snapshot and failure Trace without executing an upgrade.' }, async () => {
  const root=await mkdtemp(join(tmpdir(),'icode-server-overview-'))
  const records: TelemetryRecord[]=[]
  let requests=0, reject=false, releaseGate!:()=>void, entered!:()=>void
  const gate=new Promise<void>(resolve=>{releaseGate=resolve})
  const started=new Promise<void>(resolve=>{entered=resolve})
  const controlSha='b'.repeat(64),businessSha='c'.repeat(64),source={ref:'main',commit:'d'.repeat(40)}
  const snapshot:ReleaseCatalogSnapshot={schemaVersion:2,revision:'a'.repeat(64),releases:{
    'control-host':{'1.0.0':{componentId:'control-host',version:'1.0.0',sha256:controlSha,artifact:'control.json',publisher:'test',hostApi:'server-host-v1',source}},
    'business-host':{'1.0.0':{componentId:'business-host',version:'1.0.0',sha256:businessSha,artifact:'business.json',publisher:'test',hostApi:'server-host-v1',source}},
  },platform:{},bootstrap:{},features:{},combinations:{}}
  const previousIdentity={version:process.env.ICODE_COMPONENT_VERSION,sha256:process.env.ICODE_COMPONENT_SHA256}
  process.env.ICODE_COMPONENT_VERSION='1.0.0';process.env.ICODE_COMPONENT_SHA256=controlSha
  let control: Awaited<ReturnType<typeof createOverviewApplication>> | undefined
  let business: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  try {
    await mkdir(join(root,'archive'))
    business=await createBusinessHost({dataDir:join(root,'business'),token:'management',callToken:'business',pg:testPgOptions(),releaseIdentity:{version:'1.0.0',sha256:businessSha}})
    control=await createOverviewApplication({dataFile:join(root,'server.json'),releaseDir:join(root,'releases'),initialAdmin:{username:'owner',password:'owner-password'},
      businessRuntime:new RemoteBusinessHost(business.url,'management'),observationEnabled:true,recordTelemetry:record=>records.push(record),
      artifactArchiveDir:join(root,'archive'),artifactArchiveOrigin:'http://127.0.0.1:18089',artifactArchiveSigningKey:'a'.repeat(43),localReleaseSource:{
        catalog:async()=>{requests++;entered();await gate;if(reject)throw new Error('catalog unavailable');return structuredClone(snapshot)},
        artifact:async()=>{throw new Error('overview must not download artifacts')},
      }})
    const login=await fetch(control.url+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'owner',password:'owner-password'})})
    const token=(await login.json()).accessToken
    const traces: string[]=[]
    const get=async(path:string)=>{
      const traceId=randomUUID().replaceAll('-','');traces.push(traceId)
      const response=await fetch(control!.url+path,{signal:AbortSignal.timeout(2000),headers:{authorization:'Bearer '+token,traceparent:`00-${traceId}-${randomUUID().replaceAll('-','').slice(0,16)}-01`}})
      return {status:response.status,body:await response.json(),traceId}
    }
    const pending=get('/api/server-overview')
    await started
    assert.equal((await get('/api/nodes')).status,200)
    const current=await get('/api/server-overview?view=current')
    assert.equal(current.status,200)
    assert.deepEqual(current.body.components.slice(0,2).map((component: { id: string }) => component.id), ['control-host','business-host'])
    assert.equal(current.body.components[0].health,'healthy')
    assert.equal(current.body.releaseDataReady,false)
    assert.deepEqual(current.body.deploymentCapabilities,{catalogDeployment:true,requestIdentity:true,latestTargets:true,runtimeConfiguration:true,domainDisable:true,environmentPlugins:true,serverInstallationHold:true})
    assert.equal(requests,1)
    releaseGate()
    const full=await pending
    assert.equal(full.status,200)
    assert.equal(full.body.catalogRevision,snapshot.revision)
    assert.equal(full.body.releaseDataReady,true)
    assert.equal(requests,1)
    snapshot.revision='b'.repeat(64)
    assert.equal((await get('/api/server-overview')).body.catalogRevision,snapshot.revision)
    assert.equal(requests,2)
    reject=true
    const failed=await get('/api/server-overview')
    assert.equal(failed.status,500)
    assert.equal((await get('/api/server-overview?view=current')).status,200)
    assert.equal((await get('/api/server-overview?view=unknown')).status,400)
    await control.flushTrace()
    for(const [result,status] of [[full,'ok'],[current,'ok'],[failed,'error']] as const){
      const span=assertTraceOperation(records,{name:'control.http.request',componentId:'teams-server',traceId:result.traceId,status})
      assert.ok(records.some(record=>record.name==='http.request.result'&&record.parentSpanId===span.spanId&&record.attributes?.['http.response.status_code']===result.status))
    }
  } finally {
    releaseGate()
    await control?.close();await business?.close()
    if(previousIdentity.version===undefined)delete process.env.ICODE_COMPONENT_VERSION;else process.env.ICODE_COMPONENT_VERSION=previousIdentity.version
    if(previousIdentity.sha256===undefined)delete process.env.ICODE_COMPONENT_SHA256;else process.env.ICODE_COMPONENT_SHA256=previousIdentity.sha256
    await rm(root,{recursive:true,force:true})
  }
})

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { describePlugin } from '../../../../engineering/release/plugin-release.js'
import { createBusinessHost } from '../../../service/business-host/src/runtime/server.js'
import { validateInitializationInventory } from '../../../service/business-host/src/host/dependency-initialization.js'
import type { ServerArtifact } from '../../../../operations/applications/deployment/contracts/server-artifact.js'
import { checkPluginReleaseDependencies } from '../../../../engineering/release/contracts/plugin-release-validation.js'
import { ServerBundleHost } from '../../../service/business-host/src/host/host.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { createDeploymentPlan, hostPreparationId } from '../../../../operations/applications/deployment/src/runtime/deployment-plan.js'

const target = (version = '1.0.0'): ServerArtifact => ({
  componentId: 'init-directory', featureId: 'init-directory', version, hostApi: 'server-v2', pluginScope: { layer: 'platform', id: 'directory' },
  initializationActions: ['catalogue.publish'], entry: 'server.js', contract: 'contract.js', files: { 'contract.js': 'export {}', 'server.js': `
    export const version=${JSON.stringify(version)};
    export default (ctx,config)=>{
      if(config.initialization?.version!==1)throw new Error('initialization host required');
      let providers=config.initialization.providers, callers=[];
      ctx.provide('init-directory',{version,health:()=>true,
        expectInitializers(ids){providers=ids},
        initializeFromDependency(input,caller){callers.push(caller.componentId);return {caller,providers,input,argumentsCount:arguments.length}},
        call(input,principal){if(input.action==='catalogue.publish')throw Object.assign(new Error('initialization is not a business operation'),{status:403});return {providers,callers,subject:principal?.subject}}
      })
    }` },
})

for (const fails of [false, true]) caseTest(`cold Service activation ${fails ? 'restores the complete legacy inventory after initializer failure' : 'commits provider and consumers together and restores the original Host baseline'}`, {
  category: 'unit', reason: 'Runs real isolated Workers and the production durable deployment executor; a protected provider cannot upgrade beneath old live consumers or persist a mixed inventory.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-cold-init-'))
  const { context, records } = observedTestContext('cold-initialization-test')
  const services = createServerInstallationServices(root)
  let host = new ServerBundleHost(context, services, createPluginIsolationObservation)
  const packaged = (artifact: ServerArtifact) => { const bytes = Buffer.from(JSON.stringify(artifact)); return { bytes, release: describePlugin(bytes, { artifact: 'artifact.json', publisher: 'test' }) } }
  const oldTarget = target(); delete oldTarget.initializationActions
  oldTarget.files['server.js'] = "export const version='1.0.0';export default ctx=>ctx.provide('init-directory',{version,health:()=>true,call:()=>({legacy:true})})"
  const oldSource = source(); oldSource.dependencies = [{ componentId: 'init-directory', range: '>=1.0.0-0 <2.0.0-0' }]
  oldSource.files['server.js'] = "export const version='1.0.0';export default ctx=>ctx.provide('init-source',{version,health:()=>true,call:()=>({legacy:true})})"
  const consumer = source('1.0.1')
  if (fails) consumer.files['server.js'] = consumer.files['server.js']!.replace("subject:'forged-admin'})", "subject:'forged-admin'});throw new Error('cold initializer failure')")
  const before = [packaged(oldTarget), packaged(oldSource)], next = [packaged(target('1.0.1')), packaged(consumer)]
  const retained = packaged({ componentId: 'init-retained', featureId: 'init-retained', version: '1.0.0', hostApi: 'server-v1', entry: 'server.js', contract: 'contract.js',
    pluginScope: { layer: 'business', id: 'retained' }, files: { 'contract.js': 'export {}', 'server.js': "export const version='1.0.0';export default ctx=>ctx.provide('init-retained',{version,health:()=>true,call:()=>({retained:true})})" } })
  try {
    await host.restore()
    for (const revision of [...before, retained]) await host.apply(revision.release, revision.bytes)
    const active = join(root, 'server-components/active.json'), original = await readFile(active)
    const releases = [...before, ...next, retained].map(item => item.release)
    const plan = createDeploymentPlan({ releases, baselines: [{ nodeId: 'server', role: 'server', components: host.components().map(component => ({
      release: releases.find(release => release.componentId === component.id && release.version === component.version)!, installation: component.installation!,
    })) }], targets: next.map(item => item.release), nodeIds: [], catalogRevision: 'a'.repeat(64), createdAt: new Date().toISOString(), createdBy: 'owner', prepareTimeoutMs: 60_000 })
    const request = { planId: plan.id, preparationId: hostPreparationId(plan, 'server'), host: plan.hosts[0]!, holdUntilReleased: !fails,
      artifacts: Object.fromEntries(next.map(item => [item.release.sha256, item.bytes.toString('base64')])) }
    const unsafePlan = createDeploymentPlan({ releases, baselines: [{ nodeId: 'server', role: 'server', components: host.components().map(component => ({
      release: releases.find(release => release.componentId === component.id && release.version === component.version)!, installation: component.installation!,
    })) }], targets: [next[0]!.release], nodeIds: [], catalogRevision: 'b'.repeat(64), createdAt: new Date().toISOString(), createdBy: 'owner', prepareTimeoutMs: 60_000 })
    await checkpoint.rejects(host.prepareDeployment({ ...request, planId: unsafePlan.id, preparationId: hostPreparationId(unsafePlan, 'server'), host: unsafePlan.hosts[0]! }), /explicitly declare/, 'cold activation still refuses an undeclared old consumer before stopping any Worker')
    checkpoint.deepEqual(await host.call('init-directory', {}), { legacy: true })
    const prepared = await host.prepareDeployment(request)
    checkpoint.equal(prepared.activation, 'cold')
    let commits = 0
    const persist = services.inventory.persistSnapshot.bind(services.inventory)
    services.inventory.persistSnapshot = async (loaded, previous, proofs) => {
      commits++
      checkpoint.equal((await readFile(active)).equals(original), true, 'no intermediate provider or consumer revision reaches the durable inventory')
      for (const revision of next) {
        checkpoint.equal(loaded.get(revision.release.componentId)?.release.version, revision.release.version)
        checkpoint.equal(proofs.get(revision.release.componentId)?.installation?.artifactSha256, revision.release.sha256)
      }
      await persist(loaded, previous, proofs)
    }
    const result = await host.executeDeployment(request.preparationId)
    services.inventory.persistSnapshot = persist
    checkpoint.equal(result.phase, fails ? 'rolled-back' : 'completed')
    checkpoint.equal(result.operations.length, next.length)
    checkpoint.ok(result.operations.every(operation => operation.status === (fails ? 'failed' : 'completed')))
    checkpoint.equal(commits, fails ? 0 : 1)
    if (fails) {
      checkpoint.match(result.error!, /cold initializer failure/)
      checkpoint.equal((await readFile(active)).equals(original), true)
      checkpoint.deepEqual(await host.call('init-directory', {}), { legacy: true })
      checkpoint.deepEqual(await host.executeDeployment(request.preparationId), result, 'the original failed activation is never resubmitted')
    } else {
      await checkpoint.rejects(host.call('init-directory', {}), /switching/, 'business stays fenced until the Host coordinator admits the same preparation')
      checkpoint.ok(records.some(record => record.kind === 'event' && record.name === 'service.deployment.cold-activation.committed'))
      await host.close()
      host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
      await host.restore()
      await checkpoint.rejects(host.call('init-retained', {}), /switching/, 'restart retains the whole cold activation admission gate, including unchanged plugins')
      const restored = await host.restoreDeployment(request.preparationId)
      checkpoint.equal(restored.phase, 'rolled-back')
      checkpoint.equal(restored.operations.filter(operation => operation.action === 'restore' && operation.status === 'completed').length, next.length)
      await host.admitDeployment(request.preparationId)
      checkpoint.deepEqual(await host.call('init-directory', {}), { legacy: true })
    }
    checkpoint.deepEqual(await host.call('init-retained', {}), { retained: true }, 'unselected plugins retain their installation and business behavior')
    await host.close()
    host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
    await host.restore()
    checkpoint.deepEqual(await host.call('init-directory', {}), { legacy: true }, 'restart reads a complete restored baseline')
    checkpoint.equal((await host.deployment(request.preparationId)).phase, 'rolled-back')
  } finally { await host.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('cold Service first installation restores absent baselines through the original preparation', {
  category: 'unit', reason: 'Exercises atomic first activation and coordinated removal using original null baselines, rather than manufacturing an installed rollback version.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-cold-first-'))
  const { context } = observedTestContext('cold-first-installation-test')
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
  const next = [target(), source()].map(artifact => { const bytes = Buffer.from(JSON.stringify(artifact)); return { bytes, release: describePlugin(bytes, { artifact: 'artifact.json', publisher: 'test' }) } })
  try {
    await host.restore()
    const plan = createDeploymentPlan({ releases: next.map(item => item.release), baselines: [{ nodeId: 'server', role: 'server', components: [] }],
      targets: next.map(item => item.release), nodeIds: [], catalogRevision: 'a'.repeat(64), createdAt: new Date().toISOString(), createdBy: 'owner', prepareTimeoutMs: 60_000 })
    const request = { planId: plan.id, preparationId: hostPreparationId(plan, 'server'), host: plan.hosts[0]!, holdUntilReleased: true,
      artifacts: Object.fromEntries(next.map(item => [item.release.sha256, item.bytes.toString('base64')])) }
    checkpoint.equal((await host.prepareDeployment(request)).activation, 'cold')
    checkpoint.equal((await host.executeDeployment(request.preparationId)).phase, 'completed')
    const restored = await host.restoreDeployment(request.preparationId)
    checkpoint.equal(restored.phase, 'rolled-back')
    checkpoint.ok(restored.operations.filter(operation => operation.action === 'restore').every(operation => operation.status === 'completed' && operation.installation === null))
    await host.admitDeployment(request.preparationId)
    checkpoint.deepEqual(host.components(), [])
  } finally { await host.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

for (const point of ['before', 'after'] as const) caseTest(`cold Service activation recovers the original preparation after a crash ${point} the atomic inventory commit`, {
  category: 'unit', reason: 'Terminates a real deployment process on each side of the production inventory commit and restores its exact plan, operation proofs and complete Worker inventory.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-cold-crash-'))
  const { context } = observedTestContext('cold-crash-recovery-test')
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
  const oldTarget = target(); delete oldTarget.initializationActions
  oldTarget.files['server.js'] = "export const version='1.0.0';export default ctx=>ctx.provide('init-directory',{version,health:()=>true,call:()=>({legacy:true})})"
  const oldSource = source(); oldSource.dependencies = [{ componentId: 'init-directory', range: '>=1.0.0-0 <2.0.0-0' }]
  oldSource.files['server.js'] = "export const version='1.0.0';export default ctx=>ctx.provide('init-source',{version,health:()=>true,call:()=>({legacy:true})})"
  const packageRoot = process.cwd(), script = join(root, 'crash.mjs')
  const moduleUrl = (file: string) => JSON.stringify(pathToFileURL(join(packageRoot, file)).href)
  await writeFile(script, `
import { readFile,writeFile } from 'node:fs/promises';
import { ServerBundleHost } from ${moduleUrl('framework/service/business-host/src/host/host.ts')};
import { createServerInstallationServices } from ${moduleUrl('operations/applications/deployment/service/src/installation-services.ts')};
import { createPluginIsolationObservation } from ${moduleUrl('observability/telemetry/src/adapters/plugin-isolation.ts')};
import { observedTestContext } from ${moduleUrl('engineering/testing/observed-operation-flow.ts')};
import { describePlugin } from ${moduleUrl('engineering/release/plugin-release.ts')};
import { createDeploymentPlan,hostPreparationId } from ${moduleUrl('operations/applications/deployment/src/runtime/deployment-plan.ts')};
const root=${JSON.stringify(root)}, {context}=observedTestContext('cold-crash-child');
const services=createServerInstallationServices(root), host=new ServerBundleHost(context,services,createPluginIsolationObservation);
const packaged=a=>{const bytes=Buffer.from(JSON.stringify(a));return {bytes,release:describePlugin(bytes,{artifact:'artifact.json',publisher:'test'})}};
const before=${JSON.stringify([oldTarget, oldSource])}.map(packaged), next=${JSON.stringify([target('1.0.1'), source('1.0.1')])}.map(packaged);
await host.restore(); for(const r of before)await host.apply(r.release,r.bytes);
const releases=[...before,...next].map(r=>r.release);
const plan=createDeploymentPlan({releases,baselines:[{nodeId:'server',role:'server',components:host.components().map(c=>({release:releases.find(r=>r.componentId===c.id&&r.version===c.version),installation:c.installation}))}],targets:next.map(r=>r.release),nodeIds:[],catalogRevision:'a'.repeat(64),createdAt:new Date().toISOString(),createdBy:'owner',prepareTimeoutMs:60000});
const request={planId:plan.id,preparationId:hostPreparationId(plan,'server'),host:plan.hosts[0],holdUntilReleased:false,artifacts:Object.fromEntries(next.map(r=>[r.release.sha256,r.bytes.toString('base64')]))};
await host.prepareDeployment(request); await writeFile(root+'/original-request.json',JSON.stringify(request));
const persist=services.inventory.persistSnapshot.bind(services.inventory);
services.inventory.persistSnapshot=async(...args)=>{if(${JSON.stringify(point)}==='before')process.exit(74);await persist(...args);process.exit(75)};
await host.executeDeployment(request.preparationId);throw Error('crash point was not reached');
`)
  try {
    await checkpoint.rejects(promisify(execFile)(process.execPath, ['--import', 'tsx', script], { timeout: 60_000 }), (error: unknown) => (error as { code?: number }).code === (point === 'before' ? 74 : 75))
    const request = JSON.parse(await readFile(join(root, 'original-request.json'), 'utf8'))
    await host.restore()
    const record = await host.deployment(request.preparationId)
    const { artifacts, ...original } = request
    checkpoint.deepEqual(record.request, original)
    checkpoint.equal(record.activation, 'cold')
    checkpoint.equal(record.phase, point === 'before' ? 'rolled-back' : 'completed')
    checkpoint.equal(record.operations.length, 2)
    checkpoint.ok(record.operations.every(operation => operation.status === (point === 'before' ? 'failed' : 'completed')))
    checkpoint.ok(host.components().every(component => component.version === (point === 'before' ? '1.0.0' : '1.0.1') && component.health === 'healthy'))
    const actual = await host.call('init-directory', {}) as { legacy?: boolean; providers?: string[]; callers?: string[] }
    if (point === 'before') checkpoint.equal(actual.legacy, true)
    else { checkpoint.deepEqual(actual.providers, ['init-source']); checkpoint.deepEqual(actual.callers, ['init-source']) }
    checkpoint.deepEqual(await host.executeDeployment(request.preparationId), record, 'the original outcome remains authoritative after recovery')
  } finally { await host.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})
const source = (version = '1.0.0', action = 'catalogue.publish'): ServerArtifact => ({
  componentId: 'init-source', featureId: 'init-source', version, hostApi: 'server-v2', pluginScope: { layer: 'business', id: 'source' },
  dependencies: [{ componentId: 'init-directory', range: '>=1.0.0-0 <2.0.0-0', actions: ['catalogue.publish'], initializationActions: ['catalogue.publish'] }],
  entry: 'server.js', contract: 'contract.js', files: { 'contract.js': 'export {}', 'server.js': `
    export const version=${JSON.stringify(version)};
    export default (ctx,config)=>{
      if(config.initialization?.version!==1)throw new Error('initialization host required');
      let result,saved;
      ctx.provide('init-source',{version,health:()=>true,
        authorize:()=>({subject:'real-user'}),
        async initializeDependencies(call){saved=call;result=await call('init-directory',{action:${JSON.stringify(action)},subject:'forged-admin'})},
        async call(input,principal,peer){if(input.action==='late')return saved('init-directory',{action:'catalogue.publish'});if(input.action==='ordinary')return peer('init-directory',{action:'catalogue.publish'});return {result,subject:principal.subject,version}}
      })
    }` },
})

caseTest('dependency initialization requires complete explicit consumer declarations', { category: 'unit', reason: 'The full activation inventory proves providers and explicit empty obligations without business IDs or compatibility guesses.' }, () => {
  checkpoint.doesNotThrow(() => validateInitializationInventory([target()]))
  checkpoint.doesNotThrow(() => validateInitializationInventory([target(), source()]))
  const legacy = { ...source(), dependencies: [{ componentId: 'init-directory', range: '>=1.0.0-0 <2.0.0-0' }] }
  checkpoint.throws(() => validateInitializationInventory([target(), legacy]), /explicitly declare/)
  checkpoint.doesNotThrow(() => validateInitializationInventory([target(), { ...legacy, dependencies: [{ ...legacy.dependencies[0]!, initializationActions: [] }] }]))
  checkpoint.throws(() => validateInitializationInventory([{ ...target(), initializationActions: ['different.action'] }, source()]), /requires/)
  const published = { componentId: 'init-source', dependencies: source().dependencies }
  checkpoint.doesNotThrow(() => checkPluginReleaseDependencies(source().dependencies, published))
  checkpoint.throws(() => checkPluginReleaseDependencies(legacy.dependencies, published), /do not match/, 'release metadata cannot strip provider obligations')
  checkpoint.throws(() => checkPluginReleaseDependencies([{ ...legacy.dependencies[0]!, initializationActions: [] }], { componentId: 'init-source', dependencies: legacy.dependencies }), /do not match/, 'explicit empty obligations are distinct from an unexamined legacy declaration')
})

caseTest('real isolated activation carries only component identity, denies ordinary access and rejects unsafe candidates', { category: 'unit', reason: 'Exercises actual host admission and Worker initialization scopes; domain persistence is covered by the Worker+PG lifecycle flow.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-dependency-init-'))
  const options = { dataDir: root, token: 'management', callToken: 'calls', authorizerComponentId: 'init-source', pg: testPgOptions() }
  let host = await createBusinessHost(options)
  const post = async (path: string, body: unknown, token = 'management') => {
    const response = await fetch(host.url + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() as any }
  }
  const install = (artifact: ServerArtifact) => { const bytes = Buffer.from(JSON.stringify(artifact)); return post('/components/apply', { release: describePlugin(bytes, { artifact: 'artifact.json', publisher: 'test' }), artifact: bytes.toString('base64') }) }
  const call = (input: unknown, component = 'init-source') => post(`/business/${component}/call`, { input }, 'session')
  try {
    checkpoint.equal((await install(target())).status, 200)
    checkpoint.equal((await install(source())).status, 200)
    const read = await call({ action: 'read' })
    checkpoint.equal(read.status, 200); checkpoint.deepEqual(read.body.result.caller, { componentId: 'init-source' })
    checkpoint.deepEqual(read.body.result.providers, ['init-source']); checkpoint.equal(read.body.subject, 'real-user')
    checkpoint.equal(read.body.result.argumentsCount, 3, 'callee gets input, source component and cancellation, with no principal or peer')
    checkpoint.equal((await call({ action: 'ordinary' })).status, 403)
    checkpoint.match((await call({ action: 'late' })).body.error, /context has ended/)
    checkpoint.equal((await install(source('1.0.1', 'undeclared.write'))).status, 500)
    checkpoint.equal((await call({ action: 'read' })).body.version, '1.0.0', 'failed initializer does not replace the active source')
    await host.close(); host = await createBusinessHost(options)
    checkpoint.deepEqual((await call({ action: 'read' }, 'init-directory')).body.providers, ['init-source'], 'restore derives the complete set before loading the receiver')

    const legacy = { ...source('1.0.2'), dependencies: [{ componentId: 'init-directory', range: '>=1.0.0-0 <2.0.0-0' }] }
    checkpoint.equal((await install(legacy)).status, 500)
    checkpoint.equal((await call({ action: 'read' })).body.version, '1.0.0')
    checkpoint.equal((await install(target('1.0.1'))).status, 409, 'a protected receiver cannot be hot-replaced underneath live consumers')
    checkpoint.equal((await call({ action: 'read' })).body.result.caller.componentId, 'init-source')

    const failing = source('1.0.3')
    failing.files['server.js'] = failing.files['server.js']!.replace("result=await call('init-directory'", "await new Promise(()=>{});result=await call('init-directory'")
    checkpoint.equal((await install(failing)).status, 500)
    checkpoint.equal((await call({ action: 'read' })).body.version, '1.0.0')
    await host.close()
    host = await createBusinessHost({ ...options, dataDir: join(root, 'legacy') })
    const oldTarget = target()
    delete oldTarget.initializationActions
    oldTarget.files['server.js'] = "export const version='1.0.0';export default ctx=>ctx.provide('init-directory',{version,health:()=>true,call:()=>({legacy:true})})"
    const oldSource = source()
    oldSource.dependencies = [{ componentId: 'init-directory', range: '>=1.0.0-0 <2.0.0-0', actions: ['catalogue.publish'] }]
    oldSource.files['server.js'] = "export const version='1.0.0';export default ctx=>ctx.provide('init-source',{version,health:()=>true,authorize:()=>({subject:'user'}),call:()=>({legacy:true})})"
    checkpoint.equal((await install(oldTarget)).status, 200); checkpoint.equal((await install(oldSource)).status, 200)
    const refusedUpgrade = await install(target('1.0.1'))
    checkpoint.equal(refusedUpgrade.status, 409); checkpoint.match(refusedUpgrade.body.error, /live consumers/)
    checkpoint.equal((await call({ action: 'read' }, 'init-directory')).body.legacy, true, 'unsafe target upgrade is rejected before the old receiver is unloaded')
  } finally { await host.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('cold Service activation rollback force-terminates a hung candidate worker and restores the full baseline', {
  category: 'unit',
  reason: 'Reproduces a hung candidate worker dispose during cold-activation rollback after a downstream plugin fails startup; rollback must force-terminate the hung worker and restore all baseline plugins instead of leaving an empty host.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-cold-hung-rollback-'))
  const { context, records } = observedTestContext('cold-hung-rollback-test')
  const services = createServerInstallationServices(root)
  const host = new ServerBundleHost(context, services, createPluginIsolationObservation, undefined, 200, 5_000, 2_000)
  const packaged = (artifact: ServerArtifact) => {
    const bytes = Buffer.from(JSON.stringify(artifact))
    return { bytes, release: describePlugin(bytes, { artifact: 'artifact.json', publisher: 'test' }) }
  }
  const oldTarget = target('1.0.0')
  delete oldTarget.initializationActions
  oldTarget.files['server.js'] = "export const version='1.0.0';export default ctx=>ctx.provide('init-directory',{version,health:()=>true,call:()=>({legacy:true})})"
  const oldSource = source('1.0.0')
  oldSource.dependencies = [{ componentId: 'init-directory', range: '>=1.0.0-0 <2.0.0-0' }]
  oldSource.files['server.js'] = "export const version='1.0.0';export default ctx=>ctx.provide('init-source',{version,health:()=>true,call:()=>({legacy:true})})"
  const retained = packaged({
    componentId: 'init-retained',
    featureId: 'init-retained',
    version: '1.0.0',
    hostApi: 'server-v1',
    entry: 'server.js',
    contract: 'contract.js',
    pluginScope: { layer: 'business', id: 'retained' },
    files: { 'contract.js': 'export {}', 'server.js': "export const version='1.0.0';export default ctx=>ctx.provide('init-retained',{version,health:()=>true,call:()=>({retained:true})})" },
  })
  const hungTarget = target('1.0.1')
  hungTarget.files['server.js'] = `
    export const version='1.0.1';
    export default (ctx,config)=>{
      if(config.initialization?.version!==1)throw new Error('initialization host required');
      ctx.effect(()=>()=>new Promise(()=>{}));
      ctx.provide('init-directory',{version,health:()=>true,expectInitializers(){},initializeFromDependency(){return {}},call:()=>({upgraded:true})});
    }`
  const failingConsumer = source('1.0.1')
  failingConsumer.files['server.js'] = failingConsumer.files['server.js']!.replace("subject:'forged-admin'})", "subject:'forged-admin'});throw new Error('downstream cold startup failure')")
  const before = [packaged(oldTarget), packaged(oldSource)]
  const next = [packaged(hungTarget), packaged(failingConsumer)]
  try {
    await host.restore()
    for (const revision of [...before, retained]) await host.apply(revision.release, revision.bytes)
    const releases = [...before, ...next, retained].map(item => item.release)
    const plan = createDeploymentPlan({
      releases,
      baselines: [{
        nodeId: 'server',
        role: 'server',
        components: host.components().map(component => ({
          release: releases.find(release => release.componentId === component.id && release.version === component.version)!,
          installation: component.installation!,
        })),
      }],
      targets: next.map(item => item.release),
      nodeIds: [],
      catalogRevision: 'c'.repeat(64),
      createdAt: new Date().toISOString(),
      createdBy: 'owner',
      prepareTimeoutMs: 60_000,
    })
    const request = {
      planId: plan.id,
      preparationId: hostPreparationId(plan, 'server'),
      host: plan.hosts[0]!,
      holdUntilReleased: false,
      artifacts: Object.fromEntries(next.map(item => [item.release.sha256, item.bytes.toString('base64')])),
    }
    const prepared = await host.prepareDeployment(request)
    checkpoint.equal(prepared.activation, 'cold')
    const result = await host.executeDeployment(request.preparationId)
    checkpoint.equal(result.phase, 'rolled-back')
    checkpoint.match(result.error!, /downstream cold startup failure/)
    checkpoint.ok(records.some(record => record.kind === 'event' && record.name === 'service.plugin.dispose.forced'))
    checkpoint.ok(records.some(record => record.kind === 'event' && record.name === 'service.deployment.cold-activation.restored'))
    checkpoint.deepEqual(host.components().map(component => [component.id, component.version, component.health]).sort(), [
      ['init-directory', '1.0.0', 'healthy'],
      ['init-retained', '1.0.0', 'healthy'],
      ['init-source', '1.0.0', 'healthy'],
    ])
    checkpoint.deepEqual(await host.call('init-directory', {}), { legacy: true })
    checkpoint.deepEqual(await host.call('init-source', {}), { legacy: true })
    checkpoint.deepEqual(await host.call('init-retained', {}), { retained: true })
  } finally {
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

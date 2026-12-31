// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { describePlugin } from '../../../release/plugin-release.js'
import { releaseSnapshotBytes } from '../../../release/src/release-combination.js'
import { flowTest, type Assertions } from '../../../testing/flow-test.js'
import { singleAccountFixture } from '../../../testing/service-pg.js'
import { npmRegistryFixture } from '../../support/release/npm-registry.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { buildNodeArtifact } from '../../../release/build/node-artifact.js'
import { buildControlBrowserAssets } from '../../../release/build/browser.js'
import { publishNpmArtifact } from '../../../release/src/npm-artifacts.js'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { createHash, randomBytes } from 'node:crypto'

flowTest('isolated production Node bundles start Control and read npm catalog and candidate bytes without node_modules', { category: 'business', timeout: 60_000 }, async flow => {
  const fixture = await npmRegistryFixture(flow)
  const database = await singleAccountFixture()
  const processes: ReturnType<typeof spawn>[] = []
  try {
    const payload = join(fixture.root, 'source')
    await mkdir(payload)
    const original = Buffer.from(JSON.stringify({ componentId: 'bundle-probe', version: '1.0.0-test.1', hostApi: 'server-v1', featureId: 'probe', dependencies: [], pluginScope: { layer: 'business', id: 'probe' }, entry: 'business.mjs', contract: 'contract.json', files: { 'business.mjs': 'export const version="1.0.0-test.1";export default ctx=>{ctx.provide("bundle-probe",{version,health(){},async call(){return version}})}', 'contract.json': '{}' } }))
    await writeFile(join(payload, 'artifact.json'), original)
    const description = describePlugin(original, { artifact: 'artifact.json', publisher: 'test', source: { ref: 'main', commit: 'a'.repeat(40) } })
    const snapshot = releaseSnapshotBytes(description)
    await writeFile(join(payload, 'release.json'), snapshot)
    const reference = await fixture.operation('publish', 'ok', async (assert: Assertions) => {
      const ref = await publishNpmArtifact(fixture.config, { source: payload, metadata: { kind: 'component', componentId: 'bundle-probe', version: '1.0.0-test.1', hostApi: 'server-v1', dependencies: [], publication: { source: description.source!, metadataSha256: createHash('sha256').update(snapshot).digest('hex') } } })
      assert.equal(ref.version, '1.0.0-test.1')
      return ref
    })
    const isolated = join(fixture.root, 'isolated'), build = join(isolated, 'build')
    await mkdir(isolated)
    await writeFile(join(isolated, 'package.json'), '{"type":"module"}')
    const entry = join(fixture.root, 'probe.ts')
    const imports = (file: string) => JSON.stringify(resolve(file))
    await writeFile(entry, `import {fetchNpmArtifact,readNpmArtifactReference} from ${imports('engineering/release/src/npm-artifacts.ts')};import {fetchNpmReleaseCatalog,commitNpmReleaseCatalog} from ${imports('engineering/release/src/npm-release-catalog.ts')};import {setupTelemetry} from ${imports('observability/telemetry/src/telemetry.ts')};import {observeLocal} from ${imports('observability/telemetry/src/observe-local.ts')};import {readFile,rm} from 'node:fs/promises';const root=process.env.PROBE_ROOT!;await observeLocal(root,'artifact.bundle.verify',{},async operation=>{const telemetry=setupTelemetry({serviceName:'bundle-probe'});try{const config={registry:process.env.ICODE_NPM_REGISTRY!,cache:root+'/cache',noProxy:'127.0.0.1',observe:telemetry.observe};if(await fetchNpmReleaseCatalog(config)!==undefined)throw new Error('candidate became published catalog');const ref=JSON.parse(process.env.PROBE_REF!);const indexed=await readNpmArtifactReference(config,ref.name,ref.version);if(indexed.integrity!==ref.integrity||indexed.tarball!==ref.tarball)throw new Error('frozen candidate changed');const prepared=await fetchNpmArtifact(config,ref,root);try{const bytes=await readFile(prepared.payload+'/artifact.json');const release={...JSON.parse(process.env.PROBE_RELEASE!),npmArtifact:ref};await commitNpmReleaseCatalog(config,{catalog:{schemaVersion:2,revision:'0'.repeat(64),releases:{[release.componentId]:{[release.version]:release}},platform:{},bootstrap:{},features:{},combinations:{}}});process.stdout.write(JSON.stringify({metadata:prepared.metadata,bytes:bytes.toString('base64')}));operation.event('artifact.bundle.verified',{version:prepared.metadata.version})}finally{await rm(prepared.directory,{recursive:true,force:true})}}finally{await telemetry.shutdown()}});`)
    await buildNodeArtifact({ control: 'console/src/index.ts', service: 'framework/service/business-host/src/runtime/index.ts', probe: entry }, build, '1.0.0-test.1')
    const browser = await buildControlBrowserAssets({ outdir: join(build, 'ui'), write: true })
    const socket = createServer()
    await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve))
    const port = (socket.address() as { port: number }).port
    await new Promise<void>(resolve => socket.close(() => resolve()))
    const signingKey = join(isolated, 'signing.key')
    await writeFile(signingKey, randomBytes(32).toString('base64url'), { mode: 0o600 })
    const env: NodeJS.ProcessEnv = { ...process.env, ICODE_PLUGIN_POLICY: JSON.stringify({ disabled: [], config: {} }), ICODE_ARTIFACT_ARCHIVE_ROOT: join(isolated, 'archive'), ICODE_ARTIFACT_ARCHIVE_ORIGIN: `http://127.0.0.1:${port}`, ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY_FILE: signingKey, ICODE_SERVER_PORT: String(port), ICODE_SERVER_DATA: join(isolated, 'state/control.json'), ICODE_SERVER_COMPONENTS: join(isolated, 'state/components'), ICODE_NPM_REGISTRY: fixture.config.registry, ICODE_NPM_CACHE: join(isolated, 'cache'), ICODE_DEPLOYMENT_ENVIRONMENT: 'test', ICODE_ADMIN_USERNAME: 'bundle-probe', ICODE_ADMIN_PASSWORD: 'isolated-password', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' }
    delete env.NODE_PATH; delete env.NODE_OPTIONS
    env.ICODE_COMPONENT_VERSION = '1.0.0-test.1'
    const traced = processTrace(flow, isolated, { name: 'artifact.bundle.verify', terminal: 'ok', checkpoints: { verified: { event: 'artifact.bundle.verified', attributes: { version: reference.version } } } })
    await traced.operation.checkpoint('verified', async (assert: Assertions) => {
      const control = spawn(process.execPath, [join(build, 'control.js')], { cwd: isolated, env, stdio: ['ignore', 'pipe', 'pipe'] })
      processes.push(control)
      let stderr = ''; control.stderr!.on('data', chunk => { stderr += chunk })
      const closed = once(control, 'close')
      const origin = `http://127.0.0.1:${port}`
      let healthy = false
      for (let attempt = 0; attempt < 100; attempt++) {
        if (control.exitCode !== null) throw new Error(`bundled Control exited: ${stderr}`)
        try { healthy = (await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1000) })).status === 200 } catch (error) { if (!(error instanceof TypeError)) throw error }
        if (healthy) break
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert.ok(healthy, stderr)
      for (const asset of browser.manifest.assets) {
        const response = await fetch(`${origin}${asset.path}`)
        assert.equal(response.status, 200)
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), browser.files.get(asset.file))
      }
      const login = await fetch(`${origin}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'bundle-probe', password: 'isolated-password' }) })
      assert.equal(login.status, 200)
      const session = await login.json() as { accessToken: string }
      const catalog = await fetch(`${origin}/api/releases/catalog`, { headers: { authorization: `Bearer ${session.accessToken}` } })
      assert.equal(catalog.status, 503)
      assert.deepEqual(await catalog.json(), { error: 'npm publication catalog is not initialized' })
      const probe = spawn(process.execPath, [join(build, 'probe.js')], { cwd: isolated, env: { ...env, ...traced.env, NODE_OPTIONS: '', NODE_PATH: '', PROBE_ROOT: isolated, PROBE_REF: JSON.stringify(reference), PROBE_RELEASE: JSON.stringify(description), ICODE_NPM_REGISTRY: fixture.config.registry }, stdio: ['ignore', 'pipe', 'pipe'] })
      processes.push(probe)
      let output = '', failure = ''; probe.stdout!.on('data', chunk => { output += chunk }); probe.stderr!.on('data', chunk => { failure += chunk })
      const [code] = await once(probe, 'close')
      assert.equal(code, 0, failure)
      await traced.collect()
      const result = JSON.parse(output)
      assert.equal(result.metadata.componentId, 'bundle-probe')
      assert.equal(result.metadata.version, reference.version)
      assert.deepEqual(Buffer.from(result.bytes, 'base64'), original)
      const published = await fetch(`${origin}/api/releases/catalog`, { headers: { authorization: `Bearer ${session.accessToken}` } })
      assert.equal(published.status, 200, await published.clone().text())
      const visible = await published.json() as { releases: Array<{ componentId: string; version: string; artifact: string }> }
      const artifact = visible.releases.find(item => item.componentId === 'bundle-probe')!
      assert.equal(artifact.version, reference.version)
      const downloaded = await fetch(artifact.artifact)
      assert.equal(downloaded.status, 200, await downloaded.clone().text())
      assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), original)
      const serviceSocket = createServer()
      await new Promise<void>(resolve => serviceSocket.listen(0, '127.0.0.1', resolve))
      const servicePort = (serviceSocket.address() as { port: number }).port
      await new Promise<void>(resolve => serviceSocket.close(() => resolve()))
      const service = spawn(process.execPath, [join(build, 'service.js')], { cwd: isolated, env: { ...env, ICODE_PG_URL: database.pg.url, ICODE_BUSINESS_DATA: join(isolated, 'state/service'), ICODE_BUSINESS_PORT: String(servicePort), ICODE_BUSINESS_TOKEN: 'probe-management', ICODE_BUSINESS_CALL_TOKEN: 'probe-call' }, stdio: ['ignore', 'pipe', 'pipe'] })
      processes.push(service)
      let serviceFailure = ''; service.stderr!.on('data', chunk => { serviceFailure += chunk })
      const serviceClosed = once(service, 'close')
      const serviceOrigin = `http://127.0.0.1:${servicePort}`
      let serviceHealthy = false
      for (let attempt = 0; attempt < 100; attempt++) {
        if (service.exitCode !== null) throw new Error(serviceFailure)
        try { serviceHealthy = (await fetch(`${serviceOrigin}/health`)).status === 200 } catch (error) { if (!(error instanceof TypeError)) throw error }
        if (serviceHealthy) break
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert.ok(serviceHealthy, serviceFailure)
      const hash = (value: Buffer) => createHash('sha256').update(value).digest('hex')
      const release = { ...description, npmArtifact: reference }
      const host = { nodeId: 'server', role: 'server', requiresConfirmation: false, components: [{ release, baseline: null, enabled: true, change: true }] }
      const planId = hash(Buffer.from('isolated-real-service-preparation'))
      const preparationId = hash(Buffer.from(JSON.stringify({ planId, host })))
      const prepared = await fetch(`${serviceOrigin}/components/deployments/prepare`, { method: 'POST', headers: { authorization: 'Bearer probe-management', 'content-type': 'application/json' }, body: JSON.stringify({ planId, preparationId, host, holdUntilReleased: false, artifacts: { [release.sha256]: result.bytes } }) })
      assert.equal(prepared.status, 200, await prepared.clone().text())
      assert.equal((await prepared.json() as { phase: string }).phase, 'ready')
      service.kill('SIGTERM')
      assert.equal((await serviceClosed)[0], 0, serviceFailure)
      control.kill('SIGTERM')
      const [controlCode] = await closed
      assert.equal(controlCode, 0, stderr)
      const controlSourceMap = JSON.parse(await readFile(join(build, 'control.js.map'), 'utf8')) as { sources?: string[] }
      assert.ok(controlSourceMap.sources?.some(source => source.endsWith('node_modules/undici/index.js')), 'production Control bundles the npm transport')
      assert.equal(controlSourceMap.sources?.some(source => /node_modules\/(?:make-fetch-happen|libnpmpublish|npm-registry-fetch|pnpm|tar|pacote)\//.test(source)), false)
      assert.ok(controlSourceMap.sources?.some(source => source.endsWith('node_modules/tar-stream/headers.js')), 'production Control bundles the archive reader')
    })
  } finally {
    for (const child of processes) if (child.exitCode === null && child.signalCode === null) { const closed = once(child, 'close'); child.kill('SIGTERM'); await closed }
    await database.close()
    await fixture.close()
  }
})

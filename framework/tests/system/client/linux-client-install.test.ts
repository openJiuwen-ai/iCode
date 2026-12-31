// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { createTarArchive as createTar } from '../../../shared/archive/safe-tar.js'

import { clientPlatformIds } from '../../../../engineering/release/contracts/client-platform.js'
import { readCoreInstance, verifyCoreInstance } from '../../../client/shared/core-instance/core-instance.js'
import { activePlatformComponent, readPlatformInventory } from '../../../client/installation/src/platform-component-store.js'
import { LocalProbe } from '../../../client/installation/src/management/probe.js'
import { supervisorSocket } from '../../../client/installation/src/management/node-supervisor.js'
import { assembleBootstrapApp } from '../../../../engineering/release/assemble-bootstrap.js'
import { platformMechanismPlan as platformInstallPlan, platformInstallReinstallBaseline } from '../../../../operations/tests/support/applications/deployment/platform-mechanism-plan.js'
import { verifyLinuxInstallInContainer } from '../../support/client/linux-install-container.js'
import { nativeInstallEvidence } from '../../support/client/native-install-evidence.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'

const exec = promisify(execFile)

async function release(root: string, version: string, failing = false) {
  const directory = join(root, version)
  const app = join(directory, 'app')
  const runtime = join(directory, 'node-runtime')
  await mkdir(join(runtime, 'bin'), { recursive: true })
  let artifacts = 'dist'
  if (failing) {
    artifacts = join(directory, 'artifacts')
    await Promise.all([
      cp('dist/components', join(artifacts, 'components'), { recursive: true }),
      cp('dist/platform', join(artifacts, 'platform'), { recursive: true }),
    ])
    for (const componentId of clientPlatformIds) {
      const path = join(artifacts, 'components', componentId, 'artifact.json')
      const artifact = JSON.parse(await readFile(path, 'utf8'))
      artifact.version = version
      if (componentId === 'client-installer') artifact.files['deploy/bootstrap-client.js'] = Buffer.from("console.error('candidate bootstrap failed'); process.exit(23)\n").toString('base64')
      await writeFile(path, JSON.stringify(artifact))
    }
    const bomPath = join(artifacts, 'platform', 'bom.json')
    const bom = JSON.parse(await readFile(bomPath, 'utf8'))
    bom.version = version
    for (const component of bom.components) component.version = version
    await writeFile(bomPath, JSON.stringify(bom))
  }
  const { files } = await assembleBootstrapApp(artifacts, app, version)
  await cp(process.execPath, join(runtime, 'bin', 'node'))
  await chmod(join(runtime, 'bin', 'node'), 0o755)
  await Promise.all([
    createTar({ file: join(directory, 'app.tar.gz'), cwd: app, gzip: true, portable: true }, files.map(name => `dist/${name}`).sort()),
    exec('tar', ['-czf', join(directory, 'runtime.tar.gz'), '-C', directory, 'node-runtime']),
  ])
  const sums = await Promise.all(['app.tar.gz', 'runtime.tar.gz'].map(async name =>
    `${createHash('sha256').update(await readFile(join(directory, name))).digest('hex')} ${name}`))
  await writeFile(join(directory, 'SHA256SUMS.txt'), sums.join('\n') + '\n')
  return platformInstallPlan(directory, artifacts, version, 'app.tar.gz')
}

flowTest('Linux installs both profiles with the Node supervisor, preserves data and restores a failed replacement', { category: 'business',
  timeout: process.env.ICODE_RUN_LINUX_INSTALL_TESTS === 'true' ? 240_000 : 900_000,
  skip: process.platform !== 'linux' && 'requires Linux and Docker',
}, async flow => {
  if (process.env.ICODE_RUN_LINUX_INSTALL_TESTS !== 'true') return verifyLinuxInstallInContainer(flow)
  await flow.precondition('Linux container without systemd or unzip', async (checkpoint: Assertions) => {
  checkpoint.equal(process.platform, 'linux')
  checkpoint.notEqual((await readFile('/proc/1/comm', 'utf8')).trim(), 'systemd')
  await exec('sh', ['-ec', '! command -v systemctl && ! command -v unzip'])
  const scope = process.getuid!() === 0 ? 'system' : 'user'
  const serviceDirectory = scope === 'system' ? '/etc/systemd/system' : join(process.env.HOME!, '.config/systemd/user')
  const commandDirectory = scope === 'system' ? '/usr/local/bin' : join(process.env.HOME!, '.local/bin')
  const units = ['', '-test', '-test-a', '-test-b'].flatMap(suffix => ['client', 'core', 'ui', 'daemon', 'gateway'].map(name => `icode-teams${suffix}-${name}.service`))
  for (const unit of units) await checkpoint.rejects(lstat(join(serviceDirectory, unit)), { code: 'ENOENT' })
  for (const command of ['icode-teams', 'icode-teams-test', 'icode-teams-test-a', 'icode-teams-test-b']) await checkpoint.rejects(lstat(join(commandDirectory, command)), { code: 'ENOENT' })
  const ports = { prod: [45831, 45832, 45833], test: [46831, 46832, 46833] }
  const probe = new LocalProbe()
  for (const port of [...ports.prod, ...ports.test]) checkpoint.equal(await probe.listening(port), false, `port already in use: ${port}`)
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'icode-linux-platform-')))
  const roots = { prod: join(workspace, '安装 root'), test: join(workspace, '测试安装 root') }
  const secondTestRoot = join(workspace, '测试安装 b root')
  const innerTraceparent = process.env.ICODE_LINUX_INSTALL_PROD_TRACEPARENT!
  const innerTrace = processTrace(flow, roots.prod, { name: 'client.install', componentId: 'installer', terminal: 'ok', traceparent: innerTraceparent,
    checkpoints: { stopped: { event: 'operation.completed', attributes: { name: 'client.install' } } } })
  const stableVersion = JSON.parse(await readFile('dist/platform/bom.json', 'utf8')).version as string
  const stable = await release(join(workspace, 'releases'), stableVersion)
  const failing = await release(join(workspace, 'releases'), stableVersion + '-failing', true)
  let failedCandidate = false
  let planEnvironment: 'prod' | 'test' = 'prod'
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (url.pathname === '/api/bootstrap/install-plan.json') {
      checkpoint.equal(url.searchParams.get('platform'), `linux-${process.arch}`)
      return response.end(JSON.stringify((failedCandidate ? failing : stable).plan(`http://${request.headers.host}`, planEnvironment, await platformInstallReinstallBaseline(request))))
    }
    const digest = url.pathname.match(/^\/client-artifacts\/sha256\/([a-f0-9]{64})$/)?.[1]
    if (digest) {
      const bytes = stable.blobs.get(digest) ?? failing.blobs.get(digest)
      if (!bytes) return response.writeHead(404).end()
      return response.end(bytes)
    }
    if (url.pathname === '/api/nodes/enroll') {
      let body = ''
      for await (const chunk of request) body += chunk
      const input = JSON.parse(body) as { credential: string }
      return response.end(JSON.stringify({ nodeId: 'linux-native-install', credential: input.credential }))
    }
    if (url.pathname === '/api/node/otlp/v1/logs' || url.pathname === '/api/node/otlp/v1/traces') return response.writeHead(200, { 'content-type': 'application/json' }).end('{"partialSuccess":{}}')
    response.writeHead(404).end()
  })
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const install = (profile: 'prod' | 'test', trace = true) => {
    planEnvironment = profile
    const traceparent = process.env[failedCandidate ? 'ICODE_LINUX_INSTALL_FAIL_TRACEPARENT' : profile === 'prod' ? 'ICODE_LINUX_INSTALL_PROD_TRACEPARENT' : 'ICODE_LINUX_INSTALL_TEST_TRACEPARENT']
    const directory = failedCandidate ? ['--non-interactive'] : ['--root', roots[profile]]
    return exec('sh', [resolve('framework/client/installation/src/install.sh'), ...directory, '--profile', profile, ...(profile === 'test' ? ['--instance', 'a'] : []), '--server', origin], { timeout: 150_000,
      env: { ...process.env, ICODE_ACCOUNT_OAUTH_CALLBACK_PORT: undefined, ...(profile === 'test' ? { ICODE_CORE_PORT: '46831', ICODE_DAEMON_PORT: '46832', ICODE_UI_PORT: '46833' } : {}), ...(trace && traceparent ? { ICODE_INSTALL_TRACEPARENT: traceparent } : {}) } })
  }
  const snapshotInstallTrace = async (profile: 'prod' | 'test', variable: string) => {
    const evidence = process.env.ICODE_LINUX_INSTALL_EVIDENCE
    const traceId = process.env[variable]?.split('-')[1]
    if (!evidence || !traceId) return
    const directory = join(evidence, 'logs/operations')
    await mkdir(directory, { recursive: true })
    await cp(join(roots[profile], 'logs/operations', `${traceId}.ndjson`), join(directory, `${traceId}.ndjson`))
  }
  const uninstall = (profile: 'prod' | 'test') => exec('sh', [resolve('framework/client/installation/src/uninstall.sh'), '--root', roots[profile]], { timeout: 60_000 })
  const cli = (profile: 'prod' | 'test', action: string) => exec(join(commandDirectory, profile === 'test' ? 'icode-teams-test-a' : 'icode-teams'), [action, '--json'], { timeout: 60_000 })
  const waitForServices = async (profile: 'prod' | 'test') => {
    let observed: unknown
    for (let attempt = 0; attempt < 100; attempt++) {
      const health = await Promise.all(ports[profile].slice(1).map(port => probe.health(port)))
      if (health.every(item => item.healthy)) return
      observed = health
      await new Promise(ready => setTimeout(ready, 100))
    }
    checkpoint.fail(`restored ${profile} services did not become healthy: ${JSON.stringify(observed)}`)
  }
  let passed = false
  try {
    for (const profile of ['prod', 'test'] as const) {
      const installed = await install(profile)
      try { await snapshotInstallTrace(profile, profile === 'prod' ? 'ICODE_LINUX_INSTALL_PROD_TRACEPARENT' : 'ICODE_LINUX_INSTALL_TEST_TRACEPARENT') }
      catch (error) {
        const [listing] = await Promise.allSettled([readdir(join(roots[profile], 'logs/operations'))])
        throw new Error(`Completed ${profile} installation has no expected native journal; journals=${listing.status === 'fulfilled' ? JSON.stringify(listing.value) : String(listing.reason)}; installer=${installed.stderr}`, { cause: error })
      }
      if (profile === 'prod') await innerTrace.operation.checkpoint('stopped', (assert: Assertions) => assert.doesNotReject(innerTrace.collect()))
      checkpoint.match(installed.stderr, /Installation complete/)
      const root = roots[profile]
      checkpoint.ok(installed.stdout.split('\n').includes(`Installation directory: ${root}`))
      const binding = JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8'))
      checkpoint.equal(binding.scope, scope)
      checkpoint.equal(binding.serviceManager, 'node')
      checkpoint.equal(binding.owner, String(process.getuid!()))
      checkpoint.equal(binding.root, root)
      checkpoint.equal(binding.serviceDirectory, serviceDirectory)
      if (profile === 'test') checkpoint.equal(binding.instance, 'a')
      checkpoint.equal(JSON.parse((await cli(profile, 'status')).stdout).healthy, true)
      const values = Object.fromEntries((await readFile(join(root, 'state/client.env'), 'utf8')).trim().split('\n').map(line => {
        const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)]
      }))
      checkpoint.equal(values.ICODE_PROFILE, profile)
      checkpoint.equal(values.ICODE_ACCOUNT_OAUTH_CALLBACK_PORT, profile === 'prod' ? '38443' : undefined)
      if (profile === 'prod') {
        await exec(binding.commandPath, ['share', 'start'])
        const shared = await fetch(`http://127.0.0.1:${ports.prod[2]}/api/supervision/share`, { headers: { authorization: `Bearer ${values.ICODE_LOCAL_CREDENTIAL}` } })
        checkpoint.equal(shared.status, 200)
        const endpoint = await shared.json() as { port: number }
        const script = (await exec(binding.commandPath, ['share', 'ssh', 'user@linux-host'])).stdout
        checkpoint.ok(script.includes(`-L 127.0.0.1:${endpoint.port}:127.0.0.1:${endpoint.port} -L 127.0.0.1:38443:127.0.0.1:38443`))
        const configFile = join(root, 'state/client.env'), original = await readFile(configFile, 'utf8')
        for (const conflict of [...ports.prod, endpoint.port]) {
          await writeFile(configFile, original.replace('ICODE_ACCOUNT_OAUTH_CALLBACK_PORT=38443', `ICODE_ACCOUNT_OAUTH_CALLBACK_PORT=${conflict}`))
          await checkpoint.rejects(exec(binding.commandPath, ['share', 'ssh', 'user@linux-host']), /CALLBACK_PORT.*conflicts with/)
        }
        await writeFile(configFile, original)
        const occupied = createServer()
        await new Promise<void>(resolve => occupied.listen(38443, '127.0.0.1', resolve))
        try { await checkpoint.rejects(exec(binding.commandPath, ['share', 'ssh', 'user@linux-host']), /127.0.0.1:38443 is already listening/) }
        finally { await new Promise<void>(resolve => occupied.close(() => resolve())) }
      }
      checkpoint.equal(values.ICODE_NODE_ID, undefined)
      checkpoint.ok(values.ICODE_PENDING_NODE_ID)
      checkpoint.equal((await stat(join(root, 'state/client.env'))).mode & 0o777, 0o600)
      const core = await readCoreInstance(join(root, 'state'))
      checkpoint.ok(core)
      await verifyCoreInstance(core!, values.ICODE_LOCAL_CREDENTIAL, traceHeaders)
      const plan = JSON.parse(await readFile(join(root, 'state/install-plan.json'), 'utf8'))
      const inventory = await readPlatformInventory(join(root, 'state'))
      checkpoint.deepEqual(inventory.components.map(item => item.componentId).sort(), [...clientPlatformIds].sort())
      for (const reference of inventory.components) {
        const artifact = plan.artifacts.find((item: { componentId: string }) => item.componentId === reference.componentId)
        checkpoint.equal(reference.version, artifact.version)
        checkpoint.equal(reference.sha256, artifact.sha256)
        await activePlatformComponent(join(root, 'state'), reference.componentId)
      }
      const headers = { authorization: `Bearer ${values.ICODE_LOCAL_CREDENTIAL}` }
      const readiness = await fetch(`http://127.0.0.1:${ports[profile][0]}/api/install/readiness`, { headers })
      checkpoint.equal(readiness.status, 200)
      const observed = await readiness.json() as { components: Array<{ id: string; version: string; health: string }> }
      for (const artifact of plan.artifacts.filter((item: { type: string }) => item.type === 'feature')) {
        checkpoint.ok(observed.components.some(item => item.id === artifact.componentId && item.version === artifact.version && item.health === 'healthy'))
      }
      const business = await fetch(`http://127.0.0.1:${ports[profile][0]}/api/bundles/test-platform-startup/call`, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{"action":"fixture-status"}',
      })
      const businessBody = await business.json() as { error?: string; result?: { fixture?: string; version?: string } }
      checkpoint.equal(business.status, 200, businessBody.error)
      checkpoint.deepEqual(businessBody.result, { fixture: 'test-platform-startup', version: '1.0.0' })
      checkpoint.match(await fetch(`http://127.0.0.1:${ports[profile][2]}`).then(r => r.text()), new RegExp(`data-profile="${profile}"`))
      checkpoint.equal((await lstat((await supervisorSocket(binding))!)).isSocket(), true)
      for (const unit of units) await checkpoint.rejects(lstat(join(serviceDirectory, unit)), { code: 'ENOENT' })
    }
    await exec('sh', [resolve('framework/client/installation/src/install.sh'), '--root', secondTestRoot, '--profile', 'test', '--instance', 'b', '--server', origin], {
      timeout: 150_000, env: { ...process.env, ICODE_CORE_PORT: '47831', ICODE_DAEMON_PORT: '47832', ICODE_UI_PORT: '47833' },
    })
    const secondCommand = join(commandDirectory, 'icode-teams-test-b')
    checkpoint.equal(JSON.parse((await exec(secondCommand, ['status', '--json'])).stdout).healthy, true)
    const socket = async (root: string) => supervisorSocket(JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8')))
    checkpoint.notEqual(await socket(roots.test), await socket(secondTestRoot))
    const firstEnvironment = await readFile(join(roots.test, 'state/client.env'), 'utf8')
    const secondEnvironment = await readFile(join(secondTestRoot, 'state/client.env'), 'utf8')
    checkpoint.notEqual(firstEnvironment.match(/^ICODE_LOCAL_CREDENTIAL=(.*)$/m)?.[1], secondEnvironment.match(/^ICODE_LOCAL_CREDENTIAL=(.*)$/m)?.[1])
    await cli('test', 'stop')
    await cli('test', 'stop')
    checkpoint.equal(JSON.parse((await exec(secondCommand, ['status', '--json'])).stdout).healthy, true)
    for (const port of ports.test) checkpoint.equal(await probe.listening(port), false)
    await cli('prod', 'status')
    await cli('test', 'start')
    await cli('test', 'restart')
    checkpoint.equal(JSON.parse((await exec(secondCommand, ['status', '--json'])).stdout).healthy, true)
    checkpoint.equal(JSON.parse((await cli('test', 'status')).stdout).healthy, true)
    await cli('prod', 'stop')
    const configFile = join(roots.prod, 'state/client.env')
    await writeFile(configFile, (await readFile(configFile, 'utf8')).replace('ICODE_ACCOUNT_OAUTH_CALLBACK_PORT=38443', 'ICODE_ACCOUNT_OAUTH_CALLBACK_PORT=39443'))
    await cli('prod', 'start')
    checkpoint.match((await exec(join(commandDirectory, 'icode-teams'), ['share', 'ssh', 'user@linux-host'])).stdout, /-L 127\.0\.0\.1:39443:127\.0\.0\.1:39443/)
    const savedEnvironment = await readFile(configFile, 'utf8')
    failedCandidate = true
    await checkpoint.rejects(install('prod'), /candidate bootstrap failed/)
    await snapshotInstallTrace('prod', 'ICODE_LINUX_INSTALL_FAIL_TRACEPARENT')
    checkpoint.equal(await readFile(join(roots.prod, 'state/client.env'), 'utf8'), savedEnvironment)
    checkpoint.match((await exec(join(commandDirectory, 'icode-teams'), ['share', 'ssh', 'user@linux-host'])).stdout, /-L 127\.0\.0\.1:39443:127\.0\.0\.1:39443/)
    await waitForServices('prod')
    checkpoint.equal(JSON.parse((await cli('prod', 'status')).stdout).healthy, true)
    for (const profile of ['prod', 'test'] as const) {
      await mkdir(join(roots[profile], 'plugins/example/data'), { recursive: true })
      await writeFile(join(roots[profile], 'plugins/example/data/facts.json'), 'preserved')
      await uninstall(profile)
      checkpoint.equal(await readFile(join(roots[profile], 'plugins/example/data/facts.json'), 'utf8'), 'preserved')
      await checkpoint.rejects(lstat(join(commandDirectory, profile === 'test' ? 'icode-teams-test-a' : 'icode-teams')), { code: 'ENOENT' })
      for (const directory of ['app', 'runtime', 'desktop', 'base-previous']) await checkpoint.rejects(lstat(join(roots[profile], directory)), { code: 'ENOENT' })
      for (const port of ports[profile]) checkpoint.equal(await probe.listening(port), false)
    }
    checkpoint.equal(JSON.parse((await exec(secondCommand, ['status', '--json'])).stdout).healthy, true)
    await exec('sh', [resolve('framework/client/installation/src/uninstall.sh'), '--root', secondTestRoot], { timeout: 60_000 })
    failedCandidate = false
    const reinstalled = await install('prod', false)
    checkpoint.match(reinstalled.stderr, /Installation complete/)
    checkpoint.equal(await readFile(join(roots.prod, 'state/client.env'), 'utf8'), savedEnvironment)
    checkpoint.match((await exec(join(commandDirectory, 'icode-teams'), ['share', 'ssh', 'user@linux-host'])).stdout, /-L 127\.0\.0\.1:39443:127\.0\.0\.1:39443/)
    checkpoint.equal(await readFile(join(roots.prod, 'plugins/example/data/facts.json'), 'utf8'), 'preserved')
    checkpoint.equal(JSON.parse((await cli('prod', 'status')).stdout).healthy, true)
    for (const port of ports.test) checkpoint.equal(await probe.listening(port), false)
    await uninstall('prod')
    for (const unit of units) await checkpoint.rejects(lstat(join(serviceDirectory, unit)), { code: 'ENOENT' })
    passed = true
    console.log(`Verified native Linux installation scope: ${scope}`)
  } finally {
    if (!passed) {
      for (const root of [...Object.values(roots), secondTestRoot]) console.error('[Linux native startup evidence]', JSON.stringify(await nativeInstallEvidence(root)))
    }
    server.closeAllConnections()
    await new Promise<void>((ready, reject) => server.close(error => error ? reject(error) : ready()))
    const evidence = process.env.ICODE_LINUX_INSTALL_EVIDENCE
    if (evidence) {
      await mkdir(join(evidence, 'logs/operations'), { recursive: true })
      for (const root of [...Object.values(roots), secondTestRoot]) await cp(join(root, 'logs/operations'), join(evidence, 'logs/operations'), { recursive: true, force: true }).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      })
    }
    if (passed) await rm(workspace, { recursive: true })
    else console.error(`Linux installation evidence retained at ${workspace}`)
  }
  })
})

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { readCoreInstance, verifyCoreInstance } from '../../../client/shared/core-instance/core-instance.js'
import { activePlatformComponent, readPlatformInventory } from '../../../client/installation/src/platform-component-store.js'
import { clientPlatformIds } from '../../../../engineering/release/contracts/client-platform.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { promisify } from 'node:util'
import { platformMechanismPlan as platformInstallPlan, platformInstallReinstallBaseline } from '../../../../operations/tests/support/applications/deployment/platform-mechanism-plan.js'
import { LocalProbe } from '../../../client/installation/src/management/probe.js'
import { assembleBootstrapApp } from '../../../../engineering/release/assemble-bootstrap.js'
import { supervisorSocket } from '../../../client/installation/src/management/node-supervisor.js'
import { readInstallationTransaction } from '../../../client/updates/src/installation-state.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { installerTerminalDriver } from '../../support/client/installer-terminal.js'
import { buildFaultInjectedClientUpdate } from '../../support/client/installer-fault-fixture.js'

const exec = promisify(execFile)
const instance = process.env.ICODE_TEST_INSTALL_INSTANCE
if (instance !== undefined && !/^[a-z][a-z0-9-]{0,31}$/.test(instance)) throw new Error('invalid isolated macOS test instance')
const instanceSuffix = instance ? `-${instance}` : ''
const appName = (profile: 'prod' | 'test') => `${profile === 'test' ? 'iCode Teams Test' : 'iCode Teams'}${instance ? ` (${instance})` : ''}.app`
const labels = ['', '-test'].flatMap(suffix => ['client', 'core', 'ui', 'daemon', 'gateway'].map(name => `ai.icode-teams${suffix}${instanceSuffix}.${name}`))
async function unusedPort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((ready, reject) => probe.once('error', reject).listen(0, '127.0.0.1', ready))
  const port = (probe.address() as { port: number }).port
  await new Promise<void>((closed, reject) => probe.close(error => error ? reject(error) : closed()))
  return port
}


async function release(root: string, version: string, fault?: 'readiness' | 'cutover') {
  const directory = join(root, version)
  const app = join(directory, 'app')
  const runtime = join(directory, 'node-runtime')
  await mkdir(join(runtime, 'bin'), { recursive: true })
  let artifacts = 'dist'
  if (fault) {
    artifacts = join(directory, 'artifacts')
    await Promise.all([
      cp('dist/components', join(artifacts, 'components'), { recursive: true }),
      cp('dist/platform', join(artifacts, 'platform'), { recursive: true }),
    ])
    for (const componentId of clientPlatformIds) {
      const path = join(artifacts, 'components', componentId, 'artifact.json')
      const artifact = JSON.parse(await readFile(path, 'utf8'))
      artifact.version = version
      if (componentId === 'client-installer') {
        const installer = await buildFaultInjectedClientUpdate(
          fault === 'readiness' ? 'macos-readiness' : 'macos-cutover',
          artifact.version,
        )
        artifact.files['deploy/client-update.js'] = installer.toString('base64')
      }
      await writeFile(path, JSON.stringify(artifact))
    }
    const bomPath = join(artifacts, 'platform', 'bom.json')
    const bom = JSON.parse(await readFile(bomPath, 'utf8'))
    bom.version = version
    for (const component of bom.components) component.version = version
    await writeFile(bomPath, JSON.stringify(bom))
  }
  await assembleBootstrapApp(artifacts, app, version)
  await cp(process.execPath, join(runtime, 'bin', 'node'))
  await chmod(join(runtime, 'bin', 'node'), 0o755)
  await Promise.all([
    exec('zip', ['-qry', join(directory, 'app.zip'), '.'], { cwd: app }),
    exec('tar', ['-czf', join(directory, 'runtime.tar.gz'), '-C', directory, 'node-runtime']),
  ])
  const sums = await Promise.all(['app.zip', 'runtime.tar.gz'].map(async name =>
    `${createHash('sha256').update(await readFile(join(directory, name))).digest('hex')} ${name}`))
  await writeFile(join(directory, 'SHA256SUMS.txt'), sums.join('\n') + '\n')
  return platformInstallPlan(directory, artifacts, version)
}

flowTest('macOS edits the install directory in a terminal and reinstalls there unattended', {
  category: 'business', timeout: 180_000,
  skip: (process.env.ICODE_RUN_PLATFORM_INSTALL_TESTS !== 'true' || !!instance) && 'requires an isolated macOS host and unused standard service names',
}, async flow => {
  const home = process.env.HOME!
  const defaultRoot = join(home, '.icode-teams')
  const command = join(home, '.local/bin/icode-teams')
  await flow.precondition('Clean macOS installation scope', async (checkpoint: Assertions) => {
    checkpoint.equal(process.platform, 'darwin')
    checkpoint.ok(['x64', 'arm64'].includes(process.arch))
    await exec('launchctl', ['print', `gui/${process.getuid!()}`])
    const jobs = (await exec('launchctl', ['list'])).stdout
    const prodLabels = labels.filter(label => label.startsWith('ai.icode-teams.'))
    checkpoint.ok(prodLabels.every(label => !jobs.includes(label)))
    for (const path of [defaultRoot, command, join(home, 'Applications', appName('prod')),
      ...prodLabels.map(label => join(home, 'Library/LaunchAgents', `${label}.plist`))]) {
      await checkpoint.rejects(lstat(path), { code: 'ENOENT' })
    }
    const probe = new LocalProbe()
    for (const port of [45831, 45832, 45833]) checkpoint.equal(await probe.listening(port), false)
  })
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'icode-macos-directory-')))
  const root = join(workspace, '自选 安装目录')
  const installer = resolve('framework/client/installation/src/install.sh')
  const bindingFile = join(root, 'state/client-management.json')
  const server = createServer()
  try {
    const { version } = JSON.parse(await readFile('dist/platform/bom.json', 'utf8')) as { version: string }
    const stable = await release(workspace, version)
    server.on('request', async (request, response) => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (url.pathname === '/api/bootstrap/install-plan.json' && url.searchParams.get('platform') === `darwin-${process.arch}`) {
        return response.end(JSON.stringify(stable.plan(`http://${request.headers.host}`, 'prod', await platformInstallReinstallBaseline(request))))
      }
      const digest = url.pathname.match(/^\/client-artifacts\/sha256\/([a-f0-9]{64})$/)?.[1]
      const bytes = digest && stable.blobs.get(digest)
      if (bytes) return response.end(bytes)
      response.writeHead(404).end()
    })
    await new Promise<void>((ready, reject) => server.once('error', reject).listen(0, '127.0.0.1', ready))
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const installTrace = () => processTrace(flow, root, {
      name: 'client.install', componentId: 'installer', terminal: 'ok',
      checkpoints: { installed: { event: 'operation.completed', attributes: { name: 'client.install', exitCode: 0 } } },
    })
    const env = (trace: ReturnType<typeof installTrace>) => {
      const environment: NodeJS.ProcessEnv = { ...trace.env, LC_ALL: 'C' }
      for (const key of ['ICODE_INSTALL_ROOT', 'ICODE_INSTALL_INSTANCE', 'ICODE_CORE_PORT', 'ICODE_DAEMON_PORT', 'ICODE_UI_PORT']) delete environment[key]
      return environment
    }
    const first = installTrace()
    const saved = await first.operation.checkpoint('installed', async (checkpoint: Assertions) => {
      const environment = env(first)
      delete environment.CI
      const result = await exec('python3', ['-c', installerTerminalDriver, installer, JSON.stringify(['M', root, '']), '75', '--server', origin],
        { env: environment, timeout: 80_000 })
      await first.collect()
      checkpoint.match(result.stdout, /\[M\] Change directory/)
      checkpoint.ok(result.stdout.split(/\r?\n/).includes(`Installation directory: ${root}`))
      await checkpoint.rejects(lstat(defaultRoot), { code: 'ENOENT' })
      const binding = await readFile(bindingFile, 'utf8')
      checkpoint.equal(JSON.parse(binding).root, root)
      checkpoint.equal(JSON.parse((await exec(command, ['status', '--json'])).stdout).healthy, true)
      return { binding, clientEnv: await readFile(join(root, 'state/client.env'), 'utf8') }
    })
    const second = installTrace()
    await second.operation.checkpoint('installed', async (checkpoint: Assertions) => {
      const result = await exec('sh', [installer, '--server', origin], { env: env(second), timeout: 75_000 })
      await second.collect()
      checkpoint.doesNotMatch(result.stdout + result.stderr, /\[Enter\]/)
      checkpoint.ok(result.stdout.split('\n').includes(`Installation directory: ${root}`))
      checkpoint.equal(await readFile(bindingFile, 'utf8'), saved.binding)
      checkpoint.equal(await readFile(join(root, 'state/client.env'), 'utf8'), saved.clientEnv)
      checkpoint.equal(JSON.parse((await exec(command, ['status', '--json'])).stdout).healthy, true)
      await checkpoint.rejects(lstat(defaultRoot), { code: 'ENOENT' })
    })
  } finally {
    server.close()
    const bound = await lstat(bindingFile).then(() => true, error => {
      if (error.code === 'ENOENT') return false
      throw error
    })
    if (bound) await exec('sh', [resolve('framework/client/installation/src/uninstall.sh'), '--root', root, '--profile', 'prod'], { timeout: 30_000 })
    await rm(workspace, { recursive: true, force: true })
  }
})

flowTest('macOS runs the Node supervisor and migrates LaunchAgents with full rollback', { category: 'business',
  timeout: 600_000,
  skip: process.env.ICODE_RUN_PLATFORM_INSTALL_TESTS !== 'true' && 'requires an explicitly isolated macOS login session',
}, async flow => {
  const { before, ports } = await flow.precondition('Supported host and unused isolated installation resources', async (checkpoint: Assertions) => {
  checkpoint.equal(process.platform, 'darwin', 'the macOS platform job must run on macOS')
  checkpoint.ok(['x64', 'arm64'].includes(process.arch))
  const before = (await exec('launchctl', ['list'])).stdout
  checkpoint.ok(labels.every(label => !before.includes(label)), 'the selected test instance must not already be installed')
  const ownedPaths = [
    ...labels.map(label => join(process.env.HOME!, 'Library/LaunchAgents', `${label}.plist`)),
    ...[appName('prod'), appName('test')].map(name => join(process.env.HOME!, 'Applications', name)),
    ...[`icode-teams${instanceSuffix}`, `icode-teams-test${instanceSuffix}`].map(name => join(process.env.HOME!, '.local/bin', name)),
  ]
  for (const path of ownedPaths) await checkpoint.rejects(lstat(path), { code: 'ENOENT' }, `platform test requires an unused path: ${path}`)
  const ports = { prod: { core: 45831, daemon: 45832, ui: 45833 }, test: { core: 46831, daemon: 46832, ui: 46833 } }
  if (instance) {
    const reserved = new Set<number>()
    for (const profile of ['prod', 'test'] as const) for (const component of ['core', 'daemon', 'ui'] as const) {
      let candidate: number
      do { candidate = await unusedPort() } while (reserved.has(candidate))
      reserved.add(candidate)
      ports[profile][component] = candidate
    }
  }
  checkpoint.equal(new Set(Object.values(ports).flatMap(profile => Object.values(profile))).size, 6, 'both profiles must use six distinct service ports')
  checkpoint.ok(Object.values(ports).flatMap(profile => Object.values(profile)).every(port => Number.isSafeInteger(port) && port >= 1 && port <= 65535), 'isolated service ports must be valid TCP port numbers')
  const initialProbe = new LocalProbe()
  for (const port of [ports.prod.core, ports.prod.daemon, ports.prod.ui, ports.test.core, ports.test.daemon, ports.test.ui]) {
    checkpoint.equal(await initialProbe.listening(port), false, `platform test requires unused port ${port}`)
  }
  return { before, ports }
  })
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'icode-macos-platform-')))
  const root = join(workspace, '安装 root')
  const testRoot = join(workspace, '测试安装 root')
  const releases = join(workspace, 'releases')
  const stableVersion = (JSON.parse(await readFile('dist/platform/bom.json', 'utf8')) as { version: string }).version
  const failingVersion = `${stableVersion}-failing`
  const interruptedVersion = `${stableVersion}-interrupted`
  const stable = await release(releases, stableVersion)
  const failing = await release(releases, failingVersion, 'readiness')
  const interrupted = await release(releases, interruptedVersion, 'cutover')
  let version = stableVersion
  let planEnvironment: 'prod' | 'test' = 'prod'
  const launchDomain = `gui/${process.getuid!()}`

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const path = url.pathname
    if (path === '/api/bootstrap/install-plan.json') {
      if (url.searchParams.get('platform') !== `darwin-${process.arch}`) return response.writeHead(400).end()
      const source = version === stableVersion ? stable : version === failingVersion ? failing : interrupted
      return response.end(JSON.stringify(source.plan(`http://${request.headers.host}`, planEnvironment, await platformInstallReinstallBaseline(request))))
    }
    const digest = path.match(/^\/client-artifacts\/sha256\/([a-f0-9]{64})$/)?.[1]
    if (digest) {
      const bytes = stable.blobs.get(digest) ?? failing.blobs.get(digest) ?? interrupted.blobs.get(digest)
      if (!bytes) return response.writeHead(404).end()
      return response.end(bytes)
    }
    if (path === '/api/nodes/enroll') {
      let body = ''
      for await (const chunk of request) body += chunk
      const input = JSON.parse(body) as { credential: string }
      response.setHeader('content-type', 'application/json')
      return response.end(JSON.stringify({ nodeId: 'macos-ci-node', credential: input.credential }))
    }
    if (path === '/api/node/otlp/v1/logs' || path === '/api/node/otlp/v1/traces') return response.writeHead(200, { 'content-type': 'application/json' }).end('{"partialSuccess":{}}')
    response.writeHead(404).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const installer = resolve('framework/client/installation/src/install.sh')
  const uninstaller = resolve('framework/client/installation/src/uninstall.sh')
  const invoke = (script: string, extra: string[] = [], selectedRoot = root) => {
    const selectedPorts = selectedRoot === testRoot ? ports.test : ports.prod
    return exec('sh', [script, '--root', selectedRoot, ...(instance && script === installer ? ['--instance', instance] : []), ...extra],
      { timeout: 150_000, env: { ...process.env, ICODE_CORE_PORT: String(selectedPorts.core), ICODE_DAEMON_PORT: String(selectedPorts.daemon), ICODE_UI_PORT: String(selectedPorts.ui) } })
  }
  const healthy = async (port: number) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const result = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) })
        if (result.ok) return
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error(`port ${port} did not become healthy`)
  }

  const collected: TelemetryRecord[] = []
  const journalFiles = async (selectedRoot: string) => {
    try { return await readdir(join(selectedRoot, 'logs/operations')) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  }
  const capture = async (selectedRoot: string, run: () => Promise<{ stdout: string; stderr: string }>, allowFailure = false) => {
    const beforeFiles = new Set(await journalFiles(selectedRoot))
    let error: unknown
    let output = { stdout: '', stderr: '' }
    try { output = await run() } catch (failure) {
      if (!allowFailure) throw failure
      error = failure
      output = failure as { stdout: string; stderr: string }
    }
    const files = (await journalFiles(selectedRoot)).filter(file => !beforeFiles.has(file))
    const records = (await Promise.all(files.map(file => readFile(join(selectedRoot, 'logs/operations', file), 'utf8'))))
      .flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord))
    collected.push(...records)
    return { ...output, error, records }
  }
  const operation = (records: TelemetryRecord[], name: string, profile: string, terminal: 'ok' | 'error', checkpoints: Record<string, { event: string; attributes?: Record<string, string | boolean> }>) => flow.operation({
    name, componentId: name.startsWith('client.management.') || name === 'client.startup' ? 'cli' : 'installer', terminal,
    operationId: () => records.find(record => record.kind === 'span' && record.name === name)?.operationId,
    read: () => records,
    checkpoints: Object.fromEntries(Object.entries(checkpoints).map(([key, point]) => [key, {
      ...point, attributes: name === 'client.startup' ? point.attributes : { ...point.attributes, profile },
    }])),
  })
  let passed = false
  try {
    const installation = await capture(root, () => invoke(installer, ['--server', serverUrl, '--service-manager', 'native']))
    const prodInstall = operation(installation.records, 'client.install', 'prod', 'ok', {
      progress: { event: 'client.install.transport.verified' }, installed: { event: 'operation.completed' },
    })
    await prodInstall.checkpoint('progress', async (checkpoint: Assertions) => {
    let stagePosition = -1
    for (const stage of ['Get installation plan', 'Download and verify client base and artifacts', 'Install and verify client', 'Installation complete']) {
      const next = installation.stderr.indexOf(stage)
      checkpoint.ok(next > stagePosition, stage)
      stagePosition = next
    }
    checkpoint.doesNotMatch(installation.stderr, /Initialize Chrys|first installation may take a few minutes/)
    checkpoint.doesNotMatch(installation.stdout, /^v\d+\.\d+\.\d+$/m)
    })
    await Promise.all([healthy(ports.prod.core), healthy(ports.prod.ui)])
    planEnvironment = 'test'
    const testInstallation = await capture(testRoot, () => invoke(installer, ['--profile', 'test', '--server', serverUrl], testRoot))
    const testInstall = operation(testInstallation.records, 'client.install', 'test', 'ok', { installed: { event: 'operation.completed' } })
    await Promise.all([healthy(ports.test.core), healthy(ports.test.ui)])
    const { prodBinding, testBinding } = await testInstall.checkpoint('installed', async (checkpoint: Assertions) => {
    checkpoint.match(await fetch(`http://127.0.0.1:${ports.test.ui}`).then(response => response.text()), /data-profile="test"/)
    const prodBinding = JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8'))
    const testBinding = JSON.parse(await readFile(join(testRoot, 'state/client-management.json'), 'utf8'))
    checkpoint.notEqual(prodBinding.commandPath, testBinding.commandPath)
    checkpoint.equal(prodBinding.serviceManager, undefined)
    checkpoint.equal(testBinding.serviceManager, 'node')
    const node = join(testRoot, 'runtime/bin/node')
    checkpoint.equal((await exec(node, ['-p', 'process.arch'])).stdout.trim(), process.arch)
    const program = JSON.parse(await readFile(join(testRoot, 'installation/supervisor/current.json'), 'utf8'))
    const deploy = join(testRoot, 'installation/executors', `${program.sha256}-${program.nodeSha256}`, 'deploy')
    checkpoint.deepEqual((await readdir(deploy)).filter(name => name.startsWith('darwin-')), [`darwin-${process.arch}`])
    checkpoint.equal((await lstat((await supervisorSocket(testBinding))!)).isSocket(), true)

    return { prodBinding, testBinding }
    })
    const cli = async (path: string, action: string, check?: (assert: Assertions) => void | Promise<void>, healthyResult = true) => {
      const selectedRoot = path === testBinding.commandPath ? testRoot : root
      const profile = selectedRoot === testRoot ? 'test' : 'prod'
      const result = await capture(selectedRoot, () => exec(path, [action, '--json'], { timeout: 90_000 }), !healthyResult)
      const startup = action === 'start' || action === 'restart'
      const observed = startup
        ? operation(result.records, 'client.startup', profile, 'ok', { result: { event: 'client.startup.phase', attributes: { phase: 'ready' } } })
        : operation(result.records, `client.management.${action}`, profile, 'ok', {
          result: { event: 'client.management.result', attributes: { action, ...(action === 'stop' ? { stopped: true } : { healthy: healthyResult }) } },
        })
      await observed.checkpoint('result', async (checkpoint: Assertions) => {
        if (!healthyResult) await checkpoint.rejects(async () => { if (result.error) throw result.error }, error => (error as { code: number }).code === 1)
        else checkpoint.equal(result.error, undefined)
        const value = JSON.parse(result.stdout)
        checkpoint.equal(action === 'stop' ? value.stopped : value.healthy, healthyResult)
        if (startup) {
          const start = result.records.find(record => record.kind === 'span' && record.name === 'client.startup')
          checkpoint.equal(start?.attributes?.profile, profile)
          checkpoint.equal(start?.attributes?.restart, action === 'restart')
        }
        if (check) await check(checkpoint)
      })
    }
    await cli(prodBinding.commandPath, 'status')
    await cli(testBinding.commandPath, 'status')
    await cli(testBinding.commandPath, 'start', async (checkpoint: Assertions) => {
      const pendingEnvironment = await readFile(join(testRoot, 'state/client.env'), 'utf8')
      checkpoint.match(pendingEnvironment, /^ICODE_PENDING_NODE_ID=.+$/m)
      checkpoint.doesNotMatch(pendingEnvironment, /^ICODE_NODE_ID=/m)
    })
    await cli(testBinding.commandPath, 'stop')
    await cli(testBinding.commandPath, 'stop', async (checkpoint: Assertions) => {
      const probe = new LocalProbe()
      for (const port of [ports.test.core, ports.test.daemon, ports.test.ui]) checkpoint.equal(await probe.listening(port), false)
    })
    await cli(testBinding.commandPath, 'status', undefined, false)
    await cli(prodBinding.commandPath, 'status')
    await cli(testBinding.commandPath, 'start')
    await cli(testBinding.commandPath, 'restart')
    await cli(prodBinding.commandPath, 'status')
    const savedCommand = await readFile(prodBinding.commandPath, 'utf8')
    const legacyDefinitions = await Promise.all(['daemon', 'gateway'].map(async name => {
      const path = join(prodBinding.serviceDirectory, `ai.icode-teams${instanceSuffix}.${name}.plist`)
      return { path, contents: await readFile(path, 'utf8'), mode: (await stat(path)).mode & 0o777 }
    }))
    await prodInstall.checkpoint('installed', async (checkpoint: Assertions) => {
    checkpoint.equal((await stat(join(root, 'state', 'client.env'))).mode & 0o777, 0o600)
    const environment = Object.fromEntries((await readFile(join(root, 'state', 'client.env'), 'utf8')).trim().split(/\r?\n/).map(line => {
      const separator = line.indexOf('=')
      return [line.slice(0, separator), line.slice(separator + 1)]
    }))
    const testEnvironment = Object.fromEntries((await readFile(join(testRoot, 'state', 'client.env'), 'utf8')).trim().split(/\r?\n/).map(line => {
      const separator = line.indexOf('=')
      return [line.slice(0, separator), line.slice(separator + 1)]
    }))
    checkpoint.equal(environment.ICODE_PROFILE, 'prod')
    checkpoint.equal(testEnvironment.ICODE_PROFILE, 'test')
    checkpoint.equal(testEnvironment.ICODE_CORE_PORT, String(ports.test.core))
    checkpoint.equal(testEnvironment.ICODE_UI_PORT, String(ports.test.ui))
    checkpoint.equal(testEnvironment.ICODE_CHRYS_BINARY, undefined)
    checkpoint.equal((await readFile(join(process.env.HOME!, 'Applications', appName('test'), 'Contents', 'Resources', 'install-root'), 'utf8')).trim(), await realpath(testRoot))
    checkpoint.equal(environment.ICODE_NODE_ID, undefined)
    checkpoint.ok(environment.ICODE_PENDING_NODE_ID)
    const installedPlan = JSON.parse(await readFile(join(root, 'state', 'install-plan.json'), 'utf8'))
    const readiness = await fetch(`http://127.0.0.1:${ports.prod.core}/api/install/readiness`, {
      headers: { authorization: `Bearer ${environment.ICODE_LOCAL_CREDENTIAL}` },
    })
    checkpoint.equal(readiness.status, 200)
    const observed = (await readiness.json()) as { components: Array<{ id: string; version: string; health: string }> }
    for (const artifact of installedPlan.artifacts.filter((item: { type: string }) => item.type === 'feature')) {
      checkpoint.ok(observed.components.some(item => item.id === artifact.componentId && item.version === artifact.version && item.health === 'healthy'))
    }
    const providerResponse = await fetch(`http://127.0.0.1:${ports.prod.core}/api/bundles/test-platform-startup/call`, {
      method: 'POST', headers: { authorization: `Bearer ${environment.ICODE_LOCAL_CREDENTIAL}`, 'content-type': 'application/json' }, body: '{"action":"fixture-status"}',
    })
    checkpoint.equal(providerResponse.status, 200)
    checkpoint.deepEqual(((await providerResponse.json()) as { result?: { fixture?: string; version?: string } }).result, { fixture: 'test-platform-startup', version: '1.0.0' })

    const jobs = (await exec('launchctl', ['list'])).stdout
    for (const name of ['daemon', 'gateway']) {
      checkpoint.ok(jobs.includes(`ai.icode-teams${instanceSuffix}.${name}`))
      checkpoint.ok(!jobs.includes(`ai.icode-teams-test${instanceSuffix}.${name}`))
    }
    checkpoint.ok(!jobs.includes(`ai.icode-teams${instanceSuffix}.core`))
    const identity = await readCoreInstance(join(root, 'state'))
    checkpoint.ok(identity, 'installed Core must publish a supervision identity')
    await verifyCoreInstance(identity, environment.ICODE_LOCAL_CREDENTIAL, traceHeaders)
    const inventory = await readPlatformInventory(join(root, 'state'))
    checkpoint.deepEqual(inventory.components.map(item => item.componentId).sort(), [...clientPlatformIds].sort())
    for (const reference of inventory.components) {
      const artifact = installedPlan.artifacts.find((item: { componentId: string }) => item.componentId === reference.componentId)
      checkpoint.equal(reference.version, artifact.version)
      checkpoint.equal(reference.sha256, artifact.sha256)
      await activePlatformComponent(join(root, 'state'), reference.componentId)
    }
    const selectedCore = await activePlatformComponent(join(root, 'state'), 'client-core')
    checkpoint.equal(identity.version, selectedCore.version)
    const command = (await exec('ps', ['-o', 'command=', '-p', String(identity.pid)])).stdout
    checkpoint.ok(command.includes(join(selectedCore.directory, 'core/index.js')))
    const parentPid = Number((await exec('ps', ['-o', 'ppid=', '-p', String(identity.pid)])).stdout.trim())
    checkpoint.match((await exec('ps', ['-o', 'command=', '-p', String(parentPid)])).stdout, /daemon\/index\.js/)

    })
    planEnvironment = 'prod'
    version = failingVersion
    const replacement = await capture(root, () => invoke(installer, ['--server', serverUrl, '--migrate-service-manager']), true)
    const failedInstall = operation(replacement.records, 'client.install', 'prod', 'error', { restored: { event: 'operation.failed' } })
    await failedInstall.checkpoint('restored', async (checkpoint: Assertions) => {
      await checkpoint.rejects(async () => { if (replacement.error) throw replacement.error }, /macOS fixture rejected the running Node candidate/)
    await Promise.all([healthy(ports.prod.core), healthy(ports.prod.ui)])
    checkpoint.ok((await readFile(join(root, 'state', 'client.env'), 'utf8')).split(/\r?\n/).includes(`ICODE_COMPONENT_VERSION=${stableVersion}`))
    checkpoint.equal(await readFile(prodBinding.commandPath, 'utf8'), savedCommand)
    const transaction = (await Promise.all((await readdir(join(root, 'installation/transactions')))
      .map(id => readInstallationTransaction(root, id)))).find(item => item?.bootstrap?.plan.version === failingVersion)
    checkpoint.equal(transaction?.phase, 'rolled-back')
    checkpoint.equal(transaction?.recoveryError, undefined)
    checkpoint.equal(JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8')).serviceManager, undefined)
    const jobs = (await exec('launchctl', ['list'])).stdout
    for (const name of ['daemon', 'gateway']) checkpoint.ok(jobs.includes(`ai.icode-teams${instanceSuffix}.${name}`))
    for (const saved of legacyDefinitions) {
      checkpoint.equal(await readFile(saved.path, 'utf8'), saved.contents)
      checkpoint.equal((await stat(saved.path)).mode & 0o777, saved.mode)
    }
    const candidateSocket = await supervisorSocket({ ...prodBinding, serviceManager: 'node' })
    if (candidateSocket) await checkpoint.rejects(lstat(candidateSocket), { code: 'ENOENT' })
    })
    await cli(prodBinding.commandPath, 'status')
    version = interruptedVersion
    const interruptedInstall = capture(root, () => invoke(installer, ['--server', serverUrl, '--migrate-service-manager']), true)
    const marker = join(root, 'logs/fixture-migration-interrupted')
    const deadline = Date.now() + 70_000
    let interruptedId: string
    for (;;) {
      try { interruptedId = await readFile(marker, 'utf8'); break }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || Date.now() >= deadline) throw error
        await delay(100)
      }
    }
    const retired = await Promise.allSettled(legacyDefinitions.map(saved => lstat(saved.path)))
    const legacyJobsAtCutover = (await exec('launchctl', ['list'])).stdout
    const cutoverPorts = await Promise.all(Object.values(ports.prod).map(port => new LocalProbe().listening(port)))
    await cli(prodBinding.commandPath, 'start', async (checkpoint: Assertions) => {
      checkpoint.ok(retired.every(result => result.status === 'rejected' && result.reason.code === 'ENOENT'))
      checkpoint.ok(labels.every(label => !legacyJobsAtCutover.includes(label)))
      checkpoint.deepEqual(cutoverPorts, [false, false, false])
      const resumed = await readInstallationTransaction(root, interruptedId)
      checkpoint.equal(resumed?.bootstrap?.plan.version, interruptedVersion)
      checkpoint.equal(resumed?.phase, 'rolled-back')
      checkpoint.equal(resumed?.recoveryError, undefined)
      checkpoint.equal(JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8')).serviceManager, undefined)
      for (const saved of legacyDefinitions) checkpoint.equal(await readFile(saved.path, 'utf8'), saved.contents)
      await Promise.all([healthy(ports.prod.core), healthy(ports.prod.ui)])
    })
    const interruptedResult = await interruptedInstall
    const interruptedOperation = operation(interruptedResult.records, 'client.install', 'prod', 'error', { recovered: { event: 'operation.failed' } })
    await interruptedOperation.checkpoint('recovered', (checkpoint: Assertions) => {
      checkpoint.ok(interruptedResult.error)
    })
    const identityBefore = await readFile(join(root, 'state/client.env'), 'utf8')
    version = stableVersion
    const migration = await capture(root, () => invoke(installer, ['--server', serverUrl, '--migrate-service-manager']))
    const migrationOperation = operation(migration.records, 'client.install', 'prod', 'ok', { migrated: { event: 'operation.completed' } })
    await migrationOperation.checkpoint('migrated', async (checkpoint: Assertions) => {
      const migrated = JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8'))
      checkpoint.equal(migrated.serviceManager, 'node')
      checkpoint.equal((await lstat((await supervisorSocket(migrated))!)).isSocket(), true)
      checkpoint.notEqual(await supervisorSocket(migrated), await supervisorSocket(testBinding))
      const runner = async (installRoot: string) => JSON.parse(await readFile(join(installRoot, 'installation/supervisor/daemon.json'), 'utf8')).runner.coalition
      checkpoint.notEqual(await runner(root), await runner(testRoot))
      const selected = (await Promise.all((await readdir(join(root, 'installation/transactions')))
        .map(id => readInstallationTransaction(root, id)))).find(item => item?.phase === 'applied' && item.bootstrap?.migrateServiceManager)
      checkpoint.ok(selected)
      checkpoint.deepEqual(JSON.parse(await readFile(join(root, 'installation/supervisor/current.json'), 'utf8')), selected.executor)
      checkpoint.equal(await readFile(join(root, 'state/client.env'), 'utf8'), identityBefore)
      const jobs = (await exec('launchctl', ['list'])).stdout
      checkpoint.ok(labels.every(label => !jobs.includes(label)))
      for (const label of labels) await checkpoint.rejects(lstat(join(migrated.serviceDirectory, label + '.plist')), { code: 'ENOENT' })
      await Promise.all([healthy(ports.prod.core), healthy(ports.prod.ui)])
    })
    await cli(prodBinding.commandPath, 'status')
    await mkdir(join(root, 'plugins', 'example', 'data'), { recursive: true })
    await mkdir(join(root, 'logs', 'example'), { recursive: true })
    await writeFile(join(root, 'plugins', 'example', 'data', 'facts.json'), 'preserved')
    await writeFile(join(root, 'logs', 'example', 'current.jsonl'), 'preserved')
    const retainedEnvironment = await readFile(join(root, 'state', 'client.env'), 'utf8')
    const removedProd = await capture(root, () => invoke(uninstaller))
    const prodUninstall = operation(removedProd.records, 'client.uninstall', 'prod', 'ok', { removed: { event: 'client.uninstall.files.removed' } })
    await prodUninstall.checkpoint('removed', async (checkpoint: Assertions) => {
      await checkpoint.rejects(stat(prodBinding.commandPath), { code: 'ENOENT' })
    for (const directory of ['app', 'runtime', 'desktop', 'base-previous']) await checkpoint.rejects(stat(join(root, directory)), { code: 'ENOENT' })
    checkpoint.equal(await readFile(join(root, 'plugins', 'example', 'data', 'facts.json'), 'utf8'), 'preserved')
    checkpoint.equal(await readFile(join(root, 'logs', 'example', 'current.jsonl'), 'utf8'), 'preserved')
    })
    version = stableVersion
    const reinstalled = await capture(root, () => invoke(installer, ['--server', serverUrl]))
    const reinstallOperation = operation(reinstalled.records, 'client.install', 'prod', 'ok', { restored: { event: 'operation.completed' } })
    await reinstallOperation.checkpoint('restored', async (checkpoint: Assertions) => {
      checkpoint.equal(await readFile(join(root, 'state', 'client.env'), 'utf8'), retainedEnvironment)
      checkpoint.equal(await readFile(join(root, 'plugins', 'example', 'data', 'facts.json'), 'utf8'), 'preserved')
      await healthy(ports.prod.ui)
    })
    await cli(prodBinding.commandPath, 'status')
    await invoke(uninstaller)
    await cli(testBinding.commandPath, 'status')
    const removedTest = await capture(testRoot, () => invoke(uninstaller, [], testRoot))
    const testUninstall = operation(removedTest.records, 'client.uninstall', 'test', 'ok', { removed: { event: 'client.uninstall.files.removed' } })
    await testUninstall.checkpoint('removed', async (checkpoint: Assertions) => {
    const jobsAfter = (await exec('launchctl', ['list'])).stdout
    checkpoint.ok(labels.every(label => !jobsAfter.includes(label)))
    for (const original of before.trim().split('\n').map(line => line.split(/\s+/).at(-1)!).filter(label => label.startsWith('ai.icode-teams'))) checkpoint.ok(jobsAfter.includes(original), `existing service disappeared: ${original}`)
    })
    const evidencePath = process.env.ICODE_MAC_TRACE_RECORDS
    if (evidencePath) await writeFile(evidencePath, JSON.stringify(collected, null, 2))
    passed = true
  } finally {
    if (!passed) {
      for (const selectedRoot of [root, testRoot]) {
        try {
          await stat(join(selectedRoot, 'state/client-management.json'))
          await invoke(uninstaller, [], selectedRoot)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('macOS installation fixture cleanup failed', error)
        }
      }
    }
    for (const label of labels) await exec('launchctl', ['bootout', `${launchDomain}/${label}`]).catch(() => undefined)
    await exec('pkill', ['-f', root]).catch(() => undefined)
    await exec('pkill', ['-f', testRoot]).catch(() => undefined)
    for (const suffix of ['', '-test']) for (const name of ['daemon', 'gateway']) await rm(join(process.env.HOME!, 'Library', 'LaunchAgents', `ai.icode-teams${suffix}${instanceSuffix}.${name}.plist`), { force: true })
    for (const name of [appName('prod'), appName('test')]) await rm(join(process.env.HOME!, 'Applications', name), { recursive: true, force: true })
    await new Promise<void>(resolve => server.close(() => resolve()))
    for (const name of [`icode-teams${instanceSuffix}`, `icode-teams-test${instanceSuffix}`]) await rm(join(process.env.HOME!, '.local/bin', name), { force: true })
    if (passed) await rm(workspace, { recursive: true, force: true })
    else console.error(`macOS installation evidence retained at ${workspace}`)
  }
})

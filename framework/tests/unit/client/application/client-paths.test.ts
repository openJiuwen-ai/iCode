// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { businessTest, caseTest, flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { reserveLoopbackPorts } from '../../../../../engineering/testing/http-server.js'
import { processTrace } from '../../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'

import { clientPaths } from '../../../../client/application/src/paths.js'
import { clientPlatformFiles, clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { stagePlatformComponent, writePlatformInventory } from '../../../../client/installation/src/platform-component-store.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { collectHandoverEvidence } from '../../../support/client/handover-evidence.js'

async function installRunnerProbe(root: string, entry: string) {
  const references = []
  for (const componentId of clientPlatformIds) {
    const files: Record<string, string> = {}
    for (const name of clientPlatformFiles[componentId]) files[name] = (name === 'daemon/index.js' ? await readFile(entry) : Buffer.from('export {};')).toString('base64')
    const bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files }))
    const reference = { componentId, version: '1.0.0', sha256: sha256(bytes) }
    await stagePlatformComponent(join(root, 'state'), reference, bytes)
    references.push(reference)
  }
  await writePlatformInventory(join(root, 'state'), references)
  await writeFile(join(root, 'state', 'client.env'), `ICODE_INSTALL_ROOT=${root}\n`)
}

flowTest('real Runner uses the installation root when launched from another directory', { category: 'business',  timeout: 10_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode 安装 '))
  const traced = processTrace(flow, root, { name: 'client.runner.start', terminal: 'ok', checkpoints: {
    selected: { event: 'client.runner.selected', attributes: { component: 'client-daemon', version: '1.0.0' } },
  } })
  await traced.operation.checkpoint('selected', async (assert: Assertions) => {
  const entry = join(root, 'probe.mjs')
  await writeFile(entry, "console.log('ready'); setInterval(() => {}, 1000)")
  await installRunnerProbe(root, entry)
  const env: NodeJS.ProcessEnv = { ...traced.env, ICODE_INSTALL_ROOT: root }
  delete env.ICODE_DATA_DIR
  const runner = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('framework/client/installation/src/component-runner.ts'), 'client-daemon', entry], {
    cwd: tmpdir(), env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exited = once(runner, 'exit')
  let errors = ''
  runner.stderr.on('data', chunk => { errors += chunk })
  try {
    const logFile = join(root, 'logs', 'runner-client-daemon', 'current.jsonl')
    let output = ''
    for (let attempt = 0; attempt < 100 && !output.includes('ready'); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25))
      output = await readFile(logFile, 'utf8').catch(() => '')
      if (runner.exitCode !== null) throw new Error(`Runner exited before ready: ${errors}`)
    }
    assert.match(output, /child\.stdout.*ready/)
    assert.equal(Number(await readFile(join(root, 'state', 'runners', 'client-daemon.pid'), 'utf8')), runner.pid)
  } finally {
    runner.kill('SIGTERM')
    await exited
    await traced.collect()
    await rm(root, { recursive: true, force: true })
  }
  })
})

caseTest('installed client paths stay under the custom root independently of working directory', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  const root = resolve('测试安装 root')
  const otherCwd = resolve('unrelated-directory')
  checkpoint.deepEqual(clientPaths({ ICODE_INSTALL_ROOT: root }, otherCwd), { installRoot: root, dataDir: join(root, 'state'), logDir: join(root, 'logs') })
  checkpoint.equal(clientPaths({ ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: join(root, 'custom-state') }).dataDir, join(root, 'custom-state'))
  checkpoint.throws(() => clientPaths({ ICODE_INSTALL_ROOT: 'relative-root' }), /must be absolute/)
  checkpoint.throws(() => clientPaths({ ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: otherCwd }), /must be inside/)
  checkpoint.throws(() => clientPaths({ ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: `${root}-sibling` }), /must be inside/)
  checkpoint.equal(clientPaths({ ICODE_DATA_DIR: 'test-state' }, otherCwd).dataDir, join(otherCwd, 'test-state'))
  checkpoint.equal(clientPaths({ ICODE_DATA_DIR: 'test-state' }, otherCwd).logDir, join(otherCwd, 'test-state', 'logs'))
})

caseTest('handover diagnostics retain bounded runner failures and redact credentials in both CI outputs', {
  category: 'harness', reason: 'Exercises failure evidence with separate installation and state directories and no running client.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'handover-evidence-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const state = join(root, 'state')
  const directory = join(root, 'evidence')
  await mkdir(join(state, 'runner-events'), { recursive: true })
  await mkdir(join(state, 'logs/daemon-startup'), { recursive: true })
  await writeFile(join(state, 'client.env'), 'unrelated-private-value')
  await writeFile(join(state, 'runner-events/client-daemon.ndjson'), 'old'.repeat(6000) + '\nEADDRINUSE local-credential\n')
  await writeFile(join(state, 'process-history.ndjson'), 'exited (1)')
  await writeFile(join(state, 'logs/daemon-startup/management-test.ndjson'), 'daemon.start')
  await writeFile(join(root, 'service.log'), '\ufeffstartup failed: Bearer private-value', 'utf16le')
  const output: string[] = []
  t.mock.method(console, 'error', (...args: unknown[]) => output.push(args.join(' ')))
  await collectHandoverEvidence({ root, state, directory, credential: 'local-credential', scenario: 'handover', daemonPort: 3210, corePort: 3211 })
  const files = await readdir(directory)
  checkpoint.equal(files.length, 1)
  const archived = await readFile(join(directory, files[0]), 'utf8')
  for (const text of [archived, output.join('\n')]) {
    checkpoint.match(text, /EADDRINUSE/)
    checkpoint.match(text, /startup failed/)
    checkpoint.doesNotMatch(text, /local-credential|private-value|oldold/)
  }
  const evidence = JSON.parse(archived)
  checkpoint.deepEqual(evidence.errors, {})
  checkpoint.equal(evidence.logs['process-history.ndjson'], 'exited (1)')
  checkpoint.equal(evidence.logs['logs/daemon-startup/management-test.ndjson'], 'daemon.start')
  checkpoint.equal(evidence.corePort, 3211)
})

caseTest('Windows launch scripts derive the root from their installed location', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const start = await readFile('framework/client/installation/src/windows-start.ps1', 'utf8')
  const desktop = await readFile('framework/client/installation/src/windows-desktop.ps1', 'utf8')
  checkpoint.doesNotMatch(start + desktop, /C:\\ProgramData/)
  checkpoint.ok(start.includes('$PSScriptRoot\\..\\..\\..'))
  checkpoint.ok(start.includes('$Root\\runtime\\node.exe'))
  checkpoint.ok(start.includes('client-installer deploy/component-runner.js'))
  checkpoint.ok(start.includes('client-installer --path deploy/windows-start.ps1'))
  checkpoint.match(start, /Get-Content[^\n]+client\.env[^\n]+-Encoding UTF8/)
  checkpoint.ok(desktop.includes('$Root\\runtime\\node.exe'))
  checkpoint.ok(desktop.includes('client-installer deploy/client-desktop.js $Root'))
  const entry = await readFile('framework/client/installation/src/desktop.ts', 'utf8')
  const installation = await readFile('framework/client/installation/src/management/installation.ts', 'utf8')
  checkpoint.match(entry, /runInstalledManagementCommand\(root, binding\.profile, \['open'\], \{ progress, open:/)
  checkpoint.match(installation, /readBoundInstallation\(root, profile\)/)
  const binding = await readFile('framework/client/application/src/bound-installation.ts', 'utf8')
  checkpoint.match(binding, /boundedText\(join\(root, 'state', 'client\.env'\)\)/)
  checkpoint.match(binding, /buffer\.subarray\(0, offset\)\.toString\('utf8'\)/)
  checkpoint.match(start, /catch \{[\s\S]+Add-Content \$LogFile/)
  checkpoint.ok(desktop.includes('$PSScriptRoot\\..'))
})

caseTest('development entry delegates Core startup to Daemon', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const [dev, daemon] = await Promise.all(['engineering/development/dev.ts', 'framework/client/daemon/src/entry/client-daemon.ts'].map(path => readFile(path, 'utf8')))
  checkpoint.match(dev, /run\('daemon'/)
  checkpoint.match(dev, /run\('ui'/)
  checkpoint.doesNotMatch(dev, /run\('core'/)
  checkpoint.doesNotMatch(dev + daemon, /ICODE_SUPERVISE_(?:CORE|GATEWAY)/)
  checkpoint.doesNotMatch(daemon, /startGateway|client-web-gateway/)
})

caseTest('new installers register base runners and delegate Core supervision to Daemon', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const posix = await readFile('framework/client/installation/src/install.sh', 'utf8')
  const windows = await readFile('framework/client/installation/src/install.ps1', 'utf8')
  const desktops = await Promise.all(['framework/client/installation/src/posix-desktop.sh', 'framework/client/installation/src/windows-desktop.ps1'].map(path => readFile(path, 'utf8')))
  const launchers = await Promise.all(['framework/client/installation/src/posix-start.sh', 'framework/client/installation/src/windows-start.ps1'].map(path => readFile(path, 'utf8')))
  const unit = await readFile('framework/client/installation/src/icode-teams-client.service', 'utf8')
  checkpoint.doesNotMatch(posix + windows, /ICODE_SUPERVISE_CORE/)
  checkpoint.doesNotMatch(posix + windows, /ICODE_SUPERVISE_GATEWAY/)
  checkpoint.doesNotMatch(posix, /'core:client-core'/)
  const resources = await readFile('framework/client/installation/src/full-installation-assets.ts', 'utf8')
  checkpoint.match(resources, /\['daemon', 'gateway'\]/)
  checkpoint.match(resources, /Register-ScheduledTask/)
  checkpoint.match(posix, /client-install\.js[^\n]+ full /)
  checkpoint.match(windows, /client-install\.js[^\n]+ full /)
  checkpoint.doesNotMatch(windows, /@\('iCode Teams Core','client-core'\)/)
  for (const desktop of desktops) checkpoint.doesNotMatch(desktop, /client-core/, 'desktop entry must leave Core startup to Daemon')
  for (const launcher of launchers) checkpoint.doesNotMatch(launcher, /client-core/, 'base launcher must leave Core startup to Daemon')
  checkpoint.doesNotMatch(unit, /(?:After|Wants)=.*icode-teams-core/)
  checkpoint.doesNotMatch(unit, /ICODE_SUPERVISE_CORE/)
})

flowTest('installed POSIX Runner starts one Daemon-owned Core under a literal custom root', { category: 'business',  timeout: 15_000, skip: process.platform === 'win32' && 'POSIX launcher requires a POSIX host' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode 安装 root '))
  const traced = processTrace(flow, root, { name: 'client.runner.start', terminal: 'ok', parentOperations: [
    { name: 'client.platform.invoke', componentId: 'cli' },
  ], checkpoints: {
    selected: { event: 'client.runner.selected', attributes: { component: 'client-daemon', version: '1.0.0' } },
  } })
  await traced.operation.checkpoint('selected', async (assert: Assertions) => {
  const portReservation = await reserveLoopbackPorts(2)
  const [corePort, daemonPort] = portReservation.ports
  assert.notEqual(corePort, daemonPort, 'Core and Daemon require distinct ports')
  const app = join(root, 'app', 'dist')
  try {
    await Promise.all(['deploy', 'daemon', 'core'].map(name => mkdir(join(app, name), { recursive: true })))
    await mkdir(join(root, 'runtime', 'bin'), { recursive: true })
    await mkdir(join(root, 'state'), { recursive: true })
    await symlink(process.execPath, join(root, 'runtime', 'bin', 'node'))
    await writeFile(join(root, 'app', 'package.json'), '{"type":"module"}')
    await build({ entryPoints: { 'daemon/index': 'framework/client/daemon/src/entry/client-daemon.ts', 'deploy/component-runner': 'framework/client/installation/src/component-runner.ts', 'deploy/platform-command': 'framework/client/installation/src/platform-command.ts' }, outdir: app,
      bundle: true, platform: 'node', format: 'esm', target: 'node22', banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } })
    await copyFile('framework/client/installation/src/posix-start.sh', join(app, 'deploy', 'posix-start.sh'))
    await writeFile(join(app, 'core', 'index.js'), "import { createServer } from 'node:http'; createServer((req,res) => res.end(JSON.stringify({pid:process.pid,parentPid:process.ppid}))).listen(Number(process.env.ICODE_CORE_PORT),'127.0.0.1')")
    const references = []
    for (const componentId of clientPlatformIds) {
      const files: Record<string, string> = {}
      for (const name of clientPlatformFiles[componentId]) {
        const content = ['daemon/index.js', 'core/index.js', 'deploy/component-runner.js', 'deploy/platform-command.js', 'deploy/posix-start.sh'].includes(name)
          ? await readFile(join(app, name)) : Buffer.from('export {};')
        files[name] = content.toString('base64')
      }
      const bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files }))
      const reference = { componentId, version: '1.0.0', sha256: sha256(bytes) }
      await stagePlatformComponent(join(root, 'state'), reference, bytes)
      references.push(reference)
    }
    await writePlatformInventory(join(root, 'state'), references)
    await writeFile(join(root, 'state', 'preserved-data'), 'business data')
    await writeFile(join(root, 'state', 'client.env'), Object.entries({ ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: join(root, 'state'),
      ICODE_DAEMON_PORT: daemonPort, ICODE_CORE_PORT: corePort, ICODE_LOCAL_CREDENTIAL: 'isolated-start-secret',
      ICODE_SERVER_URL: '', ICODE_NODE_ID: '', ICODE_NODE_CREDENTIAL: '', ICODE_RELEASE_PUBLIC_KEY: '',
    }).map(([key, value]) => `${key}=${value}`).join('\n') + '\n')
  } finally {
    await portReservation.release()
  }
  const runner = spawn('sh', [join(app, 'deploy', 'posix-start.sh'), 'client-daemon'], { cwd: tmpdir(), env: { ...traced.env, ICODE_INSTALL_ROOT: root }, stdio: ['ignore', 'pipe', 'pipe'] })
  const exited = once(runner, 'exit')
  let errors = ''
  runner.stderr.on('data', chunk => { errors += chunk })
  runner.stdout.resume()
  const health = async (port: number, previous?: number) => {
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      try {
        const result = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(200) }).then(response => response.json()) as { pid: number; parentPid?: number }
        if (result.pid && result.pid !== previous) return result
      } catch (error) { if (runner.exitCode !== null) throw new Error(`Runner exited: ${errors}`, { cause: error }) }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new Error(`health did not become ready: ${errors}`)
  }
  try {
    const daemon = await health(daemonPort)
    const core = await health(corePort)
    assert.equal(core.parentPid, daemon.pid, JSON.stringify({ corePort, daemonPort, daemon, core }))
    assert.notEqual(core.parentPid, runner.pid)
    let daemonLog = ''
    for (let attempt = 0; attempt < 100 && !daemonLog.includes('client-daemon.listening'); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25))
      daemonLog = await readFile(join(root, 'logs/client-daemon/current.jsonl'), 'utf8').catch(() => '')
    }
    assert.match(daemonLog, /client-daemon\.listening/)
    assert.doesNotMatch(daemonLog, /isolated-start-secret/)
    let startupRecords = ''
    for (let attempt = 0; attempt < 100 && !startupRecords.includes('daemon.started'); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25))
      const directory = join(root, 'state/logs/daemon-startup')
      const files = await readdir(directory).catch(() => [])
      startupRecords = (await Promise.all(files.map(file => readFile(join(directory, file), 'utf8')))).join('')
    }
    const startupTrace = startupRecords.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    const started = startupTrace.find(record => record.name === 'daemon.started')
    const operation = startupTrace.find(record => record.kind === 'span' && record.name === 'daemon.start')
    assert.ok(operation)
    assert.ok(started)
    assert.equal(started.traceId, operation.traceId)
    assert.equal(started.operationId, operation.operationId)
    await assert.rejects(readFile(join(root, 'state', 'runners', 'client-core.pid')), { code: 'ENOENT' })
    process.kill(core.pid, 'SIGKILL')
    const restarted = await health(corePort, core.pid)
    assert.equal(restarted.parentPid, daemon.pid)
    assert.equal(await readFile(join(root, 'state', 'preserved-data'), 'utf8'), 'business data')
  } finally {
    runner.kill('SIGTERM')
    await exited
    await traced.collect()
    await rm(root, { recursive: true, force: true })
  }
  })
})

for (const rejectSignal of [false, true]) flowTest(`Runner ${rejectSignal ? 'retains supervision evidence when termination fails' : 'confirms its owned child has exited before removing supervision state'}`, { category: 'business',  timeout: 15_000, skip: process.platform === 'win32' && 'POSIX signal escalation requires a POSIX host' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-runner-stop-'))
  const traced = processTrace(flow, root, { name: 'client.runner.start', terminal: 'ok', checkpoints: {
    selected: { event: 'client.runner.selected', attributes: { component: 'client-daemon', version: '1.0.0' } },
  } })
  await traced.operation.checkpoint('selected', async (assert: Assertions) => {
  const entry = join(root, 'stubborn.mjs')
  const childPidFile = join(root, 'child.pid')
  await writeFile(entry, "import{writeFileSync}from'node:fs';process.on('SIGTERM',()=>{});if(process.env.TEST_CHILD_PID)writeFileSync(process.env.TEST_CHILD_PID,String(process.pid));console.log(JSON.stringify({pid:process.pid}));setInterval(()=>{},1000)")
  await installRunnerProbe(root, entry)
  const unrelated = spawn(process.execPath, [entry], { stdio: ['ignore', 'pipe', 'pipe'] })
  const unrelatedExit = once(unrelated, 'exit')
  await once(unrelated.stdout, 'data')
  const preload = join(root, 'reject-signal.mjs')
  await writeFile(preload, "import { ChildProcess } from 'node:child_process'; const kill = ChildProcess.prototype.kill; ChildProcess.prototype.kill = function(signal) { return signal === 'SIGTERM' ? false : kill.call(this, signal) }")
  const runner = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), ...(rejectSignal ? ['--import', preload] : []), resolve('framework/client/installation/src/component-runner.ts'), 'client-daemon', entry], {
    env: { ...traced.env, ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: join(root, 'state'), TEST_CHILD_PID: childPidFile }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exited = once(runner, 'exit')
  let childPid: number | undefined
  let errors = ''
  runner.stderr.on('data', chunk => { errors += chunk })
  try {
    for (let attempt = 0; attempt < 100 && !childPid; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25))
      childPid = Number(await readFile(childPidFile, 'utf8').catch(() => '')) || undefined
      if (runner.exitCode !== null) throw new Error(errors)
    }
    assert.ok(childPid)
    assert.equal(Number(await readFile(join(root, 'state/runners/client-daemon.pid'), 'utf8')), runner.pid)
    runner.kill('SIGTERM')
    if (!rejectSignal) runner.kill('SIGINT')
    const [code] = await exited
    if (rejectSignal) {
      assert.equal(code, 1)
      assert.match(await readFile(join(root, 'logs/runner-client-daemon/current.jsonl'), 'utf8'), /owned child termination signal failed/)
      assert.equal(Number(await readFile(join(root, 'state/runners/client-daemon.pid'), 'utf8')), runner.pid)
      assert.doesNotThrow(() => process.kill(childPid!, 0))
      return
    }
    assert.equal(code, 0, errors)
    assert.throws(() => process.kill(childPid!, 0), { code: 'ESRCH' }, 'successful Runner exit cannot leave the owned child alive')
    assert.doesNotThrow(() => process.kill(unrelated.pid!, 0), 'same-entry processes outside the Runner remain untouched')
    await assert.rejects(readFile(join(root, 'state/runners/client-daemon.pid')), { code: 'ENOENT' })
    const events = (await readFile(join(root, 'state/runner-events/client-daemon.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.ok(events.some(event => event.phase === 'termination-escalated' && event.childPid === childPid))
    assert.ok(events.some(event => event.phase === 'exited' && event.signal === 'SIGKILL'))
  } finally {
    if (runner.exitCode === null && runner.signalCode === null) { runner.kill('SIGKILL'); await exited }
    if (childPid) {
      try { process.kill(childPid, 'SIGKILL') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
    }
    unrelated.kill('SIGKILL')
    await unrelatedExit
    await traced.collect()
    await rm(root, { recursive: true, force: true })
  }
  })
})

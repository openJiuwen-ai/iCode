// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import type { TestContext } from 'node:test'
import { reserveLoopbackPorts } from '../../../../engineering/testing/http-server.js'
import { collectHandoverEvidence } from '../../support/client/handover-evidence.js'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { readClientPlatformArtifacts } from '../../support/client/platform-artifacts.js'
import { activePlatformComponent, readPlatformInventory, stagePlatformComponent, writePlatformInventory } from '../../../client/installation/src/platform-component-store.js'
import { acquireFileLock } from '../../../shared/file-lock/file-lock.js'
import { linuxProcessTreeDrained } from '../../../client/installation/src/management/linux-processes.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { coreProcessExists, readCoreInstance, verifyCoreInstance } from '../../../client/shared/core-instance/core-instance.js'
import { pinInstaller } from '../../../client/installation/src/installer-executor.js'
import type { InstallationBinding } from '../../../client/installation/src/management/installation.js'
import { NodeSupervisorAdapter, setSupervisorProgram, shutdownNodeSupervisor, startNodeSupervisor } from '../../../client/installation/src/management/node-supervisor.js'
import { LocalProbe } from '../../../client/installation/src/management/probe.js'

const execute = promisify(execFile)
async function prepareHandover(t: Pick<TestContext, 'after'>, root: string, state: string, withUi: boolean) {
  const reservation = await reserveLoopbackPorts(withUi ? 3 : 2)
  const [daemonPort, corePort, uiPort] = reservation.ports
  const credential = randomUUID()
  const fixture = { daemonPort, corePort, uiPort, credential, release: reservation.release, completed: false }
  t.after(async context => {
    await reservation.release()
    if (fixture.completed && !('error' in context && context.error)) await rm(root, { recursive: true, force: true })
    else await collectHandoverEvidence({ root, state, credential, daemonPort, corePort, scenario: context.name,
      directory: process.env.ICODE_TEST_EVIDENCE_DIR })
  })
  return fixture
}

async function eventually(phase: string, check: () => Promise<boolean>) {
  const deadline = Date.now() + 15_000
  let cause: unknown
  while (Date.now() < deadline) {
    try { if (await check()) return } catch (error) { cause = error }
    await new Promise(resolveWait => setTimeout(resolveWait, 100))
  }
  throw new Error(`platform Core handover timed out waiting for ${phase}`, { cause })
}

async function installServiceArtifacts(root: string, cwd: string, state = root) {
  const references = []
  for (const { componentId, bytes } of await readClientPlatformArtifacts(cwd)) {
    const artifact = JSON.parse(bytes.toString())
    const reference = { componentId, version: artifact.version as string, sha256: sha256(bytes) }
    await stagePlatformComponent(state, reference, bytes)
    references.push(reference)
  }
  await writePlatformInventory(state, references)
  const installer = await activePlatformComponent(state, 'client-installer')
  await cp(join(installer.directory, 'deploy'), join(root, 'app/dist/deploy'), { recursive: true })
  const next = JSON.parse(await readFile(join(cwd, 'dist/components/client-daemon/artifact.json'), 'utf8'))
  next.version = '99.0.0'
  const bytes = Buffer.from(JSON.stringify(next))
  const reference = { componentId: 'client-daemon' as const, version: next.version as string, sha256: sha256(bytes) }
  await stagePlatformComponent(state, reference, bytes)
  return async () => {
    const release = await acquireFileLock(join(root, 'client-management.lock'))
    try {
      const inventory = await readPlatformInventory(state)
      await writePlatformInventory(state, inventory.components.map(item => item.componentId === 'client-daemon' ? reference : item))
    } finally { await release() }
    return reference
  }
}

if (['darwin', 'linux'].includes(process.platform)) flowTest('platform service keeps Core alive across Daemon replacement and stops the adopted Core', { category: 'business',
  skip: process.env.ICODE_RUN_CORE_HANDOVER_PLATFORM_TESTS !== '1', timeout: 60_000,
}, async (flow, t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-posix-handover-')))
  const usesDarwinSupervisor = process.platform === 'darwin'
  const state = usesDarwinSupervisor ? join(root, 'state') : root
  const traced = processTrace(flow, root, { name: 'client.runner.stop', terminal: 'ok',
    parentOperations: usesDarwinSupervisor ? [{ name: 'client.platform.invoke', componentId: 'cli' }] : undefined,
    checkpoints: { stopped: { event: 'client.runner.stopped', attributes: { component: 'client-daemon', childExited: true } } },
  })
  const fixture = await prepareHandover(t, root, state, usesDarwinSupervisor)
  const { daemonPort, corePort, uiPort, credential } = fixture
  const cwd = resolve(process.env.ICODE_HANDOVER_WORKSPACE ?? resolve(import.meta.dirname, '../../../..'))
  const selectDaemon = await installServiceArtifacts(root, cwd, state)
  const args = [process.execPath, join(root, 'app/dist/deploy/component-runner.js'), 'client-daemon', 'unused-installed-source-entry']
  const environment = { ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: state, ICODE_LOCAL_CREDENTIAL: credential, ICODE_CORE_PORT: String(corePort), ICODE_DAEMON_PORT: String(daemonPort), ICODE_INSTALL_TRACEPARENT: traced.env.ICODE_INSTALL_TRACEPARENT!,
    ...(usesDarwinSupervisor ? { ICODE_PROFILE: 'test', ICODE_UI_PORT: String(uiPort) } : {}) }
  await writeFile(join(state, 'client.env'), Object.entries(environment).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { mode: 0o600 })
  const receipt = join(root, 'process-runner.json')
  const detachedReceipt = join(root, 'detached-agent.json')
  let runner: ChildProcess | undefined
  let runnerExit: Promise<number | Error | null> | undefined
  let node: NodeSupervisorAdapter | undefined
  const stop = async () => {
    if (node) {
      await node.stop('daemon')
      return
    }
    runner!.kill('SIGTERM')
    const result = await runnerExit
    if (result !== 0 || !await linuxProcessTreeDrained(receipt)) throw new Error('Linux process runner did not drain the handed-off Core', { cause: result })
  }
  let registered = false
  await traced.operation.checkpoint('stopped', async (assert: Assertions) => {
  try {
    if (usesDarwinSupervisor) {
      const binding: InstallationBinding = { schemaVersion: 1, root, profile: 'test', platform: 'darwin', scope: 'user',
        serviceManager: 'node', owner: String(process.getuid!()), serviceDirectory: root, commandPath: join(root, 'icode-teams-test') }
      await writeFile(join(state, 'client-management.json'), JSON.stringify(binding), { mode: 0o600 })
      await mkdir(join(root, 'runtime/bin'), { recursive: true })
      await cp(process.execPath, join(root, 'runtime/bin/node'))
      await writeFile(join(root, 'detached-agent.cjs'), `
const { spawn } = require('node:child_process')
const { createServer } = require('node:net')
const { writeFileSync } = require('node:fs')
if (process.argv[2] !== 'listen') {
  spawn(process.execPath, [__filename, 'listen'], { detached: true, stdio: 'ignore' }).unref()
} else {
  const server = createServer(socket => socket.end())
  server.listen(0, '127.0.0.1', () => {
    writeFileSync(${JSON.stringify(detachedReceipt)}, JSON.stringify({ pid: process.pid, port: server.address().port }))
  })
  setTimeout(() => server.close(), 60_000).unref()
}
`)
      await writeFile(join(root, 'app/dist/deploy/posix-start.sh'), `#!/bin/sh
set -eu
"$ICODE_INSTALL_ROOT/runtime/bin/node" "$ICODE_INSTALL_ROOT/detached-agent.cjs"
${await readFile(join((await activePlatformComponent(state, 'client-installer')).directory, 'deploy/posix-start.sh'), 'utf8')}
`)
      const program = await pinInstaller(root)
      await setSupervisorProgram(binding, program)
      node = new NodeSupervisorAdapter(binding, async current => startNodeSupervisor(current, program))
      registered = true
      await fixture.release()
      await node.start('daemon')
    } else {
      const installer = await activePlatformComponent(root, 'client-installer')
      const log = await open(join(root, 'service.log'), 'a', 0o600)
      try {
        await fixture.release()
        runner = spawn(join(installer.directory, 'deploy/linux-x64/process-runner'), [receipt, ...args], {
          cwd, env: { ...process.env, ...environment }, stdio: ['pipe', log.fd, log.fd, 'pipe'],
        })
        const readiness = runner.stdio[3]
        if (readiness && 'resume' in readiness) readiness.resume()
        runnerExit = new Promise(resolveExit => {
          runner!.once('error', resolveExit)
          runner!.once('exit', resolveExit)
        })
      } finally { await log.close() }
    }
    registered = true
    await eventually('initial Core registration', async () => Boolean(await readCoreInstance(state)))
    const core = (await readCoreInstance(state))!
    const url = `http://127.0.0.1:${daemonPort}`
    const headers = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }
    const before = await fetch(`${url}/health`).then(response => response.json()) as { pid: number; version: string }
    const nextDaemon = await selectDaemon()
    const accepted = await fetch(`${url}/api/supervision/retire`, { method: 'POST', headers, body: JSON.stringify({ instanceId: core.instanceId }) })
    assert.equal(accepted.status, 202, await accepted.text())
    await eventually('replacement Daemon to adopt Core', async () => {
      await verifyCoreInstance(core, credential, traceHeaders)
      const health = await fetch(`${url}/health`).then(response => response.json()) as { pid: number; version: string }
      const state = await fetch(`${url}/api/state`, { headers }).then(response => response.json()) as { corePid: number; status: string }
      return health.pid !== before.pid && health.version === nextDaemon.version && state.corePid === core.pid && state.status === 'running'
    })
    assert.equal((await readCoreInstance(state))!.instanceId, core.instanceId)
    assert.equal((await activePlatformComponent(state, 'client-daemon')).sha256, nextDaemon.sha256)
    const detached = usesDarwinSupervisor ? JSON.parse(await readFile(detachedReceipt, 'utf8')) as { pid: number; port: number } : undefined
    if (detached) {
      assert.equal((await execute('/bin/ps', ['-o', 'ppid=', '-p', String(detached.pid)])).stdout.trim(), '1')
      assert.equal(await node!.owns(detached.pid), true)
      assert.equal(await new LocalProbe().listening(detached.port), true)
    }
    await stop()
    registered = false
    await eventually('owned processes to exit', async () => !coreProcessExists(core.pid) && await readCoreInstance(state) === undefined)
    assert.equal(await readCoreInstance(state), undefined)
    if (detached) {
      assert.equal(coreProcessExists(detached.pid), false)
      assert.equal(await new LocalProbe().listening(detached.port), false)
    }
  } finally {
    if (registered) await stop()
    if (usesDarwinSupervisor && node) {
      const binding = JSON.parse(await readFile(join(state, 'client-management.json'), 'utf8')) as InstallationBinding
      await shutdownNodeSupervisor(binding)
    }
  }
  await traced.collect()
  })
  fixture.completed = true
})

if (process.platform === 'win32') for (const manager of ['Scheduled Task Job', 'Node supervisor']) flowTest(`Windows ${manager} preserves Core during Daemon replacement and stops all owned processes`, { category: 'business',
  skip: process.env.ICODE_RUN_CORE_HANDOVER_PLATFORM_TESTS !== '1', timeout: 90_000,
}, async (flow, t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-task-handover-')))
  const useNode = manager === 'Node supervisor'
  const traced = processTrace(flow, root, { name: 'client.runner.stop', terminal: 'ok', checkpoints: {
    stopped: { event: 'client.runner.stopped', attributes: { component: 'client-daemon', childExited: true } },
  } })
  const cwd = resolve(process.env.ICODE_HANDOVER_WORKSPACE ?? resolve(import.meta.dirname, '../../../..'))
  const name = `iCode Handover ${randomUUID()}`
  const literal = (value: string) => `'${value.replaceAll("'", "''")}'`
  const powershell = join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const ps = (script: string) => execute(powershell, ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; ${script}`], { timeout: 25_000 })
  const data = useNode ? join(root, 'state') : root
  const fixture = await prepareHandover(t, root, data, useNode)
  const { daemonPort, corePort, uiPort, credential } = fixture
  const binding: InstallationBinding = {
    schemaVersion: 1, root, profile: 'test', platform: 'win32', scope: 'user', serviceManager: 'node',
    owner: (await ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value')).stdout.trim(),
    serviceDirectory: root, commandPath: join(root, 'icode-teams-test.cmd'),
  }
  const entry = join(root, 'run.ps1')
  const selectDaemon = await installServiceArtifacts(root, cwd, data)
  const argumentsList = [join(root, 'app/dist/deploy/component-runner.js'), 'client-daemon', 'unused-installed-source-entry']
  const environment = { ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: data, ICODE_LOCAL_CREDENTIAL: credential,
    ICODE_CORE_PORT: String(corePort), ICODE_DAEMON_PORT: String(daemonPort), ICODE_INSTALL_TRACEPARENT: traced.env.ICODE_INSTALL_TRACEPARENT!,
    ...(useNode ? { ICODE_PROFILE: binding.profile, ICODE_UI_PORT: String(uiPort) } : {}) }
  await writeFile(join(data, 'client.env'), Object.entries(environment).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { mode: 0o600 })
  await writeFile(entry, `$ErrorActionPreference='Stop'\n. ${literal(join(root, 'app/dist/deploy/windows-job.ps1'))}\nSet-Location -LiteralPath ${literal(cwd)}\n`
    + Object.entries(environment).map(([key, value]) => `$env:${key}=${literal(value)}`).join('\n')
    + `\n& ${literal(process.execPath)} ${argumentsList.map(literal).join(' ')} *> ${literal(join(root, 'service.log'))}\nexit $LASTEXITCODE\n`)
  let registered = false, passed = false
  let node: NodeSupervisorAdapter | undefined
  await traced.operation.checkpoint('stopped', async (assert: Assertions) => {
  try {
    if (useNode) {
      await writeFile(join(data, 'client-management.json'), JSON.stringify(binding))
      await mkdir(join(root, 'runtime'))
      await cp(process.execPath, join(root, 'runtime/node.exe'))
      const program = await pinInstaller(root)
      await setSupervisorProgram(binding, program)
      node = new NodeSupervisorAdapter(binding, async current => startNodeSupervisor(current, program))
      await fixture.release()
      await node.start('daemon')
    } else {
      await ps(`$action=New-ScheduledTaskAction -Execute ${literal(powershell)} -Argument ${literal(`-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${entry}"`)};
        $principal=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType S4U -RunLevel Highest;
        Register-ScheduledTask -TaskName ${literal(name)} -Action $action -Principal $principal | Out-Null`)
      registered = true
      await fixture.release()
      await ps(`Start-ScheduledTask -TaskName ${literal(name)}`)
    }
    await eventually('initial Core registration', async () => Boolean(await readCoreInstance(data)))
    const core = (await readCoreInstance(data))!
    const url = `http://127.0.0.1:${daemonPort}`
    const headers = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }
    const before = await fetch(`${url}/health`).then(response => response.json()) as { pid: number; version: string }
    const nextDaemon = await selectDaemon()
    const accepted = await fetch(`${url}/api/supervision/retire`, { method: 'POST', headers, body: JSON.stringify({ instanceId: core.instanceId }) })
    assert.equal(accepted.status, 202, await accepted.text())
    let adoptedPid = before.pid
    await eventually('replacement Daemon to adopt Core', async () => {
      await verifyCoreInstance(core, credential, traceHeaders)
      const health = await fetch(`${url}/health`).then(response => response.json()) as { pid: number; version: string }
      const state = await fetch(`${url}/api/state`, { headers }).then(response => response.json()) as { corePid: number; status: string }
      adoptedPid = health.pid
      return health.pid !== before.pid && health.version === nextDaemon.version && state.corePid === core.pid && state.status === 'running'
    })
    assert.equal((await readCoreInstance(data))!.instanceId, core.instanceId)
    assert.equal((await activePlatformComponent(data, 'client-daemon')).sha256, nextDaemon.sha256)
    const runnerPid = Number(await readFile(join(data, 'runners/client-daemon.pid'), 'utf8'))
    assert.ok(Number.isSafeInteger(runnerPid) && runnerPid > 0, 'invalid client-daemon Runner pid')
    if (node) await node.stop('daemon')
    else await writeFile(join(data, 'runners/client-daemon.stop'), '')
    await eventually('owned processes to exit', async () => !coreProcessExists(core.pid) && !coreProcessExists(adoptedPid) && !coreProcessExists(runnerPid))
    await traced.collect()
    if (registered) await ps(`Stop-ScheduledTask -TaskName ${literal(name)}`)
    await eventually('owned processes to exit', async () => !coreProcessExists(core.pid) && !coreProcessExists(adoptedPid))
  } finally {
    if (node) { await node.stop('daemon'); await shutdownNodeSupervisor(binding) }
    if (registered) await ps(`Stop-ScheduledTask -TaskName ${literal(name)}; Unregister-ScheduledTask -TaskName ${literal(name)} -Confirm:$false`)
  }
  })
  fixture.completed = true
})

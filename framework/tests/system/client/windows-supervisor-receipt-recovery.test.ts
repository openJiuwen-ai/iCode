// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { secureInstallerDirectory } from '../../../client/installation/src/installer-executor.js'
import { executorDirectory, installerProgramFiles } from '../../../client/installation/src/installer-material.js'
import type { InstallationBinding } from '../../../client/installation/src/management/installation.js'
import {
  NodeSupervisorAdapter,
  querySupervisor,
  setSupervisorProgram,
  startNodeSupervisor,
  supervisorReceipt,
  supervisorTreeDrained,
} from '../../../client/installation/src/management/node-supervisor.js'
import { windowsControlBinary } from '../../../client/installation/src/management/windows-control.js'
import { windowsBoot, windowsProcessIdentity } from '../../../client/installation/src/management/windows-processes.js'
import { stagePlatformComponent, writePlatformInventory } from '../../../client/installation/src/platform-component-store.js'
import { clientPlatformFiles, clientPlatformIds } from '../../../../engineering/release/contracts/client-platform.js'
import { resolveWindowsTarget } from '../../support/client/run-windows-receipt-temp-env.js'

void resolveWindowsTarget

const execFileAsync = promisify(execFile)

function ps(script: string, timeout = 60_000) {
  return execFileAsync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    timeout,
    env: { ...process.env, PATH: `${join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')};${process.env.PATH ?? ''}` },
  })
}

async function readJsonOrUndefined<T = Record<string, unknown>>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function waitFor<T>(probe: () => Promise<T | undefined>, label: string, limitMs = 30_000): Promise<T> {
  const deadline = Date.now() + limitMs
  while (Date.now() < deadline) {
    const value = await probe()
    if (value !== undefined) return value
    await delay(100)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function flipBootGuid(currentBoot: string): string {
  const first = currentBoot[0] === 'a' ? 'b' : 'a'
  return `${first}${currentBoot.slice(1)}`
}

async function setupIsolatedWindowsSupervisorFixture() {
  assert.equal(process.platform, 'win32', 'windows-supervisor-receipt-recovery.test.ts must run on a real Windows host')
  const artifactPath = process.env.ICODE_WINDOWS_INSTALLER_ARTIFACT ?? 'dist/components/client-installer/artifact.json'
  const artifactBytes = await readFile(artifactPath)
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-win-receipt-guard-')))
  const { stdout: sidStdout } = await ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value')
  const owner = sidStdout.trim()
  assert.ok(owner.startsWith('S-1-'), `unexpected Windows user SID: ${owner}`)

  const binding: InstallationBinding = {
    schemaVersion: 1,
    platform: 'win32',
    scope: 'user',
    profile: 'test',
    instance: `receipt-guard-${randomUUID().slice(0, 8)}`,
    root,
    owner,
    commandPath: join(root, 'bin/icode-teams.cmd'),
    serviceDirectory: root,
    serviceManager: 'node',
  }
  const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  const program = { sha256: sha(artifactBytes), nodeSha256: sha(await readFile(process.execPath)) }
  const pin = executorDirectory(root, program)

  await secureInstallerDirectory(root, owner)
  await mkdir(pin, { recursive: true })
  for (const [name, contents] of installerProgramFiles(artifactBytes)) {
    const file = join(pin, name)
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, contents)
  }
  await writeFile(join(pin, 'artifact.json'), artifactBytes)
  await cp(process.execPath, join(pin, 'node.exe'))
  await setSupervisorProgram(binding, program)

  const stateDir = join(root, 'state')
  const runnerDir = join(stateDir, 'runners')
  await mkdir(join(root, 'runtime'), { recursive: true })
  await cp(process.execPath, join(root, 'runtime/node.exe'))
  await mkdir(runnerDir, { recursive: true })
  const managementBindingFile = join(stateDir, 'client-management.json')
  const originalBindingJson = JSON.stringify(binding)
  await writeFile(managementBindingFile, originalBindingJson)
  await writeFile(join(stateDir, 'client.env'), `ICODE_INSTALL_ROOT=${root}\nICODE_DATA_DIR=${stateDir}\nICODE_PROFILE=test\n`)

  const marker = join(root, 'service-ready.json')
  const daemonCode = Buffer.from(
    `import fs from 'node:fs';\n`
      + `import net from 'node:net';\n`
      + `const server = net.createServer();\n`
      + `server.listen(0, '127.0.0.1', () => {\n`
      + `  fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, port: server.address().port }));\n`
      + `});\n`
      + `process.on('SIGTERM', () => server.close(() => process.exit(0)));\n`,
  )
  const references = []
  for (const componentId of clientPlatformIds) {
    const files = Object.fromEntries(clientPlatformFiles[componentId].map(name => [
      name, (name === 'daemon/index.js' ? daemonCode : Buffer.from('export {};')).toString('base64'),
    ]))
    const componentBytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files }))
    const reference = { componentId, version: '1.0.0', sha256: sha(componentBytes) }
    await stagePlatformComponent(stateDir, reference, componentBytes)
    references.push(reference)
  }
  await writePlatformInventory(stateDir, references)

  const controlBinary = join(pin, windowsControlBinary)
  const adapter = new NodeSupervisorAdapter(binding, current => startNodeSupervisor(current, program))

  return {
    root,
    binding,
    program,
    pin,
    controlBinary,
    managementBindingFile,
    originalBindingJson,
    marker,
    runnerDir,
    adapter,
    async cleanup(manager?: ReturnType<typeof spawn>, managerClosed?: Promise<unknown>) {
      try {
        await writeFile(managementBindingFile, originalBindingJson).catch(() => {})
        await adapter.stop('daemon').catch(() => {})
        await adapter.stop('gateway').catch(() => {})
        await querySupervisor(binding, { action: 'shutdown' }).catch(() => {})
      } finally {
        if (manager && manager.exitCode === null && manager.signalCode === null) manager.kill()
        if (managerClosed) await managerClosed.catch(() => {})
        await delay(300)
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => {})
      }
    },
  }
}

caseTest('Windows early-death supervisor receipt (exiting before writing runner) auto-reclaims drained:true without deadlocking restart', {
  category: 'harness',
  timeout: 180_000,
  reason: 'Runs real Windows control-pipe.exe and user-supervisor.js on a physical/VM Windows host to prove an early launcher exit before runner registration auto-reclaims drained:true and allows subsequent stop/start recovery.',
}, async () => {
  const fixture = await setupIsolatedWindowsSupervisorFixture()
  const receiptFile = supervisorReceipt(fixture.root, 'daemon')
  let manager: ReturnType<typeof spawn> | undefined
  let managerClosed: Promise<unknown> | undefined
  let managerStderr = ''
  try {
    manager = spawn(join(fixture.pin, 'node.exe'), [join(fixture.pin, 'deploy/user-supervisor.js'), JSON.stringify(fixture.binding)], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    managerClosed = once(manager, 'close')
    manager.stderr?.on('data', chunk => { managerStderr += String(chunk) })
    await waitFor(async () => {
      if (manager?.exitCode !== null) throw new Error(`supervisor exited prematurely: ${managerStderr}`)
      return querySupervisor(fixture.binding, { action: 'inspect' })
    }, 'user-supervisor named pipe ready')

    await writeFile(fixture.managementBindingFile, JSON.stringify({ ...fixture.binding, owner: 'S-1-5-21-1-2-3-9999' }))

    let startError: Error | undefined
    try {
      await fixture.adapter.start('daemon')
    } catch (error) {
      startError = error instanceof Error ? error : new Error(String(error))
    }
    assert.ok(startError, 'early-dying service launch must fail explicitly')

    await delay(1_500)
    const receiptAfterEarlyDeath = await readJsonOrUndefined<{ boot?: string; launch?: string; drained?: boolean; runner?: unknown }>(receiptFile)
    const inspectAfterEarlyDeath = await fixture.adapter.inspect()
    const daemonStatus = inspectAfterEarlyDeath.find(item => item.name === 'daemon')

    console.info('[WINDOWS_EARLY_DEATH_RECEIPT_METRICS]', JSON.stringify({
      startError: startError.message,
      receiptAfterEarlyDeath,
      daemonStatus,
    }, null, 2))

    assert.ok(receiptAfterEarlyDeath, 'expected daemon receipt file to exist')
    assert.equal(receiptAfterEarlyDeath.runner, undefined, 'early death occurred before runner was written')
    assert.equal(receiptAfterEarlyDeath.drained, true, `early-death receipt without runner was NOT auto-reclaimed to drained:true: ${JSON.stringify(receiptAfterEarlyDeath)}`)

    assert.doesNotMatch(daemonStatus?.detail ?? '', /process runner has not confirmed shutdown/i, `daemon stuck in unconfirmed shutdown deadlock: ${JSON.stringify(daemonStatus)}`)
    await fixture.adapter.stop('daemon')

    await writeFile(fixture.managementBindingFile, fixture.originalBindingJson)
    await fixture.adapter.start('daemon')
    const started = await waitFor(() => readJsonOrUndefined<{ pid: number; port: number }>(fixture.marker), 'recovered daemon startup marker')
    assert.ok(started.pid > 0, `recovered daemon did not report a live PID: ${JSON.stringify(started)}`)
    await fixture.adapter.stop('daemon')
    const probe = createServer()
    await new Promise<void>((resolveListen, reject) => {
      probe.once('error', reject)
      probe.listen(started.port, '127.0.0.1', resolveListen)
    })
    await new Promise<void>((resolveClose, reject) => probe.close(error => error ? reject(error) : resolveClose()))
  } finally {
    await fixture.cleanup(manager, managerClosed)
  }
})

caseTest('Windows cross-cold-reboot boot ID change self-heals stale receipts on disk and ignores reused PIDs', {
  category: 'harness',
  timeout: 180_000,
  reason: 'Verifies real Windows NtQuerySystemInformation boot GUID mismatch self-heals stale drained:false receipts (both without runner and with a reused live PID) on disk and allows immediate supervisor recovery.',
}, async () => {
  const fixture = await setupIsolatedWindowsSupervisorFixture()
  const daemonReceiptFile = supervisorReceipt(fixture.root, 'daemon')
  const gatewayReceiptFile = supervisorReceipt(fixture.root, 'gateway')
  try {
    const currentBoot = await windowsBoot(fixture.controlBinary, fixture.binding)
    const previousBoot = flipBootGuid(currentBoot)
    assert.notEqual(previousBoot, currentBoot)

    const liveIdentity = await windowsProcessIdentity(process.pid)
    assert.ok(liveIdentity, 'current Windows process identity must be readable')

    await mkdir(join(fixture.root, 'installation/supervisor'), { recursive: true })
    await writeFile(daemonReceiptFile, JSON.stringify({ boot: previousBoot, launch: randomUUID(), drained: false }))
    await writeFile(gatewayReceiptFile, JSON.stringify({ boot: previousBoot, launch: randomUUID(), drained: false, runner: liveIdentity }))

    const daemonDrained = await supervisorTreeDrained(fixture.binding, 'daemon')
    const gatewayDrained = await supervisorTreeDrained(fixture.binding, 'gateway')
    const inspectResult = await fixture.adapter.inspect()
    await fixture.adapter.stop('daemon')
    await fixture.adapter.stop('gateway')

    const daemonReceiptAfterInspect = await readJsonOrUndefined<{ boot?: string; launch?: string; drained?: boolean; runner?: unknown }>(daemonReceiptFile)
    const gatewayReceiptAfterInspect = await readJsonOrUndefined<{ boot?: string; launch?: string; drained?: boolean; runner?: unknown }>(gatewayReceiptFile)

    const startBegin = performance.now()
    await fixture.adapter.start('daemon')
    const startElapsedMs = Number((performance.now() - startBegin).toFixed(1))
    const daemonReceiptAfterStart = await readJsonOrUndefined<{ boot?: string; launch?: string; drained?: boolean; runner?: unknown }>(daemonReceiptFile)

    console.info('[WINDOWS_BOOT_ID_SELF_HEAL_METRICS]', JSON.stringify({
      currentBoot,
      previousBoot,
      daemonDrained,
      gatewayDrained,
      inspectResult,
      daemonReceiptAfterInspect,
      gatewayReceiptAfterInspect,
      startElapsedMs,
      daemonReceiptAfterStart,
    }, null, 2))

    assert.equal(daemonDrained, true, 'stale previous-boot daemon receipt without runner must evaluate drained')
    assert.equal(gatewayDrained, true, 'stale previous-boot gateway receipt with reused live PID must evaluate drained')
    assert.deepEqual(inspectResult.map(item => item.state), ['stopped', 'stopped'])

    assert.ok(
      daemonReceiptAfterInspect === undefined || daemonReceiptAfterInspect.drained === true,
      `stale previous-boot daemon.json was NOT self-healed on disk after inspect/stop: ${JSON.stringify(daemonReceiptAfterInspect)}`,
    )
    assert.ok(
      gatewayReceiptAfterInspect === undefined || gatewayReceiptAfterInspect.drained === true,
      `stale previous-boot gateway.json was NOT self-healed on disk after inspect/stop: ${JSON.stringify(gatewayReceiptAfterInspect)}`,
    )

    assert.ok(startElapsedMs < 20_000, `supervisor startup took ${startElapsedMs}ms (expected immediate post-reboot start)`)
    assert.equal(daemonReceiptAfterStart?.boot, currentBoot, `restarted daemon receipt did not record currentBoot ${currentBoot}: ${JSON.stringify(daemonReceiptAfterStart)}`)
  } finally {
    await fixture.cleanup()
  }
})

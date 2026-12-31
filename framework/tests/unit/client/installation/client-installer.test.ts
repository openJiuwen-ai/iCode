// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { installTransactionActive } from '../../../../client/installation/src/install-transaction.js'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { cp, lstat, mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join, posix, relative, resolve, win32 } from 'node:path'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import { waitForTraceOperation } from '../../../../../engineering/testing/trace.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { fixtureRelease } from '../../../../../engineering/tests/support/release/main-candidate.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { clientPlatformIds, clientPlatformFiles } from '../../../../../engineering/release/contracts/client-platform.js'
import { currentInstallationOwner } from '../../../support/client/installation-owner.js'
import { protectWindowsInstallationPaths, restoreFullInstallationAssets } from '../../../../client/installation/src/full-installation-assets.js'
import { atomicWrite } from '../../../../shared/atomic-file/atomic-file.js'
import {
  cleanupFailedWindowsLaunch, clearDrainedWindowsReceipt, clearPreviousBootWindowsReceipt, isWindowsBootIdentity,
  reclaimUnownedWindowsReceipt, windowsBoot, windowsProcessIdentity, windowsProcessReservation, windowsProcessTreeDrained,
} from '../../../../client/installation/src/management/windows-processes.js'
import { captureInstallationAssets, publishInstallationAssets } from '../../../../client/installation/src/installation-assets.js'
import { ClientInstaller, requiresLegacyClientInstaller } from '../../../../client/updates/src/installation.js'
import { windowsBootProbe, clearDrainedWindowsReceipts, NodeSupervisorAdapter, readSupervisorProgram, setSupervisorProgram, supervisorDirectory, supervisorReceipt, supervisorSocket, type SupervisorProgram } from '../../../../client/installation/src/management/node-supervisor.js'
import { darwinRunnerBinary, darwinRunnerBundle, stageInstallerMaterial, executorDirectory, installerNativeExecutable, isCurrentPlatformInstallerFile, linuxRunnerBinary, shouldMaterializeInstallerFile, verifyPinnedInstallerFile } from '../../../../client/installation/src/installer-material.js'
import { ARTIFACT_ENVELOPE_FILE, ARTIFACT_OMITTED_FILE } from '../../../../shared/installation/artifact-envelope.js'
import { stageClientRuntime } from '../../../../client/installation/src/runtime-staging.js'
import { assembleBootstrapApp } from '../../../../../engineering/release/assemble-bootstrap.js'
import { finishFullRepair, startupHandoffFile, commitInstallationJson, installationDirectory, installationStageDirectory, InvalidInstallationJournalError, readInstallationOwner, readInstallationTransaction, withInstallationIntent } from '../../../../client/updates/src/installation-state.js'
import { assertClientPortsStopped, inspectListeningClientPorts } from '../../../../client/installation/src/management/execute.js'
import type { InstallationTarget, InstallationTransaction } from '../../../../client/updates/contracts/installation.js'
import { assertNodeSupervisorProgram, canHardlinkExecutorNode, deduplicateStagedRuntimeNode, fullInstallerJob, fullInstallerJobReference, installerProgramFiles, pinInstaller, secureInstallerDirectory, verifyPinnedInstaller } from '../../../../client/installation/src/installer-executor.js'
import { stagePlatformComponent, verifyPlatformComponent, writePlatformInventory } from '../../../../client/installation/src/platform-component-store.js'
import { releaseInstallArtifact } from '../../../../client/installation/src/install-plan.js'
import type { ClientBootstrapPlan } from '../../../../client/installation/contracts/install-plan.js'
import { ClientUpdateIntent as DaemonUpdates, resolveOnlinePinOptions } from '../../../../client/updates/src/client-update-intent.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { RETAINED_HISTORY_LIMIT, retireInstallationPayloads } from '../../../../client/installation/src/installation-retention.js'
import { ClientLifecycle } from '../../../../client/installation/src/management/lifecycle.js'
import { linuxProcessNamespace, linuxProcessTreeDrained } from '../../../../client/installation/src/management/linux-processes.js'
import { createProductRelease } from '../../../../../engineering/release/src/product-release.js'
import {
  buildFaultInjectedClientUpdate,
  injectInstallerSourceFaults,
  INSTALLER_FAULT_MODES,
  type InstallerFaultMode,
} from '../../../support/client/installer-fault-fixture.js'

caseTest('Linux runner selection binds x64 and arm64 explicitly without cross-arch fallback', {
  category: 'unit',
  reason: 'Verifies Linux native runner binary resolution, executable bit tagging and Node supervisor preflight for both linux-x64 and linux-arm64 while rejecting unsupported architectures.',
}, async () => {
  assert.equal(linuxRunnerBinary('x64'), 'deploy/linux-x64/process-runner')
  assert.equal(linuxRunnerBinary('arm64'), 'deploy/linux-arm64/process-runner')
  assert.throws(() => linuxRunnerBinary('ia32'), /unsupported Linux architecture/)
  assert.equal(installerNativeExecutable('deploy/linux-x64/process-runner'), true)
  assert.equal(installerNativeExecutable('deploy/linux-arm64/process-runner'), true)
  const dir = await temporary()
  try {
    await mkdir(join(dir, 'deploy', 'linux-x64'), { recursive: true })
    await writeFile(join(dir, 'deploy', 'user-supervisor.js'), '// supervisor')
    await writeFile(join(dir, 'deploy', 'linux-x64', 'process-runner'), 'x64')
    await assertNodeSupervisorProgram(dir, 'linux', 'x64')
    await assert.rejects(() => assertNodeSupervisorProgram(dir, 'linux', 'arm64'))
    await mkdir(join(dir, 'deploy', 'linux-arm64'), { recursive: true })
    await writeFile(join(dir, 'deploy', 'linux-arm64', 'process-runner'), 'arm64')
    await assertNodeSupervisorProgram(dir, 'linux', 'arm64')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

caseTest('macOS stages and verifies only the native supervisor bundle for installation and updates', {
  category: 'unit', reason: 'Stages a dual-architecture Installer envelope and checks both executable modes and preflight against a missing native runner.',
}, async () => {
  const dir = await temporary()
  try {
    const files: Record<string, string> = { 'deploy/client-update.js': 'YQ==', 'deploy/user-supervisor.js': 'Yg==' }
    for (const arch of ['x64', 'arm64']) {
      const contents = `deploy/darwin-${arch}/ProcessRunner.app/Contents`
      files[`${contents}/Info.plist`] = 'Yw=='
      files[`${contents}/MacOS/process-runner`] = Buffer.from(arch).toString('base64')
    }
    const bytes = Buffer.from(JSON.stringify({ componentId: 'client-installer', files }))
    for (const arch of ['x64', 'arm64']) {
      const other = arch === 'arm64' ? 'x64' : 'arm64'
      const directory = join(dir, arch)
      await mkdir(directory)
      await stageInstallerMaterial(directory, bytes, { platform: 'darwin', arch })
      const runner = join(directory, darwinRunnerBinary(arch))
      assert.equal(await readFile(runner, 'utf8'), arch)
      if (process.platform !== 'win32') assert.equal((await lstat(runner)).mode & 0o777, 0o700)
      assert.equal(await readFile(join(directory, darwinRunnerBundle(arch), 'Contents/Info.plist'), 'utf8'), 'c')
      await assert.rejects(lstat(join(directory, darwinRunnerBundle(other))), { code: 'ENOENT' })
      await assertNodeSupervisorProgram(directory, 'darwin', arch)
      await assert.rejects(assertNodeSupervisorProgram(directory, 'darwin', other), { code: 'ENOENT' })
    }
    assert.throws(() => darwinRunnerBinary('ia32'), /unsupported macOS architecture/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

const target = (): InstallationTarget => {
  const release = fixtureRelease('client-core', '1.0.0', [], { type: 'platform', hostApi: 'component-v1', sha256: 'a'.repeat(64), size: 1, clientUpdateProtocol: 1 })
  return { id: 'b'.repeat(64), nodeId: 'device', revision: 1, releases: [release], artifactUrls: { [release.sha256]: 'https://artifacts.invalid/core' } }
}

if (process.platform === 'linux') caseTest('Linux PID namespace recovery distinguishes a recycled namespace inode from the current process tree', {
  category: 'unit',
  reason: 'An old receipt can have the current boot ID and PID namespace inode after a container restart. Its namespace init start time distinguishes those lifetimes. Registered only on Linux: a skipped case counts as incomplete evidence on the other platforms.',
}, async () => {
  const root = await temporary()
  try {
    const file = join(root, 'process.json')
    const current = await linuxProcessNamespace()
    const receipt = { ...current, pid: process.pid, pidStart: '1', drained: false }
    await commitInstallationJson(file, receipt)
    assert.equal(await linuxProcessTreeDrained(file), false)
    await commitInstallationJson(file, { ...receipt, namespaceInitStart: String(BigInt(current.namespaceInitStart) + 1n) })
    assert.equal(await linuxProcessTreeDrained(file), true)
  } finally { await rm(root, { recursive: true, force: true }) }
})
caseTest('Windows service receipts distinguish cold reboots via BootId, preserve pre-upgrade drain semantics, and reclaim unowned early-exit receipts', {
  category: 'unit',
  reason: 'Verifies BootIdentifier:BootId validation, cold-reboot recovery when BCD GUID stays identical while BootId increments, pre-upgrade 32-hex receipt handling, and early-exit receipt reclamation without overwriting runner-owned, foreign, or still-running launches.',
}, async () => {
  const root = await temporary(), file = join(root, 'daemon.json')
  const guid = '1'.repeat(32)
  const boot = `${guid}:7`, nextBoot = `${guid}:8`, launch = '11111111-1111-1111-1111-111111111111', birth = '2026-12-01T02:12:34.5678900+08:00'
  const sameBoot = async () => boot
  const receipt = (value: Record<string, unknown>) => writeFile(file, JSON.stringify({ boot, launch, drained: false, ...value }))
  try {
    assert.equal(isWindowsBootIdentity(boot), true)
    assert.equal(isWindowsBootIdentity(`${guid}:4294967295`), true)
    for (const bad of ['', guid, `${'0'.repeat(32)}:1`, `${guid}:0`, `${guid}:01`, `${guid}:4294967296`, `${guid}:abc`, `${'A'.repeat(32)}:1`]) {
      assert.equal(isWindowsBootIdentity(bad), false, `expected invalid boot identity: ${bad}`)
      assert.throws(() => windowsProcessReservation(bad), /Windows boot identity is unavailable/)
    }

    await receipt({})
    assert.equal(await windowsProcessTreeDrained(file, sameBoot), false, 'a receipt without a runner stays pending within the same boot')
    assert.equal(await windowsProcessTreeDrained(file, async () => nextBoot), true, 'a cold reboot with the same BCD GUID and incremented BootId drains an unowned receipt')
    await receipt({ runner: { pid: 4242, birth } })
    assert.equal(await windowsProcessTreeDrained(file, sameBoot, async () => 'alive'), false)
    assert.equal(await windowsProcessTreeDrained(file, sameBoot, async () => 'gone'), true)
    assert.equal(await windowsProcessTreeDrained(file, async () => nextBoot, async () => 'alive'), true, 'a verified reboot drains a runner-owned receipt even if the PID was reused')
    await receipt({ drained: true, runner: { pid: 4242, birth } })
    assert.equal(await windowsProcessTreeDrained(file, sameBoot, async () => 'alive'), true)
    for (const invalid of [{ pid: 0, birth }, { pid: 4242, birth: '12:00' }, { pid: 4242 }, null]) {
      await receipt({ runner: invalid })
      await assert.rejects(windowsProcessTreeDrained(file, sameBoot, async () => 'gone'), /invalid Windows service runner receipt/)
    }
    for (const invalidBoot of [`${'0'.repeat(32)}:1`, `${guid}:0`, `${guid}:4294967296`, '0'.repeat(32), 'bad']) {
      await receipt({ boot: invalidBoot })
      await assert.rejects(windowsProcessTreeDrained(file, sameBoot, async () => 'gone'), /invalid Windows service runner receipt/)
    }
    await receipt({})
    await assert.rejects(windowsProcessTreeDrained(file, async () => guid, async () => 'gone'), /Windows boot identity is unavailable/)

    await receipt({ boot: guid, drained: true })
    assert.equal(await windowsProcessTreeDrained(file, sameBoot, async () => 'alive'), true)
    await receipt({ boot: guid, drained: false })
    assert.equal(await windowsProcessTreeDrained(file, sameBoot, async () => 'gone'), false)
    await receipt({ boot: guid, drained: false, runner: { pid: 4242, birth } })
    assert.equal(await windowsProcessTreeDrained(file, sameBoot, async () => 'alive'), false)
    assert.equal(await windowsProcessTreeDrained(file, sameBoot, async () => 'gone'), true)
    await receipt({ boot: '2'.repeat(32), drained: false })
    assert.equal(await windowsProcessTreeDrained(file, sameBoot, async () => 'alive'), true)

    const early = windowsProcessReservation(boot)
    await writeFile(file, JSON.stringify(early))
    const exitedChild = spawn(process.execPath, ['-e', 'process.exit(1)'], { stdio: 'ignore' })
    const exitedClosed = once(exitedChild, 'close').then(() => undefined)
    assert.equal(await cleanupFailedWindowsLaunch(file, early, exitedClosed, atomicWrite, 5_000), true)
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { ...early, drained: true })
    assert.equal(await windowsProcessTreeDrained(file, sameBoot), true)

    await writeFile(file, JSON.stringify({ ...early, runner: { pid: 4242, birth } }))
    assert.equal(await reclaimUnownedWindowsReceipt(file, early, atomicWrite), false)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).drained, false)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).runner?.pid, 4242)

    const otherLaunch = windowsProcessReservation(boot)
    await writeFile(file, JSON.stringify(otherLaunch))
    assert.equal(await reclaimUnownedWindowsReceipt(file, early, atomicWrite), false)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).drained, false)

    await writeFile(file, JSON.stringify(early))
    const hungChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const hungClosed = once(hungChild, 'close').then(() => undefined)
    try {
      assert.equal(await cleanupFailedWindowsLaunch(file, early, hungClosed, atomicWrite, 100), false)
      assert.equal(JSON.parse(await readFile(file, 'utf8')).drained, false)
    } finally {
      hungChild.kill()
      await hungClosed
    }

    await writeFile(file, '{not-json')
    await assert.rejects(reclaimUnownedWindowsReceipt(file, early, atomicWrite), SyntaxError)

    await writeFile(file, JSON.stringify({ ...early, drained: false }))
    assert.equal(await clearDrainedWindowsReceipt(file), false)
    assert.equal(await clearDrainedWindowsReceipt(file, boot), false)
    assert.equal(await clearDrainedWindowsReceipt(file, sameBoot), false)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).drained, false)
    await writeFile(file, JSON.stringify({ ...early, drained: false, runner: { pid: process.pid, birth } }))
    assert.equal(await clearDrainedWindowsReceipt(file, boot), false)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).drained, false)
    await writeFile(file, JSON.stringify({ ...early, drained: false }))
    assert.equal(await clearDrainedWindowsReceipt(file, nextBoot), true)
    await assert.rejects(readFile(file, 'utf8'), { code: 'ENOENT' })
    await writeFile(file, JSON.stringify({ ...early, drained: false, runner: { pid: process.pid, birth } }))
    assert.equal(await clearDrainedWindowsReceipt(file, async () => nextBoot), true)
    await assert.rejects(readFile(file, 'utf8'), { code: 'ENOENT' })
    await writeFile(file, JSON.stringify({ boot: guid, launch, drained: false }))
    assert.equal(await clearDrainedWindowsReceipt(file, nextBoot), false)
    await writeFile(file, JSON.stringify({ boot: '2'.repeat(32), launch, drained: false }))
    assert.equal(await clearDrainedWindowsReceipt(file, nextBoot), true)
    await assert.rejects(readFile(file, 'utf8'), { code: 'ENOENT' })
    await writeFile(file, JSON.stringify({ ...early, drained: true }))
    assert.equal(await clearDrainedWindowsReceipt(file), true)
    await assert.rejects(readFile(file, 'utf8'), { code: 'ENOENT' })
    assert.equal(await clearDrainedWindowsReceipt(file, nextBoot), false)
    await writeFile(file, '{not-json')
    await assert.rejects(clearDrainedWindowsReceipt(file, nextBoot), SyntaxError)
    await writeFile(file, JSON.stringify({ ...early, drained: false }))
    await assert.rejects(clearDrainedWindowsReceipt(file, guid), /Windows boot identity is unavailable/)

    await writeFile(file, JSON.stringify({ ...early, drained: true }))
    assert.equal(await clearPreviousBootWindowsReceipt(file, boot), false)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).drained, true)
    await writeFile(file, JSON.stringify({ ...early, drained: false }))
    assert.equal(await clearPreviousBootWindowsReceipt(file, boot), false)
    assert.equal(await clearPreviousBootWindowsReceipt(file, nextBoot), true)
    await assert.rejects(readFile(file, 'utf8'), { code: 'ENOENT' })
    await writeFile(file, JSON.stringify({ ...early, drained: false, runner: { pid: process.pid, birth } }))
    assert.equal(await clearPreviousBootWindowsReceipt(file, async () => nextBoot), true)
    await assert.rejects(readFile(file, 'utf8'), { code: 'ENOENT' })
    await writeFile(file, '{not-json')
    await assert.rejects(clearPreviousBootWindowsReceipt(file, nextBoot), SyntaxError)

    const winRoot = join(root, 'win-binding')
    const winBinding = {
      schemaVersion: 1 as const, root: winRoot, platform: 'win32' as const, profile: 'test' as const, scope: 'user' as const,
      owner: 'S-1-5-21-1-1-1-1000', serviceDirectory: join(winRoot, 'services'), commandPath: join(winRoot, 'bin/teams.cmd'),
      serviceManager: 'node' as const,
    }
    await mkdir(supervisorDirectory(winRoot), { recursive: true })
    await writeFile(supervisorReceipt(winRoot, 'daemon'), JSON.stringify({ ...early, drained: false }))
    await writeFile(supervisorReceipt(winRoot, 'gateway'), JSON.stringify({ ...early, drained: false, runner: { pid: process.pid, birth } }))
    await clearDrainedWindowsReceipts(winBinding, async () => nextBoot)
    await assert.rejects(readFile(supervisorReceipt(winRoot, 'daemon'), 'utf8'), { code: 'ENOENT' })
    await assert.rejects(readFile(supervisorReceipt(winRoot, 'gateway'), 'utf8'), { code: 'ENOENT' })

    if (process.platform !== 'win32') {
      const probe = join(root, 'fake-control-pipe.sh')
      const binding = {
        schemaVersion: 1 as const, root, platform: 'win32' as const, profile: 'test' as const, scope: 'user' as const,
        owner: 'S-1-5-21-1-1-1-1000', serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin/teams.cmd'),
      }
      await writeFile(probe, `#!/bin/sh\nprintf '%s\\n' '${boot}'\n`, { mode: 0o700 })
      assert.equal(await windowsBoot(probe, binding), boot)
      await writeFile(probe, `#!/bin/sh\nprintf '%s\\n' '${guid}'\n`, { mode: 0o700 })
      await assert.rejects(windowsBoot(probe, binding), /Windows boot identity is unavailable/)
      await writeFile(probe, `#!/bin/sh\nprintf '%s\\n' '${guid}:0'\n`, { mode: 0o700 })
      await assert.rejects(windowsBoot(probe, binding), /Windows boot identity is unavailable/)

      const fakeControl = Buffer.from(`#!/bin/sh\nif [ "$1" = "request" ]; then exit 3; fi\nif [ "$1" = "boot" ]; then printf '%s\\n' '${nextBoot}'; exit 0; fi\nexit 1\n`)
      const artifact = Buffer.from(JSON.stringify({
        componentId: 'client-installer',
        files: {
          'deploy/client-update.js': Buffer.from('// stub').toString('base64'),
          'deploy/win32-x64/control-pipe.exe': fakeControl.toString('base64'),
        },
      }))
      const program = { sha256: sha256(artifact), nodeSha256: 'd'.repeat(64) }
      const pinDir = executorDirectory(winRoot, program)
      await mkdir(join(pinDir, 'deploy/win32-x64'), { recursive: true })
      await writeFile(join(pinDir, 'artifact.json'), artifact)
      await writeFile(join(pinDir, 'deploy/client-update.js'), '// stub')
      await writeFile(join(pinDir, 'deploy/win32-x64/control-pipe.exe'), fakeControl, { mode: 0o700 })
      await writeFile(join(supervisorDirectory(winRoot), 'current.json'), JSON.stringify({ ...program, sha256: '0'.repeat(64) }))
      assert.equal(await windowsBootProbe(winBinding, program)(), nextBoot)
      await assert.rejects(windowsBootProbe(winBinding)())
      await writeFile(join(supervisorDirectory(winRoot), 'current.json'), JSON.stringify(program))

      const adapter = new NodeSupervisorAdapter(winBinding, async () => { throw new Error('stop must not launch supervisor') })
      const daemonReceipt = supervisorReceipt(winRoot, 'daemon')
      const gatewayReceipt = supervisorReceipt(winRoot, 'gateway')
      await writeFile(daemonReceipt, JSON.stringify({ ...early, drained: false }))
      await writeFile(gatewayReceipt, JSON.stringify({ ...early, drained: false, runner: { pid: process.pid, birth } }))

      assert.deepEqual((await adapter.inspect()).map(item => item.state), ['stopped', 'stopped'])
      assert.equal(JSON.parse(await readFile(daemonReceipt, 'utf8')).boot, boot)
      assert.equal(JSON.parse(await readFile(gatewayReceipt, 'utf8')).boot, boot)

      await adapter.stop('daemon')
      await assert.rejects(readFile(daemonReceipt, 'utf8'), { code: 'ENOENT' })
      assert.equal(JSON.parse(await readFile(gatewayReceipt, 'utf8')).boot, boot)
      await adapter.stop('gateway')
      await assert.rejects(readFile(gatewayReceipt, 'utf8'), { code: 'ENOENT' })

      await writeFile(daemonReceipt, JSON.stringify({ boot: nextBoot, launch, drained: true }))
      await adapter.stop('daemon')
      assert.equal(JSON.parse(await readFile(daemonReceipt, 'utf8')).drained, true)
      await writeFile(daemonReceipt, JSON.stringify({ boot: nextBoot, launch, drained: false }))
      await assert.rejects(adapter.stop('daemon'), /could not confirm service shutdown/)
      assert.equal(JSON.parse(await readFile(daemonReceipt, 'utf8')).drained, false)
      await writeFile(daemonReceipt, '{not-json')
      await assert.rejects(adapter.stop('daemon'), SyntaxError)

      await writeFile(daemonReceipt, JSON.stringify({ ...early, drained: false }))
      await writeFile(gatewayReceipt, JSON.stringify({ ...early, drained: false, runner: { pid: process.pid, birth } }))
      await clearDrainedWindowsReceipts(winBinding)
      await assert.rejects(readFile(daemonReceipt, 'utf8'), { code: 'ENOENT' })
      await assert.rejects(readFile(gatewayReceipt, 'utf8'), { code: 'ENOENT' })
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

const record = (root: string): InstallationTransaction => ({ schema: 1, root, platform: `${process.platform}-${process.arch}`, target: target(),
  executor: { sha256: 'c'.repeat(64), nodeSha256: 'd'.repeat(64) }, phase: 'prepared' })
const save = (value: InstallationTransaction) => commitInstallationJson(join(installationDirectory(value.root, value.target.id), 'record.json'), value)
const saveInstallationBinding = (root: string) => commitInstallationJson(join(root, 'state/client-management.json'), {
  schemaVersion: 1, root, platform: process.platform as 'linux' | 'darwin' | 'win32', profile: 'test', scope: 'user',
  owner: process.platform === 'win32' ? 'S-1-5-21-1-1-1-1000' : '0',
  serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin/teams'), serviceManager: 'node',
})
const temporary = async () => realpath(await mkdtemp(join(tmpdir(), 'teams-installer-kernel-')))

caseTest('product identity commits when platform verification crosses the readiness stability deadline', {
  category: 'unit', reason: 'Reproduces the real TEST zero-change adoption race: the last platform check crosses two seconds, so success must commit the product identity at the same completion boundary.',
}, async () => {
  const root = await temporary(), state = join(root, 'state'), references: NonNullable<InstallationTransaction['baseline']> = []
  const releases = []
  for (const componentId of clientPlatformIds) {
    const bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files: Object.fromEntries(clientPlatformFiles[componentId].map(file => [file, Buffer.from('baseline').toString('base64')])) }))
    const reference = { componentId, version: '1.0.0', sha256: sha256(bytes) }
    await stagePlatformComponent(state, reference, bytes); references.push(reference)
    releases.push(fixtureRelease(componentId, '1.0.0', [], { type: 'platform', hostApi: 'component-v1', sha256: reference.sha256, size: bytes.length }))
  }
  await writePlatformInventory(state, references)
  const product = createProductRelease('client', '1.1.0', releases, '2026-11-16T00:00:00Z')
  const transaction = record(root); transaction.target.productRelease = product
  let readiness = 0, clock = 1000
  let clockReads: number[] = []
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url === '/api/install/readiness') {
      if (++readiness === 2) { clock = 3001; clockReads = [2999, 3001] }
      response.end(JSON.stringify({ components: [{ id: 'client-core', version: '1.0.0', health: 'healthy' }] }))
    } else response.end(JSON.stringify({ updates: { planId: transaction.target.id } }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const status = ClientLifecycle.prototype.status, now = Date.now
  ClientLifecycle.prototype.status = async () => ({ healthy: true, health: {} }) as never
  Date.now = () => new Error().stack?.split('\n')[2]?.includes('ClientInstaller.verify') ? clockReads.shift() ?? clock : clock
  const installer = new ClientInstaller(root) as unknown as { bound(): Promise<unknown>; verify(record: InstallationTransaction, platforms: typeof references, plugins: []): Promise<void> }
  installer.bound = async () => ({ installation: { profile: 'test', root, binding: { platform: process.platform, scope: 'user' }, ports: {} }, environment: { ICODE_DAEMON_PORT: port, ICODE_CORE_PORT: port, ICODE_LOCAL_CREDENTIAL: 'local' } })
  try {
    await installer.verify(transaction, references, [])
    assert.deepEqual(JSON.parse(await readFile(join(state, 'product-release.json'), 'utf8')), { release: product, deploymentId: transaction.target.id })
  } finally {
    Date.now = now; ClientLifecycle.prototype.status = status
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

if (process.platform !== 'win32') for (const platform of ['linux', 'darwin'] as const) caseTest(`persistent ${platform} recovery ownership survives journal loss and rejects foreign or edited definitions`, {
  category: 'unit', reason: 'Checks the actual independently owned OS command definition; damaged journals cannot authorize stopping another root or an altered command.',
}, async () => {
  const root = await temporary()
  try {
    const binding = { schemaVersion: 1 as const, root, platform, profile: 'test' as const, scope: 'user' as const,
      owner: '0', serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin/teams') }
    const id = 'e'.repeat(64), reference = record(root).executor, job = fullInstallerJob(binding, id, reference)
    assert.deepEqual(fullInstallerJobReference(binding, job.contents), { id, reference, job })
    assert.throws(() => fullInstallerJobReference(binding, job.contents + '\nforeign-command'), /ownership/)
    const foreign = fullInstallerJob({ ...binding, root: join(root, 'another-device') }, id, reference)
    assert.throws(() => fullInstallerJobReference(binding, foreign.contents), /ownership/)
    assert.throws(() => fullInstallerJobReference(binding, job.contents.replaceAll('installation/executors/', 'state/executors/')), /invalid/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('intent replacement cannot cross the Installer handoff and the original completion remains reportable', {
  category: 'unit', reason: 'Pauses the production selected-to-applying boundary under its real OS lock and races the actual Daemon receiver; only native program activation is replaced by a recording adapter.',
}, async () => {
  const root = await temporary(), state = join(root, 'state'), telemetry = setupTelemetry({ serviceName: 'installer-handoff-race' })
  const references = []
  for (const componentId of clientPlatformIds) {
    const bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files: Object.fromEntries(clientPlatformFiles[componentId].map(file => [file, Buffer.from('baseline').toString('base64')])) }))
    const reference = { componentId, version: '1.0.0', sha256: sha256(bytes) }
    await stagePlatformComponent(state, reference, bytes); references.push(reference)
  }
  await writePlatformInventory(state, references)
  const value = { ...record(root), executor: await pinInstaller(root) }, next = { ...target(), id: 'e'.repeat(64), revision: 2, releaseSnapshotId: 'f'.repeat(64) }
  await save(value)
  await commitInstallationJson(join(state, 'client-update.json'), { schema: 2, current: { target: value.target }, reports: [] })
  let reached!: () => void, continueHandoff!: () => void, activated!: () => void, finishActivation!: () => void
  const atHandoff = new Promise<void>(resolve => { reached = resolve }), handoff = new Promise<void>(resolve => { continueHandoff = resolve })
  const atActivation = new Promise<void>(resolve => { activated = resolve }), activation = new Promise<void>(resolve => { finishActivation = resolve })
  const installer = new ClientInstaller(root)
  const boundary = installer as unknown as {
    selected(id: string): Promise<void>; bound(): Promise<{ environment: { ICODE_NODE_ID: string } }>
    applyOwned(record: InstallationTransaction): Promise<InstallationTransaction>
  }
  const selected = boundary.selected.bind(installer)
  boundary.selected = async id => { await selected(id); reached(); await handoff }
  boundary.bound = async () => ({ environment: { ICODE_NODE_ID: 'device' } })
  boundary.applyOwned = async record => {
    activated(); await activation
    record.phase = 'applied'; await save(record); await rm(join(root, 'installation/owner.json'))
    return record
  }
  const daemon = new DaemonUpdates({ root, nodeId: 'device', observe: telemetry.observe, components: async () => [], request: async () => ({}) })
  const receiver = daemon as unknown as { accept(target: typeof next): Promise<void>; collect(): Promise<void> }
  try {
    await daemon.restore()
    const applying = installer.apply(value.target.id, { targetId: value.target.id, revision: 1, nodeId: 'device', expiresAt: new Date(Date.now() + 60_000).toISOString() })
    await atHandoff
    const receiving = receiver.accept(next)
    continueHandoff(); await atActivation; await receiving
    const queued = JSON.parse(await readFile(join(state, 'client-update.json'), 'utf8'))
    assert.equal(queued.current.target.id, value.target.id)
    assert.equal(queued.next.id, next.id)
    assert.equal((await readInstallationTransaction(root, value.target.id))?.phase, 'applying')
    finishActivation(); await applying; await receiver.collect()
    const settled = JSON.parse(await readFile(join(state, 'client-update.json'), 'utf8'))
    assert.equal(settled.current.target.id, next.id)
    assert.deepEqual(settled.reports, [{ targetId: value.target.id, revision: 1, phase: 'applied' }])
  } finally { continueHandoff(); finishActivation(); await daemon.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('repeated completed upgrades retire old payloads while pending work, exact references and diagnostics survive', {
  category: 'unit', reason: 'Runs the production retention policy across six generations and checks pending work, the exact supervisor pin and damaged historical evidence.',
}, async () => {
  const root = await temporary(), state = join(root, 'state'), pending = { ...record(root), target: { ...target(), id: 'f'.repeat(64) } }
  const pendingDigest = pending.target.releases[0]!.sha256
  await save(pending)
  await mkdir(join(state, 'platform-artifacts/client-core', pendingDigest), { recursive: true })
  await writeFile(join(state, 'platform-artifacts/client-core', pendingDigest, 'pending'), 'pending-program')
  await mkdir(join(state, 'plugins/probe/data'), { recursive: true }); await writeFile(join(state, 'plugins/probe/data/records.json'), 'business')
  const damaged = 'd'.repeat(64)
  await mkdir(installationDirectory(root, damaged), { recursive: true }); await writeFile(join(installationDirectory(root, damaged), 'record.json'), '{damaged')
  const program = { sha256: sha256(Buffer.from('supervisor')), nodeSha256: sha256(Buffer.from('supervisor-node')) }
  const pins = join(root, 'installation/executors')
  const live = join(pins, `${program.sha256}-${program.nodeSha256}`)
  const retired = join(pins, `${program.sha256}-${sha256(Buffer.from('former-node'))}`)
  for (const directory of [live, retired]) {
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'artifact.json'), 'supervisor')
  }
  await commitInstallationJson(join(root, 'installation/supervisor/current.json'), program)
  const ids: string[] = []
  try {
    for (let generation = 1; generation <= 6; generation++) {
      const digest = sha256(Buffer.from('generation-' + generation)), id = sha256(Buffer.from('target-' + generation)); ids.push(id)
      const value = { ...record(root), phase: 'applied' as const, target: { ...target(), id, releases: [{ ...target().releases[0]!, sha256: digest }], artifactUrls: { [digest]: 'https://artifacts.invalid/core' } } }
      await save(value); await commitInstallationJson(join(root, 'installation/owner.json'), { id })
      await mkdir(join(state, 'platform-artifacts/client-core', digest), { recursive: true }); await writeFile(join(state, 'platform-artifacts/client-core', digest, 'program'), Buffer.alloc(4096))
      await commitInstallationJson(join(state, 'platform-components.json'), { components: [{ componentId: 'client-core', version: '1.0.0', sha256: digest }] })
      for (const directory of ['candidate', 'previous/app', 'downloads']) {
        await mkdir(join(installationDirectory(root, id), directory), { recursive: true }); await writeFile(join(installationDirectory(root, id), directory, 'program'), Buffer.alloc(4096))
      }
      await writeFile(join(installationDirectory(root, id), 'previous/diagnostic.json'), 'original-evidence')
      const result = await retireInstallationPayloads(root, value)
      assert.deepEqual(result.retainedDamaged, [damaged])
      assert.equal((await readdir(join(state, 'platform-artifacts/client-core'))).length, 2, 'only installed and pending programs remain cached')
      assert.equal(await readFile(join(state, 'platform-artifacts/client-core', pendingDigest, 'pending'), 'utf8'), 'pending-program')
      assert.equal(await readFile(join(live, 'artifact.json'), 'utf8'), 'supervisor')
      await assert.rejects(readFile(join(retired, 'artifact.json')), { code: 'ENOENT' })
      for (const settled of ids) {
        await assert.rejects(readFile(join(installationDirectory(root, settled), 'candidate/program')), { code: 'ENOENT' })
        await assert.rejects(readFile(join(installationDirectory(root, settled), 'previous/app/program')), { code: 'ENOENT' })
        await assert.rejects(readFile(join(installationDirectory(root, settled), 'downloads/program')), { code: 'ENOENT' })
        assert.equal(await readFile(join(installationDirectory(root, settled), 'previous/diagnostic.json'), 'utf8'), 'original-evidence')
        assert.equal((await readInstallationTransaction(root, settled))?.phase, 'applied')
      }
    }
    assert.equal(await readFile(join(state, 'plugins/probe/data/records.json'), 'utf8'), 'business')
    assert.equal(await readFile(join(installationDirectory(root, damaged), 'record.json'), 'utf8'), '{damaged')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('terminal current transaction clears staging and rollback payloads while protecting unfinished, repair-required, damaged journals and pending downloads', {
  category: 'unit', reason: 'Verifies P0 retention boundaries for fresh install, cover reinstall, non-terminal/repair-required/damaged transactions and update-downloads pruning.',
}, async () => {
  const root = await temporary(), state = join(root, 'state')
  const makeTx = (label: string, phase: InstallationTransaction['phase'], releaseDigest: string) => ({
    ...record(root),
    phase,
    target: { ...target(), id: sha256(Buffer.from(label)), releases: [{ ...target().releases[0]!, sha256: releaseDigest }], artifactUrls: { [releaseDigest]: 'https://artifacts.invalid/core' } },
  })
  const writePayload = async (id: string, dirs: string[]) => {
    for (const dir of dirs) {
      await mkdir(join(installationDirectory(root, id), dir), { recursive: true })
      await writeFile(join(installationDirectory(root, id), dir, 'payload.bin'), Buffer.alloc(1024))
    }
    await mkdir(join(installationDirectory(root, id), 'previous'), { recursive: true })
    await writeFile(join(installationDirectory(root, id), 'previous/diagnostic.json'), 'diag-' + id.slice(0, 8))
    await writeFile(join(installationDirectory(root, id), 'previous/client.env'), 'ICODE_NODE_ID=device\n')
  }
  try {
    const freshDigest = sha256(Buffer.from('fresh-core'))
    const freshTx = makeTx('fresh', 'applied', freshDigest)
    await save(freshTx)
    await commitInstallationJson(join(root, 'installation/owner.json'), { id: freshTx.target.id })
    await writePayload(freshTx.target.id, ['candidate', 'downloads', 'runtime'])
    await mkdir(join(state, 'platform-artifacts/client-core', freshDigest), { recursive: true })
    await writeFile(join(state, 'platform-artifacts/client-core', freshDigest, 'program'), 'live')
    await commitInstallationJson(join(state, 'platform-components.json'), { components: [{ componentId: 'client-core', version: '1.0.0', sha256: freshDigest }] })
    await mkdir(join(state, 'update-downloads/artifacts', freshDigest), { recursive: true })
    await writeFile(join(state, 'update-downloads/artifacts', freshDigest, 'artifact'), 'downloaded-live')
    const currentExecutorDir = join(root, 'installation/executors', `${freshTx.executor.sha256}-${freshTx.executor.nodeSha256}`)
    await mkdir(currentExecutorDir, { recursive: true })
    await writeFile(join(currentExecutorDir, 'artifact.json'), 'running-executor')

    const verifyingDigest = sha256(Buffer.from('verifying-core'))
    const applyingDigest = sha256(Buffer.from('applying-core'))
    const repairDigest = sha256(Buffer.from('repair-core'))
    const queuedDigest = sha256(Buffer.from('queued-next-core'))
    const verifyingTx = makeTx('verifying', 'verifying', verifyingDigest)
    const applyingTx = makeTx('applying', 'applying', applyingDigest)
    const repairTx = makeTx('repair', 'repair-required', repairDigest)
    for (const tx of [verifyingTx, applyingTx, repairTx]) {
      await save(tx)
      await writePayload(tx.target.id, ['candidate', 'downloads', 'runtime', 'previous/app', 'replaced-app'])
    }
    for (const digest of [verifyingDigest, applyingDigest, repairDigest, queuedDigest]) {
      await mkdir(join(state, 'update-downloads/artifacts', digest), { recursive: true })
      await writeFile(join(state, 'update-downloads/artifacts', digest, 'artifact'), 'pending-' + digest.slice(0, 8))
    }
    await commitInstallationJson(join(state, 'client-update.json'), {
      schema: 2,
      current: { target: freshTx.target },
      next: { ...target(), id: sha256(Buffer.from('queued-next')), releases: [{ ...target().releases[0]!, sha256: queuedDigest }], artifactUrls: { [queuedDigest]: 'https://artifacts.invalid/next' } },
      reports: [],
    })
    const damagedId = sha256(Buffer.from('damaged-journal'))
    await mkdir(join(installationDirectory(root, damagedId), 'candidate'), { recursive: true })
    await writeFile(join(installationDirectory(root, damagedId), 'record.json'), '{not-json')
    await writeFile(join(installationDirectory(root, damagedId), 'candidate/payload.bin'), 'damaged-payload')

    const freshResult = await retireInstallationPayloads(root, freshTx)
    assert.ok(freshResult.retired.includes(freshTx.target.id))
    assert.deepEqual(freshResult.retainedDamaged, [damagedId])
    for (const dir of ['candidate', 'downloads', 'runtime']) {
      await assert.rejects(readFile(join(installationDirectory(root, freshTx.target.id), dir, 'payload.bin')), { code: 'ENOENT' })
    }
    assert.equal(await readFile(join(installationDirectory(root, freshTx.target.id), 'previous/diagnostic.json'), 'utf8'), 'diag-' + freshTx.target.id.slice(0, 8))
    assert.equal(await readFile(join(currentExecutorDir, 'artifact.json'), 'utf8'), 'running-executor', 'active current executor must survive retention even without Node supervisor')
    await assert.rejects(readFile(join(state, 'update-downloads/artifacts', freshDigest, 'artifact')), { code: 'ENOENT' })
    assert.equal(await readFile(join(state, 'platform-artifacts/client-core', freshDigest, 'program'), 'utf8'), 'live')
    for (const digest of [verifyingDigest, applyingDigest, repairDigest, queuedDigest]) {
      assert.ok(await readFile(join(state, 'update-downloads/artifacts', digest, 'artifact')), `pending download ${digest} must remain`)
    }
    for (const tx of [verifyingTx, applyingTx, repairTx]) {
      for (const dir of ['candidate', 'downloads', 'runtime', 'previous/app', 'replaced-app']) {
        assert.ok(await readFile(join(installationDirectory(root, tx.target.id), dir, 'payload.bin')), `${tx.phase} payload ${dir} must remain`)
      }
    }
    assert.equal(await readFile(join(installationDirectory(root, damagedId), 'candidate/payload.bin'), 'utf8'), 'damaged-payload')

    const reinstallDigest = sha256(Buffer.from('reinstall-core'))
    const reinstallTx = makeTx('reinstall', 'applied', reinstallDigest)
    await save(reinstallTx)
    await commitInstallationJson(join(root, 'installation/owner.json'), { id: reinstallTx.target.id })
    await commitInstallationJson(join(state, 'platform-components.json'), { components: [{ componentId: 'client-core', version: '1.0.0', sha256: reinstallDigest }] })
    const reinstallPayloadDirs = [
      'candidate', 'downloads', 'runtime', 'replaced-app', 'replaced-runtime',
      'previous/app', 'previous/runtime', 'previous/executors', 'previous/platform-artifacts',
      'previous/native-artifacts', 'previous/native-release-artifacts', 'previous/builtin-skills',
    ]
    await writePayload(reinstallTx.target.id, reinstallPayloadDirs)
    const reinstallResult = await retireInstallationPayloads(root, reinstallTx)
    assert.ok(reinstallResult.retired.includes(reinstallTx.target.id))
    for (const dir of reinstallPayloadDirs) {
      await assert.rejects(readFile(join(installationDirectory(root, reinstallTx.target.id), dir, 'payload.bin')), { code: 'ENOENT' })
    }
    assert.equal(await readFile(join(installationDirectory(root, reinstallTx.target.id), 'previous/client.env'), 'utf8'), 'ICODE_NODE_ID=device\n')
    assert.equal(await readFile(join(installationDirectory(root, reinstallTx.target.id), 'previous/diagnostic.json'), 'utf8'), 'diag-' + reinstallTx.target.id.slice(0, 8))
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('completion while a heartbeat is in flight reaches the durable outbox before the newer target replaces current', {
  category: 'unit', reason: 'Pauses at the real Daemon intent boundary and commits the installer result during the response to reproduce the race without native service effects.',
}, async () => {
  const root = await temporary(), telemetry = setupTelemetry({ serviceName: 'installer-result-race' })
  const before = { ...record(root), phase: 'applying' as const }
  const next = { ...target(), id: 'e'.repeat(64), revision: 2, releaseSnapshotId: 'f'.repeat(64) }
  await save(before)
  await commitInstallationJson(join(root, 'state/client-update.json'), { schema: 2, current: { target: before.target }, reports: [] })
  const daemon = new DaemonUpdates({ root, nodeId: 'device', observe: telemetry.observe, components: async () => [], request: async () => {
    await save({ ...before, phase: 'applied' }); return { target: next }
  } })
  try {
    await daemon.restore(); await daemon.heartbeat()
    const saved = JSON.parse(await readFile(join(root, 'state/client-update.json'), 'utf8'))
    assert.equal(saved.current.target.id, next.id)
    assert.deepEqual(saved.reports, [{ targetId: before.target.id, revision: before.target.revision, phase: 'applied' }])
  } finally { await daemon.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('failure before installer handoff is durable and the same target cannot restart its failed bootstrap', { category: 'unit', reason: 'Exercises the production installer journal, executor bytes and rejection/recovery boundaries using temporary files; no native service installation is claimed.' }, async () => {
  const root = await temporary(), telemetry = setupTelemetry({ serviceName: 'installer-bootstrap-test' })
  let downloads = 0
  const server = createServer((_request, response) => { downloads++; response.writeHead(404); response.end('missing installer') })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const executor = fixtureRelease('client-installer', '1.0.0', [], { type: 'platform', hostApi: 'component-v1', sha256: 'c'.repeat(64), size: 1, clientUpdateProtocol: 1 })
  const selected = { ...target(), releaseSnapshotId: 'f'.repeat(64), executor, artifactUrls: { ...target().artifactUrls, [executor.sha256]: `http://127.0.0.1:${(server.address() as { port: number }).port}/installer` } }
  const reports: unknown[] = []
  const options = { root, nodeId: 'device', observe: telemetry.observe, components: async () => [], request: async (_path: string, input: unknown) => {
    const report = (input as { report?: { targetId: string; revision: number } }).report
    if (report) reports.push(report)
    return { target: selected, ...(report ? { acknowledged: { targetId: report.targetId, revision: report.revision } } : {}) }
  } }
  let daemon = new DaemonUpdates(options)
  try {
    await daemon.restore(); await daemon.heartbeat()
    const deadline = Date.now() + 10_000
    while (daemon.projection()?.phase !== 'failed' && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 20)); await daemon.heartbeat() }
    assert.equal(daemon.projection()?.phase, 'failed')
    assert.match(daemon.projection()!.error!, /404/)
    assert.equal(downloads, 1)
    assert.ok(reports.some(report => (report as { phase: string }).phase === 'failed'))
    await daemon.close(); daemon = new DaemonUpdates(options); await daemon.restore()
    await daemon.heartbeat(); await daemon.heartbeat()
    assert.equal(daemon.projection()?.phase, 'failed'); assert.equal(downloads, 1)
    assert.equal(await readInstallationTransaction(root, selected.id), undefined)
  } finally { await daemon.close(); await telemetry.shutdown(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await rm(root, { recursive: true, force: true }) }
})

caseTest('installer execution refuses invalid permits, superseded targets and unresolved repairs before taking ownership', { category: 'unit', reason: 'Exercises the production installer journal, executor bytes and rejection/recovery boundaries using temporary files; no native service installation is claimed.' }, async () => {
  const root = await temporary()
  try {
    const value = record(root), state = join(root, 'state')
    await mkdir(state)
    await commitInstallationJson(join(state, 'client-management.json'), { schemaVersion: 1, root, profile: 'test', platform: process.platform,
      scope: 'user', owner: await currentInstallationOwner(), serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin/teams') })
    await writeFile(join(state, 'client.env'), `ICODE_INSTALL_ROOT=${root}\nICODE_PROFILE=test\nICODE_NODE_ID=device\nICODE_DAEMON_PORT=46832\nICODE_UI_PORT=46833\nICODE_CORE_PORT=46831\n`)
    await commitInstallationJson(join(state, 'client-update.json'), { schema: 2, current: { target: value.target }, reports: [] })
    await save(value)
    for (const patch of [{ expiresAt: new Date(0).toISOString() }, { nodeId: 'other' }, { revision: 2 }, { targetId: 'e'.repeat(64) }]) {
      await assert.rejects(new ClientInstaller(root).apply(value.target.id, { targetId: value.target.id, revision: 1, nodeId: 'device', expiresAt: new Date(Date.now() + 60_000).toISOString(), ...patch }), /permit/)
      assert.equal((await readInstallationTransaction(root, value.target.id))?.phase, 'prepared')
      await assert.rejects(readFile(join(root, 'installation/owner.json')), { code: 'ENOENT' })
    }
    const previous = { ...record(root), phase: 'repair-required' as const, target: { ...target(), id: 'e'.repeat(64) } }
    await save(previous)
    await commitInstallationJson(join(root, 'installation/owner.json'), { id: previous.target.id })
    await assert.rejects(new ClientInstaller(root).apply(value.target.id, { targetId: value.target.id, revision: 1, nodeId: 'device', expiresAt: new Date(Date.now() + 60_000).toISOString() }), /unfinished installation/)
    assert.equal(JSON.parse(await readFile(join(root, 'installation/owner.json'), 'utf8')).id, previous.target.id)
    assert.equal((await readInstallationTransaction(root, value.target.id))?.phase, 'prepared')
    await commitInstallationJson(join(state, 'client-update.json'), { current: { target: { id: 'f'.repeat(64) } } })
    await assert.rejects(new ClientInstaller(root).apply(value.target.id, { targetId: value.target.id, revision: 1, nodeId: 'device', expiresAt: new Date(Date.now() + 60_000).toISOString() }), /superseded/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('committed installation cleanup failure preserves applied truth and can be retried', { category: 'unit', reason: 'Exercises the production installer journal, executor bytes and rejection/recovery boundaries using temporary files; no native service installation is claimed.' }, async () => {
  const root = await temporary()
  try {
    const value = { ...record(root), phase: 'applied' as const }
    await save(value)
    await saveInstallationBinding(root)
    await mkdir(join(root, 'installation/owner.json'))
    await writeFile(join(root, 'installation/owner.json/marker'), 'preserved')
    await assert.rejects(new ClientInstaller(root).recover(value.target.id))
    assert.equal((await readInstallationTransaction(root, value.target.id))?.phase, 'applied')
    assert.equal(await readFile(join(root, 'installation/owner.json/marker'), 'utf8'), 'preserved')
    await rm(join(root, 'installation/owner.json'), { recursive: true })
    await commitInstallationJson(join(root, 'installation/owner.json'), { id: value.target.id })
    assert.equal((await new ClientInstaller(root).recover(value.target.id)).phase, 'applied')
    await assert.rejects(readFile(join(root, 'installation/owner.json')), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('full rollback cleanup preserves terminal truth and refuses another request lease', { category: 'unit', reason: 'Recovers real bound terminal journals through the public Installer entry, injecting a foreign lease and a filesystem cleanup error without native service mutations.' }, async () => {
  const root = await temporary()
  try {
    const value = { ...record(root), phase: 'rolled-back' as const }
    const releases = clientPlatformIds.map(componentId => ({ ...fixtureRelease(componentId, '1.0.0', [], { type: 'platform', hostApi: 'component-v1', sha256: sha256(Buffer.from(componentId)), size: 1, clientUpdateProtocol: 1 }), artifact: 'https://artifacts.invalid/' + componentId }))
    value.target = { ...target(), releases, executor: releases.find(release => release.componentId === 'client-installer'), artifactUrls: Object.fromEntries(releases.map(release => [release.sha256, 'https://artifacts.invalid/' + release.sha256])) }
    value.executor.sha256 = value.target.executor!.sha256
    const transport = { fileName: 'transport', url: 'https://artifacts.invalid/transport', size: 1, sha256: 'a'.repeat(64) }
    const content = { schemaVersion: 2 as const, environment: 'test' as const, platform: `${process.platform}-${process.arch}` as ClientBootstrapPlan['platform'], version: '1.0.0', catalogRevision: 'fixture', artifacts: releases.map(releaseInstallArtifact), productRelease: createProductRelease('client', '1.1.0', releases, '2026-11-16T00:00:00Z'), transport: { app: transport, node: { ...transport, version: process.versions.node } } }
    const plan = { ...content, planId: sha256(Buffer.from(JSON.stringify(content))) }
    const full: InstallationTransaction = { ...value, bootstrap: { plan, server: 'https://control.invalid', binding: { schemaVersion: 1, root, profile: 'test', platform: process.platform as 'linux', scope: 'user', owner: await currentInstallationOwner(), serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin/teams') } } }
    await save(full)
    await assert.rejects(readInstallationTransaction(root, full.target.id), /invalid full installation binding/)
    full.target.productRelease = plan.productRelease
    await save(full)
    await commitInstallationJson(join(root, 'installation/owner.json'), { id: full.target.id })
    const leaseFile = join(root, 'installation/full-repair.json')
    const lease = { root, planId: plan.planId, requestId: full.target.id }
    await commitInstallationJson(leaseFile, { ...lease, requestId: 'f'.repeat(64) })
    await assert.rejects(new ClientInstaller(root).recover(full.target.id), /no longer owns/)
    assert.equal(JSON.parse(await readFile(leaseFile, 'utf8')).requestId, 'f'.repeat(64))
    await rm(leaseFile); await mkdir(leaseFile)
    await assert.rejects(new ClientInstaller(root).recover(full.target.id))
    assert.equal((await readInstallationTransaction(root, full.target.id))?.phase, 'rolled-back')
    await rm(leaseFile, { recursive: true }); await commitInstallationJson(leaseFile, lease)
    assert.equal((await new ClientInstaller(root).recover(full.target.id)).phase, 'rolled-back')
    await assert.rejects(readFile(leaseFile), { code: 'ENOENT' })
    await assert.rejects(readFile(join(root, 'installation/owner.json')), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('the frozen bootstrap executes a future installer layout and detects later program or runtime tampering', { category: 'unit', reason: 'Exercises the production installer journal, executor bytes and rejection/recovery boundaries using temporary files; no native service installation is claimed.' }, async () => {
  const root = await temporary()
  const bytes = Buffer.from(JSON.stringify({ componentId: 'client-installer', version: '99.0.0', files: {
    'deploy/client-update.js': Buffer.from("console.log(require('../future/version.js'))").toString('base64'),
    'future/version.js': Buffer.from("module.exports='future-installer'").toString('base64'),
  } }))
  const release = fixtureRelease('client-installer', '99.0.0', [], { type: 'platform', hostApi: 'component-v1', sha256: sha256(bytes), size: bytes.length, clientUpdateProtocol: 1 })
  const server = createServer((_request, response) => { response.writeHead(200, { 'content-length': bytes.length }); response.end(bytes) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  try {
    const pinned = await pinInstaller(root, release, `http://127.0.0.1:${(server.address() as { port: number }).port}/installer`)
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/installer`
    await assert.rejects(pinInstaller(root, { ...release, version: '99.0.1' }, url), /differs from the frozen release/)
    await assert.rejects(pinInstaller(root, { ...release, size: release.size! + 1 }, url), /differs from the frozen release/)
    const result = await promisify(execFile)(pinned.node, [pinned.entry])
    assert.equal(result.stdout.trim(), 'future-installer')
    await writeFile(join(pinned.directory, 'future/version.js'), 'changed')
    await assert.rejects(verifyPinnedInstaller(root, pinned), /file changed/)
    await writeFile(join(pinned.directory, 'future/version.js'), "module.exports='future-installer'")
    await writeFile(pinned.node, 'changed')
    await assert.rejects(verifyPinnedInstaller(root, pinned), /runtime changed/)
    await assert.rejects(pinInstaller(root, release, `http://127.0.0.1:${(server.address() as { port: number }).port}/installer`), /runtime changed/)
    const repaired = await pinInstaller(root, release, `http://127.0.0.1:${(server.address() as { port: number }).port}/installer`, undefined, { repair: true })
    assert.equal(repaired.sha256, pinned.sha256)
    assert.equal(repaired.nodeSha256, pinned.nodeSha256)
    assert.equal((await promisify(execFile)(repaired.node, [repaired.entry])).stdout.trim(), 'future-installer')
    const archived = await readdir(join(root, 'installation/executor-archive'))
    assert.equal(archived.length, 1)
    assert.equal(await readFile(join(root, 'installation/executor-archive', archived[0]!, process.platform === 'win32' ? 'node.exe' : 'node'), 'utf8'), 'changed')
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await rm(root, { recursive: true, force: true }) }
})

caseTest('installer envelopes reject traversal and noncanonical encodings before extraction', { category: 'unit', reason: 'Exercises the production installer journal, executor bytes and rejection/recovery boundaries using temporary files; no native service installation is claimed.' }, () => {
  for (const name of ['../escape', '/absolute', 'future/../escape', 'future\\escape', 'node', 'node.exe', 'artifact.json', 'executor.json']) {
    assert.throws(() => installerProgramFiles(Buffer.from(JSON.stringify({ componentId: 'client-installer', files: { 'deploy/client-update.js': '', [name]: '' } }))), /path/)
  }
  for (const encoded of ['?', 'YQ', 'YQ==\n']) assert.throws(() => installerProgramFiles(Buffer.from(JSON.stringify({ componentId: 'client-installer', files: { 'deploy/client-update.js': encoded } }))), /encoding/)
})

caseTest('a missing legacy state directory requires full repair and preserves its archived baseline', { category: 'unit', reason: 'Exercises the production installer journal, executor bytes and rejection/recovery boundaries using temporary files; no native service installation is claimed.' }, async () => {
  const root = await temporary()
  try {
    const value = { ...record(root), phase: 'applying' as const, step: 'selecting' as const }
    const previous = join(installationDirectory(root, value.target.id), 'previous')
    const references = []
    for (const componentId of clientPlatformIds) {
      const bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files: Object.fromEntries(clientPlatformFiles[componentId].map(file => [file, Buffer.from('baseline').toString('base64')])) }))
      const reference = { componentId, version: '1.0.0', sha256: sha256(bytes) }
      await stagePlatformComponent(previous, reference, bytes); references.push(reference)
    }
    await writePlatformInventory(previous, references)
    await cp(previous, join(root, 'state'), { recursive: true })
    const pinned = await pinInstaller(root)
    await rm(join(root, 'state'), { recursive: true })
    await save({ ...value, baseline: references, executor: pinned })
    await assert.rejects(new ClientInstaller(root).restorePointer(value.target.id), /explicit full repair/)
    assert.equal((await readInstallationTransaction(root, value.target.id))?.phase, 'applying')
    await assert.rejects(readFile(join(root, 'state/platform-components.json')), { code: 'ENOENT' })
    assert.equal((JSON.parse(await readFile(join(previous, 'platform-components.json'), 'utf8')) as { components: unknown[] }).components.length, clientPlatformIds.length)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('program rollback preserves business writes, identity and live delivery journals', { category: 'unit', reason: 'Restores the production installation-asset snapshot after intervening business writes and verifies the owned boundary.' }, async () => {
  const root = await temporary()
  try {
    const state = join(root, 'state'), previous = join(root, 'previous')
    await mkdir(join(state, 'plugins/probe/data'), { recursive: true })
    await mkdir(join(state, 'platform-artifacts/future'), { recursive: true })
    await writeFile(join(state, 'platform-artifacts/future/schema.lock'), 'program-asset')
    await mkdir(join(state, 'native-release-artifacts'))
    await writeFile(join(state, 'native-release-artifacts/original.json'), 'verified-release-bytes')
    await writeFile(join(state, 'platform-components.json'), 'old-programs')
    await writeFile(join(state, 'product-release.json'), 'original-product')
    await captureInstallationAssets(state, previous)
    await writeFile(join(state, 'product-release.json'), 'candidate-product')
    assert.equal(await readFile(join(previous, 'native-release-artifacts/original.json'), 'utf8'), 'verified-release-bytes')
    await rm(join(state, 'platform-artifacts/future/schema.lock'))
    await writeFile(join(state, 'platform-components.json'), 'candidate-programs')
    const retained = ['plugins/probe/data/records.json', 'client.env', 'client-update.json', 'user-settings.json']
    for (const name of retained) await writeFile(join(state, name), 'written-after-switch')
    await publishInstallationAssets(previous, state, { restore: true })
    assert.equal(await readFile(join(state, 'platform-components.json'), 'utf8'), 'old-programs')
    assert.equal(await readFile(join(state, 'product-release.json'), 'utf8'), 'original-product')
    assert.equal(await readFile(join(state, 'platform-artifacts/future/schema.lock'), 'utf8'), 'program-asset')
    for (const name of retained) assert.equal(await readFile(join(state, name), 'utf8'), 'written-after-switch')
    await writeFile(join(previous, 'platform-components.json'), 'corrupted-programs')
    await assert.rejects(publishInstallationAssets(previous, state, { restore: true }), /baseline changed/)
    for (const name of retained) assert.equal(await readFile(join(state, name), 'utf8'), 'written-after-switch')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('installation publishes the selected uninstall script at the root and rolls the entry back', {
  category: 'unit', reason: 'Exercises publication from verified component bytes and both missing and existing rollback baselines.',
}, async () => {
  const root = await temporary()
  try {
    const name = process.platform === 'win32' ? 'uninstall.ps1' : 'uninstall.sh'
    const state = join(root, 'state'), candidate = join(root, 'candidate'), previous = join(root, 'previous')
    const script = join(root, name)
    const references = []
    for (const componentId of clientPlatformIds) {
      const files = Object.fromEntries(clientPlatformFiles[componentId].map(file => [file, Buffer.from(file).toString('base64')]))
      const bytes = Buffer.from(JSON.stringify({ componentId, version: '2.0.0', files }))
      const reference = { componentId, version: '2.0.0', sha256: sha256(bytes) }
      await stagePlatformComponent(candidate, reference, bytes)
      references.push(reference)
    }
    await writePlatformInventory(candidate, references)
    await captureInstallationAssets(state, previous, { root, full: true })
    await publishInstallationAssets(candidate, state, { root, full: true })
    assert.equal(await readFile(script, 'utf8'), `deploy/${name}`)
    await publishInstallationAssets(previous, state, { root, full: true, restore: true })
    await assert.rejects(readFile(script), { code: 'ENOENT' })

    await writeFile(script, 'previous uninstall entry')
    await captureInstallationAssets(state, previous, { root })
    await publishInstallationAssets(candidate, state, { root })
    assert.equal(await readFile(script, 'utf8'), `deploy/${name}`)
    await publishInstallationAssets(previous, state, { root, restore: true })
    assert.equal(await readFile(script, 'utf8'), 'previous uninstall entry')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a stale recovery cannot restore over a later installation owner', { category: 'unit', reason: 'Exercises the production kernel lock and ownership fence before any executor or baseline can be selected.' }, async () => {
  const root = await temporary()
  try {
    const old = { ...record(root), phase: 'applying' as const }
    const next = { ...record(root), target: { ...target(), id: 'e'.repeat(64), revision: 2 } }
    await save(old); await save(next)
    await commitInstallationJson(join(root, 'installation/owner.json'), { id: next.target.id })
    await assert.rejects(new ClientInstaller(root).recover(old.target.id), /no longer owns/)
    assert.deepEqual(JSON.parse(await readFile(join(root, 'installation/owner.json'), 'utf8')), { id: next.target.id })
    assert.equal((await readInstallationTransaction(root, old.target.id))?.phase, 'applying')
    assert.equal((await readInstallationTransaction(root, next.target.id))?.phase, 'prepared')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a crash after ownership but before the first mutation ends without selecting any program', { category: 'unit', reason: 'The durable owner precedes applying; this exact crash boundary must release ownership and retain the existing data.' }, async () => {
  const root = await temporary()
  try {
    const value = record(root)
    await save(value)
    await commitInstallationJson(join(root, 'installation/owner.json'), { id: value.target.id })
    await mkdir(join(root, 'state'))
    await writeFile(join(root, 'state/business.json'), 'unchanged')
    await saveInstallationBinding(root)
    assert.equal((await new ClientInstaller(root).recover(value.target.id)).phase, 'failed')
    assert.equal(await readFile(join(root, 'state/business.json'), 'utf8'), 'unchanged')
    await assert.rejects(readFile(join(root, 'installation/owner.json')), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('the independent full entry refuses filesystem and home roots before reading a plan', { category: 'unit', reason: 'The binary must retain root safety even when invoked directly without Shell or PowerShell validation.' }, async () => {
  for (const root of ['/', homedir()]) {
    const binding = { schemaVersion: 1 as const, root, profile: 'test' as const, platform: process.platform as 'linux', scope: 'user' as const,
      owner: await currentInstallationOwner(), serviceDirectory: join(tmpdir(), 'unused-services'), commandPath: join(tmpdir(), 'unused-command') }
    await assert.rejects(new ClientInstaller(root).bootstrap('/unused-plan', 'https://unused.example', '/unused-runtime', binding), /unsafe installation root/)
  }
})

caseTest('installation guards observe the Installer owner, preserve damaged records and release after commit', {
  category: 'unit', reason: 'Exercises the shared guard used by actual Core/Daemon binding, management and recovery entry points against persisted Installer ownership, without relying on the retired shell marker.',
}, async () => {
  const root = await temporary()
  try {
    assert.equal(await installTransactionActive(root), false)
    const value = { ...record(root), phase: 'verifying' as const }
    await save(value)
    await commitInstallationJson(join(root, 'installation/owner.json'), { id: value.target.id })
    assert.equal(await installTransactionActive(root), true)
    await save({ ...value, phase: 'applied' })
    assert.equal(await installTransactionActive(root), false)
    const damaged = '{invalid-owner'
    await writeFile(join(root, 'installation/owner.json'), damaged)
    await assert.rejects(installTransactionActive(root), /invalid installation owner/)
    assert.equal(await readFile(join(root, 'installation/owner.json'), 'utf8'), damaged)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('platform staging preserves verified bytes beneath deep installation transaction paths', {
  category: 'unit', reason: 'Stages and verifies actual immutable platform files under a path beyond Windows MAX_PATH, as produced by root/transaction/candidate nesting; it does not shorten the root or change installed identities.',
}, async () => {
  const root = await temporary()
  try {
    const data = join(root, 'nested-' + 'n'.repeat(72), 'installation/transactions', 'e'.repeat(64), 'candidate/state')
    const componentId = 'client-web-gateway', version = '1.0.0'
    const files = Object.fromEntries(clientPlatformFiles[componentId].map(file => [file, Buffer.from(file + '@' + version).toString('base64')]))
    const bytes = Buffer.from(JSON.stringify({ componentId, version, files })), reference = { componentId, version, sha256: sha256(bytes) } as const
    const staged = await stagePlatformComponent(data, reference, bytes)
    assert.ok(staged.directory.length > 260)
    for (const file of clientPlatformFiles[componentId]) assert.equal(await readFile(join(staged.directory, file), 'utf8'), file + '@' + version)
    await assert.rejects(readFile(join(staged.directory, 'artifact.json')), { code: 'ENOENT' })
    assert.ok((await readFile(join(staged.directory, ARTIFACT_ENVELOPE_FILE))).length > 0)
    assert.equal((await verifyPlatformComponent(data, reference)).size, bytes.length)
  } finally { await rm(root, { recursive: true, force: true }) }
})

if (process.platform === 'win32') caseTest('Windows installation records commit after a transient file hold and reject a persistent hold without losing the previous record', {
  category: 'unit', reason: 'A real native Windows file handle permits reads and writes but denies delete sharing. It reproduces the EPERM seen in native installation; the same atomic record commit must finish after release, and a persistent hold must preserve the old record and report failure.',
}, async () => {
  const root = await temporary(), file = join(root, 'record.json')
  const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'"
  try {
    for (const transient of [true, false]) {
      await commitInstallationJson(file, { generation: 1 })
      const release = join(root, transient ? 'release-transient' : 'release-persistent')
      const script = `$ErrorActionPreference='Stop';$stream=[IO.File]::Open(${literal(file)},[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite);try{[Console]::Out.WriteLine('locked');while(![IO.File]::Exists(${literal(release)})){Start-Sleep -Milliseconds 10}}finally{$stream.Dispose()}`
      const holding = promisify(execFile)(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { timeout: 6000 })
      try {
        const ready = await Promise.race([once(holding.child.stdout!, 'data').then(([chunk]) => String(chunk)), holding.then(() => { throw new Error('native file holder ended before readiness') })])
        assert.match(ready, /locked/)
        const started = Date.now()
        const committing = commitInstallationJson(file, { generation: 2 }).then(() => undefined, error => error as NodeJS.ErrnoException)
        if (transient) {
          await new Promise(resolve => setTimeout(resolve, 150)); await writeFile(release, 'release')
          assert.equal(await committing, undefined)
          assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { generation: 2 })
        } else {
          const error = await committing
          assert.ok(error && ['EPERM', 'EBUSY'].includes(error.code!))
          assert.ok(Date.now() - started < 4000, 'persistent contention must not wait indefinitely')
          assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { generation: 1 })
        }
        assert.equal((await readdir(root)).some(name => name.includes('.icode-')), false)
      } finally { await writeFile(release, 'release'); await holding }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

if (process.platform === 'win32') caseTest('Windows Installer storage removes ordinary user access before persisting credentials and keeps surrounding data permissions', {
  category: 'unit', reason: 'Establishes a real inherited Users grant on a private NTFS fixture, then verifies actual transaction and backup ACLs, wrong-owner rejection and the unchanged parent/business ACLs; no system service or existing installation is modified.',
}, async () => {
  const root = await temporary(), directory = join(root, 'installation'), backup = join(directory, 'previous/client.env'), data = join(root, 'state/user-data.json')
  const owner = await currentInstallationOwner(), literal = (value: string) => "'" + value.replaceAll("'", "''") + "'"
  const ps = async (script: string) => (await promisify(execFile)(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-EncodedCommand', Buffer.from("$ErrorActionPreference='Stop';Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1') -ErrorAction Stop;" + script, 'utf16le').toString('base64')], { timeout: 30_000 })).stdout
  const acl = async (path: string, folder = false) => JSON.parse(await ps(`$a=[IO.${folder ? 'Directory' : 'File'}]::GetAccessControl(${literal(path)});@{protected=$a.AreAccessRulesProtected;sddl=$a.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access);sids=@($a.Access|ForEach-Object {$_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value}|Sort-Object -Unique)}|ConvertTo-Json -Compress`)) as { protected: boolean; sddl: string; sids: string[] }
  try {
    await ps(`$a=[IO.Directory]::GetAccessControl(${literal(root)});$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'),'ReadAndExecute, Write','ContainerInherit, ObjectInherit','None','Allow'));[IO.Directory]::SetAccessControl(${literal(root)},$a)`)
    await mkdir(join(directory, 'previous'), { recursive: true }); await mkdir(join(root, 'state'))
    await writeFile(backup, 'synthetic-device-credential'); await writeFile(data, 'business-data')
    const parentBefore = await acl(root, true), dataBefore = await acl(data)
    assert.ok((await acl(backup)).sids.includes('S-1-5-32-545'), 'the inherited ordinary-user exposure must be established')
    await secureInstallerDirectory(root, owner)
    const protectedDirectory = await acl(directory, true), protectedBackup = await acl(backup)
    assert.equal(protectedDirectory.protected, true)
    assert.deepEqual(protectedDirectory.sids.sort(), ['S-1-5-18', 'S-1-5-32-544', owner].sort())
    assert.deepEqual(protectedBackup.sids.sort(), protectedDirectory.sids)
    assert.deepEqual(await acl(root, true), parentBefore); assert.deepEqual(await acl(data), dataBefore)
    await secureInstallerDirectory(root, owner)
    assert.deepEqual(await acl(backup), protectedBackup, 'repeat protection must not rewrite inherited backup access')
    await assert.rejects(secureInstallerDirectory(root, 'S-1-5-21-1-2-3-1001'), error => {
      assert.match(String((error as Error & { stderr?: string }).stderr).trim(), /^installer directory belongs to another Windows user/)
      return true
    })
    assert.deepEqual(await acl(backup), protectedBackup)
  } finally { await rm(root, { recursive: true, force: true }) }
})

if (process.platform === 'win32') caseTest('Windows legacy activation grants the bound user only the management locks, never the elevated code tree', {
  category: 'unit', reason: 'Task Scheduler runs the legacy services at Highest from app/runtime/desktop, so the bound user must not be able to rewrite that code; the fixture reproduces the elevated DACL and verifies that only the two management locks and the private directories become user-writable.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode root acl ')), state = join(root, 'state'), logs = join(root, 'logs'), lock = join(root, 'client-management.lock'), startupLock = join(root, 'client-startup.lock'), commands = join(root, 'commands')
  const service = join(root, 'app/dist/deploy/windows-start.ps1')
  const owner = await currentInstallationOwner(), literal = (value: string) => "'" + value.replaceAll("'", "''") + "'"
  const ps = async (script: string) => (await promisify(execFile)(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-EncodedCommand', Buffer.from("$ErrorActionPreference='Stop';Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1') -ErrorAction Stop;" + script, 'utf16le').toString('base64')], { timeout: 30_000 })).stdout
  const acl = async (path: string, folder = true) => JSON.parse(await ps(`$a=[IO.${folder ? 'Directory' : 'File'}]::GetAccessControl(${literal(path)});@{protected=$a.AreAccessRulesProtected;sddl=$a.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access);sids=@($a.Access|ForEach-Object {$_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value}|Sort-Object -Unique)}|ConvertTo-Json -Compress`)) as { protected: boolean; sddl: string; sids: string[] }
  try {
    await mkdir(state, { recursive: true }); await mkdir(logs, { recursive: true }); await mkdir(commands, { recursive: true }); await writeFile(lock, ''); await writeFile(startupLock, ''); await mkdir(join(root, 'app/dist/deploy'), { recursive: true }); await writeFile(service, 'task')
    const markers = await mkdtemp(join(tmpdir(), 'icode acl markers '))
    const ready = join(markers, 'holder.ready'), release = join(markers, 'holder.release')
    const holder = spawn(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command',
      `$f=[IO.File]::Open(${literal(lock)},[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None); try{[IO.File]::WriteAllText(${literal(ready)},''); while(![IO.File]::Exists(${literal(release)})){Start-Sleep -Milliseconds 50}} finally {$f.Dispose()}`], { stdio: 'ignore', windowsHide: true })
    const holderClosed = once(holder, 'close')
    try {
      const held = async () => await readFile(ready, 'utf8').then(() => true, () => false)
      for (let attempt = 0; attempt < 100 && !await held(); attempt++) await new Promise(resolve => setTimeout(resolve, 100))
      assert.equal(await held(), true, 'the lock holder must own the file before activation runs')
      await ps(`$a=[IO.Directory]::GetAccessControl(${literal(root)});$a.SetAccessRuleProtection($true,$false);foreach($entry in @(@('S-1-5-18','FullControl'),@('S-1-5-32-544','FullControl'),@('S-1-5-32-545','ReadAndExecute'))){$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($entry[0]),$entry[1],'ContainerInherit, ObjectInherit','None','Allow'))};[IO.Directory]::SetAccessControl(${literal(root)},$a)`)
      const before = { root: await acl(root), service: await acl(service, false) }
      assert.equal(before.service.sids.includes(owner), false, 'the elevated fixture must start without the bound user')
      await protectWindowsInstallationPaths(root, owner, commands)
      for (const path of [lock, startupLock]) {
        const value = await acl(path, false)
        assert.equal(value.protected, true)
        assert.deepEqual(value.sids.sort(), ['S-1-5-18', 'S-1-5-32-544', owner].sort(), 'both management locks must become user-writable while activation holds one of them')
      }
      for (const path of [state, logs, commands]) {
        const value = await acl(path)
        assert.equal(value.protected, true)
        assert.deepEqual(value.sids.sort(), ['S-1-5-18', 'S-1-5-32-544', owner].sort())
      }
      await writeFile(release, '').catch(() => undefined)
      await holderClosed
      await writeFile(lock, 'probe'); await writeFile(startupLock, 'probe')
      assert.deepEqual(await acl(root), before.root, 'the root and the executable tree keep their Administrators-owned inheritance')
      assert.deepEqual(await acl(service, false), before.service, 'the bound user must not gain write access to code the Highest task runs')
      const protectedState = await acl(state)
      await protectWindowsInstallationPaths(root, owner, commands)
      assert.deepEqual(await acl(state), protectedState, 'repeat activation must not rewrite the protected directories')
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) {
        await writeFile(release, '').catch(() => undefined)
        await holderClosed
      }
      await rm(markers, { recursive: true, force: true }).catch(() => undefined)
    }
  } finally {
    await ps(`& icacls ${literal(root)} /grant '*${owner}:(OI)(CI)F' /T /C /Q | Out-Null`).catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

if (process.platform === 'win32') caseTest('Windows service receipts verify the recorded Job owner against the real process table', {
  category: 'unit', reason: 'The same-boot proof reads the runner identity the OS reports; a live recorded process must keep the receipt pending and a terminated one must drain it, with creation time rejecting a reused PID.',
}, async () => {
  const root = await temporary(), file = join(root, 'gateway.json')
  const boot = `${'3'.repeat(32)}:12`, launch = '22222222-2222-2222-2222-222222222222', bootProbe = async () => boot
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  try {
    const alive = await windowsProcessIdentity(child.pid!)
    assert.ok(alive, 'a started process must have an identity')
    await writeFile(file, JSON.stringify({ boot, launch, drained: false, runner: alive }))
    assert.equal(await windowsProcessTreeDrained(file, bootProbe), false)
    const exited = once(child, 'exit')
    child.kill()
    await exited
    for (let attempt = 0; attempt < 100 && await windowsProcessIdentity(child.pid!); attempt++) await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(await windowsProcessIdentity(child.pid!), undefined, 'the terminated runner must disappear from the process table')
    assert.equal(await windowsProcessTreeDrained(file, bootProbe), true)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await rm(root, { recursive: true, force: true })
  }
})

async function startupFixture() {
  const root = await temporary(), state = join(root, 'state')
  const { buildNodeArtifact } = await import('../../../../../engineering/release/build/node-artifact.js')
  await buildNodeArtifact({ 'deploy/client-update': 'framework/client/installation/src/client-update-cli.ts' }, join(root, 'program'), '1.0.0')
  const program = await readFile(join(root, 'program/deploy/client-update.js'))
  const executorBytes = Buffer.from(JSON.stringify({ componentId: 'client-installer', version: '1.0.0', files: { 'deploy/client-update.js': program.toString('base64') } }))
  const coreBytes = Buffer.from(JSON.stringify({ componentId: 'client-core', version: '1.0.0', files: { 'core/index.js': Buffer.from('export {}').toString('base64') } }))
  const release = fixtureRelease('client-core', '1.0.0', [], { type: 'platform', hostApi: 'component-v1', sha256: sha256(coreBytes), size: coreBytes.length, clientUpdateProtocol: 1 })
  const executor = fixtureRelease('client-installer', '1.0.0', [], { type: 'platform', hostApi: 'component-v1', sha256: sha256(executorBytes), size: executorBytes.length, clientUpdateProtocol: 1 })
  let checks = 0, downloads = 0, authorizations = 0, reject = false
  let selected: (InstallationTarget & { releaseSnapshotId: string }) | undefined
  let afterCheck: ((count: number) => void) | undefined
  const requests: string[] = []
  const server = createServer(async (request, response) => {
    requests.push(request.url!)
    if (request.url === '/artifact/core' || request.url === '/artifact/installer') {
      downloads++
      const bytes = request.url.endsWith('core') ? coreBytes : executorBytes
      response.writeHead(200, { 'content-length': bytes.length }); response.end(bytes); return
    }
    let body = ''; for await (const part of request) body += part
    const input = JSON.parse(body)
    response.setHeader('content-type', 'application/json')
    if (request.url === '/api/node/update-heartbeat') {
      checks++; afterCheck?.(checks)
      response.end(JSON.stringify(selected ? { target: selected } : {}))
    } else if (request.url === '/api/node/update-authorize') {
      authorizations++
      if (reject) { response.writeHead(409).end('{}'); return }
      response.end(JSON.stringify({ targetId: input.targetId, revision: input.revision, nodeId: 'device', expiresAt: new Date(Date.now() + 60_000).toISOString() }))
    } else response.writeHead(404).end('{}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  selected = { id: 'b'.repeat(64), revision: 1, nodeId: 'device', releaseSnapshotId: 'f'.repeat(64), releases: [release], executor,
    artifactUrls: { [release.sha256]: `${url}/artifact/core`, [executor.sha256]: `${url}/artifact/installer` } }
  await mkdir(state)
  await commitInstallationJson(join(state, 'client-management.json'), { schemaVersion: 1, root, profile: 'test', platform: process.platform,
    scope: 'user', owner: await currentInstallationOwner(), serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin/teams') })
  await writeFile(join(state, 'client.env'), `ICODE_INSTALL_ROOT=${root}\nICODE_PROFILE=test\nICODE_NODE_ID=device\nICODE_NODE_CREDENTIAL=private-test-key\nICODE_SERVER_URL=${url}\nICODE_DAEMON_PORT=46832\nICODE_UI_PORT=46833\nICODE_CORE_PORT=46831\n`)
  const baseline = []
  for (const componentId of clientPlatformIds) {
    const bytes = Buffer.from(JSON.stringify({ componentId, version: '0.9.0', files: Object.fromEntries(clientPlatformFiles[componentId].map(file => [file, Buffer.from('baseline').toString('base64')])) }))
    const reference = { componentId, version: '0.9.0', sha256: sha256(bytes) }
    await stagePlatformComponent(state, reference, bytes); baseline.push(reference)
  }
  await writePlatformInventory(state, baseline)
  await commitInstallationJson(join(state, 'native-inventory.json'), [])
  const running = new Set<string>(), transitions: string[] = []
  const services: import('../../../../client/installation/src/management/lifecycle.js').ServiceAdapter = {
    async inspect() { return (['daemon', 'gateway'] as const).map(name => ({ name, state: running.has(name) ? 'running' : 'stopped', detail: '' })) },
    async stopped() { return running.size === 0 }, async owns() { return true },
    async start(name) { transitions.push(`start:${name}`); running.add(name) }, async stop(name) { transitions.push(`stop:${name}`); running.delete(name) },
  }
  const probe = { async health() { return { healthy: running.size === 2, pid: 123, detail: '' } }, async listening() { return running.size > 0 } }
  const telemetry = setupTelemetry({ serviceName: 'startup-test' })
  return { root, state, services, probe, running, transitions, telemetry,
    get target() { return selected! }, set target(value) { selected = value },
    clearTarget() { selected = undefined }, rejectAuthorization() { reject = true }, onCheck(callback: typeof afterCheck) { afterCheck = callback },
    counts: () => ({ checks, downloads, authorizations }), requests,
    async close() { await telemetry.shutdown(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }) },
  }
}

caseTest('cold startup discovers and prepares a new target, installs once, and opens only after its transaction commits', {
  category: 'unit', reason: 'Runs the production startup coordinator and real frozen prepare subprocess against local HTTP; native installer service control is replaced at the execution boundary, so this does not claim OS acceptance.',
}, async () => {
  const { startInstalledClient } = await import('../../../../client/installation/src/startup.js')
  const { acquireManagementLock } = await import('../../../../client/installation/src/management/lock.js')
  const { pendingStartupInstallation } = await import('../../../../client/installation/src/startup-update.js')
  const f = await startupFixture(), phases: string[] = []
  let installations = 0, reached!: () => void, finish!: () => void
  const handedOff = new Promise<void>(resolve => { reached = resolve }), finishInstall = new Promise<void>(resolve => { finish = resolve })
  let installerWork: Promise<void> | undefined
  const execution = {
    active: async () => Boolean(installerWork),
    launch: async (_root: string, id: string) => {
      installations++
      const release = await acquireManagementLock(f.root); await release()
      const daemon = new DaemonUpdates({ root: f.root, nodeId: 'device', observe: f.telemetry.observe, components: async () => [], request: async () => ({}) })
      await daemon.restore(); await daemon.close()
      const record = (await readInstallationTransaction(f.root, id))!
      await save({ ...record, phase: 'verifying' })
      f.running.add('daemon'); f.running.add('gateway')
      installerWork = (async () => { reached(); await finishInstall; await save({ ...record, phase: 'applied' }) })()
    },
  }
  try {
    let returned = false, handed = false
    const starting = startInstalledClient(f.root, 'test', false, { ...f, execution, progress: value => phases.push(value.phase) }).then(value => { returned = true; return value })
    await Promise.race([
      handedOff.then(() => { handed = true }),
      starting.then(() => { if (!handed) assert.fail('cold startup returned before handing off prepared update') }),
    ])
    assert.equal(returned, false, 'healthy services cannot complete an uncommitted update')
    assert.equal((await pendingStartupInstallation(f.root))?.phase, 'verifying')
    finish(); const status = await starting; await installerWork
    assert.equal(status.healthy, true); assert.equal(installations, 1)
    assert.ok(phases.includes('downloading')); assert.equal(phases.at(-1), 'ready')
    assert.equal(f.counts().authorizations, 1); assert.ok(f.counts().checks >= 2)
    assert.equal(await pendingStartupInstallation(f.root), undefined)
    const before = f.counts()
    const reopenedAt = Date.now()
    await startInstalledClient(f.root, 'test', false, { ...f, execution })
    assert.deepEqual(f.counts(), before, 'opening a live client must not check or install another update')
    assert.equal(installations, 1)
    const startup = await waitForTraceOperation(async () => {
      const directory = join(f.root, 'logs/operations')
      const files = (await readdir(directory)).filter(file => file.endsWith('.ndjson'))
      const records = (await Promise.all(files.map(file => readFile(join(directory, file), 'utf8'))))
        .flatMap(content => content.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord))
      return records.filter(record => Date.parse(record.startedAt) >= reopenedAt)
    }, { name: 'client.startup', status: 'ok', componentId: 'cli' })
    assert.equal(startup.attributes?.['result.alreadyRunning'], true)
  } finally { finish?.(); await installerWork; await f.close() }
})

caseTest('startup preparation follows replacement targets and authorization rejection cannot start services', {
  category: 'unit', reason: 'Uses real target replacement, preparation and authorization HTTP boundaries; rejected authorization is checked before any native launch or service start.',
}, async () => {
  const { prepareStartupUpdate, pendingStartupInstallation } = await import('../../../../client/installation/src/startup-update.js')
  const f = await startupFixture(), first = f.target
  f.onCheck(count => { if (count === 2) f.target = { ...first, id: 'e'.repeat(64), revision: 2 } })
  try {
    const result = await prepareStartupUpdate(f.root, f.telemetry.observe, () => {})
    assert.equal(result?.target.id, 'e'.repeat(64)); assert.equal(result?.phase, 'prepared')
    assert.equal((await readInstallationTransaction(f.root, first.id))?.phase, 'cancelled')
    const receiver = new DaemonUpdates({ root: f.root, nodeId: 'device', observe: f.telemetry.observe, components: async () => [], request: async () => { throw new Error('stale target must not request authorization') } })
    try {
      await receiver.restore()
      await assert.rejects(receiver.restart(first.id), /no longer prepared/)
    } finally { await receiver.close() }
    assert.equal((await pendingStartupInstallation(f.root))?.target.id, result?.target.id)
    assert.equal(f.counts().authorizations, 1)
    f.rejectAuthorization()
    await assert.rejects(prepareStartupUpdate(f.root, f.telemetry.observe, () => {}), /409/)
    assert.deepEqual(f.transitions, [])
  } finally { await f.close() }
})

caseTest('a prepared startup resumes without downloading again and an absent target never installs stale bytes', {
  category: 'unit', reason: 'Restores the real persisted prepared transaction in a new receiver and checks remote target admission rather than accepting local readiness alone.',
}, async () => {
  const { prepareStartupUpdate } = await import('../../../../client/installation/src/startup-update.js')
  const f = await startupFixture()
  try {
    const first = await prepareStartupUpdate(f.root, f.telemetry.observe, () => {})
    const before = f.counts()
    const second = await prepareStartupUpdate(f.root, f.telemetry.observe, () => {})
    assert.equal(second?.target.id, first?.target.id); assert.equal(f.counts().downloads, before.downloads)
    assert.equal(f.counts().authorizations, before.authorizations + 1)
    f.clearTarget()
    assert.equal(await prepareStartupUpdate(f.root, f.telemetry.observe, () => {}), undefined)
    assert.equal(f.counts().authorizations, before.authorizations + 1)
  } finally { await f.close() }
})

caseTest('startup joins an active installer, recovers an interrupted switch, and reports rollback as failure', {
  category: 'unit', reason: 'Exercises durable handoff and terminal-state admission using actual journals; native job launch is recorded explicitly rather than claiming an OS restart.',
}, async () => {
  const { completeStartupInstallation, pendingStartupInstallation } = await import('../../../../client/installation/src/startup-update.js')
  const root = await temporary(), value = { ...record(root), phase: 'applying' as const }
  const actions: string[] = []
  try {
    await save(value)
    await commitInstallationJson(join(root, 'installation/startup-update.json'), { schema: 1, targetId: value.target.id })
    assert.equal((await pendingStartupInstallation(root))?.phase, 'applying')
    let complete!: () => void
    const completion = new Promise<void>(resolve => { complete = resolve })
    const finishing = completion.then(() => save({ ...value, phase: 'applied' }))
    const joined = completeStartupInstallation(root, value, () => {}, { active: async () => true, launch: async () => { throw new Error('must not launch twice') } }, { deadlineMs: 10_000, pollMs: 5 })
    complete(); await finishing; assert.equal((await joined).phase, 'applied')
    await save(value)
    await assert.rejects(completeStartupInstallation(root, value, () => {}, {
      active: async () => false, launch: async (_root, _id, action) => { actions.push(action); await save({ ...value, phase: 'rolled-back', error: 'candidate failed readiness' }) },
    }, { deadlineMs: 10_000, pollMs: 5 }), /rolled-back.*candidate failed readiness/)
    assert.deepEqual(actions, ['recover'])
    assert.equal(await pendingStartupInstallation(root), undefined)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('desktop startup page protects retry, survives failure and redirects only after successful startup', {
  category: 'unit', reason: 'Uses a real loopback progress server to verify capability/origin checks, single-flight retries and success redirect without starting a browser or native services.',
}, async () => {
  const { serveStartupPage } = await import('../../../../client/installation/src/startup-page.js')
  let attempts = 0, finish!: () => void
  const ready = new Promise<void>(resolve => { finish = resolve })
  const page = await serveStartupPage(Buffer.from('export {}'), async progress => {
    if (++attempts === 1) throw new Error('download failed')
    progress({ phase: 'installing' }); await ready
    return 'http://127.0.0.1:46833'
  })
  try {
    page.start()
    const html = await (await fetch(page.url)).text(), token = /name="startup-token" content="([^"]+)"/.exec(html)![1]
    const headers = { authorization: `Bearer ${token}`, origin: page.url }
    assert.equal((await fetch(`${page.url}/retry`, { method: 'POST' })).status, 403)
    assert.equal((await fetch(`${page.url}/retry`, { method: 'POST', headers: { ...headers, origin: 'https://foreign.invalid' } })).status, 404)
    assert.match((await (await fetch(`${page.url}/state`, { headers })).json()).error, /download failed/)
    assert.equal((await fetch(`${page.url}/done`, { redirect: 'manual' })).status, 403)
    await fetch(`${page.url}/retry`, { method: 'POST', headers }); await fetch(`${page.url}/retry`, { method: 'POST', headers })
    assert.equal(attempts, 2)
    assert.equal((await (await fetch(`${page.url}/state`, { headers })).json()).phase, 'installing')
    finish(); await ready
    const response = await fetch(`${page.url}/done/${token}`, { redirect: 'manual' })
    assert.equal(response.status, 303); assert.equal(response.headers.get('location'), 'http://127.0.0.1:46833/')
    await page.closed
  } finally { finish?.(); await page.close() }
})

caseTest('startup validates the requested profile before recovering an unfinished native installation', {
  category: 'unit', reason: 'A durable pending transaction cannot bypass the installation binding check merely because recovery precedes normal service startup.',
}, async () => {
  const { startInstalledClient } = await import('../../../../client/installation/src/startup.js')
  const f = await startupFixture()
  let launches = 0
  try {
    const value = { ...record(f.root), phase: 'applying' as const }
    await save(value)
    await commitInstallationJson(join(f.root, 'installation/startup-update.json'), { schema: 1, targetId: value.target.id })
    await assert.rejects(startInstalledClient(f.root, 'prod', false, { ...f, execution: { active: async () => false, launch: async () => { launches++ } } }), /binding/)
    assert.equal(launches, 0); assert.deepEqual(f.transitions, [])
  } finally { await f.close() }
})

for (const platform of ['linux', 'darwin'] as const) caseTest(`${platform} stopped admission excludes only the exact management observer and still detects reused PIDs and other client processes`, {
  category: 'unit', reason: 'Exercises native adapter admission against controlled OS inventory and actual observer files; unlike a PID-only exclusion, stale creation identities and remaining clients must block installation.',
}, async () => {
  const { SystemdAdapter } = await import('../../../../client/installation/src/management/systemd.js')
  const { LaunchdAdapter } = await import('../../../../client/installation/src/management/launchd.js')
  const root = await temporary(), executable = posix.join(root, 'runtime/bin/node')
  const start = 'Mon Nov 17 12:00:00 2026', comm = platform === 'linux' ? 'node' : executable
  const installation = { root, profile: 'test' as const, ports: { daemon: 1, gateway: 2, core: 3 },
    binding: { schemaVersion: 1 as const, root, profile: 'test' as const, platform, scope: 'user' as const, owner: '501', serviceDirectory: join(root, 'services'), commandPath: join(root, 'teams') } }
  let birth = start, extra = false
  const run: import('../../../../client/installation/src/management/process.js').RunCommand = async (file, args) => {
    if (platform === 'darwin') {
      assert.equal(file, '/usr/bin/env')
      assert.deepEqual(args, ['LC_ALL=en_US.UTF-8', '/bin/ps', '-axo', 'uid=,pid=,ppid=,lstart=,comm='])
    } else {
      assert.equal(file, '/bin/ps')
    }
    return { code: 0, stderr: '', stdout: args.includes('uid=,pid=,args=')
      ? `501 101 ${executable} startup\n${extra ? `501 102 ${executable} client\n` : ''}`
      : `501 101 1 ${birth} ${comm}\n${extra ? `501 102 1 ${start} ${comm}\n` : ''}` }
  }
  const adapter = platform === 'linux' ? new SystemdAdapter(installation, run, { readlink: async () => executable, readFile: async () => { throw new Error('unexpected cgroup read') } }) : new LaunchdAdapter(installation, run)
  const file = join(root, 'installation/management-observers/101.json')
  try {
    assert.equal(await adapter.stopped(), false)
    await commitInstallationJson(file, { root, pid: 101, identity: `101:${start}:${comm}` })
    assert.equal(await adapter.stopped(), true)
    extra = true; assert.equal(await adapter.stopped(), false)
    extra = false; birth = 'Mon Nov 17 12:01:00 2026'; assert.equal(await adapter.stopped(), false)
    await writeFile(file, '{damaged'); await assert.rejects(adapter.stopped(), /JSON|property name/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('prepare renews 403 capabilities on the same revision and marks 404, corrupt bytes, write errors and broken candidate installers failed', {
  category: 'unit',
  reason: 'Downward-delegated branches from container scenarios 03-expired-url, 03-missing-artifact, 03-corrupt, 03-disk-full and 06-installer-failure.',
}, async () => {
  const { UpdateDownloads } = await import('../../../../client/updates/src/update-downloads.js')
  const { ClientDownloadCapabilityError } = await import('../../../../client/updates/contracts/client-updates.js')
  const root = await temporary(), state = join(root, 'state'), telemetry = setupTelemetry({ serviceName: 'installer-prepare-branches' })
  await mkdir(state, { recursive: true })
  await commitInstallationJson(join(state, 'client-management.json'), {
    schemaVersion: 1, root, profile: 'test', platform: process.platform,
    scope: 'user', owner: await currentInstallationOwner(), serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin/teams'),
  })
  await writeFile(join(state, 'client.env'), `ICODE_INSTALL_ROOT=${root}\nICODE_PROFILE=test\nICODE_NODE_ID=device\nICODE_NODE_CREDENTIAL=secret\nICODE_SERVER_URL=http://127.0.0.1:1\nICODE_DAEMON_PORT=46832\nICODE_UI_PORT=46833\nICODE_CORE_PORT=46831\n`)
  const baselineRefs = []
  for (const componentId of clientPlatformIds) {
    const bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files: Object.fromEntries(clientPlatformFiles[componentId].map(file => [file, Buffer.from('v1').toString('base64')])) }))
    const reference = { componentId, version: '1.0.0', sha256: sha256(bytes) }
    await stagePlatformComponent(state, reference, bytes); baselineRefs.push(reference)
  }
  await writePlatformInventory(state, baselineRefs)
  await pinInstaller(root)
  const coreBytes = Buffer.from(JSON.stringify({ componentId: 'client-core', version: '2.0.0', files: Object.fromEntries(clientPlatformFiles['client-core'].map(file => [file, Buffer.from('v2-core').toString('base64')])) }))
  const coreRelease = fixtureRelease('client-core', '2.0.0', [], { type: 'platform', hostApi: 'component-v1', sha256: sha256(coreBytes), size: coreBytes.length, clientUpdateProtocol: 1 })
  const brokenInstallerBytes = Buffer.from(JSON.stringify({
    componentId: 'client-installer', version: '2.0.0',
    files: Object.fromEntries(clientPlatformFiles['client-installer'].map(file => [file, Buffer.from(file === 'deploy/platform-command.js' ? 'throw new Error("preflight-broken");' : 'export {}').toString('base64')])),
  }))
  const brokenInstaller = fixtureRelease('client-installer', '2.0.0', [], { type: 'platform', hostApi: 'component-v1', sha256: sha256(brokenInstallerBytes), size: brokenInstallerBytes.length, clientUpdateProtocol: 1 })
  const seenUrls: string[] = []
  const server = createServer((request, response) => {
    seenUrls.push(request.url!)
    if (request.url === '/core?sig=expired') { response.writeHead(403).end('expired'); return }
    if (request.url === '/core?sig=renewed') { response.writeHead(200, { 'content-length': coreBytes.length }).end(coreBytes); return }
    if (request.url === '/missing') { response.writeHead(404).end('not found'); return }
    if (request.url === '/corrupt') { const bad = Buffer.from(coreBytes); bad[0] ^= 0xff; response.writeHead(200, { 'content-length': bad.length }).end(bad); return }
    if (request.url === '/broken-installer') { response.writeHead(200, { 'content-length': brokenInstallerBytes.length }).end(brokenInstallerBytes); return }
    response.writeHead(500).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const installer = new ClientInstaller(root)
  const makeTarget = (idChar: string, rev: number, releaseItem: typeof coreRelease, urlPath: string) => ({
    id: idChar.repeat(64), revision: rev, nodeId: 'device', releaseSnapshotId: 'f'.repeat(64),
    releases: [releaseItem], artifactUrls: { [releaseItem.sha256]: `${origin}${urlPath}` },
  })
  try {
    const expiredTarget = makeTarget('1', 1, coreRelease, '/core?sig=expired')
    await assert.rejects(installer.prepare(expiredTarget), error => error instanceof ClientDownloadCapabilityError)
    const after403 = await readInstallationTransaction(root, expiredTarget.id)
    assert.equal(after403?.phase, 'preparing')
    assert.ok(after403?.rejectedTransport)
    const countBeforeRepeat = seenUrls.length
    await assert.rejects(installer.prepare(expiredTarget), /renewed authenticated capability/)
    assert.equal(seenUrls.length, countBeforeRepeat, 'rejected transport must not contact origin again before URL renewal')

    let heartbeatUrls = expiredTarget.artifactUrls
    const daemon = new DaemonUpdates({
      root, nodeId: 'device', observe: telemetry.observe, components: async () => [],
      request: async () => ({ target: { ...expiredTarget, artifactUrls: heartbeatUrls } }),
    })
    await daemon.restore()
    await daemon.heartbeat()
    heartbeatUrls = { [coreRelease.sha256]: `${origin}/core?sig=renewed` }
    await daemon.heartbeat()
    await daemon.close()
    const savedIntent = JSON.parse(await readFile(join(state, 'client-update.json'), 'utf8'))
    assert.equal(savedIntent.current.target.id, expiredTarget.id)
    assert.equal(savedIntent.current.target.artifactUrls[coreRelease.sha256], `${origin}/core?sig=renewed`)
    const resumed = await installer.prepare({ ...expiredTarget, artifactUrls: heartbeatUrls })
    assert.equal(resumed.phase, 'prepared')
    assert.equal(resumed.rejectedTransport, undefined)

    await rm(join(state, 'update-downloads'), { recursive: true, force: true })
    const missingTarget = makeTarget('2', 2, coreRelease, '/missing')
    await assert.rejects(installer.prepare(missingTarget), /404/)
    assert.equal((await readInstallationTransaction(root, missingTarget.id))?.phase, 'failed')

    const corruptTarget = makeTarget('3', 3, coreRelease, '/corrupt')
    await assert.rejects(installer.prepare(corruptTarget), /identity mismatch/)
    assert.equal((await readInstallationTransaction(root, corruptTarget.id))?.phase, 'failed')

    const originalDownload = UpdateDownloads.prototype.downloadFile
    UpdateDownloads.prototype.downloadFile = async () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }) }
    try {
      const enospcTarget = makeTarget('4', 4, coreRelease, '/core?sig=renewed')
      await assert.rejects(installer.prepare(enospcTarget), /ENOSPC/)
      const enospcRecord = await readInstallationTransaction(root, enospcTarget.id)
      assert.equal(enospcRecord?.phase, 'failed')
      assert.match(enospcRecord?.error ?? '', /ENOSPC/)
    } finally {
      UpdateDownloads.prototype.downloadFile = originalDownload
    }

    const badInstallerTarget = makeTarget('5', 5, brokenInstaller, '/broken-installer')
    await assert.rejects(installer.prepare(badInstallerTarget), /preflight-broken/)
    assert.equal((await readInstallationTransaction(root, badInstallerTarget.id))?.phase, 'failed')
  } finally {
    await telemetry.shutdown()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Daemon update intent survives readonly errors, resumes preparing on restart, aborts superseded downloads, retains only the latest queued target, fences offline authorization and resends lost applied reports without re-executing', {
  category: 'unit',
  reason: 'Downward-delegated branches from container scenarios 03-readonly, 03-restart, 04-late-download, 04-queued-latest, 04-control-offline and 08-lost-report.',
}, async () => {
  const f = await startupFixture()
  const { chmod } = await import('node:fs/promises')
  try {
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      let currentTarget: typeof f.target | undefined = f.target
      const readonlyDaemon = new DaemonUpdates({
        root: f.root, nodeId: 'device', observe: f.telemetry.observe, components: async () => [],
        request: async () => (currentTarget ? { target: currentTarget } : {}),
      })
      await readonlyDaemon.restore()
      await chmod(f.state, 0o500)
      try {
        await assert.rejects(readonlyDaemon.heartbeat(), /EACCES|EPERM|EROFS/)
      } finally {
        await chmod(f.state, 0o700)
      }
      currentTarget = undefined
      await readonlyDaemon.heartbeat()
      await readonlyDaemon.close()
    }

    let serverReply: Record<string, unknown> = { target: f.target }
    let rejectAuthorize = true
    const createDaemon = () => new DaemonUpdates({
      root: f.root, nodeId: 'device', observe: f.telemetry.observe, components: async () => [],
      request: async (path, input) => {
        if (path === '/api/node/update-authorize') {
          if (rejectAuthorize) throw new Error('Control 503 unavailable')
          const req = input as { targetId: string; revision: number }
          return { targetId: req.targetId, revision: req.revision, nodeId: 'device', expiresAt: new Date(Date.now() + 60_000).toISOString() }
        }
        return serverReply
      },
    })
    const pinned = await pinInstaller(f.root, f.target.executor, f.target.artifactUrls[f.target.executor!.sha256])
    await save({ schema: 1, root: f.root, platform: `${process.platform}-${process.arch}`, target: f.target, executor: { sha256: pinned.sha256, nodeSha256: pinned.nodeSha256 }, phase: 'preparing' })
    await commitInstallationJson(join(f.state, 'client-update.json'), { schema: 2, current: { target: f.target }, reports: [] })
    serverReply = {}
    const resumedDaemon = createDaemon()
    await resumedDaemon.restore()
    await resumedDaemon.heartbeat()
    await resumedDaemon.finishPreparation()
    assert.equal((await readInstallationTransaction(f.root, f.target.id))?.phase, 'prepared')
    await assert.rejects(resumedDaemon.restart(f.target.id), /503 unavailable/)
    assert.equal((await readInstallationTransaction(f.root, f.target.id))?.phase, 'prepared', 'offline authorization must leave prepared intact')
    await resumedDaemon.close()

    const slowBytes = Buffer.from(JSON.stringify({ componentId: 'client-core', version: '1.5.0', files: Object.fromEntries(clientPlatformFiles['client-core'].map(file => [file, Buffer.from('slow-core-payload').toString('base64')])) }))
    const slowRelease = fixtureRelease('client-core', '1.5.0', [], { type: 'platform', hostApi: 'component-v1', sha256: sha256(slowBytes), size: slowBytes.length, clientUpdateProtocol: 1 })
    let releaseHold!: () => void
    const held = new Promise<void>(resolve => { releaseHold = resolve })
    let holdHit!: () => void
    const reachedHold = new Promise<void>(resolve => { holdHit = resolve })
    const holdServer = createServer(async (_req, res) => {
      res.writeHead(200, { 'content-length': slowBytes.length })
      res.write(slowBytes.subarray(0, 32))
      holdHit()
      await held
      res.end(slowBytes.subarray(32))
    })
    await new Promise<void>(resolve => holdServer.listen(0, '127.0.0.1', resolve))
    const holdOrigin = `http://127.0.0.1:${(holdServer.address() as { port: number }).port}`
    try {
      const slowTarget = { ...f.target, id: '6'.repeat(64), revision: 6, releases: [slowRelease], artifactUrls: { [f.target.executor!.sha256]: f.target.artifactUrls[f.target.executor!.sha256]!, [slowRelease.sha256]: `${holdOrigin}/slow-core` } }
      const newerTarget = { ...f.target, id: '7'.repeat(64), revision: 7 }
      serverReply = { target: slowTarget }
      const raceDaemon = createDaemon()
      await raceDaemon.restore()
      await raceDaemon.heartbeat()
      await reachedHold
      serverReply = { target: newerTarget }
      await raceDaemon.heartbeat()
      releaseHold()
      await raceDaemon.finishPreparation()
      assert.equal(raceDaemon.projection()?.target.id, newerTarget.id)
      assert.equal(raceDaemon.projection()?.phase, 'prepared')
      await raceDaemon.close()
    } finally {
      releaseHold?.()
      holdServer.closeAllConnections()
      await new Promise<void>(resolve => holdServer.close(() => resolve()))
    }

    const activeId = '7'.repeat(64)
    const activeRecord = (await readInstallationTransaction(f.root, activeId))!
    await save({ ...activeRecord, phase: 'applying' })
    const rev8 = { ...f.target, id: '8'.repeat(64), revision: 8 }
    const rev9 = { ...f.target, id: '9'.repeat(64), revision: 9 }
    const queuedDaemon = createDaemon()
    await queuedDaemon.restore()
    serverReply = { target: rev8 }; await queuedDaemon.heartbeat()
    serverReply = { target: rev9 }; await queuedDaemon.heartbeat()
    const midQueue = JSON.parse(await readFile(join(f.state, 'client-update.json'), 'utf8'))
    assert.equal(midQueue.current.target.id, activeId)
    assert.equal(midQueue.next.id, rev9.id, 'only the newest queued target may remain in next')
    await queuedDaemon.close()

    await commitInstallationJson(join(f.state, 'client-update.json'), { schema: 2, current: { target: rev9 }, reports: [] })
    await save({ schema: 1, root: f.root, platform: `${process.platform}-${process.arch}`, target: rev9, executor: { sha256: pinned.sha256, nodeSha256: pinned.nodeSha256 }, phase: 'applied' })
    const sentReports: unknown[] = []
    let dropAck = true
    const makeAckDaemon = () => new DaemonUpdates({
      root: f.root, nodeId: 'device', observe: f.telemetry.observe, components: async () => [],
      request: async (_path, input) => {
        const payload = input as { report?: { targetId: string; revision: number; phase: string } }
        if (payload.report) sentReports.push(payload.report)
        if (dropAck) throw new Error('simulated dropped HTTP response')
        return payload.report ? { acknowledged: { targetId: payload.report.targetId, revision: payload.report.revision } } : {}
      },
    })
    const firstAckDaemon = makeAckDaemon()
    await firstAckDaemon.restore()
    await assert.rejects(firstAckDaemon.heartbeat(), /dropped HTTP response/)
    await firstAckDaemon.close()
    assert.equal(sentReports.length, 1)

    dropAck = false
    const restartedAckDaemon = makeAckDaemon()
    await restartedAckDaemon.restore()
    await restartedAckDaemon.heartbeat()
    await restartedAckDaemon.heartbeat()
    await restartedAckDaemon.close()
    assert.equal(sentReports.length, 2, 'accepted report must be sent once after recovery and then retired from outbox')
    const finalJournal = JSON.parse(await readFile(join(f.state, 'client-update.json'), 'utf8'))
    assert.equal(finalJournal.current.resultDisposition, 'accepted')
    assert.deepEqual(finalJournal.reports, [])
  } finally {
    await f.close()
  }
})

caseTest('ClientInstaller verify enforces update channels and stability while allowing slow Core startup', {
  category: 'unit',
  reason: 'Covers broken update channels and late Gateway instability, plus Core becoming ready only after plugin restoration crosses the old 30-second installer deadline.',
}, async () => {
  const root = await temporary(), state = join(root, 'state'), references: NonNullable<InstallationTransaction['baseline']> = []
  for (const componentId of clientPlatformIds) {
    const bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files: Object.fromEntries(clientPlatformFiles[componentId].map(file => [file, Buffer.from('baseline').toString('base64')])) }))
    const reference = { componentId, version: '1.0.0', sha256: sha256(bytes) }
    await stagePlatformComponent(state, reference, bytes); references.push(reference)
  }
  await writePlatformInventory(state, references)
  const transaction = record(root)
  const originalStatus = ClientLifecycle.prototype.status, originalNow = Date.now
  let channelMode: 'ok' | '404' | 'wrong-plan' = '404'
  let lifecycleHealthy = true, gatewayPid = 501, clock = originalNow(), coreReady = true
  let daemonState: {
    status: string
    restarts: number
    restart: { attempts: number; exhausted: boolean }
    processes: Array<{ componentId: string; phase: string; exitCode?: number; signal?: string; error?: string }>
  } = { status: 'running', restarts: 0, restart: { attempts: 0, exhausted: false }, processes: [] }
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url === '/api/recovery/client-update/status') {
      if (channelMode === '404') { response.writeHead(404).end('{}'); return }
      response.end(JSON.stringify({ updates: { planId: channelMode === 'wrong-plan' ? 'f'.repeat(64) : transaction.target.id } }))
      return
    }
    if (request.url === '/api/state') {
      response.end(JSON.stringify(daemonState))
      return
    }
    if (!coreReady) { response.writeHead(503).end('{}'); return }
    response.end(JSON.stringify({ components: [{ id: 'client-core', version: '1.0.0', health: 'healthy' }] }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  ClientLifecycle.prototype.status = (async () => {
    clock += 16_000
    return { healthy: lifecycleHealthy, health: { gatewayPid } }
  }) as never
  Date.now = () => new Error().stack?.includes('installation.ts') ? clock : originalNow()
  const installer = new ClientInstaller(root) as unknown as {
    bound(): Promise<unknown>
    verify(record: InstallationTransaction, platforms: typeof references, plugins: [], restoring?: boolean): Promise<void>
  }
  installer.bound = async () => ({
    installation: { profile: 'test', root, binding: { platform: process.platform, scope: 'user' }, ports: {} },
    environment: { ICODE_DAEMON_PORT: port, ICODE_CORE_PORT: port, ICODE_LOCAL_CREDENTIAL: 'local' },
  })
  try {
    clock = originalNow(); channelMode = '404'
    await assert.rejects(installer.verify(transaction, references, []), /local update channel is not ready/)
    clock = originalNow(); channelMode = 'wrong-plan'
    await assert.rejects(installer.verify(transaction, references, []), /local update channel is not ready/)

    channelMode = 'ok'; clock = originalNow(); gatewayPid = 501; lifecycleHealthy = true
    let polls = 0
    ClientLifecycle.prototype.status = (async () => {
      polls++
      clock += polls === 1 ? 0 : polls === 2 ? 1200 : 35_000
      if (polls >= 2) { gatewayPid = 502; lifecycleHealthy = false }
      return { healthy: lifecycleHealthy, health: { gatewayPid } }
    }) as never
    await assert.rejects(installer.verify(transaction, references, []), /installed Daemon\/Gateway is not healthy/)

    clock = originalNow(); gatewayPid = 501; lifecycleHealthy = true; polls = 0
    ClientLifecycle.prototype.status = (async () => {
      polls++
      if (polls === 2) { clock += 2100; gatewayPid = 502; lifecycleHealthy = true }
      else if (polls === 3) { clock += 500; lifecycleHealthy = false }
      else if (polls >= 4) { clock += 35_000; lifecycleHealthy = false }
      return { healthy: lifecycleHealthy, health: { gatewayPid } }
    }) as never
    await assert.rejects(installer.verify(transaction, references, []), /installed Daemon\/Gateway is not healthy/)

    channelMode = 'ok'; clock = originalNow(); gatewayPid = 501; lifecycleHealthy = true; polls = 0; coreReady = false
    daemonState = { status: 'stopped', restarts: 0, restart: { attempts: 0, exhausted: false }, processes: [] }
    ClientLifecycle.prototype.status = (async () => {
      polls++
      clock += 16_000
      if (polls >= 3) { coreReady = true; daemonState = { status: 'running', restarts: 0, restart: { attempts: 0, exhausted: false }, processes: [] } }
      return { healthy: lifecycleHealthy, health: { gatewayPid } }
    }) as never
    await installer.verify(transaction, references, [])
    assert.equal(polls, 4, 'late readiness still requires a subsequent stable poll')

    channelMode = 'ok'; clock = originalNow(); gatewayPid = 501; lifecycleHealthy = true; polls = 0; coreReady = false
    daemonState = {
      status: 'stopped',
      restarts: 1,
      restart: { attempts: 1, exhausted: false },
      processes: [{ componentId: 'client-core', phase: 'exited', signal: 'SIGKILL', error: 'client-core exited (SIGKILL)' }],
    }
    ClientLifecycle.prototype.status = (async () => {
      polls++
      clock += 200
      return { healthy: lifecycleHealthy, health: { gatewayPid } }
    }) as never
    await assert.rejects(installer.verify(transaction, references, []), /candidate Core exited before readiness \(client-core exited \(SIGKILL\)\)/)
    assert.equal(polls, 1, 'exited candidate Core must abort verification on the first observed poll')

    clock = originalNow(); polls = 0; coreReady = false
    daemonState = { status: 'stopped', restarts: 1, restart: { attempts: 1, exhausted: false }, processes: [] }
    ClientLifecycle.prototype.status = (async () => {
      polls++
      clock += 200
      if (polls >= 2) {
        daemonState = {
          status: 'stopped',
          restarts: 10,
          restart: { attempts: 10, exhausted: true },
          processes: [{ componentId: 'client-core', phase: 'exited', exitCode: 1, error: 'client-core exited (1)' }],
        }
      }
      return { healthy: lifecycleHealthy, health: { gatewayPid } }
    }) as never
    await assert.rejects(installer.verify(transaction, references, [], true), /restored Core exhausted its restart budget before readiness \(client-core exited \(1\)\)/)
    assert.equal(polls, 2, 'restoring verification must keep waiting while retries remain and abort once exhausted')
  } finally {
    Date.now = originalNow
    ClientLifecycle.prototype.status = originalStatus
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('full repair yield archives corrupt owner journals into damaged-journals', {
  category: 'unit',
  reason: 'Downward-delegated branch from container scenario 05-installer-journal-corrupt across all client platforms.',
}, async () => {
  const root = await temporary()
  try {
    const damagedId = 'a'.repeat(64)
    await commitInstallationJson(join(root, 'installation/owner.json'), { id: damagedId })
    await mkdir(installationDirectory(root, damagedId), { recursive: true })
    await writeFile(join(installationDirectory(root, damagedId), 'record.json'), '{broken-installer-journal')
    const yieldResult = await (new ClientInstaller(root) as unknown as { yieldToFullRepair(id?: string): Promise<{ damaged?: boolean }> }).yieldToFullRepair('b'.repeat(64))
    assert.equal(yieldResult.damaged, true)
    const damagedArchives = await readdir(join(root, 'installation/damaged-journals'))
    assert.equal(damagedArchives.length, 1)
    assert.equal(await readFile(join(root, 'installation/damaged-journals', damagedArchives[0]!, 'record.json'), 'utf8'), '{broken-installer-journal')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

if (process.platform !== 'win32') caseTest('POSIX full installation recovery restores interrupted app and runtime switches, preserves stopped service state, requires repair on missing baseline and keeps user state after failed first install', {
  category: 'unit',
  reason: 'Downward-delegated POSIX recovery branches from container scenarios 02-first-install-retry, 07-rollback-interruption, 07-stopped-full-rollback, 07-full-baseline-missing, 07-missing-app-recovery and 07-missing-runtime-recovery.',
}, async () => {
  const { chmod } = await import('node:fs/promises')
  const root = await temporary(), shimDir = join(root, 'shim-bin'), systemctlLog = join(root, 'systemctl.log')
  const previousPath = process.env.PATH
  try {
    await mkdir(shimDir, { recursive: true })
    await writeFile(join(shimDir, 'systemctl'), `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(systemctlLog)}
case "$*" in
  *"--property=ActiveState --value"*) printf 'inactive\\n' ;;
  *"--property=UnitFileState --value"*) printf 'disabled\\n' ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 })
    await chmod(join(shimDir, 'systemctl'), 0o755)
    process.env.PATH = `${shimDir}${delimiter}${previousPath ?? ''}`

    const state = join(root, 'state')
    const references = []
    for (const componentId of clientPlatformIds) {
      const bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files: Object.fromEntries(clientPlatformFiles[componentId].map(file => [file, Buffer.from('v1').toString('base64')])) }))
      const reference = { componentId, version: '1.0.0', sha256: sha256(bytes) }
      await stagePlatformComponent(state, reference, bytes); references.push(reference)
    }
    await writePlatformInventory(state, references)
    const pinned = await pinInstaller(root)
    const releases = clientPlatformIds.map(componentId => ({
      ...fixtureRelease(componentId, '2.0.0', [], { type: 'platform', hostApi: 'component-v1', sha256: componentId === 'client-installer' ? pinned.sha256 : sha256(Buffer.from(componentId)), size: 1, clientUpdateProtocol: 1 }),
      artifact: 'https://artifacts.invalid/' + componentId,
    }))
    const transport = { fileName: 'transport', url: 'https://artifacts.invalid/transport', size: 1, sha256: 'a'.repeat(64) }
    const binding = { schemaVersion: 1 as const, root, profile: 'test' as const, instance: 'unit-recovery-fixture', platform: process.platform as 'linux' | 'darwin', scope: 'user' as const, owner: await currentInstallationOwner(), serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin/icode-teams-unit-recovery-fixture') }
    const content = { schemaVersion: 2 as const, environment: 'test' as const, platform: `${process.platform}-${process.arch}` as ClientBootstrapPlan['platform'], version: '2.0.0', catalogRevision: 'fixture', artifacts: releases.map(releaseInstallArtifact), transport: { app: transport, node: { ...transport, version: process.versions.node } } }
    const plan = { ...content, planId: sha256(Buffer.from(JSON.stringify(content))) }
    const makeBootstrapRecord = (idChar: string, extra: Partial<InstallationTransaction>): InstallationTransaction => ({
      schema: 1, root, platform: `${process.platform}-${process.arch}`,
      target: { id: idChar.repeat(64), revision: 1, nodeId: 'local-bootstrap', releases, executor: releases.find(r => r.componentId === 'client-installer'), artifactUrls: Object.fromEntries(releases.map(r => [r.sha256, r.artifact])) },
      executor: { sha256: pinned.sha256, nodeSha256: pinned.nodeSha256 },
      phase: 'applying',
      bootstrap: { plan, server: 'https://control.invalid', binding },
      ...extra,
    })

    for (const [missingDir, idChar, initialPhase] of [['app', 'c', 'applying'], ['runtime', 'd', 'rolling-back']] as const) {
      const tx = makeBootstrapRecord(idChar, { phase: initialPhase, baseline: references, fullBaseline: { programs: ['app', 'runtime'], switching: true } })
      const txDir = installationDirectory(root, tx.target.id), previous = join(txDir, 'previous')
      await mkdir(join(previous, 'app'), { recursive: true }); await writeFile(join(previous, 'app/marker.txt'), 'original-app')
      await mkdir(join(previous, 'runtime'), { recursive: true }); await writeFile(join(previous, 'runtime/marker.txt'), 'original-runtime')
      await mkdir(join(previous, 'management'), { recursive: true })
      await writeFile(join(previous, 'management/transaction.json'), JSON.stringify({ schemaVersion: 1, binding, assets: [] }))
      await writeFile(join(previous, 'services.json'), JSON.stringify([{ name: 'daemon', active: false, enabled: false }, { name: 'gateway', active: false, enabled: false }]))
      await mkdir(join(root, 'app'), { recursive: true }); await writeFile(join(root, 'app/marker.txt'), 'candidate-app')
      await mkdir(join(root, 'runtime'), { recursive: true }); await writeFile(join(root, 'runtime/marker.txt'), 'candidate-runtime')
      await rm(join(root, missingDir), { recursive: true, force: true })
      await writeFile(systemctlLog, '')
      await commitInstallationJson(join(root, 'installation/owner.json'), { id: tx.target.id })
      await save(tx)
      const recovered = await new ClientInstaller(root).recover(tx.target.id)
      assert.equal(recovered.phase, 'rolled-back')
      assert.equal(await readFile(join(root, 'app/marker.txt'), 'utf8'), 'original-app')
      assert.equal(await readFile(join(root, 'runtime/marker.txt'), 'utf8'), 'original-runtime')
      if (process.platform === 'linux') {
        const systemctlCalls = await readFile(systemctlLog, 'utf8')
        assert.equal(systemctlCalls.includes('daemon-reload'), true)
        assert.equal(systemctlCalls.includes(' start '), false, 'rollback must keep previously stopped services inactive')
      }
    }

    const linuxPrev = join(root, 'linux-systemd-previous')
    const linuxBinding = { ...binding, platform: 'linux' as const, owner: String(process.getuid!()) }
    await mkdir(join(linuxPrev, 'management'), { recursive: true })
    await writeFile(join(linuxPrev, 'management/transaction.json'), JSON.stringify({ schemaVersion: 1, binding: linuxBinding, assets: [] }))
    await writeFile(join(linuxPrev, 'services.json'), JSON.stringify([{ name: 'daemon', active: false, enabled: false }, { name: 'gateway', active: false, enabled: false }]))
    await writeFile(systemctlLog, '')
    const restoredActive = await restoreFullInstallationAssets(linuxBinding, linuxPrev)
    assert.equal(restoredActive, false)
    const linuxSystemctlCalls = await readFile(systemctlLog, 'utf8')
    assert.equal(linuxSystemctlCalls.includes('daemon-reload'), true, 'Linux asset restoration must reload systemd units')
    assert.equal(linuxSystemctlCalls.includes(' start '), false, 'rollback must keep previously stopped services inactive')

    const missingBaselineTx = makeBootstrapRecord('e', { phase: 'verifying', baseline: references, fullBaseline: { programs: ['app'], switching: false } })
    await commitInstallationJson(join(root, 'installation/owner.json'), { id: missingBaselineTx.target.id })
    await save(missingBaselineTx)
    await assert.rejects(new ClientInstaller(root).recover(missingBaselineTx.target.id), /requires explicit repair/)
    const repairReq = await readInstallationTransaction(root, missingBaselineTx.target.id)
    assert.equal(repairReq?.phase, 'repair-required')
    assert.match(repairReq?.recoveryError ?? '', /asset baseline is missing/)
    await rm(join(root, 'installation/owner.json'), { force: true })

    await writeFile(join(state, 'first-attempt-data.json'), '{"preserved":true}')
    const firstInstallTx = makeBootstrapRecord('f', { phase: 'verifying', baseline: [] })
    const firstPrev = join(installationDirectory(root, firstInstallTx.target.id), 'previous')
    await mkdir(join(firstPrev, 'management'), { recursive: true })
    await writeFile(join(firstPrev, 'management/transaction.json'), JSON.stringify({ schemaVersion: 1, binding, assets: [] }))
    await writeFile(join(firstPrev, 'services.json'), JSON.stringify([]))
    await commitInstallationJson(join(root, 'installation/owner.json'), { id: firstInstallTx.target.id })
    await save(firstInstallTx)
    const firstFailed = await new ClientInstaller(root).recover(firstInstallTx.target.id)
    assert.equal(firstFailed.phase, 'failed')
    assert.deepEqual(JSON.parse(await readFile(join(state, 'first-attempt-data.json'), 'utf8')), { preserved: true })
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('node installer jobs enforce exclusive locks, read-only probing and failure propagation', {
  category: 'unit',
  reason: 'Exercises node-installer-job lock probing, cross-job mutual exclusion, idempotent relaunch and nonzero exit reporting with a minimal Node child.',
}, async () => {
  const { chmod, lstat } = await import('node:fs/promises')
  const { setTimeout: delay } = await import('node:timers/promises')
  const { assertNoOtherNodeInstallerJob, launchNodeInstallerJob, nodeInstallerJobActive } = await import('../../../../client/installation/src/node-installer-job.js')
  const root = await temporary()
  const firstId = '1'.repeat(64)
  const secondId = '2'.repeat(64)
  const failingId = '3'.repeat(64)
  const releaseFile = join(root, 'release-job')
  try {
    await assert.rejects(nodeInstallerJobActive(root, 'not-a-sha256'), /invalid local installer job ID/)
    assert.equal(await nodeInstallerJobActive(root, firstId), false)
    await assert.rejects(lstat(join(root, 'installation/jobs', `${firstId}.lock`)), { code: 'ENOENT' })

    if (process.platform !== 'win32') {
      const envFile = join(root, 'job-env.json')
      const waitScript = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(envFile)}, JSON.stringify({ pin: process.env.ICODE_INSTALLER_SHA256 ?? null, job: process.env.ICODE_NODE_INSTALLER_JOB ?? null, lockHelper: process.env.ICODE_FILE_LOCK_HELPER ?? null })); const end = Date.now() + 15000; const tick = () => { if (fs.existsSync(${JSON.stringify(releaseFile)}) || Date.now() > end) process.exit(0); setTimeout(tick, 25); }; tick();`
      let prepared = 0
      const previousPin = process.env.ICODE_INSTALLER_SHA256
      const previousLockHelper = process.env.ICODE_FILE_LOCK_HELPER
      process.env.ICODE_INSTALLER_SHA256 = 'f'.repeat(64)
      process.env.ICODE_FILE_LOCK_HELPER = '/old-executor/deploy/win32-x64/control-pipe.exe'
      try {
        await launchNodeInstallerJob(root, firstId, process.execPath, ['-e', waitScript], async () => { prepared++ })
      } finally {
        if (previousPin === undefined) delete process.env.ICODE_INSTALLER_SHA256
        else process.env.ICODE_INSTALLER_SHA256 = previousPin
        if (previousLockHelper === undefined) delete process.env.ICODE_FILE_LOCK_HELPER
        else process.env.ICODE_FILE_LOCK_HELPER = previousLockHelper
      }
      assert.equal(prepared, 1)
      assert.equal(await nodeInstallerJobActive(root, firstId), true)
      const deadlineEnv = Date.now() + 5_000
      while (true) {
        try {
          assert.deepEqual(JSON.parse(await readFile(envFile, 'utf8')), { pin: null, job: '1', lockHelper: null })
          break
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || Date.now() >= deadlineEnv) throw error
          await delay(25)
        }
      }
      await launchNodeInstallerJob(root, firstId, process.execPath, ['-e', waitScript], async () => { prepared++ })
      assert.equal(prepared, 1, 're-launching an already active job must be idempotent')
      await assert.rejects(assertNoOtherNodeInstallerJob(root, secondId), /another local installer job is still running/)
      await assert.rejects(launchNodeInstallerJob(root, secondId, process.execPath, ['-e', 'process.exit(0)']), /another local installer job is still running/)

      await writeFile(releaseFile, 'go')
      const deadline = Date.now() + 5_000
      while (await nodeInstallerJobActive(root, firstId)) {
        if (Date.now() >= deadline) throw new Error('node installer job did not release its lock')
        await delay(30)
      }
      await assert.doesNotReject(assertNoOtherNodeInstallerJob(root, secondId))

      await assert.rejects(
        launchNodeInstallerJob(root, failingId, process.execPath, ['-e', 'process.exit(0)'], async () => {
          throw new Error('prepare failed before lock')
        }),
        /prepare failed before lock/,
      )
      await assert.rejects(lstat(join(root, 'installation/jobs', `${failingId}.lock`)), { code: 'ENOENT' })

      const lockPath = join(root, 'installation/jobs', `${firstId}.lock`)
      await chmod(lockPath, 0o644)
      await assert.rejects(nodeInstallerJobActive(root, firstId), /invalid local installer job lock/)
    }
  } finally {
    await writeFile(releaseFile, 'cleanup').catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('client-update-cli resume-before-cli exits cleanly when idle and rejects repair-required state', {
  category: 'unit',
  reason: 'Exercises the real client-update-cli resume-before-cli entrypoint for idle installations and unresolved repair-required journals without launching OS services.',
}, async () => {
  const root = await temporary()
  const cliEntry = join(process.cwd(), 'framework/client/installation/src/client-update-cli.ts')
  try {
    const idle = await promisify(execFile)(process.execPath, ['--import', 'tsx', cliEntry, 'resume-before-cli', root], { timeout: 15_000 })
    assert.equal(idle.stdout, '')

    const owner = await currentInstallationOwner()
    await mkdir(join(root, 'state'), { recursive: true })
    await writeFile(join(root, 'state/client.env'), `ICODE_PROFILE=test\nICODE_INSTALL_ROOT=${root}\nICODE_CORE_PORT=46831\nICODE_DAEMON_PORT=46832\nICODE_UI_PORT=46833\n`)
    await writeFile(join(root, 'state/client-management.json'), JSON.stringify({
      schemaVersion: 1,
      root,
      profile: 'test',
      platform: process.platform,
      scope: process.platform === 'linux' && owner === '0' ? 'system' : 'user',
      serviceManager: 'node',
      owner,
      serviceDirectory: root,
      commandPath: join(root, 'bin/teams'),
    }))
    const damaged: InstallationTransaction = {
      ...record(root),
      phase: 'repair-required',
      recoveryError: 'manual reinstall required after interrupted switch',
    }
    await save(damaged)
    await commitInstallationJson(join(root, 'installation/owner.json'), { id: damaged.target.id })
    await assert.rejects(
      promisify(execFile)(process.execPath, ['--import', 'tsx', cliEntry, 'resume-before-cli', root], { timeout: 15_000 }),
      /manual reinstall required after interrupted switch/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('source-level installer fault injection bundles minified ESM for every Windows and macOS fault mode and rejects missing or duplicate anchors', {
  category: 'unit',
  reason: 'Verifies the shared esbuild source-level fault injection helper used by Windows/macOS install E2E fixtures against minified production bundle options, without requiring native Windows or macOS hosts.',
}, async () => {
  const root = await temporary()
  const expectedMarkers: Record<InstallerFaultMode, readonly string[]> = {
    'windows-activation': ['native-fixture-selected-failure'],
    'windows-after-start': ['native-fixture-selected-failure'],
    'windows-recovery': ['native-fixture-selected-failure', 'logs/fixture-recovery-interrupted', 'native-fixture-rollback-interruption'],
    'windows-interrupt': ['logs/fixture-migration-interrupted', 'cutover', 'SIGKILL'],
    'macos-readiness': ['macOS fixture rejected the running Node candidate'],
    'macos-cutover': ['logs/fixture-migration-interrupted', 'SIGKILL'],
  }
  try {
    await writeFile(join(root, 'package.json'), '{"type":"module"}\n')
    const idleRoot = join(root, 'idle-root')
    await mkdir(idleRoot, { recursive: true })

    for (const mode of INSTALLER_FAULT_MODES) {
      const bundle = await buildFaultInjectedClientUpdate(mode, `1.0.0-${mode}`)
      const text = bundle.toString('utf8')
      assert.ok(text.includes('createRequire(import.meta.url)'), `${mode}: expected production ESM banner`)
      for (const marker of expectedMarkers[mode]) {
        assert.ok(text.includes(marker), `${mode}: missing expected fault marker ${marker}`)
      }
      assert.equal(
        text.includes('await activateFullInstallationAssets(binding, previous, migrateServiceManager);'),
        false,
        `${mode}: bundle must stay minified with local identifiers mangled`,
      )
      if (mode === 'macos-cutover') {
        const applyFullMatch = /async applyFullOwned\(([A-Za-z_$][\w$]*)\)\{/.exec(text)
        assert.ok(applyFullMatch, 'macos-cutover: expected minified applyFullOwned signature with keepNames')
        const recordParam = applyFullMatch[1]!
        assert.ok(
          text.includes(`${recordParam}.target.id`),
          `macos-cutover: expected record.target.id to compile against minified parameter ${recordParam}`,
        )
      }

      const bundlePath = join(root, `${mode}.js`)
      await writeFile(bundlePath, bundle)
      await promisify(execFile)(process.execPath, ['--check', bundlePath], { timeout: 15_000 })
      const run = await promisify(execFile)(process.execPath, [bundlePath, 'resume-before-cli', idleRoot], { timeout: 15_000 })
      assert.equal(run.stdout, '', `${mode}: minified bundle should run idle resume-before-cli cleanly`)
    }

    assert.throws(
      () => injectInstallerSourceFaults('const x = 1\n', [{ label: 'missing', anchor: 'doesNotExist()', injection: 'throw new Error("x")' }]),
      /anchor not found \(missing\)/,
    )
    assert.throws(
      () => injectInstallerSourceFaults('dup()\ndup()\n', [{ label: 'duplicate', anchor: 'dup()', injection: 'throw new Error("x")' }]),
      /matched 2 times \(duplicate\)/,
    )
    await assert.rejects(
      buildFaultInjectedClientUpdate([{ label: 'missing-real', anchor: 'nonExistentInstallerStatement()', injection: 'throw new Error("x")' }], '1.0.0-invalid'),
      /anchor not found \(missing-real\)/,
    )
    await assert.rejects(
      buildFaultInjectedClientUpdate([{ label: 'duplicate-real', anchor: 'await this.save(record)', injection: 'throw new Error("x")' }], '1.0.0-duplicate'),
      /matched \d+ times \(duplicate-real\)/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('releaseOwner synchronizes owner.json removal under intent lock and preserves a newer owner', {
  category: 'unit',
  reason: 'Verifies releaseOwner acquires withInstallationIntent before detaching owner.json so concurrent intent handoffs cannot lose a newer owner and removal leaves no temporary siblings.',
}, async () => {
  const root = await temporary()
  try {
    const binding = {
      schemaVersion: 1 as const,
      root,
      platform: process.platform as 'linux' | 'darwin' | 'win32',
      profile: 'test' as const,
      scope: 'user' as const,
      owner: process.platform === 'win32' ? 'S-1-5-21-1-1-1-1000' : '0',
      serviceDirectory: join(root, 'services'),
      commandPath: join(root, 'bin/teams'),
      serviceManager: 'node' as const,
    }
    await commitInstallationJson(join(root, 'state/client-management.json'), binding)

    const first = { ...record(root), phase: 'applied' as const }
    await save(first)
    await commitInstallationJson(join(root, 'installation/owner.json'), { id: first.target.id })
    const installer = new ClientInstaller(root) as unknown as { releaseOwner(value: InstallationTransaction): Promise<void> }
    await installer.releaseOwner(first)
    assert.equal(await readInstallationOwner(root), undefined)
    const entriesAfterRemove = await readdir(join(root, 'installation'))
    assert.equal(entriesAfterRemove.some(name => name.includes('owner.json')), false, `unexpected owner artifacts: ${entriesAfterRemove.join(', ')}`)

    const older = { ...record(root), target: { ...target(), id: '1'.repeat(64) }, phase: 'applied' as const }
    const newer = { ...record(root), target: { ...target(), id: '2'.repeat(64) }, phase: 'applying' as const }
    await save(older)
    await save(newer)
    await commitInstallationJson(join(root, 'installation/owner.json'), { id: older.target.id })

    let lockAcquired!: () => void
    let releaseLock!: () => void
    const acquired = new Promise<void>(resolve => { lockAcquired = resolve })
    const hold = new Promise<void>(resolve => { releaseLock = resolve })
    const handoff = withInstallationIntent(root, async () => {
      lockAcquired()
      await hold
      await commitInstallationJson(join(root, 'installation/owner.json'), { id: newer.target.id })
    })
    await acquired

    let released = false
    const releasing = installer.releaseOwner(older).then(() => { released = true })
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(released, false, 'releaseOwner must wait for withInstallationIntent before modifying owner.json')
    releaseLock()
    await Promise.all([handoff, releasing])

    assert.equal((await readInstallationOwner(root))?.target.id, newer.target.id)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('readInstallationOwner converges on transient win32 EPERM while failing explicitly on persistent EPERM, corrupt JSON and non-Windows EPERM', {
  category: 'unit',
  reason: 'Verifies the exact Windows NTFS STATUS_DELETE_PENDING boundary for owner.json: transient win32 EPERM retries within budget to either ENOENT or valid owner, whereas persistent EPERM, corrupt JSON, and non-Windows EPERM fail explicitly without masking.',
}, async () => {
  const root = await temporary()
  const errno = (code: string, message: string) => Object.assign(new Error(message), { code })
  try {
    const tx = { ...record(root), phase: 'applying' as const }
    await save(tx)
    const ownerPath = join(root, 'installation', 'owner.json')

    let deletingAttempts = 0
    const afterDelete = await readInstallationOwner(root, {
      platform: 'win32',
      timeoutMs: 200,
      delayMs: 5,
      readFile: async () => {
        deletingAttempts++
        if (deletingAttempts <= 2) throw errno('EPERM', 'EPERM: operation not permitted, open owner.json')
        throw errno('ENOENT', 'ENOENT: no such file or directory')
      },
    })
    assert.equal(afterDelete, undefined)
    assert.equal(deletingAttempts, 3)

    let transientReadAttempts = 0
    const recovered = await readInstallationOwner(root, {
      platform: 'win32',
      timeoutMs: 200,
      delayMs: 5,
      readFile: async () => {
        transientReadAttempts++
        if (transientReadAttempts === 1) throw errno('EPERM', 'EPERM: transient lock')
        return JSON.stringify({ id: tx.target.id })
      },
    })
    assert.equal(recovered?.target.id, tx.target.id)
    assert.equal(transientReadAttempts, 2)

    let persistentAttempts = 0
    await assert.rejects(
      readInstallationOwner(root, {
        platform: 'win32',
        timeoutMs: 35,
        delayMs: 10,
        readFile: async () => {
          persistentAttempts++
          throw errno('EPERM', 'EPERM: persistent ACL denial')
        },
      }),
      (error: NodeJS.ErrnoException) => error.code === 'EPERM' && /persistent ACL denial/.test(error.message),
    )
    assert.ok(persistentAttempts >= 2)

    let linuxAttempts = 0
    await assert.rejects(
      readInstallationOwner(root, {
        platform: 'linux',
        timeoutMs: 200,
        delayMs: 5,
        readFile: async () => {
          linuxAttempts++
          throw errno('EPERM', 'EPERM: posix error')
        },
      }),
      (error: NodeJS.ErrnoException) => error.code === 'EPERM',
    )
    assert.equal(linuxAttempts, 1)

    await writeFile(ownerPath, '{corrupt-owner-json')
    await assert.rejects(
      readInstallationOwner(root, { platform: 'win32', timeoutMs: 200, delayMs: 5 }),
      error => error instanceof InvalidInstallationJournalError,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('ClientInstaller switches Node supervisor on upgrade, retains supervisorBaseline while unfinished, and restores it on rollback', {
  category: 'unit',
  reason: 'Exercises supervisor switching, shutdown handoff, journal validation, executor retention and full rollback restoration against real pinned executors and sockets without launching packaged services.',
}, async () => {
  const { createServer: createNetServer } = await import('node:net')
  const { dirname } = await import('node:path')
  const { acquireFileLock } = await import('../../../../shared/file-lock/file-lock.js')
  const root = await temporary(), state = join(root, 'state')
  const owner = process.platform === 'win32' ? 'S-1-5-21-1-1-1-1000' : String(process.getuid!())
  const binding = {
    schemaVersion: 1 as const,
    root,
    platform: process.platform as 'linux' | 'darwin' | 'win32',
    profile: 'test' as const,
    scope: (process.platform === 'linux' && owner === '0' ? 'system' : 'user') as 'user' | 'system',
    serviceManager: 'node' as const,
    owner,
    serviceDirectory: join(root, 'services'),
    commandPath: join(root, 'bin/teams'),
  }
  const runnerFile = process.platform === 'win32'
    ? 'deploy/windows-managed-service.ps1'
    : process.platform === 'darwin'
      ? darwinRunnerBinary()
      : linuxRunnerBinary()
  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node'

  const materializeExecutor = async (tag: string, includeSupervisor = true): Promise<SupervisorProgram> => {
    const files: Record<string, string> = {
      'deploy/client-update.js': Buffer.from(`// update ${tag}`).toString('base64'),
      ...(includeSupervisor ? {
        'deploy/user-supervisor.js': Buffer.from(`// supervisor ${tag}`).toString('base64'),
        [runnerFile]: Buffer.from(`// runner ${tag}`).toString('base64'),
      } : {}),
    }
    const artifact = Buffer.from(JSON.stringify({ componentId: 'client-installer', version: tag, files }))
    const nodeBytes = Buffer.from(`node-binary-${tag}`)
    const program = { sha256: sha256(artifact), nodeSha256: sha256(nodeBytes) }
    const dir = executorDirectory(root, program)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'artifact.json'), artifact)
    await writeFile(join(dir, nodeName), nodeBytes)
    for (const [name, encoded] of Object.entries(files)) {
      const targetPath = join(dir, name)
      await mkdir(dirname(targetPath), { recursive: true })
      await writeFile(targetPath, Buffer.from(encoded, 'base64'))
    }
    return program
  }

  let socketDir: string | undefined
  try {
    await mkdir(state, { recursive: true })
    await writeFile(join(state, 'client.env'), `ICODE_INSTALL_ROOT=${root}\nICODE_PROFILE=test\nICODE_NODE_ID=device\nICODE_NODE_CREDENTIAL=secret\nICODE_SERVER_URL=http://127.0.0.1:1\nICODE_DAEMON_PORT=58932\nICODE_UI_PORT=58933\nICODE_CORE_PORT=58931\n`)
    await commitInstallationJson(join(state, 'client-management.json'), binding)
    const oldProgram = await materializeExecutor('1.0.44')
    const newProgram = await materializeExecutor('1.0.61')
    const retiredProgram = await materializeExecutor('1.0.30')
    const incompleteProgram = await materializeExecutor('1.0.62-bad', false)
    await setSupervisorProgram(binding, oldProgram)

    const installer = new ClientInstaller(root) as unknown as {
      switchSupervisorProgram(b: typeof binding, target: SupervisorProgram): Promise<void>
    }
    const launcherFile = join(supervisorDirectory(root), process.platform === 'win32' ? 'launch.ps1' : 'launch.sh')

    const startStubSupervisor = async () => {
      if (process.platform === 'win32') return { shutdowns: () => 0, close: async () => {} }
      const socketPath = (await supervisorSocket(binding, true))!
      socketDir = dirname(socketPath)
      const releaseLock = await acquireFileLock(join(supervisorDirectory(root), 'manager.lock'))
      let lockReleased = false
      let shutdownCount = 0
      const server = createNetServer(socket => {
        const chunks: Buffer[] = []
        socket.on('data', chunk => chunks.push(chunk))
        socket.on('end', () => {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { action?: string }
          if (payload.action === 'shutdown') {
            shutdownCount++
            socket.end(JSON.stringify({ result: true }))
            server.close(() => {
              if (!lockReleased) { lockReleased = true; void releaseLock() }
            })
            return
          }
          socket.end(JSON.stringify({ result: true }))
        })
      })
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(socketPath, () => resolve())
      })
      return {
        shutdowns: () => shutdownCount,
        close: async () => {
          await new Promise<void>(resolve => server.close(() => resolve()))
          if (!lockReleased) { lockReleased = true; await releaseLock() }
        },
      }
    }

    const oldStub = await startStubSupervisor()
    try {
      await installer.switchSupervisorProgram(binding, newProgram)
      if (process.platform !== 'win32') assert.equal(oldStub.shutdowns(), 1)
    } finally { await oldStub.close() }
    assert.deepEqual(await readSupervisorProgram(root), newProgram)
    assert.ok((await readFile(launcherFile, 'utf8')).includes(newProgram.sha256))

    const sameStub = await startStubSupervisor()
    try {
      await installer.switchSupervisorProgram(binding, newProgram)
      if (process.platform !== 'win32') assert.equal(sameStub.shutdowns(), 0)
    } finally { await sameStub.close() }

    await assert.rejects(
      installer.switchSupervisorProgram(binding, incompleteProgram),
      error => error instanceof Error && (/does not contain the Node service manager/.test(error.message) || (error as NodeJS.ErrnoException).code === 'ENOENT'),
    )
    assert.deepEqual(await readSupervisorProgram(root), newProgram)

    const pendingTx: InstallationTransaction = {
      ...record(root),
      target: { ...target(), id: 'a'.repeat(64) },
      executor: newProgram,
      supervisorBaseline: oldProgram,
      phase: 'verifying',
    }
    await save(pendingTx)
    assert.deepEqual((await readInstallationTransaction(root, pendingTx.target.id))?.supervisorBaseline, oldProgram)

    await retireInstallationPayloads(root, pendingTx)
    assert.ok(await readFile(join(executorDirectory(root, newProgram), 'artifact.json')))
    assert.ok(await readFile(join(executorDirectory(root, oldProgram), 'artifact.json')), 'unfinished supervisorBaseline executor must be retained for rollback')
    await assert.rejects(readFile(join(executorDirectory(root, retiredProgram), 'artifact.json')), { code: 'ENOENT' })

    const invalidBaselineId = '9'.repeat(64)
    await commitInstallationJson(join(installationDirectory(root, invalidBaselineId), 'record.json'), {
      ...pendingTx,
      target: { ...pendingTx.target, id: invalidBaselineId },
      supervisorBaseline: { sha256: 'short', nodeSha256: 'bad' },
    })
    await assert.rejects(readInstallationTransaction(root, invalidBaselineId), error => error instanceof InvalidInstallationJournalError)
    await rm(installationDirectory(root, invalidBaselineId), { recursive: true, force: true })

    const references = []
    const releases = []
    for (const componentId of clientPlatformIds) {
      const bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files: Object.fromEntries(clientPlatformFiles[componentId].map(file => [file, Buffer.from('v1').toString('base64')])) }))
      const reference = { componentId, version: '1.0.0', sha256: sha256(bytes) }
      await stagePlatformComponent(state, reference, bytes)
      references.push(reference)
      releases.push({ ...fixtureRelease(componentId, '1.0.0', [], { type: 'platform', hostApi: 'component-v1', sha256: reference.sha256, size: bytes.length }), artifact: `https://artifacts.invalid/${componentId}` })
    }
    await writePlatformInventory(state, references)
    const installerArtifact = await readFile(join(executorDirectory(root, newProgram), 'artifact.json'))
    const installerRelease = {
      ...fixtureRelease('client-installer', '1.0.61', [], { type: 'platform', hostApi: 'component-v1', sha256: newProgram.sha256, size: installerArtifact.length }),
      artifact: 'https://artifacts.invalid/client-installer',
    }
    const allReleases = [...releases.filter(item => item.componentId !== 'client-installer'), installerRelease]
    const transport = { fileName: 'transport', url: 'https://artifacts.invalid/transport', size: 1, sha256: 'a'.repeat(64) }
    const content = {
      schemaVersion: 2 as const,
      catalogRevision: '1',
      transport: { app: transport, node: { ...transport, version: process.versions.node } },
      environment: 'test' as const,
      platform: `${process.platform}-${process.arch}` as ClientBootstrapPlan['platform'],
      version: '1.0.61',
      artifacts: allReleases.map(item => releaseInstallArtifact(item)),
    }
    const plan = { ...content, planId: sha256(Buffer.from(JSON.stringify(content))) }
    const rollbackTx: InstallationTransaction = {
      schema: 1,
      root,
      platform: `${process.platform}-${process.arch}`,
      target: {
        id: '7'.repeat(64),
        revision: 1,
        nodeId: 'local-bootstrap',
        releases: allReleases,
        executor: installerRelease,
        artifactUrls: Object.fromEntries(allReleases.map(item => [item.sha256, item.artifact])),
      },
      executor: newProgram,
      supervisorBaseline: oldProgram,
      phase: 'verifying',
      baseline: references,
      fullBaseline: { programs: ['app'], switching: false },
      bootstrap: { plan, server: 'https://control.invalid', binding },
    }
    const previous = join(installationDirectory(root, rollbackTx.target.id), 'previous')
    await mkdir(join(previous, 'management'), { recursive: true })
    await writeFile(join(previous, 'management/transaction.json'), JSON.stringify({ schemaVersion: 1, binding, assets: [] }))
    await writeFile(join(previous, 'services.json'), JSON.stringify([{ name: 'daemon', active: false, enabled: false }, { name: 'gateway', active: false, enabled: false }]))
    await save(rollbackTx)
    await commitInstallationJson(join(root, 'installation/owner.json'), { id: rollbackTx.target.id })

    const newStub = await startStubSupervisor()
    try {
      const recovered = await new ClientInstaller(root).recover(rollbackTx.target.id)
      assert.equal(recovered.phase, 'rolled-back')
      if (process.platform !== 'win32') assert.equal(newStub.shutdowns(), 1)
    } finally { await newStub.close() }
    assert.deepEqual(await readSupervisorProgram(root), oldProgram)
    assert.ok((await readFile(launcherFile, 'utf8')).includes(oldProgram.sha256))
  } finally {
    if (socketDir) await rm(socketDir, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('port diagnostics identify listening ports and owning processes and fresh bootstrap fails fast before writing transactions', {
  category: 'unit', reason: 'Probes a real loopback TCP listener in this process and verifies both detailed occupancy reporting and fail-fast fresh bootstrap admission without creating directories.',
}, async () => {
  const root = await temporary()
  const freshRoot = join(root, 'fresh-client')
  const listener = createServer()
  const priorCore = process.env.ICODE_CORE_PORT, priorDaemon = process.env.ICODE_DAEMON_PORT, priorUi = process.env.ICODE_UI_PORT
  try {
    await new Promise<void>(resolveReady => listener.listen(0, '127.0.0.1', resolveReady))
    const busyPort = (listener.address() as { port: number }).port
    const free1 = createServer(), free2 = createServer()
    await new Promise<void>(r => free1.listen(0, '127.0.0.1', r))
    await new Promise<void>(r => free2.listen(0, '127.0.0.1', r))
    const daemonPort = (free1.address() as { port: number }).port
    const uiPort = (free2.address() as { port: number }).port
    await new Promise<void>(r => free1.close(() => r()))
    await new Promise<void>(r => free2.close(() => r()))

    const occupied = await inspectListeningClientPorts(root, { core: busyPort, daemon: daemonPort, ui: uiPort }, { observe: false })
    assert.equal(occupied.length, 1)
    assert.equal(occupied[0]!.role, 'core')
    assert.equal(occupied[0]!.port, busyPort)
    await assert.rejects(
      assertClientPortsStopped(root, { core: busyPort, daemon: daemonPort, ui: uiPort }, 'installation ports did not stop', { observe: false }),
      error => {
        const message = (error as Error).message
        assert.match(message, new RegExp(`installation ports did not stop: core:${busyPort}`))
        if (process.platform === 'linux') assert.match(message, new RegExp(`pid=${process.pid}`))
        return true
      },
    )

    process.env.ICODE_CORE_PORT = String(busyPort)
    process.env.ICODE_DAEMON_PORT = String(daemonPort)
    process.env.ICODE_UI_PORT = String(uiPort)
    const owner = await currentInstallationOwner()
    const isLinuxRoot = process.platform === 'linux' && owner === '0'
    const binding = {
      schemaVersion: 1 as const, root: freshRoot, profile: 'test' as const,
      platform: process.platform as 'linux' | 'darwin' | 'win32', scope: (isLinuxRoot ? 'system' : 'user') as 'system' | 'user',
      owner,
      serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin/icode-teams-test'),
      ...(isLinuxRoot ? {} : { serviceManager: 'node' as const }),
    }
    await assert.rejects(
      new ClientInstaller(freshRoot).bootstrap('/unused-plan', 'https://unused.example', '/unused-runtime', binding),
      new RegExp(`fresh installation target ports are already in use: core:${busyPort}`),
    )
    await assert.rejects(readdir(freshRoot), { code: 'ENOENT' }, 'failed fresh port preflight must not create target root or transactions')

    await new Promise<void>(r => listener.close(() => r()))
    await assert.doesNotReject(assertClientPortsStopped(root, { core: busyPort, daemon: daemonPort, ui: uiPort }, 'installation ports did not stop', { observe: false }))
  } finally {
    if (listener.listening) await new Promise<void>(r => listener.close(() => r()))
    if (priorCore === undefined) delete process.env.ICODE_CORE_PORT; else process.env.ICODE_CORE_PORT = priorCore
    if (priorDaemon === undefined) delete process.env.ICODE_DAEMON_PORT; else process.env.ICODE_DAEMON_PORT = priorDaemon
    if (priorUi === undefined) delete process.env.ICODE_UI_PORT; else process.env.ICODE_UI_PORT = priorUi
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Windows installer materialization skips foreign native runners and short stage paths stay well below MAX_PATH', {
  category: 'unit', reason: 'Verifies pure cross-platform path budgeting and materialization filter without changing immutable artifact inventories.',
}, () => {
  assert.equal(shouldMaterializeInstallerFile(darwinRunnerBinary(), 'win32'), false)
  assert.equal(shouldMaterializeInstallerFile('deploy/darwin-arm64/ProcessRunner.app/Contents/Info.plist', 'win32'), false)
  assert.equal(shouldMaterializeInstallerFile('deploy/linux-x64/process-runner', 'win32'), false)
  assert.equal(shouldMaterializeInstallerFile('deploy/linux-arm64/process-runner', 'win32'), false)
  assert.equal(shouldMaterializeInstallerFile('deploy/win32-x64/control-pipe.exe', 'win32'), true)
  assert.equal(shouldMaterializeInstallerFile('deploy/windows-managed-service.ps1', 'win32'), true)
  assert.equal(shouldMaterializeInstallerFile(darwinRunnerBinary(), 'darwin'), true)
  assert.equal(shouldMaterializeInstallerFile('deploy/linux-x64/process-runner', 'linux'), true)

  const winRoot = 'C:\\Users\\Administrator\\AppData\\Local\\iCodeTeamsTest'
  const txId = 'a'.repeat(64)
  const artifactSha = 'b'.repeat(64)
  const root = resolve('fixture-root')
  const stage = relative(root, installationStageDirectory(root, txId))
  assert.equal(stage, join('installation', 's', txId.slice(0, 12)))
  const longestWindowsStagedPath = win32.join(winRoot, stage, 'state', 'platform-artifacts', 'client-installer', artifactSha, 'deploy', 'windows-managed-service.ps1')
  assert.ok(longestWindowsStagedPath.length < 240, `expected <240 chars, got ${longestWindowsStagedPath.length}: ${longestWindowsStagedPath}`)
})

caseTest('executor node hardlink policy guards Windows Legacy Task Scheduler ACL boundary and survives runtime removal', {
  category: 'unit',
  reason: 'Verifies P1-3 hardlink eligibility matrix (forbidding Windows legacy Task Scheduler elevated ACL sharing and cross-volume links) and real same-volume hardlink survival in pinInstaller.',
}, async () => {
  const fileDev1 = { isFile: () => true, dev: 100n }
  const dirDev1 = { dev: 100n }
  const dirDev2 = { dev: 200n }
  const symlinkDev1 = { isFile: () => false, dev: 100n }

  assert.equal(canHardlinkExecutorNode('win32', 'node', fileDev1, dirDev1), true)
  assert.equal(canHardlinkExecutorNode('win32', undefined, fileDev1, dirDev1), false, 'Windows legacy Task Scheduler (serviceManager=undefined) must never share runtime/node.exe inode with installation/')
  assert.equal(canHardlinkExecutorNode('linux', 'node', fileDev1, dirDev1), true)
  assert.equal(canHardlinkExecutorNode('linux', undefined, fileDev1, dirDev1), true)
  assert.equal(canHardlinkExecutorNode('darwin', undefined, fileDev1, dirDev1), true)
  assert.equal(canHardlinkExecutorNode('win32', 'node', fileDev1, dirDev2), false, 'cross-volume node source cannot be hardlinked')
  assert.equal(canHardlinkExecutorNode('linux', 'node', symlinkDev1, dirDev1), false, 'non-regular file cannot be hardlinked')
  assert.equal(canHardlinkExecutorNode('linux', 'node', fileDev1, dirDev1, false), false, 'external system node binary outside install root must never be hardlinked')

  const root = await temporary()
  try {
    const stagedNode = join(root, 'staged-runtime-node')
    await cp(process.execPath, stagedNode)
    const files = Object.fromEntries(clientPlatformFiles['client-installer'].map(name => [name, Buffer.from(`payload:${name}`).toString('base64')]))
    const bytes = Buffer.from(JSON.stringify({ componentId: 'client-installer', version: '2.1.0', files }))
    const artifactFile = join(root, 'installer-download.json')
    await writeFile(artifactFile, bytes)
    const release = {
      ...fixtureRelease('client-installer', '2.1.0', [], { type: 'platform', hostApi: 'component-v1', sha256: sha256(bytes), size: bytes.length }),
      artifact: 'https://artifacts.invalid/client-installer',
    }
    const pinned = await pinInstaller(root, release, release.artifact, undefined, {
      artifactFile,
      serviceManager: 'node',
      nodeSource: stagedNode,
    })

    const [sourceStat, pinnedStat] = await Promise.all([lstat(stagedNode, { bigint: true }), lstat(pinned.node, { bigint: true })])
    assert.equal(sourceStat.ino, pinnedStat.ino, 'same-volume Node supervisor executor hardlinks node instead of duplicating it')
    assert.ok(pinnedStat.nlink >= 2n)

    await rm(stagedNode)
    const verified = await verifyPinnedInstaller(root, pinned)
    assert.equal(verified.version, '2.1.0')
    assert.equal(verified.size, bytes.length)

    const coverStagedNode = join(root, 'cover-staged-runtime-node')
    await cp(process.execPath, coverStagedNode)
    assert.notEqual((await lstat(coverStagedNode, { bigint: true })).ino, pinnedStat.ino)
    assert.equal(await deduplicateStagedRuntimeNode(root, coverStagedNode, pinned.node, 'node'), true)
    assert.equal((await lstat(coverStagedNode, { bigint: true })).ino, pinnedStat.ino)
    await rm(coverStagedNode)

    await assert.rejects(readFile(join(pinned.directory, 'artifact.json')), { code: 'ENOENT' })
    const omittedPath = join(pinned.directory, ARTIFACT_OMITTED_FILE)
    const originalOmitted = await readFile(omittedPath)
    for (const name of clientPlatformFiles['client-installer']) {
      if (isCurrentPlatformInstallerFile(name)) {
        assert.equal(await readFile(join(pinned.directory, name), 'utf8'), `payload:${name}`)
      } else {
        await assert.rejects(readFile(join(pinned.directory, name)), { code: 'ENOENT' })
        await assert.rejects(verifyPinnedInstallerFile(root, pinned, name), /not materialized/)
      }
    }
    const currentRunner = process.platform === 'win32'
      ? 'deploy/win32-x64/control-pipe.exe'
      : process.platform === 'darwin' ? darwinRunnerBinary() : linuxRunnerBinary()
    assert.equal(await verifyPinnedInstallerFile(root, pinned, currentRunner), join(pinned.directory, currentRunner))

    await writeFile(omittedPath, Buffer.concat([originalOmitted.subarray(0, -1), Buffer.from([originalOmitted.at(-1)! ^ 0xff])]))
    await assert.rejects(verifyPinnedInstaller(root, pinned), /artifact changed/)
    await writeFile(omittedPath, originalOmitted)
    await verifyPinnedInstaller(root, pinned)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('assembleBootstrapApp deployOnly mode validates the full 6-component BOM while emitting only current-platform deploy files', {
  category: 'unit',
  reason: 'Verifies P1-2 and P1-4: installed <root>/app/dist/ omits duplicate platform runtime components and foreign-platform Go runners while keeping full BOM validation.',
}, async () => {
  const root = await temporary()
  try {
    const distRoot = join(root, 'components-source')
    const bomComponents = []
    for (const componentId of clientPlatformIds) {
      const files = Object.fromEntries(clientPlatformFiles[componentId].map(name => [name, Buffer.from(`${componentId}:${name}`).toString('base64')]))
      await mkdir(join(distRoot, 'components', componentId), { recursive: true })
      await writeFile(join(distRoot, 'components', componentId, 'artifact.json'), JSON.stringify({ componentId, version: '2.0.0', files }))
      bomComponents.push({ componentId, version: '2.0.0' })
    }
    await mkdir(join(distRoot, 'platform'), { recursive: true })
    await writeFile(join(distRoot, 'platform', 'bom.json'), JSON.stringify({ product: 'icode-teams-client', version: '2.0.0', components: bomComponents }))

    const appRoot = join(root, 'app')
    const result = await assembleBootstrapApp(distRoot, appRoot, '2.0.0', { deployOnly: true, platform: 'win32', arch: 'x64' })
    assert.ok(result.files.every(file => file.startsWith('deploy/')))
    assert.ok(result.files.includes('deploy/win32-x64/control-pipe.exe'))
    assert.ok(!result.files.includes('deploy/linux-x64/process-runner'))
    assert.ok(!result.files.includes('deploy/linux-arm64/process-runner'))
    assert.ok(!result.files.includes(darwinRunnerBinary()))
    assert.equal(await readFile(join(appRoot, 'dist/deploy/win32-x64/control-pipe.exe'), 'utf8'), 'client-installer:deploy/win32-x64/control-pipe.exe')
    await assert.rejects(readFile(join(appRoot, 'dist/core/index.js')), { code: 'ENOENT' })
    await assert.rejects(readFile(join(appRoot, 'dist/daemon/index.js')), { code: 'ENOENT' })
    await assert.rejects(readFile(join(appRoot, 'dist/deploy/linux-x64/process-runner')), { code: 'ENOENT' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('stageClientRuntime strips unused npm and corepack trees and shims on Windows and POSIX while preserving node runtime', {
  category: 'unit',
  reason: 'Verifies P1-5 runtime staging removes bundled npm/corepack packages and dangling shims without touching node(.exe) or license files.',
}, async () => {
  const root = await temporary()
  try {
    const winSrc = join(root, 'win-src'), winDst = join(root, 'win-dst')
    await mkdir(join(winSrc, 'node_modules/npm/bin'), { recursive: true })
    await mkdir(join(winSrc, 'node_modules/corepack/dist'), { recursive: true })
    await writeFile(join(winSrc, 'node.exe'), 'fake-node-exe')
    await writeFile(join(winSrc, 'LICENSE'), 'MIT')
    await writeFile(join(winSrc, 'npm.cmd'), 'shim')
    await writeFile(join(winSrc, 'npx.cmd'), 'shim')
    await writeFile(join(winSrc, 'corepack.cmd'), 'shim')
    await writeFile(join(winSrc, 'node_modules/npm/bin/npm-cli.js'), 'npm')
    await writeFile(join(winSrc, 'node_modules/corepack/dist/corepack.js'), 'corepack')
    await stageClientRuntime(winSrc, winDst, 'win32')
    assert.equal(await readFile(join(winDst, 'node.exe'), 'utf8'), 'fake-node-exe')
    assert.equal(await readFile(join(winDst, 'LICENSE'), 'utf8'), 'MIT')
    for (const removed of ['npm.cmd', 'npx.cmd', 'corepack.cmd', 'node_modules/npm', 'node_modules/corepack']) {
      await assert.rejects(lstat(join(winDst, removed)), { code: 'ENOENT' })
    }

    const posixSrc = join(root, 'posix-src'), posixDst = join(root, 'posix-dst'), darwinDst = join(root, 'darwin-dst')
    await mkdir(join(posixSrc, 'bin'), { recursive: true })
    await mkdir(join(posixSrc, 'lib/node_modules/npm/bin'), { recursive: true })
    await mkdir(join(posixSrc, 'lib/node_modules/corepack/dist'), { recursive: true })
    await mkdir(join(posixSrc, 'include/node'), { recursive: true })
    await mkdir(join(posixSrc, 'share/man/man1'), { recursive: true })
    await writeFile(join(posixSrc, 'bin/node'), 'fake-node')
    await writeFile(join(posixSrc, 'LICENSE'), 'MIT')
    await writeFile(join(posixSrc, 'bin/npm'), 'shim')
    await writeFile(join(posixSrc, 'bin/npx'), 'shim')
    await writeFile(join(posixSrc, 'bin/corepack'), 'shim')
    await writeFile(join(posixSrc, 'lib/node_modules/npm/bin/npm-cli.js'), 'npm')
    await writeFile(join(posixSrc, 'lib/node_modules/corepack/dist/corepack.js'), 'corepack')
    await writeFile(join(posixSrc, 'include/node/node.h'), '/* v8/node headers */')
    await writeFile(join(posixSrc, 'share/man/man1/node.1'), 'manual page')
    for (const [platform, dst] of [['linux', posixDst], ['darwin', darwinDst]] as const) {
      await stageClientRuntime(posixSrc, dst, platform)
      assert.equal(await readFile(join(dst, 'bin/node'), 'utf8'), 'fake-node')
      assert.equal(await readFile(join(dst, 'LICENSE'), 'utf8'), 'MIT')
      for (const removed of ['bin/npm', 'bin/npx', 'bin/corepack', 'lib/node_modules/npm', 'lib/node_modules/corepack', 'include', 'include/node/node.h', 'share', 'share/man/man1/node.1']) {
        await assert.rejects(lstat(join(dst, removed)), { code: 'ENOENT' })
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('requiresLegacyClientInstaller distinguishes missing, pre-envelope, and envelope-capable bootstrap dispatchers', {
  category: 'unit',
  reason: 'Verifies incremental upgrades detect immutable pre-envelope <root>/app/dist/deploy/platform-command.js dispatchers without misclassifying fresh envelope-capable installations.',
}, async () => {
  const root = await temporary()
  try {
    assert.equal(await requiresLegacyClientInstaller(root), false, 'missing bootstrap dispatcher does not force legacy layout')
    const dispatcher = join(root, 'app/dist/deploy/platform-command.js')
    await mkdir(join(root, 'app/dist/deploy'), { recursive: true })
    await writeFile(dispatcher, '/* legacy dispatcher */ readFile("artifact.json")')
    assert.equal(await requiresLegacyClientInstaller(root), true, 'pre-envelope bootstrap dispatcher requires legacy client-installer layout')
    await writeFile(dispatcher, `/* envelope dispatcher */ const file = "${ARTIFACT_ENVELOPE_FILE}"`)
    assert.equal(await requiresLegacyClientInstaller(root), false, 'envelope-capable bootstrap dispatcher uses compact envelope layout')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('verified full repair retires stale startup handoff only after the replacement commits', {
  category: 'unit', reason: 'A failed attempt must keep the original installer handoff and cannot release the full repair barrier.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'full-repair-handoff-'))
  try {
    const planId = 'a'.repeat(64)
    const marker = startupHandoffFile(root)
    await mkdir(join(root, 'installation'))
    await commitInstallationJson(marker, { schema: 1, targetId: 'b'.repeat(64) })
    await commitInstallationJson(join(root, 'installation/full-repair.json'), { root, planId })
    await assert.rejects(finishFullRepair(root, planId, async () => { throw new Error('not committed') }), /not committed/)
    assert.equal(JSON.parse(await readFile(marker, 'utf8')).targetId, 'b'.repeat(64))
    await finishFullRepair(root, planId, async () => {})
    await assert.rejects(readFile(marker), { code: 'ENOENT' })
    await finishFullRepair(root, planId, async () => { throw new Error('duplicate completion') })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('captureInstallationAssets and publishInstallationAssets hardlink same-volume immutable caches, keep selectors independent, and reject symlinks', {
  category: 'unit',
  reason: 'Verifies #6 cache materialization hardlinks immutable content-addressed caches on the same filesystem without rewriting bytes, keeps mutable selectors independent, survives source deletion on rollback, and still rejects symbolic links.',
}, async () => {
  const root = await temporary()
  try {
    const state = join(root, 'state'), previous = join(root, 'previous'), candidate = join(root, 'candidate')
    const cachedFile = join(state, 'platform-artifacts/client-core/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/core.js')
    const nativeFile = join(state, 'native-artifacts/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/business.js')
    const skillArtifact = join(state, 'builtin-skills/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc/artifact.json')
    const skillInventory = join(state, 'builtin-skills/inventory.json')
    await mkdir(join(state, 'platform-artifacts/client-core/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), { recursive: true })
    await mkdir(join(state, 'native-artifacts/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'), { recursive: true })
    await mkdir(join(state, 'builtin-skills/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc'), { recursive: true })
    await writeFile(cachedFile, 'immutable-core-bytes')
    await writeFile(nativeFile, 'immutable-plugin-bytes')
    await writeFile(skillArtifact, 'immutable-skill-bytes')
    await writeFile(skillInventory, '[]')
    await writeFile(join(state, 'platform-components.json'), 'v1')

    await captureInstallationAssets(state, previous)
    await captureInstallationAssets(state, candidate)
    const srcCoreStat = await lstat(cachedFile, { bigint: true })
    const prevCoreStat = await lstat(join(previous, 'platform-artifacts/client-core/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/core.js'), { bigint: true })
    const candCoreStat = await lstat(join(candidate, 'platform-artifacts/client-core/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/core.js'), { bigint: true })
    assert.equal(prevCoreStat.ino, srcCoreStat.ino, 'same-device immutable cache file should be hardlinked into previous')
    assert.equal(candCoreStat.ino, srcCoreStat.ino, 'same-device immutable cache file should be hardlinked into candidate')
    const srcInvStat = await lstat(skillInventory, { bigint: true })
    const prevInvStat = await lstat(join(previous, 'builtin-skills/inventory.json'), { bigint: true })
    assert.notEqual(prevInvStat.ino, srcInvStat.ino, 'mutable selector builtin-skills/inventory.json must remain an independent atomic copy')

    await rm(cachedFile)
    assert.equal(await readFile(join(previous, 'platform-artifacts/client-core/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/core.js'), 'utf8'), 'immutable-core-bytes')
    await publishInstallationAssets(previous, state, { restore: true })
    assert.equal(await readFile(cachedFile, 'utf8'), 'immutable-core-bytes')

    const candDigestDir = join(candidate, 'platform-artifacts/client-core/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    const stateDigestDir = join(state, 'platform-artifacts/client-core/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    await rm(cachedFile)
    await writeFile(cachedFile, 'truncated')
    await writeFile(join(candDigestDir, 'artifact.envelope.json'), '{"envelopeVersion":1}')
    await writeFile(join(candDigestDir, 'core.js.icode-11111111-2222-3333-4444-555555555555'), 'stray-temp')
    await publishInstallationAssets(candidate, state)
    assert.equal(await readFile(cachedFile, 'utf8'), 'immutable-core-bytes', 'publishInstallationAssets must heal truncated live cache files')
    assert.equal(await readFile(join(stateDigestDir, 'artifact.envelope.json'), 'utf8'), '{"envelopeVersion":1}')
    assert.equal((await readdir(stateDigestDir)).some(name => name.includes('.icode-')), false, 'stray staging temp files must not be copied')

    await symlink(nativeFile, join(state, 'platform-artifacts/client-core/link.js'))
    await assert.rejects(captureInstallationAssets(state, join(root, 'bad-copy')), /must not contain links/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('resolveOnlinePinOptions forwards Node serviceManager and local runtime binary for online executor hardlinking while rejecting invalid bindings', {
  category: 'unit',
  reason: 'Verifies online updates preserve runtime/node(.exe) hardlinks for Node-managed installations, keep Legacy Task Scheduler bindings unlinked, tolerate absent binding ENOENT, and reject corrupt/mismatched bindings.',
}, async () => {
  const root = await temporary()
  try {
    assert.deepEqual(await resolveOnlinePinOptions(root), {})

    const state = join(root, 'state')
    const runtimeNodeRel = process.platform === 'win32' ? 'node.exe' : 'bin/node'
    const runtimeNode = join(root, 'runtime', runtimeNodeRel)
    await mkdir(join(runtimeNode, '..'), { recursive: true })
    await cp(process.execPath, runtimeNode)
    await mkdir(state, { recursive: true })
    const owner = await currentInstallationOwner()
    const scope = process.platform === 'linux' && owner === '0' ? 'system' : 'user'

    await commitInstallationJson(join(state, 'client-management.json'), {
      schemaVersion: 1, root, profile: 'test', platform: process.platform,
      scope, owner, serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin/teams'),
    })
    assert.deepEqual(await resolveOnlinePinOptions(root), { nodeSource: runtimeNode })

    await commitInstallationJson(join(state, 'client-management.json'), {
      schemaVersion: 1, root, profile: 'test', platform: process.platform,
      scope, owner, serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin/teams'),
      serviceManager: 'node',
    })
    const pinOptions = await resolveOnlinePinOptions(root)
    assert.deepEqual(pinOptions, { serviceManager: 'node', nodeSource: runtimeNode })

    const files = Object.fromEntries(clientPlatformFiles['client-installer'].map(name => [name, Buffer.from(`online:${name}`).toString('base64')]))
    const bytes = Buffer.from(JSON.stringify({ componentId: 'client-installer', version: '2.2.0', files }))
    const artifactFile = join(root, 'online-installer.json')
    await writeFile(artifactFile, bytes)
    const release = {
      ...fixtureRelease('client-installer', '2.2.0', [], { type: 'platform', hostApi: 'component-v1', sha256: sha256(bytes), size: bytes.length }),
      artifact: 'https://artifacts.invalid/client-installer',
    }
    const pinned = await pinInstaller(root, release, release.artifact, undefined, { ...pinOptions, artifactFile })
    const [rtStat, exStat] = await Promise.all([lstat(runtimeNode, { bigint: true }), lstat(pinned.node, { bigint: true })])
    assert.equal(exStat.ino, rtStat.ino, 'online pinInstaller must hardlink executor node to runtime/node(.exe)')
    assert.ok(exStat.nlink >= 2n)

    await commitInstallationJson(join(state, 'client-management.json'), {
      schemaVersion: 1, root: join(root, 'other'), profile: 'test', platform: process.platform,
      scope, owner, serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin/teams'),
      serviceManager: 'node',
    })
    await assert.rejects(resolveOnlinePinOptions(root), /belongs to another root/)
    await writeFile(join(state, 'client-management.json'), '{corrupt-json')
    await assert.rejects(resolveOnlinePinOptions(root), SyntaxError)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('cancel and terminal prepare failure reclaim unused download, platform, and candidate executor payloads while transient interruption preserves resume cache', {
  category: 'unit',
  reason: 'Verifies ClientInstaller.cancel, terminal ClientInstaller.prepare failure, and retireInstallationPayloads(retainCurrentExecutor=false) immediately prune dead caches without evicting active supervisor/inventory artifacts or transient retry downloads.',
}, async () => {
  const root = await temporary()
  try {
    const state = join(root, 'state')
    await mkdir(state, { recursive: true })
    const owner = await currentInstallationOwner()
    const scope = process.platform === 'linux' && owner === '0' ? 'system' : 'user'
    await commitInstallationJson(join(state, 'client-management.json'), {
      schemaVersion: 1, root, profile: 'test', platform: process.platform,
      scope, owner, serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin/teams'),
      serviceManager: 'node',
    })
    await writeFile(join(state, 'client.env'), `ICODE_INSTALL_ROOT=${root}\nICODE_PROFILE=test\nICODE_NODE_ID=device\nICODE_DAEMON_PORT=46832\nICODE_UI_PORT=46833\nICODE_CORE_PORT=46831\n`)

    const activeInstallerSha = '1'.repeat(64)
    const activeCoreSha = '2'.repeat(64)
    const activeNodeSha = sha256(await readFile(process.execPath))
    const activeComponents = clientPlatformIds.map((componentId, idx) => ({
      componentId,
      version: '1.0.0',
      sha256: componentId === 'client-installer' ? activeInstallerSha : componentId === 'client-core' ? activeCoreSha : String(idx + 3).repeat(64),
    }))
    await commitInstallationJson(join(state, 'platform-components.json'), { schema: 1, components: activeComponents })
    const activeCoreDir = join(state, 'platform-artifacts/client-core', activeCoreSha)
    await mkdir(activeCoreDir, { recursive: true })
    await writeFile(join(activeCoreDir, 'keep.txt'), 'active-core')
    const supervisorExec = { sha256: activeInstallerSha, nodeSha256: activeNodeSha }
    const supervisorExecDir = executorDirectory(root, supervisorExec)
    await mkdir(supervisorExecDir, { recursive: true })
    await commitInstallationJson(join(supervisorExecDir, 'executor.json'), supervisorExec)
    await commitInstallationJson(join(supervisorDirectory(root), 'current.json'), supervisorExec)

    const cancelCoreSha = 'b'.repeat(64)
    const cancelExec = { sha256: 'c'.repeat(64), nodeSha256: activeNodeSha }
    const cancelExecDir = executorDirectory(root, cancelExec)
    await mkdir(cancelExecDir, { recursive: true })
    await commitInstallationJson(join(cancelExecDir, 'executor.json'), cancelExec)
    const cancelTx: InstallationTransaction = {
      ...record(root),
      target: {
        ...target(),
        id: '9'.repeat(64),
        releases: [fixtureRelease('client-core', '1.1.0', [], { type: 'platform', hostApi: 'component-v1', sha256: cancelCoreSha, size: 12, clientUpdateProtocol: 1 })],
        artifactUrls: { [cancelCoreSha]: 'https://artifacts.invalid/cancel' },
      },
      executor: cancelExec,
      phase: 'prepared',
    }
    await save(cancelTx)
    await commitInstallationJson(join(state, 'client-update.json'), { schema: 2, current: { target: cancelTx.target }, reports: [] })
    const cancelDownloadFile = join(state, 'update-downloads/artifacts', cancelCoreSha)
    const cancelCoreDir = join(state, 'platform-artifacts/client-core', cancelCoreSha)
    await mkdir(join(cancelDownloadFile, '..'), { recursive: true })
    await mkdir(cancelCoreDir, { recursive: true })
    await writeFile(cancelDownloadFile, 'cancelled-download-bytes')
    await writeFile(join(cancelCoreDir, 'candidate.js'), 'cancelled-core')

    await new ClientInstaller(root).cancel(cancelTx.target.id, 'revoked by control')
    assert.equal((await readInstallationTransaction(root, cancelTx.target.id))?.phase, 'cancelled')
    await assert.rejects(lstat(cancelDownloadFile), { code: 'ENOENT' }, 'cancel must prune update-downloads for the cancelled target')
    await assert.rejects(lstat(cancelCoreDir), { code: 'ENOENT' }, 'cancel must prune unstaged platform-artifacts for the cancelled target')
    assert.equal(await readFile(join(activeCoreDir, 'keep.txt'), 'utf8'), 'active-core', 'active platform inventory must remain intact')
    assert.ok((await lstat(cancelExecDir)).isDirectory(), 'default retainCurrentExecutor=true keeps executor while inside executor process')

    const cancelledRecord = (await readInstallationTransaction(root, cancelTx.target.id))!
    await retireInstallationPayloads(root, cancelledRecord, { retainCurrentExecutor: false })
    await assert.rejects(lstat(cancelExecDir), { code: 'ENOENT' }, 'retainCurrentExecutor=false must prune unused candidate executor after exit')
    assert.ok((await lstat(supervisorExecDir)).isDirectory(), 'active supervisor executor must never be pruned')

    const telemetry = setupTelemetry({ serviceName: 'installer-cancel-retention' })
    const cancelScript = `import { readFile, writeFile, rename } from 'node:fs/promises'; import { join } from 'node:path'; const [action, r, id] = process.argv.slice(2); if (action === 'cancel') { const p = join(r, 'installation/transactions', id, 'record.json'); const rec = JSON.parse(await readFile(p, 'utf8')); rec.phase = 'cancelled'; rec.error = 'revoked'; await writeFile(p + '.tmp', JSON.stringify(rec), { mode: 0o600, flush: true }); await rename(p + '.tmp', p); }`
    const fakeInstallerFiles = Object.fromEntries(clientPlatformFiles['client-installer'].map(name => [
      name,
      Buffer.from(name === 'deploy/client-update.js' ? cancelScript : `payload:${name}`).toString('base64'),
    ]))
    const fakeInstallerBytes = Buffer.from(JSON.stringify({ componentId: 'client-installer', version: '1.9.0', files: fakeInstallerFiles }))
    const fakeInstallerSha = sha256(fakeInstallerBytes)
    const fakeInstallerFile = join(root, 'fake-cancel-installer.json')
    await writeFile(fakeInstallerFile, fakeInstallerBytes)
    const fakeInstallerRelease = {
      ...fixtureRelease('client-installer', '1.9.0', [], { type: 'platform', hostApi: 'component-v1', sha256: fakeInstallerSha, size: fakeInstallerBytes.length, clientUpdateProtocol: 1 }),
      artifact: 'https://artifacts.invalid/fake-cancel-installer',
    }
    const pinnedCancelExec = await pinInstaller(root, fakeInstallerRelease, fakeInstallerRelease.artifact, undefined, { artifactFile: fakeInstallerFile })
    const revokeCoreSha = 'f'.repeat(64)
    const revokeTx: InstallationTransaction = {
      ...record(root),
      target: {
        ...target(),
        id: '6'.repeat(64),
        revision: 4,
        releases: [fixtureRelease('client-core', '1.2.0', [], { type: 'platform', hostApi: 'component-v1', sha256: revokeCoreSha, size: 12, clientUpdateProtocol: 1 })],
        executor: fakeInstallerRelease,
        artifactUrls: {
          [revokeCoreSha]: 'https://artifacts.invalid/revoke-core',
          [fakeInstallerSha]: fakeInstallerRelease.artifact,
        },
      },
      executor: { sha256: pinnedCancelExec.sha256, nodeSha256: pinnedCancelExec.nodeSha256 },
      phase: 'prepared',
    }
    await save(revokeTx)
    await commitInstallationJson(join(state, 'client-update.json'), { schema: 2, current: { target: revokeTx.target }, reports: [] })
    const revokeDownloadFile = join(state, 'update-downloads/artifacts', revokeCoreSha)
    const revokeCoreDir = join(state, 'platform-artifacts/client-core', revokeCoreSha)
    await mkdir(join(revokeDownloadFile, '..'), { recursive: true })
    await mkdir(revokeCoreDir, { recursive: true })
    await writeFile(revokeDownloadFile, 'revoked-download-bytes')
    await writeFile(join(revokeCoreDir, 'candidate.js'), 'revoked-core')
    const daemon = new DaemonUpdates({
      root, nodeId: 'device', observe: telemetry.observe, components: async () => [],
      request: async () => ({ revoked: { targetId: revokeTx.target.id, revision: revokeTx.target.revision, reason: 'revoked by control' } }),
    })
    try {
      await daemon.restore()
      await daemon.heartbeat()
      assert.equal((await readInstallationTransaction(root, revokeTx.target.id))?.phase, 'cancelled')
      await assert.rejects(lstat(revokeDownloadFile), { code: 'ENOENT' }, 'Daemon revocation must prune update-downloads immediately')
      await assert.rejects(lstat(revokeCoreDir), { code: 'ENOENT' }, 'Daemon revocation must prune staged platform-artifacts immediately')
      await assert.rejects(lstat(pinnedCancelExec.directory), { code: 'ENOENT' }, 'Daemon revocation must prune unused candidate executor after cancel exits')
      assert.ok((await lstat(supervisorExecDir)).isDirectory(), 'active supervisor executor must survive Daemon revocation cleanup')
    } finally {
      await daemon.close()
      await telemetry.shutdown()
    }

    const goodBytes = Buffer.from(JSON.stringify({ componentId: 'client-ui', version: '1.1.0', files: Object.fromEntries(clientPlatformFiles['client-ui'].map(name => [name, Buffer.from(`ui:${name}`).toString('base64')])) }))
    const goodSha = sha256(goodBytes)
    const badExpectedSha = 'd'.repeat(64)
    const server = createServer((req, res) => {
      if (req.url === '/good') { res.writeHead(200, { 'content-length': String(goodBytes.length) }); res.end(goodBytes); return }
      if (req.url === '/bad-digest') { const body = Buffer.from('corrupted-bytes'); res.writeHead(200, { 'content-length': String(body.length) }); res.end(body); return }
      if (req.url === '/transient-503') { res.writeHead(503); res.end('temporary upstream unavailable'); return }
      res.writeHead(404); res.end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as { port: number }).port
    try {
      const transientTarget: InstallationTarget = {
        id: '8'.repeat(64),
        revision: 2,
        nodeId: 'device',
        releases: [
          fixtureRelease('client-ui', '1.1.0', [], { type: 'platform', hostApi: 'component-v1', sha256: goodSha, size: goodBytes.length, clientUpdateProtocol: 1 }),
          fixtureRelease('client-cli', '1.1.0', [], { type: 'platform', hostApi: 'component-v1', sha256: 'e'.repeat(64), size: 15, clientUpdateProtocol: 1 }),
        ],
        artifactUrls: {
          [goodSha]: `http://127.0.0.1:${port}/good`,
          ['e'.repeat(64)]: `http://127.0.0.1:${port}/transient-503`,
        },
      }
      await save({ schema: 1, root, platform: `${process.platform}-${process.arch}`, target: transientTarget, executor: supervisorExec, phase: 'preparing' })
      await assert.rejects(new ClientInstaller(root).prepare(transientTarget), /503/)
      assert.equal((await readInstallationTransaction(root, transientTarget.id))?.phase, 'preparing')
      assert.ok((await lstat(join(state, 'update-downloads/artifacts', goodSha, 'artifact'))).isFile(), 'transient download interruption must preserve already-downloaded artifact for retry')

      await new ClientInstaller(root).cancel(transientTarget.id, 'superseded before terminal failure test')
      await assert.rejects(lstat(join(state, 'update-downloads/artifacts', goodSha)), { code: 'ENOENT' })
      await assert.rejects(lstat(join(state, 'platform-artifacts/client-ui', goodSha)), { code: 'ENOENT' })

      const failTarget: InstallationTarget = {
        id: '7'.repeat(64),
        revision: 3,
        nodeId: 'device',
        releases: [
          fixtureRelease('client-ui', '1.1.0', [], { type: 'platform', hostApi: 'component-v1', sha256: goodSha, size: goodBytes.length, clientUpdateProtocol: 1 }),
          fixtureRelease('client-cli', '1.1.0', [], { type: 'platform', hostApi: 'component-v1', sha256: badExpectedSha, size: 15, clientUpdateProtocol: 1 }),
        ],
        artifactUrls: {
          [goodSha]: `http://127.0.0.1:${port}/good`,
          [badExpectedSha]: `http://127.0.0.1:${port}/bad-digest`,
        },
      }
      await save({ schema: 1, root, platform: `${process.platform}-${process.arch}`, target: failTarget, executor: supervisorExec, phase: 'preparing' })
      await assert.rejects(new ClientInstaller(root).prepare(failTarget), /checksum|digest|mismatch/i)
      assert.equal((await readInstallationTransaction(root, failTarget.id))?.phase, 'failed')
      await assert.rejects(lstat(join(state, 'update-downloads/artifacts', goodSha)), { code: 'ENOENT' }, 'terminal prepare failure must immediately prune downloaded artifacts')
      await assert.rejects(lstat(join(state, 'platform-artifacts/client-ui', goodSha)), { code: 'ENOENT' }, 'terminal prepare failure must immediately prune staged candidate platform artifacts')
      assert.equal(await readFile(join(activeCoreDir, 'keep.txt'), 'utf8'), 'active-core', 'active platform inventory must remain intact after prepare failure cleanup')

      await rm(join(supervisorDirectory(root), 'current.json'))
      const legacyUnusedExec = { sha256: 'a'.repeat(64), nodeSha256: activeNodeSha }
      const legacyUnusedDir = executorDirectory(root, legacyUnusedExec)
      await mkdir(legacyUnusedDir, { recursive: true })
      await commitInstallationJson(join(legacyUnusedDir, 'executor.json'), legacyUnusedExec)
      await retireInstallationPayloads(root, { ...cancelledRecord, executor: legacyUnusedExec }, { retainCurrentExecutor: true })
      assert.ok((await lstat(supervisorExecDir)).isDirectory(), 'active client-installer executor must remain intact without supervisor current.json (retainCurrentExecutor=true)')
      assert.ok((await lstat(legacyUnusedDir)).isDirectory())
      await retireInstallationPayloads(root, { ...cancelledRecord, executor: legacyUnusedExec }, { retainCurrentExecutor: false })
      assert.ok((await lstat(supervisorExecDir)).isDirectory(), 'active client-installer executor must remain intact without supervisor current.json (retainCurrentExecutor=false)')
      await assert.rejects(lstat(legacyUnusedDir), { code: 'ENOENT' }, 'unused candidate executor must be pruned without supervisor current.json when retainCurrentExecutor=false')
    } finally {
      await new Promise<void>((resolveClose, rejectClose) => server.close(error => error ? rejectClose(error) : resolveClose()))
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('superseded prepared targets and full-repair-resolved repair-required transactions reclaim dead payloads while keeping diagnostics', {
  category: 'unit',
  reason: 'Verifies DaemonUpdates.accept cancels and retires superseded prepared targets, retireInstallationPayloads prunes stale superseded prepared records and retires repair-required payloads only after a verified bootstrap full repair commits.',
}, async () => {
  const root = await temporary()
  const state = join(root, 'state')
  const telemetry = setupTelemetry({ serviceName: 'installer-superseded-and-repair-retention' })
  try {
    await mkdir(state, { recursive: true })
    const owner = await currentInstallationOwner()
    const scope: 'user' | 'system' = process.platform === 'linux' && owner === '0' ? 'system' : 'user'
    const binding = {
      schemaVersion: 1 as const, root, profile: 'test' as const, platform: process.platform as 'linux' | 'darwin' | 'win32',
      scope, owner, serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin/teams'),
      serviceManager: 'node' as const,
    }
    await commitInstallationJson(join(state, 'client-management.json'), binding)
    await writeFile(join(state, 'client.env'), `ICODE_INSTALL_ROOT=${root}\nICODE_PROFILE=test\nICODE_NODE_ID=device\nICODE_DAEMON_PORT=46832\nICODE_UI_PORT=46833\nICODE_CORE_PORT=46831\n`)

    const activeInstallerSha = '1'.repeat(64)
    const activeCoreSha = '2'.repeat(64)
    const activeNodeSha = sha256(await readFile(process.execPath))
    const activeComponents = clientPlatformIds.map((componentId, idx) => ({
      componentId, version: '1.0.0',
      sha256: componentId === 'client-installer' ? activeInstallerSha : componentId === 'client-core' ? activeCoreSha : String(idx + 3).repeat(64),
    }))
    await commitInstallationJson(join(state, 'platform-components.json'), { schema: 1, components: activeComponents })
    const supervisorExec = { sha256: activeInstallerSha, nodeSha256: activeNodeSha }
    const supervisorExecDir = executorDirectory(root, supervisorExec)
    await mkdir(supervisorExecDir, { recursive: true })
    await commitInstallationJson(join(supervisorExecDir, 'executor.json'), supervisorExec)
    await commitInstallationJson(join(supervisorDirectory(root), 'current.json'), supervisorExec)

    const cancelScript = `import { readFile, writeFile, rename } from 'node:fs/promises'; import { join } from 'node:path'; const [action, r, id] = process.argv.slice(2); if (action === 'cancel') { const p = join(r, 'installation/transactions', id, 'record.json'); const rec = JSON.parse(await readFile(p, 'utf8')); rec.phase = 'cancelled'; rec.error = 'superseded'; await writeFile(p + '.tmp', JSON.stringify(rec), { mode: 0o600, flush: true }); await rename(p + '.tmp', p); }`
    const oldExecBytes = Buffer.from(JSON.stringify({
      componentId: 'client-installer', version: '1.1.0',
      files: Object.fromEntries(clientPlatformFiles['client-installer'].map(name => [name, Buffer.from(name === 'deploy/client-update.js' ? cancelScript : `old:${name}`).toString('base64')])),
    }))
    const oldExecSha = sha256(oldExecBytes)
    const oldExecFile = join(root, 'old-exec.json')
    await writeFile(oldExecFile, oldExecBytes)
    const oldExecRelease = { ...fixtureRelease('client-installer', '1.1.0', [], { type: 'platform', hostApi: 'component-v1', sha256: oldExecSha, size: oldExecBytes.length, clientUpdateProtocol: 1 }), artifact: 'https://artifacts.invalid/old-exec' }
    const pinnedOld = await pinInstaller(root, oldExecRelease, oldExecRelease.artifact, undefined, { artifactFile: oldExecFile })
    const oldCoreSha = 'a'.repeat(64)
    const oldTx: InstallationTransaction = {
      ...record(root),
      target: {
        ...target(), id: 'a1'.repeat(32), revision: 2,
        releases: [fixtureRelease('client-core', '1.1.0', [], { type: 'platform', hostApi: 'component-v1', sha256: oldCoreSha, size: 12, clientUpdateProtocol: 1 })],
        executor: oldExecRelease,
        artifactUrls: { [oldCoreSha]: 'https://artifacts.invalid/old-core', [oldExecSha]: oldExecRelease.artifact },
      },
      executor: { sha256: pinnedOld.sha256, nodeSha256: pinnedOld.nodeSha256 },
      phase: 'prepared',
    }
    await save(oldTx)
    await commitInstallationJson(join(state, 'client-update.json'), { schema: 2, current: { target: oldTx.target }, reports: [] })
    const oldDownload = join(state, 'update-downloads/artifacts', oldCoreSha)
    const oldCoreDir = join(state, 'platform-artifacts/client-core', oldCoreSha)
    await mkdir(join(oldDownload, '..'), { recursive: true })
    await mkdir(oldCoreDir, { recursive: true })
    await writeFile(oldDownload, 'old-prepared-download')
    await writeFile(join(oldCoreDir, 'candidate.js'), 'old-prepared-core')

    const nextCoreSha = 'b'.repeat(64)
    const nextExecSha = 'c'.repeat(64)
    const nextTarget: InstallationTarget = {
      ...target(), id: 'b2'.repeat(32), revision: 3,
      releases: [fixtureRelease('client-core', '1.2.0', [], { type: 'platform', hostApi: 'component-v1', sha256: nextCoreSha, size: 12, clientUpdateProtocol: 1 })],
      executor: fixtureRelease('client-installer', '1.2.0', [], { type: 'platform', hostApi: 'component-v1', sha256: nextExecSha, size: 12, clientUpdateProtocol: 1 }),
      artifactUrls: { [nextCoreSha]: 'https://artifacts.invalid/next-core', [nextExecSha]: 'https://artifacts.invalid/next-exec' },
    }
    const daemon = new DaemonUpdates({
      root, nodeId: 'device', observe: telemetry.observe, components: async () => [],
      request: async () => ({ target: nextTarget }),
    })
    try {
      await daemon.restore()
      await daemon.heartbeat()
      assert.equal((await readInstallationTransaction(root, oldTx.target.id))?.phase, 'cancelled', 'superseded prepared target must transition to cancelled')
      await assert.rejects(lstat(oldDownload), { code: 'ENOENT' }, 'superseded prepared downloads must be pruned immediately')
      await assert.rejects(lstat(oldCoreDir), { code: 'ENOENT' }, 'superseded prepared staged platform artifacts must be pruned immediately')
      await assert.rejects(lstat(pinnedOld.directory), { code: 'ENOENT' }, 'superseded prepared unused candidate executor must be pruned immediately')
      assert.ok((await lstat(supervisorExecDir)).isDirectory(), 'active supervisor executor must remain intact')
    } finally {
      await daemon.close()
    }

    const stalePreparedDigest = 'd'.repeat(64)
    const stalePreparedTx: InstallationTransaction = {
      ...record(root),
      target: {
        ...target(), id: 'c3'.repeat(32), revision: 4,
        releases: [fixtureRelease('client-core', '1.3.0', [], { type: 'platform', hostApi: 'component-v1', sha256: stalePreparedDigest, size: 12, clientUpdateProtocol: 1 })],
        artifactUrls: { [stalePreparedDigest]: 'https://artifacts.invalid/stale-prepared' },
      },
      executor: supervisorExec,
      phase: 'prepared',
    }
    await save(stalePreparedTx)
    await mkdir(join(state, 'platform-artifacts/client-core', stalePreparedDigest), { recursive: true })
    await writeFile(join(state, 'platform-artifacts/client-core', stalePreparedDigest, 'stale.js'), 'stale')

    const repairDigest = 'e'.repeat(64)
    const repairTx: InstallationTransaction = {
      ...record(root),
      target: {
        ...target(), id: 'd4'.repeat(32), revision: 5,
        releases: [fixtureRelease('client-core', '1.4.0', [], { type: 'platform', hostApi: 'component-v1', sha256: repairDigest, size: 12, clientUpdateProtocol: 1 })],
        artifactUrls: { [repairDigest]: 'https://artifacts.invalid/repair-core' },
      },
      executor: supervisorExec,
      phase: 'repair-required',
    }
    await save(repairTx)
    await mkdir(join(installationDirectory(root, repairTx.target.id), 'previous/app'), { recursive: true })
    await writeFile(join(installationDirectory(root, repairTx.target.id), 'previous/app/old.bin'), 'backup-app')
    await writeFile(join(installationDirectory(root, repairTx.target.id), 'previous/diagnostic.json'), 'repair-diag')
    await mkdir(join(state, 'platform-artifacts/client-core', repairDigest), { recursive: true })
    await writeFile(join(state, 'platform-artifacts/client-core', repairDigest, 'repair.js'), 'repair-core')

    const regularAppliedTx: InstallationTransaction = {
      ...record(root),
      target: {
        ...target(), id: 'e5'.repeat(32), revision: 6,
        releases: [fixtureRelease('client-core', '1.5.0', [], { type: 'platform', hostApi: 'component-v1', sha256: activeCoreSha, size: 12, clientUpdateProtocol: 1 })],
        artifactUrls: { [activeCoreSha]: 'https://artifacts.invalid/active-core' },
      },
      executor: supervisorExec,
      phase: 'applied',
    }
    await save(regularAppliedTx)
    await commitInstallationJson(join(state, 'client-update.json'), { schema: 2, current: { target: regularAppliedTx.target }, reports: [] })
    await retireInstallationPayloads(root, regularAppliedTx)
    await assert.rejects(lstat(join(state, 'platform-artifacts/client-core', stalePreparedDigest)), { code: 'ENOENT' }, 'stale superseded prepared record must be retired once newer target applies')
    assert.ok((await lstat(join(installationDirectory(root, repairTx.target.id), 'previous/app/old.bin'))).isFile(), 'repair-required payload must stay intact before full repair')
    assert.ok((await lstat(join(state, 'platform-artifacts/client-core', repairDigest, 'repair.js'))).isFile(), 'repair-required platform artifact must stay intact before full repair')

    const bootstrapRelease = fixtureRelease('client-installer', '1.6.0', [], { type: 'platform', hostApi: 'component-v1', sha256: activeInstallerSha, size: 12, clientUpdateProtocol: 1 })
    const planContent = {
      schemaVersion: 2 as const,
      environment: 'test' as const,
      platform: `${process.platform}-${process.arch}` as ClientBootstrapPlan['platform'],
      version: '1.6.0',
      catalogRevision: 'rev-1',
      transport: {
        app: { fileName: 'app.tar.gz', url: 'https://artifacts.invalid/app.tar.gz', size: 12, sha256: '1'.repeat(64) },
        node: { fileName: 'node.tar.gz', version: '24.14.1', url: 'https://artifacts.invalid/node.tar.gz', size: 12, sha256: activeNodeSha },
      },
      artifacts: [
        { type: 'platform' as const, componentId: 'client-installer', version: '1.6.0', dependencies: [], sha256: activeInstallerSha, size: 12, url: 'https://artifacts.invalid/installer' },
      ],
    }
    const plan: ClientBootstrapPlan = { ...planContent, planId: sha256(Buffer.from(JSON.stringify(planContent))) }
    const fullRepairTx: InstallationTransaction = {
      schema: 1, root, platform: `${process.platform}-${process.arch}`,
      target: {
        id: 'f6'.repeat(32), revision: 7, nodeId: 'device',
        releases: [bootstrapRelease],
        executor: bootstrapRelease,
        artifactUrls: { [activeInstallerSha]: 'https://artifacts.invalid/installer' },
      },
      executor: supervisorExec,
      phase: 'applied',
      bootstrap: { plan, server: 'https://artifacts.invalid', binding },
    }
    await save(fullRepairTx)
    await retireInstallationPayloads(root, fullRepairTx)
    const resolvedRepair = await readInstallationTransaction(root, repairTx.target.id)
    assert.equal(resolvedRepair?.phase, 'repair-required', 'original phase remains intact for diagnostics')
    assert.equal(resolvedRepair?.repairResolvedBy, fullRepairTx.target.id, 'resolved repair-required records the resolving full-repair target ID')
    await assert.rejects(lstat(join(installationDirectory(root, repairTx.target.id), 'previous/app')), { code: 'ENOENT' }, 'full repair must prune old repair-required backup payloads')
    await assert.rejects(lstat(join(state, 'platform-artifacts/client-core', repairDigest)), { code: 'ENOENT' }, 'full repair must prune unreferenced repair-required platform artifacts')
    assert.equal(await readFile(join(installationDirectory(root, repairTx.target.id), 'previous/diagnostic.json'), 'utf8'), 'repair-diag', 'small diagnostic evidence must remain after repair resolution')
  } finally {
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('settled transactions prune previous inventory snapshots and cap historical transactions and finished installer jobs at RETAINED_HISTORY_LIMIT', {
  category: 'unit',
  reason: 'Verifies settled transactions drop large previous/*.json snapshots, cap settled transaction directories at 10 while protecting damaged/unfinished/current records, and cap finished installation/jobs entries at 10 while protecting launch.lock and active jobs.',
}, async () => {
  const root = await temporary()
  const state = join(root, 'state')
  const { acquireFileLock } = await import('../../../../shared/file-lock/file-lock.js')
  try {
    await mkdir(state, { recursive: true })
    await mkdir(join(root, 'installation/jobs'), { recursive: true })
    const baseSec = Math.floor(Date.now() / 1000) - 10_000
    const settledIds: string[] = []
    let latestTx!: InstallationTransaction
    for (let index = 1; index <= RETAINED_HISTORY_LIMIT + 4; index++) {
      const id = sha256(Buffer.from(`settled-tx-${index}`))
      settledIds.push(id)
      const digest = sha256(Buffer.from(`settled-core-${index}`))
      const tx: InstallationTransaction = {
        ...record(root),
        phase: 'applied',
        target: {
          ...target(), id, revision: index,
          releases: [fixtureRelease('client-core', `1.0.${index}`, [], { type: 'platform', hostApi: 'component-v1', sha256: digest, size: 12, clientUpdateProtocol: 1 })],
          artifactUrls: { [digest]: `https://artifacts.invalid/core-${index}` },
        },
      }
      await save(tx)
      const prevDir = join(installationDirectory(root, id), 'previous')
      await mkdir(prevDir, { recursive: true })
      await writeFile(join(prevDir, 'native-inventory.json'), '{"large":"snapshot"}')
      await writeFile(join(prevDir, 'install-plan.json'), '{"plan":"snapshot"}')
      await writeFile(join(prevDir, 'diagnostic.json'), `diag-${index}`)
      const t = new Date((baseSec + index * 10) * 1000)
      await utimes(join(installationDirectory(root, id), 'record.json'), t, t)

      const lockFile = join(root, 'installation/jobs', `${id}.lock`)
      const logFile = join(root, 'installation/jobs', `${id}.log`)
      await writeFile(lockFile, '', { mode: 0o600 })
      await writeFile(logFile, `job log ${index}\n`, { mode: 0o600 })
      await utimes(lockFile, t, t)
      await utimes(logFile, t, t)
      latestTx = tx
    }

    const launchLock = join(root, 'installation/jobs/launch.lock')
    await writeFile(launchLock, '', { mode: 0o600 })
    const activeJobId = sha256(Buffer.from('active-locked-job'))
    const activeJobLock = join(root, 'installation/jobs', `${activeJobId}.lock`)
    const activeJobLog = join(root, 'installation/jobs', `${activeJobId}.log`)
    await writeFile(activeJobLock, '', { mode: 0o600 })
    await writeFile(activeJobLog, 'still running\n', { mode: 0o600 })
    const veryOld = new Date((baseSec - 5000) * 1000)
    await utimes(activeJobLock, veryOld, veryOld)
    await utimes(activeJobLog, veryOld, veryOld)
    const releaseActiveJob = await acquireFileLock(activeJobLock)

    const damagedId = sha256(Buffer.from('damaged-history-tx'))
    await mkdir(installationDirectory(root, damagedId), { recursive: true })
    await writeFile(join(installationDirectory(root, damagedId), 'record.json'), '{broken')
    const unfinishedId = sha256(Buffer.from('unfinished-applying-tx'))
    await save({ ...record(root), phase: 'applying', target: { ...target(), id: unfinishedId, revision: 99 } })

    try {
      await retireInstallationPayloads(root, latestTx)

      for (const prunedId of settledIds.slice(0, 4)) {
        await assert.rejects(lstat(installationDirectory(root, prunedId)), { code: 'ENOENT' }, `oldest settled transaction ${prunedId} must be pruned beyond limit ${RETAINED_HISTORY_LIMIT}`)
        await assert.rejects(lstat(join(root, 'installation/jobs', `${prunedId}.log`)), { code: 'ENOENT' }, `oldest finished job log ${prunedId} must be pruned beyond limit ${RETAINED_HISTORY_LIMIT}`)
        await assert.rejects(lstat(join(root, 'installation/jobs', `${prunedId}.lock`)), { code: 'ENOENT' }, `oldest finished job lock ${prunedId} must be pruned beyond limit ${RETAINED_HISTORY_LIMIT}`)
      }
      for (const keptId of settledIds.slice(4)) {
        assert.ok((await lstat(join(installationDirectory(root, keptId), 'record.json'))).isFile(), `recent settled transaction ${keptId} must be retained`)
        assert.ok((await lstat(join(installationDirectory(root, keptId), 'previous/diagnostic.json'))).isFile(), 'small diagnostic file must stay on retained recent transactions')
        await assert.rejects(lstat(join(installationDirectory(root, keptId), 'previous/native-inventory.json')), { code: 'ENOENT' }, 'heavy previous/native-inventory.json must be pruned on settled transactions')
        await assert.rejects(lstat(join(installationDirectory(root, keptId), 'previous/install-plan.json')), { code: 'ENOENT' }, 'heavy previous/install-plan.json must be pruned on settled transactions')
        assert.ok((await lstat(join(root, 'installation/jobs', `${keptId}.log`))).isFile(), `recent finished job log ${keptId} must be retained`)
      }

      assert.ok((await lstat(launchLock)).isFile(), 'installation/jobs/launch.lock must never be pruned')
      assert.ok((await lstat(activeJobLock)).isFile(), 'actively locked job must never be pruned even with old mtime')
      assert.ok((await lstat(activeJobLog)).isFile(), 'actively locked job log must never be pruned')
      assert.equal(await readFile(join(installationDirectory(root, damagedId), 'record.json'), 'utf8'), '{broken', 'damaged journal must never be pruned')
      assert.equal((await readInstallationTransaction(root, unfinishedId))?.phase, 'applying', 'unfinished transaction must never be pruned')
    } finally {
      await releaseActiveJob()
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

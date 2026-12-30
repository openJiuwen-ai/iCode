// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { build } from 'esbuild'
import { chrysCommandEnvironment, removeManagedWindowsChrysCommand, windowsChrysCmdContents, windowsChrysPosixContents } from '../../../domain/agent-adapter-icode/src/client/command-environment.js'
import { resolveUserCliCommand } from '../../../../framework/shared/plugin-contracts/client-service.js'
import { runChrysCommand } from '../../../domain/agent-adapter-icode/src/client/runtime.js'
import { windowsSystemRoot } from '../../../../framework/shared/file-lock/file-lock.js'
import { readBoundInstallation, readInstallationLauncher } from '../../../../framework/client/application/src/bound-installation.js'
import { currentInstallationOwner } from '../../../../framework/tests/support/client/installation-owner.js'

caseTest('iCode Windows WindowsApps wrapper management creates, verifies, detects conflicts, rejects unavailable WindowsApps without touching registry, and cleans up on uninstall', {
  category: 'unit',
  reason: 'Cross-platform unit test verifying WindowsApps .cmd and extensionless POSIX wrapper creation, ownership verification, conflict detection, non-PATH failure guidance, uninstall cleanup, and UI CLI command formatting.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-icode-winapps-unit-'))
  const appsDir = join(root, 'Microsoft', 'WindowsApps')
  const binDir = join(root, 'bin')
  const binary = join(binDir, 'icode.exe')
  const cmdWrapper = join(appsDir, 'icode.cmd')
  const posixWrapper = join(appsDir, 'icode')
  await mkdir(appsDir, { recursive: true })
  await mkdir(binDir, { recursive: true })
  await writeFile(binary, 'fixture')
  const previousSystemRoot = process.env.SystemRoot
  if (!previousSystemRoot) process.env.SystemRoot = 'C:\\Windows'
  try {
    let resolvedSource: string | null = null
    let effectiveEntries: string[] = [appsDir]
    const mockRun = async () => ({
      code: 0,
      output: JSON.stringify({ source: resolvedSource, entries: effectiveEntries }),
    })

    assert.equal((await chrysCommandEnvironment(binary, mockRun, false, { platform: 'win32', windowsAppsDir: appsDir })).state, 'not-configured')
    const configured = await chrysCommandEnvironment(binary, async () => {
      try {
        await stat(cmdWrapper)
        resolvedSource = cmdWrapper
      } catch {
        resolvedSource = null
      }
      return { code: 0, output: JSON.stringify({ source: resolvedSource, entries: effectiveEntries }) }
    }, true, { platform: 'win32', windowsAppsDir: appsDir })
    assert.equal(configured.state, 'ready')
    assert.equal(await readFile(cmdWrapper, 'utf8'), windowsChrysCmdContents(resolve(binary)))
    assert.equal(await readFile(posixWrapper, 'utf8'), windowsChrysPosixContents(resolve(binary)))

    resolvedSource = cmdWrapper
    assert.equal((await chrysCommandEnvironment(binary, mockRun, false, { platform: 'win32', windowsAppsDir: appsDir })).state, 'ready')

    resolvedSource = join(root, 'other', 'icode.exe')
    await assert.rejects(
      chrysCommandEnvironment(binary, mockRun, true, { platform: 'win32', windowsAppsDir: appsDir }),
      /another instance/,
    )

    resolvedSource = null
    effectiveEntries = ['C:\\Windows\\System32']
    await assert.rejects(
      chrysCommandEnvironment(binary, mockRun, true, { platform: 'win32', windowsAppsDir: appsDir }),
      /is not on the Windows PATH/,
    )
    await assert.rejects(
      chrysCommandEnvironment(binary, mockRun, true, { platform: 'win32', windowsAppsDir: join(root, 'missing-winapps') }),
      /WindowsApps directory is unavailable/,
    )

    assert.equal(await removeManagedWindowsChrysCommand(binary, { platform: 'win32', windowsAppsDir: appsDir }), true)
    await assert.rejects(stat(cmdWrapper), { code: 'ENOENT' })
    await assert.rejects(stat(posixWrapper), { code: 'ENOENT' })

    await writeFile(cmdWrapper, '@echo off\r\necho foreign\r\n')
    await writeFile(posixWrapper, '#!/bin/sh\necho foreign\n')
    assert.equal(await removeManagedWindowsChrysCommand(binary, { platform: 'win32', windowsAppsDir: appsDir }), false)
    assert.equal(await readFile(cmdWrapper, 'utf8'), '@echo off\r\necho foreign\r\n')
    assert.equal(await readFile(posixWrapper, 'utf8'), '#!/bin/sh\necho foreign\n')

    assert.equal(
      resolveUserCliCommand(
        { commandPath: 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\icode-teams.cmd' },
        { Path: 'C:\\Windows\\System32;%LOCALAPPDATA%\\Microsoft\\WindowsApps', LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
        'win32',
      ),
      'icode-teams',
    )
    assert.equal(
      resolveUserCliCommand(
        { commandPath: 'D:\\iCodeTeams\\bin\\icode-teams.cmd' },
        { Path: 'C:\\Windows\\System32' },
        'win32',
      ),
      'D:\\iCodeTeams\\bin\\icode-teams.cmd',
    )
    assert.equal(
      resolveUserCliCommand(
        { commandPath: 'D:\\My Teams\\bin\\icode-teams.cmd' },
        { Path: 'C:\\Windows\\System32' },
        'win32',
      ),
      '"D:\\My Teams\\bin\\icode-teams.cmd"',
    )
  } finally {
    if (previousSystemRoot === undefined) delete process.env.SystemRoot
    else process.env.SystemRoot = previousSystemRoot
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('iCode Windows PATH verification reads the console host result through the shared runner', { category: 'unit', reason: 'The Windows PATH probe parses the PowerShell result; a detached console host loses that output, so the runner must keep a Windows child attached.', skip: process.platform !== 'win32' }, async () => {
  const powershell = join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const result = await runChrysCommand(powershell, ['-NoProfile', '-NonInteractive', '-Command', '@{ready=$true} | ConvertTo-Json -Compress'], { timeoutMs: 30_000, maxOutputBytes: 4096, rejectTruncated: true })
  assert.equal(result.code, 0)
  assert.equal((JSON.parse(result.output) as { ready?: boolean }).ready, true)
})

caseTest('iCode Windows PATH verification resolves the command to its first login match', { category: 'unit', reason: 'A login resolves a command name to its first PATH match, so a duplicate launcher later on PATH must not be reported as another instance.', skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-icode-windows-path-'))
  try {
    const name = `teams-icode-probe-${Date.now()}.exe`
    const first = join(root, 'first'), second = join(root, 'second')
    await mkdir(first); await mkdir(second)
    await writeFile(join(first, name), '')
    await writeFile(join(second, name), '')
    const binary = join(first, name)
    assert.equal((await chrysCommandEnvironment(binary, runChrysCommand, false, { platform: 'win32', userPath: `${first};${second}` })).state, 'ready')
    await assert.rejects(chrysCommandEnvironment(binary, runChrysCommand, false, { platform: 'win32', userPath: `${second};${first}` }), /another instance/)
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

caseTest('iCode Windows WindowsApps configuration creates .cmd and POSIX wrappers and verifies against PATH without writing registry', { category: 'unit', reason: 'Configuring creates managed wrappers in WindowsApps and verifies command resolution via Get-Command without modifying HKCU\\Environment\\Path.', skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-icode-windows-config-'))
  try {
    const name = `teams-icode-probe-${Date.now()}.exe`
    const directory = join(root, 'bin')
    const appsDir = join(root, 'WindowsApps')
    await mkdir(directory)
    await mkdir(appsDir)
    await writeFile(join(directory, name), '')
    const binary = join(directory, name)
    assert.equal((await chrysCommandEnvironment(binary, runChrysCommand, false, { platform: 'win32', userPath: appsDir, windowsAppsDir: appsDir })).state, 'not-configured')
    assert.equal((await chrysCommandEnvironment(binary, runChrysCommand, true, { platform: 'win32', userPath: appsDir, windowsAppsDir: appsDir })).state, 'ready')
    assert.equal(await removeManagedWindowsChrysCommand(binary, { platform: 'win32', windowsAppsDir: appsDir }), true)
    assert.equal((await chrysCommandEnvironment(binary, runChrysCommand, false, { platform: 'win32', userPath: appsDir, windowsAppsDir: appsDir })).state, 'not-configured')
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

caseTest('Windows non-ASCII icode.cmd wrapper fails with nonzero exit code when target executable is missing', { category: 'unit', reason: 'Runs the generated PowerShell-backed icode.cmd wrapper via cmd.exe on real Windows to verify missing targets never silently exit 0.', skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-cmd-missing-'))
  try {
    const nonAsciiTarget = join(root, '目录', 'missing-icode.exe')
    const icodeCmd = join(root, 'icode.cmd')
    await writeFile(icodeCmd, windowsChrysCmdContents(nonAsciiTarget), 'utf8')
    const icodeResult = await runChrysCommand('cmd.exe', ['/c', icodeCmd, '--version'], { timeoutMs: 20_000, maxOutputBytes: 8192, rejectTruncated: true })
    assert.notEqual(icodeResult.code, 0, 'missing non-ASCII iCode target must fail with nonzero exit code')
    assert.match(icodeResult.output, /Missing iCode executable/)
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

caseTest('iCode Windows WindowsApps configuration rejects unavailable WindowsApps and never shadows a higher-priority competing launcher', { category: 'unit', reason: 'When WindowsApps is missing from PATH or a competing launcher precedes it, configuring must fail explicitly without touching the registry.', skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-icode-windows-shadow-'))
  try {
    const name = `teams-icode-probe-${Date.now()}.exe`
    const directory = join(root, 'bin'), competing = join(root, 'competing'), appsDir = join(root, 'WindowsApps')
    await mkdir(directory); await mkdir(competing); await mkdir(appsDir)
    await writeFile(join(directory, name), '')
    await writeFile(join(competing, name), '')
    const binary = join(directory, name)
    await assert.rejects(chrysCommandEnvironment(binary, runChrysCommand, true, { platform: 'win32', userPath: `${competing};${appsDir}`, windowsAppsDir: appsDir }), /another instance/)
    await assert.rejects(chrysCommandEnvironment(binary, runChrysCommand, true, { platform: 'win32', userPath: 'C:\\teams-absent', windowsAppsDir: appsDir }), /is not on the Windows PATH/)
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

caseTest('a plugin Worker finds uv through the Windows search path under either environment spelling', { category: 'unit', reason: 'A plugin runs in a Worker whose `process.env` is a plain copy of the block its parent was given, so cmd.exe hands it `Path` while a POSIX shell hands it `PATH`. A fixed-spelling read finds no uv at all there and the uv installation is then classified as an external launcher with unknown paths; the search path must resolve under both spellings.', skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-icode-worker-path-'))
  try {
    const bin = join(root, 'bin')
    await mkdir(bin)
    await writeFile(join(bin, 'uv.exe'), '')
    const entry = join(root, 'icode.exe')
    const bundled = await build({
      entryPoints: [resolve('business/domain/agent-adapter-icode/src/client/runtime.ts')], bundle: true, write: false, format: 'esm', platform: 'node',
    })
    const runtimeFile = join(root, 'runtime.mjs')
    await writeFile(runtimeFile, bundled.outputFiles[0]!.text)
    const workerFile = join(root, 'worker.mjs')
    await writeFile(workerFile, `
      import { parentPort, workerData } from 'node:worker_threads'
      import { uvToolInventory } from ${JSON.stringify(pathToFileURL(runtimeFile).href)}
      const run = async (command, args) => args[0] === 'tool' && args[1] === 'list'
        ? { code: 0, output: 'icode-tui v0.30.0 (' + workerData.toolRoot + ')\\n- icode (' + workerData.entry + ')\\n' }
        : { code: 0, output: 'uv 0.12.0' }
      const inventory = await uvToolInventory({ run })
      parentPort.postMessage({ ok: inventory.ok, entries: inventory.ok ? [...inventory.entries.keys()] : inventory.error })
    `)
    for (const spelling of ['PATH', 'Path']) {
      const worker = new Worker(pathToFileURL(workerFile), { env: { [spelling]: bin }, workerData: { entry, toolRoot: join(root, 'tools') } })
      const [message] = await once(worker, 'message') as [{ ok: boolean; entries: string[] | string }]
      await worker.terminate()
      assert.equal(message.ok, true, `${spelling}: ${JSON.stringify(message.entries)}`)
      assert.deepEqual(message.entries, [resolve(entry)], `${spelling} must resolve the same uv inventory`)
    }
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

caseTest('Windows bound work CLI validates the real user SID before loading runtime ports', { category: 'unit', reason: 'Exercises the actual Windows owner probe against independently obtained OS identity and rejects a different SID.', skip: process.platform !== 'win32' }, async () => {
  const { realpath } = await import('node:fs/promises')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams bound % ! & 中文 ')))
  try {
    await mkdir(join(root, 'state'))
    const binding = { schemaVersion: 1, root, profile: 'test', platform: 'win32', scope: 'user', owner: await currentInstallationOwner(), serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin/icode-teams-test.cmd') }
    const file = join(root, 'state/client-management.json')
    await writeFile(file, JSON.stringify(binding))
    await writeFile(join(root, 'state/client.env'), `ICODE_INSTALL_ROOT=${root}\nICODE_PROFILE=test\nICODE_CORE_PORT=57831\nICODE_DAEMON_PORT=57832\nICODE_UI_PORT=57833\n`)
    assert.equal((await readBoundInstallation(root, 'test')).binding.owner, binding.owner)
    const launcher = await readInstallationLauncher(root)
    assert.deepEqual(launcher?.invocation, {
      command: join(root, 'runtime/node.exe'),
      args: [join(root, 'app/dist/deploy/platform-command.js'), root, 'client-cli', 'cli/index.js', '--installation', root, 'test'],
    })
    await writeFile(file, JSON.stringify({ ...binding, owner: binding.owner === 'S-1-5-21-1-2-3-999999' ? 'S-1-5-21-1-2-3-999998' : 'S-1-5-21-1-2-3-999999' }))
    await assert.rejects(readBoundInstallation(root, 'test'), /installation owner/)
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

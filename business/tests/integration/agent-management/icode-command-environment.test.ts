// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, flowTest, checkpoint as assert, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir, userInfo } from 'node:os'
import { basename, join } from 'node:path'
import { chrysCommandEnvironment } from '../../../domain/agent-adapter-icode/src/client/command-environment.js'
import { chrysPlatform, ChrysRuntime, defaultActiveProcesses, extractInstaller, runChrysCommand } from '../../../domain/agent-adapter-icode/src/client/runtime.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import type { ChrysRelease } from '../../../domain/agent-adapter-icode/src/shared/chrys.js'

const hermeticPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

caseTest('iCode PATH configuration survives a fresh login and preserves shell content without duplicates', { category: 'unit', reason: 'Real login shells and isolated home directories verify the OS adapter without changing a user installation.', skip: process.platform !== 'linux' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-icode-login-'))
  const previousPath = process.env.PATH
  process.env.PATH = hermeticPath
  try {
    const home = join(root, "user home's")
    const directory = join(home, '.local/bin')
    await mkdir(directory, { recursive: true })
    const binary = join(directory, 'icode')
    await writeFile(binary, '#!/bin/sh\nprintf "icode-ok\\n"\n', { mode: 0o755 })
    const profile = join(home, '.bash_profile')
    const preserved = '# user settings\nexport TEAMS_ICODE_USER_SETTING=keep\n'
    await writeFile(profile, preserved)
    const options = { home, shell: '/bin/bash' }
    assert.equal((await chrysCommandEnvironment(binary, runChrysCommand, false, options)).state, 'not-configured')
    assert.equal((await chrysCommandEnvironment(binary, runChrysCommand, true, options)).state, 'ready')
    const first = await readFile(profile, 'utf8')
    assert.ok(first.startsWith(preserved))
    assert.equal((await chrysCommandEnvironment(binary, runChrysCommand, true, options)).state, 'ready')
    assert.equal(await readFile(profile, 'utf8'), first)
    const login = await runChrysCommand('/bin/bash', ['-lc', 'icode; printf "%s\\n" "$TEAMS_ICODE_USER_SETTING"'], { env: { HOME: home, PATH: '/usr/bin:/bin' }, timeoutMs: 5000 })
    assert.match(login.output, /icode-ok\nkeep/)
    const otherHome = join(root, 'other-user')
    await mkdir(otherHome)
    const other = await runChrysCommand('/bin/bash', ['-lc', 'command -v icode'], { env: { HOME: otherHome, PATH: '/usr/bin:/bin' }, timeoutMs: 5000 })
    assert.equal(other.code, 1)
    assert.equal(other.output.trim(), '')
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('A verified iCode installation reports environment failure and repairs PATH without reinstalling', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'teams-icode-environment-failure-'))
  const observed = observedTestContext('icode-environment-failure-test')
  const previousHome = process.env.HOME
  const previousPath = process.env.PATH
  const home = join(root, 'home')
  await mkdir(home)
  process.env.HOME = home
  process.env.PATH = hermeticPath
  let runtime: ChrysRuntime | undefined
  try {
    const packageRoot = join(root, 'package')
    await mkdir(packageRoot)
    await writeFile(join(packageRoot, 'icode'), '#!/bin/sh\nif [ "$1" = --version ]; then echo 1.0.0; elif [ "$1" = --help ]; then echo current-user-icode-ok; fi\nexit 0\n', { mode: 0o755 })
    const archive = join(root, 'icode.tar.gz')
    const packed = await runChrysCommand('tar', ['-czf', archive, '-C', packageRoot, 'icode'], { timeoutMs: 5000 })
    if (packed.code !== 0) throw new Error('Fixture archive failed')
    const bytes = await readFile(archive)
    const platform = chrysPlatform()
    const releases: ChrysRelease[] = [{ version: '1.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `1.0.0:${platform}`, platform, fileName: 'icode.tar.gz', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), url: 'https://fixture.example/icode.tar.gz' }] }]
    const shell = userInfo().shell ?? '/bin/bash'
    const profile = join(home, basename(shell) === 'zsh' ? '.zprofile' : basename(shell) === 'bash' ? '.bash_profile' : '.profile')
    await mkdir(profile)
    let downloads = 0
    const options = { gateway: { async download(_feature: string, _url: string, destination: string) { downloads++; await copyFile(archive, destination); return { size: bytes.length } } }, dataDir: join(root, 'state'), binaryPath: join(home, '.local/bin/icode'), nativeEnvironment: true, activeProcesses: async () => false, trace: observed.context.observe }
    runtime = new ChrysRuntime(options)
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (check: Assertions) => {
      check.equal((runtime as any).managesUserCommand(), true)
      const started = await runtime!.start('1.0.0', { releases })
      const operation = await waitFor(() => runtime!.getOperation(started.id), value => value.result === 'failed', 'command environment failure')
      check.equal(operation.state, 'finished')
      check.equal(operation.installationEffect, 'target-verified')
      check.equal(operation.issue?.code, 'command-environment')
      check.equal(operation.cleanupComplete, true)
      check.equal(operation.actualVersion, '1.0.0')
      check.equal(operation.issue?.code, 'command-environment')
      check.equal(operation.installationEffect, 'target-verified')
      check.match(operation.error!, /Command environment configuration failed/)
      const status = await runtime!.status()
      check.equal(status.installed, true)
      check.equal(status.version, '1.0.0')
      check.equal(status.commandEnvironment?.state, 'failed')
      const unreachable = await runtime!.launchInstructions(home)
      check.equal(unreachable.entry, options.binaryPath)
      check.ok(unreachable.command.includes(options.binaryPath), 'the guide names the verified entry by path')
      await runtime!.stop()
      await rm(profile, { recursive: true })
      runtime = new ChrysRuntime(options)
      const pending = await runtime.operationSnapshot()
      check.equal(pending.operation?.id, started.id)
      check.equal(pending.operation?.result, 'failed')
      check.equal(pending.actions.retry, false)
      check.equal(pending.actions.recover, false)
      check.equal(pending.actions.reconcile, false)
      check.equal((await runtime.configureEnvironment()).state, 'ready')
      check.equal((await runtime.status()).version, '1.0.0')
      const saved = JSON.parse(await readFile(join(options.dataDir, 'operations', 'upgrade.json'), 'utf8')).records
      check.equal(saved.length, 1)
      check.equal(saved[0].id, started.id)
      check.equal(saved[0].result, 'completed')
      check.equal(saved[0].error, undefined)
      check.equal(saved[0].issue, undefined)
      check.ok(operation.proof?.launcher)
      check.equal(saved[0].proof.launcher, operation.proof?.launcher)
      check.equal(downloads, 1, 'repairing command configuration must not reinstall the program')
      runtime.adoptInstallation(options.binaryPath, 'pyapp', undefined, { config: join(home, '.chrys'), sessionRoot: join(home, '.chrys') })
      const guide = await runtime.launchInstructions(home)
      check.equal(guide.command, 'icode')
      check.equal(guide.entry, options.binaryPath)
      check.equal(guide.config, join(home, '.chrys'))
      const login = await runChrysCommand(shell, ['-lic', guide.command + ' --help'], { env: { HOME: home, PATH: '/usr/bin:/bin' }, timeoutMs: 5000 })
      check.equal(login.code, 0)
      check.match(login.output, /current-user-icode-ok/)
      const project = join(home, 'project')
      await mkdir(project)
      const projectGuide = await runtime.launchInstructions(project)
      check.equal(projectGuide.command, `cd '${project}' &&\nicode`)
    })
  } finally {
    await runtime?.stop(); await observed.context.fiber.dispose()
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('iCode PATH configuration reports invalid profiles and command conflicts without replacing them', { category: 'unit', reason: 'Isolated files verify explicit failure for damaged blocks, links, and another selected command.', skip: process.platform !== 'linux' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-icode-login-errors-'))
  const previousPath = process.env.PATH
  process.env.PATH = hermeticPath
  try {
    const directory = join(root, '.local/bin')
    await mkdir(directory, { recursive: true })
    const binary = join(directory, 'icode')
    await writeFile(binary, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const profile = join(root, '.bash_profile')
    const options = { home: root, shell: '/bin/bash' }
    await writeFile(profile, '# >>> Teams Chrys PATH >>>\n')
    await assert.rejects(chrysCommandEnvironment(binary, runChrysCommand, true, options), /Invalid Teams PATH block/)
    assert.equal(await readFile(profile, 'utf8'), '# >>> Teams Chrys PATH >>>\n')
    await rm(profile)
    await symlink(binary, profile)
    await assert.rejects(chrysCommandEnvironment(binary, runChrysCommand, true, options), /regular file owned/)
    await rm(profile)
    await writeFile(profile, 'icode() { printf other; }\n')
    await assert.rejects(chrysCommandEnvironment(binary, runChrysCommand, true, options), /another instance or a shell alias/)
    assert.equal(await readFile(profile, 'utf8'), 'icode() { printf other; }\n')
    await assert.rejects(chrysCommandEnvironment(binary, runChrysCommand, true, { home: root, shell: '/bin/fish' }), /not supported/)
    await rm(profile); await mkdir(profile)
    await assert.rejects(chrysCommandEnvironment(binary, runChrysCommand, true, options), /regular file owned/)
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('iCode process scanning selects the current system user and still blocks that user’s active sessions', { category: 'unit', reason: 'Verifies the OS command boundary exposed by installing for a second Linux user while root runs iCode.', skip: process.platform === 'win32' }, async () => {
  const execute = async (command: string, args: string[]) => {
    assert.equal(command, 'ps')
    assert.deepEqual(args, ['-U', String(process.getuid!()), '-o', 'pid=,ppid=,tty=,comm=,args='])
    return { code: 0, output: '100 1 ? icode icode\n' }
  }
  assert.equal(await defaultActiveProcesses(join(homedir(), '.local/bin/icode'), process.platform, execute), true)
})

flowTest('Headless iCode startup guidance preserves the selected isolated configuration without launching a session', { category: 'business', skip: process.platform !== 'linux' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'teams-icode-guide-'))
  const observed = observedTestContext('icode-guidance-test')
  const oldDisplay = process.env.DISPLAY
  const oldWayland = process.env.WAYLAND_DISPLAY
  delete process.env.DISPLAY; delete process.env.WAYLAND_DISPLAY
  let runtime: ChrysRuntime | undefined
  try {
    const binary = join(root, "icode's launcher")
    await writeFile(binary, '#!/bin/sh\nif [ "$1" = --version ]; then echo 0.22.6; else printf "%s\\n" "$HOME" "$XDG_CONFIG_HOME" "$PWD"; fi\n', { mode: 0o755 })
    runtime = new ChrysRuntime({ gateway: { async download() { throw new Error('not used') } }, dataDir: join(root, 'state'), binaryPath: binary, runtimeRoot: root, trace: observed.context.observe })
    runtime.adoptInstallation(binary, 'teams-legacy', root, { config: join(root, 'home/.chrys'), sessionRoot: join(root, 'home/.chrys') })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read' }, async (check: Assertions) => {
      const status = await runtime!.status()
      check.equal(status.launch?.mode, 'instructions')
      check.equal(status.commandEnvironment?.state, 'isolated')
      const guide = await runtime!.launchInstructions(root)
      check.equal(guide.config, join(root, 'home/.chrys'))
      check.equal(guide.entry, binary)
      const result = await runChrysCommand('/bin/sh', ['-c', guide.command], { timeoutMs: 5000 })
      check.equal(result.code, 0)
      check.deepEqual(result.output.trim().split('\n'), [join(root, 'home'), join(root, 'config'), root])
      await check.rejects(runtime!.launch(root), /no desktop terminal/)
      await check.rejects(runtime!.configureEnvironment(), /Only the current user/)
    })
  } finally {
    if (oldDisplay === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = oldDisplay
    if (oldWayland === undefined) delete process.env.WAYLAND_DISPLAY; else process.env.WAYLAND_DISPLAY = oldWayland
    await runtime?.stop(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('iCode official icode archives have one unambiguous launcher across platforms', { category: 'unit', reason: 'Real tar fixtures reproduce the official 0.28.0 executable name and reject missing or ambiguous archive entry points.', skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-icode-official-archive-'))
  try {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const source = join(root, platform), suffix = platform === 'win32' ? '.exe' : ''
      await mkdir(source)
      const archive = join(root, `${platform}.tar.gz`), log = join(root, `${platform}.log`)
      await writeFile(join(source, `icode${suffix}`), 'official archive fixture')
      assert.equal((await runChrysCommand('tar', ['-czf', archive, '-C', source, `icode${suffix}`], { timeoutMs: 5000 })).code, 0)
      const output = join(root, `${platform}-extract`)
      assert.equal(await extractInstaller(archive, output, platform, log), join(output, `icode${suffix}`))
      await writeFile(join(source, `chrys${suffix}`), 'second launcher')
      assert.equal((await runChrysCommand('tar', ['-czf', archive, '-C', source, `icode${suffix}`, `chrys${suffix}`], { timeoutMs: 5000 })).code, 0)
      await assert.rejects(extractInstaller(archive, join(root, `${platform}-ambiguous`), platform, log), /exactly one launcher/)
      await writeFile(join(source, 'unknown'), 'unknown entry')
      assert.equal((await runChrysCommand('tar', ['-czf', archive, '-C', source, 'unknown'], { timeoutMs: 5000 })).code, 0)
      await assert.rejects(extractInstaller(archive, join(root, `${platform}-missing`), platform, log), /exactly one launcher/)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

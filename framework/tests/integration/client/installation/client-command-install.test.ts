// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { localOperation } from '../../../../../operations/tests/support/applications/deployment/local-operation-flow.js'
import { businessTest, caseTest, flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { activateAssets, commandContents, legacyWindowsCommandContents, legacyWindowsCommandScriptContents, prepareAssets, removeCommand, restoreAssets, windowsCommandContents, windowsCommandScriptPath, windowsPosixCommandContents, windowsPosixCommandPath } from '../../../../client/installation/src/management/assets.js'
import { buildWindowsInstallationProtectionScript, isWindowsAppsDirectory, protectWindowsInstallationPaths } from '../../../../client/installation/src/full-installation-assets.js'
import { checkBinding, type InstallationBinding } from '../../../../client/installation/src/management/installation.js'
import { CliRegistry } from '../../../../client/cli/src/registry.js'
import { registerManagementCommands } from '../../../../client/cli/src/management/commands.js'
import { acquireManagementLock } from '../../../../client/installation/src/management/lock.js'
import { unitName, serviceLabel } from '../../../../client/installation/src/management/service-definition.js'

const exec = promisify(execFile)

caseTest('same-profile instances have separate native service and command names', { category: 'unit', reason: 'Names are persisted contracts for native service managers and CLI entrypoints.' }, () => {
  const base: InstallationBinding = { schemaVersion: 1, root: '/one root', profile: 'test', platform: 'linux', scope: 'user', owner: '501', serviceDirectory: '/units', commandPath: '/bin/icode-teams-test-a' }
  const a = { ...base, instance: 'a' }, b = { ...base, root: '/two root', instance: 'b', commandPath: '/bin/icode-teams-test-b' }
  checkpoint.equal(unitName(a, 'daemon'), 'icode-teams-test-a-daemon.service')
  checkpoint.equal(unitName(b, 'daemon'), 'icode-teams-test-b-daemon.service')
  checkpoint.equal(unitName(base, 'daemon'), 'icode-teams-test-daemon.service')
  checkpoint.equal(serviceLabel(a, 'gateway'), 'ai.icode-teams-test-a.gateway')
  checkpoint.notEqual(commandContents(a), commandContents(b))
  checkpoint.match(commandContents({ ...a, platform: 'win32', owner: 'S-1-5-21-1-2-3-1001', commandPath: 'C:\\bin\\icode-teams-test-a.cmd' }), /icode-teams-test-a\.command\.ps1/)
})

flowTest('same-profile instance command ownership survives removal of its neighbor', { category: 'business' }, async (flow, t) => {
  const { home, test: base } = await fixture(t)
  const first = { ...base, instance: 'first', commandPath: join(home, 'bin', `icode-teams-test-first${process.platform === 'win32' ? '.cmd' : ''}`) }
  const second = { ...base, root: join(home, 'second root 测试'), instance: 'second', commandPath: join(home, 'bin', `icode-teams-test-second${process.platform === 'win32' ? '.cmd' : ''}`) }
  for (const binding of [first, second]) {
    await localOperation(flow, binding.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => { await assert.doesNotReject(prepareAssets(binding, home)) })
    await localOperation(flow, binding.root, 'client.assets.activate', 'ok', async (assert: Assertions) => { await assert.doesNotReject(activateAssets(binding.root)) })
  }
  const intact = await readFile(second.commandPath, 'utf8')
  await localOperation(flow, first.root, 'client.assets.remove-command', 'ok', async (assert: Assertions) => { await assert.doesNotReject(removeCommand(first)) })
  await localOperation(flow, second.root, 'client.assets.remove-command', 'ok', async (assert: Assertions) => {
    assert.equal(await readFile(second.commandPath, 'utf8'), intact)
    await assert.rejects(readFile(first.commandPath), { code: 'ENOENT' })
    await assert.doesNotReject(removeCommand(second))
  })
})

flowTest('main command rename commits, rolls back and uninstalls with its bound assets on every platform', { category: 'business' }, async (flow, t) => {
  const { home, test: base } = await fixture(t)
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    const extension = platform === 'win32' ? '.cmd' : ''
    const previous: InstallationBinding = { ...base, platform, instance: 'main', root: join(home, platform),
      owner: platform === 'win32' ? 'S-1-5-21-1-2-3-1001' : '501', commandPath: join(home, platform, 'bin', `icode-teams-test-main${extension}`) }
    const binding = { ...previous, commandPath: join(home, platform, 'bin', `icode-teams-main${extension}`) }
    const oldPaths = [previous.commandPath, ...(platform === 'win32' ? [windowsPosixCommandPath(previous), windowsCommandScriptPath(previous)] : [])]
    const newPaths = [binding.commandPath, ...(platform === 'win32' ? [windowsPosixCommandPath(binding), windowsCommandScriptPath(binding)] : [])]
    await localOperation(flow, binding.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => { await assert.doesNotReject(prepareAssets(previous, home)) })
    await localOperation(flow, binding.root, 'client.assets.activate', 'ok', async (assert: Assertions) => { await assert.doesNotReject(activateAssets(binding.root)) })
    const metadataPath = join(binding.root, 'state/client-management.json')
    const before = await readFile(metadataPath, 'utf8')
    const oldContents = await Promise.all(oldPaths.map(path => readFile(path, 'utf8')))
    await localOperation(flow, binding.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => {
      await prepareAssets(binding, home)
      assert.equal(await readFile(metadataPath, 'utf8'), before)
      for (const path of oldPaths) assert.ok(await readFile(path, 'utf8'))
    })
    await localOperation(flow, binding.root, 'client.assets.activate', 'ok', async (assert: Assertions) => {
      await activateAssets(binding.root)
      assert.deepEqual(JSON.parse(await readFile(metadataPath, 'utf8')), binding)
      assert.equal(await readFile(binding.commandPath, 'utf8'), commandContents(binding))
      for (const path of oldPaths) await assert.rejects(readFile(path), { code: 'ENOENT' })
      if (platform === 'win32') {
        assert.match(await readFile(binding.commandPath, 'utf8'), /icode-teams-main\.command\.ps1/)
        assert.equal(await readFile(newPaths[1], 'utf8'), windowsPosixCommandContents(binding))
        assert.equal(await readFile(newPaths[2], 'utf8'), windowsCommandContents(binding))
      }
    })
    await localOperation(flow, binding.root, 'client.assets.restore', 'ok', async (assert: Assertions) => {
      await restoreAssets(binding.root)
      assert.equal(await readFile(metadataPath, 'utf8'), before)
      for (let i = 0; i < oldPaths.length; i++) assert.equal(await readFile(oldPaths[i], 'utf8'), oldContents[i])
      for (const path of newPaths) await assert.rejects(readFile(path), { code: 'ENOENT' })
    })
    await localOperation(flow, binding.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => { await assert.doesNotReject(prepareAssets(binding, home)) })
    await localOperation(flow, binding.root, 'client.assets.activate', 'ok', async (assert: Assertions) => { await assert.doesNotReject(activateAssets(binding.root)) })
    await localOperation(flow, binding.root, 'client.assets.remove-command', 'ok', async (assert: Assertions) => {
      await removeCommand(binding)
      for (const path of [...oldPaths, ...newPaths]) await assert.rejects(readFile(path), { code: 'ENOENT' })
    })
  }
})

flowTest('main command rename refuses modified commands, occupied destinations and unrelated binding changes', { category: 'business' }, async (flow, t) => {
  const { home, test: base } = await fixture(t)
  const previous: InstallationBinding = { ...base, platform: 'linux', owner: '501', instance: 'main', commandPath: join(home, 'bin', 'icode-teams-test-main') }
  const binding = { ...previous, commandPath: join(home, 'bin', 'icode-teams-main') }
  await localOperation(flow, binding.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => { await assert.doesNotReject(prepareAssets(previous, home)) })
  await localOperation(flow, binding.root, 'client.assets.activate', 'ok', async (assert: Assertions) => { await assert.doesNotReject(activateAssets(binding.root)) })
  await writeFile(previous.commandPath, 'user edited command')
  await localOperation(flow, binding.root, 'client.assets.prepare', 'error', async (assert: Assertions) => {
    await assert.rejects(prepareAssets(binding, home), /ownership or contents changed/)
    assert.equal(await readFile(previous.commandPath, 'utf8'), 'user edited command')
  })
  await writeFile(previous.commandPath, commandContents(previous))
  await writeFile(binding.commandPath, 'another installation')
  await localOperation(flow, binding.root, 'client.assets.prepare', 'error', async (assert: Assertions) => {
    await assert.rejects(prepareAssets(binding, home), /belongs to another installation/)
    assert.equal(await readFile(binding.commandPath, 'utf8'), 'another installation')
  })
  await rm(binding.commandPath)
  await localOperation(flow, binding.root, 'client.assets.prepare', 'error', async (assert: Assertions) => {
    await assert.rejects(prepareAssets({ ...binding, owner: '9999' }, home), /binding conflicts/)
  })
  await localOperation(flow, binding.root, 'client.assets.prepare', 'error', async (assert: Assertions) => {
    await assert.rejects(prepareAssets({ ...binding, commandPath: join(home, 'elsewhere', 'icode-teams-main') }, home), /binding conflicts/)
  })
  await localOperation(flow, binding.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => { await assert.doesNotReject(prepareAssets(binding, home)) })
  await localOperation(flow, binding.root, 'client.assets.activate', 'ok', async (assert: Assertions) => { await assert.doesNotReject(activateAssets(binding.root)) })
  await writeFile(previous.commandPath, 'concurrently created command')
  await localOperation(flow, binding.root, 'client.assets.restore', 'error', async (assert: Assertions) => {
    await assert.rejects(restoreAssets(binding.root), /changed during rollback/)
    assert.equal(await readFile(previous.commandPath, 'utf8'), 'concurrently created command')
  })
})
async function fixture(t: { after(fn: () => Promise<unknown>): unknown }) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'icode command home-')))
  t.after(() => rm(home, { recursive: true, force: true }))
  const windowsSid = process.platform === 'win32' ? (await exec('powershell.exe', ['-NoProfile', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'])).stdout.trim() : undefined
  const binding = (profile: 'prod' | 'test'): InstallationBinding => ({
    schemaVersion: 1, root: join(home, `${profile} root 测试`), profile,
    platform: process.platform as InstallationBinding['platform'], scope: 'user',
    owner: process.platform === 'win32' ? windowsSid! : String(process.getuid!()), serviceDirectory: join(home, 'services'),
    commandPath: join(home, 'bin', `icode-teams${profile === 'test' ? '-test' : ''}${process.platform === 'win32' ? '.cmd' : ''}`),
  })
  return { home, prod: binding('prod'), test: binding('test') }
}

flowTest('command asset transaction preserves both profiles, custom roots and rollback ownership', { category: 'business' }, async (flow, t) => {
  const { home, prod, test: testing } = await fixture(t)
  for (const binding of [prod, testing]) {
    await localOperation(flow, binding.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => { await assert.doesNotReject(prepareAssets(binding, home)) })
    await localOperation(flow, binding.root, 'client.assets.activate', 'ok', async (assert: Assertions) => {
      await activateAssets(binding.root)
      assert.equal(await readFile(binding.commandPath, 'utf8'), commandContents(binding))
    })
  }
  const prodCommand = await readFile(prod.commandPath, 'utf8')
  const old = commandContents(testing).replace('--installation', '--previous-installation')
  await writeFile(testing.commandPath, old)
  await localOperation(flow, testing.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => { await assert.doesNotReject(prepareAssets(testing, home)) })
  await localOperation(flow, testing.root, 'client.assets.activate', 'ok', async (assert: Assertions) => { await assert.doesNotReject(activateAssets(testing.root)) })
  await localOperation(flow, testing.root, 'client.assets.restore', 'ok', async (assert: Assertions) => {
    await restoreAssets(testing.root)
    assert.equal(await readFile(testing.commandPath, 'utf8'), old)
  })
  await localOperation(flow, testing.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => { await assert.doesNotReject(prepareAssets(testing, home)) })
  await localOperation(flow, testing.root, 'client.assets.activate', 'ok', async (assert: Assertions) => { await assert.doesNotReject(activateAssets(testing.root)) })
  await localOperation(flow, testing.root, 'client.assets.remove-command', 'ok', async (assert: Assertions) => {
    await removeCommand(testing)
    assert.equal(await readFile(prod.commandPath, 'utf8'), prodCommand)
    await assert.rejects(readFile(testing.commandPath), { code: 'ENOENT' })
  })
  const otherRoot = join(home, 'other')
  await localOperation(flow, otherRoot, 'client.assets.prepare', 'error', async (assert: Assertions) => { await assert.rejects(prepareAssets({ ...prod, root: otherRoot }, home), /another installation/) })
  await writeFile(prod.commandPath, 'unrelated user command')
  await localOperation(flow, prod.root, 'client.assets.prepare', 'error', async (assert: Assertions) => { await assert.rejects(prepareAssets(prod, home), /another installation/) })
})

flowTest('partial asset activation restores the previous command and never overwrites concurrent edits', { category: 'business' }, async (flow, t) => {
  const { home, prod } = await fixture(t)
  await localOperation(flow, prod.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => { await assert.doesNotReject(prepareAssets(prod, home)) })
  await mkdir(prod.commandPath, { recursive: true })
  await localOperation(flow, prod.root, 'client.assets.activate', 'error', async (assert: Assertions) => { await assert.rejects(activateAssets(prod.root), /non-file/) })
  await rm(prod.commandPath, { recursive: true })
  await localOperation(flow, prod.root, 'client.assets.restore', 'ok', async (assert: Assertions) => {
    await restoreAssets(prod.root)
    await assert.rejects(readFile(join(prod.root, 'state/client-management.json')), { code: 'ENOENT' })
  })
  await localOperation(flow, prod.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => { await assert.doesNotReject(prepareAssets(prod, home)) })
  await localOperation(flow, prod.root, 'client.assets.activate', 'ok', async (assert: Assertions) => { await assert.doesNotReject(activateAssets(prod.root)) })
  await writeFile(prod.commandPath, 'user replaced command')
  await localOperation(flow, prod.root, 'client.assets.restore', 'error', async (assert: Assertions) => {
    await assert.rejects(restoreAssets(prod.root), /changed during rollback/)
    assert.equal(await readFile(prod.commandPath, 'utf8'), 'user replaced command')
  })
})

flowTest('management kernel lock excludes a concurrent operation and releases on completion', { category: 'business' }, async (flow, t) => {
  const { prod } = await fixture(t)
  await mkdir(join(prod.root, 'state'), { recursive: true })
  let release!: () => Promise<void>
  const acquired = await localOperation(flow, prod.root, 'client.management.lock.acquire', 'ok', async (assert: Assertions) => {
    release = await acquireManagementLock(prod.root)
    assert.equal(typeof release, 'function')
  })
  let leaseId = String(acquired.find(record => record.kind === 'span')?.attributes?.['lease.id'])
  try {
    await localOperation(flow, prod.root, 'client.management.lock.acquire', 'error', async (assert: Assertions) => { await assert.rejects(acquireManagementLock(prod.root), /lock failed/) })
    await rename(join(prod.root, 'state'), join(prod.root, 'previous-state'))
    await mkdir(join(prod.root, 'state'))
    await localOperation(flow, prod.root, 'client.management.lock.acquire', 'error', async (assert: Assertions) => {
      await assert.rejects(acquireManagementLock(prod.root), /lock failed/, 'state replacement must not replace the held management lock')
    })
  } finally {
    await localOperation(flow, prod.root, 'client.management.lock.release', 'ok', async (assert: Assertions) => { await assert.doesNotReject(release()) }, { 'lease.id': leaseId })
  }
  const reacquired = await localOperation(flow, prod.root, 'client.management.lock.acquire', 'ok', async (assert: Assertions) => {
    release = await acquireManagementLock(prod.root)
    assert.equal(typeof release, 'function')
  })
  leaseId = String(reacquired.find(record => record.kind === 'span')?.attributes?.['lease.id'])
  await localOperation(flow, prod.root, 'client.management.lock.release', 'ok', async (assert: Assertions) => { await assert.doesNotReject(release()) }, { 'lease.id': leaseId })
})

flowTest('command transaction journal restores a prior command after activation process crashes', { category: 'business' }, async (flow, t) => {
  const { home, prod } = await fixture(t)
  const prepare = async () => { await localOperation(flow, prod.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => { await assert.doesNotReject(prepareAssets(prod, home)) }) }
  await prepare()
  await localOperation(flow, prod.root, 'client.assets.activate', 'ok', async (assert: Assertions) => { await assert.doesNotReject(activateAssets(prod.root)) })
  const old = commandContents(prod).replace('--installation', '--old-installation')
  await writeFile(prod.commandPath, old)
  await prepare()
  const module = new URL('../../../../client/installation/src/management/assets.ts', import.meta.url).href
  await localOperation(flow, prod.root, 'client.assets.activate', 'ok', async (assert: Assertions) => {
    await assert.rejects(exec(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      `const {activateAssets} = await import(${JSON.stringify(module)}); await activateAssets(process.argv[1]); process.kill(process.pid, 'SIGKILL');`, prod.root]))
    assert.equal(await readFile(prod.commandPath, 'utf8'), commandContents(prod))
  })
  await localOperation(flow, prod.root, 'client.assets.restore', 'ok', async (assert: Assertions) => {
    await restoreAssets(prod.root)
    assert.equal(await readFile(prod.commandPath, 'utf8'), old)
  })
})

flowTest('management commands reject the root installation transaction before reading state', { category: 'business' }, async (flow, t) => {
  const { prod } = await fixture(t)
  await mkdir(prod.root, { recursive: true })
  await writeFile(join(prod.root, 'base-install.pending'), '')
  const registry = new CliRegistry()
  registerManagementCommands(registry, prod.root, 'prod')
  await localOperation(flow, prod.root, 'client.management.dispatch', 'error', async (assert: Assertions) => {
    await assert.rejects(registry.run(['status'], 'icode-teams'), /installation transaction is pending: base-install.pending/)
  }, { action: 'status', profile: 'prod' })
})


flowTest('named macOS command assets keep instance ownership and leave shell startup files unchanged', { category: 'business' }, async (flow, t) => {
  const { home, prod } = await fixture(t)
  const binding = checkBinding({ ...prod, platform: 'darwin', scope: 'user', owner: '501', instance: 'e2e-one', commandPath: join(home, 'bin/icode-teams-e2e-one') })
  await writeFile(join(home, '.zshrc'), 'user configuration\n')
  await localOperation(flow, binding.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => { await assert.doesNotReject(prepareAssets(binding, home)) })
  await localOperation(flow, binding.root, 'client.assets.activate', 'ok', async (assert: Assertions) => {
    await activateAssets(binding.root)
    assert.equal(await readFile(join(home, '.zshrc'), 'utf8'), 'user configuration\n')
    await assert.rejects(readFile(join(home, '.profile')), { code: 'ENOENT' })
    assert.equal(JSON.parse(await readFile(join(binding.root, 'state/client-management.json'), 'utf8')).instance, 'e2e-one')
  })
  await localOperation(flow, binding.root, 'client.assets.prepare', 'error', async (assert: Assertions) => { await assert.rejects(prepareAssets({ ...binding, instance: 'e2e-two' }, home), /binding conflicts/) })
  await localOperation(flow, binding.root, 'client.assets.remove-command', 'ok', async (assert: Assertions) => { await assert.doesNotReject(removeCommand(binding)) })
  for (const instance of ['', '../outside', 'with space', 'a'.repeat(33), 'line\nbreak']) {
    await localOperation(flow, binding.root, 'client.assets.prepare', 'error', async (assert: Assertions) => { await assert.rejects(prepareAssets({ ...binding, instance }, home), /instance/) })
  }
  await localOperation(flow, binding.root, 'client.assets.prepare', 'error', async (assert: Assertions) => { await assert.rejects(prepareAssets({ ...binding, platform: 'linux' }, home), /binding conflicts/) })
})

flowTest('Windows asset preparation rejects legacy SYSTEM bindings and owner conflicts', { category: 'business' }, async (flow, t) => {
  const { home } = await fixture(t)
  const binding: InstallationBinding = { schemaVersion: 1, platform: 'win32', root: join(home, 'migration'), profile: 'test', scope: 'user', owner: 'S-1-5-21-1-2-3-1001', serviceDirectory: '\\', commandPath: join(home, 'commands', 'icode-teams-test.cmd') }
  const legacy = { ...binding, scope: 'system', owner: 'SYSTEM' } as InstallationBinding
  const metadata = join(binding.root, 'state/client-management.json')
  await mkdir(join(binding.root, 'state'), { recursive: true })
  await mkdir(join(home, 'commands'))
  await writeFile(metadata, JSON.stringify(legacy))
  await writeFile(binding.commandPath, commandContents(legacy))
  await localOperation(flow, binding.root, 'client.assets.prepare', 'error', async (assert: Assertions) => {
    await assert.rejects(prepareAssets(binding, home), /user SID binding/)
  })
  await writeFile(metadata, JSON.stringify(binding))
  await localOperation(flow, binding.root, 'client.assets.prepare', 'error', async (assert: Assertions) => {
    await assert.rejects(prepareAssets({ ...binding, owner: 'S-1-5-21-1-2-3-1002' }, home), /conflicts/)
  })
})

flowTest('legacy Windows iCodeTeamsCommands installation migrates command.ps1 into install root and rolls back cleanly', { category: 'business' }, async (flow, t) => {
  const { home } = await fixture(t)
  const legacyDir = join(home, 'iCodeTeamsCommands')
  const binding: InstallationBinding = {
    schemaVersion: 1, platform: 'win32', root: join(home, 'Teams 旧安装'), profile: 'test', scope: 'user',
    serviceManager: 'node', owner: 'S-1-5-21-1-2-3-1001', serviceDirectory: legacyDir,
    commandPath: join(legacyDir, 'icode-teams-test.cmd'),
  }
  const legacyCmd = legacyWindowsCommandContents(binding)
  const legacyPsPath = join(legacyDir, 'icode-teams-test.command.ps1')
  const legacyPs = legacyWindowsCommandScriptContents(binding)
  await mkdir(join(binding.root, 'state'), { recursive: true })
  await mkdir(legacyDir, { recursive: true })
  await writeFile(join(binding.root, 'state/client-management.json'), JSON.stringify(binding))
  await writeFile(binding.commandPath, legacyCmd)
  await writeFile(legacyPsPath, legacyPs)
  await localOperation(flow, binding.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => {
    await assert.doesNotReject(prepareAssets(binding, home))
  })
  await localOperation(flow, binding.root, 'client.assets.activate', 'ok', async (assert: Assertions) => {
    await activateAssets(binding.root)
    assert.equal(await readFile(binding.commandPath, 'utf8'), commandContents(binding))
    assert.equal(await readFile(windowsPosixCommandPath(binding), 'utf8'), windowsPosixCommandContents(binding))
    assert.equal(await readFile(windowsCommandScriptPath(binding), 'utf8'), windowsCommandContents(binding))
    await assert.rejects(readFile(legacyPsPath), { code: 'ENOENT' })
  })
  await localOperation(flow, binding.root, 'client.assets.restore', 'ok', async (assert: Assertions) => {
    await restoreAssets(binding.root)
    assert.equal(await readFile(binding.commandPath, 'utf8'), legacyCmd)
    assert.equal(await readFile(legacyPsPath, 'utf8'), legacyPs)
    await assert.rejects(readFile(windowsPosixCommandPath(binding)), { code: 'ENOENT' })
    await assert.rejects(readFile(windowsCommandScriptPath(binding)), { code: 'ENOENT' })
  })
  await localOperation(flow, binding.root, 'client.assets.remove-command', 'ok', async (assert: Assertions) => {
    await removeCommand(binding)
    await assert.rejects(readFile(binding.commandPath), { code: 'ENOENT' })
    await assert.rejects(readFile(legacyPsPath), { code: 'ENOENT' })
  })
})

caseTest('protectWindowsInstallationPaths explicitly refuses to rewrite ACLs on WindowsApps', {
  category: 'unit', reason: 'WindowsApps is an OS-managed user executable folder whose ACL must never be modified by the installer.',
}, async () => {
  checkpoint.equal(isWindowsAppsDirectory('C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps'), true)
  checkpoint.equal(isWindowsAppsDirectory('C:/Users/alice/AppData/Local/Microsoft/WindowsApps/'), true)
  checkpoint.equal(isWindowsAppsDirectory('C:\\Users\\alice\\AppData\\Local\\iCodeTeamsCommands'), false)
  await checkpoint.rejects(
    protectWindowsInstallationPaths('D:\\iCodeTeams', 'S-1-5-21-1-2-3-1001', 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps'),
    /refusing to modify ACLs on WindowsApps/,
  )
  const nodeScript = buildWindowsInstallationProtectionScript('C:\\iCodeTeams', 'S-1-5-21-1-2-3-1001')
  checkpoint.match(nodeScript, /Join-Path \$Root 'state'/)
  checkpoint.match(nodeScript, /Join-Path \$Root 'logs'/)
  checkpoint.match(nodeScript, /Join-Path \$Root 'client-management\.lock'/)
  checkpoint.match(nodeScript, /Join-Path \$Root 'client-startup\.lock'/)
  checkpoint.equal(nodeScript.includes('WindowsApps'), false)
  const customBinScript = buildWindowsInstallationProtectionScript('C:\\iCodeTeams', 'S-1-5-21-1-2-3-1001', 'C:\\Users\\alice\\AppData\\Local\\iCodeTeamsCommands')
  checkpoint.match(customBinScript, /iCodeTeamsCommands/)
  const generatedCmd = commandContents({
    schemaVersion: 1,
    root: 'C:\\Users\\测试\\iCodeTeams',
    profile: 'prod',
    platform: 'win32',
    scope: 'user',
    owner: 'S-1-5-21-1-2-3-1001',
    serviceDirectory: 'C:\\Users\\测试\\iCodeTeams\\services',
    commandPath: 'C:\\Users\\测试\\AppData\\Local\\Microsoft\\WindowsApps\\icode-teams.cmd',
  })
  checkpoint.match(generatedCmd, /\$ErrorActionPreference='Stop'/)
  checkpoint.match(generatedCmd, /Missing command script:/)
  checkpoint.match(generatedCmd, /if\(-not \$\? -and \$null -eq \$LASTEXITCODE\)\{exit 1\}/)
})

caseTest('management CLI uninstall subcommand delegates directly to the standalone native uninstall script', {
  category: 'unit', reason: 'Verifies thin CLI wrapper argument forwarding and missing-script error without running a full client lifecycle.',
}, async t => {
  const { prod } = await fixture(t)
  await mkdir(prod.root, { recursive: true })
  const registry = new CliRegistry()
  registerManagementCommands(registry, prod.root, 'prod')
  await checkpoint.rejects(registry.run(['uninstall'], 'icode-teams'), /uninstall script is missing/)
  if (process.platform !== 'win32') {
    const marker = join(prod.root, 'delegated-args.txt')
    await writeFile(join(prod.root, 'uninstall.sh'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${marker.replaceAll("'", "'\\''")}'\n`, { mode: 0o755 })
    const result = await registry.run(['uninstall', '--purge', '--force'], 'icode-teams')
    checkpoint.equal(result.exitCode, 0)
    const args = (await readFile(marker, 'utf8')).trim().split('\n')
    checkpoint.deepEqual(args, ['--root', prod.root, '--profile', 'prod', '--purge', '--force'])
  }
})

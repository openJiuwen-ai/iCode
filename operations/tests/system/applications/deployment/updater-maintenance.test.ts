// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { strict as assert } from 'node:assert'
import { mkdtemp, mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import { installUpdater } from '../../../../applications/deployment/install/server/install-updater.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'

caseTest('updater maintenance preserves a ready Host and verifies the new process', { category: 'trace-contract', reason: 'A test-only updater delivery must preserve frozen Host preparation and actual process identity.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-updater-maintenance-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const payload = join(root, 'payload'), systemdDir = join(root, 'systemd'), release = '1.0.0-test.99'
  const id = `${'a'.repeat(64)}.host`, bundle = Buffer.from('diagnostic-updater')
  const digest = sha256(bundle)
  await mkdir(payload); await mkdir(systemdDir)
  await mkdir(join(root, 'host-update-operations'))
  await symlink('deployments/old.host', join(root, 'current'))
  await writeFile(join(root, 'stack.env'), `ICODE_DEPLOYMENT_ENVIRONMENT=test\nICODE_DEPLOYMENT_ROOT=${root}\n`)
  const previous = await readFile(join(root, 'stack.env'), 'utf8')
  await writeFile(join(systemdDir, 'icode-teams-updater@.service'), '[Service]\nExecStart=/usr/bin/node /opt/icode-teams/%i/current/server-updater.js\n')
  await writeFile(join(payload, 'server-install.json'), JSON.stringify({ version: release, updaterSha256: digest }))
  await writeFile(join(payload, 'server-updater.js'), bundle)
  const record = join(root, 'host-update-operations', `${id}.json`)
  for (const [componentId, digest] of [['control-host', '3'.repeat(64)], ['business-host', '4'.repeat(64)]]) {
    const directory = join(root, 'components', componentId), target = join(directory, 'releases', digest)
    await mkdir(target, { recursive: true }); await symlink(join('releases', digest), join(directory, 'current'))
    await writeFile(join(directory, 'identity.env'), `ICODE_COMPONENT_VERSION=1.0.0\nICODE_COMPONENT_SHA256=${digest}\n`)
  }
  const deployment = { id, contractVersion: 3, components: [{ componentId: 'control-host',
    from: { sha256: '3'.repeat(64) }, to: { sha256: '1'.repeat(64) } }],
    coordinated: { planId: 'd'.repeat(64), preparationId: 'e'.repeat(64), action: 'prepare' } }
  await mkdir(join(root, 'components/control-host/releases', '1'.repeat(64)), { recursive: true })
  const intent = sha256(Buffer.from(JSON.stringify({ planId: deployment.coordinated.planId, preparationId: deployment.coordinated.preparationId,
    components: deployment.components.map(component => ({ componentId: component.componentId, from: component.from.sha256, to: component.to.sha256 })) })))
  const ready = { phase: 'ready', intent, preparedDigests: { 'control-host': sha256(Buffer.from('[]')) }, previous: {
    'control-host': { target: `releases/${'3'.repeat(64)}`, identity: `ICODE_COMPONENT_VERSION=1.0.0\nICODE_COMPONENT_SHA256=${'3'.repeat(64)}\n` },
  }, deployment }
  await writeFile(record, JSON.stringify(ready))
  let active = true, processId = 111, starts = 0
  let runningEntry = join(root, 'current', 'server-updater.js')
  const calls: string[] = []
  const execute = async (command: string, args: string[]) => {
    calls.push(`${command} ${args.join(' ')}`)
    if (command === '/usr/bin/node') return 'v20.19.2'
    if (args.includes('--property=UnitFileState')) return 'enabled'
    if (args.includes('--property=ActiveState')) return active ? 'active' : 'inactive'
    if (args.includes('--property=MainPID')) return String(processId)
    if (args[0] === 'stop') { active = false; return '' }
    if (args[0] === 'start') {
      starts++; active = true; processId++
      const override = await readFile(join(systemdDir, 'icode-teams-updater@test.service.d', '10-icode-updater-release.conf'), 'utf8').catch(() => '')
      runningEntry = override ? override.split('ExecStart=/usr/bin/node ')[1].split('\n')[0] : join(root, 'current', 'server-updater.js')
      return ''
    }
    if (args[0] === 'daemon-reload') return ''
    throw new Error('unexpected command')
  }
  const base = { release, payload, expectedSha256: digest, root, systemdDir, detailed: true,
    readProcessCmdline: async () => ['/usr/bin/node', runningEntry] }
  const commandCount = calls.length
  await writeFile(join(root, 'stack.env'), previous + 'ICODE_INSTANCE_PURPOSE=main\r\n')
  await assert.rejects(installUpdater({ ...base, dryRun: true }, execute), /TEST installation/)
  assert.equal(calls.length, commandCount, 'MAIN must never address the hard-coded TEST updater unit')
  await writeFile(join(root, 'stack.env'), previous)
  const before = await readFile(record)
  const config = await readFile(join(root, 'stack.env'))
  await writeFile(record, JSON.stringify({ ...ready, preparedDigests: { 'control-host': '0'.repeat(64) } }))
  await assert.rejects(installUpdater({ ...base, dryRun: true }, execute), /candidate digest mismatch/)
  await writeFile(record, JSON.stringify({ ...ready, phase: 'preparing' }))
  await assert.rejects(installUpdater({ ...base, dryRun: true }, execute), /blocks maintenance/)
  await writeFile(record, before)
  assert.equal((await installUpdater({ ...base, dryRun: true }, execute)).pid, 0)
  let failStart = true
  const failing = async (command: string, args: string[]) => {
    if (command === 'systemctl' && args[0] === 'start' && failStart) { failStart = false; throw new Error('injected restart failure') }
    return execute(command, args)
  }
  await assert.rejects(installUpdater(base, failing), /injected restart failure/)
  assert.equal(active, true)
  await assert.rejects(readFile(join(systemdDir, 'icode-teams-updater@test.service.d', '10-icode-updater-release.conf')), { code: 'ENOENT' })
  const installed = await installUpdater(base, execute)
  assert.equal(installed.pid, 113)
  assert.equal(installed.sha256, digest)
  assert.equal(starts, 2)
  assert.equal(await readlink(join(root, 'current')), 'deployments/old.host')
  assert.deepEqual(await readFile(record), before)
  assert.deepEqual(await readFile(join(root, 'stack.env')), config)
  assert.match(await readFile(join(systemdDir, 'icode-teams-updater@test.service.d', '10-icode-updater-release.conf'), 'utf8'), /updater-releases/)
  assert.match(await readFile(join(systemdDir, 'icode-teams-updater@test.service.d', '10-icode-updater-release.conf'), 'utf8'), /Environment=ICODE_UPDATER_DIAGNOSTICS=detailed/)
  assert.ok(calls.filter(call => call.includes('stop')).length >= 2)

  assert.equal((await installUpdater(base, execute)).pid, installed.pid)
  assert.equal(starts, 2)

  await writeFile(record, JSON.stringify(ready))
  const previousDropin = await readFile(join(systemdDir, 'icode-teams-updater@test.service.d', '10-icode-updater-release.conf'))
  const nextRelease = '1.0.0-test.100', nextBundle = Buffer.from('next-diagnostic-updater')
  const nextDigest = sha256(nextBundle)
  await writeFile(join(payload, 'server-install.json'), JSON.stringify({ version: nextRelease, updaterSha256: nextDigest }))
  await writeFile(join(payload, 'server-updater.js'), nextBundle)
  const changed = async (command: string, args: string[]) => {
    if (command === 'systemctl' && args[0] === 'stop') await writeFile(record, JSON.stringify({ ...ready, phase: 'applying' }))
    return execute(command, args)
  }
  await assert.rejects(installUpdater({ ...base, release: nextRelease, expectedSha256: nextDigest }, changed), /blocks maintenance/)
  assert.deepEqual(await readFile(join(systemdDir, 'icode-teams-updater@test.service.d', '10-icode-updater-release.conf')), previousDropin)
  assert.equal(active, true)
  await writeFile(record, JSON.stringify(ready))
  const nextTarget = join(root, 'updater-releases', nextRelease, 'server-updater.js')
  await assert.rejects(installUpdater({ ...base, release: nextRelease, expectedSha256: nextDigest,
    readProcessCmdline: async () => ['/usr/bin/node', runningEntry === nextTarget ? '/wrong-entry' : runningEntry] }, execute), /running updater identity differs/)
  assert.deepEqual(await readFile(join(systemdDir, 'icode-teams-updater@test.service.d', '10-icode-updater-release.conf')), previousDropin)
  assert.equal(active, true)
})

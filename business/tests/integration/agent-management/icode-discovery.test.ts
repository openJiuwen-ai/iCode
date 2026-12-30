// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { copyFile, chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { discoverChrys, discoverChrysCandidates, inspectChrys, isolatedDiscoveryEntries, readSelectedChrys, saveSelectedChrys } from '../../../domain/agent-adapter-icode/src/client/discovery.js'
import { chrysHookBindings } from '../../../domain/agent-adapter-icode/src/client/hook-writer.js'
import { managedRootName } from '../../../domain/agent-adapter-icode/src/client/managed-root.js'
import { ChrysRuntime, chrysEnvironment, hostPyappDataRoot, materializeChrysRoot, officialChrysBinaryPath, probeChrysVersion } from '../../../domain/agent-adapter-icode/src/client/runtime.js'
import { build } from 'esbuild'
import { createHash, randomUUID } from 'node:crypto'
import { bindManagedRuntime, inspectManagedRuntime } from '../../../domain/agent-adapter-icode/src/client/managed-runtime.js'
import { pathToFileURL } from 'node:url'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { writeNativeExecutable } from '../../../../engineering/testing/native-executable-fixture.js'
import { testGate, waitFor } from '../../../../engineering/testing/async.js'
import type { ChrysOperationSnapshot } from '../../../domain/agent-adapter-icode/src/shared/chrys.js'
import { captureDataIdentity, captureInstallationProof } from '../../../domain/agent-adapter-icode/src/client/installation-verification.js'
import { saveInstallTarget, saveOperationHistory } from '../../../domain/agent-adapter-icode/src/client/runtime-storage.js'
import { acquireChrysLock } from '../../../domain/agent-adapter-icode/src/client/operation-lock.js'

function isolateUserHome(root: string) {
  const saved = {
    HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    PATH: process.env.PATH,
  }
  const home = join(root, 'home')
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.LOCALAPPDATA = join(home, 'AppData', 'Local')
  process.env.APPDATA = join(home, 'AppData', 'Roaming')
  delete process.env.XDG_DATA_HOME
  delete process.env.XDG_CONFIG_HOME
  delete process.env.XDG_CACHE_HOME
  if (process.platform !== 'win32') process.env.PATH = '/usr/bin:/bin'
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

caseTest('Non-default iCode task checks, recovery and abandonment stay on the recorded installation', {
  category: 'unit', reason: 'Two local launchers and persisted maintenance records exercise lifecycle dispatch, startup verification and read-only default selection.', timeout: 60_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-operation-owner-'))
  const restoreHome = isolateUserHome(root), observed = observedTestContext('icode-operation-owner')
  const home = process.env.ICODE_CHRYS_HOME, binary = process.env.ICODE_CHRYS_BINARY
  const name = process.platform === 'win32' ? 'icode.exe' : 'icode'
  const a = join(root, 'bin', name), b = join(root, 'second', name)
  const dataPaths = { config: join(root, 'config'), sessionRoot: join(root, 'sessions') }
  try {
    process.env.ICODE_CHRYS_HOME = root
    delete process.env.ICODE_CHRYS_BINARY
    for (const dir of [dirname(a), dirname(b), dataPaths.config, dataPaths.sessionRoot]) await mkdir(dir)
    for (const [entry, version] of [[a, '1.0.1'], [b, '1.0.0']]) {
      const report = { ...dataPaths, version, python: process.execPath, prefix: join(root, 'runtime') }
      await writeNativeExecutable(entry, `#!${process.execPath}\nconsole.log(process.argv[2] === 'self' ? ${JSON.stringify(JSON.stringify(report))} : '${version}')`)
    }
    const bundle = await build({ entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'], define: { BUNDLE_VERSION: '"test"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } })
    const file = join(root, 'lifecycle.mjs')
    await writeFile(file, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(file).href)
    for (const scenario of ['startup', 'recover', 'legacy', 'abandon']) {
      const dataDir = join(root, scenario), id = randomUUID()
      await mkdir(join(dataDir, 'operations'), { recursive: true })
      await writeFile(join(dataDir, 'known-entries.json'), JSON.stringify({ entries: [b] }))
      if (scenario !== 'legacy') await saveSelectedChrys(dataDir, a)
      const selected = await readSelectedChrys(dataDir)
      const proof = await captureInstallationProof({ entry: b, root, dataPaths, dataOperationId: id, version: '1.0.0', effect: 'unchanged' })
      await saveOperationHistory(join(dataDir, 'operations', 'upgrade.json'), new Map(), {
        id, installationEntry: b, state: 'installing', installationEffect: 'unverified', toVersion: '2.0.0', previousMethod: 'pyapp',
        startedAt: new Date().toISOString(), verificationScope: scenario === 'legacy' ? undefined : 'installation',
        proof: scenario === 'startup' ? proof : undefined,
        recoveryTarget: { entry: b, root, dataPaths, dataIdentity: await captureDataIdentity(dataPaths), dataOperationId: id, identity: { directory: proof.directory, launcher: proof.launcher } },
      })
      const gate = scenario === 'startup' || scenario === 'abandon' ? testGate<string[]>(t, scenario) : undefined
      const lifecycle = await createChrysLifecycle(observed.context, { dataDir }, gate?.enter)
      const settled = () => waitFor(() => lifecycle.call({ action: 'operation-current' }), (snapshot: ChrysOperationSnapshot) => !snapshot.active, scenario)
      const readDuringCheck = async () => {
        checkpoint.deepEqual(await gate!.entered, [b])
        const { status } = await lifecycle.call({ action: 'status', fresh: true })
        checkpoint.equal(status.discovery.selected, a)
        checkpoint.equal(status.installation.entry, a)
        checkpoint.equal(status.version, '1.0.1')
        checkpoint.equal(status.commandEnvironment.directory, dirname(a))
        checkpoint.equal(status.operationOwner, b)
        checkpoint.equal((await lifecycle.probeStatus()).status.installation.entry, a)
        checkpoint.equal((await lifecycle.probeStatus(true)).status.discovery.selected, a)
        checkpoint.equal((await lifecycle.call({ action: 'operation-current' })).active, true)
        gate!.release()
      }
      try {
        if (scenario === 'startup') await readDuringCheck()
        const initial = await settled()
        if (scenario === 'startup') {
          checkpoint.equal(initial.operation?.state, 'finished')
          checkpoint.equal(initial.operation?.actualVersion, '1.0.0')
        } else {
          const { status } = await lifecycle.call({ action: 'status', fresh: true })
          checkpoint.equal(status.operationOwner, b)
          checkpoint.equal((await settled()).actions.recover, true)
          await lifecycle.call({ action: 'operation-reconcile', operationId: id, requestId: randomUUID() })
          checkpoint.equal((await settled()).actions.recover, true)
          await lifecycle.call({ action: 'status', fresh: true })
          if (scenario === 'abandon') {
            await lifecycle.call({ action: 'operation-abandon', operationId: id })
            await readDuringCheck()
            const result = (await settled()).operation
            checkpoint.ok(result?.abandonedAt)
            checkpoint.equal(result?.state, 'finished')
            checkpoint.equal(result?.actualVersion, '1.0.0')
          } else {
            const submit = (expectedEntry: string) => lifecycle.call({ action: 'upgrade', expectedEntry, version: '2.0.0', recoveryOf: id, acknowledged: true, requestId: randomUUID() }, async () => ({ releases: [] }))
            checkpoint.ok((await submit(a)).rejected)
            const { operation } = await submit(b)
            checkpoint.equal(operation?.recoveryOf, id)
            checkpoint.equal(operation?.installationEntry, b)
            await settled()
          }
        }
        checkpoint.deepEqual(await readSelectedChrys(dataDir), selected)
      } finally { gate?.release(); await lifecycle.stop() }
    }
    const uv = join(root, 'uv-old', name)
    for (const scenario of ['interrupted', 'rollback-failed']) {
      const dataDir = join(root, scenario), id = randomUUID()
      await mkdir(join(dataDir, 'operations'), { recursive: true })
      await saveSelectedChrys(dataDir, uv)
      await saveInstallTarget(dataDir, a, root)
      const proof = await captureInstallationProof({ entry: a, root, dataPaths, dataOperationId: id, version: '1.0.1', effect: 'target-verified' })
      await saveOperationHistory(join(dataDir, 'operations', 'upgrade.json'), new Map(), {
        id, installationEntry: uv, resultEntry: uv, state: 'installing', installationEffect: 'unverified', previousMethod: 'uv',
        startedAt: new Date().toISOString(), verificationScope: 'installation', toVersion: '1.0.1',
        proof: scenario === 'interrupted' ? proof : undefined,
        recoveryTarget: { entry: a, root, dataPaths, dataOperationId: id, identity: { directory: proof.directory, launcher: proof.launcher } },
      })
      const release = scenario === 'interrupted' ? await acquireChrysLock(join(dirname(a), '.chrys-management.lock')) : undefined
      const lifecycle = await createChrysLifecycle(observed.context, { dataDir })
      const settled = () => waitFor(() => lifecycle.call({ action: 'operation-current' }), (s: ChrysOperationSnapshot) => !s.active, scenario)
      try {
        try {
          const initial = await settled()
          if (release) checkpoint.equal(initial.operation?.issue?.code, 'maintenance-lock-busy')
          checkpoint.equal((await lifecycle.call({ action: 'status' })).status.operationOwner, a)
        } finally { await release?.() }
        await lifecycle.call({ action: release ? 'operation-reconcile' : 'operation-abandon', operationId: id, requestId: randomUUID() })
        const { operation } = await settled()
        checkpoint.equal(operation?.state, 'finished')
        checkpoint.equal(operation?.actualVersion, '1.0.1')
        checkpoint.equal(operation?.result, release ? 'completed' : 'failed')
        checkpoint.equal(Boolean(operation?.abandonedAt), !release)
        checkpoint.equal(operation?.installationEntry, uv)
        checkpoint.equal(operation?.resultEntry, a)
      } finally { await lifecycle.stop() }
    }
  } finally {
    if (home === undefined) delete process.env.ICODE_CHRYS_HOME
    else process.env.ICODE_CHRYS_HOME = home
    if (binary === undefined) delete process.env.ICODE_CHRYS_BINARY
    else process.env.ICODE_CHRYS_BINARY = binary
    restoreHome()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('external uv upgrades and explicit refresh update the selected installation without changing its entry', { category: 'business', timeout: 60_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-uv-external-upgrade-')), observed = observedTestContext('icode-uv-external-upgrade')
  const restoreHome = isolateUserHome(root)
  const keys = ['ICODE_CHRYS_HOME', 'ICODE_CHRYS_BINARY', 'ICODE_UV_BINARY', 'ICODE_INSTALL_ROOT'] as const
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  const entry = join(root, process.platform === 'win32' ? 'icode.exe' : 'icode'), uv = join(root, process.platform === 'win32' ? 'uv.exe' : 'uv')
  const venv = join(root, 'venv'), python = join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'), state = join(root, 'state.json')
  const configRoot = join(root, 'config'), dataDir = join(root, 'plugin'), report = { version: '0.33.0', python, prefix: venv, config: configRoot, sessionRoot: configRoot, fail: false }
  let lifecycle: { call(input: unknown): Promise<any>; probeStatus(instancesOnly?: boolean): Promise<any>; stop(): Promise<void> } | undefined
  try {
    delete process.env.ICODE_CHRYS_HOME; delete process.env.ICODE_INSTALL_ROOT
    process.env.ICODE_CHRYS_BINARY = entry; process.env.ICODE_UV_BINARY = uv
    await mkdir(join(root, 'home'), { recursive: true })
    await mkdir(dirname(python), { recursive: true }); await mkdir(configRoot)
    await writeFile(state, JSON.stringify(report))
    await writeNativeExecutable(entry, `#!${process.execPath}\nprocess.exit(2)`)
    await writeNativeExecutable(uv, `#!${process.execPath}
const r=JSON.parse(require('node:fs').readFileSync(${JSON.stringify(state)},'utf8'));
if(r.fail){console.error('uv inventory denied');process.exit(4)}
console.log('icode-tui v'+r.version+' ('+${JSON.stringify(venv)}+')\\n- icode ('+${JSON.stringify(entry)}+')');
`)
    await writeNativeExecutable(python, `#!${process.execPath}\nconsole.log(require('node:fs').readFileSync(${JSON.stringify(state)},'utf8'))`)
    const manual = process.platform === 'win32' ? join(root, 'ICODE.exe') : entry
    const bundle = await build({ entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'], define: { BUNDLE_VERSION: '"test"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } })
    const moduleFile = join(root, 'lifecycle.mjs'); await writeFile(moduleFile, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(moduleFile).href)
    lifecycle = await createChrysLifecycle(observed.context, { dataDir })
    const read = (fresh = false) => observedOperation(flow, () => observed.records, { name: 'chrys.runtime.call', componentId: 'agent-adapter-icode', terminal: 'ok' }, async (assert: Assertions) => {
      const { status } = await lifecycle!.call({ action: 'status', fresh })
      assert.equal(status.discovery.selected, entry)
      assert.equal(status.discovery.state, 'single')
      assert.equal(status.version, report.version)
      assert.equal(status.discovery.installations[0].method, 'uv')
      assert.equal(status.discovery.installations[0].paths.config.path, report.config)
      assert.equal(status.installation.configDirectory, report.config)
    })
    let id: string | undefined
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.call', componentId: 'agent-adapter-icode', terminal: 'ok' }, async (assert: Assertions) => {
      const { status } = await lifecycle!.call({ action: 'locate', entry: manual })
      assert.equal(status.discovery.installations.length, 1)
      id = status.discovery.installations[0].entry
      assert.equal(id, status.discovery.selected)
      assert.equal(status.discovery.installations[0].method, 'uv')
    })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.call', componentId: 'agent-adapter-icode', terminal: 'ok' }, async (assert: Assertions) => {
      const { invocation } = await lifecycle!.call({ action: 'adapter.launch', id })
      assert.equal(invocation.command, entry)
    })
    await read()
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.call', componentId: 'agent-adapter-icode', terminal: 'ok' }, async (assert: Assertions) => {
      const { status } = await lifecycle!.probeStatus(true)
      assert.deepEqual(Object.keys(status), ['discovery'])
      assert.equal(status.discovery.selected, entry)
      assert.equal(status.discovery.installations[0].version, report.version)
      assert.equal(status.discovery.installations[0].paths.config.path, report.config)
    })
    report.version = '0.38.0'; await writeFile(state, JSON.stringify(report)); await read()
    report.config = join(root, 'new-config'); await mkdir(report.config)
    await writeFile(state, JSON.stringify(report)); await read(true)
    report.version = '0.39.0'; await writeFile(state, JSON.stringify(report)); await read()
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.call', componentId: 'agent-adapter-icode', terminal: 'ok' }, async (assert: Assertions) => {
      assert.deepEqual(await readSelectedChrys(dataDir), { state: 'absent' })
      assert.equal((await lifecycle!.call({ action: 'chrys.engine.locate', entry })).engine.version, '0.39.0')
    })
    await lifecycle!.stop()
    const operationId = randomUUID()
    await writeFile(join(dataDir, 'operations', 'history.json'), JSON.stringify([{ id: operationId, installationEntry: entry,
      phase: 'pending-confirmation', installationEffect: 'unverified', lastRecordedPhase: 'failed', startedAt: new Date().toISOString(), toVersion: '0.38.0' }]))
    await writeNativeExecutable(entry, '#!' + process.execPath + '\nconsole.log("0.39.0")')
    lifecycle = await createChrysLifecycle(observed.context, { dataDir })
    await waitFor(() => lifecycle!.call({ action: 'operation-current' }), value => !value.active, 'startup inspection finished')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.call', componentId: 'agent-adapter-icode', terminal: 'ok' }, async (assert: Assertions) => {
      const started = await lifecycle!.call({ action: 'operation-abandon', operationId, requestId: randomUUID() })
      assert.ok(started.operation.abandonedAt)
    })
    const result = await waitFor(() => lifecycle!.call({ action: 'operation-current' }), value => !value.active, 'external update verified')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.call', componentId: 'agent-adapter-icode', terminal: 'ok' }, async (assert: Assertions) => {
      assert.ok(result.operation.abandonedAt)
      assert.equal(result.operation.actualVersion, '0.39.0')
      assert.equal(result.operation.result, 'failed')
      assert.equal(result.actions.reconcile, false)
      assert.equal((await lifecycle!.call({ action: 'adapter.launch', id })).invocation.command, entry)
    })
  } finally {
    await lifecycle?.stop(); await observed.context.fiber.dispose()
    for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key] }
    restoreHome(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('iCode Skill presence uses filesystem candidates without running the engine', { category: 'unit', reason: 'A non-executable fixture can be discovered without probing versions, roles or configuration; missing entries and invalid file types remain distinguishable.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-skill-presence-'))
  try {
    const entry = join(root, 'icode.exe'), missing = join(root, 'missing.exe')
    await writeFile(entry, 'This fixture cannot be executed')
    const found = await discoverChrysCandidates({ entries: [entry, entry, missing] })
    checkpoint.deepEqual(found.map(item => item.candidate), [entry])
    checkpoint.deepEqual(await discoverChrysCandidates({ entries: [missing] }), [])
    await checkpoint.rejects(discoverChrysCandidates({ entries: [root] }), /not a file/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Discovery prioritizes the recorded launcher and keeps a single identity for selection and launch', {
  category: 'unit', reason: 'Use actual filesystem identities with isolated launchers and an inspector that never executes a program.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-selected-'))
  try {
    const folder = join(root, 'Tools')
    await mkdir(folder)
    const entry = join(folder, 'icode.exe'), other = join(root, 'other.exe')
    const preferred = process.platform === 'win32' ? join(root, 'tools', 'icode.exe') : join(root, 'manual')
    await writeFile(entry, 'launcher')
    await writeFile(other, 'other')
    if (process.platform !== 'win32') await symlink(entry, preferred)
    const inspect = async (path: string) => ({
      entry: path, target: await realpath(path), version: '1.0.0', method: 'pyapp' as const, environment: {}, owner: 'fixture', paths: {},
    })
    await saveSelectedChrys(root, preferred)
    const saved = await readSelectedChrys(root)
    if (saved.state !== 'selected') throw new Error('missing saved selection')
    const discovered = await discoverChrys({ entries: [other, entry], preferredEntry: saved.entry, inspect })
    checkpoint.equal(discovered.installations.length, 2)
    checkpoint.equal(discovered.selected, preferred)
    checkpoint.equal(discovered.installations.find(item => item.entry === discovered.selected)?.target, await realpath(entry))
    checkpoint.deepEqual(await readSelectedChrys(root), saved)
    const independent = await discoverChrys({ entries: [other], preferredEntry: entry, inspect })
    checkpoint.equal(independent.selected, entry)
    checkpoint.equal(independent.installations.length, 2)
    const lost = await discoverChrys({ entries: [other], preferredEntry: join(root, 'gone'), inspect })
    checkpoint.equal(lost.selected, undefined)
    checkpoint.equal(lost.installations[0]?.entry, other)
    const invalid = await discoverChrys({ entries: [other], preferredEntry: folder, inspect })
    checkpoint.equal(invalid.state, 'failed')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a late native inspection cannot overwrite an explicit refresh of the same uv installation', { category: 'unit', reason: 'Controlled interpreter replies test request ownership independently of UI generations, without replacing the launcher or interpreter.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-inspection-late-'))
  const entry = join(root, 'icode'), venv = join(root, 'venv'), python = join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
  const state = join(root, 'report.json'), started = join(root, 'started'), released = join(root, 'released')
  let first: ReturnType<typeof inspectChrys> | undefined
  try {
    await mkdir(dirname(python), { recursive: true }); await writeFile(entry, 'uv launcher')
    const report = { version: '0.38.0', python, prefix: venv, config: join(root, 'old'), sessionRoot: join(root, 'sessions'), held: true }
    await writeFile(state, JSON.stringify(report))
    await writeNativeExecutable(python, `#!${process.execPath}
const fs=require('node:fs'),r=JSON.parse(fs.readFileSync(${JSON.stringify(state)},'utf8'));
if(r.held){fs.writeFileSync(${JSON.stringify(started)},'ready');const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(released)})){clearInterval(timer);console.log(JSON.stringify(r))}},10)}
else console.log(JSON.stringify(r));
`)
    first = inspectChrys(entry, undefined, false, undefined, venv, 'full', { version: report.version })
    await waitFor(() => stat(started).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error }), Boolean, 'original native inspection started')
    report.config = join(root, 'new'); report.held = false; await writeFile(state, JSON.stringify(report))
    const refreshed = await inspectChrys(entry, undefined, false, undefined, venv, 'full', { version: report.version, fresh: true })
    checkpoint.equal(refreshed.paths.config.path, report.config)
    await writeFile(released, 'release')
    checkpoint.equal((await first).paths.config.path, join(root, 'old'))
    checkpoint.equal((await inspectChrys(entry, undefined, false, undefined, venv, 'full', { version: report.version })).paths.config.path, report.config)
    report.config = join(root, 'reinstalled'); await writeFile(state, JSON.stringify(report))
    await writeFile(join(venv, 'uv-receipt.toml'), 'version = 1')
    checkpoint.equal((await inspectChrys(entry, undefined, false, undefined, venv, 'full', { version: report.version })).paths.config.path, report.config)
  } finally {
    await writeFile(released, 'release'); await first; await rm(root, { recursive: true, force: true })
  }
})

caseTest('explicit isolated-root discovery includes isolated and official user iCode paths while an explicit override wins', { category: 'unit', reason: 'Mode B/C discovery under an explicit ICODE_CHRYS_HOME must find both isolated launchers and the host official installation, while an explicit ICODE_CHRYS_BINARY replaces those candidates with the operator choice without leaking the ambient environment.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-isolated-discovery-'))
  const previous = process.env.ICODE_CHRYS_BINARY
  try {
    const windows = isolatedDiscoveryEntries(root, 'win32', undefined)
    checkpoint.equal(windows[0], join(root, 'bin', 'icode.exe'))
    checkpoint.ok(windows.includes(officialChrysBinaryPath('win32')))
    checkpoint.equal(windows.some(item => item.endsWith('chrys.exe')), false)
    const linux = isolatedDiscoveryEntries(root, 'linux', undefined)
    checkpoint.ok(linux.includes(join(root, 'bin', 'icode')))
    checkpoint.ok(linux.includes(officialChrysBinaryPath('linux')))
    checkpoint.equal(linux.some(item => item.endsWith('/chrys')), false)
    const override = join(root, 'custom-icode.exe')
    checkpoint.deepEqual(isolatedDiscoveryEntries(root, 'win32', override), [resolve(override)])
    process.env.ICODE_CHRYS_BINARY = join(root, 'ambient-icode.exe')
    checkpoint.ok(isolatedDiscoveryEntries(root, 'win32', undefined).includes(officialChrysBinaryPath('win32')), 'the override is read by the caller, not from the ambient environment')
  } finally {
    if (previous === undefined) delete process.env.ICODE_CHRYS_BINARY
    else process.env.ICODE_CHRYS_BINARY = previous
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the managed install root keeps the icode name and still adopts a legacy chrys root', { category: 'unit', reason: 'The lifecycle chooses the managed root name once per start: a leftover <installRoot>/chrys from earlier builds keeps being used so existing installations do not vanish, and a fresh environment uses the product-named icode directory. Both paths go through the same real bundled lifecycle entry.', skip: process.platform === 'win32', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-managed-root-name-'))
  const observed = observedTestContext('icode-managed-root-name')
  const restoreHome = isolateUserHome(root)
  const saved = {
    ICODE_PROFILE: process.env.ICODE_PROFILE, ICODE_INSTALL_ROOT: process.env.ICODE_INSTALL_ROOT,
    ICODE_CHRYS_HOME: process.env.ICODE_CHRYS_HOME, ICODE_CHRYS_BINARY: process.env.ICODE_CHRYS_BINARY,
  }
  const installRoot = join(root, 'installation')
  const legacyEntry = join(installRoot, 'chrys', 'bin', 'icode')
  process.env.ICODE_PROFILE = 'test'
  process.env.ICODE_INSTALL_ROOT = installRoot
  delete process.env.ICODE_CHRYS_HOME
  delete process.env.ICODE_CHRYS_BINARY
  try {
    const bundle = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
      define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
    const moduleFile = join(root, 'lifecycle.mjs')
    await writeFile(moduleFile, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(moduleFile).href) as {
      createChrysLifecycle: (ctx: unknown, config: { dataDir: string }) => Promise<{ call: (input: unknown) => Promise<unknown> }>
    }
    const launcher = `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "0.29.2"; exit 0; fi\ncase "$4" in\n  *chrys.__version__*) printf '%s\\n' '{"version":"0.29.2","python":"${root}/python","prefix":"${root}/pyapp","config":"${root}/.chrys","sessionRoot":"${root}/sessions"}' ; exit 0 ;;\nesac\nexit 1\n`
    const dataDir = join(root, 'plugins', 'agent-adapter-icode', 'state')

    await mkdir(dirname(legacyEntry), { recursive: true })
    await writeFile(legacyEntry, launcher)
    await chmod(legacyEntry, 0o755)
    await mkdir(dataDir, { recursive: true })
    let lifecycle = await createChrysLifecycle(observed.context, { dataDir })
    let result = await lifecycle.call({ action: 'status' }) as {
      status: { installed: boolean; discovery: { state: string; selected?: string; installations: Array<{ entry: string }> } }
    }
    checkpoint.equal(result.status.discovery.state, 'single', 'the legacy root launcher is found')
    checkpoint.equal(result.status.discovery.selected, legacyEntry, 'the existing chrys-named installation is adopted, not orphaned by the rename')
    await observed.context.fiber.dispose()

    const freshRoot = join(root, 'fresh-installation')
    process.env.ICODE_INSTALL_ROOT = freshRoot
    const freshEntry = join(freshRoot, 'icode', 'bin', 'icode')
    await mkdir(dirname(freshEntry), { recursive: true })
    await writeFile(freshEntry, launcher)
    await chmod(freshEntry, 0o755)
    const freshObserved = observedTestContext('icode-managed-root-name-fresh')
    lifecycle = await createChrysLifecycle(freshObserved.context, { dataDir: join(root, 'plugins-fresh', 'agent-adapter-icode', 'state') })
    result = await lifecycle.call({ action: 'status' }) as {
      status: { installed: boolean; discovery: { state: string; selected?: string; installations: Array<{ entry: string }> } }
    }
    checkpoint.equal(result.status.discovery.state, 'single', 'the icode-named managed root is found in a fresh environment')
    checkpoint.equal(result.status.discovery.selected, freshEntry, 'a fresh managed installation lands under the icode-named directory')
    checkpoint.equal(await stat(join(freshRoot, 'chrys')).then(() => true, () => false), false, 'the legacy name is not created in a fresh environment')
    await freshObserved.context.fiber.dispose()

    const legacyDataRoot = join(root, 'legacy-data-installation')
    process.env.ICODE_INSTALL_ROOT = legacyDataRoot
    const legacyDataEntry = join(legacyDataRoot, 'icode', 'bin', 'icode')
    await mkdir(dirname(legacyDataEntry), { recursive: true })
    await writeFile(legacyDataEntry, launcher)
    await chmod(legacyDataEntry, 0o755)
    const legacyDataDir = join(root, 'plugins', 'agent-adapter-chrys', 'state')
    const legacyDataObserved = observedTestContext('icode-managed-root-name-legacy-data')
    lifecycle = await createChrysLifecycle(legacyDataObserved.context, { dataDir: legacyDataDir })
    result = await lifecycle.call({ action: 'status' }) as {
      status: { installed: boolean; discovery: { state: string; selected?: string; installations: Array<{ entry: string }> } }
    }
    checkpoint.equal(result.status.discovery.state, 'single', 'the install root is inferred from a legacy agent-adapter-chrys data directory too')
    checkpoint.equal(result.status.discovery.selected, legacyDataEntry)
    await legacyDataObserved.context.fiber.dispose()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restoreHome()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the managed root name is decided once and recorded so a running installation cannot be split across two roots', { category: 'unit', reason: 'The name is a fact of the machine, not of one read: deriving it from the filesystem on every start lets a later chrys directory under the same install root move a running installation to a root nothing has filled. The record is reused for its own install root only, a non-absent stat failure still fails, and a record for another install root is not reused.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-managed-root-record-'))
  try {
    const dataDir = join(root, 'state', 'plugins', 'agent-adapter-icode', 'data')
    const installRoot = join(root, 'installation')
    checkpoint.equal(await managedRootName(dataDir, installRoot), 'icode', 'a fresh installation root takes the product name')
    checkpoint.deepEqual(JSON.parse(await readFile(join(dataDir, 'managed-root.json'), 'utf8')), { schemaVersion: 1, installRoot, name: 'icode' }, 'the decision is recorded beside the plugin records')
    await mkdir(join(installRoot, 'chrys'), { recursive: true })
    checkpoint.equal(await managedRootName(dataDir, installRoot), 'icode', 'the recorded name wins over a chrys directory created afterwards')
    const legacyInstall = join(root, 'legacy-installation')
    await mkdir(join(legacyInstall, 'chrys'), { recursive: true })
    checkpoint.equal(await managedRootName(dataDir, legacyInstall), 'chrys', 'another installation root gets its own decision')
    checkpoint.deepEqual(JSON.parse(await readFile(join(dataDir, 'managed-root.json'), 'utf8')), { schemaVersion: 1, installRoot: legacyInstall, name: 'chrys' }, 'the record follows the installation root it describes')
    const plainFile = join(root, 'plain-file')
    await writeFile(plainFile, '')
    checkpoint.equal(await managedRootName(dataDir, join(plainFile, 'nested')), 'icode', 'ENOTDIR on the parent is absence, not a failure')
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const unreadable = join(root, 'unreadable')
      await mkdir(unreadable)
      await chmod(unreadable, 0o000)
      await checkpoint.rejects(managedRootName(dataDir, unreadable), 'a denied stat is a real failure and is not read as absence')
      await chmod(unreadable, 0o700)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('read-only status and probes never materialize an isolated root skeleton; explicit preparation enables probing and probe failures keep the launcher reason', { category: 'unit', reason: 'Read-only status/inspect/probe paths must have zero disk write side effects: an unprepared Mode C root stays absent during status and reports the launcher reason instead of silently creating directories. Only explicit preparation (materializeChrysRoot / initialization) creates the skeleton.', skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-root-skeleton-'))
  try {
    const isolated = join(root, 'icode'), binary = join(root, 'engine', 'icode')
    await mkdir(dirname(binary), { recursive: true })
    const launcher = `#!/bin/sh
if [ "$1" = "--version" ]; then
  if [ -d "$LOCALAPPDATA/pyapp/cache/locks" ] && [ -d "$LOCALAPPDATA/pyapp/data/chrys" ] && [ -d "$APPDATA" ] && [ -d "$XDG_DATA_HOME" ] && [ -d "$XDG_CONFIG_HOME" ] && [ -d "$XDG_CACHE_HOME" ]; then echo 1.2.3; exit 0; fi
  echo 'unable to find platform directories' >&2
  exit 1
fi
exit 2
`
    await writeFile(binary, launcher)
    await chmod(binary, 0o755)
    checkpoint.equal((await probeChrysVersion(binary, isolated, { timeoutMs: 10_000 })).code, 1, 'an unprepared isolated root starts the launcher only to fail')
    checkpoint.equal(await stat(isolated).then(() => true, () => false), false, 'probeChrysVersion never creates the isolated root on disk')
    const runtimeRoot = join(root, 'runtime-root')
    const runtime = new ChrysRuntime({ binaryPath: binary, dataDir: join(root, 'state'), runtimeRoot, gateway: { async download() { throw new Error('not used') } } })
    try {
      const unprepared = await runtime.status()
      checkpoint.equal(unprepared.versionKnown, false, 'status does not silently materialize an unprepared Mode C root')
      checkpoint.match(unprepared.versionError!, /unable to find platform directories/, 'the launcher reason is preserved on the read-only failure')
      checkpoint.equal(await stat(runtimeRoot).then(() => true, () => false), false, 'status leaves an unprepared isolated root absent on disk')
      await runtime.launchInstructions(root)
      checkpoint.equal(await stat(runtimeRoot).then(() => true, () => false), false, 'launchInstructions also leaves an unprepared isolated root absent on disk')
      await materializeChrysRoot(runtimeRoot)
      const status = await runtime.status()
      checkpoint.equal(status.version, '1.2.3', `after explicit preparation the launcher answers: ${status.versionError ?? 'no error'}`)
      checkpoint.equal(status.installation!.isolated, true, 'the runtime reports the explicit isolated root it runs in')
      await writeFile(binary, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 'runtime is corrupt' >&2; exit 3; fi\nexit 2\n`)
      const failed = await runtime.status()
      checkpoint.equal(failed.versionKnown, false)
      checkpoint.match(failed.versionError!, /version probe failed: exit 3, no valid version returned; runtime is corrupt/, 'the launcher line that explains the failure is part of the status')
    } finally { await runtime.stop() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('an explicit ICODE_CHRYS_BINARY is the only candidate in the test profile', { category: 'unit', reason: 'The operator override must replace the isolated and official candidates and must not be joined by the runtime launcher; otherwise discovery can report multiple installations and force manual selection in CI.', skip: process.platform === 'win32', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-override-'))
  const observed = observedTestContext('chrys-override-exclusive')
  const restoreHome = isolateUserHome(root)
  const saved = {
    ICODE_PROFILE: process.env.ICODE_PROFILE, ICODE_INSTALL_ROOT: process.env.ICODE_INSTALL_ROOT,
    ICODE_CHRYS_HOME: process.env.ICODE_CHRYS_HOME, ICODE_CHRYS_BINARY: process.env.ICODE_CHRYS_BINARY,
  }
  const override = join(root, 'override', 'icode')
  process.env.ICODE_PROFILE = 'test'
  process.env.ICODE_INSTALL_ROOT = root
  delete process.env.ICODE_CHRYS_HOME
  process.env.ICODE_CHRYS_BINARY = override
  try {
    const bundle = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
      define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
    const moduleFile = join(root, 'lifecycle.mjs')
    await writeFile(moduleFile, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(moduleFile).href) as {
      createChrysLifecycle: (ctx: unknown, config: { dataDir: string }) => Promise<{ call: (input: unknown) => Promise<unknown> }>
    }
    const launcher = `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "0.29.2"; exit 0; fi\ncase "$4" in\n  *chrys.__version__*) printf '%s\\n' '{"version":"0.29.2","python":"${root}/python","prefix":"${root}/pyapp","config":"${root}/.chrys","sessionRoot":"${root}/sessions"}' ; exit 0 ;;\nesac\nexit 1\n`
    const managed = join(root, 'chrys', 'bin', 'icode')
    await mkdir(join(root, 'chrys', 'bin'), { recursive: true })
    await mkdir(dirname(override), { recursive: true })
    await writeFile(managed, launcher)
    await writeFile(override, launcher)
    await chmod(managed, 0o755)
    await chmod(override, 0o755)
    const dataDir = join(root, 'plugins', 'agent-adapter-icode', 'state')
    await mkdir(dataDir, { recursive: true })
    const lifecycle = await createChrysLifecycle(observed.context, { dataDir })
    const result = await lifecycle.call({ action: 'status' }) as {
      status: { installed: boolean; discovery: { state: string; selected?: string; installations: Array<{ entry: string }> } }
    }
    checkpoint.equal(result.status.discovery.state, 'single', 'the override is the only candidate')
    checkpoint.deepEqual(result.status.discovery.installations.map(item => item.entry), [override], 'the managed test-root launcher is not probed beside the override')
    checkpoint.equal(result.status.discovery.selected, override)
    checkpoint.equal(result.status.installed, true)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restoreHome()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('launch instructions ask only for an inspected launcher, not for a verified configuration directory', { category: 'unit', reason: 'The printed guide carries the entry, working directory and environment the runtime already launches with, so an installation whose engine never reported its configuration directory still answers; a failed inspection still refuses because there is nothing to launch. Both sides are driven through the real bundled lifecycle against POSIX launcher fixtures.', skip: process.platform === 'win32', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-launch-instructions-'))
  const observed = observedTestContext('icode-launch-instructions')
  const observedBroken = observedTestContext('icode-launch-instructions-broken')
  const restoreHome = isolateUserHome(root)
  const saved = {
    ICODE_PROFILE: process.env.ICODE_PROFILE, ICODE_INSTALL_ROOT: process.env.ICODE_INSTALL_ROOT,
    ICODE_CHRYS_HOME: process.env.ICODE_CHRYS_HOME, ICODE_CHRYS_BINARY: process.env.ICODE_CHRYS_BINARY,
  }
  const unverified = join(root, 'runner', 'icode'), broken = join(root, 'damaged', 'icode')
  process.env.ICODE_PROFILE = 'test'
  process.env.ICODE_INSTALL_ROOT = root
  delete process.env.ICODE_CHRYS_HOME
  try {
    await mkdir(join(root, 'home'), { recursive: true })
    const bundle = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
      define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
    const moduleFile = join(root, 'lifecycle.mjs')
    await writeFile(moduleFile, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(moduleFile).href) as {
      createChrysLifecycle: (ctx: unknown, config: { dataDir: string }) => Promise<{ call: (input: unknown) => Promise<unknown> }>
    }
    for (const [entry, version] of [[unverified, '0.30.0'], [broken, '']] as const) {
      await mkdir(dirname(entry), { recursive: true })
      await writeFile(entry, version
        ? `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\necho "icode: error: unrecognized arguments: self" >&2\nexit 2\n`
        : `#!/bin/sh\necho "engine is damaged" >&2\nexit 4\n`)
      await chmod(entry, 0o755)
    }
    process.env.ICODE_CHRYS_BINARY = unverified
    const dataDir = join(root, 'plugins-unverified', 'agent-adapter-icode', 'state')
    await mkdir(dataDir, { recursive: true })
    const lifecycle = await createChrysLifecycle(observed.context, { dataDir })
    const status = await lifecycle.call({ action: 'status' }) as {
      status: { installed: boolean; version?: string; discovery: { state: string; selected?: string; installations: Array<{ entry: string; error?: string; paths: Record<string, { path?: string; confidence: string }> }> } }
    }
    checkpoint.equal(status.status.discovery.state, 'single', 'the fixture launcher is the only candidate')
    checkpoint.equal(status.status.installed, true)
    checkpoint.equal(status.status.version, '0.30.0', 'the launcher answers its own version')
    const installation = status.status.discovery.installations[0]!
    checkpoint.equal(installation.error, undefined, 'an answered version is not an inspection failure')
    checkpoint.equal(installation.paths.config.confidence, 'unknown', 'the engine never reported a configuration directory')
    const instructions = await lifecycle.call({ action: 'launch-instructions', cwd: root }) as { instructions: { command?: string } }
    checkpoint.equal(typeof instructions.instructions.command, 'string', 'a known-version installation still answers the command the runtime launches with')
    await observed.context.fiber.dispose()
    process.env.ICODE_CHRYS_BINARY = broken
    const brokenDataDir = join(root, 'plugins-broken', 'agent-adapter-icode', 'state')
    await mkdir(brokenDataDir, { recursive: true })
    const brokenLifecycle = await createChrysLifecycle(observedBroken.context, { dataDir: brokenDataDir })
    const damaged = await brokenLifecycle.call({ action: 'status' }) as {
      status: { installed: boolean; discovery: { state: string; installations: Array<{ error?: string }> } }
    }
    checkpoint.match(damaged.status.discovery.installations[0]!.error ?? '', /engine is damaged/, 'the failed inspection is reported on the candidate instead of a bare exit code')
    checkpoint.equal(damaged.status.discovery.state, 'failed', 'the selected installation that cannot be inspected fails the read')
    await checkpoint.rejects(brokenLifecycle.call({ action: 'launch-instructions', cwd: root }),
      /Select an available iCode before launch/, 'an uninspectable launcher is refused before a guide is generated')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restoreHome()
    await observed.context.fiber.dispose()
    await observedBroken.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Mode A: both test and prod profiles connect directly to host iCode with no implicit isolation root or disk write side effects', { category: 'unit', reason: 'V1 acceptance: neither ICODE_PROFILE=test (with or without ICODE_INSTALL_ROOT) nor ICODE_PROFILE=prod creates <installRoot>/icode or redirects HOME/APPDATA/PYAPP_INSTALL_DIR_CHRYS; both adopt the host official iCode directly with zero disk write side effects during status/discovery/inspect.', skip: process.platform === 'win32', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-mode-a-'))
  const restoreHome = isolateUserHome(root)
  const saved = {
    ICODE_PROFILE: process.env.ICODE_PROFILE, ICODE_INSTALL_ROOT: process.env.ICODE_INSTALL_ROOT,
    ICODE_CHRYS_HOME: process.env.ICODE_CHRYS_HOME, ICODE_CHRYS_BINARY: process.env.ICODE_CHRYS_BINARY,
  }
  const home = join(root, 'home'), official = join(home, '.local', 'bin', 'icode')
  const hostPyappRoot = hostPyappDataRoot(process.platform, process.env, home)
  const contexts: Array<ReturnType<typeof observedTestContext>> = []
  try {
    const bundle = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
      define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
    const moduleFile = join(root, 'lifecycle.mjs')
    await writeFile(moduleFile, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(moduleFile).href) as {
      createChrysLifecycle: (ctx: unknown, config: { dataDir: string }) => Promise<{ call: (input: unknown) => Promise<unknown> }>
    }
    await mkdir(dirname(official), { recursive: true })
    await writeFile(official, `#!/bin/sh\nif [ -n "$PYAPP_INSTALL_DIR_CHRYS" ]; then echo "Error: unexpected PYAPP_INSTALL_DIR_CHRYS" >&2; exit 1; fi\nif [ "$1" = "--version" ]; then echo "0.30.0"; exit 0; fi\ncase "$4" in\n  *"import json,sys,chrys"*) printf '%s\\n' "{\\"version\\":\\"0.30.0\\",\\"python\\":\\"${hostPyappRoot}/1043/0.30.0/python/bin/chrys-runtime\\",\\"prefix\\":\\"${hostPyappRoot}/1043/0.30.0/python\\",\\"config\\":\\"$HOME/.chrys\\",\\"sessionRoot\\":\\"$HOME/sessions\\"}" ; exit 0 ;;\n  *"print(chrys.__version__)"*) echo "0.30.0"; exit 0 ;;\nesac\nexit 1\n`)
    await chmod(official, 0o755)

    for (const scenario of [
      { label: 'test-with-install-root', profile: 'test', installRoot: join(root, 'test-install') },
      { label: 'test-without-install-root', profile: 'test', installRoot: undefined },
      { label: 'prod-with-install-root', profile: 'prod', installRoot: join(root, 'prod-install') },
    ]) {
      process.env.ICODE_PROFILE = scenario.profile
      if (scenario.installRoot) process.env.ICODE_INSTALL_ROOT = scenario.installRoot
      else delete process.env.ICODE_INSTALL_ROOT
      delete process.env.ICODE_CHRYS_HOME
      delete process.env.ICODE_CHRYS_BINARY
      const observed = observedTestContext(`chrys-mode-a-${scenario.label}`)
      contexts.push(observed)
      const dataDir = join(root, `plugins-${scenario.label}`, 'agent-adapter-icode', 'state')
      await mkdir(dataDir, { recursive: true })
      const lifecycle = await createChrysLifecycle(observed.context, { dataDir })
      const result = await lifecycle.call({ action: 'status' }) as {
        status: { installed: boolean; version?: string; discovery: { state: string; selected?: string; installations: Array<{ entry: string; method: string; environment: Record<string, string>; paths: Record<string, { path?: string; confidence: string }> }> }; installation: { isolated?: boolean; configDirectory?: string } }
      }
      checkpoint.equal(result.status.discovery.state, 'single', `${scenario.label}: host official iCode is the only candidate`)
      checkpoint.equal(result.status.discovery.selected, official, `${scenario.label}: host official iCode is selected directly`)
      checkpoint.equal(result.status.installed, true)
      checkpoint.equal(result.status.version, '0.30.0')
      checkpoint.equal(result.status.installation.isolated, false, `${scenario.label}: Mode A reports isolated=false`)
      checkpoint.equal(result.status.installation.configDirectory, join(home, '.chrys'), `${scenario.label}: uses real host ~/.chrys`)
      const adopted = result.status.discovery.installations[0]!
      checkpoint.equal(adopted.method, 'pyapp')
      checkpoint.deepEqual(adopted.environment, {}, `${scenario.label}: Mode A does not inject any redirected environment variables`)
      checkpoint.equal(adopted.paths.config.path, join(home, '.chrys'))
      checkpoint.equal(adopted.paths.sessionRoot.path, join(home, 'sessions'))
      const inspected = await lifecycle.call({ action: 'inspect', entry: official }) as { installation: { environment: Record<string, string> } }
      checkpoint.deepEqual(inspected.installation.environment, {}, `${scenario.label}: inspect keeps empty host environment`)
      await lifecycle.call({ action: 'configure-environment' })
      const launched = await lifecycle.call({ action: 'adapter.launch' }) as { invocation: { environment: Record<string, string> } }
      checkpoint.equal(launched.invocation.environment.HOME, undefined, `${scenario.label}: launch inherits host HOME`)
      checkpoint.equal(launched.invocation.environment.APPDATA, undefined, `${scenario.label}: launch inherits host APPDATA`)
      checkpoint.equal(launched.invocation.environment.PYAPP_INSTALL_DIR_CHRYS, undefined, `${scenario.label}: launch inherits host PyApp`)
      const located = await lifecycle.call({ action: 'chrys.engine.locate' }) as { engine: { state: string; environment?: Record<string, string>; config?: string; sessionRoot?: string } }
      checkpoint.equal(located.engine.state, 'ready')
      checkpoint.equal(located.engine.environment, undefined, `${scenario.label}: locate emits no redirected environment in Mode A`)
      checkpoint.equal(located.engine.config, join(home, '.chrys'))
      checkpoint.equal(located.engine.sessionRoot, join(home, 'sessions'))
      if (scenario.installRoot) {
        checkpoint.equal(await stat(join(scenario.installRoot, 'icode')).then(() => true, () => false), false, `${scenario.label}: <installRoot>/icode must never be created`)
        checkpoint.equal(await stat(join(scenario.installRoot, 'chrys')).then(() => true, () => false), false, `${scenario.label}: <installRoot>/chrys must never be created`)
      }
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restoreHome()
    for (const observed of contexts) await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Mode B & Mode C: explicit ICODE_CHRYS_HOME isolates data while reusing host PyApp runtime (Mode B) or isolating full runtime (Mode C) with zero read-only disk writes', { category: 'unit', reason: 'V9 acceptance: explicit ICODE_CHRYS_HOME adopting host official iCode runs in Mode B (isolating HOME/XDG while preserving PYAPP_INSTALL_DIR_CHRYS pointing to host PyApp runtime, zero disk writes on status/discovery/inspect/launch-instructions); a launcher inside ICODE_CHRYS_HOME/bin runs in Mode C with full runtime isolation and zero read-only disk writes.', skip: process.platform === 'win32', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-mode-bc-'))
  const observedB = observedTestContext('chrys-mode-b')
  const observedC = observedTestContext('chrys-mode-c')
  const restoreHome = isolateUserHome(root)
  const saved = {
    ICODE_PROFILE: process.env.ICODE_PROFILE, ICODE_INSTALL_ROOT: process.env.ICODE_INSTALL_ROOT,
    ICODE_CHRYS_HOME: process.env.ICODE_CHRYS_HOME, ICODE_CHRYS_BINARY: process.env.ICODE_CHRYS_BINARY,
  }
  const home = join(root, 'home'), official = join(home, '.local', 'bin', 'icode')
  const hostPyappRoot = hostPyappDataRoot(process.platform, process.env, home)
  const hostRuntimeInstallDir = join(hostPyappRoot, '1043', '0.30.0')
  const hostRuntimePrefix = join(hostRuntimeInstallDir, 'python')
  const hostRuntimeBin = join(hostRuntimePrefix, 'bin', 'chrys-runtime')
  const modeBRoot = join(root, 'mode-b-home')
  const modeCRoot = join(root, 'mode-c-root')
  try {
    const bundle = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
      define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
    const moduleFile = join(root, 'lifecycle.mjs')
    await writeFile(moduleFile, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(moduleFile).href) as {
      createChrysLifecycle: (ctx: unknown, config: { dataDir: string }) => Promise<{ call: (input: unknown) => Promise<unknown> }>
    }
    await mkdir(dirname(official), { recursive: true })
    await mkdir(dirname(hostRuntimeBin), { recursive: true })
    await writeFile(official, `#!/bin/sh\nif [ "$PYAPP_INSTALL_DIR_CHRYS" != "${hostRuntimeInstallDir}" ]; then echo "unexpected PYAPP_INSTALL_DIR_CHRYS=$PYAPP_INSTALL_DIR_CHRYS" >&2; exit 1; fi\nif [ "$1" = "--version" ]; then echo "0.30.0"; exit 0; fi\nexit 1\n`)
    await chmod(official, 0o755)
    await writeFile(hostRuntimeBin, `#!/bin/sh\nif [ "$PYAPP_INSTALL_DIR_CHRYS" != "${hostRuntimeInstallDir}" ]; then echo "unexpected PYAPP_INSTALL_DIR_CHRYS=$PYAPP_INSTALL_DIR_CHRYS" >&2; exit 1; fi\nprintf '{"version":"0.30.0","python":"${hostRuntimeBin}","prefix":"${hostRuntimePrefix}","config":"%s","sessionRoot":"%s"}\\n' "$HOME/.chrys" "$HOME/sessions"\n`)
    await chmod(hostRuntimeBin, 0o755)

    delete process.env.ICODE_PROFILE
    delete process.env.ICODE_INSTALL_ROOT
    process.env.ICODE_CHRYS_HOME = modeBRoot
    delete process.env.ICODE_CHRYS_BINARY
    const dataDirB = join(root, 'plugins-b', 'agent-adapter-icode', 'state')
    await mkdir(dataDirB, { recursive: true })
    const lifecycleB = await createChrysLifecycle(observedB.context, { dataDir: dataDirB })
    const statusB = await lifecycleB.call({ action: 'status' }) as {
      status: { installed: boolean; version?: string; discovery: { state: string; selected?: string; installations: Array<{ entry: string; method: string; environment: Record<string, string>; paths: Record<string, { path?: string; confidence: string }> }> }; installation: { isolated?: boolean; configDirectory?: string } }
    }
    checkpoint.equal(statusB.status.discovery.state, 'single')
    checkpoint.equal(statusB.status.discovery.selected, official)
    checkpoint.equal(statusB.status.installed, true)
    checkpoint.equal(statusB.status.installation.isolated, true)
    checkpoint.equal(statusB.status.installation.configDirectory, join(modeBRoot, 'home', '.chrys'))
    const instB = statusB.status.discovery.installations[0]!
    checkpoint.equal(instB.method, 'pyapp')
    checkpoint.equal(instB.environment.HOME, join(modeBRoot, 'home'))
    checkpoint.equal(instB.environment.PYAPP_INSTALL_DIR_CHRYS, hostRuntimeInstallDir, 'Mode B on POSIX preserves PYAPP_INSTALL_DIR_CHRYS pointing to host PyApp runtime')
    const launchedB = await lifecycleB.call({ action: 'adapter.launch' }) as { invocation: { environment: Record<string, string> } }
    checkpoint.equal(launchedB.invocation.environment.HOME, join(modeBRoot, 'home'))
    checkpoint.equal(launchedB.invocation.environment.PYAPP_INSTALL_DIR_CHRYS, hostRuntimeInstallDir)
    const locatedB = await lifecycleB.call({ action: 'chrys.engine.locate' }) as { engine: { state: string; environment?: Record<string, string>; config?: string; sessionRoot?: string } }
    checkpoint.equal(locatedB.engine.state, 'ready')
    checkpoint.equal(locatedB.engine.environment?.PYAPP_INSTALL_DIR_CHRYS, hostRuntimeInstallDir)
    checkpoint.equal(locatedB.engine.config, join(modeBRoot, 'home', '.chrys'))
    checkpoint.equal(locatedB.engine.sessionRoot, join(modeBRoot, 'home', 'sessions'))
    await lifecycleB.call({ action: 'launch-instructions', cwd: root })
    checkpoint.equal(await stat(modeBRoot).then(() => true, () => false), false, 'Mode B read-only status/inspect/locate/launch-instructions never create ICODE_CHRYS_HOME on disk')

    const modeCEntry = join(modeCRoot, 'bin', 'icode')
    await mkdir(dirname(modeCEntry), { recursive: true })
    await writeFile(modeCEntry, `#!/bin/sh\nif [ "$PYAPP_INSTALL_DIR_CHRYS" != "${join(modeCRoot, 'runtime')}" ]; then echo "unexpected PYAPP_INSTALL_DIR_CHRYS=$PYAPP_INSTALL_DIR_CHRYS" >&2; exit 1; fi\nif [ "$1" = "--version" ]; then echo "0.31.0"; exit 0; fi\ncase "$4" in\n  *"import json,sys,chrys"*) printf '{"version":"0.31.0","python":"${join(modeCRoot, 'runtime', 'python', 'bin', 'chrys-runtime')}","prefix":"${join(modeCRoot, 'runtime', 'python')}","config":"%s","sessionRoot":"%s"}\\n' "$HOME/.chrys" "$HOME/sessions"; exit 0 ;;\nesac\nexit 1\n`)
    await chmod(modeCEntry, 0o755)
    process.env.ICODE_CHRYS_HOME = modeCRoot
    process.env.ICODE_CHRYS_BINARY = modeCEntry
    const dataDirC = join(root, 'plugins-c', 'agent-adapter-icode', 'state')
    await mkdir(dataDirC, { recursive: true })
    const lifecycleC = await createChrysLifecycle(observedC.context, { dataDir: dataDirC })
    const statusC = await lifecycleC.call({ action: 'status' }) as {
      status: { installed: boolean; version?: string; discovery: { state: string; selected?: string; installations: Array<{ entry: string; method: string; environment: Record<string, string>; paths: Record<string, { path?: string; confidence: string }> }> }; installation: { isolated?: boolean; configDirectory?: string } }
    }
    checkpoint.equal(statusC.status.discovery.state, 'single')
    checkpoint.equal(statusC.status.discovery.selected, modeCEntry)
    checkpoint.equal(statusC.status.installation.isolated, true)
    const instC = statusC.status.discovery.installations[0]!
    checkpoint.equal(instC.method, 'teams-legacy')
    checkpoint.equal(instC.environment.PYAPP_INSTALL_DIR_CHRYS, join(modeCRoot, 'runtime'), 'Mode C uses its own isolated runtime directory')
    checkpoint.equal(instC.environment.HOME, join(modeCRoot, 'home'))
    checkpoint.equal(await stat(join(modeCRoot, 'home')).then(() => true, () => false), false, 'Mode C status/inspect never implicitly materializes the home skeleton')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restoreHome()
    await observedB.context.fiber.dispose()
    await observedC.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Concurrent inspections share one native probe and release failed in-flight entries', { category: 'unit', reason: 'Real launcher identities and the production inspector use a counted slow command fixture on every platform; concurrent callers receive independent results.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-inspection-concurrent-'))
  try {
    const bundled = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/discovery.ts'], bundle: true, write: false, format: 'esm', platform: 'node',
      plugins: [{ name: 'counted-inspection-command', setup(plugin) {
        plugin.onResolve({ filter: /^\.\/runtime\.js$/ }, () => ({ path: 'probe', namespace: 'fixture' }))
        plugin.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
          import {appendFile} from 'node:fs/promises'; import {dirname} from 'node:path';
          export const chrysEnvironment=()=>({});
          export const hostPyappDataRoot=(platform=process.platform,env=process.env,home='')=>platform==='win32'?(env.LOCALAPPDATA||home+'/AppData/Local')+'/pyapp/data/chrys':platform==='darwin'?home+'/Library/Application Support/pyapp/chrys':(env.XDG_DATA_HOME||home+'/.local/share')+'/pyapp/chrys';
          export const searchPath=()=>(process.env.PATH??'');
          export async function runChrysCommand(command){
            await appendFile(command+'.calls','probe\\n');
            await new Promise(resolve=>setTimeout(resolve,40));
            return {code:0,output:JSON.stringify({version:'1.0.0',python:process.execPath,prefix:dirname(process.execPath),config:dirname(command),sessionRoot:dirname(command)})};
          }` }))
      } }],
    })
    const moduleFile = join(root, 'discovery.mjs'), entry = join(root, 'icode')
    await writeFile(moduleFile, bundled.outputFiles[0].text)
    const module = await importFixtureModule(pathToFileURL(moduleFile).href) as { inspectChrys: typeof inspectChrys }
    await writeFile(entry, 'fixture launcher')
    const values = await Promise.all(Array.from({ length: 8 }, () => module.inspectChrys(entry)))
    checkpoint.equal((await readFile(entry + '.calls', 'utf8')).trim(), 'probe', 'cold concurrent status reads launch one inspection')
    values[0].version = 'mutated'
    checkpoint.equal(values[1].version, '1.0.0')
    checkpoint.equal((await module.inspectChrys(entry)).version, '1.0.0', 'caller mutations do not poison the cache')
    const missing = join(root, 'missing')
    const failures = await Promise.allSettled([module.inspectChrys(missing), module.inspectChrys(missing)])
    checkpoint.ok(failures.every(item => item.status === 'rejected'))
    await writeFile(missing, 'new installation')
    checkpoint.equal((await module.inspectChrys(missing)).version, '1.0.0', 'a rejected probe is removed so a later real installation can be inspected')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode discovery deduplicates launchers and retains an explicit selected path', { category: 'unit', reason: 'Isolated filesystem and command fixture for local discovery.' }, async () => {
  if (process.platform === 'win32') return
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-discovery-'))
  try {
    const binary = join(root, 'chrys')
    const alias = join(root, 'alias')
    const config = join(root, '.chrys')
    const sessions = join(root, 'sessions')
    await writeFile(binary, `#!/bin/sh\nprintf '%s\\n' '{"version":"1.2.3","python":"${root}/python","prefix":"${root}/pyapp","config":"${config}","sessionRoot":"${sessions}"}'\n`)
    await chmod(binary, 0o755)
    await symlink(binary, alias)
    const first = await discoverChrys({ entries: [binary, alias] })
    checkpoint.equal(first.state, 'single')
    checkpoint.equal(first.installations[0].paths.sessions.path, join(sessions, 'sessions'))
    checkpoint.equal(first.installations[0].paths.config.confidence, 'verified')
    const managed = join(root, 'managed-chrys')
    const pyappRoot = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', 'pyapp', 'chrys') : join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'pyapp', 'chrys')
    await writeFile(managed, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ version: '1.2.3', python: join(root, 'python'), prefix: pyappRoot, config, sessionRoot: sessions })}'\n`)
    await chmod(managed, 0o755)
    checkpoint.equal((await inspectChrys(managed)).method, 'external', 'custom external launchers do not gain managed rights implicitly')
    checkpoint.equal((await inspectChrys(managed, undefined, true)).method, 'pyapp', 'Teams recorded launcher retains managed updates')
    const other = join(root, 'other')
    await writeFile(other, await readFile(binary))
    await chmod(other, 0o755)
    checkpoint.equal((await discoverChrys({ entries: [binary, other] })).state, 'multiple')
    const source = join(root, 'source-chrys')
    await writeFile(source, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "iCode 3.1.0"; exit 0; fi\nexit 2\n')
    await chmod(source, 0o755)
    const external = await discoverChrys({ entries: [source] })
    checkpoint.equal(external.installations[0].method, 'external')
    checkpoint.equal(external.installations[0].version, '3.1.0')
    checkpoint.equal(external.installations[0].paths.config.confidence, 'unknown')
    await saveSelectedChrys(root, binary)
    checkpoint.deepEqual(await readSelectedChrys(root), { state: 'selected', entry: binary })
    await rm(binary)
    checkpoint.deepEqual(await readSelectedChrys(root), { state: 'selected', entry: binary }, 'a lost selection must not silently switch to another installation')
    checkpoint.deepEqual(await readSelectedChrys(join(root, 'no-such-dir')), { state: 'absent' }, 'a missing record is absent, not corrupt')
    await writeFile(join(root, 'selected-chrys.json'), '{"entry": 42}')
    checkpoint.deepEqual(await readSelectedChrys(root), { state: 'corrupt', problem: 'The selected iCode record does not name an entry path' }, 'a record without an entry path is a corrupt record, not a missing one')
    await mkdir(join(root, 'bad'))
    checkpoint.equal((await discoverChrys({ entries: [join(root, 'bad')] })).state, 'failed')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode launchers without the PyApp self command stay external and are inspected once', { category: 'unit', reason: 'Isolated launcher fixtures and a real invocation log verify the managed-evidence rule, the single-inspection cache and that ordinary failures stay visible.' }, async () => {
  if (process.platform === 'win32') return
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-evidence-'))
  try {
    const calls = async (name: string) => {
      try { return (await readFile(join(root, name, 'calls'), 'utf8')).split('\n').filter(Boolean).length }
      catch { return 0 }
    }
    const shim = join(root, 'shim', 'icode')
    await mkdir(join(root, 'shim'))
    await writeFile(shim, `#!/bin/sh\nprintf '%s\\n' "$1" >> "${join(root, 'shim')}/calls"\nif [ "$1" = "self" ]; then printf 'usage: icode [-h]\\nicode: error: unrecognized arguments: self python -c probe\\n' >&2; exit 2; fi\nif [ "$1" = "--version" ]; then echo "iCode 0.29.0"; exit 0; fi\nexit 2\n`)
    await chmod(shim, 0o755)
    const plain = await inspectChrys(shim)
    checkpoint.equal(plain.method, 'external')
    checkpoint.equal(plain.version, '0.29.0', 'The plain CLI version probe keeps the version known instead of failing discovery')
    checkpoint.equal(plain.error, undefined)
    checkpoint.equal(await calls('shim'), 2, 'one inspection runs the PyApp probe and the CLI version probe')
    checkpoint.equal((await inspectChrys(shim)).version, '0.29.0')
    checkpoint.equal(await calls('shim'), 2, 'A successful inspection is reused instead of spawning the launcher again for the same identity')
    const recorded = await discoverChrys({ entries: [shim], managedEntry: shim })
    checkpoint.equal(recorded.installations[0].method, 'external', 'A launcher without `self` is not a PyApp installation even when Teams recorded it')
    checkpoint.equal(recorded.installations[0].version, '0.29.0')
    checkpoint.equal(await calls('shim'), 3, 'The managed view of one launcher is inspected once: the rejected `self` interface is not attempted again, only the version probe remains')
    await writeFile(shim, await readFile(shim, 'utf8') + '\n')
    checkpoint.equal((await inspectChrys(shim)).version, '0.29.0')
    checkpoint.equal(await calls('shim'), 5, 'A changed launcher identity probes the interface again (one `self` attempt plus the version probe)')
    const broken = join(root, 'broken', 'icode')
    await mkdir(join(root, 'broken'))
    await writeFile(broken, `#!/bin/sh\nprintf '%s\\n' "$1" >> "${join(root, 'broken')}/calls"\nif [ "$1" = "self" ]; then echo 'runtime unpack failed' >&2; exit 1; fi\nif [ "$1" = "--version" ]; then echo 'iCode 9.9.9'; exit 0; fi\nexit 1\n`)
    await chmod(broken, 0o755)
    const managedFailure = await inspectChrys(broken, undefined, true)
    checkpoint.equal(managedFailure.method, 'pyapp', 'A managed launcher that fails for another reason keeps its managed claim')
    checkpoint.equal(managedFailure.version, undefined, 'An unexplained inspection failure never falls back to another version command')
    checkpoint.match(managedFailure.error!, /iCode inspection exited 1/)
    await inspectChrys(broken, undefined, true)
    checkpoint.equal(await calls('broken'), 1, 'A failed inspection is reused briefly for the same identity instead of re-spawning the launcher')
    const legacy = await inspectChrys(shim, root)
    checkpoint.equal(legacy.method, 'teams-legacy')
    checkpoint.equal(legacy.version, undefined)
    checkpoint.match(legacy.error!, /iCode inspection exited 2/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode launcher replacement at the same path invalidates the cached inspection', { category: 'unit', reason: 'An atomic replacement that keeps the modified time and size must be re-inspected instead of serving the previous installation.' }, async () => {
  if (process.platform === 'win32') return
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-replacement-'))
  try {
    const entry = join(root, 'chrys')
    const launcher = (version: string, config: string) => `#!/bin/sh\nif [ "$1" = "self" ]; then printf '{"version":"${version}","python":"${root}/python","prefix":"${root}/pyapp","config":"${config}","sessionRoot":"${root}/sessions"}\\n'; exit 0; fi\nexit 2\n`
    const stamp = new Date(Math.floor(Date.now() / 1000) * 1000)
    await writeFile(entry, launcher('1.0.0', join(root, 'config-a'))); await chmod(entry, 0o755); await utimes(entry, stamp, stamp)
    checkpoint.equal((await inspectChrys(entry)).version, '1.0.0')
    const staged = join(root, 'staged')
    await writeFile(staged, launcher('2.0.0', join(root, 'config-b'))); await chmod(staged, 0o755); await utimes(staged, stamp, stamp)
    const previous = await stat(entry, { bigint: true }), replacement = await stat(staged, { bigint: true })
    checkpoint.equal(`${replacement.mtimeMs}:${replacement.size}`, `${previous.mtimeMs}:${previous.size}`, 'the replacement is indistinguishable by modification time and size alone')
    checkpoint.equal(replacement.ino !== previous.ino, true, 'the replacement differs in file identity')
    await rename(staged, entry)
    const inspected = await inspectChrys(entry)
    checkpoint.equal(inspected.version, '2.0.0', 'the replaced launcher is inspected instead of served from the cache')
    checkpoint.equal(inspected.paths.config.path, join(root, 'config-b'))
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('an iCode launcher that reports its version through chrys.__version__ is inspected without error', { category: 'unit', reason: 'The engine distribution is named iCode-TUI while its import package is chrys, and only the package attribute carries the canonical version. A launcher whose self-probe reads chrys.__version__ must inspect successfully, so a probe that regressed to the wrong distribution name would fail here.' }, async () => {
  if (process.platform === 'win32') return
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-selfversion-'))
  try {
    const entry = join(root, 'chrys')
    await writeFile(entry, `#!/bin/sh\ncase "$4" in\n  *chrys.__version__*) printf '%s\\n' '{"version":"0.29.2","python":"${root}/python","prefix":"${root}/pyapp","config":"${root}/.chrys","sessionRoot":"${root}/sessions"}' ; exit 0 ;;\nesac\nexit 1\n`)
    await chmod(entry, 0o755)
    const inspected = await inspectChrys(entry)
    checkpoint.equal(inspected.error, undefined, 'a launcher reporting chrys.__version__ must inspect successfully')
    checkpoint.equal(inspected.version, '0.29.2')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a PyApp build that rejects `self` reports paths through its own runtime, and a missing runtime stays version-only', { category: 'unit', reason: 'Isolated launcher and PyApp runtime fixtures verify the runtime-direct channel: it must report the same facts the launcher would, keep the external method, and never guess when the runtime for that version is absent.' }, async () => {
  if (process.platform === 'win32') return
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-runtime-channel-'))
  const previousDataHome = process.env.XDG_DATA_HOME
  try {
    const version = '0.29.2'
    const dataHome = join(root, 'data')
    const home = join(root, 'home')
    const pyapp = process.platform === 'darwin' ? join(home, 'Library', 'Application Support', 'pyapp', 'chrys') : join(dataHome, 'pyapp', 'chrys')
    const python = join(pyapp, '15159197730082274870', version, 'python')
    const config = join(root, 'config')
    const sessions = join(root, 'sessions')
    await mkdir(join(python, 'bin'), { recursive: true })
    await writeFile(join(python, 'bin', 'chrys-runtime'), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ version, python: process.execPath, prefix: python, config, sessionRoot: sessions })}'\n`)
    await chmod(join(python, 'bin', 'chrys-runtime'), 0o755)
    const bundled = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/discovery.ts'], bundle: true, write: false, format: 'esm', platform: 'node',
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
      plugins: [{ name: 'isolated-pyapp-home', setup(plugin) {
        plugin.onResolve({ filter: /^node:os$/ }, args => args.namespace === 'isolated-home' ? { path: 'node:os', external: true } : { path: 'os', namespace: 'isolated-home' })
        plugin.onLoad({ filter: /.*/, namespace: 'isolated-home' }, () => ({ contents: `export * from 'node:os'; export const homedir = () => ${JSON.stringify(home)};` }))
      } }],
    })
    const moduleFile = join(root, 'discovery.mjs')
    await writeFile(moduleFile, bundled.outputFiles[0].text)
    const inspector = await importFixtureModule(pathToFileURL(moduleFile).href) as { inspectChrys: typeof inspectChrys }
    process.env.XDG_DATA_HOME = dataHome
    const callsFile = join(root, 'launcher-calls')
    const launcher = (reported: string) => `#!/bin/sh\nprintf '%s\\n' "$1" >> "${callsFile}"\nif [ "$1" = "self" ]; then printf 'usage: icode [-h]\\nicode: error: unrecognized arguments: self python -c probe\\n' >&2; exit 2; fi\nif [ "$1" = "--version" ]; then echo "iCode ${reported}"; exit 0; fi\nexit 2\n`
    const entry = join(root, 'icode')
    await writeFile(entry, launcher(version))
    await chmod(entry, 0o755)
    const inspected = await inspector.inspectChrys(entry)
    checkpoint.equal(inspected.method, 'external', 'the runtime channel grants no managed rights')
    checkpoint.equal(inspected.version, version)
    checkpoint.equal(inspected.error, undefined)
    checkpoint.equal(inspected.paths.config.confidence, 'verified')
    checkpoint.equal(inspected.paths.config.path, config)
    checkpoint.equal(inspected.paths.sessionRoot.path, sessions)
    const recorded = async () => (await readFile(callsFile, 'utf8')).split('\n').filter(Boolean)
    checkpoint.deepEqual(await recorded(), ['self', '--version'], 'the first inspection pays one rejected `self` attempt plus the version probe')
    const managedView = await inspector.inspectChrys(entry, undefined, true)
    checkpoint.equal(managedView.method, 'external')
    checkpoint.equal(managedView.paths.config.confidence, 'verified')
    checkpoint.deepEqual(await recorded(), ['self', '--version', '--version'], 'a rejected `self` interface is remembered per launcher identity')
    const other = join(root, 'other-icode')
    await writeFile(other, launcher('1.2.3'))
    await chmod(other, 0o755)
    const versionOnly = await inspector.inspectChrys(other)
    checkpoint.equal(versionOnly.version, '1.2.3', 'a launcher whose runtime is absent keeps its --version result')
    checkpoint.equal(versionOnly.paths.config.confidence, 'unknown', 'no runtime means no guessed paths')
  } finally {
    if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previousDataHome
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a selected iCode instance that cannot be inspected locates as failed instead of none', { category: 'unit', reason: 'The locate peer answer must separate "the selected instance is present but unusable" from "nothing is installed": the first is a loud failure the consumer must not paper over by falling back to the official path, so it must be reported as failed rather than none. A real lifecycle over a deterministic install root exercises the production DiscoveryStatus and locateEngine path.', skip: process.platform === 'win32', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-locate-'))
  const observed = observedTestContext('chrys-locate-failed')
  const restoreHome = isolateUserHome(root)
  const profile = process.env.ICODE_PROFILE, installRoot = process.env.ICODE_INSTALL_ROOT, chrysHome = process.env.ICODE_CHRYS_HOME, binaryOverride = process.env.ICODE_CHRYS_BINARY
  process.env.ICODE_PROFILE = 'test'
  process.env.ICODE_INSTALL_ROOT = root
  delete process.env.ICODE_CHRYS_HOME
  delete process.env.ICODE_CHRYS_BINARY
  try {
    const bundle = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
      define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
    const moduleFile = join(root, 'lifecycle.mjs')
    await writeFile(moduleFile, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(moduleFile).href) as {
      createChrysLifecycle: (ctx: unknown, config: { dataDir: string }) => Promise<{ call: (input: unknown) => Promise<unknown> }>
    }
    const entry = join(root, 'chrys', 'bin', 'icode')
    await mkdir(join(root, 'chrys', 'bin'), { recursive: true })
    await writeFile(entry, '#!/bin/sh\nexit 1\n')
    await chmod(entry, 0o755)
    const dataDir = join(root, 'plugins', 'agent-adapter-icode', 'state')
    await mkdir(dataDir, { recursive: true })
    const lifecycle = await createChrysLifecycle(observed.context, { dataDir })
    const located = await lifecycle.call({ action: 'chrys.engine.locate' }) as { engine: { state: string; reason?: string } }
    checkpoint.equal(located.engine.state, 'failed', 'a present-but-unusable selected instance is failed, never none')
    checkpoint.match(located.engine.reason ?? '', /could not be inspected/)
  } finally {
    const restore = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    restore('ICODE_PROFILE', profile); restore('ICODE_INSTALL_ROOT', installRoot); restore('ICODE_CHRYS_HOME', chrysHome); restore('ICODE_CHRYS_BINARY', binaryOverride)
    restoreHome()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a saved iCode selection whose launcher is gone locates as failed, not none', { category: 'unit', reason: 'When the user has already selected an instance and that path disappears, the locate peer answer must say the selected instance is unusable (failed) rather than "nothing is installed" (none): the consumer falls back to the official launcher on none, which would silently run a different engine than the one the user adopted and would drop its environment, config directory and session root.', skip: process.platform === 'win32', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-locate-gone-'))
  const observed = observedTestContext('chrys-locate-gone')
  const restoreHome = isolateUserHome(root)
  const profile = process.env.ICODE_PROFILE, installRoot = process.env.ICODE_INSTALL_ROOT, chrysHome = process.env.ICODE_CHRYS_HOME, binaryOverride = process.env.ICODE_CHRYS_BINARY
  process.env.ICODE_PROFILE = 'test'
  process.env.ICODE_INSTALL_ROOT = root
  delete process.env.ICODE_CHRYS_HOME
  delete process.env.ICODE_CHRYS_BINARY
  try {
    const bundle = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
      define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
    const moduleFile = join(root, 'lifecycle.mjs')
    await writeFile(moduleFile, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(moduleFile).href) as {
      createChrysLifecycle: (ctx: unknown, config: { dataDir: string }) => Promise<{ call: (input: unknown) => Promise<unknown> }>
    }
    const managed = join(root, 'chrys', 'bin', 'icode')
    await mkdir(join(root, 'chrys', 'bin'), { recursive: true })
    await writeFile(managed, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "0.29.2"; exit 0; fi\ncase "$4" in\n  *chrys.__version__*) printf '%s\\n' '{"version":"0.29.2","python":"${root}/python","prefix":"${root}/pyapp","config":"${root}/.chrys","sessionRoot":"${root}/sessions"}' ; exit 0 ;;\nesac\nexit 1\n`)
    await chmod(managed, 0o755)
    const dataDir = join(root, 'plugins', 'agent-adapter-icode', 'state')
    await mkdir(dataDir, { recursive: true })
    const gone = join(root, 'gone', 'icode')
    await saveSelectedChrys(dataDir, gone)
    const recordFile = join(dataDir, 'selected-chrys.json')
    const originalRecord = await readFile(recordFile, 'utf8')
    const lifecycle = await createChrysLifecycle(observed.context, { dataDir })
    const status = await lifecycle.call({ action: 'status' }) as { status: { installed: boolean; discovery: { state: string; missingSelected?: boolean; selected?: string; error?: string } } }
    checkpoint.equal(status.status.installed, false, 'another available installation must not replace the saved selection')
    checkpoint.notEqual(status.status.discovery.state, 'failed', 'a missing launcher still allows the management UI to offer reinstall')
    checkpoint.equal(status.status.discovery.missingSelected, true)
    checkpoint.equal(status.status.discovery.selected, gone)
    checkpoint.equal(status.status.discovery.error, undefined)
    const located = await lifecycle.call({ action: 'chrys.engine.locate' }) as { engine: { state: string; reason?: string } }
    checkpoint.equal(located.engine.state, 'failed', 'a saved selection that no longer resolves is failed, never none')
    checkpoint.match(located.engine.reason ?? '', /Previously selected iCode is unavailable/, 'the reason must name the lost selection')
    checkpoint.equal(await readFile(recordFile, 'utf8'), originalRecord, 'status and locate must keep the recorded choice unchanged')
  } finally {
    const restore = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    restore('ICODE_PROFILE', profile); restore('ICODE_INSTALL_ROOT', installRoot); restore('ICODE_CHRYS_HOME', chrysHome); restore('ICODE_CHRYS_BINARY', binaryOverride)
    restoreHome()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('several iCode installations with none selected locate as none with the real reason, not "nothing installed"', { category: 'unit', reason: 'The peer reason is shown to the user and decides whether the consumer falls back: when discovery found several launchers but none is selected, claiming "No iCode installation is available on this device" sends the user looking for an engine that is already on the machine.', skip: process.platform === 'win32', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-locate-multiple-'))
  const observed = observedTestContext('chrys-locate-multiple')
  const restoreHome = isolateUserHome(root)
  const profile = process.env.ICODE_PROFILE, installRoot = process.env.ICODE_INSTALL_ROOT, chrysHome = process.env.ICODE_CHRYS_HOME, binaryOverride = process.env.ICODE_CHRYS_BINARY
  process.env.ICODE_PROFILE = 'test'
  process.env.ICODE_INSTALL_ROOT = root
  delete process.env.ICODE_CHRYS_HOME
  delete process.env.ICODE_CHRYS_BINARY
  try {
    const bundle = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
      define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
    const moduleFile = join(root, 'lifecycle.mjs')
    await writeFile(moduleFile, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(moduleFile).href) as {
      createChrysLifecycle: (ctx: unknown, config: { dataDir: string }) => Promise<{ call: (input: unknown) => Promise<unknown> }>
    }
    const launcher = `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "0.29.2"; exit 0; fi\ncase "$4" in\n  *chrys.__version__*) printf '%s\\n' '{"version":"0.29.2","python":"${root}/python","prefix":"${root}/pyapp","config":"${root}/.chrys","sessionRoot":"${root}/sessions"}' ; exit 0 ;;\nesac\nexit 1\n`
    const managed = join(root, 'chrys', 'bin', 'icode')
    const official = join(root, 'home', '.local', 'bin', 'icode')
    await mkdir(join(root, 'chrys', 'bin'), { recursive: true })
    await mkdir(dirname(official), { recursive: true })
    await writeFile(managed, launcher)
    await writeFile(official, launcher)
    await chmod(managed, 0o755)
    await chmod(official, 0o755)
    const dataDir = join(root, 'plugins', 'agent-adapter-icode', 'state')
    await mkdir(dataDir, { recursive: true })
    const lifecycle = await createChrysLifecycle(observed.context, { dataDir })
    const located = await lifecycle.call({ action: 'chrys.engine.locate' }) as { engine: { state: string; reason?: string } }
    checkpoint.equal(located.engine.state, 'none', 'nothing is selected, so the state stays none and the consumer keeps its documented fallback')
    checkpoint.match(located.engine.reason ?? '', /Several iCode installations are available/, 'the reason must state that installations exist')
    checkpoint.doesNotMatch(located.engine.reason ?? '', /No iCode installation is available/, 'the reason must not claim the machine has no installation')
  } finally {
    const restore = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    restore('ICODE_PROFILE', profile); restore('ICODE_INSTALL_ROOT', installRoot); restore('ICODE_CHRYS_HOME', chrysHome); restore('ICODE_CHRYS_BINARY', binaryOverride)
    restoreHome()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an unreadable iCode selection record locates as failed, keeps the record and does not stop the plugin', { category: 'unit', reason: 'A selection record that exists but cannot be read is a record the user made and we cannot honour. Treating it as "nothing is selected" would auto-select another installation (or fall back to the official launcher) and silently run an engine the user never chose, and clearing it would take the choice away from the user. The plugin must still construct: it is the only thing that can tell the user what is wrong.', skip: process.platform === 'win32', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-locate-corrupt-'))
  const observed = observedTestContext('chrys-locate-corrupt')
  const restoreHome = isolateUserHome(root)
  const profile = process.env.ICODE_PROFILE, installRoot = process.env.ICODE_INSTALL_ROOT, chrysHome = process.env.ICODE_CHRYS_HOME, binaryOverride = process.env.ICODE_CHRYS_BINARY
  process.env.ICODE_PROFILE = 'test'
  process.env.ICODE_INSTALL_ROOT = root
  delete process.env.ICODE_CHRYS_HOME
  delete process.env.ICODE_CHRYS_BINARY
  try {
    const bundle = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
      define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
    const moduleFile = join(root, 'lifecycle.mjs')
    await writeFile(moduleFile, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(moduleFile).href) as {
      createChrysLifecycle: (ctx: unknown, config: { dataDir: string }) => Promise<{ call: (input: unknown) => Promise<unknown> }>
    }
    const managed = join(root, 'chrys', 'bin', 'icode')
    await mkdir(join(root, 'chrys', 'bin'), { recursive: true })
    await writeFile(managed, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "0.29.2"; exit 0; fi\ncase "$4" in\n  *chrys.__version__*) printf '%s\\n' '{"version":"0.29.2","python":"${root}/python","prefix":"${root}/pyapp","config":"${root}/.chrys","sessionRoot":"${root}/sessions"}' ; exit 0 ;;\nesac\nexit 1\n`)
    await chmod(managed, 0o755)
    const dataDir = join(root, 'plugins', 'agent-adapter-icode', 'state')
    await mkdir(dataDir, { recursive: true })
    const recordFile = join(dataDir, 'selected-chrys.json')
    const corrupt = '{ this is not json }'
    await writeFile(recordFile, corrupt)
    const lifecycle = await createChrysLifecycle(observed.context, { dataDir })
    const status = await lifecycle.call({ action: 'status' }) as { status: { discovery: { state: string; error?: string; selected?: string; missingSelected?: boolean } } }
    checkpoint.equal(status.status.discovery.state, 'failed', 'the status must report the broken record instead of a healthy selection')
    checkpoint.equal(status.status.discovery.missingSelected, undefined, 'a corrupt record is not an externally uninstalled launcher')
    checkpoint.match(status.status.discovery.error ?? '', /not valid JSON/, 'the status must say why the record could not be read')
    checkpoint.equal(status.status.discovery.selected, undefined, 'an unreadable record must not be reported as a selection')
    const located = await lifecycle.call({ action: 'chrys.engine.locate' }) as { engine: { state: string; reason?: string } }
    checkpoint.equal(located.engine.state, 'failed', 'an unreadable record is a failure, never none (none falls back to the official launcher)')
    checkpoint.notEqual(located.engine.state, 'ready', 'an unreadable record must not silently adopt another installation')
    checkpoint.match(located.engine.reason ?? '', /not valid JSON/, 'the reason must say why the record could not be read')
    checkpoint.equal(await readFile(recordFile, 'utf8'), corrupt, 'the record the user wrote must be left byte for byte as it is')
  } finally {
    const restore = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    restore('ICODE_PROFILE', profile); restore('ICODE_INSTALL_ROOT', installRoot); restore('ICODE_CHRYS_HOME', chrysHome); restore('ICODE_CHRYS_BINARY', binaryOverride)
    restoreHome()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})


caseTest('explicit managed runtime pins its owner root artifacts and interpreter without a self fallback', { category: 'unit', reason: 'Exercises durable owner bindings, actual file identities and strict native responses with an injected command port; real native wheel proof is independent.' }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-bound-runtime-')))
  const state = join(root, 'state'), runtimeDirectory = join(root, 'runtime/python'), entry = join(root, 'bin', process.platform === 'win32' ? 'icode.exe' : 'icode')
  const interpreter = join(runtimeDirectory, 'interpreter'), configRoot = join(root, 'home/config'), sessionRoot = join(root, 'home/sessions')
  const artifact = join(root, 'artifacts/launcher'), wheel = join(root, 'artifacts/native.whl')
  const sha = (v: string) => createHash('sha256').update(v).digest('hex')
  let nativeVersion = '0.30.1', reject = false
  const calls: string[] = []
  const run = async (command: string, args: string[]) => {
    calls.push(command)
    checkpoint.ok(!args.includes('self'), 'new primary contract never dispatches self')
    if (reject) throw new Error('Bound interpreter timed out')
    return { code: 0, output: command === entry ? nativeVersion : JSON.stringify({ version: nativeVersion, python: interpreter, prefix: runtimeDirectory, config: configRoot, sessionRoot }) }
  }
  try {
    for (const directory of [state, runtimeDirectory, join(root, 'bin'), configRoot, sessionRoot, join(root, 'artifacts')]) await mkdir(directory, { recursive: true })
    await writeFile(entry, 'retained launcher'); await copyFile(entry, artifact); await writeFile(interpreter, 'native code one'); await writeFile(wheel, 'native wheel one'); await chmod(entry, 0o700); await chmod(interpreter, 0o700)
    const input = { operationId: 'owner-bind-one', expectedRevision: 0, root, entry, interpreter, runtimeDirectory, configRoot, sessionRoot, version: nativeVersion, launcherArtifact: { path: artifact, sha256: sha('retained launcher') }, runtimeArtifact: { path: wheel, sha256: sha('native wheel one') } }
    checkpoint.equal(await inspectManagedRuntime(state, entry, root, false, {}, run), undefined)
    await checkpoint.rejects(inspectManagedRuntime(state, entry, root, true, {}, run), /binding is missing/)
    await checkpoint.rejects(bindManagedRuntime(state, join(root, 'other'), input, {}, run), /Invalid explicit/)
    await checkpoint.rejects(bindManagedRuntime(state, root, { ...input, sessionRoot: tmpdir() }, {}, run), /escape/)
    await checkpoint.rejects(bindManagedRuntime(state, root, { ...input, version: '9.0.0' }, {}, run), /version or directory/)
    await checkpoint.rejects(bindManagedRuntime(state, root, { ...input, runtimeArtifact: { path: wheel, sha256: '0'.repeat(64) } }, {}, run), /artifact source/)
    const first = await bindManagedRuntime(state, root, input, {}, run)
    checkpoint.equal(first.revision, 1)
    checkpoint.deepEqual(await bindManagedRuntime(state, root, input, {}, run), first)
    const observed = await inspectManagedRuntime(state, entry, root, true, {}, run)
    checkpoint.equal(observed?.bindingDigest, first.bindingDigest)
    checkpoint.equal(observed?.environment.PYTHONDONTWRITEBYTECODE, '1')
    checkpoint.equal(observed?.environment.CHRYS_SESSION_ROOT_DIR, sessionRoot)
    const file = join(state, 'managed-runtimes', sha(entry) + '.json'), original = await readFile(file, 'utf8')
    const metadata = JSON.parse(original)
    await writeFile(file, JSON.stringify({ ...metadata, owner: 'another-system-user' }))
    const count = calls.length
    await checkpoint.rejects(inspectManagedRuntime(state, entry, root, true, {}, run), /another system user/)
    checkpoint.equal(calls.length, count, 'foreign ownership fails before native execution')
    await writeFile(file, original)
    await checkpoint.rejects(inspectManagedRuntime(state, entry, join(root, 'other'), true, {}, run), /another root/)
    if (process.platform !== 'win32') {
      await chmod(interpreter, 0o600)
      await checkpoint.rejects(inspectManagedRuntime(state, entry, root, true, {}, run), /EACCES|permission denied/)
      await chmod(interpreter, 0o700)
    }
    const modified = await stat(interpreter)
    await writeFile(interpreter, 'native code two'); await utimes(interpreter, modified.atime, modified.mtime)
    checkpoint.equal((await inspectManagedRuntime(state, entry, root, true, {}, run))?.bindingDigest, first.bindingDigest, 'daily inspection compares context without scanning runtime contents')
    await checkpoint.rejects(bindManagedRuntime(state, root, input, {}, run), /runtime files changed/, 'explicit owner rebind still verifies the original artifact proof')
    nativeVersion = '0.30.2'
    await checkpoint.rejects(inspectManagedRuntime(state, entry, root, true, {}, run), /version or directory identity changed/, 'a settled native probe cannot conceal a version change')
    await writeFile(wheel, 'native wheel two')
    const upgraded = await bindManagedRuntime(state, root, { ...input, operationId: 'owner-bind-two', expectedRevision: 1, version: nativeVersion, runtimeArtifact: { path: wheel, sha256: sha('native wheel two') } }, {}, run)
    checkpoint.notEqual(upgraded.bindingDigest, first.bindingDigest, 'explicit upgrade invalidates the previous identity even at the same launcher path')
    checkpoint.equal((await inspectManagedRuntime(state, entry, root, true, {}, run))?.version, nativeVersion)
    await writeFile(file, '{broken')
    await checkpoint.rejects(inspectManagedRuntime(state, entry, root, true, {}, run), SyntaxError)
    await rm(file)
    await checkpoint.rejects(bindManagedRuntime(state, root, { ...input, version: nativeVersion, runtimeArtifact: { path: wheel, sha256: sha('native wheel two') } }, {}, async () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }) }), /permission denied/)
    await checkpoint.rejects(readFile(file), { code: 'ENOENT' })
    reject = true
    await checkpoint.rejects(bindManagedRuntime(state, root, { ...input, operationId: 'owner-timeout', version: nativeVersion, runtimeArtifact: { path: wheel, sha256: sha('native wheel two') } }, {}, run), /timed out/)
    await checkpoint.rejects(readFile(file), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('official discovery follows the launcher version across retained build roots', { category: 'unit', reason: 'Regression for 0.30.0 sorting after 0.30.1 by build id; real filesystem identities and command fixtures also cover replacement and failed probes.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-retained-runtimes-'))
  const savedLocal = process.env.LOCALAPPDATA, savedData = process.env.XDG_DATA_HOME
  try {
    process.env.LOCALAPPDATA = root
    process.env.XDG_DATA_HOME = root
    const entry = process.platform === 'win32' ? join(root, 'chrys', 'bin', 'icode.exe') : join(root, '.local', 'bin', 'icode')
    const runtimeRoot = process.platform === 'win32' ? join(root, 'pyapp', 'data', 'chrys')
      : process.platform === 'darwin' ? join(root, 'Library', 'Application Support', 'pyapp', 'chrys') : join(root, 'pyapp', 'chrys')
    await mkdir(dirname(entry), { recursive: true })
    for (const [buildId, version] of [['3565572367966810807', '0.30.0'], ['13442060727389261345', '0.30.1']]) {
      const runtime = join(runtimeRoot, buildId, version, 'python', ...(process.platform === 'win32' ? ['chrys-runtime.exe'] : ['bin', 'chrys-runtime']))
      await mkdir(dirname(runtime), { recursive: true })
      await writeFile(runtime, version)
    }
    const bundled = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/discovery.ts'], bundle: true, write: false, format: 'esm', platform: 'node',
      plugins: [{ name: 'selected-launcher-fixture', setup(plugin) {
        plugin.onResolve({ filter: /^node:os$/ }, args => args.namespace === 'isolated-home' ? { path: 'node:os', external: true } : { path: 'os', namespace: 'isolated-home' })
        plugin.onLoad({ filter: /.*/, namespace: 'isolated-home' }, () => ({ contents: `export * from 'node:os'; export const homedir = () => ${JSON.stringify(root)};` }))
        plugin.onResolve({ filter: /^\.\/runtime\.js$/ }, () => ({ path: 'command', namespace: 'fixture' }))
        plugin.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
          import {readFile} from 'node:fs/promises'; import {dirname} from 'node:path';
          export const chrysEnvironment=()=>({});
          export const hostPyappDataRoot=(platform=process.platform,env=process.env,home='')=>platform==='win32'?(env.LOCALAPPDATA||home+'/AppData/Local')+'/pyapp/data/chrys':platform==='darwin'?home+'/Library/Application Support/pyapp/chrys':(env.XDG_DATA_HOME||home+'/.local/share')+'/pyapp/chrys';
          export const searchPath=()=>(process.env.PATH??'');
          export async function runChrysCommand(command,args){
            const version = (await readFile(command,'utf8')).trim();
            const reported = version==='timeout' ? '0.30.1' : version;
            if(args[0]==='--version') {
              if(version==='timeout' || version==='timeout-no-self') throw new Error('command timed out: icode');
              return version==='broken' ? {code:2,output:'failed'} : {code:0,output:version};
            }
            if(args[0]==='self') {
              if(version==='0.31.0' || version==='broken' || version==='timeout-no-self') throw new Error('Unsupported self command');
              return {code:0,output:JSON.stringify({version:reported,python:command,prefix:${JSON.stringify(runtimeRoot)},config:dirname(command),sessionRoot:dirname(command)})};
            }
            if(args[0]!=='-I') throw new Error('Unsupported self command');
            return {code:0,output:JSON.stringify({version,python:command,prefix:dirname(command),config:dirname(command),sessionRoot:dirname(command)})};
          }` }))
      } }],
    })
    const file = join(root, 'discovery.mjs')
    await writeFile(file, bundled.outputFiles[0].text)
    const inspector = await importFixtureModule(pathToFileURL(file).href) as { inspectChrys: typeof inspectChrys }
    await writeFile(entry, '0.30.1')
    const current = await inspector.inspectChrys(entry)
    checkpoint.equal(current.version, '0.30.1')
    checkpoint.ok(current.paths.python.path?.includes('13442060727389261345'))
    await writeFile(entry + '.next', '0.30.0 ')
    await rename(entry + '.next', entry)
    checkpoint.equal((await inspector.inspectChrys(entry)).version, '0.30.0')
    await writeFile(entry + '.next', 'broken  ')
    await rename(entry + '.next', entry)
    const failed = await inspector.inspectChrys(entry)
    checkpoint.equal(failed.version, undefined)
    checkpoint.match(failed.error!, /version probe failed/)
    checkpoint.equal(failed.paths.config.confidence, 'unknown')
    await writeFile(entry + '.next', '0.31.0   ')
    await rename(entry + '.next', entry)
    const missing = await inspector.inspectChrys(entry)
    checkpoint.equal(missing.version, '0.31.0')
    checkpoint.equal(missing.paths.config.confidence, 'unknown')
    await writeFile(entry + '.next', '0.30.2    ')
    await rename(entry + '.next', entry)
    const viaSelf = await inspector.inspectChrys(entry)
    checkpoint.equal(viaSelf.version, '0.30.2')
    checkpoint.equal(viaSelf.paths.config.confidence, 'verified', `self fallback error: ${viaSelf.error ?? 'none'}`)
    await rm(join(runtimeRoot, '3565572367966810807'), { recursive: true, force: true })
    await writeFile(entry + '.next', 'timeout     ')
    await rename(entry + '.next', entry)
    const blocked = await inspector.inspectChrys(entry)
    checkpoint.equal(blocked.error, undefined)
    checkpoint.equal(blocked.version, '0.30.1')
    checkpoint.equal(blocked.paths.config.confidence, 'verified')
    const restoredRuntime = join(runtimeRoot, '3565572367966810807', '0.30.0', 'python', ...(process.platform === 'win32' ? ['chrys-runtime.exe'] : ['bin', 'chrys-runtime']))
    await mkdir(dirname(restoredRuntime), { recursive: true })
    await writeFile(restoredRuntime, '0.30.0')
    await writeFile(entry + '.next', 'timeout      ')
    await rename(entry + '.next', entry)
    const blockedWithSelf = await inspector.inspectChrys(entry)
    checkpoint.equal(blockedWithSelf.error, undefined)
    checkpoint.equal(blockedWithSelf.version, '0.30.1')
    checkpoint.equal(blockedWithSelf.paths.config.confidence, 'verified')
    await writeFile(entry + '.next', 'timeout-no-self')
    await rename(entry + '.next', entry)
    const blockedWithoutSelf = await inspector.inspectChrys(entry)
    checkpoint.equal(blockedWithoutSelf.version, undefined)
    checkpoint.match(blockedWithoutSelf.error!, /version probe failed/)
    checkpoint.equal(blockedWithoutSelf.method, 'pyapp')
    checkpoint.equal(blockedWithoutSelf.paths.config.confidence, 'unknown')
  } finally {
    if (savedLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = savedLocal
    if (savedData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = savedData
    await rm(root, { recursive: true, force: true })
  }
})

async function venvSiblingFixture(root: string, options: { sharedBin?: boolean } = {}) {
  const bin = join(root, '.local', 'bin')
  const entry = join(bin, 'icode')
  const venv = join(root, 'share', 'uv', 'tools', 'icode-tui')
  const interpreter = process.platform === 'win32' ? 'python.exe' : 'python'
  const sibling = options.sharedBin ? join(venv, process.platform === 'win32' ? 'Scripts' : 'bin', interpreter) : join(bin, interpreter)
  const config = join(root, '.chrys')
  const sessions = join(root, 'sessions')
  await mkdir(bin, { recursive: true })
  await mkdir(dirname(sibling), { recursive: true })
  await writeFile(sibling, 'fixture venv interpreter')
  const modeFile = join(root, 'sibling-mode')
  await writeFile(modeFile, 'good')
  const callsFile = join(root, 'launcher-calls')
  const bundled = await build({
    entryPoints: ['business/domain/agent-adapter-icode/src/client/discovery.ts'], bundle: true, write: false, format: 'esm', platform: 'node',
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    plugins: [
      { name: 'isolated-venv-home', setup(plugin) {
        plugin.onResolve({ filter: /^node:os$/ }, args => args.namespace === 'isolated-home' ? { path: 'node:os', external: true } : { path: 'os', namespace: 'isolated-home' })
        plugin.onLoad({ filter: /.*/, namespace: 'isolated-home' }, () => ({ contents: `export * from 'node:os'; export const homedir = () => ${JSON.stringify(root)};` }))
      } },
      { name: 'venv-sibling-fixture', setup(plugin) {
        plugin.onResolve({ filter: /^\.\/runtime\.js$/ }, () => ({ path: 'command', namespace: 'fixture' }))
        plugin.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
            import {appendFile, readFile} from 'node:fs/promises';
            import {spawn} from 'node:child_process';
            export const chrysEnvironment = () => ({});
            export const hostPyappDataRoot = (platform = process.platform, env = process.env, home = '') => platform === 'win32' ? (env.LOCALAPPDATA || home + '/AppData/Local') + '/pyapp/data/chrys' : platform === 'darwin' ? home + '/Library/Application Support/pyapp/chrys' : (env.XDG_DATA_HOME || home + '/.local/share') + '/pyapp/chrys';
            export const searchPath = () => (process.env.PATH ?? '');
            export async function runChrysCommand(command, args) {
              await appendFile(${JSON.stringify(callsFile)}, command + ' ' + args[0] + '\\n');
              if (args[0] === '--version') return { code: 0, output: 'iCode 0.33.0' };
              if (args[0] === 'self') return { code: 2, output: 'usage: icode [-h]\\nicode: error: unrecognized arguments: self python -c probe' };
              if (args[0] === '-I') {
                if (command !== ${JSON.stringify(sibling)}) return { code: 1, output: 'unexpected interpreter' };
                const mode = (await readFile(${JSON.stringify(modeFile)}, 'utf8')).trim();
                // 'unreadable' 由操作系统拒绝：与生产一致，runChrysCommand 以 spawn 失败（EACCES）拒绝。
                if (mode === 'unreadable') return await new Promise((resolve, reject) => {
                  const child = spawn(command, args, { stdio: 'ignore' });
                  child.once('error', reject);
                  child.once('close', code => resolve({ code: code ?? 1, output: '' }));
                });
                if (mode === 'fail') return { code: 1, output: 'ModuleNotFoundError: No module named chrys' };
                if (mode === 'bad-json') return { code: 0, output: 'warning: ignored\\nnot json' };
                if (mode === 'bad-shape') return { code: 0, output: '{"version":"0.33.0"}' };
                return { code: 0, output: JSON.stringify({ version: '0.33.0', python: ${JSON.stringify(sibling)}, prefix: ${JSON.stringify(venv)}, config: ${JSON.stringify(config)}, sessionRoot: ${JSON.stringify(sessions)} }) };
              }
              return { code: 2, output: 'unexpected command' };
            }` }))
      } },
    ],
  })
  const moduleFile = join(root, 'discovery.mjs')
  await writeFile(moduleFile, bundled.outputFiles[0].text)
  const inspector = await importFixtureModule(pathToFileURL(moduleFile).href) as { inspectChrys: typeof inspectChrys; discoverChrys: typeof discoverChrys }
  const recorded = async () => (await readFile(callsFile, 'utf8')).split('\n').filter(Boolean)
  const replace = async (content: string) => { await writeFile(entry + '.next', content); await rename(entry + '.next', entry) }
  return { entry, sibling, venv, config, sessions, modeFile, inspector, recorded, replace }
}

caseTest('a uv venv launcher without `self` reports its paths through the sibling interpreter beside it', { category: 'unit', reason: 'The documented default install on linux-x86_64 is `uv tool install`: its console script has no PyApp `self` interface, so the paths are only verifiable through the venv interpreter linked into the same bin directory. That channel must carry an engine self-report (version/config/sessionRoot/python/prefix, config verified) or nothing: a failing or malformed sibling answer keeps the previous version-only degradation, and an external launcher never gains the channel.' }, async () => {
  if (process.platform === 'win32') return
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-chrys-venv-sibling-')))
  const savedData = process.env.XDG_DATA_HOME
  try {
    process.env.XDG_DATA_HOME = join(root, 'data')
    const { entry, sibling, venv, config, sessions, modeFile, inspector, recorded, replace } = await venvSiblingFixture(root)
    await replace('uv install one')
    const verified = await inspector.inspectChrys(entry)
    checkpoint.equal(verified.error, undefined, 'the sibling engine self-report inspects without error')
    checkpoint.equal(verified.version, '0.33.0')
    checkpoint.equal(verified.method, 'external', 'the venv channel grants no managed rights')
    checkpoint.equal(verified.paths.config.confidence, 'verified')
    checkpoint.equal(verified.paths.config.path, config)
    checkpoint.equal(verified.paths.sessionRoot.path, sessions)
    checkpoint.equal(verified.paths.python.path, sibling)
    checkpoint.equal(verified.paths.pyappRuntime.path, venv)
    const firstCalls = await recorded()
    checkpoint.deepEqual(firstCalls, [`${entry} --version`, `${entry} self`, `${sibling} -I`], 'the version probe, the rejected `self` attempt and the sibling self-report each run once')
    checkpoint.equal((await inspector.inspectChrys(entry)).paths.config.confidence, 'verified', 'a successful inspection is reused without re-spawning anything')
    checkpoint.deepEqual(await recorded(), firstCalls, 'the same launcher identity pays the probes exactly once')
    const expectedCalls = [...firstCalls]
    for (const [mode, label] of [['fail', 'a failing sibling'], ['bad-json', 'a sibling without JSON'], ['bad-shape', 'a sibling with an incomplete report']] as const) {
      await writeFile(modeFile, mode)
      await replace(`uv install ${mode}`)
      const degraded = await inspector.inspectChrys(entry)
      checkpoint.equal(degraded.version, '0.33.0', `${label} keeps the launcher's --version answer`)
      checkpoint.equal(degraded.error, undefined, `${label} is not the installation's failure`)
      checkpoint.equal(degraded.paths.config.confidence, 'unknown', `${label} leaves the paths degraded, never verified`)
      expectedCalls.push(`${entry} --version`, `${entry} self`, `${sibling} -I`)
      checkpoint.deepEqual(await recorded(), expectedCalls, `${label} re-attempts the same three probes once for the new identity`)
    }
    const externalBin = join(root, 'custom', 'bin')
    const externalEntry = join(externalBin, 'icode')
    const externalSibling = join(externalBin, 'python')
    await mkdir(externalBin, { recursive: true })
    await writeFile(externalSibling, 'fixture venv interpreter')
    await writeFile(externalEntry, 'custom launcher')
    await writeFile(modeFile, 'good')
    const external = await inspector.inspectChrys(externalEntry)
    checkpoint.equal(external.method, 'external')
    checkpoint.equal(external.version, '0.33.0', 'the plain CLI version probe keeps the version known')
    checkpoint.equal(external.paths.config.confidence, 'unknown', 'an external launcher never gains the sibling channel')
    checkpoint.ok(!(await recorded()).includes(`${externalSibling} -I`), 'the sibling interpreter of an external launcher is not spawned')
  } finally {
    if (savedData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = savedData
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a uv tool environment outside the launcher directory reports its paths through the interpreter uv names', {
  category: 'unit', reason: 'On Windows `uv tool install` writes a copy of the console script into a shared bin directory while the venv — and the only interpreter that can answer the engine self-report — stays in the tool environment uv reports. The inspection must reach it through that venv root: without it the configuration directory and session root stay unknown and launch instructions are refused for an installation that is present and working. The real bundled discovery is driven with the interpreter kept out of the launcher directory.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-venv-root-'))
  const savedData = process.env.XDG_DATA_HOME
  try {
    process.env.XDG_DATA_HOME = join(root, 'data')
    const { entry, sibling, venv, config, sessions, inspector, replace, modeFile, recorded } = await venvSiblingFixture(root, { sharedBin: true })
    await replace('uv install shared bin')
    const cold = await inspector.inspectChrys(entry,undefined,false,undefined,venv)
    checkpoint.equal(cold.method,'uv');checkpoint.equal(cold.paths.config.path,config)
    checkpoint.deepEqual(await recorded(),[sibling+' -I'],'the confirmed uv interpreter is the primary information source')
    const withoutRoot = await inspector.inspectChrys(entry, undefined, true)
    checkpoint.equal(withoutRoot.version, '0.33.0', 'the console script still answers with its version')
    checkpoint.equal(withoutRoot.paths.config.confidence, 'unknown', 'the launcher directory holds no interpreter to ask')
    await replace('uv install shared bin two')
    const verified = await inspector.inspectChrys(entry, undefined, false, undefined, venv)
    checkpoint.equal(verified.error, undefined, `the venv-interpreter self-report inspects without error: ${verified.error ?? 'none'}`)
    checkpoint.equal(verified.paths.config.confidence, 'verified')
    checkpoint.equal(verified.paths.config.path, config)
    checkpoint.equal(verified.paths.sessionRoot.path, sessions)
    checkpoint.equal(verified.paths.python.path, sibling)
    checkpoint.ok(sibling.startsWith(venv), 'the answering interpreter is the one inside the venv uv named')
    await writeFile(modeFile,'bad-shape');await replace('incomplete uv report')
    const broken=await inspector.inspectChrys(entry,undefined,false,undefined,venv)
    checkpoint.match(broken.error!,/探测不完整/);checkpoint.equal(broken.paths.config.confidence,'unknown')
  } finally {
    if (savedData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = savedData
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a uv venv launcher whose sibling interpreter cannot be executed degrades without failing discovery', { category: 'unit', reason: 'fallback-reviewed: venv-sibling-channel-unavailable 的回归面：uv tool install 的 console script 本身可执行，但同目录的兄弟解释器对本次进程不可执行（Linux 下 chmod 0o000 即 EACCES）。附加通道自身的失败不是这次安装的新结论——版本仍由 console script 的 --version 探测给出、路径保持 unknown、不报 error，安装既不被判失败也不被当成损坏安装。' }, async () => {
  if (process.platform === 'win32') return
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-chrys-venv-sibling-unreadable-')))
  const savedData = process.env.XDG_DATA_HOME
  let sibling: string | undefined
  try {
    process.env.XDG_DATA_HOME = join(root, 'data')
    const fixture = await venvSiblingFixture(root)
    sibling = fixture.sibling
    await writeFile(fixture.modeFile, 'unreadable')
    await chmod(fixture.sibling, 0o000)
    await fixture.replace('uv install unreadable')
    const discovery = await fixture.inspector.discoverChrys({ entries: [fixture.entry] })
    checkpoint.equal(discovery.state, 'single', 'an unusable auxiliary probe is not an installation failure')
    checkpoint.equal(discovery.error, undefined)
    const degraded = discovery.installations[0]!
    checkpoint.equal(degraded.method, 'pyapp', 'the official console script keeps its existing classification')
    checkpoint.equal(degraded.version, '0.33.0', "the console script's --version answer still supplies the version")
    checkpoint.equal(degraded.paths.config.confidence, 'unknown', 'the unrunnable sibling leaves the paths degraded, never verified')
    checkpoint.equal(degraded.paths.config.path, undefined)
    checkpoint.equal(degraded.error, undefined, 'an auxiliary probe failure is not the installation failure')
    checkpoint.deepEqual(await fixture.recorded(), [`${fixture.entry} --version`, `${fixture.entry} self`, `${fixture.sibling} -I`], 'the sibling probe is attempted once for the new identity and its failure ends there')
  } finally {
    if (savedData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = savedData
    if (sibling) await chmod(sibling, 0o644)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a selected uv installation has complete paths on the first cold lifecycle read without an install record', { category: 'unit', reason: 'Exercises the real bundled lifecycle and native executable fixtures with only the persisted user selection, including a fresh module simulating Core restart. Installation ownership must not control read-only discovery.', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-uv-cold-selection-'))
  const restoreHome = isolateUserHome(root)
  const saved = Object.fromEntries(['ICODE_PROFILE','ICODE_INSTALL_ROOT','ICODE_CHRYS_HOME','ICODE_CHRYS_BINARY','ICODE_UV_BINARY','UV_TOOL_DIR','UV_TOOL_BIN_DIR','UV_CACHE_DIR','UV_PYTHON_INSTALL_DIR'].map(key=>[key,process.env[key]]))
  const toolDir = join(root, 'uv', 'tools'), binDir = join(root, 'uv', 'bin'), venv = join(toolDir, 'icode-tui')
  const uvEntry = join(binDir, process.platform === 'win32' ? 'icode.exe' : 'icode')
  const uvBinary = join(root, 'uv', process.platform === 'win32' ? 'uv.exe' : 'uv')
  const sibling = join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
  const config = join(root, 'chrys-config'), dataDir = join(root, 'plugin-state')
  for (const key of ['ICODE_PROFILE','ICODE_INSTALL_ROOT','ICODE_CHRYS_HOME','ICODE_CHRYS_BINARY']) delete process.env[key]
  Object.assign(process.env, {PATH:binDir,ICODE_UV_BINARY:uvBinary,UV_TOOL_DIR:toolDir,UV_TOOL_BIN_DIR:binDir,UV_CACHE_DIR:join(root,'uv/cache'),UV_PYTHON_INSTALL_DIR:join(root,'uv/python')})
  try {
    for (const path of [binDir,dirname(sibling),dataDir,config,join(root,'home'),join(root,'path')]) await mkdir(path,{recursive:true})
    await writeNativeExecutable(uvBinary, `#!${process.execPath}
if(process.argv[2]==='--version')console.log('uv 0.12.0');
else if(process.argv.slice(2).join(' ')==='tool list --show-paths')console.log(${JSON.stringify(`icode-tui v0.33.0 (${venv})\n- icode (${uvEntry})`)});
else process.exit(64);
`)
    await writeNativeExecutable(uvEntry, `#!${process.execPath}
process.exit(2);
`)
    await writeNativeExecutable(sibling, `#!${process.execPath}
console.log(${JSON.stringify(JSON.stringify({version:'0.33.0',python:sibling,prefix:venv,config,sessionRoot:config}))});
`)
    await saveSelectedChrys(dataDir,uvEntry)
    const bundle = await build({entryPoints:['business/domain/agent-adapter-icode/src/client/lifecycle.ts'],bundle:true,write:false,format:'esm',platform:'node',target:'node22',mainFields:['module','main'],define:{BUNDLE_VERSION:'"1.0.0"'},banner:{js:"import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"}})
    for (let restart=0;restart<3;restart++) {
      const observed=observedTestContext('icode-uv-cold-'+restart)
      try {
        if (restart === 2) await writeNativeExecutable(sibling, `#!${process.execPath}
console.log(${JSON.stringify(JSON.stringify({version:'0.33.0',python:sibling,prefix:venv,config:'',sessionRoot:config}))});
`)
        await checkpoint.rejects(stat(join(dataDir,'install-target.json')),{code:'ENOENT'})
        const moduleFile=join(root,`lifecycle-${restart}.mjs`)
        await writeFile(moduleFile,bundle.outputFiles![0]!.text)
        const {createChrysLifecycle}=await importFixtureModule(pathToFileURL(moduleFile).href)
        const lifecycle=await createChrysLifecycle(observed.context,{dataDir})
        const {status}=await lifecycle.call({action:'status'})
        if (restart === 2) {
          checkpoint.equal(status.discovery.state,'failed')
          checkpoint.match(status.discovery.error,/探测不完整/)
          checkpoint.equal(status.versionKnown,false)
          checkpoint.equal((await lifecycle.call({action:'chrys.engine.locate'})).engine.state,'failed')
          await checkpoint.rejects(stat(join(dataDir,'install-target.json')),{code:'ENOENT'})
          continue
        }
        checkpoint.equal(status.installed,true)
        checkpoint.equal(status.discovery.state,'single')
        checkpoint.equal(status.discovery.selected,uvEntry)
        const installation=status.discovery.installations[0]
        checkpoint.equal(installation.method,'uv')
        checkpoint.equal(installation.version,'0.33.0')
        checkpoint.equal(installation.paths.config.confidence,'verified')
        checkpoint.equal(installation.paths.config.path,config)
        checkpoint.equal(installation.paths.sessionRoot.path,config)
        checkpoint.equal(installation.paths.python.path,sibling)
        checkpoint.equal(status.installation.configDirectory,config)
        const {engine}=await lifecycle.call({action:'chrys.engine.locate'})
        checkpoint.equal(engine.state,'ready')
        checkpoint.equal(engine.config,config)
        checkpoint.equal(engine.sessionRoot,config)
        checkpoint.equal(engine.python,sibling)
        checkpoint.equal((await lifecycle.call({action:'launch-instructions'})).instructions.config,config)
        await checkpoint.rejects(stat(join(dataDir,'install-target.json')),{code:'ENOENT'})
      } finally {await observed.context.fiber.dispose()}
    }
  } finally {
    for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value}
    restoreHome()
    await rm(root,{recursive:true,force:true})
  }
})

caseTest('an adopted uv entry keeps its verified paths when a non-discovery entry re-probes it', { category: 'unit', reason: 'Only the discovery pass names the runtime entry as managed; every later re-probe (work.*/context.*/native.*, session import and the recorded-entry retry) calls inspectInstallation with its default argument. For a `uv tool install` in a custom UV_TOOL_BIN_DIR that default used to be false, so the re-probe classified the adopted entry as external, skipped the venv sibling channel and reported unknown paths — the binding comparison against the status installation then rejected the very installation the management page showed as verified. The default must come from the same source as discovery: the entry the runtime itself recorded.', skip: process.platform === 'win32', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-uv-reprobe-'))
  const observed = observedTestContext('icode-uv-reprobe')
  const restoreHome = isolateUserHome(root)
  const saved = {
    PATH: process.env.PATH, ICODE_PROFILE: process.env.ICODE_PROFILE, ICODE_INSTALL_ROOT: process.env.ICODE_INSTALL_ROOT,
    ICODE_CHRYS_HOME: process.env.ICODE_CHRYS_HOME, ICODE_CHRYS_BINARY: process.env.ICODE_CHRYS_BINARY, ICODE_UV_BINARY: process.env.ICODE_UV_BINARY,
    UV_TOOL_DIR: process.env.UV_TOOL_DIR, UV_TOOL_BIN_DIR: process.env.UV_TOOL_BIN_DIR, UV_CACHE_DIR: process.env.UV_CACHE_DIR, UV_PYTHON_INSTALL_DIR: process.env.UV_PYTHON_INSTALL_DIR,
  }
  const toolDir = join(root, 'uv', 'tools'), binDir = join(root, 'uv', 'bin'), uvEntry = join(binDir, 'icode'), uvBinary = join(root, 'uv', 'uv')
  const venv = join(toolDir, 'icode-tui'), config = join(root, 'chrys-config'), sibling = join(toolDir, 'icode-tui', 'bin', 'python')
  const dataDir = join(root, 'plugin-state')
  delete process.env.ICODE_PROFILE
  delete process.env.ICODE_INSTALL_ROOT
  delete process.env.ICODE_CHRYS_HOME
  delete process.env.ICODE_CHRYS_BINARY
  process.env.PATH = join(root, 'path')
  process.env.ICODE_UV_BINARY = uvBinary
  process.env.UV_TOOL_DIR = toolDir
  process.env.UV_TOOL_BIN_DIR = binDir
  process.env.UV_CACHE_DIR = join(root, 'uv', 'cache')
  process.env.UV_PYTHON_INSTALL_DIR = join(root, 'uv', 'python')
  try {
    await mkdir(join(venv), { recursive: true })
    await mkdir(binDir, { recursive: true })
    await mkdir(join(root, 'home'), { recursive: true })
    await mkdir(join(root, 'path'), { recursive: true })
    await mkdir(dataDir, { recursive: true })
    await writeFile(uvBinary, `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'uv 0.12.0'; exit 0; fi
if [ "$1" = "tool" ] && [ "$2" = "list" ] && [ "$3" = "--show-paths" ]; then
  if [ -e "$UV_TOOL_BIN_DIR/icode" ]; then
    printf 'icode-tui v0.33.0 (%s)\\n' "$UV_TOOL_DIR/icode-tui"
    printf -- '- icode (%s)\\n' "$UV_TOOL_BIN_DIR/icode"
    exit 0
  fi
  echo 'No tools installed'
  exit 0
fi
exit 64
`)
    await chmod(uvBinary, 0o755)
    await writeFile(uvEntry, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.33.0"; exit 0; fi
if [ "$1" = "self" ]; then
  echo "usage: icode [-h]" >&2
  echo "icode: error: unrecognized arguments: self python -c probe" >&2
  exit 2
fi
exit 2
`)
    await chmod(uvEntry, 0o755)
    await mkdir(dirname(sibling), { recursive: true })
    await writeFile(sibling, `#!/bin/sh
printf '%s\\n' '{"version":"0.33.0","python":"${sibling}","prefix":"${venv}","config":"${config}","sessionRoot":"${config}"}'
`)
    await chmod(sibling, 0o755)
    await writeFile(join(dataDir, 'install-target.json'), JSON.stringify({ entry: uvEntry }))
    const bundle = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
      define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
    const moduleFile = join(root, 'lifecycle.mjs')
    await writeFile(moduleFile, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(moduleFile).href) as {
      createChrysLifecycle: (ctx: unknown, config: { dataDir: string }) => Promise<{
        call: (input: unknown) => Promise<unknown>
        inspectInstallation: (entry: string) => Promise<{ method: string; paths: Record<string, { path?: string; confidence: string }> }>
      }>
    }
    const lifecycle = await createChrysLifecycle(observed.context, { dataDir })
    const result = await lifecycle.call({ action: 'status' }) as {
      status: { installation: { configDirectory: string }; discovery: { installations: Array<{ method: string; paths: Record<string, { path?: string; confidence: string }> }> } }
    }
    const installation = result.status.discovery.installations[0]!
    checkpoint.equal(installation.method, 'uv')
    checkpoint.equal(installation.paths.config.confidence, 'verified')
    checkpoint.equal(installation.paths.sessionRoot.confidence, 'verified')
    const configRoot = installation.paths.config.path
    const sessionRoot = installation.paths.sessionRoot.path
    checkpoint.equal(configRoot, config)
    checkpoint.equal(sessionRoot, config)
    checkpoint.equal(result.status.installation.configDirectory, config)
    const reprobed = await lifecycle.inspectInstallation(uvEntry)
    checkpoint.equal(reprobed.method, 'uv', 'the recorded entry keeps the uv classification on a default-parameter probe')
    checkpoint.equal(reprobed.paths.config.confidence, 'verified', 'the re-probe keeps the verified configuration surface the status pass adopted')
    checkpoint.equal(reprobed.paths.config.path, configRoot, 'the re-probe reports the same configuration root, so the binding comparison passes')
    checkpoint.equal(reprobed.paths.sessionRoot.confidence, 'verified', 'the re-probe keeps the verified session root')
    checkpoint.equal(reprobed.paths.sessionRoot.path, sessionRoot)
    const fakeDir = join(root, 'custom', 'bin'), fakeEntry = join(fakeDir, 'icode'), fakeSibling = join(fakeDir, 'python')
    await mkdir(fakeDir, { recursive: true })
    await writeFile(fakeSibling, `#!/bin/sh
printf '%s\\n' '{"version":"0.33.0","python":"${fakeSibling}","prefix":"${fakeDir}","config":"${config}","sessionRoot":"${config}"}'
`)
    await chmod(fakeSibling, 0o755)
    await writeFile(fakeEntry, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.33.0"; exit 0; fi
if [ "$1" = "self" ]; then
  echo "icode: error: unrecognized arguments: self python -c probe" >&2
  exit 2
fi
exit 2
`)
    await chmod(fakeEntry, 0o755)
    const external = await lifecycle.inspectInstallation(fakeEntry)
    checkpoint.equal(external.method, 'external', 'an entry the runtime never recorded stays external on a default-parameter probe')
    checkpoint.equal(external.paths.config.confidence, 'unknown', 'the external entry gains no sibling channel and no verified paths')
    checkpoint.equal(external.paths.config.path, undefined)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restoreHome()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a later discovery re-adopts a recorded uv data root through the lifecycle', { category: 'unit', reason: 'A native instance owns no isolated root, so the discovery pass that re-adopts a recorded uv entry has to take the data root from install-target.json or the installation falls back to the host home: its config directory moves to ~/.chrys and the launch environment loses the HOME the engine credentials and sessions live under. The lifecycle adopt path is exercised end to end, with the old `{ entry, root }` record as the only source of the root.', skip: process.platform === 'win32', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-uv-recorded-root-'))
  const observed = observedTestContext('icode-uv-recorded-root')
  const restoreHome = isolateUserHome(root)
  const saved = {
    PATH: process.env.PATH, ICODE_PROFILE: process.env.ICODE_PROFILE, ICODE_INSTALL_ROOT: process.env.ICODE_INSTALL_ROOT,
    ICODE_CHRYS_HOME: process.env.ICODE_CHRYS_HOME, ICODE_CHRYS_BINARY: process.env.ICODE_CHRYS_BINARY, ICODE_UV_BINARY: process.env.ICODE_UV_BINARY,
    UV_TOOL_DIR: process.env.UV_TOOL_DIR, UV_TOOL_BIN_DIR: process.env.UV_TOOL_BIN_DIR, UV_CACHE_DIR: process.env.UV_CACHE_DIR, UV_PYTHON_INSTALL_DIR: process.env.UV_PYTHON_INSTALL_DIR,
  }
  const legacyRoot = join(root, 'chrys'), toolDir = join(root, 'uv', 'tools'), binDir = join(root, 'uv', 'bin')
  const uvEntry = join(binDir, 'icode'), uvBinary = join(root, 'uv', 'uv'), dataDir = join(root, 'plugin-state')
  delete process.env.ICODE_PROFILE
  delete process.env.ICODE_INSTALL_ROOT
  delete process.env.ICODE_CHRYS_HOME
  delete process.env.ICODE_CHRYS_BINARY
  process.env.PATH = join(root, 'path')
  process.env.ICODE_UV_BINARY = uvBinary
  process.env.UV_TOOL_DIR = toolDir
  process.env.UV_TOOL_BIN_DIR = binDir
  process.env.UV_CACHE_DIR = join(root, 'uv', 'cache')
  process.env.UV_PYTHON_INSTALL_DIR = join(root, 'uv', 'python')
  try {
    await mkdir(toolDir, { recursive: true })
    await mkdir(binDir, { recursive: true })
    await mkdir(join(root, 'home'), { recursive: true })
    await mkdir(join(root, 'path'), { recursive: true })
    await mkdir(dataDir, { recursive: true })
    await writeFile(uvBinary, `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'uv 0.12.0'; exit 0; fi
if [ "$1" = "tool" ] && [ "$2" = "list" ] && [ "$3" = "--show-paths" ]; then
  if [ -e "$UV_TOOL_BIN_DIR/icode" ]; then
    printf 'icode-tui v0.33.0 (%s)\\n' "$UV_TOOL_DIR/icode-tui"
    printf -- '- icode (%s)\\n' "$UV_TOOL_BIN_DIR/icode"
    exit 0
  fi
  echo 'No tools installed'
  exit 0
fi
exit 64
`)
    await chmod(uvBinary, 0o755)
    await writeFile(uvEntry, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.33.0"; exit 0; fi
if [ "$1" = "self" ]; then echo "icode: error: unrecognized arguments: self python -c probe" >&2; exit 2; fi
exit 2
`)
    await chmod(uvEntry, 0o755)
    const interpreter = join(toolDir, 'icode-tui', 'bin', 'python')
    await mkdir(dirname(interpreter), { recursive: true })
    await writeFile(interpreter, `#!/bin/sh
printf '{"version":"0.33.0","python":"%s","prefix":"%s","config":"%s","sessionRoot":"%s"}\\n' "$0" "${join(toolDir, 'icode-tui')}" "$HOME/.chrys" "$HOME/.chrys"
`)
    await chmod(interpreter, 0o755)
    await writeFile(join(dataDir, 'install-target.json'), JSON.stringify({ entry: uvEntry, root: legacyRoot }))
    const bundle = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
      define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
    const moduleFile = join(root, 'lifecycle.mjs')
    await writeFile(moduleFile, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(moduleFile).href) as {
      createChrysLifecycle: (ctx: unknown, config: { dataDir: string }) => Promise<{ call: (input: unknown) => Promise<unknown> }>
    }
    const lifecycle = await createChrysLifecycle(observed.context, { dataDir })
    const result = await lifecycle.call({ action: 'status' }) as {
      status: { installed: boolean; discovery: { selected?: string; installations: Array<{ entry: string; method: string }> }; installation: { configDirectory: string; isolated?: boolean } }
    }
    checkpoint.equal(result.status.discovery.selected, uvEntry, 'the recorded uv entry is re-adopted by the discovery pass')
    checkpoint.equal(result.status.discovery.installations[0]!.method, 'uv')
    checkpoint.equal(result.status.installation.isolated, true, 'the recorded root is adopted instead of falling back to the host home')
    checkpoint.equal(result.status.installation.configDirectory, join(legacyRoot, 'home', '.chrys'), 'the config directory stays under the recorded root')
    const launched = await lifecycle.call({ action: 'adapter.launch' }) as { invocation: { environment: Record<string, string> } }
    checkpoint.equal(launched.invocation.environment.HOME, join(legacyRoot, 'home'), 'the launch environment keeps the recorded HOME')
    checkpoint.equal(launched.invocation.environment.XDG_CONFIG_HOME, join(legacyRoot, 'config'), 'the engine still reads its config tree inside the recorded root')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restoreHome()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a later discovery re-adopts a recorded pyapp data root through the lifecycle', { category: 'unit', reason: 'An entry switched back to the offline package is a pyapp installation with no root of its own: the only root it runs in is the one install-target.json pairs with it. Adopting it with the isolated-root fallback leaves a native instance rootless, so discovery reports the recorded config directory and `isolated: true` while `adapter.launch` starts the same entry on the host home — one installation with two data sets. The lifecycle adopt path is exercised end to end with the record as the only source of the root.', skip: process.platform === 'win32', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-pyapp-recorded-root-'))
  const observed = observedTestContext('icode-pyapp-recorded-root')
  const restoreHome = isolateUserHome(root)
  const saved = {
    PATH: process.env.PATH, ICODE_PROFILE: process.env.ICODE_PROFILE, ICODE_INSTALL_ROOT: process.env.ICODE_INSTALL_ROOT,
    ICODE_CHRYS_HOME: process.env.ICODE_CHRYS_HOME, ICODE_CHRYS_BINARY: process.env.ICODE_CHRYS_BINARY, ICODE_UV_BINARY: process.env.ICODE_UV_BINARY,
  }
  const dataRoot = join(root, 'chrys'), dataDir = join(root, 'plugin-state')
  const entry = join(dataRoot, 'bin', 'icode'), config = join(dataRoot, 'home', '.chrys')
  delete process.env.ICODE_PROFILE
  delete process.env.ICODE_INSTALL_ROOT
  delete process.env.ICODE_CHRYS_HOME
  delete process.env.ICODE_CHRYS_BINARY
  delete process.env.ICODE_UV_BINARY
  process.env.PATH = join(root, 'path')
  try {
    await mkdir(dirname(entry), { recursive: true })
    await mkdir(config, { recursive: true })
    await mkdir(join(dataRoot, 'runtime'), { recursive: true })
    await writeFile(join(dataRoot, 'runtime', 'pyvenv.cfg'), 'fake pyapp runtime\n')
    await mkdir(join(root, 'home'), { recursive: true })
    await mkdir(join(root, 'path'), { recursive: true })
    await mkdir(dataDir, { recursive: true })
    await writeFile(entry, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.33.0"; exit 0; fi
if [ "$1" = "self" ]; then
  printf '{"version":"0.33.0","python":"%s","prefix":"%s","config":"%s","sessionRoot":"%s"}\\n' "$PYAPP_INSTALL_DIR_CHRYS/python/bin/python" "$PYAPP_INSTALL_DIR_CHRYS" "$HOME/.chrys" "$HOME/.chrys"
  exit 0
fi
exit 2
`)
    await chmod(entry, 0o755)
    await writeFile(join(dataDir, 'install-target.json'), JSON.stringify({ entry, root: dataRoot }))
    const bundle = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
      define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
    const moduleFile = join(root, 'lifecycle.mjs')
    await writeFile(moduleFile, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(moduleFile).href) as {
      createChrysLifecycle: (ctx: unknown, config: { dataDir: string }) => Promise<{ call: (input: unknown) => Promise<unknown> }>
    }
    const lifecycle = await createChrysLifecycle(observed.context, { dataDir })
    const result = await lifecycle.call({ action: 'status' }) as {
      status: { discovery: { state: string; selected?: string; installations: Array<{ entry: string; method: string; paths: Record<string, { path?: string }> }> }; installation: { configDirectory: string; isolated?: boolean } }
    }
    checkpoint.equal(result.status.discovery.state, 'single', 'the recorded offline launcher is the only candidate')
    checkpoint.equal(result.status.discovery.selected, entry, 'the recorded offline launcher is re-adopted by the discovery pass')
    checkpoint.equal(result.status.discovery.installations[0]!.method, 'pyapp', 'the paired record keeps the offline launcher classified as a pyapp installation')
    checkpoint.equal(result.status.discovery.installations[0]!.paths.config.path, config, 'the engine self-report answers from the recorded root')
    checkpoint.equal(result.status.installation.configDirectory, config, 'the config directory stays under the recorded root')
    checkpoint.equal(result.status.installation.isolated, true, 'the recorded root is adopted instead of falling back to the host home')
    const launched = await lifecycle.call({ action: 'adapter.launch' }) as { invocation: { environment: Record<string, string> } }
    checkpoint.equal(launched.invocation.environment.HOME, join(dataRoot, 'home'), 'the launch environment keeps the recorded HOME')
    checkpoint.equal(launched.invocation.environment.XDG_CONFIG_HOME, join(dataRoot, 'config'), 'the engine still reads its config tree inside the recorded root')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restoreHome()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an unreadable uv degrades its own candidate instead of failing the whole discovery of an offline installation', { category: 'unit', reason: 'A uv that exists but cannot be executed is one candidate fact, not a device-wide failure: before this fix the inventory read threw, the inspect of every candidate rejected, discovery reported `failed`, and the working offline installation on the same machine could not be listed, selected or launched. The real bundled lifecycle drives the status and launch paths with a uv whose execute bit is cleared.', skip: process.platform === 'win32', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-unreadable-uv-discovery-'))
  const observed = observedTestContext('icode-unreadable-uv-discovery')
  const restoreHome = isolateUserHome(root)
  const saved = {
    PATH: process.env.PATH, ICODE_PROFILE: process.env.ICODE_PROFILE, ICODE_INSTALL_ROOT: process.env.ICODE_INSTALL_ROOT,
    ICODE_CHRYS_HOME: process.env.ICODE_CHRYS_HOME, ICODE_CHRYS_BINARY: process.env.ICODE_CHRYS_BINARY, ICODE_UV_BINARY: process.env.ICODE_UV_BINARY,
  }
  const dataRoot = join(root, 'chrys'), dataDir = join(root, 'plugin-state')
  const entry = join(dataRoot, 'bin', 'icode'), config = join(dataRoot, 'home', '.chrys')
  const uvBinary = join(root, 'uv', 'uv')
  delete process.env.ICODE_PROFILE
  delete process.env.ICODE_INSTALL_ROOT
  delete process.env.ICODE_CHRYS_HOME
  delete process.env.ICODE_CHRYS_BINARY
  process.env.ICODE_UV_BINARY = uvBinary
  process.env.PATH = join(root, 'path')
  try {
    await mkdir(dirname(entry), { recursive: true })
    await mkdir(config, { recursive: true })
    await mkdir(join(dataRoot, 'runtime'), { recursive: true })
    await writeFile(join(dataRoot, 'runtime', 'pyvenv.cfg'), 'fake pyapp runtime\n')
    await mkdir(join(root, 'home'), { recursive: true })
    await mkdir(join(root, 'path'), { recursive: true })
    await mkdir(dataDir, { recursive: true })
    await mkdir(dirname(uvBinary), { recursive: true })
    await writeFile(uvBinary, '#!/bin/sh\necho "uv 0.12.0"\n')
    await chmod(uvBinary, 0o644)
    await writeFile(entry, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.33.0"; exit 0; fi
if [ "$1" = "self" ]; then
  printf '{"version":"0.33.0","python":"%s","prefix":"%s","config":"%s","sessionRoot":"%s"}\\n' "$PYAPP_INSTALL_DIR_CHRYS/python/bin/python" "$PYAPP_INSTALL_DIR_CHRYS" "$HOME/.chrys" "$HOME/.chrys"
  exit 0
fi
exit 2
`)
    await chmod(entry, 0o755)
    await writeFile(join(dataDir, 'install-target.json'), JSON.stringify({ entry, root: dataRoot }))
    await writeFile(join(dataDir, 'selected-chrys.json'), JSON.stringify({ entry }))
    const bundle = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
      define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
    const moduleFile = join(root, 'lifecycle.mjs')
    await writeFile(moduleFile, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(moduleFile).href) as {
      createChrysLifecycle: (ctx: unknown, config: { dataDir: string }) => Promise<{ call: (input: unknown) => Promise<unknown> }>
    }
    const lifecycle = await createChrysLifecycle(observed.context, { dataDir })
    const result = await lifecycle.call({ action: 'status' }) as {
      status: { installed: boolean; discovery: { state: string; error?: string; selected?: string; installations: Array<{ entry: string; method: string; uvError?: string; paths: Record<string, { path?: string }> }> }; installation: { configDirectory: string; isolated?: boolean } }
    }
    checkpoint.notEqual(result.status.discovery.state, 'failed', `an unreadable uv must not fail the device-wide discovery (${result.status.discovery.error ?? 'no error'})`)
    checkpoint.equal(result.status.discovery.state, 'single', 'the offline launcher stays the only candidate')
    checkpoint.equal(result.status.discovery.selected, entry, 'the offline installation is still listed and selected')
    const installation = result.status.discovery.installations[0]!
    checkpoint.equal(installation.entry, entry, 'the offline installation is listed although uv cannot be read')
    checkpoint.equal(installation.method, 'pyapp', 'the candidate is still classified from its own launcher')
    checkpoint.match(installation.uvError ?? '', /uv could not be read \(EACCES\)/, 'the uv read failure stays on the candidate as a typed fact')
    checkpoint.equal(result.status.installed, true, 'the selected offline installation is available')
    checkpoint.equal(result.status.installation.configDirectory, config, 'the configuration directory stays under the recorded root')
    checkpoint.equal(result.status.installation.isolated, true, 'the recorded root is adopted instead of falling back to the host home')
    const launched = await lifecycle.call({ action: 'adapter.launch' }) as { invocation: { environment: Record<string, string> } }
    checkpoint.equal(launched.invocation.environment.HOME, join(dataRoot, 'home'), 'the offline installation can still be launched in its recorded root')
    checkpoint.equal(launched.invocation.environment.XDG_CONFIG_HOME, join(dataRoot, 'config'), 'the launch environment keeps the engine config tree inside the recorded root')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restoreHome()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('discovery, locate and launch agree on the recorded data root of a migrated uv installation', { category: 'unit', reason: 'A uv entry migrated from a legacy installation owns no root: the only root it runs in is the one install-target.json pairs with it. Discovery has to probe the engine in that root — otherwise it reports the host HOME and ~/.chrys while `adapter.launch` and the collaboration executor start the same entry with the recorded HOME, so one installation shows two different data sets even without a uv to uv upgrade.', skip: process.platform === 'win32', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-uv-recorded-root-agreement-'))
  const observed = observedTestContext('icode-uv-recorded-root-agreement')
  const restoreHome = isolateUserHome(root)
  const saved = {
    PATH: process.env.PATH, ICODE_PROFILE: process.env.ICODE_PROFILE, ICODE_INSTALL_ROOT: process.env.ICODE_INSTALL_ROOT,
    ICODE_CHRYS_HOME: process.env.ICODE_CHRYS_HOME, ICODE_CHRYS_BINARY: process.env.ICODE_CHRYS_BINARY, ICODE_UV_BINARY: process.env.ICODE_UV_BINARY,
    UV_TOOL_DIR: process.env.UV_TOOL_DIR, UV_TOOL_BIN_DIR: process.env.UV_TOOL_BIN_DIR, UV_CACHE_DIR: process.env.UV_CACHE_DIR, UV_PYTHON_INSTALL_DIR: process.env.UV_PYTHON_INSTALL_DIR,
  }
  const legacyRoot = join(root, 'chrys'), toolDir = join(root, 'uv', 'tools'), binDir = join(root, 'uv', 'bin')
  const uvEntry = join(binDir, 'icode'), sibling = join(toolDir, 'icode-tui', 'bin', 'python'), uvBinary = join(root, 'uv', 'uv'), dataDir = join(root, 'plugin-state')
  const config = join(legacyRoot, 'home', '.chrys')
  delete process.env.ICODE_PROFILE
  delete process.env.ICODE_INSTALL_ROOT
  delete process.env.ICODE_CHRYS_HOME
  delete process.env.ICODE_CHRYS_BINARY
  process.env.PATH = join(root, 'path')
  process.env.ICODE_UV_BINARY = uvBinary
  process.env.UV_TOOL_DIR = toolDir
  process.env.UV_TOOL_BIN_DIR = binDir
  process.env.UV_CACHE_DIR = join(root, 'uv', 'cache')
  process.env.UV_PYTHON_INSTALL_DIR = join(root, 'uv', 'python')
  try {
    await mkdir(toolDir, { recursive: true })
    await mkdir(binDir, { recursive: true })
    await mkdir(config, { recursive: true })
    await mkdir(join(root, 'home'), { recursive: true })
    await mkdir(join(root, 'path'), { recursive: true })
    await mkdir(dataDir, { recursive: true })
    await writeFile(uvBinary, `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'uv 0.12.0'; exit 0; fi
if [ "$1" = "tool" ] && [ "$2" = "list" ] && [ "$3" = "--show-paths" ]; then
  if [ -e "$UV_TOOL_BIN_DIR/icode" ]; then
    printf 'icode-tui v0.33.0 (%s)\\n' "$UV_TOOL_DIR/icode-tui"
    printf -- '- icode (%s)\\n' "$UV_TOOL_BIN_DIR/icode"
    exit 0
  fi
  echo 'No tools installed'
  exit 0
fi
exit 64
`)
    await chmod(uvBinary, 0o755)
    await writeFile(uvEntry, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.33.0"; exit 0; fi
if [ "$1" = "self" ]; then echo "icode: error: unrecognized arguments: self python -c probe" >&2; exit 2; fi
exit 2
`)
    await chmod(uvEntry, 0o755)
    await mkdir(dirname(sibling), { recursive: true })
    await writeFile(sibling, `#!/bin/sh
printf '{"version":"0.33.0","python":"%s","prefix":"%s","config":"%s","sessionRoot":"%s"}\\n' "$0" "${join(toolDir, 'icode-tui')}" "$HOME/.chrys" "$HOME/.chrys"
`)
    await chmod(sibling, 0o755)
    await writeFile(join(dataDir, 'install-target.json'), JSON.stringify({ entry: uvEntry, root: legacyRoot }))
    const bundle = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
      define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
    const moduleFile = join(root, 'lifecycle.mjs')
    await writeFile(moduleFile, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(moduleFile).href) as {
      createChrysLifecycle: (ctx: unknown, config: { dataDir: string }) => Promise<{ call: (input: unknown) => Promise<unknown> }>
    }
    const lifecycle = await createChrysLifecycle(observed.context, { dataDir })
    const result = await lifecycle.call({ action: 'status' }) as {
      status: { installed: boolean; discovery: { state: string; selected?: string; installations: Array<{ entry: string; method: string; environment: Record<string, string>; paths: Record<string, { path?: string }> }> }
        installation: { configDirectory: string; isolated?: boolean } }
    }
    checkpoint.equal(result.status.discovery.state, 'single', 'the recorded uv entry is the only candidate')
    checkpoint.equal(result.status.discovery.selected, uvEntry)
    const installation = result.status.discovery.installations[0]!
    checkpoint.equal(installation.method, 'uv')
    checkpoint.equal(installation.environment.HOME, join(legacyRoot, 'home'), 'discovery probes the engine in the recorded data root instead of the host home')
    checkpoint.equal(installation.environment.XDG_CONFIG_HOME, join(legacyRoot, 'config'), 'the discovered environment is the one the recorded root defines')
    checkpoint.equal(installation.paths.config.path, config, 'the engine self-report answers from the recorded root')
    checkpoint.ok(installation.paths.config.path!.startsWith(`${legacyRoot}/`), 'the reported configuration directory lives inside the recorded root')
    checkpoint.equal(result.status.installation.configDirectory, config, 'status reports the configuration directory discovery verified')
    const located = await lifecycle.call({ action: 'chrys.engine.locate' }) as { engine: { state: string; environment?: Record<string, string>; config?: string; sessionRoot?: string } }
    checkpoint.equal(located.engine.state, 'ready')
    checkpoint.equal(located.engine.environment?.HOME, join(legacyRoot, 'home'), 'locate hands the same root to the execution consumer')
    checkpoint.equal(located.engine.config, config)
    checkpoint.equal(located.engine.sessionRoot, config)
    const launched = await lifecycle.call({ action: 'adapter.launch' }) as { invocation: { environment: Record<string, string> } }
    checkpoint.equal(launched.invocation.environment.HOME, join(legacyRoot, 'home'), 'the launch environment and the located environment are the same root')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restoreHome()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the first status read after an interrupted switch whose selection still names the deleted launcher keeps the recorded data root', { category: 'unit', reason: 'A legacy→uv switch writes `{ uvEntry, root }` as soon as the uv entry lands, but the selection is only rewritten after verification: a shutdown in between leaves the selection on the launcher that switch deleted. The next status read classifies that selection as missing and resets the runtime; before this fix the reset rewrote the record from its entry format alone and dropped the root, losing the only pointer to the config, credentials and sessions the new uv entry runs on. The real bundled lifecycle drives the restart path: the record has to survive the reset, and the adoption that follows has to run the probe and the launch in the same recorded root.', skip: process.platform === 'win32', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-interrupted-switch-selection-'))
  const observed = observedTestContext('icode-interrupted-switch-selection')
  const restoreHome = isolateUserHome(root)
  const saved = {
    PATH: process.env.PATH, ICODE_PROFILE: process.env.ICODE_PROFILE, ICODE_INSTALL_ROOT: process.env.ICODE_INSTALL_ROOT,
    ICODE_CHRYS_HOME: process.env.ICODE_CHRYS_HOME, ICODE_CHRYS_BINARY: process.env.ICODE_CHRYS_BINARY, ICODE_UV_BINARY: process.env.ICODE_UV_BINARY,
    UV_TOOL_DIR: process.env.UV_TOOL_DIR, UV_TOOL_BIN_DIR: process.env.UV_TOOL_BIN_DIR, UV_CACHE_DIR: process.env.UV_CACHE_DIR, UV_PYTHON_INSTALL_DIR: process.env.UV_PYTHON_INSTALL_DIR,
  }
  const legacyRoot = join(root, 'chrys'), toolDir = join(root, 'uv', 'tools'), binDir = join(root, 'uv', 'bin')
  const uvEntry = join(binDir, 'icode'), sibling = join(toolDir, 'icode-tui', 'bin', 'python'), uvBinary = join(root, 'uv', 'uv'), dataDir = join(root, 'plugin-state')
  const config = join(legacyRoot, 'home', '.chrys')
  const deletedEntry = join(legacyRoot, 'bin', 'icode')
  delete process.env.ICODE_PROFILE
  delete process.env.ICODE_INSTALL_ROOT
  delete process.env.ICODE_CHRYS_HOME
  delete process.env.ICODE_CHRYS_BINARY
  process.env.PATH = join(root, 'path')
  process.env.ICODE_UV_BINARY = uvBinary
  process.env.UV_TOOL_DIR = toolDir
  process.env.UV_TOOL_BIN_DIR = binDir
  process.env.UV_CACHE_DIR = join(root, 'uv', 'cache')
  process.env.UV_PYTHON_INSTALL_DIR = join(root, 'uv', 'python')
  const record = () => readFile(join(dataDir, 'install-target.json'), 'utf8').then(value => JSON.parse(value) as { entry?: string; root?: string })
  try {
    await mkdir(toolDir, { recursive: true })
    await mkdir(binDir, { recursive: true })
    await mkdir(dirname(deletedEntry), { recursive: true })
    await mkdir(config, { recursive: true })
    await mkdir(join(root, 'home'), { recursive: true })
    await mkdir(join(root, 'path'), { recursive: true })
    await mkdir(dataDir, { recursive: true })
    await writeFile(uvBinary, `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'uv 0.12.0'; exit 0; fi
if [ "$1" = "tool" ] && [ "$2" = "list" ] && [ "$3" = "--show-paths" ]; then
  if [ -e "$UV_TOOL_BIN_DIR/icode" ]; then
    printf 'icode-tui v2.0.0 (%s)\\n' "$UV_TOOL_DIR/icode-tui"
    printf -- '- icode (%s)\\n' "$UV_TOOL_BIN_DIR/icode"
    exit 0
  fi
  echo 'No tools installed'
  exit 0
fi
exit 64
`)
    await chmod(uvBinary, 0o755)
    await writeFile(uvEntry, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.0.0"; exit 0; fi
if [ "$1" = "self" ]; then echo "icode: error: unrecognized arguments: self python -c probe" >&2; exit 2; fi
exit 2
`)
    await chmod(uvEntry, 0o755)
    await mkdir(dirname(sibling), { recursive: true })
    await writeFile(sibling, `#!/bin/sh
printf '{"version":"2.0.0","python":"%s","prefix":"%s","config":"%s","sessionRoot":"%s"}\\n' "$0" "${join(toolDir, 'icode-tui')}" "$HOME/.chrys" "$HOME/.chrys"
`)
    await chmod(sibling, 0o755)
    await writeFile(join(dataDir, 'install-target.json'), JSON.stringify({ entry: uvEntry, root: legacyRoot }))
    await writeFile(join(dataDir, 'selected-chrys.json'), JSON.stringify({ entry: deletedEntry }))
    const bundle = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/lifecycle.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
      define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
    const moduleFile = join(root, 'lifecycle.mjs')
    await writeFile(moduleFile, bundle.outputFiles![0]!.text)
    const { createChrysLifecycle } = await importFixtureModule(pathToFileURL(moduleFile).href) as {
      createChrysLifecycle: (ctx: unknown, config: { dataDir: string }) => Promise<{ call: (input: unknown) => Promise<unknown> }>
    }
    const lifecycle = await createChrysLifecycle(observed.context, { dataDir })
    const first = await lifecycle.call({ action: 'status' }) as {
      status: { installed: boolean; discovery: { missingSelected?: boolean; selected?: string }; installation: { configDirectory: string; isolated?: boolean } }
    }
    checkpoint.equal(first.status.discovery.selected, deletedEntry, 'the selection still names the launcher the switch deleted')
    checkpoint.equal(first.status.discovery.missingSelected, true, 'that selection is reported as a missing installation')
    checkpoint.equal(first.status.installed, false, 'nothing is installed at the selected entry')
    checkpoint.deepEqual(await record(), { entry: resolve(uvEntry), root: resolve(legacyRoot) },
      'the reset must not rewrite the record the interrupted switch wrote: the entry is still on disk, so it is the new installation and its root is the only pointer to the data it runs on')
    checkpoint.equal(first.status.installation.isolated, true, 'the instance runs in the recorded root the reset keeps')
    checkpoint.equal(first.status.installation.configDirectory, config, 'the configuration directory stays under the recorded root instead of falling back to the host home')
    const adopted = await lifecycle.call({ action: 'locate', entry: uvEntry }) as {
      status: { installed: boolean; discovery: { selected?: string; missingSelected?: boolean }; installation: { configDirectory: string; isolated?: boolean } }
    }
    checkpoint.equal(adopted.status.discovery.missingSelected, undefined, 'selecting the discovered installation clears the missing selection')
    checkpoint.equal(adopted.status.discovery.selected, uvEntry)
    checkpoint.equal(adopted.status.installed, true)
    checkpoint.equal(adopted.status.installation.isolated, true, 'the adoption runs the installation in the recorded root')
    checkpoint.equal(adopted.status.installation.configDirectory, config, 'the adopted installation keeps the configuration directory the probe verified')
    const launched = await lifecycle.call({ action: 'adapter.launch' }) as { invocation: { environment: Record<string, string> } }
    checkpoint.equal(launched.invocation.environment.HOME, join(legacyRoot, 'home'), 'the launch environment is the same recorded root the probe used')
    checkpoint.deepEqual(await record(), { entry: resolve(uvEntry), root: resolve(legacyRoot) }, 'adopting the pair leaves the record exactly as the interrupted switch wrote it')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restoreHome()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Mode B vs Mode C cross-platform environment construction isolates only APPDATA on Windows and preserves host PYAPP_INSTALL_DIR_CHRYS on POSIX', { category: 'unit', reason: 'V9 acceptance: Mode B (isolation: home) on Windows must redirect only APPDATA without overwriting LOCALAPPDATA or USERPROFILE; Mode B on macOS/Linux must redirect HOME/XDG while preserving PYAPP_INSTALL_DIR_CHRYS pointing to the host PyApp runtime directory; Mode C (isolation: full) isolates binary, runtime, and all home/AppData/XDG directories.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-isolation-env-'))
  try {
    const fullWin = chrysEnvironment(root, { isolation: 'full', platform: 'win32' })
    checkpoint.equal(fullWin.PYAPP_INSTALL_DIR_CHRYS, join(root, 'runtime'))
    checkpoint.equal(fullWin.USERPROFILE, join(root, 'home'))
    checkpoint.equal(fullWin.APPDATA, join(root, 'home', 'AppData', 'Roaming'))
    checkpoint.equal(fullWin.LOCALAPPDATA, join(root, 'home', 'AppData', 'Local'))

    const modeBWin = chrysEnvironment(root, { isolation: 'home', platform: 'win32' })
    checkpoint.equal(modeBWin.PYAPP_EXPOSE_PYTHON, '1')
    checkpoint.equal(modeBWin.APPDATA, join(root, 'home', 'AppData', 'Roaming'), 'Mode B on Windows isolates config/sessions via APPDATA')
    checkpoint.equal(modeBWin.LOCALAPPDATA, undefined, 'Mode B on Windows must not override LOCALAPPDATA')
    checkpoint.equal(modeBWin.USERPROFILE, undefined, 'Mode B on Windows must not override USERPROFILE')
    checkpoint.equal(modeBWin.HOME, undefined, 'Mode B on Windows must not override HOME')
    checkpoint.equal(modeBWin.PYAPP_INSTALL_DIR_CHRYS, undefined, 'Mode B on Windows leaves PyApp on host LOCALAPPDATA')

    const hostXdg = join(root, 'host-xdg-data')
    const modeBLinuxDefault = chrysEnvironment(root, { isolation: 'home', platform: 'linux', hostEnv: { XDG_DATA_HOME: hostXdg }, hostHome: join(root, 'host-home') })
    checkpoint.equal(modeBLinuxDefault.PYAPP_INSTALL_DIR_CHRYS, join(hostXdg, 'pyapp', 'chrys'), 'Mode B on Linux points PYAPP_INSTALL_DIR_CHRYS to host XDG PyApp root')
    checkpoint.equal(modeBLinuxDefault.HOME, join(root, 'home'))
    checkpoint.equal(modeBLinuxDefault.XDG_DATA_HOME, join(root, 'data'))
    checkpoint.equal(modeBLinuxDefault.XDG_CONFIG_HOME, join(root, 'config'))
    checkpoint.equal(modeBLinuxDefault.XDG_CACHE_HOME, join(root, 'cache'))
    checkpoint.equal(modeBLinuxDefault.USERPROFILE, undefined)

    const hostMacHome = join(root, 'mac-home')
    const modeBMacDefault = chrysEnvironment(root, { isolation: 'home', platform: 'darwin', hostEnv: {}, hostHome: hostMacHome })
    checkpoint.equal(modeBMacDefault.PYAPP_INSTALL_DIR_CHRYS, join(hostMacHome, 'Library', 'Application Support', 'pyapp', 'chrys'), 'Mode B on macOS points PYAPP_INSTALL_DIR_CHRYS to host Application Support PyApp root')
    checkpoint.equal(modeBMacDefault.HOME, join(root, 'home'))

    const exactHostDir = join(hostMacHome, 'Library', 'Application Support', 'pyapp', 'chrys', '1043', '0.36.0')
    const modeBMacExact = chrysEnvironment(root, { isolation: 'home', platform: 'darwin', runtimeInstallDir: exactHostDir, hostEnv: {}, hostHome: hostMacHome })
    checkpoint.equal(modeBMacExact.PYAPP_INSTALL_DIR_CHRYS, exactHostDir, 'Mode B honors an exact resolved host PyApp runtime directory')

    const ambientHostDir = join(root, 'ambient-pyapp')
    const modeBAmbient = chrysEnvironment(root, { isolation: 'home', platform: 'linux', hostEnv: { PYAPP_INSTALL_DIR_CHRYS: ambientHostDir }, hostHome: hostMacHome })
    checkpoint.equal(modeBAmbient.PYAPP_INSTALL_DIR_CHRYS, ambientHostDir, 'Mode B preserves an already-set host PYAPP_INSTALL_DIR_CHRYS')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Mode B official inspection resolves host PyApp runtime, preserves host PYAPP_INSTALL_DIR_CHRYS and leaves isolated root untouched on disk', { category: 'unit', reason: 'V9 acceptance: inspecting the host official PyApp launcher in Mode B (isolation: home) with an uncreated isolatedRoot must read the existing runtime from hostPyappDataRoot(), preserve PYAPP_INSTALL_DIR_CHRYS pointing to that host runtime, report isolated data paths, and create zero directories on disk.', skip: process.platform === 'win32', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-mode-b-pyapp-'))
  const savedData = process.env.XDG_DATA_HOME
  try {
    const version = '0.33.0'
    const hostHome = join(root, 'host-home')
    const hostDataHome = join(root, 'host-xdg-data')
    const isolatedRoot = join(root, 'mode-b-root')
    const official = join(hostHome, '.local', 'bin', 'icode')
    const pyappRoot = process.platform === 'darwin'
      ? join(hostHome, 'Library', 'Application Support', 'pyapp', 'chrys')
      : join(hostDataHome, 'pyapp', 'chrys')
    const runtimeInstallDir = join(pyappRoot, '10430532415012184944', version)
    const runtimePrefix = join(runtimeInstallDir, 'python')
    const runtimeBin = join(runtimePrefix, 'bin', 'chrys-runtime')
    await mkdir(dirname(official), { recursive: true })
    await mkdir(dirname(runtimeBin), { recursive: true })
    await writeFile(official, `#!/bin/sh\nif [ "$PYAPP_INSTALL_DIR_CHRYS" != "${runtimeInstallDir}" ]; then echo "Error: unexpected PYAPP_INSTALL_DIR_CHRYS=$PYAPP_INSTALL_DIR_CHRYS" >&2; exit 1; fi\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\nexit 1\n`)
    await chmod(official, 0o755)
    await writeFile(runtimeBin, `#!/bin/sh\nif [ "$PYAPP_INSTALL_DIR_CHRYS" != "${runtimeInstallDir}" ]; then echo "Error: unexpected PYAPP_INSTALL_DIR_CHRYS=$PYAPP_INSTALL_DIR_CHRYS" >&2; exit 1; fi\nprintf '{"version":"%s","python":"%s","prefix":"%s","config":"%s","sessionRoot":"%s"}\\n' "${version}" "${runtimeBin}" "${runtimePrefix}" "$HOME/.chrys" "$HOME/.chrys"\n`)
    await chmod(runtimeBin, 0o755)
    const bundled = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/discovery.ts'], bundle: true, write: false, format: 'esm', platform: 'node',
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
      plugins: [{ name: 'isolated-host-home', setup(plugin) {
        plugin.onResolve({ filter: /^node:os$/ }, args => args.namespace === 'isolated-host-home' ? { path: 'node:os', external: true } : { path: 'os', namespace: 'isolated-host-home' })
        plugin.onLoad({ filter: /.*/, namespace: 'isolated-host-home' }, () => ({ contents: `export * from 'node:os'; export const homedir = () => ${JSON.stringify(hostHome)};` }))
      } }],
    })
    const moduleFile = join(root, 'discovery.mjs')
    await writeFile(moduleFile, bundled.outputFiles[0].text)
    const inspector = await importFixtureModule(pathToFileURL(moduleFile).href) as { inspectChrys: typeof inspectChrys }
    process.env.XDG_DATA_HOME = hostDataHome
    const inspected = await inspector.inspectChrys(official, undefined, false, isolatedRoot, undefined, 'home')
    checkpoint.equal(inspected.error, undefined, 'Mode B inspection succeeds using host PyApp runtime')
    checkpoint.equal(inspected.method, 'pyapp', 'the official launcher stays classified as pyapp')
    checkpoint.equal(inspected.version, version)
    checkpoint.equal(inspected.environment.PYAPP_INSTALL_DIR_CHRYS, runtimeInstallDir, 'Mode B preserves PYAPP_INSTALL_DIR_CHRYS pointing to host PyApp runtime')
    checkpoint.equal(inspected.environment.HOME, join(isolatedRoot, 'home'))
    checkpoint.equal(inspected.paths.python.path, runtimeBin, 'runtime comes from host pyappDataRoot()')
    checkpoint.equal(inspected.paths.config.confidence, 'verified')
    checkpoint.equal(inspected.paths.config.path, join(isolatedRoot, 'home', '.chrys'), 'config path is isolated under isolatedRoot')
    checkpoint.equal(inspected.paths.sessionRoot.path, join(isolatedRoot, 'home', '.chrys'), 'sessionRoot is isolated under isolatedRoot')
    checkpoint.equal(await stat(isolatedRoot).then(() => true, () => false), false, 'isolatedRoot is never created during read-only inspection')
  } finally {
    if (savedData === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = savedData
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('isolated configuration access lazily creates missing parent directories while still rejecting a symlink configRoot', { category: 'unit', reason: 'Discovery keeps a fresh isolated root uncreated, so the first configuration read encounters a nested configRoot whose parent home/AppData chain does not exist yet. chrysConfiguration must create those missing parents while preserving checkedDirectory’s symlink rejection on configRoot itself.', skip: process.platform === 'win32', timeout: 30_000 }, async () => {
  const { chrysConfiguration } = await import('../../../domain/agent-adapter-icode/src/client/configuration/configuration.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-isolated-config-parent-'))
  try {
    const fakeEntry = join(root, 'fake-icode')
    await writeFile(fakeEntry, `#!/bin/sh
if [ "$1" = "acp" ]; then
  while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9][0-9]*\\).*/\\1/p')
    case "$line" in
      *'"method":"initialize"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentInfo":{"name":"chrys","version":"0.33.0"}}}\\n' "$id" ;;
      *'"method":"_profiles/agents/list"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"agents":[]}}\\n' "$id" ;;
      *'"method":"_profiles/models/list"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"models":[]}}\\n' "$id" ;;
    esac
  done
  exit 0
fi
exit 1
`)
    await chmod(fakeEntry, 0o755)
    const isolatedRoot = join(root, 'fresh-isolated-root', 'icode')
    const configRoot = join(isolatedRoot, 'home', 'AppData', 'Roaming', 'chrys')
    const env = chrysEnvironment(isolatedRoot, { isolation: 'home', platform: 'win32' })
    const stringEnv = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined))
    const listed = await chrysConfiguration({
      action: 'chrys.configuration.list',
      target: { entry: fakeEntry, target: fakeEntry, configRoot, version: '0.33.0' },
    }, stringEnv) as { inventory: { resources: unknown[] } }
    checkpoint.ok(Array.isArray(listed.inventory.resources), 'configuration list succeeds on a fresh uncreated isolated root')
    checkpoint.equal((await stat(configRoot)).isDirectory(), true, 'the nested isolated configRoot is materialized')

    const symlinkTestRoot = join(root, 'symlink-test-root', 'icode')
    const realTarget = join(root, 'real-target')
    const symlinkConfigRoot = join(symlinkTestRoot, 'home', '.chrys')
    await mkdir(realTarget, { recursive: true })
    await mkdir(dirname(symlinkConfigRoot), { recursive: true })
    await symlink(realTarget, symlinkConfigRoot)
    let symlinkRejected = false
    try {
      await chrysConfiguration({
        action: 'chrys.configuration.list',
        target: { entry: fakeEntry, target: fakeEntry, configRoot: symlinkConfigRoot, version: '0.33.0' },
      }, { HOME: join(symlinkTestRoot, 'home') })
    } catch (error) {
      symlinkRejected = error instanceof Error && /real directory/.test(error.message)
    }
    checkpoint.equal(symlinkRejected, true, 'a symlink configRoot is still rejected')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Mode C launcher rejecting self resolves direct PYAPP_INSTALL_DIR_CHRYS runtime immediately after explicit initialization without stale failure caching', { category: 'unit', reason: 'Real upstream iCode 0.29-0.36 PyApp builds reject `self` and unpack directly into <PYAPP_INSTALL_DIR_CHRYS>/python/chrys-runtime*. An unprepared Mode C root must fail read-only without poisoning selfInterfaces or inspections cache, and the very next inspection after explicit initialization must resolve verified isolated paths.', skip: process.platform === 'win32', timeout: 30_000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-modec-direct-runtime-')))
  try {
    const modeCRoot = join(root, 'isolated-full')
    const binDir = join(modeCRoot, 'bin')
    const entry = join(binDir, 'icode')
    const selfMarker = join(root, 'invoked-self')
    await mkdir(binDir, { recursive: true })
    await writeFile(entry, `#!/bin/sh
if [ ! -d "$HOME" ]; then
  echo 'Error: unable to find platform directories' >&2
  exit 1
fi
if [ "$1" = "self" ]; then
  : > "${selfMarker}"
  printf 'usage: -c [-h]\\n-c: error: unrecognized arguments: self python -c probe\\n' >&2
  exit 2
fi
if [ "$1" = "--version" ]; then
  echo '0.36.0'
  exit 0
fi
exit 2
`)
    await chmod(entry, 0o755)

    const before = await inspectChrys(entry, modeCRoot, true, modeCRoot, undefined, 'full')
    checkpoint.equal(before.method, 'teams-legacy')
    checkpoint.match(before.error ?? '', /unable to find platform directories/)
    checkpoint.equal(await stat(join(modeCRoot, 'home')).then(() => true, () => false), false)
    checkpoint.equal(await stat(join(modeCRoot, 'runtime')).then(() => true, () => false), false)

    const runtimeBin = join(modeCRoot, 'runtime', 'python', 'bin', 'chrys-runtime')
    await mkdir(join(modeCRoot, 'home'), { recursive: true })
    await mkdir(dirname(runtimeBin), { recursive: true })
    await writeFile(runtimeBin, `#!/bin/sh
printf '{"version":"0.36.0","python":"%s","prefix":"%s","config":"%s/.chrys","sessionRoot":"%s/.chrys"}\\n' "${runtimeBin}" "${join(modeCRoot, 'runtime', 'python')}" "$HOME" "$HOME"
`)
    await chmod(runtimeBin, 0o755)

    const after = await inspectChrys(entry, modeCRoot, true, modeCRoot, undefined, 'full')
    checkpoint.equal(after.error, undefined)
    checkpoint.equal(after.method, 'teams-legacy')
    checkpoint.equal(after.version, '0.36.0')
    checkpoint.equal(after.paths.config.confidence, 'verified')
    checkpoint.equal(after.paths.config.path, join(modeCRoot, 'home', '.chrys'))
    checkpoint.equal(after.paths.pyappRuntime.path, join(modeCRoot, 'runtime', 'python'))
    checkpoint.equal(after.environment.PYAPP_INSTALL_DIR_CHRYS, join(modeCRoot, 'runtime'))
    checkpoint.equal(await stat(selfMarker).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error }), false)
    await writeFile(runtimeBin, (await readFile(runtimeBin, 'utf8')).replace('0.36.0', '0.35.0'))
    const mismatch = await inspectChrys(entry, modeCRoot, true, modeCRoot, undefined, 'full', { fresh: true })
    checkpoint.match(mismatch.error ?? '', /运行时/)
    checkpoint.notEqual(mismatch.paths.config.confidence, 'verified')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
caseTest('iCode daily inspection accepts same-context replacement and retains metadata cache invalidation', { category: 'unit', reason: 'A real native probe changes launcher metadata, bytes or inode once while preserving its context; a stable retry succeeds and explicit refresh still invalidates cached results.', timeout: 60_000 }, async () => {
 const root=await mkdtemp(join(tmpdir(),'icode-stable-probe-')),entry=join(root,'icode'),venv=join(root,'venv'),python=join(venv,process.platform==='win32'?'Scripts/python.exe':'bin/python'),mode=join(root,'mode'),counter=join(root,'count'),fixed=new Date('2026-01-01T00:00:00Z')
 try {
  await mkdir(dirname(python),{recursive:true});await writeFile(entry,'launcher-one');await utimes(entry,fixed,fixed);await writeFile(mode,'stable')
  const report={version:'0.38.0',python,prefix:venv,config:join(root,'config'),sessionRoot:join(root,'sessions')}
  await writeNativeExecutable(python,`#!${process.execPath}\nconst fs=require('node:fs'),entry=${JSON.stringify(entry)},modeFile=${JSON.stringify(mode)},mode=fs.readFileSync(modeFile,'utf8');fs.appendFileSync(${JSON.stringify(counter)},'x');if(mode==='bytes')fs.writeFileSync(entry,'launcher-two');if(mode==='replace'){const bytes=fs.readFileSync(entry);fs.renameSync(entry,entry+'.previous');fs.writeFileSync(entry,bytes)}if(mode!=='stable'){fs.utimesSync(entry,${fixed.getTime()/1000},${fixed.getTime()/1000});fs.writeFileSync(modeFile,'stable')}setTimeout(()=>console.log(${JSON.stringify(JSON.stringify(report))}),50)`)
  const inspect=(fresh=false)=>inspectChrys(entry,undefined,false,undefined,venv,'full',{version:'0.38.0',fresh})
  const initial=await Promise.all([inspect(),inspect(),inspect()]);initial.forEach(value=>checkpoint.equal(value.error,undefined));checkpoint.equal(await readFile(counter,'utf8'),'x')
  checkpoint.equal((await inspect()).error,undefined);checkpoint.equal(await readFile(counter,'utf8'),'x')
  await utimes(entry,fixed,fixed);checkpoint.equal((await inspect()).error,undefined);checkpoint.equal(await readFile(counter,'utf8'),'xx')
  checkpoint.equal((await inspect(true)).error,undefined);checkpoint.equal(await readFile(counter,'utf8'),'xxx')
  await writeFile(mode,'bytes');const edited=await inspect(true);checkpoint.deepEqual(edited,initial[0])
  await writeFile(mode,'replace');const replaced=await inspect(true);checkpoint.deepEqual(replaced,initial[0])
  await writeFile(mode,'metadata');checkpoint.deepEqual(await inspect(true),initial[0])
  checkpoint.equal((await readFile(counter,'utf8')).length,9,'each in-probe change needs one stable retry, including metadata-only changes')
  checkpoint.deepEqual(await inspect(),initial[0]);checkpoint.equal((await readFile(counter,'utf8')).length,9,'the stable retry is cached')
 }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('iCode discovery retries a launcher changed during inspection before caching the new version', {
  category: 'unit', reason: 'A real native probe returns its old version after replacing the launcher with restored mtime; concurrent callers must share one stable retry and never cache the old result.', timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-probe-upgrade-'))
  const entry = join(root, 'icode'), venv = join(root, 'venv'), python = join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
  const counter = join(root, 'count'), fixed = new Date('2026-01-01T00:00:00Z')
  try {
    await mkdir(dirname(python), { recursive: true })
    await writeFile(entry, '0.38.0'); await utimes(entry, fixed, fixed)
    const report = { python, prefix: venv, config: join(root, 'config'), sessionRoot: join(root, 'sessions') }
    await writeNativeExecutable(python, `#!${process.execPath}
const fs = require('node:fs'), entry = ${JSON.stringify(entry)};
const version = fs.readFileSync(entry, 'utf8');
fs.appendFileSync(${JSON.stringify(counter)}, 'x');
if (version === '0.38.0') { fs.writeFileSync(entry, '0.39.0'); fs.utimesSync(entry, ${fixed.getTime()/1000}, ${fixed.getTime()/1000}); }
setTimeout(() => console.log(JSON.stringify({ ...${JSON.stringify(report)}, version })), 50);
`)
    const inspect = () => inspectChrys(entry, undefined, false, undefined, venv)
    const values = await Promise.all([inspect(), inspect(), inspect()])
    for (const value of values) { checkpoint.equal(value.error, undefined); checkpoint.equal(value.version, '0.39.0') }
    checkpoint.equal((await stat(entry)).mtimeMs, fixed.getTime(), 'restored mtime cannot conceal the in-probe replacement')
    checkpoint.equal(await readFile(counter, 'utf8'), 'xx', 'concurrent callers share both attempts')
    checkpoint.deepEqual(await inspect(), values[0])
    checkpoint.equal(await readFile(counter, 'utf8'), 'xx', 'only the stable new-version result is cached')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode discovery fails closed after repeated launcher changes and recovers on the next request', {
  category: 'unit', reason: 'A real probe keeps mutating its launcher; the bounded retry returns an explicit uncached error, while a later stable request probes again and can be cached.', timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-probe-churn-'))
  const entry = join(root, 'icode'), venv = join(root, 'venv'), python = join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
  const counter = join(root, 'count'), mode = join(root, 'mode')
  try {
    await mkdir(dirname(python), { recursive: true })
    await writeFile(entry, 'launcher'); await writeFile(mode, 'changing')
    const report = { version: '0.39.0', python, prefix: venv, config: join(root, 'config'), sessionRoot: join(root, 'sessions') }
    await writeNativeExecutable(python, `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(counter)}, 'x');
if (fs.readFileSync(${JSON.stringify(mode)}, 'utf8') === 'changing') fs.appendFileSync(${JSON.stringify(entry)}, '+');
setTimeout(() => console.log(${JSON.stringify(JSON.stringify(report))}), 50);
`)
    const inspect = () => inspectChrys(entry, undefined, false, undefined, venv)
    checkpoint.match((await inspect()).error!, /kept changing during inspection/)
    checkpoint.equal(await readFile(counter, 'utf8'), 'xx', 'one request retries at most once')
    checkpoint.match((await inspect()).error!, /kept changing during inspection/)
    checkpoint.equal(await readFile(counter, 'utf8'), 'xxxx', 'the unstable result is not cached')
    await writeFile(mode, 'stable')
    const stable = await inspect()
    checkpoint.equal(stable.error, undefined); checkpoint.equal(stable.version, '0.39.0')
    checkpoint.deepEqual(await inspect(), stable)
    checkpoint.equal(await readFile(counter, 'utf8'), 'xxxxx', 'a stable later request recovers and is cached')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('POSIX iCode launcher ownership admits system-wide read-only root binaries for external use while rejecting foreign users, writable root files, and mutable system entries', {
  category: 'unit', reason: 'Verifies shared-Linux root-installed read-only /usr/local/bin/icode admission policy and fail-closed rejection of non-root foreign users, writable root files, foreign symlinks, and mutable managed paths.', timeout: 30_000,
}, async () => {
  const { isTrustedPosixIcodeLauncherOwner } = await import('../../../domain/agent-adapter-icode/src/client/runtime-command.js')

  checkpoint.equal(isTrustedPosixIcodeLauncherOwner({ currentUid: 21003, entryUid: 21003, entryMode: 0o755, allowSystemRoot: false }), true)
  checkpoint.equal(isTrustedPosixIcodeLauncherOwner({ currentUid: 21003, entryUid: 21003, entryMode: 0o755, linkUid: 21003, allowSystemRoot: false }), true)

  checkpoint.equal(isTrustedPosixIcodeLauncherOwner({ currentUid: 21003, entryUid: 0, entryMode: 0o755, allowSystemRoot: true }), true)
  checkpoint.equal(isTrustedPosixIcodeLauncherOwner({ currentUid: 21003, entryUid: 0, entryMode: 0o555, linkUid: 0, allowSystemRoot: true }), true)
  checkpoint.equal(isTrustedPosixIcodeLauncherOwner({ currentUid: 21003, entryUid: 0, entryMode: 0o755, linkUid: 21003, allowSystemRoot: true }), true)

  checkpoint.equal(isTrustedPosixIcodeLauncherOwner({ currentUid: 21003, entryUid: 0, entryMode: 0o755, allowSystemRoot: false }), false)
  checkpoint.equal(isTrustedPosixIcodeLauncherOwner({ currentUid: 21003, entryUid: 21003, entryMode: 0o755, linkUid: 0, allowSystemRoot: false }), false)

  checkpoint.equal(isTrustedPosixIcodeLauncherOwner({ currentUid: 21003, entryUid: 0, entryMode: 0o775, allowSystemRoot: true }), false)
  checkpoint.equal(isTrustedPosixIcodeLauncherOwner({ currentUid: 21003, entryUid: 0, entryMode: 0o777, allowSystemRoot: true }), false)

  checkpoint.equal(isTrustedPosixIcodeLauncherOwner({ currentUid: 21003, entryUid: 2001, entryMode: 0o755, allowSystemRoot: true }), false)
  checkpoint.equal(isTrustedPosixIcodeLauncherOwner({ currentUid: 21003, entryUid: 0, entryMode: 0o755, linkUid: 2001, allowSystemRoot: true }), false)

  if (process.platform !== 'win32' && process.getuid && process.getuid() !== 0) {
    const sh = '/bin/sh'
    const shInfo = await stat(sh)
    if (shInfo.isFile() && shInfo.uid === 0 && (shInfo.mode & 0o022) === 0) {
      const root = await mkdtemp(join(tmpdir(), 'icode-root-bin-'))
      try {
        const runtime = new ChrysRuntime({ binaryPath: sh, dataDir: join(root, 'state'), gateway: { async download() { throw new Error('not used') } } })
        try {
          runtime.adoptInstallation(sh, 'external', undefined, undefined, '0.40.0', undefined, undefined, undefined, undefined, 'home')
          checkpoint.equal(runtime.isManageable(), false, 'adopted external root installation stays non-manageable')
          const instructions = await runtime.launchInstructions(root)
          checkpoint.equal(instructions.entry, sh)

          runtime.adoptInstallation(sh, 'pyapp', undefined, undefined, '0.40.0')
          await checkpoint.rejects(() => runtime.launchInstructions(root), /not owned by the current system user/)
        } finally {
          await runtime.stop()
        }
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  }
})

caseTest('Legacy chrys launcher binaries are not auto-discovered while icode binaries and multi-instance hook deduplication work cleanly', {
  category: 'unit',
  reason: 'Verifies that auto-discovery ignores legacy chrys/chrys.exe launchers in user bin directories while discovering icode, and that chrysHookBindings deduplicates attached instances by configRoot.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-no-chrys-discovery-'))
  const restoreHome = isolateUserHome(root)
  try {
    const localBin = join(root, 'home', '.local', 'bin')
    await mkdir(localBin, { recursive: true })
    const icodeBin = join(localBin, process.platform === 'win32' ? 'icode.exe' : 'icode')
    const chrysBin = join(localBin, process.platform === 'win32' ? 'chrys.exe' : 'chrys')
    await writeFile(icodeBin, 'icode')
    await writeFile(chrysBin, 'chrys')
    if (process.platform !== 'win32') {
      await chmod(icodeBin, 0o755)
      await chmod(chrysBin, 0o755)
      process.env.PATH = localBin
    }
    const candidates = await discoverChrysCandidates({})
    checkpoint.equal(candidates.some(item => item.candidate.endsWith('chrys') || item.candidate.endsWith('chrys.exe')), false)
    if (process.platform !== 'win32') {
      checkpoint.equal(candidates.some(item => item.candidate === icodeBin), true)
    }

    const bindings = chrysHookBindings({
      installed: true,
      version: '0.41.0',
      versionKnown: true,
      platform: 'macos-aarch64',
      discovery: {
        state: 'multiple',
        installations: [
          { entry: '/opt/a/icode', target: '/opt/a/icode', method: 'pyapp', owner: 'dev', version: '0.41.0', paths: { config: { path: '/home/dev/.chrys', confidence: 'verified' } } },
          { entry: '/opt/b/icode', target: '/opt/b/icode', method: 'uv', owner: 'dev', version: '0.40.0', paths: { config: { path: '/home/dev/.chrys', confidence: 'verified' } } },
          { entry: '/opt/c/icode', target: '/opt/c/icode', method: 'external', owner: 'dev', version: '0.41.0', paths: { config: { path: '/home/dev/.chrys-alt', confidence: 'verified' } } },
          { entry: '/opt/d/icode', target: '/opt/d/icode', method: 'external', owner: 'dev', version: '0.41.0', paths: { config: { path: '/home/dev/.chrys-unattached', confidence: 'verified' } } },
        ],
      },
    }, entry => entry !== '/opt/d/icode')
    checkpoint.deepEqual(bindings.map(item => [item.entry, item.configRoot]), [
      ['/opt/a/icode', '/home/dev/.chrys'],
      ['/opt/c/icode', '/home/dev/.chrys-alt'],
    ])
  } finally {
    restoreHome()
    await rm(root, { recursive: true, force: true })
  }
})

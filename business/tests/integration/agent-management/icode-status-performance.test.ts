// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChrysRuntime } from '../../../domain/agent-adapter-icode/src/client/runtime.js'

caseTest('Repeated discovery of the same iCode preserves PATH verification until its identity or TTL changes', { category: 'unit', reason: 'Public status reads use real launcher files and a counted environment probe; no user PATH or terminal is changed.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-status-cache-'))
  const entry = join(root, 'icode'), other = join(root, 'other-icode')
  const runtime = new ChrysRuntime({ dataDir: root, binaryPath: entry, nativeEnvironment: true, gateway: { async download() { throw new Error('status must not download an installer') } } })
  let reads = 0, now = Date.now()
  t.mock.method(Date, 'now', () => now)
  t.mock.method(runtime as any, 'readCommandEnvironment', async () => { reads++; return { state: 'ready', directory: root } })
  t.mock.method(runtime as any, 'probe', async () => '2.0.0')
  t.mock.method(runtime, 'launchContext', async () => ({ mode: 'instructions', hostname: 'fixture', user: 'fixture', cwd: root }))
  const adopt = (path = entry, version = '1.0.0') => runtime.adoptInstallation(path, 'external', undefined, { config: join(root, 'config'), sessionRoot: join(root, 'sessions') }, version)
  try {
    await mkdir(join(root, 'config'))
    await Promise.all([writeFile(entry, 'fixture'), writeFile(other, 'fixture')])
    adopt()
    const first = await runtime.status()
    first.commandEnvironment!.state = 'failed'
    adopt()
    assert.equal((await runtime.status()).commandEnvironment!.state, 'ready')
    assert.equal(reads, 1, 're-adopting the same installation does not spawn another PATH check')
    adopt(entry, '2.0.0')
    assert.equal((await runtime.status()).version, '2.0.0')
    assert.equal(reads, 2, 'a version change invalidates the cached verification')
    adopt(other, '2.0.0')
    await runtime.status()
    assert.equal(reads, 3, 'switching launchers invalidates the cached verification')
    now += 60_001
    await runtime.status()
    assert.equal(reads, 4, 'unchanged installations still re-verify after the bounded cache expires')
  } finally { await runtime.stop(); await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode status reports isolation from the instance runtime root, which every adopted method keeps', { category: 'unit', reason: 'An isolated client owns its runtime root for every installation method it adopts, so a pyapp or uv adoption no longer drops the isolation fact or installs outside that root; a native client that manages the user installation reports none.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-status-isolation-'))
  const entry = join(root, 'bin', 'icode')
  const previousProfile = process.env.ICODE_PROFILE
  process.env.ICODE_PROFILE = 'test'
  const runtime = new ChrysRuntime({ dataDir: join(root, 'state'), binaryPath: entry, runtimeRoot: join(root, 'chrys'), gateway: { async download() { throw new Error('status must not download an installer') } } })
  t.mock.method(runtime as any, 'readCommandEnvironment', async () => ({ state: 'isolated', directory: join(root, 'bin') }))
  t.mock.method(runtime as any, 'probe', async () => '1.0.0')
  t.mock.method(runtime, 'launchContext', async () => ({ mode: 'instructions', hostname: 'fixture', user: 'fixture', cwd: root }))
  const nativeEntry = join(root, 'native-icode')
  const native = new ChrysRuntime({ dataDir: join(root, 'native-state'), binaryPath: nativeEntry, nativeEnvironment: true, gateway: { async download() { throw new Error('status must not download an installer') } } })
  t.mock.method(native as any, 'readCommandEnvironment', async () => ({ state: 'ready', directory: root }))
  t.mock.method(native as any, 'probe', async () => '1.0.0')
  t.mock.method(native, 'launchContext', async () => ({ mode: 'instructions', hostname: 'fixture', user: 'fixture', cwd: root }))
  try {
    await mkdir(join(root, 'bin'))
    await writeFile(entry, 'fixture')
    await writeFile(nativeEntry, 'fixture')
    assert.equal((await runtime.status()).installation!.isolated, true, 'the isolated runtime root keeps the isolation fact')
    runtime.adoptInstallation(entry, 'pyapp', undefined, { config: join(root, 'config'), sessionRoot: join(root, 'sessions') }, '1.0.0')
    assert.equal((await runtime.status()).installation!.isolated, true, 'a pyapp adoption keeps the isolated root instead of installing outside it')
    runtime.adoptInstallation(entry, 'uv', undefined, { config: join(root, 'config'), sessionRoot: join(root, 'sessions') }, '1.0.0')
    assert.equal((await runtime.status()).installation!.isolated, true, 'a uv adoption keeps the isolated root as well')
    runtime.adoptInstallation(entry, 'teams-legacy', join(root, 'chrys'), { config: join(root, 'config'), sessionRoot: join(root, 'sessions') }, '1.0.0')
    assert.equal((await runtime.status()).installation!.isolated, true, 'an isolated-root installation reports isolation again')
    native.adoptInstallation(nativeEntry, 'pyapp', undefined, { config: join(root, 'native-config'), sessionRoot: join(root, 'native-sessions') }, '1.0.0')
    assert.equal((await native.status()).installation!.isolated, false, 'a native instance manages the user installation and reports no isolation')
  } finally {
    if (previousProfile === undefined) delete process.env.ICODE_PROFILE
    else process.env.ICODE_PROFILE = previousProfile
    await native.stop(); await runtime.stop(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('iCode status reuses discovered versions while failed discovery suppresses native probes', { category: 'unit', reason: 'The merged lifecycle combines discovered-version reuse with the fail-closed probe switch; counted probes prove that neither known versions nor failed discovery launch another command.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-status-discovery-'))
  const entry = join(root, 'icode')
  const runtime = new ChrysRuntime({ dataDir: root, binaryPath: entry, nativeEnvironment: true, gateway: { async download() { throw new Error('status must not download an installer') } } })
  let probes = 0
  t.mock.method(runtime as any, 'probe', async () => { probes++; return '2.0.0' })
  t.mock.method(runtime as any, 'readCommandEnvironment', async () => ({ state: 'ready', directory: root }))
  t.mock.method(runtime, 'launchContext', async () => ({ mode: 'instructions', hostname: 'fixture', user: 'fixture', cwd: root }))
  try {
    await writeFile(entry, 'fixture')
    assert.equal((await runtime.status(true, '1.0.0')).version, '1.0.0')
    assert.equal(probes, 0)
    const failed = await runtime.status(false, '1.0.0')
    assert.equal(failed.versionKnown, false)
    assert.equal(failed.version, undefined)
    assert.equal(probes, 0)
    assert.equal((await runtime.status()).version, '2.0.0')
    assert.equal(probes, 1, 'a normal status without discovery still probes the selected runtime')
  } finally { await runtime.stop(); await rm(root, { recursive: true, force: true }) }
})

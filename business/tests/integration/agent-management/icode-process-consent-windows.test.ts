// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { captureInstallationProof, verifyInstallationProof } from '../../../domain/agent-adapter-icode/src/client/installation-verification.js'
import { acquireChrysLock } from '../../../domain/agent-adapter-icode/src/client/operation-lock.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import { writeNativeExecutable } from '../../../../engineering/testing/native-executable-fixture.js'
import { runChrysCommand } from '../../../domain/agent-adapter-icode/src/client/runtime-command.js'
import { windowsLauncherInUse, terminateWindowsSessions, terminateIdentifiedIcodeProcess, identifySessionProcesses } from '../../../domain/agent-adapter-icode/src/client/process-control.js'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { orderedLockDirectories } from '../../../domain/agent-adapter-icode/src/client/installation-path.js'
import { ChrysRuntime } from '../../../domain/agent-adapter-icode/src/client/runtime.js'
import { clearInstallTargetOnUninstall, recordedInstallTarget, restoreInstallTarget, recordedInstallationRootFor, saveInstallTarget, readInstallTarget } from '../../../domain/agent-adapter-icode/src/client/runtime-storage.js'

caseTest('Windows switching back restores the original operation, data pairing and session binding', {
  category: 'unit', reason: 'A temporary install-target and legacy operation exercise the real restore, adoption and uninstall metadata operations without starting an installer.',
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-alias-')), entry = join(dataDir, 'iCode A', 'chrys.exe')
  const alias = entry.toUpperCase().replaceAll('\\','/'), other = join(dataDir, 'other', 'chrys.exe')
  const root = join(dataDir, 'data A'), otherRoot = join(dataDir, 'data B'), id = randomUUID(), at = new Date().toISOString()
  const runtime = new ChrysRuntime({ dataDir, binaryPath: entry, gateway: { async download() { throw new Error('unexpected download') } } })
  try {
    assert.deepEqual(orderedLockDirectories([dirname(other), dirname(entry), dirname(alias)]), [dirname(entry), dirname(other)])
    await saveInstallTarget(dataDir, other, otherRoot)
    await saveInstallTarget(dataDir, entry, root)
    await saveInstallTarget(dataDir, alias)
    await restoreInstallTarget(dataDir, 'win32', await readInstallTarget(dataDir))
    assert.equal(await recordedInstallTarget(dataDir), resolve(alias))
    assert.equal(await recordedInstallationRootFor(dataDir, entry), root)
    assert.equal(await recordedInstallationRootFor(dataDir, other), otherRoot)
    await mkdir(dirname(entry), { recursive: true })
    await writeFile(entry, 'fixture')
    await mkdir(join(dataDir, 'operations'))
    await writeFile(join(dataDir, 'operations', 'history.json'), JSON.stringify([{ id, phase: 'failed', failedPhase: 'downloading', installationEntry: alias, toVersion: '2.0.0', startedAt: at, completedAt: at }]))
    await runtime.initialize()
    runtime.adoptInstallation(other, 'pyapp')
    await assert.rejects(runtime.start('2.0.0', undefined, { retryOf: id }), /安装位置或版本已变化/)
    runtime.adoptInstallation(entry, 'pyapp')
    assert.equal((await runtime.operationSnapshot()).operation?.id, id)
    const installation = { entry: alias, target: entry, method: 'pyapp' as const, owner: 'fixture', paths: {}, environment: {} }
    runtime.setSessionInstallation(installation)
    assert.throws(() => runtime.setSessionInstallation({ ...installation, entry: other }), /不一致/)
    await assert.rejects(runtime.start('3.0.0', undefined, { retryOf: id }), /安装位置或版本已变化/)
    await clearInstallTargetOnUninstall(dataDir, entry)
    assert.equal((await readInstallTarget(dataDir))?.entry, other)
    assert.equal(await recordedInstallationRootFor(dataDir, other), otherRoot)
  } finally { await runtime.stop(); await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('Windows installation proofs do not read locked settings or lease files', { category: 'harness', reason: 'PowerShell holds exclusive Windows file handles on isolated native lease paths and real configuration data; no user installation is touched.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-locks-')), config = join(root, 'config')
  const leases = [join(config, 'sessions/.locks/session.active.lock'), join(config, 'sessions/.locks/session.write.lock'), join(config, 'sessions/.locks/session.active.json'), join(config, 'sessions/session/trajectory/writer.lock')]
  const settings = join(config, 'settings.yaml')
  try {
    for (const file of [settings, ...leases]) { await mkdir(dirname(file), { recursive: true }); await writeFile(file, 'preserved') }
    for (const files of [leases, [settings]]) {
      const quoted = files.map(file => `'${file.replaceAll("'", "''")}'`).join(',')
      const script = `$ErrorActionPreference='Stop';$handles=@();try{foreach($file in @(${quoted})){$handles += [IO.File]::Open($file,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)};[Console]::WriteLine('READY');[Console]::In.ReadLine() | Out-Null}finally{foreach($handle in $handles){$handle.Dispose()}}`
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      let output = '', errors = '', failure: Error | undefined
      child.stdout.on('data', chunk => { output += chunk }); child.stderr.on('data', chunk => { errors += chunk }); child.once('error', error => { failure = error })
      const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
      try {
        await waitFor(() => { if (failure) throw failure; if (child.exitCode !== null) throw new Error(`exclusive handle fixture exited: ${errors}`); return output }, value => value.includes('READY'), 'exclusive file handles acquired')
        const proof = await captureInstallationProof({entry:join(root,'chrys.exe'), dataPaths:{config,sessionRoot:config},dataOperationId:randomUUID(),effect:'unchanged'})
        await verifyInstallationProof(proof)
        assert.equal(proof.dataIdentity, undefined)
        child.stdin.end('\n');await closed;assert.equal(child.exitCode,0,errors)
      } finally { if (child.exitCode === null) child.kill(); await closed }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Windows process consent checks real creation identity and ends only an isolated fixture process', { category: 'harness', reason: 'A native executable created under a temporary test directory exercises CIM discovery and handle-bound termination; no existing user process is selected.', timeout: 45_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-process-consent-')), entry = join(root, 'icode.exe')
  await writeNativeExecutable(entry, `#!${process.execPath}\nsetInterval(()=>{},1000)`)
  const child = spawn(entry, [], { stdio: 'ignore', windowsHide: true })
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  try {
    await waitFor(() => windowsLauncherInUse(entry), Boolean, 'fixture launcher is in use')
    assert.equal(await windowsLauncherInUse(join(root, 'other.exe')), false)
    let calls = 0
    const execute: typeof runChrysCommand = (...args) => {
      calls++
      assert.doesNotMatch(args[1].join(' '),/GetOwnerSid|Get-CimInstance/)
      return runChrysCommand(...args)
    }
    const native = await identifySessionProcesses([child.pid!, child.pid!, process.pid], execute)
    assert.equal(calls, 1)
    assert.equal(native.length, 2)
    const [target,self] = native
    assert.equal(target.pid, child.pid)
    assert.equal(target.canTerminate, true)
    assert.equal(target.executablePath?.toLowerCase(),entry.toLowerCase())
    assert.equal(self.canTerminate,false,'Teams process and its ancestry remain protected')
    await assert.rejects(terminateIdentifiedIcodeProcess({ ...target, createdAt: '0' }), /身份已变化/)
    assert.equal(child.exitCode, null, 'changed birth identity never terminates the process')
    const result = await terminateWindowsSessions([target], execute)
    assert.equal(calls, 2)
    assert.deepEqual(result, [{pid:child.pid, state:'terminated'}])
    await closed
  } finally { if (child.exitCode === null) child.kill(); await closed; await rm(root, { recursive: true, force: true }) }
})

caseTest('Windows maintenance locks distinguish contention, invalid paths and subsequent release', {
  category:'harness', reason:'Two real helper processes compete for one temporary maintenance file. No user installation is locked.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(),'icode-lock-test-')), path = join(root,'.chrys-management.lock')
  try {
    const release = await acquireChrysLock(path)
    try {
      await assert.rejects(acquireChrysLock(path), (error: any) => {
        assert.equal(error.code,'maintenance-lock-busy')
        assert.equal(error.path,path)
        assert.doesNotMatch(error.cause.message,/�/)
        return true
      })
    } finally { await release() }
    await (await acquireChrysLock(path))()
    await assert.rejects(acquireChrysLock(root),{code:'maintenance-lock-invalid',path:root})
  } finally { await rm(root,{recursive:true,force:true}) }
})

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { WindowsTerminalFocusResult } from '../../support/windows-terminal-focus.js'
import type { WindowsCrossPrivilegeResult, WindowsTerminalElevatedLaunchResult } from '../../support/windows-elevated-probe.js'
import { promisify } from 'node:util'
import { launchCliTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { agentEnvironmentKeys, readWindowsAgentEnvironment, readWindowsPersistedEnvironment } from '@icode-teams/plugin-sdk/node/process-environment'
import { readWindowsProcessSnapshot, windowsProcessDescendsFrom } from '../../../domain/agent-adapter-icode/src/client/session-terminal.js'
import { AgentEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import { piInvocation } from '../../../domain/agent-adapter-pi/src/client/probe.js'
import { ensureWindowsControlPipeHelper } from '../../../../framework/tests/support/client/windows-control-pipe-helper.js'

const execute = promisify(execFile)

caseTest('Windows Pi invocation binds the launch context and validates npm target changes', { category: 'unit', reason: 'A real npm-style .cmd installation keeps its daily binding after same-context edits, changes it for a new script or environment, and rejects malformed or inconsistent launchers.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-pi-invocation-'))
  try {
    const packageRoot = join(root, 'node_modules', 'pi-fixture'), script = join(packageRoot, 'cli.js'), launcher = join(root, 'pi.cmd')
    await mkdir(packageRoot, { recursive: true })
    await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name: 'pi-fixture', bin: { pi: 'cli.js' } }))
    await writeFile(script, '#!/usr/bin/env node\nconsole.log("0.85.1")\n')
    await writeFile(launcher, ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', 'IF EXIST "%dp0%\\node.exe" (', 'SET "_prog=%dp0%\\node.exe"', ') ELSE (', 'SET "_prog=node"', 'SET PATHEXT=%PATHEXT:;.JS;=;%', ')', 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\node_modules\\pi-fixture\\cli.js" %*'].join('\r\n'))
    const env: NodeJS.ProcessEnv = { ...process.env, ICODE_PI_COMMAND: launcher, PI_CODING_AGENT_DIR: root, PATH: dirname(process.execPath) }
    delete env.ICODE_PI_SCRIPT
    const environment = new AgentEnvironment({ platform: 'win32', inherited: () => env })
    await environment.use(async snapshot => {
      const initial = await piInvocation(snapshot)
      assert.deepEqual(initial.args, [script])
      assert.equal((await execute(initial.command, [...initial.args, '--version'], { windowsHide: true })).stdout.trim(), '0.85.1')
      assert.equal((await piInvocation(snapshot)).binding, initial.binding)
      await writeFile(script, '#!/usr/bin/env node\nconsole.log("0.85.1") // same-version edit\n')
      assert.equal((await piInvocation(snapshot)).binding, initial.binding, 'program bytes are not the daily launch identity')
      const alternate = join(packageRoot, 'alternate.js')
      await writeFile(alternate, '#!/usr/bin/env node\nconsole.log("0.85.1")\n')
      await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name: 'pi-fixture', bin: { pi: 'alternate.js' } }))
      await assert.rejects(piInvocation(snapshot), /does not match its package bin declaration/)
      await writeFile(launcher, (await readFile(launcher, 'utf8')).replace('cli.js', 'alternate.js'))
      const redirected = await piInvocation(snapshot)
      assert.deepEqual(redirected.args, [alternate])
      assert.notEqual(redirected.binding, initial.binding, 'a different launch target must invalidate the old binding')
      assert.equal((await execute(redirected.command, [...redirected.args, '--version'], { windowsHide: true })).stdout.trim(), '0.85.1')
      assert.notEqual((await piInvocation({ ...snapshot, env: { ...snapshot.env, PI_CODING_AGENT_DIR: join(root, 'other-config') } })).binding, redirected.binding)
      await writeFile(launcher, '@echo off\r\necho unsupported\r\n')
      await assert.rejects(piInvocation(snapshot), /not a supported npm/)
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Windows terminal Agent environment deletes stale inherited variables before execution', { category:'unit',reason:'The actual generated PowerShell command runs hidden with a stale parent environment; the child reports the applied patch without opening a desktop window or changing persistent variables.',skip:process.platform!=='win32',timeout:90_000 },async()=>{
  await ensureWindowsControlPipeHelper()
  const root=await mkdtemp(join(tmpdir(),'teams-terminal-environment-'))
  let plan: {command:string;args:string[]}|undefined
  try{
    const systemRoot=process.env.SystemRoot;assert.ok(systemRoot)
    const powershell=join(systemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
    await launchCliTerminal({entry:process.execPath,args:['-e','console.log(JSON.stringify({command:process.env.ICODE_PI_COMMAND,script:process.env.ICODE_PI_SCRIPT}))'],cwd:root,dataDir:root,platform:'win32',terminal:'powershell',desktopTerminals:async()=>[{id:'powershell',name:'PowerShell',path:powershell}],environment:{ICODE_PI_SCRIPT:'C:/新的目录/Pi CLI.js'},unsetEnvironment:['ICODE_PI_COMMAND'],dispatch:async(command,args)=>{plan={command,args}}})
    assert.ok(plan)
    const result=await execute(plan.command,plan.args.filter(arg=>arg.toLowerCase()!=='-noexit'),{env:{...process.env,ICODE_PI_COMMAND:'stale-inherited-command'},windowsHide:true,timeout:10_000})
    assert.deepEqual(JSON.parse(result.stdout.trim()),{script:'C:/新的目录/Pi CLI.js'})
  }finally{await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:200})}
})

caseTest('Windows native environment reader ignores stale inherited entry variables in a running process', { category: 'unit', reason: 'The actual Win32 helper reads persisted environment without changing the user registry or restarting this process.', skip:process.platform!=='win32',timeout:90_000 }, async () => {
  await ensureWindowsControlPipeHelper()
  const previous=Object.fromEntries(agentEnvironmentKeys.map(key=>[key,process.env[key]])),pid=process.pid
  const sentinel=`teams-stale-${process.pid}-${Date.now()}`
  try {
    for(const key of agentEnvironmentKeys)process.env[key]=sentinel
    const actual=await readWindowsAgentEnvironment()
    for(const key of agentEnvironmentKeys)assert.notEqual(actual[key],sentinel)
    assert.equal(process.pid,pid)
    for(const key of agentEnvironmentKeys)assert.equal(process.env[key],sentinel)
  } finally { for(const key of agentEnvironmentKeys){const value=previous[key];if(value===undefined)delete process.env[key];else process.env[key]=value} }
})

caseTest('Windows native Win32 Go environment reader expands fresh %VAR%, merges Machine/User PATH, preserves UTF-8, and ignores stale process.env without invoking reg.exe', { category: 'unit', reason: 'Exercises control-pipe.exe read-env on real Windows with scoped HKCU\\Environment test values that are removed in finally.', skip: process.platform !== 'win32', timeout: 90_000 }, async () => {
  await ensureWindowsControlPipeHelper()
  const systemRoot = process.env.SystemRoot
  assert.ok(systemRoot)
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const suffix = `${process.pid}_${Date.now()}`
  const baseKey = `TEAMS_TEST_BASE_${suffix}`
  const expandKey = `TEAMS_TEST_EXPAND_${suffix}`
  const staleRefKey = `TEAMS_TEST_STALEREF_${suffix}`
  const staleOnlyKey = `TEAMS_TEST_STALEONLY_${suffix}`
  const chineseBase = 'C:\\测试环境\\根目录'
  const setRegScript = `
$ErrorActionPreference='Stop'
$sub=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
try {
  $sub.SetValue('${baseKey}', '${chineseBase}', [Microsoft.Win32.RegistryValueKind]::String)
  $sub.SetValue('${expandKey}', '%${baseKey}%\\子目录', [Microsoft.Win32.RegistryValueKind]::ExpandString)
  $sub.SetValue('${staleRefKey}', '%${staleOnlyKey}%\\bin', [Microsoft.Win32.RegistryValueKind]::ExpandString)
} finally { $sub.Dispose() }
`
  const cleanupRegScript = `
$ErrorActionPreference='Stop'
$sub=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
if($null -ne $sub) {
  try {
    foreach($k in @('${baseKey}','${expandKey}','${staleRefKey}')) { $sub.DeleteValue($k, $false) }
  } finally { $sub.Dispose() }
}
`
  const readPathsScript = `
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
$m=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment')
$u=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
try {
  $mp=if($null -ne $m){$m.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)}else{$null}
  $up=if($null -ne $u){$u.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)}else{$null}
  ConvertTo-Json -InputObject @{machine=$mp;user=$up} -Compress
} finally {
  if($null -ne $m){$m.Dispose()}
  if($null -ne $u){$u.Dispose()}
}
`
  const prevBase = process.env[baseKey]
  const prevStaleOnly = process.env[staleOnlyKey]
  try {
    await execute(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(setRegScript, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15_000 })
    process.env[baseKey] = 'C:\\stale-daemon-base'
    process.env[staleOnlyKey] = 'C:\\stale-daemon-only'
    const actual = await readWindowsPersistedEnvironment(['PATH', baseKey, expandKey, staleRefKey])
    assert.equal(actual[baseKey], chineseBase)
    assert.equal(actual[expandKey], `${chineseBase}\\子目录`)
    assert.equal(actual[staleRefKey], `%${staleOnlyKey}%\\bin`, 'must not expand variables from stale process.env')
    assert.ok(actual.PATH && actual.PATH.length > 0)
    assert.equal(actual.PATH.includes('%SystemRoot%'), false, 'SystemRoot in Machine PATH must be expanded')
    const { stdout: pathsJson } = await execute(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(readPathsScript, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15_000 })
    const rawPaths = JSON.parse(pathsJson.replace(/^\uFEFF/, '').trim()) as { machine?: string | null; user?: string | null }
    if (rawPaths.user) {
      const userFirst = rawPaths.user.split(';').find(Boolean)
      if (userFirst && !userFirst.includes('%')) assert.ok(actual.PATH.includes(userFirst), 'merged PATH must include User PATH segments')
    }
  } finally {
    if (prevBase === undefined) delete process.env[baseKey]; else process.env[baseKey] = prevBase
    if (prevStaleOnly === undefined) delete process.env[staleOnlyKey]; else process.env[staleOnlyKey] = prevStaleOnly
    await execute(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(cleanupRegScript, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15_000 })
  }
})

caseTest('Windows generated .ps1 launcher writes atomic started and exited receipts via inline .NET without invoking node.exe', { category: 'unit', reason: 'Runs the real generated PowerShell launcher hidden on Windows to prove started -> exited atomic receipt transitions without spawning node.exe.', skip: process.platform !== 'win32', timeout: 90_000 }, async () => {
  await ensureWindowsControlPipeHelper()
  const root = await mkdtemp(join(tmpdir(), 'teams-win-receipt-'))
  const receiptPath = join(root, 'session.json.process')
  const observedStartedPath = join(root, 'observed-started.json')
  let plan: { command: string; args: string[] } | undefined
  try {
    const systemRoot = process.env.SystemRoot
    assert.ok(systemRoot)
    const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const probeScript = join(root, 'probe.cjs')
    await writeFile(probeScript, 'const fs = require("node:fs");\nfs.writeFileSync(process.argv[3], fs.readFileSync(process.argv[2], "utf8"));\nprocess.exit(7);\n', 'utf8')
    await launchCliTerminal({
      entry: process.execPath,
      args: [probeScript, receiptPath, observedStartedPath],
      cwd: root,
      dataDir: root,
      platform: 'win32',
      terminal: 'powershell',
      receiptPath,
      desktopTerminals: async () => [{ id: 'powershell', name: 'PowerShell', path: powershell }],
      dispatch: async (command, args) => { plan = { command, args } },
    })
    assert.ok(plan)
    const encodedIdx = plan.args.findIndex(arg => arg.toLowerCase() === '-encodedcommand')
    assert.ok(encodedIdx >= 0)
    const decoded = Buffer.from(plan.args[encodedIdx + 1]!, 'base64').toString('utf16le')
    const match = /^& '(.+\.ps1)'$/.exec(decoded)
    assert.ok(match)
    const ps1Text = await readFile(match[1]!.replaceAll("''", "'"), 'utf8')
    assert.ok(ps1Text.includes('Write-TeamsReceipt'))
    assert.ok(ps1Text.includes('[System.IO.FileStream]'))
    assert.ok(ps1Text.includes('Flush($true)'))
    assert.equal(ps1Text.includes('fs.fsyncSync'), false, 'Windows .ps1 receipt writer must not invoke node.exe')

    let exitCode: number | undefined
    try {
      await execute(plan.command, plan.args.filter(arg => arg.toLowerCase() !== '-noexit'), { windowsHide: true, timeout: 15_000 })
      exitCode = 0
    } catch (error) {
      exitCode = (error as { code?: number }).code
    }
    const startedReceipt = JSON.parse(await readFile(observedStartedPath, 'utf8')) as { pid: number; state: string }
    const exitedReceipt = JSON.parse(await readFile(receiptPath, 'utf8')) as { pid: number; state: string; exitCode: number }
    assert.equal(startedReceipt.state, 'started')
    assert.ok(Number.isSafeInteger(startedReceipt.pid) && startedReceipt.pid > 0)
    assert.deepEqual(exitedReceipt, { pid: startedReceipt.pid, state: 'exited', exitCode: 7 })
    assert.equal(exitCode, 1)
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

caseTest('Windows Terminal single-argument .cmd launcher executes the generated .ps1 script and records receipts', { category: 'unit', reason: 'Runs the real generated Windows Terminal .cmd wrapper via cmd.exe on Windows (including spaces in the launcher directory) to verify zero-argument wt handoff still delivers started and exited receipts.', skip: process.platform !== 'win32', timeout: 90_000 }, async () => {
  await ensureWindowsControlPipeHelper()
  const root = await mkdtemp(join(tmpdir(), 'teams win wt launcher '))
  const receiptPath = join(root, 'session.json.process')
  const observedStartedPath = join(root, 'observed-started.json')
  let plan: { command: string; args: string[] } | undefined
  try {
    const systemRoot = process.env.SystemRoot
    assert.ok(systemRoot)
    const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const probeScript = join(root, 'probe.cjs')
    await writeFile(probeScript, 'const fs = require("node:fs");\nfs.writeFileSync(process.argv[3], fs.readFileSync(process.argv[2], "utf8"));\nprocess.exit(5);\n', 'utf8')
    await launchCliTerminal({
      entry: process.execPath,
      args: [probeScript, receiptPath, observedStartedPath],
      cwd: root,
      dataDir: root,
      platform: 'win32',
      terminal: 'windows-terminal-powershell',
      receiptPath,
      desktopTerminals: async () => [{ id: 'windows-terminal-powershell', name: 'WT', path: join(root, 'wt.exe'), shell: powershell }],
      dispatch: async (command, args) => { plan = { command, args } },
    })
    assert.ok(plan)
    assert.deepEqual(plan.args.slice(0, 3), ['-w', '0', 'new-tab'])
    assert.equal(plan.args.length, 4)
    const launcherCmd = plan.args[3]!
    const batchText = await readFile(launcherCmd, 'utf8')
    assert.equal(batchText.startsWith('\uFEFF'), false)
    const headlessCmd = join(root, 'headless-check.cmd')
    await writeFile(headlessCmd, batchText.replace(' -NoExit ', ' '), 'utf8')
    try {
      await execute(join(systemRoot, 'System32', 'cmd.exe'), ['/d', '/c', headlessCmd], { windowsHide: true, timeout: 15_000 })
    } catch (error) {
      assert.equal((error as { code?: number }).code, 1)
    }
    const startedReceipt = JSON.parse(await readFile(observedStartedPath, 'utf8')) as { pid: number; state: string }
    const exitedReceipt = JSON.parse(await readFile(receiptPath, 'utf8')) as { pid: number; state: string; exitCode: number }
    assert.equal(startedReceipt.state, 'started')
    assert.deepEqual(exitedReceipt, { pid: startedReceipt.pid, state: 'exited', exitCode: 5 })
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

caseTest('Windows Python ctypes CreateToolhelp32Snapshot + GetProcessTimes verifies live parent-child process ancestry', { category: 'unit', reason: 'Runs the real Python ctypes kernel32 snapshot against a live child process on Windows to verify pid/ppid/createdMs accuracy.', skip: process.platform !== 'win32', timeout: 30_000 }, async () => {
  const { stdout: whereOut } = await execute('where.exe', ['python'], { windowsHide: true, timeout: 10_000 })
  const pythonPath = whereOut.split(/\r?\n/).map(line => line.trim()).find(Boolean)
  assert.ok(pythonPath, 'Windows runner must have python on PATH')
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { windowsHide: true, stdio: 'ignore' })
  try {
    assert.ok(child.pid && child.pid > 0)
    const snapshot = await readWindowsProcessSnapshot(pythonPath)
    assert.equal(windowsProcessDescendsFrom(child.pid, process.pid, snapshot), true)
    const childEntry = snapshot.find(item => item.pid === child.pid)
    assert.ok(childEntry && typeof childEntry.createdMs === 'number' && Number.isSafeInteger(childEntry.createdMs) && childEntry.createdMs > 0)
  } finally {
    child.kill()
  }
})

caseTest('Windows existing terminal return restores the minimized original console without relaunching', {
  category: 'unit', reason: 'Runs the shared terminal launcher and resume boundary on the isolated Windows desktop; the actual native console must be restored and own foreground focus, with the same Agent PID across repeated returns.', skip: process.platform !== 'win32', timeout: 90_000,
}, async () => {
  await ensureWindowsControlPipeHelper()
  const root = await mkdtemp(join(tmpdir(), 'teams-console-focus-task-'))
  const resultPath = join(root, 'result.json'), task = `iCode-Terminal-Focus-${process.pid}-${Date.now()}`
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
  const worker = fileURLToPath(new URL('../../support/windows-terminal-focus.ts', import.meta.url))
  const python = (await execute('python', ['-I', '-c', 'import sys;print(sys.executable)'], { windowsHide: true, timeout: 5000 })).stdout.trim()
  const launcher = join(root, 'probe.ps1'), log = join(root, 'probe.log')
  await writeFile(launcher, `& ${[process.execPath, '--import', 'tsx', worker, resultPath, python].map(quote).join(' ')} *> ${quote(log)}\n`)
  const arguments_ = `-NoProfile -ExecutionPolicy Bypass -File "${launcher}"`
  const ps = (script: string) => execute('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from("$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';" + script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 10_000 })
  let registered = false
  try {
    await ps(`$action=New-ScheduledTaskAction -Execute ${quote(join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))} -Argument ${quote(arguments_)} -WorkingDirectory ${quote(process.cwd())}; $principal=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Highest; Register-ScheduledTask -TaskName ${quote(task)} -Action $action -Principal $principal | Out-Null`)
    registered = true
    await ps(`Start-ScheduledTask -TaskName ${quote(task)}`)
    let result: { ok: boolean; value?: WindowsTerminalFocusResult; error?: string } | undefined
    for (let attempt = 0; attempt < 400; attempt++) {
      try { result = JSON.parse(await readFile(resultPath, 'utf8')); break }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    if (!result) {
      const status = await ps(`Get-ScheduledTaskInfo -TaskName ${quote(task)} | Select-Object LastTaskResult | ConvertTo-Json -Compress`)
      let output: string
      try { output = await readFile(log, 'utf16le') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; output = 'No probe log was created' }
      throw new Error(`Interactive desktop probe did not report completion: ${status.stdout}\n${output}`)
    }
    assert.equal(result.ok, true, result.error)
    const value = result.value; assert.ok(value)
    assert.equal(value.initial, 'resumed')
    assert.deepEqual(value.before, { minimized: true, foreground: false })
    assert.equal(value.returns.length, 2)
    for (const returned of value.returns) {
      assert.equal(returned.status, 'already-open'); assert.equal(returned.focus, 'focused')
      assert.deepEqual(returned.window, { minimized: false, foreground: true })
      assert.equal(returned.pid, value.pid)
    }
    assert.equal(value.starts, 1)
  } finally {
    if (registered) await ps(`Stop-ScheduledTask -TaskName ${quote(task)}; Unregister-ScheduledTask -TaskName ${quote(task)} -Confirm:$false`)
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

caseTest('Windows non-elevated client verifies elevated terminal liveness, ancestry, and manual focus fallback', {
  category: 'unit',
  reason: 'Runs a real Limited (non-elevated) interactive probe against a real Highest (elevated) console target on Windows to prove EPERM liveness, CreateToolhelp32Snapshot ancestry, and UIPI AttachConsole(5) -> manual focus.',
  skip: process.platform !== 'win32',
  timeout: 45_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-cross-elev-'))
  const targetReadyPath = join(root, 'target-ready.json')
  const probeResultPath = join(root, 'probe-result.json')
  const targetTask = `iCode-Elevated-Target-${process.pid}-${Date.now()}`
  const probeTask = `iCode-Limited-Probe-${process.pid}-${Date.now()}`
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
  const worker = fileURLToPath(new URL('../../support/windows-elevated-probe.ts', import.meta.url))
  const python = (await execute('python', ['-I', '-c', 'import sys;print(sys.executable)'], { windowsHide: true, timeout: 5000 })).stdout.trim()
  const powershellExe = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const targetScript = join(root, 'target.ps1')
  const targetAgent = join(root, 'target-agent.cjs')
  const probeScript = join(root, 'probe.ps1')
  const probeLog = join(root, 'probe.log')
  await writeFile(targetAgent, `const fs = require('node:fs');\nconst payload = JSON.stringify({ launcherPid: Number(process.argv[3]), childPid: process.pid, elevated: process.argv[4] === 'True' });\nconst tmp = process.argv[2] + '.tmp';\nfs.writeFileSync(tmp, payload);\nfs.renameSync(tmp, process.argv[2]);\nsetInterval(() => {}, 1000);\n`, 'utf8')
  await writeFile(targetScript, [
    '$id = [Security.Principal.WindowsIdentity]::GetCurrent()',
    '$isAdmin = ([Security.Principal.WindowsPrincipal]::new($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
    `& ${quote(process.execPath)} ${quote(targetAgent)} ${quote(targetReadyPath)} $PID $isAdmin`,
  ].join('\n'), 'utf8')
  const ps = (script: string) => execute('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from("$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';" + script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 10_000 })
  let targetRegistered = false
  let probeRegistered = false
  let targetLauncherPid: number | undefined
  try {
    const targetArgs = `-NoProfile -WindowStyle Minimized -ExecutionPolicy Bypass -File "${targetScript}"`
    await ps(`$action=New-ScheduledTaskAction -Execute ${quote(powershellExe)} -Argument ${quote(targetArgs)} -WorkingDirectory ${quote(root)}; $principal=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Highest; Register-ScheduledTask -TaskName ${quote(targetTask)} -Action $action -Principal $principal | Out-Null`)
    targetRegistered = true
    await ps(`Start-ScheduledTask -TaskName ${quote(targetTask)}`)
    let target: { launcherPid: number; childPid: number; elevated: boolean } | undefined
    for (let attempt = 0; attempt < 200; attempt++) {
      try { target = JSON.parse(await readFile(targetReadyPath, 'utf8')); break }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.ok(target, 'elevated interactive console target did not start')
    assert.equal(target.elevated, true, 'target task must run elevated')
    targetLauncherPid = target.launcherPid

    await writeFile(probeScript, `& ${[process.execPath, '--import', 'tsx', worker, probeResultPath, python, String(target.launcherPid), String(target.childPid)].map(quote).join(' ')} *> ${quote(probeLog)}\n`, 'utf8')
    const probeArgs = `-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${probeScript}"`
    await ps(`$action=New-ScheduledTaskAction -Execute ${quote(powershellExe)} -Argument ${quote(probeArgs)} -WorkingDirectory ${quote(process.cwd())}; $principal=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited; Register-ScheduledTask -TaskName ${quote(probeTask)} -Action $action -Principal $principal | Out-Null`)
    probeRegistered = true
    await ps(`Start-ScheduledTask -TaskName ${quote(probeTask)}`)
    let result: { ok: boolean; value?: WindowsCrossPrivilegeResult; error?: string } | undefined
    for (let attempt = 0; attempt < 300; attempt++) {
      try { result = JSON.parse(await readFile(probeResultPath, 'utf8')); break }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    if (!result) {
      const status = await ps(`Get-ScheduledTaskInfo -TaskName ${quote(probeTask)} | Select-Object LastTaskResult | ConvertTo-Json -Compress`)
      let output: string
      try { output = await readFile(probeLog, 'utf16le') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; output = 'No probe log was created' }
      throw new Error(`Limited cross-privilege probe did not complete: ${status.stdout}\n${output}`)
    }
    assert.equal(result.ok, true, result.error)
    const value = result.value; assert.ok(value)
    assert.equal(value.rawKillCode, 'EPERM', 'raw process.kill(pid, 0) from Limited token against Highest process must fail with EPERM')
    assert.equal(value.alive, true)
    assert.equal(value.launcherAlive, true)
    assert.equal(value.descends, true)
    assert.equal(value.focus, 'manual')
  } finally {
    if (targetLauncherPid) await execute('taskkill.exe', ['/PID', String(targetLauncherPid), '/T', '/F'], { windowsHide: true }).catch(() => {})
    if (probeRegistered) await ps(`Stop-ScheduledTask -TaskName ${quote(probeTask)} -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName ${quote(probeTask)} -Confirm:$false`).catch(() => {})
    if (targetRegistered) await ps(`Stop-ScheduledTask -TaskName ${quote(targetTask)} -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName ${quote(targetTask)} -Confirm:$false`).catch(() => {})
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

caseTest('Windows non-elevated client launches portable Windows Terminal under profiles.defaults.elevate=true via single-argument .cmd wrapper', {
  category: 'unit',
  reason: 'Copies the runner-provisioned portable Windows Terminal into an isolated temp directory with .portable and profiles.defaults.elevate=true, runs launchCliTerminal from a Limited interactive scheduled task, and verifies elevated WT launch, started receipt, EPERM liveness, ancestry, and manual focus fallback.',
  skip: process.platform !== 'win32',
  timeout: 90_000,
}, async () => {
  await ensureWindowsControlPipeHelper()
  const portableWtSource = process.env.ICODE_WINDOWS_TERMINAL_PORTABLE_DIR || 'C:\\Tools\\iCodeRunner\\terminal-1.25.3131.0'
  assert.equal(existsSync(join(portableWtSource, 'wt.exe')), true, `portable Windows Terminal wt.exe must exist under ${portableWtSource}`)

  const root = await mkdtemp(join(tmpdir(), 'teams-wt-elevate-'))
  const wtDir = join(root, 'wt')
  const wtExe = join(wtDir, 'wt.exe')
  const dataDir = join(root, 'client data')
  const agentScript = join(root, 'wt-agent.cjs')
  const agentReadyPath = join(root, 'agent-ready.json')
  const receiptPath = join(root, 'session.json.process')
  const probeResultPath = join(root, 'probe-result.json')
  const probeScript = join(root, 'probe.ps1')
  const probeLog = join(root, 'probe.log')
  const probeTask = `iCode-WT-Elevate-Probe-${process.pid}-${Date.now()}`
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
  const worker = fileURLToPath(new URL('../../support/windows-elevated-probe.ts', import.meta.url))
  const python = (await execute('python', ['-I', '-c', 'import sys;print(sys.executable)'], { windowsHide: true, timeout: 5000 })).stdout.trim()
  const powershellExe = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const ps = (script: string) => execute('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from("$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';" + script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15_000 })

  let probeRegistered = false
  let launcherPid: number | undefined
  let agentPid: number | undefined
  try {
    await cp(portableWtSource, wtDir, { recursive: true })
    await mkdir(join(wtDir, 'settings'), { recursive: true })
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(wtDir, '.portable'), '', 'utf8')
    await writeFile(join(wtDir, 'settings', 'settings.json'), JSON.stringify({
      profiles: { defaults: { elevate: true } },
    }, null, 2), 'utf8')
    await writeFile(agentScript, [
      "const fs = require('node:fs');",
      "const payload = JSON.stringify({ pid: process.pid, wtSession: process.env.WT_SESSION || '' });",
      "const tmp = process.argv[2] + '.tmp';",
      'fs.writeFileSync(tmp, payload);',
      'fs.renameSync(tmp, process.argv[2]);',
      'setInterval(() => {}, 1000);',
    ].join('\n') + '\n', 'utf8')
    await writeFile(probeScript, `& ${[
      process.execPath,
      '--import',
      'tsx',
      worker,
      '--wt-elevate',
      probeResultPath,
      python,
      wtExe,
      powershellExe,
      dataDir,
      root,
      agentScript,
      agentReadyPath,
      receiptPath,
    ].map(quote).join(' ')} *> ${quote(probeLog)}\n`, 'utf8')

    const probeArgs = `-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${probeScript}"`
    await ps(`$action=New-ScheduledTaskAction -Execute ${quote(powershellExe)} -Argument ${quote(probeArgs)} -WorkingDirectory ${quote(process.cwd())}; $principal=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited; Register-ScheduledTask -TaskName ${quote(probeTask)} -Action $action -Principal $principal | Out-Null`)
    probeRegistered = true
    await ps(`Start-ScheduledTask -TaskName ${quote(probeTask)}`)

    let result: { ok: boolean; value?: WindowsTerminalElevatedLaunchResult; error?: string } | undefined
    for (let attempt = 0; attempt < 700; attempt++) {
      try { result = JSON.parse(await readFile(probeResultPath, 'utf8')); break }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    if (!result) {
      const status = await ps(`Get-ScheduledTaskInfo -TaskName ${quote(probeTask)} | Select-Object LastTaskResult | ConvertTo-Json -Compress`)
      let output: string
      try { output = await readFile(probeLog, 'utf16le') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; output = 'No probe log was created' }
      throw new Error(`Limited Windows Terminal elevate probe did not complete: ${status.stdout}\n${output}`)
    }
    launcherPid = result.value?.launcherPid
    agentPid = result.value?.agentPid
    assert.equal(result.ok, true, result.error)
    const value = result.value
    assert.ok(value)
    assert.ok(value.wtSession.length > 0, 'WT_SESSION must be set inside the launched Windows Terminal tab')
    assert.equal(value.rawKillCode, 'EPERM', 'raw process.kill(pid, 0) from Limited client against elevated WT session must fail with EPERM')
    assert.equal(value.alive, true)
    assert.equal(value.launcherAlive, true)
    assert.equal(value.descends, true)
    assert.equal(value.focus, 'manual')

    const launchEntries = await readdir(join(dataDir, 'launch'))
    assert.ok(launchEntries.some(name => name.endsWith('.cmd')), 'launch directory must contain a .cmd wrapper for wt.exe')
    assert.ok(launchEntries.some(name => name.endsWith('.ps1')), 'launch directory must contain the backing .ps1 script')
  } finally {
    const pids = new Set<number>()
    if (launcherPid) pids.add(launcherPid)
    if (agentPid) pids.add(agentPid)
    for (const file of [receiptPath, agentReadyPath]) {
      try {
        const parsed = JSON.parse(await readFile(file, 'utf8')) as { pid?: number }
        if (typeof parsed.pid === 'number' && parsed.pid > 0) pids.add(parsed.pid)
      } catch {
      }
    }
    for (const pid of pids) {
      await execute('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }).catch(() => {})
    }
    await ps(`if (Test-Path -LiteralPath ${quote(wtDir)}) { $wtRoot = (Get-Item -LiteralPath ${quote(wtDir)}).FullName; Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($wtRoot, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { & taskkill.exe /PID $_.ProcessId /T /F 2>$null | Out-Null } }`).catch(() => {})
    if (probeRegistered) await ps(`Stop-ScheduledTask -TaskName ${quote(probeTask)} -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName ${quote(probeTask)} -Confirm:$false`).catch(() => {})
    await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 })
  }
})

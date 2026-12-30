// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { executeDsh, resolveDshLaunch } from '../../../domain/agent-adapter-dsh/src/client/launch.js'
import { probeDsh } from '../../../domain/agent-adapter-dsh/src/client/runtime.js'

;(globalThis as { BUNDLE_VERSION?: string }).BUNDLE_VERSION = 'test'
const { callDsh } = await import('../../../domain/agent-adapter-dsh/src/client/index.js')

const acpFixture = resolve(import.meta.dirname, '../agent-execution/fixtures/dsh-acp-server.mjs')

function npmNodeShim(relPath: string): string {
  return [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${relPath}" %*`,
    '',
  ].join('\r\n')
}

function desktopShim(exeRel: string, scriptRel: string): string {
  return [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    'set "ELECTRON_RUN_AS_NODE=1"',
    `"%~dp0${exeRel}" --expose-internals "%~dp0${scriptRel}" %*`,
    'exit /b %errorlevel%',
    '',
  ].join('\r\n')
}

caseTest('Windows DSH npm shim resolves Node entry, passes dsh web launch args and handles special paths', {
  category: 'harness',
  reason: 'Real Windows npm .cmd shim with spaces and special characters verifies safe direct spawn without cmd.exe, package bin validation and timeout process-tree termination.',
  skip: process.platform !== 'win32',
  timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-DSH 中文 & ()-')))
  try {
    const pkgRoot = join(root, 'node_modules', '@deepseek-ai', 'dsh')
    const script = join(pkgRoot, 'bin', 'dsh.js')
    await mkdir(dirname(script), { recursive: true })
    await writeFile(join(pkgRoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', bin: { dsh: './bin/dsh.js' } }))
    await writeFile(script, `#!/usr/bin/env node\nconst child=require('node:child_process').spawn(process.execPath,[${JSON.stringify(acpFixture)},...process.argv.slice(2)],{stdio:'inherit'});child.on('exit',c=>process.exit(c??1));\n`)
    const entry = join(root, 'dsh.cmd')
    await writeFile(entry, npmNodeShim('node_modules\\@deepseek-ai\\dsh\\bin\\dsh.js'))

    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !['PATH', 'DSH_HOME', 'ICODE_DSH_COMMAND'].includes(key.toUpperCase())))
    env.PATH = root + delimiter + dirname(process.execPath)
    env.DSH_HOME = join(root, 'home')

    const probed = await probeDsh(env)
    assert.equal(probed.provider.detected, true)
    assert.equal(probed.provider.health, 'healthy', probed.provider.lastError)
    assert.equal(probed.provider.version, '0.2.3-alpha.3')
    assert.equal(probed.entry, entry)
    assert.deepEqual(probed.launch?.args, [script])

    const launch = (await callDsh({ action: 'adapter.launch' }, undefined, env) as { invocation: { command: string; args: string[] } }).invocation
    assert.deepEqual(launch.args, [script, 'web'])

    const held = join(root, 'held.cjs'), pidFile = join(root, 'child-pid')
    await writeFile(held, `const fs=require('node:fs'),child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});fs.writeFileSync(${JSON.stringify(pidFile)},String(child.pid));setInterval(()=>{},1000)`)
    await assert.rejects(executeDsh(process.execPath, [held], { timeout: 1500, env, windowsHide: true }), /timed out/)
    const childPid = Number(await readFile(pidFile, 'utf8'))
    assert.throws(() => process.kill(childPid, 0), /ESRCH|no such process/)
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
caseTest('Windows DSH Desktop shim binds Electron executable, .asar archive identity and ELECTRON_RUN_AS_NODE=1', {
  category: 'harness',
  reason: 'Real Desktop dsh.cmd layout (apps/desktop/cli/dsh.cmd) verifies .asar archive verification without statting inside asar, ELECTRON_RUN_AS_NODE=1 propagation and explicit rejection of missing/tampered Desktop files.',
  skip: process.platform !== 'win32',
  timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-dsh-desktop-')))
  try {
    const exePath = join(root, 'DeepSeek Harness.exe')
    const asarPath = join(root, 'resources', 'app.asar')
    const cliDir = join(root, 'resources', 'cli', 'bin')
    const cmdPath = join(cliDir, 'dsh.cmd')
    await mkdir(cliDir, { recursive: true })
    await copyFile(process.execPath, exePath)
    await writeFile(asarPath, 'asar-archive-fixture-bytes')
    await writeFile(
      cmdPath,
      desktopShim('..\\..\\..\\DeepSeek Harness.exe', '..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js'),
    )

    const fixed = new Date('2026-01-01T00:00:00Z')
    for (const path of [cmdPath, exePath, asarPath]) await utimes(path, fixed, fixed)
    const env: NodeJS.ProcessEnv = { ...process.env, ICODE_DSH_COMMAND: cmdPath }
    const launch = await resolveDshLaunch(cmdPath, cmdPath, env)
    assert.equal(launch.command, exePath)
    assert.equal(launch.args[0], '--expose-internals')
    assert.equal(launch.args[1], join(asarPath, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'))
    assert.deepEqual(launch.env, { ELECTRON_RUN_AS_NODE: '1' })

    const beforeBinding = launch.binding
    for (const path of [cmdPath, exePath, asarPath]) await utimes(path, fixed, fixed)
    assert.equal((await resolveDshLaunch(cmdPath, cmdPath, env)).binding, beforeBinding)
    await writeFile(asarPath, 'asar-archive-fixture-byteX'); await utimes(asarPath, fixed, fixed)
    const afterUpdate = await resolveDshLaunch(cmdPath, cmdPath, env)
    assert.equal(afterUpdate.binding, beforeBinding)
    await rename(exePath, exePath + '.previous'); await copyFile(exePath + '.previous', exePath); await utimes(exePath, fixed, fixed)
    assert.equal((await resolveDshLaunch(cmdPath, cmdPath, env)).binding, afterUpdate.binding, 'a same-path replacement keeps the daily launch context')

    await rm(asarPath)
    await assert.rejects(resolveDshLaunch(cmdPath, cmdPath, env), /app\.asar payload is missing/)

    const unpackedScript = join(root, 'resources', 'cli.mjs')
    await writeFile(unpackedScript, `if (process.argv.includes('--version')) console.log(process.env.ELECTRON_RUN_AS_NODE === '1' ? '0.2.3-alpha.3' : 'missing-env')\n`)
    await writeFile(cmdPath, desktopShim('..\\..\\..\\DeepSeek Harness.exe', '..\\..\\cli.mjs'))
    const probed = await probeDsh(env)
    assert.equal(probed.provider.health, 'healthy')
    assert.equal(probed.provider.version, '0.2.3-alpha.3')
    const invocation = (await callDsh({ action: 'adapter.launch' }, undefined, env) as { invocation: { command: string; args: string[]; environment?: Record<string, string> } }).invocation
    assert.equal(invocation.command, exePath)
    assert.deepEqual(invocation.args, ['--expose-internals', unpackedScript, 'web'])
    assert.equal(invocation.environment?.ELECTRON_RUN_AS_NODE, '1')

    const fakeLocalAppData = join(root, 'local-app-data')
    const desktopRoot = join(fakeLocalAppData, 'Programs', 'DeepSeek Harness')
    const desktopExe = join(desktopRoot, 'DeepSeek Harness.exe')
    const desktopScript = join(desktopRoot, 'resources', 'cli.mjs')
    const desktopCliDir = join(desktopRoot, 'resources', 'runtime', 'cli', 'bin')
    const desktopCmdPath = join(desktopCliDir, 'dsh.cmd')
    await mkdir(desktopCliDir, { recursive: true })
    await copyFile(process.execPath, desktopExe)
    await writeFile(desktopScript, `if (process.argv.includes('--version')) console.log(process.env.ELECTRON_RUN_AS_NODE === '1' ? '0.2.2-rc.5' : 'missing-env')\n`)
    await writeFile(desktopCmdPath, desktopShim('..\\..\\..\\..\\DeepSeek Harness.exe', '..\\..\\..\\cli.mjs'))
    const autoEnv: NodeJS.ProcessEnv = { PATH: '', PATHEXT: '.CMD;.EXE', LOCALAPPDATA: fakeLocalAppData, SYSTEMROOT: process.env.SYSTEMROOT }
    const autoProbed = await probeDsh(autoEnv)
    assert.equal(autoProbed.provider.health, 'healthy')
    assert.equal(autoProbed.provider.version, '0.2.2-rc.5')
    assert.equal(autoProbed.entry, desktopCmdPath)
    assert.ok(autoProbed.provider.capabilities.includes('agent.files'))

    await writeFile(cmdPath, (await readFile(cmdPath, 'utf8')) + '\r\necho injected\r\n')
    const tampered = await probeDsh(env)
    assert.equal(tampered.provider.health, 'critical')
    assert.match(tampered.provider.lastError!, /启动脚本格式不受支持|not a supported/)
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

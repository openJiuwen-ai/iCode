// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { currentClientPlatformApis, installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { startDaemon } from '../../../client/daemon/src/runtime.js'
import { CodexAppServer } from '../../../../business/domain/agent-adapter-codex/src/client/app-server.js'
import { discoverWorkspace, resolveGitEnvironment } from '../../../../business/foundation/project-management/src/client/repository.js'
import { launchCliTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'

export const processEnvironmentRunner = fileURLToPath(import.meta.url)

export async function runProcessEnvironmentRegression(root: string) {
const execute = promisify(execFile)
const credential = 'isolated-environment-regression'
const powershell = join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe')
const dataDir = join(root, 'state'), old = join(root, '旧 工具'), newer = join(root, '新 工具'), stale = join(root, 'stale-parent')
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`
async function persist(path?: string, script?: string) {
  const source = `$ErrorActionPreference='Stop';$key=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment');try{`
    + (path === undefined ? "$key.DeleteValue('Path',$false);" : `$key.SetValue('Path',${literal(path)},[Microsoft.Win32.RegistryValueKind]::ExpandString);`)
    + (script === undefined ? "$key.DeleteValue('ICODE_PI_SCRIPT',$false);" : `$key.SetValue('ICODE_PI_SCRIPT',${literal(script)});`)
    + '}finally{$key.Dispose()}'
  await execute(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15_000 })
}
const freePort = async () => {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}
const corePort = await freePort()
for (const key of ['ICODE_INSTALL_ROOT', 'ICODE_NODE_ID', 'ICODE_NODE_CREDENTIAL', 'ICODE_PENDING_NODE_ID', 'ICODE_PENDING_NODE_CREDENTIAL', 'ICODE_SERVER_URL']) delete process.env[key]
process.env.PATH = stale
process.env.ICODE_PI_SCRIPT = 'removed-parent-script'
await installClientPlatformFixture(dataDir, {}, currentClientPlatformApis)
const daemon = await startDaemon({ port: 0, corePort, credential, dataDir, restartDelayMs: 100 })
let connection: CodexAppServer | undefined
const headers = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }
const request = async (path: string, body: unknown) => {
  const response = await fetch(`http://127.0.0.1:${corePort}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
  if (!response.ok) throw new Error(`Core fixture API ${path}: ${response.status} ${await response.text()}`)
  return await response.json()
}
const probe = async () => (await request('/api/bundles/environment-probe/call', {})).result as { path: string; script?: string; credential: string; port: string }
try {
  const deadline = Date.now() + 30_000
  while (true) {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/state`, { headers })
    const state = await response.json() as { coreStartup?: { stage: string } }
    if (state.coreStartup?.stage === 'ready') break
    if (Date.now() >= deadline) throw new Error('Core readiness timed out: ' + JSON.stringify(state))
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const artifactPath = join(root, 'probe')
  await mkdir(artifactPath)
  await writeFile(join(artifactPath, 'contract.mjs'), 'export {}')
  await writeFile(join(artifactPath, 'business.mjs'), `export const version='1.0.0';export default ctx=>ctx.provide('environment-probe',{version,health:()=>true,call:async()=>({path:process.env.PATH,script:process.env.ICODE_PI_SCRIPT,credential:process.env.ICODE_LOCAL_CREDENTIAL,port:process.env.ICODE_CORE_PORT})})`)
  const manifest = { id: 'environment-probe', version: '1.0.0', hostApi: '4', activation: 'eager', business: 'business.mjs', contract: 'contract.mjs' }
  await writeFile(join(artifactPath, 'manifest.json'), JSON.stringify(manifest))
  await request('/api/bundles/apply', { manifest, artifactPath })
  const initial = await probe()
  assert.ok(!initial.path.includes(stale))
  assert.equal(initial.script, undefined)
  assert.equal(initial.credential, credential)
  assert.equal(initial.port, String(corePort))

  for (const id of (await readdir(join(root, 'bundles'))).sort()) {
    const artifactPath = join(root, 'bundles', id)
    const manifest = JSON.parse(await readFile(join(artifactPath, 'manifest.json'), 'utf8'))
    await request('/api/bundles/apply', { manifest, artifactPath })
  }
  const fixtureCandidates = async () => {
    const { stdout } = await execute(process.execPath,
      [join(root, 'daemon/cli.mjs'), 'business', 'agents', 'codex', 'read', '--kind', 'discover', '--json'], {
        env: { ...process.env, ICODE_LOCAL_CREDENTIAL: credential, ICODE_CORE_URL: `http://127.0.0.1:${corePort}` },
        timeout: 20_000, windowsHide: true,
      })
    const result = JSON.parse(stdout)
    assert.equal(result.status, 'ok', JSON.stringify(result.error))
    const entries = (result.value.candidates as Array<{entry: string}>).map(candidate => candidate.entry)
    return entries.filter(entry => entry === join(old, 'codex.exe') || entry === join(newer, 'codex.exe'))
  }
  assert.deepEqual(await fixtureCandidates(), [])
  for (const directory of [old, newer]) {
    await mkdir(directory)
    for (const name of ['codex.exe', 'teams-env-probe.exe']) await copyFile(process.execPath, join(directory, name))
  }
  await persist(old, 'fresh-script')
  assert.deepEqual(await fixtureCandidates(), [join(old, 'codex.exe')])
  assert.equal((await probe()).path, initial.path, 'the running Worker retains its original environment')

  await writeFile(join(root, 'app-server'), `let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>{input+=chunk;let i;while((i=input.indexOf('\\n'))>=0){const request=JSON.parse(input.slice(0,i));input=input.slice(i+1);if(request.id)process.stdout.write(JSON.stringify({id:request.id,result:request.method==='environment/read'?{path:process.env.PATH,script:process.env.ICODE_PI_SCRIPT}:{}})+'\\n')}})`)
  connection = new CodexAppServer(process.execPath, root, undefined, undefined, { cwd: root })
  await connection.start()
  const launched = await connection.request('environment/read', {}) as { path: string; script: string }
  assert.ok(launched.path.includes(old))
  assert.ok(!launched.path.includes(stale))
  assert.equal(launched.script, 'fresh-script')
  let terminal: { path: string; script: string } | undefined
  await launchCliTerminal({ entry: process.execPath, args: ['-e', 'console.log(JSON.stringify({path:process.env.PATH,script:process.env.ICODE_PI_SCRIPT}))'],
    dataDir: root, cwd: root, platform: 'win32', terminal: 'powershell',
    desktopTerminals: async () => [{ id: 'powershell', name: 'PowerShell', path: powershell }],
    dispatch: async (command, args) => {
      const { stdout } = await execute(command, args.filter(arg => arg.toLowerCase() !== '-noexit'), { windowsHide: true })
      terminal = JSON.parse(stdout.trim())
    } })
  assert.equal(terminal?.path, launched.path)
  assert.equal(terminal?.script, 'fresh-script')

  const supervisor = daemon.context.get('process-supervisor') as { restartCore(): Promise<{ newPid: number }> }
  const firstPid = daemon.state().corePid
  await supervisor.restartCore()
  assert.notEqual(daemon.state().corePid, firstPid)
  assert.ok((await probe()).path.includes(old))
  assert.equal((await probe()).script, 'fresh-script')

  await persist(`${newer};${old}`, 'replacement-script')
  assert.deepEqual(await fixtureCandidates(), [join(newer, 'codex.exe'), join(old, 'codex.exe')])
  const nextConnection = new CodexAppServer(process.execPath, root, undefined, undefined, { cwd: root })
  try {
    await nextConnection.start()
    const next = await nextConnection.request('environment/read', {}) as { path: string; script: string }
    assert.equal(next.script, 'replacement-script')
    assert.ok(next.path.includes(newer) && next.path.indexOf(newer) < next.path.indexOf(old))
    assert.deepEqual(await connection.request('environment/read', {}), launched)
  } finally { await nextConnection.close() }
  const gitEnv = await resolveGitEnvironment()
  assert.ok(gitEnv.PATH.indexOf(newer) < gitEnv.PATH.indexOf(old))
  const selected = await execute('teams-env-probe.exe', ['-p', 'process.execPath'], { env: gitEnv, windowsHide: true })
  assert.equal(selected.stdout.trim().toLowerCase(), join(newer, 'teams-env-probe.exe').toLowerCase())
  assert.equal((await connection.request('environment/read', {}) as { path: string }).path, launched.path, 'an active Agent connection retains its snapshot')
  await supervisor.restartCore()
  const replaced = await probe()
  assert.ok(replaced.path.indexOf(newer) < replaced.path.indexOf(old))
  assert.equal(replaced.script, 'replacement-script')

  await persist(old)
  assert.deepEqual(await fixtureCandidates(), [join(old, 'codex.exe')])
  const removed = await resolveGitEnvironment()
  assert.ok(!removed.PATH.includes(newer))
  await supervisor.restartCore()
  const final = await probe()
  assert.ok(!final.path.includes(newer))
  assert.equal(final.script, undefined)
  assert.equal(final.credential, credential)
  assert.equal(process.env.PATH, stale, 'the long-lived parent was never changed')

  const repository = join(root, '真实 仓库')
  await execute('git', ['init', repository], { env: removed, windowsHide: true })
  await execute('git', ['-C', repository, 'remote', 'add', 'origin', 'https://example.invalid/environment-regression.git'], { env: removed, windowsHide: true })
  const scanned = await discoverWorkspace(repository)
  assert.deepEqual(scanned.repositories.map(item => item.remoteUrl), ['https://example.invalid/environment-regression.git'])
  await writeFile(join(root, 'result.json'), JSON.stringify({ coreRestart: true, workerInheritance: true, codexRediscovery: true,
    newAgentEnvironment: true, terminalEnvironment: true, activeSessionUnchanged: true, pathOrder: true, deletedSettings: true, gitWorkspaceScan: true, parentUnchanged: true }))
} finally {
  await connection?.close()
  await daemon.close()
}

}

if (process.argv[1] && resolve(process.argv[1]) === processEnvironmentRunner) await runProcessEnvironmentRegression(process.argv[2])

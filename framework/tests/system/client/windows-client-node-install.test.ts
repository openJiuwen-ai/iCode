// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { promisify } from 'node:util'
import { windowsPlatformReleaseFixture } from '../../support/client/windows-client-install-scenario.js'
import { querySupervisor } from '../../../client/installation/src/management/node-supervisor.js'
import type { InstallationBinding } from '../../../client/installation/src/management/installation.js'
import { platformInstallReinstallBaseline } from '../../../../operations/tests/support/applications/deployment/platform-mechanism-plan.js'

const exec = promisify(execFile)
const ps = (script: string, timeout = 120_000) => exec('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
  timeout, env: { ...process.env, PATH: `${join(process.env.SystemRoot!, 'System32')};${process.env.PATH}` },
})

flowTest('Windows ordinary user installs, covers, rolls back and uninstalls a full Node-managed client', {
  category: 'business',
  caseId: 'dlv-win-native-node-cli',
  quality: {
    title: 'Windows 普通用户零提权 Node 托管安装、覆盖回退与 CLI 验收',
    summary: '验证 Windows 普通用户零注册表写入安装 Node 托管客户端与 CLI 包装器、覆盖升级、故障自动回退与彻底卸载。',
    domainKey: 'plat-client',
    relatedDomainKeys: ['mod-framework-client', 'ops-deployment-devices'],
    flowRefs: [
      { flowKey: 'product-release-delivery', stepKey: 'install-deploy' },
      { flowKey: 'product-release-delivery', stepKey: 'recovery-rollback' },
    ],
    actors: ['user', 'system'],
    steps: [
      '以普通用户身份执行 install.ps1 安装 Node 托管客户端，核验零注册表写入与 CLI 包装器就绪',
      '执行覆盖安装与故障候选激活回退，验证配置状态保留与服务健康',
      '执行 uninstall.ps1 彻底清理并核验实例快捷方式与命令包装移除',
    ],
  },
  timeout: 600_000,
  skip: process.env.ICODE_RUN_PLATFORM_INSTALL_TESTS !== 'true' && 'requires an explicitly isolated Windows filesystem environment',
}, async (flow, t) => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'icode-win-node-install-')))
  const root = join(workspace, 'Teams 普通用户')
  const instance = `node-${randomBytes(4).toString('hex')}`
  const localAppData = (await ps("[Environment]::GetFolderPath('LocalApplicationData')")).stdout.trim()
  const commandDirectory = join(localAppData, 'Microsoft', 'WindowsApps')
  const desktop = (await ps("[Environment]::GetFolderPath('DesktopDirectory')")).stdout.trim()
  const programs = (await ps("[Environment]::GetFolderPath('Programs')")).stdout.trim()
  const shortcut = desktop ? join(desktop, `iCode Teams Test (${instance}).lnk`) : undefined
  const startMenuDir = programs ? join(programs, `iCode Teams Test (${instance})`) : undefined
  const startMenuLaunch = startMenuDir ? join(startMenuDir, 'iCode Teams.lnk') : undefined
  const startMenuUninstall = startMenuDir ? join(startMenuDir, '卸载 iCode Teams.lnk') : undefined
  const commandName = `icode-teams-test-${instance}`
  const cmdWrapperPath = join(commandDirectory, `${commandName}.cmd`)
  const posixWrapperPath = join(commandDirectory, commandName)
  const psScriptPath = join(root, 'installation', `${commandName}.command.ps1`)
  const readRegistrySnapshot = () => ps(`
$UserEnv=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$false)
$MachineEnv=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',$false)
$Uninstall=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\iCodeTeamsTest-${instance}',$false)
try {
  $UserPath=if($UserEnv){$UserEnv.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)}
  $UserKind=if($null -ne $UserPath){$UserEnv.GetValueKind('Path').ToString()}
  $MachinePath=if($MachineEnv){$MachineEnv.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)}
  $MachineKind=if($null -ne $MachinePath){$MachineEnv.GetValueKind('Path').ToString()}
  @{userPath=$UserPath;userKind=$UserKind;machinePath=$MachinePath;machineKind=$MachineKind;uninstallExists=[bool]$Uninstall} | ConvertTo-Json -Compress
} finally {
  if($UserEnv){$UserEnv.Dispose()}
  if($MachineEnv){$MachineEnv.Dispose()}
  if($Uninstall){$Uninstall.Dispose()}
}`)
    .then(result => JSON.parse(result.stdout) as { userPath: string | null; userKind: string | null; machinePath: string | null; machineKind: string | null; uninstallExists: boolean })
  const priorRegistry = await readRegistrySnapshot()
  const binding: InstallationBinding = {
    schemaVersion: 1, profile: 'test', platform: 'win32', scope: 'user', serviceManager: 'node',
    owner: (await ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value')).stdout.trim(),
    root, instance, commandPath: cmdWrapperPath, serviceDirectory: commandDirectory,
  }
  const trace = processTrace(flow, root, { name: 'client.install', componentId: 'installer', terminal: 'ok',
    checkpoints: { installed: { event: 'operation.completed', attributes: { name: 'client.install', exitCode: 0 } } } })
  const version = (JSON.parse(await readFile('dist/platform/bom.json', 'utf8')) as { version: string }).version
  const releaseRoot = join(workspace, 'release')
  const material = await windowsPlatformReleaseFixture(releaseRoot, version, false, t.signal)
  const broken = await windowsPlatformReleaseFixture(releaseRoot, `${version}-activation-failure`, 'activation', t.signal)
  let selected = material
  const control = createHttpServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', `http://${request.headers.host}`)
      if (url.pathname === '/api/bootstrap/install-plan.json') {
        return response.end(JSON.stringify(selected.plan(url.origin, binding.profile, await platformInstallReinstallBaseline(request))))
      }
      const digest = url.pathname.match(/^\/client-artifacts\/sha256\/([a-f0-9]{64})$/)?.[1]
      if (digest) {
        const bytes = material.blobs.get(digest) ?? broken.blobs.get(digest)
        if (bytes) return response.end(bytes)
      }
      if (url.pathname.startsWith('/api/node/otlp/')) return response.end('{"partialSuccess":{}}')
      response.writeHead(404).end()
    } catch (error) { response.writeHead(500).end(String(error)) }
  })
  await new Promise<void>((resolve, reject) => {
    control.once('error', reject)
    control.listen(0, '127.0.0.1', resolve)
  })
  const origin = `http://127.0.0.1:${(control.address() as { port: number }).port}`
  const temporary = [createServer(), createServer(), createServer()]
  const ports = await Promise.all(temporary.map(server => new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
  })))
  await Promise.all(temporary.map(server => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))))
  const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'"
  const install = resolve('framework/client/installation/src/install.ps1')
  const uninstall = resolve('framework/client/installation/src/uninstall.ps1')
  const cli = (args: string) => ps(`& ${quote(binding.commandPath)} ${args}; exit $LASTEXITCODE`, 90_000)
  const invocation = `& ${quote(install)} -Root ${quote(root)} -ServerUrl ${quote(origin)} -Profile test -Instance ${instance}`
  const cover = () => ps(`& ${quote(install)} -ServerUrl ${quote(origin)} -Profile test -Instance ${instance} -NonInteractive; exit $LASTEXITCODE`, 180_000)
  let completed = false
  try {
    await trace.operation.checkpoint('installed', async (check: Assertions) => {
      await check.doesNotReject(ps(`$env:ICODE_INSTALL_TRACEPARENT=${quote(trace.env.ICODE_INSTALL_TRACEPARENT)}; ${invocation} -CorePort ${ports[0]} -DaemonPort ${ports[1]} -UiPort ${ports[2]}; exit $LASTEXITCODE`, 200_000))
      await trace.collect()
      const stateFile = join(root, 'state/client.env')
      const before = await readFile(stateFile, 'utf8')
      check.deepEqual(JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8')), binding)
      check.deepEqual(await readRegistrySnapshot(), priorRegistry, 'Windows installation must perform zero registry writes')
      check.equal((await stat(cmdWrapperPath)).isFile(), true)
      check.equal((await stat(posixWrapperPath)).isFile(), true)
      check.equal((await stat(psScriptPath)).isFile(), true)
      await check.rejects(stat(join(commandDirectory, `${commandName}.command.ps1`)), { code: 'ENOENT' })
      if (shortcut) check.ok((await stat(shortcut)).isFile())
      if (startMenuLaunch) check.ok((await stat(startMenuLaunch)).isFile())
      if (startMenuUninstall) check.ok((await stat(startMenuUninstall)).isFile())
      check.equal(JSON.parse((await cli('status --json')).stdout).healthy, true)
      const shell = { timeout: 90_000, env: { ...process.env, PATH: `${process.env.PATH};${commandDirectory}` } }
      const system32 = join(process.env.SystemRoot!, 'System32')
      const resolved = await exec(join(system32, 'where.exe'), [`${commandName}.cmd`], shell)
      check.equal(resolved.stdout.trim().split(/\r?\n/)[0], cmdWrapperPath)
      const cmdExec = await exec(join(system32, 'cmd.exe'), ['/d', '/c', `${commandName} status --json`], shell)
      check.equal(JSON.parse(cmdExec.stdout).healthy, true)
      await check.doesNotReject(cli('stop'))
      await check.doesNotReject(cli('start'))
      check.equal(JSON.parse((await cli('status --json')).stdout).healthy, true)
      const agentData = join(root, 'state/node-install-fixture.txt')
      await writeFile(agentData, 'retained')
      await check.doesNotReject(cover())
      check.deepEqual(await readRegistrySnapshot(), priorRegistry, 'Windows cover install must perform zero registry writes')
      check.equal(await readFile(agentData, 'utf8'), 'retained')
      check.equal(JSON.parse((await cli('status --json')).stdout).healthy, true)
      const covered = await readFile(stateFile, 'utf8')
      const credentials = (contents: string) => contents.split(/\r?\n/).filter(line => /^ICODE_(LOCAL_CREDENTIAL|NODE_ID|PENDING_NODE_ID)=/.test(line))
      check.deepEqual(credentials(covered), credentials(before))
      const installerFile = join(root, 'app/dist/deploy/client-update.js')
      const baseline = createHash('sha256').update(await readFile(installerFile)).digest('hex')
      selected = broken
      await check.rejects(cover(), /native-fixture-selected-failure/)
      const transactionRoot = join(root, 'installation/transactions')
      const records = await Promise.all((await readdir(transactionRoot)).map(async id =>
        JSON.parse(await readFile(join(transactionRoot, id, 'record.json'), 'utf8')) as { phase: string; error?: string }))
      check.equal(records.find(record => record.error?.includes('native-fixture-selected-failure'))?.phase, 'rolled-back')
      check.equal(createHash('sha256').update(await readFile(installerFile)).digest('hex'), baseline)
      check.equal(JSON.parse((await cli('status --json')).stdout).healthy, true)
      check.equal(await readFile(stateFile, 'utf8'), covered)
      await check.doesNotReject(ps(`& ${quote(uninstall)} -Root ${quote(root)} -Profile test -NonInteractive; exit $LASTEXITCODE`, 90_000))
      check.deepEqual(await readRegistrySnapshot(), priorRegistry, 'Windows uninstall must perform zero registry writes')
      check.equal(await readFile(stateFile, 'utf8'), covered)
      check.equal(await readFile(agentData, 'utf8'), 'retained')
      await check.rejects(stat(join(root, 'runtime')), { code: 'ENOENT' })
      await check.rejects(stat(cmdWrapperPath), { code: 'ENOENT' })
      await check.rejects(stat(posixWrapperPath), { code: 'ENOENT' })
      await check.rejects(stat(psScriptPath), { code: 'ENOENT' })
      if (shortcut) await check.rejects(stat(shortcut), { code: 'ENOENT' })
      if (startMenuDir) await check.rejects(stat(startMenuDir), { code: 'ENOENT' })
      check.equal(await querySupervisor(binding, { action: 'inspect' }), undefined)
    })
    completed = true
  } finally {
    await new Promise<void>((resolve, reject) => control.close(error => error ? reject(error) : resolve()))
    if (completed) await rm(workspace, { recursive: true, force: true, maxRetries: 5 })
    else process.stderr.write(`Windows Node installation evidence retained at ${workspace}\n`)
  }
})

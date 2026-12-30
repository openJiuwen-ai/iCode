// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { type Flow, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { readCoreInstance, verifyCoreInstance } from '../../../client/shared/core-instance/core-instance.js'
import { activePlatformComponent, readPlatformInventory } from '../../../client/installation/src/platform-component-store.js'
import { clientPlatformIds } from '../../../../engineering/release/contracts/client-platform.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { waitForTraceOperation } from '../../../../engineering/testing/trace.js'
import { createHash, randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { platformMechanismPlan as platformInstallPlan, platformInstallReinstallBaseline } from '../../../../operations/tests/support/applications/deployment/platform-mechanism-plan.js'
import { LocalProbe } from '../../../client/installation/src/management/probe.js'
import { assembleBootstrapApp } from '../../../../engineering/release/assemble-bootstrap.js'

import type { TestContext } from 'node:test'
import { ownedPowerShell } from './windows-command.js'
import { nativeInstallEvidence } from './native-install-evidence.js'
import { buildFaultInjectedClientUpdate } from './installer-fault-fixture.js'
import { readInstallationOwner, readInstallationTransaction } from '../../../client/updates/src/installation-state.js'
import { verifyPinnedInstaller } from '../../../client/installation/src/installer-executor.js'
function systemPowerShell(script: string, timeout = 120_000, signal?: AbortSignal) {
  return ownedPowerShell(`Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1') -ErrorAction Stop\nImport-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psd1') -ErrorAction Stop\n${script}`, timeout, signal)
}
const ps = systemPowerShell
const taskNames = ['', ' Test', ' Test (a)', ' Test (b)'].flatMap(suffix => ['Client', 'Core', 'UI', 'Daemon', 'Web Gateway'].map(name => `iCode Teams${suffix} ${name}`))

async function zip(source: string, output: string, contents = false, signal?: AbortSignal) {
  await ps(`Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$source=(Get-Item -LiteralPath '${source.replaceAll("'", "''")}').FullName
$base=${contents ? '$source' : 'Split-Path -Parent $source'}
$archive=[IO.Compression.ZipFile]::Open('${output.replaceAll("'", "''")}', [IO.Compression.ZipArchiveMode]::Create)
try {
  foreach($file in Get-ChildItem -LiteralPath $source -Recurse -File) {
    $name=$file.FullName.Substring($base.Length+1).Replace([char]92,[char]47)
    [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,$file.FullName,$name,[IO.Compression.CompressionLevel]::Optimal) | Out-Null
  }
} finally { $archive.Dispose() }`, 120_000, signal)
}

export async function windowsPlatformReleaseFixture(root: string, version: string, failure: false | 'prepare' | 'activation' | 'after-start' | 'recovery' | 'interrupt' = false, signal?: AbortSignal) {
  const directory = join(root, version)
  const app = join(directory, 'app')
  const runtime = join(directory, 'runtime')
  await mkdir(runtime, { recursive: true })
  let artifacts = 'dist'
  if (failure) {
    artifacts = join(directory, 'artifacts')
    await Promise.all([
      cp('dist/components', join(artifacts, 'components'), { recursive: true }),
      cp('dist/platform', join(artifacts, 'platform'), { recursive: true }),
    ])
    for (const componentId of clientPlatformIds) {
      const path = join(artifacts, 'components', componentId, 'artifact.json')
      const artifact = JSON.parse(await readFile(path, 'utf8'))
      if (failure === 'prepare') artifact.version = version
      if (componentId === 'client-installer') {
        if (failure === 'prepare') artifact.files['deploy/bootstrap-client.js'] = Buffer.from('console.error("native-fixture-prepare-failure"); process.exit(23)\n').toString('base64')
        if (failure === 'activation' || failure === 'after-start' || failure === 'recovery' || failure === 'interrupt') {
          const faultMode = {
            activation: 'windows-activation',
            'after-start': 'windows-after-start',
            recovery: 'windows-recovery',
            interrupt: 'windows-interrupt',
          } as const
          const installer = await buildFaultInjectedClientUpdate(faultMode[failure], artifact.version)
          artifact.files['deploy/client-update.js'] = installer.toString('base64')
        }
      }
      await writeFile(path, JSON.stringify(artifact))
    }
    if (failure) {
      const bomPath = join(artifacts, 'platform', 'bom.json')
      const bom = JSON.parse(await readFile(bomPath, 'utf8'))
      bom.version = version
      if (failure === 'prepare') for (const component of bom.components) component.version = version
      await writeFile(bomPath, JSON.stringify(bom))
    }
  }
  await assembleBootstrapApp(artifacts, app, version)
  await cp(process.execPath, join(runtime, 'node.exe'))
  const appZip = join(directory, 'app.zip')
  const runtimeZip = join(directory, 'runtime.zip')
  await Promise.all([zip(app, appZip, true, signal), zip(runtime, runtimeZip, false, signal)])
  const sums = await Promise.all(['app.zip', 'runtime.zip'].map(async name =>
    `${createHash('sha256').update(await readFile(join(directory, name))).digest('hex')} ${name}`))
  await writeFile(join(directory, 'SHA256SUMS.txt'), sums.join('\n') + '\n')
  return platformInstallPlan(directory, artifacts, version)
}

export async function windowsClientInstallScenario(flow: Flow, t: Pick<TestContext, 'signal'>, scenario: 'lifecycle' | 'multi-instance' | 'replacement') {
  const ps = (script: string, timeout = 120_000) => systemPowerShell(script, timeout, t.signal)
  const workspace = await mkdtemp(join(tmpdir(), 'icode-windows-platform-'))
  const serviceWorkspace = join(process.env.ProgramData ?? 'C:\\ProgramData', `icode-windows-platform-${randomUUID()}`)
  const commandDirectory = join(process.env.ProgramData ?? 'C:\\ProgramData', 'iCodeTeamsCommands')
  const commandArtifacts = ['icode-teams.cmd', 'icode-teams', 'icode-teams.command.ps1', ...['a', 'b'].flatMap(instance => [`icode-teams-test-${instance}.cmd`, `icode-teams-test-${instance}`, `icode-teams-test-${instance}.command.ps1`])]
    .map(name => join(commandDirectory, name))
  const root = join(serviceWorkspace, 'Install root')
  const traced = processTrace(flow, root, {
    name: 'client.install', componentId: 'installer', terminal: 'ok', checkpoints: {
      installed: { event: 'operation.completed', attributes: { name: 'client.install', exitCode: 0 } },
    }
  })
  await traced.operation.checkpoint('installed', async (checkpoint: Assertions) => {
    checkpoint.equal(process.platform, 'win32', 'the Windows platform job must run on Windows')
    const testRoot = join(serviceWorkspace, '测试安装 root')
    const secondTestRoot = join(serviceWorkspace, '测试安装 b root')
    const releases = join(workspace, 'releases')
    const stableVersion = (JSON.parse(await readFile('dist/platform/bom.json', 'utf8')) as { version: string }).version
    const failingVersion = `${stableVersion}-failing`, interruptedVersion = `${stableVersion}-recovery`
    const stable = await windowsPlatformReleaseFixture(releases, stableVersion, false, t.signal)
    const failing = scenario === 'lifecycle' || scenario === 'multi-instance' ? undefined :
      await windowsPlatformReleaseFixture(releases, failingVersion, 'prepare', t.signal)
    const interrupted = scenario === 'replacement' ? await windowsPlatformReleaseFixture(releases, interruptedVersion, 'recovery', t.signal) : undefined
    let version = stableVersion
    let planEnvironment: 'prod' | 'test' = 'prod'
    const existing = await ps(`@(Get-ScheduledTask | Where-Object TaskName -in @(${taskNames.map(name => `'${name}'`).join(',')})).Count`)
    checkpoint.equal(existing.stdout.trim(), '0', 'the isolated runner must not contain an existing iCode Teams installation')
    for (const path of commandArtifacts) await checkpoint.rejects(stat(path), { code: 'ENOENT' })

    const server = createServer(async (request, response) => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      const path = url.pathname
      if (path === '/api/bootstrap/install-plan.json') {
        if (url.searchParams.get('platform') !== 'win32-x64') return response.writeHead(400).end()
        const source = version === stableVersion ? stable : version === interruptedVersion ? interrupted : failing
        if (!source) throw new Error('no failing release in the lifecycle scenario')
        return response.end(JSON.stringify(source.plan(`http://${request.headers.host}`, planEnvironment, await platformInstallReinstallBaseline(request))))
      }
      const digest = path.match(/^\/client-artifacts\/sha256\/([a-f0-9]{64})$/)?.[1]
      if (digest) {
        const bytes = stable.blobs.get(digest) ?? failing?.blobs.get(digest) ?? interrupted?.blobs.get(digest)
        if (!bytes) return response.writeHead(404).end()
        return response.end(bytes)
      }
      if (path === '/api/nodes/enroll') {
        let body = ''
        for await (const chunk of request) body += chunk
        const input = JSON.parse(body) as { credential: string }
        response.setHeader('content-type', 'application/json')
        return response.end(JSON.stringify({ nodeId: 'windows-ci-node', credential: input.credential }))
      }
      if (path === '/api/node/otlp/v1/logs' || path === '/api/node/otlp/v1/traces') return response.writeHead(200, { 'content-type': 'application/json' }).end('{"partialSuccess":{}}')
      response.writeHead(404).end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const installer = resolve('framework/client/installation/src/install.ps1')
    const uninstaller = resolve('framework/client/installation/src/uninstall.ps1')
    const legacyInstaller = join(workspace, 'install-legacy-fixture.ps1')
    const installerSource = await readFile(installer, 'utf8')
    const cleanInstallSelection = "![IO.File]::Exists([IO.Path]::Combine($Root, 'state\\client.env'))"
    checkpoint.equal(installerSource.split(cleanInstallSelection).length, 2)
    await writeFile(legacyInstaller, installerSource.replace(cleanInstallSelection, '$false'))
    const reportInstallTimings = (stderr: string) => {
      for (const line of stderr.split(/\r?\n/)) {
        if (/^\[install-timing\] [A-Za-z0-9 ,/:-]+: elapsed \d+ms$/.test(line)) console.info(line)
      }
    }
    const bootstrappedRoots = new Set<string>()
    const invoke = async (script: string, extra = '', selectedRoot = root, directory: 'explicit' | 'select' | 'bound' = 'explicit') => {
      t.signal.throwIfAborted()
      const first = script === installer && !bootstrappedRoots.has(selectedRoot)
      const entry = first ? legacyInstaller : script
      const started = Date.now()
      console.info('[Windows native phase started]', script, selectedRoot)
      try {
        const file = `'${entry.replaceAll("'", "''")}'`
        const path = `'${selectedRoot.replaceAll("'", "''")}'`
        const owner = script === installer ? '-TargetUserSid ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)' : ''
        let command = `& ${file} -Root ${path} ${extra} ${owner}`
        if (directory === 'bound') {
          command = `function Read-Host { throw 'unattended installer tried to prompt' }; & ${file} ${extra} ${owner}`
        } else if (directory === 'select') {
          command = `
$Source=[IO.File]::ReadAllText(${file})
$Dispatch=$Source.IndexOf('$InstallCaller = Get-WindowsInstallCaller', [StringComparison]::Ordinal)
if($Dispatch -lt 0){throw 'missing installer interactive dispatch'}
$Source=$Source.Insert($Dispatch, ('$Unattended=$false' + [Environment]::NewLine))
$DirectoryAnswers=[Collections.Generic.Queue[string]]::new()
$DirectoryAnswers.Enqueue('M'); $DirectoryAnswers.Enqueue(${path}); $DirectoryAnswers.Enqueue('')
function Read-Host {
  param($Prompt)
  if(!$DirectoryAnswers.Count){throw "unexpected installer prompt: $Prompt"}
  Write-Host $Prompt
  $DirectoryAnswers.Dequeue()
}
& ([scriptblock]::Create($Source)) ${extra} ${owner}
if($DirectoryAnswers.Count){throw 'native installer did not consume all directory answers'}
`
        }
        const result = await ps(command, 150_000)
        if (first) bootstrappedRoots.add(selectedRoot)
        reportInstallTimings(result.stderr)
        return result
      }
      catch (error) {
        const detail = error as Error & { stdout?: string; stderr?: string }
        reportInstallTimings(detail.stderr ?? '')
        if (t.signal.aborted) throw error
        console.error('[Windows native startup evidence]', JSON.stringify(await nativeInstallEvidence(selectedRoot)))
        const files = await readdir(selectedRoot, { recursive: true }).catch(() => [])
        const logs = await Promise.all(['logs/bootstrap/client-daemon.log', 'logs/bootstrap/client-web-gateway.log',
          'logs/runner-client-daemon/current.jsonl', 'logs/client-daemon/current.jsonl', 'logs/client-core/current.jsonl',
          'state/runner-events/client-daemon.ndjson', 'state/runner-events/client-core.ndjson', 'state/runner-events/client-web-gateway.ndjson', 'state/platform.json',
          ...files.filter(path => /(?:^|[\\/])chrys-install\.log$/.test(path))]
          .map(async path => `${path}:\n${await readFile(join(selectedRoot, path), 'utf8').catch(() => '<missing>')}`))
        const selected = selectedRoot.replaceAll("'", "''")
        const tasks = await systemPowerShell(`Get-ScheduledTask | Where-Object { @($_.Actions | Where-Object { $_.Arguments -and $_.Arguments.IndexOf('${selected}',[StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count -gt 0 } | ForEach-Object { $info=Get-ScheduledTaskInfo -InputObject $_; [pscustomobject]@{TaskName=$_.TaskName;State=$_.State;LastTaskResult=$info.LastTaskResult} } | ConvertTo-Json -Compress`, 15_000)
          .then(result => result.stdout, failure => String(failure))
        const processes = await systemPowerShell(`@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${selected}',[StringComparison]::OrdinalIgnoreCase) -ge 0 }) | Select-Object -First 32 ProcessId,ParentProcessId,Name,CreationDate,UserModeTime,KernelModeTime | ConvertTo-Json -Compress`, 15_000)
          .then(result => result.stdout, failure => String(failure))
        throw new Error(`${detail.message}\nstdout:\n${detail.stdout ?? ''}\nstderr:\n${detail.stderr ?? ''}\nfiles:\n${files.join('\n')}\ntasks:\n${tasks}\nprocesses (at most 32, arguments withheld):\n${processes}\n${logs.join('\n')}`, { cause: error })
      } finally { console.info('[Windows native phase ended]', script, selectedRoot, `${Date.now() - started}ms`) }
    }
    const healthy = async (port: number) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        t.signal.throwIfAborted()
        try {
          const result = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.any([t.signal, AbortSignal.timeout(500)]) })
          if (result.ok) return
        } catch { }
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      const selectedRoot = port >= 47800 ? secondTestRoot : port >= 46800 ? testRoot : root
      const paths = ['logs/bootstrap/client-daemon.log', 'state/runner-events/client-daemon.ndjson',
        'logs/runner-client-daemon/current.jsonl', 'logs/client-daemon/current.jsonl', 'logs/client-core/current.jsonl',
        'state/core-instance.json', 'state/platform.json']
      const logs = await Promise.allSettled(paths.map(path => readFile(join(selectedRoot, path), 'utf8')))
      const processes = await ps(`Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${selectedRoot.replaceAll("'", "''")}*' } | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress`)
        .then(result => result.stdout, error => String(error))
      throw new Error(`port ${port} did not become healthy\n${logs.map((result, index) =>
        `${paths[index]}:\n${result.status === 'fulfilled' ? result.value : String(result.reason)}`).join('\n')}\nprocesses:\n${processes}`)
    }

    let completed = false
    let failure: unknown
    try {
      const previousTrace = process.env.ICODE_INSTALL_TRACEPARENT
      Object.assign(process.env, traced.env)
      const cli = async (path: string, action: string) => {
        const started = Date.now()
        console.info('[Windows management started]', path, action)
        try { return await ps(`& '${path.replaceAll("'", "''")}' ${action} --json; exit $LASTEXITCODE`, 90_000) }
        catch (error) {
          if (t.signal.aborted) throw error
          for (const selectedRoot of [root, testRoot]) {
            for (const relative of ['logs/bootstrap/client-daemon.log', 'logs/bootstrap/client-web-gateway.log',
              'state/runner-events/client-daemon.ndjson', 'logs/runner-client-daemon/current.jsonl', 'logs/client-daemon/current.jsonl']) {
              const file = join(selectedRoot, relative)
              try { console.error(`[Windows management evidence] ${file}\n${await readFile(file, 'utf8')}`) }
              catch (readError) { console.error(`[Windows management evidence unavailable] ${file}: ${String(readError)}`) }
            }
            try {
              const directory = join(selectedRoot, 'logs/operations')
              const files = (await readdir(directory)).filter(file => /^management-[a-f0-9-]{36}\.ndjson$/.test(file)).slice(0, 64)
              const journals = await Promise.all(files.map(async file => ({ file, contents: await readFile(join(directory, file), 'utf8') })))
              const spans = journals.flatMap(journal => journal.contents.trim().split('\n').filter(Boolean)
                .map(line => JSON.parse(line) as TelemetryRecord).filter(record => record.kind === 'span')
                .map(record => ({
                  name: record.name, startedAt: record.startedAt, endedAt: record.endedAt,
                  status: record.status, error: record.error, entry: record.attributes?.entry
                })))
                .sort((left, right) => left.startedAt.localeCompare(right.startedAt))
              console.error('[Windows management journal spans]', selectedRoot, JSON.stringify(spans))
              if (process.env.ICODE_TEST_EVIDENCE_DIR) {
                const evidence = join(process.env.ICODE_TEST_EVIDENCE_DIR, `windows-management-failure-${randomUUID()}`)
                await mkdir(evidence, { recursive: true })
                await Promise.all(journals.map(journal => writeFile(join(evidence, journal.file), journal.contents)))
              }
            } catch (readError) { console.error('[Windows management journals unavailable]', selectedRoot, String(readError)) }
          }
          throw error
        }
        finally { console.info('[Windows management ended]', path, action, `${Date.now() - started}ms`) }
      }
      let installation: Awaited<ReturnType<typeof invoke>>
      try { installation = await invoke(installer, `-ServerUrl '${serverUrl}'`, root, scenario === 'lifecycle' ? 'select' : 'explicit') } finally {
        if (previousTrace === undefined) delete process.env.ICODE_INSTALL_TRACEPARENT
        else process.env.ICODE_INSTALL_TRACEPARENT = previousTrace
      }
      await traced.collect()
      let stagePosition = -1
      for (const stage of ['Get verified installer transport', 'Download and verify client base and artifacts', 'Validate and expand base archives', 'Install and verify client']) {
        const next = installation.stderr.indexOf(stage)
        checkpoint.ok(next > stagePosition, stage)
        stagePosition = next
      }
      for (const phase of ['Validate and expand base archives', 'Install and verify client']) {
        checkpoint.match(installation.stderr, new RegExp(`\\[install-timing\\] ${phase}: elapsed \\d+ms`))
      }
      checkpoint.match(installation.stdout, /iCode Teams installed: http:\/\/127\.0\.0\.1:45833/)
      checkpoint.ok(installation.stdout.split(/\r?\n/).includes(`Installation directory: ${root}`))
      const completedInstalls = await Promise.all((await readdir(join(root, 'installation/transactions'))).map(id => readInstallationTransaction(root, id)))
      checkpoint.equal(completedInstalls.length, 1)
      checkpoint.equal(completedInstalls[0]?.phase, 'applied', 'a completion line must correspond to the real durable Installer commit')
      checkpoint.doesNotMatch(installation.stderr, /Initialize Chrys|first installation may take a few minutes/)
      checkpoint.doesNotMatch(installation.stdout, /^v\d+\.\d+\.\d+$/m)
      await Promise.all([healthy(45831), healthy(45833)])
      const prodBinding = JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8'))
      const probe = new LocalProbe()
      if (scenario === 'lifecycle') {
        checkpoint.match(installation.stdout, /\[M\] Change directory/)
        checkpoint.equal(prodBinding.root, root)
        const reinstalled = await invoke(installer, `-ServerUrl '${serverUrl}'`, root, 'bound')
        checkpoint.doesNotMatch(reinstalled.stdout, /\[Enter\]/)
        checkpoint.ok(reinstalled.stdout.split(/\r?\n/).includes(`Installation directory: ${root}`))
        checkpoint.deepEqual(JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8')), prodBinding)
        await Promise.all([healthy(45831), healthy(45833)])
        await checkpoint.rejects(ps(`& '${installer.replaceAll("'", "''")}' -Root '${root.replaceAll("'", "''")}' -TargetUserSid 'S-1-5-21-1-2-3-1001' -ServerUrl '${serverUrl}'`), /cannot rebind installation to another Windows user/)
        checkpoint.deepEqual(JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8')), prodBinding)
        await cli(prodBinding.commandPath, 'status')
      }
      if (scenario === 'multi-instance') {
        planEnvironment = 'test'
        await invoke(installer, `-Profile test -Instance a -CorePort 46831 -DaemonPort 46832 -UiPort 46833 -ServerUrl '${serverUrl}'`, testRoot)
        await Promise.all([healthy(46831), healthy(46833)])
        await invoke(installer, `-Profile test -Instance b -CorePort 47831 -DaemonPort 47832 -UiPort 47833 -ServerUrl '${serverUrl}'`, secondTestRoot)
        await Promise.all([healthy(47831), healthy(47833)])
        checkpoint.match(await fetch('http://127.0.0.1:46833').then(response => response.text()), /data-profile="test"/)
        const testBinding = JSON.parse(await readFile(join(testRoot, 'state/client-management.json'), 'utf8'))
        const secondTestBinding = JSON.parse(await readFile(join(secondTestRoot, 'state/client-management.json'), 'utf8'))
        const boundCommands = join(testRoot, 'bound commands')
        await mkdir(boundCommands)
        const boundCommand = join(boundCommands, 'icode-teams-test-a.cmd')
        await rename(testBinding.commandPath, boundCommand)
        await rename(testBinding.commandPath.replace(/\.cmd$/, ''), boundCommand.replace(/\.cmd$/, ''))
        testBinding.commandPath = boundCommand
        testBinding.serviceDirectory = '\\'
        await writeFile(join(testRoot, 'state/client-management.json'), JSON.stringify(testBinding), { flush: true })
        await invoke(installer, `-Profile test -Instance a -ServerUrl '${serverUrl}'`, testRoot)
        checkpoint.deepEqual(JSON.parse(await readFile(join(testRoot, 'state/client-management.json'), 'utf8')), testBinding, 'cover must preserve the exact saved task and command paths')
        await Promise.all([healthy(46831), healthy(46833)])
        checkpoint.notEqual(prodBinding.commandPath, testBinding.commandPath)
        checkpoint.notEqual(testBinding.commandPath, secondTestBinding.commandPath)
        checkpoint.equal(testBinding.instance, 'a')
        checkpoint.equal(secondTestBinding.instance, 'b')
        for (const [suffix, selectedRoot] of [['', root], [' Test (a)', testRoot], [' Test (b)', secondTestRoot]]) {
          const argumentsValue = (await ps(`$shortcut=(New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) 'iCode Teams${suffix}.lnk')); $shortcut.Arguments`)).stdout.trim()
          const encoded = /^-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(argumentsValue)
          checkpoint.ok(encoded, 'desktop shortcut must preserve a Unicode installation path')
          checkpoint.equal(Buffer.from(encoded[1], 'base64').toString('utf16le'), `& '${selectedRoot.replaceAll("'", "''")}\\desktop\\launch.ps1'`)
        }
        await cli(prodBinding.commandPath, 'status')
        await cli(testBinding.commandPath, 'status')
        await cli(secondTestBinding.commandPath, 'status')
        const traceStart = Date.now()
        await cli(testBinding.commandPath, 'start')
        const pendingEnvironment = await readFile(join(testRoot, 'state/client.env'), 'utf8')
        checkpoint.match(pendingEnvironment, /^ICODE_PENDING_NODE_ID=.+$/m)
        checkpoint.doesNotMatch(pendingEnvironment, /^ICODE_NODE_ID=/m)
        const observedStart = await waitForTraceOperation(async () => {
          const directory = join(testRoot, 'logs/operations')
          const records = (await Promise.all((await readdir(directory)).filter(file => file.endsWith('.ndjson'))
            .map(file => readFile(join(directory, file), 'utf8'))))
            .flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord))
          return records.filter(r => Date.parse(r.startedAt) >= traceStart)
        }, { name: 'client.startup', status: 'ok', componentId: 'cli' })
        checkpoint.equal(observedStart.attributes?.profile, 'test')
        checkpoint.equal(observedStart.attributes?.['result.alreadyRunning'], true)
        await cli(testBinding.commandPath, 'stop')
        await cli(testBinding.commandPath, 'stop')
        await cli(secondTestBinding.commandPath, 'status')
        for (const port of [46831, 46832, 46833]) checkpoint.equal(await probe.listening(port), false, 'Task job must terminate the whole Node tree')
        await checkpoint.rejects(cli(testBinding.commandPath, 'status'))
        await cli(prodBinding.commandPath, 'status')
        await cli(testBinding.commandPath, 'start')
        await cli(testBinding.commandPath, 'restart')
        await cli(secondTestBinding.commandPath, 'status')
        await cli(prodBinding.commandPath, 'status')

        const testEnvironment = Object.fromEntries((await readFile(join(testRoot, 'state', 'client.env'), 'utf8')).trim().split(/\r?\n/).map(line => {
          const separator = line.indexOf('=')
          return [line.slice(0, separator), line.slice(separator + 1)]
        }))
        const secondTestEnvironment = Object.fromEntries((await readFile(join(secondTestRoot, 'state', 'client.env'), 'utf8')).trim().split(/\r?\n/).map(line => {
          const separator = line.indexOf('=')
          return [line.slice(0, separator), line.slice(separator + 1)]
        }))
        checkpoint.equal(testEnvironment.ICODE_PROFILE, 'test')
        checkpoint.equal(testEnvironment.ICODE_INSTALL_INSTANCE, 'a')
        checkpoint.equal(secondTestEnvironment.ICODE_INSTALL_INSTANCE, 'b')
        checkpoint.notEqual(testEnvironment.ICODE_LOCAL_CREDENTIAL, secondTestEnvironment.ICODE_LOCAL_CREDENTIAL)
        checkpoint.equal(testEnvironment.ICODE_CORE_PORT, '46831')
        checkpoint.equal(testEnvironment.ICODE_UI_PORT, '46833')
        checkpoint.equal(testEnvironment.ICODE_CHRYS_BINARY, undefined)
      }
      const environment = Object.fromEntries((await readFile(join(root, 'state', 'client.env'), 'utf8')).trim().split(/\r?\n/).map(line => {
        const separator = line.indexOf('=')
        return [line.slice(0, separator), line.slice(separator + 1)]
      }))
      checkpoint.equal(environment.ICODE_PROFILE, 'prod')
      checkpoint.equal(environment.ICODE_NODE_ID, undefined)
      checkpoint.ok(environment.ICODE_PENDING_NODE_ID)
      const installedPlan = JSON.parse(await readFile(join(root, 'state', 'install-plan.json'), 'utf8'))
      const readiness = await fetch('http://127.0.0.1:45831/api/install/readiness', {
        headers: { authorization: `Bearer ${environment.ICODE_LOCAL_CREDENTIAL}` },
      })
      checkpoint.equal(readiness.status, 200)
      const observed = (await readiness.json()) as { components: Array<{ id: string; version: string; health: string }> }
      for (const artifact of installedPlan.artifacts.filter((item: { type: string }) => item.type === 'feature')) {
        checkpoint.ok(observed.components.some(item => item.id === artifact.componentId && item.version === artifact.version && item.health === 'healthy'))
      }
      const providerResponse = await fetch('http://127.0.0.1:45831/api/bundles/test-platform-startup/call', {
        method: 'POST', headers: { authorization: `Bearer ${environment.ICODE_LOCAL_CREDENTIAL}`, 'content-type': 'application/json' }, body: '{"action":"fixture-status"}',
      })
      checkpoint.equal(providerResponse.status, 200, 'the installed Core must execute its installed platform fixture in a Worker')
      checkpoint.deepEqual(((await providerResponse.json()) as { result?: { fixture?: string; version?: string } }).result, { fixture: 'test-platform-startup', version: '1.0.0' })
      const tasks = JSON.parse((await ps(`Get-ScheduledTask | Where-Object TaskName -in @('iCode Teams Daemon','iCode Teams Web Gateway') | Select-Object TaskName,@{n='Running';e={$_.State -eq 'Running'}},@{n='UserId';e={if($_.Principal.UserId -match '^S-1-'){$_.Principal.UserId}else{([Security.Principal.NTAccount]::new($_.Principal.UserId)).Translate([Security.Principal.SecurityIdentifier]).Value}}},@{n='LogonType';e={[string]$_.Principal.LogonType}},@{n='TriggerType';e={$_.Triggers[0].CimClass.CimClassName}},@{n='Arguments';e={$_.Actions.Arguments}} | ConvertTo-Json -Compress`)).stdout)
      checkpoint.deepEqual(tasks.map((item: { TaskName: string }) => item.TaskName).sort(), ['iCode Teams Daemon', 'iCode Teams Web Gateway'])
      checkpoint.ok(tasks.every((item: { UserId: string; LogonType: string; TriggerType: string }) => item.UserId === prodBinding.owner && item.LogonType === 'Interactive' && item.TriggerType === 'MSFT_TaskLogonTrigger'))
      checkpoint.equal(prodBinding.scope, 'user')
      checkpoint.equal(prodBinding.owner, (await ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value')).stdout.trim())
      checkpoint.ok(tasks.every((item: { Running: boolean }) => item.Running), 'both service tasks must remain running')
      checkpoint.ok(tasks.every((item: { Arguments: string }) => !item.Arguments.includes('client-core')))
      if (scenario === 'multi-instance') {
        const testTasks = JSON.parse((await ps(`Get-ScheduledTask | Where-Object TaskName -in @('iCode Teams Test (a) Daemon','iCode Teams Test (a) Web Gateway','iCode Teams Test (b) Daemon','iCode Teams Test (b) Web Gateway') | Select-Object TaskName | ConvertTo-Json -Compress`)).stdout)
        checkpoint.deepEqual(testTasks.map((item: { TaskName: string }) => item.TaskName).sort(), ['iCode Teams Test (a) Daemon', 'iCode Teams Test (a) Web Gateway', 'iCode Teams Test (b) Daemon', 'iCode Teams Test (b) Web Gateway'])
      }

      for (const privateDirectory of [join(root, 'state'), join(root, 'installation')]) {
        const acl = JSON.parse((await ps(`$a=[System.IO.Directory]::GetAccessControl('${privateDirectory.replaceAll("'", "''")}'); $sddl=$a.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access); [pscustomobject]@{Protected=$sddl.StartsWith('D:P'); Sids=@($a.Access | ForEach-Object {$_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value} | Sort-Object -Unique)} | ConvertTo-Json -Compress`)).stdout)
        checkpoint.equal(acl.Protected, true)
        checkpoint.deepEqual(acl.Sids.sort(), ['S-1-5-18', 'S-1-5-32-544', prodBinding.owner].sort())
      }

      const identity = await readCoreInstance(join(root, 'state'))
      checkpoint.ok(identity, 'installed Core must publish a supervision identity')
      await verifyCoreInstance(identity, environment.ICODE_LOCAL_CREDENTIAL, traceHeaders)
      const inventory = await readPlatformInventory(join(root, 'state'))
      checkpoint.deepEqual(inventory.components.map(item => item.componentId).sort(), [...clientPlatformIds].sort())
      for (const reference of inventory.components) {
        const artifact = installedPlan.artifacts.find((item: { componentId: string }) => item.componentId === reference.componentId)
        checkpoint.equal(reference.version, artifact.version)
        checkpoint.equal(reference.sha256, artifact.sha256)
        await activePlatformComponent(join(root, 'state'), reference.componentId)
      }
      const selectedCore = await activePlatformComponent(join(root, 'state'), 'client-core')
      checkpoint.equal(identity.version, selectedCore.version)
      const core = JSON.parse((await ps(`Get-CimInstance Win32_Process -Filter 'ProcessId = ${identity.pid}' | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress`)).stdout)
      checkpoint.equal(core.ProcessId, identity.pid)
      checkpoint.ok(core.CommandLine.includes(join(selectedCore.directory, 'core/index.js')))
      const parent = JSON.parse((await ps(`Get-CimInstance Win32_Process -Filter 'ProcessId = ${core.ParentProcessId}' | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`)).stdout)
      checkpoint.match(parent.CommandLine, /daemon\\index\.js/)
      for (const pid of [identity.pid, core.ParentProcessId]) {
        const ownerSid = (await ps(`$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; $o=Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid; if($o.ReturnValue -ne 0){throw 'owner lookup failed'}; $o.Sid`)).stdout.trim()
        checkpoint.equal(ownerSid, prodBinding.owner, 'Daemon and real Core inherit the bound Windows identity')
      }

      if (scenario === 'replacement') {
        const quote = (path: string) => `'${path.replaceAll("'", "''")}'`
        const retainedData = join(root, 'state/plugins/test-platform-startup/data/retained-user-state')
        const binding = join(retainedData, 'metadata/binding.json')
        const selected = join(retainedData, 'selected-runtime.json')
        await mkdir(join(retainedData, 'metadata'), { recursive: true })
        await writeFile(binding, JSON.stringify({ schemaVersion: 1, owner: prodBinding.owner, revision: 2, version: 'retained-runtime' }))
        await writeFile(selected, '{"entry":"retained-runtime"}')
        const userPaths = [retainedData, join(retainedData, 'metadata'), binding, selected]
        await ps(`foreach($path in @(${userPaths.map(quote).join(',')})) { $acl=Get-Acl -LiteralPath $path; $acl.SetOwner([Security.Principal.SecurityIdentifier]::new('${prodBinding.owner}')); Set-Acl -LiteralPath $path -AclObject $acl }`)
        const systemOwned = join(root, 'state/retained-system-owner.json')
        await writeFile(systemOwned, '{"owner":"SYSTEM","retained":true}')
        await ps(`& icacls ${quote(systemOwned)} /setowner '*S-1-5-18' /Q; if($LASTEXITCODE -ne 0){throw 'fixture SYSTEM owner setup failed'}`)
        const paths = [...userPaths, systemOwned]
        const facts = async () => JSON.parse((await ps(`@(${paths.map(quote).join(',')}) | ForEach-Object {
  $item=Get-Item -LiteralPath $_; $acl=Get-Acl -LiteralPath $_;
  [pscustomobject]@{path=$_;owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value;group=$acl.GetGroup([Security.Principal.SecurityIdentifier]).Value;dacl=$acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access);attributes=[int]$item.Attributes;sha256=if($item.PSIsContainer){$null}else{(Get-FileHash -LiteralPath $_ -Algorithm SHA256).Hash}}
} | ConvertTo-Json -Compress`)).stdout) as Array<{ path: string; owner: string; group: string; dacl: string; attributes: number; sha256: string | null }>
        const before = await facts()
        checkpoint.deepEqual(before.map(item => item.owner), [...userPaths.map(() => prodBinding.owner), 'S-1-5-18'])
        const savedCommand = await readFile(prodBinding.commandPath, 'utf8')
        planEnvironment = 'prod'
        version = failingVersion
        const previousCore = await readCoreInstance(join(root, 'state'))
        checkpoint.ok(previousCore)
        await checkpoint.rejects(invoke(installer, `-ServerUrl '${serverUrl}'`), /native-fixture-prepare-failure/)
        await Promise.all([healthy(45831), healthy(45833)])
        const restoredCore = await readCoreInstance(join(root, 'state'))
        checkpoint.ok(restoredCore && restoredCore.instanceId !== previousCore!.instanceId,
          'rollback starts a new Core instead of restoring the stopped process identity')
        checkpoint.ok((await readFile(join(root, 'state', 'client.env'), 'utf8')).split(/\r?\n/).includes(`ICODE_COMPONENT_VERSION=${stableVersion}`))
        checkpoint.doesNotMatch(await readFile(join(root, 'app', 'dist', 'deploy', 'bootstrap-client.js'), 'utf8'), /process\.exit\(23\)/)
        checkpoint.equal(await readFile(prodBinding.commandPath, 'utf8'), savedCommand)
        checkpoint.deepEqual(await facts(), before, 'preparation failure preserves original owners and bytes')
        const failedFull = (await Promise.all((await readdir(join(root, 'installation/transactions'))).map(id => readInstallationTransaction(root, id))))
          .find(record => record?.bootstrap?.plan.version === failingVersion)
        checkpoint.ok(failedFull && failedFull.phase === 'rolled-back')
        const backup = join(root, 'installation/transactions', failedFull!.target.id, 'previous/client.env')
        const readers = JSON.parse((await ps(`$Acl=Get-Acl -LiteralPath ${quote(backup)}; @($Acl.Access|ForEach-Object {$_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value})|ConvertTo-Json -Compress`)).stdout)
        checkpoint.deepEqual(readers.sort(), ['S-1-5-18', 'S-1-5-32-544', prodBinding.owner].sort(), 'device credential backups must not grant ordinary Users access')
        await cli(prodBinding.commandPath, 'status')

        version = interruptedVersion
        await checkpoint.rejects(invoke(installer, `-ServerUrl '${serverUrl}'`),
          /native-fixture-selected-failure[\s\S]*native-fixture-rollback-interruption/)
        const transactions = join(root, 'installation/transactions')
        const damaged = (await Promise.all((await readdir(transactions)).map(id => readInstallationTransaction(root, id))))
          .filter(record => record?.phase === 'repair-required')
        checkpoint.equal(damaged.length, 1)
        const record = damaged[0]!
        checkpoint.match(record.error!, /native-fixture-selected-failure/)
        checkpoint.match(record.recoveryError!, /native-fixture-rollback-interruption/)
        checkpoint.deepEqual(await facts(), before, 'interrupted rollback preserves original owners, DACLs and bytes')
        const pinned = await verifyPinnedInstaller(root, record.executor)
        await ps(`& ${quote(pinned.node)} ${quote(pinned.entry)} recover ${quote(root)} ${quote(record.target.id)}; exit $LASTEXITCODE`)
        checkpoint.equal((await readInstallationTransaction(root, record.target.id))?.phase, 'rolled-back')
        await Promise.all([healthy(45831), healthy(45833)])
        checkpoint.deepEqual(await facts(), before, 'same-executor recovery preserves original owner, DACL, group and contents')

        version = stableVersion
        await invoke(installer, `-ServerUrl '${serverUrl}'`)
        checkpoint.deepEqual(await facts(), before, 'successful full replacement preserves original owners and bytes')
        await cli(prodBinding.commandPath, 'status')

        await mkdir(join(root, 'plugins', 'example', 'data'), { recursive: true })
        await mkdir(join(root, 'logs', 'example'), { recursive: true })
        await writeFile(join(root, 'plugins', 'example', 'data', 'facts.json'), 'preserved')
        await writeFile(join(root, 'logs', 'example', 'current.jsonl'), 'preserved')
        const retainedEnvironment = await readFile(join(root, 'state', 'client.env'), 'utf8')
        await invoke(uninstaller)
        await checkpoint.rejects(stat(prodBinding.commandPath), { code: 'ENOENT' })
        version = stableVersion
        await invoke(installer, `-ServerUrl '${serverUrl}'`)
        checkpoint.deepEqual(await facts(), before, 'uninstall/reinstall retains the same user-data ownership')
        checkpoint.equal(await readFile(join(root, 'state', 'client.env'), 'utf8'), retainedEnvironment)
        checkpoint.equal(await readFile(join(root, 'plugins', 'example', 'data', 'facts.json'), 'utf8'), 'preserved')
        await healthy(45833)
        await invoke(uninstaller)
      } else {
        await invoke(uninstaller)
        await checkpoint.rejects(stat(prodBinding.commandPath), { code: 'ENOENT' })
      }
      if (scenario === 'multi-instance') {
        const testBinding = JSON.parse(await readFile(join(testRoot, 'state/client-management.json'), 'utf8'))
        const secondTestBinding = JSON.parse(await readFile(join(secondTestRoot, 'state/client-management.json'), 'utf8'))
        await cli(testBinding.commandPath, 'status')
        const testShortcut = join((await ps('[Environment]::GetFolderPath(\'CommonDesktopDirectory\')')).stdout.trim(), 'iCode Teams Test (a).lnk')
        const testShortcutArguments = (await ps(`(New-Object -ComObject WScript.Shell).CreateShortcut('${testShortcut.replaceAll("'", "''")}').Arguments`)).stdout.trim()
        try {
          await ps(`$shortcut=(New-Object -ComObject WScript.Shell).CreateShortcut('${testShortcut.replaceAll("'", "''")}'); $shortcut.Arguments='-File "C:\\another-installation\\launch.ps1"'; $shortcut.Save()`)
          await checkpoint.rejects(invoke(uninstaller, '', testRoot), /desktop shortcut belongs to another installation/)
          await cli(testBinding.commandPath, 'status')
          await cli(secondTestBinding.commandPath, 'status')
        } finally {
          await systemPowerShell(`$shortcut=(New-Object -ComObject WScript.Shell).CreateShortcut('${testShortcut.replaceAll("'", "''")}'); $shortcut.Arguments='${testShortcutArguments.replaceAll("'", "''")}'; $shortcut.Save()`, 30_000)
        }
        await invoke(uninstaller, '', testRoot)
        await cli(secondTestBinding.commandPath, 'status')
        await invoke(uninstaller, '', secondTestRoot)
      }
      for (const directory of ['app', 'runtime', 'desktop', 'base-previous']) {
        await checkpoint.rejects(stat(join(root, directory)), { code: 'ENOENT' })
      }
      if (scenario === 'replacement') {
        checkpoint.equal(await readFile(join(root, 'plugins', 'example', 'data', 'facts.json'), 'utf8'), 'preserved')
        checkpoint.equal(await readFile(join(root, 'logs', 'example', 'current.jsonl'), 'utf8'), 'preserved')
      }
      completed = true
    } catch (error) { failure = error; throw error } finally {
      const roots = [root, testRoot, secondTestRoot].map(value => `'${value.replaceAll("'", "''")}'`).join(',')
      const cleanup = await Promise.allSettled([
        systemPowerShell(`
$roots=@(${roots})
Get-ScheduledTask | Where-Object TaskName -in @(${taskNames.map(name => `'${name}'`).join(',')}) | ForEach-Object {
  $task=$_; $owned=@($task.Actions | Where-Object { $arguments=$_.Arguments; @($roots | Where-Object { $arguments.Contains($_) }).Count -gt 0 }).Count -gt 0
  if(!$owned){throw ('refusing to clean a task outside this scenario: '+$task.TaskName)}
  if($task.State -eq 'Running'){Stop-ScheduledTask -InputObject $task}
  Unregister-ScheduledTask -InputObject $task -Confirm:$false
}
Get-CimInstance Win32_Process | Where-Object {$_.ExecutablePath -and $_.ExecutablePath.StartsWith('${serviceWorkspace.replaceAll("'", "''")}\\',[StringComparison]::OrdinalIgnoreCase)} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
foreach($scope in @('CommonDesktopDirectory','DesktopDirectory')){
 foreach($name in @('iCode Teams.lnk','iCode Teams Test (a).lnk','iCode Teams Test (b).lnk')) {
  $desktop=[Environment]::GetFolderPath($scope)
  if(!$desktop){continue}
  $shortcut=Join-Path $desktop $name
  if(Test-Path -LiteralPath $shortcut){
    $arguments=(New-Object -ComObject WScript.Shell).CreateShortcut($shortcut).Arguments
    if($arguments -match '-EncodedCommand ([A-Za-z0-9+/=]+)$'){$arguments=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($Matches[1]))}
    if(@($roots | Where-Object {$arguments.Contains($_)}).Count -eq 0){throw ('refusing to clean another installation shortcut: '+$name)}
    Remove-Item -LiteralPath $shortcut -Force
  }
 }
}`, 30_000),
        new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() }),
      ])
      cleanup.push(...await Promise.allSettled(commandArtifacts.map(path => rm(path, { force: true }))))
      const cleanupErrors = cleanup.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
      if (completed && cleanupErrors.length === 0) {
        const removed = await Promise.allSettled([
          rm(serviceWorkspace, { recursive: true, maxRetries: 5, retryDelay: 200 }),
          rm(workspace, { recursive: true, maxRetries: 5, retryDelay: 200 }),
        ])
        cleanupErrors.push(...removed.flatMap(result => result.status === 'rejected' ? [result.reason] : []))
      } else console.error(`Windows install evidence retained at ${serviceWorkspace} and ${workspace}`)
      if (cleanupErrors.length) throw new AggregateError(failure === undefined ? cleanupErrors : [failure, ...cleanupErrors], 'Windows scenario cleanup failed')
    }
  })
}

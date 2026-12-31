// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { transactionFixtureSource } from '../../../support/applications/deployment/bootstrap-transaction.js'
// @ts-expect-error
import { waitForClientHealth } from '../../../../applications/deployment/acceptance/client-health.mjs'
import { currentInstallationOwner } from '../../../../../framework/tests/support/client/installation-owner.js'
import { installerTerminalDriver } from '../../../../../framework/tests/support/client/installer-terminal.js'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'

import { chmod, mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { windowsSystemRoot } from '../../../../../framework/shared/file-lock/file-lock.js'

if (process.platform !== 'win32') caseTest('POSIX bootstrap parses completely before installation starts', {
  category: 'unit', reason: 'Parses the whole shipped public entry, including cleanup and handoff, without downloading or installing anything.',
}, () => {
  const result = spawnSync('sh', ['-n', resolve('framework/client/installation/src/install.sh')], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(result.status, 0, result.stderr)
  const uninstallResult = spawnSync('sh', ['-n', resolve('framework/client/installation/src/uninstall.sh')], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(uninstallResult.status, 0, uninstallResult.stderr)
})

if (process.platform !== 'win32') caseTest('macOS bootstrap maps uname to the native install plan and rejects unsupported CPUs', {
  category: 'unit', reason: 'Runs the shipped platform selection in isolation on POSIX hosts, before any files or services change.',
}, async () => {
  const script = await readFile('framework/client/installation/src/install.sh', 'utf8')
  const end = script.indexOf('default_root=')
  assert.ok(end > script.indexOf('arch=$(uname -m)'))
  const select = (arch: string) => spawnSync('sh', ['-c', [
    'uname() { if [ "$1" = -s ]; then echo Darwin; else echo "$TEST_ARCH"; fi; }',
    script.slice(0, end), 'echo "$platform"',
  ].join('\n')], { encoding: 'utf8', env: { ...process.env, TEST_ARCH: arch } })
  for (const [arch, platform] of [['x86_64', 'darwin-x64'], ['arm64', 'darwin-arm64']]) {
    const result = select(arch)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), platform)
  }
  const unsupported = select('i386')
  assert.equal(unsupported.status, 2)
  assert.match(unsupported.stderr, /unsupported platform: Darwin-i386/)
})

caseTest('Windows bootstrap PowerShell scripts are pure ASCII without UTF-8 BOM for irm | iex compatibility', {
  category: 'unit',
  reason: 'Windows PowerShell 5.1 Invoke-RestMethod preserves UTF-8 BOM U+FEFF which causes syntax errors in iex and [scriptblock]::Create; shipping pure ASCII without BOM guarantees consistent parsing across all code pages and invocation modes.',
}, async () => {
  for (const scriptPath of ['framework/client/installation/src/install.ps1', 'framework/client/installation/src/uninstall.ps1']) {
    const bytes = await readFile(scriptPath)
    assert.equal(bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, false, `${scriptPath} must not start with UTF-8 BOM`)
    const nonAsciiIndex = bytes.findIndex(byte => byte >= 0x80)
    assert.equal(nonAsciiIndex, -1, `${scriptPath} must remain pure ASCII (found byte 0x${nonAsciiIndex >= 0 ? bytes[nonAsciiIndex]!.toString(16) : ''} at offset ${nonAsciiIndex})`)
  }
})

if (process.platform === 'win32') caseTest('Windows bootstrap parses completely before installation starts', {
  category: 'unit', reason: 'Uses the native PowerShell parser and UTF-8 string scriptblock compilation (matching irm | iex) on the entire shipped entry; a valid configuration fragment cannot hide a malformed outer try/catch, BOM failure or final handoff.',
}, () => {
  for (const scriptPath of ['framework/client/installation/src/install.ps1', 'framework/client/installation/src/uninstall.ps1']) {
    const file = resolve(scriptPath).replaceAll("'", "''")
    const result = spawnSync(join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe'), [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      `$tokens=$null; $errors=$null; [System.Management.Automation.Language.Parser]::ParseFile('${file}',[ref]$tokens,[ref]$errors) | Out-Null; if($errors.Count){$errors | ForEach-Object {[Console]::Error.WriteLine($_.ToString())}; exit 1}; [scriptblock]::Create([Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes('${file}'))) | Out-Null`,
    ], { encoding: 'utf8', windowsHide: true, timeout: 20_000 })
    assert.equal(result.status, 0, `${scriptPath}: ${result.stderr}`)
  }
})

if (process.platform !== 'win32') caseTest('cover bootstrap preserves unnamed installation ports and rejects an explicit conflicting port', {
  category: 'unit', reason: 'Executes the shipped POSIX input resolution with real saved configuration, stopping before downloads or native mutations; the container cover scenario checks the actual resulting Gateway.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-bootstrap-ports-'))
  try {
    await mkdir(join(root, 'state'))
    await writeFile(join(root, 'state/client.env'), 'ICODE_CORE_PORT=46831\nICODE_DAEMON_PORT=46832\nICODE_UI_PORT=56833\n')
    const source = await readFile('framework/client/installation/src/install.sh', 'utf8')
    const boundary = source.indexOf('trace_enabled=false')
    assert.ok(boundary > 0, 'stop before native setup and downloads')
    const prefix = source.slice(0, boundary).replace('command_dir=/usr/local/bin', 'command_dir="$HOME/.local/bin"')
    assert.ok(prefix.length > 100 && prefix.length < source.length)
    const home = join(root, 'home')
    await mkdir(home)
    const environment: NodeJS.ProcessEnv = { ...process.env, HOME: home }
    for (const name of ['ICODE_INSTALL_ROOT', 'ICODE_INSTALL_INSTANCE', 'ICODE_CORE_PORT', 'ICODE_DAEMON_PORT', 'ICODE_UI_PORT']) delete environment[name]
    const run = (env = environment) => spawnSync('sh', ['-s', '--', '--root', root, '--profile', 'test'], {
      input: prefix + '\nprintf "%s|%s|%s" "$core_port" "$daemon_port" "$ui_port"\n', encoding: 'utf8', env, timeout: 10_000,
    })
    const installed = run()
    assert.equal(installed.status, 0, installed.stderr)
    assert.equal(installed.stdout, '46831|46832|56833')
    const conflict = run({ ...environment, ICODE_UI_PORT: '57833' })
    assert.notEqual(conflict.status, 0)
    assert.match(conflict.stderr, /port differs from stored ownership/)
    assert.match(await readFile(join(root, 'state/client.env'), 'utf8'), /ICODE_UI_PORT=56833/)
    await writeFile(join(root, 'state/client.env'), 'ICODE_PROFILE=test\n')
    const legacy = run()
    assert.equal(legacy.status, 0, legacy.stderr)
    assert.equal(legacy.stdout, '46831|46832|46833')
    await writeFile(join(root, 'state/client.env'), 'ICODE_UI_PORT=\n')
    const invalid = run()
    assert.notEqual(invalid.status, 0)
    assert.match(invalid.stderr, /invalid installation port/)

  } finally { await rm(root, { recursive: true, force: true }) }
})

if (process.platform !== 'win32') caseTest('POSIX bootstrap confirms, edits and reuses the installation root from a terminal or unattended entry', {
  category: 'unit', reason: 'Exercises the piped public bootstrap through a real pseudo-terminal and headless processes before any download or service mutation.',
}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'teams-bootstrap-directory-')))
  try {
    const source = await readFile('framework/client/installation/src/install.sh', 'utf8')
    const boundary = source.indexOf('trace_enabled=false')
    assert.ok(boundary > 0)
    const script = join(home, 'install.sh')
    await writeFile(script, source.slice(0, boundary).replace('command_dir=/usr/local/bin', 'command_dir="$HOME/.local/bin"') + '\nprintf "selected=<%s>\\n" "$root"\n')
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home }
    for (const key of ['CI', 'ICODE_INSTALL_ROOT', 'ICODE_INSTALL_INSTANCE', 'ICODE_CORE_PORT', 'ICODE_DAEMON_PORT', 'ICODE_UI_PORT']) delete env[key]
    const run = (...args: string[]) => spawnSync('sh', [script, ...args], { env, encoding: 'utf8', timeout: 5000 })
    const defaultRoot = join(home, '.icode-teams')
    const customRoot = join(home, '团队 目录 "引用" \\ literal')
    const pty = (answers: string[], ...args: string[]) => spawnSync('python3',
      ['-c', installerTerminalDriver, script, JSON.stringify(answers), '5', ...args], { env, encoding: 'utf8', timeout: 8000 })
    const cancelled = pty(['Q'])
    assert.equal(cancelled.status, 0, cancelled.stderr + cancelled.stdout)
    assert.match(cancelled.stdout, /Installation cancelled/)
    await assert.rejects(stat(defaultRoot), { code: 'ENOENT' })
    const changed = pty(['M', customRoot, ''])
    assert.equal(changed.status, 0, changed.stderr + changed.stdout)
    assert.ok(changed.stdout.includes(`selected=<${customRoot}>`))
    await assert.rejects(stat(defaultRoot), { code: 'ENOENT' })
    const headless = run()
    assert.equal(headless.status, 0, headless.stderr)
    assert.equal(headless.stdout.trimEnd(), `selected=<${defaultRoot}>`)
    const optedOut = pty([], '--non-interactive')
    assert.equal(optedOut.status, 0, optedOut.stderr + optedOut.stdout)
    assert.doesNotMatch(optedOut.stdout, /\[Enter\]/)

    await mkdir(join(customRoot, 'state'))
    await mkdir(join(home, '.local/bin'), { recursive: true })
    await writeFile(join(customRoot, 'state/client-management.json'), JSON.stringify({ schemaVersion: 1, root: customRoot, profile: 'prod' }, null, 2))
    const marker = Buffer.from(JSON.stringify({ root: customRoot, profile: 'prod' })).toString('base64')
    await writeFile(join(home, '.local/bin/icode-teams'), `#!/bin/sh\n# icode-teams-management:${marker}\nexit 99\n`)
    const reinstall = run('--non-interactive')
    assert.equal(reinstall.status, 0, reinstall.stderr)
    assert.equal(reinstall.stdout.trimEnd(), `selected=<${customRoot}>`)
    const confirmReinstall = pty([''])
    assert.equal(confirmReinstall.status, 0, confirmReinstall.stderr + confirmReinstall.stdout)
    assert.match(confirmReinstall.stdout, /\[Enter\] Reinstall/)
    assert.doesNotMatch(confirmReinstall.stdout, /Change directory/)
    const different = join(home, 'different')
    const conflict = run('--root', different)
    assert.equal(conflict.status, 2, conflict.stderr)
    assert.ok(conflict.stderr.includes(`already installed at ${customRoot}`))
    await assert.rejects(stat(different), { code: 'ENOENT' })
  } finally { await rm(home, { recursive: true, force: true }) }
})

if (process.platform === 'win32') caseTest('Windows cover bootstrap preserves unnamed installation ports and rejects an explicit conflicting port', {
  category: 'unit', reason: 'Executes the shipped Windows configuration boundary with the actual PowerShell runtime and isolated files, before elevation, downloads or task registration.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-bootstrap-ports-'))
  try {
    await mkdir(join(root, 'state'))
    await writeFile(join(root, 'state/client.env'), 'ICODE_CORE_PORT=46831\nICODE_DAEMON_PORT=46832\nICODE_UI_PORT=56833\n')
    const source = await readFile('framework/client/installation/src/install.ps1', 'utf8')
    const start = source.indexOf('if (Test-Path -LiteralPath "$Root\\state\\client.env"'), end = source.indexOf('New-Item -ItemType Directory -Force -Path "$Root\\state"')
    assert.ok(start > 0 && end > start, 'execute only saved configuration resolution')
    const literal = (value: string) => `'${value.replaceAll("'", "''")}'`
    const run = (requested = 0) => spawnSync(join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe'), [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='Stop'; $Root=${literal(root)}; $Instance=''; $ProfileSuffix=' Test'; $RequestedPorts=@(0,0,${requested}); $CorePort=46831; $DaemonPort=46832; $UiPort=46833; `
        + source.slice(start, end) + '; @{core=$CorePort; daemon=$DaemonPort; ui=$UiPort} | ConvertTo-Json -Compress',
    ], { encoding: 'utf8', windowsHide: true, timeout: 20_000 })
    const installed = run()
    assert.equal(installed.status, 0, installed.stderr)
    assert.deepEqual(JSON.parse(installed.stdout), { core: 46831, daemon: 46832, ui: 56833 })
    const conflict = run(57833)
    assert.notEqual(conflict.status, 0)
    assert.match(conflict.stderr, /port differs from stored ownership/)
    assert.match(await readFile(join(root, 'state/client.env'), 'utf8'), /ICODE_UI_PORT=56833/)
    await writeFile(join(root, 'state/client.env'), 'ICODE_PROFILE=test\n')
    const legacy = run()
    assert.equal(legacy.status, 0, legacy.stderr)
    assert.deepEqual(JSON.parse(legacy.stdout), { core: 46831, daemon: 46832, ui: 46833 })
    await writeFile(join(root, 'state/client.env'), 'ICODE_UI_PORT=\n')
    const invalid = run()
    assert.notEqual(invalid.status, 0)
    assert.match(invalid.stderr, /invalid installation port/)

  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('installer scripts preserve platform safety and launch contracts', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const windowsInstaller = await readFile(join(import.meta.dirname, '../../../../../framework/client/installation/src/install.ps1'), 'utf8')
  const posixInstaller = await readFile(join(import.meta.dirname, '../../../../../framework/client/installation/src/install.sh'), 'utf8')
  const resources = await readFile('framework/client/installation/src/full-installation-assets.ts', 'utf8')
  assert.match(resources, /Register-ScheduledTask/)
  assert.match(windowsInstaller, /client-install\.js.* full /)
  assert.doesNotMatch(windowsInstaller, /(?:Stop-ScheduledTask|Unregister-ScheduledTask)[^\n]+ErrorAction SilentlyContinue/)
  assert.doesNotMatch(await readFile(join(import.meta.dirname, '../../../../../framework/client/installation/src/install.ps1'), 'utf8'), /electron\.zip/)
  assert.doesNotMatch(await readFile(join(import.meta.dirname, '../../../../../framework/client/installation/src/install.ps1'), 'utf8'), /Remove-Item[^\n]+Root\\state\\(?:components|platform|updates|runners)/)
  const elevation = windowsInstaller.slice(windowsInstaller.indexOf('function Invoke-WindowsInstallElevation('), windowsInstaller.indexOf('\n$Unattended = '))
  assert.ok(elevation.includes('GetTempPath'), 'only the pre-elevation source handoff needs the user temporary directory')
  assert.doesNotMatch(windowsInstaller.replace(elevation, ''), /GetTempPath/, 'installation transport and state remain inside the bound root')
  assert.doesNotMatch(windowsInstaller, /Get-FileHash/)
  assert.match(windowsInstaller, /Security\.Cryptography\.SHA256[\s\S]+ComputeHash/)
  assert.doesNotMatch(windowsInstaller, /Expand-Archive/)
  assert.match(windowsInstaller, /IO\.Compression\.ZipFile[\s\S]+ExtractToDirectory/)
  assert.match(windowsInstaller, /Join-Path \$Root "\.base-download-/)
  assert.doesNotMatch(posixInstaller, /rm -rf[^\n]+root\/state\/(?:components|platform|updates|runners)/)
  assert.match(posixInstaller, /mktemp -d "\$root\/icode-base-download\.XXXXXX"/)
  assert.match(posixInstaller, /linux-x64:app\.tar\.gz\|linux-arm64:app\.tar\.gz\) app_format=tar/)
  assert.match(posixInstaller, /else unzip -q "\$tmp\/\$app_archive"/, 'ZIP extraction is only used for the ZIP transport')
  assert.match(posixInstaller, /client-management\.json" \]; then service_manager=node/, 'fresh Linux installations select the bundled supervisor')
  assert.match(await readFile(join(import.meta.dirname, '../../../../../framework/client/installation/src/windows-desktop.ps1'), 'utf8'), /client-desktop\.js/)
  assert.doesNotMatch(await readFile(join(import.meta.dirname, '../../../../../framework/client/installation/src/windows-desktop.ps1'), 'utf8'), /windows-start\.ps1/)
})

caseTest('Windows installer entry binds elevation to the desktop user and verifies the original script before executing it', {
  category: 'unit', reason: 'Static guard complements native Windows handoff tests; public entry must retain desktop identity, source integrity and cleanup before the existing installation transaction.',
}, async () => {
  const source = await readFile('framework/client/installation/src/install.ps1', 'utf8')
  const boundary = source.indexOf('Import-Module (Join-Path $PSHOME')
  assert.ok(boundary > 0)
  const bootstrap = source.slice(0, boundary)
  assert.match(bootstrap, /GetShellWindow[\s\S]+desktop.SessionId != current.SessionId[\s\S]+OpenProcessToken\(process,0x8,out token\)/)
  assert.match(bootstrap, /\$DesktopSid -cne \$CallerSid/)
  assert.match(bootstrap, /\$Tree = \$MyInvocation.MyCommand.ScriptBlock.Ast[\s\S]+while \(\$Tree.Parent\)/)
  assert.match(bootstrap, /\$Identity.User.Value -cne \$Entry.sid[\s\S]+\$Digest -cne \$Entry.digest[\s\S]+scriptblock\]::Create/)
  assert.match(bootstrap, /FileAccess\]::Read,\[IO.FileShare\]::Read/)
  assert.match(bootstrap, /Start-Process[^\n]+-Verb RunAs -Wait -PassThru/)
  assert.match(bootstrap, /\$Child.ExitCode -ne 0/)
  assert.match(bootstrap, /foreach \(\$Path in @\(\$EntryPath,\$ResultPath,\(\$ResultPath\+'\.pending'\)\)\)/)
  assert.doesNotMatch(bootstrap, /Invoke-WebRequest|Invoke-RestMethod|SilentlyContinue|New-Item/)
})

caseTest('Windows installer and native fixture select ACL commands from their actual PowerShell runtime', {
  category: 'unit', reason: 'A real pwsh7 to Node to Windows PowerShell 5.1 native run inherited the incompatible Security module; every ACL command must use the current runtime standard module without changing module search paths or suppressing owner checks.',
}, async () => {
  const installer = await readFile('framework/client/installation/src/install.ps1', 'utf8')
  const fixture = await readFile('framework/tests/support/client/windows-client-install-scenario.ts', 'utf8')
  const importCommand = "Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1') -ErrorAction Stop"
  assert.ok(installer.includes(importCommand))
  assert.match(fixture, /function systemPowerShell\(script: string, timeout = 120_000, signal\?: AbortSignal\)/)
  assert.ok(fixture.includes(importCommand.replaceAll('\\', '\\\\')), 'the TypeScript template must pass literal Windows separators to its PowerShell child')
  const utilityCommand = importCommand.replaceAll('Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Utility')
  assert.ok(fixture.includes(utilityCommand.replaceAll('\\', '\\\\')), 'file hashing must use the actual child runtime Utility module alongside its ACL module')
  assert.match(fixture, /return ownedPowerShell\(`Import-Module[\s\S]+\$\{script\}`, timeout, signal\)/)
  assert.equal(fixture.match(/ownedPowerShell\(/g)?.length, 1, 'all native fixture commands retain the owned process wrapper and its runtime module selection')
  assert.match(fixture, /const ps = systemPowerShell/)
  assert.match(fixture, /const ps = \(script: string, timeout = 120_000\) => systemPowerShell\(script, timeout, t.signal\)/)
  for (const source of [installer, fixture]) {
    assert.doesNotMatch(source, /\$env:PSModulePath\s*=/)
    assert.doesNotMatch(source, /Import-Module[^\n]+(?:SilentlyContinue|catch)/)
  }
})


caseTest('bootstrap delegates mutation and recovery to one verified Installer on both platforms', { category: 'unit', reason: 'Checks the shipped public bootstrap boundary; program rollback and business preservation are exercised by Installer and container tests.' }, async () => {
  for (const name of ['install.sh', 'install.ps1']) {
    const source = await readFile('framework/client/installation/src/' + name, 'utf8')
    assert.match(source, /client-install\.js[^\n]+ full /)
    assert.doesNotMatch(source, /base-install\.pending|base-install\.lock|Restore-Data|restore_data|rollback-verify|Move-Item[^\n]+Candidate\\state/)
  }
  const assets = await readFile('framework/client/installation/src/full-installation-assets.ts', 'utf8')
  assert.match(assets, /task belongs to another installation/)
  assert.match(assets, /shortcut belongs to another installation/)
  assert.match(assets, /installer identity differs from target SID/)
  assert.match(assets, /Flush\(\$true\)/)
  assert.match(assets, /SetSecurityDescriptorSddlForm/)
  assert.doesNotMatch(assets, /icacls[^\n]+\/reset|icacls[^\n]+\/T/)
})

if (process.platform === 'win32') caseTest('Windows bootstrap preserves the complete binding through native Installer arguments', {
  category: 'unit', reason: 'Runs the shipped binding construction and handoff in Windows PowerShell 5.1 against the actual bundled CLI; verifies saved task/command paths, identity fences, quotes, Unicode and explicit SYSTEM migration while replacing only program mutation.',
}, async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'teams-binding-'))
  const root = join(temporary, '原安装 & root'), transport = join(temporary, '下载 & transport'), output = join(temporary, 'observed.json')
  const owner = await currentInstallationOwner()
  try {
    const { build } = await import('esbuild')
    await mkdir(join(transport, 'app/dist/deploy'), { recursive: true })
    await writeFile(join(transport, 'package.json'), '{"type":"module"}')
    await build({ entryPoints: ['framework/client/installation/src/client-install-cli.ts'], outfile: join(transport, 'app/dist/deploy/client-install.js'),
      bundle: true, platform: 'node', format: 'esm', target: 'node22',
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
      plugins: [{ name: 'record-installer-boundary', setup(builder) {
        builder.onLoad({ filter: /[/\\]updates[/\\]src[/\\]installation\.ts$/ }, () => ({ loader: 'js', contents:
          "import {writeFile} from 'node:fs/promises'; export class ClientInstaller {constructor(root){this.root=root} async bootstrap(plan,server,runtime,binding,migrate){await writeFile(process.env.ICODE_TEST_BINDING_OUTPUT,JSON.stringify({root:this.root,plan,server,runtime,binding,migrate}))}}" }))
      } }],
    })
    const source = await readFile('framework/client/installation/src/install.ps1', 'utf8')
    const nameStart = source.indexOf('function Get-WindowsInstallCommandName'), nameEnd = source.indexOf('function Read-WindowsManagedRoot', nameStart)
    const bindingStart = source.indexOf('$PreviousBinding = Read-WindowsInstallBinding'), bindingEnd = source.indexOf('$env:ICODE_CORE_PORT=', bindingStart)
    const handoffStart = source.indexOf('  $BindingArgument='), handoffEnd = source.indexOf('  if($LASTEXITCODE -ne 0)', handoffStart)
    assert.ok(nameStart > 0 && nameEnd > nameStart && bindingStart > 0 && bindingEnd > bindingStart && handoffStart > 0 && handoffEnd > handoffStart)
    const literal = (value: string) => `'${value.replaceAll("'", "''")}'`
    const invokeBinding = async (instance = 'roundtrip') => {
      await rm(output, { force: true })
      const script = `$ErrorActionPreference='Stop'; $Root=${literal(root)}; $Profile='test'; $ServerUrl='https://control.example.test'; $Instance=${literal(instance)}; $TargetUserSid=${literal(owner)}; `
        + source.slice(nameStart, nameEnd)
        + source.slice(bindingStart, bindingEnd)
        + `; $Temp=${literal(transport)}; $Transport=@{RuntimeRoot=@{FullName=${literal(join(process.execPath, '..'))}}}; function Start-InstallProgress {} `
        + source.slice(handoffStart, handoffEnd) + '; if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}'
      return spawnSync(join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', windowsHide: true, timeout: 30_000, env: { ...process.env, ICODE_TEST_BINDING_OUTPUT: output },
      })
    }
    const fresh = await invokeBinding()
    assert.equal(fresh.status, 0, fresh.stderr)
    const observed = JSON.parse(await readFile(output, 'utf8'))
    assert.equal(observed.root, root)
    assert.equal(observed.server, 'https://control.example.test')
    assert.equal(observed.plan, join(transport, 'install-plan.json'))
    assert.equal(observed.runtime, join(process.execPath, '..'))
    assert.deepEqual(observed.binding, { schemaVersion: 1, root, profile: 'test', platform: 'win32', scope: 'user', owner,
      serviceDirectory: join(process.env.ProgramData!, 'iCodeTeamsCommands'), commandPath: join(process.env.ProgramData!, 'iCodeTeamsCommands/icode-teams-test-roundtrip.cmd'), instance: 'roundtrip' })
    const metadata = join(root, 'state/client-management.json')
    await mkdir(join(root, 'state'), { recursive: true })
    const saved = { schemaVersion: 1, root, profile: 'test', platform: 'win32', scope: 'user', owner,
      serviceDirectory: '\\', commandPath: join(temporary, '原命令 & commands/icode-teams-test-roundtrip.cmd'), instance: 'roundtrip' }
    await writeFile(metadata, JSON.stringify({ ...saved, scope: 'system', owner: 'SYSTEM' }))
    const rejected = await invokeBinding()
    assert.notEqual(rejected.status, 0)
    assert.match(rejected.stderr, /legacy Windows SYSTEM installation is unsupported/)
    await assert.rejects(readFile(output), { code: 'ENOENT' })
    await writeFile(metadata, JSON.stringify(saved))
    const result = await invokeBinding()
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(await readFile(output, 'utf8')).binding, saved, 'saved paths must reach the Installer unchanged')
    const main = { ...saved, instance: 'main', commandPath: join(temporary, '原命令 & commands/icode-teams-test-main.cmd') }
    await writeFile(metadata, JSON.stringify(main))
    const renamed = await invokeBinding('main')
    assert.equal(renamed.status, 0, renamed.stderr)
    assert.deepEqual(JSON.parse(await readFile(output, 'utf8')).binding, { ...main, commandPath: join(temporary, '原命令 & commands/icode-teams-main.cmd') })
    for (const changed of [{ owner: 'S-1-5-21-1-2-3-1001' }, { instance: 'another' }, { root: temporary }, { serviceDirectory: 'relative' }]) {
      const bytes = JSON.stringify({ ...saved, ...changed })
      await writeFile(metadata, bytes)
      const result = await invokeBinding()
      assert.notEqual(result.status, 0, 'invalid saved binding must fail before handoff')
      assert.equal(await readFile(metadata, 'utf8'), bytes)
      await assert.rejects(readFile(output), { code: 'ENOENT' })
    }
  } finally { await rm(temporary, { recursive: true, force: true }) }
})

if (process.platform !== 'win32') caseTest('POSIX bootstrap diagnoses dangling launchers explicitly and requires interactive confirmation to clean them', {
  category: 'unit', reason: 'Exercises real read_managed_root against deleted roots, missing bindings, unreadable state directories and symlinks in both headless and PTY modes without downloads.',
}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'teams-dangling-launcher-')))
  try {
    const source = await readFile('framework/client/installation/src/install.sh', 'utf8')
    const boundary = source.indexOf('trace_enabled=false')
    assert.ok(boundary > 0)
    const script = join(home, 'install.sh')
    await writeFile(script, source.slice(0, boundary).replace('command_dir=/usr/local/bin', 'command_dir="$HOME/.local/bin"') + '\nprintf "selected=<%s>\\n" "$root"\n')
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home }
    for (const key of ['CI', 'ICODE_INSTALL_ROOT', 'ICODE_INSTALL_INSTANCE', 'ICODE_CORE_PORT', 'ICODE_DAEMON_PORT', 'ICODE_UI_PORT']) delete env[key]
    const launcherDir = join(home, '.local/bin')
    const launcher = join(launcherDir, 'icode-teams')
    await mkdir(launcherDir, { recursive: true })
    const deletedRoot = join(home, 'deleted-teams-root')
    const marker = Buffer.from(JSON.stringify({ root: deletedRoot, profile: 'prod' })).toString('base64')
    const launcherText = `#!/bin/sh\n# icode-teams-management:${marker}\nexit 99\n`
    await writeFile(launcher, launcherText)

    const headless = spawnSync('sh', [script, '--non-interactive'], { env, encoding: 'utf8', timeout: 5000 })
    assert.equal(headless.status, 2, headless.stderr)
    assert.ok(headless.stderr.includes(launcher), 'error must identify the dangling launcher path')
    assert.ok(headless.stderr.includes(deletedRoot), 'error must identify the deleted installation root')
    assert.match(headless.stderr, /dangling client launcher/)
    assert.match(headless.stderr, /uninstall\.sh --root/)
    assert.equal(await readFile(launcher, 'utf8'), launcherText)

    const declined = spawnSync('python3', ['-c', installerTerminalDriver, script, JSON.stringify(['Q']), '5'], { env, encoding: 'utf8', timeout: 8000 })
    assert.equal(declined.status, 2, declined.stderr + declined.stdout)
    assert.match(declined.stdout, /Detected dangling client launcher/)
    assert.equal(await readFile(launcher, 'utf8'), launcherText)

    const cleaned = spawnSync('python3', ['-c', installerTerminalDriver, script, JSON.stringify(['C', '']), '5'], { env, encoding: 'utf8', timeout: 8000 })
    assert.equal(cleaned.status, 0, cleaned.stderr + cleaned.stdout)
    assert.match(cleaned.stdout, /Removed stale launcher/)
    assert.ok(cleaned.stdout.includes(`selected=<${join(home, '.icode-teams')}>`))
    await assert.rejects(stat(launcher), { code: 'ENOENT' })

    await mkdir(join(deletedRoot, 'state'), { recursive: true })
    await writeFile(join(home, 'external.json'), '{}')
    await symlink(join(home, 'external.json'), join(deletedRoot, 'state/client-management.json'))
    await writeFile(launcher, launcherText)
    const symlinkRejected = spawnSync('sh', [script, '--non-interactive'], { env, encoding: 'utf8', timeout: 5000 })
    assert.equal(symlinkRejected.status, 2)
    assert.doesNotMatch(symlinkRejected.stderr, /dangling client launcher/)
    assert.match(symlinkRejected.stderr, /invalid stored installation binding/)

    if (process.getuid?.() !== 0) {
      await rm(join(deletedRoot, 'state/client-management.json'))
      await chmod(join(deletedRoot, 'state'), 0o000)
      try {
        const denied = spawnSync('sh', [script, '--non-interactive'], { env, encoding: 'utf8', timeout: 5000 })
        assert.equal(denied.status, 2)
        assert.doesNotMatch(denied.stderr, /dangling client launcher/)
        assert.match(denied.stderr, /permission denied/)
      } finally {
        await chmod(join(deletedRoot, 'state'), 0o700)
      }
    }
  } finally { await rm(home, { recursive: true, force: true }) }
})

if (process.platform !== 'win32') caseTest('POSIX fresh install fails fast before download when a target port is already listening', {
  category: 'unit', reason: 'Exercises the real check_fresh_install_ports preflight in install.sh against a live loopback TCP listener without contacting any Control server.',
}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'teams-port-preflight-')))
  const occupied = createServer()
  try {
    await new Promise<void>(resolveReady => occupied.listen(0, '127.0.0.1', resolveReady))
    const busyPort = (occupied.address() as { port: number }).port
    const probe1 = createServer(), probe2 = createServer()
    await new Promise<void>(r => probe1.listen(0, '127.0.0.1', r))
    await new Promise<void>(r => probe2.listen(0, '127.0.0.1', r))
    const freePort1 = (probe1.address() as { port: number }).port
    const freePort2 = (probe2.address() as { port: number }).port
    await new Promise<void>(r => probe1.close(() => r()))
    await new Promise<void>(r => probe2.close(() => r()))

    const root = join(home, 'fresh-root')
    const env: NodeJS.ProcessEnv = {
      ...process.env, HOME: home,
      ICODE_CORE_PORT: String(busyPort), ICODE_DAEMON_PORT: String(freePort1), ICODE_UI_PORT: String(freePort2),
    }
    const result = spawnSync('sh', [resolve('framework/client/installation/src/install.sh'), '--root', root, '--profile', 'test', '--instance', 'preflight', '--server', 'http://127.0.0.1:1', '--non-interactive'], {
      env, encoding: 'utf8', timeout: 10_000,
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, new RegExp(`fresh installation target ports are already in use:.*core:${busyPort}`))
    await assert.rejects(stat(join(root, 'installation')), { code: 'ENOENT' })
  } finally {
    await new Promise<void>(r => occupied.close(() => r()))
    await rm(home, { recursive: true, force: true })
  }
})

caseTest('Windows install and uninstall scripts enforce zero registry writes, Start Menu shortcuts, dangling diagnostics, long-path deletion and ownership-verified force cleanup', {
  category: 'unit', reason: 'Static contract check complementing Windows native tests so Linux PR checks guard zero-registry Windows installation and resilience features against regressions.',
}, async () => {
  const install = await readFile('framework/client/installation/src/install.ps1', 'utf8')
  const uninstall = await readFile('framework/client/installation/src/uninstall.ps1', 'utf8')
  const fullAssets = await readFile('framework/client/installation/src/full-installation-assets.ts', 'utf8')
  const icodeCommandEnv = await readFile('business/domain/agent-adapter-icode/src/client/command-environment.ts', 'utf8')
  assert.match(install, /dangling client launcher/)
  assert.match(install, /Format-WindowsShortcutDetail/)
  assert.match(install, /Assert-WindowsFreshInstallPortsFree/)
  assert.match(install, /ConvertTo-WindowsExtendedPath[\s\S]+\\\\\?\\[\s\S]+Remove-WindowsPathSafe/)
  assert.match(install, /Microsoft\\WindowsApps/)
  assert.match(install, /Test-WindowsAppsCommandDirectory/)
  assert.match(install, /\[char\]0x5378 \+ \[char\]0x8F7D \+ ' iCode Teams\.lnk'/)
  assert.doesNotMatch(install, /Register-WindowsUninstallEntry|Add-WindowsInstallUserPath|ICodeInstallUserEnvironment|CreateSubKey|SetValue|SetEnvironmentVariable|SendMessageTimeout/)
  assert.doesNotMatch(fullAssets, /SetEnvironmentVariable\('Path'/)
  assert.match(fullAssets, /isWindowsAppsDirectory/)
  assert.doesNotMatch(icodeCommandEnv, /SetEnvironmentVariable\('Path'/)
  assert.match(icodeCommandEnv, /\$ErrorActionPreference='Stop'[\s\S]+if\(-not \$\? -and \$null -eq \$LASTEXITCODE\)\{exit 1\}/)
  assert.match(uninstall, /\[switch\]\$Force[\s\S]+\[switch\]\$Detached[\s\S]+\[switch\]\$NonInteractive/)
  assert.match(uninstall, /Confirm uninstall/)
  assert.match(uninstall, /Microsoft\\WindowsApps/)
  assert.match(uninstall, /\[char\]0x5378 \+ \[char\]0x8F7D \+ ' iCode Teams\.lnk'/)
  assert.match(uninstall, /Test-WindowsCommandLineMatchesRoot[\s\S]+EscapedJson/)
  assert.match(uninstall, /Get-WindowsAncestorPids/)
  assert.match(uninstall, /Stop-WindowsOwnedProcessTreeForce[\s\S]+GetOwnerSid/)
  assert.match(uninstall, /ConvertTo-WindowsExtendedPath[\s\S]+\\\\\?\\[\s\S]+Remove-WindowsPathSafe[\s\S]+PathTooLongException[\s\S]+DirectoryNotFoundException/)
  assert.match(uninstall, /Remove-WindowsUninstallRegistryEntry/)
})

if (process.platform === 'win32') caseTest('Windows uninstall handles long paths (>260 chars), auto-detach purge and force cleanup without harming sibling installations', {
  category: 'unit', reason: 'Runs actual Windows PowerShell 5.1 uninstall.ps1 against deep MAX_PATH-exceeding trees, in-root purge auto-detach and damaged installations with sibling launchers.',
}, async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'icode-win-uninstall-robust-')))
  const root = join(workspace, 'iCodeTeams')
  const sibling = join(workspace, 'iCodeTeamsTest')
  const powershell = join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe')
  try {
    await mkdir(join(root, 'state'), { recursive: true })
    await mkdir(join(root, 'chrys'), { recursive: true })
    await writeFile(join(root, 'chrys/keep.txt'), 'keep')
    await mkdir(join(sibling, 'state'), { recursive: true })
    await writeFile(join(sibling, 'state/keep.txt'), 'sibling-intact')
    const deepDir = join(root, 'installation', 'transactions', 'a'.repeat(64), 'candidate', 'state', 'platform-artifacts', 'client-installer', 'b'.repeat(64), 'deploy', 'darwin-arm64', 'ProcessRunner.app', 'Contents', 'MacOS')
    await mkdir(deepDir, { recursive: true })
    await writeFile(join(deepDir, 'process-runner'), 'binary')
    assert.ok(join(deepDir, 'process-runner').length > 260)

    const installedScript = join(root, 'uninstall.ps1')
    await writeFile(installedScript, await readFile('framework/client/installation/src/uninstall.ps1', 'utf8'))

    const defaultFailed = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installedScript, '-Root', root, '-Profile', 'prod', '-Purge'], {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30_000,
    })
    assert.notEqual(defaultFailed.status, 0)
    assert.match(defaultFailed.stderr, /installation is incomplete or damaged[\s\S]*-Force/)

    const forced = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installedScript, '-Root', root, '-Profile', 'prod', '-Purge', '-Force'], {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000,
    })
    assert.equal(forced.status, 0, forced.stderr + forced.stdout)
    assert.match(forced.stdout, /force-uninstalled.*Chrys retained/)
    assert.equal(await readFile(join(root, 'chrys/keep.txt'), 'utf8'), 'keep')
    await assert.rejects(stat(join(root, 'installation')), { code: 'ENOENT' })
    await assert.rejects(stat(installedScript), { code: 'ENOENT' })
    assert.equal(await readFile(join(sibling, 'state/keep.txt'), 'utf8'), 'sibling-intact')
  } finally { await rm(workspace, { recursive: true, force: true, maxRetries: 5 }) }
})

caseTest('bootstrap service fixtures generate user units under the isolated home', {
  category: 'harness', reason: 'Exercise the generated subprocess entry and verify its service paths without installing a service.',
}, async () => {
  const home = await mkdtemp(join(tmpdir(), 'bootstrap-home-'))
  try {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      transactionFixtureSource('services'), 'fixture', join(home, 'client'), 'Linux'], {
      env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 10_000,
    })
    assert.equal(result.status, 0, result.stderr)
    for (const service of ['daemon', 'gateway']) {
      const unit = await readFile(join(home, '.config/systemd/user', 'icode-teams-' + service + '.service'), 'utf8')
      assert.match(unit, /ExecStart=/)
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

caseTest('bootstrap readiness rejects critical Core components even when client status is healthy', {
  category: 'unit', reason: 'The local status alone cannot prove the installation is ready.',
}, async () => {
  await assert.rejects(waitForClientHealth('icode', {
    corePort: 45831, credential: 'test',
    run: () => JSON.stringify({ healthy: true }),
    request: async () => Response.json({ components: [{ id: 'client-core', installation: { enabled: true }, health: 'critical' }] }),
  }), /critical component/)
})

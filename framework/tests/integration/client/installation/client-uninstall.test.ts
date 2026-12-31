// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { processTrace } from '../../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { createServer } from 'node:http'; import { closeTestServer } from '../../../../../engineering/testing/http-server.js'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'

import { startDaemon } from '../../../../client/daemon/src/runtime.js'
import { clientPlatformFiles, clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { stagePlatformComponent, writePlatformInventory, activePlatformComponent } from '../../../../client/installation/src/platform-component-store.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { acquireManagementLock } from '../../../../client/installation/src/management/lock.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'

async function assetSnapshot(root: string, assert: Assertions = checkpoint) {
  const entries = await readdir(root, { recursive: true })
  const journals = entries.filter(name => /^logs\/operations\/(?:[a-f0-9]{32}|management-[a-f0-9-]{36})\.ndjson$/.test(name))
  for (const name of journals) {
    const records = (await readFile(join(root, name), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(records[0].name, 'operation.started')
    const span = records.at(-1)
    assert.equal(span?.kind, 'span')
    if (name.startsWith('logs/operations/management-')) {
      assert.match(span.name, /^client\.management\.lock\.(acquire|release)$/)
      assert.equal(span.status, 'ok')
      assert.equal(records.at(-2)?.name, 'operation.completed')
      assert.ok(records.every(record => record.operationId === span.operationId))
    } else {
      assert.equal(records.at(-2)?.name, 'operation.failed')
      assert.equal(span.status, 'error')
      assert.ok(records.every(record => record.operationId === name.slice('logs/operations/'.length, -7)))
    }
  }
  return entries.filter(name => name !== 'logs/operations' && !journals.includes(name)).sort()
}

flowTest('client uninstall is launched only through the authenticated Daemon API', { category: 'business' }, async flow => {
  const traceId = randomBytes(16).toString('hex'), parentSpanId = randomBytes(8).toString('hex')
  const records: TelemetryRecord[] = []
  const operation = flow.operation({
    name: 'daemon.http.request', componentId: 'client-daemon', terminal: 'ok', read: () => records.filter(record => record.traceId === traceId),
    operationId: () => records.find(record => record.kind === 'span' && record.name === 'daemon.http.request' && record.traceId === traceId)?.operationId,
    parent: () => ({ traceId, spanId: parentSpanId }),
    checkpoints: { uninstall: { event: 'http.request.result', attributes: { 'http.request.method': 'POST', 'url.path': '/api/operations/uninstall', 'http.response.status_code': 202, outcome: 'ok' } } },
  })
  await operation.checkpoint('uninstall', async (assert: Assertions) => {
    const windows = await readFile('framework/client/installation/src/uninstall.ps1', 'utf8')
    assert.match(windows, /\[switch\]\$Purge[\s\S]+try \{ Start-UninstallTrace; \$UninstallTraceAvailable=\$true \} catch \{ Write-Warning 'optional uninstall Trace could not be started' \}/)
    assert.match(windows, /if \(\$Purge\) \{[\s\S]+client\.uninstall\.purge\.started[\s\S]+Where-Object \{ \$_\.Name -notin @\('chrys','client-management\.lock'\) \}[\s\S]+\$ManagementLockHandle\.Dispose\(\)[\s\S]+if \(\$Purge\) \{\s+Remove-Item -LiteralPath \$ManagementLock -Force/)
    assert.doesNotMatch(windows, /Complete-UninstallTrace 0[\s\S]+Remove-Item -LiteralPath \$FullRoot/)
    assert.match(windows, /if \(!\$Purge -or \$UninstallFailure\) \{ Complete-UninstallTrace/)
    assert.match(windows, /@\('app', 'runtime', 'electron', 'desktop', 'base-previous'\)/)
    assert.match(windows, /@\('Client','Core','UI','Daemon','Web Gateway'\)[\s\S]+iCode Teams\$ProfileSuffix/)
    const root = await mkdtemp(join(tmpdir(), 'icode-uninstall-'))
    const deploy = join(root, 'app', 'dist', 'deploy')
    await mkdir(deploy, { recursive: true })
    const marker = join(root, 'uninstall-started')
    const name = process.platform === 'win32' ? 'uninstall.ps1' : 'uninstall.sh'
    const script = process.platform === 'win32'
      ? `param([string]$Root)\n[System.IO.File]::WriteAllText('${marker.replaceAll("'", "''")}.pin', $env:ICODE_INSTALLER_SHA256)\n[System.IO.File]::WriteAllText('${marker.replaceAll("'", "''")}', 'started')\n`
      : `#!/bin/sh\nprintf '%s' "$ICODE_INSTALLER_SHA256" > '${marker.replaceAll("'", "'\\''")}.pin'\nprintf started > '${marker.replaceAll("'", "'\\''")}'\n`
    await writeFile(join(deploy, name), 'old full-package script must not execute')
    const references = []
    for (const componentId of clientPlatformIds) {
      const files = Object.fromEntries(clientPlatformFiles[componentId].map(file => [file, Buffer.from(file === 'deploy/' + name ? script : 'export {};').toString('base64')]))
      const bytes = Buffer.from(JSON.stringify({ componentId, version: '2.0.0', files }))
      const reference = { componentId, version: '2.0.0', sha256: sha256(bytes) }
      await stagePlatformComponent(join(root, 'state'), reference, bytes)
      references.push(reference)
    }
    await writePlatformInventory(join(root, 'state'), references)
    const core = await activePlatformComponent(join(root, 'state'), 'client-core')
    await rm(join(core.directory, 'core/index.js'))
    const probe = createServer().listen(0, '127.0.0.1')
    await new Promise<void>(resolve => probe.once('listening', resolve))
    const corePort = (probe.address() as { port: number }).port
    await closeTestServer(probe)
    const daemon = await startDaemon({ port: 0, corePort, credential: 'uninstall-secret', dataDir: join(root, 'state'), installRoot: root,
      recordTelemetry: record => { records.push(record) } })
    try {
      const brokenCore = daemon.state().components.find(item => item.id === 'client-core')!
      assert.equal(brokenCore.health, 'critical')
      assert.match(brokenCore.lastError!, /core/)
      assert.equal(daemon.state().corePid, undefined)
      assert.equal((await fetch(`http://127.0.0.1:${daemon.port}/api/operations/uninstall`, { method: 'POST' })).status, 401)
      const accepted = await fetch(`http://127.0.0.1:${daemon.port}/api/operations/uninstall`, { method: 'POST', headers: { authorization: 'Bearer uninstall-secret', traceparent: `00-${traceId}-${parentSpanId}-01` } })
      assert.equal(accepted.status, 202)
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline) {
        try { if (await readFile(marker, 'utf8') === 'started') break } catch {}
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.equal(await readFile(marker, 'utf8'), 'started')
      assert.equal(await readFile(marker + '.pin', 'utf8'), references.find(item => item.componentId === 'client-installer')!.sha256)
      assert.ok((await readdir(join(root, 'state'))).some(name => /^uninstall-\d+-\d+\.(?:sh|ps1)$/.test(name)))
      const installer = await activePlatformComponent(join(root, 'state'), 'client-installer')
      await writeFile(join(installer.directory, 'deploy', name), 'corrupt')
      const rejected = await fetch(`http://127.0.0.1:${daemon.port}/api/operations/uninstall`, { method: 'POST', headers: { authorization: 'Bearer uninstall-secret' } })
      assert.equal(rejected.status, 400)
      assert.match(await rejected.text(), /mismatch|differ|changed/)
    } finally {
      await daemon.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})

for (const platform of ['Darwin', 'Linux']) flowTest(`POSIX ${platform} uninstall preserves data by default, purges explicitly and stops on service failure`, { category: 'business',  skip: process.platform === 'win32' && 'POSIX script requires a POSIX host' }, async flow => {
  const workspace = await mkdtemp(join(tmpdir(), 'icode 卸载 '))
  const testHome = join(workspace, 'home')
  const binaries = join(workspace, 'bin')
  const root = join(workspace, 'installed')
  const log = join(workspace, 'commands.log')
  const traced = processTrace(flow, root, { name: 'client.uninstall', componentId: 'installer', terminal: 'ok', checkpoints: {
    uninstall: { event: 'client.uninstall.files.removed' },
  } })
  const preserved = ['state/client.env', 'state/client.env.enrollment.json', 'state/components/client-core/current.json', 'state/native-inventory.json', 'plugins/example/data/facts.json', 'logs/core/events.jsonl', 'cache/previous-core', 'unknown-data/file', 'chrys/saved']
  const programs = ['app/dist/core/index.js', 'runtime/bin/node', 'electron/entry', 'desktop/launch', 'base-previous/app/dist/core/index.js', 'base-previous/runtime/bin/node', 'base-previous/services/icode-teams-daemon.service']
  const execute = promisify(execFile)
  await mkdir(testHome)
  await mkdir(binaries)
  const nativeLock = process.platform === 'darwin' ? '/usr/bin/lockf -t 0' : '/usr/bin/flock --nonblock'
  for (const name of ['lockf', 'flock']) await writeFile(join(binaries, name), `#!/bin/sh\nfor fd in "$@"; do :; done\nexec ${nativeLock} "$fd"\n`, { mode: 0o755 })

  await writeFile(join(binaries, 'uname'), `#!/bin/sh\necho ${platform}\n`, { mode: 0o755 })
  await writeFile(join(binaries, 'id'), '#!/bin/sh\necho 1234\n', { mode: 0o755 })
  await writeFile(join(binaries, 'curl'), '#!/bin/sh\nprintf "unexpected download\\n" >> "$TEST_COMMAND_LOG"\nexit 91\n', { mode: 0o755 })
  await writeFile(join(binaries, 'launchctl'), `#!/bin/sh
printf '%s\n' "$*" >> "$TEST_COMMAND_LOG"
if [ "$1" = list ]; then printf '100\t0\tai.icode-teams.daemon\n'; exit 0; fi
if [ "$1" = print ]; then exit 1; fi
[ "$TEST_STOP_FAIL" != true ] || { echo 'injected service stop failure' >&2; exit 71; }
`, { mode: 0o755 })
  await writeFile(join(binaries, 'systemctl'), `#!/bin/sh
printf '%s\n' "$*" >> "$TEST_COMMAND_LOG"
case "$*" in *list-unit-files*) echo 'icode-teams-daemon.service enabled'; exit 0;; esac
[ "$TEST_STOP_FAIL" != true ] || { echo 'injected service stop failure' >&2; exit 71; }
`, { mode: 0o755 })
  const populate = async () => {
    for (const file of [...preserved, ...programs]) {
      await mkdir(dirname(join(root, file)), { recursive: true })
      await writeFile(join(root, file), `original:${file}`)
    }
  }
  const sourceScript = resolve('framework/client/installation/src/uninstall.sh')
  const installedScript = join(root, 'uninstall.sh')
  const run = (args: string[] = [], fail = false, selectedRoot = root, tracedRun = false) => execute('sh', tracedRun ? [installedScript] : [sourceScript, '--root', selectedRoot, ...args], {
    env: { ...(tracedRun ? traced.env : process.env), HOME: testHome, PATH: `${binaries}:${process.env.PATH}`, TEST_COMMAND_LOG: log, TEST_STOP_FAIL: String(fail), ICODE_INSTALL_ROOT: testHome }, timeout: 5_000,
  })
  await traced.operation.checkpoint('uninstall', async (assert: Assertions) => {
  try {
    await populate()
    await writeFile(installedScript, await readFile(sourceScript))
    await writeFile(join(root, 'client-management.lock'), '')
    const before = await assetSnapshot(root, assert)
    const release = await acquireManagementLock(root)
    try {
      const lockRejected = (error: unknown) => (error as { code: number }).code === (process.platform === 'darwin' ? 75 : 1)
      await assert.rejects(run(), lockRejected)

      await assert.rejects(readFile(log), { code: 'ENOENT' })
      assert.deepEqual(await assetSnapshot(root, assert), before)
      for (const file of [...preserved, ...programs]) assert.equal(await readFile(join(root, file), 'utf8'), `original:${file}`)
    } finally { await release() }
    await assert.rejects(run([], true), /injected service stop failure/)
    assert.deepEqual(await assetSnapshot(root, assert), before)
    for (const file of [...preserved, ...programs]) assert.equal(await readFile(join(root, file), 'utf8'), `original:${file}`)
    await assert.rejects(run(['--unknown']), /usage:/)
    await assert.rejects(run(['--purge'], false, '/'), /unsafe install root/)
    await assert.rejects(run(['--purge'], false, `${testHome}/../home`), /unsafe install root/)
    const result = await run([], false, root, true)
    await traced.collect()
    assert.match(result.stdout, /retained/)
    await assert.rejects(readFile(installedScript), { code: 'ENOENT' })
    for (const file of preserved) assert.equal(await readFile(join(root, file), 'utf8'), `original:${file}`)
    for (const directory of ['app', 'runtime', 'electron', 'desktop', 'base-previous']) await assert.rejects(readdir(join(root, directory)), { code: 'ENOENT' })
    await populate()
    const sibling = join(workspace, 'installed-other')
    await mkdir(sibling)
    await writeFile(join(sibling, 'data'), 'unrelated installation')
    assert.match((await run(['--purge'])).stdout, /Chrys retained/)
    assert.deepEqual(await readdir(root), ['chrys'])
    assert.equal(await readFile(join(root, 'chrys', 'saved'), 'utf8'), 'original:chrys/saved')
    assert.equal(await readFile(join(sibling, 'data'), 'utf8'), 'unrelated installation')
    assert.match(await readFile(log, 'utf8'), platform === 'Darwin' ? /bootout gui\/1234\/ai.icode-teams.daemon/ : /disable --now icode-teams-daemon.service/)
    if (platform === 'Darwin') {
      const partial = join(workspace, 'partial-named-install')
      const agents = join(testHome, 'Library', 'LaunchAgents')
      const defaultAgent = join(agents, 'ai.icode-teams-test.daemon.plist')
      const namedAgent = join(agents, 'ai.icode-teams-test-release-e2e-test.daemon.plist')
      await mkdir(partial)
      await mkdir(agents, { recursive: true })
      await writeFile(defaultAgent, 'default installation')
      await writeFile(namedAgent, 'partial named installation')
      await assert.rejects(run(['--profile', 'test', '--purge'], false, partial), /requires --instance ownership/)
      assert.equal(await readFile(defaultAgent, 'utf8'), 'default installation')
      assert.equal(await readFile(namedAgent, 'utf8'), 'partial named installation')
      await run(['--profile', 'test', '--instance', 'release-e2e-test', '--purge'], false, partial)
      assert.equal(await readFile(defaultAgent, 'utf8'), 'default installation')
      await assert.rejects(readFile(namedAgent), { code: 'ENOENT' })
      const defaultPartial = join(testHome, '.icode-teams-test')
      await mkdir(defaultPartial)
      await run(['--profile', 'test', '--purge'], false, defaultPartial)
      await assert.rejects(readFile(defaultAgent), { code: 'ENOENT' })
    }
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
  })
})

flowTest('corrupt Core component inventory remains an explicit failure while Daemon rescue stays available', { category: 'business' }, async flow => {
  const traceId = randomBytes(16).toString('hex'), parentSpanId = randomBytes(8).toString('hex')
  const records: TelemetryRecord[] = []
  const operation = flow.operation({
    name: 'daemon.http.request', componentId: 'client-daemon', terminal: 'ok', read: () => records.filter(record => record.traceId === traceId),
    operationId: () => records.find(record => record.kind === 'span' && record.name === 'daemon.http.request' && record.traceId === traceId)?.operationId,
    parent: () => ({ traceId, spanId: parentSpanId }),
    checkpoints: { rescue: { event: 'http.request.result', attributes: { 'http.request.method': 'GET', 'url.path': '/api/state', 'http.response.status_code': 200, outcome: 'ok' } } },
  })
  await operation.checkpoint('rescue', async (assert: Assertions) => {
    const root = await mkdtemp(join(tmpdir(), 'icode-core-inventory-rescue-'))
    const dataDir = join(root, 'state')
    await mkdir(dataDir)
    const inventory = join(dataDir, 'platform-components.json')
    await writeFile(inventory, '{broken')
    const daemon = await startDaemon({ port: 0, corePort: 1, credential: 'rescue-test', dataDir, installRoot: root,
      recordTelemetry: record => { records.push(record) } })
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.port}/api/state`, { headers: { authorization: 'Bearer rescue-test', traceparent: `00-${traceId}-${parentSpanId}-01` } })
      assert.equal(response.status, 200)
      const state = await response.json()
      assert.equal(state.corePid, undefined)
      assert.equal(state.components.find((item: { id: string }) => item.id === 'client-core').health, 'critical')
      assert.ok(state.components.find((item: { id: string }) => item.id === 'client-core').lastError)
      assert.equal(await readFile(inventory, 'utf8'), '{broken')
      assert.equal(state.platform.currentVersion, 'unknown')
      assert.ok(state.platform.recoveryError)
      await assert.rejects(readFile(join(dataDir, 'platform.json')), { code: 'ENOENT' })
    } finally {
      await daemon.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})

caseTest('uninstall removes managed git Hook blocks of this installation before the ledger is purged', {
  category: 'unit', reason: 'Hook ownership lives in the install-root ledger while hook files live in user repositories; cleanup must strip only managed blocks written by this installation, keep user bodies and foreign blocks, and delete pure generated files before -Purge removes the ledger.',
}, async () => {
  const { cleanupInstallationGitHooks } = await import('../../../../client/installation/src/management/uninstall-hooks.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-uninstall-hooks-'))
  const state = join(root, 'state')
  const ledgerDir = join(state, 'plugins', 'hook-management', 'data', 'hook-ownership')
  await mkdir(ledgerDir, { recursive: true })
  const repoA = join(root, 'repo-a'), repoB = join(root, 'repo-b'), repoC = join(root, 'repo-c'), repoF = join(root, 'repo-f'), missing = join(root, 'repo-missing')
  const idA = 'teams.fixture.one', idC = 'teams.fixture.foreign', idD = 'teams.fixture.generated', idE = 'teams.fixture.other-install', idF = 'teams.fixture.shared-file'
  const block = (id: string, body: string) => `# >>> hook-management:${id} >>>\n${body}\n# <<< hook-management:${id} <<<\n`
  try {
    const commandPath = join(root, 'bin', 'icode-teams-test.cmd')
    const token = commandPath.replaceAll('\\', '/')
    for (const repo of [repoA, repoB, repoC, repoF]) await mkdir(join(repo, '.git', 'hooks'), { recursive: true })
    await writeFile(join(repoA, '.git', 'hooks', 'post-commit'), `#!/bin/sh\n${block(idA, '#!/bin/sh\n"alpha" hooks deliver --registration one')}# user body\nexit 0\n${block(idC, '#!/bin/sh\n"foreign" hooks deliver')}`)
    await writeFile(join(repoB, '.git', 'hooks', 'post-commit'), `#!/bin/sh\n# hook-management shell dispatcher\n${block(idD, '#!/bin/sh\n"generated" hooks deliver')}`)
    await writeFile(join(repoC, '.git', 'hooks', 'post-commit'), `#!/bin/sh\n${block('teams.fixture.mine', `"${token}" hooks deliver`)}${block(idE, '"C:/OtherInstall/bin/icode-teams.cmd" hooks deliver')}${block('teams.fixture.prefix-install', `"${root.replaceAll('\\', '/')}2/bin/icode-teams-test.cmd" hooks deliver`)}`)
    await writeFile(join(repoF, '.git', 'hooks', 'post-commit'), `#!/bin/sh\n# hook-management shell dispatcher\n${block(idF, '#!/bin/sh\n"ours" hooks deliver')}${block(idC, '#!/bin/sh\n"foreign" hooks deliver')}`)
    const definitions = new Map([
      [idA, '#!/bin/sh\n"alpha" hooks deliver --registration one'],
      [idC, '#!/bin/sh\n"old-install" hooks deliver'],
      [idD, '#!/bin/sh\n"generated" hooks deliver'],
      [idF, '#!/bin/sh\n"ours" hooks deliver'],
    ])
    const ledger = (repo: string, ids: string[]) => writeFile(join(ledgerDir, `${ids.join('-')}.json`), JSON.stringify({
      version: 1, target: { tool: 'git', kind: 'post-commit', repo }, source: 'fixture', entries: ids.map(nativeId => ({ owner: 'fixture', registrationId: nativeId, nativeId, definition: { script: definitions.get(nativeId) ?? 'missing' } })),
    }))
    await mkdir(join(repoC, '.git', 'hooks', 'helpers'))
    await ledger(repoA, [idA, idC])
    await ledger(repoB, [idD])
    await ledger(repoF, [idF])
    await ledger(missing, ['teams.fixture.missing'])
    await mkdir(join(state, 'plugins', 'hook-writer-git', 'data'), { recursive: true })
    await writeFile(join(state, 'plugins', 'hook-writer-git', 'data', 'repositories.json'), JSON.stringify([repoC]))

    const result = await cleanupInstallationGitHooks({ root })
    const afterA = await readFile(join(repoA, '.git', 'hooks', 'post-commit'), 'utf8')
    checkpoint.equal(afterA.includes(idA), false, '账本登记的受管块必须移除')
    checkpoint.match(afterA, /# user body\nexit 0/, '用户正文必须原样保留')
    checkpoint.equal(afterA.includes(idC), true, '不属于本安装的块保持原样')
    checkpoint.equal(await readFile(join(repoB, '.git', 'hooks', 'post-commit'), 'utf8').catch(() => undefined), undefined, '纯生成文件在清空后整体删除')
    const afterC = await readFile(join(repoC, '.git', 'hooks', 'post-commit'), 'utf8')
    checkpoint.equal(afterC.includes('fixture.mine'), true, '没有归属记录的块保持原样')
    checkpoint.equal(afterC.includes(idE), true, '其它安装的受管块不得被删除')
    checkpoint.equal(afterC.includes('prefix-install'), true, '安装根只差后缀的其它安装不得被误删')
    const afterF = await readFile(join(repoF, '.git', 'hooks', 'post-commit'), 'utf8')
    checkpoint.equal(afterF.includes(idF), false, '生成文件里本安装的块必须移除')
    checkpoint.equal(afterF.includes(idC), true, '仍有其它受管块时保留 dispatcher 头与其它块')
    checkpoint.ok(afterF.startsWith('#!/bin/sh\n# hook-management shell dispatcher\n'))
    checkpoint.deepEqual(result.skipped, [`${missing}（已不存在）`])
    checkpoint.equal(result.removed, 3)
    checkpoint.equal(result.cleaned.length, 3)
    checkpoint.ok(result.cleaned.includes(join(repoA, '.git', 'hooks', 'post-commit')))
    checkpoint.ok(!result.cleaned.includes(join(repoC, '.git', 'hooks', 'post-commit')))
    checkpoint.ok(result.cleaned.includes(join(repoF, '.git', 'hooks', 'post-commit')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('uninstall removes managed iCode Hook entries from the declared configuration root', {
  category: 'unit', reason: 'iCode hooks live outside the install root in the user configuration; cleanup must remove only entries whose native definition still matches the ledger, keep user entries and user edits, and preserve YAML comments.',
}, async () => {
  const { cleanupInstallationGitHooks } = await import('../../../../client/installation/src/management/uninstall-hooks.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-uninstall-icode-hooks-'))
  const state = join(root, 'state')
  const configRoot = join(root, 'chrys-config')
  const ledgerDir = join(state, 'plugins', 'hook-management', 'data', 'hook-ownership')
  const hooksDir = join(configRoot, 'hooks')
  await mkdir(ledgerDir, { recursive: true })
  await mkdir(hooksDir, { recursive: true })
  const ownedId = 'teams.data-platform.git-ai-file-edit'
  const editedId = 'teams.data-platform.git-ai-shell-post'
  const userId = 'user-own-hook'
  const owned = { event: 'after_tool_call', enabled: true, run: { type: 'command', argv: ['node', 'hooks', 'handler', '--registration', ownedId] } }
  const edited = { event: 'after_tool_call', enabled: true, run: { type: 'command', argv: ['node', 'hooks', 'handler', '--registration', editedId] } }
  try {
    await writeFile(join(hooksDir, 'hooks.yaml'), [
      'version: 1',
      '# user comment stays',
      'hooks:',
      `  - id: ${ownedId}`,
      '    event: after_tool_call',
      '    enabled: true',
      '    run:',
      '      type: command',
      '      argv: [node, hooks, handler, --registration, ' + ownedId + ']',
      `  - id: ${editedId}`,
      '    event: after_tool_call',
      '    enabled: true',
      '    run:',
      '      type: command',
      '      argv: [node, hooks, handler, --registration, changed-by-user]',
      '  - id: user-own-hook',
      '    event: before_turn',
      '    run:',
      '      type: shell',
      '      shell: echo user',
      '',
    ].join('\n'))
    await writeFile(join(ledgerDir, 'icode.json'), JSON.stringify({
      version: 1,
      target: { tool: 'chrys', entry: configRoot, target: configRoot, configRoot, version: 'declared' },
      source: join(hooksDir, 'hooks.yaml'), entries: [
        { owner: 'data-platform', registrationId: 'git-ai-file-edit', nativeId: ownedId, definition: owned },
        { owner: 'data-platform', registrationId: 'git-ai-shell-post', nativeId: editedId, definition: edited },
      ],
    }))
    const result = await cleanupInstallationGitHooks({ root })
    const after = await readFile(join(hooksDir, 'hooks.yaml'), 'utf8')
    checkpoint.equal(after.includes(ownedId), false, '内容与账本一致的托管条目必须移除')
    checkpoint.equal(after.includes(editedId), true, '用户改过的条目不得删除')
    checkpoint.equal(after.includes(userId), true, '非托管用户条目必须原样保留')
    checkpoint.match(after, /# user comment stays/, 'YAML 注释必须保留')
    checkpoint.equal(result.removed, 1)
    checkpoint.ok(result.cleaned.includes(join(hooksDir, 'hooks.yaml')))
    checkpoint.ok(result.skipped.some(item => item.includes('内容已变化')), '被改动的托管条目必须如实报出')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('uninstall scripts clean managed git Hooks before deleting the installation state', {
  category: 'unit', reason: 'Both native uninstallers must invoke the hook cleanup while the ownership ledger still exists and before purge/state deletion, otherwise the native blocks outlive their records.',
}, async () => {
  const windows = await readFile('framework/client/installation/src/uninstall.ps1', 'utf8')
  const posix = await readFile('framework/client/installation/src/uninstall.sh', 'utf8')
  for (const [name, script] of [['uninstall.ps1', windows], ['uninstall.sh', posix]] as const) {
    const notify = script.indexOf('notify-uninstall')
    const stop = script.indexOf('management-install.js stop')
    const hooks = script.indexOf('uninstall-hooks')
    const remove = script.indexOf('management-install.js remove')
    checkpoint.ok(notify >= 0 && stop > notify, `${name} 必须在改动安装之前向 Control 上报卸载事实`)
    checkpoint.ok(stop >= 0 && hooks > stop && remove > hooks, `${name} 必须先停服务、再清 Hook、最后移除管理命令`)
  }
  checkpoint.ok(windows.indexOf('uninstall-hooks') < windows.lastIndexOf('if ($Purge) {'), 'Windows 清理必须发生在删除安装根之前')
  checkpoint.match(windows, /if \(\$LASTEXITCODE -ne 0\) \{ throw 'git Hooks were not cleaned up' \}/)
  checkpoint.match(posix, /uninstall-hooks "\$root" "\$profile"[\s\S]+git Hooks were not cleaned up/)
  for (const [name, script] of [['uninstall.ps1', windows], ['uninstall.sh', posix]] as const) {
    checkpoint.match(script, /notify-uninstall[\s\S]+purge/, `${name} 必须把 Purge 模式传给服务端通知`)
    checkpoint.doesNotMatch(script, /notify-uninstall[\s\S]*?server uninstall confirmation failed[\s\S]*?exit 1/, `${name} 通知失败不得中止卸载`)
  }
  checkpoint.match(windows, /if \(\$LASTEXITCODE -ne 0\) \{ \$UninstallNotifyOutcome = 'failed'; Write-Warning 'server uninstall notification could not be completed' \}/)
  checkpoint.match(posix, /notify_outcome=failed[\s\S]+server uninstall notification could not be completed/)
  checkpoint.match(windows, /client\.uninstall\.server\.notified[\s\S]+purge=\[bool\]\$Purge/)
  checkpoint.match(posix, /client\.uninstall\.server\.notified[\s\S]+\\"purge\\":\$purge/)
  checkpoint.doesNotMatch(windows, /\$Matches\s*(?:\+?=)/, 'uninstall.ps1 不得给 PowerShell 自动变量 $Matches 赋值或追加')
  checkpoint.match(windows, /function Stop-WindowsOwnedProcessTreeForce[\s\S]*?\$MatchedProcesses\s*=\s*@\(\)[\s\S]*?\$MatchedProcesses\s*\+=/, 'Stop-WindowsOwnedProcessTreeForce 必须使用独立数组变量收集待停进程')
})

if (process.platform !== 'win32') caseTest('POSIX uninstall auto-detaches for in-root purge and force-cleans damaged installations with strict ownership checks', {
  category: 'unit', reason: 'Verifies real uninstall.sh auto-detach from inside the target root, explicit error on damaged runtime without --force, and ownership-verified --force process/launcher cleanup without affecting sibling instances.',
}, async () => {
  const execute = promisify(execFile)
  const workspace = await mkdtemp(join(tmpdir(), 'icode-uninstall-robust-'))
  const testHome = join(workspace, 'home')
  const root = join(workspace, 'iCodeTeams')
  const siblingRoot = join(workspace, 'iCodeTeamsTest')
  const binDir = join(testHome, '.local/bin')
  const sourceScript = resolve('framework/client/installation/src/uninstall.sh')
  const ownedChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', `${root}/state/fake-worker.js`], { stdio: 'ignore' })
  const siblingChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', `${siblingRoot}/state/fake-worker.js`], { stdio: 'ignore' })
  try {
    await mkdir(join(root, 'state'), { recursive: true })
    await mkdir(join(root, 'chrys'), { recursive: true })
    await mkdir(join(root, 'app/dist/deploy'), { recursive: true })
    await mkdir(join(siblingRoot, 'state'), { recursive: true })
    await mkdir(binDir, { recursive: true })
    await writeFile(join(root, 'chrys/keep.txt'), 'keep')
    await writeFile(join(root, 'state/client-management.json'), JSON.stringify({ schemaVersion: 1, root, profile: 'prod' }))
    await writeFile(join(root, 'state/client.env'), 'ICODE_PROFILE=prod\n')
    await writeFile(join(root, 'uninstall.sh'), await readFile(sourceScript))
    await writeFile(join(siblingRoot, 'state/keep.txt'), 'sibling')

    const ownedMarker = Buffer.from(JSON.stringify({ root, profile: 'prod' })).toString('base64')
    const siblingMarker = Buffer.from(JSON.stringify({ root: siblingRoot, profile: 'test' })).toString('base64')
    const ownedLauncher = join(binDir, 'icode-teams')
    const siblingLauncher = join(binDir, 'icode-teams-test')
    await writeFile(ownedLauncher, `#!/bin/sh\n# icode-teams-management:${ownedMarker}\nexit 0\n`, { mode: 0o755 })
    await writeFile(siblingLauncher, `#!/bin/sh\n# icode-teams-management:${siblingMarker}\nexit 0\n`, { mode: 0o755 })

    const env = { ...process.env, HOME: testHome, CI: '1' }
    await checkpoint.rejects(execute('sh', [join(root, 'uninstall.sh'), '--purge'], { cwd: root, env, timeout: 10_000 }), error => {
      const err = error as { stderr: string }
      checkpoint.match(err.stderr, /installation is incomplete or damaged/)
      checkpoint.match(err.stderr, /runtime\/bin\/node/)
      checkpoint.match(err.stderr, /--force/)
      return true
    })
    checkpoint.equal(await readFile(ownedLauncher, 'utf8'), `#!/bin/sh\n# icode-teams-management:${ownedMarker}\nexit 0\n`)

    const forced = await execute('sh', [join(root, 'uninstall.sh'), '--purge', '--force'], { cwd: root, env, timeout: 15_000 })
    checkpoint.match(forced.stdout, /force-uninstalled.*Chrys retained/)
    checkpoint.deepEqual(await readdir(root), ['chrys'])
    checkpoint.equal(await readFile(join(root, 'chrys/keep.txt'), 'utf8'), 'keep')
    await checkpoint.rejects(readFile(ownedLauncher), { code: 'ENOENT' })
    checkpoint.equal(await readFile(siblingLauncher, 'utf8'), `#!/bin/sh\n# icode-teams-management:${siblingMarker}\nexit 0\n`)
    checkpoint.equal(await readFile(join(siblingRoot, 'state/keep.txt'), 'utf8'), 'sibling')
    checkpoint.throws(() => process.kill(ownedChild.pid!, 0), { code: 'ESRCH' })
    checkpoint.doesNotThrow(() => process.kill(siblingChild.pid!, 0), 'sibling process with prefix-similar root must remain untouched')

    const goneRoot = join(workspace, 'already-deleted')
    const goneMarker = Buffer.from(JSON.stringify({ root: goneRoot, profile: 'prod' })).toString('base64')
    await writeFile(ownedLauncher, `#!/bin/sh\n# icode-teams-management:${goneMarker}\nexit 0\n`, { mode: 0o755 })
    await checkpoint.rejects(execute('sh', [sourceScript, '--root', goneRoot, '--profile', 'prod'], { env, timeout: 10_000 }), error => {
      checkpoint.match((error as { stderr: string }).stderr, /installation root does not exist[\s\S]*--force/)
      return true
    })
    const cleanedGone = await execute('sh', [sourceScript, '--root', goneRoot, '--profile', 'prod', '--force'], { env, timeout: 10_000 })
    checkpoint.match(cleanedGone.stdout, /force-uninstalled/)
    await checkpoint.rejects(readFile(ownedLauncher), { code: 'ENOENT' })
  } finally {
    for (const child of [ownedChild, siblingChild]) {
      if (child.pid && child.exitCode === null) try { process.kill(child.pid, 'SIGKILL') } catch {}
    }
    await rm(workspace, { recursive: true, force: true })
  }
})

flowTest('POSIX uninstall reports the server lifecycle fact before touching the installation', {
  category: 'business', skip: process.platform === 'win32' && 'POSIX script requires a POSIX host',
}, async flow => {
  const workspace = await mkdtemp(join(tmpdir(), 'icode 卸载通知 '))
  const testHome = join(workspace, 'home')
  const binaries = join(workspace, 'bin')
  const root = join(workspace, 'installed')
  const log = join(workspace, 'commands.log')
  const execute = promisify(execFile)
  await mkdir(testHome)
  await mkdir(binaries)
  const nativeLock = process.platform === 'darwin' ? '/usr/bin/lockf -t 0' : '/usr/bin/flock --nonblock'
  for (const name of ['lockf', 'flock']) await writeFile(join(binaries, name), `#!/bin/sh\nfor fd in "$@"; do :; done\nexec ${nativeLock} "$fd"\n`, { mode: 0o755 })
  await writeFile(join(binaries, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 })
  await writeFile(join(binaries, 'id'), '#!/bin/sh\necho 1234\n', { mode: 0o755 })
  await writeFile(join(binaries, 'systemctl'), `#!/bin/sh
printf '%s\\n' "$*" >> "$TEST_COMMAND_LOG"
case "$*" in *list-unit-files*) echo 'icode-teams-daemon.service enabled'; exit 0;; esac
exit 0
`, { mode: 0o755 })
  const nodeStub = join(root, 'runtime/bin/node')
  await mkdir(dirname(nodeStub), { recursive: true })
  await writeFile(nodeStub, `#!/bin/sh
printf '%s\\n' "$*" >> "$TEST_COMMAND_LOG"
case "$*" in
  *notify-uninstall*) [ "\$TEST_NOTIFY_FAIL" != true ] || { echo 'injected notify failure' >&2; exit 1; }; echo confirmed;;
  *service-manager*) echo native;;
  *) exit 0;;
esac
`, { mode: 0o755 })
  await mkdir(join(root, 'app/dist/core'), { recursive: true })
  await mkdir(join(root, 'app/dist/deploy'), { recursive: true })
  await mkdir(join(root, 'state'), { recursive: true })
  await writeFile(join(root, 'app/dist/core/index.js'), 'original core')
  await writeFile(join(root, 'app/dist/deploy/platform-command.js'), 'original dispatcher')
  await writeFile(join(root, 'state/client.env'), 'ICODE_PROFILE=prod\n')
  await writeFile(join(root, 'state/client-management.json'), '{}')
  await writeFile(join(root, 'client-management.lock'), '')
  const sourceScript = resolve('framework/client/installation/src/uninstall.sh')
  const traced = processTrace(flow, root, { name: 'client.uninstall', componentId: 'installer', terminal: 'ok', checkpoints: {
    notified: { event: 'client.uninstall.server.notified' },
  } })
  const run = (notifyFail = false, tracedRun = false) => execute('sh', [sourceScript, '--root', root], {
    env: { ...(tracedRun ? traced.env : process.env), HOME: testHome, PATH: `${binaries}:${process.env.PATH}`, TEST_COMMAND_LOG: log, TEST_NOTIFY_FAIL: String(notifyFail), ICODE_INSTALL_ROOT: testHome }, timeout: 5_000,
  })
  const prepareRuntimeStubs = async () => {
    await mkdir(dirname(nodeStub), { recursive: true })
    await writeFile(nodeStub, `#!/bin/sh
printf '%s\\n' "$*" >> "$TEST_COMMAND_LOG"
case "$*" in
  *notify-uninstall*) [ "\$TEST_NOTIFY_FAIL" != true ] || { echo 'injected notify failure' >&2; exit 1; }; echo confirmed;;
  *service-manager*) echo native;;
  *) exit 0;;
esac
`, { mode: 0o755 })
    await mkdir(join(root, 'app/dist/core'), { recursive: true })
    await mkdir(join(root, 'app/dist/deploy'), { recursive: true })
    await writeFile(join(root, 'app/dist/core/index.js'), 'original core')
    await writeFile(join(root, 'app/dist/deploy/platform-command.js'), 'original dispatcher')
  }
  try {
    await traced.operation.checkpoint('notified', async (assert: Assertions) => {
      const failed = await run(true)
      assert.match(failed.stdout, /retained/, 'a failed notification must not block the local uninstall')
      assert.match(failed.stderr, /server uninstall notification could not be completed/)
      const attempted = (await readFile(log, 'utf8')).split('\n').filter(Boolean)
      assert.ok(attempted.some(line => line.includes('notify-uninstall')), 'the notification must be attempted')
      const notifyIndex = attempted.findIndex(line => line.includes('notify-uninstall'))
      const stopIndex = attempted.findIndex(line => line.includes('deploy/management-install.js stop'))
      assert.ok(notifyIndex >= 0 && stopIndex > notifyIndex, 'the notification is reported before services are touched')
      assert.equal(await readFile(join(root, 'state/client.env'), 'utf8'), 'ICODE_PROFILE=prod\n', 'the default uninstall retains the local identity')
      await prepareRuntimeStubs()
      assert.match((await run(false, true)).stdout, /retained/)
      const traceId = traced.env.ICODE_INSTALL_TRACEPARENT!.split('-')[1]!
      const journalDirectory = join(root, 'logs/operations')
      const journalText = await readFile(join(journalDirectory, `${traceId}.ndjson`), 'utf8')
        .catch(async () => `<journal ${traceId}.ndjson missing; present: ${(await readdir(journalDirectory).catch(() => ['<no directory>'])).join(', ')}>`)
      assert.ok(journalText.includes('"kind":"span"') && journalText.includes('"name":"client.uninstall"'),
        `the traced uninstall must record the client.uninstall span; journal=${journalText.slice(0, 1500)}`)
      assert.ok(journalText.includes('client.uninstall.server.notified'), `the traced uninstall must record the notification event; journal=${journalText.slice(0, 1500)}`)
    })
    await traced.collect()
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

caseTest('management notify-uninstall reports the server lifecycle fact explicitly', {
  category: 'unit', reason: 'The native uninstaller reports the uninstall fact to Control before touching the installation; every outcome must stay explicit, and notification availability must never gate the local uninstall.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-notify-uninstall-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'state'))
  const run = (purge = false) => new Promise<{ code: number | null; stdout: string; stderr: string }>(resolve => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'framework/client/installation/src/management-install.ts', 'notify-uninstall', root, 'prod', purge ? 'purge' : 'retain'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    once(child, 'exit').then(([code]) => resolve({ code: code as number | null, stdout, stderr }))
  })
  checkpoint.equal((await run()).stdout, 'skipped\n', 'an installation without a client environment has nothing to notify')
  await writeFile(join(root, 'state', 'client.env'), 'ICODE_PROFILE=prod\n')
  checkpoint.equal((await run()).stdout, 'skipped\n', 'a pending enrollment without a bound node credential has nothing to notify')

  const observed: { path: string; authorization?: string; body: string }[] = []
  let serverStatus = 200
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      observed.push({ path: request.url ?? '', authorization: request.headers.authorization, body })
      response.writeHead(serverStatus).end('{}')
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const nodeCredential = 'n'.repeat(43)
  await writeFile(join(root, 'state', 'client.env'), `ICODE_PROFILE=prod\nICODE_SERVER_URL=${serverUrl}\nICODE_NODE_CREDENTIAL=${nodeCredential}\n`)
  try {
    let result = await run()
    checkpoint.equal(result.code, 0, result.stderr)
    checkpoint.equal(result.stdout, 'confirmed\n')
    checkpoint.deepEqual(observed.at(-1), { path: '/api/node/uninstall', authorization: `Bearer ${nodeCredential}`, body: '{"purge":false}' })

    result = await run(true)
    checkpoint.equal(result.code, 0, result.stderr)
    checkpoint.equal(result.stdout, 'confirmed\n')
    checkpoint.equal(JSON.parse(observed.at(-1)!.body).purge, true, 'a Purge uninstall destroys the local identity and reports it')

    serverStatus = 401
    result = await run()
    checkpoint.equal(result.code, 0, result.stderr)
    checkpoint.equal(result.stdout, 'released\n', 'a credential the server no longer holds is already terminal')

    serverStatus = 500
    result = await run()
    checkpoint.equal(result.code, 0, 'an unexpected server status must never gate the local uninstall')
    checkpoint.equal(result.stdout, 'unavailable\n')
    checkpoint.match(result.stderr, /server uninstall notification unavailable \(HTTP 500\)/)

    serverStatus = 404
    result = await run()
    checkpoint.equal(result.code, 0, 'a Control version without the endpoint must never gate the local uninstall')
    checkpoint.equal(result.stdout, 'unavailable\n')
  } finally {
    await closeTestServer(server)
  }
  const unreachable = await run()
  checkpoint.equal(unreachable.code, 0, 'an unreachable Control must never gate the local uninstall')
  checkpoint.equal(unreachable.stdout, 'unavailable\n')
  checkpoint.match(unreachable.stderr, /server uninstall notification unavailable/)
})

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { once } from 'node:events'

import { LaunchdAdapter } from '../../../client/installation/src/management/launchd.js'
import type { ManagedInstallation } from '../../../client/installation/src/management/installation.js'
import type { RunCommand } from '../../../client/installation/src/management/process.js'
import { ClientLifecycle, type Installation, type ServiceAdapter, type ServiceName } from '../../../client/installation/src/management/lifecycle.js'

caseTest('launchd queries the bound domain atomically, distinguishes unloaded from idle and never masks query errors', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const installation: ManagedInstallation = {
    root: '/custom 测试 root', profile: 'test', ports: { daemon: 46832, gateway: 46833, core: 46831 },
    binding: { schemaVersion: 1, root: '/custom 测试 root', profile: 'test', platform: 'darwin', scope: 'user', owner: '501', serviceDirectory: '/custom agents', commandPath: '/bin/icode-teams-test' },
  }
  let listing = 'PID\tStatus\tLabel\n100\t0\tai.icode-teams.daemon\n'
  let queryCode = 0
  let wrongRoot = false
  let definitionPresent = true
  let processes = ''
  const calls: Array<[string, string[]]> = []
  const run: RunCommand = async (file, args) => {
    calls.push([file, args])
    if (file === '/bin/launchctl' && args[0] === 'print') {
      const name = args[1].endsWith('.daemon') ? 'daemon' : 'gateway'
      if (queryCode) return { code: queryCode, stdout: '', stderr: 'permission denied' }
      if (!listing.includes(`ai.icode-teams-test.${name}`)) return { code: 113, stdout: '', stderr: `Bad request.\nCould not find service "ai.icode-teams-test.${name}" in domain for user gui: 501\n` }
      return { code: 0, stderr: '', stdout: `\tpath = /custom agents/ai.icode-teams-test.${name}.plist\n\tprogram = ${installation.root}/app/dist/deploy/posix-start.sh\n\targuments = {\n\t\t${installation.root}/app/dist/deploy/posix-start.sh\n\t\t${name === 'daemon' ? 'client-daemon' : 'client-web-gateway'}\n\t}\n\t\tICODE_INSTALL_ROOT => ${installation.root}\n\tstate = waiting\n` }
    }
    if (file === '/usr/bin/plutil') {
      const name = args.at(-1)!.endsWith('.daemon.plist') ? 'daemon' : 'gateway'
      return { code: 0, stderr: '', stdout: JSON.stringify({ Label: `ai.icode-teams-test.${name}`, EnvironmentVariables: { ICODE_INSTALL_ROOT: wrongRoot ? '/other' : installation.root }, ProgramArguments: [`${installation.root}/app/dist/deploy/posix-start.sh`, name === 'daemon' ? 'client-daemon' : 'client-web-gateway'] }) }
    }
    if (file === '/usr/bin/env') {
      assert.deepEqual(args, ['LC_ALL=en_US.UTF-8', '/bin/ps', '-axo', 'uid=,pid=,ppid=,lstart=,comm='])
      return { code: 0, stdout: processes, stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  const adapter = new LaunchdAdapter(installation, run, { async lstat() {
    if (!definitionPresent) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
  } })
  assert.deepEqual((await adapter.inspect()).map(item => item.state), ['stopped', 'stopped'])
  await adapter.start('daemon')
  assert.deepEqual(calls.at(-1), ['/bin/launchctl', ['bootstrap', 'gui/501', '/custom agents/ai.icode-teams-test.daemon.plist']])
  listing += '-\t0\tai.icode-teams-test.daemon\n'
  assert.equal((await adapter.inspect())[0].state, 'failed', 'loaded idle KeepAlive job is not fully stopped')
  await adapter.start('daemon')
  assert.deepEqual(calls.at(-1), ['/bin/launchctl', ['kickstart', 'gui/501/ai.icode-teams-test.daemon']])
  await adapter.stop('daemon')
  assert.deepEqual(calls.at(-1), ['/bin/launchctl', ['bootout', 'gui/501/ai.icode-teams-test.daemon']])
  queryCode = 1
  await assert.rejects(adapter.stop('daemon'), /permission denied/)
  queryCode = 113
  await assert.rejects(adapter.inspect(), /permission denied/, '113 with a different error must remain a failure')
  queryCode = 0
  assert.ok(calls.every(([, args]) => args[0] !== 'list'), 'caller-domain list must not be mixed with bound-domain print')
  wrongRoot = true
  await assert.rejects(adapter.start('gateway'), /does not belong/)
  wrongRoot = false
  definitionPresent = false
  listing = 'PID\tStatus\tLabel\n'
  assert.deepEqual((await adapter.inspect()).map(item => item.detail), ['uninstalled', 'uninstalled'])
  await assert.rejects(adapter.start('daemon'), /definition unavailable/)
  listing += '-\t0\tai.icode-teams-test.gateway\n'
  await assert.rejects(adapter.inspect(), /loaded service has no definition/)
  listing = 'PID\tStatus\tLabel\n'
  definitionPresent = true
  processes = `501 99 1 Thu Sep 10 00:00:00 2026 ${installation.root}/runtime/bin/node\n`
  assert.equal(await adapter.stopped(), false)
  processes = `502 99 1 Thu Sep 10 00:00:00 2026 ${installation.root}/runtime/bin/node\n501 100 1 Thu Sep 10 00:00:00 2026 /other/runtime/bin/node\n`
  assert.equal(await adapter.stopped(), true)
  processes += '-2 404 1 Thu Sep 10 00:00:00 2026 /usr/libexec/system-process\n'
  assert.equal(await adapter.stopped(), true, 'signed system UID is valid and unrelated')
  assert.ok(calls.filter(([file, args]) => file === '/bin/launchctl' && !['list', 'print'].includes(args[0])).every(([, args]) => args.join(' ').includes('icode-teams-test')))
})

caseTest('systemd records system/user scope and validates loaded definitions before mutation', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const { SystemdAdapter } = await import('../../../client/installation/src/management/systemd.js')
  const { systemdUnit } = await import('../../../client/installation/src/management/service-definition.js')
  for (const scope of ['system', 'user'] as const) {
    const installation: ManagedInstallation = { root: '/custom 测试 root', profile: 'test', ports: { daemon: 46832, gateway: 46833, core: 46831 }, binding: {
      schemaVersion: 1, root: '/custom 测试 root', profile: 'test', platform: 'linux', scope, owner: scope === 'system' ? '0' : '1000', serviceDirectory: '/units', commandPath: '/bin/icode-teams-test',
    } }
    let loadState = 'loaded'
    let active = false
    let observed: { active: string; sub: string; pid: string } | undefined
    let controlGroup = '', population = '0', denyGroup = false
    let fragmentPresent = true
    let processes = ''
    let denyOwned = false
    const calls: string[][] = []
    const run: RunCommand = async (file, args) => {
      if (file === '/bin/ps') return { code: 0, stderr: '', stdout: processes }
      calls.push(args)
      const unit = args.find(value => value.endsWith('.service'))!
      return { code: 0, stderr: '', stdout: `LoadState=${loadState}\nActiveState=${observed?.active ?? (active ? 'active' : 'inactive')}\nSubState=${observed?.sub ?? (active ? 'running' : 'dead')}\nMainPID=${observed?.pid ?? (active ? '42' : '0')}\nFragmentPath=${fragmentPresent ? `/units/${unit}` : ''}\nNeedDaemonReload=no\nControlGroup=${controlGroup}\n` }
    }
    const adapter = new SystemdAdapter(installation, run, {
      async readFile(path) {
        if (path.endsWith('cgroup.controllers')) return 'cpu memory'
        if (path.endsWith('cgroup.events')) {
          if (denyGroup) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
          return `populated ${population}\n`
        }
        if (!fragmentPresent) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
        return systemdUnit(installation.binding, path.includes('-daemon.') ? 'daemon' : 'gateway')
      },
      async readlink(path) {
        if (path.endsWith('/98/exe') || denyOwned) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
        return `${installation.root}/runtime/bin/node`
      },
    })
    assert.ok((await adapter.inspect()).every(item => item.state === 'stopped'))
    await adapter.start('daemon')
    assert.deepEqual(calls.at(-1), [...(scope === 'user' ? ['--user'] : []), 'start', 'icode-teams-test-daemon.service'])
    active = true
    assert.ok((await adapter.inspect()).every(item => item.state === 'running'), 'validated unit may still be executing its startup shell')
    await adapter.stop('gateway')
    assert.deepEqual(calls.at(-1), [...(scope === 'user' ? ['--user'] : []), 'stop', 'icode-teams-test-gateway.service'])
    for (const [activeState, sub, pid, inactive] of [
      ['failed', 'failed', '0', true],
      ['failed', 'failed', '42', false],
      ['activating', 'auto-restart', '0', false],
      ['deactivating', 'stop-sigterm', '0', false],
      ['failed', 'unknown', '0', false],
    ] as const) {
      observed = { active: activeState, sub, pid }
      const states = await adapter.inspect()
      assert.ok(states.every(item => item.state === 'failed'), 'failure remains visible in status')
      assert.ok(states.every(item => (item.inactive === true) === inactive), 'only a terminal failed unit with no MainPID is inactive')
    }
    observed = { active: 'failed', sub: 'failed', pid: '0' }
    controlGroup = '/owned-service'; population = '1'
    assert.ok((await adapter.inspect()).every(item => item.inactive === true))
    assert.equal(await adapter.stopped(), false, 'an inactive main service does not prove its descendants exited')
    denyGroup = true
    await assert.rejects(adapter.stopped(), { code: 'EACCES' })
    denyGroup = false; population = '0'
    assert.equal(await adapter.stopped(), true)
    controlGroup = '/owned/../foreign-service'
    await assert.rejects(adapter.inspect(), /invalid service control group/, 'systemd cgroup traversal cannot be accepted')
    controlGroup = ''
    observed = undefined
    loadState = 'not-found'
    active = false
    fragmentPresent = false
    assert.ok((await adapter.inspect()).every(item => item.detail === 'uninstalled'))
    processes = `${installation.binding.owner} 98 /usr/lib/systemd/systemd --user\n${installation.binding.owner} 99 ${installation.root}/runtime/bin/node app.js\n`
    assert.equal(await adapter.stopped(), false, 'missing units do not prove owned workers exited')
    denyOwned = true
    await assert.rejects(adapter.stopped(), { code: 'EACCES' }, 'owned process inspection errors must remain failures')
    denyOwned = false
    processes = ''
    assert.equal(await adapter.stopped(), true)
    await assert.rejects(adapter.start('daemon'), /unavailable/)
    active = true
    await assert.rejects(adapter.inspect(), /unavailable/)
    assert.ok(systemdUnit(installation.binding, 'daemon').includes('KillMode=control-group'))
  }
})

caseTest('Scheduled Tasks adapter uses bound root and exact structured PowerShell arguments', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const { ScheduledTasksAdapter } = await import('../../../client/installation/src/management/scheduled-tasks.js')
  const installation: ManagedInstallation = { root: 'C:\\custom 测试 root', profile: 'test', ports: { daemon: 46832, gateway: 46833, core: 46831 }, binding: {
    schemaVersion: 1, root: 'C:\\custom 测试 root', profile: 'test', platform: 'win32', scope: 'user', owner: 'S-1-5-21-1-2-3-1001', serviceDirectory: '\\', commandPath: 'C:\\commands\\icode-teams-test.cmd',
  } }
  const calls: Array<[string, string[], number | undefined]> = []
  let code = 0
  const selectedScript = installation.root + '\\state\\platform-artifacts\\client-installer\\' + 'a'.repeat(64) + '\\deploy\\windows-service.ps1'
  const adapter = new ScheduledTasksAdapter(installation, async (file, args, timeoutMs) => {
    calls.push([file, args, timeoutMs])
    if (args.includes('--path')) return { code: 0, stdout: selectedScript + '\r\n', stderr: '' }
    const action = args[args.indexOf('-Action') + 1]
    const states = ['daemon', 'gateway'].map(name => ({ name, state: 'stopped', detail: 'Ready' }))
    const stdout = action === 'inspect' ? JSON.stringify(states)
      : action === 'inspect-owned' ? JSON.stringify({ services: states, owned: [true, false] }) : 'true'
    return { code, stdout, stderr: code ? 'access denied' : '' }
  }, 'C:\\Windows')
  assert.equal((await adapter.inspect()).length, 2)
  assert.deepEqual((await adapter.inspectOwned([17, 0])).owned, [true, false])
  assert.ok(calls.at(-1)![1].includes('inspect-owned'))
  assert.equal(calls.at(-1)![1][calls.at(-1)![1].indexOf('-DaemonPid') + 1], '17')
  assert.equal(calls.at(-1)![1][calls.at(-1)![1].indexOf('-GatewayPid') + 1], '0')
  await assert.rejects(adapter.inspectOwned([17]), /invalid health PIDs/)
  await adapter.start('daemon')
  await adapter.stop('gateway')
  assert.equal(await adapter.stopped(), true)
  assert.equal(calls.filter(([, args]) => args.includes('--path')).length, 1, 'one adapter keeps its selected immutable maintenance script')
  assert.deepEqual(calls[0], [installation.root + '\\runtime\\node.exe', [installation.root + '\\app\\dist\\deploy\\platform-command.js', installation.root, 'client-installer', '--path', 'deploy/windows-service.ps1'], undefined])
  for (const [file, args, timeoutMs] of calls.slice(1)) {
    assert.equal(file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    assert.equal(timeoutMs, 30_000, 'only Scheduled Tasks maintenance commands receive the measured Windows deadline')
    assert.equal(args[args.indexOf('-Root') + 1], installation.root)
    assert.equal(args[args.indexOf('-Profile') + 1], 'test')
    assert.ok(args.includes('-File'))
    assert.equal(args[args.indexOf('-File') + 1], selectedScript)
    assert.ok(!args.includes('-Command'), 'untrusted root is passed as a literal argument')
  }
  code = 1
  await assert.rejects(adapter.start('daemon'), /access denied/)
  for (const output of [{ code: 1, stdout: '', stderr: 'corrupt installer inventory' }, { code: 0, stdout: 'relative/script.ps1', stderr: '' }]) {
    let invocations = 0
    const failed = new ScheduledTasksAdapter(installation, async (_file, args) => {
      invocations++
      assert.ok(args.includes('--path'), 'selection failure must not launch PowerShell against a fixed old script')
      return output
    }, 'C:\\Windows')
    await assert.rejects(failed.start('daemon'), output.code ? /corrupt installer inventory/ : /invalid installer service path/)
    await assert.rejects(failed.stop('daemon'))
    assert.equal(invocations, 1, 'failed selection is retained for the same maintenance instance')
  }
})

caseTest('Windows migration recovery waits for owned services without activating tasks', {
  category: 'unit',
  reason: 'Checks that the readiness wait uses the pinned migration verifier and stays read-only while the restored tasks are starting.',
}, async () => {
  const { ScheduledTasksAdapter } = await import('../../../client/installation/src/management/scheduled-tasks.js')
  const root = 'C:\\existing Teams'
  const installation: ManagedInstallation = {
    root, profile: 'test', ports: { daemon: 46832, gateway: 46833, core: 46831 },
    binding: { schemaVersion: 1, root, profile: 'test', platform: 'win32', scope: 'user',
      owner: 'S-1-5-21-1-2-3-1001', serviceDirectory: '\\', commandPath: 'C:\\commands\\icode-teams-test.cmd' },
  }
  const verifier = 'C:\\verified migration depot\\windows-service.ps1'
  let inspections = 0
  const adapter = new ScheduledTasksAdapter(installation, async (_file, args) => {
    assert.equal(args[args.indexOf('-File') + 1], verifier)
    assert.equal(args[args.indexOf('-Action') + 1], 'inspect-owned')
    const gatewayReady = ++inspections > 1
    return { code: 0, stderr: '', stdout: JSON.stringify({ services: [
      { name: 'daemon', state: 'running', detail: 'Running' },
      { name: 'gateway', state: gatewayReady ? 'running' : 'stopped', detail: gatewayReady ? 'Running' : 'Ready' },
    ], owned: [true, gatewayReady] }) }
  }, 'C:\\Windows', verifier)
  const lifecycle = new ClientLifecycle(installation, adapter, {
    async health(port) { return { healthy: true, detail: 'healthy', pid: port } },
    async listening() { return true },
  }, { deadlineMs: 1_000, pollMs: 10 })
  assert.equal((await lifecycle.waitUntilHealthy()).healthy, true)
  assert.equal(inspections, 2)
})

caseTest('process inventory tracks owned non-Node descendants and distinguishes reused PIDs', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const { processInventory, descendants } = await import('../../../client/installation/src/management/posix-processes.js')
  const rows = ['501 10 1 Thu Sep 10 00:00:00 2026 /owned/node', '501 11 10 Thu Sep 10 00:00:01 2026 /usr/bin/external-tool', '502 12 10 Thu Sep 10 00:00:01 2026 /other-user/tool', '-2 14 1 Thu Sep 10 00:00:01 2026 /system/task']
  const inventory = await processInventory(async () => ({ code: 0, stderr: '', stdout: rows.join('\n') }))
  assert.deepEqual(descendants(inventory, 10, '501').map(item => item.pid), [10, 11])
  const reused = await processInventory(async () => ({ code: 0, stderr: '', stdout: rows[1].replace('00:00:01', '00:00:02') }))
  assert.notEqual(inventory[1].identity, reused[0].identity)
})

caseTest('Darwin process inventory queries executable paths in a UTF-8 locale', {
  category: 'unit', reason: 'The native installer compares the complete process path when deciding whether a service belongs to an installation.',
}, async () => {
  const { processInventory } = await import('../../../client/installation/src/management/posix-processes.js')
  const executable = '/Users/runner/自选 安装目录/runtime/bin/node'
  const inventory = await processInventory(async (file, args) => {
    assert.equal(file, '/usr/bin/env')
    assert.deepEqual(args, ['LC_ALL=en_US.UTF-8', '/bin/ps', '-axo', 'uid=,pid=,ppid=,lstart=,comm='])
    return { code: 0, stderr: '', stdout: `501 42 1 Thu Sep 10 00:00:00 2026 ${executable}\n` }
  }, 'darwin')
  assert.equal(inventory[0].executable, executable)
})


caseTest('status uses one ownership snapshot and rejects malformed ownership data', { category: 'unit', reason: 'Verifies the Windows batch-status contract without native task mutation.' }, async () => {
  const installation: Installation = { root: 'C:\\owned', profile: 'test', ports: { daemon: 46832, gateway: 46833, core: 46831 } }
  let calls = 0
  let owned: unknown = [true, false]
  const services: ServiceAdapter = {
    async inspect() { throw new Error('separate inspect should not run') },
    async owns() { throw new Error('separate ownership check should not run') },
    async inspectOwned(pids) {
      calls++
      assert.deepEqual(pids, [101, 102])
      return { services: ['daemon', 'gateway'].map(name => ({ name: name as ServiceName, state: 'running' as const, detail: 'Running' })), owned: owned as boolean[] }
    },
    async start() { throw new Error('unexpected start') },
    async stop() { throw new Error('unexpected stop') },
    async stopped() { return false },
  }
  const lifecycle = new ClientLifecycle(installation, services, {
    async health(port) { return { healthy: true, detail: 'healthy', pid: port === 46832 ? 101 : 102 } },
    async listening() { return true },
  })
  const result = await lifecycle.status()
  assert.equal(calls, 1)
  assert.equal(result.health.daemon.healthy, true)
  assert.equal(result.health.gateway.healthy, false)
  assert.equal(result.health.gateway.detail, 'health process does not belong to this installation')
  owned = [true]
  await assert.rejects(lifecycle.status(), /invalid service ownership snapshot/)
})

caseTest('adapters without a batch snapshot inspect before probing health', { category: 'unit', reason: 'Protects existing POSIX status ordering while Windows gets a batch query.' }, async () => {
  const events: string[] = []
  const lifecycle = new ClientLifecycle({ root: '/owned', profile: 'test', ports: { daemon: 1, gateway: 2, core: 3 } }, {
    async inspect() { events.push('inspect'); throw new Error('service definition invalid') },
    async owns() { events.push('owns'); return false },
    async start() {}, async stop() {}, async stopped() { return false },
  }, {
    async health() { events.push('health'); return { healthy: false, detail: 'offline' } },
    async listening() { return false },
  })
  await assert.rejects(lifecycle.status(), /service definition invalid/)
  assert.deepEqual(events, ['inspect'])
})

caseTest('batch ownership never validates healthy responses without process IDs', { category: 'unit', reason: 'Preserves the framework PID requirement independently of a platform ownership reply.' }, async () => {
  const lifecycle = new ClientLifecycle({ root: '/owned', profile: 'test', ports: { daemon: 1, gateway: 2, core: 3 } }, {
    async inspect() { throw new Error('separate query is forbidden') },
    async owns() { throw new Error('separate query is forbidden') },
    async inspectOwned(pids) {
      assert.deepEqual(pids, [0, 0])
      return { services: ['daemon', 'gateway'].map(name => ({ name: name as ServiceName, state: 'running' as const, detail: 'Running' })), owned: [true, true] }
    },
    async start() {}, async stop() {}, async stopped() { return false },
  }, {
    async health() { return { healthy: true, detail: 'healthy' } },
    async listening() { return true },
  })
  const status = await lifecycle.status()
  assert.equal(status.healthy, false)
  assert.equal(status.health.daemon.healthy, false)
  assert.equal(status.health.gateway.healthy, false)
})

caseTest('NodeSupervisorAdapter enforces RPC, lock ownership, program metadata and private directory contracts', {
  category: 'unit',
  reason: 'Exercises NodeSupervisorAdapter, readSupervisorProgram, setSupervisorProgram and privateSupervisorDirectory against real sockets/files without launching full packaged services.',
}, async () => {
  const { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } = await import('node:fs/promises')
  const { createServer } = await import('node:net')
  const { tmpdir } = await import('node:os')
  const { dirname, join } = await import('node:path')
  const { acquireFileLock } = await import('../../../shared/file-lock/file-lock.js')
  const {
    NodeSupervisorAdapter, privateSupervisorDirectory, querySupervisor, readSupervisorProgram,
    setSupervisorProgram, supervisorDirectory, supervisorMessageLimit, supervisorSocket,
  } = await import('../../../client/installation/src/management/node-supervisor.js')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-node-supervisor-adapter-')))
  const owner = process.platform === 'win32' ? 'S-1-5-21-1-2-3-1001' : String(process.getuid!())
  const binding = {
    schemaVersion: 1 as const,
    root,
    profile: 'test' as const,
    platform: process.platform as 'linux' | 'darwin' | 'win32',
    scope: 'user' as const,
    serviceManager: 'node' as const,
    owner,
    serviceDirectory: root,
    commandPath: join(root, 'icode-teams-test'),
  }
  const program = { sha256: 'a'.repeat(64), nodeSha256: 'b'.repeat(64) }
  let socketDirectory: string | undefined
  try {
    assert.equal(await readSupervisorProgram(root), undefined)
    await setSupervisorProgram(binding, program)
    assert.deepEqual(await readSupervisorProgram(root), program)
    const launcherFile = join(supervisorDirectory(root), process.platform === 'win32' ? 'launch.ps1' : 'launch.sh')
    assert.match(await readFile(launcherFile, 'utf8'), /resume-before-cli/)

    await writeFile(join(supervisorDirectory(root), 'current.json'), '{"sha256":"short","nodeSha256":"bad"}')
    await assert.rejects(readSupervisorProgram(root), /invalid supervisor program reference/)
    await writeFile(join(supervisorDirectory(root), 'current.json'), '{not-json')
    await assert.rejects(readSupervisorProgram(root))
    await setSupervisorProgram(binding, program)

    if (process.platform !== 'win32') {
      const loose = join(root, 'loose-dir')
      await mkdir(loose, { mode: 0o755 })
      await chmod(loose, 0o755)
      await assert.rejects(privateSupervisorDirectory(loose, owner, false), /invalid ownership or permissions/)

      const socketPath = (await supervisorSocket(binding, true))!
      socketDirectory = dirname(socketPath)
      let launches = 0
      const adapter = new NodeSupervisorAdapter(binding, async () => { launches++ })

      assert.deepEqual((await adapter.inspect()).map(item => item.state), ['stopped', 'stopped'])
      assert.equal(await adapter.stopped(), true)

      const releaseLock = await acquireFileLock(join(supervisorDirectory(root), 'manager.lock'))
      try {
        assert.deepEqual((await adapter.inspect()).map(item => item.state), ['failed', 'failed'])
        assert.equal(await adapter.stopped(), false)
        await assert.rejects(adapter.stop('daemon'), /could not confirm service shutdown/)
      } finally {
        await releaseLock()
      }

      let responder: (payload: Record<string, unknown>) => string = payload => {
        if (payload.action === 'inspect') {
          return JSON.stringify({ result: [
            { name: 'daemon', state: 'running', detail: 'managed by Teams' },
            { name: 'gateway', state: 'stopped', detail: 'stopped' },
          ] })
        }
        if (payload.action === 'owns') return JSON.stringify({ result: payload.pid === 4242 })
        return JSON.stringify({ result: true })
      }
      const requests: Array<Record<string, unknown>> = []
      const server = createServer(socket => {
        const chunks: Buffer[] = []
        socket.on('data', chunk => chunks.push(chunk))
        socket.on('end', () => {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
          requests.push(payload)
          socket.end(responder(payload))
        })
      })
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(socketPath, () => resolve())
      })
      try {
        const states = await adapter.inspect()
        assert.deepEqual(states.map(item => item.state), ['running', 'stopped'])
        assert.equal(await adapter.stopped(), false)
        await adapter.start('daemon')
        assert.equal(launches, 1)
        await adapter.start('gateway')
        assert.equal(launches, 1)
        await adapter.stop('daemon')
        assert.equal(await adapter.owns(4242), true)
        assert.equal(await adapter.owns(9999), false)
        assert.deepEqual(requests.map(item => item.action), ['inspect', 'inspect', 'start', 'start', 'stop', 'owns', 'owns'])

        responder = () => JSON.stringify({ error: 'service runner refused stop' })
        await assert.rejects(adapter.stop('daemon'), /service runner refused stop/)

        responder = () => '{corrupt'
        await assert.rejects(querySupervisor(binding, { action: 'inspect' }))

        responder = () => JSON.stringify({ result: 'not-bool-or-array' })
        await assert.rejects(querySupervisor(binding, { action: 'inspect' }), /invalid Teams supervisor response/)

        responder = () => JSON.stringify({ result: 'x'.repeat(supervisorMessageLimit + 64) })
        await assert.rejects(querySupervisor(binding, { action: 'inspect' }), /oversized Teams supervisor response/)
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()))
      }
    }
  } finally {
    if (socketDirectory) await rm(socketDirectory, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('startNodeSupervisor strips inherited ICODE_INSTALLER_SHA256 before launching user-supervisor', {
  category: 'unit',
  reason: 'Reproduces stale installer pin leakage into a long-lived Node supervisor: starting user-supervisor from an installer-pinned process must not carry ICODE_INSTALLER_SHA256 into the supervisor environment.',
  skip: process.platform === 'win32' && 'uses Unix socket supervisor fixture',
}, async () => {
  const { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { dirname, join } = await import('node:path')
  const {
    startNodeSupervisor, supervisorProgramDirectory, supervisorSocket,
  } = await import('../../../client/installation/src/management/node-supervisor.js')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-node-supervisor-env-')))
  const owner = String(process.getuid!())
  const binding = {
    schemaVersion: 1 as const,
    root,
    profile: 'test' as const,
    platform: process.platform as 'linux' | 'darwin',
    scope: 'user' as const,
    serviceManager: 'node' as const,
    owner,
    serviceDirectory: root,
    commandPath: join(root, 'icode-teams-test'),
  }
  const { createHash } = await import('node:crypto')
  const { darwinRunnerBinary, darwinRunnerBundle, stageInstallerMaterial } = await import('../../../client/installation/src/installer-material.js')
  const capturedEnv = join(root, 'captured-env.json')
  const socketPath = (await supervisorSocket(binding, true))!
  const socketDirectory = dirname(socketPath)
  const previousPin = process.env.ICODE_INSTALLER_SHA256
  try {
    const supervisor = `
      const fs = require('node:fs')
      const net = require('node:net')
      fs.writeFileSync(${JSON.stringify(capturedEnv)}, JSON.stringify({ pin: process.env.ICODE_INSTALLER_SHA256 ?? null }))
      const server = net.createServer(socket => {
        socket.on('data', () => {})
        socket.once('end', () => {
          socket.end(JSON.stringify({ result: [{ name: 'daemon', state: 'stopped', detail: 'stopped' }, { name: 'gateway', state: 'stopped', detail: 'stopped' }] }))
          server.close(() => process.exit(0))
        })
      })
      server.listen(${JSON.stringify(socketPath)})
    `
    const files: Record<string, string> = {
      'deploy/client-update.js': Buffer.from('// fixture').toString('base64'),
      'deploy/user-supervisor.js': Buffer.from(supervisor).toString('base64'),
    }
    if (binding.platform === 'darwin') {
      files[darwinRunnerBinary()] = Buffer.from('#!/bin/sh\n[ "$1" = kernel-check ] || exit 1\necho true\n').toString('base64')
      files[`${darwinRunnerBundle()}/Contents/Info.plist`] = Buffer.from('<plist><dict/></plist>').toString('base64')
    }
    const bytes = Buffer.from(JSON.stringify({ componentId: 'client-installer', version: '1.0.0', files }))
    const program = { sha256: createHash('sha256').update(bytes).digest('hex'), nodeSha256: 'b'.repeat(64) }
    const pin = supervisorProgramDirectory(root, program)
    await mkdir(pin, { recursive: true })
    await stageInstallerMaterial(pin, bytes)
    await copyFile(process.execPath, join(pin, 'node'))
    await chmod(join(pin, 'node'), 0o700)
    process.env.ICODE_INSTALLER_SHA256 = 'c'.repeat(64)
    await startNodeSupervisor(binding, program)
    assert.deepEqual(JSON.parse(await readFile(capturedEnv, 'utf8')), { pin: null })
  } finally {
    if (previousPin === undefined) delete process.env.ICODE_INSTALLER_SHA256
    else process.env.ICODE_INSTALLER_SHA256 = previousPin
    await rm(socketDirectory, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('supervisorSocket persists outside /tmp, enforces POSIX AF_UNIX byte limits with short persistent overflow, and hands off live legacy /tmp supervisors', {
  category: 'unit',
  reason: 'Verifies Linux/macOS supervisor sockets live under the persistent installation supervisor directory (or short persistent overflow when exceeding AF_UNIX sun_path bytes) and cleanly hand off an already-running pre-migration /tmp supervisor only while manager.lock is held.',
  skip: process.platform === 'win32' && 'Unix domain socket contract applies to POSIX platforms',
}, async () => {
  const { chmod, mkdir, mkdtemp, realpath, rm, stat } = await import('node:fs/promises')
  const { createServer } = await import('node:net')
  const { tmpdir } = await import('node:os')
  const { dirname, join } = await import('node:path')
  const { acquireFileLock } = await import('../../../shared/file-lock/file-lock.js')
  const {
    NodeSupervisorAdapter, legacySupervisorSocketPath, querySupervisor, shutdownNodeSupervisor,
    supervisorDirectory, supervisorSocket, supervisorSocketLocation, unixSocketMaxBytes,
  } = await import('../../../client/installation/src/management/node-supervisor.js')

  const owner = String(process.getuid!())
  const probePrimaryPath = join(tmpdir(), 'ics-XXXXXX', 'r', 'installation', 'supervisor', 'control.sock')
  const tempParent = Buffer.byteLength(probePrimaryPath, 'utf8') <= unixSocketMaxBytes('darwin') ? tmpdir() : '/tmp'
  const baseTemp = await realpath(await mkdtemp(join(tempParent, 'ics-')))
  const shortRoot = join(baseTemp, 'r')
  const overflowParent = join(baseTemp, 'run')
  await mkdir(shortRoot, { recursive: true, mode: 0o700 })

  const makeBinding = (root: string, platform: 'linux' | 'darwin' = process.platform as 'linux' | 'darwin', instance?: string) => ({
    schemaVersion: 1 as const,
    root,
    profile: 'test' as const,
    platform,
    scope: 'user' as const,
    serviceManager: 'node' as const,
    owner,
    serviceDirectory: root,
    commandPath: join(root, 'icode-teams-test'),
    ...(instance ? { instance } : {}),
  })

  const shortBinding = makeBinding(shortRoot)
  let legacyDir: string | undefined
  try {
    const primaryLoc = supervisorSocketLocation(shortBinding, { overflowRoot: overflowParent })
    assert.equal(primaryLoc.overflow, false)
    assert.equal(primaryLoc.path, join(supervisorDirectory(shortRoot), 'control.sock'))
    assert.equal(await supervisorSocket(shortBinding, false, { overflowRoot: overflowParent }), undefined)
    const createdPrimary = await supervisorSocket(shortBinding, true, { overflowRoot: overflowParent })
    assert.equal(createdPrimary, join(supervisorDirectory(shortRoot), 'control.sock'))
    assert.equal((await stat(supervisorDirectory(shortRoot))).mode & 0o077, 0)

    const longRoot = join(baseTemp, '自选安装目录-'.repeat(8), 'nested')
    const linuxLong = makeBinding(longRoot, 'linux')
    const darwinLong = makeBinding(longRoot, 'darwin')
    const linuxOverflow = supervisorSocketLocation(linuxLong, { overflowRoot: overflowParent })
    const darwinOverflow = supervisorSocketLocation(darwinLong, { overflowRoot: overflowParent })
    assert.equal(linuxOverflow.overflow, true)
    assert.equal(darwinOverflow.overflow, true)
    assert.ok(Buffer.byteLength(linuxOverflow.path, 'utf8') <= unixSocketMaxBytes('linux'))
    assert.ok(Buffer.byteLength(darwinOverflow.path, 'utf8') <= unixSocketMaxBytes('darwin'))
    assert.equal(linuxOverflow.parentDirectory, overflowParent)
    assert.equal(linuxOverflow.path.startsWith(overflowParent + '/'), true)

    const instanceB = supervisorSocketLocation(makeBinding(longRoot, 'linux', 'b'), { overflowRoot: overflowParent })
    assert.notEqual(instanceB.path, linuxOverflow.path)

    const createdOverflow = await supervisorSocket(makeBinding(longRoot, process.platform as 'linux' | 'darwin'), true, { overflowRoot: overflowParent })
    assert.ok(createdOverflow)
    assert.equal((await stat(overflowParent)).mode & 0o077, 0)
    assert.equal((await stat(dirname(createdOverflow))).mode & 0o077, 0)

    const looseParent = join(baseTemp, 'loose-run')
    await mkdir(looseParent, { mode: 0o755 })
    await chmod(looseParent, 0o755)
    await assert.rejects(
      supervisorSocket(makeBinding(longRoot, process.platform as 'linux' | 'darwin'), false, { overflowRoot: looseParent }),
      /invalid ownership or permissions/,
    )

    const absurdOverflow = join(baseTemp, 'x'.repeat(110))
    assert.throws(
      () => supervisorSocketLocation(linuxLong, { overflowRoot: absurdOverflow }),
      /exceeds 107-byte POSIX AF_UNIX limit/,
    )
    assert.throws(
      () => supervisorSocketLocation(darwinLong, { overflowRoot: absurdOverflow }),
      /exceeds 103-byte POSIX AF_UNIX limit/,
    )

    const legacyPath = legacySupervisorSocketPath(shortBinding)
    legacyDir = dirname(legacyPath)
    await mkdir(legacyDir, { recursive: true, mode: 0o700 })
    await chmod(legacyDir, 0o700)

    let releaseLock: (() => Promise<void>) | undefined
    let releasingLock: Promise<void> | undefined
    const seenActions: string[] = []
    const legacyServer = createServer(socket => {
      const chunks: Buffer[] = []
      socket.on('data', chunk => chunks.push(chunk))
      socket.on('end', () => {
        const req = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { action: string }
        seenActions.push(req.action)
        if (req.action === 'inspect') {
          socket.end(JSON.stringify({
            result: [
              { name: 'daemon', state: 'running', detail: 'managed by Teams' },
              { name: 'gateway', state: 'running', detail: 'managed by Teams' },
            ],
          }))
          return
        }
        if (req.action === 'shutdown') {
          socket.end(JSON.stringify({ result: true }))
          const release = releaseLock
          releaseLock = undefined
          if (release) releasingLock = release()
          return
        }
        socket.end(JSON.stringify({ result: true }))
      })
    })
    await new Promise<void>((resolve, reject) => {
      legacyServer.once('error', reject)
      legacyServer.listen(legacyPath, () => resolve())
    })
    try {
      assert.equal(await querySupervisor(shortBinding, { action: 'inspect' }), undefined)
      assert.deepEqual(seenActions, [])

      releaseLock = await acquireFileLock(join(supervisorDirectory(shortRoot), 'manager.lock'))
      const adapter = new NodeSupervisorAdapter(shortBinding, async () => {})
      assert.deepEqual((await adapter.inspect()).map(s => s.state), ['running', 'running'])
      await adapter.stop('daemon')
      await shutdownNodeSupervisor(shortBinding)
      if (releasingLock) await releasingLock
      assert.deepEqual(seenActions, ['inspect', 'stop', 'shutdown'])
      assert.equal(releaseLock, undefined)
    } finally {
      try {
        if (releasingLock) await releasingLock
        else if (releaseLock) await releaseLock()
      } finally {
        await new Promise<void>(resolve => legacyServer.close(() => resolve()))
      }
    }
  } finally {
    if (legacyDir) await rm(legacyDir, { recursive: true, force: true })
    await rm(baseTemp, { recursive: true, force: true })
  }
})

caseTest('WINDOWS_STDIN_SHUTDOWN_PRELOAD translates stdin EOF to SIGTERM without altering process.argv[1]', {
  category: 'unit',
  reason: 'Verifies the Windows native container shutdown bridge invokes installShutdownHandlers cleanly on stdin close while preserving entrypoint identity checks in daemon/gateway.',
}, async () => {
  const { spawn } = await import('node:child_process')
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { WINDOWS_STDIN_SHUTDOWN_PRELOAD } = await import('../../../client/installation/src/component-runner.js')

  const root = await mkdtemp(join(tmpdir(), 'icode-stdin-shutdown-'))
  try {
    const entry = join(root, 'service-entry.mjs')
    await writeFile(entry, `import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
if (realpathSync(fileURLToPath(import.meta.url)) !== realpathSync(process.argv[1])) {
  console.error('argv1 mismatch:', process.argv[1])
  process.exit(2)
}
process.on('SIGTERM', () => {
  console.log('shutdown-received')
  process.exit(0)
})
console.log('ready')
setInterval(() => {}, 1000)
`)
    const child = spawn(process.execPath, ['--import', WINDOWS_STDIN_SHUTDOWN_PRELOAD, entry], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const exited = once(child, 'exit')
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    const deadline = Date.now() + 5_000
    while (!stdout.includes('ready') && child.exitCode === null && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.ok(stdout.includes('ready'), `child did not start: ${stderr}`)
    child.stdin.end()
    const [code] = await exited
    assert.equal(code, 0, stderr)
    assert.ok(stdout.includes('shutdown-received'), stdout)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('ManagedComponentController supervises directly inside Linux process-runner --managed with enrollment hot-reload, handover preservation and subreaper drain', {
  category: 'harness',
  timeout: 45_000,
  skip: process.platform !== 'linux' && 'requires Linux PR_SET_CHILD_SUBREAPER native process-runner',
  reason: 'Exercises the real compiled Linux native process-runner --managed protocol and in-process ManagedComponentController end-to-end without component-runner.js or posix-start.sh wrappers.',
}, async () => {
  const { spawn } = await import('node:child_process')
  const { mkdtemp, readFile, realpath, rename, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { Readable } = await import('node:stream')
  const { sha256 } = await import('../../../../engineering/release/src/releases.js')
  const { clientPlatformFiles, clientPlatformIds } = await import('../../../../engineering/release/contracts/client-platform.js')
  const { buildClientProcessRunners } = await import('../../../../engineering/release/build/client-process-runners.js')
  const { linuxRunnerBinary } = await import('../../../client/installation/src/installer-material.js')
  const { linuxProcessReceipt, linuxProcessTreeDrained } = await import('../../../client/installation/src/management/linux-processes.js')
  const { createManagedComponentController, createManagedContainerControl } = await import('../../../client/installation/src/component-runner.js')
  const { stagePlatformComponent, writePlatformInventory } = await import('../../../client/installation/src/platform-component-store.js')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-managed-direct-')))
  const builtRoot = join(root, 'built')
  const runnerBinary = join(builtRoot, linuxRunnerBinary())

  const stateDir = join(root, 'state')
  const receipt = join(root, 'daemon.json')
  const launchesFile = join(root, 'launches.ndjson')
  const detachedFile = join(root, 'detached.pid')
  let runner: ReturnType<typeof spawn> | undefined
  let runnerClosed: Promise<unknown[]> | undefined
  let detachedPid: number | undefined

  const stageDaemon = async (version: string, daemonSource: string) => {
    const references = []
    for (const componentId of clientPlatformIds) {
      const files: Record<string, string> = {}
      for (const name of clientPlatformFiles[componentId]) {
        files[name] = (name === 'daemon/index.js' ? Buffer.from(daemonSource) : Buffer.from('export {};')).toString('base64')
      }
      const bytes = Buffer.from(JSON.stringify({ componentId, version, files }))
      const reference = { componentId, version, sha256: sha256(bytes) }
      await stagePlatformComponent(stateDir, reference, bytes)
      references.push(reference)
    }
    await writePlatformInventory(stateDir, references)
  }

  const saveEnv = async (values: Record<string, string>) => {
    const tmp = join(stateDir, 'client.env.tmp')
    await writeFile(tmp, Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 })
    await rename(tmp, join(stateDir, 'client.env'))
  }

  const waitForLaunches = async (count: number) => {
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline) {
      const text = await readFile(launchesFile, 'utf8').catch(() => '')
      const records = text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      if (records.length >= count) return records
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    throw new Error(`timed out waiting for ${count} launches`)
  }

  try {
    await buildClientProcessRunners({
      has: id => id === 'client-installer',
      version: '2.0.0',
      finalVersions: new Map(),
      declaredSkillVersions: {},
      componentVersion: () => '2.0.0',
    }, { outputRoot: builtRoot, onlyCurrentHostLinux: true })
    const daemonScript = `import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
if (!existsSync(${JSON.stringify(detachedFile)})) {
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
  grandchild.unref()
  writeFileSync(${JSON.stringify(detachedFile)}, String(grandchild.pid))
}
process.stderr.write('secret=' + (process.env.ICODE_LOCAL_CREDENTIAL ?? '') + ' ' + 'x'.repeat(1500) + '\\n')
appendFileSync(${JSON.stringify(launchesFile)}, JSON.stringify({
  pid: process.pid,
  ppid: process.ppid,
  version: process.env.ICODE_COMPONENT_VERSION,
  nodeId: process.env.ICODE_NODE_ID ?? null,
  nodeCred: process.env.ICODE_NODE_CREDENTIAL ?? null,
  pendingId: process.env.ICODE_PENDING_NODE_ID ?? null,
  pin: process.env.ICODE_INSTALLER_SHA256 ?? null,
}) + '\\n')
process.on('SIGTERM', () => process.exit(0))
setInterval(() => {}, 1000)
`
    await stageDaemon('1.0.0', daemonScript)
    await saveEnv({
      ICODE_INSTALL_ROOT: root,
      ICODE_DATA_DIR: stateDir,
      ICODE_PROFILE: 'test',
      ICODE_LOCAL_CREDENTIAL: 'top-secret-local-token',
      ICODE_PENDING_NODE_ID: 'node-enrolled',
      ICODE_PENDING_NODE_CREDENTIAL: 'enrolled-secret',
    })

    runner = spawn(runnerBinary, ['--managed', receipt], {
      env: { ...process.env, ICODE_INSTALL_ROOT: root, ICODE_INSTALLER_SHA256: 'f'.repeat(64) },
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    })
    runnerClosed = once(runner, 'close')
    const container = createManagedContainerControl(runner.stdin!, runner.stdio[3] as InstanceType<typeof Readable>)
    const containerPid = await container.ready
    assert.equal(containerPid, runner.pid)

    const controller = createManagedComponentController({
      root,
      profile: 'test',
      componentId: 'client-daemon',
      nodeBinary: process.execPath,
      windows: false,
      containerPid,
      container,
    })
    await controller.start()

    const [first] = await waitForLaunches(1)
    assert.equal(first.ppid, containerPid)
    assert.equal(first.version, '1.0.0')
    assert.equal(first.pendingId, 'node-enrolled')
    assert.equal(first.nodeId, null)
    assert.equal(first.pin, null)
    assert.equal(Number(await readFile(join(stateDir, 'runners/client-daemon.pid'), 'utf8')), containerPid)

    detachedPid = Number(await readFile(detachedFile, 'utf8'))
    assert.ok(Number.isSafeInteger(detachedPid) && detachedPid > 1)
    assert.doesNotThrow(() => process.kill(detachedPid!, 0))

    await stageDaemon('2.0.0', daemonScript)
    await saveEnv({
      ICODE_INSTALL_ROOT: root,
      ICODE_DATA_DIR: stateDir,
      ICODE_PROFILE: 'test',
      ICODE_LOCAL_CREDENTIAL: 'top-secret-local-token',
      ICODE_NODE_ID: 'node-enrolled',
      ICODE_NODE_CREDENTIAL: 'enrolled-secret',
    })
    process.kill(first.pid, 'SIGTERM')

    const [, second] = await waitForLaunches(2)
    assert.notEqual(second.pid, first.pid)
    assert.equal(second.ppid, containerPid, 'replacement child must stay inside the same native process-runner')
    assert.equal(second.version, '2.0.0')
    assert.equal(second.nodeId, 'node-enrolled')
    assert.equal(second.nodeCred, 'enrolled-secret')
    assert.equal(second.pendingId, null)
    assert.doesNotThrow(() => process.kill(detachedPid!, 0), 'detached grandchild (Core) must survive daemon handover')

    await controller.stop()
    container.drain()
    const [exitCode] = await runnerClosed!
    assert.equal(exitCode, 0)
    assert.equal(await linuxProcessTreeDrained(receipt), true)
    assert.equal((await linuxProcessReceipt(receipt))?.drained, true)
    await assert.rejects(readFile(join(stateDir, 'runners/client-daemon.pid')), { code: 'ENOENT' })
    assert.throws(() => process.kill(second.pid, 0), { code: 'ESRCH' })
    assert.throws(() => process.kill(detachedPid!, 0), { code: 'ESRCH' })

    const events = (await readFile(join(stateDir, 'runner-events/client-daemon.ndjson'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line))
    assert.ok(events.some(e => e.phase === 'runner-started' && e.runnerPid === containerPid))
    assert.ok(events.some(e => e.phase === 'selected' && e.version === '1.0.0'))
    assert.ok(events.some(e => e.phase === 'selected' && e.version === '2.0.0'))
    assert.ok(events.some(e => e.phase === 'runner-stopping'))
    const stderrEvent = events.find(e => e.phase === 'child-stderr')
    assert.ok(stderrEvent)
    assert.equal(stderrEvent.outputTruncated, true)
    assert.ok(stderrEvent.output.length <= 1024)
    assert.doesNotMatch(stderrEvent.output, /top-secret-local-token/)
  } finally {
    if (runner && runner.exitCode === null && runner.signalCode === null) {
      runner.kill('SIGKILL')
      await runnerClosed
    }
    if (detachedPid) {
      try { process.kill(detachedPid, 'SIGKILL') } catch {}
    }
    await rm(root, { recursive: true, force: true })
  }
})

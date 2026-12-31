// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemoteEnvironmentManager, readRemoteAgentEnvironment } from '../../../client/core/src/entry/remote-environment.js'
import { resolveClientEnvironment } from '../../../shared/process-environment/environment.js'
import { readWindowsPersistedEnvironment, resolveWindowsEnvironmentHelper } from '../../../shared/process-environment/windows-environment.js'

if (process.platform === 'linux') caseTest('remote SSH obtains only agent settings after the non-interactive bashrc guard', {
  category: 'unit', reason: 'Run the Linux shell without a PTY, with startup chatter, duplicate/relative paths and a private SSH launch environment.',
}, async () => {
  const home = await mkdtemp(join(tmpdir(), 'remote bash '))
  const env = { HOME: home, SHELL: '/bin/bash', PATH: '/usr/bin:/bin', ICODE_REMOTE_CONNECTION_TOKEN: 'private', CODEX_HOME: '/explicit' }
  try {
    await writeFile(join(home, '.bashrc'), [
      'case $- in *i*) ;; *) return;; esac',
      'echo banner; echo warning >&2',
      'test -z "$ICODE_REMOTE_CONNECTION_TOKEN" || exit 20',
      'export PATH="$HOME/cli::.:relative:$PATH:$HOME/cli"',
      'export CODEX_HOME=/other DSH_HOME="$HOME/dsh" DSH_AGENTS_HOME="$HOME/agents"',
      'export NODE_EXTRA_CA_CERTS="$HOME/cert.pem" ICODE_BUSINESS_URL=https://wrong NODE_OPTIONS=unsafe',
      'export HTTPS_PROXY=https://user:pass@proxy NO_PROXY=localhost API_KEY=secret',
    ].join('\n'))
    assert.deepEqual(await readRemoteAgentEnvironment(env), {
      PATH: home + '/cli:/usr/bin:/bin', DSH_HOME: home + '/dsh', DSH_AGENTS_HOME: home + '/agents',
      NODE_EXTRA_CA_CERTS: home + '/cert.pem', NO_PROXY: 'localhost',
    })
    assert.deepEqual(await readRemoteAgentEnvironment({ ...env, SHELL: '/bin/sh' }), {})
    await writeFile(join(home, '.bashrc'), 'exit 0\n')
    await assert.rejects(readRemoteAgentEnvironment(env), /Invalid remote shell/)
    await writeFile(join(home, '.bashrc'), 'export PATH=/partial DSH_HOME=/partial\nexit 17\n')
    await assert.rejects(readRemoteAgentEnvironment(env), /status 17/)
    const manager = new RemoteEnvironmentManager(env, 500)
    try {
      const initial = manager.read()
      assert.equal(manager.read(), initial)
      const failed = await initial
      assert.equal(failed.state, 'failed')
      assert.deepEqual(failed.values, {})
      await writeFile(join(home, '.bashrc'), 'export PATH="$HOME/bin:$PATH" DSH_HOME=/custom\n')
      const first = manager.read(true)
      assert.equal(manager.read(true), first)
      assert.equal(manager.read(), first, 'no usable snapshot yet, so readers join the retry')
      const fresh = await first
      assert.equal(fresh.state, 'ready')
      assert.equal(fresh.attempt, 2)
      assert.equal(fresh.values.PATH, home + '/bin:/usr/bin:/bin')
      const stable = await manager.read(true)
      assert.equal(stable.generation, fresh.generation)
      await writeFile(join(home, '.bashrc'), 'sleep 20\n')
      const slow = manager.read(true)
      assert.equal(await manager.read(), stable, 'ordinary reads do not wait for the slow shell')
      assert.equal(manager.read(true), slow, 'explicit refreshes share the pending probe')
      const timeout = await slow
      assert.equal(timeout.failure, 'timeout')
      assert.deepEqual(timeout.values, fresh.values)
      await writeFile(join(home, '.bashrc'), 'export PATH="$HOME/next:$PATH"\n')
      const recovery = manager.read(true)
      assert.equal(await manager.read(), timeout, 'retained values and failure status remain available during recovery')
      const latest = await recovery
      assert.equal(await manager.read(), latest)
      assert.equal(latest.state, 'ready')
      assert.equal(latest.generation, fresh.generation + 1)
      assert.deepEqual(latest.values, { PATH: home + '/next:/usr/bin:/bin' })
      assert.equal(env.PATH, '/usr/bin:/bin')
      assert.equal(fresh.values.DSH_HOME, '/custom')
    } finally { manager.dispose() }
    await assert.rejects(manager.read(), /closed/)
  } finally { await rm(home, { recursive: true, force: true }) }
})

caseTest('new client operations replace stale Windows PATH ordering, remove deleted settings and preserve installation identity', {
  category: 'unit', reason: 'Independent OS snapshots cover a tool installed after startup, reordered executable search paths and deletion without changing a running session or the Daemon environment.',
}, async () => {
  const inherited = { Path: 'C:\\old;C:\\removed', PATHEXT: '.EXE;.CMD', ICODE_PI_SCRIPT: 'old-script', HTTPS_PROXY: 'old-proxy',
    ICODE_CORE_PORT: '12345', ICODE_LOCAL_CREDENTIAL: 'installation-identity', PROCESS_ONLY: 'shell-setting' }
  const original = { ...inherited }
  let fresh = { PATH: 'C:\\new;C:\\old', PATHEXT: '.COM;.EXE' }
  const first = await resolveClientEnvironment({ platform: 'win32', inherited, readWindows: async () => fresh })
  assert.equal(first.PATH, fresh.PATH)
  assert.equal(first.Path, undefined)
  assert.equal(first.PATHEXT, '.COM;.EXE')
  assert.equal(first.ICODE_PI_SCRIPT, undefined)
  assert.equal(first.HTTPS_PROXY, 'old-proxy', 'a process-only proxy must retain its existing configuration semantics')
  assert.equal(first.ICODE_CORE_PORT, '12345')
  assert.equal(first.ICODE_LOCAL_CREDENTIAL, 'installation-identity')
  assert.equal(first.PROCESS_ONLY, 'shell-setting')
  fresh = { PATH: 'C:\\old;C:\\new', PATHEXT: '.EXE' }
  const second = await resolveClientEnvironment({ platform: 'win32', inherited, readWindows: async () => fresh })
  assert.equal(second.PATH, 'C:\\old;C:\\new')
  assert.equal(first.PATH, 'C:\\new;C:\\old', 'an active operation keeps its original snapshot')
  const empty = await resolveClientEnvironment({ platform: 'win32', inherited, readWindows: async () => ({}) })
  assert.equal(empty.PATH, '', 'explicit empty PATH prevents Node looking up commands through the stale parent PATH')
  assert.equal(empty.PATHEXT, undefined)
  assert.deepEqual(inherited, original)
})

caseTest('environment refresh fails explicitly without publishing a stale or partially refreshed snapshot', {
  category: 'unit', reason: 'An OS permission error and invalid helper output must not reuse the inherited PATH or overwrite installation-owned configuration.',
}, async () => {
  const inherited = { PATH: 'old', ICODE_LOCAL_CREDENTIAL: 'local' }
  await assert.rejects(resolveClientEnvironment({ platform: 'win32', inherited, readWindows: async () => { throw new Error('registry denied') } }), /registry denied/)
  await assert.rejects(resolveClientEnvironment({ platform: 'win32', inherited, readWindows: async () => ({ ICODE_LOCAL_CREDENTIAL: 'foreign' }) }), /Invalid refreshed/)
  assert.deepEqual(inherited, { PATH: 'old', ICODE_LOCAL_CREDENTIAL: 'local' })
})

caseTest('non-Windows process startup preserves the explicit launching environment without reading Windows configuration', {
  category: 'unit', reason: 'Source shells and POSIX supervisors retain their explicit environment; Windows registry refresh must not run on other platforms.',
}, async () => {
  for (const platform of ['linux', 'darwin'] as const) {
    const inherited = { PATH: '/custom/bin:/usr/bin', ICODE_PI_SCRIPT: '/custom/pi.js' }
    assert.deepEqual(await resolveClientEnvironment({ platform, inherited, readWindows: async () => { throw new Error('unexpected Windows reader') } }), inherited)
  }
})

caseTest('readWindowsPersistedEnvironment invokes native Go read-env without reg.exe, retries bounded transient failures, and surfaces explicit diagnostics', {
  category: 'unit',
  reason: 'Verifies Win32 native helper resolution, bounded retry on transient failures, non-retryable fail-fast for ENOENT/EACCES/unloaded profile, zero reg.exe invocations, and UTF-8/REG_EXPAND_SZ expansion semantics.',
}, async () => {
  const inherited = { SystemRoot: 'C:\\Windows', ICODE_FILE_LOCK_HELPER: 'C:\\Teams\\deploy\\win32-x64\\control-pipe.exe' }

  assert.equal(resolveWindowsEnvironmentHelper(inherited, { platform: 'linux' }), 'C:\\Teams\\deploy\\win32-x64\\control-pipe.exe')
  assert.equal(resolveWindowsEnvironmentHelper({ ICODE_INSTALL_ROOT: 'D:\\iCodeTeams' }, { platform: 'linux' }), 'D:\\iCodeTeams\\app\\dist\\deploy\\win32-x64\\control-pipe.exe')
  assert.throws(() => resolveWindowsEnvironmentHelper({ ICODE_FILE_LOCK_HELPER: 'relative\\control-pipe.exe' }), /must be an absolute path/)
  assert.throws(() => resolveWindowsEnvironmentHelper({ ICODE_INSTALL_ROOT: 'D:\\a', icode_install_root: 'D:\\b' }), /conflicting ICODE_INSTALL_ROOT/)

  const otaRoot = await mkdtemp(join(tmpdir(), 'teams-win-env-ota-'))
  try {
    const digest = 'a'.repeat(64)
    await mkdir(join(otaRoot, 'state'), { recursive: true })
    await writeFile(join(otaRoot, 'state', 'platform-components.json'), JSON.stringify({
      schema: 1,
      components: [{ componentId: 'client-installer', version: '1.0.74', sha256: digest }],
    }))
    assert.equal(
      resolveWindowsEnvironmentHelper({ ICODE_INSTALL_ROOT: otaRoot }, { platform: 'linux' }),
      join(otaRoot, 'state', 'platform-artifacts', 'client-installer', digest, 'deploy', 'win32-x64', 'control-pipe.exe'),
    )
    await writeFile(join(otaRoot, 'state', 'platform-components.json'), '{bad-json')
    assert.throws(() => resolveWindowsEnvironmentHelper({ ICODE_INSTALL_ROOT: otaRoot }, { platform: 'linux' }), /Invalid platform component inventory/)
  } finally {
    await rm(otaRoot, { recursive: true, force: true })
  }

  let attempts = 0
  const invokedFiles: string[] = []
  const invokedArgs: string[][] = []
  const recovered = await readWindowsPersistedEnvironment(['PATH', 'ICODE_CODEX_COMMAND'], inherited, {
    retryDelaysMs: [1, 1],
    execFile: async (file, args) => {
      attempts++
      invokedFiles.push(file)
      invokedArgs.push([...args])
      if (attempts === 1) {
        throw Object.assign(new Error('Command failed'), { code: 1, stderr: 'transient registry read error' })
      }
      return {
        stdout: JSON.stringify({
          machine: [{ name: 'Path', value: '%SystemRoot%\\System32', kind: 'REG_EXPAND_SZ' }],
          user: [
            { name: 'Path', value: 'C:\\Users\\demo\\bin', kind: 'REG_EXPAND_SZ' },
            { name: 'ICODE_CODEX_COMMAND', value: 'C:\\Users\\demo\\bin\\codex.cmd', kind: 'REG_SZ' },
          ],
          volatile: [],
        }),
      }
    },
  })
  assert.equal(attempts, 2)
  assert.ok(invokedFiles.every(file => !/reg\.exe$/i.test(file) && file.endsWith('control-pipe.exe')))
  assert.deepEqual(invokedArgs, [['read-env'], ['read-env']])
  assert.equal(recovered.PATH, 'C:\\Windows\\System32;C:\\Users\\demo\\bin')
  assert.equal(recovered.ICODE_CODEX_COMMAND, 'C:\\Users\\demo\\bin\\codex.cmd')

  let persistentCalls = 0
  const rootCause = Object.assign(new Error('Command failed'), { code: 1, stderr: 'Cannot read Windows environment registry key: HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment (Access is denied.)' })
  await assert.rejects(
    readWindowsPersistedEnvironment(['PATH'], inherited, {
      retryDelaysMs: [1, 1],
      execFile: async () => {
        persistentCalls++
        throw rootCause
      },
    }),
    (error: Error) => /Cannot read Windows persisted environment via native helper/.test(error.message)
      && /code=1/.test(error.message)
      && /Access is denied/.test(error.message)
      && error.cause === rootCause,
  )
  assert.equal(persistentCalls, 3)

  let enoentCalls = 0
  await assert.rejects(
    readWindowsPersistedEnvironment(['PATH'], inherited, {
      retryDelaysMs: [1, 1],
      execFile: async () => {
        enoentCalls++
        throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })
      },
    }),
    /Cannot read Windows persisted environment via native helper:.*code=ENOENT/,
  )
  assert.equal(enoentCalls, 1)

  let profileCalls = 0
  await assert.rejects(
    readWindowsPersistedEnvironment(['PATH'], inherited, {
      retryDelaysMs: [1, 1],
      execFile: async () => {
        profileCalls++
        throw Object.assign(new Error('Command failed'), { code: 1, stderr: 'Current account profile is not loaded; cannot read user environment (Access is denied.)' })
      },
    }),
    /Current account profile is not loaded; cannot read user environment/,
  )
  assert.equal(profileCalls, 1)

  await assert.rejects(
    readWindowsPersistedEnvironment(['PATH'], inherited, {
      retryDelaysMs: [1],
      execFile: async () => ({ stdout: 'not-json' }),
    }),
    /invalid JSON/,
  )
})

if (process.platform === 'win32') caseTest('Core restart and tool rediscovery refresh Windows environment in an isolated temporary account', {
  category: 'harness', timeout: 180_000,
  reason: 'An isolated Windows account changes its own PATH after startup. The public CLI checks the packed Codex adapter before and after edits, two concurrent App Server fixtures report their environments, and real Git scans the workspace. The account, profile and processes are cleaned up.',
}, async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { randomBytes } = await import('node:crypto')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { buildProcessEnvironmentFixture, processEnvironmentFixtureScript } = await import('../../support/client/process-environment-fixture.js')
  if (!process.env.PUBLIC || !process.env.SystemRoot) throw new Error('Windows PUBLIC and SystemRoot are required for an isolated account regression')
  const root = await mkdtemp(join(process.env.PUBLIC, 'teams-environment-'))
  try {
    await buildProcessEnvironmentFixture(root)
    const script = join(root, 'control.ps1')
    await writeFile(script, processEnvironmentFixtureScript(root, process.execPath, 'tmenv' + randomBytes(5).toString('hex')))
    await promisify(execFile)(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { timeout: 170_000, windowsHide: true })
    assert.deepEqual(JSON.parse(await readFile(join(root, 'result.json'), 'utf8')), {
      coreRestart: true, workerInheritance: true, codexRediscovery: true, newAgentEnvironment: true, terminalEnvironment: true,
      activeSessionUnchanged: true, pathOrder: true, deletedSettings: true, gitWorkspaceScan: true, parentUnchanged: true,
    })
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})
